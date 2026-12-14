# 模型能力与配置

`ModelService` 提供 OpenAI-compatible Chat Completion 和 Embedding。普通对话和 Tool 回合使用 `[model]` 的模型。上下文综合、记忆反思和派生内容使用各自配置的模型 ID，并继续复用对话 Provider。Embedding 使用 `[embedding]` 指定的模型和 Provider，可与以上调用独立配置。

## Embedding 配置

在 WebUI 的「模型服务 → 当前配置 → Embedding 模型」选择 **Embedding Provider**。选择「复用对话模型服务」会显示当前 API Base URL 并复用对话密钥。选择「自定义兼容服务」可填写独立的 **Embedding API Base URL** 和可选 **Embedding API Key**。两种方式都支持分别设置模型 ID、请求超时、每批最多文本数和指定向量维度。维度留空使用服务端默认值。只有服务支持 `dimensions` 参数时才指定它。可在「模型服务 → 连接测试」执行 **测试 Embedding 连接**，界面显示成功状态、实际维度和耗时，或脱敏的 Provider 诊断。测试只提交固定示例 `Stardust embedding connection check.`，可能产生费用。

勾选并保存「允许向此 Provider 发送记忆和检索文本」后，后台可以提交有效记忆正文，语义检索可以提交当前消息和有界的会话话题线索。Stardust 清理已知模型密钥和常见的凭据文本格式。Provider 收到查询或正文，属于私人数据接收方。需要在保存前核对地址和服务商的数据处理方式。如果对话 Provider 地址改变，使用复用模式的 Embedding 会暂停实际请求，直到对新地址重新授权。关闭授权会暂停实际文本请求，使用固定示例的手动测试仍可运行。

可选的 `[embedding]` 表支持以下字段。缺少表时，现有启动、对话和 Memory 本地检索继续可用。

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `enabled` | `false` | 允许向已授权地址提交真实文本 |
| `providerId` | `shared` | `shared` 复用 `[model].baseUrl` 与对话密钥，`custom` 使用独立地址及密钥 |
| `baseUrl` | 空 | 自定义兼容服务的 API Base URL，例如 `https://example.com/v1` |
| `modelId` | 空 | Embedding 模型 ID |
| `timeoutMs` | `10000` | 单次请求上限，范围 1000–120000 毫秒（未显式配置 `[embedding].timeoutMs` 的新建或旧配置自动使用 10000ms 默认值；用户已显式保存的自定义 `timeoutMs` 原样保留，且超时参数调整不改变向量索引身份摘要、不触发无意义重建） |
| `batchSize` | `16` | 单个请求最多提交 1–64 条文本 |
| `dimensions` | 省略 | 可选的请求维度，范围 1–8192 |
| `authorizedBaseUrl` | 空 | 保存授权时记录的有效 API Base URL，实际请求要求它仍与当前 Provider 一致 |

根目录 `.env` 的 `STARDUST_MODEL_API_KEY` 用于对话和复用模式。`STARDUST_EMBEDDING_API_KEY` 用于自定义模式。都沿用进程环境变量优先级，配置和读取接口只展示密钥来源及是否已配置。自定义模式更换地址时，应填写新密钥或清除旧文件密钥。API Base URL 支持 HTTPS 或本机 HTTP。配置与连接测试使用现有 `/api/v1/model` 访问限制和初始化检查。

## ModelService 接口与协议

- `getEmbeddingProfile()` 返回授权后可用的 Profile，包含 Provider、模型 ID、指定维度、超时、批量上限和身份摘要。摘要绑定协议、Provider、规范化请求地址、模型 ID 和指定维度。密钥更新保留向量身份。实际维度由调用结果报告，Memory 索引额外锁定实际维度和文本规范版本。
- `sanitizeEmbeddingText(text)` 清理实际业务输入中的已知对话和 Embedding 密钥与常见凭据格式。业务调用方应选取本模块所需文本，再按最终发出的文本记录指纹。`embed()` 拒绝仍需清理的正文，不能把整份系统提示、上下文或 Tool 参数交给它。
- `embed(input, signal, expectedIdentity)` 接受字符串或有界字符串数组。HTTP 请求为 `POST {baseUrl}/embeddings`，沿用配置中的 API 路径，如 `/v1`。JSON 包含 `model` 和 `input`，仅显式指定时加 `dimensions`。采用普通 JSON 响应，并拒绝重定向。
- 响应按 `data[*].index` 放回输入顺序，检查数量、重复索引、索引范围和统一维度。拒绝空向量、非有限数字、Float32 溢出及转换后全零的向量。单条输入最多 16 KiB 文本，全批最多 512 KiB 文本，响应最多 16 MiB。
- 超时和取消作用于请求及响应体读取。实际文本请求的上游故障只保留受控分类、状态、退避和时长。连接测试使用现有诊断脱敏逻辑，还可显示安全的上游外部信息。运行日志保存请求类型、输入条数、返回维度、时长和错误类型。

协议与维度行为见 [OpenAI Embeddings API](https://developers.openai.com/api/reference/resources/embeddings/methods/create)。
