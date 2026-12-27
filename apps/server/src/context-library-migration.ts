import type { DatabaseSync } from "node:sqlite";
import { ensureContextAttemptDiagnosticColumns, installContextLibraryTables, installContextLibraryTriggers } from "./context-library.js";
import {
  ensureMemoryDiagnosticColumns,
  hasMemoryDiagnosticColumns,
  hasMemoryTables,
  installMemoryTables,
  migrateMemorySplitStatus,
} from "./memory-store.js";
import { ensureMemoryIndexDiagnosticColumns, hasMemoryIndexDiagnosticColumns, hasMemoryIndexTables, installMemoryIndexTables } from "./memory-index-schema.js";
import { hasLifecycleTables, installLifecycleTables } from "./lifecycle-store.js";
import { hasSandboxSchedulerTables, installSandboxSchedulerTables } from "./sandbox-scheduler-store.js";
import { ensureDynamicContextScope } from "./context-library-bindings.js";
import { contextScopeId } from "./context-scope.js";
import {
  CONTEXT_LIBRARY_SCHEMA,
  CONTEXT_LIBRARY_SETTINGS_KEY,
  ELIGIBLE_CONTEXT_RECORD_SQL,
  countScopeActiveRecords,
  enforceScopeRollingWindow,
  installContextInfrastructure,
  readStoredStarcoreOverridesMap,
  resolveScopePolicyFromDb,
  scopeHasEligibleSynthesisBatch,
  syncScopeSynthesisCycle,
  writeStoredStarcoreOverridesMap,
  type StoredPolicyOverride,
} from "./context-lifecycle.js";

export { CONTEXT_LIBRARY_SCHEMA, CONTEXT_LIBRARY_SETTINGS_KEY };

