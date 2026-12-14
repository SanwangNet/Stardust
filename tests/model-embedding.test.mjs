import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore, defaultEmbeddingSettings } from "../apps/server/dist/config.js";
import { LogService } from "../apps/server/dist/logger.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import { ModelService } from "../apps/server/dist/model.js";
import { SetupService } from "../apps/server/dist/setup.js";

const options = (extra = {}) => ({
  enabled: true, providerId: "custom", baseUrl: "https://embedding.example/v1/", modelId: "synthetic-embedding", timeoutMs: 1000,
  batchSize: 3, dimensions: null, keyAction: "keep", ...extra,
});
const chatOptions = (baseUrl) => ({ baseUrl, modelId: "chat-test", timeoutMs: 1000, stream: true, keyAction: "keep" });
const row = (embedding, index = 0) => ({ embedding, index });
const result = (...entries) => Response.json({ data: entries });

async function fixture(t, reply = () => result(row([0.6, 0.8]))) {
  const root = await mkdtemp(join(tmpdir(), "stardust-embedding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createConfigStore(root);
  const secrets = createSecretStore(root, {});
  const logs = new LogService(100, () => {});
  const requests = [];
  const request = async (url, init) => {
    const event = { url, headers: init.headers, method: init.method, redirect: init.redirect, body: JSON.parse(init.body), signal: init.signal };
    requests.push(event);
    return reply(event);
  };
  return { root, store, secrets, logs, model: new ModelService(store, secrets, request, logs), request, requests };
}

test("Core Embedding posts non-streaming single and bounded batch inputs, restoring response index order", async (t) => {
  const { model, requests } = await fixture(t, (request) => typeof request.body.input === "string"
    ? result(row([0.6, 0.8])) : result(row([0.8, 0.6], 1), row([1, 0])));
  assert.equal(model.getEmbeddingProfile(), undefined);
  await assert.rejects(model.embed("未授权的内容"), { code: "NOT_CONFIGURED" });
  assert.equal(requests.length, 0);
  model.saveEmbeddingConfig(options({ keyAction: "set", apiKey: "emb-private-credential", dimensions: 2 }));
  const profile = model.getEmbeddingProfile();
  assert.equal(profile.modelId, "synthetic-embedding");
  const one = await model.embed("合成记忆", undefined, profile.identity);
  assert.deepEqual(one.vectors, [[0.6, 0.8]]);
  assert.equal(one.dimensions, 2);
  assert.ok(one.durationMs >= 0);
  const many = await model.embed(["语义一", "语义二"]);
  assert.deepEqual(many.vectors, [[1, 0], [0.8, 0.6]]);
  assert.deepEqual(requests.map(({ body }) => body), [
    { model: "synthetic-embedding", input: "合成记忆", dimensions: 2 },
    { model: "synthetic-embedding", input: ["语义一", "语义二"], dimensions: 2 },
  ]);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.url, "https://embedding.example/v1/embeddings");
    assert.equal(request.headers.Authorization, "Bearer emb-private-credential");
    assert.equal(request.headers.Accept, "application/json");
  }
  for (const input of [[], ["one", "two", "three", "four"], ["  "], ["x".repeat(16 * 1024 + 1)], { text: "invalid" }]) {
    await assert.rejects(model.embed(input), { code: "INVALID_INPUT" });
  }
  assert.equal(requests.length, 2);
});

test("Core Embedding rejects malformed, non-finite, zero and dimension-mismatched vectors and invalid indices", async (t) => {
  let response;
  const { model } = await fixture(t, () => response);
  model.saveEmbeddingConfig(options());
  for (const [candidate, input, code] of [
    [new Response(null, { status: 204 }), "one", "EMPTY_EMBEDDING_RESPONSE"],
    [result(), "one", "EMPTY_EMBEDDING_RESPONSE"],
    [new Response("invalid JSON"), "one", "INVALID_EMBEDDING_RESPONSE"],
    [result(row([1, 0])), ["one", "two"], "EMBEDDING_BATCH_MISMATCH"],
    [result(row([1, 0]), row([0, 1])), ["one", "two"], "EMBEDDING_BATCH_MISMATCH"],
    [result(row([1, 0], 30)), "one", "EMBEDDING_BATCH_MISMATCH"],
    [result(row([])), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row(["1", 0])), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row([NaN, 0])), "one", "INVALID_EMBEDDING_VECTOR"],
    [new Response('{"data":[{"index":0,"embedding":[1e400,1]}]}'), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row([1e300, 0])), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row([1e-200, 0])), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row([0, -0])), "one", "INVALID_EMBEDDING_VECTOR"],
    [result(row([1, 0]), row([1, 0, 0], 1)), ["one", "two"], "EMBEDDING_DIMENSION_MISMATCH"],
  ]) {
    response = candidate;
    await assert.rejects(model.embed(input), { code });
  }
  model.saveEmbeddingConfig(options({ dimensions: 3 }));
  response = result(row([1, 0]));
  await assert.rejects(model.embed("one"), { code: "EMBEDDING_DIMENSION_MISMATCH" });
});

