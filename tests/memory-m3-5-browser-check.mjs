// Run after npm run build. Uses a temporary profile and an in-memory database with synthetic text.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { directoryStarcore } from "./fixtures/directory-starcore.mjs";
import { SetupService } from "../apps/server/dist/setup.js";

const root = mkdtempSync(join(tmpdir(), "stardust-m35-browser-"));
const profile = join(root, "chrome");
const config = createConfigStore(root);
const setup = new SetupService(config);
const logs = new LogService(100, () => {});
const requests = [];
let allowScan = false;
let failScan = true;
const model = new ModelService(config, createSecretStore(root, {}), async () => {
  throw new Error("Unexpected network call");
}, logs);
model.contextCompressionAvailable = () => true;
model.reflectMemory = async (_model, _prompt, input, signal) => {
  requests.push(input);
  while (!allowScan) await wait(40, undefined, { signal });
  if (failScan) return "invalid test plan";
  return JSON.stringify({operations: []});
};
const extensions = new ExtensionManager(root, model, [directoryStarcore()], logs);
const conversations = new ConversationService(model, ":memory:");
const server = createStardustServer({ setupService: setup, extensionManager: extensions, modelService: model, logService: logs, conversationService: conversations });
let chrome, socket;

function seed(content, personId, kind = "unclassified") {
  const time = new Date().toISOString();
  conversations.recordQQ({ channelId: "qq-bot", identityAccountId: "fixture-bot", conversationType: "private", conversationId: "fixture-user",
    senderId: "fixture-user", messageId: randomUUID(), timestamp: time, content });
  const source = conversations.db.prepare("SELECT id FROM messages WHERE role='user' ORDER BY sequence DESC LIMIT 1").get().id;
  const id = randomUUID();
  conversations.db.prepare("INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at) VALUES(?,1,?,'active',1,?,?)").run(id, content, time, time);
  conversations.db.prepare("INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at) VALUES(?,1,?,'active','reflection',1,?)").run(id, content, time);
  conversations.db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)").run(id, source);
  if (personId) conversations.db.prepare("INSERT INTO memory_entry_people(entry_id,version,person_id) VALUES(?,1,?)").run(id, personId);
  if (kind !== "unclassified") {
    conversations.db.prepare("UPDATE memory_entries SET kind=? WHERE id=?").run(kind, id);
    conversations.db.prepare("UPDATE memory_versions SET kind=? WHERE entry_id=?").run(kind, id);
  }
  if (kind === "person") conversations.db.prepare("INSERT INTO memory_entry_subjects(entry_id,version,person_id) VALUES(?,1,?)").run(id, personId);
  return id;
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
  conversations.memory.configure({ autoReflect: false, semanticEnabled: false, modelId: "mock-m35", stream: false });
  const when = { observedAt: new Date().toISOString(), source: "test" };
  const avatarBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAABV0lEQVR4nO3awRGCQAyF4dTi1SZswxqsxi5syDaswQMXHWA3JC95cd2ZnOH/xFFYVk7ny0+P0AsKAa63u34KAQ51wyVCTIcwhJ7uZEiRdDNDSqUbGFKzXm+QsvVKg1Su1xikeH3X0ALQuzWGXQDkrK/nY5k4wzYA1b0euAEPaNT7DSpAaD3cgAQo652GDiCnHmgYC+D5amYCPg0YgKEedRGE9fGjLsIEOAzOM34BnMeiABbDBFgNkDOCATn3QrGA6LvRDEDo80ASYC0JOn44IHomgD0TwJ75KzTSHxn5Zu5/H2jM6X4GAACpNxu8qxLAeoMBsKxSEaA3wOsPGbxLi0H1eoN3dZoLACyvVwe0DaH1XYPqDc0IgIaBCMC8J2YBMG/qE+o3DbC9EhQAcrdKPgC/X6hUvWXHVhogas9cAiBj12KFdBcAzmDu3GWlwwA2CeqkAgRQ5g2rUf26C0RpUwAAAABJRU5ErkJggg==", "base64");
  const { personId, id: portrait } = conversations.people.observeIdentity({ providerId: "qq", accountId: "fixture-bot", identityType: "qq_c2c_user",
    scope: { kind: "account" }, externalId: "fixture-user", displayName: "小白", ...when });
  conversations.people.portraits.publish(portrait, avatarBytes, new AbortController().signal);
  conversations.people.observeIdentity({ providerId: "orbit", accountId: "fixture-bot", identityType: "orbit_user",
    scope: { kind: "account" }, externalId: "fixture-2", displayName: "林知遥", ...when });
  const { space } = conversations.people.observeSpaceMember({
    space: { providerId: "orbit", accountId: "fixture-bot", externalId: "fixture-group", spaceType: "group", ...when },
    identity: { scopeKind: "space", identityType: "room_member", externalId: "observed-member", displayName: "周以宁", ...when },
    membership: { displayName: "以宁", ...when },
  });
  const parent = seed("小白喜欢写程序。Stardust 使用 SQLite。", personId);
  seed("小白长期关注数据工程。", personId, "person");
  for (let n = 1; n <= 26; n++) seed(`测试项目进度 ${n}`, personId, "global");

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
    const evaluation = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      .catch(error => { throw new Error(`评价浏览器表达式失败 ${expression.slice(0, 180)}`, { cause: error }); });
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

  const button = (selector, label) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(b => b.textContent === ${JSON.stringify(label)}).click()`);
  const change = (selector, value) => evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  const output = process.env.STARDUST_BROWSER_EVIDENCE;
  if (output) mkdirSync(output, { recursive: true });
  async function screenshot(name) {
    if (!output) return;
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(output, `${name}.png`), Buffer.from(data, "base64"));
  }
  async function withinViewport(selector) {
    assert.equal(await evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
    })()`), true, `${selector} 应位于屏幕内`);
  }

  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send("Page.enable");
  await send("Page.navigate", { url: `${origin}/#/model/memory` });
  await until(async () => {
    try { return await evaluate(`location.origin === ${JSON.stringify(origin)} && document.readyState === "complete"`); }
    catch { return false; }
  }, "测试服务页面未加载");
  await until(() => contains("#memory-kind-counts", "26"), "分类统计未加载");
  await until(() => contains("#memory-consolidation-summary", "已关闭"), "自动整理默认未关闭");
  await screenshot("memory-desktop-light");
  await change("#memory-kind-filter", "global");
  await change("#memory-search-query", "测试项目");
  await evaluate("document.querySelector('#memory-entry-search').requestSubmit()");
  await until(() => contains("#memory-entry-page", "1 / 2"), "分类与搜索未分页");
  await click("#memory-entry-next");
  await until(() => contains("#memory-entry-page", "2 / 2"), "未显示第二页");
  assert.equal(await evaluate('document.querySelectorAll("#memory-entries-list .memory-entry-card").length'), 1);
  await change("#memory-search-query", "");
  await evaluate("document.querySelector('#memory-entry-search').requestSubmit()");
  await change("#memory-kind-filter", "unclassified");
  await until(() => contains("#memory-entries-list", "SQLite"), "未找到拆分父记忆");
  const parentTrigger = `[data-entry-id="${parent}"] .memory-entry-trigger`;
  await click(parentTrigger);
  await until(() => contains("#memory-detail-content", "拆分记忆"), "详情未提供手工拆分");
  await button("#memory-detail-content button", "拆分记忆");

  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate('document.documentElement.dataset.theme = "dark"');
  await withinViewport("#memory-split-dialog");
  await screenshot("split-mobile-dark");
  await evaluate(`(() => {
    const children = document.querySelectorAll(".memory-split-child");
    children[0].querySelector("textarea").value = "小白喜欢写程序。";
    children[1].querySelector("textarea").value = "Stardust 使用 SQLite。";
    children.forEach(child => child.querySelector(".memory-evidence-choice input").click());
    const kind = children[0].querySelector("select");
    kind.value = "person";
    kind.dispatchEvent(new Event("change"));
    children[0].querySelector("fieldset input:not(:disabled)").click();
    children[1].querySelector("select").value = "global";
    document.querySelector(".memory-split-form").requestSubmit();
  })()`);
  await until(() => contains("#memory-split-dialog", "拆分预览"), "拆分预览未出现");
  await button("#memory-split-dialog button", "确认拆分");
  await until(() => contains("#memory-detail-content", "子记忆 · v1"), "拆分提交后未显示子记忆");
  await click("#memory-detail-content details:has(.memory-lineage-link) > summary");
  await screenshot("lineage-mobile-dark");
  await evaluate('Array.from(document.querySelectorAll(".memory-lineage-link")).find(b => b.textContent.includes("写程序")).click()');
  await until(() => contains("#memory-detail-content", "父记忆 · 拆分前 v1"), "子记忆未链接父版本");
  await click("#memory-detail-dialog [data-memory-close]");

  await navigate("/model/people");
  await until(() => contains("#people-list", "小白"), "人物目录未加载");
  await evaluate('Array.from(document.querySelectorAll("#people-list button")).find(b => b.textContent.includes("小白")).click()');
  await until(() => contains("#people-dialog-content", "个人记忆"), "人物详情未分组");
  assert.equal(await contains("#people-dialog-content", "相关全局记忆"), true);
  await withinViewport("#people-dialog");
  await screenshot("person-mobile-dark");
  await click("#people-dialog-close");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".people-content")).display !== "none"'), true);
  await change("#people-query", "");
  await evaluate(`(() => {
    const query = document.querySelector("#people-query");
    query.value = "林知遥";
    query.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(async () => await contains("#people-list", "林知遥") && !await contains("#people-list", "小白"), "人物防抖搜索未更新");
  await evaluate(`(() => { const form = document.querySelector("#people-search"); form.querySelector("input").value = ""; form.requestSubmit(); })()`);
  await until(() => contains("#people-list", "小白"), "人物搜索无法重置");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await evaluate('document.documentElement.dataset.theme = "light"');
  await button("#people-list button", await evaluate(`Array.from(document.querySelectorAll("#people-list button")).find(b => b.textContent.includes("小白")).textContent`));
  await until(() => evaluate('document.querySelector("#people-dialog-avatar img")?.complete && document.querySelector("#people-dialog-avatar img").naturalWidth > 0'), "未读取缓存头像");
  const layout = await evaluate(`(() => {
    const directory = document.querySelector(".people-content").getBoundingClientRect();
    const item = document.querySelector("#people-dialog").getBoundingClientRect();
    return directory.width > 0 && directory.right < item.left;
  })()`);
  assert.equal(layout, true);
  await screenshot("person-desktop-light");
  await navigate("/model/groups");
  await until(() => contains("#people-list", "群总人数 28"), "群卡片未显示平台总人数");
  await change("#people-query", "无匹配的群名");
  await evaluate('document.querySelector("#people-search").requestSubmit()');
  await until(() => evaluate('!document.querySelector("#people-list button")'), "群组搜索未筛除无关结果");
  await change("#people-query", "城市观测小组");
  await evaluate('document.querySelector("#people-search").requestSubmit()');
  await until(() => contains("#people-list", "城市观测小组"), "群组搜索未命中平台缓存名称");
  await screenshot("groups-desktop-light");
  await click("#people-list button");
  await until(() => contains("#people-dialog-content", "机器人角色"), "群资料未显示机器人角色");
  await button("#people-dialog-nav button", "平台成员名单");
  await until(() => contains("#people-dialog-content", "许季"), "平台成员缓存未显示");
  assert.equal(await evaluate('Array.from(document.querySelectorAll("#people-dialog-content .people-identity button")).filter(b => b.textContent === "查看人物").length'), 1);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate('document.documentElement.dataset.theme = "dark"');
  await withinViewport("#people-dialog");
  await screenshot("group-members-mobile-dark");

  await navigate("/model/memory");
  await click('[data-memory-open="memory-settings-dialog"]');
  await withinViewport("#memory-settings-dialog");
  await change("#memory-consolidation-hours", "96");
  await change("#memory-consolidation-size", "16");
  await change("#memory-consolidation-budget", "4096");
  await change("#memory-consolidation-model", "mock-m35");
  await screenshot("consolidation-settings-mobile-dark");
  await evaluate("document.querySelector('#memory-settings-form').requestSubmit()");
  await until(() => contains("#memory-settings-dialog .context-dialog-feedback", "记忆设置已保存"), "整理设置未保存");
  assert.equal(conversations.memory.settings().consolidationIntervalHours, 96);
  assert.equal(conversations.memory.settings().autoConsolidate, false);
  await click("#memory-settings-dialog [data-memory-close]");

  await evaluate('window.confirm = () => true');
  await click("#memory-consolidate-now");
  await until(() => requests.length === 1, "整理未调用 Mock Provider");
  await until(() => contains("#memory-consolidation-history", "已扫描"), "当前整理未显示扫描进度");
  assert.equal(await evaluate('document.querySelector("#memory-consolidate-now").disabled'), true);
  await send("Page.reload");
  await until(() => contains("#memory-consolidation-history", "执行中"), "页面刷新后未恢复正在整理状态");
  allowScan = true;
  await until(() => evaluate(`Array.from(document.querySelectorAll("#memory-consolidation-history .sd-tag")).some(tag => tag.textContent === "失败")`), "整理终态未显示失败");
  await click("#memory-consolidation-history button");
  await until(() => contains("#memory-detail-content", "恢复整理"), "整理恢复入口未出现");
  await screenshot("consolidation-diagnostics-mobile-dark");
  failScan = false;
  await button("#memory-detail-content button", "恢复整理");
  await until(() => contains("#memory-consolidation-history", "已完成"), "恢复后整理未完成");
  assert.equal(conversations.db.prepare("SELECT last_processed_sequence FROM memory_state").get().last_processed_sequence, 0);
  await click("#memory-detail-dialog [data-memory-close]");

  await click('[data-memory-open="memory-retrieval-dialog"]');
  await withinViewport("#memory-retrieval-dialog");
  await until(() => evaluate('!document.querySelector("#memory-retrieval-form button[type=submit]").disabled'), "人物目录读取尚未结束");
  await evaluate(`document.querySelector('#memory-retrieval-query').value = 'Stardust SQLite';
    document.querySelector('#memory-force-retrieval').checked = true;
    document.querySelector('#memory-retrieval-form').requestSubmit()`);
  await until(() => contains("#memory-retrieval-result", "最终 Memory XML"), "检索诊断未显示 XML");
  assert.equal(await contains("#memory-retrieval-result", "全局记忆"), true);
  await screenshot("retrieval-mobile-dark");
  console.log("Chrome 验收通过，覆盖桌面浅色、390px 深色、人物搜索与头像、群成员名单及 Memory M3.5 回归。");
} finally {
  socket?.close();
  chrome?.kill();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await extensions.shutdown();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}
