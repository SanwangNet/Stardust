# Memory 定期反思与人物印象系统（M1 基础）

Stardust 的长期认知分为三层职责互补的结构：

- **短期上下文（Short-term Context）**：最近发生了什么（见 [starcore-context.md](./starcore-context.md)）。
- **长期上下文（Long-term Context）**：我经历过什么（按上下文域维护的经历集合）。
- **记忆（Memory）**：我从经历中认识到了什么（跨经历持续演化的认知、承诺、决定与人物印象）。

Memory 不是聊天历史的另一层递归压缩，也不要求主 Agent 在每轮对话中主动调用写入 Tool，而是由 Core 后台定期反思（默认每 72 小时一次）统一沉淀并在请求时注入主 Agent。

## 一、存储结构（Schema 18 引入）

Schema 18 引入独立于上下文库的 Memory 表集合。Schema 19 增加可从正文重建的向量索引，Schema 21 增加原生拆分与父子谱系，Schema 22 增加分类和人物主体快照。索引与检索见 [Memory M2](./memory-m2.md)。

- `memory_state`：全局单例游标与服务状态，维护 `last_processed_sequence`（已处理原始历史最大序号）、`revision`（记忆变更修订号）、`last_reflected_at`、`next_reflection_at` 及 Provider 服务退避状态（`service_state` / `service_category` / `service_failures` / `service_retry_at`）。
- `memory_entries`：记忆主表，包含稳定 `id`、单调递增 `version`、自然语言 `content`（内部人物引用规范化为 `[[person:<personId>]]`）、`status`（`active | forgotten | merged | split | invalid`）、`origin`（`reflection | user_corrected`）、`user_corrected_sequence`、`forgotten_by`（`model | user`）、`merged_into_id`、`source_count`、`created_at` 与 `updated_at`。`split` 保留父条目及其全部版本历史，同时将其排除在有效记忆集合之外。
- `memory_versions`：记忆版本修订与操作历史（记录 `reflection | user | system` 操作者、对应 `cycle_id` 与版本快照；历史版本仅用于管理端查阅，不向主 Agent 重复注入）。
- `memory_sources`：`(entry_id, version, message_id)` 可追溯原始消息证据链，外键关联 `messages(id)`。
- `memory_entry_people`：`(entry_id, version, person_id)` 关联可信 `people(id)`（支持 0、1 或多个人物，绝不以昵称作为主键）。
- `memory_entries.kind` 保存当前分类，`memory_versions.kind` 保存历史分类。独立的 `memory_entry_subjects(entry_id, version, person_id)` 以记忆版本和稳定 Person ID 为外键，保存当前及历史主体。普通人物关联沿用 `memory_entry_people`，迁移时无需重写其语义或内容。
- `memory_splits` 与 `memory_split_children` 记录被拆分的父记忆版本、父记忆进入 `split` 状态时的版本、时间、操作者、可选反思周期，以及每个子记忆的初始版本。独立谱系表表达一对多关系，`merged_into_id` 继续表达单目标合并语义；子记忆后续版本变化不会改写其初始谱系。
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

阶段一（记忆综合）严格要求无 Markdown 代码块包裹的纯 JSON `{"operations": [...]}`。协议定义六种原子操作：

- `create`：`{ "type": "create", "sources": [...], "people"?: [...], "content": "..." }`
- `update`：`{ "type": "update", "target": "<id>", "version": <n>, "sources": [...], "people"?: [...], "content": "..." }`（同一事实变化时优先更新已有记忆，区分过去与当前状态）
- `merge`：`{ "type": "merge", "targets": [{ "id": "...", "version": <n> }, ...], "sources": [...], "people"?: [...], "content": "..." }`
- `split` 的协议结构为 `{ "type": "split", "target": "<id>", "version": <n>, "entries": [{ "content": "...", "sources": [...], "people"?: [...] }, ...] }`。至少两个、最多八个子项。目标必须是当前版本的 `active` 记忆。每个子项使用父版本的有效来源，所有子项来源合并后覆盖父版本全部有效来源。一个子项最多 256 条来源，单次拆分最多 1,000 个来源引用，子项正文合计最多 16,000 UTF-8 字节；每条正文仍受 4,000 字节上限约束。Core 验证来源集合、版本、人物授权、正文非空和重复正文，不判定自然语言事实等价。
- `forget`：`{ "type": "forget", "target": "<id>", "version": <n> }`
- `omit`：`{ "type": "omit", "sources": [...] }`（或返回 `{"operations": []}` 合法跳过闲聊）

