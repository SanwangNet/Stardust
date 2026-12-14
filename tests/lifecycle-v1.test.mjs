import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { LifecycleCoordinator } from "../apps/server/dist/lifecycle-coordinator.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { skillContractHash } from "../apps/server/dist/skill-flow.js";
import { captureLibraryRecord, commitContextLibraryPlan } from "../apps/server/dist/context-library.js";

const FIVE_HOURS_MS = 5 * 3_600_000;
const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;
const THREE_DAYS_MS = 3 * 86_400_000;

function makeSkill(owner, slug, name, content, channels = ["lifecycle"]) {
  const contentHash = createHash("sha256").update(content).digest("hex");
  const declaration = {
    id: `${owner}:${slug}`,
    owner,
    name,
    description: `${name}说明`,
    version: "1.0.0",
    contentHash,
    channels,
    keywords: [slug],
    defaultEnabled: true,
    requiredCapabilities: [],
  };
  const binding = {
    id: declaration.id,
    owner,
    contentHash,
    contractHash: skillContractHash(declaration),
    load: () => content,
  };
  return { declaration, binding };
}

function createVerificationPackages(callbacks = {}) {
  const rubricSkill = makeSkill(
    "lifecycle-verifier",
    "rubric",
    "生命周期评估准则",
    "评估准则：结合上下文与记忆，输出 JSON 结论（retain 或 release）。",
    ["lifecycle", "web"],
  );

  let verifierHost = null;
  let peerHost = null;
  const receivedResults = [];

  const verifierPkg = {
    manifest: {
      id: "lifecycle-verifier",
      name: "验证星核",
      version: "1.0.0",
      description: "用于验收 Lifecycle V1 的隔离测试星核。",
      fields: [],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        skills: [rubricSkill.declaration],
        lifecycles: [
          {
            id: "recent-review",
            name: "资源近期价值评估",
            description: "5 小时后评估某项资源的近期活跃价值。",
            prompt: "你是验证星核的近期评估指令：请读取上下文与记忆并返回 JSON 判定。",
            skills: [rubricSkill.declaration.id],
          },
          {
            id: "long-term-review",
            name: "资源长期价值评估",
            description: "3 天后重新评估长期保留价值。",
            prompt: "你是验证星核的长期评估指令：请判断长期保留必要性。",
          },
          {
            id: "followup-check",
            name: "后续确认检查",
            description: "24 小时后检查待确认事项。",
            prompt: "你是后续检查指令：核对任务状态。",
          },
          {
            id: "periodic-audit",
            name: "固定间隔状态巡检",
            description: "每隔 5 小时巡检一次运行状态。",
            prompt: "你是固定间隔巡检指令：记录当前巡检摘要。",
          },
        ],
      },
    },
    bindings: {
      createInstance(ctx) {
        verifierHost = ctx.services;
        return {
          start() {
            ctx.setRuntimeState("running");
          },
          stop() {},
        };
      },
      lifecycle: {
        async onResult(result, ctx) {
          receivedResults.push(result);
          if (callbacks.onVerifierResult) {
            await callbacks.onVerifierResult(result, ctx.services, ctx.signal);
          }
        },
      },
    },
  };

  const peerPkg = {
    manifest: {
      id: "peer-starcore",
      name: "对端测试星核",
      version: "1.0.0",
      description: "用于验证跨星核生命周期隔离。",
      fields: [],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        lifecycles: [
          {
            id: "recent-review",
            name: "同名局部定义",
            description: "验证不同星核可使用相同局部定义 ID 而不冲突。",
            prompt: "对端星核的独立生命周期指令。",
          },
        ],
      },
    },
    bindings: {
      createInstance(ctx) {
        peerHost = ctx.services;
        return {
          start() {
            ctx.setRuntimeState("running");
          },
          stop() {},
        };
      },
    },
  };

  return {
    packages: [verifierPkg, peerPkg],
    bindings: [rubricSkill.binding],
    getVerifierHost: () => verifierHost,
    getPeerHost: () => peerHost,
    receivedResults,
  };
}

