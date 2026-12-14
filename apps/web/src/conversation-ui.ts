import { initializeApprovals } from "./approval-ui.js";
type Conversation = { id: string; title: string };
type Message = { id: string; requestId: string; sequence: number; role: "user" | "assistant"; content: string; status: "pending" | "complete" | "failed" | "unknown" };
type ModelActivity = { requestId: string; kind: "tool_call" | "thinking" | "generating"; displayText?: string; state: "started" | "completed" | "failed" };
export type ConversationToolCallView = {
  id: string;
  name: string;
  status: string;
  stage?: string;
  approvalPolicy?: "required" | "automatic";
  operation?: string;
  targetDescription?: string;
  summary?: string;
  code?: string;
  result?: {
    status?: string;
    code?: string;
    message?: string;
    data?: Record<string, unknown>;
  };
};
type ConversationToolRunView = {
  id: string;
  status: string;
  calls: ConversationToolCallView[];
  error?: string;
};

export function activityDisplayText(activity: ModelActivity): string {
  const text = activity.displayText;
  // Only accept short, plain server-provided activity labels; never render payloads or markup.
  if (typeof text === "string" && text.length <= 60 && /^[\p{L}\s…。！？，、·]+$/u.test(text) && !/(密码|口令|密钥|令牌|推理过程|关键词|参数|数据库|token|secret|password|sql)/i.test(text) && text.trim()) return text;
  return activity.kind === "tool_call" && activity.state === "started" ? "正在调用 Tool" : "正在生成回复…";
}

export function formatToolCallStageLabel(call: Pick<ConversationToolCallView, "status" | "stage">): {
  label: string;
  tone: "info" | "ok" | "warn" | "err";
} {
  const stage = call.stage ?? call.status;
  if (stage === "queued" || call.status === "queued") return { label: "等待调度", tone: "info" };
  if (stage === "preparing" || call.status === "preparing") return { label: "准备沙盒", tone: "info" };
  if (stage === "executing" || call.status === "executing" || call.status === "validating") {
    return { label: "执行中", tone: "info" };
  }
  if (call.status === "waiting") return { label: "等待审批", tone: "warn" };
  if (call.status === "completed" || call.status === "sent" || call.status === "done") {
    return { label: "已完成", tone: "ok" };
  }
  if (call.status === "cancelled") return { label: "已取消", tone: "warn" };
  if (call.status === "unknown_outcome") return { label: "结果未知", tone: "warn" };
  return { label: "失败", tone: "err" };
}

function summarizeToolCallDetail(call: ConversationToolCallView): string {
  const res = call.result;
  const code = call.code ?? (typeof res?.code === "string" ? res.code : "");
  const msg = call.summary ?? (typeof res?.message === "string" ? res.message : "");
  const data = res?.data && typeof res.data === "object" ? res.data : undefined;
  const parts: string[] = [];
  if (typeof call.targetDescription === "string" && call.targetDescription.trim()) {
    parts.push(call.targetDescription.trim());
  } else if (typeof data?.sandboxId === "string") {
    parts.push(data.sandboxId);
  }
  if (typeof data?.exitCode === "number") {
    parts.push(`exit=${data.exitCode}`);
  }
  if (typeof data?.durationMs === "number") {
    parts.push(`${data.durationMs}ms`);
  }
  if (msg.trim()) {
    parts.push(msg.trim().slice(0, 140));
  } else if (code) {
    parts.push(code);
  } else if (call.operation) {
    parts.push(call.operation);
  }
  return parts.join(" · ");
}

