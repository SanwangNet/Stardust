import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validateContextPlan, type ContextPlanInput, type ContextPlanOperation, type ContextPlanRecord } from "./context-plan.js";

export type OrganizeYieldOutcome = "improved" | "no_gain" | "negative_rejected";

export function installContextLibraryTriggers(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_record_exits(
    message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    exited_at TEXT NOT NULL
  );
  DROP TRIGGER IF EXISTS context_library_message_deleted;
  DROP TRIGGER IF EXISTS context_library_message_changed;
  DROP TRIGGER IF EXISTS context_library_provenance_changed;
  CREATE TRIGGER context_library_message_deleted BEFORE DELETE ON messages BEGIN
    UPDATE context_scopes SET revision=revision+1 WHERE id IN (
      SELECT e.scope_id FROM context_library_entries e WHERE e.status='active' AND (
        EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=e.id AND s.version=e.version AND s.message_id=OLD.id)
        OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=e.id AND p.version=e.version AND p.message_id=OLD.id))
    );
    UPDATE context_records SET active=1 WHERE NOT EXISTS(SELECT 1 FROM context_record_exits ex WHERE ex.message_id=context_records.message_id AND ex.reason<>'SYNTHESIZED') AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=OLD.id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=OLD.id))
    );
    DELETE FROM context_record_exits WHERE reason='SYNTHESIZED' AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=OLD.id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=OLD.id))
    );
    UPDATE context_library_entries SET status='invalid',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status='active' AND (
      EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=context_library_entries.id AND s.version=context_library_entries.version AND s.message_id=OLD.id)
      OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=context_library_entries.id AND p.version=context_library_entries.version AND p.message_id=OLD.id));
  END;
  CREATE TRIGGER context_library_message_changed AFTER UPDATE OF content,status,conversation_id ON messages
    WHEN NEW.content IS NOT OLD.content OR NEW.status IS NOT OLD.status OR NEW.conversation_id IS NOT OLD.conversation_id BEGIN
    UPDATE context_scopes SET revision=revision+1 WHERE id IN (
      SELECT e.scope_id FROM context_library_entries e WHERE e.status='active' AND (
        EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=e.id AND s.version=e.version AND s.message_id=NEW.id)
        OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=e.id AND p.version=e.version AND p.message_id=NEW.id))
    );
    UPDATE context_records SET active=1 WHERE NOT EXISTS(SELECT 1 FROM context_record_exits ex WHERE ex.message_id=context_records.message_id AND ex.reason<>'SYNTHESIZED') AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.id))
    );
    DELETE FROM context_record_exits WHERE reason='SYNTHESIZED' AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.id))
    );
    UPDATE context_library_entries SET status='invalid',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status='active' AND (
      EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=context_library_entries.id AND s.version=context_library_entries.version AND s.message_id=NEW.id)
      OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=context_library_entries.id AND p.version=context_library_entries.version AND p.message_id=NEW.id));
  END;
  CREATE TRIGGER context_library_provenance_changed AFTER UPDATE OF channel_id,provider,provenance_kind,author_kind,account_key,sender_key,space_key,conversation_type ON message_provenance
    WHEN NEW.channel_id IS NOT OLD.channel_id OR NEW.provider IS NOT OLD.provider OR NEW.provenance_kind IS NOT OLD.provenance_kind
      OR NEW.author_kind IS NOT OLD.author_kind OR NEW.account_key IS NOT OLD.account_key OR NEW.sender_key IS NOT OLD.sender_key
      OR NEW.space_key IS NOT OLD.space_key OR NEW.conversation_type IS NOT OLD.conversation_type BEGIN
    UPDATE context_scopes SET revision=revision+1 WHERE id IN (
      SELECT e.scope_id FROM context_library_entries e WHERE e.status='active' AND (
        EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=e.id AND s.version=e.version AND s.message_id=NEW.message_id)
        OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=e.id AND p.version=e.version AND p.message_id=NEW.message_id))
    );
    UPDATE context_records SET active=1 WHERE NOT EXISTS(SELECT 1 FROM context_record_exits ex WHERE ex.message_id=context_records.message_id AND ex.reason<>'SYNTHESIZED') AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.message_id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.message_id))
    );
    DELETE FROM context_record_exits WHERE reason='SYNTHESIZED' AND message_id IN (
      SELECT s.message_id FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=e.version
      WHERE e.status='active' AND (EXISTS(SELECT 1 FROM context_library_sources x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.message_id)
        OR EXISTS(SELECT 1 FROM context_library_people x WHERE x.entry_id=e.id AND x.version=e.version AND x.message_id=NEW.message_id))
    );
    UPDATE context_library_entries SET status='invalid',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status='active' AND (
      EXISTS(SELECT 1 FROM context_library_sources s WHERE s.entry_id=context_library_entries.id AND s.version=context_library_entries.version AND s.message_id=NEW.message_id)
      OR EXISTS(SELECT 1 FROM context_library_people p WHERE p.entry_id=context_library_entries.id AND p.version=context_library_entries.version AND p.message_id=NEW.message_id));
  END;`);
}

/** Install as part of the versioned migration, in the caller's transaction. */
export function installContextLibraryTables(db:DatabaseSync):void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_record_exits(
    message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    exited_at TEXT NOT NULL
  );
  CREATE TABLE context_scopes(
    id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('channel','instance','conversation')),
    channel_id TEXT NOT NULL, starcore_id TEXT NOT NULL, instance_key TEXT,
    scope_key TEXT, display_name TEXT,
    capacity INTEGER CHECK(capacity BETWEEN 1 AND 200),
    trigger_ratio INTEGER CHECK(trigger_ratio BETWEEN 1 AND 100),
    trigger_mode TEXT CHECK(trigger_mode IN ('ratio','count')),
    trigger_value INTEGER CHECK(trigger_value BETWEEN 1 AND 200),
    organize_threshold INTEGER CHECK(organize_threshold>0),
    auto_organize INTEGER CHECK(auto_organize IN (0,1)),
    declared_capacity INTEGER CHECK(declared_capacity BETWEEN 1 AND 200),
    declared_trigger_mode TEXT CHECK(declared_trigger_mode IN ('ratio','count')),
    declared_trigger_value INTEGER CHECK(declared_trigger_value BETWEEN 1 AND 200),
    declared_organize_threshold INTEGER CHECK(declared_organize_threshold>0),
    revision INTEGER NOT NULL DEFAULT 0,
    last_organized_at TEXT, last_organized_revision INTEGER, organize_retry_at INTEGER,
    last_organize_before INTEGER, last_organize_after INTEGER, last_organize_outcome TEXT
  );
  CREATE TABLE context_scope_conversations(
    scope_id TEXT NOT NULL REFERENCES context_scopes(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    library_revision INTEGER NOT NULL DEFAULT 0, last_organized_revision INTEGER,
    organize_requested INTEGER NOT NULL DEFAULT 0 CHECK(organize_requested IN (0,1)), organize_retry_at INTEGER,
    organize_cursor TEXT, organize_batch_revision INTEGER,
    PRIMARY KEY(scope_id,conversation_id), UNIQUE(conversation_id)
  );
  CREATE TABLE context_library_jobs(
    id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES context_scopes(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('synthesize','organize')),
    status TEXT NOT NULL CHECK(status IN ('pending','processing','done','failed','cancelled')),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)), attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, finished_at TEXT, error TEXT,
    input_bytes INTEGER, output_bytes INTEGER, before_bytes INTEGER, after_bytes INTEGER,
    organize_outcome TEXT
  );
  CREATE UNIQUE INDEX context_library_one_open_job ON context_library_jobs(scope_id) WHERE status IN ('pending','processing');
  CREATE UNIQUE INDEX context_library_one_open_synthesize ON context_library_jobs(scope_id) WHERE kind='synthesize' AND status IN ('pending','processing','failed');
  CREATE TABLE context_library_job_failures(job_id TEXT PRIMARY KEY REFERENCES context_library_jobs(id) ON DELETE CASCADE,failures INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE context_library_attempts(
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES context_library_jobs(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL CHECK(attempt_number>0),
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    model_id TEXT,
    request_stream INTEGER CHECK(request_stream IN (0,1)),
    timeout_ms INTEGER CHECK(timeout_ms>0),
    duration_ms INTEGER CHECK(duration_ms>=0),
    status TEXT NOT NULL CHECK(status IN ('processing','done','failed','cancelled')),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
    record_count INTEGER NOT NULL DEFAULT 0,
    entry_count INTEGER NOT NULL DEFAULT 0,
    input_bytes INTEGER,
    output_bytes INTEGER,
    before_bytes INTEGER,
    after_bytes INTEGER,
    prompt_text TEXT,
    input_xml TEXT,
    raw_output TEXT,
    raw_output_clipped INTEGER NOT NULL DEFAULT 0,
    finish_reason TEXT,
    output_truncated INTEGER,
    validation_error TEXT,
    error_diagnostic TEXT,
    cancel_source TEXT,
    outcome TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE(job_id, attempt_number)
  );
  CREATE INDEX context_library_attempts_job ON context_library_attempts(job_id, attempt_number DESC);
  CREATE TABLE context_library_entries(
    id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES context_scopes(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK(version>0), content TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','forgotten','merged','invalid')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX context_library_entries_active ON context_library_entries(scope_id,conversation_id,status);
  CREATE TABLE context_library_versions(
    entry_id TEXT NOT NULL REFERENCES context_library_entries(id) ON DELETE CASCADE,
    version INTEGER NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
    job_id TEXT NOT NULL REFERENCES context_library_jobs(id), created_at TEXT NOT NULL,
    PRIMARY KEY(entry_id,version)
  );
  CREATE TABLE context_library_sources(
    entry_id TEXT NOT NULL, version INTEGER NOT NULL, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY(entry_id,version,message_id),
    FOREIGN KEY(entry_id,version) REFERENCES context_library_versions(entry_id,version) ON DELETE CASCADE
  );
  CREATE TABLE context_library_people(
    entry_id TEXT NOT NULL, version INTEGER NOT NULL, ref TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY(entry_id,version,ref),
    FOREIGN KEY(entry_id,version) REFERENCES context_library_versions(entry_id,version) ON DELETE CASCADE
  );
  CREATE TABLE context_library_job_records(
    job_id TEXT NOT NULL REFERENCES context_library_jobs(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, outcome TEXT NOT NULL CHECK(outcome IN ('retained','omitted')),
    PRIMARY KEY(job_id,message_id)
  );`);
  installContextLibraryTriggers(db);
}

