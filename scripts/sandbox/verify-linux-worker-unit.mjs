#!/usr/bin/env node
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, readlink, realpath, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { release as osRelease } from "node:os";
import { isAbsolute, posix } from "node:path";
import { pathToFileURL } from "node:url";

export async function verifyWorkerUnitFragment(fragmentPath, installedPath) {
  assert.ok(isAbsolute(fragmentPath), "Worker FragmentPath must be absolute");
  const installed = await lstat(installedPath);
  assert.ok(installed.isFile(), `Installed Worker unit must be a regular file: ${installedPath}`);
  const [fragment, expected] = await Promise.all([realpath(fragmentPath), realpath(installedPath)]);
  assert.equal(fragment, expected,
    `Worker FragmentPath ${fragmentPath} does not resolve to the installed unit at ${installedPath}`);
  return installed;
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url);

const workerUnit = "stardust-sandbox-worker.service";
const workerSocket = "stardust-sandbox-worker.socket";
const clientModule = new URL("../../sandbox-worker-client.js", import.meta.url);
const cgroupMount = "/sys/fs/cgroup";
const requiredControllers = ["cpu", "memory", "pids"];
const properties = [
  "LoadState", "ActiveState", "SubState", "Result", "FragmentPath", "DropInPaths",
  "NeedDaemonReload", "Delegate", "DelegateControllers", "ControlGroup", "MainPID",
  "ExecMainCode", "ExecMainStatus", "ConditionResult", "Listen", "PrivateTmp", "PrivateUsers", "User", "Group", "Slice",
].join(",");

