import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeApprovals } from "../apps/web/dist/approval-ui.js";

const sessionPath = "/api/v1/control-session";
const listPath = "/api/v1/approvals";
const resultPath = "/api/v1/approvals/status";
const decisionPath = "/api/v1/approvals/decision";
const connectionError = "无法读取审批，请检查本机控制端连接。";
const forbidden = () => new Response(null, { status: 403 });
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = {
  source: "qq", scope: "private", runId: "run", callId: "call", name: "send",
  providerId: "qq", operation: "发送", targetDescription: "联系人", risk: "需要审批", canApprove: true,
};

function fixture(t, respond) {
  class Element extends EventTarget {
    constructor(tag) { super(); this.tag = tag; }
    textContent = "";
    children = [];
    append(...children) { this.children.push(...children); }
    replaceChildren() { this.children = []; }
    setAttribute() {}
    querySelectorAll(tags) {
      const matchingTags = tags.split(", ");
      return this.children.flatMap(child => [
        ...(matchingTags.includes(child.tag) ? [child] : []), ...child.querySelectorAll(tags),
      ]);
    }
  }
  const card = new Element("div"), connection = new Element("p"), status = new Element("p");
  const page = { hidden: false };
  const elements = { "approval-card": card, "approval-connection-status": connection, "approval-status": status };
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    getElementById: id => elements[id],
    createElement: tag => new Element(tag),
    querySelector: () => page,
  });
  const timeouts = [], intervals = new Map();
  let nextInterval = 0;
  const window = Object.assign(new EventTarget(), {
    setTimeout: callback => timeouts.push(callback),
    setInterval: callback => { intervals.set(++nextInterval, callback); return nextInterval; },
    clearInterval: id => intervals.delete(id),
  });
  const calls = [];
  const fetch = async (input, { method = "GET", headers, signal }) => {
    const url = new URL(input, "http://localhost");
    const request = { url, path: url.pathname, method, token: headers?.["X-Stardust-Control-Token"], signal };
    calls.push(request);
    const response = await respond(request);
    return response instanceof Response ? response : Response.json(response);
  };
  for (const [key, value] of Object.entries({ document, window, fetch })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  let conversation = "original";
  const controller = initializeApprovals(() => conversation);
  return {
    card, status, connection, calls,
    async start() { for (const callback of timeouts.splice(0)) callback(); await tick(); },
    async poll() { for (const callback of intervals.values()) callback(); await tick(); },
    async select(id) { conversation = id; controller.refresh(); await tick(); },
    async showPage(visible) { page.hidden = !visible; window.dispatchEvent(new Event("hashchange")); await this.start(); },
    click(label) {
      const button = card.querySelectorAll("button").find(button => button.textContent === label);
      assert.ok(button && !button.disabled, label);
      button.dispatchEvent(new Event("click"));
    },
  };
}

test("a rotated Core token is refreshed and the unchanged approval list is read immediately", async t => {
  let token = "before-restart";
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return { token };
    assert.equal(request.path, listPath);
    return request.token === token ? { items: [item] } : forbidden();
  });
  await ui.start();
  const initialCard = ui.card.children[0];
  token = "after-restart";
  await ui.poll();
  assert.deepEqual(ui.calls.slice(2).map(({ path, token }) => [path, token]), [
    [listPath, "before-restart"], [sessionPath, undefined], [listPath, "after-restart"],
  ]);
  assert.ok(initialCard);
  assert.equal(ui.card.children[0], initialCard);
  assert.equal(ui.connection.textContent, "");
});

for (const items of [[], [item]]) {
  test(`a network error clears on recovery with an unchanged ${items.length ? "nonempty" : "empty"} list`, async t => {
    let offline = false;
    const ui = fixture(t, request => {
      if (request.path === sessionPath) return { token: "session" };
      if (offline) throw new TypeError("Network error");
      return { items };
    });
    await ui.start();
    const initialCard = ui.card.children[0];
    offline = true;
    await ui.poll();
    assert.equal(ui.connection.textContent, connectionError);
    offline = false;
    await ui.poll();
    assert.equal(ui.connection.textContent, "");
    assert.equal(ui.card.children[0], initialCard);
  });
}

for (const [result, label] of [
  ["completed", "Tool 已完成。"], ["denied", "已拒绝本次操作。"],
  ["cancelled", "请求已取消。"], ["expired", "审批已过期。"],
]) {
  test(`polling while disconnected and after reconnecting preserves the ${result} result`, async t => {
    let decided = false, offline = false;
    const ui = fixture(t, request => {
      if (request.path === sessionPath) return { token: "session" };
      if (offline) return new Response(null, { status: 503 });
      if (request.path === decisionPath) { decided = true; return { ok: true }; }
      if (request.path === resultPath) return { result: { status: result } };
      return { items: decided ? [] : [item] };
    });
    await ui.start();
    ui.click(result === "denied" ? "拒绝" : "允许本次");
    await tick();
    assert.equal(ui.status.textContent, label);
    offline = true;
    await ui.poll();
    assert.equal(ui.connection.textContent, connectionError);
    assert.equal(ui.status.textContent, label);
    offline = false;
    await ui.poll();
    assert.equal(ui.connection.textContent, "");
    assert.equal(ui.status.textContent, label);
  });
}

