# Stardust Lifecycle V1 — 星核生命周期与主 Agent 定时唤起

## 1. 产品定位

Lifecycle 是 Stardust Core 内的**独立基础模块**，为已安装、已启用的受信任星核（Starcore）提供统一的**持久化计时、主 Agent 定时唤起、能力授权检查、模型调用诊断与结果交付机制**。

职责边界严格分离：

- **星核（Starcore）**：声明生命周期用途（`LifecycleDefinition`）、专用指令与所需能力，决定何时创建/更新/取消计时任务，处理执行结果，并根据结果自主安排下一次生命周期调用。
- **Core（Lifecycle 模块）**：验证星核运行实例身份与所有权，校验并持久化计时状态（SQLite），按单唤醒计时器调度到期任务，复用统一主 Agent（`AgentCore` + `AgentOrchestrator` + `ModelService`）执行唤起，复核 Skill 与 Tool 授权交集，记录单次执行与模型尝试诊断，并将结果可靠交付给所属星核。
- **Context 与 Memory**：仅在生命周期唤起时提供**无副作用的只读认知**（当前活跃短期上下文、非暂停长期经历、关联人物及混合检索记忆），不负责生命周期计时或触发；同时，生命周期执行绝不向聊天会话写入虚假消息，不增加短期上下文计数，不推进 Memory 反思游标，也不触发 Context 综合/整理或 Memory 反思。

---

## 2. V1 功能边界

### V1 已实现能力

- 三种调度方式：延迟执行（`delay`）、指定绝对时间执行（`at`，强制时区偏移）、固定间隔循环执行（`interval`）。
- 单次任务与循环任务管理：星核运行时通过受控 `LifecycleHost` 创建（`ensureTask` 幂等注册）、查询（`getTask` / `listTasks`）、更新（`updateTask`）与取消（`cancelTask`）自身任务。
- 管理端控制：在现有 WebUI「模型 → 生命周期」（`#/model/lifecycle`）下查看运行指标、筛选任务、查看单列详情与主从执行诊断，以及执行暂停、恢复、立即执行、取消与已结束记录清理。
- 服务重启恢复与优雅关闭：SQLite 作为唯一真实调度依据，支持跨休眠、重启、系统时钟跳变与超长计时（突破 Node.js `24.85` 天定时器上限）。
- 主 Agent 唤起与只读认知组装：复用当前主 Agent 人格与主模型配置，支持生命周期专用 Prompt、`"lifecycle"` 通道 Skill 加载及受 6 层权限交集约束的无审批安全 Tool。
- 持久化结果交付：支持 `onLifecycleResult` 推送回调与 `listPendingResults` / `acknowledgeResult` 幂等拉取确认。

### V1 明确未实现（属于后续演进阶段）

> **重要说明**：Lifecycle V1 仅提供通用的持久计时与主 Agent 唤起基础设施。以下能力在 V1 中**尚未实现**：
> - 沙盒（Sandbox）创建、评估后自动销毁或 Storage / Multimodal 管理。
> - 暴露给模型自行调用的通用生命周期创建 Tool（如用户提醒 Tool）。
> - Cron 表达式、复杂日历规则、Core 事件订阅、任意条件表达式、任务依赖图（DAG）或工作流编排器。
> - 自动向 QQ 群聊或私聊主动发送消息，或绕过人工审批自动执行外发写操作 Tool。
> - 独立生命周期模型配置、子 Agent 或多 Agent 协同调度。

---

## 3. 星核声明接口

星核在 `StarcoreManifest.capabilities.lifecycles` 中声明可被调度的生命周期定义（声明本身不会自动创建定时任务，同一定义可实例化任意多个按业务键区分的任务；详见 [星核统一架构规范 S3.0](starcore-architecture-s3.md)）：

