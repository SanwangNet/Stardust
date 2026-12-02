# 星核上下文

Stardust 以 `Context Scope`（上下文域）为上下文生命周期管理单位，维护有界短期上下文窗口与持续演化的长期上下文库，废弃 `L0–L4` 递归压缩等级。

## 统一上下文域接口与星核接入

所有需要上下文能力的星核默认拥有一个默认上下文域（`scopeKey = "default"`，`mode = "channel"`）。Core 回退默认策略为：

- **短期上下文容量**：`50` 条（合法正整数范围 `1–200`）。
- **短期综合触发策略**：`{ "type": "ratio", "value": 80 }`（即 `ceil(50 × 80%) = 40` 条）。
- **长期上下文容量实验阈值**：`16000` UTF-8 字节。

星核既可在 `ExtensionManifest.context`（`ChannelContextDefinition`）中声明星核级默认策略，也可在运行期间通过统一 `ChannelHost.ensureContextScope(request, signal)` 接口动态申请、复用独立上下文域，而无需提前在 Manifest 中枚举所有可能出现的域：

```ts
await host.ensureContextScope?.(
  {
    scopeKey: `group:${replyTarget.targetId}`,
    displayName: groupDisplayName,
    defaults: {
      shortTermCapacity: 50,
      synthesisTrigger: { type: "ratio", value: 80 },
      longTermCapacity: 16000,
    },
    conversation: {
      conversationType: "group",
      conversationId: replyTarget.targetId,
    },
  },
  signal,
);
```

Core 统一负责域标识校验、可信星核与实例身份注入、可信来源会话绑定、策略解析与 SQLite 持久化：

- **幂等与安全隔离**：重复申请同一稳定域标识具有幂等性，不会生成重复域或覆盖用户已保存的覆盖配置；星核不能直接操作上下文数据库，也不能通过申请上下文域获取其他星核或未授权会话的读取权限。
- **QQ 星核多上下文域接入**：
  - **QQ 群聊**：每个群聊拥有独立上下文域，域身份由 Core 注入的可信 Bot 实例标识（`appId`）与群聊稳定标识（`groupOpenid`）确定；不同 Bot 实例互不冲突，群名称仅作为显示元数据，群改名不改变域身份。首次收到可信群消息时自动创建或复用对应群聊域。
  - **QQ 私聊**：共用 QQ 默认上下文域，同时继续严格保持私聊会话之间的读取隔离。
- **Web 星核**：继续使用默认上下文域管理多会话生命周期，保持原有会话级读取边界。

## 独立容量、触发模式与六级策略继承

每个上下文域拥有独立的短期容量、综合触发策略与长期整理容量阈值。短期综合触发支持两种互斥模式：

- **百分比模式**：`{ "type": "ratio", "value": 1..100 }`，达到 `ceil(capacity * value / 100)` 条活跃短期记录时触发。
- **固定条目模式**：`{ "type": "count", "value": 1..capacity }`，活跃短期记录达到 `value` 条时触发。

Core 严格校验容量与触发参数组合：不允许同时启用两种触发模式，固定触发条数不得超过所在域有效短期容量；当降低短期容量导致已有固定触发条数超限时，显式返回 `CONTEXT_TRIGGER_CONFLICT` 配置冲突提示，绝不静默篡改用户已保存的触发配置。保留最小有效批次检查，避免无可处理记录时反复创建空任务。

策略按以下六级优先级解析，其中综合触发方式与触发值（`{ type, value }`）作为原子整体继承，不跨层拼接不同来源的模式与数值：

1. **用户上下文域覆盖**（`PUT /api/v1/context/scopes/:scopeId/settings`）
2. **用户星核覆盖**（`PUT /api/v1/context/starcores/:starcoreId/settings` 或全局设置面板中的星核覆盖）
3. **用户全局覆盖**（`PUT /api/v1/context/settings`）
4. **星核声明的域默认策略**（`ensureContextScope` 中的 `defaults`）
5. **星核声明的默认策略**（`ExtensionManifest.context`）
6. **Core 回退默认策略**（`50` 条 / `ratio 80%` / `16000 B`）

