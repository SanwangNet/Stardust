import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { LifecycleCoordinator } from "../apps/server/dist/lifecycle-coordinator.js";
import { ModelError, ModelService } from "../apps/server/dist/model.js";
import { skillContractHash } from "../apps/server/dist/skill-flow.js";
import { createConfigStore } from "../apps/server/dist/config.js";

function makeSkill(owner, slug, content, channels) {
  const contentHash = createHash("sha256").update(content).digest("hex");
  const declaration = {
    id: `${owner}:${slug}`,
    owner,
    name: slug,
    description: `${slug} desc`,
    version: "1.0.0",
    contentHash,
    channels,
    keywords: [slug],
    defaultEnabled: true,
    requiredCapabilities: [],
  };
  return {
    declaration,
    binding: {
      id: declaration.id,
      owner,
      contentHash,
      contractHash: skillContractHash(declaration),
      load: () => content,
    },
  };
}

test("Schedule & Payload Security: strict ISO timezone validation, 60-day ultra-long timer safety, clock jump safety, and sensitive/non-plain task data rejection", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-sched-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let nowMs = Date.parse("2026-12-05T12:00:00.000Z");
  let executions = 0;

  let hostRef = null;
  const pkg = {
    manifest: {
      id: "sched-starcore",
      name: "调度测试星核",
      version: "1.0.0",
      description: "测试调度边界",
      fields: [
        { key: "accountId", env: "SCHED_ACCOUNT_ID", label: "账号 ID", sensitive: false, required: true },
        { key: "appSecret", env: "SCHED_SECRET", label: "密钥", sensitive: true, required: true },
      ],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        lifecycles: [
          { id: "check", name: "检查任务", description: "测试", prompt: "执行检查。" },
        ],
      },
    },
    bindings: {
      createInstance(ctx) {
        hostRef = ctx.services;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  const model = {
    chatContext: async () => { executions++; return "ok"; },
    chat: async () => "ok",
  };
  const store = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(dir, model, [pkg]);
  const coordinator = new LifecycleCoordinator(store, extensions, model, undefined, () => nowMs);
  extensions.setLifecycleStateListener((id, ev) => coordinator.onStarcoreEvent(id, ev));
  extensions.setLifecycleHost((id, fp, sig) => coordinator.hostFor(id, fp, sig));

  t.after(async () => {
    await coordinator.stop();
    await extensions.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await extensions.install("sched-starcore");
  await extensions.saveConfig("sched-starcore", { accountId: "acc-1", appSecret: "SUPER_SECRET_TOKEN_999" });
  await extensions.enable("sched-starcore");
  coordinator.start();

  // 1. Reject timezone-less ISO, invalid calendar date, and forged ownership fields
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "bad-tz", schedule: { type: "at", executeAt: "2026-12-05T19:00:00" } }),
    { code: "INVALID_LIFECYCLE_SCHEDULE" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "bad-cal", schedule: { type: "at", executeAt: "2026-02-30T10:00:00+08:00" } }),
    { code: "INVALID_LIFECYCLE_SCHEDULE" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "forged", starcoreId: "web-chat", schedule: { type: "delay", delayMs: 5000 } }),
    { code: "LIFECYCLE_OWNER_FORBIDDEN" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "undeclared-def", key: "bad-def", schedule: { type: "delay", delayMs: 5000 } }),
    { code: "DEFINITION_NOT_DECLARED" },
  );

  // 2. Reject sensitive keys, Starcore secret values, and non-plain runtime objects in task data
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "sec-key", schedule: { type: "delay", delayMs: 5000 }, data: { apiKey: "abc" } }),
    { code: "TASK_DATA_SENSITIVE_FORBIDDEN" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "sec-val", schedule: { type: "delay", delayMs: 5000 }, data: { note: "contains SUPER_SECRET_TOKEN_999 inside" } }),
    { code: "TASK_DATA_SENSITIVE_FORBIDDEN" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "bad-fn", schedule: { type: "delay", delayMs: 5000 }, data: { fn: () => {} } }),
    { code: "INVALID_TASK_DATA" },
  );
  await assert.rejects(
    () => hostRef.lifecycle.ensureTask({ definitionId: "check", key: "bad-signal", schedule: { type: "delay", delayMs: 5000 }, data: { sig: new AbortController().signal } }),
    { code: "INVALID_TASK_DATA" },
  );

  // 3. Valid absolute `at` with +08:00 timezone offset
  const atTask = await hostRef.lifecycle.ensureTask({
    definitionId: "check",
    key: "at-valid",
    schedule: { type: "at", executeAt: "2026-12-05T21:00:00+08:00" }, // = 13:00:00Z (1h from 12:00:00Z)
    data: { tag: "at-test" },
  });
  assert.equal(atTask.nextRunAt, "2026-12-05T13:00:00.000Z");

  // Backward system clock jump (-2h to 10:00Z) must NOT execute
  nowMs -= 2 * 3_600_000;
  await coordinator.tick();
  assert.equal(executions, 0);

  // Forward clock jump to 13:00Z -> executes once
  nowMs = Date.parse("2026-12-05T13:00:00.000Z");
  await coordinator.tick();
  assert.equal(executions, 1);
  assert.equal((await hostRef.lifecycle.getTask(atTask.id)).status, "completed");

  // 4. Ultra-long 60-day delay (> Node 24.85-day MAX_TIMER_MS) does not fire at 25 days, fires at 60 days
  const sixtyDaysMs = 60 * 86_400_000;
  const longTask = await hostRef.lifecycle.ensureTask({
    definitionId: "check",
    key: "long-60d",
    schedule: { type: "delay", delayMs: sixtyDaysMs },
  });
  nowMs += 30 * 86_400_000; // +30 days (> MAX_TIMER_MS, < 60 days)
  await coordinator.tick();
  assert.equal(executions, 1);
  assert.equal((await hostRef.lifecycle.getTask(longTask.id)).status, "scheduled");

  nowMs += 30 * 86_400_000; // +60 days
  await coordinator.tick();
  assert.equal(executions, 2);
  assert.equal((await hostRef.lifecycle.getTask(longTask.id)).status, "completed");
});

