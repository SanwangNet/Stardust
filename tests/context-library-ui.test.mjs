import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { closeModal, closeRouteModals, modalNotice, openModal } from "../apps/web/dist/modal-ui.js";

// Lightweight DOM harness parsing real apps/web/src/index.html context markup and testing over real HTTP.
function documentFixture() {
  const ids = new Map();
  class Element {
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
      this.checked = false;
      this._text = "";
      this.scrollTop = 0;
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
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
      };
      this.elements = { items: new Map(), namedItem: (name) => this.elements.items.get(name) ?? null };
    }
    get id() {
      return this._id;
    }
    set id(value) {
      this._id = String(value ?? "");
      if (this._id) ids.set(this._id, this);
    }
    get childNodes() {
      return this.children;
    }
    set textContent(value) {
      this._text = String(value ?? "");
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") {
        this.id = String(v);
        ids.set(this.id, this);
      }
      if (k === "class") this.className = String(v);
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
        if (item && typeof item === "object") item.parent = this;
        this.children.push(item);
      }
    }
    insertBefore(node, ref) {
      node.parent = this;
      const existingIdx = this.children.indexOf(node);
      if (existingIdx >= 0) this.children.splice(existingIdx, 1);
      if (!ref) {
        this.children.push(node);
        return node;
      }
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
    replaceChildren(...items) {
      this._text = "";
      this.children = [];
      this.append(...items);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    fire(type) {
      for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault() {} });
    }
    matches(selector) {
      if (selector === "dialog[open]") return this.tagName === "DIALOG" && this.open;
      if (selector === "button[type=submit]" || selector === 'button[type="submit"]') {
        return this.tagName === "BUTTON" && this.getAttribute("type") === "submit";
      }
      if (selector === "[data-context-open]") return this.dataset.contextOpen !== undefined;
      if (selector === "[data-context-close]") return this.dataset.contextClose !== undefined;
      if (selector === "input[data-channel-capacity]") {
        return this.tagName === "INPUT" && this.dataset.channelCapacity !== undefined;
      }
      if (selector === "[role=status]") return this.getAttribute("role") === "status";
      if (selector === ".context-channel-heading h3") {
        return this.tagName === "H3" && Boolean(this.closest(".context-channel-heading"));
      }
      const attrMatch = /^\[([a-z0-9_-]+)="([^"]*)"\]$/i.exec(selector);
      if (attrMatch) return this.getAttribute(attrMatch[1]) === attrMatch[2];
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
      return this.tagName === selector.toUpperCase();
    }
    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches?.(selector)) return child;
        const nested = child.querySelector?.(selector);
        if (nested) return nested;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const visit = (node) => {
        for (const child of node.children ?? []) {
          if (child.matches?.(selector)) results.push(child);
          visit(child);
        }
      };
      visit(this);
      return results;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.fire("close");
    }
  }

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
        const el = new Element(tag);
        for (const attr of attrs.matchAll(/([a-z0-9_-]+)(?:="([^"]*)")?/gi)) {
          const k = attr[1];
          const v = attr[2] ?? "";
          el.setAttribute(k, v);
          if (k === "hidden") el.hidden = true;
          if (k === "name") el.name = v;
        }
        stack.at(-1).append(el);
        if (!selfClose) stack.push(el);
      } else if (m[5]) {
        const text = m[5];
        if (text.trim()) stack.at(-1)._text += text;
      }
    }
  }

  const indexHtml = readFileSync(new URL("../apps/web/src/index.html", import.meta.url), "utf8");
  const headerSlice = /<div id="context-header-actions"[\s\S]*?<\/div>/.exec(indexHtml)?.[0];
  const pageSlice = /<section class="nav-page content-section context-page"[\s\S]*?<\/section>\s*(?=<section class="nav-page content-section people-page")/.exec(
    indexHtml,
  )?.[0];
  assert.ok(headerSlice && pageSlice, "context markup must exist in index.html");

  const docRoot = new Element("body");
  parseHtmlInto(headerSlice + pageSlice, docRoot);

  const root = ids.get("global-content");
  const settingsBtn = docRoot.querySelector("[data-context-open]");
  const refreshBtn = ids.get("global-refresh");
  assert.ok(root && settingsBtn && refreshBtn);

  return {
    root,
    ids,
    settingsBtn,
    refreshBtn,
    document: {
      hidden: false,
      getElementById: (id) => ids.get(id) ?? null,
      createElement: (tag) => new Element(tag),
      createElementNS: (_ns, tag) => new Element(tag),
      querySelectorAll: (selector) => docRoot.querySelectorAll(selector),
    },
  };
}

