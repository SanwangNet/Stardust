import { closeModal, inlineNotice, modalNotice, openModal } from "./modal-ui.js";
import {
  createAttrTag,
  createKvGrid,
  createStatusTag,
  createThinBar,
  type KvItem,
  type StatusTagTone,
} from "./ui-primitives.js";

const SCHEDULER_ROUTE = "/model/sandbox/scheduler";
const BASE_POLL_INTERVAL_MS = 3000;
const MAX_POLL_BACKOFF_MS = 30_000;
const REQUESTS_PAGE_SIZE = 20;

export type SchedulerTopState =
  | "runtime_uninstalled"
  | "scheduler_initializing"
  | "worker_unreachable"
  | "healthy_empty"
  | "degraded_or_quarantined"
  | "healthy";

export type ReclaimLaneUiState = "idle" | "reclaiming" | "locked" | "awaiting_reconcile";

export type MemoryUnavailableReason =
  | "runtime_uninstalled"
  | "scheduler_initializing"
  | "worker_unreachable"
  | "pressure_reclaim_disabled"
  | "idle_no_active_sandboxes"
  | "sampling_pending"
  | "unsupported"
  | "unlimited"
  | "unreadable"
  | "invalid"
  | "stale";

export interface SchedulerPolicyData {
  maxConcurrentRunning: number;
  idleFreezeSeconds: number;
  freezeHibernateSeconds: number;
  memoryPressureReclaimEnabled: boolean;
  updatedAt: string;
}

export interface MemoryBudgetViewData {
  layerIndex: number;
  limitBytes: number;
  remainingBytes: number;
  effectiveUsedBytes: number;
  rawCurrentBytes: number | null;
  reclaimableCacheBytes: number | null;
  reserveBytes: number;
  recoveryBytes: number;
  underPressure: boolean;
}

export interface SchedulerOverviewData {
  serverNowMs: number;
  serverNow: string;
  status: {
    state: SchedulerTopState;
    draining: boolean;
    runtimeConfigured: boolean;
    schedulerInitialized: boolean;
    workerReachable: boolean | null;
    errorCode: string | null;
    message: string | null;
  };
  policy: SchedulerPolicyData;
  policyBounds: {
    defaults: {
      maxConcurrentRunning: number;
      idleFreezeSeconds: number;
      freezeHibernateSeconds: number;
      memoryPressureReclaimEnabled: boolean;
    };
    ranges: {
      maxConcurrentRunning: { min: number; max: number };
      idleFreezeSeconds: { min: number; max: number };
      freezeHibernateSeconds: { min: number; max: number };
    };
    maxConcurrentReclaims: 1;
  };
  slots: {
    maxConcurrentRunning: number;
    occupiedSlots: number;
    availableSlots: number;
    drainingExcessSlots: number;
    queuedRequests: number;
  };
  reclaim: {
    maxConcurrentReclaims: 1;
    occupiedReclaims: number;
    availableReclaims: number;
    state: ReclaimLaneUiState;
    activeReclaim: {
      sandboxId: string;
      reason: "policy_hibernate" | "policy_pressure" | "manual";
      startedAtMs: number;
      startedAt: string;
    } | null;
    reclaimingSandboxId: string | null;
    reclaimReason: "policy_hibernate" | "policy_pressure" | "manual" | null;
    reclaimStartedAtMs: number | null;
    reclaimStartedAt: string | null;
    lastReclaimResult: {
      sandboxId: string;
      action: "hibernate";
      reason: "policy_hibernate" | "policy_pressure" | "manual";
      startedAtMs: number;
      startedAt: string;
      finishedAtMs: number;
      finishedAt: string;
      durationMs: number;
      result: "confirmed" | "failed";
      errorCode: string | null;
      errorMessage: string | null;
      lockedLane: boolean;
    } | null;
    lock: {
      locked: boolean;
      sandboxId: string | null;
      reason: "policy_hibernate" | "policy_pressure" | "manual" | null;
      lockedSinceMs: number | null;
      lockedSince: string | null;
      schedulingState: string | null;
      knownPhysicalState: string | null;
      errorCode: string | null;
      errorMessage: string | null;
    };
    backoff: {
      activeCount: number;
      sandboxes: {
        sandboxId: string;
        failures: number;
        untilMs: number;
        until: string;
        remainingMs: number;
        lastErrorCode: string | null;
      }[];
      runtimeReconcileFailures: number;
      runtimeReconcileBackoffMs: number;
      nextRuntimeReconcileAtMs: number | null;
      nextRuntimeReconcileAt: string | null;
    };
  };
  memory: {
    status: "available" | "unavailable";
    unavailableReason: MemoryUnavailableReason | null;
    pressureState: "normal" | "low_headroom" | "pressure_active" | "pressure_unrelieved" | "unknown";
    sampledAtMs: number | null;
    sampledAt: string | null;
    primaryBudget: MemoryBudgetViewData | null;
    additionalBudgets: MemoryBudgetViewData[];
    events: Record<string, number> | null;
  };
  counts: {
    total: number;
    running: number;
    frozen: number;
    hibernated: number;
    abnormal: number;
    transitioning: number;
  };
  retentionDiagnostics: {
    ephemeralProcessScoped: true;
    lastRetentionAction: {
      sandboxId: string;
      action: "freeze" | "hibernate";
      reason: "policy_idle" | "policy_hibernate" | "policy_pressure";
      startedAtMs: number;
      startedAt: string;
      finishedAtMs: number;
      finishedAt: string;
      result: "confirmed" | "failed";
      errorCode: string | null;
    } | null;
    lastReclaimResult: SchedulerOverviewData["reclaim"]["lastReclaimResult"];
  };
}

export interface SchedulerInstanceItem {
  sandboxId: string;
  starcoreId: string | null;
  displayName: string | null;
  physicalState: string;
  schedulingState: string;
  slotHeld: boolean;
  reclaimLaneHeld: boolean;
  reclaimLocked: boolean;
  reclaimReason: "policy_hibernate" | "policy_pressure" | "manual" | null;
  reclaimStartedAtMs: number | null;
  reclaimStartedAt: string | null;
  activeLeaseCount: number;
  reconfigurationRequired: boolean;
  adminInterventionRequired: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastActivityAtMs: number | null;
  lastActivityAt: string | null;
  idleSinceMs: number | null;
  idleSince: string | null;
  frozenAtMs: number | null;
  frozenAt: string | null;
  hibernatedAtMs: number | null;
  hibernatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  activeTransitions: readonly string[];
  deadlineMs: number | null;
  deadlineKind: "idle_freeze" | "freeze_hibernate" | null;
  reclaimActivity: "none" | "reclaiming" | "waiting_reclaim" | "backoff" | "locked";
  pendingActivationRequestId: string | null;
  allowedActions: {
    freeze: boolean;
    hibernate: boolean;
    wake: boolean;
    start: boolean;
    destroy: boolean;
    blockedReason: string | null;
  };
}

export interface SchedulerInstancesListResponse {
  serverNowMs: number;
  serverNow: string;
  items: SchedulerInstanceItem[];
  total: number;
  limit: number;
  offset: number;
  counts: SchedulerOverviewData["counts"];
}

export interface SchedulerRequestItem {
  queueSeq: number;
  requestId: string;
  sandboxId: string;
  starcoreId: string | null;
  kind: "execute" | "lease" | "slot_ticket" | "lifecycle";
  operation: string;
  durableTicket: boolean;
  schedulerEpoch: string;
  status:
    | "queued"
    | "preparing"
    | "executing"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "interrupted"
    | "unknown_outcome";
  execDispatched: boolean;
  leaseId: string | null;
  queuedAtMs: number;
  queuedAt: string;
  startedAtMs: number | null;
  startedAt: string | null;
  finishedAtMs: number | null;
  finishedAt: string | null;
  failureCode: string | null;
  failureReason: string | null;
  updatedAt: string;
  cancellable: boolean;
}

export interface SchedulerRequestsListResponse {
  serverNowMs: number;
  serverNow: string;
  items: SchedulerRequestItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface SchedulerLeaseItem {
  leaseId: string;
  sandboxId: string;
  requestId: string | null;
  schedulerEpoch: string;
  purpose: string | null;
  status: string;
  acquiredAtMs: number;
  acquiredAt: string;
  releasedAtMs: number | null;
  releasedAt: string | null;
  releaseReason: string | null;
}

export interface SchedulerInstanceDetailData {
  serverNowMs: number;
  serverNow: string;
  instance: SchedulerInstanceItem;
  activeLeases: SchedulerLeaseItem[];
  resourceLimits: {
    source: "inspected" | "baseline_default";
    cpus: number;
    memoryBytes: number;
    memorySwapBytes: number;
    pidsLimit: number;
    shmBytes: number;
    networkMode: "none" | "unknown";
  };
  observedUsage: {
    available: boolean;
    observedAt: string | null;
    memoryUsageBytes: number | null;
    writableLayerBytes: number | null;
    homeVolumeBytes: number | null;
    outputVolumeBytes: number | null;
    oomKilled: boolean | null;
    note: string;
  };
  persistence: {
    persistentFilesystemRetained: boolean;
    rootfsPreservationMode: "base_image" | "committed_rootfs_snapshot" | null;
    dedicatedVolumes: readonly ["/home/agent", "/output"];
    note: string;
  };
  authorization: {
    starcoreId: string | null;
    adminInterventionRequired: boolean;
    reconfigurationRequired: boolean;
    quarantineState: "none" | "quarantined" | "mount_reconfig_pending";
    mounts: readonly {
      directory: string;
      mountPath: string;
      mode: "ro";
    }[];
    reason: string | null;
  };
  recentRequests: SchedulerRequestItem[];
  diagnostics: {
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    reclaimBackoff: {
      sandboxId: string;
      failures: number;
      untilMs: number;
      until: string;
      remainingMs: number;
      lastErrorCode: string | null;
    } | null;
  };
}

export interface SchedulerRequestDetailData {
  serverNowMs: number;
  serverNow: string;
  request: SchedulerRequestItem;
  lease: SchedulerLeaseItem | null;
}

class SchedulerApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "SchedulerApiError";
    this.code = code;
    this.status = status;
  }
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const KiB = 1024;

