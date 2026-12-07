import { closeModal, inlineNotice, modalNotice, openModal } from "./modal-ui.js";
import { formatBinaryBytes } from "./storage-ui.js";
import {
  copyPlainText,
  createAttrTag,
  createKvGrid,
  createStatusTag,
  createThinBar,
  type KvItem,
  type StatusTagTone,
} from "./ui-primitives.js";

export type SandboxStorageMode = "existing_mount" | "loopback_image" | "system_disk";
export type PreflightItemStatus =
  | "satisfied"
  | "unsatisfied"
  | "unverified"
  | "admin_required"
  | "unsupported";

export type SandboxManagementOperation =
  | "sandbox-preflight"
  | "sandbox-install"
  | "sandbox-build-image"
  | "sandbox-self-check"
  | "sandbox-repair"
  | "sandbox-uninstall";

export interface SandboxStageSpec {
  id: string;
  label: string;
}

export const SANDBOX_STAGE_LABELS: Readonly<Record<string, string>> = {
  PREFLIGHT: "环境预检",
  CONFIG: "确认部署配置",
  PACKAGES: "安装系统依赖",
  ACCOUNT: "配置运行账户",
  SUBID: "配置从属 UID/GID",
  STORAGE: "初始化运行时存储",
  WORKER: "配置 Worker 服务",
  START: "启动运行时",
  BUILD_IMAGE: "构建基础镜像",
  SELF_CHECK: "执行实机自检",
  STOP_CONTAINERS: "停止活跃沙盒容器",
  UNINSTALL: "卸载服务与清理配置",
};

export const SANDBOX_INSTALL_STAGES: readonly SandboxStageSpec[] = [
  { id: "PREFLIGHT", label: "环境预检" },
  { id: "CONFIG", label: "确认部署配置" },
  { id: "PACKAGES", label: "安装系统依赖" },
  { id: "ACCOUNT", label: "配置运行账户" },
  { id: "SUBID", label: "配置从属 UID/GID" },
  { id: "STORAGE", label: "初始化运行时存储" },
  { id: "WORKER", label: "配置 Worker 服务" },
  { id: "START", label: "启动运行时" },
  { id: "BUILD_IMAGE", label: "构建基础镜像" },
  { id: "SELF_CHECK", label: "执行实机自检" },
];

export function stagesForSandboxOperation(operation: string): readonly SandboxStageSpec[] {
  switch (operation) {
    case "sandbox-install":
      return SANDBOX_INSTALL_STAGES;
    case "sandbox-build-image":
      return [
        { id: "PREFLIGHT", label: "运行环境检查" },
        { id: "BUILD_IMAGE", label: "构建基础镜像" },
      ];
    case "sandbox-self-check":
      return [
        { id: "PREFLIGHT", label: "运行环境检查" },
        { id: "SELF_CHECK", label: "执行 A–H 实机自检" },
      ];
    case "sandbox-repair":
      return [
        { id: "PREFLIGHT", label: "环境检查与容器收敛" },
        { id: "ACCOUNT", label: "校验运行账户与通信组" },
        { id: "SUBID", label: "校验从属 UID/GID 映射" },
        { id: "STORAGE", label: "恢复存储目录权限" },
        { id: "WORKER", label: "修复 Worker 服务与凭据" },
        { id: "START", label: "重启并检测运行时连接" },
      ];
    case "sandbox-uninstall":
      return [
        { id: "PREFLIGHT", label: "环境检查" },
        { id: "STOP_CONTAINERS", label: "停止并确认零活跃容器" },
        { id: "UNINSTALL", label: "卸载服务并保留持久化数据" },
      ];
    default:
      return [{ id: "PREFLIGHT", label: "环境预检" }];
  }
}

export type StageVisualState = "completed" | "current" | "failed" | "pending";

export interface ComputedStageItem {
  id: string;
  label: string;
  state: StageVisualState;
}

export function computeStageChecklist(params: {
  operation: string;
  phase: string | null | undefined;
  completedPhases?: readonly string[] | null;
  failedPhase?: string | null;
  result: string;
}): ComputedStageItem[] {
  const specs = stagesForSandboxOperation(params.operation);
  const completedSet = new Set(params.completedPhases ?? []);
  const currentIdx = specs.findIndex((s) => s.id === params.phase);
  const failedId = params.failedPhase || (params.result === "failed" ? params.phase : null);
  const failedIdx = failedId ? specs.findIndex((s) => s.id === failedId) : -1;

  return specs.map((spec, idx) => {
    if (params.result === "success") {
      return { id: spec.id, label: spec.label, state: "completed" };
    }
    if (params.result === "failed") {
      if (spec.id === failedId) {
        return { id: spec.id, label: spec.label, state: "failed" };
      }
      if (completedSet.has(spec.id) || (failedIdx > 0 && idx < failedIdx)) {
        return { id: spec.id, label: spec.label, state: "completed" };
      }
      return { id: spec.id, label: spec.label, state: "pending" };
    }
    if (spec.id === params.phase) {
      return { id: spec.id, label: spec.label, state: "current" };
    }
    if (completedSet.has(spec.id) || (currentIdx > 0 && idx < currentIdx)) {
      return { id: spec.id, label: spec.label, state: "completed" };
    }
    return { id: spec.id, label: spec.label, state: "pending" };
  });
}

export interface StorageModeOptionView {
  mode: SandboxStorageMode;
  label: string;
  available: boolean;
  recommended: boolean;
  technicalVerificationOnly: boolean;
  disabledReason: string | null;
  description: string;
  warning: string | null;
  defaultSizeGb?: number;
  minSizeGb?: number;
  maxSizeGb?: number;
}

export function validateInstallFormInput(params: {
  storageMode: SandboxStorageMode | null;
  loopbackSizeGbRaw: string;
  loopbackConfirmed: boolean;
  storageOptions: readonly StorageModeOptionView[];
}): {
  valid: boolean;
  error: string | null;
  payload:
    | {
        operation: "sandbox-install";
        storageMode: "existing_mount" | "system_disk";
        socketActivation: boolean;
      }
    | {
        operation: "sandbox-install";
        storageMode: "loopback_image";
        loopbackSizeGb: number;
        socketActivation: boolean;
      }
    | null;
  buildPayload: (socketActivation: boolean) => Record<string, unknown> | null;
} {
  if (!params.storageMode) {
    return { valid: false, error: "请选择一种可用的运行时存储方案。", payload: null, buildPayload: () => null };
  }
  const opt = params.storageOptions.find((o) => o.mode === params.storageMode);
  if (!opt || !opt.available) {
    return {
      valid: false,
      error: opt?.disabledReason ?? "所选存储方案在当前环境不可用。",
      payload: null,
      buildPayload: () => null,
    };
  }
  if (params.storageMode === "loopback_image") {
    const trimmed = params.loopbackSizeGbRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { valid: false, error: "独立磁盘镜像容量必须为正整数（GiB）。", payload: null, buildPayload: () => null };
    }
    const sizeGb = Number(trimmed);
    const minGb = opt.minSizeGb ?? 2;
    const maxGb = opt.maxSizeGb ?? 512;
    if (!Number.isSafeInteger(sizeGb) || sizeGb < minGb || sizeGb > maxGb) {
      return {
        valid: false,
        error: `独立磁盘镜像容量须在 ${minGb} 至 ${maxGb} GiB 之间（需保留至少 2 GiB 系统安全余量）。`,
        payload: null,
        buildPayload: () => null,
      };
    }
    if (!params.loopbackConfirmed) {
      return {
        valid: false,
        error: `创建独立磁盘镜像需先确认预分配 ${sizeGb} GiB 物理空间。`,
        payload: null,
        buildPayload: () => null,
      };
    }
    const mk = (socketActivation: boolean) => ({
      operation: "sandbox-install" as const,
      storageMode: "loopback_image" as const,
      loopbackSizeGb: sizeGb,
      socketActivation,
    });
    return { valid: true, error: null, payload: mk(true), buildPayload: mk };
  }
  const fixedMode = params.storageMode;
  const mk = (socketActivation: boolean) => ({
    operation: "sandbox-install" as const,
    storageMode: fixedMode,
    socketActivation,
  });
  return { valid: true, error: null, payload: mk(true), buildPayload: mk };
}

const REASON_MESSAGES: Readonly<Record<string, string>> = {
  LXC_SUBID_UNMAPPED: "非特权容器命名空间缺少有效的 65536 从属 UID/GID 映射范围。",
  SUBID_RANGE_CONFLICT: "命名空间内从属 UID/GID 范围与已有系统账户冲突。",
  MOUNTPOINT_REQUIRED: "固定路径 /var/lib/stardust-sandbox 不是有效的独立挂载点，已拒绝回退至系统根磁盘。",
  LOOPBACK_UNSUPPORTED: "当前虚拟化环境不支持安全挂载 ext4 回环块设备。",
  EXISTING_MOUNT_CONFLICT: "/var/lib/stardust-sandbox 已存在独立挂载点，拒绝覆盖或重新格式化。",
  DISK_SPACE_INSUFFICIENT: "所在分区剩余物理空间不足（需保留至少 2 GiB 系统安全余量）。",
  SPARSE_LOOPBACK_DETECTED: "检测到稀疏回环文件或底层未实际预分配物理块，已拒绝启用。",
  APT_INSTALL_FAILED: "通过 apt-get 安装系统依赖包失败，请展开日志查看输出。",
  APT_UNAVAILABLE: "宿主机未找到 apt-get，需管理员手动安装依赖。",
  BASE_IMAGE_BUILD_FAILED: "构建沙盒基础镜像失败。",
  SELF_CHECK_FAILED: "Linux A–H 实机自检未全部通过，请展开报告或日志排查。",
  SANDBOX_CONTAINERS_ACTIVE: "存在未能安全停止的活跃或冻结沙盒容器，已中止操作以保护数据。",
  WORKER_START_FAILED: "启动沙盒 Worker 服务失败。",
  WORKER_SOCKET_MISSING: "沙盒 Worker 通信套接字未能在预期时间内就绪。",
  CORE_RESTART_FAILED: "平滑重启 Core 服务以加载沙盒连接配置时失败。",
  UNSAFE_SANDBOX_SCRIPT: "发布目录中的部署脚本所有权、写权限或符号链接安全检查未通过。",
  SANDBOX_MANAGER_UNSUPPORTED: "当前运行中的特权生命周期管理服务不支持沙盒管理协议，请先更新软件或刷新管理器。",
  MANAGEMENT_DISABLED: "软件管理未启用，无法提交部署任务。",
  MANAGEMENT_BUSY: "已有软件管理或沙盒维护任务正在运行，请等待当前任务结束。",
  INTERRUPTED: "管理任务因系统或管理服务重启而中断，可检查状态后重试。",
  SANDBOX_JOB_TIMEOUT: "部署任务超过 1 小时安全时限被中止。",
};

