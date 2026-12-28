# Stardust S3.0 — 星核（Starcore）统一架构规范

## 1. 架构定位与演进目标

**星核（Starcore）**是 Stardust 的**通用能力扩展单位**，而非单纯的外部聊天渠道插件。

在 S3.0 之前，扩展系统由互斥的 `ExtensionManifest.type: "channel" | "tool"`、`ChannelHost`、`ChannelInstance` 以及以消息发送为中心的 `ToolHost`（`targets()` / `send()`）主导：非渠道扩展不得不伪装成 `"channel"` 或依赖专用特例分支，`ToolRuns` 与 WebUI 也围绕“渠道 / 工具”二元分类耦合。

S3.0 彻底废弃互斥的星核类型与旧宿主接口，建立统一的 **`StarcoreDefinition` 能力组合模型**。一枚星核可以按需声明并绑定以下任意一种或多种能力与基础设施需求：

- **Channel**：外部或内置交互渠道（如 `web-chat`、`qq-bot`）
- **Tool**：主 Agent 或生命周期任务可调用的结构化操作能力
- **Skill**：按任务关键词或显式引用动态加载的参考知识与操作指南
- **Prompt**：受范围、顺序与字节预算约束的从属补充行为指导
- **Lifecycle**：由 Core 持久化调度的主 Agent 定时唤起定义
- **Core Services / Storage / Context / Management**：受控 Core 服务依赖、持久存储目录声明、上下文策略声明及受控管理子页面

一枚星核**不需要实现 Channel 即可安装、启用与运行**（例如纯 Skill 星核、纯 Prompt 星核、无渠道多 Tool 星核，以及未来的 S3.1 Sandbox 星核、浏览器星核、搜索星核与 MCP 星核）。

---

## 2. Starcore Manifest 规范

星核包由纯声明性的 `StarcoreManifest`、发行包内受信任代码提供的 `StarcoreBindings` 以及可选的只读流程声明 `StarcoreFlowContract` 组成（定义见 `apps/server/src/starcore.ts`）：

```ts
export const STARCORE_CONTRACT_VERSION = 1;

export interface StarcoreDefinition {
  manifest: StarcoreManifest;
  bindings?: StarcoreBindings;
  flow?: StarcoreFlowContract;
}

export interface StarcoreManifest {
  id: string;                                        // 稳定星核 ID：^[a-z0-9]+(?:-[a-z0-9]+)*$
  name: string;                                      // 显示名称
  version: string;                                   // 星核语义版本
  contractVersion?: number;                          // 契约版本（默认 1，不匹配时拒绝装载）
  description: string;                               // 职责简介
  builtin?: boolean;                                 // 是否属于不可卸载的内置星核（如 web-chat）
  migration?: StarcoreMigrationNotice;               // 可选待迁移隔离声明（status: "pending_migration"）
  fields: readonly ExtensionField[];                 // 独立隔离于 env/<id>/.env 的配置字段声明
  capabilities?: StarcoreCapabilityDeclarations;     // 提供的能力声明（channel / tools / skills / prompts / lifecycles）
  services?: readonly StarcoreServiceRequirement[];  // 申请访问的 Core 基础设施服务与细粒度权限
  storage?: readonly StoragePermissionDeclaration[]; // 期望申请的 Storage 根目录及操作范围（声明不等于授权）
  context?: ChannelContextDefinition;                // 可选上下文容量与综合触发默认策略
  managementPages?: readonly ManagementPage[];       // 可选受控管理页面声明（缺省时按实际能力自动推导）
}
```

### 2.1 纯声明约束

- `StarcoreManifest` 是纯声明性元数据，**不能直接携带可执行函数、不能引用宿主机任意路径动态加载 JS，也不能自行授予运行时权限**。
- 所有可执行逻辑必须通过发行包内受信任代码显式装配在 `StarcoreBindings` 中；仅有 Manifest 声明而缺少对应可信绑定的 Tool、Skill、Prompt 固定标记为 `trusted: false`、`available: false`（`unavailableReason: "untrusted"`），无法被枚举进模型可用列表或直接调用。

### 2.2 六类严格区分的状态语义

`StarcoreView` 与 `CapabilityCatalog` 显式区分以下六个正交维度，禁止相互混用：

| 状态字段 | 含义 |
| :--- | :--- |
| `bundled` | 是否随当前 Stardust 正式发行包内置分发（生产环境 `bundledExtensions`） |
| `builtin` | 是否属于系统内置、默认安装且禁止卸载的基础星核（如 `web-chat`） |
| `installed` | 用户是否已在当前实例中安装该星核（持久化于 `data/extensions.json`） |
| `enabled` | 用户是否已启用该星核 |
| `loaded` | 当前运行世代（`RuntimeGeneration`）是否已在内存中成功装载并处于活跃态（`running` 或 `degraded`） |
| `capability.available` | 某一项具体能力在当前时刻是否同时满足“已安装 + 星核已启用 + 可信绑定一致 + 单能力已启用 + 依赖就绪 + 运行时无阻断覆盖” |

---

## 3. 通用星核生命周期（`StarcoreInstance`）

S3.0 以渠道无关的 `StarcoreInstance` 与 `StarcoreRuntimeContext` 替代旧 `ChannelInstance` 与 `ChannelHost`：

```ts
export type StarcoreRuntimeState =
  | "stopped"
  | "starting"
  | "running"
  | "degraded"
  | "error"
  | "pending_migration";

export interface StarcoreRuntimeContext {
  readonly starcoreId: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly config: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly services: StarcoreAuthorizedServices;
  setRuntimeState(
    state: Exclude<StarcoreRuntimeState, "stopped" | "pending_migration">,
    error?: string,
  ): void;
  setCapabilityAvailability(
    capabilityId: string,
    override: CapabilityAvailabilityOverride | null,
  ): void;
  reportOperationalError(code: "MODEL_FAILED" | "SEND_FAILED"): void;
  log(
    level: "DEBUG" | "INFO" | "WARN" | "ERROR",
    message: string,
    details?: Record<string, unknown>,
  ): void;
}

export interface StarcoreInstance {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
}
```

### 3.1 运行世代（Generation）与撤销语义

