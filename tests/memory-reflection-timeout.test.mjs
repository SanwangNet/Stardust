import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { routeContextLibrary } from "../apps/server/dist/context-library-api.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { routeMemoryApi } from "../apps/server/dist/memory-api.js";
import { ModelService } from "../apps/server/dist/model.js";

function makeTempDir(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    root,
    dbPath: join(root, "stardust.sqlite"),
    defer: fn => cleanups.push(fn),
  };
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function kickZeroTimers(t, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await flushMicrotasks(10);
    t.mock.timers.tick(0);
  }
  await flushMicrotasks(10);
}

async function advanceClock(t, totalMs, stepMs = 5_000) {
  await kickZeroTimers(t, 4);
  let remaining = totalMs;
  while (remaining > 0) {
    const chunk = Math.min(stepMs, remaining);
    t.mock.timers.tick(chunk);
    remaining -= chunk;
    await kickZeroTimers(t, 5);
  }
}

function parseMessageIds(xml) {
  return [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
}

function parsePersonRef(xml) {
  return /<person\b[^>]*\bref="([^"]+)"/.exec(xml)?.[1] ?? /person="(p_[a-z0-9]+)"/.exec(xml)?.[1] ?? null;
}

function parseSummaryEntries(xml) {
  return [...xml.matchAll(/<summary\b[^>]*\bid="([^"]+)"[^>]*\bversion="(\d+)"/g)].map(m => ({
    id: m[1],
    version: Number(m[2]),
  }));
}

function detectCallKind(userXml) {
  if (userXml.startsWith("<memory-reflection>")) return "memory_synthesize";
  if (userXml.startsWith("<person-impression-reflection>")) return "memory_impression";
  if (userXml.startsWith("<memory-overview-reflection>")) return "memory_overview";
  if (userXml.includes("<short-term>")) return "context_synthesize";
  return "context_organize";
}

function buildValidStructuredOutput(userXml, label = "标准响应") {
  const kind = detectCallKind(userXml);
  if (kind === "memory_synthesize") {
    const ids = parseMessageIds(userXml);
    const pRef = parsePersonRef(userXml);
    if (!ids.length) return JSON.stringify({ operations: [] });
    const content = pRef
      ? `[[person:${pRef}]]完成了${label}记忆沉淀（共 ${ids.length} 条证据，标识 ${ids[0].slice(-6)}）。`
      : `完成了${label}记忆沉淀（共 ${ids.length} 条证据，标识 ${ids[0].slice(-6)}）。`;
    return JSON.stringify({
      operations: [
        {
          type: "create",
          sources: ids,
          ...(pRef ? { kind: "person", subjects: [pRef] } : { kind: "unclassified", subjects: [] }),
          content,
        },
      ],
    });
  }
  if (kind === "memory_impression") {
    return JSON.stringify({
      status: "updated",
      impression: `人物在${label}中展现出稳定清晰的工程协作偏好。`,
    });
  }
  if (kind === "memory_overview") {
    return JSON.stringify({
      overview: `长期记忆概览（${label}）：系统持续跟进跨周期任务进展。`,
    });
  }
  if (kind === "context_synthesize") {
    const ids = parseMessageIds(userXml);
    return JSON.stringify({
      operations: [
        {
          type: "create",
          sources: ids,
          content: `上下文短期综合结果（${label}）。`,
        },
      ],
    });
  }
  parseSummaryEntries(userXml);
  return JSON.stringify({ operations: [] });
}

function createControllableModelService({ mainTimeoutMs = 30_000, handler }) {
  const config = {
    model: {
      baseUrl: "https://mock-provider.example/v1",
      modelId: "main-chat-30s",
      timeoutMs: mainTimeoutMs,
      stream: false,
    },
  };
  const store = {
    loadConfig: () => structuredClone(config),
    saveConfig: next => {
      Object.assign(config, structuredClone(next));
    },
  };
  const secrets = {
    getKey: () => ({ key: "sk-test-secret-token-123456", source: "file", fileKey: "sk-test-secret-token-123456" }),
    saveKey: () => {},
    clearKey: () => {},
  };
  const model = new ModelService(store, secrets, async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    return handler({ url: String(url), init, body, signal: init?.signal });
  });
  return { model, config };
}

function seedQQMessages(store, count, prefix = "测试消息", startIso = "2026-12-06T08:00:00.000Z") {
  const baseMs = Date.parse(startIso);
  const meta = { observedAt: startIso, source: "test" };
  store.people.observeSpaceMember({
    space: {
      providerId: "qq",
      accountId: "bot-timeout",
      spaceType: "group",
      externalId: "conv-timeout-1",
      displayName: "研发讨论组",
      ...meta,
    },
    identity: {
      identityType: "qq_group_member",
      scopeKind: "space",
      externalId: "user-alice",
      displayName: "爱丽丝",
      ...meta,
    },
    membership: { displayName: "爱丽丝", ...meta },
  });
  for (let i = 1; i <= count; i++) {
    store.recordQQ({
      channelId: "qq-bot",
      identityAccountId: "bot-timeout",
      conversationType: "group",
      conversationId: "conv-timeout-1",
      senderId: "user-alice",
      senderName: "爱丽丝",
      messageId: `msg-${prefix}-${i}-${randomUUID().slice(0, 6)}`,
      timestamp: new Date(baseMs + i * 1000).toISOString(),
      content: `${prefix} #${i}：记录重要研发决策与架构演进细节。`,
    });
  }
}

