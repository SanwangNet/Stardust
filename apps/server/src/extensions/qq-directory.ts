import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { DirectoryCacheReader, DirectoryDetails, DirectoryIdentity, DirectoryProvider, DirectorySpace, LegacyDirectoryData, PublishDirectoryPortrait } from "../people-directory.js";
import type { StarcoreStorageHost } from "../storage-service.js";
import { downloadQQAvatar, qqAvatarUrl, type AvatarJob } from "./qq-avatar.js";
import { QQGroupSync, type GroupSnapshot, type QQGroupPart, type QQGroupRead } from "./qq-groups.js";
import type { QQProfileObservation } from "./qq-profile.js";

const hour = 3_600_000;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const groupName = (account: string, space: DirectorySpace) => `group-${digest([account, space.spaceType, space.externalId])}.json`;
const memberId = (account: string, space: DirectorySpace, externalId: string) => digest([account, space.externalId, externalId]);
const emptyGroup = (): GroupSnapshot => ({ cache: {}, members: [] });

function details(snapshot: GroupSnapshot): DirectoryDetails {
  const record = (key: "info" | "bot_state" | "members") => {
    const source = snapshot.cache[key];
    const payload = { ...source?.payload };
    delete payload.ownerOpenId;
    return { state: source?.state ?? "unverified", syncedAt: source?.syncedAt ?? null, payload } as const;
  };
  return { groupInfo: record("info"), groupBot: record("bot_state"), groupMembers: record("members") };
}

export const readQQDirectory: DirectoryCacheReader = async (read, account, space, page) => {
  const data = await read(groupName(account, space));
  if (!data) return {};
  const snapshot = JSON.parse(Buffer.from(data).toString("utf8")) as GroupSnapshot;
  return {
    details: details(snapshot),
    ...(page ? { members: snapshot.members.slice(page.offset, page.offset + page.limit)
      .map(({ openId, ...fields }) => ({ ...fields, id: memberId(account, space, openId),
        externalId: openId, identityType: "qq_group_member" })) } : {}),
  };
};

type PortraitEntry = QQProfileObservation & {
  identity: DirectoryIdentity;
  observedAt: string;
  url?: string;
  cachedUrl?: string;
  etag?: string | null;
  modified?: string | null;
  next: number;
  last: number;
};
type PortraitIndex = Record<string, PortraitEntry>;

export class QQDirectory implements DirectoryProvider {
  private readonly sync: QQGroupSync;
  private readonly pending = new Map<string, PortraitEntry>();
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = 0;
  private writing = false;
  private syncing = false;
  private root?: string;
  private opening?: Promise<string>;
  private readonly portraitsName: string;

  constructor(private readonly account: string, private readonly signal: AbortSignal,
    private readonly storage: StarcoreStorageHost, private readonly publish: PublishDirectoryPortrait,
    read: QQGroupRead, private readonly download = downloadQQAvatar,
    private readonly resolveIdentity: import("../people-directory.js").ResolveDirectoryIdentity = async () => undefined) {
    this.sync = new QQGroupSync(read, signal);
    this.portraitsName = `portraits-${digest(account)}.json`;
    signal.addEventListener("abort", () => { clearTimeout(this.timer); this.pending.clear(); }, { once: true });
  }

  private async path(name: string): Promise<string> {
    this.signal.throwIfAborted();
    this.root ??= await (this.opening ??= this.storage.openPrivateRoot!().finally(() => { this.opening = undefined; }));
    this.signal.throwIfAborted();
    return `${this.root}/${name}`;
  }

  private async read<T>(name: string, fallback: () => T): Promise<T> {
    const path = await this.path(name);
    try {
      const stream = await this.storage.readStream(path);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        this.signal.throwIfAborted();
        const bytes = Buffer.from(chunk);
        total += bytes.length;
        if (total > 32 * 1024 * 1024) throw new Error("DIRECTORY_CACHE_LIMIT");
        chunks.push(bytes);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
    } catch (error) {
      if ((error as { code?: string }).code === "FILE_NOT_FOUND") return fallback();
      throw error;
    }
  }