export function mapSandboxReasonText(reason: string | null | undefined, detail?: string | null): string {
  const base = (reason && REASON_MESSAGES[reason]) || (reason ? `任务未完成（${reason}）。` : "任务执行未通过。");
  return detail && !base.includes(detail) ? `${base} ${detail}` : base;
}

export function operationTitle(operation: string | null | undefined): string {
  switch (operation) {
    case "sandbox-install":
      return "安装沙盒";
    case "sandbox-build-image":
      return "构建基础镜像";
    case "sandbox-self-check":
      return "执行实机自检";
    case "sandbox-repair":
      return "修复 Runtime";
    case "sandbox-uninstall":
      return "卸载 Runtime";
    case "sandbox-preflight":
      return "环境检测";
    default:
      return "沙盒管理任务";
  }
}

export interface PreflightCheckItemView {
  id: string;
  label: string;
  status: PreflightItemStatus;
  statusLabel: string;
  value: string;
  detail: string | null;
  remediation: string | null;
  blockingForInstall: boolean;
}

export interface PreflightSummaryEvaluation {
  kind: "ready" | "pending_deps" | "admin_notice" | "blocked";
  tone: "ok" | "warn" | "err";
  headline: string;
  subline: string;
  adminIssue: string | null;
}

export function summarizePreflightEnvironment(params: {
  platformSupported: boolean;
  installAllowed: boolean;
  blockingReasons: readonly { code: string; message: string }[];
  checks: readonly PreflightCheckItemView[];
  dependencies?: {
    aptGetAvailable: boolean;
    items: readonly { name: string; packageName: string; present: boolean }[];
  };
  management: {
    enabled: boolean;
    sandboxProtocolSupported: boolean;
    reason: string | null;
  };
}): PreflightSummaryEvaluation {
  const { platformSupported, installAllowed, blockingReasons, checks, dependencies, management } = params;

  if (!platformSupported) {
    const osChk = checks.find((c) => c.id === "os_kernel");
    const msg = osChk?.detail ?? blockingReasons[0]?.message ?? "仅支持 Linux x86_64 部署环境。";
    return {
      kind: "blocked",
      tone: "err",
      headline: "存在阻止安装的问题",
      subline: msg,
      adminIssue: msg,
    };
  }

  if (!management.enabled) {
    const msg = "软件管理未启用，当前仅可查看环境检测结果。";
    return {
      kind: "blocked",
      tone: "warn",
      headline: "存在阻止安装的问题",
      subline: msg,
      adminIssue: msg,
    };
  }

  if (!management.sandboxProtocolSupported) {
    const msg = management.reason ?? "特权管理服务版本过旧，请先通过「软件更新」完成升级。";
    return {
      kind: "blocked",
      tone: "warn",
      headline: "存在阻止安装的问题",
      subline: msg,
      adminIssue: msg,
    };
  }

  if (!installAllowed || blockingReasons.length > 0) {
    const msg = blockingReasons[0]?.message ?? "环境存在未满足的前置条件，请展开详情查看处理建议。";
    return {
      kind: "blocked",
      tone: "err",
      headline: "存在阻止安装的问题",
      subline: msg,
      adminIssue: msg,
    };
  }

  // Non-blocking items that genuinely require admin awareness (excluding auto-installable dependencies & pre-install state)
  const adminCheck = checks.find(
    (c) =>
      c.status === "admin_required" &&
      !c.blockingForInstall &&
      c.id !== "host_dependencies" &&
      c.id !== "runtime_account_service",
  );
  if (adminCheck) {
    const msg = `${adminCheck.label}：${adminCheck.detail ?? adminCheck.value}`;
    return {
      kind: "admin_notice",
      tone: "warn",
      headline: "基本环境满足部署要求",
      subline: msg,
      adminIssue: msg,
    };
  }

  const missingDepNames = dependencies
    ? dependencies.items.filter((d) => !d.present).map((d) => d.name)
    : [];
  const depCheck = checks.find((c) => c.id === "host_dependencies");
  const hasAutoInstallableDeps =
    (missingDepNames.length > 0 && dependencies?.aptGetAvailable !== false) ||
    (depCheck?.status === "unsatisfied" && !depCheck.blockingForInstall);

  if (hasAutoInstallableDeps) {
    return {
      kind: "pending_deps",
      tone: "ok",
      headline: "基本环境满足部署要求",
      subline: "存在待安装的系统依赖（将在安装时自动补齐），部分运行能力将在安装后验证",
      adminIssue: null,
    };
  }

  return {
    kind: "ready",
    tone: "ok",
    headline: "基本环境满足部署要求",
    subline: "部分运行能力将在安装后验证",
    adminIssue: null,
  };
}

export function selectRecommendedStorageMode(
  options: readonly StorageModeOptionView[],
): SandboxStorageMode | null {
  const existingMount = options.find((o) => o.mode === "existing_mount" && o.available);
  if (existingMount) return "existing_mount";
  const recommended = options.find((o) => o.available && o.recommended);
  if (recommended) return recommended.mode;
  const fallback = options.find((o) => o.available);
  return fallback?.mode ?? null;
}

interface VerificationScenarioView {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  summary: string;
  error?: string;
}

interface SandboxOverviewData {
  stage: string;
  agentExposureEnabled: false;
  installed: boolean;
  preflight: {
    checkedAt: string;
    runtimeRoot: string;
    staticCheckOnlyNote: string;
    platformSupported: boolean;
    installAllowed: boolean;
    blockingReasons: { code: string; message: string }[];
    hostSummary: {
      osName: string;
      kernelRelease: string;
      arch: string;
      systemdAvailable: boolean;
      virtualization: string;
      virtualizationLabel: string;
      cpuCores: number;
      memoryTotalBytes: number | null;
      memoryAvailableBytes: number | null;
      swapTotalBytes: number | null;
      cgroupV2: boolean;
      cgroupControllers: string[];
      fuseDeviceAvailable: boolean;
      loopDeviceSupported: boolean;
      loopDeviceUnsupportedReason: string | null;
    };
    mountTopology: {
      runtimeRoot: string;
      isDedicatedMountpoint: boolean;
      fsType: string | null;
      mountSource: string | null;
      backingKind: string;
      physicalProtectionVerified: boolean;
      thinOrSharedPoolCaveat: boolean;
      physicalProtectionNote: string;
      totalBytes: number | null;
      freeBytes: number | null;
      availableBytes: number | null;
      hostRootTotalBytes?: number | null;
      hostRootFreeBytes?: number | null;
      hostRootAvailableBytes?: number | null;
    };
    deployment: {
      installed: boolean;
      workerConfigured: boolean;
      workerSocketPresent: boolean;
      socketActivationEnabled: boolean | null;
      configuredStorageMode: SandboxStorageMode | null;
      configuredLoopbackSizeGb: number | null;
      runtimeUsername: string | null;
      runtimeUid: number | null;
    };
    dependencies?: {
      aptGetAvailable: boolean;
      items: {
        name: string;
        packageName: string;
        present: boolean;
        binaryPath: string | null;
      }[];
    };
    storageModes: StorageModeOptionView[];
    checks: PreflightCheckItemView[];
  };
  runtime: {
    capabilities: {
      status: "available" | "degraded" | "unavailable" | "unknown";
      probeMode: string;
      executionMode: string;
      podmanInstalled: boolean;
      podmanVersion: string | null;
      ociRuntime: string | null;
      storageDriver: string | null;
      baseImageName: string;
      baseImagePresent: boolean | null;
      baseImageId?: string | null;
      baseImageSizeBytes?: number | null;
      diskProtection: {
        dedicatedVolumeMounted: boolean;
        volumeBackingType?: string;
        volumeProtectionVerified?: boolean;
        runtimeTotalLimitBytes: number | null;
        directoryUsageBytes: number | null;
        filesystemFreeBytes: number | null;
        filesystemAvailableBytes: number | null;
        effectiveProtectionLevel: string;
        detail: string;
      };
      workerBridge: {
        configured: boolean;
        connected: boolean;
        socketPath: string | null;
        workerPid: number | null;
        versionMatched: boolean | null;
        socketActivation: boolean | null;
      };
      warnings: { code: string; message: string }[];
      failureReasons: { code: string; message: string }[];
    };
    discoveredInstances: {
      id: string;
      displayName: string | null;
      starcoreId: string | null;
      state: string;
      adminInterventionRequired: boolean;
      adminInterventionReason: string | null;
    }[];
  };
  verification: {
    status: "unexecuted" | "running" | "passed" | "failed" | "stale";
    statusLabel: string;
    staleReasons: string[];
    provenanceTrusted: boolean;
    provenanceError: string | null;
    report: {
      verifiedAt: string;
      podmanVersion: string | null;
      baseImage: string;
      baseImageSizeBytes: number | null;
      overallPassed: boolean;
      scenarios: VerificationScenarioView[];
    } | null;
  };
  management: {
    enabled: boolean;
    sandboxProtocolSupported: boolean;
    sandboxProtocol: number | null;
    reason: string | null;
    pending: boolean;
    busy: boolean;
    blockingOperation: string | null;
    activeJob: {
      id: string;
      operation: string;
      phase: string;
      result: string;
      reason: string | null;
      detail?: string | null;
      startedAt?: string | null;
      finishedAt?: string | null;
      completedPhases?: string[];
      failedPhase?: string | null;
    } | null;
    lastSandboxJob: {
      id: string;
      operation: string;
      phase: string;
      result: string;
      reason: string | null;
      detail?: string | null;
      startedAt?: string | null;
      finishedAt?: string | null;
      completedPhases?: string[];
      failedPhase?: string | null;
    } | null;
  };
}

interface SandboxJobLogData {
  jobId: string | null;
  operation: string | null;
  content: string;
  truncated: boolean;
  bytes: number;
  updatedAt: string | null;
}

class SandboxApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "SandboxApiError";
    this.code = code;
    this.status = status;
  }
}

function toneForPreflightStatus(status: PreflightItemStatus): StatusTagTone {
  switch (status) {
    case "satisfied":
      return "ok";
    case "unsatisfied":
      return "warn";
    case "unverified":
      return "neutral";
    case "admin_required":
      return "warn";
    case "unsupported":
      return "err";
  }
}

function toneForVerificationStatus(
  status: SandboxOverviewData["verification"]["status"],
): StatusTagTone {
  switch (status) {
    case "passed":
      return "ok";
    case "running":
      return "active";
    case "failed":
      return "err";
    case "stale":
      return "warn";
    case "unexecuted":
      return "neutral";
  }
}

function formatCapacityCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes === 0) return "0 B";
  const tib = 1024 ** 4;
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (bytes >= tib) return `${(bytes / tib).toFixed(2)} TiB`;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MiB`;
  if (bytes >= kib) return `${(bytes / kib).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function storageModeCleanTitle(mode: SandboxStorageMode): string {
  switch (mode) {
    case "existing_mount":
      return "使用现有独立挂载点";
    case "loopback_image":
      return "创建独立磁盘镜像";
    case "system_disk":
      return "使用系统磁盘（仅技术验证）";
  }
}

function storageModeShortLabel(mode: SandboxStorageMode | null | undefined): string {
  switch (mode) {
    case "existing_mount":
      return "独立挂载点";
    case "loopback_image":
      return "预分配独立磁盘镜像";
    case "system_disk":
      return "系统磁盘（仅技术验证）";
    default:
      return "未记录";
  }
}

function conciseStorageDisabledReason(opt: StorageModeOptionView): string {
  if (!opt.disabledReason) return "当前环境不支持该存储方案。";
  if (opt.mode === "existing_mount") {
    if (opt.disabledReason.includes("稀疏")) return "当前挂载点为稀疏回环文件，无法隔离宿主磁盘空间。";
    return "未在 /var/lib/stardust-sandbox 检测到独立挂载点。";
  }
  if (opt.mode === "loopback_image") {
    if (opt.disabledReason.includes("非特权") || opt.disabledReason.includes("用户命名空间")) {
      return "当前非特权容器环境不支持挂载 ext4 回环块设备。";
    }
    if (opt.disabledReason.includes("已存在独立挂载点")) {
      return "该路径已存在独立挂载点，无需创建镜像卷。";
    }
    if (opt.disabledReason.includes("剩余可用空间")) {
      return opt.disabledReason;
    }
  }
  if (opt.mode === "system_disk" && opt.disabledReason.includes("已是独立挂载点")) {
    return "已存在独立挂载点，请直接使用独立挂载点方案。";
  }
  return opt.disabledReason;
}

function formatVirtualizationCompact(
  hs: SandboxOverviewData["preflight"]["hostSummary"],
  platformSupported: boolean,
): string {
  if (!platformSupported) return hs.osName || "非 Linux";
  switch (hs.virtualization) {
    case "lxc":
      return "LXC";
    case "kvm":
      return "KVM";
    case "bare_metal":
      return "物理机";
    case "container":
      return "容器";
    case "vm_other":
      return "虚拟机";
    default:
      return hs.virtualizationLabel || "Linux";
  }
}

function createStatusIcon(tone: "ok" | "warn" | "err"): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "sandbox-status-icon";
  wrap.dataset.tone = tone;
  wrap.setAttribute("aria-hidden", "true");
  wrap.textContent = tone === "ok" ? "✓" : "!";
  return wrap;
}

function createDiskGlyph(): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "sandbox-disk-glyph";
  wrap.setAttribute("aria-hidden", "true");
  wrap.textContent = "▤";
  return wrap;
}

