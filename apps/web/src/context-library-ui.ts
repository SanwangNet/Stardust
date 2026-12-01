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

type Overrides = {
  capacity: number | null;
  organizeThreshold: number | null;
  autoOrganize: boolean | null;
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

type ConversationItem = {
  id: string;
  title: string;
  rawTitle?: string;
  channelId: string;
  conversationType: string | null;
  shortCount: number;
  archived: number;
  totalMessages: number;
};

type ScopeSummary = {
  id: string;
  mode: "channel" | "instance" | "conversation" | string;
  kind: "channel" | "instance" | "group" | "private" | "conversation" | string;
  title: string;
  botInstance: string | null;
  channelId: string;
  starcoreId: string;
  capacity: number;
  overrides: Overrides;
  shortCount: number;
  archived: number;
  entryCount: number;
  archivedEntryCount: number;
  longBytes: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  lastOrganizedAt: string | null;
  lastOrganizeBefore: number | null;
  lastOrganizeAfter: number | null;
  task: TaskSummary | null;
  conversations: ConversationItem[];
};

type ChannelSummary = {
  channelId: string;
  starcoreId: string;
  name: string;
  scopeStrategy: "channel" | "instance" | "conversation" | string;
  subdivided: boolean;
  defaultScopeId: string | null;
  shortCount: number;
  archived: number;
  capacity: number;
  excess: number;
  entryCount: number;
  archivedEntryCount: number;
  longBytes: number;
  scopeCount: number;
  conversationCount: number;
  processing: number;
  queued: number;
  failed: number;
  reason: string | null;
  organizeThreshold: number;
  autoOrganize: boolean;
  overrides: Overrides;
  lastOrganizedAt: string | null;
  lastOrganizeBefore: number | null;
  lastOrganizeAfter: number | null;
  task: TaskSummary | null;
  conversations: ConversationItem[];
  scopes: ScopeSummary[];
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
  configured: boolean;
  service: { state: string; category: string | null; retryAt: number | null };
  channels: ChannelSummary[];
  scopes: ScopeSummary[];
  jobs: JobView[];
};

type EntryView = {
  id: string;
  scopeId: string;
  conversationId: string;
  conversationTitle?: string;
  channelId?: string;
  version: number;
  content: string;
  persons: Record<string, string>;
  createdAt?: string;
  updatedAt: string;
};

type ArchivedEntryView = {
  id: string;
  scopeId?: string;
  conversationId: string;
  conversationTitle?: string;
  version: number;
  status: string;
  updatedAt: string;
};

type LinkedEntryRef = {
  id: string;
  version: number;
  status: string;
  content: string | null;
};

type RecordView = {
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

type VersionView = {
  version: number;
  status: string;
  jobId?: string;
  content: string | null;
  createdAt: string;
  sourceAvailable: boolean;
};

type SourceView = {
  id: string;
  sequence: number;
  role: string;
  status: string;
  content: string;
  createdAt: string;
  name: string | null;
  sender: string | null;
};

const statusLabels: Record<string, string> = {
  pending: "排队中",
  processing: "进行中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const entryStatusLabels: Record<string, string> = {
  active: "有效",
  forgotten: "已遗忘",
  merged: "已合并",
  invalid: "来源已失效",
};

const messageStatusLabels: Record<string, string> = {
  complete: "已送达",
  delivered: "已送达",
  unknown: "送达未知",
  pending: "处理中",
  failed: "未送达",
};

const channelReasons: Record<string, string> = {
  MODEL_NOT_CONFIGURED: "自动综合已暂停",
  PROVIDER_UNAVAILABLE: "模型连接未就绪",
  FAILED: "有异常任务",
  ORGANIZING: "正在整理",
  SYNTHESIZING: "正在综合",
  QUEUED: "排队等待",
};

const failureLabels: Record<string, string> = {
  AUTH_FAILED: "模型服务认证失败",
  PERMISSION_DENIED: "模型服务访问受限",
  MODEL_NOT_FOUND: "模型或接口不存在",
  MODEL_OR_ENDPOINT_NOT_FOUND: "模型或接口不存在",
  RATE_LIMITED: "模型服务限流",
  UPSTREAM_BAD_REQUEST: "模型服务拒绝请求",
  UPSTREAM_ERROR: "模型服务返回错误",
  UPSTREAM_FORBIDDEN: "模型服务拒绝访问",
  UPSTREAM_PAYLOAD_TOO_LARGE: "请求体积过大",
  CONTEXT_TOO_LARGE: "上下文输入超出模型容量",
  CONTEXT_INPUT_TOO_LARGE: "单批输入超出容量上限",
  INVALID_CONTEXT_PLAN: "模型返回的操作计划格式无效",
  CONTEXT_SOURCE_CHANGED: "源消息在任务执行期间发生变化",
  CONTEXT_VERSION_CONFLICT: "目标条目版本冲突，需重新规划",
  CONTEXT_JOB_CHANGED: "任务状态已变更",
  CONTEXT_CLEARED: "所属上下文已被清空",
  CONFIG_CHANGED: "配置已更新，等待重新执行",
  INTERRUPTED: "任务中断，等待恢复",
  TIMEOUT: "模型请求超时",
  COMPRESSION_TIMEOUT: "上下文任务执行超时",
  STREAM_INCOMPLETE: "模型流式响应未完整结束",
  NETWORK_ERROR: "模型服务网络错误",
  DNS_ERROR: "模型服务地址解析失败",
  CONNECTION_REFUSED: "模型服务拒绝连接",
  CONNECTION_INTERRUPTED: "模型服务连接中断",
  CONNECTION_FAILED: "模型服务连接失败",
  TLS_ERROR: "模型服务 TLS 连接失败",
  MODEL_NOT_CONFIGURED: "尚未配置上下文模型",
  CONTEXT_FAILED: "上下文任务执行失败",
};

const fallbackPanelMarkup = `
  <p id="global-feedback" class="context-feedback" role="status" aria-live="polite"></p>
  <section id="context-service-banner" class="context-service-banner" data-tone="warn" aria-label="上下文服务提示" hidden>
    <div class="context-banner-lead">
      <div class="context-banner-main">
        <strong id="context-banner-title" class="context-banner-title"></strong>
        <p id="context-service-status" class="context-banner-desc" role="status"></p>
      </div>
    </div>
    <div class="context-banner-actions">
      <button id="context-service-resume" type="button" class="setup-primary" hidden>恢复综合服务</button>
      <a id="context-banner-model-link" class="setup-secondary" href="#/model/service/config" hidden>检查模型服务</a>
      <button id="context-banner-settings" type="button" class="setup-primary" data-context-open="context-settings-dialog">设置上下文模型</button>
    </div>
  </section>
  <div id="global-overview" class="context-overview" aria-label="全局运行概览"></div>
  <section class="context-section">
    <div class="context-section-heading"><div class="context-section-copy"><h2>渠道上下文</h2><p>按渠道聚合短期容量与长期上下文库；声明细分策略的星核在渠道内独立管理各上下文域。</p></div></div>
    <div id="global-channels" class="context-channels" data-layout="empty"></div>
  </section>
  <section class="context-section context-longterm-section">
    <div class="context-section-heading"><div class="context-section-copy"><h2>长期上下文</h2><p>持续演化的长期经历集合；支持按渠道或上下文域查看正文、人物引用、版本历史并追溯原始来源。</p></div></div>
    <div id="global-entries" class="context-levels"></div>
  </section>
  <section class="context-section context-tasks-section" aria-labelledby="context-tasks-title">
    <div class="context-section-heading">
      <div class="context-section-copy"><h2 id="context-tasks-title">综合与整理任务</h2><p id="context-jobs-summary" class="context-jobs-summary">当前没有进行中或异常的任务</p></div>
      <button id="context-show-completed" class="context-text-btn" type="button" hidden>查看已完成任务</button>
    </div>
    <div id="context-jobs-bar" class="context-jobs-bar" data-state="idle"><div id="global-jobs" class="context-jobs" hidden></div></div>
  </section>
  <dialog id="context-settings-dialog" class="context-dialog" aria-labelledby="context-settings-title">
    <header class="context-dialog-head"><div><h2 id="context-settings-title">上下文设置</h2><p id="context-configured" class="context-note"></p></div><button class="setup-secondary" type="button" data-context-close>关闭</button></header>
    <div class="context-dialog-body">
      <form id="context-settings" class="context-settings-form">
        <div class="context-form-section">
          <h3>上下文模型与提示词</h3>
          <div class="context-field"><label for="context-model">综合与整理模型</label><div class="context-input-row"><input id="context-model" name="modelId" list="context-model-list" maxlength="256"><datalist id="context-model-list"></datalist><button id="context-load-models" class="setup-secondary" type="button">读取可用模型</button></div></div>
          <label class="model-check context-check-row"><input id="context-stream" name="stream" type="checkbox"><span>启用流式请求</span></label>
          <div class="context-field"><label for="context-synthesis-prompt">综合补充提示词</label><textarea id="context-synthesis-prompt" name="synthesisPrompt" rows="3"></textarea></div>
          <div class="context-field"><label for="context-organize-prompt">整理补充提示词</label><textarea id="context-organize-prompt" name="organizePrompt" rows="3"></textarea></div>
        </div>
        <div class="context-form-section">
          <h3>默认容量与长期整理</h3>
          <div class="context-field-grid is-two">
            <div class="context-field"><label for="context-capacity">默认短期容量（1–200 条）</label><input id="context-capacity" name="capacity" type="number" min="1" max="200" required></div>
            <div class="context-field"><label for="context-organize-threshold">默认长期整理阈值（UTF-8 字节）</label><input id="context-organize-threshold" name="organizeThreshold" type="number" min="1" max="10000000" required></div>
          </div>
          <label class="model-check context-check-row"><input id="context-auto-organize" name="autoOrganize" type="checkbox"><span>自动整理长期上下文</span></label>
        </div>
        <details class="context-form-advanced">
          <summary>批次调度参数</summary>
          <div class="context-field-grid is-three">
            <div class="context-field"><label for="context-min-records">最少记录数</label><input id="context-min-records" name="minRecords" type="number" min="1" max="200" required></div>
            <div class="context-field"><label for="context-max-records">单批最多记录数</label><input id="context-max-records" name="maxRecords" type="number" min="1" max="200" required></div>
            <div class="context-field"><label for="context-min-bytes">最少正文字节</label><input id="context-min-bytes" name="minBytes" type="number" min="0" max="200000" required></div>
            <div class="context-field"><label for="context-max-input">单批输入上限（字节）</label><input id="context-max-input" name="maxInputBytes" type="number" min="4096" max="200000" required></div>
            <div class="context-field"><label for="context-max-wait">最长等待（秒）</label><input id="context-max-wait" name="maxWaitMs" type="number" min="1" max="86400" required></div>
            <div class="context-field"><label for="context-max-gap">分段间隔（秒）</label><input id="context-max-gap" name="maxGapMs" type="number" min="1" max="604800" required></div>
          </div>
        </details>
        <div class="context-dialog-foot"><p class="context-dialog-feedback" role="status"></p><button class="setup-primary" type="submit">保存设置</button></div>
      </form>
    </div>
  </dialog>
  <dialog id="context-detail-dialog" class="context-dialog" aria-labelledby="context-detail-title">
    <header class="context-dialog-head"><div><h2 id="context-detail-title">详情</h2><p id="context-detail-subtitle" class="context-reader-subtitle" hidden></p></div><button class="setup-secondary" type="button" data-context-close>关闭</button></header>
    <div class="context-dialog-body"><p class="context-dialog-feedback" role="status"></p><div id="context-detail-content" class="context-detail-list"></div></div>
  </dialog>
`;

async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? "REQUEST_FAILED");
  return result;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag);
  if (text) value.textContent = text;
  if (className) value.className = className;
  return value;
}

