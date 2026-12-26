import { randomUUID } from "node:crypto";
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_EXEC_TIMEOUT_MS,
  SandboxRuntimeError,
  validateSandboxId,
  type SandboxRuntime,
  type SandboxRuntimeState,
} from "./sandbox-runtime.js";
import { SandboxScheduler } from "./sandbox-scheduler.js";
import {
  SandboxSchedulerError,
  type SandboxAgentOwnershipView,
  type SandboxScheduledInstanceView,
} from "./sandbox-scheduler-store.js";
import {
  ExtensionError,
  type SandboxCallerIdentity,
  type SandboxCommandExecReasonCode,
  type SandboxCreateServiceInput,
  type SandboxCreateServiceResult,
  type SandboxDestroyServiceResult,
  type SandboxExecuteServiceInput,
  type SandboxExecuteServiceResult,
  type SandboxInspectObservationSource,
  type SandboxInspectServiceResult,
  type SandboxListResult,
  type SandboxOwnedInstanceSummary,
  type SandboxServiceStatusProjection,
  type SandboxStatusReasonCode,
} from "./starcore.js";
import type { SandboxServiceBackend } from "./starcore-services.js";

export const SANDBOX_PROVIDER_STARCORE_ID = "sandbox";
export const SANDBOX_EXECUTE_CAPABILITY_ID = "tool:sandbox:sandbox_execute";
export const CANONICAL_MAIN_AGENT_ID = "stardust-main";

export const DEFAULT_MAX_OWNED_SANDBOXES = 8;
export const DEFAULT_MAX_CREATES_PER_WINDOW = 6;
export const DEFAULT_CREATE_WINDOW_MS = 60_000;
export const DEFAULT_MAX_QUEUED_AGENT_REQUESTS = 16;
export const DEFAULT_MIN_FREE_DISK_BYTES = 256 * 1024 * 1024; // 256 MiB
export const DEFAULT_AGENT_EXEC_TIMEOUT_MS = DEFAULT_EXEC_TIMEOUT_MS; // 30_000 ms
export const MAX_AGENT_EXEC_TIMEOUT_MS = 300_000; // 5 minutes per command call
export const DEFAULT_AGENT_STREAM_MAX_BYTES = 16 * 1024; // 16 KiB per stream
export const MAX_AGENT_STREAM_MAX_BYTES = 32 * 1024; // 32 KiB per stream
export const MAX_AGENT_COMMAND_BYTES = 32 * 1024; // 32 KiB command / argv ceiling
export const MAX_AGENT_STDIN_BYTES = 64 * 1024; // 64 KiB stdin ceiling

export interface SandboxAgentExecutionLimits {
  readonly maxOwnedSandboxes?: number;
  readonly maxCreatesPerWindow?: number;
  readonly createWindowMs?: number;
  readonly maxQueuedAgentRequests?: number;
  readonly minFreeDiskBytes?: number;
  readonly defaultExecTimeoutMs?: number;
  readonly maxExecTimeoutMs?: number;
  readonly defaultStreamOutputBytes?: number;
  readonly maxStreamOutputBytes?: number;
}

export interface CreateSandboxAgentServiceOptions {
  readonly sandboxRuntime: SandboxRuntime;
  readonly hasActiveSandboxRuntime: boolean;
  readonly useWorkerBridge: boolean;
  readonly getExistingScheduler: () => SandboxScheduler | undefined;
  readonly ensureScheduler: () => Promise<SandboxScheduler>;
  readonly isSandboxStarcoreActive: () => boolean;
  readonly clock?: () => number;
  readonly limits?: SandboxAgentExecutionLimits;
}

export class SandboxAgentServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly unknownOutcome: boolean;

  constructor(code: string, status: number, message: string, unknownOutcome = false) {
    super(message);
    this.name = "SandboxAgentServiceError";
    this.code = code;
    this.status = status;
    this.unknownOutcome = unknownOutcome;
  }
}

function isPodmanMissingError(msg: string | null | undefined): boolean {
  return Boolean(
    msg &&
      /未找到\s*podman|未检测到\s*podman|podman\s*未安装|podman binary not found|ENOENT.*\bpodman\b/i.test(
        msg,
      ),
  );
}

