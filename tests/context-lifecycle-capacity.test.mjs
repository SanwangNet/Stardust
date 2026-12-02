import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { routeContextLibrary } from "../apps/server/dist/context-library-api.js";
import { ContextLibraryCoordinator } from "../apps/server/dist/context-library-coordinator.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { prepareLibraryQQContext, prepareLibraryWebContext } from "../apps/server/dist/context-library-prepare.js";
import { readLibraryEntries } from "../apps/server/dist/context-library-reader.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { qqKeys, recordQQ } from "../apps/server/dist/history-provenance.js";
import { ModelService } from "../apps/server/dist/model.js";

const qqMsg = (n, overrides = {}) => ({
  channelId: "qq-bot",
  identityAccountId: "bot-acct",
  conversationType: "group",
  conversationId: "group-alpha",
  senderId: `member-${(n % 3) + 1}`,
  senderName: `成员${(n % 3) + 1}`,
  messageId: `msg-${n}-${randomUUID().slice(0, 8)}`,
  timestamp: new Date(1_730_000_000_000 + n * 1000).toISOString(),
  content: `第 ${n} 条研发讨论消息，包含足够上下文内容用于增量综合验证。`,
  ...overrides,
});

async function until(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(20);
  }
  throw new Error("TIMED_OUT");
}

function makeTempDb(t, prefix = "ctx-lifecycle-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "test.sqlite");
  const cleanup = [];
  t.after(() => {
    for (const fn of cleanup.reverse()) {
      try {
        fn();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { dir, path, onCleanup: fn => cleanup.push(fn) };
}

test("Items 1, 2, 3: 50 capacity & 80% trigger ratio (39th does not trigger, 40th triggers), user ratio edits, and starcore default precedence", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-trigger-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  const coordinator = new ContextLibraryCoordinator(db, async () => JSON.stringify({ operations: [] }));
  onCleanup(() => coordinator.stop());

  // Check Starcore declared defaults -> global override -> channel override precedence (Item 3)
  coordinator.registerStarcoreContracts([
    {
      starcoreId: "qq-bot",
      channelId: "qq-bot",
      name: "QQ",
      scopeStrategy: "channel",
      shortTermCapacity: 30,
      synthesisTriggerRatio: 70,
      longTermCapacity: 12000,
      installed: true,
    },
    {
      starcoreId: "web-chat",
      channelId: "web",
      name: "Web",
      scopeStrategy: "channel",
      shortTermCapacity: 50,
      synthesisTriggerRatio: 80,
      longTermCapacity: 16000,
      installed: true,
    },
  ]);

  let ov = coordinator.overview();
  const qqChInitial = ov.channelSettings.find(c => c.channelId === "qq-bot");
  assert.equal(qqChInitial.starcoreDefaults.capacity, 30);
  assert.equal(qqChInitial.starcoreDefaults.triggerRatio, 70);
  assert.equal(qqChInitial.starcoreDefaults.organizeThreshold, 12000);
  assert.equal(qqChInitial.defaultCapacity, 30);
  assert.equal(qqChInitial.defaultTriggerRatio, 70);
  assert.equal(qqChInitial.defaultOrganizeThreshold, 12000);

  // Configure experimental baseline: 50 capacity, 80% triggerRatio (trigger at 40), minimum valid maxWaitMs (1000ms) to prove timer never triggers alone
  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 50,
    triggerRatio: 80,
    organizeThreshold: 16000,
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 20, maxWaitMs: 1000 },
    globalOverrides: { capacity: true, triggerRatio: true, organizeThreshold: true },
    channelOverrides: {
      "qq-bot": { capacity: null, triggerRatio: null, organizeThreshold: null },
    },
  });

  // Global user override (50 / 80% / 16000) overrides Starcore declared default (30 / 70% / 12000)
  ov = coordinator.overview();
  const qqAfterGlobal = ov.channels.find(c => c.channelId === "qq-bot");
  assert.equal(qqAfterGlobal.capacity, 50);
  assert.equal(qqAfterGlobal.triggerRatio, 80);
  assert.equal(qqAfterGlobal.triggerCount, 40);

  // Send 39 messages: must NOT create synthesis task even after maxWaitMs elapses, and must NOT archive
  for (let i = 1; i <= 39; i++) {
    recordQQ(db, qqMsg(i));
  }
  await sleep(1050);
  // Run internal scope check without dispatching by checking DB directly and overview
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 39);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_jobs").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_archived_records").get().n, 0);
  assert.equal(coordinator.overview().channels.find(c => c.channelId === "qq-bot").longTermPaused, false);

  // 40th message reaches ceil(50 * 0.8) = 40 -> creates exactly ONE pending synthesize Task
  recordQQ(db, qqMsg(40));
  const jobsAt40 = db.prepare("SELECT id, kind, status FROM context_library_jobs").all();
  assert.equal(jobsAt40.length, 1);
  assert.equal(jobsAt40[0].kind, "synthesize");
  assert.equal(jobsAt40[0].status, "pending");

  // 41st and 42nd messages must NOT create duplicate tasks
  recordQQ(db, qqMsg(41));
  recordQQ(db, qqMsg(42));
  const jobsAt42 = db.prepare("SELECT id FROM context_library_jobs").all();
  assert.equal(jobsAt42.length, 1);
  assert.equal(jobsAt42[0].id, jobsAt40[0].id);

  // Item 2 & 3: User modifies channel override & global triggerRatio; verify immediate accuracy & rolling window on incoming message
  coordinator.configure({
    ...coordinator.settings(),
    capacity: 50,
    triggerRatio: 60, // Web gets ceil(50 * 0.6) = 30
    channelOverrides: {
      "qq-bot": { capacity: 40, triggerRatio: 50, organizeThreshold: 20000 }, // QQ gets ceil(40 * 0.5) = 20, window capped to 40!
    },
  });
  recordQQ(db, qqMsg(43));
  ov = coordinator.overview();
  const qqOverridden = ov.channels.find(c => c.channelId === "qq-bot");
  const webGlobal = ov.channels.find(c => c.channelId === "web");
  assert.equal(qqOverridden.capacity, 40);
  assert.equal(qqOverridden.triggerRatio, 50);
  assert.equal(qqOverridden.triggerCount, 20);
  assert.equal(qqOverridden.organizeThreshold, 20000);
  assert.equal(qqOverridden.shortCount, 40); // Rolling window capped 43 -> 40!
  assert.equal(webGlobal.capacity, 50);
  assert.equal(webGlobal.triggerRatio, 60);
  assert.equal(webGlobal.triggerCount, 30);
});

