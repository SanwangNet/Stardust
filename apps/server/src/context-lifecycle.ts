import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { bindBuiltInLibraryConversation } from "./context-library-bindings.js";

export const CONTEXT_LIBRARY_SCHEMA = 15;
export const CONTEXT_LIBRARY_SETTINGS_KEY = "context.library.v1";
export const CONTEXT_STARCORE_DEFAULTS_KEY = "context.starcores.v1";
export const supportedContextSchema = (version: number) => version === CONTEXT_LIBRARY_SCHEMA;

export const ELIGIBLE_CONTEXT_RECORD_SQL = `((c.channel_id='web' AND c.scope_id='web:default' AND p.channel_id='web-chat' AND p.provenance_kind='web_local'
  AND (m.role='user' OR m.status='complete'))
  OR (c.channel_id='qq-bot' AND c.scope_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
    AND p.account_key IS NOT NULL AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL)
    OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))))`;
const eligible = ELIGIBLE_CONTEXT_RECORD_SQL;

export type StarcoreDeclaredDefaults = {
  shortTermCapacity?: number;
  synthesisTriggerRatio?: number;
  longTermCapacity?: number;
};

export type ResolvedScopePolicy = {
  scopeId: string;
  channelId: string;
  modelId: string;
  capacity: number;
  triggerRatio: number;
  triggerCount: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  planning: {
    minRecords: number;
    minBytes: number;
    maxWaitMs: number;
    maxRecords: number;
    maxInputBytes: number;
    maxGapMs: number;
  };
};

const coreDefaultPlanning = {
  minRecords: 4,
  minBytes: 256,
  maxWaitMs: 900000,
  maxRecords: 50,
  maxInputBytes: 64000,
  maxGapMs: 1800000,
};

const builtInStarcoreDefaults: Readonly<Record<string, StarcoreDeclaredDefaults>> = {
  "qq-bot": { shortTermCapacity: 50, synthesisTriggerRatio: 80, longTermCapacity: 16000 },
  web: { shortTermCapacity: 50, synthesisTriggerRatio: 80, longTermCapacity: 16000 },
};

/** Exact integer ceiling of capacity * (triggerRatio / 100), avoiding IEEE 754 float drift. */
export function synthesisTriggerCount(capacity: number, triggerRatio: number): number {
  const cap = Math.max(1, Math.min(200, Math.trunc(capacity)));
  const ratio = Math.max(1, Math.min(100, Math.trunc(triggerRatio)));
  return Math.max(1, Math.floor((cap * ratio + 99) / 100));
}

export function isBatchSegmentEligible(
  recordCount: number,
  contentBytes: number,
  minRecords: number,
  minBytes: number,
  triggerCount: number,
): boolean {
  if (recordCount <= 0) return false;
  const effectiveMinRecords = Math.max(1, Math.min(minRecords, triggerCount));
  if (minBytes > 0 && contentBytes >= minBytes) return true;
  if (recordCount < effectiveMinRecords) return false;
  if (minBytes === 0 || effectiveMinRecords < minRecords) return true;
  return contentBytes >= Math.min(minBytes, 32);
}

export function selectConversationSegment<T extends { createdAt: string; content: string }>(
  available: readonly T[],
  planning: { minRecords: number; minBytes: number; maxRecords: number; maxGapMs: number },
  triggerCount: number,
): T[] {
  if (!available.length) return [];
  const effectiveMinRecords = Math.max(1, Math.min(planning.minRecords, triggerCount));
  let start = 0;
  while (start < available.length) {
    const window = available.slice(start, start + planning.maxRecords);
    let end = window.length;
    let runningBytes = Buffer.byteLength(window[0]!.content, "utf8");
    for (let i = 1; i < window.length; i++) {
      const gap = Date.parse(window[i]!.createdAt) - Date.parse(window[i - 1]!.createdAt);
      if (gap > planning.maxGapMs && isBatchSegmentEligible(i, runningBytes, planning.minRecords, planning.minBytes, triggerCount)) {
        end = i;
        break;
      }
      runningBytes += Buffer.byteLength(window[i]!.content, "utf8");
    }
    const candidate = window.slice(0, end);
    const candidateBytes = candidate.reduce((sum, item) => sum + Buffer.byteLength(item.content, "utf8"), 0);
    if (isBatchSegmentEligible(candidate.length, candidateBytes, planning.minRecords, planning.minBytes, triggerCount)) {
      return candidate;
    }
    if (start + end >= available.length) break;
    start += end;
  }
  const fallback = available.slice(0, planning.maxRecords);
  const fallbackBytes = fallback.reduce((sum, item) => sum + Buffer.byteLength(item.content, "utf8"), 0);
  if (fallback.length >= effectiveMinRecords && isBatchSegmentEligible(fallback.length, fallbackBytes, planning.minRecords, planning.minBytes, triggerCount)) {
    return fallback;
  }
  return [];
}

