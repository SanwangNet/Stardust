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
      const event = {
        type: "click",
        target: this,
        preventDefault() {},
      };
      for (let cur = this; cur; cur = cur.parent) {
        for (const fn of cur.listeners.get("click") ?? []) fn(event);
      }
      for (const fn of docListeners.get("click") ?? []) fn(event);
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
    const result = await respond(url, options);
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
