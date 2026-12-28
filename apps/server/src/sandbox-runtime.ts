export type SandboxState =
  | "created"
  | "running"
  | "frozen"
  | "stopped"
  | "destroyed"
  | "error"
  | "unknown";

export type RuntimeAvailabilityStatus =
  | "available"
  | "degraded"
  | "unavailable"
  | "unknown";

export type RuntimeProbeMode = "unprobed" | "lightweight" | "verified";

export type SandboxErrorCode =
  | "SANDBOX_RUNTIME_UNAVAILABLE"
  | "SANDBOX_CAPABILITY_DEGRADED"
  | "SANDBOX_ADMIN_INTERVENTION_REQUIRED"
  | "SANDBOX_INVALID_ID"
  | "SANDBOX_INVALID_INPUT"
  | "SANDBOX_NOT_FOUND"
  | "SANDBOX_ALREADY_EXISTS"
  | "SANDBOX_OWNERSHIP_MISMATCH"
  | "SANDBOX_INVALID_STATE"
  | "SANDBOX_FREEZE_FAILED"
  | "SANDBOX_RESUME_FAILED"
  | "SANDBOX_MOUNT_INVALID"
  | "SANDBOX_MOUNT_UNSAFE_CONTENT"
  | "SANDBOX_MOUNT_RECONFIG_REQUIRED"
  | "SANDBOX_PACKAGE_POLICY_BLOCKED"
  | "SANDBOX_EXEC_TIMEOUT"
  | "SANDBOX_EXEC_CANCELLED"
  | "SANDBOX_COMMAND_FAILED";

export class SandboxRuntimeError extends Error {
  readonly code: SandboxErrorCode;
  readonly status: number;

  constructor(code: SandboxErrorCode, status: number, message: string) {
    super(message);
    this.name = "SandboxRuntimeError";
    this.code = code;
    this.status = status;
  }
}

export const DEFAULT_SANDBOX_BASE_IMAGE = "localhost/stardust-sandbox-base:debian13-s1";
export const SANDBOX_CONTRACT_VERSION = "s1.v1";
export const SANDBOX_WORKER_PROTOCOL_VERSION = "s1.1.v1";
export const DEFAULT_SANDBOX_WORKER_SOCKET_PATH = "/run/stardust-sandbox/worker.sock";
export const DEFAULT_SANDBOX_WORKER_TOKEN_PATH = "/etc/stardust-sandbox/ipc.token";

// Default per-sandbox limits aligned with S1 / S2 baseline policy:
// 1 vCPU, 512 MiB RAM (no swap), 128 PIDs, 64 MiB /dev/shm, network disabled.
export const DEFAULT_SANDBOX_CPUS = 1;
export const DEFAULT_SANDBOX_MEMORY_BYTES = 512 * 1024 ** 2; // 512 MiB
export const DEFAULT_SANDBOX_PIDS_LIMIT = 128;
export const DEFAULT_SANDBOX_SHM_BYTES = 64 * 1024 ** 2; // 64 MiB
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB per stream
export const MAX_EXEC_OUTPUT_BYTES_CEILING = 4 * 1024 ** 2; // 4 MiB per stream
export const DEFAULT_IDLE_FREEZE_SECONDS_S2_RESERVED = 180;
export const DEFAULT_MAX_PARALLEL_RUNNING_S2_RESERVED = 1;

// Container lifecycle management timeout budgets (strictly separate from DEFAULT_EXEC_TIMEOUT_MS):
// On low-power unprivileged LXC / non-idmapped overlay storage (`Supports shifting: false`),
// cold `--userns=keep-id:uid=1000,gid=1000` layer preparation can take ~100–200s.
export const PODMAN_CONTAINER_CREATE_TIMEOUT_MS = 300_000; // 300s inner `podman container create`
export const PODMAN_VOLUME_INSPECT_TIMEOUT_MS = 8_000;
export const PODMAN_VOLUME_CREATE_TIMEOUT_MS = 10_000;
export const PODMAN_VOLUME_REMOVE_TIMEOUT_MS = 10_000;
export const PODMAN_CONTAINER_EXISTS_TIMEOUT_MS = 8_000;
export const PODMAN_CONTAINER_INSPECT_TIMEOUT_MS = 10_000;
export const PODMAN_CONTAINER_RENAME_TIMEOUT_MS = 10_000;
export const PODMAN_CONTAINER_REMOVE_TIMEOUT_MS = 15_000;
export const PODMAN_ROOTFS_COMMIT_TIMEOUT_MS = 180_000;
export const PODMAN_SNAPSHOT_IMAGE_REMOVE_TIMEOUT_MS = 20_000;
export const PODMAN_RECONFIGURE_STOP_BUDGET_MS = 20_000;
export const PODMAN_CREATE_CLEANUP_BUDGET_MS =
  PODMAN_CONTAINER_REMOVE_TIMEOUT_MS + 2 * (PODMAN_VOLUME_INSPECT_TIMEOUT_MS + PODMAN_VOLUME_REMOVE_TIMEOUT_MS);
export const PODMAN_RECONFIGURE_SWAP_AND_CLEANUP_BUDGET_MS =
  2 * PODMAN_CONTAINER_RENAME_TIMEOUT_MS +
  PODMAN_CONTAINER_REMOVE_TIMEOUT_MS +
  PODMAN_VOLUME_INSPECT_TIMEOUT_MS +
  PODMAN_SNAPSHOT_IMAGE_REMOVE_TIMEOUT_MS;
export const WORKER_IPC_LIFECYCLE_HEADROOM_MS = 20_000;

