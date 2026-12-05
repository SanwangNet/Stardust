import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactContextText, type ContextRecord } from "./context-common.js";
import { ELIGIBLE_CONTEXT_RECORD_SQL, isScopeLongTermPaused, type StarcoreDeclaredDefaults } from "./context-lifecycle.js";
import { readLibraryEntries, type LibraryEntryView } from "./context-library-reader.js";
import { resolveMessageIdentityAndPerson, resolvePersonNameInfo } from "./memory-store.js";

export type ContextSource = { id: string; channelId: string; conversationType: string | null };
export type LibraryAudience = { accountKey: string; conversationType: string; spaceKey: string | null };
export type AuthorizedLibraryEntry = LibraryEntryView & {
  channelId: string;
  conversationType: string | null;
  firstSequence: number;
  lastSequence: number;
  groupname?: string;
};
export const ELIGIBLE_CONTEXT_RECORD = ELIGIBLE_CONTEXT_RECORD_SQL;
const eligible = ELIGIBLE_CONTEXT_RECORD;

const validSourceWhere = `((c.channel_id='web' AND c.scope_id='web:default')
  OR (c.channel_id='qq-bot' AND c.scope_id=c.id)
  OR EXISTS (SELECT 1 FROM context_scope_conversations sc WHERE sc.conversation_id=c.id AND c.scope_id NOT LIKE 'unbound:%'))`;

/** Validates source authenticity and reads global short-term and long-term context across all scopes. */
export class ContextLibraryAccess {
  constructor(
    private readonly db: DatabaseSync,
    private readonly lookupDefaults?: (channelId: string) => StarcoreDeclaredDefaults | undefined,
  ) {}

  private source(id: string): ContextSource | undefined {
    return this.db
      .prepare(
        `SELECT c.id, c.channel_id AS channelId,
          CASE WHEN c.channel_id='web' THEN 'web' ELSE (
            SELECT p.conversation_type FROM messages m
            JOIN message_provenance p ON p.message_id=m.id
            WHERE m.conversation_id=c.id AND p.provenance_kind='trusted_channel' LIMIT 1
          ) END AS conversationType
         FROM conversations c WHERE c.id=? AND ${validSourceWhere}`,
      )
      .get(id) as ContextSource | undefined;
  }

  hasSource(id: string): boolean {
    return Boolean(this.source(id));
  }

  sources(): ContextSource[] {
    return this.db
      .prepare(
        `SELECT c.id, c.channel_id AS channelId,
          CASE WHEN c.channel_id='web' THEN 'web' ELSE (
            SELECT p.conversation_type FROM messages m
            JOIN message_provenance p ON p.message_id=m.id
            WHERE m.conversation_id=c.id AND p.provenance_kind='trusted_channel' LIMIT 1
          ) END AS conversationType
         FROM conversations c WHERE ${validSourceWhere}
         ORDER BY c.created_at ASC, c.id ASC`,
      )
      .all() as unknown as ContextSource[];
  }

  scopeForConversation(conversationId: string): string | undefined {
    const row = this.db.prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id=?").get(conversationId);
    return row ? String(row.scopeId) : undefined;
  }

  isScopeLongTermPaused(scopeId: string): boolean {
    const ch = this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
    const inMemory = ch && typeof ch.channelId === "string" ? this.lookupDefaults?.(ch.channelId) : undefined;
    return isScopeLongTermPaused(this.db, scopeId, inMemory);
  }

  isLongTermPausedForConversation(conversationId: string): boolean {
    const scopeId = this.scopeForConversation(conversationId);
    return scopeId ? this.isScopeLongTermPaused(scopeId) : false;
  }

