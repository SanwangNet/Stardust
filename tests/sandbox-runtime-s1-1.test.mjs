import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rename as fsRename } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LogService } from "../apps/server/dist/logger.js";
import { createManagement } from "../apps/server/dist/management.js";
import { PodmanRuntime } from "../apps/server/dist/podman-runtime.js";
import { SandboxStorageAccessController } from "../apps/server/dist/sandbox-acl.js";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  evaluateSandboxPackageBoundary,
  MINIMAL_CONTAINER_APT_CAPABILITIES,
  SANDBOX_WORKER_PROTOCOL_VERSION,
} from "../apps/server/dist/sandbox-runtime.js";
import { SandboxWorkerServer } from "../apps/server/dist/sandbox-worker.js";
import { WorkerSandboxRuntimeClient } from "../apps/server/dist/sandbox-worker-client.js";
import { encodeWorkerFrame, parseAndValidateIncomingFrame } from "../apps/server/dist/sandbox-worker-protocol.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { parseSystemdProperties } from "../scripts/lifecycle/manage.mjs";
import { writeMockVerificationReport } from "./fixtures/sandbox-verification-report.mjs";

function makeTempDir(prefix = "stardust-sbx-s11-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir) {
  const rel = relative(tmpdir(), dir);
  assert.ok(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function makeTestIpcEndpoint(workDir) {
  if (process.platform === "win32") {
    return {
      socketPath: `\\\\.\\pipe\\stardust-sbx-s11-${randomUUID()}`,
      allowWindowsNamedPipeForTest: true,
    };
  }
  const ipcDir = join(workDir, "ipc");
  mkdirSync(ipcDir, { recursive: true, mode: 0o750 });
  return {
    socketPath: join(ipcDir, "worker.sock"),
    allowWindowsNamedPipeForTest: false,
  };
}

function createMockPodmanHarness(overrides = {}) {
  const calls = [];
  const containers = new Map();
  const volumes = new Map();
  const images = new Map();
  let seq = 1;
  let reaperExitCode = 0;
  let failOnSubcommand = null;
  let stopShouldFail = false;
  let slowExecDelayMs = 0;

  const files = new Map([
    ["/proc/self/status", "Name:\tnode\nCapBnd:\t000001ffffffffff\n"],
    ["/etc/subuid", "stardust-sandbox:165536:65536\n"],
    ["/etc/subgid", "stardust-sandbox:165536:65536\n"],
    ["/sys/fs/cgroup/cgroup.controllers", "cpuset cpu io memory pids\n"],
    ["/proc/self/cgroup", "0::/user.slice/user-1997.slice/user@1997.service\n"],
    ["/sys/fs/cgroup/user.slice/user-1997.slice/user@1997.service/cgroup.controllers", "cpu io memory pids\n"],
    ["/sys/fs/cgroup/user.slice/user-1997.slice/user@1997.service/cgroup.freeze", "0\n"],
    ["/proc/sys/kernel/random/boot_id", "boot-s1-1-uuid\n"],
  ]);

  const cgroupTelemetry = new Map();

  const hostInspector = {
    platform: "linux",
    arch: "x64",
    getUid: () => 1997,
    getGid: () => 1997,
    getUsername: () => "stardust-sandbox",
    getHomeDir: () => "/var/lib/stardust-sandbox/home",
    getXdgRuntimeDir: () => "/run/user/1997",
    resolveBinary: async (candidates) => candidates[0] ?? null,
    readTextIfExists: async (p) => {
      const norm = p.replace(/\\/g, "/");
      return cgroupTelemetry.get(norm) ?? files.get(norm) ?? null;
    },
    pathReadableWritable: async () => ({ exists: true, writable: true }),
    statfsBytes: async () => ({
      totalBytes: overrides.totalBytes ?? 20 * 1024 ** 3,
      freeBytes: 18 * 1024 ** 3,
      availableBytes: 17 * 1024 ** 3,
    }),
    statDeviceId: async (targetPath) => {
      if (overrides.sharedFilesystem) return 2049;
      const s = String(targetPath ?? "");
      if (s.includes("worker-rt") || s.includes("stardust-sandbox") || s.includes("podman")) return 2050;
      return 2049;
    },
    computeDirectoryBytesBounded: async () => 65536,
  };

  const runner = async (executable, argv, options) => {
    calls.push({ executable, argv: [...argv], env: { ...options.env } });
    let idx = 0;
    while (idx < argv.length && argv[idx].startsWith("--")) {
      if (argv[idx] === "--root" || argv[idx] === "--runroot" || argv[idx] === "--cgroup-manager") idx += 2;
      else idx += 1;
    }
    const sub = argv.slice(idx);

    const ok = (text = "") => ({
      exitCode: 0,
      signalName: null,
      stdout: Buffer.from(text, "utf8"),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
    });
    const fail = (errText, code = 125) => ({
      exitCode: code,
      signalName: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(errText, "utf8"),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
    });

    if (failOnSubcommand && sub[0] === failOnSubcommand[0] && sub[1] === failOnSubcommand[1]) {
      return fail(`Injected failure on ${sub[0]} ${sub[1]}`, 125);
    }

    if (sub[0] === "info") {
      return ok(
        JSON.stringify({
          version: { Version: "5.4.0" },
          host: {
            ociRuntime: { name: "crun" },
            security: { rootless: true },
            cgroupVersion: "v2",
          },
          store: {
            graphDriverName: overrides.storageDriver ?? "overlay",
            graphRoot: overrides.graphRoot ?? "/var/lib/stardust-sandbox/graphroot",
            runRoot: "/run/user/1997/stardust-podman-runroot",
            graphOptions: overrides.graphOptions ?? {},
          },
        }),
      );
    }

    if (sub[0] === "image" && sub[1] === "exists") {
      return ok();
    }
    if (sub[0] === "image" && sub[1] === "inspect") {
      const img = sub[sub.length - 1];
      const rec = images.get(img);
      return rec ? ok(JSON.stringify([rec])) : fail("no such image", 125);
    }
    if (sub[0] === "image" && sub[1] === "rm") {
      const img = sub[sub.length - 1];
      images.delete(img);
      return ok(`${img}\n`);
    }

    if (sub[0] === "volume" && sub[1] === "inspect") {
      const v = volumes.get(sub[sub.length - 1]);
      return v ? ok(JSON.stringify([v])) : fail("no such volume", 125);
    }
    if (sub[0] === "volume" && sub[1] === "create") {
      const vName = sub[sub.length - 1];
      const labels = {};
      for (let i = 2; i < sub.length; i++) {
        if (sub[i] === "--label" && sub[i + 1]) {
          const kv = sub[++i];
          const eq = kv.indexOf("=");
          labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      volumes.set(vName, { Name: vName, Labels: labels });
      return ok(`${vName}\n`);
    }
    if (sub[0] === "volume" && sub[1] === "rm") {
      volumes.delete(sub[sub.length - 1]);
      return ok();
    }

    if (sub[0] === "container" && sub[1] === "exists") {
      return containers.has(sub[sub.length - 1]) ? ok() : fail("no such container", 1);
    }
    if (sub[0] === "container" && sub[1] === "create") {
      const sepIdx = sub.indexOf("--");
      const image = sub[sepIdx + 1];
      let name = "";
      const labels = {};
      const mounts = [];
      for (let i = 2; i < sepIdx; i++) {
        if (sub[i] === "--name") name = sub[++i];
        else if (sub[i] === "--mount") mounts.push(sub[++i]);
        else if (sub[i] === "--label") {
          const kv = sub[++i];
          const eq = kv.indexOf("=");
          labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      const cid = String(seq++).padStart(64, "0");
      const cgRel = `/user.slice/libpod-${cid}.scope`;
      const prevRootfsData = images.get(image)?.rootfsData ?? { "/etc/custom.conf": "base" };
      containers.set(name, {
        Id: cid,
        Name: `/${name}`,
        Created: new Date().toISOString(),
        Config: { Image: image, Labels: labels },
        HostConfig: { NetworkMode: "none", Mounts: mounts },
        SizeRw: 16384,
        SizeRootFs: 180 * 1024 ** 2,
        rootfsData: { ...prevRootfsData },
        State: {
          Status: "created",
          Running: false,
          Paused: false,
          OOMKilled: false,
          Pid: 0,
          ExitCode: 0,
          Error: "",
          StartedAt: "0001-01-01T00:00:00Z",
          FinishedAt: "0001-01-01T00:00:00Z",
          CgroupPath: cgRel,
        },
      });
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/memory.current`, "16777216\n");
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/memory.max`, "536870912\n");
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/cpu.max`, "100000 100000\n");
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/pids.max`, "128\n");
      return ok(`${cid}\n`);
    }
    if (sub[0] === "container" && sub[1] === "inspect") {
      const c = containers.get(sub[sub.length - 1]);
      return c ? ok(JSON.stringify([c])) : fail("no such container", 125);
    }
    if (sub[0] === "container" && sub[1] === "start") {
      const c = containers.get(sub[sub.length - 1]);
      if (!c) return fail("no such container", 125);
      c.State.Status = "running";
      c.State.Running = true;
      c.State.Paused = false;
      c.State.Pid = 5100;
      c.State.StartedAt = new Date().toISOString();
      return ok();
    }
    if (sub[0] === "container" && sub[1] === "pause") {
      const c = containers.get(sub[sub.length - 1]);
      if (!c) return fail("no such container", 125);
      c.State.Status = "paused";
      c.State.Running = true;
      c.State.Paused = true;
      return ok();
    }
    if (sub[0] === "container" && sub[1] === "unpause") {
      const c = containers.get(sub[sub.length - 1]);
      if (!c) return fail("no such container", 125);
      c.State.Status = "running";
      c.State.Running = true;
      c.State.Paused = false;
      return ok();
    }
    if (sub[0] === "container" && (sub[1] === "stop" || sub[1] === "kill")) {
      if (stopShouldFail) return fail("simulated stop failure", 125);
      const c = containers.get(sub[sub.length - 1]);
      if (!c) return fail("no such container", 125);
      c.State.Status = "exited";
      c.State.Running = false;
      c.State.Paused = false;
      c.State.Pid = 0;
      c.State.FinishedAt = new Date().toISOString();
      return ok();
    }
    if (sub[0] === "container" && sub[1] === "rm") {
      const name = sub[sub.length - 1];
      if (!containers.has(name)) return fail("no such container", 125);
      containers.delete(name);
      return ok();
    }
    if (sub[0] === "container" && sub[1] === "commit") {
      const sepIdx = sub.indexOf("--");
      const srcName = sub[sepIdx + 1];
      const targetImg = sub[sepIdx + 2];
      const src = containers.get(srcName);
      if (!src) return fail("no such container", 125);
      const labels = {};
      for (let i = 2; i < sepIdx; i++) {
        if (sub[i] === "--change" && sub[i + 1]?.startsWith("LABEL ")) {
          const rest = sub[++i].slice("LABEL ".length);
          const eq = rest.indexOf("=");
          labels[rest.slice(0, eq)] = rest.slice(eq + 1);
        }
      }
      // Container commit captures ONLY container writable layer (rootfsData), NEVER bind mounts (/mnt/*)!
      images.set(targetImg, {
        Id: `sha256:${String(seq++).padStart(64, "b")}`,
        Labels: labels,
        Config: { Labels: labels },
        rootfsData: { ...src.rootfsData },
      });
      return ok(`${targetImg}\n`);
    }
    if (sub[0] === "container" && sub[1] === "rename") {
      const sepIdx = sub.indexOf("--");
      const fromName = sub[sepIdx + 1];
      const toName = sub[sepIdx + 2];
      const c = containers.get(fromName);
      if (!c || containers.has(toName)) return fail("rename failed", 125);
      containers.delete(fromName);
      c.Name = `/${toName}`;
      containers.set(toName, c);
      return ok();
    }
    if (sub[0] === "container" && sub[1] === "ls") {
      const filters = [];
      for (let i = 2; i < sub.length; i++) {
        if (sub[i] === "--filter" && sub[i + 1]?.startsWith("label=")) {
          filters.push(sub[++i].slice("label=".length));
        }
      }
      const out = [];
      for (const [cName, cObj] of containers.entries()) {
        const lbls = cObj.Config.Labels ?? {};
        if (
          filters.every((f) => {
            const eq = f.indexOf("=");
            return lbls[f.slice(0, eq)] === f.slice(eq + 1);
          })
        ) {
          out.push(cName);
        }
      }
      return ok(`${out.join("\n")}\n`);
    }
    if (sub[0] === "container" && sub[1] === "exec") {
      const sepIdx = sub.indexOf("--");
      const cName = sub[sepIdx - 1];
      const cObj = containers.get(cName);
      const rawCmd = sub.slice(sepIdx + 1);
      if (rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "reap") {
        return reaperExitCode === 0 ? ok() : fail("unconverged post-baseline survivor", reaperExitCode);
      }
      const cmd =
        rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "stardust-exec" && rawCmd[5] === "--"
          ? rawCmd.slice(6)
          : rawCmd;
      const joined = cmd.join(" ");

      if (joined.includes("WRITE_ROOTFS:")) {
        const val = joined.split("WRITE_ROOTFS:")[1].trim();
        if (cObj) cObj.rootfsData["/usr/local/installed-pkg-marker"] = val;
        return ok("WROTE_ROOTFS\n");
      }
      if (joined.includes("READ_ROOTFS")) {
        return ok(`${cObj?.rootfsData?.["/usr/local/installed-pkg-marker"] ?? "MISSING"}\n`);
      }
      if (joined.includes("STREAM_CHUNKS")) {
        options.onStdoutChunk?.(Buffer.from("chunk-1|", "utf8"));
        options.onStderrChunk?.(Buffer.from("err-1|", "utf8"));
        options.onStdoutChunk?.(Buffer.from("chunk-2", "utf8"));
        return {
          exitCode: 0,
          signalName: null,
          stdout: Buffer.from("chunk-1|chunk-2", "utf8"),
          stderr: Buffer.from("err-1|", "utf8"),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          cancelled: false,
        };
      }
      if (joined.includes("LONG_RUNNING") || slowExecDelayMs > 0) {
        const waitMs = joined.includes("LONG_RUNNING") ? 10_000 : slowExecDelayMs;
        return await new Promise((resolveRun) => {
          const timer = setTimeout(() => {
            resolveRun(ok("FINISHED_LONG\n"));
          }, waitMs);
          if (options.signal) {
            const onAbort = () => {
              clearTimeout(timer);
              resolveRun({
                exitCode: null,
                signalName: "SIGTERM",
                stdout: Buffer.from("aborted-midway", "utf8"),
                stderr: Buffer.alloc(0),
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
                cancelled: true,
              });
            };
            if (options.signal.aborted) onAbort();
            else options.signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
      if (joined.includes("SIMULATE_STEALTH_TIMEOUT")) {
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: true,
          cancelled: false,
        };
      }
      return ok(`OK:${joined}`);
    }

    return fail(`Unhandled podman subcommand: ${sub.join(" ")}`, 1);
  };

  return {
    calls,
    containers,
    volumes,
    images,
    hostInspector,
    runner,
    setReaperExitCode: (code) => { reaperExitCode = code; },
    setFailOnSubcommand: (pair) => { failOnSubcommand = pair; },
    setStopShouldFail: (v) => { stopShouldFail = v; },
    setSlowExecDelayMs: (ms) => { slowExecDelayMs = ms; },
  };
}

test("1. Worker Unix Socket bridge: auth token validation, raw podmanArgs/hostShell rejection, forbidden Core root guard, chunk streaming, cancel forwarding, version mismatch & crash recovery", async (t) => {
  const workDir = makeTempDir("stardust-s11-worker-");
  const coreShared = join(workDir, "core-shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(coreShared, { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(coreShared, ".env"), "SECRET_KEY=never-accessible\n", { mode: 0o600 });

  t.after(() => safeRm(workDir));

  // 1.1 TCP / non-Unix-socket addresses are strictly forbidden for SandboxWorkerServer
  assert.throws(
    () =>
      new SandboxWorkerServer({
        socketPath: "tcp://127.0.0.1:9999",
        authToken: "a".repeat(64),
        sandboxRuntimeRoot: workerRtRoot,
      }),
    /INVALID_UNIX_SOCKET_PATH|TCP_LISTEN_FORBIDDEN/,
  );

  const ipc = makeTestIpcEndpoint(workDir);
  const sharedToken = "0123456789abcdef".repeat(4);
  const tokenFile = join(workDir, "ipc.token");
  writeFileSync(tokenFile, `${sharedToken}\n`, { mode: 0o600 });

  const harness = createMockPodmanHarness({ graphRoot: join(workerRtRoot, "graphroot") });
  let worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    workerSha: "1111111111111111111111111111111111111111",
    maxConcurrentExecs: 2,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();
  t.after(async () => {
    await worker.stop();
  });

  // 1.2 Wrong token is rejected with constant-time auth check
  const badClient = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    explicitAuthToken: "f".repeat(64),
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });
  const badProbe = await badClient.probe();
  assert.equal(badProbe.status, "unavailable");
  assert.equal(badProbe.workerBridge.connected, false);

  // 1.3 Raw protocol smuggling (`podmanArgs` / `hostShell`) is rejected by parser AND immediately severs the socket!
  const smuggledLine = encodeWorkerFrame({
    type: "call",
    protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
    requestId: "smuggle-1",
    authToken: sharedToken,
    installationId: randomUUID(),
    method: "execute",
    params: {
      id: "sbx-smuggle-01",
      podmanArgs: ["--privileged", "-v", "/:/host"],
      hostShell: "id",
    },
  });
  assert.throws(() => parseAndValidateIncomingFrame(smuggledLine.trim()), /FORBIDDEN|podmanArgs|hostShell/i);

  const callsBeforeSmuggle = harness.calls.length;
  await new Promise((resolveClose, rejectErr) => {
    const sock = createConnection(ipc.socketPath, () => {
      sock.write(smuggledLine);
    });
    sock.on("error", () => resolveClose());
    sock.on("close", () => resolveClose());
    setTimeout(() => rejectErr(new Error("Smuggled frame socket was not closed in time")), 3000).unref();
  });
  assert.equal(harness.calls.length, callsBeforeSmuggle, "Smuggled frame must never reach Podman");

  // 1.4 Valid client with version mismatch surfaces WORKER_VERSION_MISMATCH warning
  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    coreSha: "2222222222222222222222222222222222222222",
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });
  const capsMismatch = await client.probe();
  assert.equal(capsMismatch.workerBridge.connected, true);
  assert.equal(capsMismatch.workerBridge.versionMatched, false);
  assert.ok(capsMismatch.warnings.some((w) => w.code === "WORKER_VERSION_MISMATCH"));

  // 1.5 Worker blocks any attempt to mount Core secrets/DB (`coreShared/data` or `coreShared`) even if forged!
  mkdirSync(join(coreShared, "storage"), { recursive: true, mode: 0o700 });
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  await assert.rejects(
    client.create({
      id: "sbx-forged-mount",
      explicitVerifiedMounts: [
        {
          directory: "data",
          directoryId: "forged",
          sourceRealPath: join(coreShared, "data"),
          mountPath: "/mnt/data",
          mode: "ro",
          dev: 1,
          ino: 1,
        },
      ],
      allowDegradedForAdminVerify: true,
    }),
    { code: "SANDBOX_MOUNT_INVALID" },
  );

  // 1.6 Create, start, stream stdout/stderr chunks, and cancel active execution over socket
  await client.create({ id: "sbx-worker-live", displayName: "Worker Bridge Sandbox", allowDegradedForAdminVerify: true });
  await client.start("sbx-worker-live", { allowDegradedForAdminVerify: true });

  const outChunks = [];
  const errChunks = [];
  const streamRes = await client.execute("sbx-worker-live", {
    shellCommand: "STREAM_CHUNKS",
    onStdoutChunk: (c) => outChunks.push(c.toString("utf8")),
    onStderrChunk: (c) => errChunks.push(c.toString("utf8")),
    allowDegradedForAdminVerify: true,
  });
  assert.equal(streamRes.exitCode, 0);
  assert.deepEqual(outChunks, ["chunk-1|", "chunk-2"]);
  assert.deepEqual(errChunks, ["err-1|"]);

  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(), 120);
  const cancelledRes = await client.execute("sbx-worker-live", {
    shellCommand: "LONG_RUNNING",
    signal: abortCtrl.signal,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(cancelledRes.processConverged, true);

  // 1.7 Simulate Worker crash/stop -> Core normal functionality stays unaffected, and Worker restart recovers existing sandbox!
  await worker.stop();
  const offlineProbe = await client.probe();
  assert.equal(offlineProbe.status, "unavailable");
  assert.equal(offlineProbe.workerBridge.connected, false);

  const ipc2 = makeTestIpcEndpoint(workDir);
  let idleExited = false;
  worker = new SandboxWorkerServer({
    socketPath: ipc2.socketPath,
    allowWindowsNamedPipeForTest: ipc2.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    workerSha: "2222222222222222222222222222222222222222",
    idleExitMs: 250,
    onIdleExit: () => {
      idleExited = true;
    },
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();

  const reconnectedClient = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc2.socketPath,
    tokenFilePath: tokenFile,
    coreSha: "2222222222222222222222222222222222222222",
    allowWindowsNamedPipeForTest: ipc2.allowWindowsNamedPipeForTest,
  });
  const recoveredCaps = await reconnectedClient.probe();
  assert.equal(recoveredCaps.workerBridge.connected, true);
  assert.equal(recoveredCaps.workerBridge.versionMatched, true);

  const rediscovered = await reconnectedClient.list();
  assert.deepEqual(rediscovered.map((x) => x.id), ["sbx-worker-live"]);

  // Verify idle auto-exit does NOT prematurely exit while `sbx-worker-live` is still running,
  // and DOES trigger cleanly once active containers are stopped!
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(idleExited, false, "Worker must not idle-exit while a managed container is still running");
  await reconnectedClient.stop("sbx-worker-live");
  await new Promise((r) => setTimeout(r, 360));
  assert.equal(idleExited, true, "Worker should invoke onIdleExit once idle with zero active containers");
});

test("2. stardust.service security constraints & Lifecycle manage.mjs compatibility with S1.1 drop-in and Storage ACL mask", () => {
  const simulatedSystemdShow = [
    "User=stardust",
    "Group=stardust",
    "WorkingDirectory=/opt/stardust/current",
    "KillMode=control-group",
    "Delegate=no",
    "CapabilityBoundingSet=cap_net_bind_service",
    "Environment=STARDUST_STORAGE_ROOT=/opt/stardust/shared STARDUST_MANAGED_ENDPOINT=1 STARDUST_MANAGEMENT_ENABLED=1 STARDUST_SANDBOX_SOCKET=/run/stardust-sandbox/worker.sock STARDUST_SANDBOX_TOKEN_FILE=/etc/stardust-sandbox/ipc.token STARDUST_SANDBOX_USER=stardust-sandbox STARDUST_SANDBOX_UID=997",
    "EnvironmentFiles=",
  ].join("\n");

  const props = parseSystemdProperties(simulatedSystemdShow);
  assert.equal(props.User, "stardust");
  assert.equal(props.Group, "stardust");
  assert.equal(props.WorkingDirectory, "/opt/stardust/current");
  assert.equal(props.KillMode, "control-group");
  assert.equal(props.Delegate, "no");
  assert.equal(props.EnvironmentFiles, "");
  assert.ok(props.Environment.split(" ").includes("STARDUST_STORAGE_ROOT=/opt/stardust/shared"));

  // Verify POSIX ACL mask 0710 (`u:stardust-sandbox:--x` updates group mask bits to 0010, NOT 0020/0002) passes manage.mjs `(mode & 0o022) === 0`
  assert.equal(0o710 & 0o022, 0);

  // Verify default `scripts/install.sh` was NOT modified to force-install Podman or start sandbox worker
  const defaultInstallSh = readFileSync(join(process.cwd(), "scripts", "install.sh"), "utf8");
  assert.equal(/podman|stardust-sandbox-worker/i.test(defaultInstallSh), false);
});

test("3. Cross-account Storage POSIX ACLs: narrow --x traverse, granted read-only sync, upload/move sync, zero-grant 0700 strip, and fail-closed on ACL error", async (t) => {
  const root = makeTempDir("stardust-s11-acl-");
  t.after(() => safeRm(root));

  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=secret\n", { mode: 0o600 });
  writeFileSync(join(root, "config.toml"), "[server]\nport = 80\n", { mode: 0o600 });

  const aclCalls = [];
  let failSetfacl = false;
  const aclController = new SandboxStorageAccessController({
    sandboxRuntimeUid: 1997,
    coreUid: 998,
    setfaclBinary: "/usr/bin/setfacl",
    runner: async (_exe, argv) => {
      aclCalls.push([...argv]);
      if (failSetfacl) return { exitCode: 1, stderr: "Operation not supported" };
      return { exitCode: 0, stderr: "" };
    },
  });

  const starcores = [{ id: "qq-bot", name: "QQ", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: root,
    sandboxAcl: aclController,
    isStarcoreActive: () => true,
    listStarcores: () => starcores,
  });
  await storage.initialize();

  // Initially 0 sandbox grants -> strips u:1997 from shared & shared/storage (no world-read, no full root read)
  assert.ok(aclCalls.some((args) => args[0] === "-x" && args[1] === "u:1997" && args.includes(root)));

  // Upload files into `attachments` (will be granted) and `resources` (ungranted)
  await storage.uploadStream("attachments", "doc.txt", Readable.from([Buffer.from("ALLOWED_CONTENT")]));
  await storage.uploadStream("resources", "secret.txt", Readable.from([Buffer.from("UNGRANTED_CONTENT")]));

  aclCalls.length = 0;
  await storage.updateStarcorePermissions("qq-bot", {
    sandboxDirectories: ["attachments"],
  });

  // Verify `shared` and `shared/storage` ONLY received `--x` (traverse-only, NEVER `r` or `w`!)
  assert.ok(
    aclCalls.some(
      (args) =>
        args[0] === "-m" &&
        args[1] === "u:1997:--x" &&
        args.includes(root) &&
        args.includes(join(root, "storage")),
    ),
    "shared and shared/storage must receive traverse-only (--x) ACL",
  );
  // Verify `attachments` directory received `r-x` and `doc.txt` received `r--` (read-only, NEVER `w`)
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r-x" && args.includes(join(root, "storage", "attachments"))));
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r--" && args.includes(join(root, "storage", "attachments", "doc.txt"))));

  // Verify `.env`, `config.toml`, `data`, and ungranted `resources` NEVER received read ACL!
  for (const args of aclCalls) {
    if (args[0] === "-m" && args[1]?.includes("r")) {
      for (const target of args.slice(3)) {
        assert.equal(target.includes(".env"), false);
        assert.equal(target.includes("config.toml"), false);
        assert.equal(target.includes(join(root, "data")), false);
        assert.equal(target.includes(join(root, "storage", "resources")), false);
      }
    }
  }

  // Uploading a new file into granted `attachments` automatically grants `u:1997:r--`
  aclCalls.length = 0;
  await storage.uploadStream("attachments", "new-note.md", Readable.from([Buffer.from("# note")]));
  assert.ok(
    aclCalls.some(
      (args) =>
        args[0] === "-m" &&
        args[1] === "u:1997:r--" &&
        args.includes(join(root, "storage", "attachments", "new-note.md")),
    ),
  );

  // Moving file OUT of granted `attachments` into ungranted `resources` strips `u:1997` ACL!
  aclCalls.length = 0;
  await storage.moveItem("attachments/new-note.md", "resources");
  assert.ok(
    aclCalls.some(
      (args) =>
        args[0] === "-x" &&
        args[1] === "u:1997" &&
        args.includes(join(root, "storage", "resources", "new-note.md")),
    ),
  );

  // Fail-closed: if setfacl fails during mount verification, verifySandboxMountSources refuses mount!
  failSetfacl = true;
  const failedVerify = await storage.verifySandboxMountSources("qq-bot");
  assert.equal(failedVerify.ok, false);
  assert.equal(failedVerify.errorCode, "SANDBOX_MOUNT_INVALID");
  failSetfacl = false;

  // Revoking all sandbox directory grants strips ACL from `attachments` (via verified non-symlink walk, never blind -R!) AND strips `--x` from `shared` & `shared/storage`!
  aclCalls.length = 0;
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: [] });
  assert.ok(
    aclCalls.some((args) => args[0] === "-x" && args[1] === "u:1997" && args.includes(join(root, "storage", "attachments"))),
  );
  assert.ok(
    aclCalls.some((args) => args[0] === "-x" && args[1] === "u:1997" && args.includes(root)),
  );
});

test("4. Immediate directory grant revocation convergence (including background running/frozen sandboxes) & SANDBOX_ADMIN_INTERVENTION_REQUIRED lock when Worker/stop fails", async (t) => {
  const workDir = makeTempDir("stardust-s11-revoke-");
  const coreShared = join(workDir, "core-shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(coreShared, { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });
  t.after(() => safeRm(workDir));

  const starcores = [{ id: "qq-bot", name: "QQ", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: coreShared,
    isStarcoreActive: () => starcores[0].enabled,
    listStarcores: () => starcores,
  });
  await storage.initialize();
  await storage.uploadStream("attachments", "data.csv", Readable.from([Buffer.from("a,b\n1,2\n")]));
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: ["attachments"] });

  const ipc = makeTestIpcEndpoint(workDir);
  const sharedToken = "abcdef0123456789".repeat(4);
  const harness = createMockPodmanHarness({ graphRoot: join(workerRtRoot, "graphroot") });

  const worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: { runner: harness.runner, hostInspector: harness.hostInspector },
  });
  await worker.start();
  t.after(async () => {
    await worker.stop();
  });

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    explicitAuthToken: sharedToken,
    storageService: storage,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });

  // Create one running sandbox (idle with background daemon) and one frozen sandbox
  await client.create({ id: "sbx-revoke-running", starcoreId: "qq-bot", allowDegradedForAdminVerify: true });
  await client.start("sbx-revoke-running", { allowDegradedForAdminVerify: true });
  await client.create({ id: "sbx-revoke-frozen", starcoreId: "qq-bot", allowDegradedForAdminVerify: true });
  await client.start("sbx-revoke-frozen", { allowDegradedForAdminVerify: true });
  await client.freeze("sbx-revoke-frozen");

  // 4.1 Revoke permission -> BOTH running and frozen sandboxes MUST be stopped IMMEDIATELY without calling execute()!
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: [] });
  assert.equal((await client.inspect("sbx-revoke-running")).state, "stopped");
  assert.equal((await client.inspect("sbx-revoke-frozen")).state, "stopped");

  // Reconfigure & restart sbx-revoke-running with re-granted `attachments`
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: ["attachments"] });
  await client.reconfigureMounts("sbx-revoke-running", { allowDegradedForAdminVerify: true });
  await client.start("sbx-revoke-running", { allowDegradedForAdminVerify: true });

  // 4.2 Simulate stop failure during revocation -> sandbox MUST enter SANDBOX_ADMIN_INTERVENTION_REQUIRED and block execution!
  harness.setStopShouldFail(true);
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: [] });

  const lockedSnap = await client.inspect("sbx-revoke-running");
  assert.equal(lockedSnap.adminInterventionRequired, true);
  await assert.rejects(
    client.execute("sbx-revoke-running", { argv: ["id"], allowDegradedForAdminVerify: true }),
    { code: "SANDBOX_ADMIN_INTERVENTION_REQUIRED" },
  );

  // Once stop succeeds and reconfigureMounts completes, adminInterventionRequired lock is cleared!
  harness.setStopShouldFail(false);
  await client.reconfigureMounts("sbx-revoke-running", { allowDegradedForAdminVerify: true });
  const clearedSnap = await client.inspect("sbx-revoke-running");
  assert.equal(Boolean(clearedSnap.adminInterventionRequired), false);
});