export function parseSystemdProperties(output) {
  return Object.fromEntries(output.split(/\r?\n/).filter(line => line.includes("=")).map(line => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

function controllerNames(value) {
  return value?.trim().split(/\s+/).filter(Boolean) ?? [];
}

function requireControllers(controllers, label) {
  const missing = requiredControllers.filter(name => !controllers.includes(name));
  assert.equal(missing.length, 0, `${label} missing controllers: ${missing.join(", ")}`);
}

export function assertUnitDelegation(unit, label) {
  assert.equal(unit.LoadState, "loaded", `${label} must be loaded`);
  assert.notEqual(unit.NeedDaemonReload, "yes", `${label} configuration changed since daemon-reload`);
  assert.equal(unit.Delegate, "yes", `${label} effective Delegate must be yes`);
  // Older systemd versions may omit this property. An explicit empty list is meaningful.
  if (unit.DelegateControllers !== undefined) {
    requireControllers(controllerNames(unit.DelegateControllers), `${label} DelegateControllers`);
  }
}

export function unifiedCgroup(output) {
  return output.split(/\r?\n/).find(line => line.startsWith("0::"))?.slice(3) ?? "";
}

export function assertWorkerCgroup(processCgroup, unit, pid) {
  assert.ok(Number.isInteger(pid) && pid > 1, "Invalid Worker RPC PID");
  assert.equal(unit.ActiveState, "active", "Worker service must be active");
  assert.equal(Number(unit.MainPID), pid, "Worker RPC PID must match systemd MainPID");
  const group = unit.ControlGroup;
  assert.equal(group, "/system.slice/" + workerUnit, "Worker cgroup must belong to the fixed system service");
  assert.ok(processCgroup === group || processCgroup.startsWith(group + "/"),
    "Worker process must be in the service cgroup or its delegated subtree");
}

function systemCommand(binary, args, cwd) {
  const result = spawnSync(binary, args, { cwd, encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${binary} ${args.join(" ")} failed: ${result.stderr.trim().slice(0, 800)}`);
  return result.stdout.trimEnd();
}

function systemSystemctl(...args) {
  return systemCommand("systemctl", args);
}

function controlSystemctl(...args) {
  if (process.getuid() === 0) return systemSystemctl(...args);
  assert.equal(process.env.STARDUST_CI_PACKAGED_SYSTEM_WORKER, "1", "Run Worker lifecycle controls as an administrator");
  return systemCommand("sudo", ["-n", "systemctl", ...args]);
}

function snapshot(run, name) {
  return parseSystemdProperties(run("show", name, "--all", "--property=" + properties));
}

async function readCgroup(group) {
  assert.ok(group.startsWith("/") && posix.normalize(group) === group, `Invalid cgroup path: ${group}`);
  const directory = cgroupMount + group;
  const [controllers, subtreeControl, writable] = await Promise.all([
    readFile(directory + "/cgroup.controllers", "utf8"),
    readFile(directory + "/cgroup.subtree_control", "utf8"),
    access(directory, constants.W_OK).then(() => true, () => false),
  ]);
  return { path: group, controllers: controllerNames(controllers), subtreeControl: controllerNames(subtreeControl), writable };
}

function diagnostic(stage, data) {
  console.log("[Stardust Worker unit] " + JSON.stringify({ stage, ...data }));
}

async function verifyWorkerEnvironment() {
  const host = { uid: Number(process.env.STARDUST_SANDBOX_TEST_WORKER_UID ?? process.getuid()), kernel: osRelease() };
  assert.ok(Number.isInteger(host.uid) && host.uid > 0);
  try {
    host.systemd = systemCommand("systemctl", ["--version"]).split("\n")[0];
    const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
    const mount = mountInfo.split("\n").map(line => line.split(" - ")).find(([location, fs]) =>
      location.split(" ")[4] === cgroupMount && fs?.startsWith("cgroup2 "));
    host.cgroupMount = mount?.join(" - ") ?? null;
    assert.ok(mount && mount[0].split(" ")[3] === "/", "A unified cgroup v2 mount is required at /sys/fs/cgroup");
    host.rootControllers = controllerNames(await readFile(cgroupMount + "/cgroup.controllers", "utf8"));
    requireControllers(host.rootControllers, "Host cgroup v2");
    const managerName = `user@${host.uid}.service`;
    const manager = snapshot(systemSystemctl, managerName);
    host.manager = manager;
    host.managerDelegateConfig = collectDiagnostic(() => readDelegateDirectives(systemSystemctl, managerName));
    assertUnitDelegation(manager, managerName);
    assert.equal(manager.ActiveState, "active", "User systemd manager must be active");
    assert.ok(manager.ControlGroup && posix.basename(manager.ControlGroup) === managerName,
      "User systemd manager must have its own cgroup");
    host.managerCgroup = await readCgroup(manager.ControlGroup);
    requireControllers(host.managerCgroup.controllers, "User manager cgroup");
    assert.ok(host.managerCgroup.writable, "User manager cgroup must be writable by the Worker account");
    const bus = "/run/user/" + host.uid + "/bus";
    assert.ok((await lstat(bus)).isSocket(), "Worker account needs its user D-Bus");
    host.userManagerVersion = parseSystemdProperties(process.getuid() === 0
      ? systemCommand("runuser", ["-u", "stardust-sandbox", "--", "env", "XDG_RUNTIME_DIR=/run/user/" + host.uid,
        "DBUS_SESSION_BUS_ADDRESS=unix:path=" + bus, "systemctl", "--user", "show", "--property=Version"])
      : systemCommand("systemctl", ["--user", "show", "--property=Version"])).Version;
    assert.ok(host.userManagerVersion, "Could not query the user systemd manager");
    diagnostic("preflight", host);
    return host.uid;
  } catch (error) {
    diagnostic("preflight-failed", { ...host, error: error.message });
    throw error;
  }
}

function readDelegateDirectives(run, unit) {
  const output = run("cat", unit);
  return output.split(/\r?\n/).filter(line => /^# \/|^\s*\[|^\s*(?:Delegate(?:Subgroup)?|DisableControllers)\s*=/.test(line));
}

function collectDiagnostic(read) {
  try { return read(); }
  catch (error) { return { error: error.message }; }
}

async function verifyRunningWorker(stage, unit, workerUid, pid) {
  assert.ok(Number.isInteger(pid) && pid > 1, "Invalid Worker RPC PID");
  const processCgroup = unifiedCgroup(await readFile("/proc/" + pid + "/cgroup", "utf8"));
  diagnostic(stage, { unit, pid, processCgroup });
  assertWorkerCgroup(processCgroup, unit, pid);
  assert.equal(unit.PrivateTmp, "yes", "Worker must retain PrivateTmp");
  const status = await readFile("/proc/" + pid + "/status", "utf8");
  const ids = key => (status.match(new RegExp("^" + key + ":\\s+([\\d \\t]+)$", "m"))?.[1] ?? "").trim().split(/\s+/).map(Number);
  const expectedGid = Number(process.env.STARDUST_SANDBOX_TEST_WORKER_GID ?? process.getgid());
  assert.deepEqual(ids("Uid"), Array(4).fill(workerUid), "Worker must have only the expected non-root UID");
  assert.ok(expectedGid > 0, "Worker must have a non-root GID");
  assert.deepEqual(ids("Gid"), Array(4).fill(expectedGid), "Worker must have only the expected non-root GID");
  const cgroup = await readCgroup(unit.ControlGroup);
  diagnostic(stage + "-cgroup", cgroup);
  await verifyInstalledWorker(unit);
  assertUnitDelegation(unit, workerUnit);
  requireControllers(cgroup.controllers, "Worker service cgroup");
  assert.ok(cgroup.writable, "Worker service cgroup must be writable by the Worker account");
  assert.equal(processCgroup, unit.ControlGroup + "/worker", "Worker must occupy its own leaf");
  assert.equal((await readFile(cgroupMount + unit.ControlGroup + "/cgroup.procs", "utf8")).trim(), "",
    "Delegation root must have no direct processes");
  requireControllers(cgroup.subtreeControl, "Enabled service controllers");
  const containers = await readCgroup(unit.ControlGroup + "/containers");
  requireControllers(containers.subtreeControl, "Enabled container parent controllers");
  assert.equal((await readFile(cgroupMount + containers.path + "/cgroup.procs", "utf8")).trim(), "",
    "Container parent must have no direct processes");
  diagnostic(stage + "-container-parent", containers);
}

async function verifyInstalledWorker(unit, name = workerUnit) {
  const installed = await verifyWorkerUnitFragment(unit.FragmentPath ?? "", `/usr/local/lib/systemd/system/${name}`);
  assert.equal(installed.uid, 0, "Installed Worker unit must be owned by root");
  assert.equal(installed.mode & 0o022, 0, "Installed Worker unit must not be group- or world-writable");
}

export function assertPodmanProbe(caps, probeOnly) {
  assert.equal(caps.podmanInstalled, true, "Worker must find trusted Podman");
  const failures = caps.failureReasons.filter(reason =>
    !(probeOnly && caps.baseImagePresent === false && reason.code === "BASE_IMAGE_MISSING"));
  assert.deepEqual(failures.map(reason => reason.code), [], "Worker Podman probe reported failures");
  assert.equal(caps.rootless, true, "Worker podman info must report Rootless Podman");
  assert.ok(caps.podmanVersion && caps.graphRoot && caps.runRoot, "Worker podman info must identify the version and stores");
  assert.notEqual(caps.diskProtection.effectiveProtectionLevel, "none");
  if (!probeOnly) assert.equal(caps.baseImagePresent, true, "Worker must see the built base image");
  else assert.equal(typeof caps.baseImagePresent, "boolean", "Worker image presence must be known");
}

async function procDiagnostic(read) {
  try { return await read(); }
  catch (error) { return { error: error.code ?? "UNAVAILABLE" }; }
}

const podmanPathKeys = ["HOME", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "TMPDIR"];

async function processView(pid, paths) {
  const proc = "/proc/" + pid;
  const [mountNamespace, userNamespace, cgroup, mounts] = await Promise.all([
    procDiagnostic(() => readlink(proc + "/ns/mnt")),
    procDiagnostic(() => readlink(proc + "/ns/user")),
    procDiagnostic(async () => unifiedCgroup(await readFile(proc + "/cgroup", "utf8"))),
    Promise.all(Object.entries(paths).map(async ([key, path]) => [key, await procDiagnostic(async () => {
      const info = await stat(proc + "/root" + path);
      return { device: info.dev, inode: info.ino, mode: (info.mode & 0o777).toString(8), socket: info.isSocket() };
    })])),
  ]);
  const controllers = typeof cgroup === "string" && cgroup
    ? await procDiagnostic(() => readCgroup(cgroup)) : null;
  return { mountNamespace, userNamespace, cgroup, controllers, mounts: Object.fromEntries(mounts) };
}

function podmanEnvironmentSummary(env, sanitize) {
  const values = Object.fromEntries(podmanPathKeys.map(key => [key, sanitize(env[key] ?? "", 200) || null]));
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  return { ...values, userBus: address === "unix:path=" + env.XDG_RUNTIME_DIR + "/bus"
    ? "runtime-directory" : address ? "other" : "unset" };
}

async function pauseState(xdg, runRoot) {
  const files = [xdg + "/libpod/tmp/pause.pid", xdg + "/containers/pause.pid",
    xdg + "/containers/libpod/tmp/pause.pid", runRoot + "/libpod/tmp/pause.pid", runRoot + "/pause.pid"];
  return Promise.all(files.map(async file => ({
    file,
    ...await procDiagnostic(async () => {
      const value = (await readFile(file, "utf8")).trim();
      if (!/^[1-9]\d{0,9}$/.test(value)) return { invalidPid: true };
      const pid = Number(value);
      return { pid, ...await processView(pid, {}) };
    }),
  })));
}

async function directPodmanProbe(env, graphRoot, runRoot, sanitize, warmStore) {
  const bin = ["/usr/bin/podman", "/usr/local/bin/podman"].find(path =>
    spawnSync("test", ["-x", path], { timeout: 1000 }).status === 0);
  assert.ok(bin, "Direct control requires a trusted Podman binary");
  const globalArgs = ["--events-backend=file", "--syslog=false", "--root", graphRoot, "--runroot", runRoot];
  const run = (...args) => spawnSync(bin, [...globalArgs, ...args],
    { env, encoding: "utf8", timeout: 12_000, maxBuffer: 512 * 1024 });
  const command = run("info", "--format", "json");
  let info;
  if (command.status === 0) {
    try { info = JSON.parse(command.stdout); } catch { /* Report invalid JSON without logging it. */ }
  }
  const result = {
    exitCode: command.status, signal: command.signal, spawnError: command.error?.code,
    stderr: sanitize(command.stderr ?? "", 500),
    rootless: info?.host?.security?.rootless ?? null, cgroupManager: info?.host?.cgroupManager ?? null,
    driver: info?.store?.graphDriverName ?? null, graphRoot: info?.store?.graphRoot ?? null,
    runRoot: info?.store?.runRoot ?? null, podmanVersion: info?.version?.Version ?? null,
  };
  diagnostic("direct-podman-info", { result, pause: await pauseState(env.XDG_RUNTIME_DIR, runRoot) });
  const ok = result.exitCode === 0 && result.rootless === true && result.graphRoot === graphRoot && result.runRoot === runRoot;
  if (!warmStore || !ok) return ok;
  // Exercise rootless namespace initialization without pulling or building an image.
  const warmup = run("unshare", "/usr/bin/true");
  diagnostic("direct-podman-unshare", {
    exitCode: warmup.status, signal: warmup.signal, spawnError: warmup.error?.code,
    stderr: sanitize(warmup.stderr ?? "", 500), pause: await pauseState(env.XDG_RUNTIME_DIR, runRoot),
  });
  return warmup.status === 0;
}

if (isMain) {
  if (process.platform !== "linux") {
    throw new Error("Run the deployed system-unit acceptance on Linux.");
  }
  if (process.argv[2] === "--cross-account-client") await runCrossAccountClient(process.argv.slice(3));
  else if (process.argv[2] === "--preflight") await verifyWorkerEnvironment();
  else await verifyWorkerUnitLifecycle(process.argv[2] === "--probe-only");
}

async function verifyWorkerUnitLifecycle(probeOnly) {
  const workerUid = await verifyWorkerEnvironment();
  let stage = "before-activation";
  try {
    await verifyWorkerLifecycle(workerUid, value => { stage = value; }, probeOnly);
  } catch (error) {
    diagnostic(stage + "-failed", {
      error: error.message,
      worker: collectDiagnostic(() => snapshot(systemSystemctl, workerUnit)),
      socket: collectDiagnostic(() => snapshot(systemSystemctl, workerSocket)),
      workerDelegateConfig: collectDiagnostic(() => readDelegateDirectives(systemSystemctl, workerUnit)),
    });
    throw error;
  }
}

async function runCrossAccountClient([dataRoot, socketPath, tokenFilePath]) {
  const uid = process.getuid();
  assert.ok(uid > 0 && isAbsolute(dataRoot), "Cross-account check requires an unprivileged Core with isolated data");
  const dataDirectory = await lstat(dataRoot);
  assert.ok(dataDirectory.isDirectory());
  assert.equal(dataDirectory.uid, uid, "Core data must belong to the Core account");
  assert.equal(dataDirectory.mode & 0o777, 0o700, "Core data must remain private");
  await access(dataRoot, constants.R_OK | constants.W_OK | constants.X_OK);
  const { WorkerSandboxRuntimeClient } = await import(clientModule.href);
  assert.equal(typeof WorkerSandboxRuntimeClient, "function");
  if (!socketPath) {
    await assert.rejects(access(clientModule, constants.W_OK), { code: "EACCES" },
      "The Core account must have read-only access to the staged module");
    console.log(JSON.stringify({ uid, imported: true }));
    return;
  }
  const baseImage = process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim();
  assert.ok(baseImage, "Cross-account RPC requires an explicit STARDUST_SANDBOX_BASE_IMAGE");
  const caps = await new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: dataRoot, socketPath, tokenFilePath, baseImage,
  }).probe();
  console.log(JSON.stringify({ uid, connected: caps.workerBridge.connected,
    activation: caps.workerBridge.socketActivation, workerPid: caps.workerBridge.workerPid,
    baseImageName: caps.baseImageName }));
}

async function verifyWorkerLifecycle(workerUid, setStage, probeOnly) {
  const { WorkerSandboxRuntimeClient } = await import(clientModule.href);
  const { sanitizeDiagnosticLine: sanitize } = await import(new URL("../../podman-runtime.js", import.meta.url).href);
  const { DEFAULT_SANDBOX_BASE_IMAGE, evaluateSandboxVerificationState } =
    await import(new URL("../../sandbox-runtime.js", import.meta.url).href);
  const unitName = workerUnit;
  const socketPath = process.env.STARDUST_SANDBOX_SOCKET?.trim();
  const tokenFilePath = process.env.STARDUST_SANDBOX_TOKEN_FILE?.trim();
  const runtimeRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim();
  const coreDataRoot = process.env.STARDUST_SANDBOX_TEST_CORE_DATA_ROOT?.trim();
  const selfCheckReportPath = process.env.STARDUST_SANDBOX_SELFCHECK_REPORT_PATH?.trim();
  const storageMode = process.env.STARDUST_SANDBOX_TEST_STORAGE_MODE?.trim();
  const ci = process.env.STARDUST_CI_PACKAGED_SYSTEM_WORKER === "1";
  const configuredImage = process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim();
  const baseImage = configuredImage || DEFAULT_SANDBOX_BASE_IMAGE;
  assert.ok(socketPath && tokenFilePath && runtimeRoot, "Run with the deployed Worker environment values.");
  if (ci) assert.ok(configuredImage, "CI Worker acceptance requires an explicit STARDUST_SANDBOX_BASE_IMAGE");
  assert.ok(coreDataRoot && (probeOnly || selfCheckReportPath), "Run with an isolated Core directory and, for lifecycle acceptance, a completed A–H report.");
  assert.ok(["existing_mount", "loopback_image"].includes(storageMode), "Worker acceptance requires dedicated runtime-volume protection.");
  assert.ok(!coreDataRoot.startsWith(runtimeRoot + "/"), "Test Core data must be outside the Worker runtime root.");

  const before = snapshot(systemSystemctl, unitName);
  const expectSocket = process.env.STARDUST_SANDBOX_TEST_SOCKET_ACTIVATION === "1";
  const socketBefore = collectDiagnostic(() => snapshot(systemSystemctl, workerSocket));
  diagnostic("before-activation", { worker: before, socket: socketBefore,
    workerDelegateConfig: collectDiagnostic(() => readDelegateDirectives(systemSystemctl, unitName)) });
  if (expectSocket) {
    assert.equal(socketBefore.SubState, "listening", "Worker socket must be listening before the first RPC");
    assert.equal(before.ActiveState, "inactive", "Worker must be inactive before socket activation");
    await verifyInstalledWorker(socketBefore, workerSocket);
    const socketFile = await lstat(socketPath);
    assert.ok(socketFile.isSocket());
    assert.equal(socketFile.uid, workerUid);
    assert.equal(socketFile.mode & 0o777, 0o660);
  }
  await verifyInstalledWorker(before);

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreDataRoot,
    socketPath,
    tokenFilePath,
    baseImage,
  });
  const signal = AbortSignal.timeout(180_000);
  setStage("activation");
  const order = probeOnly ? process.env.STARDUST_CI_WORKER_PROBE_ORDER : undefined;
  const xdg = "/run/user/" + workerUid;
  const runRoot = process.env.STARDUST_SANDBOX_RUNROOT || runtimeRoot + "/runroot";
  const graphRoot = runtimeRoot + "/graphroot";
  const paths = { tmp: "/tmp", varTmp: "/var/tmp", runtimeRoot, runRoot, xdg, bus: xdg + "/bus" };
  const directEnv = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
    HOME: runtimeRoot + "/home", TMPDIR: runtimeRoot + "/tmp", XDG_DATA_HOME: runtimeRoot + "/xdg-data",
    XDG_CONFIG_HOME: runtimeRoot + "/xdg-config", XDG_RUNTIME_DIR: xdg, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + xdg + "/bus",
  };
  let directOK = true;
  if (order) {
    assert.ok(order === "host-first" || order === "worker-first", "Invalid direct/Worker probe order");
    diagnostic("direct-podman-environment", { order, environment: podmanEnvironmentSummary(directEnv, sanitize),
      graphRoot, runRoot, process: await processView("self", paths), pause: await pauseState(xdg, runRoot) });
    if (order === "host-first") directOK = await directPodmanProbe(directEnv, graphRoot, runRoot, sanitize, true);
  }
  const initialCapabilities = await client.probe({ mode: "lightweight", signal });
  diagnostic("activation-probe", {
    status: initialCapabilities.status,
    connected: initialCapabilities.workerBridge.connected,
    workerPid: initialCapabilities.workerBridge.workerPid,
    socketActivation: initialCapabilities.workerBridge.socketActivation,
    podmanBinary: initialCapabilities.podmanBinary,
    podmanVersion: initialCapabilities.podmanVersion,
    rootless: initialCapabilities.rootless,
    graphRoot: initialCapabilities.graphRoot,
    runRoot: initialCapabilities.runRoot,
    storageDriver: initialCapabilities.storageDriver,
    cgroupVersion: initialCapabilities.cgroupVersion,
    baseImageName: sanitize(initialCapabilities.baseImageName, 320),
    baseImagePresent: initialCapabilities.baseImagePresent,
    failureReasons: initialCapabilities.failureReasons.slice(0, 12).map(reason => ({
      code: sanitize(reason.code, 80), message: sanitize(reason.message, 800),
      ...(Number.isInteger(reason.exitCode) || reason.exitCode === null ? { exitCode: reason.exitCode } : {}),
    })),
  });
  assert.equal(initialCapabilities.workerBridge.connected, true);
  if (expectSocket) assert.equal(initialCapabilities.workerBridge.socketActivation, true);
  const workerPid = initialCapabilities.workerBridge.workerPid;
  assert.ok(Number.isInteger(workerPid) && workerPid > 1);
  const running = snapshot(systemSystemctl, unitName);
  diagnostic("activation-properties", { beforeDelegate: before.Delegate ?? null, runningDelegate: running.Delegate ?? null,
    socket: collectDiagnostic(() => snapshot(systemSystemctl, workerSocket)) });
  await verifyRunningWorker("after-activation", running, workerUid, workerPid);
  const workerEnvironment = await procDiagnostic(async () => {
    const entries = (await readFile("/proc/" + workerPid + "/environ", "utf8")).split("\0");
    const allowed = [...podmanPathKeys, "DBUS_SESSION_BUS_ADDRESS"];
    const env = Object.fromEntries(entries.filter(entry => allowed.some(key => entry.startsWith(key + "=")))
      .map(entry => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
    return podmanEnvironmentSummary(env, sanitize);
  });
  diagnostic("worker-podman-environment", { environment: workerEnvironment, graphRoot, runRoot,
    process: await processView(workerPid, paths), pause: await pauseState(xdg, runRoot) });
  if (order === "worker-first") directOK = await directPodmanProbe(directEnv, graphRoot, runRoot, sanitize, false);
  assertPodmanProbe(initialCapabilities, probeOnly);
  assert.equal(initialCapabilities.baseImageName, baseImage, "Worker and Core must use the same CI image tag");
  if (probeOnly && process.env.STARDUST_CI_CROSS_ACCOUNT_ROOT) {
    const { STARDUST_CI_CROSS_ACCOUNT_VERIFIER: coreVerifier, STARDUST_CI_CROSS_ACCOUNT_UID: coreUid } = process.env;
    assert.ok(isAbsolute(coreVerifier ?? ""), "Cross-account probe requires the preflighted verifier");
    const output = systemCommand("sudo", ["-n", "-u", "stardust-ci-core", "--",
      "/usr/bin/env", "STARDUST_SANDBOX_BASE_IMAGE=" + baseImage, process.execPath,
      "--experimental-sqlite", coreVerifier, "--cross-account-client",
      process.env.STARDUST_CI_CROSS_ACCOUNT_ROOT, socketPath, tokenFilePath], "/");
    const core = JSON.parse(output.split("\n").at(-1));
    assert.ok(core.uid > 0 && core.uid !== workerUid, "IPC client must be a distinct unprivileged account");
    assert.equal(core.uid, Number(coreUid), "IPC client UID must match the preflighted Core account");
    assert.equal(core.connected, true, "Core account failed Worker IPC authentication");
    assert.equal(core.activation, true);
    assert.equal(core.workerPid, workerPid);
    assert.equal(core.baseImageName, baseImage, "Cross-account Core must probe the same CI image");
    diagnostic("cross-account-rpc", core);
    // Run a separate unit so systemd's ExecStartPre cleanup cannot kill a
    // rootless pause process before the actual socket-activated Worker starts.
    systemCommand("sudo", ["-n", "systemd-run", "--wait", "--pipe", "--collect",
      "--uid=" + workerUid, "--gid=" + process.getgid(), "--property=PrivateTmp=yes",
      "--property=Delegate=cpu memory pids", "/usr/bin/env", "-i",
      ...Object.entries(directEnv).map(([key, value]) => key + "=" + value),
      initialCapabilities.podmanBinary, "--events-backend=file", "--syslog=false",
      "--root", graphRoot, "--runroot", runRoot, "--cgroup-manager=cgroupfs", "unshare", "/usr/bin/true"]);
    diagnostic("system-rootless-unshare", { uid: workerUid, exitCode: 0 });
  }
  if (probeOnly) {
    assert.equal(initialCapabilities.graphRoot, graphRoot, "Worker must use the isolated graphroot");
    assert.equal(initialCapabilities.runRoot, runRoot, "Worker must use the isolated runroot");
    assert.ok(directOK, "Direct Rootless Podman control failed");
    console.log("Production system-unit Worker Podman probe passed");
    return;
  }

  setStage("verification-report");
  const rawReportStat = await lstat(selfCheckReportPath);
  assert.equal(rawReportStat.isFile(), true, "A–H report must be a regular file");
  assert.equal(rawReportStat.isSymbolicLink(), false, "A–H report must not be a symlink");
  assert.equal(rawReportStat.nlink, 1, "A–H report must not have additional hard links");
  assert.equal(rawReportStat.uid, Number(process.env.STARDUST_SANDBOX_TEST_REPORT_UID ?? process.getuid()), "A–H report must belong to the current Core test account");
  assert.equal(rawReportStat.mode & 0o777, 0o600, "A–H report must retain private Core permissions");
  const rawReport = JSON.parse(await readFile(selfCheckReportPath, "utf8"));
  assert.equal(rawReport.overallPassed, true, "Worker unit acceptance requires a successful real A–H self-check report");
  assert.equal(rawReport.baseImage, baseImage, "A–H report must attest the CI base image tag");
  if (ci) assert.ok(rawReport.baseImageId, "A–H report must attest the built OCI image ID");
  if (rawReport.baseImageId) {
    assert.equal(rawReport.baseImageId, initialCapabilities.baseImageId, "A–H report and Worker must identify the same OCI image");
  }
  const baseImageId = rawReport.baseImageId ?? initialCapabilities.baseImageId ?? null;
  assert.deepEqual(
    rawReport.scenarios?.map(scenario => scenario.id),
    ["A", "B", "C", "D", "E", "F", "G", "H"],
    "Worker unit acceptance requires the complete ordered A–H scenario set",
  );
  assert.ok(rawReport.scenarios.every(scenario => scenario.passed === true));
  const installationId = await client.ensureInstallationId();
  await mkdir(coreDataRoot, { recursive: true, mode: 0o700 });
  const reportPath = client.verificationReportFilePath;
  const report = {
    ...rawReport,
    baseImageId,
    podmanVersion: initialCapabilities.podmanVersion ?? rawReport.podmanVersion,
    capabilities: {
      ...rawReport.capabilities,
      ...initialCapabilities,
      diskProtection: {
        ...rawReport.capabilities?.diskProtection,
        ...initialCapabilities.diskProtection,
      },
    },
    environmentIdentity: {
      installationId,
      baseImageId,
      podmanVersion: initialCapabilities.podmanVersion ?? rawReport.podmanVersion ?? null,
      runtimeUid: workerUid,
      subuidRange: null,
      subgidRange: null,
      storageDriver: initialCapabilities.storageDriver ?? null,
      cgroupVersion: initialCapabilities.cgroupVersion ?? "v2",
      storageMode,
      graphRootDev: initialCapabilities.diskProtection.graphRootDev ?? null,
    },
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await chmod(reportPath, 0o600);
  const reportStat = await lstat(reportPath);
  assert.equal(reportStat.isFile(), true);
  assert.equal(reportStat.isSymbolicLink(), false);
  assert.equal(reportStat.mode & 0o777, 0o600);
  assert.equal(await lstat(`${runtimeRoot}/worker-state/sandbox-verification-report.json`).then(() => true, () => false), false);

  const capabilities = await client.probe({ mode: "lightweight", signal });
  const { inspectVerificationReportFile } = await import(new URL("../../sandbox-worker-protocol.js", import.meta.url).href);
  const envelope = await inspectVerificationReportFile(reportPath);
  const verification = evaluateSandboxVerificationState({
    ...envelope,
    selfCheckRunning: false,
    current: {
      runtimeInstalled: capabilities.podmanInstalled,
      installationId,
      baseImage,
      baseImagePresent: capabilities.baseImagePresent,
      baseImageId: capabilities.baseImageId ?? null,
      podmanVersion: capabilities.podmanVersion,
      runtimeUid: capabilities.runtimeUser.uid,
      storageDriver: capabilities.storageDriver,
      cgroupVersion: capabilities.cgroupVersion,
      dedicatedVolumeMounted: capabilities.diskProtection.dedicatedVolumeMounted,
      graphRootDev: capabilities.diskProtection.graphRootDev ?? null,
    },
  });
  const sanitizeItem = ({ code, message, exitCode }) => ({
    code: sanitize(code, 80), message: sanitize(message, 800),
    ...(Number.isInteger(exitCode) || exitCode === null ? { exitCode } : {}),
  });
  diagnostic("verification-admission", {
    status: capabilities.status,
    probeMode: capabilities.probeMode,
    warnings: capabilities.warnings.map(sanitizeItem),
    failureReasons: capabilities.failureReasons.map(sanitizeItem),
    image: {
      expectedTag: sanitize(baseImage),
      workerTag: sanitize(capabilities.baseImageName),
      reportTag: sanitize(rawReport.baseImage),
      present: capabilities.baseImagePresent,
      workerIdMatchesReport: (capabilities.baseImageId ?? null) === baseImageId,
    },
    diskProtection: { ...capabilities.diskProtection, detail: sanitize(capabilities.diskProtection.detail, 800) },
    resourceControls: {
      cgroupVersion: capabilities.cgroupVersion,
      controllers: capabilities.cgroupControllers.map(name => sanitize(name, 80)),
      delegated: capabilities.systemdCompatibility.cgroupDelegated,
      cpuLimit: capabilities.cpuLimitAvailable,
      memoryLimit: capabilities.memoryLimitAvailable,
      pidsLimit: capabilities.pidsLimitAvailable,
      freezeResume: capabilities.freezeResumeAvailable,
      readonlyMount: capabilities.readonlyMountAvailable,
      networkIsolation: capabilities.networkIsolationAvailable,
      persistence: capabilities.persistenceAvailable,
    },
    verificationReport: {
      present: envelope.reportFilePresent,
      status: verification.status,
      provenanceTrusted: verification.provenanceTrusted,
      provenanceError: verification.provenanceError ? sanitize(verification.provenanceError, 800) : null,
      staleReasons: verification.staleReasons.map(reason => sanitize(reason, 800)),
    },
  });
  assert.equal(capabilities.baseImageName, baseImage);
  assert.equal(capabilities.baseImageId ?? null, baseImageId);
  assert.equal(capabilities.status, "available");
  assert.equal(capabilities.probeMode, "verified");
  assert.equal(capabilities.workerBridge.connected, true);

  await verifyRunningWorker("verified-worker", snapshot(systemSystemctl, unitName), workerUid, capabilities.workerBridge.workerPid);

  const { inspectWorkerContainerCgroup } = await import(new URL("../../sandbox-worker-cgroup.js", import.meta.url).href);
  const sandboxId = `sbx-unit-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const resources = { cpus: 0.5, memoryBytes: 160 * 1024 ** 2, pidsLimit: 80 };
  async function verifyContainerCgroup(stage, expectedFrozen, original) {
    const state = await client.inspect(sandboxId, { signal });
    assert.equal(state.state, expectedFrozen === "1" ? "frozen" : "running");
    if (original) {
      assert.equal(state.pid, original.pid, "Freeze and resume must preserve the container init PID");
      assert.equal(state.containerId, original.containerId);
    }
    const deadline = Date.now() + 5_000;
    let kernel;
    do {
      kernel = await inspectWorkerContainerCgroup(state.pid, state.containerId, resources);
      if (kernel.freeze === expectedFrozen && kernel.frozen === expectedFrozen) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline && !signal.aborted);
    diagnostic(stage, { pid: state.pid, ...kernel });
    assert.equal(kernel.freeze, expectedFrozen, "cgroup.freeze must match the requested state");
    assert.equal(kernel.frozen, expectedFrozen, "cgroup.events must confirm the freezer transition");
    if (original) assert.equal(kernel.path, original.path);
    return { pid: state.pid, containerId: state.containerId, path: kernel.path };
  }
  let created = false;
  let lifecycleFailure;
  try {
    setStage("create-exec");
    created = true;
    await client.create({ id: sandboxId, displayName: "systemd delegated Worker acceptance", networkMode: "none", resources, signal });
    await client.start(sandboxId, { signal });
    setStage("container-cgroup-limits");
    const started = await verifyContainerCgroup("container-cgroup-running", "0");
    const firstExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(firstExec.exitCode, 0);

    setStage("freeze-wake");
    await client.freeze(sandboxId, { signal });
    await verifyContainerCgroup("container-cgroup-frozen", "1", started);
    await client.resume(sandboxId, { signal });
    await verifyContainerCgroup("container-cgroup-resumed", "0", started);
    const resumedExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(resumedExec.exitCode, 0);

    setStage("restart");
    controlSystemctl("restart", unitName);
    const { unit, bridge } = await waitForRestart(client, capabilities.workerBridge.workerPid, signal);
    if (expectSocket) assert.equal(bridge.socketActivation, true);
    await verifyRunningWorker("after-restart", unit, workerUid, bridge.workerPid);
    setStage("restart-exec-destroy");
    await client.start(sandboxId, { signal });
    const restarted = await verifyContainerCgroup("container-cgroup-restarted", "0");
    assert.equal(restarted.containerId, started.containerId, "Worker restart must preserve the container");
    const restartExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(restartExec.exitCode, 0);
    const coreUnit = process.env.STARDUST_CI_CORE_UNIT;
    if (coreUnit) {
      assert.equal(coreUnit, "stardust-ci-core.service");
      setStage("core-stop-reconnect");
      controlSystemctl("stop", coreUnit);
      try {
        for (let i = 0; i < 120 && snapshot(systemSystemctl, workerSocket).ActiveState !== "inactive"; i++) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        for (let i = 0; i < 120 && snapshot(systemSystemctl, workerUnit).ActiveState !== "inactive"; i++) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assert.equal(snapshot(systemSystemctl, workerSocket).ActiveState, "inactive");
        assert.equal(snapshot(systemSystemctl, workerUnit).ActiveState, "inactive");
        assert.equal(snapshot(systemSystemctl, workerUnit).MainPID, "0");
        await assert.rejects(lstat(socketPath), { code: "ENOENT" });
      } finally {
        controlSystemctl("start", coreUnit);
      }
      await waitForRestart(client, bridge.workerPid, signal);
      const stopped = await client.inspect(sandboxId, { signal });
      assert.equal(stopped.state, "stopped", "Core stop must converge the live container without deleting it");
    }
    const beforeIdle = snapshot(systemSystemctl, workerUnit);
    await client.destroy(sandboxId, { signal });
    created = false;
    await assert.rejects(lstat(cgroupMount + started.path), { code: "ENOENT" });
    if (coreUnit) {
      setStage("idle-reconnect");
      for (let i = 0; i < 80 && snapshot(systemSystemctl, workerUnit).ActiveState !== "inactive"; i++) {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      assert.equal(snapshot(systemSystemctl, workerUnit).ActiveState, "inactive", "Idle Worker did not exit");
      assert.equal(snapshot(systemSystemctl, workerSocket).SubState, "listening");
      const idle = await waitForRestart(client, Number(beforeIdle.MainPID), signal);
      assert.equal(idle.bridge.socketActivation, true);
      await verifyRunningWorker("after-idle", idle.unit, workerUid, idle.bridge.workerPid);
    }
    console.log("Production system-unit Worker acceptance passed: create, exec, freeze, wake, restart, exec, destroy.");
  } catch (error) {
    lifecycleFailure = error;
    throw error;
  } finally {
    if (created) {
      try {
        await client.destroy(sandboxId, { signal: AbortSignal.timeout(15_000) });
      } catch (error) {
        if (!lifecycleFailure) throw error;
        diagnostic("cleanup-failed", { error: error.message });
      }
    }
  }
}

async function waitForRestart(client, previousPid, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  let last;
  for (let attempt = 0; attempt < 20 && !deadline.aborted; attempt++) {
    const { status, workerBridge: bridge } = await client.probe({ mode: "lightweight", signal: deadline });
    const unit = snapshot(systemSystemctl, workerUnit);
    last = { status, connected: bridge.connected, workerPid: bridge.workerPid, unit };
    if (bridge.connected && status === "available" && bridge.workerPid !== previousPid &&
        unit.ActiveState === "active" && Number(unit.MainPID) === bridge.workerPid) return { unit, bridge };
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  diagnostic("restart-not-ready", { last });
  throw new Error("A new, verified Worker did not become ready after systemd restart");
}
