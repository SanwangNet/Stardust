import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, readFileSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  statfs,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { applicationRoot, runtimePaths } from "./env.js";
import { logger, type LogService } from "./logger.js";
import { inspectWorkerContainerCgroup, workerContainerCgroupParent } from "./sandbox-worker-cgroup.js";
import {
  createInitialUnknownCapabilities,
  DEFAULT_EXEC_MAX_OUTPUT_BYTES,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_SANDBOX_BASE_IMAGE,
  evaluateSandboxPackageBoundary,
  evaluateSandboxVerificationState,
  MAX_EXEC_OUTPUT_BYTES_CEILING,
  MAX_EXEC_TIMEOUT_MS,
  normalizeSandboxResourceLimits,
  PODMAN_CONTAINER_CREATE_TIMEOUT_MS,
  PODMAN_CONTAINER_EXISTS_TIMEOUT_MS,
  PODMAN_CONTAINER_INSPECT_TIMEOUT_MS,
  PODMAN_CONTAINER_REMOVE_TIMEOUT_MS,
  PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
  PODMAN_ROOTFS_COMMIT_TIMEOUT_MS,
  PODMAN_SNAPSHOT_IMAGE_REMOVE_TIMEOUT_MS,
  PODMAN_VOLUME_CREATE_TIMEOUT_MS,
  PODMAN_VOLUME_INSPECT_TIMEOUT_MS,
  PODMAN_VOLUME_REMOVE_TIMEOUT_MS,
  SANDBOX_CONTRACT_VERSION,
  SandboxRuntimeError,
  validateSandboxEnvMap,
  validateSandboxId,
  validateSandboxPosixCwd,
  type AttestedVerificationReportEnvelope,
  type DiskProtectionLevel,
  type ExecConvergenceAction,
  type RootfsPreservationMode,
  type RuntimeCapabilities,
  type RuntimeDiagnosticItem,
  type RuntimeProbeOptions,
  type SandboxCreateRequest,
  type SandboxDiskUsage,
  type SandboxExecuteRequest,
  type SandboxExecuteResult,
  type SandboxMountStatus,
  type SandboxPackageBoundaryEvaluation,
  type SandboxPackageBoundaryRequest,
  type SandboxResourceLimits,
  type SandboxRevocationConvergenceItem,
  type SandboxRevocationConvergenceReport,
  type SandboxRuntime,
  type SandboxRuntimeInstance,
  type SandboxRuntimeState,
  type SandboxState,
  type SandboxVerificationReport,
  type VerifiedReadonlyMount,
  type VolumeBackingType,
} from "./sandbox-runtime.js";
import { SandboxQuarantineStore } from "./sandbox-worker-client.js";
import {
  computeVerificationEnvelopeDigest,
  computeVerificationReportStatSignatureSync,
  inspectVerificationReportFile,
  inspectVerificationReportFileSync,
} from "./sandbox-worker-protocol.js";
import { computeVerifiedMountsFingerprint, type StorageService } from "./storage-service.js";

const TRUSTED_PODMAN_CANDIDATES = ["/usr/bin/podman", "/usr/local/bin/podman"] as const;
const SAFE_PODMAN_ENV_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const BASE_IMAGE_NAME_RE = /^[a-z0-9][a-z0-9._/:@-]{1,190}$/i;

const LABEL_MANAGED = "io.stardust.managed";
const LABEL_INSTALLATION_ID = "io.stardust.installation_id";
const LABEL_SANDBOX_ID = "io.stardust.sandbox_id";
const LABEL_CONTRACT_VERSION = "io.stardust.contract_version";
const LABEL_STARCORE_ID = "io.stardust.starcore_id";
const LABEL_DISPLAY_NAME_B64 = "io.stardust.display_name_b64";
const LABEL_MOUNT_FINGERPRINT = "io.stardust.mount_fingerprint";
const LABEL_MOUNTS_B64 = "io.stardust.mounts_b64";
const LABEL_RESOURCES_B64 = "io.stardust.resources_b64";
const LABEL_ROOTFS_MODE = "io.stardust.rootfs_mode";
const LABEL_IMAGE_ROLE = "io.stardust.image_role";

// Linux capability bit positions (<linux/capability.h>): CAP_SETGID = 6, CAP_SETUID = 7
const CAP_SETGID_BIT = 1n << 6n;
const CAP_SETUID_BIT = 1n << 7n;

export const IN_CONTAINER_EXEC_WRAPPER_SCRIPT = [
  'exec_id="$1"',
  'shift',
  '[ "${1:-}" = "--" ] && shift',
  'base_file="/dev/shm/.stardust-base-$exec_id"',
  'leader_file="/dev/shm/.stardust-leader-$exec_id"',
  'sent_file="/dev/shm/.stardust-exec-$exec_id"',
  'self_t="$(sed \'s/^.*)//\' "/proc/$$/stat" 2>/dev/null || true)"',
  'self_st="$(printf "%s" "$self_t" | awk \'{print $20}\')"',
  'for _sd in /proc/[0-9]*; do _p="${_sd#/proc/}"; [ "$_p" = "$$" ] && continue; [ -r "$_sd/stat" ] || continue; _t="$(sed \'s/^.*)//\' "$_sd/stat" 2>/dev/null || true)"; [ -n "$_t" ] && printf "%s:%s\\n" "$_p" "$(printf "%s" "$_t" | awk \'{print $20}\')"; done > "$base_file" 2>/dev/null || : > "$base_file"',
  'printf "%s %s\\n" "$$" "$self_st" > "$leader_file" 2>/dev/null || true',
  'exec 9>"$sent_file"',
  'rm -f "$sent_file" 2>/dev/null || true',
  '"$@"',
  'rc=$?',
  'exec 9>&- 2>/dev/null || true',
  'rm -f "$base_file" "$leader_file" 2>/dev/null || true',
  'exit "$rc"',
].join("\n");

export const IN_CONTAINER_REAPER_SCRIPT = [
  'target="$1"',
  'other_csv="${2:-}"',
  '[ -n "$target" ] || exit 2',
  'base_file="/dev/shm/.stardust-base-$target"',
  'leader_file="/dev/shm/.stardust-leader-$target"',
  'leader_pid=""',
  'leader_start=""',
  'if [ -r "$leader_file" ]; then',
  '  read -r leader_pid leader_start < "$leader_file" || true',
  'fi',
  'stat_fields() {',
  '  [ -r "/proc/$1/stat" ] || return 1',
  '  _st="$(sed \'s/^.*)//\' "/proc/$1/stat" 2>/dev/null || true)"',
  '  [ -n "$_st" ] || return 1',
  '  printf "%s" "$_st" | awk \'{print $1" "$2" "$3" "$4" "$20}\'',
  '}',
  'in_baseline() {',
  '  [ -r "$base_file" ] && grep -Fqx "$1:$2" "$base_file" 2>/dev/null',
  '}',
  'match_target_pid() {',
  '  p="$1"',
  '  [ "$p" = "$$" ] && return 1',
  '  [ "$p" = "1" ] && return 1',
  '  if [ -r "/proc/$p/environ" ] && tr "\\000" "\\n" < "/proc/$p/environ" 2>/dev/null | grep -qx "__STARDUST_EXEC_ID=$target"; then',
  '    return 0',
  '  fi',
  '  if [ -d "/proc/$p/fd" ] && ls -l "/proc/$p/fd" 2>/dev/null | grep -Fq ".stardust-exec-$target"; then',
  '    return 0',
  '  fi',
  '  if [ -n "$leader_pid" ]; then',
  '    sf="$(stat_fields "$p" || true)"',
  '    if [ -n "$sf" ]; then',
  '      set -- $sf',
  '      ppid="$2"; pgrp="$3"; sess="$4"; pstart="$5"',
  '      if [ "$p" = "$leader_pid" ]; then',
  '        if [ -z "$leader_start" ] || [ "$pstart" = "$leader_start" ]; then',
  '          return 0',
  '        fi',
  '      elif ! in_baseline "$p" "$pstart"; then',
  '        if [ "$ppid" = "$leader_pid" ] || [ "$pgrp" = "$leader_pid" ] || [ "$sess" = "$leader_pid" ]; then',
  '          return 0',
  '        fi',
  '      fi',
  '    fi',
  '  fi',
  '  return 1',
  '}',
  'find_pids() {',
  '  for d in /proc/[0-9]*; do',
  '    pid="${d#/proc/}"',
  '    case "$pid" in *[!0-9]*|"") continue ;; esac',
  '    if match_target_pid "$pid"; then',
  '      printf "%s\\n" "$pid"',
  '    fi',
  '  done',
  '}',
  'pids="$(find_pids)"',
  'if [ -n "$pids" ]; then',
  '  kill -TERM $pids 2>/dev/null || true',
  '  sleep 0.08',
  '  rem="$(find_pids)"',
  '  if [ -n "$rem" ]; then',
  '    kill -KILL $rem 2>/dev/null || true',
  '    sleep 0.05',
  '  fi',
  'fi',
  'final="$(find_pids)"',
  'if [ -n "$final" ]; then',
  '  rm -f "$base_file" "$leader_file" 2>/dev/null || true',
  '  exit 3',
  'fi',
  'if [ ! -r "$base_file" ]; then',
  '  rm -f "$leader_file" 2>/dev/null || true',
  '  exit 42',
  'fi',
  'is_trusted_hold_proc() {',
  '  hp="$1"; hppid="$2"; hstart="$3"',
  '  [ "$hp" != "1" ] || return 1',
  '  [ "$hppid" = "1" ] || return 1',
  '  in_baseline "$hp" "$hstart" || return 1',
  '  [ -r "/proc/$hp/cmdline" ] || return 1',
  '  hm="$(tr "\\000" "\\n" < "/proc/$hp/cmdline" 2>/dev/null | awk \'length($0)>0{n++; a[n]=$0} END{if ((n==1 && a[1]=="/usr/local/bin/stardust-sandbox-hold") || (n==2 && (a[1]=="/bin/sh" || a[1]=="sh") && a[2]=="/usr/local/bin/stardust-sandbox-hold")) print "ok"}\' 2>/dev/null || true)"',
  '  [ "$hm" = "ok" ]',
  '}',
  'is_trusted_hold_sleep_child() {',
  '  sp="$1"; sppid="$2"; ssess="$3"',
  '  [ -n "$hold_pid" ] || return 1',
  '  [ "$sppid" = "$hold_pid" ] || return 1',
  '  [ "$ssess" = "1" ] || return 1',
  '  [ -r "/proc/$sp/cmdline" ] || return 1',
  '  sm="$(tr "\\000" "\\n" < "/proc/$sp/cmdline" 2>/dev/null | awk \'length($0)>0{n++; a[n]=$0} END{if (n==2 && (a[1]=="sleep" || a[1]=="/bin/sleep" || a[1]=="/usr/bin/sleep") && a[2]=="86400") print "ok"}\' 2>/dev/null || true)"',
  '  [ "$sm" = "ok" ]',
  '}',
  'hold_pid=""',
  'for d in /proc/[0-9]*; do',
  '  hp="${d#/proc/}"',
  '  case "$hp" in *[!0-9]*|"") continue ;; esac',
  '  if [ "$hp" = "1" ] || [ "$hp" = "$$" ]; then continue; fi',
  '  hsf="$(stat_fields "$hp" || true)"',
  '  [ -z "$hsf" ] && continue',
  '  set -- $hsf',
  '  if is_trusted_hold_proc "$hp" "$2" "$5"; then',
  '    hold_pid="$hp"',
  '    break',
  '  fi',
  'done',
  'belongs_to_other() {',
  '  p="$1"; pppid="$2"; ppgrp="$3"; psess="$4"',
  '  [ -z "$other_csv" ] && return 1',
  '  OLD_IFS="$IFS"',
  '  IFS=","',
  '  set -- $other_csv',
  '  IFS="$OLD_IFS"',
  '  for oid in "$@"; do',
  '    [ -z "$oid" ] && continue',
  '    if [ -r "/proc/$p/environ" ] && tr "\\000" "\\n" < "/proc/$p/environ" 2>/dev/null | grep -qx "__STARDUST_EXEC_ID=$oid"; then',
  '      return 0',
  '    fi',
  '    if [ -d "/proc/$p/fd" ] && ls -l "/proc/$p/fd" 2>/dev/null | grep -Fq ".stardust-exec-$oid"; then',
  '      return 0',
  '    fi',
  '    oleader="/dev/shm/.stardust-leader-$oid"',
  '    if [ -r "$oleader" ]; then',
  '      olpid=""; olstart=""',
  '      read -r olpid olstart < "$oleader" || true',
  '      if [ -n "$olpid" ]; then',
  '        olf="$(stat_fields "$olpid" || true)"',
  '        olcurstart=""',
  '        if [ -n "$olf" ]; then olcurstart="$(printf "%s" "$olf" | awk \'{print $5}\')"; fi',
  '        if [ -z "$olstart" ] || [ "$olcurstart" = "$olstart" ]; then',
  '          if [ "$p" = "$olpid" ] || [ "$pppid" = "$olpid" ] || [ "$ppgrp" = "$olpid" ] || [ "$psess" = "$olpid" ]; then',
  '            return 0',
  '          fi',
  '        fi',
  '      fi',
  '    fi',
  '  done',
  '  return 1',
  '}',
  'unaccounted=0',
  'for d in /proc/[0-9]*; do',
  '  p="${d#/proc/}"',
  '  case "$p" in *[!0-9]*|"") continue ;; esac',
  '  [ "$p" = "$$" ] && continue',
  '  [ "$p" = "1" ] && continue',
  '  sf="$(stat_fields "$p" || true)"',
  '  [ -z "$sf" ] && continue',
  '  set -- $sf',
  '  st_ch="$1"; st_ppid="$2"; st_pgrp="$3"; st_sess="$4"; st_start="$5"',
  '  [ "$st_ch" = "Z" ] && continue',
  '  [ -z "$st_start" ] && continue',
  '  if in_baseline "$p" "$st_start"; then',
  '    continue',
  '  fi',
  '  if is_trusted_hold_sleep_child "$p" "$st_ppid" "$st_sess"; then',
  '    continue',
  '  fi',
  '  if belongs_to_other "$p" "$st_ppid" "$st_pgrp" "$st_sess"; then',
  '    continue',
  '  fi',
  '  unaccounted=1',
  '  break',
  'done',
  'rm -f "$base_file" "$leader_file" 2>/dev/null || true',
  '[ "$unaccounted" -eq 0 ] || exit 42',
  'exit 0',
].join("\n");

export interface CommandRunOptions {
  env: Readonly<Record<string, string>>;
  stdin?: string | Uint8Array;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onStdoutChunk?: (chunk: Buffer) => void;
  onStderrChunk?: (chunk: Buffer) => void;
}

export interface CommandRunResult {
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  spawnErrorCode?: string;
  timeoutMs?: number;
  durationMs?: number;
}

export type PodmanCommandRunner = (
  executable: string,
  argv: readonly string[],
  options: CommandRunOptions,
) => Promise<CommandRunResult>;

export interface HostProbeInspector {
  platform: NodeJS.Platform;
  arch: string;
  getUid: () => number | null;
  getGid: () => number | null;
  getUsername: () => string | null;
  getHomeDir: () => string | null;
  getXdgRuntimeDir: () => string | null;
  resolveBinary: (candidates: readonly string[]) => Promise<string | null>;
  readTextIfExists: (filePath: string) => Promise<string | null>;
  pathReadableWritable: (dirPath: string) => Promise<{ exists: boolean; writable: boolean }>;
  statfsBytes: (targetPath: string) => Promise<{
    totalBytes?: number | null;
    freeBytes: number | null;
    availableBytes: number | null;
  }>;
  statDeviceId?: (targetPath: string) => Promise<number | null>;
  inspectVolumeBacking?: (
    targetPath: string,
    corePath: string,
  ) => Promise<{ backingType: VolumeBackingType; verified: boolean }>;
  computeDirectoryBytesBounded: (dirPath: string, maxEntries?: number) => Promise<number | null>;
}

export interface PodmanRuntimeOptions {
  dataRoot?: string;
  durableRuntimeRoot?: string;
  appRoot?: string;
  /** Optional isolated directory OUTSIDE STARDUST_STORAGE_ROOT for Podman graphroot/state. */
  sandboxRuntimeRoot?: string;
  /** Optional explicit tmpfs runroot path (e.g. /run/user/<uid>/stardust-podman-runroot). */
  sandboxRunRoot?: string;
  podmanBinary?: string;
  baseImage?: string;
  cgroupManager?: "systemd" | "cgroupfs";
  /** The system Worker initializes this fixed parent before it accepts requests. */
  cgroupParent?: typeof workerContainerCgroupParent;
  storageService?: Pick<StorageService, "verifySandboxMountSources" | "resolveSandboxMountPlan"> & {
    registerSandboxGrantChangeListener?: StorageService["registerSandboxGrantChangeListener"];
  };
  /**
   * Set to true ONLY inside `SandboxWorkerServer`, where Core (`WorkerSandboxRuntimeClient`) enforces
   * `StorageService` authorization policy over IPC while Worker enforces filesystem inode/ACL/subtree safety.
   */
  workerDelegatedAuthMode?: boolean;
  logs?: LogService;
  runner?: PodmanCommandRunner;
  hostInspector?: HostProbeInspector;
}

interface PersistedInstallationMeta {
  format: 1;
  installationId: string;
  createdAt: string;
}

interface StoredMountSummaryItem {
  directory: string;
  directoryId: string;
  mountPath: string;
  sourceRealPath: string;
  dev: number;
  ino: number;
}