/** Safely folds conversation/instance scopes into their channel scope for single-scope channels (e.g. Web). */
export function consolidateChannelScopes(db: DatabaseSync, channelIds: readonly string[] = ["web"]): void {
  const now = new Date().toISOString();
  const cols = new Set(db.prepare("PRAGMA table_info(context_scopes)").all().map(row => String(row.name)));
  const hasTriggerRatio = cols.has("trigger_ratio");
  for (const channelId of channelIds) {
    const starcoreDefault = channelId === "web" ? "web-chat" : channelId;
    const targetId = contextScopeId({ channelId, starcoreId: starcoreDefault, conversationId: channelId }, "channel");
    const oldScopes = db
      .prepare(`SELECT id,mode,starcore_id AS starcoreId,capacity,
        ${hasTriggerRatio ? "trigger_ratio AS triggerRatio," : "NULL AS triggerRatio,"}
        organize_threshold AS threshold,auto_organize AS autoOrganize,revision,last_organized_at AS lastOrganizedAt,
        last_organize_before AS lastOrganizeBefore,last_organize_after AS lastOrganizeAfter
        FROM context_scopes WHERE channel_id=? ORDER BY rowid`)
      .all(channelId);
    const nonTarget = oldScopes.filter(row => String(row.id) !== targetId || String(row.mode) !== "channel");
    if (!nonTarget.length) continue;
    const existingTarget = oldScopes.find(row => String(row.id) === targetId && String(row.mode) === "channel");
    const pickConsistent = <T>(values: T[]): T | null => {
      const nonNull = values.filter(v => v !== null && v !== undefined);
      const unique = [...new Set(nonNull)];
      return unique.length === 1 ? unique[0]! : null;
    };
    const deltaRev = nonTarget.reduce((sum, row) => sum + Number(row.revision ?? 0), 0) + 1;
    if (!existingTarget) {
      const starcoreId = typeof nonTarget[0]?.starcoreId === "string" ? String(nonTarget[0].starcoreId) : starcoreDefault;
      const cap = pickConsistent(nonTarget.map(r => r.capacity as number | null));
      const ratio = pickConsistent(nonTarget.map(r => r.triggerRatio as number | null));
      const thresh = pickConsistent(nonTarget.map(r => r.threshold as number | null));
      const auto = pickConsistent(nonTarget.map(r => r.autoOrganize as number | null));
      const latestOrg = [...nonTarget]
        .filter(r => typeof r.lastOrganizedAt === "string")
        .sort((a, b) => String(b.lastOrganizedAt).localeCompare(String(a.lastOrganizedAt)))[0];
      if (hasTriggerRatio) {
        db.prepare(`INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,capacity,trigger_ratio,organize_threshold,auto_organize,revision,last_organized_at,last_organize_before,last_organize_after)
          VALUES(?,'channel',?,?,NULL,?,?,?,?,?,?,?,?)`).run(
          targetId,
          channelId,
          starcoreId,
          cap,
          ratio,
          thresh,
          auto,
          deltaRev,
          latestOrg?.lastOrganizedAt ?? null,
          latestOrg?.lastOrganizeBefore ?? null,
          latestOrg?.lastOrganizeAfter ?? null,
        );
      } else {
        db.prepare(`INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,capacity,organize_threshold,auto_organize,revision,last_organized_at,last_organize_before,last_organize_after)
          VALUES(?,'channel',?,?,NULL,?,?,?,?,?,?,?)`).run(
          targetId,
          channelId,
          starcoreId,
          cap,
          thresh,
          auto,
          deltaRev,
          latestOrg?.lastOrganizedAt ?? null,
          latestOrg?.lastOrganizeBefore ?? null,
          latestOrg?.lastOrganizeAfter ?? null,
        );
      }
    } else {
      db.prepare("UPDATE context_scopes SET revision=revision+? WHERE id=?").run(deltaRev, targetId);
    }
    for (const scopeRow of oldScopes) {
      const sid = String(scopeRow.id);
      const openOrganizes = db
        .prepare("SELECT json_extract(snapshot,'$.conversationId') AS conversationId FROM context_library_jobs WHERE scope_id=? AND kind='organize' AND status IN ('pending','processing')")
        .all(sid);
      for (const org of openOrganizes) {
        if (typeof org.conversationId === "string") {
          db.prepare("UPDATE context_scope_conversations SET organize_requested=1 WHERE conversation_id=?").run(org.conversationId);
        }
      }
      db.prepare("UPDATE context_library_jobs SET status='cancelled',error='SCOPE_CONSOLIDATED',finished_at=? WHERE scope_id=? AND status IN ('pending','processing','failed')").run(
        now,
        sid,
      );
    }
    for (const scopeRow of nonTarget) {
      const oldId = String(scopeRow.id);
      if (oldId === targetId) {
        db.prepare("UPDATE context_scopes SET mode='channel',instance_key=NULL WHERE id=?").run(targetId);
        continue;
      }
      db.prepare("UPDATE context_scope_conversations SET scope_id=?,organize_cursor=NULL,organize_batch_revision=NULL WHERE scope_id=?").run(targetId, oldId);
      db.prepare("UPDATE context_library_entries SET scope_id=? WHERE scope_id=?").run(targetId, oldId);
      db.prepare("UPDATE context_library_jobs SET scope_id=? WHERE scope_id=?").run(targetId, oldId);
      db.prepare("DELETE FROM context_scopes WHERE id=?").run(oldId);
    }
  }
}

function bindEligibleUnboundConversations(db: DatabaseSync): void {
  const unbound = db
    .prepare(`SELECT c.id, c.channel_id AS channelId, c.starcore_id AS starcoreId,
      (SELECT p.account_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
        WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
          AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS accountKey,
      (SELECT p.conversation_type FROM messages m JOIN message_provenance p ON p.message_id=m.id
        WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
          AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS conversationType,
      (SELECT p.space_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
        WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
          AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS spaceKey
      FROM conversations c
      WHERE ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))
        AND NOT EXISTS(SELECT 1 FROM context_scope_conversations sc WHERE sc.conversation_id=c.id)`)
    .all();

  for (const row of unbound) {
    const convId = String(row.id),
      channelId = String(row.channelId),
      starcoreId = String(row.starcoreId);
    if (channelId === "web") {
      ensureDynamicContextScope(db, { channelId, starcoreId, scopeKey: "default", conversationId: convId });
      continue;
    }
    if (channelId === "qq-bot") {
      if (typeof row.accountKey !== "string") continue;
      if (row.conversationType === "group" && typeof row.spaceKey === "string" && row.spaceKey) {
        const space = db
          .prepare("SELECT display_name AS displayName FROM spaces WHERE provider_id='qq' AND account_id=? AND space_type='group' AND external_id=? LIMIT 1")
          .get(row.accountKey, row.spaceKey);
        ensureDynamicContextScope(db, {
          channelId,
          starcoreId,
          instanceId: String(row.accountKey),
          scopeKey: `group:${row.spaceKey}`,
          displayName: typeof space?.displayName === "string" ? space.displayName : undefined,
          conversationId: convId,
        });
      } else {
        ensureDynamicContextScope(db, { channelId, starcoreId, scopeKey: "default", conversationId: convId });
      }
    }
  }
}

