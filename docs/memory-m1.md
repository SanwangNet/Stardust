# Memory 定期反思与人物印象系统（M1 基础）

Stardust 的长期认知分为三层职责互补的结构：

- **短期上下文（Short-term Context）**：最近发生了什么（见 [starcore-context.md](./starcore-context.md)）。
- **长期上下文（Long-term Context）**：我经历过什么（按上下文域维护的经历集合）。
- **记忆（Memory）**：我从经历中认识到了什么（跨经历持续演化的认知、承诺、决定与人物印象）。

Memory 不是聊天历史的另一层递归压缩，也不要求主 Agent 在每轮对话中主动调用写入 Tool，而是由 Core 后台定期反思（默认每 72 小时一次）统一沉淀并在请求时注入主 Agent。

## 一、存储结构（Schema 18 引入）

Schema 18 引入独立于上下文库的 Memory 表集合。Schema 19 保留这些表，并新增可从正文重建的向量索引。索引与当前使用方法见 [Memory M2](./memory-m2.md)。

- `memory_state`：全局单例游标与服务状态，维护 `last_processed_sequence`（已处理原始历史最大序号）、`revision`（记忆变更修订号）、`last_reflected_at`、`next_reflection_at` 及 Provider 服务退避状态（`service_state` / `service_category` / `service_failures` / `service_retry_at`）。
- `memory_entries`：记忆主表，包含稳定 `id`、单调递增 `version`、自然语言 `content`（内部人物引用规范化为 `[[person:<personId>]]`）、`status`（`active | forgotten | merged | invalid`）、`origin`（`reflection | user_corrected`）、`user_corrected_sequence`、`forgotten_by`（`model | user`）、`merged_into_id`、`source_count`、`created_at` 与 `updated_at`。
- `memory_versions`：记忆版本修订与操作历史（记录 `reflection | user | system` 操作者、对应 `cycle_id` 与版本快照；历史版本仅用于管理端查阅，不向主 Agent 重复注入）。
- `memory_sources`：`(entry_id, version, message_id)` 可追溯原始消息证据链，外键关联 `messages(id)`。
- `memory_entry_people`：`(entry_id, version, person_id)` 关联可信 `people(id)`（支持 0、1 或多个人物，绝不以昵称作为主键）。
- `memory_person_impressions` 与 `memory_impression_entries`：每个 `Person` 最多一份当前自然语言人物印象（`status` 为 `active | stale | empty`，`needs_refresh` 标记待重算状态）及其支撑记忆绑定表。
- `memory_overview`：持久化的自然语言记忆概览（`active | stale | empty` 及 `based_on_revision`），打开管理页时直接读取，不触发模型调用。
- `memory_cycles` 与 `memory_attempts`：周期反思任务（`scheduled | manual | catchup`，阶段 `synthesize -> impressions -> overview`）及每次模型调用的完整脱敏诊断记录。

早期实验性的 `global_context_*` 表（Schema 2–11）保持只读留存，不参与新 Memory 反思或主 Agent `<memory>` 注入，确保历史数据零丢失。

## 二、定期反思、游标与有界分批

1. **调度策略**：默认每三天（`72` 小时）执行一次；支持每天（`24` 小时）、每三天（`72` 小时）、自定义间隔（`1–720` 小时）、关闭自动整理（`autoReflect = false`）以及手动立即整理（`POST /api/v1/memory/reflect`）。配置持久化于 `agent_settings` 的 `memory.v1` 键，复用 `ModelService`。
2. **重启恢复与离线防积压**：
   - 启动时自动将上次进程中断遗留的 `processing` 调用标记为 `cancelled (INTERRUPTED)`，将未完成周期恢复为 `pending` 并从已提交的 `current_cursor` 续跑，不重复消费已提交批次。
   - 若离线期间错过一个或多个定期窗口，恢复后仅触发**一次** `catchup` 周期，完成后从当前时间重新计算下次计划时间；若游标后无新历史且无待刷新印象或概览，直接标记 `skipped` 而不调用模型。
3. **独立历史游标与有界分批**：
   - 周期启动时锁定当时最大可信消息序号 `target_sequence`，按 `(current_cursor, target_sequence]` 顺序读取原始消息——**包含已退出短期活跃窗口（`active = 0`）的历史消息**，避免三天周期丢失已被窗口滚动淘汰的事实。
   - 单批受消息条数上限（`60` 条）与 `inputBudgetBytes`（默认 `32000 B`）双重约束；每批校验并事务提交成功后才推进 `last_processed_sequence` 与 `current_cursor`，任何模型异常或协议校验失败均绝不提前推进游标。
   - M2 按字节优先放入完整的新增历史，随后从有效记忆中选择话题、人物和来源相关的候选，再用剩余预算放入相关短期与长期经历。后台读取有效经历沿用其来源校验。单条必需历史本身装不下时，周期报告失败并保留游标，调高预算后可重试原目标。

