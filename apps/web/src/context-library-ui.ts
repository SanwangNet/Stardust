import {
  closeModal,
  createAttrTag,
  createCollapsiblePayload,
  createStatusTag,
  createThinBar,
  inlineNotice,
  modalNotice,
  openModal,
  type StatusTagTone,
} from "./modal-ui.js";
type Planning = {
  minRecords: number;
  minBytes: number;
  maxWaitMs: number;
  maxRecords: number;
  maxInputBytes: number;
  maxGapMs: number;
};

type TriggerPolicy = {
  type: "ratio" | "count";
  value: number;
};

type Settings = {
  modelId: string;
  synthesisPrompt: string;
  organizePrompt: string;
  stream: boolean;
  capacity: number;
  trigger?: TriggerPolicy;
  triggerRatio?: number;
  organizeThreshold: number;
  assemblyBudgetBytes?: number;
  autoOrganize: boolean;
  globalOverrides?: {
    capacity: boolean;
    trigger: boolean;
    organizeThreshold: boolean;
  };
  planning: Planning;
};

type ChannelSettingItem = {
  channelId: string;
  name: string;
  defaultCapacity?: number;
  defaultTrigger?: TriggerPolicy;
  defaultTriggerRatio?: number;
  defaultOrganizeThreshold?: number;
  capacityOverride: number | null;
  triggerOverride?: TriggerPolicy | null;
  triggerRatioOverride?: number | null;
  organizeThresholdOverride?: number | null;
};

type ConversationSummary = {
  id: string;
  title: string;
  rawTitle: string;
  channelId: string;
  conversationType: string | null;
  shortCount: number;
  archived: number;
  evictedCount?: number;
  totalMessages: number;
};

type TaskSummary = {
  id: string;
  kind: "synthesize" | "organize" | string;
  status: string;
  error: string | null;
  organizeOutcome?: string | null;
  attempts?: number;
  createdAt: string;
  finishedAt: string | null;
  beforeBytes: number | null;
  afterBytes: number | null;
};

type ScopeSummary = {
  id: string;
  mode: string;
  kind: string;
  title: string;
  channelId: string;
  starcoreId: string;
  shortCount: number;
  archived: number;
  evictedCount?: number;
  capacity: number;
  trigger?: TriggerPolicy;
  triggerRatio: number;
  triggerCount: number;
  longTermPaused?: boolean;
  stateReason?: string | null;
  task: TaskSummary | null;
  conversations: ConversationSummary[];
};

type ChannelSummary = {
  channelId: string;
  starcoreId: string;
  name: string;
  subdivided?: boolean;
  scopeCount?: number;
  shortCount: number;
  archived: number;
  evictedCount?: number;
  capacity: number;
  trigger?: TriggerPolicy;
  triggerRatio?: number;
  triggerCount?: number;
  excess: number;
  entryCount: number;
  archivedEntryCount: number;
  longBytes: number;
  longTermPaused?: boolean;
  longTermPressure?: boolean;
  organizeConverged?: boolean;
  conversationCount: number;
  processing: number;
  queued: number;
  failed: number;
  reason: string | null;
  lastOrganizedAt: string | null;
  lastOrganizeBefore: number | null;
  lastOrganizeAfter: number | null;
  lastOrganizeOutcome?: string | null;
  task: TaskSummary | null;
  conversations: ConversationSummary[];
  scopes?: ScopeSummary[];
};

type PlanValidationDiagnostic = {
  code: string;
  message: string;
  operationIndex?: number;
  operationType?: string;
  field?: string;
  relatedIds?: string[];
  uncoveredIds?: string[];
  expectedVersion?: number;
  actualVersion?: number;
  position?: number;
  line?: number;
  column?: number;
  markdownWrapped?: boolean;
  likelyTruncated?: boolean;
};

type AttemptView = {
  id: string;
  attemptNumber: number;
  conversationId: string | null;
  conversationTitle: string | null;
  modelId?: string | null;
  status: string;
  recordCount: number;
  entryCount: number;
  inputBytes: number | null;
  outputBytes: number | null;
  beforeBytes: number | null;
  afterBytes: number | null;
  finishReason?: string | null;
  outputTruncated?: boolean | null;
  rawOutputClipped?: boolean;
  hasRawOutput?: boolean;
  validationError?: PlanValidationDiagnostic | null;
  promptText?: string | null;
  inputXml?: string | null;
  rawOutput?: string | null;
  outcome: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type JobView = {
  id: string;
  scopeId: string;
  channelId: string | null;
  scopeTitle: string;
  conversationId: string | null;
  conversationTitle?: string | null;
  sourceConversations?: string[];
  kind: "synthesize" | "organize" | string;
  status: string;
  attempts: number;
  error: string | null;
  latestValidationError?: PlanValidationDiagnostic | null;
  organizeOutcome?: string | null;
  proposedBytes?: number | null;
  createdAt: string;
  finishedAt: string | null;
  inputBytes: number | null;
  outputBytes: number | null;
  beforeBytes: number | null;
  afterBytes: number | null;
  recordCount: number;
  entryCount: number;
  attemptHistory?: AttemptView[];
};

type AgentContextSummary = {
  activeShortRecords: number;
  activeLongEntries: number;
  activeLongBytes: number;
  pausedLongEntries: number;
  pausedLongBytes: number;
  pausedScopeCount: number;
  xmlBytes: number;
  estimatedInputBytes: number;
  assemblyBudgetBytes: number;
  overBudget: boolean;
};

type Overview = {
  settings: Settings;
  channelSettings?: ChannelSettingItem[];
  configured: boolean;
  service: { state: string; category: string | null; retryAt: number | null };
  agentContext?: AgentContextSummary;
  channels: ChannelSummary[];
  jobs: JobView[];
};

type EntryView = {
  id: string;
  conversationId: string;
  conversationTitle: string;
  channelId: string;
  version: number;
  content: string;
  updatedAt: string;
  persons: Record<string, string>;
};

type ArchivedEntryView = {
  id: string;
  conversationId: string;
  conversationTitle: string;
  version: number;
  status: string;
  updatedAt: string;
};

type EntryVersionView = {
  version: number;
  status: string;
  createdAt: string;
  content: string | null;
  persons: Record<string, string>;
  sourceAvailable: boolean;
};

type LinkedEntryRef = {
  id: string;
  version: number;
  status: string;
  content: string | null;
};

type ConversationRecordView = {
  id: string;
  sequence: number;
  conversationId: string;
  conversationTitle: string;
  channelId: string;
  starcoreId: string;
  conversationType: string | null;
  role: string;
  status: string;
  content: string;
  createdAt: string;
  sender: string | null;
  personId: string | null;
  identityId: string | null;
  name: string | null;
  nameSource: "observed" | "current" | null;
  activeShortTerm: boolean;
  archived: boolean;
  recordState: "short_term" | "archived" | "history";
  exitReason?: string | null;
  exitedAt?: string | null;
  synthesisOutcome: "retained" | "omitted" | null;
  linkedEntries: LinkedEntryRef[];
};

const statusLabels: Record<string, string> = {
  pending: "排队中",
  processing: "执行中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
  active: "有效",
  forgotten: "已遗忘",
  merged: "已合并",
  invalid: "来源已变更",
};

const organizeOutcomeLabels: Record<string, string> = {
  improved: "有收益",
  no_gain: "无收益（已紧凑）",
  negative_rejected: "负收益（保留原经历）",
  synthesized: "已更新经历",
  omitted: "已省略冗余记录",
};

const messageStatusLabels: Record<string, string> = {
  complete: "已送达",
  pending: "处理中",
  failed: "发送失败",
  unknown: "状态未知",
};

const channelReasons: Record<string, string> = {
  MODEL_NOT_CONFIGURED: "暂缓综合",
  PROVIDER_UNAVAILABLE: "模型连接未就绪",
  FAILED: "有异常任务",
  SYNTHESIZING: "正在综合",
  ORGANIZING: "正在整理",
  QUEUED: "排队等待",
};

const failureLabels: Record<string, string> = {
  AUTH_FAILED: "模型服务鉴权失败",
  MODEL_NOT_FOUND: "指定模型或接口不存在",
  RATE_LIMITED: "模型服务触发限流",
  UPSTREAM_BAD_REQUEST: "模型服务拒绝请求参数",
  UPSTREAM_ERROR: "模型服务返回上游错误",
  UPSTREAM_FORBIDDEN: "模型服务拒绝访问",
  UPSTREAM_PAYLOAD_TOO_LARGE: "请求内容超出模型上限",
  CONTEXT_INPUT_TOO_LARGE: "单批上下文超出输入预算，原始记录与长期经历均已保留",
  INVALID_CONTEXT_PLAN: "模型返回的操作计划格式无效，原始记录已保留",
  CONTEXT_VERSION_CONFLICT: "并发版本变化，已保护现有上下文并等待重规划",
  CONTEXT_SOURCE_CHANGED: "原始来源消息发生变更，已保护现有记录",
  CONTEXT_JOB_CHANGED: "任务状态已更新",
  COMPRESSION_TIMEOUT: "模型响应超时",
  TIMEOUT: "模型请求超时",
  NETWORK_ERROR: "模型服务网络异常",
  DNS_ERROR: "模型服务域名解析失败",
  CONNECTION_REFUSED: "模型服务拒绝连接",
  CONNECTION_INTERRUPTED: "模型服务连接中断",
  CONNECTION_FAILED: "无法建立模型服务连接",
  TLS_ERROR: "模型服务 TLS 握手失败",
  STREAM_INCOMPLETE: "流式响应未完整结束",
  CONFIG_CHANGED: "上下文配置已更新，正在按新设置重试",
  INTERRUPTED: "任务被中断，等待自动恢复",
  CONTEXT_FAILED: "上下文任务执行失败",
};

const bytes = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) ? `${value.toLocaleString()} B` : "—";

const stamp = (value: string | null | undefined) => {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : value;
};

const failureText = (code: string | null | undefined) => (code ? failureLabels[code] ?? code : "");

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload = (await response.json()) as T & { error?: string; message?: string };
  if (!response.ok) {
    const err = new Error(payload.message || payload.error || "REQUEST_FAILED");
    (err as Error & { code?: string }).code = payload.error;
    throw err;
  }
  return payload;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text: string, onClick: () => void, className = "context-text-btn"): HTMLButtonElement {
  const btn = node("button", text, className);
  btn.type = "button";
  btn.addEventListener("click", onClick);
  return btn;
}

function channelIcon(channelId: string, className = "context-channel-icon"): HTMLElement | SVGSVGElement {
  if (typeof document.createElementNS !== "function") {
    return node("span", "", className);
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  const addPath = (d: string) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  };
  if (channelId === "qq-bot") {
    addPath("M7 18.5 3.5 20V6.5A2.5 2.5 0 0 1 6 4h12a2.5 2.5 0 0 1 2.5 2.5v9A2.5 2.5 0 0 1 18 18H7Z");
    addPath("M8.5 9.5h7M8.5 13h4.5");
  } else if (channelId === "web") {
    addPath("M3.5 5.5h17v13h-17z");
    addPath("M3.5 9.5h17M7.5 7.5h.01M10.5 7.5h.01");
  } else {
    addPath("M12 3.5 20.5 12 12 20.5 3.5 12Z");
  }
  return svg;
}