// Outer Worker RPC timeout budgets derived directly from the complete inner operation + cleanup chain:
export const WORKER_CREATE_RPC_TIMEOUT_MS =
  PODMAN_CONTAINER_EXISTS_TIMEOUT_MS +
  2 * (PODMAN_VOLUME_INSPECT_TIMEOUT_MS + PODMAN_VOLUME_CREATE_TIMEOUT_MS) +
  PODMAN_CONTAINER_CREATE_TIMEOUT_MS +
  Math.max(PODMAN_CONTAINER_INSPECT_TIMEOUT_MS, PODMAN_CREATE_CLEANUP_BUDGET_MS) +
  WORKER_IPC_LIFECYCLE_HEADROOM_MS;

export const WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS =
  PODMAN_CONTAINER_INSPECT_TIMEOUT_MS +
  PODMAN_RECONFIGURE_STOP_BUDGET_MS +
  PODMAN_ROOTFS_COMMIT_TIMEOUT_MS +
  2 * (PODMAN_VOLUME_INSPECT_TIMEOUT_MS + PODMAN_VOLUME_CREATE_TIMEOUT_MS) +
  PODMAN_CONTAINER_CREATE_TIMEOUT_MS +
  PODMAN_RECONFIGURE_SWAP_AND_CLEANUP_BUDGET_MS +
  PODMAN_CONTAINER_INSPECT_TIMEOUT_MS +
  WORKER_IPC_LIFECYCLE_HEADROOM_MS;

export interface SandboxResourceLimits {
  /** vCPU quota (e.g. 1.0 = 100000/100000 us). */
  cpus: number;
  /** Hard resident + cache memory ceiling in bytes. */
  memoryBytes: number;
  /** Total memory + swap ceiling in bytes (defaults equal to memoryBytes => 0 swap). */
  memorySwapBytes: number;
  /** Hard cgroup pids.max limit. */
  pidsLimit: number;
  /** /dev/shm tmpfs ceiling in bytes. */
  shmBytes: number;
}

export interface VerifiedReadonlyMount {
  directory: string;
  directoryId: string;
  sourceRealPath: string;
  mountPath: string;
  mode: "ro";
  dev: number;
  ino: number;
}

export interface SandboxCreateRequest {
  /** Core-generated stable sandbox ID (lowercase alphanumeric + hyphens, e.g. sbx-...). */
  id: string;
  /** Optional display label; never used as container name or security identifier. */
  displayName?: string;
  /** Owning Starcore ID for Storage mount resolution, or undefined for unmounted sandbox. */
  starcoreId?: string;
  /** Optional explicit verified mounts (used by Core->Worker bridge and isolated Linux self-check). */
  explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
  /** Optional resource limit overrides (bounded by host policy). */
  resources?: Partial<SandboxResourceLimits>;
  /** Network mode; fixed to "none" in S1 / S1.1. */
  networkMode?: "none";
  /** Allow creation in degraded mode ONLY when explicitly flagged by an admin self-check tool. */
  allowDegradedForAdminVerify?: boolean;
  signal?: AbortSignal;
}

export interface SandboxDiskUsage {
  imageBytes: number | null;
  writableLayerBytes: number | null;
  homeVolumeBytes: number | null;
  outputVolumeBytes: number | null;
  runtimeDataRootBytes: number | null;
  filesystemFreeBytes: number | null;
  filesystemAvailableBytes: number | null;
  runtimeTotalLimitBytes?: number | null;
  dedicatedVolumeMounted?: boolean;
}

export interface SandboxMountStatus {
  appliedFingerprint: string;
  currentFingerprint: string | null;
  mounts: {
    directory: string;
    mountPath: string;
    mode: "ro";
  }[];
  reconfigurationRequired: boolean;
  reason?: string;
}

export type RootfsPreservationMode = "base_image" | "committed_rootfs_snapshot";

export interface SandboxRuntimeInstance {
  id: string;
  containerName: string;
  containerId: string | null;
  installationId: string;
  contractVersion: string;
  displayName: string | null;
  starcoreId: string | null;
  image: string;
  rootfsPreservationMode?: RootfsPreservationMode;
  state: SandboxState;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  networkMode: "none" | "unknown";
  resources: SandboxResourceLimits;
  mountStatus: SandboxMountStatus;
  adminInterventionRequired?: boolean;
  adminInterventionReason?: string | null;
}

export interface SandboxRuntimeState extends SandboxRuntimeInstance {
  pid: number | null;
  running: boolean;
  paused: boolean;
  oomKilled: boolean;
  exitCode: number | null;
  /** Live cgroup memory usage (reported for both running AND frozen sandboxes). */
  memoryUsageBytes: number | null;
  effectiveCgroupLimits: {
    cpuQuotaUs: number | null;
    cpuPeriodUs: number | null;
    memoryMaxBytes: number | null;
    pidsMax: number | null;
  } | null;
  diskUsage: SandboxDiskUsage | null;
  errorDiagnostic: string | null;
}

export interface SandboxExecuteRequest {
  /** Either structured argv (preferred) or a shell command interpreted strictly INSIDE the verified sandbox (/bin/bash -lc). */
  argv?: readonly string[];
  shellCommand?: string;
  /** Working directory inside the sandbox (must be absolute POSIX path, defaults to /home/agent). */
  cwd?: string;
  /** Optional stdin payload piped to the in-sandbox process. */
  stdin?: string | Uint8Array;
  /** Explicit environment variables passed into the sandbox process (host env is never inherited). */
  env?: Readonly<Record<string, string>>;
  /** Execution timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum bytes captured per stream (stdout and stderr each). */
  maxOutputBytes?: number;
  /** Optional streaming callbacks for bounded real-time output chunks. */
  onStdoutChunk?: (chunk: Buffer) => void;
  onStderrChunk?: (chunk: Buffer) => void;
  /** Allow execution in degraded capability mode ONLY for admin technical verification. */
  allowDegradedForAdminVerify?: boolean;
  signal?: AbortSignal;
}

