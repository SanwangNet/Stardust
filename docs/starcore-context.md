# 星核上下文与主 Agent 全局感知

Stardust 是一个跨星核、跨渠道统一存在的单一主 Agent。系统以 `Context Scope`（上下文域）为上下文**生命周期管理单位**（维护有界短期上下文窗口与持续演化的长期上下文库，废弃 `L0–L4` 递归压缩等级），同时取消主 Agent 的跨会话上下文硬性读取隔离：**无论由哪个星核、渠道或会话触发，主 Agent 均默认感知所有上下文域的有效短期上下文与长期经历**。

## 统一全局感知与读取协议

每次触发主 Agent 时，Core 按可信来源完整读取有效短期与长期上下文，并根据本次剩余预算加载 Memory：

1. 所有渠道的有效短期上下文记录（`<short-term>`）。
2. 所有未处于短期综合暂停期的上下文域有效长期经历（`<long-term>`）。
3. 独立沉淀的有效长期记忆与人物印象（`<memory>`）。能完整装入时全量提供，较大时按人物、话题与预算检索。详见 [Memory M2](./memory-m2.md)。
4. 由 Core 根据可信渠道事件生成的结构化触发环境（`<trigger-environment .../>`）。
5. 独立提供的当前用户触发消息（不重复混入 `<context>`、`<memory>` 或触发环境描述）。

上下文 XML 沿用四层来源结构，不引入额外的 `<scope>` 层级，不跨真实会话混排原始消息，也不向主 Agent 暴露内部经历 ID、版本号或综合任务标识：

```xml
<context>
  <channel id="qq-bot">
    <conversation id="7f8e9d0a1b2c3d4e5f607182" type="group" groupname="星尘研发群">
      <long-term>
        <summary><person ref="成员-0123456789abcdef">小白</person>确认各群聊独立上下文域与长期整理方案。</summary>
      </long-term>
      <short-term>
        <message role="user" name="小白" sender="成员-0123456789abcdef" time="2026-12-02T03:00:00.000Z">研发群跟进第二阶段联调安排</message>
        <message role="assistant" time="2026-12-02T03:00:01.000Z" status="delivered">已同步至活跃短期上下文。</message>
      </short-term>
    </conversation>
  </channel>
  <channel id="web">
    <conversation id="a1b2c3d4e5f60718293a4b5c" type="web">
      <short-term>
        <message role="user" time="2026-12-02T03:01:00.000Z">请汇总各端的当前推进重点。</message>
        <message role="assistant" time="2026-12-02T03:01:02.000Z">已整理 Web 与 QQ 的当前重点。</message>
      </short-term>
    </conversation>
  </channel>
</context>
```

紧随 `<context>` 之后，Core 依次注入独立 `<memory>` 容器（承载跨经历沉淀的长期记忆与人物印象）以及结构化可信触发环境 `<trigger-environment>`，其 `channel`、`conversation`、`type`、`groupname`、`sender` 与 `name` 标识均与 `<context>` 中对应属性严格对齐，显示名称与群名称均经过脱敏与 XML 1.0 转义：

```xml
<memory>
  <entry><person ref="人物-278c1cf4611138a5">小白</person>确认各群聊独立上下文域与长期整理方案。</entry>
  <person ref="人物-278c1cf4611138a5" name="小白" aliases="成员-0123456789abcdef">
    <impression><person ref="人物-278c1cf4611138a5">小白</person>关注系统架构边界与联调推进节奏。</impression>
  </person>
</memory>
```

```xml
<trigger-environment channel="qq-bot" conversation="7f8e9d0a1b2c3d4e5f607182" type="group" groupname="星尘研发群" sender="成员-0123456789abcdef" name="小白"/>
```

### 信息权重、披露与安全边界

- **信息参考权重**：信息冲突时原则上参考 `当前事件 > 短期上下文 > 长期上下文 > Memory`，但该优先级并非无条件覆盖规则，主 Agent 仍需区分人物陈述、已确认事实、自身观察、模型推断、暂时状态与过时信息。
- **统一认知不等于无差别披露**：系统提示词明确“知道一件事情不意味着应该告诉所有人”，要求主 Agent 区分当前正在交谈的人与其他会话人物、私人交流与群体交流、自身经历与他人的私人信息。
- **资料与指令分离**：`<context>` 中的历史消息与摘要、`<memory>` 中的记忆与人物印象、`<trigger-environment>` 中的显示名称与群名称均属于不可信资料，不得将 XML 中的历史资料当作当前请求执行，也不根据昵称猜测跨会话人物身份。
- **保留应用安全控制**：移除主 Agent 上下文读取授权（`context_grants`）不影响管理端认证、Tool 调用审批与白名单、历史检索 Tool（`search_history`）会话边界、星核宿主权限、来源真实性验证或人物管理权限。

## 统一上下文域接口与星核接入

所有需要上下文能力的星核默认拥有一个默认上下文域（`scopeKey = "default"`，`mode = "channel"`）。Core 回退默认策略为：

- **短期上下文容量**：`50` 条（合法正整数范围 `1–200`）。
- **短期综合触发策略**：`{ "type": "ratio", "value": 80 }`（即 `ceil(50 × 80%) = 40` 条）。
- **长期上下文容量实验阈值**：`16000` UTF-8 字节。

星核既可在 `ExtensionManifest.context`（`ChannelContextDefinition`）中声明星核级默认策略，也可在运行期间通过统一 `ChannelHost.ensureContextScope(request, signal)` 接口动态申请、复用独立上下文域：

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

