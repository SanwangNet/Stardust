import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { AgentOrchestrator } from "../apps/server/dist/agent-orchestrator.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { contextAlias, personRef } from "../apps/server/dist/context-common.js";
import { prepareLibraryQQContext } from "../apps/server/dist/context-library-prepare.js";
import { contextConversationId } from "../apps/server/dist/context-xml.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";
import { LogService } from "../apps/server/dist/logger.js";
import { ModelError } from "../apps/server/dist/model.js";
import { resolvePersonNameInfo } from "../apps/server/dist/memory-store.js";

async function until(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(15);
  }
  assert.fail("Timed out waiting for condition");
}

function makeTempDir(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    const cleanupErrors = [];
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, `Failed to clean temporary test directory ${root}`);
    }
  });
  return {
    root,
    dbPath: join(root, "unified-identity.sqlite"),
    extRoot: join(root, "extensions"),
    defer: fn => cleanups.push(fn),
  };
}

function qqInbound(kind, messageId, senderId, targetId, content, extra = {}) {
  return {
    kind,
    rawEventType: kind === "group" ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
    senderId,
    messageId,
    timestamp: new Date().toISOString(),
    content,
    ...(kind === "group" ? { groupOpenid: targetId } : {}),
    replyTarget: { scope: kind, targetId, msgId: messageId },
    ...extra,
  };
}

