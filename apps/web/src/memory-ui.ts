import { closeModal, inlineNotice, modalNotice, openModal } from "./modal-ui.js";
import { classifyModelName, isCompactModel } from "./model-classification.js";

type MemorySettings = {
  autoReflect: boolean;
  intervalHours: number;
  modelId: string;
  prompt: string;
  stream: boolean;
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
    id: string; version: number; content: string;
    reasons: ("person" | "semantic" | "text" | "full" | "fallback")[];
    similarity: number | null; rank: number; result: "selected" | "budget" | "limit" | "duplicate";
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
  status: "active" | "forgotten" | "merged" | "invalid";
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
  cycles: MemoryCycle[];
};

type EntryDetailPayload = {
  entry: MemoryEntry;
  versions: Array<{
    version: number;
    content: string;
    status: string;
    actor: string;
    cycleId: string | null;
    sourceCount: number;
    createdAt: string;
  }>;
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
    durationMs?: number | null;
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

const fmtNum = (n: number) => n.toLocaleString("zh-CN");
const fmtBytes = (b: number) => `${fmtNum(b)} B`;
const fmtTime = (value: string | null | undefined) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "尚未执行";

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
      return "执行失败";
    default:
      return status;
  }
}

function triggerLabel(kind: string): string {
  if (kind === "manual") return "手动整理";
  if (kind === "catchup") return "离线补执行";
  return "定期反思";
}

function stageLabel(stage: string): string {
  if (stage === "synthesize") return "记忆综合";
  if (stage === "impression") return "人物印象";
  if (stage === "overview") return "记忆概览";
  return stage;
}

function actorLabel(actor: string): string {
  if (actor === "user") return "用户纠正";
  if (actor === "reflection") return "定期反思";
  return "系统重验";
}

function providerLabel(providerId: string | null | undefined): string {
  if (providerId === "shared" || providerId === "primary") return `复用对话模型服务 (${providerId})`;
  if (providerId === "custom") return "自定义兼容服务 (custom)";
  return providerId?.trim() ? providerId : "未记录";
}

