type Settings = {
  modelId: string;
  prompt: string;
  threshold: number;
  maxLevel: number;
  stream: boolean;
  planning: {
    minRecords: number;
    minBytes: number;
    maxWaitMs: number;
    maxRecords: number;
    maxInputBytes: number;
    maxGapMs: number;
  };
};
type Partition = {
  id: string;
  title: string;
  channelId: string;
  starcoreId: string;
  botInstance: string | null;
  conversationType: string | null;
  count: number;
  archived: number;
  buffered: number;
  status: string;
};
type Block = {
  id: string;
  conversationId: string;
  level: number;
  content: string;
  firstAt: string;
  lastAt: string;
  modelId: string;
  active: number;
  valid: boolean;
  persons?: Record<string, string>;
  replacement?: { id: string; status: string };
};
type FailureDiagnostic = {
  source: "upstream" | "stardust";
  category: string;
  code?: string;
  type?: string;
  message?: string;
  status?: number;
  modelId?: string;
  durationMs?: number;
};
type Job = {
  id: string;
  conversationId: string;
  level: number;
  refs: string[];
  status: string;
  attempts: number;
  error: string | null;
  inputBytes: number | null;
  outputBytes: number | null;
  resolution: string | null;
  parentId: string | null;
  priorIds: string[];
  failureDiagnostic: FailureDiagnostic | null;
  metrics: {
    xmlInputBytes: number;
    requestBytes: number;
    outputBudgetTokens: number;
    contextBeforeBytes: number | null;
    contextAfterBytes: number | null;
  } | null;
};
type RecordView = {
  id: string;
  sequence: number;
  starcoreId: string;
  role: string;
  status: string;
  createdAt: string;
  content: string;
  sender: string | null;
  personId: string | null;
  channelId: string;
  identityId: string | null;
  spaceId: string | null;
  conversationType: string | null;
  archived: boolean;
};
type Channel = {
  channelId: string;
  count: number;
  archived: number;
  capacity: number;
  excess: number;
  queued: number;
  compressing: number;
  buffered: number;
  waiting: number;
  blocked: number;
  reason: string | null;
};
type Overview = {
  settings: Settings;
  configured: boolean;
  service: { state: string; category: string | null; retryAt: number | null };
  channels: Channel[];
  partitions: Partition[];
  blocks: Block[];
  jobs: Job[];
  records: RecordView[];
  topLevel: { level: number; count: number; bytes: number; overThresholdPartitions: number };
};
type Source = Partial<Block> & {
  id: string;
  kind: "block" | "record" | "missing";
  sequence?: number;
  role?: string;
  status?: string;
  sender?: string;
  createdAt?: string;
};

const labels: Record<string, string> = {
  active: "活跃",
  backlog: "积压",
  pending: "排队中",
  processing: "压缩中",
  done: "已完成",
  omitted: "已省略",
  failed: "失败",
};
const reasons: Record<string, string> = {
  MODEL_NOT_CONFIGURED: "压缩已暂停",
  PROVIDER_UNAVAILABLE: "模型连接未就绪",
  BLOCKED: "有阻塞任务",
  COMPRESSING: "正在压缩",
  QUEUED: "排队等待",
  BACKLOG: "等待合并",
  split: "已拆分",
  replanned: "已重新规划",
  no_gain: "无损归档",
  blocked: "阻塞",
  permanent: "已停止自动重试",
};
const failureLabels: Record<string, string> = {
  AUTH_FAILED: "模型服务认证失败",
  MODEL_NOT_FOUND: "模型或接口不存在",
  RATE_LIMITED: "模型服务限流",
  UPSTREAM_BAD_REQUEST: "模型服务拒绝请求",
  UPSTREAM_ERROR: "模型服务返回错误",
  UPSTREAM_FORBIDDEN: "模型服务拒绝访问",
  UPSTREAM_PAYLOAD_TOO_LARGE: "请求体积过大",
  CONTEXT_TOO_LARGE: "压缩输入超出模型容量",
  COMPRESSION_INPUT_TOO_LARGE: "压缩输入超出容量",
  SINGLE_SOURCE_TOO_LARGE: "单条记录超出容量，原文已保留",
  SPLIT_TOO_SMALL: "无法继续拆分，原文已保留",
  SPLIT_LIMIT: "已达拆分深度上限",
  INVALID_RESPONSE: "模型返回无效响应",
  INVALID_COMPRESSION: "压缩结果格式或长度无效",
  INVALID_COMPRESSION_FORMAT: "压缩结果格式无效",
  INVALID_PERSON_REFERENCE: "压缩结果包含无效的人物引用",
  COMPRESSION_OUTPUT_TOO_LARGE: "压缩结果超过安全上限",
  COMPRESSION_NO_GAIN: "压缩未缩减体积，已保留原文",
  TIMEOUT: "模型请求超时",
  COMPRESSION_TIMEOUT: "压缩任务超时",
  NETWORK_ERROR: "模型服务网络错误",
  DNS_ERROR: "模型服务地址解析失败",
  CONNECTION_REFUSED: "模型服务拒绝连接",
  CONNECTION_INTERRUPTED: "模型服务连接中断",
  TLS_ERROR: "模型服务 TLS 连接失败",
  NOT_CONFIGURED: "模型服务未配置",
  COMPRESSION_FAILED: "压缩失败",
};

