import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY_BYTES,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_SHM_BYTES,
  SandboxRuntimeError,
  validateSandboxId,
  type RootfsPreservationMode,
} from "./sandbox-runtime.js";
import type {
  SandboxActiveReclaimView,
  SandboxLastReclaimResultView,
  SandboxReclaimBackoffItemView,
  SandboxScheduler,
  SandboxSlotSummary,
} from "./sandbox-scheduler.js";
import {
  DEFAULT_FREEZE_HIBERNATE_SECONDS,
  DEFAULT_IDLE_FREEZE_SECONDS,
  DEFAULT_MAX_CONCURRENT_RUNNING,
  MAX_CONCURRENT_RECLAIMS,
  MAX_CONCURRENT_RUNNING_CEILING,
  MAX_FREEZE_HIBERNATE_SECONDS,
  MAX_IDLE_FREEZE_SECONDS,
  MIN_FREEZE_HIBERNATE_SECONDS,
  MIN_IDLE_FREEZE_SECONDS,
  SandboxSchedulerError,
  validateSchedulerRequestId,
  type SandboxPhysicalState,
  type SandboxReclaimReason,
  type SandboxScheduledInstanceView,
  type SandboxSchedulerPolicy,
  type SandboxSchedulerPolicyUpdate,
  type SandboxSchedulingState,
  type SchedulerLeaseView,
  type SchedulerRequestStatus,
  type SchedulerRequestView,
} from "./sandbox-scheduler-store.js";

const MAX_SCHEDULER_API_BODY_BYTES = 4096;
const DEFAULT_INSTANCES_PAGE_LIMIT = 50;
const DEFAULT_REQUESTS_PAGE_LIMIT = 20;
const MAX_LIST_PAGE_LIMIT = 100;
const MAX_LIST_PAGE_OFFSET = 10_000;

export type SandboxSchedulerTopState =
  | "runtime_uninstalled"
  | "scheduler_initializing"
  | "worker_unreachable"
  | "healthy_empty"
  | "degraded_or_quarantined"
  | "healthy";

export type SandboxReclaimLaneUiState =
  | "idle"
  | "reclaiming"
  | "locked"
  | "awaiting_reconcile";

export type SandboxMemoryUnavailableReason =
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

export interface SandboxSchedulerMemoryBudgetView {
  /** 1-based hierarchy index from closest common cgroup ancestor upward (no host filesystem paths exposed). */
  layerIndex: number;
  limitBytes: number;
  remainingBytes: number;
  /** Pressure-calculation effective usage after deducting reclaimable file cache (`limitBytes - remainingBytes`). */
  effectiveUsedBytes: number;
  /** Raw `memory.current` bytes when reported by cgroup v2 observer (strictly distinct from `effectiveUsedBytes`). */
  rawCurrentBytes: number | null;
  /** Estimated reclaimable file cache deducted from `rawCurrentBytes` when reported. */
  reclaimableCacheBytes: number | null;
  reserveBytes: number;
  recoveryBytes: number;
  underPressure: boolean;
}

export interface SandboxSchedulerMemoryView {
  status: "available" | "unavailable";
  unavailableReason: SandboxMemoryUnavailableReason | null;
  pressureState: "normal" | "low_headroom" | "pressure_active" | "pressure_unrelieved" | "unknown";
  sampledAtMs: number | null;
  sampledAt: string | null;
  primaryBudget: SandboxSchedulerMemoryBudgetView | null;
  additionalBudgets: SandboxSchedulerMemoryBudgetView[];
  events: Readonly<Record<string, number>> | null;
}

export interface SandboxSchedulerInstanceCounts {
  total: number;
  running: number;
  frozen: number;
  hibernated: number;
  abnormal: number;
  transitioning: number;
}

export interface SandboxSchedulerAllowedActions {
  freeze: boolean;
  hibernate: boolean;
  wake: boolean;
  start: boolean;
  destroy: boolean;
  blockedReason: string | null;
}

export interface SandboxSchedulerInstanceItemView extends SandboxScheduledInstanceView {
  activeTransitions: readonly string[];
  deadlineMs: number | null;
  deadlineKind: "idle_freeze" | "freeze_hibernate" | null;
  reclaimActivity: "none" | "reclaiming" | "waiting_reclaim" | "backoff" | "locked";
  pendingActivationRequestId: string | null;
  allowedActions: SandboxSchedulerAllowedActions;
}

export interface SandboxSchedulerOverviewResponse {
  serverNowMs: number;
  serverNow: string;
  status: {
    state: SandboxSchedulerTopState;
    draining: boolean;
    runtimeConfigured: boolean;
    schedulerInitialized: boolean;
    workerReachable: boolean | null;
    errorCode: string | null;
    message: string | null;
  };
  policy: SandboxSchedulerPolicy;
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
    maxConcurrentReclaims: typeof MAX_CONCURRENT_RECLAIMS;
  };
  slots: SandboxSlotSummary;
  reclaim: {
    maxConcurrentReclaims: typeof MAX_CONCURRENT_RECLAIMS;
    occupiedReclaims: number;
    availableReclaims: number;
    state: SandboxReclaimLaneUiState;
    activeReclaim: SandboxActiveReclaimView | null;
    reclaimingSandboxId: string | null;
    reclaimReason: SandboxReclaimReason | null;
    reclaimStartedAtMs: number | null;
    reclaimStartedAt: string | null;
    lastReclaimResult: SandboxLastReclaimResultView | null;
    lock: {
      locked: boolean;
      sandboxId: string | null;
      reason: SandboxReclaimReason | null;
      lockedSinceMs: number | null;
      lockedSince: string | null;
      schedulingState: SandboxSchedulingState | null;
      knownPhysicalState: SandboxPhysicalState | null;
      errorCode: string | null;
      errorMessage: string | null;
    };
    backoff: {
      activeCount: number;
      sandboxes: SandboxReclaimBackoffItemView[];
      runtimeReconcileFailures: number;
      runtimeReconcileBackoffMs: number;
      nextRuntimeReconcileAtMs: number | null;
      nextRuntimeReconcileAt: string | null;
    };
  };
  memory: SandboxSchedulerMemoryView;
  counts: SandboxSchedulerInstanceCounts;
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
    lastReclaimResult: SandboxLastReclaimResultView | null;
  };
}

export interface SandboxSchedulerInstanceDetailResponse {
  serverNowMs: number;
  serverNow: string;
  instance: SandboxSchedulerInstanceItemView;
  activeLeases: SchedulerLeaseView[];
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
    rootfsPreservationMode: RootfsPreservationMode | null;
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
  recentRequests: (SchedulerRequestView & { cancellable: boolean })[];
  diagnostics: {
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    reclaimBackoff: SandboxReclaimBackoffItemView | null;
  };
}

export interface SandboxSchedulerApiContext {
  request: IncomingMessage;
  response: ServerResponse;
  pathname: string;
  ensureScheduler: (options?: { waitForFullInit?: boolean }) => Promise<SandboxScheduler>;
  controlAuthorized: () => boolean;
  readJsonBody: (limit: number) => Promise<unknown>;
  sendJson: (statusCode: number, body: unknown) => void;
}

class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryValidationError";
  }
}

/**
 * Redacts credentials, IPC tokens, raw environment variable assignments, raw Podman CLI flags/arguments,
 * and host filesystem paths while preserving logical container paths (`/home/agent`, `/output`, `/mnt/storage/...`)
 * and structured sandbox/request/lease identifiers.
 */