function renderToolCallsBlock(calls: readonly ConversationToolCallView[]): HTMLElement | null {
  if (!calls.length) return null;
  const block = document.createElement("div");
  block.className = "conversation-tool-calls";
  block.setAttribute("aria-label", "Tool 调用进度与结果");
  for (const call of calls) {
    const row = document.createElement("div");
    row.className = "conversation-tool-call-row";
    const stageSpec = formatToolCallStageLabel(call);
    row.dataset.tone = stageSpec.tone;
    row.dataset.stage = call.stage ?? call.status;

    const head = document.createElement("div");
    head.className = "conversation-tool-call-head";
    const nameEl = document.createElement("span");
    nameEl.className = "conversation-tool-call-name";
    nameEl.textContent = call.name;
    const policyEl = document.createElement("span");
    policyEl.className = "conversation-tool-call-policy";
    policyEl.textContent = call.approvalPolicy === "automatic" ? "自动执行" : "人工审批";
    const badgeEl = document.createElement("span");
    badgeEl.className = "conversation-tool-call-stage";
    badgeEl.dataset.tone = stageSpec.tone;
    badgeEl.textContent = stageSpec.label;
    head.append(nameEl, policyEl, badgeEl);
    row.append(head);

    const detailText = summarizeToolCallDetail(call);
    if (detailText) {
      const detail = document.createElement("div");
      detail.className = "conversation-tool-call-detail";
      detail.textContent = detailText;
      row.append(detail);
    }
    block.append(row);
  }
  return block;
}

