import { createHash } from "node:crypto";
import {
  skillContractHash,
  type SkillBinding,
  type SkillDeclaration,
} from "../skill-flow.js";
import {
  STARCORE_CONTRACT_VERSION,
  type SandboxServiceStatusProjection,
  type StarcoreDefinition,
  type ToolCapabilityBinding,
  type ToolCapabilityDeclaration,
  type ToolInput,
} from "../starcore.js";

export const SANDBOX_STARCORE_ID = "sandbox";
export const SANDBOX_STATUS_TOOL_NAME = "sandbox_status";
export const SANDBOX_STATUS_CAPABILITY_ID = "tool:sandbox:sandbox_status";
export const SANDBOX_USAGE_SKILL_ID = "sandbox:usage";

export const SANDBOX_USAGE_SKILL_CONTENT = [
  "# Stardust 沙盒使用指南（S3.1）",
  "",
  "1. 隔离环境定位：Sandbox 是由 Stardust Core 统一管理与调度的隔离 Linux 容器执行环境基础设施。",
  "2. 当前开放能力范围：当前 S3.1 阶段仅提供只读状态查询工具 `sandbox_status`，尚未开放任何沙盒创建、命令执行或文件读写工具。",
  "3. 状态与权限严格区分：`sandbox_status` 返回的就绪状态仅表示底层基础设施健康情况，不代表当前已获得命令执行权限（`commandExecAvailable` 恒为 `false`）。",
  "4. 严禁虚构执行结果：在没有真实后续执行类 Tool 返回明确证据前，绝对不得声称已经创建沙盒、运行程序或脚本、安装依赖、修改文件或生成任何产物。",
  "5. 严禁绕过隔离边界：不得尝试通过其他星核、渠道或任何宿主接口绕过 Sandbox 安全边界替代执行命令或访问宿主路径。",
  "6. 遵守授权与人工审批：调用 `sandbox_status` 必须遵循 Core 请求级能力授权与用户人工审批流程；若用户拒绝审批或工具被停用，应尊重该决定。",
  "7. 如实告知不可用原因：当 `sandbox_status` 显示平台不支持、Runtime 未安装、Scheduler 未就绪、Worker 不可用或命令执行未开放时，应依据返回码向用户如实说明原因，不得猜测或编造运行输出。",
].join("\n");

export const SANDBOX_USAGE_SKILL_CONTENT_HASH = createHash("sha256")
  .update(SANDBOX_USAGE_SKILL_CONTENT, "utf8")
  .digest("hex");

export const sandboxStatusToolDeclaration: ToolCapabilityDeclaration = {
  id: SANDBOX_STATUS_TOOL_NAME,
  name: SANDBOX_STATUS_TOOL_NAME,
  title: "查询沙盒基础设施状态",
  description:
    "查询当前 Stardust Sandbox 基础设施的安全、只读状态（不创建或唤醒沙盒，不执行任何命令，不修改沙盒状态）。",
  version: "1.0.0",
  defaultEnabled: true,
  channels: ["web"],
  allowCrossStarcoreLifecycle: false,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
};

export const sandboxUsageSkillDeclaration: SkillDeclaration = {
  id: SANDBOX_USAGE_SKILL_ID,
  owner: SANDBOX_STARCORE_ID,
  name: "沙盒使用指南",
  description:
    "说明当前 Stardust Sandbox 隔离执行环境的能力范围、只读状态查询边界与严禁虚构执行结果的安全约束。",
  version: "1.0.0",
  contentHash: SANDBOX_USAGE_SKILL_CONTENT_HASH,
  channels: ["web"],
  keywords: [
    "沙盒",
    "sandbox",
    "sandbox_status",
    "代码运行",
    "运行代码",
    "执行代码",
    "命令执行",
    "执行命令",
    "运行脚本",
    "执行脚本",
    "文件处理",
    "容器",
  ],
  defaultEnabled: true,
  requiredCapabilities: [SANDBOX_STATUS_CAPABILITY_ID],
};

