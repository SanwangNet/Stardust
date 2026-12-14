# Stardust / 星尘

独立 TypeScript 后端和 WebUI，支持单个 OpenAI-compatible 模型，以及项目内提供的 QQ 官方机器人渠道扩展。

WebUI 使用项目内自托管的 Noto Sans SC 可变字体，避免依赖用户设备预装字体或外部字体 CDN；字重范围为 100–900，字体文件遵循 OFL-1.1，许可文本随静态资源提供。

## 环境要求

- Node.js 22.12 或更高版本（推荐当前受支持的 LTS）
- npm（随 Node.js 提供）

## 运行

```powershell
npm install
npm run dev
```

开发时打开 **http://127.0.0.1:5173**。Vite 只提供前端资源，并将 `/api` 代理到 Stardust Server（开发命令默认使用 `127.0.0.1:8347`，可通过进程环境变量覆盖）。两个开发服务默认只监听本机；Vite 固定使用 5173，端口被占用时会报错。`npm run dev` 为本次启动生成仅供 Vite 与后端使用的临时代理凭据，不需要用户配置或登录；后端仍检查本机连接、来源及代理标头。

CSS 修改通过 HMR 更新，不刷新页面；TypeScript 和 HTML 修改会自动刷新页面，避免重复注册事件或连接。修改后端源码后需停止并重新运行 `npm run dev`；前端修改不会重启后端。后端重启会断开 QQ Gateway 和在途请求，清除内存中的审批和日志；配置文件及密钥不会因此清除。

首次启动时，在浏览器打开终端显示的 WebUI 地址并按步骤完成初始化；也可在交互式终端按 Enter 开始向导，直接按 Enter 使用默认值，输入 `:q` 或按 Ctrl+C 取消。两种入口使用同一份配置，先完成的一方生效；初始化后服务继续运行。修改端口需要重启，环境变量仍优先于保存的配置。

初始化后可在页面配置 OpenAI-compatible Chat Completions 的 API Base URL（例如服务的 `/v1` 地址）、模型 ID、超时时间和可选 API Key，保存后测试连接并使用模型对话。聊天文本保存在当前浏览器的本地存储中，刷新后保留，不会跨浏览器或设备同步；清除浏览器站点数据会删除记录。每次请求只发送当前消息，不携带聊天历史。连接测试也会发起一次模型请求，可能产生费用。

模型配置中的「扫描模型」使用已保存的服务地址和有效 API Key 请求 `/models`；选择或手动输入模型 ID 后需保存才能用于调用。修改服务地址或密钥后请先保存再扫描。服务商未提供兼容的模型列表接口时仍可手动输入。

扫描结果保存在当前浏览器，并按已保存的服务地址分别恢复。启用模型配置中的流式请求后，普通模型对话会逐步显示回复；Tool 对话仍在运行完成后显示结果，审批流程不变。

扫描结果按服务商提供的能力或任务类型分类；缺少信息时根据模型名称推测，不能判断的归入其他模型。分类仅供参考，不代表实际接口兼容性，所有模型仍可选择或手动输入。

「模型 → 日志」展示 Server、模型服务和扩展的近期运行日志，通过 SSE 接收新记录。可暂停页面更新、复制或清空当前显示；清空页面不会删除服务端缓冲区。日志只保存在内存中，最多保留最近 1000 条，Server 重启后清空；断线期间如果缓冲区已淘汰旧记录，页面会提示。

可信局域网和受信反向代理可使用流程编辑器和 Tool 对话，不需要临时管理员登录。需要外部操作的 Tool 仍由 Core 检查权限，并要求对具体操作单独批准。

Tool 审批出现在 Web 对话输入框上方，QQ 来源请求会标明私聊或群聊，且不会写入 Web 会话。控制端通过服务端随机会话令牌、Host、Origin 及代理来源检查处理审批；这些检查不提供用户身份认证，能够访问 WebUI 的可信网络用户可以审批。不要暴露到不可信网络。`STARDUST_QQ_APPROVAL_TOKEN` 仅为旧 QQ 审批管理接口保留兼容，聊天审批和人物管理不需要输入该凭据。

人物与群组使用现有控制会话及同源检查，无独立登录或管理员密码。该模式面向可信局域网，不能作为公网认证；未经配置的代理转发头会被拒绝。人物资料、备注和操作历史可能包含敏感信息，请保护设备和数据库。