function delayedJsonResponse(payload, delayMs, signal, onAbort) {
  return new Promise((resolve, reject) => {
    let timer;
    const abort = () => {
      clearTimeout(timer);
      onAbort?.();
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      reject(err);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }, delayMs);
  });
}

function createScheduledSseResponse(frames, signal, onAbort) {
  const encoder = new TextEncoder();
  const timers = [];
  let aborted = false;

  const stream = new ReadableStream({
    start(controller) {
      const cleanup = () => {
        while (timers.length) clearTimeout(timers.pop());
      };
      const handleAbort = () => {
        if (aborted) return;
        aborted = true;
        cleanup();
        onAbort?.();
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        try {
          controller.error(err);
        } catch {}
      };
      if (signal?.aborted) {
        handleAbort();
        return;
      }
      signal?.addEventListener("abort", handleAbort, { once: true });

      for (const frame of frames) {
        const timer = setTimeout(() => {
          if (aborted) return;
          if (frame.done) {
            signal?.removeEventListener("abort", handleAbort);
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } else if (typeof frame.raw === "string") {
            controller.enqueue(encoder.encode(frame.raw));
          } else {
            const chunkJson = JSON.stringify({
              model: "reflect-pro",
              choices: [{ delta: { content: frame.text }, finish_reason: frame.finishReason ?? null }],
            });
            controller.enqueue(encoder.encode(`data: ${chunkJson}\n\n`));
          }
        }, frame.atMs);
        timers.push(timer);
      }
    },
    cancel() {
      aborted = true;
      while (timers.length) clearTimeout(timers.pop());
      onAbort?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

test("1 & 2: 主模型 30 秒超时不影响后台反思与上下文压缩，超过旧有 90 秒限制在综合、人物印象、记忆概览三阶段均正常完成", async t => {
  const initialNow = Date.parse("2026-12-06T10:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-independent-");

  const observedCalls = [];
  const stageDelays = {
    memory_synthesize: 160_000, // 160s > 90s old limit & >> 30s main model timeout
    memory_impression: 135_000, // 135s > 90s old limit
    memory_overview: 125_000, // 125s > 90s old limit
    context_synthesize: 140_000, // 140s > 60s old context limit & >> 30s main model timeout
  };

  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userContent = String(body.messages.at(-1)?.content ?? "");
      if (body.model === "main-chat-30s") {
        // Main chat hangs past 30s to prove main model timeout remains 30,000ms
        return delayedJsonResponse({ choices: [{ message: { content: "late reply" } }] }, 60_000, signal);
      }
      const kind = detectCallKind(userContent);
      const delayMs = stageDelays[kind] ?? 120_000;
      observedCalls.push({ kind, model: body.model, stream: body.stream, delayMs, aborted: false });
      const record = observedCalls.at(-1);
      const content = buildValidStructuredOutput(userContent, "超90秒非流式");
      return delayedJsonResponse(
        {
          model: body.model,
          choices: [{ message: { content }, finish_reason: "stop" }],
        },
        delayMs,
        signal,
        () => {
          record.aborted = true;
        },
      );
    },
  });

  // Verify main model chat still times out at 30,000ms
  let mainChatError = null;
  const mainChatPromise = model.chatContext([{ role: "user", content: "你好" }]).catch(err => {
    mainChatError = err;
  });
  await flushMicrotasks();
  await advanceClock(t, 29_000, 5_000);
  assert.equal(mainChatError, null, "Main chat must not time out before 30s");
  await advanceClock(t, 2_000, 1_000);
  await mainChatPromise;
  assert.ok(mainChatError, "Main chat must time out at 30s");
  assert.equal(mainChatError.code, "TIMEOUT");
  assert.equal(mainChatError.diagnostic?.timeoutMs, 30_000);
  assert.equal(mainChatError.diagnostic?.cancelSource, "timeout");

  const store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  defer(() => store.close());

  // Verify default independent timeouts: Context = 180_000ms (180s), Memory = 300_000ms (300s)
  assert.equal(store.library.settings().timeoutMs, 180_000);
  assert.equal(store.memory.settings().timeoutMs, 300_000);

  store.library.configure({
    ...store.library.settings(),
    modelId: "ctx-compress-v1",
    stream: false,
    capacity: 4,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: {
      minRecords: 2,
      minBytes: 10,
      maxWaitMs: 60_000,
      maxRecords: 20,
      maxInputBytes: 64_000,
      maxGapMs: 1_800_000,
    },
  });
  store.memory.configure({
    ...store.memory.settings(),
    autoReflect: false,
    modelId: "reflect-slow-v1",
    stream: false,
  });

  seedQQMessages(store, 3, "长耗时反思");
  store.library.start();
  store.startMemory();

  // 1) Context compression runs for 140s (> 30s main timeout, > 60s old context limit) and completes within 180s default
  await kickZeroTimers(t);
  await advanceClock(t, 95_000, 5_000);
  assert.equal(
    observedCalls.find(c => c.kind === "context_synthesize")?.aborted,
    false,
    "Context compression must survive past 30s and 90s",
  );
  await advanceClock(t, 45_000, 5_000);

  const ctxJob = store.library.overview().jobs.find(j => j.kind === "synthesize");
  assert.ok(ctxJob);
  assert.equal(ctxJob.status, "done");
  const ctxDetail = store.library.jobDetail(ctxJob.id);
  assert.equal(ctxDetail.attemptHistory[0].status, "done");
  assert.equal(ctxDetail.attemptHistory[0].timeoutMs, 180_000);
  assert.equal(ctxDetail.attemptHistory[0].durationMs, 140_000);

  // 2) Memory reflection runs synthesize (160s) -> impression (135s) -> overview (125s), each > 90s
  const { cycleId } = store.memory.reflectNow();
  await kickZeroTimers(t);

  // Advance 100s into synthesize: must still be processing without aborting at 30s or 90s!
  await advanceClock(t, 100_000, 5_000);
  assert.equal(store.memory.cycleDetail(cycleId).cycle.status, "processing");
  assert.equal(observedCalls.find(c => c.kind === "memory_synthesize")?.aborted, false);

  // Advance through synthesize (remaining 60s) + impression (135s) + overview (125s)
  await advanceClock(t, 60_000 + 135_000 + 125_000, 5_000);

  const detail = store.memory.cycleDetail(cycleId);
  assert.equal(detail.cycle.status, "done");
  assert.equal(detail.cycle.batchCount, 1);
  assert.equal(detail.cycle.updatedImpressions, 1);
  assert.equal(detail.cycle.overviewUpdated, true);
  assert.equal(detail.attempts.length, 3);

  const byStage = new Map(detail.attempts.map(a => [a.stage, a]));
  for (const [stage, expectedDuration] of [
    ["synthesize", 160_000],
    ["impression", 135_000],
    ["overview", 125_000],
  ]) {
    const att = byStage.get(stage);
    assert.ok(att, `Expected attempt for stage ${stage}`);
    assert.equal(att.status, "done");
    assert.equal(att.timeoutMs, 300_000, `Stage ${stage} must use memory reflection 300,000ms timeout`);
    assert.equal(att.durationMs, expectedDuration);
    assert.equal(att.cancelSource, null);
  }
  assert.equal(store.memory.overview().runtime.activeEntryCount, 1);
  assert.equal(store.memory.overview().runtime.activeImpressionCount, 1);
  assert.equal(store.memory.overview().memoryOverview.status, "active");
});

test("3 & 4 & 7: 独立超时配置范围校验（10～1800 秒）、流式多帧完整响应、自定义超时生效、输出大小限制与结构化校验保留", async t => {
  const initialNow = Date.parse("2026-12-07T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-stream-config-");

  let responseMode = "stream_slow_valid";
  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userXml = String(body.messages.at(-1)?.content ?? "");
      if (responseMode === "oversized_output") {
        return delayedJsonResponse(
          {
            model: body.model,
            choices: [{ message: { content: "x".repeat(1_050_000) }, finish_reason: "stop" }],
          },
          1_000,
          signal,
        );
      }
      if (responseMode === "invalid_plan") {
        return delayedJsonResponse(
          {
            model: body.model,
            choices: [{ message: { content: JSON.stringify({ operations: [{ type: "unknown_op" }] }) }, finish_reason: "stop" }],
          },
          1_000,
          signal,
        );
      }
      if (responseMode === "hang_forever") {
        return delayedJsonResponse({ choices: [{ message: { content: "{}" } }] }, 999_000, signal);
      }
      assert.equal(body.stream, true, "Expected streaming request");
      const fullJson = buildValidStructuredOutput(userXml, "流式超90秒");
      const p1 = fullJson.slice(0, 18);
      const p2 = fullJson.slice(18, 45);
      const p3 = fullJson.slice(45);
      return createScheduledSseResponse(
        [
          { atMs: 35_000, text: p1 },
          { atMs: 92_000, text: p2 },
          { atMs: 110_000, text: p3, finishReason: "stop" },
          { atMs: 112_000, done: true },
        ],
        signal,
      );
    },
  });

  const store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  defer(() => store.close());

  const callMemoryApi = (method, pathname, body) =>
    routeMemoryApi({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      memory: store.memory,
      index: store.memoryIndex,
      testRetrieval: async () => ({}),
      readBody: async () => body,
    });
  const callContextApi = (method, pathname, body) =>
    routeContextLibrary({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      library: store.library,
      readBody: async () => body,
    });

  // Range validation: 10s (10_000ms) .. 1800s (1_800_000ms)
  const baseMemCfg = store.memory.settings();
  for (const invalidMs of [0, 9_999, 1_800_001, 30_000.5]) {
    const res = await callMemoryApi("PUT", "/api/v1/memory/settings", { ...baseMemCfg, timeoutMs: invalidMs });
    assert.equal(res.status, 400, `Memory timeoutMs=${invalidMs} should be rejected`);
  }
  const baseCtxCfg = store.library.settings();
  for (const invalidMs of [0, 9_999, 1_800_001, 45_000.2]) {
    const res = await callContextApi("PUT", "/api/v1/context/settings", {
      modelId: "ctx-v1",
      synthesisPrompt: "",
      organizePrompt: "",
      stream: true,
      timeoutMs: invalidMs,
      capacity: baseCtxCfg.capacity,
      organizeThreshold: baseCtxCfg.organizeThreshold,
      autoOrganize: false,
      planning: baseCtxCfg.planning,
    });
    assert.equal(res.status, 400, `Context timeoutMs=${invalidMs} should be rejected`);
  }

  // Configure valid custom streaming timeouts: memory = 150s (150_000ms), context = 130s (130_000ms)
  assert.equal(
    (
      await callMemoryApi("PUT", "/api/v1/memory/settings", {
        ...baseMemCfg,
        autoReflect: false,
        modelId: "reflect-stream-v1",
        stream: true,
        timeoutMs: 150_000,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callContextApi("PUT", "/api/v1/context/settings", {
        modelId: "ctx-stream-v1",
        synthesisPrompt: "",
        organizePrompt: "",
        stream: true,
        timeoutMs: 130_000,
        capacity: 4,
        trigger: { type: "count", value: 2 },
        organizeThreshold: 999_999,
        autoOrganize: false,
        planning: {
          minRecords: 2,
          minBytes: 10,
          maxWaitMs: 60_000,
          maxRecords: 20,
          maxInputBytes: 64_000,
          maxGapMs: 1_800_000,
        },
      })
    ).status,
    200,
  );

  seedQQMessages(store, 2, "流式长耗时");
  store.library.start();
  store.startMemory();

  // Streaming context synthesis + manual organize both complete at 112s (> 90s, < 130s)
  await kickZeroTimers(t);
  await advanceClock(t, 115_000, 5_000);
  const synthJob = store.library.overview().jobs.find(j => j.kind === "synthesize");
  assert.equal(synthJob.status, "done");
  assert.equal(store.library.jobDetail(synthJob.id).attemptHistory[0].requestStream, true);
  assert.equal(store.library.jobDetail(synthJob.id).attemptHistory[0].timeoutMs, 130_000);

  const qqScopeId = store.library.overview().scopes.find(s => s.channelId === "qq-bot" && s.entryCount > 0).id;
  const orgJobId = store.library.startOrganize(qqScopeId);
  assert.ok(orgJobId);
  await kickZeroTimers(t);
  await advanceClock(t, 120_000, 5_000);
  assert.equal(store.library.jobDetail(orgJobId).status, "done");
  assert.equal(store.library.jobDetail(orgJobId).attemptHistory[0].timeoutMs, 130_000);

  // Streaming memory reflection across all 3 stages completes at ~112s per stage (< 150s)
  const { cycleId } = store.memory.reflectNow();
  await kickZeroTimers(t);
  await advanceClock(t, 115_000 * 3 + 15_000, 5_000);
  const memDetail = store.memory.cycleDetail(cycleId);
  assert.equal(memDetail.cycle.status, "done");
  assert.equal(memDetail.attempts.length, 3);
  assert.ok(memDetail.attempts.every(a => a.requestStream === true && a.timeoutMs === 150_000));

  // Custom shorter timeout (45s) actually aborts hanging request at 45,000ms (still > 30s main timeout!)
  store.memory.configure({ ...store.memory.settings(), stream: false, timeoutMs: 45_000 });
  responseMode = "hang_forever";
  seedQQMessages(store, 1, "自定义45秒超时", "2026-12-07T02:00:00.000Z");
  const { cycleId: timeoutCycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 44_000, 5_000);
  assert.equal(
    store.memory.cycleDetail(timeoutCycleId).attempts.at(-1).status,
    "processing",
    "Must still be running at 44s (> 30s main timeout, < 45s configured timeout)",
  );
  await advanceClock(t, 1_500, 500);
  const timedOutAttempt = store.memory.cycleDetail(timeoutCycleId).attempts.at(-1);
  assert.equal(timedOutAttempt.status, "failed");
  assert.equal(timedOutAttempt.error, "TIMEOUT");
  assert.equal(timedOutAttempt.timeoutMs, 45_000);
  assert.equal(timedOutAttempt.cancelSource, "timeout");
  assert.equal(timedOutAttempt.errorDiagnostic?.category, "TIMEOUT");
  assert.equal(timedOutAttempt.errorDiagnostic?.timeoutMs, 45_000);
  assert.equal(timedOutAttempt.errorDiagnostic?.cancelSource, "timeout");
  store.memory.cancelCycle(timeoutCycleId);

  // Output size limit (> 1 MB) & structured validation are preserved
  responseMode = "oversized_output";
  const { cycleId: oversizedCycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 1_500, 500);
  const oversizedAtt = store.memory.cycleDetail(oversizedCycleId).attempts.at(-1);
  assert.equal(oversizedAtt.status, "failed");
  assert.equal(oversizedAtt.error, "INVALID_RESPONSE");
  store.memory.cancelCycle(oversizedCycleId);

  responseMode = "invalid_plan";
  const { cycleId: invalidPlanCycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 1_500, 500);
  const invalidAtt = store.memory.cycleDetail(invalidPlanCycleId).attempts.at(-1);
  assert.equal(invalidAtt.status, "failed");
  assert.equal(invalidAtt.error, "INVALID_MEMORY_PLAN");
  assert.ok(invalidAtt.validationError);
  store.memory.cancelCycle(invalidPlanCycleId);
});

