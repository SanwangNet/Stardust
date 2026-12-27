import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createStardustServer } from "../apps/server/dist/app.js";
import { contextAlias } from "../apps/server/dist/context-common.js";
import { captureLibraryRecord, commitContextLibraryPlan } from "../apps/server/dist/context-library.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { contextConversationId } from "../apps/server/dist/context-xml.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";
import { LogService } from "../apps/server/dist/logger.js";
import {
  MemoryPlanValidationError,
  validateMemorySynthesisPlan,
} from "../apps/server/dist/memory-plan.js";
import { memoryPersonRef } from "../apps/server/dist/memory-store.js";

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
    dbPath: join(root, "test.sqlite"),
    extRoot: join(root, "extensions"),
    defer: fn => cleanups.push(fn),
  };
}

function parseMessageIds(xml) {
  return [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
}

function parseExistingMemories(xml) {
  return [...xml.matchAll(/<memory-entry\b[^>]*\bid="([^"]+)"[^>]*\bversion="(\d+)"[^>]*>([\s\S]*?)<\/memory-entry>/g)].map(
    m => ({
      id: m[1],
      version: Number(m[2]),
      content: m[3],
    }),
  );
}

function qqInput(id, content, kind = "group", sender = "u-bai", target = "room-rd", extra = {}) {
  return {
    kind,
    rawEventType: kind === "group" ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
    senderId: sender,
    messageId: id,
    timestamp: new Date().toISOString(),
    content,
    ...(kind === "group" ? { groupOpenid: target } : {}),
    replyTarget: { scope: kind, targetId: target, msgId: id },
    ...extra,
  };
}

test("Items 1, 2, 3, 4, 5: Default 72h schedule, interval/toggle settings, manual reflection, restart recovery, and single catchup without backlog", async t => {
  const { dbPath, defer } = makeTempDir(t, "memory-schedule-");
  let virtualNow = Date.parse("2026-04-01T08:00:00.000Z");
  const reflectionCalls = [];

  const createModel = () => ({
    async chatContext(messages) {
      return `答复:${messages.at(-1).content}`;
    },
    async reflectMemory(modelId, prompt, inputXml, _signal, ctx) {
      reflectionCalls.push({ modelId, prompt, inputXml, stream: ctx?.stream });
      if (inputXml.startsWith("<memory-reflection>")) {
        const ids = parseMessageIds(inputXml);
        if (!ids.length) return JSON.stringify({ operations: [] });
        return JSON.stringify({
          operations: [
            {
              type: "create",
              sources: [ids[0]],
              kind: "global", subjects: [],
              content: `沉淀认知（批次首条 ${ids[0].slice(0, 8)}）：星尘确立长期反思机制。`,
            },
          ],
        });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        return JSON.stringify({ status: "insufficient_evidence" });
      }
      if (inputXml.startsWith("<memory-overview-reflection>")) {
        return JSON.stringify({ overview: "星尘已建立持续演化的长期记忆概览。" });
      }
      throw new Error("UNEXPECTED_STAGE");
    },
    contextCompressionAvailable: () => true,
  });

  let store = new ConversationService(createModel(), dbPath, undefined, undefined, {
    memoryClock: () => virtualNow,
  });
  defer(() => store?.close());

  // Item 1: Default interval is 72 hours (every 3 days) and autoReflect is enabled by default
  const initialOv = store.memory.overview();
  assert.equal(initialOv.settings.intervalHours, 72);
  assert.equal(initialOv.settings.autoReflect, true);
  assert.equal(initialOv.configured, false);

  store.memory.configure({ modelId: "reflect-v1" });
  store.startMemory();
  const afterConfig = store.memory.overview();
  assert.equal(afterConfig.configured, true);
  assert.equal(
    Date.parse(afterConfig.runtime.nextReflectionAt),
    virtualNow + 72 * 3_600_000,
    "Default schedule should be 72h ahead",
  );

  // Item 2: User can adjust interval (24h daily, custom 48h) and turn off autoReflect
  const cfg24 = store.memory.configure({ intervalHours: 24 });
  assert.equal(cfg24.intervalHours, 24);
  assert.equal(Date.parse(store.memory.overview().runtime.nextReflectionAt), virtualNow + 24 * 3_600_000);

  const cfgOff = store.memory.configure({ autoReflect: false });
  assert.equal(cfgOff.autoReflect, false);
  assert.equal(store.memory.overview().runtime.nextReflectionAt, null);

  // Advancing virtual clock by 4 days while autoReflect=false does NOT schedule any cycle
  virtualNow += 96 * 3_600_000;
  assert.equal(store.memory.checkSchedule(), null);
  assert.equal(store.memory.overview().cycles.length, 0);

  // Re-enable default 72h schedule
  store.memory.configure({ autoReflect: true, intervalHours: 72 });
  assert.equal(Date.parse(store.memory.overview().runtime.nextReflectionAt), virtualNow + 72 * 3_600_000);

  // Item 3: Manual reflection executes synthesize -> overview immediately and advances cursor
  const webConv = store.create("架构讨论");
  await store.submit(webConv.id, randomUUID(), "决定采用每三天一次的记忆反思策略。");
  const { cycleId: manualCycleId } = store.memory.reflectNow();
  await until(() => {
    const c = store.memory.overview().cycles.find(x => x.id === manualCycleId);
    return c && c.status === "done";
  });

  const postManual = store.memory.overview();
  assert.equal(postManual.runtime.activeEntryCount, 1);
  assert.equal(postManual.runtime.pendingMessageCount, 0);
  assert.ok(postManual.runtime.lastProcessedSequence >= 2);
  assert.equal(postManual.memoryOverview.status, "active");
  assert.match(postManual.memoryOverview.content, /长期记忆概览/);

  // Item 5: Offline missed multiple windows (advance 15 days = five 3-day windows!)
  // First verify when NO new messages exist, offline catchup runs ONLY ONCE, skips model calls, and resets nextReflectionAt!
  const callsBeforeIdleCatchup = reflectionCalls.length;
  store.close();
  store = undefined;

  virtualNow += 15 * 24 * 3_600_000; // 15 days offline!
  store = new ConversationService(createModel(), dbPath, undefined, undefined, {
    memoryClock: () => virtualNow,
  });
  store.startMemory();

  await until(() => {
    const catchupCycles = store.memory.overview().cycles.filter(c => c.triggerKind === "catchup");
    return catchupCycles.length === 1 && catchupCycles[0].status === "skipped";
  });
  assert.equal(
    reflectionCalls.length,
    callsBeforeIdleCatchup,
    "Catchup with zero changes must skip model invocation",
  );
  assert.equal(
    store.memory.overview().cycles.filter(c => c.triggerKind === "catchup").length,
    1,
    "Offline 15 days must trigger only ONE catchup cycle, never 5 backlogged cycles",
  );
  assert.equal(Date.parse(store.memory.overview().runtime.nextReflectionAt), virtualNow + 72 * 3_600_000);

  // Item 4: Restart recovery of an interrupted in-flight multi-batch cycle WITHOUT re-consuming committed batch 1!
  const prevCursor = store.memory.overview().runtime.lastProcessedSequence;
  await store.submit(webConv.id, randomUUID(), "第一批已提交的历史消息");
  const midCursor = store.messages(webConv.id).at(-1).sequence;
  await store.submit(webConv.id, randomUUID(), "第二批中断待恢复的历史消息");
  const finalTarget = store.messages(webConv.id).at(-1).sequence;

  store.close();
  store = undefined;

  // Simulate crash mid-cycle: batch 1 already advanced current_cursor=midCursor, attempt #2 was left in 'processing'
  const rawDb = new DatabaseSync(dbPath);
  const crashedCycleId = randomUUID();
  const crashedAttemptId = randomUUID();
  const crashIso = new Date(virtualNow).toISOString();
  rawDb.prepare("UPDATE memory_state SET last_processed_sequence=? WHERE id=1").run(midCursor);
  rawDb
    .prepare(
      `INSERT INTO memory_cycles(
        id, trigger_kind, status, start_cursor, current_cursor, target_sequence,
        phase, snapshot, batch_count, updated_impressions, overview_updated, failures, created_at, started_at
      ) VALUES(?, 'scheduled', 'processing', ?, ?, ?, 'synthesize', '{}', 1, 0, 0, 0, ?, ?)`,
    )
    .run(crashedCycleId, prevCursor, midCursor, finalTarget, crashIso, crashIso);
  rawDb
    .prepare(
      `INSERT INTO memory_attempts(
        id, cycle_id, attempt_number, stage, model_id, status, input_bytes, started_at
      ) VALUES(?, ?, 2, 'synthesize', 'reflect-v1', 'processing', 512, ?)`,
    )
    .run(crashedAttemptId, crashedCycleId, crashIso);
  rawDb.close();

  reflectionCalls.length = 0;
  store = new ConversationService(createModel(), dbPath, undefined, undefined, {
    memoryClock: () => virtualNow,
  });
  store.startMemory();

  await until(() => store.memory.cycleDetail(crashedCycleId).cycle.status === "done");
  const recoveredDetail = store.memory.cycleDetail(crashedCycleId);
  const cancelledAttempt = recoveredDetail.attempts.find(a => a.id === crashedAttemptId);
  assert.equal(cancelledAttempt.status, "cancelled");
  assert.equal(cancelledAttempt.error, "INTERRUPTED");
  // Resumed synthesize input MUST contain batch 2 ("第二批中断待恢复") and NOT re-process batch 1 ("第一批已提交") in <new-history>!
  const resumedSynthCall = reflectionCalls.find(c => c.inputXml.startsWith("<memory-reflection>"));
  const newHistoryBlock = /<new-history>[\s\S]*?<\/new-history>/.exec(resumedSynthCall.inputXml)?.[0] ?? "";
  assert.match(newHistoryBlock, /第二批中断待恢复的历史消息/);
  assert.doesNotMatch(newHistoryBlock, /第一批已提交的历史消息/);
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, finalTarget);
});