const findButton = (node, label) => {
  if (node.tagName === "BUTTON" && node.textContent.includes(label)) return node;
  for (const child of node.children ?? []) {
    const hit = findButton(child, label);
    if (hit) return hit;
  }
  return null;
};

const until = async (fn, debug = () => "") => {
  for (let i = 0; i < 150; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(15);
  }
  assert.fail(`condition not reached: ${debug()}`);
};

test("modal notices restart their timer, preserve errors and ignore results from an old opening", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = documentFixture();
  const detail = fixture.ids.get("context-detail-dialog");
  const settings = fixture.ids.get("context-settings-dialog");
  const host = detail.querySelector(".context-dialog-feedback");
  const settingsHost = settings.querySelector(".context-dialog-feedback");
  host.ownerDocument = settingsHost.ownerDocument = fixture.document;
  const feedback = modalNotice(detail, host);
  const otherFeedback = modalNotice(settings, settingsHost);
  t.after(closeRouteModals);

  openModal(detail);
  const firstOpening = feedback.capture();
  firstOpening.show("第一次保存", "ok");
  t.mock.timers.tick(9_000);
  assert.match(host.textContent, /第一次保存/);
  firstOpening.show("再次保存", "ok");
  openModal(settings);
  otherFeedback.capture().show("需要修改设置", "error");
  t.mock.timers.tick(9_999);
  assert.match(host.textContent, /再次保存/);
  assert.doesNotMatch(settingsHost.textContent, /再次保存/);
  t.mock.timers.tick(1);
  assert.doesNotMatch(host.textContent, /再次保存/);
  assert.match(settingsHost.textContent, /需要修改设置/);

  firstOpening.show("即将关闭", "ok");
  closeModal(detail);
  openModal(detail);
  firstOpening.show("过期结果", "ok");
  assert.doesNotMatch(host.textContent, /即将关闭|过期结果/);
  feedback.capture().show("新弹窗结果", "ok");
  closeRouteModals();
  assert.equal(detail.open, false);
  assert.equal(settings.open, false);
  assert.doesNotMatch(host.textContent, /新弹窗结果/);
  assert.doesNotMatch(settingsHost.textContent, /需要修改设置/);
});

