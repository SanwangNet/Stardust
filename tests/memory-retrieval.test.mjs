import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { assembleAgentMemory, assembleLibraryContext } from "../apps/server/dist/context-library-assembler.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { memoryPersonRef } from "../apps/server/dist/memory-store.js";

const now = "2026-12-03T00:00:00.000Z";
const webEnv = { channelId: "web", conversationType: "web" };

function fixture(t, options = {}, closeStore = true) {
  let embedQuery = text => text.includes("认知档案") ? [1, 0, 0] : [0, 1, 0];
  const embeddingCalls = [], chatCalls = [];
  const model = {
    getConfig: () => ({ baseUrl: "https://example.test/v1", modelId: "mock-chat", keyConfigured: true }),
    async chatContext(messages) { chatCalls.push(messages); return "合成答复"; },
    getEmbeddingProfile: () => ({ identity: "mock-embedding", providerId: "mock", modelId: "mock-vector", dimensions: 3, batchSize: 20 }),
    sanitizeEmbeddingText: text => text.replaceAll("private-embedding-key", "[已隐藏]"),
    async embed(input) {
      embeddingCalls.push(input);
      const vectors = typeof input === "string" ? [await embedQuery(input)] : input.map(item =>
        item.includes("持久事实") ? [1, 0, 0] : item.includes("海边散步") ? [0, 0, 1] : [0, 1, 0]);
      return { vectors, dimensions: 3, durationMs: 1 };
    },
  };
  const store = new ConversationService(model, ":memory:", undefined, undefined, options);
  if (closeStore) t.after(() => store.close());
  const evidence = store.create("独立证据");
  function add(body, { subjectId, personId, source } = {}) {
    const id = randomUUID();
    const sourceId = source ?? randomUUID();
    const db = store.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!source) db.prepare(`INSERT INTO messages(id, conversation_id, role, content, created_at, status, request_id)
        VALUES(?, ?, 'user', '合成证据', ?, 'complete', ?)`).run(sourceId, evidence.id, now, randomUUID());
      db.prepare(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
        VALUES(?,1,?,'active',1,?,?)`).run(id, body, now, now);
      db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
        VALUES(?,1,?,'active','reflection',1,?)`).run(id, body, now);
      db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(id, sourceId);
      if (personId) db.prepare("INSERT INTO memory_entry_people(entry_id,version,person_id) VALUES(?,1,?)").run(id, personId);
      if (subjectId) {
        db.prepare("UPDATE memory_entries SET kind='person' WHERE id=?").run(id);
        db.prepare("UPDATE memory_versions SET kind='person' WHERE entry_id=?").run(id);
        db.prepare("INSERT INTO memory_entry_subjects(entry_id,version,person_id) VALUES(?,1,?)").run(id, subjectId);
      }
      db.exec("COMMIT");
      return id;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  return { store, model, add, embeddingCalls, chatCalls, setQuery: value => { embedQuery = value; } };
}