export function readStoredStarcoreDefaults(
  db: DatabaseSync,
  channelId: string,
  inMemory?: StarcoreDeclaredDefaults,
): StarcoreDeclaredDefaults {
  if (inMemory) return inMemory;
  const row = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_STARCORE_DEFAULTS_KEY);
  if (row && typeof row.value === "string") {
    try {
      const map = JSON.parse(row.value) as Record<string, StarcoreDeclaredDefaults>;
      if (map && typeof map === "object" && map[channelId]) return map[channelId]!;
    } catch { /* Fall back to built-in declaration. */ }
  }
  return builtInStarcoreDefaults[channelId] ?? {};
}

export function resolveChannelDefaultsFromDb(
  db: DatabaseSync,
  channelId: string,
  inMemory?: StarcoreDeclaredDefaults,
): {
  starcoreCapacity: number;
  starcoreTriggerRatio: number;
  starcoreOrganizeThreshold: number;
  effectiveDefaultCapacity: number;
  effectiveDefaultTriggerRatio: number;
  effectiveDefaultOrganizeThreshold: number;
  autoOrganize: boolean;
  modelId: string;
  planning: ResolvedScopePolicy["planning"];
} {
  const contract = readStoredStarcoreDefaults(db, channelId, inMemory);
  const starcoreCapacity =
    typeof contract.shortTermCapacity === "number" && Number.isInteger(contract.shortTermCapacity) && contract.shortTermCapacity >= 1 && contract.shortTermCapacity <= 200
      ? contract.shortTermCapacity
      : 50;
  const starcoreTriggerRatio =
    typeof contract.synthesisTriggerRatio === "number" && Number.isInteger(contract.synthesisTriggerRatio) && contract.synthesisTriggerRatio >= 1 && contract.synthesisTriggerRatio <= 100
      ? contract.synthesisTriggerRatio
      : 80;
  const starcoreOrganizeThreshold =
    typeof contract.longTermCapacity === "number" && Number.isSafeInteger(contract.longTermCapacity) && contract.longTermCapacity >= 1 && contract.longTermCapacity <= 10_000_000
      ? contract.longTermCapacity
      : 16000;

  const settingsRow = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
  const raw = settingsRow && typeof settingsRow.value === "string" ? (JSON.parse(settingsRow.value) as Record<string, unknown>) : {};
  const overrides = (raw.globalOverrides && typeof raw.globalOverrides === "object" ? raw.globalOverrides : {}) as {
    capacity?: boolean;
    triggerRatio?: boolean;
    organizeThreshold?: boolean;
  };
  const globalCap = typeof raw.capacity === "number" && Number.isInteger(raw.capacity) && raw.capacity >= 1 && raw.capacity <= 200 ? raw.capacity : 50;
  const globalRatio = typeof raw.triggerRatio === "number" && Number.isInteger(raw.triggerRatio) && raw.triggerRatio >= 1 && raw.triggerRatio <= 100 ? raw.triggerRatio : 80;
  const globalThreshold = typeof raw.organizeThreshold === "number" && Number.isSafeInteger(raw.organizeThreshold) && raw.organizeThreshold >= 1 && raw.organizeThreshold <= 10_000_000 ? raw.organizeThreshold : 16000;

  const useGlobalCap = overrides.capacity === true || (typeof raw.capacity === "number" && raw.capacity !== 50);
  const useGlobalRatio = overrides.triggerRatio === true || (typeof raw.triggerRatio === "number" && raw.triggerRatio !== 80);
  const useGlobalThreshold = overrides.organizeThreshold === true || (typeof raw.organizeThreshold === "number" && raw.organizeThreshold !== 16000);

  const rawPlanning = (raw.planning && typeof raw.planning === "object" && !Array.isArray(raw.planning) ? raw.planning : {}) as Partial<typeof coreDefaultPlanning>;
  const planning = {
    minRecords: typeof rawPlanning.minRecords === "number" ? rawPlanning.minRecords : coreDefaultPlanning.minRecords,
    minBytes: typeof rawPlanning.minBytes === "number" ? rawPlanning.minBytes : coreDefaultPlanning.minBytes,
    maxWaitMs: typeof rawPlanning.maxWaitMs === "number" ? rawPlanning.maxWaitMs : coreDefaultPlanning.maxWaitMs,
    maxRecords: typeof rawPlanning.maxRecords === "number" ? rawPlanning.maxRecords : coreDefaultPlanning.maxRecords,
    maxInputBytes: typeof rawPlanning.maxInputBytes === "number" ? rawPlanning.maxInputBytes : coreDefaultPlanning.maxInputBytes,
    maxGapMs: typeof rawPlanning.maxGapMs === "number" ? rawPlanning.maxGapMs : coreDefaultPlanning.maxGapMs,
  };

  return {
    starcoreCapacity,
    starcoreTriggerRatio,
    starcoreOrganizeThreshold,
    effectiveDefaultCapacity: useGlobalCap ? globalCap : starcoreCapacity,
    effectiveDefaultTriggerRatio: useGlobalRatio ? globalRatio : starcoreTriggerRatio,
    effectiveDefaultOrganizeThreshold: useGlobalThreshold ? globalThreshold : starcoreOrganizeThreshold,
    autoOrganize: typeof raw.autoOrganize === "boolean" ? raw.autoOrganize : true,
    modelId: typeof raw.modelId === "string" ? raw.modelId.trim() : "",
    planning,
  };
}