1. **无后台守护协程的静态能力型星核**：若星核仅提供纯 `Skill`、纯 `Prompt` 或无状态 `Tool`，无需提供 `bindings.createInstance`；启用后 Core 自动为其建立活跃的 `RuntimeGeneration`（`state = "running"`），管理世代租约与服务代理。
2. **有状态星核运行实例**：提供 `bindings.createInstance(context)`，每次启用或配置热重载均分配全新 `generationId`、非敏感配置指纹 `instanceFingerprint` 与专属 `AbortController`。
3. **停用、重配、卸载与服务关闭收口**：
   - 立即将旧 `RuntimeGeneration` 标记为 `active = false`，同步中止世代 `AbortSignal` 及该星核名下全部能力租约（`leases`）。
   - 同步调用 `instance.stop()` 触发底层连接断开，并等待已启动的受控收尾工作（如在途平台投递或已进入执行体的 Tool Promise）结束，绝不因不合作的上游模型请求造成停用死锁。
   - 旧世代持有的 `context.services`、旧能力租约与旧 `requestCapabilities()` 快照**永久失效**；即使随后重新启用星核，也只会产生全新的 `generationId`，旧句柄调用固定返回 `STARCORE_GENERATION_INVALID`（HTTP `409`）。
4. **星核运行态与单能力可用态解耦**：
   - 星核可通过 `setCapabilityAvailability("tool:<name>", { available: false, reason: "runtime_uninstalled" })` 单独标记某项能力暂不可用，而星核自身保持 `state: "running"`，不会误报为“渠道连接失败”；同时该调用会自动撤销对应能力及其下游依赖能力的活跃租约。

---

## 4. Capability Registry 与 Capability Provider

### 4.1 统一能力注册模型

`ExtensionManager` 维护唯一的统一能力注册表（禁止平行建立第二套能力目录），覆盖五类标准能力：

| 能力种类 (`CapabilityKind`) | 规范化能力 ID 格式 | 模型可见标识 | 独立启停控制 |
| :--- | :--- | :--- | :--- |
| `channel` | `channel:<starcoreId>:<channelId>` | 不直接暴露为模型函数 | 随星核启停 |
| `tool` | `tool:<starcoreId>:<localId>` | `toolName`（全局唯一函数名） | `setToolEnabled(starcoreId, name, enabled)` |
| `skill` | `skill:<starcoreId>:<name>` | `<starcoreId>:<name>` | `setSkillEnabled(starcoreId, skillId, enabled)` |
| `prompt` | `prompt:<starcoreId>:<name>` | `<starcoreId>:<name>` | `setPromptEnabled(starcoreId, promptId, enabled)` |
| `lifecycle` | `lifecycle:<starcoreId>:<defId>` | 不直接暴露为模型函数 | 随星核启停与任务级暂停/恢复 |

- **冲突拒绝**：构造阶段严格校验并拒绝重复星核 ID（`DUPLICATE_EXTENSION`）、重复能力 ID（`DUPLICATE_CAPABILITY_ID`）、跨星核模型可见 Tool 名称冲突（`DUPLICATE_TOOL`）以及未在 Manifest 声明的私自 Tool 绑定（`UNDECLARED_TOOL_BINDING`）。

### 4.2 六阶段授权推进链

能力注册绝不等于获得执行权。每次请求按以下六阶段收敛：

```text
1. 注册 (Registered)     Manifest 声明且与包内可信 StarcoreBindings 完成哈希/签名配对
   ↓
2. 启用 (Enabled)        星核已安装并启用，且该 Tool / Skill / Prompt 开关处于启用状态
   ↓
3. 环境可用 (Available)  当前运行世代活跃、无 runtime_uninstalled / channel_disconnected 阻断，且依赖能力就绪
   ↓
4. 请求可见 (Visible)    requestCapabilities(policy) 按请求渠道范围与 Core Agent 策略裁剪快照并签发请求级租约
   ↓
5. 有权调用 (Authorized) 执行流（SkillFlow / Prompt 组合 / ToolRuns.prepareTool）复核实时租约与输入范围（allowInput）
   ↓
6. 实际执行 (Executed)   通过人工审批（或显式 prepareLifecycle 准入）后，执行前再次校验租约与 Core 权限，注入可信上下文执行
```

---

## 5. Core Service Broker（基础设施服务装配）

S3.0 严格区分两个方向：

- **Capability（星核 → Stardust）**：星核向主 Agent、生命周期或渠道入口提供的能力。
- **Service（Core → 星核）**：Core 经身份与权限校验后，向星核授予的受限基础设施访问切面（Facet）。

### 5.1 声明与受限切面

星核必须在 `manifest.services` 中显式声明所需服务与细粒度权限（实现见 `apps/server/src/starcore-services.ts`）：

| 服务名称 (`service`) | 可声明权限 (`permissions`) | 授予的受限接口 |
| :--- | :--- | :--- |
| `storage` | `"storage_access"` | `StarcoreStorageHost`（仍受用户在 Storage 页面授予的目录级 `read/write/delete` 约束） |
| `lifecycle` | `"task_management"` | `LifecycleHost`（强制绑定当前 `starcoreId` 与 `instanceFingerprint`，禁止跨星核读写任务） |
| `channel` | `"inbound_dispatch"`, `"people_observation"`, `"passive_observation"`, `"context_scope"`, `"input_flow"` | `StarcoreChannelService`（按单项权限放行入站派发、人物观察、被动上下文记录、动态作用域申请与入站图执行） |
| `sandbox` | `"status_read"`, `"command_exec"` | `StarcoreSandboxService`（`status_read` 授予无副作用只读状态投影 `getStatus()`；S3.2 起 `command_exec` 授予受归属、配额与调度器租约保护的 `listSandboxes()`、`createSandbox()`、`inspectSandbox()`、`executeCommand()` 与 `destroySandbox()`） |

### 5.2 强制校验与禁止暴露清单

