import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { routeContextLibrary } from "../apps/server/dist/context-library-api.js";
import { ContextLibraryCoordinator } from "../apps/server/dist/context-library-coordinator.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { readLibraryEntries } from "../apps/server/dist/context-library-reader.js";
import {
  ContextPlanValidationError,
  parseRawContextPlanOutput,
  validateContextPlan,
} from "../apps/server/dist/context-plan.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { qqKeys, recordQQ } from "../apps/server/dist/history-provenance.js";
import { ModelService } from "../apps/server/dist/model.js";

async function until(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(15);
  }
  throw new Error("TIMED_OUT");
}

function expectPlanError(fn, expectedCode) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ContextPlanValidationError, `Expected ContextPlanValidationError (${expectedCode}), got ${caught}`);
  assert.equal(caught.message, "INVALID_CONTEXT_PLAN");
  assert.equal(caught.diagnostic.code, expectedCode);
  return caught.diagnostic;
}

test("Granular context plan diagnostics distinguish all 13 protocol error codes while keeping INVALID_CONTEXT_PLAN category", () => {
  const synthInput = {
    kind: "synthesize",
    records: [
      { id: "rec-1", conversationId: "conv-a", personRefs: ["成员-1111"] },
      { id: "rec-2", conversationId: "conv-a", personRefs: ["成员-2222"] },
      { id: "rec-3", conversationId: "conv-b", personRefs: ["成员-3333"] },
    ],
    entries: [
      { id: "ent-1", conversationId: "conv-a", version: 2, personRefs: ["成员-1111"] },
      { id: "ent-2", conversationId: "conv-b", version: 4, personRefs: ["成员-3333"] },
    ],
  };
  const orgInput = {
    kind: "organize",
    records: [],
    entries: synthInput.entries,
  };

  // 1. EMPTY_MODEL_OUTPUT (0 bytes and whitespace-only)
  const empty0 = expectPlanError(() => parseRawContextPlanOutput(""), "EMPTY_MODEL_OUTPUT");
  assert.match(empty0.message, /0 B/);
  const emptyWs = expectPlanError(() => parseRawContextPlanOutput("   \n\t  "), "EMPTY_MODEL_OUTPUT");
  assert.match(emptyWs.message, /空白字符/);

  // 2. MODEL_OUTPUT_TOO_LARGE
  expectPlanError(() => parseRawContextPlanOutput("x".repeat(24_001), 24_000), "MODEL_OUTPUT_TOO_LARGE");

  // 3. JSON_PARSE_FAILED (Markdown wrapped, truncated, and generic invalid)
  const mdDiag = expectPlanError(
    () => parseRawContextPlanOutput('```json\n{"operations":[]}\n```'),
    "JSON_PARSE_FAILED",
  );
  assert.equal(mdDiag.markdownWrapped, true);
  assert.notEqual(mdDiag.likelyTruncated, true);

  const truncDiag = expectPlanError(
    () => parseRawContextPlanOutput('{"operations":[{"type":"create","sources":["rec-1"],"content":"未闭合'),
    "JSON_PARSE_FAILED",
  );
  assert.equal(truncDiag.likelyTruncated, true);

  // 4. INVALID_ROOT_OBJECT
  expectPlanError(() => validateContextPlan([], synthInput), "INVALID_ROOT_OBJECT");
  expectPlanError(() => validateContextPlan({ operations: [], extra: 1 }, synthInput), "INVALID_ROOT_OBJECT");
  expectPlanError(() => validateContextPlan({ operations: "not-array" }, synthInput), "INVALID_ROOT_OBJECT");

  // 5. INVALID_OPERATION_TYPE
  const badType = expectPlanError(
    () => validateContextPlan({ operations: [{ type: "summarize", sources: ["rec-1"] }] }, synthInput),
    "INVALID_OPERATION_TYPE",
  );
  assert.equal(badType.operationIndex, 0);
  expectPlanError(
    () => validateContextPlan({ operations: [{ type: "forget", target: "ent-1", version: 2 }] }, synthInput),
    "INVALID_OPERATION_TYPE",
  );
  expectPlanError(
    () => validateContextPlan({ operations: [{ type: "create", sources: ["rec-1"], content: "x" }] }, orgInput),
    "INVALID_OPERATION_TYPE",
  );

  // 6. INVALID_OPERATION_FIELDS
  const badFields = expectPlanError(
    () => validateContextPlan({ operations: [{ type: "create", sources: ["rec-1"], content: "x", extraField: true }] }, synthInput),
    "INVALID_OPERATION_FIELDS",
  );
  assert.equal(badFields.operationIndex, 0);
  expectPlanError(
    () => validateContextPlan({ operations: [{ type: "create", sources: [], content: "x" }] }, synthInput),
    "INVALID_OPERATION_FIELDS",
  );
  expectPlanError(
    () => validateContextPlan({ operations: [{ type: "create", sources: ["rec-1", "rec-1"], content: "x" }] }, synthInput),
    "INVALID_OPERATION_FIELDS",
  );

  // 7. UNKNOWN_SOURCE_ID
  const unknownSrc = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [
            { type: "create", sources: ["rec-1", "ghost-source"], content: "有效正文" },
            { type: "omit", sources: ["rec-2", "rec-3"] },
          ],
        },
        synthInput,
      ),
    "UNKNOWN_SOURCE_ID",
  );
  assert.equal(unknownSrc.operationIndex, 0);
  assert.deepEqual(unknownSrc.relatedIds, ["ghost-source"]);

  // 8. UNCOVERED_SOURCE_RECORDS (explicitly lists missing IDs)
  const uncovered = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [{ type: "create", sources: ["rec-1"], content: "只处理了第一条" }],
        },
        synthInput,
      ),
    "UNCOVERED_SOURCE_RECORDS",
  );
  assert.deepEqual(uncovered.uncoveredIds, ["rec-2", "rec-3"]);

  // 9. CONFLICTING_SOURCE_USAGE
  const conflictSrc = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [
            { type: "create", sources: ["rec-1", "rec-2"], content: "保留记录" },
            { type: "omit", sources: ["rec-1", "rec-3"] },
          ],
        },
        synthInput,
      ),
    "CONFLICTING_SOURCE_USAGE",
  );
  assert.equal(conflictSrc.operationIndex, 1);
  assert.deepEqual(conflictSrc.relatedIds, ["rec-1"]);

  // 10. UNKNOWN_ENTRY_ID
  const unknownEntry = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [
            { type: "update", target: "ent-missing", version: 1, sources: ["rec-1", "rec-2"], content: "更新" },
            { type: "omit", sources: ["rec-3"] },
          ],
        },
        synthInput,
      ),
    "UNKNOWN_ENTRY_ID",
  );
  assert.deepEqual(unknownEntry.relatedIds, ["ent-missing"]);

  // 11. ENTRY_VERSION_MISMATCH
  const verMismatch = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [
            { type: "update", target: "ent-1", version: 1, sources: ["rec-1", "rec-2"], content: "旧版本号" },
            { type: "omit", sources: ["rec-3"] },
          ],
        },
        synthInput,
      ),
    "ENTRY_VERSION_MISMATCH",
  );
  assert.equal(verMismatch.expectedVersion, 2);
  assert.equal(verMismatch.actualVersion, 1);

  // 12. INVALID_PERSON_REFERENCE
  const badPerson = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [
            { type: "create", sources: ["rec-1", "rec-2"], content: "[[person:成员-9999]]未授权人物" },
            { type: "omit", sources: ["rec-3"] },
          ],
        },
        synthInput,
      ),
    "INVALID_PERSON_REFERENCE",
  );
  assert.deepEqual(badPerson.relatedIds, ["成员-9999"]);

  // 13. CROSS_CONVERSATION_OPERATION
  const crossConv = expectPlanError(
    () =>
      validateContextPlan(
        {
          operations: [{ type: "create", sources: ["rec-1", "rec-2", "rec-3"], content: "跨会话合并" }],
        },
        synthInput,
      ),
    "CROSS_CONVERSATION_OPERATION",
  );
  assert.equal(crossConv.operationIndex, 0);
});