export function resolveScopePolicyFromDb(
  db: DatabaseSync,
  scopeId: string,
  inMemory?: StarcoreDeclaredDefaults,
): ResolvedScopePolicy {
  const row = db.prepare(`SELECT id, channel_id AS channelId, capacity, trigger_ratio AS triggerRatio,
    organize_threshold AS organizeThreshold, auto_organize AS autoOrganize FROM context_scopes WHERE id=?`).get(scopeId);
  if (!row) throw new Error("NOT_FOUND");
  const channelId = String(row.channelId);
  const defaults = resolveChannelDefaultsFromDb(db, channelId, inMemory);
  const capacity = typeof row.capacity === "number" ? Number(row.capacity) : defaults.effectiveDefaultCapacity;
  const triggerRatio = typeof row.triggerRatio === "number" ? Number(row.triggerRatio) : defaults.effectiveDefaultTriggerRatio;
  const organizeThreshold = typeof row.organizeThreshold === "number" ? Number(row.organizeThreshold) : defaults.effectiveDefaultOrganizeThreshold;
  const autoOrganize = row.autoOrganize === null || row.autoOrganize === undefined ? defaults.autoOrganize : Boolean(row.autoOrganize);
  return {
    scopeId,
    channelId,
    modelId: defaults.modelId,
    capacity,
    triggerRatio,
    triggerCount: synthesisTriggerCount(capacity, triggerRatio),
    organizeThreshold,
    autoOrganize,
    planning: defaults.planning,
  };
}

export function countScopeActiveRecords(db: DatabaseSync, scopeId: string): number {
  const row = db.prepare(`SELECT count(*) AS n FROM context_records r
    JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
    JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id
    WHERE sc.scope_id=? AND r.active=1 AND ${eligible}`).get(scopeId);
  return Number(row?.n ?? 0);
}

/** Evicts oldest active short-term records exceeding capacity while preserving all raw messages. */
export function enforceScopeRollingWindow(db: DatabaseSync, scopeId: string, explicitCapacity?: number): number {
  const capacity = explicitCapacity ?? resolveScopePolicyFromDb(db, scopeId).capacity;
  const activeRows = db.prepare(`SELECT r.message_id AS messageId FROM context_records r
    JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
    JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id
    WHERE sc.scope_id=? AND r.active=1 AND ${eligible}
    ORDER BY r.ordinal ASC`).all(scopeId);
  const overflow = activeRows.length - capacity;
  if (overflow <= 0) return 0;
  const now = new Date().toISOString();
  const deactivate = db.prepare("UPDATE context_records SET active=0 WHERE message_id=? AND active=1");
  const recordExit = db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at) VALUES(?,'WINDOW_EVICTED',?)");
  let evicted = 0;
  for (let i = 0; i < overflow; i++) {
    const mid = String(activeRows[i]!.messageId);
    const changed = Number(deactivate.run(mid).changes);
    if (changed) {
      recordExit.run(mid, now);
      evicted += changed;
    }
  }
  return evicted;
}

