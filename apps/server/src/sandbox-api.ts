import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  isSandboxManagementOperation,
  sandboxManagementRequest,
  type createManagement,
  type PublicManagementJob,
  type SandboxJobLogSnapshot,
} from "./management.js";
import {
  runSandboxDeploymentPreflight,
  type PreflightHostInspector,
  type SandboxPreflightReport,
} from "./sandbox-preflight.js";
import {
  DEFAULT_IDLE_FREEZE_SECONDS_S2_RESERVED,
  DEFAULT_MAX_PARALLEL_RUNNING_S2_RESERVED,
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY_BYTES,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_SHM_BYTES,
  DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
  SandboxRuntimeError,
  type RuntimeCapabilities,
  type SandboxRuntime,
  type SandboxRuntimeInstance,
  type SandboxVerificationEvaluation,
  type SandboxVerificationReport,
} from "./sandbox-runtime.js";

export type SandboxAgentExposureState =
  | "unregistered"
  | "not_installed"
  | "starcore_disabled"
  | "tools_disabled"
  | "caller_unauthorized"
  | "readonly_only"
  | "blocked_by_runtime"
  | "ready";

export interface SandboxAgentExposureSummary {
  state: SandboxAgentExposureState;
  /** (1) Runtime execution admission currently satisfied (`capabilities.status === "available"` and scheduler healthy). */
  runtimeAvailable: boolean;
  /** (2) Live Linux A–H self-check verification passed and matches current environment. */
  verificationPassed: boolean;
  /** (3) Whether Sandbox Starcore & its Agent tools are registered and enabled. */
  starcoreRegistered: boolean;
  starcoreInstalled: boolean;
  starcoreEnabled: boolean;
  totalTools: number;
  enabledTools: number;
  executeToolEnabled: boolean;
  /** (4) Whether the current primary caller (Web main Agent & tool flow) is authorized to invoke Sandbox tools. */
  callerAuthorized: boolean;
  authorizedTools: number;
  executeToolAuthorized: boolean;
  /** True ONLY when runtimeAvailable && verificationPassed && starcoreEnabled && executeToolAuthorized. */
  autonomousExecReady: boolean;
}

export function createDefaultUnregisteredAgentExposure(params: {
  runtimeAvailable: boolean;
  verificationPassed: boolean;
}): SandboxAgentExposureSummary {
  return {
    state: "unregistered",
    runtimeAvailable: params.runtimeAvailable,
    verificationPassed: params.verificationPassed,
    starcoreRegistered: false,
    starcoreInstalled: false,
    starcoreEnabled: false,
    totalTools: 0,
    enabledTools: 0,
    executeToolEnabled: false,
    callerAuthorized: false,
    authorizedTools: 0,
    executeToolAuthorized: false,
    autonomousExecReady: false,
  };
}

export interface SandboxRuntimeStatusResponse {
  stage: "s1-runtime-only";
  agentExposureEnabled: boolean;
  agentExposure: SandboxAgentExposureSummary;
  capabilities: RuntimeCapabilities;
  verificationReport: SandboxVerificationReport | null;
  discoveredInstances: {
    id: string;
    displayName: string | null;
    starcoreId: string | null;
    state: SandboxRuntimeInstance["state"];
    reconfigurationRequired: boolean;
    adminInterventionRequired: boolean;
    adminInterventionReason: string | null;
    rootfsPreservationMode: "base_image" | "committed_rootfs_snapshot";
  }[];
  baselinePolicy: {
    defaultCpus: number;
    defaultMemoryBytes: number;
    defaultPidsLimit: number;
    defaultShmBytes: number;
    defaultNetworkMode: "none";
    reservedMaxParallelRunningS2: number;
    reservedIdleFreezeSecondsS2: number;
  };
}

export interface SandboxManagementStateView {
  enabled: boolean;
  sandboxProtocolSupported: boolean;
  sandboxProtocol: number | null;
  reason: string | null;
  pending: boolean;
  busy: boolean;
  blockingOperation: string | null;
  activeJob: PublicManagementJob | null;
  lastSandboxJob: PublicManagementJob | null;
}

