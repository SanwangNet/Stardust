import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { get } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ConversationService } from "./fixtures/legacy-context.mjs";
import { WEB_CONTEXT_OWNER } from "../apps/server/dist/global-context.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ModelService } from "../apps/server/dist/model.js";

async function until(fn) {
  for (let i = 0; i < 400; i++) { const result = await fn(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("worker timed out");
}
function tempStore(model) {
  const root = mkdtempSync(join(tmpdir(), "stardust-global-"));
  const path = join(root, "conversation.sqlite");
  const store = new ConversationService(model, path);
  return { root, path, store, dispose() { try { store.close(); } finally { rmSync(root, { recursive: true, force: true }); } } };
}

test("synthesis uses the configured model, bounded output and private logs", async () => {
  let body; const logs = [];
  const config = { loadConfig: () => ({ model: { baseUrl: "https://example.test/v1", modelId: "test", timeoutMs: 1000, stream: false } }) };
  const secrets = { getKey: () => ({ key: "private-key", fileKey: "" }) };
  const model = new ModelService(config, secrets, async (_url, request) => {
    body = JSON.parse(request.body);
    return Response.json({ choices: [{ message: { content: '{"updates":[]}' } }] });
  }, { write: (...entry) => logs.push(entry) });
  assert.equal(await model.synthesizeGlobalContext("system instruction", "private conversation"), '{"updates":[]}');
  assert.equal(body.model, "test"); assert.equal(body.max_tokens, 2000); assert.equal(body.stream, false);
  assert.deepEqual(body.messages, [{ role: "system", content: "system instruction" }, { role: "user", content: "private conversation" }]);
  assert.doesNotMatch(JSON.stringify(logs), /private conversation|private-key/);
});

test("version 1 database migrates without deleting conversation records", () => {
  const root = mkdtempSync(join(tmpdir(), "stardust-global-migration-")); const path = join(root, "conversation.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, request_id TEXT NOT NULL, UNIQUE(conversation_id, request_id, role));
    INSERT INTO conversations VALUES ('old', '旧会话', 'web', '2020', '2020'); PRAGMA user_version = 1;`);
  db.close();
  const store = new ConversationService({ chatContext: async () => "答复" }, path);
  try { assert.equal(store.get("old").title, "旧会话"); assert.deepEqual(store.globalContext.entries(WEB_CONTEXT_OWNER), []); }
  finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("context API needs no login and enforces local same-origin access", async () => {
  const model = { chatContext: async () => "答复" };
  const f = tempStore(model);
  const server = createStardustServer({ setupService: { getInitializationState: () => ({ initialized: true }) }, extensionManager: { restore: async () => {}, shutdown: async () => {}, availableTools: () => [] }, modelService: model, conversationService: f.store });
  try {
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const conversation=f.store.create();await f.store.submit(conversation.id,randomUUID(),"待清空的上下文");
    const target=`/api/v1/context/conversations/${conversation.id}`;
    const result = await fetch(origin + "/api/v1/context");
    assert.equal(result.status, 200);
    assert.ok((await result.json()).scopes.some(scope=>scope.conversations.some(item=>item.id===conversation.id)));
    assert.equal((await fetch(origin + "/api/v1/context", { headers: { origin: "https://evil.test" } })).status, 403);
    const spoofedHostStatus = await new Promise((resolve, reject) => {
      get(origin + "/api/v1/context", { headers: { host: "attacker.example" } }, (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject);
    });
    assert.equal(spoofedHostStatus, 403);
    assert.equal((await fetch(origin + target, { method: "DELETE", headers: { origin: "https://evil.test" } })).status, 403);
    assert.equal((await fetch(origin + target, { method: "DELETE" })).status, 403);
    assert.equal(f.store.library.records(conversation.id).length,2);
    assert.equal((await fetch(origin + target, { method: "DELETE", headers: { origin } })).status, 200);
    assert.equal(f.store.library.records(conversation.id).length,0);assert.equal(f.store.messages(conversation.id).length,2);
  } finally { if (server.listening) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } rmSync(f.root, { recursive: true, force: true }); }
});