export type ExecConvergenceAction = "none" | "reaped_exec_tree" | "container_stopped" | "unverified";

export interface SandboxExecuteResult {
  sandboxId: string;
  execId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  processConverged: boolean;
  convergenceAction: ExecConvergenceAction;
  /** True when the entire sandbox container had to be stopped to guarantee process convergence. */
  stoppedSandboxToConverge?: boolean;
  /** IDs of any other concurrent execute() calls in the same sandbox interrupted by stopping the container. */
  interruptedConcurrentExecIds?: string[];
}

export interface RuntimeDiagnosticItem {
  code: string;
  message: string;
  exitCode?: number | null;
}

export type RuntimeExecutionMode = "worker_bridge" | "direct" | "unconfigured";

export interface RuntimeWorkerBridgeStatus {
  configured: boolean;
  connected: boolean;
  socketPath: string | null;
  protocolVersion: string | null;
  workerPid: number | null;
  workerSha: string | null;
  coreSha: string | null;
  versionMatched: boolean | null;
  socketActivation: boolean | null;
}

export type DiskProtectionLevel = "per_sandbox_hard_quota" | "dedicated_runtime_volume" | "none";

export type VolumeBackingType =
  | "dedicated_block_device"
  | "preallocated_loopback"
  | "sparse_loopback"
  | "unverified_mount"
  | "shared_filesystem";

export interface RuntimeDiskProtectionInfo {
  /** True when Podman graphroot resides on a separate mount point (st_dev) from Core SQLite & Storage. */
  dedicatedVolumeMounted: boolean;
  /** Observed mount device ID (st_dev) of the Sandbox Runtime root directory when available. */
  graphRootDev?: number | null;
  /** Physical backing classification of the volume (explicitly distinguishes sparse vs preallocated loopback!). */
  volumeBackingType?: VolumeBackingType;
  /** True ONLY when the dedicated volume is confirmed non-sparse / physically isolated from Core's filesystem. */
  volumeProtectionVerified?: boolean;
  /** Total capacity ceiling of the dedicated Sandbox Runtime filesystem (null if sharing Core filesystem or unverified). */
  runtimeTotalLimitBytes: number | null;
  /** True ONLY when underlying storage driver + filesystem enforces per-container hard quota (e.g. XFS pquota + overlay.size). */
  perSandboxHardQuotaAvailable: boolean;
  /** Observed directory byte usage of graphRoot (statistical observation only, never treated as a hard quota). */
  directoryUsageBytes: number | null;
  filesystemFreeBytes: number | null;
  filesystemAvailableBytes: number | null;
  effectiveProtectionLevel: DiskProtectionLevel;
  detail: string;
}

/**
 * Explicit separation of the four package installation scopes (Section 6):
 * 1. sandbox_user_package: unprivileged pip/venv/npm in /home/agent (UID 1000:1000)
 * 2. sandbox_system_package: controlled container-root APT/dpkg in sandbox writable layer (no ambient sudo)
 * 3. package_download_network: network egress policy required to download remote packages (disabled by default)
 * 4. host_system_package: host OS packages (podman/uidmap/acl), restricted strictly to human host administrator
 */
export type SandboxPackageScope =
  | "sandbox_user_package"
  | "sandbox_system_package"
  | "package_download_network"
  | "host_system_package";

export interface SandboxPackageBoundaryRequest {
  sandboxId?: string;
  scope: SandboxPackageScope;
  manager: "pip" | "npm" | "apt" | "dpkg_offline";
  packages: readonly string[];
  requiresNetworkDownload?: boolean;
  offlineDebPaths?: readonly string[];
}

export interface SandboxPackageBoundaryEvaluation {
  allowedInCurrentPolicy: boolean;
  scope: SandboxPackageScope;
  manager: "pip" | "npm" | "apt" | "dpkg_offline";
  validatedPackages: string[];
  executionIdentity: "sandbox_agent_1000" | "worker_controlled_container_root_minimal_caps" | "forbidden_host";
  requiredContainerCapabilities: string[];
  ambientSudoGranted: false;
  networkAvailable: false;
  persistsAcrossStopAndReconfigure: boolean;
  blockingReasonCode: string | null;
  summary: string;
}

export interface SandboxRevocationConvergenceItem {
  sandboxId: string;
  starcoreId: string | null;
  previousState: SandboxState;
  action: "already_stopped" | "stopped_isolated" | "failed_admin_required";
  converged: boolean;
  error?: string;
}

export interface SandboxRevocationConvergenceReport {
  checkedCount: number;
  isolatedCount: number;
  failedCount: number;
  items: SandboxRevocationConvergenceItem[];
}

