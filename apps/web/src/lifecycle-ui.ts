import { closeModal, inlineNotice, modalNotice, openModal } from "./modal-ui.js";
import {
  createAttemptExplorer,
  createAttrTag,
  createCollapsiblePayload,
  createInitialAttemptExplorerState,
  createKvGrid,
  createStatusTag,
  type AttemptExplorerError,
  type AttemptExplorerItem,
  type AttemptExplorerState,
  type KvItem,
  type StatusTagTone,
} from "./ui-primitives.js";

type LifecycleSchedule =
  | { type: "delay"; delayMs: number }
  | { type: "at"; executeAt: string }
  | { type: "interval"; intervalMs: number; startAt?: string };

type LifecycleTaskStatus =
  | "scheduled"
  | "paused"
  | "running"
  | "completed"
  | "cancelled"
  | "blocked"
  | "failed";

type LifecycleRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown_outcome"
  | "skipped";

type LifecycleResultStatus = "not_ready" | "pending" | "acknowledged" | "delivery_failed";

type LifecycleTaskView = {
  id: string;
  starcoreId: string;
  starcoreName: string;
  definitionId: string;
  definitionName: string;
  key: string;
  name: string;
  recurring: boolean;
  schedule: LifecycleSchedule;
  data: Record<string, unknown>;
  conversationId: string | null;
  personId: string | null;
  status: LifecycleTaskStatus;
  blockedReason: string | null;
  firstScheduledAt: string;
  currentScheduledAt: string | null;
  nextRunAt: string | null;
  lastRunId: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastRunStatus: LifecycleRunStatus | null;
  lastErrorCategory: string | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  retryAfter: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

type LifecycleRunView = {
  id: string;
  taskId: string;
  taskVersion: number;
  starcoreId: string;
  definitionId: string;
  key: string;
  trigger: "scheduled" | "manual" | "recovery";
  status: LifecycleRunStatus;
  scheduledAt: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  externalSideEffect: boolean;
  outputText: string | null;
  loadedSkills: string[];
  toolSummary: Array<{ callId: string; name: string; status: string; code?: string; durationMs?: number }>;
  errorCategory: string | null;
  errorMessage: string | null;
  resultStatus: LifecycleResultStatus;
  resultDeliveredAt: string | null;
  resultError: string | null;
  attemptCount: number;
  createdAt: string;
};

type LifecycleAttemptErrorDiagnostic = {
  source: "stardust" | "upstream";
  category: string;
  status: number | null;
  code: string | null;
  type: string | null;
  message: string | null;
  networkCategory: string | null;
  stream: boolean;
  durationMs: number;
  modelId: string | null;
};

type LifecycleAttemptView = {
  id: string;
  runId: string;
  taskId: string;
  attemptNumber: number;
  modelId: string | null;
  requestStream: boolean | null;
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  promptText: string | null;
  inputText: string | null;
  inputBytes: number | null;
  rawOutput: string | null;
  rawOutputClipped: boolean;
  outputBytes: number | null;
  finishReason: string | null;
  outputTruncated: boolean;
  errorCategory: string | null;
  errorDiagnostic: LifecycleAttemptErrorDiagnostic | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
};

type OverviewPayload = {
  metrics: {
    totalActive: number;
    scheduled: number;
    running: number;
    attention: number;
    paused: number;
    completed: number;
    cancelled: number;
  };
  tasks: LifecycleTaskView[];
};

type TaskDetailPayload = {
  task: LifecycleTaskView;
  definition: {
    id: string;
    qualifiedId: string;
    name: string;
    description: string;
    prompt: string | null;
    declared: boolean;
  };
  starcore: {
    id: string;
    name: string;
    installed: boolean;
    enabled: boolean;
    connected: boolean;
  };
  capabilities: {
    declaredSkills: Array<{ id: string; name: string; available: boolean; status: string }>;
    declaredTools: Array<{ name: string; description: string; available: boolean; status: string }>;
  };
  runs: LifecycleRunView[];
};

type RunDetailPayload = {
  run: LifecycleRunView;
  attempts: LifecycleAttemptView[];
};

type FilterMode = "all" | "once" | "recurring" | "paused" | "attention";

const fmtNum = (n: number) => n.toLocaleString("zh-CN");
const fmtBytes = (b: number) => `${fmtNum(b)} B`;

function fmtTime(value: string | null | undefined, fallback = "—"): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return fallback;
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function fmtShortClock(value: string | null | undefined): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "—";
  const d = new Date(value);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}:${ss}`;
}

function fmtShortPlanTime(value: string | null | undefined): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "无后续计划";
  const d = new Date(value);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `今天 ${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear()
    ? `${mo}/${da} ${hh}:${mm}`
    : `${d.getFullYear()}/${mo}/${da} ${hh}:${mm}`;
}

