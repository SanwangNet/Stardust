#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { access, chmod, constants as fsConstants, lstat, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
if (process.platform !== "linux" || process.getuid() === 0 || process.argv[2] !== "--confirm-linux-scheduler-check") {
  throw new Error("Usage as an unprivileged Linux Podman user: node --experimental-sqlite <verify-linux-scheduler.mjs> --confirm-linux-scheduler-check");
}

const dist = existsSync(new URL("./podman-runtime.js", import.meta.url))
  ? new URL("./", import.meta.url) : new URL("../../apps/server/dist/", import.meta.url);
const distDir = fileURLToPath(dist);
const workerEntryPath = join(distDir, "sandbox-worker.js");
const packagedSelfCheckPath = existsSync(join(distDir, "sandbox", "scripts", "verify-linux-runtime.mjs"))
  ? join(distDir, "sandbox", "scripts", "verify-linux-runtime.mjs")
  : fileURLToPath(new URL("./verify-linux-runtime.mjs", import.meta.url));
const { PodmanRuntime } = await import(new URL("podman-runtime.js", dist).href);
const { WorkerSandboxRuntimeClient } = await import(new URL("sandbox-worker-client.js", dist).href);
const { SandboxScheduler } = await import(new URL("sandbox-scheduler.js", dist).href);
const { ExtensionManager } = await import(new URL("extension-manager.js", dist).href);
const { ToolRuns } = await import(new URL("tool-runs.js", dist).href);
const { LogService } = await import(new URL("logger.js", dist).href);
const { createSandboxAgentService } = await import(new URL("sandbox-agent-service.js", dist).href);
const { bundledExtensions } = await import(new URL("extensions/index.js", dist).href);

const directory = await mkdtemp(join(tmpdir(), "stardust-s2-2-"));
const db = new DatabaseSync(join(directory, "retention.sqlite"));
const runtime = new PodmanRuntime({ durableRuntimeRoot: directory });
const scheduler = new SandboxScheduler({ db, runtime });
const id = () => "sbx-s22-" + randomUUID().replaceAll("-", "");
const [first, second, third] = [id(), id(), id()];
const owned = [first, second, third];
// The scheduler's idle timer is unref'ed. Keep the standalone check alive
// while it waits for FIFO activation and bound the wait with the same timer.
const deadline = new AbortController();
const signal = deadline.signal;
const timeout = setTimeout(() => deadline.abort(new Error("S2.2/S3.2.1 Linux scheduler & Worker IPC check timed out")), 360_000);

