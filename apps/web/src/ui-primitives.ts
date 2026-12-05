export type StatusTagTone = "ok" | "active" | "warn" | "err" | "neutral";

export function createStatusTag(label: string, tone: StatusTagTone = "neutral", extraClass = ""): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = extraClass ? `sd-tag ${extraClass}` : "sd-tag";
  span.dataset.tone = tone;
  span.textContent = label;
  return span;
}

export function createAttrTag(label: string, extraClass = ""): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = extraClass ? `sd-attr-tag ${extraClass}` : "sd-attr-tag";
  span.textContent = label;
  span.title = label;
  return span;
}

export function createThinBar(
  ratioPct: number,
  options: { tone?: "accent" | "ok" | "warn" | "err"; extraClass?: string } = {},
): HTMLSpanElement {
  const track = document.createElement("span");
  track.className = options.extraClass ? `sd-thin-bar ${options.extraClass}` : "sd-thin-bar";
  track.setAttribute("aria-hidden", "true");
  if (options.tone) track.dataset.tone = options.tone;
  const fill = document.createElement("span");
  fill.className = "sd-thin-bar-fill";
  const clamped = Number.isFinite(ratioPct) ? Math.max(0, Math.min(100, ratioPct)) : 0;
  fill.style.width = `${clamped}%`;
  if (clamped === 0) fill.style.opacity = "0";
  track.append(fill);
  return track;
}

export function copyPlainText(text: string, triggerBtn: HTMLButtonElement, defaultLabel = "复制"): void {
  const restore = (label: string) => {
    triggerBtn.textContent = label;
    setTimeout(() => {
      triggerBtn.textContent = defaultLabel;
    }, 1600);
  };
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(
      () => restore("已复制"),
      () => restore("复制失败"),
    );
    return;
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body?.append(ta);
    ta.select?.();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    ta.remove();
    restore(ok ? "已复制" : "复制失败");
  } catch {
    restore("复制失败");
  }
}

export type PayloadPanelOptions = {
  payloadsLoaded?: boolean;
  inProgress?: boolean;
  hasRecorded?: boolean;
  missingText?: string;
  clipped?: boolean;
  clippedNote?: string;
};

export function createPayloadPanel(
  payload: string | null | undefined,
  options: PayloadPanelOptions = {},
): HTMLElement {
  const {
    payloadsLoaded = true,
    inProgress = false,
    hasRecorded = payload !== null && payload !== undefined,
    missingText = "本次执行未记录内容",
    clipped = false,
    clippedNote = "诊断正文超出单次持久化上限（64 KB），以上为安全截断后的前段内容。",
  } = options;

  const wrap = document.createElement("div");
  wrap.className = "sd-payload-panel context-attempt-payload";

  const makeNote = (txt: string, cls = "sd-payload-empty context-note") => {
    const p = document.createElement("p");
    p.className = cls;
    p.textContent = txt;
    return p;
  };

  if (!payloadsLoaded && hasRecorded && payload === undefined) {
    wrap.append(makeNote("正在读取诊断内容…"));
    return wrap;
  }
  if (payload === null || payload === undefined) {
    wrap.append(
      makeNote(
        inProgress ? "本次调用正在执行，尚未产生此项内容。" : missingText,
      ),
    );
    return wrap;
  }

  const bar = document.createElement("div");
  bar.className = "sd-payload-bar context-attempt-payload-bar";

  const left = document.createElement("div");
  left.className = "sd-payload-meta";
  const byteLen = new TextEncoder().encode(payload).byteLength;
  const meta = document.createElement("span");
  meta.className = "context-note";
  meta.textContent = payload.length === 0 ? "空字符串（0 B）" : `UTF-8 · ${byteLen.toLocaleString()} B`;
  left.append(meta);
  if (clipped) {
    left.append(createStatusTag("已安全截断", "warn"));
  }

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "setup-secondary sd-btn-compact context-copy-btn";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", () => copyPlainText(payload, copyBtn));

  bar.append(left, copyBtn);
  wrap.append(bar);

  const pre = document.createElement("pre");
  pre.className = "sd-payload-pre context-attempt-pre";
  pre.textContent = payload.length === 0 ? "（模型返回了空字符串：0 B）" : payload;
  wrap.append(pre);

  if (clipped) {
    wrap.append(makeNote(clippedNote, "context-note"));
  }

  return wrap;
}

