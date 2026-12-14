import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { promptContractHash } from "../../apps/server/dist/prompt-capability.js";
import { skillContractHash } from "../../apps/server/dist/skill-flow.js";

export const sha256Hex = text => createHash("sha256").update(text, "utf8").digest("hex");

export function makeSkillPair(owner, name, body, overrides = {}) {
  const contentHash = sha256Hex(body);
  const declaration = {
    id: `${owner}:${name}`,
    owner,
    name,
    description: overrides.description ?? `Skill ${owner}:${name}`,
    version: overrides.version ?? "1.0.0",
    contentHash,
    channels: overrides.channels ?? ["web"],
    keywords: overrides.keywords ?? [name],
    defaultEnabled: overrides.defaultEnabled ?? true,
    requiredCapabilities: overrides.requiredCapabilities ?? [],
  };
  const binding = {
    id: declaration.id,
    owner,
    contentHash,
    contractHash: skillContractHash(declaration),
    load: overrides.load ?? (async () => body),
  };
  return { declaration, binding, body };
}

export function makePromptPair(owner, name, body, overrides = {}) {
  const contentHash = sha256Hex(body);
  const declaration = {
    id: `${owner}:${name}`,
    owner,
    name,
    description: overrides.description ?? `Prompt ${owner}:${name}`,
    version: overrides.version ?? "1.0.0",
    contentHash,
    scopes: overrides.scopes ?? ["web"],
    order: overrides.order ?? 100,
    maxBytes: overrides.maxBytes ?? 2048,
    defaultEnabled: overrides.defaultEnabled ?? false,
  };
  const binding = {
    id: declaration.id,
    owner,
    contentHash,
    contractHash: promptContractHash(declaration),
    load: overrides.load ?? (async () => body),
  };
  return { declaration, binding, body };
}

/**
 * Test-only channel-less multi-capability Starcore fixture.
 * Combines Tool (x2) + Skill (with requiredCapabilities) + Prompt + Lifecycle + Storage/Lifecycle/Sandbox service bindings.
 * Must NEVER be added to production bundledExtensions.
 */
