import type { IncomingMessage } from "node:http";
import type { MemoryCoordinator } from "./memory-coordinator.js";
import type { MemoryIndex } from "./memory-index.js";
import { MemoryPlanValidationError, type MemoryKind } from "./memory-plan.js";

type Result = { status: number; body: unknown };
type Input = {
  request: IncomingMessage;
  pathname: string;
  query: URLSearchParams;
  memory: MemoryCoordinator;
  index: MemoryIndex;
  testRetrieval: (input: { query: string; personId?: string; forceRetrieval: boolean; useEmbedding: boolean }) => Promise<unknown>;
  readBody: () => Promise<unknown>;
};

const isJson = (request: IncomingMessage) => /^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] ?? "");
const bad = (message = "请求参数格式或范围无效，请检查设置后重试。"): Result => ({
  status: 400,
  body: { error: "INVALID_INPUT", message },
});

/** Local same-origin check is enforced by the HTTP caller before dispatching here. */
export async function routeMemoryApi(input: Input): Promise<Result | null> {
  const { request, pathname, query, memory, index } = input;
  const method = request.method;

  try {
    if (pathname === "/api/v1/memory/entries" && method === "GET") {
      const status = query.get("status") ?? "all";
      const kind = query.get("kind") ?? undefined;
      const q = query.get("q")?.trim() ?? "";
      const limit = Number(query.get("limit") ?? "25");
      const offset = Number(query.get("offset") ?? "0");
      if (!["active", "inactive", "all"].includes(status) ||
          (kind !== undefined && !["global", "person", "relationship", "unclassified"].includes(kind)) ||
          Buffer.byteLength(q, "utf8") > 800 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(offset) || offset < 0) return bad();
      return { status: 200, body: memory.entryPage({
        status: status as "active" | "inactive" | "all",
        kind: kind as MemoryKind | undefined, q, limit, offset,
      }) };
    }
    if (pathname === "/api/v1/memory" && method === "GET") {
      const statusParam = query.get("status");
      const personId = query.get("personId") ?? undefined;
      const includeEntries = query.get("includeEntries") !== "false";
      if (statusParam !== null && !["active", "inactive", "all"].includes(statusParam)) return bad();
      if (personId !== undefined && !/^[0-9a-f-]{36}$/i.test(personId)) return bad();
      return {
        status: 200,
        body: { ...memory.overview({
          status: (statusParam as "active" | "inactive" | "all" | null) ?? "all",
          personId, includeEntries,
        }), index: index.status() },
      };
    }

    if (pathname === "/api/v1/memory/index/rebuild" && method === "POST") {
      return { status: 202, body: { index: index.rebuild() } };
    }
    if (pathname === "/api/v1/memory/index" && method === "GET") {
      return { status: 200, body: { index: index.status() } };
    }

    if (pathname === "/api/v1/memory/retrieval-test" && method === "POST") {
      if (!isJson(request)) return bad();
      const raw = await input.readBody();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad();
      const body = raw as Record<string, unknown>;
      if (Object.keys(body).some(key => !["query", "personId", "forceRetrieval", "useEmbedding"].includes(key)) ||
        typeof body.query !== "string" || !body.query.trim() || Buffer.byteLength(body.query, "utf8") > 8000 ||
        (body.personId !== undefined && (typeof body.personId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.personId))) ||
        (body.forceRetrieval !== undefined && typeof body.forceRetrieval !== "boolean") ||
        (body.useEmbedding !== undefined && typeof body.useEmbedding !== "boolean")) return bad();
      return { status: 200, body: await input.testRetrieval({
        query: body.query, personId: body.personId, forceRetrieval: body.forceRetrieval === true, useEmbedding: body.useEmbedding === true,
      }) };
    }

    if (pathname === "/api/v1/memory/settings" && method === "PUT") {
      if (!isJson(request)) return bad();
      const updated = memory.configure(await input.readBody());
      if (updated.semanticEnabled) index.wake();
      return { status: 200, body: { settings: updated } };
    }

    if (pathname === "/api/v1/memory/reflect" && method === "POST") {
      const started = memory.reflectNow();
      return { status: 202, body: started };
    }

    if (pathname === "/api/v1/memory/consolidation" && method === "GET") {
      return { status: 200, body: memory.consolidationOverview() };
    }

    if (pathname === "/api/v1/memory/consolidate" && method === "POST") {
      return { status: 202, body: memory.consolidateNow() };
    }

    const consolidationMatch = /^\/api\/v1\/memory\/consolidation\/cycles\/([0-9a-f-]{36})(?:\/(retry))?$/i.exec(pathname);
    if (consolidationMatch) {
      const [, cycleId, action] = consolidationMatch;
      if (!action && method === "GET") {
        return { status: 200, body: memory.consolidationDetail(cycleId!) };
      }
      if (action === "retry" && method === "POST") {
        memory.retryConsolidation(cycleId!);
        return { status: 200, body: { ok: true } };
      }
      return { status: 405, body: { error: "METHOD_NOT_ALLOWED" } };
    }

    if (pathname === "/api/v1/memory/service/resume" && method === "POST") {
      memory.resumeService();
      return { status: 200, body: { ok: true } };
    }

    const entryMatch = /^\/api\/v1\/memory\/entries\/([0-9a-f-]{36})(?:\/(forget|split))?$/i.exec(pathname);
    if (entryMatch) {
      const entryId = entryMatch[1]!;
      const action = entryMatch[2];
      if (!action && method === "GET") {
        return { status: 200, body: memory.entryDetail(entryId) };
      }
      if (!action && method === "PUT") {
        if (!isJson(request)) return bad();
        const body = await input.readBody();
        if (!body || typeof body !== "object" || Array.isArray(body)) return bad();
        const raw = body as Record<string, unknown>;
        if (Object.keys(raw).some(k => !["content", "expectedVersion", "kind", "subjects", "people"].includes(k))) return bad();
        const entry = memory.correctEntry(entryId, raw);
        return { status: 200, body: { entry } };
      }
      if (action === "split" && method === "POST") {
        if (!isJson(request)) return bad();
        const body = await input.readBody();
        if (!body || typeof body !== "object" || Array.isArray(body)) return bad();
        const raw = body as Record<string, unknown>;
        if (Object.keys(raw).some(key => !["expectedVersion", "entries"].includes(key))) return bad();
        return { status: 200, body: memory.splitEntry(entryId, raw.expectedVersion, raw.entries, "user") };
      }
      if (action === "forget" && method === "POST") {
        let body: Record<string, unknown> = {};
        if (isJson(request)) {
          const parsed = await input.readBody();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad();
          body = parsed as Record<string, unknown>;
          if (Object.keys(body).some(k => k !== "expectedVersion")) return bad();
        }
        memory.forgetEntry(entryId, body);
        return { status: 200, body: { ok: true } };
      }
      return { status: 405, body: { error: "METHOD_NOT_ALLOWED" } };
    }

    const cycleMatch = /^\/api\/v1\/memory\/cycles\/([0-9a-f-]{36})(?:\/(retry|cancel))?$/i.exec(pathname);
    if (cycleMatch) {
      const cycleId = cycleMatch[1]!;
      const action = cycleMatch[2];
      if (!action && method === "GET") {
        return { status: 200, body: memory.cycleDetail(cycleId) };
      }
      if (action === "retry" && method === "POST") {
        memory.retryCycle(cycleId);
        return { status: 200, body: { ok: true } };
      }
      if (action === "cancel" && method === "POST") {
        const cancelled = memory.cancelCycle(cycleId);
        return { status: 200, body: { ok: true, cancelled } };
      }
      return { status: 405, body: { error: "METHOD_NOT_ALLOWED" } };
    }

    return null;
  } catch (error) {
    if (error instanceof MemoryPlanValidationError) {
      const diagnostic = error.diagnostic;
      const protectedWrite = diagnostic.code === "USER_FORGET_PROTECTED" || diagnostic.code === "USER_CORRECTION_PROTECTED";
      return { status: protectedWrite ? 409 : 400, body: { error: diagnostic.code, message: protectedWrite
        ? "该操作与人工纠正或用户遗忘保护冲突。"
        : "拆分计划无效，请检查子记忆的分类、人物、来源覆盖及内容限制。" } };
    }
    const code = error instanceof Error ? error.message : "";
    if (code === "BODY_TOO_LARGE") return { status: 413, body: { error: code, message: "请求超过字节限制，请减少正文或来源引用。" } };
    if (code === "INVALID_INPUT" || error instanceof SyntaxError) return bad();
    if (code === "NOT_FOUND") return { status: 404, body: { error: code } };
    if (code === "EMBEDDING_NOT_CONFIGURED") return { status: 409, body: { error: code, message: "请先在模型配置启用 Embedding，并在记忆设置开启语义检索。" } };
    if (code === "MEMORY_MODEL_NOT_CONFIGURED") {
      return {
        status: 409,
        body: { error: code, message: "尚未配置记忆反思模型或模型服务不可用，请先在记忆设置中配置反思模型。" },
      };
    }
    if (code === "MEMORY_CYCLE_IN_PROGRESS") {
      return { status: 409, body: { error: code, message: "当前已有正在执行的记忆反思周期，请等待完成后再试。" } };
    }
    if (code === "CONSOLIDATION_MODEL_NOT_CONFIGURED") {
      return { status: 409, body: { error: code, message: "请先配置可用于记忆整理的模型。" } };
    }
    if (code === "CONSOLIDATION_IN_PROGRESS") {
      return { status: 409, body: { error: code, message: "当前已有记忆整理周期。" } };
    }
    if (
      ["MEMORY_VERSION_CONFLICT", "MEMORY_NOT_ACTIVE", "MEMORY_EVIDENCE_INVALID", "MEMORY_SOURCE_CHANGED",
        "MEMORY_SUBJECT_EVIDENCE_CHANGED", "CYCLE_NOT_RETRYABLE", "CYCLE_NOT_CANCELLABLE", "CONSOLIDATION_NOT_RETRYABLE"].includes(code)
    ) {
      return { status: 409, body: { error: code, message: "记忆状态或版本已发生变化，请刷新后重试。" } };
    }
    return { status: 500, body: { error: "MEMORY_UNAVAILABLE" } };
  }
}
