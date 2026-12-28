import assert from "node:assert/strict";
import { posix } from "node:path";

export const workerServiceName = "stardust-sandbox-worker.service";
export const workerSocketName = "stardust-sandbox-worker.socket";

/** @param {string} value */
function escapeSpecifiers(value) {
  assert.ok(!/[\x00-\x1f\x7f]/u.test(value), "systemd unit values must not contain control characters");
  return value.replaceAll("%", "%%");
}

/** @param {string} path */
function pathValue(path) {
  assert.ok(posix.isAbsolute(path) && path === path.trimEnd() && !path.includes("\\"),
    "systemd path directives require an absolute path without trailing whitespace or backslashes");
  // These directives consume the entire value as a path, including any quotes.
  return escapeSpecifiers(path);
}

/** @param {string} value */
function quotedWord(value) {
  return '"' + escapeSpecifiers(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

/**
 * Render the socket-activated Worker units used by the OCI acceptance job.
 * @param {{ nodeExecutable: string; workerScriptPath: string; workingDirectory: string;
 *   socketPath: string; tokenFilePath: string; runtimeRoot: string; runRoot: string;
 *   simCoreRoot: string; uid: number; imageTag: string }} config
 */
export function renderCiWorkerUnits(config) {
  const { nodeExecutable, workerScriptPath, workingDirectory, socketPath, tokenFilePath,
    runtimeRoot, runRoot, simCoreRoot, uid, imageTag } = config;
  const xdgRuntimeDir = "/run/user/" + uid;
  const environment = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: posix.join(runtimeRoot, "home"),
    XDG_RUNTIME_DIR: xdgRuntimeDir,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=" + xdgRuntimeDir + "/bus",
    XDG_DATA_HOME: posix.join(runtimeRoot, "xdg-data"),
    XDG_CONFIG_HOME: posix.join(runtimeRoot, "xdg-config"),
    TMPDIR: posix.join(runtimeRoot, "tmp"),
    STARDUST_SANDBOX_SOCKET: socketPath,
    STARDUST_SANDBOX_TOKEN_FILE: tokenFilePath,
    STARDUST_SANDBOX_RUNTIME_ROOT: runtimeRoot,
    STARDUST_SANDBOX_RUNROOT: runRoot,
    STARDUST_SANDBOX_BASE_IMAGE: imageTag,
    STARDUST_SANDBOX_MOUNT_PARENT: posix.join(simCoreRoot, "shared", "storage"),
    STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT: simCoreRoot,
  };
  assert.ok(posix.isAbsolute(nodeExecutable), "Worker Exec command requires an absolute Node.js path");
  // Exec arguments interpret $$ as a literal dollar. The executable itself
  // does not undergo environment-variable expansion. Environment= also keeps $ literal.
  /** @param {...string} args */
  const exec = (...args) => [
    quotedWord(nodeExecutable),
    ...["--experimental-sqlite", workerScriptPath, ...args].map(arg => quotedWord(arg.replaceAll("$", () => "$$"))),
  ].join(" ");
  const condition = "ConditionPathExists=" + pathValue(workerScriptPath);
  return {
    serviceUnit: [
      "[Unit]",
      "Description=Stardust Sandbox Runtime Worker (Rootless Podman Bridge)",
      "After=network.target",
      "PartOf=" + workerSocketName,
      condition,
      "",
      "[Service]",
      "Type=simple",
      "WorkingDirectory=" + pathValue(workingDirectory),
      "UMask=0007",
      ...Object.entries(environment).map(([key, value]) => "Environment=" + quotedWord(key + "=" + value)),
      "PrivateTmp=yes",
      "Delegate=cpu memory pids",
      "KillMode=control-group",
      "TimeoutStopSec=30s",
      "Restart=on-failure",
      "RestartSec=2s",
      "ExecStart=" + exec("--idle-exit-ms", "300000"),
      "ExecStop=" + exec("--stop-active-containers"),
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
    socketUnit: [
      "[Unit]",
      "Description=Stardust Sandbox Runtime Worker Unix Socket",
      condition,
      "",
      "[Socket]",
      "ListenStream=" + pathValue(socketPath),
      // CI runs Core and Worker as the same account and keeps the socket private.
      "DirectoryMode=0700",
      "SocketMode=0600",
      "RemoveOnStop=yes",
      "Service=" + workerServiceName,
      "",
      "[Install]",
      "WantedBy=sockets.target",
      "",
    ].join("\n"),
  };
}