test("Items 6, 7, 8, 9, 21: Evicted raw history reading, scope synthesis pause independence, cursor safety on failure, and bounded multi-batch processing", async t => {
  const { dbPath, defer } = makeTempDir(t, "memory-cursor-batch-");
  const synthBatchesSeen = [];
  let shouldFailModel = false;

  const model = {
    async chatContext(messages) {
      return `回复:${messages.at(-1).content}`;
    },
    async reflectMemory(_modelId, _prompt, inputXml) {
      if (shouldFailModel) {
        return "```json\n{\"operations\": [{\"type\": \"forged\"}]}\n```";
      }
      if (inputXml.startsWith("<memory-reflection>")) {
        const ids = parseMessageIds(inputXml);
        synthBatchesSeen.push({ ids, inputXml });
        const existing = parseExistingMemories(inputXml);
        if (!ids.length) return JSON.stringify({ operations: [] });
        if (existing.length > 0) {
          return JSON.stringify({
            operations: [
              {
                type: "update",
                target: existing[0].id,
                version: existing[0].version,
                sources: [ids[0]],
                content: `累计多批沉淀：已处理至批次 #${synthBatchesSeen.length}。`,
              },
            ],
          });
        }
        return JSON.stringify({
          operations: [
            {
              type: "create",
              sources: [ids[0]],
              kind: "global", subjects: [],
              content: "首批发掘出已退出活跃窗口的关键历史认知。",
            },
          ],
        });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        return JSON.stringify({ status: "insufficient_evidence" });
      }
      if (inputXml.startsWith("<memory-overview-reflection>")) {
        return JSON.stringify({ overview: "多批次反思概览已完成。" });
      }
      throw new Error("UNEXPECTED");
    },
    contextCompressionAvailable: () => true,
  };

  let store = new ConversationService(model, dbPath);
  defer(() => store?.close());
  store.memory.configure({ modelId: "reflect-batch", inputBudgetBytes: 5000, autoReflect: false });

  const conv = store.create("长历史与窗口淘汰验证");
  await store.submit(conv.id, randomUUID(), "已淘汰早期事实：星尘最初采用 SQLite WAL 单库架构。");
  const earlyMessages = store.messages(conv.id);
  const evictedMsgId = earlyMessages[0].id;

  // Evict the early message from active short-term window AND create a long-term context entry + an in-flight synthesis job!
  store.close();
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA foreign_keys=ON");
  const webScopeId = rawDb.prepare("SELECT scope_id FROM context_scope_conversations WHERE conversation_id=?").get(conv.id).scope_id;
  const captured = captureLibraryRecord(rawDb, webScopeId, evictedMsgId, conv.id);
  const nowIso = new Date().toISOString();
  rawDb
    .prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at) VALUES('done-synth',?,'synthesize','processing',?,?)")
    .run(webScopeId, JSON.stringify({ kind: "synthesize", records: [captured], entries: [], scopeRevision: 0 }), nowIso);
  commitContextLibraryPlan(rawDb, "done-synth", {
    operations: [{ type: "create", sources: [evictedMsgId], content: "长期经历：已完成早期架构选型。" }],
  });
  // Confirm evictedMsgId is now active=0 in context_records!
  assert.equal(
    rawDb.prepare("SELECT active FROM context_records WHERE message_id=?").get(evictedMsgId).active,
    0,
    "Early message must have exited the active short-term window",
  );
  // Also insert an open 'processing' synthesize job on webScopeId so Main Agent pauses <long-term> for webScopeId!
  rawDb
    .prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at) VALUES('paused-synth',?,'synthesize','processing','{}',?)")
    .run(webScopeId, nowIso);
  rawDb.close();

  store = new ConversationService(model, dbPath);
  // Do NOT call store.library.start() so 'paused-synth' stays in 'processing' state to test Item 6 & Item 21!
  store.startMemory();

  // Item 8: Model failure / invalid output MUST NOT advance last_processed_sequence!
  shouldFailModel = true;
  const { cycleId: failCycleId } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(failCycleId).cycle.status === "failed", 10000);
  assert.equal(
    store.memory.overview().runtime.lastProcessedSequence,
    0,
    "Item 8: Failed reflection cycle must NEVER advance last_processed_sequence",
  );

  // Item 6 & 7: Recover model and retry -> reads active=0 evicted raw history AND reads <long-term-context> despite paused scope synthesis!
  shouldFailModel = false;
  synthBatchesSeen.length = 0;
  store.memory.retryCycle(failCycleId);
  await until(() => store.memory.cycleDetail(failCycleId).cycle.status === "done");

  assert.equal(synthBatchesSeen.length, 1);
  assert.ok(synthBatchesSeen[0].ids.includes(evictedMsgId), "Item 6: Must read raw message that exited short-term window");
  assert.match(
    synthBatchesSeen[0].inputXml,
    /<long-term-context>[\s\S]*长期经历：已完成早期架构选型。[\s\S]*<\/long-term-context>/,
    "Item 6: Background reflection must read long-term context even while scope synthesis is paused for Main Agent",
  );
  const cursorAfterFirst = store.memory.overview().runtime.lastProcessedSequence;
  assert.ok(cursorAfterFirst > 0, "Item 7: Cursor advances after successful commit");

  // Item 21: While webScopeId's short-term synthesis is still paused ('paused-synth' is processing), Main Agent STILL receives <memory>!
  const agentSnap = await store.context.forWeb(conv.id).prepare("验证压缩暂停期间的记忆读取");
  const ctxMsg = agentSnap.messages.find(m => m.content.startsWith("<context>")).content;
  const memMsg = agentSnap.messages.find(m => m.content.startsWith("<memory")).content;
  assert.doesNotMatch(ctxMsg, /已完成早期架构选型/, "Scope <long-term> is paused for Main Agent");
  assert.match(memMsg, /首批发掘出已退出活跃窗口的关键历史认知/, "Item 21: <memory> remains active and readable during context synthesis pause");

  // Item 9: Bounded multi-batch processing for large history (40 turns = 80 messages > MAX_BATCH_MESSAGES=60 & 5000B budget)
  for (let i = 1; i <= 35; i++) {
    await store.submit(conv.id, randomUUID(), `第 ${i} 轮深度架构记录：${"扩展讨论细节与模块职责边界说明。".repeat(4)}`);
  }
  const maxSeqBeforeBulk = store.memory.overview().runtime.maxSequence;
  synthBatchesSeen.length = 0;
  const { cycleId: bulkCycleId } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(bulkCycleId).cycle.status === "done", 12000);

  const bulkCycle = store.memory.cycleDetail(bulkCycleId).cycle;
  assert.ok(bulkCycle.batchCount >= 3, `Item 9: Expected >=3 bounded batches, got ${bulkCycle.batchCount}`);
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, maxSeqBeforeBulk);
  assert.equal(store.memory.overview().runtime.activeEntryCount, 1, "Item 10: Updates existing memory rather than duplicating");
});