test("6 & 10: 流式响应尚未结束时超时不得提交部分 JSON 或部分记忆，且保留同一周期已成功提交的前序批次与游标", async t => {
  const initialNow = Date.parse("2026-12-08T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-no-partial-commit-");

  let memoryBatchCallCount = 0;
  let memoryStreamAborted = false;
  let contextStreamAborted = false;

  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userXml = String(body.messages.at(-1)?.content ?? "");
      const kind = detectCallKind(userXml);
      if (kind === "context_synthesize") {
        const ids = parseMessageIds(userXml);
        const partial = `{"operations":[{"type":"create","sources":${JSON.stringify(ids)},"content":"半截未结束的上下文JSON`;
        return createScheduledSseResponse(
          [
            { atMs: 20_000, text: partial.slice(0, 32) },
            { atMs: 50_000, text: partial.slice(32) },
            // Never sends closing "}]} or [DONE]; stalls until 80s timeout
          ],
          signal,
          () => {
            contextStreamAborted = true;
          },
        );
      }
      if (kind === "memory_synthesize") {
        memoryBatchCallCount++;
        if (memoryBatchCallCount === 1) {
          // Batch 1 completes cleanly in streaming mode
          const full = buildValidStructuredOutput(userXml, "第一批完整提交");
          return createScheduledSseResponse(
            [
              { atMs: 10_000, text: full, finishReason: "stop" },
              { atMs: 12_000, done: true },
            ],
            signal,
          );
        }
        // Batch 2 emits partial JSON chunks and stalls past 95,000ms timeout without [DONE]
        const ids = parseMessageIds(userXml);
        const partial = `{"operations":[{"type":"create","sources":${JSON.stringify(ids)},"people":[],"content":"绝不可入库的半截记忆`;
        return createScheduledSseResponse(
          [
            { atMs: 30_000, text: partial.slice(0, 40) },
            { atMs: 70_000, text: partial.slice(40) },
          ],
          signal,
          () => {
            memoryStreamAborted = true;
          },
        );
      }
      const full = buildValidStructuredOutput(userXml, "派生");
      return createScheduledSseResponse(
        [
          { atMs: 5_000, text: full, finishReason: "stop" },
          { atMs: 6_000, done: true },
        ],
        signal,
      );
    },
  });

  const store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  defer(() => store.close());

  store.library.configure({
    ...store.library.settings(),
    modelId: "ctx-partial-guard",
    stream: true,
    timeoutMs: 80_000,
    capacity: 10,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: {
      minRecords: 2,
      minBytes: 10,
      maxWaitMs: 60_000,
      maxRecords: 20,
      maxInputBytes: 64_000,
      maxGapMs: 1_800_000,
    },
  });
  // Shrink inputBudgetBytes so 6 messages split into >= 2 synthesis batches within one cycle
  store.memory.configure({
    ...store.memory.settings(),
    autoReflect: false,
    modelId: "reflect-partial-guard",
    stream: true,
    timeoutMs: 95_000,
    inputBudgetBytes: 4096,
    reflectionCandidateBudgetBytes: 1024,
  });

  // Seed enough verbose messages so memory reflection splits them into Batch 1 and Batch 2
  for (let i = 1; i <= 8; i++) {
    store.recordQQ({
      channelId: "qq-bot",
      identityAccountId: "bot-partial",
      conversationType: "private",
      conversationId: "conv-partial",
      senderId: "user-bob",
      senderName: "鲍勃",
      messageId: `pmsg-${i}`,
      timestamp: new Date(initialNow + i * 1000).toISOString(),
      content: `第 ${i} 条详细记录：${"跨周期工程设计讨论与状态同步摘要内容。".repeat(16)}`,
    });
  }

  store.library.start();
  store.startMemory();

  // Verify streaming context timeout aborts stream and never commits partial entry
  await flushMicrotasks();
  await advanceClock(t, 82_000, 5_000);
  assert.equal(contextStreamAborted, true);
  const qqScope = store.library.overview().scopes.find(s => s.channelId === "qq-bot");
  assert.equal(store.library.entries(qqScope.id).length, 0, "Partial streaming JSON must never create context entries");
  store.library.cancelJob();

  // Trigger multi-batch memory reflection cycle: Batch 1 commits at 12s, Batch 2 times out at +95s
  const { cycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 15_000, 3_000);
  const afterBatch1 = store.memory.overview();
  assert.equal(afterBatch1.entries.length, 1, "Batch 1 should be committed");
  assert.match(afterBatch1.entries[0].content, /第一批完整提交/);
  const batch1Cursor = afterBatch1.runtime.lastProcessedSequence;
  assert.ok(batch1Cursor > 0 && batch1Cursor < afterBatch1.runtime.maxSequence);

  // Advance 96s so Batch 2 streaming call times out mid-stream
  await advanceClock(t, 96_000, 5_000);
  assert.equal(memoryStreamAborted, true);

  const afterBatch2Timeout = store.memory.overview();
  assert.equal(afterBatch2Timeout.entries.length, 1, "Timed-out streaming Batch 2 must NOT commit partial memory");
  assert.doesNotMatch(JSON.stringify(afterBatch2Timeout.entries), /绝不可入库的半截记忆/);
  assert.equal(
    afterBatch2Timeout.runtime.lastProcessedSequence,
    batch1Cursor,
    "Committed Batch 1 cursor must be preserved while Batch 2 cursor does not advance",
  );

  const cycleDetail = store.memory.cycleDetail(cycleId);
  assert.equal(cycleDetail.cycle.batchCount, 1);
  assert.equal(cycleDetail.cycle.currentCursor, batch1Cursor);
  const attempt2 = cycleDetail.attempts.find(a => a.attemptNumber === 2);
  assert.equal(attempt2.status, "failed");
  assert.equal(attempt2.error, "TIMEOUT");
  assert.equal(attempt2.cancelSource, "timeout");
  assert.equal(attempt2.timeoutMs, 95_000);
});

