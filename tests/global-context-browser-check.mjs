// Run after npm run build. Uses fixture data; screenshots do not contain user data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";

const dir = mkdtempSync(join(tmpdir(), "stardust-context-"));
const profile = join(dir, "profile");
const model = {
  getConfig: () => ({ baseUrl: "", modelId: "", timeoutMs: 30000, stream: false, keyConfigured: false }),
  chatContext: async () => "mock",
  chatWithTools: async () => ({ content: "mock", toolCalls: [] }),
};
const server = createStardustServer({
  setupService: {
    getInitializationState: () => ({ initialized: true }),
    getSetupConfig: () => ({ web: { title: "Stardust" } }),
  },
  modelService: model,
  extensionManager: new ExtensionManager(dir, model, []),
  conversationService: new ConversationService(model, ":memory:"),
});
const channel = (channelId, count, capacity) => ({ channelId, count, capacity, excess: Math.max(0, count - capacity), archived: 0, queued: 0, compressing: 0, buffered: 0, waiting: 0, blocked: 0, reason: null });
const fixture = {
  settings: { modelId: "test", prompt: "", threshold: 4, maxLevel: 4, stream: false, planning: { minRecords: 2, minBytes: 0, maxWaitMs: 1000, maxRecords: 50, maxInputBytes: 40000, maxGapMs: 1000 } },
  configured: true, service: { state: "ready", category: null, retryAt: null },
  channels: [channel("web", 0, 0), channel("qq-bot", 72, 200), channel("full", 200, 200), { ...channel("over", 250, 200), queued: 20, buffered: 50, archived: 3, reason: "MODEL_NOT_CONFIGURED" }],
  partitions: [
    { id: "web-1", title: "项目讨论", channelId: "web", starcoreId: "web", botInstance: null, conversationType: "private", count: 0, archived: 0, buffered: 0, status: "active" },
    { id: "qq-1", title: "日常交流", channelId: "qq-bot", starcoreId: "qq", botInstance: null, conversationType: "group", count: 72, archived: 0, buffered: 0, status: "active" },
    { id: "full-1", title: "开发讨论", channelId: "full", starcoreId: "full", botInstance: null, conversationType: "group", count: 200, archived: 0, buffered: 0, status: "active" },
    { id: "over-1", title: "历史会话", channelId: "over", starcoreId: "over", botInstance: null, conversationType: "private", count: 250, archived: 0, buffered: 0, status: "active" },
  ],
  blocks: [], jobs: [], records: [], topLevel: { level: 4, count: 0, bytes: 0, overThresholdPartitions: 0 },
};
const record = (sequence, createdAt, sender, content, extra = {}) => ({
  id: `record-${sequence}`, sequence, createdAt, sender, content, role: "user", status: "complete",
  channelId: "qq-bot", starcoreId: "qq", identityId: sender, personId: null, spaceId: null,
  conversationType: "group", archived: false, ...extra,
});
let sessionRecords = [
  record(1, "2026-11-29T10:00:00+08:00", "成员-123456abcdef", "早上好，我们先整理一下今天的工作。", { personId: "person-1" }),
  record(2, "2026-11-29T10:02:00+08:00", "成员-123456abcdef", "第二条消息\n保留换行。", { personId: "person-1" }),
  record(3, "2026-11-29T10:09:00+08:00", "成员-123456abcdef", "<@!123456> 看一下 [<face,id=1/>] 和 [CQ:image,file=sample]", { personId: "person-1" }),
  record(4, "2026-11-29T10:10:00+08:00", "成员-abcdef123456", "收到，我会继续检查。"),
  record(5, "2026-11-29T10:11:00+08:00", null, "这是助手的回复。", { role: "assistant", identityId: null }),
  record(6, "2026-11-30T09:00:00+08:00", "成员-123456abcdef", "今天继续处理文档，附件已整理好。 [CQ:file,file=example]", { personId: "person-1" }),
  record(7, "2026-11-30T09:01:00+08:00", null, "没有成员标识的消息。", { identityId: null }),
];
let chrome, socket;
let clearRequests = 0;
let clearedPath = "";
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = process.env.STARDUST_TEST_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const flags = ["--headless=new", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`];
  if (process.env.STARDUST_TEST_CHROME_NO_SANDBOX === "1") flags.push("--no-sandbox");
  chrome = spawn(browser, [...flags, "about:blank"], { windowsHide: true, stdio: "ignore" });
  let launchError, port;
  chrome.on("error", error => { launchError = error; });
  for (let i = 0; i < 150 && !port; i++) {
    if (launchError) throw launchError;
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { await wait(50); }
  }
  assert.ok(port, "浏览器启动超时");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const callId = ++id; pending.set(callId, { resolve, reject });
    socket.send(JSON.stringify({ id: callId, method, params }));
  });
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Fetch.requestPaused") {
      const { requestId, request } = message.params;
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/v1/context/conversations/") && request.method === "DELETE") {
        clearRequests++;
        clearedPath = url.pathname;
        const ok = clearRequests > 1;
        if (ok) { fixture.partitions[1].count = 0; fixture.channels[1].count = 0; }
        void send("Fetch.fulfillRequest", { requestId, responseCode: ok ? 200 : 500, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(ok ? {ok:true} : {error:"CONTEXT_UNAVAILABLE"})).toString("base64") });
      } else if (url.pathname === "/api/v1/context" || url.pathname === "/api/v1/people/person-1") {
        const body = url.pathname.startsWith("/api/v1/people/") ? { person: { displayName: "小林" } } : { ...fixture, records: url.searchParams.has("conversation") ? sessionRecords : [] };
        void send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(body)).toString("base64") });
      } else void send("Fetch.continueRequest", { requestId });
      return;
    }
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message)); else call.resolve(message.result);
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/v1/context*" }, { urlPattern: "*/api/v1/people/*" }] });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1300, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/#/model/context` });
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    try { ready = await evaluate(`document.querySelectorAll('.context-channel').length === 4`); } catch {}
    if (!ready) await wait(50);
  }
  assert.ok(ready, "上下文页面加载超时");
  await evaluate("document.fonts.ready");
  await send("DOM.enable");
  await send("CSS.enable");
  const { root: { nodeId: documentId } } = await send("DOM.getDocument");
  for (const selector of [".context-capacity-current", ".context-capacity-max", ".context-metric strong"]) {
    const { nodeId } = await send("DOM.querySelector", { nodeId: documentId, selector });
    const { fonts } = await send("CSS.getPlatformFontsForNode", { nodeId });
    console.log(`${selector}: ${JSON.stringify(fonts)}`);
    assert.ok(fonts.some(font => font.isCustomFont && font.familyName.includes("Hubot Sans") && font.glyphCount > 0), `${selector} 未使用 Hubot Sans`);
  }
  const hubotResources = await evaluate(`Promise.all(['/fonts/hubot-sans.css', '/fonts/files/hubot-sans-latin-standard-normal.woff2'].map(async url => { const response = await fetch(url); return { status: response.status, type: response.headers.get('content-type') }; }))`);
  assert.deepEqual(hubotResources, [{ status: 200, type: "text/css; charset=utf-8" }, { status: 200, type: "font/woff2" }]);
  const widths = await evaluate(`(() => {
    const text = document.querySelector('.context-capacity-current');
    const previous = text.style.fontStretch;
    text.style.fontStretch = '115%'; const narrow = text.getBoundingClientRect().width;
    text.style.fontStretch = '125%'; const wide = text.getBoundingClientRect().width;
    text.style.fontStretch = previous;
    return { narrow, wide };
  })()`);
  assert.ok(widths.wide > widths.narrow, `字体宽度轴未生效：${JSON.stringify(widths)}`);
  const chineseNode = await send("DOM.querySelector", { nodeId: documentId, selector: ".context-channel-state" });
  const chineseFont = await send("CSS.getPlatformFontsForNode", { nodeId: chineseNode.nodeId });
  assert.ok(chineseFont.fonts.some(font => font.familyName.includes("Noto Sans SC") && font.isCustomFont), "中文应使用 Noto Sans SC");
  await wait(500);
  const geometry = await evaluate(`Array.from(document.querySelectorAll('.context-channel'), card => {
    const rect = el => { const r = el.getBoundingClientRect(); return {left:r.left, top:r.top, bottom:r.bottom, width:r.width}; };
    return { state:card.querySelector('.context-channel-hero').dataset.fillState, heading:rect(card.querySelector('.context-channel-heading')), area:rect(card.querySelector('.context-capacity')), fill:rect(card.querySelector('.context-geo-fill')), overflow:rect(card.querySelector('.context-geo-overflow')), width:rect(card).width };
  })`);
  assert.deepEqual(geometry.map(item => item.state), ["empty", "normal", "full", "over"]);
  for (const item of geometry) {
    assert.ok(item.area.top >= item.heading.bottom, "容量色块不得穿过标题");
    assert.ok(item.width <= 368, "保持卡片紧凑宽度");
  }
  assert.ok(geometry[0].fill.width <= 1);
  assert.ok(Math.abs(geometry[1].fill.width / geometry[1].area.width - .36) < .01);
  assert.ok(Math.abs(geometry[2].fill.width / geometry[2].area.width - 1) < .01);
  assert.ok(Math.abs(geometry[3].overflow.width / geometry[3].area.width - .2) < .01);
  // Also check zero usage against the default nonzero Web limit.
  fixture.channels[0].capacity = 50;
  fixture.channels[1].count = 100;
  fixture.partitions[1].count = 100;
  const changingCard = `.context-channel[data-channel="qq-bot"]`;
  await evaluate("document.querySelector('#global-refresh').click()");
  let updated = false;
  for (let i = 0; i < 50 && !updated; i++) {
    updated = await evaluate(`document.querySelector('${changingCard} .context-capacity-current').textContent === '100'`);
    if (!updated) await wait(20);
  }
  assert.ok(updated, "刷新后容量未更新");
  assert.ok(await evaluate(`document.querySelector('${changingCard} .context-geo-fill').getAnimations().some(animation => animation.transitionProperty === 'width')`), "容量边界应平滑移动");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  const focused = await evaluate(`(() => { const row = document.querySelector('.context-session'); row.focus(); return { matches: row.matches(':focus-visible'), outline: getComputedStyle(row).outlineStyle }; })()`);
  assert.ok(focused.matches && focused.outline !== "none", "键盘焦点应清晰可见");
  await evaluate("document.activeElement.blur()");
  mkdirSync("artifacts", { recursive: true });
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await wait(500);
    const surfaces = await evaluate(`Array.from(document.querySelectorAll('.context-channel'), card => {
      const style = getComputedStyle(card), track = card.querySelector('.context-geo-layer').getBoundingClientRect(), marker = card.querySelector('.context-geo-boundary').getBoundingClientRect();
      return { background: style.backgroundColor, top: style.borderTopWidth, sides:style.borderLeftWidth, shadow:style.boxShadow,
        trackHeight:track.height, markerX:marker.left + marker.width / 2, trackX:track.left, trackWidth:track.width,
        markerOpacity:getComputedStyle(card.querySelector('.context-geo-boundary')).opacity,
        fill: getComputedStyle(card.querySelector('.context-geo-fill')).opacity };
    })`);
    for (const item of surfaces) {
      assert.equal(item.background, "rgba(0, 0, 0, 0)");
      assert.equal(item.top, "2px");
      assert.equal(item.sides, "0px");
      assert.equal(item.shadow, "none");
      assert.equal(item.trackHeight, 8);
      assert.equal(item.markerOpacity, "1");
    }
    assert.ok(Math.abs((surfaces[1].markerX - surfaces[1].trackX) / surfaces[1].trackWidth - 1) < .01);
    assert.ok(Math.abs((surfaces[3].markerX - surfaces[3].trackX) / surfaces[3].trackWidth - .8) < .01);
    assert.equal(surfaces[0].fill, "0");
    assert.match(await evaluate(`document.querySelector('.context-channel[data-channel="over"] .context-channel-notes').textContent`), /排队 20 条.*缓冲 50 条.*无损归档 3 条/);
    const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(`artifacts/global-context-open-${theme}.png`, Buffer.from(shot.data, "base64"));
  }
  await evaluate(`document.querySelector('${changingCard} .context-session').click()`);
  let readerReady = false;
  for (let i = 0; i < 100 && !readerReady; i++) {
    readerReady = await evaluate(`document.querySelector('.context-reader-sender')?.textContent === '小林'`);
    if (!readerReady) await wait(30);
  }
  assert.ok(readerReady, "记录与人物名称未加载");
  const reader = await evaluate(`(() => {
    const dialog = document.querySelector('#context-detail-dialog');
    return { title:dialog.querySelector('h2').textContent, subtitle:dialog.querySelector('#context-detail-subtitle').textContent,
      groups:dialog.querySelectorAll('.context-reader-group').length, dates:dialog.querySelectorAll('.context-reader-date').length,
      messages:Array.from(dialog.querySelectorAll('.context-reader-message'), node => node.textContent),
      injected:dialog.querySelectorAll('.context-reader-message img').length };
  })()`);
  assert.equal(reader.title, "日常交流");
  assert.equal(reader.subtitle, "群聊 · 7 条记录");
  assert.equal(reader.groups, 6);
  assert.equal(reader.dates, 2);
  assert.equal(reader.messages[1], "第二条消息\n保留换行。");
  assert.match(reader.messages[2], /@成员 123456.*\[QQ 表情\].*\[图片\]/);
  assert.match(reader.messages[5], /附件已整理好。 \[文件\]/);
  assert.equal(reader.injected, 0);
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await wait(300);
    const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(`artifacts/context-reader-${theme}.png`, Buffer.from(shot.data, "base64"));
  }
  await evaluate(`document.querySelector('.context-reader-toolbar button').click()`);
  const raw = await evaluate(`(() => { const dialog = document.querySelector('#context-detail-dialog'); return { text:dialog.querySelectorAll('.context-reader-message')[2].textContent, meta:dialog.querySelector('.context-reader-raw-meta').textContent, time:dialog.querySelector('.context-reader-time').textContent }; })()`);
  assert.equal(raw.text, sessionRecords[2].content);
  assert.match(raw.meta, /序号 1.*成员-123456abcdef/);
  assert.equal(raw.time, sessionRecords[0].createdAt);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  sessionRecords = Array.from({ length: 500 }, (_, index) => record(index + 1, `2026-11-30T09:${String(index % 60).padStart(2, "0")}:00+08:00`, "成员-abcdef123456", index === 250 ? "长文本".repeat(1500) + "\n结尾" : `记录 ${index + 1}`));
  await evaluate(`document.querySelector('${changingCard} .context-session').click()`);
  let manyReady = false;
  for (let i = 0; i < 100 && !manyReady; i++) {
    manyReady = await evaluate(`document.querySelectorAll('.context-reader-message').length === 500`);
    if (!manyReady) await wait(30);
  }
  assert.ok(manyReady, "大量记录未完整显示");
  assert.equal(await evaluate(`document.querySelectorAll('.context-reader-message')[250].textContent.endsWith('\\n结尾')`), true);
  const longText = await evaluate(`(() => { const message = document.querySelectorAll('.context-reader-message')[250]; const body = message.closest('.context-dialog-body'); return { width:message.clientWidth, scrollWidth:message.scrollWidth, bodyHeight:body.clientHeight, contentHeight:body.scrollHeight }; })()`);
  assert.ok(longText.scrollWidth <= longText.width && longText.contentHeight > longText.bodyHeight, `长文本排版异常: ${JSON.stringify(longText)}`);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  sessionRecords = [
    record(1, "2026-11-30T09:00:00+08:00", "成员-abcdef111111", "首条"),
    record(2, "2026-11-30T09:05:00+08:00", "成员-abcdef111111", "五分钟内"),
    record(3, "2026-11-30T09:10:01+08:00", "成员-abcdef111111", "间隔过长"),
    record(4, "2026-11-30T09:10:02+08:00", "成员-abcdef222222", "不同成员"),
    record(5, "2026-11-30T09:10:03+08:00", "成员-abcdef222222", "不同来源", { starcoreId: "other" }),
    record(6, "2026-11-30T09:10:04+08:00", "成员-abcdef222222", "不同角色", { starcoreId: "other", role: "assistant" }),
    record(7, "2026-11-30T09:10:05+08:00", null, "未知一", { identityId: null }),
    record(8, "2026-11-30T09:10:06+08:00", null, "<img src=x onerror=alert(1)> <unknown> [CQ:image,unexpected]", { identityId: null }),
  ];
  await evaluate(`document.querySelector('${changingCard} .context-session').click()`);
  let boundaryReady = false;
  for (let i = 0; i < 100 && !boundaryReady; i++) {
    boundaryReady = await evaluate(`document.querySelectorAll('.context-reader-message').length === 8`);
    if (!boundaryReady) await wait(30);
  }
  assert.ok(boundaryReady);
  const boundaries = await evaluate(`({ groups:document.querySelectorAll('.context-reader-group').length, names:Array.from(document.querySelectorAll('.context-reader-sender'), element => element.textContent), raw:document.querySelector('.context-reader-toolbar button').getAttribute('aria-pressed') })`);
  assert.equal(boundaries.groups, 7);
  assert.notEqual(boundaries.names[0], boundaries.names[2], "相同前缀的成员应可区分");
  assert.equal(boundaries.raw, "false", "重新打开时应默认阅览视图");
  const unsafe = await evaluate(`({ content:document.querySelectorAll('.context-reader-message')[7].textContent, images:document.querySelectorAll('.context-reader-message img').length })`);
  assert.equal(unsafe.content, sessionRecords[7].content);
  assert.equal(unsafe.images, 0);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const mobile = await evaluate(`({ doc:document.documentElement.scrollWidth, viewport:innerWidth, card:document.querySelector('.context-channel').getBoundingClientRect().width })`);
  assert.ok(mobile.doc <= mobile.viewport && mobile.card <= mobile.viewport, `窄屏溢出: ${JSON.stringify(mobile)}`);
  await evaluate(`document.querySelector('${changingCard} .context-session').click()`);
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`document.querySelectorAll('.context-reader-message').length === 8`)) break;
    await wait(30);
  }
  const mobileReader = await evaluate(`(() => { const dialog = document.querySelector('#context-detail-dialog'); return { width:dialog.clientWidth, scrollWidth:dialog.scrollWidth, count:dialog.querySelectorAll('.context-reader-message').length }; })()`);
  assert.equal(mobileReader.count, 8);
  assert.ok(mobileReader.scrollWidth <= mobileReader.width, `弹窗窄屏溢出: ${JSON.stringify(mobileReader)}`);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  const inspectLevels = () => evaluate(`Array.from(document.querySelectorAll('.context-level'), item => {
    const symbol = item.querySelector('svg');
    const bounds = symbol.getBoundingClientRect();
    return { label: item.querySelector('.context-level-label').textContent, planes: symbol.childElementCount,
      viewBox: symbol.getAttribute('viewBox'), width: bounds.width, y: bounds.y, text: item.innerText };
  })`);
  const mobileLevels = await inspectLevels();
  assert.equal(new Set(mobileLevels.map(item => item.y)).size, 4, "窄屏层级应自然换行");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1300, deviceScaleFactor: 1, mobile: false });
  const emptyLevels = await inspectLevels();
  assert.deepEqual(emptyLevels.map(item => item.planes), [1, 2, 3, 4]);
  assert.equal(new Set(emptyLevels.map(item => item.viewBox)).size, 1);
  assert.equal(new Set(emptyLevels.map(item => item.y)).size, 1, "桌面层级符号应固定对齐");
  assert.ok(emptyLevels.every(item => item.width > 0 && /0 块/.test(item.text) && !/暂无压缩块|最高层/.test(item.text) && /查看压缩块 →/.test(item.text)));

  async function refreshLevels(expected) {
    await evaluate("document.querySelector('#global-refresh').click()");
    for (let i = 0; i < 100; i++) {
      const levels = await inspectLevels();
      if (expected(levels)) return levels;
      await wait(30);
    }
    assert.fail("层级视图未刷新");
  }

  async function captureLongterm(name, theme) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await evaluate("document.fonts.ready");
    const clip = await evaluate(`(() => {
      const rect = document.querySelector('.context-longterm-section').getBoundingClientRect();
      const tasks = document.querySelector('.context-tasks-section').getBoundingClientRect();
      return { x: Math.floor(rect.left + scrollX - 16), y: Math.floor(rect.top + scrollY - 16),
        width: Math.ceil(rect.width + 32), height: Math.ceil(tasks.bottom - rect.top + 32), scale: 1 };
    })()`);
    const shot = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
    writeFileSync(`artifacts/global-context-levels-${name}.png`, Buffer.from(shot.data, "base64"));
  }

  fixture.settings.maxLevel = 2;
  fixture.topLevel.level = 2;
  const twoLevels = await refreshLevels(items => items.length === 2);
  assert.deepEqual(twoLevels.map(item => item.label), ["L1", "L2"]);
  assert.equal(twoLevels[0].viewBox, emptyLevels[0].viewBox);
  const twoWidths = await evaluate(`(() => {
    const width = selector => document.querySelector(selector).getBoundingClientRect().width;
    return { section: width('.context-longterm-section'), overview: width('.context-overview'), levels: width('.context-levels'),
      jobs: width('.context-jobs-bar'), item: width('.context-level') };
  })()`);
  assert.equal(twoWidths.section, twoWidths.overview);
  assert.ok(Math.abs(twoWidths.item * 2 - twoWidths.section) < 2);
  assert.equal(twoWidths.section, twoWidths.levels);
  assert.equal(twoWidths.jobs, twoWidths.section);
  await captureLongterm("empty-two-levels", "light");

  const retainedBlock = (id, level) => ({
    id, level, conversationId: "qq-1", active: 1, valid: true, modelId: "test",
    content: "会话摘要。", firstAt: "2026-11-29T10:00:00+08:00", lastAt: "2026-11-29T10:10:00+08:00",
  });
  fixture.blocks = [{ ...retainedBlock("retired-4", 4), active: 0 }];
  const withHistory = await refreshLevels(items => items.map(item => item.label).join() === "L1,L2,L4");
  assert.match(withHistory[2].text, /历史 1 块/);

  fixture.settings.maxLevel = 4;
  fixture.topLevel.level = 4;
  fixture.blocks = [
    ...Array.from({ length: 1234 }, (_, index) => retainedBlock(`block-${index}`, 1)),
    {...retainedBlock("block-l2", 2), persons: {"成员-123456abcdef": "小林"}}, retainedBlock("block-l3", 3),
  ];
  const job = (id, level, status, extras = {}) => ({
    id, level, status, conversationId: "qq-1", refs: ["example"], inputBytes: 7200, outputBytes: null,
    attempts: 0, resolution: null, error: null, parentId: null, priorIds: [], failureDiagnostic: null, metrics: null, ...extras,
  });
  fixture.jobs = [
    job("job-running", 0, "processing"),
    job("job-failed", 1, "failed", { attempts: 1, error: "TIMEOUT" }),
    job("job-complete", 2, "done", { attempts: 1, outputBytes: 800 }),
  ];
  const largeCount = await evaluate("(1234).toLocaleString()");
  const populated = await refreshLevels(items => items.length === 4 && items[0].text.includes(`${largeCount} 块`));
  assert.deepEqual(populated.map(item => item.planes), [1, 2, 3, 4]);
  assert.match(populated[0].text, /排队或执行中/);
  assert.match(populated[1].text, /有异常/);
  assert.doesNotMatch(populated[0].text, /1 项排队/);
  assert.doesNotMatch(populated[1].text, /1 项异常/);
  assert.doesNotMatch(populated[2].text, /排队|异常/);
  const fullWidths = await evaluate(`(() => {
    const width = selector => document.querySelector(selector).getBoundingClientRect().width;
    return { section: width('.context-longterm-section'), overview: width('.context-overview'), levels: width('.context-levels'),
      jobs: width('#global-jobs'), item: width('.context-level') };
  })()`);
  assert.equal(fullWidths.section, fullWidths.overview);
  assert.ok(Math.abs(fullWidths.item * 4 - fullWidths.section) < 4);
  assert.equal(fullWidths.section, fullWidths.levels);
  assert.equal(fullWidths.jobs, Math.min(fullWidths.section, 960));
  const levelLayout = await evaluate(`Array.from(document.querySelectorAll('.context-level'), item => {
    const rect = element => { const r = element.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; };
    return { item:rect(item), icon:rect(item.querySelector('.context-level-symbol')),
      label:rect(item.querySelector('.context-level-label')), count:rect(item.querySelector('.context-level-count')),
      action:rect(item.querySelector('.context-level-action')) };
  })`);
  assert.equal(new Set(levelLayout.map(item => item.icon.y)).size, 1);
  for (const item of levelLayout) {
    assert.equal(item.icon.width, 64);
    assert.ok(item.item.height >= 210);
    assert.ok(item.icon.x < item.label.x && item.label.x < item.count.x);
    assert.ok(item.action.y > item.label.y);
    assert.ok(Math.abs(item.icon.y + item.icon.height / 2 - item.label.y - item.label.height / 2) < 1);
    assert.ok(Math.abs(item.count.y + item.count.height / 2 - item.label.y - item.label.height / 2) < 1);
  }
  await captureLongterm("light", "light");
  await captureLongterm("dark", "dark");
  await send("Emulation.setDeviceMetricsOverride", { width: 800, height: 1000, deviceScaleFactor: 1, mobile: false });
  const medium = await evaluate(`(() => {
    const levels = document.querySelector('.context-levels'), jobs = document.querySelector('#global-jobs');
    return { levels: levels.getBoundingClientRect().width, jobs: jobs.getBoundingClientRect().width,
      rows: new Set(Array.from(levels.children, item => item.getBoundingClientRect().top)).size,
      doc: document.documentElement.scrollWidth, viewport: innerWidth };
  })()`);
  assert.equal(medium.jobs, Math.min(medium.levels, 960));
  assert.ok(medium.rows > 1 && medium.doc <= medium.viewport, `中等屏幕布局异常: ${JSON.stringify(medium)}`);
  await evaluate(`document.querySelector('.context-longterm-section').scrollIntoView({ block: 'start' })`);
  const mediumShot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync("artifacts/global-context-levels-medium.png", Buffer.from(mediumShot.data, "base64"));
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const narrowLayout = await evaluate(`(() => {
    const section = document.querySelector('.context-longterm-section');
    const jobs = document.querySelector('.context-tasks-section');
    const overflow = Array.from(section.querySelectorAll('.context-level'), item => item.scrollWidth > item.clientWidth);
    return { doc:document.documentElement.scrollWidth, viewport:innerWidth,
      width:section.getBoundingClientRect().width, jobs:jobs.getBoundingClientRect().width, overflow };
  })()`);
  assert.ok(narrowLayout.doc <= narrowLayout.viewport && !narrowLayout.overflow.includes(true), `窄屏层级溢出: ${JSON.stringify(narrowLayout)}`);
  assert.equal(narrowLayout.width, narrowLayout.jobs);
  await captureLongterm("mobile", "light");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1300, deviceScaleFactor: 1, mobile: false });

  await evaluate(`document.querySelector('.context-level[data-level="2"]').focus()`);
  assert.equal(await evaluate("document.activeElement.dataset.level"), "2");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  assert.equal(await evaluate(`document.querySelector('#context-detail-dialog[open] h2')?.textContent`), "L2 长期压缩块");
  assert.match(await evaluate(`document.querySelector('#context-detail-dialog details').textContent`), /人物引用.*小林.*成员-123456abcdef/);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  await evaluate(`document.querySelector('.context-job-row[data-tone="error"]').click()`);
  assert.match(await evaluate(`document.querySelector('#context-detail-dialog[open]').innerText`), /重试此任务/);
  await evaluate(`document.querySelector('#context-detail-dialog [data-context-close]').click()`);
  await evaluate(`document.querySelector('#context-show-completed').click()`);
  assert.equal(await evaluate(`document.querySelector('#global-jobs .context-job-state').textContent`), "已完成");

  await evaluate(`document.querySelector('${changingCard} .context-session').click()`);
  for (let i = 0; i < 100 && !await evaluate(`document.querySelectorAll('.context-reader-toolbar button').length === 2`); i++) await wait(30);
  await evaluate(`window.confirm = () => false; document.querySelectorAll('.context-reader-toolbar button')[1].click()`);
  assert.equal(clearRequests, 0);
  await evaluate(`window.confirm = () => true; document.querySelectorAll('.context-reader-toolbar button')[1].click()`);
  for (let i = 0; i < 100 && !await evaluate(`document.querySelector('.context-reader-toolbar [role="alert"]')`); i++) await wait(30);
  assert.match(await evaluate(`document.querySelector('.context-reader-toolbar [role="alert"]').textContent`), /清空失败/);
  await evaluate(`document.querySelectorAll('.context-reader-toolbar button')[1].click()`);
  for (let i = 0; i < 100 && await evaluate(`document.querySelector('#context-detail-dialog').open`); i++) await wait(30);
  assert.equal(clearRequests, 2);
  assert.equal(await evaluate(`document.querySelector('#context-detail-dialog').open`), false);
  for (let i = 0; i < 100 && !await evaluate(`document.querySelector('#global-feedback').textContent.includes('已清空')`); i++) await wait(30);
  assert.match(await evaluate(`document.querySelector('#global-feedback').textContent`), /已清空/);

  fixture.blocks = [{...retainedBlock("other-l2", 2), conversationId: "full-1"}];
  await refreshLevels(items => items[1].text.includes("1 块"));
  await evaluate(`document.querySelector('.context-level[data-level="2"]').click()`);
  assert.equal(await evaluate(`document.querySelector('.context-detail-item strong').textContent`), "full / 开发讨论（群聊）");
  assert.equal(await evaluate(`document.querySelector('.context-detail-actions button').textContent`), "清空此上下文");
  await evaluate(`window.confirm = message => { window.clearPrompt = message; return true; }; document.querySelector('.context-detail-actions button').click()`);
  for (let i = 0; i < 100 && await evaluate(`document.querySelector('#context-detail-dialog').open`); i++) await wait(30);
  assert.equal(clearedPath, "/api/v1/context/conversations/full-1");
  assert.match(await evaluate(`window.clearPrompt`), /开发讨论.*短期上下文.*所有层级的长期压缩块/);
  assert.equal(await evaluate(`document.querySelector('#context-detail-dialog').open`), false);

  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const motion = await evaluate(`getComputedStyle(document.querySelector('.context-geo-fill')).transitionDuration`);
  assert.ok(motion.split(",").every(value => parseFloat(value) === 0), `减少动画: ${motion}`);
  console.log("全局上下文视觉与容量状态检查通过（截图使用示例数据）");
} finally {
  socket?.close();
  chrome?.kill();
  await new Promise(resolve => server.close(resolve));
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