test("Items 4 & 5: Failed attempt preserves Task ID & replans with new messages; in-flight fixed snapshot stays isolated from arriving messages", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-task-attempt-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  let attemptCalls = 0;
  const seenXmls = [];
  let holdAttempt2;
  let releaseAttempt2;

  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    attemptCalls++;
    seenXmls.push(xml);
    if (attemptCalls === 1) {
      // Fail Attempt 1 with invalid JSON plan (3 times or once? Wait: let's fail 3 times OR fail once and send new message!)
      return "not-valid-json";
    }
    if (attemptCalls === 2) {
      await new Promise(resolve => {
        holdAttempt2 = true;
        releaseAttempt2 = resolve;
      });
    }
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    return JSON.stringify({
      operations: [{ type: "create", sources, content: `综合完成，覆盖 ${sources.length} 条记录。` }],
    });
  });
  onCleanup(() => {
    releaseAttempt2?.();
    coordinator.stop();
  });

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 10,
    triggerRatio: 40, // triggers at 4 records
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10, maxRecords: 50 },
  });

  for (let i = 1; i <= 4; i++) recordQQ(db, qqMsg(i));
  const initialTask = db.prepare("SELECT id FROM context_library_jobs WHERE kind='synthesize'").get();
  assert.ok(initialTask?.id);

  coordinator.start();
  // Wait for Attempt 1 to fail
  await until(() => db.prepare("SELECT count(*) AS n FROM context_library_attempts WHERE status='failed'").get().n === 1);

  // Send message #5 right after Attempt 1 failed -> wakes coordinator immediately (replanning Attempt 2 with msg 1..5!)
  recordQQ(db, qqMsg(5));
  coordinator.wake();

  // Wait for Attempt 2 to enter in-flight model execution
  await until(() => holdAttempt2);

  // Verify Task ID is still identical!
  const allTasksDuring2 = db.prepare("SELECT id, status, attempts FROM context_library_jobs").all();
  assert.equal(allTasksDuring2.length, 1);
  assert.equal(allTasksDuring2[0].id, initialTask.id);
  assert.equal(allTasksDuring2[0].status, "processing");
  assert.equal(allTasksDuring2[0].attempts, 2);

  // Verify Attempt 2's XML updated to include message #5 (whereas Attempt 1 only had 4 messages)
  const countMsgs = xml => [...xml.matchAll(/<message\b/g)].length;
  assert.equal(countMsgs(seenXmls[0]), 4);
  assert.equal(countMsgs(seenXmls[1]), 5);

  // Item 5: While Attempt 2 is in-flight, messages #6 and #7 arrive!
  recordQQ(db, qqMsg(6));
  recordQQ(db, qqMsg(7));

  // Release Attempt 2 so it commits its fixed 5-record snapshot
  releaseAttempt2();

  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(initialTask.id).status === "done");

  // Only 1 Task ever existed; it has 2 Attempts (1 failed, 1 done)
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_jobs").get().n, 1);
  const attempts = db
    .prepare("SELECT attempt_number AS no, status, record_count AS records, error FROM context_library_attempts WHERE job_id=? ORDER BY attempt_number")
    .all(initialTask.id);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    attempts.map(a => ({ no: a.no, status: a.status, records: a.records, error: a.error })),
    [
      { no: 1, status: "failed", records: 4, error: "INVALID_CONTEXT_PLAN" },
      { no: 2, status: "done", records: 5, error: null },
    ],
  );

  // Messages #6 and #7 (which arrived during Attempt 2) were NOT consumed by Attempt 2 and remain active in short-term window!
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 2);
  // Raw history has all 7 messages
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 7);
});