export function createCapabilityLabStarcore(options = {}) {
  const id = options.id ?? "capability-lab";
  const skillBody =
    options.skillBody ??
    "LAB_PLAYBOOK_MARKER: 按步骤核对主题与关注级别，仅作为参考知识，不授予任何额外权限。";
  const promptBody =
    options.promptBody ??
    "LAB_PROMPT_MARKER: 输出巡检结论时优先使用结构化要点，不得覆盖 Core 安全边界。";

  const playbook = makeSkillPair(id, "playbook", skillBody, {
    channels: ["web", "lifecycle"],
    keywords: ["playbook", "巡检", "规范"],
    requiredCapabilities: [`tool:${id}:lab_inspect_note`],
    load: options.onLoadSkill,
  });

  const stylePrompt = makePromptPair(id, "style-guide", promptBody, {
    scopes: ["web", "lifecycle"],
    order: 20,
    maxBytes: 2048,
    defaultEnabled: options.promptDefaultEnabled ?? false,
    load: options.onLoadPrompt,
  });

  const runtimeRecords = [];
  const toolExecutions = [];
  const lifecycleResults = [];

  const inspectToolDeclaration = {
    id: "lab_inspect_note",
    name: "lab_inspect_note",
    title: "结构化巡检记录",
    description: "生成一条结构化巡检记录（无渠道通用多字段 Tool）。",
    version: "1.0.0",
    defaultEnabled: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["topic", "severity"],
      properties: {
        topic: { type: "string", description: "巡检主题" },
        severity: { type: "string", enum: ["low", "normal", "high"], description: "关注级别" },
      },
    },
  };

  const reportToolDeclaration = {
    id: "lab_store_report",
    name: "lab_store_report",
    title: "写入巡检报告至 Storage",
    description: "将巡检摘要写入受控 Storage outputs 目录。",
    version: "1.0.0",
    defaultEnabled: false,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["filename", "summary"],
      properties: {
        filename: { type: "string", description: "文件名" },
        summary: { type: "string", description: "摘要正文" },
      },
    },
  };

  const inspectToolBinding = {
    id: "lab_inspect_note",
    name: "lab_inspect_note",
    validate(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
      const severity = typeof raw.severity === "string" ? raw.severity.trim() : "";
      if (!topic || topic.length > 120 || !["low", "normal", "high"].includes(severity)) {
        return null;
      }
      return { topic, severity };
    },
    prepare(input) {
      return {
        approval: {
          operation: "记录结构化巡检项",
          targetDescription: `能力实验室 (${id})`,
          fields: [
            { key: "topic", label: "巡检主题", value: String(input.topic) },
            { key: "severity", label: "关注级别", value: String(input.severity) },
          ],
          risk: "写入实验巡检记录，需用户明确确认参数摘要。",
        },
      };
    },
    prepareLifecycle() {
      return { allow: true };
    },
    async execute(input, context) {
      if (options.onInspectExecute) {
        return await options.onInspectExecute(input, context);
      }
      toolExecutions.push({
        toolName: context.toolName,
        capabilityId: context.capabilityId,
        starcoreId: context.starcoreId,
        agentId: context.agentId,
        generationId: context.generationId,
        source: structuredClone(context.source),
        input: structuredClone(input),
      });
      return {
        status: "completed",
        message: `已记录巡检：${input.topic} [${input.severity}]`,
        data: {
          topic: input.topic,
          severity: input.severity,
          starcoreId: context.starcoreId,
          generationId: context.generationId,
        },
      };
    },
  };

  const reportToolBinding = {
    id: "lab_store_report",
    name: "lab_store_report",
    validate(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const filename = typeof raw.filename === "string" ? raw.filename.trim() : "";
      const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(filename) || !summary || summary.length > 1000) {
        return null;
      }
      return { filename, summary };
    },
    prepare(input) {
      return {
        approval: {
          operation: "写入巡检报告文件",
          targetDescription: `Storage outputs/${input.filename}`,
          fields: [
            { key: "filename", label: "目标文件", value: `outputs/${input.filename}` },
            { key: "summary", label: "报告摘要", value: String(input.summary) },
          ],
          risk: "将在受控 Storage 的 outputs 目录创建新报告文件。",
        },
      };
    },
    async execute(input, context) {
      await context.services.storage.writeStream(
        `outputs/${input.filename}`,
        Readable.from([Buffer.from(String(input.summary), "utf8")]),
      );
      toolExecutions.push({
        toolName: context.toolName,
        capabilityId: context.capabilityId,
        starcoreId: context.starcoreId,
        generationId: context.generationId,
        source: structuredClone(context.source),
        input: structuredClone(input),
      });
      return {
        status: "completed",
        message: `已保存 outputs/${input.filename}`,
      };
    },
  };

  const definition = {
    manifest: {
      id,
      name: "能力组合实验星核",
      version: "1.0.0",
      contractVersion: 1,
      description: "无渠道多能力测试星核（Tool + Skill + Prompt + Lifecycle + Storage/Sandbox 服务声明）。",
      fields: [
        {
          key: "workspaceLabel",
          env: "LAB_WORKSPACE_LABEL",
          label: "工作区标识",
          sensitive: false,
          required: false,
        },
        {
          key: "apiToken",
          env: "LAB_API_TOKEN",
          label: "实验凭据",
          sensitive: true,
          required: false,
        },
      ],
      services: options.services ?? [
        { service: "storage", permissions: ["storage_access"] },
        { service: "lifecycle", permissions: ["task_management"] },
        { service: "sandbox", permissions: ["status_read", "command_exec"], optional: true },
      ],
      storage: [{ directory: "outputs", operations: ["list", "read", "write"] }],
      capabilities: {
        tools: [inspectToolDeclaration, reportToolDeclaration],
        skills: [playbook.declaration],
        prompts: [stylePrompt.declaration],
        lifecycles: [
          {
            id: "periodic-synthesis",
            name: "定期巡检综合",
            description: "执行无渠道星核的周期巡检任务。",
            prompt: "请调用 lab_inspect_note 或总结当前状态。",
            skills: [playbook.declaration.id],
            tools: ["lab_inspect_note"],
          },
        ],
      },
    },
    bindings: {
      tools: [inspectToolBinding, reportToolBinding],
      skills: [playbook.binding],
      prompts: [stylePrompt.binding],
      lifecycle: {
        async onResult(result, ctx) {
          lifecycleResults.push({ result, generationId: ctx.generationId });
        },
      },
      createInstance(runtimeCtx) {
        const record = {
          context: runtimeCtx,
          started: false,
          stopped: false,
        };
        runtimeRecords.push(record);
        return {
          start() {
            record.started = true;
            runtimeCtx.setRuntimeState("running");
          },
          stop() {
            record.stopped = true;
          },
        };
      },
    },
  };

  return {
    definition,
    playbook,
    stylePrompt,
    runtimeRecords,
    toolExecutions,
    lifecycleResults,
    latestContext: () => runtimeRecords.at(-1)?.context ?? null,
  };
}

