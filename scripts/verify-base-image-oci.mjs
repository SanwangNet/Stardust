// @ts-check
/**
 * Real Non-Root Rootless Podman OCI Base Image Build & Full A–H Live Runtime Self-Check Verification.
 *
 * Executed in Linux CI (and runnable by Linux admins as an unprivileged user) WITHOUT Mock Podman
 * and WITHOUT continue-on-error. Builds `containers/sandbox-base/Containerfile` via
 * `scripts/sandbox/build-base-image.sh` in an isolated temporary Podman graphroot/runroot and verifies:
 *   1. Full Containerfile OCI build succeeds under unprivileged Rootless Podman and reports real image size.
 *   2. Default image UID/GID is 1000:1000 (`agent:agent`), with post-root `HOME=/home/agent`, `USER=agent`, and clean `PATH`.
 *   3. `--network=none` executes `echo hello` (both one-shot default user and `podman exec` on live container) and blocks external egress.
 *   4. `/usr/bin/tini` (PID 1) and `/usr/local/bin/stardust-sandbox-hold` start and handle clean SIGTERM stop.
 *   5. Python 3, pip, venv, Node.js, npm, and Git are functional inside `/home/agent`.
 *   6. `/home/agent` (0755 1000:1000), `/output` (0755 1000:1000), `/mnt` (0555 0:0 read-only), and `/tmp` (1777) permissions match spec.
 *   7. Forbidden init systems, daemons, heavy compilers, media suites, and nested container runtimes are absent across bin & sbin.
 *   8. Full `scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check --via-worker` live A–H execution
 *      under production environment constraints (`TMPDIR="$runtime_root/tmp"`, `STARDUST_STORAGE_ROOT`, etc.),
 *      verifying all 8 scenarios A–H pass in the output report, zero test containers/volumes/tempdirs leak,
 *      and pre-existing external / running / frozen containers, Worker state, and Core data remain untouched.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  auditCorePackageAccess, makeCrossAccountFixture, removeCrossAccountFixture,
  runAsCiCore, stageCrossAccountFixture, verifyWithCleanup,
} from "./sandbox/ci-cross-account-fixture.mjs";
import { renderCiWorkerUnits, workerServiceName, workerSocketName } from "./sandbox/render-ci-worker-units.mjs";

/**
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxVerificationReport} SandboxVerificationReport
 */

if (process.platform !== "linux") {
  console.error(
    `[Stardust OCI Verify] 当前平台为 ${process.platform}，真实 Rootless Podman OCI 构建与 A–H 自检验收仅支持在 Linux 环境中执行。`,
  );
  process.exit(1);
}

if (typeof process.getuid === "function" && process.getuid() === 0) {
  console.error(
    "[Stardust OCI Verify] 严禁以 root (UID 0) 执行验收；必须使用非特权账户验证真实 Rootless Podman 构建与运行。",
  );
  process.exit(1);
}

// CI supplies the copy extracted from the production archive. With no
// argument, this remains the standalone S1 A–H entry point.
const [firstArg, secondArg, ...extraArgs] = process.argv.slice(2);
const workerProbeOnly = firstArg === "--worker-probe-only";
assert.ok(extraArgs.length === 0 && (!workerProbeOnly || secondArg),
  "Usage: verify-base-image-oci.mjs [scheduler-check.mjs] [worker-unit-check.mjs] | --worker-probe-only worker-unit-check.mjs");
const schedulerCheckArg = workerProbeOnly ? undefined : firstArg;
const workerUnitCheckArg = secondArg;
const schedulerCheckPath = schedulerCheckArg ? realpathSync(schedulerCheckArg) : null;
const workerUnitCheckPath = workerUnitCheckArg ? realpathSync(workerUnitCheckArg) : null;

const repoRoot = process.cwd();
const buildScriptPath = resolve(repoRoot, "scripts", "sandbox", "build-base-image.sh");
const verifyScriptPath = resolve(repoRoot, "scripts", "sandbox", "verify-linux-runtime.mjs");
const containerfilePath = resolve(repoRoot, "containers", "sandbox-base", "Containerfile");
assert.equal(existsSync(buildScriptPath), true, `Missing build script: ${buildScriptPath}`);
assert.equal(existsSync(verifyScriptPath), true, `Missing live self-check script: ${verifyScriptPath}`);
assert.equal(existsSync(containerfilePath), true, `Missing Containerfile: ${containerfilePath}`);

const detectedPodmanBin = ["/usr/bin/podman", "/usr/local/bin/podman"].find((p) => existsSync(p));
assert.ok(detectedPodmanBin, "未找到真实的 /usr/bin/podman 或 /usr/local/bin/podman，禁止使用模拟替代。");
const podmanBin = detectedPodmanBin;

const baseTmp = existsSync("/tmp") ? "/tmp" : tmpdir();
// The deployed Worker must see the same runtime and Podman state with PrivateTmp=yes.
const fixtureParentDir = workerUnitCheckPath
  ? realpathSync(process.env.RUNNER_TEMP || process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid?.())
  : baseTmp;
const dedicatedMountEnv = process.env.STARDUST_CI_DEDICATED_RUNTIME_MOUNT?.trim() || "";
const runtimeParentDir =
  dedicatedMountEnv && existsSync(dedicatedMountEnv) ? realpathSync(dedicatedMountEnv) : baseTmp;
if (workerUnitCheckPath) {
  assert.ok(dedicatedMountEnv && existsSync(dedicatedMountEnv),
    "Production user-unit acceptance requires an existing dedicated runtime volume");
  for (const path of [runtimeParentDir, fixtureParentDir, workerUnitCheckPath, realpathSync(process.execPath)]) {
    assert.ok(!["/tmp", "/var/tmp"].some(dir => path === dir || path.startsWith(dir + "/")),
      "Worker acceptance path is hidden by PrivateTmp=yes: " + path);
  }
}
const runtimeRoot = realpathSync(mkdtempSync(join(runtimeParentDir, "stardust-oci-rt-")));
const simCoreRoot = realpathSync(mkdtempSync(join(fixtureParentDir, "stardust-oci-simcore-")));
const runRoot = realpathSync(mkdtempSync(join(fixtureParentDir, "sd-oci-run-")));
const graphRoot = join(runtimeRoot, "graphroot");
const imageTag = `localhost/stardust-sandbox-base:ci-verify-${process.pid}`;
const containerName = `stardust-oci-verify-${process.pid}`;
const preExternalContainer = `ci-preexisting-external-${process.pid}`;
const preProdRunningContainer = "stardust-sbx-sbx-prod-active01";
const preProdFrozenContainer = "stardust-sbx-sbx-prod-frozen01";

mkdirSync(join(runtimeRoot, "tmp"), { recursive: true, mode: 0o700 });

const podmanGlobalArgs = [
  "--events-backend=file",
  "--syslog=false",
  "--root",
  graphRoot,
  "--runroot",
  runRoot,
];

/** @type {NodeJS.ProcessEnv} */
const podmanEnv = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: join(runtimeRoot, "home"),
  XDG_DATA_HOME: join(runtimeRoot, "xdg-data"),
  XDG_CONFIG_HOME: join(runtimeRoot, "xdg-config"),
  TMPDIR: join(runtimeRoot, "tmp"),
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
  STARDUST_SANDBOX_RUNROOT: runRoot,
  ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
};

/**
 * @param {string[]} args
 * @param {{ allowFailure?: boolean; timeoutMs?: number }} [opts]
 */