function createHarness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-v1-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let virtualNow = options.initialTimeMs ?? Date.parse("2026-12-05T10:00:00.000Z");
  const modelCalls = [];
  let modelHandler =
    options.modelHandler ??
    (async messages => {
      modelCalls.push(structuredClone(messages));
      return JSON.stringify({ decision: "retain", note: "评估完成" });
    });

  let store = null;
  let extensions = null;
  let coordinator = null;

  const boot = async (callbacks = {}) => {
    const verification = createVerificationPackages(callbacks);
    const modelAdapter = {
      getConfig: () => ({
        baseUrl: "http://127.0.0.1:9999/v1",
        modelId: "stardust-main-v1",
        timeoutMs: 15_000,
        stream: false,
        apiKeyConfigured: true,
        apiKeySource: "env",
      }),
      chatContext: async (messages, signal, ctx) => {
        if (ctx) ctx.responseMeta = { finishReason: "stop", truncated: false };
        return await modelHandler(messages, signal);
      },
      chat: async () => "ok",
    };

    store = new ConversationService(modelAdapter, dbPath, 48_000, 50, {
      memoryClock: () => virtualNow,
    });
    extensions = new ExtensionManager(dir, modelAdapter, verification.packages, undefined, verification.bindings);
    coordinator = new LifecycleCoordinator(store, extensions, modelAdapter, undefined, () => virtualNow);

    extensions.setLifecycleStateListener((starcoreId, event) => {
      coordinator.onStarcoreEvent(starcoreId, event);
    });
    extensions.setLifecycleHost((starcoreId, fingerprint, getSignal) =>
      coordinator.hostFor(starcoreId, fingerprint, getSignal),
    );

    const listed = extensions.list();
    for (const ext of listed) {
      if (!ext.installed) await extensions.install(ext.id);
      if (!ext.enabled) await extensions.enable(ext.id);
    }
    await extensions.restore();
    coordinator.start();

    return verification;
  };

  const shutdown = async () => {
    if (coordinator) {
      await coordinator.stop();
      coordinator = null;
    }
    if (extensions) {
      await extensions.shutdown();
      extensions = null;
    }
    if (store) {
      store.close();
      store = null;
    }
  };

  t.after(async () => {
    await shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  return {
    dir,
    dbPath,
    boot,
    shutdown,
    getStore: () => store,
    getExtensions: () => extensions,
    getCoordinator: () => coordinator,
    getNow: () => virtualNow,
    advanceTime: ms => {
      virtualNow += ms;
      return virtualNow;
    },
    setModelHandler: fn => {
      modelHandler = fn;
    },
    modelCalls,
  };
}

test("Scenario A: 5-hour delayed lifecycle task executes only when due, loads Prompt + Skill + read-only Context/Memory, delivers result to Starcore, and completes", async t => {
  const h = createHarness(t);
  const v = await h.boot();
  const store = h.getStore();
  const coordinator = h.getCoordinator();

  // Populate active short-term context, long-term episode, and active Memory entry
  store.agent.update({ agentPrompt: "我是星尘主 Agent 核心人格。" }, ["search_history"]);
  const webConv = store.create("研发讨论");
  await store.submit(webConv.id, randomUUID(), "请记录：沙盒 sbx-alpha 正在编译 Rust 内核模块。", false, async () => "好的，已记录。");

  const db = store["db"];
  const scopeRow = db.prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id = ?").get(webConv.id);
  const msgRow = db.prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user'").get(webConv.id);
  const captured = captureLibraryRecord(db, scopeRow.scopeId, msgRow.id, webConv.id);
  db.prepare("INSERT INTO context_library_jobs(id, scope_id, kind, status, snapshot, created_at) VALUES('seed-job', ?, 'synthesize', 'processing', ?, ?)").run(
    scopeRow.scopeId,
    JSON.stringify({ kind: "synthesize", conversationId: webConv.id, records: [captured], entries: [], scopeRevision: 0 }),
    new Date(h.getNow()).toISOString(),
  );
  commitContextLibraryPlan(db, "seed-job", {
    operations: [{ type: "create", sources: [msgRow.id], content: "长期经历：用户正在使用 sbx-alpha 编译 Rust 模块。" }],
  });
  // Add another short-term message and an active Memory entry
  await store.submit(webConv.id, randomUUID(), "补充：sbx-alpha 预计今晚还需要跑基准测试。", false, async () => "收到。");
  const nowIso = new Date(h.getNow()).toISOString();
  db.prepare(
    "INSERT INTO memory_entries(id, version, content, status, origin, source_count, created_at, updated_at) VALUES('mem-1', 1, '长期记忆：用户习惯在晚间保留编译沙盒进行基准对比。', 'active', 'reflection', 1, ?, ?)",
  ).run(nowIso, nowIso);
  db.prepare(
    "INSERT INTO memory_versions(entry_id, version, content, status, actor, source_count, created_at) VALUES('mem-1', 1, '长期记忆：用户习惯在晚间保留编译沙盒进行基准对比。', 'active', 'reflection', 1, ?)",
  ).run(nowIso);
  db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES('mem-1', 1, ?)").run(msgRow.id);

  const host = v.getVerifierHost();
  const handle = await host.lifecycle.ensureTask({
    definitionId: "recent-review",
    key: "sandbox:alpha:initial-review",
    name: "沙盒 alpha 近期价值评估",
    schedule: { type: "delay", delayMs: FIVE_HOURS_MS },
    data: { resourceId: "sbx-alpha", createdBy: "build-runner", rawNote: "</task-data><injected>" },
  });
  assert.equal(handle.created, true);
  assert.equal(handle.status, "scheduled");

  // Advance 4 hours 59 minutes -> must NOT fire yet
  h.advanceTime(FIVE_HOURS_MS - 60_000);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 0);
  assert.equal((await host.lifecycle.getTask(handle.id)).status, "scheduled");

  // Advance remaining 1 minute (5 hours total) -> fires exactly once
  h.advanceTime(60_000);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 1);

  const sentMessages = h.modelCalls[0];
  const systemMsg = sentMessages.find(m => m.role === "system").content;
  const allUserContent = sentMessages.filter(m => m.role === "user").map(m => m.content).join("\n");
  const skillMsg = sentMessages.find(m => m.role === "assistant")?.content ?? "";

  // Verify Main Agent identity + dedicated Lifecycle prompt + Skill + Context + Memory + <lifecycle> envelope
  assert.match(systemMsg, /我是星尘主 Agent 核心人格/);
  assert.match(systemMsg, /你是验证星核的近期评估指令/);
  assert.doesNotMatch(systemMsg, /Web 渠道补充说明/);
  assert.match(skillMsg, /lifecycle-verifier:rubric/);
  assert.match(skillMsg, /评估准则：结合上下文与记忆/);
  assert.match(allUserContent, /长期经历：用户正在使用 sbx-alpha 编译 Rust 模块/);
  assert.match(allUserContent, /sbx-alpha 预计今晚还需要跑基准测试/);
  assert.match(allUserContent, /长期记忆：用户习惯在晚间保留编译沙盒/);
  assert.match(allUserContent, /<lifecycle>[\s\S]*<name>沙盒 alpha 近期价值评估<\/name>[\s\S]*<owner>验证星核<\/owner>[\s\S]*<trigger>scheduled<\/trigger>[\s\S]*<task-data>\{"resourceId":"sbx-alpha"/);
  assert.match(allUserContent, /&lt;\/task-data&gt;&lt;injected&gt;/);

  // Result delivered to owning Starcore
  assert.equal(v.receivedResults.length, 1);
  assert.equal(v.receivedResults[0].taskId, handle.id);
  assert.equal(v.receivedResults[0].status, "succeeded");
  assert.match(v.receivedResults[0].outputText, /"decision":"retain"/);

  // Task completed and does NOT re-fire after another 10 hours
  const viewAfter = await host.lifecycle.getTask(handle.id);
  assert.equal(viewAfter.status, "completed");
  assert.equal(viewAfter.nextRunAt, null);

  h.advanceTime(10 * 3_600_000);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 1);
});