function failureCategoryLabel(category: string | null | undefined): string {
  if (!category) return "未知异常";
  switch (category) {
    case "AUTH_FAILED":
      return "服务商鉴权失败（API Key 无效或权限不足 · AUTH_FAILED）";
    case "UPSTREAM_FORBIDDEN":
      return "服务商拒绝访问（权限或配额受限 · UPSTREAM_FORBIDDEN）";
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
    case "INTERRUPTED":
      return `请求已取消或因服务重启中断（${category}）`;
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
  if (code && type && code !== type) return `${code}（类型：${type}）`;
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

function renderEmbeddingDiagnosticCard(diag: EmbeddingDiagnostic): HTMLElement {
  const stageText = diag.stage === "background_index" ? "后台索引请求" : "实时检索请求";
  const box = el("div", "", "context-validation-box");
  box.append(
    el("strong", `${stageText}异常 · ${failureCategoryLabel(diag.category)}`),
    el(
      "p",
      `请求阶段：${stageText} · Provider：${providerLabel(diag.providerId)} · 模型 ID：${diag.modelId ?? "未记录"}`,
    ),
    el(
      "p",
      `HTTP 状态码：${diag.httpStatus !== null ? String(diag.httpStatus) : "未返回（连接阶段或超时）"} · Provider 错误码：${formatCodeAndType(diag.providerCode, diag.providerType)} · 请求耗时：${diag.durationMs !== null ? `${fmtNum(diag.durationMs)} ms` : "未记录"}`,
    ),
    el("p", `Provider 错误信息：${diag.providerMessage ?? "服务商未返回可读错误说明（或因包含敏感上下文已脱敏省略）"}`),
    el(
      "p",
      `重试次数：已尝试 ${fmtNum(diag.attempts)} 次 · 下次重试时间：${diag.retryAt ? fmtTime(diag.retryAt) : diag.stage === "realtime_search" ? "实时检索不自动后台重试" : "已达单条自动重试上限，保存修复后的配置或点击“重建语义索引”可立即恢复"}`,
    ),
  );
  return box;
}

export function initializeMemoryUI(): void {
  const root = document.getElementById("memory-content");
  if (!root) return;

  const feedback = document.getElementById("memory-feedback")!;
  const banner = document.getElementById("memory-service-banner")!;
  const bannerTitle = document.getElementById("memory-banner-title")!;
  const bannerDesc = document.getElementById("memory-banner-desc")!;
  const bannerResume = document.getElementById("memory-service-resume") as HTMLButtonElement;
  const runtimeOverview = document.getElementById("memory-runtime-overview")!;
  const indexStatus = document.getElementById("memory-index-status")!;
  const indexDiagnostics = document.getElementById("memory-index-diagnostics");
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
  const overviewBox = document.getElementById("memory-overview-content")!;
  const overviewUpdated = document.getElementById("memory-overview-updated")!;
  const entriesList = document.getElementById("memory-entries-list")!;
  const filterButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-memory-filter]"));
  const cyclesSummary = document.getElementById("memory-cycles-summary")!;
  const showHistoryBtn = document.getElementById("memory-show-history") as HTMLButtonElement;
  const cyclesBar = document.getElementById("memory-cycles-bar")!;
  const cyclesList = document.getElementById("memory-cycles-list")!;

  const settingsDialog = document.getElementById("memory-settings-dialog") as HTMLDialogElement;
  const settingsForm = document.getElementById("memory-settings-form") as HTMLFormElement;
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
  const detailFeedback = modalNotice(detailDialog, detailDialog.querySelector<HTMLElement>(".context-dialog-feedback")!);
  const pageFeedback = inlineNotice(feedback);
  let detailGeneration = 0;

  function beginDetail(title: string, message: string, generation?: number) {
    if (generation === undefined) {
      generation = ++detailGeneration;
      openModal(detailDialog, { onClose: () => { detailGeneration++; } });
      detailTitle.textContent = title;
      detailSubtitle.hidden = true;
      detailFeedback.reset();
      detailFeedback.show(message);
      detailContent.replaceChildren();
    }
    const notice = detailFeedback.capture();
    const active = () => notice.active() && generation === detailGeneration;
    return {
      generation,
      active,
      show: (...args: Parameters<typeof notice.show>) => { if (active()) notice.show(...args); },
    };
  }
  const detailContent = document.getElementById("memory-detail-content")!;

  const reflectNowBtn = document.getElementById("memory-reflect-now") as HTMLButtonElement | null;
  const refreshBtn = document.getElementById("memory-refresh") as HTMLButtonElement | null;

  let currentData: MemoryOverviewPayload | null = null;
  let currentFilter: "active" | "inactive" | "all" = "active";
  let showCompletedCycles = false;
  let pollTimer: number | undefined;
  let indexTimer: number | undefined;
  let indexEnabled = !rebuildIndex.disabled;
  let rebuildingIndex = false;
  let retrievalRequest: AbortController | undefined;
  let retrievalPeopleRequest: AbortController | undefined;
  let retrievalPeopleToken = "";
  let retrievalPeopleSearch = "";
  let retrievalPeopleOffset = 0;
  let retrievalPeopleHasMore = false;
  const retrievalPeoplePageSize = 20;
  let loading = false;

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
      throw new Error(data.message || data.error || "请求失败，请稍后重试。");
    }
    return data;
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
    const controller = retrievalPeopleRequest = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    syncRetrievalControls();
    retrievalPersonStatus.textContent = "正在读取人物目录…";
    try {
      if (!retrievalPeopleToken) {
        const session = await api<{ token: string }>("/api/v1/control-session", "GET", undefined, signal);
        signal.throwIfAborted();
        retrievalPeopleToken = session.token;
      }
      const params = new URLSearchParams({ q: search, limit: String(retrievalPeoplePageSize), offset: String(offset), state: "active" });
      const response = await fetch(`/api/v1/people?${params}`, {
        cache: "no-store", signal, headers: { "X-Stardust-Control-Token": retrievalPeopleToken },
      });
      signal.throwIfAborted();
      if (response.status === 403) retrievalPeopleToken = "";
      if (!response.ok) throw new Error("PEOPLE_UNAVAILABLE");
      const page = await response.json() as RetrievalPeoplePage;
      signal.throwIfAborted();
      if (!retrieval.open) return;
      const selected = retrievalPerson.selectedOptions[0];
      const options = page.items.map(person => new Option(`${person.displayName || "未命名人物"} · ${person.id.slice(0, 8)}`, person.id));
      if (selected?.value && !page.items.some(person => person.id === selected.value)) options.unshift(new Option(selected.text, selected.value));
      retrievalPerson.replaceChildren(new Option("不指定", ""), ...options);
      retrievalPerson.value = selected?.value ?? "";
      retrievalPeopleSearch = search;
      retrievalPeopleOffset = page.offset;
      retrievalPeopleHasMore = page.hasMore;
      retrievalPersonStatus.textContent = page.items.length ? `第 ${fmtNum(page.offset / retrievalPeoplePageSize + 1)} 页`
        : search ? "没有符合搜索条件的人物。" : "此页没有可选人物。";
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
    settingsNote.textContent = data.configured
      ? `当前反思模型：${s.modelId} · 默认周期每 ${s.intervalHours} 小时`
      : "尚未配置记忆反思模型，自动与手动反思处于暂停状态。";
    (document.getElementById("memory-auto-reflect") as HTMLInputElement).checked = s.autoReflect;
    syncIntervalControls(s.intervalHours);
    modelInput.value = s.modelId;
    (document.getElementById("memory-stream") as HTMLInputElement).checked = s.stream;
    (document.getElementById("memory-prompt") as HTMLTextAreaElement).value = s.prompt;
    (document.getElementById("memory-input-budget") as HTMLInputElement).value = String(s.inputBudgetBytes);
    (document.getElementById("memory-output-tokens") as HTMLInputElement).value = String(s.maxOutputTokens);
    (document.getElementById("memory-load-budget") as HTMLInputElement).value = String(s.loadBudgetBytes);
    (document.getElementById("memory-semantic-enabled") as HTMLInputElement).checked = s.semanticEnabled;
    (document.getElementById("memory-candidate-limit") as HTMLInputElement).value = String(s.candidateLimit);
    (document.getElementById("memory-minimum-similarity") as HTMLInputElement).value = String(s.minimumSimilarity);
    (document.getElementById("memory-query-budget") as HTMLInputElement).value = String(s.queryBudgetBytes);
    (document.getElementById("memory-reflection-candidates") as HTMLInputElement).value = String(s.reflectionCandidateBudgetBytes);
  }

  function renderBanner(data: MemoryOverviewPayload): void {
    const svc = data.runtime.service;
    bannerResume.hidden = true;
    if (svc.state !== "idle") {
      banner.hidden = false;
      banner.dataset.tone = svc.state === "auth_failed" || svc.state === "config_error" ? "error" : "warn";
      bannerTitle.textContent = "记忆反思服务退避中";
      bannerDesc.textContent = [
        `最近异常类别：${failureCategoryLabel(svc.category)}`,
        svc.failures > 0 ? `连续失败 ${fmtNum(svc.failures)} 次` : null,
        svc.retryAt ? `预计重试：${fmtTime(svc.retryAt)}` : "请检查反思任务诊断或模型配置后恢复服务",
      ]
        .filter(Boolean)
        .join(" · ");
      bannerResume.hidden = false;
      return;
    }
    if (!data.configured) {
      banner.hidden = false;
      banner.dataset.tone = "warn";
      bannerTitle.textContent = "尚未配置记忆反思模型";
      bannerDesc.textContent = "请在顶部“记忆设置”中选择反思模型（可复用上下文压缩模型），启用每三天一次的定期反思或手动整理。";
      return;
    }
    banner.hidden = true;
  }

  function renderRuntimeOverview(data: MemoryOverviewPayload): void {
    const rt = data.runtime;
    const ls = data.loadStatus;
    const intervalText =
      data.settings.intervalHours === 24
        ? "每天一次"
        : data.settings.intervalHours === 72
          ? "每三天一次"
          : `每 ${data.settings.intervalHours} 小时`;

    const loadNote =
      ls.state === "retrieved"
        ? `超出预算 ${fmtBytes(ls.budgetBytes)} · 按相关性检索`
        : ls.state === "loaded"
          ? `预算 ${fmtBytes(ls.budgetBytes)} · 可全量加载（${ls.pressureRatio}%）`
          : `加载预算 ${fmtBytes(ls.budgetBytes)} · 当前无有效记忆`;

    const nextText = !data.settings.autoReflect
      ? "自动整理已关闭"
      : rt.nextReflectionAt
        ? `下次计划：${fmtTime(rt.nextReflectionAt)}`
        : "等待计划初始化";

    const metrics: Array<{ label: string; value: string; sub: string; warn?: boolean }> = [
      {
        label: "有效记忆",
        value: fmtNum(rt.activeEntryCount),
        sub: `待反思原始消息 ${fmtNum(rt.pendingMessageCount)} 条 · 游标 #${fmtNum(rt.lastProcessedSequence)}`,
      },
      {
        label: "关联人物",
        value: fmtNum(rt.linkedPersonCount),
        sub: `有效人物印象 ${fmtNum(rt.activeImpressionCount)} 份`,
      },
      {
        label: "当前记忆大小",
        value: fmtBytes(ls.totalBytes),
        sub: loadNote,
      },
      {
        label: `反思周期（${intervalText}）`,
        value: rt.lastReflectedAt ? fmtTime(rt.lastReflectedAt).split(" ")[0]! : "未执行",
        sub: `上次：${fmtTime(rt.lastReflectedAt)} · ${nextText}`,
      },
    ];

    runtimeOverview.replaceChildren(
      ...metrics.map(m => {
        const card = el("div", "", "context-metric");
        const dt = el("span", m.label, "context-metric-label");
        const dd = el("strong", m.value, `context-metric-value${m.warn ? " is-warn" : ""}`);
        const sub = el("small", m.sub, "context-metric-sub");
        card.append(dt, dd, sub);
        return card;
      }),
    );
  }

  function syncRebuildButton(): void {
    rebuildIndex.disabled = rebuildingIndex || !indexEnabled;
  }

  function renderIndex(index: IndexStatus): void {
    if (indexTimer !== undefined) window.clearTimeout(indexTimer);
    indexTimer = undefined;
    if (currentData) currentData.index = index;
    indexEnabled = index.enabled;
    syncRebuildButton();
    const av = index.availability;
    const coverage = index.total ? Math.round((100 * index.indexed) / index.total) : 0;
    if (av?.code === "database_error") {
      indexStatus.textContent = "数据库异常 · 无法访问向量索引表或读取记忆状态 · 使用人物关联与文字检索";
    } else if (!index.enabled) {
      indexStatus.textContent = [
        "未启用",
        av ? availabilityReasonLabel(av) : null,
        index.providerId ? providerLabel(index.providerId) : null,
        index.modelId ? `模型 ${index.modelId}` : null,
        "使用人物关联与文字检索",
      ]
        .filter(Boolean)
        .join(" · ");
    } else {
      const state = av
        ? availabilityReasonLabel(av)
        : { disabled: "未启用", empty: "等待有效记忆", building: "正在构建", ready: "就绪", degraded: "部分索引异常" }[index.state];
      indexStatus.textContent = [
        state,
        index.providerId ? providerLabel(index.providerId) : null,
        index.modelId,
        index.dimensions ? `${index.dimensions} 维` : null,
        `覆盖 ${fmtNum(index.indexed)}/${fmtNum(index.total)}（${coverage}%） · 待处理 ${fmtNum(index.pending)} · 失败 ${fmtNum(index.failed)}`,
        index.lastError ? `最近异常 ${failureCategoryLabel(index.lastError)}` : null,
        index.retryAt ? `下次重试 ${fmtTime(new Date(index.retryAt).toISOString())}` : null,
        index.lastDurationMs !== null ? `最近请求 ${index.lastDurationMs} ms` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    }

    if (indexDiagnostics) {
      indexDiagnostics.replaceChildren();
      if (av?.code === "database_error") {
        const box = el("div", "", "context-validation-box");
        box.append(
          el("strong", "数据库异常 · 无法读取或更新向量索引状态"),
          el("p", "当前已自动回退到人物关联与文字检索；请检查数据库迁移状态与读写权限。"),
        );
        indexDiagnostics.append(box);
      } else if (av?.code === "dimension_mismatch" && !index.lastDiagnostic) {
        const box = el("div", "", "context-validation-box");
        box.append(
          el("strong", availabilityReasonLabel(av)),
          el(
            "p",
            `Provider：${providerLabel(av.providerId ?? index.providerId)} · 模型 ID：${av.modelId ?? index.modelId ?? "未记录"} · 请检查模型服务中的“指定向量维度”配置，或在记忆设置中点击“重建语义索引”。`,
          ),
        );
        indexDiagnostics.append(box);
      }
      if (index.lastDiagnostic) {
        indexDiagnostics.append(renderEmbeddingDiagnosticCard(index.lastDiagnostic));
      }
      if (index.lastSearchDiagnostic) {
        indexDiagnostics.append(renderEmbeddingDiagnosticCard(index.lastSearchDiagnostic));
      }
      indexDiagnostics.hidden = indexDiagnostics.children.length === 0;
    }

    if (index.enabled && index.pending > 0 && location.hash === "#/model/memory") {
      indexTimer = window.setTimeout(async () => {
        if (location.hash !== "#/model/memory") return;
        try {
          const data = await api<{ index: IndexStatus }>("/api/v1/memory/index");
          if (location.hash === "#/model/memory") renderIndex(data.index);
        } catch (err) {
          if (location.hash === "#/model/memory") {
            setFeedback(err instanceof Error ? err.message : "读取语义索引失败", true);
          }
        }
      }, Math.max(1200, Math.min(15_000, (index.retryAt ?? 0) - Date.now())));
    }
  }

  function renderMemoryOverview(data: MemoryOverviewPayload): void {
    const ov = data.memoryOverview;
    overviewUpdated.textContent = ov.updatedAt && ov.status !== "empty" ? `最后更新：${fmtTime(ov.updatedAt)}` : "";
    overviewBox.replaceChildren();
    if (ov.status === "active" && ov.content) {
      const prose = el("div", ov.content, "memory-overview-prose");
      overviewBox.append(prose);
      const coverage = ov.coverage;
      if (coverage && (coverage.memories < coverage.totalMemories || coverage.impressions < coverage.totalImpressions)) {
        overviewBox.append(el("p", `本次概览覆盖 ${coverage.memories}/${coverage.totalMemories} 条记忆 · ${coverage.impressions}/${coverage.totalImpressions} 份人物印象`, "context-note"));
      }
      return;
    }
    if (ov.status === "stale") {
      const stale = el(
        "p",
        "相关记忆已被纠正、遗忘或因来源变更失效，原概览已停止展示；将在下次定期反思或点击顶部“手动整理”后更新。",
        "memory-empty-state is-stale",
      );
      overviewBox.append(stale);
      return;
    }
    overviewBox.append(
      el("p", "尚未生成记忆概览。完成首次记忆反思后，将在此以自然语言呈现星尘沉淀的长期认知。", "memory-empty-state"),
    );
  }

  function renderEntries(data: MemoryOverviewPayload): void {
    const filtered = data.entries.filter(item => {
      if (currentFilter === "active") return item.status === "active";
      if (currentFilter === "inactive") return item.status !== "active";
      return true;
    });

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
        const card = el("button", "", "memory-entry-card");
        card.type = "button";
        card.addEventListener("click", () => {
          void openEntryDetail(entry.id);
        });

        const body = el("p", entry.content, "memory-entry-text");
        const meta = el("div", "", "memory-entry-meta");

        const left = el("div", "", "memory-entry-tags");
        const badge = el(
          "span",
          statusLabel(entry.status),
          `memory-tag${entry.status === "active" ? " is-active" : " is-muted"}`,
        );
        left.append(badge);
        if (entry.origin === "user_corrected") {
          left.append(el("span", "用户已纠正", "memory-tag is-corrected"));
        }
        for (const p of entry.people) {
          left.append(el("span", p.displayName, "memory-person-pill"));
        }

        const right = el(
          "small",
          `v${entry.version} · ${entry.sourceCount} 条来源 · 更新于 ${fmtTime(entry.updatedAt)}`,
          "memory-entry-time",
        );
        meta.append(left, right);
        card.append(body, meta);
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
      cyclesSummary.textContent = "正在执行记忆反思周期…";
      cyclesBar.dataset.state = "active";
    } else if (activeOrFailed.some(c => c.status === "failed")) {
      cyclesSummary.textContent = `存在 ${activeOrFailed.filter(c => c.status === "failed").length} 个异常反思周期，点击可查看诊断或重试`;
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
        row.addEventListener("click", () => {
          void openCycleDetail(cycle.id);
        });

        const main = el("div", "", "context-job-main");
        const title = el(
          "strong",
          `${triggerLabel(cycle.triggerKind)} · ${statusLabel(cycle.status)}`,
        );
        const detail = el(
          "span",
          `游标 #${cycle.startCursor} → #${cycle.currentCursor}（目标 #${cycle.targetSequence}） · 批次 ${cycle.batchCount} · 更新印象 ${cycle.updatedImpressions} · 调用 ${cycle.attemptCount} 次`,
          "context-job-meta",
        );
        main.append(title, detail);

        const right = el(
          "small",
          cycle.error ? `错误：${failureCategoryLabel(cycle.error)}` : fmtTime(cycle.finishedAt ?? cycle.createdAt),
          `context-job-time${cycle.status === "failed" ? " is-error" : ""}`,
        );
        row.append(main, right);
        return row;
      }),
    );
  }

  async function refresh(silent = false): Promise<void> {
    if (loading) return;
    loading = true;
    try {
      const data = await api<MemoryOverviewPayload>("/api/v1/memory");
      currentData = data;
      renderBanner(data);
      renderRuntimeOverview(data);
      renderIndex(data.index);
      renderMemoryOverview(data);
      renderEntries(data);
      renderCycles(data);
      if (!silent) setFeedback("");

      const hasRunning = data.cycles.some(c => c.status === "pending" || c.status === "processing");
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
    }
  }

  async function openEntryDetail(entryId: string, generation?: number): Promise<void> {
    const target = beginDetail("记忆详情", "正在读取详情…", generation);
    try {
      const detail = await api<EntryDetailPayload>(`/api/v1/memory/entries/${encodeURIComponent(entryId)}`);
      if (!target.active()) return;
      if (generation === undefined) target.show("");
      const { entry, versions, sources } = detail;
      detailSubtitle.textContent = `版本 v${entry.version} · ${statusLabel(entry.status)} · 更新于 ${fmtTime(entry.updatedAt)}`;
      detailSubtitle.hidden = false;

      const bodyCard = el("section", "", "memory-detail-section");
      bodyCard.append(el("h3", "记忆正文"), el("p", entry.content, "memory-detail-prose"));

      if (entry.people.length) {
        const peopleRow = el("div", "", "memory-detail-people");
        peopleRow.append(el("span", "关联人物：", "memory-muted-inline"));
        for (const p of entry.people) {
          const link = el("a", `${p.displayName}（前往人物与群组）`, "text-link");
          link.href = "#/model/people";
          link.addEventListener("click", () => closeModal(detailDialog));
          peopleRow.append(link);
        }
        bodyCard.append(peopleRow);
      }

      if (entry.status === "active") {
        const actionWrap = el("div", "", "memory-detail-actions");
        const editBox = el("div", "", "memory-edit-box");
        editBox.hidden = true;
        const textarea = el("textarea", "", "memory-edit-textarea");
        textarea.rows = 4;
        textarea.maxLength = 6000;
        textarea.value = entry.content;
        const editBtns = el("div", "", "model-actions");
        const saveEditBtn = el("button", "保存纠正", "setup-primary");
        saveEditBtn.type = "button";
        const cancelEditBtn = el("button", "取消", "setup-secondary");
        cancelEditBtn.type = "button";
        cancelEditBtn.addEventListener("click", () => {
          editBox.hidden = true;
          textarea.value = entry.content;
        });
        saveEditBtn.addEventListener("click", async () => {
          const nextText = textarea.value.trim();
          if (!nextText) {
            target.show("记忆正文不能为空。", "error");
            return;
          }
          saveEditBtn.disabled = true;
          try {
            await api(`/api/v1/memory/entries/${encodeURIComponent(entry.id)}`, "PUT", {
              content: nextText,
              expectedVersion: entry.version,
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
          }
        });
        editBtns.append(saveEditBtn, cancelEditBtn);
        editBox.append(
          el("p", "人工纠正后的记忆会受到保护，后续定期反思在没有新增事实证据时不会覆盖您的修正。", "context-note"),
          textarea,
          editBtns,
        );

        const openEditBtn = el("button", "纠正内容", "setup-secondary");
        openEditBtn.type = "button";
        openEditBtn.addEventListener("click", () => {
          editBox.hidden = !editBox.hidden;
          if (!editBox.hidden) textarea.focus();
        });

        const forgetBtn = el("button", "逻辑遗忘", "setup-secondary");
        forgetBtn.type = "button";
        forgetBtn.addEventListener("click", async () => {
          forgetBtn.disabled = true;
          try {
            await api(`/api/v1/memory/entries/${encodeURIComponent(entry.id)}/forget`, "POST", {
              expectedVersion: entry.version,
            });
            await refresh(true);
            if (target.active()) {
              actionWrap.remove();
              target.show("已将该条记忆标记为逻辑遗忘（原始聊天历史未删除）。", "ok");
              await openEntryDetail(entry.id, target.generation);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "逻辑遗忘失败", "error");
          } finally {
            forgetBtn.disabled = false;
          }
        });

        const bar = el("div", "", "model-actions");
        bar.append(openEditBtn, forgetBtn);
        actionWrap.append(bar, editBox);
        bodyCard.append(actionWrap);
      }

      const sourcesSec = el("section", "", "memory-detail-section");
      sourcesSec.append(el("h3", `可追溯证据来源（${sources.length} 条）`));
      if (!sources.length) {
        sourcesSec.append(el("p", "暂无可用来源记录。", "memory-empty-state"));
      } else {
        for (const src of sources) {
          const item = el("article", "", "memory-source-item");
          const head = el(
            "header",
            [
              src.channelId === "qq-bot" ? "QQ" : src.channelId === "web" ? "Web" : src.channelId || "未知渠道",
              src.conversationTitle,
              src.senderName || src.sender || (src.role === "assistant" ? "Stardust" : "用户"),
              src.createdAt ? fmtTime(src.createdAt) : "",
              !src.available ? "（来源已失效）" : "",
            ]
              .filter(Boolean)
              .join(" · "),
            "memory-source-head",
          );
          const body = el("p", src.content ?? "（原始消息已删除或不可用）", "memory-source-body");
          item.append(head, body);
          sourcesSec.append(item);
        }
      }

      const historySec = el("section", "", "memory-detail-section");
      historySec.append(el("h3", `修订历史（${versions.length} 个版本）`));
      for (const ver of versions) {
        const vRow = el("div", "", "memory-version-item");
        vRow.append(
          el(
            "small",
            `v${ver.version} · ${actorLabel(ver.actor)} · ${statusLabel(ver.status)} · ${fmtTime(ver.createdAt)}`,
            "memory-source-head",
          ),
          el("p", ver.content, "memory-source-body"),
        );
        historySec.append(vRow);
      }

      detailContent.replaceChildren(bodyCard, sourcesSec, historySec);
    } catch (err) {
      target.show(err instanceof Error ? err.message : "读取记忆详情失败", "error");
    }
  }

  async function openCycleDetail(cycleId: string, generation?: number): Promise<void> {
    const target = beginDetail("反思周期与模型调用诊断", "正在读取诊断…", generation);
    try {
      const { cycle, attempts } = await api<CycleDetailPayload>(`/api/v1/memory/cycles/${encodeURIComponent(cycleId)}`);
      if (!target.active()) return;
      if (generation === undefined) target.show("");
      detailSubtitle.textContent = `${triggerLabel(cycle.triggerKind)} · ${statusLabel(cycle.status)} · 游标 #${cycle.startCursor} → #${cycle.currentCursor}（目标 #${cycle.targetSequence}）`;
      detailSubtitle.hidden = false;

      const headSec = el("section", "", "memory-detail-section");
      headSec.append(
        el(
          "p",
          `当前阶段：${stageLabel(cycle.phase)} · 已完成综合批次：${cycle.batchCount} · 更新人物印象：${cycle.updatedImpressions} · 概览已更新：${cycle.overviewUpdated ? "是" : "否"}`,
          "context-note",
        ),
      );
      if (cycle.error) {
        headSec.append(el("p", `最近错误：${failureCategoryLabel(cycle.error)}`, "context-note"));
      }
      if (cycle.status === "failed") {
        const retryBtn = el("button", "重试该反思周期", "setup-primary");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", async () => {
          retryBtn.disabled = true;
          try {
            await api(`/api/v1/memory/cycles/${encodeURIComponent(cycle.id)}/retry`, "POST");
            void refresh(true);
            if (target.active()) {
              retryBtn.remove();
              target.show("已重新加入反思队列。", "ok");
              await openCycleDetail(cycle.id, target.generation);
            }
          } catch (err) {
            target.show(err instanceof Error ? err.message : "重试失败", "error");
          } finally {
            retryBtn.disabled = false;
          }
        });
        headSec.append(retryBtn);
      }

      const attemptsSec = el("section", "", "memory-detail-section");
      attemptsSec.append(el("h3", `模型调用记录（${attempts.length} 次）`));
      if (!attempts.length) {
        attemptsSec.append(el("p", "本周期无需发起模型请求。", "memory-empty-state"));
      } else {
        for (const a of attempts) {
          const card = el("article", "", "memory-source-item");
          const personNote = a.targetPerson ? ` · 目标人物：${a.targetPerson.displayName}` : "";
          const streamNote =
            a.requestStream === true
              ? "流式 (stream=true)"
              : a.requestStream === false
                ? "非流式 (stream=false)"
                : "历史未记录";
          const durationNote = typeof a.durationMs === "number" ? `${fmtNum(a.durationMs)} ms` : "历史未记录";
          card.append(
            el(
              "header",
              `#${a.attemptNumber} · ${stageLabel(a.stage)}${personNote} · ${statusLabel(a.status)} · 模型：${a.modelId ?? "未记录"}`,
              "memory-source-head",
            ),
            el(
              "p",
              `请求协议：${streamNote} · 耗时：${durationNote} · 输入：${a.inputBytes !== null ? fmtBytes(a.inputBytes) : "—"} · 输出：${a.outputBytes !== null ? fmtBytes(a.outputBytes) : "—"} · 结束原因：${a.finishReason ?? "—"} · 时间：${fmtTime(a.startedAt)} → ${fmtTime(a.finishedAt)}`,
              "context-note",
            ),
          );
          if (a.validationError) {
            const vbox = el("div", "", "context-validation-box");
            vbox.append(
              el("strong", `协议校验失败 [${a.validationError.code}]`),
              el("p", a.validationError.message),
            );
            card.append(vbox);
          } else if (a.errorDiagnostic) {
            const d = a.errorDiagnostic;
            const vbox = el("div", "", "context-validation-box");
            vbox.append(
              el("strong", `模型请求失败 · ${failureCategoryLabel(d.category)}`),
              el(
                "p",
                `模型 ID：${d.modelId ?? a.modelId ?? "未记录"} · 请求协议：${d.stream ? "流式 (stream=true)" : "非流式 (stream=false)"} · 请求耗时：${fmtNum(d.durationMs)} ms`,
              ),
              el(
                "p",
                `HTTP 状态码：${d.status !== null ? String(d.status) : "未返回（连接阶段或超时）"} · 网络错误类别：${d.networkCategory ? failureCategoryLabel(d.networkCategory) : "无（已建立 HTTP 响应或非网络层故障）"}`,
              ),
              el("p", `Provider 错误码/类型：${formatCodeAndType(d.code, d.type)}`),
              el("p", `Provider 错误信息：${d.message ?? "服务商未返回可读错误说明（或因包含敏感上下文已脱敏省略）"}`),
            );
            if (d.retryAfterMs !== null) {
              vbox.append(el("p", `服务商建议重试等待：${fmtNum(d.retryAfterMs)} ms`));
            }
            card.append(vbox);
          } else if (a.legacyErrorWithoutDiagnostic || (a.status === "failed" && a.error)) {
            const vbox = el("div", "", "context-validation-box");
            vbox.append(
              el("strong", `调用异常 · ${failureCategoryLabel(a.error)}`),
              el(
                "p",
                a.legacyErrorWithoutDiagnostic
                  ? `历史记录缺少详细诊断信息：该失败记录产生于详细错误诊断启用之前，数据库仅保留了顶层失败类别（${a.error ?? "未知"}），未记录 HTTP 状态码、Provider 错误码/错误信息、网络错误类别、流式协议标记与单次请求耗时。点击上方“重试该反思周期”可从当前游标恢复执行并采集完整诊断。`
                  : "本次执行未产生上游协议错误详情，将按周期状态重试或等待人工检查。",
              ),
            );
            card.append(vbox);
          } else if (a.error) {
            card.append(el("p", `调用异常：${failureCategoryLabel(a.error)}`, "context-note"));
          }

          const disclosures = el("div", "", "context-attempt-disclosures");
          for (const [label, payload] of [
            ["查看反思提示词", a.promptText],
            ["查看模型实际输入", a.inputText],
            [`查看最终模型输出${a.rawOutputClipped ? "（已截断）" : ""}`, a.rawOutput],
          ] as const) {
            if (!payload) continue;
            const det = el("details", "", "context-attempt-disclosure");
            det.append(el("summary", label));
            const pre = el("pre", payload, "context-attempt-pre");
            det.append(pre);
            disclosures.append(det);
          }
          card.append(disclosures);
          attemptsSec.append(card);
        }
      }

      detailContent.replaceChildren(headSec, attemptsSec);
    } catch (err) {
      target.show(err instanceof Error ? err.message : "读取周期诊断失败", "error");
    }
  }

  for (const btn of filterButtons) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.memoryFilter as "active" | "inactive" | "all";
      currentFilter = mode;
      if (currentData) renderEntries(currentData);
    });
  }

  showHistoryBtn.addEventListener("click", () => {
    showCompletedCycles = !showCompletedCycles;
    if (currentData) renderCycles(currentData);
  });

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const openTrigger = target.closest<HTMLElement>("[data-memory-open]");
    if (openTrigger) {
      const dialogId = openTrigger.dataset.memoryOpen;
      if (dialogId === "memory-settings-dialog") {
        if (currentData) populateSettingsForm(currentData);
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
    retrievalResult.replaceChildren();
    syncRetrievalControls();
  }
  retrievalPersonFind.addEventListener("click", () => { void loadRetrievalPeople(retrievalPersonSearch.value.trim(), 0); });
  retrievalPersonSearch.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    retrievalPersonFind.click();
  });
  retrievalPersonPrevious.addEventListener("click", () => { void loadRetrievalPeople(retrievalPeopleSearch, Math.max(0, retrievalPeopleOffset - retrievalPeoplePageSize)); });
  retrievalPersonNext.addEventListener("click", () => { void loadRetrievalPeople(retrievalPeopleSearch, retrievalPeopleOffset + retrievalPeoplePageSize); });
  retrievalForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (retrievalRequest || retrievalPeopleRequest) return;
    const query = retrievalQuery.value;
    const hasQuery = Boolean(query.trim());
    retrievalResult.replaceChildren();
    if (!hasQuery || new TextEncoder().encode(query).byteLength > 8_000) {
      retrievalFeedback.capture().show(
        hasQuery ? "查询文本超过 8,000 UTF-8 字节，请缩短后重试。" : "请输入查询文本。",
        "error",
      );
      retrievalQuery.focus();
      return;
    }
    const controller = new AbortController();
    retrievalRequest = controller;
    const target = retrievalFeedback.capture();
    syncRetrievalControls();
    target.show("正在检索…");
    try {
      const data = await api<RetrievalTest>("/api/v1/memory/retrieval-test", "POST", {
        query,
        personId: retrievalPerson.value || undefined,
        forceRetrieval: (document.getElementById("memory-force-retrieval") as HTMLInputElement).checked,
        useEmbedding: (document.getElementById("memory-test-embedding") as HTMLInputElement).checked,
      }, controller.signal);
      if (controller.signal.aborted || !target.active()) return;
      const { summary } = data;
      const strategy = { empty: "没有有效记忆", full: "全量加载", hybrid: "混合检索", fallback: "降级检索" }[summary.strategy];
      const labels = { person: "人物关联", semantic: "语义向量", text: "文字匹配", full: "全量加载", fallback: "降级加载" };
      const reasonText = summary.fallbackReason
        ? fallbackReasonLabel(summary.fallbackReason, summary.indexAvailability)
        : null;
      target.show([
        strategy, `共 ${summary.durationMs} ms`,
        summary.embeddingCalled ? `Embedding ${summary.modelId ?? ""} · ${summary.embeddingDurationMs} ms` : "未调用 Embedding",
        reasonText,
      ].filter(Boolean).join(" · "));
      const formatted = (title: string, content: string) => {
        const section = el("details", "", "context-attempt-disclosure");
        section.append(el("summary", title), el("pre", content, "context-attempt-pre"));
        return section;
      };
      const av = summary.indexAvailability;
      if (summary.embeddingDiagnostic || (av && !av.searchable && summary.fallbackReason !== "embedding_not_requested")) {
        const diagSec = el("details", "", "context-attempt-disclosure");
        diagSec.open = true;
        diagSec.append(el("summary", "向量索引与 Embedding 诊断"));
        const diagBody = el("div", "", "context-tech-body");
        if (av) {
          diagBody.append(
            el(
              "p",
              [
                `索引可用性：${availabilityReasonLabel(av)}`,
                av.providerId ? `Provider：${providerLabel(av.providerId)}` : null,
                av.modelId ? `模型 ID：${av.modelId}` : null,
                av.dimensions ? `索引维度：${av.dimensions} 维` : null,
                `覆盖 ${fmtNum(av.indexed)}/${fmtNum(av.total)} · 待处理 ${fmtNum(av.pending)} · 失败 ${fmtNum(av.failed)}`,
              ]
                .filter(Boolean)
                .join(" · "),
            ),
          );
        }
        if (summary.embeddingDiagnostic) {
          diagBody.append(renderEmbeddingDiagnosticCard(summary.embeddingDiagnostic));
        }
        diagSec.append(diagBody);
        retrievalResult.append(diagSec);
      }
      retrievalResult.append(formatted("实际查询文本", data.query || "（无）"), formatted("最终 Memory XML", data.xml));
      for (const item of data.candidates) {
        const row = el("article", "", "memory-source-item");
        const disposition = { selected: "已选入", budget: "超出预算", limit: "达到候选数量上限", duplicate: "与人物印象的文字重复" }[item.result];
        row.append(el("header", [
          `第 ${item.rank} 位 · v${item.version}`, item.reasons.map(reason => labels[reason]).join("、"),
          item.similarity === null ? null : `相似度 ${item.similarity.toFixed(3)}`, disposition,
        ].filter(Boolean).join(" · "), "memory-source-head"), el("p", item.content, "memory-source-body"));
        retrievalResult.append(row);
      }
      if (!data.candidates.length) retrievalResult.append(el("p", "未召回符合条件的记忆。", "memory-empty-state"));
    } catch (err) {
      if (!controller.signal.aborted) {
        target.show(err instanceof Error ? err.message : "检索测试失败", "error");
      }
    } finally {
      if (retrievalRequest === controller) {
        retrievalRequest = undefined;
        syncRetrievalControls();
      }
    }
  });

  rebuildIndex.addEventListener("click", async () => {
    if (rebuildingIndex || rebuildIndex.disabled) return;
    rebuildingIndex = true;
    syncRebuildButton();
    const target = settingsFeedback.capture();
    target.show("正在提交重建请求…");
    try {
      const data = await api<{ index: IndexStatus }>("/api/v1/memory/index/rebuild", "POST", {});
      renderIndex(data.index);
      target.show("已安排后台重建语义索引。", "ok");
    } catch (err) {
      target.show(err instanceof Error ? err.message : "重建失败", "error");
    } finally {
      rebuildingIndex = false;
      syncRebuildButton();
    }
  });

  loadModelsBtn.addEventListener("click", async () => {
    loadModelsBtn.disabled = true;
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
      loadModelsBtn.disabled = false;
    }
  });

  settingsForm.addEventListener("submit", async event => {
    event.preventDefault();
    const hours =
      intervalPreset.value === "custom" ? Number(intervalHoursInput.value) : Number(intervalPreset.value);
    const payload = {
      autoReflect: (document.getElementById("memory-auto-reflect") as HTMLInputElement).checked,
      intervalHours: hours,
      modelId: modelInput.value.trim(),
      stream: (document.getElementById("memory-stream") as HTMLInputElement).checked,
      prompt: (document.getElementById("memory-prompt") as HTMLTextAreaElement).value.trim(),
      inputBudgetBytes: Number((document.getElementById("memory-input-budget") as HTMLInputElement).value),
      maxOutputTokens: Number((document.getElementById("memory-output-tokens") as HTMLInputElement).value),
      loadBudgetBytes: Number((document.getElementById("memory-load-budget") as HTMLInputElement).value),
      semanticEnabled: (document.getElementById("memory-semantic-enabled") as HTMLInputElement).checked,
      candidateLimit: Number((document.getElementById("memory-candidate-limit") as HTMLInputElement).value),
      minimumSimilarity: Number((document.getElementById("memory-minimum-similarity") as HTMLInputElement).value),
      queryBudgetBytes: Number((document.getElementById("memory-query-budget") as HTMLInputElement).value),
      reflectionCandidateBudgetBytes: Number((document.getElementById("memory-reflection-candidates") as HTMLInputElement).value),
    };
    const target = settingsFeedback.capture();
    target.show("正在保存…");
    try {
      await api("/api/v1/memory/settings", "PUT", payload);
      target.show("记忆设置已保存。", "ok");
      await refresh(true);
      if (target.active() && currentData) populateSettingsForm(currentData);
    } catch (err) {
      target.show(err instanceof Error ? err.message : "保存失败，请检查数值范围。", "error");
    }
  });

  bannerResume.addEventListener("click", async () => {
    bannerResume.disabled = true;
    try {
      await api("/api/v1/memory/service/resume", "POST", {});
      setFeedback("记忆反思服务已恢复。");
      await refresh(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "恢复服务失败", true);
    } finally {
      bannerResume.disabled = false;
    }
  });

  reflectNowBtn?.addEventListener("click", async () => {
    reflectNowBtn.disabled = true;
    try {
      await api("/api/v1/memory/reflect", "POST", {});
      setFeedback("已触发手动记忆反思。");
      await refresh(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "触发手动整理失败", true);
    } finally {
      reflectNowBtn.disabled = false;
    }
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  function syncRoute(): void {
    if (location.hash === "#/model/memory") {
      void refresh(true);
    } else {
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      if (indexTimer !== undefined) window.clearTimeout(indexTimer);
      pollTimer = indexTimer = undefined;
    }
  }

  window.addEventListener("hashchange", syncRoute);
  syncRoute();
}