test("5 & 9: 主动取消、服务关闭与超时在诊断中准确区分，且主动取消不会自动重复发起请求", async t => {
  const initialNow = Date.parse("2026-12-09T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-vs-cancel-");

  let memCalls = 0;
  let ctxCalls = 0;
  let memSignalAborted = false;
  let ctxSignalAborted = false;

  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userXml = String(body.messages.at(-1)?.content ?? "");
      const kind = detectCallKind(userXml);
      if (kind.startsWith("context_")) {
        ctxCalls++;
        return delayedJsonResponse({ choices: [{ message: { content: "{}" } }] }, 500_000, signal, () => {
          ctxSignalAborted = true;
        });
      }
      memCalls++;
      return delayedJsonResponse({ choices: [{ message: { content: "{}" } }] }, 500_000, signal, () => {
        memSignalAborted = true;
      });
    },
  });

  let store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  defer(() => store?.close());

  store.library.configure({
    ...store.library.settings(),
    modelId: "ctx-cancel-v1",
    timeoutMs: 180_000,
    capacity: 6,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: {
      minRecords: 2,
      minBytes: 10,
      maxWaitMs: 60_000,
      maxRecords: 20,
      maxInputBytes: 64_000,
      maxGapMs: 1_800_000,
    },
  });
  store.memory.configure({
    ...store.memory.settings(),
    autoReflect: false,
    modelId: "reflect-cancel-v1",
    timeoutMs: 300_000,
  });

  seedQQMessages(store, 2, "主动取消测试");
  store.library.start();
  store.startMemory();

  const { cycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 20_000, 5_000);
  assert.equal(memCalls, 1);
  assert.equal(ctxCalls, 1);

  const activeCtxJob = store.library.overview().jobs.find(j => j.status === "processing");
  assert.ok(activeCtxJob);

  // Actively cancel both via HTTP API routes
  const cancelMemRes = await routeMemoryApi({
    request: { method: "POST", headers: {} },
    pathname: `/api/v1/memory/cycles/${cycleId}/cancel`,
    query: new URLSearchParams(),
    memory: store.memory,
    index: store.memoryIndex,
    testRetrieval: async () => ({}),
    readBody: async () => ({}),
  });
  assert.equal(cancelMemRes.status, 200);
  assert.equal(cancelMemRes.body.cancelled, true);

  const cancelCtxRes = await routeContextLibrary({
    request: { method: "POST", headers: {} },
    pathname: `/api/v1/context/jobs/${activeCtxJob.id}/cancel`,
    query: new URLSearchParams(),
    library: store.library,
    readBody: async () => ({}),
  });
  assert.equal(cancelCtxRes.status, 200);
  assert.equal(cancelCtxRes.body.cancelled, true);

  await flushMicrotasks();
  assert.equal(memSignalAborted, true);
  assert.equal(ctxSignalAborted, true);

  const cancelledCycle = store.memory.cycleDetail(cycleId);
  assert.equal(cancelledCycle.cycle.status, "cancelled");
  assert.equal(cancelledCycle.cycle.error, "REQUEST_CANCELLED");
  assert.equal(cancelledCycle.attempts[0].status, "cancelled");
  assert.equal(cancelledCycle.attempts[0].error, "REQUEST_CANCELLED");
  assert.equal(cancelledCycle.attempts[0].cancelSource, "manual_cancel");
  assert.equal(cancelledCycle.attempts[0].timeoutMs, 300_000);
  assert.equal(cancelledCycle.attempts[0].errorDiagnostic?.category, "REQUEST_CANCELLED");
  assert.equal(cancelledCycle.attempts[0].errorDiagnostic?.cancelSource, "manual_cancel");
  assert.equal(store.memory.overview().runtime.service.failures, 0);

  const cancelledJob = store.library.jobDetail(activeCtxJob.id);
  assert.equal(cancelledJob.status, "cancelled");
  assert.equal(cancelledJob.error, "REQUEST_CANCELLED");
  assert.equal(cancelledJob.attemptHistory[0].status, "cancelled");
  assert.equal(cancelledJob.attemptHistory[0].error, "REQUEST_CANCELLED");
  assert.equal(cancelledJob.attemptHistory[0].cancelSource, "manual_cancel");
  assert.equal(cancelledJob.attemptHistory[0].timeoutMs, 180_000);

  // Advance 10 minutes: neither cancelled task may auto-retry!
  await advanceClock(t, 600_000, 30_000);
  assert.equal(memCalls, 1, "Manually cancelled reflection cycle must NOT auto-retry");
  assert.equal(ctxCalls, 1, "Manually cancelled context job must NOT auto-retry");

  // Service shutdown while in-flight records cancelSource = 'service_shutdown'
  const { cycleId: shutdownCycleId } = store.memory.reflectNow();
  await flushMicrotasks();
  await advanceClock(t, 5_000, 1_000);
  assert.equal(memCalls, 2);
  store.close();
  store = undefined;

  const rawDb = new DatabaseSync(dbPath);
  const shutdownAtt = rawDb
    .prepare("SELECT status, error, cancel_source AS cancelSource FROM memory_attempts WHERE cycle_id=? ORDER BY attempt_number DESC LIMIT 1")
    .get(shutdownCycleId);
  rawDb.close();
  assert.equal(shutdownAtt.status, "cancelled");
  assert.equal(shutdownAtt.error, "INTERRUPTED");
  assert.equal(shutdownAtt.cancelSource, "service_shutdown");
});

