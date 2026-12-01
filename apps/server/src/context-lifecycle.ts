import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { compressionFailureDiagnostic, ModelError, validatedCompressionModel } from "./model.js";
import type { ModelDiagnostic } from "./model-diagnostics.js";
import { logger } from "./logger.js";
import { serializeContextXml } from "./context-xml.js";
import { compressionPrompt } from "./context-compression-prompt.js";

export const CONTEXT_SCHEMA = 13;
export const supportedContextSchema = (version: number) => [11,12,CONTEXT_SCHEMA].includes(version);
export const DEFAULT_CHANNEL_CAPACITY = 50;
export type ChannelContextContract = { channelId: string; capacity: number };
export type CompressionPlanning = { minRecords:number; minBytes:number; maxWaitMs:number; maxRecords:number; maxInputBytes:number; maxGapMs:number };
export type CompressionSettings = { modelId: string; prompt: string; threshold: number; maxLevel: number; stream: boolean; planning:CompressionPlanning };
const defaultPlanning:CompressionPlanning = {minRecords:4,minBytes:256,maxWaitMs:900_000,maxRecords:50,maxInputBytes:64_000,maxGapMs:1_800_000};
const defaults: CompressionSettings = { modelId: "", prompt: "", threshold: 4, maxLevel: 4, stream: false, planning:defaultPlanning };
const settingsKey = "context.compression.v1";
const maxAttempts = 3;
const inputBudget = 256_000;
const maxSplitDepth = 8;
type Job = { id: string; conversationId: string; level: number; refs: string; attempts: number; depth: number };
type CompressionRow = { content:string; sourceBytes:number; channel:string; conversationType:string|null; role?:string; status?:string; sender?:string; name?:string; nameSource?:"current"; currentName?:string; messageId?:string; persons?:Record<string,string>; refSources?:Record<string,string>; firstAt:string; lastAt:string; firstSequence:number; lastSequence:number };
const jobFields = "id,conversation_id AS conversationId,level,refs,attempts,depth";
export type ContextRecord = {
  id: string; sequence: number; conversationId: string; channelId: string; starcoreId: string;
  role: "user" | "assistant"; status: string; content: string; createdAt: string;
  senderKey: string | null; accountKey: string | null; spaceKey: string | null;
  identityId: string | null; personId: string | null; spaceId: string | null;
  conversationType: string | null; admittedStatus: string; observedName?:string|null; currentName?:string|null; safeContent?:string;
};
export type ContextBlock = {
  id: string; conversationId: string; level: number; content: string; firstAt: string; lastAt: string;
  firstSequence: number; lastSequence: number; createdAt: string; modelId: string; active: number; channelId?: string; conversationType?: string; groupname?:string; persons?:Record<string,string>;
};
export type ContextGrant = { id:string; sourceId:string; targetId:string; createdAt:string; revokedAt:string|null };
type ContextSource = {id:string;channelId:string;conversationType:string|null};
const grantFields = "id,source_id AS sourceId,target_id AS targetId,created_at AS createdAt,revoked_at AS revokedAt";
type QQAudience = { accountKey: string; conversationType: string; spaceKey: string | null };
type Compressor = (modelId: string, instructions: string, input: string, signal: AbortSignal, context?: {taskId:string;stream?:boolean;privateTexts?:string[];maxOutputTokens?:number;dispatchTracked?:boolean;onDispatch?:()=>void}) => Promise<string>;

function serviceFailure(d:ModelDiagnostic|undefined,error:unknown): {state:string;category:string;delay?:number} | undefined {
  if (!d || d.category==="CONTEXT_TOO_LARGE" || (error instanceof ModelError && error.code==="CONTEXT_TOO_LARGE")) return undefined;
  if (d.status===401) return {state:"auth_failed",category:"AUTH_FAILED"};
  if (d.status===403 && [d.code,d.type].some(value=>value && ["permission_denied","insufficient_permissions","authentication_error","invalid_api_key","insufficient_quota"].includes(value.toLowerCase()))) return {state:"auth_failed",category:"PERMISSION_DENIED"};
  if (d.status===404) return {state:"config_error",category:"MODEL_OR_ENDPOINT_NOT_FOUND"};
  if (d.status===429) return {state:"rate_limited",category:"RATE_LIMITED",delay:d.retryAfterMs};
  const codeCategory=error instanceof ModelError ? error.code : d.category;
  if ((d.status!==undefined && d.status>=500) || ["TIMEOUT","NETWORK_ERROR","DNS_ERROR","CONNECTION_REFUSED","CONNECTION_INTERRUPTED","CONNECTION_FAILED","TLS_ERROR","STREAM_INCOMPLETE"].includes(codeCategory)) return {state:"unavailable",category:codeCategory};
  return undefined;
}

const eligible = `((c.channel_id='web' AND c.scope_id='web:default' AND p.channel_id='web-chat' AND p.provenance_kind='web_local'
  AND (m.role='user' OR m.status='complete'))
  OR (c.channel_id='qq-bot' AND c.scope_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
    AND p.account_key IS NOT NULL AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL)
    OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))))`;
const recordSelect = `SELECT m.id,m.sequence,m.conversation_id AS conversationId,c.channel_id AS channelId,c.starcore_id AS starcoreId,
  m.role,m.status,m.content,m.created_at AS createdAt,p.sender_key AS senderKey,p.account_key AS accountKey,p.space_key AS spaceKey,
  p.identity_id AS identityId,i.person_id AS personId,p.space_id AS spaceId,p.conversation_type AS conversationType,a.admitted_status AS admittedStatus,
  (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
  (SELECT coalesce(mem.display_name, ident.display_name) FROM identities ident
    LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
    LEFT JOIN spaces s ON s.id=ident.scope_space_id
    WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key
      AND ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
        OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
  FROM context_records a JOIN messages m ON m.id=a.message_id AND m.conversation_id=a.conversation_id JOIN conversations c ON c.id=m.conversation_id
  JOIN message_provenance p ON p.message_id=m.id LEFT JOIN identities i ON i.id=p.identity_id`;
const blockSelect = `SELECT id,conversation_id AS conversationId,level,content,first_at AS firstAt,last_at AS lastAt,
  first_sequence AS firstSequence,last_sequence AS lastSequence,created_at AS createdAt,model_id AS modelId,active FROM context_blocks`;

