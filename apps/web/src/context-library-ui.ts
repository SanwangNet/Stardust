type Planning = {
  minRecords: number;
  minBytes: number;
  maxWaitMs: number;
  maxRecords: number;
  maxInputBytes: number;
  maxGapMs: number;
};

type Settings = {
  modelId: string;
  synthesisPrompt: string;
  organizePrompt: string;
  stream: boolean;
  capacity: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  planning: Planning;
};

type ChannelSettingItem = {
  channelId: string;
  name: string;
  capacityOverride: number | null;
};

type ConversationSummary = {
  id: string;
  title: string;
  rawTitle: string;
  channelId: string;
  conversationType: string | null;
  shortCount: number;
  archived: number;
  totalMessages: number;
};

type TaskSummary = {
  id: string;
  kind: "synthesize" | "organize" | string;
  status: string;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  beforeBytes: number | null;
  afterBytes: number | null;
};

type ChannelSummary = {
  channelId: string;
  starcoreId: string;
  name: string;
  shortCount: number;
  archived: number;
  capacity: number;
  excess: number;
  entryCount: number;
  archivedEntryCount: number;
  longBytes: number;
  conversationCount: number;
  processing: number;
  queued: number;
  failed: number;
  reason: string | null;
  lastOrganizedAt: string | null;
  lastOrganizeBefore: number | null;
  lastOrganizeAfter: number | null;
  task: TaskSummary | null;
  conversations: ConversationSummary[];
};

type JobView = {
  id: string;
  scopeId: string;
  channelId: string | null;
  scopeTitle: string;
  conversationId: string | null;
  kind: "synthesize" | "organize" | string;
  status: string;
  attempts: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  inputBytes: number | null;
  outputBytes: number | null;
  beforeBytes: number | null;
  afterBytes: number | null;
  recordCount: number;
  entryCount: number;
};