const failureSummary = (job: Job) =>
  job.attempts === 0 && job.error
    ? failureLabels[job.error] ?? job.error
    : job.failureDiagnostic
      ? failureLabels[job.failureDiagnostic.category] ?? job.failureDiagnostic.category
      : job.error
        ? failureLabels[job.error] ?? job.error
        : "";

const showFailure = (job: Job) =>
  job.attempts > 0
    ? !!(job.error || job.failureDiagnostic)
    : !!job.error &&
      [
        "COMPRESSION_INPUT_TOO_LARGE",
        "SINGLE_SOURCE_TOO_LARGE",
        "SPLIT_TOO_SMALL",
        "SPLIT_LIMIT",
        "SOURCE_INVALID",
        "BATCH_REPLANNED",
      ].includes(job.error);

const isCompletedJob = (job: Job) =>
  job.status === "done" ||
  job.status === "omitted" ||
  job.resolution === "split" ||
  job.resolution === "replanned";

const isActivePipelineJob = (job: Job) =>
  (job.status === "pending" || job.status === "processing" || job.status === "failed") &&
  !["split", "replanned", "no_gain"].includes(job.resolution ?? "");

const channelName = (id: string) => ({ web: "Web", "qq-bot": "QQ" } as Record<string, string>)[id] ?? id;
const time = (value: string | undefined) => (value ? new Date(value).toLocaleString() : "—");
const bytes = (value: number | null) => (value === null ? "—" : `${value.toLocaleString()} B`);

async function request<T>(path: string, method = "GET", value?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(value === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? "REQUEST_FAILED");
  return result;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (className) n.className = className;
  return n;
}

function button(text: string, action: () => void, className = "context-text-btn"): HTMLButtonElement {
  const n = node("button", text, className);
  n.type = "button";
  n.addEventListener("click", action);
  return n;
}

function levelSymbol(depth: number, maxDepth: number): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const layerGap = 8;
  const height = 40 + (Math.max(4, maxDepth) - 1) * layerGap;
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "context-level-symbol");
  svg.setAttribute("viewBox", `0 ${64 - height} 88 ${height}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  // Draw from the shared bottom plane upward so each new plane sits in front.
  for (let layer = 0; layer < depth; layer++) {
    const plane = document.createElementNS(namespace, "path");
    plane.setAttribute("d", "M 44 30 L 78 45 L 44 60 L 10 45 Z");
    const centerOffset = (Math.max(4, maxDepth) - depth) * layerGap / 2;
    plane.setAttribute("transform", `translate(0 ${-centerOffset - layer * layerGap})`);
    svg.append(plane);
  }
  return svg;
}

function sourceButton(id: string): HTMLElement {
  const container = node("div", "", "context-source");
  container.append(
    button(
      "追溯来源",
      () => {
        container.replaceChildren(node("p", "正在读取来源…", "context-note"));
        void request<{ sources: Source[] }>(`/api/v1/context/jobs/${id}/sources`)
          .then((data) => {
            container.replaceChildren();
            if (!data.sources.length) {
              container.append(node("p", "没有可用来源。", "context-note"));
              return;
            }
            const list = node("div", "", "context-source-tree");
            for (const source of data.sources) {
              const row = node("div", "", "context-source-item");
              if (source.kind === "block") {
                row.append(
                  node("strong", `L${source.level} · ${time(source.firstAt)} – ${time(source.lastAt)}`),
                  node("p", source.content ?? "", "global-context-text"),
                  sourceButton(source.id),
                );
              } else if (source.kind === "record") {
                row.append(
                  node("p", `消息 #${source.sequence} · ${source.sender ?? source.role} · ${time(source.createdAt)} · ${source.status}`),
                );
              } else {
                row.append(node("p", "早期来源记录已不可用", "context-note"));
              }
              list.append(row);
            }
            container.append(list);
          })
          .catch(() => container.replaceChildren(node("p", "无法读取来源。", "context-error")));
      },
      "context-text-btn",
    ),
  );
  return container;
}