function isInsideOrSamePath(parentPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentPath), resolve(candidatePath));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function sanitizeDiagnosticLine(raw: string, maxChars = 320): string {
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/\b(?:Bearer|Basic|QQBot)\s+[^\s,;"']+/gi, "[REDACTED]")
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /\b([A-Za-z0-9_]*(?:TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH)[A-Za-z0-9_]*)\s*([=:])\s*([^\s,;"'`]+|"[^"]*"|'[^']*')/gi,
      "$1$2[REDACTED]",
    )
    .replace(
      /("(?:authToken|ipcToken|apiKey|api_key|secret|password|token|accessToken|refreshToken)"\s*:\s*)"[^"]*"/gi,
      '$1"[REDACTED]"',
    )
    .replace(/\b(?:sk|token|secret|api[-_]?key)[-_][A-Za-z0-9_-]{4,}\b/gi, "[REDACTED]")
    .replace(/(?<!sha256:)(?<!releases\/)\b[a-fA-F0-9]{64}\b/g, "[REDACTED_HEX]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/**
 * Formats a bounded, credential-redacted diagnostic string for any failed Podman command,
 * always recording operation name, `timedOut`, `cancelled`, `timeoutMs`, `durationMs`,
 * `exitCode`, `signalName`, `spawnErrorCode`, and bounded `stdout`/`stderr` so timeouts or
 * empty-stderr exits never produce a blank error message.
 */
export function formatPodmanFailureDiagnostic(
  operation: string,
  res: CommandRunResult,
  fallbackTimeoutMs?: number,
): string {
  const cleanOp = sanitizeDiagnosticLine(operation, 64) || "podman";
  const effectiveTimeoutMs =
    typeof res.timeoutMs === "number" && Number.isFinite(res.timeoutMs)
      ? Math.trunc(res.timeoutMs)
      : typeof fallbackTimeoutMs === "number" && Number.isFinite(fallbackTimeoutMs)
        ? Math.trunc(fallbackTimeoutMs)
        : 0;
  const durationMs =
    typeof res.durationMs === "number" && Number.isFinite(res.durationMs) ? Math.max(0, Math.trunc(res.durationMs)) : 0;
  const cleanStderr = sanitizeDiagnosticLine(res.stderr.toString("utf8"), 200);
  const cleanStdout = sanitizeDiagnosticLine(res.stdout.toString("utf8"), 120);

  let lead: string;
  if (res.timedOut) {
    lead = `Podman 操作 (${cleanOp}) 执行超时（耗时 ${durationMs}ms，预算 ${effectiveTimeoutMs}ms）${cleanStderr ? `：${cleanStderr}` : ""}`;
  } else if (res.cancelled) {
    lead = `Podman 操作 (${cleanOp}) 已取消（耗时 ${durationMs}ms）${cleanStderr ? `：${cleanStderr}` : ""}`;
  } else if (res.spawnErrorCode) {
    lead = `无法启动 Podman 进程 (${cleanOp}, spawnError=${sanitizeDiagnosticLine(res.spawnErrorCode, 40)})`;
  } else if (cleanStderr) {
    lead = cleanStderr;
  } else if (cleanStdout) {
    lead = cleanStdout;
  } else {
    lead = `Podman 操作 (${cleanOp}) 异常退出且未输出错误文本`;
  }

  const metaParts = [
    `op=${cleanOp}`,
    `timedOut=${String(Boolean(res.timedOut))}`,
    `cancelled=${String(Boolean(res.cancelled))}`,
    `timeoutMs=${effectiveTimeoutMs}`,
    `durationMs=${durationMs}`,
    `exitCode=${res.exitCode === null ? "null" : String(res.exitCode)}`,
    `signal=${res.signalName ?? "none"}`,
    `spawnError=${res.spawnErrorCode ? sanitizeDiagnosticLine(res.spawnErrorCode, 40) : "none"}`,
    `stderr=${cleanStderr ? JSON.stringify(cleanStderr) : "<empty>"}`,
    `stdout=${cleanStdout ? JSON.stringify(cleanStdout) : "<empty>"}`,
  ];

  return `${lead} [${metaParts.join(", ")}]`;
}

async function atomicWriteJson0600(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export const defaultPodmanCommandRunner: PodmanCommandRunner = (executable, argv, options) => {
  return new Promise<CommandRunResult>((resolvePromise) => {
    const startedMs = Date.now();
    const effectiveTimeoutMs = Math.max(100, Math.trunc(options.timeoutMs));
    if (options.signal?.aborted) {
      resolvePromise({
        exitCode: null,
        signalName: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: true,
        timeoutMs: effectiveTimeoutMs,
        durationMs: 0,
      });
      return;
    }

    let child;
    try {
      child = spawn(executable, [...argv], {
        shell: false,
        windowsHide: true,
        env: { ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "SPAWN_FAILED";
      resolvePromise({
        exitCode: null,
        signalName: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(code, "utf8"),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
        spawnErrorCode: code,
        timeoutMs: effectiveTimeoutMs,
        durationMs: Math.max(0, Date.now() - startedMs),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill("SIGTERM");
      } catch {}
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 600);
      killEscalationTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, effectiveTimeoutMs);
    timeoutTimer.unref?.();

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      terminateChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - stdoutBytes;
        const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
        options.onStdoutChunk?.(slice);
        if (slice.byteLength < buf.byteLength) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - stderrBytes;
        const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
        options.onStderrChunk?.(slice);
        if (slice.byteLength < buf.byteLength) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    // Write stdin or close immediately so non-interactive commands never block waiting for stdin EOF.
    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) {
        const payload = typeof options.stdin === "string" ? Buffer.from(options.stdin, "utf8") : Buffer.from(options.stdin);
        child.stdin.end(payload);
      } else {
        child.stdin.end();
      }
    }

    const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, spawnErrorCode?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode,
        signalName,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        cancelled,
        timeoutMs: effectiveTimeoutMs,
        durationMs: Math.max(0, Date.now() - startedMs),
        ...(spawnErrorCode ? { spawnErrorCode } : {}),
      });
    };

    child.once("error", (err: NodeJS.ErrnoException) => {
      finish(null, null, err.code ?? "SPAWN_ERROR");
    });

    child.once("close", (code, sig) => {
      finish(code, sig);
    });
  });
};

function createDefaultHostInspector(): HostProbeInspector {
  return {
    platform: process.platform,
    arch: process.arch,
    getUid: () => (typeof process.getuid === "function" ? process.getuid() : null),
    getGid: () => (typeof process.getgid === "function" ? process.getgid() : null),
    getUsername: () => {
      try {
        return userInfo().username || null;
      } catch {
        return null;
      }
    },
    getHomeDir: () => {
      const envHome = process.env.STARDUST_SANDBOX_HOME ?? process.env.HOME;
      if (envHome && isAbsolute(envHome)) return envHome;
      try {
        const h = userInfo().homedir;
        return h && isAbsolute(h) ? h : null;
      } catch {
        return null;
      }
    },
    getXdgRuntimeDir: () => {
      const xdg = process.env.STARDUST_SANDBOX_XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR;
      if (xdg && isAbsolute(xdg)) return xdg;
      if (typeof process.getuid === "function") {
        const candidate = `/run/user/${process.getuid()}`;
        return candidate;
      }
      return null;
    },
    resolveBinary: async (candidates) => {
      for (const candidate of candidates) {
        if (!candidate || !isAbsolute(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) continue;
        try {
          const st = await lstat(candidate);
          const resolved = await realpath(candidate);
          const targetStat = await lstat(resolved);
          if (!targetStat.isFile()) continue;
          if (process.platform !== "win32" && (targetStat.mode & 0o002) !== 0) {
            continue; // Refuse world-writable binary!
          }
          await access(resolved, fsConstants.X_OK);
          void st;
          return resolved;
        } catch {
          continue;
        }
      }
      return null;
    },
    readTextIfExists: async (filePath) => {
      try {
        return await readFile(filePath, "utf8");
      } catch {
        return null;
      }
    },
    pathReadableWritable: async (dirPath) => {
      try {
        const st = await lstat(dirPath);
        if (!st.isDirectory() || st.isSymbolicLink()) return { exists: false, writable: false };
        try {
          await access(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
          return { exists: true, writable: true };
        } catch {
          return { exists: true, writable: false };
        }
      } catch {
        return { exists: false, writable: false };
      }
    },
    statfsBytes: async (targetPath) => {
      try {
        const raw = await statfs(targetPath, { bigint: true });
        const bsize = BigInt(raw.bsize);
        const total = BigInt(raw.blocks) * bsize;
        const free = BigInt(raw.bfree) * bsize;
        const avail = BigInt(raw.bavail) * bsize;
        const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
        return {
          totalBytes: total <= maxSafe ? Number(total) : Number.MAX_SAFE_INTEGER,
          freeBytes: free <= maxSafe ? Number(free) : Number.MAX_SAFE_INTEGER,
          availableBytes: avail <= maxSafe ? Number(avail) : Number.MAX_SAFE_INTEGER,
        };
      } catch {
        return { totalBytes: null, freeBytes: null, availableBytes: null };
      }
    },
    statDeviceId: async (targetPath) => {
      try {
        const st = await lstat(targetPath);
        return st.dev;
      } catch {
        return null;
      }
    },
    inspectVolumeBacking: async (targetPath, corePath) => {
      try {
        const [targetSt, coreSt] = await Promise.all([lstat(targetPath), lstat(corePath)]);
        if (targetSt.dev === coreSt.dev) {
          return { backingType: "shared_filesystem", verified: true };
        }
        if (process.platform !== "linux") {
          return { backingType: "unverified_mount", verified: false };
        }
        const mountInfo = await readFile("/proc/self/mountinfo", "utf8").catch(() => null);
        if (!mountInfo) {
          return { backingType: "unverified_mount", verified: false };
        }
        const resolvedTarget = resolve(targetPath);
        let bestMountPoint = "";
        let bestSource = "";
        for (const line of mountInfo.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const sepPos = line.indexOf(" - ");
          if (sepPos === -1) continue;
          const left = line.slice(0, sepPos).trim().split(/\s+/);
          const right = line.slice(sepPos + 3).trim().split(/\s+/);
          const mp = (left[4] ?? "").replace(/\\040/g, " ");
          const src = (right[1] ?? "").replace(/\\040/g, " ");
          if (!mp) continue;
          if (resolvedTarget === mp || (mp === "/" && bestMountPoint === "") || resolvedTarget.startsWith(`${mp}/`)) {
            if (mp.length >= bestMountPoint.length) {
              bestMountPoint = mp;
              bestSource = src;
            }
          }
        }
        if (!bestMountPoint || !bestSource) {
          return { backingType: "unverified_mount", verified: false };
        }
        const loopMatch = /^\/dev\/(loop\d+)$/.exec(bestSource);
        if (!loopMatch) {
          return { backingType: "dedicated_block_device", verified: true };
        }
        const loopName = loopMatch[1]!;
        const backingPathRaw = await readFile(`/sys/block/${loopName}/loop/backing_file`, "utf8").catch(() => null);
        const backingPath = backingPathRaw?.trim();
        if (!backingPath) {
          return { backingType: "unverified_mount", verified: false };
        }
        const backingSt = await lstat(backingPath).catch(() => null);
        if (!backingSt || typeof backingSt.blocks !== "number") {
          return { backingType: "unverified_mount", verified: false };
        }
        // Distinguish sparse loopback file (`st_blocks * 512 < st_size`) from physically preallocated space!
        const allocatedBytes = backingSt.blocks * 512;
        if (backingSt.dev === coreSt.dev && allocatedBytes < backingSt.size) {
          return { backingType: "sparse_loopback", verified: true };
        }
        return { backingType: "preallocated_loopback", verified: true };
      } catch {
        return { backingType: "unverified_mount", verified: false };
      }
    },
    computeDirectoryBytesBounded: async (dirPath, maxEntries = 25_000) => {
      try {
        const rootSt = await lstat(dirPath);
        if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return null;
        let total = 0;
        let seen = 0;
        const queue = [dirPath];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          let names: string[];
          try {
            names = await readdir(cur);
          } catch {
            return null;
          }
          for (const name of names) {
            if (++seen > maxEntries) return null;
            try {
              const st = await lstat(join(cur, name));
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) queue.push(join(cur, name));
              else if (st.isFile()) total += st.size;
            } catch {
              continue;
            }
          }
        }
        return total;
      } catch {
        return null;
      }
    },
  };
}

function hasSubIdEntry(fileText: string | null, username: string | null, uid: number | null): boolean {
  if (!fileText) return false;
  for (const rawLine of fileText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const [owner, startStr, countStr] = parts as [string, string, string];
    const start = Number(startStr);
    const count = Number(countStr);
    if (!Number.isInteger(start) || !Number.isInteger(count) || count < 1000) continue;
    if ((username && owner === username) || (uid !== null && owner === String(uid))) {
      return true;
    }
  }
  return false;
}

function parseCapBndAllowsSetuidSetgid(procStatusText: string | null): boolean | null {
  if (!procStatusText) return null;
  const match = /^CapBnd:\s*([0-9a-fA-F]{16})\s*$/m.exec(procStatusText);
  if (!match) return null;
  try {
    const mask = BigInt(`0x${match[1]}`);
    return (mask & CAP_SETUID_BIT) !== 0n && (mask & CAP_SETGID_BIT) !== 0n;
  } catch {
    return null;
  }
}

function parseSelfCgroupRelativePath(procCgroupText: string | null): string | null {
  if (!procCgroupText) return null;
  for (const line of procCgroupText.split(/\r?\n/)) {
    if (line.startsWith("0::")) {
      const rel = line.slice(3).trim();
      return rel || "/";
    }
  }
  return null;
}

function encodeLabelJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeLabelJson<T>(encoded: string | undefined): T | null {
  if (!encoded || typeof encoded !== "string") return null;
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export interface RawPhysicalStopEvaluation {
  physicallyStopped: boolean;
  reason: string;
  containerId: string | null;
  rawStatus: string | null;
  exitCode: number | null;
  rawError: string | null;
}

const PHYSICALLY_STOPPED_RAW_STATUSES = new Set(["exited", "stopped", "created", "configured"]);

/**
 * Evaluates whether a raw Podman `container inspect` payload proves that the exact owned container
 * has zero running or paused processes (`Status` in exited/stopped/created/configured,
 * `Running === false`, `Paused === false`, `Restarting !== true`, `Pid <= 0`),
 * strictly decoupled from business `SandboxState` mapping (`error` vs `stopped`).
 */
export function evaluateRawContainerPhysicallyStopped(
  raw: Record<string, unknown> | null | undefined,
  expectations: {
    sandboxId: string;
    installationId: string;
    expectedContainerId?: string | null;
  },
): RawPhysicalStopEvaluation {
  if (!raw || typeof raw !== "object") {
    return {
      physicallyStopped: false,
      reason: "MISSING_INSPECT_PAYLOAD",
      containerId: null,
      rawStatus: null,
      exitCode: null,
      rawError: null,
    };
  }

  const config = (raw.Config as { Labels?: Record<string, string> } | undefined) ?? {};
  const labels = config.Labels ?? {};
  if (
    labels[LABEL_MANAGED] !== "true" ||
    labels[LABEL_INSTALLATION_ID] !== expectations.installationId ||
    labels[LABEL_SANDBOX_ID] !== expectations.sandboxId ||
    labels[LABEL_CONTRACT_VERSION] !== SANDBOX_CONTRACT_VERSION
  ) {
    return {
      physicallyStopped: false,
      reason: "OWNERSHIP_MISMATCH",
      containerId: null,
      rawStatus: null,
      exitCode: null,
      rawError: null,
    };
  }

  const rawId = typeof raw.Id === "string" && raw.Id.trim().length > 0 ? raw.Id.trim() : null;
  if (!rawId) {
    return {
      physicallyStopped: false,
      reason: "MISSING_CONTAINER_ID",
      containerId: null,
      rawStatus: null,
      exitCode: null,
      rawError: null,
    };
  }
  if (expectations.expectedContainerId && rawId !== expectations.expectedContainerId) {
    return {
      physicallyStopped: false,
      reason: "CONTAINER_ID_MISMATCH",
      containerId: rawId,
      rawStatus: null,
      exitCode: null,
      rawError: null,
    };
  }

  if (!raw.State || typeof raw.State !== "object") {
    return {
      physicallyStopped: false,
      reason: "MISSING_STATE_OBJECT",
      containerId: rawId,
      rawStatus: null,
      exitCode: null,
      rawError: null,
    };
  }

  const stateObj = raw.State as {
    Status?: unknown;
    Running?: unknown;
    Paused?: unknown;
    Restarting?: unknown;
    Pid?: unknown;
    ExitCode?: unknown;
    Error?: unknown;
  };

  const rawStatus = typeof stateObj.Status === "string" ? stateObj.Status.trim().toLowerCase() : "";
  const exitCode = typeof stateObj.ExitCode === "number" && Number.isInteger(stateObj.ExitCode) ? stateObj.ExitCode : null;
  const rawError =
    typeof stateObj.Error === "string" && stateObj.Error.length > 0 ? sanitizeDiagnosticLine(stateObj.Error) : null;

  if (!rawStatus || !PHYSICALLY_STOPPED_RAW_STATUSES.has(rawStatus)) {
    return {
      physicallyStopped: false,
      reason: `NON_STOPPED_RAW_STATUS:${rawStatus || "empty"}`,
      containerId: rawId,
      rawStatus: rawStatus || null,
      exitCode,
      rawError,
    };
  }

  if (typeof stateObj.Running !== "boolean" || stateObj.Running !== false) {
    return {
      physicallyStopped: false,
      reason: "CONTAINER_RUNNING_OR_INVALID_FLAG",
      containerId: rawId,
      rawStatus,
      exitCode,
      rawError,
    };
  }

  if (typeof stateObj.Paused !== "boolean" || stateObj.Paused !== false) {
    return {
      physicallyStopped: false,
      reason: "CONTAINER_PAUSED_OR_INVALID_FLAG",
      containerId: rawId,
      rawStatus,
      exitCode,
      rawError,
    };
  }

  if (stateObj.Restarting === true) {
    return {
      physicallyStopped: false,
      reason: "CONTAINER_RESTARTING",
      containerId: rawId,
      rawStatus,
      exitCode,
      rawError,
    };
  }

  if (typeof stateObj.Pid !== "number" || !Number.isInteger(stateObj.Pid) || stateObj.Pid > 0) {
    return {
      physicallyStopped: false,
      reason: "CONTAINER_ACTIVE_OR_INVALID_PID",
      containerId: rawId,
      rawStatus,
      exitCode,
      rawError,
    };
  }

  return {
    physicallyStopped: true,
    reason: "VERIFIED_PHYSICALLY_STOPPED",
    containerId: rawId,
    rawStatus,
    exitCode,
    rawError,
  };
}

export class PodmanRuntime implements SandboxRuntime {
  private readonly dataRoot: string;
  private readonly durableRuntimeRoot: string;
  private readonly appRoot: string;
  private readonly configuredSandboxRoot: string | null;
  private readonly configuredSandboxRunRoot: string | null;
  private readonly configuredPodmanBinary: string | null;
  private readonly baseImage: string;
  private readonly explicitCgroupManager: "systemd" | "cgroupfs" | undefined;
  private readonly cgroupParent: typeof workerContainerCgroupParent | undefined;
  private readonly storageService: PodmanRuntimeOptions["storageService"];
  private readonly workerDelegatedAuthMode: boolean;
  private readonly logs: LogService;
  private readonly runner: PodmanCommandRunner;
  private readonly host: HostProbeInspector;

  private readonly installationFilePath: string;
  private readonly verificationReportPath: string;
  private readonly quarantineStore: SandboxQuarantineStore;
  private readonly activeExecsBySandbox = new Map<string, Map<string, AbortController>>();
  private readonly activeConvergenceStops = new Map<string, Promise<RawPhysicalStopEvaluation>>();
  private installationId: string | null = null;
  private cachedCapabilities: RuntimeCapabilities;
  private resolvedPodmanBinary: string | null = null;
  private attestedVerificationEnvelope: AttestedVerificationReportEnvelope | null = null;
  private attestedVerificationDigest: string | null = null;
  private lastProbedReportSignature: string | null = null;

  constructor(options: PodmanRuntimeOptions = {}) {
    this.durableRuntimeRoot = options.durableRuntimeRoot
      ? resolve(options.durableRuntimeRoot)
      : runtimePaths.storageRoot;
    this.appRoot = options.appRoot ? resolve(options.appRoot) : applicationRoot;
    this.dataRoot = options.dataRoot ? resolve(options.dataRoot) : join(this.durableRuntimeRoot, "data");
    const envSandboxRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim();
    this.configuredSandboxRoot = options.sandboxRuntimeRoot
      ? resolve(options.sandboxRuntimeRoot)
      : envSandboxRoot
        ? resolve(envSandboxRoot)
        : null;
    const envRunRoot = process.env.STARDUST_SANDBOX_RUNROOT?.trim();
    this.configuredSandboxRunRoot = options.sandboxRunRoot
      ? resolve(options.sandboxRunRoot)
      : envRunRoot
        ? resolve(envRunRoot)
        : null;
    const envPodmanBin = process.env.STARDUST_PODMAN_BINARY?.trim();
    this.configuredPodmanBinary = options.podmanBinary ?? (envPodmanBin || null);
    const candidateImage = options.baseImage ?? process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() ?? DEFAULT_SANDBOX_BASE_IMAGE;
    if (!BASE_IMAGE_NAME_RE.test(candidateImage) || candidateImage.startsWith("-")) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "基础镜像标识格式不安全或无效。");
    }
    this.baseImage = candidateImage;
    this.explicitCgroupManager = options.cgroupManager;
    if (options.cgroupParent !== undefined &&
        (options.cgroupManager !== "cgroupfs" || options.cgroupParent !== workerContainerCgroupParent)) {
      throw new Error("Invalid system Worker cgroup parent");
    }
    this.cgroupParent = options.cgroupParent;
    this.storageService = options.storageService;
    this.workerDelegatedAuthMode = Boolean(options.workerDelegatedAuthMode);
    this.logs = options.logs ?? logger;
    this.runner = options.runner ?? defaultPodmanCommandRunner;
    this.host = options.hostInspector ?? createDefaultHostInspector();

    this.installationFilePath = join(this.dataRoot, "sandbox-installation.json");
    this.verificationReportPath = join(this.dataRoot, "sandbox-verification-report.json");
    this.quarantineStore = new SandboxQuarantineStore(this.dataRoot);
    this.cachedCapabilities = createInitialUnknownCapabilities(this.baseImage);

    if (typeof this.storageService?.registerSandboxGrantChangeListener === "function") {
      this.storageService.registerSandboxGrantChangeListener(async (ev) => {
        await this.convergeRevokedMounts({
          ...(ev.starcoreId ? { starcoreId: ev.starcoreId } : {}),
          reason: ev.reason,
        });
      });
    }
  }

  bindExpectedInstallationId(installationId: string): void {
    const normalized = installationId.toLowerCase();
    if (this.installationId !== normalized) {
      this.installationId = normalized;
      if (this.cachedCapabilities.probeMode !== "unprobed") {
        this.cachedCapabilities.probeMode = "unprobed";
      }
    }
  }

  bindAttestedVerificationEnvelope(envelope: AttestedVerificationReportEnvelope | null): void {
    const nextDigest = computeVerificationEnvelopeDigest(envelope);
    if (this.attestedVerificationDigest !== nextDigest) {
      this.attestedVerificationEnvelope = envelope ? structuredClone(envelope) : null;
      this.attestedVerificationDigest = nextDigest;
      if (this.cachedCapabilities.probeMode !== "unprobed") {
        this.cachedCapabilities.probeMode = "unprobed";
      }
    }
  }

  hasPendingVerificationReportChange(): boolean {
    if (this.workerDelegatedAuthMode || this.cachedCapabilities.probeMode === "unprobed") {
      return false;
    }
    return computeVerificationReportStatSignatureSync(this.verificationReportPath) !== this.lastProbedReportSignature;
  }

  evaluatePackageInstallBoundary(request: SandboxPackageBoundaryRequest): SandboxPackageBoundaryEvaluation {
    return evaluateSandboxPackageBoundary(request);
  }

  get verificationReportFilePath(): string {
    return this.verificationReportPath;
  }

  get baseImageName(): string {
    return this.baseImage;
  }

  private readExistingInstallationIdSync(): string | null {
    if (this.installationId) return this.installationId;
    try {
      const st = lstatSync(this.installationFilePath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const parsed = JSON.parse(readFileSync(this.installationFilePath, "utf8")) as Partial<PersistedInstallationMeta>;
        if (
          parsed?.format === 1 &&
          typeof parsed.installationId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.installationId)
        ) {
          this.installationId = parsed.installationId.toLowerCase();
          return this.installationId;
        }
      }
    } catch {
      // Read-only lookup: return null if absent or unreadable.
    }
    return null;
  }

  getCachedCapabilities(): RuntimeCapabilities {
    const cloned = structuredClone(this.cachedCapabilities);
    if (!this.workerDelegatedAuthMode && cloned.status === "available" && this.hasPendingVerificationReportChange()) {
      const env = inspectVerificationReportFileSync(this.verificationReportPath);
      const evalRes = evaluateSandboxVerificationState({
        report: env.report,
        reportFilePresent: env.reportFilePresent,
        provenanceTrusted: env.provenanceTrusted,
        provenanceError: env.provenanceError,
        selfCheckRunning: false,
        current: {
          runtimeInstalled: cloned.podmanInstalled,
          installationId: this.readExistingInstallationIdSync(),
          baseImage: this.baseImage,
          baseImagePresent: cloned.baseImagePresent,
          baseImageId: cloned.baseImageId ?? null,
          podmanVersion: cloned.podmanVersion,
          runtimeUid: cloned.runtimeUser.uid,
          storageDriver: cloned.storageDriver,
          cgroupVersion: cloned.cgroupVersion,
          dedicatedVolumeMounted: cloned.diskProtection.dedicatedVolumeMounted,
          graphRootDev: cloned.diskProtection.graphRootDev ?? null,
        },
        requireCompleteScenarios: true,
      });
      const report = evalRes.report;
      const stillValid = Boolean(
        report &&
          evalRes.status === "passed" &&
          report.baseImage === this.baseImage &&
          report.podmanVersion === cloned.podmanVersion,
      );
      if (!stillValid) {
        cloned.status = "degraded";
        cloned.probeMode = "lightweight";
        if (env.reportFilePresent && evalRes.status === "stale") {
          if (!cloned.warnings.some((w) => w.code === "VERIFICATION_REPORT_STALE")) {
            cloned.warnings.push({
              code: "VERIFICATION_REPORT_STALE",
              message: `检测到历史实机验证报告已失效：${evalRes.staleReasons[0] ?? "报告权限、所有权或场景不满足契约。"} 请重新执行实机自检。`,
            });
          }
        } else if (!cloned.warnings.some((w) => w.code === "LIVE_SELF_CHECK_REQUIRED")) {
          cloned.warnings.push({
            code: "LIVE_SELF_CHECK_REQUIRED",
            message:
              "轻量只读检查已通过，但当前启动周期尚未运行真实容器级自检（验证实际 cgroup 限额、真实冻结恢复与只读挂载），暂标记为受限状态（degraded）。",
          });
        }
      }
    }
    return cloned;
  }

  private async readExistingInstallationId(): Promise<string | null> {
    if (this.installationId) return this.installationId;
    try {
      const st = await lstat(this.installationFilePath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const parsed = JSON.parse(await readFile(this.installationFilePath, "utf8")) as Partial<PersistedInstallationMeta>;
        if (
          parsed?.format === 1 &&
          typeof parsed.installationId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.installationId)
        ) {
          this.installationId = parsed.installationId.toLowerCase();
          return this.installationId;
        }
      }
    } catch {
      // Read-only lookup: return null if absent or unreadable.
    }
    return null;
  }

  async ensureInstallationId(): Promise<string> {
    const existing = await this.readExistingInstallationId();
    if (existing) return existing;
    await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
    const freshId = randomUUID().toLowerCase();
    const meta: PersistedInstallationMeta = {
      format: 1,
      installationId: freshId,
      createdAt: new Date().toISOString(),
    };
    await atomicWriteJson0600(this.installationFilePath, meta);
    this.installationId = freshId;
    return freshId;
  }

  private async resolveVerificationReportState(): Promise<{
    filePresent: boolean;
    provenanceTrusted: boolean;
    provenanceError: string | null;
    report: SandboxVerificationReport | null;
    statSignature: string | null;
  }> {
    if (this.workerDelegatedAuthMode) {
      // Worker service account (`stardust-sandbox`) never accesses `/opt/stardust/shared/data`
      // and never trusts unprivileged worker-local files for admission; it evaluates ONLY
      // the Core-attested verification envelope received over authenticated IPC.
      if (!this.attestedVerificationEnvelope) {
        return {
          filePresent: false,
          provenanceTrusted: true,
          provenanceError: null,
          report: null,
          statSignature: null,
        };
      }
      return {
        filePresent: this.attestedVerificationEnvelope.reportFilePresent,
        provenanceTrusted: this.attestedVerificationEnvelope.provenanceTrusted,
        provenanceError: this.attestedVerificationEnvelope.provenanceError,
        report: this.attestedVerificationEnvelope.report,
        statSignature: null,
      };
    }

    const statSignature = computeVerificationReportStatSignatureSync(this.verificationReportPath);
    const inspected = await inspectVerificationReportFile(this.verificationReportPath);
    return {
      filePresent: inspected.reportFilePresent,
      provenanceTrusted: inspected.provenanceTrusted,
      provenanceError: inspected.provenanceError,
      report: inspected.report,
      statSignature,
    };
  }

  async readVerificationReport(): Promise<SandboxVerificationReport | null> {
    const inspected = await this.resolveVerificationReportState();
    return inspected.provenanceTrusted ? inspected.report : null;
  }

  private assertIsolatedSandboxRoot(candidateRoot: string): void {
    // CRITICAL (Section 二十): Podman graphroot/state MUST NOT live inside STARDUST_STORAGE_ROOT (shared/)
    // or applicationRoot, so Podman overlay layers, hardlinks, and whiteout nodes never break Lifecycle backups!
    if (
      isInsideOrSamePath(this.durableRuntimeRoot, candidateRoot) ||
      isInsideOrSamePath(candidateRoot, this.durableRuntimeRoot) ||
      isInsideOrSamePath(this.appRoot, candidateRoot)
    ) {
      throw new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        "Podman 运行时数据目录不得位于 STARDUST_STORAGE_ROOT（shared）或应用程序目录内部，以免污染整机备份归档。",
      );
    }
  }

  private buildCleanPodmanEnv(): Record<string, string> {
    const homeDir =
      this.configuredSandboxRoot
        ? join(this.configuredSandboxRoot, "home")
        : (this.host.getHomeDir() ?? "/tmp");
    const xdgRuntime = this.host.getXdgRuntimeDir();
    const env: Record<string, string> = {
      PATH: SAFE_PODMAN_ENV_PATH,
      HOME: homeDir,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    if (xdgRuntime) {
      env.XDG_RUNTIME_DIR = xdgRuntime;
      env.DBUS_SESSION_BUS_ADDRESS =
        process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=")
          ? process.env.DBUS_SESSION_BUS_ADDRESS
          : `unix:path=${xdgRuntime}/bus`;
    }
    if (this.configuredSandboxRoot) {
      env.XDG_DATA_HOME = join(this.configuredSandboxRoot, "xdg-data");
      env.XDG_CONFIG_HOME = join(this.configuredSandboxRoot, "xdg-config");
      env.TMPDIR = join(this.configuredSandboxRoot, "tmp");
    }
    return env;
  }

  private buildGlobalPodmanArgs(): string[] {
    const args: string[] = ["--events-backend=file", "--syslog=false"];
    if (this.configuredSandboxRoot) {
      this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      const effectiveRunRoot = this.configuredSandboxRunRoot ?? join(this.configuredSandboxRoot, "runroot");
      this.assertIsolatedSandboxRoot(effectiveRunRoot);
      args.push(
        "--root",
        join(this.configuredSandboxRoot, "graphroot"),
        "--runroot",
        effectiveRunRoot,
      );
    } else if (this.configuredSandboxRunRoot) {
      this.assertIsolatedSandboxRoot(this.configuredSandboxRunRoot);
      args.push("--runroot", this.configuredSandboxRunRoot);
    }
    if (this.explicitCgroupManager) {
      args.push("--cgroup-manager", this.explicitCgroupManager);
    }
    return args;
  }

  private async resolveTrustedPodmanBinary(): Promise<string | null> {
    const candidates = this.configuredPodmanBinary
      ? [this.configuredPodmanBinary]
      : [...TRUSTED_PODMAN_CANDIDATES];
    const resolved = await this.host.resolveBinary(candidates);
    this.resolvedPodmanBinary = resolved;
    return resolved;
  }

  private async execPodman(
    subArgs: readonly string[],
    options: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      stdin?: string | Uint8Array;
      signal?: AbortSignal;
      onStdoutChunk?: (chunk: Buffer) => void;
      onStderrChunk?: (chunk: Buffer) => void;
    } = {},
  ): Promise<CommandRunResult> {
    const bin = this.resolvedPodmanBinary ?? (await this.resolveTrustedPodmanBinary());
    if (!bin) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "未在可信系统路径找到 Podman 可执行文件。");
    }
    if (this.configuredSandboxRoot) {
      this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      for (const sub of ["home", "xdg-data", "xdg-config", "tmp", "graphroot", "runroot"]) {
        await mkdir(join(this.configuredSandboxRoot, sub), { recursive: true, mode: 0o700 });
      }
    }
    const argv = [...this.buildGlobalPodmanArgs(), ...subArgs];
    const effectiveTimeoutMs = options.timeoutMs ?? 15_000;
    const callStartedMs = Date.now();
    const res = await this.runner(bin, argv, {
      env: this.buildCleanPodmanEnv(),
      timeoutMs: effectiveTimeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onStdoutChunk ? { onStdoutChunk: options.onStdoutChunk } : {}),
      ...(options.onStderrChunk ? { onStderrChunk: options.onStderrChunk } : {}),
    });
    const elapsedMs = Math.max(0, Date.now() - callStartedMs);
    return {
      ...res,
      timeoutMs: res.timeoutMs ?? effectiveTimeoutMs,
      durationMs: res.durationMs ?? elapsedMs,
    };
  }

  private logAndBuildPodmanFailureError(
    operation: string,
    userPrefix: string,
    res: CommandRunResult,
    fallbackTimeoutMs: number,
    scope: string,
    overrideCode?: "SANDBOX_FREEZE_FAILED" | "SANDBOX_RESUME_FAILED",
  ): SandboxRuntimeError {
    const diag = formatPodmanFailureDiagnostic(operation, res, fallbackTimeoutMs);
    const errorCode = res.cancelled ? "SANDBOX_EXEC_CANCELLED" : (overrideCode ?? "SANDBOX_COMMAND_FAILED");
    const status = res.cancelled ? 499 : res.timedOut ? 504 : 503;
    this.logs.write(
      res.cancelled ? "WARN" : "ERROR",
      "sandbox",
      `${userPrefix}（${operation}）`,
      {
        code: res.timedOut ? "SANDBOX_LIFECYCLE_TIMEOUT" : errorCode,
        scope,
        ...(typeof res.durationMs === "number" ? { durationMs: res.durationMs } : {}),
        message: diag,
      },
    );
    return new SandboxRuntimeError(errorCode, status, `${userPrefix}：${diag}`);
  }

  async probe(options: RuntimeProbeOptions = {}): Promise<RuntimeCapabilities> {
    const checkedAt = new Date().toISOString();
    const uid = this.host.getUid();
    const gid = this.host.getGid();
    const username = this.host.getUsername();
    const homeDir = this.host.getHomeDir();
    const xdgRuntimeDir = this.host.getXdgRuntimeDir();

    const warnings: RuntimeDiagnosticItem[] = [];
    const failureReasons: RuntimeDiagnosticItem[] = [];

    const caps: RuntimeCapabilities = {
      ...createInitialUnknownCapabilities(this.baseImage),
      checkedAt,
      probeMode: "lightweight",
      platform: this.host.platform,
      arch: this.host.arch,
      runtimeUser: {
        uid,
        gid,
        username,
        homeDir,
        xdgRuntimeDir,
      },
      warnings,
      failureReasons,
    };

    // 1. Platform gate (Windows / macOS fail closed cleanly without touching host)
    if (this.host.platform !== "linux") {
      caps.status = "unavailable";
      failureReasons.push({
        code: "UNSUPPORTED_PLATFORM",
        message: `当前运行平台为 ${this.host.platform}；Stardust Rootless Podman 沙盒运行时仅在 Linux 宿主机上可用。`,
      });
      caps.systemdCompatibility = {
        coreServiceDetected: false,
        capabilityBoundingSetRestricted: false,
        cgroupDelegated: false,
        summary: "非 Linux 开发环境，未启用 Linux systemd 与 Rootless Podman 运行时。",
      };
      this.cachedCapabilities = caps;
      return structuredClone(caps);
    }

    if (this.configuredSandboxRoot) {
      try {
        this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      } catch (err) {
        caps.status = "unavailable";
        failureReasons.push({
          code: "INVALID_SANDBOX_RUNTIME_ROOT",
          message: err instanceof Error ? err.message : "沙盒运行时根目录配置不安全。",
        });
        this.cachedCapabilities = caps;
        return structuredClone(caps);
      }
    }

    // 2. Host kernel & systemd boundary inspection (read-only /proc, /etc, /sys/fs/cgroup)
    if (uid === 0) {
      caps.rootless = false;
      failureReasons.push({
        code: "ROOT_EXECUTION_FORBIDDEN",
        message: "禁止以 root (UID 0) 直接运行沙盒运行时；必须使用低权限非特权用户运行 Rootless Podman。",
      });
    }

    const procStatus = await this.host.readTextIfExists("/proc/self/status");
    const capBndOk = parseCapBndAllowsSetuidSetgid(procStatus);
    caps.capabilityBoundingSetOk = capBndOk;
    if (capBndOk === false) {
      failureReasons.push({
        code: "CAPABILITY_BOUNDING_SET_RESTRICTED",
        message:
          "当前进程的 CapabilityBoundingSet 屏蔽了 CAP_SETUID / CAP_SETGID（如 stardust.service 默认仅保留 CAP_NET_BIND_SERVICE），导致 newuidmap / newgidmap 无法建立 Rootless 用户命名空间映射。需使用独立低权限沙盒运行账户及受控服务边界。",
      });
    }

    const [subuidText, subgidText, newuidmapBin, newgidmapBin] = await Promise.all([
      this.host.readTextIfExists("/etc/subuid"),
      this.host.readTextIfExists("/etc/subgid"),
      this.host.resolveBinary(["/usr/bin/newuidmap", "/bin/newuidmap"]),
      this.host.resolveBinary(["/usr/bin/newgidmap", "/bin/newgidmap"]),
    ]);

    caps.subuidConfigured = hasSubIdEntry(subuidText, username, uid);
    caps.subgidConfigured = hasSubIdEntry(subgidText, username, uid);
    caps.newuidmapAvailable = Boolean(newuidmapBin && newgidmapBin);
    caps.userNamespace = Boolean(
      caps.subuidConfigured && caps.subgidConfigured && caps.newuidmapAvailable && capBndOk !== false,
    );

    if (!caps.subuidConfigured || !caps.subgidConfigured) {
      failureReasons.push({
        code: "SUBUID_SUBGID_MISSING",
        message: `当前运行用户（${username ?? `UID ${uid}`}）缺少 /etc/subuid 或 /etc/subgid 从属 UID/GID 范围配置（需至少 65536 个映射 ID）。`,
      });
    }
    if (!caps.newuidmapAvailable) {
      failureReasons.push({
        code: "UIDMAP_HELPER_MISSING",
        message: "宿主机缺少 uidmap 工具（/usr/bin/newuidmap 与 /usr/bin/newgidmap）。",
      });
    }

    if (homeDir) {
      const homeCheck = await this.host.pathReadableWritable(homeDir);
      if (!homeCheck.exists && !this.configuredSandboxRoot) {
        failureReasons.push({
          code: "HOME_DIRECTORY_MISSING",
          message: `运行用户的 HOME 目录（${homeDir}）不存在（如 --no-create-home 系统账户），Rootless Podman 无法初始化默认存储。`,
        });
      }
    }

    // 3. cgroup v2 & controller delegation inspection
    const rootControllersText = await this.host.readTextIfExists("/sys/fs/cgroup/cgroup.controllers");
    const procCgroupText = await this.host.readTextIfExists("/proc/self/cgroup");
    let cgroupDelegated = false;

    if (rootControllersText !== null) {
      caps.cgroupVersion = "v2";
      const selfRel = parseSelfCgroupRelativePath(procCgroupText);
      const selfCgDir =
        selfRel && selfRel !== "/"
          ? join("/sys/fs/cgroup", selfRel.replace(/^\/+/, ""))
          : "/sys/fs/cgroup";
      const parentCgDir = selfCgDir === "/sys/fs/cgroup" ? "/sys/fs/cgroup" : dirname(selfCgDir);
      const userServiceCgDir =
        typeof uid === "number" && uid > 0
          ? `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`
          : null;
      const nonEmptyOrNull = (s: string | null): string | null => (s && s.trim() ? s : null);
      const effectiveControllersText =
        nonEmptyOrNull(await this.host.readTextIfExists(join(selfCgDir, "cgroup.controllers"))) ??
        (userServiceCgDir
          ? nonEmptyOrNull(await this.host.readTextIfExists(join(userServiceCgDir, "cgroup.controllers")))
          : null) ??
        nonEmptyOrNull(await this.host.readTextIfExists(join(parentCgDir, "cgroup.controllers"))) ??
        rootControllersText;
      const controllers = effectiveControllersText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      caps.cgroupControllers = controllers;

      const xdgCheck = xdgRuntimeDir ? await this.host.pathReadableWritable(xdgRuntimeDir) : { exists: false, writable: false };
      const selfCgCheck = await this.host.pathReadableWritable(selfCgDir);
      cgroupDelegated = Boolean(xdgCheck.writable || selfCgCheck.writable);

      caps.cpuLimitAvailable = controllers.includes("cpu") && cgroupDelegated;
      caps.memoryLimitAvailable = controllers.includes("memory") && cgroupDelegated;
      caps.pidsLimitAvailable = controllers.includes("pids") && cgroupDelegated;

      // cgroup v2 built-in cgroup.freeze is present on non-root cgroups in Linux >= 5.2
      const freezeFileCheck =
        selfCgDir !== "/sys/fs/cgroup"
          ? ((await this.host.readTextIfExists(join(selfCgDir, "cgroup.freeze"))) ??
            (userServiceCgDir ? await this.host.readTextIfExists(join(userServiceCgDir, "cgroup.freeze")) : null))
          : "0";
      caps.freezeResumeAvailable = freezeFileCheck !== null && cgroupDelegated;

      if (!cgroupDelegated) {
        warnings.push({
          code: "CGROUP_DELEGATION_UNCONFIRMED",
          message:
            "当前进程所在的 systemd cgroup 未启用用户级委派（如 Delegate=no 或缺少 /run/user/<uid> systemd user session），Rootless CPU/内存/PIDs/Freezer 控制可能受阻。",
        });
      }
      if (!controllers.includes("cpu") || !controllers.includes("memory") || !controllers.includes("pids")) {
        warnings.push({
          code: "CGROUP_CONTROLLERS_INCOMPLETE",
          message: `当前 cgroup v2 可用控制器为 [${controllers.join(", ") || "无"}]，缺少 cpu / memory / pids 中的至少一项（常见于未放开委派的 LXC 容器或未开启 systemd 委派）。`,
        });
      }
    } else {
      caps.cgroupVersion = "v1";
      caps.cpuLimitAvailable = false;
      caps.memoryLimitAvailable = false;
      caps.pidsLimitAvailable = false;
      caps.freezeResumeAvailable = false;
      failureReasons.push({
        code: "CGROUP_V2_REQUIRED",
        message: "检测到非 cgroup v2 环境；Rootless Podman 资源硬限制与安全冻结要求启用统一 cgroup v2 层级。",
      });
    }

    // 4. Podman binary & podman info inspection
    const podmanBin = await this.resolveTrustedPodmanBinary();
    caps.podmanBinary = podmanBin;
    caps.podmanInstalled = Boolean(podmanBin);

    if (!podmanBin) {
      failureReasons.push({
        code: "PODMAN_NOT_INSTALLED",
        message: "宿主机未安装 Podman（未在 /usr/bin/podman 或 /usr/local/bin/podman 找到可执行文件）。普通对话、上下文、记忆与存储功能不受影响。",
      });
    } else if (failureReasons.length === 0) {
      const infoRes = await this.execPodman(["info", "--format", "json"], {
        timeoutMs: 12_000,
        maxOutputBytes: 512 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (infoRes.exitCode !== 0 || infoRes.timedOut || infoRes.cancelled || infoRes.spawnErrorCode) {
        failureReasons.push({
          code: "PODMAN_INFO_FAILED",
          message: `执行 podman info 失败：${formatPodmanFailureDiagnostic("info", infoRes)}`,
          exitCode: infoRes.exitCode,
        });
      } else {
        try {
          const info = JSON.parse(infoRes.stdout.toString("utf8")) as {
            version?: { Version?: string };
            host?: {
              ociRuntime?: { name?: string };
              security?: { rootless?: boolean };
              cgroupVersion?: string;
            };
            store?: {
              graphDriverName?: string;
              graphRoot?: string;
              runRoot?: string;
              graphOptions?: Record<string, unknown>;
            };
          };
          caps.podmanVersion = info.version?.Version ?? null;
          caps.ociRuntime = info.host?.ociRuntime?.name ?? null;
          caps.rootless = typeof info.host?.security?.rootless === "boolean" ? info.host.security.rootless : uid !== 0;
          caps.storageDriver = info.store?.graphDriverName ?? null;
          caps.graphRoot = info.store?.graphRoot ?? null;
          caps.runRoot = info.store?.runRoot ?? null;

          if (caps.rootless !== true) {
            failureReasons.push({
              code: "PODMAN_NOT_ROOTLESS",
              message: "Podman 当前未处于 Rootless 模式，已拒绝启用。",
            });
          }
          if (
            caps.graphRoot &&
            (isInsideOrSamePath(this.durableRuntimeRoot, caps.graphRoot) ||
              isInsideOrSamePath(this.appRoot, caps.graphRoot))
          ) {
            failureReasons.push({
              code: "UNSAFE_GRAPHROOT_LOCATION",
              message: "Podman graphroot 位于 Stardust shared 数据目录或程序目录内部，会破坏备份归档隔离，已拒绝启用。",
            });
          }

          let dedicatedVolumeMounted = false;
          let volumeBackingType: VolumeBackingType = "shared_filesystem";
          let volumeProtectionVerified = false;
          let fsTotalBytes: number | null = null;
          let dirUsageBytes: number | null = null;
          let observedGraphRootDev: number | null = null;

          if (caps.graphRoot) {
            const fsBytes = await this.host.statfsBytes(dirname(caps.graphRoot));
            caps.filesystemFreeBytes = fsBytes.freeBytes;
            caps.filesystemAvailableBytes = fsBytes.availableBytes;
            fsTotalBytes = fsBytes.totalBytes ?? null;
            dirUsageBytes = await this.host.computeDirectoryBytesBounded(caps.graphRoot, 10_000);

            if (typeof this.host.statDeviceId === "function") {
              const [graphDev, coreDev] = await Promise.all([
                this.host.statDeviceId(dirname(caps.graphRoot)),
                this.host.statDeviceId(this.durableRuntimeRoot),
              ]);
              observedGraphRootDev = graphDev;
              dedicatedVolumeMounted =
                graphDev !== null && coreDev !== null && graphDev !== coreDev;
            } else {
              // Mock inspector without statDeviceId: treat isolated non-overlapping graphRoot as dedicated
              dedicatedVolumeMounted = !isInsideOrSamePath(this.durableRuntimeRoot, caps.graphRoot);
            }

            if (!dedicatedVolumeMounted) {
              volumeBackingType = "shared_filesystem";
              volumeProtectionVerified = false;
            } else if (typeof this.host.inspectVolumeBacking === "function") {
              const backing = await this.host.inspectVolumeBacking(dirname(caps.graphRoot), this.durableRuntimeRoot);
              volumeBackingType = backing.backingType;
              volumeProtectionVerified =
                backing.verified &&
                (backing.backingType === "dedicated_block_device" || backing.backingType === "preallocated_loopback");
            } else {
              volumeBackingType = "dedicated_block_device";
              volumeProtectionVerified = true;
            }
          }

          // Honest check for per-sandbox hard disk quota support & Runtime volume isolation (Section 7 / 十四):
          const graphOptsJson = JSON.stringify(info.store?.graphOptions ?? {});
          if (caps.storageDriver === "overlay" && /size/i.test(graphOptsJson)) {
            caps.diskHardQuotaAvailable = true;
            caps.diskHardQuotaDetail = "底层存储驱动已配置 overlay size 配额参数（仍需实机验证 XFS pquota 强制生效）。";
          } else {
            caps.diskHardQuotaAvailable = false;
            caps.diskHardQuotaDetail = `当前存储驱动为 ${caps.storageDriver ?? "未知"}（Rootless 模式），底层未提供单沙盒独立磁盘硬配额；${
              volumeProtectionVerified
                ? "已挂载并验证独立物理/预分配 Sandbox 数据卷，不会耗尽 Core 数据库所在分区空间。"
                : volumeBackingType === "sparse_loopback"
                  ? "检测到沙盒卷使用稀疏（sparse）回环文件且与 Core 同处底层分区，写满时仍可能影响宿主机与数据库。"
                  : dedicatedVolumeMounted
                    ? "检测到独立挂载卷但尚未核实底层预分配状态，暂不视为完整宿主机磁盘保护。"
                    : "且当前与 Core 共享同一文件系统，仅开放受控管理员技术验证。"
            }`;
            warnings.push({
              code: "DISK_HARD_QUOTA_UNAVAILABLE",
              message: caps.diskHardQuotaDetail,
            });
          }

          const protectionLevel: DiskProtectionLevel = caps.diskHardQuotaAvailable
            ? "per_sandbox_hard_quota"
            : dedicatedVolumeMounted && volumeProtectionVerified
              ? "dedicated_runtime_volume"
              : "none";

          caps.diskProtection = {
            dedicatedVolumeMounted,
            graphRootDev: observedGraphRootDev,
            volumeBackingType,
            volumeProtectionVerified,
            runtimeTotalLimitBytes: dedicatedVolumeMounted ? fsTotalBytes : null,
            perSandboxHardQuotaAvailable: caps.diskHardQuotaAvailable,
            directoryUsageBytes: dirUsageBytes,
            filesystemFreeBytes: caps.filesystemFreeBytes,
            filesystemAvailableBytes: caps.filesystemAvailableBytes,
            effectiveProtectionLevel: protectionLevel,
            detail:
              protectionLevel === "per_sandbox_hard_quota"
                ? "具备单沙盒底层磁盘硬配额保护。"
                : protectionLevel === "dedicated_runtime_volume"
                  ? volumeBackingType === "preallocated_loopback"
                    ? "Podman 数据位于已完整预分配物理空间（fallocate + nodiscard）的独立回环数据卷，写满自身卷不会耗尽 Core 数据库与 Storage 空间。"
                    : "Podman 数据位于独立物理/LVM 块设备数据卷，沙盒写满自身卷不会影响 Core 数据库与 Storage 分区。"
                  : volumeBackingType === "sparse_loopback"
                    ? "检测到沙盒数据卷为稀疏（sparse）回环镜像且位于 Core 同一底层分区，写满时仍会耗尽宿主机及数据库空间；当前仅允许管理员技术验证。"
                    : dedicatedVolumeMounted && !volumeProtectionVerified
                      ? "虽挂载独立卷但未能验证底层物理空间预分配状态，未视为完整宿主机磁盘保护；当前仅允许管理员技术验证。"
                      : "缺少有效磁盘隔离保护（Sandbox 与 Core 共享同一挂载分区且无单沙盒硬配额），当前仅允许管理员技术验证。",
          };

          if (volumeBackingType === "sparse_loopback") {
            warnings.push({
              code: "SPARSE_LOOPBACK_NOT_PROTECTED",
              message: caps.diskProtection.detail,
            });
          }
          if (protectionLevel === "none") {
            warnings.push({
              code: "DISK_PROTECTION_INSUFFICIENT",
              message: caps.diskProtection.detail,
            });
          }

          // Base image presence & digest check (read-only)
          const imgRes = await this.execPodman(["image", "exists", "--", this.baseImage], {
            timeoutMs: 8_000,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          if (imgRes.timedOut || imgRes.cancelled || imgRes.spawnErrorCode ||
              (imgRes.exitCode !== 0 && imgRes.exitCode !== 1)) {
            failureReasons.push({
              code: "PODMAN_IMAGE_EXISTS_FAILED",
              message: formatPodmanFailureDiagnostic("image exists", imgRes),
              exitCode: imgRes.exitCode,
            });
          } else if (imgRes.exitCode === 1) {
            caps.baseImagePresent = false;
            caps.baseImageId = null;
            caps.baseImageSizeBytes = null;
            warnings.push({
              code: "BASE_IMAGE_NOT_BUILT",
              message: `尚未在当前 Podman 存储中构建官方沙盒基础镜像（${this.baseImage}）。请由管理员通过 WebUI 或 scripts/sandbox/build-base-image.sh 构建。`,
            });
          } else {
            caps.baseImagePresent = true;
            const inspectImgRes = await this.execPodman(["image", "inspect", "--", this.baseImage], {
              timeoutMs: 8_000,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            if (inspectImgRes.exitCode === 0) {
              try {
                const arr = JSON.parse(inspectImgRes.stdout.toString("utf8")) as Array<{
                  Id?: unknown;
                  Size?: unknown;
                }>;
                const first = Array.isArray(arr) ? arr[0] : undefined;
                if (typeof first?.Id === "string" && first.Id.trim()) {
                  caps.baseImageId = first.Id.trim();
                }
                if (typeof first?.Size === "number" && Number.isFinite(first.Size) && first.Size >= 0) {
                  caps.baseImageSizeBytes = first.Size;
                }
              } catch {
                // Keep baseImageId null if output is non-JSON.
              }
            }
          }

          caps.persistenceAvailable = Boolean(caps.graphRoot);
          caps.readonlyMountAvailable = true;
          caps.networkIsolationAvailable = true;
        } catch {
          failureReasons.push({
            code: "PODMAN_INFO_PARSE_ERROR",
            message: "无法解析 podman info 返回的 JSON 数据。",
          });
        }
      }
    }

    const coreManagedService = process.env.STARDUST_MANAGED_ENDPOINT === "1";
    caps.systemdCompatibility = {
      coreServiceDetected: coreManagedService,
      capabilityBoundingSetRestricted: capBndOk === false,
      cgroupDelegated,
      summary:
        capBndOk === false
          ? "检测到受限的 systemd 服务边界（CapabilityBoundingSet 屏蔽了 CAP_SETUID/CAP_SETGID，且 stardust.service 使用 Delegate=no）；Core 服务本身不可直接启动 Rootless Podman，需通过独立低权限沙盒运行账户（如 stardust-sandbox）及启用 Delegate=yes 的独立服务单元执行。"
          : cgroupDelegated
            ? "当前运行环境具备用户命名空间与 cgroup v2 委派条件。"
            : "当前进程尚未处于已委派的 systemd user scope（建议使用 systemd-run --user --scope -p Delegate=yes 或独立沙盒服务单元运行）。",
    };

    // Determine final truthful status:
    // - Any failureReason -> "unavailable"
    // - Base image missing or CPU/memory/PIDs/freeze unavailable -> "degraded" (or "unavailable" if base image missing prevents creation)
    // - Check if a matching live verification report from current boot exists!
    const currentBootId = (await this.host.readTextIfExists("/proc/sys/kernel/random/boot_id"))?.trim() ?? null;
    const reportInspect = await this.resolveVerificationReportState();
    if (!this.workerDelegatedAuthMode) {
      this.lastProbedReportSignature = reportInspect.statSignature;
    }
    const currentInstallId = await this.readExistingInstallationId();
    const verificationEval = evaluateSandboxVerificationState({
      report: reportInspect.report,
      reportFilePresent: reportInspect.filePresent,
      provenanceTrusted: reportInspect.provenanceTrusted,
      provenanceError: reportInspect.provenanceError,
      selfCheckRunning: false,
      current: {
        runtimeInstalled: caps.podmanInstalled,
        bootId: currentBootId,
        installationId: currentInstallId,
        baseImage: this.baseImage,
        baseImagePresent: caps.baseImagePresent,
        baseImageId: caps.baseImageId ?? null,
        podmanVersion: caps.podmanVersion,
        runtimeUid: caps.runtimeUser.uid,
        storageDriver: caps.storageDriver,
        cgroupVersion: caps.cgroupVersion,
        dedicatedVolumeMounted: caps.diskProtection.dedicatedVolumeMounted,
        graphRootDev: caps.diskProtection.graphRootDev ?? null,
      },
      requireCompleteScenarios: true,
    });
    if (reportInspect.filePresent && verificationEval.status === "stale") {
      warnings.push({
        code: "VERIFICATION_REPORT_STALE",
        message: `检测到历史实机验证报告已失效：${verificationEval.staleReasons[0] ?? "报告权限、所有权或场景不满足契约。"} 请重新执行实机自检。`,
      });
    }
    const report = verificationEval.report;
    const verifiedOnCurrentBoot = Boolean(
      report &&
        verificationEval.status === "passed" &&
        report.baseImage === this.baseImage &&
        report.podmanVersion === caps.podmanVersion &&
        (!currentBootId || report.bootId === currentBootId || Boolean(report.environmentIdentity)),
    );

    if (failureReasons.length > 0) {
      caps.status = "unavailable";
    } else if (!caps.baseImagePresent) {
      caps.status = "unavailable";
      failureReasons.push({
        code: "BASE_IMAGE_MISSING",
        message: `缺少沙盒基础镜像 ${this.baseImage}，在构建基础镜像前不允许创建沙盒。`,
      });
    } else if (
      !caps.cpuLimitAvailable ||
      !caps.memoryLimitAvailable ||
      !caps.pidsLimitAvailable ||
      !caps.freezeResumeAvailable
    ) {
      caps.status = "degraded";
      warnings.push({
        code: "RESOURCE_LIMITS_DEGRADED",
        message: "CPU、内存、PIDs 或 Freezer cgroup 控制未完整就绪，环境仅处于受限降级状态，不得标记为完整可用。",
      });
    } else if (caps.diskProtection.effectiveProtectionLevel === "none") {
      caps.status = "degraded";
    } else if (verifiedOnCurrentBoot) {
      caps.probeMode = "verified";
      caps.status = "available";
    } else {
      caps.status = "degraded";
      warnings.push({
        code: "LIVE_SELF_CHECK_REQUIRED",
        message:
          "轻量只读检查已通过，但当前启动周期尚未运行真实容器级自检（验证实际 cgroup 限额、真实冻结恢复与只读挂载），暂标记为受限状态（degraded）。管理员可运行 scripts/sandbox/verify-linux-runtime.mjs 完成实机验证。",
      });
    }

    this.cachedCapabilities = caps;
    return structuredClone(caps);
  }

  private containerNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}`;
  }

  private homeVolumeNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}-home`;
  }

  private outputVolumeNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}-output`;
  }

  private async ensureRuntimePermitsOperation(allowDegraded = false, signal?: AbortSignal): Promise<RuntimeCapabilities> {
    const needsFreshProbe =
      this.cachedCapabilities.probeMode === "unprobed" ||
      (!allowDegraded && !this.workerDelegatedAuthMode && this.hasPendingVerificationReportChange());
    const caps = needsFreshProbe ? await this.probe({ signal }) : this.cachedCapabilities;
    if (caps.status === "unavailable") {
      const firstReason = caps.failureReasons[0]?.message ?? "当前宿主机环境不满足 Rootless Podman 安全运行条件。";
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, firstReason);
    }
    if (caps.status === "degraded" && !allowDegraded) {
      throw new SandboxRuntimeError(
        "SANDBOX_CAPABILITY_DEGRADED",
        503,
        "当前沙盒运行时处于未完整验证或受限降级状态（degraded），仅允许显式授权的管理员技术验证调用。",
      );
    }
    return caps;
  }

  private async resolveDesiredMounts(
    starcoreId: string | null,
    explicitVerifiedMounts?: readonly VerifiedReadonlyMount[],
  ): Promise<{ mounts: VerifiedReadonlyMount[]; fingerprint: string }> {
    if (explicitVerifiedMounts !== undefined) {
      for (const m of explicitVerifiedMounts) {
        if (
          !m.directory ||
          !isAbsolute(m.sourceRealPath) ||
          m.sourceRealPath.includes(",") ||
          m.sourceRealPath.includes("\n") ||
          !m.mountPath.startsWith("/mnt/") ||
          m.mode !== "ro" ||
          isInsideOrSamePath(m.sourceRealPath, this.durableRuntimeRoot) ||
          isInsideOrSamePath(m.sourceRealPath, this.dataRoot) ||
          isInsideOrSamePath(m.sourceRealPath, this.appRoot)
        ) {
          throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 422, "显式验证挂载项越出安全边界或格式无效。");
        }
      }
      const sorted = [...explicitVerifiedMounts].sort((a, b) => a.directory.localeCompare(b.directory, "en"));
      return {
        mounts: sorted,
        fingerprint: computeVerifiedMountsFingerprint(sorted),
      };
    }

    if (!starcoreId) {
      return {
        mounts: [],
        fingerprint: computeVerifiedMountsFingerprint([]),
      };
    }

    if (!this.storageService) {
      throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 503, "当前运行时未绑定 StorageService，无法验证星核挂载目录授权。");
    }

    const res = await this.storageService.verifySandboxMountSources(starcoreId);
    if (!res.ok) {
      throw new SandboxRuntimeError(
        res.errorCode ?? "SANDBOX_MOUNT_INVALID",
        403,
        res.errorMessage ?? "星核沙盒只读目录授权校验未通过。",
      );
    }
    return {
      mounts: res.mounts,
      fingerprint: res.fingerprint,
    };
  }

  private async inspectOwnedRawContainer(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const validId = validateSandboxId(id);
    const installationId = await this.ensureInstallationId();
    const cName = this.containerNameFor(validId);

    // First verify whether any container with cName exists and strictly check Stardust ownership labels!
    const res = await this.execPodman(["container", "inspect", "--format", "json", "--", cName], {
      timeoutMs: PODMAN_CONTAINER_INSPECT_TIMEOUT_MS,
      maxOutputBytes: 512 * 1024,
      ...(signal ? { signal } : {}),
    });

    if (res.exitCode !== 0) {
      const errText = res.stderr.toString("utf8");
      if (!res.timedOut && !res.cancelled && /no such container|does not exist|not found/i.test(errText)) {
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒环境 ${validId} 不存在。`);
      }
      throw this.logAndBuildPodmanFailureError(
        "container inspect",
        "查询沙盒状态失败",
        res,
        PODMAN_CONTAINER_INSPECT_TIMEOUT_MS,
        validId,
      );
    }

    let parsedList: unknown;
    try {
      parsedList = JSON.parse(res.stdout.toString("utf8"));
    } catch {
      throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "无法解析 Podman 容器检查输出。");
    }

    const rawObj = Array.isArray(parsedList) ? parsedList[0] : parsedList;
    if (!rawObj || typeof rawObj !== "object") {
      throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒环境 ${validId} 不存在。`);
    }

    const config = (rawObj as { Config?: { Labels?: Record<string, string> } }).Config;
    const labels = config?.Labels ?? {};
    if (
      labels[LABEL_MANAGED] !== "true" ||
      labels[LABEL_INSTALLATION_ID] !== installationId ||
      labels[LABEL_SANDBOX_ID] !== validId ||
      labels[LABEL_CONTRACT_VERSION] !== SANDBOX_CONTRACT_VERSION
    ) {
      this.logs.write("WARN", "sandbox", "检测到非当前 Stardust 实例创建的同名容器，已拒绝接管或操作。", {
        code: "SANDBOX_OWNERSHIP_MISMATCH",
        scope: validId,
      });
      throw new SandboxRuntimeError(
        "SANDBOX_OWNERSHIP_MISMATCH",
        403,
        "目标容器不属于当前 Stardust 实例，禁止接管、读取或修改。",
      );
    }

    return rawObj as Record<string, unknown>;
  }

  private async evaluateLiveMountStatus(
    starcoreId: string | null,
    appliedFingerprint: string,
    storedMounts: readonly StoredMountSummaryItem[],
  ): Promise<SandboxMountStatus> {
    const mountSummary = storedMounts.map((m) => ({
      directory: m.directory,
      mountPath: m.mountPath,
      mode: "ro" as const,
    }));

    // Always verify on disk that every mounted directory still exists, is a real non-symlink directory,
    // and its underlying (dev, ino) matches what was bound at container creation!
    for (const m of storedMounts) {
      try {
        const st = await lstat(m.sourceRealPath);
        if (!st.isDirectory() || st.isSymbolicLink() || (m.ino !== 0 && st.ino !== 0 && (st.ino !== m.ino || st.dev !== m.dev))) {
          return {
            appliedFingerprint,
            currentFingerprint: null,
            mounts: mountSummary,
            reconfigurationRequired: true,
            reason: `挂载目录 ${m.directory} 底层节点已变更或不可访问，必须重新配置挂载。`,
          };
        }
      } catch {
        return {
          appliedFingerprint,
          currentFingerprint: null,
          mounts: mountSummary,
          reconfigurationRequired: true,
          reason: `挂载目录 ${m.directory} 已不存在或无访问权限，必须重新配置挂载。`,
        };
      }
    }

    if (!starcoreId) {
      return {
        appliedFingerprint,
        currentFingerprint: appliedFingerprint,
        mounts: mountSummary,
        reconfigurationRequired: false,
      };
    }

    if (!this.storageService) {
      if (this.workerDelegatedAuthMode) {
        return {
          appliedFingerprint,
          currentFingerprint: appliedFingerprint,
          mounts: mountSummary,
          reconfigurationRequired: false,
        };
      }
      return {
        appliedFingerprint,
        currentFingerprint: null,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: "未连接 StorageService，无法复核星核目录挂载授权。",
      };
    }

    const check = await this.storageService.verifySandboxMountSources(starcoreId);
    if (!check.ok) {
      return {
        appliedFingerprint,
        currentFingerprint: null,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: check.errorMessage ?? "Storage 目录授权已失效或挂起。",
      };
    }

    if (check.fingerprint !== appliedFingerprint) {
      return {
        appliedFingerprint,
        currentFingerprint: check.fingerprint,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: "管理员已修改或撤销 Storage 沙盒目录授权，原容器挂载配置已过期，需重新配置后方可继续使用。",
      };
    }

    return {
      appliedFingerprint,
      currentFingerprint: check.fingerprint,
      mounts: mountSummary,
      reconfigurationRequired: false,
    };
  }

  private parseRawRunPauseFlags(stateObj: {
    Status?: string;
    Running?: boolean;
    Paused?: boolean;
  }): { rawStatus: string; running: boolean; paused: boolean } {
    const rawStatus = (stateObj.Status ?? "").toLowerCase();
    // In Podman (libpod), `Running` and `Paused` are mutually exclusive enum projections (`Running=false, Paused=true` when frozen).
    const paused = Boolean(stateObj.Paused || rawStatus === "paused");
    const running = Boolean(!paused && (stateObj.Running || rawStatus === "running"));
    return { rawStatus, running, paused };
  }

  private mapRawInspectToState(
    raw: Record<string, unknown>,
    mountStatus: SandboxMountStatus,
    extra: {
      memoryUsageBytes?: number | null;
      effectiveCgroupLimits?: SandboxRuntimeState["effectiveCgroupLimits"];
      diskUsage?: SandboxDiskUsage | null;
    } = {},
  ): SandboxRuntimeState {
    const config = (raw.Config as { Image?: string; Labels?: Record<string, string> } | undefined) ?? {};
    const labels = config.Labels ?? {};
    const stateObj =
      (raw.State as {
        Status?: string;
        Running?: boolean;
        Paused?: boolean;
        OOMKilled?: boolean;
        Pid?: number;
        ExitCode?: number;
        Error?: string;
        StartedAt?: string;
        FinishedAt?: string;
      } | undefined) ?? {};
    const hostConfig = (raw.HostConfig as { NetworkMode?: string } | undefined) ?? {};

    const { rawStatus, running, paused } = this.parseRawRunPauseFlags(stateObj);
    let state: SandboxState = "unknown";
    if (paused) {
      state = "frozen";
    } else if (running) {
      state = "running";
    } else if (rawStatus === "created" || rawStatus === "configured") {
      state = "created";
    } else if (rawStatus === "exited" || rawStatus === "stopped") {
      state = stateObj.Error ? "error" : "stopped";
    } else if (stateObj.Error) {
      state = "error";
    }

    const displayNameObj = decodeLabelJson<{ name: string }>(labels[LABEL_DISPLAY_NAME_B64]);
    const resources =
      decodeLabelJson<SandboxResourceLimits>(labels[LABEL_RESOURCES_B64]) ?? normalizeSandboxResourceLimits();
    const starcoreRaw = labels[LABEL_STARCORE_ID] ?? "";
    const rootfsMode: RootfsPreservationMode =
      labels[LABEL_ROOTFS_MODE] === "committed_rootfs_snapshot" ? "committed_rootfs_snapshot" : "base_image";

    return {
      id: labels[LABEL_SANDBOX_ID] ?? "",
      containerName: typeof raw.Name === "string" ? raw.Name.replace(/^\//, "") : "",
      containerId: typeof raw.Id === "string" ? raw.Id : null,
      installationId: labels[LABEL_INSTALLATION_ID] ?? "",
      contractVersion: labels[LABEL_CONTRACT_VERSION] ?? SANDBOX_CONTRACT_VERSION,
      displayName: displayNameObj?.name ?? null,
      starcoreId: starcoreRaw || null,
      image: config.Image ?? this.baseImage,
      rootfsPreservationMode: rootfsMode,
      state,
      createdAt: typeof raw.Created === "string" ? raw.Created : null,
      startedAt: stateObj.StartedAt && !stateObj.StartedAt.startsWith("0001-") ? stateObj.StartedAt : null,
      finishedAt: stateObj.FinishedAt && !stateObj.FinishedAt.startsWith("0001-") ? stateObj.FinishedAt : null,
      networkMode: hostConfig.NetworkMode === "none" ? "none" : "unknown",
      resources,
      mountStatus,
      pid: typeof stateObj.Pid === "number" && stateObj.Pid > 0 ? stateObj.Pid : null,
      running,
      paused,
      oomKilled: Boolean(stateObj.OOMKilled),
      exitCode: typeof stateObj.ExitCode === "number" ? stateObj.ExitCode : null,
      memoryUsageBytes: extra.memoryUsageBytes ?? (state === "stopped" || state === "created" ? 0 : null),
      effectiveCgroupLimits: extra.effectiveCgroupLimits ?? null,
      diskUsage: extra.diskUsage ?? null,
      errorDiagnostic: stateObj.Error ? sanitizeDiagnosticLine(stateObj.Error) : null,
    };
  }

  private async readContainerCgroupTelemetry(raw: Record<string, unknown>): Promise<{
    memoryUsageBytes: number | null;
    effectiveCgroupLimits: SandboxRuntimeState["effectiveCgroupLimits"];
  }> {
    const stateObj =
      (raw.State as { Status?: string; CgroupPath?: string; Running?: boolean; Paused?: boolean } | undefined) ?? {};
    const { running, paused } = this.parseRawRunPauseFlags(stateObj);
    const cgRel = stateObj.CgroupPath;
    if (!cgRel || typeof cgRel !== "string" || (!running && !paused)) {
      return {
        memoryUsageBytes: running || paused ? null : 0,
        effectiveCgroupLimits: null,
      };
    }

    const cgDir = join("/sys/fs/cgroup", cgRel.replace(/^\/+/, ""));
    const [memCurText, memMaxText, cpuMaxText, pidsMaxText] = await Promise.all([
      this.host.readTextIfExists(join(cgDir, "memory.current")),
      this.host.readTextIfExists(join(cgDir, "memory.max")),
      this.host.readTextIfExists(join(cgDir, "cpu.max")),
      this.host.readTextIfExists(join(cgDir, "pids.max")),
    ]);

    const parseByteVal = (txt: string | null): number | null => {
      if (!txt) return null;
      const t = txt.trim();
      if (!/^\d+$/.test(t)) return null;
      const n = Number(t);
      return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
    };

    let cpuQuotaUs: number | null = null;
    let cpuPeriodUs: number | null = null;
    if (cpuMaxText) {
      const [qStr, pStr] = cpuMaxText.trim().split(/\s+/);
      if (qStr && /^\d+$/.test(qStr)) cpuQuotaUs = Number(qStr);
      if (pStr && /^\d+$/.test(pStr)) cpuPeriodUs = Number(pStr);
    }

    const memoryUsageBytes = parseByteVal(memCurText);
    const memoryMaxBytes = parseByteVal(memMaxText);
    const pidsMax = parseByteVal(pidsMaxText);

    const hasAnyLimit = cpuQuotaUs !== null || memoryMaxBytes !== null || pidsMax !== null;
    return {
      memoryUsageBytes,
      effectiveCgroupLimits: hasAnyLimit
        ? {
            cpuQuotaUs,
            cpuPeriodUs,
            memoryMaxBytes,
            pidsMax,
          }
        : null,
    };
  }

  private async ensurePersistentVolume(
    volName: string,
    id: string,
    installationId: string,
    role: "home" | "output",
    signal?: AbortSignal,
  ): Promise<{ createdNew: boolean }> {
    const inspectRes = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
      timeoutMs: PODMAN_VOLUME_INSPECT_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (inspectRes.exitCode === 0) {
      const arr = JSON.parse(inspectRes.stdout.toString("utf8")) as { Labels?: Record<string, string> }[];
      const labels = arr[0]?.Labels ?? {};
      if (
        labels[LABEL_MANAGED] !== "true" ||
        labels[LABEL_INSTALLATION_ID] !== installationId ||
        labels[LABEL_SANDBOX_ID] !== id
      ) {
        throw new SandboxRuntimeError("SANDBOX_OWNERSHIP_MISMATCH", 403, `持久卷 ${volName} 不归属当前 Stardust 沙盒实例。`);
      }
      return { createdNew: false };
    }
    if (inspectRes.cancelled || inspectRes.timedOut) {
      throw this.logAndBuildPodmanFailureError(
        "volume inspect",
        "检查沙盒持久卷状态失败",
        inspectRes,
        PODMAN_VOLUME_INSPECT_TIMEOUT_MS,
        id,
      );
    }

    const createRes = await this.execPodman(
      [
        "volume",
        "create",
        "--label",
        `${LABEL_MANAGED}=true`,
        "--label",
        `${LABEL_INSTALLATION_ID}=${installationId}`,
        "--label",
        `${LABEL_SANDBOX_ID}=${id}`,
        "--label",
        `${LABEL_CONTRACT_VERSION}=${SANDBOX_CONTRACT_VERSION}`,
        "--label",
        `io.stardust.volume_role=${role}`,
        "--",
        volName,
      ],
      { timeoutMs: PODMAN_VOLUME_CREATE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
    if (createRes.exitCode !== 0) {
      throw this.logAndBuildPodmanFailureError(
        "volume create",
        "创建沙盒持久卷失败",
        createRes,
        PODMAN_VOLUME_CREATE_TIMEOUT_MS,
        id,
      );
    }
    return { createdNew: true };
  }

  /**
   * Safely cleans up ONLY resources verified to belong to `(installationId, id)` after a failed, timed-out,
   * or cancelled container creation. Runs without the caller's aborted signal so cleanup completes reliably,
   * and NEVER touches pre-existing persistent volumes or foreign containers.
   */
  private async cleanupPartialCreateResources(params: {
    id: string;
    containerName: string;
    installationId: string;
    removeHomeVolume: boolean;
    removeOutputVolume: boolean;
  }): Promise<void> {
    await this.removeOwnedContainerByNameIfPresent(params.containerName, params.id, params.installationId);

    const candidateVolumes: string[] = [];
    if (params.removeHomeVolume) candidateVolumes.push(this.homeVolumeNameFor(params.id));
    if (params.removeOutputVolume) candidateVolumes.push(this.outputVolumeNameFor(params.id));

    for (const volName of candidateVolumes) {
      const vInspect = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
        timeoutMs: PODMAN_VOLUME_INSPECT_TIMEOUT_MS,
      }).catch(() => null);
      if (!vInspect || vInspect.exitCode !== 0) continue;
      try {
        const arr = JSON.parse(vInspect.stdout.toString("utf8")) as { Labels?: Record<string, string> }[];
        const labels = arr[0]?.Labels ?? {};
        if (
          labels[LABEL_MANAGED] === "true" &&
          labels[LABEL_INSTALLATION_ID] === params.installationId &&
          labels[LABEL_SANDBOX_ID] === params.id
        ) {
          await this.execPodman(["volume", "rm", "--", volName], {
            timeoutMs: PODMAN_VOLUME_REMOVE_TIMEOUT_MS,
          }).catch(() => {});
        }
      } catch {
        // Never remove unverified volumes.
      }
    }
  }

  private async removeOwnedContainerByNameIfPresent(
    containerName: string,
    sandboxId: string,
    installationId: string,
  ): Promise<void> {
    const cInspect = await this.execPodman(["container", "inspect", "--format", "json", "--", containerName], {
      timeoutMs: PODMAN_CONTAINER_INSPECT_TIMEOUT_MS,
      maxOutputBytes: 512 * 1024,
    }).catch(() => null);
    if (!cInspect || cInspect.exitCode !== 0) return;
    try {
      const arr = JSON.parse(cInspect.stdout.toString("utf8")) as {
        Config?: { Labels?: Record<string, string> };
      }[];
      const labels = arr[0]?.Config?.Labels ?? {};
      if (
        labels[LABEL_MANAGED] === "true" &&
        labels[LABEL_INSTALLATION_ID] === installationId &&
        labels[LABEL_SANDBOX_ID] === sandboxId &&
        labels[LABEL_CONTRACT_VERSION] === SANDBOX_CONTRACT_VERSION
      ) {
        await this.execPodman(["container", "rm", "-f", "--", containerName], {
          timeoutMs: PODMAN_CONTAINER_REMOVE_TIMEOUT_MS,
        }).catch(() => {});
      }
    } catch {
      // Never delete a container whose ownership labels cannot be verified.
    }
  }

  private async createContainerInternal(params: {
    id: string;
    containerNameOverride?: string;
    imageOverride?: string;
    rootfsMode?: RootfsPreservationMode;
    installationId: string;
    displayName: string | null;
    starcoreId: string | null;
    resources: SandboxResourceLimits;
    mounts: readonly VerifiedReadonlyMount[];
    fingerprint: string;
    cleanupCreatedVolumesOnFailure: boolean;
    signal?: AbortSignal;
  }): Promise<{ createdHomeVolume: boolean; createdOutputVolume: boolean }> {
    const cName = params.containerNameOverride ?? this.containerNameFor(params.id);
    const targetImage = params.imageOverride ?? this.baseImage;
    const homeVol = this.homeVolumeNameFor(params.id);
    const outVol = this.outputVolumeNameFor(params.id);

    let createdHomeVolume = false;
    let createdOutputVolume = false;

    try {
      const homeRes = await this.ensurePersistentVolume(homeVol, params.id, params.installationId, "home", params.signal);
      createdHomeVolume = homeRes.createdNew;
      const outRes = await this.ensurePersistentVolume(outVol, params.id, params.installationId, "output", params.signal);
      createdOutputVolume = outRes.createdNew;

      const storedMounts: StoredMountSummaryItem[] = params.mounts.map((m) => ({
        directory: m.directory,
        directoryId: m.directoryId,
        mountPath: m.mountPath,
        sourceRealPath: m.sourceRealPath,
        dev: m.dev,
        ino: m.ino,
      }));

      const labels: [string, string][] = [
        [LABEL_MANAGED, "true"],
        [LABEL_INSTALLATION_ID, params.installationId],
        [LABEL_SANDBOX_ID, params.id],
        [LABEL_CONTRACT_VERSION, SANDBOX_CONTRACT_VERSION],
        [LABEL_STARCORE_ID, params.starcoreId ?? ""],
        [LABEL_MOUNT_FINGERPRINT, params.fingerprint],
        [LABEL_MOUNTS_B64, encodeLabelJson(storedMounts)],
        [LABEL_RESOURCES_B64, encodeLabelJson(params.resources)],
        [LABEL_ROOTFS_MODE, params.rootfsMode ?? "base_image"],
      ];
      if (params.displayName) {
        labels.push([LABEL_DISPLAY_NAME_B64, encodeLabelJson({ name: params.displayName })]);
      }

      const createArgs: string[] = [
        "container",
        "create",
        // Keep conmon with the Worker. Podman still creates and limits each container's own cgroup.
        ...(this.cgroupParent ? ["--cgroups", "no-conmon", "--cgroup-parent", this.cgroupParent] : []),
        "--name",
        cName,
        "--hostname",
        "sandbox",
        "--network",
        "none",
        "--userns",
        "keep-id:uid=1000,gid=1000",
        "--user",
        "1000:1000",
        "--workdir",
        "/home/agent",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--cpus",
        String(params.resources.cpus),
        "--memory",
        `${params.resources.memoryBytes}b`,
        "--memory-swap",
        `${params.resources.memorySwapBytes}b`,
        "--pids-limit",
        String(params.resources.pidsLimit),
        "--shm-size",
        `${params.resources.shmBytes}b`,
        "--mount",
        `type=volume,src=${homeVol},dst=/home/agent`,
        "--mount",
        `type=volume,src=${outVol},dst=/output`,
      ];

      for (const m of params.mounts) {
        createArgs.push(
          "--mount",
          `type=bind,src=${m.sourceRealPath},dst=${m.mountPath},ro=true`,
        );
      }

      for (const [k, v] of labels) {
        createArgs.push("--label", `${k}=${v}`);
      }

      createArgs.push("--", targetImage);

      const res = await this.execPodman(createArgs, {
        timeoutMs: PODMAN_CONTAINER_CREATE_TIMEOUT_MS,
        ...(params.signal ? { signal: params.signal } : {}),
      });

      if (res.exitCode !== 0) {
        throw this.logAndBuildPodmanFailureError(
          "container create",
          "创建沙盒容器失败",
          res,
          PODMAN_CONTAINER_CREATE_TIMEOUT_MS,
          params.id,
        );
      }

      return { createdHomeVolume, createdOutputVolume };
    } catch (err) {
      await this.cleanupPartialCreateResources({
        id: params.id,
        containerName: cName,
        installationId: params.installationId,
        removeHomeVolume: params.cleanupCreatedVolumesOnFailure && createdHomeVolume,
        removeOutputVolume: params.cleanupCreatedVolumesOnFailure && createdOutputVolume,
      });
      throw err;
    }
  }

  async create(request: SandboxCreateRequest): Promise<SandboxRuntimeInstance> {
    const id = validateSandboxId(request.id);
    if (request.networkMode !== undefined && request.networkMode !== "none") {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "S1 沙盒运行时默认且仅允许无外部网络模式（networkMode = none）。");
    }
    const displayName =
      typeof request.displayName === "string" && request.displayName.trim()
        ? request.displayName.trim().slice(0, 120)
        : null;
    const starcoreId =
      typeof request.starcoreId === "string" && request.starcoreId.trim()
        ? request.starcoreId.trim()
        : null;
    if (starcoreId && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(starcoreId)) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "关联星核 ID 格式无效。");
    }

    await this.ensureRuntimePermitsOperation(Boolean(request.allowDegradedForAdminVerify), request.signal);
    const installationId = await this.ensureInstallationId();
    const resources = normalizeSandboxResourceLimits(request.resources);

    // Reject duplicate creation without clobbering existing sandbox
    const checkExisting = await this.execPodman(
      ["container", "exists", "--", this.containerNameFor(id)],
      { timeoutMs: PODMAN_CONTAINER_EXISTS_TIMEOUT_MS, ...(request.signal ? { signal: request.signal } : {}) },
    );
    if (checkExisting.cancelled || checkExisting.timedOut) {
      throw this.logAndBuildPodmanFailureError(
        "container exists",
        "检查沙盒容器是否已存在失败",
        checkExisting,
        PODMAN_CONTAINER_EXISTS_TIMEOUT_MS,
        id,
      );
    }
    if (checkExisting.exitCode === 0) {
      throw new SandboxRuntimeError("SANDBOX_ALREADY_EXISTS", 409, `沙盒 ${id} 已存在，不会覆盖现有持久环境。`);
    }

    const { mounts, fingerprint } = await this.resolveDesiredMounts(starcoreId, request.explicitVerifiedMounts);

    const createdVols = await this.createContainerInternal({
      id,
      installationId,
      displayName,
      starcoreId,
      resources,
      mounts,
      fingerprint,
      cleanupCreatedVolumesOnFailure: true,
      ...(request.signal ? { signal: request.signal } : {}),
    });

    try {
      const inspected = await this.inspect(id, { ...(request.signal ? { signal: request.signal } : {}) });
      this.logs.write("INFO", "sandbox", "已创建 Linux 沙盒实例。", {
        code: "SANDBOX_CREATED",
        scope: id,
        ...(starcoreId ? { channel: starcoreId } : {}),
      });
      return inspected;
    } catch (postInspectErr) {
      await this.cleanupPartialCreateResources({
        id,
        containerName: this.containerNameFor(id),
        installationId,
        removeHomeVolume: createdVols.createdHomeVolume,
        removeOutputVolume: createdVols.createdOutputVolume,
      });
      throw postInspectErr;
    }
  }

  private async assertNotLockedByFailedRevocation(id: string): Promise<void> {
    const qRec = await this.quarantineStore.get(id);
    if (qRec?.adminInterventionRequired) {
      throw new SandboxRuntimeError(
        "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
        409,
        `沙盒 ${id} 因目录授权撤销后未能确认安全停止而处于强制锁定状态，需管理员处理（reconfigureMounts 或 destroy）：${qRec.reason}`,
      );
    }
  }

  private async quarantineAndStopOnMountDrift(
    id: string,
    starcoreId: string | null,
    currentState: SandboxState,
    reason: string,
  ): Promise<never> {
    const cName = this.containerNameFor(id);
    if (currentState === "frozen") {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }
    if (currentState === "running" || currentState === "frozen") {
      const stopRes = await this.execPodman(["container", "stop", "-t", "2", "--", cName], { timeoutMs: 12_000 }).catch(() => null);
      if (!stopRes || stopRes.exitCode !== 0) {
        const killRes = await this.execPodman(["container", "kill", "--", cName], { timeoutMs: 8_000 }).catch(() => null);
        if (!killRes || killRes.exitCode !== 0) {
          await this.quarantineStore.markAdminInterventionRequired({
            sandboxId: id,
            starcoreId,
            adminInterventionRequired: true,
            reason,
            failedAt: new Date().toISOString(),
            lastError: "无法确认过期挂载沙盒已终止",
          });
          this.logs.write("ERROR", "sandbox", "沙盒挂载授权变更后自动停止失败，已进入需要管理员处理状态。", {
            code: "SANDBOX_REVOCATION_CONVERGENCE_FAILED",
            scope: id,
          });
          throw new SandboxRuntimeError(
            "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            409,
            `${reason}（自动停止旧挂载环境失败，已锁定沙盒等待管理员介入）`,
          );
        }
      }
    }
    this.logs.write("WARN", "sandbox", "沙盒挂载目录授权已变更或失效，已隔离停止旧容器并阻止继续执行。", {
      code: "SANDBOX_MOUNT_RECONFIG_REQUIRED",
      scope: id,
    });
    throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, reason);
  }

  private async verifyWorkerContainerCgroup(state: SandboxRuntimeState): Promise<void> {
    if (!this.cgroupParent) return;
    try {
      await inspectWorkerContainerCgroup(state.pid, state.containerId, state.resources);
    } catch (error) {
      const reason = error instanceof Error ? sanitizeDiagnosticLine(error.message, 500) : "无法核验容器 cgroup";
      throw new SandboxRuntimeError("SANDBOX_CAPABILITY_DEGRADED", 503,
        `沙盒未具备独立的受限 cgroup：${reason}。旧容器可通过重新配置挂载重建容器并保留数据。`);
    }
  }

  async start(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.assertNotLockedByFailedRevocation(validId);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const state = await this.inspect(validId, { signal: options.signal });

    if (state.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        state.starcoreId,
        state.state,
        state.mountStatus.reason ?? "沙盒挂载授权已过期，需重新配置挂载后方可启动。",
      );
    }

    if (state.state === "running") {
      await this.verifyWorkerContainerCgroup(state);
      return;
    }
    if (state.state === "frozen") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        "沙盒当前处于冻结（frozen）状态，请调用 resume 恢复，而非 start。",
      );
    }

    if (this.cgroupParent) {
      const raw = await this.inspectOwnedRawContainer(validId, options.signal);
      const hostConfig = raw.HostConfig as { CgroupParent?: string; CgroupManager?: string } | undefined;
      if (hostConfig?.CgroupParent !== this.cgroupParent || hostConfig.CgroupManager !== "cgroupfs") {
        throw new SandboxRuntimeError("SANDBOX_CAPABILITY_DEGRADED", 503,
          "沙盒缺少当前 Worker 的受限 cgroup 配置。请通过重新配置挂载重建容器并保留数据。");
      }
    }
    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "start", "--", cName], {
      timeoutMs: 20_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw this.logAndBuildPodmanFailureError("container start", "启动沙盒失败", res, 20_000, validId);
    }

    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "running") {
      throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, `沙盒启动后未能进入 running 状态（实际状态：${post.state}）。`);
    }
    try {
      await this.verifyWorkerContainerCgroup(post);
    } catch (error) {
      try {
        await this.stop(validId);
      } catch (stopError) {
        this.logs.write("ERROR", "sandbox", "cgroup 校验失败后的沙盒停机未能确认：" + sanitizeDiagnosticLine(String(stopError), 500), {
          code: "SANDBOX_CGROUP_STOP_FAILED",
          scope: validId,
        });
      }
      throw error;
    }
    this.logs.write("INFO", "sandbox", "沙盒已启动。", { code: "SANDBOX_STARTED", scope: validId });
  }

  async freeze(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const pre = await this.inspect(validId, { signal: options.signal });
    if (pre.state === "frozen") return;
    if (pre.state !== "running") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `仅运行中（running）的沙盒可执行冻结，当前状态为 ${pre.state}。`,
      );
    }

    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "pause", "--", cName], {
      timeoutMs: 12_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw this.logAndBuildPodmanFailureError(
        "container pause",
        "沙盒冻结（pause）失败",
        res,
        12_000,
        validId,
        "SANDBOX_FREEZE_FAILED",
      );
    }

    // Verify true kernel pause state rather than trusting exit code alone!
    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "frozen" || !post.paused) {
      throw new SandboxRuntimeError("SANDBOX_FREEZE_FAILED", 503, "执行冻结后容器真实状态未进入 paused/frozen。");
    }
    this.logs.write("INFO", "sandbox", "沙盒进程已真实冻结（cgroup freezer）。", {
      code: "SANDBOX_FROZEN",
      scope: validId,
    });
  }

  async resume(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.assertNotLockedByFailedRevocation(validId);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const pre = await this.inspect(validId, { signal: options.signal });

    if (pre.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        pre.starcoreId,
        pre.state,
        pre.mountStatus.reason ?? "沙盒冻结期间目录挂载授权已变更，已阻止在旧挂载下恢复并安全停止容器。",
      );
    }

    if (pre.state !== "frozen") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `仅冻结（frozen）状态的沙盒可执行 resume，当前状态为 ${pre.state}。`,
      );
    }

    await this.verifyWorkerContainerCgroup(pre);
    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "unpause", "--", cName], {
      timeoutMs: 12_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw this.logAndBuildPodmanFailureError(
        "container unpause",
        "恢复冻结沙盒失败",
        res,
        12_000,
        validId,
        "SANDBOX_RESUME_FAILED",
      );
    }

    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "running" || post.paused) {
      throw new SandboxRuntimeError("SANDBOX_RESUME_FAILED", 503, "执行恢复后容器真实状态未回到 running。");
    }
    this.logs.write("INFO", "sandbox", "沙盒已从冻结状态恢复运行。", { code: "SANDBOX_RESUMED", scope: validId });
  }

  private async verifyOwnedContainerPhysicallyStopped(
    validId: string,
    expectedContainerId: string | null,
    signal?: AbortSignal,
  ): Promise<RawPhysicalStopEvaluation> {
    const installationId = await this.ensureInstallationId();
    let raw: Record<string, unknown>;
    try {
      raw = await this.inspectOwnedRawContainer(validId, signal);
    } catch (err) {
      return {
        physicallyStopped: false,
        reason: err instanceof SandboxRuntimeError ? err.code : "INSPECT_FAILED",
        containerId: null,
        rawStatus: null,
        exitCode: null,
        rawError: null,
      };
    }
    return evaluateRawContainerPhysicallyStopped(raw, {
      sandboxId: validId,
      installationId,
      expectedContainerId,
    });
  }

  private async performVerifiedContainerStop(
    validId: string,
    expectedContainerId: string | null,
  ): Promise<RawPhysicalStopEvaluation> {
    const cName = this.containerNameFor(validId);
    const installationId = await this.ensureInstallationId();

    // 1. Pre-inspect raw owned container:
    //    - If a sibling concurrent execution cancellation already stopped this exact container, return its verified
    //      stopped state without issuing a redundant `podman container kill` on a stopped container.
    //    - If frozen/paused in cgroup freezer, unpause first so termination signals are delivered cleanly.
    const preRaw = await this.inspectOwnedRawContainer(validId).catch(() => null);
    if (preRaw) {
      const preEval = evaluateRawContainerPhysicallyStopped(preRaw, {
        sandboxId: validId,
        installationId,
        expectedContainerId,
      });
      if (preEval.physicallyStopped) {
        return preEval;
      }
      const preStateObj = (preRaw.State as { Status?: string; Running?: boolean; Paused?: boolean } | undefined) ?? {};
      const { paused: prePaused } = this.parseRawRunPauseFlags(preStateObj);
      if (prePaused) {
        await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => null);
      }
    }

    // 2. Forcefully terminate via `podman container kill`, then immediately verify raw owned inspect state.
    //    Never trust `killRes.exitCode === 0` without raw inspect; only skip `stop` when raw inspect already proves physical stop.
    const killRes = await this.execPodman(["container", "kill", "--", cName], { timeoutMs: 8_000 }).catch(() => null);
    if (killRes && killRes.exitCode === 0) {
      const afterKillEval = await this.verifyOwnedContainerPhysicallyStopped(validId, expectedContainerId);
      if (afterKillEval.physicallyStopped) {
        return afterKillEval;
      }
    }

    // 3. Issue `podman container stop -t 1` (which may succeed with 0 or report "already stopped" idempotently after `kill`),
    //    and perform the authoritative raw owned `container inspect` physical stop check.
    await this.execPodman(["container", "stop", "-t", "1", "--", cName], { timeoutMs: 8_000 }).catch(() => null);

    return await this.verifyOwnedContainerPhysicallyStopped(validId, expectedContainerId);
  }

  private async convergeSandboxByStoppingContainer(
    validId: string,
    expectedContainerId: string | null,
  ): Promise<RawPhysicalStopEvaluation> {
    let inflight = this.activeConvergenceStops.get(validId);
    if (!inflight) {
      inflight = this.performVerifiedContainerStop(validId, expectedContainerId).finally(() => {
        if (this.activeConvergenceStops.get(validId) === inflight) {
          this.activeConvergenceStops.delete(validId);
        }
      });
      this.activeConvergenceStops.set(validId, inflight);
    }
    const result = await inflight;
    if (expectedContainerId && result.containerId !== expectedContainerId) {
      return {
        ...result,
        physicallyStopped: false,
        reason: "CONTAINER_ID_MISMATCH",
      };
    }
    return result;
  }

  async stop(id: string, options: { signal?: AbortSignal; timeoutSeconds?: number } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const pre = await this.inspect(validId, { signal: options.signal });
    if (pre.state === "stopped" || pre.state === "created") return;
    const preStopEval = await this.verifyOwnedContainerPhysicallyStopped(validId, pre.containerId, options.signal);
    if (preStopEval.physicallyStopped) {
      await this.quarantineStore.clear(validId);
      return;
    }

    const cName = this.containerNameFor(validId);
    if (pre.state === "frozen" || pre.paused) {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }

    const stopTimeout =
      typeof options.timeoutSeconds === "number" && Number.isInteger(options.timeoutSeconds) && options.timeoutSeconds >= 0 && options.timeoutSeconds <= 60
        ? options.timeoutSeconds
        : 5;

    const stopCmdTimeoutMs = (stopTimeout + 10) * 1000;
    const res = await this.execPodman(["container", "stop", "-t", String(stopTimeout), "--", cName], {
      timeoutMs: stopCmdTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const postStopEval = await this.verifyOwnedContainerPhysicallyStopped(validId, pre.containerId);
    if (!postStopEval.physicallyStopped) {
      if (res.exitCode !== 0 || res.timedOut || res.cancelled) {
        throw this.logAndBuildPodmanFailureError("container stop", "停止沙盒失败", res, stopCmdTimeoutMs, validId);
      }
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `停止沙盒后容器未进入物理停机状态（${postStopEval.reason}）。`,
      );
    }
    await this.quarantineStore.clear(validId);
    this.logs.write("INFO", "sandbox", "沙盒已停止（持久文件系统保留）。", { code: "SANDBOX_STOPPED", scope: validId });
  }

  private async queryDiskUsageForSandbox(id: string, raw: Record<string, unknown>, signal?: AbortSignal): Promise<SandboxDiskUsage> {
    const graphRoot = this.cachedCapabilities.graphRoot;
    const fsStats = graphRoot
      ? await this.host.statfsBytes(dirname(graphRoot))
      : { freeBytes: null, availableBytes: null };

    const sizeRw = typeof raw.SizeRw === "number" && raw.SizeRw >= 0 ? raw.SizeRw : null;
    const sizeRootFs = typeof raw.SizeRootFs === "number" && raw.SizeRootFs >= 0 ? raw.SizeRootFs : null;
    const imageBytes = sizeRootFs !== null && sizeRw !== null && sizeRootFs >= sizeRw ? sizeRootFs - sizeRw : null;

    const inspectVolumeBytes = async (volName: string): Promise<number | null> => {
      const vRes = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
        timeoutMs: 6_000,
        ...(signal ? { signal } : {}),
      });
      if (vRes.exitCode !== 0) return null;
      try {
        const arr = JSON.parse(vRes.stdout.toString("utf8")) as { Mountpoint?: string }[];
        const mp = arr[0]?.Mountpoint;
        return mp ? await this.host.computeDirectoryBytesBounded(mp) : null;
      } catch {
        return null;
      }
    };

    const [homeVolumeBytes, outputVolumeBytes, runtimeDataRootBytes] = await Promise.all([
      inspectVolumeBytes(this.homeVolumeNameFor(id)),
      inspectVolumeBytes(this.outputVolumeNameFor(id)),
      graphRoot ? this.host.computeDirectoryBytesBounded(graphRoot, 50_000) : Promise.resolve(null),
    ]);

    return {
      imageBytes,
      writableLayerBytes: sizeRw,
      homeVolumeBytes,
      outputVolumeBytes,
      runtimeDataRootBytes,
      filesystemFreeBytes: fsStats.freeBytes,
      filesystemAvailableBytes: fsStats.availableBytes,
      runtimeTotalLimitBytes: this.cachedCapabilities.diskProtection.dedicatedVolumeMounted
        ? (fsStats.totalBytes ?? null)
        : null,
      dedicatedVolumeMounted: this.cachedCapabilities.diskProtection.dedicatedVolumeMounted,
    };
  }

  async inspect(id: string, options: { signal?: AbortSignal; includeDiskUsage?: boolean } = {}): Promise<SandboxRuntimeState> {
    const validId = validateSandboxId(id);
    const rawArgs = options.includeDiskUsage
      ? ["container", "inspect", "--size", "--format", "json", "--", this.containerNameFor(validId)]
      : null;

    let raw: Record<string, unknown>;
    if (rawArgs) {
      await this.inspectOwnedRawContainer(validId, options.signal);
      const sizedRes = await this.execPodman(rawArgs, {
        timeoutMs: 15_000,
        maxOutputBytes: 512 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (sizedRes.exitCode !== 0) {
        throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "读取沙盒存储层占用失败。");
      }
      const parsed = JSON.parse(sizedRes.stdout.toString("utf8")) as Record<string, unknown>[];
      raw = parsed[0]!;
    } else {
      raw = await this.inspectOwnedRawContainer(validId, options.signal);
    }

    const labels = ((raw.Config as { Labels?: Record<string, string> } | undefined)?.Labels) ?? {};
    const starcoreId = labels[LABEL_STARCORE_ID] || null;
    const appliedFp = labels[LABEL_MOUNT_FINGERPRINT] ?? "";
    const storedMounts = decodeLabelJson<StoredMountSummaryItem[]>(labels[LABEL_MOUNTS_B64]) ?? [];

    const [mountStatus, cgTelemetry, diskUsage, qRec] = await Promise.all([
      this.evaluateLiveMountStatus(starcoreId, appliedFp, storedMounts),
      this.readContainerCgroupTelemetry(raw),
      options.includeDiskUsage ? this.queryDiskUsageForSandbox(validId, raw, options.signal) : Promise.resolve(null),
      this.quarantineStore.get(validId),
    ]);

    const mapped = this.mapRawInspectToState(raw, mountStatus, {
      memoryUsageBytes: cgTelemetry.memoryUsageBytes,
      effectiveCgroupLimits: cgTelemetry.effectiveCgroupLimits,
      diskUsage,
    });

    if (qRec?.adminInterventionRequired) {
      return {
        ...mapped,
        state: "error",
        mountStatus: {
          ...mapped.mountStatus,
          reconfigurationRequired: true,
          reason: qRec.reason,
        },
        adminInterventionRequired: true,
        adminInterventionReason: `${qRec.reason}（${qRec.lastError}）`,
        errorDiagnostic: qRec.lastError || mapped.errorDiagnostic,
      };
    }

    return {
      ...mapped,
      adminInterventionRequired: false,
      adminInterventionReason: null,
    };
  }

  async execute(id: string, request: SandboxExecuteRequest): Promise<SandboxExecuteResult> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(request.allowDegradedForAdminVerify), request.signal);

    const hasArgv = Array.isArray(request.argv) && request.argv.length > 0;
    const hasShell = typeof request.shellCommand === "string" && request.shellCommand.length > 0;
    if ((hasArgv && hasShell) || (!hasArgv && !hasShell)) {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_INPUT",
        400,
        "执行请求必须且只能指定 argv 或 shellCommand 之一。",
      );
    }

    let commandArgv: string[];
    if (hasArgv) {
      if (
        request.argv!.length > 256 ||
        request.argv!.some((arg) => typeof arg !== "string" || arg.includes("\x00") || Buffer.byteLength(arg, "utf8") > 32_768)
      ) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "argv 参数包含非法字符或超出长度上限。");
      }
      commandArgv = [...request.argv!];
    } else {
      if (request.shellCommand!.includes("\x00") || Buffer.byteLength(request.shellCommand!, "utf8") > 131_072) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "shellCommand 包含空字节或超出 128 KiB 上限。");
      }
      // Interpreted strictly INSIDE the verified container, NEVER on the host!
      commandArgv = ["/bin/bash", "-lc", request.shellCommand!];
    }

    const cwd = validateSandboxPosixCwd(request.cwd);
    const cleanUserEnv = validateSandboxEnvMap(request.env);
    const timeoutMs =
      request.timeoutMs !== undefined
        ? Math.min(Math.max(100, Math.trunc(request.timeoutMs)), MAX_EXEC_TIMEOUT_MS)
        : DEFAULT_EXEC_TIMEOUT_MS;
    const maxOutputBytes =
      request.maxOutputBytes !== undefined
        ? Math.min(Math.max(256, Math.trunc(request.maxOutputBytes)), MAX_EXEC_OUTPUT_BYTES_CEILING)
        : DEFAULT_EXEC_MAX_OUTPUT_BYTES;

    await this.assertNotLockedByFailedRevocation(validId);
    const currentState = await this.inspect(validId, { signal: request.signal });
    if (currentState.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        currentState.starcoreId,
        currentState.state,
        currentState.mountStatus.reason ?? "沙盒挂载授权已变更，已阻止在过期挂载下执行命令。",
      );
    }
    if (currentState.state !== "running") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `沙盒当前状态为 ${currentState.state}，必须在 running 状态下执行命令。`,
      );
    }

    await this.verifyWorkerContainerCgroup(currentState);
    const execId = randomUUID();
    const cName = this.containerNameFor(validId);

    const execAbort = new AbortController();
    const onReqAbort = () => execAbort.abort();
    if (request.signal) {
      if (request.signal.aborted) execAbort.abort();
      else request.signal.addEventListener("abort", onReqAbort, { once: true });
    }

    let sandboxExecMap = this.activeExecsBySandbox.get(validId);
    if (!sandboxExecMap) {
      sandboxExecMap = new Map();
      this.activeExecsBySandbox.set(validId, sandboxExecMap);
    }
    sandboxExecMap.set(execId, execAbort);

    const execArgs: string[] = ["container", "exec"];
    if (request.stdin !== undefined) {
      execArgs.push("-i");
    }
    execArgs.push(
      "--user",
      "1000:1000",
      "--workdir",
      cwd,
      "--env",
      "HOME=/home/agent",
      "--env",
      "USER=agent",
      "--env",
      "LOGNAME=agent",
      "--env",
      "PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin",
      "--env",
      "LANG=C.UTF-8",
      "--env",
      `__STARDUST_EXEC_ID=${execId}`,
    );

    for (const [k, v] of Object.entries(cleanUserEnv)) {
      execArgs.push("--env", `${k}=${v}`);
    }

    // Wrap execution with 4-layer tracking (unlinked FD 9 sentinel + pre-exec baseline + __STARDUST_EXEC_ID + PGID/SID)
    // Note: `--` MUST precede `cName` because Podman `container exec` uses `SetInterspersed(false)`.
    execArgs.push("--", cName, "/bin/sh", "-c", IN_CONTAINER_EXEC_WRAPPER_SCRIPT, "stardust-exec", execId, "--", ...commandArgv);

    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();

    let runRes: CommandRunResult;
    try {
      runRes = await this.execPodman(execArgs, {
        timeoutMs,
        maxOutputBytes,
        ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        signal: execAbort.signal,
        ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
        ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
      });
    } finally {
      request.signal?.removeEventListener("abort", onReqAbort);
      sandboxExecMap.delete(execId);
      if (sandboxExecMap.size === 0) {
        this.activeExecsBySandbox.delete(validId);
      }
    }

    let processConverged = true;
    let convergenceAction: ExecConvergenceAction = "none";
    let stoppedSandboxToConverge = false;
    const interruptedConcurrentExecIds: string[] = [];

    // CRITICAL (Section 8 / 十九): Killing host `podman exec` does NOT guarantee in-sandbox processes exited!
    // Multi-layer reaper kills __STARDUST_EXEC_ID, FD-9 sentinel (`env -i`), and leader PGID/SID/PPID descendants,
    // AND runs a post-reap baseline audit (exit 42 if any unattributed setsid+env-wiped+close_fds process survived!).
    if (runRes.timedOut || runRes.cancelled) {
      const remainingMap = this.activeExecsBySandbox.get(validId);
      const otherActiveIds = remainingMap ? [...remainingMap.keys()].filter((k) => k !== execId) : [];

      const reapRes = await this.execPodman(
        [
          "container",
          "exec",
          "--user",
          "1000:1000",
          "--",
          cName,
          "/bin/sh",
          "-c",
          IN_CONTAINER_REAPER_SCRIPT,
          "reap",
          execId,
          otherActiveIds.join(","),
        ],
        { timeoutMs: 6_000 },
      ).catch(() => null);

      if (reapRes && reapRes.exitCode === 0) {
        processConverged = true;
        convergenceAction = "reaped_exec_tree";
      } else {
        // Fallback safe convergence: coalesce per-sandbox stop, report impact on concurrent execs,
        // and verify actual physical container stop via raw owned Podman inspect (decoupled from business `error` state).
        stoppedSandboxToConverge = true;
        const currentRemainingMap = this.activeExecsBySandbox.get(validId);
        if (currentRemainingMap) {
          for (const [otherId, otherCtrl] of currentRemainingMap.entries()) {
            if (otherId !== execId) {
              interruptedConcurrentExecIds.push(otherId);
              otherCtrl.abort();
            }
          }
        }
        const stopEval = await this.convergeSandboxByStoppingContainer(validId, currentState.containerId);
        const verifiedStopped = stopEval.physicallyStopped;
        processConverged = verifiedStopped;
        convergenceAction = verifiedStopped ? "container_stopped" : "unverified";
        this.logs.write(
          verifiedStopped ? "WARN" : "ERROR",
          "sandbox",
          verifiedStopped
            ? "命令超时或取消后检测到脱离环境变量追踪的子进程或回收失败，已安全停止整个沙盒容器并核验停机状态。"
            : `命令超时或取消后尝试停止整个沙盒容器，但未能核验容器已进入停止状态（${stopEval.reason}）。`,
          {
            code: verifiedStopped ? "SANDBOX_EXEC_CONVERGED_BY_STOP" : "SANDBOX_EXEC_CONVERGENCE_UNVERIFIED",
            scope: validId,
            inputCount: interruptedConcurrentExecIds.length,
          },
        );
      }
    }

    const finishedMs = Date.now();
    return {
      sandboxId: validId,
      execId,
      exitCode: runRes.timedOut || runRes.cancelled ? null : runRes.exitCode,
      stdout: runRes.stdout.toString("utf8"),
      stderr: runRes.stderr.toString("utf8"),
      stdoutBytes: runRes.stdout.byteLength,
      stderrBytes: runRes.stderr.byteLength,
      stdoutTruncated: runRes.stdoutTruncated,
      stderrTruncated: runRes.stderrTruncated,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      timedOut: runRes.timedOut,
      cancelled: runRes.cancelled,
      processConverged,
      convergenceAction,
      stoppedSandboxToConverge,
      interruptedConcurrentExecIds,
    };
  }

  private snapshotImagePrefixFor(sandboxId: string): string {
    return `localhost/stardust-sbx-rootfs-${sandboxId}:`;
  }

  private async removeOwnedSnapshotImageIfPresent(
    imageName: string,
    sandboxId: string,
    installationId: string,
  ): Promise<void> {
    if (!imageName.startsWith(this.snapshotImagePrefixFor(sandboxId)) || imageName === this.baseImage) {
      return;
    }
    const inspectRes = await this.execPodman(["image", "inspect", "--format", "json", "--", imageName], {
      timeoutMs: 8_000,
    }).catch(() => null);
    if (!inspectRes || inspectRes.exitCode !== 0) return;
    try {
      const arr = JSON.parse(inspectRes.stdout.toString("utf8")) as {
        Labels?: Record<string, string>;
        Config?: { Labels?: Record<string, string> };
      }[];
      const labels = arr[0]?.Labels ?? arr[0]?.Config?.Labels ?? {};
      if (
        labels[LABEL_MANAGED] === "true" &&
        labels[LABEL_INSTALLATION_ID] === installationId &&
        labels[LABEL_SANDBOX_ID] === sandboxId &&
        labels[LABEL_IMAGE_ROLE] === "rootfs_snapshot"
      ) {
        await this.execPodman(["image", "rm", "--", imageName], {
          timeoutMs: PODMAN_SNAPSHOT_IMAGE_REMOVE_TIMEOUT_MS,
        }).catch(() => {});
      }
    } catch {
      // Never delete unverified images.
    }
  }

  async reconfigureMounts(
    id: string,
    options: {
      explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SandboxRuntimeInstance> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const installationId = await this.ensureInstallationId();
    const rawExisting = await this.inspectOwnedRawContainer(validId, options.signal);
    const rawLabels = ((rawExisting.Config as { Labels?: Record<string, string> } | undefined)?.Labels) ?? {};
    const prevImage = ((rawExisting.Config as { Image?: string } | undefined)?.Image) ?? this.baseImage;
    const starcoreId = rawLabels[LABEL_STARCORE_ID] || null;
    const displayName = decodeLabelJson<{ name: string }>(rawLabels[LABEL_DISPLAY_NAME_B64])?.name ?? null;
    const resources =
      decodeLabelJson<SandboxResourceLimits>(rawLabels[LABEL_RESOURCES_B64]) ?? normalizeSandboxResourceLimits();

    // 1. Validate new desired mount set BEFORE stopping or modifying the existing container!
    const { mounts, fingerprint } = await this.resolveDesiredMounts(starcoreId, options.explicitVerifiedMounts);

    // 2. Stop existing container cleanly (process memory & /dev/shm do not persist across mount reconfiguration,
    //    while ALL persistent files in /, /etc, /usr, /var, /opt, /tmp, /home/agent, and /output are preserved!).
    await this.stop(validId, { signal: options.signal });

    const cName = this.containerNameFor(validId);
    const token = randomUUID().replace(/-/g, "").slice(0, 8);
    const snapshotImage = `${this.snapshotImagePrefixFor(validId)}g${Date.now()}-${token}`;
    const stagingName = `stardust-sbx-stage-${validId}-${token}`;
    const backupName = `stardust-sbx-old-${validId}-${token}`;

    // 3. Snapshot ONLY the stopped container's rootfs writable layer (`upperdir`).
    //    Podman `container commit` NEVER includes bind mounts (/mnt/*) or named volumes (/home/agent, /output)!
    //    Old container `cName` remains untouched if commit fails.
    const commitRes = await this.execPodman(
      [
        "container",
        "commit",
        "--pause=false",
        "--change",
        `LABEL ${LABEL_MANAGED}=true`,
        "--change",
        `LABEL ${LABEL_INSTALLATION_ID}=${installationId}`,
        "--change",
        `LABEL ${LABEL_SANDBOX_ID}=${validId}`,
        "--change",
        `LABEL ${LABEL_IMAGE_ROLE}=rootfs_snapshot`,
        "--",
        cName,
        snapshotImage,
      ],
      { timeoutMs: PODMAN_ROOTFS_COMMIT_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (commitRes.exitCode !== 0) {
      await this.removeOwnedSnapshotImageIfPresent(snapshotImage, validId, installationId);
      throw this.logAndBuildPodmanFailureError(
        "container commit",
        "提交沙盒根文件系统快照失败（原有沙盒环境完整保留未删除）",
        commitRes,
        PODMAN_ROOTFS_COMMIT_TIMEOUT_MS,
        validId,
      );
    }

    // 4. Create the replacement container under temporary `stagingName` BEFORE touching `cName`!
    try {
      await this.createContainerInternal({
        id: validId,
        containerNameOverride: stagingName,
        imageOverride: snapshotImage,
        rootfsMode: "committed_rootfs_snapshot",
        installationId,
        displayName,
        starcoreId,
        resources,
        mounts,
        fingerprint,
        cleanupCreatedVolumesOnFailure: false,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (createErr) {
      await this.removeOwnedContainerByNameIfPresent(stagingName, validId, installationId);
      await this.removeOwnedSnapshotImageIfPresent(snapshotImage, validId, installationId);
      throw createErr;
    }

    // 5. Safe two-step rename swap (`cName -> backupName`, `stagingName -> cName`), rolling back if swap fails!
    const renameOldRes = await this.execPodman(["container", "rename", "--", cName, backupName], {
      timeoutMs: PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
    });
    if (renameOldRes.exitCode !== 0) {
      await this.removeOwnedContainerByNameIfPresent(stagingName, validId, installationId);
      await this.removeOwnedSnapshotImageIfPresent(snapshotImage, validId, installationId);
      throw this.logAndBuildPodmanFailureError(
        "container rename",
        "重命名旧沙盒容器失败（原有环境未删除）",
        renameOldRes,
        PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
        validId,
      );
    }

    const renameNewRes = await this.execPodman(["container", "rename", "--", stagingName, cName], {
      timeoutMs: PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
    });
    if (renameNewRes.exitCode !== 0) {
      // Roll back old container back to canonical name!
      await this.execPodman(["container", "rename", "--", backupName, cName], {
        timeoutMs: PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
      }).catch(() => {});
      await this.removeOwnedContainerByNameIfPresent(stagingName, validId, installationId);
      await this.removeOwnedSnapshotImageIfPresent(snapshotImage, validId, installationId);
      throw this.logAndBuildPodmanFailureError(
        "container rename",
        "切换新挂载沙盒容器失败，已自动回滚保留原有沙盒环境",
        renameNewRes,
        PODMAN_CONTAINER_RENAME_TIMEOUT_MS,
        validId,
      );
    }

    // 6. Replacement container is now active under `cName`! Clean up `backupName` and superseded snapshot image.
    await this.execPodman(["container", "rm", "--", backupName], {
      timeoutMs: PODMAN_CONTAINER_REMOVE_TIMEOUT_MS,
    }).catch(() => {});
    if (prevImage !== snapshotImage) {
      await this.removeOwnedSnapshotImageIfPresent(prevImage, validId, installationId);
    }
    await this.quarantineStore.clear(validId);

    this.logs.write(
      "INFO",
      "sandbox",
      "已完成沙盒只读挂载配置无损更新（完整保留根文件系统可写层、/etc、已装软件及 /home/agent、/output 持久卷）。",
      {
        code: "SANDBOX_MOUNTS_RECONFIGURED",
        scope: validId,
      },
    );

    return await this.inspect(validId, { signal: options.signal });
  }

  async convergeRevokedMounts(
    options: { starcoreId?: string; reason?: string; signal?: AbortSignal } = {},
  ): Promise<SandboxRevocationConvergenceReport> {
    const items: SandboxRevocationConvergenceItem[] = [];
    const listRes = await this.list({ signal: options.signal });
    let isolatedCount = 0;
    let failedCount = 0;

    for (const inst of listRes) {
      if (!inst.starcoreId) continue;
      if (options.starcoreId && inst.starcoreId !== options.starcoreId) continue;
      if (!inst.mountStatus.reconfigurationRequired) continue;

      if (inst.state !== "running" && inst.state !== "frozen") {
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "already_stopped",
          converged: true,
        });
        continue;
      }

      const cName = this.containerNameFor(inst.id);
      try {
        if (inst.state === "frozen") {
          await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
        }
        const stopRes = await this.execPodman(["container", "stop", "-t", "2", "--", cName], { timeoutMs: 12_000 });
        if (stopRes.exitCode !== 0) {
          const killRes = await this.execPodman(["container", "kill", "--", cName], { timeoutMs: 8_000 });
          if (killRes.exitCode !== 0) {
            throw new Error(sanitizeDiagnosticLine(stopRes.stderr.toString("utf8") || "PODMAN_STOP_FAILED"));
          }
        }
        const verifyEval = await this.verifyOwnedContainerPhysicallyStopped(inst.id, inst.containerId);
        if (!verifyEval.physicallyStopped) {
          throw new Error(`CONTAINER_NOT_PHYSICALLY_STOPPED:${verifyEval.reason}`);
        }
        await this.quarantineStore.clear(inst.id);
        isolatedCount++;
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "stopped_isolated",
          converged: true,
        });
        this.logs.write("WARN", "sandbox", "因 Storage 目录授权变更或撤销，已立即停止运行/冻结中的关联沙盒。", {
          code: "SANDBOX_REVOKED_MOUNT_STOPPED",
          scope: inst.id,
          channel: inst.starcoreId,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "STOP_FAILED";
        failedCount++;
        await this.quarantineStore.markAdminInterventionRequired({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          adminInterventionRequired: true,
          reason: options.reason ?? inst.mountStatus.reason ?? "目录授权已撤销",
          failedAt: new Date().toISOString(),
          lastError: errMsg,
        });
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "failed_admin_required",
          converged: false,
          error: errMsg,
        });
        this.logs.write("ERROR", "sandbox", "撤销目录授权后自动停止沙盒失败，已锁定环境并标记需管理员处理。", {
          code: "SANDBOX_REVOCATION_CONVERGENCE_FAILED",
          scope: inst.id,
        });
      }
    }

    return {
      checkedCount: items.length,
      isolatedCount,
      failedCount,
      items,
    };
  }

  /**
   * Stop ALL running or frozen Stardust-managed containers (`io.stardust.managed=true`),
   * optionally filtering only containers belonging to a displaced/mismatched `installationId`
   * (e.g., after backup restore), while preserving every sandbox's persistent rootfs & volumes.
   */
  async stopAllActiveSandboxes(
    options: { reason?: string; onlyMismatchedInstallationId?: string; strictVerify?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ stoppedCount: number; failedCount: number }> {
    const caps =
      this.cachedCapabilities.probeMode === "unprobed"
        ? await this.probe({ signal: options.signal })
        : this.cachedCapabilities;
    if (!caps.podmanInstalled || this.host.platform !== "linux") {
      if (options.strictVerify) {
        throw new SandboxRuntimeError(
          "SANDBOX_RUNTIME_UNAVAILABLE",
          503,
          this.host.platform !== "linux"
            ? `当前平台（${this.host.platform}）不支持 Linux 沙盒容器停机收敛。`
            : "未检测到可用的 Podman 可执行文件，无法核实并停止活跃沙盒容器。",
        );
      }
      return { stoppedCount: 0, failedCount: 0 };
    }

    const psRes = await this.execPodman(
      [
        "container",
        "ls",
        "--all",
        "--filter",
        `label=${LABEL_MANAGED}=true`,
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: 12_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (psRes.exitCode !== 0) {
      if (options.strictVerify) {
        throw new SandboxRuntimeError(
          "SANDBOX_COMMAND_FAILED",
          503,
          `无法枚举受管沙盒容器列表（exit=${psRes.exitCode ?? "null"}），拒绝报告停机收敛成功。`,
        );
      }
      return { stoppedCount: 0, failedCount: 0 };
    }

    const names = psRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("stardust-sbx-"));

    let stoppedCount = 0;
    let failedCount = 0;

    for (const cName of names) {
      try {
        const inspectRes = await this.execPodman(["container", "inspect", "--format", "json", "--", cName], {
          timeoutMs: 8_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (inspectRes.exitCode !== 0) {
          const inspectErr = inspectRes.stderr.toString("utf8");
          if (!/no such (?:container|object)/i.test(inspectErr)) {
            failedCount++;
          }
          continue;
        }
        const arr = JSON.parse(inspectRes.stdout.toString("utf8")) as Record<string, unknown>[];
        const raw = arr[0];
        if (!raw) continue;
        const labels = ((raw.Config as { Labels?: Record<string, string> } | undefined)?.Labels) ?? {};
        if (labels[LABEL_MANAGED] !== "true") continue;

        if (
          options.onlyMismatchedInstallationId &&
          labels[LABEL_INSTALLATION_ID] === options.onlyMismatchedInstallationId
        ) {
          continue;
        }

        const stObj = (raw.State as { Status?: string; Running?: boolean; Paused?: boolean } | undefined) ?? {};
        const { running: isRunning, paused: isPaused } = this.parseRawRunPauseFlags(stObj);
        if (!isRunning && !isPaused) {
          continue;
        }

        // Abort any in-flight execs tracked for this sandbox
        const sbId = labels[LABEL_SANDBOX_ID];
        if (sbId) {
          const activeMap = this.activeExecsBySandbox.get(sbId);
          if (activeMap) {
            for (const ctrl of activeMap.values()) ctrl.abort();
          }
        }

        if (isPaused) {
          await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
        }
        const stopRes = await this.execPodman(["container", "stop", "-t", "3", "--", cName], { timeoutMs: 15_000 });
        if (stopRes.exitCode !== 0) {
          const killRes = await this.execPodman(["container", "kill", "--", cName], { timeoutMs: 8_000 });
          if (killRes.exitCode !== 0) {
            failedCount++;
            continue;
          }
        }
        stoppedCount++;
        this.logs.write("INFO", "sandbox", "已在生命周期停机/恢复阶段安全停止运行中的沙盒容器（持久文件系统保留）。", {
          code: "SANDBOX_LIFECYCLE_STOPPED",
          scope: sbId ?? cName,
        });
      } catch {
        failedCount++;
      }
    }

    return { stoppedCount, failedCount };
  }

  async hasActiveManagedContainers(): Promise<boolean> {
    if (this.host.platform !== "linux" || !this.cachedCapabilities.podmanInstalled) return false;
    const psRes = await this.execPodman(
      [
        "container",
        "ls",
        "--all",
        "--filter",
        `label=${LABEL_MANAGED}=true`,
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: 8_000 },
    ).catch(() => null);
    if (!psRes || psRes.exitCode !== 0) return false;
    const names = psRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("stardust-sbx-"));
    for (const cName of names) {
      const inspectRes = await this.execPodman(["container", "inspect", "--format", "json", "--", cName], {
        timeoutMs: 6_000,
      }).catch(() => null);
      if (!inspectRes || inspectRes.exitCode !== 0) continue;
      try {
        const arr = JSON.parse(inspectRes.stdout.toString("utf8")) as Record<string, unknown>[];
        const stObj = (arr[0]?.State as { Status?: string; Running?: boolean; Paused?: boolean } | undefined) ?? {};
        const { running: isRunning, paused: isPaused } = this.parseRawRunPauseFlags(stObj);
        if (isRunning || isPaused) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async list(options: { signal?: AbortSignal } = {}): Promise<SandboxRuntimeInstance[]> {
    const caps =
      this.cachedCapabilities.probeMode === "unprobed"
        ? await this.probe({ signal: options.signal })
        : this.cachedCapabilities;
    if (!caps.podmanInstalled || this.host.platform !== "linux") {
      return [];
    }

    const installationId = await this.ensureInstallationId();
    const psRes = await this.execPodman(
      [
        "container",
        "ls",
        "--all",
        "--filter",
        `label=${LABEL_MANAGED}=true`,
        "--filter",
        `label=${LABEL_INSTALLATION_ID}=${installationId}`,
        "--filter",
        `label=${LABEL_CONTRACT_VERSION}=${SANDBOX_CONTRACT_VERSION}`,
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: 12_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (psRes.exitCode !== 0) {
      return [];
    }

    const names = psRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(
        (s) =>
          s.startsWith("stardust-sbx-") &&
          !s.startsWith("stardust-sbx-stage-") &&
          !s.startsWith("stardust-sbx-old-"),
      );

    const results: SandboxRuntimeInstance[] = [];
    for (const cName of names) {
      const candidateId = cName.slice("stardust-sbx-".length);
      try {
        validateSandboxId(candidateId);
        const st = await this.inspect(candidateId, { signal: options.signal });
        results.push(st);
      } catch {
        // Ignore containers failing strict label or ID verification.
      }
    }
    return results;
  }

  async destroy(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const installationId = await this.ensureInstallationId();
    // Strictly verify ownership BEFORE deleting container or volumes!
    const existing = await this.inspect(validId, { signal: options.signal });
    const cName = this.containerNameFor(validId);

    if (existing.state === "frozen") {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }
    if (existing.state === "running" || existing.state === "frozen") {
      await this.execPodman(["container", "stop", "-t", "2", "--", cName], { timeoutMs: 12_000 }).catch(() => {});
    }

    const rmContainer = await this.execPodman(["container", "rm", "-f", "--", cName], {
      timeoutMs: PODMAN_CONTAINER_REMOVE_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (rmContainer.exitCode !== 0) {
      throw this.logAndBuildPodmanFailureError(
        "container rm",
        "销毁沙盒容器失败",
        rmContainer,
        PODMAN_CONTAINER_REMOVE_TIMEOUT_MS,
        validId,
      );
    }

    // Remove ONLY the two owned, label-verified volumes for this sandbox; NEVER touch Storage or unknown volumes!
    for (const volName of [this.homeVolumeNameFor(validId), this.outputVolumeNameFor(validId)]) {
      const vInspect = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
        timeoutMs: 8_000,
      });
      if (vInspect.exitCode === 0) {
        try {
          const arr = JSON.parse(vInspect.stdout.toString("utf8")) as { Labels?: Record<string, string> }[];
          const labels = arr[0]?.Labels ?? {};
          if (
            labels[LABEL_MANAGED] === "true" &&
            labels[LABEL_INSTALLATION_ID] === installationId &&
            labels[LABEL_SANDBOX_ID] === validId
          ) {
            await this.execPodman(["volume", "rm", "--", volName], { timeoutMs: 10_000 });
          }
        } catch {
          // Leave unverified volumes untouched.
        }
      }
    }

    if (existing.image !== this.baseImage) {
      await this.removeOwnedSnapshotImageIfPresent(existing.image, validId, installationId);
    }
    await this.quarantineStore.clear(validId);

    this.logs.write("INFO", "sandbox", "已销毁沙盒实例及其专属工作卷（Storage 已导出资源不受影响）。", {
      code: "SANDBOX_DESTROYED",
      scope: validId,
    });
  }
}