test("Items 10, 11, 12, 13, 25: Same-fact update, past-vs-current state evolution, user correction protection, chatter omission, protocol rejections, and sanitized diagnostics", async t => {
  const { dbPath, defer } = makeTempDir(t, "memory-protocol-");
  let nextSynthPlan = null;
  let nextFinishReason = "stop";

  const model = {
    async chatContext() {
      return "收到";
    },
    async reflectMemory(_modelId, _prompt, inputXml, _signal, ctx) {
      if (ctx) ctx.responseMeta = { finishReason: nextFinishReason, truncated: nextFinishReason === "length" };
      if (inputXml.startsWith("<memory-reflection>")) {
        if (typeof nextSynthPlan === "function") {
          return nextSynthPlan(inputXml);
        }
        return JSON.stringify({ operations: [] });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        const ref = /<person\b[^>]*\bref="([^"]+)"/.exec(inputXml)?.[1];
        return JSON.stringify({
          status: "updated",
          impression: `[[person:${ref}]]偏好简洁架构，持续推进客户端开发。`,
        });
      }
      if (inputXml.startsWith("<memory-overview-reflection>")) {
        return JSON.stringify({ overview: "当前沉淀了关于客户端项目演进的长期记忆。" });
      }
      throw new Error("UNEXPECTED");
    },
    contextCompressionAvailable: () => true,
  };

  const store = new ConversationService(model, dbPath);
  defer(() => store.close());
  store.memory.configure({ modelId: "reflect-proto", autoReflect: false });
  store.startMemory();

  // Observe QQ member "阿哲" with secret IDs to also test redaction in diagnostics!
  const meta = { observedAt: "2026-04-01T00:00:00Z", source: "test" };
  const obs = store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-sec-999", spaceType: "group", externalId: "grp-sec-888", displayName: "开发组", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "uid-sec-777", displayName: "阿哲", ...meta },
    membership: { displayName: "阿哲", ...meta },
  });
  const azheId = obs.identity.personId;
  const azheRef = memoryPersonRef(azheId);

  store.recordQQ(
    {
      channelId: "qq-bot",
      identityAccountId: "bot-sec-999",
      conversationType: "group",
      conversationId: "grp-sec-888",
      senderId: "uid-sec-777",
      senderName: "阿哲",
      messageId: "m-kotlin-1",
      timestamp: "2026-04-01T01:00:00Z",
      content: "我最近正在系统学习 Kotlin，准备写一个音乐播放器。",
    },
    "加油！",
  );

  // Cycle 1: Create initial memory "正在学习 Kotlin"
  nextSynthPlan = xml => {
    const ids = parseMessageIds(xml);
    return JSON.stringify({
      operations: [
        {
          type: "create",
          sources: [ids[0]],
          kind: "global", subjects: [],
          people: [azheRef],
          content: `[[person:${azheRef}]]正在学习 Kotlin 并计划开发音乐播放器。`,
        },
      ],
    });
  };
  let c1 = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(c1).cycle.status === "done");
  let entries = store.memory.overview({ status: "active" }).entries;
  assert.equal(entries.length, 1);
  const kotlinEntryId = entries[0].id;
  assert.equal(entries[0].version, 1);
  assert.match(entries[0].content, /阿哲正在学习 Kotlin/);

  // Item 10 & 11: State change ("已经用 Kotlin 完成播放器开发，目前暂停维护") -> updates existing memory (v2) distinguishing past vs current!
  store.recordQQ(
    {
      channelId: "qq-bot",
      identityAccountId: "bot-sec-999",
      conversationType: "group",
      conversationId: "grp-sec-888",
      senderId: "uid-sec-777",
      senderName: "阿哲",
      messageId: "m-kotlin-2",
      timestamp: "2026-04-02T01:00:00Z",
      content: "播放器用 Kotlin 做完了！不过这几个月先暂停维护。",
    },
    "明白，已记录项目阶段状态。",
  );
  nextSynthPlan = xml => {
    const ids = parseMessageIds(xml);
    const ex = parseExistingMemories(xml)[0];
    return JSON.stringify({
      operations: [
        {
          type: "update",
          target: ex.id,
          version: ex.version,
          sources: [ids[0]],
          people: [azheRef],
          content: `[[person:${azheRef}]]具有 Kotlin 音乐播放器开发经历，该项目目前处于暂停维护状态。`,
        },
      ],
    });
  };
  let c2 = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(c2).cycle.status === "done");
  entries = store.memory.overview({ status: "active" }).entries;
  assert.equal(entries.length, 1, "Item 10: Must update existing memory instead of appending new entry");
  assert.equal(entries[0].id, kotlinEntryId);
  assert.equal(entries[0].version, 2);
  assert.match(entries[0].content, /具有 Kotlin 音乐播放器开发经历，该项目目前处于暂停维护状态/);
  const detailV2 = store.memory.entryDetail(kotlinEntryId);
  assert.equal(detailV2.versions.length, 2, "Revision history keeps v1 and v2");

  // Item 12: Unworthy chatter is legally omitted via `omit` and `{"operations":[]}` while advancing cursor!
  const webChat = store.create("日常闲聊");
  await store.submit(webChat.id, randomUUID(), "哈哈哈今天午饭吃什么");
  nextSynthPlan = xml => {
    const ids = parseMessageIds(xml);
    return JSON.stringify({ operations: [{ type: "omit", sources: ids }] });
  };
  let cOmit = store.memory.reflectNow().cycleId;
  await until(() => store.memory.cycleDetail(cOmit).cycle.status === "done");
  assert.equal(store.memory.overview({ status: "active" }).entries.length, 1, "Item 12: Omitted chatter creates 0 memories");
  assert.equal(store.memory.overview().runtime.pendingMessageCount, 0, "Item 12: Cursor advances past omitted chatter");

  // User manually corrects the memory -> v3 (`origin = "user_corrected"`)
  const corrected = store.memory.correctEntry(kotlinEntryId, {
    content: "阿哲具有 Kotlin 桌面与移动端播放器开发经历，目前该项目暂停功能更新、仅保留基础维护。",
    expectedVersion: 2,
  });
  assert.equal(corrected.version, 3);
  assert.equal(corrected.origin, "user_corrected");

  // Item 13: Unit-verify all illegal plan rejection codes directly AND end-to-end failed cycle diagnostics (Item 25)!
  const unitInput = {
    sources: [{ id: "msg-valid-1", sequence: 10, personRef: azheRef, personId: azheId }],
    entries: [
      { id: kotlinEntryId, version: 3, personRefs: [azheRef], userCorrected: true, userCorrectedSequence: 20 },
    ],
    personIdByRef: new Map([[azheRef, azheId]]),
  };
  const assertRejectCode = (payload, expectedCode) => {
    assert.throws(
      () => validateMemorySynthesisPlan(unitInput, typeof payload === "string" ? payload : JSON.stringify(payload)),
      err => err instanceof MemoryPlanValidationError && err.diagnostic.code === expectedCode,
      `Expected rejection code ${expectedCode}`,
    );
  };
  assertRejectCode({ operations: [{ type: "create", sources: ["forged-msg"], content: "伪造来源" }] }, "UNKNOWN_SOURCE_ID");
  assertRejectCode({ operations: [{ type: "update", target: "non-existent", version: 1, sources: ["msg-valid-1"], content: "伪造目标" }] }, "UNKNOWN_MEMORY_ID");
  assertRejectCode({ operations: [{ type: "update", target: kotlinEntryId, version: 2, sources: ["msg-valid-1"], content: "旧版本" }] }, "MEMORY_VERSION_MISMATCH");
  assertRejectCode({ operations: [{ type: "create", sources: ["msg-valid-1"], people: ["人物-ffffffffffffffff"], content: "伪造人物" }] }, "INVALID_PERSON_REFERENCE");
  assertRejectCode({ operations: [{ type: "update", target: kotlinEntryId, version: 3, sources: ["msg-valid-1"], content: "无新证据覆盖人工纠正" }] }, "USER_CORRECTION_PROTECTED");
  assertRejectCode({ operations: [{ type: "forget", target: kotlinEntryId, version: 3 }] }, "USER_CORRECTION_PROTECTED");
  assertRejectCode({ operations: [{ type: "create", sources: ["msg-valid-1"], content: "阿哲的靠谱度评分：92/100，MBTI 为 INTJ。" }] }, "FORBIDDEN_PERSON_SCORE");
  assertRejectCode("```json\n{\"operations\":[]}\n```", "JSON_PARSE_FAILED");

  // Item 13 & 25: End-to-end illegal model output in coordinator leaves memory store untouched and records full sanitized diagnostics!
  await store.submit(webChat.id, randomUUID(), "测试非法模型输出不会污染记忆库");
  nextFinishReason = "length";
  nextSynthPlan = () =>
    JSON.stringify({
      operations: [
        {
          type: "create",
          sources: ["forged-id-with-Bearer sk-secret1234567890abcdef and uid-sec-777"],
          content: "非法记忆",
        },
      ],
    });
  const { cycleId: diagCycleId } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(diagCycleId).cycle.status === "failed", 10000);

  // Memory store was NOT polluted and user_corrected v3 remains intact!
  const afterIllegal = store.memory.overview({ status: "active" }).entries;
  assert.equal(afterIllegal.length, 1);
  assert.equal(afterIllegal[0].version, 3);
  assert.match(afterIllegal[0].content, /仅保留基础维护/);

  // Item 25: Inspect retained diagnostics on the failed cycle
  const diag = store.memory.cycleDetail(diagCycleId);
  assert.equal(diag.cycle.status, "failed");
  assert.ok(diag.attempts.length >= 1);
  const latestAttempt = diag.attempts[0];
  assert.equal(latestAttempt.modelId, "reflect-proto");
  assert.ok(latestAttempt.inputBytes > 0);
  assert.ok(latestAttempt.outputBytes > 0);
  assert.equal(latestAttempt.finishReason, "length");
  assert.equal(latestAttempt.outputTruncated, true);
  assert.equal(latestAttempt.validationError.code, "UNKNOWN_SOURCE_ID");
  assert.ok(latestAttempt.promptText.length > 20);
  assert.ok(latestAttempt.inputText.includes("<memory-reflection>"));
  // Secret token and raw platform sender ID were sanitized!
  assert.doesNotMatch(latestAttempt.rawOutput, /sk-secret1234567890abcdef|uid-sec-777|bot-sec-999|grp-sec-888/);
  assert.match(latestAttempt.rawOutput, /\[凭据已隐藏\]|\[REDACTED\]/);
  assert.match(latestAttempt.rawOutput, /\[已隐藏\]/);
  nextFinishReason = "stop";
});