export interface RuntimeCapabilities {
  status: RuntimeAvailabilityStatus;
  checkedAt: string | null;
  probeMode: RuntimeProbeMode;
  executionMode: RuntimeExecutionMode;
  platform: NodeJS.Platform;
  arch: string;
  podmanInstalled: boolean;
  podmanBinary: string | null;
  podmanVersion: string | null;
  ociRuntime: string | null;
  rootless: boolean | null;
  userNamespace: boolean | null;
  subuidConfigured: boolean | null;
  subgidConfigured: boolean | null;
  newuidmapAvailable: boolean | null;
  capabilityBoundingSetOk: boolean | null;
  cgroupVersion: "v2" | "v1" | "unknown" | null;
  cgroupControllers: string[];
  cpuLimitAvailable: boolean | null;
  memoryLimitAvailable: boolean | null;
  pidsLimitAvailable: boolean | null;
  freezeResumeAvailable: boolean | null;
  persistenceAvailable: boolean | null;
  readonlyMountAvailable: boolean | null;
  networkIsolationAvailable: boolean | null;
  diskHardQuotaAvailable: boolean;
  diskHardQuotaDetail: string;
  diskProtection: RuntimeDiskProtectionInfo;
  workerBridge: RuntimeWorkerBridgeStatus;
  baseImageName: string;
  baseImagePresent: boolean | null;
  baseImageId?: string | null;
  baseImageSizeBytes?: number | null;
  runtimeUser: {
    uid: number | null;
    gid: number | null;
    username: string | null;
    homeDir: string | null;
    xdgRuntimeDir: string | null;
  };
  storageDriver: string | null;
  graphRoot: string | null;
  runRoot: string | null;
  filesystemFreeBytes: number | null;
  filesystemAvailableBytes: number | null;
  systemdCompatibility: {
    coreServiceDetected: boolean;
    capabilityBoundingSetRestricted: boolean;
    cgroupDelegated: boolean;
    summary: string;
  };
  warnings: RuntimeDiagnosticItem[];
  failureReasons: RuntimeDiagnosticItem[];
}

export interface RuntimeProbeOptions {
  /** "lightweight" performs read-only host & podman info checks without creating containers. */
  mode?: "lightweight";
  signal?: AbortSignal;
}

export interface SandboxVerificationScenarioResult {
  id: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";
  name: string;
  passed: boolean;
  durationMs: number;
  summary: string;
  details?: Record<string, unknown>;
  error?: string;
}

export type SandboxStorageMode = "existing_mount" | "loopback_image" | "system_disk";

export interface SandboxVerificationReportIdentity {
  installationId: string | null;
  baseImageId: string | null;
  podmanVersion: string | null;
  runtimeUid: number | null;
  subuidRange: string | null;
  subgidRange: string | null;
  storageDriver: string | null;
  cgroupVersion: string | null;
  storageMode: SandboxStorageMode | "unknown" | null;
  graphRootDev: number | null;
}

export interface SandboxVerificationReport {
  format: 1;
  verifiedAt: string;
  bootId: string | null;
  platform: string;
  arch: string;
  podmanVersion: string | null;
  baseImage: string;
  baseImageId?: string | null;
  baseImageSizeBytes: number | null;
  overallPassed: boolean;
  environmentIdentity?: SandboxVerificationReportIdentity;
  capabilities: RuntimeCapabilities;
  scenarios: SandboxVerificationScenarioResult[];
}

export type SandboxVerificationStatus = "unexecuted" | "running" | "passed" | "failed" | "stale";

export interface SandboxVerificationCurrentIdentity {
  runtimeInstalled: boolean;
  bootId?: string | null;
  installationId?: string | null;
  baseImage?: string | null;
  baseImagePresent?: boolean | null;
  baseImageId?: string | null;
  podmanVersion?: string | null;
  runtimeUid?: number | null;
  subuidRange?: string | null;
  subgidRange?: string | null;
  storageDriver?: string | null;
  cgroupVersion?: string | null;
  storageMode?: SandboxStorageMode | "unknown" | null;
  dedicatedVolumeMounted?: boolean | null;
  volumeBackingType?: VolumeBackingType | null;
  graphRootDev?: number | null;
}

export interface SandboxVerificationEvaluation {
  status: SandboxVerificationStatus;
  statusLabel: string;
  staleReasons: string[];
  provenanceTrusted: boolean;
  provenanceError: string | null;
  report: SandboxVerificationReport | null;
}

/**
 * Core-attested verification report envelope transmitted over authenticated IPC
 * (`stardust` Core -> `stardust-sandbox` Worker) so Worker never reads `/opt/stardust/shared/data`
 * while forming a 100% consistent fail-closed runtime admission decision with Core.
 */
export interface AttestedVerificationReportEnvelope {
  reportFilePresent: boolean;
  provenanceTrusted: boolean;
  provenanceError: string | null;
  report: SandboxVerificationReport | null;
}

export interface SandboxRuntime {
  /** Return last cached capabilities (status = "unknown" before first probe). */
  getCachedCapabilities(): RuntimeCapabilities;

  /**
   * True when the on-disk verification report file metadata changed since the last `probe()`,
   * requiring a fresh lightweight probe before admitting normal Agent operations.
   */
  hasPendingVerificationReportChange?(): boolean;

  /** Probe actual host, userns, cgroup v2, freezer, storage driver, disk isolation, and Worker/Podman state. */
  probe(options?: RuntimeProbeOptions): Promise<RuntimeCapabilities>;

  create(request: SandboxCreateRequest): Promise<SandboxRuntimeInstance>;

