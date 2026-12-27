import {
  closeModal,
  inlineNotice,
  modalNotice,
  openModal,
} from "./modal-ui.js";
import {
  copyPlainText,
  createAttemptExplorer,
  createAttrTag,
  createCollapsiblePayload,
  createInitialAttemptExplorerState,
  createKvGrid,
  createStatusTag,
  createThinBar,
  type AttemptExplorerError,
  type AttemptExplorerItem,
  type AttemptExplorerState,
  type KvItem,
  type StatusTagTone,
} from "./ui-primitives.js";
import { classifyModelName, isCompactModel } from "./model-classification.js";

type MemoryKind = "global" | "person" | "relationship" | "unclassified";
const memoryKinds: Record<MemoryKind, string> = {
  global: "全局记忆", person: "人物记忆", relationship: "关系记忆", unclassified: "未分类",
};
const names = (people: { displayName: string }[]) => people.map(p => p.displayName).join("、");

type ConsolidationSettings = {
  autoConsolidate: boolean;
  consolidationIntervalHours: number;
  consolidationBatchSize: number;
  consolidationInputBudgetBytes: number;
  consolidationModelId: string;
};

type ConsolidationCycle = {
  id: string;
  status: string;
  phase: string;
  triggerKind: string;
  total: number;
  scanned: number;
  modified: number;
  unchanged: number;
  skipped: number;
  failures: number;
  splits: number;
  merges: number;
  updates: number;
  attemptCount: number;
  failedAttempts: number;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  retryAt: number | null;
};

type ConsolidationOverview = {
  settings: ConsolidationSettings;
  nextAt: number | null;
  current: ConsolidationCycle | null;
  cycles: ConsolidationCycle[];
};

type ConsolidationDetail = {
  cycle: ConsolidationCycle;
  reasons: { reason: string; count: number }[];
  skipped: { entryId: string; version: number; reason: string }[];
  attempts: { id: string; stage: string; status: string; modelId: string | null; inputBytes: number | null; error: string | null; startedAt: string }[];
};

type EntryPage = { items: MemoryEntry[]; total: number; limit: number; offset: number };
type MemorySettings = ConsolidationSettings & {
  autoReflect: boolean;
  intervalHours: number;
  modelId: string;
  prompt: string;
  stream: boolean;
  timeoutMs?: number;
  inputBudgetBytes: number;
  maxOutputTokens: number;
  loadBudgetBytes: number;
  semanticEnabled: boolean;
  candidateLimit: number;
  minimumSimilarity: number;
  queryBudgetBytes: number;
  reflectionCandidateBudgetBytes: number;
};

type IndexAvailabilityReason =
  | "ready"
  | "building_partial"
  | "degraded_available"
  | "empty_memories"
  | "semantic_disabled"
  | "model_not_configured"
  | "provider_unauthorized"
  | "not_started"
  | "building_empty"
  | "index_build_failed"
  | "config_mismatch"
  | "dimension_mismatch"
  | "database_error";

type IndexAvailability = {
  searchable: boolean;
  code: IndexAvailabilityReason;
  providerState: "not_configured" | "disabled" | "authorization_required" | "enabled" | null;
  providerId: string | null;
  modelId: string | null;
  total: number;
  indexed: number;
  pending: number;
  failed: number;
  dimensions: number | null;
  expectedDimensions: number | null;
};

type EmbeddingDiagnostic = {
  stage: "background_index" | "realtime_search";
  providerId: string | null;
  modelId: string | null;
  category: string;
  httpStatus: number | null;
  providerCode: string | null;
  providerType: string | null;
  providerMessage: string | null;
  durationMs: number | null;
  attempts: number;
  retryAt: string | null;
  recordedAt: string;
};

type IndexStatus = {
  enabled: boolean;
  providerId?: string | null;
  modelId: string | null;
  dimensions: number | null;
  total: number;
  indexed: number;
  pending: number;
  failed: number;
  state: "disabled" | "empty" | "building" | "ready" | "degraded";
  lastError: string | null;
  retryAt: number | null;
  lastDurationMs: number | null;
  availability?: IndexAvailability;
  lastDiagnostic?: EmbeddingDiagnostic | null;
  lastSearchDiagnostic?: EmbeddingDiagnostic | null;
};

type RetrievalTest = {
  query: string;
  xml: string;
  summary: {
    strategy: "empty" | "full" | "hybrid" | "fallback";
    embeddingCalled: boolean;
    modelId: string | null;
    embeddingDurationMs: number;
    durationMs: number;
    fallbackReason: string | null;
    indexAvailability?: IndexAvailability | null;
    embeddingDiagnostic?: EmbeddingDiagnostic | null;
  };
  candidates: Array<{
    id: string;
    version: number;
    content: string;
    reasons: ("person" | "semantic" | "text" | "full" | "fallback")[];
    similarity: number | null;
    kind: MemoryKind;
    subjects: { displayName: string }[];
    people: { displayName: string }[];
    rankScore: number | null;
    rank: number;
    result: "selected" | "budget" | "limit" | "duplicate";
  }>;
};

type RetrievalPeoplePage = {
  items: { id: string; displayName: string | null }[];
  offset: number;
  hasMore: boolean;
};

type MemoryPerson = {
  personId: string;
  personRef: string;
  displayName: string;
  status: string;
};

type MemoryEntry = {
  id: string;
  version: number;
  content: string;
  rawContent: string;
  status: "active" | "forgotten" | "merged" | "split" | "invalid";
  kind: MemoryKind;
  subjects: MemoryPerson[];
  origin: "reflection" | "user_corrected";
  forgottenBy: "model" | "user" | null;
  mergedIntoId: string | null;
  sourceCount: number;
  people: MemoryPerson[];
  createdAt: string;
  updatedAt: string;
};

type MemoryCycle = {
  id: string;
  triggerKind: string;
  status: string;
  startCursor: number;
  currentCursor: number;
  targetSequence: number;
  phase: string;
  batchCount: number;
  updatedImpressions: number;
  overviewUpdated: boolean;
  failures: number;
  error: string | null;
  attemptCount: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

type MemoryOverviewPayload = {
  configured: boolean;
  settings: MemorySettings;
  runtime: {
    activeEntryCount: number;
    linkedPersonCount: number;
    activeImpressionCount: number;
    lastProcessedSequence: number;
    maxSequence: number;
    pendingMessageCount: number;
    lastReflectedAt: string | null;
    nextReflectionAt: string | null;
    service: {
      state: string;
      category: string;
      failures: number;
      retryAt: string | null;
    };
  };
  loadStatus: {
    state: "empty" | "loaded" | "retrieved";
    totalBytes: number;
    loadedBytes: number;
    budgetBytes: number;
    entryCount: number;
    impressionCount: number;
    pressureRatio: number;
    warning: string | null;
  };
  memoryOverview: {
    status: "active" | "stale" | "empty";
    content: string | null;
    updatedAt: string | null;
    coverage?: { memories: number; totalMemories: number; impressions: number; totalImpressions: number } | null;
  };
  index: IndexStatus;
  entries: MemoryEntry[];
  activeKindCounts?: Record<MemoryKind, number>;
  cycles: MemoryCycle[];
};

type EntryDetailPayload = {
  entry: MemoryEntry;
  versions: Array<{
    version: number;
    content: string;
    kind: MemoryKind;
    subjects: MemoryPerson[];
    status: string;
    actor: string;
    cycleId: string | null;
    sourceCount: number;
    createdAt: string;
  }>;
  splitLineage?: {
    origins: { parentEntryId: string; parentVersion: number; initialVersion: number; actor: string }[];
    splits: { parentVersion: number; actor: string; children: { entryId: string; initialVersion: number; currentVersion: number; status: string; content: string }[] }[];
  };
  mergeLineage?: { origins: { entryId: string; version: number; content: string }[] };
  management?: {
    splitAllowed: boolean;
    splitReason: string | null;
    people: (MemoryPerson & { sourceIds: string[]; splitSubject?: boolean; splitRelated?: boolean })[];
  };
  sources: Array<{
    id: string;
    available: boolean;
    channelId: string | null;
    conversationRef: string | null;
    conversationTitle: string | null;
    conversationType: string | null;
    role: string | null;
    sender: string | null;
    senderName: string | null;
    createdAt: string | null;
    content: string | null;
  }>;
};

type AttemptErrorDiagnostic = {
  source: "stardust" | "upstream";
  category: string;
  status: number | null;
  code: string | null;
  type: string | null;
  message: string | null;
  networkCategory: string | null;
  stream: boolean;
  modelId: string | null;
  durationMs: number;
  timeoutMs?: number | null;
  cancelSource?: string | null;
  retryAfterMs: number | null;
};

type CycleDetailPayload = {
  cycle: MemoryCycle;
  attempts: Array<{
    id: string;
    attemptNumber: number;
    stage: string;
    targetPerson: { personId: string; displayName: string } | null;
    modelId: string | null;
    requestStream?: boolean | null;
    timeoutMs?: number | null;
    durationMs?: number | null;
    cancelSource?: string | null;
    status: string;
    inputBytes: number | null;
    outputBytes: number | null;
    promptText: string | null;
    inputText: string | null;
    rawOutput: string | null;
    rawOutputClipped: boolean;
    finishReason: string | null;
    outputTruncated: boolean;
    validationError: { code: string; message: string } | null;
    errorDiagnostic?: AttemptErrorDiagnostic | null;
    legacyErrorWithoutDiagnostic?: boolean;
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
  }>;
};

const SOURCE_BATCH_SIZE = 20;

const fmtNum = (n: number) => n.toLocaleString("zh-CN");
const fmtBytes = (b: number) => `${fmtNum(b)} B`;
const fmtTimeout = (ms: number) =>
  ms % 1000 === 0
    ? `${fmtNum(ms / 1000)} 秒（${fmtNum(ms)} ms）`
    : `${(ms / 1000).toFixed(1)} 秒（${fmtNum(ms)} ms）`;

function cancelSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case "timeout":
      return "请求超时自动中止（timeout）";
    case "manual_cancel":
      return "用户主动取消（manual_cancel）";
    case "service_shutdown":
      return "服务关闭中止（service_shutdown）";
    case "service_restart":
      return "服务重启恢复中止（service_restart）";
    case "config_changed":
      return "配置变更中止（config_changed）";
    case "context_cleared":
      return "清空上下文中止（context_cleared）";
    default:
      return source ?? "未记录";
  }
}
const fmtTime = (value: string | null | undefined) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "尚未执行";
const fmtShortTime = (value: string | null | undefined) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "尚未执行";
  const d = new Date(value);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtClockTime = (value: string | null | undefined) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "—";
  const d = new Date(value);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function statusLabel(status: string): string {
  switch (status) {
    case "active":
      return "有效";
    case "forgotten":
      return "已遗忘";
    case "merged":
      return "已合并";
    case "split":
      return "已拆分";
    case "superseded":
      return "历史版本";
    case "invalid":
      return "证据失效";
    case "pending":
      return "排队中";
    case "processing":
      return "执行中";
    case "done":
      return "已完成";
    case "skipped":
      return "无变更跳过";
    case "cancelled":
      return "已取消";
    case "failed":
      return "失败";
    default:
      return status;
  }
}

function entryStatusTone(status: MemoryEntry["status"]): StatusTagTone {
  if (status === "active") return "ok";
  if (status === "invalid") return "warn";
  return "neutral";
}

function cycleStatusTone(status: string): StatusTagTone {
  if (status === "failed") return "err";
  if (status === "processing" || status === "pending") return "active";
  if (status === "done") return "ok";
  return "neutral";
}

function triggerLabel(kind: string): string {
  if (kind === "manual") return "手动反思";
  if (kind === "catchup") return "离线补执行";
  return "定期反思";
}

function stageLabel(stage: string): string {
  if (stage === "synthesize") return "记忆综合";
  if (stage === "impression" || stage === "impressions") return "人物印象";
  if (stage === "overview") return "记忆概览";
  if (stage === "done") return "全部完成";
  return stage;
}

function actorLabel(actor: string): string {
  if (actor === "user") return "人工纠正";
  if (actor === "reflection") return "模型反思";
  return "系统重验";
}

function providerLabel(providerId: string | null | undefined): string {
  if (providerId === "shared" || providerId === "primary") return `复用对话模型服务 (${providerId})`;
  if (providerId === "custom") return "自定义兼容服务 (custom)";
  return providerId?.trim() ? providerId : "未记录";
}

function intervalLabel(hours: number): string {
  if (hours === 24) return "每天一次";
  if (hours === 72) return "每三天一次";
  if (hours === 168) return "每周一次";
  return `每 ${hours} 小时`;
}

function shortFailureLabel(category: string | null | undefined): string {
  if (!category) return "运行异常";
  switch (category) {
    case "AUTH_FAILED":
      return "服务商鉴权失败";
    case "UPSTREAM_FORBIDDEN":
      return "服务商拒绝访问";
    case "RATE_LIMITED":
      return "服务商速率或配额受限";
    case "MODEL_NOT_FOUND":
      return "模型不存在或无权调用";
    case "UPSTREAM_BAD_REQUEST":
      return "请求参数被服务商拒绝";
    case "UPSTREAM_PAYLOAD_TOO_LARGE":
      return "请求内容超出上限";
    case "UPSTREAM_UNAVAILABLE":
      return "上游模型服务暂不可用";
    case "UPSTREAM_ERROR":
    case "UPSTREAM_HTTP_ERROR":
      return "上游服务异常";
    case "TIMEOUT":
    case "REFLECTION_TIMEOUT":
      return "模型请求超时";
    case "NETWORK_ERROR":
    case "DNS_ERROR":
    case "TLS_ERROR":
    case "CONNECTION_REFUSED":
    case "CONNECTION_INTERRUPTED":
    case "CONNECTION_FAILED":
      return "网络连接异常";
    case "STREAM_INCOMPLETE":
      return "流式响应未完整结束";
    case "REQUEST_CANCELLED":
      return "用户主动取消";
    case "INTERRUPTED":
      return "服务关闭或重启中断";
    case "CONFIG_CHANGED":
      return "反思配置变更中止";
    case "INVALID_MEMORY_PLAN":
      return "协议校验未通过";
    case "EMBEDDING_DIMENSION_MISMATCH":
      return "向量维度不匹配";
    default:
      return category;
  }
}

function failureCategoryLabel(category: string | null | undefined): string {
  if (!category) return "未知异常";
  switch (category) {
    case "AUTH_FAILED":
      return "服务商鉴权失败（AUTH_FAILED）";
    case "UPSTREAM_FORBIDDEN":
      return "服务商拒绝访问（UPSTREAM_FORBIDDEN）";
    case "RATE_LIMITED":
      return "触发服务商速率或配额限制（RATE_LIMITED）";
    case "MODEL_NOT_FOUND":
      return "模型不存在或无权调用（MODEL_NOT_FOUND）";
    case "UPSTREAM_BAD_REQUEST":
      return "请求参数被服务商拒绝（UPSTREAM_BAD_REQUEST）";
    case "UPSTREAM_PAYLOAD_TOO_LARGE":
      return "请求内容超出服务商上限（UPSTREAM_PAYLOAD_TOO_LARGE）";
    case "UPSTREAM_UNAVAILABLE":
      return "上游模型服务暂时不可用（UPSTREAM_UNAVAILABLE）";
    case "UPSTREAM_ERROR":
      return "上游模型网关或服务内部错误（UPSTREAM_ERROR）";
    case "UPSTREAM_HTTP_ERROR":
      return "上游返回非预期 HTTP 错误（UPSTREAM_HTTP_ERROR）";
    case "TIMEOUT":
      return "请求超时（TIMEOUT）";
    case "REFLECTION_TIMEOUT":
      return "单次反思任务超时（REFLECTION_TIMEOUT）";
    case "NETWORK_ERROR":
      return "网络连接异常（NETWORK_ERROR）";
    case "DNS_ERROR":
      return "域名解析失败（DNS_ERROR）";
    case "TLS_ERROR":
      return "TLS/SSL 握手失败（TLS_ERROR）";
    case "CONNECTION_REFUSED":
      return "连接被目标地址拒绝（CONNECTION_REFUSED）";
    case "CONNECTION_INTERRUPTED":
      return "传输连接意外中断（CONNECTION_INTERRUPTED）";
    case "CONNECTION_FAILED":
      return "建立网络连接失败（CONNECTION_FAILED）";
    case "STREAM_INCOMPLETE":
      return "流式响应未完整结束即中断（STREAM_INCOMPLETE）";
    case "EMPTY_RESPONSE":
    case "EMPTY_EMBEDDING_RESPONSE":
      return `服务商返回空响应（${category}）`;
    case "INVALID_RESPONSE":
    case "INVALID_EMBEDDING_RESPONSE":
      return `服务商响应格式不符合兼容协议（${category}）`;
    case "INVALID_EMBEDDING_VECTOR":
      return "返回的向量包含非法数值或为空（INVALID_EMBEDDING_VECTOR）";
    case "EMBEDDING_DIMENSION_MISMATCH":
      return "返回的向量维度与期望维度不一致（EMBEDDING_DIMENSION_MISMATCH）";
    case "EMBEDDING_BATCH_MISMATCH":
      return "批量 Embedding 返回条数或索引不匹配（EMBEDDING_BATCH_MISMATCH）";
    case "EMBEDDING_UNSUPPORTED":
      return "接口不支持 OpenAI 兼容 Embeddings 协议（EMBEDDING_UNSUPPORTED）";
    case "EMBEDDING_CONFIG_CHANGED":
      return "请求期间 Embedding 配置已变更（EMBEDDING_CONFIG_CHANGED）";
    case "EMBEDDING_SENSITIVE_INPUT":
      return "输入触发本地敏感凭据保护，已跳过外发（EMBEDDING_SENSITIVE_INPUT）";
    case "NOT_CONFIGURED":
      return "模型服务未配置或未完成授权（NOT_CONFIGURED）";
    case "REQUEST_CANCELLED":
      return "用户主动取消（REQUEST_CANCELLED）";
    case "INTERRUPTED":
      return "服务关闭或重启中断（INTERRUPTED）";
    case "CONFIG_CHANGED":
      return "配置变更中止（CONFIG_CHANGED）";
    case "INVALID_MEMORY_PLAN":
      return "模型输出未通过记忆协议校验（INVALID_MEMORY_PLAN）";
    case "MEMORY_VERSION_CONFLICT":
      return "提交时记忆版本发生并发更新，将自动重试（MEMORY_VERSION_CONFLICT）";
    case "MEMORY_SOURCE_CHANGED":
      return "反思期间来源消息发生变更，将重新对齐（MEMORY_SOURCE_CHANGED）";
    case "MEMORY_CYCLE_CHANGED":
      return "反思周期状态已变更（MEMORY_CYCLE_CHANGED）";
    case "MEMORY_REFLECTION_HISTORY_OVER_BUDGET":
      return "单条历史消息超出反思输入预算（MEMORY_REFLECTION_HISTORY_OVER_BUDGET）";
    case "MEMORY_REFLECTION_DERIVATION_OVER_BUDGET":
      return "单条有效记忆超出概览推导预算（MEMORY_REFLECTION_DERIVATION_OVER_BUDGET）";
    case "MEMORY_REFLECTION_INPUT_OVER_BUDGET":
      return "反思输入总大小超出预算限制（MEMORY_REFLECTION_INPUT_OVER_BUDGET）";
    default:
      return `调用异常（${category}）`;
  }
}

