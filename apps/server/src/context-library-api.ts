import type { IncomingMessage } from "node:http";
import type { ContextLibraryCoordinator } from "./context-library-coordinator.js";

type Result = { status: number; body: unknown };
type Input = {
  request: IncomingMessage;
  pathname: string;
  query: URLSearchParams;
  library: ContextLibraryCoordinator;
  readBody: () => Promise<unknown>;
  diagnostics?: () => unknown;
};
const json = (request: IncomingMessage) => /^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] ?? "");
const bad = (): Result => ({ status: 400, body: { error: "INVALID_INPUT", message: "参数格式或数值范围无效，请检查容量与触发配置。" } });

/** The HTTP caller must enforce the existing control-session and same-origin checks first. */
export async function routeContextLibrary(input: Input): Promise<Result | null> {
  const { request, pathname, query, library } = input,
    method = request.method;
  try {
    if (pathname === "/api/v1/context" && method === "GET") {
      return { status: 200, body: { ...library.overview(), grants: library.grants(), runs: input.diagnostics?.() ?? [] } };
    }
    if (pathname === "/api/v1/context/settings" && method === "PUT") {
      if (!json(request)) return bad();
      return { status: 200, body: library.configure(await input.readBody()) };
    }
    if (pathname === "/api/v1/context/service/resume" && method === "POST") {
      library.resumeService();
      return { status: 200, body: { ok: true } };
    }
    const starcore = /^\/api\/v1\/context\/starcores\/([a-z0-9][a-z0-9_-]{0,63})\/settings$/.exec(pathname);
    if (starcore && method === "PUT") {
      if (!json(request)) return bad();
      library.configureStarcore(starcore[1]!, await input.readBody());
      return { status: 200, body: { ok: true } };
    }
    const channel = /^\/api\/v1\/context\/channels\/([a-z0-9][a-z0-9_-]{0,63})\/(entries|settings|organize)$/.exec(pathname);
    if (channel) {
      const channelId = channel[1]!,
        action = channel[2];
      if (action === "entries" && method === "GET") return { status: 200, body: library.channelEntries(channelId) };
      if (action === "settings" && method === "PUT") {
        if (!json(request)) return bad();
        library.configureChannel(channelId, await input.readBody());
        return { status: 200, body: { ok: true } };
      }
      if (action === "organize" && method === "POST") {
        const jobId = library.startChannelOrganize(channelId);
        return jobId ? { status: 202, body: { jobId } } : { status: 409, body: { error: "NO_ORGANIZATION_AVAILABLE" } };
      }
    }
    const scope = /^\/api\/v1\/context\/scopes\/(scope-[a-f0-9]{64})(?:\/(entries|archive|settings|organize))?$/.exec(pathname);
    if (scope) {
      const id = scope[1]!,
        action = scope[2];
      if (action === "entries" && method === "GET") return { status: 200, body: { entries: library.entries(id) } };
      if (action === "archive" && method === "GET") return { status: 200, body: { entries: library.archivedEntries(id) } };
      if (action === "settings" && method === "PUT") {
        if (!json(request)) return bad();
        library.configureScope(id, await input.readBody());
        return { status: 200, body: { ok: true } };
      }
      if (action === "organize" && method === "POST") {
        const jobId = library.startOrganize(id);
        return jobId ? { status: 202, body: { jobId } } : { status: 409, body: { error: "NO_ORGANIZATION_AVAILABLE" } };
      }
    }
    const conversation = /^\/api\/v1\/context\/conversations\/([a-f0-9-]{36,64})$/.exec(pathname);
    if (conversation && method === "GET") return { status: 200, body: { records: library.conversationRecords(conversation[1]!) } };
    if (conversation && method === "DELETE") {
      library.clearConversation(conversation[1]!);
      return { status: 200, body: { ok: true } };
    }
    const entry = /^\/api\/v1\/context\/entries\/([a-f0-9-]{36})\/(history|sources)$/.exec(pathname);
    if (entry && method === "GET") {
      if (entry[2] === "history") return { status: 200, body: { versions: library.entryHistory(entry[1]!) } };
      const raw = query.get("version"),
        version = raw === null ? undefined : Number(raw);
      if (raw !== null && (!/^\d{1,9}$/.test(raw) || !Number.isSafeInteger(version) || version! < 1)) return bad();
      return { status: 200, body: { sources: library.entrySources(entry[1]!, version) } };
    }
    const jobDetail = /^\/api\/v1\/context\/jobs\/([a-f0-9-]{36})(?:\/(retry))?$/.exec(pathname);
    if (jobDetail) {
      if (!jobDetail[2] && method === "GET") return { status: 200, body: { job: library.jobDetail(jobDetail[1]!) } };
      if (jobDetail[2] === "retry" && method === "POST") {
        library.retry(jobDetail[1]!);
        return { status: 200, body: { ok: true } };
      }
    }
    if (pathname === "/api/v1/context/grants" && method === "POST") {
      if (!json(request)) return bad();
      const value = await input.readBody();
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "sourceId,targetId") return bad();
      const { sourceId, targetId } = value as { sourceId: unknown; targetId: unknown };
      if (typeof sourceId !== "string" || typeof targetId !== "string") return bad();
      return { status: 201, body: library.grant(sourceId, targetId) };
    }
    const revoke = /^\/api\/v1\/context\/grants\/([a-f0-9-]{36})$/.exec(pathname);
    if (revoke && method === "DELETE") {
      library.revokeGrant(revoke[1]!);
      return { status: 200, body: { ok: true } };
    }
    return null;
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "INVALID_INPUT") return bad();
    if (code === "NOT_FOUND") return { status: 404, body: { error: code } };
    if (code === "CONTEXT_TRIGGER_CONFLICT") {
      return {
        status: 409,
        body: {
          error: code,
          message: "固定触发条数不能超过短期上下文容量，请先调整触发值或提高容量。",
        },
      };
    }
    if (["GRANT_EXISTS", "CONTEXT_SCOPE_CONFLICT", "SCOPE_SUBDIVIDED"].includes(code)) return { status: 409, body: { error: code } };
    return { status: 500, body: { error: "CONTEXT_UNAVAILABLE" } };
  }
}
