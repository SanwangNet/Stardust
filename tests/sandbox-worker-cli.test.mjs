// @ts-check
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/**
 * @typedef {typeof import("../apps/server/src/sandbox-runtime.js")} SandboxRuntimeModule
 * @typedef {typeof import("../apps/server/src/podman-runtime.js")} PodmanRuntimeModule
 * @typedef {typeof import("../apps/server/src/sandbox-worker.js")} SandboxWorkerModule
 * @typedef {typeof import("../apps/server/src/sandbox-worker-client.js")} SandboxWorkerClientModule
 * @typedef {typeof import("../apps/server/src/storage-service.js")} StorageServiceModule
 * @typedef {typeof import("../apps/server/src/logger.js")} LoggerModule
 * @typedef {typeof import("../scripts/sandbox/verify-linux-runtime.mjs")} VerifyLinuxRuntimeModule
 * @typedef {import("../apps/server/src/podman-runtime.js").HostProbeInspector} HostProbeInspector
 * @typedef {import("../apps/server/src/podman-runtime.js").PodmanCommandRunner} PodmanCommandRunner
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxErrorCode} SandboxErrorCode
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxVerificationReport} SandboxVerificationReport
 */

/**
 * @typedef {{
 *   calls: string[][];
 *   containers: Record<string, { running: boolean; paused: boolean; everStarted: boolean; labels: Record<string, string>; image?: string }>;
 *   volumes: Record<string, Record<string, string>>;
 *   images?: Record<string, Record<string, string>>;
 * }} FakePodmanState
 */

const TEST_RELEASE_SHA = "c0ffee1234567890abcdef1234567890abcdef12";

/**
 * @param {string} [prefix]
 * @returns {string}
 */
function makeTempDir(prefix = "stardust-wcli-") {
  const base = process.platform === "linux" && existsSync("/tmp") ? "/tmp" : tmpdir();
  return realpathSync(mkdtempSync(join(base, prefix)));
}

/**
 * @param {string} dir
 */
function safeRm(dir) {
  const allowedRoots = [realpathSync(tmpdir())];
  if (process.platform === "linux" && existsSync("/tmp")) {
    allowedRoots.push(realpathSync("/tmp"));
  }
  const inside = allowedRoots.some((r) => {
    const rel = relative(r, dir);
    return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
  assert.ok(inside, `Refusing to remove directory outside temp root: ${dir}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

/**
 * @param {string} modulePath
 * @returns {Promise<SandboxWorkerModule>}
 */
async function importStagedWorkerModule(modulePath) {
  return /** @type {SandboxWorkerModule} */ (await import(pathToFileURL(modulePath).href));
}

/**
 * @param {string} modulePath
 * @returns {Promise<SandboxWorkerClientModule>}
 */
async function importStagedWorkerClientModule(modulePath) {
  return /** @type {SandboxWorkerClientModule} */ (await import(pathToFileURL(modulePath).href));
}

/**
 * @param {unknown} err
 * @param {SandboxErrorCode} expectedCode
 * @param {number} [expectedStatus]
 * @returns {boolean}
 */
function isSandboxErrorWithCode(err, expectedCode, expectedStatus) {
  if (!err || typeof err !== "object") return false;
  const candidate = /** @type {{ name?: unknown; code?: unknown; status?: unknown }} */ (err);
  if (candidate.code !== expectedCode) return false;
  if (expectedStatus !== undefined && candidate.status !== expectedStatus) return false;
  return true;
}

/**
 * Constructs a real production-shaped release tree:
 *   <base>/releases/<sha>/apps/server/dist/...
 *   <base>/releases/<sha>/lifecycle/...
 *   <base>/releases/<sha>/version.json
 *   <base>/current -> releases/<sha> (relative directory symlink)
 *
 * @param {string} baseDir
 * @param {string} [sha]
 */
function stageReleaseLayoutWithCurrentSymlink(baseDir, sha = TEST_RELEASE_SHA) {
  const repoRoot = process.cwd();
  const releaseDir = join(baseDir, "releases", sha);
  mkdirSync(join(releaseDir, "apps", "server"), { recursive: true, mode: 0o755 });
  mkdirSync(join(releaseDir, "lifecycle"), { recursive: true, mode: 0o755 });

  cpSync(join(repoRoot, "apps", "server", "dist"), join(releaseDir, "apps", "server", "dist"), {
    recursive: true,
  });
  mkdirSync(join(releaseDir, "apps", "server", "dist", "sandbox", "scripts"), { recursive: true, mode: 0o755 });
  cpSync(
    join(repoRoot, "scripts", "sandbox", "verify-linux-runtime.mjs"),
    join(releaseDir, "apps", "server", "dist", "sandbox", "scripts", "verify-linux-runtime.mjs"),
  );
  cpSync(join(repoRoot, "scripts", "lifecycle"), join(releaseDir, "lifecycle"), {
    recursive: true,
  });
  cpSync(join(repoRoot, "package.json"), join(releaseDir, "package.json"));
  writeFileSync(
    join(releaseDir, "version.json"),
    `${JSON.stringify(
      {
        format: 1,
        sha,
        sequence: 38,
        version: "0.1.0",
        dataFormat: 2,
        platform: "linux-x64",
        node: 24,
        manager: 1,
      },
      null,
      2,
    )}\n`,
    { mode: 0o644 },
  );

  // Link node_modules into releaseDir so external runtime dependencies resolve identically to /opt/stardust/releases/<sha>
  const targetNodeModules = join(releaseDir, "node_modules");
  try {
    symlinkSync(join(repoRoot, "node_modules"), targetNodeModules, "dir");
  } catch {
    cpSync(join(repoRoot, "node_modules"), targetNodeModules, { recursive: true });
  }

  const currentLink = join(baseDir, "current");
  symlinkSync(`releases/${sha}`, currentLink, "dir");
  assert.equal(lstatSync(currentLink).isSymbolicLink(), true, "current must be a real symbolic link");

  const workerViaCurrent = join(currentLink, "apps", "server", "dist", "sandbox-worker.js");
  const workerViaReal = join(releaseDir, "apps", "server", "dist", "sandbox-worker.js");
  assert.notEqual(
    resolve(workerViaCurrent),
    realpathSync(workerViaCurrent),
    "Symlink path and realpath must differ to reproduce /opt/stardust/current -> releases/<sha>",
  );
  assert.equal(realpathSync(workerViaCurrent), realpathSync(workerViaReal));

  return {
    releaseDir,
    currentLink,
    workerViaCurrent,
    workerViaReal,
    runtimeViaCurrent: join(currentLink, "apps", "server", "dist", "sandbox-runtime.js"),
    clientViaCurrent: join(currentLink, "apps", "server", "dist", "sandbox-worker-client.js"),
    podmanViaCurrent: join(currentLink, "apps", "server", "dist", "podman-runtime.js"),
    storageViaCurrent: join(currentLink, "apps", "server", "dist", "storage-service.js"),
    loggerViaCurrent: join(currentLink, "apps", "server", "dist", "logger.js"),
    verifyViaCurrent: join(currentLink, "apps", "server", "dist", "sandbox", "scripts", "verify-linux-runtime.mjs"),
    manageViaCurrent: join(currentLink, "lifecycle", "manage.mjs"),
    runningPortViaCurrent: join(currentLink, "lifecycle", "running-port.mjs"),
  };
}

/**
 * @param {string} workDir
 * @param {string} runtimeRoot
 */
function createFakePodmanExecutable(workDir, runtimeRoot) {
  const binDir = join(workDir, "fake-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const statePath = join(workDir, "fake-podman-state.json");
  const controlPath = join(workDir, "fake-podman-control.json");
  writeFileSync(
    statePath,
    JSON.stringify({ calls: [], containers: {}, volumes: {}, images: {} }, null, 2),
    { mode: 0o600 },
  );
  writeFileSync(
    controlPath,
    JSON.stringify({ failLs: false, failStop: false }, null, 2),
    { mode: 0o600 },
  );

  // NOTE: PodmanRuntime.buildCleanPodmanEnv() deliberately strips arbitrary process.env variables,
  // so stateFile, controlFile, and graphRoot MUST be embedded as literal constants in fake-podman-impl.mjs!
  const implPath = join(binDir, "fake-podman-impl.mjs");
  const scriptPath = join(binDir, "fake-podman");
  writeFileSync(
    implPath,
    `import { readFileSync, writeFileSync } from "node:fs";

const stateFile = ${JSON.stringify(statePath)};
const controlFile = ${JSON.stringify(controlPath)};
const graphRootPath = ${JSON.stringify(join(runtimeRoot, "graphroot"))};
const runRootPath = ${JSON.stringify(join(runtimeRoot, "runroot"))};

const argv = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const ctl = JSON.parse(readFileSync(controlFile, "utf8"));
state.calls.push(argv);

let i = 0;
while (i < argv.length && argv[i].startsWith("--") && argv[i] !== "--version") {
  if (argv[i] === "--root" || argv[i] === "--runroot" || argv[i] === "--cgroup-manager") i += 2;
  else i += 1;
}
const sub = argv.slice(i);
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));

if (sub[0] === "--version" || sub[0] === "version") {
  save();
  if (sub.includes("json")) {
    console.log(JSON.stringify({ Client: { Version: "5.4.2" } }));
  } else {
    console.log("podman version 5.4.2");
  }
  process.exit(0);
}

if (sub[0] === "info") {
  save();
  if (ctl.failInfo) {
    console.error("Error: cannot join rootless namespace\\nAuthorization: Bearer example-sensitive-value");
    process.exit(125);
  }
  console.log(JSON.stringify({
    host: {
      arch: "amd64",
      os: "linux",
      ociRuntime: { name: "crun" },
      cgroupVersion: "v2",
      cgroupControllers: ["cpu", "memory", "pids", "io"],
      security: { rootless: true },
      pasta: { executable: "/usr/bin/pasta" },
    },
    store: {
      graphDriverName: "overlay",
      graphRoot: graphRootPath,
      runRoot: runRootPath,
    },
    version: { Version: "5.4.2" },
  }));
  process.exit(0);
}

if (sub[0] === "build") {
  state.images = state.images ?? {};
  const tagIdx = sub.indexOf("--tag");
  const tag = tagIdx !== -1 && sub[tagIdx + 1] ? sub[tagIdx + 1] : "localhost/stardust-sandbox-base:debian13-s1";
  state.images[tag] = {};
  save();
  console.log("STEP 1/1: COMMIT " + tag);
  process.exit(0);
}

if (sub[0] === "image" && sub[1] === "exists") {
  save();
  process.exit(ctl.imageExistsExit ?? 0);
}

if (sub[0] === "image" && sub[1] === "inspect") {
  save();
  const imgName = sub[sub.length - 1];
  const snapLabels = state.images?.[imgName];
  if (imgName.includes("-rootfs-snap-") && !snapLabels) {
    console.error("Error: image not known: " + imgName);
    process.exit(125);
  }
  const fmtIdx = sub.indexOf("--format");
  const fmt = fmtIdx !== -1 ? sub[fmtIdx + 1] : "json";
  if (fmt && fmt !== "json") {
    console.log("sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff size=182000000");
    process.exit(0);
  }
  console.log(JSON.stringify([{
    Id: "sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
    Size: 182000000,
    ...(snapLabels ? { Labels: snapLabels, Config: { Labels: snapLabels } } : {}),
  }]));
  process.exit(0);
}

if (sub[0] === "image" && sub[1] === "rm") {
  const imgName = sub[sub.length - 1];
  if (state.images) delete state.images[imgName];
  save();
  console.log(imgName);
  process.exit(0);
}

if (sub[0] === "volume" && sub[1] === "inspect") {
  save();
  const vName = sub[sub.length - 1];
  const labels = state.volumes?.[vName];
  if (!labels) {
    console.error("Error: no such volume " + vName);
    process.exit(125);
  }
  console.log(JSON.stringify([{ Name: vName, Labels: labels }]));
  process.exit(0);
}

if (sub[0] === "volume" && sub[1] === "create") {
  const vName = sub[sub.length - 1];
  const labels = {};
  for (let k = 0; k < sub.length; k++) {
    if (sub[k] === "--label" && sub[k + 1]) {
      const eq = sub[k + 1].indexOf("=");
      if (eq !== -1) labels[sub[k + 1].slice(0, eq)] = sub[k + 1].slice(eq + 1);
      k++;
    }
  }
  state.volumes[vName] = labels;
  save();
  console.log(vName);
  process.exit(0);
}

if (sub[0] === "volume" && sub[1] === "rm") {
  const vName = sub[sub.length - 1];
  delete state.volumes[vName];
  save();
  console.log(vName);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "exists") {
  save();
  const cName = sub[sub.length - 1];
  process.exit(state.containers[cName] ? 0 : 1);
}

if (sub[0] === "container" && sub[1] === "ls") {
  save();
  if (ctl.failLs) {
    console.error("Error: database lock error");
    process.exit(125);
  }
  const requiredLabels = [];
  for (let k = 0; k < sub.length; k++) {
    if (sub[k] === "--filter" && sub[k + 1]?.startsWith("label=")) {
      const expr = sub[k + 1].slice("label=".length);
      const eq = expr.indexOf("=");
      if (eq !== -1) requiredLabels.push([expr.slice(0, eq), expr.slice(eq + 1)]);
      k++;
    }
  }
  const names = Object.keys(state.containers).filter((n) => {
    const lbls = state.containers[n]?.labels ?? {};
    return requiredLabels.every(([lk, lv]) => lbls[lk] === lv);
  });
  if (sub.includes("json")) {
    console.log(JSON.stringify(names.map((n) => ({
      Names: [n],
      State: state.containers[n].paused
        ? "paused"
        : state.containers[n].running
          ? "running"
          : state.containers[n].everStarted
            ? "exited"
            : "created",
      Labels: state.containers[n].labels,
    }))));
  } else {
    for (const n of names) console.log(n);
  }
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "create") {
  const nameIdx = sub.indexOf("--name");
  const cName = nameIdx !== -1 ? sub[nameIdx + 1] : "stardust-sbx-unknown";
  const labels = {};
  for (let k = 0; k < sub.length; k++) {
    if (sub[k] === "--label" && sub[k + 1]) {
      const eq = sub[k + 1].indexOf("=");
      if (eq !== -1) labels[sub[k + 1].slice(0, eq)] = sub[k + 1].slice(eq + 1);
      k++;
    }
  }
  const targetImage = sub[sub.length - 1];
  if (ctl.failWarmupCreate && cName.startsWith("stardust-image-warmup-")) {
    state.containers[cName] = { running: false, paused: false, everStarted: false, labels, image: targetImage };
    save();
    console.error("Error: simulated keep-id warmup failure");
    process.exit(125);
  }
  state.containers[cName] = { running: false, paused: false, everStarted: false, labels, image: targetImage };
  save();
  console.log("cid-" + cName);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "inspect") {
  save();
  const cName = sub[sub.length - 1];
  const entry = state.containers[cName];
  if (!entry) {
    console.error("Error: no such container " + cName);
    process.exit(125);
  }
  const status = entry.paused
    ? "paused"
    : entry.running
      ? "running"
      : entry.everStarted
        ? "exited"
        : "created";
  console.log(JSON.stringify([{
    Id: "cid-" + cName,
    Name: cName,
    Created: new Date().toISOString(),
    State: {
      Status: status,
      Running: Boolean(entry.running && !entry.paused),
      Paused: Boolean(entry.paused),
      Pid: entry.running || entry.paused ? 4242 : 0,
      ExitCode: 0,
      OOMKilled: false,
    },
    Config: {
      Image: entry.image || "localhost/stardust-sandbox-base:debian13-s1",
      Labels: entry.labels,
    },
    HostConfig: {
      NetworkMode: "none",
    },
  }]));
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "start") {
  const cName = sub[sub.length - 1];
  if (!state.containers[cName]) {
    save();
    console.error("Error: no such container " + cName);
    process.exit(125);
  }
  state.containers[cName].running = true;
  state.containers[cName].paused = false;
  state.containers[cName].everStarted = true;
  save();
  console.log(cName);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "pause") {
  const cName = sub[sub.length - 1];
  if (!state.containers[cName] || (!state.containers[cName].running && !state.containers[cName].paused)) {
    save();
    console.error("Error: container " + cName + " is not running");
    process.exit(125);
  }
  state.containers[cName].running = false;
  state.containers[cName].paused = true;
  save();
  console.log(cName);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "unpause") {
  const cName = sub[sub.length - 1];
  if (!state.containers[cName]) {
    save();
    console.error("Error: no such container " + cName);
    process.exit(125);
  }
  state.containers[cName].running = true;
  state.containers[cName].paused = false;
  save();
  console.log(cName);
  process.exit(0);
}

if (sub[0] === "container" && (sub[1] === "stop" || sub[1] === "kill")) {
  const cName = sub[sub.length - 1];
  if (ctl.failStop) {
    save();
    console.error("Error: permission denied stopping container");
    process.exit(125);
  }
  if (state.containers[cName]) {
    state.containers[cName].running = false;
    state.containers[cName].paused = false;
  }
  save();
  console.log(cName);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "commit") {
  const cName = sub[sub.length - 2];
  const snapImg = sub[sub.length - 1];
  if (!state.containers[cName]) {
    save();
    console.error("Error: no such container " + cName);
    process.exit(125);
  }
  const imgLabels = {};
  for (let k = 0; k < sub.length; k++) {
    if (sub[k] === "--change" && sub[k + 1]?.startsWith("LABEL ")) {
      const expr = sub[k + 1].slice("LABEL ".length);
      const eq = expr.indexOf("=");
      if (eq !== -1) imgLabels[expr.slice(0, eq)] = expr.slice(eq + 1);
      k++;
    }
  }
  state.images = state.images ?? {};
  state.images[snapImg] = imgLabels;
  save();
  console.log("sha256:snap-" + snapImg);
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "rename") {
  const oldName = sub[sub.length - 2];
  const newName = sub[sub.length - 1];
  if (!state.containers[oldName] || state.containers[newName]) {
    save();
    console.error("Error: cannot rename " + oldName + " -> " + newName);
    process.exit(125);
  }
  state.containers[newName] = state.containers[oldName];
  delete state.containers[oldName];
  save();
  process.exit(0);
}

if (sub[0] === "container" && sub[1] === "rm") {
  const cName = sub[sub.length - 1];
  if (!state.containers[cName] && !sub.includes("-f")) {
    save();
    console.error("Error: no such container " + cName);
    process.exit(125);
  }
  delete state.containers[cName];
  save();
  console.log(cName);
  process.exit(0);
}

save();
console.error("Unhandled fake-podman subcommand: " + JSON.stringify(sub));
process.exit(99);
`,
    { mode: 0o640 },
  );
  writeFileSync(
    scriptPath,
    `#!/bin/sh\nexec "${process.execPath}" "${implPath}" "$@"\n`,
    { mode: 0o750 },
  );
  chmodSync(scriptPath, 0o750);
  return { scriptPath, implPath, statePath, controlPath };
}

/**
 * @param {string} workDir
 */
function makeCrossPlatformTestIpcEndpoint(workDir) {
  if (process.platform === "win32") {
    return {
      socketPath: `\\\\.\\pipe\\stardust-wcli-${process.pid}-${randomUUID()}`,
      allowWindowsNamedPipeForTest: true,
    };
  }
  const ipcDir = join(workDir, "xplat-ipc");
  mkdirSync(ipcDir, { recursive: true, mode: 0o750 });
  return {
    socketPath: join(ipcDir, "worker.sock"),
    allowWindowsNamedPipeForTest: false,
  };
}

/**
 * @param {string} fakePodmanImplPath
 * @param {string} runtimeRoot
 * @returns {HostProbeInspector}
 */
function createSimulatedLinuxHostInspector(fakePodmanImplPath, runtimeRoot) {
  return {
    platform: "linux",
    arch: "x64",
    getUid: () => 1001,
    getGid: () => 1001,
    getUsername: () => "stardust-sandbox",
    getHomeDir: () => join(runtimeRoot, "home"),
    getXdgRuntimeDir: () => "/run/user/1001",
    resolveBinary: async (candidates) => {
      if (candidates.includes(fakePodmanImplPath)) return fakePodmanImplPath;
      if (candidates.some((c) => c.endsWith("/newuidmap"))) return "/usr/bin/newuidmap";
      if (candidates.some((c) => c.endsWith("/newgidmap"))) return "/usr/bin/newgidmap";
      return null;
    },
    readTextIfExists: async (filePath) => {
      const norm = filePath.replaceAll("\\", "/");
      if (norm === "/proc/self/status") return "Name:\tnode\nCapBnd:\t000001ffffffffff\n";
      if (norm === "/etc/subuid" || norm === "/etc/subgid") return "stardust-sandbox:100000:65536\n";
      if (norm === "/sys/fs/cgroup/cgroup.controllers" || norm.endsWith("/cgroup.controllers")) {
        return "cpu memory pids io\n";
      }
      if (norm === "/proc/self/cgroup") {
        return "0::/user.slice/user-1001.slice/stardust-sandbox-worker.service\n";
      }
      if (norm.endsWith("/cgroup.freeze")) return "0\n";
      if (norm === "/proc/sys/kernel/random/boot_id") {
        return "11111111-2222-4333-8444-555555555555\n";
      }
      return null;
    },
    pathReadableWritable: async () => ({ exists: true, writable: true }),
    statfsBytes: async () => ({
      totalBytes: 20 * 1024 ** 3,
      freeBytes: 15 * 1024 ** 3,
      availableBytes: 15 * 1024 ** 3,
    }),
    statDeviceId: async (targetPath) => (resolve(targetPath).startsWith(resolve(runtimeRoot)) ? 202 : 101),
    inspectVolumeBacking: async () => ({ backingType: "dedicated_block_device", verified: true }),
    computeDirectoryBytesBounded: async () => 4096,
  };
}