QQ 的私聊、群聊 Tool 白名单均默认为空，运行和审批只保存在内存中，服务关闭或重启后不能恢复。生成结果与 QQ 投递独立记录，不会发送主动消息或复用过期的被动回复目标。

QQ 生产 Tool Calling 默认关闭。要在可信网络环境显式启用，启动 Server 的进程环境需设置 `STARDUST_QQ_TOOL_CALLING=1` 及范围策略：`STARDUST_QQ_TOOL_PRIVATE_ALLOW`、`STARDUST_QQ_TOOL_PRIVATE_SENDERS` 分别列出私聊允许的 Tool 名称和发送者；群聊需同时设置 `STARDUST_QQ_TOOL_GROUP_ALLOW`、`STARDUST_QQ_TOOL_GROUPS` 和 `STARDUST_QQ_TOOL_GROUP_SENDERS`。各变量均为逗号分隔的精确值，空值拒绝授权；群号与发送者条件同时满足，仍须通过 QQ 入站验证和 Core 权限检查。扩展操作按现有策略进入 Web 审批。请将平台标识作为敏感配置保管，不要提交。缺少有效 Tool 或身份匹配时继续 model-only。

需要在 QQ 使用按需历史检索时，在对应私聊或群聊的 `*_ALLOW` 列表中显式加入 `search_history`，并保持 Core 中该工具启用。它是只读的 Core 工具，不继承 `send_message` 权限，也不改变其他工具的审批；仅检索当前获准会话中已持久化且来源可信的记录。结果是不可信引用，QQ 记录可能不完整，Agent 回复进入回复流程不代表确认送达。Web 仍使用既有的 `web:default` 跨 Web 会话检索，不读取 QQ 历史。

被授权的 QQ Tool 运行与接收队列分离；模型结果生成后只尝试原消息的被动回复一次。发送时同时检查原消息期限、现有四分钟队列安全窗口和连接状态；过期则保留结果并显示不可投递，不进行主动发送。平台拒绝、网络未知和取消不会被记为投递成功，也不会自动重试。当前验证使用 Mock，不代表 QQ 平台已批准或保证任何发送方式。

在 QQ 官方机器人扩展的「Tool 管理」中启用 `send_message` 后，可在「模型 → 模型服务 → 模型对话」请求发送文本。模型只能使用近期实际入站消息生成的临时目标引用；同类目标存在无法区分的多个候选时要求澄清。发送前须在界面批准一次，可拒绝；审批最多有效五分钟，刷新可恢复本次浏览器会话中的运行状态。主动发送是否被允许由渠道平台决定，网络中断时发送结果可能未知，不会自动重试。

在「扩展 → 已安装扩展」添加 QQ 官方机器人，填写 QQ 开放平台的 AppID 和 AppSecret，保存后启用。连接状态显示在扩展页面；账号需要获得 QQ 平台的私聊及群聊机器人相应权限。向机器人发送私聊文本或在群中 @ 机器人后，扩展将消息交给当前模型，并使用原消息 ID 被动回复。模型调用可能产生费用，回复不包含对话历史。

- `npm run build`：TypeScript 编译并复制前端静态文件
- `npm start`：运行已构建的后端（需要先构建）
- `npm run check`：TypeScript 类型检查
- `npm test`：编译并运行基础 HTTP 测试

生产运行请先执行 `npm run build`，再执行 `npm start`，通过后端显示的地址访问 WebUI；生产服务不依赖 Vite。`npm run dev` 启动前会编译后端，按 Ctrl+C 停止开发服务。

## 生产安装

从 GitHub Releases 下载安装入口。Debian 服务器直接运行发布包，可按需启用 WebUI 更新、备份和回滚。安装与旧实例迁移步骤见 [部署文档](docs/deployment.md)。

## 运行约束

- 生产默认绑定 `0.0.0.0`，端口 `80`，**没有登录认证，不能直接开放到不可信网络**。独立反向代理需按[部署文档](docs/deployment.md)配置可信代理 IP。
- 可用 `STARDUST_PORT` / `STARDUST_HOST` 临时修改监听地址，例如 PowerShell：

```powershell
$env:STARDUST_PORT = '8350'
npm run dev
```