test("Items 14, 15, 16, 17, 18, 19: Same-nickname isolation, person rename preservation, impression updates & invalidation, persisted overview, and zero-model-call UI reads", async t => {
  const { dbPath, extRoot, defer } = makeTempDir(t, "memory-people-ui-");
  mkdirSync(extRoot, { recursive: true });
  let modelCallCount = 0;

  const model = {
    async chatContext() {
      modelCallCount++;
      return "收到";
    },
    async reflectMemory(_modelId, _prompt, inputXml) {
      modelCallCount++;
      if (inputXml.startsWith("<memory-reflection>")) {
        const msgMatches = [
          ...inputXml.matchAll(/<message\b[^>]*\bid="([^"]+)"[^>]*\bperson="([^"]+)"[^>]*>([\s\S]*?)<\/message>/g),
        ];
        const ops = msgMatches.map(m => ({
          type: "create",
          sources: [m[1]],
          kind: "person",
          subjects: [m[2]],
          content: m[3].includes("Tokio")
            ? `[[person:${m[2]}]]正在优化 Rust Tokio 调度延迟。`
            : m[3].includes("Rust")
              ? `[[person:${m[2]}]]熟悉 Rust 异步服务端开发。`
              : `[[person:${m[2]}]]热爱水彩插画与胶片摄影。`,
        }));
        return JSON.stringify({ operations: ops });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        const ref = /<person\b[^>]*\bref="([^"]+)"/.exec(inputXml)?.[1];
        if (inputXml.includes("Rust")) {
          return JSON.stringify({
            status: "updated",
            impression: `[[person:${ref}]]专注于 Rust 后端工程，表达干练直接。`,
          });
        }
        return JSON.stringify({
          status: "updated",
          impression: `[[person:${ref}]]长期从事水彩与摄影创作，注重视觉细节。`,
        });
      }
      if (inputXml.startsWith("<memory-overview-reflection>")) {
        return JSON.stringify({ overview: "星尘认识两位同名但处于不同群组的伙伴，分别专注于系统工程与视觉创作。" });
      }
      throw new Error("UNEXPECTED");
    },
    contextCompressionAvailable: () => true,
  };

  const store = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(extRoot, model, [webChatExtension], new LogService(50, () => {}));
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: extensions,
    modelService: model,
    conversationService: store,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  defer(async () => {
    server.closeAllConnections();
    await extensions.shutdown();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });

  let controlToken = "";
  const api = async (path, method = "GET", body) => {
    if (!controlToken && path.startsWith("/api/v1/people")) {
      const sess = await fetch(`${origin}/api/v1/control-session`, { headers: { origin } });
      controlToken = (await sess.json()).token;
    }
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        origin,
        ...(controlToken ? { "x-stardust-control-token": controlToken } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // Item 14: Two distinct people in two different QQ groups BOTH named "小白", plus a 3rd person "路人甲" with no memories
  const meta = { observedAt: "2026-04-03T00:00:00Z", source: "test" };
  const baiA = store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-1", spaceType: "group", externalId: "group-rust", displayName: "系统编程群", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "u-bai-rust", displayName: "小白", ...meta },
    membership: { displayName: "小白", ...meta },
  }).identity.personId;
  const baiB = store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "bot-1", spaceType: "group", externalId: "group-art", displayName: "插画摄影群", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "u-bai-art", displayName: "小白", ...meta },
    membership: { displayName: "小白", ...meta },
  }).identity.personId;
  const passerby = store.people.createPerson({ displayName: "路人甲" }).id;

  assert.notEqual(baiA, baiB);
  assert.notEqual(memoryPersonRef(baiA), memoryPersonRef(baiB));

  store.recordQQ(
    {
      channelId: "qq-bot",
      identityAccountId: "bot-1",
      conversationType: "group",
      conversationId: "group-rust",
      senderId: "u-bai-rust",
      senderName: "小白",
      messageId: "m-bai-a",
      timestamp: "2026-04-03T01:00:00Z",
      content: "我在用 Rust 写异步网关。",
    },
    "很棒",
  );
  store.recordQQ(
    {
      channelId: "qq-bot",
      identityAccountId: "bot-1",
      conversationType: "group",
      conversationId: "group-art",
      senderId: "u-bai-art",
      senderName: "小白",
      messageId: "m-bai-b",
      timestamp: "2026-04-03T01:05:00Z",
      content: "周末画了一幅新的水彩插画。",
    },
    "好看",
  );

  store.memory.configure({ modelId: "reflect-people", autoReflect: false });
  store.startMemory();
  const { cycleId } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(cycleId).cycle.status === "done");

  // Item 18 & 19: Opening GET /api/v1/memory and GET /api/v1/people/:id MUST invoke 0 model requests!
  const callsBeforeReads = modelCallCount;
  const memPage = await api("/api/v1/memory");
  assert.equal(memPage.status, 200);
  assert.equal(memPage.body.memoryOverview.status, "active");
  assert.match(memPage.body.memoryOverview.content, /系统工程与视觉创作/);

  const detailA = await api(`/api/v1/people/${baiA}`);
  const detailB = await api(`/api/v1/people/${baiB}`);
  const detailPasser = await api(`/api/v1/people/${passerby}`);
  assert.equal(detailA.status, 200);
  assert.equal(detailB.status, 200);
  assert.equal(detailPasser.status, 200);
  assert.equal(modelCallCount, callsBeforeReads, "Items 18 & 19: Reading memory & people pages must trigger 0 model calls");

  // Verify Item 14: Same-nickname people keep strictly separate memories & impressions!
  assert.equal(detailA.body.person.impression.status, "active");
  assert.match(detailA.body.person.impression.content, /Rust 后端工程/);
  assert.doesNotMatch(detailA.body.person.impression.content, /水彩/);
  assert.equal(detailA.body.person.memories.length, 1);
  assert.match(detailA.body.person.memories[0].content, /Rust/);

  assert.equal(detailB.body.person.impression.status, "active");
  assert.match(detailB.body.person.impression.content, /水彩与摄影/);
  assert.doesNotMatch(detailB.body.person.impression.content, /Rust/);

  // Empty state for person without impression
  assert.equal(detailPasser.body.person.impression.status, "empty");
  assert.equal(detailPasser.body.person.impression.content, null);
  assert.equal(detailPasser.body.person.memories.length, 0);

  // Item 15: Rename baiA -> "白工（后端）", verify existing memories & impression survive and render new name!
  const verA = store.people.getPerson(baiA).version;
  store.people.editPerson(baiA, verA, "白工（后端）", null);
  const afterRename = await api(`/api/v1/people/${baiA}`);
  assert.equal(afterRename.body.person.impression.status, "active");
  assert.match(afterRename.body.person.impression.content, /白工（后端）专注于 Rust 后端工程/);
  assert.match(afterRename.body.person.memories[0].content, /白工（后端）熟悉 Rust/);

  // Item 16: New evidence for baiA updates ONLY baiA's impression (baiB's impression updatedAt stays untouched!)
  const baiBUpdatedBefore = detailB.body.person.impression.updatedAt;
  await sleep(20);
  store.recordQQ(
    {
      channelId: "qq-bot",
      identityAccountId: "bot-1",
      conversationType: "group",
      conversationId: "group-rust",
      senderId: "u-bai-rust",
      senderName: "小白",
      messageId: "m-bai-a2",
      timestamp: "2026-04-04T01:00:00Z",
      content: "最近还在深入调优 Rust Tokio 调度延迟。",
    },
    "收到",
  );
  const { cycleId: cycle2 } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(cycle2).cycle.status === "done");
  assert.equal((await api(`/api/v1/people/${baiB}`)).body.person.impression.updatedAt, baiBUpdatedBefore, "Unchanged person impression was not needlessly regenerated");

  // Item 17 & 18: Logically forgetting baiB's memory immediately invalidates baiB's impression AND marks memoryOverview stale (without deleting raw chat messages!)
  const baiBMemId = detailB.body.person.memories[0].id;
  const forgetRes = await api(`/api/v1/memory/entries/${baiBMemId}/forget`, "POST", { expectedVersion: 1 });
  assert.equal(forgetRes.status, 200);

  const baiBAfterForget = await api(`/api/v1/people/${baiB}`);
  assert.equal(baiBAfterForget.body.person.impression.status, "stale", "Item 17: Impression immediately marked stale when underlying memory is forgotten");
  assert.equal(baiBAfterForget.body.person.impression.content, null, "Item 17: Never serve outdated person impression");

  const memAfterForget = await api("/api/v1/memory");
  assert.equal(memAfterForget.body.memoryOverview.status, "stale", "Item 18: Overview marked stale on memory change");
  assert.equal(memAfterForget.body.memoryOverview.content, null);

  // Raw chat message for baiB was NOT deleted!
  const artConvId = qqKeys({
    channelId: "qq-bot",
    identityAccountId: "bot-1",
    conversationType: "group",
    conversationId: "group-art",
    senderId: "u-bai-art",
    messageId: "m-bai-b",
    content: "x",
  }).conversationId;
  assert.equal(store.messages(artConvId).length, 2, "Logical forget must preserve raw chat history");

  // Item 17 (Merge safety): Merging two people with impressions MUST mark target impression stale and NEVER concatenate strings!
  const mergeOpts = { nameChoice: "target", noteChoice: "target" };
  const preview = store.people.previewMerge(passerby, baiA, mergeOpts);
  store.people.mergePeople(passerby, baiA, mergeOpts, preview.fingerprint, "确认合并同一人物");
  const targetAfterMerge = await api(`/api/v1/people/${baiA}`);
  assert.equal(targetAfterMerge.body.person.impression.status, "stale", "Merging people revalidates impression as stale rather than concatenating");
  assert.equal(targetAfterMerge.body.person.impression.content, null);
});