function runPodman(args, opts = {}) {
  const res = spawnSync(podmanBin, [...podmanGlobalArgs, ...args], {
    env: podmanEnv,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!opts.allowFailure && res.status !== 0) {
    throw new Error(
      `podman ${args.join(" ")} failed (exit=${res.status}, signal=${res.signal}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

/** @param {number} uid */
function userSystemdEnvironment(uid) {
  return {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/" + uid,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS || "unix:path=/run/user/" + uid + "/bus",
  };
}

/** @param {string[]} args @param {{ allowFailure?: boolean }} [options] */
function runSystemctl(args, options = {}) {
  const uid = process.getuid?.();
  assert.ok(typeof uid === "number" && uid > 0, "Worker unit acceptance requires a non-root Linux user");
  const result = spawnSync("sudo", ["-n", "systemctl", ...args], {
    env: userSystemdEnvironment(uid),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (!options.allowFailure) {
    assert.ifError(result.error);
    assert.equal(
      result.status,
      0,
      "systemctl " + args.join(" ") + " failed: " + (result.stderr || "").slice(0, 800),
    );
  }
  return result;
}

/** @param {string} stage @param {object} details */
function workerUnitDiagnostic(stage, details) {
  const record = JSON.stringify({ stage, ...details });
  console.log("[Stardust OCI Worker unit] " + record);
  if (process.env.RUNNER_TEMP) {
    appendFileSync(join(process.env.RUNNER_TEMP, "stardust-worker-unit-diagnostics.jsonl"), record + "\n");
  }
}

/** @param {import("node:child_process").SpawnSyncReturns<string>} result */
function commandDiagnostic(result) {
  return { status: result.status, signal: result.signal, error: result.error?.message,
    stdout: result.stdout?.trimEnd(), stderr: result.stderr?.trimEnd() };
}

/** @param {string} workerUnitScriptPath @param {string} fixtureRoot */
function preparePackagedWorkerUnits(workerUnitScriptPath, fixtureRoot) {
  const uid = process.getuid?.();
  assert.ok(typeof uid === "number" && uid > 0, "Worker unit acceptance requires a non-root Linux user");
  const gid = process.getgid?.() ?? 0;
  const workerScriptPath = resolve(dirname(workerUnitScriptPath), "..", "..", "sandbox-worker.js");
  assert.ok(existsSync(workerScriptPath), "Missing built Worker entrypoint: " + workerScriptPath);
  const nodeExecutable = process.execPath;
  const packagedDistDir = dirname(workerScriptPath);
  const packageSource = resolve(packagedDistDir, "..", "..", "..");
  const clientPath = "apps/server/dist/sandbox-worker-client.js";
  const originalAccess = auditCorePackageAccess(
    [join(packageSource, clientPath), join(packageSource, "package.json"), nodeExecutable],
    [join(packageSource, "node_modules")],
  );
  workerUnitDiagnostic("cross-account-original-access", originalAccess);
  const coreUid = originalAccess.uid;
  assert.ok(Number.isInteger(coreUid) && coreUid > 0 && coreUid !== uid,
    "IPC client must be a distinct unprivileged account");
  const { packageRoot, dataRoot } = stageCrossAccountFixture(fixtureRoot, packageSource, uid, gid);
  const coreVerifier = join(packageRoot, "apps/server/dist/sandbox/scripts/verify-linux-worker-unit.mjs");
  workerUnitDiagnostic("cross-account-fixture-access", auditCorePackageAccess(
    [join(packageRoot, clientPath), join(packageRoot, "package.json"), coreVerifier],
    [join(packageRoot, "node_modules"), dataRoot],
  ));
  const imported = JSON.parse(runAsCiCore([
    nodeExecutable, "--experimental-sqlite", coreVerifier, "--cross-account-client", dataRoot,
  ]));
  assert.deepEqual(imported, { uid: coreUid, imported: true });
  workerUnitDiagnostic("cross-account-import-preflight", { ...imported, verifier: coreVerifier });

  const ipcDir = join(fixtureRoot, "ipc");
  const socketPath = join(ipcDir, "worker.sock");
  const tokenFilePath = join(ipcDir, "ipc.token");
  const { serviceUnit, socketUnit } = renderCiWorkerUnits({
    nodeExecutable, workerScriptPath, workingDirectory: packageSource,
    socketPath, tokenFilePath, runtimeRoot, runRoot, simCoreRoot, uid, gid,
    ipcGroup: "stardust-ci-ipc", imageTag,
  });
  const verificationDir = mkdtempSync(join(runtimeRoot, "worker-units-"));
  try {
    const service = join(verificationDir, workerServiceName);
    const socket = join(verificationDir, workerSocketName);
    writeFileSync(service, serviceUnit);
    writeFileSync(socket, socketUnit);
    const result = spawnSync("systemd-analyze", ["--recursive-errors=one", "verify", service, socket], {
      env: userSystemdEnvironment(uid), encoding: "utf8", timeout: 30_000,
    });
    workerUnitDiagnostic("syntax-preflight", { serviceUnit, socketUnit, ...commandDiagnostic(result) });
    assert.ifError(result.error);
    assert.equal(result.status, 0, "systemd-analyze rejected the generated Worker units");
    // Some systemd versions log ignored directives without failing verification.
    assert.doesNotMatch(result.stderr ?? "", /stardust-sandbox-worker\.(?:service|socket)/,
      "systemd-analyze reported a diagnostic for a generated Worker unit");
  } finally {
    rmSync(verificationDir, { recursive: true, force: true });
  }
  return { uid, nodeExecutable, packagedDistDir, ipcDir, socketPath, tokenFilePath,
    serviceUnit, socketUnit, coreUid, coreVerifier, dataRoot };
}

/** @param {string} unitName */
function inspectSystemUnit(unitName) {
  const properties = [
    "LoadState", "ActiveState", "SubState", "Result", "Listen", "ConditionResult", "Conditions",
    "FragmentPath", "DropInPaths", "NeedDaemonReload", "Delegate", "DelegateControllers", "ControlGroup", "MainPID", "PrivateTmp",
  ];
  const result = runSystemctl(["show", "--all", "--property=" + properties.join(","), unitName], { allowFailure: true });
  const values = Object.fromEntries((result.stdout ?? "").split("\n").filter(line => line.includes("=")).map(line => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  return { ...commandDiagnostic(result), properties: values };
}

/**
 * @param {string} workerUnitScriptPath
 * @param {string | null} selfCheckReportPath Null runs the pre-build probe.
 * @param {ReturnType<typeof preparePackagedWorkerUnits>} units
 */
function verifyPackagedWorkerThroughSystemUnit(workerUnitScriptPath, selfCheckReportPath, units) {
  const { uid, nodeExecutable, packagedDistDir, ipcDir, socketPath, tokenFilePath, serviceUnit, socketUnit } = units;
  const coreDataRoot = join(simCoreRoot, "worker-unit-core", "data");
  const coreUnit = "stardust-ci-core.service";
  const guardUnit = "stardust-ci-worker-guard.service";
  const serviceUnitPath = join("/usr/local/lib/systemd/system", workerServiceName);
  const socketUnitPath = join("/usr/local/lib/systemd/system", workerSocketName);
  mkdirSync(ipcDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(runtimeRoot, "home"), { recursive: true, mode: 0o700 });
  mkdirSync(join(runtimeRoot, "xdg-data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(runtimeRoot, "xdg-config"), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFilePath, randomBytes(32).toString("hex") + "\n", { mode: 0o640 });
  const guardPath = join("/usr/local/lib/systemd/system", guardUnit);
  const corePath = join("/usr/local/lib/systemd/system", coreUnit);
  const guardContents = [
    "[Unit]", "PartOf=" + coreUnit, "Before=" + coreUnit, "After=user@" + uid + ".service",
    "[Service]", "Type=oneshot", "RemainAfterExit=yes",
    "ExecStart=/usr/bin/systemctl start " + workerSocketName,
    "ExecStop=/usr/bin/systemctl stop " + workerSocketName,
    "ExecStop=/usr/bin/systemctl stop " + workerServiceName, "TimeoutStopSec=60s", "",
  ].join("\n");
  const coreContents = [
    "[Unit]", "Wants=" + guardUnit, "[Service]", "User=stardust-ci-core", "Group=stardust-ci-core",
    "SupplementaryGroups=stardust-ci-ipc", "CapabilityBoundingSet=", "Delegate=no",
    "ExecStart=/usr/bin/sleep infinity", "",
  ].join("\n");
  const entries = [
    { path: serviceUnitPath, contents: serviceUnit }, { path: socketUnitPath, contents: socketUnit },
    { path: guardPath, contents: guardContents }, { path: corePath, contents: coreContents },
  ];
  for (const { path } of entries) {
    const absent = spawnSync("sudo", ["-n", "test", "!", "-e", path], { encoding: "utf8", timeout: 10_000 });
    assert.equal(absent.status, 0, "Refusing to replace an existing unit: " + path);
  }
  const directory = spawnSync("sudo", ["-n", "install", "-d", "-o", "root", "-g", "root", "-m", "0755",
    "/usr/local/lib/systemd/system"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(directory.status, 0, "Could not prepare local systemd unit directory");
  for (const [command, ...args] of [
    ["chgrp", "stardust-ci-ipc", ipcDir, tokenFilePath],
    ["chmod", "2750", ipcDir],
    ["chmod", "0640", tokenFilePath],
  ]) {
    const result = spawnSync("sudo", ["-n", command ?? "", ...args], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, "Could not configure cross-account IPC: " + result.stderr);
  }

  const activationStarted = new Date().toISOString().slice(0, 19).replace("T", " ") + " UTC";
  let unitFilesWritten = false;
  /** @type {Error | null} */
  let acceptanceFailure = null;
  try {
    unitFilesWritten = true;
    for (const entry of entries) {
      const writeResult = spawnSync("sudo", ["tee", entry.path], {
        input: entry.contents,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ifError(writeResult.error);
      assert.equal(writeResult.status, 0, "Could not install deployed unit file " + entry.path);
    }
    runSystemctl(["daemon-reload"]);
    const start = runSystemctl(["start", coreUnit], { allowFailure: true });
    const socket = inspectSystemUnit(workerSocketName);
    const service = inspectSystemUnit(workerServiceName);
    workerUnitDiagnostic("socket-start", { start: commandDiagnostic(start), socket, service });
    assert.ifError(start.error);
    assert.equal(start.status, 0, "systemctl could not enable and start the Worker socket");
    assert.equal(socket.status, 0, "systemctl could not inspect the Worker socket");
    assert.equal(socket.properties.LoadState, "loaded", "Worker socket must be loaded");
    assert.equal(socket.properties.ConditionResult, "yes", "Worker socket condition must pass");
    assert.equal(socket.properties.ActiveState, "active", "Worker socket must be active");
    assert.equal(socket.properties.SubState, "listening", "Worker socket must be listening before the first RPC");
    assert.equal(socket.properties.Listen, socketPath + " (Stream)", "Worker socket must listen at the configured Unix path");

    const probeOnly = selfCheckReportPath === null;
    console.log("[Stardust OCI Verify] Packaged Worker: " + (probeOnly ? "pre-build Podman probe" : "full lifecycle acceptance"));
    const acceptance = spawnSync(nodeExecutable, [
      "--experimental-sqlite", workerUnitScriptPath, ...(probeOnly ? ["--probe-only"] : []),
    ], {
      cwd: packagedDistDir,
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/" + uid,
        DBUS_SESSION_BUS_ADDRESS:
          process.env.DBUS_SESSION_BUS_ADDRESS || "unix:path=/run/user/" + uid + "/bus",
        HOME: join(runtimeRoot, "home"),
        TMPDIR: join(runtimeRoot, "tmp"),
        STARDUST_SANDBOX_SOCKET: socketPath,
        STARDUST_SANDBOX_TOKEN_FILE: tokenFilePath,
        STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
        STARDUST_SANDBOX_RUNROOT: runRoot,
        STARDUST_SANDBOX_BASE_IMAGE: imageTag,
        STARDUST_SANDBOX_TEST_CORE_DATA_ROOT: coreDataRoot,
        STARDUST_SANDBOX_SELFCHECK_REPORT_PATH: selfCheckReportPath ?? "",
        STARDUST_SANDBOX_TEST_STORAGE_MODE: "existing_mount",
        STARDUST_SANDBOX_TEST_SOCKET_ACTIVATION: "1",
        STARDUST_CI_WORKER_PROBE_ORDER: process.env.STARDUST_CI_WORKER_PROBE_ORDER || "host-first",
        STARDUST_CI_PACKAGED_SYSTEM_WORKER: "1",
        STARDUST_CI_CORE_UNIT: coreUnit,
        STARDUST_CI_CROSS_ACCOUNT_ROOT: units.dataRoot,
        STARDUST_CI_CROSS_ACCOUNT_VERIFIER: units.coreVerifier,
        STARDUST_CI_CROSS_ACCOUNT_UID: String(units.coreUid),
      },
      encoding: "utf8",
      timeout: (probeOnly ? 3 : 8) * 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (acceptance.stdout) process.stdout.write(acceptance.stdout);
    if (acceptance.stderr) process.stderr.write(acceptance.stderr);
    const stages = (acceptance.stdout ?? "").split("\n").flatMap(line => {
      const prefix = "[Stardust Worker unit] ";
      if (!line.startsWith(prefix)) return [];
      try { return [JSON.parse(line.slice(prefix.length))]; } catch { return []; }
    });
    workerUnitDiagnostic("worker-check", { probeOnly, exitCode: acceptance.status, signal: acceptance.signal, stages });
    assert.ifError(acceptance.error);
    assert.equal(acceptance.status, 0, probeOnly ? "Packaged Worker system-unit Podman probe failed" : "Packaged Worker system-unit lifecycle acceptance failed");
    assert.match(acceptance.stdout, probeOnly
      ? /Production system-unit Worker Podman probe passed/ : /Production system-unit Worker acceptance passed/);
  } catch (error) {
    acceptanceFailure = error instanceof Error ? error : new Error(String(error));
    const journal = spawnSync("sudo", [
      "-n", "journalctl", "--boot", "--no-pager", "--output=short-precise", "--since", activationStarted, "--lines=100",
      "--unit", workerServiceName, "--unit", workerSocketName, "--unit", guardUnit,
    ], { encoding: "utf8", timeout: 15_000, maxBuffer: 512 * 1024 });
    workerUnitDiagnostic("lifecycle-failed", {
      error: acceptanceFailure.message, socket: inspectSystemUnit(workerSocketName),
      service: inspectSystemUnit(workerServiceName), journal: commandDiagnostic(journal),
    });
  } finally {
    if (unitFilesWritten) {
      const stopResult = runSystemctl(["stop", coreUnit, guardUnit, workerSocketName, workerServiceName], {
        allowFailure: true,
      });
      const cleanupErrors = [];
      if (stopResult.error) cleanupErrors.push("stopping temporary system Worker units: " + stopResult.error.message);
      if (stopResult.status !== 0) {
        cleanupErrors.push("systemctl stop returned " + stopResult.status + ": " + (stopResult.stderr || "").slice(0, 400));
      }
      const removeResult = spawnSync("sudo", ["rm", "-f", ...entries.map(entry => entry.path)], {
        encoding: "utf8",
        timeout: 10_000,
      });
      if (removeResult.error) cleanupErrors.push("removing temporary Worker unit files: " + removeResult.error.message);
      if (removeResult.status !== 0) {
        cleanupErrors.push("sudo rm of temporary Worker unit files returned " + removeResult.status);
      }
      const reloadResult = runSystemctl(["daemon-reload"], { allowFailure: true });
      if (reloadResult.error) cleanupErrors.push("reloading the system manager: " + reloadResult.error.message);
      if (reloadResult.status !== 0) {
        cleanupErrors.push("systemctl daemon-reload returned " + reloadResult.status);
      }
      if (cleanupErrors.length > 0) {
        const cleanupFailure = new Error("Temporary Worker unit cleanup failed: " + cleanupErrors.join("; "));
        if (acceptanceFailure) {
          acceptanceFailure.message += " (cleanup also failed: " + cleanupErrors.join("; ") + ")";
        } else {
          acceptanceFailure = cleanupFailure;
        }
      }
    }
  }
  if (acceptanceFailure) throw acceptanceFailure;
}

/**
 * @typedef {{
 *   name: string;
 *   id: string;
 *   status: string;
 *   running: boolean;
 *   paused: boolean;
 *   pid: number;
 *   startedAt: string;
 *   restartCount: number;
 *   procStarttime: string | null;
 * }} InspectedContainerSnapshot
 */

/**
 * Read kernel `/proc/<pid>/stat` field 20 after `)` (`starttime` in clock ticks since boot).
 *
 * @param {number} pid
 * @returns {string | null}
 */
function readHostPidStarttime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const fields = raw.slice(closeIdx + 1).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/**
 * Capture complete, real Podman container state snapshot (without assuming Docker's Running+Paused=true mapping;
 * Podman's libpod projects `Running` and `Paused` from a mutually exclusive state enum).
 *
 * @param {string} cName
 * @returns {InspectedContainerSnapshot}
 */
function captureContainerSnapshot(cName) {
  const res = runPodman(["container", "inspect", "--format", "json", "--", cName]);
  const arr = /** @type {Array<{
    Id?: string;
    RestartCount?: number;
    State?: {
      Status?: string;
      Running?: boolean;
      Paused?: boolean;
      Pid?: number;
      StartedAt?: string;
    };
  }>} */ (JSON.parse(res.stdout));
  const raw = arr[0];
  assert.ok(raw, `podman container inspect returned empty result for ${cName}`);
  const pid = typeof raw.State?.Pid === "number" ? raw.State.Pid : 0;
  return {
    name: cName,
    id: String(raw.Id ?? ""),
    status: String(raw.State?.Status ?? ""),
    running: Boolean(raw.State?.Running),
    paused: Boolean(raw.State?.Paused),
    pid,
    startedAt: String(raw.State?.StartedAt ?? ""),
    restartCount: typeof raw.RestartCount === "number" ? raw.RestartCount : 0,
    procStarttime: readHostPidStarttime(pid),
  };
}

/**
 * @param {string} dirPath
 * @returns {Set<string>}
 */
function listSelfCheckTempEntries(dirPath) {
  if (!existsSync(dirPath)) return new Set();
  try {
    return new Set(readdirSync(dirPath).filter((name) => name.startsWith("stardust-s1-selfcheck-")));
  } catch {
    return new Set();
  }
}

/**
 * Inspect live `/proc/self/mountinfo`, loop sysfs `backing_file`, and physical block allocation (`st_blocks * 512` vs `st_size`)
 * matching `PodmanRuntime.inspectVolumeBacking()` semantics, and fail fast before expensive OCI builds when required.
 *
 * @param {{ stage: string; runtimePath: string; corePath: string; requireProtected: boolean }} params
 */
function inspectAndAssertDiskProtection(params) {
  const { stage, runtimePath, corePath, requireProtected } = params;
  const rtResolved = realpathSync(runtimePath);
  const coreResolved = realpathSync(corePath);
  const rtSt = lstatSync(rtResolved);
  const coreSt = lstatSync(coreResolved);
  const dedicatedMount = rtSt.dev !== coreSt.dev;

  /** @type {Array<{ mountPoint: string; fsType: string; source: string; options: string }>} */
  const mounts = [];
  const mountInfoRaw = existsSync("/proc/self/mountinfo") ? readFileSync("/proc/self/mountinfo", "utf8") : "";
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

  /** @param {string} target */
  const findMount = (target) => {
    /** @type {{ mountPoint: string; fsType: string; source: string; options: string } | null} */
    let best = null;
    for (const m of mounts) {
      if (target === m.mountPoint || m.mountPoint === "/" || target.startsWith(`${m.mountPoint}/`)) {
        if (!best || m.mountPoint.length >= best.mountPoint.length) {
          best = m;
        }
      }
    }
    return best;
  };

  const rtMount = findMount(rtResolved);
  let classifiedBackingType = dedicatedMount ? "dedicated_block_device" : "shared_filesystem";
  let volumeProtectionVerified = dedicatedMount;
  /** @type {Record<string, unknown> | null} */
  let loopBacking = null;

  if (dedicatedMount && rtMount) {
    const loopMatch = /^\/dev\/(loop\d+)$/.exec(rtMount.source);
    if (loopMatch) {
      const loopName = loopMatch[1];
      const sysfsPath = `/sys/block/${loopName}/loop/backing_file`;
      const backingPath = existsSync(sysfsPath) ? readFileSync(sysfsPath, "utf8").trim() : "";
      if (!backingPath || !existsSync(backingPath)) {
        classifiedBackingType = "unverified_mount";
        volumeProtectionVerified = false;
        loopBacking = { loopDevice: rtMount.source, sysfsBackingFile: backingPath || null, error: "BACKING_FILE_UNREADABLE" };
      } else {
        const bSt = lstatSync(backingPath);
        const bMount = findMount(realpathSync(backingPath));
        const allocatedBytes = typeof bSt.blocks === "number" ? bSt.blocks * 512 : 0;
        const isSparseOnCoreDev = bSt.dev === coreSt.dev && allocatedBytes < bSt.size;
        classifiedBackingType = isSparseOnCoreDev ? "sparse_loopback" : "preallocated_loopback";
        volumeProtectionVerified = !isSparseOnCoreDev;
        loopBacking = {
          loopDevice: rtMount.source,
          sysfsBackingFile: backingPath,
          st_dev: bSt.dev,
          st_size: bSt.size,
          st_blocks: bSt.blocks,
          allocatedBytes,
          shortfallBytes: Math.max(0, bSt.size - allocatedBytes),
          backingFsType: bMount?.fsType ?? null,
          backingMountPoint: bMount?.mountPoint ?? null,
          backingMountOptions: bMount?.options ?? null,
        };
      }
    }
  } else if (dedicatedMount && !rtMount) {
    classifiedBackingType = "unverified_mount";
    volumeProtectionVerified = false;
  }

  const effectiveProtectionLevel =
    dedicatedMount && volumeProtectionVerified ? "dedicated_runtime_volume" : "none";

  const summary = {
    stage,
    runtimePath: rtResolved,
    runtimeDev: rtSt.dev,
    corePath: coreResolved,
    coreDev: coreSt.dev,
    dedicatedMount,
    runtimeMount: rtMount,
    loopBacking,
    classifiedBackingType,
    volumeProtectionVerified,
    effectiveProtectionLevel,
  };
  console.log(`[Stardust OCI Verify] 磁盘保护状态检查 (${stage})：${JSON.stringify(summary)}`);

  if (requireProtected && effectiveProtectionLevel === "none") {
    throw new Error(
      `[Stardust OCI Verify] 前置磁盘保护校验未通过 (${stage})：effectiveProtectionLevel=none (backingType=${classifiedBackingType})，已提前中止以避免耗时容器构建：\n${JSON.stringify(summary, null, 2)}`,
    );
  }
}

let imageBuildStarted = false;
/** @type {string | null} */
let crossAccountFixture = null;
function verifyOci() {
  crossAccountFixture = workerUnitCheckPath ? makeCrossAccountFixture() : null;
  const workerUnits = workerUnitCheckPath && crossAccountFixture
    ? preparePackagedWorkerUnits(workerUnitCheckPath, crossAccountFixture) : null;
  if (workerUnitCheckPath) {
    const uid = process.getuid?.();
    assert.ok(typeof uid === "number" && uid > 0, "Worker preflight requires a non-root Linux user");
    const preflight = spawnSync(process.execPath, [workerUnitCheckPath, "--preflight"], {
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/" + uid,
        DBUS_SESSION_BUS_ADDRESS:
          process.env.DBUS_SESSION_BUS_ADDRESS || "unix:path=/run/user/" + uid + "/bus",
      },
      stdio: "inherit",
      timeout: 120_000,
    });
    assert.ifError(preflight.error);
    assert.equal(preflight.status, 0, "Packaged Worker systemd/cgroup preflight failed");
  }

  // 0. Early fail-fast disk protection check BEFORE expensive OCI base image build & A–H container self-check
  inspectAndAssertDiskProtection({
    stage: "0-before-oci-build",
    runtimePath: runtimeRoot,
    corePath: simCoreRoot,
    requireProtected: Boolean(dedicatedMountEnv || schedulerCheckPath),
  });
  if (workerUnitCheckPath && workerUnits) {
    const workerStateDir = join(runtimeRoot, "worker-state");
    assert.equal(existsSync(workerStateDir), false, "Pre-build probe requires a fresh Worker state directory");
    verifyPackagedWorkerThroughSystemUnit(workerUnitCheckPath, null, workerUnits);
    if (workerProbeOnly) return;
    // Preserve the A–H check's fresh Worker state fixture while keeping Podman's stores.
    rmSync(workerStateDir, { recursive: true, force: true });
  }

  // 1. Confirm real Rootless Podman (not rootful, not mocked)
  console.log(`[Stardust OCI Verify] 1/6 校验非特权 Rootless Podman 环境 (UID=${process.getuid?.()})…`);
  const infoRes = runPodman(["info", "--format", "json"]);
  const infoJson = /** @type {{ host?: { security?: { rootless?: boolean }; ociRuntime?: { name?: string } }; version?: { Version?: string } }} */ (
    JSON.parse(infoRes.stdout)
  );
  assert.equal(infoJson.host?.security?.rootless, true, "Podman must run in genuine rootless mode");
  console.log(
    `[Stardust OCI Verify] Podman ${infoJson.version?.Version ?? "unknown"} · OCI=${infoJson.host?.ociRuntime?.name ?? "unknown"} · rootless=true`,
  );

  // 2. Build real Containerfile via official build-base-image.sh
  console.log(`[Stardust OCI Verify] 2/6 构建真实 OCI 基础镜像 (${imageTag})…`);
  imageBuildStarted = true;
  const buildStart = Date.now();
  const buildRes = spawnSync("bash", [buildScriptPath, "--tag", imageTag], {
    env: podmanEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const buildLogDir = process.env.RUNNER_TEMP;
  if (buildLogDir) {
    const buildLogPath = join(buildLogDir, "stardust-oci-build.log");
    writeFileSync(buildLogPath, "STDOUT:\n" + buildRes.stdout + "\nSTDERR:\n" + buildRes.stderr);
    console.log("[Stardust OCI Verify] Full image build log: " + buildLogPath);
  } else {
    if (buildRes.stdout) process.stdout.write(buildRes.stdout);
    if (buildRes.stderr) process.stderr.write(buildRes.stderr);
  }
  assert.ifError(buildRes.error);
  assert.equal(
    buildRes.status,
    0,
    `Official base image build failed (exit=${buildRes.status}):\n${(buildRes.stderr || buildRes.stdout || "").slice(-8000)}`,
  );
  assert.match(
    buildRes.stdout ?? "",
    /正在初始化镜像用户命名空间映射/,
    "build-base-image.sh must explicitly log keep-id userns mapping warmup progress",
  );
  assert.match(
    buildRes.stdout ?? "",
    /镜像用户命名空间映射初始化完成/,
    "build-base-image.sh must complete keep-id userns mapping warmup",
  );
  const postBuildContainers = /** @type {Array<{ Names?: string[] | string }>} */ (
    JSON.parse(runPodman(["ps", "-a", "--format", "json"]).stdout || "[]")
  );
  assert.equal(
    postBuildContainers.length,
    0,
    `build-base-image.sh warmup must not leave any temporary containers behind: ${JSON.stringify(postBuildContainers)}`,
  );
  const postBuildVolumes = /** @type {Array<{ Name?: string }>} */ (
    JSON.parse(runPodman(["volume", "ls", "--format", "json"]).stdout || "[]")
  );
  assert.equal(
    postBuildVolumes.length,
    0,
    `build-base-image.sh warmup must not create or retain temporary persistent volumes: ${JSON.stringify(postBuildVolumes)}`,
  );
  const buildDurationSec = ((Date.now() - buildStart) / 1000).toFixed(1);

  // 3. Inspect built image metadata & report real image size
  const inspectRes = runPodman(["image", "inspect", "--format", "json", "--", imageTag]);
  const inspectArr = /** @type {Array<{
    Id?: string;
    Size?: number;
    VirtualSize?: number;
    Config?: {
      User?: string;
      WorkingDir?: string;
      Entrypoint?: string[];
      Env?: string[];
    };
  }>} */ (JSON.parse(inspectRes.stdout));
  const img = inspectArr[0];
  assert.ok(img, "podman image inspect returned empty array");
  assert.ok(img.Id, "Built OCI base image must have an image ID");
  const sizeBytes = Number(img.Size ?? img.VirtualSize ?? 0);
  const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(2);
  assert.ok(sizeBytes > 40 * 1024 * 1024, `Unexpectedly tiny image size: ${sizeBytes} bytes`);
  assert.ok(
    sizeBytes < 1024 * 1024 * 1024,
    `Base image exceeded 1 GiB minimal budget: ${sizeBytes} bytes (${sizeMiB} MiB)`,
  );

  assert.equal(img.Config?.User, "1000:1000", "Image default USER must be 1000:1000");
  assert.equal(img.Config?.WorkingDir, "/home/agent", "Image default WORKDIR must be /home/agent");
  assert.deepEqual(
    img.Config?.Entrypoint,
    ["/usr/bin/tini", "--", "/usr/local/bin/stardust-sandbox-hold"],
    "Image ENTRYPOINT must be tini + stardust-sandbox-hold",
  );
  const imgEnv = img.Config?.Env ?? [];
  assert.ok(imgEnv.includes("HOME=/home/agent"), "Image ENV must set HOME=/home/agent");
  assert.ok(imgEnv.includes("USER=agent"), "Image ENV must set USER=agent");
  assert.ok(
    imgEnv.includes("PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin"),
    `Image ENV must set clean user PATH (got ${JSON.stringify(imgEnv)})`,
  );

  console.log(
    `[Stardust OCI Verify] 镜像构建成功：id=${img.Id} · 实际大小=${sizeBytes} bytes (${sizeMiB} MiB) · 耗时=${buildDurationSec}s`,
  );

  // 4. Verify one-shot `--network=none` execution with image default user (no `--user` flag override)
  console.log("[Stardust OCI Verify] 3/6 验证默认用户 (1000:1000) 与 --network=none 执行能力…");
  const oneShotEcho = runPodman([
    "run",
    "--rm",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--entrypoint",
    "echo",
    imageTag,
    "hello",
  ]);
  assert.equal(oneShotEcho.stdout.trim(), "hello", "One-shot `--network=none` echo hello must output 'hello'");

  const oneShotId = runPodman([
    "run",
    "--rm",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--entrypoint",
    "/bin/sh",
    imageTag,
    "-c",
    'printf "%s:%s:%s:%s:%s:%s" "$(id -u)" "$(id -g)" "$(id -un)" "$(id -gn)" "$HOME" "$(pwd)"',
  ]);
  assert.equal(
    oneShotId.stdout.trim(),
    "1000:1000:agent:agent:/home/agent:/home/agent",
    "Image built-in default UID:GID:user:group:HOME:PWD must be 1000:1000:agent:agent:/home/agent:/home/agent",
  );

  // 5. Start persistent sandbox container with default ENTRYPOINT (Tini + stardust-sandbox-hold) and `--network=none`
  console.log("[Stardust OCI Verify] 4/6 验证持久化沙盒容器 Tini + 保活进程、工具链、目录权限与禁用程序检查…");
  runPodman([
    "run",
    "-d",
    "--name",
    containerName,
    "--hostname",
    "sandbox",
    "--network",
    "none",
    "--userns",
    "keep-id:uid=1000,gid=1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    imageTag,
  ]);

  // 5a. `echo hello` via `podman exec` under `--network=none`
  const execEcho = runPodman(["exec", containerName, "echo", "hello"]);
  assert.equal(execEcho.stdout.trim(), "hello");

  // 5b. Comprehensive in-sandbox environment verification
  const inContainerScript = [
    "set -eu",
    // UID/GID & env
    '[ "$(id -u)" = "1000" ]',
    '[ "$(id -g)" = "1000" ]',
    '[ "$(id -un)" = "agent" ]',
    '[ "$(id -gn)" = "agent" ]',
    '[ "$HOME" = "/home/agent" ]',
    '[ "$USER" = "agent" ]',
    '[ "$(pwd)" = "/home/agent" ]',
    // Tini (PID 1) & stardust-sandbox-hold keepalive running cleanly
    'pid1_cmd="$(tr "\\000" " " < /proc/1/cmdline)"',
    'case "$pid1_cmd" in /usr/bin/tini*stardust-sandbox-hold*) ;; *) echo "Unexpected PID 1 cmdline: $pid1_cmd" >&2; exit 1 ;; esac',
    "pgrep -f '/usr/local/bin/stardust-sandbox-hold' >/dev/null",
    // Directory ownership & permissions
    '[ "$(stat -c "%a:%u:%g" /home/agent)" = "755:1000:1000" ]',
    '[ "$(stat -c "%a:%u:%g" /home/agent/.local/bin)" = "755:1000:1000" ]',
    '[ "$(stat -c "%a:%u:%g" /output)" = "755:1000:1000" ]',
    '[ "$(stat -c "%a:%u:%g" /mnt)" = "555:0:0" ]',
    '[ "$(stat -c "%a" /tmp)" = "1777" ]',
    'printf "workspace-ok" > /home/agent/probe.txt',
    '[ "$(cat /home/agent/probe.txt)" = "workspace-ok" ]',
    'printf "export-ok" > /output/probe.txt',
    '[ "$(cat /output/probe.txt)" = "export-ok" ]',
    'if touch /mnt/must-not-write 2>/dev/null; then echo "/mnt must not be writable by agent" >&2; exit 1; fi',
    // Required developer toolchains: Bash, Python 3, pip, venv, Node.js, npm, Git
    "bash --version >/dev/null",
    "python3 --version",
    "python3 -m pip --version",
    "pip3 --version >/dev/null",
    "python3 -m venv /home/agent/test-venv",
    '/home/agent/test-venv/bin/python -c "import sys; assert sys.prefix == \'/home/agent/test-venv\'"',
    "/home/agent/test-venv/bin/pip --version >/dev/null",
    "node --version",
    "npm --version",
    "git --version",
    "git init -q /home/agent/test-repo",
    // Forbidden binaries must genuinely NOT exist anywhere across PATH or sbin/bin directories
    "for forbidden in systemctl systemd sshd cron rsyslogd dbus-daemon gcc g++ clang rustc ffmpeg chromium podman docker; do",
    '  if PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" command -v "$forbidden" >/dev/null 2>&1; then',
    '    echo "Forbidden binary found in PATH: $forbidden" >&2',
    "    exit 1",
    "  fi",
    "  for sysdir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do",
    '    if [ -e "$sysdir/$forbidden" ] || [ -L "$sysdir/$forbidden" ]; then',
    '      echo "Forbidden binary found at $sysdir/$forbidden" >&2',
    "      exit 1",
    "    fi",
    "  done",
    "done",
    // Verify `--network=none` blocks external network egress while allowing local loopback
    'python3 -c "import socket, sys\ns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)\ntry:\n    s.connect((\'1.1.1.1\', 53))\n    print(\'External network unexpectedly reachable!\', file=sys.stderr)\n    sys.exit(1)\nexcept OSError:\n    pass\nfinally:\n    s.close()"',
    'echo "ALL_IN_SANDBOX_CHECKS_OK"',
  ].join("\n");

  const verifyExec = runPodman(["exec", containerName, "/bin/bash", "-c", inContainerScript]);
  process.stdout.write(verifyExec.stdout);
  assert.match(verifyExec.stdout, /ALL_IN_SANDBOX_CHECKS_OK/);

  // 5c. Clean SIGTERM handling via Tini -> stardust-sandbox-hold
  console.log("[Stardust OCI Verify] 5/6 验证 Tini 信号转发与容器平滑停止…");
  runPodman(["stop", "-t", "5", "--", containerName]);
  const postStopInspect = runPodman(["container", "inspect", "--format", "json", "--", containerName]);
  const postStopObj = /** @type {Array<{ State?: { Running?: boolean; ExitCode?: number } }>} */ (
    JSON.parse(postStopInspect.stdout)
  )[0];
  assert.equal(postStopObj?.State?.Running, false, "Container must stop cleanly");
  assert.equal(postStopObj?.State?.ExitCode, 0, "Tini + stardust-sandbox-hold must exit 0 on SIGTERM");
  runPodman(["rm", "-f", "--", containerName]);

  // 6. Full real Rootless Podman A–H live self-check via Worker Unix Socket reproducing production TMPDIR="$runtime_root/tmp"
  console.log(
    `[Stardust OCI Verify] 6/6 执行完整 verify-linux-runtime.mjs (A–H) 实机自检（复现 TMPDIR=${join(runtimeRoot, "tmp")}）…`,
  );

  const simCoreShared = join(simCoreRoot, "shared");
  const simCoreDataDir = join(simCoreShared, "data");
  const simCoreStorageDir = join(simCoreShared, "storage", "important");
  const prodWorkerStateDir = join(runtimeRoot, "worker-state");
  mkdirSync(simCoreDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(simCoreStorageDir, { recursive: true, mode: 0o700 });
  mkdirSync(prodWorkerStateDir, { recursive: true, mode: 0o700 });

  const coreSentinelPath = join(simCoreDataDir, "core-sentinel.json");
  const storageSentinelPath = join(simCoreStorageDir, "user-note.txt");
  const workerSentinelPath = join(prodWorkerStateDir, "prod-worker-sentinel.json");
  const coreSentinelContent = '{"sentinel":"core-sqlite-untouched-v1"}\n';
  const storageSentinelContent = "REAL_USER_STORAGE_UNTOUCHED\n";
  const workerSentinelContent = '{"sentinel":"prod-worker-state-untouched"}\n';
  writeFileSync(coreSentinelPath, coreSentinelContent, { mode: 0o600 });
  writeFileSync(storageSentinelPath, storageSentinelContent, { mode: 0o600 });
  writeFileSync(workerSentinelPath, workerSentinelContent, { mode: 0o600 });

  const prodInstallId = "11111111-1111-4111-8111-111111111111";
  // Pre-existing external container + active running production sandbox + frozen production sandbox
  runPodman([
    "run",
    "-d",
    "--name",
    preExternalContainer,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    imageTag,
  ]);
  runPodman([
    "run",
    "-d",
    "--name",
    preProdRunningContainer,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--label",
    "io.stardust.managed=true",
    "--label",
    `io.stardust.installation_id=${prodInstallId}`,
    "--label",
    "io.stardust.sandbox_id=sbx-prod-active01",
    "--label",
    "io.stardust.contract_version=s1.v1",
    imageTag,
  ]);
  runPodman([
    "run",
    "-d",
    "--name",
    preProdFrozenContainer,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--label",
    "io.stardust.managed=true",
    "--label",
    `io.stardust.installation_id=${prodInstallId}`,
    "--label",
    "io.stardust.sandbox_id=sbx-prod-frozen01",
    "--label",
    "io.stardust.contract_version=s1.v1",
    imageTag,
  ]);
  runPodman(["container", "pause", "--", preProdFrozenContainer]);

  // Capture real baseline snapshots of all 3 pre-existing containers BEFORE running self-check,
  // and verify initial running vs paused invariants strictly.
  const preExistingNames = /** @type {const} */ ([
    preExternalContainer,
    preProdRunningContainer,
    preProdFrozenContainer,
  ]);
  /** @type {Record<string, InspectedContainerSnapshot>} */
  const beforeContainerSnapshots = {};
  for (const cName of preExistingNames) {
    beforeContainerSnapshots[cName] = captureContainerSnapshot(cName);
  }
  console.log(
    `[Stardust OCI Verify] 自检开始前预置容器基线状态：\n${JSON.stringify(beforeContainerSnapshots, null, 2)}`,
  );

  for (const activeName of [preExternalContainer, preProdRunningContainer]) {
    const snap = beforeContainerSnapshots[activeName];
    assert.ok(snap && snap.id.length > 0, `Missing container ID for ${activeName}`);
    assert.equal(snap.status.toLowerCase(), "running", `${activeName} initial State.Status must be 'running'`);
    assert.equal(snap.running, true, `${activeName} initial State.Running must be true`);
    assert.equal(snap.paused, false, `${activeName} initial State.Paused must be false`);
    assert.ok(snap.pid > 0, `${activeName} initial State.Pid must be > 0`);
    assert.ok(snap.procStarttime !== null, `${activeName} initial /proc/<pid>/stat starttime must be readable`);
  }
  {
    const frozenSnap = beforeContainerSnapshots[preProdFrozenContainer];
    assert.ok(frozenSnap && frozenSnap.id.length > 0, `Missing container ID for ${preProdFrozenContainer}`);
    assert.equal(
      frozenSnap.status.toLowerCase(),
      "paused",
      `${preProdFrozenContainer} initial State.Status must be 'paused'`,
    );
    assert.equal(frozenSnap.paused, true, `${preProdFrozenContainer} initial State.Paused must be true`);
    assert.equal(typeof frozenSnap.running, "boolean");
    assert.ok(frozenSnap.pid > 0, `${preProdFrozenContainer} initial State.Pid must be > 0 while frozen`);
    assert.ok(
      frozenSnap.procStarttime !== null,
      `${preProdFrozenContainer} initial /proc/<pid>/stat starttime must be readable while frozen`,
    );
  }

  const preTmpEntries = listSelfCheckTempEntries(baseTmp);
  const preVarTmpEntries = listSelfCheckTempEntries("/var/tmp");
  const preRtTmpEntries = listSelfCheckTempEntries(join(runtimeRoot, "tmp"));

  const reportPath = join(simCoreRoot, "selfcheck-report.json");
  const selfCheckStart = Date.now();
  const selfCheckRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      verifyScriptPath,
      "--confirm-linux-self-check",
      "--via-worker",
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--base-image",
      imageTag,
      "--report-out",
      reportPath,
    ],
    {
      env: {
        ...podmanEnv,
        TMPDIR: join(runtimeRoot, "tmp"),
        STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
        STARDUST_SANDBOX_RUNROOT: runRoot,
        STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT: simCoreShared,
        STARDUST_STORAGE_ROOT: simCoreShared,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10 * 60_000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (selfCheckRes.stdout) process.stdout.write(selfCheckRes.stdout);
  if (selfCheckRes.stderr) process.stderr.write(selfCheckRes.stderr);
  const selfCheckDurationSec = ((Date.now() - selfCheckStart) / 1000).toFixed(1);

  // Preserve structured report to $RUNNER_TEMP (outside simCoreRoot) EVEN WHEN self-check fails!
  const preservedReportPath = join(
    process.env.RUNNER_TEMP?.trim() || baseTmp,
    "stardust-s1-selfcheck-report.json",
  );
  assert.equal(existsSync(reportPath), true, "verify-linux-runtime.mjs must always write --report-out JSON file");
  copyFileSync(reportPath, preservedReportPath);
  console.log(`[Stardust OCI Verify] 已归档结构化 A–H 自检报告：${preservedReportPath}`);

  const reportJson = /** @type {SandboxVerificationReport} */ (JSON.parse(readFileSync(reportPath, "utf8")));
  assert.equal(reportJson.format, 1);
  assert.equal(reportJson.baseImage, imageTag);
  assert.equal(reportJson.baseImageId, img.Id, "A–H report must attest the built OCI image ID");
  assert.ok(Array.isArray(reportJson.scenarios), "Report scenarios must be an array");

  const failedScenarios = reportJson.scenarios.filter((s) => !s.passed);
  if (failedScenarios.length > 0) {
    console.error("[Stardust OCI Verify] 检测到未通过的 A–H 自检场景诊断详情：");
    for (const fs of failedScenarios) {
      console.error(
        `  - Scenario ${fs.id} (${fs.name}): error=${fs.error ?? "unknown"} | details=${JSON.stringify(fs.details ?? {})}`,
      );
    }
  }

  // 6a. Collect ALL post-self-check resource cleanup, pre/post container state comparisons, Core data checks,
  //     and A–H report checks BEFORE failing any assertion, and always print pre/post container snapshots first!
  /** @type {Record<string, InspectedContainerSnapshot | { name: string; inspectError: string }>} */
  const afterContainerSnapshots = {};
  for (const cName of preExistingNames) {
    try {
      afterContainerSnapshots[cName] = captureContainerSnapshot(cName);
    } catch (err) {
      afterContainerSnapshots[cName] = {
        name: cName,
        inspectError: err instanceof Error ? err.message : String(err),
      };
    }
  }
  console.log(
    `[Stardust OCI Verify] 自检完成后预置容器实际状态：\n${JSON.stringify(afterContainerSnapshots, null, 2)}`,
  );

  /** @type {string[]} */
  const verificationErrors = [];

  const postPs = runPodman(["container", "ls", "--all", "--format", "{{.Names}}"]);
  const remainingContainers = postPs.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  const expectedRemaining = [...preExistingNames].sort();
  if (JSON.stringify(remainingContainers) !== JSON.stringify(expectedRemaining)) {
    verificationErrors.push(
      `Self-check leaked test containers or deleted pre-existing containers: actual=${JSON.stringify(remainingContainers)}, expected=${JSON.stringify(expectedRemaining)}`,
    );
  }

  const postVolumes = runPodman(["volume", "ls", "--format", "{{.Name}}"])
    .stdout.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (postVolumes.some((v) => v.includes("sbx-chk-"))) {
    verificationErrors.push(`Self-check leaked test volumes: ${JSON.stringify(postVolumes)}`);
  }

  const postImages = runPodman(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])
    .stdout.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (postImages.some((im) => im.includes("sbx-chk-"))) {
    verificationErrors.push(`Self-check leaked committed rootfs snapshot images: ${JSON.stringify(postImages)}`);
  }
  if (!postImages.includes(imageTag)) {
    verificationErrors.push(`Official base image ${imageTag} missing after self-check`);
  }

  for (const [dirLabel, dirPath, beforeSet] of /** @type {const} */ ([
    [baseTmp, baseTmp, preTmpEntries],
    ["/var/tmp", "/var/tmp", preVarTmpEntries],
    ["runtimeRoot/tmp", join(runtimeRoot, "tmp"), preRtTmpEntries],
  ])) {
    const afterSet = listSelfCheckTempEntries(dirPath);
    const leaked = [...afterSet].filter((name) => !beforeSet.has(name));
    if (leaked.length > 0) {
      verificationErrors.push(`Self-check leaked temporary workdir in ${dirLabel}: ${JSON.stringify(leaked)}`);
    }
  }

  // 6b. Field-by-field comparison of pre-existing external, running production, and frozen production containers!
  for (const cName of preExistingNames) {
    const beforeSnap = beforeContainerSnapshots[cName];
    const afterSnap = afterContainerSnapshots[cName];
    if (!beforeSnap || !afterSnap || "inspectError" in afterSnap) {
      verificationErrors.push(
        `Pre-existing container ${cName} could not be inspected after self-check: ${JSON.stringify(afterSnap)}`,
      );
      continue;
    }
    for (const field of /** @type {const} */ ([
      "id",
      "status",
      "running",
      "paused",
      "pid",
      "startedAt",
      "restartCount",
      "procStarttime",
    ])) {
      if (afterSnap[field] !== beforeSnap[field]) {
        verificationErrors.push(
          `Pre-existing container ${cName} field '${field}' changed during self-check: before=${JSON.stringify(beforeSnap[field])}, after=${JSON.stringify(afterSnap[field])}`,
        );
      }
    }
  }

  // 6c. Confirm simulated Core data, Storage, and production Worker state were not modified
  if (readFileSync(coreSentinelPath, "utf8") !== coreSentinelContent) {
    verificationErrors.push("Core sentinel file content changed during self-check");
  }
  if (JSON.stringify(readdirSync(simCoreDataDir)) !== JSON.stringify(["core-sentinel.json"])) {
    verificationErrors.push(`Core data directory entries changed: ${JSON.stringify(readdirSync(simCoreDataDir))}`);
  }
  if (readFileSync(storageSentinelPath, "utf8") !== storageSentinelContent) {
    verificationErrors.push("Storage sentinel file content changed during self-check");
  }
  if (JSON.stringify(readdirSync(simCoreStorageDir)) !== JSON.stringify(["user-note.txt"])) {
    verificationErrors.push(
      `Storage directory entries changed: ${JSON.stringify(readdirSync(simCoreStorageDir))}`,
    );
  }
  if (readFileSync(workerSentinelPath, "utf8") !== workerSentinelContent) {
    verificationErrors.push("Production worker-state sentinel file content changed during self-check");
  }
  if (JSON.stringify(readdirSync(prodWorkerStateDir)) !== JSON.stringify(["prod-worker-sentinel.json"])) {
    verificationErrors.push(
      `Production worker-state entries changed: ${JSON.stringify(readdirSync(prodWorkerStateDir))}`,
    );
  }

  // 6d. Evaluate A–H exit code and report completeness
  if (selfCheckRes.status !== 0) {
    verificationErrors.push(
      `verify-linux-runtime.mjs A–H live self-check exited with code ${String(selfCheckRes.status)} (preserved report at ${preservedReportPath})`,
    );
  }
  const actualScenarioIds = reportJson.scenarios.map((s) => s.id);
  const expectedScenarioIds = ["A", "B", "C", "D", "E", "F", "G", "H"];
  if (JSON.stringify(actualScenarioIds) !== JSON.stringify(expectedScenarioIds)) {
    verificationErrors.push(
      `Report scenarios did not match complete A–H list: actual=${JSON.stringify(actualScenarioIds)}`,
    );
  }
  for (const sc of reportJson.scenarios) {
    if (!sc.passed) {
      verificationErrors.push(`Scenario ${sc.id} (${sc.name}) failed: ${sc.error ?? sc.summary}`);
    }
  }
  if (reportJson.overallPassed !== true) {
    verificationErrors.push(`Report overallPassed was ${String(reportJson.overallPassed)}`);
  }

  const passedCount = reportJson.scenarios.filter((s) => s.passed).length;
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summaryLines = [
      "### Stardust Sandbox S1 Official OCI Base Image & Live A–H Self-Check Verification",
      `- **Podman Version**: \`${infoJson.version?.Version ?? "unknown"}\` (Rootless, UID \`${process.getuid?.()}\`)`,
      `- **ImageDigest**: \`${img.Id}\``,
      `- **Actual Image Size**: \`${sizeBytes.toLocaleString("en-US")} bytes\` (**${sizeMiB} MiB**)`,
      "- **Default User / Workdir**: `1000:1000` (`agent:agent`) / `/home/agent`",
      "- **Verified Toolchains**: Bash, Python 3, pip, venv, Node.js, npm, Git, Tini + `stardust-sandbox-hold`",
      "- **Network Isolation**: `--network=none` verified (`echo hello` passed, external egress blocked)",
      `- **Live A–H Self-Check (\`TMPDIR=$runtime_root/tmp\`)**: **${passedCount}/${reportJson.scenarios.length} scenarios passed** (\`${selfCheckDurationSec}s\`)`,
      `- **Production & External Container Preservation**: \`${verificationErrors.some((e) => e.includes("Pre-existing container")) ? "CHANGED" : "100% preserved (ID, Status, Running, Paused, Pid, StartedAt, RestartCount, procStarttime)"}\``,
    ];
    for (const fs of failedScenarios) {
      summaryLines.push(
        `  - **FAIL Scenario ${fs.id} (${fs.name})**: \`${fs.error ?? fs.summary}\` — \`${JSON.stringify(fs.details ?? {})}\``,
      );
    }
    for (const ve of verificationErrors) {
      summaryLines.push(`  - **Verification Error**: \`${ve}\``);
    }
    summaryLines.push("");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines.join("\n"), "utf8");
  }

  if (verificationErrors.length > 0) {
    console.error("[Stardust OCI Verify] 实机验收存在未通过检查项：");
    for (const errLine of verificationErrors) {
      console.error(`  * ${errLine}`);
    }
    assert.fail(`Stardust OCI & A–H live verification failed (${verificationErrors.length} error(s)):\n${verificationErrors.join("\n")}`);
  }

  console.log(
    `[Stardust OCI Verify] 全部真实 Rootless Podman OCI 基础镜像与 A–H 实机自检验收通过（镜像大小：${sizeBytes} bytes / ${sizeMiB} MiB，A–H 耗时：${selfCheckDurationSec}s）。`,
  );
  inspectAndAssertDiskProtection({
    stage: "4-after-a-h-selfcheck",
    runtimePath: runtimeRoot,
    corePath: simCoreRoot,
    requireProtected: Boolean(dedicatedMountEnv || schedulerCheckPath),
  });
  if (schedulerCheckPath) {
    const result = spawnSync(process.execPath, [
      "--experimental-sqlite", schedulerCheckPath, "--confirm-linux-scheduler-check",
    ], {
      env: {
        ...process.env,
        STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
        STARDUST_SANDBOX_RUNROOT: runRoot,
        STARDUST_SANDBOX_BASE_IMAGE: imageTag,
        STARDUST_SANDBOX_SELFCHECK_REPORT_PATH: reportPath,
      },
      encoding: "utf8",
      timeout: 8 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.ifError(result.error);
    assert.equal(result.status, 0, "Packaged S2.2 / S3.2.1 Rootless Podman scheduler & Worker IPC check failed");
    assert.match(result.stdout, /^S2\.2 Linux scheduler check passed$/m);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "\n### Packaged S2.2 & S3.2.1 Real Worker IPC Rootless Podman check passed\n",
        "utf8",
      );
    }
  }
  if (workerUnitCheckPath && workerUnits) {
    verifyPackagedWorkerThroughSystemUnit(workerUnitCheckPath, reportPath, workerUnits);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "\n### Packaged Worker systemd system-unit lifecycle acceptance passed\n",
        "utf8",
      );
    }
  }
}

/** @param {string} path */
const removeTempDir = path => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
verifyWithCleanup(verifyOci, [
  () => {
    if (!imageBuildStarted) return;
    runPodman(["container", "unpause", "--", preProdFrozenContainer], { allowFailure: true });
    for (const cName of [containerName, preExternalContainer, preProdRunningContainer, preProdFrozenContainer]) {
      runPodman(["rm", "-f", "--", cName], { allowFailure: true });
    }
    runPodman(["rmi", "-f", "--", imageTag], { allowFailure: true });
  },
  () => {
    if (existsSync(graphRoot)) {
      runPodman(["unshare", "rm", "-rf", "--", runtimeRoot, runRoot], { allowFailure: true, timeoutMs: 15_000 });
    }
  },
  () => { if (crossAccountFixture) removeCrossAccountFixture(crossAccountFixture); },
  () => removeTempDir(runtimeRoot),
  () => removeTempDir(runRoot),
  () => removeTempDir(simCoreRoot),
], errors => console.error("[Stardust OCI Verify] Temporary fixture cleanup failed:", ...errors));
