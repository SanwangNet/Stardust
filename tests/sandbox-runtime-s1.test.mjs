import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep, dirname } from "node:path";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LogService } from "../apps/server/dist/logger.js";
import { PodmanRuntime } from "../apps/server/dist/podman-runtime.js";
import { assertContainerCgroupLimits, workerContainerCgroupParent } from "../apps/server/dist/sandbox-worker-cgroup.js";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  normalizeSandboxResourceLimits,
  SANDBOX_CONTRACT_VERSION,
  validateSandboxEnvMap,
  validateSandboxId,
  validateSandboxPosixCwd,
} from "../apps/server/dist/sandbox-runtime.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { writeMockVerificationReport } from "./fixtures/sandbox-verification-report.mjs";

function makeTempDir(prefix = "stardust-sbx-s1-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir) {
  const rel = relative(tmpdir(), dir);
  assert.ok(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

/**
 * Simulated Linux + Podman harness used exclusively in unit tests to verify PodmanRuntime's
 * exact CLI argv construction, clean env isolation, state machine, cgroup parsing, mount drift
 * quarantine, and exec convergence reaper without claiming real Linux kernel verification.
 */
function createMockLinuxPodmanHarness(overrides = {}) {
  const calls = [];
  const containers = new Map();
  const volumes = new Map();
  const images = new Map();
  let nextContainerSeq = 1;
  let reaperShouldFail = false;
  let reaperExitCodeOverride = null;
  let pauseShouldFailInspect = false;

  const files = new Map([
    ["/proc/self/status", overrides.procStatus ?? "Name:\tnode\nCapBnd:\t000001ffffffffff\n"],
    ["/etc/subuid", overrides.subuid ?? "stardust-sandbox:165536:65536\n"],
    ["/etc/subgid", overrides.subgid ?? "stardust-sandbox:165536:65536\n"],
    ["/sys/fs/cgroup/cgroup.controllers", overrides.controllers ?? "cpuset cpu io memory pids\n"],
    ["/proc/self/cgroup", "0::/user.slice/user-1001.slice/session-1.scope\n"],
    ["/sys/fs/cgroup/user.slice/user-1001.slice/session-1.scope/cgroup.controllers", overrides.controllers ?? "cpu io memory pids\n"],
    ["/sys/fs/cgroup/user.slice/user-1001.slice/session-1.scope/cgroup.freeze", "0\n"],
    ["/proc/sys/kernel/random/boot_id", overrides.bootId ?? "boot-s1-test-uuid\n"],
  ]);

  const cgroupTelemetry = new Map();

  const hostInspector = {
    platform: overrides.platform ?? "linux",
    arch: "x64",
    getUid: () => overrides.uid ?? 1001,
    getGid: () => overrides.gid ?? 1001,
    getUsername: () => overrides.username ?? "stardust-sandbox",
    getHomeDir: () => overrides.homeDir ?? "/var/lib/stardust-sandbox",
    getXdgRuntimeDir: () => overrides.xdgRuntimeDir ?? "/run/user/1001",
    resolveBinary: async (candidates) => {
      if (overrides.podmanMissing && candidates.some((c) => c.includes("podman"))) return null;
      if (overrides.newuidmapMissing && candidates.some((c) => c.includes("newuidmap"))) return null;
      return candidates[0] ?? null;
    },
    readTextIfExists: async (p) => {
      const normalized = p.replace(/\\/g, "/");
      if (cgroupTelemetry.has(normalized)) return cgroupTelemetry.get(normalized);
      return files.get(normalized) ?? null;
    },
    pathReadableWritable: async () => ({
      exists: overrides.homeExists ?? true,
      writable: overrides.cgroupWritable ?? true,
    }),
    statfsBytes: async () => ({
      totalBytes: 100 * 1024 ** 3,
      freeBytes: 80 * 1024 ** 3,
      availableBytes: 75 * 1024 ** 3,
    }),
    statDeviceId: async (targetPath) => {
      if (overrides.sharedFilesystem) return 2049;
      const p = String(targetPath ?? "");
      if (p.includes("stardust-sandbox") || p.includes("podman")) return 2050;
      return 2049;
    },
    computeDirectoryBytesBounded: async () => 4096,
  };

  const runner = async (executable, argv, options) => {
    calls.push({ executable, argv: [...argv], env: { ...options.env }, stdin: options.stdin, timeoutMs: options.timeoutMs });

    // Strip global flags (--events-backend=file, --syslog=false, --root ..., --runroot ..., --cgroup-manager ...)
    let idx = 0;
    while (idx < argv.length && argv[idx].startsWith("--")) {
      if (argv[idx] === "--root" || argv[idx] === "--runroot" || argv[idx] === "--cgroup-manager") {
        idx += 2;
      } else {
        idx += 1;
      }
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
          version: { Version: "5.4.0" },
          host: {
            ociRuntime: { name: "crun" },
            security: { rootless: overrides.rootless ?? true },
            cgroupVersion: "v2",
          },
          store: {
            graphDriverName: overrides.storageDriver ?? "overlay",
            graphRoot: overrides.graphRoot ?? "/var/lib/stardust-sandbox/storage",
            runRoot: "/run/user/1001/containers",
            graphOptions: overrides.graphOptions ?? {},
          },
        }),
      );
    }

    if (sub[0] === "image" && sub[1] === "exists") {
      const img = sub[sub.length - 1];
      if (images.has(img)) return ok();
      return overrides.baseImageMissing ? fail("image not known", 1) : ok();
    }

    if (sub[0] === "image" && sub[1] === "inspect") {
      const img = sub[sub.length - 1];
      const rec = images.get(img);
      if (!rec) return fail("image not known", 125);
      return ok(JSON.stringify([rec]));
    }

    if (sub[0] === "image" && sub[1] === "rm") {
      const img = sub[sub.length - 1];
      images.delete(img);
      return ok(`${img}\n`);
    }

    if (sub[0] === "volume" && sub[1] === "inspect") {
      const volName = sub[sub.length - 1];
      const vol = volumes.get(volName);
      if (!vol) return fail("no such volume", 125);
      return ok(JSON.stringify([vol]));
    }

    if (sub[0] === "volume" && sub[1] === "create") {
      const volName = sub[sub.length - 1];
      const labels = {};
      for (let i = 2; i < sub.length; i++) {
        if (sub[i] === "--label" && sub[i + 1]) {
          const eq = sub[i + 1].indexOf("=");
          labels[sub[i + 1].slice(0, eq)] = sub[i + 1].slice(eq + 1);
          i++;
        }
      }
      volumes.set(volName, { Name: volName, Mountpoint: `/var/lib/stardust-sandbox/volumes/${volName}`, Labels: labels });
      return ok(`${volName}\n`);
    }

    if (sub[0] === "volume" && sub[1] === "rm") {
      const volName = sub[sub.length - 1];
      volumes.delete(volName);
      return ok(`${volName}\n`);
    }

    if (sub[0] === "container" && sub[1] === "exists") {
      const name = sub[sub.length - 1];
      return containers.has(name) ? ok() : fail("no such container", 1);
    }

    if (sub[0] === "container" && sub[1] === "create") {
      const sepIdx = sub.indexOf("--");
      const image = sub[sepIdx + 1];
      let name = "";
      let netMode = "bridge";
      const labels = {};
      const mounts = [];
      for (let i = 2; i < sepIdx; i++) {
        if (sub[i] === "--name") name = sub[++i];
        else if (sub[i] === "--network") netMode = sub[++i];
        else if (sub[i] === "--mount") mounts.push(sub[++i]);
        else if (sub[i] === "--label") {
          const kv = sub[++i];
          const eq = kv.indexOf("=");
          labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      const cid = `${String(nextContainerSeq++).padStart(64, "0")}`;
      const cgRel = `/user.slice/libpod-${cid}.scope`;
      containers.set(name, {
        Id: cid,
        Name: `/${name}`,
        Created: new Date().toISOString(),
        Config: { Image: image, Labels: labels },
        HostConfig: { NetworkMode: netMode, Mounts: mounts },
        SizeRw: 8192,
        SizeRootFs: 180 * 1024 ** 2,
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
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/memory.current`, "25165824\n"); // 24 MiB
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/memory.max`, "536870912\n"); // 512 MiB
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/cpu.max`, "100000 100000\n");
      cgroupTelemetry.set(`/sys/fs/cgroup${cgRel}/pids.max`, "128\n");
      return ok(`${cid}\n`);
    }

    if (sub[0] === "container" && sub[1] === "inspect") {
      const name = sub[sub.length - 1];
      const c = containers.get(name);
      if (!c) return fail("Error: no such container", 125);
      return ok(JSON.stringify([c]));
    }

    if (sub[0] === "container" && sub[1] === "start") {
      const name = sub[sub.length - 1];
      const c = containers.get(name);
      if (!c) return fail("no such container", 125);
      c.State.Status = "running";
      c.State.Running = true;
      c.State.Paused = false;
      c.State.Pid = 4242;
      c.State.StartedAt = new Date().toISOString();
      return ok(`${name}\n`);
    }

    if (sub[0] === "container" && sub[1] === "pause") {
      const name = sub[sub.length - 1];
      const c = containers.get(name);
      if (!c) return fail("no such container", 125);
      if (!pauseShouldFailInspect) {
        c.State.Status = "paused";
        c.State.Paused = true;
        c.State.Running = true;
      }
      return ok(`${name}\n`);
    }

    if (sub[0] === "container" && sub[1] === "unpause") {
      const name = sub[sub.length - 1];
      const c = containers.get(name);
      if (!c) return fail("no such container", 125);
      c.State.Status = "running";
      c.State.Paused = false;
      c.State.Running = true;
      return ok(`${name}\n`);
    }

    if (sub[0] === "container" && (sub[1] === "stop" || sub[1] === "kill")) {
      const name = sub[sub.length - 1];
      const c = containers.get(name);
      if (!c) return fail("no such container", 125);
      c.State.Status = "exited";
      c.State.Running = false;
      c.State.Paused = false;
      c.State.Pid = 0;
      c.State.FinishedAt = new Date().toISOString();
      return ok(`${name}\n`);
    }

    if (sub[0] === "container" && sub[1] === "rm") {
      const name = sub[sub.length - 1];
      if (!containers.has(name)) return fail("no such container", 125);
      containers.delete(name);
      return ok(`${name}\n`);
    }

    if (sub[0] === "container" && sub[1] === "commit") {
      const sepIdx = sub.indexOf("--");
      const srcName = sub[sepIdx + 1];
      const targetImage = sub[sepIdx + 2];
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
      images.set(targetImage, {
        Id: `sha256:${String(nextContainerSeq++).padStart(64, "a")}`,
        RepoTags: [targetImage],
        Labels: labels,
        Config: { Labels: labels },
      });
      return ok(`${targetImage}\n`);
    }

    if (sub[0] === "container" && sub[1] === "rename") {
      const sepIdx = sub.indexOf("--");
      const fromName = sub[sepIdx + 1];
      const toName = sub[sepIdx + 2];
      const c = containers.get(fromName);
      if (!c) return fail("no such container", 125);
      if (containers.has(toName)) return fail("target name already in use", 125);
      containers.delete(fromName);
      c.Name = `/${toName}`;
      containers.set(toName, c);
      return ok(`${toName}\n`);
    }

    if (sub[0] === "container" && sub[1] === "ls") {
      const filters = [];
      for (let i = 2; i < sub.length; i++) {
        if (sub[i] === "--filter" && sub[i + 1]?.startsWith("label=")) {
          filters.push(sub[i + 1].slice("label=".length));
          i++;
        }
      }
      const matched = [];
      for (const [cName, cObj] of containers.entries()) {
        const lbls = cObj.Config.Labels ?? {};
        const allMatch = filters.every((f) => {
          const eq = f.indexOf("=");
          return lbls[f.slice(0, eq)] === f.slice(eq + 1);
        });
        if (allMatch) matched.push(cName);
      }
      return ok(`${matched.join("\n")}\n`);
    }

    if (sub[0] === "container" && sub[1] === "exec") {
      const sepIdx = sub.indexOf("--");
      const rawCmd = sub.slice(sepIdx + 2);
      // Reaper call check
      if (rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "reap") {
        if (reaperExitCodeOverride !== null) return fail("unaccounted post-baseline process", reaperExitCodeOverride);
        return reaperShouldFail ? fail("fork failed: resource temporarily unavailable", 1) : ok();
      }
      // Unwrap S1.1 4-layer exec wrapper: ["/bin/sh", "-c", WRAPPER, "stardust-exec", execId, "--", ...commandArgv]
      const cmd =
        rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "stardust-exec" && rawCmd[5] === "--"
          ? rawCmd.slice(6)
          : rawCmd;
      const joinedCmd = cmd.join(" ");
      if (joinedCmd.includes("SIMULATE_TIMEOUT")) {
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.from("partial-before-timeout", "utf8"),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: true,
          cancelled: false,
        };
      }
      if (joinedCmd.includes("SIMULATE_CANCEL")) {
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          cancelled: true,
        };
      }
      const stdinStr =
        options.stdin !== undefined
          ? (typeof options.stdin === "string" ? options.stdin : Buffer.from(options.stdin).toString("utf8"))
          : "";
      const outBuf = Buffer.from(`EXEC_OK:${joinedCmd}|STDIN:${stdinStr}`, "utf8");
      const truncated = outBuf.byteLength > options.maxOutputBytes;
      return {
        exitCode: joinedCmd.includes("EXIT_42") ? 42 : 0,
        signalName: null,
        stdout: truncated ? outBuf.subarray(0, options.maxOutputBytes) : outBuf,
        stderr: Buffer.from("STDERR_NOTE", "utf8"),
        stdoutTruncated: truncated,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
      };
    }

    return fail(`Unhandled mock podman command: ${sub.join(" ")}`, 1);
  };

  return {
    calls,
    containers,
    volumes,
    images,
    hostInspector,
    runner,
    setReaperShouldFail: (val) => { reaperShouldFail = val; },
    setReaperExitCodeOverride: (val) => { reaperExitCodeOverride = val; },
    setPauseShouldFailInspect: (val) => { pauseShouldFailInspect = val; },
  };
}

test("1. Real host safe unavailability & non-regression: unprobed status is unknown, unavailable runtime never executes on host, and core features stay intact", async (t) => {
  const root = makeTempDir("stardust-sbx-realhost-");
  t.after(() => safeRm(root));

  const runtime = new PodmanRuntime({ durableRuntimeRoot: root });
  // Initial cached capabilities must be "unknown" before any probe runs!
  const initial = runtime.getCachedCapabilities();
  assert.equal(initial.status, "unknown");
  assert.equal(initial.probeMode, "unprobed");

  // Rejects placing sandboxRuntimeRoot inside STARDUST_STORAGE_ROOT (shared/) so Podman layers never break backups!
  const badGraphRootRuntime = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: join(root, "podman-inside-shared"),
  });
  const badCaps = await badGraphRootRuntime.probe();
  assert.equal(badCaps.status, "unavailable");

  if (process.platform !== "linux") {
    const winCaps = await runtime.probe();
    assert.equal(winCaps.status, "unavailable");
    assert.ok(winCaps.failureReasons.some((r) => r.code === "UNSUPPORTED_PLATFORM"));

    // Never falls back to host shell execution when unavailable!
    const markerFile = join(root, "host-pwned.txt");
    await assert.rejects(
      runtime.create({ id: "sbx-win-blocked-01" }),
      { code: "SANDBOX_RUNTIME_UNAVAILABLE" },
    );
    await assert.rejects(
      runtime.execute("sbx-win-blocked-01", { shellCommand: `echo pwn > "${markerFile}"` }),
      { code: "SANDBOX_RUNTIME_UNAVAILABLE" },
    );
    assert.equal(existsSync(markerFile), false);
  }
});

test("2. Capability probing accurately diagnoses systemd CapabilityBoundingSet restriction, missing subuid, missing cgroup v2, and missing hard disk quota", async (t) => {
  const root = makeTempDir("stardust-sbx-probe-");
  t.after(() => safeRm(root));

  // 2.1 Simulate stardust.service environment: CapabilityBoundingSet=CAP_NET_BIND_SERVICE (0x400), no subuid
  const restrictedHarness = createMockLinuxPodmanHarness({
    procStatus: "Name:\tnode\nCapBnd:\t0000000000000400\n",
    subuid: "",
    subgid: "",
  });
  const restrictedRt = new PodmanRuntime({
    durableRuntimeRoot: root,
    runner: restrictedHarness.runner,
    hostInspector: restrictedHarness.hostInspector,
  });
  const rCaps = await restrictedRt.probe();
  assert.equal(rCaps.status, "unavailable");
  assert.equal(rCaps.capabilityBoundingSetOk, false);
  assert.ok(rCaps.failureReasons.some((f) => f.code === "CAPABILITY_BOUNDING_SET_RESTRICTED"));
  assert.ok(rCaps.failureReasons.some((f) => f.code === "SUBUID_SUBGID_MISSING"));

  // 2.2 Healthy Linux rootless user without live verification report yet -> "degraded" (never falsely "available" from podman info alone!)
  const unverifiedHarness = createMockLinuxPodmanHarness();
  const unverifiedRt = new PodmanRuntime({
    durableRuntimeRoot: root,
    runner: unverifiedHarness.runner,
    hostInspector: unverifiedHarness.hostInspector,
  });
  const uCaps = await unverifiedRt.probe();
  assert.equal(uCaps.status, "degraded");
  assert.equal(uCaps.diskHardQuotaAvailable, false);
  assert.ok(uCaps.warnings.some((w) => w.code === "LIVE_SELF_CHECK_REQUIRED"));
  assert.ok(uCaps.warnings.some((w) => w.code === "DISK_HARD_QUOTA_UNAVAILABLE"));

  // Normal (non-admin-verify) create is blocked while status is "degraded"!
  await assert.rejects(
    unverifiedRt.create({ id: "sbx-degraded-block" }),
    { code: "SANDBOX_CAPABILITY_DEGRADED" },
  );

  // 2.3 Incomplete scenarios (< 8 A–H items) MUST remain "degraded" with VERIFICATION_REPORT_STALE (matching WebUI!)
  writeMockVerificationReport(unverifiedRt.verificationReportFilePath, uCaps, {
    bootId: "boot-s1-test-uuid",
    baseImageSizeBytes: 210_000_000,
    scenarios: [{ id: "A", name: "DevEnv", passed: true, durationMs: 120, summary: "ok" }],
  });
  const incompleteCaps = await unverifiedRt.probe();
  assert.equal(incompleteCaps.status, "degraded");
  assert.ok(incompleteCaps.warnings.some((w) => w.code === "VERIFICATION_REPORT_STALE"));

  // Write full S1.2-compliant 0600 verification report (all A–H scenarios + environmentIdentity) -> upgrades to "available"
  writeMockVerificationReport(unverifiedRt.verificationReportFilePath, uCaps, {
    bootId: "boot-s1-test-uuid",
    baseImageSizeBytes: 210_000_000,
  });
  const vCaps = await unverifiedRt.probe();
  assert.equal(vCaps.status, "available");
  assert.equal(vCaps.probeMode, "verified");
  assert.equal(vCaps.diskHardQuotaAvailable, false);
});

test("system Worker sends a fixed cgroupfs parent and rejects a legacy container before start", async t => {
  const core = makeTempDir();
  const runtime = makeTempDir("stardust-sandbox-cgroup-");
  t.after(() => { safeRm(core); safeRm(runtime); });
  const harness = createMockLinuxPodmanHarness({ graphRoot: join(runtime, "graphroot") });
  const options = {
    durableRuntimeRoot: core, sandboxRuntimeRoot: runtime,
    runner: harness.runner, hostInspector: harness.hostInspector,
  };
  assert.throws(() => new PodmanRuntime({ ...options, cgroupManager: "cgroupfs", cgroupParent: "/outside" }),
    /Invalid system Worker cgroup parent/);
  const worker = new PodmanRuntime({ ...options, cgroupManager: "cgroupfs", cgroupParent: workerContainerCgroupParent });
  const preflight = await worker.probe();
  writeMockVerificationReport(worker.verificationReportFilePath, preflight, { bootId: "boot-s1-test-uuid" });
  assert.equal((await worker.probe()).status, "available");
  const { id } = await worker.create({ id: "sbx-cgroup-parent" });
  const create = harness.calls.find(call => call.argv.includes("container") && call.argv.includes("create")).argv;
  assert.deepEqual(create.slice(create.indexOf("--cgroup-manager"), create.indexOf("--cgroup-manager") + 2), ["--cgroup-manager", "cgroupfs"]);
  assert.deepEqual(create.slice(create.indexOf("--cgroups"), create.indexOf("--cgroups") + 4),
    ["--cgroups", "no-conmon", "--cgroup-parent", workerContainerCgroupParent]);
  // This harness does not report the new HostConfig fields, as with an existing unconfigured container.
  await assert.rejects(worker.start(id), { code: "SANDBOX_CAPABILITY_DEGRADED" });
  assert.ok(!harness.calls.some(call => call.argv.includes("container") && call.argv.includes("start")));
});

test("system Worker requires finite, matching kernel controller limits", () => {
  const resources = { cpus: 0.5, memoryBytes: 160 * 1024 ** 2, pidsLimit: 80 };
  const files = { cpu: "50000 100000", memory: "167772160", pids: "80" };
  assert.doesNotThrow(() => assertContainerCgroupLimits(files, resources));
  for (const invalid of [{ cpu: "max 100000" }, { cpu: "100000 100000" }, { memory: "max" }, { memory: "167776256" }, { pids: "max" }, { pids: "81" }]) {
    assert.throws(() => assertContainerCgroupLimits({ ...files, ...invalid }, resources), /Unexpected container cgroup limits/);
  }
});

test("3. Podman CLI clean-room security, input validation, resource flags, state transitions, freeze verification, ownership isolation & restart discovery", async (t) => {
  const root = makeTempDir("stardust-sbx-lifecycle-");
  const isolatedPodmanRoot = makeTempDir("stardust-podman-ext-");
  t.after(() => {
    safeRm(root);
    safeRm(isolatedPodmanRoot);
  });

  // Strict input validators
  for (const badId of ["", "UPPERCASE", "../escape", "sbx--double", "--privileged", "container_123", "sbx-x"]) {
    assert.throws(() => validateSandboxId(badId), { code: "SANDBOX_INVALID_ID" });
  }
  for (const badCwd of ["relative/path", "/home/agent/../etc", "/bad\x00path"]) {
    assert.throws(() => validateSandboxPosixCwd(badCwd), { code: "SANDBOX_INVALID_INPUT" });
  }
  assert.throws(() => validateSandboxEnvMap({ LD_PRELOAD: "/evil.so" }), { code: "SANDBOX_INVALID_INPUT" });
  assert.throws(() => validateSandboxEnvMap({ __STARDUST_EXEC_ID: "spoof" }), { code: "SANDBOX_INVALID_INPUT" });
  assert.throws(() => normalizeSandboxResourceLimits({ cpus: 0 }), { code: "SANDBOX_INVALID_INPUT" });
  assert.throws(() => normalizeSandboxResourceLimits({ memoryBytes: 1024 }), { code: "SANDBOX_INVALID_INPUT" });

  // Inject sensitive secrets into process.env to prove PodmanRuntime strips all host secrets!
  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-host-secret-must-never-leak-to-podman";
  t.after(() => {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
  });

  const harness = createMockLinuxPodmanHarness({
    graphRoot: join(isolatedPodmanRoot, "graphroot"),
  });
  const rt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: isolatedPodmanRoot,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });

  // Seed S1.2-compliant 0600 verification receipt (all A–H passed scenarios + environmentIdentity)
  const preCaps = await rt.probe();
  writeMockVerificationReport(rt.verificationReportFilePath, preCaps, {
    bootId: "boot-s1-test-uuid",
    baseImageSizeBytes: 200_000_000,
  });
  const verifiedPreCaps = await rt.probe();
  assert.equal(verifiedPreCaps.status, "available");

  // Create sandbox
  const created = await rt.create({
    id: "sbx-alpha-0001",
    displayName: "测试项目 Alpha; rm -rf /",
  });
  assert.equal(created.state, "created");
  assert.equal(created.containerName, "stardust-sbx-sbx-alpha-0001");
  assert.equal(created.displayName, "测试项目 Alpha; rm -rf /");
  assert.equal(created.networkMode, "none");

  // Verify Podman env had ZERO host secrets and exact security flags
  for (const call of harness.calls) {
    assert.equal(call.env.OPENAI_API_KEY, undefined, "Host secrets must never be inherited by podman subprocess");
  }
  const createCall = harness.calls.find((c) => c.argv.includes("create") && c.argv.includes("container"));
  assert.ok(createCall);
  for (const expectedToken of [
    "--network",
    "none",
    "--userns",
    "keep-id:uid=1000,gid=1000",
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--cpus",
    "1",
    "--memory",
    "536870912b",
    "--memory-swap",
    "536870912b",
    "--pids-limit",
    "128",
    "--shm-size",
    "67108864b",
    "--",
    DEFAULT_SANDBOX_BASE_IMAGE,
  ]) {
    assert.ok(createCall.argv.includes(expectedToken), `Missing expected Podman flag: ${expectedToken}`);
  }
  assert.equal(createCall.argv.includes("--privileged"), false);

  // Start -> Freeze -> verify frozen state & memoryUsageBytes -> reject start while frozen -> Resume -> Stop
  await rt.start("sbx-alpha-0001");
  const runningState = await rt.inspect("sbx-alpha-0001", { includeDiskUsage: true });
  assert.equal(runningState.state, "running");
  assert.equal(runningState.effectiveCgroupLimits?.memoryMaxBytes, 536870912);
  assert.equal(runningState.effectiveCgroupLimits?.pidsMax, 128);
  assert.equal(runningState.diskUsage?.writableLayerBytes, 8192);

  // If pause fails to enter kernel Paused state, freeze() must reject with SANDBOX_FREEZE_FAILED
  harness.setPauseShouldFailInspect(true);
  await assert.rejects(rt.freeze("sbx-alpha-0001"), { code: "SANDBOX_FREEZE_FAILED" });
  harness.setPauseShouldFailInspect(false);

  await rt.freeze("sbx-alpha-0001");
  const frozenState = await rt.inspect("sbx-alpha-0001");
  assert.equal(frozenState.state, "frozen");
  assert.equal(frozenState.paused, true);
  assert.equal(frozenState.memoryUsageBytes, 25165824, "Frozen sandbox must still report resident memory usage");

  await assert.rejects(rt.start("sbx-alpha-0001"), { code: "SANDBOX_INVALID_STATE" });
  await assert.rejects(rt.execute("sbx-alpha-0001", { argv: ["echo", "hi"] }), { code: "SANDBOX_INVALID_STATE" });

  await rt.resume("sbx-alpha-0001");
  assert.equal((await rt.inspect("sbx-alpha-0001")).state, "running");

  await rt.stop("sbx-alpha-0001");
  const stoppedState = await rt.inspect("sbx-alpha-0001");
  assert.equal(stoppedState.state, "stopped");
  assert.equal(stoppedState.memoryUsageBytes, 0);

  // Ownership boundary: inject an external container & a spoofed-name container into Podman
  harness.containers.set("other-app-redis", {
    Id: "ext1",
    Name: "/other-app-redis",
    Config: { Image: "redis:7", Labels: {} },
    HostConfig: { NetworkMode: "bridge" },
    State: { Status: "running", Running: true, Paused: false },
  });
  harness.containers.set("stardust-sbx-sbx-spoofed-9999", {
    Id: "ext2",
    Name: "/stardust-sbx-sbx-spoofed-9999",
    Config: {
      Image: DEFAULT_SANDBOX_BASE_IMAGE,
      Labels: {
        "io.stardust.managed": "true",
        "io.stardust.installation_id": "00000000-0000-4000-8000-000000000000",
        "io.stardust.sandbox_id": "sbx-spoofed-9999",
        "io.stardust.contract_version": SANDBOX_CONTRACT_VERSION,
      },
    },
    HostConfig: { NetworkMode: "none" },
    State: { Status: "running", Running: true, Paused: false },
  });

  const listed = await rt.list();
  assert.deepEqual(listed.map((x) => x.id), ["sbx-alpha-0001"]);
  await assert.rejects(rt.inspect("sbx-spoofed-9999"), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
  await assert.rejects(rt.stop("sbx-spoofed-9999"), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
  await assert.rejects(rt.destroy("sbx-spoofed-9999"), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
  assert.equal(harness.containers.has("other-app-redis"), true);
  assert.equal(harness.containers.has("stardust-sbx-sbx-spoofed-9999"), true);

  // Restart discovery: brand-new PodmanRuntime instance reads same installationId and rediscovers sbx-alpha-0001
  const restartedRt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: isolatedPodmanRoot,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });
  const rediscovered = await restartedRt.list();
  assert.deepEqual(rediscovered.map((x) => x.id), ["sbx-alpha-0001"]);

  // Destroy removes ONLY sbx-alpha-0001 and its two owned volumes, never prune or foreign containers!
  await restartedRt.destroy("sbx-alpha-0001");
  assert.equal(harness.containers.has("stardust-sbx-sbx-alpha-0001"), false);
  assert.equal(harness.volumes.has("stardust-sbx-sbx-alpha-0001-home"), false);
  assert.equal(harness.volumes.has("stardust-sbx-sbx-alpha-0001-output"), false);
  assert.equal(harness.containers.has("other-app-redis"), true);
  assert.equal(
    harness.calls.some((c) => c.argv.includes("prune")),
    false,
    "PodmanRuntime must NEVER invoke podman prune",
  );
});

test("4. Storage temp staging isolation, read-only mount verification, and automatic quarantine + reconfiguration on permission revocation", async (t) => {
  const root = makeTempDir("stardust-sbx-mounts-");
  const isolatedPodmanRoot = makeTempDir("stardust-podman-mounts-");
  t.after(() => {
    safeRm(root);
    safeRm(isolatedPodmanRoot);
  });

  const starcores = [{ id: "qq-bot", name: "QQ 官方机器人", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: root,
    isStarcoreActive: () => true,
    listStarcores: () => starcores,
  });
  await storage.initialize();

  // 4.1 Verify in-flight upload stages temp file in data/upload-staging/ OUTSIDE storage/attachments/!
  let entriesDuringUpload = [];
  let stagingEntriesDuringUpload = [];
  async function* slowUploadChunks() {
    yield Buffer.from("PART_ONE_");
    entriesDuringUpload = readdirSync(join(root, "storage", "attachments"));
    stagingEntriesDuringUpload = readdirSync(join(root, "data", "upload-staging"));
    yield Buffer.from("PART_TWO_FINAL");
  }
  await storage.uploadStream("attachments", "photo.png", slowUploadChunks());
  assert.deepEqual(entriesDuringUpload, [], "In-flight upload temp file MUST NOT appear inside storage/attachments/");
  assert.equal(stagingEntriesDuringUpload.length, 1, "In-flight temp file should be staged in data/upload-staging/");
  assert.deepEqual(readdirSync(join(root, "data", "upload-staging")), []);
  assert.deepEqual(readdirSync(join(root, "storage", "attachments")), ["photo.png"]);

  // 4.2 Grant only attachments (NOT resources) to qq-bot Sandbox
  await storage.updateStarcorePermissions("qq-bot", {
    sandboxDirectories: ["attachments"],
  });

  const harness = createMockLinuxPodmanHarness({ graphRoot: join(isolatedPodmanRoot, "graphroot") });
  const rt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: isolatedPodmanRoot,
    storageService: storage,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });

  const sbx = await rt.create({
    id: "sbx-mount-guard-01",
    starcoreId: "qq-bot",
    allowDegradedForAdminVerify: true,
  });
  assert.deepEqual(sbx.mountStatus.mounts, [{ directory: "attachments", mountPath: "/mnt/attachments", mode: "ro" }]);
  assert.equal(sbx.mountStatus.reconfigurationRequired, false);

  await rt.start("sbx-mount-guard-01", { allowDegradedForAdminVerify: true });

  // 4.3 Revoke attachments grant while sandbox is running -> execute() MUST immediately stop container and throw SANDBOX_MOUNT_RECONFIG_REQUIRED!
  await storage.updateStarcorePermissions("qq-bot", {
    sandboxDirectories: [],
  });
  await assert.rejects(
    rt.execute("sbx-mount-guard-01", { argv: ["ls", "/mnt"], allowDegradedForAdminVerify: true }),
    { code: "SANDBOX_MOUNT_RECONFIG_REQUIRED" },
  );
  const afterQuarantine = await rt.inspect("sbx-mount-guard-01");
  assert.equal(afterQuarantine.state, "stopped", "Container with revoked Storage mount must be stopped immediately");
  assert.equal(afterQuarantine.mountStatus.reconfigurationRequired, true);

  // 4.4 Reconfigure mounts preserves persistent volumes while applying new mount set!
  const reconfigured = await rt.reconfigureMounts("sbx-mount-guard-01", { allowDegradedForAdminVerify: true });
  assert.deepEqual(reconfigured.mountStatus.mounts, []);
  assert.equal(reconfigured.mountStatus.reconfigurationRequired, false);
  assert.equal(harness.volumes.has("stardust-sbx-sbx-mount-guard-01-home"), true);
  assert.equal(harness.volumes.has("stardust-sbx-sbx-mount-guard-01-output"), true);

  // 4.5 Untrusted .stardust-upload-* or symlink inside a granted Storage directory blocks mount verification!
  writeFileSync(join(root, "storage", "attachments", ".stardust-upload-leftover.tmp"), "untrusted");
  await storage.updateStarcorePermissions("qq-bot", { sandboxDirectories: ["attachments"] });
  const badVerify = await storage.verifySandboxMountSources("qq-bot");
  assert.equal(badVerify.ok, false);
  assert.equal(badVerify.errorCode, "SANDBOX_MOUNT_UNSAFE_CONTENT");
  rmSync(join(root, "storage", "attachments", ".stardust-upload-leftover.tmp"));

  try {
    symlinkSync(join(root, "data"), join(root, "storage", "attachments", "sym-escape"), "dir");
    const symVerify = await storage.verifySandboxMountSources("qq-bot");
    assert.equal(symVerify.ok, false);
    assert.equal(symVerify.errorCode, "SANDBOX_MOUNT_UNSAFE_CONTENT");
  } catch (err) {
    if (!(process.platform === "win32" && (err.code === "EPERM" || err.code === "EACCES"))) {
      throw err;
    }
  }
});

test("5. Execute stdin/stdout/truncation, timeout, cancellation & fallback container-stop convergence", async (t) => {
  const root = makeTempDir("stardust-sbx-exec-");
  const isolatedPodmanRoot = makeTempDir("stardust-podman-exec-");
  t.after(() => {
    safeRm(root);
    safeRm(isolatedPodmanRoot);
  });

  const harness = createMockLinuxPodmanHarness({ graphRoot: join(isolatedPodmanRoot, "graphroot") });
  const rt = new PodmanRuntime({
    durableRuntimeRoot: root,
    sandboxRuntimeRoot: isolatedPodmanRoot,
    runner: harness.runner,
    hostInspector: harness.hostInspector,
  });

  await rt.create({ id: "sbx-exec-test-01", allowDegradedForAdminVerify: true });
  await rt.start("sbx-exec-test-01", { allowDegradedForAdminVerify: true });

  // Normal execution with stdin, custom env, non-zero exit code & output truncation
  const res1 = await rt.execute("sbx-exec-test-01", {
    shellCommand: "EXIT_42",
    stdin: "hello-input",
    env: { MY_VAR: "safe_val" },
    maxOutputBytes: 256,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(res1.exitCode, 42);
  assert.match(res1.stdout, /STDIN:hello-input/);
  assert.equal(res1.stderr, "STDERR_NOTE");
  assert.equal(res1.timedOut, false);
  assert.equal(res1.cancelled, false);
  assert.equal(res1.convergenceAction, "none");

  // Timeout triggers __STARDUST_EXEC_ID reaper inside container
  const resTimeout = await rt.execute("sbx-exec-test-01", {
    shellCommand: "SIMULATE_TIMEOUT",
    timeoutMs: 500,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(resTimeout.timedOut, true);
  assert.equal(resTimeout.exitCode, null);
  assert.equal(resTimeout.processConverged, true);
  assert.equal(resTimeout.convergenceAction, "reaped_exec_tree");

  // If in-container reaper fails (e.g. PID limit fork-bomb), fallback stops entire container to guarantee host safety!
  harness.setReaperShouldFail(true);
  const resCancel = await rt.execute("sbx-exec-test-01", {
    shellCommand: "SIMULATE_CANCEL",
    allowDegradedForAdminVerify: true,
  });
  assert.equal(resCancel.cancelled, true);
  assert.equal(resCancel.processConverged, true);
  assert.equal(resCancel.convergenceAction, "container_stopped");
  assert.equal((await rt.inspect("sbx-exec-test-01")).state, "stopped");
});

test("6. HTTP /api/v1/sandbox/runtime read-only status API, zero Agent tool exposure, Containerfile & CLI guardrails", async (t) => {
  const root = makeTempDir("stardust-sbx-api-");

  const logs = new LogService(100, () => {});
  const setup = new SetupService(createConfigStore(root));
  await setup.completeInitialization({ service: { description: "S1 API Test" }, web: { title: "Stardust" } });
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
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    if (lifecycleRef) {
      await lifecycleRef.stop();
    }
    await extensions.shutdown();
    try { conversations.close(); } catch {}
    safeRm(root);
  });

  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(`${origin}/api/v1/control-session`)).json();

  // Anonymous request without control token -> 403
  const unauth = await fetch(`${origin}/api/v1/sandbox/runtime`);
  assert.equal(unauth.status, 403);

  // Valid GET returns s1-runtime-only & agentExposureEnabled: false & unprobed status: unknown
  const getRes = await fetch(`${origin}/api/v1/sandbox/runtime`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(getRes.status, 200);
  const statusBody = await getRes.json();
  assert.equal(statusBody.stage, "s1-runtime-only");
  assert.equal(statusBody.agentExposureEnabled, false);
  assert.equal(statusBody.capabilities.status, "unknown");

  // Cross-origin POST probe -> 403
  const csrfProbe = await fetch(`${origin}/api/v1/sandbox/runtime/probe`, {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "X-Stardust-Control-Token": token,
    },
  });
  assert.equal(csrfProbe.status, 403);

  // Same-origin POST probe -> 200 lightweight probe
  const probeRes = await fetch(`${origin}/api/v1/sandbox/runtime/probe`, {
    method: "POST",
    headers: {
      Origin: origin,
      "X-Stardust-Control-Token": token,
    },
  });
  assert.equal(probeRes.status, 200);
  const probedBody = await probeRes.json();
  assert.notEqual(probedBody.capabilities.probeMode, "unprobed");

  // Verify ZERO Sandbox / Podman tools are exposed to Main Agent or Web capabilities in S1!
  const capsRes = await fetch(`${origin}/api/v1/capabilities`);
  const capsJson = await capsRes.json();
  assert.equal(
    capsJson.capabilities.some((c) => /sandbox|podman/i.test(c.name)),
    false,
    "No Sandbox or Podman tool may be exposed to the model in S1",
  );

  // Verify Containerfile and CLI self-check script guardrails
  const containerfileText = readFileSync(join(process.cwd(), "containers", "sandbox-base", "Containerfile"), "utf8");
  assert.match(containerfileText, /^ARG BASE_IMAGE=docker\.io\/library\/debian:trixie-slim/m);
  assert.match(containerfileText, /USER 1000:1000/);
  assert.match(containerfileText, /ENTRYPOINT \["\/usr\/bin\/tini"/);

  const cliWithoutConfirm = spawnSync(
    process.execPath,
    ["--experimental-sqlite", join(process.cwd(), "scripts", "sandbox", "verify-linux-runtime.mjs")],
    { encoding: "utf8" },
  );
  assert.equal(cliWithoutConfirm.status, 2, "Self-check CLI must refuse execution without --confirm-linux-self-check");
  assert.match(cliWithoutConfirm.stderr, /--confirm-linux-self-check/);
});