每次调用服务切面方法时，`createStarcoreServiceBroker` 均实时校验：
1. 该服务是否已在 `manifest.services` 声明（未声明抛出 `STARCORE_SERVICE_UNDECLARED` `403`）。
2. 当前方法对应的细粒度权限是否已声明（未声明抛出 `STARCORE_SERVICE_PERMISSION_DENIED` `403`）。
3. 所属运行世代 `generationId` 是否仍然活跃且信号未中止（已失效抛出 `STARCORE_GENERATION_INVALID` `409`）。
4. 当前单次工具或请求级 `callSignal` 是否已取消（已取消抛出 `REQUEST_CANCELLED` `499`）。

**严禁向任何星核直接暴露以下底层对象**：
- SQLite `DatabaseSync` 连接
- 完整 `ConversationService`、`StorageService` 或 `LifecycleCoordinator` 实例
- 完整 `SandboxScheduler`、`PodmanRuntime` 或 Worker IPC Token
- Core 根 `.env` / 模型密钥 / 会话控制令牌
- 任意宿主机文件系统或子进程命令执行接口

---

## 6. `ToolInvocationContext` 与通用 Tool 契约

### 6.1 业务无关的 Tool 契约

S3.0 删除了以消息目标与发送为核心的 `ToolHost`，改为统一的 `ToolCapabilityDeclaration` + `ToolCapabilityBinding`：

```ts
export type ToolApprovalPolicy = "required" | "automatic";

export interface ToolCapabilityBinding {
  id?: string;
  name: string;
  approvalPolicy?: ToolApprovalPolicy;
  validate(input: unknown): ToolInput | null;
  prepare(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): { approval: ToolApproval } | { automatic: ToolAutomaticSummary } | { error: string };
  prepareLifecycle?(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): LifecycleToolPreparation;
  execute(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): Promise<ToolResult>;
  buildInvocationHint?(context: ToolHintContext): string | undefined;
}
```

- **通用 Tool 审批策略契约（`approvalPolicy: "required" | "automatic"`）**：
  1. **向后兼容默认**：未显式声明 `approvalPolicy` 的旧版 Tool 默认保持 `"required"`（需管理员人工审批）。
  2. **双向受信声明与闭锁保护**：`"automatic"` 必须由随正式发行包分发（`bundled: true`）的 `StarcoreManifest` 与可信 `ToolCapabilityBinding` 同时一致声明，并经当前渠道 Core 策略（`allowAutomaticTool`）允许；任何仅在 Manifest 自述 `"automatic"`、Manifest 与 Binding 策略不一致、未知策略枚举或非发行包星核试图绑定 `"automatic"` 的行为均立即闭锁（`trusted: false`、`available: false`，准备期拒绝 `INVALID_APPROVAL_POLICY` 或 `APPROVAL_POLICY_FORBIDDEN`）。模型参数或提示词无法伪造或覆盖审批策略。
  3. **统一执行管线与诚实审计**：`automatic` 调用不按 `sandbox_*` 名称前缀开旁路，也不跳过既有执行流；`ToolRuns` 在 `prepareTool()` 返回 `{ automatic }` 后与人工批准调用复用同一 `executePreparedCall()` 入口（包含参数校验、输入范围校验、能力快照、世代校验、M3-B `runToolExecutionFlow` 全阶段验证、取消信号与服务切面授权），不受 5 分钟人工审批等待期限截断，且运行日志与调用记录如实标记 `approval: "automatic"`，**绝不伪造 `approval: "approved"`**。QQ 渠道（`QQToolRuns`）保持 `allowAutomaticTool: () => false`，既有人工审批行为零变更。

- **可选调用提示（`buildInvocationHint`）**：仅当某枚已启用且对当前请求授权的 Tool 显式提供非空提示（如 `qq-bot` 的 `send_message` 提供临时不透明目标引用列表）时，`ToolRuns` 才注入该提示；无此类 Tool 时不再向所有工具对话注入空的“可用消息渠道”系统消息。
- **输入范围前置校验（反侧信道探测）**：在 `ExtensionManager.prepareTool()` 中，`allowInput(name, validated)` 在 `validate()` 之后、`prepare()` 之前立即执行，防止未授权请求通过 `TARGET_AMBIGUOUS` / `TARGET_UNAVAILABLE` 等准备期错误码探测跨会话目标存在性。
- **通用多字段安全审批投影**：`ToolApproval` 支持结构化 `fields?: readonly { key?: string; label: string; value: string }[]`。`ToolRuns.approvalView()` 中的 `validateSafeApprovalProjection` 强制核对 `input` 的每一个参数键均已被用户可见摘要覆盖且不含控制字符或原始目标令牌；任何未覆盖的隐藏参数均会触发 `canApprove: false` 闭锁。

### 6.2 `ToolInvocationContext`

`ToolInvocationContext` 仅由 Core 构造并冻结，模型参数、用户昵称、提示词或外部请求体均无法伪造：

- `agentId`：当前执行主体（如 `"stardust-main"` 或 `"stardust-lifecycle"`）
- `starcoreId` / `capabilityId` / `toolName`：该 Tool 注册归属的真实星核与能力标识
- `generationId` / `instanceFingerprint`：当前活跃运行世代与实例配置指纹
- `source`：由服务端可信入口派生的触发来源（`{ starcoreId, channelId, conversationId }`；注意触发来源仅表示请求入口，不等同于跨星核操作权限主体）
- `requestId` / `runId` / `toolCallId` / `deadlineMs`：调用链追踪与截止时间
- `reportStage?(stage)`：可选实时执行阶段回调（`"queued"` 等待调度、`"preparing"` 准备沙盒、`"executing"` 执行中），供 Web 对话界面无伪造地展示自动工具推进状态
- `signal`：复合取消信号（请求取消 ∪ Core Agent 权限撤销 ∪ 能力租约撤销 ∪ 星核世代停止）
- `services`：绑定当前星核声明权限与复合取消信号的 `StarcoreAuthorizedServices`

---

## 7. Skill 与 Prompt 能力契约

### 7.1 Skill 能力（任务级知识与指南）