test("Items 6 & 7: Rolling window caps active records during sustained failure and handles high-frequency concurrent window eviction without losing raw history", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-rolling-window-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  // Phase A: Sustained failure over 62 messages with capacity = 50
  let mode = "always_fail";
  let inFlightReady;
  let releaseInFlight;
  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    if (mode === "always_fail") {
      const err = Object.assign(new Error("Service Unavailable"), { status: 503, category: "UPSTREAM_5XX" });
      throw err;
    }
    if (mode === "hold_once") {
      mode = "normal";
      await new Promise(resolve => {
        inFlightReady = true;
        releaseInFlight = resolve;
      });
    }
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    return JSON.stringify({
      operations: [{ type: "create", sources, content: `高频综合成功（${sources.length}条）` }],
    });
  });
  onCleanup(() => {
    releaseInFlight?.();
    coordinator.stop();
  });

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 50,
    triggerRatio: 80,
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10, maxRecords: 20 },
  });
  coordinator.start();

  for (let i = 1; i <= 62; i++) {
    recordQQ(db, qqMsg(i));
  }
  await sleep(50);

  // Active short-term window NEVER exceeds 50; 12 earliest records exited with WINDOW_EVICTED; all 62 raw messages remain!
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 50);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_record_exits WHERE reason='WINDOW_EVICTED'").get().n, 12);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 62);
  const firstActiveSeq = db
    .prepare("SELECT min(m.sequence) AS s FROM context_records r JOIN messages m ON m.id=r.message_id WHERE r.active=1")
    .get().s;
  assert.equal(firstActiveSeq, 13);

  // Phase B: High-frequency messages evict records that are currently inside an in-flight Attempt snapshot
  coordinator.configure({
    ...coordinator.settings(),
    capacity: 6,
    triggerRatio: 50, // triggerCount = 3
    planning: { ...base.planning, minRecords: 2, minBytes: 10, maxRecords: 6 },
  });
  // Active window immediately shrinks to latest 6 records (sequences 57..62)
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 6);

  mode = "hold_once";
  coordinator.resumeService();
  await until(() => inFlightReady);

  // While Attempt is in-flight holding snapshot of sequences 57..62, flood 8 new messages (63..70)
  // This forces ALL 6 records in the in-flight snapshot (57..62) to be WINDOW_EVICTED!
  for (let i = 63; i <= 70; i++) {
    recordQQ(db, qqMsg(i));
    assert.ok(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n <= 6);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 6);

  // Release the in-flight Attempt: it must commit cleanly without CONTEXT_SOURCE_CHANGED, and then process the remaining window!
  releaseInFlight();
  await until(() => db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n >= 1);
  await until(() => !db.prepare("SELECT 1 FROM context_library_jobs WHERE status IN ('pending','processing')").get());

  // Verify raw chat history has 100% of all 70 messages and active window remained bounded
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 70);
  assert.ok(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n <= 6);
});