Core 强制执行以下安全校验：

- 拒绝未知来源消息 ID、本批未提供的目标记忆、旧版本号、未获证据授权的人物引用（`人物-<16hex>`）、固定人格标签（如 MBTI）及人物数值打分。提交前重新校验原文批次和人物身份。
- `split` 是独立原子操作。自 M3.3 起，有新增历史的反思批次可提出拆分。拆分在同一 SQLite 事务中创建所有子项及其初始版本、来源和人物关系，记录操作者与反思周期，将父项写为 `split`，并提交派生状态和本批游标。拆分或同批其他写入失败时回滚全批。人工纠正和用户遗忘保护适用于拆分父项、子项及谱系。
- 用户主动遗忘会沿拆分子项传播，并沿现有 `merged_into_id` 目标传播。子项后续更新、合并或再次拆分均保留原始拆分谱系，已遗忘祖先阻止后续写入恢复相关认知。
- **人工纠正保护**：管理员通过 `PUT /api/v1/memory/entries/:id` 修正后的记忆标记为 `origin = 'user_corrected'`。覆盖和合并必须引用晚于纠正时刻（`sequence > user_corrected_sequence`）的新增消息。自动遗忘始终受限。M2 的数据库写入校验覆盖候选集合之外的人工纠正和用户遗忘记录，检测正文、证据和可信范围重合。触发保护时回滚本批写入并保留游标。
- **来源与身份变更联动**：当底层原始消息被删除、正文被修改、来源属性变化，或人物执行合并、拆分、身份改绑、解绑、撤销时，SQLite 触发器与 `PeopleRepository` 事务钩子自动重验受影响记忆，立即将失效记忆标记为 `invalid`，并将受影响人物印象与记忆概览标记为 `stale`（人物合并绝不机械拼接两份旧印象，人物改名则动态解析新名称而不丢失记忆与印象）。
Schema 18–20 升级时会先重建 `memory_entries` 的状态约束，再安装拆分谱系与 Schema 22 新增结构。Schema 21 → 22 只增加列和主体表。迁移保留记忆 ID、正文、历史版本、来源、普通人物关联、保护状态、谱系与向量记录，并在提交前执行 `foreign_key_check`。旧记忆统一从 `unclassified` 开始，主体集合为空。

### M3.2 分类、主体与来源

| `kind` | 主体规则 | 语义 |
| --- | --- | --- |
| `global` | 空 | 项目、事件、知识、规则及其他以非人物事物为中心的认知 |
| `person` | 一个可信 Person | 人物自身的事实、偏好、经历、状态或承诺 |
| `relationship` | 至少两个不同的可信 Person | 关系、共同经历、共同承诺或共同决定 |
| `unclassified` | 空 | 旧记忆或分类、主体待确认的认知 |

`sources` 引用原始消息，`subjects` 声明正文描述的人物，`people` 记录其他人物。主体引用使用运行时提供的 `人物-<16hex>`，由 Core 解析为稳定 Person ID。当前授权契约要求每位主体在该版本的有效证据中有独立可解析的可信 QQ 身份。证据提供者可以与描述主体不同，例如本人的 QQ 消息可与另一人的转述一同作为证据。单靠未绑定的 Web 发言、正文提及、相同昵称或表达习惯均无法授权。未绑定 Web 用户的第一人称认知可以保留为 `unclassified`。Core 校验身份、来源和主体数量，正文含义及证据能否支持具体事实仍需语义判断。

