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
  /** Optional explicit verified mounts (used by isolated Linux self-check without touching real Storage). */
  explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
  /** Optional resource limit overrides (bounded by host policy). */
  resources?: Partial<SandboxResourceLimits>;
  /** Network mode; fixed to "none" in S1. */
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

export interface SandboxRuntimeInstance {
  id: string;
  containerName: string;
  containerId: string | null;
  installationId: string;
  contractVersion: string;
  displayName: string | null;
  starcoreId: string | null;
  image: string;
  state: SandboxState;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  networkMode: "none" | "unknown";
  resources: SandboxResourceLimits;
  mountStatus: SandboxMountStatus;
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
}

export interface RuntimeDiagnosticItem {
  code: string;
  message: string;
}

export interface RuntimeCapabilities {
  status: RuntimeAvailabilityStatus;
  checkedAt: string | null;
  probeMode: RuntimeProbeMode;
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
  baseImageName: string;
  baseImagePresent: boolean | null;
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

export interface SandboxVerificationReport {
  format: 1;
  verifiedAt: string;
  bootId: string | null;
  platform: string;
  arch: string;
  podmanVersion: string | null;
  baseImage: string;
  baseImageSizeBytes: number | null;
  overallPassed: boolean;
  capabilities: RuntimeCapabilities;
  scenarios: SandboxVerificationScenarioResult[];
}

export interface SandboxRuntime {
  /** Return last cached capabilities (status = "unknown" before first probe). */
  getCachedCapabilities(): RuntimeCapabilities;

  /** Probe actual host, userns, cgroup v2, freezer, storage driver, and Podman state. */
  probe(options?: RuntimeProbeOptions): Promise<RuntimeCapabilities>;

  create(request: SandboxCreateRequest): Promise<SandboxRuntimeInstance>;

  start(id: string, options?: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean }): Promise<void>;

  freeze(id: string, options?: { signal?: AbortSignal }): Promise<void>;

  resume(id: string, options?: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean }): Promise<void>;

  stop(id: string, options?: { signal?: AbortSignal; timeoutSeconds?: number }): Promise<void>;

  inspect(id: string, options?: { signal?: AbortSignal; includeDiskUsage?: boolean }): Promise<SandboxRuntimeState>;

  execute(id: string, request: SandboxExecuteRequest): Promise<SandboxExecuteResult>;

  /** Safely recreate container mounts after Storage grant changes while preserving /home/agent and /output volumes. */
  reconfigureMounts(
    id: string,
    options?: {
      explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<SandboxRuntimeInstance>;

  list(options?: { signal?: AbortSignal }): Promise<SandboxRuntimeInstance[]>;

  destroy(id: string, options?: { signal?: AbortSignal }): Promise<void>;
}

const SANDBOX_ID_RE = /^sbx-[a-z0-9](?:[a-z0-9-]{4,44}[a-z0-9])$/;
const POSIX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FORBIDDEN_SANDBOX_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "__STARDUST_EXEC_ID",
]);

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

export function createInitialUnknownCapabilities(baseImageName = DEFAULT_SANDBOX_BASE_IMAGE): RuntimeCapabilities {
  return {
    status: "unknown",
    checkedAt: null,
    probeMode: "unprobed",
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
    baseImageName,
    baseImagePresent: null,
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
      summary: "尚未执行能力探测；点击「检测运行时能力」以执行无副作用的宿主机环境检查。",
    },
    warnings: [],
    failureReasons: [],
  };
}