export interface SandboxOverviewResponse {
  stage: "s1.2-webui-deployment";
  agentExposureEnabled: boolean;
  agentExposure: SandboxAgentExposureSummary;
  installed: boolean;
  preflight: SandboxPreflightReport;
  runtime: SandboxRuntimeStatusResponse;
  verification: SandboxVerificationEvaluation;
  management: SandboxManagementStateView;
}

export interface SandboxApiContext {
  request: IncomingMessage;
  response: ServerResponse;
  pathname: string;
  stardustSharedRoot: string;
  sandboxRuntime: SandboxRuntime & {
    readVerificationReport?: () => Promise<SandboxVerificationReport | null>;
    ensureInstallationId?: () => Promise<string>;
    verificationReportFilePath?: string;
  };
  management: ReturnType<typeof createManagement>;
  preflightHost?: PreflightHostInspector;
  resolveAgentExposure?: (params: {
    capabilities: RuntimeCapabilities;
    verificationPassed: boolean;
  }) => SandboxAgentExposureSummary;
  controlAuthorized: () => boolean;
  readJsonBody: (maxBytes?: number) => Promise<unknown>;
  sendJson: (statusCode: number, body: unknown) => void;
}

async function buildStatusPayload(
  sandboxRuntime: SandboxApiContext["sandboxRuntime"],
  runLightweightProbe: boolean,
  resolveAgentExposure?: SandboxApiContext["resolveAgentExposure"],
  verificationPassedOverride?: boolean,
  signal?: AbortSignal,
): Promise<SandboxRuntimeStatusResponse> {
  const capabilities = runLightweightProbe
    ? await sandboxRuntime.probe({ mode: "lightweight", ...(signal ? { signal } : {}) })
    : sandboxRuntime.getCachedCapabilities();

  const verificationReport =
    typeof sandboxRuntime.readVerificationReport === "function"
      ? await sandboxRuntime.readVerificationReport()
      : null;

  let instances: SandboxRuntimeInstance[] = [];
  if (
    capabilities.probeMode !== "unprobed" &&
    capabilities.platform === "linux" &&
    capabilities.podmanInstalled &&
    capabilities.status !== "unavailable"
  ) {
    try {
      instances = await sandboxRuntime.list({ ...(signal ? { signal } : {}) });
    } catch {
      instances = [];
    }
  }

  const verificationPassed =
    verificationPassedOverride ??
    Boolean(capabilities.status === "available" && capabilities.probeMode === "verified");
  const agentExposure = resolveAgentExposure
    ? resolveAgentExposure({ capabilities, verificationPassed })
    : createDefaultUnregisteredAgentExposure({
        runtimeAvailable: capabilities.status === "available",
        verificationPassed,
      });
  const agentExposureEnabled = Boolean(agentExposure.starcoreEnabled && agentExposure.callerAuthorized);

  return {
    stage: "s1-runtime-only",
    agentExposureEnabled,
    agentExposure,
    capabilities,
    verificationReport,
    discoveredInstances: instances.map((item) => ({
      id: item.id,
      displayName: item.displayName,
      starcoreId: item.starcoreId,
      state: item.state,
      reconfigurationRequired: item.mountStatus.reconfigurationRequired,
      adminInterventionRequired: Boolean(item.adminInterventionRequired),
      adminInterventionReason: item.adminInterventionReason ?? null,
      rootfsPreservationMode: item.rootfsPreservationMode ?? "base_image",
    })),
    baselinePolicy: {
      defaultCpus: DEFAULT_SANDBOX_CPUS,
      defaultMemoryBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
      defaultPidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
      defaultShmBytes: DEFAULT_SANDBOX_SHM_BYTES,
      defaultNetworkMode: "none",
      reservedMaxParallelRunningS2: DEFAULT_MAX_PARALLEL_RUNNING_S2_RESERVED,
      reservedIdleFreezeSecondsS2: DEFAULT_IDLE_FREEZE_SECONDS_S2_RESERVED,
    },
  };
}