test("Items 20, 22, 23, 24: Main Agent 5-part <memory> injection (Web & QQ), loadBudgetBytes & assemblyBudgetBytes safety, Context Scope non-regression, and Admin/Tool security boundaries", async t => {
  const { dbPath, extRoot, defer } = makeTempDir(t, "memory-agent-inject-");
  mkdirSync(extRoot, { recursive: true });

  const handlers = new Map();
  const agentCalls = [];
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
    async sendText() {
      return { id: "qq-sent" };
    },
    emit(ev) {
      return handlers.get("message")({}, ev);
    },
  };

  const model = {
    async chatContext(messages) {
      agentCalls.push({ mode: "chatContext", messages: structuredClone(messages) });
      return `QQ答复:${messages.at(-1).content}`;
    },
    async chatWithTools(messages, tools) {
      agentCalls.push({ mode: "chatWithTools", messages: structuredClone(messages), tools: structuredClone(tools) });
      return { content: `Web答复:${messages.at(-1).content}`, toolCalls: [] };
    },
    async reflectMemory(_modelId, _prompt, inputXml) {
      if (inputXml.startsWith("<memory-reflection>")) {
        const m = /<message\b[^>]*\bid="([^"]+)"[^>]*\bperson="([^"]+)"/.exec(inputXml);
        if (m) {
          return JSON.stringify({
            operations: [
              {
                type: "create",
                sources: [m[1]],
                kind: "person",
                subjects: [m[2]],
                content: `[[person:${m[2]}]]负责星尘网关压测，约定周五前补充基准报告。`,
              },
            ],
          });
        }
        return JSON.stringify({ operations: [] });
      }
      if (inputXml.startsWith("<person-impression-reflection>")) {
        const ref = /<person\b[^>]*\bref="([^"]+)"/.exec(inputXml)?.[1];
        return JSON.stringify({
          status: "updated",
          impression: `[[person:${ref}]]行事严谨，关注服务端吞吐与稳定性。`,
        });
      }
      if (inputXml.startsWith("<memory-overview-reflection>")) {
        return JSON.stringify({ overview: "团队正在推进网关压测与基准报告。" });
      }
      throw new Error("UNEXPECTED");
    },
    contextCompressionAvailable: () => true,
  };

  const store = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(
    extRoot,
    model,
    [webChatExtension, createQQBotExtension(async () => mockBot)],
    new LogService(100, () => {}),
  );
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    extensionManager: extensions,
    modelService: model,
    conversationService: store,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  defer(async () => {
    server.closeAllConnections();
    await extensions.shutdown();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });

  await extensions.install("qq-bot");
  await extensions.saveConfig("qq-bot", { appId: "bot-priv-app", appSecret: "bot-priv-sec" });
  await extensions.enable("qq-bot");
  await until(() => handlers.has("message"));

  // Trigger a QQ group message from "小青" in "性能压测群" + another QQ group "产品设计群" (Item 23: independent group scopes)
  await mockBot.emit(
    qqInput("qq-m1", "周五前我会把网关压测报告整理出来", "group", "u-qing-secret", "grp-perf-secret", {
      senderName: "小青",
      groupName: "性能压测群",
    }),
  );
  await mockBot.emit(
    qqInput("qq-m2", "产品设计稿今天定版", "group", "u-lin-secret", "grp-design-secret", {
      senderName: "小林",
      groupName: "产品设计群",
    }),
  );

  // Item 23: Verify QQ created 2 independent group Context Scopes + 1 default scope without regression
  const ctxRes = await fetch(`${origin}/api/v1/context`, { headers: { origin } });
  const ctxBody = await ctxRes.json();
  const qqScopes = ctxBody.scopes.filter(s => s.channelId === "qq-bot");
  assert.equal(qqScopes.filter(s => s.kind === "group").length, 2, "Item 23: Each QQ group maintains its independent Context Scope");

  // Reflect Memory
  store.memory.configure({ modelId: "reflect-agent", autoReflect: false });
  store.startMemory();
  const { cycleId } = store.memory.reflectNow();
  await until(() => store.memory.cycleDetail(cycleId).cycle.status === "done");

  const qingPerson = store.people.listPersons().find(p => p.displayName === "小青");
  assert.ok(qingPerson);
  const qingRef = memoryPersonRef(qingPerson.id);
  const perfConvId = qqKeys({
    channelId: "qq-bot",
    identityAccountId: "bot-priv-app",
    conversationType: "group",
    conversationId: "grp-perf-secret",
    senderId: "u-qing-secret",
    messageId: "qq-m1",
    content: "x",
  }).conversationId;
  const qingAlias = contextAlias(perfConvId, "u-qing-secret");

  // Item 20: Trigger Web Main Agent request -> verify exact 5-part message sequence & <memory> content!
  const webConv = store.create("Web 控制台对话");
  agentCalls.length = 0;
  const webSend = await fetch(`${origin}/api/v1/conversations/${webConv.id}/messages`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ requestId: randomUUID(), content: "目前压测工作是谁跟进？" }),
  });
  assert.equal(webSend.status, 200);
  assert.equal(agentCalls.length, 1);

  const webMsgs = agentCalls[0].messages;
  assert.ok(webMsgs.length >= 5, "Item 20: Main Agent message sequence includes system, <context>, <memory>, <trigger-environment>, and current");
  const systemCombined = webMsgs.filter(m => m.role === "system").map(m => m.content).join("\n");
  assert.match(systemCombined, /当前事件 > 短期上下文 > 长期上下文 > Memory/);
  assert.match(systemCombined, /知道一件事不意味着应该告诉所有人/);
  const webCtxMsg = webMsgs.find(m => typeof m.content === "string" && m.content.startsWith("<context>"));
  const webMemMsg = webMsgs.find(m => typeof m.content === "string" && m.content.startsWith("<memory>"));
  const webEnvMsg = webMsgs.find(m => typeof m.content === "string" && m.content.startsWith("<trigger-environment"));
  assert.ok(webCtxMsg && webMemMsg && webEnvMsg);
  assert.ok(webMsgs.indexOf(webCtxMsg) < webMsgs.indexOf(webMemMsg));
  assert.ok(webMsgs.indexOf(webMemMsg) < webMsgs.indexOf(webEnvMsg));
  assert.ok(webMsgs.indexOf(webEnvMsg) < webMsgs.length - 1);
  assert.match(webMemMsg.content, new RegExp(`<entry kind="person" subjects="${qingRef}"><person ref="${qingRef}">小青</person>负责星尘网关压测`));
  assert.match(webMemMsg.content, new RegExp(`<person ref="${qingRef}" name="小青" aliases="${qingAlias}"><impression><person ref="${qingRef}">小青</person>行事严谨`));
  assert.equal(webEnvMsg.content, `<trigger-environment channel="web" conversation="${contextConversationId(webConv.id)}" type="web"/>`);
  assert.equal(webMsgs.at(-1).content, "目前压测工作是谁跟进？");

  // Never leak raw person UUID, memory entry UUID/version, or QQ platform openids!
  const serializedWebCall = JSON.stringify(webMsgs);
  assert.ok(!serializedWebCall.includes(qingPerson.id), "Raw person.id UUID must never appear in Main Agent prompt");
  assert.doesNotMatch(serializedWebCall, /u-qing-secret|grp-perf-secret|bot-priv-app|bot-priv-sec/);
  assert.doesNotMatch(webMemMsg.content, /\bversion=|\bid="/);

  // Item 24: Verify NO active memory tools (`memory.remember`, `memory.update`, `memory.forget`) exist, and admin/tool boundaries hold!
  const toolNames = (agentCalls[0].tools ?? []).map(t => t.function?.name ?? t.name ?? "");
  assert.ok(!toolNames.some(n => n.startsWith("memory.")), "M1 must NOT expose active memory.* Agent tools");
  store.agent.update({ tool: { name: "search_history", enabled: false } }, ["search_history"]);
  assert.equal(store.agent.toolAllowed("search_history"), false, "Item 24: Tool disablement remains honored");
  assert.throws(
    () => store.historyProvenance(webConv.id, perfConvId),
    /HISTORY_ACCESS_DENIED/,
    "Item 24: Cross-conversation history provenance boundary remains enforced",
  );

  const crossOriginGet = await fetch(`${origin}/api/v1/memory`, { headers: { origin: "https://attacker.example" } });
  assert.equal(crossOriginGet.status, 403, "Item 24: Cross-origin requests to /api/v1/memory are rejected");
  const missingOriginPost = await fetch(`${origin}/api/v1/memory/reflect`, { method: "POST" });
  assert.equal(missingOriginPost.status, 403, "Item 24: Mutating requests without Origin are rejected");

  // Also verify QQ Main Agent request receives <memory>!
  agentCalls.length = 0;
  await mockBot.emit(
    qqInput("qq-m3", "群里确认下进度", "group", "u-qing-secret", "grp-perf-secret", {
      senderName: "小青",
      groupName: "性能压测群",
    }),
  );
  assert.equal(agentCalls.length, 1);
  assert.ok(agentCalls[0].messages.length >= 5);
  const qqMemMsg = agentCalls[0].messages.find(m => typeof m.content === "string" && m.content.startsWith("<memory>"));
  assert.ok(qqMemMsg);
  assert.match(qqMemMsg.content, new RegExp(`<person ref="${qingRef}">小青</person>负责星尘网关压测`));

  // M2 retrieves whole entries when the Memory load budget cannot hold the full library.
  store.memory.configure({ loadBudgetBytes: 512 });
  // Add a long correction so <memory> exceeds 512 bytes
  const activeMem = store.memory.overview({ status: "active" }).entries[0];
  store.memory.correctEntry(activeMem.id, {
    content: `小青负责星尘网关压测：${"详细性能指标、延迟分位数与回归验证计划说明。".repeat(12)}`,
    expectedVersion: activeMem.version,
  });
  const overBudgetOv = store.memory.overview();
  assert.equal(overBudgetOv.loadStatus.state, "retrieved");
  assert.ok(overBudgetOv.loadStatus.warning.includes("按当前话题和人物检索"));
  assert.equal(overBudgetOv.runtime.activeEntryCount, 1, "Item 22: Over-budget must NOT delete memories");

  const smallBudget = await store.context.forWeb(webConv.id).prepare("详细性能指标");
  assert.equal(smallBudget.memoryStatus.state, "retrieved");
  assert.equal(smallBudget.messages[2].content, "<memory></memory>", "the only candidate is too large to include whole");

  // Restore loadBudgetBytes -> full <memory> immediately resumes!
  store.memory.configure({ loadBudgetBytes: 12000 });
  const restoredSnap = await store.context.forWeb(webConv.id).prepare("恢复预算后的对话");
  assert.match(restoredSnap.messages[2].content, /详细性能指标/);

  // Item 22: Main Agent total assemblyBudgetBytes still enforces hard safety cap!
  store.library.configure({ ...store.library.overview().settings, assemblyBudgetBytes: 4096 });
  await assert.rejects(
    async () => store.context.forWeb(webConv.id).prepare("触发总组装预算保护：" + "超长内容验证。".repeat(300)),
    /CONTEXT_TOO_LARGE/,
    "Item 22: Total assemblyBudgetBytes safety cap remains enforced",
  );
  const overAssembly = await fetch(`${origin}/api/v1/conversations/${webConv.id}/messages`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ requestId: randomUUID(), content: "触发总组装预算保护：" + "超长内容验证。".repeat(300) }),
  });
  assert.equal(overAssembly.status, 400, "Item 22: HTTP endpoint rejects over-budget assembly with CONTEXT_TOO_LARGE");
  const overBody = await overAssembly.json();
  assert.equal(overBody.error ?? overBody.reason, "CONTEXT_TOO_LARGE");
});

