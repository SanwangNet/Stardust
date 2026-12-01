import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ContextLibraryAccess, ELIGIBLE_CONTEXT_RECORD, type LibraryAudience } from "./context-library-access.js";
import { sharedContextRecord } from "./context-assembler.js";
import { captureLibraryRecord, commitContextLibraryPlan } from "./context-library.js";
import { CONTEXT_LIBRARY_SETTINGS_KEY, consolidateChannelScopes } from "./context-library-migration.js";
import { readLibraryEntries, readLibraryVersion, type LibraryEntryView } from "./context-library-reader.js";
import { contextScopeId, type ContextScopeMode, type TrustedContextSource } from "./context-scope.js";
import { bindLibraryConversation } from "./context-library-bindings.js";
import { serializeLibraryXml, type LibraryXmlEntry, type LibraryXmlRecord } from "./context-library-xml.js";
import { synthesisPrompt, organizationPrompt } from "./context-library-prompt.js";
import { compressionFailureDiagnostic } from "./model.js";
import { contextAlias, redactContextText } from "./context-common.js";

export type StarcoreContextContract={starcoreId:string;channelId:string;name:string;scopeStrategy:ContextScopeMode;installed?:boolean};
const builtInContracts:readonly StarcoreContextContract[]=[
  {starcoreId:"qq-bot",channelId:"qq-bot",name:"QQ",scopeStrategy:"channel",installed:false},
  {starcoreId:"web-chat",channelId:"web",name:"Web",scopeStrategy:"channel",installed:true},
];
const channelRank=(channelId:string)=>channelId==="qq-bot" ? 0 : channelId==="web" ? 1 : 2;

type Settings={modelId:string;synthesisPrompt:string;organizePrompt:string;stream:boolean;capacity:number;organizeThreshold:number;autoOrganize:boolean;planning:{minRecords:number;minBytes:number;maxWaitMs:number;maxRecords:number;maxInputBytes:number;maxGapMs:number}};
type Compressor=(modelId:string,prompt:string,input:string,signal:AbortSignal,context?:{taskId:string;stream?:boolean;privateTexts?:string[];maxOutputTokens?:number})=>Promise<string>;
const defaults:Settings={modelId:"",synthesisPrompt:"",organizePrompt:"",stream:false,capacity:50,organizeThreshold:16000,autoOrganize:true,
  planning:{minRecords:4,minBytes:256,maxWaitMs:900000,maxRecords:50,maxInputBytes:64000,maxGapMs:1800000}};
type Scope={id:string;channelId:string;capacity:number;threshold:number;autoOrganize:number;revision:number;lastOrganizedRevision:number|null;retryAt:number|null};

function abortable<T>(pending:Promise<T>,signal:AbortSignal):Promise<T> {
  return new Promise((resolve,reject)=>{
    const abort=()=>{cleanup();reject(new Error(signal.reason instanceof Error && signal.reason.name==="TimeoutError" ? "COMPRESSION_TIMEOUT" : "INTERRUPTED"));};
    const cleanup=()=>signal.removeEventListener("abort",abort);
    if(signal.aborted) {abort();return;}
    signal.addEventListener("abort",abort,{once:true});
    pending.then(value=>{cleanup();resolve(value);},error=>{cleanup();reject(error);});
  });
}

/** A scope serializes jobs; it is never treated as permission to read another conversation. */
export class ContextLibraryCoordinator {
  private active=false;
  private running=false;
  private timer?:ReturnType<typeof setTimeout>;
  private controller?:AbortController;
  private processingScopeId?:string;
  private readonly contracts=new Map<string,StarcoreContextContract>();
  readonly access:ContextLibraryAccess;
  constructor(private readonly db:DatabaseSync,private readonly compress?:Compressor,private readonly providerReady=()=>true) {
    this.access=new ContextLibraryAccess(db);
    this.registerStarcoreContracts(builtInContracts);
  }

  registerStarcoreContracts(contracts:readonly StarcoreContextContract[]):void {
    const channelManaged:string[]=[];
    for(const item of contracts) {
      if(!item.channelId || !item.starcoreId || !["channel","instance","conversation"].includes(item.scopeStrategy)) continue;
      this.contracts.set(item.channelId,{...item,installed:item.installed ?? true});
      if(item.scopeStrategy==="channel") channelManaged.push(item.channelId);
    }
    if(channelManaged.length) {
      const needsConsolidation=channelManaged.filter(id=>!!this.db.prepare("SELECT 1 FROM context_scopes WHERE channel_id=? AND mode<>'channel' LIMIT 1").get(id));
      if(needsConsolidation.length) {
        this.db.exec("BEGIN IMMEDIATE");
        try { consolidateChannelScopes(this.db,needsConsolidation); this.db.exec("COMMIT"); }
        catch(error) { this.db.exec("ROLLBACK"); throw error; }
      }
    }
  }
  starcoreContract(channelId:string):StarcoreContextContract {
    return this.contracts.get(channelId) ?? {starcoreId:channelId,channelId,name:channelId,scopeStrategy:"channel",installed:true};
  }

  records(conversationId:string,before?:number){return this.access.records(conversationId,before);}
  entriesForConversation(conversationId:string,before?:number,audience?:LibraryAudience){return this.access.entries(conversationId,before,audience);}
  groupName(conversationId:string){return this.access.groupName(conversationId);}
  grants(){return this.access.grants();}
  grant(sourceId:string,targetId:string){return this.access.grant(sourceId,targetId);}
  revokeGrant(id:string):void {this.access.revokeGrant(id);}
  authorizedSources(targetId:string){return this.access.authorizedSources(targetId);}
  assertGrants(targetId:string,grantIds:string[]):void {this.access.assertGrants(targetId,grantIds);}
  excludedCounts(conversationIds:string[]){return this.access.excludedCounts(conversationIds);}
  version(conversationId:string){return this.access.version(conversationId);}
  capacityForConversation(conversationId:string):number {
    const id=this.access.scopeForConversation(conversationId);
    if(id) return this.scope(id).capacity;
    const conv=this.db.prepare("SELECT channel_id AS channelId FROM conversations WHERE id=?").get(conversationId);
    if(conv && this.starcoreContract(String(conv.channelId)).scopeStrategy==="channel") {
      const row=this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? AND mode='channel' LIMIT 1").get(String(conv.channelId));
      if(row) return this.scope(String(row.id)).capacity;
    }
    return this.settings().capacity;
  }

  settings():Settings {
    const row=this.db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
    const data=row ? JSON.parse(String(row.value)) as Partial<Settings> : {};
    return {...defaults,...data,planning:{...defaults.planning,...(data.planning ?? {})}};
  }