async function setupHarness(t, opts = {}) {
  const { dbPath, extRoot, defer } = makeTempDir(t, "qq-unified-person-");
  mkdirSync(extRoot, { recursive: true });

  const APP_ID = "qq-app-secret-9001";
  const APP_SECRET = "qq-secret-token-9001";
  const GROUP_OPENID = "group-openid-secret-777";
  const GROUP_SENDER_A = "openid-group-chenqi-aaa";
  const PRIV_SENDER_B = "openid-priv-chenqi-bbb";
  const IMPOSTOR_SENDER = "openid-group-impostor-999";

  const handlers = new Map();
  const sentReplies = [];
  const modelCalls = [];
  const toolModelCalls = [];
  const state = {
    embeddingThrows: false,
    embeddingCallCount: 0,
    reflectCallCount: 0,
    compressCallCount: 0,
    reflectionMode: opts.reflectionMode ?? "per_message",
  };
  let stopBot;

  const mockBot = {
    on(eventName, fn) {
      handlers.set(eventName, fn);
    },
    start() {
      handlers.get("ready")?.();
      return new Promise(resolve => {
        stopBot = resolve;
      });
    },
    stop() {
      stopBot?.();
    },
    async sendText(target, content) {
      sentReplies.push({ target, content });
      return { id: `qq-reply-${sentReplies.length}` };
    },
    emit(ev) {
      return handlers.get("message")({}, ev);
    },
  };

  const model = {
    getConfig: () => ({ baseUrl: "https://provider.example/v1", modelId: "mock-chat", keyConfigured: true }),
    async chatContext(messages) {
      modelCalls.push(structuredClone(messages));
      return `收到:${messages.at(-1).content}`;
    },
    async chatWithTools(messages, tools) {
      toolModelCalls.push(structuredClone({ messages, tools }));
      return { content: `工具回复:${messages.at(-1).content}`, toolCalls: [] };
    },
    async compressContext(_modelId, _prompt, xml) {
      state.compressCallCount++;
      const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
      const senderRefs = [...new Set([...xml.matchAll(/<message\b[^>]*\bsender="([^"]+)"/g)].map(m => m[1]))];
      const refsText = senderRefs.map(r => `[[person:${r}]]`).join("与");
      return JSON.stringify({
        operations: [
          {
            type: "create",
            sources,
            content: `${refsText}在群内讨论了星尘网关部署计划。`,
          },
        ],
      });
    },
    async reflectMemory(_modelId, _prompt, inputXml) {
      state.reflectCallCount++;
      if (inputXml.startsWith("<memory-reflection>")) {
        const msgMatches = [
          ...inputXml.matchAll(/<message\b[^>]*\bid="([^"]+)"[^>]*\bperson="([^"]+)"[^>]*>([\s\S]*?)<\/message>/g),
        ];
        if (!msgMatches.length) return JSON.stringify({ operations: [] });
        if (state.reflectionMode === "bulk_padding") {
          const first = msgMatches[0];
          const operations = [0, 1, 2, 3].map(idx => ({
            type: "create",
            kind: "unclassified", subjects: [],
            sources: [first[1]],
            people: [first[2]],
            content: `[[person:${first[2]}]]推进星尘跨渠道统一身份联调事项第${idx + 1}阶段，确保群聊与私聊长期认知链路保持严格一致与可追溯。`,
          }));
          for (const rest of msgMatches.slice(1)) {
            operations.push({ type: "omit", sources: [rest[1]] });
          }
          return JSON.stringify({ operations });
        }
        if (state.reflectionMode === "joint_single_entry") {
          const allSources = msgMatches.map(m => m[1]);
          const allPeople = [...new Set(msgMatches.map(m => m[2]))];
          return JSON.stringify({
            operations: [
              {
                type: "create",
                kind: "unclassified", subjects: [],
                sources: allSources,
                people: allPeople,
                content: `${allPeople.map(p => `[[person:${p}]]`).join("、")}共同确认了跨会话联调记录。`,
              },
            ],
          });
        }
        // Default: create one memory per user message so pre-merge / post-merge provenance is cleanly isolated
        return JSON.stringify({
          operations: msgMatches.map((m, idx) => ({
            type: "create",
            kind: "unclassified", subjects: [],
            sources: [m[1]],
            people: [m[2]],
            content: `[[person:${m[2]}]]记录事项#${idx + 1}：${m[3].trim().slice(0, 24)}`,
          })),
        });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        const ref = /<person\b[^>]*\bref="([^"]+)"/.exec(inputXml)?.[1];
        return JSON.stringify({
          status: "updated",
          impression: `${ref ? `[[person:${ref}]]` : "该成员"}重视跨渠道身份一致性。`,
        });
      }
      return JSON.stringify({ overview: "当前记忆记录了星尘统一身份联调进展。" });
    },
    contextCompressionAvailable: () => true,
    getEmbeddingProfile: () => ({
      identity: "mock-embed-v1",
      providerId: "mock",
      modelId: "mock-embed",
      dimensions: 3,
      batchSize: 16,
    }),
    async embed(input) {
      state.embeddingCallCount++;
      if (state.embeddingThrows) {
        throw new ModelError("TIMEOUT", 504);
      }
      const list = Array.isArray(input) ? input : [input];
      return { vectors: list.map(() => [1, 0, 0]), dimensions: 3, durationMs: 1 };
    },
  };

  const logs = new LogService(300, () => {});
  const store = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(
    extRoot,
    model,
    [createQQBotExtension(async () => mockBot)],
    logs,
  );
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: extensions,
    modelService: model,
    conversationService: store,
    logService: logs,
    agentOrchestrator: new AgentOrchestrator(model),
    ...(opts.qqToolCalling ? { qqToolCalling: opts.qqToolCalling } : {}),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  defer(async () => {
    server.closeAllConnections();
    await extensions.shutdown();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });

  await extensions.install("qq-bot");
  await extensions.saveConfig("qq-bot", { appId: APP_ID, appSecret: APP_SECRET });
  await extensions.enable("qq-bot");
  await until(() => handlers.has("message") && extensions.list()[0]?.state === "running");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const controlToken = (await (await fetch(`${origin}/api/v1/control-session`)).json()).token;
  const peopleApi = async (path, method = "GET", body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        "x-stardust-control-token": controlToken,
        ...(method === "GET" ? {} : { origin, "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };

  const findGroupIdentity = externalId => {
    const sp = store.people.findSpace("qq", APP_ID, "group", GROUP_OPENID);
    if (!sp) return null;
    return store.people.findIdentity({
      providerId: "qq",
      accountId: APP_ID,
      identityType: "qq_group_member",
      scope: { kind: "space", spaceId: sp.id },
      externalId,
    });
  };
  const findPrivIdentity = externalId =>
    store.people.findIdentity({
      providerId: "qq",
      accountId: APP_ID,
      identityType: "qq_c2c_user",
      scope: { kind: "account" },
      externalId,
    });

  const groupConvId = qqKeys({
    channelId: "qq-bot",
    identityAccountId: APP_ID,
    conversationType: "group",
    conversationId: GROUP_OPENID,
    senderId: GROUP_SENDER_A,
    messageId: "probe-g",
    content: "x",
    timestamp: new Date().toISOString(),
  }).conversationId;
  const privConvId = qqKeys({
    channelId: "qq-bot",
    identityAccountId: APP_ID,
    conversationType: "private",
    conversationId: PRIV_SENDER_B,
    senderId: PRIV_SENDER_B,
    messageId: "probe-p",
    content: "x",
    timestamp: new Date().toISOString(),
  }).conversationId;

  const assertNoLeaks = (messages, extraSecrets = []) => {
    const raw = JSON.stringify(messages);
    const dbPersonIds = store.db.prepare("SELECT id FROM people").all().map(r => String(r.id));
    const dbIdentityIds = store.db.prepare("SELECT id FROM identities").all().map(r => String(r.id));
    const dbSpaceIds = store.db.prepare("SELECT id FROM spaces").all().map(r => String(r.id));
    for (const secret of [
      APP_ID,
      APP_SECRET,
      GROUP_OPENID,
      GROUP_SENDER_A,
      PRIV_SENDER_B,
      IMPOSTOR_SENDER,
      ...dbPersonIds,
      ...dbIdentityIds,
      ...dbSpaceIds,
      ...extraSecrets,
    ]) {
      assert.ok(!raw.includes(secret), `Must never leak internal/platform identifier: ${secret}`);
    }
    assert.doesNotMatch(raw, /以下是渠道提供的身份数据/, "Legacy duplicate scopedPersonContext must be removed");
  };

  return {
    APP_ID,
    APP_SECRET,
    GROUP_OPENID,
    GROUP_SENDER_A,
    PRIV_SENDER_B,
    IMPOSTOR_SENDER,
    groupConvId,
    privConvId,
    groupSenderAliasA: contextAlias(groupConvId, GROUP_SENDER_A),
    groupSenderAliasImpostor: contextAlias(groupConvId, IMPOSTOR_SENDER),
    privSenderAliasB: contextAlias(privConvId, PRIV_SENDER_B),
    mockBot,
    store,
    state,
    modelCalls,
    toolModelCalls,
    sentReplies,
    peopleApi,
    findGroupIdentity,
    findPrivIdentity,
    assertNoLeaks,
  };
}

test("QQ -> Core -> Context -> Agent: pre-merge isolation, post-merge unified Person & display name in private chat, empty Memory independence, same-name isolation, manualName priority, Long-term Context, tool-permission isolation, and zero raw ID leaks", async t => {
  const h = await setupHarness(t, {
    // Allow QQ tools ONLY for GROUP_SENDER_A in GROUP_OPENID so we also prove person identity != tool permission!
    qqToolCalling: {
      enabled: true,
      policy: {
        group: ["search_history"],
        groups: ["group-openid-secret-777"],
        groupSenders: ["openid-group-chenqi-aaa"],
        private: ["search_history"],
        privateSenders: [],
      },
    },
  });
  const {
    GROUP_OPENID,
    GROUP_SENDER_A,
    PRIV_SENDER_B,
    IMPOSTOR_SENDER,
    groupConvId,
    privConvId,
    groupSenderAliasA,
    groupSenderAliasImpostor,
    privSenderAliasB,
    mockBot,
    store,
    state,
    modelCalls,
    toolModelCalls,
    peopleApi,
    findGroupIdentity,
    findPrivIdentity,
    assertNoLeaks,
  } = h;

  // Keep Memory completely empty throughout this test!
  store.memory.configure({ autoReflect: false, modelId: "", semanticEnabled: false });

  // Seed 3 identities via real QQ inbound messages:
  // - Group member A ("尘柒喵")
  // - Same-named unlinked group member C ("尘柒喵")
  // - Private C2C user B (no platform nickname)
  await mockBot.emit(
    qqInbound("group", "g-init-a", GROUP_SENDER_A, GROUP_OPENID, "大家好，我是群里的尘柒喵，今天推进网关部署", {
      senderName: "尘柒喵",
    }),
  );
  await mockBot.emit(
    qqInbound("group", "g-init-impostor", IMPOSTOR_SENDER, GROUP_OPENID, "我也改名叫尘柒喵，但我完全是另一个账号", {
      senderName: "尘柒喵",
    }),
  );
  await mockBot.emit(qqInbound("c2c", "p-init-b", PRIV_SENDER_B, PRIV_SENDER_B, "私聊先打个招呼"));

  const identityA = await until(() => findGroupIdentity(GROUP_SENDER_A));
  const identityImpostor = await until(() => findGroupIdentity(IMPOSTOR_SENDER));
  const identityB = await until(() => findPrivIdentity(PRIV_SENDER_B));

  const personAId = identityA.personId;
  const personBId = identityB.personId;
  const personImpostorId = identityImpostor.personId;
  assert.notEqual(personAId, personBId);
  assert.notEqual(personAId, personImpostorId);
  assert.notEqual(personBId, personImpostorId);
  assert.equal(identityB.displayName, null, "QQ C2C identity B has no platform nickname");

  const refPersonA = personRef(personAId);
  const refPersonB = personRef(personBId);
  const refImpostor = personRef(personImpostorId);
  assert.notEqual(refPersonA, refPersonB);
  assert.notEqual(refPersonA, refImpostor);
  assert.notEqual(groupSenderAliasA, privSenderAliasB);
  assert.notEqual(groupSenderAliasA, groupSenderAliasImpostor);

  // --- Item 1 & 9: Before merge, A and B have distinct personRefs, and private chat B has no nickname "尘柒喵" ---
  modelCalls.length = 0;
  toolModelCalls.length = 0;

  await mockBot.emit(
    qqInbound("group", "g-pre-merge", GROUP_SENDER_A, GROUP_OPENID, "群聊合并前测试", { senderName: "尘柒喵" }),
  );
  assert.equal(toolModelCalls.length, 1);
  const preGroupMsgs = toolModelCalls[0].messages;
  assert.deepEqual(preGroupMsgs.map(m => m.role), ["system", "user", "user", "user", "user"]);
  assert.equal(
    preGroupMsgs.at(-2).content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(groupConvId)}" type="group" sender="${groupSenderAliasA}" person="${refPersonA}" name="尘柒喵"/>`,
  );
  assertNoLeaks(preGroupMsgs);

  await mockBot.emit(qqInbound("c2c", "p-pre-merge", PRIV_SENDER_B, PRIV_SENDER_B, "私聊合并前测试"));
  assert.equal(modelCalls.length, 1);
  const prePrivMsgs = modelCalls[0];
  assert.deepEqual(prePrivMsgs.map(m => m.role), ["system", "user", "user", "user", "user"]);
  assert.equal(
    prePrivMsgs[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonB}" name="${refPersonB}"/>`,
  );
  assert.ok(!prePrivMsgs[3].content.includes("尘柒喵"));
  assertNoLeaks(prePrivMsgs);

  // Verify system guidance covers all 5 explicit rules
  const sysText = prePrivMsgs[0].content;
  assert.match(sysText, /sender.*会话内的发言者标识/);
  assert.match(sysText, /person.*Core 验证的统一人物引用/);
  assert.match(sysText, /不同.*sender.*可以关联同一个 person/);
  assert.match(sysText, /相同昵称不代表相同人物/);
  assert.match(sysText, /人物身份不等于操作权限/);

  // --- Items 2, 3, 4, 9, 10, 11: Manually merge B into A via People Management API ---
  const mergeOpts = { nameChoice: "target", noteChoice: "target" };
  const previewRes = await peopleApi("/api/v1/people/merge/preview", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: mergeOpts,
  });
  assert.equal(previewRes.status, 200);
  const mergeRes = await peopleApi("/api/v1/people/merge", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: mergeOpts,
    fingerprint: previewRes.body.result.fingerprint,
    reason: "确认私聊与群聊为同一用户尘柒喵",
  });
  assert.equal(mergeRes.status, 200);

  // People Management state matches user's reported scenario:
  // Same Person, 2 platform identities, private identity linkMethod === 'manual_confirmation'
  const personIdentities = await peopleApi(`/api/v1/people/${personAId}/identities`);
  assert.equal(personIdentities.body.items.length, 2);
  assert.equal(personIdentities.body.items.find(i => i.id === identityB.id)?.linkMethod, "manual_confirmation");

  // Memory is still completely empty & zero extra LLM/Embedding calls occurred
  assert.equal(store.memory.overview().entries.length, 0);
  assert.equal(state.reflectCallCount, 0);
  assert.equal(state.embeddingCallCount, 0);

  modelCalls.length = 0;
  toolModelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-after-merge-1", PRIV_SENDER_B, PRIV_SENDER_B, "我是谁？我在群里说过什么？"));
  // Person identity != QQ tool permission: PRIV_SENDER_B still uses model-only path
  assert.equal(toolModelCalls.length, 0, "Merged person identity must NOT bypass per-sender QQToolPolicy");
  assert.equal(modelCalls.length, 1);

  const mergedPrivMsgs = modelCalls[0];
  assert.deepEqual(mergedPrivMsgs.map(m => m.role), ["system", "user", "user", "user", "user"]);
  assert.equal(mergedPrivMsgs[2].content, "<memory></memory>", "Item 4: Empty Memory does not block speaker recognition");
  assert.equal(
    mergedPrivMsgs[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonA}" name="尘柒喵"/>`,
  );

  const mergedCtxXml = mergedPrivMsgs[1].content;
  // Both group messages from A and private messages from B carry `person="${refPersonA}"` and `name="尘柒喵"`,
  // while same-named Impostor C stays isolated on `person="${refImpostor}"`!
  assert.match(
    mergedCtxXml,
    new RegExp(`<message role="user" name="尘柒喵" sender="${groupSenderAliasA}" person="${refPersonA}"[^>]*>大家好，我是群里的尘柒喵`),
  );
  assert.match(
    mergedCtxXml,
    new RegExp(`<message role="user" name="尘柒喵" sender="${groupSenderAliasImpostor}" person="${refImpostor}"[^>]*>我也改名叫尘柒喵`),
  );
  assert.match(
    mergedCtxXml,
    new RegExp(`<message role="user" name="尘柒喵" sender="${privSenderAliasB}" person="${refPersonA}"[^>]*name-source="current">私聊先打个招呼`),
  );
  assertNoLeaks(mergedPrivMsgs);

  // Verify Long-term Context (`<long-term><summary>`) carries `<person ref="人物-..." sender="成员-...">` while isolating same-named C
  const baseLib = store.library.settings();
  store.library.configure({
    ...baseLib,
    modelId: "synth-model",
    capacity: 2,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: { ...baseLib.planning, minRecords: 2, minBytes: 10 },
  });
  store.wakeContext();
  await until(() => store.library.entriesForConversation(groupConvId).length >= 1);
  store.library.configure({ ...store.library.settings(), modelId: "", capacity: 50, trigger: { type: "ratio", value: 80 } });

  modelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-longterm-check", PRIV_SENDER_B, PRIV_SENDER_B, "群聊压缩成长期摘要后还能认出我吗？"));
  assert.equal(modelCalls.length, 1);
  const ltMsgs = modelCalls[0];
  assert.equal(ltMsgs[2].content, "<memory></memory>");
  assert.match(ltMsgs[1].content, new RegExp(`<person ref="${refPersonA}" sender="${groupSenderAliasA}">尘柒喵</person>`));
  assert.match(ltMsgs[1].content, new RegExp(`<person ref="${refImpostor}" sender="${groupSenderAliasImpostor}">尘柒喵</person>`));
  assert.match(ltMsgs[3].content, new RegExp(`person="${refPersonA}" name="尘柒喵"`));
  assertNoLeaks(ltMsgs);

  // Verify 4-level name priority: manualName > current scene nickname > other identity displayName > personRef
  const verBeforeEdit = (await peopleApi(`/api/v1/people/${personAId}`)).body.person.version;
  assert.equal(
    (
      await peopleApi(`/api/v1/people/${personAId}`, "PATCH", {
        manualName: "尘柒人工名",
        note: "管理员内部备注绝不外泄",
        version: verBeforeEdit,
      })
    ).status,
    200,
  );
  toolModelCalls.length = 0;
  await mockBot.emit(
    qqInbound("group", "g-manual-prio", GROUP_SENDER_A, GROUP_OPENID, "测试人工名称优先级", {
      senderName: "群内临时昵称",
    }),
  );
  assert.equal(toolModelCalls.length, 1);
  assert.match(toolModelCalls[0].messages.at(-2).content, new RegExp(`person="${refPersonA}" name="尘柒人工名"`));
  assert.ok(!JSON.stringify(toolModelCalls[0].messages).includes("管理员内部备注绝不外泄"));
  assertNoLeaks(toolModelCalls[0].messages);
});