`create`、`update`、`merge` 和每个 `split` 子项使用 `kind` 与 `subjects`。反思产生的 `create` 与每个拆分子项必须显式声明两个字段。兼容入口仍接受旧 `create` 并默认使用 `unclassified`。旧 `update` 保留原分类与主体，并复核最终证据。旧 `merge` 仅在所有目标的分类和主体集合一致时继承，否则须显式声明结果。未分类父项可用原版本的可信证据建立主体。已分类父项的子项主体范围受原关联、原主体和子项证据共同约束。

分类变更与正文、来源、主体、版本、索引任务和派生状态在同一事务中提交，沿用版本冲突、人工纠正与遗忘保护。改名按稳定 ID 动态展示新名称。合并、拆分、改绑与解绑会重新核查现有主体，失去授权时将记忆置为 `invalid` 并保留历史主体 ID。

### M3.3 增量反思与原子化

一条记忆保存一个可独立理解、检索、更新、遗忘和追溯的认知。提示词优先保留稳定事实、明确偏好、重要经历、目标、承诺、决定以及有后续价值的项目状态。时间、条件、因果和不确定性共同构成认知时保留在同一条。相同事实变化时用 `update`，确实重复时用 `merge`，独立新事实用 `create`，无长期价值的历史可 `omit`。相关旧项可按可信证据重新分类。Core 验证协议和授权，真实模型的语义去重、原子化、证据分配质量有待实测。

反思输入用 `new-history` 展示完整的新增消息，用 `existing-memories` 展示候选 ID、版本、正文、分类、主体、普通人物关联、相关性与人工纠正标记。候选下的 `evidence` 包含脱敏后的父版本原始来源及可信发言者引用，人物映射在 `known-people`。短期与长期经历提供背景。消息、正文与名称均作为不可信资料处理。普通写入的显式 `sources` 仍只接受 `new-history` 中的 ID，`split` 的每个子项只接受其父版本 `evidence` 中的 ID。

只有本批相关候选且完整可用证据装入剩余候选预算时，未受直接人工纠正的父项才标记 `split-eligible="true"`。证据组超过预算时整体省略，保留候选摘要和 `split-eligible="false"`。先为新增历史分配预算，旧证据和新增的人物映射共享现有候选预算与 XML 总预算。一次综合调用可提交混合操作，拆分无需额外模型请求。无新增历史时，可通过独立整理入口检查存量记忆并发起拆分。拒绝计划保留游标和结构化诊断，沿用最多三次尝试的有界重试及重启恢复。

## 四、人物印象、记忆概览与主 Agent 注入

- **人物印象（阶段二）**：使用以该人物为主体的 `person` 与 `relationship` 记忆，形成有证据支持、可持续修订的整体认识。提示词要求区分明确行为、陈述、稳定偏好和谨慎推断，关系记忆只支持证据中的共同认知。按预算装入完整记忆条目，结果绑定到提供的记忆版本。证据不足可返回 `insufficient_evidence`。拆分、纠正、遗忘和来源失效会使依赖旧版本的印象退出 Agent 注入，并触发重验或刷新。
- **记忆概览（阶段三）**：周期末尾用有界的有效记忆与印象样本生成概览，记录本次覆盖范围，并持久化到 `memory_overview`。访问 `#/model/memory` 与 `#/model/people` 均为纯数据库读取，零模型调用。
- **主 Agent 请求序列与预算**：
  每次主 Agent 请求按五段顺序组装：
  1. `system`：系统安全规则、隐私边界、信息冲突参考权重（`当前事件 > 短期上下文 > 长期上下文 > Memory`，明确说明该顺序并非无条件覆盖规则）及主提示词。
  2. `user`：`<context>...</context>`（全局有效短期与长期上下文）。
  3. `user`：`<memory>...</memory>`（有效记忆条目与有效人物印象，使用不透明稳定标识 `人物-<16hex>` 并通过 `aliases="成员-..."` 与会话发言者标识对齐，绝不暴露内部 `person.id` UUID、记忆版本号或平台原始 `openid`）。
  4. `user`：`<trigger-environment .../>`（当前可信触发环境）。
  5. `user`：当前触发消息。

  `<memory>` 同时受 `loadBudgetBytes`（默认 `12000 B`）和主 Agent 请求剩余预算约束。完整记忆能装入时全量加载。超出预算时，Core 优先装入可信人物印象，并结合人物关系、文字匹配与可用的语义向量选择候选。候选按实际序列化成本装入，超长条目可以跳过。具体组装过程与降级策略见 [Memory M2](./memory-m2.md)。