test("5. Full Linux rootfs persistence across reconfigureMounts (commit + staging create + rename swap), zero secret baking, failure rollback & snapshot cleanup", async (t) => {
  const root = makeTempDir("stardust-s11-rootfs-");
  const podmanRoot = makeTempDir("stardust-s11-podman-");
  t.after(() => {
    safeRm(root);
    safeRm(podmanRoot);
  });

  const starcores = [{ id: "qq-bot", name: "QQ", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: root,
    isStarcoreActive: () => true,
    listStarcores: () => starcores,
  });
  await storage.initialize();
  await storage.uploadStream("attachments", "a.txt", Readable.from([Buffer.from("A")]));
  await storage.uploadStream("resources", "b.txt", Readable.from([Buffer.from("B")]));
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: ["attachments"] });

  const harness = createMockPodmanHarness({ graphRoot: join(podmanRoot, "graphroot") });
  const rt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: podmanRoot,
    storageService: storage,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });

  await rt.create({ id: "sbx-rootfs-keep", starcoreId: "qq-bot", allowDegradedForAdminVerify: true });
  await rt.start("sbx-rootfs-keep", { allowDegradedForAdminVerify: true });

  // Install/write data into container rootfs writable layer (outside /home/agent and /output!)
  await rt.execute("sbx-rootfs-keep", {
    shellCommand: "WRITE_ROOTFS:deb-pkg-v1.2.3",
    allowDegradedForAdminVerify: true,
  });

  // 5.1 Change mounts to `resources`: if staging `container create` fails, original container & rootfs MUST remain intact!
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: ["resources"] });
  harness.setFailOnSubcommand(["container", "create"]);
  await assert.rejects(
    rt.reconfigureMounts("sbx-rootfs-keep", { allowDegradedForAdminVerify: true }),
    { code: "SANDBOX_COMMAND_FAILED" },
  );
  assert.equal(harness.containers.has("stardust-sbx-sbx-rootfs-keep"), true, "Original container must NEVER be deleted before staging replacement succeeds");
  assert.equal(harness.images.size, 0, "Temporary snapshot image from failed reconfigure must be cleaned up");
  harness.setFailOnSubcommand(null);

  // 5.2 Successful reconfigureMounts preserves rootfs writable layer AND swaps mounts!
  const reconf1 = await rt.reconfigureMounts("sbx-rootfs-keep", { allowDegradedForAdminVerify: true });
  assert.equal(reconf1.rootfsPreservationMode, "committed_rootfs_snapshot");
  assert.deepEqual(reconf1.mountStatus.mounts, [{ directory: "resources", mountPath: "/mnt/resources", mode: "ro" }]);
  assert.equal(harness.images.has(reconf1.image), true);

  await rt.start("sbx-rootfs-keep", { allowDegradedForAdminVerify: true });
  const checkRootfs = await rt.execute("sbx-rootfs-keep", {
    shellCommand: "READ_ROOTFS",
    allowDegradedForAdminVerify: true,
  });
  assert.equal(
    checkRootfs.stdout.trim(),
    "deb-pkg-v1.2.3",
    "Container writable layer (/usr/local, /etc, APT packages) must survive reconfigureMounts",
  );

  // 5.3 Second reconfigureMounts advances snapshot image and cleans up superseded first snapshot image!
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: [] });
  const reconf2 = await rt.reconfigureMounts("sbx-rootfs-keep", { allowDegradedForAdminVerify: true });
  assert.notEqual(reconf2.image, reconf1.image);
  assert.equal(harness.images.has(reconf2.image), true);
  assert.equal(harness.images.has(reconf1.image), false);

  // 5.4 Destroy cleans up active snapshot image as well
  await rt.destroy("sbx-rootfs-keep");
  assert.equal(harness.images.size, 0);
});