test("persistent 403 ends the current poll after a single reauthentication and retry", async t => {
  const ui = fixture(t, request => request.path === sessionPath ? { token: "session" } : forbidden());
  await ui.start();
  assert.deepEqual(ui.calls.map(request => request.path), [sessionPath, listPath, sessionPath, listPath]);
  assert.equal(ui.connection.textContent, connectionError);
  await tick();
  assert.equal(ui.calls.length, 4);
  await ui.poll();
  assert.equal(ui.calls.filter(request => request.path === listPath).length, 4);
});

test("the result poll reauthenticates once when Core restarts after the list read", async t => {
  let token = "original", decided = false;
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return { token };
    if (request.path === decisionPath) { decided = true; return { ok: true }; }
    if (request.path === resultPath) {
      token = "rotated";
      return request.token === token ? { result: { status: "completed" } } : forbidden();
    }
    return { items: decided ? [] : [item] };
  });
  await ui.start();
  ui.click("允许本次");
  await tick();
  assert.deepEqual(ui.calls.slice(-3).map(({ path, token }) => [path, token]), [
    [resultPath, "original"], [sessionPath, undefined], [resultPath, "rotated"],
  ]);
  assert.equal(ui.status.textContent, "Tool 已完成。");
  assert.equal(ui.connection.textContent, "");
});

test("a forbidden approval POST is never replayed", async t => {
  let token = "original";
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return { token };
    if (request.path === decisionPath) return forbidden();
    return request.token === token ? { items: [item] } : forbidden();
  });
  await ui.start();
  token = "rotated";
  ui.click("允许本次");
  await tick();
  await ui.poll();
  assert.equal(ui.calls.filter(request => request.method === "POST").length, 1);
  assert.equal(ui.calls.at(-1).token, "rotated");
  assert.match(ui.status.textContent, /^审批未完成/);
  assert.equal(ui.connection.textContent, "");
});

test("an in-flight poll is coalesced and an old conversation's late 403 cannot invalidate a newer token", async t => {
  const old = Promise.withResolvers();
  let sessions = 0;
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return { token: `session-${++sessions}` };
    if (request.url.searchParams.get("conversationId") === "original") return old.promise;
    return { items: [item] };
  });
  await ui.start();
  const originalRead = ui.calls.at(-1);
  await ui.poll();
  assert.equal(ui.calls.length, 2);
  await ui.select("new");
  assert.equal(originalRead.signal.aborted, true);
  old.resolve(forbidden());
  await tick();
  await ui.poll();
  assert.equal(ui.calls.at(-1).url.searchParams.get("conversationId"), "new");
  assert.equal(ui.calls.at(-1).token, "session-1");
  assert.equal(sessions, 1);
  assert.equal(ui.connection.textContent, "");
  assert.match(ui.card.children[0].children[1].textContent, /联系人/);
});

test("leaving the page discards a delayed control session even after returning to the same conversation", async t => {
  const old = Promise.withResolvers();
  let sessions = 0;
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return ++sessions === 1 ? old.promise : { token: "current-token" };
    return { items: [] };
  });
  await ui.start();
  await ui.showPage(false);
  assert.equal(ui.calls[0].signal.aborted, true);
  await ui.showPage(true);
  old.resolve({ token: "stale-token" });
  await tick();
  await ui.poll();
  assert.deepEqual(ui.calls.filter(request => request.path === listPath).map(request => request.token), [
    "current-token", "current-token",
  ]);
});

test("a delayed submission result cannot set the new conversation's approval status", async t => {
  const old = Promise.withResolvers();
  const webItem = { ...item, source: "web", conversationId: "original", requestId: "request" };
  const ui = fixture(t, request => {
    if (request.path === sessionPath) return { token: "session" };
    if (request.path === decisionPath) return old.promise;
    assert.equal(request.path, listPath);
    return { items: request.url.searchParams.get("conversationId") === "original" ? [webItem] : [] };
  });
  await ui.start();
  ui.click("允许本次");
  assert.equal(ui.status.textContent, "正在提交…");
  await ui.select("new");
  old.resolve({ ok: true });
  await tick();
  assert.equal(ui.status.textContent, "");
  assert.equal(ui.calls.at(-1).url.searchParams.get("conversationId"), "new");
  assert.equal(ui.card.children.length, 0);
});