async function readManagementStateSafe(
  management: SandboxApiContext["management"],
): Promise<SandboxManagementStateView> {
  if (!management.enabled) {
    return {
      enabled: false,
      sandboxProtocolSupported: false,
      sandboxProtocol: null,
      reason: "软件管理未启用，Sandbox 部署与维护功能仅以只读方式展示。",
      pending: false,
      busy: false,
      blockingOperation: null,
      activeJob: null,
      lastSandboxJob: null,
    };
  }
  try {
    const st = await management.status();
    const jobRunning = st.job?.result === "running";
    const busy = Boolean(st.pending || jobRunning);
    const activeJob =
      st.job && isSandboxManagementOperation(st.job.operation) ? st.job : null;
    const lastSandboxJob =
      st.lastSandboxJob ?? (activeJob && activeJob.result !== "running" ? activeJob : null);
    return {
      enabled: true,
      sandboxProtocolSupported: Boolean(st.sandboxManagementSupported),
      sandboxProtocol: st.sandboxProtocol ?? null,
      reason: st.sandboxManagementReason ?? null,
      pending: Boolean(st.pending),
      busy,
      blockingOperation: jobRunning ? st.job!.operation : st.pending ? "pending" : null,
      activeJob,
      lastSandboxJob,
    };
  } catch {
    return {
      enabled: true,
      sandboxProtocolSupported: false,
      sandboxProtocol: null,
      reason: "无法读取特权生命周期管理状态文件（management/status.json），暂以只读模式展示。",
      pending: false,
      busy: false,
      blockingOperation: null,
      activeJob: null,
      lastSandboxJob: null,
    };
  }
}

const probedJobKeyByRuntime = new WeakMap<object, string>();

