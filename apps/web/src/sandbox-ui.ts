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
  PACKAGES: "安装必要系统依赖",
  ACCOUNT: "配置 Runtime 账户",
  SUBID: "配置 subordinate UID/GID",
  STORAGE: "配置 Runtime 存储",
  WORKER: "配置 Worker 与 Unix Socket",
  START: "启动并检测 Runtime",
  BUILD_IMAGE: "构建基础镜像",
  SELF_CHECK: "执行 A–H 实机自检",
  STOP_CONTAINERS: "停止并收敛活跃沙盒容器",
  UNINSTALL: "卸载服务与清理连接配置",
};

export const SANDBOX_INSTALL_STAGES: readonly SandboxStageSpec[] = [
  { id: "PREFLIGHT", label: "1. 环境预检" },
  { id: "CONFIG", label: "2. 确认部署配置" },
  { id: "PACKAGES", label: "3. 安装必要系统依赖" },
  { id: "ACCOUNT", label: "4. 配置 Runtime 账户" },
  { id: "SUBID", label: "5. 配置 subordinate UID/GID" },
  { id: "STORAGE", label: "6. 配置 Runtime 存储" },
  { id: "WORKER", label: "7. 配置 Worker 与 Unix Socket" },
  { id: "START", label: "8. 启动并检测 Runtime" },
  { id: "BUILD_IMAGE", label: "9. 构建基础镜像" },
  { id: "SELF_CHECK", label: "10. 执行 A–H 实机自检" },
];

