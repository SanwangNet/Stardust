import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { MemoryIndex } from "../apps/server/dist/memory-index.js";
import { validateMemorySynthesisPlan } from "../apps/server/dist/memory-plan.js";
import { memoryPersonRef, readAgentMemoryEntries, readPersonMemoryProfile } from "../apps/server/dist/memory-store.js";

const timestamp = "2026-12-26T00:00:00.000Z";
const plan = (...operations) => JSON.stringify({ operations });
const assertDiagnostic = (action, code) => assert.throws(action, error => error.diagnostic?.code === code);

function fixture(t) {
  let operations = [];
  const impressionInputs = [];
  const store = new ConversationService({
    chatContext: async () => "Test response",
    contextCompressionAvailable: () => true,
    reflectMemory: async (_model, _prompt, xml) => {
      if (xml.startsWith("<person-impression-reflection>")) {
        impressionInputs.push(xml);
        return JSON.stringify({ status: "updated", impression: "Observed maintenance work." });
      }
      if (xml.startsWith("<memory-overview-reflection>")) return JSON.stringify({ overview: "Test overview." });
      return plan(...operations);
    },
  }, ":memory:");
  store.memory.configure({ modelId: "mock", autoReflect: false });
  store.startMemory();
  t.after(() => store.close());
  async function reflect(next, expected = "done") {
    operations = next;
    const { cycleId } = store.memory.reflectNow();
    for (let i = 0; i < 400; i++) {
      const detail = store.memory.cycleDetail(cycleId);
      if (detail.cycle.status === expected) return detail;
      if (["failed", "done", "skipped"].includes(detail.cycle.status)) assert.fail(JSON.stringify(detail));
      await sleep(15);
    }
    assert.fail("Memory reflection did not finish");
  }
  return { store, reflect, impressionInputs };
}

function observe(store, sender) {
  const meta = { observedAt: timestamp, source: "test" };
  return store.people.observeSpaceMember({
    space: { providerId: "qq", accountId: "m32-bot", spaceType: "group", externalId: "m32-room", ...meta },
    identity: { identityType: "qq_group_member", scopeKind: "space", externalId: sender, displayName: "Alex", ...meta },
    membership: { displayName: "Alex", ...meta },
  }).identity;
}

function qq(store, sender, content) {
  store.recordQQ({
    channelId: "qq-bot", identityAccountId: "m32-bot", conversationType: "group", conversationId: "m32-room",
    senderId: sender, messageId: randomUUID(), timestamp, content,
  });
  return store.db.prepare("SELECT id FROM messages ORDER BY sequence DESC LIMIT 1").get().id;
}

function web(store, content) {
  const conversation = store.create();
  const id = randomUUID();
  store.db.prepare(`INSERT INTO messages(id,conversation_id,content,role,status,created_at,request_id)
    VALUES(?,?,?,'user','complete',?,?)`).run(id, conversation.id, content, timestamp, randomUUID());
  return id;
}

test("M3.2 validates kind, cardinality, identity and selected evidence independently", () => {
  const alice = randomUUID(), bob = randomUUID();
  const a = memoryPersonRef(alice), b = memoryPersonRef(bob);
  const input = {
    entries: [],
    sources: [
      { id: "a", personId: alice, personRef: a, sequence: 1 },
      { id: "b", personId: bob, personRef: b, sequence: 2 },
      { id: "web", personId: null, personRef: null, sequence: 3 },
    ],
    personIdByRef: new Map([[a, alice], [b, bob]]),
  };
  const create = fields => validateMemorySynthesisPlan(input, plan({
    type: "create", sources: ["a", "b"], content: "A memory.", ...fields,
  }))[0];
  assert.deepEqual(create({ kind: "global", people: [a] }).personIds, [alice]);
  assert.deepEqual(create({ kind: "person", subjects: [b], people: [a, b] }).personIds, [alice]);
  assert.deepEqual(create({ kind: "relationship", subjects: [a, b] }).subjectIds, [alice, bob]);
  assert.deepEqual(create({ sources: ["web"] }).subjectIds, []);
  assert.equal(create({ sources: ["web"] }).kind, "unclassified");
  assert.equal(create({ kind: "unclassified", people: [a] }).kind, "unclassified");
  for (const fields of [
    { kind: "global", subjects: [a] }, { kind: "unclassified", subjects: [a] },
    { kind: "person" }, { kind: "person", subjects: [a, b] },
    { kind: "relationship", subjects: [a] }, { kind: "relationship", subjects: [a, a] },
    { subjects: [a] }, { kind: "unknown" },
  ]) assertDiagnostic(() => create(fields), "INVALID_OPERATION_FIELDS");
  for (const fields of [
    { kind: "person", subjects: [alice] }, { kind: "person", subjects: ["Alex"] },
    { kind: "person", subjects: [b], sources: ["a"] },
    { kind: "person", subjects: [b], sources: ["web"] },
  ]) assertDiagnostic(() => create(fields), "INVALID_PERSON_REFERENCE");
});