export function scopeHasEligibleSynthesisBatch(
  db: DatabaseSync,
  scopeId: string,
  policy?: ResolvedScopePolicy,
  blocked?: Readonly<Record<string, { failures: number; maxOrdinal: number; error: string }>>,
): boolean {
  const resolved = policy ?? resolveScopePolicyFromDb(db, scopeId);
  const conversations = db.prepare(`SELECT r.conversation_id AS conversationId, min(r.ordinal) AS firstOrdinal, max(r.ordinal) AS maxOrdinal
    FROM context_records r
    JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
    JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id
    WHERE sc.scope_id=? AND r.active=1 AND ${eligible}
    GROUP BY r.conversation_id
    ORDER BY firstOrdinal ASC`).all(scopeId);
  const queryRecords = db.prepare(`SELECT m.created_at AS createdAt, m.content
    FROM context_records r
    JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id
    WHERE r.conversation_id=? AND r.active=1 AND ${eligible}
    ORDER BY m.sequence ASC`);
  for (const conv of conversations) {
    const convId = String(conv.conversationId);
    const maxOrd = Number(conv.maxOrdinal ?? 0);
    const failure = blocked?.[convId];
    if (failure && failure.failures >= 3 && maxOrd <= failure.maxOrdinal) continue;
    const rows = queryRecords.all(convId) as { createdAt: string; content: string }[];
    const segment = selectConversationSegment(rows, resolved.planning, resolved.triggerCount);
    if (segment.length > 0) return true;
  }
  return false;
}