test("Item 26: Temporary DB migration from Schema 16/17 with legacy global_context_* data is lossless and idempotent across restarts", async t => {
  const { dbPath, defer } = makeTempDir(t, "memory-migration-18-");
  const model = {
    async chatContext() {
      return "迁移测试答复";
    },
  };

  let store = new ConversationService(model, dbPath);
  const webConv = store.create("历史保留会话");
  await store.submit(webConv.id, randomUUID(), "升级前的珍贵对话记录");
  const msgId = store.messages(webConv.id)[0].id;

  // Seed legacy experimental global_context_* memory (Schema 2–11) + People + Context Scope entries!
  const legacyId = store.globalContext.createMemory({
    owner: "web:default",
    topic: "早期实验记忆",
    content: "早期 global_context 实验表中的历史条目，升级后必须保留不删。",
    subject: { kind: "legacy" },
    visibility: { kind: "web_local" },
    messageIds: [msgId],
  });
  const person = store.people.createPerson({ displayName: "历史人物林工" });
  store.people.editPerson(person.id, person.version, "历史人物林工", "核心维护者");
  store.library.configure({ ...store.library.overview().settings, modelId: "ctx-model-kept", assemblyBudgetBytes: 56000 });
  store.close();
  store = undefined;

  // Downgrade DB to pre-Schema-18 (Schema 17 without any memory_* tables/triggers)
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TRIGGER IF EXISTS memory_message_deleted;
    DROP TRIGGER IF EXISTS memory_message_changed;
    DROP TRIGGER IF EXISTS memory_provenance_changed;
    DROP TRIGGER IF EXISTS memory_vector_entry_insert;
    DROP TRIGGER IF EXISTS memory_vector_entry_change;
    DROP TABLE IF EXISTS memory_vectors;
    DROP TABLE IF EXISTS memory_vector_state;
    DROP TABLE IF EXISTS memory_attempts;
    DROP TABLE IF EXISTS memory_cycles;
    DROP TABLE IF EXISTS memory_overview;
    DROP TABLE IF EXISTS memory_entry_subjects;
    DROP TABLE IF EXISTS memory_split_children;
    DROP TABLE IF EXISTS memory_splits;
    DROP TABLE IF EXISTS memory_impression_entries;
    DROP TABLE IF EXISTS memory_person_impressions;
    DROP TABLE IF EXISTS memory_entry_people;
    DROP TABLE IF EXISTS memory_sources;
    DROP TABLE IF EXISTS memory_versions;
    DROP TABLE IF EXISTS memory_entries;
    DROP TABLE IF EXISTS memory_state;
    PRAGMA user_version = 17;
    PRAGMA foreign_keys = ON;
  `);

  const preCounts = Object.fromEntries(
    ["conversations", "messages", "message_provenance", "people", "global_context_entries", "context_scopes"].map(tbl => [
      tbl,
      db.prepare(`SELECT count(*) AS n FROM ${tbl}`).get().n,
    ]),
  );

  // Run migrateContextLibrary twice for idempotency!
  migrateContextLibrary(db);
  migrateContextLibrary(db);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 23);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  for (const [tbl, n] of Object.entries(preCounts)) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${tbl}`).get().n, n, `Table ${tbl} row count must be preserved`);
  }
  assert.equal(Number(db.prepare("SELECT last_processed_sequence FROM memory_state WHERE id=1").get().last_processed_sequence), 0);
  db.close();

  // Reopen ConversationService twice to verify startup idempotency & data integrity
  store = new ConversationService(model, dbPath);
  assert.equal(store.globalContext.entries("web:default").find(e => e.id === legacyId).content, "早期 global_context 实验表中的历史条目，升级后必须保留不删。");
  assert.equal(store.people.getPerson(person.id).manualName, "历史人物林工");
  assert.equal(store.library.overview().settings.modelId, "ctx-model-kept");
  assert.equal(store.library.assemblyBudgetBytes(), 56000);
  assert.equal(store.messages(webConv.id)[0].content, "升级前的珍贵对话记录");
  assert.equal(store.memory.overview().runtime.pendingMessageCount, 2, "Existing raw history is queued after cursor 0 for first reflection");
  store.close();

  store = new ConversationService(model, dbPath);
  defer(() => store?.close());
  assert.equal(store.people.getPerson(person.id).note, "核心维护者");
});