function describeSandboxStatusForModel(status: SandboxServiceStatusProjection): string {
  switch (status.state) {
    case "unsupported_platform":
      return "当前宿主平台不支持 Linux Sandbox 基础设施（platformSupported=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
    case "runtime_unconfigured":
      return "Sandbox Runtime 尚未安装或配置（runtimeConfigured=false, runtimeReady=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
    case "scheduler_not_ready":
      return "Sandbox Runtime 已配置，但 Core SandboxScheduler 尚未完成初始化就绪（schedulerReady=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
    case "unavailable":
      if (status.reasonCode === "WORKER_UNREACHABLE") {
        return "Sandbox Runtime Worker 当前不可达（runtimeReady=false, schedulerReady=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
      }
      if (status.reasonCode === "SCHEDULER_DEGRADED") {
        return "Sandbox 调度器当前处于受限保守锁定状态（schedulerReady=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
      }
      return "Sandbox Runtime 或调度器当前不可用（runtimeReady=false）；只读状态查询已完成，Agent 命令执行能力尚未开放（commandExecAvailable=false）。";
    case "ready":
      return "Sandbox Runtime 与 Core SandboxScheduler 正常就绪（runtimeReady=true, schedulerReady=true），但当前 S3.1 阶段尚未开放 Agent 命令执行能力（commandExecAvailable=false, agentExposureEnabled=false）。";
  }
}

function validateEmptyToolObject(input: unknown): ToolInput | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  if (Object.keys(input).length !== 0 || Object.getOwnPropertySymbols(input).length !== 0) {
    return null;
  }
  return {};
}

export const sandboxStatusToolBinding: ToolCapabilityBinding = {
  id: SANDBOX_STATUS_TOOL_NAME,
  name: SANDBOX_STATUS_TOOL_NAME,
  validate: validateEmptyToolObject,
  prepare() {
    return {
      approval: {
        operation: "查询 Sandbox 基础设施只读状态",
        targetDescription: "Stardust Sandbox 基础设施（受限只读状态投影）",
        risk: "此次操作仅查询 Sandbox 基础设施状态，不执行命令，不修改沙盒。",
      },
    };
  },
  async execute(_input, context) {
    const projection = context.services.sandbox.getStatus();
    return {
      status: "completed",
      code: projection.reasonCode,
      message: describeSandboxStatusForModel(projection),
      data: {
        state: projection.state,
        platformSupported: projection.platformSupported,
        runtimeConfigured: projection.runtimeConfigured,
        runtimeReady: projection.runtimeReady,
        schedulerReady: projection.schedulerReady,
        statusReadAvailable: projection.statusReadAvailable,
        commandExecAvailable: projection.commandExecAvailable,
        agentExposureEnabled: projection.agentExposureEnabled,
        reasonCode: projection.reasonCode,
        commandExecReasonCode: projection.commandExecReasonCode,
        capacity: projection.capacity ? { ...projection.capacity } : null,
      },
    };
  },
};

export const sandboxUsageSkillBinding: SkillBinding = {
  id: SANDBOX_USAGE_SKILL_ID,
  owner: SANDBOX_STARCORE_ID,
  contentHash: SANDBOX_USAGE_SKILL_CONTENT_HASH,
  contractHash: skillContractHash(sandboxUsageSkillDeclaration),
  load(signal) {
    signal.throwIfAborted();
    return SANDBOX_USAGE_SKILL_CONTENT;
  },
};

export const sandboxStarcore: StarcoreDefinition = {
  manifest: {
    id: SANDBOX_STARCORE_ID,
    name: "Sandbox",
    version: "1.0.0",
    contractVersion: STARCORE_CONTRACT_VERSION,
    description:
      "沙盒隔离执行环境能力星核：提供 Sandbox 基础设施只读状态查询 Tool 与沙盒使用指南 Skill（S3.1 尚未开放命令执行）。",
    fields: [],
    capabilities: {
      tools: [sandboxStatusToolDeclaration],
      skills: [sandboxUsageSkillDeclaration],
    },
    services: [
      {
        service: "sandbox",
        permissions: ["status_read"],
      },
    ],
  },
  bindings: {
    tools: [sandboxStatusToolBinding],
    skills: [sandboxUsageSkillBinding],
  },
};

export const sandboxExtension = sandboxStarcore;