test("8: 连续超时失败达到上限后停止自动重试，服务重启不重置连续失败计数，且连续中断崩溃循环自动暂停", async t => {
  const initialNow = Date.parse("2026-12-10T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-retry-cap-");

  let memCalls = 0;
  let ctxCalls = 0;
  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userXml = String(body.messages.at(-1)?.content ?? "");
      if (detectCallKind(userXml).startsWith("context_")) {
        ctxCalls++;
      } else {
        memCalls++;
      }
      return delayedJsonResponse({ choices: [{ message: { content: "{}" } }] }, 999_000, signal);
    },
  });

  const openStore = () =>
    new ConversationService(model, dbPath, undefined, undefined, {
      memoryClock: () => Date.now(),
      contextClock: () => Date.now(),
    });

  let store = openStore();
  defer(() => store?.close());

  store.library.configure({
    ...store.library.settings(),
    modelId: "ctx-fail-cap",
    timeoutMs: 20_000,
    capacity: 6,
    trigger: { type: "count", value: 2 },
    autoOrganize: false,
    planning: {
      minRecords: 2,
      minBytes: 10,
      maxWaitMs: 60_000,
      maxRecords: 20,
      maxInputBytes: 64_000,
      maxGapMs: 1_800_000,
    },
  });
  store.memory.configure({
    ...store.memory.settings(),
    autoReflect: true,
    intervalHours: 72,
    modelId: "reflect-fail-cap",
    timeoutMs: 20_000,
  });

  seedQQMessages(store, 2, "连续失败上限");
  store.library.start();
  store.startMemory();
  const { cycleId } = store.memory.reflectNow();
  await flushMicrotasks();

  // Drive first 3 timeouts:
  // Attempt 1: 20s timeout + 5s backoff
  // Attempt 2: 20s timeout + 10s backoff
  // Attempt 3: 20s timeout -> enters 20s backoff (total ~80s; stop at 78s while in backoff #3)
  await advanceClock(t, 78_000, 2_000);
  assert.equal(memCalls, 3);
  assert.equal(store.memory.overview().runtime.service.failures, 3);
  assert.equal(ctxCalls, 3);

  // Restart service after 3 failures: failure count MUST NOT reset to 0!
  store.close();
  store = openStore();
  assert.equal(
    store.memory.overview().runtime.service.failures,
    3,
    "Restarting service must NOT unconditionally reset memory consecutive failure count",
  );
  const rawSvcBefore = store.db.prepare("SELECT failures, state FROM context_library_service WHERE id=1").get();
  assert.equal(rawSvcBefore.failures, 3, "Restarting service must NOT reset context consecutive failure count");

  store.library.start();
  store.startMemory();
  await flushMicrotasks();

  // Drive remaining 3 timeouts (Attempts 4, 5, 6):
  // Remaining backoff #3 (~17s) + Attempt 4 (20s) + backoff 40s + Attempt 5 (20s) + backoff 80s + Attempt 6 (20s) = ~197s
  await advanceClock(t, 240_000, 5_000);

  assert.equal(memCalls, 6, "Memory reflection must stop at 6 consecutive timeouts");
  assert.equal(store.memory.overview().runtime.service.state, "recovery_paused");
  assert.equal(store.memory.overview().runtime.service.failures, 6);
  assert.equal(store.memory.overview().runtime.service.retryAt, null);

  assert.equal(ctxCalls, 6, "Context compression must stop at 6 consecutive timeouts");
  assert.equal(store.library.overview().service.state, "recovery_paused");
  assert.equal(store.library.overview().service.retryAt, null);

  // Advance 100 hours (past 72h periodic auto-reflection!) and restart again: STILL zero new calls!
  await advanceClock(t, 100 * 3_600_000, 3_600_000);
  store.close();
  store = openStore();
  store.library.start();
  store.startMemory();
  await flushMicrotasks();
  await advanceClock(t, 120_000, 10_000);

  assert.equal(memCalls, 6, "Paused memory service must never auto-retry across schedule ticks or restarts");
  assert.equal(ctxCalls, 6, "Paused context service must never auto-retry across restarts");
  assert.equal(store.memory.cycleDetail(cycleId).attempts.length, 6);

  // Verify crash-loop protection: 3 consecutive mid-flight INTERRUPTED restarts pause service automatically
  store.memory.cancelCycle(cycleId);
  store.memory.reflectNow(); // resets service_state to idle and starts new manual cycle
  await flushMicrotasks();
  await advanceClock(t, 2_000, 1_000);
  assert.equal(memCalls, 7);

  for (let crash = 1; crash <= 2; crash++) {
    store.close();
    store = openStore();
    store.startMemory();
    await flushMicrotasks();
    await advanceClock(t, 2_000, 1_000);
  }
  assert.equal(memCalls, 9);
  // 3rd mid-flight restart causes 3 trailing consecutive INTERRUPTED attempts -> pauses on startup without 4th call!
  store.close();
  store = openStore();
  store.startMemory();
  await flushMicrotasks();
  await advanceClock(t, 60_000, 10_000);
  assert.equal(memCalls, 9, "3 consecutive mid-flight INTERRUPTED restarts must pause automatic retries");
  assert.equal(store.memory.overview().runtime.service.state, "recovery_paused");
  assert.equal(store.memory.overview().runtime.service.category, "INTERRUPTED");
});