  groupName(conversationId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT s.display_name AS name, p.account_key AS accountKey, p.space_key AS spaceKey FROM messages m
         JOIN message_provenance p ON p.message_id=m.id
         JOIN spaces s ON s.provider_id='qq' AND s.account_id=p.account_key AND s.space_type='group' AND s.external_id=p.space_key
         WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
           AND p.conversation_type='group' AND s.display_name IS NOT NULL LIMIT 1`,
      )
      .get(conversationId);
    if (typeof row?.name !== "string" || !row.name.trim()) return undefined;
    const senders = this.db
      .prepare(
        `SELECT DISTINCT p.sender_key AS sender FROM messages m JOIN message_provenance p ON p.message_id=m.id
         WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
           AND p.sender_key IS NOT NULL LIMIT 10001`,
      )
      .all(conversationId);
    if (senders.length > 10000) return undefined;
    return redactContextText(row.name, [
      typeof row.accountKey === "string" ? row.accountKey : null,
      typeof row.spaceKey === "string" ? row.spaceKey : null,
      ...senders.map(item => (typeof item.sender === "string" ? item.sender : null)),
    ]);
  }

  private hasPeopleTable(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='people'").get());
  }

  senderDisplayName(
    accountKey: string,
    senderKey: string,
    conversationType: string,
    spaceKey: string | null,
    extraSecrets: (string | null | undefined)[] = [],
  ): string | undefined {
    const allSecrets = [accountKey, senderKey, spaceKey, ...extraSecrets];
    if (this.hasPeopleTable()) {
      const resolved = resolveMessageIdentityAndPerson(this.db, {
        channelId: "qq-bot",
        authorKind: "platform_user",
        accountKey,
        senderKey,
        spaceKey,
        conversationType,
      });
      if (resolved) {
        return resolvePersonNameInfo(this.db, resolved.personId, {
          currentSceneName: resolved.currentSceneName,
          secrets: allSecrets,
        }).named;
      }
    }
    const row = this.db
      .prepare(
        `SELECT coalesce(mem.display_name, ident.display_name) AS name
         FROM identities ident
         LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
         LEFT JOIN spaces s ON s.id=ident.scope_space_id
         WHERE ident.provider_id='qq' AND ident.account_id=? AND ident.external_id=? AND
           ((?='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=?)
             OR (?='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account'))
         LIMIT 1`,
      )
      .get(accountKey, senderKey, conversationType, spaceKey, conversationType);
    if (typeof row?.name !== "string" || !row.name.trim()) return undefined;
    return redactContextText(row.name.trim(), allSecrets);
  }

  records(conversationId: string, before?: number): ContextRecord[] {
    const hasPeople = this.hasPeopleTable();
    const rawRows = this.db
      .prepare(
        `SELECT m.id,m.sequence,m.conversation_id AS conversationId,c.channel_id AS channelId,c.starcore_id AS starcoreId,
          m.role,m.status,m.content,m.created_at AS createdAt,p.author_kind AS authorKind,
          p.sender_key AS senderKey,p.account_key AS accountKey,p.space_key AS spaceKey,
          p.identity_id AS identityId,p.space_id AS spaceId,p.conversation_type AS conversationType,r.admitted_status AS admittedStatus,
          (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
          (SELECT coalesce(mem.display_name,ident.display_name) FROM identities ident
            LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id LEFT JOIN spaces s ON s.id=ident.scope_space_id
            WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
              ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
                OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS fallbackName
         FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id JOIN conversations c ON c.id=m.conversation_id
         JOIN message_provenance p ON p.message_id=m.id
         WHERE r.conversation_id=? AND r.active=1 AND (? IS NULL OR m.sequence<?) AND ${eligible} ORDER BY m.sequence`,
      )
      .all(conversationId, before ?? null, before ?? null) as Array<ContextRecord & { authorKind?: string | null; fallbackName?: string | null }>;
    const resolvedByRow = rawRows.map(row =>
      hasPeople
        ? resolveMessageIdentityAndPerson(this.db, {
            channelId: row.channelId,
            authorKind: row.authorKind,
            accountKey: row.accountKey,
            senderKey: row.senderKey,
            spaceKey: row.spaceKey,
            conversationType: row.conversationType,
          })
        : null,
    );
    const secrets = [
      ...this.db
        .prepare(
          `SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey FROM messages m
           JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`,
        )
        .all(conversationId)
        .flatMap(row => [row.accountKey, row.spaceKey, row.senderKey].filter((value): value is string => typeof value === "string")),
      ...resolvedByRow.map(item => item?.personId).filter((value): value is string => typeof value === "string"),
    ];
    return rawRows.map((row, idx) => {
      const resolved = resolvedByRow[idx];
      const personId = resolved?.personId ?? null;
      const identityId = resolved?.identityId ?? row.identityId ?? null;
      const spaceId = resolved?.spaceId ?? row.spaceId ?? null;
      const resolvedCurrentName = resolved
        ? (resolvePersonNameInfo(this.db, resolved.personId, {
            currentSceneName: resolved.currentSceneName,
            secrets,
          }).named ?? null)
        : row.fallbackName
          ? redactContextText(row.fallbackName, secrets)
          : null;
      const { authorKind: _authorKind, fallbackName: _fallbackName, ...record } = row;
      return {
        ...record,
        identityId,
        personId,
        spaceId,
        safeContent: redactContextText(record.content, secrets),
        observedName: record.observedName ? redactContextText(record.observedName, secrets) : null,
        currentName: resolvedCurrentName,
      };
    });
  }

  entries(conversationId: string, before?: number, audience?: LibraryAudience): AuthorizedLibraryEntry[] {
    const source = this.source(conversationId),
      scopeId = this.scopeForConversation(conversationId);
    if (!source || !scopeId) return [];
    const readSources = this.db.prepare(
      `SELECT m.sequence,p.account_key AS accountKey,p.space_key AS spaceKey,p.conversation_type AS conversationType
       FROM context_library_sources s JOIN messages m ON m.id=s.message_id JOIN message_provenance p ON p.message_id=m.id
       WHERE s.entry_id=? AND s.version=? ORDER BY m.sequence`,
    );
    return readLibraryEntries(this.db, scopeId, conversationId).flatMap(entry => {
      const sources = readSources.all(entry.id, entry.version);
      if (!sources.length || (before !== undefined && sources.some(row => Number(row.sequence) >= before))) return [];
      const first = sources[0]!;
      if (
        source.channelId === "qq-bot" &&
        sources.some(
          row =>
            row.accountKey !== first.accountKey ||
            row.spaceKey !== first.spaceKey ||
            row.conversationType !== first.conversationType,
        )
      ) {
        return [];
      }
      if (
        audience &&
        sources.some(
          row =>
            row.accountKey !== audience.accountKey ||
            row.spaceKey !== audience.spaceKey ||
            row.conversationType !== audience.conversationType,
        )
      ) {
        return [];
      }
      const resolvedType = source.conversationType ?? (typeof first.conversationType === "string" ? first.conversationType : null);
      return [
        {
          ...entry,
          channelId: source.channelId,
          conversationType: resolvedType,
          firstSequence: Number(first.sequence),
          lastSequence: Number(sources.at(-1)!.sequence),
        },
      ];
    });
  }

  /** Main Agent read projection: pauses long-term entries while the owning scope has an active synthesis cycle. */
  agentEntries(conversationId: string, before?: number, audience?: LibraryAudience): AuthorizedLibraryEntry[] {
    const scopeId = this.scopeForConversation(conversationId);
    if (!scopeId || this.isScopeLongTermPaused(scopeId)) return [];
    return this.entries(conversationId, before, audience);
  }

  version(conversationId: string): string {
    // Include mutable content, provenance, status, names and synthesis-pause state.
    const raw = this.records(conversationId);
    const paused = this.isLongTermPausedForConversation(conversationId);
    const entries = this.db
      .prepare("SELECT id,version FROM context_library_entries WHERE conversation_id=? AND status='active' ORDER BY id")
      .all(conversationId);
    return createHash("sha256")
      .update(JSON.stringify([raw, paused, entries]))
      .digest("hex");
  }

  globalVersion(): string {
    const memRev = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_state'").get()
      ? Number(this.db.prepare("SELECT revision FROM memory_state WHERE id=1").get()?.revision ?? 0)
      : 0;
    return createHash("sha256")
      .update(JSON.stringify([memRev, this.sources().map(source => [source.id, this.version(source.id)])]))
      .digest("hex");
  }
}
