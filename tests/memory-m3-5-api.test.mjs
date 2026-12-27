import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";

test("Memory management filters effective entries and validates atomic user splits and corrections", async t => {
  const directory = await mkdtemp(join(tmpdir(), "stardust-memory-management-http-"));
  const model = { contextCompressionAvailable: () => false };
  const store = new ConversationService(model, join(directory, "memory.sqlite"));
  const extensions = new ExtensionManager(directory, model, []);
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    modelService: model,
    conversationService: store,
    extensionManager: extensions,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await extensions.shutdown();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(path, method = "GET", body, requestOrigin = origin) {
    const response = await fetch(`${origin}/api/v1/memory${path}`, {
      method,
      headers: { origin: requestOrigin, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const conversation = store.create().id;
  const source = randomUUID();
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO messages(id,conversation_id,content,role,status,created_at,request_id)
    VALUES(?,?,?,'user','complete',?,?)`).run(source, conversation, "Uses SQLite and runs locally.", now, randomUUID());
  function seed(content, kind, sourceId = source) {
    const id = randomUUID();
    store.db.prepare(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at,kind)
      VALUES(?,1,?,'active',1,?,?,?)`).run(id, content, now, now, kind);
    store.db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at,kind)
      VALUES(?,1,?,'active','reflection',1,?,?)`).run(id, content, now, kind);
    store.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(id, sourceId);
    return id;
  }
  const parent = seed("The project uses SQLite and runs locally.", "unclassified");
  const editable = seed("Another project", "unclassified");
  seed("SQLite shared documentation", "global");
  seed("SQLite backup notes", "global");
  const nonexistentEvidence = seed("SQLite invalid notes", "global");
  store.db.prepare("DELETE FROM memory_sources WHERE entry_id=?").run(nonexistentEvidence);
  assert.deepEqual((await call("")).body.activeKindCounts, { global: 2, person: 0, relationship: 0, unclassified: 2 });
  const query = "/entries?status=active&kind=global&q=sqlite&limit=1";
  const first = (await call(query)).body;
  const second = (await call(query + "&offset=1")).body;
  assert.equal(first.total, 2);
  assert.equal(second.total, 2);
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0].id, second.items[0].id);
  assert.equal((await call("/entries?status=inactive&kind=global&q=sqlite")).body.items[0].id, nonexistentEvidence);

  const parentPath = `/entries/${parent}`;
  const splitPath = `${parentPath}/split`;
  const entries = [
    { content: "The project uses SQLite.", kind: "global", subjects: [], people: [], sources: [source] },
    { content: "The project runs locally.", kind: "global", subjects: [], people: [], sources: [source] },
  ];
  assert.equal((await call(parentPath)).body.management.splitAllowed, true);
  assert.equal((await call(splitPath, "POST", { expectedVersion: 1, entries }, "https://foreign.example")).status, 403);
  assert.equal((await call(splitPath, "POST", { expectedVersion: 2, entries })).body.error, "MEMORY_VERSION_CONFLICT");
  assert.equal((await call(splitPath, "POST", { expectedVersion: 1, entries: [
    entries[0], { ...entries[1], sources: [randomUUID()] },
  ] })).status, 400);
  assert.equal((await call(splitPath, "POST", { expectedVersion: 1, entries: [
    entries[0], { ...entries[1], kind: "person", subjects: ["p_untrusted"] },
  ] })).status, 400);
  assert.equal((await call(parentPath)).body.entry.version, 1);
  const result = await call(splitPath, "POST", { expectedVersion: 1, entries });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.childIds.length, 2);
  const detail = (await call(parentPath)).body;
  assert.equal(detail.entry.status, "split");
  assert.equal(detail.splitLineage.splits[0].actor, "user");
  assert.equal(detail.splitLineage.splits[0].parentVersion, 1);
  const child = (await call(`/entries/${result.body.childIds[0]}`)).body;
  assert.equal(child.entry.kind, "global");
  assert.equal(child.splitLineage.origins[0].parentEntryId, parent);
  assert.equal(child.sources[0].id, source);

  const editPath = `/entries/${editable}`;
  const correction = { expectedVersion: 1, content: "Another project, corrected.", kind: "global", subjects: [], people: [] };
  assert.equal((await call(editPath, "PUT", { ...correction, kind: "person", subjects: ["p_untrusted"] })).status, 400);
  const corrected = await call(editPath, "PUT", correction);
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.entry.version, 2);
  assert.equal(corrected.body.entry.origin, "user_corrected");
  const history = (await call(editPath)).body;
  assert.deepEqual(history.versions.map(version => version.kind), ["global", "unclassified"]);
  assert.equal(history.management.splitAllowed, false);
  assert.equal((await call(`${editPath}/split`, "POST", { expectedVersion: 2, entries })).body.error, "USER_CORRECTION_PROTECTED");
});
