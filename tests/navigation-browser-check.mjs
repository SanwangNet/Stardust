// Run after npm run build. Checks the first frame of a returning card in Chromium.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";

const dir = mkdtempSync(join(tmpdir(), "stardust-navigation-"));
const profile = join(dir, "profile");
const model = { chatContext: async () => "mock", chatWithTools: async () => ({ content: "mock", toolCalls: [] }) };
const server = createStardustServer({
  setupService: { getInitializationState: () => ({ initialized: true }) },
  modelService: model,
  extensionManager: new ExtensionManager(dir, model, []),
  conversationService: new ConversationService(model, ":memory:"),
});
let chrome, socket;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = process.env.STARDUST_TEST_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const flags = ["--headless=new", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`];
  if (process.env.STARDUST_TEST_CHROME_NO_SANDBOX === "1") flags.push("--no-sandbox");
  chrome = spawn(browser, [...flags, "about:blank"], { windowsHide: true, stdio: "ignore" });
  let launchError;
  chrome.on("error", error => { launchError = error; });
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    if (launchError) throw launchError;
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { await wait(50); }
  }
  assert.ok(port, "Chrome 启动超时");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data), call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message)); else call.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id; pending.set(callId, { resolve, reject });
    socket.send(JSON.stringify({ id: callId, method, params }));
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  for (const width of [1200, 390]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/#/model/service/config` });
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      try { ready = await evaluate(`!!document.querySelector('.page-title-ancestor[href="#/model/service"]')`); } catch {}
      if (!ready) await wait(50);
    }
    assert.ok(ready, "页面加载超时");
    const result = await evaluate(`new Promise((resolve, reject) => {
      const title = document.querySelector('#page-title');
      const source = title.getBoundingClientRect();
      const timer = setTimeout(() => reject(new Error('退出卡片未出现')), 3000);
      const observer = new MutationObserver(() => {
        const copy = document.querySelector('.space-exit-layer .page-heading h1');
        if (!copy) return;
        observer.disconnect(); clearTimeout(timer);
        const bounds = copy.getBoundingClientRect();
        resolve({ source: { x: source.x, y: source.y }, copy: { x: bounds.x, y: bounds.y }, padding: getComputedStyle(copy.closest('.page-heading')).paddingLeft });
      });
      observer.observe(document.body, { childList: true });
      document.querySelector('.page-title-ancestor[href="#/model/service"]').click();
    })`);
    assert.ok(Math.abs(result.source.x - result.copy.x) < 1, `${width}px 横向错位: ${JSON.stringify(result)}`);
    assert.ok(Math.abs(result.source.y - result.copy.y) < 1, `${width}px 纵向错位: ${JSON.stringify(result)}`);
  }
  console.log("返回卡片标题位置验证通过");
} finally {
  socket?.close();
  chrome?.kill();
  await new Promise(resolve => server.close(resolve));
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