```ts
export interface LifecycleDefinition {
  /** 星核命名空间内稳定的定义标识（如 "recent-review" 或 "<starcoreId>:recent-review"） */
  id: string;
  /** 用户可读名称 */
  name: string;
  /** 用途说明（亦用于只读 Memory 相关性检索摘要） */
  description: string;
  /** 可信生命周期专用指令（追加在主 Agent 固定约束与基础人格之后，绝不从任务 Payload 动态读取） */
  prompt: string;
  /** 允许本次生命周期加载的 Skill ID 列表（须声明 channels 包含 "lifecycle" 且归属当前星核） */
  skills?: string[];
  /** 允许本次生命周期调用的 Tool 名称列表（须通过 6 层权限交集校验） */
  tools?: string[];
}
```

不同星核可以使用相同的局部定义 ID（例如两个星核各自声明 `id: "status-check"`），Core 在内部按 `(starcore_id, definition_id)` 严格隔离，不会产生全局命名冲突；任何星核或任务请求均无法伪造其他星核归属。

---

## 4. 星核 Host 接口与任务实例

`ExtensionManager` 在启动显式声明了 `services: [{ service: "lifecycle", permissions: ["task_management"] }]` 的受信任星核运行世代时，通过 Core Service Broker 向 `StarcoreRuntimeContext.services.lifecycle` 注入绑定了真实 `starcoreId`、活跃世代信号与非敏感账号实例指纹（`instanceFingerprint`）的 `LifecycleHost`（结果推送回调位于 `StarcoreBindings.lifecycle.onResult`；处于 `pending_migration` 的星核任务自动安全阻塞为 `STARCORE_PENDING_MIGRATION`）：

```ts
export interface LifecycleHost {
  ensureTask(request: LifecycleTaskRequest, signal?: AbortSignal): Promise<LifecycleTaskHandle>;
  getTask(taskId: string): Promise<LifecycleTaskView>;
  listTasks(options?: { status?: LifecycleTaskStatus[]; limit?: number }): Promise<LifecycleTaskView[]>;
  updateTask(taskId: string, request: LifecycleTaskUpdate): Promise<LifecycleTaskHandle>;
  cancelTask(taskId: string): Promise<void>;
  listPendingResults(options?: { limit?: number }): Promise<LifecycleExecutionResult[]>;
  acknowledgeResult(runId: string): Promise<void>;
}
```

### 任务实例核心约束

- **幂等业务键（`key`）**：在 `(starcoreId, definitionId, key)` 命名空间内唯一。重复调用 `ensureTask` 不会创建重复任务，也不会隐式重置已有任务的下次执行时间，而是返回 `{ id, created: false, ... }`；需要修改时间或参数时必须显式调用 `updateTask`。
- **任务数据（`data`）安全边界**：仅接受纯 JSON 对象结构（最大 `16 KB`、最大嵌套深度 `8`）。拒绝持久化函数、闭包、`AbortSignal`、`Date`/`RegExp` 等运行时对象，并拦截 `apiKey`、`appSecret`、`accessToken`、`approvalToken`、`Bearer ...` 及星核敏感配置值。
- **实例指纹与禁用/卸载隔离**：
  - 星核停用时：停止新调度、中止在途请求，任务转为 `blocked`（`STARCORE_DISABLED`），保留全部历史；重新启用且实例兼容时自动恢复调度。
  - 星核卸载时：不自动删除任务或执行记录，状态标记为 `blocked`（`STARCORE_UNINSTALLED`），交由用户在管理端查看或清理。
  - 账号变更保护：若星核重新配置了不同的非敏感账号标识（如更换 QQ `appId`），旧任务的 `instance_fingerprint` 与新实例不匹配，保持 `blocked`（`INSTANCE_MISMATCH`），绝不把旧账号任务静默交给新账号实例执行。

---

## 5. 调度语义与时间安全

### 5.1 三种调度形式