/** Converges legacy lossless-archived records into each scope's finite short-term window without losing raw history. */
function convergeArchivedAndWindowRecords(db: DatabaseSync): void {
  const now = new Date().toISOString();
  const archivedSet = new Set(
    db.prepare("SELECT message_id AS messageId FROM context_archived_records").all().map(row => String(row.messageId)),
  );
  db.exec("DELETE FROM context_archived_records;");
  db.prepare(`INSERT OR IGNORE INTO context_record_exits(message_id,reason,exited_at)
    SELECT message_id,'SYNTHESIZED',? FROM context_records WHERE active=0`).run(now);

  bindEligibleUnboundConversations(db);

  const deactivateRecord = db.prepare("UPDATE context_records SET active=0 WHERE message_id=? AND active=1");
  const insertExit = db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at) VALUES(?,?,?)");
  for (const scopeRow of db.prepare("SELECT id, revision FROM context_scopes ORDER BY id").all()) {
    const scopeId = String(scopeRow.id);
    const policy = resolveScopePolicyFromDb(db, scopeId);
    const activeRows = db
      .prepare(`SELECT r.message_id AS messageId FROM context_records r
        JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id
        JOIN message_provenance p ON p.message_id=m.id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD_SQL}
        ORDER BY r.ordinal ASC`)
      .all(scopeId);
    const overflow = activeRows.length - policy.capacity;
    if (overflow > 0) {
      for (let i = 0; i < overflow; i++) {
        const msgId = String(activeRows[i]!.messageId);
        if (deactivateRecord.run(msgId).changes) {
          insertExit.run(msgId, archivedSet.has(msgId) ? "ARCHIVE_OVER_BUDGET" : "WINDOW_EVICTED", now);
        }
      }
    }
    const unstarted = db
      .prepare("SELECT id FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status='pending' AND attempts=0")
      .all(scopeId);
    for (const job of unstarted) {
      const jobId = String(job.id);
      if (countScopeActiveRecords(db, scopeId) >= policy.triggerCount && scopeHasEligibleSynthesisBatch(db, scopeId, policy)) {
        const state = {
          kind: "synthesize" as const,
          records: [],
          entries: [],
          scopeRevision: Number(scopeRow.revision ?? 0),
          conversations: [] as string[],
          completedBatches: 0,
          conversationFailures: {},
        };
        db.prepare("UPDATE context_library_jobs SET snapshot=?, input_bytes=NULL WHERE id=?").run(JSON.stringify(state), jobId);
      } else {
        db.prepare("UPDATE context_library_jobs SET status='cancelled', error='MIGRATED_BELOW_TRIGGER', finished_at=? WHERE id=?").run(now, jobId);
      }
    }
  }
}

function ensureAttemptDiagnosticColumns(db: DatabaseSync): void {
  ensureContextAttemptDiagnosticColumns(db);
}