export function initializeGlobalContextUI(): void {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const root = el("global-content");
  if (!root) return;
  const feedback = el("global-feedback");
  const model = el<HTMLInputElement>("context-model");
  const stream = el<HTMLInputElement>("context-stream");
  const prompt = el<HTMLTextAreaElement>("context-prompt");
  const threshold = el<HTMLInputElement>("context-threshold");
  const level = el<HTMLInputElement>("context-level");
  const minRecords = el<HTMLInputElement>("context-min-records");
  const minBytes = el<HTMLInputElement>("context-min-bytes");
  const maxWait = el<HTMLInputElement>("context-max-wait");
  const maxRecords = el<HTMLInputElement>("context-max-records");
  const maxInput = el<HTMLInputElement>("context-max-input");
  const maxGap = el<HTMLInputElement>("context-max-gap");
  const form = el<HTMLFormElement>("context-settings");
  const detail = el<HTMLDialogElement>("context-detail-dialog");
  const detailContent = el("context-detail-content");

  let data: Overview | undefined;
  let loading = false;
  let dirty = false;
  let completed = false;
  let detailGeneration = 0;

  const kind = (p: Partition) =>
    p.conversationType === "group"
      ? "群聊"
      : p.conversationType === "private"
        ? "私聊"
        : p.channelId === "web"
          ? "Web 会话"
          : "会话";

  const displayName = (id: string) => {
    const p = data?.partitions.find((item) => item.id === id);
    if (!p) return "未知会话";
    const title = p.title || kind(p);
    const suffix = p.channelId !== "web" && p.title && p.title !== kind(p) ? `（${kind(p)}）` : "";
    return `${channelName(p.channelId)} / ${title}${suffix}`;
  };

  const fullDiagnosticName = (id: string) => {
    const p = data?.partitions.find((item) => item.id === id);
    return p
      ? `${displayName(id)}${p.botInstance ? ` · 实例 ${p.botInstance}` : ""} · ${p.id}`
      : id;
  };

  const showDetail = (title: string, children: HTMLElement[]) => {
    if (!detail || !detailContent) return;
    detailGeneration++;
    detail.classList.remove("is-session-reader");
    detail.querySelector(".context-reader-toolbar")?.remove();
    const titleEl = el("context-detail-title");
    if (titleEl) titleEl.textContent = title;
    const subtitle = el("context-detail-subtitle");
    if (subtitle) { subtitle.hidden = true; subtitle.textContent = ""; }
    detail.removeAttribute("aria-describedby");
    for (const target of Array.from(detail.querySelectorAll<HTMLElement>(".context-dialog-feedback"))) {
      target.textContent = "";
    }
    detailContent.replaceChildren(...children);
    if (!detail.open) detail.showModal();
  };

  function clearContextButton(conversationId: string, container: HTMLElement): HTMLButtonElement {
    const clear = button("清空此上下文", () => {
      const generation = detailGeneration;
      if (!window.confirm(`确定清空“${displayName(conversationId)}”的短期上下文、所有层级的长期压缩块和压缩任务？原始聊天记录会保留。`)) return;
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
          if (detail?.open && generation === detailGeneration) {
            let error = container.querySelector<HTMLElement>(".context-error");
            if (!error) { error = node("span", "", "context-error"); error.setAttribute("role", "alert"); container.append(error); }
            error.textContent = "清空失败，请重试。";
          }
        });
    });
    return clear;
  }

  function showSessionRecords(partition: Partition, records: RecordView[], generation: number): void {
    if (!detail || !detailContent || !detail.open || generation !== detailGeneration) return;
    detail.classList.add("is-session-reader");
    const subtitle = el("context-detail-subtitle");
    if (subtitle) {
      subtitle.textContent = `${kind(partition)} · ${records.length} 条记录`;
      subtitle.hidden = false;
      detail.setAttribute("aria-describedby", subtitle.id);
    }
    const toolbar = node("div", "", "context-reader-toolbar");
    const toggle = button("原始视图", () => {
      raw = !raw;
      toggle.setAttribute("aria-pressed", String(raw));
      renderRecords();
    });
    toggle.setAttribute("aria-pressed", "false");
    toggle.title = "原始视图展示保存的记录正文与会话内成员标识；模型上下文可能经过处理。";
    toolbar.append(toggle, clearContextButton(partition.id, toolbar));
    detail.querySelector(".context-dialog-head")?.append(toolbar);
    const list = node("div", "", "context-reader-list");
    const names = new Map<string, string>();
    const aliases = [...new Set(records.map(record => record.sender).filter((sender): sender is string => Boolean(sender)))];
    let raw = false;

    function shortSender(sender: string): string {
      const prefix = sender.startsWith("成员-") ? "成员-" : "成员 ";
      const value = sender.startsWith("成员-") ? sender.slice(3) : sender;
      let length = Math.min(6, value.length);
      while (length < value.length && aliases.some(other => other !== sender && other.replace(/^成员-/, "").slice(0, length) === value.slice(0, length))) length++;
      return prefix + value.slice(0, length);
    }

    function senderName(record: RecordView): string {
      if (record.personId && names.has(record.personId)) return names.get(record.personId)!;
      if (record.sender) return shortSender(record.sender);
      if (record.role === "assistant") return "助手";
      return partition.channelId === "web" ? "用户" : "未知成员";
    }

    function readableContent(record: RecordView): string {
      if (partition.channelId !== "qq-bot") return record.content;
      return record.content
        .replace(/<@!?([a-zA-Z0-9_-]{1,128})>/g, (_match, id: string) => `@成员 ${id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`)
        .replace(/\[<face,id=\d+\/?\>\]/g, "[QQ 表情]")
        .replace(/<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g, "[QQ 表情]")
        .replace(/\[CQ:(image|file),file=[^,\]\r\n]+(?:,[^\]\r\n]*)?\]/g, (_match, type: string) => type === "image" ? "[图片]" : "[文件]");
    }

    function renderRecords(): void {
      list.replaceChildren();
      if (!records.length) {
        list.append(node("p", "当前会话没有活跃的短期原始记录。", "context-note"));
        return;
      }
      let previous: RecordView | undefined;
      let previousDay = "";
      let group: HTMLElement | undefined;
      for (const record of records) {
        const date = new Date(record.createdAt);
        const valid = Number.isFinite(date.getTime());
        const day = valid ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : "unknown";
        const previousTime = previous ? Date.parse(previous.createdAt) : NaN;
        const interval = date.getTime() - previousTime;
        const sameSender = previous && (record.sender ? record.sender === previous.sender : !previous.sender && (record.role === "assistant" || partition.channelId === "web"));
        const sameGroup = !raw && previous && day === previousDay && valid && Number.isFinite(previousTime) && interval >= 0 && interval <= 300000 && sameSender && record.role === previous.role && record.channelId === previous.channelId && record.starcoreId === previous.starcoreId && record.conversationType === previous.conversationType && record.identityId === previous.identityId;
        if (!raw && day !== previousDay) {
          list.append(node("div", valid ? date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : "日期未知", "context-reader-date"));
        }
        if (!sameGroup) {
          group = node("article", "", "context-reader-group");
          const head = node("div", "", "context-reader-head");
          const name = node("strong", senderName(record), "context-reader-sender");
          if (record.personId) name.dataset.personId = record.personId;
          const when = node("time", valid ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "时间未知", "context-reader-time");
          if (valid) when.dateTime = record.createdAt;
          when.title = record.createdAt;
          head.append(name, when);
          group.append(head);
          list.append(group);
        }
        if (raw) {
          group!.querySelector(".context-reader-time")!.textContent = record.createdAt || "时间未知";
          group!.append(node("p", `序号 ${record.sequence} · 成员标识 ${record.sender ?? "无"} · 角色 ${record.role}${record.archived ? " · 无损归档" : ""}`, "context-reader-raw-meta"));
        }
        const message = node("p", raw ? record.content : readableContent(record), "context-reader-message");
        message.title = record.createdAt;
        group!.append(message);
        previous = record;
        previousDay = day;
      }
    }

    detailContent.replaceChildren(list);
    renderRecords();
    const personIds = [...new Set(records.map(record => record.personId).filter((id): id is string => Boolean(id)))];
    let nextPerson = 0;
    const resolveNames = async () => {
      while (nextPerson < personIds.length && detail.open && generation === detailGeneration) {
        const id = personIds[nextPerson++]!;
        try {
          const result = await request<{ person: { displayName: string | null } }>(`/api/v1/people/${encodeURIComponent(id)}`);
          if (result.person.displayName && detail.open && generation === detailGeneration) {
            names.set(id, result.person.displayName);
            for (const label of Array.from(list.querySelectorAll<HTMLElement>(".context-reader-sender"))) {
              if (label.dataset.personId === id) label.textContent = result.person.displayName;
            }
          }
        } catch { /* Keep the existing session alias when a name is unavailable. */ }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, personIds.length) }, resolveNames));
  }

  const tell = (message: string, tone: "info" | "ok" | "error" = "info") => {
    const openDialogs = Array.from(root.querySelectorAll<HTMLDialogElement>("dialog[open]"));
    if (openDialogs.length) {
      for (const d of openDialogs) {
        const target = d.querySelector<HTMLElement>(".context-dialog-feedback");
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

  const jobStatus = (job: Job) =>
    job.resolution
      ? reasons[job.resolution] ?? job.resolution
      : job.status === "pending" && job.attempts > 0
        ? "等待重试"
        : labels[job.status] ?? job.status;

  function jobDetails(job: Job): void {
    const summary = node("div", "", "context-detail-item");
    summary.append(
      node("strong", displayName(job.conversationId)),
      node(
        "p",
        `来源 ${job.refs.length} 项 · 输入 ${bytes(job.inputBytes)} → 输出 ${bytes(job.outputBytes)} · 已尝试 ${job.attempts} 次`,
      ),
    );

    if (showFailure(job)) {
      const errBox = node("div", "", "context-detail-alert");
      errBox.append(node("strong", failureSummary(job)));
      const d = job.attempts > 0 ? job.failureDiagnostic : null;
      if (d?.message) errBox.append(node("p", d.message));
      summary.append(errBox);
    }

    const techDetails = node("details", "", "context-tech-disclosure");
    techDetails.append(node("summary", "技术诊断参数"));
    const techBody = node("div", "", "context-tech-body");
    techBody.append(node("p", `会话标识：${fullDiagnosticName(job.conversationId)}`));
    techBody.append(
      node(
        "p",
        `任务 ID：${job.id}${job.parentId ? ` · 上游批次：${job.parentId}` : ""}${job.priorIds.length ? ` · 重规划来源：${job.priorIds.join("、")}` : ""}`,
      ),
    );
    if (job.metrics) {
      const m = job.metrics;
      techBody.append(
        node(
          "p",
          `XML 输入 ${bytes(m.xmlInputBytes)} · 请求体积 ${bytes(m.requestBytes)} · 输出上限 ${m.outputBudgetTokens} tokens`,
        ),
      );
      if (m.contextBeforeBytes !== null && m.contextAfterBytes !== null) {
        const delta = m.contextAfterBytes - m.contextBeforeBytes;
        techBody.append(
          node(
            "p",
            `上下文体积变化：${bytes(m.contextBeforeBytes)} → ${bytes(m.contextAfterBytes)}（${delta > 0 ? `+${delta.toLocaleString()}` : delta.toLocaleString()} B）`,
          ),
        );
      }
    }
    if (showFailure(job)) {
      const d = job.attempts > 0 ? job.failureDiagnostic : null;
      if (d) {
        techBody.append(
          node(
            "p",
            `诊断分类：${d.category}${d.modelId ? ` · 模型：${d.modelId}` : ""}${d.status !== undefined ? ` · HTTP ${d.status}` : ""}${d.code ? ` · 错误码：${d.code}` : ""}${d.durationMs !== undefined ? ` · 耗时 ${d.durationMs} ms` : ""}`,
          ),
        );
      } else if (job.error) {
        techBody.append(node("p", `内部状态码：${job.error}`));
      }
    }
    techDetails.append(techBody);

    const actions = node("div", "", "context-detail-actions");
    actions.append(sourceButton(job.id));
    if (job.status === "failed" && (job.resolution === null || job.resolution === "blocked" || job.resolution === "permanent")) {
      const retry = button(
        "重试此任务",
        () => {
          retry.disabled = true;
          void request(`/api/v1/context/jobs/${job.id}/retry`, "POST")
            .then(() => {
              detail?.close();
              tell("已重新提交压缩任务。", "ok");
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

    showDetail(`L${job.level} → L${job.level + 1} · ${jobStatus(job)}`, [summary, techDetails, actions]);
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
    const blockedRecords = data.channels.reduce((sum, c) => sum + c.blocked, 0);
    const canResume = state.state !== "ready" && state.state !== "not_configured";
    resumeBtn.hidden = !canResume;

    if (state.state === "ready" && data.configured && blockedRecords === 0) {
      banner.hidden = true;
      banner.dataset.tone = "ready";
      statusText.textContent = "";
      return;
    }

    banner.hidden = false;
    const retryNote = state.retryAt ? `预计 ${new Date(state.retryAt).toLocaleString()} 自动重试，` : "";

    if (state.state === "not_configured" && !data.settings.modelId) {
      banner.dataset.tone = "warn";
      title.textContent = "注意：尚未设置压缩模型";
      statusText.textContent = "将保留完整的活跃上下文记录，暂不自动压缩。";
      modelLink.hidden = true;
      settingsBtn.hidden = false;
      settingsBtn.textContent = "设置压缩模型";
      settingsBtn.className = "setup-primary";
      return;
    }

    if (state.state === "not_configured") {
      banner.dataset.tone = "warn";
      title.textContent = "注意：模型服务连接未就绪";
      statusText.textContent = `压缩暂缓执行，将使用完整的活跃上下文记录（已指定模型：${data.settings.modelId}）`;
      modelLink.hidden = false;
      modelLink.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "压缩设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    if (state.state === "auth_failed" || state.state === "config_error" || state.state === "recovery_paused") {
      banner.dataset.tone = "error";
      title.textContent =
        state.state === "auth_failed"
          ? "压缩服务已中断：模型鉴权失败"
          : state.state === "config_error"
            ? "压缩服务已中断：压缩模型配置有误"
            : "压缩服务已暂停自动恢复";
      statusText.textContent = "当前继续使用完整的活跃上下文记录，请检查配置或手动恢复";
      modelLink.hidden = state.state === "recovery_paused";
      modelLink.className = "setup-secondary";
      resumeBtn.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "压缩设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    if (state.state !== "ready") {
      banner.dataset.tone = "warn";
      title.textContent =
        state.state === "rate_limited"
          ? "压缩服务限流等待中"
          : state.state === "waiting_recovery"
            ? "压缩服务等待恢复"
            : "压缩服务暂不可用";
      statusText.textContent = `${retryNote}期间继续使用完整的活跃上下文记录`;
      modelLink.hidden = true;
      resumeBtn.className = "setup-primary";
      settingsBtn.hidden = false;
      settingsBtn.textContent = "压缩设置";
      settingsBtn.className = "setup-secondary";
      return;
    }

    banner.dataset.tone = "error";
    title.textContent = `存在 ${blockedRecords} 条阻塞记录`;
    statusText.textContent = "原文已保留，请在下方压缩任务中查看原因";
    modelLink.hidden = true;
    settingsBtn.hidden = true;
  }

  function renderOverview(): void {
    if (!data) return;
    const overview = el("global-overview");
    if (!overview) return;
    overview.replaceChildren();

    const shortTotal = data.channels.reduce((n, c) => n + c.count, 0);
    const archivedTotal = data.channels.reduce((n, c) => n + c.archived, 0);
    const capacityTotal = data.channels.reduce((n, c) => n + c.capacity, 0);
    const excessTotal = data.channels.reduce((n, c) => n + c.excess, 0);
    const blockedTotal = data.channels.reduce((n, c) => n + c.blocked, 0);
    const activeBlocks = data.blocks.filter((b) => b.active && b.valid);
    const activeBlockBytes = activeBlocks.reduce((sum, b) => sum + new TextEncoder().encode(b.content).length, 0);
    const runningJobs = data.jobs.filter((j) => j.status === "pending" || j.status === "processing").length;
    const failedJobs = data.jobs.filter(
      (j) => j.status === "failed" && (j.resolution === null || j.resolution === "blocked" || j.resolution === "permanent"),
    ).length;

    const shortParts: string[] = [];
    if (data.channels.length) shortParts.push(`${data.channels.length} 个渠道 · ${data.partitions.length} 个会话`);
    else shortParts.push("暂无活跃会话");
    if (archivedTotal) shortParts.push(`无损归档 ${archivedTotal} 条`);
    if (blockedTotal) shortParts.push(`阻塞 ${blockedTotal} 条`);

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
        alert: blockedTotal > 0,
      },
      {
        label: "渠道标称容量",
        value: capacityTotal.toLocaleString(),
        note: capParts.join(" · "),
      },
      {
        label: "长期压缩块",
        value: activeBlocks.length.toLocaleString(),
        note: activeBlocks.length ? `共 ${bytes(activeBlockBytes)}` : "暂无活跃压缩块",
      },
      {
        label: "当前压缩任务",
        value: (runningJobs + failedJobs).toLocaleString(),
        note: jobParts.join(" · "),
        alert: failedJobs > 0,
      },
    ];

    for (const m of metrics) {
      const item = node("div", "", `context-metric${m.alert ? " is-alert" : ""}`);
      item.append(node("span", m.label, "context-metric-label"), node("strong", m.value), node("small", m.note));
      overview.append(item);
    }
  }

  function createChannelCard(channelId: string): HTMLElement {
    const section = node("article", "", "context-channel");
    section.dataset.channel = channelId;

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
    heading.append(node("h3", channelName(channelId)), node("span", "", "context-channel-state"));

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
    list.dataset.channel = channelId;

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
    for (const child of Array.from(target.children)) {
      if (child instanceof HTMLElement && child.classList.contains("context-channel") && child.dataset.channel) {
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
      const members = data.partitions.filter((p) => p.channelId === channel.channelId);
      const section = existing.get(channel.channelId) ?? createChannelCard(channel.channelId);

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

      const excess = Math.max(0, channel.count - channel.capacity);
      const fillState =
        channel.count === 0
          ? "empty"
          : excess > 0
            ? "over"
            : channel.count >= channel.capacity
              ? "full"
              : "normal";
      hero.dataset.fillState = fillState;
      hero.setAttribute(
        "aria-label",
        `${channelName(channel.channelId)} 活跃记录 ${channel.count} 条，标称容量 ${channel.capacity} 条`,
      );

      const max = Math.max(channel.count, channel.capacity, 1);
      const fillPct = channel.count > 0 ? (Math.min(channel.count, channel.capacity) / max) * 100 : 0;
      const nominalPct = excess > 0 ? (channel.capacity / max) * 100 : 100;
      const overflowPct = excess > 0 ? (excess / max) * 100 : 0;

      fillEl.style.width = `${fillPct}%`;
      overflowEl.style.left = `${nominalPct}%`;
      overflowEl.style.width = `${overflowPct}%`;
      boundaryEl.style.left = `${nominalPct}%`;

      headingTitle.textContent = channelName(channel.channelId);
      stateEl.textContent = channel.reason ? reasons[channel.reason] ?? channel.reason : "运行正常";
      stateEl.className = channel.blocked
        ? "context-channel-state is-error"
        : channel.reason
          ? "context-channel-state is-warn"
          : "context-channel-state";

      currentEl.textContent = channel.count.toLocaleString();
      maxEl.textContent = channel.capacity.toLocaleString();

      const activeNotes: string[] = [];
      if (channel.compressing) activeNotes.push(`压缩中 ${channel.compressing} 条`);
      if (channel.queued) activeNotes.push(`排队 ${channel.queued} 条`);
      if (channel.buffered) activeNotes.push(`缓冲 ${channel.buffered} 条`);
      if (channel.blocked) activeNotes.push(`阻塞 ${channel.blocked} 条`);
      if (channel.archived) activeNotes.push(`无损归档 ${channel.archived} 条`);
      if (activeNotes.length) {
        notesEl.hidden = false;
        notesEl.textContent = activeNotes.join(" · ");
        notesEl.className = channel.blocked ? "context-channel-notes is-error" : "context-channel-notes";
      } else {
        notesEl.hidden = true;
        notesEl.textContent = "";
        notesEl.className = "context-channel-notes";
      }

      const prevScrollTop = list.scrollTop;
      list.replaceChildren();
      if (!members.length) {
        list.append(node("p", "暂无会话", "context-session-empty"));
      }
      for (const p of members) {
        const row = node("button", "", "context-session");
        row.type = "button";
        const nameWrap = node("span", "", "context-session-name");
        const primaryTitle = p.title || kind(p);
        nameWrap.append(node("strong", primaryTitle));

        const subParts: string[] = [];
        if (p.channelId !== "web" && p.title && p.title !== kind(p)) subParts.push(kind(p));
        if (p.archived) subParts.push(`无损归档 ${p.archived} 条`);
        if (subParts.length) nameWrap.append(node("small", subParts.join(" · ")));

        const right = node("span", "", "context-session-meta");
        if (p.status !== "active") {
          const stateCls = p.status === "failed" ? "context-session-state is-error" : "context-session-state is-active";
          right.append(node("span", labels[p.status] ?? p.status, stateCls));
        }
        right.append(node("span", `${p.count} 条`, "context-session-count"));

        row.append(nameWrap, right);
        row.addEventListener("click", () => {
          const channelPrefix = `${channelName(p.channelId)} / `;
          const title = p.title?.startsWith(channelPrefix) ? p.title.slice(channelPrefix.length) : p.title;
          showDetail(title || kind(p), [node("p", "正在读取活跃记录…", "context-note")]);
          const generation = detailGeneration;
          void request<Overview>(`/api/v1/context?conversation=${encodeURIComponent(p.id)}`)
            .then((result) => showSessionRecords(p, result.records, generation))
            .catch(() => {
              if (detail?.open && detailContent && generation === detailGeneration) {
                detailContent.replaceChildren(node("p", "无法读取会话上下文。", "context-error"));
              }
            });
        });
        list.append(row);
      }

      if (target.children[i] !== section) {
        target.insertBefore(section, target.children[i] ?? null);
      }
      list.scrollTop = prevScrollTop;
    }
  }

  function renderLevels(): void {
    if (!data) return;
    const target = el("global-entries");
    if (!target) return;
    const focused = document.activeElement;
    const focusedLevel = focused instanceof HTMLButtonElement && target.contains(focused) ? focused.dataset.level : undefined;
    target.replaceChildren();
    const configuredLevels = Array.from({ length: data.settings.maxLevel }, (_, index) => index + 1);
    const levels = [...new Set([...configuredLevels, ...data.blocks.map((block) => block.level)])].sort((a, b) => a - b);
    const maxDepth = levels.at(-1) ?? data.settings.maxLevel;
    const encoder = new TextEncoder();

    for (const l of levels) {
      const allBlocks = data.blocks.filter((b) => b.level === l);
      const active = allBlocks.filter((b) => b.active && b.valid);
      const retiredCount = allBlocks.length - active.length;
      const size = active.reduce((sum, b) => sum + encoder.encode(b.content).length, 0);
      const convCount = new Set(active.map((b) => b.conversationId)).size;
      const stageJobs = data.jobs.filter((j) => j.level === l - 1 && isActivePipelineJob(j));
      const failedJobs = stageJobs.filter((j) => j.status === "failed").length;
      const runningJobs = stageJobs.length - failedJobs;

      const item = node("button", "", "context-level");
      item.type = "button";
      item.dataset.level = String(l);
      item.setAttribute("aria-haspopup", "dialog");

      const top = node("span", "", "context-level-top");
      top.append(
        levelSymbol(l, maxDepth),
        node("span", `L${l}`, "context-level-label"),
        node("span", `${active.length.toLocaleString()} 块`, "context-level-count"),
      );
      const stats = node("span", "", "context-level-stats");
      if (active.length) stats.append(node("span", bytes(size), "context-level-volume"));
      item.append(top);

      const metadata = [];
      if (convCount) metadata.push(`${convCount} 个会话`);
      if (retiredCount) metadata.push(`历史 ${retiredCount.toLocaleString()} 块`);
      if (metadata.length) stats.append(node("span", metadata.join(" · "), "context-level-meta"));

      const taskNotes = [];
      if (runningJobs) taskNotes.push("排队或执行中");
      if (failedJobs) taskNotes.push("有异常");
      if (taskNotes.length) stats.append(node("span", taskNotes.join(" · "), failedJobs ? "context-level-work is-error" : "context-level-work"));
      if (stats.childNodes.length) item.append(stats);
      item.append(node("span", "查看压缩块 →", "context-level-action"));

      item.addEventListener("click", () => {
        const blocks = data!.blocks.filter((b) => b.level === l);
        const rows: HTMLElement[] = [];
        if (!blocks.length) {
          rows.push(node("p", `L${l} 当前暂无压缩块。`, "context-note"));
        }
        for (const block of blocks) {
          const row = node("article", "", "context-detail-item");
          const blockStateText = !block.valid
            ? "来源失效"
            : block.active
              ? "活跃"
              : block.replacement?.status === "omitted"
                ? "合并时已省略"
                : "已归并至高层";
          const head = node("div", "", "context-detail-item-head");
          head.append(node("strong", displayName(block.conversationId)), node("span", blockStateText, "context-note"));
          const actions = node("div", "", "context-detail-actions");
          actions.append(clearContextButton(block.conversationId, actions));
          row.append(
            head,
            node("p", `${time(block.firstAt)} – ${time(block.lastAt)} · 模型 ${block.modelId}`, "context-note"),
            node("p", block.content, "global-context-text"),
            sourceButton(block.id),
            actions,
          );
          const personRefs = Object.entries(block.persons ?? {});
          if (personRefs.length) {
            const references = node("details", "", "context-source");
            references.append(node("summary", "人物引用"));
            for (const [ref, name] of personRefs) references.append(node("p", `${name} · ${ref}`, "context-note"));
            row.append(references);
          }
          rows.push(row);
        }
        showDetail(`L${l} 长期压缩块`, rows);
      });
      target.append(item);
      if (item.dataset.level === focusedLevel) item.focus({ preventScroll: true });
    }

    const topNote = el("context-top-note");
    if (topNote) {
      const { level, overThresholdPartitions } = data.topLevel;
      topNote.hidden = overThresholdPartitions === 0;
      topNote.textContent = overThresholdPartitions
        ? `L${level} 及以上有 ${overThresholdPartitions} 个会话达到 ${data.settings.threshold} 块，摘要会继续保留。`
        : "";
    }
  }

  function renderJobs(): void {
    if (!data) return;
    const bar = el("context-jobs-bar");
    const summary = el("context-jobs-summary");
    const jobs = el("global-jobs");
    const toggleBtn = el<HTMLButtonElement>("context-show-completed");
    if (!bar || !summary || !jobs || !toggleBtn) return;

    const completedList = data.jobs.filter((j) => isCompletedJob(j));
    const activeList = data.jobs.filter((j) => !isCompletedJob(j));
    const failedCount = activeList.filter((j) => j.status === "failed").length;

    if (!activeList.length && !completedList.length) {
      completed = false;
      toggleBtn.hidden = true;
      bar.dataset.state = "idle";
      summary.textContent = "当前没有进行中或异常的任务";
      jobs.hidden = true;
      jobs.replaceChildren();
      return;
    }

    toggleBtn.hidden = !completed && completedList.length === 0;
    toggleBtn.textContent = completed
      ? activeList.length
        ? `返回当前任务 (${activeList.length})`
        : "收起已完成任务"
      : `查看已完成任务 (${completedList.length})`;

    if (completed) {
      bar.dataset.state = "history";
      summary.textContent = completedList.length
        ? `已完成压缩任务 · 共 ${completedList.length} 项`
        : "最近 200 条记录中暂无已完成任务";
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

    const list = completed ? completedList : activeList;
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
        node("span", `L${job.level} → L${job.level + 1}`, "context-job-stage"),
        node("strong", displayName(job.conversationId)),
      );
      const jobMeta = [`${job.refs.length} 项来源`];
      if (job.inputBytes !== null) jobMeta.push(`输入 ${bytes(job.inputBytes)}`);
      if (job.outputBytes !== null) jobMeta.push(`输出 ${bytes(job.outputBytes)}`);
      if (job.attempts) jobMeta.push(`尝试 ${job.attempts} 次`);
      main.append(
        top,
        node(
          "span",
          jobMeta.join(" · "),
          "context-job-meta",
        ),
      );
      if (showFailure(job)) {
        main.append(node("span", failureSummary(job), "context-error"));
      }
      const statusCls = job.status === "failed" ? "context-job-state is-error" : "context-job-state";
      row.append(main, node("span", jobStatus(job), statusCls));
      row.addEventListener("click", () => jobDetails(job));
      jobs.append(row);
    }
  }

  function render(): void {
    if (!data) return;

    renderServiceBanner();
    renderOverview();

    const configuredNote = el("context-configured");
    if (configuredNote) {
      configuredNote.textContent = data.configured
        ? `当前正常使用 ${data.settings.modelId} 执行后台压缩。`
        : data.settings.modelId
          ? "主模型服务尚未就绪，压缩暂缓执行；原始记录正常保留。"
          : "尚未设置压缩模型，自动压缩已暂停；原始记录正常保留。";
    }

    if (!dirty && model && stream && prompt && threshold && level && minRecords && minBytes && maxWait && maxRecords && maxInput && maxGap) {
      model.value = data.settings.modelId;
      stream.checked = data.settings.stream;
      prompt.value = data.settings.prompt;
      threshold.value = String(data.settings.threshold);
      level.value = String(data.settings.maxLevel);
      const p = data.settings.planning;
      minRecords.value = String(p.minRecords);
      minBytes.value = String(p.minBytes);
      maxWait.value = String(p.maxWaitMs / 1000);
      maxRecords.value = String(p.maxRecords);
      maxInput.value = String(p.maxInputBytes);
      maxGap.value = String(p.maxGapMs / 1000);
    }

    renderChannels();
    renderLevels();
    renderJobs();
  }

  async function refresh(): Promise<void> {
    if (loading) return;
    loading = true;
    const refreshBtn = el<HTMLButtonElement>("global-refresh");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      data = await request<Overview>("/api/v1/context");
      render();
      if (feedback?.dataset.tone !== "ok") tell("");
    } catch {
      tell(
        data ? "无法刷新最新状态，当前展示上次读取的内容。" : "无法读取全局上下文，请检查连接后重试。",
        "error",
      );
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
    if (!model || !stream || !prompt || !threshold || !level || !minRecords || !minBytes || !maxWait || !maxRecords || !maxInput || !maxGap) return;
    void request("/api/v1/context/settings", "PUT", {
      modelId: model.value,
      stream: stream.checked,
      prompt: prompt.value,
      threshold: threshold.valueAsNumber,
      maxLevel: level.valueAsNumber,
      planning: {
        minRecords: minRecords.valueAsNumber,
        minBytes: minBytes.valueAsNumber,
        maxWaitMs: Math.round(maxWait.valueAsNumber * 1000),
        maxRecords: maxRecords.valueAsNumber,
        maxInputBytes: maxInput.valueAsNumber,
        maxGapMs: Math.round(maxGap.valueAsNumber * 1000),
      },
    })
      .then(() => {
        dirty = false;
        return refresh();
      })
      .then(() => tell("设置已保存。", "ok"))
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

  document.querySelectorAll<HTMLButtonElement>("[data-context-open]").forEach((control) =>
    control.addEventListener("click", () => {
      const targetId = control.dataset.contextOpen;
      if (!targetId) return;
      const dialog = el<HTMLDialogElement>(targetId);
      if (!dialog) return;
      for (const msg of Array.from(dialog.querySelectorAll<HTMLElement>(".context-dialog-feedback"))) {
        msg.textContent = "";
      }
      dialog.showModal();
    }),
  );

  root.querySelectorAll<HTMLButtonElement>("[data-context-close]").forEach((control) =>
    control.addEventListener("click", () => control.closest("dialog")?.close()),
  );

  el("global-refresh")?.addEventListener("click", () => {
    if (feedback) feedback.dataset.tone = "info";
    void refresh();
  });
  el("context-show-completed")?.addEventListener("click", () => {
    completed = !completed;
    renderJobs();
  });
  el("context-service-resume")?.addEventListener("click", () => {
    void request("/api/v1/context/service/resume", "POST")
      .then(() => refresh())
      .then(() => tell("已恢复压缩服务。", "ok"))
      .catch(() => tell("无法恢复压缩服务。", "error"));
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
