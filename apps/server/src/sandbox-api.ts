import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_IDLE_FREEZE_SECONDS_S2_RESERVED,
  DEFAULT_MAX_PARALLEL_RUNNING_S2_RESERVED,
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY_BYTES,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_SHM_BYTES,
  SandboxRuntimeError,
  type RuntimeCapabilities,
  type SandboxRuntime,
  type SandboxRuntimeInstance,
  type SandboxVerificationReport,
} from "./sandbox-runtime.js";

export interface SandboxRuntimeStatusResponse {
  stage: "s1-runtime-only";
  agentExposureEnabled: false;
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

export interface SandboxApiContext {
  request: IncomingMessage;
  response: ServerResponse;
  pathname: string;
  sandboxRuntime: SandboxRuntime & {
    readVerificationReport?: () => Promise<SandboxVerificationReport | null>;
  };
  controlAuthorized: () => boolean;
  sendJson: (statusCode: number, body: unknown) => void;
}

async function buildStatusPayload(
  sandboxRuntime: SandboxApiContext["sandboxRuntime"],
  runLightweightProbe: boolean,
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

  return {
    stage: "s1-runtime-only",
    agentExposureEnabled: false,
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

export async function handleSandboxRuntimeApi(ctx: SandboxApiContext): Promise<void> {
  const { request, response, pathname, sandboxRuntime, controlAuthorized, sendJson } = ctx;
  const method = request.method ?? "GET";
  const rawUrl = request.url ?? "/";

  if (!controlAuthorized()) {
    sendJson(403, { error: "SANDBOX_ACCESS_DENIED", message: "缺少有效的管理端会话控制令牌。" });
    return;
  }

  // Reject unexpected query parameters
  if (rawUrl.includes("?")) {
    const queryPart = rawUrl.slice(rawUrl.indexOf("?") + 1);
    if (queryPart.length > 0) {
      sendJson(400, { error: "SANDBOX_INVALID_INPUT", message: "该只读状态接口不接受查询参数。" });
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
      const payload = await buildStatusPayload(sandboxRuntime, false, abortController.signal);
      sendJson(200, payload);
      return;
    }

    if (pathname === "/api/v1/sandbox/runtime/probe") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 POST 触发轻量运行时能力探测。" });
        return;
      }
      const payload = await buildStatusPayload(sandboxRuntime, true, abortController.signal);
      sendJson(200, payload);
      return;
    }

    sendJson(404, { error: "NOT_FOUND", message: "请求的沙盒运行时状态接口不存在。" });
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