export function ensureContextAttemptDiagnosticColumns(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_library_attempts'").get()) return;
  const existing = new Set(db.prepare("PRAGMA table_info(context_library_attempts)").all().map(r => String(r.name)));
  const additions: [string, string][] = [
    ["model_id", "TEXT"],
    ["request_stream", "INTEGER CHECK(request_stream IN (0,1))"],
    ["timeout_ms", "INTEGER CHECK(timeout_ms>0)"],
    ["duration_ms", "INTEGER CHECK(duration_ms>=0)"],
    ["prompt_text", "TEXT"],
    ["input_xml", "TEXT"],
    ["raw_output", "TEXT"],
    ["raw_output_clipped", "INTEGER NOT NULL DEFAULT 0"],
    ["finish_reason", "TEXT"],
    ["output_truncated", "INTEGER"],
    ["validation_error", "TEXT"],
    ["error_diagnostic", "TEXT"],
    ["cancel_source", "TEXT"],
  ];
  for (const [col, def] of additions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE context_library_attempts ADD COLUMN ${col} ${def};`);
    }
  }
}

export type LibraryRecord = ContextPlanRecord & {fingerprint:string};
export type LibraryAttemptSnapshot = Omit<ContextPlanInput,"records"> & {
  records:LibraryRecord[];
  scopeRevision:number;
  conversationId?:string;
  organizeNextCursor?:string;
};
type Entry = {id:string;conversationId:string;version:number;content:string;status:string};
const alias=(conversationId:string,sender:string)=>`成员-${createHash("sha256").update(JSON.stringify([conversationId,sender])).digest("hex").slice(0,16)}`;

const sourceQuery=`SELECT m.id,m.conversation_id AS conversationId,m.role,m.status,m.content,m.created_at AS createdAt,
  r.admitted_status AS admittedStatus,p.channel_id AS channelId,p.provider,p.provenance_kind AS provenanceKind,
  p.author_kind AS authorKind,p.account_key AS accountKey,p.sender_key AS senderKey,p.space_key AS spaceKey,
  p.identity_id AS identityId,p.space_id AS spaceId,p.conversation_type AS conversationType,
  (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
  (SELECT coalesce(member.display_name,ident.display_name) FROM identities ident
    LEFT JOIN memberships member ON member.identity_id=ident.id AND member.space_id=ident.scope_space_id
    LEFT JOIN spaces space ON space.id=ident.scope_space_id
    WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key
      AND ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND space.space_type='group' AND space.external_id=p.space_key)
        OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
  FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
  JOIN conversations c ON c.id=m.conversation_id
  JOIN context_scope_conversations sc ON sc.conversation_id=m.conversation_id AND sc.scope_id=?
  JOIN message_provenance p ON p.message_id=m.id
  WHERE m.id=? AND m.conversation_id=? AND (?=0 OR r.active=1 OR (?=2 AND r.active=0 AND EXISTS(SELECT 1 FROM context_record_exits ex WHERE ex.message_id=r.message_id AND ex.reason='WINDOW_EVICTED')))
    AND ((c.channel_id='web' AND c.scope_id='web:default' AND p.channel_id='web-chat' AND p.provenance_kind='web_local'
       AND (m.role='user' OR m.status='complete'))
      OR (c.channel_id='qq-bot' AND c.scope_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq'
       AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL
       AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL)
         OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))))`;

/** Captures a digest of the exact trusted source, never a model-provided version. */
export function captureLibraryRecord(db:DatabaseSync,scopeId:string,messageId:string,conversationId:string,allowWindowEvicted=false):LibraryRecord {
  const mode=allowWindowEvicted ? 2 : 1;
  const row=db.prepare(sourceQuery).get(scopeId,messageId,conversationId,mode,mode);
  if (!row) throw new Error("CONTEXT_SOURCE_CHANGED");
  const personRefs=typeof row.senderKey==="string" ? [alias(conversationId,row.senderKey)] : [];
  return {id:messageId,conversationId,personRefs,fingerprint:createHash("sha256").update(JSON.stringify(row)).digest("hex")};
}

/** Historical sources remain valid after leaving the short-term window. */
export function librarySourceStillValid(db:DatabaseSync,scopeId:string,messageId:string,conversationId:string):boolean {
  return !!db.prepare(sourceQuery).get(scopeId,messageId,conversationId,0,0);
}

export type CommitContextPlanOptions = {
  attemptId?:string;
  attemptSnapshot?:LibraryAttemptSnapshot;
  beforeBytes?:number;
  cycleBeforeBytes?:number;
  outputBytes?:number;
  measure?:(db:DatabaseSync,scopeId:string)=>number;
  resolveTaskState?:(
    db:DatabaseSync,
    result:{
      afterBytes:number|undefined;
      organizeOutcome:OrganizeYieldOutcome|null;
      proposedBytes?:number;
    },
  )=>{status:"pending"|"done"|"failed";snapshot:string;error?:string|null;organizeOutcome?:string|null};
};

/** Apply a previously captured attempt/job snapshot in one transaction. Caller schedules and dispatches jobs. */
export function commitContextLibraryPlan(db:DatabaseSync,jobId:string,output:unknown,metrics?:CommitContextPlanOptions):ContextPlanOperation[] {
  db.exec("BEGIN IMMEDIATE");
  try {
    const job=db.prepare("SELECT scope_id AS scopeId,kind,status,snapshot FROM context_library_jobs WHERE id=?").get(jobId);
    if (!job || job.status!=="processing") throw new Error("CONTEXT_JOB_CHANGED");
    const scopeId=String(job.scopeId), snapshot=(metrics?.attemptSnapshot ?? JSON.parse(String(job.snapshot))) as LibraryAttemptSnapshot;
    const scope=db.prepare("SELECT revision FROM context_scopes WHERE id=?").get(scopeId);
    if (!scope || snapshot.kind!==job.kind || Number(scope.revision)!==snapshot.scopeRevision) throw new Error("CONTEXT_VERSION_CONFLICT");
    const plan=validateContextPlan(output,snapshot);
    const record=db.prepare(sourceQuery);
    const getEntry=db.prepare(`SELECT id,conversation_id AS conversationId,version,content,status FROM context_library_entries
      WHERE id=? AND scope_id=?`);
    const refs=new Map<string,Map<string,string>>();
    const addRef=(conversationId:string,ref:string,messageId:string)=>{
      let byRef=refs.get(conversationId);if(!byRef){byRef=new Map();refs.set(conversationId,byRef);}
      if(!byRef.has(ref)) byRef.set(ref,messageId);
    };
    for (const expected of snapshot.records) {
      const captured=captureLibraryRecord(db,scopeId,expected.id,expected.conversationId,true);
      if (captured.fingerprint!==expected.fingerprint || JSON.stringify(captured.personRefs)!==JSON.stringify(expected.personRefs)) throw new Error("CONTEXT_SOURCE_CHANGED");
      const ref=captured.personRefs[0];
      if(ref) addRef(expected.conversationId,ref,expected.id);
    }
    for (const expected of snapshot.entries) {
      const entry=getEntry.get(expected.id,scopeId) as unknown as Entry|undefined;
      if (!entry || entry.status!=="active" || entry.version!==expected.version || entry.conversationId!==expected.conversationId) throw new Error("CONTEXT_VERSION_CONFLICT");
      const people=db.prepare("SELECT ref,message_id AS messageId FROM context_library_people WHERE entry_id=? AND version=?").all(entry.id,entry.version);
      const stored=new Set(people.map(row=>String(row.ref)));
      if (stored.size!==expected.personRefs.length || expected.personRefs.some(ref=>!stored.has(ref))) throw new Error("CONTEXT_SOURCE_CHANGED");
      for(const person of people) {
        const source=record.get(scopeId,String(person.messageId),entry.conversationId,0,0);
        if (!source || typeof source.senderKey!=="string" || alias(entry.conversationId,source.senderKey)!==person.ref) throw new Error("CONTEXT_SOURCE_CHANGED");
        addRef(entry.conversationId,String(person.ref),String(person.messageId));
      }
    }
    const now=new Date().toISOString();
    const insertEntry=db.prepare("INSERT INTO context_library_entries(id,scope_id,conversation_id,version,content,status,created_at,updated_at) VALUES(?,?,?,1,?,'active',?,?)");
    const insertVersion=db.prepare("INSERT INTO context_library_versions(entry_id,version,content,status,job_id,created_at) VALUES(?,?,?,?,?,?)");
    const insertSource=db.prepare("INSERT OR IGNORE INTO context_library_sources(entry_id,version,message_id) VALUES(?,?,?)");
    const insertPerson=db.prepare("INSERT INTO context_library_people(entry_id,version,ref,message_id) VALUES(?,?,?,?)");
    const copySources=db.prepare(`INSERT OR IGNORE INTO context_library_sources(entry_id,version,message_id)
      SELECT ?,?,message_id FROM context_library_sources WHERE entry_id=? AND version=?`);
    const addVersion=(entry:Entry,body:string,state:string,previous:Entry[],sources:string[])=>{
      const next=entry.version+1;
      const changed=db.prepare("UPDATE context_library_entries SET version=?,content=?,status=?,updated_at=? WHERE id=? AND scope_id=? AND version=? AND status='active'")
        .run(next,body,state,now,entry.id,scopeId,entry.version);
      if(!changed.changes) throw new Error("CONTEXT_VERSION_CONFLICT");
      insertVersion.run(entry.id,next,body,state,jobId,now);
      for(const old of previous) copySources.run(entry.id,next,old.id,old.version);
      for(const source of sources) insertSource.run(entry.id,next,source);
      const seen=new Set<string>();
      for(const match of body.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
        const ref=match[1]!, messageId=refs.get(entry.conversationId)?.get(ref);
        if(seen.has(ref)) continue;seen.add(ref);
        if(!messageId) throw new Error("CONTEXT_SOURCE_CHANGED");
        insertPerson.run(entry.id,next,ref,messageId);
      }
    };

    const initialBytes=metrics?.beforeBytes ?? metrics?.measure?.(db,scopeId);
    let organizeOutcome:OrganizeYieldOutcome|null=null;
    let proposedBytes:number|undefined;
    let appliedOperations=plan;

    const applyOperations=()=>{
      for(const op of plan) {
        if(op.type==="omit") continue;
        if(op.type==="create") {
          const conversationId=snapshot.records.find(row=>row.id===op.sources[0])!.conversationId, entryId=randomUUID();
          insertEntry.run(entryId,scopeId,conversationId,op.content,now,now);
          insertVersion.run(entryId,1,op.content,"active",jobId,now);
          for(const source of op.sources) insertSource.run(entryId,1,source);
          const seen=new Set<string>();
          for(const match of op.content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
            const ref=match[1]!;if(seen.has(ref))continue;seen.add(ref);
            const messageId=refs.get(conversationId)?.get(ref);if(!messageId) throw new Error("CONTEXT_SOURCE_CHANGED");
            insertPerson.run(entryId,1,ref,messageId);
          }
        } else if(op.type==="update") {
          const entry=getEntry.get(op.target,scopeId) as unknown as Entry;
          addVersion(entry,op.content,"active",[entry],op.sources);
        } else if(op.type==="merge") {
          const selected=op.targets.map(target=>getEntry.get(target.id,scopeId) as unknown as Entry);
          addVersion(selected[0]!,op.content,"active",selected,op.sources);
          for(const entry of selected.slice(1)) addVersion(entry,entry.content,"merged",[entry],[]);
        } else {
          const entry=getEntry.get(op.target,scopeId) as unknown as Entry;
          addVersion(entry,entry.content,"forgotten",[entry],[]);
        }
      }
    };

    let afterBytes:number|undefined;
    if(job.kind==="organize") {
      if(!plan.length) {
        afterBytes=metrics?.measure ? metrics.measure(db,scopeId) : initialBytes;
        organizeOutcome="no_gain";
      } else {
        db.exec("SAVEPOINT context_organize_apply");
        applyOperations();
        proposedBytes=metrics?.measure?.(db,scopeId);
        if(typeof initialBytes==="number" && typeof proposedBytes==="number" && proposedBytes>initialBytes) {
          db.exec("ROLLBACK TO SAVEPOINT context_organize_apply; RELEASE SAVEPOINT context_organize_apply");
          appliedOperations=[];
          afterBytes=initialBytes;
          organizeOutcome="negative_rejected";
        } else {
          db.exec("RELEASE SAVEPOINT context_organize_apply");
          afterBytes=proposedBytes;
          organizeOutcome=typeof initialBytes==="number" && typeof proposedBytes==="number" && proposedBytes<initialBytes ? "improved" : "no_gain";
        }
      }
    } else {
      applyOperations();
      const finishRecord=db.prepare("UPDATE context_records SET active=0 WHERE message_id=? AND active=1");
      const saveSynthExit=db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at) VALUES(?,'SYNTHESIZED',?)");
      const checkWindowEvicted=db.prepare("SELECT 1 FROM context_records r JOIN context_record_exits ex ON ex.message_id=r.message_id WHERE r.message_id=? AND r.active=0 AND ex.reason='WINDOW_EVICTED'");
      const trace=db.prepare("INSERT OR REPLACE INTO context_library_job_records(job_id,message_id,outcome) VALUES(?,?,?)");
      const omitted=new Set(plan.filter((op):op is Extract<ContextPlanOperation,{type:"omit"}>=>op.type==="omit").flatMap(op=>op.sources));
      for(const row of snapshot.records) {
        if(finishRecord.run(row.id).changes) saveSynthExit.run(row.id,now);
        else if(!checkWindowEvicted.get(row.id)) throw new Error("CONTEXT_SOURCE_CHANGED");
        trace.run(jobId,row.id,omitted.has(row.id)?"omitted":"retained");
      }
      afterBytes=metrics?.measure?.(db,scopeId);
    }

    const revisionChange=snapshot.records.length>0 || appliedOperations.length>0 ? 1 : 0;
    db.prepare("UPDATE context_scopes SET revision=revision+? WHERE id=?").run(revisionChange,scopeId);
    const conversations=new Set([...snapshot.records,...snapshot.entries].map(row=>row.conversationId));
    for(const conversationId of conversations) if(revisionChange) db.prepare(`UPDATE context_scope_conversations SET library_revision=library_revision+1
      WHERE scope_id=? AND conversation_id=?`).run(scopeId,conversationId);
    if(job.kind==="organize" && snapshot.conversationId) db.prepare(`UPDATE context_scope_conversations SET
      last_organized_revision=CASE WHEN ? IS NULL THEN library_revision ELSE last_organized_revision END,
      organize_requested=CASE WHEN ? IS NULL THEN 0 ELSE 1 END,organize_retry_at=?,organize_cursor=?,
      organize_batch_revision=CASE WHEN ? IS NULL THEN NULL ELSE library_revision END WHERE scope_id=? AND conversation_id=?`)
      .run(snapshot.organizeNextCursor ?? null,snapshot.organizeNextCursor ?? null,Date.now()+60000,snapshot.organizeNextCursor ?? null,
        snapshot.organizeNextCursor ?? null,scopeId,snapshot.conversationId);

    const attemptOutcome=job.kind==="organize"
      ? organizeOutcome
      : (appliedOperations.some(op=>op.type!=="omit") ? "synthesized" : "omitted");
    if(metrics?.attemptId) {
      db.prepare(`UPDATE context_library_attempts SET status='done',output_bytes=coalesce(?,output_bytes),after_bytes=?,outcome=?,finished_at=?
        WHERE id=?`).run(metrics.outputBytes ?? null,afterBytes ?? null,attemptOutcome,now,metrics.attemptId);
    }

    const cycleBefore=metrics?.cycleBeforeBytes ?? initialBytes ?? null;
    if(metrics?.resolveTaskState) {
      const next=metrics.resolveTaskState(db,{afterBytes,organizeOutcome,proposedBytes});
      const finalOutcome=next.organizeOutcome ?? organizeOutcome;
      if(job.kind==="organize" && next.status==="done") {
        db.prepare(`UPDATE context_scopes SET last_organized_at=?,last_organized_revision=revision,
          organize_retry_at=?,last_organize_before=?,last_organize_after=?,last_organize_outcome=? WHERE id=?`)
          .run(now,Date.now()+60000,cycleBefore,afterBytes ?? null,finalOutcome,scopeId);
      }
      if(next.status==="pending") {
        db.prepare("UPDATE context_library_jobs SET status='pending',snapshot=?,error=NULL,before_bytes=?,after_bytes=?,output_bytes=? WHERE id=? AND status='processing'")
          .run(next.snapshot,cycleBefore,afterBytes ?? null,metrics.outputBytes ?? null,jobId);
      } else if(next.status==="failed") {
        db.prepare("UPDATE context_library_jobs SET status='failed',snapshot=?,error=?,finished_at=?,before_bytes=?,after_bytes=?,output_bytes=? WHERE id=? AND status='processing'")
          .run(next.snapshot,next.error ?? "CONTEXT_FAILED",now,cycleBefore,afterBytes ?? null,metrics.outputBytes ?? null,jobId);
      } else {
        db.prepare("UPDATE context_library_jobs SET status='done',snapshot=?,error=NULL,finished_at=?,before_bytes=?,after_bytes=?,output_bytes=?,organize_outcome=? WHERE id=? AND status='processing'")
          .run(next.snapshot,now,cycleBefore,afterBytes ?? null,metrics.outputBytes ?? null,finalOutcome,jobId);
      }
    } else {
      if(job.kind==="organize" && !snapshot.organizeNextCursor) db.prepare(`UPDATE context_scopes SET last_organized_at=?,last_organized_revision=revision,
        organize_retry_at=?,last_organize_before=?,last_organize_after=?,last_organize_outcome=? WHERE id=?`)
        .run(now,Date.now()+60000,cycleBefore,afterBytes ?? null,organizeOutcome,scopeId);
      db.prepare("UPDATE context_library_jobs SET status='done',finished_at=?,before_bytes=?,after_bytes=?,output_bytes=?,organize_outcome=? WHERE id=? AND status='processing'")
        .run(now,cycleBefore,afterBytes ?? null,metrics?.outputBytes ?? null,organizeOutcome,jobId);
    }
    db.exec("COMMIT");return appliedOperations;
  } catch(error) { db.exec("ROLLBACK");throw error; }
}