test("small library skips Embedding; large hybrid retrieval combines synonyms and pending Chinese matches", async t => {
  const f = fixture(t, { contextFlow: { enabled: true } });
  const conversation = f.store.create();
  const semantic = f.add("持久事实系统把反思形成的长期记忆保存到数据库。");
  const small = await f.store.context.forWeb(conversation.id).prepare("认知档案");
  assert.deepEqual(small.selectedMemoryIds, [semantic]);
  assert.equal(small.selection.memory.strategy, "full");
  assert.equal(f.embeddingCalls.length, 0);
  assert.match(small.messages[2].content, /<entry kind="unclassified">/);
  assert.match(small.messages[0].content, /归属尚未确认/);

  const irrelevant = f.add("海边散步记录。" + "海浪和阳光。".repeat(60));
  await f.store.memoryIndex.runOnce();
  const text = f.add("认知档案支持人工订正，保留稳定版本。");
  f.store.memory.configure({ loadBudgetBytes: 512, minimumSimilarity: 0.5 });
  const hybrid = await f.store.testMemoryRetrieval({ query: "认知档案", forceRetrieval: false, useEmbedding: true });
  assert.equal(f.store.memoryIndex.status().pending, 1);
  assert.equal(hybrid.summary.strategy, "hybrid");
  assert.equal(hybrid.summary.embeddingCalled, true);
  assert.equal(hybrid.summary.embeddingDurationMs, 1);
  assert.deepEqual(new Set(hybrid.selectedMemoryIds), new Set([semantic, text]));
  assert.deepEqual(hybrid.candidates.find(item => item.id === semantic).reasons, ["semantic"]);
  assert.equal(hybrid.candidates.find(item => item.id === semantic).similarity, 1);
  assert.deepEqual(hybrid.candidates.find(item => item.id === text).reasons, ["text"]);
  assert.ok(!hybrid.candidates.find(item => item.id === irrelevant));
  const again = await f.store.testMemoryRetrieval({ query: "认知档案", forceRetrieval: false, useEmbedding: true });
  assert.deepEqual(again.candidates.map(item => item.id), hybrid.candidates.map(item => item.id));
  const before = f.embeddingCalls.length;
  await f.store.submit(conversation.id, randomUUID(), "认知档案");
  assert.equal(f.embeddingCalls.length, before + 1);
  const messages = f.chatCalls.at(-1);
  assert.deepEqual(messages.map(message => message.role), ["system", "user", "user", "user", "user"]);
  assert.match(messages[2].content, /持久事实系统/);
  assert.match(messages[2].content, /人工订正/);
  assert.doesNotMatch(messages[2].content, /海边散步|similarity|\[1,0,0\]/);
});

test("oversized entries yield to smaller matches; same-conversation history supports a follow-up during Provider outage", async t => {
  const f = fixture(t);
  const here = f.store.create();
  const elsewhere = f.store.create();
  await f.store.submit(here.id, randomUUID(), "我们之前讨论 Stardust 网关性能压测");
  await f.store.submit(elsewhere.id, randomUUID(), "这里的跨会话口令绝不发送至索引服务");
  const tooBig = f.add("Stardust 网关性能压测。" + "记录吞吐量的各个性能分位数。".repeat(60));
  const relevant = f.add('网关性能压测期间对比了 "<版本A>" 和版本B。');
  f.add("跨会话口令绝不发送");
  await f.store.memoryIndex.runOnce();
  f.store.memory.configure({ loadBudgetBytes: 512, prompt: "private fixture prompt" });
  f.setQuery(async () => { throw Object.assign(new Error("timeout"), { code: "TIMEOUT" }); });
  const snapshot = await f.store.context.forWeb(here.id).prepare("那个方案呢？ private-embedding-key private fixture prompt");
  assert.equal(snapshot.memoryStatus.state, "retrieved");
  assert.equal(snapshot.selection.memory.strategy, "fallback");
  assert.deepEqual(snapshot.selectedMemoryIds, [relevant]);
  assert.match(f.embeddingCalls.at(-1), /当前消息.*那个方案呢.*同会话近期消息.*Stardust 网关性能压测/s);
  assert.doesNotMatch(f.embeddingCalls.at(-1), /跨会话口令|private-embedding-key|private fixture prompt/);
  assert.match(snapshot.messages[2].content, /"&lt;版本A&gt;"/);
  const test = await f.store.testMemoryRetrieval({ query: "Stardust 网关性能压测", forceRetrieval: true, useEmbedding: false });
  assert.equal(test.candidates.find(item => item.id === tooBig).result, "budget");
  assert.equal(test.candidates.find(item => item.id === relevant).result, "selected");
});