/**
 * Spawns `fake-podman-impl.mjs` via `process.execPath` so the exact Mock Podman CLI parser,
 * label filters, container states, JSON payloads, and exit codes execute identically on Windows and Linux.
 *
 * @returns {PodmanCommandRunner}
 */
function createRealProcessFakePodmanRunner() {
  return async (executable, argv, options) => {
    const res = spawnSync(process.execPath, [executable, ...argv], {
      env: { ...options.env },
      input: options.stdin,
      timeout: options.timeoutMs,
      maxBuffer: Math.max(options.maxOutputBytes * 4, 1024 * 1024),
    });
    const stdoutBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
    const stderrBuf = Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr ?? "");
    options.onStdoutChunk?.(stdoutBuf);
    options.onStderrChunk?.(stderrBuf);
    return {
      exitCode: res.status,
      signalName: res.signal,
      stdout: stdoutBuf,
      stderr: stderrBuf,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: res.error?.name === "ETIMEDOUT",
      cancelled: Boolean(options.signal?.aborted),
      ...(res.error && "code" in res.error && typeof res.error.code === "string"
        ? { spawnErrorCode: res.error.code }
        : {}),
    };
  };
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {import("node:child_process").SpawnOptions} options
 */
function spawnTrackedProcess(command, args, options) {
  const child = spawn(command, args, options);
  let stdout = "";
  let stderr = "";
  /** @type {Set<() => void>} */
  const dataWaiters = new Set();

  const notifyWaiters = () => {
    for (const check of [...dataWaiters]) {
      check();
    }
  };

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      notifyWaiters();
    });
  }
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      notifyWaiters();
    });
  }

  /** @type {{ code: number | null; signal: NodeJS.Signals | null } | null} */
  let settledExit = null;
  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code, signal) => {
      settledExit = { code, signal };
      notifyWaiters();
      resolveExit(settledExit);
    });
  });

  /**
   * @param {string | RegExp} needle
   * @param {number} [timeoutMs]
   * @returns {Promise<string>}
   */
  function waitForStdout(needle, timeoutMs = 10_000) {
    const matches = () => (typeof needle === "string" ? stdout.includes(needle) : needle.test(stdout));
    if (matches()) return Promise.resolve(stdout);
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        dataWaiters.delete(check);
        rejectWait(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for stdout ${String(needle)} (stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`,
          ),
        );
      }, timeoutMs);

      function check() {
        if (matches()) {
          clearTimeout(timer);
          dataWaiters.delete(check);
          resolveWait(stdout);
          return;
        }
        if (settledExit !== null || child.exitCode !== null || child.signalCode !== null) {
          clearTimeout(timer);
          dataWaiters.delete(check);
          rejectWait(
            new Error(
              `Process exited prematurely (code=${child.exitCode}, signal=${child.signalCode}) before stdout ${String(needle)} (stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`,
            ),
          );
        }
      }

      dataWaiters.add(check);
      check();
    });
  }

  /**
   * @param {number} [timeoutMs]
   * @returns {Promise<{ code: number | null; signal: NodeJS.Signals | null }>}
   */
  function waitForExit(timeoutMs = 10_000) {
    if (settledExit !== null) return Promise.resolve(settledExit);
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        rejectWait(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for process exit (pid=${child.pid}, stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`,
          ),
        );
      }, timeoutMs);
      exitPromise.then(
        (res) => {
          clearTimeout(timer);
          resolveWait(/** @type {{ code: number | null; signal: NodeJS.Signals | null }} */ (res));
        },
        (err) => {
          clearTimeout(timer);
          rejectWait(err);
        },
      );
    });
  }

  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    waitForStdout,
    waitForExit,
  };
}

test("1. Symlinked release CLI entrypoint recognition (current -> releases/<sha>), module import side-effect isolation, and sibling lifecycle scripts", async (t) => {
  const baseDir = makeTempDir("stardust-cli-entry-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);

  // 1.1 Importing sandbox-worker.js as an ordinary module (via current symlink & via realpath) MUST NOT execute CLI or exit
  for (const modPath of [staged.workerViaCurrent, staged.workerViaReal]) {
    const importRes = spawnSync(
      process.execPath,
      [
        "--experimental-sqlite",
        "--input-type=module",
        "-e",
        'const m = await import(process.argv[1]); console.log(JSON.stringify({ hasServer: typeof m.SandboxWorkerServer === "function", hasHelper: typeof m.isExecutedAsMainModule === "function" }));',
        pathToFileURL(modPath).href,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(importRes.status, 0, `Module import failed: ${importRes.stderr}`);
    assert.doesNotMatch(importRes.stdout, /\[Stardust Sandbox Worker\]/, "Importing must have zero CLI side effects");
    assert.doesNotMatch(importRes.stderr, /\[Stardust Sandbox Worker\]/, "Importing must have zero CLI error output");
    assert.deepEqual(JSON.parse(importRes.stdout.trim()), { hasServer: true, hasHelper: true });
  }

  // 1.2 Direct unit verification of `isExecutedAsMainModule` (both Node 24+ `import.meta.main` and `realpathSync` fallback)
  const workerMod = await importStagedWorkerModule(staged.workerViaCurrent);
  const realUrl = pathToFileURL(staged.workerViaReal).href;
  const makeMeta = (/** @type {boolean | undefined} */ mainVal) =>
    /** @type {ImportMeta & { main?: unknown }} */ (
      mainVal === undefined ? { url: realUrl } : { url: realUrl, main: mainVal }
    );
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(true), staged.workerViaCurrent, []), true);
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(false), staged.workerViaCurrent, []), false);
  // Fallback path when `meta.main` is undefined: resolves symlink on both sides
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(undefined), staged.workerViaCurrent, []), true);
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(undefined), staged.workerViaReal, []), true);
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(undefined), staged.manageViaCurrent, []), false);
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(undefined), staged.workerViaCurrent, ["-e"]), false);
  assert.equal(workerMod.isExecutedAsMainModule(makeMeta(undefined), undefined, []), false);

  // 1.3 Executing sandbox-worker.js via `current -> releases/<sha>` symlink MUST enter CLI and fail non-zero on invalid arg
  for (const targetBin of [staged.workerViaCurrent, staged.workerViaReal]) {
    const badArgRes = spawnSync(
      process.execPath,
      ["--experimental-sqlite", targetBin, "--invalid-worker-flag"],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(badArgRes.status, 0, "Invalid CLI flag must exit non-zero (never silently skip CLI!)");
    assert.equal(badArgRes.status, 1);
    assert.match(badArgRes.stderr, /未知的 Worker 参数：--invalid-worker-flag/);
  }

  // On non-Linux hosts, invoking via `current` symlink without args must also enter CLI and hit the Linux platform guard (status 1, never silent status 0)
  if (process.platform !== "linux") {
    const nonLinuxRes = spawnSync(process.execPath, ["--experimental-sqlite", staged.workerViaCurrent], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(nonLinuxRes.status, 1, "Must enter CLI via symlink and reject non-Linux host with exit code 1");
    assert.match(nonLinuxRes.stderr, /仅支持在 Linux 环境中运行/);
  }

  // 1.4 Sibling deployment scripts (`running-port.mjs` and `manage.mjs`) also enter CLI via `current` symlink and have zero import side effects
  const rpImport = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'const m = await import(process.argv[1]); console.log(typeof m.endpointsForProcess);',
      pathToFileURL(staged.runningPortViaCurrent).href,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(rpImport.status, 0);
  assert.equal(rpImport.stdout.trim(), "function");

  const rpCli = spawnSync(process.execPath, [staged.runningPortViaCurrent, "--bad-arg"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(rpCli.status, 2, "running-port.mjs invoked via symlink must enter CLI and return exit code 2 on bad args");

  const manageCli = spawnSync(process.execPath, [staged.manageViaCurrent], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.notEqual(manageCli.status, 0, "manage.mjs invoked via symlink without root/operation must reject non-zero");
  assert.match(manageCli.stderr, /LOCAL_ROOT_REQUIRED/);

  // 1.5 Listen endpoint error classification regression matrix (TCP addresses, ports, URLs vs invalid Unix Socket paths & Windows test pipe)
  const endpointRtRoot = join(baseDir, "endpoint-rt");
  mkdirSync(endpointRtRoot, { recursive: true, mode: 0o700 });
  const dummyToken = "0123456789abcdef".repeat(4);

  const tcpForbiddenEndpoints = [
    "127.0.0.1:2375",
    "0.0.0.0:9000",
    "localhost:2375",
    "[::1]:2375",
    "::1",
    ":2375",
    "127.0.0.1",
    "0.0.0.0",
    "2375",
    "8080",
    "http://127.0.0.1:2375",
    "https://example.com/worker.sock",
    "tcp://0.0.0.0:2375",
    "ws://localhost:8080/ipc",
    "/tmp/host:2375",
  ];
  for (const badTcp of tcpForbiddenEndpoints) {
    assert.throws(
      () =>
        new workerMod.SandboxWorkerServer({
          socketPath: badTcp,
          authToken: dummyToken,
          sandboxRuntimeRoot: endpointRtRoot,
        }),
      { message: "TCP_LISTEN_FORBIDDEN" },
      `Expected TCP_LISTEN_FORBIDDEN for endpoint ${JSON.stringify(badTcp)}`,
    );
  }

  const invalidUnixSocketEndpoints = [
    "",
    "   ",
    "worker.sock",
    "./ipc/worker.sock",
    "../worker.sock",
    "/tmp/bad\x00.sock",
    `/${"a".repeat(105)}.sock`,
    "\\\\.\\pipe\\stardust-disallowed-by-default",
  ];
  for (const badUnixPath of invalidUnixSocketEndpoints) {
    assert.throws(
      () =>
        new workerMod.SandboxWorkerServer({
          socketPath: badUnixPath,
          authToken: dummyToken,
          sandboxRuntimeRoot: endpointRtRoot,
        }),
      { message: "INVALID_UNIX_SOCKET_PATH" },
      `Expected INVALID_UNIX_SOCKET_PATH for endpoint ${JSON.stringify(badUnixPath)}`,
    );
  }

  if (process.platform === "win32") {
    const winPipeServer = new workerMod.SandboxWorkerServer({
      socketPath: "\\\\.\\pipe\\stardust-endpoint-classify-test",
      allowWindowsNamedPipeForTest: true,
      authToken: dummyToken,
      sandboxRuntimeRoot: endpointRtRoot,
    });
    assert.ok(winPipeServer);
  } else {
    assert.throws(
      () =>
        new workerMod.SandboxWorkerServer({
          socketPath: "\\\\.\\pipe\\stardust-win-only-pipe",
          allowWindowsNamedPipeForTest: true,
          authToken: dummyToken,
          sandboxRuntimeRoot: endpointRtRoot,
        }),
      { message: "INVALID_UNIX_SOCKET_PATH" },
    );
  }
});

test("2. Cross-platform Worker RPC, Runtime API, package boundary, and fake-podman lifecycle contract via current -> releases/<sha> symlink", async (t) => {
  const baseDir = makeTempDir("stardust-xplat-rpc-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir, TEST_RELEASE_SHA);
  const coreShared = join(baseDir, "shared");
  const storageRoot = join(coreShared, "storage");
  const runtimeRoot = join(baseDir, "runtime-root");
  const runRoot = join(baseDir, "runroot");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(storageRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });

  const { implPath: fakePodmanImpl, statePath: podmanStatePath, controlPath: podmanControlPath } =
    createFakePodmanExecutable(baseDir, runtimeRoot);

  const tokenValue = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const tokenFile = join(baseDir, "ipc.token");
  writeFileSync(tokenFile, `${tokenValue}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);

  const ipc = makeCrossPlatformTestIpcEndpoint(baseDir);
  const { SandboxWorkerServer } = await importStagedWorkerModule(staged.workerViaCurrent);
  const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);

  const worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: tokenValue,
    sandboxRuntimeRoot: runtimeRoot,
    allowedMountParent: storageRoot,
    forbiddenCoreRoot: coreShared,
    workerSha: TEST_RELEASE_SHA,
    podmanOptions: {
      podmanBinary: fakePodmanImpl,
      sandboxRunRoot: runRoot,
      hostInspector: createSimulatedLinuxHostInspector(fakePodmanImpl, runtimeRoot),
      runner: createRealProcessFakePodmanRunner(),
    },
  });
  await worker.start();
  t.after(async () => {
    await worker.stop();
  });

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    tokenFilePath: tokenFile,
    coreSha: TEST_RELEASE_SHA,
  });

  // 2.1 Probe capabilities & Worker bridge metadata contract
  const caps = await client.probe({ mode: "lightweight" });
  assert.equal(caps.status, "degraded");
  assert.equal(caps.probeMode, "lightweight");
  assert.equal(caps.executionMode, "worker_bridge");
  assert.equal(caps.podmanInstalled, true);
  assert.equal(caps.podmanVersion, "5.4.2");
  assert.equal(caps.baseImagePresent, true);
  assert.deepEqual(caps.failureReasons, []);
  assert.equal(caps.workerBridge.configured, true);
  assert.equal(caps.workerBridge.connected, true);
  assert.equal(caps.workerBridge.workerPid, process.pid);
  assert.equal(caps.workerBridge.workerSha, TEST_RELEASE_SHA);
  assert.equal(caps.workerBridge.coreSha, TEST_RELEASE_SHA);
  assert.equal(caps.workerBridge.versionMatched, true);
  assert.equal(caps.workerBridge.socketActivation, false);

  // Worker RPC must distinguish unknown image presence from a confirmed missing image.
  writeFileSync(podmanControlPath, JSON.stringify({ failInfo: true }));
  const failedInfo = await client.probe({ mode: "lightweight" });
  assert.equal(failedInfo.workerBridge.connected, true);
  assert.equal(failedInfo.baseImagePresent, null);
  assert.equal(failedInfo.status, "unavailable");
  const infoFailure = failedInfo.failureReasons.find(r => r.code === "PODMAN_INFO_FAILED");
  assert.equal(infoFailure?.exitCode, 125);
  assert.match(infoFailure?.message ?? "", /cannot join rootless namespace/);
  assert.match(infoFailure?.message ?? "", /exitCode=125/);
  assert.doesNotMatch(infoFailure?.message ?? "", /example-sensitive-value/);

  writeFileSync(podmanControlPath, JSON.stringify({ imageExistsExit: 125 }));
  const failedImageLookup = await client.probe({ mode: "lightweight" });
  assert.equal(failedImageLookup.baseImagePresent, null);
  assert.equal(failedImageLookup.failureReasons.find(r => r.code === "PODMAN_IMAGE_EXISTS_FAILED")?.exitCode, 125);

  writeFileSync(podmanControlPath, JSON.stringify({ imageExistsExit: 1 }));
  const missingImage = await client.probe({ mode: "lightweight" });
  assert.equal(missingImage.baseImagePresent, false);
  assert.ok(missingImage.failureReasons.some(r => r.code === "BASE_IMAGE_MISSING"));
  writeFileSync(podmanControlPath, "{}");
  assert.equal((await client.probe({ mode: "lightweight" })).baseImagePresent, true);

  assert.deepEqual(await client.list(), []);

  // 2.2 Package installation boundary contract across all 4 scopes + invalid input guard
  const offlineUserPkg = client.evaluatePackageInstallBoundary({
    scope: "sandbox_user_package",
    manager: "pip",
    packages: ["numpy==2.1.0"],
    requiresNetworkDownload: false,
  });
  assert.equal(offlineUserPkg.allowedInCurrentPolicy, true);
  assert.equal(offlineUserPkg.scope, "sandbox_user_package");
  assert.equal(offlineUserPkg.manager, "pip");
  assert.deepEqual(offlineUserPkg.validatedPackages, ["numpy==2.1.0"]);
  assert.equal(offlineUserPkg.executionIdentity, "sandbox_agent_1000");
  assert.equal(offlineUserPkg.ambientSudoGranted, false);
  assert.equal(offlineUserPkg.networkAvailable, false);
  assert.equal(offlineUserPkg.persistsAcrossStopAndReconfigure, true);
  assert.equal(offlineUserPkg.blockingReasonCode, null);

  const onlineUserPkg = client.evaluatePackageInstallBoundary({
    scope: "sandbox_user_package",
    manager: "npm",
    packages: ["typescript@5.8.3"],
    requiresNetworkDownload: true,
  });
  assert.equal(onlineUserPkg.allowedInCurrentPolicy, false);
  assert.equal(onlineUserPkg.blockingReasonCode, "SANDBOX_NETWORK_DISABLED_BY_DEFAULT");
  assert.equal(onlineUserPkg.networkAvailable, false);

  const netScopeEval = client.evaluatePackageInstallBoundary({
    scope: "package_download_network",
    manager: "pip",
    packages: ["requests"],
  });
  assert.equal(netScopeEval.allowedInCurrentPolicy, false);
  assert.equal(netScopeEval.blockingReasonCode, "SANDBOX_NETWORK_DISABLED_BY_DEFAULT");

  const sysScopeEval = client.evaluatePackageInstallBoundary({
    scope: "sandbox_system_package",
    manager: "dpkg_offline",
    packages: ["jq"],
    requiresNetworkDownload: false,
    offlineDebPaths: ["/mnt/pkgs/jq_1.7_amd64.deb"],
  });
  assert.equal(sysScopeEval.allowedInCurrentPolicy, false);
  assert.equal(sysScopeEval.executionIdentity, "worker_controlled_container_root_minimal_caps");
  assert.equal(sysScopeEval.ambientSudoGranted, false);
  assert.equal(sysScopeEval.blockingReasonCode, "SYSTEM_PACKAGE_APPROVAL_FLOW_RESERVED_S2_S3");

  const hostScopeEval = client.evaluatePackageInstallBoundary({
    scope: "host_system_package",
    manager: "apt",
    packages: ["podman"],
  });
  assert.equal(hostScopeEval.allowedInCurrentPolicy, false);
  assert.equal(hostScopeEval.executionIdentity, "forbidden_host");
  assert.equal(hostScopeEval.blockingReasonCode, "HOST_PACKAGE_INSTALL_FORBIDDEN");

  assert.throws(
    () =>
      client.evaluatePackageInstallBoundary({
        scope: "sandbox_user_package",
        manager: "pip",
        packages: [],
        requiresNetworkDownload: false,
      }),
    (err) => isSandboxErrorWithCode(err, "SANDBOX_INVALID_INPUT", 400),
  );

  // 2.3 Degraded guard, create, duplicate rejection, Podman labels, start, inspect, freeze, resume, stopAllActive & destroy
  await assert.rejects(
    () => client.create({ id: "sbx-cli-symlink-01" }),
    (err) => isSandboxErrorWithCode(err, "SANDBOX_CAPABILITY_DEGRADED", 503),
  );

  const created = await client.create({
    id: "sbx-cli-symlink-01",
    displayName: "CLI Contract Box",
    allowDegradedForAdminVerify: true,
  });
  assert.equal(created.id, "sbx-cli-symlink-01");
  assert.equal(created.containerName, "stardust-sbx-sbx-cli-symlink-01");
  assert.equal(created.contractVersion, "s1.v1");
  assert.equal(created.displayName, "CLI Contract Box");
  assert.equal(created.state, "created");
  assert.equal(created.networkMode, "none");
  assert.equal(created.mountStatus.reconfigurationRequired, false);

  await assert.rejects(
    () => client.create({ id: "sbx-cli-symlink-01", allowDegradedForAdminVerify: true }),
    (err) => isSandboxErrorWithCode(err, "SANDBOX_ALREADY_EXISTS", 409),
  );

  const listed = await client.list();
  assert.deepEqual(
    listed.map((item) => ({ id: item.id, state: item.state })),
    [{ id: "sbx-cli-symlink-01", state: "created" }],
  );

  await client.start("sbx-cli-symlink-01", { allowDegradedForAdminVerify: true });
  const runningState = await client.inspect("sbx-cli-symlink-01");
  assert.equal(runningState.state, "running");
  assert.equal(runningState.running, true);
  assert.equal(runningState.paused, false);
  assert.equal(runningState.pid, 4242);

  await client.freeze("sbx-cli-symlink-01");
  const frozenState = await client.inspect("sbx-cli-symlink-01");
  assert.equal(frozenState.state, "frozen");
  assert.equal(frozenState.paused, true);
  assert.equal(frozenState.running, false);
  assert.equal(frozenState.pid, 4242);
  assert.equal(
    await worker.underlyingRuntime.hasActiveManagedContainers(),
    true,
    "hasActiveManagedContainers must detect Podman paused containers (Status=paused, Running=false, Paused=true)",
  );

  await client.resume("sbx-cli-symlink-01", { allowDegradedForAdminVerify: true });
  const resumedState = await client.inspect("sbx-cli-symlink-01");
  assert.equal(resumedState.state, "running");
  assert.equal(resumedState.paused, false);
  assert.equal(resumedState.running, true);

  // Freeze again before stopAllActiveSandboxes to prove paused containers (Running=false, Paused=true) are unpaused & stopped!
  await client.freeze("sbx-cli-symlink-01");

  // Verify exact Podman container labels persisted in fake-podman state
  const rawPodmanState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(podmanStatePath, "utf8")));
  const storedEntry = rawPodmanState.containers["stardust-sbx-sbx-cli-symlink-01"];
  assert.ok(storedEntry);
  assert.equal(storedEntry.labels["io.stardust.managed"], "true");
  assert.equal(storedEntry.labels["io.stardust.sandbox_id"], "sbx-cli-symlink-01");
  assert.equal(storedEntry.labels["io.stardust.contract_version"], "s1.v1");

  // Verify strict stopAllActiveSandboxes convergence & fail-closed behavior against fake-podman-impl.mjs
  writeFileSync(podmanControlPath, JSON.stringify({ failLs: false, failStop: true }, null, 2));
  const failStopRes = await worker.underlyingRuntime.stopAllActiveSandboxes({
    reason: "cross-platform failStop check",
    strictVerify: true,
  });
  assert.deepEqual(failStopRes, { stoppedCount: 0, failedCount: 1 });

  writeFileSync(podmanControlPath, JSON.stringify({ failLs: false, failStop: false }, null, 2));
  const okStopRes = await worker.underlyingRuntime.stopAllActiveSandboxes({
    reason: "cross-platform convergence check",
    strictVerify: true,
  });
  assert.deepEqual(okStopRes, { stoppedCount: 1, failedCount: 0 });
  assert.equal((await client.inspect("sbx-cli-symlink-01")).state, "stopped");

  writeFileSync(podmanControlPath, JSON.stringify({ failLs: true, failStop: false }, null, 2));
  await assert.rejects(
    () =>
      worker.underlyingRuntime.stopAllActiveSandboxes({
        reason: "cross-platform failLs check",
        strictVerify: true,
      }),
    (err) => isSandboxErrorWithCode(err, "SANDBOX_COMMAND_FAILED", 503),
  );
  writeFileSync(podmanControlPath, JSON.stringify({ failLs: false, failStop: false }, null, 2));

  await client.destroy("sbx-cli-symlink-01");
  await assert.rejects(
    () => client.inspect("sbx-cli-symlink-01"),
    (err) => isSandboxErrorWithCode(err, "SANDBOX_NOT_FOUND", 404),
  );
});

test("3. Real Linux non-root Worker CLI subprocess via current -> releases/<sha> symlink: missing token error, live Unix Socket RPC, Socket Activation FD 3, and --stop-active-containers convergence", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux 真实 Unix Socket Worker CLI 子进程回归测试仅在 Linux 运行（Linux CI 强制 0 skip）");
    return;
  }
  assert.notEqual(process.getuid?.(), 0, "Sandbox Worker CLI subprocess test must run as an unprivileged non-root Linux user");

  const baseDir = makeTempDir("stardust-lcli-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir, TEST_RELEASE_SHA);
  const coreShared = join(baseDir, "shared");
  const storageRoot = join(coreShared, "storage");
  const runtimeRoot = join(baseDir, "runtime-root");
  const runRoot = join(baseDir, "runroot");
  const ipcDir = join(baseDir, "ipc");
  mkdirSync(join(coreShared, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(storageRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  mkdirSync(ipcDir, { recursive: true, mode: 0o750 });

  const { scriptPath: fakePodman, statePath: podmanStatePath, controlPath: podmanControlPath } =
    createFakePodmanExecutable(baseDir, runtimeRoot);

  const tokenValue = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const tokenFile = join(baseDir, "ipc.token");
  writeFileSync(tokenFile, `${tokenValue}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);

  /** @type {NodeJS.ProcessEnv} */
  const baseWorkerEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR,
    STARDUST_PODMAN_BINARY: fakePodman,
  };

  // 3.1 Missing token file via `current` symlink -> explicit error message & non-zero exit code
  const missingTokenRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--socket",
      join(ipcDir, "missing-tok.sock"),
      "--token-file",
      join(baseDir, "nonexistent.token"),
      "--runtime-root",
      runtimeRoot,
    ],
    { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(missingTokenRes.status, 1, "Missing token file must exit with code 1");
  assert.match(missingTokenRes.stderr, /缺少受控 IPC 令牌文件/);

  // 3.2 World-readable token file (0644) & TCP / invalid socket paths -> rejected with non-zero exit code
  const unsafeTokenFile = join(baseDir, "unsafe.token");
  writeFileSync(unsafeTokenFile, `${tokenValue}\n`, { mode: 0o644 });
  chmodSync(unsafeTokenFile, 0o644);
  const unsafeTokRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--socket",
      join(ipcDir, "unsafe.sock"),
      "--token-file",
      unsafeTokenFile,
      "--runtime-root",
      runtimeRoot,
    ],
    { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(unsafeTokRes.status, 1);
  assert.match(unsafeTokRes.stderr, /WORLD_READABLE_WORKER_TOKEN_FILE/);

  for (const forbiddenTcpArg of ["127.0.0.1:2375", "2375", "http://127.0.0.1:2375"]) {
    const tcpSockRes = spawnSync(
      process.execPath,
      [
        "--experimental-sqlite",
        staged.workerViaCurrent,
        "--socket",
        forbiddenTcpArg,
        "--token-file",
        tokenFile,
        "--runtime-root",
        runtimeRoot,
      ],
      { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(tcpSockRes.status, 1, `Expected exit 1 for --socket ${forbiddenTcpArg}`);
    assert.match(tcpSockRes.stderr, /TCP_LISTEN_FORBIDDEN/);
  }

  for (const invalidPathArg of ["relative/worker.sock", `/${"a".repeat(105)}.sock`]) {
    const invalidSockRes = spawnSync(
      process.execPath,
      [
        "--experimental-sqlite",
        staged.workerViaCurrent,
        "--socket",
        invalidPathArg,
        "--token-file",
        tokenFile,
        "--runtime-root",
        runtimeRoot,
      ],
      { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(invalidSockRes.status, 1, `Expected exit 1 for --socket ${invalidPathArg}`);
    assert.match(invalidSockRes.stderr, /INVALID_UNIX_SOCKET_PATH/);
  }

  // 3.3 Valid Resident Worker executed via `current -> releases/<sha>` symlink:
  //     stays alive across multiple Unix Domain Socket RPC connections!
  const sockResident = join(ipcDir, "worker-resident.sock");
  const resident = spawnTrackedProcess(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--socket",
      sockResident,
      "--token-file",
      tokenFile,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--allowed-mount-parent",
      storageRoot,
      "--forbidden-core-root",
      coreShared,
    ],
    { env: baseWorkerEnv, stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    await resident.waitForStdout("[Stardust Sandbox Worker] 已启动", 10_000);
    assert.equal(existsSync(sockResident), true, `Unix socket not created: ${resident.getStderr()}`);
    assert.equal(lstatSync(sockResident).isSocket(), true);
    assert.equal(resident.child.exitCode, null, `Worker must stay alive under valid config: ${resident.getStderr()}`);

    const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);
    const client = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockResident,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });

    const caps = await client.probe({ mode: "lightweight" });
    assert.equal(caps.workerBridge.connected, true);
    assert.equal(caps.workerBridge.workerPid, resident.child.pid);
    assert.equal(caps.workerBridge.workerSha, TEST_RELEASE_SHA);
    assert.equal(caps.workerBridge.versionMatched, true);
    assert.equal(caps.workerBridge.socketActivation, false);
    assert.equal(caps.podmanInstalled, true, "Fake podman binary must be resolved by real Worker subprocess");

    // Exercise additional structured RPC roundtrips (`list`, second `probe`) over real Unix Domain Socket connections
    const listedBefore = await client.list();
    assert.deepEqual(listedBefore, []);

    const pkgEval = client.evaluatePackageInstallBoundary({
      scope: "sandbox_user_package",
      manager: "pip",
      packages: ["numpy==2.1.0"],
      requiresNetworkDownload: false,
    });
    assert.equal(pkgEval.allowedInCurrentPolicy, true);
    assert.equal(pkgEval.ambientSudoGranted, false);
    assert.equal(pkgEval.networkAvailable, false);
    assert.equal(pkgEval.blockingReasonCode, null);

    if (caps.failureReasons.length === 0) {
      const created = await client.create({
        id: "sbx-cli-symlink-01",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(created.id, "sbx-cli-symlink-01");
      assert.equal(created.state, "created");

      const listedAfterCreate = await client.list();
      assert.deepEqual(
        listedAfterCreate.map((item) => item.id),
        ["sbx-cli-symlink-01"],
      );

      await client.start("sbx-cli-symlink-01", { allowDegradedForAdminVerify: true });
      const inspectedRunning = await client.inspect("sbx-cli-symlink-01");
      assert.equal(inspectedRunning.state, "running");
      assert.equal(inspectedRunning.running, true);
    } else {
      // On minimal Linux runners lacking /etc/subuid or uidmap for the CI user, seed the active managed container
      // directly in fake-podman state using exact PodmanRuntime label keys so `--stop-active-containers` is tested unconditionally.
      const st = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(podmanStatePath, "utf8")));
      st.containers["stardust-sbx-sbx-cli-symlink-01"] = {
        running: true,
        paused: false,
        everStarted: true,
        labels: {
          "io.stardust.managed": "true",
          "io.stardust.sandbox_id": "sbx-cli-symlink-01",
          "io.stardust.contract_version": "s1.v1",
        },
      };
      writeFileSync(podmanStatePath, JSON.stringify(st, null, 2));
    }

    const capsAfter = await client.probe({ mode: "lightweight" });
    assert.equal(capsAfter.workerBridge.connected, true);
    assert.equal(capsAfter.workerBridge.workerPid, resident.child.pid);
    assert.equal(resident.child.exitCode, null, "Resident Worker must remain alive across multiple sequential RPC calls");

    const midState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(podmanStatePath, "utf8")));
    assert.equal(midState.containers["stardust-sbx-sbx-cli-symlink-01"]?.running, true);
  } finally {
    if (resident.child.exitCode === null && resident.child.signalCode === null) {
      // Kill with SIGKILL so resident's own SIGTERM handler doesn't stop the container before we test `--stop-active-containers` CLI!
      resident.child.kill("SIGKILL");
      await resident.waitForExit(10_000);
    }
  }

  // 3.4 `--stop-active-containers` executed via `current -> releases/<sha>` symlink MUST actually stop the running container!
  const stopOkRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--forbidden-core-root",
      coreShared,
      "--stop-active-containers",
    ],
    { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(stopOkRes.status, 0, `--stop-active-containers failed: ${stopOkRes.stderr}`);
  assert.match(stopOkRes.stdout, /已完成沙盒容器停机收敛核验（已停止=1，失败=0）/);
  const afterStopState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(podmanStatePath, "utf8")));
  assert.equal(
    afterStopState.containers["stardust-sbx-sbx-cli-symlink-01"]?.running,
    false,
    "--stop-active-containers must actually invoke podman container stop",
  );

  // When Podman fails to stop an active container, fails to list containers, OR Podman binary is unavailable,
  // `--stop-active-containers` MUST fail closed (exit 1), NEVER reporting 0!
  {
    const st = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(podmanStatePath, "utf8")));
    const targetEntry = st.containers["stardust-sbx-sbx-cli-symlink-01"];
    assert.ok(targetEntry);
    targetEntry.running = true;
    writeFileSync(podmanStatePath, JSON.stringify(st, null, 2));
    writeFileSync(podmanControlPath, JSON.stringify({ failLs: false, failStop: true }, null, 2));

    const stopFailContainerRes = spawnSync(
      process.execPath,
      [
        "--experimental-sqlite",
        staged.workerViaCurrent,
        "--runtime-root",
        runtimeRoot,
        "--runroot",
        runRoot,
        "--forbidden-core-root",
        coreShared,
        "--stop-active-containers",
      ],
      { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(stopFailContainerRes.status, 1, "Must exit 1 when active container fails to stop");
    assert.match(stopFailContainerRes.stderr, /未完全收敛/);

    // Reset container to stopped and test `container ls` failure
    targetEntry.running = false;
    writeFileSync(podmanStatePath, JSON.stringify(st, null, 2));
    writeFileSync(podmanControlPath, JSON.stringify({ failLs: true, failStop: false }, null, 2));
  }

  const stopFailLsRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--forbidden-core-root",
      coreShared,
      "--stop-active-containers",
    ],
    {
      env: baseWorkerEnv,
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(stopFailLsRes.status, 1, "Must NEVER report stop success when podman container ls fails");
  writeFileSync(podmanControlPath, JSON.stringify({ failLs: false, failStop: false }, null, 2));

  const stopMissingPodmanRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--forbidden-core-root",
      coreShared,
      "--stop-active-containers",
    ],
    {
      env: { ...baseWorkerEnv, STARDUST_PODMAN_BINARY: join(baseDir, "missing-podman-bin") },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(stopMissingPodmanRes.status, 1, "Must NEVER report stop success when podman binary is missing");

  // 3.5 Direct realpath execution (`releases/<sha>/apps/server/dist/sandbox-worker.js`) ALSO starts and answers Unix Socket RPC
  const sockDirect = join(ipcDir, "worker-direct.sock");
  const direct = spawnTrackedProcess(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaReal,
      "--socket",
      sockDirect,
      "--token-file",
      tokenFile,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--allowed-mount-parent",
      storageRoot,
      "--forbidden-core-root",
      coreShared,
    ],
    { env: baseWorkerEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await direct.waitForStdout("[Stardust Sandbox Worker] 已启动", 10_000);
    assert.equal(existsSync(sockDirect) && lstatSync(sockDirect).isSocket(), true);
    const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);
    const directClient = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockDirect,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });
    const directCaps = await directClient.probe({ mode: "lightweight" });
    assert.equal(directCaps.workerBridge.connected, true);
    assert.equal(directCaps.workerBridge.workerPid, direct.child.pid);
    assert.equal(directCaps.workerBridge.workerSha, TEST_RELEASE_SHA);
    assert.equal(direct.child.exitCode, null);
  } finally {
    if (direct.child.exitCode === null && direct.child.signalCode === null) {
      direct.child.kill("SIGTERM");
      const directExit = await direct.waitForExit(10_000);
      assert.equal(directExit.code, 0);
    }
  }

  // 3.6 Real systemd-compatible Socket Activation (pre-bound AF_UNIX socket on FD 3 + LISTEN_PID + LISTEN_FDS=1)
  //     executed via `current -> releases/<sha>` symlink with `--idle-exit-ms 450`!
  const sockActivatedPath = join(ipcDir, "worker-sa.sock");
  const pyActivator = [
    "import os, socket, sys",
    "sock_path = sys.argv[1]",
    "node_argv = sys.argv[2:]",
    "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
    "s.bind(sock_path)",
    "os.chmod(sock_path, 0o660)",
    "s.listen(16)",
    "print('FD3_LISTENING', flush=True)",
    "os.dup2(s.fileno(), 3)",
    "if s.fileno() != 3: s.close()",
    "os.set_inheritable(3, True)",
    "os.environ['LISTEN_PID'] = str(os.getpid())",
    "os.environ['LISTEN_FDS'] = '1'",
    "os.execv(node_argv[0], node_argv)",
  ].join("\n");

  const sa = spawnTrackedProcess(
    "python3",
    [
      "-c",
      pyActivator,
      sockActivatedPath,
      process.execPath,
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--socket",
      sockActivatedPath,
      "--token-file",
      tokenFile,
      "--runtime-root",
      runtimeRoot,
      "--runroot",
      runRoot,
      "--allowed-mount-parent",
      storageRoot,
      "--forbidden-core-root",
      coreShared,
      "--idle-exit-ms",
      "450",
    ],
    { env: baseWorkerEnv, stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    // Wait until Python has completed bind() + chmod(0o660) + listen(16) before connecting!
    await sa.waitForStdout("FD3_LISTENING", 10_000);
    assert.equal(existsSync(sockActivatedPath) && lstatSync(sockActivatedPath).isSocket(), true);

    const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);
    const saClient = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockActivatedPath,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });
    const saCaps = await saClient.probe({ mode: "lightweight" });
    assert.equal(saCaps.workerBridge.connected, true);
    assert.equal(saCaps.workerBridge.workerPid, sa.child.pid);
    assert.equal(saCaps.workerBridge.socketActivation, true, "Worker must recognize LISTEN_FDS=1 Socket Activation");
    assert.equal(saCaps.workerBridge.workerSha, TEST_RELEASE_SHA);
    await sa.waitForStdout("Socket=systemd-fd:3", 5_000);

    // Wait for `--idle-exit-ms 450` clean auto-exit (zero active containers) and confirm socket file is NOT unlinked!
    const { code: idleCode } = await sa.waitForExit(10_000);
    assert.equal(idleCode, 0, `Idle exit must return status 0: ${sa.getStderr()}`);
    assert.equal(
      existsSync(sockActivatedPath) && lstatSync(sockActivatedPath).isSocket(),
      true,
      "Socket-activated Worker must NOT unlink systemd's socket file on idle exit",
    );
  } finally {
    if (sa.child.exitCode === null && sa.child.signalCode === null) {
      sa.child.kill("SIGKILL");
      await sa.waitForExit(5_000);
    }
  }
});

