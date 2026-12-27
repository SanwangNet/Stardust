import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { ConversationService } from "../apps/server/dist/conversation.js";
import { CONTEXT_LIBRARY_SCHEMA, migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { MemoryIndex } from "../apps/server/dist/memory-index.js";
import { readAgentMemoryEntries } from "../apps/server/dist/memory-store.js";
import { MemoryPlanValidationError, validateMemorySynthesisPlan } from "../apps/server/dist/memory-plan.js";

const now = "2026-12-26T00:00:00.000Z";

function createStore(t) {
  const store = new ConversationService({
    chatContext: async () => "test",
    contextCompressionAvailable: () => true,
  }, ":memory:");
  t.after(() => store.close());
  return store;
}

async function addSource(store, conversationId, content) {
  await store.submit(conversationId, randomUUID(), content);
  return store.messages(conversationId).at(-1).id;
}

function seedEntry(store, id, content, sourceIds) {
  store.db.exec("BEGIN IMMEDIATE");
  try {
    store.db.prepare(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
      VALUES(?,1,?,'active',?,?,?)`).run(id, content, sourceIds.length, now, now);
    store.db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
      VALUES(?,1,?,'active','reflection',?,?)`).run(id, content, sourceIds.length, now);
    for (const sourceId of sourceIds) {
      store.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(id, sourceId);
    }
    store.db.exec("COMMIT");
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
}

function splitInput(overrides = {}) {
  const personId = "00000000-0000-4000-8000-000000000001";
  const personRef = "人物-1111111111111111";
  return {
    input: {
      sources: [],
      entries: [{
        id: "parent-entry",
        version: 3,
        status: "active",
        personRefs: [personRef],
        userCorrected: false,
        userCorrectedSequence: null,
        evidence: [
          { id: "source-one", sequence: 10, personRef, personId },
          { id: "source-two", sequence: 11, personRef, personId },
        ],
        ...overrides.entry,
      }],
      personIdByRef: new Map([[personRef, personId]]),
    },
    personRef,
    personId,
  };
}

function validateSplit(input, entries, options = { allowSplit: true }) {
  return validateMemorySynthesisPlan(input, JSON.stringify({
    operations: [{ type: "split", target: "parent-entry", version: 3, entries }],
  }), options);
}

test("M3.1 split protocol accepts only complete, bounded, parent-authorized evidence plans", () => {
  const { input, personRef, personId } = splitInput();
  const valid = [
    { content: `[[person:${personRef}]]负责项目 A。`, sources: ["source-one"], people: [personRef] },
    { content: `[[person:${personRef}]]维护项目 B。`, sources: ["source-one", "source-two"], people: [personRef] },
  ];
  const operation = validateSplit(input, valid)[0];
  assert.equal(operation.type, "split");
  assert.equal(operation.entries.length, 2);
  assert.deepEqual(operation.sources, ["source-one", "source-two"]);
  assert.deepEqual(operation.entries[0].personIds, [personId]);

  assert.throws(() => validateSplit(input, valid, {}), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_OPERATION_TYPE");
  assert.throws(() => validateSplit(input, [valid[0]]), /INVALID_MEMORY_PLAN/);
  assert.throws(() => validateSplit(input, [...valid, ...valid, ...valid, ...valid, ...valid, ...valid, ...valid]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_OPERATION_FIELDS");
  assert.throws(() => validateSplit(input, [valid[0], { ...valid[1], content: "   " }]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_OPERATION_FIELDS");
  assert.throws(() => validateSplit(input, [valid[0], { ...valid[1], content: valid[0].content }]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "DUPLICATE_MEMORY_CONTENT");
  assert.throws(() => validateSplit(input, [valid[0], { ...valid[1], sources: ["source-one"] }]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "SPLIT_EVIDENCE_INCOMPLETE");
  assert.throws(() => validateSplit(input, [valid[0], { ...valid[1], sources: ["unrelated-source"] }]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "UNKNOWN_SOURCE_ID");
  assert.throws(() => validateSplit(input, [valid[0], { ...valid[1], people: ["人物-ffffffffffffffff"] }]), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_PERSON_REFERENCE");
  assert.throws(() => validateSplit({ ...input, entries: [{ ...input.entries[0], id: "missing-entry" }] }, valid), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "UNKNOWN_MEMORY_ID");
  assert.throws(() => validateSplit({ ...input, entries: [{ ...input.entries[0], status: "forgotten" }] }, valid), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "UNKNOWN_MEMORY_ID");
  assert.throws(() => validateSplit(input, valid.map(item => ({ ...item, content: "界".repeat(2001) }))), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_OPERATION_FIELDS");
  assert.throws(() => validateMemorySynthesisPlan(input, JSON.stringify({
    operations: [
      { type: "split", target: "parent-entry", version: 3, entries: valid },
      { type: "split", target: "parent-entry", version: 3, entries: valid },
    ],
  }), { allowSplit: true }), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "DUPLICATE_MEMORY_TARGET");
  assert.throws(() => validateSplit(input, valid, { allowSplit: false }), error =>
    error instanceof MemoryPlanValidationError && error.diagnostic.code === "INVALID_OPERATION_TYPE");
});

test("split commits independent entries and fixed-version lineage atomically, and children can split again", async t => {
  const store = createStore(t);
  const conversationId = store.create().id;
  const sourceOne = await addSource(store, conversationId, "小白负责项目 A 的维护。 ");
  const sourceTwo = await addSource(store, conversationId, "小白负责项目 B 的发布。 ");
  const parentId = "parent-entry";
  seedEntry(store, parentId, "小白负责两个项目。", [sourceOne, sourceTwo]);
  const personId = store.people.createPerson({ displayName: "小白" }).id;
  store.db.prepare("INSERT INTO memory_entry_people(entry_id,version,person_id) VALUES(?,1,?)").run(parentId, personId);
  store.db.prepare("INSERT INTO memory_person_impressions(person_id,content,status,needs_refresh,updated_at) VALUES(?,?,'active',0,?)")
    .run(personId, "旧人物印象。", now);
  store.db.prepare("UPDATE memory_overview SET content='旧概览',status='active',based_on_revision=0 WHERE id=1").run();
  const revision = Number(store.db.prepare("SELECT revision FROM memory_state WHERE id=1").get().revision);

  const result = store.memory.splitEntry(parentId, 1, [
    { content: "小白维护项目 A。", sources: [sourceOne] },
    { content: "小白负责项目 B 发布。", sources: [sourceOne, sourceTwo] },
  ]);
  assert.equal(result.parentId, parentId);
  assert.equal(new Set(result.childIds).size, 2);
  const splitParent = store.db.prepare("SELECT version,status FROM memory_entries WHERE id=?").get(parentId);
  assert.equal(splitParent.version, 2);
  assert.equal(splitParent.status, "split");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_versions WHERE entry_id=?").get(parentId).n, 2);
  assert.deepEqual(readAgentMemoryEntries(store.db).map(entry => entry.id).sort(), [...result.childIds].sort());
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_vectors WHERE entry_id=?").get(parentId).n, 0);
  assert.deepEqual(store.db.prepare("SELECT status FROM memory_vectors WHERE entry_id IN (?,?) ORDER BY entry_id").all(...result.childIds).map(row => row.status), ["pending", "pending"]);
  assert.deepEqual(store.db.prepare("SELECT entry_id AS id,message_id AS sourceId FROM memory_sources WHERE entry_id IN (?,?) AND version=1 ORDER BY entry_id,message_id")
    .all(...result.childIds).map(row => [row.id, row.sourceId]), [
      ...result.childIds.flatMap((id, index) => (index === 0 ? [sourceOne] : [sourceOne, sourceTwo]).map(sourceId => [id, sourceId])),
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))));
  assert.deepEqual({ ...store.db.prepare("SELECT status,needs_refresh AS needsRefresh FROM memory_person_impressions WHERE person_id=?").get(personId) }, {
    status: "stale",
    needsRefresh: 1,
  });
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_splits WHERE parent_entry_id=? AND parent_version=1 AND parent_split_version=2").get(parentId).n, 1);
  assert.deepEqual(store.db.prepare("SELECT child_entry_id AS id,child_version AS version FROM memory_split_children WHERE split_id=(SELECT id FROM memory_splits WHERE parent_entry_id=?) ORDER BY child_entry_id").all(parentId).map(row => [row.id, row.version]), [...result.childIds].sort().map(id => [id, 1]));
  assert.equal(Number(store.db.prepare("SELECT revision FROM memory_state WHERE id=1").get().revision), revision + 1);
  assert.equal(store.db.prepare("SELECT status FROM memory_overview WHERE id=1").get().status, "stale");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);

  const parentDetail = store.memory.entryDetail(parentId);
  assert.equal(parentDetail.splitLineage.splits[0].children.length, 2);
  const nested = store.memory.splitEntry(result.childIds[0], 1, [
    { content: "项目 A 的维护安排。", sources: [sourceOne] },
    { content: "项目 A 的检查约定。", sources: [sourceOne] },
  ]);
  assert.equal(store.db.prepare("SELECT status FROM memory_entries WHERE id=?").get(result.childIds[0]).status, "split");
  assert.equal(store.memory.entryDetail(nested.childIds[0]).splitLineage.origins[0].parentEntryId, result.childIds[0]);
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("split lineage and initial child versions survive a database restart", async t => {
  const root = mkdtempSync(join(tmpdir(), "memory-m3-split-restart-"));
  const path = join(root, "memory.sqlite");
  let store = new ConversationService({ chatContext: async () => "test" }, path);
  t.after(() => {
    try { store?.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const conversationId = store.create().id;
  const sourceOne = await addSource(store, conversationId, "重启验收来源一。 ");
  const sourceTwo = await addSource(store, conversationId, "重启验收来源二。 ");
  seedEntry(store, "restart-parent", "重启前父记忆。", [sourceOne, sourceTwo]);
  const split = store.memory.splitEntry("restart-parent", 1, [
    { content: "重启后子记忆一。", sources: [sourceOne] },
    { content: "重启后子记忆二。", sources: [sourceTwo] },
  ]);
  store.close();
  store = new ConversationService({ chatContext: async () => "test" }, path);
  assert.equal(store.memory.entryDetail("restart-parent").splitLineage.splits[0].children.length, 2);
  assert.deepEqual(split.childIds.map(id => store.memory.entryDetail(id).splitLineage.origins[0].initialVersion), [1, 1]);
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("split rollback is complete and stale or corrected targets cannot be split", async t => {
  const store = createStore(t);
  const conversationId = store.create().id;
  const sourceOne = await addSource(store, conversationId, "来源一：维护计划。 ");
  const sourceTwo = await addSource(store, conversationId, "来源二：发布计划。 ");
  seedEntry(store, "parent-entry", "计划同时覆盖维护和发布。", [sourceOne, sourceTwo]);
  const beforeRevision = Number(store.db.prepare("SELECT revision FROM memory_state WHERE id=1").get().revision);
  store.db.exec(`CREATE TRIGGER reject_split_lineage BEFORE INSERT ON memory_split_children
    BEGIN SELECT RAISE(ABORT, 'test split failure'); END`);
  assert.throws(() => store.memory.splitEntry("parent-entry", 1, [
    { content: "维护计划一。", sources: [sourceOne] },
    { content: "发布计划二。", sources: [sourceTwo] },
  ]), /test split failure/);
  const rolledBackParent = store.db.prepare("SELECT version,status FROM memory_entries WHERE id='parent-entry'").get();
  assert.equal(rolledBackParent.version, 1);
  assert.equal(rolledBackParent.status, "active");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_entries").get().n, 1);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_splits").get().n, 0);
  assert.equal(Number(store.db.prepare("SELECT revision FROM memory_state WHERE id=1").get().revision), beforeRevision);
  store.db.exec("DROP TRIGGER reject_split_lineage");

  assert.throws(() => store.memory.splitEntry("parent-entry", 2, []), /MEMORY_VERSION_CONFLICT/);
  store.memory.correctEntry("parent-entry", { expectedVersion: 1, content: "用户纠正后的记忆正文。" });
  assert.throws(() => store.memory.splitEntry("parent-entry", 2, [
    { content: "用户纠正的第一部分。", sources: [sourceOne] },
    { content: "用户纠正的第二部分。", sources: [sourceTwo] },
  ]), /INVALID_MEMORY_PLAN/);
  assert.equal(store.db.prepare("SELECT status,origin FROM memory_entries WHERE id='parent-entry'").get().status, "active");
});

test("user forget protection follows split ancestry and source changes invalidate only dependent children", async t => {
  const store = createStore(t);
  const conversationId = store.create().id;
  const sourceOne = await addSource(store, conversationId, "小白安排项目 A 维护。 ");
  const sourceTwo = await addSource(store, conversationId, "小白安排项目 B 发布。 ");
  seedEntry(store, "parent-entry", "小白负责 A 和 B 两项工作。", [sourceOne, sourceTwo]);
  const result = store.memory.splitEntry("parent-entry", 1, [
    { content: "小白维护项目 A。", sources: [sourceOne] },
    { content: "小白发布项目 B。", sources: [sourceTwo] },
  ]);
  const nested = store.memory.splitEntry(result.childIds[0], 1, [
    { content: "项目 A 维护安排一。", sources: [sourceOne] },
    { content: "项目 A 维护安排二。", sources: [sourceOne] },
  ]);
  store.memory.forgetEntry(result.childIds[0], { expectedVersion: 2 });
  assert.equal(store.db.prepare("SELECT status,forgotten_by AS forgottenBy FROM memory_entries WHERE id=?").get(nested.childIds[0]).forgottenBy, "user");
  assert.throws(() => store.memory.splitEntry(nested.childIds[0], 1, [
    { content: "项目 A 维护安排一的细节。", sources: [sourceOne] },
    { content: "项目 A 维护安排一的后续。", sources: [sourceOne] },
  ]), /MEMORY_NOT_ACTIVE/);

  const unrelatedChild = result.childIds[1];
  store.db.prepare("UPDATE messages SET content='修改后的发布证据' WHERE id=?").run(sourceTwo);
  assert.equal(store.db.prepare("SELECT status FROM memory_entries WHERE id=?").get(unrelatedChild).status, "invalid");
  assert.equal(store.db.prepare("SELECT status FROM memory_entries WHERE id=?").get(nested.childIds[1]).status, "forgotten");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("late parent embedding cannot return after split and every child receives its own pending index row", async t => {
  const store = createStore(t);
  const conversationId = store.create().id;
  const sourceOne = await addSource(store, conversationId, "第一条长期记忆证据。 ");
  const sourceTwo = await addSource(store, conversationId, "第二条长期记忆证据。 ");
  seedEntry(store, "parent-entry", "父记忆待拆分。", [sourceOne, sourceTwo]);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const model = {
    getEmbeddingProfile: () => ({ identity: "m3-split-provider", providerId: "mock", modelId: "mock-model", dimensions: null, batchSize: 1 }),
    async embed() { started.resolve(); return finish.promise; },
  };
  const index = new MemoryIndex(store.db, model);
  const request = index.runOnce();
  await started.promise;
  const split = store.memory.splitEntry("parent-entry", 1, [
    { content: "第一条独立认知。", sources: [sourceOne] },
    { content: "第二条独立认知。", sources: [sourceTwo] },
  ]);
  finish.resolve({ vectors: [[1, 0, 0]], dimensions: 3, durationMs: 0 });
  await request;
  assert.equal(store.db.prepare("SELECT 1 FROM memory_vectors WHERE entry_id='parent-entry'").get(), undefined);
  assert.deepEqual(store.db.prepare("SELECT entry_id AS id,status FROM memory_vectors WHERE entry_id IN (?,?) ORDER BY entry_id").all(...split.childIds).map(row => [row.id, row.status]), [...split.childIds].sort().map(id => [id, "pending"]));
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("Schema 20 migration preserves old entries and foreign-key relationships while adding split state", async t => {
  const root = mkdtempSync(join(tmpdir(), "memory-m3-split-migration-"));
  const path = join(root, "memory.sqlite");
  let store = new ConversationService({ chatContext: async () => "test" }, path);
  const conversationId = store.create().id;
  const sourceId = await addSource(store, conversationId, "迁移前保留的有效记忆来源。 ");
  seedEntry(store, "migration-active", "迁移前有效记忆。", [sourceId]);
  seedEntry(store, "migration-merged", "迁移前合并记忆。", [sourceId]);
  store.db.prepare("UPDATE memory_entries SET status='merged',merged_into_id='migration-active' WHERE id='migration-merged'").run();
  store.close();
  store = undefined;
  let db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=OFF; DROP TRIGGER IF EXISTS memory_message_deleted; DROP TRIGGER IF EXISTS memory_message_changed; DROP TRIGGER IF EXISTS memory_provenance_changed;");
  db.exec(`CREATE TABLE memory_entries_v20(
    id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version>0), content TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','forgotten','merged','invalid')),
    origin TEXT NOT NULL DEFAULT 'reflection' CHECK(origin IN ('reflection','user_corrected')),
    user_corrected_sequence INTEGER, forgotten_by TEXT CHECK(forgotten_by IN ('model','user')),
    merged_into_id TEXT REFERENCES memory_entries_v20(id) ON DELETE SET NULL,
    source_count INTEGER NOT NULL DEFAULT 0 CHECK(source_count>=0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
    INSERT INTO memory_entries_v20 SELECT id,version,content,status,origin,user_corrected_sequence,forgotten_by,merged_into_id,source_count,created_at,updated_at FROM memory_entries;
    DROP TABLE memory_entries;
    ALTER TABLE memory_entries_v20 RENAME TO memory_entries;
    CREATE INDEX memory_entries_status ON memory_entries(status,updated_at DESC,id);
    PRAGMA user_version=20;`);
  db.close();
  db = undefined;
  t.after(() => {
    try { db?.close(); store?.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  store = new ConversationService({ chatContext: async () => "test" }, path);
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, CONTEXT_LIBRARY_SCHEMA);
  assert.deepEqual(store.db.prepare("SELECT id,version,status,merged_into_id AS mergedIntoId FROM memory_entries ORDER BY id").all()
    .map(row => [row.id, row.version, row.status, row.mergedIntoId]), [
    ["migration-active", 1, "active", null],
    ["migration-merged", 1, "merged", "migration-active"],
  ]);
  assert.match(store.db.prepare("SELECT sql FROM sqlite_master WHERE name='memory_entries'").get().sql, /'split'/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_splits").get().n, 0);
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});