test("Core Embedding distinguishes provider failures and suppresses upstream excerpts for actual texts", async (t) => {
  let response;
  const { model, logs, secrets, requests } = await fixture(t, () => response);
  secrets.saveKey("configured-chat-key");
  model.saveEmbeddingConfig(options({ keyAction: "set", apiKey: "configured-embedding-key" }));
  const privateText = "长期认知正文含 configured-chat-key 和 configured-embedding-key，还含 API Key: mock-private-value";
  await assert.rejects(model.embed(privateText), { code: "EMBEDDING_SENSITIVE_INPUT" });
  assert.equal(requests.length, 0);
  const cleaned = model.sanitizeEmbeddingText(privateText);
  assert.doesNotMatch(cleaned, /configured-chat-key|configured-embedding-key|mock-private-value/);
  assert.equal(model.sanitizeEmbeddingText(cleaned), cleaned);
  for (const [status, code, category] of [[401, "denied", "AUTH_FAILED"], [429, "slow", "RATE_LIMITED"], [405, "method", "EMBEDDING_UNSUPPORTED"], [400, "model_not_supported", "EMBEDDING_UNSUPPORTED"]]) {
    response = Response.json({ error: { code, message: `回显：长期认知正文 ${cleaned}` } }, {
      status, headers: { "Retry-After": "5", "X-Request-Id": "private-result-echo" },
    });
    await assert.rejects(model.embed(cleaned), (error) => {
      assert.equal(error.code, category);
      assert.equal(error.diagnostic.status, status);
      assert.equal(error.diagnostic.retryAfterMs, 5000);
      assert.equal(error.diagnostic.message, undefined);
      assert.equal(error.diagnostic.requestId, undefined);
      return true;
    });
  }
  response = Response.json({ error: { code: "provider_unavailable", message: "Synthetic upstream temporarily unavailable." } }, { status: 503 });
  await assert.rejects(model.testEmbeddingConnection(), (error) => error.diagnostic.message === "Synthetic upstream temporarily unavailable.");
  assert.doesNotMatch(JSON.stringify(logs.read()), /长期认知正文|configured-chat-key|configured-embedding-key|private-result-echo/);
});

test("Embedding profile changes only for semantic settings and shared Provider URL changes require new authorization", async (t) => {
  const { model, root, secrets, store, requests, request, logs } = await fixture(t);
  const old = "https://first.example/v1/";
  const next = "https://second.example/v1/";
  model.saveConfig({ ...chatOptions(old), keyAction: "set", apiKey: "original-chat-credential" });
  model.saveEmbeddingConfig(options({ providerId: "shared" }));
  const profile = model.getEmbeddingProfile();
  model.saveConfig({ ...chatOptions(old), keyAction: "set", apiKey: "rotated-chat-credential" });
  assert.equal(model.getEmbeddingProfile().identity, profile.identity);
  model.saveEmbeddingConfig(options({ providerId: "shared", timeoutMs: 4000, batchSize: 4 }));
  assert.equal(model.getEmbeddingProfile().identity, profile.identity);
  assert.equal(new ModelService(store, secrets, request, logs).getEmbeddingProfile().identity, profile.identity);
  assert.doesNotMatch(await readFile(join(root, "config.toml"), "utf8"), /original-chat-credential|rotated-chat-credential/);
  await model.embed("授权后才发送");
  assert.equal(requests.at(-1).headers.Authorization, "Bearer rotated-chat-credential");
  model.saveConfig(chatOptions(next));
  assert.equal(model.getEmbeddingConfig().state, "authorization_required");
  assert.equal(model.getEmbeddingProfile(), undefined);
  await assert.rejects(model.embed("转发服务时保护新内容"), { code: "NOT_CONFIGURED" });
  assert.equal(requests.length, 1);
  assert.throws(() => model.saveEmbeddingConfig(options({ providerId: "shared", sharedBaseUrl: old.slice(0, -1) })), { code: "EMBEDDING_CONFIG_CHANGED" });
  model.saveEmbeddingConfig(options({ providerId: "shared", sharedBaseUrl: next.slice(0, -1) }));
  const current = model.getEmbeddingProfile();
  await assert.rejects(model.embed("旧索引请求", undefined, profile.identity), { code: "EMBEDDING_CONFIG_CHANGED" });
  model.saveEmbeddingConfig(options({ providerId: "shared", modelId: "different-embedding" }));
  assert.notEqual(model.getEmbeddingProfile().identity, current.identity);
  await model.embed("新模型请求");
  assert.equal(requests.at(-1).url, "https://second.example/v1/embeddings");
  assert.equal(requests.at(-1).body.model, "different-embedding");
  assert.equal(Object.hasOwn(requests.at(-1).body, "dimensions"), false);
});

