import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { bundledExtensions } from "../apps/server/dist/extensions/index.js";
import { LogService } from "../apps/server/dist/logger.js";
import { createManagement } from "../apps/server/dist/management.js";
import { createSandboxAgentService } from "../apps/server/dist/sandbox-agent-service.js";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  SANDBOX_WORKER_PROTOCOL_VERSION,
} from "../apps/server/dist/sandbox-runtime.js";
import { SandboxScheduler } from "../apps/server/dist/sandbox-scheduler.js";
import { SandboxWorkerServer } from "../apps/server/dist/sandbox-worker.js";
import { WorkerSandboxRuntimeClient } from "../apps/server/dist/sandbox-worker-client.js";
import {
  encodeWorkerFrame,
  parseAndValidateIncomingFrame,
} from "../apps/server/dist/sandbox-worker-protocol.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { ToolRuns } from "../apps/server/dist/tool-runs.js";
import {
  describeAgentExposureForUi,
  initializeSandboxUI,
} from "../apps/web/dist/sandbox-ui.js";
import { writeMockVerificationReport } from "./fixtures/sandbox-verification-report.mjs";

function makeTempDir(prefix = "stardust-s321-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("S3.2.1 installation identities use isolated scheduler databases", async t => {
  const root = makeTempDir("stardust-s321-db-isolation-");
  const coreA = join(root, "core-a");
  const coreB = join(root, "core-b");
  mkdirSync(join(coreA, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(coreB, "data"), { recursive: true, mode: 0o700 });
  const clientA = new WorkerSandboxRuntimeClient({ durableRuntimeRoot: coreA, allowWindowsNamedPipeForTest: true });
  const clientB = new WorkerSandboxRuntimeClient({ durableRuntimeRoot: coreB, allowWindowsNamedPipeForTest: true });
  const installationA = await clientA.ensureInstallationId();
  const installationB = await clientB.ensureInstallationId();
  assert.notEqual(installationA, installationB);
  const dbA = new DatabaseSync(join(coreA, "data", "retention.sqlite"));
  const dbB = new DatabaseSync(join(coreB, "data", "retention.sqlite"));
  const runtime = {
    getCachedCapabilities() { return clientA.getCachedCapabilities(); },
    async list() { return []; },
  };
  const schedulerA = new SandboxScheduler({ db: dbA, runtime });
  const schedulerB = new SandboxScheduler({ db: dbB, runtime });
  try {
    await schedulerA.initialize();
    await schedulerB.initialize();
    schedulerA.store.upsertInstance({
      sandboxId: "sbx-s321-db-a",
      physicalState: "created",
      schedulingState: "provisioning",
      slotHeld: false,
      lastErrorCode: "TEST_ISOLATED_DB",
      lastErrorMessage: "installation A only",
    }, Date.now());
    assert.ok(schedulerA.getInstance("sbx-s321-db-a"));
    assert.equal(schedulerB.getInstance("sbx-s321-db-a"), null);
  } finally {
    schedulerA.shutdownSync();
    schedulerB.shutdownSync();
    dbA.close();
    dbB.close();
    rmSync(root, { recursive: true, force: true });
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
});

function safeRm(dir) {
  const rel = relative(tmpdir(), dir);
  assert.ok(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function makeTestIpcEndpoint(workDir) {
  if (process.platform === "win32") {
    return {
      socketPath: `\\\\.\\pipe\\stardust-s321-${randomUUID()}`,
      allowWindowsNamedPipeForTest: true,
    };
  }
  const ipcDir = join(workDir, `ipc-${randomUUID().slice(0, 8)}`);
  mkdirSync(ipcDir, { recursive: true, mode: 0o750 });
  return {
    socketPath: join(ipcDir, "worker.sock"),
    allowWindowsNamedPipeForTest: false,
  };
}

function createWorkerPodmanHarness(overrides = {}) {
  const calls = [];
  const containers = new Map();
  const volumes = new Map();
  const sandboxFiles = new Map();
  let seq = 1;

  let cgroupControllers = overrides.cgroupControllers ?? "cpu io memory pids";
  let freezeSupported = overrides.freezeSupported ?? true;
  let sharedFilesystem = Boolean(overrides.sharedFilesystem);
  let volumeBackingType = overrides.volumeBackingType ?? "dedicated_block_device";
  let graphDevId = overrides.graphDevId ?? 2050;
  let baseImageDigest = overrides.baseImageId ?? "sha256:s321-official-debian13-digest";
  const baseImage = overrides.baseImage ?? DEFAULT_SANDBOX_BASE_IMAGE;
  let podmanVersion = overrides.podmanVersion ?? "5.4.0";
  let workerUid = overrides.workerUid ?? 1997;

  const images = new Map([
    [
      baseImage,
      {
        Id: baseImageDigest,
        Size: 185 * 1024 ** 2,
      },
    ],
  ]);

  const cgroupTelemetry = new Map();

  const hostInspector = {
    platform: "linux",
    arch: "x64",
    getUid: () => workerUid,
    getGid: () => workerUid,
    getUsername: () => "stardust-sandbox",
    getHomeDir: () => "/var/lib/stardust-sandbox/home",
    getXdgRuntimeDir: () => `/run/user/${workerUid}`,
    resolveBinary: async (candidates) => candidates[0] ?? null,
    readTextIfExists: async (rawPath) => {
      const p = rawPath.replace(/\\/g, "/");
      if (cgroupTelemetry.has(p)) return cgroupTelemetry.get(p);
      if (p === "/proc/self/status") return "Name:\tnode\nCapBnd:\t000001ffffffffff\n";
      if (p === "/etc/subuid") return "stardust-sandbox:165536:65536\n";
      if (p === "/etc/subgid") return "stardust-sandbox:165536:65536\n";
      if (p === "/sys/fs/cgroup/cgroup.controllers") return `${cgroupControllers}\n`;
      if (p === "/proc/self/cgroup") return `0::/user.slice/user-${workerUid}.slice/user@${workerUid}.service\n`;
      if (p.endsWith("/cgroup.controllers")) return `${cgroupControllers}\n`;
      if (p.endsWith("/cgroup.freeze")) return freezeSupported ? "0\n" : null;
      if (p === "/proc/sys/kernel/random/boot_id") return "boot-s321-prod-uuid\n";
      return null;
    },
    pathReadableWritable: async () => ({ exists: true, readable: true, writable: true }),
    statfsBytes: async () => ({
      totalBytes: 20 * 1024 ** 3,
      freeBytes: 18 * 1024 ** 3,
      availableBytes: 17 * 1024 ** 3,
    }),
    statDeviceId: async (targetPath) => {
      if (sharedFilesystem) return 2049;
      const s = String(targetPath ?? "");
      if (s.includes("worker-rt") || s.includes("stardust-sandbox") || s.includes("podman")) {
        return graphDevId;
      }
      return 2049;
    },
    inspectVolumeBacking: async () => ({
      backingType: sharedFilesystem ? "shared_filesystem" : volumeBackingType,
      verified: true,
    }),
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

    if (sub[0] === "info") {
      return ok(
        JSON.stringify({
          version: { Version: podmanVersion },
          host: {
            ociRuntime: { name: "crun" },
            security: { rootless: true },
            cgroupVersion: "v2",
          },
          store: {
            graphDriverName: "overlay",
            graphRoot: overrides.graphRoot ?? "/var/lib/stardust-sandbox/graphroot",
            runRoot: `/run/user/${workerUid}/stardust-podman-runroot`,
            graphOptions: {},
          },
        }),
      );
    }

    if (sub[0] === "image" && sub[1] === "exists") {
      return images.has(sub[sub.length - 1]) ? ok() : fail("no such image", 1);
    }
    if (sub[0] === "image" && sub[1] === "inspect") {
      const img = sub[sub.length - 1];
      const rec = images.get(img);
      return rec ? ok(JSON.stringify([rec])) : fail("no such image", 125);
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

    if (sub[0] === "container" && sub[1] === "ls") {
      const labelFilters = [];
      for (let i = 2; i < sub.length; i++) {
        if (sub[i] === "--filter" && sub[i + 1]?.startsWith("label=")) {
          labelFilters.push(sub[++i].slice("label=".length));
        }
      }
      const matched = [];
      for (const [name, c] of containers.entries()) {
        const okLabels = labelFilters.every((lf) => {
          const eq = lf.indexOf("=");
          if (eq === -1) return lf in (c.Config?.Labels ?? {});
          return (c.Config?.Labels ?? {})[lf.slice(0, eq)] === lf.slice(eq + 1);
        });
        if (okLabels) matched.push(name);
      }
      return ok(matched.length > 0 ? `${matched.join("\n")}\n` : "");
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
      containers.set(name, {
        Id: cid,
        Name: `/${name}`,
        Created: new Date().toISOString(),
        Config: { Image: image, Labels: labels },
        HostConfig: { NetworkMode: "none", Mounts: mounts },
        SizeRw: 16384,
        SizeRootFs: 185 * 1024 ** 2,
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
      if (!sandboxFiles.has(name)) {
        sandboxFiles.set(name, new Map());
      }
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
      c.State.Pid = 6200 + seq;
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
      sandboxFiles.delete(name);
      return ok();
    }
    if ((sub[0] === "container" && sub[1] === "exec") || sub[0] === "exec") {
      const sepIdx = sub.indexOf("--");
      const cName = sub[sepIdx + 1];
      const rawCmd = sub.slice(sepIdx + 2);
      if (rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "reap") {
        return ok();
      }
      const cmdArgv =
        rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "stardust-exec" && rawCmd[5] === "--"
          ? rawCmd.slice(6)
          : rawCmd;
      const c = containers.get(cName);
      if (!c || !c.State.Running || c.State.Paused) {
        return fail("container is not running", 125);
      }
      const fsMap = sandboxFiles.get(cName) ?? new Map();
      sandboxFiles.set(cName, fsMap);
      const joined = cmdArgv.join(" ");

      const writeMatch = /WRITE_FILE:([^:]+):([\s\S]*)$/.exec(joined);
      if (writeMatch) {
        fsMap.set(writeMatch[1], writeMatch[2]);
        return ok("written\n");
      }
      if (cmdArgv[0] === "python3" && cmdArgv[1] && fsMap.has(cmdArgv[1])) {
        const scriptBody = fsMap.get(cmdArgv[1]);
        return ok(`PY3_OUT:${scriptBody.trim()}\n`);
      }
      return ok(`EXEC_OK:${joined}\n`);
    }

    return fail(`Unhandled podman subcommand: ${sub.join(" ")}`, 1);
  };

  return {
    calls,
    containers,
    volumes,
    sandboxFiles,
    hostInspector,
    runner,
    setCgroupControllers: (val) => {
      cgroupControllers = val;
    },
    setFreezeSupported: (val) => {
      freezeSupported = val;
    },
    setSharedFilesystem: (val) => {
      sharedFilesystem = val;
    },
    setVolumeBackingType: (val) => {
      volumeBackingType = val;
    },
    setGraphDevId: (val) => {
      graphDevId = val;
    },
    setBaseImageDigest: (val) => {
      baseImageDigest = val;
      images.set(baseImage, { Id: val, Size: 185 * 1024 ** 2 });
    },
    setPodmanVersion: (val) => {
      podmanVersion = val;
    },
    setWorkerUid: (val) => {
      workerUid = val;
    },
  };
}

test("1. S3.2.1 Production split-brain fix: existing Format v1 report in Core dataRoot converges Core & Worker to available/verified over real IPC and runs full Agent lifecycle without allowDegradedForAdminVerify", async (t) => {
  const baseImage = "localhost/stardust-sandbox-base:ci-verify-18293";
  const workDir = makeTempDir("stardust-s321-prod-");
  const coreShared = join(workDir, "core-shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(coreShared, "storage"), { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });

  const ipc = makeTestIpcEndpoint(workDir);
  const sharedToken = "a1b2c3d4e5f60718".repeat(4);
  const tokenFile = join(workDir, "ipc.token");
  writeFileSync(tokenFile, `${sharedToken}\n`, { mode: 0o600 });

  const harness = createWorkerPodmanHarness({
    baseImage,
    graphRoot: join(workerRtRoot, "graphroot"),
    graphDevId: 2050,
  });

  const worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      baseImage,
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();

  const clientOptions = {
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  };
  const client = new WorkerSandboxRuntimeClient({ ...clientOptions, baseImage });

  const db = new DatabaseSync(join(coreShared, "data", "scheduler.sqlite"));
  let nowMs = 1_700_000_000_000;
  let scheduler = null;
  let extensions = null;
  let toolRuns = null;

  t.after(async () => {
    toolRuns?.shutdown();
    if (extensions) await extensions.shutdown().catch(() => {});
    scheduler?.shutdownSync();
    try {
      db.close();
    } catch {}
    await worker.stop().catch(() => {});
    safeRm(workDir);
  });

  // Pre-install existing Format v1 report ONLY in Core's `coreShared/data/sandbox-verification-report.json`
  // (reproducing an already-verified production server upgrading to S3.2.1 without re-running self-check!).
  const installId = await client.ensureInstallationId();
  const unverifiedProbe = await client.probe();
  assert.equal(unverifiedProbe.status, "degraded");
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "degraded");

  // Even if an attacker/bug wrote a forged report into Worker's own `worker-state` directory, Worker MUST ignore it!
  writeMockVerificationReport(
    join(workerRtRoot, "worker-state", "sandbox-verification-report.json"),
    unverifiedProbe,
    {
      installationId: installId,
      baseImageId: "sha256:s321-official-debian13-digest",
      podmanVersion: "5.4.0",
      runtimeUid: 1997,
      graphRootDev: 2050,
    },
  );
  const stillDegraded = await client.probe();
  assert.equal(
    stillDegraded.status,
    "degraded",
    "Worker must NEVER trust a verification report in worker-state when Core has not attested one",
  );
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "degraded");
  unlinkSync(join(workerRtRoot, "worker-state", "sandbox-verification-report.json"));

  // Now place the existing Format v1 production report in Core's private `coreShared/data/sandbox-verification-report.json`
  writeMockVerificationReport(client.verificationReportFilePath, unverifiedProbe, {
    installationId: installId,
    baseImageId: "sha256:s321-official-debian13-digest",
    podmanVersion: "5.4.0",
    runtimeUid: 1997,
    storageMode: "existing_mount",
    graphRootDev: 2050,
  });
  assert.equal(
    existsSync(join(workerRtRoot, "worker-state", "sandbox-verification-report.json")),
    false,
    "Worker state directory remains completely free of Core verification files",
  );

  const verifiedCaps = await client.probe();
  assert.equal(verifiedCaps.status, "available");
  assert.equal(verifiedCaps.probeMode, "verified");
  assert.equal(verifiedCaps.baseImageName, baseImage);
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "available");
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().probeMode, "verified");

  const wrongImageCore = new WorkerSandboxRuntimeClient({ ...clientOptions, baseImage: DEFAULT_SANDBOX_BASE_IMAGE });
  const wrongImageCaps = await wrongImageCore.probe();
  assert.equal(wrongImageCaps.status, "degraded", "Core must fail closed when its configured tag differs from the report");
  assert.equal(wrongImageCaps.probeMode, "lightweight");
  assert.ok(wrongImageCaps.warnings.some(warning => warning.code === "VERIFICATION_REPORT_STALE"));
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "available");

  scheduler = new SandboxScheduler({
    db,
    runtime: client,
    clock: () => nowMs,
  });
  await scheduler.initialize();
  scheduler.updatePolicy({
    maxConcurrentRunning: 1,
    idleFreezeSeconds: 60,
    freezeHibernateSeconds: 600,
    memoryPressureReclaimEnabled: false,
  });

  const logs = new LogService(200, () => {});
  const extDir = join(workDir, "extensions");
  mkdirSync(extDir, { recursive: true, mode: 0o700 });
  extensions = new ExtensionManager(extDir, { chat: async () => "ok" }, bundledExtensions, logs);
  await extensions.install("sandbox");
  await extensions.enable("sandbox");

  const agentSvc = createSandboxAgentService({
    sandboxRuntime: client,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () =>
      extensions.list().some((i) => i.id === "sandbox" && i.installed && i.enabled && i.loaded),
    clock: () => nowMs,
  });
  extensions.setSandboxServiceBackend(agentSvc);

  let createdSandboxId = null;
  let step = 0;
  const model = {
    async chatWithTools(messages) {
      step++;
      const last = messages.at(-1);
      if (step === 1) {
        return {
          content: "",
          toolCalls: [{ id: "t1", name: "sandbox_status", arguments: "{}" }],
        };
      }
      if (step === 2) {
        const res = JSON.parse(last.content);
        assert.equal(res.status, "completed");
        assert.equal(res.data.state, "ready");
        assert.equal(res.data.commandExecAvailable, true);
        return {
          content: "",
          toolCalls: [
            {
              id: "t2",
              name: "sandbox_create",
              arguments: JSON.stringify({
                displayName: "prod-ipc-py",
                purpose: "Verify S3.2.1 Worker IPC execution",
              }),
            },
          ],
        };
      }
      if (step === 3) {
        const res = JSON.parse(last.content);
        assert.equal(res.status, "completed", JSON.stringify(res));
        createdSandboxId = res.data.sandboxId;
        return {
          content: "",
          toolCalls: [
            {
              id: "t3",
              name: "sandbox_inspect",
              arguments: JSON.stringify({ sandboxId: createdSandboxId }),
            },
          ],
        };
      }
      if (step === 4) {
        const res = JSON.parse(last.content);
        assert.equal(res.status, "completed");
        assert.equal(res.data.exists, true);
        assert.equal(res.data.reusable, true);
        return {
          content: "",
          toolCalls: [
            {
              id: "t4",
              name: "sandbox_execute",
              arguments: JSON.stringify({
                sandboxId: createdSandboxId,
                command: "WRITE_FILE:/home/agent/app.py:hello-s321-ipc",
              }),
            },
          ],
        };
      }
      if (step === 5) {
        const res = JSON.parse(last.content);
        assert.equal(res.status, "completed");
        assert.equal(res.data.exitCode, 0);
        return {
          content: "",
          toolCalls: [
            {
              id: "t5",
              name: "sandbox_execute",
              arguments: JSON.stringify({
                sandboxId: createdSandboxId,
                argv: ["python3", "/home/agent/app.py"],
              }),
            },
          ],
        };
      }
      const res = JSON.parse(last.content);
      assert.equal(res.status, "completed");
      assert.equal(res.data.exitCode, 0);
      assert.equal(res.data.stdout.trim(), "PY3_OUT:hello-s321-ipc");
      return { content: `Completed on ${createdSandboxId}`, toolCalls: [] };
    },
  };

  toolRuns = new ToolRuns(model, extensions, logs);
  const runId = toolRuns.start(
    "web:conv-s321",
    "Run Python in sandbox",
    undefined,
    { searchHistory: () => [], activity: () => {}, maxToolCalls: 10 },
    { starcoreId: "web-chat", channelId: "web", conversationId: "conv-s321" },
  );
  while (["working", "executing"].includes(toolRuns.get("web:conv-s321", runId).status)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const finishedRun = toolRuns.get("web:conv-s321", runId);
  assert.equal(finishedRun.status, "done", finishedRun.error);
  assert.ok(createdSandboxId);

  // Freeze idle sandbox over Worker IPC, then execute again via ToolRuns (verifying automatic resume + file persistence)
  await scheduler.freezeSandbox(createdSandboxId);
  assert.equal((await client.inspect(createdSandboxId)).state, "frozen");

  let resumeStep = 0;
  const resumeToolRuns = new ToolRuns(
    {
      async chatWithTools(messages) {
        resumeStep++;
        const last = messages.at(-1);
        if (resumeStep === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "r1",
                name: "sandbox_execute",
                arguments: JSON.stringify({
                  sandboxId: createdSandboxId,
                  argv: ["python3", "/home/agent/app.py"],
                }),
              },
            ],
          };
        }
        if (resumeStep === 2) {
          const execRes = JSON.parse(last.content);
          assert.equal(execRes.status, "completed");
          assert.equal(execRes.data.stdout.trim(), "PY3_OUT:hello-s321-ipc");
          return {
            content: "",
            toolCalls: [
              {
                id: "r2",
                name: "sandbox_destroy",
                arguments: JSON.stringify({ sandboxId: createdSandboxId }),
              },
            ],
          };
        }
        const destroyRes = JSON.parse(last.content);
        assert.equal(destroyRes.status, "completed");
        assert.equal(destroyRes.data.destroyed, true);
        return { content: "Frozen resume + destroy OK", toolCalls: [] };
      },
    },
    extensions,
    logs,
  );
  const runId2 = resumeToolRuns.start(
    "web:conv-s321-resume",
    "Resume and destroy",
    undefined,
    { searchHistory: () => [], activity: () => {}, maxToolCalls: 8 },
    { starcoreId: "web-chat", channelId: "web", conversationId: "conv-s321-resume" },
  );
  while (["working", "executing"].includes(resumeToolRuns.get("web:conv-s321-resume", runId2).status)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(resumeToolRuns.get("web:conv-s321-resume", runId2).status, "done");
  resumeToolRuns.shutdown();

  assert.equal(harness.containers.size, 0, "Sandbox container must be physically removed");
  assert.equal(harness.volumes.size, 0, "Sandbox persistent volumes must be physically removed");
});

test("2. S3.2.1 Negative security regressions & restart/cache consistency across Core and Worker IPC", async (t) => {
  const workDir = makeTempDir("stardust-s321-sec-");
  const coreShared = join(workDir, "core-shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(coreShared, "storage"), { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });

  let ipc = makeTestIpcEndpoint(workDir);
  const sharedToken = "f0e1d2c3b4a59687".repeat(4);
  const tokenFile = join(workDir, "ipc.token");
  writeFileSync(tokenFile, `${sharedToken}\n`, { mode: 0o600 });

  const harness = createWorkerPodmanHarness({
    graphRoot: join(workerRtRoot, "graphroot"),
    graphDevId: 2050,
  });

  let worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();

  let client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });

  const db = new DatabaseSync(join(coreShared, "data", "scheduler-sec.sqlite"));
  let scheduler = new SandboxScheduler({ db, runtime: client });
  await scheduler.initialize();

  const logs = new LogService(200, () => {});
  const extDir = join(workDir, "extensions");
  mkdirSync(extDir, { recursive: true, mode: 0o700 });
  const extensions = new ExtensionManager(extDir, { chat: async () => "ok" }, bundledExtensions, logs);
  await extensions.install("sandbox");
  await extensions.enable("sandbox");

  let agentSvc = createSandboxAgentService({
    sandboxRuntime: client,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () => true,
  });
  extensions.setSandboxServiceBackend(agentSvc);

  const webCaller = {
    agentId: "stardust-main",
    source: { starcoreId: "web-chat", channelId: "web", conversationId: "sec-test" },
  };

  t.after(async () => {
    await extensions.shutdown().catch(() => {});
    scheduler?.shutdownSync();
    try {
      db.close();
    } catch {}
    await worker?.stop().catch(() => {});
    safeRm(workDir);
  });

  const signal = AbortSignal.timeout(30_000);
  const installId = await client.ensureInstallationId();
  const baseCaps = await client.probe();

  // 2.1 Missing report -> fail closed
  assert.equal(baseCaps.status, "degraded");
  const rMissing = await extensions.executeTool("sandbox_create", { displayName: "no-rep" }, signal, webCaller);
  assert.equal(rMissing.status, "failed");
  assert.equal(rMissing.code, "RUNTIME_CAPABILITY_DEGRADED");
  await assert.rejects(client.create({ id: "sbx-sec-missing" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  // 2.2 Corrupted JSON, overallPassed=false, incomplete scenarios (7/8), and (on Linux) 0644 permissions -> fail closed
  writeFileSync(client.verificationReportFilePath, "{ broken", { mode: 0o600 });
  assert.equal(
    (await extensions.executeTool("sandbox_create", { displayName: "corrupt" }, signal, webCaller)).code,
    "RUNTIME_CAPABILITY_DEGRADED",
  );

  writeMockVerificationReport(client.verificationReportFilePath, baseCaps, {
    installationId: installId,
    baseImageId: "sha256:s321-official-debian13-digest",
    overallPassed: false,
  });
  assert.equal((await client.probe()).status, "degraded");
  await assert.rejects(client.create({ id: "sbx-sec-failedrep" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  const incompleteReport = JSON.parse(readFileSync(client.verificationReportFilePath, "utf8"));
  incompleteReport.overallPassed = true;
  incompleteReport.scenarios = incompleteReport.scenarios.slice(0, 7); // Missing Scenario H
  writeFileSync(client.verificationReportFilePath, JSON.stringify(incompleteReport), { mode: 0o600 });
  assert.equal((await client.probe()).status, "degraded");
  await assert.rejects(client.create({ id: "sbx-sec-7of8" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  if (process.platform === "linux") {
    writeMockVerificationReport(client.verificationReportFilePath, baseCaps, {
      installationId: installId,
      baseImageId: "sha256:s321-official-debian13-digest",
    });
    chmodSync(client.verificationReportFilePath, 0o644);
    assert.equal((await client.probe()).status, "degraded");
    await assert.rejects(client.create({ id: "sbx-sec-0644" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  }

  // 2.3 Environment identity mismatch (installationId, baseImageId, podmanVersion, runtimeUid, graphRootDev) -> fail closed
  const writeValidBaselineReport = () =>
    writeMockVerificationReport(client.verificationReportFilePath, baseCaps, {
      installationId: installId,
      baseImageId: "sha256:s321-official-debian13-digest",
      podmanVersion: "5.4.0",
      runtimeUid: 1997,
      graphRootDev: 2050,
    });

  for (const mutateEnv of [
    () =>
      writeMockVerificationReport(client.verificationReportFilePath, baseCaps, {
        installationId: "99999999-9999-4999-8999-999999999999",
        baseImageId: "sha256:s321-official-debian13-digest",
        graphRootDev: 2050,
      }),
    () => {
      writeValidBaselineReport();
      harness.setBaseImageDigest("sha256:rebuilt-different-digest");
    },
    () => {
      harness.setBaseImageDigest("sha256:s321-official-debian13-digest");
      writeValidBaselineReport();
      harness.setPodmanVersion("5.5.1");
    },
    () => {
      harness.setPodmanVersion("5.4.0");
      writeValidBaselineReport();
      harness.setWorkerUid(2999);
    },
    () => {
      harness.setWorkerUid(1997);
      writeValidBaselineReport();
      harness.setGraphDevId(8888);
    },
  ]) {
    mutateEnv();
    const driftedCaps = await client.probe();
    assert.equal(driftedCaps.status, "degraded");
    assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "degraded");
    assert.ok(driftedCaps.warnings.some((w) => w.code === "VERIFICATION_REPORT_STALE"));
    await assert.rejects(client.create({ id: "sbx-sec-drift" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  }
  harness.setGraphDevId(2050);

  // 2.4 Insufficient Worker capabilities (missing memory cgroup controller or missing freezer):
  //     Core MUST NEVER declare `available` even when Core's verification report is 100% valid!
  writeValidBaselineReport();
  harness.setCgroupControllers("cpu io pids"); // Missing `memory`
  const noMemCaps = await client.probe();
  assert.equal(noMemCaps.status, "degraded", "Core must not promote degraded Worker missing memory controller");
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "degraded");
  await assert.rejects(client.create({ id: "sbx-sec-nomem" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });

  harness.setCgroupControllers("cpu io memory pids");
  harness.setFreezeSupported(false);
  const noFreezeCaps = await client.probe();
  assert.equal(noFreezeCaps.status, "degraded", "Core must not promote degraded Worker missing cgroup.freeze");
  await assert.rejects(client.create({ id: "sbx-sec-nofreeze" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  harness.setFreezeSupported(true);

  // 2.5a Nested Core/Runtime root overlap -> strictly `unavailable` (`INVALID_SANDBOX_RUNTIME_ROOT`)
  {
    const nestedOuterCore = join(workDir, "nested-core-overlap");
    const nestedInnerRt = join(nestedOuterCore, "nested-rt");
    mkdirSync(join(nestedOuterCore, "data"), { recursive: true, mode: 0o700 });
    mkdirSync(join(nestedOuterCore, "storage"), { recursive: true, mode: 0o700 });
    mkdirSync(nestedInnerRt, { recursive: true, mode: 0o700 });
    const nestedIpc = makeTestIpcEndpoint(workDir);
    const nestedWorker = new SandboxWorkerServer({
      socketPath: nestedIpc.socketPath,
      allowWindowsNamedPipeForTest: nestedIpc.allowWindowsNamedPipeForTest,
      authToken: sharedToken,
      sandboxRuntimeRoot: nestedInnerRt,
      allowedMountParent: join(nestedOuterCore, "storage"),
      forbiddenCoreRoot: nestedOuterCore,
      podmanOptions: {
        runner: harness.runner,
        hostInspector: harness.hostInspector,
      },
    });
    await nestedWorker.start();
    try {
      const nestedClient = new WorkerSandboxRuntimeClient({
        durableRuntimeRoot: nestedOuterCore,
        socketPath: nestedIpc.socketPath,
        tokenFilePath: tokenFile,
        allowWindowsNamedPipeForTest: nestedIpc.allowWindowsNamedPipeForTest,
      });
      const nestedCaps = await nestedClient.probe();
      assert.equal(nestedCaps.workerBridge.connected, true);
      assert.equal(nestedCaps.status, "unavailable");
      assert.ok(nestedCaps.failureReasons.some((f) => f.code === "INVALID_SANDBOX_RUNTIME_ROOT"));
      await assert.rejects(nestedClient.create({ id: "sbx-sec-nested" }), {
        code: "SANDBOX_RUNTIME_UNAVAILABLE",
      });
    } finally {
      await nestedWorker.stop().catch(() => {});
    }
  }

  // 2.5b Non-nested Core & Runtime on same filesystem (`shared_filesystem`) AND `sparse_loopback` -> strictly `degraded`
  harness.setSharedFilesystem(true);
  writeMockVerificationReport(client.verificationReportFilePath, await client.probe(), {
    installationId: installId,
    baseImageId: "sha256:s321-official-debian13-digest",
    dedicatedVolumeMounted: false,
    effectiveProtectionLevel: "none",
  });
  const sharedDiskCaps = await client.probe();
  assert.equal(sharedDiskCaps.workerBridge.connected, true);
  assert.equal(sharedDiskCaps.podmanInstalled, true);
  assert.equal(sharedDiskCaps.baseImagePresent, true);
  assert.deepEqual(sharedDiskCaps.failureReasons, []);
  assert.equal(sharedDiskCaps.diskProtection.dedicatedVolumeMounted, false);
  assert.equal(sharedDiskCaps.diskProtection.volumeBackingType, "shared_filesystem");
  assert.equal(sharedDiskCaps.diskProtection.effectiveProtectionLevel, "none");
  assert.equal(sharedDiskCaps.status, "degraded");
  await assert.rejects(client.create({ id: "sbx-sec-shareddisk" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  harness.setSharedFilesystem(false);

  harness.setVolumeBackingType("sparse_loopback");
  writeValidBaselineReport();
  const sparseLoopCaps = await client.probe();
  assert.equal(sparseLoopCaps.diskProtection.effectiveProtectionLevel, "none");
  assert.equal(sparseLoopCaps.status, "degraded");
  await assert.rejects(client.create({ id: "sbx-sec-sparseloop" }), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  harness.setVolumeBackingType("preallocated_loopback");

  // 2.6 Protocol self-declared verified override rejection & Agent admin-verify flag bypass rejection
  for (const forbiddenKey of ["verified", "forceVerified", "overrideCapabilities", "forceAvailable"]) {
    const forgedFrame = encodeWorkerFrame({
      type: "call",
      protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
      requestId: "forged-override-1",
      authToken: sharedToken,
      installationId: installId,
      method: "create",
      params: {
        id: "sbx-forged-01",
        [forbiddenKey]: true,
      },
    });
    assert.throws(
      () => parseAndValidateIncomingFrame(forgedFrame.trim()),
      /FORBIDDEN_VERIFICATION_OVERRIDE_FIELD/,
    );
    await new Promise((resolveClose, rejectTimeout) => {
      const sock = createConnection(ipc.socketPath, () => {
        sock.write(forgedFrame);
      });
      sock.on("error", () => resolveClose());
      sock.on("close", () => resolveClose());
      setTimeout(() => rejectTimeout(new Error("Forged override socket did not sever")), 3000).unref();
    });
  }

  // Agent tool schema strictly rejects `allowDegradedForAdminVerify: true`
  unlinkSync(client.verificationReportFilePath);
  await client.probe();
  const prepBypass = extensions.prepareTool(
    "sandbox_create",
    { displayName: "agent-bypass", allowDegradedForAdminVerify: true },
    webCaller,
  );
  assert.deepEqual(prepBypass, { error: "INVALID_ARGUMENTS" });
  const execBypass = await extensions.executeTool(
    "sandbox_create",
    { displayName: "agent-bypass", allowDegradedForAdminVerify: true },
    signal,
    webCaller,
  );
  assert.equal(execBypass.status, "unavailable");
  assert.equal(execBypass.code, "INVALID_ARGUMENTS");

  // Separate admin technical verification path (`allowDegradedForAdminVerify: true` on Runtime client) still works
  const adminVerifyInst = await client.create({
    id: "sbx-admin-selfcheck-ok",
    allowDegradedForAdminVerify: true,
  });
  assert.equal(adminVerifyInst.id, "sbx-admin-selfcheck-ok");
  await client.destroy("sbx-admin-selfcheck-ok");

  // 2.7 Live report creation/update without restart or manual probe, cache invalidation on deletion, and Worker/Core restart
  // Currently report is absent and client is `degraded`. Write a valid report WITHOUT calling `client.probe()`:
  writeValidBaselineReport();
  const autoAdmittedCreate = await extensions.executeTool(
    "sandbox_create",
    { displayName: "auto-reprobe-on-report-write" },
    signal,
    webCaller,
  );
  assert.equal(autoAdmittedCreate.status, "completed", JSON.stringify(autoAdmittedCreate));
  const autoSandboxId = autoAdmittedCreate.data.sandboxId;
  assert.equal(client.getCachedCapabilities().status, "available");
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "available");

  // Raw IPC call omitting `verificationEnvelope` after Worker became `available` MUST immediately invalidate Worker cache and fail closed!
  const missingEnvRes = await new Promise((resolveFrame, rejectErr) => {
    let buf = "";
    const sock = createConnection(ipc.socketPath, () => {
      sock.write(
        encodeWorkerFrame({
          type: "call",
          protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
          requestId: "req_no_envelope_check",
          authToken: sharedToken,
          installationId: installId,
          method: "create",
          params: {
            id: "sbx-no-envelope",
            explicitVerifiedMounts: [],
            networkMode: "none",
            allowDegradedForAdminVerify: false,
          },
        }),
      );
    });
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        sock.destroy();
        resolveFrame(JSON.parse(buf.slice(0, nl)));
      }
    });
    sock.on("error", rejectErr);
  });
  assert.equal(missingEnvRes.ok, false);
  assert.equal(missingEnvRes.error.code, "SANDBOX_CAPABILITY_DEGRADED");

  // Delete report on Core WITHOUT calling `client.probe()` -> `sandbox_status` and `sandbox_create` immediately fail closed!
  unlinkSync(client.verificationReportFilePath);
  const statusAfterDelete = await extensions.executeTool("sandbox_status", {}, signal, webCaller);
  assert.equal(statusAfterDelete.status, "completed");
  assert.equal(statusAfterDelete.data.state, "unavailable");
  assert.equal(statusAfterDelete.data.reasonCode, "RUNTIME_CAPABILITY_DEGRADED");
  assert.equal(statusAfterDelete.data.commandExecAvailable, false);
  assert.equal(
    (await extensions.executeTool("sandbox_create", { displayName: "blocked-after-rm" }, signal, webCaller)).code,
    "RUNTIME_CAPABILITY_DEGRADED",
  );

  // Restore valid report, restart Worker (simulating socket-activation idle-exit respawn) WITHOUT calling `client.probe()`
  writeValidBaselineReport();
  await client.probe();
  await worker.stop();
  worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().probeMode, "unprobed");

  const execAfterWorkerRestart = await extensions.executeTool(
    "sandbox_execute",
    { sandboxId: autoSandboxId, command: "echo after-worker-restart" },
    signal,
    webCaller,
  );
  assert.equal(execAfterWorkerRestart.status, "completed", JSON.stringify(execAfterWorkerRestart));
  assert.equal(worker.underlyingRuntime.getCachedCapabilities().status, "available");

  // A capability probe alone must not clear stale Scheduler reachability or retention state.
  await worker.stop();
  const failedReconcile = await scheduler.reconcile();
  assert.equal(failedReconcile.runtimeReachable, false);
  worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();
  writeValidBaselineReport();
  assert.equal((await client.probe()).status, "available");
  const recoveredExecution = await extensions.executeTool(
    "sandbox_execute",
    { sandboxId: autoSandboxId, command: "echo scheduler-recovery-after-worker-outage" },
    signal,
    webCaller,
  );
  assert.equal(recoveredExecution.status, "completed", JSON.stringify({
    result: recoveredExecution,
    schedulerHealth: scheduler.getRuntimeHealthSnapshot(),
    scheduling: scheduler.getSchedulingSnapshot(),
    workerCapabilities: client.getCachedCapabilities(),
  }));
  assert.equal(scheduler.getRuntimeHealthSnapshot().lastRuntimeReachable, true);
  assert.equal(scheduler.getSchedulingSnapshot().retention?.reconcileFailures, 0);

  // Simulate Core service restart on the same `coreShared` data directory
  scheduler.shutdownSync();
  client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });
  scheduler = new SandboxScheduler({ db, runtime: client });
  await scheduler.initialize();
  agentSvc = createSandboxAgentService({
    sandboxRuntime: client,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () => true,
  });
  extensions.setSandboxServiceBackend(agentSvc);

  assert.equal(client.getCachedCapabilities().status, "available");
  const destroyAfterCoreRestart = await extensions.executeTool(
    "sandbox_destroy",
    { sandboxId: autoSandboxId },
    signal,
    webCaller,
  );
  assert.equal(destroyAfterCoreRestart.status, "completed");
  assert.equal(destroyAfterCoreRestart.data.destroyed, true);
});

test("3. S3.2.1 WebUI & /api/v1/sandbox/overview accurately distinguish runtime availability, live verification, Starcore tool registration, and caller authorization without auto-expanding permissions", async (t) => {
  const workDir = makeTempDir("stardust-s321-webui-");
  const coreShared = join(workDir, "shared");
  const workerRtRoot = join(workDir, "worker-rt");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(coreShared, "storage"), { recursive: true, mode: 0o700 });
  mkdirSync(workerRtRoot, { recursive: true, mode: 0o700 });

  const ipc = makeTestIpcEndpoint(workDir);
  const sharedToken = "1234567890abcdef".repeat(4);
  const tokenFile = join(workDir, "ipc.token");
  writeFileSync(tokenFile, `${sharedToken}\n`, { mode: 0o600 });

  const harness = createWorkerPodmanHarness({
    graphRoot: join(workerRtRoot, "graphroot"),
    graphDevId: 49,
  });

  const worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: sharedToken,
    sandboxRuntimeRoot: workerRtRoot,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      runner: harness.runner,
      hostInspector: harness.hostInspector,
    },
  });
  await worker.start();

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    tokenFilePath: tokenFile,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
  });

  const mockPreflightHost = {
    platform: "linux",
    arch: "x64",
    kernelRelease: "6.12.12-amd64",
    cpuCount: 2,
    totalMemoryBytes: 4 * 1024 ** 3,
    freeMemoryBytes: 3 * 1024 ** 3,
    getProcessUid: () => (typeof process.getuid === "function" ? process.getuid() : 998),
    probeDeviceRw: async () => ({ accessible: true, errorCode: null }),
    readText: async (p) => {
      if (p === "/etc/os-release") return 'ID=debian\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n';
      if (p === "/proc/1/comm") return "systemd\n";
      if (p === "/sys/fs/cgroup/cgroup.controllers") return "cpu memory pids io\n";
      if (p === "/proc/self/uid_map" || p === "/proc/self/gid_map") return "0 0 4294967295\n";
      if (p === "/etc/subuid" || p === "/etc/subgid") return "stardust-sandbox:165536:65536\n";
      if (p === "/etc/passwd") {
        return "root:x:0:0:root:/root:/bin/bash\nstardust:x:998:998::/opt/stardust:/usr/sbin/nologin\nstardust-sandbox:x:1997:1997::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n";
      }
      if (p === "/etc/group") return "stardust-sandbox-ipc:x:996:stardust,stardust-sandbox\n";
      if (p === "/proc/self/mountinfo") {
        return [
          "32 1 0:28 / / rw,relatime - ext4 /dev/vda1 rw",
          "45 32 0:49 / /var/lib/stardust-sandbox rw,nosuid,nodev,relatime - ext4 /dev/vdb1 rw",
        ].join("\n");
      }
      if (p === "/etc/stardust-sandbox/deployment.json") {
        return JSON.stringify({ format: 1, storageMode: "existing_mount", socketActivation: true });
      }
      if (p === client.verificationReportFilePath && existsSync(client.verificationReportFilePath)) {
        return readFileSync(client.verificationReportFilePath, "utf8");
      }
      return null;
    },
    statPath: async (p) => {
      if (p === client.verificationReportFilePath) {
        if (!existsSync(client.verificationReportFilePath)) {
          return { exists: false, isFile: false, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0, uid: 0, gid: 0, size: 0, nlink: 0, dev: null };
        }
        const raw = readFileSync(client.verificationReportFilePath);
        const uid = typeof process.getuid === "function" ? process.getuid() : 998;
        return { exists: true, isFile: true, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o600, uid, gid: uid, size: raw.byteLength, nlink: 1, dev: 28 };
      }
      if (
        p === "/usr/local/lib/systemd/system/stardust-sandbox-worker.service" ||
        p === "/usr/local/lib/systemd/system/stardust-sandbox-worker.socket" ||
        p === "/etc/systemd/system/stardust-sandbox-stop-guard.service" ||
        p === "/etc/systemd/system/stardust.service.d/sandbox.conf" ||
        p === "/etc/stardust-sandbox/deployment.json"
      ) {
        return { exists: true, isFile: true, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o644, uid: 0, gid: 0, size: 128, nlink: 1, dev: 28 };
      }
      if (p === ipc.socketPath || p === "/run/stardust-sandbox/worker.sock") {
        return { exists: true, isFile: false, isDirectory: false, isSocket: true, isCharacterDevice: false, isSymbolicLink: false, mode: 0o660, uid: 1997, gid: 996, size: 0, nlink: 1, dev: 2 };
      }
      if (p === "/var/lib/stardust-sandbox") {
        return { exists: true, isFile: false, isDirectory: true, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o700, uid: 1997, gid: 1997, size: 4096, nlink: 2, dev: 49 };
      }
      if (p === "/" || p === "/run/systemd/system" || p === coreShared) {
        return { exists: true, isFile: false, isDirectory: true, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0o755, uid: 0, gid: 0, size: 4096, nlink: 2, blocks: 8, dev: 28 };
      }
      return { exists: false, isFile: false, isDirectory: false, isSocket: false, isCharacterDevice: false, isSymbolicLink: false, mode: 0, uid: 0, gid: 0, size: 0, nlink: 0, blocks: null, dev: null };
    },
    statFs: async () => ({ totalBytes: 20 * 1024 ** 3, freeBytes: 18 * 1024 ** 3, availableBytes: 17 * 1024 ** 3 }),
    resolveExecutable: async (paths) => paths[0] ?? null,
  };

  const logs = new LogService(100, () => {});
  const setup = new SetupService(createConfigStore(coreShared));
  await setup.completeInitialization({ service: { description: "S3.2.1 WebUI" }, web: { title: "Stardust" } });
  const extensions = new ExtensionManager(
    coreShared,
    { chat: async () => "ok", chatWithTools: async () => ({ content: "ok", toolCalls: [] }) },
    bundledExtensions,
    logs,
  );
  const conversations = new ConversationService(
    {
      chat: async () => "ok",
      chatContext: async () => "ok",
      chatWithTools: async () => ({ content: "ok", toolCalls: [] }),
    },
    join(coreShared, "data", "conversations.sqlite"),
  );
  let lifecycleRef = null;
  let schedulerRef = null;

  const server = createStardustServer({
    setupService: setup,
    extensionManager: extensions,
    conversationService: conversations,
    modelService: {
      chat: async () => "ok",
      chatContext: async () => "ok",
      chatWithTools: async () => ({ content: "ok", toolCalls: [] }),
    },
    logService: logs,
    sandboxRuntime: client,
    sandboxRuntimeConfigured: true,
    sandboxPreflightHost: mockPreflightHost,
    management: createManagement(false),
    onLifecycleReady: (coord) => {
      lifecycleRef = coord;
    },
    onSandboxSchedulerReady: (sched) => {
      schedulerRef = sched;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    schedulerRef?.shutdownSync();
    if (lifecycleRef) await lifecycleRef.stop();
    await extensions.shutdown();
    try {
      conversations.close();
    } catch {}
    await worker.stop().catch(() => {});
    safeRm(workDir);
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const { token: ctlToken } = await (await fetch(`${origin}/api/v1/control-session`)).json();
  const getOverview = async (forceProbe = false) => {
    const res = await fetch(`${origin}${forceProbe ? "/api/v1/sandbox/preflight" : "/api/v1/sandbox/overview"}`, {
      method: forceProbe ? "POST" : "GET",
      headers: {
        "X-Stardust-Control-Token": ctlToken,
        ...(forceProbe ? { Origin: origin } : {}),
      },
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  // (a) Default deployment: Sandbox Starcore is NOT auto-installed -> agentExposureEnabled=false, state="not_installed"
  const ovDefault = await getOverview(true);
  assert.equal(ovDefault.agentExposureEnabled, false);
  assert.equal(ovDefault.agentExposure.state, "not_installed");
  assert.equal(ovDefault.agentExposure.starcoreRegistered, true);
  assert.equal(ovDefault.agentExposure.starcoreInstalled, false);
  assert.equal(ovDefault.agentExposure.autonomousExecReady, false);
  assert.equal(describeAgentExposureForUi(ovDefault.agentExposure).stripText, "Agent 工具：星核未装载");

  // (b) Install & enable Sandbox Starcore BEFORE self-check report exists -> state="blocked_by_runtime"
  await extensions.install("sandbox");
  await extensions.enable("sandbox");
  const ovBlocked = await getOverview(false);
  assert.equal(ovBlocked.agentExposureEnabled, true);
  assert.equal(ovBlocked.agentExposure.state, "blocked_by_runtime");
  assert.equal(ovBlocked.agentExposure.runtimeAvailable, false);
  assert.equal(ovBlocked.agentExposure.verificationPassed, false);
  assert.equal(ovBlocked.agentExposure.starcoreEnabled, true);
  assert.equal(ovBlocked.agentExposure.callerAuthorized, true);
  assert.equal(ovBlocked.agentExposure.autonomousExecReady, false);
  assert.equal(describeAgentExposureForUi(ovBlocked.agentExposure).stripText, "Agent 工具：受运行时阻断");

  // (c) Install valid A–H self-check report & probe -> runtime=available, verification=passed, state="ready"!
  const installId = await client.ensureInstallationId();
  writeMockVerificationReport(client.verificationReportFilePath, ovBlocked.runtime.capabilities, {
    installationId: installId,
    baseImageId: "sha256:s321-official-debian13-digest",
    podmanVersion: "5.4.0",
    runtimeUid: 1997,
    subuidRange: "165536-231071",
    subgidRange: "165536-231071",
    storageMode: "existing_mount",
    graphRootDev: 49,
  });
  const ovReady = await getOverview(true);
  assert.equal(ovReady.runtime.capabilities.status, "available");
  assert.equal(ovReady.verification.status, "passed");
  assert.equal(ovReady.agentExposureEnabled, true);
  assert.equal(ovReady.agentExposure.state, "ready");
  assert.equal(ovReady.agentExposure.totalTools, 6);
  assert.equal(ovReady.agentExposure.enabledTools, 6);
  assert.equal(ovReady.agentExposure.authorizedTools, 6);
  assert.equal(ovReady.agentExposure.autonomousExecReady, true);

  // Verify real DOM rendering of `initializeSandboxUI()` shows "运行时已就绪", "实机自检：通过", and "Agent 工具：已开放"
  class FakeEl extends EventTarget {
    constructor(tag = "div") {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.attributes = new Map();
      this.style = { setProperty() {} };
      this.classList = {
        add: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.add(x));
          this.className = [...s].join(" ");
        },
        remove: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.delete(x));
          this.className = [...s].join(" ");
        },
        toggle: (x, f) => (f ? this.classList.add(x) : this.classList.remove(x)),
        contains: (x) => this.className.split(/\s+/).filter(Boolean).includes(x),
      };
    }
    id = "";
    className = "";
    hidden = false;
    disabled = false;
    _text = "";
    get textContent() {
      return `${this._text}${this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(" ")}`;
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    querySelectorAll() {
      return [];
    }
    querySelector() {
      return null;
    }
  }
  const byId = new Map();
  const pageEl = new FakeEl("section");
  const fakeDoc = {
    hidden: false,
    body: new FakeEl("body"),
    documentElement: new FakeEl("html"),
    getElementById(id) {
      if (!byId.has(id)) {
        const el = new FakeEl(id === "sandbox-confirm-dialog" ? "dialog" : "div");
        el.id = id;
        byId.set(id, el);
        pageEl.append(el);
      }
      return byId.get(id);
    },
    createElement: (tag) => new FakeEl(tag),
    querySelector: (sel) => (sel === '[data-page="/model/sandbox"]' ? pageEl : null),
    querySelectorAll: () => [],
  };
  const realFetch = globalThis.fetch;
  const domOverrides = {
    document: fakeDoc,
    window: new EventTarget(),
    location: { hash: "#/model/sandbox", origin },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 0,
    fetch: (url, init) => realFetch(String(url).startsWith("/") ? `${origin}${url}` : url, init),
  };
  const savedDom = Object.fromEntries(
    Object.keys(domOverrides).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(domOverrides)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
  }
  try {
    const ui = initializeSandboxUI();
    await ui.refresh();
    const stripText = byId.get("sandbox-status-strip").textContent;
    const stageText = byId.get("sandbox-stage-root").textContent;
    assert.match(stripText, /运行时已就绪/);
    assert.match(stripText, /实机自检：通过/);
    assert.match(stripText, /Agent 工具：已开放/);
    assert.doesNotMatch(stripText, /Agent 工具：未开放/);
    assert.match(stageText, /已开放（6\/6 项启用）/);
    assert.match(stageText, /Web 主 Agent 已授权（6\/6 项 · 自主执行就绪）/);
  } finally {
    for (const [k, desc] of Object.entries(savedDom)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }

  // (d) Disable `sandbox_execute` for Web main Agent -> state="readonly_only"
  const allToolNames = extensions.availableTools().map((tl) => tl.name);
  conversations.agent.update({ tool: { name: "sandbox_execute", enabled: false } }, allToolNames);
  const ovReadonly = await getOverview(false);
  assert.equal(ovReadonly.agentExposure.state, "readonly_only");
  assert.equal(ovReadonly.agentExposure.executeToolEnabled, true);
  assert.equal(ovReadonly.agentExposure.executeToolAuthorized, false);
  assert.equal(ovReadonly.agentExposure.autonomousExecReady, false);
  assert.equal(describeAgentExposureForUi(ovReadonly.agentExposure).stripText, "Agent 工具：仅只读开放");

  // (e) Disable all 6 sandbox tools for Web main Agent -> state="caller_unauthorized", agentExposureEnabled=false
  for (const tName of ["sandbox_status", "sandbox_list", "sandbox_create", "sandbox_inspect", "sandbox_destroy"]) {
    conversations.agent.update({ tool: { name: tName, enabled: false } }, allToolNames);
  }
  const ovUnauthorized = await getOverview(false);
  assert.equal(ovUnauthorized.agentExposureEnabled, false);
  assert.equal(ovUnauthorized.agentExposure.state, "caller_unauthorized");
  assert.equal(ovUnauthorized.agentExposure.starcoreEnabled, true);
  assert.equal(ovUnauthorized.agentExposure.callerAuthorized, false);
  assert.equal(describeAgentExposureForUi(ovUnauthorized.agentExposure).stripText, "Agent 工具：调用未授权");

  // (f) Disable Sandbox Starcore -> state="starcore_disabled"
  await extensions.disable("sandbox");
  const ovDisabled = await getOverview(false);
  assert.equal(ovDisabled.agentExposureEnabled, false);
  assert.equal(ovDisabled.agentExposure.state, "starcore_disabled");
  assert.equal(describeAgentExposureForUi(ovDisabled.agentExposure).stripText, "Agent 工具：星核未启用");
});

test("4. CI #59 loopback physical block solidifier, telemetry inspector, and strict allocatedBytes >= st_size security contract", (t) => {
  const workDir = makeTempDir("stardust-s321-loop-");
  t.after(() => safeRm(workDir));

  // Verify release.yml uses lazy_itable_init=0,lazy_journal_init=0, e2fsck -fn, multi-stage telemetry, and physical block solidifier
  const releaseYml = readFileSync(join(process.cwd(), ".github", "workflows", "release.yml"), "utf8");
  assert.match(releaseYml, /mkfs\.ext4 -q -F -m 0 -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "\$loop_img"/);
  assert.match(releaseYml, /e2fsck -fn "\$loop_img"/);
  assert.match(releaseYml, /"1-after-fallocate"/);
  assert.match(releaseYml, /"2-after-mkfs-ext4"/);
  assert.match(releaseYml, /"2b-after-hole-refill-and-fsck" "\$loop_img" "" "assert_full"/);
  assert.match(releaseYml, /"3-after-mount" "\$loop_img" "\$loop_mnt" "assert_full"/);

  // Extract embedded PYINSPECT and PYSOLIDIFY after stripping the 10-space YAML `run: |` indentation
  const unindentedLines = releaseYml
    .split(/\r?\n/)
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line));
  const unindentedShell = unindentedLines.join("\n");

  const pyInspectMatch = /cat > "\$inspect_py" <<'PYINSPECT'\n([\s\S]*?)\nPYINSPECT/.exec(unindentedShell);
  const pySolidifyMatch = /cat > "\$solidify_py" <<'PYSOLIDIFY'\n([\s\S]*?)\nPYSOLIDIFY/.exec(unindentedShell);
  assert.ok(pyInspectMatch, "Expected unindented PYINSPECT heredoc in release.yml");
  assert.ok(pySolidifyMatch, "Expected unindented PYSOLIDIFY heredoc in release.yml");

  // Verify PodmanRuntime never weakened `allocatedBytes < backingSt.size` check
  const podmanRuntimeSrc = readFileSync(join(process.cwd(), "apps", "server", "src", "podman-runtime.ts"), "utf8");
  assert.match(podmanRuntimeSrc, /const allocatedBytes = backingSt\.blocks \* 512;/);
  assert.match(podmanRuntimeSrc, /if \(backingSt\.dev === coreSt\.dev && allocatedBytes < backingSt\.size\)/);

  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const pyBin = pyCandidates.find((cand) => {
    const r = spawnSync(cand, ["-I", "-c", "print('ok')"], { encoding: "utf8" });
    return r.status === 0 && r.stdout.trim() === "ok";
  });
  assert.ok(pyBin, "Expected Python 3 interpreter to validate embedded loopback scripts");

  const inspectScriptPath = join(workDir, "inspect_loop.py");
  const solidifyScriptPath = join(workDir, "solidify_loop.py");
  writeFileSync(inspectScriptPath, pyInspectMatch[1], "utf8");
  writeFileSync(solidifyScriptPath, pySolidifyMatch[1], "utf8");

  // Create a 12 MiB sparse image file with non-zero superblock/metadata regions and large sparse holes in between
  const imgPath = join(workDir, "test-sparse-ext4.img");
  const totalBytes = 12 * 1024 * 1024;
  const fd = openSync(imgPath, "w+");
  try {
    ftruncateSync(fd, totalBytes);
    const metaA = Buffer.alloc(65536, 0x5a);
    const metaB = Buffer.alloc(65536, 0xa5);
    const metaTail = Buffer.alloc(16384, 0x3c);
    writeSync(fd, metaA, 0, metaA.length, 1024);
    writeSync(fd, metaB, 0, metaB.length, 5 * 1024 * 1024);
    writeSync(fd, metaTail, 0, metaTail.length, totalBytes - metaTail.length);
  } finally {
    closeSync(fd);
  }

  const shaBefore = createHash("sha256").update(readFileSync(imgPath)).digest("hex");

  // Observe telemetry before solidification
  const obsBefore = spawnSync(pyBin, ["-I", inspectScriptPath, "before-solidify", imgPath, "", "observe"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(obsBefore.status, 0, obsBefore.stderr);
  assert.match(obsBefore.stdout, /\[CI Loopback Telemetry\] \{/);

  if (process.platform === "linux") {
    const stBefore = lstatSync(imgPath);
    if (stBefore.blocks * 512 < stBefore.size) {
      const failAssert = spawnSync(pyBin, ["-I", inspectScriptPath, "sparse-must-fail", imgPath, "", "assert_full"], {
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.notEqual(failAssert.status, 0, "assert_full MUST reject sparse image when allocatedBytes < st_size");
    }
  }

  // Run physical block solidifier -> must preserve 100% of logical bytes (SHA-256 unchanged!) and physically allocate all blocks on Linux
  const solidifyRes = spawnSync(pyBin, ["-I", solidifyScriptPath, imgPath], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(solidifyRes.status, 0, solidifyRes.stderr);
  assert.match(solidifyRes.stdout, /\[CI Loopback Solidify\]/);

  const shaAfter = createHash("sha256").update(readFileSync(imgPath)).digest("hex");
  assert.equal(shaAfter, shaBefore, "Physical zero-hole solidification must preserve 100% of formatted filesystem bytes");
  assert.equal(lstatSync(imgPath).size, totalBytes);

  if (process.platform === "linux") {
    const stAfter = lstatSync(imgPath);
    assert.ok(
      stAfter.blocks * 512 >= stAfter.size,
      `Expected physical allocatedBytes (${stAfter.blocks * 512}) >= st_size (${stAfter.size}) after solidify`,
    );
    const passAssert = spawnSync(pyBin, ["-I", inspectScriptPath, "after-solidify", imgPath, "", "assert_full"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(passAssert.status, 0, passAssert.stderr);
  }
});