test("End-to-end Attempt diagnostics capture all 7 mock model outputs, redact secrets/reasoning, preserve raw state on failure, and label unrecorded history", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-attempt-diag-"));
  const path = join(dir, "diag.sqlite");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  migrateContextLibrary(db);

  const logs = [];
  let currentScenario = "empty";
  const apiKeySecret = "sk-supersecretkey987654321";

  const modelSvc = new ModelService(
    { loadConfig: () => ({ model: { baseUrl: "https://provider.test/v1", modelId: "diag-model-v1", timeoutMs: 30000, stream: false } }) },
    { getKey: () => ({ key: apiKeySecret, fileKey: apiKeySecret, source: "file", fileConfigured: true }) },
    async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const xml = String(reqBody.messages?.find(m => m.role === "user")?.content ?? "");
      const msgIds = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);

      let content = "";
      let finishReason = "stop";
      if (currentScenario === "empty") {
        content = "";
        finishReason = "length";
      } else if (currentScenario === "markdown") {
        const inner = JSON.stringify({ operations: [{ type: "create", sources: msgIds, content: "被Markdown包裹的JSON" }] }, null, 2);
        content = "```json\n" + inner + "\n```";
      } else if (currentScenario === "truncated") {
        content = `{"operations":[{"type":"create","sources":${JSON.stringify(msgIds)},"content":"输出到一半被截断`;
        finishReason = "length";
      } else if (currentScenario === "uncovered") {
        content = JSON.stringify({
          operations: [{ type: "create", sources: [msgIds[0]], content: "遗漏了其余来源记录" }],
        });
      } else if (currentScenario === "unknown_source") {
        content = JSON.stringify({
          operations: [{ type: "create", sources: [...msgIds, "non-existent-msg-id"], content: "包含虚构来源ID" }],
        });
      } else if (currentScenario === "invalid_person") {
        content = JSON.stringify({
          operations: [
            {
              type: "create",
              sources: msgIds,
              content: `[[person:成员-deadbeef00000000]]讨论了内容，意外回显密钥 ${apiKeySecret} 与 Authorization: Bearer tok_abc12345`,
            },
          ],
        });
      } else if (currentScenario === "valid") {
        const ref = /sender="([^"]+)"/.exec(xml)?.[1];
        content = JSON.stringify({
          operations: [
            {
              type: "create",
              sources: msgIds,
              content: `${ref ? `[[person:${ref}]]` : ""}顺利完成综合协议校验。`,
            },
          ],
        });
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: finishReason,
              message: {
                role: "assistant",
                content,
                reasoning_content: "HIDDEN_PROVIDER_REASONING_CHAIN_MUST_NEVER_BE_PERSISTED",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    {
      write: (_level, _scope, msg, meta) => {
        logs.push(JSON.stringify({ msg, meta }));
      },
    },
  );

  const coordinator = new ContextLibraryCoordinator(db, (m, p, x, s, c) => modelSvc.compressContext(m, p, x, s, c));
  t.after(() => {
    coordinator.stop();
    try {
      db.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "diag-model-v1",
    capacity: 10,
    triggerRatio: 20, // triggers at 2 records
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });

  const mkQQ = n => ({
    channelId: "qq-bot",
    identityAccountId: "bot-priv-acct",
    conversationType: "group",
    conversationId: "room-priv-777",
    senderId: `sender-priv-${n}`,
    senderName: `成员${n}`,
    messageId: `diag-msg-${n}`,
    timestamp: new Date(1_735_000_000_000 + n * 1000).toISOString(),
    content: `秘密讨论正文条目 #${n}：验证失败诊断不会污染原始历史或长期库。`,
  });

  recordQQ(db, mkQQ(1));
  recordQQ(db, mkQQ(2));
  const convId = qqKeys(mkQQ(1)).conversationId;
  const scopeId = db.prepare("SELECT id FROM context_scopes WHERE channel_id='qq-bot'").get().id;
  const activeRecordsOrdered = db
    .prepare("SELECT message_id AS id FROM context_records WHERE conversation_id=? AND active=1 ORDER BY ordinal ASC")
    .all(convId)
    .map(r => r.id);
  assert.equal(activeRecordsOrdered.length, 2);

  // Seed one pre-existing long-term episode to ensure failed attempts never corrupt existing long-term entries
  const seedJobId = "00000000-0000-4000-8000-000000000001";
  db.prepare(
    "INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at,finished_at) VALUES(?,?,'organize','done','{}',1,'2026-11-01T00:00:00Z','2026-11-01T00:00:01Z')",
  ).run(seedJobId, scopeId);
  // Insert a historical Attempt with raw_output = NULL to verify "本次执行未记录模型输出" compatibility
  db.prepare(
    `INSERT INTO context_library_attempts(id,job_id,attempt_number,conversation_id,status,snapshot,record_count,entry_count,input_bytes,started_at,finished_at)
     VALUES('00000000-0000-4000-8000-000000000002',?,1,?,'done','{}',2,0,512,'2026-11-01T00:00:00Z','2026-11-01T00:00:01Z')`,
  ).run(seedJobId, convId);

  const synthJobId = db.prepare("SELECT id FROM context_library_jobs WHERE kind='synthesize'").get().id;

  const callApi = (method, pathname, body) =>
    routeContextLibrary({
      request: { method, headers: { "content-type": "application/json" } },
      pathname,
      query: new URLSearchParams(),
      library: coordinator,
      readBody: async () => body,
    });

  // Verify historical attempt without raw_output reports hasRawOutput=false & rawOutput=null
  const seedDetail = (await callApi("GET", `/api/v1/context/jobs/${seedJobId}`)).body.job;
  assert.equal(seedDetail.attemptHistory[0].hasRawOutput, false);
  assert.equal(seedDetail.attemptHistory[0].rawOutput, null);

  // Helper to run exactly 1 Attempt for a scenario by pausing after Attempt N settles
  coordinator.start();

  const waitAttempt = async attemptNo => {
    const row = await until(() =>
      db
        .prepare("SELECT status FROM context_library_attempts WHERE job_id=? AND attempt_number=? AND status IN ('failed','done')")
        .get(synthJobId, attemptNo),
    );
    const detail = (await callApi("GET", `/api/v1/context/jobs/${synthJobId}`)).body.job;
    return { row, attempt: detail.attemptHistory.find(a => a.attemptNumber === attemptNo), detail };
  };

  // --- Scenario 1: Empty response ---
  const s1 = await waitAttempt(1);
  assert.equal(s1.attempt.status, "failed");
  assert.equal(s1.attempt.error, "INVALID_CONTEXT_PLAN");
  assert.equal(s1.attempt.validationError.code, "EMPTY_MODEL_OUTPUT");
  assert.equal(s1.attempt.outputBytes, 0);
  assert.equal(s1.attempt.hasRawOutput, true);
  assert.equal(s1.attempt.rawOutput, "");
  assert.equal(s1.attempt.finishReason, "length");
  assert.equal(s1.attempt.outputTruncated, true);
  assert.equal(s1.attempt.modelId, "diag-model-v1");
  assert.match(s1.attempt.inputXml, /<short-term>/);
  assert.ok(s1.attempt.promptText.length > 20);

  // Force immediate retry by resetting retryAfter or calling retry if job reached failed
  const triggerNextAttempt = async expectedCurrentCount => {
    await sleep(30);
    const jobStatus = db.prepare("SELECT status, snapshot FROM context_library_jobs WHERE id=?").get(synthJobId);
    if (jobStatus.status === "failed") {
      coordinator.retry(synthJobId);
    } else {
      const snap = JSON.parse(jobStatus.snapshot);
      delete snap.retryAfter;
      db.prepare("UPDATE context_library_jobs SET snapshot=? WHERE id=?").run(JSON.stringify(snap), synthJobId);
      coordinator.wake(0);
    }
    return waitAttempt(expectedCurrentCount + 1);
  };

  // --- Scenario 2: Markdown-wrapped JSON ---
  currentScenario = "markdown";
  const s2 = await triggerNextAttempt(1);
  assert.equal(s2.attempt.status, "failed");
  assert.equal(s2.attempt.validationError.code, "JSON_PARSE_FAILED");
  assert.equal(s2.attempt.validationError.markdownWrapped, true);
  assert.equal(s2.attempt.outputTruncated, false);
  assert.equal(s2.attempt.finishReason, "stop");
  assert.ok(s2.attempt.outputBytes > 20);
  assert.match(s2.attempt.rawOutput, /^```json/);

  // --- Scenario 3: Truncated JSON ---
  currentScenario = "truncated";
  const s3 = await triggerNextAttempt(2);
  assert.equal(s3.attempt.status, "failed");
  assert.equal(s3.attempt.validationError.code, "JSON_PARSE_FAILED");
  assert.equal(s3.attempt.validationError.likelyTruncated, true);
  assert.equal(s3.attempt.outputTruncated, true);
  assert.equal(s3.attempt.finishReason, "length");
  assert.match(s3.attempt.rawOutput, /输出到一半被截断$/);

  // --- Scenario 4: Valid JSON but uncovered source records ---
  currentScenario = "uncovered";
  const s4 = await triggerNextAttempt(3);
  assert.equal(s4.attempt.status, "failed");
  assert.equal(s4.attempt.validationError.code, "UNCOVERED_SOURCE_RECORDS");
  assert.deepEqual(s4.attempt.validationError.uncoveredIds, [activeRecordsOrdered[1]]);
  assert.ok(s4.attempt.outputBytes > 20);
  assert.match(s4.attempt.rawOutput, /遗漏了其余来源记录/);

  // --- Scenario 5: Non-existent source ID ---
  currentScenario = "unknown_source";
  const s5 = await triggerNextAttempt(4);
  assert.equal(s5.attempt.status, "failed");
  assert.equal(s5.attempt.validationError.code, "UNKNOWN_SOURCE_ID");
  assert.deepEqual(s5.attempt.validationError.relatedIds, ["non-existent-msg-id"]);
  assert.match(s5.attempt.rawOutput, /non-existent-msg-id/);

  // --- Scenario 6: Invalid person reference (+ secret & auth header redaction check) ---
  currentScenario = "invalid_person";
  const s6 = await triggerNextAttempt(5);
  assert.equal(s6.attempt.status, "failed");
  assert.equal(s6.attempt.validationError.code, "INVALID_PERSON_REFERENCE");
  assert.deepEqual(s6.attempt.validationError.relatedIds, ["成员-deadbeef00000000"]);
  assert.doesNotMatch(s6.attempt.rawOutput, new RegExp(apiKeySecret));
  assert.doesNotMatch(s6.attempt.rawOutput, /tok_abc12345|bot-priv-acct|room-priv-777|sender-priv-1/);
  assert.doesNotMatch(s6.attempt.inputXml, /bot-priv-acct|room-priv-777|sender-priv-1/);
  assert.doesNotMatch(JSON.stringify(s6.detail), /HIDDEN_PROVIDER_REASONING_CHAIN/);

  // Verify raw messages & active short-term records & long-term entries were 100% untouched across all 6 failed attempts!
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id=?").get(convId).n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE conversation_id=? AND active=1").get(convId).n, 2);
  assert.equal(readLibraryEntries(db, scopeId, convId).length, 0);

  // Also verify overview() does NOT leak heavy rawOutput / inputXml / promptText payloads, and ordinary logs contain zero private context
  const ovRes = (await callApi("GET", "/api/v1/context")).body;
  const ovJob = ovRes.jobs.find(j => j.id === synthJobId);
  assert.equal(ovJob.attemptHistory[0].rawOutput, undefined);
  assert.equal(ovJob.attemptHistory[0].inputXml, undefined);
  assert.doesNotMatch(logs.join("\n"), /秘密讨论正文条目|HIDDEN_PROVIDER_REASONING_CHAIN/);

  // --- Scenario 7: Valid JSON completes the same Task cleanly and retains full Attempt diagnostics ---
  currentScenario = "valid";
  const s7 = await triggerNextAttempt(6);
  assert.equal(s7.attempt.status, "done");
  assert.equal(s7.attempt.finishReason, "stop");
  assert.equal(s7.attempt.outputTruncated, false);
  assert.ok(s7.attempt.outputBytes > 20);
  assert.match(s7.attempt.rawOutput, /顺利完成综合协议校验/);
  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(synthJobId).status === "done");
  assert.equal(readLibraryEntries(db, scopeId, convId).length, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE conversation_id=? AND active=1").get(convId).n, 0);
});

test("Streaming compression also preserves empty output and finish_reason diagnostics without exposing reasoning deltas", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-stream-diag-"));
  const path = join(dir, "stream.sqlite");
  let store = new ConversationService({ chatContext: async () => "ok" }, path);
  store.close();
  store = undefined;

  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  migrateContextLibrary(db);

  let mode = "empty_stream";
  const modelSvc = new ModelService(
    { loadConfig: () => ({ model: { baseUrl: "https://provider.test/v1", modelId: "stream-model", timeoutMs: 30000, stream: true } }) },
    { getKey: () => ({ key: "sk-stream-secret", fileKey: "sk-stream-secret", source: "file", fileConfigured: true }) },
    async () => {
      const sse =
        mode === "empty_stream"
          ? [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "HIDDEN_STREAM_THINKING" } }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "length" }] })}\n\n`,
              "data: [DONE]\n\n",
            ].join("")
          : [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '```json\n{"operations":[]}\n```' }, finish_reason: "stop" }] })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    { write: () => {} },
  );

  const coordinator = new ContextLibraryCoordinator(db, (m, p, x, s, c) => modelSvc.compressContext(m, p, x, s, c));
  t.after(() => {
    coordinator.stop();
    try {
      db.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const base = coordinator.settings();
  coordinator.configure({
    ...base,
    modelId: "stream-model",
    stream: true,
    capacity: 4,
    triggerRatio: 50,
    autoOrganize: false,
    planning: { ...base.planning, minRecords: 2, minBytes: 10 },
  });

  recordQQ(db, {
    channelId: "qq-bot",
    identityAccountId: "bot-s",
    conversationType: "group",
    conversationId: "room-s",
    senderId: "u-s1",
    messageId: "sm-1",
    timestamp: "2026-12-01T10:00:00Z",
    content: "流式压缩测试消息一",
  });
  recordQQ(db, {
    channelId: "qq-bot",
    identityAccountId: "bot-s",
    conversationType: "group",
    conversationId: "room-s",
    senderId: "u-s2",
    messageId: "sm-2",
    timestamp: "2026-12-01T10:00:05Z",
    content: "流式压缩测试消息二",
  });

  const jobId = db.prepare("SELECT id FROM context_library_jobs WHERE kind='synthesize'").get().id;
  coordinator.start();

  await until(() => db.prepare("SELECT 1 FROM context_library_attempts WHERE job_id=? AND attempt_number=1 AND status='failed'").get(jobId));
  const detail1 = coordinator.jobDetail(jobId).attemptHistory.find(a => a.attemptNumber === 1);
  assert.equal(detail1.validationError.code, "EMPTY_MODEL_OUTPUT");
  assert.equal(detail1.outputBytes, 0);
  assert.equal(detail1.rawOutput, "");
  assert.equal(detail1.finishReason, "length");
  assert.equal(detail1.outputTruncated, true);
  assert.doesNotMatch(JSON.stringify(detail1), /HIDDEN_STREAM_THINKING/);

  mode = "markdown_stream";
  const jobSnap = JSON.parse(db.prepare("SELECT snapshot FROM context_library_jobs WHERE id=?").get(jobId).snapshot);
  delete jobSnap.retryAfter;
  db.prepare("UPDATE context_library_jobs SET snapshot=? WHERE id=?").run(JSON.stringify(jobSnap), jobId);
  coordinator.wake(0);

  await until(() => db.prepare("SELECT 1 FROM context_library_attempts WHERE job_id=? AND attempt_number=2 AND status='failed'").get(jobId));
  const detail2 = coordinator.jobDetail(jobId).attemptHistory.find(a => a.attemptNumber === 2);
  assert.equal(detail2.validationError.code, "JSON_PARSE_FAILED");
  assert.equal(detail2.validationError.markdownWrapped, true);
  assert.equal(detail2.finishReason, "stop");
  assert.equal(detail2.outputTruncated, false);
  assert.match(detail2.rawOutput, /^```json/);
});
