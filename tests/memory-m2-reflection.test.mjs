import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";

function fixture(t, reflectMemory, settings = {}) {
  const store = new ConversationService({
    reflectMemory,
    contextCompressionAvailable: () => true,
  }, ":memory:");
  t.after(() => store.close());
  store.memory.configure({ modelId: "mock-reflection", autoReflect: false, ...settings });
  return store;
}

function record(store, content, group = "reflection-room", sender = "reflection-member") {
  store.recordQQ({
    channelId: "qq-bot",
    identityAccountId: "reflection-bot",
    conversationType: "group",
    conversationId: group,
    senderId: sender,
    messageId: randomUUID(),
    timestamp: new Date().toISOString(),
    content,
  });
  return store.db.prepare("SELECT id, sequence FROM messages ORDER BY sequence DESC LIMIT 1").get();
}

function seed(store, messageId, body, options = {}) {
  const id = randomUUID();
  const now = new Date().toISOString();
  store.db.prepare(
    "INSERT INTO memory_entries(id, version, content, status, source_count, created_at, updated_at) VALUES(?, 1, ?, 'active', 1, ?, ?)",
  ).run(id, body, now, now);
  store.db.prepare(
    "INSERT INTO memory_versions(entry_id, version, content, status, actor, source_count, created_at) VALUES(?, 1, ?, 'active', 'reflection', 1, ?)",
  ).run(id, body, now);
  store.db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, 1, ?)").run(id, messageId);
  if (options.personId) {
    store.db.prepare("UPDATE memory_entries SET kind='person' WHERE id=?").run(id);
    store.db.prepare("UPDATE memory_versions SET kind='person' WHERE entry_id=?").run(id);
    store.db.prepare("INSERT INTO memory_entry_subjects(entry_id,version,person_id) VALUES(?, 1, ?)").run(id, options.personId);
  }
  return id;
}

async function cycleUntil(store, cycleId, expected) {
  for (let i = 0; i < 500; i++) {
    const result = store.memory.cycleDetail(cycleId);
    if (result.cycle.status === expected) return result;
    if (["done", "failed", "skipped"].includes(result.cycle.status)) assert.fail(JSON.stringify(result.cycle));
    await sleep(15);
  }
  assert.fail("Reflection cycle timed out");
}

const output = operations => JSON.stringify({ operations });

test("M2 chooses bounded reflection evidence and refreshes sampled derived knowledge", async t => {
  const calls = [];
  const store = fixture(t, async (_model, _prompt, xml) => {
    calls.push(xml);
    if (xml.startsWith("<person-impression-reflection>")) return '{"status":"updated","impression":"持续推进长期认知。"}';
    if (xml.startsWith("<memory-overview-reflection>")) return '{"overview":"长期认知的相关证据概览。"}';
    return output([]);
  }, { inputBudgetBytes: 4096, reflectionCandidateBudgetBytes: 900 });

  const meta = { observedAt: new Date().toISOString(), source: "test" };
  const { personId } = store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "reflection-bot", spaceType: "group", externalId: "reflection-room", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "reflection-member", displayName: "小白", ...meta },
    membership: { displayName: "小白", ...meta },
  }).identity;
  const prior = record(store, "小白记得之前讨论了长期认知索引");
  store.db.prepare("UPDATE memory_state SET last_processed_sequence=? WHERE id=1").run(prior.sequence);
  const tracked = seed(store, prior.id, "长期认知索引支持更新。", { personId });
  for (let i = 0; i < 180; i++) {
    seed(store, prior.id, i + " " + "计划整理水族箱、鱼池过滤与恒温设备。".repeat(10), { personId });
  }
  const target = record(store, "长期认知索引的旧方案需要复查。");
  store.startMemory();
  const first = store.memory.reflectNow().cycleId;
  const result = await cycleUntil(store, first, "done");
  assert.equal(result.cycle.currentCursor, target.sequence);
  assert.equal(result.cycle.targetSequence, target.sequence);
  assert.equal(calls.length, 3);
  for (const xml of calls) assert.ok(Buffer.byteLength(xml, "utf8") <= 4096);
  assert.match(calls[0], new RegExp(tracked));
  assert.match(calls[0], /长期认知索引的旧方案需要复查。/);
  assert.match(calls[1], /<memories included="[1-9]\d*" total="181">/);
  const selectedSize = Number(calls[1].match(/<memories included="(\d+)"/)[1]);
  assert.ok(selectedSize < 181);
  assert.equal(store.db.prepare("SELECT count(*) AS count FROM memory_impression_entries WHERE person_id=?").get(personId).count, selectedSize);
  const overview = store.memory.overview().memoryOverview;
  assert.equal(overview.status, "active");
  assert.equal(overview.coverage.totalMemories, 181);
  assert.ok(overview.coverage.memories < overview.coverage.totalMemories);
  assert.equal(store.memory.overview().runtime.activeImpressionCount, 1);

  store.memory.correctEntry(tracked, { content: "长期认知索引支持修订和遗忘。", expectedVersion: 1 });
  assert.equal(store.memory.overview().memoryOverview.status, "stale");
  assert.equal(store.memory.overview().runtime.activeImpressionCount, 0);
  await cycleUntil(store, store.memory.reflectNow().cycleId, "done");
  assert.equal(store.memory.overview().memoryOverview.status, "active");
  assert.equal(store.memory.overview().runtime.activeImpressionCount, 1);
});