test("M3.2 commits evidence and subjects separately and revalidates without remapping identity", async t => {
  const { store, reflect, impressionInputs } = fixture(t);
  const reporter = observe(store, "reporter");
  const subject = observe(store, "subject");
  const a = memoryPersonRef(reporter.personId), b = memoryPersonRef(subject.personId);
  const report = qq(store, "reporter", "Alex repairs the cooling pipe.");
  const confirmation = qq(store, "subject", "I repaired the cooling pipe.");
  const unbound = web(store, "My name is Alex and I collect model trains.");
  const creation = (content, sources, extra) => ({ type: "create", kind: "unclassified", subjects: [], content, sources, ...extra });
  await reflect([creation("Collects model trains.", [unbound], { kind: "person", subjects: [b] })], "failed");
  assert.equal(readAgentMemoryEntries(store.db).length, 0);
  await reflect([
    creation("Alex repairs the cooling pipe.", [report, confirmation], { kind: "person", subjects: [b], people: [a] }),
    creation("The cooling station uses a closed loop.", [report], { kind: "global", people: [a] }),
    creation("The two members inspected the station together.", [report, confirmation], { kind: "relationship", subjects: [a, b] }),
    creation("Collects model trains.", [unbound]),
  ]);
  const entries = readAgentMemoryEntries(store.db);
  const personal = entries.find(entry => entry.kind === "person");
  const relationship = entries.find(entry => entry.kind === "relationship");
  const global = entries.find(entry => entry.kind === "global");
  const legacy = entries.find(entry => entry.kind === "unclassified");
  assert.deepEqual(personal.personIds, [reporter.personId]);
  assert.deepEqual(personal.subjectIds, [subject.personId]);
  assert.deepEqual(legacy.subjectIds, []);
  const reporterProfile = readPersonMemoryProfile(store.db, reporter.personId);
  const subjectProfile = readPersonMemoryProfile(store.db, subject.personId);
  assert.deepEqual(reporterProfile.memories.map(entry => entry.id), [relationship.id]);
  assert.deepEqual(reporterProfile.relatedMemories.map(entry => [entry.id, entry.kind]), [[global.id, "global"]]);
  assert.deepEqual(new Set(subjectProfile.memories.map(entry => entry.id)), new Set([personal.id, relationship.id]));
  assert.deepEqual(subjectProfile.relatedMemories, []);
  assert.equal(impressionInputs.length, 2);
  assert.ok(impressionInputs.every(xml => !xml.includes(global.content) && !xml.includes(legacy.content)));
  assert.equal(impressionInputs.filter(xml => xml.includes(personal.content)).length, 1);
  const topical = await store.testMemoryRetrieval({ query: "model trains", forceRetrieval: true, useEmbedding: false });
  assert.ok(topical.selectedMemoryIds.includes(legacy.id));
  qq(store, "subject", "The pipe repair is finished.");
  await reflect([{ type: "update", target: personal.id, version: 1, content: "The cooling pipe has been repaired." }]);
  const changed = store.memory.entryDetail(personal.id);
  assert.deepEqual(changed.versions.map(version => [version.version, version.kind, version.subjects.map(person => person.personId)]),
    [[2, "person", [subject.personId]], [1, "person", [subject.personId]]]);
  store.people.editPerson(subject.personId, store.people.getPerson(subject.personId).version, "Station maintainer", null);
  assert.equal(store.memory.entryDetail(personal.id).entry.subjects[0].displayName, "Station maintainer");
  const { linkVersion } = store.people.managementIdentity(subject.id);
  store.people.reassignIdentity(subject.id, reporter.personId, linkVersion, "Test identity reassignment");
  assert.deepEqual(readAgentMemoryEntries(store.db).map(entry => entry.id).sort(), [global.id, legacy.id].sort());
  assert.equal(readPersonMemoryProfile(store.db, subject.personId).impression.status, "stale");
  assert.equal(store.memory.entryDetail(personal.id).entry.status, "invalid");
  assert.equal(store.memory.entryDetail(personal.id).versions[0].subjects[0].personId, subject.personId);
});