async function buildOverviewPayload(
  ctx: SandboxApiContext,
  forceProbe: boolean,
  signal?: AbortSignal,
): Promise<SandboxOverviewResponse> {
  const mgmt = await readManagementStateSafe(ctx.management);
  const verificationReportPath =
    ctx.sandboxRuntime.verificationReportFilePath ??
    join(ctx.stardustSharedRoot, "data", "sandbox-verification-report.json");

  const installationId =
    typeof ctx.sandboxRuntime.ensureInstallationId === "function"
      ? await ctx.sandboxRuntime.ensureInstallationId().catch(() => null)
      : null;

  const selfCheckRunning = Boolean(
    mgmt.activeJob?.result === "running" &&
      (mgmt.activeJob.operation === "sandbox-self-check" ||
        (mgmt.activeJob.operation === "sandbox-install" && mgmt.activeJob.phase === "SELF_CHECK")),
  );

  let cachedCaps = ctx.sandboxRuntime.getCachedCapabilities();
  const initialPreflight = await runSandboxDeploymentPreflight({
    ...(ctx.preflightHost ? { host: ctx.preflightHost } : {}),
    stardustSharedRoot: ctx.stardustSharedRoot,
    workerSocketPath:
      cachedCaps.workerBridge.socketPath ??
      process.env.STARDUST_SANDBOX_SOCKET?.trim() ??
      DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
    verificationReportPath,
    installationId,
    runtimeCapabilities: cachedCaps,
    selfCheckRunning,
    managementSupport: {
      enabled: mgmt.enabled,
      sandboxProtocolSupported: mgmt.sandboxProtocolSupported,
      protocolVersion: mgmt.sandboxProtocol,
      reason: mgmt.reason,
    },
  });

  const cachedCheckedMs = cachedCaps.checkedAt ? Date.parse(cachedCaps.checkedAt) : Number.NaN;
  const lastJob = mgmt.lastSandboxJob;
  const lastJobFinishedMs = lastJob?.finishedAt ? Date.parse(lastJob.finishedAt) : Number.NaN;
  const completedJobKey =
    lastJob && lastJob.result !== "running" && lastJob.finishedAt
      ? `${lastJob.id}:${lastJob.result}:${lastJob.finishedAt}`
      : null;
  const jobChangedSinceProbe = Boolean(
    completedJobKey && probedJobKeyByRuntime.get(ctx.sandboxRuntime) !== completedJobKey,
  );
  const staleAfterJob =
    jobChangedSinceProbe ||
    (Number.isFinite(lastJobFinishedMs) &&
      (!Number.isFinite(cachedCheckedMs) || lastJobFinishedMs > cachedCheckedMs));
  const retryUnavailableDue =
    cachedCaps.status === "unavailable" &&
    (!Number.isFinite(cachedCheckedMs) || Date.now() - cachedCheckedMs >= 3_000);

  const shouldProbe =
    forceProbe ||
    (initialPreflight.deployment.installed &&
      !mgmt.busy &&
      (cachedCaps.probeMode === "unprobed" || staleAfterJob || retryUnavailableDue));

  const runtime = await buildStatusPayload(
    ctx.sandboxRuntime,
    shouldProbe,
    ctx.resolveAgentExposure,
    undefined,
    signal,
  );
  if (shouldProbe && completedJobKey) {
    probedJobKeyByRuntime.set(ctx.sandboxRuntime, completedJobKey);
  }
  cachedCaps = runtime.capabilities;

  const preflight = shouldProbe
    ? await runSandboxDeploymentPreflight({
        ...(ctx.preflightHost ? { host: ctx.preflightHost } : {}),
        stardustSharedRoot: ctx.stardustSharedRoot,
        workerSocketPath:
          cachedCaps.workerBridge.socketPath ??
          process.env.STARDUST_SANDBOX_SOCKET?.trim() ??
          DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
        verificationReportPath,
        installationId,
        runtimeCapabilities: cachedCaps,
        selfCheckRunning,
        managementSupport: {
          enabled: mgmt.enabled,
          sandboxProtocolSupported: mgmt.sandboxProtocolSupported,
          protocolVersion: mgmt.sandboxProtocol,
          reason: mgmt.reason,
        },
      })
    : initialPreflight;

  const verificationPassed = preflight.verification.status === "passed";
  const agentExposure = ctx.resolveAgentExposure
    ? ctx.resolveAgentExposure({ capabilities: cachedCaps, verificationPassed })
    : createDefaultUnregisteredAgentExposure({
        runtimeAvailable: cachedCaps.status === "available",
        verificationPassed,
      });
  const agentExposureEnabled = Boolean(agentExposure.starcoreEnabled && agentExposure.callerAuthorized);
  runtime.agentExposure = agentExposure;
  runtime.agentExposureEnabled = agentExposureEnabled;

  const installed = Boolean(
    preflight.deployment.installed ||
      (cachedCaps.platform === "linux" &&
        cachedCaps.podmanInstalled &&
        (cachedCaps.workerBridge.connected || cachedCaps.executionMode === "direct")),
  );

  return {
    stage: "s1.2-webui-deployment",
    agentExposureEnabled,
    agentExposure,
    installed,
    preflight,
    runtime,
    verification: preflight.verification,
    management: mgmt,
  };
}