export function stagesForSandboxOperation(operation: string): readonly SandboxStageSpec[] {
  switch (operation) {
    case "sandbox-install":
      return SANDBOX_INSTALL_STAGES;
    case "sandbox-build-image":
      return [
        { id: "PREFLIGHT", label: "1. 运行环境检查" },
        { id: "BUILD_IMAGE", label: "2. 以独立账户构建基础镜像" },
      ];
    case "sandbox-self-check":
      return [
        { id: "PREFLIGHT", label: "1. 运行环境检查" },
        { id: "SELF_CHECK", label: "2. 执行 A–H 实机容器自检" },
      ];
    case "sandbox-repair":
      return [
        { id: "PREFLIGHT", label: "1. 环境检查与容器停机收敛" },
        { id: "ACCOUNT", label: "2. 校验 Runtime 账户与 IPC 组" },
        { id: "SUBID", label: "3. 校验 subordinate UID/GID 映射" },
        { id: "STORAGE", label: "4. 校验并恢复存储目录权限" },
        { id: "WORKER", label: "5. 修复 Worker 服务单元与凭据" },
        { id: "START", label: "6. 重启并检测 Runtime 连接" },
      ];
    case "sandbox-uninstall":
      return [
        { id: "PREFLIGHT", label: "1. 环境检查" },
        { id: "STOP_CONTAINERS", label: "2. 停止并确认零活跃容器" },
        { id: "UNINSTALL", label: "3. 卸载服务并清理跨账户授权（保留持久数据）" },
      ];
    default:
      return [{ id: "PREFLIGHT", label: "1. 环境预检" }];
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
    // running / pending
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
    return { valid: false, error: "请选择一种可用的 Runtime 存储模式。", payload: null, buildPayload: () => null };
  }
  const opt = params.storageOptions.find((o) => o.mode === params.storageMode);
  if (!opt || !opt.available) {
    return {
      valid: false,
      error: opt?.disabledReason ?? "所选存储模式在当前环境不可用。",
      payload: null,
      buildPayload: () => null,
    };
  }
  if (params.storageMode === "loopback_image") {
    const trimmed = params.loopbackSizeGbRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { valid: false, error: "独立回环镜像容量必须为正整数（GiB）。", payload: null, buildPayload: () => null };
    }
    const sizeGb = Number(trimmed);
    const minGb = opt.minSizeGb ?? 2;
    const maxGb = opt.maxSizeGb ?? 512;
    if (!Number.isSafeInteger(sizeGb) || sizeGb < minGb || sizeGb > maxGb) {
      return {
        valid: false,
        error: `独立回环镜像容量须在 ${minGb} 至 ${maxGb} GiB 之间（已扣除至少 2 GiB 系统安全余量）。`,
        payload: null,
        buildPayload: () => null,
      };
    }
    if (!params.loopbackConfirmed) {
      return {
        valid: false,
        error: `请先勾选确认立即物理预分配 ${sizeGb} GiB 磁盘空间。`,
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
  APT_INSTALL_FAILED: "通过 apt-get 安装系统依赖包失败，请查看下方日志中的软件源输出。",
  APT_UNAVAILABLE: "宿主机未找到 apt-get，需管理员手动安装依赖。",
  BASE_IMAGE_BUILD_FAILED: "以独立低权限账户构建官方基础镜像失败。",
  SELF_CHECK_FAILED: "Linux A–H 实机容器自检未全部通过，请展开下方报告或日志排查。",
  SANDBOX_CONTAINERS_ACTIVE: "存在未能安全停止的活跃或冻结沙盒容器，已中止操作以保护运行数据与授权。",
  WORKER_START_FAILED: "启动 stardust-sandbox-worker 服务或 Socket 单元失败。",
  WORKER_SOCKET_MISSING: "Sandbox Worker Unix Socket 未能在预期时间内就绪。",
  CORE_RESTART_FAILED: "平滑重启 stardust.service 以加载沙盒连接配置时失败。",
  UNSAFE_SANDBOX_SCRIPT: "发布目录中的 Sandbox 部署脚本所有权、写权限或符号链接安全检查未通过。",
  SANDBOX_MANAGER_UNSUPPORTED: "当前运行中的特权生命周期管理服务不支持 Sandbox 管理协议，请先更新软件或刷新管理器。",
  MANAGEMENT_DISABLED: "软件管理未启用，无法提交特权部署任务。",
  MANAGEMENT_BUSY: "已有软件管理或沙盒维护任务正在运行，请等待当前任务结束。",
  INTERRUPTED: "管理任务因系统或管理服务重启而中断，您可以检查状态后安全重试或修复。",
  SANDBOX_JOB_TIMEOUT: "部署任务超过 1 小时安全时限被中止。",
};

export function mapSandboxReasonText(reason: string | null | undefined, detail?: string | null): string {
  const base = (reason && REASON_MESSAGES[reason]) || (reason ? `任务未完成（${reason}）。` : "任务执行未通过。");
  return detail && !base.includes(detail) ? `${base} ${detail}` : base;
}

export function operationTitle(operation: string | null | undefined): string {
  switch (operation) {
    case "sandbox-install":
      return "一键安装与实机验证 Sandbox Runtime";
    case "sandbox-build-image":
      return "构建 / 更新官方基础镜像";
    case "sandbox-self-check":
      return "执行 Linux A–H 实机容器自检";
    case "sandbox-repair":
      return "修复 Sandbox Runtime 服务与权限";
    case "sandbox-uninstall":
      return "卸载 Sandbox Runtime（保留持久化数据）";
    case "sandbox-preflight":
      return "执行宿主机部署环境预检";
    default:
      return "Sandbox 管理任务";
  }
}

interface PreflightCheckItemView {
  id: string;
  label: string;
  status: PreflightItemStatus;
  statusLabel: string;
  value: string;
  detail: string | null;
  remediation: string | null;
  blockingForInstall: boolean;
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

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function storageModeShortLabel(mode: SandboxStorageMode | null | undefined): string {
  switch (mode) {
    case "existing_mount":
      return "模式 A · 独立挂载点 (/var/lib/stardust-sandbox)";
    case "loopback_image":
      return "模式 B · 物理预分配独立磁盘镜像";
    case "system_disk":
      return "模式 C · 系统磁盘（仅供技术验证）";
    default:
      return "未记录";
  }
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

  // Preserved user form state in Uninstalled view across background refreshes
  let selectedStorageMode: SandboxStorageMode | null = null;
  let loopbackSizeGbInput = "8";
  let loopbackAllocConfirmed = false;
  let selectedSocketActivation = true;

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

    // Core regenerates its in-memory controlToken when restarting during install/repair/uninstall;
    // transparently refresh `/api/v1/control-session` once on 403 so polling recovers without user reload!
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
        (last && last.id === pendingSubmittedJob.id && last.result !== "running")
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
    const caps = data.runtime.capabilities;
    let runtimeTag: HTMLElement;
    if (taskActive) {
      runtimeTag = createStatusTag("管理任务执行中", "active");
    } else if (!data.preflight.platformSupported) {
      runtimeTag = createStatusTag("当前平台不支持", "err");
    } else if (!data.installed) {
      runtimeTag = createStatusTag("尚未部署", "neutral");
    } else if (caps.status === "available" && data.verification.status === "passed") {
      runtimeTag = createStatusTag("运行时已就绪", "ok");
    } else if (caps.status === "unavailable") {
      runtimeTag = createStatusTag("运行时连接异常", "err");
    } else {
      runtimeTag = createStatusTag("受限 / 待实机自检", "warn");
    }

    const verifTag = createStatusTag(
      `实机自检：${data.verification.statusLabel}`,
      toneForVerificationStatus(data.verification.status),
    );
    const agentTag = createAttrTag("Agent 自动执行：未开放");
    const mgmtTag = !data.management.enabled
      ? createStatusTag("软件管理：只读模式", "neutral")
      : data.management.sandboxProtocolSupported
        ? createStatusTag("特权管理协议：v1 已就绪", "ok")
        : createStatusTag("特权管理器：需升级", "warn");

    statusStripEl.append(runtimeTag, verifTag, agentTag, mgmtTag);

    // Banner priority
    const lastJob = data.management.lastSandboxJob;
    if (reconnectingAfterRestart) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "Core 服务正在平滑重启以加载配置";
      bannerDesc.textContent = "特权生命周期服务仍在后台独立运行当前部署任务，页面将在连接恢复后自动同步阶段与日志。";
    } else if (!data.management.enabled) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "软件管理未启用（只读展示模式）";
      bannerDesc.textContent =
        "当前实例未启用系统级特权软件管理服务（STARDUST_MANAGEMENT_ENABLED=0）。您仍可只读查看环境预检与运行时状态，系统不会自动启用特权管理服务。";
    } else if (!data.management.sandboxProtocolSupported) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "特权生命周期管理服务需升级后方可部署 Sandbox";
      bannerDesc.textContent =
        data.management.reason ??
        "当前运行中的 root 管理服务尚未支持 Sandbox 管理协议（v1）。请先通过「软件更新」完成正式版更新，或由宿主机管理员执行 sudo bash install.sh --refresh-manager。";
    } else if (data.management.busy && !data.management.activeJob && !pendingSubmittedJob) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "管理互斥锁占用中";
      bannerDesc.textContent = `当前正在执行其他系统管理操作（${data.management.blockingOperation ?? "软件更新 / 备份恢复"}），Sandbox 管理按钮已暂时锁定。`;
    } else if (!taskActive && lastJob && lastJob.result === "failed") {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "err";
      const stageText = lastJob.failedPhase
        ? `阶段「${SANDBOX_STAGE_LABELS[lastJob.failedPhase] ?? lastJob.failedPhase}」`
        : "执行过程中";
      bannerTitle.textContent = `上次「${operationTitle(lastJob.operation)}」在${stageText}未通过`;
      bannerDesc.textContent = `${mapSandboxReasonText(lastJob.reason, lastJob.detail)} 已有持久化数据保持完好，可在排查后安全重试或修复。`;
    } else {
      bannerEl.hidden = true;
    }
  }

  function renderPreflightSection(data: SandboxOverviewData, compactCollapsible: boolean): HTMLElement {
    const section = document.createElement("section");
    section.className = "context-section sandbox-section";

    const head = document.createElement("div");
    head.className = "context-section-heading";
    const copy = document.createElement("div");
    copy.className = "context-section-copy";
    const h2 = document.createElement("h2");
    h2.textContent = compactCollapsible ? "部署环境与安全边界详情" : "1. 环境检测";
    const sub = document.createElement("p");
    sub.textContent = data.preflight.staticCheckOnlyNote;
    copy.append(h2, sub);

    const actions = document.createElement("div");
    actions.className = "storage-toolbar-actions";
    const probeBtn = document.createElement("button");
    probeBtn.type = "button";
    probeBtn.className = "setup-secondary sd-btn-compact";
    probeBtn.dataset.sandboxAction = "preflight";
    probeBtn.textContent = "重新检测环境";
    probeBtn.addEventListener("click", () => {
      probeBtn.disabled = true;
      void triggerReadonlyPreflight().finally(() => {
        probeBtn.disabled = false;
      });
    });
    actions.append(probeBtn);
    head.append(copy, actions);
    section.append(head);

    const kvItems: KvItem[] = data.preflight.checks.map((chk) => {
      const valNode = document.createElement("span");
      valNode.className = "sandbox-preflight-val";
      valNode.append(createStatusTag(chk.statusLabel, toneForPreflightStatus(chk.status)));
      const txt = document.createElement("span");
      txt.textContent = chk.value;
      valNode.append(txt);
      return {
        key: chk.label,
        value: valNode,
        ...(chk.status === "unsupported" ? { tone: "err" as const } : {}),
      };
    });

    const blockingChecks = data.preflight.checks.filter((c) => c.blockingForInstall && (c.detail || c.remediation));
    const advisoryChecks = data.preflight.checks.filter((c) => !c.blockingForInstall && (c.detail || c.remediation));

    if (blockingChecks.length > 0) {
      const blockBox = document.createElement("div");
      blockBox.className = "sandbox-diag-list";
      for (const item of blockingChecks) {
        const alert = document.createElement("div");
        alert.className = "sd-alert-banner sandbox-diag-item";
        alert.dataset.tone = item.status === "unsupported" ? "err" : "warn";
        const strong = document.createElement("strong");
        strong.textContent = `${item.label}（${item.statusLabel}）：`;
        const msg = document.createElement("span");
        msg.textContent = item.detail ?? item.value;
        alert.append(strong, msg);
        if (item.remediation) {
          const rem = document.createElement("p");
          rem.className = "sandbox-remediation-note";
          rem.textContent = item.remediation;
          alert.append(rem);
        }
        blockBox.append(alert);
      }
      section.append(blockBox);
    }

    if (compactCollapsible) {
      const details = document.createElement("details");
      details.className = "context-attempt-disclosure";
      const summary = document.createElement("summary");
      summary.textContent = `展开全部 ${data.preflight.checks.length} 项宿主机只读预检键值`;
      details.append(summary, createKvGrid(kvItems, { columns: 2, extraClass: "sandbox-preflight-kv" }));
      section.append(details);
    } else {
      section.append(createKvGrid(kvItems, { columns: 2, extraClass: "sandbox-preflight-kv" }));
    }

    if (advisoryChecks.length > 0) {
      const advDetails = document.createElement("details");
      advDetails.className = "context-attempt-disclosure";
      const summary = document.createElement("summary");
      summary.textContent = `查看环境说明与建议诊断（${advisoryChecks.length} 项）`;
      const list = document.createElement("div");
      list.className = "sandbox-advisory-list";
      for (const item of advisoryChecks) {
        const row = document.createElement("div");
        row.className = "sandbox-advisory-row";
        const title = document.createElement("strong");
        title.textContent = `${item.label}：`;
        const desc = document.createElement("span");
        desc.textContent = `${item.detail ?? ""}${item.remediation ? ` ${item.remediation}` : ""}`.trim();
        row.append(title, desc);
        list.append(row);
      }
      advDetails.append(summary, list);
      section.append(advDetails);
    }

    return section;
  }

  function renderJobLogBox(logData: SandboxJobLogData | null, titleText: string, collapsible: boolean): HTMLElement {
    const buildInner = () => {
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
          ? `脱敏有界日志 · ${formatBinaryBytes(logData.bytes)} / 上限 64.0 KiB${logData.updatedAt ? ` · 更新于 ${formatDateTimeShort(logData.updatedAt)}` : ""}`
          : "等待管理服务输出日志…";
      metaWrap.append(metaText);
      if (logData?.truncated) {
        metaWrap.append(createStatusTag("较早记录已按 64 KiB 裁剪", "warn"));
      }

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "setup-secondary sd-btn-compact";
      copyBtn.textContent = "复制日志";
      copyBtn.disabled = !logData?.content;
      copyBtn.addEventListener("click", () => {
        if (logData?.content) copyPlainText(logData.content, copyBtn, "复制日志");
      });
      bar.append(metaWrap, copyBtn);

      const pre = document.createElement("pre");
      pre.className = "sd-payload-pre sandbox-log-pre";
      pre.dataset.sandboxLogOutput = "true";
      pre.textContent = logData?.content ? logData.content : "（暂无日志输出；日志已自动过滤 IPC Token 与敏感凭据，且不会写入模型上下文或记忆）";

      panel.append(bar, pre);
      return panel;
    };

    if (!collapsible) {
      return buildInner();
    }
    const disclosure = document.createElement("details");
    disclosure.className = "context-attempt-disclosure";
    const summary = document.createElement("summary");
    summary.textContent = titleText;
    disclosure.append(summary, buildInner());
    return disclosure;
  }

  function renderUninstalledView(data: SandboxOverviewData): void {
    bodyRootEl.replaceChildren();

    const options = data.preflight.storageModes;
    if (!selectedStorageMode || !options.some((o) => o.mode === selectedStorageMode && o.available)) {
      const preferred =
        options.find((o) => o.available && o.recommended) ??
        options.find((o) => o.available) ??
        null;
      selectedStorageMode = preferred?.mode ?? null;
      const loopOpt = options.find((o) => o.mode === "loopback_image");
      if (loopOpt?.defaultSizeGb && loopbackSizeGbInput === "8") {
        loopbackSizeGbInput = String(loopOpt.defaultSizeGb);
      }
    }

    // 1. Environment Detection
    bodyRootEl.append(renderPreflightSection(data, false));

    // 2. Runtime Storage Configuration
    const storageSec = document.createElement("section");
    storageSec.className = "context-section sandbox-section";
    const stHead = document.createElement("div");
    stHead.className = "context-section-heading";
    const stCopy = document.createElement("div");
    stCopy.className = "context-section-copy";
    const stH2 = document.createElement("h2");
    stH2.textContent = "2. Runtime 存储配置";
    const stP = document.createElement("p");
    stP.textContent = `V1 固定使用独立宿主机目录 ${data.preflight.runtimeRoot}（与 Stardust Core 数据归档完全隔离，不支持自定义任意路径）。`;
    stCopy.append(stH2, stP);
    stHead.append(stCopy);
    storageSec.append(stHead);

    const modeGrid = document.createElement("div");
    modeGrid.className = "sandbox-option-list";

    const canSubmitMgmt =
      data.management.enabled &&
      data.management.sandboxProtocolSupported &&
      !data.management.busy &&
      data.preflight.installAllowed;

    const installBtn = document.createElement("button");
    installBtn.type = "button";
    installBtn.className = "setup-primary";
    installBtn.dataset.sandboxAction = "install";
    installBtn.textContent = "一键安装并验证 Sandbox Runtime";

    const formValidationHint = document.createElement("p");
    formValidationHint.className = "context-note sandbox-install-hint";

    const syncInstallButtonState = () => {
      const check = validateInstallFormInput({
        storageMode: selectedStorageMode,
        loopbackSizeGbRaw: loopbackSizeGbInput,
        loopbackConfirmed: loopbackAllocConfirmed,
        storageOptions: options,
      });
      installBtn.disabled = !canSubmitMgmt || !check.valid || submittingTask;
      if (!data.management.enabled) {
        formValidationHint.textContent = "软件管理未启用，当前仅提供只读环境检测。";
      } else if (!data.management.sandboxProtocolSupported) {
        formValidationHint.textContent = "请先升级特权生命周期管理服务后再提交安装任务。";
      } else if (data.management.busy) {
        formValidationHint.textContent = "已有其他系统管理任务正在运行，请等待其结束后安装。";
      } else if (!data.preflight.installAllowed) {
        formValidationHint.textContent =
          data.preflight.blockingReasons[0]?.message ?? "环境预检存在未满足的前置条件，请先按上方诊断处理。";
      } else if (!check.valid) {
        formValidationHint.textContent = check.error ?? "请完善存储配置。";
      } else {
        formValidationHint.textContent =
          "点击安装后将由系统级特权服务依次完成依赖安装、独立账户与映射配置、存储初始化、Worker 启动、基础镜像构建及 A–H 实机自检。";
      }
    };

    for (const opt of options) {
      const card = document.createElement("label");
      card.className = "sandbox-option-card";
      if (!opt.available) card.classList.add("is-disabled");
      if (selectedStorageMode === opt.mode) card.classList.add("is-selected");

      const topRow = document.createElement("div");
      topRow.className = "sandbox-option-top";

      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "sandbox-storage-mode";
      radio.value = opt.mode;
      radio.disabled = !opt.available;
      radio.checked = selectedStorageMode === opt.mode;
      radio.addEventListener("change", () => {
        if (!opt.available) return;
        selectedStorageMode = opt.mode;
        renderUninstalledView(data);
      });

      const title = document.createElement("strong");
      title.textContent = opt.label;
      topRow.append(radio, title);

      if (!opt.available) {
        topRow.append(createStatusTag("当前不可用", "neutral"));
      } else if (opt.technicalVerificationOnly) {
        topRow.append(createStatusTag("仅供技术验证", "warn"));
      } else if (opt.recommended) {
        topRow.append(createStatusTag("推荐", "ok"));
      }

      const desc = document.createElement("p");
      desc.className = "context-note";
      desc.textContent = opt.description;

      card.append(topRow, desc);

      if (!opt.available && opt.disabledReason) {
        const reason = document.createElement("p");
        reason.className = "sandbox-option-reason";
        reason.dataset.tone = "warn";
        reason.textContent = `不可用原因：${opt.disabledReason}`;
        card.append(reason);
      } else if (opt.warning) {
        const warn = document.createElement("p");
        warn.className = "sandbox-option-reason";
        warn.dataset.tone = opt.technicalVerificationOnly ? "warn" : "muted";
        warn.textContent = opt.warning;
        card.append(warn);
      }

      if (opt.mode === "loopback_image" && opt.available && selectedStorageMode === "loopback_image") {
        const controls = document.createElement("div");
        controls.className = "sandbox-loopback-controls";

        const fieldRow = document.createElement("div");
        fieldRow.className = "sandbox-loopback-input-row";
        const fieldLabel = document.createElement("label");
        fieldLabel.textContent = "预分配独立镜像容量（整数 GiB）：";
        const numInput = document.createElement("input");
        numInput.type = "number";
        numInput.min = String(opt.minSizeGb ?? 2);
        numInput.max = String(opt.maxSizeGb ?? 512);
        numInput.step = "1";
        numInput.value = loopbackSizeGbInput;
        numInput.dataset.sandboxLoopbackSize = "true";
        numInput.addEventListener("input", () => {
          loopbackSizeGbInput = numInput.value;
          loopbackAllocConfirmed = false;
          confirmCheck.checked = false;
          syncInstallButtonState();
        });
        fieldRow.append(fieldLabel, numInput);

        const confirmRow = document.createElement("label");
        confirmRow.className = "model-check sandbox-loopback-confirm";
        const confirmCheck = document.createElement("input");
        confirmCheck.type = "checkbox";
        confirmCheck.checked = loopbackAllocConfirmed;
        confirmCheck.dataset.sandboxLoopbackConfirm = "true";
        confirmCheck.addEventListener("change", () => {
          loopbackAllocConfirmed = confirmCheck.checked;
          syncInstallButtonState();
        });
        const confirmSpan = document.createElement("span");
        confirmSpan.textContent = "我已确认立即在宿主机磁盘上物理预分配所设容量的非稀疏 ext4 数据卷（系统不会自动静默预分配）。";
        confirmRow.append(confirmCheck, confirmSpan);

        controls.append(fieldRow, confirmRow);
        card.append(controls);
      }

      modeGrid.append(card);
    }
    storageSec.append(modeGrid);
    bodyRootEl.append(storageSec);

    // 3. Worker Startup Mode
    const workerSec = document.createElement("section");
    workerSec.className = "context-section sandbox-section";
    const wkHead = document.createElement("div");
    wkHead.className = "context-section-heading";
    const wkCopy = document.createElement("div");
    wkCopy.className = "context-section-copy";
    const wkH2 = document.createElement("h2");
    wkH2.textContent = "3. Worker 启动模式";
    const wkP = document.createElement("p");
    wkP.textContent = "Runtime Worker 始终以独立低权限账户 stardust-sandbox 运行，经受控 Unix Socket 与 Core 通信。";
    wkCopy.append(wkH2, wkP);
    wkHead.append(wkCopy);
    workerSec.append(wkHead);

    const wkGrid = document.createElement("div");
    wkGrid.className = "sandbox-option-list is-two";

    const workerChoices: { socketActivation: boolean; title: string; badge: string; desc: string }[] = [
      {
        socketActivation: true,
        title: "Socket Activation 按需启动",
        badge: "默认推荐",
        desc: "由 systemd 监听受控套接字，首次请求时拉起 Worker，空闲 300 秒无活跃任务时自动退出以释放宿主机内存（适合 2 GiB 小内存实例）。",
      },
      {
        socketActivation: false,
        title: "常驻 Worker 服务",
        badge: "低延迟",
        desc: "随 stardust.service 启动并常驻后台保持监听；停机、更新或备份恢复时同样自动停止所有活跃容器。",
      },
    ];

    for (const choice of workerChoices) {
      const card = document.createElement("label");
      card.className = "sandbox-option-card";
      if (selectedSocketActivation === choice.socketActivation) card.classList.add("is-selected");

      const top = document.createElement("div");
      top.className = "sandbox-option-top";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "sandbox-worker-mode";
      radio.checked = selectedSocketActivation === choice.socketActivation;
      radio.addEventListener("change", () => {
        selectedSocketActivation = choice.socketActivation;
        renderUninstalledView(data);
      });
      const st = document.createElement("strong");
      st.textContent = choice.title;
      top.append(radio, st, createAttrTag(choice.badge));

      const desc = document.createElement("p");
      desc.className = "context-note";
      desc.textContent = choice.desc;
      card.append(top, desc);
      wkGrid.append(card);
    }
    workerSec.append(wkGrid);
    bodyRootEl.append(workerSec);

    // 4. Install Action Bar & Trust Boundary Note
    const actionSec = document.createElement("section");
    actionSec.className = "context-section sandbox-install-footer";
    const actionRow = document.createElement("div");
    actionRow.className = "sandbox-install-action-row";
    actionRow.append(installBtn, formValidationHint);

    const trustNote = document.createElement("p");
    trustNote.className = "context-note sandbox-trust-note";
    trustNote.textContent =
      "安全边界说明：管理请求经严格结构化校验后写入受限队列，由独立 root 生命周期服务核验正式发布包内脚本所有权并固定 argv 调用；WebUI 确认用于防止误操作，并非独立于 Core 进程之外的额外隔离层。";

    installBtn.addEventListener("click", () => {
      const check = validateInstallFormInput({
        storageMode: selectedStorageMode,
        loopbackSizeGbRaw: loopbackSizeGbInput,
        loopbackConfirmed: loopbackAllocConfirmed,
        storageOptions: options,
      });
      if (!check.valid) {
        pageNotice.show(check.error ?? "安装参数校验未通过。", "error");
        return;
      }
      const payload = check.buildPayload(selectedSocketActivation);
      if (!payload) return;
      void submitSandboxOperation("sandbox-install", payload);
    });

    actionSec.append(actionRow, trustNote);
    bodyRootEl.append(actionSec);
    syncInstallButtonState();

    // Show previous job log if an install or uninstall recently ran
    if (latestJobLog && latestJobLog.bytes > 0) {
      bodyRootEl.append(renderJobLogBox(latestJobLog, "查看最近一次 Sandbox 管理任务日志", true));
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

    const head = document.createElement("div");
    head.className = "context-section-heading";
    const copy = document.createElement("div");
    copy.className = "context-section-copy";
    const h2 = document.createElement("h2");
    h2.textContent = operationTitle(job.operation);
    const p = document.createElement("p");
    p.textContent =
      "任务由系统级 stardust-lifecycle.service 独立执行；离开、关闭或刷新此页面，以及安装途中 Core 平滑重启均不会中断任务或丢失进度。为避免损坏 apt 或磁盘初始化，执行期间不提供强制中断按钮。";
    copy.append(h2, p);
    head.append(copy, createStatusTag("正在执行", "active"));
    sec.append(head);

    const metaKv = createKvGrid(
      [
        { key: "任务 ID", value: job.id || "等待分配…", mono: true },
        { key: "操作类型", value: job.operation, mono: true },
        {
          key: "当前阶段",
          value: SANDBOX_STAGE_LABELS[job.phase] ?? (job.phase || "等待管理服务消费队列…"),
        },
        { key: "开始时间", value: formatDateTimeShort(job.startedAt), mono: true },
      ],
      { columns: 2 },
    );
    sec.append(metaKv);

    // Real deterministic stage checklist (zero fake time-based percentage!)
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

      const badge =
        item.state === "completed"
          ? createStatusTag("已完成", "ok")
          : item.state === "current"
            ? createStatusTag("进行中", "active")
            : item.state === "failed"
              ? createStatusTag("失败", "err")
              : createStatusTag("待执行", "neutral");

      const label = document.createElement("span");
      label.className = "sandbox-stage-label";
      label.textContent = item.label;
      li.append(badge, label);
      stageList.append(li);
    }
    sec.append(stageList);

    const logBox = renderJobLogBox(latestJobLog, "实时任务日志", false);
    sec.append(logBox);
    bodyRootEl.append(sec);

    const newLogEl = bodyRootEl.querySelector<HTMLElement>("[data-sandbox-log-output='true']");
    if (newLogEl) {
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

    // Top two-module Runtime & Disk grid (matching Storage page's industrial sd-runtime-grid!)
    const topGrid = document.createElement("div");
    topGrid.className = "sd-runtime-grid";

    // Left module: Runtime & Verification overview
    const rtMod = document.createElement("section");
    rtMod.className = "sd-runtime-module";
    const rtHead = document.createElement("header");
    rtHead.className = "sd-runtime-head";
    const rtH2 = document.createElement("h2");
    rtH2.textContent = "Sandbox Runtime 状态";
    const rtTone: StatusTagTone =
      caps.status === "available" && verif.status === "passed"
        ? "ok"
        : caps.status === "unavailable"
          ? "err"
          : "warn";
    const rtBadgeText =
      caps.status === "available" && verif.status === "passed"
        ? "已验证就绪"
        : caps.status === "unavailable"
          ? "当前不可用"
          : "受限 / 待实机自检";
    rtHead.append(rtH2, createStatusTag(rtBadgeText, rtTone));

    const rtHero = document.createElement("div");
    rtHero.className = "sd-runtime-hero";
    const rtMetricRow = document.createElement("div");
    rtMetricRow.className = "sd-runtime-metric-row";
    const rtNumWrap = document.createElement("div");
    rtNumWrap.className = "sd-runtime-number";
    const rtPrimary = document.createElement("strong");
    rtPrimary.className = "sd-runtime-primary-num";
    rtPrimary.textContent = caps.podmanInstalled ? `Podman ${caps.podmanVersion ?? "已安装"}` : "Podman 未就绪";
    rtNumWrap.append(rtPrimary);
    const rtCaption = document.createElement("span");
    rtCaption.className = "sd-runtime-caption";
    rtCaption.textContent = caps.ociRuntime ? `Rootless · ${caps.ociRuntime}` : "Rootless OCI";
    rtMetricRow.append(rtNumWrap, rtCaption);
    rtHero.append(rtMetricRow);

    const instances = data.runtime.discoveredInstances ?? [];
    const runningCount = instances.filter((i) => i.state === "running").length;
    const frozenCount = instances.filter((i) => i.state === "frozen").length;
    const instanceSummary =
      instances.length === 0
        ? "0 个受管沙盒容器"
        : `${instances.length} 个受管容器（运行中 ${runningCount} · 已冻结 ${frozenCount}）`;

    const workerStatusText = wb.connected
      ? `已连接 (${wb.socketPath ?? "Unix Socket"}) · ${
          (wb.socketActivation ?? dep.socketActivationEnabled) ? "Socket Activation" : "常驻服务"
        }${wb.versionMatched === false ? " · 版本不一致" : ""}`
      : dep.workerSocketPresent
        ? `套接字就绪（按需激活待连接 · ${ dep.socketActivationEnabled ? "Socket Activation" : "常驻服务" }）`
        : "未连接（建议执行修复 Runtime）";

    const rtKv = createKvGrid([
      {
        key: "Worker 通信桥接",
        value: workerStatusText,
        mono: true,
        ...(!wb.connected && !dep.workerSocketPresent ? { tone: "err" as const } : wb.versionMatched === false ? { tone: "warn" as const } : {}),
      },
      {
        key: "官方基础镜像",
        value:
          caps.baseImagePresent === true
            ? `${caps.baseImageName}（已就绪${caps.baseImageSizeBytes ? ` · ${formatBinaryBytes(caps.baseImageSizeBytes)}` : ""}）`
            : `${caps.baseImageName}（${caps.baseImagePresent === false ? "未构建" : "待检测"}）`,
        mono: true,
        ...(caps.baseImagePresent === false ? { tone: "warn" as const } : {}),
      },
      {
        key: "A–H 实机自检状态",
        value: `${verif.statusLabel}${
          verif.report
            ? `（${verif.report.scenarios.filter((s) => s.passed).length}/${verif.report.scenarios.length} 项 · ${formatDateTimeShort(verif.report.verifiedAt)}）`
            : ""
        }`,
        ...(verif.status === "failed" ? { tone: "err" as const } : verif.status === "stale" ? { tone: "warn" as const } : {}),
      },
      {
        key: "Agent 自动执行能力",
        value: "未开放（S1.2 阶段不开放 Agent Sandbox Tool 与网络映射）",
      },
      {
        key: "当前受管容器数",
        value: instanceSummary,
        mono: true,
      },
    ]);

    rtMod.append(rtHead, rtHero, rtKv);

    // Right module: Runtime Disk Capacity & Protection
    const diskMod = document.createElement("section");
    diskMod.className = "sd-runtime-module";
    const diskHead = document.createElement("header");
    diskHead.className = "sd-runtime-head";
    const diskH2 = document.createElement("h2");
    diskH2.textContent = "Runtime 磁盘容量与保护";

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
      createStatusTag(
        diskProtected
          ? mt.physicalProtectionVerified
            ? "独立物理/预分配保护"
            : "独立卷上限（共享池未核实）"
          : "系统磁盘（无独立卷保护）",
        diskProtected ? (mt.physicalProtectionVerified ? "ok" : "neutral") : "warn",
      ),
    );

    const diskHero = document.createElement("div");
    diskHero.className = "sd-runtime-hero";
    const diskMetricRow = document.createElement("div");
    diskMetricRow.className = "sd-runtime-metric-row";
    const diskNumWrap = document.createElement("div");
    diskNumWrap.className = "sd-runtime-number";
    const diskPrimary = document.createElement("strong");
    diskPrimary.className = "sd-runtime-primary-num";
    diskPrimary.textContent = availBytes !== null ? `${formatBinaryBytes(availBytes)} 可用` : "容量待检测";
    diskNumWrap.append(diskPrimary);
    if (totalBytes !== null) {
      const denom = document.createElement("span");
      denom.className = "sd-runtime-denom";
      denom.textContent = ` / ${formatBinaryBytes(totalBytes)}`;
      diskNumWrap.append(denom);
    }
    const diskCap = document.createElement("span");
    diskCap.className = "sd-runtime-caption";
    diskCap.textContent = mt.fsType ? `${mt.fsType} · ${mt.runtimeRoot}` : mt.runtimeRoot;
    diskMetricRow.append(diskNumWrap, diskCap);
    diskHero.append(
      diskMetricRow,
      createThinBar(usedPct, {
        tone: usedPct >= 90 ? "err" : usedPct >= 80 ? "warn" : "accent",
        extraClass: "is-medium",
      }),
    );

    const diskKv = createKvGrid([
      { key: "当前存储模式", value: storageModeShortLabel(dep.configuredStorageMode) },
      {
        key: "Podman 目录统计占用",
        value: dp.directoryUsageBytes !== null ? formatBinaryBytes(dp.directoryUsageBytes) : "待探测",
        mono: true,
      },
      {
        key: "存储驱动与运行账户",
        value: `${caps.storageDriver ?? "overlay"} · ${dep.runtimeUsername ?? "stardust-sandbox"}${dep.runtimeUid !== null ? ` (UID ${dep.runtimeUid})` : ""}`,
        mono: true,
      },
      {
        key: "底层保护说明",
        value: mt.physicalProtectionNote,
        ...(!diskProtected ? { tone: "warn" as const } : {}),
      },
    ]);

    diskMod.append(diskHead, diskHero, diskKv);
    topGrid.append(rtMod, diskMod);
    bodyRootEl.append(topGrid);

    // Diagnostics alerts (quarantined instances, stale report reasons, failureReasons)
    const quarantined = instances.filter((i) => i.adminInterventionRequired);
    if (quarantined.length > 0 || caps.failureReasons.length > 0 || verif.staleReasons.length > 0) {
      const diagBox = document.createElement("div");
      diagBox.className = "sandbox-diag-list";
      for (const q of quarantined) {
        const p = document.createElement("p");
        p.className = "sd-alert-banner";
        p.dataset.tone = "err";
        p.textContent = `[需管理员处理] 沙盒 ${q.id} 在目录授权变更时未能自动确认停止：${q.adminInterventionReason ?? "请执行修复 Runtime 收敛容器。"}`;
        diagBox.append(p);
      }
      for (const reason of verif.staleReasons) {
        const p = document.createElement("p");
        p.className = "sd-alert-banner";
        p.dataset.tone = "warn";
        p.textContent = `[验证报告已失效] ${reason} 请点击下方「执行实机自检」重新验证当前配置。`;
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

    // Operations Section
    const opSec = document.createElement("section");
    opSec.className = "context-section sandbox-section";
    const opHead = document.createElement("div");
    opHead.className = "context-section-heading";
    const opCopy = document.createElement("div");
    opCopy.className = "context-section-copy";
    const opH2 = document.createElement("h2");
    opH2.textContent = "运行时维护操作";
    const opP = document.createElement("p");
    opP.textContent = "所有特权维护操作均经受控生命周期服务串行执行，与软件更新和备份恢复自动互斥。";
    opCopy.append(opH2, opP);
    opHead.append(opCopy);

    const toolbar = document.createElement("div");
    toolbar.className = "sandbox-maintenance-actions";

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

    const buildImgBtn = document.createElement("button");
    buildImgBtn.type = "button";
    buildImgBtn.className = "setup-secondary";
    buildImgBtn.dataset.sandboxAction = "build-image";
    buildImgBtn.disabled = !canMutate;
    buildImgBtn.textContent = caps.baseImagePresent ? "更新基础镜像" : "构建基础镜像";
    buildImgBtn.addEventListener("click", () => {
      void submitSandboxOperation("sandbox-build-image", { operation: "sandbox-build-image" });
    });

    const selfCheckBtn = document.createElement("button");
    selfCheckBtn.type = "button";
    selfCheckBtn.className = "setup-primary";
    selfCheckBtn.dataset.sandboxAction = "self-check";
    selfCheckBtn.disabled = !canMutate;
    selfCheckBtn.textContent = "执行实机自检";
    selfCheckBtn.addEventListener("click", () => {
      void submitSandboxOperation("sandbox-self-check", { operation: "sandbox-self-check" });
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

    const uninstallBtn = document.createElement("button");
    uninstallBtn.type = "button";
    uninstallBtn.className = "sd-btn-danger";
    uninstallBtn.dataset.sandboxAction = "uninstall";
    uninstallBtn.disabled = !canMutate;
    uninstallBtn.textContent = "卸载 Runtime";
    uninstallBtn.addEventListener("click", openUninstallConfirmModal);

    toolbar.append(reprobeBtn, buildImgBtn, selfCheckBtn, repairBtn, uninstallBtn);
    opSec.append(opHead, toolbar);
    bodyRootEl.append(opSec);

    // Verification Report Section (Scenarios A–H)
    const repSec = document.createElement("section");
    repSec.className = "context-section sandbox-section";
    const repHead = document.createElement("div");
    repHead.className = "context-section-heading";
    const repCopy = document.createElement("div");
    repCopy.className = "context-section-copy";
    const repH2 = document.createElement("h2");
    repH2.textContent = "Linux A–H 实机自检报告";
    const repP = document.createElement("p");
    repP.textContent =
      "验证独立非特权容器环境、资源硬限额、cgroup v2 冻结恢复、只读 Storage 挂载隔离与 Worker 重启持久恢复；报告绑定当前镜像摘要与 Runtime 身份。";
    repCopy.append(repH2, repP);
    repHead.append(
      repCopy,
      createStatusTag(verif.statusLabel, toneForVerificationStatus(verif.status)),
    );
    repSec.append(repHead);

    if (!verif.report) {
      const empty = document.createElement("p");
      empty.className = "sd-empty-note";
      empty.textContent =
        verif.status === "stale"
          ? `历史自检报告未通过来源或配置一致性校验（${verif.staleReasons[0] ?? "已失效"}）。请点击上方「执行实机自检」生成最新真实验证结果。`
          : "尚未执行 Linux A–H 实机容器自检。点击上方「执行实机自检」以 stardust-sandbox 账户运行完整隔离验收。";
      repSec.append(empty);
    } else {
      const rep = verif.report;
      const metaLine = document.createElement("p");
      metaLine.className = "context-note";
      const passedCount = rep.scenarios.filter((s) => s.passed).length;
      metaLine.textContent = `自检时间：${formatDateTimeShort(rep.verifiedAt)} · 汇总：${passedCount}/${rep.scenarios.length} 项通过 · 基础镜像：${rep.baseImage}${rep.podmanVersion ? ` · Podman ${rep.podmanVersion}` : ""}`;
      repSec.append(metaLine);

      const list = document.createElement("div");
      list.className = "sandbox-scenario-list";
      for (const sc of rep.scenarios) {
        const row = document.createElement("div");
        row.className = "sandbox-scenario-row";
        const scStatusTag =
          verif.status === "stale"
            ? createStatusTag(sc.passed ? "历史通过（已失效）" : "历史失败（已失效）", "warn")
            : createStatusTag(sc.passed ? "通过" : "失败", sc.passed ? "ok" : "err");
        row.append(
          scStatusTag,
          createAttrTag(`场景 ${sc.id}`),
          createAttrTag(`${sc.durationMs} ms`),
        );
        const text = document.createElement("span");
        text.className = "context-note";
        text.textContent = `${sc.name} — ${sc.error ? sc.error : sc.summary}`;
        row.append(text);
        list.append(row);
      }
      repSec.append(list);
    }
    bodyRootEl.append(repSec);

    // Collapsible Preflight & Job Log
    bodyRootEl.append(renderPreflightSection(data, true));
    if (latestJobLog && latestJobLog.bytes > 0) {
      bodyRootEl.append(renderJobLogBox(latestJobLog, "查看最近一次部署或维护任务日志", true));
    }
  }

  function openUninstallConfirmModal(): void {
    confirmTitle.textContent = "确认卸载 Sandbox Runtime";
    confirmBody.replaceChildren();
    confirmNotice.reset();

    const p1 = document.createElement("p");
    p1.className = "storage-confirm-copy";
    p1.textContent =
      "卸载操作将首先安全停止并确认所有活跃及冻结中的沙盒容器退出，随后移除 Worker 服务单元、受控 Unix Socket 凭据以及 Storage 目录上的跨账户只读 ACL 授权，并平滑重启 Stardust Core。";

    const p2 = document.createElement("p");
    p2.className = "storage-confirm-copy";
    p2.textContent =
      "数据保护说明：/var/lib/stardust-sandbox 中的持久化运行数据与账户默认完整保留（WebUI 不开放 --purge-data 永久删除）。若存在无法停止的活跃容器，卸载将立即安全中止并保留现有状态。";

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
      const message = err instanceof Error ? err.message : "无法提交 Sandbox 管理请求。";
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
      pageNotice.show("已完成宿主机只读预检与运行时轻量能力检测。", "ok");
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
          (finishedJob && finishedJob.id === pendingSubmittedJob.id && finishedJob.result !== "running"))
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
        pageNotice.show("沙盒部署与运行时状态已刷新。", "ok");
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
      bannerTitle.textContent = "无法读取 Sandbox 管理状态";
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
