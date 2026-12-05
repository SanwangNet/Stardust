import type { IncomingMessage } from "node:http";
import type { LifecycleCoordinator } from "./lifecycle-coordinator.js";
import { LifecycleError } from "./lifecycle-store.js";

type RouteResult = { status: number; body: unknown };

type RouteInput = {
  request: IncomingMessage;
  pathname: string;
  query: URLSearchParams;
  lifecycle: LifecycleCoordinator;
};

const VALID_FILTERS = new Set(["all", "once", "recurring", "paused", "attention"]);

/**
 * Management endpoints for Stardust Lifecycle V1.
 * Caller in `app.ts` enforces initialization, local/trusted management session, and same-origin checks first.
 */
export async function routeLifecycleApi(input: RouteInput): Promise<RouteResult | null> {
  const { request, pathname, query, lifecycle } = input;
  const method = request.method;

  try {
    if (pathname === "/api/v1/lifecycle" && method === "GET") {
      const rawFilter = query.get("filter") ?? "all";
      if (!VALID_FILTERS.has(rawFilter)) {
        return { status: 400, body: { error: "INVALID_INPUT", message: "无效的筛选条件。" } };
      }
      const rawLimit = query.get("limit");
      let limit: number | undefined;
      if (rawLimit !== null) {
        if (!/^\d{1,3}$/.test(rawLimit)) {
          return { status: 400, body: { error: "INVALID_INPUT" } };
        }
        limit = Number(rawLimit);
      }
      return {
        status: 200,
        body: lifecycle.overview({
          mode: rawFilter as "all" | "once" | "recurring" | "paused" | "attention",
          limit,
        }),
      };
    }

    const taskMatch = /^\/api\/v1\/lifecycle\/tasks\/([a-f0-9-]{36})(?:\/(pause|resume|cancel|run-now))?$/i.exec(pathname);
    if (taskMatch) {
      const taskId = taskMatch[1]!;
      const action = taskMatch[2];
      if (!action && method === "GET") {
        return { status: 200, body: lifecycle.getTaskDetail(taskId) };
      }
      if (!action && method === "DELETE") {
        lifecycle.deleteTask(taskId);
        return { status: 200, body: { ok: true } };
      }
      if (action === "pause" && method === "POST") {
        return { status: 200, body: { task: lifecycle.pauseTask(taskId) } };
      }
      if (action === "resume" && method === "POST") {
        return { status: 200, body: { task: lifecycle.resumeTask(taskId) } };
      }
      if (action === "cancel" && method === "POST") {
        return { status: 200, body: { task: lifecycle.cancelTaskByAdmin(taskId) } };
      }
      if (action === "run-now" && method === "POST") {
        return { status: 202, body: { task: lifecycle.runTaskNow(taskId) } };
      }
      return { status: 405, body: { error: "METHOD_NOT_ALLOWED" } };
    }

    const runMatch = /^\/api\/v1\/lifecycle\/runs\/([a-f0-9-]{36})$/i.exec(pathname);
    if (runMatch && method === "GET") {
      return { status: 200, body: lifecycle.getRunDetail(runMatch[1]!) };
    }

    return null;
  } catch (error) {
    if (error instanceof LifecycleError) {
      return {
        status: error.status,
        body: { error: error.code, message: error.message },
      };
    }
    return {
      status: 500,
      body: { error: "LIFECYCLE_UNAVAILABLE", message: "生命周期服务内部错误。" },
    };
  }
}