1. **延迟执行（`delay`）**：`{ type: "delay", delayMs: number }`（范围 `100 ms` 至 `10 年`）。注册时立即根据当前时间计算绝对 `next_run_at_ms` 并写入 SQLite；服务重启时保留原绝对时间，**绝不**重新顺延 `delayMs`。
2. **指定时间（`at`）**：`{ type: "at", executeAt: string }`。强制要求带明确时区或 `Z` 偏移的严格 ISO-8601 时间戳（如 `"2026-12-05T19:00:00+08:00"`），并执行公历有效性校验（拒绝无时区字符串或 `2026-02-30` 等非法日期）。
3. **固定间隔（`interval`）**：`{ type: "interval", intervalMs: number, startAt?: string }`（最小间隔 `1,000 ms`）。持久化记录 `first_scheduled_at`、`current_scheduled_at`、`last_started_at`、`last_finished_at` 与 `next_run_at`。

### 5.2 错过周期与手动执行策略

- **跳过积压周期（最多补跑一次）**：若固定间隔任务每 5 小时执行一次，而服务停机 20 小时后恢复，调度器**最多执行一次**恢复调用（`trigger = "recovery"`），随后按 `first + (floor((now - first) / interval) + 1) * interval` 直接推进至下一个未来计划时间点，不会连跑 4 次。
- **手动立即执行（`run-now`）**：
  - 生成独立的 `trigger = "manual"` 执行记录。
  - **循环任务**：执行成功后保持原有周期网格不变（若原 `next_run_at` 仍在未来则维持原值）。
  - **单次任务**：视为提前完成该单次任务，成功后转为 `completed`，不再按原定计划重复触发。

### 5.3 定时器与并发资源限制

- **单唤醒计时器与超长等待**：Core 仅在存在 `scheduled` 任务时维护单个可重排 `.unref()` 唤醒计时器，单次睡眠上限受 `Math.min(2_147_483_647, 60_000, dueMs - nowMs)` 保护；无待执行任务时零后台定时器开销。SQLite 是唯一真实调度依据，天然免疫 Node.js 32 位定时器溢出、系统休眠唤醒与系统时钟前后调整。
- **默认并发与限流**：
  - 全局默认同时执行 `1` 个 Lifecycle 任务（不阻塞正常 Web 或 QQ 聊天请求）；同一任务禁止重叠执行。
  - 每个星核最多保留 `200` 个非取消活跃任务，每分钟最多执行 `60` 次注册/更新变更。
  - 模型瞬态故障（超时、限流、网络中断、5xx）采用指数有界退避（`30s`、`60s`、`120s`，最多连续自动重试 `3` 次后进入 `failed` 状态，杜绝死循环重试）。

---

## 6. 重启恢复与优雅关闭

- **尚未到期**：按原定 `next_run_at_ms` 等待。
- **已到期未执行**：启动恢复时以 `trigger = "recovery"` 执行一次补偿。
- **上次退出时正在执行（`running`）**：
  - 若尚未触发外部副作用（`external_side_effect = 0`）：原执行记录标记为 `interrupted`，任务回到 `scheduled` 参与正常恢复。
  - 若已进入外部副作用阶段（`external_side_effect = 1`）：原执行记录标记为 `unknown_outcome`，任务置为 `failed`，**绝不将未知结果标为成功，也绝不自动重试可能重复产生副作用的操作**。
- **任务取消/更新后的迟到响应保护**：采用「事务领取并提交 `running` → 事务外异步唤起主 Agent → 重新开启事务校验 `status`、`version` 与实例指纹 → 提交结果」两阶段状态机。执行期间若任务被取消、暂停、更新版本或星核被停用，迟到的模型输出会被安全丢弃，绝不复活原任务。
- **正常关闭**：在 `app.ts` 的 `server.on("close")` 中，先同步调用 `lifecycleCoordinator.stopSync()` 清空计时器、中止在途请求并在 SQLite 关闭前将未完成执行落盘为 `interrupted`，随后再关闭 SQLite 连接，确保关闭后零数据库访问。

---

## 7. Prompt、Skill、Tool 权限与只读认知

### 7.1 消息层级与只读认知（`ContextService.prepareForLifecycle`）

