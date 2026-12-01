import type { DatabaseSync } from "node:sqlite";
import { installContextLibraryTables, installContextLibraryTriggers } from "./context-library.js";
import { contextScopeId } from "./context-scope.js";
import {
  CONTEXT_LIBRARY_SCHEMA,
  CONTEXT_LIBRARY_SETTINGS_KEY,
  ELIGIBLE_CONTEXT_RECORD_SQL,
  countScopeActiveRecords,
  installContextInfrastructure,
  resolveScopePolicyFromDb,
  scopeHasEligibleSynthesisBatch,
} from "./context-lifecycle.js";

export { CONTEXT_LIBRARY_SCHEMA, CONTEXT_LIBRARY_SETTINGS_KEY };

/** Safely folds conversation/instance scopes into their channel scope while retaining all entries, versions, sources and people. */
export function consolidateChannelScopes(db:DatabaseSync,channelIds:readonly string[]=["web","qq-bot"]):void {
  const now=new Date().toISOString();
  const hasTriggerRatio=db.prepare("PRAGMA table_info(context_scopes)").all().some(row=>row.name==="trigger_ratio");
  for(const channelId of channelIds) {
    const starcoreDefault=channelId==="web" ? "web-chat" : channelId;
    const targetId=contextScopeId({channelId,starcoreId:starcoreDefault,conversationId:channelId},"channel");
    const oldScopes=db.prepare(`SELECT id,mode,starcore_id AS starcoreId,capacity,
      ${hasTriggerRatio ? "trigger_ratio AS triggerRatio," : "NULL AS triggerRatio,"}
      organize_threshold AS threshold,auto_organize AS autoOrganize,revision,last_organized_at AS lastOrganizedAt,
      last_organize_before AS lastOrganizeBefore,last_organize_after AS lastOrganizeAfter
      FROM context_scopes WHERE channel_id=? ORDER BY rowid`).all(channelId);
    const nonTarget=oldScopes.filter(row=>String(row.id)!==targetId || String(row.mode)!=="channel");
    if(!nonTarget.length) continue;
    const existingTarget=oldScopes.find(row=>String(row.id)===targetId && String(row.mode)==="channel");
    const pickConsistent=<T>(values:T[]):T|null=>{
      const nonNull=values.filter(v=>v!==null && v!==undefined);
      const unique=[...new Set(nonNull)];
      return unique.length===1 ? unique[0]! : null;
    };
    const deltaRev=nonTarget.reduce((sum,row)=>sum+Number(row.revision ?? 0),0)+1;
    if(!existingTarget) {
      const starcoreId=typeof nonTarget[0]?.starcoreId==="string" ? String(nonTarget[0].starcoreId) : starcoreDefault;
      const cap=pickConsistent(nonTarget.map(r=>r.capacity as number|null));
      const ratio=pickConsistent(nonTarget.map(r=>r.triggerRatio as number|null));
      const thresh=pickConsistent(nonTarget.map(r=>r.threshold as number|null));
      const auto=pickConsistent(nonTarget.map(r=>r.autoOrganize as number|null));
      const latestOrg=[...nonTarget].filter(r=>typeof r.lastOrganizedAt==="string").sort((a,b)=>String(b.lastOrganizedAt).localeCompare(String(a.lastOrganizedAt)))[0];
      if(hasTriggerRatio) {
        db.prepare(`INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,capacity,trigger_ratio,organize_threshold,auto_organize,revision,last_organized_at,last_organize_before,last_organize_after)
          VALUES(?,'channel',?,?,NULL,?,?,?,?,?,?,?,?)`).run(
          targetId,channelId,starcoreId,cap,ratio,thresh,auto,deltaRev,
          latestOrg?.lastOrganizedAt ?? null,latestOrg?.lastOrganizeBefore ?? null,latestOrg?.lastOrganizeAfter ?? null
        );
      } else {
        db.prepare(`INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,capacity,organize_threshold,auto_organize,revision,last_organized_at,last_organize_before,last_organize_after)
          VALUES(?,'channel',?,?,NULL,?,?,?,?,?,?,?)`).run(
          targetId,channelId,starcoreId,cap,thresh,auto,deltaRev,
          latestOrg?.lastOrganizedAt ?? null,latestOrg?.lastOrganizeBefore ?? null,latestOrg?.lastOrganizeAfter ?? null
        );
      }
    } else {
      db.prepare("UPDATE context_scopes SET revision=revision+? WHERE id=?").run(deltaRev,targetId);
    }
    for(const scopeRow of oldScopes) {
      const sid=String(scopeRow.id);
      const openOrganizes=db.prepare("SELECT json_extract(snapshot,'$.conversationId') AS conversationId FROM context_library_jobs WHERE scope_id=? AND kind='organize' AND status IN ('pending','processing')").all(sid);
      for(const org of openOrganizes) {
        if(typeof org.conversationId==="string") {
          db.prepare("UPDATE context_scope_conversations SET organize_requested=1 WHERE conversation_id=?").run(org.conversationId);
        }
      }
      db.prepare("UPDATE context_library_jobs SET status='cancelled',error='SCOPE_CONSOLIDATED',finished_at=? WHERE scope_id=? AND status IN ('pending','processing','failed')").run(now,sid);
    }
    for(const scopeRow of nonTarget) {
      const oldId=String(scopeRow.id);
      if(oldId===targetId) {
        db.prepare("UPDATE context_scopes SET mode='channel',instance_key=NULL WHERE id=?").run(targetId);
        continue;
      }
      db.prepare("UPDATE context_scope_conversations SET scope_id=?,organize_cursor=NULL,organize_batch_revision=NULL WHERE scope_id=?").run(targetId,oldId);
      db.prepare("UPDATE context_library_entries SET scope_id=? WHERE scope_id=?").run(targetId,oldId);
      db.prepare("UPDATE context_library_jobs SET scope_id=? WHERE scope_id=?").run(targetId,oldId);
      db.prepare("DELETE FROM context_scopes WHERE id=?").run(oldId);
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

  // Ensure all eligible conversations with records are bound to their channel scope so window caps apply uniformly.
  const unbound = db.prepare(`SELECT c.id, c.channel_id AS channelId, c.starcore_id AS starcoreId,
    (SELECT p.account_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
        AND p.account_key IS NOT NULL LIMIT 1) AS accountKey
    FROM conversations c
    WHERE ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))
      AND NOT EXISTS(SELECT 1 FROM context_scope_conversations sc WHERE sc.conversation_id=c.id)`).all();
  const insertScope = db.prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key) VALUES(?,'channel',?,?,NULL)");
  const insertLink = db.prepare("INSERT OR IGNORE INTO context_scope_conversations(scope_id,conversation_id) VALUES(?,?)");
  for (const row of unbound) {
    const convId = String(row.id), channelId = String(row.channelId), starcoreId = String(row.starcoreId);
    if (channelId === "qq-bot" && typeof row.accountKey !== "string") continue;
    const scopeId = contextScopeId({ channelId, starcoreId, conversationId: convId }, "channel");
    insertScope.run(scopeId, channelId, starcoreId);
    insertLink.run(scopeId, convId);
  }

  const deactivateRecord = db.prepare("UPDATE context_records SET active=0 WHERE message_id=? AND active=1");
  const insertExit = db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at) VALUES(?,?,?)");
  for (const scopeRow of db.prepare("SELECT id, revision FROM context_scopes ORDER BY id").all()) {
    const scopeId = String(scopeRow.id);
    const policy = resolveScopePolicyFromDb(db, scopeId);
    const activeRows = db.prepare(`SELECT r.message_id AS messageId FROM context_records r
      JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
      JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
      JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id
      WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD_SQL}
      ORDER BY r.ordinal ASC`).all(scopeId);
    const overflow = activeRows.length - policy.capacity;
    if (overflow > 0) {
      for (let i = 0; i < overflow; i++) {
        const msgId = String(activeRows[i]!.messageId);
        if (deactivateRecord.run(msgId).changes) {
          insertExit.run(msgId, archivedSet.has(msgId) ? "ARCHIVE_OVER_BUDGET" : "WINDOW_EVICTED", now);
        }
      }
    }
    // Refresh unstarted pre-migration pending synthesis jobs so their first Attempt plans from the bounded window.
    const unstarted = db.prepare("SELECT id FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status='pending' AND attempts=0").all(scopeId);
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
  const existing = new Set(db.prepare("PRAGMA table_info(context_library_attempts)").all().map(r => String(r.name)));
  const additions: [string, string][] = [
    ["model_id", "TEXT"],
    ["prompt_text", "TEXT"],
    ["input_xml", "TEXT"],
    ["raw_output", "TEXT"],
    ["raw_output_clipped", "INTEGER NOT NULL DEFAULT 0"],
    ["finish_reason", "TEXT"],
    ["output_truncated", "INTEGER"],
    ["validation_error", "TEXT"],
  ];
  for (const [col, def] of additions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE context_library_attempts ADD COLUMN ${col} ${def};`);
    }
  }
}

function hasAllAttemptDiagnosticColumns(db: DatabaseSync): boolean {
  const existing = new Set(db.prepare("PRAGMA table_info(context_library_attempts)").all().map(r => String(r.name)));
  return [
    "model_id",
    "prompt_text",
    "input_xml",
    "raw_output",
    "raw_output_clipped",
    "finish_reason",
    "output_truncated",
    "validation_error",
  ].every(col => existing.has(col));
}

/** One-time versioned migration from prior context schemas, retaining all raw history, people, episodes and grants. */
export function migrateContextLibrary(db:DatabaseSync):void {
  const currentVersion=Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if(currentVersion===CONTEXT_LIBRARY_SCHEMA
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_attempts'").get()
    && hasAllAttemptDiagnosticColumns(db)
    && !db.prepare("SELECT 1 FROM context_scopes WHERE channel_id IN ('web','qq-bot') AND mode<>'channel'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const version=Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if(version===CONTEXT_LIBRARY_SCHEMA) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_attempts'").get()) {
        ensureAttemptDiagnosticColumns(db);
      }
      consolidateChannelScopes(db,["web","qq-bot"]);
      db.exec("COMMIT");return;
    }
    if(version===14) {
      const now=new Date().toISOString();
      consolidateChannelScopes(db,["web","qq-bot"]);
      db.exec(`CREATE TABLE IF NOT EXISTS context_record_exits(
        message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        exited_at TEXT NOT NULL
      );`);

      const scopeCols=new Set(db.prepare("PRAGMA table_info(context_scopes)").all().map(r=>String(r.name)));
      if(!scopeCols.has("trigger_ratio")) db.exec("ALTER TABLE context_scopes ADD COLUMN trigger_ratio INTEGER CHECK(trigger_ratio BETWEEN 1 AND 100);");
      if(!scopeCols.has("last_organize_outcome")) db.exec("ALTER TABLE context_scopes ADD COLUMN last_organize_outcome TEXT;");

      const jobCols=new Set(db.prepare("PRAGMA table_info(context_library_jobs)").all().map(r=>String(r.name)));
      if(!jobCols.has("organize_outcome")) db.exec("ALTER TABLE context_library_jobs ADD COLUMN organize_outcome TEXT;");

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
      ensureAttemptDiagnosticColumns(db);

      // Ensure at most one unfinished synthesize cycle per scope before creating unique index.
      for(const row of db.prepare("SELECT scope_id AS scopeId FROM context_library_jobs WHERE kind='synthesize' AND status IN ('pending','processing','failed') GROUP BY scope_id HAVING count(*)>1").all()) {
        const sid=String(row.scopeId);
        const open=db.prepare("SELECT id FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status IN ('pending','processing','failed') ORDER BY CASE WHEN status IN ('processing','pending') THEN 0 ELSE 1 END, rowid DESC").all(sid);
        for(const stale of open.slice(1)) {
          db.prepare("UPDATE context_library_jobs SET status='cancelled',finished_at=coalesce(finished_at,?) WHERE id=?").run(now,String(stale.id));
        }
      }
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS context_library_one_open_synthesize ON context_library_jobs(scope_id) WHERE kind='synthesize' AND status IN ('pending','processing','failed');");
      installContextLibraryTriggers(db);

      const settingsRow=db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
      if(settingsRow && typeof settingsRow.value==="string") {
        const parsed=JSON.parse(settingsRow.value) as Record<string,unknown>;
        if(typeof parsed.triggerRatio!=="number") {
          parsed.triggerRatio=80;
          db.prepare("UPDATE agent_settings SET value=? WHERE key=?").run(JSON.stringify(parsed),CONTEXT_LIBRARY_SETTINGS_KEY);
        }
      }
      convergeArchivedAndWindowRecords(db);
      db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
      return;
    }
    if(![11,12,13].includes(version)) throw new Error("UNSUPPORTED_SCHEMA");
    installContextInfrastructure(db,version===11);
    const old=db.prepare("SELECT value FROM agent_settings WHERE key='context.compression.v1'").get();
    const prior=old ? JSON.parse(String(old.value)) as Record<string,unknown> : {};
    db.exec(`DROP TABLE IF EXISTS context_person_refs;
      DROP TABLE IF EXISTS context_job_diagnostics;
      DROP TABLE IF EXISTS context_job_metrics;
      DROP TABLE IF EXISTS context_job_links;
      DROP TABLE IF EXISTS context_job_failures;
      DROP TABLE IF EXISTS context_blocks;
      DROP TABLE IF EXISTS context_jobs;
      DROP TABLE IF EXISTS context_compression_service;`);
    installContextLibraryTables(db);
    db.exec(`CREATE TABLE context_library_service (
      id INTEGER PRIMARY KEY CHECK(id=1),state TEXT NOT NULL,category TEXT NOT NULL,
      failures INTEGER NOT NULL,retry_at INTEGER,updated_at TEXT NOT NULL
    );`);
    const insertScope=db.prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key) VALUES(?,?,?,?,?)");
    const link=db.prepare("INSERT INTO context_scope_conversations(scope_id,conversation_id) VALUES(?,?)");
    const conversations=db.prepare(`SELECT c.id,c.channel_id AS channelId,c.starcore_id AS starcoreId,
      (SELECT p.account_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
        WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
          AND p.account_key IS NOT NULL LIMIT 1) AS accountKey
      FROM conversations c WHERE (c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id)`).all();
    for(const row of conversations) {
      const conversationId=String(row.id), channelId=String(row.channelId), starcoreId=String(row.starcoreId);
      if(channelId==="qq-bot" && typeof row.accountKey!=="string") continue;
      const scopeId=contextScopeId({channelId,starcoreId,conversationId},"channel");
      insertScope.run(scopeId,"channel",channelId,starcoreId,null);
      link.run(scopeId,conversationId);
    }
    const settings={modelId:typeof prior.modelId==="string" ? prior.modelId : "",
      synthesisPrompt:typeof prior.prompt==="string" ? prior.prompt : "",organizePrompt:"",stream:prior.stream===true,
      capacity:50,triggerRatio:80,organizeThreshold:16000,autoOrganize:true,planning:prior.planning ?? null};
    db.prepare("INSERT OR REPLACE INTO agent_settings(key,value) VALUES(?,?)").run(CONTEXT_LIBRARY_SETTINGS_KEY,JSON.stringify(settings));
    db.prepare("DELETE FROM agent_settings WHERE key='context.compression.v1'").run();
    convergeArchivedAndWindowRecords(db);
    db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
  } catch(error) {db.exec("ROLLBACK");throw error;}
}