各级均支持清除覆盖以恢复继承的默认策略；星核重启、重新注册上下文域或群名称更新均不会覆盖用户已保存的配置。

## 上下文生命周期隔离、数据模型与 Schema 16 迁移

每个上下文域独立维护其短期活跃记录、短期容量上限、综合触发点、短期综合 `Task` 与 `Attempt`、长期有效经历、长期整理状态以及压缩期长期上下文暂停状态：

- 群聊 A 达到触发点仅创建属于 A 域的综合 `Task`，达到容量上限仅按滚动窗口将 A 域最早活跃记录标记为 `WINDOW_EVICTED` 退出常驻窗口，绝不淘汰其他群聊或默认域记录。
- 群聊 A 处于短期综合周期或综合失败待重试时，仅暂停主 Agent 读取 A 域的 `<long-term>`，群聊 B、QQ 默认域与 Web 默认域继续正常读取各自长期上下文；独立长期整理任务不暂停 `<long-term>`。
- 不同域的任务继续共享串行调度器与全局 Provider 服务级故障退避。

应用启动时在单个事务内将 schema 11–15 版本化迁移至 **schema 16**：

- 按照可信消息来源（`message_provenance` 中的 `account_key`、`conversation_type` 与 `space_key`）将已有 QQ 群聊会话及其有效短期记录、长期经历（保留原有经历 ID、版本号、人物引用与来源关联）与单会话历史任务无损拆分至对应群聊上下文域；QQ 私聊保留在 QQ 默认上下文域。
- 已退出短期窗口的历史记录（`active = 0`）保持原状态，不会在迁移中重新激活到新群聊域。
- 旧 QQ 共享渠道域上的用户容量、触发及整理阈值覆盖自动提升为 QQ 星核级继承配置，避免用户配置丢失。
- 旧共享域上未完成的在途或待重试任务安全结算为 `cancelled`（`SCOPE_MIGRATED`），完整保留历史任务与 `Attempt` 诊断载荷，再按迁移后各新域的实际有效容量与记录数重新评估触发条件；重复启动保持幂等，不在启动时将 QQ 群聊域重新合并。

## 消息组装、长期整理收益控制与管理界面

Core 仅组装获准读取的可信会话，上下文以 `<context>`、`<channel>`、`<conversation>`、`<long-term>`、`<summary>` 和 `<short-term>` 表达，不修改主 Agent 上下文注入协议，也不因上下文域划分或共享默认域而扩大跨群聊、跨私聊或跨渠道读取权限。长期整理对比前后实际 UTF-8 字节数区分 `improved`、`no_gain` 与 `negative_rejected`（负收益通过保存点回滚）。

WebUI 提供统一的 Core 策略视图与配置入口：

- **全局上下文页面（`#/model/context`）**：保持“全局统计（汇总各域累计短期容量与活跃占用）→ 渠道上下文（QQ 渠道卡片内展示默认域与各群聊域的占用、容量、触发点细标记与压缩状态，点击查看上下文记录）→ 长期上下文（独立按渠道查看有效经历、人物引用、来源追溯与手动整理）→ 综合与整理任务（区分 `Task` 与 `Attempt` 诊断）”布局，顶部“上下文设置”管理全局默认容量与触发模式。
- **星核管理页面（`#/extensions/installed/qq-bot/context-scopes`）**：提供“上下文域”设置入口，支持查看与调整 QQ 默认上下文策略、查看已创建的上下文域，并针对任意指定域独立修改短期容量、切换百分比或固定条目触发模式、调整触发值与长期容量实验阈值，或一键恢复继承的默认策略。

## 实验参数与未冻结边界

当前的短期容量（`50` 条）、默认触发比例（`80%`）、长期容量阈值基线（`16000` UTF-8 字节）、窗口自然淘汰与压缩期按域暂停主 Agent 读取长期上下文均属于本阶段实验性策略；最终长期容量默认值、时间衰减或重要性评分公式、强制长期经历淘汰顺序以及相关性检索 / Memory 系统尚未冻结。
