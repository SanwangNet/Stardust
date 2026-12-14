import {
  ExtensionError,
  type ChannelDeliver,
  type ChannelMessage,
  type ChannelObservation,
  type ChannelResponse,
  type ChannelServicePermission,
  type ContextScopeHandle,
  type ContextScopeRequest,
  type LifecycleHost,
  type LifecycleServicePermission,
  type SandboxInfrastructureState,
  type SandboxServiceCapacitySummary,
  type SandboxServicePermission,
  type SandboxServiceStatusProjection,
  type SandboxStatusReasonCode,
  type StarcoreAuthorizedServices,
  type StarcoreChannelService,
  type StarcoreSandboxService,
  type StarcoreServiceKind,
  type StarcoreServiceRequirement,
  type StarcoreStorageHost,
  type StorageServicePermission,
} from "./starcore.js";
import type { QQInputRequest } from "./qq-input-flow.js";

export type ServiceBrokerAuthority = {
  readonly starcoreId: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly declarations: readonly StarcoreServiceRequirement[];
  isGenerationActive(): boolean;
  getSignal(): AbortSignal | undefined;
};

export type ServiceBrokerProviders = {
  createStorageFacet?: (
    starcoreId: string,
    getSignal: () => AbortSignal | undefined,
  ) => StarcoreStorageHost | undefined;
  createLifecycleFacet?: (
    starcoreId: string,
    instanceFingerprint: string,
    getSignal: () => AbortSignal | undefined,
  ) => LifecycleHost | undefined;
  channelBackend?: {
    dispatchInbound: (
      starcoreId: string,
      generationId: string,
      message: ChannelMessage,
      signal: AbortSignal,
      deliver?: ChannelDeliver,
    ) => Promise<ChannelResponse>;
    observeParticipant: (
      starcoreId: string,
      generationId: string,
      observation: ChannelObservation,
      signal: AbortSignal,
    ) => void;
    observeMessage: (
      starcoreId: string,
      generationId: string,
      message: ChannelMessage,
      signal: AbortSignal,
    ) => Promise<void>;
    hasPassiveObservation?: () => boolean;
    ensureContextScope: (
      starcoreId: string,
      generationId: string,
      request: ContextScopeRequest,
      signal: AbortSignal,
    ) => Promise<ContextScopeHandle>;
    runInputFlow: (
      starcoreId: string,
      generationId: string,
      request: QQInputRequest,
    ) => Promise<"allow" | "skip">;
  };
  getSandboxExposure?: () => {
    agentExposureEnabled: boolean;
    available: boolean;
    reason: string;
  };
  getSandboxStatus?: () => SandboxServiceStatusProjection;
};

const VALID_SANDBOX_INFRA_STATES = new Set<SandboxInfrastructureState>([
  "unsupported_platform",
  "runtime_unconfigured",
  "scheduler_not_ready",
  "unavailable",
  "ready",
]);

const VALID_SANDBOX_REASON_CODES = new Set<SandboxStatusReasonCode>([
  "PLATFORM_UNSUPPORTED",
  "RUNTIME_NOT_INSTALLED",
  "SCHEDULER_NOT_INITIALIZED",
  "WORKER_UNREACHABLE",
  "RUNTIME_UNAVAILABLE",
  "SCHEDULER_DEGRADED",
  "COMMAND_EXEC_NOT_EXPOSED",
]);

function defaultSandboxStatusProjection(): SandboxServiceStatusProjection {
  const linux = process.platform === "linux";
  return Object.freeze({
    state: linux ? "runtime_unconfigured" : "unsupported_platform",
    platformSupported: linux,
    runtimeConfigured: false,
    runtimeReady: false,
    schedulerReady: false,
    statusReadAvailable: true,
    commandExecAvailable: false,
    agentExposureEnabled: false,
    reasonCode: linux ? "RUNTIME_NOT_INSTALLED" : "PLATFORM_UNSUPPORTED",
    commandExecReasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    capacity: null,
  });
}

