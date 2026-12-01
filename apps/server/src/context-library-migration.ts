import type { DatabaseSync } from "node:sqlite";
import { installContextLibraryTables } from "./context-library.js";
import { contextScopeId } from "./context-scope.js";
import { installContextInfrastructure } from "./context-lifecycle.js";

export const CONTEXT_LIBRARY_SCHEMA=14;
export const CONTEXT_LIBRARY_SETTINGS_KEY="context.library.v1";

/** Safely folds conversation/instance scopes into their channel scope while retaining all entries, versions, sources and people. */
export function consolidateChannelScopes(db:DatabaseSync,channelIds:readonly string[]=["web","qq-bot"]):void {
  const now=new Date().toISOString();
  for(const channelId of channelIds) {
    const starcoreDefault=channelId==="web" ? "web-chat" : channelId;
    const targetId=contextScopeId({channelId,starcoreId:starcoreDefault,conversationId:channelId},"channel");
    const oldScopes=db.prepare(`SELECT id,mode,starcore_id AS starcoreId,capacity,organize_threshold AS threshold,
      auto_organize AS autoOrganize,revision,last_organized_at AS lastOrganizedAt,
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
      const thresh=pickConsistent(nonTarget.map(r=>r.threshold as number|null));
      const auto=pickConsistent(nonTarget.map(r=>r.autoOrganize as number|null));
      const latestOrg=[...nonTarget].filter(r=>typeof r.lastOrganizedAt==="string").sort((a,b)=>String(b.lastOrganizedAt).localeCompare(String(a.lastOrganizedAt)))[0];
      db.prepare(`INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,capacity,organize_threshold,auto_organize,revision,last_organized_at,last_organize_before,last_organize_after)
        VALUES(?,'channel',?,?,NULL,?,?,?,?,?,?,?)`).run(
        targetId,channelId,starcoreId,cap,thresh,auto,deltaRev,
        latestOrg?.lastOrganizedAt ?? null,latestOrg?.lastOrganizeBefore ?? null,latestOrg?.lastOrganizeAfter ?? null
      );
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
      db.prepare("UPDATE context_library_jobs SET status='cancelled',error='SCOPE_CONSOLIDATED',finished_at=? WHERE scope_id=? AND status IN ('pending','processing')").run(now,sid);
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

/** One-time migration from prior context schemas, retaining raw and identity data. */
export function migrateContextLibrary(db:DatabaseSync):void {
  if(Number(db.prepare("PRAGMA user_version").get()?.user_version)===CONTEXT_LIBRARY_SCHEMA
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_job_failures'").get()
    && !db.prepare("SELECT 1 FROM context_scopes WHERE channel_id IN ('web','qq-bot') AND mode<>'channel'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const version=Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if(version===CONTEXT_LIBRARY_SCHEMA) {
      db.exec("CREATE TABLE IF NOT EXISTS context_library_job_failures(job_id TEXT PRIMARY KEY REFERENCES context_library_jobs(id) ON DELETE CASCADE,failures INTEGER NOT NULL DEFAULT 0);");
      consolidateChannelScopes(db,["web","qq-bot"]);
      db.exec("COMMIT");return;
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
      capacity:50,organizeThreshold:16000,autoOrganize:true,planning:prior.planning ?? null};
    db.prepare("INSERT OR REPLACE INTO agent_settings(key,value) VALUES(?,?)").run(CONTEXT_LIBRARY_SETTINGS_KEY,JSON.stringify(settings));
    db.prepare("DELETE FROM agent_settings WHERE key='context.compression.v1'").run();
    db.exec(`PRAGMA user_version=${CONTEXT_LIBRARY_SCHEMA}; COMMIT`);
  } catch(error) {db.exec("ROLLBACK");throw error;}
}