export function sanitizeSchedulerDiagnosticText(input: string | null | undefined, maxLen = 512): string | null {
  if (typeof input !== "string") return null;
  let cleaned = input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  if (!cleaned) return null;

  // 1. Redact Bearer / Basic auth headers and token/secret/password/api_key assignments
  cleaned = cleaned.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [已脱敏凭据]");
  cleaned = cleaned.replace(
    /\b(token|ipc[_.-]?token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key|private[_-]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;)]+)/gi,
    "$1$2[已脱敏凭据]",
  );

  // 2. Redact raw Podman CLI invocations (preventing leak of `--root`, `--runroot`, `--env`, host bind mounts)
  cleaned = cleaned.replace(
    /\bpodman(?:\s+--?[A-Za-z0-9_-]+(?:=\S+|\s+(?!container\b|volume\b|image\b|info\b|exec\b|run\b|create\b|stop\b|kill\b|pause\b|unpause\b|rm\b|inspect\b)\S+)?)*\s+(container|volume|image|info|exec|run|create|stop|kill|pause|unpause|rm|inspect)\b[^\n;]*/gi,
    "podman $1 [命令参数已脱敏]",
  );

  // 3. Redact environment variable assignments (`--env KEY=VAL`, `-e KEY=VAL`, or `UPPER_ENV_KEY=VAL`)
  cleaned = cleaned.replace(/(?:--env(?:=|\s+)|-e\s+)[A-Za-z_][A-Za-z0-9_]*=[^\s,;)]+/g, "--env=[环境变量已脱敏]");
  cleaned = cleaned.replace(/\b([A-Z][A-Z0-9_]{2,})=([^\s,;'")]+|'[^']*'|"[^"]*")/g, "$1=[环境变量已脱敏]");

  // 4. Redact long standalone hexadecimal secrets (>= 32 hex chars, e.g. 64-char Worker IPC tokens)
  cleaned = cleaned.replace(/\b[0-9a-fA-F]{32,}\b/g, "[已脱敏令牌]");

  // 5. Redact Windows and Linux host absolute filesystem paths while keeping container-internal `/home/agent`, `/output`, `/mnt/storage`
  cleaned = cleaned.replace(/\b[A-Za-z]:\\[^\s'"),;]+/g, "[宿主机路径已脱敏]");
  cleaned = cleaned.replace(
    /(?<![A-Za-z0-9_.-])\/(?:var|opt|etc|run|sys|proc|usr|srv|root|boot|dev\/(?!shm\b|null\b)|tmp\/stardust|mnt\/(?!storage(?=\/|$|\s))|home\/(?!agent(?=\/|$|\s)))[^\s'"),;]*/g,
    "[宿主机路径已脱敏]",
  );

  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen)}…`;
  }
  return cleaned;
}

function parseStrictUrl(request: IncomingMessage): URL {
  return new URL(request.url ?? "/", "http://localhost");
}

function assertNoQueryParams(request: IncomingMessage): void {
  const url = parseStrictUrl(request);
  if (url.search && url.search !== "") {
    throw new QueryValidationError("该接口不允许附带查询参数。");
  }
}

function parseExplicitQueryParams(
  request: IncomingMessage,
  allowedKeys: readonly string[],
): ReadonlyMap<string, string> {
  const url = parseStrictUrl(request);
  const allowed = new Set(allowedKeys);
  const out = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.has(key)) {
      throw new QueryValidationError(`不支持的查询参数：${key}`);
    }
    if (out.has(key)) {
      throw new QueryValidationError(`重复的查询参数：${key}`);
    }
    out.set(key, value);
  }
  return out;
}

function parseBoundedIntParam(
  params: ReadonlyMap<string, string>,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = params.get(name);
  if (raw === undefined) return defaultValue;
  if (!/^\d+$/.test(raw)) {
    throw new QueryValidationError(`查询参数 ${name} 必须为 ${min}～${max} 之间的整数。`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new QueryValidationError(`查询参数 ${name} 超出允许范围（${min}～${max}）。`);
  }
  return parsed;
}

function isPodmanBinaryMissingMessage(msg: string | null | undefined): boolean {
  if (!msg) return false;
  return /未找到\s*podman|未检测到\s*podman|podman\s*未安装|podman binary not found|ENOENT.*\bpodman\b/i.test(msg);
}

function classifySchedulerTopStatus(
  scheduler: SandboxScheduler,
  snapshot: ReturnType<SandboxScheduler["getSchedulingSnapshot"]>,
  instances: readonly SandboxScheduledInstanceView[],
): SandboxSchedulerOverviewResponse["status"] {
  const health = scheduler.getRuntimeHealthSnapshot();
  const caps = health.runtimeCapabilities;
  const draining = snapshot.slots.drainingExcessSlots > 0;

  // 1. Runtime not installed
  const runtimeDetectedUninstalled =
    !health.runtimeConfigured ||
    (caps !== null && !caps.workerBridge.configured && caps.probeMode !== "unprobed" && !caps.podmanInstalled) ||
    ((caps === null || !caps.workerBridge.configured) &&
      health.lastRuntimeReachable === false &&
      isPodmanBinaryMissingMessage(health.lastRuntimeError?.message));

  if (runtimeDetectedUninstalled) {
    return {
      state: "runtime_uninstalled",
      draining: false,
      runtimeConfigured: false,
      schedulerInitialized: health.initialized,
      workerReachable: null,
      errorCode: null,
      message: "沙盒运行时未安装。当前可查看与调整已保存的调度策略，安装运行时后自动启用实例调度。",
    };
  }

  // 2. Scheduler still initializing
  if (!health.initialized || health.initializing) {
    return {
      state: "scheduler_initializing",
      draining,
      runtimeConfigured: true,
      schedulerInitialized: false,
      workerReachable: health.lastRuntimeReachable,
      errorCode: null,
      message: "沙盒调度器正在初始化并对账容器物理状态…",
    };
  }

  // 3. Worker / Runtime temporarily unreachable
  const reconcileFailures = snapshot.retention?.reconcileFailures ?? 0;
  const hasRuntimeUnavailableInstance = instances.some(
    (inst) => inst.schedulingState === "degraded_unknown" && inst.lastErrorCode === "SANDBOX_RUNTIME_UNAVAILABLE",
  );
  if (health.lastRuntimeReachable === false || reconcileFailures > 0 || hasRuntimeUnavailableInstance) {
    const rawMsg =
      health.lastRuntimeError?.message ??
      "Sandbox Worker 当前暂不可达，已保守保留运行槽位与回收通道占用并等待自动对账恢复。";
    return {
      state: "worker_unreachable",
      draining,
      runtimeConfigured: true,
      schedulerInitialized: true,
      workerReachable: false,
      errorCode: health.lastRuntimeError?.code ?? "SANDBOX_RUNTIME_UNAVAILABLE",
      message: sanitizeSchedulerDiagnosticText(rawMsg),
    };
  }

  // 4. Runtime state unknown or quarantined / reclaim lane locked
  const hasAbnormalInstance = instances.some(
    (inst) =>
      inst.schedulingState === "quarantined" ||
      inst.schedulingState === "degraded_unknown" ||
      inst.adminInterventionRequired ||
      inst.reclaimLocked,
  );
  if (hasAbnormalInstance || snapshot.reclaim.lock.locked) {
    return {
      state: "degraded_or_quarantined",
      draining,
      runtimeConfigured: true,
      schedulerInitialized: true,
      workerReachable: true,
      errorCode:
        snapshot.reclaim.lock.errorCode ??
        instances.find((i) => i.lastErrorCode)?.lastErrorCode ??
        "SANDBOX_INVALID_STATE",
      message: snapshot.reclaim.lock.locked
        ? "独立回收通道存在异常保守锁定实例，正在等待状态收敛或运行时对账。"
        : "存在物理状态未知或安全隔离的沙盒实例，请检查实例诊断信息。",
    };
  }

  // 5. Healthy with zero sandboxes
  if (instances.length === 0) {
    return {
      state: "healthy_empty",
      draining: false,
      runtimeConfigured: true,
      schedulerInitialized: true,
      workerReachable: true,
      errorCode: null,
      message: null,
    };
  }

  // 6. Healthy (including natural drain when maxConcurrentRunning was lowered)
  return {
    state: "healthy",
    draining,
    runtimeConfigured: true,
    schedulerInitialized: true,
    workerReachable: true,
    errorCode: null,
    message: draining
      ? `并发上限已下调，当前超出上限的 ${snapshot.slots.drainingExcessSlots} 个运行槽位将随任务结束与空闲冻结自然排空。`
      : null,
  };
}

function buildMemoryView(
  topState: SandboxSchedulerTopState,
  snapshot: ReturnType<SandboxScheduler["getSchedulingSnapshot"]>,
): SandboxSchedulerMemoryView {
  if (topState === "runtime_uninstalled") {
    return {
      status: "unavailable",
      unavailableReason: "runtime_uninstalled",
      pressureState: "unknown",
      sampledAtMs: null,
      sampledAt: null,
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }
  if (topState === "scheduler_initializing") {
    return {
      status: "unavailable",
      unavailableReason: "scheduler_initializing",
      pressureState: "unknown",
      sampledAtMs: null,
      sampledAt: null,
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }

  const memDiag = snapshot.retention?.memory ?? null;
  const obs = memDiag?.observation ?? null;

  if (obs && obs.status === "available" && obs.budgets.length > 0) {
    const mapped: SandboxSchedulerMemoryBudgetView[] = obs.budgets.map((b, idx) => {
      const effectiveUsedBytes = Math.max(0, b.limitBytes - b.remainingBytes);
      return {
        layerIndex: idx + 1,
        limitBytes: b.limitBytes,
        remainingBytes: b.remainingBytes,
        effectiveUsedBytes,
        rawCurrentBytes: typeof b.currentBytes === "number" ? b.currentBytes : null,
        reclaimableCacheBytes: typeof b.reclaimableCacheBytes === "number" ? b.reclaimableCacheBytes : null,
        reserveBytes: b.reserveBytes,
        recoveryBytes: b.recoveryBytes,
        underPressure: b.remainingBytes < b.reserveBytes,
      };
    });

    // Select the tightest pressure-limiting budget layer first (smallest safety headroom `remainingBytes - reserveBytes`, tie-break smallest `limitBytes`).
    const sorted = [...mapped].sort((a, b) => {
      const marginA = a.remainingBytes - a.reserveBytes;
      const marginB = b.remainingBytes - b.reserveBytes;
      return marginA - marginB || a.limitBytes - b.limitBytes || a.layerIndex - b.layerIndex;
    });

    // Align pressureState strictly with SandboxRetentionCoordinator's 2-sample hysteresis:
    // - Confirmed pressure (`memDiag.pressure === true`) -> "pressure_active" / "pressure_unrelieved"
    // - Single sample below reserve awaiting 2nd confirmation sample -> "low_headroom"
    const confirmedPressure = Boolean(memDiag?.pressure);
    const anyBelowReserve = sorted.some((b) => b.underPressure);
    const pressureState = confirmedPressure
      ? memDiag?.unresolved
        ? "pressure_unrelieved"
        : "pressure_active"
      : anyBelowReserve
        ? "low_headroom"
        : "normal";

    return {
      status: "available",
      unavailableReason: null,
      pressureState,
      sampledAtMs: obs.sampledAtMs,
      sampledAt: new Date(obs.sampledAtMs).toISOString(),
      primaryBudget: sorted[0]!,
      additionalBudgets: sorted.slice(1),
      events: { ...obs.events },
    };
  }

  if (obs && obs.status === "unavailable") {
    return {
      status: "unavailable",
      unavailableReason: obs.reason,
      pressureState: "unknown",
      sampledAtMs: obs.sampledAtMs,
      sampledAt: new Date(obs.sampledAtMs).toISOString(),
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }

  if (!snapshot.policy.memoryPressureReclaimEnabled) {
    return {
      status: "unavailable",
      unavailableReason: "pressure_reclaim_disabled",
      pressureState: "unknown",
      sampledAtMs: null,
      sampledAt: null,
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }

  if (topState === "worker_unreachable") {
    return {
      status: "unavailable",
      unavailableReason: "worker_unreachable",
      pressureState: "unknown",
      sampledAtMs: null,
      sampledAt: null,
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }

  if (memDiag?.status === "pending") {
    return {
      status: "unavailable",
      unavailableReason: "sampling_pending",
      pressureState: "unknown",
      sampledAtMs: null,
      sampledAt: null,
      primaryBudget: null,
      additionalBudgets: [],
      events: null,
    };
  }

  return {
    status: "unavailable",
    unavailableReason: snapshot.observeMemory ? "sampling_pending" : "idle_no_active_sandboxes",
    pressureState: "unknown",
    sampledAtMs: null,
    sampledAt: null,
    primaryBudget: null,
    additionalBudgets: [],
    events: null,
  };
}

function classifyReclaimLaneUiState(
  reclaim: ReturnType<SandboxScheduler["getSchedulingSnapshot"]>["reclaim"],
  topState: SandboxSchedulerTopState,
): SandboxReclaimLaneUiState {
  if (reclaim.activeReclaim) {
    return "reclaiming";
  }
  if (reclaim.lock.locked) {
    if (
      topState === "worker_unreachable" ||
      reclaim.backoff.nextRuntimeReconcileAtMs !== null ||
      reclaim.lock.knownPhysicalState === "unknown"
    ) {
      return "awaiting_reconcile";
    }
    return "locked";
  }
  if (reclaim.backoff.nextRuntimeReconcileAtMs !== null) {
    return "awaiting_reconcile";
  }
  return "idle";
}

function sanitizeLastReclaimResult(
  res: SandboxLastReclaimResultView | null,
): SandboxLastReclaimResultView | null {
  if (!res) return null;
  return {
    ...res,
    errorMessage: sanitizeSchedulerDiagnosticText(res.errorMessage),
  };
}

function sanitizeRequestView(req: SchedulerRequestView): SchedulerRequestView & { cancellable: boolean } {
  return {
    ...req,
    failureReason: sanitizeSchedulerDiagnosticText(req.failureReason),
    cancellable: req.status === "queued",
  };
}

function sanitizeLeaseView(lease: SchedulerLeaseView): SchedulerLeaseView {
  return {
    ...lease,
    purpose: sanitizeSchedulerDiagnosticText(lease.purpose, 128),
    releaseReason: sanitizeSchedulerDiagnosticText(lease.releaseReason),
  };
}

function isAbnormalInstance(inst: SandboxScheduledInstanceView): boolean {
  return (
    inst.schedulingState === "quarantined" ||
    inst.schedulingState === "degraded_unknown" ||
    inst.adminInterventionRequired ||
    inst.reclaimLocked
  );
}

function isTransitioningInstance(
  inst: SandboxScheduledInstanceView,
  activeTransitions: readonly string[],
): boolean {
  return (
    activeTransitions.length > 0 ||
    inst.schedulingState === "provisioning" ||
    inst.schedulingState === "activating" ||
    inst.schedulingState === "freezing" ||
    inst.schedulingState === "stopping" ||
    inst.schedulingState === "destroying"
  );
}

function computeInstanceCounts(
  instances: readonly SandboxScheduledInstanceView[],
  scheduler: SandboxScheduler,
): SandboxSchedulerInstanceCounts {
  let running = 0;
  let frozen = 0;
  let hibernated = 0;
  let abnormal = 0;
  let transitioning = 0;

  for (const inst of instances) {
    const transitions = scheduler.getActiveTransitions(inst.sandboxId);
    if (isAbnormalInstance(inst)) {
      abnormal++;
      continue;
    }
    if (isTransitioningInstance(inst, transitions)) {
      transitioning++;
      continue;
    }
    if (inst.schedulingState === "running") {
      running++;
    } else if (inst.schedulingState === "frozen") {
      frozen++;
    } else if (inst.schedulingState === "hibernated") {
      hibernated++;
    }
  }

  return {
    total: instances.length,
    running,
    frozen,
    hibernated,
    abnormal,
    transitioning,
  };
}

function enrichInstanceView(
  inst: SandboxScheduledInstanceView,
  scheduler: SandboxScheduler,
  snapshot: ReturnType<SandboxScheduler["getSchedulingSnapshot"]>,
  topState: SandboxSchedulerTopState,
  nowMs: number,
  pendingActivationBySandbox: ReadonlyMap<string, string>,
): SandboxSchedulerInstanceItemView {
  const activeTransitions = scheduler.getActiveTransitions(inst.sandboxId);
  const transitioning = isTransitioningInstance(inst, activeTransitions);
  const pendingActivationRequestId = pendingActivationBySandbox.get(inst.sandboxId) ?? null;

  let deadlineMs: number | null = null;
  let deadlineKind: "idle_freeze" | "freeze_hibernate" | null = null;
  if (inst.schedulingState === "running" && inst.activeLeaseCount === 0 && inst.idleSinceMs !== null) {
    deadlineMs = inst.idleSinceMs + snapshot.policy.idleFreezeSeconds * 1000;
    deadlineKind = "idle_freeze";
  } else if (inst.schedulingState === "frozen" && inst.frozenAtMs !== null) {
    deadlineMs = inst.frozenAtMs + snapshot.policy.freezeHibernateSeconds * 1000;
    deadlineKind = "freeze_hibernate";
  }

  const backoffEntry = snapshot.reclaim.backoff.sandboxes.find((b) => b.sandboxId === inst.sandboxId) ?? null;
  let reclaimActivity: SandboxSchedulerInstanceItemView["reclaimActivity"] = "none";
  if (inst.reclaimLocked) {
    reclaimActivity = "locked";
  } else if (
    snapshot.reclaim.reclaimingSandboxId === inst.sandboxId ||
    (inst.reclaimLaneHeld && inst.schedulingState === "stopping")
  ) {
    reclaimActivity = "reclaiming";
  } else if (backoffEntry && backoffEntry.remainingMs > 0) {
    reclaimActivity = "backoff";
  } else if (inst.schedulingState === "frozen" && deadlineMs !== null && nowMs >= deadlineMs) {
    reclaimActivity = "waiting_reclaim";
  }

  const runtimeUnavailable =
    topState === "runtime_uninstalled" ||
    topState === "scheduler_initializing" ||
    topState === "worker_unreachable";

  let blockedReason: string | null = null;
  if (topState === "runtime_uninstalled") {
    blockedReason = "沙盒运行时未安装";
  } else if (topState === "scheduler_initializing") {
    blockedReason = "调度器正在初始化";
  } else if (topState === "worker_unreachable") {
    blockedReason = "Sandbox Worker 暂不可达";
  } else if (inst.reclaimLaneHeld || inst.reclaimLocked || inst.schedulingState === "stopping") {
    blockedReason = inst.reclaimLocked ? "独立回收通道异常锁定，等待对账" : "正在执行受控回收停机";
  } else if (transitioning) {
    blockedReason = "实例正在执行状态转换";
  } else if (inst.adminInterventionRequired || inst.schedulingState === "quarantined") {
    blockedReason = "实例处于安全隔离状态，禁止唤醒或执行";
  } else if (inst.schedulingState === "degraded_unknown" || inst.physicalState === "unknown") {
    blockedReason = "物理状态未知，等待运行时对账";
  } else if (inst.activeLeaseCount > 0) {
    blockedReason = `持有 ${inst.activeLeaseCount} 个有效执行租约`;
  }

  const canMutateClean =
    !runtimeUnavailable &&
    !transitioning &&
    !inst.reclaimLaneHeld &&
    !inst.reclaimLocked &&
    !inst.adminInterventionRequired &&
    inst.schedulingState !== "quarantined" &&
    inst.schedulingState !== "degraded_unknown" &&
    inst.physicalState !== "unknown";

  const reclaimLaneBusyForFrozenStop =
    inst.schedulingState === "frozen" && snapshot.reclaim.occupiedReclaims >= MAX_CONCURRENT_RECLAIMS;

  const allowedActions: SandboxSchedulerAllowedActions = {
    freeze: canMutateClean && inst.schedulingState === "running" && inst.activeLeaseCount === 0,
    hibernate:
      canMutateClean &&
      (inst.schedulingState === "running" || inst.schedulingState === "frozen") &&
      inst.activeLeaseCount === 0 &&
      !reclaimLaneBusyForFrozenStop,
    wake: canMutateClean && inst.schedulingState === "frozen" && pendingActivationRequestId === null,
    start: canMutateClean && inst.schedulingState === "hibernated" && pendingActivationRequestId === null,
    destroy:
      !runtimeUnavailable &&
      !transitioning &&
      !inst.reclaimLaneHeld &&
      !inst.reclaimLocked &&
      inst.activeLeaseCount === 0 &&
      inst.schedulingState !== "destroyed",
    blockedReason,
  };

  const ownership = scheduler.store.getAgentOwnership(inst.sandboxId);
  return {
    ...inst,
    starcoreId: inst.starcoreId ?? ownership?.providerStarcoreId ?? null,
    displayName: inst.displayName ?? ownership?.displayName ?? null,
    lastErrorMessage: sanitizeSchedulerDiagnosticText(inst.lastErrorMessage),
    activeTransitions,
    deadlineMs,
    deadlineKind,
    reclaimActivity,
    pendingActivationRequestId,
    allowedActions,
  };
}

function collectPendingActivationBySandbox(scheduler: SandboxScheduler): Map<string, string> {
  const open = scheduler.listRequests({ status: ["queued", "preparing"], limit: 1000 });
  const map = new Map<string, string>();
  for (const req of open) {
    if (!map.has(req.sandboxId)) {
      map.set(req.sandboxId, req.requestId);
    }
  }
  return map;
}

function sendSchedulerError(
  sendJson: (statusCode: number, body: unknown) => void,
  err: unknown,
  fallbackCode = "SANDBOX_SCHEDULER_ERROR",
): void {
  if (err instanceof QueryValidationError) {
    sendJson(400, {
      error: "INVALID_QUERY_PARAMS",
      code: "INVALID_QUERY_PARAMS",
      message: sanitizeSchedulerDiagnosticText(err.message) ?? "查询参数不合法。",
    });
    return;
  }
  if (err instanceof RangeError && err.message === "BODY_TOO_LARGE") {
    sendJson(413, {
      error: "BODY_TOO_LARGE",
      code: "BODY_TOO_LARGE",
      message: "请求体超出大小限制。",
    });
    return;
  }
  if (err instanceof URIError) {
    sendJson(400, {
      error: "INVALID_INPUT",
      code: "INVALID_INPUT",
      message: "请求路径包含非法的 URL 编码。",
    });
    return;
  }
  if (err instanceof SyntaxError || (err instanceof TypeError && err.message === "INVALID_INPUT")) {
    sendJson(400, {
      error: "INVALID_INPUT",
      code: "INVALID_INPUT",
      message: "请求体必须为合法的 JSON 对象。",
    });
    return;
  }
  if (err instanceof SandboxSchedulerError || err instanceof SandboxRuntimeError) {
    const httpStatus = err.status >= 400 && err.status <= 599 ? err.status : 500;
    sendJson(httpStatus, {
      error: err.code,
      code: err.code,
      message: sanitizeSchedulerDiagnosticText(err.message) ?? "调度操作未能完成。",
    });
    return;
  }
  sendJson(500, {
    error: fallbackCode,
    code: fallbackCode,
    message: "沙盒调度管理请求处理失败。",
  });
}

function requireJsonContentType(request: IncomingMessage): boolean {
  const ct = String(request.headers["content-type"] ?? "");
  return /^application\/json\b/i.test(ct);
}

function requireJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("INVALID_INPUT");
  }
  return raw as Record<string, unknown>;
}

const ALLOWED_POLICY_BODY_KEYS = new Set([
  "maxConcurrentRunning",
  "idleFreezeSeconds",
  "freezeHibernateSeconds",
  "memoryPressureReclaimEnabled",
]);

function validatePolicyBody(body: Record<string, unknown>): SandboxSchedulerPolicyUpdate {
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "至少需要提供一项调度策略配置。");
  }
  for (const key of keys) {
    if (!ALLOWED_POLICY_BODY_KEYS.has(key)) {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, `不支持修改未知策略字段：${key}`);
    }
  }

  const patch: SandboxSchedulerPolicyUpdate = {};
  if (body.maxConcurrentRunning !== undefined) {
    if (typeof body.maxConcurrentRunning !== "number" || !Number.isSafeInteger(body.maxConcurrentRunning)) {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "最大运行槽位必须为整数。");
    }
    patch.maxConcurrentRunning = body.maxConcurrentRunning;
  }
  if (body.idleFreezeSeconds !== undefined) {
    if (typeof body.idleFreezeSeconds !== "number" || !Number.isSafeInteger(body.idleFreezeSeconds)) {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "空闲冻结时间必须为整数秒。");
    }
    patch.idleFreezeSeconds = body.idleFreezeSeconds;
  }
  if (body.freezeHibernateSeconds !== undefined) {
    if (typeof body.freezeHibernateSeconds !== "number" || !Number.isSafeInteger(body.freezeHibernateSeconds)) {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "冻结后休眠时间必须为整数秒。");
    }
    patch.freezeHibernateSeconds = body.freezeHibernateSeconds;
  }
  if (body.memoryPressureReclaimEnabled !== undefined) {
    if (typeof body.memoryPressureReclaimEnabled !== "boolean") {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "内存压力回收开关必须为布尔值。");
    }
    patch.memoryPressureReclaimEnabled = body.memoryPressureReclaimEnabled;
  }
  return patch;
}

const INSTANCE_FILTER_STATUSES = new Set(["all", "running", "frozen", "hibernated", "abnormal"]);

const REQUEST_FILTER_MAP: Readonly<Record<string, readonly SchedulerRequestStatus[]>> = {
  all: [],
  queued: ["queued"],
  active: ["preparing", "executing"],
  preparing: ["preparing"],
  executing: ["executing"],
  succeeded: ["succeeded"],
  failed: ["failed", "interrupted"],
  interrupted: ["interrupted"],
  unknown_outcome: ["unknown_outcome"],
  cancelled: ["cancelled"],
};

const ALLOWED_INSTANCE_ACTIONS = new Set(["freeze", "hibernate", "wake", "start", "destroy"]);

export async function handleSandboxSchedulerApi(ctx: SandboxSchedulerApiContext): Promise<void> {
  const { request, pathname, ensureScheduler, controlAuthorized, readJsonBody, sendJson } = ctx;

  if (!controlAuthorized()) {
    sendJson(403, {
      error: "CONTROL_TOKEN_REQUIRED",
      code: "CONTROL_TOKEN_REQUIRED",
      message: "缺少或无效的管理端控制会话令牌。",
    });
    return;
  }

  try {
    // 1. GET /api/v1/sandbox/scheduler (Read-only overview)
    if (pathname === "/api/v1/sandbox/scheduler") {
      if (request.method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 GET 请求。" });
        return;
      }
      assertNoQueryParams(request);
      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const nowMs = scheduler.nowMs();
      const snapshot = scheduler.getSchedulingSnapshot();
      const instances = scheduler.listInstances({ includeDestroyed: false });
      const topStatus = classifySchedulerTopStatus(scheduler, snapshot, instances);
      const counts = computeInstanceCounts(instances, scheduler);
      const reclaimUiState = classifyReclaimLaneUiState(snapshot.reclaim, topStatus.state);
      const sanitizedLastReclaim = sanitizeLastReclaimResult(snapshot.reclaim.lastReclaimResult);
      const rawLastRetention = snapshot.retention?.lastAction ?? null;

      const body: SandboxSchedulerOverviewResponse = {
        serverNowMs: nowMs,
        serverNow: new Date(nowMs).toISOString(),
        status: topStatus,
        policy: snapshot.policy,
        policyBounds: {
          defaults: {
            maxConcurrentRunning: DEFAULT_MAX_CONCURRENT_RUNNING,
            idleFreezeSeconds: DEFAULT_IDLE_FREEZE_SECONDS,
            freezeHibernateSeconds: DEFAULT_FREEZE_HIBERNATE_SECONDS,
            memoryPressureReclaimEnabled: true,
          },
          ranges: {
            maxConcurrentRunning: { min: 1, max: MAX_CONCURRENT_RUNNING_CEILING },
            idleFreezeSeconds: { min: MIN_IDLE_FREEZE_SECONDS, max: MAX_IDLE_FREEZE_SECONDS },
            freezeHibernateSeconds: { min: MIN_FREEZE_HIBERNATE_SECONDS, max: MAX_FREEZE_HIBERNATE_SECONDS },
          },
          maxConcurrentReclaims: MAX_CONCURRENT_RECLAIMS,
        },
        slots: snapshot.slots,
        reclaim: {
          ...snapshot.reclaim,
          state: reclaimUiState,
          lastReclaimResult: sanitizedLastReclaim,
          lock: {
            ...snapshot.reclaim.lock,
            errorMessage: sanitizeSchedulerDiagnosticText(snapshot.reclaim.lock.errorMessage),
          },
        },
        memory: buildMemoryView(topStatus.state, snapshot),
        counts,
        retentionDiagnostics: {
          ephemeralProcessScoped: true,
          lastRetentionAction: rawLastRetention
            ? {
                sandboxId: rawLastRetention.sandboxId,
                action: rawLastRetention.action,
                reason: rawLastRetention.reason,
                startedAtMs: rawLastRetention.startedAtMs,
                startedAt: new Date(rawLastRetention.startedAtMs).toISOString(),
                finishedAtMs: rawLastRetention.atMs,
                finishedAt: new Date(rawLastRetention.atMs).toISOString(),
                result: rawLastRetention.result,
                errorCode: rawLastRetention.errorCode ?? null,
              }
            : null,
          lastReclaimResult: sanitizedLastReclaim,
        },
      };
      sendJson(200, body);
      return;
    }

    // 2. PUT /api/v1/sandbox/scheduler/policy
    if (pathname === "/api/v1/sandbox/scheduler/policy") {
      if (request.method !== "PUT") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 PUT 请求。" });
        return;
      }
      assertNoQueryParams(request);
      if (!requireJsonContentType(request)) {
        sendJson(400, { error: "INVALID_INPUT", code: "INVALID_INPUT", message: "Content-Type 必须为 application/json。" });
        return;
      }
      const rawBody = requireJsonObject(await readJsonBody(MAX_SCHEDULER_API_BODY_BYTES));
      const patch = validatePolicyBody(rawBody);
      // Policy persistence in SQLite is intentionally allowed even when Sandbox Runtime is not installed,
      // without starting Worker or invoking Podman.
      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const updatedPolicy = scheduler.updatePolicy(patch);
      const slots = scheduler.getSlotSummary();
      sendJson(200, {
        policy: updatedPolicy,
        slots,
        draining: slots.drainingExcessSlots > 0,
      });
      return;
    }

    // 3. GET /api/v1/sandbox/scheduler/instances
    if (pathname === "/api/v1/sandbox/scheduler/instances") {
      if (request.method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 GET 请求。" });
        return;
      }
      const params = parseExplicitQueryParams(request, ["status", "limit", "offset"]);
      const statusFilter = params.get("status") ?? "all";
      if (!INSTANCE_FILTER_STATUSES.has(statusFilter)) {
        throw new QueryValidationError(`不支持的实例状态筛选值：${statusFilter}`);
      }
      const limit = parseBoundedIntParam(params, "limit", DEFAULT_INSTANCES_PAGE_LIMIT, 1, MAX_LIST_PAGE_LIMIT);
      const offset = parseBoundedIntParam(params, "offset", 0, 0, MAX_LIST_PAGE_OFFSET);

      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const nowMs = scheduler.nowMs();
      const snapshot = scheduler.getSchedulingSnapshot();
      const allInstances = scheduler.listInstances({ includeDestroyed: false });
      const topStatus = classifySchedulerTopStatus(scheduler, snapshot, allInstances);
      const pendingBySandbox = collectPendingActivationBySandbox(scheduler);
      const counts = computeInstanceCounts(allInstances, scheduler);

      const enriched = allInstances.map((inst) =>
        enrichInstanceView(inst, scheduler, snapshot, topStatus.state, nowMs, pendingBySandbox),
      );
      const filtered = enriched.filter((item) => {
        if (statusFilter === "all") return true;
        const abnormal = isAbnormalInstance(item);
        const transitioning = isTransitioningInstance(item, item.activeTransitions);
        if (statusFilter === "abnormal") return abnormal;
        if (abnormal || transitioning) return false;
        if (statusFilter === "running") return item.schedulingState === "running";
        if (statusFilter === "frozen") return item.schedulingState === "frozen";
        if (statusFilter === "hibernated") return item.schedulingState === "hibernated";
        return true;
      });

      const paged = filtered.slice(offset, offset + limit);
      sendJson(200, {
        serverNowMs: nowMs,
        serverNow: new Date(nowMs).toISOString(),
        items: paged,
        total: filtered.length,
        limit,
        offset,
        counts,
      });
      return;
    }

    // 4. GET /api/v1/sandbox/scheduler/instances/:id OR POST /api/v1/sandbox/scheduler/instances/:id/actions
    const instanceMatch = /^\/api\/v1\/sandbox\/scheduler\/instances\/([^/]+)(?:\/(actions))?$/.exec(pathname);
    if (instanceMatch) {
      let sandboxId: string;
      try {
        sandboxId = validateSandboxId(decodeURIComponent(instanceMatch[1]!));
      } catch (err) {
        sendSchedulerError(sendJson, err);
        return;
      }
      const subroute = instanceMatch[2] ?? null;

      if (subroute === null) {
        if (request.method !== "GET") {
          sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 GET 请求。" });
          return;
        }
        assertNoQueryParams(request);
        const scheduler = await ensureScheduler({ waitForFullInit: false });
        const inst = scheduler.getInstance(sandboxId);
        if (!inst || inst.schedulingState === "destroyed" || inst.physicalState === "absent") {
          sendJson(404, {
            error: "SANDBOX_NOT_FOUND",
            code: "SANDBOX_NOT_FOUND",
            message: `未找到沙盒实例 ${sandboxId}。`,
          });
          return;
        }

        const nowMs = scheduler.nowMs();
        const snapshot = scheduler.getSchedulingSnapshot();
        const allInstances = scheduler.listInstances({ includeDestroyed: false });
        const topStatus = classifySchedulerTopStatus(scheduler, snapshot, allInstances);
        const pendingBySandbox = collectPendingActivationBySandbox(scheduler);
        const item = enrichInstanceView(inst, scheduler, snapshot, topStatus.state, nowMs, pendingBySandbox);
        const cached = scheduler.getCachedInstanceRuntimeDetail(sandboxId);
        const activeLeases = scheduler
          .listLeases({ sandboxId, activeOnly: true })
          .map(sanitizeLeaseView);
        const recentRequests = scheduler
          .listRequests({ sandboxId, limit: 10, order: "management" })
          .map(sanitizeRequestView);

        const hasObservedMetrics = Boolean(
          cached &&
            (cached.memoryUsageBytes !== null ||
              cached.writableLayerBytes !== null ||
              cached.homeVolumeBytes !== null ||
              cached.outputVolumeBytes !== null),
        );

        const detailBody: SandboxSchedulerInstanceDetailResponse = {
          serverNowMs: nowMs,
          serverNow: new Date(nowMs).toISOString(),
          instance: item,
          activeLeases,
          resourceLimits: cached?.resources
            ? {
                source: "inspected",
                cpus: cached.resources.cpus,
                memoryBytes: cached.resources.memoryBytes,
                memorySwapBytes: cached.resources.memorySwapBytes,
                pidsLimit: cached.resources.pidsLimit,
                shmBytes: cached.resources.shmBytes,
                networkMode: cached.networkMode,
              }
            : {
                source: "baseline_default",
                cpus: DEFAULT_SANDBOX_CPUS,
                memoryBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
                memorySwapBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
                pidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
                shmBytes: DEFAULT_SANDBOX_SHM_BYTES,
                networkMode: "none",
              },
          observedUsage: {
            available: hasObservedMetrics,
            observedAt: cached?.observedAt ?? null,
            memoryUsageBytes:
              inst.schedulingState === "hibernated" || inst.schedulingState === "degraded_unknown"
                ? null
                : (cached?.memoryUsageBytes ?? null),
            writableLayerBytes: cached?.writableLayerBytes ?? null,
            homeVolumeBytes: cached?.homeVolumeBytes ?? null,
            outputVolumeBytes: cached?.outputVolumeBytes ?? null,
            oomKilled: cached ? cached.oomKilled : null,
            note: hasObservedMetrics
              ? "以上用量来自调度器最近一次容器状态核验快照，实时 CPU 速率与磁盘读写未单独采样。"
              : "当前无已采集的容器实时 CPU、内存或磁盘用量观测数据（读取详情不触发额外容器探测）。",
          },
          persistence: {
            persistentFilesystemRetained: true,
            rootfsPreservationMode: cached?.rootfsPreservationMode ?? null,
            dedicatedVolumes: ["/home/agent", "/output"],
            note:
              inst.schedulingState === "hibernated"
                ? "容器进程已物理停止并释放内存，根文件系统及 /home/agent、/output 持久卷完整保留。"
                : "根文件系统及 /home/agent、/output 专属持久卷受调度生命周期保留。",
          },
          authorization: {
            starcoreId: inst.starcoreId,
            adminInterventionRequired: inst.adminInterventionRequired,
            reconfigurationRequired: inst.reconfigurationRequired,
            quarantineState:
              inst.adminInterventionRequired || inst.schedulingState === "quarantined"
                ? "quarantined"
                : inst.reconfigurationRequired
                  ? "mount_reconfig_pending"
                  : "none",
            mounts: cached?.mounts ?? [],
            reason: sanitizeSchedulerDiagnosticText(
              inst.adminInterventionRequired
                ? inst.lastErrorMessage
                : (cached?.mountReason ?? null),
            ),
          },
          recentRequests,
          diagnostics: {
            lastErrorCode: inst.lastErrorCode,
            lastErrorMessage: item.lastErrorMessage,
            reclaimBackoff:
              snapshot.reclaim.backoff.sandboxes.find((b) => b.sandboxId === sandboxId) ?? null,
          },
        };
        sendJson(200, detailBody);
        return;
      }

      // POST /api/v1/sandbox/scheduler/instances/:id/actions
      if (request.method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 POST 请求。" });
        return;
      }
      assertNoQueryParams(request);
      if (!requireJsonContentType(request)) {
        sendJson(400, { error: "INVALID_INPUT", code: "INVALID_INPUT", message: "Content-Type 必须为 application/json。" });
        return;
      }
      const rawBody = requireJsonObject(await readJsonBody(MAX_SCHEDULER_API_BODY_BYTES));
      const bodyKeys = Object.keys(rawBody);
      if (bodyKeys.length !== 1 || bodyKeys[0] !== "action" || typeof rawBody.action !== "string") {
        sendJson(400, {
          error: "INVALID_INPUT",
          code: "INVALID_INPUT",
          message: "请求体仅允许提供合法的 action 字段（不支持 force 等绕过保护参数）。",
        });
        return;
      }
      const action = rawBody.action;
      if (!ALLOWED_INSTANCE_ACTIONS.has(action)) {
        sendJson(400, {
          error: "INVALID_INPUT",
          code: "INVALID_INPUT",
          message: `不支持的实例调度操作：${action}`,
        });
        return;
      }

      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const snapshotBefore = scheduler.getSchedulingSnapshot();
      const allInstancesBefore = scheduler.listInstances({ includeDestroyed: false });
      const topStatusBefore = classifySchedulerTopStatus(scheduler, snapshotBefore, allInstancesBefore);

      if (topStatusBefore.state === "runtime_uninstalled") {
        sendJson(503, {
          error: "SANDBOX_RUNTIME_UNAVAILABLE",
          code: "SANDBOX_RUNTIME_UNAVAILABLE",
          message: "沙盒运行时未安装，无法执行容器生命周期操作。",
        });
        return;
      }
      if (topStatusBefore.state === "scheduler_initializing") {
        sendJson(503, {
          error: "SANDBOX_SCHEDULER_INITIALIZING",
          code: "SANDBOX_SCHEDULER_INITIALIZING",
          message: "沙盒调度器尚未完成初始化，请稍后重试。",
        });
        return;
      }

      const current = scheduler.getInstance(sandboxId);
      if (!current || current.schedulingState === "destroyed" || current.physicalState === "absent") {
        sendJson(404, {
          error: "SANDBOX_NOT_FOUND",
          code: "SANDBOX_NOT_FOUND",
          message: `未找到沙盒实例 ${sandboxId}。`,
        });
        return;
      }

      // Authoritative backend protection: reclaiming or reclaim-locked instances cannot bypass safety bounds
      if (current.reclaimLaneHeld || current.reclaimLocked || current.schedulingState === "stopping") {
        sendJson(409, {
          error: "SANDBOX_RECLAIM_BUSY",
          code: "SANDBOX_RECLAIM_BUSY",
          message: current.reclaimLocked
            ? "该沙盒处于独立回收通道异常锁定状态，需等待运行时重新对账，禁止绕过安全保护执行操作。"
            : "该沙盒正在独立资源回收通道中执行受控停机，禁止并发操作。",
        });
        return;
      }

      const activeTransitions = scheduler.getActiveTransitions(sandboxId);
      if (isTransitioningInstance(current, activeTransitions)) {
        sendJson(409, {
          error: "SANDBOX_INVALID_STATE",
          code: "SANDBOX_INVALID_STATE",
          message: `沙盒 ${sandboxId} 当前正在进行状态转换（${current.schedulingState}），请等待完成后再操作。`,
        });
        return;
      }

      if (action === "wake" || action === "start") {
        const submitted = scheduler.submitLifecycleActivation(sandboxId, { action });
        const nowMs = scheduler.nowMs();
        const snapAfter = scheduler.getSchedulingSnapshot();
        const allAfter = scheduler.listInstances({ includeDestroyed: false });
        const topAfter = classifySchedulerTopStatus(scheduler, snapAfter, allAfter);
        const pendingAfter = collectPendingActivationBySandbox(scheduler);
        sendJson(202, {
          completed: false,
          queued: true,
          action,
          requestId: submitted.request.requestId,
          request: sanitizeRequestView(submitted.request),
          instance: enrichInstanceView(submitted.instance, scheduler, snapAfter, topAfter.state, nowMs, pendingAfter),
        });
        return;
      }

      // `freeze`, `hibernate`, and `destroy` strictly require 0 active execution leases (no `force=true` ever allowed)
      if (current.activeLeaseCount > 0) {
        sendJson(409, {
          error: "SANDBOX_LEASE_ACTIVE",
          code: "SANDBOX_LEASE_ACTIVE",
          message: `沙盒 ${sandboxId} 当前持有 ${current.activeLeaseCount} 个有效执行租约，禁止手动冻结、休眠或销毁。`,
        });
        return;
      }

      if (action === "freeze") {
        if (current.adminInterventionRequired || current.schedulingState === "quarantined") {
          sendJson(423, {
            error: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            code: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            message: "沙盒处于安全隔离状态，无法执行普通冻结。",
          });
          return;
        }
        if (current.schedulingState !== "running") {
          sendJson(409, {
            error: "SANDBOX_INVALID_STATE",
            code: "SANDBOX_INVALID_STATE",
            message: `仅运行（running）状态的无租约沙盒可手动冻结（当前：${current.schedulingState}）。`,
          });
          return;
        }
        const updated = await scheduler.freezeSandbox(sandboxId, {
          reason: "manual",
          signal: AbortSignal.timeout(25_000),
        });
        const nowMs = scheduler.nowMs();
        const snapAfter = scheduler.getSchedulingSnapshot();
        const allAfter = scheduler.listInstances({ includeDestroyed: false });
        const topAfter = classifySchedulerTopStatus(scheduler, snapAfter, allAfter);
        const pendingAfter = collectPendingActivationBySandbox(scheduler);
        sendJson(200, {
          completed: true,
          queued: false,
          action: "freeze",
          request: null,
          instance: enrichInstanceView(updated, scheduler, snapAfter, topAfter.state, nowMs, pendingAfter),
        });
        return;
      }

      if (action === "hibernate") {
        if (current.adminInterventionRequired || current.schedulingState === "quarantined") {
          sendJson(423, {
            error: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            code: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            message: "沙盒处于安全隔离状态，无法执行普通休眠。",
          });
          return;
        }
        if (current.schedulingState !== "running" && current.schedulingState !== "frozen") {
          sendJson(409, {
            error: "SANDBOX_INVALID_STATE",
            code: "SANDBOX_INVALID_STATE",
            message: `仅运行或冻结状态的无租约沙盒可转入休眠（当前：${current.schedulingState}）。`,
          });
          return;
        }
        if (current.schedulingState === "frozen" && snapshotBefore.reclaim.occupiedReclaims >= MAX_CONCURRENT_RECLAIMS) {
          sendJson(409, {
            error: "SANDBOX_RECLAIM_BUSY",
            code: "SANDBOX_RECLAIM_BUSY",
            message: "独立资源回收通道当前已被占用或异常锁定（1 / 1），请等待当前回收对账完成后再试。",
          });
          return;
        }
        const updated = await scheduler.hibernateSandbox(sandboxId, {
          reason: "manual",
          signal: AbortSignal.timeout(25_000),
        });
        const nowMs = scheduler.nowMs();
        const snapAfter = scheduler.getSchedulingSnapshot();
        const allAfter = scheduler.listInstances({ includeDestroyed: false });
        const topAfter = classifySchedulerTopStatus(scheduler, snapAfter, allAfter);
        const pendingAfter = collectPendingActivationBySandbox(scheduler);
        sendJson(200, {
          completed: true,
          queued: false,
          action: "hibernate",
          request: null,
          instance: enrichInstanceView(updated, scheduler, snapAfter, topAfter.state, nowMs, pendingAfter),
        });
        return;
      }

      // action === "destroy" (strictly force: false; never deletes Storage shared directories or source files)
      const destroyed = await scheduler.destroySandbox(sandboxId, {
        force: false,
        signal: AbortSignal.timeout(30_000),
      });
      scheduler.store.markAgentOwnershipDestroyed(sandboxId, scheduler.nowMs());
      sendJson(200, {
        completed: true,
        queued: false,
        action: "destroy",
        request: null,
        destroyedSandboxId: destroyed.sandboxId,
      });
      return;
    }

    // 5. GET /api/v1/sandbox/scheduler/requests
    if (pathname === "/api/v1/sandbox/scheduler/requests") {
      if (request.method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 GET 请求。" });
        return;
      }
      const params = parseExplicitQueryParams(request, ["status", "sandboxId", "limit", "offset"]);
      const statusParam = params.get("status") ?? "all";
      if (!Object.hasOwn(REQUEST_FILTER_MAP, statusParam)) {
        throw new QueryValidationError(`不支持的请求状态筛选值：${statusParam}`);
      }
      let filterSandboxId: string | undefined;
      const rawSandboxId = params.get("sandboxId");
      if (rawSandboxId !== undefined) {
        try {
          filterSandboxId = validateSandboxId(rawSandboxId);
        } catch {
          throw new QueryValidationError("查询参数 sandboxId 格式不合法。");
        }
      }
      const limit = parseBoundedIntParam(params, "limit", DEFAULT_REQUESTS_PAGE_LIMIT, 1, MAX_LIST_PAGE_LIMIT);
      const offset = parseBoundedIntParam(params, "offset", 0, 0, MAX_LIST_PAGE_OFFSET);

      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const nowMs = scheduler.nowMs();
      const mappedStatuses = REQUEST_FILTER_MAP[statusParam]!;
      const filterOpts = {
        ...(filterSandboxId ? { sandboxId: filterSandboxId } : {}),
        ...(mappedStatuses.length > 0 ? { status: mappedStatuses } : {}),
      };
      const total = scheduler.countRequests(filterOpts);
      const items = scheduler
        .listRequests({
          ...filterOpts,
          limit,
          offset,
          order: "management",
        })
        .map(sanitizeRequestView);

      sendJson(200, {
        serverNowMs: nowMs,
        serverNow: new Date(nowMs).toISOString(),
        items,
        total,
        limit,
        offset,
      });
      return;
    }

    // 6. GET /api/v1/sandbox/scheduler/requests/:id OR POST /api/v1/sandbox/scheduler/requests/:id/cancel
    const requestMatch = /^\/api\/v1\/sandbox\/scheduler\/requests\/([^/]+)(?:\/(cancel))?$/.exec(pathname);
    if (requestMatch) {
      let requestId: string;
      try {
        requestId = validateSchedulerRequestId(decodeURIComponent(requestMatch[1]!));
      } catch (err) {
        sendSchedulerError(sendJson, err);
        return;
      }
      const subroute = requestMatch[2] ?? null;

      if (subroute === null) {
        if (request.method !== "GET") {
          sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 GET 请求。" });
          return;
        }
        assertNoQueryParams(request);
        const scheduler = await ensureScheduler({ waitForFullInit: false });
        const reqView = scheduler.getRequest(requestId);
        if (!reqView) {
          sendJson(404, {
            error: "SANDBOX_REQUEST_NOT_FOUND",
            code: "SANDBOX_REQUEST_NOT_FOUND",
            message: `未找到调度请求 ${requestId}。`,
          });
          return;
        }
        const leaseView = reqView.leaseId ? scheduler.getLease(reqView.leaseId) : null;
        const nowMs = scheduler.nowMs();
        sendJson(200, {
          serverNowMs: nowMs,
          serverNow: new Date(nowMs).toISOString(),
          request: sanitizeRequestView(reqView),
          lease: leaseView ? sanitizeLeaseView(leaseView) : null,
        });
        return;
      }

      // POST /api/v1/sandbox/scheduler/requests/:id/cancel
      if (request.method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", code: "METHOD_NOT_ALLOWED", message: "仅支持 POST 请求。" });
        return;
      }
      assertNoQueryParams(request);
      if (!requireJsonContentType(request)) {
        sendJson(400, { error: "INVALID_INPUT", code: "INVALID_INPUT", message: "Content-Type 必须为 application/json。" });
        return;
      }
      const rawBody = requireJsonObject(await readJsonBody(MAX_SCHEDULER_API_BODY_BYTES));
      if (Object.keys(rawBody).length > 0) {
        sendJson(400, { error: "INVALID_INPUT", code: "INVALID_INPUT", message: "取消请求不允许携带额外字段。" });
        return;
      }

      const scheduler = await ensureScheduler({ waitForFullInit: false });
      const existing = scheduler.getRequest(requestId);
      if (!existing) {
        sendJson(404, {
          error: "SANDBOX_REQUEST_NOT_FOUND",
          code: "SANDBOX_REQUEST_NOT_FOUND",
          message: `未找到调度请求 ${requestId}。`,
        });
        return;
      }

      // Only queued waiting requests can be cancelled via WebUI; already-executing/terminal tasks
      // must NEVER be disguised as cancelled or interrupted mid-execution.
      if (existing.status !== "queued") {
        sendJson(409, {
          error: "SANDBOX_REQUEST_INVALID_STATE",
          code: "SANDBOX_REQUEST_INVALID_STATE",
          message:
            existing.status === "preparing" || existing.status === "executing"
              ? `请求 ${requestId} 已进入执行阶段（${existing.status}），不能作为排队请求取消。`
              : `请求 ${requestId} 当前状态为 ${existing.status}，无需取消。`,
          request: sanitizeRequestView(existing),
        });
        return;
      }

      scheduler.cancelRequest(requestId, "管理员通过调度管理界面取消等待请求。");
      const updated = scheduler.getRequest(requestId) ?? existing;
      if (updated.status !== "cancelled") {
        sendJson(409, {
          error: "SANDBOX_REQUEST_INVALID_STATE",
          code: "SANDBOX_REQUEST_INVALID_STATE",
          message: `请求 ${requestId} 在取消时状态已变更为 ${updated.status}。`,
          request: sanitizeRequestView(updated),
        });
        return;
      }

      sendJson(200, {
        cancelled: true,
        request: sanitizeRequestView(updated),
      });
      return;
    }

    sendJson(404, {
      error: "NOT_FOUND",
      code: "NOT_FOUND",
      message: "未知的沙盒调度管理接口。",
    });
  } catch (err) {
    sendSchedulerError(sendJson, err);
  }
}
