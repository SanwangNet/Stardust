import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { captureLibraryRecord, commitContextLibraryPlan } from "../apps/server/dist/context-library.js";
import { routeContextLibrary } from "../apps/server/dist/context-library-api.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { prepareLibraryQQContext, prepareLibraryWebContext } from "../apps/server/dist/context-library-prepare.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { qqKeys, recordQQ } from "../apps/server/dist/history-provenance.js";
import { LogService } from "../apps/server/dist/logger.js";

async function until(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(20);
  }
  throw new Error("TIMED_OUT");
}

function tempEnv(t, prefix = "unified-scope-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { dir, dbPath: join(dir, "test.sqlite"), defer: (fn) => cleanups.push(fn) };
}

const baseTs = Date.now() - 120_000;
const makeQQMsg = (n, overrides = {}) => ({
  channelId: "qq-bot",
  identityAccountId: "bot-main",
  conversationType: "group",
  conversationId: "group-alpha",
  senderId: `u-${(n % 3) + 1}`,
  senderName: `成员${(n % 3) + 1}`,
  messageId: `m-${n}-${randomUUID().slice(0, 8)}`,
  timestamp: new Date(baseTs + n * 1000).toISOString(),
  content: `第 ${n} 条测试消息，包含完整讨论上下文以便验证独立作用域触发与隔离。`,
  ...overrides,
});