function sanitizeCapacitySummary(
  raw: SandboxServiceCapacitySummary | null | undefined,
): SandboxServiceCapacitySummary | null {
  if (!raw || typeof raw !== "object") return null;
  const { maxConcurrentRunning, occupiedSlots, availableSlots, queuedRequests } = raw;
  if (
    !Number.isSafeInteger(maxConcurrentRunning) ||
    maxConcurrentRunning < 1 ||
    !Number.isSafeInteger(occupiedSlots) ||
    occupiedSlots < 0 ||
    !Number.isSafeInteger(availableSlots) ||
    availableSlots < 0 ||
    !Number.isSafeInteger(queuedRequests) ||
    queuedRequests < 0
  ) {
    return null;
  }
  return Object.freeze({
    maxConcurrentRunning,
    occupiedSlots,
    availableSlots,
    queuedRequests,
  });
}

function sanitizeSandboxStatusProjection(
  raw: SandboxServiceStatusProjection | undefined,
): SandboxServiceStatusProjection {
  if (!raw || typeof raw !== "object") {
    return defaultSandboxStatusProjection();
  }
  const state = VALID_SANDBOX_INFRA_STATES.has(raw.state) ? raw.state : "unavailable";
  const reasonCode = VALID_SANDBOX_REASON_CODES.has(raw.reasonCode)
    ? raw.reasonCode
    : "RUNTIME_UNAVAILABLE";
  return Object.freeze({
    state,
    platformSupported: Boolean(raw.platformSupported),
    runtimeConfigured: Boolean(raw.runtimeConfigured),
    runtimeReady: Boolean(raw.runtimeReady),
    schedulerReady: Boolean(raw.schedulerReady),
    statusReadAvailable: true,
    commandExecAvailable: false,
    agentExposureEnabled: false,
    reasonCode,
    commandExecReasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    capacity: sanitizeCapacitySummary(raw.capacity),
  });
}

const VALID_SERVICE_PERMISSIONS: Record<StarcoreServiceKind, ReadonlySet<string>> = {
  storage: new Set<StorageServicePermission>(["storage_access"]),
  lifecycle: new Set<LifecycleServicePermission>(["task_management"]),
  channel: new Set<ChannelServicePermission>([
    "inbound_dispatch",
    "people_observation",
    "passive_observation",
    "context_scope",
    "input_flow",
  ]),
  sandbox: new Set<SandboxServicePermission>(["status_read", "command_exec"]),
};

export function validateServiceRequirements(
  requirements: readonly StarcoreServiceRequirement[] | undefined,
): void {
  if (!requirements) return;
  if (!Array.isArray(requirements)) {
    throw new ExtensionError("INVALID_SERVICE_DECLARATION", 500, "星核服务需求声明格式无效。");
  }
  const seen = new Set<string>();
  for (const item of requirements) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ExtensionError("INVALID_SERVICE_DECLARATION", 500, "星核服务需求声明无效。");
    }
    const rawItem = item as { service?: unknown; permissions?: unknown };
    const allowed =
      typeof rawItem.service === "string" && Object.hasOwn(VALID_SERVICE_PERMISSIONS, rawItem.service)
        ? VALID_SERVICE_PERMISSIONS[rawItem.service as StarcoreServiceKind]
        : undefined;
    if (!allowed) {
      throw new ExtensionError(
        "UNKNOWN_CORE_SERVICE",
        500,
        `未知的 Core 服务声明：${String(rawItem.service)}`,
      );
    }
    const serviceName = rawItem.service as StarcoreServiceKind;
    if (seen.has(serviceName)) {
      throw new ExtensionError(
        "DUPLICATE_SERVICE_DECLARATION",
        500,
        `重复的 Core 服务声明：${serviceName}`,
      );
    }
    seen.add(serviceName);
    if (
      !Array.isArray(rawItem.permissions) ||
      rawItem.permissions.length === 0 ||
      !rawItem.permissions.every((p: unknown) => typeof p === "string" && allowed.has(p))
    ) {
      throw new ExtensionError(
        "INVALID_SERVICE_PERMISSION",
        500,
        `Core 服务 ${serviceName} 权限声明无效。`,
      );
    }
  }
}

