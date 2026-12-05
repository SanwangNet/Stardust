// Run after npm run build. Uses a temporary profile and an in-memory database with synthetic text.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { LogService } from "../apps/server/dist/logger.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import { ModelService } from "../apps/server/dist/model.js";
import { SetupService } from "../apps/server/dist/setup.js";

const root = mkdtempSync(join(tmpdir(), "stardust-m2-browser-"));
const profile = join(root, "chrome");
const config = createConfigStore(root);
const setup = new SetupService(config);
const logs = new LogService(100, () => {});
const requests = [];
const testBase = "https://synthetic-provider.invalid/v1";
const model = new ModelService(config, createSecretStore(root, {}), async (url, init) => {
  assert.equal(url, `${testBase}/embeddings`);
  const body = JSON.parse(init.body);
  requests.push(body.input);
  const texts = Array.isArray(body.input) ? body.input : [body.input];
  return Response.json({ data: texts.map((text, index) => ({ index, embedding: text.includes("照料") ? [0, 1] : [1, 0] })) });
}, logs);
const extensions = new ExtensionManager(root, model, [], logs);
const conversations = new ConversationService(model, ":memory:");
const server = createStardustServer({ setupService: setup, extensionManager: extensions, modelService: model, logService: logs, conversationService: conversations });
let chrome, socket;

function seed(content, personId) {
  const time = new Date().toISOString();
  conversations.recordQQ({ channelId: "qq-bot", identityAccountId: "fixture-bot", conversationType: "private", conversationId: "fixture-user",
    senderId: "fixture-user", messageId: randomUUID(), timestamp: time, content });
  const source = conversations.db.prepare("SELECT id FROM messages WHERE role='user' ORDER BY sequence DESC LIMIT 1").get().id;
  const id = randomUUID();
  conversations.db.prepare("INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at) VALUES(?,1,?,'active',1,?,?)").run(id, content, time, time);
  conversations.db.prepare("INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at) VALUES(?,1,?,'active','reflection',1,?)").run(id, content, time);
  conversations.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(id, source);
  if (personId) conversations.db.prepare("INSERT INTO memory_entry_people(entry_id,version,person_id) VALUES(?,1,?)").run(id, personId);
}

async function until(check, label) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await wait(50);
  }
  assert.fail(label);
}

