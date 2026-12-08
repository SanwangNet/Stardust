import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const TEST_RELEASE_SHA = "c0ffee1234567890abcdef1234567890abcdef12";

function makeTempDir(prefix = "stardust-wcli-") {
  const base = process.platform === "linux" && existsSync("/tmp") ? "/tmp" : tmpdir();
  return realpathSync(mkdtempSync(join(base, prefix)));
}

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
 * Constructs a real production-shaped release tree:
 *   <base>/releases/<sha>/apps/server/dist/...
 *   <base>/releases/<sha>/lifecycle/...
 *   <base>/releases/<sha>/version.json
 *   <base>/current -> releases/<sha> (relative directory symlink)
 */
function stageReleaseLayoutWithCurrentSymlink(baseDir, sha = TEST_RELEASE_SHA) {
  const repoRoot = process.cwd();
  const releaseDir = join(baseDir, "releases", sha);
  mkdirSync(join(releaseDir, "apps", "server"), { recursive: true, mode: 0o755 });
  mkdirSync(join(releaseDir, "lifecycle"), { recursive: true, mode: 0o755 });

  cpSync(join(repoRoot, "apps", "server", "dist"), join(releaseDir, "apps", "server", "dist"), {
    recursive: true,
  });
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
    clientViaCurrent: join(currentLink, "apps", "server", "dist", "sandbox-worker-client.js"),
    manageViaCurrent: join(currentLink, "lifecycle", "manage.mjs"),
    runningPortViaCurrent: join(currentLink, "lifecycle", "running-port.mjs"),
  };
}