test("request budget includes serialized XML and keeps a clear global error for required messages", async t => {
  const f = fixture(t);
  const a = f.add('缓存策略使用 "键" 和 "<旧值>"。');
  const b = f.add("缓存策略应按事务生效。");
  const current = "缓存策略";
  const base = assembleLibraryContext([], [], current, 48_000, "合成系统提示词", undefined, undefined, undefined, webEnv);
  const baseBytes = Buffer.byteLength(JSON.stringify(base.messages));
  const deltaB = Buffer.byteLength(JSON.stringify('<entry kind="unclassified">缓存策略应按事务生效。</entry>')) - 2;
  const assembly = assembleAgentMemory(f.store.db, base, { current }, baseBytes + deltaB);
  assert.deepEqual(assembly.selectedMemoryIds, [b]);
  assert.ok(!assembly.selectedMemoryIds.includes(a));
  assert.equal(Buffer.byteLength(JSON.stringify(assembly.messages)), baseBytes + deltaB);
  assert.throws(() => assembleAgentMemory(f.store.db, base, { current }, baseBytes - 1), /CONTEXT_TOO_LARGE/);
});

test("QQ reuses retrieval and distinguishes trusted same-name people by stable Person ID", async t => {
  const f = fixture(t);
  const accountId = "fixture-qq-app", room = "fixture-qq-room";
  const event = (senderId, content) => ({
    channelId: "qq-bot", conversationType: "group", conversationId: room, identityAccountId: accountId,
    senderId, senderName: "小白", messageId: randomUUID(), timestamp: now, content,
  });
  const person = sender => f.store.people.observeSpaceMember({
    space: { providerId: "qq", accountId, spaceType: "group", externalId: room, observedAt: now, source: "message_sender" },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: sender, displayName: "小白", observedAt: now, source: "message_sender" },
    membership: { displayName: "小白", observedAt: now, source: "message_sender" },
  }).identity.personId;
  const a = person("fixture-sender-a"), b = person("fixture-sender-b");
  assert.notEqual(a, b);
  const evidence = sender => {
    f.store.recordQQ(event(sender, "🙂"));
    return f.store.db.prepare("SELECT message_id AS id FROM message_provenance WHERE sender_key=?").get(sender).id;
  };
  const first = f.add(`[[person:${a}]]负责服务端索引。`, { subjectId: a, source: evidence("fixture-sender-a") });
  const second = f.add(`[[person:${b}]]负责艺术创作。`, { subjectId: b, source: evidence("fixture-sender-b") });
  const related = f.add("仅有普通人物关联的记录。", { personId: a });
  f.add("某条超大而无关的记录。" + "冬日晴朗。".repeat(100));
  f.store.memory.configure({ loadBudgetBytes: 512 });
  const snapshot = await f.store.context.forQQ(event("fixture-sender-a", "🙂")).prepare();
  assert.deepEqual(snapshot.selectedMemoryIds, [first]);
  assert.ok(!snapshot.selectedMemoryIds.includes(second));
  assert.ok(!snapshot.selectedMemoryIds.includes(related));
  assert.match(snapshot.messages[2].content, new RegExp(memoryPersonRef(a)));
  assert.doesNotMatch(snapshot.messages[2].content, new RegExp(memoryPersonRef(b)));
  assert.equal(snapshot.selection.memory.fallbackReason, "empty_query");
  assert.equal(f.embeddingCalls.length, 0);

  const diagnostics = await f.store.testMemoryRetrieval({ query: "普通人物关联", personId: a, forceRetrieval: true, useEmbedding: false });
  const candidate = diagnostics.candidates.find(item => item.id === related);
  assert.equal(candidate.kind, "unclassified");
  assert.deepEqual(candidate.subjects, []);
  assert.deepEqual(candidate.people.map(item => item.personRef), [memoryPersonRef(a)]);
  assert.ok(candidate.reasons.includes("text"));
  assert.ok(!candidate.reasons.includes("person"));
  assert.ok(candidate.rankScore > 0);
  assert.match(diagnostics.xml, /<entry kind="unclassified" people="[^"]+">/);
  assert.ok(!diagnostics.xml.includes(a));

  f.store.db.prepare("UPDATE memory_entries SET kind='relationship' WHERE id=?").run(first);
  f.store.db.prepare("UPDATE memory_versions SET kind='relationship' WHERE entry_id=?").run(first);
  f.store.db.prepare("INSERT INTO memory_entry_subjects VALUES (?, 1, ?)").run(first, b);
  f.store.db.prepare("INSERT INTO memory_sources VALUES (?, 1, ?)").run(first, evidence("fixture-sender-b"));
  f.store.db.prepare("UPDATE memory_entries SET source_count=2 WHERE id=?").run(first);
  const relationship = await f.store.testMemoryRetrieval({ query: "🙂", personId: b, forceRetrieval: true, useEmbedding: false });
  const shared = relationship.candidates.find(item => item.id === first);
  assert.equal(shared.kind, "relationship");
  assert.deepEqual(new Set(shared.subjects.map(item => item.personRef)), new Set([memoryPersonRef(a), memoryPersonRef(b)]));
  assert.ok(shared.reasons.includes("person"));
  assert.match(relationship.xml, /<entry kind="relationship" subjects="[^"]+,[^"]+">/);
});

