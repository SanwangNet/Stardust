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
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
const runtimeRoot = realpathSync(mkdtempSync(join(baseTmp, "stardust-oci-verify-")));
const simCoreRoot = realpathSync(mkdtempSync(join(baseTmp, "stardust-oci-simcore-")));
const runRoot = join(runtimeRoot, "runroot");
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

try {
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
  const buildStart = Date.now();
  const buildRes = spawnSync("bash", [buildScriptPath, "--tag", imageTag], {
    env: podmanEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (buildRes.stdout) process.stdout.write(buildRes.stdout);
  if (buildRes.stderr) process.stderr.write(buildRes.stderr);
  assert.equal(
    buildRes.status,
    0,
    `Official base image build failed (exit=${buildRes.status}):\n${buildRes.stderr || buildRes.stdout}`,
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

  // 6a. Verify test resource cleanup, production container non-interference, and Core data integrity
  //     BEFORE asserting selfCheckRes.status === 0 so cleanup correctness is verified even on failure!
  const postPs = runPodman(["container", "ls", "--all", "--format", "{{.Names}}"]);
  const remainingContainers = postPs.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  assert.deepEqual(
    remainingContainers,
    [preExternalContainer, preProdFrozenContainer, preProdRunningContainer].sort(),
    `Self-check leaked test containers or deleted pre-existing containers: ${JSON.stringify(remainingContainers)}`,
  );

  const postVolumes = runPodman(["volume", "ls", "--format", "{{.Name}}"])
    .stdout.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(
    postVolumes.some((v) => v.includes("sbx-chk-")),
    false,
    `Self-check leaked test volumes: ${JSON.stringify(postVolumes)}`,
  );

  const postImages = runPodman(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])
    .stdout.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(
    postImages.some((im) => im.includes("sbx-chk-")),
    false,
    `Self-check leaked committed rootfs snapshot images: ${JSON.stringify(postImages)}`,
  );
  assert.equal(
    postImages.includes(imageTag),
    true,
    `Official base image ${imageTag} must remain intact after self-check`,
  );

  for (const [dirLabel, dirPath, beforeSet] of /** @type {const} */ ([
    [baseTmp, baseTmp, preTmpEntries],
    ["/var/tmp", "/var/tmp", preVarTmpEntries],
    ["runtimeRoot/tmp", join(runtimeRoot, "tmp"), preRtTmpEntries],
  ])) {
    const afterSet = listSelfCheckTempEntries(dirPath);
    const leaked = [...afterSet].filter((name) => !beforeSet.has(name));
    assert.deepEqual(leaked, [], `Self-check leaked temporary workdir in ${dirLabel}: ${JSON.stringify(leaked)}`);
  }

  // 6b. Confirm pre-existing external, running production, and frozen production containers kept their exact states!
  for (const [cName, expectedRunning, expectedPaused] of /** @type {const} */ ([
    [preExternalContainer, true, false],
    [preProdRunningContainer, true, false],
    [preProdFrozenContainer, true, true],
  ])) {
    const stInspect = runPodman(["container", "inspect", "--format", "json", "--", cName]);
    const stObj = /** @type {Array<{ State?: { Running?: boolean; Paused?: boolean } }>} */ (
      JSON.parse(stInspect.stdout)
    )[0];
    assert.equal(
      stObj?.State?.Running,
      expectedRunning,
      `Pre-existing container ${cName} Running state changed during self-check`,
    );
    assert.equal(
      stObj?.State?.Paused,
      expectedPaused,
      `Pre-existing container ${cName} Paused state changed during self-check`,
    );
  }

  // 6c. Confirm simulated Core data, Storage, and production Worker state were not modified
  assert.equal(readFileSync(coreSentinelPath, "utf8"), coreSentinelContent);
  assert.deepEqual(readdirSync(simCoreDataDir), ["core-sentinel.json"]);
  assert.equal(readFileSync(storageSentinelPath, "utf8"), storageSentinelContent);
  assert.deepEqual(readdirSync(simCoreStorageDir), ["user-note.txt"]);
  assert.equal(readFileSync(workerSentinelPath, "utf8"), workerSentinelContent);
  assert.deepEqual(readdirSync(prodWorkerStateDir), ["prod-worker-sentinel.json"]);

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
      `- **Live A–H Self-Check (\`TMPDIR=$runtime_root/tmp\`)**: **${passedCount}/${reportJson.scenarios.length} scenarios passed** (\`${selfCheckDurationSec}s\`), zero leaked containers/volumes/tempdirs, running & frozen production containers untouched`,
    ];
    for (const fs of failedScenarios) {
      summaryLines.push(
        `  - **FAIL Scenario ${fs.id} (${fs.name})**: \`${fs.error ?? fs.summary}\` — \`${JSON.stringify(fs.details ?? {})}\``,
      );
    }
    summaryLines.push("");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines.join("\n"), "utf8");
  }

  // 6d. Strictly enforce exit code 0 and complete A–H pass
  assert.equal(
    selfCheckRes.status,
    0,
    `verify-linux-runtime.mjs A–H live self-check failed (exit=${selfCheckRes.status}); preserved report at ${preservedReportPath}`,
  );
  assert.deepEqual(
    reportJson.scenarios.map((s) => s.id),
    ["A", "B", "C", "D", "E", "F", "G", "H"],
    "Report scenarios must contain exact complete A–H list",
  );
  for (const sc of reportJson.scenarios) {
    assert.equal(sc.passed, true, `Scenario ${sc.id} (${sc.name}) did not pass: ${sc.error ?? sc.summary}`);
  }
  assert.equal(reportJson.overallPassed, true, "Report overallPassed must be true");

  console.log(
    `[Stardust OCI Verify] 全部真实 Rootless Podman OCI 基础镜像与 A–H 实机自检验收通过（镜像大小：${sizeBytes} bytes / ${sizeMiB} MiB，A–H 耗时：${selfCheckDurationSec}s）。`,
  );
} finally {
  runPodman(["container", "unpause", "--", preProdFrozenContainer], { allowFailure: true });
  for (const cName of [containerName, preExternalContainer, preProdRunningContainer, preProdFrozenContainer]) {
    runPodman(["rm", "-f", "--", cName], { allowFailure: true });
  }
  runPodman(["rmi", "-f", "--", imageTag], { allowFailure: true });
  runPodman(["unshare", "rm", "-rf", "--", runtimeRoot], { allowFailure: true });
  rmSync(runtimeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(simCoreRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