test("Scenario B: Starcore dynamically schedules 3-day follow-up task from execution result, preserves absolute deadline across server restart, and executes on time", async t => {
  const h = createHarness(t);
  let followUpHandle1 = null;
  let followUpHandle2 = null;

  const callbacks = {
    onVerifierResult: async (result, host) => {
      if (result.definitionId === "recent-review" && result.status === "succeeded") {
        const parsed = JSON.parse(result.outputText);
        if (parsed.decision === "retain") {
          // Register 3-day follow-up twice with identical key to prove idempotency
          followUpHandle1 = await host.lifecycle.ensureTask({
            definitionId: "long-term-review",
            key: "sandbox:beta:long-term",
            name: "沙盒 beta 三日长期评估",
            schedule: { type: "delay", delayMs: THREE_DAYS_MS },
            data: { resourceId: "sbx-beta", previousRunId: result.runId },
          });
          followUpHandle2 = await host.lifecycle.ensureTask({
            definitionId: "long-term-review",
            key: "sandbox:beta:long-term",
            name: "沙盒 beta 三日长期评估",
            schedule: { type: "delay", delayMs: THREE_DAYS_MS * 2 },
            data: { resourceId: "sbx-beta", shouldNotOverwrite: true },
          });
        }
      }
    },
  };

  const v1 = await h.boot(callbacks);
  const initial = await v1.getVerifierHost().lifecycle.ensureTask({
    definitionId: "recent-review",
    key: "sandbox:beta:initial",
    schedule: { type: "delay", delayMs: FIVE_HOURS_MS },
    data: { resourceId: "sbx-beta" },
  });

  h.advanceTime(FIVE_HOURS_MS);
  await h.getCoordinator().tick();

  assert.ok(followUpHandle1);
  assert.equal(followUpHandle1.created, true);
  assert.equal(followUpHandle2.created, false);
  assert.equal(followUpHandle2.id, followUpHandle1.id);
  // Second ensureTask did NOT reset nextRunAt to 6 days!
  const expectedThreeDayMs = h.getNow() + THREE_DAYS_MS;
  assert.equal(Date.parse(followUpHandle2.nextRunAt), expectedThreeDayMs);
  assert.equal((await v1.getVerifierHost().lifecycle.getTask(initial.id)).status, "completed");

  // Simulate server shutdown & restart 1 day later: delay task must NOT recalculate +3 days from restart!
  await h.shutdown();
  h.advanceTime(86_400_000); // +1 day (2 days remaining)
  const v2 = await h.boot(callbacks);
  const persisted = await v2.getVerifierHost().lifecycle.getTask(followUpHandle1.id);
  assert.equal(persisted.status, "scheduled");
  assert.equal(Date.parse(persisted.nextRunAt), expectedThreeDayMs);

  // Not due yet at +1 day
  await h.getCoordinator().tick();
  assert.equal(h.modelCalls.length, 1);

  // Advance remaining 2 days -> executes long-term review!
  h.advanceTime(2 * 86_400_000);
  await h.getCoordinator().tick();
  assert.equal(h.modelCalls.length, 2);
  assert.match(h.modelCalls[1][0].content, /你是验证星核的长期评估指令/);
  assert.equal((await v2.getVerifierHost().lifecycle.getTask(followUpHandle1.id)).status, "completed");
});