export function formatBinaryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
  if (bytes >= MiB) {
    const mib = bytes / MiB;
    return `${mib >= 100 ? Math.round(mib) : mib.toFixed(1)} MiB`;
  }
  if (bytes >= KiB) return `${(bytes / KiB).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function formatNonNegativeCountdown(remainingMs: number): string {
  const clampedSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(clampedSeconds / 3600);
  const minutes = Math.floor((clampedSeconds % 3600) / 60);
  const seconds = clampedSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function fmtTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function fmtClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function shortId(id: string): string {
  return id.length > 22 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function topStatusPresentation(status: SchedulerOverviewData["status"]): {
  label: string;
  tone: StatusTagTone;
} {
  switch (status.state) {
    case "runtime_uninstalled":
      return { label: "Runtime 未安装", tone: "neutral" };
    case "scheduler_initializing":
      return { label: "调度器初始化中", tone: "active" };
    case "worker_unreachable":
      return { label: "Worker 暂不可达", tone: "err" };
    case "degraded_or_quarantined":
      return { label: "存在异常或隔离实例", tone: "warn" };
    case "healthy_empty":
      return { label: "调度器正常", tone: "ok" };
    case "healthy":
      return status.draining
        ? { label: "调度器正常 · 自然排空", tone: "active" }
        : { label: "调度器正常", tone: "ok" };
  }
}

function reclaimStatePresentation(state: ReclaimLaneUiState): {
  label: string;
  tone: StatusTagTone;
} {
  switch (state) {
    case "idle":
      return { label: "空闲", tone: "neutral" };
    case "reclaiming":
      return { label: "正在回收", tone: "active" };
    case "locked":
      return { label: "异常锁定", tone: "warn" };
    case "awaiting_reconcile":
      return { label: "等待重新对账", tone: "warn" };
  }
}

function reclaimReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "policy_idle":
      return "空闲到期冻结";
    case "policy_hibernate":
      return "冻结到期休眠";
    case "policy_pressure":
      return "内存压力提前休眠";
    case "manual":
      return "管理员手动触发";
    default:
      return "受控策略";
  }
}

function memoryUnavailableReasonText(reason: MemoryUnavailableReason | null): string {
  switch (reason) {
    case "runtime_uninstalled":
      return "沙盒运行时未安装，环境内存 cgroup 观测未启用。";
    case "scheduler_initializing":
      return "调度器正在初始化，尚未完成环境内存观测采样。";
    case "worker_unreachable":
      return "Sandbox Worker 当前暂不可达，无法确认容器运行与内存预算状态。";
    case "pressure_reclaim_disabled":
      return "已关闭「内存压力回收」策略，当前不采集压力预算。";
    case "idle_no_active_sandboxes":
      return "当前无运行或冻结态沙盒，按需内存压力观测处于待命状态。";
    case "sampling_pending":
      return "正在等待首次 cgroup v2 内存预算采样结果…";
    case "unsupported":
      return "当前宿主进程不在受管 systemd cgroup v2 层级中，内存压力观测不可用。";
    case "unlimited":
      return "当前 cgroup 层级未配置有限内存上限（memory.max / memory.high 均为 max），无法计算有限预算。";
    case "unreadable":
      return "无法读取 cgroup v2 内存控制文件，内存观测不可用。";
    case "invalid":
      return "cgroup v2 内存统计字段格式异常，已安全停用本次压力判断。";
    case "stale":
      return "最近一次内存采样已过期，等待下一周期重新采样。";
    default:
      return "当前无可用的 cgroup v2 环境内存预算观测数据。";
  }
}

function instanceStatePresentation(inst: SchedulerInstanceItem): {
  label: string;
  tone: StatusTagTone;
} {
  if (inst.activeTransitions.includes("revoking")) {
    return { label: "授权撤销隔离中", tone: "warn" };
  }
  if (inst.activeTransitions.includes("reconfiguring")) {
    return { label: "挂载重配置中", tone: "active" };
  }
  switch (inst.schedulingState) {
    case "running":
      return { label: "运行", tone: "ok" };
    case "provisioning":
      return { label: "正在创建", tone: "active" };
    case "activating":
      return { label: "正在唤醒/启动", tone: "active" };
    case "freezing":
      return { label: "正在冻结", tone: "active" };
    case "frozen":
      return { label: "冻结", tone: "neutral" };
    case "stopping":
      return { label: inst.reclaimLaneHeld ? "正在回收停机" : "正在停机", tone: "active" };
    case "hibernated":
      return { label: "休眠", tone: "neutral" };
    case "destroying":
      return { label: "正在销毁", tone: "warn" };
    case "quarantined":
      return { label: "安全隔离", tone: "err" };
    case "degraded_unknown":
      return { label: "状态未知", tone: "warn" };
    default:
      return { label: inst.schedulingState, tone: "neutral" };
  }
}

function physicalStateLabel(state: string): string {
  switch (state) {
    case "running":
      return "运行中（running）";
    case "frozen":
      return "已冻结（frozen / cgroup paused）";
    case "stopped":
      return "已停止（stopped）";
    case "created":
      return "已创建未运行（created）";
    case "absent":
      return "物理不存在（absent）";
    case "error":
      return "运行时异常（error）";
    case "unknown":
      return "状态未知（unknown）";
    default:
      return state;
  }
}

function requestKindOperationLabel(req: SchedulerRequestItem): string {
  if (req.kind === "execute") return "命令执行";
  if (req.kind === "slot_ticket") return "槽位预约票据";
  if (req.kind === "lifecycle") {
    if (req.operation === "create") return "创建实例";
    if (req.operation === "resume") return "申请唤醒";
    if (req.operation === "start") return "申请启动";
    return `生命周期（${req.operation}）`;
  }
  if (req.operation === "lifecycle_resume") return "申请唤醒";
  if (req.operation === "lifecycle_start") return "申请启动";
  return "执行租约";
}

function requestStatusPresentation(status: SchedulerRequestItem["status"]): {
  label: string;
  tone: StatusTagTone;
} {
  switch (status) {
    case "queued":
      return { label: "排队中", tone: "active" };
    case "preparing":
      return { label: "准备环境", tone: "active" };
    case "executing":
      return { label: "执行中", tone: "ok" };
    case "succeeded":
      return { label: "已完成", tone: "ok" };
    case "failed":
      return { label: "失败", tone: "err" };
    case "interrupted":
      return { label: "已中断", tone: "warn" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
    case "unknown_outcome":
      return { label: "结果未知", tone: "warn" };
  }
}

export interface SandboxSchedulerUIHandle {
  refresh: (options?: { manual?: boolean }) => Promise<void>;
  destroy: () => void;
  isPollingActive: () => boolean;
}

export function initializeSandboxSchedulerUI(): SandboxSchedulerUIHandle | undefined {
  const pageSection = document.querySelector<HTMLElement>(`[data-page="${SCHEDULER_ROUTE}"]`);
  if (!pageSection) return undefined;

  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

  const headerRefreshBtn = document.getElementById("sandbox-scheduler-refresh") as HTMLButtonElement | null;
  const feedbackEl = byId("sandbox-scheduler-feedback");
  const pageNotice = inlineNotice(feedbackEl);

  // Overview DOM refs
  const topBadgeWrap = byId("sbx-sched-top-badge");
  const statusNoticeEl = byId("sbx-sched-status-notice");
  const kpiSlotsValue = byId("sbx-kpi-slots-value");
  const kpiSlotsBadge = byId("sbx-kpi-slots-badge");
  const kpiSlotsNote = byId("sbx-kpi-slots-note");
  const kpiQueueValue = byId("sbx-kpi-queue-value");
  const kpiQueueNote = byId("sbx-kpi-queue-note");
  const kpiReclaimValue = byId("sbx-kpi-reclaim-value");
  const kpiReclaimBadge = byId("sbx-kpi-reclaim-badge");
  const kpiReclaimNote = byId("sbx-kpi-reclaim-note");
  const memorySectionEl = byId("sbx-sched-memory-section");
  const countsStripEl = byId("sbx-sched-counts-strip");

  // Instances DOM refs
  const instancesCountEl = byId("sbx-sched-instances-count");
  const instanceFiltersEl = byId("sbx-sched-instance-filters");
  const instancesBodyEl = byId("sbx-sched-instances-body");

  // Policy DOM refs
  const policyForm = byId<HTMLFormElement>("sbx-sched-policy-form");
  const policyDirtyBadge = byId("sbx-policy-dirty-badge");
  const inputMaxRunning = byId<HTMLInputElement>("sbx-policy-max-running");
  const inputIdleFreeze = byId<HTMLInputElement>("sbx-policy-idle-freeze");
  const inputFreezeHibernate = byId<HTMLInputElement>("sbx-policy-freeze-hibernate");
  const inputPressureReclaim = byId<HTMLInputElement>("sbx-policy-pressure-reclaim");
  const pressureReclaimText = byId("sbx-policy-pressure-text");
  const policyFeedbackEl = byId("sbx-policy-feedback");
  const policyResetBtn = byId<HTMLButtonElement>("sbx-policy-reset");
  const policySaveBtn = byId<HTMLButtonElement>("sbx-policy-save");

  // Requests DOM refs
  const retentionSummaryEl = byId("sbx-sched-retention-summary");
  const requestFiltersEl = byId("sbx-sched-request-filters");
  const requestsBodyEl = byId("sbx-sched-requests-body");
  const requestsPaginationEl = byId("sbx-sched-requests-pagination");

  // Dialogs
  const instanceDetailDialog = byId<HTMLDialogElement>("sbx-instance-detail-dialog");
  const instanceDetailTitle = byId("sbx-instance-detail-title");
  const instanceDetailBadge = byId("sbx-instance-detail-badge");
  const instanceDetailSubtitle = byId("sbx-instance-detail-subtitle");
  const instanceDetailFeedback = byId("sbx-instance-detail-feedback");
  const instanceDetailNotice = modalNotice(instanceDetailDialog, instanceDetailFeedback);
  const instanceDetailBody = byId("sbx-instance-detail-body");

  const destroyConfirmDialog = byId<HTMLDialogElement>("sbx-destroy-confirm-dialog");
  const destroyConfirmFeedback = byId("sbx-destroy-confirm-feedback");
  const destroyConfirmNotice = modalNotice(destroyConfirmDialog, destroyConfirmFeedback);
  const destroyConfirmBody = byId("sbx-destroy-confirm-body");

  const requestDetailDialog = byId<HTMLDialogElement>("sbx-request-detail-dialog");
  const requestDetailTitle = byId("sbx-request-detail-title");
  const requestDetailBadge = byId("sbx-request-detail-badge");
  const requestDetailFeedback = byId("sbx-request-detail-feedback");
  const requestDetailNotice = modalNotice(requestDetailDialog, requestDetailFeedback);
  const requestDetailBody = byId("sbx-request-detail-body");

  // Runtime client state
  let cachedControlToken: string | null = null;
  let tokenPromise: Promise<string> | null = null;
  let serverClockOffsetMs = 0;

  let latestOverview: SchedulerOverviewData | null = null;
  let instanceStatusFilter: "all" | "running" | "frozen" | "hibernated" | "abnormal" = "all";
  let requestStatusFilter = "all";
  let requestPageOffset = 0;

  // Policy draft state (never overwritten by background polling while dirty or saving!)
  let serverSavedPolicy: SchedulerPolicyData | null = null;
  let policyDraftDirty = false;
  let policySaving = false;

  // Action busy guards
  const busyInstanceIds = new Set<string>();
  const busyCancelRequestIds = new Set<string>();
  let openDetailSandboxId: string | null = null;
  let openDetailRequestId: string | null = null;
  let detailGeneration = 0;
  let activeInstanceDetailAbort: AbortController | null = null;
  let activeRequestDetailAbort: AbortController | null = null;

  // Lifecycle & polling state
  let disposed = false;
  let routeGeneration = 0;
  let refreshSequence = 0;
  let appliedRefreshSequence = 0;
  let activeRefreshPromise: Promise<void> | null = null;
  let pendingFollowupManual = false;
  let activePollAbort: AbortController | null = null;
  let pollTimerId: number | undefined;
  let countdownTimerId: number | undefined;
  let consecutivePollFailures = 0;

  function isPageActive(): boolean {
    return !disposed && !document.hidden && location.hash.slice(1) === SCHEDULER_ROUTE;
  }

  function estimatedServerNowMs(): number {
    return Date.now() + serverClockOffsetMs;
  }

  function updateServerClockOffset(serverNowMs: number): void {
    if (typeof serverNowMs === "number" && Number.isFinite(serverNowMs)) {
      serverClockOffsetMs = serverNowMs - Date.now();
    }
  }

  async function fetchControlToken(force = false, signal?: AbortSignal): Promise<string> {
    if (!force && cachedControlToken) return cachedControlToken;
    if (!force && tokenPromise) return tokenPromise;
    const combinedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000);
    tokenPromise = fetch("/api/v1/control-session", {
      cache: "no-store",
      signal: combinedSignal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new SchedulerApiError("CONTROL_TOKEN_REQUIRED", res.status, "无法获取管理端会话控制令牌。");
        }
        const data = (await res.json()) as { token?: unknown };
        if (typeof data.token !== "string" || !data.token) {
          throw new SchedulerApiError("CONTROL_TOKEN_REQUIRED", 403, "控制令牌响应无效。");
        }
        cachedControlToken = data.token;
        return data.token;
      })
      .finally(() => {
        tokenPromise = null;
      });
    return tokenPromise;
  }

  async function schedulerApi<T>(
    url: string,
    init: { method?: "GET" | "PUT" | "POST"; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
    retriedToken = false,
  ): Promise<T> {
    const method = init.method ?? "GET";
    const token = await fetchControlToken(retriedToken, init.signal);
    const headers: Record<string, string> = {
      "X-Stardust-Control-Token": token,
    };
    if (method !== "GET" && typeof location !== "undefined" && location.origin) {
      headers.Origin = location.origin;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const timeoutSignal = AbortSignal.timeout(init.timeoutMs ?? 20_000);
    const reqSignal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(url, {
      method,
      cache: "no-store",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: reqSignal,
    });

    if (res.status === 403 && !retriedToken) {
      const probe = (await res.clone().json().catch(() => null)) as { error?: string; code?: string } | null;
      if (!probe || probe.error === "CONTROL_TOKEN_REQUIRED" || probe.code === "CONTROL_TOKEN_REQUIRED") {
        cachedControlToken = null;
        return schedulerApi<T>(url, init, true);
      }
    }

    const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code =
        typeof payload?.code === "string"
          ? payload.code
          : typeof payload?.error === "string"
            ? payload.error
            : `HTTP_${res.status}`;
      const msg =
        typeof payload?.message === "string" && payload.message
          ? payload.message
          : `请求失败（${code}）`;
      throw new SchedulerApiError(code, res.status, msg);
    }
    return payload as T;
  }

  function renderOverview(data: SchedulerOverviewData): void {
    const topPres = topStatusPresentation(data.status);
    topBadgeWrap.replaceChildren(createStatusTag(topPres.label, topPres.tone));

    if (data.status.message) {
      statusNoticeEl.hidden = false;
      statusNoticeEl.dataset.tone = topPres.tone;
      statusNoticeEl.replaceChildren();
      statusNoticeEl.append(makeEl("span", data.status.message));
      if (data.status.state === "runtime_uninstalled") {
        const link = makeEl("a", "前往沙盒运行时部署 →", "text-link sbx-inline-link");
        link.href = "#/model/sandbox";
        statusNoticeEl.append(" ", link);
      }
    } else {
      statusNoticeEl.hidden = true;
      statusNoticeEl.replaceChildren();
    }

    // 1. Business Running Slots (strictly separate from Reclaim Lane!)
    kpiSlotsValue.textContent = `${data.slots.occupiedSlots} / ${data.slots.maxConcurrentRunning}`;
    kpiSlotsBadge.replaceChildren();
    if (data.slots.drainingExcessSlots > 0) {
      kpiSlotsBadge.append(createStatusTag("自然排空", "active"));
      kpiSlotsNote.textContent = `超出配置上限 ${data.slots.drainingExcessSlots}，待现有任务结束后自然回落`;
    } else {
      kpiSlotsNote.textContent = `业务并发槽位 · 当前空闲 ${data.slots.availableSlots}`;
    }

    // 2. Waiting Requests
    kpiQueueValue.textContent = String(data.slots.queuedRequests);
    kpiQueueNote.textContent =
      data.slots.queuedRequests > 0 ? "FIFO 队列等待业务运行槽位" : "当前无排队等待请求";

    // 3. Dedicated Reclaim Lane (`occupied / 1`)
    kpiReclaimValue.textContent = `${data.reclaim.occupiedReclaims} / ${data.reclaim.maxConcurrentReclaims}`;
    const reclaimPres = reclaimStatePresentation(data.reclaim.state);
    kpiReclaimBadge.replaceChildren(createStatusTag(reclaimPres.label, reclaimPres.tone));
    if (data.reclaim.state === "reclaiming" && data.reclaim.activeReclaim) {
      kpiReclaimNote.textContent = `${shortId(data.reclaim.activeReclaim.sandboxId)} · ${reclaimReasonLabel(data.reclaim.activeReclaim.reason)}`;
    } else if (data.reclaim.state === "awaiting_reconcile") {
      kpiReclaimNote.textContent = data.reclaim.lock.sandboxId
        ? `${shortId(data.reclaim.lock.sandboxId)} 物理状态待对账确认`
        : "等待 Runtime 重新对账确认";
    } else if (data.reclaim.state === "locked") {
      kpiReclaimNote.textContent = data.reclaim.lock.sandboxId
        ? `${shortId(data.reclaim.lock.sandboxId)} 异常保守锁定`
        : "通道已保守锁定";
    } else {
      kpiReclaimNote.textContent = "独立受控停机通道（不执行业务命令）";
    }

    // 4. Environment cgroup v2 Memory Budget & Pressure
    renderMemorySection(data.memory);

    // 5. Compact Bottom Instance Counts Strip
    countsStripEl.replaceChildren();
    const appendCount = (label: string, value: number, tone: "normal" | "info" | "warn" = "normal") => {
      const item = makeEl("span", "", `sbx-count-item${tone !== "normal" ? ` is-${tone}` : ""}`);
      const lbl = makeEl("span", label, "sbx-count-label");
      const num = makeEl("strong", String(value), "sandbox-num sbx-count-num");
      item.append(lbl, num);
      countsStripEl.append(item);
    };
    appendCount("运行", data.counts.running);
    appendCount("冻结", data.counts.frozen);
    appendCount("休眠", data.counts.hibernated);
    if (data.counts.transitioning > 0) {
      appendCount("转换中", data.counts.transitioning, "info");
    }
    if (data.counts.abnormal > 0) {
      appendCount("异常 / 隔离", data.counts.abnormal, "warn");
    }
  }

  function renderMemorySection(memory: SchedulerOverviewData["memory"]): void {
    memorySectionEl.replaceChildren();

    const headRow = makeEl("div", "", "sbx-memory-head");
    const titleGroup = makeEl("div", "", "sbx-memory-title-group");
    titleGroup.append(makeEl("span", "环境内存", "sbx-memory-title"));

    if (memory.status === "available" && memory.primaryBudget) {
      const b = memory.primaryBudget;
      if (memory.additionalBudgets.length > 0) {
        titleGroup.append(createAttrTag(`主限制预算层级 #${b.layerIndex}`));
      }
      const valueText = makeEl(
        "strong",
        `${formatBinaryBytes(b.effectiveUsedBytes)} / ${formatBinaryBytes(b.limitBytes)}`,
        "sandbox-num sbx-memory-headline-num",
      );
      headRow.append(titleGroup, valueText);

      const ratioPct = b.limitBytes > 0 ? Math.min(100, Math.max(0, (b.effectiveUsedBytes / b.limitBytes) * 100)) : 0;
      const barTone =
        memory.pressureState === "pressure_unrelieved"
          ? "err"
          : memory.pressureState === "pressure_active" || memory.pressureState === "low_headroom"
            ? "warn"
            : "ok";
      const bar = createThinBar(ratioPct, { tone: barTone });

      const metaRow = makeEl("div", "", "sbx-memory-meta");
      const metaLeft = makeEl("div", "", "sbx-memory-meta-left");
      if (memory.pressureState === "pressure_unrelieved") {
        metaLeft.append(createStatusTag("内存压力未缓解", "err"));
      } else if (memory.pressureState === "pressure_active") {
        metaLeft.append(createStatusTag("内存压力触发回收", "warn"));
      } else if (memory.pressureState === "low_headroom") {
        metaLeft.append(createStatusTag("低于安全预留 · 待二次确认", "active"));
      } else {
        metaLeft.append(createStatusTag("内存压力正常", "ok"));
      }
      metaLeft.append(
        makeEl("span", `可用预算 ${formatBinaryBytes(b.remainingBytes)}`, "sandbox-num sbx-memory-detail"),
      );
      if (b.rawCurrentBytes !== null) {
        const cacheNote =
          b.reclaimableCacheBytes !== null && b.reclaimableCacheBytes > 0
            ? `（扣除可回收缓存 ${formatBinaryBytes(b.reclaimableCacheBytes)} 前原始占用 ${formatBinaryBytes(b.rawCurrentBytes)}）`
            : `（原始 cgroup 占用 ${formatBinaryBytes(b.rawCurrentBytes)}）`;
        metaLeft.append(makeEl("span", cacheNote, "sbx-memory-detail-muted"));
      } else {
        metaLeft.append(makeEl("span", "压力计算有效占用（已扣除可回收缓存）", "sbx-memory-detail-muted"));
      }

      const metaRight = makeEl("div", "", "sbx-memory-meta-right");
      metaRight.append(
        makeEl("span", `安全预留 ${formatBinaryBytes(b.reserveBytes)}`, "sandbox-num sbx-memory-detail"),
      );
      if (memory.sampledAt) {
        metaRight.append(makeEl("span", `采样 ${fmtClock(memory.sampledAt)}`, "sandbox-num sbx-memory-detail-muted"));
      }
      metaRow.append(metaLeft, metaRight);

      memorySectionEl.append(headRow, bar, metaRow);

      if (memory.additionalBudgets.length > 0) {
        const details = makeEl("details", "", "sd-preview-disclosure sbx-ancestor-budgets");
        const summary = makeEl("summary");
        summary.append(
          makeEl("span", "其他祖先 cgroup 预算层级诊断"),
          makeEl("span", `${memory.additionalBudgets.length} 层`, "sd-preview-aux"),
        );
        const body = makeEl("div", "", "sd-preview-disclosure-body sbx-ancestor-list");
        for (const layer of memory.additionalBudgets) {
          const row = makeEl("div", "", "sbx-ancestor-row");
          const left = makeEl("span", `预算层级 #${layer.layerIndex}`, "sbx-ancestor-name");
          const parts = [
            `有效占用 ${formatBinaryBytes(layer.effectiveUsedBytes)} / 上限 ${formatBinaryBytes(layer.limitBytes)}`,
            `可用预算 ${formatBinaryBytes(layer.remainingBytes)}`,
            `安全预留 ${formatBinaryBytes(layer.reserveBytes)}`,
          ];
          if (layer.rawCurrentBytes !== null) {
            parts.push(`原始占用 ${formatBinaryBytes(layer.rawCurrentBytes)}`);
          }
          const right = makeEl("span", parts.join(" · "), "sandbox-num sbx-ancestor-metrics");
          row.append(left, right);
          body.append(row);
        }
        details.append(summary, body);
        memorySectionEl.append(details);
      }
      return;
    }

    // Honest Unavailable View: NEVER show fake 0%, 0 GiB, or normal status!
    const warnReasons = new Set<MemoryUnavailableReason | null>([
      "worker_unreachable",
      "unreadable",
      "invalid",
      "stale",
    ]);
    const tagTone: StatusTagTone = warnReasons.has(memory.unavailableReason) ? "warn" : "neutral";
    headRow.append(titleGroup, createStatusTag("观测不可用", tagTone));

    const reasonText = makeEl("p", memoryUnavailableReasonText(memory.unavailableReason), "sbx-memory-unavailable");
    if (memory.sampledAt) {
      reasonText.append(makeEl("span", `（上次采样：${fmtTimestamp(memory.sampledAt)}）`, "sbx-memory-detail-muted"));
    }
    memorySectionEl.append(headRow, reasonText);
  }

  function buildInstanceActivityCell(inst: SchedulerInstanceItem): HTMLElement {
    const wrap = makeEl("div", "", "sbx-activity-cell");
    const nowMs = estimatedServerNowMs();

    if (
      inst.schedulingState === "quarantined" ||
      inst.schedulingState === "degraded_unknown" ||
      inst.adminInterventionRequired
    ) {
      const reason =
        inst.lastErrorMessage ??
        (inst.adminInterventionRequired
          ? "处于安全隔离锁定状态，禁止普通唤醒或命令执行"
          : "物理容器状态未知，等待运行时对账");
      wrap.append(makeEl("span", reason, "sbx-activity-error"));
      return wrap;
    }

    if (inst.reclaimLocked) {
      wrap.append(
        makeEl(
          "span",
          inst.lastErrorMessage ?? "独立回收通道异常锁定，等待状态对账",
          "sbx-activity-warn",
        ),
      );
      return wrap;
    }

    if (inst.schedulingState === "provisioning") {
      wrap.append(makeEl("span", "正在初始化容器与专属卷…", "sbx-activity-muted"));
      return wrap;
    }
    if (inst.schedulingState === "activating") {
      wrap.append(makeEl("span", "正在恢复业务运行态…", "sbx-activity-muted"));
      return wrap;
    }
    if (inst.schedulingState === "freezing") {
      wrap.append(makeEl("span", "正在执行 cgroup 进程冻结…", "sbx-activity-muted"));
      return wrap;
    }
    if (inst.schedulingState === "stopping") {
      wrap.append(
        makeEl(
          "span",
          inst.reclaimLaneHeld ? "正在回收（受控物理停机中）" : "正在物理停机…",
          "sbx-activity-info",
        ),
      );
      return wrap;
    }
    if (inst.schedulingState === "destroying") {
      wrap.append(makeEl("span", "正在销毁实例与专属卷…", "sbx-activity-warn"));
      return wrap;
    }

    if (inst.schedulingState === "running") {
      if (inst.activeLeaseCount > 0) {
        wrap.append(makeEl("span", `执行租约 ×${inst.activeLeaseCount}`, "sandbox-num sbx-activity-strong"));
      } else if (inst.deadlineMs !== null) {
        const rem = inst.deadlineMs - nowMs;
        const cd = makeEl("span", "", "sandbox-num sbx-countdown");
        cd.dataset.sbxCountdownDeadline = String(inst.deadlineMs);
        cd.dataset.sbxCountdownKind = "idle_freeze";
        cd.textContent =
          rem <= 0
            ? "已达空闲冻结阈值，等待确认"
            : `${formatNonNegativeCountdown(rem)} 后空闲冻结`;
        wrap.append(cd);
      } else {
        wrap.append(makeEl("span", "空闲待命", "sbx-activity-muted"));
      }
      return wrap;
    }

    if (inst.schedulingState === "frozen") {
      if (inst.pendingActivationRequestId) {
        wrap.append(
          makeEl("span", `排队等待唤醒（${shortId(inst.pendingActivationRequestId)}）`, "sbx-activity-info"),
        );
        return wrap;
      }
      if (inst.reclaimActivity === "reclaiming") {
        wrap.append(makeEl("span", "正在回收", "sbx-activity-info"));
        return wrap;
      }
      if (inst.reclaimActivity === "backoff") {
        wrap.append(makeEl("span", "回收失败退避中", "sbx-activity-warn"));
        return wrap;
      }
      if (inst.reclaimActivity === "waiting_reclaim" || (inst.deadlineMs !== null && nowMs >= inst.deadlineMs)) {
        wrap.append(makeEl("span", "等待回收", "sbx-activity-info"));
        return wrap;
      }
      if (inst.deadlineMs !== null) {
        const rem = inst.deadlineMs - nowMs;
        const cd = makeEl("span", `${formatNonNegativeCountdown(rem)} 后自动休眠`, "sandbox-num sbx-countdown");
        cd.dataset.sbxCountdownDeadline = String(inst.deadlineMs);
        cd.dataset.sbxCountdownKind = "freeze_hibernate";
        wrap.append(cd);
        return wrap;
      }
      wrap.append(makeEl("span", "进程内存已冻结保留", "sbx-activity-muted"));
      return wrap;
    }

    if (inst.schedulingState === "hibernated") {
      if (inst.pendingActivationRequestId) {
        wrap.append(
          makeEl("span", `排队等待启动（${shortId(inst.pendingActivationRequestId)}）`, "sbx-activity-info"),
        );
      } else {
        wrap.append(makeEl("span", "持久文件系统已保留", "sbx-activity-muted"));
      }
      return wrap;
    }

    wrap.append(makeEl("span", "—", "sbx-activity-muted"));
    return wrap;
  }

  function tickCountdowns(): void {
    if (!isPageActive()) return;
    const nowMs = estimatedServerNowMs();
    const nodes = Array.from(pageSection!.querySelectorAll<HTMLElement>("[data-sbx-countdown-deadline]"));
    for (const node of nodes) {
      const deadlineMs = Number(node.dataset.sbxCountdownDeadline);
      if (!Number.isFinite(deadlineMs)) continue;
      const kind = node.dataset.sbxCountdownKind;
      const rem = deadlineMs - nowMs;
      if (rem <= 0) {
        node.textContent = kind === "idle_freeze" ? "已达空闲冻结阈值，等待确认" : "等待回收";
      } else {
        node.textContent =
          kind === "idle_freeze"
            ? `${formatNonNegativeCountdown(rem)} 后空闲冻结`
            : `${formatNonNegativeCountdown(rem)} 后自动休眠`;
      }
    }
  }

  function renderInstances(listData: SchedulerInstancesListResponse): void {
    instancesCountEl.textContent = `${listData.counts.total} 个实例`;

    for (const btn of Array.from(instanceFiltersEl.querySelectorAll<HTMLButtonElement>("[data-sbx-inst-filter]"))) {
      const val = btn.dataset.sbxInstFilter;
      const active = val === instanceStatusFilter;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    if (listData.items.length === 0) {
      const emptyText =
        listData.counts.total === 0
          ? "当前没有沙盒实例。实例将在受控任务执行时由调度器自动创建与管理。"
          : "当前筛选状态下没有沙盒实例。";
      instancesBodyEl.replaceChildren(makeEl("p", emptyText, "sbx-empty-state"));
      return;
    }

    const wrap = makeEl("div", "", "sbx-table-wrap");
    const table = makeEl("table", "", "sbx-table");
    const thead = makeEl("thead");
    const headTr = makeEl("tr");
    for (const col of ["实例", "状态", "活动", "操作"]) {
      headTr.append(makeEl("th", col));
    }
    thead.append(headTr);

    const tbody = makeEl("tbody");
    for (const inst of listData.items) {
      const tr = makeEl("tr");
      tr.dataset.sandboxId = inst.sandboxId;

      // Column 1: Name / ID + secondary Starcore
      const tdName = makeEl("td", "", "sbx-cell-identity");
      const primaryBtn = makeEl(
        "button",
        inst.displayName ? `${inst.displayName} (${inst.sandboxId})` : inst.sandboxId,
        "sbx-id-link",
      );
      primaryBtn.type = "button";
      primaryBtn.addEventListener("click", () => {
        void openInstanceDetail(inst.sandboxId);
      });
      const secondary = makeEl(
        "small",
        inst.starcoreId ? `所属星核：${inst.starcoreId}` : "无绑定星核",
        "sbx-sub-meta",
      );
      tdName.append(primaryBtn, secondary);

      // Column 2: Status
      const tdState = makeEl("td", "", "sbx-cell-status");
      const statePres = instanceStatePresentation(inst);
      const stateTags = makeEl("div", "", "sbx-inline-tags");
      stateTags.append(createStatusTag(statePres.label, statePres.tone));
      if (inst.slotHeld) {
        stateTags.append(createAttrTag("占用槽位"));
      }
      if (inst.reclaimLaneHeld) {
        stateTags.append(createAttrTag(inst.reclaimLocked ? "回收锁定" : "回收通道"));
      }
      if (inst.reconfigurationRequired && !inst.adminInterventionRequired) {
        stateTags.append(createAttrTag("挂载待更新"));
      }
      tdState.append(stateTags);

      // Column 3: Activity
      const tdActivity = makeEl("td", "", "sbx-cell-activity");
      tdActivity.append(buildInstanceActivityCell(inst));

      // Column 4: Controlled Actions
      const tdActions = makeEl("td", "", "sbx-cell-actions");
      const actionBar = makeEl("div", "", "sbx-row-actions");
      const isBusy = busyInstanceIds.has(inst.sandboxId);

      const detailBtn = makeEl("button", "详情", "setup-secondary sd-btn-compact");
      detailBtn.type = "button";
      detailBtn.dataset.sbxAction = "detail";
      detailBtn.addEventListener("click", () => {
        void openInstanceDetail(inst.sandboxId);
      });
      actionBar.append(detailBtn);

      const addLifecycleBtn = (
        label: string,
        action: "freeze" | "hibernate" | "wake" | "start",
        enabled: boolean,
      ) => {
        const btn = makeEl("button", label, "setup-secondary sd-btn-compact");
        btn.type = "button";
        btn.dataset.sbxAction = action;
        btn.disabled = isBusy || !enabled;
        if (!enabled && inst.allowedActions.blockedReason) {
          btn.title = inst.allowedActions.blockedReason;
        }
        btn.addEventListener("click", () => {
          void triggerInstanceAction(inst, action);
        });
        actionBar.append(btn);
      };

      if (inst.schedulingState === "running") {
        addLifecycleBtn("手动冻结", "freeze", inst.allowedActions.freeze);
        addLifecycleBtn("转入休眠", "hibernate", inst.allowedActions.hibernate);
      } else if (inst.schedulingState === "frozen") {
        addLifecycleBtn("申请唤醒", "wake", inst.allowedActions.wake);
        addLifecycleBtn("转入休眠", "hibernate", inst.allowedActions.hibernate);
      } else if (inst.schedulingState === "hibernated") {
        addLifecycleBtn("申请启动", "start", inst.allowedActions.start);
      }

      if (inst.schedulingState !== "destroying" && inst.schedulingState !== "destroyed") {
        const destroyBtn = makeEl("button", "销毁", "sd-btn-danger sd-btn-compact");
        destroyBtn.type = "button";
        destroyBtn.dataset.sbxAction = "destroy";
        destroyBtn.disabled = isBusy || !inst.allowedActions.destroy;
        if (!inst.allowedActions.destroy && inst.allowedActions.blockedReason) {
          destroyBtn.title = inst.allowedActions.blockedReason;
        }
        destroyBtn.addEventListener("click", () => {
          openDestroyConfirmationModal(inst);
        });
        actionBar.append(destroyBtn);
      }

      tdActions.append(actionBar);
      tr.append(tdName, tdState, tdActivity, tdActions);
      tbody.append(tr);
    }

    table.append(thead, tbody);
    wrap.append(table);
    instancesBodyEl.replaceChildren(wrap);
  }

  function syncPolicyInputsFromServer(data: SchedulerOverviewData): void {
    serverSavedPolicy = { ...data.policy };
    const ranges = data.policyBounds.ranges;
    inputMaxRunning.min = String(ranges.maxConcurrentRunning.min);
    inputMaxRunning.max = String(ranges.maxConcurrentRunning.max);
    inputIdleFreeze.min = String(ranges.idleFreezeSeconds.min);
    inputIdleFreeze.max = String(ranges.idleFreezeSeconds.max);
    inputFreezeHibernate.min = String(ranges.freezeHibernateSeconds.min);
    inputFreezeHibernate.max = String(ranges.freezeHibernateSeconds.max);

    // CRITICAL: Never overwrite user's unsaved form draft during background polling!
    if (policyDraftDirty || policySaving) {
      return;
    }

    inputMaxRunning.value = String(data.policy.maxConcurrentRunning);
    inputIdleFreeze.value = String(data.policy.idleFreezeSeconds);
    inputFreezeHibernate.value = String(data.policy.freezeHibernateSeconds);
    inputPressureReclaim.checked = data.policy.memoryPressureReclaimEnabled;
    pressureReclaimText.textContent = data.policy.memoryPressureReclaimEnabled ? "已启用" : "已关闭";
    policyDirtyBadge.hidden = true;
  }

  function setPolicyFeedback(msg: string, tone: "none" | "ok" | "warn" | "err" = "none"): void {
    policyFeedbackEl.textContent = msg;
    if (tone === "none" || !msg) {
      delete policyFeedbackEl.dataset.tone;
    } else {
      policyFeedbackEl.dataset.tone = tone;
    }
  }

  function markPolicyDraftEdited(customNote?: string): void {
    pressureReclaimText.textContent = inputPressureReclaim.checked ? "已启用" : "已关闭";
    if (!serverSavedPolicy) {
      policyDraftDirty = true;
    } else {
      const same =
        inputMaxRunning.value.trim() === String(serverSavedPolicy.maxConcurrentRunning) &&
        inputIdleFreeze.value.trim() === String(serverSavedPolicy.idleFreezeSeconds) &&
        inputFreezeHibernate.value.trim() === String(serverSavedPolicy.freezeHibernateSeconds) &&
        inputPressureReclaim.checked === serverSavedPolicy.memoryPressureReclaimEnabled;
      policyDraftDirty = Boolean(customNote) || !same;
    }
    policyDirtyBadge.hidden = !policyDraftDirty;
    if (customNote) {
      setPolicyFeedback(customNote, "warn");
    } else if (policyDraftDirty) {
      setPolicyFeedback("存在未保存的策略草稿，点击「保存」后立即生效。", "warn");
    } else {
      setPolicyFeedback("");
    }
  }

  for (const inp of [inputMaxRunning, inputIdleFreeze, inputFreezeHibernate]) {
    inp.addEventListener("input", () => markPolicyDraftEdited());
  }
  inputPressureReclaim.addEventListener("change", () => markPolicyDraftEdited());

  policyResetBtn.addEventListener("click", () => {
    if (policySaving) return;
    const defaults = latestOverview?.policyBounds.defaults ?? {
      maxConcurrentRunning: 1,
      idleFreezeSeconds: 180,
      freezeHibernateSeconds: 600,
      memoryPressureReclaimEnabled: true,
    };
    inputMaxRunning.value = String(defaults.maxConcurrentRunning);
    inputIdleFreeze.value = String(defaults.idleFreezeSeconds);
    inputFreezeHibernate.value = String(defaults.freezeHibernateSeconds);
    inputPressureReclaim.checked = defaults.memoryPressureReclaimEnabled;
    // Always protect draft after clicking "恢复默认" until user explicitly clicks "保存" or leaves
    policyDraftDirty = true;
    pressureReclaimText.textContent = defaults.memoryPressureReclaimEnabled ? "已启用" : "已关闭";
    policyDirtyBadge.hidden = false;
    setPolicyFeedback("已恢复为默认策略草稿，请点击「保存」以应用。", "warn");
  });

  policyForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (policySaving) return;

    const ranges = latestOverview?.policyBounds.ranges ?? {
      maxConcurrentRunning: { min: 1, max: 64 },
      idleFreezeSeconds: { min: 10, max: 86_400 },
      freezeHibernateSeconds: { min: 30, max: 604_800 },
    };

    const parseField = (raw: string, label: string, min: number, max: number): number | null => {
      const trimmed = raw.trim();
      if (!/^-?\d+$/.test(trimmed)) {
        setPolicyFeedback(`${label}必须为 ${min}～${max} 之间的整数。`, "err");
        return null;
      }
      const val = Number(trimmed);
      if (!Number.isSafeInteger(val) || val < min || val > max) {
        setPolicyFeedback(`${label}超出允许范围（${min}～${max}）。`, "err");
        return null;
      }
      return val;
    };

    const maxConcurrentRunning = parseField(
      inputMaxRunning.value,
      "最大运行槽位",
      ranges.maxConcurrentRunning.min,
      ranges.maxConcurrentRunning.max,
    );
    if (maxConcurrentRunning === null) return;

    const idleFreezeSeconds = parseField(
      inputIdleFreeze.value,
      "空闲冻结时间",
      ranges.idleFreezeSeconds.min,
      ranges.idleFreezeSeconds.max,
    );
    if (idleFreezeSeconds === null) return;

    const freezeHibernateSeconds = parseField(
      inputFreezeHibernate.value,
      "冻结后休眠时间",
      ranges.freezeHibernateSeconds.min,
      ranges.freezeHibernateSeconds.max,
    );
    if (freezeHibernateSeconds === null) return;

    const memoryPressureReclaimEnabled = inputPressureReclaim.checked;

    policySaving = true;
    policySaveBtn.disabled = true;
    policyResetBtn.disabled = true;
    policySaveBtn.textContent = "保存中…";
    setPolicyFeedback("正在保存调度策略…");

    void schedulerApi<{ policy: SchedulerPolicyData; draining: boolean }>(
      "/api/v1/sandbox/scheduler/policy",
      {
        method: "PUT",
        body: {
          maxConcurrentRunning,
          idleFreezeSeconds,
          freezeHibernateSeconds,
          memoryPressureReclaimEnabled,
        },
      },
    )
      .then(async (res) => {
        serverSavedPolicy = { ...res.policy };
        policyDraftDirty = false;
        policyDirtyBadge.hidden = true;
        setPolicyFeedback(
          res.draining
            ? "调度策略已保存生效；当前超出新并发上限的运行槽位将自然排空。"
            : "调度策略已保存并立即生效。",
          "ok",
        );
        await refresh({ manual: true });
      })
      .catch((err: unknown) => {
        setPolicyFeedback(err instanceof Error ? err.message : "保存调度策略失败。", "err");
      })
      .finally(() => {
        policySaving = false;
        policySaveBtn.disabled = false;
        policyResetBtn.disabled = false;
        policySaveBtn.textContent = "保存";
      });
  });

  function renderRetentionSummary(data: SchedulerOverviewData): void {
    retentionSummaryEl.replaceChildren();
    const strip = makeEl("div", "", "sbx-retention-box");

    const titleLine = makeEl("div", "", "sbx-retention-head");
    titleLine.append(
      makeEl("span", "最近自动回收与退避诊断", "sbx-retention-title"),
      makeEl("small", "当前进程内存摘要（非全量历史，持久化日志见运行日志）", "sbx-retention-scope"),
    );

    const contentLine = makeEl("div", "", "sbx-retention-items");
    const lastReclaim = data.retentionDiagnostics.lastReclaimResult;
    const lastAct = data.retentionDiagnostics.lastRetentionAction;

    if (lastReclaim) {
      const outcomeText = lastReclaim.result === "confirmed" ? "物理停机已确认" : `失败（${lastReclaim.errorCode ?? "未知"}）`;
      contentLine.append(
        makeEl(
          "span",
          `最近休眠回收：${lastReclaim.sandboxId} · ${reclaimReasonLabel(lastReclaim.reason)} · ${outcomeText} · ${fmtTimestamp(lastReclaim.finishedAt)}`,
          "sbx-retention-item",
        ),
      );
    } else if (lastAct) {
      const actLabel = lastAct.action === "freeze" ? "自动冻结" : "自动休眠";
      const outcomeText = lastAct.result === "confirmed" ? "已确认" : `失败（${lastAct.errorCode ?? "未知"}）`;
      contentLine.append(
        makeEl(
          "span",
          `最近自动动作：${lastAct.sandboxId} · ${actLabel}（${reclaimReasonLabel(lastAct.reason)}） · ${outcomeText} · ${fmtTimestamp(lastAct.finishedAt)}`,
          "sbx-retention-item",
        ),
      );
    } else {
      contentLine.append(makeEl("span", "当前进程启动以来暂无自动冻结或休眠回收动作记录。", "sbx-retention-muted"));
    }

    const backoff = data.reclaim.backoff;
    if (backoff.sandboxes.length > 0 || backoff.nextRuntimeReconcileAt) {
      const parts: string[] = [];
      for (const item of backoff.sandboxes) {
        parts.push(
          `${item.sandboxId} 连续失败 ${item.failures} 次（退避剩余 ${formatNonNegativeCountdown(item.remainingMs)}）`,
        );
      }
      if (backoff.nextRuntimeReconcileAt) {
        parts.push(`Runtime 对账退避至 ${fmtClock(backoff.nextRuntimeReconcileAt)}`);
      }
      contentLine.append(makeEl("span", `退避状态：${parts.join("；")}`, "sbx-retention-warn"));
    }

    strip.append(titleLine, contentLine);
    retentionSummaryEl.append(strip);
  }

  function renderRequests(listData: SchedulerRequestsListResponse): void {
    for (const btn of Array.from(requestFiltersEl.querySelectorAll<HTMLButtonElement>("[data-sbx-req-filter]"))) {
      const val = btn.dataset.sbxReqFilter;
      const active = val === requestStatusFilter;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    if (listData.items.length === 0) {
      requestsBodyEl.replaceChildren(
        makeEl(
          "p",
          requestStatusFilter === "all" ? "暂无调度请求记录。" : "当前筛选状态下没有调度请求记录。",
          "sbx-empty-state",
        ),
      );
      requestsPaginationEl.hidden = true;
      requestsPaginationEl.replaceChildren();
      return;
    }

    const wrap = makeEl("div", "", "sbx-table-wrap");
    const table = makeEl("table", "", "sbx-table");
    const thead = makeEl("thead");
    const headTr = makeEl("tr");
    for (const col of ["请求 ID", "关联沙盒", "请求类型", "状态", "排队时间", "开始 / 完成时间", "说明与操作"]) {
      headTr.append(makeEl("th", col));
    }
    thead.append(headTr);

    const tbody = makeEl("tbody");
    for (const req of listData.items) {
      const tr = makeEl("tr");
      tr.dataset.requestId = req.requestId;

      const tdId = makeEl("td", "", "sbx-cell-mono sbx-cell-nowrap");
      const idBtn = makeEl("button", shortId(req.requestId), "sbx-id-link sandbox-num");
      idBtn.type = "button";
      idBtn.title = req.requestId;
      idBtn.addEventListener("click", () => {
        void openRequestDetail(req.requestId);
      });
      tdId.append(idBtn);

      const tdSbx = makeEl("td", "", "sbx-cell-mono sbx-cell-nowrap");
      tdSbx.append(makeEl("span", req.sandboxId, "sandbox-num"));
      if (req.starcoreId) {
        tdSbx.append(makeEl("small", req.starcoreId, "sbx-sub-meta"));
      }

      const tdKind = makeEl("td", requestKindOperationLabel(req), "sbx-cell-nowrap");

      const tdStatus = makeEl("td", "", "sbx-cell-nowrap");
      const stPres = requestStatusPresentation(req.status);
      tdStatus.append(createStatusTag(stPres.label, stPres.tone));

      const tdQueued = makeEl("td", fmtTimestamp(req.queuedAt), "sandbox-num sbx-cell-time");

      const tdTiming = makeEl("td", "", "sandbox-num sbx-cell-time");
      const startStr = req.startedAt ? fmtClock(req.startedAt) : "—";
      const finishStr = req.finishedAt ? fmtClock(req.finishedAt) : req.status === "executing" || req.status === "preparing" ? "进行中" : "—";
      tdTiming.textContent = `${startStr} / ${finishStr}`;

      const tdReasonActions = makeEl("td", "", "sbx-cell-reason-actions");
      if (req.status === "unknown_outcome") {
        tdReasonActions.append(
          makeEl("span", req.failureReason ?? "服务重启前命令已下发，结果未知（禁止自动重放）", "sbx-reason-warn"),
        );
      } else if (req.failureReason || req.failureCode) {
        tdReasonActions.append(
          makeEl("span", req.failureReason ?? req.failureCode ?? "", "sbx-reason-err"),
        );
      }

      const actWrap = makeEl("div", "", "sbx-row-actions");
      const detailBtn = makeEl("button", "详情", "setup-secondary sd-btn-compact");
      detailBtn.type = "button";
      detailBtn.dataset.sbxReqAction = "detail";
      detailBtn.addEventListener("click", () => {
        void openRequestDetail(req.requestId);
      });
      actWrap.append(detailBtn);

      // Only queued requests get a cancel action; unknown_outcome NEVER gets auto-replay!
      if (req.status === "queued" && req.cancellable) {
        const cancelling = busyCancelRequestIds.has(req.requestId);
        const cancelBtn = makeEl("button", cancelling ? "取消中…" : "取消", "sd-btn-danger sd-btn-compact");
        cancelBtn.type = "button";
        cancelBtn.dataset.sbxReqAction = "cancel";
        cancelBtn.disabled = cancelling;
        cancelBtn.addEventListener("click", () => {
          void cancelQueuedRequest(req.requestId);
        });
        actWrap.append(cancelBtn);
      }

      tdReasonActions.append(actWrap);
      tr.append(tdId, tdSbx, tdKind, tdStatus, tdQueued, tdTiming, tdReasonActions);
      tbody.append(tr);
    }

    table.append(thead, tbody);
    wrap.append(table);
    requestsBodyEl.replaceChildren(wrap);

    // Bounded Pagination
    const totalPages = Math.max(1, Math.ceil(listData.total / listData.limit));
    const currentPage = Math.floor(listData.offset / listData.limit) + 1;
    if (listData.total <= listData.limit && listData.offset === 0) {
      requestsPaginationEl.hidden = true;
      requestsPaginationEl.replaceChildren();
    } else {
      requestsPaginationEl.hidden = false;
      const summary = makeEl(
        "span",
        `共 ${listData.total} 条记录 · 第 ${currentPage} / ${totalPages} 页`,
        "sandbox-num sbx-page-info",
      );
      const controls = makeEl("div", "", "sbx-page-btns");
      const prevBtn = makeEl("button", "上一页", "setup-secondary sd-btn-compact");
      prevBtn.type = "button";
      prevBtn.disabled = listData.offset <= 0;
      prevBtn.addEventListener("click", () => {
        requestPageOffset = Math.max(0, requestPageOffset - REQUESTS_PAGE_SIZE);
        void refresh({ manual: true });
      });

      const nextBtn = makeEl("button", "下一页", "setup-secondary sd-btn-compact");
      nextBtn.type = "button";
      nextBtn.disabled = listData.offset + listData.limit >= listData.total;
      nextBtn.addEventListener("click", () => {
        requestPageOffset += REQUESTS_PAGE_SIZE;
        void refresh({ manual: true });
      });

      controls.append(prevBtn, nextBtn);
      requestsPaginationEl.replaceChildren(summary, controls);
    }
  }

  async function triggerInstanceAction(
    inst: SchedulerInstanceItem,
    action: "freeze" | "hibernate" | "wake" | "start",
  ): Promise<void> {
    if (busyInstanceIds.has(inst.sandboxId)) return;
    busyInstanceIds.add(inst.sandboxId);
    try {
      const res = await schedulerApi<{
        completed: boolean;
        queued: boolean;
        requestId?: string;
      }>(`/api/v1/sandbox/scheduler/instances/${encodeURIComponent(inst.sandboxId)}/actions`, {
        method: "POST",
        body: { action },
      });
      if (res.queued && res.requestId) {
        pageNotice.show(
          `已按 FIFO 顺序提交${action === "wake" ? "唤醒" : "启动"}请求（${res.requestId}），可在下方「调度请求与记录」跟踪进度。`,
          "ok",
        );
      } else {
        const label = action === "freeze" ? "手动冻结" : "转入休眠";
        pageNotice.show(`沙盒 ${inst.sandboxId} 已完成${label}。`, "ok");
      }
      await refresh({ manual: true });
    } catch (err) {
      pageNotice.show(err instanceof Error ? err.message : "沙盒调度操作失败。", "error");
      await refresh({ manual: true }).catch(() => {});
    } finally {
      busyInstanceIds.delete(inst.sandboxId);
    }
  }

  function openDestroyConfirmationModal(inst: SchedulerInstanceItem): void {
    destroyConfirmNotice.reset();
    destroyConfirmBody.replaceChildren();

    const intro = makeEl(
      "p",
      `即将销毁沙盒实例 ${inst.displayName ? `${inst.displayName}（${inst.sandboxId}）` : inst.sandboxId}。`,
      "sbx-destroy-lead",
    );

    const warnBox = makeEl("div", "", "sbx-destroy-warning");
    warnBox.append(
      makeEl(
        "p",
        "不可恢复操作提示：销毁将永久删除该实例的持久化文件系统、容器内已安装的软件包与依赖，以及 /home/agent 与 /output 专属持久数据卷，删除后不能恢复。",
      ),
      makeEl(
        "p",
        "安全边界说明：Storage 中的共享目录、星核授权目录及源文件不会被删除。",
        "sbx-destroy-safe-note",
      ),
    );

    const foot = makeEl("div", "", "context-dialog-foot");
    const cancelBtn = makeEl("button", "取消", "setup-secondary");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => closeModal(destroyConfirmDialog));

    const confirmBtn = makeEl("button", "确认销毁实例", "sd-btn-danger");
    confirmBtn.type = "button";
    confirmBtn.dataset.sbxConfirmDestroy = inst.sandboxId;
    confirmBtn.addEventListener("click", async () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.textContent = "正在销毁…";
      busyInstanceIds.add(inst.sandboxId);
      try {
        await schedulerApi(`/api/v1/sandbox/scheduler/instances/${encodeURIComponent(inst.sandboxId)}/actions`, {
          method: "POST",
          body: { action: "destroy" },
          timeoutMs: 35_000,
        });
        closeModal(destroyConfirmDialog);
        if (instanceDetailDialog.open && openDetailSandboxId === inst.sandboxId) {
          closeModal(instanceDetailDialog);
          openDetailSandboxId = null;
        }
        pageNotice.show(`沙盒实例 ${inst.sandboxId} 已销毁（共享 Storage 目录未受影响）。`, "ok");
        await refresh({ manual: true });
      } catch (err) {
        destroyConfirmNotice.show(err instanceof Error ? err.message : "销毁沙盒实例失败。", "error");
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        confirmBtn.textContent = "确认销毁实例";
      } finally {
        busyInstanceIds.delete(inst.sandboxId);
      }
    });

    foot.append(cancelBtn, confirmBtn);
    destroyConfirmBody.append(intro, warnBox, foot);
    openModal(destroyConfirmDialog);
  }

  async function cancelQueuedRequest(requestId: string): Promise<void> {
    if (busyCancelRequestIds.has(requestId)) return;
    busyCancelRequestIds.add(requestId);
    try {
      const res = await schedulerApi<{ cancelled: boolean; request: SchedulerRequestItem }>(
        `/api/v1/sandbox/scheduler/requests/${encodeURIComponent(requestId)}/cancel`,
        {
          method: "POST",
          body: {},
        },
      );
      if (res.cancelled && res.request.status === "cancelled") {
        pageNotice.show(`排队请求 ${requestId} 已取消。`, "ok");
      } else {
        pageNotice.show(`请求 ${requestId} 当前真实状态为 ${res.request.status}。`, "ok");
      }
    } catch (err) {
      pageNotice.show(err instanceof Error ? err.message : "取消排队请求失败。", "error");
    } finally {
      busyCancelRequestIds.delete(requestId);
      await refresh({ manual: true }).catch(() => {});
    }
  }

  async function openInstanceDetail(sandboxId: string, silentRefresh = false): Promise<void> {
    activeInstanceDetailAbort?.abort();
    const detailAbort = new AbortController();
    activeInstanceDetailAbort = detailAbort;
    openDetailSandboxId = sandboxId;
    const gen = ++detailGeneration;
    if (!silentRefresh) {
      instanceDetailTitle.textContent = sandboxId;
      instanceDetailBadge.replaceChildren();
      instanceDetailSubtitle.hidden = true;
      instanceDetailNotice.show("正在读取实例详情…");
      instanceDetailBody.replaceChildren();
      openModal(instanceDetailDialog);
    }

    try {
      const detail = await schedulerApi<SchedulerInstanceDetailData>(
        `/api/v1/sandbox/scheduler/instances/${encodeURIComponent(sandboxId)}`,
        { signal: detailAbort.signal },
      );
      if (
        disposed ||
        detailAbort.signal.aborted ||
        gen !== detailGeneration ||
        !instanceDetailDialog.open ||
        openDetailSandboxId !== sandboxId
      ) {
        return;
      }
      updateServerClockOffset(detail.serverNowMs);
      instanceDetailNotice.reset();

      const inst = detail.instance;
      instanceDetailTitle.textContent = inst.displayName ? `${inst.displayName} (${inst.sandboxId})` : inst.sandboxId;
      const pres = instanceStatePresentation(inst);
      instanceDetailBadge.replaceChildren(createStatusTag(pres.label, pres.tone));
      instanceDetailSubtitle.textContent = inst.starcoreId
        ? `所属星核：${inst.starcoreId} · 创建于 ${fmtTimestamp(inst.createdAt)}`
        : `无绑定星核 · 创建于 ${fmtTimestamp(inst.createdAt)}`;
      instanceDetailSubtitle.hidden = false;

      const sections: HTMLElement[] = [];
      const addSection = (heading: string, content: HTMLElement) => {
        const sec = makeEl("section", "", "sbx-detail-section");
        sec.append(makeEl("h3", heading, "sbx-detail-heading"), content);
        sections.push(sec);
      };

      // 1. Scheduling & Lifecycle State
      const stateKv: KvItem[] = [
        { key: "沙盒 ID", value: inst.sandboxId, mono: true },
        { key: "显示名称", value: inst.displayName ?? "未设置" },
        { key: "所属星核", value: inst.starcoreId ?? "未绑定", mono: Boolean(inst.starcoreId) },
        { key: "调度状态", value: pres.label },
        { key: "物理容器状态", value: physicalStateLabel(inst.physicalState), mono: true },
        { key: "业务运行槽位", value: inst.slotHeld ? "占用中（1）" : "未占用" },
        {
          key: "独立回收通道",
          value: inst.reclaimLocked
            ? "异常保守锁定（1 / 1）"
            : inst.reclaimLaneHeld
              ? `占用回收中（${reclaimReasonLabel(inst.reclaimReason)}）`
              : "未占用",
          ...(inst.reclaimLocked ? { tone: "warn" as const } : {}),
        },
        { key: "当前有效租约", value: `${inst.activeLeaseCount} 个`, mono: true },
        { key: "最近活动时间", value: fmtTimestamp(inst.lastActivityAt), mono: true },
        { key: "空闲起始时间", value: fmtTimestamp(inst.idleSince), mono: true },
        { key: "冻结时间", value: fmtTimestamp(inst.frozenAt), mono: true },
        { key: "休眠时间", value: fmtTimestamp(inst.hibernatedAt), mono: true },
      ];
      addSection("状态与槽位占用", createKvGrid(stateKv));

      // 2. Configured Resource Limits vs Observed Resource Usage (strictly distinguished!)
      const lim = detail.resourceLimits;
      const limitKv: KvItem[] = [
        {
          key: "配额数据来源",
          value: lim.source === "inspected" ? "容器实际核验配置" : "S1 / S2 基线默认配额（未触发额外容器探测）",
        },
        { key: "CPU 配额上限", value: `${lim.cpus} vCPU`, mono: true },
        {
          key: "内存硬上限",
          value: `${formatBinaryBytes(lim.memoryBytes)}（Swap 禁用：${formatBinaryBytes(lim.memorySwapBytes)}）`,
          mono: true,
        },
        { key: "进程数上限 (PIDs)", value: String(lim.pidsLimit), mono: true },
        { key: "/dev/shm 容量上限", value: formatBinaryBytes(lim.shmBytes), mono: true },
        { key: "网络访问边界", value: lim.networkMode === "none" ? "完全禁用网络（none）" : "未知", mono: true },
      ];
      addSection("资源配额限制（配置上限）", createKvGrid(limitKv));

      const obs = detail.observedUsage;
      const obsWrap = makeEl("div", "", "sbx-detail-stack");
      if (obs.available) {
        const obsKv: KvItem[] = [
          {
            key: "最近核验内存占用",
            value: obs.memoryUsageBytes !== null ? formatBinaryBytes(obs.memoryUsageBytes) : "未采样（容器已休眠或未记录）",
            mono: obs.memoryUsageBytes !== null,
          },
          {
            key: "/home/agent 卷观测",
            value: obs.homeVolumeBytes !== null ? formatBinaryBytes(obs.homeVolumeBytes) : "未采集",
            mono: obs.homeVolumeBytes !== null,
          },
          {
            key: "/output 卷观测",
            value: obs.outputVolumeBytes !== null ? formatBinaryBytes(obs.outputVolumeBytes) : "未采集",
            mono: obs.outputVolumeBytes !== null,
          },
          {
            key: "可写层观测",
            value: obs.writableLayerBytes !== null ? formatBinaryBytes(obs.writableLayerBytes) : "未采集",
            mono: obs.writableLayerBytes !== null,
          },
          { key: "OOM 终止标记", value: obs.oomKilled ? "曾触发 OOM" : "未触发", ...(obs.oomKilled ? { tone: "err" as const } : {}) },
          { key: "快照时间", value: fmtTimestamp(obs.observedAt), mono: true },
        ];
        obsWrap.append(createKvGrid(obsKv));
      }
      obsWrap.append(makeEl("p", obs.note, "sbx-detail-note"));
      addSection("实际资源占用观测", obsWrap);

      // 3. Persistent Filesystem & Storage Authorization / Quarantine
      const persistAuthKv: KvItem[] = [
        {
          key: "持久文件系统状态",
          value: detail.persistence.persistentFilesystemRetained ? "已保留（/home/agent 与 /output 持久卷存在）" : "已销毁",
        },
        {
          key: "根文件系统保留模式",
          value:
            detail.persistence.rootfsPreservationMode === "committed_rootfs_snapshot"
              ? "已提交根文件系统快照"
              : detail.persistence.rootfsPreservationMode === "base_image"
                ? "基础镜像与容器可写层"
                : "按容器生命周期保留",
        },
        {
          key: "授权与隔离状态",
          value:
            detail.authorization.quarantineState === "quarantined"
              ? "安全隔离锁定（需管理员介入）"
              : detail.authorization.quarantineState === "mount_reconfig_pending"
                ? "只读挂载待下次启动前重配置收敛"
                : "正常",
          ...(detail.authorization.quarantineState === "quarantined"
            ? { tone: "err" as const }
            : detail.authorization.quarantineState === "mount_reconfig_pending"
              ? { tone: "warn" as const }
              : {}),
        },
      ];
      if (detail.authorization.reason) {
        persistAuthKv.push({ key: "授权/隔离说明", value: detail.authorization.reason, tone: "warn" });
      }
      const persistWrap = makeEl("div", "", "sbx-detail-stack");
      persistWrap.append(createKvGrid(persistAuthKv));
      if (detail.authorization.mounts.length > 0) {
        const mountList = makeEl("div", "", "sbx-mount-list");
        for (const m of detail.authorization.mounts) {
          mountList.append(
            makeEl("div", `只读挂载：Storage/${m.directory} → ${m.mountPath} (${m.mode})`, "sandbox-num sbx-mount-item"),
          );
        }
        persistWrap.append(mountList);
      }
      addSection("持久化与只读授权边界", persistWrap);

      // 4. Active Execution Leases
      if (detail.activeLeases.length === 0) {
        addSection("当前有效执行租约", makeEl("p", "当前无有效执行租约。", "sbx-detail-note"));
      } else {
        const leaseList = makeEl("div", "", "sbx-mini-list");
        for (const lease of detail.activeLeases) {
          leaseList.append(
            makeEl(
              "div",
              `${lease.leaseId} · 用途：${lease.purpose ?? "lease"} · 签发于 ${fmtTimestamp(lease.acquiredAt)}`,
              "sandbox-num sbx-mini-row",
            ),
          );
        }
        addSection(`当前有效执行租约（${detail.activeLeases.length}）`, leaseList);
      }

      // 5. Error Diagnostics & Reclaim Backoff
      if (detail.diagnostics.lastErrorCode || detail.diagnostics.lastErrorMessage || detail.diagnostics.reclaimBackoff) {
        const diagKv: KvItem[] = [];
        if (detail.diagnostics.lastErrorCode) {
          diagKv.push({ key: "最近错误码", value: detail.diagnostics.lastErrorCode, mono: true, tone: "warn" });
        }
        if (detail.diagnostics.lastErrorMessage) {
          diagKv.push({ key: "脱敏诊断说明", value: detail.diagnostics.lastErrorMessage, tone: "err" });
        }
        if (detail.diagnostics.reclaimBackoff) {
          const bo = detail.diagnostics.reclaimBackoff;
          diagKv.push({
            key: "自动回收退避",
            value: `连续失败 ${bo.failures} 次 · 下次允许尝试 ${fmtTimestamp(bo.until)}`,
            mono: true,
            tone: "warn",
          });
        }
        addSection("错误诊断", createKvGrid(diagKv));
      }

      // 6. Recent Related Requests
      if (detail.recentRequests.length > 0) {
        const reqList = makeEl("div", "", "sbx-mini-list");
        for (const r of detail.recentRequests) {
          const rPres = requestStatusPresentation(r.status);
          const row = makeEl("div", "", "sbx-mini-row sbx-mini-row-flex");
          row.append(
            makeEl("span", `${shortId(r.requestId)} · ${requestKindOperationLabel(r)}`, "sandbox-num"),
            makeEl("span", "", "sbx-inline-tags"),
          );
          const right = row.lastElementChild as HTMLElement;
          right.append(
            makeEl("small", fmtTimestamp(r.queuedAt), "sandbox-num sbx-sub-meta"),
            createStatusTag(rPres.label, rPres.tone),
          );
          reqList.append(row);
        }
        addSection("最近关联调度请求", reqList);
      }

      instanceDetailBody.replaceChildren(...sections);
    } catch (err) {
      if (!detailAbort.signal.aborted && gen === detailGeneration && instanceDetailDialog.open) {
        instanceDetailNotice.show(err instanceof Error ? err.message : "读取沙盒实例详情失败。", "error");
      }
    } finally {
      if (activeInstanceDetailAbort === detailAbort) {
        activeInstanceDetailAbort = null;
      }
    }
  }

  async function openRequestDetail(requestId: string): Promise<void> {
    activeRequestDetailAbort?.abort();
    const detailAbort = new AbortController();
    activeRequestDetailAbort = detailAbort;
    openDetailRequestId = requestId;
    requestDetailTitle.textContent = shortId(requestId);
    requestDetailBadge.replaceChildren();
    requestDetailNotice.show("正在读取请求详情…");
    requestDetailBody.replaceChildren();
    openModal(requestDetailDialog);

    try {
      const detail = await schedulerApi<SchedulerRequestDetailData>(
        `/api/v1/sandbox/scheduler/requests/${encodeURIComponent(requestId)}`,
        { signal: detailAbort.signal },
      );
      if (disposed || detailAbort.signal.aborted || !requestDetailDialog.open || openDetailRequestId !== requestId) {
        return;
      }
      requestDetailNotice.reset();
      const req = detail.request;
      const pres = requestStatusPresentation(req.status);
      requestDetailTitle.textContent = shortId(req.requestId);
      requestDetailBadge.replaceChildren(createStatusTag(pres.label, pres.tone));

      const kv: KvItem[] = [
        { key: "请求 ID", value: req.requestId, mono: true },
        { key: "FIFO 队列序号", value: `#${req.queueSeq}`, mono: true },
        { key: "关联沙盒", value: req.sandboxId, mono: true },
        { key: "所属星核", value: req.starcoreId ?? "未绑定", mono: Boolean(req.starcoreId) },
        { key: "请求类型", value: `${requestKindOperationLabel(req)} (${req.kind}/${req.operation})` },
        { key: "状态", value: pres.label },
        { key: "命令已下发标记", value: req.execDispatched ? "是（重启后禁止自动重放）" : "否" },
        { key: "关联租约 ID", value: req.leaseId ?? "—", mono: Boolean(req.leaseId) },
        { key: "入队时间", value: fmtTimestamp(req.queuedAt), mono: true },
        { key: "开始时间", value: fmtTimestamp(req.startedAt), mono: true },
        { key: "完成时间", value: fmtTimestamp(req.finishedAt), mono: true },
      ];
      if (req.failureCode) {
        kv.push({ key: "失败/原因代码", value: req.failureCode, mono: true, tone: "warn" });
      }
      if (req.failureReason) {
        kv.push({ key: "诊断说明", value: req.failureReason, tone: req.status === "cancelled" ? undefined : "err" });
      }

      const nodes: HTMLElement[] = [createKvGrid(kv)];
      if (req.status === "unknown_outcome") {
        nodes.push(
          makeEl(
            "p",
            "该请求在先前服务周期中已向容器下发执行指令，重启后无法安全确认幂等性，系统严格禁止提供自动重放。",
            "sbx-detail-note is-warn",
          ),
        );
      }
      requestDetailBody.replaceChildren(...nodes);
    } catch (err) {
      if (!detailAbort.signal.aborted && requestDetailDialog.open && openDetailRequestId === requestId) {
        requestDetailNotice.show(err instanceof Error ? err.message : "读取调度请求详情失败。", "error");
      }
    } finally {
      if (activeRequestDetailAbort === detailAbort) {
        activeRequestDetailAbort = null;
      }
    }
  }

  function clearScheduledTimers(): void {
    if (pollTimerId !== undefined) {
      window.clearTimeout(pollTimerId);
      pollTimerId = undefined;
    }
    if (countdownTimerId !== undefined) {
      window.clearInterval(countdownTimerId);
      countdownTimerId = undefined;
    }
  }

  function scheduleNextPoll(): void {
    if (pollTimerId !== undefined) {
      window.clearTimeout(pollTimerId);
      pollTimerId = undefined;
    }
    if (!isPageActive()) return;
    const delay =
      consecutivePollFailures === 0
        ? BASE_POLL_INTERVAL_MS
        : Math.min(MAX_POLL_BACKOFF_MS, BASE_POLL_INTERVAL_MS * 2 ** Math.min(4, consecutivePollFailures));
    pollTimerId = window.setTimeout(() => {
      pollTimerId = undefined;
      if (isPageActive()) {
        void refresh({ manual: false });
      }
    }, delay);
  }

  function ensureCountdownTicker(): void {
    if (!isPageActive()) {
      if (countdownTimerId !== undefined) {
        window.clearInterval(countdownTimerId);
        countdownTimerId = undefined;
      }
      return;
    }
    if (countdownTimerId === undefined) {
      countdownTimerId = window.setInterval(tickCountdowns, 1000);
    }
  }

  async function refresh(options?: { manual?: boolean }): Promise<void> {
    if (disposed) return;
    if (options?.manual) {
      consecutivePollFailures = 0;
    }
    // Single-flight guard: never allow concurrent overlapping polls; if a manual action/filter
    // arrives while an older poll is in flight, cancel the superseded poll and chain a fresh pass!
    if (activeRefreshPromise) {
      if (options?.manual) {
        pendingFollowupManual = true;
        activePollAbort?.abort();
        await activeRefreshPromise.catch(() => {});
        if (activeRefreshPromise) {
          return activeRefreshPromise;
        }
        if (!pendingFollowupManual) {
          return;
        }
      } else {
        return activeRefreshPromise;
      }
    }
    pendingFollowupManual = false;

    const seq = ++refreshSequence;
    const expectedRouteGen = routeGeneration;
    const abortController = new AbortController();
    activePollAbort = abortController;
    if (headerRefreshBtn && options?.manual) {
      headerRefreshBtn.disabled = true;
    }

    const run = (async () => {
      try {
        const instParams = new URLSearchParams({
          status: instanceStatusFilter,
          limit: "50",
          offset: "0",
        });
        const reqParams = new URLSearchParams({
          status: requestStatusFilter,
          limit: String(REQUESTS_PAGE_SIZE),
          offset: String(requestPageOffset),
        });

        const [overview, instancesList, initialRequestsList] = await Promise.all([
          schedulerApi<SchedulerOverviewData>("/api/v1/sandbox/scheduler", { signal: abortController.signal }),
          schedulerApi<SchedulerInstancesListResponse>(
            `/api/v1/sandbox/scheduler/instances?${instParams.toString()}`,
            { signal: abortController.signal },
          ),
          schedulerApi<SchedulerRequestsListResponse>(
            `/api/v1/sandbox/scheduler/requests?${reqParams.toString()}`,
            { signal: abortController.signal },
          ),
        ]);

        let requestsList = initialRequestsList;
        // If request page offset drifted past total after cancellations/filtering, clamp and re-fetch immediately
        if (requestPageOffset > 0 && requestPageOffset >= requestsList.total && requestsList.total > 0) {
          requestPageOffset = Math.max(0, Math.floor((requestsList.total - 1) / REQUESTS_PAGE_SIZE) * REQUESTS_PAGE_SIZE);
          const clampedReqParams = new URLSearchParams({
            status: requestStatusFilter,
            limit: String(REQUESTS_PAGE_SIZE),
            offset: String(requestPageOffset),
          });
          requestsList = await schedulerApi<SchedulerRequestsListResponse>(
            `/api/v1/sandbox/scheduler/requests?${clampedReqParams.toString()}`,
            { signal: abortController.signal },
          );
        }

        // Prevent stale responses or post-navigation responses from touching DOM
        if (
          disposed ||
          abortController.signal.aborted ||
          expectedRouteGen !== routeGeneration ||
          seq < appliedRefreshSequence
        ) {
          return;
        }
        // If user switched away while a non-manual poll was finishing, do not touch inactive DOM
        if (!options?.manual && location.hash.slice(1) !== SCHEDULER_ROUTE) {
          return;
        }

        appliedRefreshSequence = seq;
        consecutivePollFailures = 0;
        latestOverview = overview;
        updateServerClockOffset(overview.serverNowMs);

        renderOverview(overview);
        renderInstances(instancesList);
        syncPolicyInputsFromServer(overview);
        renderRetentionSummary(overview);
        renderRequests(requestsList);

        if (instanceDetailDialog.open && openDetailSandboxId) {
          void openInstanceDetail(openDetailSandboxId, true);
        }
      } catch (err) {
        if (abortController.signal.aborted || disposed || expectedRouteGen !== routeGeneration) {
          return;
        }
        consecutivePollFailures++;
        if (options?.manual || consecutivePollFailures === 1) {
          pageNotice.show(
            err instanceof Error ? err.message : "无法读取沙盒调度状态，已自动退避重试。",
            "error",
          );
        }
      } finally {
        if (activePollAbort === abortController) {
          activePollAbort = null;
        }
        if (headerRefreshBtn) {
          headerRefreshBtn.disabled = false;
        }
        activeRefreshPromise = null;
        if (!disposed && pendingFollowupManual) {
          pendingFollowupManual = false;
          await refresh({ manual: true });
        } else if (isPageActive()) {
          ensureCountdownTicker();
          scheduleNextPoll();
        }
      }
    })();

    activeRefreshPromise = run;
    return run;
  }

  function abortAllInFlightRequests(): void {
    activePollAbort?.abort();
    activePollAbort = null;
    activeInstanceDetailAbort?.abort();
    activeInstanceDetailAbort = null;
    activeRequestDetailAbort?.abort();
    activeRequestDetailAbort = null;
  }

  function syncLifecycleOnVisibilityOrRoute(): void {
    if (isPageActive()) {
      consecutivePollFailures = 0;
      ensureCountdownTicker();
      void refresh({ manual: false });
    } else {
      routeGeneration++;
      abortAllInFlightRequests();
      clearScheduledTimers();
    }
  }

  // Event bindings
  headerRefreshBtn?.addEventListener("click", () => {
    pageNotice.reset();
    void refresh({ manual: true });
  });

  for (const btn of Array.from(instanceFiltersEl.querySelectorAll<HTMLButtonElement>("[data-sbx-inst-filter]"))) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.sbxInstFilter as typeof instanceStatusFilter | undefined;
      if (!next || next === instanceStatusFilter) return;
      instanceStatusFilter = next;
      void refresh({ manual: true });
    });
  }

  for (const btn of Array.from(requestFiltersEl.querySelectorAll<HTMLButtonElement>("[data-sbx-req-filter]"))) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.sbxReqFilter;
      if (!next || next === requestStatusFilter) return;
      requestStatusFilter = next;
      requestPageOffset = 0;
      void refresh({ manual: true });
    });
  }

  for (const closeBtn of Array.from(pageSection.querySelectorAll<HTMLButtonElement>("[data-sbx-sched-close]"))) {
    closeBtn.addEventListener("click", () => {
      const targetId = closeBtn.dataset.sbxSchedClose;
      const dlg = targetId ? (document.getElementById(targetId) as HTMLDialogElement | null) : null;
      if (dlg) closeModal(dlg);
    });
  }
  instanceDetailDialog.addEventListener("close", () => {
    openDetailSandboxId = null;
    activeInstanceDetailAbort?.abort();
    activeInstanceDetailAbort = null;
  });
  requestDetailDialog.addEventListener("close", () => {
    openDetailRequestId = null;
    activeRequestDetailAbort?.abort();
    activeRequestDetailAbort = null;
  });

  const onHashChange = () => syncLifecycleOnVisibilityOrRoute();
  const onVisibilityChange = () => syncLifecycleOnVisibilityOrRoute();
  const onPageHide = () => {
    routeGeneration++;
    abortAllInFlightRequests();
    clearScheduledTimers();
  };

  window.addEventListener("hashchange", onHashChange);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);

  if (isPageActive()) {
    ensureCountdownTicker();
    void refresh({ manual: false });
  }

  return {
    refresh,
    isPollingActive: () => pollTimerId !== undefined || activeRefreshPromise !== null,
    destroy: () => {
      disposed = true;
      routeGeneration++;
      abortAllInFlightRequests();
      clearScheduledTimers();
      window.removeEventListener("hashchange", onHashChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
    },
  };
}