test("Items 8, 9, 10: Restart recovery keeps Task ID, Provider backoff is not bypassed by new messages, and single-conversation failure does not block peers", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-resilience-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  let db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  migrateContextLibrary(db);

  // --- Item 8: Restart recovery ---
  let startedAttempt1;
  let coordinator1 = new ContextLibraryCoordinator(db, async (_m, _p, _x, signal) => {
    startedAttempt1 = true;
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("INTERRUPTED")), { once: true }));
    return "{}";
  });
  const base = coordinator1.settings();
  coordinator1.configure({
    ...base,
    modelId: "mock-model",
    capacity: 4,
    triggerRatio: 50,
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });
  recordQQ(db, qqMsg(1));
  recordQQ(db, qqMsg(2));
  const taskBeforeRestart = db.prepare("SELECT id FROM context_library_jobs WHERE kind='synthesize'").get().id;
  coordinator1.start();
  await until(() => startedAttempt1);
  // Simulate abrupt crash while status='processing' by closing coordinator1 after forcing processing state check
  coordinator1.stop();
  db.close();

  db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  // Restart with working ModelService -> must recover the EXACT same Task ID and finish it
  let calls = 0;
  let behavior = "ok";
  const modelSvc = new ModelService(
    { loadConfig: () => ({ model: { baseUrl: "https://provider.test/v1", modelId: "mock-model", timeoutMs: 30000, stream: false } }) },
    { getKey: () => ({ key: "sk-test", fileKey: "sk-test", source: "file", fileConfigured: true }) },
    async (_url, init) => {
      calls++;
      if (behavior === "rate_limit") {
        return new Response(JSON.stringify({ error: { message: "Too Many Requests", code: "rate_limit_exceeded" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "30" },
        });
      }
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const xml = String(reqBody.messages?.find(m => m.role === "user")?.content ?? "");
      const content =
        behavior === "fail_group_bad" && xml.includes("坏群消息")
          ? "invalid-plan-for-bad-group"
          : JSON.stringify({
              operations: [
                {
                  type: "create",
                  sources: [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]),
                  content: `恢复并综合 ${[...xml.matchAll(/<message\b/g)].length} 条记录。`,
                },
              ],
            });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    { write: () => {} },
  );
  const coordinator2 = new ContextLibraryCoordinator(db, (m, p, x, s, c) => modelSvc.compressContext(m, p, x, s, c));
  onCleanup(() => coordinator2.stop());
  coordinator2.start();

  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(taskBeforeRestart)?.status === "done");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_jobs").get().n, 1);

  // --- Item 9: Provider backoff is NOT bypassed by newly arriving messages ---
  behavior = "rate_limit";
  calls = 0;
  recordQQ(db, qqMsg(3));
  recordQQ(db, qqMsg(4));
  coordinator2.wake();

  await until(() => db.prepare("SELECT state FROM context_library_service WHERE id=1").get()?.state === "rate_limited");
  assert.equal(calls, 1);

  // Arrive new messages while under Provider 429 backoff -> wake() must NOT call model again!
  recordQQ(db, qqMsg(5));
  recordQQ(db, qqMsg(6));
  coordinator2.wake();
  await sleep(80);
  assert.equal(calls, 1);

  // Once service backoff clears, the pending Task resumes and completes
  behavior = "ok";
  coordinator2.resumeService();
  await until(() => db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE status='done'").get().n === 2);

  // --- Item 10: Single conversation failure does NOT block other eligible conversations in the same shared scope ---
  behavior = "fail_group_bad";
  coordinator2.configure({
    ...coordinator2.settings(),
    capacity: 8,
    triggerRatio: 50, // triggers at 4
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });
  recordQQ(db, qqMsg(10, { conversationType: "private", conversationId: "priv-bad", senderId: "priv-bad", content: "坏群消息 1：用于模拟单会话格式错误" }));
  recordQQ(db, qqMsg(11, { conversationType: "private", conversationId: "priv-bad", senderId: "priv-bad", content: "坏群消息 2：用于模拟单会话格式错误" }));
  recordQQ(db, qqMsg(12, { conversationType: "private", conversationId: "priv-good", senderId: "priv-good", content: "好会话消息 1：正常推进的功能里程碑" }));
  recordQQ(db, qqMsg(13, { conversationType: "private", conversationId: "priv-good", senderId: "priv-good", content: "好会话消息 2：正常推进的功能里程碑" }));
  coordinator2.wake();

  const goodConvId = qqKeys(qqMsg(12, { conversationType: "private", conversationId: "priv-good", senderId: "priv-good" })).conversationId;
  const scopeId = coordinator2.access.scopeForConversation(goodConvId);
  await until(() => readLibraryEntries(db, scopeId, goodConvId).length === 1, 8000);
  assert.match(readLibraryEntries(db, scopeId, goodConvId)[0].content, /恢复并综合 2 条记录/);
});

test("Items 11 & 12: Low-activity sessions avoid micro-tasks & unbounded archives while rich single messages synthesize; read isolation holds", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-low-activity-");
  let store = new ConversationService({ chatContext: async () => "Web回复" }, path);
  onCleanup(() => store?.close());
  const webConv = store.create("独立Web对话");
  await store.submit(webConv.id, randomUUID(), "Web 专属私密讨论内容，未授权不可跨渠道读取。");
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  let synthCalls = 0;
  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    synthCalls++;
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    return JSON.stringify({
      operations: [{ type: "create", sources, content: `单条长消息独立综合成果（${sources.length}条）` }],
    });
  });
  onCleanup(() => coordinator.stop());

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 6,
    triggerRatio: 60, // triggerCount = 4
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 3, minBytes: 120, maxWaitMs: 1000 },
  });
  coordinator.start();

  // 4 different low-activity private sessions in QQ's shared default scope each receive 1 tiny message ("收到"): reaches triggerCount=4,
  // but NONE meets minRecords=3 or minBytes=120 -> must NOT create empty tasks or archived records!
  for (let i = 1; i <= 4; i++) {
    recordQQ(db, qqMsg(i, { conversationType: "private", conversationId: `low-priv-${i}`, senderId: `low-priv-${i}`, content: `收到${i}` }));
  }
  coordinator.wake();
  await sleep(60);
  assert.equal(synthCalls, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE kind='synthesize'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_archived_records").get().n, 0);

  // Send 1 content-rich single message (>= 120 UTF-8 bytes) in another private session of that shared default scope: independently eligible!
  const richText =
    "这是一条信息量非常完整的单条长消息：详细记录了本周服务端接口协议评审结论、超时重试边界、数据迁移回滚预案以及联调排期安排。";
  assert.ok(Buffer.byteLength(richText, "utf8") >= 120);
  const richMsg = qqMsg(99, { conversationType: "private", conversationId: "rich-priv", senderId: "rich-priv", content: richText });
  recordQQ(db, richMsg);
  coordinator.wake();

  const richConvId = qqKeys(richMsg).conversationId;
  const qqScopeId = coordinator.access.scopeForConversation(richConvId);
  await until(() => readLibraryEntries(db, qqScopeId, richConvId).length === 1);
  assert.equal(synthCalls, 1);
  // The 4 low-activity tiny messages in QQ default scope were NOT merged into rich-priv or synthesized prematurely
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM context_records WHERE active=1 AND conversation_id<>? AND conversation_id IN (SELECT conversation_id FROM context_scope_conversations WHERE scope_id=?)",
      )
      .get(richConvId, qqScopeId).n,
    4,
  );

  // Item 12: Verify global context perception across QQ group, QQ private, and Web conversation while hiding raw platform IDs
  const privateMsg = qqMsg(100, { conversationType: "private", conversationId: "private-u1", senderId: "u1", content: "私聊保密内容" });
  const preparedPrivate = prepareLibraryQQContext(db, privateMsg, 6);
  const privateDump = JSON.stringify(preparedPrivate.messages);
  assert.match(privateDump, /单条长消息独立综合成果/);
  assert.match(privateDump, /收到1/);
  assert.match(privateDump, /Web 专属私密讨论/);
  assert.doesNotMatch(preparedPrivate.messages[1].content, /私聊保密内容/);
  assert.doesNotMatch(privateDump, /private-u1|rich-priv|low-priv-1/);

  const preparedWeb = prepareLibraryWebContext(db, webConv.id, "继续Web讨论");
  const webDump = JSON.stringify(preparedWeb.messages);
  assert.match(webDump, /单条长消息独立综合成果/);
  assert.match(webDump, /收到1/);
  assert.match(webDump, /私聊保密内容/);
  assert.match(webDump, /Web 专属私密讨论/);
  assert.doesNotMatch(webDump, /private-u1|rich-priv|low-priv-1/);
});