test("4. Self-check directory isolation under TMPDIR=$runtime_root/tmp, Worker state isolation, Scenario H tokenFilePath rediscovery, and production container protection", async (t) => {
  const baseDir = makeTempDir("stardust-selfcheck-iso-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);

  // 4.1 Importing verify-linux-runtime.mjs via `current` symlink has zero CLI side effects, while CLI invocation enters CLI
  const verifyImportRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      "--input-type=module",
      "-e",
      'const m = await import(process.argv[1]); console.log(typeof m.allocateIsolatedSelfCheckWorkRoot);',
      pathToFileURL(staged.verifyViaCurrent).href,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(verifyImportRes.status, 0, `Importing verify-linux-runtime.mjs failed: ${verifyImportRes.stderr}`);
  assert.equal(verifyImportRes.stdout.trim(), "function");

  const verifyBadArgRes = spawnSync(
    process.execPath,
    ["--experimental-sqlite", staged.verifyViaCurrent, "--unknown-flag-test"],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(verifyBadArgRes.status, 2, "Direct CLI invocation via symlink must enter CLI and return exit code 2");

  const verifyMod = /** @type {VerifyLinuxRuntimeModule} */ (
    await import(pathToFileURL(staged.verifyViaCurrent).href)
  );
  const { PodmanRuntime } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  const { SandboxWorkerServer } = await importStagedWorkerModule(staged.workerViaCurrent);
  const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);
  const { StorageService } = /** @type {StorageServiceModule} */ (
    await import(pathToFileURL(staged.storageViaCurrent).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (await import(pathToFileURL(staged.loggerViaCurrent).href));

  // 4.2 Reproduce real-server directory layout:
  //     runtimeRoot = <base>/var-lib-stardust-sandbox (with TMPDIR = <runtimeRoot>/tmp)
  //     coreShared  = <base>/opt-stardust/shared
  //     appRoot     = <base>/opt-stardust/current
  //     safeTmp     = <base>/host-tmp
  const runtimeRoot = join(baseDir, "var-lib-stardust-sandbox");
  const runtimeTmp = join(runtimeRoot, "tmp");
  const runRoot = join(baseDir, "run-user-podman");
  const coreShared = join(baseDir, "opt-stardust", "shared");
  const coreTmp = join(coreShared, "tmp");
  const appRoot = staged.currentLink;
  const safeTmp = join(baseDir, "host-tmp");
  for (const d of [runtimeRoot, runtimeTmp, runRoot, coreShared, coreTmp, safeTmp]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  // Symlink candidate inside safeTmp pointing back into runtimeRoot/tmp MUST also be rejected after realpathSync!
  const escapeLinkCandidate = join(baseDir, "escape-tmp-link");
  let symlinkCreated = false;
  try {
    symlinkSync(runtimeTmp, escapeLinkCandidate, "dir");
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode symlink privilege skips only the extra symlink alias candidate
  }

  // When all candidate base dirs overlap protected roots, allocation MUST fail closed!
  assert.throws(
    () =>
      verifyMod.allocateIsolatedSelfCheckWorkRoot({
        runtimeRoot,
        runRoot,
        appRoot,
        extraProtectedRoots: [coreShared],
        candidateBaseDirs: [
          runtimeTmp,
          coreTmp,
          ...(symlinkCreated ? [escapeLinkCandidate] : []),
        ],
      }),
    /SELFCHECK_NO_ISOLATED_TMPDIR/,
  );

  // When TMPDIR ($runtime_root/tmp) is listed first, allocator MUST reject it and pick safeTmp outside all protected roots!
  const allocatedWorkRoot = verifyMod.allocateIsolatedSelfCheckWorkRoot({
    runtimeRoot,
    runRoot,
    appRoot,
    extraProtectedRoots: [coreShared],
    candidateBaseDirs: [
      runtimeTmp,
      coreTmp,
      ...(symlinkCreated ? [escapeLinkCandidate] : []),
      safeTmp,
    ],
  });
  t.after(() => safeRm(allocatedWorkRoot));

  assert.equal(verifyMod.isInsideOrSamePath(safeTmp, allocatedWorkRoot), true);
  assert.equal(verifyMod.arePathsNonOverlapping(allocatedWorkRoot, runtimeRoot), true);
  assert.equal(verifyMod.arePathsNonOverlapping(allocatedWorkRoot, coreShared), true);
  assert.equal(verifyMod.arePathsNonOverlapping(allocatedWorkRoot, appRoot), true);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(allocatedWorkRoot).mode & 0o777, 0o700);
  }

  // 4.3 Confirm PodmanRuntime.assertIsolatedSandboxRoot was NOT weakened:
  //     placing durableRuntimeRoot inside runtimeRoot/tmp STILL fails probe() with INVALID_SANDBOX_RUNTIME_ROOT!
  const fakePodman = createFakePodmanExecutable(baseDir, runtimeRoot);
  const hostInspector = createSimulatedLinuxHostInspector(fakePodman.implPath, runtimeRoot);
  const runner = createRealProcessFakePodmanRunner();
  const logs = new LogService(200, () => {});

  const badRuntime = new PodmanRuntime({
    durableRuntimeRoot: join(runtimeTmp, "bad-mock-shared"),
    sandboxRuntimeRoot: runtimeRoot,
    sandboxRunRoot: runRoot,
    podmanBinary: fakePodman.implPath,
    hostInspector,
    runner,
    logs,
  });
  const badCaps = await badRuntime.probe({ mode: "lightweight" });
  assert.equal(badCaps.status, "unavailable");
  assert.equal(
    badCaps.failureReasons.some((r) => r.code === "INVALID_SANDBOX_RUNTIME_ROOT"),
    true,
    "PodmanRuntime.assertIsolatedSandboxRoot must remain strictly enforced",
  );

  // 4.4 Confirm isolated workRoot + isolated workerStateDir + skipDisplacedInstallationSweep + Scenario H tokenFilePath:
  //     1) probe() succeeds without INVALID_SANDBOX_RUNTIME_ROOT
  //     2) production `<runtimeRoot>/worker-state` is untouched
  //     3) active running & frozen production sandboxes (belonging to prodInstallId) are NOT stopped during Scenario D grant revocation!
  //     4) Scenario H Worker restart + fresh WorkerSandboxRuntimeClient({ tokenFilePath }) rediscovers self-check sandbox!
  const prodWorkerStateDir = join(runtimeRoot, "worker-state");
  mkdirSync(prodWorkerStateDir, { recursive: true, mode: 0o700 });
  const prodWorkerSentinel = join(prodWorkerStateDir, "prod-sentinel.json");
  writeFileSync(prodWorkerSentinel, '{"prod":true}\n', { mode: 0o600 });

  const prodInstallId = "99999999-8888-4777-8666-555555555555";
  /** @type {FakePodmanState} */
  const seededState = {
    calls: [],
    volumes: {},
    containers: {
      "stardust-sbx-sbx-prod-running": {
        running: true,
        paused: false,
        everStarted: true,
        labels: {
          "io.stardust.managed": "true",
          "io.stardust.installation_id": prodInstallId,
          "io.stardust.sandbox_id": "sbx-prod-running",
          "io.stardust.contract_version": "s1.v1",
        },
      },
      "stardust-sbx-sbx-prod-frozen": {
        running: false,
        paused: true,
        everStarted: true,
        labels: {
          "io.stardust.managed": "true",
          "io.stardust.installation_id": prodInstallId,
          "io.stardust.sandbox_id": "sbx-prod-frozen",
          "io.stardust.contract_version": "s1.v1",
        },
      },
    },
  };
  writeFileSync(fakePodman.statePath, JSON.stringify(seededState, null, 2), { mode: 0o600 });

  const mockDurableRoot = join(allocatedWorkRoot, "mock-shared");
  const mockWorkerStateDir = join(allocatedWorkRoot, "mock-worker-state");
  mkdirSync(mockDurableRoot, { recursive: true, mode: 0o700 });
  mkdirSync(mockWorkerStateDir, { recursive: true, mode: 0o700 });

  const ipc = makeCrossPlatformTestIpcEndpoint(allocatedWorkRoot);
  const ipcTokenPath = join(allocatedWorkRoot, "ipc.token");
  const ipcToken = "abcdef0123456789".repeat(4);
  writeFileSync(ipcTokenPath, `${ipcToken}\n`, { mode: 0o600 });

  const mockStorage = new StorageService({
    durableRuntimeRoot: mockDurableRoot,
    sandboxAcl: { sandboxRuntimeUid: null },
    logs,
    isStarcoreActive: () => true,
    listStarcores: () => [{ id: "selfcheck-star", name: "自检星核", installed: true, enabled: true, declaredStorage: [] }],
  });
  await mockStorage.initialize();
  await mockStorage.createDirectory("allowed-pack");
  await mockStorage.uploadStream("allowed-pack", "readme.txt", Readable.from([Buffer.from("RO_OK")]));
  await mockStorage.updateStarcorePermissions("selfcheck-star", { sandboxDirectories: ["allowed-pack"] });

  const startTestWorker = async () => {
    const srv = new SandboxWorkerServer({
      socketPath: ipc.socketPath,
      allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
      authToken: ipcToken,
      sandboxRuntimeRoot: runtimeRoot,
      workerStateDir: mockWorkerStateDir,
      allowedMountParent: join(mockDurableRoot, "storage"),
      forbiddenCoreRoot: mockDurableRoot,
      podmanOptions: {
        sandboxRunRoot: runRoot,
        podmanBinary: fakePodman.implPath,
        hostInspector,
        runner,
      },
      logs,
    });
    await srv.start();
    return srv;
  };

  let workerSrv = await startTestWorker();
  try {
    const client1 = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: mockDurableRoot,
      socketPath: ipc.socketPath,
      allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
      tokenFilePath: ipcTokenPath,
      skipDisplacedInstallationSweep: true,
      storageService: mockStorage,
      logs,
    });

    const caps = await client1.probe({ mode: "lightweight" });
    assert.notEqual(caps.status, "unavailable", `Isolated self-check probe must not fail: ${JSON.stringify(caps.failureReasons)}`);
    assert.equal(caps.workerBridge.connected, true);

    const chkId = "sbx-chk-romount-0001";
    await client1.create({
      id: chkId,
      displayName: "SelfCheck Persist",
      starcoreId: "selfcheck-star",
      allowDegradedForAdminVerify: true,
    });
    await client1.start(chkId, { allowDegradedForAdminVerify: true });

    // Revoking selfcheck-star's directory grant MUST immediately stop chkId while leaving BOTH production sandboxes running/frozen!
    await mockStorage.updateStarcorePermissions("selfcheck-star", { sandboxDirectories: [] });
    const postRevoke = await client1.inspect(chkId);
    assert.equal(postRevoke.state, "stopped");

    /** @type {FakePodmanState} */
    const afterRevokePodman = JSON.parse(readFileSync(fakePodman.statePath, "utf8"));
    assert.equal(afterRevokePodman.containers["stardust-sbx-sbx-prod-running"]?.running, true);
    assert.equal(afterRevokePodman.containers["stardust-sbx-sbx-prod-running"]?.paused, false);
    assert.equal(afterRevokePodman.containers["stardust-sbx-sbx-prod-frozen"]?.running, false);
    assert.equal(afterRevokePodman.containers["stardust-sbx-sbx-prod-frozen"]?.paused, true);

    // Production worker-state directory must remain 100% untouched!
    assert.deepEqual(readdirSync(prodWorkerStateDir), ["prod-sentinel.json"]);
    assert.equal(readFileSync(prodWorkerSentinel, "utf8"), '{"prod":true}\n');

    // Scenario H contract: restart Worker and create a fresh WorkerSandboxRuntimeClient with `tokenFilePath`
    const rediscoverId = "sbx-chk-rediscover-0002";
    await client1.create({
      id: rediscoverId,
      displayName: "Restart Persist",
      allowDegradedForAdminVerify: true,
    });
    await client1.start(rediscoverId, { allowDegradedForAdminVerify: true });

    await workerSrv.stop({ stopManagedContainers: false });
    workerSrv = await startTestWorker();

    const client2 = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: mockDurableRoot,
      socketPath: ipc.socketPath,
      allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
      tokenFilePath: ipcTokenPath,
      skipDisplacedInstallationSweep: true,
      storageService: mockStorage,
      logs,
    });
    await client2.probe({ mode: "lightweight" });
    const discovered = await client2.list();
    const found = discovered.find((item) => item.id === rediscoverId);
    assert.ok(found, "Restarted WorkerSandboxRuntimeClient must rediscover running self-check sandbox");
    assert.equal(found.displayName, "Restart Persist");
    assert.equal(found.state, "running");

    await client2.destroy(chkId);
    await client2.destroy(rediscoverId);
  } finally {
    await workerSrv.stop({ stopManagedContainers: false });
  }
});