export function sanitizeSandboxAgentDiagnostic(
  raw: string | null | undefined,
  maxBytes = 320,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(
      /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)\s*[=:]\s*)([^\s,;'"`]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b[0-9a-f]{48,128}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\/(?:var\/lib|run|etc)\/stardust-sandbox[^\s,;'"`)]*/gi, "[REDACTED_HOST_PATH]")
    .replace(/[A-Za-z]:\\[^\s,;'"`)]*/g, "[REDACTED_HOST_PATH]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;
  let out = "";
  let used = 0;
  for (const ch of cleaned) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes - 3) break;
    out += ch;
    used += b;
  }
  return `${out}...`;
}

function truncateUtf8Stream(
  value: string,
  maxBytes: number,
): { text: string; bytes: number; truncated: boolean } {
  const totalBytes = Buffer.byteLength(value, "utf8");
  if (totalBytes <= maxBytes) {
    return { text: value, bytes: totalBytes, truncated: false };
  }
  let out = "";
  let used = 0;
  for (const ch of value) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return { text: out, bytes: used, truncated: true };
}

function normalizeMainAgentId(agentId: string): string | null {
  if (agentId === "stardust-main" || agentId === "stardust") {
    return CANONICAL_MAIN_AGENT_ID;
  }
  return null;
}

function isCallerAllowedForExecution(caller: SandboxCallerIdentity): boolean {
  if (caller.starcoreId !== SANDBOX_PROVIDER_STARCORE_ID) return false;
  if (normalizeMainAgentId(caller.agentId) === null) return false;
  if (caller.source.kind === "lifecycle" || !("channelId" in caller.source)) return false;
  const ch = caller.source.channelId;
  return ch === "web" || ch === "web-chat" || ch === "local" || ch === "sandbox";
}

function isInstanceReusable(inst: SandboxScheduledInstanceView | null): boolean {
  if (!inst) return false;
  if (inst.adminInterventionRequired) return false;
  return (
    inst.schedulingState !== "destroyed" &&
    inst.schedulingState !== "destroying" &&
    inst.schedulingState !== "quarantined" &&
    inst.schedulingState !== "degraded_unknown" &&
    inst.physicalState !== "absent" &&
    inst.physicalState !== "unknown" &&
    inst.physicalState !== "error"
  );
}

export function createSandboxAgentService(
  options: CreateSandboxAgentServiceOptions,
): SandboxServiceBackend & {
  projectReadonlyStatus: (
    caller?: SandboxCallerIdentity,
    hasExecPermission?: boolean,
  ) => SandboxServiceStatusProjection;
} {
  const now = options.clock ?? (() => Date.now());
  const maxOwnedSandboxes = Math.max(
    1,
    Math.min(64, Math.trunc(options.limits?.maxOwnedSandboxes ?? DEFAULT_MAX_OWNED_SANDBOXES)),
  );
  const maxCreatesPerWindow = Math.max(
    1,
    Math.min(64, Math.trunc(options.limits?.maxCreatesPerWindow ?? DEFAULT_MAX_CREATES_PER_WINDOW)),
  );
  const createWindowMs = Math.max(
    1_000,
    Math.min(3_600_000, Math.trunc(options.limits?.createWindowMs ?? DEFAULT_CREATE_WINDOW_MS)),
  );
  const maxQueuedAgentRequests = Math.max(
    1,
    Math.min(
      512,
      Math.trunc(options.limits?.maxQueuedAgentRequests ?? DEFAULT_MAX_QUEUED_AGENT_REQUESTS),
    ),
  );
  const minFreeDiskBytes = Math.max(
    0,
    Math.trunc(options.limits?.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES),
  );
  const maxExecTimeoutMs = Math.max(
    1_000,
    Math.min(
      MAX_EXEC_TIMEOUT_MS,
      Math.trunc(options.limits?.maxExecTimeoutMs ?? MAX_AGENT_EXEC_TIMEOUT_MS),
    ),
  );
  const defaultExecTimeoutMs = Math.max(
    1_000,
    Math.min(
      maxExecTimeoutMs,
      Math.trunc(options.limits?.defaultExecTimeoutMs ?? DEFAULT_AGENT_EXEC_TIMEOUT_MS),
    ),
  );
  const maxStreamOutputBytes = Math.max(
    1_024,
    Math.min(
      MAX_AGENT_STREAM_MAX_BYTES,
      Math.trunc(options.limits?.maxStreamOutputBytes ?? MAX_AGENT_STREAM_MAX_BYTES),
    ),
  );
  const defaultStreamOutputBytes = Math.max(
    1_024,
    Math.min(
      maxStreamOutputBytes,
      Math.trunc(options.limits?.defaultStreamOutputBytes ?? DEFAULT_AGENT_STREAM_MAX_BYTES),
    ),
  );

  const createTimestamps: number[] = [];
  const destroyingSandboxes = new Set<string>();
  let inFlightAgentMutations = 0;

  function assertAuthorizedCaller(caller: SandboxCallerIdentity): {
    ownerAgentId: string;
    providerStarcoreId: string;
    channel: string;
  } {
    const ownerAgentId = normalizeMainAgentId(caller.agentId);
    if (!ownerAgentId || !isCallerAllowedForExecution(caller)) {
      throw new ExtensionError(
        "SANDBOX_CALLER_UNAUTHORIZED",
        403,
        "当前调用主体或渠道无权使用 Agent 沙盒执行服务。",
      );
    }
    return {
      ownerAgentId,
      providerStarcoreId: caller.starcoreId,
      channel: "channelId" in caller.source ? caller.source.channelId : "lifecycle",
    };
  }

  function projectReadonlyStatus(
    caller?: SandboxCallerIdentity,
    hasExecPermission = false,
  ): SandboxServiceStatusProjection {
    const starcoreActive = options.isSandboxStarcoreActive();
    const agentExposureEnabled = Boolean(starcoreActive);
    const executionInterfaceOpen = Boolean(
      hasExecPermission &&
        (!caller || caller.starcoreId === SANDBOX_PROVIDER_STARCORE_ID) &&
        starcoreActive,
    );
    const requestExecutionAuthorized = Boolean(
      executionInterfaceOpen &&
        caller &&
        isCallerAllowedForExecution(caller) &&
        (caller.isCapabilityAuthorized
          ? caller.isCapabilityAuthorized(SANDBOX_EXECUTE_CAPABILITY_ID)
          : true),
    );

    const buildProjection = (params: {
      state: SandboxServiceStatusProjection["state"];
      platformSupported: boolean;
      runtimeConfigured: boolean;
      runtimeReady: boolean;
      schedulerReady: boolean;
      reasonCode: SandboxStatusReasonCode;
      capacity: SandboxServiceStatusProjection["capacity"];
    }): SandboxServiceStatusProjection => {
      const commandExecAvailable = Boolean(
        params.state === "ready" &&
          params.runtimeReady &&
          params.schedulerReady &&
          agentExposureEnabled &&
          executionInterfaceOpen &&
          requestExecutionAuthorized,
      );
      const commandExecReasonCode: SandboxCommandExecReasonCode = commandExecAvailable
        ? "READY"
        : params.state !== "ready"
          ? params.reasonCode
          : !agentExposureEnabled || !executionInterfaceOpen
            ? "COMMAND_EXEC_NOT_EXPOSED"
            : !requestExecutionAuthorized
              ? "EXECUTION_PERMISSION_DENIED"
              : "READY";
      return Object.freeze({
        state: params.state,
        platformSupported: params.platformSupported,
        runtimeConfigured: params.runtimeConfigured,
        runtimeReady: params.runtimeReady,
        schedulerReady: params.schedulerReady,
        statusReadAvailable: true,
        commandExecAvailable,
        agentExposureEnabled,
        executionInterfaceOpen,
        requestExecutionAuthorized,
        reasonCode: params.reasonCode,
        commandExecReasonCode,
        capacity: params.capacity,
      });
    };

    const cachedCaps =
      typeof options.sandboxRuntime.getCachedCapabilities === "function"
        ? options.sandboxRuntime.getCachedCapabilities()
        : null;
    const effectivePlatform = cachedCaps?.platform ?? process.platform;
    if (effectivePlatform !== "linux") {
      return buildProjection({
        state: "unsupported_platform",
        platformSupported: false,
        runtimeConfigured: false,
        runtimeReady: false,
        schedulerReady: false,
        reasonCode: "PLATFORM_UNSUPPORTED",
        capacity: null,
      });
    }

    const scheduler = options.getExistingScheduler();
    const health = scheduler ? scheduler.getRuntimeHealthSnapshot() : null;
    const caps = health?.runtimeCapabilities ?? cachedCaps;

    const detectedUninstalled =
      !options.hasActiveSandboxRuntime ||
      (health !== null && !health.runtimeConfigured) ||
      (caps !== null &&
        !caps.workerBridge.configured &&
        caps.probeMode !== "unprobed" &&
        !caps.podmanInstalled) ||
      ((caps === null || !caps.workerBridge.configured) &&
        health?.lastRuntimeReachable === false &&
        isPodmanMissingError(health.lastRuntimeError?.message));

    if (detectedUninstalled) {
      return buildProjection({
        state: "runtime_unconfigured",
        platformSupported: true,
        runtimeConfigured: false,
        runtimeReady: false,
        schedulerReady: false,
        reasonCode: "RUNTIME_NOT_INSTALLED",
        capacity: null,
      });
    }

    if (caps?.status === "unavailable") {
      const workerBridgeBroken =
        Boolean(caps.workerBridge.configured) && caps.workerBridge.connected === false;
      return buildProjection({
        state: "unavailable",
        platformSupported: true,
        runtimeConfigured: true,
        runtimeReady: false,
        schedulerReady: false,
        reasonCode: workerBridgeBroken ? "WORKER_UNREACHABLE" : "RUNTIME_UNAVAILABLE",
        capacity: null,
      });
    }

    if (caps?.status === "degraded") {
      return buildProjection({
        state: "unavailable",
        platformSupported: true,
        runtimeConfigured: true,
        runtimeReady: false,
        schedulerReady: Boolean(scheduler && health?.initialized && !health?.initializing),
        reasonCode: "RUNTIME_CAPABILITY_DEGRADED",
        capacity: null,
      });
    }

    if (
      !scheduler ||
      !health ||
      !health.initialized ||
      health.initializing ||
      (caps !== null && (caps.probeMode === "unprobed" || caps.status === "unknown"))
    ) {
      const runtimeProbedReady =
        caps !== null && caps.probeMode !== "unprobed" && caps.status === "available";
      return buildProjection({
        state: "scheduler_not_ready",
        platformSupported: true,
        runtimeConfigured: true,
        runtimeReady: runtimeProbedReady,
        schedulerReady: false,
        reasonCode: "SCHEDULER_NOT_INITIALIZED",
        capacity: null,
      });
    }

    const schedSnap = scheduler.getSchedulingSnapshot();
    const capacity = Object.freeze({
      maxConcurrentRunning: schedSnap.slots.maxConcurrentRunning,
      occupiedSlots: schedSnap.slots.occupiedSlots,
      availableSlots: schedSnap.slots.availableSlots,
      queuedRequests: schedSnap.slots.queuedRequests,
    });

    const reconcileFailures = schedSnap.retention?.reconcileFailures ?? 0;
    if (health.lastRuntimeReachable === false || reconcileFailures > 0) {
      const isWorkerMode = Boolean(caps?.workerBridge.configured || options.useWorkerBridge);
      return buildProjection({
        state: "unavailable",
        platformSupported: true,
        runtimeConfigured: true,
        runtimeReady: false,
        schedulerReady: false,
        reasonCode: isWorkerMode ? "WORKER_UNREACHABLE" : "RUNTIME_UNAVAILABLE",
        capacity,
      });
    }

    if (schedSnap.reclaim.lock.locked) {
      return buildProjection({
        state: "unavailable",
        platformSupported: true,
        runtimeConfigured: true,
        runtimeReady: true,
        schedulerReady: false,
        reasonCode: "SCHEDULER_DEGRADED",
        capacity,
      });
    }

    return buildProjection({
      state: "ready",
      platformSupported: true,
      runtimeConfigured: true,
      runtimeReady: true,
      schedulerReady: true,
      reasonCode: "READY",
      capacity,
    });
  }

  async function requireReadySchedulerForOperation(
    signal: AbortSignal,
    opts?: { allowReadWhenNotReady?: boolean },
  ): Promise<SandboxScheduler> {
    signal.throwIfAborted();
    const cachedCaps =
      typeof options.sandboxRuntime.getCachedCapabilities === "function"
        ? options.sandboxRuntime.getCachedCapabilities()
        : null;
    const effectivePlatform = cachedCaps?.platform ?? process.platform;
    if (effectivePlatform !== "linux") {
      throw new SandboxAgentServiceError(
        "PLATFORM_UNSUPPORTED",
        503,
        "当前宿主平台不支持 Linux Sandbox 基础设施。",
      );
    }
    if (!options.hasActiveSandboxRuntime) {
      throw new SandboxAgentServiceError(
        "RUNTIME_NOT_INSTALLED",
        503,
        "Sandbox Runtime 尚未安装或配置。",
      );
    }

    const scheduler = await options.ensureScheduler();
    signal.throwIfAborted();

    if (opts?.allowReadWhenNotReady) {
      return scheduler;
    }

    const postInitCaps =
      typeof options.sandboxRuntime.getCachedCapabilities === "function"
        ? options.sandboxRuntime.getCachedCapabilities()
        : null;
    if (
      (postInitCaps !== null &&
        (postInitCaps.probeMode === "unprobed" || postInitCaps.status === "unknown") &&
        typeof options.sandboxRuntime.probe === "function") ||
      (typeof options.sandboxRuntime.hasPendingVerificationReportChange === "function" &&
        options.sandboxRuntime.hasPendingVerificationReportChange())
    ) {
      await options.sandboxRuntime.probe({ mode: "lightweight", signal });
      signal.throwIfAborted();
    }

    let status = projectReadonlyStatus();
    const recoveredCaps =
      typeof options.sandboxRuntime.getCachedCapabilities === "function"
        ? options.sandboxRuntime.getCachedCapabilities()
        : null;
    if (
      recoveredCaps?.status === "available" &&
      recoveredCaps.probeMode === "verified" &&
      (status.reasonCode === "WORKER_UNREACHABLE" || status.reasonCode === "SCHEDULER_DEGRADED")
    ) {
      // A successful runtime probe does not reconcile scheduler state. Reconcile through
      // the real Runtime before clearing stale reachability or retention failure state.
      await scheduler.reconcile({ signal });
      signal.throwIfAborted();
      status = projectReadonlyStatus();
    }
    if (status.state !== "ready") {
      throw new SandboxAgentServiceError(
        status.reasonCode,
        503,
        status.reasonCode === "RUNTIME_CAPABILITY_DEGRADED"
          ? "Sandbox Runtime 当前处于安全能力降级状态（degraded），禁止普通 Agent 执行绕过安全准入。"
          : status.reasonCode === "WORKER_UNREACHABLE"
            ? "Sandbox Runtime Worker 当前不可达。"
            : status.reasonCode === "SCHEDULER_DEGRADED"
              ? "Sandbox 调度器独立回收通道处于保守锁定状态，暂不可执行新操作。"
              : status.reasonCode === "SCHEDULER_NOT_INITIALIZED"
                ? "Sandbox 调度器尚未完成初始化。"
                : "Sandbox Runtime 当前不可用。",
      );
    }
    return scheduler;
  }

  function resolveVerifiedOwnership(
    scheduler: SandboxScheduler,
    rawSandboxId: string,
    ownerAgentId: string,
    providerStarcoreId: string,
  ): { validId: string; ownership: SandboxAgentOwnershipView; instance: SandboxScheduledInstanceView } {
    let validId: string;
    try {
      validId = validateSandboxId(rawSandboxId);
    } catch {
      throw new SandboxAgentServiceError("SANDBOX_INVALID_ID", 400, "无效的沙盒引用标识。");
    }

    const ownership = scheduler.store.getAgentOwnership(validId);
    if (
      !ownership ||
      ownership.ownerAgentId !== ownerAgentId ||
      ownership.providerStarcoreId !== providerStarcoreId
    ) {
      throw new SandboxAgentServiceError(
        "SANDBOX_OWNERSHIP_MISMATCH",
        403,
        "无权访问该沙盒引用，或该实例不属于当前 Agent 归属范围。",
      );
    }

    if (ownership.destroyedAtMs !== null) {
      throw new SandboxAgentServiceError(
        "SANDBOX_DESTROYED",
        410,
        `沙盒 ${validId} 已被销毁，旧引用已失效；如需新环境请调用 sandbox_create。`,
      );
    }

    const inst = scheduler.getInstance(validId);
    if (!inst || inst.schedulingState === "destroyed" || inst.physicalState === "absent") {
      scheduler.store.markAgentOwnershipDestroyed(validId, scheduler.nowMs());
      throw new SandboxAgentServiceError(
        "SANDBOX_DESTROYED",
        410,
        `沙盒 ${validId} 已不存在或已被销毁，旧引用已失效；如需新环境请调用 sandbox_create。`,
      );
    }

    return { validId, ownership, instance: inst };
  }

  function collectActiveOwnedRecords(
    scheduler: SandboxScheduler,
    ownerAgentId: string,
    providerStarcoreId: string,
  ): { ownership: SandboxAgentOwnershipView; instance: SandboxScheduledInstanceView }[] {
    const rawOwned = scheduler.store.listAgentOwnedSandboxes({
      ownerAgentId,
      providerStarcoreId,
      includeDestroyed: false,
    });
    const active: {
      ownership: SandboxAgentOwnershipView;
      instance: SandboxScheduledInstanceView;
    }[] = [];
    for (const record of rawOwned) {
      const inst = scheduler.getInstance(record.sandboxId);
      if (!inst || inst.schedulingState === "destroyed" || inst.physicalState === "absent") {
        scheduler.store.markAgentOwnershipDestroyed(record.sandboxId, scheduler.nowMs());
        continue;
      }
      active.push({ ownership: record, instance: inst });
    }
    return active;
  }

  function mapErrorToServiceError(
    err: unknown,
    opts?: { scheduler?: SandboxScheduler; requestId?: string; signal?: AbortSignal },
  ): SandboxAgentServiceError {
    if (err instanceof SandboxAgentServiceError) return err;
    if (err instanceof ExtensionError) {
      return new SandboxAgentServiceError(
        err.code,
        err.status,
        sanitizeSandboxAgentDiagnostic(err.message) ?? err.code,
      );
    }

    const reqRow =
      opts?.scheduler && opts.requestId ? opts.scheduler.getRequest(opts.requestId) : null;
    const wasDispatched = Boolean(reqRow?.execDispatched);

    if (err instanceof SandboxSchedulerError || err instanceof SandboxRuntimeError) {
      const cancelled =
        err.code === "SANDBOX_REQUEST_CANCELLED" ||
        err.code === "SANDBOX_EXEC_CANCELLED" ||
        Boolean(opts?.signal?.aborted && !wasDispatched);
      if (cancelled) {
        return new SandboxAgentServiceError(
          err.code === "SANDBOX_EXEC_CANCELLED"
            ? "SANDBOX_EXEC_CANCELLED"
            : "SANDBOX_REQUEST_CANCELLED",
          499,
          sanitizeSandboxAgentDiagnostic(err.message) ?? "沙盒操作已取消。",
        );
      }
      if (
        wasDispatched &&
        (err.code === "SANDBOX_RUNTIME_UNAVAILABLE" ||
          err.code === "SANDBOX_SCHEDULER_CLOSED" ||
          reqRow?.status === "unknown_outcome")
      ) {
        return new SandboxAgentServiceError(
          "UNKNOWN_OUTCOME",
          503,
          "沙盒命令已下发，但因连接中断或服务停止无法确认最终结果；系统不会自动重放该命令。",
          true,
        );
      }
      return new SandboxAgentServiceError(
        err.code,
        err.status,
        sanitizeSandboxAgentDiagnostic(err.message) ?? "沙盒操作失败。",
      );
    }

    if (opts?.signal?.aborted && !wasDispatched) {
      return new SandboxAgentServiceError("SANDBOX_REQUEST_CANCELLED", 499, "沙盒操作已取消。");
    }
    if (wasDispatched) {
      return new SandboxAgentServiceError(
        "UNKNOWN_OUTCOME",
        503,
        "沙盒命令已下发，但执行过程中发生未知中断；系统不会自动重放该命令。",
        true,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    return new SandboxAgentServiceError(
      "SANDBOX_COMMAND_FAILED",
      503,
      sanitizeSandboxAgentDiagnostic(msg) ?? "沙盒操作失败。",
    );
  }

  return {
    projectReadonlyStatus,

    getExposure(caller) {
      const status = projectReadonlyStatus(caller, true);
      return {
        agentExposureEnabled: status.agentExposureEnabled,
        available: status.commandExecAvailable,
        reason: status.agentExposureEnabled
          ? status.commandExecReasonCode
          : "SANDBOX_AGENT_EXPOSURE_DISABLED",
      };
    },

    getStatus(caller, hasExecPermission) {
      return projectReadonlyStatus(caller, hasExecPermission);
    },

    async listSandboxes(caller, listOptions, signal): Promise<SandboxListResult> {
      const { ownerAgentId, providerStarcoreId } = assertAuthorizedCaller(caller);
      const limit = Math.max(1, Math.min(50, Math.trunc(listOptions?.limit ?? 20)));
      const offset = Math.max(0, Math.min(1000, Math.trunc(listOptions?.offset ?? 0)));

      let scheduler = options.getExistingScheduler();
      if (!scheduler) {
        const cachedCaps =
          typeof options.sandboxRuntime.getCachedCapabilities === "function"
            ? options.sandboxRuntime.getCachedCapabilities()
            : null;
        const effectivePlatform = cachedCaps?.platform ?? process.platform;
        if (effectivePlatform !== "linux" || !options.hasActiveSandboxRuntime) {
          return {
            items: [],
            total: 0,
            limit,
            offset,
            maxOwnedSandboxes,
          };
        }
        scheduler = await requireReadySchedulerForOperation(signal, { allowReadWhenNotReady: true });
      }

      const active = collectActiveOwnedRecords(scheduler, ownerAgentId, providerStarcoreId);
      const sliced = active.slice(offset, offset + limit);
      const items: SandboxOwnedInstanceSummary[] = sliced.map(({ ownership, instance }) => ({
        sandboxId: ownership.sandboxId,
        displayName: instance.displayName ?? ownership.displayName,
        purpose: ownership.purpose,
        schedulingState: instance.schedulingState,
        physicalState: instance.physicalState,
        reusable: isInstanceReusable(instance),
        activeLeaseCount: instance.activeLeaseCount,
        createdAt: ownership.createdAt,
        lastUsedAt: ownership.lastUsedAt,
      }));

      return {
        items,
        total: active.length,
        limit,
        offset,
        maxOwnedSandboxes,
      };
    },

    async createSandbox(caller, input, signal): Promise<SandboxCreateServiceResult> {
      const { ownerAgentId, providerStarcoreId, channel } = assertAuthorizedCaller(caller);
      const scheduler = await requireReadySchedulerForOperation(signal);

      const activeOwned = collectActiveOwnedRecords(scheduler, ownerAgentId, providerStarcoreId);
      if (activeOwned.length >= maxOwnedSandboxes) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INSTANCE_LIMIT_EXCEEDED",
          429,
          `当前已拥有 ${activeOwned.length} 个活跃沙盒（上限 ${maxOwnedSandboxes}），请复用已有沙盒或先调用 sandbox_destroy 释放不再需要的环境。`,
        );
      }

      const nowMs = now();
      while (createTimestamps.length > 0 && nowMs - createTimestamps[0]! >= createWindowMs) {
        createTimestamps.shift();
      }
      if (createTimestamps.length >= maxCreatesPerWindow) {
        throw new SandboxAgentServiceError(
          "SANDBOX_CREATE_RATE_LIMITED",
          429,
          `短时间内创建沙盒过于频繁（窗口上限 ${maxCreatesPerWindow} 次），请优先复用已有沙盒。`,
        );
      }

      if (inFlightAgentMutations >= maxQueuedAgentRequests) {
        throw new SandboxAgentServiceError(
          "SANDBOX_AGENT_QUEUE_FULL",
          429,
          `当前排队或执行中的 Agent 沙盒操作已达上限（${maxQueuedAgentRequests}），请等待在途操作完成。`,
        );
      }

      const caps =
        typeof options.sandboxRuntime.getCachedCapabilities === "function"
          ? options.sandboxRuntime.getCachedCapabilities()
          : null;
      const freeBytes =
        caps?.diskProtection?.filesystemAvailableBytes ?? caps?.filesystemAvailableBytes ?? null;
      if (typeof freeBytes === "number" && freeBytes >= 0 && freeBytes < minFreeDiskBytes) {
        throw new SandboxAgentServiceError(
          "SANDBOX_DISK_SPACE_LOW",
          507,
          "Sandbox 运行时可用磁盘空间低于安全阈值，拒绝创建新沙盒实例。",
        );
      }

      const sandboxId = `sbx-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const requestId = `sreq-create-${randomUUID()}`;
      const displayName =
        typeof input?.displayName === "string" && input.displayName.trim()
          ? input.displayName.trim().slice(0, 80)
          : undefined;
      const purpose =
        typeof input?.purpose === "string" && input.purpose.trim()
          ? input.purpose.trim().slice(0, 200)
          : undefined;

      createTimestamps.push(nowMs);
      inFlightAgentMutations++;
      try {
        const created = await scheduler.createSandbox({
          id: sandboxId,
          requestId,
          ...(displayName ? { displayName } : {}),
          networkMode: "none",
          allowDegradedForAdminVerify: false,
          autoStart: false,
          ...(input?.onStageChange
            ? { onStageChange: stage => input.onStageChange!(stage) }
            : {}),
          signal,
        });

        const ownership = scheduler.store.recordAgentOwnership(
          {
            sandboxId: created.sandboxId,
            ownerAgentId,
            providerStarcoreId,
            storageStarcoreId: null,
            createdByChannel: channel,
            createdByConversationId:
              "conversationId" in caller.source ? (caller.source.conversationId ?? null) : null,
            createdByRequestId: caller.requestId ?? null,
            displayName: displayName ?? null,
            purpose: purpose ?? null,
          },
          scheduler.nowMs(),
        );

        return {
          sandboxId: created.sandboxId,
          displayName: created.displayName ?? ownership.displayName,
          purpose: ownership.purpose,
          schedulingState: created.schedulingState,
          physicalState: created.physicalState,
          reusable: isInstanceReusable(created),
          networkMode: "none",
          createdAt: ownership.createdAt,
        };
      } catch (err) {
        throw mapErrorToServiceError(err, { scheduler, requestId, signal });
      } finally {
        inFlightAgentMutations = Math.max(0, inFlightAgentMutations - 1);
      }
    },

    async inspectSandbox(caller, sandboxId, signal): Promise<SandboxInspectServiceResult> {
      const { ownerAgentId, providerStarcoreId } = assertAuthorizedCaller(caller);
      const scheduler = await requireReadySchedulerForOperation(signal, {
        allowReadWhenNotReady: true,
      });
      const { validId, ownership, instance } = resolveVerifiedOwnership(
        scheduler,
        sandboxId,
        ownerAgentId,
        providerStarcoreId,
      );

      const cached = scheduler.getCachedInstanceRuntimeDetail(validId);
      const activeTransitions = scheduler.getActiveTransitions(validId);
      let liveSnap: SandboxRuntimeState | null = null;
      let observationSource: SandboxInspectObservationSource = cached ? "cached" : "unknown";
      let observedAt: string | null = cached?.observedAt ?? null;

      if (activeTransitions.length === 0 && !destroyingSandboxes.has(validId)) {
        try {
          liveSnap = await options.sandboxRuntime.inspect(validId, { signal });
          observationSource = "live";
          observedAt = new Date(scheduler.nowMs()).toISOString();
        } catch (err) {
          signal.throwIfAborted();
          if (err instanceof SandboxRuntimeError && err.code === "SANDBOX_NOT_FOUND") {
            scheduler.store.markAgentOwnershipDestroyed(validId, scheduler.nowMs());
            throw new SandboxAgentServiceError(
              "SANDBOX_DESTROYED",
              410,
              `沙盒 ${validId} 物理容器已不存在，旧引用已失效；如需新环境请调用 sandbox_create。`,
            );
          }
          observationSource = cached ? "cached" : "unknown";
        }
      }

      const physicalState =
        observationSource === "live" && liveSnap
          ? liveSnap.state
          : observationSource === "unknown"
            ? "unknown"
            : instance.physicalState;
      const limitsSrc = liveSnap?.resources ?? cached?.resources ?? null;
      const limits = limitsSrc
        ? {
            cpus: limitsSrc.cpus,
            memoryBytes: limitsSrc.memoryBytes,
            pidsLimit: limitsSrc.pidsLimit,
            shmBytes: limitsSrc.shmBytes,
          }
        : null;
      const usage =
        liveSnap || cached
          ? {
              memoryUsageBytes:
                liveSnap !== null
                  ? liveSnap.running || liveSnap.paused
                    ? (liveSnap.memoryUsageBytes ?? null)
                    : null
                  : (cached?.memoryUsageBytes ?? null),
              writableLayerBytes:
                liveSnap?.diskUsage?.writableLayerBytes ?? cached?.writableLayerBytes ?? null,
              homeVolumeBytes:
                liveSnap?.diskUsage?.homeVolumeBytes ?? cached?.homeVolumeBytes ?? null,
              outputVolumeBytes:
                liveSnap?.diskUsage?.outputVolumeBytes ?? cached?.outputVolumeBytes ?? null,
              oomKilled: Boolean(liveSnap?.oomKilled ?? cached?.oomKilled),
            }
          : null;

      const reusable =
        isInstanceReusable(instance) &&
        physicalState !== "unknown" &&
        physicalState !== "destroyed" &&
        physicalState !== "error" &&
        !destroyingSandboxes.has(validId);

      return {
        sandboxId: validId,
        exists: true,
        displayName: instance.displayName ?? ownership.displayName,
        purpose: ownership.purpose,
        schedulingState: instance.schedulingState,
        physicalState,
        reusable,
        observationSource,
        observedAt,
        slotHeld: instance.slotHeld,
        activeLeaseCount: instance.activeLeaseCount,
        networkMode: (liveSnap?.networkMode ?? cached?.networkMode ?? "none") === "none" ? "none" : "unknown",
        limits,
        usage,
        errorCode: instance.lastErrorCode,
        errorMessage: sanitizeSandboxAgentDiagnostic(
          liveSnap?.errorDiagnostic ?? instance.lastErrorMessage,
        ),
        createdAt: ownership.createdAt,
        lastUsedAt: ownership.lastUsedAt,
      };
    },

    async executeCommand(caller, input, signal): Promise<SandboxExecuteServiceResult> {
      const { ownerAgentId, providerStarcoreId } = assertAuthorizedCaller(caller);
      if (!input || typeof input !== "object") {
        throw new SandboxAgentServiceError("SANDBOX_INVALID_INPUT", 400, "缺少沙盒执行参数。");
      }

      const hasCommand = typeof input.command === "string";
      const hasArgv = Array.isArray(input.argv);
      if ((hasCommand && hasArgv) || (!hasCommand && !hasArgv)) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INVALID_INPUT",
          400,
          "必须且只能提供 command（Shell 命令）或 argv（结构化参数）其中之一。",
        );
      }

      if (hasCommand) {
        if (!input.command!.trim() || Buffer.byteLength(input.command!, "utf8") > MAX_AGENT_COMMAND_BYTES) {
          throw new SandboxAgentServiceError("SANDBOX_INVALID_INPUT", 400, "command 为空或超出长度上限。");
        }
      }
      if (hasArgv) {
        if (
          input.argv!.length === 0 ||
          input.argv!.length > 64 ||
          !input.argv![0]?.trim() ||
          input.argv!.some(item => typeof item !== "string" || item.includes("\u0000")) ||
          Buffer.byteLength(JSON.stringify(input.argv), "utf8") > MAX_AGENT_COMMAND_BYTES
        ) {
          throw new SandboxAgentServiceError("SANDBOX_INVALID_INPUT", 400, "argv 格式或长度无效。");
        }
      }

      const cwd = input.cwd ?? "/home/agent";
      if (
        typeof cwd !== "string" ||
        !cwd.startsWith("/") ||
        cwd.length > 512 ||
        /[\x00-\x1f\x7f]/.test(cwd) ||
        cwd.split("/").includes("..")
      ) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INVALID_INPUT",
          400,
          "cwd 必须是沙盒内部合法的 POSIX 绝对路径，且不得包含 .. 或控制字符。",
        );
      }

      if (
        input.stdin !== undefined &&
        (typeof input.stdin !== "string" ||
          Buffer.byteLength(input.stdin, "utf8") > MAX_AGENT_STDIN_BYTES)
      ) {
        throw new SandboxAgentServiceError("SANDBOX_INVALID_INPUT", 400, "stdin 超出 64 KiB 上限。");
      }

      const timeoutMs = input.timeoutMs ?? defaultExecTimeoutMs;
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1_000 ||
        timeoutMs > maxExecTimeoutMs
      ) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INVALID_INPUT",
          400,
          `timeoutMs 必须是 1000–${maxExecTimeoutMs} 之间的整数毫秒。`,
        );
      }

      const maxOutputBytes = input.maxOutputBytes ?? defaultStreamOutputBytes;
      if (
        !Number.isSafeInteger(maxOutputBytes) ||
        maxOutputBytes < 1_024 ||
        maxOutputBytes > maxStreamOutputBytes
      ) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INVALID_INPUT",
          400,
          `maxOutputBytes 必须是 1024–${maxStreamOutputBytes} 之间的整数字节。`,
        );
      }

      const scheduler = await requireReadySchedulerForOperation(signal);
      const { validId, instance } = resolveVerifiedOwnership(
        scheduler,
        input.sandboxId,
        ownerAgentId,
        providerStarcoreId,
      );

      if (destroyingSandboxes.has(validId) || instance.schedulingState === "destroying") {
        throw new SandboxAgentServiceError(
          "SANDBOX_DESTROYED",
          409,
          `沙盒 ${validId} 正在销毁中，无法执行命令。`,
        );
      }
      if (instance.adminInterventionRequired || instance.schedulingState === "quarantined") {
        throw new SandboxAgentServiceError(
          "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
          423,
          `沙盒 ${validId} 处于安全隔离状态，无法复用执行。`,
        );
      }
      if (inFlightAgentMutations >= maxQueuedAgentRequests) {
        throw new SandboxAgentServiceError(
          "SANDBOX_AGENT_QUEUE_FULL",
          429,
          `当前排队或执行中的 Agent 沙盒操作已达上限（${maxQueuedAgentRequests}）。`,
        );
      }

      const requestId = `sreq-exec-${randomUUID()}`;
      inFlightAgentMutations++;
      try {
        const scheduled = await scheduler.execute({
          requestId,
          sandboxId: validId,
          purpose: "agent_execute",
          allowDegradedForAdminVerify: false,
          ...(input.onStageChange
            ? { onStageChange: stage => input.onStageChange!(stage) }
            : {}),
          signal,
          execution: {
            ...(hasArgv ? { argv: [...input.argv!] } : { shellCommand: input.command! }),
            cwd,
            ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
            timeoutMs,
            maxOutputBytes,
            allowDegradedForAdminVerify: false,
            signal,
          },
        });

        scheduler.store.touchAgentOwnershipUsage(validId, scheduler.nowMs());

        const exec = scheduled.execution;
        const outStream = truncateUtf8Stream(exec.stdout, maxOutputBytes);
        const errStream = truncateUtf8Stream(exec.stderr, maxOutputBytes);
        const stdoutTruncated = Boolean(exec.stdoutTruncated || outStream.truncated);
        const stderrTruncated = Boolean(exec.stderrTruncated || errStream.truncated);
        const executionStatus: SandboxExecuteServiceResult["executionStatus"] = exec.cancelled
          ? "cancelled"
          : exec.timedOut
            ? "timed_out"
            : exec.exitCode === 0
              ? "succeeded"
              : "non_zero_exit";

        return {
          sandboxId: validId,
          executionStatus,
          exitCode: exec.exitCode,
          stdout: outStream.text,
          stderr: errStream.text,
          stdoutBytes: Math.max(exec.stdoutBytes, outStream.bytes),
          stderrBytes: Math.max(exec.stderrBytes, errStream.bytes),
          stdoutTruncated,
          stderrTruncated,
          durationMs: exec.durationMs,
          timedOut: exec.timedOut,
          cancelled: exec.cancelled,
          interrupted: Boolean(
            scheduled.request.status === "interrupted" ||
              (exec.interruptedConcurrentExecIds?.length ?? 0) > 0,
          ),
          processConverged: exec.processConverged,
          stoppedSandboxToConverge: Boolean(exec.stoppedSandboxToConverge),
          schedulingStateAfter: scheduled.instance.schedulingState,
        };
      } catch (err) {
        throw mapErrorToServiceError(err, { scheduler, requestId, signal });
      } finally {
        inFlightAgentMutations = Math.max(0, inFlightAgentMutations - 1);
      }
    },

    async destroySandbox(caller, sandboxId, signal): Promise<SandboxDestroyServiceResult> {
      const { ownerAgentId, providerStarcoreId } = assertAuthorizedCaller(caller);
      const scheduler = await requireReadySchedulerForOperation(signal);
      const { validId, instance } = resolveVerifiedOwnership(
        scheduler,
        sandboxId,
        ownerAgentId,
        providerStarcoreId,
      );

      if (destroyingSandboxes.has(validId)) {
        throw new SandboxAgentServiceError(
          "SANDBOX_INVALID_STATE",
          409,
          `沙盒 ${validId} 正在执行销毁操作，请勿重复提交。`,
        );
      }
      if (
        instance.reclaimLaneHeld ||
        instance.reclaimLocked ||
        instance.schedulingState === "stopping"
      ) {
        throw new SandboxAgentServiceError(
          "SANDBOX_RECLAIM_BUSY",
          409,
          `沙盒 ${validId} 当前正在独立资源回收通道中停机或等待对账，请稍后重试。`,
        );
      }

      destroyingSandboxes.add(validId);
      inFlightAgentMutations++;
      try {
        await scheduler.destroySandbox(validId, {
          force: false,
          rejectIfPendingRequests: true,
          signal,
        });
        const updated = scheduler.store.markAgentOwnershipDestroyed(validId, scheduler.nowMs());
        return {
          sandboxId: validId,
          destroyed: true,
          physicalState: "absent",
          schedulingState: "destroyed",
          destroyedAt: updated?.destroyedAt ?? new Date(scheduler.nowMs()).toISOString(),
        };
      } catch (err) {
        throw mapErrorToServiceError(err, { scheduler, signal });
      } finally {
        destroyingSandboxes.delete(validId);
        inFlightAgentMutations = Math.max(0, inFlightAgentMutations - 1);
      }
    },
  };
}