test("Items 13, 14, 15: Main Agent pauses <long-term> during synthesis trigger/execution/failure, synthesis model still reads & updates <long-term>, and Main Agent resumes after completion", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-lt-pause-");
  let store = new ConversationService({ chatContext: async () => "Web助手" }, path);
  onCleanup(() => store?.close());
  const webConv = store.create("Web独立长期记忆会话");
  await store.submit(webConv.id, randomUUID(), "第一轮Web架构决策讨论内容，用于生成Web长期经历。");
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  let phase = "seed";
  let synthSawLongTerm = false;
  let holdProcessing;
  let releaseProcessing;

  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    if (!xml.includes("<short-term>")) {
      // Independent organize job check
      await new Promise(resolve => {
        holdProcessing = true;
        releaseProcessing = resolve;
      });
      return JSON.stringify({ operations: [] });
    }
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    const target = /<summary id="([^"]+)" version="(\d+)">([\s\S]*?)<\/summary>/.exec(xml);
    if (phase === "seed") {
      const label = xml.includes("Web架构决策") ? "Web长期经历v1" : "QQ群长期经历v1";
      return JSON.stringify({ operations: [{ type: "create", sources, content: label }] });
    }
    if (phase === "fail_cycle") {
      return "malformed-json-plan";
    }
    if (phase === "hold_and_update") {
      synthSawLongTerm = Boolean(target && target[3].includes("QQ群长期经历v1"));
      await new Promise(resolve => {
        holdProcessing = true;
        releaseProcessing = resolve;
      });
      return JSON.stringify({
        operations: [{ type: "update", target: target[1], version: Number(target[2]), sources, content: "QQ群长期经历v2（已增量更新）" }],
      });
    }
    return JSON.stringify({ operations: [] });
  });
  onCleanup(() => {
    releaseProcessing?.();
    coordinator.stop();
  });

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 2,
    triggerRatio: 100, // trigger at 2 for quick seeding
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });
  coordinator.start();

  // Seed both Web (already has 2 messages: user + assistant) and QQ (2 messages) with v1 long-term entries
  recordQQ(db, qqMsg(1));
  recordQQ(db, qqMsg(2));
  await until(() => db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n === 2);

  // Switch to capacity = 6, triggerRatio = 50% (triggerCount = 3), stop coordinator first to inspect pure trigger state
  coordinator.stop();
  coordinator.configure({
    ...coordinator.settings(),
    capacity: 6,
    triggerRatio: 50, // triggers at 3 active records
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });

  // Normal state (active = 1 < 3): Main Agent reads BOTH <short-term> and <long-term>
  recordQQ(db, qqMsg(3));
  const normalSnap = prepareLibraryQQContext(db, qqMsg(4), 6); // before qqMsg(4) is admitted, active=1 < 3 -> loads <long-term>!
  assert.match(JSON.stringify(normalSnap.messages), /<long-term><summary>QQ群长期经历v1<\/summary><\/long-term>/);

  // Add qqMsg(5) -> now active = 3 >= triggerCount(3) -> synthesis Task created (pending)!
  recordQQ(db, qqMsg(5));
  assert.equal(db.prepare("SELECT status FROM context_library_jobs WHERE kind='synthesize' ORDER BY rowid DESC LIMIT 1").get().status, "pending");

  // Triggered state (pending): QQ scope pauses its <long-term> while keeping <short-term> and Web's unpaused <long-term>!
  const triggeredQQSnap = prepareLibraryQQContext(db, qqMsg(6), 6);
  const triggeredQQText = JSON.stringify(triggeredQQSnap.messages);
  assert.doesNotMatch(triggeredQQText, /QQ群长期经历/);
  assert.match(triggeredQQText, /Web长期经历v1/);
  assert.match(triggeredQQText, /<short-term>/);

  const unaffectedWebSnap = prepareLibraryWebContext(db, webConv.id, "检查Web未受QQ综合暂停影响");
  assert.match(JSON.stringify(unaffectedWebSnap.messages), /<long-term><summary>Web长期经历v1<\/summary><\/long-term>/);
  assert.doesNotMatch(JSON.stringify(unaffectedWebSnap.messages), /QQ群长期经历/);

  // Failed state (3 consecutive invalid plans -> Task enters status='failed'): Main Agent keeps QQ scope <long-term> paused!
  phase = "fail_cycle";
  coordinator.start();
  const synthTask = await until(() => db.prepare("SELECT id, status FROM context_library_jobs WHERE kind='synthesize' AND status='failed'").get(), 8000);
  assert.ok(synthTask?.id);

  const failedQQSnap = prepareLibraryQQContext(db, qqMsg(7), 6);
  assert.doesNotMatch(JSON.stringify(failedQQSnap.messages), /QQ群长期经历/);
  assert.match(JSON.stringify(failedQQSnap.messages), /Web长期经历v1/);
  assert.match(JSON.stringify(failedQQSnap.messages), /<short-term>/);

  //Note: qqMsg(7) arrived after failure -> automatically re-queued the SAME Task ID!
  // Let's hold in 'processing' state and verify:
  //   (Item 13) Main Agent still omits QQ scope <long-term> while processing
  //   (Item 14) Synthesis model DOES receive <long-term> ("QQ群长期经历v1") and updates it to v2!
  holdProcessing = false;
  phase = "hold_and_update";
  coordinator.wake();
  await until(() => holdProcessing);

  const processingQQSnap = prepareLibraryQQContext(db, qqMsg(8), 6); // 1 new record in window while processing
  assert.doesNotMatch(JSON.stringify(processingQQSnap.messages), /QQ群长期经历/);
  assert.match(JSON.stringify(processingQQSnap.messages), /Web长期经历v1/);
  assert.equal(synthSawLongTerm, true);

  releaseProcessing();
  // Item 15: Once synthesis Task finishes ('done'), Main Agent immediately resumes reading updated v2 <long-term>!
  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(synthTask.id).status === "done");

  const resumedQQSnap = prepareLibraryQQContext(db, qqMsg(9), 6);
  assert.match(JSON.stringify(resumedQQSnap.messages), /<long-term><summary>QQ群长期经历v2（已增量更新）<\/summary><\/long-term>/);

  // Also verify independent organize task does NOT pause Main Agent <long-term>!
  holdProcessing = false;
  const qqScopeId = db.prepare("SELECT id FROM context_scopes WHERE channel_id='qq-bot'").get().id;
  const orgJobId = coordinator.startOrganize(qqScopeId);
  assert.ok(orgJobId);
  await until(() => holdProcessing);
  const duringOrganizeSnap = prepareLibraryQQContext(db, qqMsg(10), 6);
  assert.match(JSON.stringify(duringOrganizeSnap.messages), /<long-term><summary>QQ群长期经历v2（已增量更新）<\/summary><\/long-term>/);
  releaseProcessing();
  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(orgJobId).status === "done");
});

