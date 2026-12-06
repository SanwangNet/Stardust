import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  decodeSafePathComponent,
  encodeContentDispositionAttachment,
  mapSystemStorageError,
  parseStorageRelativePath,
  StorageError,
} from "./storage-security.js";
import type { StorageService, StorageSortField, StorageSortOrder } from "./storage-service.js";

const DOWNLOAD_TICKET_TTL_MS = 60_000;
const MAX_DOWNLOAD_TICKETS = 256;
const MAX_STORAGE_JSON_BODY = 16 * 1024;

export interface StorageDownloadTicketStore {
  issue(normalizedPath: string): { ticket: string; expiresInMs: number };
  consume(normalizedPath: string, ticket: string): boolean;
}

export function createStorageDownloadTicketStore(secret: Buffer = randomBytes(32)): StorageDownloadTicketStore {
  const issued = new Map<string, { path: string; expiresAt: number }>();

  function prune(now: number): void {
    for (const [nonce, rec] of issued) {
      if (rec.expiresAt <= now) issued.delete(nonce);
    }
    while (issued.size > MAX_DOWNLOAD_TICKETS) {
      const oldest = issued.keys().next().value;
      if (!oldest) break;
      issued.delete(oldest);
    }
  }

  function sign(nonce: string, path: string, expiresAt: number): string {
    return createHmac("sha256", secret).update(`${nonce}\n${expiresAt}\n${path}`).digest("base64url");
  }

  return {
    issue(normalizedPath: string) {
      const now = Date.now();
      prune(now);
      const nonce = randomBytes(16).toString("base64url");
      const expiresAt = now + DOWNLOAD_TICKET_TTL_MS;
      issued.set(nonce, { path: normalizedPath, expiresAt });
      const sig = sign(nonce, normalizedPath, expiresAt);
      return {
        ticket: `${nonce}.${expiresAt}.${sig}`,
        expiresInMs: DOWNLOAD_TICKET_TTL_MS,
      };
    },
    consume(normalizedPath: string, ticket: string): boolean {
      if (typeof ticket !== "string" || ticket.length > 256) return false;
      const parts = ticket.split(".");
      if (parts.length !== 3) return false;
      const [nonce, expStr, suppliedSig] = parts as [string, string, string];
      if (!/^[A-Za-z0-9_-]{16,32}$/.test(nonce) || !/^\d{1,16}$/.test(expStr)) return false;
      const expiresAt = Number(expStr);
      const now = Date.now();
      prune(now);
      const record = issued.get(nonce);
      if (!record) return false;
      issued.delete(nonce); // Single-use consumption
      if (record.expiresAt !== expiresAt || expiresAt <= now || record.path !== normalizedPath) {
        return false;
      }
      const expectedSig = sign(nonce, normalizedPath, expiresAt);
      const suppliedBuf = Buffer.from(suppliedSig);
      const expectedBuf = Buffer.from(expectedSig);
      if (suppliedBuf.length !== expectedBuf.length) return false;
      return timingSafeEqual(suppliedBuf, expectedBuf);
    },
  };
}

function parseStrictQueryParams(rawUrl: string, allowedKeys: readonly string[]): Map<string, string> {
  const qIndex = rawUrl.indexOf("?");
  const result = new Map<string, string>();
  if (qIndex === -1) return result;
  const rawQuery = rawUrl.slice(qIndex + 1);
  if (!rawQuery) return result;

  const allowedSet = new Set(allowedKeys);
  for (const segment of rawQuery.split("&")) {
    if (!segment) continue;
    const eqIdx = segment.indexOf("=");
    const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : segment.slice(eqIdx + 1);
    const key = decodeSafePathComponent(rawKey.replace(/\+/g, "%20"));
    const val = decodeSafePathComponent(rawVal.replace(/\+/g, "%20"));
    if (!allowedSet.has(key) || result.has(key)) {
      throw new StorageError("INVALID_INPUT", 400, "查询参数无效或重复。");
    }
    result.set(key, val);
  }
  return result;
}

function assertJsonContentType(request: IncomingMessage): void {
  const ct = request.headers["content-type"] ?? "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(ct)) {
    throw new StorageError("INVALID_INPUT", 400, "请求必须使用 application/json 格式。");
  }
}