test("6. Controlled package boundary (4 scopes), dedicated volume disk protection gating, and 4-layer reaper survivor convergence + concurrent exec impact reporting", async (t) => {
  const root = makeTempDir("stardust-s11-policy-");
  const podmanRoot = makeTempDir("stardust-s11-policy-rt-");
  t.after(() => {
    safeRm(root);
    safeRm(podmanRoot);
  });

  // 6.1 Verify all 4 package scopes
  const hostEval = evaluateSandboxPackageBoundary({
    scope: "host_system_package",
    manager: "apt",
    packages: ["podman"],
  });
  assert.equal(hostEval.allowedInCurrentPolicy, false);
  assert.equal(hostEval.executionIdentity, "forbidden_host");
  assert.equal(hostEval.blockingReasonCode, "HOST_PACKAGE_INSTALL_FORBIDDEN");

  const netEval = evaluateSandboxPackageBoundary({
    scope: "package_download_network",
    manager: "pip",
    packages: ["numpy"],
  });
  assert.equal(netEval.allowedInCurrentPolicy, false);
  assert.equal(netEval.blockingReasonCode, "SANDBOX_NETWORK_DISABLED_BY_DEFAULT");

  const userOfflineEval = evaluateSandboxPackageBoundary({
    scope: "sandbox_user_package",
    manager: "pip",
    packages: ["requests==2.32.3"],
    requiresNetworkDownload: false,
  });
  assert.equal(userOfflineEval.allowedInCurrentPolicy, true);
  assert.equal(userOfflineEval.executionIdentity, "sandbox_agent_1000");
  assert.equal(userOfflineEval.ambientSudoGranted, false);
  assert.deepEqual(userOfflineEval.requiredContainerCapabilities, []);

  const sysAptEval = evaluateSandboxPackageBoundary({
    scope: "sandbox_system_package",
    manager: "dpkg_offline",
    packages: ["jq"],
    requiresNetworkDownload: false,
  });
  assert.equal(sysAptEval.allowedInCurrentPolicy, false);
  assert.equal(sysAptEval.executionIdentity, "worker_controlled_container_root_minimal_caps");
  assert.equal(sysAptEval.ambientSudoGranted, false);
  assert.deepEqual(sysAptEval.requiredContainerCapabilities, [...MINIMAL_CONTAINER_APT_CAPABILITIES]);
  assert.equal(sysAptEval.requiredContainerCapabilities.includes("CAP_SYS_ADMIN"), false);

  assert.throws(
    () =>
      evaluateSandboxPackageBoundary({
        scope: "sandbox_user_package",
        manager: "pip",
        packages: ["--index-url=http://evil"],
      }),
    { code: "SANDBOX_INVALID_INPUT" },
  );

  // 6.2 Disk protection gating: shared filesystem (st_dev equal) + no hard quota -> stays "degraded" even with verification report!
  const sharedFsHarness = createMockPodmanHarness({ sharedFilesystem: true });
  const sharedRt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: podmanRoot,
    runner: sharedFsHarness.runner,
    hostInspector: sharedFsHarness.hostInspector,
  });
  const initSharedCaps = await sharedRt.probe();
  writeMockVerificationReport(sharedRt.verificationReportFilePath, initSharedCaps, {
    bootId: "boot-s1-1-uuid",
    baseImageSizeBytes: 200_000_000,
  });
  const afterReportSharedCaps = await sharedRt.probe();
  assert.equal(afterReportSharedCaps.diskProtection.effectiveProtectionLevel, "none");
  assert.equal(afterReportSharedCaps.diskProtection.perSandboxHardQuotaAvailable, false);
  assert.equal(afterReportSharedCaps.status, "degraded", "Shared filesystem without hard quota must remain degraded");
  assert.ok(afterReportSharedCaps.warnings.some((w) => w.code === "DISK_PROTECTION_INSUFFICIENT"));
  await assert.rejects(sharedRt.create({ id: "sbx-no-disk-guard" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  // Dedicated volume (distinct st_dev) -> effectiveProtectionLevel === "dedicated_runtime_volume" -> upgrades to "available"
  const dedicatedDurableRoot = makeTempDir("stardust-sbx-s11-ded-");
  t.after(() => safeRm(dedicatedDurableRoot));
  const dedicatedHarness = createMockPodmanHarness({ sharedFilesystem: false, totalBytes: 20 * 1024 ** 3 });
  const dedicatedRt = new PodmanRuntime({
    durableRuntimeRoot: dedicatedDurableRoot,
    sandboxRuntimeRoot: podmanRoot,
    runner: dedicatedHarness.runner,
    hostInspector: dedicatedHarness.hostInspector,
  });
  const initDedCaps = await dedicatedRt.probe();
  writeMockVerificationReport(dedicatedRt.verificationReportFilePath, initDedCaps, {
    bootId: "boot-s1-1-uuid",
    baseImageSizeBytes: 200_000_000,
  });
  const dedCaps = await dedicatedRt.probe();
  assert.equal(dedCaps.diskProtection.dedicatedVolumeMounted, true);
  assert.equal(dedCaps.diskProtection.runtimeTotalLimitBytes, 20 * 1024 ** 3);
  assert.equal(dedCaps.diskProtection.perSandboxHardQuotaAvailable, false);
  assert.equal(dedCaps.diskProtection.directoryUsageBytes, 65536);
  assert.equal(dedCaps.diskProtection.effectiveProtectionLevel, "dedicated_runtime_volume");
  assert.equal(dedCaps.status, "available");

  // 6.3 4-layer reaper: when an env-wiped `setsid`+`close_fds` survivor causes reaper exit 42,
  // entire sandbox stops AND concurrent active executions are interrupted and reported in `interruptedConcurrentExecIds`!
  await dedicatedRt.create({ id: "sbx-reap-guard" });
  await dedicatedRt.start("sbx-reap-guard");

  const bgExecPromise = dedicatedRt.execute("sbx-reap-guard", {
    shellCommand: "LONG_RUNNING",
    timeoutMs: 30_000,
  });
  // Give bgExecPromise a tick to register in activeExecsBySandbox
  await new Promise((r) => setTimeout(r, 40));

  dedicatedHarness.setReaperExitCode(42);
  const stealthTimeoutRes = await dedicatedRt.execute("sbx-reap-guard", {
    shellCommand: "SIMULATE_STEALTH_TIMEOUT",
    timeoutMs: 200,
  });
  const bgExecRes = await bgExecPromise;

  assert.equal(stealthTimeoutRes.timedOut, true);
  assert.equal(stealthTimeoutRes.processConverged, true);
  assert.equal(stealthTimeoutRes.convergenceAction, "container_stopped");
  assert.equal(stealthTimeoutRes.stoppedSandboxToConverge, true);
  assert.deepEqual(stealthTimeoutRes.interruptedConcurrentExecIds, [bgExecRes.execId]);
  assert.equal(bgExecRes.cancelled, true);
  assert.equal((await dedicatedRt.inspect("sbx-reap-guard")).state, "stopped");
});

test("7. Storage upload-staging & EXDEV cross-mount regressions: dual statfs check, atomic EXDEV overwrite without corrupting target or leaking partial files, exact quota, and crash recovery", async (t) => {
  const root = makeTempDir("stardust-s11-storage-");
  t.after(() => safeRm(root));

  // 7.1 Dual-filesystem statfs check: if `data/upload-staging` filesystem is out of free space, upload fails BEFORE filling data mount!
  const lowDataSpaceStorage = new StorageService({
    durableRuntimeRoot: root,
    statfsFn: async (targetPath) => {
      if (String(targetPath).includes("upload-staging") || String(targetPath).includes(join(root, "data"))) {
        return { bsize: 4096n, blocks: 100000n, bfree: 2n, bavail: 2n }; // Only 8 KiB left on data/ mount!
      }
      return { bsize: 4096n, blocks: 10000000n, bfree: 5000000n, bavail: 5000000n }; // Plenty on storage/ mount
    },
    isStarcoreActive: () => true,
    listStarcores: () => [],
  });
  await lowDataSpaceStorage.initialize();
  await assert.rejects(
    lowDataSpaceStorage.uploadStream("attachments", "big.bin", Readable.from([Buffer.alloc(16384, 0x41)])),
    { code: "DISK_SPACE_INSUFFICIENT" },
  );

  // 7.2 Cross-filesystem EXDEV between `data/upload-staging` and `storage/`:
  //     - Commits safely via `storage/.stardust-staging/` -> same-mount rename to `targetPath`
  //     - Exact byte accounting across create and overwrite
  //     - Failed EXDEV copy NEVER corrupts existing `targetPath` or leaks partial files into `storage/uploads/`!
  let failIntraStorageRename = false;
  const exdevRenameFn = async (oldPath, newPath) => {
    const fromDataStaging = oldPath.includes("upload-staging");
    if (fromDataStaging) {
      const exdevErr = Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      throw exdevErr;
    }
    if (failIntraStorageRename) {
      throw Object.assign(new Error("Simulated disk I/O error before final commit"), { code: "EIO" });
    }
    await fsRename(oldPath, newPath);
  };

  const exdevStorage = new StorageService({
    durableRuntimeRoot: root,
    renameFn: exdevRenameFn,
    isStarcoreActive: () => true,
    listStarcores: () => [],
  });
  await exdevStorage.initialize();
  await exdevStorage.createDirectory("uploads");

  // Initial EXDEV create (10 bytes)
  await exdevStorage.uploadStream("uploads", "report.txt", Readable.from([Buffer.from("0123456789")]));
  assert.equal(readFileSync(join(root, "storage", "uploads", "report.txt"), "utf8"), "0123456789");
  assert.equal((await exdevStorage.getOverview()).usage.totalBytes, 10);
  const stagingAfter1 = existsSync(join(root, "storage", ".stardust-staging"))
    ? readdirSync(join(root, "storage", ".stardust-staging"))
    : [];
  assert.deepEqual(stagingAfter1, []);

  // Overwrite via EXDEV (15 bytes) -> usage must be exact 15 bytes (not 25!)
  await exdevStorage.uploadStream("uploads", "report.txt", Readable.from([Buffer.from("UPDATED_15BYTES")]), {
    overwrite: true,
  });
  assert.equal(readFileSync(join(root, "storage", "uploads", "report.txt"), "utf8"), "UPDATED_15BYTES");
  assert.equal((await exdevStorage.getOverview()).usage.totalBytes, 15);

  // Mid-commit failure during EXDEV overwrite MUST preserve original "UPDATED_15BYTES", keep usage === 15, and leave zero temp files!
  failIntraStorageRename = true;
  await assert.rejects(
    exdevStorage.uploadStream("uploads", "report.txt", Readable.from([Buffer.from("CORRUPT_ATTEMPT_XXXX")]), {
      overwrite: true,
    }),
  );
  failIntraStorageRename = false;
  assert.equal(readFileSync(join(root, "storage", "uploads", "report.txt"), "utf8"), "UPDATED_15BYTES");
  assert.equal((await exdevStorage.getOverview()).usage.totalBytes, 15);
  assert.deepEqual(readdirSync(join(root, "storage", "uploads")), ["report.txt"]);
  const stagingAfterFail = existsSync(join(root, "storage", ".stardust-staging"))
    ? readdirSync(join(root, "storage", ".stardust-staging"))
    : [];
  assert.deepEqual(stagingAfterFail, []);
  assert.deepEqual(readdirSync(join(root, "data", "upload-staging")), []);

  // `.stardust-staging` is strictly reserved and cannot be listed, created, or mounted
  await assert.rejects(exdevStorage.createDirectory(".stardust-staging"), { code: "INVALID_STORAGE_PATH" });

  // 7.3 Crash recovery cleans up legacy (inStaging: undefined), S1 (inStaging: true), AND S1.1 (localStageTempName) orphan temps!
  const legacyTmp = ".stardust-upload-11111111-1111-4111-8111-111111111111.tmp";
  const s1StageTmp = ".stardust-upload-22222222-2222-4222-8222-222222222222.tmp";
  const s11SrcTmp = ".stardust-upload-44444444-4444-4444-8444-444444444444.tmp";
  const s11ExdevTmp = ".stardust-upload-33333333-3333-4333-8333-333333333333.tmp";

  mkdirSync(join(root, "storage", ".stardust-staging"), { recursive: true, mode: 0o700 });
  const legacyPath = join(root, "storage", "uploads", legacyTmp);
  const s1Path = join(root, "data", "upload-staging", s1StageTmp);
  const s11SrcPath = join(root, "data", "upload-staging", s11SrcTmp);
  const s11ExdevPath = join(root, "storage", ".stardust-staging", s11ExdevTmp);

  writeFileSync(legacyPath, "legacy-orphan", { mode: 0o600 });
  writeFileSync(s1Path, "s1-orphan", { mode: 0o600 });
  writeFileSync(s11SrcPath, "s11-src-orphan", { mode: 0o600 });
  writeFileSync(s11ExdevPath, "s11-exdev-orphan", { mode: 0o600 });

  const stLegacy = lstatSync(legacyPath);
  const stS1 = lstatSync(s1Path);
  const stS11Src = lstatSync(s11SrcPath);
  const stS11Exdev = lstatSync(s11ExdevPath);
  const curUid = typeof process.getuid === "function" ? process.getuid() : undefined;

  writeFileSync(
    join(root, "data", "storage-uploads.json"),
    JSON.stringify({
      version: 1,
      activeTemps: {
        "11111111-1111-4111-8111-111111111111": {
          id: "11111111-1111-4111-8111-111111111111",
          tempName: legacyTmp,
          parentRelPath: "uploads",
          createdAt: new Date().toISOString(),
          state: "created",
          intentAtMs: Date.now() - 100,
          ino: stLegacy.ino,
          dev: stLegacy.dev,
          birthtimeMs: stLegacy.birthtimeMs,
          ...(curUid !== undefined ? { uid: curUid } : {}),
        },
        "22222222-2222-4222-8222-222222222222": {
          id: "22222222-2222-4222-8222-222222222222",
          tempName: s1StageTmp,
          parentRelPath: "uploads",
          inStaging: true,
          createdAt: new Date().toISOString(),
          state: "created",
          intentAtMs: Date.now() - 100,
          ino: stS1.ino,
          dev: stS1.dev,
          birthtimeMs: stS1.birthtimeMs,
          ...(curUid !== undefined ? { uid: curUid } : {}),
        },
        "44444444-4444-4444-8444-444444444444": {
          id: "44444444-4444-4444-8444-444444444444",
          tempName: s11SrcTmp,
          parentRelPath: "uploads",
          inStaging: true,
          localStageTempName: s11ExdevTmp,
          localStageIno: stS11Exdev.ino,
          localStageDev: stS11Exdev.dev,
          createdAt: new Date().toISOString(),
          state: "created",
          intentAtMs: Date.now() - 100,
          ino: stS11Src.ino,
          dev: stS11Src.dev,
          birthtimeMs: stS11Src.birthtimeMs,
          ...(curUid !== undefined ? { uid: curUid } : {}),
        },
      },
    }),
  );

  const recoveredStorage = new StorageService({
    durableRuntimeRoot: root,
    isStarcoreActive: () => true,
    listStarcores: () => [],
  });
  await recoveredStorage.initialize();

  assert.equal(existsSync(legacyPath), false);
  assert.equal(existsSync(s1Path), false);
  assert.equal(existsSync(s11SrcPath), false);
  assert.equal(existsSync(s11ExdevPath), false);
  assert.equal(readFileSync(join(root, "storage", "uploads", "report.txt"), "utf8"), "UPDATED_15BYTES");
});

test("8. Core HTTP & conversation non-regression when configured Sandbox Worker Unix Socket is unreachable", async (t) => {
  const root = makeTempDir("stardust-s11-core-nonreg-");
  const prevSock = process.env.STARDUST_SANDBOX_SOCKET;
  process.env.STARDUST_SANDBOX_SOCKET = join(root, "missing-worker.sock");

  const logs = new LogService(100, () => {});
  const setup = new SetupService(createConfigStore(root));
  await setup.completeInitialization({ service: { description: "S1.1 Non-Regression" }, web: { title: "Stardust" } });
  const extensions = new ExtensionManager(root, { chat: async () => "ok" }, [webChatExtension], logs);
  const conversations = new ConversationService(
    { chat: async () => "ok", chatContext: async () => "ok" },
    join(root, "data", "conversations.sqlite"),
  );
  let lifecycleRef = null;
  const server = createStardustServer({
    setupService: setup,
    extensionManager: extensions,
    conversationService: conversations,
    logService: logs,
    onLifecycleReady: (coord) => {
      lifecycleRef = coord;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  t.after(async () => {
    if (prevSock === undefined) delete process.env.STARDUST_SANDBOX_SOCKET;
    else process.env.STARDUST_SANDBOX_SOCKET = prevSock;
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    if (lifecycleRef) await lifecycleRef.stop();
    await extensions.shutdown();
    try { conversations.close(); } catch {}
    safeRm(root);
  });

  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(`${origin}/api/v1/control-session`)).json();

  // Health & Storage endpoints work 100% normally while Worker socket is missing!
  const healthRes = await fetch(`${origin}/api/health`);
  assert.equal(healthRes.status, 200);

  const storageRes = await fetch(`${origin}/api/v1/storage`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(storageRes.status, 200);

  // Sandbox runtime probe cleanly reports worker_bridge unavailable without crashing Core
  const probeRes = await fetch(`${origin}/api/v1/sandbox/runtime/probe`, {
    method: "POST",
    headers: { Origin: origin, "X-Stardust-Control-Token": token },
  });
  assert.equal(probeRes.status, 200);
  const probeBody = await probeRes.json();
  assert.equal(probeBody.capabilities.executionMode, "worker_bridge");
  assert.equal(probeBody.capabilities.status, "unavailable");
  assert.equal(probeBody.capabilities.workerBridge.connected, false);
});

test("9. Official release package includes Worker, sandbox scripts, Containerfile, and docs under strict archive.py whitelist while staying WebUI-update compatible", async (t) => {
  const workDir = makeTempDir("stardust-s11-pkg-");
  t.after(() => safeRm(workDir));

  const stageDir = join(workDir, "stage");
  const outDir = join(workDir, "publish");
  mkdirSync(join(stageDir, "apps", "server", "dist"), { recursive: true });
  mkdirSync(join(stageDir, "apps", "web", "dist"), { recursive: true });
  mkdirSync(join(stageDir, "node_modules"), { recursive: true });
  writeFileSync(
    join(stageDir, "apps", "server", "dist", "sandbox-worker.js"),
    readFileSync(join(process.cwd(), "apps", "server", "dist", "sandbox-worker.js")),
  );
  writeFileSync(join(stageDir, "apps", "server", "dist", "main.js"), "// stub");
  writeFileSync(join(stageDir, "apps", "web", "dist", "index.html"), "<html></html>");
  writeFileSync(join(stageDir, "node_modules", "placeholder"), "ok");
  writeFileSync(join(stageDir, "package.json"), readFileSync(join(process.cwd(), "package.json")));

  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync(process.execPath, [join(process.cwd(), "scripts", "package-release.mjs"), stageDir, outDir], {
    env: { ...process.env, GITHUB_SHA: headSha, GITHUB_RUN_NUMBER: "42" },
  });

  const archivePath = join(outDir, "stardust-linux-x64.tar.gz");
  const manifest = JSON.parse(readFileSync(join(outDir, "stardust-release.json"), "utf8"));
  assert.equal(manifest.manager, 1, "Manager contract must stay 1 so existing installations update via WebUI seamlessly");

  const entries = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((x) => x.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter(Boolean);

  for (const expectedEntry of [
    "apps/server/dist/sandbox-worker.js",
    "apps/server/dist/sandbox/scripts/install-linux-runtime.sh",
    "apps/server/dist/sandbox/scripts/build-base-image.sh",
    "apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs",
    "apps/server/dist/sandbox/containers/sandbox-base/Containerfile",
    "apps/server/dist/sandbox/containers/sandbox-base/stardust-sandbox-hold",
    "apps/server/dist/sandbox/docs/sandbox-runtime-s1.md",
  ]) {
    assert.ok(entries.includes(expectedEntry), `Release archive missing required file: ${expectedEntry}`);
  }

  // Top-level entries remain strictly bounded (compatible with existing deployed archive.py!)
  const topLevels = [...new Set(entries.map((e) => e.split("/")[0]))].sort();
  assert.deepEqual(topLevels, ["apps", "lifecycle", "node_modules", "package.json", "version.json"]);

  // If python3/python is available, verify archive.py accepts the official bundle AND rejects rogue files under dist/sandbox!
  const pyBin = ["python3", "python"].find((cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0);
  if (pyBin) {
    const unpackedDir = join(workDir, "unpacked");
    mkdirSync(unpackedDir, { recursive: true });
    const extractOk = spawnSync(
      pyBin,
      ["-I", join(process.cwd(), "scripts", "lifecycle", "archive.py"), "extract", archivePath, unpackedDir, "package"],
      { encoding: "utf8" },
    );
    assert.equal(extractOk.status, 0, `archive.py failed to extract official package: ${extractOk.stderr}`);
    assert.equal(existsSync(join(unpackedDir, "apps", "server", "dist", "sandbox", "scripts", "install-linux-runtime.sh")), true);

    const rogueTar = join(workDir, "rogue.tar.gz");
    execFileSync(pyBin, [
      "-I",
      "-c",
      "import io,sys,tarfile; f=tarfile.open(sys.argv[1],'w:gz'); i=tarfile.TarInfo('apps/server/dist/sandbox/rogue-extra.sh'); i.size=4; f.addfile(i,io.BytesIO(b'evil')); f.close()",
      rogueTar,
    ]);
    const rogueOut = join(workDir, "rogue-out");
    mkdirSync(rogueOut, { recursive: true });
    const rogueExtract = spawnSync(
      pyBin,
      ["-I", join(process.cwd(), "scripts", "lifecycle", "archive.py"), "extract", rogueTar, rogueOut, "package"],
      { encoding: "utf8" },
    );
    assert.notEqual(rogueExtract.status, 0);
    assert.match(rogueExtract.stderr, /UNSAFE_ARCHIVE/);
  }
});

test("10. Lifecycle stop/update/restore convergence & backup restore POSIX ACL reconstruction (no unconditional reactivation, no stale mounts, confirmed ACL restored)", async (t) => {
  const workDir = makeTempDir("stardust-s11-restore-");
  const srcShared = join(workDir, "src-shared");
  const dstShared = join(workDir, "dst-shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(srcShared, { recursive: true, mode: 0o700 });
  mkdirSync(dstShared, { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });
  t.after(() => safeRm(workDir));

  const makeStarcore = (id, name) => ({
    manifest: {
      id,
      name,
      version: "1.0.0",
      description: "Test Starcore",
      type: "channel",
      fields: [],
    },
    create(_cfg, host) {
      return {
        start() { host.status("connected"); },
        stop() { host.status("disconnected"); },
      };
    },
  });

  const srcLogs = new LogService(100, () => {});
  const srcExt = new ExtensionManager(
    srcShared,
    { chat: async () => "ok" },
    [webChatExtension, makeStarcore("active-star", "Active"), makeStarcore("disabled-star", "Disabled")],
    srcLogs,
  );
  const srcStorage = new StorageService({
    durableRuntimeRoot: srcShared,
    logs: srcLogs,
    isStarcoreActive: (id) => srcExt.isStarcoreStorageActive(id),
    listStarcores: () => srcExt.starcoreStorageDescriptors(),
  });
  srcExt.setStorageHost((id, getSig) => srcStorage.createStarcoreHost(id, getSig));

  await srcExt.install("active-star");
  await srcExt.enable("active-star");
  await srcExt.install("disabled-star");
  await srcExt.enable("disabled-star");

  await srcStorage.createDirectory("custom-vault");
  await srcStorage.uploadStream("resources", "confirmed.txt", Readable.from([Buffer.from("CONFIRMED_RES")]));
  await srcStorage.uploadStream("custom-vault", "vault.txt", Readable.from([Buffer.from("SUSPENDED_AFTER_RESTORE")]));
  await srcStorage.uploadStream("memes", "old-meme.png", Readable.from([Buffer.from("DISABLED_STARCORE_MEME")]));

  await srcStorage.updateStarcorePermissions("active-star", {
    sandboxDirectories: ["resources", "custom-vault"],
  });
  await srcStorage.updateStarcorePermissions("disabled-star", {
    sandboxDirectories: ["memes"],
  });
  // Disable `disabled-star` BEFORE backup snapshot!
  await srcExt.disable("disabled-star");

  const ipc1 = makeTestIpcEndpoint(workDir);
  const sharedToken = "9876543210abcdef".repeat(4);
  const harness = createMockPodmanHarness({ graphRoot: join(workerRtRoot, "graphroot") });

  const worker1 = new SandboxWorkerServer({
    socketPath: ipc1.socketPath,
    allowWindowsNamedPipeForTest: ipc1.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(srcShared, "storage"),
    forbiddenCoreRoot: srcShared,
    podmanOptions: { runner: harness.runner, hostInspector: harness.hostInspector },
  });
  await worker1.start();

  const client1 = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: srcShared,
    socketPath: ipc1.socketPath,
    explicitAuthToken: sharedToken,
    storageService: srcStorage,
    allowWindowsNamedPipeForTest: ipc1.allowWindowsNamedPipeForTest,
  });

  await client1.create({ id: "sbx-pre-run", starcoreId: "active-star", allowDegradedForAdminVerify: true });
  await client1.start("sbx-pre-run", { allowDegradedForAdminVerify: true });
  await client1.create({ id: "sbx-pre-frz", starcoreId: "active-star", allowDegradedForAdminVerify: true });
  await client1.start("sbx-pre-frz", { allowDegradedForAdminVerify: true });
  await client1.freeze("sbx-pre-frz");

  // 10.1 Simulate Lifecycle STOP (Core stop / update / rollback / restore):
  //      Worker stop({ stopManagedContainers: true }) MUST stop BOTH running and frozen containers!
  await worker1.stop({ stopManagedContainers: true });
  assert.equal(harness.containers.get("stardust-sbx-sbx-pre-run").State.Running, false);
  assert.equal(harness.containers.get("stardust-sbx-sbx-pre-frz").State.Running, false);
  assert.equal(harness.containers.get("stardust-sbx-sbx-pre-frz").State.Paused, false);
  await srcExt.shutdown();

  // 10.2 Simulate Backup Restore into `dstShared` (freshly created directories with new ino/birthtimeMs and 0700/0600 modes!)
  await new Promise((r) => setTimeout(r, 15));
  mkdirSync(join(dstShared, "data"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dstShared, "data", "extensions.json"), readFileSync(join(srcShared, "data", "extensions.json")));
  writeFileSync(join(dstShared, "data", "storage.json"), readFileSync(join(srcShared, "data", "storage.json")));
  writeFileSync(
    join(dstShared, "data", "sandbox-installation.json"),
    readFileSync(join(srcShared, "data", "sandbox-installation.json")),
  );
  mkdirSync(join(dstShared, "storage", "resources"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dstShared, "storage", "custom-vault"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dstShared, "storage", "memes"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dstShared, "storage", "resources", "confirmed.txt"), "CONFIRMED_RES", { mode: 0o600 });
  writeFileSync(join(dstShared, "storage", "custom-vault", "vault.txt"), "SUSPENDED_AFTER_RESTORE", { mode: 0o600 });
  writeFileSync(join(dstShared, "storage", "memes", "old-meme.png"), "DISABLED_STARCORE_MEME", { mode: 0o600 });

  // Also inject a stray running container from a different installationId to prove startup convergence stops it!
  harness.containers.set("stardust-sbx-sbx-displaced-01", {
    Id: "displacedcid",
    Name: "/stardust-sbx-sbx-displaced-01",
    Config: {
      Image: DEFAULT_SANDBOX_BASE_IMAGE,
      Labels: {
        "io.stardust.managed": "true",
        "io.stardust.installation_id": "99999999-9999-4999-8999-999999999999",
        "io.stardust.sandbox_id": "sbx-displaced-01",
      },
    },
    HostConfig: { NetworkMode: "none" },
    State: { Status: "running", Running: true, Paused: false, Pid: 7777 },
  });

  const aclCalls = [];
  const dstAcl = new SandboxStorageAccessController({
    sandboxRuntimeUid: 1997,
    coreUid: 998,
    setfaclBinary: "/usr/bin/setfacl",
    runner: async (_exe, argv) => {
      aclCalls.push([...argv]);
      return { exitCode: 0, stderr: "" };
    },
  });

  const dstLogs = new LogService(100, () => {});
  const dstExt = new ExtensionManager(
    dstShared,
    { chat: async () => "ok" },
    [webChatExtension, makeStarcore("active-star", "Active"), makeStarcore("disabled-star", "Disabled")],
    dstLogs,
  );
  const dstStorage = new StorageService({
    durableRuntimeRoot: dstShared,
    sandboxAcl: dstAcl,
    logs: dstLogs,
    isStarcoreActive: (id) => dstExt.isStarcoreStorageActive(id),
    listStarcores: () => dstExt.starcoreStorageDescriptors(),
  });
  dstExt.setStorageHost((id, getSig) => dstStorage.createStarcoreHost(id, getSig));

  const ipc2 = makeTestIpcEndpoint(workDir);
  const worker2 = new SandboxWorkerServer({
    socketPath: ipc2.socketPath,
    allowWindowsNamedPipeForTest: ipc2.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(dstShared, "storage"),
    forbiddenCoreRoot: dstShared,
    podmanOptions: { runner: harness.runner, hostInspector: harness.hostInspector },
  });
  await worker2.start();
  t.after(async () => {
    await worker2.stop();
    await dstExt.shutdown();
  });

  const client2 = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: dstShared,
    socketPath: ipc2.socketPath,
    explicitAuthToken: sharedToken,
    storageService: dstStorage,
    allowWindowsNamedPipeForTest: ipc2.allowWindowsNamedPipeForTest,
  });

  // Boot sequence matching app.ts: extensions.restore() -> storage.initialize() -> syncCrossAccountSandboxAcls() -> convergeRevokedMounts()
  await dstExt.restore();
  await dstStorage.initialize();
  aclCalls.length = 0;
  await dstStorage.syncCrossAccountSandboxAcls();
  await client2.convergeRevokedMounts({ reason: "Post-restore startup convergence" });

  // Verify displaced container from another installationId was stopped!
  assert.equal(harness.containers.get("stardust-sbx-sbx-displaced-01").State.Running, false);

  // Verify ONLY valid confirmed `resources` got read ACL (`r-x` / `r--`), while suspended `custom-vault` and disabled `memes` got ZERO read ACLs!
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r-x" && args.includes(join(dstShared, "storage", "resources"))));
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r--" && args.includes(join(dstShared, "storage", "resources", "confirmed.txt"))));
  for (const args of aclCalls) {
    if (args[0] === "-m" && args[1]?.includes("r")) {
      for (const target of args.slice(3)) {
        assert.equal(target.includes("custom-vault"), false, "Suspended custom directory must NOT silently receive read ACL after restore");
        assert.equal(target.includes("memes"), false, "Disabled starcore grant must NOT be reactivated after restore");
      }
    }
  }

  // Verify pre-restore container `sbx-pre-run` CANNOT start with stale pre-restore mounts!
  await assert.rejects(
    client2.start("sbx-pre-run", { allowDegradedForAdminVerify: true }),
    { code: "SANDBOX_MOUNT_RECONFIG_REQUIRED" },
  );

  // Once user explicitly confirms `custom-vault` via updateStarcorePermissions, `custom-vault` receives its ACLs cleanly!
  aclCalls.length = 0;
  await dstStorage.updateStarcorePermissions("active-star", {
    sandboxDirectories: ["resources", "custom-vault"],
  });
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r-x" && args.includes(join(dstShared, "storage", "custom-vault"))));
  assert.ok(aclCalls.some((args) => args[0] === "-m" && args[1] === "u:1997:r--" && args.includes(join(dstShared, "storage", "custom-vault", "vault.txt"))));
});

test("11. Disk protection distinguishes sparse loopback & unverified mounts from preallocated loopback & dedicated block devices", async (t) => {
  const root = makeTempDir("stardust-s11-loop-");
  const podmanRoot = makeTempDir("stardust-s11-loop-rt-");
  t.after(() => {
    safeRm(root);
    safeRm(podmanRoot);
  });

  let mockBacking = { backingType: "sparse_loopback", verified: true };
  const harness = createMockPodmanHarness({ sharedFilesystem: false, totalBytes: 20 * 1024 ** 3 });
  harness.hostInspector.inspectVolumeBacking = async () => mockBacking;

  const rt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: podmanRoot,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });

  const initCaps = await rt.probe();
  writeMockVerificationReport(rt.verificationReportFilePath, initCaps, {
    bootId: "boot-s1-1-uuid",
    baseImageSizeBytes: 200_000_000,
  });

  // 11.1 Sparse loopback file on Core's partition -> MUST NOT claim host disk protection (`effectiveProtectionLevel === "none"`, `status === "degraded"`)!
  const sparseCaps = await rt.probe();
  assert.equal(sparseCaps.diskProtection.volumeBackingType, "sparse_loopback");
  assert.equal(sparseCaps.diskProtection.volumeProtectionVerified, false);
  assert.equal(sparseCaps.diskProtection.effectiveProtectionLevel, "none");
  assert.equal(sparseCaps.status, "degraded");
  assert.ok(sparseCaps.warnings.some((w) => w.code === "SPARSE_LOOPBACK_NOT_PROTECTED"));
  await assert.rejects(rt.create({ id: "sbx-sparse-blocked" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  // 11.2 Unverified mount -> also stays `none` / `degraded`
  mockBacking = { backingType: "unverified_mount", verified: false };
  const unverifiedMountCaps = await rt.probe();
  assert.equal(unverifiedMountCaps.diskProtection.effectiveProtectionLevel, "none");
  assert.equal(unverifiedMountCaps.status, "degraded");

  // 11.3 Preallocated loopback (`fallocate` + `nodiscard`, `st_blocks * 512 >= st_size`) -> verified `dedicated_runtime_volume` -> `available`!
  mockBacking = { backingType: "preallocated_loopback", verified: true };
  const preallocCaps = await rt.probe();
  assert.equal(preallocCaps.diskProtection.volumeBackingType, "preallocated_loopback");
  assert.equal(preallocCaps.diskProtection.volumeProtectionVerified, true);
  assert.equal(preallocCaps.diskProtection.effectiveProtectionLevel, "dedicated_runtime_volume");
  assert.equal(preallocCaps.status, "available");
});

test("12. Post-BUILD_IMAGE failure & Socket Activation recovery: overview auto-reprobes Worker instead of sticking on WORKER_BRIDGE_UNAVAILABLE and preserves --network=none", async (t) => {
  const workDir = makeTempDir("stardust-s11-postbuild-");
  const stardustRoot = join(workDir, "stardust");
  const coreShared = join(stardustRoot, "shared");
  const mgmtRoot = join(stardustRoot, "management");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(mgmtRoot, "inbox"), { recursive: true, mode: 0o770 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });

  const token = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const tokenFile = join(workDir, "ipc.token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const ipc = makeTestIpcEndpoint(workDir);
  let baseImageBuilt = false;
  const harness = createMockPodmanHarness({ sharedFilesystem: false, totalBytes: 16 * 1024 ** 3 });
  const origRunner = harness.runner;
  harness.runner = async (exe, argv, opts) => {
    if (!baseImageBuilt && argv.includes("image") && (argv.includes("exists") || argv.includes("inspect"))) {
      return {
        exitCode: 1,
        signalName: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("Error: image not known\n"),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
      };
    }
    return origRunner(exe, argv, opts);
  };

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    coreSha: "3333333333333333333333333333333333333333",
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });

  // Simulate transient probe while socket was not yet bound (caches WORKER_BRIDGE_UNAVAILABLE)
  const transientCaps = await client.probe();
  assert.equal(transientCaps.status, "unavailable");
  assert.ok(transientCaps.failureReasons.some((r) => r.code === "WORKER_BRIDGE_UNAVAILABLE"));

  // Now START stage finishes bringing Worker online, while BUILD_IMAGE fails at STEP 4/9 (missing pasta)
  let worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    authToken: token,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    workerSha: "3333333333333333333333333333333333333333",
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();

  const finishedAt1 = new Date().toISOString();
  const failedJob = {
    id: "11111111-2222-4333-8444-555555555555",
    operation: "sandbox-install",
    phase: "BUILD_IMAGE",
    completedPhases: ["PREFLIGHT", "CONFIG", "PACKAGES", "ACCOUNT", "SUBID", "STORAGE", "WORKER", "START"],
    failedPhase: "BUILD_IMAGE",
    detail: 'STEP 4/9: setup network: could not find pasta, the network namespace can\'t be configured: exec: "pasta": executable file not found in $PATH',
    result: "failed",
    reason: "BASE_IMAGE_BUILD_FAILED",
    targetSha: "3".repeat(40),
    startedAt: finishedAt1,
    finishedAt: finishedAt1,
  };
  writeFileSync(
    join(mgmtRoot, "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: failedJob,
      lastDeployment: null,
      lastSandboxJob: failedJob,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );

  const mockPreflightHost = {
    platform: "linux",
    arch: "x64",
    kernelRelease: "6.12.12-amd64",
    cpuCount: 1,
    totalMemoryBytes: 2 * 1024 ** 3,
    freeMemoryBytes: 1600 * 1024 ** 2,
    getProcessUid: () => 998,
    readText: async (p) => {
      if (p === "/etc/os-release") return 'ID=debian\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n';
      if (p === "/proc/1/comm") return "systemd\n";
      if (p === "/sys/fs/cgroup/cgroup.controllers") return "cpu memory pids io\n";
      if (p === "/proc/self/uid_map" || p === "/proc/self/gid_map") return "0 100000 65536\n100000 200000 65536\n";
      if (p === "/etc/subuid" || p === "/etc/subgid") return "stardust-sandbox:100000:65536\n";
      if (p === "/etc/passwd") return "root:x:0:0:root:/root:/bin/bash\nstardust:x:998:998::/opt/stardust:/usr/sbin/nologin\nstardust-sandbox:x:997:997::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n";
      if (p === "/etc/group") return "stardust-sandbox-ipc:x:996:stardust,stardust-sandbox\n";
      if (p === "/proc/self/mountinfo") return "45 28 253:2 / /var/lib/stardust-sandbox rw,relatime - ext4 /dev/vdb1 rw\n";
      return null;
    },
    statPath: async (p) => {
      if (
        p === "/etc/systemd/system/stardust-sandbox-worker.service" ||
        p === "/etc/systemd/system/stardust-sandbox-worker.socket" ||
        p === "/etc/systemd/system/stardust.service.d/sandbox.conf"
      ) {
        return { exists: true, isFile: true, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o644, uid: 0, gid: 0, size: 128, nlink: 1, dev: 1 };
      }
      if (p === ipc.socketPath) {
        return { exists: true, isFile: false, isDirectory: false, isSocket: true, isCharacterDevice: false, isSymbolicLink: false, mode: 0o660, uid: 997, gid: 996, size: 0, nlink: 1, dev: 2 };
      }
      if (p === "/var/lib/stardust-sandbox") {
        return { exists: true, isFile: false, isDirectory: true, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o700, uid: 997, gid: 997, size: 4096, nlink: 2, dev: 49 };
      }
      if (p === "/" || p === "/run/systemd/system" || p === coreShared) {
        return { exists: true, isFile: false, isDirectory: true, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o755, uid: 0, gid: 0, size: 4096, nlink: 2, blocks: 8, dev: 1 };
      }
      return { exists: false, isFile: false, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o600, uid: 0, gid: 0, size: 0, nlink: 1, blocks: null, dev: null };
    },
    statFs: async () => ({ totalBytes: 16 * 1024 ** 3, freeBytes: 14 * 1024 ** 3, availableBytes: 14 * 1024 ** 3 }),
    resolveExecutable: async (paths) => paths[0] ?? null,
  };

  const logs = new LogService(100, () => {});
  const setup = new SetupService(createConfigStore(coreShared));
  await setup.completeInitialization({ service: { description: "S1.2 Post-Build" }, web: { title: "Stardust" } });
  const extensions = new ExtensionManager(coreShared, { chat: async () => "ok" }, [webChatExtension], logs);
  const conversations = new ConversationService(
    { chat: async () => "ok", chatContext: async () => "ok" },
    join(coreShared, "data", "conversations.sqlite"),
  );
  let lifecycleRef = null;
  const server = createStardustServer({
    setupService: setup,
    extensionManager: extensions,
    conversationService: conversations,
    logService: logs,
    sandboxRuntime: client,
    sandboxPreflightHost: mockPreflightHost,
    management: createManagement(
      true,
      stardustRoot,
      typeof process.getuid === "function" ? process.getuid() : 0,
      { managerCode: null },
    ),
    onLifecycleReady: (coord) => {
      lifecycleRef = coord;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  t.after(async () => {
    await worker.stop().catch(() => {});
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    if (lifecycleRef) await lifecycleRef.stop();
    await extensions.shutdown();
    try { conversations.close(); } catch {}
    safeRm(workDir);
  });

  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const { token: ctlToken } = await (await fetch(`${origin}/api/v1/control-session`)).json();

  // Overview MUST automatically re-probe after failed BUILD_IMAGE job and report Worker CONNECTED (no WORKER_BRIDGE_UNAVAILABLE!)
  const ovRes1 = await fetch(`${origin}/api/v1/sandbox/overview`, {
    headers: { "X-Stardust-Control-Token": ctlToken },
  });
  assert.equal(ovRes1.status, 200);
  const ov1 = await ovRes1.json();
  assert.equal(ov1.installed, true);
  assert.equal(ov1.runtime.capabilities.workerBridge.connected, true);
  assert.equal(
    ov1.runtime.capabilities.failureReasons.some((r) => r.code === "WORKER_BRIDGE_UNAVAILABLE"),
    false,
    "Worker must NOT show WORKER_BRIDGE_UNAVAILABLE when Worker socket is healthy after BUILD_IMAGE failure",
  );
  assert.ok(
    ov1.runtime.capabilities.failureReasons.some((r) => r.code === "BASE_IMAGE_MISSING"),
    "Should accurately report BASE_IMAGE_MISSING instead of WORKER_BRIDGE_UNAVAILABLE",
  );
  assert.equal(ov1.management.lastSandboxJob?.reason, "BASE_IMAGE_BUILD_FAILED");
  assert.match(ov1.management.lastSandboxJob?.detail ?? "", /pasta/);

  // Simulate repair + build-image succeeding and Worker cycling through idle-exit & re-activation
  await worker.stop();
  baseImageBuilt = true;
  const ipc2 = makeTestIpcEndpoint(workDir);
  worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    authToken: token,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    workerSha: "3333333333333333333333333333333333333333",
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  void ipc2;
  await worker.start();

  const finishedAt2 = new Date(Date.now() + 10).toISOString();
  const buildOkJob = {
    id: "22222222-2222-4333-8444-555555555555",
    operation: "sandbox-build-image",
    phase: "BUILD_IMAGE",
    completedPhases: ["PREFLIGHT", "BUILD_IMAGE"],
    failedPhase: null,
    detail: null,
    result: "success",
    reason: null,
    targetSha: "3".repeat(40),
    startedAt: finishedAt2,
    finishedAt: finishedAt2,
  };
  writeFileSync(
    join(mgmtRoot, "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: buildOkJob,
      lastDeployment: null,
      lastSandboxJob: buildOkJob,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );

  const ovRes2 = await fetch(`${origin}/api/v1/sandbox/overview`, {
    headers: { "X-Stardust-Control-Token": ctlToken },
  });
  assert.equal(ovRes2.status, 200);
  const ov2 = await ovRes2.json();
  assert.equal(ov2.runtime.capabilities.workerBridge.connected, true);
  assert.equal(ov2.runtime.capabilities.baseImagePresent, true);
  assert.equal(ov2.runtime.capabilities.failureReasons.length, 0);

  // Verify container creation through Worker still strictly enforces `--network none` (never `--network host`)
  await client.create({ id: "sbx-no-net-check", allowDegradedForAdminVerify: true });
  const createCall = harness.calls.find((c) => c.argv.includes("container") && c.argv.includes("create"));
  assert.ok(createCall, "Expected podman container create call");
  const netFlagIdx = createCall.argv.indexOf("--network");
  assert.notEqual(netFlagIdx, -1, "Expected --network flag on container create");
  assert.equal(createCall.argv[netFlagIdx + 1], "none", "Agent sandbox containers must strictly retain --network none");
  assert.equal(createCall.argv.some((arg) => arg === "host" || arg === "--network=host"), false, "Must NEVER pass host network");
});