  start(id: string, options?: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean }): Promise<void>;

  freeze(id: string, options?: { signal?: AbortSignal }): Promise<void>;

  resume(id: string, options?: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean }): Promise<void>;

  stop(id: string, options?: { signal?: AbortSignal; timeoutSeconds?: number }): Promise<void>;

  inspect(id: string, options?: { signal?: AbortSignal; includeDiskUsage?: boolean }): Promise<SandboxRuntimeState>;

  execute(id: string, request: SandboxExecuteRequest): Promise<SandboxExecuteResult>;

  /**
   * Safely update Storage read-only bind mounts while preserving /home/agent, /output,
   * AND the container's rootfs writable layer (/etc configs, installed APT/system packages, /opt, /usr/local, /tmp).
   * Never deletes the existing container before the replacement container is created and verified.
   */
  reconfigureMounts(
    id: string,
    options?: {
      explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<SandboxRuntimeInstance>;

  /**
   * Immediately isolate and stop any running or frozen sandboxes whose Storage directory grants
   * have been revoked, modified, or invalidated. Marks sandboxes as requiring admin intervention if stop fails.
   */
  convergeRevokedMounts?(options?: {
    starcoreId?: string;
    reason?: string;
    signal?: AbortSignal;
  }): Promise<SandboxRevocationConvergenceReport>;

  /**
   * Evaluate controlled package installation boundaries without granting unrestricted sudo or host access.
   */
  evaluatePackageInstallBoundary?(request: SandboxPackageBoundaryRequest): SandboxPackageBoundaryEvaluation;

  /**
   * Stop all running or frozen Stardust-managed sandbox containers (preserving persistent filesystems)
   * during Core/Worker shutdown, update, rollback, backup, or restore so zero background containers keep stale mounts.
   */
  stopAllActiveSandboxes?(options?: {
    reason?: string;
    onlyMismatchedInstallationId?: string;
    strictVerify?: boolean;
    signal?: AbortSignal;
  }): Promise<{ stoppedCount: number; failedCount: number }>;

  list(options?: { signal?: AbortSignal }): Promise<SandboxRuntimeInstance[]>;

  destroy(id: string, options?: { signal?: AbortSignal }): Promise<void>;
}

const SANDBOX_ID_RE = /^sbx-[a-z0-9](?:[a-z0-9-]{4,44}[a-z0-9])$/;
const POSIX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DEBIAN_PKG_NAME_RE = /^[a-z0-9][a-z0-9+.-]{0,127}$/;
const USER_PKG_SPEC_RE = /^[A-Za-z0-9@_./=<>!~+-]{1,160}$/;
const FORBIDDEN_SANDBOX_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "__STARDUST_EXEC_ID",
]);

export const MINIMAL_CONTAINER_APT_CAPABILITIES = [
  "CAP_CHOWN",
  "CAP_DAC_OVERRIDE",
  "CAP_FOWNER",
  "CAP_FSETID",
  "CAP_SETUID",
  "CAP_SETGID",
] as const;

export function validateSandboxId(raw: unknown): string {
  if (typeof raw !== "string" || !SANDBOX_ID_RE.test(raw) || raw.includes("--")) {
    throw new SandboxRuntimeError(
      "SANDBOX_INVALID_ID",
      400,
      "无效的沙盒标识（必须是由 Core 生成的受控 sbx-* 小写字母数字标识）。",
    );
  }
  return raw;
}

export function validateSandboxPosixCwd(raw: unknown): string {
  if (raw === undefined) return "/home/agent";
  if (
    typeof raw !== "string" ||
    !raw.startsWith("/") ||
    raw.length > 512 ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    raw.split("/").some((seg) => seg === "..")
  ) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "沙盒工作目录必须是合法的容器内绝对路径。");
  }
  return raw;
}

export function validateSandboxEnvMap(raw: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (!raw) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "沙盒环境变量必须是键值对象。");
  }
  const entries = Object.entries(raw);
  if (entries.length > 64) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "单次执行环境变量数量超出上限（64）。");
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!POSIX_ENV_KEY_RE.test(k) || FORBIDDEN_SANDBOX_ENV_KEYS.has(k)) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, `不允许设置受保护或非法的环境变量名：${k}`);
    }
    if (typeof v !== "string" || Buffer.byteLength(v, "utf8") > 8_192 || v.includes("\x00")) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, `环境变量 ${k} 的值无效或超出长度限制。`);
    }
    clean[k] = v;
  }
  return clean;
}

export function validatePackageNamesForManager(
  manager: "pip" | "npm" | "apt" | "dpkg_offline",
  packages: readonly unknown[],
): string[] {
  if (!Array.isArray(packages) || packages.length === 0 || packages.length > 64) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "软件包列表必须包含 1 至 64 个有效包标识。");
  }
  const out: string[] = [];
  for (const raw of packages) {
    if (typeof raw !== "string" || !raw || raw.startsWith("-")) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "软件包名称格式非法或包含选项注入前缀。");
    }
    if (manager === "apt" || manager === "dpkg_offline") {
      if (!DEBIAN_PKG_NAME_RE.test(raw)) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, `非法的 Debian 系统软件包名：${raw}`);
      }
    } else if (!USER_PKG_SPEC_RE.test(raw) || raw.includes("..")) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, `非法的用户级语言依赖包标识：${raw}`);
    }
    out.push(raw);
  }
  return out;
}

