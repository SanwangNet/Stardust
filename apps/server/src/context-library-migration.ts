import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { installContextLibraryTables } from "./context-library.js";
import { contextScopeId } from "./context-scope.js";
import { installContextInfrastructure } from "./context-lifecycle.js";

export const CONTEXT_LIBRARY_SCHEMA=14;
export const CONTEXT_LIBRARY_SETTINGS_KEY="context.library.v1";

/** One-time migration from prior context schemas, retaining raw and identity data. */
export function migrateContextLibrary(db:DatabaseSync):void {
  if(Number(db.prepare("PRAGMA user_version").get()?.user_version)===CONTEXT_LIBRARY_SCHEMA
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_job_failures'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const version=Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if(version===CONTEXT_LIBRARY_SCHEMA) {
      db.exec("CREATE TABLE IF NOT EXISTS context_library_job_failures(job_id TEXT PRIMARY KEY REFERENCES context_library_jobs(id) ON DELETE CASCADE,failures INTEGER NOT NULL DEFAULT 0); COMMIT");return;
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
      const mode=channelId==="qq-bot" ? "conversation" : "channel";
      if(mode==="conversation" && typeof row.accountKey!=="string") continue;
      const instanceId=typeof row.accountKey==="string" ? createHash("sha256").update(JSON.stringify([starcoreId,row.accountKey])).digest("hex") : undefined;
      const scopeId=contextScopeId({channelId,starcoreId,conversationId,instanceId},mode);
      insertScope.run(scopeId,mode,channelId,starcoreId,instanceId ?? null);
      link.run(scopeId,conversationId);
    }
    const settings={modelId:typeof prior.modelId==="string" ? prior.modelId : "",
      synthesisPrompt:typeof prior.prompt==="string" ? prior.prompt : "",organizePrompt:"",stream:prior.stream===true,
      capacity:50,organizeThreshold:16000,autoOrganize:true,planning:prior.planning ?? null};
    db.prepare("INSERT OR REPLACE INTO agent_settings(key,value) VALUES(?,?)").run(CONTEXT_LIBRARY_SETTINGS_KEY,JSON.stringify(settings));
    db.prepare("DELETE FROM agent_settings WHERE key='context.compression.v1'").run();
    db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
  } catch(error) {db.exec("ROLLBACK");throw error;}
}