  private async write(name: string, data: unknown): Promise<void> {
    const path = await this.path(name);
    const bytes = Buffer.from(JSON.stringify(data));
    if (bytes.length > 32 * 1024 * 1024) throw new Error("DIRECTORY_CACHE_LIMIT");
    this.signal.throwIfAborted();
    await this.storage.writeStream(path, Readable.from([bytes]),
      { overwrite: true, declaredLength: bytes.length, signal: this.signal });
    this.signal.throwIfAborted();
  }

  async importLegacy(input: LegacyDirectoryData): Promise<void> {
    if (this.writing || this.syncing) throw new Error("DIRECTORY_BUSY");
    this.syncing = true;
    try {
      if (input.portraits.length) await this.withPortraits(async index => {
        for (const item of input.portraits) {
          const identity: DirectoryIdentity = { identityType: String(item.identityType), externalId: String(item.externalId) };
          if (item.spaceExternalId && item.spaceType) {
            identity.spaceExternalId = String(item.spaceExternalId);
            identity.spaceType = String(item.spaceType);
          }
          const key = digest(identity);
          index[key] ??= { identity, observedAt: String(item.observedAt), url: qqAvatarUrl(item.url),
            memberOpenId: typeof item.memberOpenId === "string" ? item.memberOpenId : undefined,
            unionOpenId: typeof item.unionOpenId === "string" ? item.unionOpenId : undefined,
            isBot: item.isBot == null ? undefined : Boolean(item.isBot),
            cachedUrl: qqAvatarUrl(item.cachedUrl), etag: typeof item.etag === "string" ? item.etag : null,
            modified: typeof item.modified === "string" ? item.modified : null, next: Number(item.next), last: Number(item.last) };
        }
        await this.write(this.portraitsName, index);
      });
      for (const group of input.spaces) {
        const name = groupName(this.account, group.space);
        const existing = await this.read<GroupSnapshot | undefined>(name, () => undefined);
        const snapshot = emptyGroup();
        for (const row of group.cache) {
          snapshot.cache[row.part as QQGroupPart] = { state: row.state as NonNullable<GroupSnapshot["cache"]["info"]>["state"],
            retryAt: Number(row.retryAt), syncedAt: typeof row.syncedAt === "string" ? row.syncedAt : null,
            payload: typeof row.payload === "string" ? JSON.parse(row.payload) as Record<string, unknown> : undefined };
        }
        const field = (value: unknown) => typeof value === "string" ? value : undefined;
        snapshot.members = group.members.map(row => ({ openId: String(row.openId),
          name: field(row.name), card: field(row.card), role: field(row.role), isBot: row.isBot == null ? undefined : Boolean(row.isBot) }));
        if (existing) {
          snapshot.cache = { ...snapshot.cache, ...existing.cache };
          if (existing.cache.members?.syncedAt) snapshot.members = existing.members;
        }
        await this.write(name, snapshot);
      }
    } finally { this.syncing = false; }
  }

  observe(identity: DirectoryIdentity, observedAt: string, profile: QQProfileObservation): void {
    if (this.signal.aborted || !Object.values(profile).some(value => value !== undefined)) return;
    const key = digest(identity);
    if (!this.pending.has(key) && this.pending.size >= 512) return;
    const earlier = this.pending.get(key);
    if (earlier && earlier.observedAt > observedAt) return;
    this.pending.set(key, { ...profile, identity, observedAt, url: qqAvatarUrl(profile.avatarUrl), next: 0, last: 0 });
    this.wake();
  }