export async function handleSandboxRuntimeApi(ctx: SandboxApiContext): Promise<void> {
  const { request, response, pathname, sandboxRuntime, management, controlAuthorized, readJsonBody, sendJson } = ctx;
  const method = request.method ?? "GET";
  const rawUrl = request.url ?? "/";

  if (!controlAuthorized()) {
    sendJson(403, { error: "SANDBOX_ACCESS_DENIED", message: "缺少有效的管理端会话控制令牌。" });
    return;
  }

  if (rawUrl.includes("?")) {
    const queryPart = rawUrl.slice(rawUrl.indexOf("?") + 1);
    if (queryPart.length > 0) {
      sendJson(400, { error: "SANDBOX_INVALID_INPUT", message: "该接口不接受未定义的查询参数。" });
      return;
    }
  }

  const abortController = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) abortController.abort();
  };
  response.once("close", onClose);

  try {
    if (pathname === "/api/v1/sandbox/runtime") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 GET 读取沙盒运行时状态。" });
        return;
      }
      const payload = await buildStatusPayload(
        sandboxRuntime,
        false,
        ctx.resolveAgentExposure,
        undefined,
        abortController.signal,
      );
      sendJson(200, payload);
      return;
    }

    if (pathname === "/api/v1/sandbox/runtime/probe") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 POST 触发轻量运行时能力探测。" });
        return;
      }
      const payload = await buildStatusPayload(
        sandboxRuntime,
        true,
        ctx.resolveAgentExposure,
        undefined,
        abortController.signal,
      );
      sendJson(200, payload);
      return;
    }

    if (pathname === "/api/v1/sandbox/overview") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 GET 读取沙盒部署与运行时概览。" });
        return;
      }
      const payload = await buildOverviewPayload(ctx, false, abortController.signal);
      sendJson(200, payload);
      return;
    }

    if (pathname === "/api/v1/sandbox/preflight") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 POST 触发只读环境预检与能力探测。" });
        return;
      }
      const payload = await buildOverviewPayload(ctx, true, abortController.signal);
      sendJson(200, payload);
      return;
    }

    if (pathname === "/api/v1/sandbox/job-log") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 GET 读取有界沙盒管理任务日志。" });
        return;
      }
      let snapshot: SandboxJobLogSnapshot;
      try {
        snapshot = await management.readSandboxJobLog();
      } catch {
        sendJson(503, { error: "SANDBOX_LOG_UNAVAILABLE", message: "无法读取沙盒管理任务日志。" });
        return;
      }
      sendJson(200, snapshot);
      return;
    }

    if (pathname === "/api/v1/sandbox/manage") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 POST 提交受控沙盒管理任务。" });
        return;
      }
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] ?? "")) {
        sendJson(415, { error: "INVALID_CONTENT_TYPE", message: "管理请求必须使用 application/json。" });
        return;
      }
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(2048);
      } catch {
        sendJson(400, { error: "INVALID_REQUEST", message: "请求体格式无效或超出大小限制。" });
        return;
      }

      let validated;
      try {
        validated = sandboxManagementRequest(rawBody);
      } catch {
        sendJson(400, {
          error: "INVALID_REQUEST",
          message: "非法的 Sandbox 管理请求参数（仅接受预定义操作与严格类型配置）。",
        });
        return;
      }

      try {
        const id = await management.submit(validated);
        sendJson(202, { id, operation: validated.operation });
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "INVALID_REQUEST") {
          sendJson(400, { error: "INVALID_REQUEST", message: "Sandbox 管理请求参数校验未通过。" });
          return;
        }
        if (code === "MANAGEMENT_DISABLED") {
          sendJson(403, { error: "MANAGEMENT_DISABLED", message: "软件管理未启用，禁止提交特权部署请求。" });
          return;
        }
        if (code === "SANDBOX_MANAGER_UNSUPPORTED") {
          sendJson(409, {
            error: "SANDBOX_MANAGER_UNSUPPORTED",
            message: "当前特权生命周期管理服务不支持 Sandbox 管理协议，请先升级软件或刷新管理器。",
          });
          return;
        }
        if (code === "MANAGEMENT_BUSY") {
          sendJson(409, {
            error: "MANAGEMENT_BUSY",
            message: "已有软件更新、备份恢复或沙盒管理任务正在执行，请等待当前任务完成后再试。",
          });
          return;
        }
        sendJson(503, { error: "MANAGEMENT_UNAVAILABLE", message: "无法向特权生命周期管理服务提交任务。" });
      }
      return;
    }

    sendJson(404, { error: "NOT_FOUND", message: "请求的沙盒管理接口不存在。" });
  } catch (error) {
    if (response.destroyed || response.headersSent) return;
    if (error instanceof SandboxRuntimeError) {
      sendJson(error.status, { error: error.code, message: error.message });
      return;
    }
    sendJson(503, { error: "SANDBOX_RUNTIME_UNAVAILABLE", message: "读取沙盒运行时状态未完成。" });
  } finally {
    response.off("close", onClose);
  }
}