export function evaluateSandboxPackageBoundary(
  request: SandboxPackageBoundaryRequest,
): SandboxPackageBoundaryEvaluation {
  if (request.sandboxId !== undefined) {
    validateSandboxId(request.sandboxId);
  }

  if (request.scope === "host_system_package") {
    return {
      allowedInCurrentPolicy: false,
      scope: "host_system_package",
      manager: request.manager,
      validatedPackages: [],
      executionIdentity: "forbidden_host",
      requiredContainerCapabilities: [],
      ambientSudoGranted: false,
      networkAvailable: false,
      persistsAcrossStopAndReconfigure: false,
      blockingReasonCode: "HOST_PACKAGE_INSTALL_FORBIDDEN",
      summary: "严禁通过 Core、Worker 或沙盒接口安装宿主机系统软件；宿主机依赖仅限管理员主动执行受审脚本。",
    };
  }

  const validatedPackages = validatePackageNamesForManager(request.manager, request.packages);
  const needsNet = request.requiresNetworkDownload !== false && request.manager !== "dpkg_offline";

  if (request.scope === "package_download_network") {
    return {
      allowedInCurrentPolicy: false,
      scope: "package_download_network",
      manager: request.manager,
      validatedPackages,
      executionIdentity: "sandbox_agent_1000",
      requiredContainerCapabilities: [],
      ambientSudoGranted: false,
      networkAvailable: false,
      persistsAcrossStopAndReconfigure: true,
      blockingReasonCode: "SANDBOX_NETWORK_DISABLED_BY_DEFAULT",
      summary:
        "S1 / S1.1 默认固定 --network=none，不开放直接联网下载软件包；未来需经独立的软件包下载网络授权或离线缓存源提供。",
    };
  }

  if (request.scope === "sandbox_user_package") {
    if (request.manager !== "pip" && request.manager !== "npm") {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "沙盒用户级依赖仅支持 pip / venv 或 npm。");
    }
    if (needsNet) {
      return {
        allowedInCurrentPolicy: false,
        scope: "sandbox_user_package",
        manager: request.manager,
        validatedPackages,
        executionIdentity: "sandbox_agent_1000",
        requiredContainerCapabilities: [],
        ambientSudoGranted: false,
        networkAvailable: false,
        persistsAcrossStopAndReconfigure: true,
        blockingReasonCode: "SANDBOX_NETWORK_DISABLED_BY_DEFAULT",
        summary:
          "用户级依赖（pip/venv/npm）以非特权 agent(1000:1000) 写入 /home/agent，无需 sudo 或容器特权；但当前默认关闭外部网络，仅支持从只读挂载的离线 wheel/tarball 安装。",
      };
    }
    return {
      allowedInCurrentPolicy: true,
      scope: "sandbox_user_package",
      manager: request.manager,
      validatedPackages,
      executionIdentity: "sandbox_agent_1000",
      requiredContainerCapabilities: [],
      ambientSudoGranted: false,
      networkAvailable: false,
      persistsAcrossStopAndReconfigure: true,
      blockingReasonCode: null,
      summary:
        "允许以非特权 agent(1000:1000) 从已授权的 /mnt/* 离线包目录安装用户级 Python/Node 依赖，持久保存于 /home/agent。",
    };
  }

  // scope === "sandbox_system_package"
  if (request.manager !== "apt" && request.manager !== "dpkg_offline") {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "沙盒系统级软件安装仅支持 apt 或 dpkg_offline。");
  }
  if (request.offlineDebPaths !== undefined) {
    for (const p of request.offlineDebPaths) {
      validateSandboxPosixCwd(p);
      if (!p.endsWith(".deb")) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, `离线安装包路径必须以 .deb 结尾：${p}`);
      }
    }
  }

  return {
    allowedInCurrentPolicy: false,
    scope: "sandbox_system_package",
    manager: request.manager,
    validatedPackages,
    executionIdentity: "worker_controlled_container_root_minimal_caps",
    requiredContainerCapabilities: [...MINIMAL_CONTAINER_APT_CAPABILITIES],
    ambientSudoGranted: false,
    networkAvailable: false,
    persistsAcrossStopAndReconfigure: true,
    blockingReasonCode: needsNet
      ? "APT_REQUIRES_APPROVAL_AND_PACKAGE_NETWORK_GATE"
      : "SYSTEM_PACKAGE_APPROVAL_FLOW_RESERVED_S2_S3",
    summary:
      "沙盒系统级软件严禁通过无限制 sudo 执行；未来经审批后仅由 Runtime Worker 以受控容器内 UID 0（映射至宿主机非特权 subuid）配合最小用户命名空间文件能力集（CAP_CHOWN/DAC_OVERRIDE/FOWNER/FSETID/SETUID/SETGID）单次安装，且修改随容器可写层在挂载重配后完整保留。",
  };
}

export function normalizeSandboxResourceLimits(partial?: Partial<SandboxResourceLimits>): SandboxResourceLimits {
  const cpus = partial?.cpus ?? DEFAULT_SANDBOX_CPUS;
  if (typeof cpus !== "number" || !Number.isFinite(cpus) || cpus < 0.1 || cpus > 16) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "CPU 配额必须在 0.1 至 16 vCPU 之间。");
  }
  const memoryBytes = partial?.memoryBytes ?? DEFAULT_SANDBOX_MEMORY_BYTES;
  if (
    typeof memoryBytes !== "number" ||
    !Number.isSafeInteger(memoryBytes) ||
    memoryBytes < 64 * 1024 ** 2 ||
    memoryBytes > 32 * 1024 ** 3
  ) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "内存限制必须在 64 MiB 至 32 GiB 之间。");
  }
  const memorySwapBytes = partial?.memorySwapBytes ?? memoryBytes;
  if (
    typeof memorySwapBytes !== "number" ||
    !Number.isSafeInteger(memorySwapBytes) ||
    memorySwapBytes < memoryBytes ||
    memorySwapBytes > memoryBytes * 2
  ) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "Swap 上限必须不少于内存上限且不超过其 2 倍。");
  }
  const pidsLimit = partial?.pidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT;
  if (typeof pidsLimit !== "number" || !Number.isSafeInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "最大进程数限制必须在 16 至 4096 之间。");
  }
  const shmBytes = partial?.shmBytes ?? DEFAULT_SANDBOX_SHM_BYTES;
  if (
    typeof shmBytes !== "number" ||
    !Number.isSafeInteger(shmBytes) ||
    shmBytes < 4 * 1024 ** 2 ||
    shmBytes > Math.min(memoryBytes, 1024 ** 3)
  ) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "/dev/shm 限制必须在 4 MiB 至内存上限之间。");
  }
  return {
    cpus: Math.round(cpus * 100) / 100,
    memoryBytes,
    memorySwapBytes,
    pidsLimit,
    shmBytes,
  };
}