test("QQ -> Core -> Context -> Agent: speaker identity resolution succeeds during Embedding outage and when Memory loading/retrieval is disabled", async t => {
  const h = await setupHarness(t, { reflectionMode: "bulk_padding" });
  const {
    APP_ID,
    GROUP_OPENID,
    GROUP_SENDER_A,
    PRIV_SENDER_B,
    privConvId,
    privSenderAliasB,
    mockBot,
    store,
    state,
    modelCalls,
    peopleApi,
    findGroupIdentity,
    findPrivIdentity,
    assertNoLeaks,
  } = h;

  store.memory.configure({ autoReflect: false, modelId: "", semanticEnabled: false });

  await mockBot.emit(
    qqInbound("group", "g-seed", GROUP_SENDER_A, GROUP_OPENID, "我在群里登记统一身份联调计划", { senderName: "尘柒喵" }),
  );
  await mockBot.emit(qqInbound("c2c", "p-seed", PRIV_SENDER_B, PRIV_SENDER_B, "私聊账号初始化"));

  const identityA = await until(() => findGroupIdentity(GROUP_SENDER_A));
  const identityB = await until(() => findPrivIdentity(PRIV_SENDER_B));
  const personAId = identityA.personId;
  const personBId = identityB.personId;
  const refPersonA = personRef(personAId);

  const previewRes = await peopleApi("/api/v1/people/merge/preview", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: { nameChoice: "target", noteChoice: "target" },
  });
  assert.equal(
    (
      await peopleApi("/api/v1/people/merge", "POST", {
        sourceId: personBId,
        targetId: personAId,
        options: { nameChoice: "target", noteChoice: "target" },
        fingerprint: previewRes.body.result.fingerprint,
        reason: "合并用于测试向量故障与记忆关闭场景",
      })
    ).status,
    200,
  );

  // Reflect 4 memory entries + 1 person impression (> 512 B total) so `loadBudgetBytes: 512` forces hybrid retrieval (`!allFit`)!
  store.memory.configure({ modelId: "reflect-model", autoReflect: false, semanticEnabled: true, loadBudgetBytes: 512 });
  const cycleId = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(cycleId).cycle.status === "done");
  assert.ok(store.memory.overview({ status: "active" }).entries.length >= 4);
  await store.memoryIndex.runOnce();

  // --- Item 5: Embedding service throws TIMEOUT (504) during live QQ private message ---
  state.embeddingThrows = true;
  const embedsBeforeOutage = state.embeddingCallCount;
  const reflectsBeforeOutage = state.reflectCallCount;
  modelCalls.length = 0;

  await mockBot.emit(qqInbound("c2c", "p-embed-outage", PRIV_SENDER_B, PRIV_SENDER_B, "向量服务超时故障时测试统一身份联调"));
  assert.equal(modelCalls.length, 1);
  assert.ok(
    state.embeddingCallCount > embedsBeforeOutage,
    "Hybrid memory retrieval must genuinely attempt query embedding and hit the simulated outage",
  );
  assert.equal(state.reflectCallCount, reflectsBeforeOutage, "Speaker identification must not trigger LLM reflection");
  const outageMsgs = modelCalls[0];
  assert.equal(
    outageMsgs[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonA}" name="尘柒喵"/>`,
  );
  // Lexical + current-person fallback in Memory retrieval also consistently uses unified `refPersonA`!
  assert.match(outageMsgs[2].content, new RegExp(`ref="${refPersonA}"`));
  assertNoLeaks(outageMsgs);

  // --- Item 6: Disable semantic retrieval AND disable/skip Memory loading ---
  state.embeddingThrows = false;
  store.memory.configure({ semanticEnabled: false, autoReflect: false, loadBudgetBytes: 512 });
  const embedsBeforeDisabled = state.embeddingCallCount;

  // 6a: `deferMemory = true` (memory loading explicitly skipped in `prepareLibraryQQContext`)
  const deferredSnap = prepareLibraryQQContext(
    store.db,
    {
      channelId: "qq-bot",
      identityAccountId: APP_ID,
      conversationType: "private",
      conversationId: PRIV_SENDER_B,
      senderId: PRIV_SENDER_B,
      messageId: "p-defer-mem",
      timestamp: new Date().toISOString(),
      content: "跳过记忆加载直出上下文",
    },
    50,
    48_000,
    true,
  );
  assert.equal(deferredSnap.messages[2].content, "<memory></memory>");
  assert.equal(
    deferredSnap.messages[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonA}" name="尘柒喵"/>`,
  );
  assert.equal(state.embeddingCallCount, embedsBeforeDisabled);
  assertNoLeaks(deferredSnap.messages);

  // 6b: Live QQ private turn when semantic retrieval is off and zero memory entries are loaded (`<memory></memory>`)
  for (const entry of store.memory.overview({ status: "active" }).entries) {
    store.memory.forgetEntry(entry.id, { expectedVersion: entry.version });
  }
  modelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-mem-disabled", PRIV_SENDER_B, PRIV_SENDER_B, "关闭记忆后继续私聊"));
  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0][2].content, "<memory></memory>");
  assert.equal(
    modelCalls[0][3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonA}" name="尘柒喵"/>`,
  );
  assert.equal(state.embeddingCallCount, embedsBeforeDisabled, "No Embedding call when semantic retrieval is disabled");
  assert.equal(state.reflectCallCount, reflectsBeforeOutage, "No LLM reflection call for speaker recognition");
  assertNoLeaks(modelCalls[0]);
});