function fmtDurationSpan(ms: number): string {
  if (ms >= 86_400_000 && ms % 86_400_000 === 0) return `${ms / 86_400_000} 天`;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000} 秒`;
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)} 小时`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} 分钟`;
  return `${fmtNum(ms)} ms`;
}

function formatScheduleDescription(schedule: LifecycleSchedule): string {
  if (schedule.type === "delay") return `延迟 ${fmtDurationSpan(schedule.delayMs)}后单次执行`;
  if (schedule.type === "at") return `指定时间（${fmtTime(schedule.executeAt)}）`;
  return `每隔 ${fmtDurationSpan(schedule.intervalMs)}`;
}

function taskStatusMeta(status: LifecycleTaskStatus): { label: string; tone: StatusTagTone } {
  switch (status) {
    case "scheduled":
      return { label: "等待执行", tone: "active" };
    case "running":
      return { label: "执行中", tone: "active" };
    case "paused":
      return { label: "暂停", tone: "neutral" };
    case "completed":
      return { label: "已完成", tone: "ok" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
    case "blocked":
      return { label: "已阻塞", tone: "warn" };
    case "failed":
      return { label: "执行失败", tone: "err" };
  }
}

function runStatusMeta(status: LifecycleRunStatus): { label: string; tone: StatusTagTone } {
  switch (status) {
    case "queued":
      return { label: "排队中", tone: "neutral" };
    case "running":
      return { label: "执行中", tone: "active" };
    case "succeeded":
      return { label: "成功", tone: "ok" };
    case "failed":
      return { label: "失败", tone: "err" };
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
    case "interrupted":
      return { label: "已中断", tone: "warn" };
    case "unknown_outcome":
      return { label: "外部结果未知", tone: "warn" };
    case "skipped":
      return { label: "已跳过", tone: "neutral" };
  }
}

function attemptFilterStatus(status: LifecycleRunStatus | LifecycleAttemptView["status"]): string {
  if (status === "succeeded") return "done";
  if (status === "running" || status === "queued") return "processing";
  if (status === "cancelled" || status === "skipped") return "cancelled";
  return "failed";
}

function triggerLabel(trigger: string): string {
  if (trigger === "manual") return "手动立即执行";
  if (trigger === "recovery") return "恢复补执行";
  return "计划定时触发";
}

function blockedReasonLabel(reason: string | null): string {
  switch (reason) {
    case "STARCORE_DISABLED":
      return "所属星核已禁用（重新启用星核后自动检查并恢复调度）";
    case "STARCORE_UNINSTALLED":
      return "所属星核已卸载（保留任务与执行历史，不再自动触发）";
    case "STARCORE_DISCONNECTED":
      return "所属星核当前未连接（连接恢复后可继续调度）";
    case "DEFINITION_MISSING":
      return "当前星核版本未声明该生命周期定义（拒绝交由不兼容实例执行）";
    case "INSTANCE_MISMATCH":
      return "星核账号或实例归属已变更（防止旧任务跨账号误执行）";
    case "CONTRACT_INCOMPATIBLE":
      return "生命周期契约不兼容";
    default:
      return reason ?? "当前无法执行";
  }
}

function errorCategoryExplanation(category: string | null): string {
  if (!category) return "未知错误";
  switch (category) {
    case "NOT_CONFIGURED":
      return "模型调用失败 · 主模型服务未配置（NOT_CONFIGURED）";
    case "AUTH_FAILED":
      return "模型调用失败 · 服务商鉴权失败（AUTH_FAILED）";
    case "UPSTREAM_FORBIDDEN":
      return "权限不足 · 上游服务商拒绝访问（UPSTREAM_FORBIDDEN）";
    case "MODEL_NOT_FOUND":
      return "模型调用失败 · 指定主模型不存在或无权访问（MODEL_NOT_FOUND）";
    case "RATE_LIMITED":
      return "模型调用失败 · 触发速率或配额限制（RATE_LIMITED）";
    case "TIMEOUT":
      return "模型调用失败 · 请求超时（TIMEOUT）";
    case "UPSTREAM_ERROR":
    case "UPSTREAM_UNAVAILABLE":
    case "UPSTREAM_HTTP_ERROR":
    case "UPSTREAM_BAD_REQUEST":
    case "UPSTREAM_PAYLOAD_TOO_LARGE":
      return `模型调用失败 · 上游接口错误（${category}）`;
    case "NETWORK_ERROR":
    case "DNS_ERROR":
    case "TLS_ERROR":
    case "CONNECTION_REFUSED":
    case "CONNECTION_INTERRUPTED":
    case "CONNECTION_FAILED":
    case "STREAM_INCOMPLETE":
      return `模型调用失败 · 网络或流式传输中断（${category}）`;
    case "INVALID_RESPONSE":
      return "模型调用失败 · 上游返回非兼容协议响应（INVALID_RESPONSE）";
    case "STARCORE_UNAVAILABLE":
    case "STARCORE_DISABLED":
    case "STARCORE_UNINSTALLED":
    case "STARCORE_DISCONNECTED":
      return `星核不可用（${category}）`;
    case "SKILL_UNAVAILABLE":
      return "权限不足或资源离线 · 声明的 Skill 未授权或不可用（SKILL_UNAVAILABLE）";
    case "APPROVAL_REQUIRED_UNSUPPORTED":
      return "Tool 执行受阻 · 目标 Tool 需要人工审批，后台生命周期禁止绕过审批（APPROVAL_REQUIRED_UNSUPPORTED）";
    case "TOOL_CALL_LIMIT":
      return "Tool 执行失败 · 超出单次生命周期最大工具调用轮数（TOOL_CALL_LIMIT）";
    case "CONTEXT_TOO_LARGE":
      return "执行失败 · 认知与提示词总输入超出组装预算（CONTEXT_TOO_LARGE）";
    case "UNKNOWN_OUTCOME":
      return "外部操作结果未知 · 执行中断前已触发外部副作用，禁止自动重试（UNKNOWN_OUTCOME）";
    case "INTERRUPTED":
      return "执行中断 · 服务重启或关闭中断在途调用（INTERRUPTED）";
    case "REQUEST_CANCELLED":
      return "任务或执行已被取消（REQUEST_CANCELLED）";
    case "DELIVERY_FAILED":
      return "星核结果处理失败 · 结果已保留在待消费队列";
    default:
      return `执行失败（${category}）`;
  }
}

function resultConsumptionLabel(status: LifecycleResultStatus, err: string | null): string {
  switch (status) {
    case "acknowledged":
      return "所属星核已消费";
    case "pending":
      return "结果尚未消费（已持久化，等待所属星核拉取或连接后投递）";
    case "delivery_failed":
      return `结果处理失败（已保留待重试${err ? `：${err}` : ""}）`;
    default:
      return "无需投递（未生成最终结果）";
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function syncHeadBadge(badgeEl: HTMLElement | null, meta: { label: string; tone: StatusTagTone } | null): void {
  if (!badgeEl) return;
  if (!meta) {
    badgeEl.hidden = true;
    badgeEl.textContent = "";
    delete badgeEl.dataset.tone;
    return;
  }
  badgeEl.dataset.tone = meta.tone;
  badgeEl.textContent = meta.label;
  badgeEl.hidden = false;
}

function buildErrorBox(config: {
  headline: string;
  code?: string | null;
  message?: string | null;
  note?: string | null;
}): HTMLElement {
  const box = el("section", "", "sd-diag-error-box");
  box.setAttribute("aria-label", "异常详情");
  const head = el("div", "", "sd-diag-error-head");
  head.append(el("strong", config.headline));
  if (config.code) {
    head.append(el("code", config.code, "sd-diag-error-code"));
  }
  box.append(head);
  if (config.message) {
    box.append(el("pre", config.message, "sd-diag-error-message"));
  }
  if (config.note) {
    box.append(el("p", config.note, "sd-diag-error-note"));
  }
  return box;
}

async function api<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {}
  if (!response.ok) {
    const msg =
      typeof parsed?.message === "string" && parsed.message.trim()
        ? parsed.message
        : typeof parsed?.error === "string"
          ? parsed.error
          : `请求失败 (${response.status})`;
    throw new Error(msg);
  }
  return parsed as T;
}

export function initializeLifecycleUI(): void {
  const root = document.getElementById("lifecycle-content");
  if (!root) return;

  const feedbackEl = document.getElementById("lifecycle-feedback")!;
  const pageNotice = inlineNotice(feedbackEl);
  const overviewMetricsEl = document.getElementById("lifecycle-overview")!;
  const taskListEl = document.getElementById("lifecycle-task-list")!;
  const refreshBtn = document.getElementById("lifecycle-refresh") as HTMLButtonElement | null;
  const filterButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-lifecycle-filter]"));

  const detailDialog = document.getElementById("lifecycle-detail-dialog") as HTMLDialogElement;
  const detailTitle = document.getElementById("lifecycle-detail-title")!;
  const detailSubtitle = document.getElementById("lifecycle-detail-subtitle")!;
  const detailHeadBadge = document.getElementById("lifecycle-detail-head-badge");
  const detailBody = document.getElementById("lifecycle-detail-content")!;
  const detailNotice = modalNotice(detailDialog, detailDialog.querySelector<HTMLElement>(".context-dialog-feedback")!);

  const diagDialog = document.getElementById("lifecycle-diagnostics-dialog") as HTMLDialogElement;
  const diagTitle = document.getElementById("lifecycle-diagnostics-title")!;
  const diagSubtitle = document.getElementById("lifecycle-diagnostics-subtitle")!;
  const diagHeadBadge = document.getElementById("lifecycle-diagnostics-head-badge");
  const diagBody = document.getElementById("lifecycle-diagnostics-content")!;
  const diagNotice = modalNotice(diagDialog, diagDialog.querySelector<HTMLElement>(".context-dialog-feedback")!);

  let currentFilter: FilterMode = "all";
  let currentOverview: OverviewPayload | null = null;
  let selectedTaskId: string | null = null;
  let currentTaskDetail: TaskDetailPayload | null = null;
  const runDetailCache = new Map<string, RunDetailPayload>();
  const taskExplorerStates = new Map<string, AttemptExplorerState>();
  let pollTimer: number | undefined;
  let refreshing = false;

  function renderMetrics(metrics: OverviewPayload["metrics"]): void {
    const cards: Array<{ label: string; value: number; note: string; warn?: boolean }> = [
      { label: "生命周期总数", value: metrics.totalActive, note: "未取消的生命周期任务" },
      { label: "等待执行", value: metrics.scheduled, note: "按计划计时等待唤起" },
      { label: "执行中", value: metrics.running, note: "正在执行主 Agent 调用" },
      { label: "异常", value: metrics.attention, note: "执行失败或星核阻塞", warn: metrics.attention > 0 },
    ];
    overviewMetricsEl.replaceChildren(
      ...cards.map(card => {
        const box = el("div", "", "context-metric");
        const label = el("span", card.label, "context-metric-label");
        const val = el("strong", fmtNum(card.value), `context-metric-value${card.warn ? " is-warn" : ""}`);
        const sub = el("small", card.note, "context-metric-note");
        box.append(label, val, sub);
        return box;
      }),
    );
  }

  function renderFilterButtons(): void {
    for (const btn of filterButtons) {
      const active = btn.dataset.lifecycleFilter === currentFilter;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function renderTaskList(tasks: LifecycleTaskView[]): void {
    if (!tasks.length) {
      const empty = el(
        "p",
        currentFilter === "all"
          ? "当前暂无已注册的生命周期任务。已启用的星核可通过 Lifecycle Host 注册延迟、指定时间或固定间隔任务。"
          : "当前筛选条件下没有匹配的生命周期任务。",
        "memory-empty-state lifecycle-empty-state",
      );
      taskListEl.replaceChildren(empty);
      return;
    }

    taskListEl.replaceChildren(
      ...tasks.map(task => {
        const item = el("button", "", "memory-entry-card lifecycle-task-row");
        item.type = "button";
        item.dataset.taskId = task.id;

        const topRow = el("div", "", "lifecycle-task-top");
        const title = el("strong", task.name, "lifecycle-task-name");
        const st = taskStatusMeta(task.status);
        topRow.append(title, createStatusTag(st.label, st.tone));

        const tagsRow = el("div", "", "memory-entry-tags");
        tagsRow.append(
          createAttrTag(task.starcoreName),
          createAttrTag(task.recurring ? "循环" : "单次"),
        );
        if (task.blockedReason) {
          tagsRow.append(createStatusTag("星核受限", "warn"));
        }

        const metaLines = el("div", "", "lifecycle-task-meta");
        const scheduleText = task.recurring
          ? `${formatScheduleDescription(task.schedule)} · 下次执行：${fmtShortPlanTime(task.nextRunAt)}`
          : task.status === "completed"
            ? `${formatScheduleDescription(task.schedule)} · 已于 ${fmtShortPlanTime(task.lastFinishedAt)} 完成`
            : task.status === "cancelled"
              ? `${formatScheduleDescription(task.schedule)} · 已取消`
              : `计划执行：${fmtShortPlanTime(task.nextRunAt)}（${formatScheduleDescription(task.schedule)}）`;
        metaLines.append(el("span", scheduleText, "memory-entry-time"));

        if (task.lastRunStatus) {
          const lastMeta = runStatusMeta(task.lastRunStatus);
          const outcomeSpan = el(
            "span",
            `最近结果：${lastMeta.label}${task.lastErrorCategory ? ` (${task.lastErrorCategory})` : ""}`,
            `memory-entry-time${task.lastRunStatus === "failed" || task.lastRunStatus === "unknown_outcome" ? " context-job-time is-error" : ""}`,
          );
          metaLines.append(outcomeSpan);
        } else if (task.blockedReason) {
          metaLines.append(el("span", blockedReasonLabel(task.blockedReason), "memory-entry-time context-job-time is-error"));
        }

        item.append(topRow, tagsRow, metaLines);
        item.addEventListener("click", () => {
          void openTaskDetail(task.id);
        });
        return item;
      }),
    );
  }

  async function refresh(silent = false): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      const data = await api<OverviewPayload>(`/api/v1/lifecycle?filter=${encodeURIComponent(currentFilter)}`);
      currentOverview = data;
      root!.removeAttribute("data-stale");
      renderMetrics(data.metrics);
      renderFilterButtons();
      renderTaskList(data.tasks);
      if (!silent) pageNotice.reset();

      if (detailDialog.open && selectedTaskId) {
        await refreshOpenDetailPreservingSelection(selectedTaskId);
      }
    } catch (err) {
      root!.setAttribute("data-stale", "true");
      if (!silent || !currentOverview) {
        pageNotice.show(err instanceof Error ? err.message : "读取生命周期列表失败。", "error", false);
      }
    } finally {
      refreshing = false;
    }
  }

  async function refreshOpenDetailPreservingSelection(taskId: string): Promise<void> {
    try {
      const detail = await api<TaskDetailPayload>(`/api/v1/lifecycle/tasks/${encodeURIComponent(taskId)}`);
      if (!detailDialog.open || selectedTaskId !== taskId) return;
      currentTaskDetail = detail;
      renderTaskDetailModal(detail, true);
      if (diagDialog.open) {
        await renderDiagnosticsModal(detail, { silent: true });
      }
    } catch {
      /* Preserve existing modal view on transient background refresh error. */
    }
  }

  async function openTaskDetail(taskId: string): Promise<void> {
    selectedTaskId = taskId;
    detailTitle.textContent = "生命周期详情";
    detailSubtitle.hidden = true;
    syncHeadBadge(detailHeadBadge, null);
    detailBody.replaceChildren(el("p", "正在读取生命周期详情…", "memory-empty-state"));
    if (!detailDialog.open) {
      openModal(detailDialog, {
        onClose: () => {
          selectedTaskId = null;
          currentTaskDetail = null;
        },
      });
    }
    const guard = detailNotice.capture();
    try {
      const detail = await api<TaskDetailPayload>(`/api/v1/lifecycle/tasks/${encodeURIComponent(taskId)}`);
      if (!guard.active() || selectedTaskId !== taskId) return;
      currentTaskDetail = detail;
      renderTaskDetailModal(detail, false);
    } catch (err) {
      guard.show(err instanceof Error ? err.message : "读取生命周期详情失败。", "error", false);
    }
  }

  function renderTaskDetailModal(detail: TaskDetailPayload, preserveDisclosures: boolean): void {
    const openTitles = new Set<string>();
    if (preserveDisclosures) {
      for (const d of Array.from(detailBody.querySelectorAll("details[open] > summary"))) {
        if (d.textContent) openTitles.add(d.textContent);
      }
    }

    const { task, definition, starcore, capabilities, runs } = detail;
    const st = taskStatusMeta(task.status);
    detailTitle.textContent = task.name;
    detailSubtitle.textContent = `${starcore.name} · ${task.recurring ? "循环任务" : "单次任务"} · 版本 v${task.version}`;
    detailSubtitle.hidden = false;
    syncHeadBadge(detailHeadBadge, st);

    const sections: HTMLElement[] = [];

    // 1. Management Actions Section
    const actionSec = el("section", "", "memory-detail-section lifecycle-actions-section");
    const actionBar = el("div", "", "model-actions lifecycle-action-bar");
    const confirmBox = el("div", "", "memory-edit-box lifecycle-confirm-box");
    confirmBox.hidden = true;

    const runAction = async (
      endpoint: string,
      method: string,
      successMsg: string,
      closeAfter = false,
    ) => {
      const guard = detailNotice.capture();
      try {
        await api(endpoint, method);
        if (closeAfter) {
          closeModal(detailDialog);
          await refresh(true);
          pageNotice.show(successMsg, "ok");
          return;
        }
        await refresh(true);
        if (guard.active() && selectedTaskId === task.id) {
          guard.show(successMsg, "ok");
        }
      } catch (err) {
        guard.show(err instanceof Error ? err.message : "操作执行失败。", "error", false);
      }
    };

    if (["scheduled", "paused", "failed"].includes(task.status)) {
      const runNowBtn = el("button", "立即执行", "setup-primary");
      runNowBtn.type = "button";
      runNowBtn.dataset.lifecycleAction = "run-now";
      runNowBtn.addEventListener("click", () => {
        const note = task.recurring
          ? "已提交立即执行请求（循环任务原定周期保持不变）。"
          : "已提交单次任务立即执行请求，完成后不再重复触发。";
        void runAction(`/api/v1/lifecycle/tasks/${encodeURIComponent(task.id)}/run-now`, "POST", note);
      });
      actionBar.append(runNowBtn);
    }

    if (["scheduled", "running", "failed"].includes(task.status)) {
      const pauseBtn = el("button", "暂停", "setup-secondary");
      pauseBtn.type = "button";
      pauseBtn.dataset.lifecycleAction = "pause";
      pauseBtn.addEventListener("click", () => {
        void runAction(`/api/v1/lifecycle/tasks/${encodeURIComponent(task.id)}/pause`, "POST", "已暂停该生命周期任务（执行历史完整保留）。");
      });
      actionBar.append(pauseBtn);
    }

    if (["paused", "failed", "blocked"].includes(task.status)) {
      const resumeBtn = el("button", "恢复调度", "setup-secondary");
      resumeBtn.type = "button";
      resumeBtn.dataset.lifecycleAction = "resume";
      resumeBtn.addEventListener("click", () => {
        void runAction(`/api/v1/lifecycle/tasks/${encodeURIComponent(task.id)}/resume`, "POST", "已恢复生命周期任务调度。");
      });
      actionBar.append(resumeBtn);
    }

    if (task.status !== "cancelled" && task.status !== "completed") {
      const cancelBtn = el("button", "取消任务", "setup-secondary");
      cancelBtn.type = "button";
      cancelBtn.dataset.lifecycleAction = "open-cancel-confirm";
      cancelBtn.addEventListener("click", () => {
        confirmBox.hidden = false;
        confirmBox.replaceChildren();
        const warnText = el(
          "p",
          "确认取消该生命周期任务？取消后将停止后续自动唤起并中止在途请求，已有执行记录仍会保留供审计查看。",
          "context-note",
        );
        const btnRow = el("div", "", "model-actions");
        const confirmYes = el("button", "确认取消任务", "setup-primary");
        confirmYes.type = "button";
        confirmYes.dataset.lifecycleAction = "confirm-cancel";
        confirmYes.addEventListener("click", () => {
          confirmYes.disabled = true;
          void runAction(
            `/api/v1/lifecycle/tasks/${encodeURIComponent(task.id)}/cancel`,
            "POST",
            "生命周期任务已取消。",
          );
        });
        const confirmNo = el("button", "返回", "setup-secondary");
        confirmNo.type = "button";
        confirmNo.addEventListener("click", () => {
          confirmBox.hidden = true;
        });
        btnRow.append(confirmYes, confirmNo);
        confirmBox.append(warnText, btnRow);
      });
      actionBar.append(cancelBtn);
    }

    if (["cancelled", "completed"].includes(task.status) || task.blockedReason === "STARCORE_UNINSTALLED") {
      const deleteBtn = el("button", "清理记录", "setup-secondary");
      deleteBtn.type = "button";
      deleteBtn.dataset.lifecycleAction = "open-delete-confirm";
      deleteBtn.addEventListener("click", () => {
        confirmBox.hidden = false;
        confirmBox.replaceChildren();
        const warnText = el("p", "确认永久清理此已结束生命周期任务及其关联执行记录？", "context-note");
        const btnRow = el("div", "", "model-actions");
        const confirmDel = el("button", "确认清理", "setup-primary");
        confirmDel.type = "button";
        confirmDel.dataset.lifecycleAction = "confirm-delete";
        confirmDel.addEventListener("click", () => {
          confirmDel.disabled = true;
          void runAction(
            `/api/v1/lifecycle/tasks/${encodeURIComponent(task.id)}`,
            "DELETE",
            "已清理该生命周期记录。",
            true,
          );
        });
        const confirmCancel = el("button", "返回", "setup-secondary");
        confirmCancel.type = "button";
        confirmCancel.addEventListener("click", () => {
          confirmBox.hidden = true;
        });
        btnRow.append(confirmDel, confirmCancel);
        confirmBox.append(warnText, btnRow);
      });
      actionBar.append(deleteBtn);
    }

    const openDiagBtn = el("button", `查看执行诊断（${runs.length}）`, "setup-secondary");
    openDiagBtn.type = "button";
    openDiagBtn.dataset.lifecycleAction = "open-diagnostics";
    openDiagBtn.disabled = runs.length === 0;
    openDiagBtn.addEventListener("click", () => {
      if (runs.length > 0) {
        void openDiagnosticsModal(detail, runs[0]!.id);
      }
    });
    actionBar.append(openDiagBtn);

    actionSec.append(actionBar, confirmBox);
    sections.push(actionSec);

    // 2. Error / Blocked Diagnostic Banner (reusing Web UI Refinement II .sd-diag-error-box)
    if (task.blockedReason) {
      sections.push(
        buildErrorBox({
          headline: "任务处于阻塞状态",
          code: task.blockedReason,
          note: blockedReasonLabel(task.blockedReason),
        }),
      );
    }
    if (task.lastErrorCategory) {
      sections.push(
        buildErrorBox({
          headline: errorCategoryExplanation(task.lastErrorCategory),
          code: task.lastErrorCategory,
          message: task.lastErrorMessage ?? null,
          note: task.retryAfter
            ? `有界退避重试时间：${fmtTime(task.retryAfter)}（连续失败 ${fmtNum(task.consecutiveFailures)} 次）`
            : undefined,
        }),
      );
    }

    // 3. Basic Information & Schedule
    const infoSec = el("section", "", "memory-detail-section");
    infoSec.append(el("h3", "基本信息与计时状态"));
    const statusBadgeWrap = el("span", "");
    statusBadgeWrap.append(createStatusTag(st.label, st.tone));
    const starcoreStateText = !starcore.installed
      ? `${starcore.name}（已卸载）`
      : !starcore.enabled
        ? `${starcore.name}（已停用）`
        : starcore.connected
          ? `${starcore.name}（在线）`
          : `${starcore.name}（未连接）`;

    const kvItems: KvItem[] = [
      { key: "当前调度状态", value: statusBadgeWrap },
      { key: "所属星核", value: starcoreStateText },
      { key: "生命周期定义", value: `${definition.name} (${definition.id})` },
      { key: "任务类型", value: task.recurring ? "循环生命周期任务" : "单次生命周期任务" },
      { key: "触发方式", value: formatScheduleDescription(task.schedule) },
      { key: "首次计划时间", value: fmtTime(task.firstScheduledAt) },
      { key: "下次计划执行", value: fmtTime(task.nextRunAt, "无后续计划") },
      {
        key: "最近执行结果",
        value: task.lastRunStatus
          ? `${runStatusMeta(task.lastRunStatus).label}（${fmtTime(task.lastFinishedAt ?? task.lastStartedAt)}）`
          : "尚未执行",
        tone: task.lastRunStatus === "failed" ? "err" : task.lastRunStatus === "unknown_outcome" ? "warn" : undefined,
      },
      { key: "稳定业务键", value: task.key, mono: true },
      { key: "任务 ID / 版本", value: `${task.id} · v${task.version}`, mono: true },
      ...(task.conversationId ? [{ key: "关联真实会话", value: task.conversationId, mono: true }] : []),
      ...(task.personId ? [{ key: "已验证关联人物", value: task.personId, mono: true }] : []),
    ];
    const descNote = el("p", definition.description, "context-note");
    infoSec.append(descNote, createKvGrid(kvItems, { columns: 2 }));
    sections.push(infoSec);

    // 4. Declared vs Available Skills & Tools
    const capSec = el("section", "", "memory-detail-section");
    capSec.append(el("h3", "能力授权（已声明与实际可用交集）"));
    if (!capabilities.declaredSkills.length && !capabilities.declaredTools.length) {
      capSec.append(el("p", "该生命周期定义未声明额外 Skill 或 Tool，仅使用主 Agent 基础能力与只读认知。", "context-note"));
    } else {
      const capList = el("div", "", "lifecycle-cap-list");
      for (const s of capabilities.declaredSkills) {
        const row = el("div", "", "lifecycle-cap-row");
        row.append(
          createAttrTag("Skill"),
          el("strong", s.name, "lifecycle-cap-name"),
          createStatusTag(s.available ? "可用" : "未生效", s.available ? "ok" : "warn"),
          el("span", s.status, "memory-source-head"),
        );
        capList.append(row);
      }
      for (const t of capabilities.declaredTools) {
        const row = el("div", "", "lifecycle-cap-row");
        row.append(
          createAttrTag("Tool"),
          el("strong", t.name, "lifecycle-cap-name"),
          createStatusTag(t.available ? "可用" : "受限", t.available ? "ok" : "warn"),
          el("span", t.status, "memory-source-head"),
        );
        capList.append(row);
      }
      capSec.append(capList);
    }
    sections.push(capSec);

    // 5. Collapsible Low-Frequency Technical Content (using canonical createCollapsiblePayload)
    const techSec = el("section", "", "memory-detail-section");
    techSec.append(el("h3", "专用提示词与任务参数"));
    const disclosures = el("div", "", "context-attempt-disclosures");
    const promptTitle = "查看生命周期专用 Prompt";
    const dataTitle = "查看任务结构化数据（JSON）";
    const promptDisclosure = createCollapsiblePayload(promptTitle, definition.prompt, {
      hasRecorded: definition.prompt !== null,
      missingText: "所属星核当前未加载该生命周期定义，无法读取内存中声明的专用 Prompt。",
    }) as HTMLDetailsElement;
    if (openTitles.has(promptTitle)) promptDisclosure.open = true;

    const dataDisclosure = createCollapsiblePayload(
      dataTitle,
      JSON.stringify(task.data ?? {}, null, 2),
      { hasRecorded: true },
    ) as HTMLDetailsElement;
    if (openTitles.has(dataTitle)) dataDisclosure.open = true;

    disclosures.append(promptDisclosure, dataDisclosure);
    techSec.append(disclosures);
    sections.push(techSec);

    // 6. Recent Execution History Summary
    const historySec = el("section", "", "memory-detail-section");
    historySec.append(el("h3", `执行历史（最近 ${runs.length} 次）`));
    if (!runs.length) {
      historySec.append(el("p", "该生命周期任务尚未产生执行记录。", "memory-empty-state"));
    } else {
      const list = el("div", "", "lifecycle-history-mini");
      runs.forEach((run, idx) => {
        const runNo = runs.length - idx;
        const btn = el("button", "", "memory-source-item lifecycle-run-summary-btn");
        btn.type = "button";
        btn.dataset.runId = run.id;
        const rm = runStatusMeta(run.status);
        const head = el("div", "", "lifecycle-task-top");
        head.append(
          el("strong", `执行 #${runNo} · ${triggerLabel(run.trigger)}`, "lifecycle-cap-name"),
          createStatusTag(rm.label, rm.tone),
        );
        const sub = el(
          "span",
          `开始：${fmtTime(run.startedAt)} · 耗时：${run.durationMs !== null ? `${fmtNum(run.durationMs)} ms` : "—"} · 模型尝试：${run.attemptCount} 次 · ${resultConsumptionLabel(run.resultStatus, run.resultError)}`,
          "memory-source-head",
        );
        btn.append(head, sub);
        if (run.errorCategory) {
          btn.append(el("span", errorCategoryExplanation(run.errorCategory), "memory-source-head context-job-time is-error"));
        }
        btn.addEventListener("click", () => {
          void openDiagnosticsModal(detail, run.id);
        });
        list.append(btn);
      });
      historySec.append(list);
    }
    sections.push(historySec);

    detailBody.replaceChildren(...sections);
  }

  function isFinalCachedRun(run: LifecycleRunView): boolean {
    const terminalStatus = ["succeeded", "failed", "cancelled", "interrupted", "unknown_outcome", "skipped"].includes(
      run.status,
    );
    return terminalStatus && run.resultStatus !== "pending";
  }

  async function fetchRunDetails(runs: readonly LifecycleRunView[]): Promise<Map<string, RunDetailPayload>> {
    const entries = await Promise.all(
      runs.map(async run => {
        const cached = runDetailCache.get(run.id);
        if (cached && isFinalCachedRun(cached.run) && cached.run.resultStatus === run.resultStatus) {
          return [run.id, cached] as const;
        }
        const detail = await api<RunDetailPayload>(`/api/v1/lifecycle/runs/${encodeURIComponent(run.id)}`);
        if (isFinalCachedRun(detail.run)) {
          runDetailCache.set(run.id, detail);
        } else {
          runDetailCache.delete(run.id);
        }
        return [run.id, detail] as const;
      }),
    );
    return new Map(entries);
  }

  function buildExplorerItems(
    runs: readonly LifecycleRunView[],
    detailsByRunId: ReadonlyMap<string, RunDetailPayload>,
  ): { items: AttemptExplorerItem[]; firstItemIdByRunId: Map<string, string> } {
    const rawEntries: Array<{
      run: LifecycleRunView;
      runNumber: number;
      attempt: LifecycleAttemptView | null;
      totalInRun: number;
    }> = [];

    runs.forEach((run, idx) => {
      const runNumber = runs.length - idx;
      const detail = detailsByRunId.get(run.id);
      const effectiveRun = detail?.run ?? run;
      const attempts = detail?.attempts ?? [];
      if (!attempts.length) {
        rawEntries.push({ run: effectiveRun, runNumber, attempt: null, totalInRun: 0 });
      } else {
        const reversed = [...attempts].sort((a, b) => b.attemptNumber - a.attemptNumber);
        for (const att of reversed) {
          rawEntries.push({ run: effectiveRun, runNumber, attempt: att, totalInRun: attempts.length });
        }
      }
    });

    const totalCount = rawEntries.length;
    const firstItemIdByRunId = new Map<string, string>();

    const items: AttemptExplorerItem[] = rawEntries.map((entry, idx) => {
      const { run, runNumber, attempt, totalInRun } = entry;
      const itemId = attempt ? attempt.id : `run:${run.id}`;
      if (!firstItemIdByRunId.has(run.id)) {
        firstItemIdByRunId.set(run.id, itemId);
      }

      const rm = runStatusMeta(run.status);
      const dur = attempt ? attempt.durationMs : run.durationMs;
      const stageText =
        attempt && totalInRun > 1
          ? `执行 #${runNumber} · ${triggerLabel(run.trigger)}（第 ${attempt.attemptNumber} 轮）`
          : `执行 #${runNumber} · ${triggerLabel(run.trigger)}`;
      const subtitleText = attempt?.modelId ?? undefined;
      const listMetaText = `${fmtShortClock(attempt?.startedAt ?? run.startedAt)}${dur !== null ? ` · ${fmtNum(dur)} ms` : ""}`;

      const streamLabel = attempt
        ? attempt.requestStream === true
          ? "流式 (stream=true)"
          : attempt.requestStream === false
            ? "非流式 (stream=false)"
            : "历史未记录"
        : "未发起模型请求";

      const toolText = run.toolSummary.length
        ? run.toolSummary
            .map(
              t =>
                `${t.name}:${t.status}${t.code ? `(${t.code})` : ""}${t.durationMs !== undefined ? `[${fmtNum(t.durationMs)}ms]` : ""}`,
            )
            .join(" · ")
        : "无";

      const kvItems: KvItem[] = [
        { key: "触发来源", value: triggerLabel(run.trigger) },
        { key: "调用主模型", value: attempt?.modelId ?? "未发起模型请求", mono: Boolean(attempt?.modelId) },
        { key: "请求模式", value: streamLabel },
        { key: "耗时", value: dur !== null ? `${fmtNum(dur)} ms` : "进行中" },
        { key: "计划执行时间", value: fmtTime(run.scheduledAt) },
        {
          key: "实际开始 / 完成",
          value: `${fmtTime(attempt?.startedAt ?? run.startedAt)} → ${fmtTime(attempt?.finishedAt ?? run.finishedAt, "尚未结束")}`,
        },
        {
          key: "输入 / 输出大小",
          value: `${attempt?.inputBytes !== null && attempt?.inputBytes !== undefined ? fmtBytes(attempt.inputBytes) : "—"} / ${attempt?.outputBytes !== null && attempt?.outputBytes !== undefined ? fmtBytes(attempt.outputBytes) : "—"}${attempt?.rawOutputClipped ? "（诊断预览已截断）" : ""}`,
          mono: true,
        },
        {
          key: "模型结束原因",
          value: attempt?.finishReason
            ? `${attempt.finishReason}${attempt.outputTruncated ? "（输出截断）" : ""}`
            : "—",
          tone: attempt?.outputTruncated ? "warn" : undefined,
        },
        {
          key: "星核结果消费状态",
          value: resultConsumptionLabel(run.resultStatus, run.resultError),
          tone:
            run.resultStatus === "delivery_failed"
              ? "err"
              : run.resultStatus === "pending"
                ? "warn"
                : undefined,
        },
        {
          key: "已加载 Skill",
          value: run.loadedSkills.length ? run.loadedSkills.join(", ") : "无",
          mono: run.loadedSkills.length > 0,
        },
        {
          key: "已执行 Tool 摘要",
          value: toolText,
          mono: run.toolSummary.length > 0,
        },
        {
          key: "执行 ID",
          value: attempt ? `${run.id} · 尝试 #${attempt.attemptNumber}` : run.id,
          mono: true,
        },
      ];

      let errorBlock: AttemptExplorerError | null = null;
      if (attempt?.errorDiagnostic) {
        const d = attempt.errorDiagnostic;
        errorBlock = {
          headline: errorCategoryExplanation(d.category),
          code: d.category,
          kvItems: [
            { key: "错误来源", value: d.source, mono: true },
            {
              key: "HTTP 状态码",
              value: d.status !== null ? String(d.status) : "未返回（连接阶段或超时）",
              mono: true,
            },
            {
              key: "上游错误码 / 类型",
              value: `${d.code ?? "无"}${d.type ? ` (${d.type})` : ""}`,
              mono: true,
            },
            { key: "网络分类", value: d.networkCategory ?? "无", mono: true },
          ],
          rawMessage: d.message ?? run.errorMessage ?? null,
          note:
            run.status === "unknown_outcome"
              ? "执行中断前已触发外部副作用，Core 已禁止自动重试以避免重复副作用。"
              : undefined,
        };
      } else if (run.errorCategory || run.status === "unknown_outcome" || attempt?.errorCategory) {
        const cat = attempt?.errorCategory ?? run.errorCategory ?? "UNKNOWN_OUTCOME";
        errorBlock = {
          headline: errorCategoryExplanation(cat),
          code: cat,
          rawMessage: run.errorMessage ?? null,
          note: !attempt
            ? "本次执行在模型请求发出前已终止（如星核离线、Skill 未授权或认知超出预算）。"
            : run.status === "unknown_outcome"
              ? "执行中断前已触发外部副作用，Core 已禁止自动重试以避免重复副作用。"
              : undefined,
        };
      } else if (run.resultStatus === "delivery_failed") {
        errorBlock = {
          headline: errorCategoryExplanation("DELIVERY_FAILED"),
          code: "DELIVERY_FAILED",
          rawMessage: run.resultError ?? null,
          note: "执行本身已完成，但所属星核的 onLifecycleResult 处理失败，结果仍保留在待消费队列中。",
        };
      }

      const displayStatus =
        attempt && attempt.status === "failed" && run.status !== "unknown_outcome"
          ? { label: "失败", tone: "err" as StatusTagTone }
          : rm;

      return {
        id: itemId,
        attemptNumber: totalCount - idx,
        stageKey: run.trigger,
        stageText,
        subtitleText,
        status: attemptFilterStatus(attempt ? attempt.status : run.status),
        statusText: displayStatus.label,
        statusTone: displayStatus.tone,
        listMetaText,
        kvItems,
        errorBlock,
        promptPayload: {
          text: attempt ? attempt.promptText : null,
          loaded: true,
          hasRecorded: Boolean(attempt && attempt.promptText !== null),
          missingText: attempt
            ? "历史数据缺失：本次执行未记录提示词。"
            : "本次执行在发起模型请求前已终止，未记录系统与生命周期提示词。",
        },
        inputPayload: {
          text: attempt ? attempt.inputText : null,
          loaded: true,
          hasRecorded: Boolean(attempt && attempt.inputText !== null),
          missingText: attempt
            ? "历史数据缺失：本次执行未记录模型实际输入。"
            : "本次执行在发起模型请求前已终止，未记录模型实际输入。",
        },
        outputPayload: {
          text: attempt ? attempt.rawOutput : run.outputText,
          loaded: true,
          hasRecorded: Boolean(attempt ? attempt.rawOutput !== null : run.outputText !== null),
          missingText: attempt
            ? attempt.status === "failed"
              ? "本次调用在返回有效输出前失败，未产生模型输出。"
              : "本次执行未记录模型输出。"
            : "本次执行未记录模型输出。",
          clipped: Boolean(attempt?.rawOutputClipped),
        },
      };
    });

    return { items, firstItemIdByRunId };
  }

  async function openDiagnosticsModal(taskDetail: TaskDetailPayload, focusRunId?: string): Promise<void> {
    const st = taskStatusMeta(taskDetail.task.status);
    diagTitle.textContent = `${taskDetail.task.name} · 执行诊断`;
    diagSubtitle.textContent = `${taskDetail.starcore.name} · 共 ${taskDetail.runs.length} 条执行记录`;
    diagSubtitle.hidden = false;
    syncHeadBadge(diagHeadBadge, st);
    diagBody.replaceChildren(el("p", "正在加载模型调用诊断…", "sd-empty-note memory-empty-state"));

    if (!diagDialog.open) {
      openModal(diagDialog, {
        onClose: () => {
          runDetailCache.clear();
        },
      });
    }
    await renderDiagnosticsModal(taskDetail, { focusRunId, silent: false });
  }

  async function renderDiagnosticsModal(
    taskDetail: TaskDetailPayload,
    options: { focusRunId?: string; silent: boolean },
  ): Promise<void> {
    if (!diagDialog.open) return;
    const { task, starcore, definition, runs } = taskDetail;
    const st = taskStatusMeta(task.status);
    diagTitle.textContent = `${task.name} · 执行诊断`;
    diagSubtitle.textContent = `${starcore.name} · 共 ${runs.length} 条执行记录`;
    diagSubtitle.hidden = false;
    syncHeadBadge(diagHeadBadge, st);

    const metaWasOpen = Boolean(diagBody.querySelector("details.sd-diag-meta-disclosure[open]"));
    const guard = diagNotice.capture();

    try {
      const detailsByRunId = await fetchRunDetails(runs);
      if (!guard.active() || !diagDialog.open || selectedTaskId !== task.id) return;

      const { items, firstItemIdByRunId } = buildExplorerItems(runs, detailsByRunId);

      let explorerState = taskExplorerStates.get(task.id);
      if (!explorerState) {
        explorerState = createInitialAttemptExplorerState();
        taskExplorerStates.set(task.id, explorerState);
      }

      if (options.focusRunId) {
        const targetItemId = firstItemIdByRunId.get(options.focusRunId);
        if (targetItemId) {
          explorerState.selectedId = targetItemId;
          explorerState.mobileView = "detail";
          explorerState.detailScrollTop = 0;
        }
      }

      // Top Summary Bar (Web UI Refinement II .sd-diag-summary-bar)
      const summaryBar = el("div", "", "sd-diag-summary-bar");
      const summaryTop = el("div", "", "sd-diag-summary-top");
      const metricsWrap = el("div", "", "sd-diag-metrics");
      const succeededCount = runs.filter(r => r.status === "succeeded").length;
      const abnormalCount = runs.filter(r => ["failed", "interrupted", "unknown_outcome"].includes(r.status)).length;
      const pendingDeliveryCount = runs.filter(
        r => r.resultStatus === "pending" || r.resultStatus === "delivery_failed",
      ).length;

      for (const m of [
        { label: "执行记录", val: fmtNum(runs.length) },
        { label: "成功次数", val: fmtNum(succeededCount) },
        { label: "失败 / 中断", val: fmtNum(abnormalCount) },
        { label: "待消费结果", val: fmtNum(pendingDeliveryCount) },
      ]) {
        const box = el("div", "", "sd-diag-metric");
        box.append(el("span", m.label), el("strong", m.val));
        metricsWrap.append(box);
      }
      summaryTop.append(metricsWrap);
      summaryBar.append(summaryTop);

      const metaDetails = el("details", "", "sd-diag-meta-disclosure");
      if (metaWasOpen) metaDetails.open = true;
      metaDetails.append(el("summary", "任务调度契约与内部标识"));
      const metaKv: KvItem[] = [
        { key: "生命周期定义", value: `${definition.name} (${definition.qualifiedId})`, mono: true },
        { key: "触发策略", value: formatScheduleDescription(task.schedule) },
        { key: "稳定业务键", value: task.key, mono: true },
        { key: "任务 ID / 版本", value: `${task.id} · v${task.version}`, mono: true },
        { key: "下次计划时间", value: fmtTime(task.nextRunAt, "无后续计划") },
        {
          key: "失败退避状态",
          value: task.retryAfter
            ? `退避至 ${fmtTime(task.retryAfter)}（连续失败 ${fmtNum(task.consecutiveFailures)} 次）`
            : `连续失败 ${fmtNum(task.consecutiveFailures)} 次`,
          tone: task.consecutiveFailures > 0 ? "warn" : undefined,
        },
      ];
      metaDetails.append(createKvGrid(metaKv, { columns: 2, extraClass: "is-compact" }));
      summaryBar.append(metaDetails);

      const explorer = createAttemptExplorer({
        items,
        state: explorerState,
        stageOptions: [
          { value: "scheduled", label: "计划定时触发" },
          { value: "manual", label: "手动立即执行" },
          { value: "recovery", label: "恢复补执行" },
        ],
        emptyText: "该生命周期任务暂无执行记录。",
      });

      diagBody.replaceChildren(summaryBar, explorer);
    } catch (err) {
      if (!options.silent) {
        guard.show(err instanceof Error ? err.message : "读取执行诊断失败。", "error", false);
      }
    }
  }

  for (const btn of filterButtons) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.lifecycleFilter as FilterMode | undefined;
      if (!next || next === currentFilter) return;
      currentFilter = next;
      renderFilterButtons();
      void refresh(false);
    });
  }

  refreshBtn?.addEventListener("click", () => {
    void refresh(false);
  });

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("[data-lifecycle-detail-close]")) {
      closeModal(detailDialog);
    } else if (target.closest("[data-lifecycle-diag-close]")) {
      closeModal(diagDialog);
    }
  });

  function syncRoutePolling(): void {
    const active = location.hash.slice(1) === "/model/lifecycle";
    if (active) {
      void refresh(true);
      if (pollTimer === undefined) {
        pollTimer = window.setInterval(() => {
          if (location.hash.slice(1) === "/model/lifecycle") {
            void refresh(true);
          }
        }, 10_000);
      }
    } else if (pollTimer !== undefined) {
      window.clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  window.addEventListener("hashchange", syncRoutePolling);
  syncRoutePolling();
}