test("Scenario C: cancelling a 24-hour task prevents model invocation, preserves task history, and blocks cross-Starcore cancellation", async t => {
  const h = createHarness(t);
  const v = await h.boot();
  const verifier = v.getVerifierHost();
  const peer = v.getPeerHost();

  const task = await verifier.lifecycle.ensureTask({
    definitionId: "followup-check",
    key: "sandbox:gamma:24h-check",
    name: "24 小时确认任务",
    schedule: { type: "delay", delayMs: TWENTY_FOUR_HOURS_MS },
    data: { resourceId: "sbx-gamma" },
  });

  // Peer Starcore cannot read, update, or cancel verifier's task
  await assert.rejects(() => peer.lifecycle.getTask(task.id), { code: "LIFECYCLE_OWNER_FORBIDDEN" });
  await assert.rejects(
    () => peer.lifecycle.updateTask(task.id, { name: "篡改名称" }),
    { code: "LIFECYCLE_OWNER_FORBIDDEN" },
  );
  await assert.rejects(() => peer.lifecycle.cancelTask(task.id), { code: "LIFECYCLE_OWNER_FORBIDDEN" });

  // Advance 6 hours, then owning Starcore cancels the task
  h.advanceTime(6 * 3_600_000);
  await verifier.lifecycle.cancelTask(task.id);

  // Advance past 24 hours -> model is NEVER called
  h.advanceTime(TWENTY_FOUR_HOURS_MS);
  await h.getCoordinator().tick();
  assert.equal(h.modelCalls.length, 0);

  // Cancelled task remains persisted and queryable for history/audit
  const cancelledView = await verifier.lifecycle.getTask(task.id);
  assert.equal(cancelledView.status, "cancelled");
  assert.equal(cancelledView.nextRunAt, null);
  const detail = h.getCoordinator().getTaskDetail(task.id);
  assert.equal(detail.task.status, "cancelled");
});