test("QQ -> Core -> Context -> Agent: undo-merge and identity split immediately update speaker resolution and memory ownership while preserving raw message history", async t => {
  const h = await setupHarness(t);
  const {
    GROUP_OPENID,
    GROUP_SENDER_A,
    PRIV_SENDER_B,
    groupConvId,
    privConvId,
    groupSenderAliasA,
    privSenderAliasB,
    mockBot,
    store,
    state,
    modelCalls,
    peopleApi,
    findGroupIdentity,
    findPrivIdentity,
    assertNoLeaks,
  } = h;

  store.memory.configure({ autoReflect: false, modelId: "reflect-model", semanticEnabled: false });

  // 1. Seed pre-merge messages for A ("尘柒喵") and B (unnamed) and synthesize pre-merge memories
  await mockBot.emit(
    qqInbound("group", "g-seed-a", GROUP_SENDER_A, GROUP_OPENID, "群聊尘柒喵的合并前记忆素材", { senderName: "尘柒喵" }),
  );
  await mockBot.emit(qqInbound("c2c", "p-seed-b", PRIV_SENDER_B, PRIV_SENDER_B, "私聊账号B的合并前独立素材"));

  const identityA = await until(() => findGroupIdentity(GROUP_SENDER_A));
  const identityB = await until(() => findPrivIdentity(PRIV_SENDER_B));
  const personAId = identityA.personId;
  const personBId = identityB.personId;
  const refPersonA = personRef(personAId);
  const refPersonB = personRef(personBId);

  const preCycle = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(preCycle).cycle.status === "done");
  assert.equal(store.memory.overview({ personId: personAId, status: "active" }).entries.length, 1);
  assert.equal(store.memory.overview({ personId: personBId, status: "active" }).entries.length, 1);

  // 2. Merge B into A -> both pre-merge memories now belong to `personAId`, and private chat B gets unified `refPersonA` + "尘柒喵"
  const mergeOpts = { nameChoice: "target", noteChoice: "target" };
  const previewMerge1 = await peopleApi("/api/v1/people/merge/preview", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: mergeOpts,
  });
  const mergeRes1 = await peopleApi("/api/v1/people/merge", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: mergeOpts,
    fingerprint: previewMerge1.body.result.fingerprint,
    reason: "首次合并验证后续撤销",
  });
  assert.equal(mergeRes1.status, 200);
  const mergeAuditId = mergeRes1.body.result.auditId;
  assert.equal(store.memory.overview({ personId: personAId, status: "active" }).entries.length, 2);

  modelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-merged-check", PRIV_SENDER_B, PRIV_SENDER_B, "合并期间的私聊发言"));
  assert.equal(modelCalls.length, 1);
  assert.match(modelCalls[0][3].content, new RegExp(`person="${refPersonA}" name="尘柒喵"`));
  assertNoLeaks(modelCalls[0]);

  // --- Item 8: Undo Merge restores original person ownership immediately & preserves raw history ---
  const msgCountBeforeUndo = store.db.prepare("SELECT count(*) AS n FROM messages").get().n;
  const provCountBeforeUndo = store.db.prepare("SELECT count(*) AS n FROM message_provenance").get().n;

  const undoRes = await peopleApi(`/api/v1/people/merge/${mergeAuditId}/undo`, "POST", {
    reason: "撤销合并恢复独立身份归属",
  });
  assert.equal(undoRes.status, 200);

  // Historical messages and raw provenance records are 100% preserved
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM messages").get().n, msgCountBeforeUndo);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM message_provenance").get().n, provCountBeforeUndo);
  // Pre-merge memories are cleanly restored to their respective original persons!
  assert.equal(store.memory.overview({ personId: personAId, status: "active" }).entries.length, 1);
  assert.equal(store.memory.overview({ personId: personBId, status: "active" }).entries.length, 1);

  modelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-after-undo", PRIV_SENDER_B, PRIV_SENDER_B, "撤销合并后私聊发言"));
  assert.equal(modelCalls.length, 1);
  const afterUndoPriv = modelCalls[0];
  assert.equal(
    afterUndoPriv[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refPersonB}" name="${refPersonB}"/>`,
  );
  assert.ok(!afterUndoPriv[3].content.includes("尘柒喵"), "After undo-merge, private chat B must not keep A's nickname");
  // Short-term context in private chat now reflects restored `refPersonB` (without A's nickname), while group message from A keeps `refPersonA`
  assert.match(
    afterUndoPriv[1].content,
    new RegExp(`<message role="user" sender="${privSenderAliasB}" person="${refPersonB}"[^>]*>合并期间的私聊发言`),
  );
  assert.match(
    afterUndoPriv[1].content,
    new RegExp(`<message role="user" name="尘柒喵" sender="${groupSenderAliasA}" person="${refPersonA}"[^>]*>群聊尘柒喵的合并前记忆素材`),
  );
  assertNoLeaks(afterUndoPriv);

  modelCalls.length = 0;
  await mockBot.emit(
    qqInbound("group", "g-after-undo", GROUP_SENDER_A, GROUP_OPENID, "撤销合并后群聊发言", { senderName: "尘柒喵" }),
  );
  assert.equal(modelCalls.length, 1);
  assert.equal(
    modelCalls[0][3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(groupConvId)}" type="group" sender="${groupSenderAliasA}" person="${refPersonA}" name="尘柒喵"/>`,
  );
  assertNoLeaks(modelCalls[0]);

  // --- Item 7: Re-merge B into A, reflect a joint cross-identity memory, then Split B into a new Person ---
  const previewMerge2 = await peopleApi("/api/v1/people/merge/preview", "POST", {
    sourceId: personBId,
    targetId: personAId,
    options: mergeOpts,
  });
  assert.equal(
    (
      await peopleApi("/api/v1/people/merge", "POST", {
        sourceId: personBId,
        targetId: personAId,
        options: mergeOpts,
        fingerprint: previewMerge2.body.result.fingerprint,
        reason: "再次合并以验证拆分身份",
      })
    ).status,
    200,
  );

  // Reflect a joint memory entry citing BOTH group message (`g-after-undo` from A) and private message (`p-after-undo` from B)
  state.reflectionMode = "joint_single_entry";
  const jointCycle = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(jointCycle).cycle.status === "done");
  const jointEntry = store.memory
    .overview({ personId: personAId, status: "active" })
    .entries.find(e => e.content.includes("共同确认了跨会话联调记录"));
  assert.ok(jointEntry, "Joint cross-identity memory entry should be active while merged");

  // Split private identity B out of `personAId` into a brand-new Person (`targetId: null`)
  const splitPreview = await peopleApi("/api/v1/people/split/preview", "POST", {
    sourceId: personAId,
    targetId: null,
    identities: [identityB.id],
  });
  assert.equal(splitPreview.status, 200);
  const splitRes = await peopleApi("/api/v1/people/split", "POST", {
    sourceId: personAId,
    targetId: null,
    identities: [identityB.id],
    fingerprint: splitPreview.body.result.fingerprint,
    reason: "拆分私聊身份到独立新人物",
  });
  assert.equal(splitRes.status, 200);
  const splitPersonId = splitRes.body.result.targetId;
  assert.notEqual(splitPersonId, personAId);
  assert.notEqual(splitPersonId, personBId);
  const refSplitPerson = personRef(splitPersonId);

  // Joint memory citing moved identity B + remaining identity A must be marked `invalid` rather than wrongly remaining active on `personAId`!
  const jointDetailAfterSplit = store.memory.entryDetail(jointEntry.id);
  assert.equal(jointDetailAfterSplit.entry.status, "invalid");

  modelCalls.length = 0;
  await mockBot.emit(qqInbound("c2c", "p-after-split", PRIV_SENDER_B, PRIV_SENDER_B, "拆分身份后再次私聊"));
  assert.equal(modelCalls.length, 1);
  const afterSplitPriv = modelCalls[0];
  assert.equal(
    afterSplitPriv[3].content,
    `<trigger-environment channel="qq-bot" conversation="${contextConversationId(privConvId)}" type="private" sender="${privSenderAliasB}" person="${refSplitPerson}" name="${refSplitPerson}"/>`,
  );
  assert.ok(!afterSplitPriv[3].content.includes(refPersonA), "Split identity must no longer link to original personRef");
  assert.ok(!afterSplitPriv[3].content.includes("尘柒喵"), "Split identity must no longer inherit original person's displayName");
  assert.ok(
    !afterSplitPriv[2].content.includes("共同确认了跨会话联调记录"),
    "Invalidated joint memory must not be injected after split",
  );
  assertNoLeaks(afterSplitPriv);

  // Also verify: if the named identity `identityA` itself is split away from `personAId`, `personAId` does NOT leak stale `people.display_name`
  const splitAPreview = await peopleApi("/api/v1/people/split/preview", "POST", {
    sourceId: personAId,
    targetId: null,
    identities: [identityA.id],
  });
  assert.equal(splitAPreview.status, 200);
  assert.equal(
    (
      await peopleApi("/api/v1/people/split", "POST", {
        sourceId: personAId,
        targetId: null,
        identities: [identityA.id],
        fingerprint: splitAPreview.body.result.fingerprint,
        reason: "拆分群身份验证原人物不残留旧昵称",
      })
    ).status,
    200,
  );
  const oldPersonNameAfterSplit = resolvePersonNameInfo(store.db, personAId);
  assert.equal(oldPersonNameAfterSplit.displayName, refPersonA);
  assert.equal(oldPersonNameAfterSplit.named, undefined);
});