- 沿用 `<starcoreId>:<name>` 命名空间、SHA-256 `contentHash` 与完整声明 `contractHash` 双重校验、单篇 `32,000` 字节上限与单请求 `6,000` 字节总预算。
- **实时能力依赖（`requiredCapabilities` 与 `requiredAnyCapabilities`）**：`SkillFlow` 与 `ExtensionManager.skillSnapshot()` 根据当前真实授权快照（`isCapabilityAuthorized`）动态判定依赖是否满足（缺省回调默认闭锁返回 `false`）。`requiredCapabilities` 要求所列能力全部就绪；S3.2 新增可选 `requiredAnyCapabilities`，要求所列能力中至少一项在当前请求已授权可用（关闭部分可选 Tool 时不误禁其余有效能力的指南，全部关闭时同样标记 `dependency_unavailable` 并级联撤销在途租约）。
- Skill 正文始终以从属参考消息注入，不授予任何 Tool 调用权限或系统规则覆盖权。

### 7.2 Prompt 能力（从属行为指导）

S3.0 将 `Prompt` 正式定义为独立于 `Skill` 的一等能力（实现见 `apps/server/src/prompt-capability.ts`），确立严格的六层指令优先级体系：

1. **Core 固定安全约束**（最高优先级，不可覆盖）
2. **用户配置的主 Agent 提示词**（`agentPrompt`）
3. **当前渠道交互补充说明**（如 `webPrompt`）
4. **已授权星核提供的 `Prompt` 能力**（包裹于 `<starcore-prompts>` 从属块内，明确声明不可覆盖前序约束、隐私边界与 Tool 审批）
5. **按任务动态选中的 `Skill` 指南**（包裹于不可信外部指南声明中）
6. **不可信历史上下文、人物显示名、Memory 与当前用户输入**

`Prompt` 能力核心约束：
- **可信绑定与防篡改**：`PromptDeclaration`（`id`、`owner`、`version`、`contentHash`、`scopes`、`order`、`maxBytes`、`defaultEnabled`）必须与包内 `PromptBinding` 的 `contentHash` 及 `contractHash` 完全一致；加载期返回正文哈希不匹配立即抛出 `PROMPT_CAPABILITY_FAILED`，声明被篡改立即标记为 `status: "incompatible"`。
- **生效范围与确定性顺序**：支持 `"web"`、`"qq"`、`"channel"`、`"channel:<id>"`、`"lifecycle"`、`"all"` 范围过滤；按 `(order ?? 100, id)` 确定性排序。
- **字节预算**：单条上限 `8,192` 字节，单次请求总预算 `12,000` 字节；超出剩余预算的条目记入 `skippedBudget` 整条跳过，绝不截断产生半截 XML。
- **零默认生产注入**：内置 `web-chat` 与 `qq-bot` 默认不声明或启用任何额外星核 Prompt；无启用 Prompt 时不输出 `<starcore-prompts>` 标签，保持 Stardust 原有默认人格字节级一致。

---

## 8. 独立能力启停与撤销模型

每个 `Tool`、`Skill`、`Prompt` 均拥有独立持久化启停状态。显式停用某一项能力时，在以下 7 个位置同步生效：

1. **星核管理页面**（`/api/v1/extensions` / `/api/v1/starcores`）
2. **统一能力目录**（`/api/v1/capabilities`）
3. **请求级能力快照**（`requestCapabilities()` 的 `visible` 与已签发快照的 `isEligible()`）
4. **模型 Tool Schema 列表**（`availableTools()`）
5. **等待中的人工审批**（`ToolRuns.decide()` 立即拒绝 `APPROVAL_UNAVAILABLE` 并向模型返回 `TOOL_DISABLED`）
6. **实际执行入口**（`ExtensionManager.executeTool()` 执行前再次校验租约与 `isCapabilityAuthorized`）
7. **生命周期后台执行入口**（`inspectLifecycleTool()` / `executeLifecycleTool()`）

停用单一能力不影响同一星核下的其他兄弟能力（除非另一项 Skill 在 `requiredCapabilities` 中显式声明依赖该能力）。已撤销的能力租约绝不因后续重新启用而自动复活。

---

## 9. 数据迁移策略与向后数据兼容

S3.0 允许破坏性重构代码接口，但保证**零用户持久数据破坏**：

1. **`data/extensions.json` 确定性 v1 → v2 迁移**：
   - 旧版无版本号顶层字典格式在首次读取时自动迁移为 `{ "schemaVersion": 2, "starcores": { ... } }`。
   - 迁移写入前，先原子生成可恢复备份 `data/extensions.v1.backup.json`（`0600`，且校验非符号链接）。
   - 自动将历史独立 `"send-message"` 记录折叠迁移至声明 `legacyExtensionId: "send-message"` 的 `qq-bot.tools.send_message`，同时不覆盖用户已显式保存的 `tools`、`skills`、`prompts`、`flowFingerprint` 及扩展字段。
   - 遇到损坏 JSON、符号链接或未知未来 `schemaVersion` 时，立即安全闭锁抛出 `STATE_UNAVAILABLE`，绝不清空或覆盖原文件。
2. **持久数据零侵入**：
   - `env/<id>/.env` 独立凭据、`data/conversations.sqlite`（会话、短期/长期 Context Library、Memory、People 人物与身份关系、Lifecycle 任务与执行审计）、`data/storage.json` 与 `storage/` 资源目录，以及 Sandbox S1/S2 容器实例、专属持久卷与调度策略均原样保留。

---

## 10. Web 星核、QQ 星核与待迁移隔离机制

### 10.1 Web 星核（`web-chat`）

- 完整迁移至 `StarcoreDefinition`（`apps/server/src/extensions/web-chat.ts`），作为 `builtin: true` 的内置星核运行，声明 `capabilities.channel`（`channelId: "web"`）、受控管理页面（`web-prompt`、`web-tools`、`skills`）与只读流程契约。
- Web 对话、主 Agent 提示词、Web 渠道补充说明、Context Library、Memory、人物关联、Tool/Skill/Prompt 请求链、人工审批与 M4-A 流程发布保持 100% 兼容。

### 10.2 QQ 星核（`qq-bot`）与 `pending_migration` 机制

人物与空间目录是管理端能力。星核以 `manifest.directory` 声明提供者、
账号配置字段及支持的操作，由活跃实例处理刷新。Core 依据已观察身份或空间
确定提供者、账号和作用域，目录能力不进入 Agent Tool 注册表。展示头像的发布
通过声明 `channel.directory_portrait` 的 Broker Facet 校验世代和身份。
离线页面可以通过目录实现的只读缓存投影展示既有资料，无需启动星核。

