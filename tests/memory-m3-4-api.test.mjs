import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";

test("consolidation HTTP routes enforce the Memory origin policy and manage one active cycle", async t => {
  const directory = await mkdtemp(join(tmpdir(), "stardust-memory-consolidation-http-"));
  let modelCalls = 0;
  let releaseModel;
  const modelGate = new Promise(resolve => { releaseModel = resolve; });
  const model = {
    contextCompressionAvailable: () => true,
    async reflectMemory() {
      modelCalls++;
      await modelGate;
      return JSON.stringify({ operations: [] });
    },
  };
  const store = new ConversationService(model, join(directory, "memory.sqlite"));
  const extensions = new ExtensionManager(directory, model, []);
  const server = createStardustServer({
    setupService: { getInitializationState: () => ({ initialized: true }) },
    modelService: model,
    conversationService: store,
    extensionManager: extensions,
  });
  t.after(async () => {
    releaseModel();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await extensions.shutdown();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const overview = "/api/v1/memory/consolidation";
  const start = "/api/v1/memory/consolidate";
  const detail = id => `${overview}/cycles/${id}`;
  async function call(path, { method = "GET", originHeader = origin, body } = {}) {
    const headers = originHeader ? { origin: originHeader } : {};
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${origin}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  assert.equal((await call(overview, { originHeader: "https://foreign.example" })).status, 403);
  assert.equal((await call(start, { method: "POST", originHeader: null })).status, 403);
  const initial = await call(overview);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.settings.autoConsolidate, false);
  const unconfigured = await call(start, { method: "POST" });
  assert.equal(unconfigured.status, 409);
  assert.equal(unconfigured.body.error, "CONSOLIDATION_MODEL_NOT_CONFIGURED");

  const configured = await call("/api/v1/memory/settings", {
    method: "PUT",
    body: { modelId: "mock", autoReflect: false, consolidationIntervalHours: 48, consolidationBatchSize: 2 },
  });
  assert.equal(configured.status, 200);
  assert.equal(configured.body.settings.consolidationIntervalHours, 48);
  assert.equal(configured.body.settings.consolidationBatchSize, 2);
  assert.equal((await call(detail(randomUUID()))).status, 404);

  const sourceId = randomUUID();
  const memoryId = randomUUID();
  const content = "Fixture project stores its records in SQLite.";
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO messages(id,conversation_id,content,role,status,created_at,request_id)
    VALUES(?,?,?,'user','complete',?,?)`).run(sourceId, store.create().id, content, now, randomUUID());
  store.db.prepare(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
    VALUES(?,1,?,'active',1,?,?)`).run(memoryId, content, now, now);
  store.db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
    VALUES(?,1,?,'active','reflection',1,?)`).run(memoryId, content, now);
  store.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(memoryId, sourceId);

  const started = await call(start, { method: "POST" });
  assert.equal(started.status, 202);
  const { cycleId } = started.body;
  assert.match(cycleId, /^[a-f0-9-]{36}$/i);
  const duplicate = await call(start, { method: "POST" });
  if (duplicate.status === 202) assert.equal(duplicate.body.cycleId, cycleId);
  else assert.equal(duplicate.status, 409);
  assert.equal((await call(detail(cycleId))).status, 200);
  assert.equal((await call(`${detail(cycleId)}/retry`, {
    method: "POST", originHeader: "https://foreign.example",
  })).status, 403);

  releaseModel();
  let status;
  for (let attempt = 0; attempt < 100; attempt++) {
    const cycle = await call(detail(cycleId));
    assert.equal(cycle.status, 200);
    status = cycle.body.cycle.status;
    if (status === "done") break;
    await sleep(20);
  }
  assert.equal(status, "done");
  assert.equal((await call(`${detail(cycleId)}/retry`, { method: "POST" })).status, 409);
  assert.equal(modelCalls, 1);
});