export function initializeConversationUI(): void {
  const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const list = element<HTMLElement>("conversation-list");
  const listStatus = element<HTMLElement>("conversation-list-status");
  const title = element<HTMLElement>("conversation-title");
  const messages = element<HTMLElement>("conversation-messages");
  const form = element<HTMLFormElement>("conversation-form");
  const input = element<HTMLTextAreaElement>("conversation-input");
  const send = element<HTMLButtonElement>("conversation-send");
  const status = element<HTMLElement>("conversation-status");
  const create = element<HTMLButtonElement>("conversation-new");
  const rename = element<HTMLButtonElement>("conversation-rename");
  const remove = element<HTMLButtonElement>("conversation-delete");
  const storageKey = "stardust.conversation.selected";
  let selected = "";
  let generation = 0;
  let available = false;
  let entries: Conversation[] = [];
  const sending = new Set<string>();
  const pending = new Map<string, { requestId: string; content: string; uncertain: boolean }>();
  const recordedToolCalls = new Map<string, ConversationToolCallView[]>();
  let renderRevision = 0;
  const activityPolls = new Set<string>();

  const approvals = initializeApprovals(() => selected);

  async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(url, { method, cache: "no-store", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const data = await response.json() as T & { error?: string; reason?: string; message?: string };
    if (!response.ok) {
      const code = data.reason === "CONTEXT_TOO_LARGE" ? data.reason : data.error ?? "REQUEST_FAILED";
      const err = new Error(code) as Error & { userMessage?: string };
      if (typeof data.message === "string" && data.message.trim()) err.userMessage = data.message.trim();
      throw err;
    }
    return data;
  }
  const base = (id: string) => `/api/v1/conversations/${encodeURIComponent(id)}`;
  function updateControls(): void {
    const canUseConversation = available && Boolean(selected);
    input.disabled = !canUseConversation || sending.has(selected);
    send.disabled = input.disabled;
    rename.disabled = !canUseConversation;
    remove.disabled = !canUseConversation || sending.has(selected);
    create.disabled = !available;
  }
  function renderList(): void {
    list.replaceChildren();
    for (const entry of entries) {
      const button = document.createElement("button");
      button.type = "button"; button.textContent = entry.title; button.title = entry.title;
      if (entry.id === selected) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => { void select(entry.id); });
      list.append(button);
    }
  }
  async function refreshList(): Promise<void> {
    const data = await request<{ conversations: Conversation[] }>("/api/v1/conversations");
    entries = data.conversations;
    renderList();
    listStatus.textContent = entries.length ? "" : "还没有会话，请新建会话。";
  }
  async function readMessages(id: string): Promise<Message[]> {
    const result: Message[] = [];
    let after = 0;
    for (;;) {
      const page = await request<{ messages: Message[] }>(`${base(id)}/messages?after=${after}&limit=200`);
      result.push(...page.messages);
      if (page.messages.length < 200) return result;
      after = page.messages[page.messages.length - 1]!.sequence;
    }
  }
  function appendMessage(role: "user" | "assistant", content: string, requestId: string): HTMLElement {
    const row = document.createElement("div"); row.className = "chat-message"; row.dataset.role = role; row.dataset.requestId = requestId;
    const label = document.createElement("strong"); label.textContent = role === "user" ? "你" : "模型";
    const body = document.createElement("p"); body.textContent = content; row.append(label, body);
    messages.append(row);
    return row;
  }
  function appendPendingReply(requestId: string, uncertain = false): void {
    const row = appendMessage("assistant", uncertain ? "无法确认回复状态，请稍后重新选择会话查看。" : "正在生成回复…", requestId);
    row.classList.add("conversation-reply-placeholder");
    row.setAttribute("role", "status");
  }
  function syncPlaceholderToolCalls(placeholder: HTMLElement, requestId: string): void {
    const existing = placeholder.querySelector<HTMLElement>(".conversation-tool-calls");
    const calls = recordedToolCalls.get(requestId);
    const rendered = calls ? renderToolCallsBlock(calls) : null;
    if (existing && rendered) existing.replaceWith(rendered);
    else if (existing && !rendered) existing.remove();
    else if (!existing && rendered) placeholder.append(rendered);
  }
  async function fetchAndCacheToolCalls(id: string, requestId: string): Promise<void> {
    try {
      const toolData = await request<{ run: ConversationToolRunView | null }>(`${base(id)}/messages/${encodeURIComponent(requestId)}/tool`);
      if (toolData.run?.calls?.length) {
        recordedToolCalls.set(requestId, toolData.run.calls);
        while (recordedToolCalls.size > 128) {
          const first = recordedToolCalls.keys().next().value;
          if (!first) break;
          recordedToolCalls.delete(first);
        }
      }
    } catch { /* Tool run trace is supplementary to authoritative message state. */ }
  }
  function watchActivity(id: string, requestId: string, token: number): void {
    const key = `${id}/${requestId}/${token}`;
    if (activityPolls.has(key)) return;
    activityPolls.add(key);
    const poll = async (): Promise<void> => {
      const placeholder = selected === id && generation === token ? Array.from(messages.querySelectorAll<HTMLElement>(".conversation-reply-placeholder")).find((row) => row.dataset.requestId === requestId) : undefined;
      if (!placeholder) { activityPolls.delete(key); return; }
      try {
        const [data] = await Promise.all([
          request<{ activity: ModelActivity | null }>(`${base(id)}/messages/${encodeURIComponent(requestId)}/activity`),
          fetchAndCacheToolCalls(id, requestId),
        ]);
        if (selected === id && generation === token && placeholder.isConnected) {
          if (data.activity?.requestId === requestId) {
            placeholder.querySelector("p")!.textContent = activityDisplayText(data.activity);
          }
          syncPlaceholderToolCalls(placeholder, requestId);
        }
      } catch { /* Status is optional; the actual request remains authoritative. */ }
      window.setTimeout(() => { void poll(); }, 100);
    };
    void poll();
  }
  async function refreshMessages(id: string, token: number): Promise<void> {
    const revision = ++renderRevision;
    const history = await readMessages(id);
    if (selected !== id || token !== generation || revision !== renderRevision) return;
    const local = pending.get(id);
    messages.replaceChildren();
    for (const message of history) {
      const row = appendMessage(message.role, message.content, message.requestId);
      if (message.role === "assistant") {
        const callsBlock = renderToolCallsBlock(recordedToolCalls.get(message.requestId) ?? []);
        if (callsBlock) row.insertBefore(callsBlock, row.querySelector("p"));
      }
      if (message.role === "user" && message.status !== "complete" && message.status !== "pending" && !(local?.requestId === message.requestId && !local.uncertain)) {
        const failedCalls = renderToolCallsBlock(recordedToolCalls.get(message.requestId) ?? []);
        if (failedCalls) row.append(failedCalls);
        const state = document.createElement("div"); state.className = "conversation-message-state";
        const description = document.createElement("span");
        description.textContent = message.status === "unknown" ? "上次请求结果未知。" : "回复失败。";
        state.append(description);
        if (history.at(-1)?.id === message.id) {
          const retry = document.createElement("button"); retry.type = "button"; retry.className = "setup-secondary"; retry.textContent = "重试";
          retry.addEventListener("click", () => {
            if (message.status === "unknown" && !window.confirm("上次请求可能已到达模型。重试会再次调用模型，是否继续？")) return;
            void submit(id, message.content, message.requestId, true);
          });
          state.append(retry);
        }
        row.append(state);
      }
      if (message.role === "user" && (message.status === "pending" || (local?.requestId === message.requestId && !local.uncertain)) && !history.some((entry) => entry.role === "assistant" && entry.requestId === message.requestId)) {
        appendPendingReply(message.requestId);
        const placeholder = Array.from(messages.querySelectorAll<HTMLElement>(".conversation-reply-placeholder")).find((r) => r.dataset.requestId === message.requestId);
        if (placeholder) syncPlaceholderToolCalls(placeholder, message.requestId);
      }
    }
    if (local && !history.some((message) => message.requestId === local.requestId)) {
      appendMessage("user", local.content, local.requestId);
      appendPendingReply(local.requestId, local.uncertain);
    }
    messages.scrollTop = messages.scrollHeight;
    for (const message of history) {
      if (message.role === "user" && message.status === "pending") {
        watchActivity(id, message.requestId, token);
      }
    }
    if (history.some((message) => message.status === "pending") || (local && !local.uncertain)) {
      window.setTimeout(() => {
        if (selected === id && token === generation) void refreshMessages(id, token).catch(() => { status.textContent = "无法刷新消息状态。"; });
      }, 2000);
    }
  }
  async function select(id: string): Promise<void> {
    selected = id; const token = ++generation;
    approvals.refresh();
    try { localStorage.setItem(storageKey, id); } catch { /* Storage can be disabled. */ }
    title.textContent = entries.find((entry) => entry.id === id)?.title ?? "会话";
    messages.replaceChildren(); status.textContent = "正在读取会话…"; renderList(); updateControls();
    try { await refreshMessages(id, token); if (selected === id && token === generation) status.textContent = ""; }
    catch { if (selected === id && token === generation) status.textContent = "无法读取会话，请重新选择。"; }
  }
  async function load(): Promise<void> {
    try {
      await refreshList();
      available = true;
      let remembered = ""; try { remembered = localStorage.getItem(storageKey) ?? ""; } catch { /* Optional preference. */ }
      const next = entries.find((entry) => entry.id === selected || entry.id === remembered) ?? entries[0];
      if (next) await select(next.id); else { selected = ""; messages.replaceChildren(); title.textContent = "选择或新建会话"; updateControls(); }
    } catch { available = false; listStatus.textContent = "无法读取会话，请检查服务连接。"; updateControls(); }
  }
  async function submit(id: string, content: string, requestId: string, retry = false): Promise<void> {
    if (sending.has(id)) return;
    sending.add(id);
    pending.set(id, { requestId, content, uncertain: false });
    updateControls();
    if (selected === id) {
      ++renderRevision;
      status.textContent = "";
      if (retry) {
        const existing = Array.from(messages.querySelectorAll<HTMLElement>('.chat-message[data-role="user"]')).find((row) => row.dataset.requestId === requestId);
        existing?.querySelector(".conversation-message-state")?.remove();
      } else appendMessage("user", content, requestId);
      appendPendingReply(requestId);
      watchActivity(id, requestId, generation);
      messages.scrollTop = messages.scrollHeight;
    }
    let failed = false, capacityExceeded = false, capacityMessage = "";
    try {
      const submitted = request(`${base(id)}/messages`, "POST", { content, requestId, ...(retry ? { retry: true } : {}) });
      if (selected === id) void refreshMessages(id, generation).catch(() => {});
      await submitted;
    }
    catch (error) {
      failed = true;
      capacityExceeded = error instanceof Error && error.message === "CONTEXT_TOO_LARGE";
      if (capacityExceeded && typeof (error as { userMessage?: unknown }).userMessage === "string") {
        capacityMessage = (error as { userMessage: string }).userMessage;
      }
    }
    finally {
      await fetchAndCacheToolCalls(id, requestId);
      sending.delete(id); updateControls();
      if (selected === id) {
        try {
          const history = await readMessages(id);
          if (selected !== id) return;
          pending.delete(id);
          const token = generation;
          await refreshMessages(id, token);
          if (selected !== id || token !== generation) return;
          status.textContent = capacityExceeded
            ? (capacityMessage || "全局有效上下文超出主 Agent 组装安全预算。请调整上下文域容量或提高主 Agent 组装安全预算。")
            : failed
              ? "请求未完成，请查看消息状态。"
              : "";
          if (failed && !retry && !history.some((message) => message.requestId === requestId) && selected === id && !input.value) input.value = content;
        } catch {
          const local = pending.get(id);
          if (local?.requestId === requestId) local.uncertain = true;
          const placeholder = selected === id ? Array.from(messages.querySelectorAll<HTMLElement>(".conversation-reply-placeholder")).find((row) => row.dataset.requestId === requestId) : undefined;
          if (placeholder) placeholder.querySelector("p")!.textContent = "无法确认回复状态，请稍后重新选择会话查看。";
          if (selected === id) status.textContent = "无法读取消息状态，请重新选择会话。";
        }
      } else {
        if (failed) pending.get(id)!.uncertain = true;
        else pending.delete(id);
      }
      try { await refreshList(); } catch { /* Keep the current list if the server is unavailable. */ }
    }
  }
  create.addEventListener("click", () => { void (async () => { try { const data = await request<{ conversation: Conversation }>("/api/v1/conversations", "POST", {}); await refreshList(); await select(data.conversation.id); input.focus(); } catch { listStatus.textContent = "无法新建会话。"; } })(); });
  rename.addEventListener("click", () => { const id = selected; const value = window.prompt("会话标题", title.textContent ?? ""); if (value === null) return; void (async () => { try { await request(base(id), "PATCH", { title: value }); await refreshList(); if (selected === id) title.textContent = entries.find((entry) => entry.id === id)?.title ?? value; } catch { status.textContent = "重命名失败，请检查标题。"; } })(); });
  remove.addEventListener("click", () => { const id = selected; if (!window.confirm("删除该会话及其原始消息？已生成的全局上下文会保留，未完成的综合任务会取消。此操作无法撤销。")) return; void (async () => { try { await request(base(id), "DELETE"); if (selected === id) { selected = ""; ++generation; } await refreshList(); if (!selected) { if (entries[0]) await select(entries[0].id); else { messages.replaceChildren(); title.textContent = "选择或新建会话"; updateControls(); } } } catch { status.textContent = "删除失败。"; } })(); });
  input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing) { event.preventDefault(); if (!event.repeat && !send.disabled && input.value.trim()) form.requestSubmit(); } });
  form.addEventListener("submit", (event) => { event.preventDefault(); if (!selected || send.disabled || !input.value.trim()) return; const content = input.value; input.value = ""; void submit(selected, content, crypto.randomUUID()); });
  window.addEventListener("stardust-conversations-ready", () => { void load(); });
  updateControls(); void load();
}