test("M3.2 mixed split, explicit reclassification and merge preserve versions and protections", async t => {
  const { store, reflect } = fixture(t);
  const owner = observe(store, "owner");
  const outside = observe(store, "outside");
  const person = memoryPersonRef(owner.personId);
  const source = qq(store, "owner", "I maintain the cooling pipe. The station uses a closed loop.");
  const other = qq(store, "outside", "I maintain the imaging equipment.");
  await reflect([
    { type: "create", kind: "unclassified", subjects: [], content: "Cooling pipe maintenance and station circulation.", sources: [source] },
    { type: "create", kind: "unclassified", subjects: [], content: "Imaging equipment maintenance.", sources: [other] },
  ]);
  const parent = readAgentMemoryEntries(store.db).find(entry => entry.content.startsWith("Cooling pipe"));
  assert.deepEqual(parent.personIds, []);
  const children = [
    { content: `[[person:${person}]] maintains the cooling pipe.`, sources: [source], kind: "person", subjects: [person] },
    { content: "The station uses a closed loop.", sources: [source], kind: "global" },
  ];
  assertDiagnostic(() => store.memory.splitEntry(parent.id, 1, [
    { ...children[0], subjects: [memoryPersonRef(outside.personId)] }, children[1],
  ]), "INVALID_PERSON_REFERENCE");
  const { childIds } = store.memory.splitEntry(parent.id, 1, children);
  const [personal, global] = childIds;
  assert.equal(store.memory.entryDetail(personal).entry.kind, "person");
  assert.equal(store.memory.entryDetail(global).entry.kind, "global");
  const targets = childIds.map(id => ({ id, version: 1 }));
  qq(store, "owner", "More details about station maintenance.");
  const result = { type: "merge", targets, content: `[[person:${person}]] maintains the station circulation pipes.` };
  await reflect([result], "failed");
  await reflect([{ ...result, kind: "person", subjects: [person] }]);
  const merged = store.memory.entryDetail(global);
  assert.equal(merged.entry.mergedIntoId, personal);
  assert.equal(merged.versions[0].kind, "global");
  assert.equal(merged.splitLineage.origins[0].parentEntryId, parent.id);
  assert.equal(store.memory.entryDetail(personal).entry.version, 2);
  qq(store, "owner", "Inspect the station pipes regularly.");
  await reflect([{ type: "update", target: personal, version: 2, kind: "global", content: "The station pipes require regular inspection." }]);
  assert.deepEqual(store.memory.entryDetail(personal).versions.map(version => version.kind), ["global", "person", "person"]);
  store.memory.correctEntry(personal, { expectedVersion: 3, content: "Confirmed station inspection standard." });
  assertDiagnostic(() => store.memory.splitEntry(personal, 4, children), "USER_CORRECTION_PROTECTED");
  store.memory.forgetEntry(parent.id, { expectedVersion: 2 });
  assert.equal(store.memory.entryDetail(personal).entry.status, "forgotten");
  assert.equal(store.memory.entryDetail(personal).splitLineage.origins[0].parentEntryId, parent.id);
  const replay = qq(store, "owner", "Confirmed station inspection standard.");
  await reflect([{ type: "create", kind: "person", subjects: [person], content: "Confirmed station inspection standard.", sources: [replay] }], "failed");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("M3.2 classification-only update rejects a late vector from the preceding version", async t => {
  const { store, reflect } = fixture(t);
  const person = observe(store, "operator");
  const source = qq(store, "operator", "I am responsible for nightly station logs.");
  const content = "Responsible for the nightly station logs.";
  await reflect([{ type: "create", kind: "unclassified", subjects: [], content, sources: [source] }]);
  const [entry] = readAgentMemoryEntries(store.db);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const index = new MemoryIndex(store.db, {
    getEmbeddingProfile: () => ({ identity: "m32-mock", providerId: "mock", modelId: "mock", dimensions: 1, batchSize: 1 }),
    async embed() { started.resolve(); return finish.promise; },
  });
  const pending = index.runOnce();
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail("Expected a pending embedding request"))]);
    qq(store, "operator", "Confirmed responsibility for the logs.");
    await reflect([{
      type: "update", target: entry.id, version: 1, content, kind: "person", subjects: [memoryPersonRef(person.personId)],
    }]);
  } finally {
    finish.resolve({ vectors: [[1]], dimensions: 1, durationMs: 0 });
    await pending;
  }
  const row = store.db.prepare("SELECT entry_version,status,vector FROM memory_vectors WHERE entry_id=?").get(entry.id);
  assert.deepEqual({ ...row }, { entry_version: 2, status: "pending", vector: null });
  const [after] = readAgentMemoryEntries(store.db);
  assert.equal(after.content, content);
  assert.deepEqual(after.subjectIds, [person.personId]);
});