  wake(ms = 500): void {
    if (this.signal.aborted || this.writing) return;
    const at = Date.now() + ms;
    if (this.timer && this.scheduledAt <= at) return;
    this.scheduledAt = at;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, ms);
    this.timer.unref();
  }

  private async withPortraits<T>(operation: (index: PortraitIndex) => Promise<T>): Promise<T> {
    this.writing = true;
    try { return await operation(await this.read<PortraitIndex>(this.portraitsName, () => ({}))); }
    finally { this.writing = false; this.wake(60_000); }
  }

  private async run(): Promise<void> {
    if (this.writing || this.signal.aborted) return;
    let more = false;
    try {
      await this.withPortraits(async index => {
        const observed = [...this.pending];
        let changed = false;
        for (const [key, entry] of observed) {
          const old = index[key];
          if (old && old.observedAt > entry.observedAt) continue;
          index[key] = { ...old, ...entry, memberOpenId: entry.memberOpenId ?? old?.memberOpenId,
            unionOpenId: entry.unionOpenId ?? old?.unionOpenId, isBot: entry.isBot ?? old?.isBot,
            avatarUrl: entry.avatarUrl ?? old?.avatarUrl, url: entry.url ?? old?.url, last: old?.last ?? 0,
            next: old && (!entry.url || entry.url === old.url) ? old.next : Math.max(0, (old?.last ?? 0) + 60_000) };
          changed = true;
        }
        if (changed) await this.write(this.portraitsName, index);
        for (const [key, entry] of observed) if (this.pending.get(key) === entry) this.pending.delete(key);
        const now = Date.now();
        const due = Object.entries(index).filter(([, entry]) => entry.url && entry.next <= now).sort((a,b) => a[1].next - b[1].next);
        const candidate = due[0];
        if (!candidate) return;
        more = due.length > 1;
        const [key, entry] = candidate;
        const observedIdentityId = await this.resolveIdentity(entry.identity);
        this.signal.throwIfAborted();
        if (!observedIdentityId) {
          entry.next = now + hour;
          await this.write(this.portraitsName, index);
          return;
        }
        const job: AvatarJob = { id: key, url: entry.url!, attemptedAt: now, generation: 0,
          etag: entry.cachedUrl === entry.url ? entry.etag ?? null : null, modified: entry.cachedUrl === entry.url ? entry.modified ?? null : null };
        entry.last = now;
        entry.next = now + hour;
        try {
          const result = await this.download(job, this.signal);
          this.signal.throwIfAborted();
          const newer = this.pending.get(key);
          if (newer?.url && newer.url !== entry.url) return;
          if (result.state === "downloaded" && !(await this.publish(entry.identity, result.body, observedIdentityId))) {
            await this.write(this.portraitsName, index);
            return;
          }
          entry.etag = result.etag;
          entry.modified = result.modified;
          entry.cachedUrl = job.url;
          entry.next = now + 24 * hour;
        } catch { this.signal.throwIfAborted(); }
        await this.write(this.portraitsName, index);
      });
    } catch { return; }
    if (more || this.pending.size) this.wake();
  }

  async resume(): Promise<void> {
    if (this.signal.aborted || this.timer) return;
    try {
      const root = await this.storage.findPrivateRoot?.();
      if (!root || this.signal.aborted) return;
      this.root = root;
      this.wake();
    } catch { /* A restored or unavailable root remains closed until authorized. */ }
  }

  async refreshAvatar(identity: DirectoryIdentity): Promise<boolean> {
    if (this.writing) return false;
    const queued = await this.withPortraits(async index => {
      const entry = index[digest(identity)];
      if (!entry?.url || entry.last > Date.now() - 60_000) return false;
      entry.next = Date.now();
      await this.write(this.portraitsName, index);
      return true;
    });
    if (queued) this.wake();
    return queued;
  }

  async refreshSpace(space: DirectorySpace, target?: string) {
    if (this.syncing) return { state: "cooldown" as const };
    this.syncing = true;
    try {
      const name = groupName(this.account, space);
      const snapshot = await this.read(name, emptyGroup);
      const member = target ? snapshot.members.find(value => memberId(this.account, space, value.openId) === target) : undefined;
      if (target && !member) throw new Error("NOT_FOUND");
      const result = await this.sync.refresh(this.account, space.externalId, snapshot, member?.openId);
      this.signal.throwIfAborted();
      if (result.state !== "cooldown") await this.write(name, snapshot);
      return { ...result, details: details(snapshot) };
    } finally { this.syncing = false; }
  }
}