export function migrateContextLifecycle(db: DatabaseSync): void {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) === 11) migrateContextWindow(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    // Additive side table keeps scheduling codes and schema-13 job data unchanged.
    db.exec(`CREATE TABLE IF NOT EXISTS context_job_diagnostics (
      job_id TEXT PRIMARY KEY REFERENCES context_jobs(id) ON DELETE CASCADE,
      diagnostic TEXT NOT NULL CHECK(json_valid(diagnostic))
    );
    CREATE TABLE IF NOT EXISTS context_job_metrics (
      job_id TEXT PRIMARY KEY REFERENCES context_jobs(id) ON DELETE CASCADE,
      xml_input_bytes INTEGER NOT NULL,request_bytes INTEGER NOT NULL,output_budget_tokens INTEGER NOT NULL,
      context_before_bytes INTEGER,context_after_bytes INTEGER
    );
    CREATE TABLE IF NOT EXISTS context_compression_service (
      id INTEGER PRIMARY KEY CHECK(id=1),state TEXT NOT NULL,category TEXT NOT NULL,
      failures INTEGER NOT NULL,retry_at INTEGER,updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_record_timing (
      message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,admitted_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_archived_records (
      message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,archived_at TEXT NOT NULL,reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_job_links (
      job_id TEXT NOT NULL REFERENCES context_jobs(id) ON DELETE CASCADE,
      prior_id TEXT NOT NULL REFERENCES context_jobs(id) ON DELETE CASCADE,PRIMARY KEY(job_id,prior_id)
    );
    CREATE TABLE IF NOT EXISTS context_job_failures (
      job_id TEXT PRIMARY KEY REFERENCES context_jobs(id) ON DELETE CASCADE,task_failures INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_message_names (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_person_refs (
      block_id TEXT NOT NULL REFERENCES context_blocks(id) ON DELETE CASCADE,
      ref TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      PRIMARY KEY(block_id,ref)
    );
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
    if (version === CONTEXT_SCHEMA) { db.exec("COMMIT"); return; }
    if (version !== 12) throw new Error("UNSUPPORTED_SCHEMA");
    db.exec(`
      DROP INDEX context_one_job;
      ALTER TABLE context_jobs ADD COLUMN parent_id TEXT REFERENCES context_jobs(id) ON DELETE SET NULL;
      ALTER TABLE context_jobs ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE context_jobs ADD COLUMN resolution TEXT;
      CREATE TABLE context_grants(
        id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
        created_at TEXT NOT NULL, revoked_at TEXT
      );
      CREATE UNIQUE INDEX context_grants_active ON context_grants(target_id,source_id) WHERE revoked_at IS NULL;
      CREATE TRIGGER context_grants_conversation_removed AFTER DELETE ON conversations
      BEGIN
        UPDATE context_grants SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE revoked_at IS NULL AND (source_id=OLD.id OR target_id=OLD.id);
      END;
      PRAGMA user_version=13; COMMIT;
    `);
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function migrateContextWindow(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version === 12 || version === CONTEXT_SCHEMA) { db.exec("COMMIT"); return; }
    if (version !== 11) throw new Error("UNSUPPORTED_SCHEMA");
    db.exec(`
      CREATE TABLE IF NOT EXISTS context_records(
        ordinal INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, admitted_status TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
      );
      CREATE INDEX IF NOT EXISTS context_records_active ON context_records(conversation_id,active,ordinal);
      CREATE TABLE IF NOT EXISTS context_bootstrap(id INTEGER PRIMARY KEY CHECK(id=1),through_sequence INTEGER NOT NULL);
      INSERT OR IGNORE INTO context_bootstrap SELECT 1,coalesce(max(sequence),0) FROM messages;
      CREATE TABLE IF NOT EXISTS context_jobs(
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        level INTEGER NOT NULL CHECK(level>=0), refs TEXT NOT NULL CHECK(json_valid(refs)),
        status TEXT NOT NULL CHECK(status IN ('pending','processing','done','omitted','failed')),
        attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, finished_at TEXT, model_id TEXT, input_bytes INTEGER, output_bytes INTEGER, error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS context_one_job ON context_jobs(conversation_id,level)
        WHERE status IN ('pending','processing','failed');
      CREATE INDEX IF NOT EXISTS context_jobs_by_scope ON context_jobs(conversation_id,status);
      CREATE TABLE IF NOT EXISTS context_blocks(
        id TEXT PRIMARY KEY REFERENCES context_jobs(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, level INTEGER NOT NULL CHECK(level>0),
        content TEXT NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL, first_sequence INTEGER NOT NULL, last_sequence INTEGER NOT NULL,
        created_at TEXT NOT NULL, model_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
        retired_by TEXT REFERENCES context_jobs(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS context_blocks_active ON context_blocks(conversation_id,active,level,first_sequence);
    `);
    // Bootstrap only the bounded recent records. Historical summaries never set a boundary.
    db.exec(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
      SELECT id,conversation_id,status FROM (
        SELECT m.id,m.conversation_id,m.status,m.sequence,row_number() OVER(PARTITION BY m.conversation_id ORDER BY m.sequence DESC) AS position
        FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id WHERE ${eligible}
      ) WHERE position<=${DEFAULT_CHANNEL_CAPACITY} ORDER BY sequence;
      PRAGMA user_version=12; COMMIT;`);
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** Called in the same transaction as the trusted writer. Consumed references prevent re-admission. */
export function admitContextRecords(db: DatabaseSync, conversationId: string, requestId: string): void {
  db.prepare(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
    SELECT m.id,m.conversation_id,m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND m.request_id=? AND ${eligible}
    AND m.sequence>(SELECT through_sequence FROM context_bootstrap WHERE id=1) ORDER BY m.sequence`).run(conversationId, requestId);
  db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
    SELECT a.message_id,? FROM context_records a JOIN messages m ON m.id=a.message_id WHERE a.conversation_id=? AND m.request_id=?`).run(Date.now(),conversationId,requestId);
}

export function contextAlias(conversationId: string, sender: string): string {
  return `成员-${createHash("sha256").update(JSON.stringify([conversationId,sender])).digest("hex").slice(0,16)}`;
}

export class ContextLifecycle {
  private active = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private processingConversationId?: string;
  private recoveryNeeded = false;
  private readonly capacities = new Map<string, number>();

  constructor(private readonly db: DatabaseSync, private readonly compress?: Compressor, private readonly providerReady = () => true) {}

  registerChannel(contract: ChannelContextContract): void {
    if (!contract.channelId || !Number.isInteger(contract.capacity) || contract.capacity < 2 || contract.capacity > 200) throw new Error("INVALID_INPUT");
    this.capacities.set(contract.channelId, contract.capacity);
    this.wake();
  }
  capacity(channelId: string): number { return this.capacities.get(channelId) ?? DEFAULT_CHANNEL_CAPACITY; }

  private contextSource(id: string): ContextSource | undefined {
    return this.db.prepare(`SELECT c.id,c.channel_id AS channelId,
       (SELECT p.conversation_type FROM messages m JOIN message_provenance p ON p.message_id=m.id
        WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provenance_kind='trusted_channel' LIMIT 1) AS conversationType
      FROM conversations c WHERE c.id=? AND
      ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))`).get(id) as ContextSource | undefined;
  }
  /** Names are optional, untrusted observations linked to the same verified QQ scope. */
  groupName(conversationId:string):string | undefined {
    const row=this.db.prepare(`SELECT s.display_name AS name,p.account_key AS accountKey,p.space_key AS spaceKey
      FROM messages m JOIN message_provenance p ON p.message_id=m.id
      JOIN spaces s ON s.provider_id='qq' AND s.account_id=p.account_key AND s.space_type='group' AND s.external_id=p.space_key
      WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
        AND p.conversation_type='group' AND s.display_name IS NOT NULL LIMIT 1`).get(conversationId);
    if (typeof row?.name!=="string" || !row.name.trim()) return undefined;
    const senders=this.db.prepare(`SELECT DISTINCT p.sender_key AS sender FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
      AND p.sender_key IS NOT NULL LIMIT 10001`).all(conversationId);
    if (senders.length>10000) return undefined;
    return redactContextText(row.name,[typeof row.accountKey==="string"?row.accountKey:null,typeof row.spaceKey==="string"?row.spaceKey:null,
      ...senders.map(item=>typeof item.sender==="string"?item.sender:null)]);
  }
  grants(): ContextGrant[] {
    return this.db.prepare(`SELECT ${grantFields} FROM context_grants ORDER BY rowid DESC`).all() as unknown as ContextGrant[];
  }
  grant(sourceId: string, targetId: string): ContextGrant {
    const source=this.contextSource(sourceId), target=this.contextSource(targetId);
    if (!source || !target || source.channelId===target.channelId) throw new Error("INVALID_INPUT");
    const existing=this.db.prepare(`SELECT ${grantFields} FROM context_grants WHERE source_id=? AND target_id=? AND revoked_at IS NULL`).get(sourceId,targetId);
    if (existing) throw new Error("GRANT_EXISTS");
    const result={id:randomUUID(),sourceId,targetId,createdAt:new Date().toISOString(),revokedAt:null};
    this.db.prepare("INSERT INTO context_grants(id,source_id,target_id,created_at) VALUES(?,?,?,?)").run(result.id,sourceId,targetId,result.createdAt);
    return result;
  }
  revokeGrant(id: string): void {
    if (!this.db.prepare("UPDATE context_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(new Date().toISOString(),id).changes) throw new Error("NOT_FOUND");
  }
  authorizedSources(targetId: string): (ContextSource & {grant?:ContextGrant})[] {
    const target=this.contextSource(targetId);
    if (!target) return [];
    const policy=new ContextAccessPolicy();
    const grants=this.db.prepare(`SELECT ${grantFields} FROM context_grants WHERE target_id=? AND revoked_at IS NULL ORDER BY rowid`).all(targetId) as unknown as ContextGrant[];
    const allowed:(ContextSource & {grant?:ContextGrant})[]=[target];
    for (const grant of grants) {
      const source=this.contextSource(grant.sourceId);
      if (source && policy.evaluateContextRead(target,source,grant)) allowed.push({...source,grant});
    }
    return allowed;
  }
  assertGrants(targetId:string, grantIds:string[]):void {
    if (!grantIds.length) return;
    const allowed=new Set(this.authorizedSources(targetId).map(source=>source.grant?.id));
    if (grantIds.some(id=>!allowed.has(id))) throw new Error("CONTEXT_GRANT_REVOKED");
  }
  excludedCounts(conversationIds:string[]) {
    const ids=JSON.stringify(conversationIds);
    const short=Number(this.db.prepare(`SELECT count(*) AS n FROM context_records a JOIN messages m ON m.id=a.message_id AND m.conversation_id=a.conversation_id
      JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
      WHERE a.active=1 AND ${eligible} AND a.conversation_id NOT IN (SELECT value FROM json_each(?))`).get(ids)?.n);
    const long=Number(this.db.prepare(`SELECT count(*) AS n FROM context_blocks WHERE active=1 AND conversation_id NOT IN (SELECT value FROM json_each(?))`).get(ids)?.n);
    return {short,long};
  }

  settings(): CompressionSettings {
    const row = this.db.prepare("SELECT value FROM agent_settings WHERE key=?").get(settingsKey);
    const settings = row ? JSON.parse(String(row.value)) as CompressionSettings : defaults;
    return { ...settings, stream:settings.stream === true, planning:{...defaultPlanning,...settings.planning}, maxLevel:Math.min(4,settings.maxLevel) };
  }
  configure(input: unknown): CompressionSettings {
    const value = input as CompressionSettings;
    if (!value || typeof value !== "object" || Object.keys(value).some(key=>!["maxLevel","modelId","prompt","stream","threshold","planning"].includes(key))
      || typeof value.modelId !== "string" || value.modelId.length > 256 || /[\x00-\x1f\x7f]/.test(value.modelId)
      || typeof value.prompt !== "string" || Buffer.byteLength(value.prompt) > 8_000
      || (value.stream !== undefined && typeof value.stream !== "boolean")
      || (value.planning !== undefined && (!value.planning || typeof value.planning!=="object" || Array.isArray(value.planning)
        || Object.keys(value.planning).sort().join(",")!=="maxGapMs,maxInputBytes,maxRecords,maxWaitMs,minBytes,minRecords"
        || !Number.isInteger(value.planning.minRecords) || value.planning.minRecords<2 || value.planning.minRecords>50
        || !Number.isInteger(value.planning.minBytes) || value.planning.minBytes<0 || value.planning.minBytes>64_000
        || !Number.isInteger(value.planning.maxWaitMs) || value.planning.maxWaitMs<1000 || value.planning.maxWaitMs>86_400_000
        || !Number.isInteger(value.planning.maxRecords) || value.planning.maxRecords<value.planning.minRecords || value.planning.maxRecords>200
        || !Number.isInteger(value.planning.maxInputBytes) || value.planning.maxInputBytes<4096 || value.planning.maxInputBytes>200_000
        || !Number.isInteger(value.planning.maxGapMs) || value.planning.maxGapMs<1000 || value.planning.maxGapMs>604_800_000))
      || !Number.isInteger(value.threshold) || value.threshold < 2 || value.threshold > 32
      || !Number.isInteger(value.maxLevel) || value.maxLevel < 1 || value.maxLevel > 4) throw new Error("INVALID_INPUT");
    const prior=this.settings();
    const settings = { ...value, modelId: value.modelId.trim(), prompt: value.prompt.trim(), stream:value.stream ?? prior.stream, planning:value.planning ?? prior.planning };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO agent_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(settingsKey, JSON.stringify(settings));
      this.db.prepare("DELETE FROM context_compression_service WHERE id=1").run();
      this.db.prepare("UPDATE context_jobs SET available_at=0 WHERE status='pending' AND error IN ('PROVIDER_UNAVAILABLE','RATE_LIMITED','PROVIDER_REJECTED')").run();
      if (settings.modelId) this.db.prepare(`UPDATE context_jobs SET status='pending',attempts=0,available_at=0,error=NULL,finished_at=NULL,resolution=NULL
        WHERE status='failed' AND resolution='permanent' AND error IN ('COMPRESSION_FAILED','COMPRESSION_TIMEOUT','PROVIDER_REJECTED','NOT_CONFIGURED','INVALID_RESPONSE','INVALID_COMPRESSION','INVALID_COMPRESSION_FORMAT','COMPRESSION_OUTPUT_TOO_LARGE')`).run();
      this.db.prepare("DELETE FROM context_job_failures WHERE job_id IN (SELECT id FROM context_jobs WHERE status='pending' AND attempts=0)").run();
      this.db.exec("COMMIT");
    } catch(error) { this.db.exec("ROLLBACK"); throw error; }
    this.wake();
    return settings;
  }

  serviceStatus() {
    const settings=this.settings();
    if (!settings.modelId || !this.compress || !this.providerReady()) return {state:"not_configured" as const,category:!settings.modelId ? "MODEL_NOT_CONFIGURED" : "PROVIDER_UNAVAILABLE",retryAt:null};
    const row=this.db.prepare("SELECT state,category,failures,retry_at AS retryAt FROM context_compression_service WHERE id=1").get();
    if (!row) return {state:"ready" as const,category:null,retryAt:null};
    const at=typeof row.retryAt==="number" ? row.retryAt : null;
    return {state:at!==null && at<=Date.now() ? "waiting_recovery" : String(row.state),category:String(row.category),retryAt:at};
  }

  resumeService():void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM context_compression_service WHERE id=1").run();
      this.db.prepare("UPDATE context_jobs SET available_at=0 WHERE status='pending' AND error IN ('PROVIDER_UNAVAILABLE','RATE_LIMITED','PROVIDER_REJECTED')").run();
      this.db.exec("COMMIT");
    } catch(error) { this.db.exec("ROLLBACK");throw error; }
    this.wake();
  }

  records(conversationId: string, before?: number): ContextRecord[] {
    const records=this.db.prepare(`${recordSelect} WHERE a.conversation_id=? AND a.active=1 AND (? IS NULL OR m.sequence<?) AND ${eligible}
      ORDER BY m.sequence`).all(conversationId, before ?? null, before ?? null) as unknown as ContextRecord[];
    const secrets=this.sourceSecrets(conversationId);
    return records.map(record=>({...record,
      safeContent:this.safeSourceText(record.content,secrets),
      observedName:record.observedName ? this.safeSourceText(record.observedName,secrets) : null,
      currentName:record.currentName ? this.safeSourceText(record.currentName,secrets) : null}));
  }

  private sourceSecrets(conversationId:string): (string|null)[] {
    const rows=this.db.prepare(`SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey
      FROM message_provenance p JOIN messages m ON m.id=p.message_id WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`).all(conversationId);
    return rows.flatMap(row=>[row.accountKey,row.spaceKey,row.senderKey].map(value=>typeof value==="string" ? value : null));
  }

  private safeSourceText(content:string, secrets:(string|null)[], persons?:Record<string,string>):string {
    if (persons) {
      let result="", offset=0;
      for (const match of content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
        if (!Object.hasOwn(persons,match[1]!)) continue;
        result+=this.safeSourceText(content.slice(offset,match.index),secrets)+match[0];
        offset=match.index!+match[0].length;
      }
      return result+this.safeSourceText(content.slice(offset),secrets);
    }
    // Older summaries occasionally embedded a raw platform key after the member prefix.
    for (const secret of [...new Set(secrets.filter((value):value is string=>!!value))].sort((a,b)=>b.length-a.length)) {
      const escaped=secret.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      content=content.replace(new RegExp(`成员-${escaped}(?![a-zA-Z0-9_-])`,"g"),"[已隐藏的成员]");
    }
    return redactContextText(content,secrets);
  }

  private blockReferences(blockId:string, conversationId:string): {persons:Record<string,string>; sources:Record<string,string>} {
    const persons:Record<string,string> = Object.create(null), sources:Record<string,string> = Object.create(null);
    const select=this.db.prepare(`${recordSelect} WHERE a.message_id=? AND a.conversation_id=? AND ${eligible}`);
    const secrets=this.sourceSecrets(conversationId);
    for (const row of this.db.prepare("SELECT ref,message_id AS messageId FROM context_person_refs WHERE block_id=?").all(blockId)) {
      const ref=String(row.ref), messageId=String(row.messageId);
      const record=select.get(messageId,conversationId) as unknown as ContextRecord|undefined;
      if (!record?.senderKey || contextAlias(conversationId,record.senderKey)!==ref) continue;
      persons[ref]=record.currentName ? this.safeSourceText(record.currentName,secrets) : ref;
      sources[ref]=messageId;
    }
    return {persons,sources};
  }

  private renderBlock(block:ContextBlock): ContextBlock {
    const {persons}=this.blockReferences(block.id,block.conversationId);
    return {...block,content:this.safeSourceText(block.content,this.sourceSecrets(block.conversationId),persons),persons};
  }

  private displayBlock(block:ContextBlock): ContextBlock {
    const safe=this.renderBlock(block);
    return {...safe,content:safe.content.replace(/\[\[person:([^\]\[]+)\]\]/g,(text,ref:string)=>safe.persons && Object.hasOwn(safe.persons,ref) ? safe.persons[ref]! : text)};
  }

  clearConversation(conversationId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.contextSource(conversationId)) throw new Error("NOT_FOUND");
      // Keep admission markers so existing messages cannot be admitted again.
      this.db.prepare("UPDATE context_records SET active=0 WHERE conversation_id=?").run(conversationId);
      this.db.prepare("DELETE FROM context_jobs WHERE conversation_id=?").run(conversationId);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (this.processingConversationId === conversationId) this.controller?.abort();
    this.wake();
  }

  version(conversationId: string): string {
    const short=this.db.prepare("SELECT count(*) AS count,coalesce(max(ordinal),0) AS latest,coalesce(sum(ordinal),0) AS total FROM context_records WHERE conversation_id=? AND active=1").get(conversationId);
    const long=this.db.prepare("SELECT id FROM context_blocks WHERE conversation_id=? AND active=1 ORDER BY id").all(conversationId);
    return JSON.stringify([short,long]);
  }

  blocks(conversationId: string, before?: number, audience?: QQAudience): ContextBlock[] {
    const blocks = this.db.prepare(`${blockSelect} WHERE conversation_id=? AND active=1 AND (? IS NULL OR last_sequence<?)
      ORDER BY first_sequence,id`).all(conversationId, before ?? null, before ?? null) as unknown as ContextBlock[];
    const source=this.contextSource(conversationId);
    return blocks.filter(block => this.validBlock(block.id, conversationId, audience)).map(block=>source
      ? {...this.renderBlock(block),channelId:source.channelId,...(source.conversationType ? {conversationType:source.conversationType} : {})} : this.renderBlock(block));
  }

  sources(id: string) {
    const job = this.db.prepare("SELECT level,conversation_id AS conversationId,refs FROM context_jobs WHERE id=?").get(id);
    if (!job) throw new Error("NOT_FOUND");
    const refs = JSON.parse(String(job.refs)) as string[];
    const level = Number(job.level);
    const blocks = this.db.prepare(`${blockSelect} WHERE id=? AND conversation_id=? AND level=?`);
    const records = this.db.prepare(`${recordSelect} WHERE a.message_id=? AND a.conversation_id=?`);
    return refs.map(ref => {
      if (level) {
        const block = blocks.get(ref,String(job.conversationId),level);
        return block ? { ...this.displayBlock(block as unknown as ContextBlock), kind:"block" } : { id:ref, kind:"missing" };
      }
      const record = records.get(ref,String(job.conversationId)) as unknown as ContextRecord | undefined;
      if (!record) return { id:ref, kind:"missing" };
      return { id:ref, kind:"record", sequence:record.sequence, createdAt:record.createdAt, role:record.role,
        status:record.status, sender:record.senderKey ? contextAlias(record.conversationId,record.senderKey) : null };
    });
  }

  private validBlock(id: string, conversationId: string, audience?: QQAudience): boolean {
    const matchAudience = audience ? "AND p.account_key=? AND p.conversation_type=? AND p.space_key IS ?" : "";
    const invalid = this.db.prepare(`WITH RECURSIVE chain(id,level,refs) AS (
      SELECT j.id,j.level,j.refs FROM context_jobs j WHERE j.id=? AND j.conversation_id=? AND j.status='done'
      UNION ALL SELECT j.id,j.level,j.refs FROM chain JOIN json_each(chain.refs) r JOIN context_jobs j ON j.id=r.value
        JOIN context_blocks b ON b.id=j.id AND b.conversation_id=j.conversation_id AND b.level=j.level+1
        WHERE chain.level>0 AND j.level=chain.level-1 AND j.conversation_id=? AND j.status='done'
    ) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM chain) OR EXISTS(
      SELECT 1 FROM chain JOIN json_each(chain.refs) r WHERE
      (chain.level>0 AND NOT EXISTS(SELECT 1 FROM chain child WHERE child.id=r.value AND child.level=chain.level-1)) OR
      (chain.level=0 AND NOT EXISTS(${recordSelect} WHERE a.message_id=r.value AND a.conversation_id=? AND ${eligible} ${matchAudience}))
    )`).get(id, conversationId, conversationId, conversationId,
      ...(audience ? [audience.accountKey,audience.conversationType,audience.spaceKey] : []));
    return !invalid;
  }

  overview(conversationId?: string) {
    const partitions = this.db.prepare(`SELECT c.id,c.title,c.channel_id AS channelId,c.starcore_id AS starcoreId,
        (SELECT p.account_key FROM messages m JOIN message_provenance p ON p.message_id=m.id
          WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL LIMIT 1) AS accountKey,
        (SELECT count(*) FROM context_records a JOIN messages m ON m.id=a.message_id JOIN message_provenance p ON p.message_id=m.id
          WHERE a.conversation_id=c.id AND a.active=1 AND ${eligible} AND NOT EXISTS(SELECT 1 FROM context_archived_records ar WHERE ar.message_id=a.message_id)) AS count,
        (SELECT count(*) FROM context_records a JOIN messages m ON m.id=a.message_id JOIN message_provenance p ON p.message_id=m.id
          JOIN context_archived_records ar ON ar.message_id=a.message_id WHERE a.conversation_id=c.id AND a.active=1 AND ${eligible}) AS archived
      FROM conversations c WHERE (c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id)
      ORDER BY c.channel_id,c.updated_at DESC,c.id`).all();
    const jobs = this.db.prepare(`SELECT id,conversation_id AS conversationId,level,refs,status,attempts,error,resolution,parent_id AS parentId,depth,
      model_id AS modelId,input_bytes AS inputBytes,output_bytes AS outputBytes,created_at AS createdAt,finished_at AS finishedAt,
      (SELECT diagnostic FROM context_job_diagnostics WHERE job_id=context_jobs.id) AS failureDiagnostic,
      (SELECT json_object('xmlInputBytes',xml_input_bytes,'requestBytes',request_bytes,'outputBudgetTokens',output_budget_tokens,
        'contextBeforeBytes',context_before_bytes,'contextAfterBytes',context_after_bytes) FROM context_job_metrics WHERE job_id=context_jobs.id) AS metrics,
      (SELECT json_group_array(prior_id) FROM context_job_links WHERE job_id=context_jobs.id) AS priorIds
      FROM context_jobs WHERE (? IS NULL OR conversation_id=?) ORDER BY rowid DESC LIMIT 200`).all(conversationId ?? null, conversationId ?? null);
    const settings = this.settings();
    const configured = !!this.compress && !!settings.modelId && this.providerReady();
    const metrics = this.db.prepare(`SELECT j.status,count(*) AS total,count(DISTINCT j.id) AS jobs
      FROM context_jobs j JOIN json_each(j.refs) r LEFT JOIN context_archived_records ar ON ar.message_id=r.value
      WHERE j.level=0 AND j.conversation_id IN(SELECT value FROM json_each(?)) AND ar.message_id IS NULL
      AND (j.status IN ('pending','processing') OR (j.status='failed' AND (j.resolution IS NULL OR j.resolution IN ('blocked','permanent'))))
      GROUP BY j.status`);
    const summary = (ids:string[],count:number,capacity:number) => {
      const work=metrics.all(JSON.stringify(ids));
      const records=(status:string)=>Number(work.find(row=>row.status===status)?.total ?? 0);
      const queued=records("pending"), compressing=records("processing"), blocked=records("failed");
      const buffered=queued+compressing+blocked ? Math.max(0,count-queued-compressing-blocked) : 0;
      const reason=(!queued && !compressing && count<capacity && !blocked) ? null
        : !settings.modelId ? "MODEL_NOT_CONFIGURED" : !configured ? "PROVIDER_UNAVAILABLE"
        : blocked ? "BLOCKED" : compressing ? "COMPRESSING" : queued ? "QUEUED" : "BACKLOG";
      const waiting=queued+compressing+blocked ? 0 : count;
      return {queued,compressing,blocked,buffered,waiting,reason};
    };
    const channels = [...new Set(partitions.map(item=>String(item.channelId)))].map(channelId=>{
      const members=partitions.filter(item=>item.channelId===channelId);
      const count=members.reduce((sum,item)=>sum+Number(item.count),0),capacity=this.capacity(channelId);
      return {channelId,capacity,count,archived:members.reduce((sum,item)=>sum+Number(item.archived),0),excess:Math.max(0,count-capacity),...summary(members.map(item=>String(item.id)),count,capacity)};
    });
    const topLevel = {level:settings.maxLevel,count:0,bytes:0,overThresholdPartitions:0};
    const topPartitions=new Map<string,number>();
    for (const block of this.db.prepare("SELECT id,conversation_id AS conversationId,length(CAST(content AS BLOB)) AS bytes FROM context_blocks WHERE active=1 AND level>=?").iterate(settings.maxLevel)) {
      const id=String(block.conversationId);
      if (!this.validBlock(String(block.id),id)) continue;
      topLevel.count++;topLevel.bytes+=Number(block.bytes);
      topPartitions.set(id,(topPartitions.get(id) ?? 0)+1);
    }
    topLevel.overThresholdPartitions=[...topPartitions.values()].filter(count=>count>=settings.threshold).length;
    return {
      settings, configured, channels, topLevel,service:this.serviceStatus(),
      partitions: partitions.map(item => {
        const work=summary([String(item.id)],Number(item.count),Number.POSITIVE_INFINITY);
        return { id:String(item.id), title:String(item.title), channelId:String(item.channelId), starcoreId:String(item.starcoreId), count:Number(item.count),archived:Number(item.archived),
          conversationType:this.contextSource(String(item.id))?.conversationType ?? null,
          botInstance:typeof item.accountKey === 'string' ? createHash('sha256').update('context-bot:').update(item.accountKey).digest('hex').slice(0,12) : null,
          ...work,status:work.compressing?"processing":work.queued?"pending":work.blocked?"failed":"active" };
      }),
      records: conversationId ? this.records(conversationId).map(({accountKey:_account, spaceKey:_space, senderKey, safeContent:_safeContent, ...record})=>({
        ...record, sender:senderKey ? contextAlias(record.conversationId,senderKey) : null,archived:!!this.db.prepare("SELECT 1 FROM context_archived_records WHERE message_id=?").get(record.id),
      })) : [],
      blocks: this.db.prepare(`${blockSelect} WHERE (? IS NULL OR conversation_id=?) AND (active=1 OR id IN (
        SELECT id FROM context_blocks WHERE active=0 AND (? IS NULL OR conversation_id=?) ORDER BY created_at DESC,id LIMIT 200
      )) ORDER BY active DESC,created_at DESC,id`).all(conversationId ?? null, conversationId ?? null, conversationId ?? null, conversationId ?? null)
        .map(block => {
          const id = String(block.id);
          const replacement = block.active ? undefined : this.db.prepare("SELECT j.id,j.status FROM context_blocks b JOIN context_jobs j ON j.id=b.retired_by WHERE b.id=?").get(id);
          return { ...this.displayBlock(block as unknown as ContextBlock), valid: this.validBlock(id, String(block.conversationId)), replacement };
        }),
      jobs: jobs.map(job => ({ ...job, refs: JSON.parse(String(job.refs)) as string[], failureDiagnostic:job.failureDiagnostic ? JSON.parse(String(job.failureDiagnostic)) : null,metrics:job.metrics ? JSON.parse(String(job.metrics)) : null,priorIds:job.priorIds ? JSON.parse(String(job.priorIds)) : [] })),
    };
  }

  retry(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare("UPDATE context_jobs SET status='pending',attempts=0,available_at=0,error=NULL,finished_at=NULL,resolution=NULL WHERE id=? AND status='failed' AND (resolution IS NULL OR resolution IN ('blocked','permanent'))").run(id);
      if (!result.changes) throw new Error("NOT_FOUND");
      this.db.prepare("DELETE FROM context_job_failures WHERE job_id=?").run(id);this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    this.wake();
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.recoveryNeeded = true;
    this.wake();
  }
  stop(): void {
    this.active = false;
    clearTimeout(this.timer);
    this.controller?.abort();
  }
  wake(delay = 0): void {
    if (!this.active || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.process(); }, delay);
    this.timer.unref();
  }

  private queue(conversationId: string, level: number, refs: string[], parent?: Job, depth = parent?.depth ?? 0): void {
    if (!refs.length) return;
    const id=randomUUID();
    this.db.prepare(`INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at,parent_id,depth)
      VALUES(?,?,?,?,'pending',?,?,?)`).run(id,conversationId,level,JSON.stringify(refs),new Date().toISOString(),parent?.id ?? null,depth);
    this.db.prepare(`INSERT OR IGNORE INTO context_job_links(job_id,prior_id)
      SELECT ?,j.id FROM context_jobs j WHERE j.conversation_id=? AND j.level=? AND j.id<>?
      AND (j.error IN ('BATCH_REPLANNED','SOURCE_INVALID','COMPRESSION_NO_GAIN'))
      AND EXISTS(SELECT 1 FROM json_each(j.refs) oldref JOIN json_each(?) newref ON oldref.value=newref.value)`).run(id,conversationId,level,id,JSON.stringify(refs));
  }

  private archive(refs:string[],reason:string):void {
    const insert=this.db.prepare(`INSERT OR IGNORE INTO context_archived_records(message_id,archived_at,reason)
      SELECT message_id,?,? FROM context_records WHERE message_id=? AND active=1`);
    const now=new Date().toISOString();for(const id of refs)insert.run(now,reason,id);
  }

  private replanFragments(settings:CompressionSettings):void {
    const rows=this.db.prepare(`SELECT j.id,j.conversation_id AS conversationId,j.level,j.refs,j.attempts,j.depth,j.parent_id AS parentId,c.channel_id AS channel
      FROM context_jobs j JOIN conversations c ON c.id=j.conversation_id WHERE j.level=0
      AND (j.status='pending' OR (j.status='failed' AND (j.resolution IS NULL OR j.resolution='permanent')
        AND coalesce(j.error,'') NOT IN ('COMPRESSION_NO_GAIN','COMPRESSION_INPUT_TOO_LARGE','SINGLE_SOURCE_TOO_LARGE','SPLIT_LIMIT')))`).all();
    for(const row of rows) {
      if ((JSON.parse(String(row.refs)) as string[]).length >= Math.min(settings.planning.minRecords,this.capacity(String(row.channel)))) continue;
      const job=row as unknown as Job;
      const valid=this.usableRefs(job);
      if (valid.length>=2 && valid.length===(JSON.parse(job.refs) as string[]).length
        && this.readJob(job).reduce((total,item)=>total+item.sourceBytes,0)>=settings.planning.minBytes) continue;
      this.resolveJob(job,"replanned","BATCH_REPLANNED");
      if (Number(row.depth)>0 || row.parentId) {
        const stillReserved=this.db.prepare(`SELECT 1 FROM context_jobs j JOIN json_each(j.refs) ref WHERE j.id<>? AND ref.value=?
          AND j.level=0 AND (j.status IN ('pending','processing') OR (j.status='failed' AND (j.resolution IS NULL OR j.resolution IN ('blocked','permanent')))) LIMIT 1`);
        this.archive(valid.filter(ref=>!stillReserved.get(job.id,ref)),"REPLANNED_FRAGMENT");
      }
    }
  }

  private usableRefs(job: Job): string[] {
    const refs = JSON.parse(job.refs) as string[];
    if (!job.level) {
      const valid = this.db.prepare(`SELECT 1 FROM context_records a JOIN messages m ON m.id=a.message_id
        JOIN conversations c ON c.id=a.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE a.conversation_id=? AND m.conversation_id=c.id AND a.message_id=? AND a.active=1 AND ${eligible}`);
      return refs.filter(ref=>valid.get(job.conversationId,ref));
    }
    const active = this.db.prepare("SELECT 1 FROM context_blocks WHERE conversation_id=? AND id=? AND level=? AND active=1");
    return refs.filter(ref=>active.get(job.conversationId,ref,job.level) && this.validBlock(ref,job.conversationId));
  }

  private resolveJob(job: Job, resolution: string, error: string): void {
    this.db.prepare("UPDATE context_jobs SET status='failed',resolution=?,error=?,finished_at=? WHERE id=?")
      .run(resolution,error,new Date().toISOString(),job.id);
  }

  private replanInvalid(job: Job): boolean {
    const refs = JSON.parse(job.refs) as string[], valid = new Set(this.usableRefs(job));
    if (valid.size === refs.length) return false;
    this.resolveJob(job,"replanned","SOURCE_INVALID");
    if (job.level===0) return true;
    let segment: string[] = [];
    for (const ref of refs) {
      if (valid.has(ref)) segment.push(ref);
      else { this.queue(job.conversationId,job.level,segment,job); segment=[]; }
    }
    this.queue(job.conversationId,job.level,segment,job);
    return true;
  }

  private restoreSources(id: string, conversationId: string, level: number): void {
    const job = this.db.prepare("SELECT refs FROM context_jobs WHERE id=? AND conversation_id=? AND level=? AND status='done'").get(id,conversationId,level-1);
    if (!job) return;
    if (level===1) {
      this.db.prepare(`UPDATE context_records SET active=1 WHERE conversation_id=? AND message_id IN (
        SELECT a.message_id FROM context_records a JOIN messages m ON m.id=a.message_id JOIN conversations c ON c.id=m.conversation_id
        JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND ${eligible}
        AND a.message_id IN (SELECT value FROM json_each(?)))`).run(conversationId,conversationId,String(job.refs));
      return;
    }
    for (const child of JSON.parse(String(job.refs)) as string[]) {
      const row = this.db.prepare("SELECT retired_by AS retiredBy FROM context_blocks WHERE id=? AND conversation_id=? AND level=?").get(child,conversationId,level-1);
      if (row && row.retiredBy!==id) continue;
      if (row && this.validBlock(child,conversationId)) this.db.prepare("UPDATE context_blocks SET active=1,retired_by=NULL WHERE id=?").run(child);
      else this.restoreSources(child,conversationId,level-1);
    }
  }

  private schedule(settings: CompressionSettings): void {
    this.db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
      SELECT message_id,? FROM context_records WHERE active=1`).run(Date.now());
    const activeBlocks = this.db.prepare("SELECT id,conversation_id AS conversationId,level FROM context_blocks WHERE active=1").all();
    for (const block of activeBlocks) {
      const id=String(block.id), conversationId=String(block.conversationId);
      if (this.validBlock(id,conversationId)) continue;
      this.db.prepare("UPDATE context_blocks SET active=0 WHERE id=?").run(id);
      this.restoreSources(id,conversationId,Number(block.level));
    }
    const outstanding = this.db.prepare(`SELECT ${jobFields} FROM context_jobs
      WHERE status IN ('pending','failed') AND (resolution IS NULL OR resolution IN ('blocked','permanent'))`).all() as unknown as Job[];
    for (const job of outstanding) this.replanInvalid(job);
    const reserved = new Set<string>();
    const busyChannels = new Set<string>();
    for (const job of this.db.prepare(`SELECT j.refs,j.level,j.status,c.channel_id AS channel FROM context_jobs j JOIN conversations c ON c.id=j.conversation_id
      WHERE j.status IN ('pending','processing','failed') AND (j.resolution IS NULL OR j.resolution IN ('blocked','permanent'))`).all()) {
      for (const ref of JSON.parse(String(job.refs)) as string[]) reserved.add(ref);
      if (!job.level && job.status!=="failed") busyChannels.add(String(job.channel));
    }
    const groups = this.db.prepare(`SELECT c.channel_id AS channel,count(*) AS count
      FROM context_records a JOIN messages m ON m.id=a.message_id JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id WHERE a.active=1 AND ${eligible}
      AND NOT EXISTS(SELECT 1 FROM context_archived_records ar WHERE ar.message_id=a.message_id) GROUP BY c.channel_id`).all();
    for (const group of groups) {
      const channel=String(group.channel),capacity=this.capacity(channel),count=Number(group.count),pressure=count>=capacity;
      const busy=busyChannels.has(channel);
      const candidates=this.db.prepare(`SELECT a.message_id AS id,a.conversation_id AS conversationId,m.created_at AS createdAt,
        length(CAST(m.content AS BLOB)) AS bytes,t.admitted_at AS admittedAt,ar.message_id IS NOT NULL AS archived
        FROM context_records a JOIN messages m ON m.id=a.message_id JOIN conversations c ON c.id=m.conversation_id
        JOIN message_provenance p ON p.message_id=m.id JOIN context_record_timing t ON t.message_id=a.message_id
        LEFT JOIN context_archived_records ar ON ar.message_id=a.message_id
        WHERE a.active=1 AND c.channel_id=? AND ${eligible} ORDER BY a.ordinal`).iterate(channel);
      type Candidate={id:string;conversationId:string;createdAt:string;bytes:number;admittedAt:number;archived:boolean};
      const segments:Candidate[][]=[],current=new Map<string,Candidate[]>();
      for (const row of candidates) {
        const id=String(row.id), conversationId=String(row.conversationId);
        if (reserved.has(id)) {current.delete(conversationId);continue;}
        let segment=current.get(conversationId);
        const createdAt=String(row.createdAt);
        if (segment?.length && Math.abs(Date.parse(createdAt)-Date.parse(segment.at(-1)!.createdAt))>settings.planning.maxGapMs) {current.delete(conversationId);segment=undefined;}
        if (!segment) {segment=[];segments.push(segment);current.set(conversationId,segment);}
        segment.push({id,conversationId,createdAt,bytes:Number(row.bytes),admittedAt:Number(row.admittedAt),archived:!!row.archived});
      }
      let remaining=capacity;
      for(const segment of segments) {
        if (!segment.some(item=>!item.archived)) continue;
        const windowItems=segment.filter(item=>!item.archived);
        const firstWindow=segment.findIndex(item=>!item.archived);
        // Bound any archived prefix while retaining the immediately adjacent records.
        const maxRecords=Math.min(settings.planning.maxRecords,capacity);
        const start=Math.max(0,firstWindow-maxRecords+1);
        let candidates=segment.slice(start,start+maxRecords);
        const minRecords=Math.min(settings.planning.minRecords,capacity);
        while (candidates.length>1) {
          const candidateJob:Job={id:"planning",conversationId:candidates[0]!.conversationId,level:0,refs:JSON.stringify(candidates.map(item=>item.id)),attempts:0,depth:0};
          const rows=this.readJob(candidateJob);
          const name=rows[0]?.conversationType==="group" ? this.groupName(candidateJob.conversationId) : undefined;
          if (Buffer.byteLength(this.batchXml(candidateJob,rows,name))<=settings.planning.maxInputBytes) break;
          candidates=candidates.slice(0,Math.ceil(candidates.length/2));
        }
        if (!candidates.some(item=>!item.archived)) candidates=[segment[firstWindow]!];
        const windows=candidates.filter(item=>!item.archived);
        const bytes=candidates.reduce((sum,item)=>sum+item.bytes,0);
        const ready=candidates.length>=minRecords || (candidates.length>=2 && bytes>=settings.planning.minBytes);
        let singleOversize=false;
        if (candidates.length===1 && windows.length) {
          const candidateJob:Job={id:"planning",conversationId:candidates[0]!.conversationId,level:0,refs:JSON.stringify([candidates[0]!.id]),attempts:0,depth:0};
          const rows=this.readJob(candidateJob), name=rows[0]?.conversationType==="group" ? this.groupName(candidateJob.conversationId) : undefined;
          const input=this.batchXml(candidateJob,rows,name), prompt=compressionPrompt(0,settings.prompt);
          const outputBudget=Math.max(256,Math.min(2048,Math.ceil(bytes/3)+128));
          singleOversize=Buffer.byteLength(JSON.stringify({model:settings.modelId,messages:[{role:"system",content:prompt},{role:"user",content:input}],stream:settings.stream,max_tokens:outputBudget}))>inputBudget;
        }
        if ((pressure && ready || singleOversize) && !busy && remaining>0 && windows.length) {
          this.queue(candidates[0]!.conversationId,0,candidates.map(item=>item.id));remaining-=windows.length;
        } else {
          const oldest=Math.min(...windowItems.map(item=>item.admittedAt));
          const overdue=Date.now()-oldest>=settings.planning.maxWaitMs;
          const severe=count>=capacity+Math.max(10,Math.floor(capacity/2));
          if (!ready && !singleOversize && (overdue || severe)) this.archive(windows.map(item=>item.id),overdue?"WAIT_EXPIRED":"CHANNEL_PRESSURE");
        }
      }
    }
    const groupsByLevel=this.db.prepare("SELECT DISTINCT conversation_id AS conversationId,level FROM context_blocks WHERE active=1 AND level<?").all(settings.maxLevel);
    for (const group of groupsByLevel) {
      const conversationId=String(group.conversationId), level=Number(group.level);
      const children=this.db.prepare("SELECT id FROM context_blocks WHERE conversation_id=? AND level=? AND active=1 ORDER BY first_sequence,id").all(conversationId,level);
      // Keep order and avoid repeatedly replacing descendants while a batch for this level is outstanding.
      const refs=children.map(child=>String(child.id)).filter(id=>!reserved.has(id) && this.validBlock(id,conversationId)).slice(0,settings.threshold);
      if (refs.length===settings.threshold) this.queue(conversationId,level,refs);
    }
  }

  private readJob(job: Job): CompressionRow[] {
    const ids = JSON.parse(job.refs) as string[];
    if (job.level === 0) {
      const select = this.db.prepare(`${recordSelect} WHERE a.conversation_id=? AND a.message_id=? AND a.active=1 AND ${eligible}`);
      const rows = ids.map(id => select.get(job.conversationId, id) as unknown as ContextRecord | undefined);
      if (rows.some(row => !row)) throw new Error("SOURCE_CHANGED");
      const secrets=this.sourceSecrets(job.conversationId);
      return rows.map(row => {
        const record = row!;
        const content = this.safeSourceText(record.content, secrets);
        const status = record.channelId==="web" && record.role==="user" ? "accepted" : record.status;
        const name=record.observedName || record.currentName;
        return { content, sourceBytes: Buffer.byteLength(record.content), role: record.role, status,
          channel: record.channelId, conversationType: record.conversationType,
          sender: record.senderKey ? contextAlias(record.conversationId, record.senderKey) : undefined,
          name:name ? this.safeSourceText(name,secrets) : undefined,
          nameSource:!record.observedName && record.currentName ? "current" as const : undefined,
          currentName:record.currentName ? this.safeSourceText(record.currentName,secrets) : undefined, messageId:record.id,
          firstAt: record.createdAt, lastAt: record.createdAt, firstSequence: record.sequence, lastSequence: record.sequence };
      });
    }
    const select = this.db.prepare(`${blockSelect} WHERE id=? AND conversation_id=? AND level=? AND active=1`);
    const source = this.contextSource(job.conversationId);
    if (!source) throw new Error("SOURCE_CHANGED");
    return ids.map(id => {
      const block = select.get(id, job.conversationId, job.level) as unknown as ContextBlock | undefined;
      if (!block || !this.validBlock(id, job.conversationId)) throw new Error("SOURCE_CHANGED");
      const {persons,sources}=this.blockReferences(block.id,job.conversationId);
      return { content: this.safeSourceText(block.content,this.sourceSecrets(job.conversationId),persons), persons, refSources:sources, sourceBytes: Buffer.byteLength(block.content), channel:source.channelId, conversationType:source.conversationType, firstAt: block.firstAt,
        lastAt: block.lastAt, firstSequence: block.firstSequence, lastSequence: block.lastSequence };
    });
  }

  private batchXml(job:Job,rows:CompressionRow[],groupname?:string):string {
    const refs=JSON.parse(job.refs) as string[];
    return serializeContextXml(job.level===0 ? rows.map(row=>({channelId:row.channel,conversationId:job.conversationId,
      conversationType:row.conversationType,groupname,role:row.role ?? "user",name:row.name,nameSource:row.nameSource,sender:row.sender,
      time:row.firstAt,status:row.channel==="qq-bot" && row.role==="assistant" ? (row.status==="complete" ? "delivered" : "unknown") : undefined,
      content:row.content,sequence:row.firstSequence})) : [],job.level>0 ? rows.map((row,index)=>({channelId:row.channel,conversationId:job.conversationId,
      conversationType:row.conversationType,groupname,level:job.level,firstAt:row.firstAt,firstSequence:row.firstSequence,id:refs[index]!,content:row.content,persons:row.persons})) : []);
  }

  private async process(): Promise<void> {
    if (!this.active || this.running) return;
    this.running = true;
    let job: Job | undefined;
    let started = 0;
    let requestContext: {taskId:string;stream:boolean;privateTexts:string[];maxOutputTokens:number;dispatchTracked?:boolean;onDispatch?:()=>void} | undefined;
    let attempted=false;
    let runSettings:CompressionSettings | undefined;
    let nextDelay = 1000;
    try {
      const settings = this.settings();
      runSettings=settings;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (this.recoveryNeeded) this.db.prepare(`UPDATE context_jobs SET status='pending',error='INTERRUPTED',available_at=0 WHERE status='processing'`).run();
        if (this.recoveryNeeded) this.replanFragments(settings);
        this.schedule(settings);
        const service=this.serviceStatus();
        if (service.state!=="ready" && service.state!=="waiting_recovery") nextDelay=service.retryAt===null ? 60_000 : Math.max(1000,Math.min(60_000,service.retryAt-Date.now()));
        if (this.compress && settings.modelId && this.providerReady() && (service.state==="ready" || service.state==="waiting_recovery")) {
          job = this.db.prepare(`SELECT ${jobFields} FROM context_jobs
            WHERE status='pending' AND available_at<=? ORDER BY rowid LIMIT 1`).get(Date.now()) as unknown as Job | undefined;
          if (job) this.db.prepare("UPDATE context_jobs SET status='processing',model_id=?,error=NULL WHERE id=?").run(settings.modelId, job.id);
        }
        this.db.exec("COMMIT");
        this.recoveryNeeded = false;
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      if (!job) return;
      started = Date.now();
      const rows = this.readJob(job);
      const inputBytes = rows.reduce((total, row) => total + row.sourceBytes, 0);
      const snapshot = JSON.stringify(rows);
      const groupname=rows[0]?.conversationType==="group" ? this.groupName(job.conversationId) : undefined;
      const input = this.batchXml(job,rows,groupname);
      this.db.prepare("UPDATE context_jobs SET input_bytes=? WHERE id=?").run(inputBytes, job.id);
      const prompt = compressionPrompt(job.level,settings.prompt);
      // This is a request budget, not a token estimate; providers decide actual token usage.
      const maxOutputTokens=Math.max(256,Math.min(2048,Math.ceil(inputBytes/3)+128));
      const requestBytes=Buffer.byteLength(JSON.stringify({model:settings.modelId,messages:[{role:"system",content:prompt},{role:"user",content:input}],stream:settings.stream,max_tokens:maxOutputTokens}));
      this.db.prepare(`INSERT INTO context_job_metrics(job_id,xml_input_bytes,request_bytes,output_budget_tokens,context_before_bytes,context_after_bytes)
        VALUES(?,?,?,?,NULL,NULL) ON CONFLICT(job_id) DO UPDATE SET xml_input_bytes=excluded.xml_input_bytes,request_bytes=excluded.request_bytes,
        output_budget_tokens=excluded.output_budget_tokens,context_before_bytes=NULL,context_after_bytes=NULL`).run(job.id,Buffer.byteLength(input),requestBytes,maxOutputTokens);
      if (requestBytes > inputBudget) throw new Error("COMPRESSION_INPUT_TOO_LARGE");
      this.controller = new AbortController();
      this.processingConversationId = job.conversationId;
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(60_000)]);
      const selected=job;
      const markAttempt=()=>{if(attempted)return;const updated=this.db.prepare("UPDATE context_jobs SET attempts=attempts+1 WHERE id=? AND status='processing' AND attempts=?").run(selected.id,selected.attempts);if(!updated.changes)throw new Error("SOURCE_CHANGED");attempted=true;};
      requestContext = {taskId:job.id,stream:settings.stream,maxOutputTokens,privateTexts:[...rows.flatMap(row=>[row.content,...(row.name ? [row.name] : []),...Object.values(row.persons ?? {})]),...(groupname ? [groupname] : [])],onDispatch:markAttempt};
      const pending=this.compress!(settings.modelId, prompt, input, signal, requestContext);
      if (!requestContext.dispatchTracked) markAttempt();
      const output = await abortable(pending, signal);
      if (!this.active) return;
      this.db.prepare("DELETE FROM context_compression_service WHERE id=1").run();
      const content = parseDecision(output);
      const allowed:Record<string,string> = Object.create(null), names:Record<string,string> = Object.create(null);
      for (const row of rows) {
        if (row.sender && row.messageId) { allowed[row.sender]=row.messageId; names[row.sender]=row.currentName || row.sender; }
        for (const [ref,source] of Object.entries(row.refSources ?? {})) if (row.content.includes(`[[person:${ref}]]`) && row.persons && Object.hasOwn(row.persons,ref)) {
          allowed[ref]=source; names[ref]=row.persons[ref]!;
        }
      }
      const used:Record<string,string> = Object.create(null);
      if (content !== null) {
        const marker=/\[\[person:([^\]\[]+)\]\]/g;
        for (const match of content.matchAll(marker)) {
          const ref=match[1]!;
          if (!Object.hasOwn(allowed,ref)) throw new Error("INVALID_PERSON_REFERENCE");
          used[ref]=allowed[ref]!;
        }
        if (content.replace(marker,"").includes("[[person:")) throw new Error("INVALID_PERSON_REFERENCE");
      }
      if (content!==null) {
        const summaryXml=serializeContextXml([],[{channelId:rows[0]!.channel,conversationId:job.conversationId,conversationType:rows[0]!.conversationType,
          groupname,level:job.level+1,firstAt:rows[0]!.firstAt,firstSequence:rows[0]!.firstSequence,id:job.id,
          content:this.safeSourceText(content,this.sourceSecrets(job.conversationId),names),persons:names}]);
        const otherShort=job.level===0 && this.db.prepare("SELECT 1 FROM context_records WHERE conversation_id=? AND active=1 AND message_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1").get(job.conversationId,job.refs);
        const before=Buffer.byteLength(input)-(otherShort ? Buffer.byteLength("<short-term></short-term>") : 0);
        const after=Buffer.byteLength(summaryXml);
        this.db.prepare("UPDATE context_job_metrics SET context_before_bytes=?,context_after_bytes=? WHERE job_id=?").run(before,after,job.id);
        this.db.prepare("UPDATE context_jobs SET output_bytes=? WHERE id=?").run(Buffer.byteLength(content),job.id);
        if (after>=before) throw new Error("COMPRESSION_NO_GAIN");
      } else {
        this.db.prepare("UPDATE context_job_metrics SET context_before_bytes=?,context_after_bytes=? WHERE job_id=?")
          .run(Buffer.byteLength(input),Buffer.byteLength("<context></context>"),job.id);
      }
      const now = new Date().toISOString();
      const completed = job;
      await this.commit(() => {
        if (!this.db.prepare("SELECT 1 FROM context_jobs WHERE id=? AND status='processing' AND attempts=?").get(completed.id,completed.attempts+(attempted?1:0))) throw new Error("SOURCE_CHANGED");
        const job = completed;
        if (JSON.stringify(this.readJob(job)) !== snapshot) throw new Error("SOURCE_CHANGED");
        if (content !== null) {
          const times = rows.flatMap(row => [row.firstAt,row.lastAt]).sort();
          this.db.prepare(`INSERT INTO context_blocks(id,conversation_id,level,content,first_at,last_at,first_sequence,last_sequence,created_at,model_id)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(job.id,job.conversationId,job.level+1,content,times[0]!,times.at(-1)!,
            Math.min(...rows.map(row=>row.firstSequence)),Math.max(...rows.map(row=>row.lastSequence)),now,settings.modelId);
          const insertRef=this.db.prepare("INSERT INTO context_person_refs(block_id,ref,message_id) VALUES(?,?,?)");
          for (const [ref,messageId] of Object.entries(used)) insertRef.run(job.id,ref,messageId);
        }
        if (job.level === 0) this.db.prepare("UPDATE context_records SET active=0 WHERE conversation_id=? AND message_id IN (SELECT value FROM json_each(?))").run(job.conversationId,job.refs);
        else this.db.prepare("UPDATE context_blocks SET active=0,retired_by=? WHERE conversation_id=? AND id IN (SELECT value FROM json_each(?))").run(job.id,job.conversationId,job.refs);
        this.db.prepare("UPDATE context_jobs SET status=?,finished_at=?,output_bytes=? WHERE id=? AND status='processing'")
          .run(content === null ? "omitted" : "done", now, Buffer.byteLength(content ?? ""), job.id);
        this.db.prepare("DELETE FROM context_job_diagnostics WHERE job_id=?").run(job.id);
      });
      nextDelay = 0;
    } catch (error) {
      if (this.active && job && this.db.prepare("SELECT 1 FROM context_jobs WHERE id=?").get(job.id)) {
        const message = error instanceof Error ? error.message : "";
        const providerStatus=(error as {diagnostic?:{status?:number}} | undefined)?.diagnostic?.status;
        const code = message==="TIMEOUT" ? "COMPRESSION_TIMEOUT" : message==="CONTEXT_TOO_LARGE" ? "COMPRESSION_INPUT_TOO_LARGE"
          : providerStatus && [401,404].includes(providerStatus) ? "PROVIDER_REJECTED" : message;
        const known = new Set(["SOURCE_CHANGED","COMPRESSION_INPUT_TOO_LARGE","INVALID_RESPONSE","STREAM_INCOMPLETE","INVALID_COMPRESSION_FORMAT","INVALID_PERSON_REFERENCE","COMPRESSION_OUTPUT_TOO_LARGE","COMPRESSION_NO_GAIN","COMPRESSION_TIMEOUT","NOT_CONFIGURED","PROVIDER_REJECTED"]);
        const diagnostic = compressionFailureDiagnostic(error) ?? { source:"stardust", category:known.has(code) ? code : "COMPRESSION_FAILED", modelId:requestContext && validatedCompressionModel(requestContext), durationMs:Math.max(0,Date.now()-started) };
        const configChanged=!!runSettings && JSON.stringify(runSettings)!==JSON.stringify(this.settings());
        const serviceProblem=configChanged ? undefined : serviceFailure(compressionFailureDiagnostic(error),error);
        if (!compressionFailureDiagnostic(error)) logger.write("ERROR", "context-compression", "上下文压缩任务失败。", {taskId:job.id,modelId:diagnostic.modelId,category:diagnostic.category,durationMs:diagnostic.durationMs});
        try {
          const failed=job;
          await this.commit(()=>{
            if (!this.db.prepare("SELECT 1 FROM context_jobs WHERE id=? AND status='processing' AND attempts=?").get(failed.id,failed.attempts+(attempted?1:0))) return;
            if (this.replanInvalid(failed)) return;
            this.db.prepare(`INSERT INTO context_job_diagnostics(job_id,diagnostic) VALUES(?,?)
              ON CONFLICT(job_id) DO UPDATE SET diagnostic=excluded.diagnostic`).run(failed.id,JSON.stringify(diagnostic));
            if (configChanged && attempted) {
              this.db.prepare("UPDATE context_jobs SET status='pending',resolution=NULL,error='CONFIG_CHANGED',available_at=0,finished_at=? WHERE id=?").run(new Date().toISOString(),failed.id);
              nextDelay=0;return;
            }
            if (serviceProblem) {
              const prior=this.db.prepare("SELECT failures FROM context_compression_service WHERE id=1").get();
              const failures=Number(prior?.failures ?? 0)+1;
              const delay=Math.min(300_000,5000*2**Math.min(failures-1,6));
              const exhausted=failures>=6 && serviceProblem.state!=="auth_failed" && serviceProblem.state!=="config_error";
              const retryAt=exhausted || serviceProblem.state==="auth_failed" || serviceProblem.state==="config_error" ? null : Date.now()+Math.max(delay,serviceProblem.delay ?? 0);
              this.db.prepare(`INSERT INTO context_compression_service(id,state,category,failures,retry_at,updated_at) VALUES(1,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET state=excluded.state,category=excluded.category,failures=excluded.failures,retry_at=excluded.retry_at,updated_at=excluded.updated_at`)
                .run(exhausted?"recovery_paused":serviceProblem.state,serviceProblem.category,failures,retryAt,new Date().toISOString());
              const serviceCode=serviceProblem.state==="rate_limited" ? "RATE_LIMITED" : serviceProblem.state==="auth_failed" || serviceProblem.state==="config_error" ? "PROVIDER_REJECTED" : "PROVIDER_UNAVAILABLE";
              this.db.prepare("UPDATE context_jobs SET status='pending',resolution=NULL,error=?,available_at=?,finished_at=? WHERE id=?")
                .run(serviceCode,retryAt ?? 0,new Date().toISOString(),failed.id);
              nextDelay=retryAt===null ? 60_000 : Math.max(1000,Math.min(60_000,retryAt-Date.now()));
              return;
            }
            if (code==="COMPRESSION_INPUT_TOO_LARGE") {
              const refs=JSON.parse(failed.refs) as string[];
              if (refs.length===1 || failed.depth>=maxSplitDepth) {
                this.resolveJob(failed,"blocked",refs.length===1?"SINGLE_SOURCE_TOO_LARGE":"SPLIT_LIMIT");
              } else if (refs.length<4) {
                this.resolveJob(failed,"blocked","SPLIT_TOO_SMALL");
              } else {
                this.resolveJob(failed,"split",code);
                const middle=Math.ceil(refs.length/2);
                for (const segment of [refs.slice(0,middle),refs.slice(middle)]) this.queue(failed.conversationId,failed.level,segment,failed,failed.depth+1);
              }
              return;
            }
            if (code==="COMPRESSION_NO_GAIN" && failed.level===0) {
              this.resolveJob(failed,"no_gain","COMPRESSION_NO_GAIN");
              this.archive(JSON.parse(failed.refs) as string[],"NO_GAIN");
              return;
            }
            const oldFailures=this.db.prepare("SELECT task_failures AS n FROM context_job_failures WHERE job_id=?").get(failed.id);
            const taskFailures=Number(oldFailures?.n ?? 0)+1;
            this.db.prepare(`INSERT INTO context_job_failures(job_id,task_failures) VALUES(?,?)
              ON CONFLICT(job_id) DO UPDATE SET task_failures=excluded.task_failures`).run(failed.id,taskFailures);
            const permanent=!attempted || taskFailures>=maxAttempts || code==="PROVIDER_REJECTED" || code==="NOT_CONFIGURED" || code==="COMPRESSION_NO_GAIN";
            this.db.prepare("UPDATE context_jobs SET status=?,resolution=?,error=?,available_at=?,finished_at=? WHERE id=?")
              .run(permanent?"failed":"pending",permanent?"permanent":null,known.has(code)?code:"COMPRESSION_FAILED",
                Date.now() + 1000 * 2 ** Math.min(taskFailures-1,6),new Date().toISOString(),failed.id);
          });
        } catch { this.recoveryNeeded = true; }
      }
    } finally {
      this.running = false;
      this.controller = undefined;
      this.processingConversationId = undefined;
      this.wake(nextDelay);
    }
  }

  private async commit(action: () => void): Promise<void> {
    for (let attempt=0;this.active;attempt++) {
      try { this.db.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        const code = (error as {errcode?:number})?.errcode;
        if ((code !== 5 && code !== 6) || attempt >= 20) throw error;
        await delay(50);
        continue;
      }
      try { action(); this.db.exec("COMMIT"); return; }
      catch (error) { this.db.exec("ROLLBACK"); throw error; }
    }
  }
}