1. **System 层**：`AgentCore.instructions("lifecycle")`（包含主 Agent 基础身份、不可信输入约束、隐私边界，不含 Web 渠道补充说明）+ `LifecycleDefinition.prompt` + 已验证关联人物背景说明（可选）。
2. **只读 Context 与 Memory**：读取当前有效短期上下文与未暂停的长期经历（`<context>`），并以任务名称、定义说明、安全参数摘要及已验证非合并 `personId` 检索 `<memory>`（遵守现有加载预算与总组装预算）。
3. **Skill 层**：仅当 Skill 同时满足「已安装、已启用、星核在线、`channels` 显式包含 `"lifecycle"`、归属当前星核、且在 `LifecycleDefinition.skills` 中显式声明」时，通过 `runSkillFlow` 校验 SHA-256 哈希并在预算内注入。绝不伪造 `"web"` 或 `"qq"` 来源绕过渠道限制。
4. **内部生命周期事件载体（`<lifecycle>`）**：作为最后一条 `user` 消息传入模型协议，其中 `<task-data>` 经过严格 XML 转义并声明为不可信业务参数，不写入 `messages` 表。

### 7.2 Tool 6 层权限交集与当前不支持的 Tool 类型

Lifecycle 可用 Tool 为以下集合的严格交集：

1. Core 全局允许（`agent.toolAllowed(name)`）。
2. 扩展已安装且 Tool 已启用。
3. 归属当前星核（或独立 Tool 扩展）且运行实例在线。
4. `LifecycleDefinition.tools` 显式声明。
5. 任务关联会话/范围策略允许（如 `search_history` 须绑定真实授权会话或 Web 星核）。
6. **具备无人工审批安全执行契约（实现 `ToolDefinition.prepareLifecycle`）**。

> **目前不支持的 Tool 类型（V1 明确限制）**：
> 所有依赖实时人工交互审批或临时被动回复目标的外部写操作 Tool（例如 QQ 星核的 `send_message`），在 V1 后台无人值守生命周期中**一律不支持且禁止自动批准**。能力检查会明确显示「需要人工交互审批，V1 后台生命周期不支持自动批准」（错误码 `APPROVAL_REQUIRED_UNSUPPORTED`）。

---

## 8. TypeScript 实际调用示例

### 示例 1：星核创建 5 小时后的单次延迟任务

```ts
import type { ExtensionPackage } from "../channel.js";

export const resourceWatcherStarcore: ExtensionPackage = {
  manifest: {
    id: "resource-watcher",
    name: "资源观察星核",
    version: "1.0.0",
    description: "演示星核注册生命周期任务。",
    type: "channel",
    fields: [],
    lifecycles: [
      {
        id: "recent-value-check",
        name: "资源近期价值评估",
        description: "创建 5 小时后评估资源的近期使用情况。",
        prompt: "请结合当前上下文与记忆，评估 task-data 中指定资源的近期活跃价值，返回 JSON 结论。",
      },
    ],
  },
  create(_config, host) {
    return {
      start() {
        host.status("connected");
        void host.lifecycle?.ensureTask({
          definitionId: "recent-value-check",
          key: "resource:alpha:5h-review",
          name: "资源 alpha 5 小时评估",
          schedule: { type: "delay", delayMs: 5 * 60 * 60 * 1_000 },
          data: { resourceId: "alpha", stage: "initial" },
        });
      },
      stop() {
        host.status("disconnected");
      },
    };
  },
};
```

### 示例 2：星核创建每隔 3 天的固定间隔循环任务

```ts
await host.lifecycle?.ensureTask({
  definitionId: "periodic-audit",
  key: "digest:3d-loop",
  name: "每 3 天定期巡检",
  schedule: {
    type: "interval",
    intervalMs: 3 * 24 * 60 * 60 * 1_000,
    startAt: "2026-12-08T14:30:00+08:00",
  },
  data: { scope: "routine-check" },
});
```

### 示例 3：处理执行结果并动态安排后续任务

