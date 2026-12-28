import { setTimeout as delay } from "node:timers/promises";
import type { DirectoryState } from "../people-directory.js";
import { objectValue, platformText } from "./qq-profile.js";

export type QQGroupPart = "info" | "bot_state" | "members" | "member";
export type QQGroupMember = { openId: string; name?: string; card?: string; role?: string; isBot?: boolean };
export type QQGroupRead = (accountId: string, path: string, query?: Record<string, string | number>) => Promise<unknown>;

export type GroupCache = Partial<Record<QQGroupPart, { state: DirectoryState; retryAt: number; syncedAt: string | null; payload?: Record<string, unknown> }>>;
export type GroupSnapshot = { cache: GroupCache; members: QQGroupMember[] };

const day = 86_400_000;
const unavailable = "QQ_GROUP_UNAVAILABLE";
const invalid = "QQ_GROUP_UNRECOGNIZED";
const number = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const flag = (value: unknown) => typeof value === "boolean" ? value : undefined;
const string = (value: unknown) => platformText(value, 512);
const present = (value: object) => Object.values(value).some(field => field !== undefined);

function recordMember(value: unknown): QQGroupMember {
  const row = objectValue(value);
  const openId = platformText(row.member_openid, 1024);
  if (!openId) throw new Error(invalid);
  return { openId, name: string(row.nickname ?? row.username), card: string(row.member_nickname ?? row.member_nick ?? row.card),
    role: string(row.role ?? row.member_role), isBot: flag(row.bot ?? row.is_bot) };
}

export class QQGroupSync {
  private busy = false;
  private nextRequest = 0;
  constructor(private readonly read: QQGroupRead, private readonly signal: AbortSignal, private readonly clock = Date.now) {}

  async refresh(accountId: string, openId: string, snapshot: GroupSnapshot, memberOpenId?: string): Promise<{ state: DirectoryState }> {
    this.signal.throwIfAborted();
    const cache = snapshot.cache;
    const save = (part: QQGroupPart, state: DirectoryState, retryAt: number, payload?: Record<string, unknown>) => {
      this.signal.throwIfAborted();
      cache[part] = { state, retryAt, syncedAt: payload ? new Date(this.clock()).toISOString() : cache[part]?.syncedAt ?? null, payload: payload ?? cache[part]?.payload };
    };
    if (this.busy || this.clock() < this.nextRequest) return { state: "cooldown" };
    this.busy = true;
    const base = "/v2/groups/" + encodeURIComponent(openId);
    const deadline = this.clock() + 45_000;
    let backoff = 3000;
    const get = async (path: string, query?: Record<string, string | number>) => {
      this.signal.throwIfAborted();
      if (this.clock() >= deadline) throw new Error("QQ_GROUP_TIMEOUT");
      const result = objectValue(await this.read(accountId, base + path, query));
      this.signal.throwIfAborted();
      const code = result.code;
      if (code !== undefined && Number(code) !== 0) throw Object.assign(new Error(unavailable), { bizCode: code });
      return objectValue(result.data ?? result);
    };
    try {
      const parts: QQGroupPart[] = memberOpenId ? ["member"] : ["info", "bot_state", "members"];
      let state: DirectoryState = "cooldown";
      for (const part of parts) {
        if ((cache[part]?.retryAt ?? 0) > this.clock()) continue;
        try {
          if (part === "members") {
            const members = new Map<string, QQGroupMember>(), seen = new Set<string>();
            let cursor: string | undefined;
            for (let page = 0; page < 100; page++) {
              const result = await get("/members", { limit: 100, ...(cursor ? { cursor } : {}) });
              const items = result.members ?? result.items;
              if (!Array.isArray(items) || items.length > 100) throw new Error(invalid);
              for (const item of items) {
                const member = recordMember(item);
                members.set(member.openId, member);
              }
              const next = result.next_cursor;
              if (next === "" || next === null || (next === undefined && result.has_more === false)) {
                if (result.has_more === true) throw new Error(invalid);
                snapshot.members = [...members.values()];
                save(part, "available", this.clock() + 60_000, { count: members.size });
                state = "available";
                break;
              }
              cursor = platformText(next, 1024);
              if (!cursor || seen.has(cursor) || page === 99) throw new Error(invalid);
              seen.add(cursor);
              await delay(250, undefined, { signal: this.signal });
            }
          } else if (part === "member") {
            const reply = await get("/members/" + encodeURIComponent(memberOpenId!));
            const member = recordMember(reply.member ?? reply);
            if (member.openId !== memberOpenId) throw new Error(invalid);
            snapshot.members = snapshot.members.map(existing => existing.openId === member.openId ? { ...existing, ...member } : existing);
            save(part, "available", this.clock() + 5000);
            state = "available";
          } else {
            const reply = await get("/" + part);
            const row = objectValue(part === "info" ? reply.group ?? reply : reply.bot_state ?? reply);
            if (row.group_openid !== undefined && row.group_openid !== openId) throw new Error(invalid);
            const data = part === "info" ? {
              name: string(row.group_name ?? row.name), description: platformText(row.description ?? row.group_description, 2000),
              category: string(row.category ?? row.group_category), tags: Array.isArray(row.tags) ? row.tags.slice(0, 20).map(string).filter(Boolean) : undefined,
              memberCount: number(row.member_count ?? row.member_num), ownerOpenId: platformText(row.owner_openid, 1024),
              updatedAt: string(row.updated_at ?? row.update_time),
            } : {
              role: string(row.role ?? row.bot_role), joinedAt: string(row.joined_at ?? row.join_time),
              receiveScope: string(row.receive_scope ?? row.message_receive_scope), inGroup: flag(row.in_group),
            };
            if (!present(data)) throw new Error(invalid);
            save(part, "available", this.clock() + 60_000, data);
            state = "available";
          }
        } catch (error) {
          this.signal.throwIfAborted();
          const failure = objectValue(error);
          const denied = failure.httpStatus === 403 || Number(failure.bizCode) === 11253 || failure.httpStatus === 404;
          const limited = failure.httpStatus === 429;
          const status = denied ? "restricted" : failure.message === invalid ? "unrecognized" : "unavailable";
          save(part, status, this.clock() + (denied ? day : limited ? 5 * 60_000 : 60_000));
          if (state !== "available") state = status;
          if (limited) backoff = 5 * 60_000;
          if (limited || failure.message === "EXTENSION_NOT_CONNECTED" || failure.message === "QQ_GROUP_TIMEOUT") break;
        }
      }
      return { state };
    } finally { this.busy = false; this.nextRequest = this.clock() + backoff; }
  }
}