export function redactContextText(content: string, secrets: (string | null | undefined)[]): string {
  const keys = [...new Set(secrets.filter((key): key is string => !!key))].sort((a,b) => b.length-a.length);
  for (const key of keys) {
    content = content.split(key).join("[已隐藏]");
  }
  return content.replace(/\b(?:sk|rk|pk)-[a-z0-9_-]{12,}\b/gi,"[凭据已隐藏]")
    .replace(/\b(api[_-]?key|app[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?[^\s,;"']{6,}/gi,"$1=[凭据已隐藏]");
}

function parseDecision(output: string): string | null {
  if (typeof output !== "string") throw new Error("INVALID_COMPRESSION_FORMAT");
  if (Buffer.byteLength(output) > 24_000) throw new Error("COMPRESSION_OUTPUT_TOO_LARGE");
  let value: { decision?: unknown; content?: unknown };
  try { value = JSON.parse(output); } catch { throw new Error("INVALID_COMPRESSION_FORMAT"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_COMPRESSION_FORMAT");
  if (value.decision === "omit" && Object.keys(value).length === 1) return null;
  if (value.decision === "compress" && Object.keys(value).length === 2 && typeof value.content === "string" && value.content.trim()) {
    if (Buffer.byteLength(value.content.trim())>8000) throw new Error("COMPRESSION_OUTPUT_TOO_LARGE");
    return value.content.trim();
  }
  throw new Error("INVALID_COMPRESSION_FORMAT");
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve,reject) => {
    const abort = () => reject(new Error("COMPRESSION_TIMEOUT"));
    signal.addEventListener("abort", abort, { once:true });
    if (signal.aborted) abort();
    void promise.then(resolve,reject).finally(() => signal.removeEventListener("abort",abort));
  });
}