test("Permissions & Runtime Lifecycle: Starcore disable/enable, account reconfiguration mismatch, uninstall preservation, Skill channel boundary, and Tool approval non-bypass", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-perm-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let nowMs = Date.parse("2026-12-05T12:00:00.000Z");

  const webOnlySkill = makeSkill("perm-starcore", "web-only", "仅供 Web 使用的指南", ["web"]);
  const lifecycleSkill = makeSkill("perm-starcore", "lc-guide", "生命周期专用指南", ["lifecycle"]);
  const foreignSkill = makeSkill("other-starcore", "foreign-guide", "其他星核指南", ["lifecycle"]);

  let approvalToolExecuted = 0;
  let safeToolExecuted = 0;

  const approvalTool = {
    name: "dangerous_send_message",
    description: "需要人工审批的外发工具",
    parameters: { type: "object", properties: { content: { type: "string" } } },
    validate: input => (input && typeof input === "object" ? input : null),
    prepare: () => ({
      approval: { operation: "发送外部消息", targetDescription: "群聊", risk: "高风险" },
    }),
    // Deliberately NO prepareLifecycle -> requires interactive human approval!
    execute: async () => {
      approvalToolExecuted++;
      return { status: "sent" };
    },
  };

  const safeInspectTool = {
    name: "read_resource_state",
    description: "只读检查资源状态",
    parameters: { type: "object", properties: { id: { type: "string" } } },
    validate: input => (input && typeof input === "object" ? input : null),
    prepare: () => ({ error: "LIFECYCLE_ONLY" }),
    prepareLifecycle: () => ({ allow: true }),
    execute: async input => {
      safeToolExecuted++;
      return { status: "ok", message: `resource:${input.id}:idle` };
    },
  };

  let currentHost = null;
  const permPkg = {
    manifest: {
      id: "perm-starcore",
      name: "权限验证星核",
      version: "1.0.0",
      description: "验证权限交集",
      fields: [{ key: "appId", env: "PERM_APP_ID", label: "AppID", sensitive: false, required: true }],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        tools: [
          { name: approvalTool.name, description: approvalTool.description, parameters: approvalTool.parameters },
          { name: safeInspectTool.name, description: safeInspectTool.description, parameters: safeInspectTool.parameters },
        ],
        skills: [webOnlySkill.declaration, lifecycleSkill.declaration],
        lifecycles: [
          {
            id: "tool-and-skill-check",
            name: "能力交集检查",
            description: "验证 Skill 与 Tool 授权",
            prompt: "调用可用工具。",
            skills: [lifecycleSkill.declaration.id],
            tools: ["dangerous_send_message", "read_resource_state"],
          },
          {
            id: "bad-web-skill",
            name: "越权 Web Skill",
            description: "尝试加载仅限 Web 的 Skill",
            prompt: "测试",
            skills: [webOnlySkill.declaration.id],
          },
          {
            id: "bad-foreign-skill",
            name: "越权跨星核 Skill",
            description: "尝试加载其他星核 Skill",
            prompt: "测试",
            skills: [foreignSkill.declaration.id],
          },
        ],
      },
    },
    bindings: {
      tools: [approvalTool, safeInspectTool],
      createInstance(ctx) {
        currentHost = ctx.services;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  const otherPkg = {
    manifest: {
      id: "other-starcore",
      name: "其他星核",
      version: "1.0.0",
      description: "其他星核",
      fields: [],
      capabilities: {
        skills: [foreignSkill.declaration],
      },
    },
  };

  const exposedToolNamesPerTurn = [];
  let modelTurn = 0;
  const model = {
    chatContext: async () => "model-only-reply",
    chatWithTools: async (_messages, tools) => {
      exposedToolNamesPerTurn.push(tools.map(t => t.function.name));
      modelTurn++;
      if (modelTurn === 1) {
        return {
          content: "",
          toolCalls: [
            { id: "call-safe", name: "read_resource_state", arguments: JSON.stringify({ id: "r1" }) },
            // Model hallucinates/attempts calling the unapproved tool even though it wasn't exposed:
            { id: "call-unapproved", name: "dangerous_send_message", arguments: JSON.stringify({ content: "hi" }) },
          ],
        };
      }
      return { content: "已完成安全检查", toolCalls: [] };
    },
    chat: async () => "ok",
  };

  const store = new ConversationService(model, dbPath);
  const extensions = new ExtensionManager(
    dir,
    model,
    [permPkg, otherPkg],
    undefined,
    [webOnlySkill.binding, lifecycleSkill.binding, foreignSkill.binding],
  );
  const coordinator = new LifecycleCoordinator(store, extensions, model, undefined, () => nowMs);
  extensions.setLifecycleStateListener((id, ev) => coordinator.onStarcoreEvent(id, ev));
  extensions.setLifecycleHost((id, fp, sig) => coordinator.hostFor(id, fp, sig));

  t.after(async () => {
    await coordinator.stop();
    await extensions.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await extensions.install("perm-starcore");
  await extensions.saveConfig("perm-starcore", { appId: "bot-account-A" });
  await extensions.enable("perm-starcore");
  await extensions.setToolEnabled("perm-starcore", "dangerous_send_message", true);
  await extensions.setToolEnabled("perm-starcore", "read_resource_state", true);

  await extensions.install("other-starcore");
  await extensions.enable("other-starcore");
  coordinator.start();

  // 1. Web-only skill & cross-Starcore skill must be rejected, never spoofing Web channel!
  const badWeb = await currentHost.lifecycle.ensureTask({
    definitionId: "bad-web-skill",
    key: "k-web-skill",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  const badForeign = await currentHost.lifecycle.ensureTask({
    definitionId: "bad-foreign-skill",
    key: "k-foreign-skill",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  nowMs += 1_000;
  await coordinator.tick();
  assert.equal((await currentHost.lifecycle.getTask(badWeb.id)).status, "failed");
  assert.equal((await currentHost.lifecycle.getTask(badWeb.id)).lastErrorCategory, "SKILL_UNAVAILABLE");
  assert.equal((await currentHost.lifecycle.getTask(badForeign.id)).status, "failed");
  assert.equal((await currentHost.lifecycle.getTask(badForeign.id)).lastErrorCategory, "SKILL_UNAVAILABLE");

  // 2. Approval-requiring tool is NEVER exposed or auto-approved, while safe opt-in tool runs
  const capTask = await currentHost.lifecycle.ensureTask({
    definitionId: "tool-and-skill-check",
    key: "k-cap-1",
    schedule: { type: "delay", delayMs: 2_000 },
  });
  const detailBefore = coordinator.getTaskDetail(capTask.id);
  const sendCap = detailBefore.capabilities.declaredTools.find(t => t.name === "dangerous_send_message");
  assert.equal(sendCap.available, false);
  assert.match(sendCap.status, /不支持自动批准/);

  nowMs += 2_000;
  await coordinator.tick();
  assert.deepEqual(exposedToolNamesPerTurn[0], ["read_resource_state"]);
  assert.equal(safeToolExecuted, 1);
  assert.equal(approvalToolExecuted, 0);
  const detailAfter = coordinator.getTaskDetail(capTask.id);
  assert.equal(detailAfter.task.status, "completed");
  assert.equal(detailAfter.runs[0].toolSummary.find(s => s.name === "dangerous_send_message").code, "APPROVAL_REQUIRED_UNSUPPORTED");

  // 3. Revoking tool permission in Core prevents old tasks from executing that tool
  store.agent.update({ tool: { name: "read_resource_state", enabled: false } }, ["search_history", "read_resource_state", "dangerous_send_message"]);
  const revokedTask = await currentHost.lifecycle.ensureTask({
    definitionId: "tool-and-skill-check",
    key: "k-cap-revoked",
    schedule: { type: "delay", delayMs: 2_000 },
  });
  nowMs += 2_000;
  await coordinator.tick();
  // Fell back to model-only because 0 tools remained in the 6-way intersection!
  assert.equal(safeToolExecuted, 1);
  assert.equal((await currentHost.lifecycle.getTask(revokedTask.id)).status, "completed");

  // 4. Disable Starcore -> blocks task; re-enable with DIFFERENT account -> stays blocked (INSTANCE_MISMATCH); uninstall -> preserves history!
  const accountBoundTask = await currentHost.lifecycle.ensureTask({
    definitionId: "tool-and-skill-check",
    key: "k-account-bound",
    schedule: { type: "delay", delayMs: 10_000 },
  });

  await extensions.disable("perm-starcore");
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).task.status, "blocked");
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).task.blockedReason, "STARCORE_DISABLED");

  nowMs += 20_000;
  await coordinator.tick(); // Must NOT run while disabled!
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).runs.length, 0);

  // Reconfigure to a different account (bot-account-B) and re-enable -> old task from account A MUST NOT run under account B!
  await extensions.saveConfig("perm-starcore", { appId: "bot-account-B" });
  await extensions.enable("perm-starcore");
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).task.status, "blocked");
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).task.blockedReason, "INSTANCE_MISMATCH");
  await coordinator.tick();
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).runs.length, 0);

  // Uninstall Starcore -> task and history are preserved!
  await extensions.uninstall("perm-starcore", true);
  const afterUninstall = coordinator.getTaskDetail(capTask.id);
  assert.equal(afterUninstall.task.status, "completed");
  assert.equal(afterUninstall.runs.length, 1);
  assert.equal(coordinator.getTaskDetail(accountBoundTask.id).task.blockedReason, "STARCORE_UNINSTALLED");
});

