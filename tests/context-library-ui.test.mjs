import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";

// Lightweight DOM harness verifying real component rendering and interactions over real HTTP.
function documentFixture() {
  const ids = new Map();
  class Element {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.id = "";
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
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    set innerHTML(html) {
      this._html = html;
      this._text = "";
      this.children = [];
      const created = [];
      for (const match of html.matchAll(/<([a-z0-9]+)\b([^>]*)>/gi)) {
        const el = new Element(match[1]);
        const attrs = match[2] ?? "";
        const idMatch = /\bid="([^"]+)"/i.exec(attrs);
        const classMatch = /\bclass="([^"]+)"/i.exec(attrs);
        const nameMatch = /\bname="([^"]+)"/i.exec(attrs);
        const openMatch = /\bdata-context-open="([^"]+)"/i.exec(attrs);
        const roleMatch = /\brole="([^"]+)"/i.exec(attrs);
        const closeMatch = /\bdata-context-close\b/i.exec(attrs);
        if (classMatch) el.className = classMatch[1];
        if (idMatch) {
          el.id = idMatch[1];
          ids.set(el.id, el);
        }
        if (openMatch) el.dataset.contextOpen = openMatch[1];
        if (roleMatch) el.setAttribute("role", roleMatch[1]);
        if (closeMatch) el.dataset.contextClose = "";
        if (nameMatch) {
          el.name = nameMatch[1];
          if (this.tagName === "FORM") this.elements.items.set(nameMatch[1], el);
          const settingsForm = ids.get("context-settings");
          if (settingsForm) settingsForm.elements.items.set(nameMatch[1], el);
        }
        el.parent = this;
        created.push(el);
      }
      this.children = created;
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
      if (selector === "[data-context-open]") return Boolean(this.dataset.contextOpen !== undefined);
      if (selector === "[data-context-close]") return Boolean(this.dataset.contextClose !== undefined);
      if (selector === "[role=status]") return this.getAttribute("role") === "status";
      if (selector === "p") return this.tagName === "P";
      if (selector === ".context-channel-heading h3") return this.tagName === "H3" && this.parent?.parent?.classList?.contains("context-channel-heading");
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
    }
  }
  const docRoot = new Element("body");
  const header = new Element("div");
  header.setAttribute("id", "context-header-actions");
  const settingsBtn = new Element("button");
  settingsBtn.dataset.contextOpen = "context-settings-dialog";
  const refreshBtn = new Element("button");
  refreshBtn.setAttribute("id", "global-refresh");
  header.append(settingsBtn, refreshBtn);
  const root = new Element("div");
  root.setAttribute("id", "global-content");
  root.className = "global-context-panel";
  docRoot.append(header, root);

  return {
    root,
    ids,
    settingsBtn,
    refreshBtn,
    document: {
      hidden: false,
      getElementById: (id) => ids.get(id) ?? null,
      createElement: (tag) => new Element(tag),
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

test("channel context UI aggregates scopes, keeps Web unsubdivided, renders named QQ scopes, inspects records and flags stale cache", async (t) => {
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

  store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 2, organizeThreshold: 20000, autoOrganize: true });
  store.startContext();

  // Web default scope contains multiple conversations without exposing a scope list
  const webA = store.create("架构讨论");
  const webB = store.create("接口联调");
  await store.submit(webA.id, randomUUID(), "确定新的渠道与上下文域关系");
  await until(() => store.library.entriesForConversation(webA.id).length === 1);
  store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 10, organizeThreshold: 20000, autoOrganize: true });
  await store.submit(webB.id, randomUUID(), "补充联调记录");

  // QQ scopes: Group A (synthesized), Group B (short-term active), Private C2C (short-term active), Unnamed group fallback
  store.library.configureScope(
    store.library.bindConversation({ channelId: "qq-bot", starcoreId: "qq-bot", instanceId: "bot-secret", conversationId: (() => {
      store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "group-a-secret", senderId: "sender-secret", senderName: "小白", messageId: "ga-1", timestamp: new Date().toISOString(), content: "研发群计划消息" }, "收到计划");
      return store.library.overview().scopes.find((s) => s.channelId === "qq-bot").conversations[0].id;
    })() }, "conversation"),
    { capacity: 2, organizeThreshold: 18000, autoOrganize: false },
  );
  await until(() => store.library.overview().scopes.some((s) => s.channelId === "qq-bot" && s.entryCount === 1));

  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "group-b-secret", senderId: "sender-b-secret", senderName: "阿青", messageId: "gb-1", timestamp: new Date().toISOString(), content: "协作群待处理消息" });
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "private", conversationId: "c2c-secret", senderId: "c2c-secret", senderName: "小林", messageId: "p-1", timestamp: new Date().toISOString(), content: "私聊进度确认" });
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "unnamed-group-secret", senderId: "sender-u", messageId: "gu-1", timestamp: new Date().toISOString(), content: "未命名群消息" });
  store.recordQQ({ channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "extra-group-secret", senderId: "sender-e", messageId: "ge-1", timestamp: new Date().toISOString(), content: "第五个群消息" });

  // Verify custom Starcore contracts: unsubdivided vs subdivided
  store.library.registerStarcoreContracts([
    { starcoreId: "custom-flat", channelId: "custom-flat", name: "自定义直管渠道", scopeStrategy: "channel", installed: true },
  ]);

  const extensions = new ExtensionManager(process.cwd(), model, [webChatExtension, createQQBotExtension()]);
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: {
      restore: async () => {},
      shutdown: async () => {},
      availableTools: () => [],
      channelContextContracts: () => [
        ...extensions.channelContextContracts(),
        { starcoreId: "custom-flat", channelId: "custom-flat", name: "自定义直管渠道", scopeStrategy: "channel", installed: true },
      ],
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
  await until(() => channelsEl.children.length === 3);

  // 1. Channel-first hierarchy & no L0-L4 or "默认上下文域" / "QQ · 会话域"
  const fullText = fixture.root.textContent;
  assert.doesNotMatch(fullText, /L[0-4]|压缩等级|最高压缩层级|默认上下文域|渠道域|QQ · 会话域/);

  const webCard = channelsEl.children.find((c) => c.dataset.channel === "web");
  const qqCard = channelsEl.children.find((c) => c.dataset.channel === "qq-bot");
  const flatCard = channelsEl.children.find((c) => c.dataset.channel === "custom-flat");
  assert.ok(webCard && qqCard && flatCard);

  // 2. Web channel: unsubdivided, holds both conversations, direct channel controls
  assert.equal(webCard.querySelectorAll(".context-scope-item").length, 0);
  assert.match(webCard.textContent, /架构讨论/);
  assert.match(webCard.textContent, /接口联调/);
  assert.ok(findButton(webCard, "渠道设置"));
  assert.ok(findButton(webCard, "开始整理"));

  // 3. QQ channel: aggregated totals match sum of its 5 independent scopes, folds >4 scopes with expand button, displays real group/private names + fallback
  const apiOverview = await (await nativeFetch(`${origin}/api/v1/context`)).json();
  const qqApi = apiOverview.channels.find((c) => c.channelId === "qq-bot");
  assert.equal(qqApi.subdivided, true);
  assert.equal(qqApi.scopes.length, 5);
  assert.equal(qqApi.shortCount, qqApi.scopes.reduce((s, item) => s + item.shortCount, 0));
  assert.equal(qqApi.capacity, qqApi.scopes.reduce((s, item) => s + item.capacity, 0));
  assert.equal(qqApi.longBytes, qqApi.scopes.reduce((s, item) => s + item.longBytes, 0));

  assert.equal(qqCard.querySelectorAll(".context-scope-item").length, 4);
  const expandBtn = findButton(qqCard, "展开全部 (5)");
  assert.ok(expandBtn);
  assert.ok(findButton(qqCard, "全部域面板"));
  expandBtn.fire("click");
  assert.equal(qqCard.querySelectorAll(".context-scope-item").length, 5);
  assert.match(qqCard.textContent, /星尘研发群/);
  assert.match(qqCard.textContent, /测试协作群/);
  assert.match(qqCard.textContent, /小林/);
  assert.match(qqCard.textContent, /群聊 · [0-9a-f]{8}/);
  assert.doesNotMatch(qqCard.textContent, /group-a-secret|group-b-secret|c2c-secret|unnamed-group-secret|extra-group-secret|bot-secret/);
  assert.equal(findButton(qqCard.querySelector(".context-channel-actions"), "渠道设置"), null);

  // 4. Direct Web channel settings update over PUT /api/v1/context/channels/web/settings
  findButton(webCard, "渠道设置").fire("click");
  const detail = fixture.ids.get("context-detail-dialog");
  const detailBody = fixture.ids.get("context-detail-content");
  const webForm = detailBody.children[0];
  webForm.elements.namedItem("capacity").value = "25";
  webForm.elements.namedItem("organizeThreshold").value = "28000";
  webForm.elements.namedItem("autoOrganize").value = "off";
  webForm.fire("submit");
  await until(
    () => !detail.open && webCard.textContent.includes("28,000 B") && webCard.textContent.includes("自动整理已关闭"),
    () => JSON.stringify({ open: detail.open, status: webForm.querySelector("[role=status]")?.textContent, webText: webCard.textContent }),
  );
  assert.equal(webCard.querySelector(".context-capacity-max").textContent, "25");

  // 5. Targeted manual organize & independent threshold on actual QQ group scope ("星尘研发群")
  const groupARow = qqCard.querySelectorAll(".context-scope-item").find((r) => r.textContent.includes("星尘研发群"));
  findButton(groupARow, "域设置").fire("click");
  const scopeForm = detailBody.children[0];
  scopeForm.elements.namedItem("capacity").value = "15";
  scopeForm.elements.namedItem("organizeThreshold").value = "9000";
  scopeForm.elements.namedItem("autoOrganize").value = "on";
  scopeForm.fire("submit");
  await until(() => !detail.open && qqCard.textContent.includes("9,000 B"));

  const refreshedGroupARow = qqCard.querySelectorAll(".context-scope-item").find((r) => r.textContent.includes("星尘研发群"));
  findButton(refreshedGroupARow, "开始整理").fire("click");
  await until(() => organizes === 1 && store.library.overview().jobs.some((j) => j.kind === "organize" && j.status === "done"));
  fixture.refreshBtn.fire("click");
  await until(() => qqCard.textContent.includes("最近整理："));

  // 6. Context Records reader: distinguishes active short-term vs raw history + linked long-term entry, and switches conversations
  findButton(webCard, "上下文记录").fire("click");
  await until(() => detailBody.textContent.includes("补充联调记录"));
  assert.match(detailBody.textContent, /活跃短期上下文/);
  const convSelect = detailBody.querySelector("select");
  assert.ok(convSelect);
  convSelect.value = webA.id;
  convSelect.fire("change");
  await until(() => detailBody.textContent.includes("确定新的渠道与上下文域关系"));
  assert.match(detailBody.textContent, /原始历史记录/);
  assert.match(detailBody.textContent, /已综合 → 长期条目 v1/);
  detail.close();

  // Open Group A long-term context & verify resolved person name and provenance trace
  const latestGroupARow = qqCard.querySelectorAll(".context-scope-item").find((r) => r.textContent.includes("星尘研发群"));
  findButton(latestGroupARow, "长期上下文").fire("click");
  await until(() => detailBody.textContent.includes("小白精简确认里程碑。"));
  assert.doesNotMatch(detailBody.textContent, /\[\[person:|sender-secret/);
  findButton(detailBody, "追溯来源").fire("click");
  await until(() => detailBody.textContent.includes("研发群计划消息") && detailBody.textContent.includes("收到计划"));
  detail.close();

  // 7. Stale cache indicator when refresh fails after data was loaded
  serverAlive = false;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fixture.refreshBtn.fire("click");
  await until(() => fixture.root.dataset.stale === "true");
  assert.match(fixture.ids.get("global-feedback").textContent, /数据已过期.*缓存/);
});