export function createCollapsiblePayload(
  title: string,
  payload: string | null | undefined,
  options: PayloadPanelOptions = {},
): HTMLElement {
  const disclosure = document.createElement("details");
  disclosure.className = "context-attempt-disclosure";
  const summary = document.createElement("summary");
  summary.textContent = title;
  disclosure.append(summary, createPayloadPanel(payload, options));
  return disclosure;
}

export type KvItem = {
  key: string;
  value: string | HTMLElement;
  mono?: boolean;
  title?: string;
  tone?: "err" | "warn" | "muted";
};

export function createKvGrid(
  items: readonly KvItem[],
  options: { columns?: 1 | 2; extraClass?: string } = {},
): HTMLDListElement {
  const dl = document.createElement("dl");
  const colsClass = options.columns === 2 ? " is-two-col" : "";
  const extra = options.extraClass ? ` ${options.extraClass}` : "";
  dl.className = `sd-kv-grid${colsClass}${extra}`;
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "sd-kv-row";
    const dt = document.createElement("dt");
    dt.textContent = item.key;
    const dd = document.createElement("dd");
    if (item.mono) dd.classList.add("is-mono");
    if (item.tone) dd.dataset.tone = item.tone;
    if (item.title) dd.title = item.title;
    if (typeof item.value === "string") dd.textContent = item.value;
    else dd.append(item.value);
    row.append(dt, dd);
    dl.append(row);
  }
  return dl;
}

export type AttemptTabKey = "detail" | "prompt" | "input" | "output";

export type AttemptExplorerState = {
  selectedId: string | null;
  activeTab: AttemptTabKey;
  statusFilter: string;
  stageFilter: string;
  mobileView: "list" | "detail";
  listScrollTop: number;
  detailScrollTop: number;
};

export function createInitialAttemptExplorerState(): AttemptExplorerState {
  return {
    selectedId: null,
    activeTab: "detail",
    statusFilter: "all",
    stageFilter: "all",
    mobileView: "list",
    listScrollTop: 0,
    detailScrollTop: 0,
  };
}

export type AttemptExplorerError = {
  headline: string;
  code?: string | null;
  kvItems?: readonly KvItem[];
  rawMessage?: string | null;
  note?: string | null;
};

export type AttemptExplorerItem = {
  id: string;
  attemptNumber: number;
  stageKey: string;
  stageText: string;
  subtitleText?: string;
  status: string;
  statusText: string;
  statusTone: StatusTagTone;
  listMetaText: string;
  kvItems: readonly KvItem[];
  errorBlock?: AttemptExplorerError | null;
  promptPayload: {
    text: string | null | undefined;
    loaded?: boolean;
    hasRecorded?: boolean;
    missingText?: string;
  };
  inputPayload: {
    text: string | null | undefined;
    loaded?: boolean;
    hasRecorded?: boolean;
    missingText?: string;
  };
  outputPayload: {
    text: string | null | undefined;
    loaded?: boolean;
    hasRecorded?: boolean;
    missingText?: string;
    clipped?: boolean;
  };
};