export function createStarcoreServiceBroker(
  authority: ServiceBrokerAuthority,
  providers: ServiceBrokerProviders,
  callSignal?: AbortSignal,
): StarcoreAuthorizedServices {
  const permissionMap = new Map<StarcoreServiceKind, ReadonlySet<string>>();
  for (const decl of authority.declarations) {
    permissionMap.set(decl.service, new Set(decl.permissions));
  }

  const getActiveSignal = (): AbortSignal => {
    const genSignal = authority.getSignal();
    if (!authority.isGenerationActive() || !genSignal || genSignal.aborted) {
      throw new ExtensionError(
        "STARCORE_GENERATION_INVALID",
        409,
        "当前星核运行实例已失效，拒绝访问 Core 服务。",
      );
    }
    if (callSignal?.aborted) {
      throw new ExtensionError("REQUEST_CANCELLED", 499, "当前请求已取消。");
    }
    return callSignal ? AbortSignal.any([genSignal, callSignal]) : genSignal;
  };

  const assertPermission = (service: StarcoreServiceKind, permission: string): AbortSignal => {
    const perms = permissionMap.get(service);
    if (!perms) {
      throw new ExtensionError(
        "STARCORE_SERVICE_UNDECLARED",
        403,
        `星核 ${authority.starcoreId} 未声明 ${service} 服务访问权限。`,
      );
    }
    if (!perms.has(permission)) {
      throw new ExtensionError(
        "STARCORE_SERVICE_PERMISSION_DENIED",
        403,
        `星核 ${authority.starcoreId} 未获授权调用 ${service}.${permission}。`,
      );
    }
    return getActiveSignal();
  };

  let rawStorage: StarcoreStorageHost | undefined;
  const resolveStorage = (): StarcoreStorageHost => {
    assertPermission("storage", "storage_access");
    if (!rawStorage) {
      rawStorage = providers.createStorageFacet?.(authority.starcoreId, () =>
        authority.isGenerationActive() ? authority.getSignal() : undefined,
      );
    }
    if (!rawStorage) {
      throw new ExtensionError("STORAGE_SERVICE_UNAVAILABLE", 503, "Storage 服务当前不可用。");
    }
    return rawStorage;
  };

  const rawStorageFacet: StarcoreStorageHost = {
    list: async (path, options) => resolveStorage().list(path, options),
    stat: async path => resolveStorage().stat(path),
    readStream: async (path, options) => resolveStorage().readStream(path, options),
    writeStream: async (path, stream, options) =>
      resolveStorage().writeStream(path, stream, options),
    mkdir: async path => resolveStorage().mkdir(path),
    rename: async (path, newName) => resolveStorage().rename(path, newName),
    move: async (sourcePath, targetDir, options) =>
      resolveStorage().move(sourcePath, targetDir, options),
    remove: async (path, options) => resolveStorage().remove(path, options),
  };
  const storageFacet: StarcoreStorageHost = Object.freeze(rawStorageFacet);

  let rawLifecycle: LifecycleHost | undefined;
  const resolveLifecycle = (): LifecycleHost => {
    assertPermission("lifecycle", "task_management");
    if (!rawLifecycle) {
      rawLifecycle = providers.createLifecycleFacet?.(
        authority.starcoreId,
        authority.instanceFingerprint,
        () => (authority.isGenerationActive() ? authority.getSignal() : undefined),
      );
    }
    if (!rawLifecycle) {
      throw new ExtensionError("LIFECYCLE_UNAVAILABLE", 503, "生命周期服务当前不可用。");
    }
    return rawLifecycle;
  };

  const rawLifecycleFacet: LifecycleHost = {
    ensureTask: async (request, signal) => {
      const bound = assertPermission("lifecycle", "task_management");
      const merged = signal ? AbortSignal.any([bound, signal]) : bound;
      return resolveLifecycle().ensureTask(request, merged);
    },
    getTask: async taskId => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().getTask(taskId);
    },
    listTasks: async options => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().listTasks(options);
    },
    updateTask: async (taskId, request) => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().updateTask(taskId, request);
    },
    cancelTask: async taskId => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().cancelTask(taskId);
    },
    listPendingResults: async options => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().listPendingResults(options);
    },
    acknowledgeResult: async runId => {
      assertPermission("lifecycle", "task_management");
      return resolveLifecycle().acknowledgeResult(runId);
    },
  };
  const lifecycleFacet: LifecycleHost = Object.freeze(rawLifecycleFacet);

  const rawChannelFacet: StarcoreChannelService = {
    dispatchInbound: async (message, signal, deliver) => {
      const bound = assertPermission("channel", "inbound_dispatch");
      if (!providers.channelBackend) {
        throw new ExtensionError("CHANNEL_SERVICE_UNAVAILABLE", 503, "渠道协调服务未挂载。");
      }
      const merged = signal ? AbortSignal.any([bound, signal]) : bound;
      return providers.channelBackend.dispatchInbound(
        authority.starcoreId,
        authority.generationId,
        message,
        merged,
        deliver,
      );
    },
    observeParticipant: (observation, signal) => {
      const bound = assertPermission("channel", "people_observation");
      const merged = signal ? AbortSignal.any([bound, signal]) : bound;
      providers.channelBackend?.observeParticipant(
        authority.starcoreId,
        authority.generationId,
        observation,
        merged,
      );
    },
    observeMessage: async (message, signal) => {
      const bound = assertPermission("channel", "passive_observation");
      if (!providers.channelBackend) return;
      const merged = signal ? AbortSignal.any([bound, signal]) : bound;
      await providers.channelBackend.observeMessage(
        authority.starcoreId,
        authority.generationId,
        message,
        merged,
      );
    },
    hasPassiveObservation: () => {
      assertPermission("channel", "passive_observation");
      return Boolean(providers.channelBackend?.hasPassiveObservation?.());
    },
    ensureContextScope: async (request, signal) => {
      const bound = assertPermission("channel", "context_scope");
      if (!providers.channelBackend) {
        throw new ExtensionError("CHANNEL_SERVICE_UNAVAILABLE", 503, "上下文域服务未挂载。");
      }
      const merged = signal ? AbortSignal.any([bound, signal]) : bound;
      return providers.channelBackend.ensureContextScope(
        authority.starcoreId,
        authority.generationId,
        request,
        merged,
      );
    },
    runInputFlow: async request => {
      const bound = assertPermission("channel", "input_flow");
      if (!providers.channelBackend) {
        throw new ExtensionError("QQ_FLOW_UNAVAILABLE", 409, "渠道流程服务未挂载。");
      }
      return providers.channelBackend.runInputFlow(
        authority.starcoreId,
        authority.generationId,
        {
          ...request,
          signal: AbortSignal.any([bound, request.signal]),
        },
      );
    },
  };
  const channelFacet: StarcoreChannelService = Object.freeze(rawChannelFacet);

  const sandboxFacet: StarcoreSandboxService = Object.freeze({
    getExposureStatus: () => {
      assertPermission("sandbox", "status_read");
      const raw = providers.getSandboxExposure?.();
      return Object.freeze({
        agentExposureEnabled: false,
        available: false,
        reason:
          typeof raw?.reason === "string" && /^[A-Z0-9_]{3,64}$/.test(raw.reason)
            ? raw.reason
            : "SANDBOX_AGENT_EXPOSURE_DISABLED",
      });
    },
    getStatus: () => {
      assertPermission("sandbox", "status_read");
      return sanitizeSandboxStatusProjection(providers.getSandboxStatus?.());
    },
    executeCommand: async () => {
      assertPermission("sandbox", "command_exec");
      throw new ExtensionError(
        "SANDBOX_SERVICE_NOT_EXPOSED",
        403,
        "S3.1 尚未开放 Sandbox Agent 命令执行服务（agentExposureEnabled = false）。",
      );
    },
  });

  return Object.freeze({
    storage: storageFacet,
    lifecycle: lifecycleFacet,
    channel: channelFacet,
    sandbox: sandboxFacet,
    hasService: (service: StarcoreServiceKind) => permissionMap.has(service),
  });
}