function formatCodeAndType(code: string | null | undefined, type: string | null | undefined): string {
  if (code && type && code !== type) return `${code}（${type}）`;
  return code || type || "无";
}

function availabilityReasonLabel(av: IndexAvailability): string {
  switch (av.code) {
    case "ready":
      return "就绪";
    case "building_partial":
      return "正在构建（已有部分向量可检索）";
    case "degraded_available":
      return "部分索引异常（已建向量仍可检索）";
    case "empty_memories":
      return "等待有效记忆";
    case "semantic_disabled":
      return "记忆设置已关闭语义检索";
    case "model_not_configured":
      return "未配置 Embedding 模型";
    case "provider_unauthorized":
      return av.providerState === "authorization_required"
        ? "服务商地址已变更，需重新授权 Provider"
        : "未授权向 Embedding Provider 发送数据";
    case "not_started":
      return "尚未开始构建";
    case "building_empty":
      return "正在构建，暂无有效向量";
    case "index_build_failed":
      return "索引构建失败";
    case "config_mismatch":
      return "模型配置不匹配（待切换至当前配置重建）";
    case "dimension_mismatch":
      return av.expectedDimensions
        ? `向量维度异常（期望 ${av.expectedDimensions} 维${av.dimensions ? `，实际 ${av.dimensions} 维` : ""}）`
        : "向量维度异常";
    case "database_error":
      return "数据库异常";
  }
}

function fallbackReasonLabel(reason: string, av?: IndexAvailability | null): string {
  switch (reason) {
    case "disabled":
    case "semantic_disabled":
      return "语义检索已关闭";
    case "embedding_not_requested":
      return "本次未授权调用";
    case "empty_query":
      return "查询缺少可检索文字";
    case "insufficient_budget":
      return "组装剩余预算不足";
    case "model_not_configured":
      return "未配置 Embedding 模型";
    case "provider_unauthorized":
      return av?.providerState === "authorization_required"
        ? "服务商地址已变更，需重新授权 Provider"
        : "未授权向 Embedding Provider 发送数据";
    case "empty_memories":
      return "当前暂无有效记忆";
    case "not_started":
      return "向量索引尚未开始构建";
    case "building_empty":
      return "向量索引正在构建，暂无有效向量";
    case "index_build_failed":
      return "后台向量索引构建失败";
    case "config_mismatch":
      return "向量索引与当前模型配置不匹配";
    case "dimension_mismatch":
      return av ? availabilityReasonLabel(av) : "向量维度异常";
    case "database_error":
      return "向量索引数据库访问异常";
    case "index_unavailable":
      return "当前无可用向量索引";
    case "embedding_failed":
      return "实时 Embedding 调用失败";
    default:
      return `实时检索请求失败：${failureCategoryLabel(reason)}`;
  }
}

function renderEmbeddingDiagnosticCard(diag: EmbeddingDiagnostic, omitModelInfo = false): HTMLElement {
  const stageText = diag.stage === "background_index" ? "后台索引请求异常" : "实时检索请求异常";
  const box = el("section", "", "sd-diag-error-box");

  const head = el("div", "", "sd-diag-error-head");
  head.append(
    el("strong", `${stageText} · ${shortFailureLabel(diag.category)}`),
    el("code", diag.category, "sd-diag-error-code"),
  );
  box.append(head);

  const kv: KvItem[] = [];
  if (!omitModelInfo) {
    kv.push(
      { key: "Provider", value: providerLabel(diag.providerId) },
      { key: "模型 ID", value: diag.modelId ?? "未记录", mono: true },
    );
  }
  kv.push(
    {
      key: "HTTP 状态",
      value: diag.httpStatus !== null ? String(diag.httpStatus) : "未返回（连接阶段或超时）",
      mono: diag.httpStatus !== null,
    },
    { key: "Provider 错误码", value: formatCodeAndType(diag.providerCode, diag.providerType), mono: true },
    { key: "请求耗时", value: diag.durationMs !== null ? `${fmtNum(diag.durationMs)} ms` : "未记录", mono: true },
    {
      key: "尝试与重试",
      value: diag.retryAt
        ? `已尝试 ${fmtNum(diag.attempts)} 次 · 计划 ${fmtShortTime(diag.retryAt)} 重试`
        : diag.stage === "realtime_search"
          ? `已尝试 ${fmtNum(diag.attempts)} 次 · 实时检索不后台重试`
          : `已尝试 ${fmtNum(diag.attempts)} 次 · 已达自动重试上限`,
    },
  );
  box.append(createKvGrid(kv, { columns: 2, extraClass: "is-compact" }));

  const msgPre = el(
    "pre",
    diag.providerMessage ?? "服务商未返回可读错误说明（或因包含敏感上下文已脱敏省略）",
    "sd-diag-error-message",
  );
  box.append(msgPre);
  return box;
}

function appendKvRow(list: HTMLElement, key: string, value: string, options: { mono?: boolean; title?: string } = {}): void {
  const row = el("div", "", "sd-kv-row");
  const dt = el("dt", key);
  const dd = el("dd", value, options.mono ? "is-mono" : "");
  if (options.title) dd.title = options.title;
  row.append(dt, dd);
  list.append(row);
}

function hasIndexAnomaly(index: IndexStatus): boolean {
  const av = index.availability;
  if (av && ["database_error", "index_build_failed", "dimension_mismatch", "config_mismatch", "degraded_available"].includes(av.code)) {
    return true;
  }
  return Boolean(
    index.state === "degraded" ||
      index.failed > 0 ||
      index.lastError ||
      index.lastDiagnostic ||
      index.lastSearchDiagnostic,
  );
}

function buildCycleStageTrack(cycle: MemoryCycle): HTMLElement {
  const track = el("div", "", "sd-stage-track");
  track.setAttribute("aria-label", "反思阶段进度");

  const stages: Array<{ key: string; label: string }> = [
    { key: "synthesize", label: "记忆综合" },
    { key: "impressions", label: "人物印象" },
    { key: "overview", label: "记忆概览" },
  ];

  const phaseOrder: Record<string, number> = {
    synthesize: 0,
    impressions: 1,
    impression: 1,
    overview: 2,
    done: 3,
  };
  const activeIdx = phaseOrder[cycle.phase] ?? 0;

  stages.forEach((st, idx) => {
    let state: "done" | "active" | "err" | "pending" = "pending";
    if (cycle.phase === "done" || cycle.status === "done") {
      state = "done";
    } else if (cycle.status === "skipped") {
      state = "pending";
    } else if (idx < activeIdx) {
      state = "done";
    } else if (idx === activeIdx) {
      if (cycle.status === "failed") state = "err";
      else if (cycle.status === "processing" || cycle.status === "pending") state = "active";
      else state = "pending";
    }

    const node = el("span", "", "sd-stage-node");
    node.dataset.state = state;
    const dot = el("span", "", "sd-stage-dot");
    dot.setAttribute("aria-hidden", "true");
    node.append(dot, el("span", st.label));
    track.append(node);

    if (idx < stages.length - 1) {
      const line = el("span", "", `sd-stage-line${state === "done" ? " is-done" : ""}`);
      line.setAttribute("aria-hidden", "true");
      track.append(line);
    }
  });

  return track;
}