/** Opens or wakes the scope's single synthesis cycle when capacity trigger is met. */
export function syncScopeSynthesisCycle(db: DatabaseSync, scopeId: string, inMemory?: StarcoreDeclaredDefaults): string | null {
  const policy = resolveScopePolicyFromDb(db, scopeId, inMemory);
  const existingSynth = db.prepare(`SELECT id, status, snapshot FROM context_library_jobs
    WHERE scope_id=? AND kind='synthesize' AND status IN ('pending','processing','failed') LIMIT 1`).get(scopeId);
  if (existingSynth) {
    const id = String(existingSynth.id);
    if (existingSynth.status === "failed" && policy.modelId) {
      let state: { conversationFailures?: Record<string, { failures: number; maxOrdinal: number; error: string }>; retryAfter?: number } = {};
      try { state = JSON.parse(String(existingSynth.snapshot)); } catch {}
      const failures = { ...(state.conversationFailures ?? {}) };
      let changed = false;
      for (const [convId, info] of Object.entries(failures)) {
        const curMax = Number(db.prepare(`SELECT coalesce(max(r.ordinal),0) AS m FROM context_records r
          JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
          JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
          WHERE r.conversation_id=? AND r.active=1 AND ${eligible}`).get(convId)?.m ?? 0);
        if (curMax > info.maxOrdinal || curMax === 0) {
          delete failures[convId];
          changed = true;
        }
      }
      if (scopeHasEligibleSynthesisBatch(db, scopeId, policy, failures)) {
        const nextState = { ...state, conversationFailures: failures, retryAfter: undefined };
        db.prepare("UPDATE context_library_jobs SET status='pending', finished_at=NULL, snapshot=? WHERE id=? AND status='failed'")
          .run(JSON.stringify(nextState), id);
        return id;
      }
      if (changed) {
        db.prepare("UPDATE context_library_jobs SET snapshot=? WHERE id=?").run(JSON.stringify({ ...state, conversationFailures: failures }), id);
      }
    }
    return id;
  }

  if (!policy.modelId) return null;
  const activeCount = countScopeActiveRecords(db, scopeId);
  if (activeCount < policy.triggerCount) return null;
  if (!scopeHasEligibleSynthesisBatch(db, scopeId, policy)) return null;

  if (db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing') LIMIT 1").get(scopeId)) {
    return null;
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE context_library_jobs SET status='cancelled', error='SUPERSEDED_BY_SYNTHESIS', finished_at=? WHERE scope_id=? AND kind='organize' AND status='failed'")
    .run(now, scopeId);
  const scopeRev = Number(db.prepare("SELECT revision FROM context_scopes WHERE id=?").get(scopeId)?.revision ?? 0);
  const id = randomUUID();
  const initialState = {
    kind: "synthesize" as const,
    records: [],
    entries: [],
    scopeRevision: scopeRev,
    conversations: [] as string[],
    completedBatches: 0,
    conversationFailures: {},
  };
  db.prepare(`INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at)
    VALUES(?,?,'synthesize','pending',?,0,?)`).run(id, scopeId, JSON.stringify(initialState), now);
  return id;
}

export function isScopeLongTermPaused(db: DatabaseSync, scopeId: string, inMemory?: StarcoreDeclaredDefaults): boolean {
  if (db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status IN ('pending','processing','failed') LIMIT 1").get(scopeId)) {
    return true;
  }
  let policy: ResolvedScopePolicy;
  try { policy = resolveScopePolicyFromDb(db, scopeId, inMemory); } catch { return false; }
  if (!policy.modelId) return false;
  if (countScopeActiveRecords(db, scopeId) < policy.triggerCount) return false;
  return scopeHasEligibleSynthesisBatch(db, scopeId, policy);
}

/** Install shared context and name infrastructure in the migration transaction. */
export function installContextInfrastructure(db:DatabaseSync,bootstrap:boolean):void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_records(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,admitted_status TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)));
    CREATE INDEX IF NOT EXISTS context_records_active ON context_records(conversation_id,active,ordinal);
    CREATE TABLE IF NOT EXISTS context_record_exits(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,reason TEXT NOT NULL,exited_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_bootstrap(id INTEGER PRIMARY KEY CHECK(id=1),through_sequence INTEGER NOT NULL);
    INSERT OR IGNORE INTO context_bootstrap SELECT 1,coalesce(max(sequence),0) FROM messages;
    CREATE TABLE IF NOT EXISTS context_record_timing(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,admitted_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS context_archived_records(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,archived_at TEXT NOT NULL,reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_message_names(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_grants(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,target_id TEXT NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS context_grants_active ON context_grants(target_id,source_id) WHERE revoked_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS context_grants_conversation_removed AFTER DELETE ON conversations BEGIN UPDATE context_grants SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL AND (source_id=OLD.id OR target_id=OLD.id); END;
    CREATE TABLE IF NOT EXISTS identity_name_history (
      identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE, space_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL, observed_at TEXT NOT NULL, source TEXT NOT NULL,
      PRIMARY KEY(identity_id,space_id,observed_at,name)
    );
    CREATE TRIGGER IF NOT EXISTS context_identity_name_insert AFTER INSERT ON identities WHEN NEW.display_name IS NOT NULL BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.id,'',NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_identity_name_update AFTER UPDATE OF display_name ON identities WHEN NEW.display_name IS NOT NULL AND NEW.display_name IS NOT OLD.display_name BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.id,'',NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_member_name_insert AFTER INSERT ON memberships WHEN NEW.display_name IS NOT NULL BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.identity_id,NEW.space_id,NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_member_name_update AFTER UPDATE OF display_name ON memberships WHEN NEW.display_name IS NOT NULL AND NEW.display_name IS NOT OLD.display_name BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.identity_id,NEW.space_id,NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    INSERT OR IGNORE INTO identity_name_history SELECT id,'',display_name,display_name_observed_at,display_name_source FROM identities WHERE display_name IS NOT NULL AND display_name_observed_at IS NOT NULL AND display_name_source IS NOT NULL;
    INSERT OR IGNORE INTO identity_name_history SELECT identity_id,space_id,display_name,display_name_observed_at,display_name_source FROM memberships WHERE display_name IS NOT NULL AND display_name_observed_at IS NOT NULL AND display_name_source IS NOT NULL;

  `);
  if(bootstrap) db.exec(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status) SELECT id,conversation_id,status FROM (SELECT m.id,m.conversation_id,m.status,m.sequence,row_number() OVER(PARTITION BY m.conversation_id ORDER BY m.sequence DESC) AS position FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id WHERE ${eligible}) WHERE position<=50 ORDER BY sequence`);
}

/** Called in the same transaction as the trusted writer. Consumed references prevent re-admission. */
export function admitContextRecords(db: DatabaseSync, conversationId: string, requestId: string, deferAdmission = false): void {
  if (!supportedContextSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version))) throw new Error("CONTEXT_UNAVAILABLE");
  const scopeId = bindBuiltInLibraryConversation(db,conversationId);
  if (deferAdmission) return;
  db.prepare(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
    SELECT m.id,m.conversation_id,m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND m.request_id=? AND ${eligible}
    AND m.sequence>(SELECT through_sequence FROM context_bootstrap WHERE id=1) ORDER BY m.sequence`).run(conversationId, requestId);
  db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
    SELECT a.message_id,? FROM context_records a JOIN messages m ON m.id=a.message_id WHERE a.conversation_id=? AND m.request_id=?`).run(Date.now(),conversationId,requestId);
  enforceScopeRollingWindow(db, scopeId);
  syncScopeSynthesisCycle(db, scopeId);
}
