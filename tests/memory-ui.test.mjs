import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { initializeMemoryUI } from "../apps/web/dist/memory-ui.js";
import { closeRouteModals } from "../apps/web/dist/modal-ui.js";

function createMemoryFixture(t, respond) {
  const ids = new Map();
  const animations = [];

  class DomElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this._id = "";
      this.children = [];
      this.parent = null;
      this.listeners = new Map();
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.open = false;
      this.value = "";
      this.checked = false;
      this._text = "";
      this.ownerDocument = null;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(" ");
        },
        contains: name => this.className.split(/\s+/).filter(Boolean).includes(name),
      };
    }

    get id() {
      return this._id;
    }

    set id(value) {
      this._id = String(value ?? "");
      if (this._id) ids.set(this._id, this);
    }

    get parentElement() {
      return this.parent;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === docRoot) return true;
        cur = cur.parent;
      }
      return false;
    }

    get selectedOptions() {
      if (this.tagName !== "SELECT") return [];
      const options = this.children.filter(c => c.tagName === "OPTION");
      const match = options.find(o => o.value === this.value) ?? options[0];
      return match ? [match] : [];
    }

    set textContent(value) {
      this._text = String(value ?? "");
      for (const child of this.children) child.parent = null;
      this.children = [];
    }

    get textContent() {
      return this._text + this.children.map(child => child.textContent).join("");
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") this.id = String(v);
      if (k === "class") this.className = String(v);
      if (k === "value") this.value = String(v);
      if (k === "hidden") this.hidden = true;
      if (k === "disabled") this.disabled = true;
      if (k === "checked") this.checked = true;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }

    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }

    removeAttribute(k) {
      this.attributes.delete(k);
    }

    append(...items) {
      for (const item of items) {
        if (item && typeof item === "object") {
          item.parent = this;
          item.ownerDocument ??= documentObj;
        }
        this.children.push(item);
      }
    }

    replaceChildren(...items) {
      for (const child of this.children) {
        if (child && typeof child === "object") child.parent = null;
      }
      this._text = "";
      this.children = [];
      this.append(...items);
    }

    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }

    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    dispatch(type, extra = {}) {
      let defaultPrevented = false;
      const event = {
        type,
        target: extra.target ?? this,
        isComposing: false,
        preventDefault() {
          defaultPrevented = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        ...extra,
      };
      for (const fn of this.listeners.get(type) ?? []) fn(event);
      return event;
    }

    click() {
      if (this.disabled || this.hidden) return;
      let stopped = false;
      const event = {
        type: "click",
        target: this,
        preventDefault() {},
        stopPropagation() {
          stopped = true;
        },
      };
      for (let cur = this; cur && !stopped; cur = cur.parent) {
        for (const fn of cur.listeners.get("click") ?? []) fn(event);
      }
      if (!stopped) {
        for (const fn of docListeners.get("click") ?? []) fn(event);
      }
    }

    focus() {
      documentObj.activeElement = this;
    }

    reset() {
      for (const input of this.querySelectorAll("input")) {
        input.checked = input.attributes.has("checked");
        input.value = input.attributes.get("value") ?? "";
      }
      for (const textarea of this.querySelectorAll("textarea")) {
        textarea.value = "";
      }
    }

    getBoundingClientRect() {
      if (this.classList.contains("inline-notice-content")) {
        const len = this.textContent.length;
        const height = len === 0 ? 0 : 36 + Math.floor(len / 28) * 18;
        return { left: 0, top: 0, right: 400, bottom: height, width: 400, height };
      }
      const parsed = Number.parseFloat(String(this.style.height ?? "0"));
      const height = Number.isFinite(parsed) ? parsed : 0;
      return { left: 0, top: 0, right: 400, bottom: height, width: 400, height };
    }

    animate(keyframes, options) {
      const record = {
        target: this,
        keyframes,
        options,
        canceled: false,
        onfinish: null,
        cancel() {
          this.canceled = true;
        },
        finish() {
          if (!this.canceled && typeof this.onfinish === "function") this.onfinish();
        },
      };
      animations.push(record);
      return record;
    }

    matches(selector) {
      if (selector === "button[type=submit]") {
        return this.tagName === "BUTTON" && this.getAttribute("type") === "submit";
      }
      if (selector === "[data-memory-open]") return this.dataset.memoryOpen !== undefined;
      if (selector === "[data-memory-close]") return this.dataset.memoryClose !== undefined;
      if (selector === "[data-memory-filter]") return this.dataset.memoryFilter !== undefined;
      if (selector === "[role=status]") return this.getAttribute("role") === "status";
      const attrMatch = /^\[([a-z0-9_-]+)="([^"]*)"\]$/i.exec(selector);
      if (attrMatch) return this.getAttribute(attrMatch[1]) === attrMatch[2];
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
      return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector) {
      const results = [];
      const visit = node => {
        for (const child of node.children ?? []) {
          if (child.matches?.(selector)) results.push(child);
          visit(child);
        }
      };
      visit(this);
      return results;
    }

    closest(selector) {
      for (let cur = this; cur; cur = cur.parent) {
        if (cur.matches?.(selector)) return cur;
      }
      return null;
    }

    showModal() {
      this.open = true;
    }

    close() {
      this.open = false;
      this.dispatch("close");
    }
  }

  class DomOption extends DomElement {
    constructor(text = "", value = "") {
      super("option");
      this.text = String(text);
      this.textContent = String(text);
      this.value = String(value);
    }
  }

  const docListeners = new Map();
  const docRoot = new DomElement("body");
  const documentObj = {
    activeElement: null,
    getElementById: id => ids.get(id) ?? null,
    createElement: tag => {
      const node = new DomElement(tag);
      node.ownerDocument = documentObj;
      return node;
    },
    querySelector: selector => docRoot.querySelector(selector),
    querySelectorAll: selector => docRoot.querySelectorAll(selector),
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  docRoot.ownerDocument = documentObj;

  function parseHtmlInto(html, rootContainer) {
    const voidTags = new Set(["input", "br", "hr", "img", "meta", "link", "path"]);
    const stack = [rootContainer];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-z0-9]+)>|<([a-z0-9]+)\b([^>]*?)(\/?)>|([^<]+)/gi;
    for (const m of html.matchAll(tokenRe)) {
      if (m[0].startsWith("<!--")) continue;
      if (m[1]) {
        const closeTag = m[1].toUpperCase();
        while (stack.length > 1 && stack.at(-1).tagName !== closeTag) stack.pop();
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        const attrs = m[3] ?? "";
        const selfClose = Boolean(m[4]) || voidTags.has(tag);
        const el = documentObj.createElement(tag);
        for (const attr of attrs.matchAll(/([a-z0-9_-]+)(?:="([^"]*)")?/gi)) {
          el.setAttribute(attr[1], attr[2] ?? "");
        }
        stack.at(-1).append(el);
        if (!selfClose) stack.push(el);
      } else if (m[5] && m[5].trim()) {
        stack.at(-1)._text += m[5];
      }
    }
  }

  const indexHtml = readFileSync(new URL("../apps/web/src/index.html", import.meta.url), "utf8");
  const headerSlice = /<div id="memory-header-actions"[\s\S]*?<\/div>/.exec(indexHtml)?.[0];
  const pageSlice = /<section class="nav-page content-section context-page memory-page"[\s\S]*?<\/section>\s*(?=<section class="nav-page content-section people-page")/.exec(
    indexHtml,
  )?.[0];
  assert.ok(headerSlice && pageSlice, "memory markup must exist in index.html");
  parseHtmlInto(headerSlice + pageSlice, docRoot);

  const locationObj = { hash: "#/model/memory" };
  const windowListeners = new Map();
  const windowObj = {
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    matchMedia: () => ({ matches: false }),
  };

  const calls = [];
  const fetchFn = async (input, options = {}) => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url, options });
    let result;
    if (url.pathname === "/api/v1/memory/entries") {
      const data = await respond(new URL("/api/v1/memory", url), options);
      const status = url.searchParams.get("status");
      const kind = url.searchParams.get("kind");
      const query = url.searchParams.get("q") || "";
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      const filtered = (data.entries ?? []).filter(entry =>
        (status === "all" || (status === "active") === (entry.status === "active")) &&
        (!kind || (entry.kind ?? "unclassified") === kind) && entry.content.includes(query));
      result = { items: filtered.slice(offset, offset + limit), total: filtered.length, offset, limit };
    } else if (url.pathname === "/api/v1/memory/consolidation") {
      result = { settings: { autoConsolidate: false, consolidationIntervalHours: 168 }, nextAt: null, current: null, cycles: [] };
    } else {
      result = await respond(url, options);
    }
    if (result instanceof Response) return result;
    const { status = 200, body = result } =
      result && typeof result === "object" && "status" in result && "body" in result ? result : { status: 200, body: result };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };

  const overrides = {
    Element: DomElement,
    Option: DomOption,
    document: documentObj,
    window: windowObj,
    location: locationObj,
    fetch: fetchFn,
    getComputedStyle: el => ({
      opacity: el.style.opacity || "1",
      overflowX: "visible",
      overflowY: "visible",
      direction: "ltr",
    }),
    requestAnimationFrame: undefined,
    cancelAnimationFrame: undefined,
    ResizeObserver: undefined,
  };
  const previous = Object.fromEntries(
    Object.keys(overrides).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  t.after(() => {
    locationObj.hash = "#/overview/status";
    for (const fn of windowListeners.get("hashchange") ?? []) fn();
    closeRouteModals();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  initializeMemoryUI();

  return {
    ids,
    docRoot,
    calls,
    animations,
    location: locationObj,
    fireHashChange() {
      for (const fn of windowListeners.get("hashchange") ?? []) fn();
    },
  };
}

function makeIndexStatus(overrides = {}) {
  return {
    enabled: true,
    modelId: "synthetic-embed-v1",
    dimensions: 256,
    total: 4,
    indexed: 4,
    pending: 0,
    failed: 0,
    state: "ready",
    lastError: null,
    retryAt: null,
    lastDurationMs: 12,
    ...overrides,
  };
}

function makeOverview(indexOverrides = {}) {
  return {
    configured: true,
    settings: {
      autoReflect: true,
      intervalHours: 72,
      modelId: "mock-reflect",
      prompt: "",
      stream: true,
      inputBudgetBytes: 32000,
      maxOutputTokens: 3000,
      loadBudgetBytes: 12000,
      semanticEnabled: true,
      candidateLimit: 12,
      minimumSimilarity: 0.35,
      queryBudgetBytes: 1600,
      reflectionCandidateBudgetBytes: 10000,
    },
    runtime: {
      activeEntryCount: 4,
      linkedPersonCount: 1,
      activeImpressionCount: 1,
      lastProcessedSequence: 10,
      maxSequence: 10,
      pendingMessageCount: 0,
      lastReflectedAt: "2026-12-01T00:00:00.000Z",
      nextReflectionAt: "2026-12-04T00:00:00.000Z",
      service: { state: "idle", category: "", failures: 0, retryAt: null },
    },
    loadStatus: {
      state: "loaded",
      totalBytes: 512,
      loadedBytes: 512,
      budgetBytes: 12000,
      entryCount: 4,
      impressionCount: 1,
      pressureRatio: 4,
      warning: null,
    },
    memoryOverview: { status: "empty", content: null, updatedAt: null },
    index: makeIndexStatus(indexOverrides),
    entries: [],
    cycles: [],
  };
}

const flush = async (turns = 3) => {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
};

const noticeText = region => region.querySelector("[role=status]")?.textContent ?? "";

test("rebuild index uses modalNotice with 10s auto-dismiss, layout stretch animation, and persistent error feedback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let rebuildMode = "ok";

  const ui = createMemoryFixture(t, url => {
    if (url.pathname === "/api/v1/memory") return makeOverview();
    if (url.pathname === "/api/v1/memory/index/rebuild") {
      if (rebuildMode === "error") {
        return {
          status: 409,
          body: { error: "EMBEDDING_NOT_CONFIGURED", message: "请先在模型配置启用 Embedding，并在记忆设置开启语义检索。" },
        };
      }
      return {
        status: 202,
        body: { index: makeIndexStatus({ state: "building", indexed: 0, pending: 4 }) },
      };
    }
    if (url.pathname === "/api/v1/memory/index") {
      return { index: makeIndexStatus() };
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  const openSettingsBtn = ui.docRoot.querySelector('[data-memory-open="memory-settings-dialog"]');
  const settingsDialog = ui.ids.get("memory-settings-dialog");
  const settingsHost = settingsDialog.querySelector(".context-dialog-feedback");
  const pageFeedback = ui.ids.get("memory-feedback");
  const rebuildBtn = ui.ids.get("memory-rebuild-index");

  assert.equal(rebuildBtn.disabled, false);
  openSettingsBtn.click();
  assert.equal(settingsDialog.open, true);
  assert.equal(settingsHost.style.height, "0px");

  // 1. Success notice stretches layout with animation, stays local to dialog, and auto-dismisses after 10s.
  ui.animations.length = 0;
  rebuildBtn.click();
  await flush();

  assert.equal(rebuildBtn.disabled, false);
  assert.equal(settingsHost.dataset.tone, "ok");
  assert.match(settingsHost.textContent, /已安排后台重建语义索引。/);
  assert.doesNotMatch(pageFeedback.textContent, /已安排后台重建语义索引。/);
  assert.notEqual(settingsHost.style.height, "0px");
  assert.equal(settingsHost.style.opacity, "1");
  const dismissBtn = settingsHost.querySelector(".inline-notice-close");
  assert.equal(dismissBtn.hidden, false);
  assert.ok(ui.animations.length >= 1, "expected Web Animations height stretch");
  assert.equal(ui.animations[0].options.duration, 240);

  t.mock.timers.tick(9_999);
  assert.match(settingsHost.textContent, /已安排后台重建语义索引。/);
  assert.notEqual(settingsHost.style.height, "0px");

  t.mock.timers.tick(1);
  assert.equal(settingsHost.style.height, "0px");
  assert.equal(settingsHost.style.opacity, "0");
  ui.animations.at(-1).finish();
  assert.doesNotMatch(settingsHost.textContent, /已安排后台重建语义索引。/);
  assert.equal(settingsHost.dataset.tone, undefined);

  // 2. Failure notice uses error tone, hides temporary close button, and persists past 10s.
  rebuildMode = "error";
  rebuildBtn.click();
  await flush();

  assert.equal(rebuildBtn.disabled, false);
  assert.equal(settingsHost.dataset.tone, "error");
  assert.match(settingsHost.textContent, /请先在模型配置启用 Embedding/);
  assert.equal(dismissBtn.hidden, true);
  assert.notEqual(settingsHost.style.height, "0px");

  t.mock.timers.tick(20_000);
  assert.equal(settingsHost.dataset.tone, "error");
  assert.match(settingsHost.textContent, /请先在模型配置启用 Embedding/);
});

test("closing or reopening settings modal isolates stale rebuild requests and recovers rebuild button across refresh states", async t => {
  let overviewEnabled = true;
  const pendingRebuilds = [];

  const ui = createMemoryFixture(t, url => {
    if (url.pathname === "/api/v1/memory") {
      return makeOverview({ enabled: overviewEnabled, state: overviewEnabled ? "ready" : "disabled" });
    }
    if (url.pathname === "/api/v1/memory/index/rebuild") {
      return new Promise(resolve => {
        pendingRebuilds.push(resolve);
      });
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  const openSettingsBtn = ui.docRoot.querySelector('[data-memory-open="memory-settings-dialog"]');
  const closeSettingsBtn = ui.ids.get("memory-settings-dialog").querySelector("[data-memory-close]");
  const settingsDialog = ui.ids.get("memory-settings-dialog");
  const settingsHost = settingsDialog.querySelector(".context-dialog-feedback");
  const rebuildBtn = ui.ids.get("memory-rebuild-index");
  const refreshBtn = ui.ids.get("memory-refresh");

  openSettingsBtn.click();
  assert.equal(settingsDialog.open, true);
  assert.equal(rebuildBtn.disabled, false);

  // Trigger rebuild #1; button disables immediately and stays disabled even if refresh runs mid-flight.
  rebuildBtn.click();
  assert.equal(rebuildBtn.disabled, true);
  assert.match(settingsHost.textContent, /正在提交重建请求/);
  assert.equal(pendingRebuilds.length, 1);

  refreshBtn.click();
  await flush();
  assert.equal(rebuildBtn.disabled, true, "button must remain disabled while rebuild request is in flight");

  // Close and reopen modal before rebuild #1 resolves.
  closeSettingsBtn.click();
  assert.equal(settingsDialog.open, false);
  assert.equal(noticeText(settingsHost), "");

  openSettingsBtn.click();
  assert.equal(settingsDialog.open, true);
  assert.equal(noticeText(settingsHost), "");
  assert.equal(rebuildBtn.disabled, true);

  // Stale rebuild #1 resolves with success: must NOT pollute new modal's notice, and button must recover.
  pendingRebuilds.shift()({
    status: 202,
    body: { index: makeIndexStatus({ state: "ready", pending: 0 }) },
  });
  await flush();

  assert.equal(noticeText(settingsHost), "");
  assert.equal(settingsHost.dataset.tone, undefined);
  assert.equal(rebuildBtn.disabled, false);

  // Trigger rebuild #2, close and reopen, then stale rebuild #2 fails: must NOT pollute new modal's notice.
  rebuildBtn.click();
  assert.equal(rebuildBtn.disabled, true);
  closeSettingsBtn.click();
  openSettingsBtn.click();
  assert.equal(noticeText(settingsHost), "");

  pendingRebuilds.shift()({
    status: 500,
    body: { error: "MEMORY_UNAVAILABLE", message: "后台索引暂不可用" },
  });
  await flush();

  assert.equal(noticeText(settingsHost), "");
  assert.equal(settingsHost.dataset.tone, undefined);
  assert.equal(rebuildBtn.disabled, false);

  // Status refresh disabling index disables button; re-enabling index restores button.
  overviewEnabled = false;
  refreshBtn.click();
  await flush();
  assert.equal(rebuildBtn.disabled, true);

  overviewEnabled = true;
  refreshBtn.click();
  await flush();
  assert.equal(rebuildBtn.disabled, false);
});

test("retrieval test dialog uses openModal and modalNotice with persistent summary, session isolation, and route cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let delayedRetrieval;

  const ui = createMemoryFixture(t, url => {
    if (url.pathname === "/api/v1/memory") return makeOverview();
    if (url.pathname === "/api/v1/control-session") return { token: "tok-1" };
    if (url.pathname === "/api/v1/people") return { items: [], offset: 0, hasMore: false };
    if (url.pathname === "/api/v1/memory/retrieval-test") {
      if (delayedRetrieval) return delayedRetrieval;
      return {
        query: "长期记忆方案",
        xml: "<memory/>",
        summary: {
          strategy: "hybrid",
          embeddingCalled: true,
          modelId: "synthetic-embed-v1",
          embeddingDurationMs: 5,
          durationMs: 9,
          fallbackReason: null,
        },
        candidates: [],
      };
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  const openRetrievalBtn = ui.docRoot.querySelector('[data-memory-open="memory-retrieval-dialog"]');
  const closeRetrievalBtn = ui.ids.get("memory-retrieval-dialog").querySelector("[data-memory-close]");
  const retrievalDialog = ui.ids.get("memory-retrieval-dialog");
  const retrievalFeedback = ui.ids.get("memory-retrieval-feedback");
  const retrievalForm = ui.ids.get("memory-retrieval-form");
  const retrievalQuery = ui.ids.get("memory-retrieval-query");

  openRetrievalBtn.click();
  await flush();
  assert.equal(retrievalDialog.open, true);

  // Empty query shows error notice via modalNotice
  retrievalQuery.value = "   ";
  retrievalForm.dispatch("submit");
  assert.equal(retrievalFeedback.dataset.tone, "error");
  assert.match(retrievalFeedback.textContent, /请输入查询文本。/);

  // Valid retrieval test shows summary that stays visible past 10s
  retrievalQuery.value = "长期记忆方案";
  retrievalForm.dispatch("submit");
  await flush();

  assert.equal(retrievalFeedback.dataset.tone, "info");
  assert.match(retrievalFeedback.textContent, /混合检索 · 共 9 ms · Embedding synthetic-embed-v1 · 5 ms/);

  t.mock.timers.tick(15_000);
  assert.match(retrievalFeedback.textContent, /混合检索 · 共 9 ms/);

  // Closing and reopening retrieval dialog isolates stale async completion
  let resolveDelayed;
  delayedRetrieval = new Promise(resolve => {
    resolveDelayed = resolve;
  });
  retrievalQuery.value = "过期检索";
  retrievalForm.dispatch("submit");
  assert.match(retrievalFeedback.textContent, /正在检索…/);
  closeRetrievalBtn.click();
  openRetrievalBtn.click();
  await flush();
  assert.equal(noticeText(retrievalFeedback), "");
  resolveDelayed({
    status: 500,
    body: { error: "MEMORY_UNAVAILABLE", message: "过期检索异常" },
  });
  await flush();
  assert.equal(noticeText(retrievalFeedback), "");
  delayedRetrieval = null;

  // Route modal cleanup closes retrieval dialog and resets notice because openModal registered it
  closeRouteModals();
  assert.equal(retrievalDialog.open, false);
  assert.equal(noticeText(retrievalFeedback), "");
  assert.equal(retrievalFeedback.dataset.tone, undefined);
});

test("semantic index, retrieval diagnostics, and reflection cycle detail render structured errors and legacy notices", async t => {
  const retryAtIso = "2026-12-03T12:15:00.000Z";
  let overviewPayload = {
    ...makeOverview({
      enabled: true,
      providerId: "custom",
      modelId: "@cf/baai/bge-m3",
      dimensions: null,
      total: 3,
      indexed: 0,
      pending: 1,
      failed: 2,
      state: "degraded",
      lastError: "UPSTREAM_BAD_REQUEST",
      retryAt: Date.parse(retryAtIso),
      lastDurationMs: 142,
      availability: {
        searchable: false,
        code: "index_build_failed",
        providerState: "enabled",
        providerId: "custom",
        modelId: "@cf/baai/bge-m3",
        total: 3,
        indexed: 0,
        pending: 1,
        failed: 2,
        dimensions: null,
        expectedDimensions: 512,
      },
      lastDiagnostic: {
        stage: "background_index",
        providerId: "custom",
        modelId: "@cf/baai/bge-m3",
        category: "UPSTREAM_BAD_REQUEST",
        httpStatus: 400,
        providerCode: "5006",
        providerType: "invalid_request_error",
        providerMessage: "Model @cf/baai/bge-m3 does not support matryoshka representation",
        durationMs: 142,
        attempts: 2,
        retryAt: retryAtIso,
        recordedAt: "2026-12-03T12:10:00.000Z",
      },
      lastSearchDiagnostic: {
        stage: "realtime_search",
        providerId: "custom",
        modelId: "@cf/baai/bge-m3",
        category: "RATE_LIMITED",
        httpStatus: 429,
        providerCode: "2001",
        providerType: "rate_limit_exceeded",
        providerMessage: "Too many embedding requests",
        durationMs: 88,
        attempts: 1,
        retryAt: "2026-12-03T12:10:30.000Z",
        recordedAt: "2026-12-03T12:10:05.000Z",
      },
    }),
    cycles: [
      {
        id: "cycle-diag-1",
        triggerKind: "scheduled",
        status: "failed",
        startCursor: 1,
        currentCursor: 8,
        targetSequence: 12,
        phase: "overview",
        batchCount: 1,
        updatedImpressions: 1,
        overviewUpdated: false,
        failures: 2,
        error: "UPSTREAM_ERROR",
        attemptCount: 4,
        createdAt: "2026-12-03T11:00:00.000Z",
        startedAt: "2026-12-03T11:00:01.000Z",
        finishedAt: "2026-12-03T11:01:00.000Z",
      },
    ],
  };

  const failedIndex = overviewPayload.index;

  const ui = createMemoryFixture(t, url => {
    if (url.pathname === "/api/v1/memory") return overviewPayload;
    if (url.pathname === "/api/v1/memory/index") return { index: overviewPayload.index };
    if (url.pathname === "/api/v1/control-session") return { token: "tok-diag" };
    if (url.pathname === "/api/v1/people") return { items: [], offset: 0, hasMore: false };
    if (url.pathname === "/api/v1/memory/retrieval-test") {
      return {
        query: "猫",
        xml: "<memory><entries><entry>用户有一只名叫“小白”的猫。</entry></entries></memory>",
        summary: {
          strategy: "fallback",
          embeddingCalled: false,
          modelId: null,
          embeddingDurationMs: 0,
          durationMs: 4,
          fallbackReason: "index_build_failed",
          indexAvailability: failedIndex.availability,
          embeddingDiagnostic: failedIndex.lastDiagnostic,
        },
        candidates: [
          {
            id: "mem-cat",
            version: 1,
            content: "用户有一只名叫“小白”的猫。",
            reasons: ["text"],
            similarity: null,
            rank: 1,
            result: "selected",
          },
        ],
      };
    }
    if (url.pathname === "/api/v1/memory/cycles/cycle-diag-1") {
      return {
        cycle: overviewPayload.cycles[0],
        attempts: [
          {
            id: "att-4",
            attemptNumber: 4,
            stage: "overview",
            targetPerson: null,
            modelId: "gpt-6.2-sol",
            requestStream: false,
            durationMs: 3180,
            status: "failed",
            inputBytes: 6400,
            outputBytes: null,
            promptText: "overview prompt",
            inputText: "<memory-overview-reflection/>",
            rawOutput: null,
            rawOutputClipped: false,
            finishReason: null,
            outputTruncated: false,
            validationError: null,
            errorDiagnostic: {
              source: "upstream",
              category: "TIMEOUT",
              status: 524,
              code: "origin_timeout",
              type: "gateway_error",
              message: "Upstream origin timed out while generating overview",
              networkCategory: "TIMEOUT",
              stream: false,
              modelId: "gpt-6.2-sol",
              durationMs: 3180,
              retryAfterMs: null,
            },
            legacyErrorWithoutDiagnostic: false,
            error: "TIMEOUT",
            startedAt: "2026-12-03T11:00:55.000Z",
            finishedAt: "2026-12-03T11:00:58.000Z",
          },
          {
            id: "att-3",
            attemptNumber: 3,
            stage: "impression",
            targetPerson: { personId: "person-1", displayName: "小白" },
            modelId: "gpt-6.2-sol",
            requestStream: true,
            durationMs: 920,
            status: "failed",
            inputBytes: 4200,
            outputBytes: null,
            promptText: "impression prompt",
            inputText: "<person-impression/>",
            rawOutput: null,
            rawOutputClipped: false,
            finishReason: null,
            outputTruncated: false,
            validationError: null,
            errorDiagnostic: {
              source: "upstream",
              category: "RATE_LIMITED",
              status: 429,
              code: "insufficient_quota",
              type: "tokens",
              message: "Rate limit reached for gpt-6.2-sol",
              networkCategory: null,
              stream: true,
              modelId: "gpt-6.2-sol",
              durationMs: 920,
              retryAfterMs: 5000,
            },
            legacyErrorWithoutDiagnostic: false,
            error: "RATE_LIMITED",
            startedAt: "2026-12-03T11:00:30.000Z",
            finishedAt: "2026-12-03T11:00:31.000Z",
          },
          {
            id: "att-1",
            attemptNumber: 1,
            stage: "synthesize",
            targetPerson: null,
            modelId: "gpt-6.2-sol",
            requestStream: null,
            durationMs: null,
            status: "failed",
            inputBytes: 21070,
            outputBytes: null,
            promptText: "legacy prompt",
            inputText: "<memory-reflection/>",
            rawOutput: null,
            rawOutputClipped: false,
            finishReason: null,
            outputTruncated: false,
            validationError: null,
            errorDiagnostic: null,
            legacyErrorWithoutDiagnostic: true,
            error: "UPSTREAM_ERROR",
            startedAt: "2026-12-01T09:00:00.000Z",
            finishedAt: "2026-12-01T09:00:12.000Z",
          },
        ],
      };
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  // 1. Semantic Index module renders concise error summary on main card and full diagnostics inside Index Detail modal
  assert.equal(ui.ids.get("memory-index-badge").textContent, "构建失败");
  assert.equal(ui.ids.get("memory-index-badge").dataset.tone, "err");
  assert.equal(ui.ids.get("memory-index-indexed").textContent, "0");
  assert.equal(ui.ids.get("memory-index-total").textContent, "3");
  assert.match(ui.ids.get("memory-index-specs").textContent, /@cf\/baai\/bge-m3/);
  assert.match(ui.ids.get("memory-index-specs").textContent, /期望 512/);
  assert.match(ui.ids.get("memory-index-specs").textContent, /142 ms/);

  const indexStatusText = ui.ids.get("memory-index-status").textContent;
  assert.match(indexStatusText, /索引构建失败/);
  assert.match(indexStatusText, /请求参数被服务商拒绝（UPSTREAM_BAD_REQUEST）/);
  assert.match(indexStatusText, /失败 2 条/);

  // Open Index Detail modal to verify Provider, pending/failed counts, and background/realtime diagnostics
  ui.ids.get("memory-index-detail-btn").click();
  await flush();
  assert.equal(ui.ids.get("memory-detail-dialog").open, true);
  const indexDetailText = ui.ids.get("memory-detail-content").textContent;
  assert.match(indexDetailText, /自定义兼容服务 \(custom\)/);
  assert.match(indexDetailText, /待处理数量1/);
  assert.match(indexDetailText, /失败数量2/);
  assert.match(indexDetailText, /后台索引请求异常/);
  assert.match(indexDetailText, /HTTP 状态400/);
  assert.match(indexDetailText, /5006（invalid_request_error）/);
  assert.match(indexDetailText, /does not support matryoshka representation/);
  assert.match(indexDetailText, /142 ms/);
  assert.match(indexDetailText, /已尝试 2 次/);
  assert.match(indexDetailText, /实时检索请求异常/);
  assert.match(indexDetailText, /HTTP 状态429/);
  assert.match(indexDetailText, /Too many embedding requests/);
  ui.ids.get("memory-detail-dialog").querySelector("[data-memory-close]").click();

  // 2. Unauthorized provider state is explicitly distinguished with [未授权] Tag and status text
  overviewPayload = {
    ...overviewPayload,
    index: makeIndexStatus({
      enabled: false,
      providerId: "custom",
      modelId: "@cf/baai/bge-m3",
      dimensions: null,
      total: 3,
      indexed: 0,
      pending: 3,
      failed: 0,
      state: "disabled",
      lastDurationMs: null,
      availability: {
        searchable: false,
        code: "provider_unauthorized",
        providerState: "disabled",
        providerId: "custom",
        modelId: "@cf/baai/bge-m3",
        total: 3,
        indexed: 0,
        pending: 3,
        failed: 0,
        dimensions: null,
        expectedDimensions: null,
      },
      lastDiagnostic: null,
      lastSearchDiagnostic: null,
    }),
  };
  ui.ids.get("memory-refresh").click();
  await flush();
  assert.equal(ui.ids.get("memory-index-badge").textContent, "未授权");
  assert.equal(ui.ids.get("memory-index-badge").dataset.tone, "warn");
  assert.match(ui.ids.get("memory-index-status").textContent, /未启用 · 未授权向 Embedding Provider 发送数据/);

  // 3. Retrieval Test renders structured fallback label and diagnostic disclosure while recalling "猫"
  ui.docRoot.querySelector('[data-memory-open="memory-retrieval-dialog"]').click();
  await flush();
  ui.ids.get("memory-retrieval-query").value = "猫";
  ui.ids.get("memory-retrieval-form").dispatch("submit");
  await flush();

  const retrievalNotice = noticeText(ui.ids.get("memory-retrieval-feedback"));
  assert.match(retrievalNotice, /降级检索/);
  assert.match(retrievalNotice, /未调用 Embedding/);
  assert.match(retrievalNotice, /后台向量索引构建失败/);
  assert.doesNotMatch(retrievalNotice, /index_unavailable/);

  const retrievalResultText = ui.ids.get("memory-retrieval-result").textContent;
  assert.match(retrievalResultText, /向量索引与 Embedding 诊断/);
  assert.match(retrievalResultText, /索引可用性索引构建失败/);
  assert.match(retrievalResultText, /does not support matryoshka representation/);
  assert.match(retrievalResultText, /用户有一只名叫“小白”的猫。/);
  ui.ids.get("memory-retrieval-dialog").querySelector("[data-memory-close]").click();

  // 4. Cycle Detail renders Master-Detail Attempt Explorer across all 3 stages and explicit notice for legacy UPSTREAM_ERROR
  const cycleRow = ui.ids.get("memory-cycles-list").querySelector(".memory-cycle-row");
  assert.match(cycleRow.textContent, /上游模型网关或服务内部错误（UPSTREAM_ERROR）/);
  cycleRow.click();
  await flush();

  const detailRoot = ui.ids.get("memory-detail-content");
  // Default selects newest Attempt #4: Overview stage (non-streaming)
  let detailText = detailRoot.textContent;
  assert.match(detailText, /#4 · 记忆概览/);
  assert.match(detailText, /非流式/);
  assert.match(detailText, /HTTP 状态524/);
  assert.match(detailText, /origin_timeout（gateway_error）/);
  assert.match(detailText, /Upstream origin timed out while generating overview/);
  assert.match(detailText, /3,180 ms/);

  // Select Attempt #3: Impression stage (streaming + retryAfter)
  detailRoot.querySelector('[data-attempt-id="att-3"]').click();
  detailText = detailRoot.textContent;
  assert.match(detailText, /#3 · 人物印象/);
  assert.match(detailText, /目标人物小白/);
  assert.match(detailText, /流式/);
  assert.match(detailText, /HTTP 状态429/);
  assert.match(detailText, /insufficient_quota（tokens）/);
  assert.match(detailText, /建议重试等待5,000 ms/);

  // Select Attempt #1: Synthesize stage (historical pre-M2 UPSTREAM_ERROR without detailed diagnostics)
  detailRoot.querySelector('[data-attempt-id="att-1"]').click();
  detailText = detailRoot.textContent;
  assert.match(detailText, /#1 · 记忆综合/);
  assert.match(detailText, /21,070 B/);
  assert.match(detailText, /历史记录缺少详细诊断信息/);
});

test("memory page hierarchy separates 4 core metrics, parallel index & reflection modules, 3 overview states, entry filters & lossless long-text expand, and preserves in-flight button locks across refreshes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const longContent = `${"星尘在长期协作中持续沉淀跨渠道认知与工程脉络。".repeat(12)}\n末尾关键事实保留标记`;
  let pendingResume = null;
  let pendingReflect = null;
  let pendingSave = null;

  let payload = {
    ...makeOverview({
      enabled: true,
      modelId: "bge-m3",
      dimensions: 1024,
      total: 12,
      indexed: 12,
      pending: 0,
      failed: 0,
      state: "ready",
      lastDurationMs: 58,
      availability: {
        searchable: true,
        code: "ready",
        providerState: "enabled",
        providerId: "shared",
        modelId: "bge-m3",
        total: 12,
        indexed: 12,
        pending: 0,
        failed: 0,
        dimensions: 1024,
        expectedDimensions: null,
      },
    }),
    runtime: {
      activeEntryCount: 12,
      linkedPersonCount: 5,
      activeImpressionCount: 3,
      lastProcessedSequence: 10,
      maxSequence: 56,
      pendingMessageCount: 46,
      lastReflectedAt: "2026-12-05T07:39:00.000Z",
      nextReflectionAt: "2026-12-06T07:39:00.000Z",
      service: { state: "idle", category: "", failures: 0, retryAt: null },
    },
    loadStatus: {
      state: "retrieved",
      totalBytes: 16800,
      loadedBytes: 11800,
      budgetBytes: 12000,
      entryCount: 12,
      impressionCount: 3,
      pressureRatio: 140,
      warning: null,
    },
    memoryOverview: {
      status: "active",
      content: "近期团队围绕统一人物身份与管理端信息层级优化展开协作。",
      updatedAt: "2026-12-05T07:40:00.000Z",
    },
    entries: [
      {
        id: "mem-active-long",
        version: 6,
        content: longContent,
        rawContent: longContent,
        status: "active",
        origin: "user_corrected",
        forgottenBy: null,
        mergedIntoId: null,
        sourceCount: 18,
        people: [{ personId: "p-1", personRef: "人物-1", displayName: "尘柒喵", status: "active" }],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-05T08:00:00.000Z",
      },
      {
        id: "mem-forgotten-1",
        version: 2,
        content: "已逻辑遗忘的旧阶段临时排期。",
        rawContent: "已逻辑遗忘的旧阶段临时排期。",
        status: "forgotten",
        origin: "reflection",
        forgottenBy: "user",
        mergedIntoId: null,
        sourceCount: 2,
        people: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T08:00:00.000Z",
      },
      {
        id: "mem-invalid-1",
        version: 1,
        content: "因人物拆分而失效的混合来源记忆。",
        rawContent: "因人物拆分而失效的混合来源记忆。",
        status: "invalid",
        origin: "reflection",
        forgottenBy: null,
        mergedIntoId: null,
        sourceCount: 3,
        people: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T08:00:00.000Z",
      },
    ],
    cycles: [],
  };

  const ui = createMemoryFixture(t, url => {
    if (url.pathname === "/api/v1/memory") return payload;
    if (url.pathname === "/api/v1/memory/index") return { index: payload.index };
    if (url.pathname === "/api/v1/memory/service/resume") {
      return new Promise(resolve => {
        pendingResume = resolve;
      });
    }
    if (url.pathname === "/api/v1/memory/reflect") {
      return new Promise(resolve => {
        pendingReflect = resolve;
      });
    }
    if (url.pathname === "/api/v1/memory/settings") {
      return new Promise(resolve => {
        pendingSave = resolve;
      });
    }
    if (url.pathname === "/api/v1/memory/entries/mem-active-long") {
      return {
        entry: payload.entries[0],
        versions: [
          {
            version: 6,
            content: longContent,
            status: "active",
            actor: "user",
            cycleId: null,
            sourceCount: 18,
            createdAt: "2026-12-05T08:00:00.000Z",
          },
        ],
        sources: [],
      };
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  // 1. Only ONE settings button on the entire Memory page (no duplicate in banner/body)
  assert.equal(ui.docRoot.querySelectorAll('[data-memory-open="memory-settings-dialog"]').length, 1);

  // 2. Core 4 statistics strip: active entries, linked people, active impressions, memory size (retrieved mode note, no internal cursor or reflection date)
  const coreText = ui.ids.get("memory-runtime-overview").textContent;
  assert.match(coreText, /有效记忆12/);
  assert.match(coreText, /关联人物5/);
  assert.match(coreText, /有效人物印象3/);
  assert.match(coreText, /当前记忆大小16,800 B/);
  assert.match(coreText, /相关性检索加载（预算非存储上限）/);
  assert.doesNotMatch(coreText, /游标|待反思|反思周期/);
  assert.equal(ui.ids.get("memory-runtime-overview").querySelectorAll(".sd-thin-bar").length, 1);

  // 3. Healthy semantic index hides zero-value pending/failed noise
  assert.equal(ui.ids.get("memory-index-badge").textContent, "就绪");
  assert.equal(ui.ids.get("memory-index-indexed").textContent, "12");
  assert.equal(ui.ids.get("memory-index-total").textContent, "12");
  assert.equal(ui.ids.get("memory-index-status").textContent, "");
  assert.doesNotMatch(ui.ids.get("memory-index-specs").textContent, /待处理|失败/);

  // Healthy reflection module shows pending messages, period, last reflected, and explicit "(计划时间)"
  assert.equal(ui.ids.get("memory-reflection-badge").textContent, "就绪");
  assert.equal(ui.ids.get("memory-reflection-pending").textContent, "46");
  assert.match(ui.ids.get("memory-reflection-specs").textContent, /每三天一次/);
  assert.match(ui.ids.get("memory-reflection-specs").textContent, /（计划时间）/);
  assert.equal(ui.ids.get("memory-service-resume").hidden, true);

  // 4. Overview active -> stale ("待更新", hides stale content!) -> empty ("未生成")
  assert.match(ui.ids.get("memory-overview-content").textContent, /近期团队围绕统一人物身份/);
  assert.match(ui.ids.get("memory-overview-updated").textContent, /最后更新：/);

  payload = {
    ...payload,
    index: {
      ...payload.index,
      indexed: 5,
      pending: 7,
      state: "building",
      availability: { ...payload.index.availability, code: "building_partial", indexed: 5, pending: 7 },
    },
    settings: { ...payload.settings, autoReflect: false, intervalHours: 24 },
    memoryOverview: {
      status: "stale",
      content: "这段旧概览已经失效，绝不能渲染在页面上！",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  };
  ui.ids.get("memory-refresh").click();
  await flush();

  assert.equal(ui.ids.get("memory-index-badge").textContent, "构建中");
  assert.match(ui.ids.get("memory-index-specs").textContent, /待处理队列7 条/);
  assert.equal(ui.ids.get("memory-reflection-badge").textContent, "自动已关");
  assert.match(ui.ids.get("memory-reflection-specs").textContent, /每天一次（自动已关）/);
  assert.match(ui.ids.get("memory-reflection-specs").textContent, /仅手动触发/);

  assert.match(ui.ids.get("memory-overview-head-right").textContent, /待更新/);
  assert.equal(ui.ids.get("memory-overview-updated").textContent, "");
  assert.doesNotMatch(ui.ids.get("memory-overview-content").textContent, /绝不能渲染在页面上/);
  assert.match(ui.ids.get("memory-overview-content").textContent, /将在后续反思或手动整理时重新生成/);

  // 5. Reflection backoff vs hard-paused states & internal cursor inside Task Diagnostics modal
  payload = {
    ...payload,
    settings: { ...payload.settings, autoReflect: true },
    runtime: {
      ...payload.runtime,
      service: {
        state: "backoff",
        category: "TIMEOUT",
        failures: 6,
        retryAt: "2026-12-05T09:00:00.000Z",
      },
    },
    memoryOverview: { status: "empty", content: null, updatedAt: null },
  };
  ui.ids.get("memory-refresh").click();
  await flush();

  assert.equal(ui.ids.get("memory-reflection-badge").textContent, "退避中");
  assert.match(ui.ids.get("memory-reflection-status").textContent, /请求超时 · 连续 6 次/);
  assert.equal(ui.ids.get("memory-service-resume").hidden, false);
  assert.equal(ui.ids.get("memory-service-banner").hidden, false);
  assert.doesNotMatch(ui.ids.get("memory-service-banner").textContent, /连续 6 次/); // Banner stays brief, non-duplicative!
  assert.match(ui.ids.get("memory-overview-head-right").textContent, /未生成/);

  // Clicking "任务诊断" when cycles=[] opens runtime summary showing internal processing cursor #10 -> #56
  ui.ids.get("memory-reflection-diag-btn").click();
  await flush();
  assert.equal(ui.ids.get("memory-detail-dialog").open, true);
  assert.match(ui.ids.get("memory-detail-content").textContent, /内部处理游标#10 → 最新序号 #56/);
  ui.ids.get("memory-detail-dialog").querySelector("[data-memory-close]").click();

  // Hard-paused state (no retryAt)
  payload = {
    ...payload,
    runtime: {
      ...payload.runtime,
      service: { state: "auth_failed", category: "AUTH_FAILED", failures: 3, retryAt: null },
    },
  };
  ui.ids.get("memory-refresh").click();
  await flush();
  assert.equal(ui.ids.get("memory-reflection-badge").textContent, "暂停");
  assert.equal(ui.ids.get("memory-reflection-badge").dataset.tone, "err");
  assert.match(ui.ids.get("memory-reflection-specs").textContent, /暂停中（恢复前不执行）/);

  // 6. Full memory list filters, tags, lossless long-text inline expand/collapse, and entry detail modal
  const entriesList = ui.ids.get("memory-entries-list");
  assert.equal(entriesList.children.length, 1);
  const longCard = entriesList.children[0];
  assert.equal(longCard.tagName, "ARTICLE", "memory list card uses non-button outer container");
  for (const btn of longCard.querySelectorAll("button")) {
    assert.equal(btn.querySelectorAll("button").length, 0, "no nested interactive button controls");
  }
  const textNode = longCard.querySelector(".memory-entry-text");
  const expandBtn = longCard.querySelector(".memory-expand-toggle");
  assert.ok(textNode.classList.contains("is-clamped"));
  assert.match(textNode.textContent, /末尾关键事实保留标记/, "full content is preserved in DOM without truncation");
  assert.equal(expandBtn.textContent, "展开全文");
  assert.match(longCard.querySelector(".memory-entry-tags").textContent, /有效.*人工纠正.*未分类/);
  assert.match(longCard.querySelector(".memory-entry-time").textContent, /v6 · 18 条来源/);

  // Clicking inline expand toggles clamp without bubbling to open detail modal
  expandBtn.click();
  assert.equal(ui.ids.get("memory-detail-dialog").open, false);
  assert.ok(!textNode.classList.contains("is-clamped"));
  assert.equal(expandBtn.textContent, "收起正文");

  // Filter buttons switch between active (1), inactive (2), and all (3)
  const filterBtns = ui.docRoot.querySelectorAll("[data-memory-filter]");
  filterBtns.find(b => b.dataset.memoryFilter === "inactive").click();
  await flush();
  assert.equal(entriesList.children.length, 2);
  assert.match(entriesList.textContent, /已遗忘/);
  assert.match(entriesList.textContent, /证据失效/);

  filterBtns.find(b => b.dataset.memoryFilter === "all").click();
  await flush();
  assert.equal(entriesList.children.length, 3);

  filterBtns.find(b => b.dataset.memoryFilter === "active").click();
  await flush();
  entriesList.children[0].click();
  await flush();
  assert.equal(ui.ids.get("memory-detail-dialog").open, true);
  assert.match(ui.ids.get("memory-detail-content").textContent, /末尾关键事实保留标记/);
  ui.ids.get("memory-detail-dialog").querySelector("[data-memory-close]").click();

  // 7. In-flight button locks remain disabled across mid-flight refreshes
  const resumeBtn = ui.ids.get("memory-service-resume");
  const reflectBtn = ui.ids.get("memory-reflect-now");
  resumeBtn.click();
  reflectBtn.click();
  assert.equal(resumeBtn.disabled, true);
  assert.equal(reflectBtn.disabled, true);

  ui.docRoot.querySelector('[data-memory-open="memory-settings-dialog"]').click();
  const settingsForm = ui.ids.get("memory-settings-form");
  const saveBtn = settingsForm.querySelector("button[type=submit]");
  settingsForm.dispatch("submit");
  assert.equal(saveBtn.disabled, true);

  // Trigger refresh while all 3 requests are still in flight -> none may be prematurely re-enabled!
  ui.ids.get("memory-refresh").click();
  await flush();
  assert.equal(resumeBtn.disabled, true);
  assert.equal(reflectBtn.disabled, true);
  assert.equal(saveBtn.disabled, true);

  pendingResume({});
  pendingReflect({ cycleId: "c-1" });
  pendingSave({});
  await flush();
  assert.equal(resumeBtn.disabled, false);
  assert.equal(reflectBtn.disabled, false);
  assert.equal(saveBtn.disabled, false);
});

test("refinement II: 35-attempt master-detail explorer preserves live poll state, entry preview separates reading/edit/forget/sources, and 2-col retrieval test covers all strategies & locks", async t => {
  const makeAttempt = (num, overrides = {}) => ({
    id: `att-${num}`,
    attemptNumber: num,
    stage: num % 3 === 0 ? "impression" : "synthesize",
    targetPerson: num % 3 === 0 ? { personId: "p-1", displayName: "尘柒喵" } : null,
    modelId: "gpt-6.2-sol",
    requestStream: true,
    durationMs: 640 + num * 10,
    status: "done",
    inputBytes: 7023,
    outputBytes: 1240,
    promptText: `Prompt #${num}`,
    inputText: `<batch n="${num}"/>`,
    rawOutput: `{"actions":[{"n":${num}}]}`,
    rawOutputClipped: false,
    finishReason: "stop",
    outputTruncated: false,
    validationError: null,
    errorDiagnostic: null,
    legacyErrorWithoutDiagnostic: false,
    error: null,
    startedAt: "2026-12-05T08:00:00.000Z",
    finishedAt: "2026-12-05T08:00:05.000Z",
    ...overrides,
  });

  const cycleAttempts = [];
  for (let n = 35; n >= 1; n--) {
    if (n === 35) {
      cycleAttempts.push(
        makeAttempt(35, {
          stage: "overview",
          targetPerson: null,
          status: "processing",
          durationMs: null,
          outputBytes: null,
          rawOutput: null,
          finishReason: null,
          finishedAt: null,
        }),
      );
    } else if (n === 34) {
      cycleAttempts.push(
        makeAttempt(34, {
          stage: "overview",
          targetPerson: null,
          status: "failed",
          outputBytes: null,
          rawOutput: null,
          error: "UPSTREAM_ERROR",
          errorDiagnostic: {
            source: "upstream",
            category: "UPSTREAM_ERROR",
            status: 200,
            code: "stream_interrupted",
            type: "server_error",
            message: "SSE stream terminated unexpectedly after HTTP 200 header",
            networkCategory: null,
            stream: true,
            modelId: "gpt-6.2-sol",
            durationMs: 7018,
            retryAfterMs: null,
          },
        }),
      );
    } else {
      cycleAttempts.push(makeAttempt(n));
    }
  }

  let cycleStatus = "processing";
  let correctedContent = "用户在决定吃什么时一般会询问 GPT，再根据冰箱里现有的食材做饭。";
  let entryStatus = "active";
  let retrievalMode = "hybrid";
  let delayedSearch = null;

  const sources25 = Array.from({ length: 25 }, (_, idx) => ({
    messageId: `msg-${idx + 1}`,
    sequence: idx + 1,
    channelId: idx % 2 === 0 ? "qq-bot" : "web",
    conversationId: "conv-1",
    conversationTitle: idx % 2 === 0 ? "私聊会话" : "日常食谱",
    role: "user",
    sender: `成员-u${idx + 1}`,
    senderName: "尘柒喵",
    personId: "p-1",
    createdAt: "2026-12-04T12:00:00.000Z",
    content: `来源证据消息 #${idx + 1}`,
    available: idx !== 2,
  }));

  const getOverview = () => ({
    ...makeOverview(),
    entries: [
      {
        id: "mem-food",
        version: 2,
        content: correctedContent,
        rawContent: correctedContent,
        status: entryStatus,
        origin: "reflection",
        forgottenBy: entryStatus === "forgotten" ? "user" : null,
        mergedIntoId: null,
        sourceCount: 25,
        people: [{ personId: "p-1", personRef: "人物-1", displayName: "尘柒喵", status: "active" }],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-05T08:42:00.000Z",
      },
    ],
    cycles: [
      {
        id: "cycle-35",
        triggerKind: "manual",
        status: cycleStatus,
        startCursor: 1,
        currentCursor: 120,
        targetSequence: 140,
        phase: "overview",
        batchCount: 22,
        updatedImpressions: 3,
        overviewUpdated: false,
        failures: 1,
        error: cycleStatus === "failed" ? "UPSTREAM_ERROR" : null,
        attemptCount: cycleAttempts.length,
        createdAt: "2026-12-05T08:00:00.000Z",
        startedAt: "2026-12-05T08:00:01.000Z",
        finishedAt: cycleStatus === "failed" ? "2026-12-05T08:10:00.000Z" : null,
      },
    ],
  });

  const ui = createMemoryFixture(t, (url, init) => {
    if (url.pathname === "/api/v1/memory") return getOverview();
    if (url.pathname === "/api/v1/control-session") return { token: "tok-r2" };
    if (url.pathname === "/api/v1/people") return { items: [], offset: 0, hasMore: false };
    if (url.pathname === "/api/v1/memory/cycles/cycle-35") {
      return { cycle: getOverview().cycles[0], attempts: cycleAttempts };
    }
    if (url.pathname === "/api/v1/memory/entries/mem-food" && (!init?.method || init.method === "GET")) {
      return {
        entry: getOverview().entries[0],
        versions: [
          {
            version: 2,
            content: correctedContent,
            status: entryStatus,
            actor: "user",
            cycleId: null,
            sourceCount: 25,
            createdAt: "2026-12-05T08:42:00.000Z",
          },
          {
            version: 1,
            content: "初始反思生成的饮食习惯记录。",
            status: "superseded",
            actor: "reflection",
            cycleId: "cycle-old",
            sourceCount: 12,
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        ],
        sources: sources25,
      };
    }
    if (url.pathname === "/api/v1/memory/entries/mem-food" && init?.method === "PUT") {
      const body = JSON.parse(init.body);
      correctedContent = body.content;
      return { entry: getOverview().entries[0] };
    }
    if (url.pathname === "/api/v1/memory/entries/mem-food/forget" && init?.method === "POST") {
      entryStatus = "forgotten";
      return { ok: true };
    }
    if (url.pathname === "/api/v1/memory/retrieval-test") {
      if (delayedSearch) return delayedSearch;
      if (retrievalMode === "error") {
        return { status: 502, body: { error: "EMBEDDING_FAILED", message: "Provider gateway 502" } };
      }
      if (retrievalMode === "full") {
        return {
          query: "做饭",
          xml: "<memory><entry>做饭</entry></memory>",
          summary: {
            strategy: "full",
            embeddingCalled: false,
            modelId: null,
            embeddingDurationMs: 0,
            durationMs: 2,
            fallbackReason: null,
          },
          candidates: [
            {
              id: "mem-food",
              version: 2,
              content: correctedContent,
              reasons: [],
              similarity: null,
              rank: 1,
              result: "selected",
            },
          ],
        };
      }
      return {
        query: "晚饭吃什么",
        xml: "<memory><entries><entry>晚餐做饭</entry></entries></memory>",
        summary: {
          strategy: "hybrid",
          embeddingCalled: true,
          modelId: "@cf/baai/bge-m3",
          embeddingDurationMs: 98,
          durationMs: 112,
          fallbackReason: null,
        },
        candidates: [
          {
            id: "mem-food",
            version: 2,
            content: correctedContent,
            reasons: ["semantic", "text"],
            similarity: 0.6234,
            rank: 1,
            result: "selected",
          },
          {
            id: "mem-low",
            version: 1,
            content: "偶尔周末点外卖。",
            reasons: ["semantic"],
            similarity: 0.412,
            rank: 2,
            result: "budget",
          },
          {
            id: "mem-limit",
            version: 1,
            content: "早期咖啡偏好记录。",
            reasons: ["text"],
            similarity: null,
            rank: 3,
            result: "limit",
          },
        ],
      };
    }
    assert.fail(`unexpected request: ${url.pathname}`);
  });

  await flush();

  // A. 35-Attempt Master-Detail Cycle Explorer
  ui.ids.get("memory-cycles-list").querySelector(".memory-cycle-row").click();
  await flush();
  const detailDialog = ui.ids.get("memory-detail-dialog");
  const detailContent = ui.ids.get("memory-detail-content");
  assert.ok(detailDialog.classList.contains("sd-dialog-wide"));
  assert.ok(detailDialog.classList.contains("is-diag-workbench"));
  assert.equal(detailContent.querySelectorAll(".sd-attempt-item").length, 35);

  // Default #35 is in-progress -> shows "正在执行（尚未产生）", NEVER "历史数据未记录"!
  assert.match(detailContent.textContent, /#35 · 记忆概览/);
  assert.match(detailContent.textContent, /正在执行（尚未产生）/);
  assert.doesNotMatch(detailContent.textContent, /历史数据未记录/);

  // Click #34 -> HTTP 200 SSE stream interruption error callout without duplicating modelId/stream
  detailContent.querySelector('[data-attempt-id="att-34"]').click();
  assert.match(detailContent.textContent, /#34 · 记忆概览/);
  assert.match(detailContent.textContent, /HTTP 状态200/);
  assert.match(detailContent.textContent, /SSE stream terminated unexpectedly/);

  // Click #18 and switch to "输入" tab -> only 1 payload <pre> mounted
  detailContent.querySelector('[data-attempt-id="att-18"]').click();
  detailContent.querySelector('[data-attempt-tab="input"]').click();
  assert.equal(detailContent.querySelectorAll(".context-attempt-pre").length, 1);
  assert.match(detailContent.querySelector(".context-attempt-pre").textContent, /<batch n="18"\/>/);

  // Live poll / refresh prepends #36 and transitions cycle to failed, WITHOUT resetting #18 or "输入" tab!
  cycleAttempts.unshift(makeAttempt(36, { stage: "overview", targetPerson: null }));
  cycleStatus = "failed";
  ui.ids.get("memory-refresh").click();
  await flush();
  assert.equal(detailContent.querySelectorAll(".sd-attempt-item").length, 36);
  assert.match(detailContent.querySelector(".sd-attempt-detail-head").textContent, /#18 · 人物印象/);
  assert.equal(detailContent.querySelector('[data-attempt-tab="input"]').getAttribute("aria-selected"), "true");
  assert.match(detailContent.textContent, /重试该反思周期/);
  detailDialog.querySelector("[data-memory-close]").click();

  // B. Memory Entry Preview: single-column reading mode, batched sources, revision history, manual correction, and inline forget confirmation
  ui.ids.get("memory-entries-list").querySelector(".memory-entry-trigger").click();
  await flush();
  assert.ok(detailDialog.classList.contains("sd-dialog-preview"));
  assert.ok(!detailDialog.classList.contains("is-diag-workbench"));
  assert.equal(detailContent.querySelector(".sd-edit-panel").hidden, true, "default reading mode hides edit panel");

  // Sources disclosure batches at 20 items and marks unavailable source with [已失效]
  const disclosures = detailContent.querySelectorAll(".sd-preview-disclosure");
  const srcDisc = disclosures[0];
  const revDisc = disclosures[1];
  assert.equal(srcDisc.open, false);
  assert.equal(revDisc.open, false);
  assert.equal(srcDisc.querySelectorAll(".sd-source-row").length, 20);
  assert.match(srcDisc.textContent, /已失效/);
  const moreBtn = Array.from(srcDisc.querySelectorAll("button")).find(b => b.textContent.includes("显示更多来源"));
  assert.ok(moreBtn);
  moreBtn.click();
  assert.equal(srcDisc.querySelectorAll(".sd-source-row").length, 25);

  // Revision history shows real actor labels ("人工纠正", "模型反思") and Chinese version status
  assert.match(revDisc.textContent, /v2 · 人工纠正 · 有效/);
  assert.match(revDisc.textContent, /v1 · 模型反思 · 历史版本/);

  // Enter "人工纠正" edit mode, cancel back to reading mode, then save correction
  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "人工纠正").click();
  assert.equal(detailContent.querySelector(".sd-edit-panel").hidden, false);
  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "取消").click();
  assert.equal(detailContent.querySelector(".sd-edit-panel").hidden, true);

  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "人工纠正").click();
  const editArea = detailContent.querySelector("textarea");
  editArea.value = "用户做晚饭前会先盘点冰箱食材再参考食谱。";
  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "保存纠正").click();
  await flush();
  assert.match(detailContent.textContent, /用户做晚饭前会先盘点冰箱食材再参考食谱。/);

  // Inline "遗忘此记忆" confirmation: cancel first, then confirm
  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "遗忘此记忆").click();
  const confirmBox = detailContent.querySelector(".sd-inline-confirm");
  assert.equal(confirmBox.hidden, false);
  assert.match(confirmBox.textContent, /确认标记为逻辑遗忘/);
  Array.from(confirmBox.querySelectorAll("button")).find(b => b.textContent === "取消").click();
  assert.equal(confirmBox.hidden, true);
  assert.equal(entryStatus, "active");

  Array.from(detailContent.querySelectorAll("button")).find(b => b.textContent === "遗忘此记忆").click();
  Array.from(detailContent.querySelector(".sd-inline-confirm").querySelectorAll("button")).find(b => b.textContent === "确认遗忘").click();
  await flush();
  assert.equal(entryStatus, "forgotten");
  assert.match(detailContent.textContent, /已遗忘/);
  detailDialog.querySelector("[data-memory-close]").click();

  // C. 2-Column Memory Retrieval Test: default Embedding checkbox OFF, similarity (never confidence %), channel tags, full mode, error mode, and in-flight lock
  ui.docRoot.querySelector('[data-memory-open="memory-retrieval-dialog"]').click();
  await flush();
  assert.equal(ui.ids.get("memory-test-embedding").checked, false, "Embedding authorization must remain OFF by default");

  ui.ids.get("memory-retrieval-query").value = "晚饭吃什么";
  let resolveSlow;
  delayedSearch = new Promise(r => {
    resolveSlow = r;
  });
  const submitBtn = ui.ids.get("memory-retrieval-form").querySelector("button[type=submit]");
  ui.ids.get("memory-retrieval-form").dispatch("submit");
  assert.equal(submitBtn.disabled, true, "submit button locks while retrieval request is in flight");
  resolveSlow({
    query: "晚饭吃什么",
    xml: "<memory/>",
    summary: {
      strategy: "hybrid",
      embeddingCalled: true,
      modelId: "@cf/baai/bge-m3",
      embeddingDurationMs: 98,
      durationMs: 112,
      fallbackReason: null,
    },
    candidates: [
      {
        id: "mem-food",
        version: 2,
        content: correctedContent,
        reasons: ["semantic", "text"],
        similarity: 0.6234,
        rank: 1,
        result: "selected",
      },
      {
        id: "mem-low",
        version: 1,
        content: "偶尔周末点外卖。",
        reasons: ["semantic"],
        similarity: 0.412,
        rank: 2,
        result: "budget",
      },
      {
        id: "mem-limit",
        version: 1,
        content: "早期咖啡偏好记录。",
        reasons: ["text"],
        similarity: null,
        rank: 3,
        result: "limit",
      },
    ],
  });
  delayedSearch = null;
  await flush();
  assert.equal(submitBtn.disabled, false);

  const resPane = ui.ids.get("memory-retrieval-result");
  assert.match(resPane.textContent, /语义向量.*文字匹配.*已选入/);
  assert.match(resPane.textContent, /相似度 0\.623/);
  assert.doesNotMatch(resPane.textContent, /可信度|62\.3%/);
  assert.match(resPane.textContent, /超出预算/);
  assert.match(resPane.textContent, /候选上限排除/);

  retrievalMode = "full";
  ui.ids.get("memory-retrieval-form").dispatch("submit");
  await flush();
  assert.match(resPane.textContent, /全量加载/);

  retrievalMode = "error";
  ui.ids.get("memory-retrieval-form").dispatch("submit");
  await flush();
  assert.match(ui.ids.get("memory-retrieval-feedback").textContent, /Provider gateway 502/);
});

test("memory timeout settings convert seconds <-> milliseconds (10–1800s) and cycle diagnostics display effective timeout, category, and cancel source", async t => {
  let storedTimeoutMs = undefined; // simulate legacy config without timeoutMs initially
  const savedBodies = [];
  let cancelledCycleId = null;

  const ui = createMemoryFixture(t, (url, init) => {
    if (url.pathname === "/api/v1/memory") {
      const base = makeOverview();
      if (storedTimeoutMs !== undefined) base.settings.timeoutMs = storedTimeoutMs;
      base.cycles = [
        {
          id: "cyc-diag-timeout",
          triggerKind: "scheduled",
          status: cancelledCycleId ? "cancelled" : "processing",
          startCursor: 10,
          currentCursor: 10,
          targetSequence: 18,
          phase: "synthesize",
          batchCount: 0,
          updatedImpressions: 0,
          overviewUpdated: false,
          failures: 1,
          error: cancelledCycleId ? "REQUEST_CANCELLED" : "TIMEOUT",
          attemptCount: 2,
          createdAt: "2026-12-11T09:00:00.000Z",
          startedAt: "2026-12-11T09:00:00.000Z",
          finishedAt: cancelledCycleId ? "2026-12-11T09:06:00.000Z" : null,
        },
      ];
      return base;
    }
    if (url.pathname === "/api/v1/memory/settings" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      savedBodies.push(body);
      storedTimeoutMs = body.timeoutMs;
      return { settings: { ...makeOverview().settings, timeoutMs: storedTimeoutMs } };
    }
    if (url.pathname === "/api/v1/memory/cycles/cyc-diag-timeout/cancel" && init?.method === "POST") {
      cancelledCycleId = "cyc-diag-timeout";
      return { cancelled: true };
    }
    if (url.pathname === "/api/v1/memory/cycles/cyc-diag-timeout") {
      return {
        cycle: {
          id: "cyc-diag-timeout",
          triggerKind: "scheduled",
          status: cancelledCycleId ? "cancelled" : "processing",
          startCursor: 10,
          currentCursor: 10,
          targetSequence: 18,
          phase: "synthesize",
          batchCount: 0,
          updatedImpressions: 0,
          overviewUpdated: false,
          failures: 1,
          error: cancelledCycleId ? "REQUEST_CANCELLED" : "TIMEOUT",
          attemptCount: 2,
          createdAt: "2026-12-11T09:00:00.000Z",
          startedAt: "2026-12-11T09:00:00.000Z",
          finishedAt: cancelledCycleId ? "2026-12-11T09:06:00.000Z" : null,
        },
        attempts: [
          {
            id: "att-cancel",
            attemptNumber: 2,
            stage: "synthesize",
            targetPerson: null,
            modelId: "reflect-pro",
            requestStream: true,
            timeoutMs: 420_000,
            durationMs: 18_500,
            cancelSource: "manual_cancel",
            status: "cancelled",
            inputBytes: 8400,
            outputBytes: null,
            promptText: "sys",
            inputText: "<memory-reflection/>",
            rawOutput: null,
            rawOutputClipped: false,
            finishReason: null,
            outputTruncated: false,
            validationError: null,
            errorDiagnostic: {
              source: "stardust",
              category: "REQUEST_CANCELLED",
              status: 499,
              code: "REQUEST_CANCELLED",
              type: null,
              message: null,
              networkCategory: null,
              stream: true,
              modelId: "reflect-pro",
              durationMs: 18_500,
              timeoutMs: 420_000,
              cancelSource: "manual_cancel",
              retryAfterMs: null,
            },
            error: "REQUEST_CANCELLED",
            startedAt: "2026-12-11T09:05:40.000Z",
            finishedAt: "2026-12-11T09:05:58.500Z",
          },
          {
            id: "att-timeout",
            attemptNumber: 1,
            stage: "synthesize",
            targetPerson: null,
            modelId: "reflect-pro",
            requestStream: false,
            timeoutMs: 300_000,
            durationMs: 300_012,
            cancelSource: "timeout",
            status: "failed",
            inputBytes: 8400,
            outputBytes: null,
            promptText: "sys",
            inputText: "<memory-reflection/>",
            rawOutput: null,
            rawOutputClipped: false,
            finishReason: null,
            outputTruncated: false,
            validationError: null,
            errorDiagnostic: {
              source: "stardust",
              category: "TIMEOUT",
              status: 504,
              code: "TIMEOUT",
              type: null,
              message: null,
              networkCategory: "TIMEOUT",
              stream: false,
              modelId: "reflect-pro",
              durationMs: 300_012,
              timeoutMs: 300_000,
              cancelSource: "timeout",
              retryAfterMs: null,
            },
            error: "TIMEOUT",
            startedAt: "2026-12-11T09:00:00.000Z",
            finishedAt: "2026-12-11T09:05:00.012Z",
          },
        ],
      };
    }
    return { status: 404, body: { error: "NOT_FOUND" } };
  });

  await flush();

  // 1. Legacy payload omitting timeoutMs populates 300 seconds in WebUI
  ui.docRoot.querySelector('[data-memory-open="memory-settings-dialog"]').click();
  const timeoutInput = ui.ids.get("memory-timeout");
  const settingsForm = ui.ids.get("memory-settings-form");
  const settingsDialog = ui.ids.get("memory-settings-dialog");
  assert.equal(timeoutInput.value, "300");

  // 2. Out-of-bounds seconds (< 10 or > 1800) rejected in UI before sending PUT
  timeoutInput.value = "9";
  settingsForm.dispatch("submit");
  await flush();
  assert.equal(savedBodies.length, 0);
  assert.match(settingsDialog.querySelector(".context-dialog-feedback").textContent, /10–1,800 秒/);

  timeoutInput.value = "1801";
  settingsForm.dispatch("submit");
  await flush();
  assert.equal(savedBodies.length, 0);

  // 3. Valid 420 seconds saves as 420,000 ms to backend and reloads as 420 seconds
  timeoutInput.value = "420";
  settingsForm.dispatch("submit");
  await flush(6);
  assert.equal(savedBodies.length, 1);
  assert.equal(savedBodies[0].timeoutMs, 420_000);
  assert.equal(timeoutInput.value, "420");
  settingsDialog.querySelector("[data-memory-close]").click();

  // 4. Diagnostic workbench displays effective timeout, failure category, cancel source, and cancel button
  ui.ids.get("memory-cycles-list").querySelector(".memory-cycle-row").click();
  await flush(6);
  const detailRoot = ui.ids.get("memory-detail-content");

  // Attempt #2 (selected by default): manual_cancel
  assert.match(detailRoot.textContent, /有效超时420 秒（420,000 ms）/);
  assert.match(detailRoot.textContent, /失败类别用户主动取消（REQUEST_CANCELLED）/);
  assert.match(detailRoot.textContent, /取消来源用户主动取消（manual_cancel）/);

  // Switch to Attempt #1: timeout
  detailRoot.querySelector('[data-attempt-id="att-timeout"]').click();
  assert.match(detailRoot.textContent, /有效超时300 秒（300,000 ms）/);
  assert.match(detailRoot.textContent, /失败类别请求超时（TIMEOUT）/);
  assert.match(detailRoot.textContent, /取消来源请求超时自动中止（timeout）/);

  // Active cycle cancel button invokes POST /api/v1/memory/cycles/:id/cancel
  const cancelBtn = detailRoot.querySelectorAll("button").find(b => b.textContent === "取消当前周期");
  assert.ok(cancelBtn);
  cancelBtn.click();
  await flush(6);
  assert.equal(cancelledCycleId, "cyc-diag-timeout");
});