export function createAttemptExplorer(config: {
  items: readonly AttemptExplorerItem[];
  state: AttemptExplorerState;
  stageOptions?: ReadonlyArray<{ value: string; label: string }>;
  emptyText?: string;
}): HTMLElement {
  const { items, state, stageOptions = [], emptyText = "当前任务暂无模型调用记录。" } = config;

  const root = document.createElement("div");
  root.className = "sd-attempt-explorer";

  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "sd-empty-note memory-empty-state";
    empty.textContent = emptyText;
    root.append(empty);
    return root;
  }

  // Initialize default selection to newest attempt on first open; never overwrite an existing user/initial selection if still present.
  if (!state.selectedId) {
    state.selectedId = items[0]!.id;
    if (items.length === 1) state.mobileView = "detail";
  }

  root.dataset.mobileView = state.mobileView;

  const leftPane = document.createElement("aside");
  leftPane.className = "sd-attempt-sidebar";
  leftPane.setAttribute("aria-label", "模型调用记录列表");

  const sidebarHead = document.createElement("div");
  sidebarHead.className = "sd-attempt-sidebar-head";
  const countTitle = document.createElement("strong");
  countTitle.className = "sd-attempt-count";
  sidebarHead.append(countTitle);

  const distinctStatuses = new Set(items.map(i => i.status));
  const distinctStages = new Set(items.map(i => i.stageKey));
  const showStatusFilter = items.length > 2 && distinctStatuses.size > 1;
  const showStageFilter = stageOptions.length > 1 && distinctStages.size > 1;

  const makeOption = (lbl: string, val: string): HTMLOptionElement => {
    const opt = document.createElement("option");
    opt.textContent = lbl;
    opt.value = val;
    return opt;
  };

  if (showStatusFilter || showStageFilter) {
    const filterRow = document.createElement("div");
    filterRow.className = "sd-attempt-filters";

    if (showStatusFilter) {
      const statusSel = document.createElement("select");
      statusSel.className = "sd-attempt-filter-select";
      statusSel.setAttribute("aria-label", "按调用状态筛选");
      const statusChoices: Array<[string, string]> = [["all", "全部状态"]];
      if (distinctStatuses.has("failed")) statusChoices.push(["failed", "失败"]);
      if (distinctStatuses.has("processing")) statusChoices.push(["processing", "执行中"]);
      if (distinctStatuses.has("done")) statusChoices.push(["done", "已完成"]);
      if (distinctStatuses.has("cancelled")) statusChoices.push(["cancelled", "已取消"]);
      for (const [val, lbl] of statusChoices) {
        statusSel.append(makeOption(lbl, val));
      }
      if (!statusChoices.some(([v]) => v === state.statusFilter)) state.statusFilter = "all";
      statusSel.value = state.statusFilter;
      statusSel.addEventListener("change", () => {
        state.statusFilter = statusSel.value;
        state.listScrollTop = 0;
        renderExplorer();
      });
      filterRow.append(statusSel);
    }

    if (showStageFilter) {
      const stageSel = document.createElement("select");
      stageSel.className = "sd-attempt-filter-select";
      stageSel.setAttribute("aria-label", "按执行阶段筛选");
      stageSel.append(makeOption("全部阶段", "all"));
      for (const opt of stageOptions) {
        stageSel.append(makeOption(opt.label, opt.value));
      }
      if (state.stageFilter !== "all" && !stageOptions.some(o => o.value === state.stageFilter)) {
        state.stageFilter = "all";
      }
      stageSel.value = state.stageFilter;
      stageSel.addEventListener("change", () => {
        state.stageFilter = stageSel.value;
        state.listScrollTop = 0;
        renderExplorer();
      });
      filterRow.append(stageSel);
    }

    sidebarHead.append(filterRow);
  }

  const listEl = document.createElement("div");
  listEl.className = "sd-attempt-list";
  listEl.addEventListener("scroll", () => {
    state.listScrollTop = listEl.scrollTop;
  });

  leftPane.append(sidebarHead, listEl);

  const rightPane = document.createElement("section");
  rightPane.className = "sd-attempt-detail";
  rightPane.setAttribute("aria-label", "当前选中调用详情");

  root.append(leftPane, rightPane);

  function filteredItems(): AttemptExplorerItem[] {
    return items.filter(item => {
      if (state.statusFilter !== "all" && item.status !== state.statusFilter) return false;
      if (state.stageFilter !== "all" && item.stageKey !== state.stageFilter) return false;
      return true;
    });
  }

  function renderRightDetail(active: AttemptExplorerItem | undefined, visibleCount: number): void {
    const prevScroll = state.detailScrollTop;
    rightPane.replaceChildren();

    if (items.length > 1) {
      const backBar = document.createElement("div");
      backBar.className = "sd-attempt-mobile-bar";
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "context-text-btn sd-mobile-back-btn";
      backBtn.textContent = `← 返回调用记录列表（${visibleCount}）`;
      backBtn.addEventListener("click", () => {
        state.mobileView = "list";
        root.dataset.mobileView = "list";
      });
      backBar.append(backBtn);
      rightPane.append(backBar);
    }

    if (!active) {
      const emptyFilter = document.createElement("div");
      emptyFilter.className = "sd-attempt-empty-filter";
      const msg = document.createElement("p");
      msg.className = "context-note";
      msg.textContent = "当前筛选条件下没有匹配的调用记录。";
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "setup-secondary sd-btn-compact";
      resetBtn.textContent = "显示全部调用";
      resetBtn.addEventListener("click", () => {
        state.statusFilter = "all";
        state.stageFilter = "all";
        renderExplorer();
      });
      emptyFilter.append(msg, resetBtn);
      rightPane.append(emptyFilter);
      return;
    }

    const head = document.createElement("header");
    head.className = "sd-attempt-detail-head";
    const headLeft = document.createElement("div");
    headLeft.className = "sd-attempt-detail-title";
    const h3 = document.createElement("h3");
    h3.textContent = `#${active.attemptNumber} · ${active.stageText}`;
    headLeft.append(h3);
    if (active.subtitleText) {
      const sub = document.createElement("span");
      sub.className = "sd-attempt-detail-sub";
      sub.textContent = active.subtitleText;
      headLeft.append(sub);
    }
    head.append(headLeft, createStatusTag(active.statusText, active.statusTone));

    const tabs: Array<{ key: AttemptTabKey; label: string }> = [
      { key: "detail", label: "详情" },
      { key: "prompt", label: "提示词" },
      { key: "input", label: "输入" },
      { key: "output", label: "输出" },
    ];

    const tabBar = document.createElement("div");
    tabBar.className = "sd-diag-tabs";
    tabBar.setAttribute("role", "tablist");
    tabBar.setAttribute("aria-label", "调用详情视图");

    const tabButtons = tabs.map((tab, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sd-diag-tab";
      btn.setAttribute("data-attempt-tab", tab.key);
      btn.setAttribute("role", "tab");
      const selected = state.activeTab === tab.key;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      btn.textContent = tab.label;
      btn.addEventListener("click", () => {
        if (state.activeTab === tab.key) return;
        state.activeTab = tab.key;
        state.detailScrollTop = 0;
        renderRightDetail(active, visibleCount);
      });
      btn.addEventListener("keydown", (ev: KeyboardEvent) => {
        const map: Record<string, number> = {
          ArrowLeft: (idx + tabs.length - 1) % tabs.length,
          ArrowRight: (idx + 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        };
        const nextIdx = map[ev.key];
        if (nextIdx === undefined) return;
        ev.preventDefault();
        state.activeTab = tabs[nextIdx]!.key;
        state.detailScrollTop = 0;
        renderRightDetail(active, visibleCount);
        rightPane.querySelector<HTMLButtonElement>(`[data-attempt-tab="${state.activeTab}"]`)?.focus();
      });
      return btn;
    });
    tabBar.append(...tabButtons);

    const body = document.createElement("div");
    body.className = "sd-attempt-detail-body";
    body.setAttribute("role", "tabpanel");
    body.addEventListener("scroll", () => {
      state.detailScrollTop = body.scrollTop;
    });

    const inProgress = active.status === "processing" || active.status === "pending";

    if (state.activeTab === "detail") {
      body.append(createKvGrid(active.kvItems, { columns: 2 }));

      if (active.errorBlock) {
        const err = active.errorBlock;
        const errBox = document.createElement("section");
        errBox.className = "sd-diag-error-box";
        errBox.setAttribute("aria-label", "异常详情");

        const errHead = document.createElement("div");
        errHead.className = "sd-diag-error-head";
        const strong = document.createElement("strong");
        strong.textContent = err.headline;
        errHead.append(strong);
        if (err.code) {
          const codeEl = document.createElement("code");
          codeEl.className = "sd-diag-error-code";
          codeEl.textContent = err.code;
          errHead.append(codeEl);
        }
        errBox.append(errHead);

        if (err.kvItems && err.kvItems.length > 0) {
          errBox.append(createKvGrid(err.kvItems, { columns: 2, extraClass: "is-compact" }));
        }

        if (err.rawMessage) {
          const rawPre = document.createElement("pre");
          rawPre.className = "sd-diag-error-message";
          rawPre.textContent = err.rawMessage;
          errBox.append(rawPre);
        }

        if (err.note) {
          const noteP = document.createElement("p");
          noteP.className = "sd-diag-error-note";
          noteP.textContent = err.note;
          errBox.append(noteP);
        }

        body.append(errBox);
      }
    } else if (state.activeTab === "prompt") {
      body.append(
        createPayloadPanel(active.promptPayload.text, {
          payloadsLoaded: active.promptPayload.loaded ?? true,
          inProgress,
          hasRecorded: active.promptPayload.hasRecorded,
          missingText: active.promptPayload.missingText ?? "本次执行未记录提示词。",
        }),
      );
    } else if (state.activeTab === "input") {
      body.append(
        createPayloadPanel(active.inputPayload.text, {
          payloadsLoaded: active.inputPayload.loaded ?? true,
          inProgress,
          hasRecorded: active.inputPayload.hasRecorded,
          missingText: active.inputPayload.missingText ?? "本次执行未记录模型实际输入。",
        }),
      );
    } else {
      body.append(
        createPayloadPanel(active.outputPayload.text, {
          payloadsLoaded: active.outputPayload.loaded ?? true,
          inProgress,
          hasRecorded: active.outputPayload.hasRecorded,
          missingText:
            active.outputPayload.missingText ??
            (active.status === "failed"
              ? "本次调用在返回有效输出前失败，未产生模型输出。"
              : "本次执行未记录模型输出。"),
          clipped: active.outputPayload.clipped,
        }),
      );
    }

    rightPane.append(head, tabBar, body);
    body.scrollTop = prevScroll;
  }

  function renderExplorer(): void {
    const visible = filteredItems();
    const isFiltered = state.statusFilter !== "all" || state.stageFilter !== "all";
    countTitle.textContent = isFiltered
      ? `调用记录 ${visible.length} / ${items.length}`
      : `调用记录 ${items.length}`;

    // Keep state.selectedId untouched if it exists in visible; otherwise display visible[0] without clobbering user's pinned id if items just filtered temporarily
    const active = visible.find(i => i.id === state.selectedId) ?? visible[0];

    const savedListScroll = state.listScrollTop;
    listEl.replaceChildren();

    const buttons: HTMLButtonElement[] = [];
    visible.forEach((item, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sd-attempt-item";
      btn.setAttribute("data-attempt-id", item.id);
      btn.setAttribute("data-attempt-number", String(item.attemptNumber));
      const isSelected = active?.id === item.id;
      if (isSelected) {
        btn.classList.add("is-selected");
        btn.setAttribute("aria-current", "true");
      }

      const topRow = document.createElement("span");
      topRow.className = "sd-attempt-item-top";
      const num = document.createElement("strong");
      num.className = "sd-attempt-item-num";
      num.textContent = `#${item.attemptNumber}`;
      topRow.append(num, createStatusTag(item.statusText, item.statusTone));

      const bottomRow = document.createElement("span");
      bottomRow.className = "sd-attempt-item-sub";
      const stageSpan = document.createElement("span");
      stageSpan.className = "sd-attempt-item-stage";
      stageSpan.textContent = item.subtitleText ? `${item.stageText} · ${item.subtitleText}` : item.stageText;
      const metaSpan = document.createElement("span");
      metaSpan.className = "sd-attempt-item-meta";
      metaSpan.textContent = item.listMetaText;
      bottomRow.append(stageSpan, metaSpan);

      btn.append(topRow, bottomRow);

      btn.addEventListener("click", () => {
        const changed = state.selectedId !== item.id;
        state.selectedId = item.id;
        state.mobileView = "detail";
        root.dataset.mobileView = "detail";
        if (changed) state.detailScrollTop = 0;
        renderExplorer();
      });

      btn.addEventListener("keydown", (ev: KeyboardEvent) => {
        const navMap: Record<string, number> = {
          ArrowDown: Math.min(visible.length - 1, index + 1),
          ArrowUp: Math.max(0, index - 1),
          Home: 0,
          End: visible.length - 1,
        };
        const targetIdx = navMap[ev.key];
        if (targetIdx === undefined) return;
        ev.preventDefault();
        const nextItem = visible[targetIdx];
        if (!nextItem) return;
        state.selectedId = nextItem.id;
        state.detailScrollTop = 0;
        renderExplorer();
        listEl.querySelector<HTMLButtonElement>(`[data-attempt-id="${nextItem.id}"]`)?.focus();
      });

      buttons.push(btn);
      listEl.append(btn);
    });

    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "sd-attempt-list-empty context-note";
      empty.textContent = "无匹配记录";
      listEl.append(empty);
    }

    listEl.scrollTop = savedListScroll;
    renderRightDetail(active, visible.length);
  }

  renderExplorer();
  return root;
}