test("a forgotten version cannot enter XML after an in-flight query, and diagnostics are protected read-only operations", async t => {
  const f = fixture(t, {}, false);
  const forgotten = f.add("持久事实应立即停止召回。");
  f.add("认知档案使用相关性搜索。" + "次要说明。".repeat(75));
  f.store.memory.configure({ loadBudgetBytes: 512 });
  await f.store.memoryIndex.runOnce();
  let entered, release;
  const starts = new Promise(resolve => { entered = resolve; });
  f.setQuery(() => new Promise(resolve => { release = resolve; entered(); }));
  const pending = f.store.testMemoryRetrieval({ query: "认知档案", forceRetrieval: true, useEmbedding: true });
  await starts;
  f.store.memory.forgetEntry(forgotten, { expectedVersion: 1 });
  release([1, 0, 0]);
  assert.doesNotMatch((await pending).xml, /立即停止召回/);
  f.setQuery(() => [1, 0, 0]);

  const dir = mkdtempSync(join(tmpdir(), "stardust-m2-retrieval-http-"));
  const extensions = new ExtensionManager(dir, f.model, []);
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    modelService: f.model, conversationService: f.store, extensionManager: extensions,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await extensions.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const retrievalPath = `${origin}/api/v1/memory/retrieval-test`;
  const before = f.embeddingCalls.length;
  const cursor = f.store.memory.overview().runtime.lastProcessedSequence;
  const revisions = f.store.db.prepare("SELECT id,version,status FROM memory_entries ORDER BY id").all();
  assert.equal((await fetch(`${origin}/api/v1/memory`)).status, 200);
  const send = (header, useEmbedding) => fetch(retrievalPath, {
    method: "POST", headers: { origin: header, "content-type": "application/json" },
    body: JSON.stringify({ query: "认知档案", forceRetrieval: true, useEmbedding }),
  });
  assert.equal((await send("https://invalid.example", true)).status, 403);
  const local = await send(origin, false);
  assert.equal(local.status, 200);
  assert.equal((await local.json()).summary.embeddingCalled, false);
  assert.equal(f.embeddingCalls.length, before);
  const remote = await send(origin, true);
  assert.equal(remote.status, 200);
  assert.equal((await remote.json()).summary.embeddingCalled, true);
  assert.equal(f.embeddingCalls.length, before + 1);
  assert.equal(f.chatCalls.length, 0);
  assert.equal(f.store.memory.overview().runtime.lastProcessedSequence, cursor);
  assert.deepEqual(f.store.db.prepare("SELECT id,version,status FROM memory_entries ORDER BY id").all(), revisions);
});