test("Scenario D: fixed 5-hour interval task records independent runs, skips multiple missed cycles after downtime, and preserves cadence on manual run-now", async t => {
  const h = createHarness(t);
  const v = await h.boot();
  const coordinator = h.getCoordinator();
  const startBaseMs = h.getNow();

  const task = await v.getVerifierHost().lifecycle.ensureTask({
    definitionId: "periodic-audit",
    key: "cluster:health:5h",
    name: "每 5 小时健康巡检",
    schedule: { type: "interval", intervalMs: FIVE_HOURS_MS },
    data: { target: "primary" },
  });

  // Cycle 1 at +5h
  h.advanceTime(FIVE_HOURS_MS);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 1);
  let detail = coordinator.getTaskDetail(task.id);
  assert.equal(detail.task.status, "scheduled");
  assert.equal(detail.runs.length, 1);
  assert.equal(Date.parse(detail.task.nextRunAt), startBaseMs + 2 * FIVE_HOURS_MS);

  // Cycle 2 at +10h
  h.advanceTime(FIVE_HOURS_MS);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 2);
  detail = coordinator.getTaskDetail(task.id);
  assert.equal(detail.runs.length, 2);
  assert.equal(Date.parse(detail.task.nextRunAt), startBaseMs + 3 * FIVE_HOURS_MS);

  // Simulate 21-hour server downtime (from +10h to +31h -> missed +15h, +20h, +25h, +30h = 4 cycles!)
  h.advanceTime(21 * 3_600_000);
  await coordinator.tick();
  // Must catch up AT MOST ONCE (total modelCalls = 3, NOT 6!), and advance nextRunAt to +35h!
  assert.equal(h.modelCalls.length, 3);
  detail = coordinator.getTaskDetail(task.id);
  assert.equal(detail.runs.length, 3);
  assert.equal(detail.runs[0].trigger, "recovery");
  assert.equal(Date.parse(detail.task.nextRunAt), startBaseMs + 7 * FIVE_HOURS_MS);

  // Manual run-now at +32h creates an independent run (#4) WITHOUT shifting the +35h periodic slot!
  h.advanceTime(1 * 3_600_000); // now at +32h
  coordinator.runTaskNow(task.id);
  await coordinator.tick();
  assert.equal(h.modelCalls.length, 4);
  detail = coordinator.getTaskDetail(task.id);
  assert.equal(detail.runs.length, 4);
  assert.equal(detail.runs[0].trigger, "manual");
  assert.equal(Date.parse(detail.task.nextRunAt), startBaseMs + 7 * FIVE_HOURS_MS);
});