test("Embedding timeout and cancellation stop provider requests including streaming response bodies", async (t) => {
  const { store, secrets, logs } = await fixture(t);
  let signalReady;
  let closed = 0;
  const upstream = createServer((_req, res) => {
    res.on("close", () => closed++);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"data":[');
    signalReady?.();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const model = new ModelService(store, secrets, fetch, logs);
  model.saveEmbeddingConfig(options({ baseUrl: `http://127.0.0.1:${upstream.address().port}/v1` }));
  await assert.rejects(model.embed("读取响应至超时"), { code: "TIMEOUT" });
  const abort = new AbortController();
  const ready = new Promise(resolve => { signalReady = resolve; });
  const pending = model.embed("取消读取响应", abort.signal);
  await ready;
  abort.abort();
  await assert.rejects(pending, { code: "REQUEST_CANCELLED" });
  for (let i = 0; i < 20 && closed < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(closed, 2);
});

test("Model Center Embedding API keeps setup and Origin checks and test only sends the fixed sample", async (t) => {
  const { model, store, requests } = await fixture(t);
  const setup = new SetupService(store);
  const server = createStardustServer({ setupService: setup, modelService: model, extensionManager: { restore: async () => {}, shutdown: async () => {} } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const config = `${origin}/api/v1/model/embedding/config`;
  const testUrl = `${origin}/api/v1/model/embedding/test`;
  const post = (url, body, from = origin) => fetch(url, { method: "POST", headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await fetch(config)).status, 403);
  await setup.completeInitialization({});
  assert.equal((await fetch(config)).status, 200);
  assert.equal((await post(config, options({ enabled: false }), "https://other.example")).status, 403);
  assert.equal((await post(config, options({ enabled: false }))).status, 200);
  assert.equal((await post(testUrl, { input: "private injected text" })).status, 400);
  assert.equal(requests.length, 0);
  const response = await post(testUrl, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.capability, "available");
  assert.equal(body.dimensions, 2);
  assert.equal(body.ok, true);
  assert.ok(body.durationMs >= 0);
  assert.deepEqual(requests.map(({ body }) => body), [{ model: "synthetic-embedding", input: "Stardust embedding connection check." }]);
  assert.equal(model.getEmbeddingProfile(), undefined);
});

test("Embedding default timeout is 10000ms on server and WebUI while preserving custom user timeoutMs and vector index identity", async (t) => {
  const { model, store, secrets, logs, request } = await fixture(t);
  assert.equal(defaultEmbeddingSettings.timeoutMs, 10_000);
  assert.equal(defaultEmbeddingSettings.batchSize, 16);
  assert.equal(defaultEmbeddingSettings.dimensions, null);
  assert.equal(store.loadConfig().model.timeoutMs, 30_000, "Ordinary chat model default timeoutMs stays 30000ms");

  // Unconfigured Embedding view defaults to 10000ms
  assert.equal(model.getEmbeddingConfig().timeoutMs, 10_000);

  // WebUI HTML input default matches 10000ms
  const html = await readFile(new URL("../apps/web/src/index.html", import.meta.url), "utf8");
  assert.match(html, /id="embedding-timeout"[^>]*value="10000"/);

  // User explicitly saved custom timeoutMs (e.g. 4500ms or legacy 3000ms) is preserved across reloads without changing profile identity
  model.saveEmbeddingConfig(options({ timeoutMs: 4500 }));
  assert.equal(model.getEmbeddingConfig().timeoutMs, 4500);
  const reloaded = new ModelService(store, secrets, request, logs);
  assert.equal(reloaded.getEmbeddingConfig().timeoutMs, 4500);
  const idBefore = reloaded.getEmbeddingProfile().identity;
  reloaded.saveEmbeddingConfig(options({ timeoutMs: 10_000 }));
  assert.equal(reloaded.getEmbeddingProfile().identity, idBefore, "Timeout change must not alter vector profile identity or force index rebuild");
});