test("M3.2 person merge, identity detach and person split invalidate affected subjects", async t => {
  const { store, reflect } = fixture(t);
  const merged = observe(store, "merged-owner");
  const target = observe(store, "surviving-owner");
  const detached = observe(store, "detached-owner");
  const split = observe(store, "split-owner");
  const detachedLink = store.people.managementIdentity(detached.id);
  const detachedOwner = store.people.createPerson({ displayName: "Confirmed owner" });
  store.people.reassignIdentity(detached.id, detachedOwner.id, detachedLink.linkVersion, "Confirm owner");
  const cases = [
    { personId: merged.personId, sender: "merged-owner", content: "Oversees pump inspections." },
    { personId: target.personId, sender: "surviving-owner", content: "Maintains station logs." },
    { personId: detachedOwner.id, sender: "detached-owner", content: "Calibrates the imaging equipment." },
    { personId: split.personId, sender: "split-owner", content: "Approves spare part inventory." },
  ];
  await reflect(cases.map(({ personId, sender, content }) => ({
    type: "create", kind: "person", subjects: [memoryPersonRef(personId)], content, sources: [qq(store, sender, content)],
  })));
  const entries = new Map(readAgentMemoryEntries(store.db).map(entry => [entry.subjectIds[0], entry.id]));
  const options = { nameChoice: "target", noteChoice: "target" };
  const merge = store.people.previewMerge(merged.personId, target.personId, options);
  store.people.mergePeople(merged.personId, target.personId, options, merge.fingerprint, "Test merge");
  const { linkVersion } = store.people.managementIdentity(detached.id);
  store.people.detachIdentity(detached.id, linkVersion, "Test detach");
  const preview = store.people.previewSplit(split.personId, null, [split.id]);
  store.people.splitPeople(split.personId, null, [split.id], preview.fingerprint, "Test split");
  assert.deepEqual(readAgentMemoryEntries(store.db).map(entry => entry.id), [entries.get(target.personId)]);
  for (const personId of [merged.personId, detachedOwner.id, split.personId]) {
    const detail = store.memory.entryDetail(entries.get(personId));
    assert.equal(detail.entry.status, "invalid");
    assert.deepEqual(detail.versions[0].subjects.map(person => person.personId), [personId]);
    assert.equal(store.db.prepare("SELECT 1 FROM memory_vectors WHERE entry_id=?").get(detail.entry.id), undefined);
  }
});