```ts
create(_config, host) {
  return {
    start() {
      host.status("connected");
    },
    stop() {
      host.status("disconnected");
    },
    async onLifecycleResult(result) {
      if (result.definitionId !== "recent-value-check" || result.status !== "succeeded") return;
      let parsed: { decision?: string } = {};
      try {
        parsed = JSON.parse(result.outputText ?? "{}");
      } catch {
        return;
      }
      if (parsed.decision === "retain") {
        // 根据第一次结果安排 3 天后的长期复评（稳定 key 保证幂等，不重复创建）
        await host.lifecycle?.ensureTask({
          definitionId: "long-term-review",
          key: `${result.key}:followup-3d`,
          name: "资源 3 天后长期复评",
          schedule: { type: "delay", delayMs: 3 * 24 * 60 * 60 * 1_000 },
          data: { previousRunId: result.runId },
        });
      }
    },
  };
}
```

### 示例 4：更新任务计划时间或取消后续任务

```ts
// 显式更新已有任务的执行时间与结构化参数（递增任务版本号）
await host.lifecycle?.updateTask(taskId, {
  schedule: { type: "at", executeAt: "2026-12-06T20:00:00+08:00" },
  data: { resourceId: "alpha", reason: "rescheduled-by-activity" },
});

// 当星核确认不再需要后续评估时取消任务（保留审计历史）
await host.lifecycle?.cancelTask(taskId);
```

### 示例 5：Server 或星核重启后恢复任务与拉取未消费结果

```ts
// Server 启动时 Core 自动恢复已持久化的 scheduled 任务；
// 星核连接就绪后也可主动拉取离线期间产生但尚未确认的结果，并按稳定 runId 幂等确认：
const activeTasks = await host.lifecycle?.listTasks({ status: ["scheduled", "paused"] });
const pendingResults = await host.lifecycle?.listPendingResults();
for (const item of pendingResults ?? []) {
  // 按 item.runId 执行幂等业务处理...
  await host.lifecycle?.acknowledgeResult(item.runId);
}
```

---

## 9. 数据库持久化（Schema 20–22）

应用启动时将旧库迁移至 Schema 23。Schema 20 新增以下三张生命周期表，Schema 21 增加 Memory 拆分谱系，Schema 22 增加 Memory 分类与主体的版本快照，Schema 23 增加独立整理任务。迁移保留既有会话、消息、Context、Memory、人物及其历史版本：

- `lifecycle_tasks`：保存稳定任务 ID、所属星核与实例指纹、定义 ID、唯一业务键 `(starcore_id, definition_id, task_key)`、触发规则、任务状态、计划/下次执行时间、连续失败计数、退避重试时间与乐观锁版本号 `version`。
- `lifecycle_runs`：保存每次触发（`scheduled` / `manual` / `recovery`）形成的独立执行记录、耗时、已加载 Skill、已执行 Tool 摘要、外部副作用标记、输出正文与星核结果消费状态（`not_ready` / `pending` / `acknowledged` / `delivery_failed`）。
- `lifecycle_attempts`：保存单次执行内每次主模型调用尝试的模型 ID、流式标记、脱敏后的实际系统提示词、实际输入、原始输出、结束原因及上游结构化错误诊断（含对 HTTP 200 错误包体的准确识别）。

---

## 10. 已知限制与后续演进方向

1. **单实例串行默认并发**：V1 默认全局并发数为 `1`，适合个人自部署场景；后续若引入长耗时后台任务可按需扩展受控并发槽位。
2. **人工审批 Tool 后台交互缺失**：当前需要审批的外部写操作 Tool（如主动发送 QQ 消息）在无人值守模式下被严格拦截；未来可结合持久化审批收件箱或星核受控通知机制演进。
3. **高级触发器留待后续阶段**：Cron 日历调度、Core 内部事件触发、沙盒资源生命周期策略与受权限约束的提醒 Tool 将在后续版本按需构建于本模块之上。