test("Item 16 & Section 11: Organize yield outcomes (improved / no_gain / negative_rejected rollback) avoid infinite loops, and synthesize never silently drops <long-term>", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-organize-yield-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  let orgMode = "negative";
  let orgCalls = 0;
  let synthSawFullLongTerm = false;

  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    if (!xml.includes("<short-term>")) {
      orgCalls++;
      const m = /<summary id="([^"]+)" version="(\d+)">([\s\S]*?)<\/summary>/.exec(xml);
      if (orgMode === "negative" && m) {
        return JSON.stringify({
          operations: [
            {
              type: "update",
              target: m[1],
              version: Number(m[2]),
              sources: [],
              content: `${m[3]}——附带大量冗余扩写导致整理后体积显著膨胀的负收益文本内容，应当被回滚拒绝而不覆盖原经历！`,
            },
          ],
        });
      }
      if (orgMode === "no_gain") {
        return JSON.stringify({ operations: [] });
      }
      if (orgMode === "improved" && m) {
        return JSON.stringify({
          operations: [{ type: "update", target: m[1], version: Number(m[2]), sources: [], content: "精简里程碑。" }],
        });
      }
      return JSON.stringify({ operations: [] });
    }

    const summaries = [...xml.matchAll(/<summary\b/g)].length;
    if (summaries > 0) synthSawFullLongTerm = true;
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    return JSON.stringify({
      operations: [
        {
          type: "create",
          sources,
          content: "这是一段用于测试长期上下文整理阈值与压缩收益控制的完整历史经历描述，包含背景、决策和后续待办事项。",
        },
      ],
    });
  });
  onCleanup(() => coordinator.stop());

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "mock-model",
    capacity: 2,
    triggerRatio: 100,
    organizeThreshold: 50, // Lower than 1 entry's XML bytes so auto-organize pressure triggers immediately!
    autoOrganize: true,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });
  coordinator.start();

  // Seed 1 active episode -> triggers autoOrganize because longBytes >= 50!
  recordQQ(db, qqMsg(1));
  recordQQ(db, qqMsg(2));

  const scopeId = db.prepare("SELECT id FROM context_scopes WHERE channel_id='qq-bot'").get().id;
  const convId = qqKeys(qqMsg(1)).conversationId;

  // 1) Pure-organize negative yield: rolled back via SAVEPOINT, outcome='negative_rejected', original entry version=1 untouched, NO infinite loop!
  const negJob = await until(() =>
    db.prepare("SELECT id, before_bytes AS b, after_bytes AS a, organize_outcome AS out FROM context_library_jobs WHERE kind='organize' AND status='done'").get(),
  );
  assert.equal(negJob.out, "negative_rejected");
  assert.equal(negJob.a, negJob.b);
  const entryAfterNeg = readLibraryEntries(db, scopeId, convId)[0];
  assert.equal(entryAfterNeg.version, 1);
  assert.doesNotMatch(entryAfterNeg.content, /负收益/);

  // Wake again: must NOT re-trigger auto-organize on the same revision!
  const callsAfterNeg = orgCalls;
  coordinator.wake();
  await sleep(60);
  assert.equal(orgCalls, callsAfterNeg);
  const chAfterNeg = coordinator.overview().channels.find(c => c.channelId === "qq-bot");
  assert.equal(chAfterNeg.longTermPressure, true);
  assert.equal(chAfterNeg.organizeConverged, true);

  // 2) Manual organize returning operations: [] -> outcome='no_gain' (not failure!)
  orgMode = "no_gain";
  const noGainId = coordinator.startOrganize(scopeId);
  assert.ok(noGainId);
  const noGainJob = await until(() =>
    db.prepare("SELECT status, organize_outcome AS out, before_bytes AS b, after_bytes AS a FROM context_library_jobs WHERE id=? AND status='done'").get(noGainId),
  );
  assert.equal(noGainJob.out, "no_gain");
  assert.equal(noGainJob.a, noGainJob.b);

  // 3) Manual organize with compact summary -> outcome='improved', afterBytes < beforeBytes
  orgMode = "improved";
  const impId = coordinator.startOrganize(scopeId);
  assert.ok(impId);
  const impJob = await until(() =>
    db.prepare("SELECT status, organize_outcome AS out, before_bytes AS b, after_bytes AS a FROM context_library_jobs WHERE id=? AND status='done'").get(impId),
  );
  assert.equal(impJob.out, "improved");
  assert.ok(impJob.a < impJob.b);

  // 4) Section 11: Synthesize never silently drops <long-term> when input exceeds maxInputBytes
  coordinator.configure({
    ...coordinator.settings(),
    autoOrganize: false,
    capacity: 4,
    triggerRatio: 50,
    planning: { ...base.planning, minRecords: 2, minBytes: 10, maxInputBytes: 4096 },
  });
  // First: medium messages that exceed 4096 together shrink short-term batch while keeping <long-term> intact!
  synthSawFullLongTerm = false;
  recordQQ(db, qqMsg(3, { content: "A".repeat(2200) }));
  recordQQ(db, qqMsg(4, { content: "B".repeat(2200) }));
  coordinator.wake();
  await until(() => synthSawFullLongTerm);

  // Second: a single huge message (> 4096 bytes) + <long-term> cannot fit even at 1 record -> explicit CONTEXT_INPUT_TOO_LARGE diagnostic without dropping <long-term>!
  recordQQ(db, qqMsg(5, { conversationId: "huge-group", content: "X".repeat(5000) }));
  recordQQ(db, qqMsg(6, { conversationId: "huge-group", content: "Y".repeat(100) }));
  coordinator.wake();
  const tooLargeAttempt = await until(() =>
    db.prepare("SELECT error FROM context_library_attempts WHERE error='CONTEXT_INPUT_TOO_LARGE'").get(),
  );
  assert.equal(tooLargeAttempt.error, "CONTEXT_INPUT_TOO_LARGE");
});