function button(text: string, action: () => void, className = "context-text-btn"): HTMLButtonElement {
  const value = node("button", text, className);
  value.type = "button";
  value.addEventListener("click", action);
  return value;
}

function channelIcon(channelId: string): HTMLElement | SVGSVGElement {
  if (typeof document.createElementNS !== "function") return node("span", "", "context-channel-icon");
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "context-channel-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const paths =
    channelId === "qq-bot"
      ? ["M4 5h11v9H8.5L4 17.5V5z", "M16 9h4v9.5L16.5 16H12v-2", "M8 9.5h3"]
      : channelId === "web"
        ? ["M3 5.5h18v13H3z", "M3 9.5h18", "M7 7.5h.01", "M10 7.5h.01"]
        : ["M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z", "M12 12l8-4.5", "M12 12v9", "M12 12L4 7.5"];
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const stamp = (value: string | null | undefined) => (value ? new Date(value).toLocaleString() : "暂无");
const bytes = (value: number | null | undefined) => (value === null || value === undefined ? "—" : `${value.toLocaleString()} B`);
const jobKindName = (kind: string) => (kind === "organize" ? "整理" : "综合");
const jobStateLabel = (job: { status: string; attempts?: number }) =>
  job.status === "pending" && (job.attempts ?? 0) > 0 ? "等待重试" : statusLabels[job.status] ?? job.status;
const scopeKindLabel = (kind: string) =>
  kind === "group" ? "群聊" : kind === "private" ? "私聊" : kind === "instance" ? "实例" : "上下文域";
const failureText = (code: string | null | undefined) => (code ? failureLabels[code] ?? code : "");

export function initializeContextLibraryUI(): void {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const rootEl = el("global-content");
  if (!rootEl) return;
  const root: HTMLElement = rootEl;
  if (!el("global-channels")) root.innerHTML = fallbackPanelMarkup;

  const feedback = el("global-feedback");
  const settingsDialog = el<HTMLDialogElement>("context-settings-dialog");
  const settingsForm = el<HTMLFormElement>("context-settings");
  const detail = el<HTMLDialogElement>("context-detail-dialog");
  const detailContent = el("context-detail-content");

  const headerActions = el("context-header-actions");
  const headerSettingsBtn = headerActions?.querySelector<HTMLButtonElement>("[data-context-open]");
  if (headerSettingsBtn) {
    headerSettingsBtn.textContent = "上下文设置";
    headerSettingsBtn.dataset.contextOpen = "context-settings-dialog";
  }

  let data: Overview | undefined;
  let lastLoadedAt: Date | null = null;
  let loading = false;
  let dirty = false;
  let showCompletedJobs = false;
  let detailGeneration = 0;
  const expandedChannels = new Set<string>();

  const field = (name: string) =>
    (settingsForm?.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement | null) ??
    el<HTMLInputElement | HTMLTextAreaElement>(`context-${name}`);

  const tell = (message: string, tone: "info" | "ok" | "error" | "" = "") => {
    const openDialogs = [settingsDialog, detail].filter((d): d is HTMLDialogElement => Boolean(d?.open));
    if (openDialogs.length) {
      for (const dialog of openDialogs) {
        const target = dialog.querySelector<HTMLElement>(".context-dialog-feedback");
        if (target) {
          target.textContent = message;
          target.dataset.tone = tone;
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
      if (!window.confirm(`确定清空“${labelTitle}”的活跃短期上下文与长期上下文经历？原始聊天历史会完整保留。`)) return;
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

  function openOverrideSettings(options: {
    heading: string;
    note: string;
    endpoint: string;
    overrides: Overrides;
    defaults: Settings;
  }): void {
    const editor = node("form", "", "context-settings-form context-scope-form");
    editor.innerHTML = `
      <p class="context-note"></p>
      <div class="context-field-grid is-two">
        <div class="context-field">
          <label>短期容量（条）<input name="capacity" type="number" min="1" max="200"></label>
        </div>
        <div class="context-field">
          <label>长期整理阈值（UTF-8 字节）<input name="organizeThreshold" type="number" min="1" max="10000000"></label>
        </div>
      </div>
      <div class="context-field">
        <label>自动整理长期上下文
          <select name="autoOrganize">
            <option value="inherit">继承全局默认设置</option>
            <option value="on">开启</option>
            <option value="off">关闭</option>
          </select>
        </label>
      </div>
      <div class="context-dialog-foot">
        <p role="status" class="context-note"></p>
        <button class="setup-primary" type="submit">保存设置</button>
      </div>
    `;
    editor.querySelector("p")!.textContent = options.note;
    const capInput = editor.elements.namedItem("capacity") as HTMLInputElement;
    const threshInput = editor.elements.namedItem("organizeThreshold") as HTMLInputElement;
    const autoSelect = editor.elements.namedItem("autoOrganize") as HTMLSelectElement;
    capInput.placeholder = `默认 ${options.defaults.capacity}`;
    threshInput.placeholder = `默认 ${options.defaults.organizeThreshold}`;
    capInput.value = options.overrides.capacity === null ? "" : String(options.overrides.capacity);
    threshInput.value = options.overrides.organizeThreshold === null ? "" : String(options.overrides.organizeThreshold);
    autoSelect.value =
      options.overrides.autoOrganize === null ? "inherit" : options.overrides.autoOrganize ? "on" : "off";
    editor.addEventListener("submit", (event) => {
      event.preventDefault();
      const capRaw = String(capInput.value ?? "").trim();
      const threshRaw = String(threshInput.value ?? "").trim();
      const payload = {
        capacity: capRaw ? Number(capRaw) : null,
        organizeThreshold: threshRaw ? Number(threshRaw) : null,
        autoOrganize: autoSelect.value === "inherit" ? null : autoSelect.value === "on",
      };
      void request(options.endpoint, "PUT", payload)
        .then(async () => {
          detail?.close();
          await refresh();
          tell("设置已保存。", "ok");
        })
        .catch(() => {
          const status = editor.querySelector<HTMLElement>("[role=status]");
          if (status) status.textContent = "保存失败，请检查数值范围。";
        });
    });
    showDetail(options.heading, [editor]);
  }

  function triggerOrganize(endpoint: string, triggerBtn: HTMLButtonElement): void {
    triggerBtn.disabled = true;
    void request<{ jobId: string }>(endpoint, "POST")
      .then(async () => {
        await refresh();
        tell("长期整理任务已启动。", "ok");
      })
      .catch(() => {
        triggerBtn.disabled = false;
        tell("无法创建整理任务：当前可能已有进行中的任务，或暂无有效长期经历。", "error");
      });
  }

  function showEntrySources(entry: { id: string; title?: string }, version: number, backAction?: () => void): void {
    const generation = showDetail(
      "原始来源追溯",
      [node("p", "正在读取来源消息…", "context-note")],
      `${entry.title ? `${entry.title} · ` : ""}版本 ${version}`,
    );
    void request<{ sources: SourceView[] }>(`/api/v1/context/entries/${encodeURIComponent(entry.id)}/sources?version=${version}`)
      .then(({ sources }) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        const items: HTMLElement[] = [];
        if (backAction) items.push(node("div", "", "context-detail-actions"));
        if (backAction) items[0]!.append(button("← 返回上一级", backAction));
        if (!sources.length) {
          items.push(node("p", "没有可用的原始来源记录。", "context-note"));
        } else {
          for (const source of sources) {
            const row = node("article", "", "context-detail-item");
            const head = node("div", "", "context-detail-item-head");
            const speaker = source.name
              ? `${source.name}${source.sender ? `（${source.sender}）` : ""}`
              : source.sender || (source.role === "assistant" ? "星尘" : "用户");
            head.append(
              node("strong", `${speaker} · 消息 #${source.sequence}`),
              node("span", `${source.role === "assistant" ? "助手" : "用户"} · ${messageStatusLabels[source.status] ?? source.status} · ${stamp(source.createdAt)}`, "context-note"),
            );
            row.append(head, node("p", source.content, "global-context-text"));
            items.push(row);
          }
        }
        detailContent.replaceChildren(...items);
      })
      .catch(() => {
        if (detail?.open && generation === detailGeneration && detailContent) {
          detailContent.replaceChildren(node("p", "无法读取原始来源记录。", "context-error"));
        }
      });
  }

  function showEntryHistory(entry: { id: string; title?: string }, backAction?: () => void): void {
    const generation = showDetail(
      "经历版本历史",
      [node("p", "正在读取版本历史…", "context-note")],
      entry.title ?? "",
    );
    void request<{ versions: VersionView[] }>(`/api/v1/context/entries/${encodeURIComponent(entry.id)}/history`)
      .then(({ versions }) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        const items: HTMLElement[] = [];
        if (backAction) {
          const nav = node("div", "", "context-detail-actions");
          nav.append(button("← 返回长期经历列表", backAction));
          items.push(nav);
        }
        if (!versions.length) {
          items.push(node("p", "暂无版本记录。", "context-note"));
        }
        for (const ver of versions) {
          const row = node("article", "", "context-detail-item");
          const head = node("div", "", "context-detail-item-head");
          head.append(
            node("strong", `版本 ${ver.version} · ${entryStatusLabels[ver.status] ?? ver.status}`),
            node("span", stamp(ver.createdAt), "context-note"),
          );
          const actions = node("div", "", "context-detail-actions");
          actions.append(
            button("追溯来源", () => showEntrySources(entry, ver.version, () => showEntryHistory(entry, backAction))),
          );
          row.append(
            head,
            node("p", ver.content ?? "源消息已变更或删除，该版本正文不再公开注入。", "global-context-text"),
            actions,
          );
          items.push(row);
        }
        detailContent.replaceChildren(...items);
      })
      .catch(() => {
        if (detail?.open && generation === detailGeneration && detailContent) {
          detailContent.replaceChildren(node("p", "无法读取版本历史。", "context-error"));
        }
      });
  }

  function showLongTermEntries(target: {
    heading: string;
    channel?: ChannelSummary;
    scope?: ScopeSummary;
  }): void {
    const selectedScopeId = target.scope?.id ?? "";
    const generation = showDetail(target.heading, [node("p", "正在读取长期上下文…", "context-note")]);
    const loader = target.scope
      ? Promise.all([
          request<{ entries: EntryView[] }>(`/api/v1/context/scopes/${encodeURIComponent(target.scope.id)}/entries`),
          request<{ entries: ArchivedEntryView[] }>(`/api/v1/context/scopes/${encodeURIComponent(target.scope.id)}/archive`),
        ]).then(([active, archive]) => ({ entries: active.entries, archived: archive.entries }))
      : request<{ entries: EntryView[]; archived: ArchivedEntryView[] }>(
          `/api/v1/context/channels/${encodeURIComponent(target.channel!.channelId)}/entries`,
        );

    void loader
      .then((result) => {
        if (!detail?.open || generation !== detailGeneration || !detailContent) return;
        let scopeFilter = selectedScopeId;

        const renderBody = () => {
          const rows: HTMLElement[] = [];
          if (target.channel?.subdivided && !target.scope && target.channel.scopes.length > 1) {
            const bar = node("div", "", "context-reader-controls");
            const label = node("span", "筛选上下文域：", "context-note");
            const select = node("select", "", "context-reader-select");
            select.append(new Option(`全部上下文域（${target.channel.scopes.length}）`, ""));
            for (const s of target.channel.scopes) {
              select.append(new Option(`${s.title}（${scopeKindLabel(s.kind)} · ${s.entryCount} 条）`, s.id));
            }
            select.value = scopeFilter;
            select.addEventListener("change", () => {
              scopeFilter = select.value;
              renderBody();
            });
            bar.append(label, select);
            rows.push(bar);
          }

          const entries = scopeFilter ? result.entries.filter((e) => e.scopeId === scopeFilter) : result.entries;
          const archived = scopeFilter ? result.archived.filter((e) => !e.scopeId || e.scopeId === scopeFilter) : result.archived;

          if (!entries.length) {
            rows.push(node("p", "当前范围暂无有效长期上下文经历。", "context-note"));
          }

          for (const entry of entries) {
            const row = node("article", "", "context-detail-item");
            const entryTitle = entry.conversationTitle || target.scope?.title || target.channel?.name || "会话经历";
            const head = node("div", "", "context-detail-item-head");
            head.append(
              node("strong", entryTitle),
              node("span", `版本 ${entry.version} · 更新于 ${stamp(entry.updatedAt)}`, "context-note"),
            );
            row.append(head, node("p", entry.content, "global-context-text"));

            const personRefs = Object.entries(entry.persons ?? {});
            if (personRefs.length) {
              const refs = node("details", "", "context-source");
              refs.append(node("summary", "人物引用"));
              for (const [ref, name] of personRefs) {
                refs.append(node("p", `${name} · ${ref}`, "context-note"));
              }
              row.append(refs);
            }

            const controls = node("div", "", "context-detail-actions");
            const left = node("div", "", "context-scope-actions");
            left.append(
              button("追溯来源", () =>
                showEntrySources({ id: entry.id, title: entryTitle }, entry.version, () => showLongTermEntries(target)),
              ),
              button("版本历史", () =>
                showEntryHistory({ id: entry.id, title: entryTitle }, () => showLongTermEntries(target)),
              ),
              button("查看所属记录", () =>
                showContextRecords({
                  heading: `${entryTitle} · 上下文记录`,
                  conversations: [{ id: entry.conversationId, title: entryTitle, channelId: entry.channelId ?? target.channel?.channelId ?? "web", conversationType: null, shortCount: 0, archived: 0, totalMessages: 0 }],
                  initialConversationId: entry.conversationId,
                }),
              ),
            );
            controls.append(left, clearContextButton(entry.conversationId, entryTitle, controls));
            row.append(controls);
            rows.push(row);
          }

          if (archived.length) {
            const historyBox = node("details", "", "context-tech-disclosure");
            historyBox.append(node("summary", `历史与已归档经历（${archived.length}）`));
            const list = node("div", "", "context-detail-list");
            for (const item of archived) {
              const row = node("div", "", "context-detail-item");
              const titleText = item.conversationTitle || target.scope?.title || "会话经历";
              const head = node("div", "", "context-detail-item-head");
              head.append(
                node("strong", titleText),
                node("span", `${entryStatusLabels[item.status] ?? item.status} · 版本 ${item.version} · ${stamp(item.updatedAt)}`, "context-note"),
              );
              row.append(
                head,
                button("版本历史与来源", () =>
                  showEntryHistory({ id: item.id, title: titleText }, () => showLongTermEntries(target)),
                ),
              );
              list.append(row);
            }
            historyBox.append(list);
            rows.push(historyBox);
          }

          detailContent!.replaceChildren(...rows);
        };

        renderBody();
      })
      .catch(() => {
        if (detail?.open && generation === detailGeneration && detailContent) {
          detailContent.replaceChildren(node("p", "无法读取长期上下文。", "context-error"));
        }
      });
  }

  function showContextRecords(options: {
    heading: string;
    conversations: ConversationItem[];
    initialConversationId?: string;
    scope?: ScopeSummary;
    channel?: ChannelSummary;
  }): void {
    const available = options.conversations;
    if (!available.length) {
      showDetail(options.heading, [node("p", "当前渠道或上下文域暂无会话记录。", "context-note")]);
      return;
    }
    let activeConvId =
      (options.initialConversationId && available.some((c) => c.id === options.initialConversationId)
        ? options.initialConversationId
        : available[0]!.id);
    let filterMode: "all" | "short_term" | "archived" | "history" = "all";
    let rawMode = false;

    const loadConversation = (convId: string) => {
      activeConvId = convId;
      const currentConv = available.find((c) => c.id === convId) ?? available[0]!;
      const generation = showDetail(
        options.heading,
        [node("p", "正在读取上下文记录…", "context-note")],
        `${currentConv.title} · 读取中`,
      );
      if (!detail) return;
      detail.classList.add("is-session-reader");

      void request<{ records: RecordView[] }>(`/api/v1/context/conversations/${encodeURIComponent(convId)}`)
        .then(({ records }) => {
          if (!detail.open || generation !== detailGeneration || !detailContent) return;
          detail.querySelector(".context-reader-toolbar")?.remove();

          const shortRecords = records.filter((r) => r.recordState === "short_term");
          const archivedRecords = records.filter((r) => r.recordState === "archived");
          const historyRecords = records.filter((r) => r.recordState === "history");

          const subtitle = el("context-detail-subtitle");
          const kindText =
            currentConv.conversationType === "group"
              ? "群聊"
              : currentConv.conversationType === "private"
                ? "私聊"
                : currentConv.channelId === "web"
                  ? "Web 会话"
                  : "会话";
          if (subtitle) {
            subtitle.textContent = `${kindText} · 共 ${records.length} 条记录（活跃短期 ${shortRecords.length} · 无损归档 ${archivedRecords.length} · 原始历史 ${historyRecords.length}）`;
            subtitle.hidden = false;
          }

          const toolbar = node("div", "", "context-reader-toolbar");
          const rawToggle = button("原始视图", () => {
            rawMode = !rawMode;
            rawToggle.setAttribute("aria-pressed", String(rawMode));
            renderList();
          });
          rawToggle.setAttribute("aria-pressed", String(rawMode));
          rawToggle.title = "原始视图展示保存的原始消息正文、序号与会话内成员标识。";
          toolbar.append(rawToggle, clearContextButton(convId, currentConv.title, toolbar));
          detail.querySelector(".context-dialog-head")?.append(toolbar);

          const controls = node("div", "", "context-reader-controls");
          const filterBar = node("div", "", "context-filter-bar");
          const filters: { id: typeof filterMode; label: string }[] = [
            { id: "all", label: `全部记录 (${records.length})` },
            { id: "short_term", label: `活跃短期 (${shortRecords.length})` },
            { id: "archived", label: `无损归档 (${archivedRecords.length})` },
            { id: "history", label: `原始历史 (${historyRecords.length})` },
          ];
          const pillButtons = new Map<typeof filterMode, HTMLButtonElement>();
          for (const f of filters) {
            const pill = button(
              f.label,
              () => {
                filterMode = f.id;
                for (const [k, btn] of pillButtons) btn.setAttribute("aria-pressed", String(k === filterMode));
                renderList();
              },
              "context-filter-pill",
            );
            pill.setAttribute("aria-pressed", String(f.id === filterMode));
            pillButtons.set(f.id, pill);
            filterBar.append(pill);
          }
          controls.append(filterBar);

          const rightControls = node("div", "", "context-scope-actions");
          if (available.length > 1) {
            const select = node("select", "", "context-reader-select");
            select.setAttribute("aria-label", "切换来源会话或上下文域");
            for (const c of available) {
              select.append(new Option(`${c.title}（短期 ${c.shortCount} / 共 ${c.totalMessages} 条）`, c.id));
            }
            select.value = convId;
            select.addEventListener("change", () => loadConversation(select.value));
            rightControls.append(select);
          }
          if (options.scope || options.channel) {
            rightControls.append(
              button("查看长期上下文 →", () =>
                showLongTermEntries({
                  heading: `${options.scope?.title ?? options.channel?.name ?? currentConv.title} · 长期上下文`,
                  scope: options.scope,
                  channel: options.channel,
                }),
              ),
            );
          }
          if (rightControls.childNodes.length) controls.append(rightControls);

          const list = node("div", "", "context-reader-list");
          const resolvedPersonNames = new Map<string, string>();
          const aliases = [...new Set(records.map((r) => r.sender).filter((s): s is string => Boolean(s)))];

          const shortSender = (sender: string): string => {
            const prefix = sender.startsWith("成员-") ? "成员-" : "成员 ";
            const value = sender.startsWith("成员-") ? sender.slice(3) : sender;
            let len = Math.min(6, value.length);
            while (
              len < value.length &&
              aliases.some((other) => other !== sender && other.replace(/^成员-/, "").slice(0, len) === value.slice(0, len))
            ) {
              len++;
            }
            return prefix + value.slice(0, len);
          };

          const speakerOf = (r: RecordView): string => {
            if (r.name) return r.name;
            if (r.personId && resolvedPersonNames.has(r.personId)) return resolvedPersonNames.get(r.personId)!;
            if (r.sender) return shortSender(r.sender);
            if (r.role === "assistant") return "星尘";
            return r.channelId === "web" ? "用户" : "未知成员";
          };

          const readableContent = (r: RecordView): string => {
            if (r.channelId !== "qq-bot") return r.content;
            return r.content
              .replace(/<@!?([a-zA-Z0-9_-]{1,128})>/g, (_m, id: string) => `@成员 ${id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`)
              .replace(/\[<face,id=\d+\/?\>\]/g, "[QQ 表情]")
              .replace(/<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g, "[QQ 表情]")
              .replace(/\[CQ:(image|file),file=[^,\]\r\n]+(?:,[^\]\r\n]*)?\]/g, (_m, type: string) => (type === "image" ? "[图片]" : "[文件]"));
          };

          function renderList(): void {
            list.replaceChildren();
            const visible = filterMode === "all" ? records : records.filter((r) => r.recordState === filterMode);
            if (!visible.length) {
              list.append(
                node(
                  "p",
                  filterMode === "short_term"
                    ? "当前会话没有活跃的短期上下文记录。"
                    : filterMode === "archived"
                      ? "当前会话没有无损归档记录。"
                      : filterMode === "history"
                        ? "当前会话没有已脱离短期窗口的原始历史记录。"
                        : "当前会话暂无消息记录。",
                  "context-note",
                ),
              );
              return;
            }

            let prevDay = "";
            for (const record of visible) {
              const date = new Date(record.createdAt);
              const valid = Number.isFinite(date.getTime());
              const day = valid ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : "unknown";
              if (!rawMode && day !== prevDay) {
                list.append(
                  node(
                    "div",
                    valid ? date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : "日期未知",
                    "context-reader-date",
                  ),
                );
              }
              const group = node("article", "", "context-reader-group");
              const head = node("div", "", "context-reader-head");
              const senderEl = node("strong", speakerOf(record), "context-reader-sender");
              if (record.personId) senderEl.dataset.personId = record.personId;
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
              head.append(senderEl, timeEl);
              group.append(head);

              if (rawMode) {
                group.append(
                  node(
                    "p",
                    `序号 #${record.sequence} · 角色 ${record.role} · 状态 ${record.status} · 成员标识 ${record.sender ?? "无"}`,
                    "context-reader-raw-meta",
                  ),
                );
              }

              const messageEl = node("p", rawMode ? record.content : readableContent(record), "context-reader-message");
              messageEl.title = record.createdAt;
              group.append(messageEl);

              const tags = node("div", "", "context-record-tags");
              const stateBadge = node(
                "span",
                record.recordState === "short_term"
                  ? "活跃短期上下文"
                  : record.recordState === "archived"
                    ? "无损归档记录"
                    : "原始历史记录",
                "context-record-state",
              );
              stateBadge.dataset.state = record.recordState;
              tags.append(
                stateBadge,
                node("span", `${record.role === "assistant" ? "助手" : "用户"} · ${messageStatusLabels[record.status] ?? record.status}`),
              );
              for (const link of record.linkedEntries) {
                tags.append(
                  button(
                    `已综合 → 长期条目 v${link.version}`,
                    () =>
                      showEntryHistory(
                        { id: link.id, title: record.conversationTitle },
                        () => showContextRecords({ ...options, initialConversationId: convId }),
                      ),
                    "context-text-btn",
                  ),
                );
              }
              if (!record.linkedEntries.length && record.synthesisOutcome === "omitted") {
                tags.append(node("span", "已综合（省略）"));
              }
              group.append(tags);

              list.append(group);
              prevDay = day;
            }
          }

          detailContent.replaceChildren(controls, list);
          renderList();

          const unresolvedPersonIds = [
            ...new Set(records.filter((r) => !r.name && r.personId).map((r) => r.personId as string)),
          ];
          let idx = 0;
          const resolvePeople = async () => {
            while (idx < unresolvedPersonIds.length && detail.open && generation === detailGeneration) {
              const pid = unresolvedPersonIds[idx++]!;
              try {
                const res = await request<{ person: { displayName: string | null } }>(`/api/v1/people/${encodeURIComponent(pid)}`);
                if (res.person.displayName && detail.open && generation === detailGeneration) {
                  resolvedPersonNames.set(pid, res.person.displayName);
                  for (const label of Array.from(list.querySelectorAll<HTMLElement>(".context-reader-sender"))) {
                    if (label.dataset.personId === pid) label.textContent = res.person.displayName;
                  }
                }
              } catch {
                /* Retain fallback alias if person management lookup is unavailable. */
              }
            }
          };
          void Promise.all(Array.from({ length: Math.min(4, unresolvedPersonIds.length) }, resolvePeople));
        })
        .catch(() => {
          if (detail.open && generation === detailGeneration && detailContent) {
            detailContent.replaceChildren(node("p", "无法读取会话上下文记录。", "context-error"));
          }
        });
    };

    loadConversation(activeConvId);
  }

  function showScopesPanel(channel: ChannelSummary): void {
    if (!data) return;
    const s = data.settings;
    const rows = channel.scopes.map((scope) => buildScopeRow(scope, s));
    showDetail(`${channel.name} · 全部上下文域（${channel.scopes.length}）`, rows);
  }

  function jobDetails(job: JobView): void {
    const summary = node("div", "", "context-detail-item");
    const volumeChange =
      job.beforeBytes !== null && job.afterBytes !== null
        ? `长期体积 ${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}`
        : `输入 ${bytes(job.inputBytes)} → 输出 ${bytes(job.outputBytes)}`;
    summary.append(
      node("strong", job.scopeTitle),
      node(
        "p",
        `${jobKindName(job.kind)}任务 · ${job.kind === "organize" ? `处理条目 ${job.entryCount} 条` : `处理消息 ${job.recordCount} 条`} · ${volumeChange} · 已尝试 ${job.attempts} 次`,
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
      node("p", `上下文域 ID：${job.scopeId}`),
      node("p", `创建时间：${stamp(job.createdAt)}${job.finishedAt ? ` · 完成时间：${stamp(job.finishedAt)}` : ""}`),
      node("p", `XML 输入：${bytes(job.inputBytes)} · 模型输出：${bytes(job.outputBytes)}`),
    );
    if (job.beforeBytes !== null && job.afterBytes !== null) {
      const delta = job.afterBytes - job.beforeBytes;
      techBody.append(
        node("p", `整理前后体积：${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}（${delta > 0 ? `+${delta.toLocaleString()}` : delta.toLocaleString()} B）`),
      );
    }
    if (job.error) techBody.append(node("p", `状态码：${job.error}`));
    tech.append(techBody);

    const actions = node("div", "", "context-detail-actions");
    const scope = data?.scopes.find((s) => s.id === job.scopeId);
    if (scope) {
      actions.append(
        button("查看此域长期上下文", () => showLongTermEntries({ heading: `${scope.title} · 长期上下文`, scope })),
      );
    }
    if (job.status === "failed") {
      const retry = button(
        "重试此任务",
        () => {
          retry.disabled = true;
          void request(`/api/v1/context/jobs/${encodeURIComponent(job.id)}/retry`, "POST")
            .then(async () => {
              detail?.close();
              await refresh();
              tell("已重新提交任务。", "ok");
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

    showDetail(`${jobKindName(job.kind)}任务 · ${jobStateLabel(job)}`, [summary, tech, actions]);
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
    const failedTotal = data.channels.reduce((sum, c) => sum + c.failed, 0);
    const canResume = state.state !== "ready" && state.state !== "not_configured";
    resumeBtn.hidden = !canResume;

    if (state.state === "ready" && data.configured && failedTotal === 0) {
      banner.hidden = true;
      banner.dataset.tone = "ready";
      statusText.textContent = "";
      return;
    }

    banner.hidden = false;
    const retryNote = state.retryAt ? `预计 ${new Date(state.retryAt).toLocaleString()} 自动重试，` : "";

    if (state.state === "not_configured" && !data.settings.modelId) {
      banner.dataset.tone = "warn";
      title.textContent = "注意：尚未设置上下文综合模型";
      statusText.textContent = "将继续完整保留活跃短期记录，暂不自动执行短期综合与长期整理。";
      modelLink.hidden = true;
      settingsBtn.hidden = false;
      settingsBtn.textContent = "设置上下文模型";
      settingsBtn.className = "setup-primary";
      return;
    }

    if (state.state === "not_configured") {
      banner.dataset.tone = "warn";
      title.textContent = "注意：模型服务连接未就绪";
      statusText.textContent = `后台综合与整理暂缓执行，当前继续使用活跃短期记录（已指定模型：${data.settings.modelId}）。`;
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
          ? "综合服务已暂停：模型鉴权失败"
          : state.state === "config_error"
            ? "综合服务已暂停：模型配置有误"
            : "综合服务已暂停自动恢复";
      statusText.textContent = "原始记录与现有长期上下文安全保留，请检查模型配置或手动恢复服务。";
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
      title.textContent = state.state === "rate_limited" ? "综合服务限流等待中" : "综合服务暂不可用";
      statusText.textContent = `${retryNote}期间原始记录与已有长期上下文正常保留。`;
      modelLink.hidden = true;
      resumeBtn.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "上下文设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    banner.dataset.tone = "error";
    title.textContent = `存在 ${failedTotal} 个上下文域的任务异常`;
    statusText.textContent = "原始记录与现有经历未受影响，请在下方任务列表中查看原因或重试。";
    modelLink.hidden = true;
    settingsBtn.hidden = true;
  }

  function renderOverview(): void {
    if (!data) return;
    const overview = el("global-overview");
    if (!overview) return;
    overview.replaceChildren();

    const shortTotal = data.channels.reduce((n, c) => n + c.shortCount, 0);
    const archivedTotal = data.channels.reduce((n, c) => n + c.archived, 0);
    const capacityTotal = data.channels.reduce((n, c) => n + c.capacity, 0);
    const excessTotal = data.channels.reduce((n, c) => n + c.excess, 0);
    const entryTotal = data.channels.reduce((n, c) => n + c.entryCount, 0);
    const longBytesTotal = data.channels.reduce((n, c) => n + c.longBytes, 0);
    const subdividedScopes = data.channels.filter((c) => c.subdivided).reduce((n, c) => n + c.scopeCount, 0);
    const conversationTotal = data.channels.reduce((n, c) => n + c.conversationCount, 0);
    const runningJobs = data.jobs.filter((j) => j.status === "pending" || j.status === "processing").length;
    const failedJobs = data.jobs.filter((j) => j.status === "failed").length;

    const shortParts: string[] = [];
    if (data.channels.length) {
      shortParts.push(
        `${data.channels.length} 个渠道${subdividedScopes ? ` · ${subdividedScopes} 个上下文域` : ""} · ${conversationTotal} 个会话`,
      );
    } else {
      shortParts.push("暂无活跃渠道");
    }
    if (archivedTotal) shortParts.push(`无损归档 ${archivedTotal} 条`);

    const capParts: string[] = [];
    if (capacityTotal > 0) {
      capParts.push(`已占用 ${Math.round((shortTotal / capacityTotal) * 100)}%`);
      if (excessTotal) capParts.push(`超出 ${excessTotal} 条`);
    } else {
      capParts.push(`默认每域 ${data.settings.capacity} 条`);
    }

    const jobParts: string[] = [];
    if (runningJobs) jobParts.push(`${runningJobs} 项排队或执行中`);
    if (failedJobs) jobParts.push(`${failedJobs} 项异常待处理`);
    if (!jobParts.length) jobParts.push("空闲");

    const metrics = [
      { label: "活跃短期记录", value: shortTotal.toLocaleString(), note: shortParts.join(" · "), alert: false },
      { label: "短期总容量", value: capacityTotal.toLocaleString(), note: capParts.join(" · "), alert: false },
      {
        label: "长期上下文库",
        value: entryTotal.toLocaleString(),
        note: entryTotal ? `共 ${bytes(longBytesTotal)} · 默认阈值 ${bytes(data.settings.organizeThreshold)}` : `暂无经历 · 默认阈值 ${bytes(data.settings.organizeThreshold)}`,
        alert: false,
      },
      { label: "综合与整理任务", value: (runningJobs + failedJobs).toLocaleString(), note: jobParts.join(" · "), alert: failedJobs > 0 },
    ];

    for (const m of metrics) {
      const item = node("div", "", `context-metric${m.alert ? " is-alert" : ""}`);
      item.append(node("span", m.label, "context-metric-label"), node("strong", m.value), node("small", m.note));
      overview.append(item);
    }
  }

  function buildScopeRow(scope: ScopeSummary, globalSettings: Settings): HTMLElement {
    const row = node("div", "", "context-scope-item");
    row.dataset.scope = scope.id;

    const top = node("div", "", "context-scope-top");
    const titleWrap = node("span", "", "context-scope-title");
    titleWrap.append(
      node("strong", scope.title),
      node("span", scopeKindLabel(scope.kind), "context-scope-badge"),
    );

    const taskText = scope.task
      ? `${jobKindName(scope.task.kind)}${jobStateLabel(scope.task)}`
      : scope.autoOrganize
        ? "自动整理开启"
        : "自动整理关闭";
    const taskCls =
      scope.task?.status === "failed"
        ? "context-session-state is-error"
        : scope.task && (scope.task.status === "pending" || scope.task.status === "processing")
          ? "context-session-state is-active"
          : "context-scope-badge";
    top.append(titleWrap, node("span", taskText, taskCls));

    const metaParts = [
      `短期 ${scope.shortCount} / ${scope.capacity} 条${scope.archived ? `（归档 ${scope.archived}）` : ""}`,
      `长期 ${scope.entryCount} 条 · ${bytes(scope.longBytes)} / 阈值 ${bytes(scope.organizeThreshold)}`,
      `自动整理${scope.autoOrganize ? "已开启" : "已关闭"}`,
    ];
    if (scope.lastOrganizeBefore !== null && scope.lastOrganizeAfter !== null) {
      metaParts.push(`最近整理：${bytes(scope.lastOrganizeBefore)} → ${bytes(scope.lastOrganizeAfter)}`);
    } else if (scope.lastOrganizedAt) {
      metaParts.push(`最近整理 ${stamp(scope.lastOrganizedAt)}`);
    }
    if (scope.task?.error) metaParts.push(failureText(scope.task.error));

    const actions = node("div", "", "context-scope-actions");
    const organizeBtn = button("开始整理", () =>
      triggerOrganize(`/api/v1/context/scopes/${encodeURIComponent(scope.id)}/organize`, organizeBtn),
    );
    actions.append(
      button("上下文记录", () =>
        showContextRecords({
          heading: `${scope.title} · 上下文记录`,
          conversations: scope.conversations,
          scope,
        }),
      ),
      button("长期上下文", () =>
        showLongTermEntries({
          heading: `${scope.title} · 长期上下文`,
          scope,
        }),
      ),
      organizeBtn,
      button("域设置", () =>
        openOverrideSettings({
          heading: `${scope.title} · 上下文域设置`,
          note: "留空或选择“继承全局默认设置”时使用全局默认参数；修改仅作用于此上下文域。",
          endpoint: `/api/v1/context/scopes/${encodeURIComponent(scope.id)}/settings`,
          overrides: scope.overrides,
          defaults: globalSettings,
        }),
      ),
    );

    row.append(top, node("div", metaParts.join(" · "), "context-scope-meta"), actions);
    return row;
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
    const actions = node("div", "", "context-channel-actions");

    const capacity = node("div", "", "context-capacity");
    const capacityContent = node("div", "", "context-capacity-content");
    capacityContent.append(count, geoLayer, notes);
    capacity.append(capacityContent);
    heroInner.append(heading, capacity, actions);
    hero.append(heroInner);

    const secondary = node("div", "", "context-channel-secondary");
    section.append(hero, secondary);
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
      target.replaceChildren(node("p", "暂无活跃渠道上下文。", "context-empty"));
      return;
    }

    const existing = new Map<string, HTMLElement>();
    for (const rawChild of Array.from(target.children)) {
      const child = rawChild as HTMLElement;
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
      const actionsEl = section.querySelector<HTMLElement>(".context-channel-actions")!;
      const secondaryEl = section.querySelector<HTMLElement>(".context-channel-secondary")!;

      const excess = Math.max(0, channel.shortCount - channel.capacity);
      const fillState =
        channel.shortCount === 0
          ? "empty"
          : excess > 0
            ? "over"
            : channel.capacity > 0 && channel.shortCount >= channel.capacity
              ? "full"
              : "normal";
      hero.dataset.fillState = fillState;
      hero.setAttribute("aria-label", `${channel.name} 短期记录 ${channel.shortCount} 条，总容量 ${channel.capacity} 条`);

      const max = Math.max(channel.shortCount, channel.capacity, 1);
      const fillPct = channel.shortCount > 0 ? (Math.min(channel.shortCount, channel.capacity) / max) * 100 : 0;
      const nominalPct = excess > 0 ? (channel.capacity / max) * 100 : 100;
      const overflowPct = excess > 0 ? (excess / max) * 100 : 0;
      fillEl.style.width = `${fillPct}%`;
      overflowEl.style.left = `${nominalPct}%`;
      overflowEl.style.width = `${overflowPct}%`;
      boundaryEl.style.left = `${nominalPct}%`;

      headingTitle.textContent = channel.name;
      const stateText = channel.reason
        ? channelReasons[channel.reason] ?? channel.reason
        : !channel.subdivided && channel.task
          ? `${jobKindName(channel.task.kind)}${jobStateLabel(channel.task)}`
          : "运行正常";
      stateEl.textContent = stateText;
      stateEl.className = channel.failed
        ? "context-channel-state is-error"
        : channel.reason
          ? "context-channel-state is-warn"
          : "context-channel-state";

      currentEl.textContent = channel.shortCount.toLocaleString();
      maxEl.textContent = channel.capacity.toLocaleString();

      const notesParts: string[] = [];
      if (channel.subdivided) {
        notesParts.push(`${channel.scopeCount} 个上下文域`);
        notesParts.push(`长期 ${channel.entryCount} 条 · ${bytes(channel.longBytes)}`);
        if (channel.processing) notesParts.push(`执行中 ${channel.processing} 域`);
        if (channel.queued) notesParts.push(`排队 ${channel.queued} 域`);
        if (channel.failed) notesParts.push(`异常 ${channel.failed} 域`);
        if (channel.archived) notesParts.push(`无损归档 ${channel.archived} 条`);
      } else {
        notesParts.push(`长期 ${channel.entryCount} 条 · ${bytes(channel.longBytes)} / 整理阈值 ${bytes(channel.organizeThreshold)}`);
        notesParts.push(`自动整理${channel.autoOrganize ? "已开启" : "已关闭"}`);
        if (channel.archived) notesParts.push(`无损归档 ${channel.archived} 条`);
        if (channel.lastOrganizeBefore !== null && channel.lastOrganizeAfter !== null) {
          notesParts.push(`最近整理：${bytes(channel.lastOrganizeBefore)} → ${bytes(channel.lastOrganizeAfter)}`);
        } else if (channel.lastOrganizedAt) {
          notesParts.push(`最近整理 ${stamp(channel.lastOrganizedAt)}`);
        }
      }
      notesEl.hidden = false;
      notesEl.textContent = notesParts.join(" · ");
      notesEl.className = channel.failed ? "context-channel-notes is-error" : "context-channel-notes";

      actionsEl.replaceChildren();
      actionsEl.append(
        button("上下文记录", () =>
          showContextRecords({
            heading: `${channel.name} · 上下文记录`,
            conversations: channel.conversations,
            channel,
          }),
        ),
        button("长期上下文", () =>
          showLongTermEntries({
            heading: `${channel.name} · 长期上下文`,
            channel,
          }),
        ),
      );
      if (!channel.subdivided) {
        const organizeBtn = button("开始整理", () =>
          triggerOrganize(`/api/v1/context/channels/${encodeURIComponent(channel.channelId)}/organize`, organizeBtn),
        );
        actionsEl.append(
          organizeBtn,
          button("渠道设置", () =>
            openOverrideSettings({
              heading: `${channel.name} · 渠道上下文设置`,
              note: `设置 ${channel.name} 渠道的短期容量、长期整理阈值与自动整理开关；留空时继承全局默认设置。`,
              endpoint: `/api/v1/context/channels/${encodeURIComponent(channel.channelId)}/settings`,
              overrides: channel.overrides,
              defaults: data!.settings,
            }),
          ),
        );
      }

      secondaryEl.replaceChildren();
      if (channel.subdivided) {
        const scopeSection = node("div", "", "context-scope-section");
        const scopeHead = node("div", "", "context-scope-head");
        scopeHead.append(node("span", `上下文域（${channel.scopes.length}）`));
        const isExpanded = expandedChannels.has(channel.channelId);
        if (channel.scopes.length > 4) {
          const headActions = node("span", "", "context-scope-actions");
          headActions.append(
            button(isExpanded ? "收起列表" : `展开全部 (${channel.scopes.length})`, () => {
              if (expandedChannels.has(channel.channelId)) expandedChannels.delete(channel.channelId);
              else expandedChannels.add(channel.channelId);
              renderChannels();
            }),
            button("全部域面板", () => showScopesPanel(channel)),
          );
          scopeHead.append(headActions);
        }
        scopeSection.append(scopeHead);

        const scopeList = node("div", "", "context-scope-list");
        if (!channel.scopes.length) {
          scopeList.append(node("p", "暂无已激活的上下文域。", "context-session-empty"));
        } else {
          const visibleScopes = isExpanded ? channel.scopes : channel.scopes.slice(0, 4);
          for (const scope of visibleScopes) {
            scopeList.append(buildScopeRow(scope, data.settings));
          }
        }
        scopeSection.append(scopeList);
        secondaryEl.append(scopeSection);
      } else {
        const sessionList = node("div", "", "context-session-list");
        sessionList.dataset.channel = channel.channelId;
        if (!channel.conversations.length) {
          sessionList.append(node("p", "暂无会话", "context-session-empty"));
        } else {
          for (const conv of channel.conversations) {
            const row = node("button", "", "context-session");
            row.type = "button";
            const nameWrap = node("span", "", "context-session-name");
            nameWrap.append(node("strong", conv.title || "Web 会话"));
            const subParts: string[] = [`共 ${conv.totalMessages} 条消息`];
            if (conv.archived) subParts.push(`无损归档 ${conv.archived} 条`);
            nameWrap.append(node("small", subParts.join(" · ")));

            const right = node("span", "", "context-session-meta");
            right.append(node("span", `短期 ${conv.shortCount} 条`, "context-session-count"));
            row.append(nameWrap, right);
            row.addEventListener("click", () =>
              showContextRecords({
                heading: `${conv.title || channel.name} · 上下文记录`,
                conversations: channel.conversations,
                initialConversationId: conv.id,
                channel,
              }),
            );
            sessionList.append(row);
          }
        }
        secondaryEl.append(sessionList);
      }

      if (target.children[i] !== section) {
        target.insertBefore(section, target.children[i] ?? null);
      }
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
        channelIcon(channel.channelId),
        node("span", channel.name, "context-level-label"),
        node("span", `${channel.entryCount.toLocaleString()} 条经历`, "context-level-count"),
      );
      item.append(top);

      const stats = node("span", "", "context-level-stats");
      stats.append(node("span", bytes(channel.longBytes), "context-level-volume"));
      const meta: string[] = [];
      if (channel.subdivided) meta.push(`${channel.scopeCount} 个上下文域`);
      else if (channel.conversationCount) meta.push(`${channel.conversationCount} 个会话`);
      if (channel.archivedEntryCount) meta.push(`历史 ${channel.archivedEntryCount} 条`);
      if (meta.length) stats.append(node("span", meta.join(" · "), "context-level-meta"));

      if (channel.failed) {
        stats.append(node("span", "存在异常任务", "context-level-work is-error"));
      } else if (channel.processing || channel.queued) {
        stats.append(node("span", "综合或整理进行中", "context-level-work"));
      }
      item.append(stats, node("span", "查看长期经历与来源 →", "context-level-action"));
      item.addEventListener("click", () =>
        showLongTermEntries({
          heading: `${channel.name} · 长期上下文`,
          channel,
        }),
      );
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
        : "收起历史任务"
      : `查看历史任务 (${completedList.length})`;

    if (showCompletedJobs) {
      bar.dataset.state = "history";
      summary.textContent = completedList.length ? `历史综合与整理任务 · 共 ${completedList.length} 项` : "暂无历史任务";
    } else if (!activeList.length) {
      bar.dataset.state = "idle";
      summary.textContent = "当前没有进行中或异常的任务";
    } else if (failedCount > 0) {
      bar.dataset.state = "error";
      const runningCount = activeList.length - failedCount;
      summary.textContent = runningCount ? `${runningCount} 项进行中 · ${failedCount} 项异常待处理` : `${failedCount} 项异常待处理`;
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
      top.append(
        node("span", jobKindName(job.kind), "context-job-stage"),
        node("strong", job.scopeTitle),
      );
      const meta: string[] = [];
      meta.push(job.kind === "organize" ? `${job.entryCount} 条经历` : `${job.recordCount} 条消息`);
      if (job.beforeBytes !== null && job.afterBytes !== null) {
        meta.push(`${bytes(job.beforeBytes)} → ${bytes(job.afterBytes)}`);
      } else if (job.inputBytes !== null) {
        meta.push(`输入 ${bytes(job.inputBytes)}`);
      }
      if (job.attempts) meta.push(`尝试 ${job.attempts} 次`);
      main.append(top, node("span", meta.join(" · "), "context-job-meta"));
      if (job.error && job.status !== "done") {
        main.append(node("span", failureText(job.error), "context-error"));
      }
      const stateCls = job.status === "failed" ? "context-job-state is-error" : "context-job-state";
      row.append(main, node("span", jobStateLabel(job), stateCls));
      row.addEventListener("click", () => jobDetails(job));
      jobs.append(row);
    }
  }

  function syncSettingsForm(): void {
    if (!data || dirty) return;
    const s = data.settings;
    const setVal = (name: string, val: string) => {
      const input = field(name);
      if (input) input.value = val;
    };
    const setCheck = (name: string, val: boolean) => {
      const input = field(name) as HTMLInputElement | null;
      if (input) input.checked = val;
    };
    setVal("modelId", s.modelId);
    setCheck("stream", s.stream);
    setVal("synthesisPrompt", s.synthesisPrompt);
    setVal("organizePrompt", s.organizePrompt);
    setVal("capacity", String(s.capacity));
    setVal("organizeThreshold", String(s.organizeThreshold));
    setCheck("autoOrganize", s.autoOrganize);
    setVal("minRecords", String(s.planning.minRecords));
    setVal("maxRecords", String(s.planning.maxRecords));
    setVal("minBytes", String(s.planning.minBytes));
    setVal("maxInputBytes", String(s.planning.maxInputBytes));
    setVal("maxWaitMs", String(s.planning.maxWaitMs / 1000));
    setVal("maxGapMs", String(s.planning.maxGapMs / 1000));
  }

  function render(): void {
    if (!data) return;
    renderServiceBanner();
    renderOverview();

    const configuredNote = el("context-configured");
    if (configuredNote) {
      configuredNote.textContent = data.configured
        ? `当前使用 ${data.settings.modelId} 执行短期综合与长期整理。`
        : data.settings.modelId
          ? "主模型服务尚未就绪，后台综合与整理暂缓执行；原始记录正常保留。"
          : "尚未配置综合与整理模型，自动任务已暂停；原始记录正常保留。";
    }

    syncSettingsForm();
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
      lastLoadedAt = new Date();
      delete root.dataset.stale;
      render();
      if (feedback?.dataset.tone !== "ok") tell("");
    } catch {
      if (data && lastLoadedAt) {
        root.dataset.stale = "true";
        tell(
          `数据已过期（当前展示 ${lastLoadedAt.toLocaleTimeString()} 读取的缓存内容）：无法连接后端刷新最新上下文，请检查服务连接后重试。`,
          "error",
        );
      } else {
        delete root.dataset.stale;
        el("global-channels")?.replaceChildren(node("p", "无法读取全局上下文，请检查服务连接后重试。", "context-empty"));
        tell("无法读取全局上下文，请检查服务连接后重试。", "error");
      }
    } finally {
      loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  settingsForm?.addEventListener("input", () => {
    dirty = true;
  });
  settingsForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const num = (name: string) => Number(field(name)?.value ?? 0);
    const payload: Settings = {
      modelId: field("modelId")?.value ?? "",
      stream: Boolean((field("stream") as HTMLInputElement | null)?.checked),
      synthesisPrompt: field("synthesisPrompt")?.value ?? "",
      organizePrompt: field("organizePrompt")?.value ?? "",
      capacity: num("capacity"),
      organizeThreshold: num("organizeThreshold"),
      autoOrganize: Boolean((field("autoOrganize") as HTMLInputElement | null)?.checked),
      planning: {
        minRecords: num("minRecords"),
        maxRecords: num("maxRecords"),
        minBytes: num("minBytes"),
        maxInputBytes: num("maxInputBytes"),
        maxWaitMs: Math.round(num("maxWaitMs") * 1000),
        maxGapMs: Math.round(num("maxGapMs") * 1000),
      },
    };
    void request("/api/v1/context/settings", "PUT", payload)
      .then(async () => {
        dirty = false;
        settingsDialog?.close();
        await refresh();
        tell("全局上下文设置已保存。", "ok");
      })
      .catch(() => tell("无法保存设置，请检查各项数值范围。", "error"));
  });

  el("context-load-models")?.addEventListener("click", () => {
    void request<{ models: string[] }>("/api/v1/model/list", "POST", {})
      .then((result) => {
        el("context-model-list")?.replaceChildren(...result.models.map((id) => new Option(id, id)));
        tell(`已读取 ${result.models.length} 个可用模型。`, "ok");
      })
      .catch(() => tell("无法读取模型列表，可直接输入模型名称。", "error"));
  });

  const bindOpenButton = (btn: HTMLElement | null | undefined) => {
    btn?.addEventListener("click", () => {
      const targetId = btn.dataset.contextOpen || "context-settings-dialog";
      const dialog = el<HTMLDialogElement>(targetId);
      if (!dialog) return;
      syncSettingsForm();
      for (const msg of Array.from(dialog.querySelectorAll<HTMLElement>(".context-dialog-feedback"))) {
        msg.textContent = "";
      }
      if (!dialog.open) dialog.showModal();
    });
  };
  if (typeof document.querySelectorAll === "function") {
    document.querySelectorAll<HTMLElement>("[data-context-open]").forEach((btn) => bindOpenButton(btn));
  } else {
    bindOpenButton(headerSettingsBtn);
    bindOpenButton(el("context-banner-settings"));
  }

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
        tell("已恢复综合服务。", "ok");
      })
      .catch(() => tell("无法恢复综合服务。", "error"));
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