function canonicalizeExistingOrResolved(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isInsideOrSamePath(parentPath, candidatePath) {
  const parentResolved = canonicalizeExistingOrResolved(parentPath);
  const candidateResolved = canonicalizeExistingOrResolved(candidatePath);
  const rel = relative(parentResolved, candidateResolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertStrictlyDisjointPaths(labelA, pathA, labelB, pathB) {
  assert.equal(
    isInsideOrSamePath(pathA, pathB) || isInsideOrSamePath(pathB, pathA),
    false,
    `Expected strictly non-nested paths (${labelA}=${pathA}, ${labelB}=${pathB})`,
  );
}

function sanitizeDiagString(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)\s*[=:]\s*)([^\s,;'"`]+)/gi, "$1[REDACTED]")
    .replace(/\b(?!sha256:)[0-9a-f]{48,128}\b/gi, "[REDACTED_HEX]")
    .slice(0, 360);
}

function sanitizeAgentDiagnostic(value, key = "") {
  if (/(?:path|root|token|secret|password)/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    return sanitizeDiagString(value).replace(/(?:[A-Za-z]:\\|\/)[^\s"'`,]+/g, "[PATH]");
  }
  if (Array.isArray(value)) return value.map(item => sanitizeAgentDiagnostic(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [childKey, sanitizeAgentDiagnostic(childValue, childKey)]),
    );
  }
  return value;
}

function formatSanitizedCapabilitiesDiag(caps) {
  if (!caps || typeof caps !== "object") return "capabilities=<null>";
  return JSON.stringify(
    {
      status: caps.status,
      probeMode: caps.probeMode,
      podmanInstalled: caps.podmanInstalled,
      podmanVersion: caps.podmanVersion,
      rootless: caps.rootless,
      cgroupVersion: caps.cgroupVersion,
      cgroupControllers: caps.cgroupControllers,
      limits: {
        cpu: caps.cpuLimitAvailable,
        memory: caps.memoryLimitAvailable,
        pids: caps.pidsLimitAvailable,
        freeze: caps.freezeResumeAvailable,
      },
      baseImageName: caps.baseImageName,
      baseImagePresent: caps.baseImagePresent,
      workerBridge: caps.workerBridge
        ? {
            configured: caps.workerBridge.configured,
            connected: caps.workerBridge.connected,
            protocolVersion: caps.workerBridge.protocolVersion,
            versionMatched: caps.workerBridge.versionMatched,
            socketActivation: caps.workerBridge.socketActivation,
          }
        : null,
      diskProtection: caps.diskProtection
        ? {
            dedicatedVolumeMounted: caps.diskProtection.dedicatedVolumeMounted,
            graphRootDev: caps.diskProtection.graphRootDev ?? null,
            volumeBackingType: caps.diskProtection.volumeBackingType ?? null,
            volumeProtectionVerified: caps.diskProtection.volumeProtectionVerified ?? null,
            perSandboxHardQuotaAvailable: caps.diskProtection.perSandboxHardQuotaAvailable,
            effectiveProtectionLevel: caps.diskProtection.effectiveProtectionLevel,
            runtimeTotalLimitBytes: caps.diskProtection.runtimeTotalLimitBytes,
            filesystemAvailableBytes: caps.diskProtection.filesystemAvailableBytes,
          }
        : null,
      warnings: Array.isArray(caps.warnings)
        ? caps.warnings.map(w => ({ code: w.code, message: sanitizeDiagString(w.message) }))
        : [],
      failureReasons: Array.isArray(caps.failureReasons)
        ? caps.failureReasons.map(f => ({ code: f.code, message: sanitizeDiagString(f.message) }))
        : [],
    },
    null,
    2,
  );
}

async function inspectLiveBackingTelemetry(stageLabel, runtimePath, corePath) {
  const [rtSt, coreSt] = await Promise.all([lstat(runtimePath), lstat(corePath)]);
  const mountInfoRaw = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  const mounts = [];
  for (const rawLine of mountInfoRaw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sepIdx = line.indexOf(" - ");
    if (sepIdx === -1) continue;
    const left = line.slice(0, sepIdx).trim().split(/\s+/);
    const right = line.slice(sepIdx + 3).trim().split(/\s+/);
    const mp = (left[4] ?? "").replace(/\\040/g, " ");
    if (!mp) continue;
    mounts.push({
      mountPoint: mp,
      fsType: right[0] ?? "unknown",
      source: (right[1] ?? "").replace(/\\040/g, " "),
      options: `${left[5] ?? ""};sb=${right[2] ?? ""}`,
    });
  }
  const findMount = target => {
    const resolvedTarget = canonicalizeExistingOrResolved(target);
    let best = null;
    for (const m of mounts) {
      if (resolvedTarget === m.mountPoint || m.mountPoint === "/" || resolvedTarget.startsWith(`${m.mountPoint}/`)) {
        if (!best || m.mountPoint.length >= best.mountPoint.length) best = m;
      }
    }
    return best;
  };

  const rtMount = findMount(runtimePath);
  let loopBacking = null;
  if (rtMount && /^\/dev\/(loop\d+)$/.test(rtMount.source)) {
    const loopName = /^\/dev\/(loop\d+)$/.exec(rtMount.source)[1];
    const backingPath = (await readFile(`/sys/block/${loopName}/loop/backing_file`, "utf8").catch(() => "")).trim();
    if (backingPath) {
      const bSt = await lstat(backingPath).catch(() => null);
      const bMount = findMount(backingPath);
      const allocatedBytes = bSt && typeof bSt.blocks === "number" ? bSt.blocks * 512 : null;
      loopBacking = {
        loopDevice: rtMount.source,
        sysfsBackingFile: backingPath,
        st_dev: bSt?.dev ?? null,
        st_size: bSt?.size ?? null,
        st_blocks: bSt?.blocks ?? null,
        allocatedBytes,
        shortfallBytes: bSt && allocatedBytes !== null ? Math.max(0, bSt.size - allocatedBytes) : null,
        backingFsType: bMount?.fsType ?? null,
        backingMountOptions: bMount?.options ?? null,
      };
    }
  }

  const telemetry = {
    stage: stageLabel,
    runtimeDev: rtSt.dev,
    coreDev: coreSt.dev,
    dedicatedMount: rtSt.dev !== coreSt.dev,
    runtimeMount: rtMount,
    loopBacking,
  };
  console.log(`[S3.2.1 Live IPC] 磁盘与回环卷物理块核验 (${stageLabel})：${JSON.stringify(telemetry)}`);
  if (loopBacking && loopBacking.st_dev === coreSt.dev && loopBacking.allocatedBytes < loopBacking.st_size) {
    throw new Error(
      `[S3.2.1 Live IPC] 回环数据卷物理块不足 (${stageLabel})：allocatedBytes=${loopBacking.allocatedBytes} < st_size=${loopBacking.st_size}`,
    );
  }
  return telemetry;
}

async function prepareSharedFilesystemTestEnv({
  effectiveRuntimeRoot,
  effectiveRunRoot,
  rtRootDev,
  podmanBinary,
  baseImageName,
}) {
  const runtimeParent = dirname(effectiveRuntimeRoot);
  if (runtimeParent && runtimeParent !== effectiveRuntimeRoot) {
    const parentSt = await lstat(runtimeParent).catch(() => null);
    const parentWritable = await access(runtimeParent, fsConstants.W_OK | fsConstants.X_OK)
      .then(() => true)
      .catch(() => false);
    if (parentSt && parentSt.dev === rtRootDev && parentWritable) {
      let siblingCoreDir = null;
      try {
        siblingCoreDir = await mkdtemp(join(runtimeParent, "s321-sharedfs-core-"));
        const siblingSt = await lstat(siblingCoreDir);
        if (
          siblingSt.dev === rtRootDev &&
          !isInsideOrSamePath(siblingCoreDir, effectiveRuntimeRoot) &&
          !isInsideOrSamePath(effectiveRuntimeRoot, siblingCoreDir) &&
          !isInsideOrSamePath(distDir, siblingCoreDir)
        ) {
          return {
            mode: "sibling_on_runtime_fs",
            coreDir: siblingCoreDir,
            runtimeRoot: effectiveRuntimeRoot,
            runRoot: effectiveRunRoot,
            async cleanup() {
              await rm(siblingCoreDir, { recursive: true, force: true }).catch(() => {});
            },
          };
        }
        await rm(siblingCoreDir, { recursive: true, force: true }).catch(() => {});
      } catch {
        if (siblingCoreDir) {
          await rm(siblingCoreDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  // Standalone mountpoint topology (e.g. `/var/lib/stardust-sandbox` is itself the mount root, so its parent `/var/lib`
  // is on a different filesystem or owned by root): construct a dedicated non-nested `{ core, runtime, runroot }`
  // arena on `directory`'s filesystem and seed ONLY the official base image into `arena/runtime`.
  assert.ok(podmanBinary, "Expected resolved Podman binary for standalone shared-filesystem test arena");
  assert.ok(baseImageName, "Expected base image name for standalone shared-filesystem test arena");
  const arenaDir = await mkdtemp(join(directory, "s321-sharedfs-arena-"));
  const arenaCoreDir = join(arenaDir, "core");
  const arenaRuntimeRoot = join(arenaDir, "runtime");
  const arenaRunRoot = join(arenaDir, "runroot");
  const imageArchivePath = join(arenaDir, "base-image.tar");
  await mkdir(arenaCoreDir, { recursive: true, mode: 0o700 });
  for (const sub of ["home", "xdg-data", "xdg-config", "tmp", "graphroot", "runroot"]) {
    await mkdir(join(arenaRuntimeRoot, sub), { recursive: true, mode: 0o700 });
  }
  await mkdir(arenaRunRoot, { recursive: true, mode: 0o700 });

  const baseEnv = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
  };
  const srcGlobalArgs = [
    "--events-backend=file",
    "--syslog=false",
    "--root",
    join(effectiveRuntimeRoot, "graphroot"),
    ...(effectiveRunRoot ? ["--runroot", effectiveRunRoot] : ["--runroot", join(effectiveRuntimeRoot, "runroot")]),
  ];
  const dstGlobalArgs = [
    "--events-backend=file",
    "--syslog=false",
    "--root",
    join(arenaRuntimeRoot, "graphroot"),
    "--runroot",
    arenaRunRoot,
  ];
  try {
    const saveRes = spawnSync(
      podmanBinary,
      [...srcGlobalArgs, "image", "save", "-o", imageArchivePath, "--", baseImageName],
      {
        env: {
          ...baseEnv,
          HOME: join(effectiveRuntimeRoot, "home"),
          XDG_DATA_HOME: join(effectiveRuntimeRoot, "xdg-data"),
          XDG_CONFIG_HOME: join(effectiveRuntimeRoot, "xdg-config"),
          TMPDIR: join(arenaDir),
        },
        encoding: "utf8",
        timeout: 180_000,
      },
    );
    assert.equal(saveRes.status, 0, `podman image save failed for shared-fs arena: ${saveRes.stderr}`);

    const loadRes = spawnSync(
      podmanBinary,
      [...dstGlobalArgs, "image", "load", "-i", imageArchivePath],
      {
        env: {
          ...baseEnv,
          HOME: join(arenaRuntimeRoot, "home"),
          XDG_DATA_HOME: join(arenaRuntimeRoot, "xdg-data"),
          XDG_CONFIG_HOME: join(arenaRuntimeRoot, "xdg-config"),
          TMPDIR: join(arenaRuntimeRoot, "tmp"),
        },
        encoding: "utf8",
        timeout: 180_000,
      },
    );
    assert.equal(loadRes.status, 0, `podman image load failed for shared-fs arena: ${loadRes.stderr}`);
    await unlink(imageArchivePath).catch(() => {});
  } catch (err) {
    spawnSync(podmanBinary, [...dstGlobalArgs, "unshare", "rm", "-rf", "--", arenaRuntimeRoot, arenaRunRoot], {
      env: { ...baseEnv, HOME: join(arenaRuntimeRoot, "home") },
      timeout: 30_000,
    });
    await rm(arenaDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return {
    mode: "isolated_same_fs_arena",
    coreDir: arenaCoreDir,
    runtimeRoot: arenaRuntimeRoot,
    runRoot: arenaRunRoot,
    async cleanup() {
      spawnSync(podmanBinary, [...dstGlobalArgs, "unshare", "rm", "-rf", "--", arenaRuntimeRoot, arenaRunRoot], {
        env: { ...baseEnv, HOME: join(arenaRuntimeRoot, "home") },
        timeout: 30_000,
      });
      await rm(arenaDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function spawnRealWorkerProcess({
  socketPath,
  tokenFile,
  runtimeRoot,
  runRoot,
  baseImage,
  forbiddenCoreRoot,
  allowedMountParent,
}) {
  const args = [
    "--experimental-sqlite",
    workerEntryPath,
    "--socket",
    socketPath,
    "--token-file",
    tokenFile,
    "--runtime-root",
    runtimeRoot,
    "--forbidden-core-root",
    forbiddenCoreRoot,
    "--allowed-mount-parent",
    allowedMountParent,
  ];
  if (runRoot) args.push("--runroot", runRoot);
  if (baseImage) args.push("--base-image", baseImage);

  const child = spawn(process.execPath, args, {
    env: {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let diagOutput = "";
  const appendDiag = chunk => {
    diagOutput = (diagOutput + chunk.toString("utf8")).slice(-4096);
  };
  child.stdout?.on("data", appendDiag);
  child.stderr?.on("data", appendDiag);

  let exitedCode = null;
  let exitedSignal = null;
  child.once("exit", (code, sig) => {
    exitedCode = code;
    exitedSignal = sig;
  });

  const startDeadline = Date.now() + 15_000;
  while (Date.now() < startDeadline) {
    if (exitedCode !== null || exitedSignal !== null) {
      throw new Error(
        `sandbox-worker.js exited prematurely (code=${exitedCode}, signal=${exitedSignal}): ${diagOutput}`,
      );
    }
    try {
      const st = await lstat(socketPath);
      if (st.isSocket()) break;
    } catch {
      // Wait for socket bind.
    }
    await delay(40, undefined, { signal });
  }
  const finalSt = await lstat(socketPath).catch(() => null);
  assert.ok(finalSt?.isSocket(), `sandbox-worker.js did not bind Unix socket at ${socketPath}: ${diagOutput}`);

  return {
    child,
    async stop({ keepContainers = false } = {}) {
      if (exitedCode !== null || exitedSignal !== null) return;
      // SIGTERM triggers graceful stopManagedContainers; SIGKILL simulates abrupt crash/restart without stopping pre-existing containers.
      child.kill(keepContainers ? "SIGKILL" : "SIGTERM");
      const stopDeadline = Date.now() + 12_000;
      while (exitedCode === null && exitedSignal === null && Date.now() < stopDeadline) {
        await delay(40);
      }
      if (exitedCode === null && exitedSignal === null) {
        child.kill("SIGKILL");
      }
      if (keepContainers) {
        await unlink(socketPath).catch(() => {});
      }
    },
  };
}

async function loadOrGenerateLiveVerificationReport({ runtimeRoot, runRoot, baseImage, forbiddenCoreRoot }) {
  const envReportPath = process.env.STARDUST_SANDBOX_SELFCHECK_REPORT_PATH?.trim();
  if (envReportPath && existsSync(envReportPath)) {
    return JSON.parse(await readFile(envReportPath, "utf8"));
  }
  const standaloneOut = join(directory, "standalone-a-h-report.json");
  const runArgs = [
    "--experimental-sqlite",
    packagedSelfCheckPath,
    "--confirm-linux-self-check",
    "--via-worker",
    "--runtime-root",
    runtimeRoot,
    "--report-out",
    standaloneOut,
  ];
  if (runRoot) runArgs.push("--runroot", runRoot);
  if (baseImage) runArgs.push("--base-image", baseImage);
  const res = spawnSync(process.execPath, runArgs, {
    env: {
      ...process.env,
      TMPDIR: join(runtimeRoot, "tmp"),
      STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
      ...(runRoot ? { STARDUST_SANDBOX_RUNROOT: runRoot } : {}),
      STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT: forbiddenCoreRoot,
      STARDUST_STORAGE_ROOT: forbiddenCoreRoot,
    },
    encoding: "utf8",
    timeout: 10 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  assert.equal(res.status, 0, "Standalone A–H self-check prerequisite failed");
  return JSON.parse(await readFile(standaloneOut, "utf8"));
}

async function starttime(pid) {
  try {
    const raw = await readFile("/proc/" + pid + "/stat", "utf8");
    const value = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
    assert.match(value, /^\d+$/);
    return value;
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ESRCH") return null;
    throw err;
  }
}

async function kernelFrozen(pid) {
  const membership = await readFile("/proc/" + pid + "/cgroup", "utf8");
  const scope = membership.split("\n").find(line => line.startsWith("0::"))?.slice(3);
  assert.ok(scope?.startsWith("/") && !scope.split("/").includes(".."), "readable unified cgroup membership");
  return /^frozen 1$/m.test(await readFile(join("/sys/fs/cgroup", scope, "cgroup.events"), "utf8"));
}

async function waitForState(sandboxId, expected) {
  while (scheduler.getInstance(sandboxId)?.schedulingState !== expected) {
    await delay(100, undefined, { signal });
  }
  return runtime.inspect(sandboxId, { signal });
}

function request(sandboxId, requestId) {
  const pending = scheduler.acquireLease({
    sandboxId, requestId, createIfMissing: {}, signal, allowDegradedForAdminVerify: true,
  });
  void pending.catch(() => {});
  return pending;
}

async function execute(sandboxId, script) {
  const result = await scheduler.execute({
    sandboxId, signal, allowDegradedForAdminVerify: true,
    execution: { argv: ["/bin/bash", "-ec", script], timeoutMs: 30_000 },
  });
  assert.equal(result.execution.exitCode, 0, result.execution.stderr);
}

let testError;
try {
  const initialized = await scheduler.initialize({ signal });
  assert.equal(initialized.runtimeReachable, true, "Rootless Podman must be available");
  scheduler.updatePolicy({ idleFreezeSeconds: 10, freezeHibernateSeconds: 30, memoryPressureReclaimEnabled: false });

  const active = await request(first, "req-s22-first");
  await execute(first, [
    "mkdir -p /home/agent/s22/fixture",
    "cd /home/agent/s22",
    "printf 'note\\n' > /home/agent/s22/note.txt",
    "printf 'artifact\\n' > /output/s22.txt",
    "printf 'rootfs\\n' > /tmp/s22-rootfs.txt",
    "printf '%s\\n' '{\"name\":\"stardust-s22-fixture\",\"version\":\"1.0.0\",\"main\":\"index.js\"}' > fixture/package.json",
    "printf '%s\\n' 'module.exports = 42' > fixture/index.js",
    "npm pack --offline --ignore-scripts ./fixture",
    "npm install --offline --ignore-scripts --no-audit --no-fund ./stardust-s22-fixture-1.0.0.tgz",
    "rm -r fixture stardust-s22-fixture-1.0.0.tgz",
    "node -e 'if (require(\"stardust-s22-fixture\") !== 42) process.exit(1)'",
  ].join("\n"));

  const initial = await runtime.inspect(first, { signal });
  assert.ok(initial.running && !initial.paused && initial.pid);
  const originalStart = await starttime(initial.pid);
  assert.ok(originalStart);

  const b = request(second, "req-s22-second");
  const c = request(third, "req-s22-third");
  await delay(11_000, undefined, { signal });
  const stillActive = await runtime.inspect(first, { signal });
  assert.ok(stillActive.running && !stillActive.paused);
  assert.equal(stillActive.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(scheduler.getRequest("req-s22-second").status, "queued");
  assert.equal(scheduler.getRequest("req-s22-third").status, "queued");
  await active.release();

  const bLease = await b;
  const frozen = await runtime.inspect(first, { signal });
  assert.equal(frozen.state, "frozen");
  assert.ok(frozen.paused && !frozen.running);
  assert.equal(frozen.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(await kernelFrozen(initial.pid), true);
  assert.equal(scheduler.getRequest("req-s22-third").status, "queued");

  const waking = request(first, "req-s22-resume");
  await bLease.release();
  const cLease = await c;
  assert.equal(scheduler.getRequest("req-s22-resume").status, "queued");
  await cLease.release();

  const resumed = await waking;
  const running = await runtime.inspect(first, { signal });
  assert.ok(running.running && !running.paused);
  assert.equal(running.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(await kernelFrozen(initial.pid), false);
  await resumed.release();

  // S2.2.1 live verification: with `maxConcurrentRunning = 1`, let Sandbox B (`second`) hold an active lease
  // and run an in-flight task while Sandbox A (`first`) is `frozen` and reaches `freezeHibernateSeconds`.
  assert.equal(scheduler.getPolicy().maxConcurrentRunning, 1);
  const refrozen = await waitForState(first, "frozen");
  assert.equal(refrozen.state, "frozen");
  assert.ok(refrozen.paused && !refrozen.running);
  assert.equal(refrozen.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);

  const bHoldLease = await request(second, "req-s221-b-hold");
  const bBefore = await runtime.inspect(second, { signal });
  assert.ok(bBefore.running && !bBefore.paused && bBefore.pid);
  const bHoldStart = await starttime(bBefore.pid);
  assert.ok(bHoldStart);
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
  assert.equal(scheduler.getSlotSummary().availableSlots, 0);

  let reclaimWindowActive = false;
  let reclaimStopObserved = false;
  let commandsEnteredADuringReclaim = 0;
  let queuedDuringReclaim = null;

  const origExecute = runtime.execute.bind(runtime);
  const origStop = runtime.stop.bind(runtime);
  runtime.execute = async (targetId, req) => {
    if (targetId === first && (reclaimWindowActive || scheduler.getInstance(first)?.reclaimLaneHeld)) {
      commandsEnteredADuringReclaim++;
    }
    return origExecute(targetId, req);
  };
  runtime.stop = async (targetId, opts) => {
    if (targetId === first) {
      reclaimWindowActive = true;
      reclaimStopObserved = true;
      const midSnap = scheduler.getSchedulingSnapshot();
      assert.equal(midSnap.slots.maxConcurrentRunning, 1);
      assert.equal(midSnap.slots.occupiedSlots, 1, "Sandbox B still holds the sole business slot during A's reclaim");
      assert.equal(midSnap.reclaim.maxConcurrentReclaims, 1);
      assert.equal(midSnap.reclaim.occupiedReclaims, 1);
      assert.equal(midSnap.reclaim.reclaimingSandboxId, first);
      assert.equal(midSnap.reclaim.reclaimReason, "policy_hibernate");
      queuedDuringReclaim = scheduler.execute({
        sandboxId: first,
        requestId: "req-s221-during-reclaim",
        signal,
        allowDegradedForAdminVerify: true,
        execution: { argv: ["/bin/bash", "-ec", "printf 'after-reclaim'"], timeoutMs: 30_000 },
      });
      void queuedDuringReclaim.catch(() => {});
      assert.equal(scheduler.getRequest("req-s221-during-reclaim")?.status, "queued");
    }
    try {
      return await origStop(targetId, opts);
    } finally {
      if (targetId === first) reclaimWindowActive = false;
    }
  };

  let bTaskSettled = false;
  const bInFlightTask = scheduler.execute({
    sandboxId: second,
    requestId: "req-s221-b-inflight",
    signal,
    allowDegradedForAdminVerify: true,
    execution: {
      argv: [
        "/bin/bash",
        "-ec",
        "rm -f /tmp/s221-release-b; for _ in $(seq 1 450); do [ -f /tmp/s221-release-b ] && break; sleep 0.2; done; test -f /tmp/s221-release-b; rm -f /tmp/s221-release-b; printf 'b-task-ok'",
      ],
      timeoutMs: 120_000,
    },
  }).finally(() => {
    bTaskSettled = true;
  });
  void bInFlightTask.catch(() => {});

  // Sandbox A MUST physically stop via the independent Reclaim Lane BEFORE Sandbox B releases its lease!
  const stopped = await waitForState(first, "hibernated");
  assert.equal(reclaimStopObserved, true);
  assert.equal(bHoldLease.isReleased(), false);
  assert.equal(bHoldLease.signal.aborted, false);
  assert.equal(bTaskSettled, false, "Sandbox B in-flight task must still be running uninterrupted when A finishes stopping");

  const bDuring = await runtime.inspect(second, { signal });
  assert.ok(bDuring.running && !bDuring.paused);
  assert.equal(bDuring.pid, bBefore.pid);
  assert.equal(await starttime(bBefore.pid), bHoldStart);

  // Verify A's original process terminated, active process memory is 0, and zero commands entered A during reclaim
  assert.equal(stopped.state, "stopped");
  assert.ok(!stopped.running && !stopped.paused);
  assert.equal(stopped.pid, null);
  assert.equal(stopped.memoryUsageBytes, 0);
  assert.notEqual(await starttime(initial.pid), originalStart);
  assert.equal(commandsEnteredADuringReclaim, 0);
  assert.ok(queuedDuringReclaim);
  assert.equal(scheduler.getRequest("req-s221-during-reclaim")?.status, "queued");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.occupiedReclaims, 0);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.result, "confirmed");

  // Complete Sandbox B's in-flight task cleanly and release the business slot
  runtime.execute = origExecute;
  runtime.stop = origStop;
  await execute(second, "touch /tmp/s221-release-b");
  const bTaskResult = await bInFlightTask;
  assert.equal(bTaskResult.execution.exitCode, 0, bTaskResult.execution.stderr);
  assert.equal(bTaskResult.execution.stdout, "b-task-ok");
  assert.equal(bTaskResult.execution.cancelled, false);
  assert.equal(bTaskResult.execution.timedOut, false);
  await bHoldLease.release();
  await scheduler.freezeSandbox(second, { signal });

  // Queued request on Sandbox A now acquires the freed business slot and restarts A cleanly
  const queuedExecResult = await queuedDuringReclaim;
  assert.equal(queuedExecResult.execution.exitCode, 0, queuedExecResult.execution.stderr);
  assert.equal(queuedExecResult.execution.stdout, "after-reclaim");

  const restarted = await request(first, "req-s22-restart");
  const after = await runtime.inspect(first, { signal });
  assert.ok(after.running && !after.paused);
  assert.equal(after.containerId, initial.containerId);
  assert.ok(after.pid !== initial.pid || await starttime(after.pid) !== originalStart);
  await execute(first, [
    'test "$(cat /home/agent/s22/note.txt)" = note',
    'test "$(cat /output/s22.txt)" = artifact',
    'test "$(cat /tmp/s22-rootfs.txt)" = rootfs',
    "cd /home/agent/s22",
    "node -e 'if (require(\"stardust-s22-fixture\") !== 42) process.exit(1)'",
  ].join("\n"));
  await restarted.release();
  await scheduler.freezeSandbox(first, { signal });

  // S3.2 / S3.2.1 live Rootless Podman + REAL `sandbox-worker.js` Unix Socket IPC autonomous Agent execution check
  // (ZERO `ciVerifiedRuntime` Proxy, ZERO `allowDegradedForAdminVerify: true` on Agent paths, ZERO capability tampering):
  const s22InstallId = await runtime.ensureInstallationId();
  const s22OldInstances = scheduler.getSchedulingSnapshot().instances
    .filter(item => item.sandboxId.startsWith("sbx-s22-"))
    .map(item => {
      const detail = scheduler.getInstance(item.sandboxId);
      return {
        sandboxId: item.sandboxId,
        lastErrorCode: detail?.lastErrorCode ?? null,
        lastErrorMessage: detail?.lastErrorMessage ?? null,
      };
    });
  console.log(`[S3.2.1] S2.2 installation=${s22InstallId} oldInstances=${JSON.stringify(sanitizeAgentDiagnostic(s22OldInstances))}`);
  scheduler.shutdownSync();

  const effectiveRuntimeRoot = resolve(
    process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim() || "/var/lib/stardust-sandbox",
  );
  const effectiveRunRoot = process.env.STARDUST_SANDBOX_RUNROOT?.trim()
    ? resolve(process.env.STARDUST_SANDBOX_RUNROOT.trim())
    : "";
  const effectiveBaseImage = process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() || undefined;

  const s32CoreDir = join(directory, "s32-core");
  const s32CoreDataDir = join(s32CoreDir, "data");
  const s32CoreStorageDir = join(s32CoreDir, "storage");
  const s32SchedulerDbPath = join(s32CoreDataDir, "retention.sqlite");
  const s32ReportPath = join(s32CoreDataDir, "sandbox-verification-report.json");
  const extDir = join(directory, "s32-extensions");
  const ipcDir = join(directory, "s32-ipc");
  await mkdir(s32CoreDataDir, { recursive: true, mode: 0o700 });
  await mkdir(s32CoreStorageDir, { recursive: true, mode: 0o700 });
  await mkdir(extDir, { recursive: true, mode: 0o700 });
  await mkdir(ipcDir, { recursive: true, mode: 0o750 });

  const [rtRootSt, coreDirSt] = await Promise.all([lstat(effectiveRuntimeRoot), lstat(s32CoreDir)]);
  assert.notEqual(
    rtRootSt.dev,
    coreDirSt.dev,
    `S3.2.1 live Agent IPC verification requires dedicated runtime volume protection (runtimeRoot=${effectiveRuntimeRoot} dev=${rtRootSt.dev} must differ from Core=${s32CoreDir} dev=${coreDirSt.dev})`,
  );
  await inspectLiveBackingTelemetry("before-s321-gates", effectiveRuntimeRoot, s32CoreDir);

  const workerSocketPath = join(ipcDir, "worker.sock");
  const workerTokenPath = join(ipcDir, "ipc.token");
  await writeFile(workerTokenPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });

  const logs = new LogService(200, () => {});
  let activeWorkerProc = null;
  let nestedWorkerProc = null;
  let sharedDiskWorkerProc = null;
  let extManager = null;
  let toolRuns = null;
  let s32Scheduler = null;
  let s32Db = null;
  let workerClientRef = null;
  let currentS32Stage = "init";
  let lastObservedCaps = null;
  const s32CreatedIds = new Set();

  function logS32Stage(stageId, description) {
    currentS32Stage = stageId;
    console.log(`[S3.2.1 Live IPC] ${description}`);
  }

  async function runToolRunsTurn(ownerKey, promptText, modelHandler) {
    let modelAssertionError = null;
    const wrappedModel = {
      async chatWithTools(messages) {
        try {
          return await modelHandler(messages);
        } catch (err) {
          modelAssertionError ??= err;
          throw err;
        }
      },
    };
    toolRuns = new ToolRuns(wrappedModel, extManager, logs);
    const onDeadlineAbort = () => toolRuns?.shutdown();
    signal.addEventListener("abort", onDeadlineAbort, { once: true });
    try {
      const runId = toolRuns.start(
        ownerKey,
        promptText,
        undefined,
        {
          searchHistory: () => [],
          activity: () => {},
          maxToolCalls: 14,
        },
        { starcoreId: "web-chat", channelId: "web", conversationId: ownerKey },
      );
      while (["working", "executing"].includes(toolRuns.get(ownerKey, runId).status)) {
        await delay(50, undefined, { signal });
      }
      const finalRun = toolRuns.get(ownerKey, runId);
      if (modelAssertionError) throw modelAssertionError;
      assert.equal(finalRun.status, "done", finalRun.error);
      return finalRun;
    } finally {
      signal.removeEventListener("abort", onDeadlineAbort);
      toolRuns?.shutdown();
      toolRuns = null;
    }
  }

  try {
    activeWorkerProc = await spawnRealWorkerProcess({
      socketPath: workerSocketPath,
      tokenFile: workerTokenPath,
      runtimeRoot: effectiveRuntimeRoot,
      runRoot: effectiveRunRoot,
      baseImage: effectiveBaseImage,
      forbiddenCoreRoot: s32CoreDir,
      allowedMountParent: s32CoreStorageDir,
    });

    const workerClient = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: s32CoreDir,
      socketPath: workerSocketPath,
      tokenFilePath: workerTokenPath,
      ...(effectiveBaseImage ? { baseImage: effectiveBaseImage } : {}),
      skipDisplacedInstallationSweep: true,
      logs,
    });
    workerClientRef = workerClient;
    const s32InstallId = await workerClient.ensureInstallationId();
    assert.notEqual(s22InstallId, s32InstallId, "S2.2 and S3.2.1 must use distinct installation identities");
    console.log(`[S3.2.1] isolated installation identities: S2.2=${s22InstallId} S3.2.1=${s32InstallId}`);

    // S2.2 and S3.2.1 deliberately use different installation roots. Their
    // scheduler state must never be shared, even though S2.2 keeps its own
    // containers alive until the outer cleanup below.
    s32Db = new DatabaseSync(s32SchedulerDbPath);
    s32Scheduler = new SandboxScheduler({ db: s32Db, runtime: workerClient, logs });
    await s32Scheduler.initialize({ signal });
    s32Scheduler.updatePolicy({
      idleFreezeSeconds: 180,
      freezeHibernateSeconds: 600,
      memoryPressureReclaimEnabled: false,
    });

    extManager = new ExtensionManager(extDir, { chat: async () => "ok" }, bundledExtensions, logs);
    await extManager.install("sandbox");
    await extManager.enable("sandbox");

    const agentSvc = createSandboxAgentService({
      sandboxRuntime: workerClient,
      hasActiveSandboxRuntime: true,
      useWorkerBridge: true,
      getExistingScheduler: () => s32Scheduler,
      ensureScheduler: async () => s32Scheduler,
      isSandboxStarcoreActive: () =>
        extManager.list().some(item => item.id === "sandbox" && item.installed && item.enabled && item.loaded),
    });
    extManager.setSandboxServiceBackend(agentSvc);

    const webCallerMeta = {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "s321-live" },
    };

    // (a) Negative Gate 1: Missing verification report fails closed across both Agent Service and Worker IPC
    logS32Stage("gate1-missing-report", "1/7 验证缺失实机报告闭锁拒绝（Negative Gate 1）…");
    lastObservedCaps = workerClient.getCachedCapabilities();
    assert.equal(
      lastObservedCaps.status,
      "degraded",
      `Expected degraded status when verification report is absent:\n${formatSanitizedCapabilitiesDiag(lastObservedCaps)}`,
    );
    const missingReportCreate = await extManager.executeTool(
      "sandbox_create",
      { displayName: "missing-report-blocked" },
      signal,
      webCallerMeta,
    );
    assert.equal(missingReportCreate.status, "failed");
    assert.equal(missingReportCreate.code, "RUNTIME_CAPABILITY_DEGRADED");
    await assert.rejects(
      workerClient.create({ id: "sbx-s321-norep", signal }),
      { code: "SANDBOX_CAPABILITY_DEGRADED" },
    );

    // (b) Negative Gate 2: Corrupted report, 0644 insecure permissions, and environment identity mismatch fail closed
    logS32Stage("gate2-invalid-and-stale-report", "2/7 验证损坏报告、0644 权限与环境身份漂移闭锁拒绝（Negative Gate 2）…");
    await writeFile(s32ReportPath, "{ invalid-json", { mode: 0o600 });
    const corruptCreate = await extManager.executeTool(
      "sandbox_create",
      { displayName: "corrupt-report-blocked" },
      signal,
      webCallerMeta,
    );
    assert.equal(corruptCreate.status, "failed");
    assert.equal(corruptCreate.code, "RUNTIME_CAPABILITY_DEGRADED");
    await assert.rejects(
      workerClient.create({ id: "sbx-s321-badjson", signal }),
      { code: "SANDBOX_CAPABILITY_DEGRADED" },
    );

    const rawLiveReport = await loadOrGenerateLiveVerificationReport({
      runtimeRoot: effectiveRuntimeRoot,
      runRoot: effectiveRunRoot,
      baseImage: effectiveBaseImage,
      forbiddenCoreRoot: s32CoreDir,
    });
    assert.equal(rawLiveReport.overallPassed, true, "A–H live verification report must have overallPassed=true");
    assert.equal(rawLiveReport.scenarios?.length, 8, "A–H live verification report must contain all 8 scenarios");

    const initialWorkerCaps = workerClient.getCachedCapabilities();
    lastObservedCaps = initialWorkerCaps;
    assert.equal(
      initialWorkerCaps.workerBridge.connected,
      true,
      `Primary Worker IPC bridge must be connected:\n${formatSanitizedCapabilitiesDiag(initialWorkerCaps)}`,
    );
    assert.equal(
      initialWorkerCaps.podmanInstalled,
      true,
      `Podman must be detected by Worker:\n${formatSanitizedCapabilitiesDiag(initialWorkerCaps)}`,
    );
    assert.equal(
      initialWorkerCaps.baseImagePresent,
      true,
      `Official base image must be present in Worker Podman store:\n${formatSanitizedCapabilitiesDiag(initialWorkerCaps)}`,
    );

    const buildEnrichedReport = (overrides = {}) => ({
      ...rawLiveReport,
      baseImage: initialWorkerCaps.baseImageName,
      baseImageId: initialWorkerCaps.baseImageId ?? rawLiveReport.baseImageId ?? null,
      podmanVersion: initialWorkerCaps.podmanVersion ?? rawLiveReport.podmanVersion,
      capabilities: {
        ...rawLiveReport.capabilities,
        ...(overrides.capabilities ?? {}),
        diskProtection: {
          ...(rawLiveReport.capabilities?.diskProtection ?? {}),
          dedicatedVolumeMounted: initialWorkerCaps.diskProtection.dedicatedVolumeMounted,
          ...(overrides.capabilities?.diskProtection ?? {}),
        },
      },
      environmentIdentity: {
        installationId: s32InstallId,
        baseImageId: initialWorkerCaps.baseImageId ?? rawLiveReport.baseImageId ?? null,
        podmanVersion: initialWorkerCaps.podmanVersion ?? rawLiveReport.podmanVersion ?? null,
        runtimeUid: process.getuid(),
        subuidRange: null,
        subgidRange: null,
        storageDriver: initialWorkerCaps.storageDriver ?? null,
        cgroupVersion: initialWorkerCaps.cgroupVersion ?? "v2",
        storageMode: "loopback_image",
        graphRootDev: initialWorkerCaps.diskProtection.graphRootDev ?? rtRootSt.dev,
        ...(overrides.environmentIdentity ?? {}),
      },
      ...Object.fromEntries(
        Object.entries(overrides).filter(([k]) => k !== "environmentIdentity" && k !== "capabilities"),
      ),
    });

    // Insecure 0644 file mode on Linux must be rejected as untrusted provenance
    await writeFile(s32ReportPath, `${JSON.stringify(buildEnrichedReport(), null, 2)}\n`, { mode: 0o644 });
    await chmod(s32ReportPath, 0o644);
    const mode644Create = await extManager.executeTool(
      "sandbox_create",
      { displayName: "mode644-blocked" },
      signal,
      webCallerMeta,
    );
    assert.equal(mode644Create.status, "failed");
    assert.equal(mode644Create.code, "RUNTIME_CAPABILITY_DEGRADED");

    // Mismatched installationId (environment identity drift) must be rejected as stale
    await unlink(s32ReportPath);
    await writeFile(
      s32ReportPath,
      `${JSON.stringify(
        buildEnrichedReport({
          environmentIdentity: { installationId: "00000000-0000-4000-8000-000000000000" },
        }),
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const staleIdCreate = await extManager.executeTool(
      "sandbox_create",
      { displayName: "stale-install-id-blocked" },
      signal,
      webCallerMeta,
    );
    assert.equal(staleIdCreate.status, "failed");
    assert.equal(staleIdCreate.code, "RUNTIME_CAPABILITY_DEGRADED");
    lastObservedCaps = workerClient.getCachedCapabilities();
    assert.ok(
      lastObservedCaps.warnings.some(w => w.code === "VERIFICATION_REPORT_STALE"),
      `Expected VERIFICATION_REPORT_STALE warning on installationId mismatch:\n${formatSanitizedCapabilitiesDiag(lastObservedCaps)}`,
    );

    // (c1) Negative Gate 3a: Nested Core & Runtime root overlap MUST fail closed as `unavailable`
    //      with `INVALID_SANDBOX_RUNTIME_ROOT` (isolated inside `directory` on /tmp, never touching `effectiveRuntimeRoot`).
    logS32Stage(
      "gate3a-nested-root-overlap",
      "3/7 验证 Core 与 Runtime 目录嵌套重叠保护（Negative Gate 3a: INVALID_SANDBOX_RUNTIME_ROOT）…",
    );
    const nestedOuterCoreDir = await mkdtemp(join(directory, "s321-nested-core-"));
    try {
      const nestedInnerRuntimeDir = join(nestedOuterCoreDir, "nested-runtime");
      await mkdir(join(nestedOuterCoreDir, "data"), { recursive: true, mode: 0o700 });
      await mkdir(join(nestedOuterCoreDir, "storage"), { recursive: true, mode: 0o700 });
      await mkdir(nestedInnerRuntimeDir, { recursive: true, mode: 0o700 });
      assert.equal(isInsideOrSamePath(nestedOuterCoreDir, nestedInnerRuntimeDir), true);

      const nestedIpcSocket = join(ipcDir, "worker-nested.sock");
      nestedWorkerProc = await spawnRealWorkerProcess({
        socketPath: nestedIpcSocket,
        tokenFile: workerTokenPath,
        runtimeRoot: nestedInnerRuntimeDir,
        runRoot: effectiveRunRoot,
        baseImage: effectiveBaseImage,
        forbiddenCoreRoot: nestedOuterCoreDir,
        allowedMountParent: join(nestedOuterCoreDir, "storage"),
      });
      const nestedClient = new WorkerSandboxRuntimeClient({
        durableRuntimeRoot: nestedOuterCoreDir,
        socketPath: nestedIpcSocket,
        tokenFilePath: workerTokenPath,
        ...(effectiveBaseImage ? { baseImage: effectiveBaseImage } : {}),
        skipDisplacedInstallationSweep: true,
        logs,
      });
      const nestedCaps = await nestedClient.probe({ signal });
      lastObservedCaps = nestedCaps;
      assert.equal(nestedCaps.workerBridge.connected, true);
      assert.equal(
        nestedCaps.status,
        "unavailable",
        `Nested Core/Runtime root must report status=unavailable:\n${formatSanitizedCapabilitiesDiag(nestedCaps)}`,
      );
      assert.ok(
        nestedCaps.failureReasons.some(f => f.code === "INVALID_SANDBOX_RUNTIME_ROOT"),
        `Nested Core/Runtime root must emit INVALID_SANDBOX_RUNTIME_ROOT:\n${formatSanitizedCapabilitiesDiag(nestedCaps)}`,
      );
      await assert.rejects(
        nestedClient.create({ id: "sbx-s321-nested", signal }),
        { code: "SANDBOX_RUNTIME_UNAVAILABLE" },
      );
    } finally {
      await nestedWorkerProc?.stop({ keepContainers: true }).catch(() => {});
      nestedWorkerProc = null;
      await rm(nestedOuterCoreDir, { recursive: true, force: true }).catch(() => {});
    }

    // (c2) Negative Gate 3b: Non-nested Core & Runtime on the SAME filesystem (`st_dev` identical)
    //      with Podman + official base image healthy MUST report `shared_filesystem` / `effectiveProtectionLevel === "none"`
    //      and `status === "degraded"`, rejecting normal create with `SANDBOX_CAPABILITY_DEGRADED` even when a valid 0600 report exists!
    logS32Stage(
      "gate3b-shared-filesystem-degraded",
      "4/7 验证同文件系统非嵌套目录无独立磁盘保护闭锁拒绝（Negative Gate 3b: shared_filesystem -> degraded）…",
    );
    const sharedFsEnv = await prepareSharedFilesystemTestEnv({
      effectiveRuntimeRoot,
      effectiveRunRoot,
      rtRootDev: rtRootSt.dev,
      podmanBinary: initialWorkerCaps.podmanBinary,
      baseImageName: initialWorkerCaps.baseImageName,
    });
    try {
      const sharedFsCoreDir = sharedFsEnv.coreDir;
      const sharedTestRuntimeRoot = sharedFsEnv.runtimeRoot;
      const sharedTestRunRoot = sharedFsEnv.runRoot;
      assertStrictlyDisjointPaths("sharedFsCoreDir", sharedFsCoreDir, "sharedTestRuntimeRoot", sharedTestRuntimeRoot);
      assertStrictlyDisjointPaths("sharedFsCoreDir", sharedFsCoreDir, "distDir", distDir);

      await mkdir(join(sharedFsCoreDir, "data"), { recursive: true, mode: 0o700 });
      await mkdir(join(sharedFsCoreDir, "storage"), { recursive: true, mode: 0o700 });

      const [sharedCoreSt, sharedRtSt] = await Promise.all([lstat(sharedFsCoreDir), lstat(sharedTestRuntimeRoot)]);
      assert.equal(
        sharedCoreSt.dev,
        sharedRtSt.dev,
        `Shared-FS test precondition failed: Core (${sharedFsCoreDir} dev=${sharedCoreSt.dev}) and Runtime (${sharedTestRuntimeRoot} dev=${sharedRtSt.dev}) must reside on the same filesystem`,
      );

      const sharedIpcSocket = join(ipcDir, "worker-sharedfs.sock");
      sharedDiskWorkerProc = await spawnRealWorkerProcess({
        socketPath: sharedIpcSocket,
        tokenFile: workerTokenPath,
        runtimeRoot: sharedTestRuntimeRoot,
        runRoot: sharedTestRunRoot,
        baseImage: effectiveBaseImage,
        forbiddenCoreRoot: sharedFsCoreDir,
        allowedMountParent: join(sharedFsCoreDir, "storage"),
      });
      const sharedClient = new WorkerSandboxRuntimeClient({
        durableRuntimeRoot: sharedFsCoreDir,
        socketPath: sharedIpcSocket,
        tokenFilePath: workerTokenPath,
        ...(effectiveBaseImage ? { baseImage: effectiveBaseImage } : {}),
        skipDisplacedInstallationSweep: true,
        logs,
      });
      const sharedInstallId = await sharedClient.ensureInstallationId();
      const sharedReport = buildEnrichedReport({
        environmentIdentity: {
          installationId: sharedInstallId,
          storageMode: "system_disk",
          graphRootDev: sharedRtSt.dev,
        },
        capabilities: {
          diskProtection: {
            dedicatedVolumeMounted: false,
            volumeBackingType: "shared_filesystem",
            volumeProtectionVerified: false,
            effectiveProtectionLevel: "none",
          },
        },
      });
      await writeFile(
        join(sharedFsCoreDir, "data", "sandbox-verification-report.json"),
        `${JSON.stringify(sharedReport, null, 2)}\n`,
        { mode: 0o600 },
      );

      const sharedCaps = await sharedClient.probe({ signal });
      lastObservedCaps = sharedCaps;
      const sharedDiag = formatSanitizedCapabilitiesDiag(sharedCaps);

      assert.equal(sharedCaps.workerBridge.connected, true, `Worker IPC must be connected:\n${sharedDiag}`);
      assert.equal(sharedCaps.podmanInstalled, true, `Podman must be installed:\n${sharedDiag}`);
      assert.equal(sharedCaps.baseImagePresent, true, `Base image must be present:\n${sharedDiag}`);
      assert.deepEqual(
        sharedCaps.failureReasons,
        [],
        `Shared-FS check must have zero fatal failureReasons (mode=${sharedFsEnv.mode}):\n${sharedDiag}`,
      );
      assert.ok(sharedCaps.graphRoot, `Expected resolved Podman graphRoot:\n${sharedDiag}`);
      assertStrictlyDisjointPaths("sharedFsCoreDir", sharedFsCoreDir, "sharedCaps.graphRoot", sharedCaps.graphRoot);

      const [actualGraphSt, actualGraphParentSt] = await Promise.all([
        lstat(sharedCaps.graphRoot),
        lstat(dirname(sharedCaps.graphRoot)),
      ]);
      assert.equal(
        sharedCoreSt.dev,
        actualGraphSt.dev,
        `Core st_dev (${sharedCoreSt.dev}) must equal actual Podman graphroot st_dev (${actualGraphSt.dev}):\n${sharedDiag}`,
      );
      assert.equal(
        sharedCoreSt.dev,
        actualGraphParentSt.dev,
        `Core st_dev (${sharedCoreSt.dev}) must equal graphroot parent st_dev (${actualGraphParentSt.dev}):\n${sharedDiag}`,
      );

      assert.equal(sharedCaps.diskProtection.dedicatedVolumeMounted, false, `Expected dedicatedVolumeMounted=false:\n${sharedDiag}`);
      assert.equal(
        sharedCaps.diskProtection.volumeBackingType,
        "shared_filesystem",
        `Expected volumeBackingType=shared_filesystem:\n${sharedDiag}`,
      );
      assert.equal(
        sharedCaps.diskProtection.effectiveProtectionLevel,
        "none",
        `Expected effectiveProtectionLevel=none:\n${sharedDiag}`,
      );
      assert.equal(
        sharedCaps.status,
        "degraded",
        `Shared-FS runtime with valid report must be strictly status=degraded:\n${sharedDiag}`,
      );
      await assert.rejects(
        sharedClient.create({ id: "sbx-s321-sharedfs", signal }),
        { code: "SANDBOX_CAPABILITY_DEGRADED" },
      );
    } finally {
      await sharedDiskWorkerProc?.stop({ keepContainers: true }).catch(() => {});
      sharedDiskWorkerProc = null;
      await sharedFsEnv.cleanup();
    }

    // (d) Positive Full Production Chain:
    //     Valid 0600 report exists ONLY in Core's `s32CoreDir/data/sandbox-verification-report.json`
    //     (Worker's `worker-state` has ZERO report file, reproducing production privilege separation!).
    logS32Stage(
      "positive-worker-ipc-chain",
      "5/7 验证有效 0600 报告下真实 Worker IPC 全链路创建、文件写入与 Python 3 实际执行…",
    );
    await inspectLiveBackingTelemetry("5-before-s321-positive-ipc", effectiveRuntimeRoot, s32CoreDir);
    assert.equal(
      existsSync(join(effectiveRuntimeRoot, "worker-state", "sandbox-verification-report.json")),
      false,
      "Worker state directory must not contain Core's verification report file",
    );
    await unlink(s32ReportPath);
    await writeFile(s32ReportPath, `${JSON.stringify(buildEnrichedReport(), null, 2)}\n`, { mode: 0o600 });

    const admittedCaps = await workerClient.probe({ signal });
    lastObservedCaps = admittedCaps;
    const admittedDiag = formatSanitizedCapabilitiesDiag(admittedCaps);
    assert.equal(admittedCaps.status, "available", `Expected status=available after valid 0600 report:\n${admittedDiag}`);
    assert.equal(admittedCaps.probeMode, "verified", `Expected probeMode=verified:\n${admittedDiag}`);
    assert.equal(admittedCaps.workerBridge.connected, true, `Expected workerBridge.connected=true:\n${admittedDiag}`);
    assert.notEqual(
      admittedCaps.diskProtection.effectiveProtectionLevel,
      "none",
      `Expected dedicated volume disk protection:\n${admittedDiag}`,
    );

    // Worker capability recovery is independent from Scheduler reconciliation.
    // Confirm physical/runtime state before Agent admission after the negative gates.
    const positiveReconcile = await s32Scheduler.reconcile({ signal });
    const positiveScheduling = s32Scheduler.getSchedulingSnapshot();
    const abnormalInstances = positiveScheduling.instances
      .filter(item => item.schedulingState === "degraded_unknown" || item.physicalState === "unknown")
      .map(item => ({
        sandboxId: item.sandboxId,
        lastErrorCode: s32Scheduler.getInstance(item.sandboxId)?.lastErrorCode ?? null,
        lastErrorMessage: s32Scheduler.getInstance(item.sandboxId)?.lastErrorMessage ?? null,
      }));
    assert.equal(positiveReconcile.runtimeReachable, true, JSON.stringify({
      reconcile: positiveReconcile,
      abnormalInstances,
    }));
    assert.equal(positiveScheduling.retention?.reconcileFailures ?? 0, 0, JSON.stringify({
      reconcile: positiveReconcile,
      abnormalInstances,
    }));

    let createdS32Id = null;
    let step1 = 0;
    const turn1 = await runToolRunsTurn(
      "web:s321-turn1",
      "Create sandbox, write Python script, and run it",
      async messages => {
        step1++;
        const last = messages.at(-1);
        if (step1 === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c0", name: "sandbox_status", arguments: "{}" }],
          };
        }
        if (step1 === 2) {
          const statusPayload = JSON.parse(last.content);
          const schedulerHealth = s32Scheduler.getRuntimeHealthSnapshot();
          const scheduling = s32Scheduler.getSchedulingSnapshot();
          const agentStatusDiag = JSON.stringify(sanitizeAgentDiagnostic({
            sandboxStatus: statusPayload,
            reasonCode: statusPayload?.data?.reasonCode ?? statusPayload?.code ?? null,
            commandExecReasonCode: statusPayload?.data?.commandExecReasonCode ?? null,
            schedulerRuntimeHealth: schedulerHealth,
            schedulingSnapshot: scheduling,
            reconcileFailures: scheduling.retention?.reconcileFailures ?? null,
            reclaimLock: scheduling.reclaim?.lock ?? null,
            workerCapabilities: workerClient.getCachedCapabilities(),
          }), null, 2);
          assert.equal(statusPayload.status, "completed", agentStatusDiag);
          assert.equal(statusPayload.data.state, "ready", agentStatusDiag);
          assert.equal(statusPayload.data.commandExecAvailable, true, agentStatusDiag);
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "sandbox_list", arguments: "{}" }],
          };
        }
        if (step1 === 3) {
          const listPayload = JSON.parse(last.content);
          assert.equal(listPayload.status, "completed");
          assert.equal(listPayload.data.total, 0);
          return {
            content: "",
            toolCalls: [
              {
                id: "c2",
                name: "sandbox_create",
                arguments: JSON.stringify({
                  displayName: "s321-live-ipc-py",
                  purpose: "Live Worker IPC Python 3 verification",
                }),
              },
            ],
          };
        }
        if (step1 === 4) {
          const createPayload = JSON.parse(last.content);
          assert.equal(createPayload.status, "completed", JSON.stringify(createPayload));
          createdS32Id = createPayload.data.sandboxId;
          s32CreatedIds.add(createdS32Id);
          return {
            content: "",
            toolCalls: [
              {
                id: "c3",
                name: "sandbox_inspect",
                arguments: JSON.stringify({ sandboxId: createdS32Id }),
              },
            ],
          };
        }
        if (step1 === 5) {
          const inspectPayload = JSON.parse(last.content);
          assert.equal(inspectPayload.status, "completed");
          assert.equal(inspectPayload.data.exists, true);
          assert.equal(inspectPayload.data.reusable, true);
          return {
            content: "",
            toolCalls: [
              {
                id: "c4",
                name: "sandbox_execute",
                arguments: JSON.stringify({
                  sandboxId: createdS32Id,
                  command:
                    "cat <<'EOF' > /home/agent/hello_s321.py\nimport sys\nprint('Hello, Stardust S3.2.1 over Worker IPC from Python ' + sys.version.split()[0])\nEOF",
                }),
              },
            ],
          };
        }
        if (step1 === 6) {
          const writePayload = JSON.parse(last.content);
          assert.equal(writePayload.status, "completed");
          assert.equal(writePayload.data.exitCode, 0);
          return {
            content: "",
            toolCalls: [
              {
                id: "c5",
                name: "sandbox_execute",
                arguments: JSON.stringify({
                  sandboxId: createdS32Id,
                  argv: ["python3", "/home/agent/hello_s321.py"],
                }),
              },
            ],
          };
        }
        const execPayload = JSON.parse(last.content);
        assert.equal(execPayload.status, "completed");
        assert.equal(execPayload.data.exitCode, 0);
        assert.match(execPayload.data.stdout, /^Hello, Stardust S3\.2\.1 over Worker IPC from Python 3\./);
        return { content: `Live IPC Python OK: ${createdS32Id}`, toolCalls: [] };
      },
    );
    assert.ok(createdS32Id);
    assert.match(turn1.reply, /^Live IPC Python OK: sbx-/);

    // (e) Idle freeze -> kernel cgroup.events verification -> automatic resume & re-execution -> destroy over Worker IPC
    logS32Stage(
      "positive-freeze-resume-destroy",
      "6/7 验证真实 Worker IPC 空闲自动冻结、内核 cgroup.events 校验、自动恢复再执行与销毁清理…",
    );
    s32Scheduler.updatePolicy({
      idleFreezeSeconds: 10,
      freezeHibernateSeconds: 600,
      memoryPressureReclaimEnabled: false,
    });
    while (s32Scheduler.getInstance(createdS32Id)?.schedulingState !== "frozen") {
      await delay(150, undefined, { signal });
    }
    const frozenViaWorker = await workerClient.inspect(createdS32Id, { signal });
    assert.equal(frozenViaWorker.state, "frozen");
    assert.ok(frozenViaWorker.paused && !frozenViaWorker.running && frozenViaWorker.pid);
    assert.equal(await kernelFrozen(frozenViaWorker.pid), true, "Container cgroup must be kernel-frozen");

    s32Scheduler.updatePolicy({
      idleFreezeSeconds: 180,
      freezeHibernateSeconds: 600,
      memoryPressureReclaimEnabled: false,
    });

    let step2 = 0;
    await runToolRunsTurn("web:s321-turn2", "Resume frozen sandbox, re-run Python, then destroy", async messages => {
      step2++;
      const last = messages.at(-1);
      if (step2 === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "r1",
              name: "sandbox_execute",
              arguments: JSON.stringify({
                sandboxId: createdS32Id,
                argv: ["python3", "/home/agent/hello_s321.py"],
              }),
            },
          ],
        };
      }
      if (step2 === 2) {
        const resumedPayload = JSON.parse(last.content);
        assert.equal(resumedPayload.status, "completed");
        assert.equal(resumedPayload.data.exitCode, 0);
        assert.match(resumedPayload.data.stdout, /^Hello, Stardust S3\.2\.1 over Worker IPC from Python 3\./);
        return {
          content: "",
          toolCalls: [
            {
              id: "r2",
              name: "sandbox_destroy",
              arguments: JSON.stringify({ sandboxId: createdS32Id }),
            },
          ],
        };
      }
      const destroyPayload = JSON.parse(last.content);
      assert.equal(destroyPayload.status, "completed");
      assert.equal(destroyPayload.data.destroyed, true);
      return { content: "Resumed and destroyed OK", toolCalls: [] };
    });

    await assert.rejects(workerClient.inspect(createdS32Id, { signal }), { code: "SANDBOX_NOT_FOUND" });
    s32CreatedIds.delete(createdS32Id);

    const unownedExec = await extManager.executeTool(
      "sandbox_execute",
      { sandboxId: first, command: "id" },
      signal,
      webCallerMeta,
    );
    assert.equal(unownedExec.status, "failed");
    assert.equal(unownedExec.code, "SANDBOX_OWNERSHIP_MISMATCH");

    const staleExec = await extManager.executeTool(
      "sandbox_execute",
      { sandboxId: createdS32Id, command: "id" },
      signal,
      webCallerMeta,
    );
    assert.equal(staleExec.status, "failed");
    assert.equal(staleExec.code, "SANDBOX_DESTROYED");

    // (f) Worker process respawn (simulating systemd restart / socket-activation idle-exit respawn) WITHOUT manual re-probe,
    //     followed by live report removal fail-closed verification
    logS32Stage(
      "positive-worker-respawn-and-report-revoke",
      "7/7 验证 Worker 进程重启免手工探测恢复与报告删除即时降级闭锁…",
    );
    await activeWorkerProc.stop({ keepContainers: true });
    activeWorkerProc = await spawnRealWorkerProcess({
      socketPath: workerSocketPath,
      tokenFile: workerTokenPath,
      runtimeRoot: effectiveRuntimeRoot,
      runRoot: effectiveRunRoot,
      baseImage: effectiveBaseImage,
      forbiddenCoreRoot: s32CoreDir,
      allowedMountParent: s32CoreStorageDir,
    });

    let respawnSandboxId = null;
    let step3 = 0;
    await runToolRunsTurn("web:s321-turn3", "Verify cold-respawned Worker admits create/exec/destroy", async messages => {
      step3++;
      const last = messages.at(-1);
      if (step3 === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "w1",
              name: "sandbox_create",
              arguments: JSON.stringify({ displayName: "s321-respawned-worker" }),
            },
          ],
        };
      }
      if (step3 === 2) {
        const cPayload = JSON.parse(last.content);
        assert.equal(cPayload.status, "completed", JSON.stringify(cPayload));
        respawnSandboxId = cPayload.data.sandboxId;
        s32CreatedIds.add(respawnSandboxId);
        return {
          content: "",
          toolCalls: [
            {
              id: "w2",
              name: "sandbox_execute",
              arguments: JSON.stringify({
                sandboxId: respawnSandboxId,
                argv: ["python3", "-c", "print('worker-respawn-ok')"],
              }),
            },
          ],
        };
      }
      if (step3 === 3) {
        const ePayload = JSON.parse(last.content);
        assert.equal(ePayload.status, "completed");
        assert.equal(ePayload.data.exitCode, 0);
        assert.equal(ePayload.data.stdout.trim(), "worker-respawn-ok");
        return {
          content: "",
          toolCalls: [
            {
              id: "w3",
              name: "sandbox_destroy",
              arguments: JSON.stringify({ sandboxId: respawnSandboxId }),
            },
          ],
        };
      }
      const dPayload = JSON.parse(last.content);
      assert.equal(dPayload.status, "completed");
      assert.equal(dPayload.data.destroyed, true);
      s32CreatedIds.delete(respawnSandboxId);
      return { content: "Worker respawn verified", toolCalls: [] };
    });

    // Deleting Core's verification report without calling probe() immediately downgrades status & blocks create
    await unlink(s32ReportPath);
    const statusAfterDelete = await extManager.executeTool("sandbox_status", {}, signal, webCallerMeta);
    assert.equal(statusAfterDelete.status, "completed");
    assert.equal(statusAfterDelete.data.state, "unavailable");
    assert.equal(statusAfterDelete.data.reasonCode, "RUNTIME_CAPABILITY_DEGRADED");
    assert.equal(statusAfterDelete.data.commandExecAvailable, false);

    const createAfterDelete = await extManager.executeTool(
      "sandbox_create",
      { displayName: "after-delete-blocked" },
      signal,
      webCallerMeta,
    );
    assert.equal(createAfterDelete.status, "failed");
    assert.equal(createAfterDelete.code, "RUNTIME_CAPABILITY_DEGRADED");
    console.log("[S3.2.1 Live IPC] 全部 7 阶段真实 Worker IPC 正反向实机验收通过。");
  } catch (s32Err) {
    const latestCaps = workerClientRef ? workerClientRef.getCachedCapabilities() : lastObservedCaps;
    console.error(
      `[S3.2.1 Live IPC] 阶段 '${currentS32Stage}' 验收失败，脱敏运行时诊断快照：\n${formatSanitizedCapabilitiesDiag(latestCaps)}`,
    );
    throw s32Err;
  } finally {
    toolRuns?.shutdown();
    if (extManager) {
      await extManager.shutdown().catch(() => {});
    }
    s32Scheduler?.shutdownSync();
    s32Db?.close();
    if (workerClientRef) {
      for (const sbxId of [...s32CreatedIds]) {
        const destroyedViaIpc = await workerClientRef
          .destroy(sbxId)
          .then(() => true)
          .catch(err => err?.code === "SANDBOX_NOT_FOUND");
        if (destroyedViaIpc) {
          s32CreatedIds.delete(sbxId);
        }
      }
    }
    await nestedWorkerProc?.stop({ keepContainers: true }).catch(() => {});
    await sharedDiskWorkerProc?.stop({ keepContainers: true }).catch(() => {});
    await activeWorkerProc?.stop({ keepContainers: true }).catch(() => {});
    if (s32CreatedIds.size > 0) {
      const s32FallbackCleanupRt = new PodmanRuntime({
        durableRuntimeRoot: s32CoreDir,
        sandboxRuntimeRoot: effectiveRuntimeRoot,
        ...(effectiveRunRoot ? { sandboxRunRoot: effectiveRunRoot } : {}),
        ...(effectiveBaseImage ? { baseImage: effectiveBaseImage } : {}),
      });
      for (const sbxId of [...s32CreatedIds]) {
        await s32FallbackCleanupRt.destroy(sbxId).catch(() => {});
      }
    }
  }
} catch (err) {
  testError = err;
} finally {
  clearTimeout(timeout);
  scheduler.shutdownSync();
  db.close();
  const cleanupErrors = [];
  for (const sandboxId of owned) {
    try {
      await runtime.destroy(sandboxId);
    } catch (err) {
      if (err.code !== "SANDBOX_NOT_FOUND") cleanupErrors.push(err);
    }
  }
  if (cleanupErrors.length) {
    throw new AggregateError(
      [...(testError ? [testError] : []), ...cleanupErrors],
      "Scheduler check cleanup failed. Local test state retained at " + directory,
    );
  }
  await rm(directory, { recursive: true, force: true });
}
if (testError) throw testError;
console.log("S2.2 Linux scheduler check passed");