test("restored global context UI shares channel capacity for QQ and Web, keeps clean layout without redundant buttons, and supports session reader, long-term organize and centralized settings", async (t) => {
  let organizes = 0;
  const model = {
    chatContext: async () => "Web助手回复",
    compressContext: async (_model, _prompt, xml) => {
      if (!xml.includes("<short-term>")) {
        organizes++;
        const summary = /<summary id="([^"]+)" version="(\d+)">([\s\S]*?)<\/summary>/.exec(xml);
        const ref = /<person ref="([^"]+)">/.exec(xml)?.[1];
        return summary
          ? JSON.stringify({
              operations: [
                {
                  type: "update",
                  target: summary[1],
                  version: Number(summary[2]),
                  sources: [],
                  content: ref ? `[[person:${ref}]]精简确认里程碑。` : "Web精简经历。",
                },
              ],
            })
          : JSON.stringify({ operations: [] });
      }
      const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
      const ref = /sender="([^"]+)"/.exec(xml)?.[1];
      return JSON.stringify({
        operations: [
          {
            type: "create",
            sources,
            content: ref ? `[[person:${ref}]]讨论项目里程碑与联调细节安排。` : "Web渠道共享项目背景记录。",
          },
        ],
      });
    },
  };

  const store = new ConversationService(model, ":memory:");
  const meta = { observedAt: "2026-01-01T00:00:00Z", source: "test" };
  store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-secret", spaceType: "group", externalId: "group-a-secret", displayName: "星尘研发群", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "sender-secret", displayName: "小白", ...meta },
    membership: { displayName: "小白", ...meta },
  });
  store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-secret", spaceType: "group", externalId: "group-b-secret", displayName: "测试协作群", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "sender-b-secret", displayName: "阿青", ...meta },
    membership: { displayName: "阿青", ...meta },
  });
  store.people.observeIdentity({
    providerId: "qq",
    accountId: "bot-secret",
    identityType: "qq_c2c_user",
    scope: { kind: "account" },
    externalId: "c2c-secret",
    displayName: "小林",
    ...meta,
  });

  store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 2, organizeThreshold: 20000, autoOrganize: false });
  store.startContext();

  // Synthesize initial long-term entries in both Web and QQ
  const webA = store.create("架构讨论");
  const webB = store.create("接口联调");
  await store.submit(webA.id, randomUUID(), "确定恢复渠道上下文原有简洁设计");
  await until(() => store.library.entriesForConversation(webA.id).length === 1);

  store.recordQQ(
    { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "group-a-secret", senderId: "sender-secret", senderName: "小白", messageId: "ga-1", timestamp: new Date().toISOString(), content: "研发群计划消息" },
    "收到计划",
  );
  await until(() => store.library.overview().channels.find((c) => c.channelId === "qq-bot")?.entryCount === 1);

  // Restore default 50 capacity and add active short-term records across multiple QQ & Web sessions
  store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 50, organizeThreshold: 16000, autoOrganize: true });
  await store.submit(webB.id, randomUUID(), "补充联调记录");
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "group-b-secret", senderId: "sender-b-secret", senderName: "阿青", messageId: "gb-1", timestamp: new Date().toISOString(), content: "协作群待处理消息" });
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "private", conversationId: "c2c-secret", senderId: "c2c-secret", senderName: "小林", messageId: "p-1", timestamp: new Date().toISOString(), content: "私聊进度确认" });
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "unnamed-group-secret", senderId: "sender-u", messageId: "gu-1", timestamp: new Date().toISOString(), content: "未命名群消息" });

  const extensions = new ExtensionManager(process.cwd(), model, [webChatExtension, createQQBotExtension()]);
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: {
      restore: async () => {},
      shutdown: async () => {},
      availableTools: () => [],
      channelContextContracts: () =>
        extensions.channelContextContracts().map((item) => (item.channelId === "qq-bot" ? { ...item, installed: true } : item)),
    },
    modelService: model,
    conversationService: store,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  let serverAlive = true;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const prior = { document: globalThis.document, window: globalThis.window, location: globalThis.location, fetch: globalThis.fetch, Option: globalThis.Option };
  t.after(async () => {
    Object.assign(globalThis, prior);
    if (serverAlive) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      store.close();
    } catch {
      /* Already closed by server shutdown hook. */
    }
  });

  const fixture = documentFixture();
  const nativeFetch = globalThis.fetch;
  globalThis.Option = class Option {
    constructor(text, value) {
      this.tagName = "OPTION";
      this.textContent = String(text);
      this.value = String(value);
      this.children = [];
    }
  };
  globalThis.document = fixture.document;
  globalThis.location = { hash: "#/model/context" };
  globalThis.window = { addEventListener() {}, setInterval() {}, confirm: () => true };
  globalThis.fetch = (url, init = {}) => {
    if (!serverAlive) return Promise.reject(new Error("ECONNREFUSED"));
    return nativeFetch(new URL(url, origin), { ...init, headers: { ...init.headers, origin } });
  };

  const { initializeContextLibraryUI } = await import("../apps/web/dist/context-library-ui.js");
  initializeContextLibraryUI();

  const channelsEl = fixture.ids.get("global-channels");
  const entriesEl = fixture.ids.get("global-entries");
  await until(() => channelsEl.children.length === 2 && entriesEl.children.length === 2);

  // 1. Order: QQ first, Web second in both Channel Context and Long-Term Context
  assert.deepEqual(
    channelsEl.children.map((c) => c.dataset.channel),
    ["qq-bot", "web"],
  );
  assert.deepEqual(
    entriesEl.children.map((c) => c.dataset.channel),
    ["qq-bot", "web"],
  );

  // 2. Main page contains ZERO L0-L4, ZERO redundant action buttons or config status spam
  const visiblePageText =
    fixture.ids.get("global-overview").textContent +
    channelsEl.textContent +
    entriesEl.textContent +
    fixture.ids.get("context-jobs-bar").textContent;
  assert.doesNotMatch(
    visiblePageText,
    /L[0-4]|压缩等级|最高压缩层级|自动整理已开启|自动整理已关闭|整理阈值|域设置|渠道设置|开始整理|上下文记录/,
  );

  const qqCard = channelsEl.children[0];
  const webCard = channelsEl.children[1];

  // 3. QQ displays its 4 compact scopes (collapsed by default, no redundant "正常" on normal scope rows), while single-scope Web has no redundant default-scope container
  assert.equal(fixture.document.querySelectorAll("[data-context-open]").length, 1, "no duplicate settings button outside header");
  const overviewEl = fixture.ids.get("global-overview");
  assert.match(overviewEl.textContent, /总预算.*全局 XML/);
  assert.ok(overviewEl.querySelectorAll(".sd-thin-bar").length >= 1, "agent context metric renders thin budget bar");

  assert.equal(qqCard.querySelector(".context-capacity-current").textContent, "3");
  assert.equal(qqCard.querySelector(".context-capacity-max").textContent, "200");
  assert.equal(webCard.querySelector(".context-capacity-current").textContent, "2");
  assert.equal(webCard.querySelector(".context-capacity-max").textContent, "50");

  const qqScopeRows = qqCard.querySelectorAll(".context-scope-row");
  assert.equal(qqScopeRows.length, 4);
  assert.equal(webCard.querySelectorAll(".context-scope-row").length, 0, "single-scope Web must not render a redundant scope container");
  assert.ok(qqCard.querySelectorAll(".context-geo-trigger").length >= 5);
  assert.ok(webCard.querySelectorAll(".context-geo-trigger").length >= 1);
  assert.match(webCard.querySelector(".context-channel-notes").textContent, /触发 40 条 · 80%/);
  assert.match(qqCard.querySelector(".context-channel-notes").textContent, /4 个上下文域/);

  // Normal scope rows must NOT repeat "正常" (only the channel card header has [正常])
  for (const row of qqScopeRows) {
    const head = row.querySelector(".context-scope-row-head");
    assert.doesNotMatch(head.textContent, /正常/);
    assert.equal(row.querySelector(".context-scope-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(row.querySelector(".context-scope-detail").hidden, true);
  }

  assert.match(qqCard.textContent, /默认域（私聊）/);
  assert.match(qqCard.textContent, /星尘研发群/);
  assert.match(qqCard.textContent, /测试协作群/);
  assert.match(qqCard.textContent, /群聊 · [0-9a-f]{8}/);
  assert.doesNotMatch(qqCard.textContent, /group-a-secret|group-b-secret|c2c-secret|unnamed-group-secret|bot-secret/);
  assert.equal(findButton(qqCard, "开始整理"), null);
  assert.equal(findButton(qqCard, "长期上下文"), null);
  assert.equal(findButton(webCard, "开始整理"), null);
  assert.equal(findButton(webCard, "渠道设置"), null);

  // 3b. Expanding a scope reveals trigger condition & subordinate sessions, survives refresh, opens session reader, and collapses cleanly
  const privScopeRow = qqScopeRows.find((r) => r.textContent.includes("默认域（私聊）"));
  assert.ok(privScopeRow);
  const privToggle = privScopeRow.querySelector(".context-scope-toggle");
  privToggle.fire("click");
  assert.equal(privToggle.getAttribute("aria-expanded"), "true");
  assert.equal(privScopeRow.querySelector(".context-scope-detail").hidden, false);
  assert.match(privScopeRow.querySelector(".context-scope-detail").textContent, /触发 40 条 · 80%/);
  assert.match(privScopeRow.querySelector(".context-scope-detail").textContent, /小林/);

  // Refresh preserves expanded scope state
  fixture.refreshBtn.fire("click");
  await sleep(40);
  const refreshedPrivRow = qqCard.querySelectorAll(".context-scope-row").find((r) => r.textContent.includes("默认域（私聊）"));
  assert.equal(refreshedPrivRow.querySelector(".context-scope-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(refreshedPrivRow.querySelector(".context-scope-detail").hidden, false);

  // Clicking subordinate session inside expanded scope opens session reader modal
  const detail = fixture.ids.get("context-detail-dialog");
  const detailBody = fixture.ids.get("context-detail-content");
  const xiaolinBtn = refreshedPrivRow.querySelectorAll(".context-session").find((r) => r.textContent.includes("小林"));
  assert.ok(xiaolinBtn);
  xiaolinBtn.fire("click");
  await until(() => detail.open && detailBody.textContent.includes("私聊进度确认"));
  detail.close();

  // Collapsing the scope hides detail panel again
  refreshedPrivRow.querySelector(".context-scope-toggle").fire("click");
  assert.equal(refreshedPrivRow.querySelector(".context-scope-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(refreshedPrivRow.querySelector(".context-scope-detail").hidden, true);

  // 4. Clicking a Web session row opens the single-column Context Records log directly
  const webARow = webCard.querySelectorAll(".context-session").find((r) => r.textContent.includes("架构讨论"));
  assert.ok(webARow);
  webARow.fire("click");
  await until(() => detail.open && detailBody.textContent.includes("确定恢复渠道上下文原有简洁设计"));
  assert.ok(detail.classList.contains("is-session-reader"));
  assert.match(fixture.ids.get("context-detail-subtitle").textContent, /渠道共享容量 2\/50 条/);
  assert.match(detailBody.textContent, /原始历史记录/);
  assert.match(detailBody.textContent, /已综合 → 长期经历 v1/);
  const rawToggle = findButton(detailBody, "原始记录字段");
  const msgToggle = findButton(detailBody, "消息记录");
  assert.ok(rawToggle && msgToggle && findButton(detailBody, "复制记录"));
  rawToggle.fire("click");
  assert.equal(rawToggle.getAttribute("aria-pressed"), "true");
  assert.match(detailBody.textContent, /序号 #/);
  msgToggle.fire("click");
  assert.equal(msgToggle.getAttribute("aria-pressed"), "true");
  detail.close();

  // 5. Clicking QQ in the standalone Long-Term Context section shows prose-first entries, collapsible sources & person refs, standalone preview, and manual organize
  const qqLongTile = entriesEl.children[0];
  assert.match(qqLongTile.textContent, /QQ/);
  assert.match(qqLongTile.textContent, /1 条/);
  qqLongTile.fire("click");
  await until(() => detail.open && detailBody.textContent.includes("小白讨论项目里程碑与联调细节安排。"));
  assert.ok(detail.classList.contains("sd-dialog-preview"));
  assert.doesNotMatch(detailBody.textContent, /\[\[person:|sender-secret/);
  assert.match(detailBody.textContent, /人物引用/);
  assert.match(detailBody.textContent, /来源记录/);

  // Expand default-collapsed sources disclosure to lazy-load source messages
  const sourceDisclosure = detailBody.querySelectorAll(".sd-preview-disclosure").find((d) => d.textContent.includes("来源记录"));
  assert.ok(sourceDisclosure && !sourceDisclosure.open);
  sourceDisclosure.open = true;
  sourceDisclosure.fire("toggle");
  await until(() => sourceDisclosure.textContent.includes("研发群计划消息"));

  assert.equal(findButton(detailBody, "追溯来源"), null);
  assert.ok(findButton(detailBody, "清除此上下文"));
  assert.ok(findButton(detailBody, "复制摘要"));
  assert.ok(findButton(detailBody, "单独预览"));

  const orgBtn = findButton(detailBody, "开始整理");
  assert.ok(orgBtn);
  orgBtn.fire("click");
  await until(() => organizes === 1 && detailBody.textContent.includes("小白精简确认里程碑。"));
  const detailFeedback = detail.querySelector(".context-dialog-feedback");
  assert.match(detailFeedback.textContent, /长期整理任务已启动/);
  assert.doesNotMatch(fixture.ids.get("global-feedback").textContent, /长期整理任务已启动/);
  findButton(detailFeedback, "×").fire("click");
  assert.doesNotMatch(detailFeedback.textContent, /长期整理任务已启动/);
  detail.close();

  // 6. Centralized Context Settings dialog updates default capacity, trigger ratio, per-channel overrides, threshold and auto-organize
  fixture.settingsBtn.fire("click");
  const settingsDialog = fixture.ids.get("context-settings-dialog");
  assert.ok(settingsDialog.open);
  const qqCapInput = fixture.ids.get("context-channel-cap-qq-bot");
  const webCapInput = fixture.ids.get("context-channel-cap-web");
  const qqRatioInput = fixture.ids.get("context-channel-ratio-qq-bot");
  const qqThresholdInput = fixture.ids.get("context-channel-threshold-qq-bot");
  assert.ok(qqCapInput && webCapInput && qqRatioInput && qqThresholdInput);

  const timeoutInput = fixture.ids.get("context-timeout");
  assert.equal(timeoutInput.value, "180");

  timeoutInput.value = "240";
  fixture.ids.get("context-capacity").value = "60";
  fixture.ids.get("context-trigger-ratio").value = "75";
  qqCapInput.value = "80";
  qqRatioInput.value = "50";
  qqThresholdInput.value = "20000";
  webCapInput.value = "35";
  fixture.ids.get("context-organize-threshold").value = "12000";
  fixture.ids.get("context-auto-organize").checked = false;
  fixture.ids.get("context-settings").fire("submit");

  await until(
    () =>
      qqCard.querySelector(".context-capacity-max").textContent === "320" &&
      webCard.querySelector(".context-capacity-max").textContent === "35",
  );
  assert.equal(store.library.settings().timeoutMs, 240_000);
  assert.equal(store.library.settings().capacity, 60);
  assert.equal(store.library.settings().triggerRatio, 75);
  assert.equal(store.library.settings().organizeThreshold, 12000);
  assert.equal(store.library.settings().autoOrganize, false);
  const qqOverview = store.library.overview().channels.find((c) => c.channelId === "qq-bot");
  assert.equal(qqOverview.triggerRatio, 50);
  assert.equal(qqOverview.organizeThreshold, 20000);
  const settingsFeedback = settingsDialog.querySelector(".context-dialog-feedback");
  await until(() => settingsFeedback.textContent.includes("设置已保存"));
  assert.doesNotMatch(fixture.ids.get("global-feedback").textContent, /设置已保存/);
  settingsDialog.close();
  assert.doesNotMatch(settingsFeedback.textContent, /设置已保存/);

  // 6b. Task row opens Master-Detail Attempt Explorer with 4 tabs (详情 | 提示词 | 输入 | 输出), live selection preservation, and in-progress vs legacy states
  const webScopeId = store.library.overview().scopes.find((s) => s.channelId === "web").id;
  store.db
    .prepare(
      "INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at,finished_at) VALUES('00000000-0000-4000-8000-000000000099',?,'synthesize','done','{}',2,'2026-10-01T00:00:00Z',NULL)",
    )
    .run(webScopeId);
  store.db
    .prepare(
      "INSERT INTO context_library_attempts(id,job_id,attempt_number,status,snapshot,record_count,entry_count,input_bytes,started_at,finished_at) VALUES('00000000-0000-4000-8000-000000000098','00000000-0000-4000-8000-000000000099',1,'done','{}',2,0,300,'2026-10-01T00:00:00Z','2026-10-01T00:00:01Z')",
    )
    .run();
  store.db
    .prepare(
      "INSERT INTO context_library_attempts(id,job_id,attempt_number,status,snapshot,record_count,entry_count,input_bytes,started_at,finished_at) VALUES('00000000-0000-4000-8000-000000000097','00000000-0000-4000-8000-000000000099',2,'processing','{\"modelId\":\"test-model\",\"requestStream\":true,\"promptText\":\"sys prompt\",\"inputText\":\"<ctx/>\"}',2,0,320,'2026-10-01T00:00:02Z',NULL)",
    )
    .run();
  fixture.refreshBtn.fire("click");
  await until(() => fixture.ids.get("context-show-completed").textContent.includes("(4)"));

  fixture.ids.get("context-show-completed").fire("click");
  const jobsEl = fixture.ids.get("global-jobs");
  const jobRows = jobsEl.querySelectorAll(".context-job-row");
  assert.ok(jobRows.length >= 2);
  const recentRow = jobRows.find((r) => r.dataset.jobId !== "00000000-0000-4000-8000-000000000099");
  assert.match(recentRow.textContent, /Attempt ×/);
  recentRow.fire("click");
  await until(() => detail.open && detailBody.querySelector('[data-payloads-loaded="true"]') !== null);
  assert.ok(!detail.classList.contains("is-session-reader"));
  assert.ok(detail.classList.contains("sd-dialog-wide"));
  assert.ok(detail.classList.contains("is-diag-workbench"));
  assert.match(detailBody.textContent, /Task ID/);
  assert.match(detailBody.textContent, /#1/);
  assert.match(detailBody.textContent, /模型test-model/);
  assert.match(detailBody.textContent, /有效超时/);
  assert.match(detailBody.textContent, /输出大小/);
  assert.match(detailBody.textContent, /服务退避状态/);
  // Detail tab does NOT mount giant <pre> payloads simultaneously; switching tabs mounts one payload at a time
  assert.equal(detailBody.querySelectorAll(".context-attempt-pre").length, 0);
  detailBody.querySelector('[data-attempt-tab="prompt"]').fire("click");
  assert.equal(detailBody.querySelectorAll(".context-attempt-pre").length, 1);
  assert.equal(detailBody.querySelectorAll(".context-copy-btn").length, 1);
  detailBody.querySelector('[data-attempt-tab="input"]').fire("click");
  assert.equal(detailBody.querySelectorAll(".context-attempt-pre").length, 1);
  detailBody.querySelector('[data-attempt-tab="output"]').fire("click");
  assert.equal(detailBody.querySelectorAll(".context-attempt-pre").length, 1);
  detail.close();

  // Multi-attempt job: in-progress #2 distinguishes "正在执行（尚未产生）" (never "历史数据未记录"), historical #1 shows "本次执行未记录模型输出", and live refresh preserves user selection!
  const legacyRow = jobRows.find((r) => r.dataset.jobId === "00000000-0000-4000-8000-000000000099");
  assert.ok(legacyRow);
  legacyRow.fire("click");
  await until(
    () =>
      detail.open &&
      detailBody.querySelector('[data-payloads-loaded="true"]') !== null &&
      detailBody.textContent.includes("#2 · 短期综合"),
  );
  assert.match(detailBody.textContent, /正在执行（尚未产生）/);
  assert.doesNotMatch(detailBody.textContent, /历史数据未记录/);

  // Select historical Attempt #1 and switch to "输出" tab
  detailBody.querySelector('[data-attempt-id="00000000-0000-4000-8000-000000000098"]').fire("click");
  detailBody.querySelector('[data-attempt-tab="output"]').fire("click");
  assert.match(detailBody.textContent, /#1 · 短期综合/);
  assert.match(detailBody.textContent, /本次执行未记录模型输出/);

  // Insert Attempt #3 and refresh while workbench modal is open -> #3 appears in list while #1 + "输出" tab remain selected!
  store.db
    .prepare(
      "INSERT INTO context_library_attempts(id,job_id,attempt_number,status,snapshot,record_count,entry_count,input_bytes,started_at,finished_at) VALUES('00000000-0000-4000-8000-000000000096','00000000-0000-4000-8000-000000000099',3,'done','{\"modelId\":\"test-model\"}',2,0,330,'2026-10-01T00:00:05Z','2026-10-01T00:00:06Z')",
    )
    .run();
  fixture.refreshBtn.fire("click");
  await until(() => detailBody.querySelector('[data-attempt-id="00000000-0000-4000-8000-000000000096"]') !== null);
  assert.match(detailBody.querySelector(".sd-attempt-detail-head").textContent, /#1 · 短期综合/);
  assert.equal(detailBody.querySelector('[data-attempt-tab="output"]').getAttribute("aria-selected"), "true");
  detail.close();

  // 7. Stale cache indicator when refresh fails after data was loaded
  serverAlive = false;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fixture.refreshBtn.fire("click");
  await until(() => fixture.root.dataset.stale === "true");
  assert.match(fixture.ids.get("global-feedback").textContent, /数据已过期.*缓存/);
});