test("M2 preserves a pending oversized history source until its complete XML fits and retries from the same target", async t => {
  const calls = [];
  const store = fixture(t, async (_id, _prompt, xml) => {
    calls.push(xml);
    return output([]);
  }, { inputBudgetBytes: 4096 });
  const text = "<&>".repeat(550) + "历史尾部标记";
  const oversized = record(store, text);
  const next = record(store, "后续消息也必须处理");
  store.startMemory();
  const cycleId = store.memory.reflectNow().cycleId;
  const failed = await cycleUntil(store, cycleId, "failed");
  assert.equal(failed.cycle.error, "MEMORY_REFLECTION_HISTORY_OVER_BUDGET");
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, 0);
  assert.equal(calls.length, 0);

  store.memory.configure({ inputBudgetBytes: 16_000 });
  store.memory.retryCycle(cycleId);
  const done = await cycleUntil(store, cycleId, "done");
  assert.equal(done.cycle.targetSequence, next.sequence);
  assert.equal(done.cycle.currentCursor, next.sequence);
  const combined = calls.join("");
  assert.ok(combined.includes(oversized.id));
  assert.ok(combined.includes(next.id));
  assert.ok(combined.includes("&lt;&amp;&gt;".repeat(550) + "历史尾部标记"));
});

test("M2 protects off-list corrections and forgotten lineages within the write transaction", async t => {
  let publish = (source, _xml) => output([{ type: "create", kind: "global", subjects: [], sources: [source], content: "历史陈述是赤道北站使用玛瑙协议。" }]);
  const store = fixture(t, async (_id, _prompt, xml) => {
    if (xml.startsWith("<memory-overview-reflection>")) return '{"overview":"已保护的记忆概览。"}';
    const source = xml.match(/<message id="([^"]+)"/)[1];
    assert.doesNotMatch(xml, /<memory-entry /);
    return publish(source, xml);
  }, { reflectionCandidateBudgetBytes: 0 });

  const old = record(store, "赤道北站正在选择协议。");
  const corrected = seed(store, old.id, "历史陈述是北站使用玛瑙协议。");
  store.memory.correctEntry(corrected, { content: "历史陈述是赤道北站使用玛瑙协议。", expectedVersion: 1 });
  const forgotten = seed(store, old.id, "忘记独立的旧测试事实。");
  store.memory.forgetEntry(forgotten, { expectedVersion: 1 });
  store.db.prepare("UPDATE memory_state SET last_processed_sequence=? WHERE id=1").run(old.sequence);
  const evidence = record(store, "另一个会话的真实新消息。", "another-reflection-room");

  store.startMemory();
  const cycleId = store.memory.reflectNow().cycleId;
  let result = await cycleUntil(store, cycleId, "failed");
  assert.equal(result.attempts[0].validationError.code, "USER_CORRECTION_PROTECTED");
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, old.sequence);

  publish = source => output([{ type: "create", kind: "global", subjects: [], sources: [source], content: "忘记独立的旧测试事实。" }]);
  store.memory.retryCycle(cycleId);
  result = await cycleUntil(store, cycleId, "failed");
  assert.equal(result.attempts[0].validationError.code, "USER_FORGET_PROTECTED");
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, old.sequence);
  assert.equal(store.db.prepare("SELECT count(*) AS count FROM memory_entries WHERE status='active'").get().count, 1);

  publish = () => output([]);
  store.memory.retryCycle(cycleId);
  result = await cycleUntil(store, cycleId, "done");
  assert.equal(result.cycle.currentCursor, evidence.sequence);
});

test("M2 refuses stale source text and retries without advancing past its frozen target", async t => {
  const calls = [];
  const store = fixture(t, async (_id, _prompt, xml) => {
    if (xml.startsWith("<memory-overview-reflection>")) return '{"overview":"变更后的来源支持已保存记忆。"}';
    calls.push(xml);
    if (calls.length === 1) {
      store.db.prepare("UPDATE messages SET content='更新后的证据原文' WHERE id=?").run(source.id);
      record(store, "任务创建后的消息必须留下一次处理");
      return output([{ type: "create", kind: "global", subjects: [], sources: [source.id], content: "不允许保存过时的证据" }]);
    }
    return output([{ type: "create", kind: "global", subjects: [], sources: [source.id], content: "更新后的证据支持新的长期观察" }]);
  });
  const source = record(store, "原始的证据正文");
  store.startMemory();
  const cycleId = store.memory.reflectNow().cycleId;
  const result = await cycleUntil(store, cycleId, "done");
  assert.equal(calls.length, 2);
  assert.match(calls[0], /原始的证据正文/);
  assert.match(calls[1], /更新后的证据原文/);
  assert.doesNotMatch(calls[1], /任务创建后的消息/);
  assert.equal(result.attempts.find(attempt => attempt.status === "failed")?.error, "MEMORY_SOURCE_CHANGED");
  assert.equal(result.cycle.currentCursor, source.sequence);
  assert.equal(result.cycle.targetSequence, source.sequence);
  const final = store.memory.overview({ status: "active" });
  assert.equal(final.runtime.pendingMessageCount, 1);
  assert.equal(final.entries.length, 1);
  assert.match(final.entries[0].content, /更新后的证据/);
});