QQ 的 SDK、头像源、群接口、分页、限流及原始缓存归 QQ 星核。星核私有根使用
Storage 的目录标识、读写删授权、配额和原子发布。Core 保留人物、已观察空间
及成员关系、手工别名和一份展示头像。完整平台名单只用于已授权管理页。

- **QQ 星核已完成 S3.0 原生迁移**（`apps/server/src/extensions/qq-bot.ts`、`qq-send-message.ts`、`qq-capability.ts`）：
  - 通过 `manifest.services` 声明 `channel` 服务五项权限，使用 `runtimeCtx.services.channel` 完成入站派发、人物观察、被动上下文采集、群组独立作用域注册与 `qq-bot:input` 流程图调用。
  - 将活跃世代目标表封装在 `createQQBotExtension` 闭包桥接器内，与 `createQQSendMessageToolBinding`（含 `buildInvocationHint`）安全协作，并通过 `bindings.managementActions` 提供 `capability-targets` 与 `capability-test`，彻底移除旧 `ChannelInstance` 与 `ToolHost` 上的 QQ 专用方法。
- **通用 `pending_migration` 待迁移隔离能力**：
  - 对于任何尚未完成契约迁移的星核，只需在 `StarcoreManifest` 标注 `migration: { status: "pending_migration", reason: "..." }`：
    1. `restore()` 不拉起运行实例，`enable()` 返回 `409 STARCORE_PENDING_MIGRATION`。
    2. 不向模型暴露失效的 Tool 或 Channel，不伪造连接成功状态。
    3. `LifecycleCoordinator` 将该星核名下已持久化的定时任务安全置为 `blocked`（`blockedReason = "STARCORE_PENDING_MIGRATION"`），不执行亦不删除。
    4. 历史配置、聊天记录、上下文域、人物关系、记忆与审计记录全部保留可查；WebUI 星核中心如实展示「待迁移」状态及原因说明。

---

## 11. Sandbox S3.1 星核正式接入规范

S3.1 基于统一星核架构正式交付首枚**完全不包含 Channel** 的随包能力型星核 `sandbox`（实现见 `apps/server/src/extensions/sandbox.ts`，注册于 `apps/server/src/extensions/index.ts` 的 `bundledExtensions`），建立主 Agent 与 Sandbox 基础设施之间的首条真实只读调用链路。

### 11.1 Sandbox 星核与 Core 的责任边界

| 角色 | 核心职责 | 明确禁止事项 |
| :--- | :--- | :--- |
| **`sandbox` 星核**（`apps/server/src/extensions/sandbox.ts`） | 声明并绑定只读状态 Tool `sandbox_status` 与使用指南 Skill `sandbox:usage`；仅申请 `sandbox.status_read` 服务权限；采用无后台协程（无 `createInstance`）的轻量能力星核模式管理能力启停与世代租约 | 不创建第二套 Runtime 或 Scheduler；不创建虚拟渠道、Context 域、Lifecycle 任务或 Prompt；不申请 Storage 权限；不声明 `command_exec` 权限；不直接导入 `PodmanRuntime`、`SandboxScheduler`、Worker IPC 或 SQLite |
| **Stardust Core**（`app.ts` / `sandbox-scheduler.ts` / `starcore-services.ts`） | 独占持有唯一的 `SandboxRuntime` 与 `SandboxScheduler` 单例；维护持久化状态、资源回收与调度队列；通过 Core Service Broker 提供经过冻结与字段白名单脱敏的只读状态投影 `services.sandbox.getStatus()`；执行请求级能力授权、人工审批与世代撤销 | 不向星核暴露宿主机路径、Worker Socket 路径、IPC Token、环境变量、SQLite 连接、其他会话沙盒 ID 或内部对象引用 |

### 11.2 Tool 与 Skill 契约、权限与依赖

1. **只读状态查询 Tool `sandbox_status`**（能力 ID：`tool:sandbox:sandbox_status`）：
   - **渠道范围**：`channels: ["web"]`（仅对 Web 对话开放，不扩大 QQ 或 Lifecycle 能力授权范围；未提供 `prepareLifecycle`）。
   - **严格空对象输入**：JSON Schema 为 `{ type: "object", additionalProperties: false, properties: {} }`；`validate()` 严格拒绝任何额外业务字段（如 `sandboxId`、`ownerId`、`command`、`path` 等）及非普通对象输入。
   - **强制人工审批**：沿用现有 `ToolRuns` 人工审批机制（无自动免审特例），审批摘要明确声明「此次操作仅查询 Sandbox 基础设施状态，不执行命令，不修改沙盒」。
   - **只读无副作用投影**：经 `ToolInvocationContext.services.sandbox.getStatus()` 读取 Core 内存态，区分五类基础设施状态（`unsupported_platform`、`runtime_unconfigured`、`scheduler_not_ready`、`unavailable`、`ready`）及稳定原因码（`PLATFORM_UNSUPPORTED`、`RUNTIME_NOT_INSTALLED`、`SCHEDULER_NOT_INITIALIZED`、`WORKER_UNREACHABLE`、`RUNTIME_UNAVAILABLE`、`SCHEDULER_DEGRADED`、`COMMAND_EXEC_NOT_EXPOSED`）。查询过程**零容器/调度副作用**（不触发 `openConversations()`、`scheduler.initialize()`、`reconcile()`、`probe()` 或任何容器创建/唤醒/停机）。
   - **执行能力边界闭锁**：所有状态下 `statusReadAvailable` 与执行授权严格区分，`agentExposureEnabled` 与 `commandExecAvailable` 恒为 `false`（`commandExecReasonCode = "COMMAND_EXEC_NOT_EXPOSED"`），`executeCommand()` 继续闭锁返回 `403`。
