import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";

test("HTTP Management API (/api/v1/lifecycle): enforces setup & same-origin guards, rejects arbitrary prompt creation, and supports filter, detail, pause, resume, run-now, and cancel", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-http-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let nowMs = Date.parse("2026-12-05T10:00:00.000Z");

  const configStore = createConfigStore(dir);
  const setup = new SetupService(configStore);
  let starcoreHost = null;

  const pkg = {
    manifest: {
      id: "http-starcore",
      name: "HTTP 测试星核",
      version: "1.0.0",
      description: "测试管理 API",
      fields: [],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        lifecycles: [
          {
            id: "eval",
            name: "定时资源检查",
            description: "管理端路由测试",
            prompt: "检查状态并输出摘要。",
          },
        ],
      },
    },
    bindings: {
      createInstance(ctx) {
        starcoreHost = ctx.services;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  const model = {
    getConfig: () => ({ baseUrl: "http://127.0.0.1:18000/v1", modelId: "main-model", timeoutMs: 5000, stream: false }),
    chatContext: async () => "管理端手动执行完成",
    chat: async () => "ok",
  };
  const conversations = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(dir, model, [pkg]);
  let coordinatorRef = null;

  const server = createStardustServer({
    setupService: setup,
    modelService: model,
    extensionManager: extensions,
    conversationService: conversations,
    startConversations: true,
    lifecycleClock: () => nowMs,
    onLifecycleReady: c => { coordinatorRef = c; },
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // 1. Before initialization -> 403 SETUP_REQUIRED
  let res = await fetch(`${origin}/api/v1/lifecycle`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "SETUP_REQUIRED");

  // Complete setup & install/enable Starcore
  await setup.completeInitialization({});
  await extensions.install("http-starcore");
  await extensions.enable("http-starcore");

  // Empty overview
  res = await fetch(`${origin}/api/v1/lifecycle`);
  assert.equal(res.status, 200);
  const emptyBody = await res.json();
  assert.deepEqual(emptyBody.metrics, {
    totalActive: 0,
    scheduled: 0,
    running: 0,
    attention: 0,
    paused: 0,
    completed: 0,
    cancelled: 0,
  });

  // Arbitrary user task creation endpoint must NOT exist (404)
  res = await fetch(`${origin}/api/v1/lifecycle/tasks`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "malicious arbitrary system prompt" }),
  });
  assert.equal(res.status, 404);

  // Register a one-shot task and an interval task via trusted Starcore Host
  const onceTask = await starcoreHost.lifecycle.ensureTask({
    definitionId: "eval",
    key: "once-1",
    name: "单次检查",
    schedule: { type: "delay", delayMs: 3_600_000 },
    data: { note: "<script>alert(1)</script>" },
  });
  const loopTask = await starcoreHost.lifecycle.ensureTask({
    definitionId: "eval",
    key: "loop-1",
    name: "循环检查",
    schedule: { type: "interval", intervalMs: 7_200_000 },
  });

  // Cross-origin POST must be rejected with 403 INVALID_ORIGIN
  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${onceTask.id}/pause`, {
    method: "POST",
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(res.status, 403);

  // Pause -> filter=paused -> Resume -> Run-now -> Detail & Run Diagnostics -> Cancel
  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${loopTask.id}/pause`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).task.status, "paused");

  res = await fetch(`${origin}/api/v1/lifecycle?filter=paused`);
  const pausedOverview = await res.json();
  assert.equal(pausedOverview.tasks.length, 1);
  assert.equal(pausedOverview.tasks[0].id, loopTask.id);

  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${loopTask.id}/resume`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).task.status, "scheduled");

  // Run-now on one-shot task -> completes it and records run + attempt
  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${onceTask.id}/run-now`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(res.status, 202);
  await coordinatorRef.tick();

  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${onceTask.id}`);
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.equal(detail.task.status, "completed");
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.task.data.note, "<script>alert(1)</script>");

  const runRes = await fetch(`${origin}/api/v1/lifecycle/runs/${detail.runs[0].id}`);
  assert.equal(runRes.status, 200);
  const runDetail = await runRes.json();
  assert.equal(runDetail.attempts.length, 1);
  assert.equal(runDetail.attempts[0].rawOutput, "管理端手动执行完成");

  // Cancel loop task -> totalActive drops from 2 to 1!
  res = await fetch(`${origin}/api/v1/lifecycle/tasks/${loopTask.id}/cancel`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).task.status, "cancelled");

  const finalOv = await (await fetch(`${origin}/api/v1/lifecycle`)).json();
  assert.equal(finalOv.metrics.totalActive, 1);
  assert.equal(finalOv.metrics.cancelled, 1);

  // Static files for lifecycle-ui.js and ui-primitives.js are served with 200
  assert.equal((await fetch(`${origin}/ui-primitives.js`)).status, 200);
  assert.equal((await fetch(`${origin}/lifecycle-ui.js`)).status, 200);
});

test("Lifecycle Web UI consumes canonical Web UI Refinement II ui-primitives (sd-tag, sd-attr-tag, sd-kv-grid, createCollapsiblePayload, and createAttemptExplorer) and preserves state across refreshes", async t => {
  const { readFileSync } = await import("node:fs");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { initializeLifecycleUI } = await import("../apps/web/dist/lifecycle-ui.js");

  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-dom-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let nowMs = Date.parse("2026-12-05T11:00:00.000Z");

  const configStore = createConfigStore(dir);
  const setup = new SetupService(configStore);
  let starcoreHost = null;

  const pkg = {
    manifest: {
      id: "dom-starcore",
      name: "DOM 测试星核",
      version: "1.0.0",
      description: "验证 ui-primitives 集成",
      fields: [],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        lifecycles: [
          {
            id: "check",
            name: "周期巡检",
            description: "验证主从诊断工作台",
            prompt: "检查当前上下文并生成结论。",
          },
        ],
      },
    },
    bindings: {
      createInstance(ctx) {
        starcoreHost = ctx.services;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  const model = {
    getConfig: () => ({ baseUrl: "http://127.0.0.1:18000/v1", modelId: "main-dom-model", timeoutMs: 5000, stream: false }),
    chatContext: async () => "巡检完成：一切正常。",
    chat: async () => "ok",
  };
  const conversations = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(dir, model, [pkg]);
  let coordinatorRef = null;

  const server = createStardustServer({
    setupService: setup,
    modelService: model,
    extensionManager: extensions,
    conversationService: conversations,
    startConversations: true,
    lifecycleClock: () => nowMs,
    onLifecycleReady: c => { coordinatorRef = c; },
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    try { await new Promise(resolve => server.close(resolve)); } catch {}
    try { conversations.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // Minimal DOM fixture matching index.html /model/lifecycle markup
  const ids = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  class FakeElement {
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
      this.open = false;
      this.value = "";
      this._text = "";
      this.scrollTop = 0;
      this.tabIndex = 0;
      this.classList = {
        add: (...names) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) s.add(n);
          this.className = [...s].join(" ");
        },
        remove: (...names) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) s.delete(n);
          this.className = [...s].join(" ");
        },
        contains: n => this.className.split(/\s+/).filter(Boolean).includes(n),
      };
    }
    get id() { return this._id; }
    set id(v) { this._id = String(v ?? ""); if (this._id) ids.set(this._id, this); }
    set textContent(v) { this._text = String(v ?? ""); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") this.id = String(v);
      if (k === "class") this.className = String(v);
      if (k === "hidden") this.hidden = true;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); if (k === "hidden") this.hidden = false; }
    append(...items) {
      for (const item of items) {
        if (item && typeof item === "object") { item.parent = this; this.children.push(item); }
      }
    }
    replaceChildren(...items) {
      for (const c of this.children) if (c) c.parent = null;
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
      const arr = this.listeners.get(type) ?? [];
      arr.push(fn);
      this.listeners.set(type, arr);
    }
    matches(sel) {
      const parts = sel.trim().split(/(?=[.#\[])/);
      for (const p of parts) {
        if (p.startsWith("#")) { if (this.id !== p.slice(1)) return false; }
        else if (p.startsWith(".")) { if (!this.classList.contains(p.slice(1))) return false; }
        else if (p.startsWith("[")) {
          const m = /^\[([a-z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]$/i.exec(p);
          if (!m) return false;
          const attrName = m[1];
          const expected = m[2];
          let actual = this.getAttribute(attrName);
          if (actual === null && attrName === "open") actual = this.open ? "" : null;
          if (actual === null && attrName.startsWith("data-")) {
            const camel = attrName.slice(5).replace(/-([a-z])/g, (_x, c) => c.toUpperCase());
            if (camel in this.dataset) actual = String(this.dataset[camel]);
          }
          if (actual === null) return false;
          if (expected !== undefined && actual !== expected) return false;
        } else if (p && this.tagName !== p.toUpperCase()) {
          return false;
        }
      }
      return true;
    }
    querySelectorAll(selector) {
      const groups = selector.split(",").map(s => s.trim()).filter(Boolean);
      const out = [];
      const matchChain = (node, chain) => {
        const tokens = chain.split(/\s+/);
        const checkAncestors = (cur, idx, directOnly) => {
          if (idx < 0) return true;
          if (tokens[idx] === ">") return checkAncestors(cur, idx - 1, true);
          let p = cur.parent;
          while (p) {
            if (p.matches(tokens[idx]) && checkAncestors(p, idx - 1, false)) return true;
            if (directOnly) break;
            p = p.parent;
          }
          return false;
        };
        return node.matches(tokens.at(-1)) && checkAncestors(node, tokens.length - 2, false);
      };
      const walk = n => {
        for (const c of n.children) {
          if (groups.some(g => matchChain(c, g))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel) {
      let cur = this;
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parent; }
      return null;
    }
    click() {
      if (this.disabled) return;
      const ev = { type: "click", target: this, preventDefault() {}, stopPropagation() {} };
      for (let cur = this; cur; cur = cur.parent) {
        for (const fn of cur.listeners.get("click") ?? []) fn(ev);
      }
      for (const fn of docListeners.get("click") ?? []) fn(ev);
    }
    focus() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 300, bottom: 32, width: 300, height: 32 }; }
    animate() { return { onfinish: null, cancel() {} }; }
    showModal() { this.open = true; }
    close() {
      this.open = false;
      for (const fn of this.listeners.get("close") ?? []) fn({ type: "close", target: this });
    }
  }

  const indexHtml = readFileSync(new URL("../apps/web/src/index.html", import.meta.url), "utf8");
  const headerHtml = /<div id="lifecycle-header-actions"[\s\S]*?<\/div>/.exec(indexHtml)?.[0];
  const sectionHtml = /<section class="nav-page content-section context-page lifecycle-page"[\s\S]*?<\/section>\s*(?=<section class="nav-page content-section people-page")/.exec(indexHtml)?.[0];
  assert.ok(headerHtml && sectionHtml, "index.html must include lifecycle header actions and page section");
  assert.match(sectionHtml, /id="lifecycle-detail-dialog" class="context-dialog sd-dialog-preview"/);
  assert.match(sectionHtml, /id="lifecycle-diagnostics-dialog" class="context-dialog sd-dialog-wide is-diag-workbench"/);

  const docRoot = new FakeElement("body");
  const voidTags = new Set(["input", "br", "hr", "img", "meta", "link", "path"]);
  const stack = [docRoot];
  for (const m of (headerHtml + sectionHtml).matchAll(/<!--[\s\S]*?-->|<\/([a-z0-9]+)>|<([a-z0-9]+)\b([^>]*?)(\/?)>|([^<]+)/gi)) {
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      while (stack.length > 1 && stack.at(-1).tagName !== closeTag) stack.pop();
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = new FakeElement(tag);
      for (const a of (m[3] ?? "").matchAll(/([a-z0-9_-]+)(?:="([^"]*)")?/gi)) el.setAttribute(a[1], a[2] ?? "");
      stack.at(-1).append(el);
      if (!m[4] && !voidTags.has(tag)) stack.push(el);
    } else if (m[5]?.trim()) {
      stack.at(-1)._text += m[5];
    }
  }

  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLoc = globalThis.location;
  const origEl = globalThis.Element;

  globalThis.Element = FakeElement;
  globalThis.location = { hash: "#/model/lifecycle" };
  globalThis.document = {
    body: docRoot,
    documentElement: docRoot,
    activeElement: null,
    getElementById: id => ids.get(id) ?? null,
    createElement: tag => new FakeElement(tag),
    querySelectorAll: sel => docRoot.querySelectorAll(sel),
    querySelector: sel => docRoot.querySelector(sel),
    addEventListener: (type, fn) => {
      const arr = docListeners.get(type) ?? [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
  };
  globalThis.window = {
    setInterval: () => 1,
    clearInterval: () => {},
    matchMedia: () => ({ matches: true }),
    addEventListener: (type, fn) => {
      const arr = winListeners.get(type) ?? [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
  };
  globalThis.fetch = (url, init) => {
    const resolved = typeof url === "string" && url.startsWith("/") ? `${origin}${url}` : url;
    const headers = new Headers(init?.headers ?? {});
    if (init?.method && init.method !== "GET" && !headers.has("origin")) headers.set("origin", origin);
    return origFetch(resolved, { ...init, headers });
  };

  t.after(() => {
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.location = origLoc;
    globalThis.Element = origEl;
  });

  await setup.completeInitialization({});
  await extensions.install("dom-starcore");
  await extensions.enable("dom-starcore");

  const task = await starcoreHost.lifecycle.ensureTask({
    definitionId: "check",
    key: "dom:loop:1",
    name: "核心巡检任务",
    schedule: { type: "interval", intervalMs: 3_600_000 },
    data: { target: "node-alpha" },
  });
  coordinatorRef.runTaskNow(task.id);
  await coordinatorRef.tick();

  initializeLifecycleUI();

  const waitUntil = async pred => {
    for (let i = 0; i < 100; i++) {
      if (pred()) return;
      await sleep(15);
    }
    assert.fail("DOM condition timed out");
  };

  await waitUntil(() => docRoot.querySelectorAll(".lifecycle-task-row").length === 1);
  // Canonical ui-primitives tags (.sd-tag with data-tone and .sd-attr-tag)
  assert.ok(docRoot.querySelector('.lifecycle-task-row .sd-tag[data-tone="active"]'));
  assert.equal(docRoot.querySelectorAll(".lifecycle-task-row .sd-attr-tag").length, 2);

  // Open preview detail dialog -> verify head badge, 2-col .sd-kv-grid, and .context-attempt-disclosure
  docRoot.querySelector(".lifecycle-task-row").click();
  await waitUntil(() => ids.get("lifecycle-detail-dialog").open && docRoot.querySelectorAll("#lifecycle-detail-content .sd-kv-grid.is-two-col").length === 1);
  assert.equal(ids.get("lifecycle-detail-head-badge").dataset.tone, "active");
  assert.equal(docRoot.querySelectorAll("#lifecycle-detail-content details.context-attempt-disclosure").length, 2);

  // Open master-detail workbench diagnostics -> verify .sd-diag-summary-bar + canonical .sd-attempt-explorer
  docRoot.querySelector('[data-lifecycle-action="open-diagnostics"]').click();
  await waitUntil(() => ids.get("lifecycle-diagnostics-dialog").open && docRoot.querySelectorAll(".sd-attempt-explorer .sd-attempt-item").length === 1);
  assert.ok(docRoot.querySelector("#lifecycle-diagnostics-content .sd-diag-summary-bar"));

  // Select "output" tab in canonical createAttemptExplorer and trigger refresh -> active tab must remain "output"!
  docRoot.querySelector('button[data-attempt-tab="output"]').click();
  assert.equal(docRoot.querySelector('button[data-attempt-tab="output"]').getAttribute("aria-selected"), "true");
  assert.match(docRoot.querySelector(".sd-attempt-detail-body").textContent, /巡检完成：一切正常/);

  ids.get("lifecycle-refresh").click();
  await sleep(80);
  assert.equal(docRoot.querySelector('button[data-attempt-tab="output"]').getAttribute("aria-selected"), "true");
});