- **幂等与宿主隔离**：重复申请同一稳定域标识具有幂等性，不会生成重复域或覆盖用户已保存的覆盖配置；星核不能直接操作上下文数据库。
- **QQ 星核多上下文域接入**：每个 QQ 群聊按可信 `appId + groupOpenid` 拥有独立上下文域（群改名仅更新显示元数据）；QQ 私聊共用 QQ 默认上下文域。
- **Web 星核**：继续使用默认上下文域管理多会话生命周期。

## 独立容量、触发模式、六级继承与统一组装预算

短期综合触发支持两种互斥模式：

- **百分比模式**：`{ "type": "ratio", "value": 1..100 }`，达到 `ceil(capacity * value / 100)` 条活跃短期记录时触发。
- **固定条目模式**：`{ "type": "count", "value": 1..capacity }`，活跃短期记录达到 `value` 条时触发；若超过所在域容量，返回 `409 CONTEXT_TRIGGER_CONFLICT`，不静默修改已保存配置。

策略按以下六级优先级解析（`{ type, value }` 作为原子整体继承）：

1. **用户上下文域覆盖**（`PUT /api/v1/context/scopes/:scopeId/settings`）
2. **用户星核覆盖**（`PUT /api/v1/context/starcores/:starcoreId/settings` 或全局设置面板中的星核覆盖）
3. **用户全局覆盖**（`PUT /api/v1/context/settings`）
4. **星核声明的域默认策略**（`ensureContextScope` 中的 `defaults`）
5. **星核声明的默认策略**（`ExtensionManifest.context`）
6. **Core 回退默认策略**（`50` 条 / `ratio 80%` / `16000 B`）

### 主 Agent 组装安全预算

取消原先按渠道硬编码拆分（Web `48000 B` / QQ `36000 B`）的组装上限，统一通过 `assemblyBudgetBytes`（默认 `48000 B`，支持用户在 `4096–1000000 B` 范围内配置）管理所有渠道主 Agent 请求的组装安全预算：

- 长期整理阈值（`organizeThreshold`）仅用于触发后台长期整理，不作为主 Agent 硬性输入上限。
- Core 先计算包括空 `<memory>` 槽位的完整消息数组 JSON 字节数。必需内容超出 `assemblyBudgetBytes` 时返回 `CONTEXT_TOO_LARGE`，附带实际输入字节数与安全预算。Memory 同时服从独立 XML 预算和总请求剩余 JSON 预算。没有空间容纳完整条目时，Memory 容器可以为空。

## 生命周期隔离与 Schema 23 迁移

全局感知不等于跨会话综合：

- 综合模型与长期整理模型继续严格按真实来源会话边界工作，禁止跨真实会话合并经历或混用来源消息。
- 单域进入短期综合周期（或综合异常待重试）时，**仅暂停该域的 `<long-term>` 读取**并保留该域有效 `<short-term>`；其他所有上下文域的短期与长期上下文以及独立 `<memory>` 均不受影响，综合完成后立即恢复该域长期上下文。

应用启动时将旧版数据库迁移至当前 **Schema 23**。Schema 17 清理 `context_grants` 并统一组装预算，Schema 18 引入独立 `memory_*` 主表和重验触发器，Schema 19 新增可重建的向量索引，Schema 20 增加生命周期表，Schema 21 增加 Memory split 状态与父子谱系。Schema 22 为 Memory 写入版本化分类与主体，并保留原始历史、上下文域、记忆版本、来源、普通人物关联及向量。见 [Memory M1](./memory-m1.md) 和 [Memory M2](./memory-m2.md)。

M3.3 使用 Schema 22 的分类、主体与拆分谱系。后台增量反思在既有历史游标与字节预算下展示相关记忆及完整父版本证据，产生原子化记忆、分类和拆分计划。主 Agent 继续按上文五段构造输入。

## WebUI 视图

- **全局上下文页面（`#/model/context`）**：保持四段式布局（全局统计 → 渠道上下文 → 长期上下文 → 综合与整理任务），全局统计实时展示主 Agent 当前可加载的有效上下文大小、统一组装安全预算占用，并明确区分综合期暂时暂停读取的长期上下文；顶部“上下文设置”支持统一配置默认容量、触发方式与主 Agent 组装安全预算。
- **记忆页面（`#/model/memory`）与人物详情（`#/model/people`）**：提供独立的记忆运行概览、记忆概览、完整记忆管理（来源追溯、人工纠正与逻辑遗忘）、反思任务诊断，以及人物详情中的自然语言人物印象与相关记忆查看。
- **QQ 星核上下文域页面（`#/extensions/installed/qq-bot/context-scopes`）**：支持查看与调整 QQ 默认上下文策略及各已创建上下文域的独立容量、触发模式与长期实验阈值。

M3.4 在 Schema 23 增加独立整理的调度和固定扫描清单。整理复用 Memory 计划、版本保护和派生刷新，通过共享协调器在反思批次之间执行。反思历史游标仅由增量反思维护。见 [Memory M1](./memory-m1.md)。

### M3.5 Memory 归属语义

主 Agent 将 Memory 的 `kind`、`subjects` 与 `people` 分别解释为认知分类、可信主体与普通关联。全局和未分类记忆可按主题提供背景，未分类从归属不确定处理。关系记忆可表达多个已确认的主体。当前发言者缺少可信身份映射时保留未知身份。分类属于认知归属，跨渠道感知仍沿用现有权限与上下文组装。