function conversationKindLabel(conv: { channelId: string; conversationType: string | null }): string {
  if (conv.conversationType === "group") return "群聊";
  if (conv.conversationType === "private") return "私聊";
  if (conv.channelId === "web") return "Web 会话";
  return "会话";
}

export function initializeContextLibraryUI(): void {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const rootEl = el("global-content");
  if (!rootEl) return;
  const root: HTMLElement = rootEl;

  const feedback = el("global-feedback");
  const form = el<HTMLFormElement>("context-settings");
  const modelInput = el<HTMLInputElement>("context-model");
  const streamInput = el<HTMLInputElement>("context-stream");
  const synthesisPromptInput = el<HTMLTextAreaElement>("context-synthesis-prompt");
  const organizePromptInput = el<HTMLTextAreaElement>("context-organize-prompt");
  const capacityInput = el<HTMLInputElement>("context-capacity");
  const triggerModeInput = el<HTMLSelectElement>("context-trigger-mode");
  const triggerRatioLabel = el("context-trigger-ratio-label");
  const triggerRatioInput = el<HTMLInputElement>("context-trigger-ratio");
  const resetGlobalDefaultsBtn = el<HTMLButtonElement>("context-reset-global-defaults");
  const thresholdInput = el<HTMLInputElement>("context-organize-threshold");
  const assemblyBudgetInput = el<HTMLInputElement>("context-assembly-budget");
  const autoOrganizeInput = el<HTMLInputElement>("context-auto-organize");
  const channelCapacitiesBox = el("context-channel-capacities");
  const minRecordsInput = el<HTMLInputElement>("context-min-records");
  const maxRecordsInput = el<HTMLInputElement>("context-max-records");
  const minBytesInput = el<HTMLInputElement>("context-min-bytes");
  const maxInputBytesInput = el<HTMLInputElement>("context-max-input");
  const maxWaitInput = el<HTMLInputElement>("context-max-wait");
  const maxGapInput = el<HTMLInputElement>("context-max-gap");
  const detail = el<HTMLDialogElement>("context-detail-dialog");
  const detailContent = el("context-detail-content");

  let data: Overview | undefined;
  let lastLoadedAt: string | null = null;
  let loading = false;
  let dirty = false;
  let pendingGlobalReset = false;
  let showCompletedJobs = false;
  let detailGeneration = 0;
  let savingSettings = false;
  let loadingModels = false;
  let resumingService = false;
  const expandedScopes = new Set<string>();

  const syncGlobalTriggerFieldUI = () => {
    const mode = triggerModeInput?.value === "count" ? "count" : "ratio";
    if (triggerRatioLabel) {
      triggerRatioLabel.textContent = mode === "count" ? "综合触发值（固定条数）" : "综合触发值（1–100%）";
    }
    if (triggerRatioInput) {
      triggerRatioInput.max = mode === "count" ? "200" : "100";
    }
  };
  triggerModeInput?.addEventListener("change", () => {
    dirty = true;
    pendingGlobalReset = false;
    syncGlobalTriggerFieldUI();
  });

  const resolvedPersonNames = new Map<string, string>();

  const serviceBackoffDescription = (): string => {
    if (!data) return "未知";
    const s = data.service;
    if (s.state === "ready") return "正常就绪（无服务级退避）";
    if (s.state === "not_configured") {
      return data.settings.modelId ? "模型连接未就绪（暂缓派发）" : "未配置上下文模型（自动任务已暂停）";
    }
    const untilText = s.retryAt ? `，预计 ${new Date(s.retryAt).toLocaleString()} 自动重试` : "，需手动恢复或更新配置";
    if (s.state === "rate_limited") return `限流退避中${untilText}`;
    if (s.state === "auth_failed") return `鉴权异常已暂停${untilText}`;
    if (s.state === "config_error") return `模型配置异常已暂停${untilText}`;
    if (s.state === "recovery_paused") return `连续故障后已暂停自动恢复${untilText}`;
    return `服务暂不可用退避中${untilText}`;
  };

  const settingsDialog = el<HTMLDialogElement>("context-settings-dialog");
  const detailRegion = detail?.querySelector<HTMLElement>(".context-dialog-feedback");
  const settingsRegion = settingsDialog?.querySelector<HTMLElement>(".context-dialog-feedback");
  const detailNotice = detail && detailRegion ? modalNotice(detail, detailRegion) : undefined;
  const settingsNotice = settingsDialog && settingsRegion ? modalNotice(settingsDialog, settingsRegion) : undefined;
  const pageNotice = feedback ? inlineNotice(feedback) : undefined;
  const tell = (message: string, tone: "info" | "ok" | "error" = "info") => pageNotice?.show(message, tone);

  function detailFeedback(generation: number) {
    const target = detailNotice?.capture();
    const active = () => detail?.open && generation === detailGeneration && (target?.active() ?? true);
    return {
      active,
      show(message: string, tone: "ok" | "error") {
        if (active()) target?.show(message, tone);
      },
    };
  }

  function showDetail(title: string, children: HTMLElement[], subtitleText = ""): number {
    if (!detail || !detailContent) return ++detailGeneration;
    const generation = ++detailGeneration;
    detail.classList.remove("is-session-reader");
    detail.querySelector(".context-reader-toolbar")?.remove();
    const titleEl = el("context-detail-title");
    if (titleEl) titleEl.textContent = title;
    const subtitle = el("context-detail-subtitle");
    if (subtitle) {
      subtitle.textContent = subtitleText;
      subtitle.hidden = !subtitleText;
      if (subtitleText) detail.setAttribute("aria-describedby", subtitle.id);
      else detail.removeAttribute("aria-describedby");
    }
    detailNotice?.reset();
    detailContent.replaceChildren(...children);
    openModal(detail, { onClose: () => { detailGeneration++; } });
    return generation;
  }

  function clearContextButton(conv: ConversationSummary, channel: ChannelSummary): HTMLButtonElement {
    const clear = button("清空此上下文", () => {
      const generation = detailGeneration;
      const target = detailFeedback(generation);
      if (!window.confirm(`确定清空“${conv.title || channel.name}”的短期上下文与长期经历？原始聊天记录会保留。`)) return;
      clear.disabled = true;
      clear.textContent = "正在清空…";
      void request(`/api/v1/context/conversations/${encodeURIComponent(conv.id)}`, "DELETE")
        .then(() => {
          if (target.active()) {
            openSessionRecords(conv, channel, generation);
            target.show("此来源的上下文已清空。", "ok");
          }
          void refresh();
        })
        .catch(() => {
          clear.disabled = false;
          clear.textContent = "清空此上下文";
          target.show("清空失败，请重试。", "error");
        });
    });
    return clear;
  }

  function buildVersionButton(entryId: string): HTMLElement {
    const container = node("div", "", "context-source");
    const openHistory = () => {
      container.replaceChildren(node("p", "正在读取版本记录…", "context-note"));
      void request<{ versions: EntryVersionView[] }>(
        `/api/v1/context/entries/${encodeURIComponent(entryId)}/history`,
      )
        .then((res) => {
          container.replaceChildren();
          const closeBtn = button("收起版本记录", () => {
            container.replaceChildren(button("版本记录", openHistory));
          });
          const tree = node("div", "", "context-source-tree");
          for (const ver of res.versions) {
            const item = node("div", "", "context-source-item");
            item.append(
              node(
                "strong",
                `版本 ${ver.version} · ${statusLabels[ver.status] ?? ver.status} · ${stamp(ver.createdAt)}`,
              ),
              node(
                "p",
                ver.sourceAvailable && ver.content !== null
                  ? ver.content
                  : "该版本的原始来源已变更，正文不再作为有效上下文展示。",
                ver.sourceAvailable ? "global-context-text" : "context-note",
              ),
            );
            tree.append(item);
          }
          container.append(closeBtn, tree);
        })
        .catch(() => {
          container.replaceChildren(node("p", "无法读取版本记录。", "context-error"));
        });
    };
    container.append(button("版本记录", openHistory));
    return container;
  }

  function openChannelLongTerm(channel: ChannelSummary, currentGeneration?: number): void {
    const generation = currentGeneration ?? showDetail(`${channel.name} · 长期上下文`, [
      node("p", "正在读取长期上下文…", "context-note"),
    ]);

    void request<{ entries: EntryView[]; archived: ArchivedEntryView[] }>(
      `/api/v1/context/channels/${encodeURIComponent(channel.channelId)}/entries`,
    )
      .then((res) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        const latestChannel = data?.channels.find((c) => c.channelId === channel.channelId) ?? channel;
        const rows: HTMLElement[] = [];

        const headBar = node("div", "", "context-longterm-head");
        const summary = node("div", "", "context-longterm-summary");
        summary.append(
          node(
            "strong",
            `有效长期经历 ${res.entries.length.toLocaleString()} 条 · 序列化大小 ${bytes(latestChannel.longBytes)}`,
          ),
        );

        const statusParts: string[] = [];
        if (latestChannel.longTermPaused) {
          statusParts.push("当前处于短期综合周期，主 Agent 暂时仅读取短期上下文（综合模型仍可读取与更新已有经历）");
        }
        if (latestChannel.task?.status === "processing" && latestChannel.task.kind === "organize") {
          statusParts.push("正在执行长期整理…");
        } else if (latestChannel.task?.status === "pending" && latestChannel.task.kind === "organize") {
          statusParts.push("长期整理任务排队中…");
        } else if (latestChannel.lastOrganizedAt) {
          const delta =
            latestChannel.lastOrganizeBefore !== null && latestChannel.lastOrganizeAfter !== null
              ? ` · ${bytes(latestChannel.lastOrganizeBefore)} → ${bytes(latestChannel.lastOrganizeAfter)}`
              : "";
          const outcomeNote = latestChannel.lastOrganizeOutcome
            ? `（${organizeOutcomeLabels[latestChannel.lastOrganizeOutcome] ?? latestChannel.lastOrganizeOutcome}）`
            : "";
          statusParts.push(`最近整理：${stamp(latestChannel.lastOrganizedAt)}${delta}${outcomeNote}`);
        } else if (!res.entries.length) {
          statusParts.push("当前暂无可整理的长期经历");
        } else {
          statusParts.push("支持手动整理以合并、精简或遗忘冗余经历");
        }
        if (latestChannel.organizeConverged) {
          statusParts.push("当前大小仍高于目标容量，本版本经历已无更多安全压缩空间");
        }
        summary.append(node("p", statusParts.join(" · "), "context-note"));

        const busy = Boolean(latestChannel.processing || latestChannel.queued || latestChannel.failed);
        const orgBtn = button(
          latestChannel.processing || latestChannel.queued ? "任务进行中…" : "开始整理",
          () => {
            const target = detailFeedback(generation);
            orgBtn.disabled = true;
            orgBtn.textContent = "正在启动…";
            void request<{ jobId: string }>(
              `/api/v1/context/channels/${encodeURIComponent(channel.channelId)}/organize`,
              "POST",
            )
              .then(async () => {
                await refresh();
                if (!target.active()) return;
                const updated = data?.channels.find((c) => c.channelId === channel.channelId) ?? latestChannel;
                openChannelLongTerm(updated, generation);
                target.show("长期整理任务已启动。", "ok");
              })
              .catch(() => {
                orgBtn.disabled = false;
                orgBtn.textContent = "开始整理";
                target.show("当前没有可整理的长期经历，或已有未完成任务。", "error");
              });
          },
          "setup-primary",
        );
        if (!res.entries.length || busy) orgBtn.disabled = true;

        headBar.append(summary, orgBtn);
        rows.push(headBar);

        if (!res.entries.length) {
          rows.push(node("p", `${channel.name} 渠道当前暂无有效长期经历。`, "context-note"));
        } else {
          for (const entry of res.entries) {
            const card = node("article", "", "context-detail-item");
            const head = node("div", "", "context-detail-item-head");
            head.append(
              node("strong", entry.conversationTitle || channel.name),
              node("span", `版本 ${entry.version} · 更新于 ${stamp(entry.updatedAt)}`, "context-note"),
            );
            card.append(head, node("p", entry.content, "global-context-text"));

            const personEntries = Object.entries(entry.persons ?? {});
            if (personEntries.length) {
              const refs = node("details", "", "context-source");
              refs.append(node("summary", "人物引用"));
              for (const [ref, name] of personEntries) {
                refs.append(node("p", `${name} · ${ref}`, "context-note"));
              }
              card.append(refs);
            }

            if (entry.version > 1) {
              card.append(buildVersionButton(entry.id));
            }

            const actions = node("div", "", "context-detail-actions");
            const clear = button("清除此上下文", () => {
              if (!window.confirm("确定清除此条长期经历？原始聊天记录和其他上下文会保留。")) return;
              const target = detailFeedback(generation);
              clear.disabled = true;
              void request(`/api/v1/context/entries/${encodeURIComponent(entry.id)}`, "DELETE")
                .then(() => {
                  void refresh();
                  if (!target.active()) return;
                  card.remove();
                  summary.querySelector("strong")!.textContent = `有效长期经历 ${detailContent.querySelectorAll(".context-detail-item").length.toLocaleString()} 条`;
                  target.show("此条长期经历已清除。", "ok");
                })
                .catch(() => { clear.disabled = false; target.show("清除失败，请重试。", "error"); });
            });
            actions.append(clear);
            card.append(actions);
            rows.push(card);
          }
        }

        if (res.archived.length) {
          const archivedBox = node("details", "", "context-tech-disclosure");
          archivedBox.append(node("summary", `历史归档经历（${res.archived.length}）`));
          const archivedBody = node("div", "", "context-tech-body");
          for (const item of res.archived) {
            const row = node("div", "", "context-source-item");
            row.append(
              node(
                "p",
                `${item.conversationTitle || channel.name} · 版本 ${item.version} · ${statusLabels[item.status] ?? item.status} · ${stamp(item.updatedAt)}`,
              ),
              buildVersionButton(item.id),
            );
            archivedBody.append(row);
          }
          archivedBox.append(archivedBody);
          rows.push(archivedBox);
        }

        detailContent.replaceChildren(...rows);
      })
      .catch(() => {
        if (detail?.open && generation === detailGeneration && detailContent) {
          detailContent.replaceChildren(node("p", "无法读取长期上下文。", "context-error"));
        }
      });
  }

  function openSessionRecords(conv: ConversationSummary, channel: ChannelSummary, currentGeneration?: number): void {
    const generation = currentGeneration ?? showDetail(conv.title || channel.name, [
      node("p", "正在读取上下文记录…", "context-note"),
    ]);

    void request<{ records: ConversationRecordView[] }>(
      `/api/v1/context/conversations/${encodeURIComponent(conv.id)}`,
    )
      .then((res) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        detail.classList.add("is-session-reader");
        detail.querySelector(".context-reader-toolbar")?.remove();

        const records = res.records;
        const shortCount = records.filter((r) => r.recordState === "short_term").length;
        const archivedCount = records.filter((r) => r.recordState === "archived").length;
        const historyCount = records.filter((r) => r.recordState === "history").length;

        const subtitle = el("context-detail-subtitle");
        if (subtitle) {
          const parts = [conversationKindLabel(conv), `活跃短期 ${shortCount} 条`];
          if (archivedCount) parts.push(`无损归档 ${archivedCount} 条`);
          parts.push(`共 ${records.length} 条记录`);
          subtitle.textContent = parts.join(" · ");
          subtitle.hidden = false;
          detail.setAttribute("aria-describedby", subtitle.id);
        }

        let filter: "all" | "short_term" | "archived" | "history" = "all";
        let rawMode = false;

        const toolbar = node("div", "", "context-reader-toolbar");
        if (archivedCount > 0 || historyCount > 0) {
          const select = node("select", "", "context-reader-select");
          select.setAttribute("aria-label", "记录状态筛选");
          select.append(
            new Option(`全部记录 (${records.length})`, "all"),
            new Option(`活跃短期 (${shortCount})`, "short_term"),
          );
          if (archivedCount > 0) select.append(new Option(`无损归档 (${archivedCount})`, "archived"));
          if (historyCount > 0) select.append(new Option(`历史记录 (${historyCount})`, "history"));
          select.addEventListener("change", () => {
            filter = select.value as typeof filter;
            renderRecords();
          });
          toolbar.append(select);
        }

        const rawBtn = button("原始视图", () => {
          rawMode = !rawMode;
          rawBtn.setAttribute("aria-pressed", String(rawMode));
          rawBtn.textContent = rawMode ? "可读视图" : "原始视图";
          renderRecords();
        });
        rawBtn.setAttribute("aria-pressed", "false");
        rawBtn.title = "原始视图展示保存的记录正文、状态与会话内成员标识。";
        toolbar.append(rawBtn, clearContextButton(conv, channel));
        detail.querySelector(".context-reader-toolbar")?.remove();
        detail.querySelector(".context-dialog-head")?.append(toolbar);

        const list = node("div", "", "context-reader-list");
        const aliases = [
          ...new Set(records.map((r) => r.sender).filter((s): s is string => Boolean(s))),
        ];

        const shortSender = (sender: string): string => {
          const prefix = sender.startsWith("成员-") ? "成员-" : "成员 ";
          const value = sender.startsWith("成员-") ? sender.slice(3) : sender;
          let len = Math.min(6, value.length);
          while (
            len < value.length &&
            aliases.some(
              (other) => other !== sender && other.replace(/^成员-/, "").slice(0, len) === value.slice(0, len),
            )
          ) {
            len++;
          }
          return prefix + value.slice(0, len);
        };

        const senderName = (record: ConversationRecordView): string => {
          if (record.name) return record.name;
          if (record.personId && resolvedPersonNames.has(record.personId)) {
            return resolvedPersonNames.get(record.personId)!;
          }
          if (record.sender) return shortSender(record.sender);
          if (record.role === "assistant") return "助手";
          return record.channelId === "web" ? "用户" : "未知成员";
        };

        const readableContent = (record: ConversationRecordView): string => {
          if (record.channelId !== "qq-bot") return record.content;
          return record.content
            .replace(/<@!?([a-zA-Z0-9_-]{1,128})>/g, (_m, id: string) =>
              `@成员 ${id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`,
            )
            .replace(/\[<face,id=\d+\/?\>\]/g, "[QQ 表情]")
            .replace(/<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g, "[QQ 表情]")
            .replace(/\[CQ:(image|file),file=[^,\]\r\n]+(?:,[^\]\r\n]*)?\]/g, (_m, t: string) =>
              t === "image" ? "[图片]" : "[文件]",
            );
        };

        function renderRecords(): void {
          list.replaceChildren();
          const visible = filter === "all" ? records : records.filter((r) => r.recordState === filter);
          if (!visible.length) {
            list.append(
              node(
                "p",
                filter === "short_term"
                  ? "当前会话没有活跃的短期上下文记录。"
                  : "当前筛选条件下暂无上下文记录。",
                "context-note",
              ),
            );
            return;
          }

          let previous: ConversationRecordView | undefined;
          let previousDay = "";
          let group: HTMLElement | undefined;

          for (const record of visible) {
            const date = new Date(record.createdAt);
            const valid = Number.isFinite(date.getTime());
            const day = valid ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : "unknown";
            const previousTime = previous ? Date.parse(previous.createdAt) : NaN;
            const interval = date.getTime() - previousTime;
            const sameSender =
              previous &&
              (record.sender
                ? record.sender === previous.sender
                : !previous.sender && (record.role === "assistant" || record.channelId === "web"));
            const hasExtraNote =
              record.recordState !== "short_term" ||
              record.status !== "complete" ||
              record.linkedEntries.length > 0;
            const prevExtraNote =
              previous &&
              (previous.recordState !== "short_term" ||
                previous.status !== "complete" ||
                previous.linkedEntries.length > 0);
            const sameGroup =
              !rawMode &&
              !hasExtraNote &&
              !prevExtraNote &&
              previous &&
              day === previousDay &&
              valid &&
              Number.isFinite(previousTime) &&
              interval >= 0 &&
              interval <= 300000 &&
              sameSender &&
              record.role === previous.role;

            if (!rawMode && day !== previousDay) {
              list.append(
                node(
                  "div",
                  valid
                    ? date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })
                    : "日期未知",
                  "context-reader-date",
                ),
              );
            }

            if (!sameGroup) {
              group = node("article", "", "context-reader-group");
              const head = node("div", "", "context-reader-head");
              const nameEl = node("strong", senderName(record), "context-reader-sender");
              if (record.personId) nameEl.dataset.personId = record.personId;
              const timeEl = node(
                "time",
                rawMode
                  ? record.createdAt || "时间未知"
                  : valid
                    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
                    : "时间未知",
                "context-reader-time",
              );
              if (valid) timeEl.dateTime = record.createdAt;
              timeEl.title = record.createdAt;
              head.append(nameEl, timeEl);
              group.append(head);
              list.append(group);
            }

            const stateLabel =
              record.recordState === "short_term"
                ? "活跃短期上下文"
                : record.recordState === "archived"
                  ? "无损归档"
                  : "原始历史记录";

            if (rawMode) {
              group!.append(
                node(
                  "p",
                  `序号 ${record.sequence} · 成员标识 ${record.sender ?? "无"} · 角色 ${record.role} · ${messageStatusLabels[record.status] ?? record.status} · ${stateLabel}`,
                  "context-reader-raw-meta",
                ),
              );
            }

            const message = node(
              "p",
              rawMode ? record.content : readableContent(record),
              "context-reader-message",
            );
            message.title = record.createdAt;
            group!.append(message);

            if (!rawMode && hasExtraNote) {
              const noteRow = node("div", "", "context-record-note");
              if (record.recordState !== "short_term") {
                noteRow.append(node("span", stateLabel));
                if (record.exitReason === "WINDOW_EVICTED") {
                  noteRow.append(node("span", "已滚动退出短期窗口"));
                } else if (record.exitReason === "ARCHIVE_OVER_BUDGET") {
                  noteRow.append(node("span", "已退出常驻归档窗口"));
                }
              }
              if (record.status !== "complete") {
                noteRow.append(node("span", messageStatusLabels[record.status] ?? record.status));
              }
              for (const link of record.linkedEntries) {
                noteRow.append(
                  button(`已综合 → 长期经历 v${link.version}`, () => openChannelLongTerm(channel)),
                );
              }
              if (!record.linkedEntries.length && record.synthesisOutcome === "omitted") {
                noteRow.append(node("span", "已综合（省略）"));
              }
              group!.append(noteRow);
            }

            previous = record;
            previousDay = day;
          }
        }

        detailContent.replaceChildren(list);
        renderRecords();

        const unresolvedIds = [
          ...new Set(records.filter((r) => !r.name && r.personId).map((r) => r.personId as string)),
        ];
        let nextIdx = 0;
        const resolvePeople = async () => {
          while (nextIdx < unresolvedIds.length && detail.open && generation === detailGeneration) {
            const pid = unresolvedIds[nextIdx++]!;
            try {
              const personRes = await request<{ person: { displayName: string | null } }>(
                `/api/v1/people/${encodeURIComponent(pid)}`,
              );
              if (personRes.person.displayName && detail.open && generation === detailGeneration) {
                resolvedPersonNames.set(pid, personRes.person.displayName);
                for (const label of Array.from(list.querySelectorAll<HTMLElement>(".context-reader-sender"))) {
                  if (label.dataset.personId === pid) label.textContent = personRes.person.displayName;
                }
              }
            } catch {
              /* Retain scoped alias when person lookup is unavailable. */
            }
          }
        };
        void Promise.all(Array.from({ length: Math.min(4, unresolvedIds.length) }, resolvePeople));
      })
      .catch(() => {
        if (detail?.open && generation === detailGeneration && detailContent) {
          detailContent.replaceChildren(node("p", "无法读取会话上下文。", "context-error"));
        }
      });
  }

  const planErrorCodeLabels: Record<string, string> = {
    EMPTY_MODEL_OUTPUT: "模型返回空响应",
    MODEL_OUTPUT_TOO_LARGE: "模型输出超出协议上限",
    JSON_PARSE_FAILED: "JSON 语法解析失败",
    INVALID_ROOT_OBJECT: "根对象结构无效",
    INVALID_OPERATION_TYPE: "操作类型无效或不允许",
    INVALID_OPERATION_FIELDS: "操作字段格式或取值无效",
    UNKNOWN_SOURCE_ID: "引用了不存在的来源记录 ID",
    UNCOVERED_SOURCE_RECORDS: "未完整覆盖全部输入记录",
    CONFLICTING_SOURCE_USAGE: "来源记录或目标经历被冲突使用",
    UNKNOWN_ENTRY_ID: "引用了不存在的长期经历 ID",
    ENTRY_VERSION_MISMATCH: "长期经历版本号不匹配",
    INVALID_PERSON_REFERENCE: "包含无效或未授权的人物引用",
    CROSS_CONVERSATION_OPERATION: "禁止跨会话合并或写入",
  };

  function buildCollapsiblePayload(
    title: string,
    payload: string | null | undefined,
    payloadsLoaded: boolean,
    hasRecorded: boolean,
    missingText: string,
    clipped = false,
  ): HTMLElement {
    return createCollapsiblePayload(title, payload, {
      payloadsLoaded,
      hasRecorded,
      missingText,
      clipped,
    });
  }

  function buildValidationDiagnosticBox(ve: PlanValidationDiagnostic): HTMLElement {
    const box = node("div", "", "context-validation-box");
    const label = planErrorCodeLabels[ve.code] ?? "操作计划协议校验未通过";
    box.append(node("strong", `协议校验错误：${label}（${ve.code}）`));
    box.append(node("p", ve.message));
    const metaParts: string[] = [];
    if (typeof ve.operationIndex === "number") {
      metaParts.push(
        `操作序号：第 ${ve.operationIndex + 1} 项（operations[${ve.operationIndex}]${ve.operationType ? ` · ${ve.operationType}` : ""}）`,
      );
    }
    if (ve.field) {
      metaParts.push(`字段：${ve.field}`);
    }
    if (typeof ve.expectedVersion === "number" && typeof ve.actualVersion === "number") {
      metaParts.push(`期望版本 v${ve.expectedVersion} / 实际提交 v${ve.actualVersion}`);
    }
    if (typeof ve.line === "number" && typeof ve.column === "number") {
      metaParts.push(
        `位置：第 ${ve.line} 行第 ${ve.column} 列${typeof ve.position === "number" ? `（字符偏移 ${ve.position}）` : ""}`,
      );
    }
    if (metaParts.length) {
      box.append(node("p", metaParts.join(" · "), "context-note"));
    }
    if (ve.uncoveredIds?.length) {
      box.append(
        node(
          "p",
          `未处理的输入记录（${ve.uncoveredIds.length} 条）：${ve.uncoveredIds.join("、")}`,
          "context-error",
        ),
      );
    } else if (ve.relatedIds?.length) {
      box.append(node("p", `相关标识：${ve.relatedIds.join("、")}`, "context-note"));
    }
    return box;
  }

  function buildJobDetailBlocks(job: JobView, payloadsLoaded: boolean): HTMLElement[] {
    const summary = node("div", "", "context-detail-item");
    const sourcesText = job.sourceConversations?.length
      ? job.sourceConversations.join("、")
      : job.conversationTitle ?? job.scopeTitle;
    const outcomeNote = job.organizeOutcome
      ? ` · 收益状态：${organizeOutcomeLabels[job.organizeOutcome] ?? job.organizeOutcome}`
      : "";
    const proposedNote =
      job.organizeOutcome === "negative_rejected" && typeof job.proposedBytes === "number"
        ? `（模型提案 ${bytes(job.proposedBytes)}，已保留原有经历）`
        : "";
    const volumeChange =
      job.beforeBytes !== null && job.afterBytes !== null
        ? `${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}${outcomeNote}${proposedNote}`
        : `输入 ${bytes(job.inputBytes)} → 输出 ${bytes(job.outputBytes)}`;

    summary.append(
      node("strong", job.scopeTitle),
      node("p", `来源会话：${sourcesText}`),
      node(
        "p",
        `尝试次数：已执行 ${job.attempts} 次尝试（Attempt） · 本次输入记录：${job.recordCount} 条（携带长期经历 ${job.entryCount} 条）`,
      ),
      node("p", `前后大小：${volumeChange}`),
      node("p", `服务退避状态：${serviceBackoffDescription()}`, "context-note"),
    );

    if (job.error) {
      const errBox = node("div", "", "context-detail-alert");
      errBox.append(node("strong", `最近失败原因：${failureText(job.error)}（${job.error}）`));
      if (job.latestValidationError) {
        const ve = job.latestValidationError;
        errBox.append(
          node(
            "p",
            `${planErrorCodeLabels[ve.code] ?? ve.code}（${ve.code}）：${ve.message}`,
          ),
        );
      }
      summary.append(errBox);
    }

    const blocks: HTMLElement[] = [summary];

    const attempts = job.attemptHistory ?? [];
    if (attempts.length) {
      const attemptSection = node("div", "", "context-detail-item");
      attemptSection.append(node("strong", `执行尝试明细（共 ${attempts.length} 条记录）`));
      const tree = node("div", "", "context-source-tree");
      for (const att of attempts) {
        const item = node("div", "", "context-source-item context-attempt-card");
        const attStatus = statusLabels[att.status] ?? att.status;
        const attOutcome = att.outcome ? ` · ${organizeOutcomeLabels[att.outcome] ?? att.outcome}` : "";
        const attConv = att.conversationTitle ? ` · ${att.conversationTitle}` : "";
        item.append(
          node(
            "strong",
            `Attempt #${att.attemptNumber}${attConv} · ${attStatus}${attOutcome}`,
          ),
        );

        const detailMeta: string[] = [
          `模型：${att.modelId ?? "未记录"}`,
          `输入记录 ${att.recordCount} 条 / 已有长期经历 ${att.entryCount} 条`,
          `输入大小 ${bytes(att.inputBytes)}`,
          `实际输出大小 ${bytes(att.outputBytes)}${att.outputTruncated ? "（发生截断）" : ""}`,
        ];
        if (att.finishReason) {
          detailMeta.push(`结束原因：${att.finishReason}`);
        }
        if (att.beforeBytes !== null && att.afterBytes !== null) {
          detailMeta.push(`体积 ${bytes(att.beforeBytes)} → ${bytes(att.afterBytes)}`);
        }
        detailMeta.push(`${stamp(att.startedAt)}${att.finishedAt ? ` → ${stamp(att.finishedAt)}` : ""}`);
        item.append(node("p", detailMeta.join(" · "), "context-note"));

        if (att.error) {
          item.append(node("p", `失败分类：${failureText(att.error)}（${att.error}）`, "context-error"));
        }
        if (att.validationError) {
          item.append(buildValidationDiagnosticBox(att.validationError));
        }

        const promptLabel = job.kind === "organize" ? "实际长期整理提示词" : "实际短期综合提示词";
        const disclosures = node("div", "", "context-attempt-disclosures");
        disclosures.append(
          buildCollapsiblePayload(
            "实际模型最终输出",
            att.rawOutput,
            payloadsLoaded,
            Boolean(att.hasRawOutput),
            "本次执行未记录模型输出",
            Boolean(att.rawOutputClipped),
          ),
          buildCollapsiblePayload(
            "完整 XML 输入",
            att.inputXml,
            payloadsLoaded,
            payloadsLoaded ? att.inputXml !== null && att.inputXml !== undefined : true,
            "本次执行未记录 XML 输入",
          ),
          buildCollapsiblePayload(
            promptLabel,
            att.promptText,
            payloadsLoaded,
            payloadsLoaded ? att.promptText !== null && att.promptText !== undefined : true,
            "本次执行未记录提示词",
          ),
        );
        item.append(disclosures);
        tree.append(item);
      }
      attemptSection.append(tree);
      blocks.push(attemptSection);
    }

    const tech = node("details", "", "context-tech-disclosure");
    tech.append(node("summary", "技术诊断参数"));
    const techBody = node("div", "", "context-tech-body");
    techBody.append(
      node("p", `Task ID：${job.id}`),
      node("p", `创建时间：${stamp(job.createdAt)}${job.finishedAt ? ` · 结束时间：${stamp(job.finishedAt)}` : ""}`),
      node("p", `最新快照 XML 输入：${bytes(job.inputBytes)} · 模型输出：${bytes(job.outputBytes)}`),
    );
    if (job.beforeBytes !== null && job.afterBytes !== null) {
      const delta = job.afterBytes - job.beforeBytes;
      techBody.append(
        node(
          "p",
          `长期体积变化：${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}（${delta > 0 ? `+${delta.toLocaleString()}` : delta.toLocaleString()} B）`,
        ),
      );
    }
    if (job.error) techBody.append(node("p", `最近状态码：${job.error}`));
    tech.append(techBody);
    blocks.push(tech);

    const actions = node("div", "", "context-detail-actions");
    const ownerChannel = job.channelId ? data?.channels.find((c) => c.channelId === job.channelId) : undefined;
    if (ownerChannel) {
      actions.append(button("查看渠道长期上下文", () => openChannelLongTerm(ownerChannel)));
    }
    if (job.status === "failed") {
      const retry = button(
        "重试此任务",
        () => {
          const generation = detailGeneration;
          const target = detailFeedback(generation);
          retry.disabled = true;
          void request(`/api/v1/context/jobs/${encodeURIComponent(job.id)}/retry`, "POST")
            .then(() => {
              if (target.active()) {
                retry.remove();
                jobDetails(job, generation);
                target.show("已在原任务周期下重新提交尝试。", "ok");
              }
              return refresh();
            })
            .catch(() => {
              retry.disabled = false;
              target.show("任务重试失败。", "error");
            });
        },
        "setup-primary",
      );
      actions.append(retry);
    }
    blocks.push(actions);
    return blocks;
  }

  function jobDetails(job: JobView, currentGeneration?: number): void {
    const kindLabel = job.kind === "organize" ? "长期整理周期（Task）" : "短期综合周期（Task）";
    const jobStateText =
      job.status === "pending" && job.attempts > 0 ? "等待下次尝试" : statusLabels[job.status] ?? job.status;
    const generation = currentGeneration ?? showDetail(`${kindLabel} · ${jobStateText}`, buildJobDetailBlocks(job, false));
    void request<{ job: JobView }>(`/api/v1/context/jobs/${encodeURIComponent(job.id)}`)
      .then((res) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        const title = el("context-detail-title");
        if (title) title.textContent = `${kindLabel} · ${statusLabels[res.job.status] ?? res.job.status}`;
        detailContent.replaceChildren(...buildJobDetailBlocks(res.job, true));
      })
      .catch(() => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        detailContent.replaceChildren(...buildJobDetailBlocks(job, true));
      });
  }

  function renderServiceBanner(): void {
    if (!data) return;
    const banner = el("context-service-banner");
    const title = el("context-banner-title");
    const statusText = el("context-service-status");
    const resumeBtn = el<HTMLButtonElement>("context-service-resume");
    const modelLink = el<HTMLAnchorElement>("context-banner-model-link");
    if (!banner || !title || !statusText || !resumeBtn || !modelLink) return;

    const state = data.service;
    const failedJobs = data.jobs.filter((j) => j.status === "failed").length;
    const overBudget = Boolean(data.agentContext?.overBudget);
    const canResume = state.state !== "ready" && state.state !== "not_configured";
    resumeBtn.hidden = !canResume;
    resumeBtn.disabled = resumingService;

    if (state.state === "ready" && data.configured && failedJobs === 0 && !overBudget) {
      banner.hidden = true;
      banner.dataset.tone = "ready";
      statusText.textContent = "";
      return;
    }

    if (overBudget && state.state === "ready" && failedJobs === 0) {
      const ac = data.agentContext!;
      banner.hidden = false;
      banner.dataset.tone = "error";
      title.textContent = "全局有效上下文超出主 Agent 组装安全预算";
      statusText.textContent = `预计组装输入 ${bytes(ac.estimatedInputBytes)} 超出总预算 ${bytes(ac.assemblyBudgetBytes)}；系统不会静默截断，请在右上角“上下文设置”中调低域容量或提高组装预算。`;
      modelLink.hidden = true;
      return;
    }

    banner.hidden = false;
    const retryNote = state.retryAt ? `计划 ${new Date(state.retryAt).toLocaleString()} 自动重试 · ` : "";

    if (state.state === "not_configured" && !data.settings.modelId) {
      banner.dataset.tone = "warn";
      title.textContent = "尚未设置上下文模型";
      statusText.textContent = "短期窗口将在容量上限内滚动保留最新记录，可在右上角“上下文设置”中指定综合与整理模型。";
      modelLink.hidden = true;
      return;
    }

    if (state.state === "not_configured") {
      banner.dataset.tone = "warn";
      title.textContent = "模型服务连接未就绪";
      statusText.textContent = `后台任务暂缓派发，短期窗口按容量上限滚动保留（已指定模型：${data.settings.modelId}）。`;
      modelLink.hidden = false;
      modelLink.className = "setup-secondary";
      return;
    }

    if (state.state === "auth_failed" || state.state === "config_error" || state.state === "recovery_paused") {
      banner.dataset.tone = "error";
      title.textContent =
        state.state === "auth_failed"
          ? "上下文服务已中断：模型鉴权失败"
          : state.state === "config_error"
            ? "上下文服务已中断：模型配置异常"
            : "上下文服务已暂停自动恢复";
      statusText.textContent = "短期窗口继续在容量预算内滚动保留，请检查模型配置后手动恢复服务。";
      modelLink.hidden = state.state === "recovery_paused";
      modelLink.className = "setup-secondary";
      resumeBtn.className = "setup-primary";
      return;
    }

    if (state.state !== "ready") {
      banner.dataset.tone = "warn";
      title.textContent =
        state.state === "rate_limited" ? "上下文服务限流退避中" : "上下文服务暂不可用";
      statusText.textContent = `${retryNote}退避期间短期窗口按容量滚动保留。`;
      modelLink.hidden = true;
      resumeBtn.className = "setup-primary";
      return;
    }

    banner.dataset.tone = "error";
    title.textContent = `存在 ${failedJobs} 项异常任务待处理`;
    statusText.textContent = "原始历史与现有长期经历均已完整保留，可在页面底部任务列表查看诊断或手动重试。";
    modelLink.hidden = true;
  }

  function formatTriggerSummary(trigger: TriggerPolicy | undefined, triggerRatio: number | undefined, triggerCount: number): string {
    if (trigger?.type === "count") return `触发 ${triggerCount} 条`;
    const pct = trigger?.value ?? triggerRatio ?? 80;
    return `触发 ${triggerCount} 条 · ${pct}%`;
  }

  function renderOverview(): void {
    if (!data) return;
    const overview = el("global-overview");
    if (!overview) return;
    overview.replaceChildren();

    const shortTotal = data.channels.reduce((sum, c) => sum + c.shortCount, 0);
    const archivedTotal = data.channels.reduce((sum, c) => sum + c.archived, 0);
    const capacityTotal = data.channels.reduce((sum, c) => sum + c.capacity, 0);
    const excessTotal = data.channels.reduce((sum, c) => sum + c.excess, 0);
    const convTotal = data.channels.reduce((sum, c) => sum + c.conversationCount, 0);
    const scopeTotal = data.channels.reduce((sum, c) => sum + Math.max(c.scopeCount ?? 0, c.subdivided ? 0 : 1), 0);
    const entryTotal = data.channels.reduce((sum, c) => sum + c.entryCount, 0);
    const longBytesTotal = data.channels.reduce((sum, c) => sum + c.longBytes, 0);
    const ac = data.agentContext;
    const activeLongEntries = ac ? ac.activeLongEntries : entryTotal;
    const activeLongBytes = ac ? ac.activeLongBytes : longBytesTotal;
    const pausedLongEntries = ac ? ac.pausedLongEntries : 0;
    const pausedLongBytes = ac ? ac.pausedLongBytes : 0;
    const pausedScopeCount = ac ? ac.pausedScopeCount : data.channels.filter((c) => c.longTermPaused).length;
    const budgetBytes = ac?.assemblyBudgetBytes ?? data.settings.assemblyBudgetBytes ?? 48000;
    const estimatedInputBytes = ac?.estimatedInputBytes ?? longBytesTotal;
    const overBudget = Boolean(ac?.overBudget);
    const runningJobs = data.jobs.filter((j) => j.status === "pending" || j.status === "processing").length;
    const failedJobs = data.jobs.filter((j) => j.status === "failed").length;

    const shortPrimary = data.channels.length
      ? `${data.channels.length} 个渠道 · ${convTotal} 个会话`
      : "暂无活跃会话";
    const shortSecondaryParts: string[] = [];
    if (capacityTotal) {
      shortSecondaryParts.push(`累计容量 ${capacityTotal.toLocaleString()} 条`);
      if (scopeTotal > data.channels.length) shortSecondaryParts.push(`${scopeTotal} 个域`);
      if (excessTotal) shortSecondaryParts.push(`超出 ${excessTotal} 条`);
    }
    if (archivedTotal) shortSecondaryParts.push(`无损归档 ${archivedTotal} 条`);

    const budgetPct = budgetBytes > 0 ? Math.round((estimatedInputBytes / budgetBytes) * 100) : 0;
    const budgetPrimary = `总预算 ${bytes(budgetBytes)} · ${budgetPct}%`;
    const budgetSecondaryParts: string[] = [];
    if (ac) budgetSecondaryParts.push(`全局 XML ${bytes(ac.xmlBytes)}`);
    if (overBudget) budgetSecondaryParts.push("超出安全预算");

    const longPrimary =
      pausedScopeCount > 0 || entryTotal > 0 ? `可加载 ${bytes(activeLongBytes)}` : "暂无有效长期经历";
    const longSecondary =
      pausedScopeCount > 0
        ? `暂缓读取 ${pausedLongEntries} 条（${bytes(pausedLongBytes)} · ${pausedScopeCount} 个域综合中）`
        : "";

    const jobPrimary =
      runningJobs && failedJobs
        ? `${runningJobs} 项进行中 · ${failedJobs} 项异常`
        : runningJobs
          ? `${runningJobs} 项排队或执行中`
          : failedJobs
            ? `${failedJobs} 项异常待处理`
            : "空闲";
    const jobSecondary =
      data.jobs.length > runningJobs + failedJobs
        ? `历史已完成 ${data.jobs.length - runningJobs - failedJobs} 项`
        : "";

    const metrics: {
      label: string;
      value: string;
      primary: string;
      secondary?: string;
      barPct?: number;
      barTone?: "accent" | "err";
      alert?: boolean;
    }[] = [
      {
        label: "活跃短期记录",
        value: shortTotal.toLocaleString(),
        primary: shortPrimary,
        secondary: shortSecondaryParts.join(" · "),
      },
      {
        label: "主 Agent 有效上下文",
        value: bytes(estimatedInputBytes),
        primary: budgetPrimary,
        secondary: budgetSecondaryParts.join(" · "),
        barPct: budgetPct,
        barTone: overBudget ? "err" : "accent",
        alert: overBudget,
      },
      {
        label: "长期上下文",
        value:
          pausedScopeCount > 0
            ? `${activeLongEntries.toLocaleString()} / ${entryTotal.toLocaleString()}`
            : entryTotal.toLocaleString(),
        primary: longPrimary,
        secondary: longSecondary,
      },
      {
        label: "综合与整理任务",
        value: (runningJobs + failedJobs).toLocaleString(),
        primary: jobPrimary,
        secondary: jobSecondary,
        alert: failedJobs > 0,
      },
    ];

    for (const m of metrics) {
      const item = node("div", "", `context-metric${m.alert ? " is-alert" : ""}`);
      item.append(node("span", m.label, "context-metric-label"), node("strong", m.value));
      if (typeof m.barPct === "number") {
        item.append(createThinBar(m.barPct, { tone: m.barTone }));
      }
      const details = node("div", "", "context-metric-details");
      details.append(node("span", m.primary, "context-metric-primary"));
      if (m.secondary) {
        details.append(node("small", m.secondary, "context-metric-secondary"));
      }
      item.append(details);
      overview.append(item);
    }
  }

  function createChannelCard(channel: ChannelSummary): HTMLElement {
    const section = node("article", "", "context-channel");
    section.dataset.channel = channel.channelId;

    const hero = node("div", "", "context-channel-hero");
    const geoLayer = node("div", "", "context-geo-layer");
    geoLayer.setAttribute("aria-hidden", "true");
    geoLayer.append(
      node("span", "", "context-geo-fill"),
      node("span", "", "context-geo-overflow"),
      node("span", "", "context-geo-trigger"),
      node("span", "", "context-geo-boundary"),
    );

    const heroInner = node("div", "", "context-channel-hero-inner");
    const heading = node("div", "", "context-channel-heading");
    const titleWrap = node("span", "", "context-channel-title-wrap");
    titleWrap.append(channelIcon(channel.channelId), node("h3", channel.name));
    heading.append(titleWrap, createStatusTag("正常", "ok", "context-channel-state"));

    const count = node("div", "", "context-capacity-number");
    const current = node("strong", "0", "context-capacity-current");
    const denom = node("span", "", "context-capacity-denom");
    denom.append(node("span", "/", "context-capacity-slash"), node("span", "0", "context-capacity-max"));
    count.append(current, denom);

    const notes = node("p", "", "context-channel-notes");
    notes.hidden = true;

    const capacity = node("div", "", "context-capacity");
    const capacityContent = node("div", "", "context-capacity-content");
    capacityContent.append(count, geoLayer, notes);
    capacity.append(capacityContent);
    heroInner.append(heading, capacity);
    hero.append(heroInner);

    const list = node("div", "", "context-session-list");
    list.dataset.channel = channel.channelId;

    section.append(hero, list);
    return section;
  }

  function buildSessionButton(conv: ConversationSummary, channel: ChannelSummary): HTMLButtonElement {
    const row = node("button", "", "context-session");
    row.type = "button";
    row.dataset.conversationId = conv.id;
    const nameWrap = node("span", "", "context-session-name");
    const kindText = conversationKindLabel(conv);
    const primaryTitle = conv.title || kindText;
    nameWrap.append(node("strong", primaryTitle));

    const subParts: string[] = [];
    if (conv.channelId !== "web" && primaryTitle && !primaryTitle.startsWith(kindText)) {
      subParts.push(kindText);
    }
    if (conv.archived) subParts.push(`无损归档 ${conv.archived} 条`);
    if (subParts.length) nameWrap.append(node("small", subParts.join(" · ")));

    const right = node("span", "", "context-session-meta");
    right.append(node("span", `${conv.shortCount} 条`, "context-session-count"));

    row.append(nameWrap, right);
    row.addEventListener("click", () => openSessionRecords(conv, channel));
    return row;
  }

  function resolveScopeAbnormalTag(scope: ScopeSummary): { label: string; tone: StatusTagTone } | null {
    if (scope.task?.status === "failed") {
      return { label: scope.longTermPaused ? "综合异常" : "异常", tone: "err" };
    }
    if (
      scope.stateReason === "SYNTHESIZING" ||
      scope.stateReason === "ORGANIZING" ||
      scope.stateReason === "QUEUED"
    ) {
      return { label: channelReasons[scope.stateReason] ?? scope.stateReason, tone: "active" };
    }
    if (scope.stateReason) {
      return { label: channelReasons[scope.stateReason] ?? scope.stateReason, tone: "warn" };
    }
    if (scope.longTermPaused) {
      return { label: "暂缓长期读取", tone: "warn" };
    }
    return null;
  }

  function renderScopeItem(scope: ScopeSummary, channel: ChannelSummary): HTMLElement {
    const container = node("div", "", "context-scope-row");
    container.dataset.scopeId = scope.id;
    const isExpanded = expandedScopes.has(scope.id);

    const toggle = node("button", "", "context-scope-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(isExpanded));

    const head = node("span", "", "context-scope-row-head");
    const titleWrap = node("span", "", "context-scope-title-wrap");
    const chevron = node("span", "›", "context-scope-chevron");
    chevron.setAttribute("aria-hidden", "true");
    const titleStrong = node("strong", scope.title);
    titleStrong.title = scope.title;
    titleWrap.append(chevron, titleStrong);

    const right = node("span", "", "context-scope-right");
    const abnormal = resolveScopeAbnormalTag(scope);
    if (abnormal) {
      right.append(createStatusTag(abnormal.label, abnormal.tone));
    }
    right.append(
      node("span", `${scope.shortCount.toLocaleString()} / ${scope.capacity.toLocaleString()}`, "context-scope-cap"),
    );
    head.append(titleWrap, right);

    const bar = node("span", "", "context-scope-bar");
    bar.setAttribute("aria-hidden", "true");
    const scopeMax = Math.max(scope.shortCount, scope.capacity, 1);
    const scopeFillPct = scope.shortCount > 0 ? (Math.min(scope.shortCount, scope.capacity) / scopeMax) * 100 : 0;
    const scopeTriggerPct = Math.min(100, (Math.min(scope.triggerCount, scopeMax) / scopeMax) * 100);
    const fill = node("span", "", "context-geo-fill");
    fill.style.width = `${scopeFillPct}%`;
    if (scope.shortCount === 0) fill.style.opacity = "0";
    const triggerMark = node("span", "", "context-geo-trigger");
    triggerMark.style.left = `${scopeTriggerPct}%`;
    triggerMark.title = formatTriggerSummary(scope.trigger, scope.triggerRatio, scope.triggerCount);
    bar.append(fill, triggerMark);

    toggle.append(head, bar);

    const detailWrap = node("div", "", "context-scope-detail");
    detailWrap.hidden = !isExpanded;

    const detailMeta = node("div", "", "context-scope-detail-meta");
    detailMeta.append(node("span", formatTriggerSummary(scope.trigger, scope.triggerRatio, scope.triggerCount)));
    detailMeta.append(node("span", scope.conversations.length ? `${scope.conversations.length} 个会话` : "暂无会话"));
    if (scope.archived > 0) {
      detailMeta.append(node("span", `无损归档 ${scope.archived} 条`));
    }
    if (scope.longTermPaused) {
      detailMeta.append(node("span", "综合期暂缓读取长期经历"));
    }
    detailWrap.append(detailMeta);

    if (scope.conversations.length > 0) {
      const subList = node("div", "", "context-scope-subsessions");
      for (const conv of scope.conversations) {
        subList.append(buildSessionButton(conv, channel));
      }
      detailWrap.append(subList);
    }

    toggle.addEventListener("click", () => {
      const next = !expandedScopes.has(scope.id);
      if (next) expandedScopes.add(scope.id);
      else expandedScopes.delete(scope.id);
      toggle.setAttribute("aria-expanded", String(next));
      detailWrap.hidden = !next;
    });

    container.append(toggle, detailWrap);
    return container;
  }

  function resolveChannelStateBadge(channel: ChannelSummary): { label: string; tone: StatusTagTone } {
    if (channel.failed > 0) return { label: "异常", tone: "err" };
    if (channel.reason === "SYNTHESIZING" || channel.reason === "ORGANIZING" || channel.reason === "QUEUED") {
      return { label: channelReasons[channel.reason] ?? channel.reason, tone: "active" };
    }
    if (channel.reason) {
      return { label: channelReasons[channel.reason] ?? channel.reason, tone: "warn" };
    }
    return { label: "正常", tone: "ok" };
  }

  function renderChannels(): void {
    if (!data) return;
    const target = el("global-channels");
    if (!target) return;

    const channels = data.channels;
    target.dataset.layout =
      channels.length === 0 ? "empty" : channels.length === 1 ? "single" : channels.length === 2 ? "dual" : "multi";

    if (!channels.length) {
      target.replaceChildren(node("p", "暂无活跃渠道记录。", "context-empty"));
      return;
    }

    const existing = new Map<string, HTMLElement>();
    for (const child of Array.from(target.children) as HTMLElement[]) {
      if (child.classList?.contains("context-channel") && child.dataset?.channel) {
        existing.set(child.dataset.channel, child);
      } else {
        child.remove();
      }
    }

    const activeIds = new Set(channels.map((c) => c.channelId));
    for (const [id, card] of existing) {
      if (!activeIds.has(id)) {
        card.remove();
        existing.delete(id);
      }
    }

    for (const [i, channel] of channels.entries()) {
      const section = existing.get(channel.channelId) ?? createChannelCard(channel);

      const hero = section.querySelector<HTMLElement>(".context-channel-hero")!;
      const fillEl = section.querySelector<HTMLElement>(".context-geo-fill")!;
      const overflowEl = section.querySelector<HTMLElement>(".context-geo-overflow")!;
      const triggerEl = section.querySelector<HTMLElement>(".context-geo-trigger");
      const boundaryEl = section.querySelector<HTMLElement>(".context-geo-boundary")!;
      const headingTitle = section.querySelector<HTMLElement>(".context-channel-heading h3")!;
      const stateEl = section.querySelector<HTMLElement>(".context-channel-state")!;
      const currentEl = section.querySelector<HTMLElement>(".context-capacity-current")!;
      const maxEl = section.querySelector<HTMLElement>(".context-capacity-max")!;
      const notesEl = section.querySelector<HTMLElement>(".context-channel-notes")!;
      const list = section.querySelector<HTMLElement>(".context-session-list")!;

      const excess = Math.max(0, channel.shortCount - channel.capacity);
      const fillState =
        channel.shortCount === 0
          ? "empty"
          : excess > 0
            ? "over"
            : channel.shortCount >= channel.capacity
              ? "full"
              : "normal";
      hero.dataset.fillState = fillState;
      hero.setAttribute(
        "aria-label",
        `${channel.name} 活跃记录 ${channel.shortCount} 条，容量 ${channel.capacity} 条`,
      );

      const max = Math.max(channel.shortCount, channel.capacity, 1);
      const fillPct = channel.shortCount > 0 ? (Math.min(channel.shortCount, channel.capacity) / max) * 100 : 0;
      const nominalPct = excess > 0 ? (channel.capacity / max) * 100 : 100;
      const overflowPct = excess > 0 ? (excess / max) * 100 : 0;
      const chTriggerCount =
        channel.triggerCount ?? Math.max(1, Math.ceil((channel.capacity * (channel.triggerRatio ?? 80)) / 100));
      const triggerPct = Math.min(100, (Math.min(chTriggerCount, max) / max) * 100);

      fillEl.style.width = `${fillPct}%`;
      overflowEl.style.left = `${nominalPct}%`;
      overflowEl.style.width = `${overflowPct}%`;
      boundaryEl.style.left = `${nominalPct}%`;
      if (triggerEl) {
        triggerEl.style.left = `${triggerPct}%`;
        triggerEl.title = !channel.subdivided
          ? formatTriggerSummary(channel.trigger, channel.triggerRatio, chTriggerCount)
          : `累计触发位 ${chTriggerCount} 条`;
      }

      headingTitle.textContent = channel.name;
      const badge = resolveChannelStateBadge(channel);
      stateEl.textContent = badge.label;
      stateEl.className = "sd-tag context-channel-state";
      stateEl.dataset.tone = badge.tone;

      currentEl.textContent = channel.shortCount.toLocaleString();
      maxEl.textContent = channel.capacity.toLocaleString();

      const activeNotes: string[] = [];
      if (channel.subdivided && (channel.scopes?.length ?? 0) > 0) {
        activeNotes.push(`${channel.scopes!.length} 个上下文域`);
      } else if (!channel.subdivided) {
        activeNotes.push(formatTriggerSummary(channel.trigger, channel.triggerRatio, chTriggerCount));
      }
      if (channel.processing) activeNotes.push(`执行中 ${channel.processing} 项`);
      if (channel.queued) activeNotes.push(`排队 ${channel.queued} 项`);
      if (channel.failed) activeNotes.push(`异常 ${channel.failed} 项`);
      if (channel.archived) activeNotes.push(`无损归档 ${channel.archived} 条`);
      if (activeNotes.length) {
        notesEl.hidden = false;
        notesEl.textContent = activeNotes.join(" · ");
        notesEl.className = channel.failed ? "context-channel-notes is-error" : "context-channel-notes";
      } else {
        notesEl.hidden = true;
        notesEl.textContent = "";
        notesEl.className = "context-channel-notes";
      }

      const prevScrollTop = list.scrollTop;
      list.replaceChildren();
      if (channel.subdivided && channel.scopes && channel.scopes.length > 0) {
        for (const scope of channel.scopes) {
          list.append(renderScopeItem(scope, channel));
        }
      } else if (!channel.conversations.length) {
        list.append(node("p", "暂无会话", "context-session-empty"));
      } else {
        for (const conv of channel.conversations) {
          list.append(buildSessionButton(conv, channel));
        }
      }

      if (target.children[i] !== section) {
        target.insertBefore(section, target.children[i] ?? null);
      }
      list.scrollTop = prevScrollTop;
    }
  }

  function renderLongTerm(): void {
    if (!data) return;
    const target = el("global-entries");
    if (!target) return;
    target.replaceChildren();

    if (!data.channels.length) {
      target.append(node("p", "暂无长期上下文数据。", "context-empty"));
      return;
    }

    for (const channel of data.channels) {
      const item = node("button", "", "context-level");
      item.type = "button";
      item.dataset.channel = channel.channelId;
      item.setAttribute("aria-haspopup", "dialog");

      const lead = node("span", "", "context-level-lead");
      const iconBox = node("span", "", "context-level-icon-box");
      iconBox.append(channelIcon(channel.channelId, "context-level-icon"));

      const copy = node("span", "", "context-level-copy");
      copy.append(node("span", channel.name, "context-level-label"));

      const stats = node("span", "", "context-level-stats");
      stats.append(node("span", bytes(channel.longBytes)));
      if (channel.longTermPaused) {
        stats.append(createStatusTag("综合期暂缓读取", channel.failed ? "err" : "warn"));
      } else if (channel.failed) {
        stats.append(createStatusTag("有异常", "err"));
      } else if (channel.processing || channel.queued) {
        stats.append(createStatusTag("处理中", "active"));
      } else if (channel.organizeConverged) {
        stats.append(createStatusTag("容量偏高", "warn"));
      }
      copy.append(stats);
      lead.append(iconBox, copy);

      const right = node("span", "", "context-level-right");
      right.append(
        node("span", `${channel.entryCount.toLocaleString()} 条`, "context-level-count"),
        node("span", "→", "context-level-arrow"),
      );

      item.append(lead, right);
      item.addEventListener("click", () => openChannelLongTerm(channel));
      target.append(item);
    }
  }

  function renderJobs(): void {
    if (!data) return;
    const bar = el("context-jobs-bar");
    const summary = el("context-jobs-summary");
    const jobs = el("global-jobs");
    const toggleBtn = el<HTMLButtonElement>("context-show-completed");
    if (!bar || !summary || !jobs || !toggleBtn) return;

    const completedList = data.jobs.filter((j) => j.status === "done" || j.status === "cancelled");
    const activeList = data.jobs.filter((j) => j.status !== "done" && j.status !== "cancelled");
    const failedCount = activeList.filter((j) => j.status === "failed").length;

    if (!activeList.length && !completedList.length) {
      showCompletedJobs = false;
      toggleBtn.hidden = true;
      bar.dataset.state = "idle";
      summary.textContent = "当前没有进行中或异常的任务";
      jobs.hidden = true;
      jobs.replaceChildren();
      return;
    }

    toggleBtn.hidden = !showCompletedJobs && completedList.length === 0;
    toggleBtn.textContent = showCompletedJobs
      ? activeList.length
        ? `返回当前任务 (${activeList.length})`
        : "收起已完成任务"
      : `查看已完成任务 (${completedList.length})`;

    if (showCompletedJobs) {
      bar.dataset.state = "history";
      summary.textContent = completedList.length
        ? `已完成任务周期 · 共 ${completedList.length} 项`
        : "暂无已完成任务";
    } else if (!activeList.length) {
      bar.dataset.state = "idle";
      summary.textContent = "当前没有进行中或异常的任务";
    } else if (failedCount > 0) {
      bar.dataset.state = "error";
      const runningCount = activeList.length - failedCount;
      summary.textContent = runningCount
        ? `${runningCount} 项进行中 · ${failedCount} 项异常待处理`
        : `${failedCount} 项异常待处理`;
    } else {
      bar.dataset.state = "active";
      summary.textContent = `${activeList.length} 项任务周期排队或执行中`;
    }

    const list = showCompletedJobs ? completedList : activeList;
    jobs.replaceChildren();
    if (!list.length) {
      jobs.hidden = true;
      return;
    }

    const backoffActive = data.service.state !== "ready" && data.service.state !== "not_configured";
    jobs.hidden = false;
    for (const job of list) {
      const row = node("button", "", "context-job-row");
      row.type = "button";
      row.dataset.jobId = job.id;
      if (job.status === "failed") row.dataset.tone = "error";

      const main = node("span", "", "context-job-main");
      const top = node("span", "", "context-job-top");
      const stageLabel = job.kind === "organize" ? "长期整理" : "短期综合";
      top.append(createAttrTag(stageLabel), node("strong", job.scopeTitle));

      const meta: string[] = [
        job.kind === "organize" ? `输入 ${job.entryCount} 条经历` : `输入 ${job.recordCount} 条记录`,
      ];
      if (job.beforeBytes !== null && job.afterBytes !== null) {
        meta.push(`${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}`);
      } else if (job.inputBytes !== null) {
        meta.push(`输入 ${bytes(job.inputBytes)}`);
      }
      if (job.organizeOutcome && organizeOutcomeLabels[job.organizeOutcome]) {
        meta.push(organizeOutcomeLabels[job.organizeOutcome]!);
      }
      meta.push(job.attempts > 0 ? `Attempt ×${job.attempts}` : "待首次尝试");
      if (job.status === "pending" && backoffActive) {
        meta.push("服务退避中");
      }

      main.append(top, node("span", meta.join(" · "), "context-job-meta"));
      if (job.error) {
        main.append(node("span", failureText(job.error), "context-error"));
      }

      const stateText =
        job.status === "pending" && job.attempts > 0 ? "等待下次尝试" : statusLabels[job.status] ?? job.status;
      const stateTone: StatusTagTone =
        job.status === "failed"
          ? "err"
          : job.status === "done"
            ? "ok"
            : job.status === "cancelled"
              ? "neutral"
              : job.status === "pending" && (job.attempts > 0 || backoffActive)
                ? "warn"
                : "active";
      const right = node("span", "", "context-job-right");
      right.append(createStatusTag(stateText, stateTone));
      row.append(main, right);
      row.addEventListener("click", () => jobDetails(job));
      jobs.append(row);
    }
  }

  function renderChannelCapacityFields(): void {
    if (!data || !channelCapacitiesBox) return;
    const defaultCap = data.settings.capacity;
    const defaultTrig = data.settings.trigger ?? { type: "ratio" as const, value: data.settings.triggerRatio ?? 80 };
    const defaultThresh = data.settings.organizeThreshold;
    const items: ChannelSettingItem[] =
      data.channelSettings ??
      data.channels.map((c) => ({
        channelId: c.channelId,
        name: c.name,
        defaultCapacity: defaultCap,
        defaultTrigger: defaultTrig,
        defaultTriggerRatio: data?.settings.triggerRatio ?? 80,
        defaultOrganizeThreshold: defaultThresh,
        capacityOverride: null,
        triggerOverride: null,
        triggerRatioOverride: null,
        organizeThresholdOverride: null,
      }));
    channelCapacitiesBox.replaceChildren();
    for (const item of items) {
      const group = node("div", "", "context-channel-override-group");
      const grid = node("div", "", "sd-scope-form-grid context-scope-form");

      const capField = node("div", "", "context-field");
      const capId = `context-channel-cap-${item.channelId}`;
      const capLabel = node("label", `${item.name} 短期容量覆盖（条）`);
      capLabel.setAttribute("for", capId);
      const capInput = node("input", "", "context-channel-override-input");
      capInput.id = capId;
      capInput.type = "number";
      capInput.min = "1";
      capInput.max = "200";
      capInput.dataset.channelCapacity = item.channelId;
      capInput.dataset.channelId = item.channelId;
      capInput.dataset.overrideField = "capacity";
      capInput.placeholder = `默认 ${item.defaultCapacity ?? defaultCap}（留空继承）`;
      capInput.value = item.capacityOverride === null || item.capacityOverride === undefined ? "" : String(item.capacityOverride);
      capField.append(capLabel, capInput);

      const modeField = node("div", "", "context-field");
      const modeId = `context-channel-trigger-mode-${item.channelId}`;
      const modeLabel = node("label", `${item.name} 触发方式覆盖`);
      modeLabel.setAttribute("for", modeId);
      const modeSelect = node("select", "", "context-channel-override-select");
      modeSelect.id = modeId;
      modeSelect.dataset.channelId = item.channelId;
      const inheritedTrig = item.defaultTrigger ?? defaultTrig;
      const inheritedDesc = inheritedTrig.type === "count" ? `${inheritedTrig.value} 条` : `${inheritedTrig.value}%`;
      modeSelect.append(
        new Option(`继承默认（${inheritedDesc}）`, "inherit"),
        new Option("百分比（ratio）", "ratio"),
        new Option("固定条目（count）", "count"),
      );
      const activeOverrideTrigger =
        item.triggerOverride ??
        (typeof item.triggerRatioOverride === "number" ? { type: "ratio" as const, value: item.triggerRatioOverride } : null);
      modeSelect.value = activeOverrideTrigger ? activeOverrideTrigger.type : "inherit";
      modeField.append(modeLabel, modeSelect);

      const ratioField = node("div", "", "context-field");
      const ratioId = `context-channel-ratio-${item.channelId}`;
      const ratioLabel = node("label", `${item.name} 触发值覆盖`);
      ratioLabel.setAttribute("for", ratioId);
      const ratioInput = node("input", "", "context-channel-override-input");
      ratioInput.id = ratioId;
      ratioInput.type = "number";
      ratioInput.min = "1";
      ratioInput.max = modeSelect.value === "count" ? "200" : "100";
      ratioInput.step = "1";
      ratioInput.dataset.channelId = item.channelId;
      ratioInput.dataset.overrideField = "triggerValue";
      ratioInput.placeholder = `默认 ${inheritedDesc}（留空继承）`;
      ratioInput.value = activeOverrideTrigger ? String(activeOverrideTrigger.value) : "";
      modeSelect.addEventListener("change", () => {
        dirty = true;
        ratioInput.max = modeSelect.value === "count" ? "200" : "100";
        if (modeSelect.value === "inherit") ratioInput.value = "";
      });
      ratioField.append(ratioLabel, ratioInput);

      const threshField = node("div", "", "context-field");
      const threshId = `context-channel-threshold-${item.channelId}`;
      const threshLabel = node("label", `${item.name} 长期阈值覆盖（字节）`);
      threshLabel.setAttribute("for", threshId);
      const threshInput = node("input", "", "context-channel-override-input");
      threshInput.id = threshId;
      threshInput.type = "number";
      threshInput.min = "1";
      threshInput.max = "10000000";
      threshInput.dataset.channelId = item.channelId;
      threshInput.dataset.overrideField = "organizeThreshold";
      threshInput.placeholder = `默认 ${item.defaultOrganizeThreshold ?? defaultThresh}（留空继承）`;
      threshInput.value =
        item.organizeThresholdOverride === null || item.organizeThresholdOverride === undefined
          ? ""
          : String(item.organizeThresholdOverride);
      threshField.append(threshLabel, threshInput);

      grid.append(capField, modeField, ratioField, threshField);
      group.append(grid);
      channelCapacitiesBox.append(group);
    }
  }

  function render(): void {
    if (!data) return;

    renderServiceBanner();
    renderOverview();

    const configuredNote = el("context-configured");
    if (configuredNote) {
      configuredNote.textContent = data.configured
        ? `当前正常使用 ${data.settings.modelId} 执行后台综合与整理。`
        : data.settings.modelId
          ? "主模型服务尚未就绪，后台任务暂缓执行；短期窗口按容量上限滚动保留。"
          : "尚未设置上下文模型，自动综合与整理已暂停；短期窗口按容量上限滚动保留。";
    }

    if (
      !dirty &&
      modelInput &&
      streamInput &&
      synthesisPromptInput &&
      organizePromptInput &&
      capacityInput &&
      thresholdInput &&
      autoOrganizeInput &&
      minRecordsInput &&
      maxRecordsInput &&
      minBytesInput &&
      maxInputBytesInput &&
      maxWaitInput &&
      maxGapInput
    ) {
      const s = data.settings;
      const gTrig = s.trigger ?? { type: "ratio", value: s.triggerRatio ?? 80 };
      modelInput.value = s.modelId;
      streamInput.checked = s.stream;
      synthesisPromptInput.value = s.synthesisPrompt;
      organizePromptInput.value = s.organizePrompt;
      capacityInput.value = String(s.capacity);
      if (triggerModeInput) triggerModeInput.value = gTrig.type;
      syncGlobalTriggerFieldUI();
      if (triggerRatioInput) triggerRatioInput.value = String(gTrig.value);
      thresholdInput.value = String(s.organizeThreshold);
      if (assemblyBudgetInput) assemblyBudgetInput.value = String(s.assemblyBudgetBytes ?? 48000);
      autoOrganizeInput.checked = s.autoOrganize;
      minRecordsInput.value = String(s.planning.minRecords);
      maxRecordsInput.value = String(s.planning.maxRecords);
      minBytesInput.value = String(s.planning.minBytes);
      maxInputBytesInput.value = String(s.planning.maxInputBytes);
      maxWaitInput.value = String(s.planning.maxWaitMs / 1000);
      maxGapInput.value = String(s.planning.maxGapMs / 1000);
      renderChannelCapacityFields();
    }

    renderChannels();
    renderLongTerm();
    renderJobs();
  }

  async function refresh(): Promise<void> {
    if (loading) return;
    loading = true;
    const refreshBtn = el<HTMLButtonElement>("global-refresh");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      data = await request<Overview>("/api/v1/context");
      lastLoadedAt = new Date().toLocaleTimeString();
      delete root.dataset.stale;
      render();
      if (feedback?.dataset.tone !== "ok") tell("");
    } catch {
      if (data) {
        root.dataset.stale = "true";
        tell(
          `数据已过期（当前展示 ${lastLoadedAt ?? "此前"} 读取的缓存内容）：无法连接后端刷新最新上下文，请检查服务连接后重试。`,
          "error",
        );
      } else {
        tell("无法读取全局上下文，请检查服务连接后重试。", "error");
      }
    } finally {
      loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  resetGlobalDefaultsBtn?.addEventListener("click", () => {
    if (capacityInput) capacityInput.value = "50";
    if (triggerModeInput) triggerModeInput.value = "ratio";
    syncGlobalTriggerFieldUI();
    if (triggerRatioInput) triggerRatioInput.value = "80";
    if (thresholdInput) thresholdInput.value = "16000";
    if (assemblyBudgetInput) assemblyBudgetInput.value = "48000";
    pendingGlobalReset = true;
    dirty = true;
    settingsNotice?.show("已填入默认容量、触发策略与组装预算，点击“保存设置”生效。", "info", true);
  });

  form?.addEventListener("input", (ev) => {
    dirty = true;
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.id === "context-capacity" || target.id === "context-trigger-ratio" || target.id === "context-organize-threshold")
    ) {
      pendingGlobalReset = false;
    }
  });

  const settingsSubmitBtn = form?.querySelector<HTMLButtonElement>("button[type=submit]") ?? null;
  const loadModelsBtn = el<HTMLButtonElement>("context-load-models");
  const resumeServiceBtn = el<HTMLButtonElement>("context-service-resume");

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (savingSettings) return;
    if (
      !modelInput ||
      !streamInput ||
      !synthesisPromptInput ||
      !organizePromptInput ||
      !capacityInput ||
      !thresholdInput ||
      !autoOrganizeInput ||
      !minRecordsInput ||
      !maxRecordsInput ||
      !minBytesInput ||
      !maxInputBytesInput ||
      !maxWaitInput ||
      !maxGapInput
    ) {
      return;
    }
    const target = settingsNotice?.capture();
    const num = (input: HTMLInputElement) => Number(input.value);
    const channelCapacities: Record<string, number | null> = {};
    const channelOverrides: Record<
      string,
      { capacity?: number | null; trigger?: TriggerPolicy | null; organizeThreshold?: number | null }
    > = {};
    if (channelCapacitiesBox) {
      const modeByChannel = new Map<string, string>();
      for (const sel of Array.from(channelCapacitiesBox.querySelectorAll<HTMLSelectElement>(".context-channel-override-select"))) {
        if (sel.dataset.channelId) modeByChannel.set(sel.dataset.channelId, sel.value);
      }
      for (const input of Array.from(channelCapacitiesBox.querySelectorAll<HTMLInputElement>(".context-channel-override-input"))) {
        const cid = input.dataset.channelId ?? input.dataset.channelCapacity;
        const field = input.dataset.overrideField ?? (input.dataset.channelCapacity ? "capacity" : "");
        if (!cid || !field) continue;
        const rawVal = String(input.value ?? "").trim();
        const parsed = rawVal ? Number(rawVal) : null;
        channelOverrides[cid] ??= {};
        if (field === "capacity") {
          channelCapacities[cid] = parsed;
          channelOverrides[cid]!.capacity = parsed;
        } else if (field === "triggerValue" || field === "triggerRatio") {
          const selectedMode = modeByChannel.get(cid) ?? "inherit";
          if (parsed === null) {
            if (selectedMode !== "inherit") {
              target?.show("填写自定义触发方式时请同时输入触发值，或切换回“继承默认”。", "error");
              return;
            }
            channelOverrides[cid]!.trigger = null;
          } else {
            const effectiveMode: "ratio" | "count" = selectedMode === "count" ? "count" : "ratio";
            channelOverrides[cid]!.trigger = { type: effectiveMode, value: parsed };
          }
        } else if (field === "organizeThreshold") {
          channelOverrides[cid]!.organizeThreshold = parsed;
        }
      }
    }
    const gMode: "ratio" | "count" = triggerModeInput?.value === "count" ? "count" : "ratio";
    const gVal = triggerRatioInput ? num(triggerRatioInput) : (data?.settings.trigger?.value ?? data?.settings.triggerRatio ?? 80);
    savingSettings = true;
    if (settingsSubmitBtn) settingsSubmitBtn.disabled = true;
    void request("/api/v1/context/settings", "PUT", {
      modelId: modelInput.value,
      stream: streamInput.checked,
      synthesisPrompt: synthesisPromptInput.value,
      organizePrompt: organizePromptInput.value,
      capacity: num(capacityInput),
      trigger: { type: gMode, value: gVal },
      organizeThreshold: num(thresholdInput),
      ...(assemblyBudgetInput ? { assemblyBudgetBytes: num(assemblyBudgetInput) } : {}),
      autoOrganize: autoOrganizeInput.checked,
      ...(pendingGlobalReset
        ? { globalOverrides: { capacity: false, trigger: false, organizeThreshold: false } }
        : {}),
      channelCapacities,
      channelOverrides,
      planning: {
        minRecords: num(minRecordsInput),
        maxRecords: num(maxRecordsInput),
        minBytes: num(minBytesInput),
        maxInputBytes: num(maxInputBytesInput),
        maxWaitMs: Math.round(num(maxWaitInput) * 1000),
        maxGapMs: Math.round(num(maxGapInput) * 1000),
      },
    })
      .then(async () => {
        dirty = false;
        pendingGlobalReset = false;
        await refresh();
        if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
          window.dispatchEvent(new CustomEvent("stardust-context-updated"));
        }
        target?.show("设置已保存。", "ok");
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error && err.message && err.message !== "REQUEST_FAILED"
          ? err.message
          : "无法保存设置，请检查各项数值范围。";
        target?.show(msg, "error");
      })
      .finally(() => {
        savingSettings = false;
        if (settingsSubmitBtn) settingsSubmitBtn.disabled = false;
      });
  });

  loadModelsBtn?.addEventListener("click", () => {
    if (loadingModels) return;
    loadingModels = true;
    loadModelsBtn.disabled = true;
    const target = settingsNotice?.capture();
    void request<{ models: string[] }>("/api/v1/model/list", "POST", {})
      .then((res) => {
        el("context-model-list")?.replaceChildren(...res.models.map((id) => new Option(id, id)));
        target?.show(`已读取 ${res.models.length} 个可用模型。`, "ok");
      })
      .catch(() => target?.show("无法读取模型列表，可直接输入模型名称。", "error"))
      .finally(() => {
        loadingModels = false;
        loadModelsBtn.disabled = false;
      });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-context-open]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.contextOpen;
      if (!targetId) return;
      const dlg = el<HTMLDialogElement>(targetId);
      if (!dlg) return;
      openModal(dlg);
    }),
  );

  root.querySelectorAll<HTMLButtonElement>("[data-context-close]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const dialog = btn.closest("dialog");
      if (dialog) closeModal(dialog);
    }),
  );

  el("global-refresh")?.addEventListener("click", () => {
    pageNotice?.show("");
    void refresh();
  });

  el("context-show-completed")?.addEventListener("click", () => {
    showCompletedJobs = !showCompletedJobs;
    renderJobs();
  });

  resumeServiceBtn?.addEventListener("click", () => {
    if (resumingService) return;
    resumingService = true;
    resumeServiceBtn.disabled = true;
    void request("/api/v1/context/service/resume", "POST")
      .then(async () => {
        await refresh();
        tell("已恢复上下文服务。", "ok");
      })
      .catch(() => tell("无法恢复上下文服务。", "error"))
      .finally(() => {
        resumingService = false;
        resumeServiceBtn.disabled = false;
      });
  });

  const onRoute = () => {
    if (location.hash === "#/model/context") void refresh();
  };
  window.addEventListener("hashchange", onRoute);
  window.addEventListener("stardust-context-updated", () => {
    dirty = false;
    void refresh();
  });
  window.setInterval(() => {
    if (!document.hidden && !root.querySelector("dialog[open]")) onRoute();
  }, 5000);
  onRoute();
}