function createFakePodmanExecutable(workDir, runtimeRoot) {
  const binDir = join(workDir, "fake-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const statePath = join(workDir, "fake-podman-state.json");
  const controlPath = join(workDir, "fake-podman-control.json");
  writeFileSync(
    statePath,
    JSON.stringify({ calls: [], containers: {}, volumes: {} }, null, 2),
    { mode: 0o600 },
  );
  writeFileSync(
    controlPath,
    JSON.stringify({ failLs: false, failStop: false }, null, 2),
    { mode: 0o600 },
  );

  // NOTE: PodmanRuntime.buildCleanPodmanEnv() deliberately strips arbitrary process.env variables,
  // so stateFile, controlFile, and graphRoot MUST be embedded as literal constants in fake-podman.mjs!
  const scriptPath = join(binDir, "fake-podman.mjs");
  writeFileSync(
    scriptPath,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";

const stateFile = ${JSON.stringify(statePath)};
const controlFile = ${JSON.stringify(controlPath)};
const graphRootPath = ${JSON.stringify(join(runtimeRoot, "graphroot"))};
const runRootPath = ${JSON.stringify(join(runtimeRoot, "runroot"))};

const argv = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const ctl = JSON.parse(readFileSync(controlFile, "utf8"));
state.calls.push(argv);

let i = 0;
while (i < argv.length && argv[i].startsWith("--")) {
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

if (sub[0] === "image" && sub[1] === "exists") {
  save();
  process.exit(0);
}

if (sub[0] === "image" && sub[1] === "inspect") {
  save();
  console.log(JSON.stringify([{ Id: "sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff", Size: 182000000 }]));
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

if (sub[0] === "container" && sub[1] === "ls") {
  save();
  if (ctl.failLs) {
    console.error("Error: database lock error");
    process.exit(125);
  }
  const names = Object.keys(state.containers);
  if (sub.includes("json")) {
    console.log(JSON.stringify(names.map((n) => ({
      Names: [n],
      State: state.containers[n].running ? "running" : "exited",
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
  state.containers[cName] = { running: false, paused: false, labels };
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
  console.log(JSON.stringify([{
    Id: "cid-" + cName,
    Name: cName,
    Created: new Date().toISOString(),
    State: {
      Status: entry.paused ? "paused" : (entry.running ? "running" : "exited"),
      Running: Boolean(entry.running),
      Paused: Boolean(entry.paused),
      Pid: entry.running ? 4242 : 0,
      ExitCode: 0,
      OOMKilled: false,
    },
    Config: {
      Image: "localhost/stardust-sandbox-base:debian13-s1",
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
  if (state.containers[cName]) state.containers[cName].running = true;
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

if (sub[0] === "container" && sub[1] === "unpause") {
  const cName = sub[sub.length - 1];
  if (state.containers[cName]) state.containers[cName].paused = false;
  save();
  process.exit(0);
}

save();
process.exit(0);
`,
    { mode: 0o750 },
  );
  chmodSync(scriptPath, 0o750);
  return { scriptPath, statePath, controlPath };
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
  const workerMod = await import(pathToFileURL(staged.workerViaCurrent).href);
  const realUrl = pathToFileURL(staged.workerViaReal).href;
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl, main: true }, staged.workerViaCurrent, []), true);
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl, main: false }, staged.workerViaCurrent, []), false);
  // Fallback path when `meta.main` is undefined: resolves symlink on both sides
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl }, staged.workerViaCurrent, []), true);
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl }, staged.workerViaReal, []), true);
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl }, staged.manageViaCurrent, []), false);
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl }, staged.workerViaCurrent, ["-e"]), false);
  assert.equal(workerMod.isExecutedAsMainModule({ url: realUrl }, undefined, []), false);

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
});

test("2. Real Linux non-root Worker CLI subprocess via current -> releases/<sha> symlink: missing token error, live Unix Socket RPC, Socket Activation FD 3, and --stop-active-containers convergence", async (t) => {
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

  const baseWorkerEnv = {
    ...process.env,
    STARDUST_PODMAN_BINARY: fakePodman,
  };

  // 2.1 Missing token file via `current` symlink -> explicit error message & non-zero exit code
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

  // 2.2 World-readable token file (0644) & TCP socket path -> rejected with non-zero exit code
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

  const tcpSockRes = spawnSync(
    process.execPath,
    [
      "--experimental-sqlite",
      staged.workerViaCurrent,
      "--socket",
      "127.0.0.1:2375",
      "--token-file",
      tokenFile,
      "--runtime-root",
      runtimeRoot,
    ],
    { env: baseWorkerEnv, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(tcpSockRes.status, 1);
  assert.match(tcpSockRes.stderr, /TCP_LISTEN_FORBIDDEN/);

  // 2.3 Valid Resident Worker executed via `current -> releases/<sha>` symlink:
  //     stays alive (does NOT exit after ~221ms) and serves real Unix Domain Socket RPCs!
  const sockResident = join(ipcDir, "worker-resident.sock");
  const residentChild = spawn(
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

  let residentStdout = "";
  let residentStderr = "";
  residentChild.stdout.setEncoding("utf8");
  residentChild.stderr.setEncoding("utf8");
  residentChild.stdout.on("data", (c) => {
    residentStdout += c;
  });
  residentChild.stderr.on("data", (c) => {
    residentStderr += c;
  });

  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !existsSync(sockResident)) {
      if (residentChild.exitCode !== null) {
        assert.fail(`Worker exited prematurely (code=${residentChild.exitCode}): ${residentStderr}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(sockResident), true, `Unix socket not created: ${residentStderr}`);
    assert.equal(lstatSync(sockResident).isSocket(), true);

    // Wait 400ms (exceeding the 221ms real-machine silent-exit duration) and verify Worker is STILL alive
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(residentChild.exitCode, null, `Worker must stay alive under valid config: ${residentStderr}`);
    assert.match(residentStdout, /\[Stardust Sandbox Worker\] 已启动/);

    const { WorkerSandboxRuntimeClient } = await import(pathToFileURL(staged.clientViaCurrent).href);
    const client = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockResident,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });

    const caps = await client.probe({ mode: "lightweight" });
    assert.equal(caps.workerBridge.connected, true);
    assert.equal(caps.workerBridge.workerPid, residentChild.pid);
    assert.equal(caps.workerBridge.workerSha, TEST_RELEASE_SHA);
    assert.equal(caps.workerBridge.versionMatched, true);
    assert.equal(caps.workerBridge.socketActivation, false);
    assert.equal(caps.podmanInstalled, true, "Fake podman binary must be resolved by real Worker subprocess");

    // Exercise additional structured RPC roundtrip (`list`) over the real Unix Domain Socket
    const listedBefore = await client.list();
    assert.deepEqual(listedBefore, []);

    const pkgEval = client.evaluatePackageInstallBoundary({
      scope: "sandbox_user_package",
      packageSpec: "numpy==2.1.0",
    });
    assert.equal(pkgEval.allowed, true);

    if (caps.failureReasons.length === 0) {
      const created = await client.create({
        id: "sbx-cli-symlink-01",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(created.id, "sbx-cli-symlink-01");
      await client.start("sbx-cli-symlink-01", { allowDegradedForAdminVerify: true });
    } else {
      // On minimal Linux runners lacking /etc/subuid for the CI user, seed the active managed container
      // directly in fake-podman state so `--stop-active-containers` convergence is always tested unconditionally.
      const st = JSON.parse(readFileSync(podmanStatePath, "utf8"));
      st.containers["stardust-sbx-sbx-cli-symlink-01"] = {
        running: true,
        paused: false,
        labels: {
          "io.stardust.sandbox.managed": "true",
          "io.stardust.sandbox.id": "sbx-cli-symlink-01",
        },
      };
      writeFileSync(podmanStatePath, JSON.stringify(st, null, 2));
    }

    const midState = JSON.parse(readFileSync(podmanStatePath, "utf8"));
    assert.equal(midState.containers["stardust-sbx-sbx-cli-symlink-01"]?.running, true);
  } finally {
    if (residentChild.exitCode === null) {
      // Kill with SIGKILL so residentChild's own SIGTERM handler doesn't stop the container before we test `--stop-active-containers` CLI!
      residentChild.kill("SIGKILL");
      await once(residentChild, "exit");
    }
  }

  // 2.4 `--stop-active-containers` executed via `current -> releases/<sha>` symlink MUST actually stop the running container!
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
  const afterStopState = JSON.parse(readFileSync(podmanStatePath, "utf8"));
  assert.equal(
    afterStopState.containers["stardust-sbx-sbx-cli-symlink-01"]?.running,
    false,
    "--stop-active-containers must actually invoke podman container stop",
  );

  // When Podman fails to stop an active container, fails to list containers, OR Podman binary is unavailable,
  // `--stop-active-containers` MUST fail closed (exit 1), NEVER reporting 0!
  {
    const st = JSON.parse(readFileSync(podmanStatePath, "utf8"));
    st.containers["stardust-sbx-sbx-cli-symlink-01"].running = true;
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
    st.containers["stardust-sbx-sbx-cli-symlink-01"].running = false;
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

  // 2.5 Direct realpath execution (`releases/<sha>/apps/server/dist/sandbox-worker.js`) ALSO starts and answers Unix Socket RPC
  const sockDirect = join(ipcDir, "worker-direct.sock");
  const directChild = spawn(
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
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !existsSync(sockDirect)) {
      if (directChild.exitCode !== null) assert.fail("Direct realpath worker exited prematurely");
      await new Promise((r) => setTimeout(r, 40));
    }
    const { WorkerSandboxRuntimeClient } = await import(pathToFileURL(staged.clientViaCurrent).href);
    const directClient = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockDirect,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });
    const directCaps = await directClient.probe({ mode: "lightweight" });
    assert.equal(directCaps.workerBridge.connected, true);
    assert.equal(directCaps.workerBridge.workerPid, directChild.pid);
  } finally {
    if (directChild.exitCode === null) {
      directChild.kill("SIGTERM");
      await once(directChild, "exit");
    }
  }

  // 2.6 Real systemd-compatible Socket Activation (pre-bound AF_UNIX socket on FD 3 + LISTEN_PID + LISTEN_FDS=1)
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
    "os.dup2(s.fileno(), 3)",
    "if s.fileno() != 3: s.close()",
    "os.set_inheritable(3, True)",
    "os.environ['LISTEN_PID'] = str(os.getpid())",
    "os.environ['LISTEN_FDS'] = '1'",
    "os.execv(node_argv[0], node_argv)",
  ].join("\n");

  const saChild = spawn(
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

  let saStderr = "";
  saChild.stderr.setEncoding("utf8");
  saChild.stderr.on("data", (c) => {
    saStderr += c;
  });

  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !existsSync(sockActivatedPath)) {
      if (saChild.exitCode !== null) {
        assert.fail(`Socket-activated worker exited prematurely: ${saStderr}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(sockActivatedPath), true);

    const { WorkerSandboxRuntimeClient } = await import(pathToFileURL(staged.clientViaCurrent).href);
    const saClient = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: coreShared,
      socketPath: sockActivatedPath,
      tokenFilePath: tokenFile,
      coreSha: TEST_RELEASE_SHA,
    });
    const saCaps = await saClient.probe({ mode: "lightweight" });
    assert.equal(saCaps.workerBridge.connected, true);
    assert.equal(saCaps.workerBridge.workerPid, saChild.pid);
    assert.equal(saCaps.workerBridge.socketActivation, true, "Worker must recognize LISTEN_FDS=1 Socket Activation");
    assert.equal(saCaps.workerBridge.workerSha, TEST_RELEASE_SHA);

    // Wait for `--idle-exit-ms 450` clean auto-exit (zero active containers) and confirm socket file is NOT unlinked!
    const [idleCode] = await once(saChild, "exit");
    assert.equal(idleCode, 0, `Idle exit must return status 0: ${saStderr}`);
    assert.equal(
      existsSync(sockActivatedPath) && lstatSync(sockActivatedPath).isSocket(),
      true,
      "Socket-activated Worker must NOT unlink systemd's socket file on idle exit",
    );
  } finally {
    if (saChild.exitCode === null) {
      saChild.kill("SIGKILL");
      await once(saChild, "exit");
    }
  }
});