## 三、反思输出协议与证据重验

阶段一（记忆综合）严格要求无 Markdown 代码块包裹的纯 JSON `{"operations": [...]}`，支持五种原子操作：

- `create`：`{ "type": "create", "sources": [...], "people"?: [...], "content": "..." }`
- `update`：`{ "type": "update", "target": "<id>", "version": <n>, "sources": [...], "people"?: [...], "content": "..." }`（同一事实变化时优先更新已有记忆，区分过去与当前状态）
- `merge`：`{ "type": "merge", "targets": [{ "id": "...", "version": <n> }, ...], "sources": [...], "people"?: [...], "content": "..." }`
- `forget`：`{ "type": "forget", "target": "<id>", "version": <n> }`
- `omit`：`{ "type": "omit", "sources": [...] }`（或返回 `{"operations": []}` 合法跳过闲聊）

Core 强制执行以下安全校验：

- 拒绝未知来源消息 ID、本批未提供的目标记忆、旧版本号、未获证据授权的人物引用（`人物-<16hex>`）、固定人格标签（如 MBTI）及人物数值打分。提交前重新校验原文批次和人物身份。
- **人工纠正保护**：管理员通过 `PUT /api/v1/memory/entries/:id` 修正后的记忆标记为 `origin = 'user_corrected'`。覆盖和合并必须引用晚于纠正时刻（`sequence > user_corrected_sequence`）的新增消息。自动遗忘始终受限。M2 的数据库写入校验覆盖候选集合之外的人工纠正和用户遗忘记录，检测正文、证据和可信范围重合。触发保护时回滚本批写入并保留游标。
- **来源与身份变更联动**：当底层原始消息被删除、正文被修改、来源属性变化，或人物执行合并、拆分、身份改绑、解绑、撤销时，SQLite 触发器与 `PeopleRepository` 事务钩子自动重验受影响记忆，立即将失效记忆标记为 `invalid`，并将受影响人物印象与记忆概览标记为 `stale`（人物合并绝不机械拼接两份旧印象，人物改名则动态解析新名称而不丢失记忆与印象）。

## 四、人物印象、记忆概览与主 Agent 注入

- **人物印象（阶段二）**：仅处理已变更或缺少印象的关联人物。按预算装入完整记忆条目，记录纳入数量与有效总数，并将结果绑定到本次提供的记忆版本。整理模型输出 `{"status":"updated","impression":"..."}` 或 `{"status":"insufficient_evidence"}`。证据不足可以保持空状态。关联记忆被纠正、遗忘或失效后，旧印象立即停止提供。
- **记忆概览（阶段三）**：周期末尾用有界的有效记忆与印象样本生成概览，记录本次覆盖范围，并持久化到 `memory_overview`。访问 `#/model/memory` 与 `#/model/people` 均为纯数据库读取，零模型调用。
- **主 Agent 请求序列与预算**：
  每次主 Agent 请求按五段顺序组装：
  1. `system`：系统安全规则、隐私边界、信息冲突参考权重（`当前事件 > 短期上下文 > 长期上下文 > Memory`，明确说明该顺序并非无条件覆盖规则）及主提示词。
  2. `user`：`<context>...</context>`（全局有效短期与长期上下文）。
  3. `user`：`<memory>...</memory>`（有效记忆条目与有效人物印象，使用不透明稳定标识 `人物-<16hex>` 并通过 `aliases="成员-..."` 与会话发言者标识对齐，绝不暴露内部 `person.id` UUID、记忆版本号或平台原始 `openid`）。
  4. `user`：`<trigger-environment .../>`（当前可信触发环境）。
  5. `user`：当前触发消息。

  `<memory>` 同时受 `loadBudgetBytes`（默认 `12000 B`）和主 Agent 请求剩余预算约束。完整记忆能装入时全量加载。超出预算时，Core 优先装入可信人物印象，并结合人物关系、文字匹配与可用的语义向量选择候选。候选按实际序列化成本装入，超长条目可以跳过。具体组装过程与降级策略见 [Memory M2](./memory-m2.md)。