test("10: 兼容旧版无 timeoutMs 配置与 12 月 6 日 17 次 ~30000ms 失败反思周期，保留已有记忆与历史游标并平滑恢复", async t => {
  const initialNow = Date.parse("2026-12-11T10:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: initialNow });
  const { dbPath, defer } = makeTempDir(t, "timeout-legacy-compat-");

  const { model } = createControllableModelService({
    mainTimeoutMs: 30_000,
    handler: ({ body, signal }) => {
      const userXml = String(body.messages.at(-1)?.content ?? "");
      const content = buildValidStructuredOutput(userXml, "历史故障恢复");
      // Takes 115s (> 90s old hardcoded cap, >> 30s main model timeout)
      return delayedJsonResponse(
        {
          model: body.model,
          choices: [{ message: { content }, finish_reason: "stop" }],
        },
        115_000,
        signal,
      );
    },
  });

  // Step 1: Create baseline DB with pre-existing committed memory + new unreflected messages
  let store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  seedQQMessages(store, 2, "历史已沉淀批次", "2026-12-01T08:00:00.000Z");
  store.memory.configure({
    ...store.memory.settings(),
    autoReflect: false,
    modelId: "reflect-v1",
  });
  store.startMemory();
  const { cycleId: oldDoneCycleId } = store.memory.reflectNow();
  await kickZeroTimers(t);
  await advanceClock(t, 115_000 * 3, 5_000);
  assert.equal(store.memory.cycleDetail(oldDoneCycleId).cycle.status, "done");

  const preservedMemoryId = store.memory.overview().entries[0].id;
  const preservedMemoryContent = store.memory.overview().entries[0].content;
  const preservedCursor = store.memory.overview().runtime.lastProcessedSequence;
  assert.ok(preservedCursor > 0);

  // Add new messages after Dec 6 that failed 17 times around ~30,000ms
  seedQQMessages(store, 2, "12月6日待恢复批次", "2026-12-06T08:00:00.000Z");
  const targetSeq = store.memory.overview().runtime.maxSequence;
  store.close();
  store = undefined;

  // Step 2: Simulate legacy agent_settings JSON (without timeoutMs) & Dec 6 17-attempt failed cycle
  const legacyCycleId = "dec06-failed-cycle-17";
  const rawDb = new DatabaseSync(dbPath);
  const rawMemCfg = JSON.parse(rawDb.prepare("SELECT value FROM agent_settings WHERE key='memory.v1'").get().value);
  delete rawMemCfg.timeoutMs;
  rawDb.prepare("UPDATE agent_settings SET value=? WHERE key='memory.v1'").run(JSON.stringify(rawMemCfg));

  const rawCtxCfg = JSON.parse(rawDb.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  delete rawCtxCfg.timeoutMs;
  rawDb.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(rawCtxCfg));

  rawDb
    .prepare(
      `INSERT INTO memory_cycles(
        id, trigger_kind, status, start_cursor, current_cursor, target_sequence,
        phase, snapshot, batch_count, updated_impressions, overview_updated, failures, error, created_at, started_at, finished_at
      ) VALUES(?, 'scheduled', 'failed', ?, ?, ?, 'synthesize', '{}', 0, 0, 0, 17, 'TIMEOUT', '2026-12-06T09:00:00.000Z', '2026-12-06T09:00:00.000Z', '2026-12-11T08:00:00.000Z')`,
    )
    .run(legacyCycleId, preservedCursor, preservedCursor, targetSeq);

  for (let n = 1; n <= 17; n++) {
    rawDb
      .prepare(
        `INSERT INTO memory_attempts(
          id, cycle_id, attempt_number, stage, model_id, request_stream, duration_ms, status, input_bytes, error, started_at, finished_at
        ) VALUES(?, ?, ?, 'synthesize', 'reflect-v1', 0, ?, 'failed', 18400, 'TIMEOUT', '2026-12-06T09:00:00.000Z', '2026-12-06T09:00:30.000Z')`,
      )
      .run(`legacy-att-${n}`, legacyCycleId, n, 29_980 + (n % 40));
  }
  rawDb
    .prepare(
      "UPDATE memory_state SET service_state='recovery_paused', service_category='TIMEOUT', service_failures=17, service_retry_at=NULL WHERE id=1",
    )
    .run();
  rawDb.close();

  // Step 3: Re-open ConversationService -> legacy configs receive 180s / 300s defaults, existing memories & cursors intact
  store = new ConversationService(model, dbPath, undefined, undefined, {
    memoryClock: () => Date.now(),
    contextClock: () => Date.now(),
  });
  defer(() => store?.close());

  assert.equal(store.library.settings().timeoutMs, 180_000, "Legacy context config must default to 180,000ms");
  assert.equal(store.memory.settings().timeoutMs, 300_000, "Legacy memory config must default to 300,000ms");
  assert.equal(store.memory.overview().runtime.lastProcessedSequence, preservedCursor);
  assert.equal(store.memory.overview().entries.length, 1);
  assert.equal(store.memory.overview().entries[0].id, preservedMemoryId);
  assert.equal(store.memory.overview().entries[0].content, preservedMemoryContent);
  assert.equal(store.memory.cycleDetail(legacyCycleId).attempts.length, 17);

  // Step 4: Retry the failed Dec 6 cycle -> succeeds even with 115s model latency and 30s main model timeout!
  store.startMemory();
  store.memory.retryCycle(legacyCycleId);
  await kickZeroTimers(t);
  await advanceClock(t, 115_000 * 3, 5_000);

  const recovered = store.memory.cycleDetail(legacyCycleId);
  assert.equal(recovered.cycle.status, "done");
  assert.equal(recovered.cycle.batchCount, 1);
  assert.equal(recovered.attempts.length, 20); // 17 historical + 3 successful stages (synthesize, impression, overview)
  for (const attNo of [18, 19, 20]) {
    const att = recovered.attempts.find(a => a.attemptNumber === attNo);
    assert.equal(att.status, "done");
    assert.equal(att.timeoutMs, 300_000);
    assert.equal(att.durationMs, 115_000);
  }

  const finalOverview = store.memory.overview();
  assert.equal(finalOverview.runtime.lastProcessedSequence, targetSeq);
  assert.equal(finalOverview.entries.length, 2, "Existing memory is preserved alongside newly synthesized memory");
  assert.ok(finalOverview.entries.some(e => e.id === preservedMemoryId));
});
