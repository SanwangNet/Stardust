import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { LogService } from "../apps/server/dist/logger.js";
import { MemoryIndex } from "../apps/server/dist/memory-index.js";
import { memoryExactMatchBonus, memoryLexemes, memoryLexicalScore } from "../apps/server/dist/memory-lexical.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import { ModelService } from "../apps/server/dist/model.js";
import { SetupService } from "../apps/server/dist/setup.js";

const TIMESTAMP = "2026-12-03T06:00:00.000Z";

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  });
  return dir;
}

function make1024Vector(topic) {
  const vec = new Array(1024).fill(0);
  if (topic === "cat") vec[0] = 1;
  else if (topic === "stardust") vec[1] = 1;
  else vec[2] = 1;
  return vec;
}

function seedMemoryEntry(db, conversationId, content, { id = randomUUID(), personId = null } = {}) {
  const messageId = randomUUID();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO messages(id, conversation_id, role, content, created_at, status, request_id)
       VALUES(?, ?, 'user', ?, ?, 'complete', ?)`,
    ).run(messageId, conversationId, content, TIMESTAMP, randomUUID());
    db.prepare(
      `INSERT INTO memory_entries(id, version, content, status, source_count, created_at, updated_at)
       VALUES(?, 1, ?, 'active', 1, ?, ?)`,
    ).run(id, content, TIMESTAMP, TIMESTAMP);
    db.prepare(
      `INSERT INTO memory_versions(entry_id, version, content, status, actor, source_count, created_at)
       VALUES(?, 1, ?, 'active', 'reflection', 1, ?)`,
    ).run(id, content, TIMESTAMP);
    db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, 1, ?)").run(id, messageId);
    if (personId) {
      db.prepare("INSERT INTO memory_entry_people(entry_id, version, person_id) VALUES(?, 1, ?)").run(id, personId);
    }
    db.exec("COMMIT");
    return { id, messageId };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

test("Chinese single-character and multi-term lexical retrieval recalls exact facts without stop-char false positives, including when Embedding is unavailable and during reflection candidate selection", async t => {
  // Direct unit checks on memoryLexemes / memoryLexicalScore / memoryExactMatchBonus
  const catFactQuotes = "用户有一只名叫“小白”的猫。";
  const catFactPlain = "用户有一只名叫小白的猫";
  assert.ok(memoryLexemes("猫").has("猫"));
  assert.ok(memoryLexicalScore(memoryLexemes("猫"), catFactQuotes) > 0);
  assert.ok(memoryLexicalScore(memoryLexemes("猫"), catFactPlain) > 0);
  assert.ok(memoryExactMatchBonus("猫", catFactQuotes) > 0);
  assert.ok(memoryExactMatchBonus("小白", catFactQuotes) > memoryExactMatchBonus("猫", catFactQuotes));
  // Pure stop-char bigrams/queries ("有一", "一只", "的") must not score positive against unrelated sentences
  assert.equal(memoryLexicalScore(memoryLexemes("的"), "这是一只普通的陶瓷杯子。"), 0);
  assert.equal(memoryLexicalScore(memoryLexemes("有一只"), "用户家里有一把木头椅子。"), 0);
  assert.equal(memoryLexicalScore(memoryLexemes("猫"), "用户家里有一把木头椅子。"), 0);

  // Full retrieval test when Embedding is unavailable (not configured / unauthorized / failing)
  const dir = makeTempDir(t, "stardust-m2-lexical-");
  const config = createConfigStore(dir);
  const secrets = createSecretStore(dir, {});
  const model = new ModelService(
    config,
    secrets,
    async () => new Response("embedding offline", { status: 503 }),
    new LogService(50, () => {}),
  );
  const reflectionInputs = [];
  const store = new ConversationService(
    {
      getConfig: () => ({ baseUrl: "https://mock.invalid/v1", modelId: "mock-chat", keyConfigured: true }),
      getEmbeddingProfile: () => model.getEmbeddingProfile(),
      getEmbeddingConfigState: () => model.getEmbeddingConfigState(),
      sanitizeEmbeddingText: text => model.sanitizeEmbeddingText(text),
      embed: (...args) => model.embed(...args),
      async reflectMemory(_modelId, _prompt, input) {
        if (input.includes("<memory-overview-reflection>")) {
          return JSON.stringify({ overview: "测试概览。" });
        }
        if (input.includes("<person-impression-reflection")) {
          return JSON.stringify({ status: "insufficient_evidence" });
        }
        reflectionInputs.push(input);
        const newHistory = /<new-history>([\s\S]*?)<\/new-history>/.exec(input)?.[1] ?? "";
        const ids = [...newHistory.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
        return JSON.stringify({ operations: ids.length ? [{ type: "omit", sources: ids }] : [] });
      },
    },
    join(dir, "lexical.sqlite"),
  );
  t.after(() => store.close());

  const conv = store.create("中文检索测试");
  const catQuoted = seedMemoryEntry(store.db, conv.id, catFactQuotes);
  const catPlain = seedMemoryEntry(store.db, conv.id, catFactPlain);
  const stardustMem = seedMemoryEntry(store.db, conv.id, "正在持续优化 Stardust 的长期记忆与上下文系统。" + "补充技术细节。".repeat(30));
  const noise1 = seedMemoryEntry(store.db, conv.id, "用户今天有一点空闲去公园散步。" + "晴朗天气记录。".repeat(45));
  const noise2 = seedMemoryEntry(store.db, conv.id, "书桌上放着一只白色的陶瓷水杯。" + "日常物品记录。".repeat(45));
  store.memory.configure({ loadBudgetBytes: 512, semanticEnabled: true });

  // 1) "猫" -> recalls cat memories, does NOT recall unrelated memories even with "有一"/"一只"
  const byCat = await store.testMemoryRetrieval({ query: "猫", forceRetrieval: true, useEmbedding: true });
  assert.equal(byCat.summary.strategy, "fallback");
  assert.equal(byCat.summary.embeddingCalled, false);
  assert.equal(byCat.summary.fallbackReason, "model_not_configured");
  const catIds = byCat.candidates.map(c => c.id);
  assert.ok(catIds.includes(catQuoted.id));
  assert.ok(catIds.includes(catPlain.id));
  assert.ok(!catIds.includes(noise1.id));
  assert.ok(!catIds.includes(noise2.id));

  // 2) "小白" -> recalls cat memories, does NOT recall unrelated "白色的"
  const byName = await store.testMemoryRetrieval({ query: "小白", forceRetrieval: true, useEmbedding: false });
  const nameIds = byName.candidates.map(c => c.id);
  assert.ok(nameIds.includes(catQuoted.id));
  assert.ok(nameIds.includes(catPlain.id));
  assert.ok(!nameIds.includes(noise1.id));
  assert.ok(!nameIds.includes(noise2.id));

  // 3) "Stardust" -> recalls Stardust memory without recalling noise
  const byStardust = await store.testMemoryRetrieval({ query: "Stardust", forceRetrieval: true, useEmbedding: true });
  assert.deepEqual(byStardust.candidates.map(c => c.id), [stardustMem.id]);

  // 4) Reflection candidate selection (memoryLexicalScore in MemoryCoordinator.buildSynthesisInput):
  // Advance cursor past already-reflected seeded messages, then give a tight reflectionCandidateBudgetBytes so only 1 candidate fits.
  const seededMaxSeq = store.db.prepare("SELECT max(sequence) AS seq FROM messages").get().seq;
  store.db.prepare("UPDATE memory_state SET last_processed_sequence = ? WHERE id = 1").run(seededMaxSeq);
  store.recordQQ({
    channelId: "qq-bot",
    identityAccountId: "bot-1",
    conversationType: "private",
    conversationId: "u-1",
    senderId: "u-1",
    messageId: randomUUID(),
    timestamp: new Date().toISOString(),
    content: "家里的猫今天特别粘人。",
  });
  store.memory.configure({
    modelId: "mock-reflect",
    autoReflect: false,
    reflectionCandidateBudgetBytes: 225,
  });
  store.memory.start();
  const { cycleId } = store.memory.reflectNow();
  for (let i = 0; i < 60; i++) {
    const detail = store.memory.cycleDetail(cycleId);
    if (detail.cycle.status === "done" || detail.cycle.status === "skipped") break;
    await wait(20);
  }
  assert.equal(reflectionInputs.length, 1);
  const existingMemoriesXml = /<existing-memories>([\s\S]*?)<\/existing-memories>/.exec(reflectionInputs[0])?.[1] ?? "";
  assert.match(existingMemoriesXml, /名叫“?小白”?的猫/);
  assert.doesNotMatch(existingMemoriesXml, /陶瓷水杯/);
});

test("Cloudflare Workers AI (@cf/baai/bge-m3) OpenAI-compatible lifecycle: Schema 18->19 upgrade, deploy-then-configure, authorization wakeup, in-flight fallback, dimension error & credential recovery without secret leaks", async t => {
  const dir = makeTempDir(t, "stardust-m2-cf-bge-");
  const dbPath = join(dir, "conversations.sqlite");
  const cfBaseUrl = "https://api.cloudflare.com/client/v4/accounts/cf-acct-fixture/ai/v1";
  const secretApiKey = "sk-cf-super-secret-token-9876543210";

  // Step A: Build a real Schema 18 database on disk with existing memories before M2 upgrade
  {
    const bootstrap = new ConversationService({ chatContext: async () => "ok" }, dbPath);
    const conv = bootstrap.create("历史会话");
    seedMemoryEntry(bootstrap.db, conv.id, "用户有一只名叫“小白”的猫。", { id: "mem-cat" });
    seedMemoryEntry(bootstrap.db, conv.id, "Stardust 支持本地可追溯的长期记忆系统。" + "架构说明。".repeat(35), { id: "mem-stardust" });
    bootstrap.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      DROP TRIGGER IF EXISTS memory_vector_entry_insert;
      DROP TRIGGER IF EXISTS memory_vector_entry_change;
      DROP TABLE IF EXISTS memory_vectors;
      DROP TABLE IF EXISTS memory_vector_state;
      PRAGMA user_version = 18;
    `);
    assert.equal(rawDb.prepare("PRAGMA user_version").get().user_version, 18);
    migrateContextLibrary(rawDb);
    assert.equal(rawDb.prepare("PRAGMA user_version").get().user_version, 23);
    rawDb.close();
  }

  // Step B: Start server after migration to the current schema, before configuring Embedding Provider.
  const config = createConfigStore(dir);
  const setup = new SetupService(config);
  await setup.completeInitialization({});
  const logEntries = [];
  const logs = new LogService(200, entry => logEntries.push(entry));
  const secrets = createSecretStore(dir, {});

  const embedRequests = [];
  let mode = "ok";
  let holdBatchGate = null;

  const model = new ModelService(
    config,
    secrets,
    async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/embeddings")) {
        const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? "";
        const body = JSON.parse(String(init?.body ?? "{}"));
        embedRequests.push({ url: urlStr, auth, body });

        if (holdBatchGate) await holdBatchGate.promise;

        // Cloudflare @cf/baai/bge-m3 rejects explicit matryoshka `dimensions` parameter with HTTP 400
        if ("dimensions" in body) {
          return new Response(
            JSON.stringify({
              result: null,
              success: false,
              errors: [
                {
                  code: 5006,
                  message: `Model @cf/baai/bge-m3 does not support matryoshka representation; auth=${secretApiKey}`,
                },
              ],
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }

        if (mode === "cf_auth_error") {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 10000, message: `Authentication error for Bearer ${secretApiKey}` }],
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }

        if (mode === "cf_200_envelope_error") {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 7000, message: "No route for that URI" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (mode === "omit_index") {
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          return Response.json({
            object: "list",
            data: inputs.map(text => ({
              object: "embedding",
              embedding: make1024Vector(text.includes("猫") || text.includes("宠物") ? "cat" : "stardust"),
            })),
            model: "@cf/baai/bge-m3",
          });
        }

        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        // Return reversed order with explicit `index` to verify index restoration alongside realistic 1024-d Cloudflare payload
        const data = inputs
          .map((text, index) => ({
            object: "embedding",
            index,
            embedding: make1024Vector(text.includes("猫") || text.includes("宠物") ? "cat" : "stardust"),
          }))
          .reverse();
        return Response.json({
          object: "list",
          data,
          model: "@cf/baai/bge-m3",
          usage: { prompt_tokens: 24, total_tokens: 24 },
        });
      }
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    },
    logs,
  );

  const extensions = new ExtensionManager(dir, model, [], logs);
  const store = new ConversationService(model, dbPath);
  store.memory.configure({ loadBudgetBytes: 512, semanticEnabled: true, minimumSimilarity: 0.5 });
  const server = createStardustServer({
    setupService: setup,
    extensionManager: extensions,
    modelService: model,
    logService: logs,
    conversationService: store,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await extensions.shutdown();
    try {
      store.close();
    } catch {}
  });

  // 1) Before configuring Embedding Provider: availability is model_not_configured
  let status = store.memoryIndex.status();
  assert.equal(status.enabled, false);
  assert.equal(status.availability.code, "model_not_configured");
  assert.equal(embedRequests.length, 0);

  // 2) Configure Cloudflare Workers AI Provider WITHOUT checking `enabled` yet: availability is provider_unauthorized
  const saveDisabledRes = await fetch(`${origin}/api/v1/model/embedding/config`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false,
      providerId: "custom",
      baseUrl: cfBaseUrl,
      modelId: "@cf/baai/bge-m3",
      timeoutMs: 8000,
      batchSize: 16,
      dimensions: null,
      keyAction: "set",
      apiKey: secretApiKey,
    }),
  });
  assert.equal(saveDisabledRes.status, 200);
  status = store.memoryIndex.status();
  assert.equal(status.availability.code, "provider_unauthorized");
  assert.equal(status.availability.providerState, "disabled");

  const unauthSearch = await store.testMemoryRetrieval({ query: "猫", forceRetrieval: true, useEmbedding: true });
  assert.equal(unauthSearch.summary.fallbackReason, "provider_unauthorized");
  assert.ok(unauthSearch.candidates.some(c => c.id === "mem-cat"), "lexical fallback must still recall 猫");

  // Connection test works with fixed probe text via HTTP endpoint without indexing user memories
  const probeRes = await fetch(`${origin}/api/v1/model/embedding/test`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(probeRes.status, 200);
  const probe = await probeRes.json();
  assert.equal(probe.dimensions, 1024);
  assert.equal(embedRequests.length, 1);
  assert.equal(embedRequests[0].body.input, "Stardust embedding connection check.");
  assert.equal("dimensions" in embedRequests[0].body, false);

  // 3) Simulate accidental explicit `dimensions: 512` with `enabled: true` -> structured 400 diagnostic + zero secret leakage
  const saveBadDimRes = await fetch(`${origin}/api/v1/model/embedding/config`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      providerId: "custom",
      baseUrl: cfBaseUrl,
      modelId: "@cf/baai/bge-m3",
      timeoutMs: 8000,
      batchSize: 16,
      dimensions: 512,
      keyAction: "keep",
    }),
  });
  assert.equal(saveBadDimRes.status, 200);
  for (let i = 0; i < 60 && store.memoryIndex.status().lastDiagnostic === null; i++) await wait(25);

  status = store.memoryIndex.status();
  assert.equal(status.availability.code, "index_build_failed");
  assert.equal(status.lastDiagnostic?.stage, "background_index");
  assert.equal(status.lastDiagnostic?.category, "UPSTREAM_BAD_REQUEST");
  assert.equal(status.lastDiagnostic?.httpStatus, 400);
  assert.equal(status.lastDiagnostic?.providerCode, "5006");
  assert.match(status.lastDiagnostic?.providerMessage ?? "", /does not support matryoshka representation/);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(secretApiKey));

  // 4) Simulate Cloudflare numeric 401 error on corrected `dimensions: null`, then fix credentials and verify immediate recovery (clearing backoff!)
  mode = "cf_auth_error";
  await fetch(`${origin}/api/v1/model/embedding/config`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      providerId: "custom",
      baseUrl: cfBaseUrl,
      modelId: "@cf/baai/bge-m3",
      timeoutMs: 8000,
      batchSize: 16,
      dimensions: null,
      keyAction: "keep",
    }),
  });
  for (let i = 0; i < 60 && store.memoryIndex.status().lastDiagnostic?.httpStatus !== 401; i++) await wait(25);
  status = store.memoryIndex.status();
  assert.equal(status.availability.code, "index_build_failed");
  assert.equal(status.lastDiagnostic?.category, "AUTH_FAILED");
  assert.equal(status.lastDiagnostic?.httpStatus, 401);
  assert.equal(status.lastDiagnostic?.providerCode, "10000");
  assert.ok((status.retryAt ?? 0) > Date.now() + 2_500, "401 sets a multi-second retry backoff");
  assert.doesNotMatch(JSON.stringify(status), new RegExp(secretApiKey));

  // Hold the next batch in flight so we can observe `building_empty` fallback retrieval mid-build!
  let enteredBatch;
  const batchStarted = new Promise(resolve => {
    enteredBatch = resolve;
  });
  let releaseBatch;
  holdBatchGate = {
    promise: new Promise(resolve => {
      releaseBatch = resolve;
      enteredBatch();
    }),
  };
  mode = "ok";

  // Saving credentials on the SAME configKey must clear retryAt and wake indexing immediately without waiting 5 minutes!
  await fetch(`${origin}/api/v1/model/embedding/config`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      providerId: "custom",
      baseUrl: cfBaseUrl,
      modelId: "@cf/baai/bge-m3",
      timeoutMs: 8000,
      batchSize: 16,
      dimensions: null,
      keyAction: "set",
      apiKey: secretApiKey,
    }),
  });
  await batchStarted;

  // During in-flight initial backfill: availability is `building_empty`, fallback retrieval reports `building_empty` and still recalls "猫"!
  const midBuild = await store.testMemoryRetrieval({ query: "猫", forceRetrieval: true, useEmbedding: false });
  assert.equal(midBuild.summary.indexAvailability?.code, "building_empty");
  assert.ok(midBuild.candidates.some(c => c.id === "mem-cat"));

  holdBatchGate = null;
  releaseBatch();

  for (let i = 0; i < 60 && store.memoryIndex.status().state !== "ready"; i++) await wait(25);
  status = store.memoryIndex.status();
  assert.equal(status.state, "ready");
  assert.equal(status.availability.code, "ready");
  assert.equal(status.availability.searchable, true);
  assert.equal(status.indexed, 2);
  assert.equal(status.dimensions, 1024);

  // Float32 vector verification in SQLite
  const vecRow = store.db.prepare("SELECT dimensions, vector FROM memory_vectors WHERE entry_id = 'mem-cat' AND status = 'ready'").get();
  assert.equal(vecRow.dimensions, 1024);
  assert.equal(vecRow.vector.byteLength, 1024 * 4);
  assert.equal(Buffer.from(vecRow.vector).readFloatLE(0), 1);

  // Hybrid semantic search now recalls "用户有一只名叫“小白”的猫。" even for synonym query "家里的宠物" (0 lexical overlap, 1.0 vector cosine!)
  const semanticHit = await store.testMemoryRetrieval({ query: "家里的宠物", forceRetrieval: true, useEmbedding: true });
  assert.equal(semanticHit.summary.strategy, "hybrid");
  assert.equal(semanticHit.summary.embeddingCalled, true);
  assert.equal(semanticHit.summary.modelId, "@cf/baai/bge-m3");
  assert.equal(semanticHit.candidates[0]?.id, "mem-cat");
  assert.deepEqual(semanticHit.candidates[0]?.reasons, ["semantic"]);
  assert.equal(semanticHit.candidates[0]?.similarity, 1);

  // Realtime search failure records `realtime_search` diagnostic separately from `background_index`
  mode = "cf_200_envelope_error";
  const failedRealtime = await store.testMemoryRetrieval({ query: "家里的宠物", forceRetrieval: true, useEmbedding: true });
  assert.equal(failedRealtime.summary.strategy, "fallback");
  assert.equal(failedRealtime.summary.embeddingDiagnostic?.stage, "realtime_search");
  assert.equal(failedRealtime.summary.embeddingDiagnostic?.providerCode, "7000");
  assert.match(failedRealtime.summary.embeddingDiagnostic?.providerMessage ?? "", /No route for that URI/);
  assert.equal(store.memoryIndex.status().lastSearchDiagnostic?.stage, "realtime_search");
  assert.equal(store.memoryIndex.status().lastDiagnostic, null, "background index diagnostic remains clean");

  // Also verify positional responses that omit `index` work cleanly
  mode = "omit_index";
  const omitIdxHit = await store.testMemoryRetrieval({ query: "家里的宠物", forceRetrieval: true, useEmbedding: true });
  assert.equal(omitIdxHit.summary.strategy, "hybrid");
  assert.equal(omitIdxHit.candidates[0]?.id, "mem-cat");

  // Ensure logs never leaked the API key
  assert.doesNotMatch(JSON.stringify(logEntries), new RegExp(secretApiKey));
});