test("Item 17: Schema 14 -> 15 migration converges lossless archives safely without losing history, people, entries, grants, or settings, and is idempotent", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-mig15-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  const w = store.create("迁移前Web会话");
  await store.submit(w.id, randomUUID(), "保留下来的Web历史原文");
  store.people.observeIdentity({
    providerId: "qq",
    accountId: "bot-acct",
    identityType: "qq_c2c_user",
    scope: { kind: "account" },
    externalId: "u-mig",
    displayName: "老张",
    observedAt: "2026-01-01T00:00:00Z",
    source: "test",
  });
  for (let i = 1; i <= 6; i++) {
    store.recordQQ(qqMsg(i, { conversationType: "private", conversationId: "u-mig", senderId: "u-mig", senderName: "老张" }));
  }
  const qqConvId = qqKeys(qqMsg(1, { conversationType: "private", conversationId: "u-mig", senderId: "u-mig" })).conversationId;
  store.close();
  store = undefined;

  // Downgrade temp DB to simulated Schema 14 shape with capacity=4, 3 context_archived_records, and legacy context_grants table
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  db.exec("CREATE TABLE IF NOT EXISTS context_grants(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,target_id TEXT NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT);");
  db.prepare("INSERT INTO context_grants(id,source_id,target_id,created_at) VALUES('g-14',?,?,'2026-01-01T00:00:00Z')").run(qqConvId, w.id);

  const rawSettings = JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  rawSettings.capacity = 4;
  delete rawSettings.triggerRatio;
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(rawSettings));

  const qqRecs = db.prepare("SELECT message_id FROM context_records WHERE conversation_id=? ORDER BY ordinal ASC").all(qqConvId);
  assert.equal(qqRecs.length, 6);
  // Mark all 6 active (as in pre-rolling-window Schema 14) and mark oldest 3 as WAIT_EXPIRED in context_archived_records
  db.prepare("UPDATE context_records SET active=1 WHERE conversation_id=?").run(qqConvId);
  db.exec("DELETE FROM context_record_exits");
  for (let i = 0; i < 3; i++) {
    db.prepare("INSERT OR REPLACE INTO context_archived_records(message_id,archived_at,reason) VALUES(?,'2026-11-01T00:00:00Z','WAIT_EXPIRED')")
      .run(qqRecs[i].message_id);
  }
  db.exec("DROP TABLE context_library_attempts; DROP TABLE context_record_exits; DROP INDEX IF EXISTS context_library_one_open_synthesize; PRAGMA user_version=14;");

  const beforeMsgCount = db.prepare("SELECT count(*) AS n FROM messages").get().n;
  const beforePeopleCount = db.prepare("SELECT count(*) AS n FROM people").get().n;

  // Run Schema 14 -> 18 migration!
  migrateContextLibrary(db);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 18);

  // 1) context_archived_records converged to 0
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_archived_records").get().n, 0);
  // 2) QQ active window capped to capacity=4: 2 oldest archived exited as ARCHIVE_OVER_BUDGET, 3rd archived stayed active in window!
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE conversation_id=? AND active=1").get(qqConvId).n, 4);
  const exits = db.prepare("SELECT message_id, reason FROM context_record_exits ORDER BY message_id").all();
  assert.equal(exits.length, 2);
  assert.ok(exits.every(e => e.reason === "ARCHIVE_OVER_BUDGET"));
  assert.equal(db.prepare("SELECT active FROM context_records WHERE message_id=?").get(qqRecs[2].message_id).active, 1);

  // 3) Zero loss of raw history, people, settings; obsolete context_grants table cleanly dropped
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, beforeMsgCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM people").get().n, beforePeopleCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='context_grants'").get().n, 0);

  // 4) Re-running migration repeatedly is a clean no-op
  migrateContextLibrary(db);
  migrateContextLibrary(db);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, beforeMsgCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE conversation_id=? AND active=1").get(qqConvId).n, 4);
});