export function initializeSandboxUI(): { refresh: () => Promise<void> } | undefined {
  const pageSection = document.querySelector<HTMLElement>('[data-page="/model/sandbox"]');
  if (!pageSection) return undefined;

  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

  const feedbackEl = el("sandbox-feedback");
  const pageNotice = inlineNotice(feedbackEl);
  const bannerEl = el("sandbox-service-banner");
  const bannerTitle = el("sandbox-banner-title");
  const bannerDesc = el("sandbox-banner-desc");
  const statusStripEl = el("sandbox-status-strip");
  const bodyRootEl = el("sandbox-stage-root");
  const headerRefreshBtn = document.getElementById("sandbox-refresh") as HTMLButtonElement | null;

  const confirmDialog = el<HTMLDialogElement>("sandbox-confirm-dialog");
  const confirmTitle = el("sandbox-confirm-title");
  const confirmFeedback = el("sandbox-confirm-feedback");
  const confirmNotice = modalNotice(confirmDialog, confirmFeedback);
  const confirmBody = el("sandbox-confirm-body");

  let cachedControlToken: string | null = null;
  let tokenPromise: Promise<string> | null = null;

  let latestOverview: SandboxOverviewData | null = null;
  let latestJobLog: SandboxJobLogData | null = null;

  // Preserved UI & form states across background refreshes
  let selectedStorageMode: SandboxStorageMode | null = null;
  let userExplicitlyChoseStorageMode = false;
  let loopbackSizeGbInput = "8";
  let loopbackAllocConfirmed = false;
  let selectedSocketActivation = true;
  let envDetailsExpanded = false;
  let runningLogExpanded = false;
  let installedTechExpanded = false;
  let installedScenariosExpanded = false;

  // Pending task tracking across brief Core restart windows
  let pendingSubmittedJob: { id: string; operation: SandboxManagementOperation; submittedAt: number } | null = null;
  let reconnectingAfterRestart = false;
  let submittingTask = false;
  let activeRefreshPromise: Promise<void> | null = null;
  let queuedRefresh: { showToast: boolean } | null = null;
  let lastObservedCompletedJobId: string | null = null;

  function isPageVisible(): boolean {
    return !document.hidden && location.hash.slice(1) === "/model/sandbox";
  }

  async function fetchControlToken(force = false): Promise<string> {
    if (!force && cachedControlToken) return cachedControlToken;
    if (!force && tokenPromise) return tokenPromise;
    tokenPromise = fetch("/api/v1/control-session", {
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    })
      .then(async (res) => {
        if (!res.ok) throw new SandboxApiError("SANDBOX_ACCESS_DENIED", res.status, "无法获取管理端会话令牌。");
        const data = (await res.json()) as { token?: unknown };
        if (typeof data.token !== "string" || !data.token) {
          throw new SandboxApiError("SANDBOX_ACCESS_DENIED", 403, "会话令牌响应无效。");
        }
        cachedControlToken = data.token;
        return data.token;
      })
      .finally(() => {
        tokenPromise = null;
      });
    return tokenPromise;
  }

  async function sandboxApi<T>(
    url: string,
    init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
    retriedToken = false,
  ): Promise<T> {
    const method = init.method ?? "GET";
    const token = await fetchControlToken(retriedToken);
    const headers: Record<string, string> = {
      "X-Stardust-Control-Token": token,
    };
    if (method !== "GET" && typeof location !== "undefined" && location.origin) {
      headers.Origin = location.origin;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, {
      method,
      cache: "no-store",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 18_000),
    });

    if (res.status === 403 && !retriedToken) {
      const probeBody = (await res.clone().json().catch(() => null)) as { error?: string } | null;
      if (!probeBody || probeBody.error === "SANDBOX_ACCESS_DENIED" || probeBody.error === "UNAVAILABLE") {
        cachedControlToken = null;
        return sandboxApi<T>(url, init, true);
      }
    }

    const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code = typeof payload?.error === "string" ? payload.error : `HTTP_${res.status}`;
      const message =
        typeof payload?.message === "string"
          ? payload.message
          : mapSandboxReasonText(code);
      throw new SandboxApiError(code, res.status, message);
    }
    return payload as T;
  }

  function hasActiveSandboxTask(data: SandboxOverviewData | null): boolean {
    if (!data) return Boolean(pendingSubmittedJob);
    if (data.management.activeJob?.result === "running") return true;
    if (pendingSubmittedJob) {
      const active = data.management.activeJob;
      const last = data.management.lastSandboxJob;
      if (
        (active && active.id === pendingSubmittedJob.id && active.result !== "running") ||
        (last && last.id === pendingSubmittedJob.id && last.result !== "running") ||
        (!data.management.pending && active && active.id !== pendingSubmittedJob.id && active.result !== "running")
      ) {
        return false;
      }
      if (data.management.pending) return true;
      if (Date.now() - pendingSubmittedJob.submittedAt < 15_000) return true;
    }
    return false;
  }

  function renderTopStatusAndBanner(data: SandboxOverviewData): void {
    statusStripEl.replaceChildren();

    const taskActive = hasActiveSandboxTask(data);
    const isUninstalledView = !taskActive && !data.installed;

    // On the Uninstalled setup view, avoid top tag clutter and hide global refresh button
    // so the Environment card's own re-check button & primary "安装沙盒" button have clear hierarchy.
    statusStripEl.hidden = isUninstalledView;
    if (headerRefreshBtn) {
      headerRefreshBtn.hidden = isUninstalledView;
    }

    if (!isUninstalledView) {
      const caps = data.runtime.capabilities;
      let runtimeTag: HTMLElement;
      if (taskActive) {
        runtimeTag = createStatusTag("执行中", "active");
      } else if (caps.status === "available" && data.verification.status === "passed") {
        runtimeTag = createStatusTag("运行时已就绪", "ok");
      } else if (caps.status === "unavailable") {
        runtimeTag = createStatusTag("连接异常", "err");
      } else {
        runtimeTag = createStatusTag("受限 / 待自检", "warn");
      }
      const verifTag = createStatusTag(
        `实机自检：${data.verification.statusLabel}`,
        toneForVerificationStatus(data.verification.status),
      );
      const agentTag = createAttrTag("Agent 工具：未开放");
      statusStripEl.append(runtimeTag, verifTag, agentTag);
    }

    // Banner only for actionable cross-service events (Core restart, mutex lock, or previous task failure)
    const lastJob = data.management.lastSandboxJob;
    if (reconnectingAfterRestart) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "Core 服务正在平滑重启以加载配置";
      bannerDesc.textContent = "后台生命周期服务仍在继续执行当前任务，连接恢复后将自动同步进度。";
    } else if (data.management.busy && !data.management.activeJob && !pendingSubmittedJob) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "系统管理任务进行中";
      bannerDesc.textContent = `当前正在执行其他管理操作（${data.management.blockingOperation ?? "软件更新 / 备份恢复"}），沙盒操作暂时锁定。`;
    } else if (!taskActive && lastJob && lastJob.result === "failed") {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "err";
      const stageText = lastJob.failedPhase
        ? `「${SANDBOX_STAGE_LABELS[lastJob.failedPhase] ?? lastJob.failedPhase}」阶段`
        : "执行过程中";
      bannerTitle.textContent = `上次${operationTitle(lastJob.operation)}在${stageText}失败`;
      bannerDesc.textContent = mapSandboxReasonText(lastJob.reason, lastJob.detail);
    } else if (!isUninstalledView && !data.management.enabled) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "软件管理未启用（只读模式）";
      bannerDesc.textContent = "当前仅可查看沙盒运行时与自检状态，无法提交特权维护任务。";
    } else {
      bannerEl.hidden = true;
    }
  }

  function buildPreflightDetailsGrid(data: SandboxOverviewData): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "sandbox-env-details-body";

    const kvItems: KvItem[] = data.preflight.checks.map((chk) => {
      const needsHighlight =
        chk.blockingForInstall ||
        chk.status === "unsupported" ||
        (chk.status === "admin_required" && chk.id !== "runtime_account_service");

      if (!needsHighlight) {
        return {
          key: chk.label,
          value: chk.value,
          ...(chk.status === "unverified" || chk.status === "unsatisfied" ? { tone: "muted" as const } : {}),
        };
      }

      const cell = document.createElement("div");
      cell.className = "sandbox-preflight-abnormal";
      const topLine = document.createElement("div");
      topLine.className = "sandbox-preflight-val";
      topLine.append(createStatusTag(chk.statusLabel, toneForPreflightStatus(chk.status)));
      const valTxt = document.createElement("span");
      valTxt.textContent = chk.value;
      topLine.append(valTxt);
      cell.append(topLine);

      const noteText = [chk.detail, chk.remediation].filter(Boolean).join(" ");
      if (noteText) {
        const note = document.createElement("p");
        note.className = "sandbox-remediation-note";
        note.textContent = noteText;
        cell.append(note);
      }

      return {
        key: chk.label,
        value: cell,
        tone: chk.status === "unsupported" ? ("err" as const) : ("warn" as const),
      };
    });

    wrap.append(createKvGrid(kvItems, { columns: 2, extraClass: "is-compact sandbox-preflight-kv" }));

    const boundaryFoot = document.createElement("p");
    boundaryFoot.className = "context-note sandbox-details-footnote";
    boundaryFoot.textContent = data.preflight.staticCheckOnlyNote;
    wrap.append(boundaryFoot);

    return wrap;
  }

  function renderJobLogDisclosure(
    logData: SandboxJobLogData | null,
    titleText: string,
    expandedState: boolean,
    onToggle: (open: boolean) => void,
  ): HTMLElement {
    const disclosure = document.createElement("details");
    disclosure.className = "sandbox-disclosure";
    disclosure.dataset.sandboxLogDisclosure = "true";
    disclosure.open = expandedState;
    disclosure.addEventListener("toggle", () => {
      onToggle(disclosure.open);
    });

    const summary = document.createElement("summary");
    summary.textContent = titleText;

    const panel = document.createElement("div");
    panel.className = "sd-payload-panel sandbox-log-panel";

    const bar = document.createElement("div");
    bar.className = "sd-payload-bar";
    const metaWrap = document.createElement("div");
    metaWrap.className = "sd-payload-meta";
    const metaText = document.createElement("span");
    metaText.className = "context-note";
    metaText.textContent =
      logData && logData.bytes > 0
        ? `脱敏日志 · ${formatBinaryBytes(logData.bytes)} / 64.0 KiB${logData.updatedAt ? ` · ${formatDateTimeShort(logData.updatedAt)}` : ""}`
        : "等待日志输出…";
    metaWrap.append(metaText);
    if (logData?.truncated) {
      metaWrap.append(createStatusTag("已按 64 KiB 截断早期记录", "warn"));
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "setup-secondary sd-btn-compact";
    copyBtn.dataset.sandboxAction = "copy-log";
    copyBtn.textContent = "复制日志";
    copyBtn.disabled = !logData?.content;
    copyBtn.addEventListener("click", () => {
      if (logData?.content) copyPlainText(logData.content, copyBtn, "复制日志");
    });
    bar.append(metaWrap, copyBtn);

    const pre = document.createElement("pre");
    pre.className = "sd-payload-pre sandbox-log-pre";
    pre.dataset.sandboxLogOutput = "true";
    pre.textContent = logData?.content ? logData.content : "暂无日志输出。";

    panel.append(bar, pre);
    disclosure.append(summary, panel);
    return disclosure;
  }

  function openStorageConfigModal(data: SandboxOverviewData): void {
    confirmDialog.classList.remove("sd-dialog-sm");
    confirmDialog.classList.add("sd-dialog-preview");
    confirmTitle.textContent = "运行时存储";
    confirmBody.replaceChildren();
    confirmNotice.reset();

    const options = data.preflight.storageModes;
    const mt = data.preflight.mountTopology;

    let draftMode: SandboxStorageMode | null = selectedStorageMode;
    let draftLoopSize = loopbackSizeGbInput;
    let draftLoopConfirmed = loopbackAllocConfirmed;

    const container = document.createElement("div");
    container.className = "sandbox-modal-stack";

    const pathNote = document.createElement("p");
    pathNote.className = "context-note";
    pathNote.textContent = `存储目录固定为 ${data.preflight.runtimeRoot}，与 Core 数据及备份归档隔离。`;
    container.append(pathNote);

    const listEl = document.createElement("div");
    listEl.className = "sandbox-modal-options";

    const renderModalOptions = () => {
      listEl.replaceChildren();
      confirmNotice.reset();

      for (const opt of options) {
        const row = document.createElement("label");
        row.className = "sandbox-modal-option";
        row.dataset.sandboxStorageOption = opt.mode;
        if (!opt.available) row.classList.add("is-disabled");
        if (draftMode === opt.mode) row.classList.add("is-selected");

        const top = document.createElement("div");
        top.className = "sandbox-modal-option-head";

        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "sandbox-modal-storage-mode";
        radio.value = opt.mode;
        radio.disabled = !opt.available;
        radio.checked = draftMode === opt.mode;
        radio.addEventListener("change", () => {
          if (!opt.available) return;
          draftMode = opt.mode;
          if (opt.mode !== "loopback_image") {
            draftLoopConfirmed = false;
          }
          renderModalOptions();
        });

        const title = document.createElement("strong");
        title.textContent = storageModeCleanTitle(opt.mode);
        top.append(radio, title);

        if (!opt.available) {
          top.append(createStatusTag("不可用", "neutral"));
        } else if (opt.technicalVerificationOnly) {
          top.append(createStatusTag("仅技术验证", "warn"));
        } else if (opt.recommended) {
          top.append(createStatusTag("推荐", "ok"));
        }
        row.append(top);

        const sub = document.createElement("p");
        sub.className = "sandbox-modal-option-desc";
        if (!opt.available) {
          sub.dataset.tone = "muted";
          sub.textContent = conciseStorageDisabledReason(opt);
        } else if (opt.mode === "existing_mount") {
          sub.textContent = "直接使用已挂载至 /var/lib/stardust-sandbox 的独立磁盘或逻辑卷，空间上限与系统盘隔离。";
        } else if (opt.mode === "loopback_image") {
          sub.textContent = `创建固定容量的非稀疏 ext4 镜像卷并挂载（最多可分配 ${opt.maxSizeGb ?? 8} GiB，已预留 2 GiB 系统安全余量）。`;
        } else {
          sub.dataset.tone = "warn";
          sub.textContent = "与系统及 Core 共用同一磁盘分区，缺少独立磁盘耗尽隔离，仅用于技术验证。";
        }
        row.append(sub);

        if (opt.available && opt.mode === "existing_mount" && mt.thinOrSharedPoolCaveat) {
          const poolNote = document.createElement("p");
          poolNote.className = "sandbox-modal-option-caveat";
          poolNote.textContent = "共享存储池提示：若外层宿主机使用 LVM-thin 或 ZFS 共享存储池，仍需在外层监控存储池总余量。";
          row.append(poolNote);
        }

        if (opt.available && opt.mode === "loopback_image" && draftMode === "loopback_image") {
          const controls = document.createElement("div");
          controls.className = "sandbox-loopback-controls";

          const inputRow = document.createElement("div");
          inputRow.className = "sandbox-loopback-input-row";
          const lbl = document.createElement("label");
          lbl.textContent = "镜像容量（GiB）";
          const numInput = document.createElement("input");
          numInput.type = "number";
          numInput.className = "sandbox-input sandbox-num";
          numInput.min = String(opt.minSizeGb ?? 2);
          numInput.max = String(opt.maxSizeGb ?? 512);
          numInput.step = "1";
          numInput.value = draftLoopSize;
          numInput.dataset.sandboxLoopbackSize = "true";
          numInput.addEventListener("input", () => {
            draftLoopSize = numInput.value;
            draftLoopConfirmed = false;
            confirmChk.checked = false;
          });
          const rangeHint = document.createElement("span");
          rangeHint.className = "context-note";
          rangeHint.textContent = `可选范围 ${opt.minSizeGb ?? 2}–${opt.maxSizeGb ?? 512} GiB`;
          inputRow.append(lbl, numInput, rangeHint);

          const confirmRow = document.createElement("label");
          confirmRow.className = "model-check sandbox-loopback-confirm";
          const confirmChk = document.createElement("input");
          confirmChk.type = "checkbox";
          confirmChk.checked = draftLoopConfirmed;
          confirmChk.dataset.sandboxLoopbackConfirm = "true";
          confirmChk.addEventListener("change", () => {
            draftLoopConfirmed = confirmChk.checked;
          });
          const confirmTxt = document.createElement("span");
          confirmTxt.textContent = "确认立即在磁盘上物理预分配该容量的独立镜像卷。";
          confirmRow.append(confirmChk, confirmTxt);

          controls.append(inputRow, confirmRow);
          row.append(controls);
        }

        listEl.append(row);
      }
    };

    renderModalOptions();
    container.append(listEl);

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(confirmDialog));

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "setup-primary";
    saveBtn.dataset.sandboxSaveStorage = "true";
    saveBtn.textContent = "确定";
    saveBtn.addEventListener("click", () => {
      const check = validateInstallFormInput({
        storageMode: draftMode,
        loopbackSizeGbRaw: draftLoopSize,
        loopbackConfirmed: draftLoopConfirmed,
        storageOptions: options,
      });
      if (!check.valid) {
        confirmNotice.show(check.error ?? "请完善存储配置。", "error");
        return;
      }
      selectedStorageMode = draftMode;
      userExplicitlyChoseStorageMode = true;
      loopbackSizeGbInput = draftLoopSize.trim();
      loopbackAllocConfirmed = draftMode === "loopback_image" ? draftLoopConfirmed : false;
      closeModal(confirmDialog);
      renderAll();
    });

    foot.append(cancelBtn, saveBtn);
    container.append(foot);
    confirmBody.append(container);
    openModal(confirmDialog);
  }

  function openInstallConfirmModal(
    data: SandboxOverviewData,
    payload: Record<string, unknown>,
  ): void {
    confirmDialog.classList.remove("sd-dialog-preview");
    confirmDialog.classList.add("sd-dialog-sm");
    confirmTitle.textContent = "确认安装沙盒";
    confirmBody.replaceChildren();
    confirmNotice.reset();

    const mt = data.preflight.mountTopology;
    const storageDesc =
      selectedStorageMode === "existing_mount"
        ? `现有独立挂载点 (${data.preflight.runtimeRoot})`
        : selectedStorageMode === "loopback_image"
          ? `创建 ${loopbackSizeGbInput} GiB 预分配独立磁盘镜像 (${data.preflight.runtimeRoot})`
          : `系统磁盘 (${data.preflight.runtimeRoot} · 仅技术验证)`;

    const wrap = document.createElement("div");
    wrap.className = "sandbox-modal-stack";

    const kv = createKvGrid(
      [
        { key: "运行时存储", value: storageDesc },
        { key: "Worker 启动模式", value: selectedSocketActivation ? "按需启动" : "常驻运行" },
        { key: "容器与基础环境", value: "Rootless Podman · Debian 13 Slim" },
      ],
      { extraClass: "is-compact" },
    );
    wrap.append(kv);

    if (selectedStorageMode === "system_disk") {
      const risk = document.createElement("p");
      risk.className = "sandbox-modal-risk";
      risk.dataset.tone = "warn";
      risk.textContent = "存储风险确认：系统磁盘模式不具备独立卷容量上限，沙盒写入与系统及 Core 共用磁盘空间。";
      wrap.append(risk);
    } else if (selectedStorageMode === "existing_mount" && mt.thinOrSharedPoolCaveat) {
      const risk = document.createElement("p");
      risk.className = "sandbox-modal-risk";
      risk.textContent = "存储边界说明：独立挂载点具备独立文件系统上限；若外层宿主机使用 LVM-thin 或 ZFS 共享池，仍需关注外层总余量。";
      wrap.append(risk);
    }

    const boundaryNote = document.createElement("p");
    boundaryNote.className = "context-note";
    boundaryNote.textContent =
      "将由系统特权生命周期服务校验正式发布脚本后执行依赖安装、低权限运行账户初始化、镜像构建与 A–H 实机自检；安装期间 Core 将平滑重启一次，当前阶段不开放 Agent 自动执行工具。";
    wrap.append(boundaryNote);

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(confirmDialog));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "setup-primary";
    confirmBtn.dataset.sandboxConfirmInstall = "true";
    confirmBtn.textContent = "安装沙盒";
    confirmBtn.addEventListener("click", () => {
      confirmBtn.disabled = true;
      const cap = confirmNotice.capture();
      void submitSandboxOperation("sandbox-install", payload)
        .then((accepted) => {
          if (accepted) {
            closeModal(confirmDialog);
          } else {
            confirmBtn.disabled = false;
          }
        })
        .catch((err: unknown) => {
          confirmBtn.disabled = false;
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "提交安装任务失败。", "error");
          }
        });
    });

    foot.append(cancelBtn, confirmBtn);
    wrap.append(foot);
    confirmBody.append(wrap);
    openModal(confirmDialog);
    confirmBtn.focus();
  }

  function renderUninstalledView(data: SandboxOverviewData): void {
    bodyRootEl.replaceChildren();

    const options = data.preflight.storageModes;
    const currentStillAvailable =
      selectedStorageMode !== null &&
      options.some((o) => o.mode === selectedStorageMode && o.available);
    if (!userExplicitlyChoseStorageMode || !currentStillAvailable) {
      const nextMode = selectRecommendedStorageMode(options);
      if (nextMode !== selectedStorageMode || !currentStillAvailable) {
        selectedStorageMode = nextMode;
        userExplicitlyChoseStorageMode = false;
        loopbackAllocConfirmed = false;
        const loopOpt = options.find((o) => o.mode === "loopback_image");
        if (loopOpt?.defaultSizeGb) {
          loopbackSizeGbInput = String(loopOpt.defaultSizeGb);
        }
      }
    }

    // Section 1: 环境检测
    const envSec = document.createElement("section");
    envSec.className = "context-section sandbox-section";
    envSec.dataset.sandboxSection = "environment";

    const envHead = document.createElement("div");
    envHead.className = "sandbox-card-head";
    const envTitle = document.createElement("h2");
    envTitle.textContent = "环境检测";

    const probeBtn = document.createElement("button");
    probeBtn.type = "button";
    probeBtn.className = "setup-secondary sd-btn-compact";
    probeBtn.dataset.sandboxAction = "preflight";
    probeBtn.textContent = "重新检测";
    probeBtn.addEventListener("click", () => {
      probeBtn.disabled = true;
      void triggerReadonlyPreflight().finally(() => {
        probeBtn.disabled = false;
      });
    });
    envHead.append(envTitle, probeBtn);
    envSec.append(envHead);

    const envEval = summarizePreflightEnvironment({
      platformSupported: data.preflight.platformSupported,
      installAllowed: data.preflight.installAllowed,
      blockingReasons: data.preflight.blockingReasons,
      checks: data.preflight.checks,
      ...(data.preflight.dependencies ? { dependencies: data.preflight.dependencies } : {}),
      management: {
        enabled: data.management.enabled,
        sandboxProtocolSupported: data.management.sandboxProtocolSupported,
        reason: data.management.reason,
      },
    });

    const summaryBar = document.createElement("div");
    summaryBar.className = "sandbox-env-summary";
    summaryBar.dataset.tone = envEval.tone;

    const summaryLeft = document.createElement("div");
    summaryLeft.className = "sandbox-env-summary-lead";
    summaryLeft.append(createStatusIcon(envEval.tone));

    const summaryCopy = document.createElement("div");
    summaryCopy.className = "sandbox-env-summary-copy";
    const headlineEl = document.createElement("strong");
    headlineEl.className = "sandbox-env-headline";
    headlineEl.textContent = envEval.headline;
    const sublineEl = document.createElement("p");
    sublineEl.className = "sandbox-env-subline";
    if (envEval.adminIssue) {
      sublineEl.dataset.tone = envEval.tone;
    }
    sublineEl.textContent = envEval.subline;
    summaryCopy.append(headlineEl, sublineEl);
    summaryLeft.append(summaryCopy);

    const detailToggleBtn = document.createElement("button");
    detailToggleBtn.type = "button";
    detailToggleBtn.className = "sandbox-link-toggle";
    detailToggleBtn.dataset.sandboxToggle = "env-details";
    detailToggleBtn.setAttribute("aria-expanded", String(envDetailsExpanded));
    detailToggleBtn.textContent = envDetailsExpanded ? "详情 ∧" : "详情 ∨";

    const detailsContainer = buildPreflightDetailsGrid(data);
    detailsContainer.dataset.sandboxEnvDetails = "true";
    detailsContainer.hidden = !envDetailsExpanded;

    detailToggleBtn.addEventListener("click", () => {
      envDetailsExpanded = !envDetailsExpanded;
      detailsContainer.hidden = !envDetailsExpanded;
      detailToggleBtn.setAttribute("aria-expanded", String(envDetailsExpanded));
      detailToggleBtn.textContent = envDetailsExpanded ? "详情 ∧" : "详情 ∨";
    });

    summaryBar.append(summaryLeft, detailToggleBtn);
    envSec.append(summaryBar);

    // Compact 3-column hardware & virtualization strip
    const hs = data.preflight.hostSummary;
    const specGrid = document.createElement("dl");
    specGrid.className = "sandbox-env-specs";

    const addSpec = (label: string, valueText: string, numeric: boolean, titleAttr?: string) => {
      const cell = document.createElement("div");
      cell.className = "sandbox-env-spec";
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      if (numeric) dd.classList.add("sandbox-num");
      if (titleAttr) dd.title = titleAttr;
      dd.textContent = valueText;
      cell.append(dt, dd);
      specGrid.append(cell);
    };

    addSpec(
      "虚拟化",
      formatVirtualizationCompact(hs, data.preflight.platformSupported),
      false,
      hs.virtualizationLabel,
    );
    addSpec("CPU", `${hs.cpuCores} 核`, true);
    addSpec("内存", formatCapacityCompact(hs.memoryTotalBytes), true);

    envSec.append(specGrid, detailsContainer);
    bodyRootEl.append(envSec);

    // Section 2: 运行时存储
    const storageSec = document.createElement("section");
    storageSec.className = "context-section sandbox-section";
    storageSec.dataset.sandboxSection = "storage";

    const stHead = document.createElement("div");
    stHead.className = "sandbox-card-head";
    const stTitle = document.createElement("h2");
    stTitle.textContent = "运行时存储";
    const changeStorageBtn = document.createElement("button");
    changeStorageBtn.type = "button";
    changeStorageBtn.className = "setup-secondary sd-btn-compact";
    changeStorageBtn.dataset.sandboxAction = "open-storage-modal";
    changeStorageBtn.textContent = "更改";
    changeStorageBtn.addEventListener("click", () => openStorageConfigModal(data));
    stHead.append(stTitle, changeStorageBtn);
    storageSec.append(stHead);

    const mt = data.preflight.mountTopology;
    const usingDedicatedMount = selectedStorageMode === "existing_mount" && mt.isDedicatedMountpoint;
    const displayAvail = usingDedicatedMount
      ? mt.availableBytes
      : (mt.hostRootAvailableBytes ?? mt.availableBytes);
    const displayTotal = usingDedicatedMount
      ? mt.totalBytes
      : (mt.hostRootTotalBytes ?? mt.totalBytes);
    const usedRatioPct =
      displayTotal && displayTotal > 0 && displayAvail !== null && displayTotal >= displayAvail
        ? Math.min(100, Math.max(0, ((displayTotal - displayAvail) / displayTotal) * 100))
        : 0;

    const stSummary = document.createElement("div");
    stSummary.className = "sandbox-storage-summary";
    stSummary.append(createDiskGlyph());

    const stMain = document.createElement("div");
    stMain.className = "sandbox-storage-main";

    const stCapRow = document.createElement("div");
    stCapRow.className = "sandbox-storage-cap-row";
    const availEl = document.createElement("strong");
    availEl.className = "sandbox-storage-avail sandbox-num";
    availEl.textContent = displayAvail !== null ? `${formatCapacityCompact(displayAvail)} 可用` : "容量待检测";
    const totalEl = document.createElement("span");
    totalEl.className = "sandbox-storage-total sandbox-num";
    totalEl.textContent = displayTotal !== null ? formatCapacityCompact(displayTotal) : "";
    stCapRow.append(availEl, totalEl);

    const barEl = createThinBar(usedRatioPct, {
      tone: usedRatioPct >= 90 ? "err" : usedRatioPct >= 80 ? "warn" : "accent",
      extraClass: "is-medium",
    });

    const pathEl = document.createElement("div");
    pathEl.className = "sandbox-storage-path";
    pathEl.textContent = data.preflight.runtimeRoot;

    stMain.append(stCapRow, barEl, pathEl);
    stSummary.append(stMain);
    storageSec.append(stSummary);

    const stNote = document.createElement("p");
    stNote.className = "sandbox-storage-note";
    if (selectedStorageMode === "existing_mount") {
      stNote.textContent = mt.thinOrSharedPoolCaveat
        ? "已检测到独立挂载点（若外层宿主机使用 LVM-thin 或 ZFS 共享存储池，需在外层关注共享池余量）。"
        : "已检测到独立挂载点。";
    } else if (selectedStorageMode === "loopback_image") {
      if (loopbackAllocConfirmed) {
        stNote.textContent = `已确认创建 ${loopbackSizeGbInput} GiB 独立磁盘镜像。`;
      } else {
        stNote.dataset.tone = "warn";
        stNote.textContent = "已推荐创建独立磁盘镜像，请点击「更改」确认预分配容量。";
      }
    } else if (selectedStorageMode === "system_disk") {
      stNote.dataset.tone = "warn";
      stNote.textContent = "未检测到独立挂载点，当前将使用系统磁盘（仅技术验证，无独立卷空间隔离）。";
    } else {
      stNote.dataset.tone = "err";
      stNote.textContent = "当前环境无可用存储方案，请点击「更改」查看原因。";
    }
    storageSec.append(stNote);
    bodyRootEl.append(storageSec);

    // Section 3: 运行设置
    const settingsSec = document.createElement("section");
    settingsSec.className = "context-section sandbox-section";
    settingsSec.dataset.sandboxSection = "settings";

    const setHead = document.createElement("div");
    setHead.className = "sandbox-card-head";
    const setTitle = document.createElement("h2");
    setTitle.textContent = "运行设置";
    setHead.append(setTitle);
    settingsSec.append(setHead);

    const settingsList = document.createElement("div");
    settingsList.className = "sandbox-settings-list";

    // Row 1: Worker 启动模式
    const workerRow = document.createElement("div");
    workerRow.className = "sandbox-setting-row";
    const workerCopy = document.createElement("div");
    workerCopy.className = "sandbox-setting-copy";
    const workerLabel = document.createElement("label");
    workerLabel.className = "sandbox-setting-title";
    workerLabel.setAttribute("for", "sandbox-worker-mode-select");
    workerLabel.textContent = "Worker 启动模式";
    const workerDesc = document.createElement("p");
    workerDesc.className = "sandbox-setting-desc";
    workerDesc.textContent = selectedSocketActivation
      ? "空闲时自动退出，减少内存占用。"
      : "保持后台常驻运行，减少首次调用等待。";
    workerCopy.append(workerLabel, workerDesc);

    const workerSelect = document.createElement("select");
    workerSelect.id = "sandbox-worker-mode-select";
    workerSelect.className = "sandbox-select";
    workerSelect.dataset.sandboxWorkerSelect = "true";
    workerSelect.setAttribute("aria-label", "Worker 启动模式");

    const optOnDemand = document.createElement("option");
    optOnDemand.value = "on_demand";
    optOnDemand.textContent = "按需启动";
    optOnDemand.selected = selectedSocketActivation;

    const optAlwaysOn = document.createElement("option");
    optAlwaysOn.value = "always_on";
    optAlwaysOn.textContent = "常驻运行";
    optAlwaysOn.selected = !selectedSocketActivation;

    workerSelect.append(optOnDemand, optAlwaysOn);
    workerSelect.value = selectedSocketActivation ? "on_demand" : "always_on";
    workerSelect.addEventListener("change", () => {
      selectedSocketActivation = workerSelect.value !== "always_on";
      workerDesc.textContent = selectedSocketActivation
        ? "空闲时自动退出，减少内存占用。"
        : "保持后台常驻运行，减少首次调用等待。";
    });
    workerRow.append(workerCopy, workerSelect);

    // Row 2: 容器引擎
    const engineRow = document.createElement("div");
    engineRow.className = "sandbox-setting-row";
    const engineTitle = document.createElement("span");
    engineTitle.className = "sandbox-setting-title";
    engineTitle.textContent = "容器引擎";
    const engineVal = document.createElement("span");
    engineVal.className = "sandbox-setting-value";
    engineVal.textContent = "Rootless Podman";
    engineRow.append(engineTitle, engineVal);

    // Row 3: 基础环境
    const baseRow = document.createElement("div");
    baseRow.className = "sandbox-setting-row";
    const baseTitle = document.createElement("span");
    baseTitle.className = "sandbox-setting-title";
    baseTitle.textContent = "基础环境";
    const baseVal = document.createElement("span");
    baseVal.className = "sandbox-setting-value";
    baseVal.textContent = "Debian 13 Slim";
    baseRow.append(baseTitle, baseVal);

    settingsList.append(workerRow, engineRow, baseRow);
    settingsSec.append(settingsList);
    bodyRootEl.append(settingsSec);

    // Section 4: 安装操作区域
    const actionSec = document.createElement("section");
    actionSec.className = "sandbox-install-footer";
    actionSec.dataset.sandboxSection = "install-action";

    const canSubmitMgmt =
      data.management.enabled &&
      data.management.sandboxProtocolSupported &&
      !data.management.busy &&
      data.preflight.installAllowed;

    const formCheck = validateInstallFormInput({
      storageMode: selectedStorageMode,
      loopbackSizeGbRaw: loopbackSizeGbInput,
      loopbackConfirmed: loopbackAllocConfirmed,
      storageOptions: options,
    });

    const installBtn = document.createElement("button");
    installBtn.type = "button";
    installBtn.className = "setup-primary";
    installBtn.dataset.sandboxAction = "install";
    installBtn.textContent = "安装沙盒";
    installBtn.disabled = !canSubmitMgmt || !formCheck.valid || submittingTask;

    const actionHint = document.createElement("p");
    actionHint.className = "sandbox-install-hint";
    if (!data.management.enabled) {
      actionHint.dataset.tone = "warn";
      actionHint.textContent = "软件管理未启用，无法执行安装。";
    } else if (!data.management.sandboxProtocolSupported) {
      actionHint.dataset.tone = "warn";
      actionHint.textContent = data.management.reason ?? "特权管理服务需升级后方可安装。";
    } else if (data.management.busy) {
      actionHint.dataset.tone = "warn";
      actionHint.textContent = "已有系统管理任务正在运行，请等待其结束后安装。";
    } else if (!data.preflight.installAllowed) {
      actionHint.dataset.tone = "err";
      actionHint.textContent =
        data.preflight.blockingReasons[0]?.message ?? "当前环境存在阻止安装的问题。";
    } else if (!formCheck.valid) {
      actionHint.dataset.tone = "warn";
      actionHint.textContent =
        selectedStorageMode === "loopback_image" && !loopbackAllocConfirmed
          ? "请在「运行时存储 → 更改」中确认预分配镜像容量后再安装。"
          : (formCheck.error ?? "请先选择可用的运行时存储方案。");
    } else {
      actionHint.textContent = "安装系统依赖、构建镜像并执行自检。";
    }

    installBtn.addEventListener("click", () => {
      const latestCheck = validateInstallFormInput({
        storageMode: selectedStorageMode,
        loopbackSizeGbRaw: loopbackSizeGbInput,
        loopbackConfirmed: loopbackAllocConfirmed,
        storageOptions: options,
      });
      if (!latestCheck.valid) {
        pageNotice.show(latestCheck.error ?? "请完善存储配置。", "error");
        return;
      }
      const payload = latestCheck.buildPayload(selectedSocketActivation);
      if (!payload) return;
      openInstallConfirmModal(data, payload);
    });

    const actionRow = document.createElement("div");
    actionRow.className = "sandbox-install-action-row";
    actionRow.append(installBtn, actionHint);
    actionSec.append(actionRow);
    bodyRootEl.append(actionSec);

    if (latestJobLog && latestJobLog.bytes > 0) {
      bodyRootEl.append(
        renderJobLogDisclosure(latestJobLog, "查看上次管理任务日志", false, () => {}),
      );
    }
  }

  function renderTaskRunningView(data: SandboxOverviewData | null): void {
    const prevLogEl = bodyRootEl.querySelector<HTMLElement>("[data-sandbox-log-output='true']");
    const wasNearBottom = prevLogEl
      ? prevLogEl.scrollHeight - prevLogEl.clientHeight - prevLogEl.scrollTop < 36
      : true;
    const prevScrollTop = prevLogEl ? prevLogEl.scrollTop : 0;

    bodyRootEl.replaceChildren();

    const job = data?.management.activeJob ?? (
      pendingSubmittedJob
        ? {
            id: pendingSubmittedJob.id,
            operation: pendingSubmittedJob.operation,
            phase: "PREFLIGHT",
            result: "running",
            reason: null,
            detail: null,
            startedAt: new Date(pendingSubmittedJob.submittedAt).toISOString(),
            finishedAt: null,
            completedPhases: [],
            failedPhase: null,
          }
        : null
    );
    if (!job) return;

    const sec = document.createElement("section");
    sec.className = "context-section sandbox-section";
    sec.dataset.sandboxSection = "running";

    const currentStageTitle = SANDBOX_STAGE_LABELS[job.phase] ?? (job.phase || "准备执行");
    const head = document.createElement("div");
    head.className = "sandbox-card-head";
    const copy = document.createElement("div");
    copy.className = "sandbox-running-head-copy";
    const h2 = document.createElement("h2");
    h2.textContent = `${operationTitle(job.operation)} · ${currentStageTitle}`;
    const p = document.createElement("p");
    p.className = "context-note";
    p.textContent = "由后台生命周期服务独立执行，离开页面或 Core 平滑重启不会中断进度。";
    copy.append(h2, p);
    head.append(copy, createStatusTag("进行中", "active"));
    sec.append(head);

    if (job.result === "failed" || job.reason) {
      const errBox = document.createElement("div");
      errBox.className = "sd-alert-banner";
      errBox.dataset.tone = "err";
      errBox.textContent = mapSandboxReasonText(job.reason, job.detail);
      sec.append(errBox);
    }

    // Deterministic compact stage list (zero fake percentage!)
    const checklist = computeStageChecklist({
      operation: job.operation,
      phase: job.phase,
      completedPhases: job.completedPhases ?? null,
      failedPhase: job.failedPhase ?? null,
      result: job.result,
    });

    const stageList = document.createElement("ol");
    stageList.className = "sandbox-stage-checklist";
    for (const item of checklist) {
      const li = document.createElement("li");
      li.className = "sandbox-stage-item";
      li.dataset.stageState = item.state;

      const marker = document.createElement("span");
      marker.className = "sandbox-stage-marker";
      marker.setAttribute("aria-hidden", "true");
      marker.textContent =
        item.state === "completed"
          ? "✓"
          : item.state === "failed"
            ? "!"
            : item.state === "current"
              ? "●"
              : "·";

      const label = document.createElement("span");
      label.className = "sandbox-stage-label";
      label.textContent = item.label;
      li.append(marker, label);

      if (item.state === "current") {
        const curHint = document.createElement("span");
        curHint.className = "sandbox-stage-current-note";
        curHint.textContent = "当前阶段";
        li.append(curHint);
      } else if (item.state === "failed") {
        li.append(createStatusTag("失败", "err"));
      }
      stageList.append(li);
    }
    sec.append(stageList);

    // Detailed log folded by default, preserving user's open/closed toggle across polling refreshes
    const logDisclosure = renderJobLogDisclosure(
      latestJobLog,
      "详细执行日志",
      runningLogExpanded,
      (open) => {
        runningLogExpanded = open;
      },
    );
    sec.append(logDisclosure);
    bodyRootEl.append(sec);

    const newLogEl = bodyRootEl.querySelector<HTMLElement>("[data-sandbox-log-output='true']");
    if (newLogEl && runningLogExpanded) {
      newLogEl.scrollTop = wasNearBottom ? newLogEl.scrollHeight : prevScrollTop;
    }
  }

  function renderInstalledView(data: SandboxOverviewData): void {
    bodyRootEl.replaceChildren();

    const caps = data.runtime.capabilities;
    const wb = caps.workerBridge;
    const dp = caps.diskProtection;
    const mt = data.preflight.mountTopology;
    const dep = data.preflight.deployment;
    const verif = data.verification;

    const canMutate =
      data.management.enabled &&
      data.management.sandboxProtocolSupported &&
      !data.management.busy &&
      !submittingTask;

    const instances = data.runtime.discoveredInstances ?? [];
    const quarantined = instances.filter((i) => i.adminInterventionRequired);
    if (quarantined.length > 0 || caps.failureReasons.length > 0 || verif.staleReasons.length > 0) {
      const diagBox = document.createElement("div");
      diagBox.className = "sandbox-diag-list";
      for (const q of quarantined) {
        const p = document.createElement("p");
        p.className = "sd-alert-banner";
        p.dataset.tone = "err";
        p.textContent = `沙盒 ${q.id} 需管理员收敛：${q.adminInterventionReason ?? "请执行修复 Runtime 停止残留容器。"}`;
        diagBox.append(p);
      }
      for (const reason of verif.staleReasons) {
        const p = document.createElement("p");
        p.className = "sd-alert-banner";
        p.dataset.tone = "warn";
        p.textContent = `验证报告已失效：${reason}`;
        diagBox.append(p);
      }
      for (const fr of caps.failureReasons) {
        const p = document.createElement("p");
        p.className = "sd-alert-banner";
        p.dataset.tone = "err";
        p.textContent = `[${fr.code}] ${fr.message}`;
        diagBox.append(p);
      }
      bodyRootEl.append(diagBox);
    }

    // 1. Runtime Overall Status & Real Storage Capacity (2-column grid)
    const topGrid = document.createElement("div");
    topGrid.className = "sd-runtime-grid";

    // Left: Runtime Status
    const rtMod = document.createElement("section");
    rtMod.className = "sd-runtime-module";
    const rtHead = document.createElement("header");
    rtHead.className = "sd-runtime-head";
    const rtH2 = document.createElement("h2");
    rtH2.textContent = "运行时状态";
    const rtReady = caps.status === "available" && verif.status === "passed";
    const rtTone: StatusTagTone = rtReady ? "ok" : caps.status === "unavailable" ? "err" : "warn";
    const rtBadgeText = rtReady ? "已就绪" : caps.status === "unavailable" ? "不可用" : "受限 / 待自检";
    rtHead.append(rtH2, createStatusTag(rtBadgeText, rtTone));

    const runningCount = instances.filter((i) => i.state === "running").length;
    const frozenCount = instances.filter((i) => i.state === "frozen").length;
    const instanceSummary =
      instances.length === 0
        ? "0 个容器"
        : `${instances.length} 个（运行 ${runningCount} · 冻结 ${frozenCount}）`;

    const isOnDemand = Boolean(wb.socketActivation ?? dep.socketActivationEnabled);
    const workerSummary = wb.connected
      ? `${isOnDemand ? "按需启动" : "常驻运行"} · 已连接${wb.versionMatched === false ? "（版本待同步）" : ""}`
      : dep.workerSocketPresent
        ? `${isOnDemand ? "按需启动" : "常驻运行"} · 待机就绪`
        : "未连接（建议执行修复 Runtime）";

    const rtKv = createKvGrid(
      [
        {
          key: "容器引擎",
          value: caps.podmanInstalled
            ? `Rootless Podman${caps.podmanVersion ? ` ${caps.podmanVersion}` : ""}`
            : "Podman 未就绪",
        },
        {
          key: "Worker 状态",
          value: workerSummary,
          ...(!wb.connected && !dep.workerSocketPresent ? { tone: "err" as const } : wb.versionMatched === false ? { tone: "warn" as const } : {}),
        },
        { key: "受管沙盒容器", value: instanceSummary },
        { key: "Agent 自动执行", value: "未开放" },
      ],
      { extraClass: "is-compact" },
    );
    rtMod.append(rtHead, rtKv);

    // Right: Runtime Storage Capacity & Usage
    const diskMod = document.createElement("section");
    diskMod.className = "sd-runtime-module";
    const diskHead = document.createElement("header");
    diskHead.className = "sd-runtime-head";
    const diskH2 = document.createElement("h2");
    diskH2.textContent = "运行时存储";

    const totalBytes = dp.runtimeTotalLimitBytes ?? mt.totalBytes;
    const availBytes = dp.filesystemAvailableBytes ?? mt.availableBytes;
    const usedBytes =
      totalBytes !== null && availBytes !== null && totalBytes >= availBytes
        ? totalBytes - availBytes
        : dp.directoryUsageBytes;
    const usedPct =
      totalBytes && totalBytes > 0 && usedBytes !== null
        ? Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100))
        : 0;
    const diskProtected = mt.isDedicatedMountpoint && mt.backingKind !== "sparse_loopback";

    diskHead.append(
      diskH2,
      diskProtected
        ? createAttrTag("独立挂载")
        : createStatusTag("系统磁盘", "warn"),
    );

    const diskHero = document.createElement("div");
    diskHero.className = "sd-runtime-hero";
    const diskMetricRow = document.createElement("div");
    diskMetricRow.className = "sd-runtime-metric-row";
    const diskNumWrap = document.createElement("div");
    diskNumWrap.className = "sd-runtime-number";
    const diskPrimary = document.createElement("strong");
    diskPrimary.className = "sd-runtime-primary-num sandbox-num";
    diskPrimary.textContent = availBytes !== null ? `${formatCapacityCompact(availBytes)} 可用` : "容量待检测";
    diskNumWrap.append(diskPrimary);
    if (totalBytes !== null) {
      const denom = document.createElement("span");
      denom.className = "sd-runtime-denom sandbox-num";
      denom.textContent = ` / ${formatCapacityCompact(totalBytes)}`;
      diskNumWrap.append(denom);
    }
    diskMetricRow.append(diskNumWrap);
    diskHero.append(
      diskMetricRow,
      createThinBar(usedPct, {
        tone: usedPct >= 90 ? "err" : usedPct >= 80 ? "warn" : "accent",
        extraClass: "is-medium",
      }),
    );

    const diskKv = createKvGrid(
      [
        { key: "存储路径", value: mt.runtimeRoot, mono: true },
        {
          key: "目录占用",
          value: dp.directoryUsageBytes !== null ? formatBinaryBytes(dp.directoryUsageBytes) : "待探测",
          mono: true,
        },
        { key: "存储方案", value: storageModeShortLabel(dep.configuredStorageMode) },
      ],
      { extraClass: "is-compact" },
    );
    diskMod.append(diskHead, diskHero, diskKv);

    topGrid.append(rtMod, diskMod);
    bodyRootEl.append(topGrid);

    // 2. Live Verification Result (compact summary + collapsible A–H rows)
    const repSec = document.createElement("section");
    repSec.className = "context-section sandbox-section";
    const repHead = document.createElement("div");
    repHead.className = "sandbox-card-head";
    const repTitle = document.createElement("h2");
    repTitle.textContent = "实机验证结果";
    repHead.append(
      repTitle,
      createStatusTag(verif.statusLabel, toneForVerificationStatus(verif.status)),
    );
    repSec.append(repHead);

    if (!verif.report) {
      const empty = document.createElement("p");
      empty.className = "context-note";
      empty.textContent =
        verif.status === "stale"
          ? `历史验证报告已失效（${verif.staleReasons[0] ?? "配置已变更"}），请重新执行实机自检。`
          : "尚未执行实机容器自检，可在下方维护操作中运行自检。";
      repSec.append(empty);
    } else {
      const rep = verif.report;
      const passedCount = rep.scenarios.filter((s) => s.passed).length;
      const summaryLine = document.createElement("p");
      summaryLine.className = "context-note";
      summaryLine.textContent = `${passedCount} / ${rep.scenarios.length} 项场景通过 · 验证于 ${formatDateTimeShort(rep.verifiedAt)}`;
      repSec.append(summaryLine);

      const scDetails = document.createElement("details");
      scDetails.className = "sandbox-disclosure";
      scDetails.open = verif.status === "failed" || installedScenariosExpanded;
      scDetails.addEventListener("toggle", () => {
        installedScenariosExpanded = scDetails.open;
      });
      const scSummary = document.createElement("summary");
      scSummary.textContent = `查看 A–H 场景明细（${rep.scenarios.length} 项）`;

      const list = document.createElement("div");
      list.className = "sandbox-scenario-list";
      for (const sc of rep.scenarios) {
        const row = document.createElement("div");
        row.className = "sandbox-scenario-row";
        const codeEl = document.createElement("span");
        codeEl.className = "sandbox-scenario-id sandbox-num";
        codeEl.textContent = sc.id;
        row.append(codeEl);

        if (!sc.passed || verif.status === "stale") {
          row.append(
            createStatusTag(
              verif.status === "stale" ? "已失效" : "失败",
              verif.status === "stale" ? "warn" : "err",
            ),
          );
        }
        const text = document.createElement("span");
        text.className = "sandbox-scenario-text";
        text.textContent = `${sc.name} — ${sc.error ? sc.error : sc.summary}`;
        const dur = document.createElement("span");
        dur.className = "sandbox-scenario-dur sandbox-num";
        dur.textContent = `${sc.durationMs} ms`;
        row.append(text, dur);
        list.append(row);
      }
      scDetails.append(scSummary, list);
      repSec.append(scDetails);
    }
    bodyRootEl.append(repSec);

    // 3. Maintenance Area (ordinary actions separated from danger uninstall)
    const opSec = document.createElement("section");
    opSec.className = "context-section sandbox-section";
    const opHead = document.createElement("div");
    opHead.className = "sandbox-card-head";
    const opH2 = document.createElement("h2");
    opH2.textContent = "运行时维护操作";
    opHead.append(opH2);
    opSec.append(opHead);

    const maintRow = document.createElement("div");
    maintRow.className = "sandbox-maintenance-bar";

    const normalGroup = document.createElement("div");
    normalGroup.className = "sandbox-maintenance-actions";

    const reprobeBtn = document.createElement("button");
    reprobeBtn.type = "button";
    reprobeBtn.className = "setup-secondary";
    reprobeBtn.dataset.sandboxAction = "reprobe";
    reprobeBtn.textContent = "重新检测";
    reprobeBtn.addEventListener("click", () => {
      reprobeBtn.disabled = true;
      void triggerReadonlyPreflight().finally(() => {
        reprobeBtn.disabled = false;
      });
    });

    const selfCheckBtn = document.createElement("button");
    selfCheckBtn.type = "button";
    selfCheckBtn.className = verif.status === "passed" ? "setup-secondary" : "setup-primary";
    selfCheckBtn.dataset.sandboxAction = "self-check";
    selfCheckBtn.disabled = !canMutate;
    selfCheckBtn.textContent = "执行实机自检";
    selfCheckBtn.addEventListener("click", () => {
      void submitSandboxOperation("sandbox-self-check", { operation: "sandbox-self-check" });
    });

    const buildImgBtn = document.createElement("button");
    buildImgBtn.type = "button";
    buildImgBtn.className = "setup-secondary";
    buildImgBtn.dataset.sandboxAction = "build-image";
    buildImgBtn.disabled = !canMutate;
    buildImgBtn.textContent = caps.baseImagePresent ? "更新基础镜像" : "构建基础镜像";
    buildImgBtn.addEventListener("click", () => {
      void submitSandboxOperation("sandbox-build-image", { operation: "sandbox-build-image" });
    });

    const repairBtn = document.createElement("button");
    repairBtn.type = "button";
    repairBtn.className = "setup-secondary";
    repairBtn.dataset.sandboxAction = "repair";
    repairBtn.disabled = !canMutate;
    repairBtn.textContent = "修复 Runtime";
    repairBtn.addEventListener("click", () => {
      void submitSandboxOperation("sandbox-repair", { operation: "sandbox-repair" });
    });

    normalGroup.append(selfCheckBtn, buildImgBtn, repairBtn, reprobeBtn);

    const dangerGroup = document.createElement("div");
    dangerGroup.className = "sandbox-danger-actions";
    const uninstallBtn = document.createElement("button");
    uninstallBtn.type = "button";
    uninstallBtn.className = "sd-btn-danger";
    uninstallBtn.dataset.sandboxAction = "uninstall";
    uninstallBtn.disabled = !canMutate;
    uninstallBtn.textContent = "卸载 Runtime";
    uninstallBtn.addEventListener("click", openUninstallConfirmModal);
    dangerGroup.append(uninstallBtn);

    maintRow.append(normalGroup, dangerGroup);
    opSec.append(maintRow);
    bodyRootEl.append(opSec);

    // 4. Folded Runtime Technical Details & Recent Task Log
    const techDetails = document.createElement("details");
    techDetails.className = "sandbox-disclosure";
    techDetails.open = installedTechExpanded;
    techDetails.addEventListener("toggle", () => {
      installedTechExpanded = techDetails.open;
    });
    const techSummary = document.createElement("summary");
    techSummary.textContent = "运行时技术详情与环境检测";

    const techBody = document.createElement("div");
    techBody.className = "sandbox-tech-body";
    techBody.append(
      createKvGrid(
        [
          {
            key: "基础镜像标识",
            value:
              caps.baseImagePresent === true
                ? `${caps.baseImageName}${caps.baseImageSizeBytes ? ` (${formatBinaryBytes(caps.baseImageSizeBytes)})` : ""}`
                : `${caps.baseImageName}（未构建）`,
            mono: true,
          },
          {
            key: "运行账户与驱动",
            value: `${dep.runtimeUsername ?? "stardust-sandbox"}${dep.runtimeUid !== null ? ` (UID ${dep.runtimeUid})` : ""} · ${caps.storageDriver ?? "overlay"}${caps.ociRuntime ? ` · ${caps.ociRuntime}` : ""}`,
            mono: true,
          },
          {
            key: "Worker 套接字",
            value: wb.socketPath ?? "/run/stardust-sandbox/worker.sock",
            mono: true,
          },
          { key: "存储隔离说明", value: mt.physicalProtectionNote },
        ],
        { columns: 2, extraClass: "is-compact" },
      ),
      buildPreflightDetailsGrid(data),
    );
    techDetails.append(techSummary, techBody);
    bodyRootEl.append(techDetails);

    if (latestJobLog && latestJobLog.bytes > 0) {
      bodyRootEl.append(
        renderJobLogDisclosure(latestJobLog, "最近一次任务日志", false, () => {}),
      );
    }
  }

  function openUninstallConfirmModal(): void {
    confirmDialog.classList.remove("sd-dialog-preview");
    confirmDialog.classList.add("sd-dialog-sm");
    confirmTitle.textContent = "确认卸载 Sandbox Runtime";
    confirmBody.replaceChildren();
    confirmNotice.reset();

    const p1 = document.createElement("p");
    p1.className = "storage-confirm-copy";
    p1.textContent =
      "卸载操作将先安全停止并确认所有活跃及冻结沙盒容器退出，随后移除 Worker 服务单元、通信凭据及 Storage 目录跨账户只读授权，并平滑重启 Core。";

    const p2 = document.createElement("p");
    p2.className = "storage-confirm-copy";
    p2.textContent =
      "/var/lib/stardust-sandbox 中的持久化运行数据默认完整保留。若存在无法停止的活跃容器，卸载将安全中止。";

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(confirmDialog));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "sd-btn-danger";
    confirmBtn.dataset.sandboxConfirmUninstall = "true";
    confirmBtn.textContent = "确认卸载（保留持久化数据）";
    confirmBtn.addEventListener("click", () => {
      confirmBtn.disabled = true;
      const cap = confirmNotice.capture();
      void submitSandboxOperation("sandbox-uninstall", { operation: "sandbox-uninstall" })
        .then((accepted) => {
          if (accepted) {
            closeModal(confirmDialog);
          } else {
            confirmBtn.disabled = false;
          }
        })
        .catch((err: unknown) => {
          confirmBtn.disabled = false;
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "提交卸载任务失败。", "error");
          }
        });
    });

    foot.append(cancelBtn, confirmBtn);
    confirmBody.append(p1, p2, foot);
    openModal(confirmDialog);
    cancelBtn.focus();
  }

  function renderAll(): void {
    if (!latestOverview) {
      if (pendingSubmittedJob) {
        renderTaskRunningView(null);
      }
      return;
    }
    renderTopStatusAndBanner(latestOverview);
    if (hasActiveSandboxTask(latestOverview)) {
      renderTaskRunningView(latestOverview);
    } else if (latestOverview.installed) {
      renderInstalledView(latestOverview);
    } else {
      renderUninstalledView(latestOverview);
    }
  }

  async function submitSandboxOperation(
    operation: SandboxManagementOperation,
    body: Record<string, unknown>,
  ): Promise<boolean> {
    if (submittingTask) return false;
    submittingTask = true;
    renderAll();
    try {
      const res = await sandboxApi<{ id: string; operation: string }>("/api/v1/sandbox/manage", {
        method: "POST",
        body,
      });
      pendingSubmittedJob = {
        id: res.id,
        operation,
        submittedAt: Date.now(),
      };
      pageNotice.show(`已提交「${operationTitle(operation)}」任务，正在跟踪执行阶段。`, "ok");
      renderAll();
      void refreshOverviewAndLogs(false);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "无法提交沙盒管理请求。";
      pageNotice.show(message, "error");
      return false;
    } finally {
      submittingTask = false;
      renderAll();
    }
  }

  async function triggerReadonlyPreflight(): Promise<void> {
    try {
      const overview = await sandboxApi<SandboxOverviewData>("/api/v1/sandbox/preflight", {
        method: "POST",
      });
      reconnectingAfterRestart = false;
      latestOverview = overview;
      renderAll();
      pageNotice.show("环境检测已更新。", "ok");
    } catch (err) {
      pageNotice.show(err instanceof Error ? err.message : "执行环境检测失败。", "error");
    }
  }

  async function performSingleRefresh(showToast: boolean): Promise<void> {
    const expectingRestart =
      hasActiveSandboxTask(latestOverview) || Boolean(pendingSubmittedJob);
    try {
      const [overview, jobLog] = await Promise.all([
        sandboxApi<SandboxOverviewData>("/api/v1/sandbox/overview"),
        sandboxApi<SandboxJobLogData>("/api/v1/sandbox/job-log").catch(() => null),
      ]);
      reconnectingAfterRestart = false;
      latestOverview = overview;
      if (jobLog) latestJobLog = jobLog;

      const active = overview.management.activeJob;
      const finishedJob = overview.management.lastSandboxJob;
      if (
        pendingSubmittedJob &&
        ((active && active.id === pendingSubmittedJob.id && active.result !== "running") ||
          (finishedJob && finishedJob.id === pendingSubmittedJob.id && finishedJob.result !== "running") ||
          (!overview.management.pending && active && active.id !== pendingSubmittedJob.id && active.result !== "running"))
      ) {
        pendingSubmittedJob = null;
      } else if (
        pendingSubmittedJob &&
        !overview.management.pending &&
        active?.result !== "running" &&
        Date.now() - pendingSubmittedJob.submittedAt > 15_000
      ) {
        pendingSubmittedJob = null;
      }

      if (
        finishedJob &&
        finishedJob.result !== "running" &&
        lastObservedCompletedJobId !== null &&
        finishedJob.id !== lastObservedCompletedJobId
      ) {
        if (finishedJob.result === "success") {
          pageNotice.show(`「${operationTitle(finishedJob.operation)}」已完成。`, "ok");
        } else if (finishedJob.result === "failed") {
          pageNotice.show(
            `「${operationTitle(finishedJob.operation)}」未通过：${mapSandboxReasonText(finishedJob.reason, finishedJob.detail)}`,
            "error",
          );
        }
      }
      if (finishedJob && finishedJob.result !== "running") {
        lastObservedCompletedJobId = finishedJob.id;
      } else if (lastObservedCompletedJobId === null) {
        lastObservedCompletedJobId = "";
      }

      renderAll();
      if (showToast) {
        pageNotice.show("沙盒状态已刷新。", "ok");
      }
    } catch (err) {
      const isTransientRestart =
        expectingRestart &&
        (!(err instanceof SandboxApiError) || [502, 503, 504].includes(err.status));
      if (isTransientRestart) {
        reconnectingAfterRestart = true;
        if (latestOverview) renderTopStatusAndBanner(latestOverview);
        return;
      }
      const message = err instanceof Error ? err.message : "无法读取沙盒运行时状态。";
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "err";
      bannerTitle.textContent = "无法读取沙盒状态";
      bannerDesc.textContent = message;
      if (showToast) pageNotice.show(message, "error");
    } finally {
      window.dispatchEvent(new Event("stardust-sandbox-rendered"));
    }
  }

  function refreshOverviewAndLogs(showToast = false): Promise<void> {
    if (activeRefreshPromise) {
      queuedRefresh = {
        showToast: Boolean(queuedRefresh?.showToast || showToast),
      };
      return activeRefreshPromise;
    }
    activeRefreshPromise = (async () => {
      let nextToast = showToast;
      while (true) {
        await performSingleRefresh(nextToast);
        if (!queuedRefresh) break;
        nextToast = queuedRefresh.showToast;
        queuedRefresh = null;
      }
    })().finally(() => {
      activeRefreshPromise = null;
    });
    return activeRefreshPromise;
  }

  document.querySelectorAll<HTMLElement>("[data-sandbox-close]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dlg = btn.closest("dialog");
      if (dlg) closeModal(dlg);
    });
  });

  headerRefreshBtn?.addEventListener("click", () => {
    void refreshOverviewAndLogs(true);
  });

  const syncRouteVisibility = () => {
    if (location.hash.slice(1) === "/model/sandbox") {
      void refreshOverviewAndLogs(false);
    }
  };

  window.addEventListener("hashchange", syncRouteVisibility);
  window.addEventListener("stardust-conversations-ready", syncRouteVisibility);

  setInterval(() => {
    if (!isPageVisible()) return;
    if (hasActiveSandboxTask(latestOverview) || reconnectingAfterRestart) {
      void refreshOverviewAndLogs(false);
    }
  }, 1800);

  queueMicrotask(syncRouteVisibility);
  return {
    refresh: () => refreshOverviewAndLogs(false),
  };
}