## M3.4 独立记忆整理

整理通过独立模型提示处理存量认知，可在没有新历史时运行。增量反思继续使用原历史游标。无新增历史的手动反思仍可刷新派生信息，存量编辑由手动整理发起。两个任务共享协调器，反思在每个批次结束后优先获得执行权。模型请求期间可继续查询记忆和进行人工修改。

Schema 23 新增整理调度、周期、固定扫描清单和模型尝试四张表。周期创建时通过 SQLite 固定 active 记忆的 ID 和版本。每批按 ID 读取待处理项，合并涉及的其他清单项也在本批登记为已修改。拆分产生的子项留给以后周期。已失效、已变更、受人工纠正保护或证据超过限制的条目拥有明确跳过原因。预算不足的单条证据不截断。空计划可提交扫描进度。

模型计划允许 split、merge、update 和空操作。拆分只使用父版本完整证据，合并保留被合并记忆的证据并保留第一项目标的 ID。更新可改分类、改有证据授权的主体或规范措辞。正文的语义等价、重复与原子性由模型判断。Core 在同一事务内复核 Memory revision、版本、来源正文及可信身份，应用共享的计划校验、人工纠正、遗忘及谱系保护，并提交记忆版本、索引变更与扫描进度。失败最多自动尝试三次，终态可从原清单手动重试。重启保留已提交批次和尝试记录。

配置沿用 Memory 设置，自动整理默认关闭，默认间隔 168 小时，合法范围 1–720 小时。正文与完整证据的输入预算默认 32000 字节，范围 4096–200000。主要扫描批次默认 8 条，范围 1–32 条。整理模型未指定时使用反思模型，两者共享流式、超时及输出 token 配置。每个具备完整证据的批次发起一次整理请求，空库和纯跳过批次不调用模型。长期离线只补一个周期。

成功修改立即使旧印象与概览退出 Agent 注入。扫描结束后，整理周期按当前修订和有效记忆刷新派生结果，每次最多生成一个人物印象或概览。若反思已处理这些派生信息，则复用其结果。完全无变化的周期不生成派生请求。

管理接口沿用控制会话与同源检查。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | /api/v1/memory/consolidation | 设置、下次时间、当前周期、最近周期 |
| PUT | /api/v1/memory/settings | 保存整理配置 |
| POST | /api/v1/memory/consolidate | 启动或返回已有周期 |
| GET | /api/v1/memory/consolidation/cycles/{id} | 进度、分类计数、跳过原因与脱敏尝试 |
| POST | /api/v1/memory/consolidation/cycles/{id}/retry | 恢复失败周期 |

## M3.5 记忆管理

记忆页按当前有效记忆统计全局、人物、关系及未分类四类。列表通过 `GET /api/v1/memory/entries` 分页，可以组合状态、分类与正文搜索。概览请求可用 `includeEntries=false` 仅取统计与运行信息。详情分别显示可信主体、普通关联人物和证据发言者，并可沿拆分及合并谱系打开相邻条目与历史版本。

手动拆分在预览及确认后通过 `POST /api/v1/memory/entries/{id}/split` 提交父版本和各子项。证据只能选自父版本，允许共享，子项须共同覆盖全部有效证据。Core 在共享拆分事务中重验版本、证据、主体和保护规则，记录 `user` 并更新索引与派生状态。人工纠正使用版本绑定的 `PUT /api/v1/memory/entries/{id}`，合法的分类和人物变更形成受保护的新版本。

人物详情按可信主体显示个人与关系记忆，另列相关全局记忆与归属尚未确认的条目。待更新的印象正文退出当前人物印象展示。整理区域独立展示设置、实际扫描进度、模型尝试与诊断，自动整理默认关闭。失败周期可以从未完成进度恢复，已提交批次继续生效。M3.5 使用 Schema 23 和发行数据兼容代数 4。