test("Scenario E: Lifecycle runs independently when Context autoOrganize and Memory autoReflect are disabled without mutating cognitive cursors or chat history", async t => {
  const h = createHarness(t);
  const v = await h.boot();
  const store = h.getStore();
  const coordinator = h.getCoordinator();
  const db = store["db"];

  // Seed chat message, person, and memory
  const conv = store.create("认知隔离会话");
  await store.submit(conv.id, randomUUID(), "我正在整理东京旅行的机票预算。", false, async () => "已记录东京机票预算。");
  const person = store.people.createPerson({ displayName: "小林" });
  const convMsgId = db.prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user'").get(conv.id).id;
  const nowIso = new Date(h.getNow()).toISOString();
  db.prepare(
    "INSERT INTO memory_entries(id, version, content, status, origin, source_count, created_at, updated_at) VALUES('mem-tokyo', 1, '小林计划十二月前往东京出差。', 'active', 'reflection', 1, ?, ?)",
  ).run(nowIso, nowIso);
  db.prepare(
    "INSERT INTO memory_versions(entry_id, version, content, status, actor, source_count, created_at) VALUES('mem-tokyo', 1, '小林计划十二月前往东京出差。', 'active', 'reflection', 1, ?)",
  ).run(nowIso);
  db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES('mem-tokyo', 1, ?)").run(convMsgId);
  db.prepare("INSERT INTO memory_entry_people(entry_id, version, person_id) VALUES('mem-tokyo', 1, ?)").run(person.id);

  // Explicitly disable Context autoOrganize and Memory autoReflect
  store.library.configure({ ...store.library.settings(), autoOrganize: false });
  store.memory.configure({ ...store.memory.settings(), autoReflect: false });

  const beforeMsgCount = db.prepare("SELECT count(*) AS n FROM messages").get().n;
  const beforeRecCount = db.prepare("SELECT count(*) AS n FROM context_records WHERE active = 1").get().n;
  const beforeJobsCount = db.prepare("SELECT count(*) AS n FROM context_library_jobs").get().n;
  const beforeMemCursor = db.prepare("SELECT last_processed_sequence AS seq FROM memory_state WHERE id = 1").get().seq;
  const beforeMemCycles = db.prepare("SELECT count(*) AS n FROM memory_cycles").get().n;
  const beforePeopleCount = db.prepare("SELECT count(*) AS n FROM people").get().n;

  const task = await v.getVerifierHost().lifecycle.ensureTask({
    definitionId: "recent-review",
    key: "independent:check:1",
    name: "独立认知读取验证",
    schedule: { type: "delay", delayMs: 5_000 },
    data: { topic: "东京机票" },
    personId: person.id,
  });

  h.advanceTime(5_000);
  await coordinator.tick();

  assert.equal(h.modelCalls.length, 1);
  const joined = h.modelCalls[0].map(m => m.content).join("\n");
  assert.match(joined, /我正在整理东京旅行的机票预算/);
  assert.match(joined, /小林计划十二月前往东京出差/);
  assert.match(joined, /已验证关联人物："小林"/);

  // Zero side effects on messages, context_records, context_library_jobs, memory_state, memory_cycles, or people!
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, beforeMsgCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active = 1").get().n, beforeRecCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_jobs").get().n, beforeJobsCount);
  assert.equal(db.prepare("SELECT last_processed_sequence AS seq FROM memory_state WHERE id = 1").get().seq, beforeMemCursor);
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_cycles").get().n, beforeMemCycles);
  assert.equal(db.prepare("SELECT count(*) AS n FROM people").get().n, beforePeopleCount);
  assert.equal((await v.getVerifierHost().lifecycle.getTask(task.id)).status, "completed");
});

test("Schema 19 database migrates losslessly and idempotently to Schema 20 with lifecycle tables", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stardust-schema19-to-20-"));
  const dbPath = join(dir, "conversations.sqlite");
  let store = new ConversationService({ chatContext: async () => "答复" }, dbPath);
  t.after(() => {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const conv = store.create("Schema19 历史会话");
  await store.submit(conv.id, randomUUID(), "升级前保留的消息", false, async () => "升级前助手回复");
  store.close();
  store = null;

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    DROP TABLE lifecycle_attempts;
    DROP TABLE lifecycle_runs;
    DROP TABLE lifecycle_tasks;
    PRAGMA user_version = 19;
  `);
  assert.equal(rawDb.prepare("PRAGMA user_version").get().user_version, 19);

  migrateContextLibrary(rawDb);
  migrateContextLibrary(rawDb);

  assert.equal(rawDb.prepare("PRAGMA user_version").get().user_version, 20);
  assert.equal(
    rawDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('lifecycle_tasks','lifecycle_runs','lifecycle_attempts')").get().n,
    3,
  );
  assert.deepEqual(rawDb.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(rawDb.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ?").get(conv.id).n, 2);
  rawDb.close();
});