export function initializeMemoryUI(): void {
  const root = document.getElementById("memory-content");
  if (!root) return;

  const feedback = document.getElementById("memory-feedback")!;
  const banner = document.getElementById("memory-service-banner")!;
  const bannerTitle = document.getElementById("memory-banner-title")!;
  const bannerDesc = document.getElementById("memory-banner-desc")!;
  const runtimeOverview = document.getElementById("memory-runtime-overview")!;

  const indexBadge = document.getElementById("memory-index-badge")!;
  const indexIndexed = document.getElementById("memory-index-indexed")!;
  const indexTotal = document.getElementById("memory-index-total")!;
  const indexCaption = document.getElementById("memory-index-caption")!;
  const indexBar = document.getElementById("memory-index-bar")!;
  const indexBarFill = document.getElementById("memory-index-bar-fill")!;
  const indexStatus = document.getElementById("memory-index-status")!;
  const indexSpecs = document.getElementById("memory-index-specs")!;
  const indexDetailBtn = document.getElementById("memory-index-detail-btn") as HTMLButtonElement | null;

  const reflectionBadge = document.getElementById("memory-reflection-badge")!;
  const reflectionPending = document.getElementById("memory-reflection-pending")!;
  const reflectionStatus = document.getElementById("memory-reflection-status")!;
  const reflectionSpecs = document.getElementById("memory-reflection-specs")!;
  const reflectionDiagBtn = document.getElementById("memory-reflection-diag-btn") as HTMLButtonElement | null;
  const resumeBtn = document.getElementById("memory-service-resume") as HTMLButtonElement;

  const rebuildIndex = document.getElementById("memory-rebuild-index") as HTMLButtonElement;
  const retrieval = document.getElementById("memory-retrieval-dialog") as HTMLDialogElement;
  const retrievalForm = document.getElementById("memory-retrieval-form") as HTMLFormElement;
  const retrievalResult = document.getElementById("memory-retrieval-result")!;
  const retrievalFeedback = modalNotice(retrieval, document.getElementById("memory-retrieval-feedback")!);
  const retrievalQuery = document.getElementById("memory-retrieval-query") as HTMLTextAreaElement;
  const retrievalSubmit = retrievalForm.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const retrievalPerson = document.getElementById("memory-retrieval-person") as HTMLSelectElement;
  const retrievalPersonSearch = document.getElementById("memory-retrieval-person-search") as HTMLInputElement;
  const retrievalPersonFind = document.getElementById("memory-retrieval-person-find") as HTMLButtonElement;
  const retrievalPersonPrevious = document.getElementById("memory-retrieval-person-previous") as HTMLButtonElement;
  const retrievalPersonNext = document.getElementById("memory-retrieval-person-next") as HTMLButtonElement;
  const retrievalPersonStatus = document.getElementById("memory-retrieval-person-status")!;

  const overviewHeadRight = document.getElementById("memory-overview-head-right");
  const overviewBox = document.getElementById("memory-overview-content")!;
  const overviewUpdated = document.getElementById("memory-overview-updated")!;
  const entriesList = document.getElementById("memory-entries-list")!;
  const kindCounts = document.getElementById("memory-kind-counts")!;
  const kindFilter = document.getElementById("memory-kind-filter") as HTMLSelectElement;
  const searchForm = document.getElementById("memory-entry-search") as HTMLFormElement;
  const searchInput = document.getElementById("memory-search-query") as HTMLInputElement;
  const paging = document.getElementById("memory-entry-pages")!;
  const pageLabel = document.getElementById("memory-entry-page")!;
  const prevPage = document.getElementById("memory-entry-prev") as HTMLButtonElement;
  const nextPage = document.getElementById("memory-entry-next") as HTMLButtonElement;
  const consolidationSummary = document.getElementById("memory-consolidation-summary")!;
  const consolidationHistory = document.getElementById("memory-consolidation-history")!;
  const consolidateBtn = document.getElementById("memory-consolidate-now") as HTMLButtonElement;
  const autoConsolidate = document.getElementById("memory-auto-consolidate") as HTMLInputElement;
  const consolidationHours = document.getElementById("memory-consolidation-hours") as HTMLInputElement;
  const consolidationSize = document.getElementById("memory-consolidation-size") as HTMLInputElement;
  const consolidationBudget = document.getElementById("memory-consolidation-budget") as HTMLInputElement;
  const consolidationModel = document.getElementById("memory-consolidation-model") as HTMLInputElement;
  const filterButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-memory-filter]"));
  const cyclesSummary = document.getElementById("memory-cycles-summary")!;
  const showHistoryBtn = document.getElementById("memory-show-history") as HTMLButtonElement;
  const cyclesBar = document.getElementById("memory-cycles-bar")!;
  const cyclesList = document.getElementById("memory-cycles-list")!;

  const settingsDialog = document.getElementById("memory-settings-dialog") as HTMLDialogElement;
  const settingsForm = document.getElementById("memory-settings-form") as HTMLFormElement;
  const settingsSubmitBtn = settingsForm.querySelector<HTMLButtonElement>("button[type=submit]");
  const settingsNote = document.getElementById("memory-configured-note")!;
  const settingsFeedback = modalNotice(settingsDialog, settingsDialog.querySelector<HTMLElement>(".context-dialog-feedback")!);
  const intervalPreset = document.getElementById("memory-interval-preset") as HTMLSelectElement;
  const intervalHoursInput = document.getElementById("memory-interval-hours") as HTMLInputElement;
  const intervalCustomWrap = document.getElementById("memory-interval-custom-wrap")!;
  const modelInput = document.getElementById("memory-model") as HTMLInputElement;
  const modelList = document.getElementById("memory-model-list") as HTMLDataListElement;
  const loadModelsBtn = document.getElementById("memory-load-models") as HTMLButtonElement;

  const detailDialog = document.getElementById("memory-detail-dialog") as HTMLDialogElement;
  const detailTitle = document.getElementById("memory-detail-title")!;
  const detailSubtitle = document.getElementById("memory-detail-subtitle")!;
  const detailHeadBadge = document.getElementById("memory-detail-head-badge");
  const detailFeedback = modalNotice(detailDialog, detailDialog.querySelector<HTMLElement>(".context-dialog-feedback")!);
  const detailContent = document.getElementById("memory-detail-content")!;
  const pageFeedback = inlineNotice(feedback);

  const reflectNowBtn = document.getElementById("memory-reflect-now") as HTMLButtonElement | null;
  const refreshBtn = document.getElementById("memory-refresh") as HTMLButtonElement | null;

  let detailGeneration = 0;
  let activeDetailKind: "entry" | "cycle" | "index" | "reflection" | "consolidation" | null = null;
  let activeCycleId: string | null = null;
  const cycleExplorerStates = new Map<string, AttemptExplorerState>();
  let currentData: MemoryOverviewPayload | null = null;
  let currentFilter: "active" | "inactive" | "all" = "active";
  let entryOffset = 0;
  let entrySearch = "";
  let entryRequest = 0;
  let consolidation: ConsolidationOverview | null = null;
  let consolidationBusy = false;
  let activeConsolidationId: string | null = null;
  let showCompletedCycles = false;
  let pollTimer: number | undefined;
  let indexTimer: number | undefined;
  let indexEnabled = !rebuildIndex.disabled;
  let rebuildingIndex = false;
  let savingSettings = false;
  let loadingModels = false;
  let resumingService = false;
  let reflectingNow = false;
  const expandedEntryIds = new Set<string>();
  const auxiliaryRebuildBtns = new Set<HTMLButtonElement>();

  let retrievalRequest: AbortController | undefined;
  let retrievalPeopleRequest: AbortController | undefined;
  let retrievalPeopleToken = "";
  let retrievalPeopleSearch = "";
  let retrievalPeopleOffset = 0;
  let retrievalPeopleHasMore = false;
  const retrievalPeoplePageSize = 20;
  let loading = false;

  function setDetailHeaderBadge(label?: string, tone: StatusTagTone = "neutral"): void {
    if (!detailHeadBadge) return;
    if (!label) {
      detailHeadBadge.hidden = true;
      detailHeadBadge.textContent = "";
      return;
    }
    detailHeadBadge.hidden = false;
    detailHeadBadge.textContent = label;
    detailHeadBadge.dataset.tone = tone;
  }

  function applyDetailDialogTier(kind: "entry" | "cycle" | "index" | "reflection" | "consolidation"): void {
    detailDialog.classList.remove("sd-dialog-preview", "sd-dialog-md", "sd-dialog-wide", "is-diag-workbench");
    if (kind === "cycle") {
      detailDialog.classList.add("sd-dialog-wide", "is-diag-workbench");
    } else {
      detailDialog.classList.add("sd-dialog-preview");
    }
  }

  function beginDetail(
    title: string,
    message: string,
    kind: "entry" | "cycle" | "index" | "reflection" | "consolidation",
    generation?: number,
  ) {
    applyDetailDialogTier(kind);
    if (generation === undefined) {
      generation = ++detailGeneration;
      activeDetailKind = kind;
      if (kind !== "cycle") activeCycleId = null;
      openModal(detailDialog, {
        onClose: () => {
          detailGeneration++;
          activeDetailKind = null;
          activeCycleId = null;
          activeConsolidationId = null;
          setDetailHeaderBadge();
          auxiliaryRebuildBtns.clear();
        },
      });
      detailTitle.textContent = title;
      detailSubtitle.hidden = true;
      setDetailHeaderBadge();
      detailFeedback.reset();
      if (message) detailFeedback.show(message);
      detailContent.replaceChildren();
    }
    const notice = detailFeedback.capture();
    const active = () => notice.active() && generation === detailGeneration;
    return {
      generation,
      active,
      show: (...args: Parameters<typeof notice.show>) => {
        if (active()) notice.show(...args);
      },
    };
  }

  async function api<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(path, {
      method,
      cache: "no-store",
      signal,
      headers: method === "GET" ? {} : { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (!res.ok) {
      throw Object.assign(new Error(data.message || data.error || "请求失败，请稍后重试。"), { code: data.error });
    }
    return data;
  }

  function syncActionButtons(): void {
    rebuildIndex.disabled = rebuildingIndex || !indexEnabled;
    for (const btn of auxiliaryRebuildBtns) {
      btn.disabled = rebuildingIndex || !indexEnabled;
    }
    resumeBtn.disabled = resumingService;
    if (reflectNowBtn) reflectNowBtn.disabled = reflectingNow;
    if (settingsSubmitBtn) settingsSubmitBtn.disabled = savingSettings;
    loadModelsBtn.disabled = loadingModels;
    consolidateBtn.disabled = consolidationBusy || !consolidation || Boolean(consolidation.current);
  }

  function syncRetrievalControls(): void {
    const busy = Boolean(retrievalRequest || retrievalPeopleRequest);
    retrievalSubmit.disabled = busy;
    retrievalPerson.disabled = busy;
    retrievalPersonSearch.disabled = busy;
    retrievalPersonFind.disabled = busy;
    retrievalPersonPrevious.disabled = busy || retrievalPeopleOffset === 0;
    retrievalPersonNext.disabled = busy || !retrievalPeopleHasMore;
  }

  async function loadRetrievalPeople(search: string, offset: number): Promise<void> {
    if (!retrieval.open || retrievalPeopleRequest || retrievalRequest) return;
    const controller = (retrievalPeopleRequest = new AbortController());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    syncRetrievalControls();
    retrievalPersonStatus.textContent = "正在读取人物目录…";
    try {
      if (!retrievalPeopleToken) {
        const session = await api<{ token: string }>("/api/v1/control-session", "GET", undefined, signal);
        signal.throwIfAborted();
        retrievalPeopleToken = session.token;
      }
      const params = new URLSearchParams({
        q: search,
        limit: String(retrievalPeoplePageSize),
        offset: String(offset),
        state: "active",
      });
      const response = await fetch(`/api/v1/people?${params}`, {
        cache: "no-store",
        signal,
        headers: { "X-Stardust-Control-Token": retrievalPeopleToken },
      });
      signal.throwIfAborted();
      if (response.status === 403) retrievalPeopleToken = "";
      if (!response.ok) throw new Error("PEOPLE_UNAVAILABLE");
      const page = (await response.json()) as RetrievalPeoplePage;
      signal.throwIfAborted();
      if (!retrieval.open) return;
      const selected = retrievalPerson.selectedOptions[0];
      const options = page.items.map(
        person => new Option(`${person.displayName || "未命名人物"} · ${person.id.slice(0, 8)}`, person.id),
      );
      if (selected?.value && !page.items.some(person => person.id === selected.value)) {
        options.unshift(new Option(selected.text, selected.value));
      }
      retrievalPerson.replaceChildren(new Option("不指定", ""), ...options);
      retrievalPerson.value = selected?.value ?? "";
      retrievalPeopleSearch = search;
      retrievalPeopleOffset = page.offset;
      retrievalPeopleHasMore = page.hasMore;
      retrievalPersonStatus.textContent = page.items.length
        ? `第 ${fmtNum(page.offset / retrievalPeoplePageSize + 1)} 页`
        : search
          ? "没有符合搜索条件的人物。"
          : "此页没有可选人物。";
    } catch {
      if (!controller.signal.aborted && retrieval.open) retrievalPersonStatus.textContent = "无法读取人物目录，请重试。";
    } finally {
      if (retrievalPeopleRequest === controller) {
        retrievalPeopleRequest = undefined;
        syncRetrievalControls();
      }
    }
  }

  function setFeedback(text: string, isError = false): void {
    pageFeedback.show(text, isError ? "error" : "ok");
  }

  function syncIntervalControls(hours: number): void {
    if (hours === 24 || hours === 72 || hours === 168) {
      intervalPreset.value = String(hours);
      intervalCustomWrap.hidden = true;
      intervalHoursInput.value = String(hours);
    } else {
      intervalPreset.value = "custom";
      intervalCustomWrap.hidden = false;
      intervalHoursInput.value = String(hours);
    }
  }

  intervalPreset.addEventListener("change", () => {
    if (intervalPreset.value === "custom") {
      intervalCustomWrap.hidden = false;
      intervalHoursInput.focus();
    } else {
      intervalCustomWrap.hidden = true;
      intervalHoursInput.value = intervalPreset.value;
    }
  });

  function populateSettingsForm(data: MemoryOverviewPayload): void {
    const s = data.settings;
    const timeoutSeconds = Math.round((s.timeoutMs ?? 300_000) / 1000);
    settingsNote.textContent = data.configured
      ? `当前反思模型：${s.modelId} · 默认周期${intervalLabel(s.intervalHours)} · 超时 ${fmtNum(timeoutSeconds)} 秒`
      : "尚未配置记忆反思模型，自动与手动反思处于暂停状态。";
    (document.getElementById("memory-auto-reflect") as HTMLInputElement).checked = s.autoReflect;
    syncIntervalControls(s.intervalHours);
    autoConsolidate.checked = s.autoConsolidate ?? false;
    consolidationHours.value = String(s.consolidationIntervalHours ?? 168);
    consolidationSize.value = String(s.consolidationBatchSize ?? 8);
    consolidationBudget.value = String(s.consolidationInputBudgetBytes ?? 32_000);
    consolidationModel.value = s.consolidationModelId ?? "";
    modelInput.value = s.modelId;
    (document.getElementById("memory-stream") as HTMLInputElement).checked = s.stream;
    const timeoutInput = document.getElementById("memory-timeout") as HTMLInputElement | null;
    if (timeoutInput) timeoutInput.value = String(timeoutSeconds);
    (document.getElementById("memory-prompt") as HTMLTextAreaElement).value = s.prompt;
    (document.getElementById("memory-input-budget") as HTMLInputElement).value = String(s.inputBudgetBytes);
    (document.getElementById("memory-output-tokens") as HTMLInputElement).value = String(s.maxOutputTokens);
    (document.getElementById("memory-load-budget") as HTMLInputElement).value = String(s.loadBudgetBytes);
    (document.getElementById("memory-semantic-enabled") as HTMLInputElement).checked = s.semanticEnabled;
    (document.getElementById("memory-candidate-limit") as HTMLInputElement).value = String(s.candidateLimit);
    (document.getElementById("memory-minimum-similarity") as HTMLInputElement).value = String(s.minimumSimilarity);
    (document.getElementById("memory-query-budget") as HTMLInputElement).value = String(s.queryBudgetBytes);
    (document.getElementById("memory-reflection-candidates") as HTMLInputElement).value = String(
      s.reflectionCandidateBudgetBytes,
    );
  }

  function renderBanner(data: MemoryOverviewPayload): void {
    const svc = data.runtime.service;
    const indexErr = data.index.enabled && hasIndexAnomaly(data.index);

    if (svc.state !== "idle" && indexErr) {
      banner.hidden = false;
      banner.dataset.tone = "error";
      bannerTitle.textContent = "记忆反思与语义索引存在运行异常";
      bannerDesc.textContent = "请在下方运行状态模块查看错误摘要、详细诊断或恢复服务。";
      return;
    }
    if (svc.state !== "idle") {
      banner.hidden = false;
      const hardStop = svc.state === "auth_failed" || svc.state === "config_error" || !svc.retryAt;
      banner.dataset.tone = hardStop ? "error" : "warn";
      bannerTitle.textContent = hardStop ? "记忆反思服务已暂停" : "记忆反思服务处于退避等待";
      bannerDesc.textContent = "请在下方“记忆反思”模块查看异常摘要、任务诊断或恢复服务。";
      return;
    }
    if (!data.configured) {
      banner.hidden = false;
      banner.dataset.tone = "warn";
      bannerTitle.textContent = "尚未配置记忆反思模型";
      bannerDesc.textContent = "可在右上角“记忆设置”中指定反思模型，以启用定期反思或手动反思。";
      return;
    }
    if (indexErr) {
      banner.hidden = false;
      banner.dataset.tone = data.index.availability?.searchable === false ? "error" : "warn";
      bannerTitle.textContent = "语义索引存在运行异常";
      bannerDesc.textContent = "系统已自动降级为人物关联与文字检索，可在下方“语义索引”模块打开索引详情排查。";
      return;
    }
    banner.hidden = true;
    bannerTitle.textContent = "";
    bannerDesc.textContent = "";
  }

  function renderRuntimeOverview(data: MemoryOverviewPayload): void {
    const rt = data.runtime;
    const ls = data.loadStatus;

    const loadPrimary = `加载预算 ${fmtBytes(ls.budgetBytes)} · ${ls.pressureRatio}%`;
    const loadSecondary =
      ls.state === "retrieved"
        ? "相关性检索加载（预算非存储上限）"
        : ls.state === "loaded"
          ? "全量加载"
          : "当前无有效记忆";

    const metrics: Array<{
      label: string;
      value: string;
      primary: string;
      secondary?: string;
      barPct?: number;
    }> = [
      {
        label: "有效记忆",
        value: fmtNum(rt.activeEntryCount),
        primary: rt.activeEntryCount > 0 ? "当前有效长期认知" : "暂无有效记忆",
      },
      {
        label: "关联人物",
        value: fmtNum(rt.linkedPersonCount),
        primary: rt.linkedPersonCount > 0 ? "已建立人物关联" : "暂无关联人物",
      },
      {
        label: "有效人物印象",
        value: fmtNum(rt.activeImpressionCount),
        primary: rt.activeImpressionCount > 0 ? "已沉淀人物画像" : "暂无人物印象",
      },
      {
        label: "当前记忆大小",
        value: fmtBytes(ls.totalBytes),
        primary: loadPrimary,
        secondary: loadSecondary,
        barPct: ls.pressureRatio,
      },
    ];

    runtimeOverview.replaceChildren(
      ...metrics.map(m => {
        const card = el("div", "", "context-metric");
        card.append(el("span", m.label, "context-metric-label"), el("strong", m.value, "context-metric-value"));
        if (typeof m.barPct === "number") {
          card.append(createThinBar(m.barPct, { tone: "accent" }));
        }
        const details = el("div", "", "context-metric-details");
        details.append(el("span", m.primary, "context-metric-primary"));
        if (m.secondary) {
          details.append(el("small", m.secondary, "context-metric-secondary"));
        }
        card.append(details);
        return card;
      }),
    );
  }

  function resolveIndexBadge(index: IndexStatus): { label: string; tone: StatusTagTone } {
    const av = index.availability;
    if (av?.code === "database_error") return { label: "数据库异常", tone: "err" };
    if (!index.enabled) {
      if (av?.code === "provider_unauthorized") return { label: "未授权", tone: "warn" };
      if (av?.code === "model_not_configured") return { label: "未配置", tone: "neutral" };
      return { label: "未启用", tone: "neutral" };
    }
    if (av?.code === "index_build_failed") return { label: "构建失败", tone: "err" };
    if (av?.code === "dimension_mismatch") return { label: "维度异常", tone: "err" };
    if (av?.code === "config_mismatch") return { label: "待重建", tone: "warn" };
    if (av?.code === "degraded_available" || index.state === "degraded") return { label: "部分异常", tone: "warn" };
    if (av?.code === "building_partial" || av?.code === "building_empty" || index.state === "building") {
      return { label: "构建中", tone: "active" };
    }
    if (av?.code === "empty_memories" || av?.code === "not_started" || index.state === "empty") {
      return { label: index.total === 0 ? "等待记忆" : "待构建", tone: "neutral" };
    }
    if (index.lastError || index.lastDiagnostic || index.lastSearchDiagnostic || index.failed > 0) {
      return { label: "请求异常", tone: "warn" };
    }
    return { label: "就绪", tone: "ok" };
  }

  function buildIndexDetailBlocks(index: IndexStatus, generation: number): HTMLElement[] {
    const av = index.availability;
    const coverage = index.total ? Math.round((100 * index.indexed) / index.total) : 0;

    const summarySec = el("section", "", "memory-detail-section");
    summarySec.append(el("h3", "向量索引状态与规模"));

    const stateDesc = av
      ? availabilityReasonLabel(av)
      : { disabled: "未启用", empty: "等待有效记忆", building: "正在构建", ready: "就绪", degraded: "部分索引异常" }[
          index.state
        ];

    const kvItems: KvItem[] = [
      { key: "可用性状态", value: stateDesc },
      { key: "Provider", value: providerLabel(av?.providerId ?? index.providerId) },
      { key: "模型 ID", value: index.modelId ?? av?.modelId ?? "未配置", mono: true },
      {
        key: "向量维度",
        value: index.dimensions
          ? `${index.dimensions} 维`
          : av?.expectedDimensions
            ? `期望 ${av.expectedDimensions} 维`
            : "未记录",
        mono: true,
      },
      { key: "已索引覆盖", value: `${fmtNum(index.indexed)} / ${fmtNum(index.total)}（${coverage}%）`, mono: true },
      { key: "最近请求耗时", value: index.lastDurationMs !== null ? `${fmtNum(index.lastDurationMs)} ms` : "未记录", mono: true },
      { key: "待处理数量", value: fmtNum(index.pending), mono: true },
      {
        key: "失败数量",
        value: fmtNum(index.failed),
        mono: true,
        tone: index.failed > 0 ? "err" : undefined,
      },
    ];
    if (index.retryAt) {
      kvItems.push({ key: "下次重试时间", value: fmtTime(new Date(index.retryAt).toISOString()) });
    }
    summarySec.append(createKvGrid(kvItems, { columns: 2 }));

    const diagSec = el("section", "", "memory-detail-section");
    diagSec.append(el("h3", "Embedding 调用诊断"));
    let hasDiag = false;
    if (av?.code === "database_error") {
      hasDiag = true;
      const box = el("div", "", "sd-diag-error-box");
      const head = el("div", "", "sd-diag-error-head");
      head.append(el("strong", "数据库异常 · 无法读取或更新向量索引状态"));
      box.append(
        head,
        el("p", "当前已自动回退到人物关联与文字检索；请检查数据库迁移状态与读写权限。", "sd-diag-error-note"),
      );
      diagSec.append(box);
    } else if (av?.code === "dimension_mismatch" && !index.lastDiagnostic) {
      hasDiag = true;
      const box = el("div", "", "sd-diag-error-box");
      const head = el("div", "", "sd-diag-error-head");
      head.append(el("strong", availabilityReasonLabel(av)), el("code", "EMBEDDING_DIMENSION_MISMATCH", "sd-diag-error-code"));
      box.append(
        head,
        el("p", "请检查模型服务中的“指定向量维度”配置，或点击下方“重建语义索引”。", "sd-diag-error-note"),
      );
      diagSec.append(box);
    }
    if (index.lastDiagnostic) {
      hasDiag = true;
      diagSec.append(renderEmbeddingDiagnosticCard(index.lastDiagnostic));
    }
    if (index.lastSearchDiagnostic) {
      hasDiag = true;
      diagSec.append(renderEmbeddingDiagnosticCard(index.lastSearchDiagnostic));
    }
    if (!hasDiag) {
      diagSec.append(el("p", "当前未记录到后台索引或实时检索的协议错误。", "memory-empty-state"));
    }

    const actionsSec = el("footer", "", "sd-preview-footer");
    const modalRebuildBtn = el("button", "重建语义索引", "setup-secondary sd-btn-compact");
    modalRebuildBtn.type = "button";
    auxiliaryRebuildBtns.add(modalRebuildBtn);
    modalRebuildBtn.disabled = rebuildingIndex || !indexEnabled;
    modalRebuildBtn.addEventListener("click", () => {
      void triggerRebuildIndex(detailFeedback.capture(), generation);
    });
    const rightGroup = el("div", "", "sd-preview-footer-right");
    const openRetrievalFromDetail = el("button", "打开检索测试", "setup-secondary sd-btn-compact");
    openRetrievalFromDetail.type = "button";
    openRetrievalFromDetail.addEventListener("click", () => {
      closeModal(detailDialog);
      openModal(retrieval, { onClose: resetRetrievalDialog });
      void loadRetrievalPeople("", 0);
    });
    rightGroup.append(openRetrievalFromDetail);
    actionsSec.append(modalRebuildBtn, rightGroup);

    return [summarySec, diagSec, actionsSec];
  }

  function openIndexDetail(generation?: number): void {
    if (!currentData) return;
    const target = beginDetail("语义索引诊断", "", "index", generation);
    if (!target.active()) return;
    const idx = currentData.index;
    const badge = resolveIndexBadge(idx);
    setDetailHeaderBadge(badge.label, badge.tone);
    detailSubtitle.textContent = `已索引 ${fmtNum(idx.indexed)} / ${fmtNum(idx.total)}`;
    detailSubtitle.hidden = false;
    auxiliaryRebuildBtns.clear();
    detailContent.replaceChildren(...buildIndexDetailBlocks(idx, target.generation));
  }

  function renderIndex(index: IndexStatus): void {
    if (indexTimer !== undefined) window.clearTimeout(indexTimer);
    indexTimer = undefined;
    if (currentData) currentData.index = index;
    indexEnabled = index.enabled;
    syncActionButtons();

    const av = index.availability;
    const coverage = index.total ? Math.round((100 * index.indexed) / index.total) : 0;
    const badge = resolveIndexBadge(index);

    indexBadge.textContent = badge.label;
    indexBadge.dataset.tone = badge.tone;
    indexIndexed.textContent = fmtNum(index.indexed);
    indexTotal.textContent = fmtNum(index.total);
    indexCaption.textContent =
      index.enabled && index.total > 0 ? `覆盖率 ${coverage}%` : "已索引记忆";

    const fillPct = index.enabled && index.total > 0 ? Math.max(0, Math.min(100, coverage)) : 0;
    indexBarFill.style.width = `${fillPct}%`;
    indexBarFill.style.opacity = fillPct > 0 ? "1" : "0";
    if (badge.tone === "err") indexBar.dataset.tone = "err";
    else if (badge.tone === "warn") indexBar.dataset.tone = "warn";
    else indexBar.dataset.tone = "accent";

    delete indexStatus.dataset.tone;
    if (av?.code === "database_error") {
      indexStatus.dataset.tone = "err";
      indexStatus.textContent = "数据库异常 · 已回退为人物关联与文字检索";
    } else if (!index.enabled) {
      if (av?.code === "provider_unauthorized") indexStatus.dataset.tone = "warn";
      indexStatus.textContent = [
        "未启用",
        av ? availabilityReasonLabel(av) : "使用人物关联与文字检索",
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (hasIndexAnomaly(index)) {
      indexStatus.dataset.tone = av?.searchable === false ? "err" : "warn";
      const errCode =
        index.lastError ?? index.lastDiagnostic?.category ?? index.lastSearchDiagnostic?.category ?? null;
      indexStatus.textContent = [
        av ? availabilityReasonLabel(av) : "索引存在异常",
        errCode ? failureCategoryLabel(errCode) : null,
        index.failed > 0 ? `失败 ${fmtNum(index.failed)} 条` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (av && av.code !== "ready") {
      indexStatus.textContent = availabilityReasonLabel(av);
    } else {
      indexStatus.textContent = "";
    }

    indexSpecs.replaceChildren();
    const modelName = index.modelId ?? av?.modelId ?? "未配置";
    appendKvRow(indexSpecs, "Embedding 模型", modelName, { mono: true, title: modelName });
    appendKvRow(
      indexSpecs,
      "向量维度",
      index.dimensions
        ? fmtNum(index.dimensions)
        : av?.expectedDimensions
          ? `期望 ${fmtNum(av.expectedDimensions)}`
          : "—",
      { mono: true },
    );
    appendKvRow(
      indexSpecs,
      "最近请求",
      index.lastDurationMs !== null ? `${fmtNum(index.lastDurationMs)} ms` : "—",
      { mono: true },
    );
    if (index.enabled && index.pending > 0) {
      appendKvRow(indexSpecs, "待处理队列", `${fmtNum(index.pending)} 条`);
    }

    if (detailDialog.open && activeDetailKind === "index") {
      openIndexDetail(detailGeneration);
    }

    if (index.enabled && index.pending > 0 && typeof location !== "undefined" && location.hash === "#/model/memory") {
      indexTimer = window.setTimeout(async () => {
        if (typeof location === "undefined" || location.hash !== "#/model/memory") return;
        try {
          const data = await api<{ index: IndexStatus }>("/api/v1/memory/index");
          if (typeof location !== "undefined" && location.hash === "#/model/memory") {
            renderIndex(data.index);
            if (currentData) renderBanner(currentData);
          }
        } catch (err) {
          if (typeof location !== "undefined" && location.hash === "#/model/memory") {
            setFeedback(err instanceof Error ? err.message : "读取语义索引失败", true);
          }
        }
      }, Math.max(1200, Math.min(15_000, (index.retryAt ?? 0) - Date.now())));
    }
  }

  function resolveReflectionBadge(data: MemoryOverviewPayload): { label: string; tone: StatusTagTone } {
    const svc = data.runtime.service;
    const hasProcessing = data.cycles.some(c => c.status === "processing");
    const hasPending = data.cycles.some(c => c.status === "pending");
    if (hasProcessing) return { label: "执行中", tone: "active" };
    if (hasPending && svc.state === "idle") return { label: "排队中", tone: "active" };
    if (!data.configured) return { label: "暂停", tone: "warn" };
    if (svc.state !== "idle") {
      const hardPaused = svc.state === "auth_failed" || svc.state === "config_error" || !svc.retryAt;
      if (hardPaused) return { label: "暂停", tone: "err" };
      return { label: "退避中", tone: svc.failures >= 3 ? "err" : "warn" };
    }
    if (!data.settings.autoReflect) return { label: "自动已关", tone: "neutral" };
    if (data.cycles[0]?.status === "failed") return { label: "上次失败", tone: "warn" };
    return { label: "就绪", tone: "ok" };
  }

  function renderReflectionModule(data: MemoryOverviewPayload): void {
    const rt = data.runtime;
    const svc = rt.service;
    const badge = resolveReflectionBadge(data);

    reflectionBadge.textContent = badge.label;
    reflectionBadge.dataset.tone = badge.tone;
    reflectionPending.textContent = fmtNum(rt.pendingMessageCount);

    delete reflectionStatus.dataset.tone;
    if (svc.state !== "idle") {
      const hardPaused =
        svc.state === "auth_failed" || svc.state === "config_error" || !svc.retryAt || svc.failures >= 3;
      reflectionStatus.dataset.tone = hardPaused ? "err" : "warn";
      reflectionStatus.textContent = [
        shortFailureLabel(svc.category),
        svc.failures > 0 ? `连续 ${fmtNum(svc.failures)} 次` : null,
        svc.retryAt ? `退避至 ${fmtShortTime(svc.retryAt)}` : "自动重试已暂停",
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (!data.configured) {
      reflectionStatus.dataset.tone = "warn";
      reflectionStatus.textContent = "尚未配置反思模型，定期与手动反思均已暂停";
    } else if (data.cycles[0]?.status === "failed") {
      reflectionStatus.dataset.tone = "warn";
      reflectionStatus.textContent = `最近任务失败 · ${shortFailureLabel(data.cycles[0].error)}`;
    } else {
      reflectionStatus.textContent = "";
    }

    const period = intervalLabel(data.settings.intervalHours);
    let nextScheduleText: string;
    let nextScheduleTitle = "";
    if (!data.configured) {
      nextScheduleText = "未排期（待设模型）";
    } else if (!data.settings.autoReflect) {
      nextScheduleText = "仅手动触发";
    } else if (svc.state !== "idle" && !svc.retryAt) {
      nextScheduleText = "暂停中（恢复前不执行）";
    } else if (svc.state !== "idle" && svc.retryAt) {
      nextScheduleText = `${fmtShortTime(svc.retryAt)}（退避计划）`;
      nextScheduleTitle = `退避计划时间：${fmtTime(svc.retryAt)}（视服务恢复情况执行，非保证执行时间）`;
    } else if (rt.nextReflectionAt) {
      nextScheduleText = `${fmtShortTime(rt.nextReflectionAt)}（计划时间）`;
      nextScheduleTitle = `计划检查时间：${fmtTime(rt.nextReflectionAt)}（仅代表调度计划，按待反思消息与服务状态触发）`;
    } else {
      nextScheduleText = "等待计划初始化";
    }

    reflectionSpecs.replaceChildren();
    appendKvRow(
      reflectionSpecs,
      "反思周期",
      data.settings.autoReflect ? period : `${period}（自动已关）`,
    );
    appendKvRow(reflectionSpecs, "上次反思", fmtShortTime(rt.lastReflectedAt), {
      title: fmtTime(rt.lastReflectedAt),
    });
    appendKvRow(reflectionSpecs, "下次计划", nextScheduleText, {
      title: nextScheduleTitle || undefined,
    });

    resumeBtn.hidden = svc.state === "idle";
    syncActionButtons();
  }

  function openReflectionRuntimeSummary(): void {
    if (!currentData) return;
    const target = beginDetail("记忆反思运行诊断", "", "reflection");
    if (!target.active()) return;
    const rt = currentData.runtime;
    const svc = rt.service;
    const badge = resolveReflectionBadge(currentData);
    setDetailHeaderBadge(badge.label, badge.tone);
    detailSubtitle.textContent = `待反思消息 ${fmtNum(rt.pendingMessageCount)} 条`;
    detailSubtitle.hidden = false;

    const sec = el("section", "", "memory-detail-section");
    sec.append(
      el("h3", "调度与游标状态"),
      createKvGrid(
        [
          { key: "反思模型", value: currentData.settings.modelId || "未配置", mono: true },
          {
            key: "请求超时配置",
            value: fmtTimeout(currentData.settings.timeoutMs ?? 300_000),
            mono: true,
          },
          {
            key: "自动定期反思",
            value: currentData.settings.autoReflect ? `开启（${intervalLabel(currentData.settings.intervalHours)}）` : "已关闭",
          },
          { key: "上次反思时间", value: fmtTime(rt.lastReflectedAt) },
          {
            key: "下次计划时间",
            value: rt.nextReflectionAt ? `${fmtTime(rt.nextReflectionAt)}（计划时间）` : "无",
          },
          {
            key: "内部处理游标",
            value: `#${fmtNum(rt.lastProcessedSequence)} → 最新序号 #${fmtNum(rt.maxSequence)}`,
            mono: true,
          },
          { key: "待反思原始消息", value: `${fmtNum(rt.pendingMessageCount)} 条`, mono: true },
        ],
        { columns: 2 },
      ),
    );

    if (svc.state !== "idle") {
      const box = el("section", "", "sd-diag-error-box");
      const head = el("div", "", "sd-diag-error-head");
      head.append(
        el("strong", shortFailureLabel(svc.category)),
        el("code", svc.category || svc.state, "sd-diag-error-code"),
      );
      box.append(
        head,
        createKvGrid(
          [
            { key: "服务状态", value: svc.state, mono: true },
            { key: "连续失败次数", value: `${fmtNum(svc.failures)} 次`, mono: true },
            {
              key: "重试安排",
              value: svc.retryAt ? fmtTime(svc.retryAt) : "已暂停自动重试，需检查配置后手动恢复服务",
            },
          ],
          { columns: 2, extraClass: "is-compact" },
        ),
      );
      sec.append(box);
    } else {
      sec.append(el("p", "当前暂无历史反思周期记录。触发“手动反思”或等待定期反思执行后可查看调用明细。", "memory-empty-state"));
    }
    detailContent.replaceChildren(sec);
  }

  function renderMemoryOverview(data: MemoryOverviewPayload): void {
    const ov = data.memoryOverview;
    if (overviewHeadRight) {
      overviewHeadRight.querySelectorAll(".sd-tag").forEach(n => n.remove());
    }
    overviewBox.replaceChildren();

    if (ov.status === "active" && ov.content) {
      overviewUpdated.textContent = ov.updatedAt ? `最后更新：${fmtTime(ov.updatedAt)}` : "";
      const prose = el("div", ov.content, "memory-overview-prose");
      overviewBox.append(prose);
      const coverage = ov.coverage;
      if (coverage && (coverage.memories < coverage.totalMemories || coverage.impressions < coverage.totalImpressions)) {
        overviewBox.append(
          el(
            "p",
            `覆盖范围：${coverage.memories}/${coverage.totalMemories} 条记忆 · ${coverage.impressions}/${coverage.totalImpressions} 份人物印象`,
            "memory-overview-coverage",
          ),
        );
      }
      return;
    }

    overviewUpdated.textContent = "";
    if (ov.status === "stale") {
      overviewHeadRight?.append(createStatusTag("待更新", "warn"));
      overviewBox.append(
        el(
          "p",
          "相关记忆已变更，原概览已停止展示，将在后续反思或手动整理时重新生成。",
          "memory-empty-state is-stale",
        ),
      );
      return;
    }

    overviewHeadRight?.append(createStatusTag("未生成", "neutral"));
    overviewBox.append(
      el("p", "尚未生成记忆概览，完成首次记忆反思后将在此呈现长期认知摘要。", "memory-empty-state"),
    );
  }

  function renderEntries(filtered: MemoryEntry[]): void {

    for (const btn of filterButtons) {
      const mode = btn.dataset.memoryFilter;
      btn.setAttribute("aria-pressed", String(mode === currentFilter));
    }

    if (!filtered.length) {
      const emptyMsg =
        currentFilter === "active"
          ? "当前还没有有效记忆。星尘会在定期反思或手动整理后将值得保留的认知沉淀于此。"
          : "没有已遗忘、已合并或失效的记忆记录。";
      entriesList.replaceChildren(el("p", emptyMsg, "memory-empty-state"));
      return;
    }

    entriesList.replaceChildren(
      ...filtered.map(entry => {
        // Non-interactive outer container (<article>) prevents invalid nested <button> markup while supporting full-row click & keyboard buttons
        const card = el("article", "", "memory-entry-card");
        card.dataset.entryId = entry.id;
        card.addEventListener("click", (ev: Event) => {
          const target = ev.target instanceof Element ? ev.target : null;
          if (target?.closest(".memory-expand-toggle")) return;
          void openEntryDetail(entry.id);
        });

        const isLong = entry.content.length > 220 || entry.content.split("\n").length > 4;
        const isExpanded = expandedEntryIds.has(entry.id);

        const bodyWrap = el("div", "", "memory-entry-body-wrap");
        const triggerBtn = el("button", "", "memory-entry-trigger");
        triggerBtn.type = "button";
        const body = el(
          "p",
          entry.content,
          `memory-entry-text${isLong && !isExpanded ? " is-clamped" : ""}`,
        );
        triggerBtn.append(body);
        triggerBtn.addEventListener("click", (ev: Event) => {
          ev.stopPropagation?.();
          void openEntryDetail(entry.id);
        });
        bodyWrap.append(triggerBtn);

        if (isLong) {
          const expandToggle = el("button", isExpanded ? "收起正文" : "展开全文", "memory-expand-toggle");
          expandToggle.type = "button";
          expandToggle.setAttribute("aria-expanded", String(isExpanded));
          expandToggle.addEventListener("click", (ev: Event) => {
            ev.stopPropagation?.();
            ev.preventDefault?.();
            const next = !expandedEntryIds.has(entry.id);
            if (next) expandedEntryIds.add(entry.id);
            else expandedEntryIds.delete(entry.id);
            if (next) body.classList.remove("is-clamped");
            else body.classList.add("is-clamped");
            expandToggle.setAttribute("aria-expanded", String(next));
            expandToggle.textContent = next ? "收起正文" : "展开全文";
          });
          bodyWrap.append(expandToggle);
        }

        const meta = el("div", "", "memory-entry-meta");
        const left = el("div", "", "memory-entry-tags");
        left.append(createStatusTag(statusLabel(entry.status), entryStatusTone(entry.status)));
        if (entry.origin === "user_corrected") {
          left.append(createAttrTag("人工纠正"));
        }
        left.append(createAttrTag(memoryKinds[entry.kind ?? "unclassified"]));
        if (entry.subjects?.length) left.append(createAttrTag("主体 · " + names(entry.subjects)));

        const right = el(
          "small",
          `v${entry.version} · ${entry.sourceCount} 条来源 · ${fmtTime(entry.updatedAt)}`,
          "memory-entry-time",
        );
        meta.append(left, right);
        card.append(bodyWrap, meta);
        return card;
      }),
    );
  }

  function renderCycles(data: MemoryOverviewPayload): void {
    const activeOrFailed = data.cycles.filter(c => ["pending", "processing", "failed"].includes(c.status));
    const history = data.cycles.filter(c => ["done", "skipped", "cancelled"].includes(c.status));

    showHistoryBtn.hidden = history.length === 0;
    showHistoryBtn.textContent = showCompletedCycles ? "收起历史任务" : `查看历史任务 (${history.length})`;

    if (activeOrFailed.some(c => c.status === "processing" || c.status === "pending")) {
      cyclesSummary.textContent = "正在执行记忆反思任务…";
      cyclesBar.dataset.state = "active";
    } else if (activeOrFailed.some(c => c.status === "failed")) {
      cyclesSummary.textContent = `存在 ${activeOrFailed.filter(c => c.status === "failed").length} 项异常反思任务，点击可查看诊断或重试`;
      cyclesBar.dataset.state = "error";
    } else {
      cyclesSummary.textContent = "当前没有进行中或异常的反思任务";
      cyclesBar.dataset.state = "idle";
    }

    const visible = showCompletedCycles ? [...activeOrFailed, ...history] : activeOrFailed;
    cyclesList.hidden = visible.length === 0;
    cyclesList.replaceChildren(
      ...visible.map(cycle => {
        const row = el("button", "", "context-job-row memory-cycle-row");
        row.type = "button";
        row.dataset.cycleId = cycle.id;
        row.addEventListener("click", () => {
          void openCycleDetail(cycle.id);
        });

        const main = el("div", "", "context-job-main");
        const top = el("div", "", "context-job-top");
        top.append(
          createAttrTag(triggerLabel(cycle.triggerKind)),
          el("strong", stageLabel(cycle.phase)),
        );
        const detail = el(
          "span",
          `批次 ${cycle.batchCount} · 更新印象 ${cycle.updatedImpressions} · 调用 ${cycle.attemptCount} 次`,
          "context-job-meta",
        );
        main.append(top, detail);
        if (cycle.error) {
          main.append(el("span", failureCategoryLabel(cycle.error), "context-error"));
        }

        const right = el("div", "", "context-job-right");
        right.append(
          el("small", fmtShortTime(cycle.finishedAt ?? cycle.createdAt), "context-job-time"),
          createStatusTag(statusLabel(cycle.status), cycleStatusTone(cycle.status)),
        );
        row.append(main, right);
        return row;
      }),
    );
  }

  async function refreshEntries(): Promise<void> {
    const request = ++entryRequest;
    const offset = entryOffset;
    const params = new URLSearchParams({
      status: currentFilter, limit: "25", offset: String(offset), q: entrySearch,
    });
    if (kindFilter.value) params.set("kind", kindFilter.value);
    entriesList.setAttribute("aria-busy", "true");
    prevPage.disabled = nextPage.disabled = true;
    try {
      const page = await api<EntryPage>(`/api/v1/memory/entries?${params}`);
      if (request !== entryRequest) return;
      if (offset > 0 && offset >= page.total) {
        entryOffset = Math.max(0, Math.ceil(page.total / 25) - 1) * 25;
        return refreshEntries();
      }
      renderEntries(page.items);
      paging.hidden = page.total <= 25;
      pageLabel.textContent = `第 ${Math.floor(offset / 25) + 1} / ${Math.ceil(page.total / 25)} 页 · ${fmtNum(page.total)} 条`;
      prevPage.disabled = offset === 0;
      nextPage.disabled = offset + page.items.length >= page.total;
    } catch (err) {
      if (request === entryRequest) {
        paging.hidden = true;
        entriesList.replaceChildren(el("p", err instanceof Error ? err.message : "读取记忆列表失败", "memory-empty-state"));
      }
    } finally {
      if (request === entryRequest) entriesList.removeAttribute("aria-busy");
    }
  }

  function renderKindCounts(counts: Record<MemoryKind, number> | undefined): void {
    const icons = { global: "◎", person: "○", relationship: "◇", unclassified: "□" };
    kindCounts.replaceChildren(...Object.entries(memoryKinds).map(([key, label]) => {
      const kind = key as MemoryKind;
      const card = el("div", "", "memory-kind-count");
      const icon = el("span", icons[kind]);
      icon.setAttribute("aria-hidden", "true");
      card.append(icon, el("span", label), el("strong", counts ? fmtNum(counts[kind]) : "—"));
      return card;
    }));
  }

  function consolidationFields(cycle: ConsolidationCycle): KvItem[] {
    return [
      { key: "固定范围", value: fmtNum(cycle.total) },
      { key: "已扫描", value: fmtNum(cycle.scanned) },
      { key: "拆分 / 合并 / 更新", value: [cycle.splits, cycle.merges, cycle.updates].map(fmtNum).join(" / ") },
      { key: "无修改 / 跳过", value: [cycle.unchanged, cycle.skipped].map(fmtNum).join(" / ") },
      { key: "失败的模型尝试", value: fmtNum(cycle.failedAttempts) },
      { key: "模型尝试", value: fmtNum(cycle.attemptCount) },
    ];
  }

  function renderConsolidation(data: ConsolidationOverview): void {
    consolidation = data;
    const last = data.cycles.find(c => c.startedAt);
    consolidationSummary.replaceChildren(...[
      ["整理状态", data.current ? statusLabel(data.current.status) : "空闲"],
      ["自动整理", data.settings.autoConsolidate ? "已开启" : "已关闭"],
      ["执行周期", intervalLabel(data.settings.consolidationIntervalHours)],
      ["最近执行", fmtTime(last?.startedAt)],
      ["下次计划", data.nextAt === null ? "未计划" : fmtTime(new Date(data.nextAt).toISOString())],
    ].flatMap(([label, value]) => [el("dt", label), el("dd", value)]));
    const cycles = data.cycles.filter(c => c.id !== data.current?.id);
    if (data.current) cycles.unshift(data.current);
    consolidationHistory.replaceChildren(...cycles.map(cycle => {
      const row = el("article", "", "memory-entry-card");
      const header = el("div", "", "memory-entry-meta");
      const button = el("button", "查看整理诊断", "context-text-btn");
      button.type = "button";
      button.addEventListener("click", () => void openConsolidationDetail(cycle.id));
      const trigger = cycle.triggerKind === "manual" ? "手动整理" : cycle.triggerKind === "catchup" ? "离线补执行" : "定期整理";
      header.append(el("strong", `${trigger} · ${fmtTime(cycle.createdAt)}`),
        createStatusTag(statusLabel(cycle.status), cycleStatusTone(cycle.status)), button);
      row.append(header, createKvGrid(consolidationFields(cycle)));
      if (cycle.error) row.append(el("p", cycle.error, "context-note"));
      return row;
    }));
    if (!cycles.length) consolidationHistory.append(el("p", "暂无整理周期。", "memory-empty-state"));
    syncActionButtons();
  }

  async function refreshConsolidation(): Promise<void> {
    try {
      renderConsolidation(await api<ConsolidationOverview>("/api/v1/memory/consolidation"));
    } catch (err) {
      consolidation = null;
      consolidationSummary.replaceChildren(el("dt", "整理状态"), el("dd", err instanceof Error ? err.message : "读取失败"));
      syncActionButtons();
    }
  }

  async function openConsolidationDetail(id: string, generation?: number): Promise<void> {
    const target = beginDetail("记忆整理诊断", "正在读取整理周期…", "consolidation", generation);
    activeConsolidationId = id;
    const path = `/api/v1/memory/consolidation/cycles/${encodeURIComponent(id)}`;
    try {
      const { cycle, reasons, skipped, attempts } = await api<ConsolidationDetail>(path);
      if (!target.active()) return;
      if (generation === undefined) target.show("");
      setDetailHeaderBadge(statusLabel(cycle.status), cycleStatusTone(cycle.status));
      const panel = el("div", "", "memory-detail-section");
      panel.append(createKvGrid(consolidationFields(cycle)));
      if (cycle.error) panel.append(el("p", cycle.error, "context-note"));
      if (cycle.status === "failed") {
        panel.append(el("p", "已成功提交的批次仍然生效。恢复将从未完成的进度继续。", "context-note"));
        const retry = el("button", "恢复整理", "setup-secondary sd-btn-compact");
        retry.type = "button";
        retry.disabled = consolidationBusy || Boolean(consolidation?.current);
        retry.addEventListener("click", async () => {
          consolidationBusy = true;
          retry.disabled = true;
          syncActionButtons();
          try {
            await api(path + "/retry", "POST", {});
            await refresh(true);
            if (target.active()) await openConsolidationDetail(id, target.generation);
          } catch (err) {
            target.show(err instanceof Error ? err.message : "恢复整理失败", "error");
          } finally {
            consolidationBusy = false;
            retry.disabled = Boolean(consolidation?.current);
            syncActionButtons();
          }
        });
        panel.append(retry);
      }
      const reasonLabel = (reason: string) => ({
        INPUT_BUDGET: "输入预算不足", PROTECTED: "人工保护", EVIDENCE_INVALID: "证据不可用", EVIDENCE_LIMIT: "证据数量超限",
        VERSION_CHANGED: "版本已变化", INACTIVE: "记忆已失效",
      } as Record<string, string>)[reason] ?? reason;
      if (reasons.length) {
        panel.append(el("h3", "处理原因"), ...reasons.map(r => el("p", `${reasonLabel(r.reason)} · ${fmtNum(r.count)} 条`, "context-note")));
      }
      if (skipped.length) {
        const list = el("details", "", "sd-preview-disclosure");
        list.append(el("summary", "已跳过的记忆"));
        for (const item of skipped) {
          const button = el("button", `${item.entryId.slice(0, 8)} · v${item.version} · ${reasonLabel(item.reason)}`, "context-text-btn");
          button.type = "button";
          button.addEventListener("click", () => void openEntryDetail(item.entryId));
          list.append(button);
        }
        panel.append(list);
      }
      if (attempts.length) {
        const list = el("details", "", "sd-preview-disclosure");
        list.append(el("summary", `最近模型尝试 · ${fmtNum(attempts.length)} 条`));
        for (const attempt of attempts) {
          const row = el("p", [fmtShortTime(attempt.startedAt), attempt.stage, statusLabel(attempt.status),
            attempt.modelId, typeof attempt.inputBytes === "number" ? fmtBytes(attempt.inputBytes) : null,
            attempt.error].filter(Boolean).join(" · "), "context-note");
          list.append(row);
        }
        panel.append(list);
      }
      detailContent.replaceChildren(panel);
    } catch (err) {
      if (generation === undefined) target.show(err instanceof Error ? err.message : "读取整理诊断失败", "error");
    }
  }

  consolidateBtn.addEventListener("click", async () => {
    if (consolidationBusy || !consolidation || consolidation.current) return;
    if (!window.confirm("整理可能修改已有记忆并产生模型调用。调用次数取决于实际扫描范围、输入预算、跳过情况和派生刷新。启动整理？")) return;
    consolidationBusy = true;
    syncActionButtons();
    try {
      await api("/api/v1/memory/consolidate", "POST", {});
      setFeedback("已启动记忆整理。");
      await refresh(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "启动整理失败", true);
      await refreshConsolidation();
    } finally {
      consolidationBusy = false;
      syncActionButtons();
    }
  });

  async function refresh(silent = false): Promise<void> {
    if (loading) return;
    loading = true;
    if (refreshBtn && !silent) refreshBtn.disabled = true;
    try {
      const data = await api<MemoryOverviewPayload>("/api/v1/memory?includeEntries=false");
      currentData = data;
      renderBanner(data);
      renderRuntimeOverview(data);
      renderIndex(data.index);
      renderReflectionModule(data);
      renderMemoryOverview(data);
      renderKindCounts(data.activeKindCounts);
      renderCycles(data);
      await Promise.all([refreshEntries(), refreshConsolidation()]);
      if (!silent) setFeedback("");

      if (detailDialog.open && activeDetailKind === "cycle" && activeCycleId) {
        void openCycleDetail(activeCycleId, detailGeneration, true);
      }

      if (detailDialog.open && activeDetailKind === "consolidation" && activeConsolidationId) {
        void openConsolidationDetail(activeConsolidationId, detailGeneration);
      }

      const hasRunning = Boolean(consolidation?.current) || data.cycles.some(c => c.status === "pending" || c.status === "processing");
      if (pollTimer) {
        window.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (hasRunning && location.hash === "#/model/memory") {
        pollTimer = window.setTimeout(() => {
          void refresh(true);
        }, 1200);
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "读取记忆状态失败", true);
    } finally {
      loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
      syncActionButtons();
    }
  }

  function classificationEditor(kind: MemoryKind, people: MemoryPerson[], subjects: MemoryPerson[] = [], related: MemoryPerson[] = []) {
    const body = el("div", "", "memory-classification-editor");
    const field = el("label", "分类", "context-field");
    const select = el("select");
    for (const [value, label] of Object.entries(memoryKinds)) select.append(new Option(label, value));
    select.value = kind;
    field.append(select);
    const selection = (label: string, selected: MemoryPerson[]) => {
      const group = el("fieldset", "", "memory-editor-options");
      group.append(el("legend", label));
      const checks = people.map(person => {
        const check = el("input");
        check.type = "checkbox";
        check.value = person.personRef;
        check.checked = selected.some(p => p.personRef === person.personRef);
        const row = el("label", "", "model-check");
        row.append(check, document.createTextNode(person.displayName));
        group.append(row);
        return { check, row };
      });
      if (!people.length) group.append(el("span", "此版本没有可授权的人物。", "context-note"));
      return { group, checks };
    };
    const subject = selection("可信主体", subjects);
    const relation = selection("普通关联人物", related);
    const sync = (subjectAllowed: (ref: string) => boolean, relatedAllowed: (ref: string) => boolean) => {
      subject.group.hidden = select.value === "global" || select.value === "unclassified";
      for (const { check, row } of subject.checks) {
        row.hidden = !subjectAllowed(check.value);
        check.disabled = row.hidden || subject.group.hidden;
        if (check.disabled) check.checked = false;
      }
      for (const { check, row } of relation.checks) {
        row.hidden = !relatedAllowed(check.value);
        check.disabled = row.hidden;
        if (check.disabled) check.checked = false;
      }
    };
    const values = () => ({
      kind: select.value as MemoryKind,
      subjects: subject.checks.filter(({ check }) => check.checked && !check.disabled).map(({ check }) => check.value),
      people: relation.checks.filter(({ check }) => check.checked && !check.disabled).map(({ check }) => check.value),
    });
    body.append(field, subject.group, relation.group);
    return { body, select, sync, values };
  }

  function validSubjects(kind: MemoryKind, count: number): boolean {
    if (kind === "person") return count === 1;
    if (kind === "relationship") return count >= 2;
    return count === 0;
  }

  function openSplitEditor(detail: EntryDetailPayload): void {
    const { entry, sources, management } = detail;
    if (!management?.splitAllowed) return;
    const dialog = el("dialog", "", "context-dialog sd-dialog-preview");
    dialog.setAttribute("aria-label", "拆分记忆");
    dialog.id = "memory-split-dialog";
    const head = el("header", "", "context-dialog-head");
    const close = el("button", "关闭", "setup-secondary");
    close.type = "button";
    close.addEventListener("click", () => closeModal(dialog));
    head.append(el("h2", "拆分记忆"), close);
    const feedbackNode = el("p", "", "context-dialog-feedback");
    feedbackNode.setAttribute("role", "status");
    const body = el("div", "", "context-dialog-body memory-split-body");
    const form = el("form", "", "memory-split-form");
    const evidence = sources.filter(source => source.available);
    const evidenceList = el("details", "", "sd-preview-disclosure");
    evidenceList.append(el("summary", `父版本有效证据 · ${evidence.length} 条`));
    evidence.forEach((source, index) => evidenceList.append(el("p",
      `${index + 1}. ${source.senderName || source.sender || "发言者"} · ${source.content ?? ""}`, "sd-source-body")));
    body.append(el("p", `父记忆 · v${entry.version}`, "context-note"), el("p", entry.content, "sd-preview-prose"),
      evidenceList, el("p", "编辑 2–8 条子记忆。它们必须共同覆盖父版本的有效证据，同一条证据可以分配给多个子记忆。拆分后父记忆退出有效集合，历史和谱系继续保留。", "context-note"), form);
    const editors = el("div", "", "memory-split-editors");
    const controls = el("div", "", "sd-preview-footer-right");
    const add = el("button", "添加子记忆", "setup-secondary sd-btn-compact");
    add.type = "button";
    const preview = el("button", "预览拆分", "setup-primary sd-btn-compact");
    preview.type = "submit";
    controls.append(add, preview);
    form.append(editors, controls);
    const previewPanel = el("div", "", "memory-split-editors");
    previewPanel.hidden = true;
    body.append(previewPanel);
    dialog.append(head, feedbackNode, body);
    document.body.append(dialog);
    openModal(dialog, { onClose: () => dialog.remove() });
    const notice = modalNotice(dialog, feedbackNode).capture();

    const children: { node: HTMLElement; title: HTMLElement; remove: HTMLButtonElement; read: () => {
      content: string; sources: string[]; kind: MemoryKind; subjects: string[]; people: string[];
    } }[] = [];
    const syncChildren = () => {
      add.disabled = children.length >= 8;
      children.forEach((child, index) => {
        child.title.textContent = `子记忆 ${index + 1}`;
        child.remove.disabled = children.length <= 2;
      });
    };
    const addChild = () => {
      const node = el("section", "", "memory-split-child");
      const title = el("h3");
      const label = el("label", "子记忆正文", "context-field");
      const content = el("textarea");
      content.required = true;
      content.rows = 3;
      content.maxLength = 4000;
      label.append(content);
      const classification = classificationEditor("unclassified", management.people);
      const sourceGroup = el("details", "", "sd-preview-disclosure");
      sourceGroup.append(el("summary", "分配证据"));
      const checks = evidence.map((source, index) => {
        const check = el("input");
        check.type = "checkbox";
        check.value = source.id;
        const row = el("label", "", "model-check memory-evidence-choice");
        row.append(check, el("span", `${index + 1}. ${source.senderName || source.sender || "发言者"} · ${source.content ?? ""}`));
        sourceGroup.append(row);
        return check;
      });
      const selectedSources = () => checks.filter(c => c.checked).map(c => c.value);
      const syncPeople = () => {
        const ids = new Set(selectedSources());
        const allowed = (ref: string, role: "splitSubject" | "splitRelated") => management.people.some(
          person => person.personRef === ref && person[role] !== false && person.sourceIds.some(id => ids.has(id)));
        classification.sync(ref => allowed(ref, "splitSubject"), ref => allowed(ref, "splitRelated"));
      };
      sourceGroup.addEventListener("change", syncPeople);
      classification.select.addEventListener("change", syncPeople);
      syncPeople();
      const remove = el("button", "移除此子记忆", "setup-secondary sd-btn-compact");
      remove.type = "button";
      const child = { node, title, remove, read: () => ({
        content: content.value.trim(), sources: selectedSources(), ...classification.values(),
      }) };
      remove.addEventListener("click", () => {
        if (children.length <= 2) return;
        children.splice(children.indexOf(child), 1);
        node.remove();
        syncChildren();
      });
      node.append(title, label, sourceGroup, classification.body, remove);
      children.push(child);
      editors.append(node);
      syncChildren();
    };
    addChild();
    addChild();
    add.addEventListener("click", addChild);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const values = children.map(child => child.read());
      const sizes = values.map(value => new TextEncoder().encode(value.content).length);
      const assigned = new Set(values.flatMap(value => value.sources));
      if (sizes.some(size => !size || size > 4000) || sizes.reduce((sum, size) => sum + size, 0) > 16_000 ||
        values.some(value => !value.sources.length || value.sources.length > 256) ||
        values.reduce((sum, value) => sum + value.sources.length, 0) > 1000) {
        notice.show("每条子记忆须有正文和证据。正文每条最多 4,000 字节、合计 16,000 字节，证据每条最多 256 项、合计 1,000 项。", "error");
        return;
      }
      if (assigned.size !== evidence.length || values.some(value => !validSubjects(value.kind, value.subjects.length))) {
        notice.show("请覆盖所有父版证据，并检查分类所需的主体人数。", "error");
        return;
      }
      const planBytes = new TextEncoder().encode(JSON.stringify({
        operations: [{ type: "split", target: entry.id, version: entry.version, entries: values }],
      })).length;
      if (planBytes > 48_000) {
        notice.show("拆分计划超过 48,000 字节，请减少重复分配的来源或缩短正文。", "error");
        return;
      }
      const unique = new Set(values.map(value => value.content.normalize("NFKC").replace(/\s+/g, " ").toLowerCase()));
      if (unique.size !== values.length) {
        notice.show("子记忆正文不能重复。", "error");
        return;
      }
      const back = el("button", "返回编辑", "setup-secondary sd-btn-compact");
      back.type = "button";
      back.addEventListener("click", () => {
        previewPanel.hidden = true;
        form.hidden = false;
        preview.focus();
      });
      const confirm = el("button", "确认拆分", "setup-primary sd-btn-compact");
      confirm.type = "button";
      confirm.addEventListener("click", async () => {
        confirm.disabled = back.disabled = true;
        try {
          await api(`/api/v1/memory/entries/${encodeURIComponent(entry.id)}/split`, "POST", { expectedVersion: entry.version, entries: values });
          closeModal(dialog);
          setFeedback("记忆已拆分。");
          if (detailDialog.open) await openEntryDetail(entry.id);
          await refresh(true);
        } catch (err) {
          const conflict = (err as { code?: string }).code === "MEMORY_VERSION_CONFLICT";
          notice.show(conflict ? "父记忆已更新，请关闭弹窗并重新读取最新记忆。" : err instanceof Error ? err.message : "拆分失败", "error");
          if (conflict) {
            back.disabled = true;
            return;
          }
          confirm.disabled = back.disabled = false;
        }
      });
      const actions = el("div", "", "sd-preview-footer-right");
      actions.append(back, confirm);
      const display = (refs: string[]) => names(management.people.filter(person => refs.includes(person.personRef)));
      previewPanel.replaceChildren(el("h3", "拆分预览"), ...values.map(value => {
        const item = el("article", "", "memory-split-child");
        item.append(el("strong", memoryKinds[value.kind]), el("p", value.content, "sd-preview-prose"),
          el("p", [value.subjects.length ? "主体 · " + display(value.subjects) : "",
            value.people.length ? "关联 · " + display(value.people) : "",
            "证据 · " + value.sources.map(id => evidence.findIndex(source => source.id === id) + 1).join("、")].filter(Boolean).join(" · "), "context-note"));
        return item;
      }), actions);
      notice.show("");
      form.hidden = true;
      previewPanel.hidden = false;
      confirm.focus();
    });
  }

  async function openEntryDetail(entryId: string, generation?: number, highlightedVersion?: number): Promise<void> {
    const target = beginDetail("记忆详情", "正在读取详情…", "entry", generation);
    try {
      const detail = await api<EntryDetailPayload>(`/api/v1/memory/entries/${encodeURIComponent(entryId)}`);
      if (!target.active()) return;
      if (generation === undefined) target.show("");
      const { entry, versions, sources } = detail;

      setDetailHeaderBadge(statusLabel(entry.status), entryStatusTone(entry.status));
      detailSubtitle.textContent = `更新于 ${fmtTime(entry.updatedAt)}`;
      detailSubtitle.hidden = false;

      // Reading block (default) — pure natural-language reading layout without gray containers
      const readingBlock = el("div", "", "memory-detail-section");
      readingBlock.append(el("p", entry.content, "sd-preview-prose"));

      const metaRow = el("div", "", "sd-preview-meta");
      const tagRow = el("div", "", "sd-preview-tags");
      tagRow.append(createStatusTag(statusLabel(entry.status), entryStatusTone(entry.status)));
      if (entry.origin === "user_corrected") {
        tagRow.append(createAttrTag("人工纠正"));
      }
      tagRow.append(createAttrTag(memoryKinds[entry.kind ?? "unclassified"]));
      const subjects = entry.subjects ?? [];
      const related = entry.people.filter(person => !subjects.some(subject => subject.personRef === person.personRef));
      if (subjects.length) tagRow.append(createAttrTag("主体 · " + names(subjects)));
      if (related.length) tagRow.append(createAttrTag("关联 · " + names(related)));
      if (subjects.length || related.length) {
        const peopleLink = el("a", "人物管理 ↗", "text-link");
        peopleLink.href = "#/model/people";
        peopleLink.style.fontSize = "12px";
        peopleLink.addEventListener("click", () => closeModal(detailDialog));
        tagRow.append(peopleLink);
      }
      const auxSpan = el("span", `v${entry.version} · ${sources.length} 条来源`, "sd-preview-aux");
      metaRow.append(tagRow, auxSpan);
      readingBlock.append(metaRow);

      // Edit panel (hidden until user clicks "人工纠正")
      const editPanel = el("div", "", "sd-edit-panel");
      editPanel.hidden = true;
      const textarea = el("textarea", "", "context-scope-form");
      textarea.rows = 5;
      textarea.maxLength = 6000;
      textarea.value = entry.content;
      textarea.style.width = "100%";
      textarea.style.padding = "9px 11px";
      textarea.style.border = "1px solid var(--sd-border-strong)";
      textarea.style.background = "var(--sd-surface-inset)";
      textarea.style.color = "var(--sd-ink-primary)";
      textarea.style.font = "inherit";
      textarea.style.lineHeight = "1.65";

      const editActions = el("div", "", "sd-preview-footer-right");
      const cancelEditBtn = el("button", "取消", "setup-secondary sd-btn-compact");
      cancelEditBtn.type = "button";
      const saveEditBtn = el("button", "保存纠正", "setup-primary sd-btn-compact");
      saveEditBtn.type = "button";
      editActions.append(cancelEditBtn, saveEditBtn);
      const classification = detail.management && classificationEditor(entry.kind, detail.management.people, subjects, related);
      const syncClassification = () => classification?.sync(
        ref => detail.management?.people.some(person => person.personRef === ref && person.sourceIds.length > 0) === true,
        () => true,
      );
      classification?.select.addEventListener("change", syncClassification);
      syncClassification();
      editPanel.append(
        el("p", "人工纠正后的记忆受到保护，后续定期反思在没有新增事实证据时不会覆盖您的修正。", "context-note"),
        textarea,
        classification?.body ?? el("p", "此版本没有可验证的分类和人物纠正选项。", "context-note"),
        editActions,
      );

      // Collapsible Evidence Sources (default collapsed, batched for large source counts)
      const sourcesDisclosure = el("details", "", "sd-preview-disclosure");
      const sourcesSummary = el("summary");
      sourcesSummary.append(el("span", "证据来源"), el("span", `${sources.length}`, "sd-preview-aux"));
      const sourcesBody = el("div", "", "sd-preview-disclosure-body");
      let shownSources = SOURCE_BATCH_SIZE;

      const renderSourceBatch = () => {
        sourcesBody.replaceChildren();
        if (!sources.length) {
          sourcesBody.append(el("p", "暂无可用来源记录。", "memory-empty-state"));
          return;
        }
        for (const src of sources.slice(0, shownSources)) {
          const row = el("article", "", "sd-source-row");
          const head = el("header", "", "sd-source-head");
          const leftHead = el("span", "", "sd-preview-tags");
          const speaker = src.senderName || src.sender || (src.role === "assistant" ? "星尘" : "用户");
          const chName = src.channelId === "qq-bot" ? "QQ" : src.channelId === "web" ? "Web" : src.channelId || "未知渠道";
          const where = [chName, src.conversationTitle].filter(Boolean).join(" · ");
          leftHead.append(
            el("span", speaker, "sd-source-speaker"),
            el("span", where),
          );
          if (!src.available) {
            leftHead.append(createStatusTag("来源已失效", "warn"));
          }
          head.append(leftHead, el("span", src.createdAt ? fmtTime(src.createdAt) : "—"));
          row.append(head, el("p", src.content ?? "（原始消息已删除或不可用）", "sd-source-body"));
          sourcesBody.append(row);
        }
        if (shownSources < sources.length) {
          const moreWrap = el("div");
          moreWrap.style.paddingTop = "8px";
          const moreBtn = el("button", `显示更多来源（剩余 ${sources.length - shownSources} 条）`, "context-text-btn");
          moreBtn.type = "button";
          moreBtn.addEventListener("click", () => {
            shownSources += SOURCE_BATCH_SIZE;
            renderSourceBatch();
          });
          moreWrap.append(moreBtn);
          sourcesBody.append(moreWrap);
        }
      };
      renderSourceBatch();
      sourcesDisclosure.append(sourcesSummary, sourcesBody);

      // Collapsible Revision History (default collapsed, compact version rows)
      const historyDisclosure = el("details", "", "sd-preview-disclosure");
      const historySummary = el("summary");
      historySummary.append(el("span", "修订历史"), el("span", `${versions.length} 个版本`, "sd-preview-aux"));
      const historyBody = el("div", "", "sd-preview-disclosure-body");
      for (const ver of versions) {
        const vRow = el("div", "", "sd-version-row");
        const vToggle = el("details", "", "sd-version-toggle");
        const vHead = el("summary");
        const leftVer = el("span", `v${ver.version} · ${actorLabel(ver.actor)} · ${statusLabel(ver.status)}`, "sd-source-speaker");
        const rightVer = el("span", fmtShortTime(ver.createdAt), "sd-preview-aux");
        vHead.append(leftVer, rightVer);
        vToggle.open = ver.version === highlightedVersion;
        vToggle.append(vHead, el("p", ver.content, "sd-version-body"), el("p",
          [memoryKinds[ver.kind ?? "unclassified"], ver.subjects?.length ? "主体 · " + names(ver.subjects) : ""].filter(Boolean).join(" · "), "context-note"));
        vRow.append(vToggle);
        historyBody.append(vRow);
      }
      historyDisclosure.append(historySummary, historyBody);
      historyDisclosure.open = highlightedVersion !== undefined;
      const lineage = el("details", "", "sd-preview-disclosure");
      lineage.append(el("summary", "演化历史"));
      const links = el("div", "", "sd-preview-disclosure-body");
      const link = (id: string, label: string, version?: number) => {
        const button = el("button", label, "context-text-btn memory-lineage-link");
        button.type = "button";
        button.addEventListener("click", () => void openEntryDetail(id, undefined, version));
        links.append(button);
      };
      for (const split of detail.splitLineage?.splits ?? []) {
        link(entry.id, `拆分前版本 v${split.parentVersion} · ${split.actor === "user" ? "手动拆分" : actorLabel(split.actor)}`, split.parentVersion);
        for (const child of split.children) {
          link(child.entryId, `子记忆 · v${child.initialVersion} → v${child.currentVersion} · ${statusLabel(child.status)} · ${child.content}`, child.initialVersion);
        }
      }
      for (const origin of detail.splitLineage?.origins ?? []) {
        link(origin.parentEntryId, `父记忆 · 拆分前 v${origin.parentVersion} · ${origin.actor === "user" ? "手动拆分" : actorLabel(origin.actor)}`, origin.parentVersion);
      }
      if (entry.mergedIntoId) link(entry.mergedIntoId, "查看合并目标");
      for (const origin of detail.mergeLineage?.origins ?? []) {
        link(origin.entryId, `合并来源 · v${origin.version} · ${origin.content}`, origin.version);
      }
      lineage.hidden = !links.childElementCount;
      lineage.append(links);

      // Footer action bar
      const footer = el("footer", "", "sd-preview-footer");
      const leftActions = el("div", "", "sd-preview-tags");
      const rightActions = el("div", "", "sd-preview-footer-right");

      const copyBtn = el("button", "复制", "setup-secondary sd-btn-compact");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyPlainText(entry.content, copyBtn));
      rightActions.append(copyBtn);

      if (entry.status === "active") {
        const forgetBtn = el("button", "遗忘此记忆", "sd-btn-danger sd-btn-compact");
        forgetBtn.type = "button";

        const confirmWrap = el("div", "", "sd-inline-confirm");
        confirmWrap.hidden = true;
        const confirmText = el("span", "确认标记为逻辑遗忘（原始消息与历史版本保留）？");
        const confirmYes = el("button", "确认遗忘", "sd-btn-danger sd-btn-compact");
        confirmYes.type = "button";
        const confirmCancel = el("button", "取消", "setup-secondary sd-btn-compact");
        confirmCancel.type = "button";

        forgetBtn.addEventListener("click", () => {
          forgetBtn.hidden = true;
          confirmWrap.hidden = false;
        });
        confirmCancel.addEventListener("click", () => {
          confirmWrap.hidden = true;
          forgetBtn.hidden = false;
        });
        confirmYes.addEventListener("click", async () => {
          confirmYes.disabled = true;
          confirmCancel.disabled = true;
          try {
            await api(`/api/v1/memory/entries/${encodeURIComponent(entry.id)}/forget`, "POST", {
              expectedVersion: entry.version,
            });
            await refresh(true);
            if (target.active()) {
              target.show("已将该条记忆标记为逻辑遗忘（原始聊天历史未删除）。", "ok");
              await openEntryDetail(entry.id, target.generation);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "逻辑遗忘失败", "error");
            confirmYes.disabled = false;
            confirmCancel.disabled = false;
          }
        });
        confirmWrap.append(confirmText, confirmYes, confirmCancel);
        leftActions.append(forgetBtn, confirmWrap);

        if (detail.management?.splitAllowed) {
          const split = el("button", "拆分记忆", "setup-secondary sd-btn-compact");
          split.type = "button";
          split.addEventListener("click", () => openSplitEditor(detail));
          rightActions.append(split);
        } else if (detail.management?.splitReason) {
          leftActions.append(el("span", detail.management.splitReason, "context-note"));
        }

        const openEditBtn = el("button", "人工纠正", "setup-primary sd-btn-compact");
        openEditBtn.type = "button";
        openEditBtn.addEventListener("click", () => {
          readingBlock.hidden = true;
          footer.hidden = true;
          editPanel.hidden = false;
          textarea.focus();
        });
        cancelEditBtn.addEventListener("click", () => {
          editPanel.hidden = true;
          readingBlock.hidden = false;
          footer.hidden = false;
          textarea.value = entry.content;
        });
        saveEditBtn.addEventListener("click", async () => {
          const nextText = textarea.value.trim();
          if (!nextText) {
            target.show("记忆正文不能为空。", "error");
            return;
          }
          const metadata = classification ? classification.values() : undefined;
          if (metadata && !validSubjects(metadata.kind, metadata.subjects.length)) {
            target.show("请检查分类所需的主体人数。", "error");
            return;
          }
          saveEditBtn.disabled = true;
          cancelEditBtn.disabled = true;
          try {
            await api(`/api/v1/memory/entries/${encodeURIComponent(entry.id)}`, "PUT", {
              content: nextText,
              expectedVersion: entry.version,
              ...metadata,
            });
            await refresh(true);
            if (target.active()) {
              target.show("已保存人工纠正，后续反思不会在无新证据时覆盖此内容。", "ok");
              await openEntryDetail(entry.id, target.generation);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "保存纠正失败", "error");
          } finally {
            saveEditBtn.disabled = false;
            cancelEditBtn.disabled = false;
          }
        });
        rightActions.append(openEditBtn);
      }

      footer.append(leftActions, rightActions);
      detailContent.replaceChildren(readingBlock, editPanel, sourcesDisclosure, historyDisclosure, lineage, footer);
    } catch (err) {
      target.show(err instanceof Error ? err.message : "读取记忆详情失败", "error");
    }
  }

  function mapCycleAttemptToExplorerItem(a: CycleDetailPayload["attempts"][number]): AttemptExplorerItem {
    const inProgress = a.status === "processing" || a.status === "pending";
    const listMetaText =
      typeof a.durationMs === "number"
        ? `${fmtNum(a.durationMs)} ms`
        : inProgress
          ? fmtClockTime(a.startedAt)
          : fmtShortTime(a.startedAt);

    const streamText =
      a.requestStream === true
        ? "流式"
        : a.requestStream === false
          ? "非流式"
          : inProgress
            ? "正在执行"
            : "历史数据未记录";

    const durationText =
      typeof a.durationMs === "number"
        ? `${fmtNum(a.durationMs)} ms`
        : inProgress
          ? "正在执行（尚未产生）"
          : "历史数据未记录";

    const inputText =
      a.inputBytes !== null
        ? fmtBytes(a.inputBytes)
        : inProgress
          ? "正在执行（尚未产生）"
          : "未记录";

    const outputText =
      a.outputBytes !== null
        ? `${fmtBytes(a.outputBytes)}${a.outputTruncated ? "（发生截断）" : ""}`
        : inProgress
          ? "正在执行（尚未产生）"
          : a.status === "failed"
            ? "未产生（请求失败）"
            : "—";

    const finishReasonText =
      a.finishReason ??
      (inProgress
        ? "正在执行（尚未产生）"
        : a.status === "failed"
          ? "不适用（未完成响应）"
          : "—");

    const effectiveTimeoutMs =
      typeof a.timeoutMs === "number" && a.timeoutMs > 0
        ? a.timeoutMs
        : typeof a.errorDiagnostic?.timeoutMs === "number" && a.errorDiagnostic.timeoutMs > 0
          ? a.errorDiagnostic.timeoutMs
          : null;
    const effectiveCancelSource = a.cancelSource ?? a.errorDiagnostic?.cancelSource ?? null;
    const effectiveCategory =
      a.validationError?.code ?? a.errorDiagnostic?.category ?? (a.status === "failed" || a.status === "cancelled" ? a.error : null);

    const timeoutText =
      effectiveTimeoutMs !== null
        ? fmtTimeout(effectiveTimeoutMs)
        : inProgress
          ? "正在执行"
          : "未记录";

    const kvItems: KvItem[] = [
      { key: "模型", value: a.modelId ?? "未记录", mono: true },
      { key: "请求协议", value: streamText },
      { key: "有效超时", value: timeoutText, mono: effectiveTimeoutMs !== null },
      { key: "耗时", value: durationText, mono: typeof a.durationMs === "number" },
      { key: "调用状态", value: statusLabel(a.status) },
      { key: "输入大小", value: inputText, mono: a.inputBytes !== null },
      { key: "输出大小", value: outputText, mono: a.outputBytes !== null },
      { key: "开始时间", value: fmtTime(a.startedAt) },
      { key: "结束时间", value: a.finishedAt ? fmtTime(a.finishedAt) : inProgress ? "正在执行（尚未产生）" : "—" },
      { key: "结束原因", value: finishReasonText, mono: Boolean(a.finishReason) },
    ];
    if (effectiveCategory) {
      kvItems.push({
        key: "失败类别",
        value: failureCategoryLabel(effectiveCategory),
        tone: a.status === "failed" ? "err" : "warn",
      });
    }
    if (effectiveCancelSource) {
      kvItems.push({ key: "取消来源", value: cancelSourceLabel(effectiveCancelSource) });
    }
    if (a.targetPerson) {
      kvItems.push({ key: "目标人物", value: a.targetPerson.displayName });
    }

    let errorBlock: AttemptExplorerError | null = null;
    if (a.validationError) {
      errorBlock = {
        headline: "协议校验未通过",
        code: a.validationError.code,
        rawMessage: a.validationError.message,
      };
    } else if (a.errorDiagnostic) {
      const d = a.errorDiagnostic;
      const errKv: KvItem[] = [
        { key: "失败类别", value: failureCategoryLabel(d.category) },
        {
          key: "HTTP 状态",
          value: d.status !== null ? String(d.status) : "未返回（连接阶段或超时）",
          mono: d.status !== null,
        },
        { key: "Provider 错误", value: formatCodeAndType(d.code, d.type), mono: true },
      ];
      if (effectiveTimeoutMs !== null) {
        errKv.push({ key: "有效超时", value: fmtTimeout(effectiveTimeoutMs), mono: true });
      }
      if (effectiveCancelSource) {
        errKv.push({ key: "取消来源", value: cancelSourceLabel(effectiveCancelSource) });
      }
      if (d.networkCategory) {
        errKv.push({ key: "网络错误类别", value: d.networkCategory, mono: true });
      }
      if (d.retryAfterMs !== null) {
        errKv.push({ key: "建议重试等待", value: `${fmtNum(d.retryAfterMs)} ms`, mono: true });
      }
      errorBlock = {
        headline: shortFailureLabel(d.category),
        code: d.category,
        kvItems: errKv,
        rawMessage:
          d.category === "REQUEST_CANCELLED" && !d.message
            ? "请求已按取消指令中止，不会自动重新发起请求。"
            : (d.message ?? "服务商未返回可读错误说明（或因包含敏感上下文已脱敏省略）"),
      };
    } else if (a.legacyErrorWithoutDiagnostic || ((a.status === "failed" || a.status === "cancelled") && a.error)) {
      const fallbackKv: KvItem[] = [];
      if (a.error) {
        fallbackKv.push({ key: "失败类别", value: failureCategoryLabel(a.error) });
      }
      if (effectiveTimeoutMs !== null) {
        fallbackKv.push({ key: "有效超时", value: fmtTimeout(effectiveTimeoutMs), mono: true });
      }
      if (effectiveCancelSource) {
        fallbackKv.push({ key: "取消来源", value: cancelSourceLabel(effectiveCancelSource) });
      }
      errorBlock = {
        headline: shortFailureLabel(a.error),
        code: a.error,
        ...(fallbackKv.length ? { kvItems: fallbackKv } : {}),
        note: a.legacyErrorWithoutDiagnostic
          ? `历史记录缺少详细诊断信息：该失败记录产生于详细错误诊断启用之前，数据库仅保留了顶层失败类别（${a.error ?? "未知"}），未保存 HTTP 状态码、Provider 错误码与原始信息、网络错误类别、流式协议标记及单次请求耗时。点击上方“重试该反思周期”可恢复执行并采集完整诊断。`
          : a.status === "cancelled"
            ? "该次模型调用已中止，未提交任何部分记忆或推进游标。"
            : "本次执行未产生上游协议错误详情，将按周期状态重试或等待人工检查。",
      };
    }

    return {
      id: a.id,
      attemptNumber: a.attemptNumber,
      stageKey: a.stage,
      stageText: stageLabel(a.stage),
      subtitleText: a.targetPerson ? a.targetPerson.displayName : undefined,
      status: a.status,
      statusText: statusLabel(a.status),
      statusTone: cycleStatusTone(a.status),
      listMetaText,
      kvItems,
      errorBlock,
      promptPayload: {
        text: a.promptText,
        missingText: "本次执行未记录反思提示词。",
      },
      inputPayload: {
        text: a.inputText,
        missingText: "本次执行未记录模型实际输入。",
      },
      outputPayload: {
        text: a.rawOutput,
        clipped: a.rawOutputClipped,
      },
    };
  }

  async function openCycleDetail(cycleId: string, generation?: number, silentPoll = false): Promise<void> {
    activeCycleId = cycleId;
    const target = beginDetail("反思周期", silentPoll ? "" : "正在读取诊断…", "cycle", generation);
    try {
      const { cycle, attempts } = await api<CycleDetailPayload>(
        `/api/v1/memory/cycles/${encodeURIComponent(cycleId)}`,
      );
      if (!target.active() || activeCycleId !== cycleId) return;
      if (generation === undefined && !silentPoll) target.show("");

      setDetailHeaderBadge(statusLabel(cycle.status), cycleStatusTone(cycle.status));
      const timeNote = cycle.finishedAt
        ? `完成于 ${fmtShortTime(cycle.finishedAt)}`
        : cycle.startedAt
          ? `开始于 ${fmtShortTime(cycle.startedAt)}`
          : `创建于 ${fmtShortTime(cycle.createdAt)}`;
      detailSubtitle.textContent = `${triggerLabel(cycle.triggerKind)} · 当前阶段：${stageLabel(cycle.phase)} · ${timeNote}`;
      detailSubtitle.hidden = false;

      const summaryBar = el("section", "", "sd-diag-summary-bar");
      const summaryTop = el("div", "", "sd-diag-summary-top");

      const metricsRow = el("div", "", "sd-diag-metrics");
      for (const [lbl, val] of [
        ["已综合批次", fmtNum(cycle.batchCount)],
        ["更新人物印象", fmtNum(cycle.updatedImpressions)],
        ["模型调用", fmtNum(Math.max(attempts.length, cycle.attemptCount ?? 0))],
      ] as const) {
        const m = el("div", "", "sd-diag-metric");
        m.append(el("span", lbl), el("strong", val));
        metricsRow.append(m);
      }
      summaryTop.append(metricsRow);

      const summaryRight = el("div", "", "sd-diag-summary-actions");
      summaryRight.append(buildCycleStageTrack(cycle));
      if (cycle.status === "processing" || cycle.status === "pending") {
        const cancelBtn = el("button", "取消当前周期", "sd-btn-danger sd-btn-compact");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", async () => {
          cancelBtn.disabled = true;
          try {
            await api(`/api/v1/memory/cycles/${encodeURIComponent(cycle.id)}/cancel`, "POST");
            void refresh(true);
            if (target.active()) {
              cancelBtn.remove();
              target.show("已取消当前反思周期。", "ok");
              await openCycleDetail(cycle.id, target.generation, true);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "取消失败", "error");
          } finally {
            cancelBtn.disabled = false;
          }
        });
        summaryRight.append(cancelBtn);
      }
      if (cycle.status === "failed" || cycle.status === "cancelled") {
        const retryBtn = el("button", "重试该反思周期", "setup-primary sd-btn-compact");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", async () => {
          retryBtn.disabled = true;
          try {
            await api(`/api/v1/memory/cycles/${encodeURIComponent(cycle.id)}/retry`, "POST");
            void refresh(true);
            if (target.active()) {
              retryBtn.remove();
              target.show("已重新加入反思队列。", "ok");
              await openCycleDetail(cycle.id, target.generation, true);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "重试失败", "error");
          } finally {
            retryBtn.disabled = false;
          }
        });
        summaryRight.append(retryBtn);
      }
      summaryTop.append(summaryRight);
      summaryBar.append(summaryTop);

      // Collapsible cycle internal cursor & metadata diagnostics
      const metaDetails = el("details", "", "sd-diag-meta-disclosure");
      metaDetails.append(el("summary", "周期游标与内部诊断信息"));
      const metaKv: KvItem[] = [
        {
          key: "周期消息游标",
          value: `#${fmtNum(cycle.startCursor)} → #${fmtNum(cycle.currentCursor)}（目标 #${fmtNum(cycle.targetSequence)}）`,
          mono: true,
        },
        { key: "记忆概览更新", value: cycle.overviewUpdated ? "已更新" : "未更新" },
      ];
      if (currentData) {
        metaKv.push({
          key: "全局处理游标",
          value: `#${fmtNum(currentData.runtime.lastProcessedSequence)} / 最新序号 #${fmtNum(currentData.runtime.maxSequence)}（待反思 ${fmtNum(currentData.runtime.pendingMessageCount)} 条）`,
          mono: true,
        });
      }
      metaKv.push(
        { key: "周期 ID", value: cycle.id, mono: true },
        { key: "创建时间", value: fmtTime(cycle.createdAt) },
        { key: "结束时间", value: cycle.finishedAt ? fmtTime(cycle.finishedAt) : "尚未结束" },
      );
      if (cycle.error) {
        metaKv.push({ key: "最近失败分类", value: failureCategoryLabel(cycle.error), tone: "err" });
      }
      metaDetails.append(createKvGrid(metaKv, { columns: 2, extraClass: "is-compact" }));
      summaryBar.append(metaDetails);

      let explorerState = cycleExplorerStates.get(cycle.id);
      if (!explorerState) {
        explorerState = createInitialAttemptExplorerState();
        cycleExplorerStates.set(cycle.id, explorerState);
      }

      const explorer = createAttemptExplorer({
        items: attempts.map(mapCycleAttemptToExplorerItem),
        state: explorerState,
        stageOptions: [
          { value: "synthesize", label: "记忆综合" },
          { value: "impression", label: "人物印象" },
          { value: "overview", label: "记忆概览" },
        ],
        emptyText: "本周期无需发起模型请求。",
      });

      detailContent.replaceChildren(summaryBar, explorer);
    } catch (err) {
      if (!silentPoll) {
        target.show(err instanceof Error ? err.message : "读取周期诊断失败", "error");
      }
    }
  }

  for (const btn of filterButtons) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.memoryFilter as "active" | "inactive" | "all";
      currentFilter = mode;
      entryOffset = 0;
      void refreshEntries();
    });
  }

  kindFilter.addEventListener("change", () => {
    entryOffset = 0;
    void refreshEntries();
  });
  searchForm.addEventListener("submit", event => {
    event.preventDefault();
    entrySearch = searchInput.value.trim();
    entryOffset = 0;
    void refreshEntries();
  });
  prevPage.addEventListener("click", () => {
    entryOffset = Math.max(0, entryOffset - 25);
    void refreshEntries();
  });
  nextPage.addEventListener("click", () => {
    entryOffset += 25;
    void refreshEntries();
  });

  showHistoryBtn.addEventListener("click", () => {
    showCompletedCycles = !showCompletedCycles;
    if (currentData) renderCycles(currentData);
  });

  indexDetailBtn?.addEventListener("click", () => {
    openIndexDetail();
  });

  reflectionDiagBtn?.addEventListener("click", () => {
    if (!currentData) return;
    const priorityCycle =
      currentData.cycles.find(c => ["processing", "pending", "failed"].includes(c.status)) ?? currentData.cycles[0];
    if (priorityCycle) {
      void openCycleDetail(priorityCycle.id);
    } else {
      openReflectionRuntimeSummary();
    }
  });

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const openTrigger = target.closest<HTMLElement>("[data-memory-open]");
    if (openTrigger) {
      const dialogId = openTrigger.dataset.memoryOpen;
      if (dialogId === "memory-settings-dialog") {
        if (currentData && !savingSettings) populateSettingsForm(currentData);
        openModal(settingsDialog);
      }
      if (dialogId === "memory-retrieval-dialog" && !retrieval.open) {
        openModal(retrieval, { onClose: resetRetrievalDialog });
        void loadRetrievalPeople("", 0);
      }
      return;
    }
    const closeTrigger = target.closest<HTMLElement>("[data-memory-close]");
    if (closeTrigger) {
      const dialog = closeTrigger.closest("dialog");
      if (dialog) closeModal(dialog);
    }
  });

  function renderRetrievalIdlePlaceholder(): void {
    retrievalResult.replaceChildren(
      el("p", "输入查询文本并点击“运行检索测试”，右侧将展示策略摘要、候选记忆排名与诊断信息。", "memory-empty-state"),
    );
  }

  function resetRetrievalDialog(): void {
    retrievalRequest?.abort();
    retrievalRequest = undefined;
    retrievalPeopleRequest?.abort();
    retrievalPeopleRequest = undefined;
    retrievalPeopleSearch = "";
    retrievalPeopleOffset = 0;
    retrievalPeopleHasMore = false;
    retrievalForm.reset();
    retrievalPerson.replaceChildren(new Option("不指定", ""));
    retrievalPersonStatus.textContent = "";
    renderRetrievalIdlePlaceholder();
    syncRetrievalControls();
  }
  retrievalPersonFind.addEventListener("click", () => {
    void loadRetrievalPeople(retrievalPersonSearch.value.trim(), 0);
  });
  retrievalPersonSearch.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    retrievalPersonFind.click();
  });
  retrievalPersonPrevious.addEventListener("click", () => {
    void loadRetrievalPeople(retrievalPeopleSearch, Math.max(0, retrievalPeopleOffset - retrievalPeoplePageSize));
  });
  retrievalPersonNext.addEventListener("click", () => {
    void loadRetrievalPeople(retrievalPeopleSearch, retrievalPeopleOffset + retrievalPeoplePageSize);
  });
  retrievalForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (retrievalRequest || retrievalPeopleRequest) return;
    const query = retrievalQuery.value;
    const hasQuery = Boolean(query.trim());
    if (!hasQuery || new TextEncoder().encode(query).byteLength > 8_000) {
      retrievalFeedback.capture().show(
        hasQuery ? "查询文本超过 8,000 UTF-8 字节，请缩短后重试。" : "请输入查询文本。",
        "error",
      );
      retrievalQuery.focus();
      return;
    }
    retrievalResult.replaceChildren(el("p", "正在执行检索测试…", "memory-empty-state"));
    const controller = new AbortController();
    retrievalRequest = controller;
    const target = retrievalFeedback.capture();
    syncRetrievalControls();
    target.show("正在检索…");
    try {
      const data = await api<RetrievalTest>(
        "/api/v1/memory/retrieval-test",
        "POST",
        {
          query,
          personId: retrievalPerson.value || undefined,
          forceRetrieval: (document.getElementById("memory-force-retrieval") as HTMLInputElement).checked,
          useEmbedding: (document.getElementById("memory-test-embedding") as HTMLInputElement).checked,
        },
        controller.signal,
      );
      if (controller.signal.aborted || !target.active()) return;
      retrievalResult.replaceChildren();

      const { summary } = data;
      const strategyMap: Record<RetrievalTest["summary"]["strategy"], { label: string; tone: StatusTagTone }> = {
        empty: { label: "无可用结果", tone: "neutral" },
        full: { label: "全量加载", tone: "ok" },
        hybrid: { label: "混合检索", tone: "active" },
        fallback: { label: "降级检索", tone: "warn" },
      };
      const strategySpec = strategyMap[summary.strategy];
      const labels = {
        person: "人物关联",
        semantic: "语义向量",
        text: "文字匹配",
        full: "全量加载",
        fallback: "降级加载",
      };
      const reasonText = summary.fallbackReason
        ? fallbackReasonLabel(summary.fallbackReason, summary.indexAvailability)
        : null;
      const embeddingSub = summary.embeddingCalled
        ? `Embedding ${summary.modelId ?? ""} · ${fmtNum(summary.embeddingDurationMs)} ms`
        : ["未调用 Embedding", reasonText].filter(Boolean).join(" · ");

      target.show(
        [
          strategySpec.label,
          `共 ${summary.durationMs} ms`,
          summary.embeddingCalled ? `Embedding ${summary.modelId ?? ""} · ${summary.embeddingDurationMs} ms` : "未调用 Embedding",
          reasonText,
        ]
          .filter(Boolean)
          .join(" · "),
      );

      // 1. Results Summary Bar (avoids repeating the timing/model line already shown in #memory-retrieval-feedback)
      const selectedCount = data.candidates.filter(c => c.result === "selected").length;
      const summaryBar = el("header", "", "sd-retrieval-summary-bar");
      const summaryMain = el("div", "", "sd-retrieval-summary-main");
      summaryMain.append(
        el("strong", `检索结果 · 已选入 ${fmtNum(selectedCount)} / 共 ${fmtNum(data.candidates.length)} 条候选`),
        el("span", embeddingSub),
      );
      summaryBar.append(summaryMain, createStatusTag(strategySpec.label, strategySpec.tone));
      retrievalResult.append(summaryBar);

      // 2. Immediate concise fault summary if Embedding or Index had an unexpected anomaly
      const av = summary.indexAvailability;
      const hasFault = Boolean(
        summary.embeddingDiagnostic || (av && !av.searchable && summary.fallbackReason !== "embedding_not_requested"),
      );
      if (hasFault) {
        const faultBox = el("div", "", "sd-diag-error-box");
        const faultHead = el("div", "", "sd-diag-error-head");
        const faultTitle = summary.embeddingDiagnostic
          ? `Embedding 实时调用失败 · ${shortFailureLabel(summary.embeddingDiagnostic.category)}`
          : `向量索引不可用 · ${av ? availabilityReasonLabel(av) : "已回退本地检索"}`;
        faultHead.append(el("strong", faultTitle));
        if (summary.embeddingDiagnostic) {
          faultHead.append(el("code", summary.embeddingDiagnostic.category, "sd-diag-error-code"));
        }
        faultBox.append(faultHead);
        if (summary.embeddingDiagnostic?.providerMessage) {
          faultBox.append(el("p", summary.embeddingDiagnostic.providerMessage, "sd-diag-error-note"));
        } else if (reasonText) {
          faultBox.append(el("p", `当前结果由人物关联与文字匹配召回（原因：${reasonText}）。`, "sd-diag-error-note"));
        }
        retrievalResult.append(faultBox);
      }

      // 3. Ranked Candidate List
      if (!data.candidates.length) {
        retrievalResult.append(el("p", "未召回符合条件的记忆。", "memory-empty-state"));
      } else {
        const listWrap = el("div", "", "sd-retrieval-candidates");
        for (const item of data.candidates) {
          const row = el("article", "", "sd-retrieval-item");
          const head = el("header", "", "sd-retrieval-item-head");
          const left = el("div", "", "sd-retrieval-item-left");
          left.append(el("span", String(item.rank).padStart(2, "0"), "sd-retrieval-rank"));
          for (const r of item.reasons) {
            left.append(createAttrTag(labels[r] ?? r));
          }
          const dispositionMap: Record<string, { label: string; tone: StatusTagTone }> = {
            selected: { label: "已选入", tone: "ok" },
            budget: { label: "超出预算", tone: "warn" },
            limit: { label: "候选上限排除", tone: "neutral" },
            duplicate: { label: "与印象重复", tone: "neutral" },
            below_similarity_threshold: { label: "未达语义阈值", tone: "neutral" },
          };
          const disp = dispositionMap[item.result] ?? { label: String(item.result), tone: "neutral" };
          left.append(createStatusTag(disp.label, disp.tone));

          const right = el("div", "", "sd-retrieval-item-right");
          if (item.similarity !== null) {
            right.append(el("span", `相似度 ${item.similarity.toFixed(3)}`, "sd-retrieval-sim"));
          }
          if (typeof item.rankScore === "number") {
            right.append(el("span", `融合分数 ${item.rankScore.toFixed(4)}`));
          }
          right.append(el("span", `v${item.version}`));

          left.append(createAttrTag(memoryKinds[item.kind ?? "unclassified"]));
          if (item.subjects?.length) left.append(createAttrTag("主体 · " + names(item.subjects)));
          if (item.people?.length) left.append(createAttrTag("关联 · " + names(item.people)));
          head.append(left, right);

          const proseWrap = el("div", "", "memory-entry-body-wrap");
          const isLong = item.content.length > 260 || item.content.split("\n").length > 4;
          const prose = el("p", item.content, `sd-retrieval-item-prose${isLong ? " is-clamped memory-entry-text" : ""}`);
          proseWrap.append(prose);
          if (isLong) {
            const toggle = el("button", "展开全文", "memory-expand-toggle");
            toggle.type = "button";
            let open = false;
            toggle.addEventListener("click", () => {
              open = !open;
              prose.classList.toggle("is-clamped", !open);
              toggle.textContent = open ? "收起正文" : "展开全文";
            });
            proseWrap.append(toggle);
          }

          row.append(head, proseWrap);
          listWrap.append(row);
        }
        retrievalResult.append(listWrap);
      }

      // 4. Secondary Collapsible Diagnostics (Index/Embedding, Query Text, Final Memory XML)
      const diagWrap = el("div", "", "sd-retrieval-diagnostics");
      if (av || summary.embeddingDiagnostic) {
        const diagSec = el("details", "", "context-attempt-disclosure");
        diagSec.append(el("summary", "向量索引与 Embedding 诊断"));
        const diagBody = el("div", "", "context-attempt-payload");
        if (av) {
          diagBody.append(
            createKvGrid(
              [
                { key: "索引可用性", value: availabilityReasonLabel(av) },
                { key: "Provider", value: providerLabel(av.providerId) },
                { key: "模型 ID", value: av.modelId ?? "未配置", mono: true },
                { key: "向量维度", value: av.dimensions ? `${av.dimensions} 维` : "—", mono: true },
                { key: "覆盖规模", value: `${fmtNum(av.indexed)} / ${fmtNum(av.total)}（待处理 ${fmtNum(av.pending)} · 失败 ${fmtNum(av.failed)}）`, mono: true },
              ],
              { columns: 2, extraClass: "is-compact" },
            ),
          );
        }
        if (summary.embeddingDiagnostic) {
          diagBody.append(renderEmbeddingDiagnosticCard(summary.embeddingDiagnostic, Boolean(av)));
        }
        diagSec.append(diagBody);
        diagWrap.append(diagSec);
      }
      diagWrap.append(
        createCollapsiblePayload("实际查询文本", data.query || "（无）"),
        createCollapsiblePayload("最终 Memory XML", data.xml),
      );
      retrievalResult.append(diagWrap);
    } catch (err) {
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : "检索测试失败";
        target.show(msg, "error");
        const errBox = el("div", "", "sd-diag-error-box");
        const errHead = el("div", "", "sd-diag-error-head");
        errHead.append(el("strong", "检索请求异常"));
        errBox.append(errHead, el("p", msg, "sd-diag-error-note"));
        retrievalResult.replaceChildren(errBox);
      }
    } finally {
      if (retrievalRequest === controller) {
        retrievalRequest = undefined;
        syncRetrievalControls();
      }
    }
  });

  async function triggerRebuildIndex(
    noticeTarget: ReturnType<typeof settingsFeedback.capture>,
    detailGen?: number,
  ): Promise<void> {
    if (rebuildingIndex || !indexEnabled) return;
    rebuildingIndex = true;
    syncActionButtons();
    noticeTarget.show("正在提交重建请求…");
    try {
      const data = await api<{ index: IndexStatus }>("/api/v1/memory/index/rebuild", "POST", {});
      renderIndex(data.index);
      if (currentData) renderBanner(currentData);
      if (detailGen === undefined || detailGen === detailGeneration) {
        noticeTarget.show("已安排后台重建语义索引。", "ok");
      }
    } catch (err) {
      if (detailGen === undefined || detailGen === detailGeneration) {
        noticeTarget.show(err instanceof Error ? err.message : "重建失败", "error");
      }
    } finally {
      rebuildingIndex = false;
      syncActionButtons();
    }
  }

  rebuildIndex.addEventListener("click", () => {
    if (rebuildIndex.disabled) return;
    void triggerRebuildIndex(settingsFeedback.capture());
  });

  loadModelsBtn.addEventListener("click", async () => {
    if (loadingModels) return;
    loadingModels = true;
    syncActionButtons();
    const target = settingsFeedback.capture();
    target.show("正在扫描模型列表…");
    try {
      const data = await api<{ models: string[]; categories?: Record<string, "chat" | "other"> }>(
        "/api/v1/model/list",
        "POST",
        {},
      );
      const sorted = [...data.models].sort((a, b) => {
        const ca = data.categories?.[a] ?? classifyModelName(a);
        const cb = data.categories?.[b] ?? classifyModelName(b);
        if (ca !== cb) return ca === "chat" ? -1 : 1;
        return Number(isCompactModel(b)) - Number(isCompactModel(a)) || a.localeCompare(b);
      });
      modelList.replaceChildren(
        ...sorted.map(id => {
          const opt = document.createElement("option");
          opt.value = id;
          return opt;
        }),
      );
      target.show(`已加载 ${sorted.length} 个可用模型。`, "ok");
    } catch (err) {
      target.show(err instanceof Error ? err.message : "读取模型列表失败", "error");
    } finally {
      loadingModels = false;
      syncActionButtons();
    }
  });

  settingsForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (savingSettings) return;
    const hours =
      intervalPreset.value === "custom" ? Number(intervalHoursInput.value) : Number(intervalPreset.value);
    const timeoutInput = document.getElementById("memory-timeout") as HTMLInputElement | null;
    const timeoutSeconds = timeoutInput ? Number(timeoutInput.value) : 300;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 1800) {
      settingsFeedback.capture().show("请求超时须为 10–1,800 秒之间的整数。", "error");
      timeoutInput?.focus();
      return;
    }
    const payload = {
      autoReflect: (document.getElementById("memory-auto-reflect") as HTMLInputElement).checked,
      autoConsolidate: autoConsolidate.checked,
      consolidationIntervalHours: Number(consolidationHours.value || 168),
      consolidationBatchSize: Number(consolidationSize.value || 8),
      consolidationInputBudgetBytes: Number(consolidationBudget.value || 32_000),
      consolidationModelId: consolidationModel.value.trim(),
      intervalHours: hours,
      modelId: modelInput.value.trim(),
      stream: (document.getElementById("memory-stream") as HTMLInputElement).checked,
      timeoutMs: timeoutSeconds * 1000,
      prompt: (document.getElementById("memory-prompt") as HTMLTextAreaElement).value.trim(),
      inputBudgetBytes: Number((document.getElementById("memory-input-budget") as HTMLInputElement).value),
      maxOutputTokens: Number((document.getElementById("memory-output-tokens") as HTMLInputElement).value),
      loadBudgetBytes: Number((document.getElementById("memory-load-budget") as HTMLInputElement).value),
      semanticEnabled: (document.getElementById("memory-semantic-enabled") as HTMLInputElement).checked,
      candidateLimit: Number((document.getElementById("memory-candidate-limit") as HTMLInputElement).value),
      minimumSimilarity: Number((document.getElementById("memory-minimum-similarity") as HTMLInputElement).value),
      queryBudgetBytes: Number((document.getElementById("memory-query-budget") as HTMLInputElement).value),
      reflectionCandidateBudgetBytes: Number(
        (document.getElementById("memory-reflection-candidates") as HTMLInputElement).value,
      ),
    };
    savingSettings = true;
    syncActionButtons();
    const target = settingsFeedback.capture();
    target.show("正在保存…");
    try {
      await api("/api/v1/memory/settings", "PUT", payload);
      target.show("记忆设置已保存。", "ok");
      await refresh(true);
      if (target.active() && currentData) populateSettingsForm(currentData);
    } catch (err) {
      target.show(err instanceof Error ? err.message : "保存失败，请检查数值范围。", "error");
    } finally {
      savingSettings = false;
      syncActionButtons();
    }
  });

  resumeBtn.addEventListener("click", async () => {
    if (resumingService) return;
    resumingService = true;
    syncActionButtons();
    try {
      await api("/api/v1/memory/service/resume", "POST", {});
      setFeedback("记忆反思服务已恢复。");
      await refresh(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "恢复服务失败", true);
    } finally {
      resumingService = false;
      syncActionButtons();
    }
  });

  reflectNowBtn?.addEventListener("click", async () => {
    if (reflectingNow) return;
    reflectingNow = true;
    syncActionButtons();
    try {
      await api("/api/v1/memory/reflect", "POST", {});
      setFeedback("已触发手动记忆反思。");
      await refresh(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "触发手动反思失败", true);
    } finally {
      reflectingNow = false;
      syncActionButtons();
    }
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  function syncRoute(): void {
    if (location.hash === "#/model/memory") {
      void refresh(true);
    } else {
      if (pollTimer) {
        window.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (indexTimer) {
        window.clearTimeout(indexTimer);
        indexTimer = undefined;
      }
    }
  }

  window.addEventListener("hashchange", syncRoute);
  syncRoute();
}