  configure(input:unknown):Settings {
    if(!input || typeof input!=="object" || Array.isArray(input)) throw new Error("INVALID_INPUT");
    const raw=input as Settings & {channelCapacities?:unknown};
    const keys=Object.keys(raw).filter(k=>k!=="channelCapacities").sort().join(",");
    if(keys!=="autoOrganize,capacity,modelId,organizePrompt,organizeThreshold,planning,stream,synthesisPrompt"
      || typeof raw.modelId!=="string" || raw.modelId.length>256 || /[\x00-\x1f\x7f]/.test(raw.modelId)
      || typeof raw.synthesisPrompt!=="string" || Buffer.byteLength(raw.synthesisPrompt)>8000
      || typeof raw.organizePrompt!=="string" || Buffer.byteLength(raw.organizePrompt)>8000
      || typeof raw.stream!=="boolean" || typeof raw.autoOrganize!=="boolean"
      || !Number.isInteger(raw.capacity) || raw.capacity<1 || raw.capacity>200
      || !Number.isSafeInteger(raw.organizeThreshold) || raw.organizeThreshold<1 || raw.organizeThreshold>10000000
      || !raw.planning || typeof raw.planning!=="object" || Array.isArray(raw.planning)
      || Object.keys(raw.planning).sort().join(",")!=="maxGapMs,maxInputBytes,maxRecords,maxWaitMs,minBytes,minRecords"
      || !Number.isInteger(raw.planning.minRecords) || raw.planning.minRecords<1 || raw.planning.minRecords>200
      || !Number.isInteger(raw.planning.maxRecords) || raw.planning.maxRecords<raw.planning.minRecords || raw.planning.maxRecords>200
      || !Number.isInteger(raw.planning.minBytes) || raw.planning.minBytes<0 || raw.planning.minBytes>200000
      || !Number.isInteger(raw.planning.maxInputBytes) || raw.planning.maxInputBytes<4096 || raw.planning.maxInputBytes>200000
      || !Number.isInteger(raw.planning.maxWaitMs) || raw.planning.maxWaitMs<1000 || raw.planning.maxWaitMs>86400000
      || !Number.isInteger(raw.planning.maxGapMs) || raw.planning.maxGapMs<1000 || raw.planning.maxGapMs>604800000) throw new Error("INVALID_INPUT");
    let channelCapacities:Record<string,number|null>|undefined;
    if(raw.channelCapacities!==undefined) {
      if(!raw.channelCapacities || typeof raw.channelCapacities!=="object" || Array.isArray(raw.channelCapacities)) throw new Error("INVALID_INPUT");
      channelCapacities={};
      for(const [channelId,cap] of Object.entries(raw.channelCapacities as Record<string,unknown>)) {
        if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channelId)) throw new Error("INVALID_INPUT");
        if(this.starcoreContract(channelId).scopeStrategy!=="channel") throw new Error("SCOPE_SUBDIVIDED");
        if(cap!==null && (!Number.isInteger(cap) || Number(cap)<1 || Number(cap)>200)) throw new Error("INVALID_INPUT");
        channelCapacities[channelId]=cap as number|null;
      }
    }
    const settings:Settings={
      modelId:raw.modelId.trim(),
      synthesisPrompt:raw.synthesisPrompt.trim(),
      organizePrompt:raw.organizePrompt.trim(),
      stream:raw.stream,
      capacity:raw.capacity,
      organizeThreshold:raw.organizeThreshold,
      autoOrganize:raw.autoOrganize,
      planning:raw.planning,
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO agent_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(CONTEXT_LIBRARY_SETTINGS_KEY,JSON.stringify(settings));
      if(channelCapacities) {
        for(const [channelId,cap] of Object.entries(channelCapacities)) {
          if(cap===null) {
            this.db.prepare("UPDATE context_scopes SET capacity=NULL WHERE channel_id=? AND mode='channel'").run(channelId);
          } else {
            const scopeId=this.ensureChannelScope(channelId);
            this.db.prepare("UPDATE context_scopes SET capacity=? WHERE id=?").run(cap,scopeId);
          }
        }
      }
      this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();
      this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    this.wake();return settings;
  }

  configureScope(scopeId:string,input:unknown):void {
    if(!input || typeof input!=="object" || Array.isArray(input)) throw new Error("INVALID_INPUT");
    const value=input as Record<string,unknown>;
    if(Object.keys(value).sort().join(",")!=="autoOrganize,capacity,organizeThreshold"
      || (value.capacity!==null && (!Number.isInteger(value.capacity) || Number(value.capacity)<1 || Number(value.capacity)>200))
      || (value.organizeThreshold!==null && (!Number.isSafeInteger(value.organizeThreshold) || Number(value.organizeThreshold)<1 || Number(value.organizeThreshold)>10000000))
      || (value.autoOrganize!==null && typeof value.autoOrganize!=="boolean")) throw new Error("INVALID_INPUT");
    const changed=this.db.prepare("UPDATE context_scopes SET capacity=?,organize_threshold=?,auto_organize=? WHERE id=?")
      .run(value.capacity as number|null,value.organizeThreshold as number|null,value.autoOrganize===null ? null : value.autoOrganize ? 1 : 0,scopeId);
    if(!changed.changes) throw new Error("NOT_FOUND");
    this.wake();
  }

  retry(jobId:string):void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const job=this.db.prepare("SELECT scope_id AS scopeId,kind,error,snapshot FROM context_library_jobs WHERE id=? AND status='failed'").get(jobId);
      if(!job)throw new Error("NOT_FOUND");
      if(["CONTEXT_VERSION_CONFLICT","CONTEXT_SOURCE_CHANGED","CONTEXT_JOB_CHANGED","CONTEXT_INPUT_TOO_LARGE"].includes(String(job.error))) {
        // A failed snapshot cannot become current by replaying it. Replan against current sources and settings.
        this.db.prepare("UPDATE context_library_jobs SET status='cancelled',finished_at=? WHERE id=? AND status='failed'").run(new Date().toISOString(),jobId);
        const snapshot=JSON.parse(String(job.snapshot)) as {manual?:boolean};
        this.enqueueTransaction(String(job.scopeId),job.kind as "synthesize"|"organize",snapshot.manual===true);
      } else {
        this.db.prepare("UPDATE context_library_jobs SET status='pending',attempts=0,error=NULL,finished_at=NULL WHERE id=? AND status='failed'").run(jobId);
        this.db.prepare("DELETE FROM context_library_job_failures WHERE job_id=?").run(jobId);
      }
      this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    this.wake();
  }
  resumeService():void {this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();this.wake();}

  /** Explicit clearing is scoped to one trusted conversation and keeps raw history. */
  clearConversation(conversationId:string):void {
    const source=this.db.prepare(`SELECT c.id,sc.scope_id AS scopeId FROM conversations c
      LEFT JOIN context_scope_conversations sc ON sc.conversation_id=c.id WHERE c.id=?
      AND ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))`).get(conversationId);
    if(!source) throw new Error("NOT_FOUND");
    const scopeId=typeof source.scopeId==="string" ? source.scopeId : undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE context_records SET active=0 WHERE conversation_id=?").run(conversationId);
      if(scopeId) {
        const now=new Date().toISOString();
        this.db.prepare("UPDATE context_library_jobs SET status='cancelled',error='CONTEXT_CLEARED',finished_at=? WHERE scope_id=? AND status IN ('pending','processing')").run(now,scopeId);
        this.db.prepare("UPDATE context_library_jobs SET status='cancelled',error='CONTEXT_CLEARED',finished_at=? WHERE scope_id=? AND status='failed' AND json_extract(snapshot,'$.conversationId')=?").run(now,scopeId,conversationId);
        const entries=this.db.prepare("SELECT id,version,content FROM context_library_entries WHERE scope_id=? AND conversation_id=? AND status='active'").all(scopeId,conversationId);
        if(entries.length) {
          const jobId=randomUUID();
          this.db.prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at,finished_at) VALUES(?,?,'organize','done','{}',?,?)").run(jobId,scopeId,now,now);
          const update=this.db.prepare("UPDATE context_library_entries SET version=?,status='forgotten',updated_at=? WHERE id=? AND version=? AND status='active'");
          const version=this.db.prepare("INSERT INTO context_library_versions(entry_id,version,content,status,job_id,created_at) VALUES(?,?,?,'forgotten',?,?)");
          const sources=this.db.prepare("INSERT INTO context_library_sources(entry_id,version,message_id) SELECT ?,?,message_id FROM context_library_sources WHERE entry_id=? AND version=?");
          const people=this.db.prepare("INSERT INTO context_library_people(entry_id,version,ref,message_id) SELECT ?,?,ref,message_id FROM context_library_people WHERE entry_id=? AND version=?");
          for(const entry of entries) {
            const id=String(entry.id),prior=Number(entry.version),next=prior+1;
            if(!update.run(next,now,id,prior).changes)throw new Error("CONTEXT_VERSION_CONFLICT");
            version.run(id,next,String(entry.content),jobId,now);sources.run(id,next,id,prior);people.run(id,next,id,prior);
          }
        }
        this.db.prepare("UPDATE context_scopes SET revision=revision+1 WHERE id=?").run(scopeId);
        this.db.prepare("UPDATE context_scope_conversations SET library_revision=library_revision+1,organize_requested=0,organize_cursor=NULL,organize_batch_revision=NULL WHERE scope_id=? AND conversation_id=?").run(scopeId,conversationId);
      }
      this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    if(scopeId && this.processingScopeId===scopeId)this.controller?.abort();
    this.wake();
  }

  bindConversation(source:TrustedContextSource,mode:ContextScopeMode="channel"):string {
    this.db.exec("BEGIN IMMEDIATE");
    let scopeId:string;
    try {
      scopeId=bindLibraryConversation(this.db,source,mode);
      this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    this.wake();return scopeId;
  }

  private scope(scopeId:string):Scope {
    const settings=this.settings();
    const row=this.db.prepare(`SELECT id,channel_id AS channelId,coalesce(capacity,?) AS capacity,
      coalesce(organize_threshold,?) AS threshold,coalesce(auto_organize,?) AS autoOrganize,
      revision,last_organized_revision AS lastOrganizedRevision,organize_retry_at AS retryAt FROM context_scopes WHERE id=?`)
      .get(settings.capacity,settings.organizeThreshold,settings.autoOrganize?1:0,scopeId);
    if(!row) throw new Error("NOT_FOUND");
    return row as unknown as Scope;
  }

  private entryXml(scopeId:string,conversationId:string):LibraryXmlEntry[] {
    const reader=new ContextLibraryAccess(this.db);
    const context=this.db.prepare(`SELECT c.channel_id AS channelId,(SELECT p.conversation_type FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=c.id AND p.provenance_kind='trusted_channel' LIMIT 1) AS conversationType FROM conversations c WHERE c.id=?`).get(conversationId);
    if(!context) throw new Error("NOT_FOUND");
    const groupname=reader.groupName(conversationId);
    return readLibraryEntries(this.db,scopeId,conversationId).map(entry=>({...entry,channelId:String(context.channelId),
      conversationType:typeof context.conversationType==="string" ? context.conversationType : null,groupname}));
  }

  private scopeEntries(scopeId:string):LibraryXmlEntry[] {
    return this.db.prepare("SELECT conversation_id AS id FROM context_scope_conversations WHERE scope_id=? ORDER BY conversation_id").all(scopeId)
      .flatMap(row=>this.entryXml(scopeId,String(row.id)));
  }

  private measureXmlBytes(entries:LibraryXmlEntry[]):number {
    return entries.length ? Buffer.byteLength(serializeLibraryXml([],entries)) : 0;
  }

  private conversationSecrets(conversationId:string):string[] {
    return this.db.prepare(`SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey FROM messages m
      JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`).all(conversationId)
      .flatMap(row=>[row.accountKey,row.spaceKey,row.senderKey].filter((value):value is string=>typeof value==="string"));
  }

  private conversationLabel(conversationId:string,channelId:string,rawTitle:string):{title:string;conversationType:string|null} {
    if(channelId==="web") return {title:rawTitle || "Web 会话",conversationType:null};
    const secrets=this.conversationSecrets(conversationId);
    const meta=this.db.prepare(`SELECT p.conversation_type AS conversationType,p.account_key AS accountKey,
      (SELECT p2.sender_key FROM messages m2 JOIN message_provenance p2 ON p2.message_id=m2.id
        WHERE m2.conversation_id=? AND p2.author_kind='platform_user' AND p2.sender_key IS NOT NULL ORDER BY m2.sequence DESC LIMIT 1) AS senderKey
      FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel' ORDER BY m.sequence DESC LIMIT 1`).get(conversationId,conversationId);
    const type=typeof meta?.conversationType==="string" ? meta.conversationType : null;
    if(type==="group") {
      const group=this.access.groupName(conversationId);
      return {title:group || `群聊 · ${conversationId.slice(0,8)}`,conversationType:"group"};
    }
    if(type==="private") {
      const accountKey=typeof meta?.accountKey==="string" ? meta.accountKey : null;
      const senderKey=typeof meta?.senderKey==="string" ? meta.senderKey : null;
      let resolved:string|null=null;
      if(accountKey && senderKey) {
        const personRow=this.db.prepare(`SELECT coalesce(pe.manual_name,ident.display_name,pe.display_name) AS name
          FROM identities ident JOIN people pe ON pe.id=ident.person_id
          WHERE ident.provider_id='qq' AND ident.account_id=? AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account' AND ident.external_id=? LIMIT 1`).get(accountKey,senderKey);
        if(typeof personRow?.name==="string" && personRow.name.trim()) resolved=personRow.name.trim();
      }
      if(!resolved) {
        const observedRow=this.db.prepare(`SELECT cmn.name FROM messages m JOIN message_provenance p ON p.message_id=m.id
          JOIN context_message_names cmn ON cmn.message_id=m.id
          WHERE m.conversation_id=? AND p.author_kind='platform_user' ORDER BY m.sequence DESC LIMIT 1`).get(conversationId);
        if(typeof observedRow?.name==="string" && observedRow.name.trim()) resolved=observedRow.name.trim();
      }
      const safe=resolved ? redactContextText(resolved,secrets) : "";
      const fallback=senderKey ? `私聊 · ${contextAlias(conversationId,senderKey).slice(0,9)}` : `私聊 · ${conversationId.slice(0,8)}`;
      return {title:safe || fallback,conversationType:"private"};
    }
    const clean=rawTitle && rawTitle!=="QQ 对话" ? redactContextText(rawTitle,secrets) : "";
    return {title:clean || `会话 · ${conversationId.slice(0,8)}`,conversationType:type};
  }

  private ensureChannelScope(channelId:string):string {
    const contract=this.starcoreContract(channelId);
    if(contract.scopeStrategy!=="channel") throw new Error("SCOPE_SUBDIVIDED");
    const existing=this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? AND mode='channel' LIMIT 1").get(channelId);
    if(existing) return String(existing.id);
    const scopeId=contextScopeId({channelId,starcoreId:contract.starcoreId,conversationId:channelId},"channel");
    this.db.prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key) VALUES(?,'channel',?,?,NULL)").run(scopeId,channelId,contract.starcoreId);
    return scopeId;
  }

  configureChannel(channelId:string,input:unknown):void {
    const scopeId=this.ensureChannelScope(channelId);
    this.configureScope(scopeId,input);
  }

  startChannelOrganize(channelId:string):string|null {
    const scopeRows=this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? ORDER BY CASE WHEN mode='channel' THEN 0 ELSE 1 END, id").all(channelId);
    for(const row of scopeRows) {
      const jobId=this.startOrganize(String(row.id));
      if(jobId) return jobId;
    }
    return null;
  }

  /** Administrative projection: raw job snapshots and platform keys never leave Core. */
  overview() {
    const settings=this.settings();
    const configured=!!settings.modelId && !!this.compress && this.providerReady();
    const scopes=this.db.prepare(`SELECT id,mode,channel_id AS channelId,starcore_id AS starcoreId,instance_key AS instanceKey,capacity AS capacityOverride,
      organize_threshold AS thresholdOverride,auto_organize AS autoOrganizeOverride FROM context_scopes ORDER BY channel_id,id`).all().map(row=>{
      const id=String(row.id),channelId=String(row.channelId),mode=String(row.mode),config=this.scope(id),entries=this.scopeEntries(id);
      const usage=this.db.prepare(`SELECT count(*) AS total,
        sum(CASE WHEN ar.message_id IS NULL THEN 1 ELSE 0 END) AS shortCount,
        sum(CASE WHEN ar.message_id IS NOT NULL THEN 1 ELSE 0 END) AS archived
        FROM context_records r JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        LEFT JOIN context_archived_records ar ON ar.message_id=r.message_id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}`).get(id);
      const archivedEntryCount=Number(this.db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE scope_id=? AND status<>'active'").get(id)?.n ?? 0);
      const status=this.db.prepare(`SELECT id,kind,status,error,created_at AS createdAt,finished_at AS finishedAt,
        before_bytes AS beforeBytes,after_bytes AS afterBytes FROM context_library_jobs
        WHERE scope_id=? ORDER BY rowid DESC LIMIT 1`).get(id) ?? null;
      const last=this.db.prepare(`SELECT last_organized_at AS lastOrganizedAt,last_organize_before AS lastOrganizeBefore,
        last_organize_after AS lastOrganizeAfter FROM context_scopes WHERE id=?`).get(id);
      const conversations=this.db.prepare(`SELECT c.id,c.title,c.channel_id AS channelId,c.updated_at AS updatedAt,
        (SELECT count(*) FROM messages m WHERE m.conversation_id=c.id) AS totalMessages
        FROM context_scope_conversations sc JOIN conversations c ON c.id=sc.conversation_id
        WHERE sc.scope_id=? ORDER BY c.updated_at DESC,c.id`).all(id).map(conv=>{
        const convId=String(conv.id),convChannel=String(conv.channelId);
        const label=this.conversationLabel(convId,convChannel,String(conv.title));
        const convUsage=this.db.prepare(`SELECT
          sum(CASE WHEN ar.message_id IS NULL THEN 1 ELSE 0 END) AS shortCount,
          sum(CASE WHEN ar.message_id IS NOT NULL THEN 1 ELSE 0 END) AS archived
          FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
          JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
          LEFT JOIN context_archived_records ar ON ar.message_id=r.message_id
          WHERE r.conversation_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}`).get(convId);
        return {id:convId,title:label.title,rawTitle:String(conv.title),channelId:convChannel,conversationType:label.conversationType,
          shortCount:Number(convUsage?.shortCount ?? 0),archived:Number(convUsage?.archived ?? 0),totalMessages:Number(conv.totalMessages ?? 0)};
      });
      const primary=conversations[0];
      const botInstance=typeof row.instanceKey==="string" ? createHash("sha256").update("scope-bot:").update(row.instanceKey).digest("hex").slice(0,12) : null;
      const kind=mode==="channel" ? "channel" : mode==="instance" ? "instance" : primary?.conversationType==="group" ? "group" : primary?.conversationType==="private" ? "private" : "conversation";
      const title=mode==="channel" ? this.starcoreContract(channelId).name : mode==="instance" ? (botInstance ? `实例 · ${botInstance.slice(0,8)}` : `实例 · ${id.slice(6,14)}`) : primary?.title ?? `上下文域 · ${id.slice(6,14)}`;
      return {id,mode,kind,title,botInstance,channelId,starcoreId:String(row.starcoreId),capacity:config.capacity,
        overrides:{capacity:row.capacityOverride as number|null ?? null,organizeThreshold:row.thresholdOverride as number|null ?? null,
          autoOrganize:row.autoOrganizeOverride===null ? null : !!row.autoOrganizeOverride},
        shortCount:Number(usage?.shortCount ?? 0),archived:Number(usage?.archived ?? 0),entryCount:entries.length,archivedEntryCount,
        longBytes:this.measureXmlBytes(entries),organizeThreshold:config.threshold,autoOrganize:!!config.autoOrganize,
        lastOrganizedAt:last?.lastOrganizedAt as string|null ?? null,lastOrganizeBefore:last?.lastOrganizeBefore as number|null ?? null,lastOrganizeAfter:last?.lastOrganizeAfter as number|null ?? null,
        task:status as {id:string;kind:string;status:string;error:string|null;createdAt:string;finishedAt:string|null;beforeBytes:number|null;afterBytes:number|null}|null,conversations};
    });

    const scopeById=new Map(scopes.map(item=>[item.id,item]));
    const channelOrder=new Set<string>();
    for(const contract of this.contracts.values()) if(contract.installed || scopes.some(s=>s.channelId===contract.channelId)) channelOrder.add(contract.channelId);
    for(const scope of scopes) channelOrder.add(scope.channelId);
    const sortedChannelIds=[...channelOrder].sort((a,b)=>channelRank(a)-channelRank(b) || a.localeCompare(b));

    const channels=sortedChannelIds.map(channelId=>{
      const contract=this.starcoreContract(channelId);
      const subdivided=contract.scopeStrategy!=="channel";
      const memberScopes=scopes.filter(item=>item.channelId===channelId);
      const channelScope=!subdivided ? memberScopes[0] ?? null : null;
      const shortCount=memberScopes.reduce((sum,item)=>sum+item.shortCount,0);
      const archived=memberScopes.reduce((sum,item)=>sum+item.archived,0);
      const capacity=subdivided ? memberScopes.reduce((sum,item)=>sum+item.capacity,0) : (channelScope ? channelScope.capacity : settings.capacity);
      const excess=Math.max(0,shortCount-capacity);
      const entryCount=memberScopes.reduce((sum,item)=>sum+item.entryCount,0);
      const archivedEntryCount=memberScopes.reduce((sum,item)=>sum+item.archivedEntryCount,0);
      const longBytes=memberScopes.reduce((sum,item)=>sum+item.longBytes,0);
      const conversations=memberScopes.flatMap(item=>item.conversations);
      const processing=memberScopes.filter(item=>item.task?.status==="processing").length;
      const queued=memberScopes.filter(item=>item.task?.status==="pending").length;
      const failed=memberScopes.filter(item=>item.task?.status==="failed").length;
      const reason=failed ? "FAILED" : processing ? (memberScopes.some(item=>item.task?.status==="processing" && item.task?.kind==="organize") ? "ORGANIZING" : "SYNTHESIZING") : queued ? "QUEUED" : (!settings.modelId && shortCount>=capacity && capacity>0) ? "MODEL_NOT_CONFIGURED" : (!configured && shortCount>=capacity && capacity>0) ? "PROVIDER_UNAVAILABLE" : null;
      return {
        channelId,starcoreId:contract.starcoreId,name:contract.name,scopeStrategy:contract.scopeStrategy,subdivided,
        defaultScopeId:channelScope?.id ?? null,
        shortCount,archived,capacity,excess,entryCount,archivedEntryCount,longBytes,
        scopeCount:subdivided ? memberScopes.length : (memberScopes.length ? 1 : 0),
        conversationCount:conversations.length,
        processing,queued,failed,reason,
        organizeThreshold:channelScope ? channelScope.organizeThreshold : settings.organizeThreshold,
        autoOrganize:channelScope ? channelScope.autoOrganize : settings.autoOrganize,
        overrides:channelScope ? channelScope.overrides : {capacity:null,organizeThreshold:null,autoOrganize:null},
        lastOrganizedAt:channelScope?.lastOrganizedAt ?? null,
        lastOrganizeBefore:channelScope?.lastOrganizeBefore ?? null,
        lastOrganizeAfter:channelScope?.lastOrganizeAfter ?? null,
        task:channelScope?.task ?? null,
        conversations,
        scopes:subdivided ? memberScopes : [],
      };
    });

    const configurableChannelIds=new Set<string>([...this.contracts.keys(),...sortedChannelIds]);
    const channelSettings=[...configurableChannelIds]
      .sort((a,b)=>channelRank(a)-channelRank(b) || a.localeCompare(b))
      .filter(channelId=>this.starcoreContract(channelId).scopeStrategy==="channel")
      .map(channelId=>{
        const contract=this.starcoreContract(channelId);
        const channelScope=scopes.find(item=>item.channelId===channelId && item.mode==="channel");
        return {
          channelId,
          name:contract.name,
          capacityOverride:channelScope?.overrides.capacity ?? null,
        };
      });

    const service=this.db.prepare("SELECT state,category,retry_at AS retryAt FROM context_library_service WHERE id=1").get()
      ?? (!settings.modelId || !this.compress || !this.providerReady() ? {state:"not_configured",category:"MODEL_NOT_CONFIGURED",retryAt:null} : {state:"ready",category:null,retryAt:null});
    const jobs=this.db.prepare(`SELECT id,scope_id AS scopeId,kind,status,attempts,error,created_at AS createdAt,finished_at AS finishedAt,
      input_bytes AS inputBytes,output_bytes AS outputBytes,before_bytes AS beforeBytes,after_bytes AS afterBytes,
      json_extract(snapshot,'$.conversationId') AS conversationId,
      json_array_length(snapshot,'$.records') AS recordCount,
      json_array_length(snapshot,'$.entries') AS entryCount
      FROM context_library_jobs ORDER BY rowid DESC LIMIT 200`).all().map(job=>{
      const scope=scopeById.get(String(job.scopeId));
      const convId=typeof job.conversationId==="string" ? job.conversationId : null;
      const conv=convId ? scope?.conversations.find(c=>c.id===convId) : undefined;
      const channelName=scope ? this.starcoreContract(scope.channelId).name : "上下文";
      const scopeTitle=scope ? (this.starcoreContract(scope.channelId).scopeStrategy==="channel" ? (conv?.title ? `${channelName} / ${conv.title}` : channelName) : `${channelName} / ${scope.title}`) : String(job.scopeId);
      return {...job,channelId:scope?.channelId ?? null,scopeTitle,conversationId:convId,
        recordCount:Number(job.recordCount ?? 0),entryCount:Number(job.entryCount ?? 0)};
    });
    return {settings,channelSettings,configured,service,channels,scopes,jobs};
  }

  entries(scopeId:string) {
    const scopeRow=this.db.prepare("SELECT channel_id AS channelId,mode,instance_key AS instanceKey FROM context_scopes WHERE id=?").get(scopeId);
    if(!scopeRow) throw new Error("NOT_FOUND");
    const channelId=String(scopeRow.channelId);
    const convTitles=new Map<string,string>();
    for(const row of this.db.prepare("SELECT c.id,c.title FROM context_scope_conversations sc JOIN conversations c ON c.id=sc.conversation_id WHERE sc.scope_id=?").all(scopeId)) {
      convTitles.set(String(row.id),this.conversationLabel(String(row.id),channelId,String(row.title)).title);
    }
    return this.db.prepare("SELECT conversation_id AS id FROM context_scope_conversations WHERE scope_id=? ORDER BY conversation_id").all(scopeId)
      .flatMap(row=>readLibraryEntries(this.db,scopeId,String(row.id)))
      .map(entry=>({...entry,channelId,conversationTitle:convTitles.get(entry.conversationId) ?? "会话",
        content:entry.content.replace(/\[\[person:([^\]\[]+)\]\]/g,(match,ref:string)=>Object.hasOwn(entry.persons,ref) ? entry.persons[ref]! : match)}));
  }

  archivedEntries(scopeId:string) {
    const scopeRow=this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
    if(!scopeRow) throw new Error("NOT_FOUND");
    const channelId=String(scopeRow.channelId);
    return this.db.prepare(`SELECT e.id,e.scope_id AS scopeId,e.conversation_id AS conversationId,e.version,e.status,e.updated_at AS updatedAt,c.title
      FROM context_library_entries e JOIN conversations c ON c.id=e.conversation_id
      WHERE e.scope_id=? AND e.status<>'active' ORDER BY e.updated_at DESC,e.id`).all(scopeId).map(row=>({
      id:String(row.id),scopeId:String(row.scopeId),conversationId:String(row.conversationId),
      conversationTitle:this.conversationLabel(String(row.conversationId),channelId,String(row.title)).title,
      version:Number(row.version),status:String(row.status),updatedAt:String(row.updatedAt),
    }));
  }

  channelEntries(channelId:string) {
    const scopeRows=this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? ORDER BY id").all(channelId);
    return {
      entries:scopeRows.flatMap(row=>this.entries(String(row.id))),
      archived:scopeRows.flatMap(row=>this.archivedEntries(String(row.id))),
    };
  }

  conversationRecords(conversationId:string) {
    if(!this.access.authorizedSources(conversationId).some(source=>source.id===conversationId)) throw new Error("NOT_FOUND");
    const conv=this.db.prepare("SELECT id,title,channel_id AS channelId,starcore_id AS starcoreId FROM conversations WHERE id=?").get(conversationId);
    if(!conv) throw new Error("NOT_FOUND");
    const channelId=String(conv.channelId),starcoreId=String(conv.starcoreId);
    const label=this.conversationLabel(conversationId,channelId,String(conv.title));
    const secrets=this.conversationSecrets(conversationId);
    const scopeId=this.access.scopeForConversation(conversationId);
    const rows=this.db.prepare(`SELECT m.id,m.sequence,m.role,m.status,m.content,m.created_at AS createdAt,
      p.sender_key AS senderKey,p.identity_id AS identityId,i.person_id AS personId,p.conversation_type AS conversationType,
      r.active AS recordActive,ar.archived_at AS archivedAt,ar.reason AS archiveReason,
      CASE WHEN r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD} THEN 1 ELSE 0 END AS eligibleActive,
      (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
      (SELECT coalesce(pe.manual_name,mem.display_name,ident.display_name,pe.display_name) FROM identities ident
        LEFT JOIN people pe ON pe.id=ident.person_id
        LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
        LEFT JOIN spaces s ON s.id=ident.scope_space_id
        WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
          ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
            OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName,
      (SELECT jr.outcome FROM context_library_job_records jr WHERE jr.message_id=m.id ORDER BY jr.rowid DESC LIMIT 1) AS synthesisOutcome
      FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
      LEFT JOIN identities i ON i.id=p.identity_id
      LEFT JOIN context_records r ON r.message_id=m.id AND r.conversation_id=m.conversation_id
      LEFT JOIN context_archived_records ar ON ar.message_id=m.id
      WHERE m.conversation_id=? ORDER BY m.sequence ASC`).all(conversationId);
    const linkedStmt=this.db.prepare(`SELECT DISTINCT e.id,e.version,e.status,e.scope_id AS scopeId
      FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=s.version
      WHERE s.message_id=? AND e.conversation_id=? ORDER BY e.updated_at DESC,e.id`);
    return rows.map(row=>{
      const id=String(row.id);
      const eligibleActive=Number(row.eligibleActive)===1;
      const archived=eligibleActive && row.archivedAt!==null;
      const activeShortTerm=eligibleActive && row.archivedAt===null;
      const recordState=activeShortTerm ? ("short_term" as const) : archived ? ("archived" as const) : ("history" as const);
      const observedName=typeof row.observedName==="string" ? redactContextText(row.observedName,secrets) : null;
      const currentName=typeof row.currentName==="string" ? redactContextText(row.currentName,secrets) : null;
      const linkedEntries=linkedStmt.all(id,conversationId).map(link=>{
        const entryId=String(link.id),ver=Number(link.version),entryScope=String(link.scopeId ?? scopeId ?? "");
        const safe=entryScope ? readLibraryVersion(this.db,entryScope,conversationId,entryId,ver) : undefined;
        const text=safe ? safe.content.replace(/\[\[person:([^\]\[]+)\]\]/g,(m,ref:string)=>Object.hasOwn(safe.persons,ref) ? safe.persons[ref]! : m) : null;
        return {id:entryId,version:ver,status:String(link.status),content:text};
      });
      return {
        id,sequence:Number(row.sequence),conversationId,conversationTitle:label.title,channelId,starcoreId,
        conversationType:typeof row.conversationType==="string" ? row.conversationType : label.conversationType,
        role:String(row.role),status:String(row.status),
        content:redactContextText(String(row.content),secrets),createdAt:String(row.createdAt),
        sender:typeof row.senderKey==="string" ? contextAlias(conversationId,row.senderKey) : null,
        personId:typeof row.personId==="string" ? row.personId : null,
        identityId:typeof row.identityId==="string" ? row.identityId : null,
        name:observedName ?? currentName ?? null,
        nameSource:observedName ? ("observed" as const) : currentName ? ("current" as const) : null,
        activeShortTerm,archived,recordState,
        synthesisOutcome:typeof row.synthesisOutcome==="string" ? (row.synthesisOutcome as "retained"|"omitted") : null,
        linkedEntries,
      };
    });
  }

  entryHistory(entryId:string) {
    const entry=this.db.prepare("SELECT scope_id AS scopeId,conversation_id AS conversationId,status FROM context_library_entries WHERE id=?").get(entryId);
    if(!entry) throw new Error("NOT_FOUND");
    const scopeId=String(entry.scopeId),conversationId=String(entry.conversationId);
    const versions=this.db.prepare(`SELECT version,status,job_id AS jobId,created_at AS createdAt FROM context_library_versions
      WHERE entry_id=? ORDER BY version DESC`).all(entryId);
    return versions.map(version=>{
      const safe=readLibraryVersion(this.db,scopeId,conversationId,entryId,Number(version.version));
      const content=safe ? safe.content.replace(/\[\[person:([^\]\[]+)\]\]/g,(match,ref:string)=>Object.hasOwn(safe.persons,ref) ? safe.persons[ref]! : match) : null;
      return {...version,content,persons:safe?.persons ?? {},sourceAvailable:!!safe};
    });
  }

  entrySources(entryId:string,version?:number) {
    const entry=this.db.prepare("SELECT conversation_id AS conversationId,version FROM context_library_entries WHERE id=?").get(entryId);
    if(!entry) throw new Error("NOT_FOUND");
    const conversationId=String(entry.conversationId),requested=version ?? Number(entry.version);
    if(!Number.isSafeInteger(requested) || requested<1 || !this.db.prepare("SELECT 1 FROM context_library_versions WHERE entry_id=? AND version=?").get(entryId,requested)) throw new Error("NOT_FOUND");
    const secrets=this.conversationSecrets(conversationId);
    return this.db.prepare(`SELECT m.id,m.sequence,m.role,m.status,m.content,m.created_at AS createdAt,p.sender_key AS senderKey,
      (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
      (SELECT coalesce(pe.manual_name,mem.display_name,ident.display_name,pe.display_name) FROM identities ident
        LEFT JOIN people pe ON pe.id=ident.person_id
        LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
        LEFT JOIN spaces s ON s.id=ident.scope_space_id
        WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
          ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
            OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
      FROM context_library_sources s JOIN messages m ON m.id=s.message_id JOIN message_provenance p ON p.message_id=m.id
      WHERE s.entry_id=? AND s.version=? AND m.conversation_id=? ORDER BY m.sequence`).all(entryId,requested,conversationId)
      .map(row=>{
        const rawName=typeof row.observedName==="string" ? row.observedName : typeof row.currentName==="string" ? row.currentName : null;
        return {id:row.id,sequence:row.sequence,role:row.role,status:row.status,createdAt:row.createdAt,
          name:rawName ? redactContextText(rawName,secrets) : null,
          sender:typeof row.senderKey==="string" ? contextAlias(conversationId,row.senderKey) : null,
          content:redactContextText(String(row.content),secrets)};
      });
  }

  private enqueue(scopeId:string,kind:"synthesize"|"organize",manual=false):string|null {
    this.db.exec("BEGIN IMMEDIATE");
    try {const id=this.enqueueTransaction(scopeId,kind,manual);this.db.exec("COMMIT");return id;}
    catch(error) {this.db.exec("ROLLBACK");throw error;}
  }

  private enqueueTransaction(scopeId:string,kind:"synthesize"|"organize",manual:boolean):string|null {
    const scope=this.scope(scopeId),settings=this.settings();
    if(this.db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing','failed')").get(scopeId)) return null;
    const scopeEntries=this.scopeEntries(scopeId);
    const totalBytes=this.measureXmlBytes(scopeEntries);
    let conversationId:string|undefined;
    let records:LibraryXmlRecord[]=[];
    let organizeCursor:string|undefined;
    if(kind==="synthesize") {
      this.db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
        SELECT r.message_id,? FROM context_records r JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        WHERE sc.scope_id=? AND r.active=1`).run(Date.now(),scopeId);
      const usage=this.db.prepare(`SELECT count(*) AS n,min(t.admitted_at) AS oldest FROM context_records r
        JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id JOIN context_record_timing t ON t.message_id=r.message_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}
        AND NOT EXISTS(SELECT 1 FROM context_archived_records ar WHERE ar.message_id=r.message_id)`).get(scopeId);
      const count=Number(usage?.n ?? 0),pressure=count>=scope.capacity;
      if(!count || (!pressure && (usage?.oldest===null || Date.now()-Number(usage?.oldest)<settings.planning.maxWaitMs))) return null;
      const first=this.db.prepare(`SELECT r.conversation_id AS conversationId FROM context_records r
        JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}
        AND NOT EXISTS(SELECT 1 FROM context_archived_records ar WHERE ar.message_id=r.message_id) ORDER BY r.ordinal LIMIT 1`).get(scopeId);
      if(!first) return null;
      conversationId=String(first.conversationId);
      const reader=new ContextLibraryAccess(this.db),groupname=reader.groupName(conversationId);
      let available=reader.records(conversationId);
      const unarchived=new Set(this.db.prepare(`SELECT r.message_id AS id FROM context_records r
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE r.conversation_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}
        AND NOT EXISTS(SELECT 1 FROM context_archived_records ar WHERE ar.message_id=r.message_id)`).all(conversationId).map(row=>String(row.id)));
      let segment=available.slice(0,settings.planning.maxRecords);
      for(let i=1;i<segment.length;i++) {
        if(Date.parse(segment[i]!.createdAt)-Date.parse(segment[i-1]!.createdAt)>settings.planning.maxGapMs) {segment=segment.slice(0,i);break;}
      }
      if(!segment.some(item=>unarchived.has(item.id))) {
        const first=available.findIndex(item=>unarchived.has(item.id));
        if(first<0) return null;
        available=available.slice(first);segment=available.slice(0,settings.planning.maxRecords);
        for(let i=1;i<segment.length;i++) {
          if(Date.parse(segment[i]!.createdAt)-Date.parse(segment[i-1]!.createdAt)>settings.planning.maxGapMs) {segment=segment.slice(0,i);break;}
        }
      }
      if(!segment.length) return null;
      if(!pressure && (segment.length<settings.planning.minRecords || segment.reduce((sum,item)=>sum+Buffer.byteLength(item.content),0)<settings.planning.minBytes)) {
        const archive=this.db.prepare("INSERT OR IGNORE INTO context_archived_records(message_id,archived_at,reason) VALUES(?,?,'INSUFFICIENT_BATCH')");
        const now=new Date().toISOString();for(const item of segment) archive.run(item.id,now);
        return null;
      }
      records=segment.map(record=>{
        const data=sharedContextRecord(record);
        return {...data,id:record.id,channelId:record.channelId,conversationId,groupname} as LibraryXmlRecord;
      });
    } else {
      const eligible=new Set(scopeEntries.map(entry=>entry.conversationId));
      const candidates=this.db.prepare(`SELECT conversation_id AS conversationId,organize_requested AS requested,
        library_revision AS revision,last_organized_revision AS lastRevision,organize_retry_at AS retryAt,
        organize_cursor AS cursor,organize_batch_revision AS batchRevision
        FROM context_scope_conversations WHERE scope_id=? ORDER BY organize_requested DESC,conversation_id`).all(scopeId);
      const candidate=candidates.find(row=>eligible.has(String(row.conversationId)) &&
        (Number(row.requested)===1 || (!manual && !!scope.autoOrganize && totalBytes>=scope.threshold &&
          row.lastRevision!==row.revision && (row.retryAt===null || Number(row.retryAt)<=Date.now()))));
      conversationId=candidate?.conversationId as string|undefined;
      if(!conversationId) return null;
      if(typeof candidate?.cursor==="string" && candidate.batchRevision===candidate.revision)organizeCursor=candidate.cursor;
    }
    const allEntries=scopeEntries.filter(entry=>entry.conversationId===conversationId && (!organizeCursor || entry.id>organizeCursor)).sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
    if(kind==="organize" && !allEntries.length) {
      this.db.prepare(`UPDATE context_scope_conversations SET last_organized_revision=library_revision,organize_requested=0,
        organize_cursor=NULL,organize_batch_revision=NULL WHERE scope_id=? AND conversation_id=?`).run(scopeId,conversationId!);
      return null;
    }
    const budget=Math.min(200000,Math.max(4096,settings.planning.maxInputBytes));
    const prompt=kind==="organize" ? organizationPrompt(settings.organizePrompt) : synthesisPrompt(settings.synthesisPrompt);
    const fits=(xml:string)=>Buffer.byteLength(xml)<=budget && Buffer.byteLength(JSON.stringify({model:settings.modelId,
      messages:[{role:"system",content:prompt},{role:"user",content:xml}],stream:settings.stream,max_tokens:2048}))<=256000;
    while(records.length>1 && !fits(serializeLibraryXml(records,[],true))) records.pop();
    const selected:LibraryXmlEntry[]=[];
    for(const entry of allEntries) {
      if(fits(serializeLibraryXml(records,[...selected,entry],true)))selected.push(entry);
      else if(kind==="organize")break;
    }
    if(kind==="organize" && !selected.length && allEntries.length) selected.push(allEntries[0]!);
    const xml=serializeLibraryXml(records,selected,true);
    const recordsSnapshot=records.map(row=>captureLibraryRecord(this.db,scopeId,row.id,conversationId!));
    const byId=new Map(readLibraryEntries(this.db,scopeId,conversationId).map(entry=>[entry.id,entry]));
    const entries=selected.map(entry=>{const source=byId.get(entry.id)!;return {id:entry.id,conversationId,version:entry.version,personRefs:source.personRefs};});
    const organizeNextCursor=kind==="organize" && selected.length<allEntries.length ? selected.at(-1)?.id : undefined;
    const snapshot={kind,records:recordsSnapshot,entries,scopeRevision:scope.revision,conversationId,xml,beforeBytes:totalBytes,manual,organizeNextCursor};
    const id=randomUUID(),tooLarge=!fits(xml);
    this.db.prepare(`INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at,error,input_bytes)
      VALUES(?,?,?,?,?,?,?,?)`).run(id,scopeId,kind,tooLarge?"failed":"pending",JSON.stringify(snapshot),new Date().toISOString(),tooLarge?"CONTEXT_INPUT_TOO_LARGE":null,Buffer.byteLength(xml));
    return id;
  }

  startOrganize(scopeId:string):string|null {
    this.db.exec("BEGIN IMMEDIATE");
    let id:string|null;
    try {
      this.scope(scopeId);
      if(this.db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing','failed')").get(scopeId)) {this.db.exec("COMMIT");return null;}
      if(this.db.prepare("SELECT 1 FROM context_scope_conversations WHERE scope_id=? AND organize_requested=1").get(scopeId)) {this.db.exec("COMMIT");return null;}
      this.db.prepare(`UPDATE context_scope_conversations SET organize_requested=1 WHERE scope_id=? AND EXISTS(
        SELECT 1 FROM context_library_entries e WHERE e.scope_id=context_scope_conversations.scope_id
          AND e.conversation_id=context_scope_conversations.conversation_id AND e.status='active')`).run(scopeId);
      id=this.enqueueTransaction(scopeId,"organize",true);this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    this.wake();return id;
  }
  start():void {if(this.active)return;this.active=true;this.db.prepare("UPDATE context_library_jobs SET status='pending',error='INTERRUPTED' WHERE status='processing'").run();this.wake();}
  stop():void {
    const wasActive=this.active;
    this.active=false;clearTimeout(this.timer);
    if(wasActive) {
      // Persist interruption while the database is still open; start() also recovers if locked at shutdown.
      try {this.db.prepare("UPDATE context_library_jobs SET status='pending',error='INTERRUPTED' WHERE status='processing'").run();} catch {}
    }
    this.controller?.abort();
  }
  wake(delay=0):void {if(!this.active || this.running)return;clearTimeout(this.timer);this.timer=setTimeout(()=>void this.process(),delay);this.timer.unref();}

  private async process():Promise<void> {
    if(!this.active || this.running) return;
    this.running=true;let nextDelay=1000,jobId:string|undefined,dispatchSettings:string|undefined;
    try {
      const settings=this.settings();
      for(const row of this.db.prepare("SELECT id FROM context_scopes ORDER BY id").all()) {
        const id=String(row.id);this.enqueue(id,"organize");this.enqueue(id,"synthesize");
      }
      if(!this.compress || !settings.modelId || !this.providerReady()) {nextDelay=60000;return;}
      const service=this.db.prepare("SELECT state,retry_at AS retryAt FROM context_library_service WHERE id=1").get();
      if(service && (service.retryAt===null || Number(service.retryAt)>Date.now())) {nextDelay=service.retryAt===null ? 60000 : Math.max(1000,Math.min(60000,Number(service.retryAt)-Date.now()));return;}
      const job=this.db.prepare("SELECT id,scope_id AS scopeId,kind,snapshot,attempts FROM context_library_jobs WHERE status='pending' ORDER BY rowid LIMIT 1").get();
      if(!job) {nextDelay=5000;return;}
      jobId=String(job.id);
      this.processingScopeId=String(job.scopeId);
      this.db.prepare("UPDATE context_library_jobs SET status='processing',attempts=attempts+1,error=NULL WHERE id=? AND status='pending'").run(jobId);
      const snapshot=JSON.parse(String(job.snapshot)) as {xml:string;beforeBytes:number;scopeRevision:number};
      const prompt=job.kind==="organize" ? organizationPrompt(settings.organizePrompt) : synthesisPrompt(settings.synthesisPrompt);
      this.controller=new AbortController();const signal=AbortSignal.any([this.controller.signal,AbortSignal.timeout(60000)]);
      dispatchSettings=JSON.stringify(settings);
      const response=await abortable(this.compress(settings.modelId,prompt,snapshot.xml,signal,{taskId:jobId,stream:settings.stream,privateTexts:[snapshot.xml],maxOutputTokens:2048}),signal);
      if(!this.active || signal.aborted) throw new Error("INTERRUPTED");
      if(typeof response!=="string" || Buffer.byteLength(response)>24000) throw new Error("INVALID_CONTEXT_PLAN");
      let parsed:unknown;try{parsed=JSON.parse(response);}catch{throw new Error("INVALID_CONTEXT_PLAN");}
      commitContextLibraryPlan(this.db,jobId,parsed,{beforeBytes:snapshot.beforeBytes,outputBytes:Buffer.byteLength(response),
        measure:(_db,scopeId)=>this.measureXmlBytes(this.scopeEntries(scopeId))});
      this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();nextDelay=0;
    } catch(error) {
      if(!this.active)return;
      if(jobId) {
        if(dispatchSettings!==undefined && dispatchSettings!==JSON.stringify(this.settings())) {
          this.db.prepare("UPDATE context_library_jobs SET status='pending',error='CONFIG_CHANGED' WHERE id=? AND status='processing'").run(jobId);
          nextDelay=0;return;
        }
        {
          const diagnostic=compressionFailureDiagnostic(error);
          const known=new Set(["CONTEXT_VERSION_CONFLICT","CONTEXT_SOURCE_CHANGED","CONTEXT_JOB_CHANGED","INVALID_CONTEXT_PLAN","COMPRESSION_TIMEOUT","INTERRUPTED","CONTEXT_INPUT_TOO_LARGE"]);
          const message=error instanceof Error ? error.message : "";
          const category=diagnostic?.category ?? (known.has(message) ? message : "CONTEXT_FAILED");
          const status=diagnostic?.status;
          const denied=status===403 && [diagnostic?.code,diagnostic?.type].some(value=>value && ["permission_denied","insufficient_permissions","authentication_error","invalid_api_key","insufficient_quota"].includes(value.toLowerCase()));
          const permanentService=status===401 || denied || status===404;
          const transient=message==="COMPRESSION_TIMEOUT" || !!diagnostic && (status===429 || (status!==undefined && status>=500) || ["TIMEOUT","NETWORK_ERROR","DNS_ERROR","CONNECTION_REFUSED","CONNECTION_INTERRUPTED","CONNECTION_FAILED","TLS_ERROR","STREAM_INCOMPLETE"].includes(diagnostic.category));
          if(permanentService || transient) {
            const prior=this.db.prepare("SELECT failures FROM context_library_service WHERE id=1").get();
            const failures=Number(prior?.failures ?? 0)+1;
            const state=permanentService ? (status===404 ? "config_error" : "auth_failed") : failures>=6 ? "recovery_paused" : status===429 ? "rate_limited" : "unavailable";
            const retryAt=permanentService || failures>=6 ? null : Date.now()+Math.max(diagnostic?.retryAfterMs ?? 0,Math.min(300000,5000*2**Math.min(failures-1,6)));
            this.db.prepare(`INSERT INTO context_library_service(id,state,category,failures,retry_at,updated_at) VALUES(1,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET state=excluded.state,category=excluded.category,failures=excluded.failures,retry_at=excluded.retry_at,updated_at=excluded.updated_at`)
              .run(state,category,failures,retryAt,new Date().toISOString());
            this.db.prepare("UPDATE context_library_jobs SET status='pending',error=? WHERE id=? AND status='processing'").run(category,jobId);
            nextDelay=retryAt===null ? 60000 : Math.max(1000,Math.min(60000,retryAt-Date.now()));
          } else {
            this.db.prepare(`INSERT INTO context_library_job_failures(job_id,failures) VALUES(?,1)
              ON CONFLICT(job_id) DO UPDATE SET failures=failures+1`).run(jobId);
            const failures=Number(this.db.prepare("SELECT failures FROM context_library_job_failures WHERE job_id=?").get(jobId)?.failures ?? 1);
            if(failures<3 && !["CONTEXT_VERSION_CONFLICT","CONTEXT_SOURCE_CHANGED","CONTEXT_JOB_CHANGED","CONTEXT_INPUT_TOO_LARGE"].includes(category)) {
              this.db.prepare("UPDATE context_library_jobs SET status='pending',error=? WHERE id=? AND status='processing'").run(category,jobId);
              nextDelay=1000*2**Math.max(0,failures-1);
            } else this.db.prepare("UPDATE context_library_jobs SET status='failed',error=?,finished_at=? WHERE id=? AND status='processing'")
              .run(category,new Date().toISOString(),jobId);
          }
        }
      }
    } finally {this.controller=undefined;this.processingScopeId=undefined;this.running=false;this.wake(nextDelay);}
  }
}
