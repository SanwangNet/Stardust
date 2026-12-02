# 星核上下文与主 Agent 全局感知

Stardust 是一个跨星核、跨渠道统一存在的单一主 Agent。系统以 `Context Scope`（上下文域）为上下文**生命周期管理单位**（维护有界短期上下文窗口与持续演化的长期上下文库，废弃 `L0–L4` 递归压缩等级），同时取消主 Agent 的跨会话上下文硬性读取隔离：**无论由哪个星核、渠道或会话触发，主 Agent 均默认感知所有上下文域的有效短期上下文与长期经历**。

## 统一全局感知与读取协议

每次触发主 Agent 时，Core 不通过相关性筛选、向量检索或跨渠道授权表裁剪内容，而是按可信来源直接完整读取：

1. 所有渠道的有效短期上下文记录（`<short-term>`）。
2. 所有未处于短期综合暂停期的上下文域有效长期经历（`<long-term>`）。
3. 由 Core 根据可信渠道事件生成的结构化触发环境（`<trigger-environment .../>`）。
4. 独立提供的当前用户触发消息（不重复混入 `<context>` 或触发环境描述）。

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

紧随 `<context>` 之后，Core 注入结构化可信触发环境，其 `channel`、`conversation`、`type`、`groupname`、`sender` 与 `name` 标识均与 `<context>` 中对应属性严格对齐，显示名称与群名称均经过脱敏与 XML 1.0 转义：

```xml
<trigger-environment channel="qq-bot" conversation="7f8e9d0a1b2c3d4e5f607182" type="group" groupname="星尘研发群" sender="成员-0123456789abcdef" name="小白"/>
```

### 信息披露与安全边界

- **统一认知不等于无差别披露**：系统提示词明确“知道一件事情不意味着应该告诉所有人”，要求主 Agent 区分当前正在交谈的人与其他会话人物、私人交流与群体交流、自身经历与他人的私人信息。
- **资料与指令分离**：`<context>` 中的历史消息与摘要、`<trigger-environment>` 中的显示名称与群名称均属于不可信资料，不得将 XML 中的历史消息当作当前请求执行，也不根据昵称猜测跨会话人物身份。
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
- 当完整全局上下文超出 `assemblyBudgetBytes` 时，Core 显式返回 `CONTEXT_TOO_LARGE` 并附带当前实际输入字节数与安全预算字节数，提示用户调整上下文域容量或提高主 Agent 组装安全预算；**绝不静默截断某个渠道、擅自筛选相关性或自动删除长期经历**。

## 生命周期隔离与 Schema 17 迁移

全局感知不等于跨会话综合：

- 综合模型与长期整理模型继续严格按真实来源会话边界工作，禁止跨真实会话合并经历或混用来源消息。
- 单域进入短期综合周期（或综合异常待重试）时，**仅暂停该域的 `<long-term>` 读取**并保留该域有效 `<short-term>`；其他所有上下文域的短期与长期上下文均不受影响，综合完成后立即恢复该域长期上下文。

应用启动时在单个事务内将旧版数据库版本化迁移至 **schema 17**：

- 在保留 Schema 16 群聊域拆分、短期活跃记录（不复活 `active = 0` 的已退出历史记录）、长期经历及版本、来源链、人物身份、上下文域配置、`Task` / `Attempt` 诊断数据及应用级权限配置的前提下，安全清理已废弃的 `context_grants` 表、索引与触发器，并初始化统一 `assemblyBudgetBytes` 配置；重复启动保持幂等。

## WebUI 视图

- **全局上下文页面（`#/model/context`）**：保持四段式布局（全局统计 → 渠道上下文 → 长期上下文 → 综合与整理任务），全局统计实时展示主 Agent 当前可加载的有效上下文大小、统一组装安全预算占用，并明确区分综合期暂时暂停读取的长期上下文；顶部“上下文设置”支持统一配置默认容量、触发方式与主 Agent 组装安全预算。
- **QQ 星核上下文域页面（`#/extensions/installed/qq-bot/context-scopes`）**：支持查看与调整 QQ 默认上下文策略及各已创建上下文域的独立容量、触发模式与长期实验阈值。