export function createInitialUnknownCapabilities(
  baseImageName = DEFAULT_SANDBOX_BASE_IMAGE,
  executionMode: RuntimeExecutionMode = "direct",
): RuntimeCapabilities {
  return {
    status: "unknown",
    checkedAt: null,
    probeMode: "unprobed",
    executionMode,
    platform: process.platform,
    arch: process.arch,
    podmanInstalled: false,
    podmanBinary: null,
    podmanVersion: null,
    ociRuntime: null,
    rootless: null,
    userNamespace: null,
    subuidConfigured: null,
    subgidConfigured: null,
    newuidmapAvailable: null,
    capabilityBoundingSetOk: null,
    cgroupVersion: null,
    cgroupControllers: [],
    cpuLimitAvailable: null,
    memoryLimitAvailable: null,
    pidsLimitAvailable: null,
    freezeResumeAvailable: null,
    persistenceAvailable: null,
    readonlyMountAvailable: null,
    networkIsolationAvailable: null,
    diskHardQuotaAvailable: false,
    diskHardQuotaDetail: "尚未检测存储驱动与底层文件系统配额支持情况。",
    diskProtection: {
      dedicatedVolumeMounted: false,
      volumeBackingType: "shared_filesystem",
      volumeProtectionVerified: false,
      runtimeTotalLimitBytes: null,
      perSandboxHardQuotaAvailable: false,
      directoryUsageBytes: null,
      filesystemFreeBytes: null,
      filesystemAvailableBytes: null,
      effectiveProtectionLevel: "none",
      detail: "尚未检测独立沙盒数据卷与底层磁盘配额状态。",
    },
    workerBridge: {
      configured: executionMode === "worker_bridge",
      connected: false,
      socketPath: null,
      protocolVersion: null,
      workerPid: null,
      workerSha: null,
      coreSha: null,
      versionMatched: null,
      socketActivation: null,
    },
    baseImageName,
    baseImagePresent: null,
    baseImageId: null,
    baseImageSizeBytes: null,
    runtimeUser: {
      uid: typeof process.getuid === "function" ? process.getuid() : null,
      gid: typeof process.getgid === "function" ? process.getgid() : null,
      username: null,
      homeDir: null,
      xdgRuntimeDir: null,
    },
    storageDriver: null,
    graphRoot: null,
    runRoot: null,
    filesystemFreeBytes: null,
    filesystemAvailableBytes: null,
    systemdCompatibility: {
      coreServiceDetected: false,
      capabilityBoundingSetRestricted: false,
      cgroupDelegated: false,
      summary: "尚未执行能力探测；点击「检测运行时能力」以执行无副作用的宿主机与 Worker 桥接检查。",
    },
    warnings: [],
    failureReasons: [],
  };
}

export const REQUIRED_SANDBOX_SCENARIO_IDS = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;
const REQUIRED_SCENARIO_IDS = REQUIRED_SANDBOX_SCENARIO_IDS;