function ensureScopeSchema16Columns(db: DatabaseSync): void {
  const existing = new Set(db.prepare("PRAGMA table_info(context_scopes)").all().map(r => String(r.name)));
  const additions: [string, string][] = [
    ["scope_key", "TEXT"],
    ["display_name", "TEXT"],
    ["trigger_ratio", "INTEGER CHECK(trigger_ratio BETWEEN 1 AND 100)"],
    ["trigger_mode", "TEXT CHECK(trigger_mode IN ('ratio','count'))"],
    ["trigger_value", "INTEGER CHECK(trigger_value BETWEEN 1 AND 200)"],
    ["declared_capacity", "INTEGER CHECK(declared_capacity BETWEEN 1 AND 200)"],
    ["declared_trigger_mode", "TEXT CHECK(declared_trigger_mode IN ('ratio','count'))"],
    ["declared_trigger_value", "INTEGER CHECK(declared_trigger_value BETWEEN 1 AND 200)"],
    ["declared_organize_threshold", "INTEGER CHECK(declared_organize_threshold>0)"],
    ["last_organize_outcome", "TEXT"],
  ];
  for (const [col, def] of additions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE context_scopes ADD COLUMN ${col} ${def};`);
    }
  }
  db.exec(`
    UPDATE context_scopes SET scope_key='default' WHERE mode='channel' AND scope_key IS NULL;
    UPDATE context_scopes SET trigger_mode='ratio', trigger_value=trigger_ratio WHERE trigger_ratio IS NOT NULL AND trigger_mode IS NULL;
  `);
}

function hasAllSchema16Columns(db: DatabaseSync): boolean {
  const attemptCols = new Set(db.prepare("PRAGMA table_info(context_library_attempts)").all().map(r => String(r.name)));
  const scopeCols = new Set(db.prepare("PRAGMA table_info(context_scopes)").all().map(r => String(r.name)));
  const requiredAttempt = [
    "model_id",
    "request_stream",
    "timeout_ms",
    "duration_ms",
    "prompt_text",
    "input_xml",
    "raw_output",
    "raw_output_clipped",
    "finish_reason",
    "output_truncated",
    "validation_error",
    "error_diagnostic",
    "cancel_source",
  ];
  const requiredScope = [
    "scope_key",
    "display_name",
    "trigger_mode",
    "trigger_value",
    "declared_capacity",
    "declared_trigger_mode",
    "declared_trigger_value",
    "declared_organize_threshold",
  ];
  return requiredAttempt.every(col => attemptCols.has(col)) && requiredScope.every(col => scopeCols.has(col));
}

/**
 * Schema 16 migration: splits QQ group conversations out of the shared channel scope into
 * deterministic per-group Context Scopes while keeping QQ private chats in the QQ default scope,
 * preserving user overrides as QQ Starcore overrides, keeping inactive records inactive, and
 * safely settling open shared-scope tasks without losing history or diagnostics.
 */
function migrateQQSharedScopesToGroupScopes(db: DatabaseSync): void {
  const now = new Date().toISOString();
  const defaultQQScopeId = contextScopeId(
    { channelId: "qq-bot", starcoreId: "qq-bot", conversationId: "qq-bot" },
    "channel",
  );

  // 1) Preserve user overrides from old shared QQ channel scope into Starcore-level user overrides.
  const oldChannelScope = db
    .prepare(
      `SELECT id, capacity, trigger_ratio AS triggerRatio, trigger_mode AS triggerMode,
        trigger_value AS triggerValue, organize_threshold AS organizeThreshold, auto_organize AS autoOrganize
       FROM context_scopes WHERE channel_id='qq-bot' AND mode='channel' LIMIT 1`,
    )
    .get();
  if (oldChannelScope) {
    const hasCap = typeof oldChannelScope.capacity === "number";
    const hasTrigger =
      (oldChannelScope.triggerMode === "ratio" || oldChannelScope.triggerMode === "count") &&
      typeof oldChannelScope.triggerValue === "number"
        ? true
        : typeof oldChannelScope.triggerRatio === "number";
    const hasThresh = typeof oldChannelScope.organizeThreshold === "number";
    const hasAuto = oldChannelScope.autoOrganize !== null && oldChannelScope.autoOrganize !== undefined;
    if (hasCap || hasTrigger || hasThresh || hasAuto) {
      const overridesMap = readStoredStarcoreOverridesMap(db);
      const prev: StoredPolicyOverride = overridesMap["qq-bot"] ?? {};
      const migratedTrigger =
        (oldChannelScope.triggerMode === "ratio" || oldChannelScope.triggerMode === "count") &&
        typeof oldChannelScope.triggerValue === "number"
          ? { type: oldChannelScope.triggerMode as "ratio" | "count", value: Number(oldChannelScope.triggerValue) }
          : typeof oldChannelScope.triggerRatio === "number"
            ? { type: "ratio" as const, value: Number(oldChannelScope.triggerRatio) }
            : undefined;
      overridesMap["qq-bot"] = {
        ...prev,
        ...(prev.capacity === undefined && hasCap ? { capacity: Number(oldChannelScope.capacity) } : {}),
        ...(prev.trigger === undefined && migratedTrigger ? { trigger: migratedTrigger } : {}),
        ...(prev.organizeThreshold === undefined && hasThresh ? { organizeThreshold: Number(oldChannelScope.organizeThreshold) } : {}),
        ...(prev.autoOrganize === undefined && hasAuto ? { autoOrganize: Boolean(oldChannelScope.autoOrganize) } : {}),
      };
      writeStoredStarcoreOverridesMap(db, overridesMap);
      db.prepare(
        `UPDATE context_scopes SET capacity=NULL, trigger_ratio=NULL, trigger_mode=NULL, trigger_value=NULL,
          organize_threshold=NULL, auto_organize=NULL WHERE id=?`,
      ).run(String(oldChannelScope.id));
    }
  }

  // 2) Inspect all QQ conversations and compute each conversation's target scope from trusted provenance.
  const qqConversations = db
    .prepare(
      `SELECT c.id AS conversationId, sc.scope_id AS priorScopeId,
        (SELECT p.account_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
          WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
            AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS accountKey,
        (SELECT p.conversation_type FROM messages m JOIN message_provenance p ON p.message_id=m.id
          WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
            AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS conversationType,
        (SELECT p.space_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
          WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
            AND p.account_key IS NOT NULL ORDER BY m.sequence ASC LIMIT 1) AS spaceKey
       FROM conversations c
       LEFT JOIN context_scope_conversations sc ON sc.conversation_id=c.id
       WHERE c.channel_id='qq-bot' AND c.scope_id=c.id
       ORDER BY c.id`,
    )
    .all();

  const moves: { conversationId: string; priorScopeId: string | null; targetScopeId: string }[] = [];
  const scopesBeingModified = new Set<string>();

  for (const row of qqConversations) {
    if (typeof row.accountKey !== "string") continue;
    const convId = String(row.conversationId);
    const priorScopeId = typeof row.priorScopeId === "string" ? row.priorScopeId : null;
    let targetScopeId: string;
    if (row.conversationType === "group" && typeof row.spaceKey === "string" && row.spaceKey) {
      const space = db
        .prepare("SELECT display_name AS displayName FROM spaces WHERE provider_id='qq' AND account_id=? AND space_type='group' AND external_id=? LIMIT 1")
        .get(row.accountKey, row.spaceKey);
      targetScopeId = ensureDynamicContextScope(db, {
        channelId: "qq-bot",
        starcoreId: "qq-bot",
        instanceId: String(row.accountKey),
        scopeKey: `group:${row.spaceKey}`,
        displayName: typeof space?.displayName === "string" ? space.displayName : undefined,
      });
    } else {
      targetScopeId = ensureDynamicContextScope(db, {
        channelId: "qq-bot",
        starcoreId: "qq-bot",
        scopeKey: "default",
      });
    }
    if (priorScopeId !== targetScopeId) {
      moves.push({ conversationId: convId, priorScopeId, targetScopeId });
      if (priorScopeId) scopesBeingModified.add(priorScopeId);
      scopesBeingModified.add(targetScopeId);
    }
  }

  // Also check any legacy non-canonical qq-bot scopes even if they had open jobs.
  for (const s of db.prepare("SELECT id FROM context_scopes WHERE channel_id='qq-bot' AND scope_key IS NULL").all()) {
    scopesBeingModified.add(String(s.id));
  }

  // 3) Safely settle open/failed tasks on affected QQ scopes so stale shared-scope snapshots cannot commit.
  for (const sid of scopesBeingModified) {
    const openOrganizes = db
      .prepare(
        `SELECT json_extract(snapshot,'$.conversationId') AS conversationId
         FROM context_library_jobs WHERE scope_id=? AND kind='organize' AND status IN ('pending','processing')`,
      )
      .all(sid);
    for (const org of openOrganizes) {
      if (typeof org.conversationId === "string") {
        db.prepare("UPDATE context_scope_conversations SET organize_requested=1 WHERE conversation_id=?").run(org.conversationId);
      }
    }
    db.prepare(
      `UPDATE context_library_attempts SET status='cancelled', error='SCOPE_MIGRATED', finished_at=?
       WHERE status='processing' AND job_id IN (
         SELECT id FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing','failed')
       )`,
    ).run(now, sid);
    db.prepare(
      `UPDATE context_library_jobs SET status='cancelled', error='SCOPE_MIGRATED', finished_at=?
       WHERE scope_id=? AND status IN ('pending','processing','failed')`,
    ).run(now, sid);
  }

  // 4) Rebind conversations, active/historical entries, and single-conversation historical jobs.
  for (const move of moves) {
    if (!move.priorScopeId) {
      db.prepare("INSERT OR IGNORE INTO context_scope_conversations(scope_id, conversation_id) VALUES(?, ?)").run(
        move.targetScopeId,
        move.conversationId,
      );
    } else {
      db.prepare(
        "UPDATE context_scope_conversations SET scope_id=?, organize_cursor=NULL, organize_batch_revision=NULL WHERE conversation_id=?",
      ).run(move.targetScopeId, move.conversationId);
    }
    db.prepare("UPDATE context_library_entries SET scope_id=? WHERE conversation_id=?").run(
      move.targetScopeId,
      move.conversationId,
    );
    db.prepare("UPDATE context_scopes SET revision=revision+1 WHERE id=?").run(move.targetScopeId);

    if (move.priorScopeId) {
      const candidateJobs = db
        .prepare(
          `SELECT j.id, json_extract(j.snapshot,'$.conversationId') AS snapConvId
           FROM context_library_jobs j WHERE j.scope_id=? AND j.status IN ('done','cancelled')`,
        )
        .all(move.priorScopeId);
      for (const j of candidateJobs) {
        const jid = String(j.id);
        const snapConv = typeof j.snapConvId === "string" ? j.snapConvId : null;
        if (snapConv === move.conversationId) {
          db.prepare("UPDATE context_library_jobs SET scope_id=? WHERE id=?").run(move.targetScopeId, jid);
          continue;
        }
        if (!snapConv) {
          const entryConvs = db
            .prepare(
              `SELECT DISTINCT e.conversation_id AS cid FROM context_library_versions v
               JOIN context_library_entries e ON e.id=v.entry_id WHERE v.job_id=?`,
            )
            .all(jid)
            .map(r => String(r.cid));
          if (entryConvs.length === 1 && entryConvs[0] === move.conversationId) {
            db.prepare("UPDATE context_library_jobs SET scope_id=? WHERE id=?").run(move.targetScopeId, jid);
          }
        }
      }
    }
  }

  // 5) Clean up any orphaned QQ scopes without deleting historical jobs or user overrides.
  const qqScopes = db
    .prepare(
      `SELECT id, mode, scope_key AS scopeKey, capacity, trigger_mode AS triggerMode,
        organize_threshold AS organizeThreshold, auto_organize AS autoOrganize
       FROM context_scopes WHERE channel_id='qq-bot'`,
    )
    .all();
  for (const s of qqScopes) {
    const sid = String(s.id);
    const convCount = Number(db.prepare("SELECT count(*) AS n FROM context_scope_conversations WHERE scope_id=?").get(sid)?.n ?? 0);
    const entryCount = Number(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE scope_id=?").get(sid)?.n ?? 0);
    if (convCount > 0 || entryCount > 0) continue;

    const jobCount = Number(db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=?").get(sid)?.n ?? 0);
    if (jobCount > 0 && sid !== defaultQQScopeId) {
      ensureDynamicContextScope(db, { channelId: "qq-bot", starcoreId: "qq-bot", scopeKey: "default" });
      db.prepare("UPDATE context_library_jobs SET scope_id=? WHERE scope_id=?").run(defaultQQScopeId, sid);
    }
    const remainingJobs = Number(db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE scope_id=?").get(sid)?.n ?? 0);
    const hasOverrides =
      s.capacity !== null || s.triggerMode !== null || s.organizeThreshold !== null || s.autoOrganize !== null;
    if (remainingJobs === 0 && !hasOverrides) {
      db.prepare("DELETE FROM context_scopes WHERE id=?").run(sid);
    }
  }

  // 6) Enforce each scope's window (without reactivating inactive records) and re-evaluate synthesis triggers.
  for (const s of db.prepare("SELECT id FROM context_scopes WHERE channel_id='qq-bot' ORDER BY id").all()) {
    const sid = String(s.id);
    const policy = resolveScopePolicyFromDb(db, sid);
    enforceScopeRollingWindow(db, sid, policy.capacity);
    syncScopeSynthesisCycle(db, sid);
  }
}

function hasObsoleteContextGrants(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name IN ('context_grants','context_grants_active','context_grants_conversation_removed') LIMIT 1",
      )
      .get(),
  );
}

function dropObsoleteContextGrants(db: DatabaseSync): void {
  db.exec(`DROP TRIGGER IF EXISTS context_grants_conversation_removed;
    DROP INDEX IF EXISTS context_grants_active;
    DROP TABLE IF EXISTS context_grants;`);
}

function ensureAssemblyBudgetSetting(db: DatabaseSync): void {
  const settingsRow = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
  if (!settingsRow || typeof settingsRow.value !== "string") return;
  try {
    const parsed = JSON.parse(settingsRow.value) as Record<string, unknown>;
    let changed = false;
    if (typeof parsed.assemblyBudgetBytes !== "number") {
      parsed.assemblyBudgetBytes = 48000;
      changed = true;
    }
    if (typeof parsed.timeoutMs !== "number") {
      parsed.timeoutMs = 180000;
      changed = true;
    }
    if (changed) {
      db.prepare("UPDATE agent_settings SET value=? WHERE key=?").run(JSON.stringify(parsed), CONTEXT_LIBRARY_SETTINGS_KEY);
    }
  } catch {
    /* Retain existing settings payload when malformed. */
  }
}

/** One-time versioned migration from prior context schemas, retaining all raw history, people, episodes and scopes. */
export function migrateContextLibrary(db: DatabaseSync): void {
  const currentVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (
    currentVersion === CONTEXT_LIBRARY_SCHEMA &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_attempts'").get() &&
    hasMemoryTables(db) &&
    hasMemoryIndexTables(db) &&
    hasLifecycleTables(db) &&
    hasSandboxSchedulerTables(db) &&
    hasMemoryDiagnosticColumns(db) &&
    hasMemoryIndexDiagnosticColumns(db) &&
    hasAllSchema16Columns(db) &&
    !hasObsoleteContextGrants(db) &&
    !db.prepare("SELECT 1 FROM context_scopes WHERE channel_id='web' AND mode<>'channel'").get()
  ) {
    return;
  }

  const splitStatusMigration = currentVersion >= 18 && currentVersion < 21;
  const restoreForeignKeys = splitStatusMigration && Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys) === 1;
  if (restoreForeignKeys) db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version === CONTEXT_LIBRARY_SCHEMA) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_scopes'").get()) {
        throw new Error("UNSUPPORTED_SCHEMA");
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_attempts'").get()) {
        ensureAttemptDiagnosticColumns(db);
      }
      ensureScopeSchema16Columns(db);
      dropObsoleteContextGrants(db);
      ensureAssemblyBudgetSetting(db);
      consolidateChannelScopes(db, ["web"]);
      installMemoryTables(db);
      installMemoryIndexTables(db);
      ensureMemoryDiagnosticColumns(db);
      ensureMemoryIndexDiagnosticColumns(db);
      installLifecycleTables(db);
      installSandboxSchedulerTables(db);
      db.exec("COMMIT");
      return;
    }

    if (version >= 18 && version < CONTEXT_LIBRARY_SCHEMA) {
      if (version < 21 && hasMemoryTables(db)) migrateMemorySplitStatus(db);
      installMemoryTables(db);
      installMemoryIndexTables(db);
      ensureMemoryDiagnosticColumns(db);
      ensureMemoryIndexDiagnosticColumns(db);
      installLifecycleTables(db);
      installSandboxSchedulerTables(db);
      if (db.prepare("PRAGMA foreign_key_check").all().length > 0) {
        throw new Error("MEMORY_MIGRATION_FOREIGN_KEY_CHECK_FAILED");
      }
      db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
      return;
    }

    if (version === 14 || version === 15 || version === 16 || version === 17) {
      const now = new Date().toISOString();
      consolidateChannelScopes(db, ["web"]);

      if (version === 14) {
        db.exec(`CREATE TABLE IF NOT EXISTS context_record_exits(
          message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,
          reason TEXT NOT NULL,
          exited_at TEXT NOT NULL
        );`);

        const jobCols = new Set(db.prepare("PRAGMA table_info(context_library_jobs)").all().map(r => String(r.name)));
        if (!jobCols.has("organize_outcome")) db.exec("ALTER TABLE context_library_jobs ADD COLUMN organize_outcome TEXT;");

        db.exec(`CREATE TABLE IF NOT EXISTS context_library_job_failures(job_id TEXT PRIMARY KEY REFERENCES context_library_jobs(id) ON DELETE CASCADE,failures INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS context_library_attempts(
            id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL REFERENCES context_library_jobs(id) ON DELETE CASCADE,
            attempt_number INTEGER NOT NULL CHECK(attempt_number>0),
            conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
            status TEXT NOT NULL CHECK(status IN ('processing','done','failed','cancelled')),
            snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
            record_count INTEGER NOT NULL DEFAULT 0,
            entry_count INTEGER NOT NULL DEFAULT 0,
            input_bytes INTEGER,
            output_bytes INTEGER,
            before_bytes INTEGER,
            after_bytes INTEGER,
            outcome TEXT,
            error TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(job_id, attempt_number)
          );
          CREATE INDEX IF NOT EXISTS context_library_attempts_job ON context_library_attempts(job_id, attempt_number DESC);`);

        for (const row of db
          .prepare(
            "SELECT scope_id AS scopeId FROM context_library_jobs WHERE kind='synthesize' AND status IN ('pending','processing','failed') GROUP BY scope_id HAVING count(*)>1",
          )
          .all()) {
          const sid = String(row.scopeId);
          const open = db
            .prepare(
              "SELECT id FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status IN ('pending','processing','failed') ORDER BY CASE WHEN status IN ('processing','pending') THEN 0 ELSE 1 END, rowid DESC",
            )
            .all(sid);
          for (const stale of open.slice(1)) {
            db.prepare("UPDATE context_library_jobs SET status='cancelled',finished_at=coalesce(finished_at,?) WHERE id=?").run(now, String(stale.id));
          }
        }
        db.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS context_library_one_open_synthesize ON context_library_jobs(scope_id) WHERE kind='synthesize' AND status IN ('pending','processing','failed');",
        );
        installContextLibraryTriggers(db);

        const settingsRow = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
        if (settingsRow && typeof settingsRow.value === "string") {
          const parsed = JSON.parse(settingsRow.value) as Record<string, unknown>;
          if (typeof parsed.triggerRatio !== "number") {
            parsed.triggerRatio = 80;
            db.prepare("UPDATE agent_settings SET value=? WHERE key=?").run(JSON.stringify(parsed), CONTEXT_LIBRARY_SETTINGS_KEY);
          }
        }
      }

      ensureAttemptDiagnosticColumns(db);
      ensureScopeSchema16Columns(db);

      if (version === 14) {
        convergeArchivedAndWindowRecords(db);
      }
      if (version === 14 || version === 15) {
        migrateQQSharedScopesToGroupScopes(db);
      }
      dropObsoleteContextGrants(db);
      ensureAssemblyBudgetSetting(db);
      installMemoryTables(db);
      installMemoryIndexTables(db);
      installLifecycleTables(db);
      installSandboxSchedulerTables(db);

      db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
      return;
    }

    if (![11, 12, 13].includes(version)) throw new Error("UNSUPPORTED_SCHEMA");
    installContextInfrastructure(db, version === 11);
    const old = db.prepare("SELECT value FROM agent_settings WHERE key='context.compression.v1'").get();
    const prior = old ? (JSON.parse(String(old.value)) as Record<string, unknown>) : {};
    db.exec(`DROP TABLE IF EXISTS context_person_refs;
      DROP TABLE IF EXISTS context_job_diagnostics;
      DROP TABLE IF EXISTS context_job_metrics;
      DROP TABLE IF EXISTS context_job_links;
      DROP TABLE IF EXISTS context_job_failures;
      DROP TABLE IF EXISTS context_blocks;
      DROP TABLE IF EXISTS context_jobs;
      DROP TABLE IF EXISTS context_compression_service;`);
    dropObsoleteContextGrants(db);
    installContextLibraryTables(db);
    db.exec(`CREATE TABLE context_library_service (
      id INTEGER PRIMARY KEY CHECK(id=1),state TEXT NOT NULL,category TEXT NOT NULL,
      failures INTEGER NOT NULL,retry_at INTEGER,updated_at TEXT NOT NULL
    );`);
    const settings = {
      modelId: typeof prior.modelId === "string" ? prior.modelId : "",
      synthesisPrompt: typeof prior.prompt === "string" ? prior.prompt : "",
      organizePrompt: "",
      stream: prior.stream === true,
      timeoutMs: 180000,
      capacity: 50,
      triggerRatio: 80,
      organizeThreshold: 16000,
      assemblyBudgetBytes: 48000,
      autoOrganize: true,
      planning: prior.planning ?? null,
    };
    db.prepare("INSERT OR REPLACE INTO agent_settings(key,value) VALUES(?,?)").run(CONTEXT_LIBRARY_SETTINGS_KEY, JSON.stringify(settings));
    db.prepare("DELETE FROM agent_settings WHERE key='context.compression.v1'").run();
    convergeArchivedAndWindowRecords(db);
    migrateQQSharedScopesToGroupScopes(db);
    installMemoryTables(db);
    installMemoryIndexTables(db);
    installLifecycleTables(db);
    installSandboxSchedulerTables(db);
    db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    if (restoreForeignKeys) db.exec("PRAGMA foreign_keys=ON");
  }
}