test("MemoryIndex.diagnoseAvailability distinguishes semantic_disabled, not_started, config_mismatch, dimension_mismatch, authorization_required, and database_error", async t => {
  const dir = makeTempDir(t, "stardust-m2-avail-");
  const dbPath = join(dir, "avail.sqlite");
  const boot = new ConversationService({ chatContext: async () => "ok" }, dbPath);
  const conv = boot.create("诊断矩阵");
  seedMemoryEntry(boot.db, conv.id, "用户有一只名叫“小白”的猫。");
  boot.close();

  const db = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch {}
  });

  let semanticEnabled = false;
  let cfgState = { state: "enabled", providerId: "custom", modelId: "embed-v1", dimensions: null };
  let activeProfile = { identity: "cfg-v1", providerId: "custom", modelId: "embed-v1", dimensions: null, batchSize: 8 };

  const mockModel = {
    getEmbeddingProfile: () => (cfgState.state === "enabled" ? activeProfile : undefined),
    getEmbeddingConfigState: () => cfgState,
    async embed(input) {
      const list = Array.isArray(input) ? input : [input];
      return { vectors: list.map(() => [1, 0, 0, 0]), dimensions: 4, durationMs: 5 };
    },
  };

  const index = new MemoryIndex(db, mockModel, () => semanticEnabled);

  // 1) semantic_disabled
  assert.equal(index.diagnoseAvailability().code, "semantic_disabled");

  // 2) not_started (semanticEnabled = true, before first runOnce)
  semanticEnabled = true;
  assert.equal(index.diagnoseAvailability().code, "not_started");

  // 3) ready after runOnce
  await index.runOnce();
  assert.equal(index.diagnoseAvailability().code, "ready");

  // 4) dimension_mismatch when configured dimensions changes on same identity or differs from stored state
  db.prepare("UPDATE memory_vector_state SET dimensions = 768 WHERE id = 1").run();
  activeProfile = { ...activeProfile, dimensions: 1024 };
  // Keep configKey aligned to inspect pure dimension mismatch before rebuild
  const alignedIndex = new MemoryIndex(
    db,
    {
      ...mockModel,
      getEmbeddingProfile: () => ({ ...activeProfile, identity: "cfg-v1" }),
    },
    () => true,
  );
  assert.equal(alignedIndex.diagnoseAvailability().code, "dimension_mismatch");

  // 5) config_mismatch when switching to a new model identity before worker activates new generation
  activeProfile = { identity: "cfg-v2", providerId: "custom", modelId: "embed-v2", dimensions: null, batchSize: 8 };
  assert.equal(index.diagnoseAvailability().code, "config_mismatch");

  // 6) provider_unauthorized (authorization_required after baseUrl edit)
  cfgState = { state: "authorization_required", providerId: "custom", modelId: "embed-v2", dimensions: null };
  const unauthAv = index.diagnoseAvailability();
  assert.equal(unauthAv.code, "provider_unauthorized");
  assert.equal(unauthAv.providerState, "authorization_required");

  // 7) database_error when DB connection is closed or vector table missing
  db.close();
  assert.equal(index.diagnoseAvailability().code, "database_error");
});