test("Item 18: Context HTTP API exposes triggerRatio, channelOverrides, and Task/Attempt job detail view accurately", async t => {
  const { path, onCleanup } = makeTempDb(t, "ctx-api-detail-");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  onCleanup(() => store?.close());
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  onCleanup(() => db.close());
  migrateContextLibrary(db);

  let n = 0;
  const coordinator = new ContextLibraryCoordinator(db, async (_m, _p, xml) => {
    if (++n === 1) return "bad-json";
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    return JSON.stringify({ operations: [{ type: "create", sources, content: "API任务详情测试经历。" }] });
  });
  onCleanup(() => coordinator.stop());

  const call = (method, pathname, body) =>
    routeContextLibrary({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      library: coordinator,
      readBody: async () => body,
    });

  const base = (await call("GET", "/api/v1/context")).body.settings;
  const updated = await call("PUT", "/api/v1/context/settings", {
    ...base,
    modelId: "mock-model",
    capacity: 10,
    triggerRatio: 40,
    autoOrganize: false,
    channelOverrides: {
      "qq-bot": { capacity: 6, triggerRatio: 50, organizeThreshold: 18000 },
    },
  });
  assert.equal(updated.status, 200);

  recordQQ(db, qqMsg(1));
  recordQQ(db, qqMsg(2));
  recordQQ(db, qqMsg(3));
  coordinator.start();

  const doneJob = await until(() => db.prepare("SELECT id FROM context_library_jobs WHERE status='done'").get(), 6000);
  const detailRes = await call("GET", `/api/v1/context/jobs/${doneJob.id}`);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.job.id, doneJob.id);
  assert.equal(detailRes.body.job.attempts, 2);
  assert.equal(detailRes.body.job.attemptHistory.length, 2);
  assert.equal(detailRes.body.job.attemptHistory[0].attemptNumber, 2);
  assert.equal(detailRes.body.job.attemptHistory[1].attemptNumber, 1);
  assert.equal(detailRes.body.job.attemptHistory[1].error, "INVALID_CONTEXT_PLAN");
  assert.ok(detailRes.body.job.sourceConversations.length >= 1);
});