- 可将根目录 `.env.example` 复制为 `.env` 设置 Core 的监听地址；进程环境变量优先于文件。不要提交真实 `.env`。
- 普通设置可写入项目根目录的 `config.toml`（可参考 `config.example.toml`）；文件不存在时使用内置默认值，不会自动创建。监听设置优先级为进程环境变量 > 根 `.env` > `config.toml` > 内置默认值。
- 产品名称固定为 Stardust；旧配置中的 `service.name` 读取时会被忽略，下次保存配置时移除。服务描述和 WebUI 标题仍可配置。
- 程序内部可使用 `loadConfig()` 读取配置、`resolveConfig()` 合并环境变量，以及 `saveConfig()` 校验并保存配置。保存使用同目录临时文件替换原文件，不保留手写 TOML 注释；旧 `server.host` 仍按原值生效；`server.port` 修改后需重启生效。仅支持已定义的普通配置字段，密钥、Token 等敏感信息应保存在 `.env` 中。
- 模型普通配置保存在 `config.toml` 的 `[model]` 表；API Key 单独保存在根目录 `.env` 的 `STARDUST_MODEL_API_KEY` 中，进程环境变量优先。页面留空密钥会保留文件中已有的值，勾选清除会移除文件中的值；进程变量存在时页面会提示覆盖。保存两份文件并非跨文件事务，若第二步失败，界面会报告部分修改可能已保存，需重新加载核对。
- 可选的 Embedding 配置保存在 `config.toml` 的 `[embedding]` 表。它可复用对话服务地址和密钥，也可使用独立地址及 `STARDUST_EMBEDDING_API_KEY`。模型服务的「当前配置」页面需要明确授权后才发送真实记忆或检索文本。连接测试使用固定示例。详见[模型能力与配置](docs/model-capabilities.md)。
- 模型地址支持 HTTPS 和仅限本机的 HTTP；不跟随上游重定向。可在模型设置中选择流式上游请求（默认关闭），普通模型对话逐步显示回复；连接测试使用同一模式。普通对话不包含历史消息；Tool 运行仅在当前回合内暂存消息。服务不应开放到不可信网络。
- `SetupService` 为 CLI、WebUI 和初始化 API 提供同一份状态。缺少文件或 `initialized` 字段时视为未初始化；服务启动不会自动初始化。普通设置保存不能更改初始化状态。
- 扩展配置位于可选的 `env/<extension-id>/.env`，各扩展独立读取；目录或文件缺失时视为未配置，读取时不会创建它们。扩展 ID 使用小写字母、数字及连接符。
- 星核（Starcore）通过 `StarcoreManifest` 声明配置字段、所需 Core 服务、受控管理页面以及 `Channel` / `Tool` / `Skill` / `Prompt` / `Lifecycle` 能力组合，不再区分互斥的“渠道 / 工具”扩展类型（详见[星核统一架构规范](docs/starcore-architecture-s3.md)）。随包分发的 `sandbox` 星核默认未装载；在「星核 → 已装载星核」装载并启用后，向 Web 主 Agent 提供六项采用受控 `automatic` 策略（经 Core 授权与归属校验后免逐次人工审批）的沙盒能力 Tool（`sandbox_status`、`sandbox_list`、`sandbox_create`、`sandbox_inspect`、`sandbox_execute`、`sandbox_destroy`）与按需加载的 `sandbox:usage` 使用指南 Skill（暂不对 QQ 或 Lifecycle 开放）。Web Skill 按需加载流程默认开启，可在「配置 → 主 Agent 设置」持久启停，或通过进程环境变量 / 根 `.env` 的 `STARDUST_WEB_SKILL_FLOW=0|1` 显式覆盖。安装、星核启停及各 Tool / Skill / Prompt 独立启用状态保存在 `data/extensions.json`（`schemaVersion: 2`，自动从旧版迁移并保留备份 `extensions.v1.backup.json`）；旧独立 `send-message` 状态自动折叠迁移到 QQ 星核，已有明确 Tool 设置优先。保存配置时才创建扩展目录；禁用保留配置，卸载时可选择删除或保留。项目只加载随项目提供并已安装的可信星核。
- 人物数据使用现有 `data/conversations.sqlite` 的独立表，`ConversationService.people` 提供服务端仓储；「人物与群组」页面使用控制会话，没有模型上下文注入。每个身份键包含平台、平台应用/账号命名空间、身份类型、明确的账号或空间作用域及外部标识。QQ 使用服务端配置的 Bot AppID 作为 `accountId`，私聊与群成员使用不同身份类型，群成员身份限定于对应 Space；相同昵称或外部标识不会导致跨群、跨应用或私聊与群聊的身份合并。其他接入方也必须正确设置应用命名空间及身份作用域。
- 人物观察必须提供 UTC 观察时间与来源；记录是已观察到的关系，不构成完整成员名单或当前成员资格。`observeIdentity` 自动创建独立 provisional Person；可信服务端只有在明确确认或平台验证后才能通过 `upsertIdentity` 将新身份关联到指定人物，不会自动合并或改绑已有身份。`observeSpaceMember` 事务性写入空间、身份和成员关系；空间作用域身份仍存在时，删除空间会被拒绝。数据库使用 WAL，现有备份没有新增自动化；备份应包含一致的 SQLite 数据及 WAL 状态，不能只复制正在写入的主文件。
- QQ 在现有入站过滤、去重、限流和队列准入之后，尽力观察私聊或群消息发送者；当前 SDK 未提供可确认的群名称及群角色，也未对被 @ 成员建立观察。消息正文和完整平台事件不会写入人物表。观察通过容量为 64 的内存队列和独立 SQLite 工作线程提交，不等待、重试或阻塞模型回复；数据库繁忙、关闭或队列已满时该次观察可能丢失。关闭或断线时撤销待处理工作；`:memory:` 数据库无法与工作线程共享，因此不支持后台观察。事件时间无效时使用服务器接收时间，未来时间不会超过接收时间。
- 人物管理 API 使用分页与稳定排序，不返回平台外部标识或应用凭据；文件数据库的管理读写在有并发上限和超时的工作线程中执行。人工名称与备注独立于平台观察；手动转移、合并和拆分只改变人物归属，不删除身份、空间或成员记录。合并预览绑定当前人物及身份快照，每次批量操作最多涉及 100 个身份；合并来源保留并标记为已合并。未发生后续冲突时可以恢复合并，恢复不会回滚平台观察。资料和身份归属采用版本检查，变更与不可修改的审计记录在同一事务提交。备注与历史不注入 Agent。观察数据是最终一致的，列表可能在翻页期间发生变化，也不代表完整或实时成员名单。
- 本阶段不建立群设置或机器人判断状态；未来需要时分别以 Space 和 Membership 的内部 ID 引用独立表，群内角色不授予 Stardust 管理权限。
- QQ 扩展的 AppID 和 AppSecret 分别保存在 `env/qq-bot/.env`，敏感字段不会回传浏览器。QQ 扩展仅处理私聊文本和群聊 @文本，过滤重复事件、近期回复的回声及平台标记为机器人的发送者；处理队列最多 20 条，串行处理，每个会话每分钟最多接收 5 条。SDK 对部分事件不提供可靠的发送者机器人标记，无法完全识别所有其他机器人。消息由现有模型服务处理，尚无 Agent Runtime。
- 提供 `GET /api/health` 以及首次初始化用的状态和提交接口；页面没有伪造 Agent、记忆和模型数据。

## 目录

```text
apps/server/src/    TypeScript HTTP Server 和健康检查接口
apps/server/src/extensions/  随项目提供的渠道扩展
apps/web/src/       TypeScript 前端、CSS 和 HTML
scripts/            构建辅助脚本
tests/              HTTP 行为测试
```

## 架构与演进路线

- 统一星核架构（Manifest、生命周期世代、Capability Registry、Core Service Broker、`ToolInvocationContext`、通用 `required` / `automatic` Tool 审批契约、`Prompt` 能力与 S3.1 / S3.2 Sandbox 星核自主执行接入规范）见 [星核统一架构规范](docs/starcore-architecture-s3.md)。
- Web 与 QQ 由统一主 Agent 加载有效短期上下文、长期经历和 Memory。Core 的来源及作用域见 [星核上下文](docs/starcore-context.md)。定期反思、人工纠正与追溯，以及可选 Embedding、混合检索和索引管理见 [Memory M2](docs/memory-m2.md)。

Git 的 `add / commit / push` 由项目拥有者自行执行。