test("Memory reflection diagnostics cover synthesize, impression, and overview across stream/non-stream protocols, recover without re-consuming committed batches, and mark legacy historical errors explicitly", async t => {
  const dir = makeTempDir(t, "stardust-m2-reflect-");
  const dbPath = join(dir, "reflect.sqlite");
  const reflectApiKey = "sk-reflect-secret-key-1122334455";
  const config = createConfigStore(dir);
  const setup = new SetupService(config);
  await setup.completeInitialization({});
  const secrets = createSecretStore(dir, {});
  const logs = new LogService(200, () => {});

  const chatRequests = [];
  let stageBehavior = {
    synthesizeBatch2: "fail_502",
    impression: "fail_429_sse",
    overview: "fail_200_json_error",
  };
  let synthesizeCallCount = 0;

  const model = new ModelService(
    config,
    secrets,
    async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const systemPrompt = body.messages?.[0]?.content ?? "";
      const userXml = body.messages?.[1]?.content ?? "";
      const stage = userXml.includes("<memory-overview-reflection>")
        ? "overview"
        : userXml.includes("<person-impression-reflection")
          ? "impression"
          : "synthesize";
      chatRequests.push({ url: String(url), stream: Boolean(body.stream), model: body.model, stage, userXml, systemPrompt });

      if (stage === "synthesize") {
        synthesizeCallCount++;
        const msgIds = [...userXml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
        const personRefs = [...userXml.matchAll(/<person\b[^>]*\bref="([^"]+)"/g)].map(m => m[1]);
        if (synthesizeCallCount === 2 && stageBehavior.synthesizeBatch2 === "fail_502") {
          return new Response(
            JSON.stringify({
              error: {
                code: "bad_gateway_upstream",
                type: "server_error",
                message: `Upstream 502 while synthesizing batch 2; Bearer ${reflectApiKey}`,
              },
            }),
            { status: 502, headers: { "Content-Type": "application/json" } },
          );
        }
        const fact = synthesizeCallCount === 1
          ? `用户有一只名叫“小白”的猫。${personRefs[0] ? `关联人物 [[person:${personRefs[0]}]]。` : ""}`
          : "用户正在部署并验证 Stardust M2 记忆系统。";
        const planJson = JSON.stringify({
          operations: [
            {
              type: "create",
              sources: msgIds,
              ...(personRefs[0] ? { kind: "person", subjects: [personRefs[0]] } : { kind: "unclassified", subjects: [] }),
              content: fact,
            },
          ],
        });
        if (body.stream) {
          const sse =
            `data: ${JSON.stringify({ choices: [{ delta: { content: planJson }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n";
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return Response.json({ choices: [{ message: { content: planJson }, finish_reason: "stop" }] });
      }

      if (stage === "impression") {
        if (stageBehavior.impression === "fail_429_sse") {
          return new Response(
            JSON.stringify({
              error: {
                code: "rate_limit_exceeded",
                type: "tokens",
                message: "Rate limit reached during person impression",
              },
            }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "3" } },
          );
        }
        const impJson = JSON.stringify({
          status: "updated",
          impression: "养有一只名叫“小白”的猫，关注 Stardust 长期记忆质量。",
        });
        if (body.stream) {
          const sse =
            `data: ${JSON.stringify({ choices: [{ delta: { content: impJson }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n";
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return Response.json({ choices: [{ message: { content: impJson }, finish_reason: "stop" }] });
      }

      // stage === "overview"
      if (stageBehavior.overview === "fail_200_json_error") {
        // Non-streaming HTTP 200 JSON error envelope returned by some OpenAI-compatible proxies
        return new Response(
          JSON.stringify({
            error: {
              code: "upstream_overloaded",
              type: "proxy_error",
              message: "Upstream gateway overloaded, please retry later",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const ovJson = JSON.stringify({
        overview: "用户养有一只名叫“小白”的猫，并持续完善 Stardust 的长期记忆与检索能力。",
      });
      if (body.stream) {
        const sse =
          `data: ${JSON.stringify({ choices: [{ delta: { content: ovJson }, finish_reason: "stop" }] })}\n\n` +
          "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({ choices: [{ message: { content: ovJson }, finish_reason: "stop" }] });
    },
    logs,
  );

  model.saveConfig({
    baseUrl: "https://reflect-gateway.invalid/v1",
    modelId: "gpt-6.2-sol",
    timeoutMs: 10000,
    keyAction: "set",
    apiKey: reflectApiKey,
  });

  const store = new ConversationService(model, dbPath);
  t.after(() => store.close());

  // Insert a pre-M2 legacy failed cycle + attempt (matching the reported production record: gpt-6.2-sol, 21070 B, output NULL, UPSTREAM_ERROR, NULL stream/diagnostic)
  store.db
    .prepare(
      `INSERT INTO memory_cycles(
        id, trigger_kind, status, start_cursor, current_cursor, target_sequence,
        phase, snapshot, batch_count, updated_impressions, overview_updated, failures, error, created_at, started_at, finished_at
      ) VALUES('legacy-cycle-pre-m2', 'scheduled', 'failed', 0, 0, 5, 'synthesize', '{}', 0, 0, 0, 3, 'UPSTREAM_ERROR', ?, ?, ?)`,
    )
    .run(TIMESTAMP, TIMESTAMP, TIMESTAMP);
  store.db
    .prepare(
      `INSERT INTO memory_attempts(
        id, cycle_id, attempt_number, stage, model_id, request_stream, duration_ms,
        status, input_bytes, output_bytes, error_diagnostic, error, started_at, finished_at
      ) VALUES('legacy-attempt-1', 'legacy-cycle-pre-m2', 1, 'synthesize', 'gpt-6.2-sol', NULL, NULL,
        'failed', 21070, NULL, NULL, 'UPSTREAM_ERROR', ?, ?)`,
    )
    .run(TIMESTAMP, TIMESTAMP);

  const legacyDetail = store.memory.cycleDetail("legacy-cycle-pre-m2");
  assert.equal(legacyDetail.attempts[0].modelId, "gpt-6.2-sol");
  assert.equal(legacyDetail.attempts[0].inputBytes, 21070);
  assert.equal(legacyDetail.attempts[0].outputBytes, null);
  assert.equal(legacyDetail.attempts[0].error, "UPSTREAM_ERROR");
  assert.equal(legacyDetail.attempts[0].errorDiagnostic, null);
  assert.equal(legacyDetail.attempts[0].requestStream, null);
  assert.equal(legacyDetail.attempts[0].legacyErrorWithoutDiagnostic, true);

  // Observe QQ sender identity so `people` has a real person linked to Batch 1 & Batch 2 messages (driving the `impression` stage!)
  store.people.observeIdentity({
    providerId: "qq",
    accountId: "bot-main",
    identityType: "qq_c2c_user",
    scope: { kind: "account" },
    externalId: "qq-user-1",
    displayName: "阿星",
    observedAt: "2026-12-03T06:00:30.000Z",
    source: "test",
  });

  // Record 2 QQ messages (~1.6 kB each) sized so `inputBudgetBytes: 4096` (~2.2 kB history cap) processes them in 2 separate synthesis batches!
  const padA = "关于小猫日常饮食与作息的详细记录。".repeat(30);
  const padB = "关于记忆向量检索与反思恢复机制的详细记录。".repeat(30);
  store.recordQQ({
    channelId: "qq-bot",
    identityAccountId: "bot-main",
    conversationType: "private",
    conversationId: "qq-user-1",
    senderId: "qq-user-1",
    senderName: "阿星",
    messageId: randomUUID(),
    timestamp: "2026-12-03T06:01:00.000Z",
    content: `我家有一只名叫“小白”的猫。${padA}`,
  });
  const firstMsgSeq = store.db.prepare("SELECT max(sequence) AS seq FROM messages").get().seq;
  store.recordQQ({
    channelId: "qq-bot",
    identityAccountId: "bot-main",
    conversationType: "private",
    conversationId: "qq-user-1",
    senderId: "qq-user-1",
    senderName: "阿星",
    messageId: randomUUID(),
    timestamp: "2026-12-03T06:02:00.000Z",
    content: `最近正在给 Stardust 部署 M2 向量索引。${padB}`,
  });
  const secondMsgSeq = store.db.prepare("SELECT max(sequence) AS seq FROM messages").get().seq;

  // Configure reflection with stream=true initially and small inputBudgetBytes (4096) to force 2 batches
  store.memory.configure({
    autoReflect: false,
    modelId: "gpt-6.2-sol",
    stream: true,
    inputBudgetBytes: 4096,
    reflectionCandidateBudgetBytes: 800,
  });
  store.memory.start();

  // Trigger manual reflection:
  // Batch 1 succeeds & commits -> cursor advances to `firstMsgSeq`!
  // Batch 2 fails with 502 UPSTREAM_ERROR (and retries fail or cycle enters backoff/failed).
  // To make failure deterministic without waiting real backoff timers, set failures=2 before batch 2 fails or inspect the first failed attempt!
  const { cycleId } = store.memory.reflectNow();
  for (let i = 0; i < 80; i++) {
    const detail = store.memory.cycleDetail(cycleId);
    if (detail.attempts.some(a => a.stage === "synthesize" && a.status === "failed")) break;
    await wait(25);
  }

  let detail = store.memory.cycleDetail(cycleId);
  assert.equal(detail.cycle.batchCount, 1, "Batch 1 must already be committed");
  assert.equal(detail.cycle.currentCursor, firstMsgSeq, "Cursor must advance past Batch 1 so Batch 1 is never re-consumed");
  const synthFail = detail.attempts.find(a => a.stage === "synthesize" && a.status === "failed");
  assert.ok(synthFail);
  assert.equal(synthFail.requestStream, true);
  assert.equal(synthFail.errorDiagnostic?.category, "UPSTREAM_ERROR");
  assert.equal(synthFail.errorDiagnostic?.status, 502);
  assert.equal(synthFail.errorDiagnostic?.code, "bad_gateway_upstream");
  assert.equal(synthFail.errorDiagnostic?.type, "server_error");
  assert.equal(synthFail.errorDiagnostic?.stream, true);
  assert.equal(synthFail.errorDiagnostic?.modelId, "gpt-6.2-sol");
  assert.match(synthFail.errorDiagnostic?.message ?? "", /Upstream 502 while synthesizing batch 2/);
  assert.doesNotMatch(JSON.stringify(synthFail), new RegExp(reflectApiKey));

  // Force cycle into failed state (simulating exhausted retries) so we can test `retryCycle`!
  store.db.prepare("UPDATE memory_cycles SET status = 'failed', error = 'UPSTREAM_ERROR' WHERE id = ?").run(cycleId);

  // Now let Batch 2 succeed, while `impression` fails with 429!
  stageBehavior.synthesizeBatch2 = "ok";
  const batch1MsgId = store.db.prepare("SELECT id FROM messages WHERE sequence = ?").get(firstMsgSeq).id;
  const requestsBeforeRetry1 = chatRequests.length;

  store.memory.retryCycle(cycleId);
  for (let i = 0; i < 80; i++) {
    detail = store.memory.cycleDetail(cycleId);
    if (detail.attempts.some(a => a.stage === "impression" && a.status === "failed")) break;
    await wait(25);
  }

  // Verify Batch 1 message was NOT re-sent as `<new-history>` during recovery!
  const retrySynthReqs = chatRequests.slice(requestsBeforeRetry1).filter(r => r.stage === "synthesize");
  assert.equal(retrySynthReqs.length, 1);
  const newHistoryXml = /<new-history>([\s\S]*?)<\/new-history>/.exec(retrySynthReqs[0].userXml)?.[1] ?? "";
  assert.doesNotMatch(newHistoryXml, new RegExp(batch1MsgId), "Committed Batch 1 must not be re-consumed in <new-history>");
  assert.equal(detail.cycle.currentCursor, secondMsgSeq);

  const impFail = detail.attempts.find(a => a.stage === "impression" && a.status === "failed");
  assert.ok(impFail);
  assert.equal(impFail.errorDiagnostic?.category, "RATE_LIMITED");
  assert.equal(impFail.errorDiagnostic?.status, 429);
  assert.equal(impFail.errorDiagnostic?.code, "rate_limit_exceeded");
  assert.equal(impFail.errorDiagnostic?.type, "tokens");
  assert.equal(impFail.errorDiagnostic?.stream, true);
  assert.equal(impFail.errorDiagnostic?.retryAfterMs, 3000);

  // Stop worker briefly to switch cleanly to non-streaming (`stream: false`), reset cycle to `impressions`, let `impression` succeed, and test `overview` non-streaming failure diagnostic!
  store.memory.stop();
  store.memory.configure({ stream: false });
  stageBehavior.impression = "ok";
  store.db
    .prepare("UPDATE memory_cycles SET status = 'failed', phase = 'impressions', snapshot = '{}', error = 'RATE_LIMITED' WHERE id = ?")
    .run(cycleId);
  store.memory.start();
  store.memory.retryCycle(cycleId);

  for (let i = 0; i < 80; i++) {
    detail = store.memory.cycleDetail(cycleId);
    if (detail.attempts.some(a => a.stage === "overview" && a.status === "failed" && a.requestStream === false)) break;
    await wait(25);
  }

  assert.equal(detail.cycle.phase, "overview");
  assert.equal(detail.cycle.updatedImpressions, 1);
  const ovFail = detail.attempts.find(a => a.stage === "overview" && a.status === "failed" && a.requestStream === false);
  assert.ok(ovFail);
  assert.equal(ovFail.requestStream, false);
  assert.equal(ovFail.errorDiagnostic?.stream, false);
  assert.equal(ovFail.errorDiagnostic?.status, 200);
  assert.equal(ovFail.errorDiagnostic?.code, "upstream_overloaded");
  assert.equal(ovFail.errorDiagnostic?.type, "proxy_error");
  assert.match(ovFail.errorDiagnostic?.message ?? "", /Upstream gateway overloaded, please retry later/);

  // Finally, let `overview` succeed on retry (`stream: false` preserved!) and verify full cycle completion without re-running synthesize or impression!
  store.memory.stop();
  stageBehavior.overview = "ok";
  const requestsBeforeFinalRetry = chatRequests.length;
  store.db.prepare("UPDATE memory_cycles SET status = 'failed', phase = 'overview', error = 'UPSTREAM_ERROR' WHERE id = ?").run(cycleId);
  store.memory.start();
  store.memory.retryCycle(cycleId);

  for (let i = 0; i < 80; i++) {
    detail = store.memory.cycleDetail(cycleId);
    if (detail.cycle.status === "done") break;
    await wait(25);
  }

  assert.equal(detail.cycle.status, "done");
  assert.equal(detail.cycle.overviewUpdated, true);
  const finalReqs = chatRequests.slice(requestsBeforeFinalRetry);
  assert.deepEqual(finalReqs.map(r => r.stage), ["overview"], "Final retry must only execute remaining overview stage");
  assert.equal(finalReqs[0].stream, false, "User stream=false setting must be respected");
  assert.match(store.memory.overview().memoryOverview.content ?? "", /小白/);
});
