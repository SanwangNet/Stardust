import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { encodeMemoryVector, MemoryIndex } from "../apps/server/dist/memory-index.js";
import { correctMemoryEntryByUser, forgetMemoryEntryByUser } from "../apps/server/dist/memory-store.js";

const timestamp = "2026-12-03T00:00:00.000Z";
const searchOptions = { limit: 10, minimumSimilarity: 0.5 };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "stardust-memory-index-"));
  const path = join(root, "index.sqlite");
  const store = new ConversationService({ chatContext: async () => "测试" }, path);
  const conversation = store.create().id;
  store.close();
  let db;
  const reopen = () => {
    db?.close();
    db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = ON");
    return db;
  };
  reopen();
  t.after(() => { db?.close(); rmSync(root, { recursive: true, force: true }); });
  const source = (content = "关于长期认知的合成证据") => {
    const id = randomUUID();
    db.prepare(`INSERT INTO messages(id,conversation_id,role,content,created_at,status,request_id)
      VALUES(?, ?, 'user', ?, ?, 'complete', ?)`).run(id, conversation, content, timestamp, randomUUID());
    return id;
  };
  const entry = (id, body, sourceId = source()) => {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`INSERT INTO memory_entries(id, version, content, status, source_count, created_at, updated_at)
      VALUES(?, 1, ?, 'active', 1, ?, ?)`).run(id, body, timestamp, timestamp);
    db.prepare(`INSERT INTO memory_versions(entry_id, version, content, status, actor, source_count, created_at)
      VALUES(?, 1, ?, 'active', 'reflection', 1, ?)`).run(id, body, timestamp);
    db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, 1, ?)").run(id, sourceId);
    db.exec("COMMIT");
  };
  return { get db() { return db; }, reopen, source, entry };
}

function embeddingFixture() {
  const calls = [];
  let profile = { identity: "provider-and-model-a", providerId: "mock", modelId: "mock-a", dimensions: null, batchSize: 2 };
  let respond = items => items.map(item => item.includes("风筝") ? [0, 1, 0] : [1, 0, 0]);
  const model = {
    getEmbeddingProfile: () => profile,
    sanitizeEmbeddingText: text => text.replaceAll("synthetic-private-key", "[已隐藏]"),
    async embed(input, signal, identity) {
      assert.equal(identity, profile?.identity);
      const items = Array.isArray(input) ? input : [input];
      calls.push({ input, identity, signal });
      const vectors = await respond(items);
      return { vectors, dimensions: vectors[0]?.length ?? 0, durationMs: 0 };
    },
  };
  return { model, calls, setProfile: value => { profile = value; }, mock: value => { respond = value; } };
}