test("M3.2 migrates an on-disk Schema 21 database without rewriting history or vectors", async t => {
  const root = await mkdtemp(join(tmpdir(), "memory-m32-schema-"));
  const path = join(root, "data.sqlite");
  const open = () => new ConversationService({ chatContext: async () => "Test" }, path);
  let service = open();
  t.after(async () => {
    service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const person = observe(service, "legacy");
  const source = qq(service, "legacy", "Existing station material.");
  service.db.exec(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
    VALUES('legacy',1,'Existing station material.','active',1,'${timestamp}','${timestamp}');
    INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
    VALUES('legacy',1,'Existing station material.','active','reflection',1,'${timestamp}');`);
  service.db.prepare("INSERT INTO memory_sources VALUES('legacy',1,?)").run(source);
  service.db.prepare("INSERT INTO memory_entry_people VALUES('legacy',1,?)").run(person.personId);
  service.db.exec(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
    VALUES('parent',1,'Station materials and closing rules.','active',1,'${timestamp}','${timestamp}');
    INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
    VALUES('parent',1,'Station materials and closing rules.','active','reflection',1,'${timestamp}');`);
  service.db.prepare("INSERT INTO memory_sources VALUES('parent',1,?)").run(source);
  const { childIds } = service.memory.splitEntry("parent", 1, [
    { content: "Station structural materials.", sources: [source] },
    { content: "Station closing rules.", sources: [source] },
  ]);
  service.db.prepare(`INSERT INTO memory_person_impressions(person_id,content,status,needs_refresh,updated_at)
    VALUES(?,'Old impression','active',0,?)`).run(person.personId, timestamp);
  service.db.exec(`UPDATE memory_vectors SET status='ready',config_key='test',provider_id='test',model_id='test',
    text_spec=1,dimensions=1,text_fingerprint=printf('%064d',1),vector=x'0000803f' WHERE entry_id='legacy'`);
  const before = service.db.prepare("SELECT * FROM memory_vectors ORDER BY entry_id").all();
  assert.equal(before.find(row => row.entry_id === "legacy").status, "ready");
  service.close();
  service = undefined;
  const old = new DatabaseSync(path);
  try {
    old.exec(`DROP TRIGGER memory_message_deleted; DROP TRIGGER memory_message_changed; DROP TRIGGER memory_provenance_changed;
      DROP TABLE memory_entry_subjects; ALTER TABLE memory_person_impressions DROP COLUMN legacy_content;
      ALTER TABLE memory_person_impressions DROP COLUMN legacy_updated_at; ALTER TABLE memory_entries DROP COLUMN kind;
      ALTER TABLE memory_versions DROP COLUMN kind; PRAGMA user_version=21`);
  } finally { old.close(); }
  service = open();
  assert.equal(service.db.prepare("PRAGMA user_version").get().user_version, 23);
  assert.deepEqual(service.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(service.db.prepare("SELECT * FROM memory_vectors ORDER BY entry_id").all(), before);
  const detail = service.memory.entryDetail("legacy");
  assert.equal(detail.entry.kind, "unclassified");
  assert.deepEqual(detail.versions.map(version => [version.version, version.kind, version.subjects, version.content]),
    [[1, "unclassified", [], "Existing station material."]]);
  assert.equal(detail.entry.people[0].personId, person.personId);
  assert.equal(detail.sources[0].id, source);
  const parent = service.memory.entryDetail("parent");
  assert.equal(parent.entry.status, "split");
  assert.deepEqual(parent.versions.map(version => [version.version, version.content, version.kind]),
    [[2, "Station materials and closing rules.", "unclassified"], [1, "Station materials and closing rules.", "unclassified"]]);
  assert.equal(service.memory.entryDetail(childIds[0]).splitLineage.origins[0].parentEntryId, "parent");
  assert.deepEqual(readPersonMemoryProfile(service.db, person.personId).memories, []);
  assert.deepEqual(readPersonMemoryProfile(service.db, person.personId).relatedMemories.map(entry => [entry.id, entry.kind]),
    [["legacy", "unclassified"]]);
  assert.deepEqual(readPersonMemoryProfile(service.db, person.personId).legacyImpression,
    { content: "Old impression", updatedAt: timestamp });
  assert.deepEqual({ ...service.db.prepare("SELECT content,status,needs_refresh FROM memory_person_impressions").get() },
    { content: "Old impression", status: "stale", needs_refresh: 1 });
  service.close();
  service = undefined;
  service = open();
  assert.deepEqual(service.db.prepare("SELECT * FROM memory_vectors ORDER BY entry_id").all(), before);
});