2. **使用指南 Skill `sandbox:usage`**（能力 ID：`skill:sandbox:usage`，名称：「沙盒使用指南」）：
   - **渠道范围与触发**：`channels: ["web"]`，通过相关关键词（`沙盒`、`sandbox`、`代码运行`、`命令执行`、`文件处理`、`容器` 等）或显式 `@sandbox:usage` 按需加载注入，无关对话零注入，不拼接至永久主 Agent Prompt。
   - **双重哈希与实时能力依赖**：具备 SHA-256 `contentHash` 与 `contractHash` 校验，并通过 `requiredCapabilities: ["tool:sandbox:sandbox_status"]` 绑定实时请求授权快照——一旦 `sandbox_status` 在星核管理页或 Core 主 Agent 设置中被停用，`sandbox:usage` 立即标记 `dependency_unavailable` 并从请求可见快照与加载链中剔除。

### 11.3 默认状态、正式启用步骤与停用/卸载撤销语义

- **默认状态**：
  - `sandbox` 星核随正式发行包分发（`bundled: true`、`builtin: false`），**默认未安装（`installed: false`、`enabled: false`）**，默认不向模型暴露任何 Sandbox Tool 或 Skill。
  - Web Skill 按需加载流程在正式运行环境中默认开启（持久化于 `agent_settings` 表的 `web.skillFlow`，默认 `true`；若进程环境或根 `.env` 显式设置了 `STARDUST_WEB_SKILL_FLOW=0|1` 则优先遵循环境覆盖，绝不开启未安装或未授权星核的 Skill）。
- **正式启用步骤**：
  1. 在 WebUI 打开 **「星核 → 已装载星核」**（`#/extensions/installed`），在下方可用槽位点击 **「装载 Sandbox」**（或调用 `POST /api/v1/extensions/sandbox/install`）。
  2. 进入 `Sandbox` 星核详情页点击 **「启用星核」**（或调用 `POST /api/v1/extensions/sandbox/enable`）。
  3. 保持 `sandbox_status` Tool、`sandbox:usage` Skill、Web 渠道 `sandbox_status` 权限（`#/extensions/installed/web-chat/tools`）及主 Agent 设置（`#/settings/agent`）中的「Web Skill 按需加载流程」处于启用状态。
- **Runtime 未安装或 Scheduler 未就绪时的行为**：
  - 基础设施未安装不会导致 `sandbox` 星核加载失败（星核自身保持 `state: "running"`）。调用并批准 `sandbox_status` 后，Tool 正常返回 `runtime_unconfigured`（`RUNTIME_NOT_INSTALLED`）或 `scheduler_not_ready`（`SCHEDULER_NOT_INITIALIZED`）真实诊断，模型结合 `sandbox:usage` 指南如实告知用户，严禁虚构命令执行结果。
- **停用、卸载与撤销语义**：
  - 停用或卸载 `sandbox` 星核会立即中止当前 `RuntimeGeneration`、撤销全部 Tool/Skill 租约，并阻断所有等待审批或尚未执行的调用（随后重新启用会生成全新 `generationId`，旧待审调用永不复活）。
  - 停用或卸载 `sandbox` 星核**不会**卸载宿主机 Podman、**不会**删除任何沙盒持久数据、**不会**停止 Core `SandboxScheduler`、**不会**中断其他沙盒任务，也**不会**修改既有 Storage 目录授权。
- **实际验收范围与后续限制**：
  - S3.1 已完成类型检查、生产构建、全量自动化回归、真实本机 HTTP + 流式 Mock Provider 闭环测试、正式发行包打包冒烟与真实 Chromium 深浅双主题浏览器验收（星核管理页与 `#/model/sandbox`、`#/model/sandbox/scheduler` Core 基础设施管理页职责严格分离）。
  - S3.1 阶段的只读限制已在 S3.2 演进为完整的受控自主执行能力（见第 11A 节）。

---

## 11A. Sandbox S3.2 自主执行能力规范

S3.2 在保持 Core 独占唯一 `SandboxRuntime`、`SandboxScheduler`、SQLite 调度库、Worker IPC 与独立资源回收通道的前提下，将 `sandbox` 星核升级至 `v1.1.0`，让 Web 主 Agent 获得自主创建、列举、检查、复用、执行与销毁隔离 Linux 沙盒的能力。

### 11A.1 四维沙盒归属与身份隔离模型（`sandbox_agent_ownership`）

为防止将底层物理 `starcoreId` 或可猜测 `sandboxId` 直接等同于 Agent 所有权，S3.2 在 `SandboxSchedulerStore` 中新增持久化归属表 `sandbox_agent_ownership`，明确区分四个正交身份维度：

1. **Agent 逻辑使用主体（`owner_agent_id`）**：当前单主 Agent 架构下固定规范化为 `"stardust-main"`（由 Core `ToolInvocationContext` 注入，模型无法指定）。
2. **能力提供星核（`provider_starcore_id`）**：固定为 `"sandbox"`。
3. **Storage 授权主体（`storage_starcore_id`）**：S3.2 不开放 Agent 自行挂载用户 Storage，固定为 `NULL`（既有 S1/S2 Storage 授权与撤销抢占机制保持不变）。
4. **创建请求来源（`created_by_channel` / `created_by_conversation_id` / `created_by_request_id`）**：仅作来源溯源记录；会话来源不构成排他所有权，同一 Web 主 Agent 可跨多轮请求、跨不同 Web 会话复用同一已归属沙盒。

**强制归属边界**：
- `sandboxId` 由 Core 随机生成（`sbx-<20hex>`），模型参数严禁传入或伪造 `agentId`、`ownerId`、`starcoreId`、`generationId`、`installationId`、宿主机路径、挂载、网络模式或管理员验证标志。
- S2 遗留无主实例、管理员 A–H 自检实例、其他星核实例及伪造引用在 `sandbox_list` 中不可见，调用 `inspect` / `execute` / `destroy` 一律返回 `403 SANDBOX_OWNERSHIP_MISMATCH`。
- QQ 与 Lifecycle 调用源在能力快照（`channels: ["web"]`）与 Core Service（`SANDBOX_CALLER_UNAUTHORIZED`）双层闭锁，暂不开放 Sandbox Tool。

### 11A.2 六项正式 Sandbox Tool（`approvalPolicy: "automatic"`，`channels: ["web"]`）

所有 Tool 均要求普通 JSON 对象且 `additionalProperties: false`，全部经 `Agent → ToolRuns → CapabilityCatalog → CoreServiceBroker → SandboxScheduler → SandboxRuntime → Runtime Worker` 执行：