export function detectVerificationReportDrift(
  report: SandboxVerificationReport,
  current: SandboxVerificationCurrentIdentity,
): string[] {
  const reasons: string[] = [];
  if (!current.runtimeInstalled) {
    reasons.push("Sandbox Runtime 当前未部署或已卸载。");
  }
  if (current.baseImagePresent === false) {
    reasons.push("官方沙盒基础镜像当前不存在或尚未构建。");
  }
  if (current.baseImage && report.baseImage !== current.baseImage) {
    reasons.push(`基础镜像标识已变更（报告：${report.baseImage}，当前：${current.baseImage}）。`);
  }

  const reportImageId = report.environmentIdentity?.baseImageId ?? report.baseImageId ?? report.capabilities?.baseImageId ?? null;
  if (current.baseImageId && reportImageId && current.baseImageId !== reportImageId) {
    reasons.push("基础镜像已重新构建或镜像摘要发生变化。");
  }

  const reportPodmanVer = report.environmentIdentity?.podmanVersion ?? report.podmanVersion ?? null;
  if (current.podmanVersion && reportPodmanVer && current.podmanVersion !== reportPodmanVer) {
    reasons.push(`Podman 版本已变更（报告：${reportPodmanVer}，当前：${current.podmanVersion}）。`);
  }

  const envId = report.environmentIdentity;
  if (!envId && current.bootId && report.bootId && current.bootId !== report.bootId) {
    reasons.push("历史报告缺少环境身份绑定且宿主机已重启（boot_id 已变更）。");
  }
  if (envId) {
    if (current.installationId && envId.installationId && current.installationId !== envId.installationId) {
      reasons.push("Runtime 安装实例标识已变更（如经历重新安装或数据重置）。");
    }
    if (
      typeof current.runtimeUid === "number" &&
      typeof envId.runtimeUid === "number" &&
      current.runtimeUid !== envId.runtimeUid
    ) {
      reasons.push(`Runtime 账户 UID 已变更（报告：${envId.runtimeUid}，当前：${current.runtimeUid}）。`);
    }
    if (current.subuidRange && envId.subuidRange && current.subuidRange !== envId.subuidRange) {
      reasons.push(`Runtime subordinate UID 范围已变更（报告：${envId.subuidRange}，当前：${current.subuidRange}）。`);
    }
    if (current.subgidRange && envId.subgidRange && current.subgidRange !== envId.subgidRange) {
      reasons.push(`Runtime subordinate GID 范围已变更（报告：${envId.subgidRange}，当前：${current.subgidRange}）。`);
    }
    if (
      current.storageMode &&
      current.storageMode !== "unknown" &&
      envId.storageMode &&
      envId.storageMode !== "unknown" &&
      current.storageMode !== envId.storageMode
    ) {
      reasons.push(`Runtime 存储配置模式已变更（报告：${envId.storageMode}，当前：${current.storageMode}）。`);
    }
    if (
      typeof current.graphRootDev === "number" &&
      typeof envId.graphRootDev === "number" &&
      current.graphRootDev !== envId.graphRootDev
    ) {
      reasons.push("Runtime 数据目录所在挂载设备（st_dev）已发生变化。");
    }
  }

  if (
    typeof current.dedicatedVolumeMounted === "boolean" &&
    typeof report.capabilities?.diskProtection?.dedicatedVolumeMounted === "boolean" &&
    current.dedicatedVolumeMounted !== report.capabilities.diskProtection.dedicatedVolumeMounted
  ) {
    reasons.push("独立磁盘挂载保护状态已发生变化。");
  }

  const reportDriver = envId?.storageDriver ?? report.capabilities?.storageDriver ?? null;
  if (current.storageDriver && reportDriver && current.storageDriver !== reportDriver) {
    reasons.push(`Podman 存储驱动已变更（报告：${reportDriver}，当前：${current.storageDriver}）。`);
  }

  const reportCg = envId?.cgroupVersion ?? report.capabilities?.cgroupVersion ?? null;
  if (current.cgroupVersion && reportCg && current.cgroupVersion !== reportCg) {
    reasons.push(`cgroup 层级版本已变更（报告：${reportCg}，当前：${current.cgroupVersion}）。`);
  }

  return reasons;
}

export function evaluateSandboxVerificationState(params: {
  report: SandboxVerificationReport | null;
  reportFilePresent: boolean;
  provenanceTrusted: boolean;
  provenanceError: string | null;
  selfCheckRunning: boolean;
  current: SandboxVerificationCurrentIdentity;
  requireCompleteScenarios?: boolean;
}): SandboxVerificationEvaluation {
  const {
    report,
    reportFilePresent,
    provenanceTrusted,
    provenanceError,
    selfCheckRunning,
    current,
    requireCompleteScenarios = true,
  } = params;

  if (selfCheckRunning) {
    return {
      status: "running",
      statusLabel: "执行中",
      staleReasons: [],
      provenanceTrusted,
      provenanceError,
      report: provenanceTrusted ? report : null,
    };
  }

  if (!reportFilePresent) {
    return {
      status: "unexecuted",
      statusLabel: "未执行",
      staleReasons: [],
      provenanceTrusted: true,
      provenanceError: null,
      report: null,
    };
  }

  if (!provenanceTrusted || !report) {
    const errText = provenanceError ?? "自检报告文件权限、所有权或结构不满足受信任来源要求。";
    return {
      status: "stale",
      statusLabel: "已失效",
      staleReasons: [errText],
      provenanceTrusted: false,
      provenanceError: errText,
      report: null,
    };
  }

  const scenarioById = new Map<string, SandboxVerificationScenarioResult>();
  for (const sc of report.scenarios) {
    if (
      sc &&
      typeof sc.id === "string" &&
      typeof sc.name === "string" &&
      typeof sc.passed === "boolean" &&
      typeof sc.durationMs === "number" &&
      sc.durationMs >= 0 &&
      typeof sc.summary === "string"
    ) {
      scenarioById.set(sc.id, sc);
    }
  }

  if (requireCompleteScenarios) {
    const missingIds = REQUIRED_SCENARIO_IDS.filter((id) => !scenarioById.has(id));
    if (missingIds.length > 0 || report.scenarios.length !== REQUIRED_SCENARIO_IDS.length) {
      return {
        status: "stale",
        statusLabel: "已失效",
        staleReasons: [`自检报告未完整包含 A–H 全部 8 项实机验证场景（缺失：${missingIds.join(", ") || "数量异常"}）。`],
        provenanceTrusted: true,
        provenanceError: null,
        report,
      };
    }
  }

  const drift = detectVerificationReportDrift(report, current);
  if (drift.length > 0) {
    return {
      status: "stale",
      statusLabel: "已失效",
      staleReasons: drift,
      provenanceTrusted: true,
      provenanceError: null,
      report,
    };
  }

  const allScenariosPassed =
    (!requireCompleteScenarios || scenarioById.size === REQUIRED_SCENARIO_IDS.length) &&
    report.scenarios.every((s) => s.passed === true);

  if (report.overallPassed === true && allScenariosPassed) {
    return {
      status: "passed",
      statusLabel: "通过",
      staleReasons: [],
      provenanceTrusted: true,
      provenanceError: null,
      report,
    };
  }

  return {
    status: "failed",
    statusLabel: "失败",
    staleReasons: [],
    provenanceTrusted: true,
    provenanceError: null,
    report,
  };
}