export function createPureSkillStarcore(id = "pure-skill-pack") {
  const checklist = makeSkillPair(
    id,
    "architecture-checklist",
    "PURE_SKILL_MARKER: 架构核查清单（无渠道、无运行实例、无 Tool 权限）。",
    {
      channels: ["web"],
      keywords: ["checklist", "架构清单"],
      defaultEnabled: true,
    },
  );
  return {
    checklist,
    definition: {
      manifest: {
        id,
        name: "纯知识清单星核",
        version: "1.0.0",
        contractVersion: 1,
        description: "仅声明与绑定 Skill 能力的无渠道星核。",
        fields: [],
        capabilities: {
          skills: [checklist.declaration],
        },
      },
      bindings: {
        skills: [checklist.binding],
      },
    },
  };
}

export function createPurePromptStarcore(id = "pure-prompt-pack") {
  const webPrompt = makePromptPair(
    id,
    "concise-tone",
    "PURE_WEB_PROMPT_MARKER: 在 Web 渠道回答时保持条理分明。",
    {
      scopes: ["web"],
      order: 10,
      defaultEnabled: false,
    },
  );
  const qqOnlyPrompt = makePromptPair(
    id,
    "qq-etiquette",
    "PURE_QQ_PROMPT_MARKER: 仅在 QQ 渠道生效的简短礼仪补充。",
    {
      scopes: ["channel:qq-bot"],
      order: 30,
      defaultEnabled: false,
    },
  );
  return {
    webPrompt,
    qqOnlyPrompt,
    definition: {
      manifest: {
        id,
        name: "纯行为提示星核",
        version: "1.0.0",
        contractVersion: 1,
        description: "仅声明与绑定 Prompt 能力的无渠道星核。",
        fields: [],
        capabilities: {
          prompts: [webPrompt.declaration, qqOnlyPrompt.declaration],
        },
      },
      bindings: {
        prompts: [webPrompt.binding, qqOnlyPrompt.binding],
      },
    },
  };
}

export function createUntrustedDeclarationStarcore(id = "untrusted-decl") {
  const rawSkill = makeSkillPair(id, "ghost-skill", "UNTRUSTED_SKILL_TEXT");
  const rawPrompt = makePromptPair(id, "ghost-prompt", "UNTRUSTED_PROMPT_TEXT", {
    defaultEnabled: true,
  });
  return {
    definition: {
      manifest: {
        id,
        name: "仅声明无绑定星核",
        version: "1.0.0",
        contractVersion: 1,
        description: "仅提供声明性 Manifest、无受信任运行时绑定的星核。",
        fields: [],
        capabilities: {
          tools: [
            {
              name: "ghost_tool",
              description: "未绑定的声明性 Tool",
              defaultEnabled: true,
              parameters: { type: "object", properties: {} },
            },
          ],
          skills: [rawSkill.declaration],
          prompts: [rawPrompt.declaration],
        },
      },
      // Deliberately NO bindings!
    },
  };
}

export function createPendingMigrationStarcore(id = "legacy-bridge") {
  let instanceCreated = false;
  return {
    wasInstanceCreated: () => instanceCreated,
    definition: {
      manifest: {
        id,
        name: "旧版待迁移星核",
        version: "0.9.0",
        contractVersion: 1,
        description: "用于验证 pending_migration 隔离与历史数据保留的待迁移星核。",
        migration: {
          status: "pending_migration",
          reason: "该星核尚未完成 S3.0 Starcore 契约迁移，已禁止启动旧运行实例并保留全部历史数据。",
          targetContractVersion: 1,
        },
        fields: [
          {
            key: "accountId",
            env: "LEGACY_BRIDGE_ACCOUNT_ID",
            label: "历史账号 ID",
            sensitive: false,
            required: true,
          },
          {
            key: "secretToken",
            env: "LEGACY_BRIDGE_SECRET",
            label: "历史密钥",
            sensitive: true,
            required: true,
          },
        ],
        capabilities: {
          channel: {
            channelId: id,
            name: "旧版渠道",
            description: "待迁移渠道",
          },
          tools: [
            {
              name: "legacy_bridge_send",
              description: "待迁移外发工具",
              defaultEnabled: true,
              parameters: { type: "object", properties: {} },
            },
          ],
          lifecycles: [
            {
              id: "legacy-check",
              name: "历史周期检查",
              description: "待迁移生命周期定义",
              prompt: "不应执行。",
            },
          ],
        },
      },
      bindings: {
        createInstance() {
          instanceCreated = true;
          return { start() {}, stop() {} };
        },
      },
    },
  };
}