| Tool 名称 | 服务权限 | 核心输入与上限 | 行为与安全边界 |
| :--- | :--- | :--- | :--- |
| `sandbox_status` | `status_read` | `{}`（零业务参数） | 零副作用只读查询；明确区分基础设施健康（`state` / `reasonCode`）、星核暴露（`agentExposureEnabled`）、执行接口开放（`executionInterfaceOpen`）、当前请求执行权限（`requestExecutionAuthorized`）、综合可执行性（`commandExecAvailable` / `commandExecReasonCode`）与槽位容量（`capacity`）。 |
| `sandbox_list` | `command_exec` | 可选 `limit`（1..50，默认 20）、`offset`（0..1000，默认 0） | 仅列出当前主 Agent 归属且未销毁的沙盒摘要（含 `sandboxId`、`displayName`、`purpose`、调度/物理状态、`reusable`、租约数、创建与最近使用时间）；不唤醒沙盒。 |
| `sandbox_create` | `command_exec` | 可选 `displayName`（1..80）、`purpose`（1..200） | 经 `scheduler.createSandbox`（`autoStart: false`、`networkMode: "none"`、`allowDegradedForAdminVerify: false`）受控创建；遵守槽位队列、活跃归属实例数上限（默认 8）、创建频率窗口（默认 6 次/60s）、队列上限（默认 16）与最小可用磁盘阈值（默认 256 MiB），超限拒绝且绝不自动删除已有沙盒。 |
| `sandbox_inspect` | `command_exec` | `sandboxId` | 核验归属后只读检查实例状态、资源配额上限与缓存/实时用量摘要，明确标记 `observationSource: "live" \| "cached" \| "unknown"`；绝不唤醒冻结或休眠容器。 |
| `sandbox_execute` | `command_exec` | `sandboxId`；互斥 `command` 或 `argv`（1..64 项，≤32 KiB）；可选沙盒内绝对 `cwd`（禁止 `..`）、`stdin`（≤64 KiB）、`timeoutMs`（1000..300000，默认 30000）、`maxOutputBytes`（1024..32768，默认 16384） | 经 `scheduler.execute()` 自动完成 FIFO 排队、运行槽位获取、冻结恢复/休眠重启、租约签发与释放；严禁 `createIfMissing` 隐式重建。程序非零退出码作为正常业务结果（`status: "completed"`，`code: "EXEC_NON_ZERO_EXIT"`）返回供模型自行分析修复；输出作为不可信数据受字节截断保护。 |
| `sandbox_destroy` | `command_exec` | `sandboxId`（严禁 `force`） | 经 `scheduler.destroySandbox({ force: false, rejectIfPendingRequests: true })` 销毁专属容器、可写层与专属卷；活跃租约（`SANDBOX_LEASE_ACTIVE`）、排队/准备中请求（`SANDBOX_REQUEST_PENDING`）或独立回收通道占用（`SANDBOX_RECLAIM_BUSY`）时拒绝销毁；销毁后永久标记 `SANDBOX_DESTROYED`，绝不静默重建同名新沙盒，亦不触碰用户 Storage 或公共基础镜像。 |

### 11A.3 安全准入、取消传播、`unknown_outcome` 与本阶段明确排除项

- **`degraded` 运行时严格闭锁与 Core/Worker 准入一致性（S3.2.1）**：
  - 实机自检报告单一可信源固定位于 Core 私有目录 `/opt/stardust/shared/data/sandbox-verification-report.json`（`0600`），Worker 服务账户不访问 Core 数据目录，也不信任 `worker-state` 本地文件。
  - Core 通过受认证 Unix Socket IPC 向 Worker 传递 `AttestedVerificationReportEnvelope`（协议层严禁 `verified` / `forceAvailable` 等裸声明覆盖字段）；Worker 独立校验 A–H 8 项场景完整性、`environmentIdentity`（`installationId`、`baseImageId`、`podmanVersion`、`runtimeUid`、`storageDriver`、`cgroupVersion`、`graphRootDev`）、实时 cgroup v2 / Freezer 与独立磁盘保护（`effectiveProtectionLevel !== "none"`）。Core 绝不单方面将处于 `degraded` 的 Worker 提升为 `available`；报告缺失、损坏、权限不安全或环境漂移时，Core 与 Worker 同步闭锁拒绝（`RUNTIME_CAPABILITY_DEGRADED` / `SANDBOX_CAPABILITY_DEGRADED`），且普通 Agent 路径永不设置 `allowDegradedForAdminVerify: true`。
- **全链路取消与撤销收敛**：用户停止生成、请求取消、单 Tool 停用、主 Agent 渠道 Tool 权限关闭（`toolRuns.revokeTool`）、`sandbox` 星核停用/卸载或服务关闭时，复合 `AbortSignal` 直达 `SandboxScheduler`（排队请求立即取消零容器副作用；在途命令中止并触发进程/容器停机收敛，释放执行租约）。停用 `sandbox` 星核不自动销毁已有沙盒，也不停止 Core `SandboxScheduler`。
- **`unknown_outcome` 禁止自动重放**：命令尚未下发（`execDispatched = false`）时中断按取消或未执行失败处理；命令已下发至 Worker/容器（`execDispatched = true`）后遇 Worker 失联或 Core 重启，统一返回/对账为 `unknown_outcome`（`UNKNOWN_OUTCOME`），绝不自动重放。
- **WebUI 与 `sandbox:usage` Skill 同步**：`sandbox:usage` 升级至 `v1.1.0`，声明 `requiredAnyCapabilities` 绑定六项 Sandbox Tool；Web 对话实时展示自动工具进度与结果（`等待调度`、`准备沙盒`、`执行中`、`已完成`、`失败`、`已取消`、`结果未知`），不弹出人工审批卡片；`#/model/sandbox` 运行时管理页如实区分运行时可用性、实机自检状态、`sandbox` 星核工具注册启用状态与 Web 主 Agent 调用授权状态；`#/model/sandbox/scheduler` 实时同步实例、槽位、请求与租约。
- **尚未开放的能力（后续独立阶段）**：沙盒文件附件发送、产物导出至用户 Storage、完整文件识别与多模态理解（留待 S3.3）；基于空闲 3h / 1d / 3d / 5d / 7d 的 LLM 保留评估与用户确认自动销毁生命周期（留待 S3.4，本阶段不采用休眠超时自动销毁替代）。