test("Items 1, 2, 3, 11: Default scope fallback, dynamic Host scope registration, idempotency, and user overrides surviving re-registration", async (t) => {
  const { dir, dbPath, defer } = tempEnv(t, "host-dynamic-scope-");
  let capturedHost;

  const customDynamicStarcore = {
    manifest: {
      id: "matrix-bridge",
      name: "Matrix 桥接星核",
      version: "1.0.0",
      description: "测试动态申请独立上下文域的星核。",
      fields: [{ key: "accountId", env: "MATRIX_ACCOUNT_ID", label: "Account", sensitive: false, required: true }],
      capabilities: {
        channel: { channelId: "matrix-bridge", name: "Matrix", description: "Matrix" },
      },
      services: [{ service: "channel", permissions: ["context_scope"] }],
      context: {
        channelId: "matrix-bridge",
        displayName: "Matrix",
        shortTermCapacity: 60,
        synthesisTrigger: { type: "ratio", value: 75 },
        longTermCapacity: 14000,
      },
    },
    bindings: {
      createInstance(ctx) {
        capturedHost = ctx.services.channel;
        return {
          start() {
            ctx.setRuntimeState("running");
          },
          stop() {},
        };
      },
    },
  };

  const defaultOnlyStarcore = {
    manifest: {
      id: "memo-channel",
      name: "备忘渠道星核",
      version: "1.0.0",
      description: "未申请独立域、使用默认上下文域的星核。",
      fields: [],
      capabilities: {
        channel: { channelId: "memo-channel", name: "备忘渠道星核", description: "" },
      },
    },
    bindings: {
      createInstance(ctx) {
        return {
          start() {
            ctx.setRuntimeState("running");
          },
          stop() {},
        };
      },
    },
  };

  const model = {
    chat: async () => "ok",
    chatContext: async () => "ok",
    compressContext: async () => JSON.stringify({ operations: [] }),
  };

  const store = new ConversationService(model, dbPath);
  defer(() => store.close());
  const extRoot = join(dir, "ext");
  mkdirSync(extRoot, { recursive: true });
  const extensions = new ExtensionManager(extRoot, model, [webChatExtension, customDynamicStarcore, defaultOnlyStarcore], new LogService(50, () => {}));
  defer(() => extensions.shutdown());

  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: extensions,
    modelService: model,
    conversationService: store,
    startConversations: true,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  defer(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  // Item 1: Starcore without dynamic scope requests uses its default Context Scope (Core fallback 50 / 80% / 16000)
  await extensions.install("memo-channel");
  await extensions.enable("memo-channel");
  const defaultRes = store.library.ensureStarcoreScope({
    starcoreId: "memo-channel",
    scopeKey: "default",
    conversation: { conversationType: "private", conversationId: "memo-conv-1" },
  });
  const memoScope = store.library.overview().scopes.find((s) => s.id === defaultRes.scopeId);
  assert.ok(memoScope);
  assert.equal(memoScope.mode, "channel");
  assert.equal(memoScope.capacity, 50);
  assert.deepEqual(memoScope.trigger, { type: "ratio", value: 80 });
  assert.equal(memoScope.triggerCount, 40);
  assert.equal(memoScope.organizeThreshold, 16000);

  // Item 2: Dynamic runtime scope registration via ChannelHost.ensureContextScope
  await extensions.install("matrix-bridge");
  await extensions.saveConfig("matrix-bridge", { accountId: "mx-acct-1" });
  await extensions.enable("matrix-bridge");
  assert.ok(capturedHost?.ensureContextScope);

  const roomA1 = await capturedHost.ensureContextScope({
    scopeKey: "room:!alpha:example.org",
    displayName: "Alpha 架构讨论室",
    defaults: {
      shortTermCapacity: 80,
      synthesisTrigger: { type: "count", value: 25 },
      longTermCapacity: 20000,
    },
    conversation: { conversationType: "group", conversationId: "mx-room-alpha" },
  });
  const roomB1 = await capturedHost.ensureContextScope({
    scopeKey: "room:!beta:example.org",
    displayName: "Beta 运维室",
    conversation: { conversationType: "group", conversationId: "mx-room-beta" },
  });
  assert.notEqual(roomA1.scopeId, roomB1.scopeId);

  // Item 3: Idempotency on repeated requests for the same scope
  const roomA2 = await capturedHost.ensureContextScope({
    scopeKey: "room:!alpha:example.org",
    displayName: "Alpha 架构讨论室",
    conversation: { conversationType: "group", conversationId: "mx-room-alpha" },
  });
  assert.equal(roomA2.scopeId, roomA1.scopeId);

  let matrixScopes = store.library.overview().scopes.filter((s) => s.channelId === "matrix-bridge");
  assert.equal(matrixScopes.length, 2);

  const alphaScope = matrixScopes.find((s) => s.id === roomA1.scopeId);
  const betaScope = matrixScopes.find((s) => s.id === roomB1.scopeId);
  // Alpha uses its Level 4 scope-declared defaults (80 / count 25 / 20000); Beta inherits Level 5 Starcore defaults (60 / ratio 75% -> 45 / 14000)
  assert.equal(alphaScope.capacity, 80);
  assert.deepEqual(alphaScope.trigger, { type: "count", value: 25 });
  assert.equal(alphaScope.triggerCount, 25);
  assert.equal(betaScope.capacity, 60);
  assert.deepEqual(betaScope.trigger, { type: "ratio", value: 75 });
  assert.equal(betaScope.triggerCount, 45);

  // Starcore cannot hijack a Web conversation through ensureContextScope
  const webConv = store.create("Web 私密对话");
  await assert.rejects(
    capturedHost.ensureContextScope({
      scopeKey: "hijack-attempt",
      conversation: { conversationType: "group", conversationId: webConv.id },
    }),
    /INVALID_CONTEXT_SCOPE/,
  );

  // Item 11: User saves scope override on Alpha -> Starcore re-registers Alpha with new displayName & defaults -> User override is NEVER overwritten!
  store.library.configureScope(roomA1.scopeId, {
    capacity: 40,
    trigger: { type: "count", value: 15 },
    organizeThreshold: 24000,
  });
  const roomARenamed = await capturedHost.ensureContextScope({
    scopeKey: "room:!alpha:example.org",
    displayName: "Alpha 架构讨论室（已改名）",
    defaults: {
      shortTermCapacity: 100,
      synthesisTrigger: { type: "ratio", value: 90 },
      longTermCapacity: 12000,
    },
    conversation: { conversationType: "group", conversationId: "mx-room-alpha" },
  });
  assert.equal(roomARenamed.scopeId, roomA1.scopeId);
  const alphaAfterReReg = store.library.overview().scopes.find((s) => s.id === roomA1.scopeId);
  assert.equal(alphaAfterReReg.title, "Alpha 架构讨论室（已改名）");
  assert.equal(alphaAfterReReg.capacity, 40);
  assert.deepEqual(alphaAfterReReg.trigger, { type: "count", value: 15 });
  assert.equal(alphaAfterReReg.triggerCount, 15);
  assert.equal(alphaAfterReReg.organizeThreshold, 24000);
});

test("Items 4, 5, 6, 7, 8, 9, 10: QQ group scopes, rename stability, multi-bot isolation, 6-level atomic policy inheritance, ratio & count triggers, and conflict rejection", async (t) => {
  const { dbPath, defer } = tempEnv(t, "qq-policy-triggers-");
  const store = new ConversationService({ chatContext: async () => "ok" }, dbPath);
  defer(() => store.close());

  const callApi = (method, pathname, body) =>
    routeContextLibrary({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      library: store.library,
      readBody: async () => body,
    });

  // Enable modelId so triggerCount creates pending synthesis Tasks
  const base = store.library.settings();
  store.library.configure({
    ...base,
    modelId: "mock-synth-model",
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });

  const meta = { observedAt: "2026-03-01T00:00:00Z", source: "test" };
  store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-1", spaceType: "group", externalId: "grp-1", displayName: "初版群名称", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "u-1", displayName: "阿白", ...meta },
    membership: { displayName: "阿白", ...meta },
  });

  // Item 4 & 6: Group 1 (bot-1), Group 2 (bot-1), Group 1 under DIFFERENT Bot (bot-2), and two Private chats (bot-1)
  store.recordQQ(makeQQMsg(1, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  store.recordQQ(makeQQMsg(2, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-2", senderId: "u-2" }));
  store.recordQQ(makeQQMsg(3, { identityAccountId: "bot-2", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  store.recordQQ(makeQQMsg(4, { identityAccountId: "bot-1", conversationType: "private", conversationId: "priv-u1", senderId: "priv-u1" }));
  store.recordQQ(makeQQMsg(5, { identityAccountId: "bot-1", conversationType: "private", conversationId: "priv-u2", senderId: "priv-u2" }));

  const cGrp1Bot1 = qqKeys(makeQQMsg(1, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1" })).conversationId;
  const cGrp2Bot1 = qqKeys(makeQQMsg(2, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-2" })).conversationId;
  const cGrp1Bot2 = qqKeys(makeQQMsg(3, { identityAccountId: "bot-2", conversationType: "group", conversationId: "grp-1" })).conversationId;
  const cPriv1 = qqKeys(makeQQMsg(4, { identityAccountId: "bot-1", conversationType: "private", conversationId: "priv-u1" })).conversationId;
  const cPriv2 = qqKeys(makeQQMsg(5, { identityAccountId: "bot-1", conversationType: "private", conversationId: "priv-u2" })).conversationId;

  const sGrp1Bot1 = store.library.access.scopeForConversation(cGrp1Bot1);
  const sGrp2Bot1 = store.library.access.scopeForConversation(cGrp2Bot1);
  const sGrp1Bot2 = store.library.access.scopeForConversation(cGrp1Bot2);
  const sPriv1 = store.library.access.scopeForConversation(cPriv1);
  const sPriv2 = store.library.access.scopeForConversation(cPriv2);

  // Different groups get distinct scopes; different bots with same group ID get distinct scopes; private chats share QQ default scope!
  assert.notEqual(sGrp1Bot1, sGrp2Bot1);
  assert.notEqual(sGrp1Bot1, sGrp1Bot2);
  assert.notEqual(sGrp1Bot1, sPriv1);
  assert.equal(sPriv1, sPriv2);

  // Private chats sharing QQ default scope are globally perceived as distinct conversations while redacting platform keys!
  const priv2Snap = await store.context.forQQ(
    makeQQMsg(6, { identityAccountId: "bot-1", conversationType: "private", conversationId: "priv-u2", senderId: "priv-u2", content: "私聊2当前问题" }),
  ).prepare();
  assert.match(JSON.stringify(priv2Snap.messages), /第 4 条测试消息/);
  assert.doesNotMatch(JSON.stringify(priv2Snap.messages), /priv-u1|priv-u2|bot-1/);

  // Item 5: Group rename updates display title ONLY and NEVER creates a new scope or changes scopeId
  store.people.upsertSpace({
    providerId: "qq",
    accountId: "bot-1",
    spaceType: "group",
    externalId: "grp-1",
    displayName: "改名后的星尘研发群",
    observedAt: "2026-03-02T00:00:00Z",
    source: "test",
  });
  store.recordQQ(makeQQMsg(7, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  assert.equal(store.library.access.scopeForConversation(cGrp1Bot1), sGrp1Bot1);
  assert.match(store.library.overview().scopes.find((s) => s.id === sGrp1Bot1).title, /改名后的星尘研发群/);

  // Item 7, 8, 9: Per-scope independent capacity, Ratio trigger vs Fixed Count trigger, and atomic 6-level inheritance
  // Set Global override: capacity 60, count 20
  assert.equal(
    (
      await callApi("PUT", "/api/v1/context/settings", {
        ...store.library.settings(),
        capacity: 60,
        trigger: { type: "count", value: 20 },
      })
    ).status,
    200,
  );
  // Set QQ Starcore override: capacity 50, ratio 80% (triggers at 40) -> atomic trigger replaces Global's count:20 without splicing!
  assert.equal(
    (
      await callApi("PUT", "/api/v1/context/starcores/qq-bot/settings", {
        capacity: 50,
        trigger: { type: "ratio", value: 80 },
      })
    ).status,
    200,
  );
  let grp2View = store.library.overview().scopes.find((s) => s.id === sGrp2Bot1);
  assert.equal(grp2View.capacity, 50);
  assert.deepEqual(grp2View.trigger, { type: "ratio", value: 80 });
  assert.equal(grp2View.triggerCount, 40);

  // Set Scope override on Group 1 (bot-1): capacity 100, fixed count 5!
  assert.equal(
    (
      await callApi("PUT", `/api/v1/context/scopes/${sGrp1Bot1}/settings`, {
        capacity: 100,
        trigger: { type: "count", value: 5 },
      })
    ).status,
    200,
  );
  let grp1View = store.library.overview().scopes.find((s) => s.id === sGrp1Bot1);
  assert.equal(grp1View.capacity, 100);
  assert.deepEqual(grp1View.trigger, { type: "count", value: 5 });
  assert.equal(grp1View.triggerCount, 5);

  // Group 1 currently has 2 records (msg 1 & msg 7). Send 2 more -> 4 records (< 5, does NOT trigger!). 5th record -> triggers!
  store.recordQQ(makeQQMsg(8, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  store.recordQQ(makeQQMsg(9, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=?").get(sGrp1Bot1).n, 0);

  store.recordQQ(makeQQMsg(10, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-1", senderId: "u-1" }));
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status='pending'").get(sGrp1Bot1).n, 1);
  // Meanwhile Group 2 (bot-1) has 0 tasks!
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=?").get(sGrp2Bot1).n, 0);

  // Item 8: Ratio trigger on Group 2 (set capacity = 10, ratio = 80% -> triggers on 8th record, NOT 7th!)
  assert.equal(
    (
      await callApi("PUT", `/api/v1/context/scopes/${sGrp2Bot1}/settings`, {
        capacity: 10,
        trigger: { type: "ratio", value: 80 },
      })
    ).status,
    200,
  );
  // Group 2 already has 1 record (msg 2). Add 6 more -> 7 records (no task). Add 8th -> task created!
  for (let k = 2; k <= 7; k++) {
    store.recordQQ(makeQQMsg(100 + k, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-2", senderId: "u-2" }));
  }
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=?").get(sGrp2Bot1).n, 0);
  store.recordQQ(makeQQMsg(108, { identityAccountId: "bot-1", conversationType: "group", conversationId: "grp-2", senderId: "u-2" }));
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status='pending'").get(sGrp2Bot1).n, 1);

  // Item 10: Invalid & conflicting capacity/trigger combinations are explicitly rejected without mutating saved user config!
  // 10a) Fixed count > capacity (60 > 50)
  const badCount = await callApi("PUT", `/api/v1/context/scopes/${sGrp1Bot1}/settings`, {
    capacity: 50,
    trigger: { type: "count", value: 60 },
  });
  assert.equal(badCount.status, 409);
  assert.equal(badCount.body.error, "CONTEXT_TRIGGER_CONFLICT");

  // 10b) Lowering capacity on Group 1 (which currently has count = 5) to capacity = 3 -> rejected with 409, keeping capacity=100 & count=5 intact!
  const lowerConflict = await callApi("PUT", `/api/v1/context/scopes/${sGrp1Bot1}/settings`, {
    capacity: 3,
  });
  assert.equal(lowerConflict.status, 409);
  assert.equal(lowerConflict.body.error, "CONTEXT_TRIGGER_CONFLICT");
  grp1View = store.library.overview().scopes.find((s) => s.id === sGrp1Bot1);
  assert.equal(grp1View.capacity, 100);
  assert.deepEqual(grp1View.trigger, { type: "count", value: 5 });

  // 10c) Simultaneous conflicting trigger and triggerRatio -> 400 INVALID_INPUT
  const bothModes = await callApi("PUT", `/api/v1/context/scopes/${sGrp1Bot1}/settings`, {
    trigger: { type: "count", value: 10 },
    triggerRatio: 50,
  });
  assert.equal(bothModes.status, 400);

  // Reset Group 1 scope override -> cleanly restores QQ Starcore policy (50 / ratio 80% -> 40)
  assert.equal(
    (
      await callApi("PUT", `/api/v1/context/scopes/${sGrp1Bot1}/settings`, {
        capacity: null,
        trigger: null,
        organizeThreshold: null,
        autoOrganize: null,
      })
    ).status,
    200,
  );
  grp1View = store.library.overview().scopes.find((s) => s.id === sGrp1Bot1);
  assert.equal(grp1View.capacity, 50);
  assert.deepEqual(grp1View.trigger, { type: "ratio", value: 80 });
});

test("Items 12, 13, 14: Per-scope window eviction isolation, synthesis-failure long-term pause isolation, and Task/Attempt retry recovery", async (t) => {
  const { dbPath, defer } = tempEnv(t, "scope-isolation-");
  let failGroupA = false;

  const model = {
    chatContext: async () => "ok",
    compressContext: async (_m, _p, xml) => {
      if (failGroupA && xml.includes("群聊A故障批次")) {
        return "invalid-json-output-for-group-a";
      }
      const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
      const tag = xml.includes("群聊A") ? "群聊A长期经历" : xml.includes("群聊B") ? "群聊B长期经历" : "私聊默认域长期经历";
      const prior = /<summary id="([^"]+)" version="(\d+)">/.exec(xml);
      return JSON.stringify({
        operations: [
          prior
            ? { type: "update", target: prior[1], version: Number(prior[2]), sources, content: `${tag}v2` }
            : { type: "create", sources, content: `${tag}v1` },
        ],
      });
    },
  };

  const store = new ConversationService(model, dbPath);
  defer(() => store.close());

  const base = store.library.settings();
  store.library.configure({
    ...base,
    modelId: "mock-model",
    capacity: 4,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });
  store.startContext();

  // Seed initial <long-term> v1 in Group A, Group B, and QQ Private Default Scope!
  store.recordQQ(makeQQMsg(1, { conversationType: "group", conversationId: "grp-a", content: "群聊A初始讨论一，用于生成首条经历。" }), "群聊A回复一");
  store.recordQQ(makeQQMsg(2, { conversationType: "group", conversationId: "grp-b", content: "群聊B初始讨论一，用于生成首条经历。" }), "群聊B回复一");
  store.recordQQ(makeQQMsg(3, { conversationType: "private", conversationId: "priv-c", senderId: "priv-c", content: "私聊初始讨论一，用于生成首条经历。" }), "私聊回复一");

  const convA = qqKeys(makeQQMsg(1, { conversationType: "group", conversationId: "grp-a" })).conversationId;
  const convB = qqKeys(makeQQMsg(2, { conversationType: "group", conversationId: "grp-b" })).conversationId;
  const convPriv = qqKeys(makeQQMsg(3, { conversationType: "private", conversationId: "priv-c", senderId: "priv-c" })).conversationId;

  await until(
    () =>
      store.library.entriesForConversation(convA).length === 1 &&
      store.library.entriesForConversation(convB).length === 1 &&
      store.library.entriesForConversation(convPriv).length === 1,
  );

  const scopeA = store.library.access.scopeForConversation(convA);
  const scopeB = store.library.access.scopeForConversation(convB);
  const scopePriv = store.library.access.scopeForConversation(convPriv);

  // Item 13: Trigger synthesis failure in Group A ONLY (3 failed attempts -> status='failed')
  failGroupA = true;
  store.recordQQ(makeQQMsg(10, { conversationType: "group", conversationId: "grp-a", content: "群聊A故障批次记录一，触发增量综合。" }));
  store.recordQQ(makeQQMsg(11, { conversationType: "group", conversationId: "grp-a", content: "群聊A故障批次记录二，触发增量综合。" }));
  // Also add 1 normal short-term record each to Group B and Private C (below trigger=2!)
  store.recordQQ(makeQQMsg(12, { conversationType: "group", conversationId: "grp-b", content: "群聊B新短期消息" }));
  store.recordQQ(makeQQMsg(13, { conversationType: "private", conversationId: "priv-c", senderId: "priv-c", content: "私聊新短期消息" }));

  const failedJobA = await until(() =>
    store.db.prepare("SELECT id, attempts FROM context_library_jobs WHERE scope_id=? AND status='failed'").get(scopeA),
  );
  assert.equal(failedJobA.attempts, 3);

  // Group A's <long-term> IS paused while its synthesis cycle is failed, while Group B & Private C <long-term> remain intact:
  const snapAWhileFailed = prepareLibraryQQContext(
    store.db,
    makeQQMsg(14, { conversationType: "group", conversationId: "grp-a", content: "群聊A提问" }),
    4,
  );
  assert.doesNotMatch(JSON.stringify(snapAWhileFailed.messages), /群聊A长期经历/);
  assert.match(JSON.stringify(snapAWhileFailed.messages), /<long-term><summary>群聊B长期经历v1<\/summary><\/long-term>/);
  assert.match(JSON.stringify(snapAWhileFailed.messages), /<long-term><summary>私聊默认域长期经历v1<\/summary><\/long-term>/);

  // Group B and QQ Default Scope are NOT paused and CONTINUE reading their <long-term> normally!
  const snapBWhileAFailed = prepareLibraryQQContext(
    store.db,
    makeQQMsg(15, { conversationType: "group", conversationId: "grp-b", content: "群聊B提问" }),
    4,
  );
  assert.match(JSON.stringify(snapBWhileAFailed.messages), /<long-term><summary>群聊B长期经历v1<\/summary><\/long-term>/);

  const snapPrivWhileAFailed = prepareLibraryQQContext(
    store.db,
    makeQQMsg(16, { conversationType: "private", conversationId: "priv-c", senderId: "priv-c", content: "私聊提问" }),
    4,
  );
  assert.match(JSON.stringify(snapPrivWhileAFailed.messages), /<long-term><summary>私聊默认域长期经历v1<\/summary><\/long-term>/);

  // Item 12: Group A reaching capacity=4 evicts ONLY Group A's oldest active records, NEVER evicting Group B or Private C!
  store.recordQQ(makeQQMsg(17, { conversationType: "group", conversationId: "grp-a", content: "群聊A故障批次溢出消息三" }));
  store.recordQQ(makeQQMsg(18, { conversationType: "group", conversationId: "grp-a", content: "群聊A故障批次溢出消息四" }));
  store.recordQQ(makeQQMsg(19, { conversationType: "group", conversationId: "grp-a", content: "群聊A故障批次溢出消息五" }));

  const ovDuringOverflow = store.library.overview();
  assert.equal(ovDuringOverflow.scopes.find((s) => s.id === scopeA).shortCount, 4);
  assert.ok(ovDuringOverflow.scopes.find((s) => s.id === scopeA).evictedCount >= 2);
  assert.equal(ovDuringOverflow.scopes.find((s) => s.id === scopeB).evictedCount, 0);
  assert.equal(ovDuringOverflow.scopes.find((s) => s.id === scopePriv).evictedCount, 0);
  assert.equal(ovDuringOverflow.scopes.find((s) => s.id === scopeB).shortCount, 2); // msg 12 + msg 15
  assert.equal(ovDuringOverflow.scopes.find((s) => s.id === scopePriv).shortCount, 2); // msg 13 + msg 16

  // Item 14: Wait for any automatic wake-retry from msg 17..19 to settle back to 'failed', then manually retry failedJobA -> keeps exact same Task ID, succeeds, updates entry to v2, and unpauses Group A <long-term>!
  await until(() => store.db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(failedJobA.id)?.status === "failed");
  failGroupA = false;
  store.library.retry(failedJobA.id);
  await until(() => store.db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(failedJobA.id)?.status === "done");
  const snapAAfterRecovery = prepareLibraryQQContext(
    store.db,
    makeQQMsg(20, { conversationType: "group", conversationId: "grp-a", content: "恢复后提问" }),
    4,
  );
  assert.match(JSON.stringify(snapAAfterRecovery.messages), /<long-term><summary>群聊A长期经历v2<\/summary><\/long-term>/);
});

test("Items 15, 16, 17, 18, 19, 20: Schema 15 -> 16 migration fidelity, inactive record non-resurrection, Starcore UI API, cumulative overview stats, and restart recovery", async (t) => {
  const { dbPath, defer } = tempEnv(t, "mig16-and-restart-");
  let store = new ConversationService({ chatContext: async () => "Web回复" }, dbPath);
  defer(() => store?.close());

  // Seed Web + 2 QQ groups + 1 QQ private chat + person identity + grant
  const webConv = store.create("Web 主工作台");
  await store.submit(webConv.id, randomUUID(), "Web 默认域消息一");

  const meta = { observedAt: "2026-02-01T00:00:00Z", source: "test" };
  store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-x", spaceType: "group", externalId: "g-alpha", displayName: "星核接入测试群", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "mem-1", displayName: "林工", ...meta },
    membership: { displayName: "林工", ...meta },
  });

  for (let i = 1; i <= 5; i++) {
    store.recordQQ(makeQQMsg(i, { identityAccountId: "bot-x", conversationType: "group", conversationId: "g-alpha", senderId: "mem-1", senderName: "林工" }));
  }
  store.recordQQ(makeQQMsg(6, { identityAccountId: "bot-x", conversationType: "group", conversationId: "g-beta", senderId: "mem-2", senderName: "陈工" }));
  store.recordQQ(makeQQMsg(7, { identityAccountId: "bot-x", conversationType: "private", conversationId: "p-user", senderId: "p-user", senderName: "小周" }));

  const cAlpha = qqKeys(makeQQMsg(1, { identityAccountId: "bot-x", conversationType: "group", conversationId: "g-alpha" })).conversationId;
  const cBeta = qqKeys(makeQQMsg(6, { identityAccountId: "bot-x", conversationType: "group", conversationId: "g-beta" })).conversationId;
  const cPriv = qqKeys(makeQQMsg(7, { identityAccountId: "bot-x", conversationType: "private", conversationId: "p-user", senderId: "p-user" })).conversationId;

  store.close();
  store = undefined;

  // Construct exact Schema 15 shared-QQ-channel fixture in temp DB:
  // - All 3 QQ conversations bound to one shared 'channel' scope with user overrides (capacity=36, trigger_ratio=50, organize_threshold=19000)
  // - 2 of g-alpha's 5 records already evicted (active=0, WINDOW_EVICTED) -> MUST NOT be resurrected!
  // - 1 active long-term entry (v1) with person ref + source link
  // - 1 in-flight/pending synthesize job with a recorded failed Attempt diagnostic
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys=ON");
  defer(() => {
    try {
      db.close();
    } catch {}
  });

  const now = new Date().toISOString();
  db.exec("DELETE FROM agent_settings WHERE key='context.starcore_overrides.v1';");
  db.exec("DELETE FROM context_scope_conversations WHERE scope_id IN (SELECT id FROM context_scopes WHERE channel_id='qq-bot');");
  db.exec("DELETE FROM context_scopes WHERE channel_id='qq-bot';");

  const oldSharedId = "scope-old-qq-shared-15";
  db.prepare(
    `INSERT INTO context_scopes(id, mode, channel_id, starcore_id, instance_key, capacity, trigger_ratio, organize_threshold, auto_organize, revision)
     VALUES(?, 'channel', 'qq-bot', 'qq-bot', NULL, 36, 50, 19000, 1, 4)`,
  ).run(oldSharedId);
  for (const cid of [cAlpha, cBeta, cPriv]) {
    db.prepare("INSERT INTO context_scope_conversations(scope_id, conversation_id) VALUES(?, ?)").run(oldSharedId, cid);
  }

  const alphaRecs = db.prepare("SELECT message_id FROM context_records WHERE conversation_id=? ORDER BY ordinal ASC").all(cAlpha);
  assert.equal(alphaRecs.length, 5);

  // Create long-term episode on oldSharedId for cAlpha (which consumes alphaRecs[0] -> active=0, SYNTHESIZED)
  const capRec = captureLibraryRecord(db, oldSharedId, alphaRecs[0].message_id, cAlpha);
  const pRef = capRec.personRefs[0];
  db.prepare("INSERT INTO context_library_jobs(id, scope_id, kind, status, snapshot, attempts, created_at) VALUES('done-job-15', ?, 'synthesize', 'processing', ?, 1, ?)").run(
    oldSharedId,
    JSON.stringify({ kind: "synthesize", conversationId: cAlpha, records: [capRec], entries: [], scopeRevision: 4 }),
    now,
  );
  commitContextLibraryPlan(db, "done-job-15", {
    operations: [{ type: "create", sources: [alphaRecs[0].message_id], content: `[[person:${pRef}]]在旧共享域沉淀的重要架构决议。` }],
  });
  const savedEntryId = db.prepare("SELECT id FROM context_library_entries WHERE conversation_id=?").get(cAlpha).id;

  // Also mark alphaRecs[1] & alphaRecs[2] as already window-evicted (active=0, WINDOW_EVICTED) -> leaving 2 active records!
  for (let i = 1; i <= 2; i++) {
    db.prepare("UPDATE context_records SET active=0 WHERE message_id=?").run(alphaRecs[i].message_id);
    db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id, reason, exited_at) VALUES(?, 'WINDOW_EVICTED', ?)").run(
      alphaRecs[i].message_id,
      now,
    );
  }

  // Create an open failed/pending task + diagnostic attempt on oldSharedId
  db.prepare(
    "INSERT INTO context_library_jobs(id, scope_id, kind, status, snapshot, attempts, error, created_at) VALUES('open-synth-15', ?, 'synthesize', 'failed', ?, 1, 'INVALID_CONTEXT_PLAN', ?)",
  ).run(oldSharedId, JSON.stringify({ kind: "synthesize", conversationId: cAlpha, records: [], entries: [], scopeRevision: 4 }), now);
  db.prepare(
    `INSERT INTO context_library_attempts(id, job_id, attempt_number, conversation_id, model_id, status, snapshot, record_count, raw_output, error, started_at, finished_at)
     VALUES('att-diag-15', 'open-synth-15', 1, ?, 'legacy-model', 'failed', '{}', 3, '{"broken":', 'INVALID_CONTEXT_PLAN', ?, ?)`,
  ).run(cAlpha, now, now);

  db.exec("CREATE TABLE IF NOT EXISTS context_grants(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,target_id TEXT NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT);");
  db.prepare("INSERT INTO context_grants(id,source_id,target_id,created_at) VALUES('legacy-grant-15',?,?,'2026-02-01T00:00:00Z')").run(cAlpha, webConv.id);
  db.exec("PRAGMA user_version=15;");
  const preMsgCount = db.prepare("SELECT count(*) AS n FROM messages").get().n;

  // Run Schema 15 -> 19 migration + idempotent repeat!
  migrateContextLibrary(db);
  migrateContextLibrary(db);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 20);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='context_grants'").get().n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();

  // Reopen formal ConversationService (Item 20: verifies startup does NOT re-consolidate QQ group scopes!)
  store = new ConversationService({ chatContext: async () => "Web回复" }, dbPath);
  const ov1 = store.library.overview();
  const qqScopes = ov1.scopes.filter((s) => s.channelId === "qq-bot");
  assert.equal(qqScopes.length, 3); // Default scope (cPriv) + g-alpha scope + g-beta scope

  // Inactive records (1 synthesized + 2 window-evicted in g-alpha) were NOT resurrected -> g-alpha has only the 2 remaining active records!
  const sAlpha = store.library.access.scopeForConversation(cAlpha);
  const alphaScopeView = qqScopes.find((s) => s.id === sAlpha);
  assert.equal(alphaScopeView.shortCount, 2);
  assert.equal(alphaScopeView.evictedCount, 2);

  // Old shared channel override (36 / 50% / 19000) migrated to QQ Starcore override and inherited by all 3 QQ scopes!
  for (const s of qqScopes) {
    assert.equal(s.capacity, 36);
    assert.deepEqual(s.trigger, { type: "ratio", value: 50 });
    assert.equal(s.triggerCount, 18);
    assert.equal(s.organizeThreshold, 19000);
  }

  // Long-term entry ID, content, person reference, source link, raw messages, and cross-channel grant are 100% preserved!
  const migratedEntries = store.library.entriesForConversation(cAlpha);
  assert.equal(migratedEntries.length, 1);
  assert.equal(migratedEntries[0].id, savedEntryId);
  assert.equal(migratedEntries[0].persons[pRef], "林工");
  assert.equal(store.library.entrySources(savedEntryId, 1).length, 1);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM messages").get().n, preMsgCount);

  const webSnap = prepareLibraryWebContext(store.db, webConv.id, "查询全局群聊经历");
  assert.match(JSON.stringify(webSnap.messages), /林工/);
  assert.match(JSON.stringify(webSnap.messages), /在旧共享域沉淀的重要架构决议/);

  // Open shared-scope job was safely cancelled ('SCOPE_MIGRATED') while preserving its Attempt diagnostic raw_output!
  const settledJob = store.library.jobDetail("open-synth-15");
  assert.equal(settledJob.status, "cancelled");
  assert.equal(settledJob.error, "SCOPE_MIGRATED");
  assert.equal(settledJob.attemptHistory.length, 1);
  assert.equal(settledJob.attemptHistory[0].rawOutput, '{"broken":');

  // Item 18 & 19: Verify QQ Starcore management subpage declaration, per-scope configuration, and cumulative Overview totals
  const qqPkg = createQQBotExtension();
  assert.ok(qqPkg.manifest.managementPages.some((p) => p.pageId === "context-scopes" && p.pageKind === "context-scopes"));

  const callApi = (method, pathname, body) =>
    routeContextLibrary({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      library: store.library,
      readBody: async () => body,
    });

  // Override g-alpha scope specifically to capacity=80, fixed count=25
  assert.equal(
    (
      await callApi("PUT", `/api/v1/context/scopes/${sAlpha}/settings`, {
        capacity: 80,
        trigger: { type: "count", value: 25 },
        organizeThreshold: 24000,
      })
    ).status,
    200,
  );

  const ov2 = (await callApi("GET", "/api/v1/context")).body;
  const qqCh = ov2.channels.find((c) => c.channelId === "qq-bot");
  const webCh = ov2.channels.find((c) => c.channelId === "web");
  // QQ cumulative capacity = 80 (g-alpha) + 36 (g-beta) + 36 (default private) = 152!
  assert.equal(qqCh.capacity, 152);
  assert.equal(qqCh.shortCount, 4); // 2 (g-alpha) + 1 (g-beta) + 1 (cPriv)
  assert.equal(webCh.capacity, 50); // Item 17: Web default scope unchanged!

  // Item 20: Close and reopen from disk -> scope IDs, per-scope overrides, and Starcore overrides recover identically!
  store.close();
  store = new ConversationService({ chatContext: async () => "Web回复" }, dbPath);
  const ovAfterRestart = store.library.overview();
  assert.equal(ovAfterRestart.channels.find((c) => c.channelId === "qq-bot").capacity, 152);
  const alphaRecovered = ovAfterRestart.scopes.find((s) => s.id === sAlpha);
  assert.ok(alphaRecovered);
  assert.equal(alphaRecovered.capacity, 80);
  assert.deepEqual(alphaRecovered.trigger, { type: "count", value: 25 });
  assert.equal(alphaRecovered.organizeThreshold, 24000);
});