try {
  await setup.completeInitialization({});
  model.saveEmbeddingConfig({ enabled: false, providerId: "custom", baseUrl: testBase, modelId: "synthetic-m2", timeoutMs: 3000,
    batchSize: 16, dimensions: null, keyAction: "keep" });
  conversations.memory.configure({ autoReflect: false, semanticEnabled: true });
  const { personId } = conversations.people.observeIdentity({ providerId: "qq", accountId: "fixture-bot", identityType: "qq_c2c_user",
    scope: { kind: "account" }, externalId: "fixture-user", displayName: "小白", observedAt: new Date().toISOString(), source: "test" });
  seed("小白正在开发 Stardust，最近正在研究长期记忆系统。", personId);
  seed("实验室的植物由各班次轮流照料。");

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = process.env.STARDUST_TEST_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const flags = ["--headless=new", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`];
  if (process.env.STARDUST_TEST_CHROME_NO_SANDBOX === "1") flags.push("--no-sandbox");
  chrome = spawn(browser, [...flags, "about:blank"], { windowsHide: true, stdio: "ignore" });
  let launchError, port;
  chrome.on("error", error => { launchError = error; });
  await until(() => {
    if (launchError) throw launchError;
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {}
    return Boolean(port);
  }, "Chrome 未启动本地调试端口");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const command = pending.get(message.id);
    if (!command) return;
    pending.delete(message.id);
    clearTimeout(command.timeout);
    if (message.error) command.reject(new Error(message.error.message)); else command.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome 命令超时 ${method}`)); }, 5000);
    pending.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const evaluation = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (evaluation.exceptionDetails) throw new Error(evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text);
    return evaluation.result.value;
  };
  const visible = path => evaluate(`document.querySelector('[data-page="${path}"]')?.hidden === false`);
  const navigate = async path => {
    await evaluate(`location.hash = ${JSON.stringify(path)}`);
    await until(() => visible(path), `未打开 ${path}`);
  };
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const contains = (selector, copy) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(copy)})`);

  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${origin}/#/model/service/config` });
  await until(async () => await visible("/model/service/config") && await contains("#embedding-state", "尚未授权"), "模型中心未加载 Embedding 配置");
  assert.equal(requests.length, 0, "页面读取不得调用 Embedding");
  await navigate("/model/service/test");
  assert.equal(requests.length, 0, "打开测试页不得调用 Embedding");
  await click("#embedding-test");
  await until(() => contains("#embedding-test-status", "返回维度：2"), "连接测试未显示维度");
  assert.deepEqual(requests, ["Stardust embedding connection check."]);

  await navigate("/model/service/config");
  await click("#embedding-enabled");
  await click("#embedding-save");
  await until(() => contains("#embedding-config-status", "已保存"), "Embedding 授权保存失败");
  assert.equal(model.getEmbeddingProfile().modelId, "synthetic-m2");
  await navigate("/model/memory");
  await until(
    async () =>
      (await contains("#memory-index-badge", "就绪")) &&
      (await evaluate('document.querySelector("#memory-index-indexed")?.textContent === "2"')) &&
      (await evaluate('document.querySelector("#memory-index-total")?.textContent === "2"')),
    "索引状态未显示两个合成记忆",
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[1].length, 2, "后台使用单批建立索引");

  await click('[data-memory-open="memory-retrieval-dialog"]');
  assert.equal(await evaluate('document.querySelector("#memory-retrieval-dialog").open'), true);
  await until(() => contains('#memory-retrieval-person option:nth-child(2)', `小白 · ${personId.slice(0, 8)}`), "受保护的人物目录未显示小白");
  assert.equal(await evaluate('document.querySelector("#memory-test-embedding").checked'), false);
  assert.equal(requests.length, 2, "打开检索弹窗不得调用 Embedding");
  await evaluate(`document.querySelector('#memory-retrieval-query').value = 'Stardust 长期记忆方案';
    document.querySelector('#memory-force-retrieval').checked = true;
    document.querySelector('#memory-retrieval-person').selectedIndex = 1;
    document.querySelector('#memory-retrieval-form').requestSubmit()`);
  await until(() => contains("#memory-retrieval-feedback", "未调用 Embedding"), "本地检索未展示降级状态");
  assert.equal(requests.length, 2);
  assert.equal(await contains("#memory-retrieval-result", "文字匹配"), true);
  await click("#memory-test-embedding");
  await evaluate("document.querySelector('#memory-retrieval-form').requestSubmit()");
  await until(() => contains("#memory-retrieval-feedback", "Embedding synthetic-m2"), "显式授权检索未显示 Embedding 模型");
  assert.equal(requests.length, 3);
  assert.match(requests[2], /Stardust 长期记忆方案/);
  assert.equal(await contains("#memory-retrieval-result", "语义向量"), true);
  assert.equal(await contains("#memory-retrieval-result", "相似度 1.000"), true);
  assert.equal(await contains("#memory-retrieval-result", "最终 Memory XML"), true);
  assert.equal(await contains("#memory-retrieval-result", "研究长期记忆系统"), true);
  assert.equal(conversations.db.prepare("SELECT last_processed_sequence FROM memory_state").get().last_processed_sequence, 0);
  assert.equal(conversations.db.prepare("SELECT count(*) AS total FROM memory_entries").get().total, 2);

  await click("#memory-retrieval-dialog [data-memory-close]");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await click('[data-memory-open="memory-settings-dialog"]');
  assert.equal(await evaluate(`(() => {
    const dialog = document.querySelector('#memory-settings-dialog');
    const rect = dialog.getBoundingClientRect();
    return dialog.open && rect.left >= 0 && rect.right <= document.documentElement.clientWidth;
  })()`), true, "移动端设置弹窗应在屏幕范围内");
  await evaluate(`document.querySelector('#memory-candidate-limit').value = '12';
    document.querySelector('#memory-settings-form').requestSubmit()`);
  await until(() => contains("#memory-settings-dialog .context-dialog-feedback", "记忆设置已保存"), "记忆设置未保存");
  assert.equal(conversations.memory.settings().candidateLimit, 12);
  await click("#memory-rebuild-index");
  await until(() => contains("#memory-settings-dialog .context-dialog-feedback", "已安排后台重建"), "重建按钮未登记任务");
  await until(() => conversations.memoryIndex.status().indexed === 2, "重建未恢复覆盖率");
  assert.equal(requests.length, 4);
  await evaluate(`document.querySelector('#memory-semantic-enabled').checked = false;
    document.querySelector('#memory-settings-form').requestSubmit()`);
  await until(() => contains("#memory-index-status", "未启用"), "关闭语义检索后界面未更新");
  assert.equal(conversations.memory.settings().semanticEnabled, false);
  console.log("Chrome 通过模型配置、固定文本测试、记忆索引、显式查询授权、移动端设置与重建联动检查。");
} finally {
  socket?.close();
  chrome?.kill();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await extensions.shutdown();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}