---

## 12. 当前信任边界与已知限制

1. **进程内可信代码边界**：当前星核代码仍是随 Stardust 发行包一同构建并运行在同一 Node.js 进程内的受信任代码。Core Service Broker 与冻结上下文构成严格的**工程权限边界与防误用隔离**，但**不构成针对恶意第三方 JavaScript 的 V8 / OS 安全沙箱**。不得接入未经审计的不可信外部 JS 插件。
2. **协作式取消（Cooperative Cancellation）**：异步 `Skill` / `Prompt` 加载器与 `Tool.execute()` 实现必须遵守传入的 `AbortSignal`；Node.js 主线程无法强行抢占死循环同步 JS 代码。
3. **可信局域网控制端模型**：管理 API 与 Tool 审批继续沿用进程级控制令牌（`X-Stardust-Control-Token`）、可信来源与 `Origin` 同源校验，不能直接暴露至公网不可信网络。

---

## 13. 最小非渠道星核开发示例

以下示例展示如何编写一枚**完全不含 Channel**、同时提供结构化多字段 `Tool` 与配套 `Skill` 的最小星核：

```ts
import { createHash } from "node:crypto";
import { skillContractHash } from "../skill-flow.js";
import type { StarcoreDefinition } from "../starcore.js";

const GUIDE_BODY = "执行归档标记前，先核对条目摘要与保留等级。";
const GUIDE_HASH = createHash("sha256").update(GUIDE_BODY, "utf8").digest("hex");

const guideDeclaration = {
  id: "archive-helper:tagging-guide",
  owner: "archive-helper",
  name: "归档标记指南",
  description: "说明如何规范填写归档主题与保留等级。",
  version: "1.0.0",
  contentHash: GUIDE_HASH,
  channels: ["web"],
  keywords: ["归档", "archive"],
  defaultEnabled: true,
  requiredCapabilities: ["tool:archive-helper:tag_archive_note"],
};

export const archiveHelperStarcore: StarcoreDefinition = {
  manifest: {
    id: "archive-helper",
    name: "归档辅助星核",
    version: "1.0.0",
    contractVersion: 1,
    description: "无渠道能力型星核示例：提供归档标记 Tool 与配套操作指南 Skill。",
    fields: [],
    capabilities: {
      tools: [
        {
          id: "tag_archive_note",
          name: "tag_archive_note",
          title: "记录归档标签",
          description: "为当前讨论生成一条结构化归档标签记录。",
          defaultEnabled: true,
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["subject", "tier"],
            properties: {
              subject: { type: "string" },
              tier: { type: "string", enum: ["short", "long"] },
            },
          },
        },
      ],
      skills: [guideDeclaration],
    },
  },
  bindings: {
    skills: [
      {
        id: guideDeclaration.id,
        owner: "archive-helper",
        contentHash: GUIDE_HASH,
        contractHash: skillContractHash(guideDeclaration),
        load: async () => GUIDE_BODY,
      },
    ],
    tools: [
      {
        id: "tag_archive_note",
        name: "tag_archive_note",
        validate(raw) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
          const { subject, tier } = raw as Record<string, unknown>;
          if (typeof subject !== "string" || !subject.trim() || subject.length > 120) return null;
          if (tier !== "short" && tier !== "long") return null;
          return { subject: subject.trim(), tier };
        },
        prepare(input) {
          return {
            approval: {
              operation: "创建归档标签",
              targetDescription: "归档辅助星核",
              fields: [
                { key: "subject", label: "归档主题", value: String(input.subject) },
                { key: "tier", label: "保留等级", value: String(input.tier) },
              ],
              risk: "写入一条归档标签元数据。",
            },
          };
        },
        async execute(input, context) {
          return {
            status: "completed",
            message: `已由 ${context.starcoreId} 记录归档标签：${input.subject}`,
          };
        },
      },
    ],
  },
};
```

---

## 14. 新增星核时的修改边界指南

### 14.1 应当新增或修改的位置

1. **新增星核实现模块**：在 `apps/server/src/extensions/<starcore-id>.ts` 中定义 `StarcoreDefinition`（`manifest` + `bindings`，以及可选只读 `flow`）。
2. **注册至发行包清单**：在 `apps/server/src/extensions/index.ts` 的 `bundledExtensions` 数组中加入该 `StarcoreDefinition`（仅供自动化测试使用的夹具严禁加入 `bundledExtensions`）。
3. **（仅当星核需要全新的 Core 基础设施能力时）**：在 `apps/server/src/starcore.ts` 与 `apps/server/src/starcore-services.ts` 中扩展受控 Service 权限枚举与受限 Facet（例如 S3.1 为 `StarcoreSandboxService` 接入 `SandboxScheduler`）。

### 14.2 不应因新增普通星核而修改的 Core 模块

新增遵循既有能力契约（`Channel` / `Tool` / `Skill` / `Prompt` / `Lifecycle`）与既有服务切面（`storage` / `lifecycle` / `channel`）的星核时，**严禁在以下 Core 模块中添加星核 ID 硬编码分支**：

- `apps/server/src/extension-manager.ts`（统一生命周期、能力目录、租约与状态持久化）
- `apps/server/src/agent-orchestrator.ts` 与 `apps/server/src/agent-core.ts`（统一主 Agent 循环与提示词层级组装）
- `apps/server/src/tool-runs.ts`（通用参数校验、审批安全投影与执行编排）
- `apps/server/src/skill-flow.ts` 与 `apps/server/src/prompt-capability.ts`（通用 Skill 图与 Prompt 组合器）
- `apps/server/src/lifecycle-coordinator.ts` 与 `apps/server/src/lifecycle-store.ts`（通用持久化定时唤起）
- `apps/server/src/conversation.ts` 与 `apps/server/src/storage-service.ts`（通用认知与持久文件存储）
- `apps/web/src/main.ts`（星核中心根据 `capabilityKinds`、`channel`、`tools`、`skills`、`prompts`、`lifecycles` 与 `managementPages` 动态渲染）