test("5. Reaper Tini PID 1 vs hold process identification, post-kill container state verification, and bounded diagnostic redaction", async (t) => {
  const baseDir = makeTempDir("stardust-reaper-audit-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);
  const verifyMod = /** @type {VerifyLinuxRuntimeModule} */ (
    await import(pathToFileURL(staged.verifyViaCurrent).href)
  );
  const { PodmanRuntime, IN_CONTAINER_REAPER_SCRIPT } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (await import(pathToFileURL(staged.loggerViaCurrent).href));

  // 5.1 Bounded & sanitized failure diagnostics
  const rawLeak = `substep failed: token=supersecret1234567890 OPENAI_API_KEY=sk-proj-1234567890abcdef Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload\x00 ${"X".repeat(800)}`;
  const sanitized = verifyMod.sanitizeSelfCheckDiagnostic(rawLeak, ["supersecret1234567890"], 220);
  assert.equal(sanitized.includes("supersecret1234567890"), false);
  assert.equal(sanitized.includes("sk-proj-1234567890abcdef"), false);
  assert.equal(sanitized.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(sanitized.includes("\x00"), false);
  assert.match(sanitized, /\[REDACTED\]/);
  assert.match(sanitized, /\[truncated \d+ chars\]$/);

  // 5.2 Reaper script structural guardrails: never substring-matches `*stardust-sandbox-hold*` or unconditionally skips `st_ppid = hold_pid`
  assert.equal(
    IN_CONTAINER_REAPER_SCRIPT.includes("*stardust-sandbox-hold*"),
    false,
    "Reaper must NOT use substring glob *stardust-sandbox-hold* which falsely matches Tini PID 1 cmdline",
  );
  assert.equal(
    IN_CONTAINER_REAPER_SCRIPT.includes('[ "$st_ppid" = "$hold_pid" ] && continue'),
    false,
    "Reaper must NOT unconditionally exclude all children of hold_pid",
  );

  // 5.3 PodmanRuntime.execute MUST verify actual stopped container state via inspect() after kill/stop,
  //     refusing to claim `processConverged: true` solely from kill/stop exit code 0!
  const runtimeRoot = join(baseDir, "rt-root");
  const runRoot = join(baseDir, "run-root");
  const coreShared = join(baseDir, "core-shared");
  for (const d of [runtimeRoot, runRoot, coreShared]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const fakePodman = createFakePodmanExecutable(baseDir, runtimeRoot);
  const hostInspector = createSimulatedLinuxHostInspector(fakePodman.implPath, runtimeRoot);
  let killPretendsOkWhileStillRunning = true;

  /** @type {PodmanCommandRunner} */
  const customRunner = async (_bin, argv, options) => {
    const subIdx = argv.findIndex((a) => a === "info" || a === "image" || a === "volume" || a === "container");
    const sub = subIdx >= 0 ? argv.slice(subIdx) : argv;
    if (sub[0] === "container" && sub[1] === "exec") {
      const sepIdx = sub.indexOf("--");
      const rawCmd = sub.slice(sepIdx + 2);
      if (rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "reap") {
        // Simulate stealth orphan detected by baseline audit (exit 42)
        return {
          exitCode: 42,
          signalName: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("unaccounted stealth orphan", "utf8"),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          cancelled: false,
        };
      }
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
    if (killPretendsOkWhileStillRunning && sub[0] === "container" && (sub[1] === "kill" || sub[1] === "stop")) {
      // Return exitCode 0 WITHOUT stopping the container in statePath!
      return {
        exitCode: 0,
        signalName: null,
        stdout: Buffer.from("ok\n", "utf8"),
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
      };
    }
    return await createRealProcessFakePodmanRunner()(fakePodman.implPath, argv, options);
  };

  const rt = new PodmanRuntime({
    durableRuntimeRoot: coreShared,
    sandboxRuntimeRoot: runtimeRoot,
    sandboxRunRoot: runRoot,
    podmanBinary: fakePodman.implPath,
    hostInspector,
    runner: customRunner,
    logs: new LogService(100, () => {}),
  });
  await rt.probe({ mode: "lightweight" });
  await rt.create({ id: "sbx-verify-stop-01", allowDegradedForAdminVerify: true });
  await rt.start("sbx-verify-stop-01", { allowDegradedForAdminVerify: true });

  // Case 1: kill/stop returned exitCode 0, but inspect() still shows Running: true -> MUST report unverified!
  const unverifiedRes = await rt.execute("sbx-verify-stop-01", {
    argv: ["sleep", "30"],
    timeoutMs: 200,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(unverifiedRes.timedOut, true);
  assert.equal(unverifiedRes.stoppedSandboxToConverge, true);
  assert.equal(unverifiedRes.processConverged, false, "Must NOT claim convergence when inspect still shows container running");
  assert.equal(unverifiedRes.convergenceAction, "unverified");

  // Case 2: kill/stop genuinely stops container -> inspect() confirms stopped -> reports container_stopped!
  killPretendsOkWhileStillRunning = false;
  const convergedRes = await rt.execute("sbx-verify-stop-01", {
    argv: ["sleep", "30"],
    timeoutMs: 200,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(convergedRes.timedOut, true);
  assert.equal(convergedRes.stoppedSandboxToConverge, true);
  assert.equal(convergedRes.processConverged, true);
  assert.equal(convergedRes.convergenceAction, "container_stopped");
  assert.equal((await rt.inspect("sbx-verify-stop-01")).state, "stopped");

  // 5.4 On Linux, execute the real IN_CONTAINER_REAPER_SCRIPT in /bin/sh against simulated /proc trees
  //     to prove Tini PID 1 (`/usr/bin/tini -- /usr/local/bin/stardust-sandbox-hold`), PID-1-adopted setsid orphans,
  //     rogue hold_pid children, PID-reuse starttime mismatches, and spoofed hold processes are all handled accurately.
  if (process.platform === "linux") {
    const fakeProc = join(baseDir, "fake-proc");
    const fakeShm = join(baseDir, "fake-shm");
    const testableReaperScript = IN_CONTAINER_REAPER_SCRIPT
      .replaceAll("/proc/", `${fakeProc}/`)
      .replaceAll("/dev/shm/", `${fakeShm}/`);

    /**
     * @param {string} pidStr
     * @param {{ comm: string; state?: string; ppid: number; pgrp: number; sess: number; starttime: number; argv: string[]; env?: string[] }} spec
     */
    const writeFakeProc = (pidStr, spec) => {
      const pDir = join(fakeProc, pidStr);
      mkdirSync(join(pDir, "fd"), { recursive: true, mode: 0o700 });
      const zeros = Array.from({ length: 15 }, () => "0").join(" ");
      // Fields after `)`: 1=state, 2=ppid, 3=pgrp, 4=session, 5..19=zeros(15), 20=starttime
      const statLine = `${pidStr} (${spec.comm}) ${spec.state ?? "S"} ${spec.ppid} ${spec.pgrp} ${spec.sess} ${zeros} ${spec.starttime} 0 0\n`;
      writeFileSync(join(pDir, "stat"), statLine, "utf8");
      writeFileSync(join(pDir, "cmdline"), `${spec.argv.join("\x00")}\x00`, "utf8");
      writeFileSync(join(pDir, "environ"), spec.env && spec.env.length > 0 ? `${spec.env.join("\x00")}\x00` : "", "utf8");
    };

    const resetBaselineFixture = () => {
      safeRm(fakeProc);
      safeRm(fakeShm);
      mkdirSync(fakeProc, { recursive: true, mode: 0o700 });
      mkdirSync(fakeShm, { recursive: true, mode: 0o700 });
      // PID 1: Tini whose cmdline ALSO contains `/usr/local/bin/stardust-sandbox-hold`!
      writeFakeProc("1", {
        comm: "tini",
        ppid: 0,
        pgrp: 1,
        sess: 1,
        starttime: 100,
        argv: ["/usr/bin/tini", "--", "/usr/local/bin/stardust-sandbox-hold"],
      });
      // PID 2: Genuine stardust-sandbox-hold keepalive shell
      writeFakeProc("2", {
        comm: "stardust-sandbo",
        ppid: 1,
        pgrp: 2,
        sess: 1,
        starttime: 102,
        argv: ["/bin/sh", "/usr/local/bin/stardust-sandbox-hold"],
      });
      // PID 3: Genuine sleep 86400 child of PID 2
      writeFakeProc("3", {
        comm: "sleep",
        ppid: 2,
        pgrp: 2,
        sess: 1,
        starttime: 103,
        argv: ["sleep", "86400"],
      });
      writeFileSync(join(fakeShm, ".stardust-base-execA"), "1:100\n2:102\n3:103\n", "utf8");
      writeFileSync(join(fakeShm, ".stardust-leader-execA"), "999999 500\n", "utf8");
    };

    const runReaper = (/** @type {string} */ otherCsv = "") =>
      spawnSync("/bin/sh", ["-c", testableReaperScript, "reap", "execA", otherCsv], {
        encoding: "utf8",
        timeout: 5_000,
      });

    // Case A: Clean baseline + rolled-over sleep 86400 child of genuine hold_pid -> exit 0
    resetBaselineFixture();
    writeFakeProc("4", {
      comm: "sleep",
      ppid: 2,
      pgrp: 2,
      sess: 1,
      starttime: 550,
      argv: ["sleep", "86400"],
    });
    assert.equal(runReaper().status, 0, "Baseline + genuine hold sleep 86400 rollover must exit 0");

    // Case B: Exact Scenario F regression — setsid + env={} + close_fds=True orphan adopted by PID 1 (`ppid: 1`) -> MUST exit 42!
    resetBaselineFixture();
    writeFakeProc("45", {
      comm: "sleep",
      ppid: 1,
      pgrp: 45,
      sess: 45,
      starttime: 600,
      argv: ["sleep", "120"],
      env: [],
    });
    assert.equal(
      runReaper().status,
      42,
      "PID-1-adopted setsid orphan MUST NOT be excused via Tini PID 1 cmdline substring match",
    );

    // Case C: Non-sleep rogue child under hold_pid (`ppid: 2`) -> MUST exit 42!
    resetBaselineFixture();
    writeFakeProc("46", {
      comm: "python3",
      ppid: 2,
      pgrp: 2,
      sess: 1,
      starttime: 610,
      argv: ["python3", "rogue.py"],
      env: [],
    });
    assert.equal(runReaper().status, 42, "Arbitrary child of hold_pid must NOT be unconditionally excluded");

    // Case D: PID reuse with different starttime (`3:999` vs baseline `3:103` and non-sleep argv) -> MUST exit 42!
    resetBaselineFixture();
    writeFakeProc("3", {
      comm: "python3",
      ppid: 1,
      pgrp: 3,
      sess: 3,
      starttime: 999,
      argv: ["python3", "-c", "sleep"],
      env: [],
    });
    assert.equal(runReaper().status, 42, "Recycled PID with changed starttime must be caught");

    // Case E: Spoofed stardust-sandbox-hold spawned during exec (not in baseline) -> MUST exit 42!
    resetBaselineFixture();
    writeFakeProc("60", {
      comm: "sh",
      ppid: 1,
      pgrp: 60,
      sess: 60,
      starttime: 800,
      argv: ["/bin/sh", "/usr/local/bin/stardust-sandbox-hold"],
      env: [],
    });
    assert.equal(runReaper().status, 42, "Spoofed stardust-sandbox-hold not in baseline must be caught");
  }

  // 5.5 Scenario F `SCENARIO_F_PROC_AUDIT_PY` positive & negative controls:
  //     Verifies exact audit execution chain (`audit_self` + parent `IN_CONTAINER_EXEC_WRAPPER_SCRIPT` `/bin/sh`
  //     carrying `marker` in its argv) vs real target residual processes (`pid+starttime+exe`, `exe+exact argv`,
  //     clobbered-argv target, recycled PID, and non-excluded foreign `/bin/sh` processes).
  const { IN_CONTAINER_EXEC_WRAPPER_SCRIPT } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  assert.equal(typeof verifyMod.SCENARIO_F_PROC_AUDIT_PY, "string");
  assert.equal(typeof verifyMod.SCENARIO_F_SLEEPER_CHILD_PY, "string");

  const pythonCandidates = process.platform === "linux" ? ["python3"] : ["python3", "python"];
  /** @type {string | null} */
  let auditPythonBin = null;
  for (const bin of pythonCandidates) {
    const probePy = spawnSync(bin, ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    if (probePy.status === 0) {
      auditPythonBin = bin;
      break;
    }
  }
  if (process.platform === "linux") {
    assert.ok(auditPythonBin, "Linux CI must provide python3 >= 3.9 for proc_audit verification");
  }

  if (auditPythonBin) {
    const auditWork = join(baseDir, "proc-audit-unit");
    const simProc = join(auditWork, "proc");
    const simShm = join(auditWork, "shm");
    mkdirSync(auditWork, { recursive: true, mode: 0o700 });
    const auditScriptFile = join(auditWork, "proc_audit.py");
    const sleeperScriptFile = join(auditWork, "sleeper_child.py");
    const targetPidFile = join(auditWork, "f_timeout.pid");
    writeFileSync(auditScriptFile, verifyMod.SCENARIO_F_PROC_AUDIT_PY, "utf8");
    writeFileSync(sleeperScriptFile, verifyMod.SCENARIO_F_SLEEPER_CHILD_PY, "utf8");

    const auditExecId = "audit-exec-7777-8888";
    const marker = "stardust-f-timeout-deadbeef";

    /**
     * @param {string} pidStr
     * @param {{ comm: string; state?: string; ppid: number; pgrp: number; sess: number; starttime: string; argv: string[]; env?: string[]; exe?: string }} spec
     */
    const writeSimProcEntry = (pidStr, spec) => {
      const pDir = join(simProc, pidStr);
      mkdirSync(pDir, { recursive: true, mode: 0o700 });
      const zeros = Array.from({ length: 15 }, () => "0").join(" ");
      const statLine = `${pidStr} (${spec.comm}) ${spec.state ?? "S"} ${spec.ppid} ${spec.pgrp} ${spec.sess} ${zeros} ${spec.starttime} 0 0\n`;
      writeFileSync(join(pDir, "stat"), statLine, "utf8");
      writeFileSync(join(pDir, "cmdline"), spec.argv.length > 0 ? `${spec.argv.join("\x00")}\x00` : "", "utf8");
      writeFileSync(join(pDir, "environ"), spec.env && spec.env.length > 0 ? `${spec.env.join("\x00")}\x00` : "", "utf8");
      if (spec.exe) {
        if (process.platform === "linux") {
          symlinkSync(spec.exe, join(pDir, "exe"));
        } else {
          try {
            symlinkSync(spec.exe, join(pDir, "exe"));
          } catch {
            // Unprivileged Windows without Developer Mode may disallow file symlinks; Linux enforces symlink creation strictly.
          }
        }
      }
    };

    const resetSimAuditTree = () => {
      safeRm(simProc);
      safeRm(simShm);
      mkdirSync(simProc, { recursive: true, mode: 0o700 });
      mkdirSync(simShm, { recursive: true, mode: 0o700 });

      writeSimProcEntry("1", {
        comm: "tini",
        ppid: 0,
        pgrp: 1,
        sess: 1,
        starttime: "100",
        exe: "/usr/bin/tini",
        argv: ["/usr/bin/tini", "--", "/usr/local/bin/stardust-sandbox-hold"],
      });
      writeSimProcEntry("2", {
        comm: "stardust-sandbo",
        ppid: 1,
        pgrp: 2,
        sess: 1,
        starttime: "102",
        exe: "/usr/bin/dash",
        argv: ["/bin/sh", "/usr/local/bin/stardust-sandbox-hold"],
      });
      // Exact parent `IN_CONTAINER_EXEC_WRAPPER_SCRIPT` `/bin/sh` (`pid 262`) carrying `marker` in its argv!
      writeSimProcEntry("262", {
        comm: "sh",
        ppid: 0,
        pgrp: 262,
        sess: 262,
        starttime: "42000",
        exe: "/usr/bin/dash",
        argv: [
          "/bin/sh",
          "-c",
          IN_CONTAINER_EXEC_WRAPPER_SCRIPT,
          "stardust-exec",
          auditExecId,
          "--",
          "python3",
          "/home/agent/proc_audit.py",
          targetPidFile,
          marker,
        ],
        env: [`__STARDUST_EXEC_ID=${auditExecId}`, "HOME=/home/agent"],
      });
      // Current `proc_audit.py` process (`pid 268`, child of `262`)
      writeSimProcEntry("268", {
        comm: "python3",
        ppid: 262,
        pgrp: 262,
        sess: 262,
        starttime: "42005",
        exe: "/usr/bin/python3.13",
        argv: ["python3", "/home/agent/proc_audit.py", targetPidFile, marker],
        env: [`__STARDUST_EXEC_ID=${auditExecId}`, "HOME=/home/agent"],
      });
      writeFileSync(join(simShm, `.stardust-leader-${auditExecId}`), "262 42000\n", "utf8");
      writeFileSync(
        targetPidFile,
        `${JSON.stringify({
          pid: 259,
          starttime: "41500",
          exe: "/usr/bin/python3.13",
          argv: ["python3", "/home/agent/sleeper_child.py", targetPidFile, marker],
          marker,
        })}\n`,
        "utf8",
      );
    };

    const runSimAudit = () =>
      spawnSync(auditPythonBin, [auditScriptFile, targetPidFile, marker], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          __STARDUST_EXEC_ID: auditExecId,
          STARDUST_AUDIT_PROC_ROOT: simProc,
          STARDUST_AUDIT_SHM_ROOT: simShm,
          STARDUST_AUDIT_SELF_PID: "268",
          STARDUST_AUDIT_SCRIPT_PATH: "/home/agent/proc_audit.py",
          STARDUST_TARGET_SCRIPT_PATH: "/home/agent/sleeper_child.py",
        },
      });

    // Case 1 (Negative Control — exact F.5b CI regression): target 259 exited while wrapper 262 with `marker` in argv is alive -> exit 0!
    resetSimAuditTree();
    const negSim = runSimAudit();
    assert.equal(negSim.status, 0, `Negative control must pass when only audit wrapper 262 has marker: ${negSim.stdout} ${negSim.stderr}`);
    const negParsed = JSON.parse(negSim.stdout.trim());
    assert.equal(negParsed.clean, true);
    assert.equal(
      negParsed.auditChain.some((/** @type {{ pid?: number; role?: string }} */ item) => item.pid === 262 && item.role === "audit_exec_wrapper"),
      true,
    );

    // Case 2 (Positive Control): target 259 is alive alongside wrapper 262 -> MUST exit 1 and report ONLY pid 259!
    resetSimAuditTree();
    writeSimProcEntry("259", {
      comm: "python3",
      ppid: 1,
      pgrp: 259,
      sess: 259,
      starttime: "41500",
      exe: "/usr/bin/python3.13",
      argv: ["python3", "/home/agent/sleeper_child.py", targetPidFile, marker],
    });
    const posSim = runSimAudit();
    assert.equal(posSim.status, 1, "Positive control must detect live target 259");
    const posParsed = JSON.parse(posSim.stdout.trim());
    assert.equal(posParsed.clean, false);
    assert.deepEqual(
      posParsed.survivors.map((/** @type {{ pid: number }} */ s) => s.pid),
      [259],
    );
    assert.ok(posParsed.survivors[0].matches.includes("target_identity"));
    assert.ok(posParsed.survivors[0].matches.includes("target_exe_and_argv"));

    // Case 3 (Clobbered argv target): target 259 overwrote its cmdline to hide `marker`, still matched via `(pid, starttime, exe)`!
    resetSimAuditTree();
    writeSimProcEntry("259", {
      comm: "worker",
      ppid: 1,
      pgrp: 259,
      sess: 259,
      starttime: "41500",
      exe: "/usr/bin/python3.13",
      argv: ["innocent-worker"],
    });
    const clobberedSim = runSimAudit();
    assert.equal(clobberedSim.status, 1, "Target clobbering argv must still be caught by (pid, starttime, exe)");
    assert.deepEqual(JSON.parse(clobberedSim.stdout.trim()).survivors[0].matches, ["target_identity"]);

    // Case 4 (Forked replacement target with new PID): PID 259 exited, new PID 312 running exact target `(exe, argv)` -> caught!
    resetSimAuditTree();
    writeSimProcEntry("312", {
      comm: "python3",
      ppid: 1,
      pgrp: 312,
      sess: 312,
      starttime: "41999",
      exe: "/usr/bin/python3.13",
      argv: ["python3", "/home/agent/sleeper_child.py", targetPidFile, marker],
    });
    const respawnSim = runSimAudit();
    assert.equal(respawnSim.status, 1, "Forked target with new PID must be caught by target_exe_and_argv");
    assert.ok(JSON.parse(respawnSim.stdout.trim()).survivors[0].matches.includes("target_exe_and_argv"));

    // Case 5 (No broad `/bin/sh` exclusion): foreign `/bin/sh` wrapper from previous exec carrying `marker` -> MUST be caught!
    resetSimAuditTree();
    writeSimProcEntry("240", {
      comm: "sh",
      ppid: 1,
      pgrp: 240,
      sess: 240,
      starttime: "41400",
      exe: "/usr/bin/dash",
      argv: ["/bin/sh", "-c", `python3 /home/agent/sleeper_child.py ${targetPidFile} ${marker}`],
    });
    const foreignShSim = runSimAudit();
    assert.equal(foreignShSim.status, 1, "Foreign /bin/sh carrying marker outside current audit chain must NOT be ignored");
    assert.deepEqual(
      JSON.parse(foreignShSim.stdout.trim()).survivors.map((/** @type {{ pid: number }} */ s) => s.pid),
      [240],
    );

    // Case 6 (PID reuse negative control): PID 259 recycled by unrelated process with different starttime -> exit 0!
    resetSimAuditTree();
    writeSimProcEntry("259", {
      comm: "sleep",
      ppid: 2,
      pgrp: 2,
      sess: 1,
      starttime: "99999",
      exe: "/usr/bin/sleep",
      argv: ["sleep", "86400"],
    });
    const recycledSim = runSimAudit();
    assert.equal(recycledSim.status, 0, "Recycled PID with different starttime must not false-positive");

    // Case 7 (Real Linux `/proc` + `/dev/shm` live subprocess execution under actual `IN_CONTAINER_EXEC_WRAPPER_SCRIPT`)
    if (process.platform === "linux") {
      const livePidFile = join(auditWork, "live_ctrl.pid");
      const liveMarker = `stardust-live-ctrl-${randomUUID().slice(0, 8)}`;
      const liveSleeper = spawn(auditPythonBin, [sleeperScriptFile, livePidFile, liveMarker], {
        detached: true,
        stdio: "ignore",
      });
      const sleeperExitPromise = new Promise((resolveExit) => {
        liveSleeper.once("exit", () => resolveExit(undefined));
      });
      try {
        const waitDeadline = Date.now() + 5_000;
        while (Date.now() < waitDeadline) {
          if (existsSync(livePidFile) && readFileSync(livePidFile, "utf8").trim().length > 0) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(existsSync(livePidFile), true, "Live sleeper_child.py must write JSON target record");

        const liveExecIdPos = `unit-pos-${randomUUID()}`;
        const livePosRes = spawnSync(
          "/bin/sh",
          [
            "-c",
            IN_CONTAINER_EXEC_WRAPPER_SCRIPT,
            "stardust-exec",
            liveExecIdPos,
            "--",
            auditPythonBin,
            auditScriptFile,
            livePidFile,
            liveMarker,
          ],
          {
            encoding: "utf8",
            timeout: 8_000,
            env: {
              ...process.env,
              __STARDUST_EXEC_ID: liveExecIdPos,
              STARDUST_AUDIT_SCRIPT_PATH: auditScriptFile,
              STARDUST_TARGET_SCRIPT_PATH: sleeperScriptFile,
            },
          },
        );
        assert.equal(livePosRes.status, 1, `Live Linux positive control failed: ${livePosRes.stdout} ${livePosRes.stderr}`);
        const livePosJson = JSON.parse(livePosRes.stdout.trim());
        assert.equal(livePosJson.clean, false);
        assert.equal(
          livePosJson.auditChain.some((/** @type {{ role?: string }} */ r) => r.role === "audit_exec_wrapper"),
          true,
        );
        assert.deepEqual(
          livePosJson.survivors.map((/** @type {{ pid: number }} */ s) => s.pid),
          [liveSleeper.pid],
        );

        liveSleeper.kill("SIGKILL");
        await sleeperExitPromise;

        const liveExecIdNeg = `unit-neg-${randomUUID()}`;
        const liveNegRes = spawnSync(
          "/bin/sh",
          [
            "-c",
            IN_CONTAINER_EXEC_WRAPPER_SCRIPT,
            "stardust-exec",
            liveExecIdNeg,
            "--",
            auditPythonBin,
            auditScriptFile,
            livePidFile,
            liveMarker,
          ],
          {
            encoding: "utf8",
            timeout: 8_000,
            env: {
              ...process.env,
              __STARDUST_EXEC_ID: liveExecIdNeg,
              STARDUST_AUDIT_SCRIPT_PATH: auditScriptFile,
              STARDUST_TARGET_SCRIPT_PATH: sleeperScriptFile,
            },
          },
        );
        assert.equal(liveNegRes.status, 0, `Live Linux negative control failed: ${liveNegRes.stdout} ${liveNegRes.stderr}`);
        const liveNegJson = JSON.parse(liveNegRes.stdout.trim());
        assert.equal(liveNegJson.clean, true);
        assert.equal(
          liveNegJson.auditChain.some((/** @type {{ role?: string }} */ r) => r.role === "audit_exec_wrapper"),
          true,
        );
      } finally {
        try {
          if (liveSleeper.pid) liveSleeper.kill("SIGKILL");
        } catch {}
      }
    }
  }
});

test("6. Physical container stop convergence decoupled from business error state: graceful stop, SIGKILL 137, non-empty State.Error, fake kill ok, frozen container, inspect failures/contradictions, and concurrent duplicate stop", async (t) => {
  const baseDir = makeTempDir("stardust-stop-conv-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);
  const { PodmanRuntime, evaluateRawContainerPhysicallyStopped } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (await import(pathToFileURL(staged.loggerViaCurrent).href));

  const runtimeRoot = join(baseDir, "rt-root");
  const runRoot = join(baseDir, "run-root");
  const coreShared = join(baseDir, "core-shared");
  for (const d of [runtimeRoot, runRoot, coreShared]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const fakePodman = createFakePodmanExecutable(baseDir, runtimeRoot);
  const hostInspector = createSimulatedLinuxHostInspector(fakePodman.implPath, runtimeRoot);

  const sandboxId = "sbx-conv-matrix-01";
  const containerName = `stardust-sbx-${sandboxId}`;

  /**
   * Controllable container state machine modeling real Podman (`libpod`) raw `container inspect` behavior.
   * @type {{
   *   id: string;
   *   labels: Record<string, string>;
   *   status: string;
   *   running: boolean;
   *   paused: boolean;
   *   restarting: boolean;
   *   pid: number;
   *   exitCode: number;
   *   error: string;
   * }}
   */
  const sim = {
    id: `cid-${containerName}`,
    labels: {},
    status: "created",
    running: false,
    paused: false,
    restarting: false,
    pid: 0,
    exitCode: 0,
    error: "",
  };

  /**
   * @type {{
   *   mode:
   *     | "graceful_stop_0"
   *     | "force_kill_137"
   *     | "kill_then_stop_already_stopped_error"
   *     | "error_but_still_running"
   *     | "error_unknown_status"
   *     | "fake_kill_and_stop_ok_still_running"
   *     | "stays_frozen_paused"
   *     | "post_stop_inspect_fails"
   *     | "contradiction_exited_but_pid_alive"
   *     | "contradiction_container_id_changed"
   *     | "strict_libpod_concurrent";
   *   inspectCallAfterStopCount: number;
   *   killCallsOnStoppedContainer: number;
   *   killDelayMs: number;
   * }}
   */
  const behavior = {
    mode: "graceful_stop_0",
    inspectCallAfterStopCount: 0,
    killCallsOnStoppedContainer: 0,
    killDelayMs: 0,
  };

  /** @param {string} out */
  const okRes = (out = "") => ({
    exitCode: 0,
    signalName: null,
    stdout: Buffer.from(out, "utf8"),
    stderr: Buffer.alloc(0),
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
  });

  /**
   * @param {string} errMsg
   * @param {number} [code]
   */
  const errRes = (errMsg, code = 125) => ({
    exitCode: code,
    signalName: null,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from(errMsg, "utf8"),
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
  });

  const resetRunningContainer = () => {
    sim.id = `cid-${containerName}`;
    sim.status = "running";
    sim.running = true;
    sim.paused = false;
    sim.restarting = false;
    sim.pid = 4242;
    sim.exitCode = 0;
    sim.error = "";
    behavior.inspectCallAfterStopCount = 0;
    behavior.killCallsOnStoppedContainer = 0;
    behavior.killDelayMs = 0;
  };

  /** @type {PodmanCommandRunner} */
  const matrixRunner = async (_bin, argv, options) => {
    const subIdx = argv.findIndex((a) => a === "info" || a === "image" || a === "volume" || a === "container");
    const sub = subIdx >= 0 ? argv.slice(subIdx) : argv;

    if (sub[0] === "container" && sub[1] === "create") {
      const labels = /** @type {Record<string, string>} */ ({});
      for (let i = 0; i < sub.length; i++) {
        const kv = sub[i + 1];
        if (sub[i] === "--label" && kv) {
          i++;
          const eq = kv.indexOf("=");
          if (eq !== -1) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      sim.labels = labels;
      sim.status = "created";
      sim.running = false;
      sim.paused = false;
      sim.pid = 0;
      sim.exitCode = 0;
      sim.error = "";
      return okRes(`${sim.id}\n`);
    }

    if (sub[0] === "container" && sub[1] === "start") {
      resetRunningContainer();
      return okRes(`${containerName}\n`);
    }

    if (sub[0] === "container" && sub[1] === "inspect") {
      if (behavior.mode === "post_stop_inspect_fails" && behavior.inspectCallAfterStopCount > 0) {
        return errRes("Error: database transient read failure");
      }
      return okRes(
        JSON.stringify([
          {
            Id: sim.id,
            Name: `/${containerName}`,
            Created: "2026-12-10T00:00:00.000Z",
            State: {
              Status: sim.status,
              Running: sim.running,
              Paused: sim.paused,
              Restarting: sim.restarting,
              Pid: sim.pid,
              ExitCode: sim.exitCode,
              Error: sim.error,
              OOMKilled: false,
              StartedAt: "2026-12-10T00:00:01.000Z",
              FinishedAt: sim.running || sim.paused ? "0001-01-01T00:00:00Z" : "2026-12-10T00:00:05.000Z",
            },
            Config: {
              Image: "localhost/stardust-sandbox-base:debian13-s1",
              Labels: sim.labels,
            },
            HostConfig: {
              NetworkMode: "none",
            },
          },
        ]),
      );
    }

    if (sub[0] === "container" && sub[1] === "exec") {
      const sepIdx = sub.indexOf("--");
      const rawCmd = sub.slice(sepIdx + 2);
      if (rawCmd[0] === "/bin/sh" && rawCmd[1] === "-c" && rawCmd[3] === "reap") {
        if (!sim.running) {
          return errRes("Error: can only create exec sessions on running containers: container state improper");
        }
        return errRes("unaccounted stealth orphan", 42);
      }
      // Simulate long-running user command honoring AbortSignal or timeoutMs
      return await new Promise((resolveRun) => {
        if (options?.signal?.aborted) {
          resolveRun({
            exitCode: null,
            signalName: "SIGTERM",
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            cancelled: true,
          });
          return;
        }
        const waitMs = Math.min(options?.timeoutMs ?? 200, 5_000);
        const timer = setTimeout(() => {
          options?.signal?.removeEventListener("abort", onAbort);
          resolveRun({
            exitCode: null,
            signalName: "SIGTERM",
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: true,
            cancelled: false,
          });
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolveRun({
            exitCode: null,
            signalName: "SIGTERM",
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            cancelled: true,
          });
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    if (sub[0] === "container" && sub[1] === "unpause") {
      if (behavior.mode === "stays_frozen_paused") {
        return errRes("Error: freezer cgroup busy");
      }
      sim.paused = false;
      sim.running = true;
      sim.status = "running";
      return okRes(`${containerName}\n`);
    }

    if (sub[0] === "container" && sub[1] === "kill") {
      if (behavior.killDelayMs > 0) {
        await new Promise((r) => setTimeout(r, behavior.killDelayMs));
      }
      if (behavior.mode === "graceful_stop_0") {
        // Force fallback to `container stop -t 1`
        return errRes("Error: kill deferred to graceful stop");
      }
      if (behavior.mode === "force_kill_137") {
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 137;
        sim.error = "";
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "kill_then_stop_already_stopped_error") {
        // After kill, container is briefly in transitional `stopping` state so `stop -t 1` also runs
        sim.status = "stopping";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 137;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "error_but_still_running") {
        sim.status = "running";
        sim.running = true;
        sim.paused = false;
        sim.pid = 4242;
        sim.error = "oci kill error while container still alive";
        return errRes("Error: kill failed");
      }
      if (behavior.mode === "error_unknown_status") {
        sim.status = "unknown";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.error = "container state corrupted";
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "fake_kill_and_stop_ok_still_running") {
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "stays_frozen_paused") {
        sim.status = "paused";
        sim.running = false;
        sim.paused = true;
        sim.pid = 4242;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "post_stop_inspect_fails") {
        behavior.inspectCallAfterStopCount = 1;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "contradiction_exited_but_pid_alive") {
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 4242;
        sim.exitCode = 137;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "contradiction_container_id_changed") {
        sim.id = "cid-unexpected-foreign-replacement";
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 137;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "strict_libpod_concurrent") {
        if (!sim.running && !sim.paused) {
          behavior.killCallsOnStoppedContainer++;
          sim.error = "container is stopped";
          return errRes("Error: can only kill running containers: container state improper");
        }
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 137;
        return okRes(`${containerName}\n`);
      }
    }

    if (sub[0] === "container" && sub[1] === "stop") {
      if (behavior.mode === "graceful_stop_0") {
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 0;
        sim.error = "";
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "kill_then_stop_already_stopped_error") {
        // Exact F.7 CI artifact state: exited + ExitCode 137 + State.Error = "container is stopped", while `stop` exits 125!
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 137;
        sim.error = "container is stopped";
        return errRes("Error: container is already stopped", 125);
      }
      if (
        behavior.mode === "error_but_still_running" ||
        behavior.mode === "error_unknown_status" ||
        behavior.mode === "fake_kill_and_stop_ok_still_running" ||
        behavior.mode === "stays_frozen_paused" ||
        behavior.mode === "contradiction_exited_but_pid_alive" ||
        behavior.mode === "contradiction_container_id_changed"
      ) {
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "post_stop_inspect_fails") {
        behavior.inspectCallAfterStopCount = 1;
        return okRes(`${containerName}\n`);
      }
      if (behavior.mode === "strict_libpod_concurrent") {
        if (!sim.running && !sim.paused) {
          return okRes(`${containerName}\n`);
        }
        sim.status = "exited";
        sim.running = false;
        sim.paused = false;
        sim.pid = 0;
        sim.exitCode = 0;
        return okRes(`${containerName}\n`);
      }
    }

    return await createRealProcessFakePodmanRunner()(fakePodman.implPath, argv, options);
  };

  const rt = new PodmanRuntime({
    durableRuntimeRoot: coreShared,
    sandboxRuntimeRoot: runtimeRoot,
    sandboxRunRoot: runRoot,
    podmanBinary: fakePodman.implPath,
    hostInspector,
    runner: matrixRunner,
    logs: new LogService(200, () => {}),
  });
  await rt.probe({ mode: "lightweight" });
  await rt.create({ id: sandboxId, allowDegradedForAdminVerify: true });
  const installId = await rt.ensureInstallationId();

  // 6.1 Graceful stop (ExitCode 0, State.Error empty)
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "graceful_stop_0";
  const gracefulRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(gracefulRes.processConverged, true);
  assert.equal(gracefulRes.convergenceAction, "container_stopped");
  assert.equal(gracefulRes.stoppedSandboxToConverge, true);
  const gracefulInspect = await rt.inspect(sandboxId);
  assert.equal(gracefulInspect.state, "stopped");
  assert.equal(gracefulInspect.exitCode, 0);
  assert.equal(gracefulInspect.errorDiagnostic, null);

  // 6.2 Forceful SIGKILL stop (ExitCode 137 preserved)
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "force_kill_137";
  const sigkillRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(sigkillRes.processConverged, true);
  assert.equal(sigkillRes.convergenceAction, "container_stopped");
  const sigkillInspect = await rt.inspect(sandboxId);
  assert.equal(sigkillInspect.state, "stopped");
  assert.equal(sigkillInspect.running, false);
  assert.equal(sigkillInspect.paused, false);
  assert.equal(sigkillInspect.pid, null);
  assert.equal(sigkillInspect.exitCode, 137);

  // 6.3 Exact F.7 CI regression: physically stopped (`Status=exited, Running=false, Paused=false, Pid=0`)
  //     with `ExitCode=137` and non-empty `State.Error="container is stopped"` after `kill` -> `stop` idempotent race.
  //     MUST converge (`container_stopped`) while `inspect()` preserves business `state="error"`, `exitCode=137`, and `errorDiagnostic`!
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "kill_then_stop_already_stopped_error";
  const stoppedWithErrRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(stoppedWithErrRes.processConverged, true);
  assert.equal(stoppedWithErrRes.convergenceAction, "container_stopped");
  assert.equal(stoppedWithErrRes.stoppedSandboxToConverge, true);
  const stoppedWithErrInspect = await rt.inspect(sandboxId);
  assert.equal(stoppedWithErrInspect.state, "error", "Business state mapping must still reflect non-empty State.Error");
  assert.equal(stoppedWithErrInspect.running, false);
  assert.equal(stoppedWithErrInspect.paused, false);
  assert.equal(stoppedWithErrInspect.pid, null);
  assert.equal(stoppedWithErrInspect.exitCode, 137);
  assert.equal(stoppedWithErrInspect.errorDiagnostic, "container is stopped");
  // Idempotent `rt.stop()` on an already physically stopped container with business `state="error"` must also succeed cleanly!
  await rt.stop(sandboxId);

  // 6.4 Must NOT treat all `error` states as stopped! (`State.Error` non-empty while still running OR `Status="unknown"`)
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "error_but_still_running";
  const errRunningRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(errRunningRes.processConverged, false);
  assert.equal(errRunningRes.convergenceAction, "unverified");

  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "error_unknown_status";
  const errUnknownRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal((await rt.inspect(sandboxId)).state, "error");
  assert.equal(errUnknownRes.processConverged, false, "Unknown raw Status mapped to business error must stay unverified");
  assert.equal(errUnknownRes.convergenceAction, "unverified");

  // 6.5 `kill` and `stop` return exitCode 0, but container is actually still running
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "fake_kill_and_stop_ok_still_running";
  const fakeOkRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(fakeOkRes.processConverged, false);
  assert.equal(fakeOkRes.convergenceAction, "unverified");

  // 6.6 Frozen container (`Status="paused", Running=false, Paused=true, Pid=4242`) -> MUST stay unverified!
  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "stays_frozen_paused";
  const frozenUnverifiedRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(frozenUnverifiedRes.processConverged, false);
  assert.equal(frozenUnverifiedRes.convergenceAction, "unverified");

  // 6.7 `inspect` failure or contradictory raw states (`Pid > 0`, `Running=true` on `exited`, `Paused=true` on `exited`, `Restarting=true`, ID/ownership mismatch)
  resetRunningContainer();
  behavior.mode = "post_stop_inspect_fails";
  const inspectFailRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(inspectFailRes.processConverged, false);
  assert.equal(inspectFailRes.convergenceAction, "unverified");

  resetRunningContainer();
  behavior.mode = "contradiction_exited_but_pid_alive";
  const pidAliveRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(pidAliveRes.processConverged, false);
  assert.equal(pidAliveRes.convergenceAction, "unverified");

  resetRunningContainer();
  behavior.mode = "contradiction_container_id_changed";
  const idChangedRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 120,
    allowDegradedForAdminVerify: true,
  });
  assert.equal(idChangedRes.processConverged, false);
  assert.equal(idChangedRes.convergenceAction, "unverified");

  const baseRaw = {
    Id: `cid-${containerName}`,
    Config: { Labels: sim.labels },
    State: { Status: "exited", Running: false, Paused: false, Restarting: false, Pid: 0, ExitCode: 137, Error: "" },
  };
  assert.equal(
    evaluateRawContainerPhysicallyStopped(baseRaw, {
      sandboxId,
      installationId: installId,
      expectedContainerId: `cid-${containerName}`,
    }).physicallyStopped,
    true,
  );
  for (const badRaw of [
    { ...baseRaw, Config: { Labels: { ...sim.labels, "io.stardust.installation_id": "00000000-0000-4000-8000-000000000000" } } },
    { ...baseRaw, State: { ...baseRaw.State, Running: true } },
    { ...baseRaw, State: { ...baseRaw.State, Paused: true } },
    { ...baseRaw, State: { ...baseRaw.State, Restarting: true } },
    { ...baseRaw, State: { ...baseRaw.State, Pid: 1 } },
    { ...baseRaw, State: { ...baseRaw.State, Status: "stopping" } },
    { ...baseRaw, State: { ...baseRaw.State, Status: "unknown" } },
  ]) {
    assert.equal(
      evaluateRawContainerPhysicallyStopped(badRaw, {
        sandboxId,
        installationId: installId,
        expectedContainerId: `cid-${containerName}`,
      }).physicallyStopped,
      false,
      `Contradictory or unowned raw state must be rejected: ${JSON.stringify(badRaw.State)}`,
    );
  }

  // 6.8 Concurrent cancellation & duplicate stop on the same sandbox:
  //     (a) Stealth timeout interrupting a concurrent long-running exec
  //     (b) Simultaneous dual user cancellations on the same sandbox
  resetRunningContainer();
  behavior.mode = "strict_libpod_concurrent";
  behavior.killDelayMs = 35;

  const peerExecPromise = rt.execute(sandboxId, {
    argv: ["sleep", "30"],
    timeoutMs: 5_000,
    allowDegradedForAdminVerify: true,
  });
  await new Promise((r) => setTimeout(r, 20));
  const triggerExecRes = await rt.execute(sandboxId, {
    argv: ["sleep", "10"],
    timeoutMs: 110,
    allowDegradedForAdminVerify: true,
  });
  const peerExecRes = await peerExecPromise;

  assert.equal(triggerExecRes.timedOut, true);
  assert.equal(triggerExecRes.processConverged, true);
  assert.equal(triggerExecRes.convergenceAction, "container_stopped");
  assert.deepEqual(triggerExecRes.interruptedConcurrentExecIds, [peerExecRes.execId]);
  assert.equal(peerExecRes.cancelled, true);
  assert.equal(peerExecRes.processConverged, true);
  assert.equal(peerExecRes.convergenceAction, "container_stopped");
  assert.equal(behavior.killCallsOnStoppedContainer, 0, "Coalesced concurrent stop must not fire redundant kill on stopped container");

  await rt.start(sandboxId, { allowDegradedForAdminVerify: true });
  behavior.mode = "strict_libpod_concurrent";
  behavior.killDelayMs = 35;
  const abort1 = new AbortController();
  const abort2 = new AbortController();
  const dual1Promise = rt.execute(sandboxId, {
    argv: ["sleep", "30"],
    timeoutMs: 5_000,
    signal: abort1.signal,
    allowDegradedForAdminVerify: true,
  });
  const dual2Promise = rt.execute(sandboxId, {
    argv: ["sleep", "30"],
    timeoutMs: 5_000,
    signal: abort2.signal,
    allowDegradedForAdminVerify: true,
  });
  await new Promise((r) => setTimeout(r, 25));
  abort1.abort();
  abort2.abort();
  const [dual1Res, dual2Res] = await Promise.all([dual1Promise, dual2Promise]);
  assert.equal(dual1Res.cancelled, true);
  assert.equal(dual1Res.processConverged, true);
  assert.equal(dual1Res.convergenceAction, "container_stopped");
  assert.equal(dual2Res.cancelled, true);
  assert.equal(dual2Res.processConverged, true);
  assert.equal(dual2Res.convergenceAction, "container_stopped");
  assert.equal(behavior.killCallsOnStoppedContainer, 0);
});

test("7. Scenario C controlled host-side read-only volume observation, ownership/path boundaries, and cgroup v2 freezer (`cgroup.events` frozen 1 -> 0) verification", async (t) => {
  const baseDir = makeTempDir("stardust-scenc-unit-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);
  const verifyMod = /** @type {VerifyLinuxRuntimeModule} */ (
    await import(pathToFileURL(staged.verifyViaCurrent).href)
  );
  const { PodmanRuntime } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);

  // 7.1 Host-side observation helpers exist ONLY in the standalone admin self-check module, NEVER on Runtime / Client!
  assert.equal("resolveVerifiedHomeVolumeMount" in PodmanRuntime.prototype, false);
  assert.equal("readVerifiedHostCounterSample" in PodmanRuntime.prototype, false);
  assert.equal("resolveVerifiedHomeVolumeMount" in WorkerSandboxRuntimeClient.prototype, false);
  assert.equal("readVerifiedHostCounterSample" in WorkerSandboxRuntimeClient.prototype, false);

  // 7.2 `parseCgroupEventsText` & `resolveVerifiedContainerFreezerCgroup` across systemd+crun (`scope/container`),
  //     parent conmon scope (`frozen 0` while `container` is `frozen 1`), LXC cgroupns prefix, and negative guardrails.
  assert.deepEqual(verifyMod.parseCgroupEventsText("populated 1\nfrozen 1\n"), { populated: 1, frozen: 1 });
  assert.deepEqual(verifyMod.parseCgroupEventsText("populated 1\nfrozen 0\n"), { populated: 1, frozen: 0 });
  assert.deepEqual(verifyMod.parseCgroupEventsText("populated 1\nfrozen invalid\n"), { populated: 1, frozen: null });

  const simCgRoot = join(baseDir, "sim-cgroup");
  const cid = "a".repeat(64);
  const scopeRel = `user.slice/user-1001.slice/user@1001.service/user.slice/libpod-${cid}.scope`;
  const scopeDir = join(simCgRoot, ...scopeRel.split("/"));
  const conmonDir = join(scopeDir, "conmon");
  const containerCgDir = join(scopeDir, "container");
  mkdirSync(conmonDir, { recursive: true, mode: 0o700 });
  mkdirSync(containerCgDir, { recursive: true, mode: 0o700 });

  // Parent scope has NO direct PIDs (cgroup v2 leaf constraint) and `frozen 0` because `conmon` is unfrozen!
  writeFileSync(join(scopeDir, "cgroup.procs"), "", "utf8");
  writeFileSync(join(scopeDir, "cgroup.events"), "populated 1\nfrozen 0\n", "utf8");
  writeFileSync(join(scopeDir, "cgroup.freeze"), "0\n", "utf8");
  writeFileSync(join(conmonDir, "cgroup.procs"), "5310\n", "utf8");
  writeFileSync(join(conmonDir, "cgroup.events"), "populated 1\nfrozen 0\n", "utf8");
  // Container sub-cgroup holds container PID 1 (`5312`) and counter (`5345`), frozen by `crun pause`!
  writeFileSync(join(containerCgDir, "cgroup.procs"), "5312\n5345\n", "utf8");
  writeFileSync(join(containerCgDir, "cgroup.events"), "populated 1\nfrozen 1\n", "utf8");
  writeFileSync(join(containerCgDir, "cgroup.freeze"), "1\n", "utf8");

  const frozenViaProc = verifyMod.resolveVerifiedContainerFreezerCgroup({
    cgroupRoot: simCgRoot,
    expectedContainerId: cid,
    hostInitPid: 5312,
    inspectCgroupPath: `/${scopeRel}`,
    procPidCgroupText: `0::/${scopeRel}/container\n`,
    procSelfCgroupText: "0::/user.slice/user-1001.slice\n",
  });
  assert.equal(frozenViaProc.cgroupDir, realpathSync(containerCgDir));
  assert.equal(frozenViaProc.initPidInProcs, true);
  assert.equal(frozenViaProc.eventsPopulated, 1);
  assert.equal(frozenViaProc.eventsFrozen, 1);
  assert.equal(frozenViaProc.cgroupFreeze, 1);

  // Also resolves `<inspectCgroupPath>/container` when `/proc/<pid>/cgroup` has an LXC namespace prefix!
  const frozenViaLxcOffset = verifyMod.resolveVerifiedContainerFreezerCgroup({
    cgroupRoot: simCgRoot,
    expectedContainerId: cid,
    hostInitPid: 5312,
    inspectCgroupPath: `/${scopeRel}`,
    procPidCgroupText: `0::/lxc.payload.pve1/${scopeRel}/container\n`,
    procSelfCgroupText: "0::/lxc.payload.pve1\n",
  });
  assert.equal(frozenViaLxcOffset.cgroupDir, realpathSync(containerCgDir));
  assert.equal(frozenViaLxcOffset.eventsFrozen, 1);

  // Simulate `runtime.resume()` clearing kernel freezer (`frozen 0`)
  writeFileSync(join(containerCgDir, "cgroup.events"), "populated 1\nfrozen 0\n", "utf8");
  writeFileSync(join(containerCgDir, "cgroup.freeze"), "0\n", "utf8");
  const resumedCg = verifyMod.resolveVerifiedContainerFreezerCgroup({
    cgroupRoot: simCgRoot,
    expectedContainerId: cid,
    hostInitPid: 5312,
    inspectCgroupPath: `/${scopeRel}`,
    procPidCgroupText: `0::/${scopeRel}/container\n`,
  });
  assert.equal(resumedCg.eventsFrozen, 0);
  assert.equal(resumedCg.cgroupFreeze, 0);

  // Negative cgroup checks: wrong PID not in `cgroup.procs`, root cgroup `0::/`, or path traversal `..`
  assert.throws(
    () =>
      verifyMod.resolveVerifiedContainerFreezerCgroup({
        cgroupRoot: simCgRoot,
        expectedContainerId: cid,
        hostInitPid: 99999,
        inspectCgroupPath: `/${scopeRel}`,
        procPidCgroupText: `0::/${scopeRel}/container\n`,
      }),
    /SELFCHECK_CGROUP_FREEZER_UNRESOLVED/,
  );
  assert.throws(
    () =>
      verifyMod.resolveVerifiedContainerFreezerCgroup({
        cgroupRoot: simCgRoot,
        expectedContainerId: cid,
        hostInitPid: 5312,
        inspectCgroupPath: "/../../etc",
        procPidCgroupText: "0::/\n",
      }),
    /SELFCHECK_CGROUP_FREEZER_UNRESOLVED/,
  );

  // 7.3 `resolveVerifiedHomeVolumeMount` ownership, mount matching, and path-boundary enforcement
  const sandboxId = "sbx-chk-freeze-unit01";
  const installId = "12345678-1234-4123-8123-123456789abc";
  const volName = `stardust-sbx-${sandboxId}-home`;
  const simRuntimeRoot = join(baseDir, "runtime-root");
  const simGraphRoot = join(simRuntimeRoot, "graphroot");
  const simVolDataDir = join(simGraphRoot, "volumes", volName, "_data");
  const simProtectedCore = join(baseDir, "core-shared");
  const simOutsideDir = join(baseDir, "outside-vol");
  mkdirSync(simVolDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(simProtectedCore, { recursive: true, mode: 0o700 });
  mkdirSync(simOutsideDir, { recursive: true, mode: 0o700 });

  const validRawContainer = {
    Id: cid,
    Config: {
      Labels: {
        "io.stardust.managed": "true",
        "io.stardust.installation_id": installId,
        "io.stardust.sandbox_id": sandboxId,
        "io.stardust.contract_version": "s1.v1",
      },
    },
    Mounts: [
      {
        Type: "volume",
        Name: volName,
        Source: simVolDataDir,
        Destination: "/home/agent",
        RW: true,
      },
      {
        Type: "volume",
        Name: `stardust-sbx-${sandboxId}-output`,
        Source: join(simGraphRoot, "volumes", `stardust-sbx-${sandboxId}-output`, "_data"),
        Destination: "/output",
        RW: true,
      },
    ],
  };
  const validRawVolume = {
    Name: volName,
    Mountpoint: simVolDataDir,
    Labels: {
      "io.stardust.managed": "true",
      "io.stardust.installation_id": installId,
      "io.stardust.sandbox_id": sandboxId,
      "io.stardust.contract_version": "s1.v1",
      "io.stardust.volume_role": "home",
    },
  };

  const verifiedVol = verifyMod.resolveVerifiedHomeVolumeMount({
    rawContainer: validRawContainer,
    rawVolume: validRawVolume,
    expectedSandboxId: sandboxId,
    expectedInstallationId: installId,
    expectedContainerId: cid,
    expectedGraphRoot: simGraphRoot,
    protectedRoots: [simProtectedCore],
  });
  assert.equal(verifiedVol.volumeName, volName);
  assert.equal(verifiedVol.mountpointCanonical, realpathSync(simVolDataDir));

  // Container ownership / ID mismatch rejected
  assert.throws(
    () =>
      verifyMod.resolveVerifiedHomeVolumeMount({
        rawContainer: {
          ...validRawContainer,
          Config: { Labels: { ...validRawContainer.Config.Labels, "io.stardust.installation_id": "foreign" } },
        },
        rawVolume: validRawVolume,
        expectedSandboxId: sandboxId,
        expectedInstallationId: installId,
        expectedContainerId: cid,
        expectedGraphRoot: simGraphRoot,
        protectedRoots: [simProtectedCore],
      }),
    /SELFCHECK_VOLUME_CONTAINER_OWNERSHIP_MISMATCH/,
  );
  // Volume role / ownership mismatch rejected
  assert.throws(
    () =>
      verifyMod.resolveVerifiedHomeVolumeMount({
        rawContainer: validRawContainer,
        rawVolume: {
          ...validRawVolume,
          Labels: { ...validRawVolume.Labels, "io.stardust.volume_role": "output" },
        },
        expectedSandboxId: sandboxId,
        expectedInstallationId: installId,
        expectedContainerId: cid,
        expectedGraphRoot: simGraphRoot,
        protectedRoots: [simProtectedCore],
      }),
    /SELFCHECK_VOLUME_OWNERSHIP_MISMATCH/,
  );
  // Volume path outside `<graphRoot>/volumes/<volName>` rejected
  assert.throws(
    () =>
      verifyMod.resolveVerifiedHomeVolumeMount({
        rawContainer: {
          ...validRawContainer,
          Mounts: [{ Type: "volume", Name: volName, Source: simOutsideDir, Destination: "/home/agent", RW: true }],
        },
        rawVolume: { ...validRawVolume, Mountpoint: simOutsideDir },
        expectedSandboxId: sandboxId,
        expectedInstallationId: installId,
        expectedContainerId: cid,
        expectedGraphRoot: simGraphRoot,
        protectedRoots: [simProtectedCore],
      }),
    /SELFCHECK_VOLUME_PATH_OUTSIDE_BOUNDARY/,
  );
  // `graphRoot` overlapping protected Core root rejected
  assert.throws(
    () =>
      verifyMod.resolveVerifiedHomeVolumeMount({
        rawContainer: validRawContainer,
        rawVolume: validRawVolume,
        expectedSandboxId: sandboxId,
        expectedInstallationId: installId,
        expectedContainerId: cid,
        expectedGraphRoot: simGraphRoot,
        protectedRoots: [simRuntimeRoot],
      }),
    /SELFCHECK_GRAPHROOT_OVERLAPS_PROTECTED/,
  );

  // 7.4 `readVerifiedHostCounterSample` read-only atomic observation & symlink/hardlink/traversal rejections
  const cntTmp = join(verifiedVol.mountpointCanonical, "cnt.tmp");
  const cntFile = join(verifiedVol.mountpointCanonical, "cnt");
  writeFileSync(cntTmp, '{"pid":53,"starttime":"41820","count":13}\n', { mode: 0o600 });
  renameSync(cntTmp, cntFile);

  const sampleA = verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt");
  const sampleB = verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt");
  assert.equal(sampleA.pid, 53);
  assert.equal(sampleA.starttime, "41820");
  assert.equal(sampleA.count, 13);
  assert.equal(sampleB.count, sampleA.count);
  assert.equal(sampleB.ino, sampleA.ino);

  // Invalid filenames / path traversal rejected
  for (const badName of ["../cnt", "sub/cnt", "..", ".", ""]) {
    assert.throws(
      () => verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, badName),
      /SELFCHECK_COUNTER_FILENAME_INVALID/,
    );
  }

  // Corrupt JSON / invalid schema rejected cross-platform
  writeFileSync(join(verifiedVol.mountpointCanonical, "cnt_bad_json"), "not-json\n", { mode: 0o600 });
  assert.throws(
    () => verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt_bad_json"),
    /SELFCHECK_COUNTER_JSON_INVALID/,
  );
  writeFileSync(join(verifiedVol.mountpointCanonical, "cnt_bad_schema"), '{"pid":1,"starttime":"abc","count":0}\n', {
    mode: 0o600,
  });
  assert.throws(
    () => verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt_bad_schema"),
    /SELFCHECK_COUNTER_SCHEMA_INVALID/,
  );

  // Hardlinked counter file (`nlink > 1`) MUST be rejected!
  const outsideTarget = join(simOutsideDir, "secret.json");
  writeFileSync(outsideTarget, '{"pid":53,"starttime":"41820","count":99}\n', { mode: 0o600 });
  const hardlinkCnt = join(verifiedVol.mountpointCanonical, "cnt_hard");
  let createdHardlink = false;
  if (process.platform === "linux") {
    linkSync(outsideTarget, hardlinkCnt);
    createdHardlink = true;
  } else {
    try {
      linkSync(outsideTarget, hardlinkCnt);
      createdHardlink = true;
    } catch {
      // Restricted Windows sandbox environments may disallow linkSync in %TEMP%; Linux CI enforces this strictly.
    }
  }
  if (createdHardlink) {
    assert.throws(
      () => verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt_hard"),
      /SELFCHECK_COUNTER_HARDLINK_REJECTED/,
    );
  }

  // Symlinked counter file MUST be rejected!
  const symCnt = join(verifiedVol.mountpointCanonical, "cnt_sym");
  let createdSym = false;
  if (process.platform === "linux") {
    symlinkSync(outsideTarget, symCnt);
    createdSym = true;
  } else {
    try {
      symlinkSync(outsideTarget, symCnt);
      createdSym = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; Linux CI strictly runs this check.
    }
  }
  if (createdSym) {
    assert.throws(
      () => verifyMod.readVerifiedHostCounterSample(verifiedVol.mountpointCanonical, "cnt_sym"),
      /SELFCHECK_COUNTER_FILE_NOT_REGULAR/,
    );
  }
});

test("8. Low-power LXC keep-id container creation timeout budgets, slow create success, partial resource cleanup, empty-stderr diagnostics, and reconfigureMounts rollback preservation", async (t) => {
  const baseDir = makeTempDir("stardust-create-budget-");
  t.after(() => safeRm(baseDir));

  const staged = stageReleaseLayoutWithCurrentSymlink(baseDir);
  const runtimeMod = /** @type {SandboxRuntimeModule} */ (
    await import(pathToFileURL(staged.runtimeViaCurrent).href)
  );
  const { PodmanRuntime, formatPodmanFailureDiagnostic } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(staged.podmanViaCurrent).href)
  );
  const { SandboxWorkerServer } = await importStagedWorkerModule(staged.workerViaCurrent);
  const { WorkerSandboxRuntimeClient } = await importStagedWorkerClientModule(staged.clientViaCurrent);
  const { StorageService } = /** @type {StorageServiceModule} */ (
    await import(pathToFileURL(staged.storageViaCurrent).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (await import(pathToFileURL(staged.loggerViaCurrent).href));

  // 8.1 Shared lifecycle timeout constants & outer-vs-inner RPC budget consistency
  assert.equal(runtimeMod.PODMAN_CONTAINER_CREATE_TIMEOUT_MS, 300_000);
  assert.equal(
    runtimeMod.DEFAULT_EXEC_TIMEOUT_MS,
    30_000,
    "Normal Agent command execution timeout must NOT be globally inflated",
  );
  assert.equal(runtimeMod.PODMAN_ROOTFS_COMMIT_TIMEOUT_MS, 180_000);
  assert.ok(
    runtimeMod.WORKER_CREATE_RPC_TIMEOUT_MS >=
      runtimeMod.PODMAN_CONTAINER_CREATE_TIMEOUT_MS +
        runtimeMod.PODMAN_CREATE_CLEANUP_BUDGET_MS +
        runtimeMod.WORKER_IPC_LIFECYCLE_HEADROOM_MS,
    `WORKER_CREATE_RPC_TIMEOUT_MS (${runtimeMod.WORKER_CREATE_RPC_TIMEOUT_MS}) must cover 300s create + pre/post ops + cleanup + IPC headroom`,
  );
  assert.ok(
    runtimeMod.WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS >=
      runtimeMod.PODMAN_ROOTFS_COMMIT_TIMEOUT_MS +
        runtimeMod.PODMAN_CONTAINER_CREATE_TIMEOUT_MS +
        runtimeMod.PODMAN_RECONFIGURE_STOP_BUDGET_MS +
        runtimeMod.PODMAN_RECONFIGURE_SWAP_AND_CLEANUP_BUDGET_MS +
        runtimeMod.WORKER_IPC_LIFECYCLE_HEADROOM_MS,
    `WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS (${runtimeMod.WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS}) must cover stop + commit + 300s create + swap/cleanup + IPC headroom`,
  );

  // 8.2 Bounded, redacted Podman failure diagnostics (never blank on empty-stderr timeout/cancellation)
  const emptyTimeoutDiag = formatPodmanFailureDiagnostic(
    "container create",
    {
      exitCode: null,
      signalName: "SIGTERM",
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: true,
      cancelled: false,
      timeoutMs: 300_000,
      durationMs: 300_042,
    },
    300_000,
  );
  assert.match(emptyTimeoutDiag, /Podman 操作 \(container create\) 执行超时（耗时 300042ms，预算 300000ms）/);
  assert.match(
    emptyTimeoutDiag,
    /\[op=container create, timedOut=true, cancelled=false, timeoutMs=300000, durationMs=300042, exitCode=null, signal=SIGTERM, spawnError=none, stderr=<empty>, stdout=<empty>\]/,
  );

  const emptyCancelDiag = formatPodmanFailureDiagnostic(
    "container create",
    {
      exitCode: null,
      signalName: "SIGTERM",
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: true,
      timeoutMs: 300_000,
      durationMs: 4_120,
    },
    300_000,
  );
  assert.match(emptyCancelDiag, /Podman 操作 \(container create\) 已取消/);
  assert.match(emptyCancelDiag, /cancelled=true/);

  const spawnErrDiag = formatPodmanFailureDiagnostic(
    "container create",
    {
      exitCode: null,
      signalName: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
      spawnErrorCode: "ENOENT",
      timeoutMs: 300_000,
      durationMs: 5,
    },
    300_000,
  );
  assert.match(spawnErrDiag, /spawnError=ENOENT/);

  const secretToken64 = "a1b2c3d4e5f60718".repeat(4);
  const redactedDiag = formatPodmanFailureDiagnostic(
    "container create",
    {
      exitCode: 125,
      signalName: null,
      stdout: Buffer.from(`Authorization: Bearer super-secret-jwt-value\nipc=${secretToken64}\n`, "utf8"),
      stderr: Buffer.from(`Error: OPENAI_API_KEY=sk-live-secret-99999 failed\n${"x".repeat(900)}`, "utf8"),
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
      timeoutMs: 300_000,
      durationMs: 912,
    },
    300_000,
  );
  assert.equal(redactedDiag.includes("sk-live-secret-99999"), false, "API key value must be redacted");
  assert.equal(redactedDiag.includes("super-secret-jwt-value"), false, "Bearer credential must be redacted");
  assert.equal(redactedDiag.includes(secretToken64), false, "64-hex IPC token must be redacted");
  assert.ok(redactedDiag.length <= 700, `Diagnostic must stay bounded in length (got ${redactedDiag.length})`);

  // 8.3 End-to-end WorkerSandboxRuntimeClient -> SandboxWorkerServer -> PodmanRuntime slow creation,
  //     timeout partial-resource cleanup, client cancellation convergence, and reconfigureMounts rollback
  const runtimeRoot = join(baseDir, "runtime-root");
  const runRoot = join(baseDir, "runroot");
  const coreShared = join(baseDir, "shared");
  const workerStateDir = join(runtimeRoot, "worker-state");
  for (const d of [runtimeRoot, runRoot, coreShared, workerStateDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const fakePodman = createFakePodmanExecutable(baseDir, runtimeRoot);
  const hostInspector = createSimulatedLinuxHostInspector(fakePodman.implPath, runtimeRoot);
  const baseRunner = createRealProcessFakePodmanRunner();
  const logs = new LogService(300, () => {});

  // Seed foreign container & volume to verify partial-create cleanup NEVER deletes resources from another installation!
  const foreignInstallId = "ffffffff-eeee-4ddd-8ccc-bbbbbbbbbbbb";
  /** @type {FakePodmanState} */
  const initialPodmanState = {
    calls: [],
    images: {},
    volumes: {
      "stardust-sbx-sbx-foreign01-home": {
        "io.stardust.managed": "true",
        "io.stardust.installation_id": foreignInstallId,
        "io.stardust.sandbox_id": "sbx-foreign01",
      },
    },
    containers: {
      "stardust-sbx-sbx-foreign01": {
        running: false,
        paused: false,
        everStarted: false,
        labels: {
          "io.stardust.managed": "true",
          "io.stardust.installation_id": foreignInstallId,
          "io.stardust.sandbox_id": "sbx-foreign01",
          "io.stardust.contract_version": "s1.v1",
        },
      },
    },
  };
  writeFileSync(fakePodman.statePath, JSON.stringify(initialPodmanState, null, 2), { mode: 0o600 });

  /** @type {Array<{ sub: string[]; timeoutMs: number }>} */
  const recordedTimeouts = [];
  /** @type {"slow_ok" | "timeout_partial" | "hang_until_abort" | "timeout_reconf_stage" | "normal"} */
  let createBehavior = "slow_ok";
  /** @type {(() => void) | null} */
  let notifyCancelEntered = null;
  let cancelSignalObservedAborted = false;

  /**
   * @param {readonly string[]} args
   * @returns {string[]}
   */
  const extractPodmanSub = (args) => {
    let idx = 0;
    while (idx < args.length) {
      const token = args[idx];
      if (!token || !token.startsWith("--") || token === "--version") break;
      if (token === "--root" || token === "--runroot" || token === "--cgroup-manager") idx += 2;
      else idx += 1;
    }
    return args.slice(idx);
  };

  /**
   * @param {readonly string[]} sub
   */
  const writePartialContainerFromCreateSub = (sub) => {
    const nameIdx = sub.indexOf("--name");
    const maybeName = nameIdx !== -1 ? sub[nameIdx + 1] : undefined;
    const cName = maybeName ? maybeName : "stardust-sbx-partial";
    /** @type {Record<string, string>} */
    const labels = {};
    for (let k = 0; k < sub.length; k++) {
      const labelExpr = sub[k + 1];
      if (sub[k] === "--label" && labelExpr) {
        const eq = labelExpr.indexOf("=");
        if (eq !== -1) labels[labelExpr.slice(0, eq)] = labelExpr.slice(eq + 1);
        k++;
      }
    }
    const st = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
    const imgArg = sub[sub.length - 1];
    st.containers[cName] = {
      running: false,
      paused: false,
      everStarted: false,
      labels,
      ...(imgArg ? { image: imgArg } : {}),
    };
    writeFileSync(fakePodman.statePath, JSON.stringify(st, null, 2), { mode: 0o600 });
  };

  /** @type {PodmanCommandRunner} */
  const instrumentedRunner = async (binary, args, options) => {
    const sub = extractPodmanSub(args);
    recordedTimeouts.push({ sub, timeoutMs: options.timeoutMs });

    if (sub[0] === "container" && sub[1] === "create") {
      assert.equal(
        options.timeoutMs,
        300_000,
        `container create must use 300s PODMAN_CONTAINER_CREATE_TIMEOUT_MS (got ${options.timeoutMs})`,
      );
      const nameIdx = sub.indexOf("--name");
      const maybeName = nameIdx !== -1 ? sub[nameIdx + 1] : undefined;
      const cName = maybeName ?? "";

      if (createBehavior === "slow_ok") {
        await new Promise((r) => setTimeout(r, 180));
        return await baseRunner(binary, args, options);
      }

      if (createBehavior === "timeout_partial") {
        // Simulate Podman writing partial container state just before hitting the 300s timeout with empty stderr!
        writePartialContainerFromCreateSub(sub);
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: true,
          cancelled: false,
          timeoutMs: options.timeoutMs,
          durationMs: 300_018,
        };
      }

      if (createBehavior === "hang_until_abort") {
        writePartialContainerFromCreateSub(sub);
        if (notifyCancelEntered) notifyCancelEntered();
        await new Promise((resolveWait) => {
          if (options.signal?.aborted) {
            cancelSignalObservedAborted = true;
            resolveWait(undefined);
            return;
          }
          options.signal?.addEventListener(
            "abort",
            () => {
              cancelSignalObservedAborted = true;
              resolveWait(undefined);
            },
            { once: true },
          );
        });
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          cancelled: true,
          timeoutMs: options.timeoutMs,
          durationMs: 215,
        };
      }

      if (createBehavior === "timeout_reconf_stage" && cName.startsWith("stardust-sbx-stage-")) {
        writePartialContainerFromCreateSub(sub);
        return {
          exitCode: null,
          signalName: "SIGTERM",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: true,
          cancelled: false,
          timeoutMs: options.timeoutMs,
          durationMs: 300_009,
        };
      }
    }

    return await baseRunner(binary, args, options);
  };

  const storage = new StorageService({
    durableRuntimeRoot: coreShared,
    sandboxAcl: { sandboxRuntimeUid: null },
    logs,
    isStarcoreActive: () => true,
    listStarcores: () => [{ id: "budget-star", name: "预算测试星核", installed: true, enabled: true, declaredStorage: [] }],
  });
  await storage.initialize();
  await storage.createDirectory("pack-a");
  await storage.createDirectory("pack-b");
  await storage.uploadStream("pack-a", "a.txt", Readable.from([Buffer.from("A")]));
  await storage.uploadStream("pack-b", "b.txt", Readable.from([Buffer.from("B")]));
  await storage.updateStarcorePermissions("budget-star", { sandboxDirectories: ["pack-a"] });

  const ipc = makeCrossPlatformTestIpcEndpoint(baseDir);
  const ipcTokenPath = join(baseDir, "ipc.token");
  const ipcToken = "1234567890abcdef".repeat(4);
  writeFileSync(ipcTokenPath, `${ipcToken}\n`, { mode: 0o600 });

  const worker = new SandboxWorkerServer({
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    authToken: ipcToken,
    sandboxRuntimeRoot: runtimeRoot,
    workerStateDir,
    allowedMountParent: join(coreShared, "storage"),
    forbiddenCoreRoot: coreShared,
    podmanOptions: {
      sandboxRunRoot: runRoot,
      podmanBinary: fakePodman.implPath,
      hostInspector,
      runner: instrumentedRunner,
    },
    logs,
  });
  await worker.start();
  t.after(async () => {
    await worker.stop({ stopManagedContainers: false });
  });

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreShared,
    socketPath: ipc.socketPath,
    allowWindowsNamedPipeForTest: ipc.allowWindowsNamedPipeForTest,
    tokenFilePath: ipcTokenPath,
    skipDisplacedInstallationSweep: true,
    storageService: storage,
    logs,
  });
  await client.probe({ mode: "lightweight" });

  // (a) Slow keep-id container creation succeeds end-to-end with 300_000ms budget
  createBehavior = "slow_ok";
  const slowCreated = await client.create({
    id: "sbx-slow-keepid",
    displayName: "Slow Keep-ID",
    starcoreId: "budget-star",
    allowDegradedForAdminVerify: true,
  });
  assert.equal(slowCreated.state, "created");
  const createCallRecord = recordedTimeouts.find((c) => c.sub[0] === "container" && c.sub[1] === "create");
  assert.ok(createCallRecord, "Expected container create invocation");
  assert.equal(createCallRecord.timeoutMs, 300_000);
  assert.equal(createCallRecord.sub.includes("keep-id:uid=1000,gid=1000"), true);

  // (b) Container create timeout with empty stderr produces explicit diagnostic AND cleans up partial owned container + volumes
  createBehavior = "timeout_partial";
  await assert.rejects(
    () =>
      client.create({
        id: "sbx-timeout01",
        displayName: "Timeout Cleanup",
        allowDegradedForAdminVerify: true,
      }),
    (err) => {
      assert.equal(isSandboxErrorWithCode(err, "SANDBOX_COMMAND_FAILED", 504), true);
      const msg = err instanceof Error ? err.message : String(err);
      assert.notEqual(msg.trim(), "创建沙盒容器失败：", "Timeout diagnostic must NEVER be blank when stderr is empty");
      assert.match(msg, /Podman 操作 \(container create\) 执行超时/);
      assert.match(msg, /op=container create/);
      assert.match(msg, /timedOut=true/);
      assert.match(msg, /timeoutMs=300000/);
      assert.match(msg, /durationMs=300018/);
      assert.match(msg, /stderr=<empty>/);
      return true;
    },
  );

  const afterTimeoutState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
  assert.equal(
    recordedTimeouts.some((c) => c.sub[0] === "volume" && c.sub[1] === "create" && c.sub.includes("stardust-sbx-sbx-timeout01-home")),
    true,
    "Test must observe newly created home volume before container create times out",
  );
  assert.equal(
    recordedTimeouts.some((c) => c.sub[0] === "volume" && c.sub[1] === "rm" && c.sub.includes("stardust-sbx-sbx-timeout01-home")),
    true,
    "Cleanup must issue volume rm for newly created home volume after create timeout",
  );
  assert.equal(
    Boolean(afterTimeoutState.containers["stardust-sbx-sbx-timeout01"]),
    false,
    "Partial container from timed-out create() must be cleaned up",
  );
  assert.equal(
    Boolean(afterTimeoutState.volumes["stardust-sbx-sbx-timeout01-home"]),
    false,
    "Newly created home volume from timed-out create() must be cleaned up",
  );
  assert.equal(
    Boolean(afterTimeoutState.volumes["stardust-sbx-sbx-timeout01-output"]),
    false,
    "Newly created output volume from timed-out create() must be cleaned up",
  );
  // Foreign resources & previously created valid sandbox (and its volumes!) must remain untouched!
  assert.equal(Boolean(afterTimeoutState.containers["stardust-sbx-sbx-foreign01"]), true);
  assert.equal(Boolean(afterTimeoutState.volumes["stardust-sbx-sbx-foreign01-home"]), true);
  assert.equal(Boolean(afterTimeoutState.containers["stardust-sbx-sbx-slow-keepid"]), true);
  assert.equal(Boolean(afterTimeoutState.volumes["stardust-sbx-sbx-slow-keepid-home"]), true);
  assert.equal(Boolean(afterTimeoutState.volumes["stardust-sbx-sbx-slow-keepid-output"]), true);

  // (c) Client abort / cancellation during in-flight Worker create() aborts inner Podman create and cleans up partial resources
  createBehavior = "hang_until_abort";
  cancelSignalObservedAborted = false;
  const abortCtrl = new AbortController();
  const enteredPromise = new Promise((resolveEntered) => {
    notifyCancelEntered = () => resolveEntered(undefined);
  });

  const cancelCreatePromise = client.create({
    id: "sbx-cancel01",
    allowDegradedForAdminVerify: true,
    signal: abortCtrl.signal,
  });
  await enteredPromise;
  abortCtrl.abort();

  await assert.rejects(
    () => cancelCreatePromise,
    (err) => isSandboxErrorWithCode(err, "SANDBOX_EXEC_CANCELLED", 499),
  );

  // Wait deterministically for Worker's asynchronous post-abort cleanup to finish
  const cancelCleanupDeadline = Date.now() + 5_000;
  while (Date.now() < cancelCleanupDeadline) {
    const cur = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
    if (
      cancelSignalObservedAborted &&
      !cur.containers["stardust-sbx-sbx-cancel01"] &&
      !cur.volumes["stardust-sbx-sbx-cancel01-home"] &&
      !cur.volumes["stardust-sbx-sbx-cancel01-output"]
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const afterCancelState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
  assert.equal(cancelSignalObservedAborted, true, "Worker must propagate client cancellation to in-flight Podman create");
  assert.equal(Boolean(afterCancelState.containers["stardust-sbx-sbx-cancel01"]), false);
  assert.equal(Boolean(afterCancelState.volumes["stardust-sbx-sbx-cancel01-home"]), false);
  assert.equal(Boolean(afterCancelState.volumes["stardust-sbx-sbx-cancel01-output"]), false);

  // (d) reconfigureMounts cumulative timeout budgets (commit=180s, create=300s) & rollback preservation on staging timeout
  await storage.updateStarcorePermissions("budget-star", { sandboxDirectories: ["pack-a", "pack-b"] });
  recordedTimeouts.length = 0;
  createBehavior = "timeout_reconf_stage";

  await assert.rejects(
    () => client.reconfigureMounts("sbx-slow-keepid", { allowDegradedForAdminVerify: true }),
    (err) => {
      assert.equal(isSandboxErrorWithCode(err, "SANDBOX_COMMAND_FAILED", 504), true);
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /op=container create/);
      assert.match(msg, /timedOut=true/);
      return true;
    },
  );

  const commitCallRecord = recordedTimeouts.find((c) => c.sub[0] === "container" && c.sub[1] === "commit");
  const stageCreateRecord = recordedTimeouts.find((c) => c.sub[0] === "container" && c.sub[1] === "create");
  assert.ok(commitCallRecord, "reconfigureMounts must execute container commit");
  assert.equal(commitCallRecord.timeoutMs, 180_000);
  assert.ok(stageCreateRecord, "reconfigureMounts must execute staging container create");
  assert.equal(stageCreateRecord.timeoutMs, 300_000);

  const afterFailedReconf = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
  assert.equal(
    Boolean(afterFailedReconf.containers["stardust-sbx-sbx-slow-keepid"]),
    true,
    "Original sandbox container MUST be preserved when staging create times out during reconfigureMounts",
  );
  assert.equal(
    Object.keys(afterFailedReconf.containers).some((k) => k.startsWith("stardust-sbx-stage-")),
    false,
    "Partial staging container must be cleaned up on reconfigureMounts failure",
  );
  assert.equal(
    Object.keys(afterFailedReconf.images ?? {}).some((k) => k.includes("-rootfs-snap-")),
    false,
    "Temporary committed rootfs snapshot image must be cleaned up when staging create fails",
  );
  assert.equal(
    Boolean(afterFailedReconf.volumes["stardust-sbx-sbx-slow-keepid-home"]),
    true,
    "Pre-existing persistent home volume MUST NOT be deleted when reconfigureMounts fails!",
  );
  assert.equal(
    Boolean(afterFailedReconf.volumes["stardust-sbx-sbx-slow-keepid-output"]),
    true,
    "Pre-existing persistent output volume MUST NOT be deleted when reconfigureMounts fails!",
  );

  // Subsequent reconfigureMounts succeeds cleanly once create finishes within budget
  createBehavior = "normal";
  const reconfigured = await client.reconfigureMounts("sbx-slow-keepid", { allowDegradedForAdminVerify: true });
  assert.equal(reconfigured.mountStatus.reconfigurationRequired, false);
  assert.deepEqual(
    reconfigured.mountStatus.mounts.map((m) => m.mountPath),
    ["/mnt/pack-a", "/mnt/pack-b"],
  );

  // (e) Cross-platform static verification of directPodmanRuntime & shell script invariants
  assert.equal(typeof PodmanRuntime, "function");
  const installScriptText = readFileSync(join(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh"), "utf8");
  assert.equal(
    /mktemp\s+\/tmp\//.test(installScriptText),
    false,
    "install-linux-runtime.sh must not create temp files in world-writable sticky /tmp",
  );
  assert.equal(
    /open\(report_path,\s*"w"/.test(installScriptText),
    false,
    "install-linux-runtime.sh must never open the unprivileged raw report for in-place root writing (breaks under fs.protected_regular=2)",
  );
  assert.equal(
    /if\s+enrich_and_install_verification_report\b/.test(installScriptText),
    true,
    "install-linux-runtime.sh must capture enrich_and_install_verification_report exit status via explicit if/else without toggling set -e",
  );
  assert.equal(
    /^[ \t]*set[ \t]+[+-]e\b/m.test(installScriptText),
    false,
    "install-linux-runtime.sh must not toggle global `set +e` / `set -e` inside functions",
  );

  const buildScriptText = readFileSync(join(process.cwd(), "scripts", "sandbox", "build-base-image.sh"), "utf8");
  assert.match(buildScriptText, /--userns\s+keep-id:uid=1000,gid=1000/);
  assert.match(buildScriptText, /正在初始化镜像用户命名空间映射/);
  assert.equal(
    /\bcontainer\s+(start|run|exec)\b/.test(buildScriptText),
    false,
    "build-base-image.sh mapping warmup must NEVER start a container or execute code",
  );
  assert.equal(
    /type=volume/.test(buildScriptText),
    false,
    "build-base-image.sh mapping warmup must NEVER create persistent named volumes",
  );
});

test("9. Real Linux fs.protected_regular=2 / sticky-dir safe verification report handoff, failure propagation, and build-base-image.sh keep-id warmup execution", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux 实机脚本报告交接与镜像映射预热子进程测试仅在 Linux 运行（Linux CI 强制 0 skip）");
    return;
  }
  assert.notEqual(process.getuid?.(), 0, "Test must run as an unprivileged non-root Linux user");

  const baseDir = makeTempDir("stardust-handoff-");
  t.after(() => safeRm(baseDir));

  const installScriptPath = resolve(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh");
  const buildScriptPath = resolve(process.cwd(), "scripts", "sandbox", "build-base-image.sh");

  // Create a sticky (01777) parent directory to prove handoff works even when parent has S_ISVTX under fs.protected_regular=2
  const stickyHandoffParent = join(baseDir, "sticky-parent");
  const stardustRoot = join(baseDir, "opt-stardust");
  const sharedDir = join(stardustRoot, "shared");
  const dataDir = join(sharedDir, "data");
  const runtimeRoot = join(baseDir, "var-lib-stardust-sandbox");
  for (const d of [stickyHandoffParent, stardustRoot, sharedDir, dataDir, runtimeRoot]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  chmodSync(stickyHandoffParent, 0o1777);
  assert.equal(
    lstatSync(stickyHandoffParent).mode & 0o1777,
    0o1777,
    "stickyHandoffParent must carry sticky bit 01777 to mirror /tmp / fs.protected_regular=2 semantics",
  );

  const installMetaId = "12345678-1234-4123-8123-123456789abc";
  writeFileSync(
    join(dataDir, "sandbox-installation.json"),
    `${JSON.stringify({ installationId: installMetaId }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const deployMetaPath = join(stardustRoot, "deployment.json");
  writeFileSync(deployMetaPath, `${JSON.stringify({ storageMode: "existing_mount" }, null, 2)}\n`, { mode: 0o600 });

  const validRawReportObj = {
    format: 1,
    verifiedAt: "2026-12-11T02:00:00.000Z",
    bootId: "11111111-2222-4333-8444-555555555555",
    platform: "linux",
    arch: "x64",
    podmanVersion: "5.4.2",
    baseImage: "localhost/stardust-sandbox-base:debian13-s1",
    baseImageId: "sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
    baseImageSizeBytes: 182000000,
    overallPassed: true,
    capabilities: {
      status: "available",
      probeMode: "verified",
      podmanVersion: "5.4.2",
      baseImageId: "sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
      storageDriver: "overlay",
      cgroupVersion: "v2",
      diskHardQuotaAvailable: false,
      diskProtection: {
        dedicatedVolumeMounted: true,
        volumeBackingType: "dedicated_mount",
        volumeProtectionVerified: true,
        runtimeTotalLimitBytes: 8589934592,
        effectiveProtectionLevel: "runtime_volume_isolation",
      },
    },
    scenarios: ["A", "B", "C", "D", "E", "F", "G", "H"].map((id) => ({
      id,
      name: `Scenario ${id}`,
      passed: true,
      durationMs: 25,
      summary: "ok",
    })),
  };

  const validReportFixture = join(baseDir, "valid-raw-report-fixture.json");
  writeFileSync(validReportFixture, `${JSON.stringify(validRawReportObj, null, 2)}\n`, { mode: 0o600 });

  /**
   * @param {string} name
   * @param {string} body
   * @param {{ expectedSbUid?: number }} [opts]
   */
  const runHandoffCase = (name, body, opts = {}) => {
    const producerScript = join(baseDir, `producer-${name}.sh`);
    writeFileSync(producerScript, `#!/usr/bin/env bash\nset -Eeuo pipefail\n${body}\n`, { mode: 0o700 });
    const extraArgs = opts.expectedSbUid !== undefined ? ["--expected-sb-uid", String(opts.expectedSbUid)] : [];
    return spawnSync(
      "bash",
      [
        installScriptPath,
        "__test-report-handoff",
        "--stardust-root",
        stardustRoot,
        "--runtime-root",
        runtimeRoot,
        "--producer-script",
        producerScript,
        ...extraArgs,
      ],
      {
        env: {
          PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          STARDUST_SANDBOX_INTERNAL_TEST: "1",
          STARDUST_SANDBOX_HANDOFF_PARENT: stickyHandoffParent,
          STARDUST_SANDBOX_TEST_DEPLOYMENT_META: deployMetaPath,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
  };

  const finalReportPath = join(dataDir, "sandbox-verification-report.json");

  // 9.1 Happy path: private 0710/0700 non-sticky handoff -> read-only provenance check -> root staging -> atomic 0600 install
  const okRes = runHandoffCase(
    "valid",
    [
      'raw_out="$1"',
      'handoff_root="$2"',
      // Verify handoff directory modes inside producer: 0710 root (no sticky bit) & 0700 unprivileged-out (no sticky bit)
      '[[ $(stat -c "%a" "$handoff_root") == "710" ]]',
      '[[ $(stat -c "%a" "$(dirname "$raw_out")") == "700" ]]',
      `install -m 0600 ${JSON.stringify(validReportFixture)} "$raw_out"`,
    ].join("\n"),
  );
  assert.equal(okRes.status, 0, `Valid report handoff failed:\nSTDOUT:${okRes.stdout}\nSTDERR:${okRes.stderr}`);
  assert.match(okRes.stdout, /已将实机自检报告写入/);
  assert.equal(existsSync(finalReportPath), true);
  assert.equal(lstatSync(finalReportPath).mode & 0o7777, 0o600);
  assert.equal(
    readdirSync(stickyHandoffParent).filter((n) => n.startsWith("stardust-s1-handoff.")).length,
    0,
    "Temporary handoff directory must be cleaned up after success",
  );
  assert.equal(
    readdirSync(dataDir).filter((n) => n.startsWith(".sandbox-verification-report.")).length,
    0,
    "Atomic install temporary files must not leak in shared/data",
  );

  const installedReport = /** @type {SandboxVerificationReport} */ (JSON.parse(readFileSync(finalReportPath, "utf8")));
  assert.equal(installedReport.overallPassed, true);
  assert.ok(installedReport.environmentIdentity, "Enriched report must contain environmentIdentity");
  assert.equal(installedReport.environmentIdentity.installationId, installMetaId);
  assert.equal(installedReport.environmentIdentity.runtimeUid, process.getuid?.());
  assert.equal(installedReport.environmentIdentity.subuidRange, "100000:65536");
  assert.equal(installedReport.environmentIdentity.subgidRange, "100000:65536");
  assert.equal(installedReport.environmentIdentity.storageMode, "existing_mount");

  const sentinelReportBytes = readFileSync(finalReportPath, "utf8");

  // 9.2 Corrupt JSON -> rejected with REPORT_INSTALL_FAILED, specific Python diagnostic preserved, no false success message, pre-existing report preserved, temp cleaned
  const badJsonRes = runHandoffCase(
    "corrupt-json",
    ['raw_out="$1"', 'printf "{invalid-json\\n" > "$raw_out"', 'chmod 0600 "$raw_out"'].join("\n"),
  );
  assert.notEqual(badJsonRes.status, 0, "Corrupt JSON report must fail closed");
  assert.match(badJsonRes.stderr, /RAW_REPORT_INVALID_JSON/);
  assert.match(badJsonRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(badJsonRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes, "Existing report must not be overwritten");
  assert.equal(readdirSync(stickyHandoffParent).length, 0, "Failed handoff must clean up temporary handoff directory");

  // 9.3 Loose permissions (0644) -> rejected, existing report preserved
  const badModeRes = runHandoffCase(
    "loose-mode",
    [`install -m 0644 ${JSON.stringify(validReportFixture)} "$1"`].join("\n"),
  );
  assert.notEqual(badModeRes.status, 0);
  assert.match(badModeRes.stderr, /RAW_REPORT_MODE_UNSAFE/);
  assert.match(badModeRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(badModeRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.4 Wrong owner UID -> rejected, existing report preserved
  const wrongUidRes = runHandoffCase(
    "wrong-uid",
    [`install -m 0600 ${JSON.stringify(validReportFixture)} "$1"`].join("\n"),
    { expectedSbUid: (process.getuid?.() ?? 1000) + 1 },
  );
  assert.notEqual(wrongUidRes.status, 0);
  assert.match(wrongUidRes.stderr, /UID_MISMATCH/);
  assert.match(wrongUidRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(wrongUidRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.5 Symlink replacement -> rejected, existing report preserved
  const symlinkRes = runHandoffCase(
    "symlink-attack",
    [`ln -s ${JSON.stringify(validReportFixture)} "$1"`].join("\n"),
  );
  assert.notEqual(symlinkRes.status, 0);
  assert.match(symlinkRes.stderr, /RAW_REPORT_NOT_REGULAR/);
  assert.match(symlinkRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(symlinkRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.6 Hardlink replacement (nlink > 1) -> rejected, existing report preserved
  const hardlinkRes = runHandoffCase(
    "hardlink-attack",
    [`ln ${JSON.stringify(validReportFixture)} "$1"`].join("\n"),
  );
  assert.notEqual(hardlinkRes.status, 0);
  assert.match(hardlinkRes.stderr, /RAW_REPORT_HARDLINK/);
  assert.match(hardlinkRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(hardlinkRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.7 Sticky / world-writable unprivileged output directory -> rejected, existing report preserved
  const stickyOutDirRes = runHandoffCase(
    "sticky-unpriv-dir",
    [
      `install -m 0600 ${JSON.stringify(validReportFixture)} "$1"`,
      'chmod 1777 "$(dirname "$1")"',
    ].join("\n"),
  );
  assert.notEqual(stickyOutDirRes.status, 0);
  assert.match(stickyOutDirRes.stderr, /RAW_PARENT_MODE_UNSAFE/);
  assert.match(stickyOutDirRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(stickyOutDirRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.8 Producer exits 0 without producing a report file -> rejected with REPORT_INSTALL_FAILED
  const missingOutRes = runHandoffCase("missing-report", "true");
  assert.notEqual(missingOutRes.status, 0);
  assert.match(missingOutRes.stderr, /@@STARDUST_ERROR:REPORT_INSTALL_FAILED@@/);
  assert.doesNotMatch(missingOutRes.stdout, /已验证通过/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.8b Coexisting self-check failure (exit 1) AND report handoff failure (corrupt JSON):
  //      must preserve existing report, clean up temp dirs, retain Python diagnostic + REPORT_INSTALL_FAILED note, and emit SELF_CHECK_FAILED!
  const dualFailRes = runHandoffCase(
    "dual-selfcheck-and-handoff-fail",
    ['raw_out="$1"', 'printf "{broken-dual-fail\\n" > "$raw_out"', 'chmod 0600 "$raw_out"', "exit 1"].join("\n"),
  );
  assert.notEqual(dualFailRes.status, 0);
  assert.match(dualFailRes.stderr, /RAW_REPORT_INVALID_JSON/);
  assert.match(dualFailRes.stderr, /REPORT_INSTALL_FAILED/);
  assert.match(dualFailRes.stderr, /@@STARDUST_ERROR:SELF_CHECK_FAILED@@/);
  assert.doesNotMatch(dualFailRes.stdout, /已将实机自检报告写入/);
  assert.doesNotMatch(dualFailRes.stdout, /已验证通过/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes, "Dual failure must preserve previous valid report");
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.8c Coexisting self-check failure (exit 1) WITHOUT report file (e.g. early crash):
  //      must preserve existing report, clean up temp dirs, and emit SELF_CHECK_FAILED!
  const crashNoReportRes = runHandoffCase("selfcheck-crash-no-report", "exit 2");
  assert.notEqual(crashNoReportRes.status, 0);
  assert.match(crashNoReportRes.stderr, /@@STARDUST_ERROR:SELF_CHECK_FAILED@@/);
  assert.doesNotMatch(crashNoReportRes.stdout, /已将实机自检报告写入/);
  assert.equal(readFileSync(finalReportPath, "utf8"), sentinelReportBytes);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.8d Self-check failure (exit 1) WITH valid structured failure report (overallPassed=false):
  //      must install enriched failure report for WebUI inspection AND still exit non-zero with SELF_CHECK_FAILED!
  const failedReportFixture = join(baseDir, "failed-raw-report-fixture.json");
  writeFileSync(
    failedReportFixture,
    `${JSON.stringify({ ...validRawReportObj, overallPassed: false }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const validFailReportRes = runHandoffCase(
    "selfcheck-fail-valid-report",
    [`install -m 0600 ${JSON.stringify(failedReportFixture)} "$1"`, "exit 1"].join("\n"),
  );
  assert.notEqual(validFailReportRes.status, 0);
  assert.match(validFailReportRes.stderr, /@@STARDUST_ERROR:SELF_CHECK_FAILED@@/);
  assert.match(validFailReportRes.stdout, /已将实机自检报告写入/);
  assert.doesNotMatch(validFailReportRes.stdout, /已验证通过/);
  const installedFailReport = /** @type {SandboxVerificationReport} */ (JSON.parse(readFileSync(finalReportPath, "utf8")));
  assert.equal(installedFailReport.overallPassed, false);
  assert.equal(installedFailReport.environmentIdentity?.installationId, installMetaId);
  assert.equal(readdirSync(stickyHandoffParent).length, 0);

  // 9.9 Execute build-base-image.sh against fake Podman & Pasta: verify post-build keep-id mapping warmup & cleanup
  const buildRtRoot = join(baseDir, "warmup-rt-root");
  const buildRunRoot = join(baseDir, "warmup-runroot");
  mkdirSync(buildRtRoot, { recursive: true, mode: 0o700 });
  mkdirSync(buildRunRoot, { recursive: true, mode: 0o700 });
  const fakePodman = createFakePodmanExecutable(baseDir, buildRtRoot);
  const fakePasta = join(baseDir, "fake-pasta");
  writeFileSync(fakePasta, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'pasta 2025_02_17'; exit 0; fi\nexit 0\n", {
    mode: 0o755,
  });
  chmodSync(fakePasta, 0o755);

  const buildOkRes = spawnSync("bash", [buildScriptPath, "--tag", "localhost/stardust-sandbox-base:warmup-test"], {
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      STARDUST_SANDBOX_RUNTIME_ROOT: buildRtRoot,
      STARDUST_SANDBOX_RUNROOT: buildRunRoot,
      STARDUST_SANDBOX_INTERNAL_TEST: "1",
      STARDUST_SANDBOX_TEST_PODMAN_BIN: fakePodman.scriptPath,
      STARDUST_SANDBOX_TEST_PASTA_BIN: fakePasta,
      STARDUST_SANDBOX_TEST_SKIP_TUN_CHECK: "1",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(buildOkRes.status, 0, `build-base-image.sh failed:\nSTDOUT:${buildOkRes.stdout}\nSTDERR:${buildOkRes.stderr}`);
  assert.match(buildOkRes.stdout, /正在初始化镜像用户命名空间映射/);
  assert.match(buildOkRes.stdout, /镜像用户命名空间映射初始化完成/);

  const buildState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
  const subCalls = buildState.calls.map((argv) => {
    let idx = 0;
    while (idx < argv.length) {
      const token = argv[idx];
      if (!token || !token.startsWith("--") || token === "--version") break;
      if (token === "--root" || token === "--runroot" || token === "--cgroup-manager") idx += 2;
      else idx += 1;
    }
    return argv.slice(idx);
  });
  assert.equal(subCalls[0]?.[0], "build");
  assert.deepEqual(subCalls[1]?.slice(0, 2), ["image", "inspect"]);
  assert.deepEqual(subCalls[2]?.slice(0, 2), ["container", "create"]);
  assert.equal(subCalls[2]?.includes("keep-id:uid=1000,gid=1000"), true);
  assert.equal(subCalls[2]?.includes("1000:1000"), true);
  assert.equal(subCalls[2]?.includes("none"), true);
  assert.equal(
    subCalls[2]?.some((arg) => arg.includes("io.stardust.managed")),
    false,
    "Warmup container must NOT carry io.stardust.managed label",
  );
  assert.equal(
    subCalls[2]?.some((arg) => arg.includes("type=volume")),
    false,
    "Warmup container must NOT mount persistent volumes",
  );
  assert.deepEqual(subCalls[3]?.slice(0, 3), ["container", "rm", "-f"]);
  assert.deepEqual(subCalls[4]?.slice(0, 2), ["container", "exists"]);
  assert.equal(
    subCalls.some((c) => c[0] === "container" && (c[1] === "start" || c[1] === "run" || c[1] === "exec")),
    false,
    "Warmup must NEVER start or execute inside the container",
  );
  assert.deepEqual(Object.keys(buildState.containers), [], "Zero warmup containers may remain after build");
  assert.deepEqual(Object.keys(buildState.volumes), [], "Zero volumes may be created during build warmup");

  // 9.10 Warmup failure cleanup path: EXIT trap removes partial warmup container and exits non-zero
  writeFileSync(fakePodman.controlPath, JSON.stringify({ failLs: false, failStop: false, failWarmupCreate: true }, null, 2));
  const buildFailRes = spawnSync("bash", [buildScriptPath, "--tag", "localhost/stardust-sandbox-base:warmup-fail"], {
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      STARDUST_SANDBOX_RUNTIME_ROOT: buildRtRoot,
      STARDUST_SANDBOX_RUNROOT: buildRunRoot,
      STARDUST_SANDBOX_INTERNAL_TEST: "1",
      STARDUST_SANDBOX_TEST_PODMAN_BIN: fakePodman.scriptPath,
      STARDUST_SANDBOX_TEST_PASTA_BIN: fakePasta,
      STARDUST_SANDBOX_TEST_SKIP_TUN_CHECK: "1",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.notEqual(buildFailRes.status, 0, "Warmup failure must propagate non-zero exit code");
  const afterFailBuildState = /** @type {FakePodmanState} */ (JSON.parse(readFileSync(fakePodman.statePath, "utf8")));
  assert.deepEqual(
    Object.keys(afterFailBuildState.containers),
    [],
    "EXIT trap must clean up partial warmup container even when warmup create fails",
  );
});