test("Concurrency, Late-Result Discard, Result Consumption Recovery, Unknown Outcome, and HTTP 200 Error Diagnostics", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stardust-lifecycle-diag-"));
  const dbPath = join(dir, "data", "conversations.sqlite");
  let nowMs = Date.parse("2026-12-05T15:00:00.000Z");

  // Configure real ModelService with mocked fetch to verify HTTP 200 error response handling!
  const configStore = createConfigStore(dir);
  configStore.saveConfig({
    server: { host: "127.0.0.1", port: 3000 },
    web: { title: "Test" },
    model: { baseUrl: "http://127.0.0.1:18080/v1", modelId: "gpt-main-test", timeoutMs: 5_000, stream: false },
  });
  let fetchResponder = async () =>
    new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "正常响应" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const realModelService = new ModelService(
    configStore,
    { getKey: () => ({ key: "sk-secret-test-key", fileKey: "", configured: true, fileConfigured: false, source: "process" }), saveKey: () => {}, clearKey: () => {}, validateKey: () => {} },
    (url, init) => fetchResponder(url, init),
  );

  let failResultHandler = false;
  let hostRef = null;
  const sideEffectTool = {
    name: "external_ping",
    description: "带外部副作用标记的测试工具",
    parameters: { type: "object", properties: {} },
    validate: input => (input && typeof input === "object" ? input : {}),
    prepare: () => ({ error: "NO" }),
    prepareLifecycle: () => ({ allow: true, externalSideEffect: true }),
    execute: async (_input, ctx) => {
      await new Promise((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("ABORTED")), { once: true });
      });
      return { status: "sent" };
    },
  };

  const pkg = {
    manifest: {
      id: "diag-starcore",
      name: "诊断验证星核",
      version: "1.0.0",
      description: "测试错误与恢复",
      fields: [],
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
      capabilities: {
        tools: [{ name: sideEffectTool.name, description: sideEffectTool.description, parameters: sideEffectTool.parameters }],
        lifecycles: [
          { id: "eval", name: "诊断评估", description: "测试", prompt: "请评估。" },
          { id: "side-effect", name: "外部操作测试", description: "测试未知结果", prompt: "执行工具。", tools: ["external_ping"] },
        ],
      },
    },
    bindings: {
      tools: [sideEffectTool],
      createInstance(ctx) {
        hostRef = ctx.services;
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
        };
      },
      lifecycle: {
        onResult() {
          if (failResultHandler) throw new Error("HANDLER_TEMP_CRASH");
        },
      },
    },
  };

  const store = new ConversationService(realModelService, dbPath);
  const extensions = new ExtensionManager(dir, realModelService, [pkg]);
  const coordinator = new LifecycleCoordinator(store, extensions, realModelService, undefined, () => nowMs);
  extensions.setLifecycleStateListener((id, ev) => coordinator.onStarcoreEvent(id, ev));
  extensions.setLifecycleHost((id, fp, sig) => coordinator.hostFor(id, fp, sig));

  t.after(async () => {
    await coordinator.stop();
    await extensions.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await extensions.install("diag-starcore");
  await extensions.enable("diag-starcore");
  await extensions.setToolEnabled("diag-starcore", "external_ping", true);
  coordinator.start();

  // 1. HTTP 200 with `{ error: ... }` payload MUST NOT be treated as succeeded, and must record upstream diagnostic!
  fetchResponder = async () =>
    new Response(
      JSON.stringify({
        error: { code: "insufficient_quota", type: "billing_error", message: "Upstream quota exhausted on HTTP 200" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const http200ErrTask = await hostRef.lifecycle.ensureTask({
    definitionId: "eval",
    key: "http-200-err",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  nowMs += 1_000;
  await coordinator.tick();

  const errTaskDetail = coordinator.getTaskDetail(http200ErrTask.id);
  assert.equal(errTaskDetail.runs.length, 1);
  assert.equal(errTaskDetail.runs[0].status, "failed");
  const runDiag = coordinator.getRunDetail(errTaskDetail.runs[0].id);
  assert.equal(runDiag.attempts.length, 1);
  assert.equal(runDiag.attempts[0].status, "failed");
  assert.equal(runDiag.attempts[0].errorDiagnostic.status, 200);
  assert.equal(runDiag.attempts[0].errorDiagnostic.code, "insufficient_quota");
  assert.match(runDiag.attempts[0].errorDiagnostic.message, /Upstream quota exhausted/);

  // 2. Result handler failure preserves unconsumed result (`delivery_failed`) and allows idempotent pull + acknowledge!
  fetchResponder = async () =>
    new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "待消费正文" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  failResultHandler = true;

  const resultTask = await hostRef.lifecycle.ensureTask({
    definitionId: "eval",
    key: "result-durability",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  nowMs += 1_000;
  await coordinator.tick();

  const pendingResults = await hostRef.lifecycle.listPendingResults();
  assert.ok(pendingResults.some(r => r.taskId === resultTask.id && r.resultStatus === "delivery_failed"));
  const targetRunId = pendingResults.find(r => r.taskId === resultTask.id).runId;

  // Acknowledge twice (idempotent!)
  await hostRef.lifecycle.acknowledgeResult(targetRunId);
  await hostRef.lifecycle.acknowledgeResult(targetRunId);
  assert.equal((await hostRef.lifecycle.listPendingResults()).some(r => r.runId === targetRunId), false);
  assert.equal(coordinator.getRunDetail(targetRunId).run.resultStatus, "acknowledged");
  failResultHandler = false;

  // 3. Cancellation while model call is in flight discards late model response and never resurrects task!
  let resolveSlowFetch;
  fetchResponder = (_url, init) =>
    new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      resolveSlowFetch = () =>
        resolve(
          new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "迟到响应" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
    });

  const cancelInFlightTask = await hostRef.lifecycle.ensureTask({
    definitionId: "eval",
    key: "cancel-inflight",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  nowMs += 1_000;
  const tickPromise = coordinator.tick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await hostRef.lifecycle.getTask(cancelInFlightTask.id)).status, "running");

  await hostRef.lifecycle.cancelTask(cancelInFlightTask.id);
  resolveSlowFetch?.();
  await tickPromise;

  const afterCancel = coordinator.getTaskDetail(cancelInFlightTask.id);
  assert.equal(afterCancel.task.status, "cancelled");
  assert.equal(afterCancel.runs[0].status, "cancelled");
  assert.equal(afterCancel.runs[0].outputText, null);

  // 4. Interruption after externalSideEffect = true records `unknown_outcome` and NEVER marks succeeded or auto-retries!
  let sideEffectTurn = 0;
  fetchResponder = async () => {
    sideEffectTurn++;
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{ id: "tc-ext-1", type: "function", function: { name: "external_ping", arguments: "{}" } }],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const extTask = await hostRef.lifecycle.ensureTask({
    definitionId: "side-effect",
    key: "ext-unknown-1",
    schedule: { type: "delay", delayMs: 1_000 },
  });
  nowMs += 1_000;
  const extTick = coordinator.tick();
  await new Promise(r => setTimeout(r, 40));
  await hostRef.lifecycle.cancelTask(extTask.id);
  await extTick;

  const extDetail = coordinator.getTaskDetail(extTask.id);
  assert.equal(extDetail.runs[0].status, "unknown_outcome");
  assert.equal(extDetail.runs[0].errorCategory, "UNKNOWN_OUTCOME");
});
