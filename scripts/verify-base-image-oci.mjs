// @ts-check
/**
 * Real Non-Root Rootless Podman OCI Base Image Build & Runtime Contract Verification.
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
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "linux") {
  console.error(`[Stardust OCI Verify] 当前平台为 ${process.platform}，真实 Rootless Podman OCI 构建验收仅支持在 Linux 环境中执行。`);
  process.exit(1);
}

if (typeof process.getuid === "function" && process.getuid() === 0) {
  console.error("[Stardust OCI Verify] 严禁以 root (UID 0) 执行验收；必须使用非特权账户验证真实 Rootless Podman 构建与运行。");
  process.exit(1);
}

const repoRoot = process.cwd();
const buildScriptPath = resolve(repoRoot, "scripts", "sandbox", "build-base-image.sh");
const containerfilePath = resolve(repoRoot, "containers", "sandbox-base", "Containerfile");
assert.equal(existsSync(buildScriptPath), true, `Missing build script: ${buildScriptPath}`);
assert.equal(existsSync(containerfilePath), true, `Missing Containerfile: ${containerfilePath}`);

const detectedPodmanBin = ["/usr/bin/podman", "/usr/local/bin/podman"].find((p) => existsSync(p));
assert.ok(detectedPodmanBin, "未找到真实的 /usr/bin/podman 或 /usr/local/bin/podman，禁止使用模拟替代。");
const podmanBin = detectedPodmanBin;

const baseTmp = existsSync("/tmp") ? "/tmp" : tmpdir();
const runtimeRoot = realpathSync(mkdtempSync(join(baseTmp, "stardust-oci-verify-")));
const runRoot = join(runtimeRoot, "runroot");
const graphRoot = join(runtimeRoot, "graphroot");
const imageTag = `localhost/stardust-sandbox-base:ci-verify-${process.pid}`;
const containerName = `stardust-oci-verify-${process.pid}`;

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

try {
  // 1. Confirm real Rootless Podman (not rootful, not mocked)
  console.log(`[Stardust OCI Verify] 1/5 校验非特权 Rootless Podman 环境 (UID=${process.getuid?.()})…`);
  const infoRes = runPodman(["info", "--format", "json"]);
  const infoJson = /** @type {{ host?: { security?: { rootless?: boolean }; ociRuntime?: { name?: string } }; version?: { Version?: string } }} */ (
    JSON.parse(infoRes.stdout)
  );
  assert.equal(infoJson.host?.security?.rootless, true, "Podman must run in genuine rootless mode");
  console.log(
    `[Stardust OCI Verify] Podman ${infoJson.version?.Version ?? "unknown"} · OCI=${infoJson.host?.ociRuntime?.name ?? "unknown"} · rootless=true`,
  );

  // 2. Build real Containerfile via official build-base-image.sh
  console.log(`[Stardust OCI Verify] 2/5 构建真实 OCI 基础镜像 (${imageTag})…`);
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
  assert.ok(sizeBytes < 1024 * 1024 * 1024, `Base image exceeded 1 GiB minimal budget: ${sizeBytes} bytes (${sizeMiB} MiB)`);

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
  console.log("[Stardust OCI Verify] 3/5 验证默认用户 (1000:1000) 与 --network=none 执行能力…");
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
  console.log("[Stardust OCI Verify] 4/5 验证持久化沙盒容器 Tini + 保活进程、工具链、目录权限与禁用程序检查…");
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
  console.log("[Stardust OCI Verify] 5/5 验证 Tini 信号转发与容器平滑停止…");
  runPodman(["stop", "-t", "5", "--", containerName]);
  const postStopInspect = runPodman(["container", "inspect", "--format", "json", "--", containerName]);
  const postStopObj = /** @type {Array<{ State?: { Running?: boolean; ExitCode?: number } }>} */ (
    JSON.parse(postStopInspect.stdout)
  )[0];
  assert.equal(postStopObj?.State?.Running, false, "Container must stop cleanly");
  assert.equal(postStopObj?.State?.ExitCode, 0, "Tini + stardust-sandbox-hold must exit 0 on SIGTERM");

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "### Stardust Sandbox S1 Official OCI Base Image Verification",
        `- **Podman Version**: \`${infoJson.version?.Version ?? "unknown"}\` (Rootless, UID \`${process.getuid?.()}\`)`,
        `- **ImageDigest**: \`${img.Id}\``,
        `- **Actual Image Size**: \`${sizeBytes.toLocaleString("en-US")} bytes\` (**${sizeMiB} MiB**)`,
        "- **Default User / Workdir**: `1000:1000` (`agent:agent`) / `/home/agent`",
        "- **Verified Toolchains**: Bash, Python 3, pip, venv, Node.js, npm, Git, Tini + `stardust-sandbox-hold`",
        "- **Network Isolation**: `--network=none` verified (`echo hello` passed, external egress blocked)",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  console.log(
    `[Stardust OCI Verify] 全部真实 Rootless Podman OCI 基础镜像验收通过（大小：${sizeBytes} bytes / ${sizeMiB} MiB）。`,
  );
} finally {
  runPodman(["rm", "-f", "--", containerName], { allowFailure: true });
  runPodman(["rmi", "-f", "--", imageTag], { allowFailure: true });
  runPodman(["unshare", "rm", "-rf", "--", runtimeRoot], { allowFailure: true });
  rmSync(runtimeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