type Overview = {
  settings: Settings;
  channelSettings?: ChannelSettingItem[];
  configured: boolean;
  service: { state: string; category: string | null; retryAt: number | null };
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

type SourceMessageView = {
  id: string;
  sequence: number;
  role: string;
  status: string;
  createdAt: string;
  name: string | null;
  sender: string | null;
  content: string;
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
  CONTEXT_INPUT_TOO_LARGE: "单批上下文超出输入预算，原始记录已保留",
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
  const payload = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "REQUEST_FAILED");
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
  const thresholdInput = el<HTMLInputElement>("context-organize-threshold");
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
  let showCompletedJobs = false;
  let detailGeneration = 0;

  const resolvedPersonNames = new Map<string, string>();

  const tell = (message: string, tone: "info" | "ok" | "error" = "info") => {
    const openDialogs = Array.from(root.querySelectorAll<HTMLDialogElement>("dialog[open]"));
    if (openDialogs.length) {
      for (const dlg of openDialogs) {
        const msg = dlg.querySelector<HTMLElement>(".context-dialog-feedback");
        if (msg) {
          msg.textContent = message;
          msg.dataset.tone = tone;
        }
      }
      return;
    }
    if (feedback) {
      feedback.textContent = message;
      feedback.dataset.tone = tone;
    }
  };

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
    for (const msg of Array.from(detail.querySelectorAll<HTMLElement>(".context-dialog-feedback"))) {
      msg.textContent = "";
    }
    detailContent.replaceChildren(...children);
    if (!detail.open) detail.showModal();
    return generation;
  }

  function clearContextButton(conversationId: string, labelTitle: string, container?: HTMLElement): HTMLButtonElement {
    const clear = button("清空此上下文", () => {
      const generation = detailGeneration;
      if (!window.confirm(`确定清空“${labelTitle}”的短期上下文与长期经历？原始聊天记录会保留。`)) return;
      clear.disabled = true;
      clear.textContent = "正在清空…";
      void request(`/api/v1/context/conversations/${encodeURIComponent(conversationId)}`, "DELETE")
        .then(async () => {
          if (detail?.open && generation === detailGeneration) detail.close();
          await refresh();
          tell("此来源的上下文已清空。", "ok");
        })
        .catch(() => {
          clear.disabled = false;
          clear.textContent = "清空此上下文";
          if (container && detail?.open && generation === detailGeneration) {
            let err = container.querySelector<HTMLElement>(".context-error");
            if (!err) {
              err = node("span", "", "context-error");
              err.setAttribute("role", "alert");
              container.append(err);
            }
            err.textContent = "清空失败，请重试。";
          } else {
            tell("清空上下文失败，请重试。", "error");
          }
        });
    });
    return clear;
  }

  function buildSourceButton(entryId: string, version: number): HTMLElement {
    const container = node("div", "", "context-source");
    const openSources = () => {
      container.replaceChildren(node("p", "正在读取来源…", "context-note"));
      void request<{ sources: SourceMessageView[] }>(
        `/api/v1/context/entries/${encodeURIComponent(entryId)}/sources?version=${version}`,
      )
        .then((res) => {
          container.replaceChildren();
          if (!res.sources.length) {
            container.append(node("p", "没有可用的原始来源记录。", "context-note"));
            return;
          }
          const head = button("收起来源", () => {
            container.replaceChildren(button("追溯来源", openSources));
          });
          const tree = node("div", "", "context-source-tree");
          for (const src of res.sources) {
            const item = node("div", "", "context-source-item");
            const speaker =
              src.name && src.sender
                ? `${src.name}（${src.sender}）`
                : src.name ?? src.sender ?? (src.role === "assistant" ? "助手" : "用户");
            item.append(
              node(
                "p",
                `消息 #${src.sequence} · ${speaker} · ${stamp(src.createdAt)} · ${messageStatusLabels[src.status] ?? src.status}`,
                "context-note",
              ),
              node("p", src.content, "global-context-text"),
            );
            tree.append(item);
          }
          container.append(head, tree);
        })
        .catch(() => {
          container.replaceChildren(node("p", "无法读取原始来源。", "context-error"));
        });
    };
    container.append(button("追溯来源", openSources));
    return container;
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

  function openChannelLongTerm(channel: ChannelSummary): void {
    const generation = showDetail(`${channel.name} · 长期上下文`, [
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
            `有效长期经历 ${res.entries.length.toLocaleString()} 条 · 实际大小 ${bytes(latestChannel.longBytes)}`,
          ),
        );

        const statusParts: string[] = [];
        if (latestChannel.task?.status === "processing" && latestChannel.task.kind === "organize") {
          statusParts.push("正在执行长期整理…");
        } else if (latestChannel.task?.status === "pending" && latestChannel.task.kind === "organize") {
          statusParts.push("长期整理任务排队中…");
        } else if (latestChannel.lastOrganizedAt) {
          const delta =
            latestChannel.lastOrganizeBefore !== null && latestChannel.lastOrganizeAfter !== null
              ? ` · ${bytes(latestChannel.lastOrganizeBefore)} → ${bytes(latestChannel.lastOrganizeAfter)}`
              : "";
          statusParts.push(`最近整理：${stamp(latestChannel.lastOrganizedAt)}${delta}`);
        } else if (!res.entries.length) {
          statusParts.push("当前暂无可整理的长期经历");
        } else {
          statusParts.push("支持手动整理以合并、精简或遗忘已有经历");
        }
        summary.append(node("p", statusParts.join(" · "), "context-note"));

        const busy = Boolean(latestChannel.processing || latestChannel.queued);
        const orgBtn = button(
          busy ? "整理进行中…" : "开始整理",
          () => {
            orgBtn.disabled = true;
            orgBtn.textContent = "正在启动…";
            void request<{ jobId: string }>(
              `/api/v1/context/channels/${encodeURIComponent(channel.channelId)}/organize`,
              "POST",
            )
              .then(async () => {
                await refresh();
                tell("长期整理任务已启动。", "ok");
                const updated = data?.channels.find((c) => c.channelId === channel.channelId) ?? latestChannel;
                if (detail?.open && generation === detailGeneration) openChannelLongTerm(updated);
              })
              .catch(() => {
                orgBtn.disabled = false;
                orgBtn.textContent = "开始整理";
                tell("当前没有可整理的长期经历，或已有任务正在执行。", "error");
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

            card.append(buildSourceButton(entry.id, entry.version));
            if (entry.version > 1) {
              card.append(buildVersionButton(entry.id));
            }

            const actions = node("div", "", "context-detail-actions");
            actions.append(
              clearContextButton(entry.conversationId, entry.conversationTitle || channel.name, actions),
            );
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

  function openSessionRecords(conv: ConversationSummary, channel: ChannelSummary): void {
    const generation = showDetail(conv.title || channel.name, [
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
          if (historyCount > 0) select.append(new Option(`已综合历史 (${historyCount})`, "history"));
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
        toolbar.append(rawBtn, clearContextButton(conv.id, conv.title || channel.name, toolbar));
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

  function jobDetails(job: JobView): void {
    const kindLabel = job.kind === "organize" ? "长期整理" : "短期综合";
    const summary = node("div", "", "context-detail-item");
    const volumeChange =
      job.beforeBytes !== null && job.afterBytes !== null
        ? `长期体积 ${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}`
        : `输入 ${bytes(job.inputBytes)} → 输出 ${bytes(job.outputBytes)}`;
    summary.append(
      node("strong", job.scopeTitle),
      node(
        "p",
        `${kindLabel} · ${job.kind === "organize" ? `处理经历 ${job.entryCount} 条` : `处理记录 ${job.recordCount} 条`} · ${volumeChange} · 已尝试 ${job.attempts} 次`,
      ),
    );

    if (job.error) {
      const errBox = node("div", "", "context-detail-alert");
      errBox.append(node("strong", failureText(job.error)));
      summary.append(errBox);
    }

    const tech = node("details", "", "context-tech-disclosure");
    tech.append(node("summary", "技术诊断参数"));
    const techBody = node("div", "", "context-tech-body");
    techBody.append(
      node("p", `任务 ID：${job.id}`),
      node("p", `创建时间：${stamp(job.createdAt)}${job.finishedAt ? ` · 完成时间：${stamp(job.finishedAt)}` : ""}`),
      node("p", `XML 输入：${bytes(job.inputBytes)} · 模型输出：${bytes(job.outputBytes)}`),
    );
    if (job.beforeBytes !== null && job.afterBytes !== null) {
      const delta = job.afterBytes - job.beforeBytes;
      techBody.append(
        node(
          "p",
          `体积变化：${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}（${delta > 0 ? `+${delta.toLocaleString()}` : delta.toLocaleString()} B）`,
        ),
      );
    }
    if (job.error) techBody.append(node("p", `内部状态码：${job.error}`));
    tech.append(techBody);

    const actions = node("div", "", "context-detail-actions");
    const ownerChannel = job.channelId ? data?.channels.find((c) => c.channelId === job.channelId) : undefined;
    if (ownerChannel) {
      actions.append(button("查看渠道长期上下文", () => openChannelLongTerm(ownerChannel)));
    }
    if (job.status === "failed") {
      const retry = button(
        "重试此任务",
        () => {
          retry.disabled = true;
          void request(`/api/v1/context/jobs/${encodeURIComponent(job.id)}/retry`, "POST")
            .then(() => {
              detail?.close();
              tell("已重新提交任务。", "ok");
              return refresh();
            })
            .catch(() => {
              retry.disabled = false;
              tell("任务重试失败。", "error");
            });
        },
        "setup-primary",
      );
      actions.append(retry);
    }

    const jobStateText =
      job.status === "pending" && job.attempts > 0 ? "等待重试" : statusLabels[job.status] ?? job.status;
    showDetail(`${kindLabel} · ${jobStateText}`, [summary, tech, actions]);
  }

  function renderServiceBanner(): void {
    if (!data) return;
    const banner = el("context-service-banner");
    const title = el("context-banner-title");
    const statusText = el("context-service-status");
    const resumeBtn = el<HTMLButtonElement>("context-service-resume");
    const modelLink = el<HTMLAnchorElement>("context-banner-model-link");
    const settingsBtn = el<HTMLButtonElement>("context-banner-settings");
    if (!banner || !title || !statusText || !resumeBtn || !modelLink || !settingsBtn) return;

    const state = data.service;
    const failedJobs = data.jobs.filter((j) => j.status === "failed").length;
    const canResume = state.state !== "ready" && state.state !== "not_configured";
    resumeBtn.hidden = !canResume;

    if (state.state === "ready" && data.configured && failedJobs === 0) {
      banner.hidden = true;
      banner.dataset.tone = "ready";
      statusText.textContent = "";
      return;
    }

    banner.hidden = false;
    const retryNote = state.retryAt ? `预计 ${new Date(state.retryAt).toLocaleString()} 自动重试，` : "";

    if (state.state === "not_configured" && !data.settings.modelId) {
      banner.dataset.tone = "warn";
      title.textContent = "注意：尚未设置上下文模型";
      statusText.textContent = "将保留完整的活跃短期记录，暂不自动综合与整理。";
      modelLink.hidden = true;
      settingsBtn.hidden = false;
      settingsBtn.textContent = "设置上下文模型";
      settingsBtn.className = "setup-primary";
      return;
    }

    if (state.state === "not_configured") {
      banner.dataset.tone = "warn";
      title.textContent = "注意：模型服务连接未就绪";
      statusText.textContent = `后台任务暂缓执行，继续保留完整的活跃短期记录（已指定模型：${data.settings.modelId}）`;
      modelLink.hidden = false;
      modelLink.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "上下文设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    if (state.state === "auth_failed" || state.state === "config_error" || state.state === "recovery_paused") {
      banner.dataset.tone = "error";
      title.textContent =
        state.state === "auth_failed"
          ? "上下文服务已中断：模型鉴权失败"
          : state.state === "config_error"
            ? "上下文服务已中断：模型配置有误"
            : "上下文服务已暂停自动恢复";
      statusText.textContent = "当前继续使用完整的活跃短期记录，请检查配置或手动恢复。";
      modelLink.hidden = state.state === "recovery_paused";
      modelLink.className = "setup-secondary";
      resumeBtn.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "上下文设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    if (state.state !== "ready") {
      banner.dataset.tone = "warn";
      title.textContent =
        state.state === "rate_limited" ? "上下文服务限流等待中" : "上下文服务暂不可用";
      statusText.textContent = `${retryNote}期间继续保留完整的活跃短期记录。`;
      modelLink.hidden = true;
      resumeBtn.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "上下文设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    banner.dataset.tone = "error";
    title.textContent = `存在 ${failedJobs} 项异常任务待处理`;
    statusText.textContent = "原始记录与现有长期经历已完整保留，请在下方任务列表中查看原因或重试。";
    modelLink.hidden = true;
    settingsBtn.hidden = true;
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
    const entryTotal = data.channels.reduce((sum, c) => sum + c.entryCount, 0);
    const longBytesTotal = data.channels.reduce((sum, c) => sum + c.longBytes, 0);
    const runningJobs = data.jobs.filter((j) => j.status === "pending" || j.status === "processing").length;
    const failedJobs = data.jobs.filter((j) => j.status === "failed").length;

    const shortParts: string[] = [];
    if (data.channels.length) shortParts.push(`${data.channels.length} 个渠道 · ${convTotal} 个会话`);
    else shortParts.push("暂无活跃会话");
    if (archivedTotal) shortParts.push(`无损归档 ${archivedTotal} 条`);

    const capParts: string[] = [];
    if (capacityTotal) {
      capParts.push(`已占用 ${Math.round((shortTotal / capacityTotal) * 100)}%`);
      if (excessTotal) capParts.push(`超出 ${excessTotal} 条`);
    } else {
      capParts.push("随活跃渠道自动计算");
    }

    const jobParts: string[] = [];
    if (runningJobs) jobParts.push(`${runningJobs} 项排队或执行中`);
    if (failedJobs) jobParts.push(`${failedJobs} 项异常待处理`);
    if (!jobParts.length) jobParts.push("空闲");

    const metrics: { label: string; value: string; note: string; alert?: boolean }[] = [
      {
        label: "活跃短期记录",
        value: shortTotal.toLocaleString(),
        note: shortParts.join(" · "),
      },
      {
        label: "渠道标称容量",
        value: capacityTotal.toLocaleString(),
        note: capParts.join(" · "),
      },
      {
        label: "长期上下文",
        value: entryTotal.toLocaleString(),
        note: entryTotal ? `共 ${bytes(longBytesTotal)}` : "暂无有效长期经历",
      },
      {
        label: "综合与整理任务",
        value: (runningJobs + failedJobs).toLocaleString(),
        note: jobParts.join(" · "),
        alert: failedJobs > 0,
      },
    ];

    for (const m of metrics) {
      const item = node("div", "", `context-metric${m.alert ? " is-alert" : ""}`);
      item.append(
        node("span", m.label, "context-metric-label"),
        node("strong", m.value),
        node("small", m.note),
      );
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
      node("span", "", "context-geo-boundary"),
    );

    const heroInner = node("div", "", "context-channel-hero-inner");
    const heading = node("div", "", "context-channel-heading");
    const titleWrap = node("span", "", "context-channel-title-wrap");
    titleWrap.append(channelIcon(channel.channelId), node("h3", channel.name));
    heading.append(titleWrap, node("span", "", "context-channel-state"));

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
        `${channel.name} 活跃记录 ${channel.shortCount} 条，标称容量 ${channel.capacity} 条`,
      );

      const max = Math.max(channel.shortCount, channel.capacity, 1);
      const fillPct = channel.shortCount > 0 ? (Math.min(channel.shortCount, channel.capacity) / max) * 100 : 0;
      const nominalPct = excess > 0 ? (channel.capacity / max) * 100 : 100;
      const overflowPct = excess > 0 ? (excess / max) * 100 : 0;

      fillEl.style.width = `${fillPct}%`;
      overflowEl.style.left = `${nominalPct}%`;
      overflowEl.style.width = `${overflowPct}%`;
      boundaryEl.style.left = `${nominalPct}%`;

      headingTitle.textContent = channel.name;
      stateEl.textContent = channel.reason ? channelReasons[channel.reason] ?? channel.reason : "运行正常";
      stateEl.className = channel.failed
        ? "context-channel-state is-error"
        : channel.reason
          ? "context-channel-state is-warn"
          : "context-channel-state";

      currentEl.textContent = channel.shortCount.toLocaleString();
      maxEl.textContent = channel.capacity.toLocaleString();

      const activeNotes: string[] = [];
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
      if (!channel.conversations.length) {
        list.append(node("p", "暂无会话", "context-session-empty"));
      } else {
        for (const conv of channel.conversations) {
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
          list.append(row);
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

      const top = node("span", "", "context-level-top");
      top.append(
        channelIcon(channel.channelId, "context-level-icon"),
        node("span", channel.name, "context-level-label"),
        node("span", `${channel.entryCount.toLocaleString()} 条`, "context-level-count"),
      );
      item.append(top);

      const stats = node("span", "", "context-level-stats");
      stats.append(node("span", bytes(channel.longBytes), "context-level-volume"));
      if (channel.failed) {
        stats.append(node("span", "有异常", "context-level-work is-error"));
      } else if (channel.processing || channel.queued) {
        stats.append(node("span", "排队或执行中", "context-level-work"));
      }
      item.append(stats, node("span", "查看长期上下文 →", "context-level-action"));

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
        ? `已完成任务 · 共 ${completedList.length} 项`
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
      summary.textContent = `${activeList.length} 项排队或执行中`;
    }

    const list = showCompletedJobs ? completedList : activeList;
    jobs.replaceChildren();
    if (!list.length) {
      jobs.hidden = true;
      return;
    }

    jobs.hidden = false;
    for (const job of list) {
      const row = node("button", "", "context-job-row");
      row.type = "button";
      if (job.status === "failed") row.dataset.tone = "error";

      const main = node("span", "", "context-job-main");
      const top = node("span", "", "context-job-top");
      const stageLabel = job.kind === "organize" ? "长期整理" : "短期综合";
      top.append(node("span", stageLabel, "context-job-stage"), node("strong", job.scopeTitle));

      const meta: string[] = [
        job.kind === "organize" ? `${job.entryCount} 条经历` : `${job.recordCount} 条记录`,
      ];
      if (job.beforeBytes !== null && job.afterBytes !== null) {
        meta.push(`${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}`);
      } else if (job.inputBytes !== null) {
        meta.push(`输入 ${bytes(job.inputBytes)}`);
      }
      if (job.attempts) meta.push(`尝试 ${job.attempts} 次`);

      main.append(top, node("span", meta.join(" · "), "context-job-meta"));
      if (job.error) {
        main.append(node("span", failureText(job.error), "context-error"));
      }

      const stateText =
        job.status === "pending" && job.attempts > 0 ? "等待重试" : statusLabels[job.status] ?? job.status;
      const stateCls = job.status === "failed" ? "context-job-state is-error" : "context-job-state";
      row.append(main, node("span", stateText, stateCls));
      row.addEventListener("click", () => jobDetails(job));
      jobs.append(row);
    }
  }

  function renderChannelCapacityFields(): void {
    if (!data || !channelCapacitiesBox) return;
    const items: ChannelSettingItem[] =
      data.channelSettings ??
      data.channels.map((c) => ({ channelId: c.channelId, name: c.name, capacityOverride: null }));
    channelCapacitiesBox.replaceChildren();
    for (const item of items) {
      const field = node("div", "", "context-field");
      const inputId = `context-channel-cap-${item.channelId}`;
      const label = node("label", `${item.name} 渠道容量覆盖（条）`);
      label.setAttribute("for", inputId);
      const input = node("input");
      input.id = inputId;
      input.type = "number";
      input.min = "1";
      input.max = "200";
      input.dataset.channelCapacity = item.channelId;
      input.placeholder = `默认 ${data.settings.capacity}（留空使用默认）`;
      input.value = item.capacityOverride === null ? "" : String(item.capacityOverride);
      field.append(label, input);
      channelCapacitiesBox.append(field);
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
          ? "主模型服务尚未就绪，后台任务暂缓执行；原始记录正常保留。"
          : "尚未设置上下文模型，自动综合与整理已暂停；原始记录正常保留。";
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
      modelInput.value = s.modelId;
      streamInput.checked = s.stream;
      synthesisPromptInput.value = s.synthesisPrompt;
      organizePromptInput.value = s.organizePrompt;
      capacityInput.value = String(s.capacity);
      thresholdInput.value = String(s.organizeThreshold);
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

  form?.addEventListener("input", () => {
    dirty = true;
  });

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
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
    const num = (input: HTMLInputElement) => Number(input.value);
    const channelCapacities: Record<string, number | null> = {};
    if (channelCapacitiesBox) {
      for (const input of Array.from(channelCapacitiesBox.querySelectorAll<HTMLInputElement>("input[data-channel-capacity]"))) {
        const cid = input.dataset.channelCapacity;
        if (!cid) continue;
        const rawVal = String(input.value ?? "").trim();
        channelCapacities[cid] = rawVal ? Number(rawVal) : null;
      }
    }
    void request("/api/v1/context/settings", "PUT", {
      modelId: modelInput.value,
      stream: streamInput.checked,
      synthesisPrompt: synthesisPromptInput.value,
      organizePrompt: organizePromptInput.value,
      capacity: num(capacityInput),
      organizeThreshold: num(thresholdInput),
      autoOrganize: autoOrganizeInput.checked,
      channelCapacities,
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
        await refresh();
        tell("设置已保存。", "ok");
      })
      .catch(() => tell("无法保存设置，请检查各项数值范围。", "error"));
  });

  el("context-load-models")?.addEventListener("click", () => {
    void request<{ models: string[] }>("/api/v1/model/list", "POST", {})
      .then((res) => {
        el("context-model-list")?.replaceChildren(...res.models.map((id) => new Option(id, id)));
        tell(`已读取 ${res.models.length} 个可用模型。`, "ok");
      })
      .catch(() => tell("无法读取模型列表，可直接输入模型名称。", "error"));
  });

  document.querySelectorAll<HTMLButtonElement>("[data-context-open]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.contextOpen;
      if (!targetId) return;
      const dlg = el<HTMLDialogElement>(targetId);
      if (!dlg) return;
      for (const msg of Array.from(dlg.querySelectorAll<HTMLElement>(".context-dialog-feedback"))) {
        msg.textContent = "";
      }
      dlg.showModal();
    }),
  );

  root.querySelectorAll<HTMLButtonElement>("[data-context-close]").forEach((btn) =>
    btn.addEventListener("click", () => btn.closest("dialog")?.close()),
  );

  el("global-refresh")?.addEventListener("click", () => {
    if (feedback) feedback.dataset.tone = "info";
    void refresh();
  });

  el("context-show-completed")?.addEventListener("click", () => {
    showCompletedJobs = !showCompletedJobs;
    renderJobs();
  });

  el("context-service-resume")?.addEventListener("click", () => {
    void request("/api/v1/context/service/resume", "POST")
      .then(async () => {
        await refresh();
        tell("已恢复上下文服务。", "ok");
      })
      .catch(() => tell("无法恢复上下文服务。", "error"));
  });

  const onRoute = () => {
    if (location.hash === "#/model/context") void refresh();
  };
  window.addEventListener("hashchange", onRoute);
  window.setInterval(() => {
    if (!document.hidden && !root.querySelector("dialog[open]")) onRoute();
  }, 5000);
  onRoute();
}