function expectObjectBody(body: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new StorageError("INVALID_INPUT", 400, "请求体必须是 JSON 对象。");
  }
  const allowed = new Set(allowedKeys);
  const obj = body as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new StorageError("INVALID_INPUT", 400, `请求包含未知字段：${k}`);
    }
  }
  return obj;
}

export interface StorageApiContext {
  request: IncomingMessage;
  response: ServerResponse;
  pathname: string;
  storage: StorageService;
  tickets: StorageDownloadTicketStore;
  controlAuthorized: () => boolean;
  readJsonBody: (limit?: number) => Promise<unknown>;
  sendJson: (statusCode: number, body: unknown, extraHeaders?: Record<string, string>) => void;
  securityHeaders: Readonly<Record<string, string>>;
}

export async function handleStorageApi(ctx: StorageApiContext): Promise<void> {
  const { request, response, pathname, storage, tickets, controlAuthorized, readJsonBody, sendJson, securityHeaders } = ctx;
  const method = request.method ?? "GET";
  const rawUrl = request.url ?? "/";

  try {
    // Reject raw URL path traversal tricks before route matching.
    const rawPathPart = rawUrl.split("?")[0] ?? "";
    const decodedRoutePath = decodeSafePathComponent(rawPathPart);
    if (decodedRoutePath.includes("..") || decodedRoutePath.includes("\\")) {
      throw new StorageError("INVALID_STORAGE_PATH", 400, "非法的 API 路径。");
    }

    // Download endpoint supports either X-Stardust-Control-Token header OR a short-lived single-use ticket.
    if (pathname === "/api/v1/storage/download") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "仅支持 GET 下载请求。" });
        return;
      }
      const query = parseStrictQueryParams(rawUrl, ["path", "ticket"]);
      const rawFilePath = query.get("path") ?? "";
      const parsedPath = parseStorageRelativePath(rawFilePath, { allowRoot: false });
      const suppliedTicket = query.get("ticket");
      const authorizedByHeader = controlAuthorized();
      const authorizedByTicket =
        !authorizedByHeader && typeof suppliedTicket === "string"
          ? tickets.consume(parsedPath.normalized, suppliedTicket)
          : false;

      if (!authorizedByHeader && !authorizedByTicket) {
        sendJson(403, {
          error: "STORAGE_ACCESS_DENIED",
          message: "缺少有效的管理控制凭证或一次性下载票据，已拒绝下载。",
        });
        return;
      }

      const abortController = new AbortController();
      const onClose = () => {
        if (!response.writableEnded) abortController.abort();
      };
      response.once("close", onClose);
      try {
        const { stream, info } = await storage.openDownloadStream(parsedPath.normalized, {
          signal: abortController.signal,
        });
        response.writeHead(200, {
          ...securityHeaders,
          "Content-Type": "application/octet-stream",
          "Content-Disposition": encodeContentDispositionAttachment(info.name),
          ...(info.size !== null ? { "Content-Length": String(info.size) } : {}),
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        await pipeline(stream, response);
      } finally {
        response.off("close", onClose);
      }
      return;
    }

    // All other Storage management endpoints strictly require X-Stardust-Control-Token.
    if (!controlAuthorized()) {
      sendJson(403, { error: "STORAGE_ACCESS_DENIED", message: "缺少有效的管理会话控制令牌。" });
      return;
    }

    if (pathname === "/api/v1/storage") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      const overview = await storage.getOverview();
      sendJson(200, overview);
      return;
    }

    if (pathname === "/api/v1/storage/list") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      const query = parseStrictQueryParams(rawUrl, ["path", "offset", "limit", "sort", "order"]);
      const rawDir = query.get("path") ?? "";
      const offsetStr = query.get("offset");
      const limitStr = query.get("limit");
      const sortRaw = query.get("sort");
      const orderRaw = query.get("order");

      const offset =
        offsetStr !== undefined
          ? /^\d{1,9}$/.test(offsetStr)
            ? Number(offsetStr)
            : (() => {
                throw new StorageError("INVALID_INPUT", 400, "分页偏移参数无效。");
              })()
          : undefined;

      const limit =
        limitStr !== undefined
          ? /^\d{1,4}$/.test(limitStr) && Number(limitStr) >= 1
            ? Number(limitStr)
            : (() => {
                throw new StorageError("INVALID_INPUT", 400, "分页数量参数无效。");
              })()
          : undefined;

      if (sortRaw !== undefined && !["name", "type", "size", "mtime"].includes(sortRaw)) {
        throw new StorageError("INVALID_INPUT", 400, "不支持的排序字段。");
      }
      if (orderRaw !== undefined && !["asc", "desc"].includes(orderRaw)) {
        throw new StorageError("INVALID_INPUT", 400, "不支持的排序方向。");
      }

      const list = await storage.listDirectory(rawDir, {
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(sortRaw ? { sort: sortRaw as StorageSortField } : {}),
        ...(orderRaw ? { order: orderRaw as StorageSortOrder } : {}),
      });
      sendJson(200, list);
      return;
    }

    if (pathname === "/api/v1/storage/stat") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      const query = parseStrictQueryParams(rawUrl, ["path"]);
      const rawTarget = query.get("path");
      if (rawTarget === undefined) {
        throw new StorageError("INVALID_STORAGE_PATH", 400, "缺少 path 参数。");
      }
      const entry = await storage.statItem(rawTarget);
      sendJson(200, { entry });
      return;
    }

    if (pathname === "/api/v1/storage/download-ticket") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = expectObjectBody(await readJsonBody(MAX_STORAGE_JSON_BODY), ["path"]);
      const parsed = parseStorageRelativePath(body.path, { allowRoot: false });
      const entry = await storage.statItem(parsed.normalized);
      if (entry.type !== "file") {
        throw new StorageError("INVALID_STORAGE_PATH", 400, "仅普通文件可生成下载票据。");
      }
      sendJson(200, tickets.issue(parsed.normalized));
      return;
    }

    if (pathname === "/api/v1/storage/mkdir") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = expectObjectBody(await readJsonBody(MAX_STORAGE_JSON_BODY), ["path"]);
      const entry = await storage.createDirectory(String(body.path ?? ""), "web-admin");
      sendJson(201, { entry });
      return;
    }

    if (pathname === "/api/v1/storage/upload") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      const ct = request.headers["content-type"] ?? "";
      if (!/^application\/octet-stream(?:\s*;|\s*$)/i.test(ct)) {
        throw new StorageError("INVALID_INPUT", 415, "文件上传必须使用 application/octet-stream 流式传输。");
      }
      const query = parseStrictQueryParams(rawUrl, ["dir", "name", "overwrite"]);
      const dir = query.get("dir") ?? "";
      const name = query.get("name");
      if (name === undefined) {
        throw new StorageError("INVALID_STORAGE_PATH", 400, "缺少上传文件名参数 name。");
      }
      const overwriteParam = query.get("overwrite");
      if (overwriteParam !== undefined && overwriteParam !== "0" && overwriteParam !== "1" && overwriteParam !== "true" && overwriteParam !== "false") {
        throw new StorageError("INVALID_INPUT", 400, "overwrite 参数无效。");
      }
      const overwrite = overwriteParam === "1" || overwriteParam === "true";

      let declaredLength: number | undefined;
      const clHeader = request.headers["content-length"];
      if (clHeader !== undefined) {
        if (typeof clHeader !== "string" || !/^\d{1,16}$/.test(clHeader) || !Number.isSafeInteger(Number(clHeader))) {
          throw new StorageError("INVALID_INPUT", 400, "Content-Length 请求头无效。");
        }
        declaredLength = Number(clHeader);
      }

      const abortController = new AbortController();
      const onAborted = () => abortController.abort();
      const onReqClose = () => {
        if (!request.complete) abortController.abort();
      };
      request.once("aborted", onAborted);
      request.once("close", onReqClose);

      try {
        const entry = await storage.uploadStream(dir, name, request, {
          ...(declaredLength !== undefined ? { declaredLength } : {}),
          overwrite,
          signal: abortController.signal,
          actor: "web-admin",
        });
        sendJson(201, { entry });
      } catch (error) {
        if (!request.complete && !request.destroyed) {
          request.resume();
          const mapped = mapSystemStorageError(error, "file");
          if (!response.headersSent && !response.destroyed) {
            sendJson(
              mapped.status,
              { error: mapped.code, message: mapped.message },
              { Connection: "close" },
            );
          }
          return;
        }
        throw error;
      } finally {
        request.off("aborted", onAborted);
        request.off("close", onReqClose);
      }
      return;
    }

    if (pathname === "/api/v1/storage/rename") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = expectObjectBody(await readJsonBody(MAX_STORAGE_JSON_BODY), ["path", "newName"]);
      if (typeof body.path !== "string" || typeof body.newName !== "string") {
        throw new StorageError("INVALID_STORAGE_PATH", 400, "重命名路径或新名称无效。");
      }
      const entry = await storage.renameItem(body.path, body.newName, "web-admin");
      sendJson(200, { entry });
      return;
    }

    if (pathname === "/api/v1/storage/move") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = expectObjectBody(await readJsonBody(MAX_STORAGE_JSON_BODY), ["sourcePath", "targetDir", "newName"]);
      if (
        typeof body.sourcePath !== "string" ||
        typeof body.targetDir !== "string" ||
        (body.newName !== undefined && typeof body.newName !== "string")
      ) {
        throw new StorageError("INVALID_STORAGE_PATH", 400, "移动参数格式无效。");
      }
      const entry = await storage.moveItem(
        body.sourcePath,
        body.targetDir,
        body.newName as string | undefined,
        "web-admin",
      );
      sendJson(200, { entry });
      return;
    }

    if (pathname === "/api/v1/storage/delete") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = expectObjectBody(await readJsonBody(MAX_STORAGE_JSON_BODY), ["path", "recursive"]);
      if (typeof body.path !== "string" || (body.recursive !== undefined && typeof body.recursive !== "boolean")) {
        throw new StorageError("INVALID_INPUT", 400, "删除参数格式无效。");
      }
      await storage.deleteItem(body.path, {
        recursive: Boolean(body.recursive),
        actor: "web-admin",
      });
      sendJson(200, { ok: true });
      return;
    }

    if (pathname === "/api/v1/storage/rescan") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      const usage = await storage.rescan();
      sendJson(200, { usage });
      return;
    }

    if (pathname === "/api/v1/storage/scan-cancel") {
      if (method !== "POST") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      storage.cancelScan();
      sendJson(200, { ok: true });
      return;
    }

    if (pathname === "/api/v1/storage/settings") {
      if (method === "GET") {
        parseStrictQueryParams(rawUrl, []);
        sendJson(200, { settings: storage.getSettings() });
        return;
      }
      if (method !== "PUT") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = await readJsonBody(MAX_STORAGE_JSON_BODY);
      const settings = await storage.updateSettings(body);
      const overview = await storage.getOverview();
      sendJson(200, { settings, overview });
      return;
    }

    if (pathname === "/api/v1/storage/permissions") {
      if (method !== "GET") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      const permissions = await storage.getPermissionsOverview();
      sendJson(200, permissions);
      return;
    }

    const permMatch = /^\/api\/v1\/storage\/permissions\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(pathname);
    if (permMatch) {
      if (method !== "PUT") {
        sendJson(405, { error: "METHOD_NOT_ALLOWED", message: "不支持的请求方法。" });
        return;
      }
      parseStrictQueryParams(rawUrl, []);
      assertJsonContentType(request);
      const body = await readJsonBody(MAX_STORAGE_JSON_BODY);
      const permissions = await storage.updateStarcorePermissions(permMatch[1]!, body);
      sendJson(200, { permissions });
      return;
    }

    sendJson(404, { error: "NOT_FOUND", message: "请求的存储接口不存在。" });
  } catch (error) {
    if (response.destroyed || response.headersSent) return;
    if (error instanceof RangeError && error.message === "BODY_TOO_LARGE") {
      sendJson(413, { error: "INVALID_INPUT", message: "管理请求体超出大小上限。" });
      return;
    }
    if (error instanceof SyntaxError) {
      sendJson(400, { error: "INVALID_INPUT", message: "请求体不是合法的 JSON。" });
      return;
    }
    const mapped = mapSystemStorageError(error, "general");
    sendJson(mapped.status, {
      error: mapped.code,
      message: mapped.message,
    });
  }
}