test("Schema 18 migration preserves memory and history and backfills the derived index on demand", async t => {
  const f = fixture(t);
  const e = embeddingFixture();
  f.db.exec(`DROP TRIGGER memory_vector_entry_insert; DROP TRIGGER memory_vector_entry_change;
    DROP TABLE memory_vectors; DROP TABLE memory_vector_state; PRAGMA user_version = 18;`);
  f.entry("old-active", "小白正在开发 Stardust，最近正在研究长期记忆系统。");
  f.entry("old-forgotten", "在升级前就已被遗忘的合成记忆");
  forgetMemoryEntryByUser(f.db, "old-forgotten");
  const oldMessages = f.db.prepare("SELECT id, content FROM messages ORDER BY sequence").all();
  const oldMemories = f.db.prepare("SELECT id, version, status, content FROM memory_entries ORDER BY id").all();
  migrateContextLibrary(f.db);
  migrateContextLibrary(f.db);
  assert.equal(f.db.prepare("PRAGMA user_version").get().user_version, 23);
  assert.deepEqual(f.db.prepare("SELECT id, content FROM messages ORDER BY sequence").all(), oldMessages);
  assert.deepEqual(f.db.prepare("SELECT id, version, status, content FROM memory_entries ORDER BY id").all(), oldMemories);
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
  const disabled = new MemoryIndex(f.db, {});
  assert.equal(disabled.status().state, "disabled");
  assert.equal(await disabled.runOnce(), false);
  assert.equal(e.calls.length, 0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory_vectors").get().n, 0);

  const index = new MemoryIndex(f.db, e.model);
  assert.equal(index.status().pending, 1);
  assert.equal(await index.runOnce(), true);
  assert.equal(await index.runOnce(), false);
  assert.equal(index.status().state, "ready");
  assert.equal(index.status().indexed, 1);
  assert.equal(e.calls.length, 1);
  const row = f.db.prepare("SELECT entry_id, entry_version, status, dimensions, vector, text_fingerprint FROM memory_vectors").get();
  assert.equal(row.entry_id, "old-active");
  assert.equal(row.entry_version, 1);
  assert.equal(row.status, "ready");
  assert.equal(row.dimensions, 3);
  assert.equal(row.vector.byteLength, 12);
  assert.equal(Buffer.from(row.vector).readFloatLE(0), 1);
  assert.equal(row.text_fingerprint, createHash("sha256").update(e.calls[0].input[0]).digest("hex"));
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("mutation, merge, forgetting and source withdrawal immediately stop stale vector recall", async t => {
  const f = fixture(t);
  const e = embeddingFixture();
  const index = new MemoryIndex(f.db, e.model);
  const source = f.source();
  f.entry("a", "长期记忆系统", source);
  f.entry("b", "合成长期认知");
  f.entry("c", "不相关的风筝");
  assert.equal(f.db.prepare("SELECT status FROM memory_vectors WHERE entry_id = 'a'").get().status, "pending");
  await index.runOnce();
  assert.equal(index.status().pending, 1);
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches.map(x => x.id), ["a", "b"]);
  await index.runOnce();
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches.map(x => x.id), ["a", "b"]);

  const change = correctMemoryEntryByUser(f.db, "a", { expectedVersion: 1, content: "修订后的长期认知" });
  assert.equal(change.version, 2);
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches.map(x => x.id), ["b"]);
  await index.runOnce();
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches.map(x => [x.id, x.version]), [["a", 2], ["b", 1]]);

  // The coordinator's merge marks the absorbed entry and revises its surviving entry within one transaction.
  f.db.exec("BEGIN IMMEDIATE");
  f.db.prepare("UPDATE memory_entries SET status='merged', merged_into_id='a' WHERE id='b'").run();
  f.db.prepare("UPDATE memory_entries SET version=3, content='合并后的长期认知' WHERE id='a'").run();
  f.db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
    VALUES('a',3,'合并后的长期认知','active','reflection',1,?)`).run(timestamp);
  f.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES('a',3,?)").run(source);
  f.db.exec("COMMIT");
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches, []);
  await index.runOnce();
  assert.deepEqual((await index.search("持久认知", searchOptions)).matches.map(x => [x.id, x.version]), [["a", 3]]);

  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  e.mock(async () => { started.resolve(); return finish.promise; });
  const query = index.search("持久认知", searchOptions);
  await started.promise;
  forgetMemoryEntryByUser(f.db, "a", { expectedVersion: 3 });
  finish.resolve([[1, 0, 0]]);
  assert.deepEqual((await query).matches, []);
  assert.equal(f.db.prepare("SELECT 1 FROM memory_vectors WHERE entry_id = 'a'").get(), undefined);

  const otherSource = f.db.prepare("SELECT message_id FROM memory_sources WHERE entry_id='c'").get().message_id;
  f.db.prepare("DELETE FROM messages WHERE id = ?").run(otherSource);
  assert.equal(f.db.prepare("SELECT status FROM memory_entries WHERE id='c'").get().status, "invalid");
  assert.equal(index.canSearch(), false);
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("late writes lose to corrections, disabled workers do not call providers, and work resumes after restart", async t => {
  const f = fixture(t);
  const e = embeddingFixture();
  const id = "corrected";
  let enabled = true;
  let index = new MemoryIndex(f.db, e.model, () => enabled);
  f.db.prepare("INSERT INTO agent_settings(key,value) VALUES('agent.prompt',?)").run("内部测试提示，不能发送");
  f.entry(id, "小白研究长期认知。内部测试提示，不能发送 synthetic-private-key");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  e.mock(async () => { started.resolve(); return finish.promise; });
  const request = index.runOnce();
  await started.promise;
  assert.equal(e.calls[0].input[0], "小白研究长期认知。[已隐藏] [已隐藏]");
  correctMemoryEntryByUser(f.db, id, { expectedVersion: 1, content: "更新后的长期认知 v2" });
  finish.resolve([[1, 0, 0]]);
  await request;
  assert.equal(index.status().indexed, 0);
  assert.equal(index.status().pending, 1);

  index.stop();
  f.reopen();
  e.mock(items => items.map(() => [1, 0, 0]));
  index = new MemoryIndex(f.db, e.model, () => enabled);
  enabled = false;
  assert.equal(await index.runOnce(), false);
  assert.equal(e.calls.length, 1);
  enabled = true;
  await index.runOnce();
  assert.equal(e.calls.length, 2);
  assert.deepEqual(e.calls[1].input, ["更新后的长期认知 v2"]);

  index.stop();
  f.reopen();
  index = new MemoryIndex(f.db, e.model, () => enabled);
  assert.equal(await index.runOnce(), false);
  assert.equal(e.calls.length, 2);
  assert.equal(index.status().indexed, 1);
});

test("a top-scoring row with inconsistent evidence never displaces a valid result", async t => {
  const f = fixture(t);
  const e = embeddingFixture();
  const index = new MemoryIndex(f.db, e.model);
  f.entry("a-invalid", "合成认知知识");
  f.entry("b-valid", "合成认知知识");
  await index.runOnce();
  const addedEvidence = f.source();
  f.db.prepare("UPDATE message_provenance SET provenance_kind='unknown' WHERE message_id=?").run(addedEvidence);
  f.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES('a-invalid',1,?)").run(addedEvidence);
  assert.equal(f.db.prepare("SELECT status FROM memory_vectors WHERE entry_id='a-invalid'").get().status, "ready");
  assert.equal(index.status().indexed, 1);
  assert.deepEqual((await index.search("合成认知", { ...searchOptions, limit: 1 })).matches.map(match => match.id), ["b-valid"]);
});

test("same-dimensional model changes and manual rebuild invalidate immediately; dimension drift degrades", async t => {
  const f = fixture(t);
  const e = embeddingFixture();
  let time = Date.parse(timestamp);
  const index = new MemoryIndex(f.db, e.model, undefined, () => time);
  f.entry("initial", "合成认知知识");
  await index.runOnce();
  assert.equal(index.canSearch(), true);

  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  e.mock(async () => { started.resolve(); return finish.promise; });
  const query = index.search("合成认知", searchOptions);
  await started.promise;
  e.setProfile({ identity: "different-space", providerId: "mock", modelId: "mock-b", dimensions: null, batchSize: 2 });
  finish.resolve([[1, 0, 0]]);
  assert.equal((await query).reason, "configuration_changed");
  e.mock(items => items.map(() => [1, 0, 0]));
  assert.equal(index.canSearch(), false);
  assert.equal((await index.search("合成认知", searchOptions)).called, false);
  await index.runOnce();
  assert.equal(index.status().modelId, "mock-b");
  assert.equal(index.status().dimensions, 3);
  assert.equal(index.status().indexed, 1);
  e.mock(items => items.map(() => [1, 0, 0, 0]));
  assert.equal((await index.search("合成认知", searchOptions)).reason, "dimension_mismatch");
  f.entry("new", "新的合成认知");
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal(await index.runOnce(), true);
    assert.equal(index.status().lastError, "EMBEDDING_DIMENSION_MISMATCH");
    assert.equal(await index.runOnce(), false);
    time = index.status().retryAt;
  }
  assert.equal(index.status().failed, 1);
  assert.equal(f.db.prepare("SELECT status FROM memory_entries WHERE id='new'").get().status, "active");
  assert.equal(index.rebuild().indexed, 0);
  assert.equal(index.canSearch(), false);
  await index.runOnce();
  assert.equal(index.status().dimensions, 4);
  assert.equal(index.status().indexed, 2);
  assert.equal(index.status().failed, 0);
  assert.equal(encodeMemoryVector([0, 0], 2), undefined);
  assert.equal(encodeMemoryVector([0, Infinity], 2), undefined);
  assert.equal(encodeMemoryVector([2], 2), undefined);
});
