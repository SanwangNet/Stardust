import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ContextLibraryCoordinator } from "../apps/server/dist/context-library-coordinator.js";
import { installContextLibraryTables, commitContextLibraryPlan, captureLibraryRecord } from "../apps/server/dist/context-library.js";

function fixture(t) {
  const db=new DatabaseSync(":memory:");db.exec("PRAGMA foreign_keys=ON; CREATE TABLE conversations(id TEXT PRIMARY KEY,channel_id TEXT,scope_id TEXT); CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),role TEXT,status TEXT,content TEXT,created_at TEXT); CREATE TABLE message_provenance(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,channel_id TEXT,provider TEXT,provenance_kind TEXT,author_kind TEXT,account_key TEXT,sender_key TEXT,space_key TEXT,identity_id TEXT,space_id TEXT,conversation_type TEXT); CREATE TABLE context_records(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL,active INTEGER NOT NULL,admitted_status TEXT); CREATE TABLE context_message_names(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,name TEXT);");
  db.exec("CREATE TABLE identities(id TEXT,provider_id TEXT,account_id TEXT,external_id TEXT,identity_type TEXT,scope_kind TEXT,scope_space_id TEXT,display_name TEXT); CREATE TABLE memberships(identity_id TEXT,space_id TEXT,display_name TEXT); CREATE TABLE spaces(id TEXT,space_type TEXT,external_id TEXT);");
  installContextLibraryTables(db);t.after(()=>db.close());
  db.prepare("INSERT INTO conversations VALUES(?,'qq-bot',?)").run("conv","conv");
  db.prepare("INSERT INTO context_scopes(id,mode,channel_id,starcore_id) VALUES(?,'channel','web','web')").run("scope");
  db.prepare("INSERT INTO context_scope_conversations(scope_id,conversation_id) VALUES(?,?)").run("scope","conv");
  const message=(id,sender="alice")=>{db.prepare("INSERT INTO messages VALUES(?,?,'user','complete','内容','2026-01-01')").run(id,"conv");db.prepare("INSERT INTO message_provenance VALUES(?,'qq-bot','qq','trusted_channel','platform_user','bot',?,'group',NULL,NULL,'group')").run(id,sender);db.prepare("INSERT INTO context_records VALUES(?,?,1,'complete')").run(id,"conv");return captureLibraryRecord(db,"scope",id,"conv");};
  const job=(id,kind,records,entries,scopeRevision)=>db.prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at) VALUES(?,'scope',?,'processing',?,?)").run(id,kind,JSON.stringify({kind,records,entries,scopeRevision}),new Date().toISOString());
  return {db,message,job};
}

test("plans atomically create, update and forget versioned entries while retaining source history",t=>{
  const {db,message,job}=fixture(t), m1=message("m1"),m2=message("m2"), person=m1.personRefs[0];
  job("j1","synthesize",[m1,m2],[],0);
  commitContextLibraryPlan(db,"j1",{operations:[{type:"create",sources:["m1"],content:`[[person:${person}]]开始活动。`},{type:"omit",sources:["m2"]}]});
  const first=db.prepare("SELECT * FROM context_library_entries").get();
  assert.equal(first.version,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_sources").get().n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,2);
  assert.deepEqual(db.prepare("SELECT outcome FROM context_library_job_records ORDER BY message_id").all().map(row=>row.outcome),["retained","omitted"]);
  const m3=message("m3"), target={id:first.id,conversationId:"conv",version:1,personRefs:[person]};
  job("j2","synthesize",[m3],[target],1);
  commitContextLibraryPlan(db,"j2",{operations:[{type:"update",target:first.id,version:1,sources:["m3"],content:`[[person:${person}]]完成活动，[[person:${person}]]随后报告结果。`}]});
  assert.equal(db.prepare("SELECT version FROM context_library_entries WHERE id=?").get(first.id).version,2);
  assert.deepEqual(db.prepare("SELECT message_id FROM context_library_sources WHERE entry_id=? AND version=2 ORDER BY message_id").all(first.id).map(row=>row.message_id),["m1","m3"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_people WHERE entry_id=? AND version=2").get(first.id).n,1);
  job("j3","organize",[],[{...target,version:2}],2);
  commitContextLibraryPlan(db,"j3",{operations:[{type:"forget",target:first.id,version:2}]});
  assert.equal(db.prepare("SELECT status FROM context_library_entries WHERE id=?").get(first.id).status,"forgotten");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_versions WHERE entry_id=?").get(first.id).n,3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,3);
});

test("a stale snapshot or invalid proposal rolls back without consuming source records",t=>{
  const {db,message,job}=fixture(t), m1=message("m1"),m2=message("m2");
  job("j1","synthesize",[m1,m2],[],0);
  assert.throws(()=>commitContextLibraryPlan(db,"j1",{operations:[{type:"omit",sources:["m1"]}]}),/INVALID_CONTEXT_PLAN/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries").get().n,0);
  db.prepare("UPDATE messages SET content='已修改' WHERE id='m1'").run();
  assert.throws(()=>commitContextLibraryPlan(db,"j1",{operations:[{type:"omit",sources:["m1","m2"]}]}),/CONTEXT_SOURCE_CHANGED/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n,2);
  db.prepare("UPDATE context_scopes SET revision=1 WHERE id='scope'").run();
  assert.throws(()=>commitContextLibraryPlan(db,"j1",{operations:[{type:"omit",sources:["m1","m2"]}]}),/CONTEXT_VERSION_CONFLICT/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n,2);
  assert.equal(db.prepare("SELECT status FROM context_library_jobs WHERE id='j1'").get().status,"processing");
});

test("deleting or changing a source invalidates dependent entries and does not block history deletion",t=>{
  const {db,message,job}=fixture(t),m1=message("m1"),m2=message("m2");
  job("j1","synthesize",[m1,m2],[],0);
  commitContextLibraryPlan(db,"j1",{operations:[
    {type:"create",sources:["m1"],content:`[[person:${m1.personRefs[0]}]]第一件事。`},
    {type:"create",sources:["m2"],content:"第二件事。"},
  ]});
  const before=db.prepare("SELECT revision FROM context_scopes WHERE id='scope'").get().revision;
  db.prepare("DELETE FROM messages WHERE id='m1'").run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='invalid'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n,1);
  assert.equal(db.prepare("SELECT revision FROM context_scopes WHERE id='scope'").get().revision,before+1);
  db.prepare("UPDATE messages SET content='已更正' WHERE id='m2'").run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='invalid'").get().n,2);
  assert.equal(db.prepare("SELECT active FROM context_records WHERE message_id='m2'").get().active,1);
});

test("invalidating a multi-source entry restores surviving raw sources",t=>{
  const {db,message,job}=fixture(t),m1=message("m1"),m2=message("m2");
  job("j1","synthesize",[m1,m2],[],0);
  commitContextLibraryPlan(db,"j1",{operations:[{type:"create",sources:["m1","m2"],content:"共同经历。"}]});
  db.prepare("DELETE FROM messages WHERE id='m1'").run();
  assert.equal(db.prepare("SELECT active FROM context_records WHERE message_id='m2'").get().active,1);
  assert.equal(db.prepare("SELECT status FROM context_library_entries").get().status,"invalid");
});


test("single-entry clearing preserves neighbors and rejects in-flight snapshots", t => {
  const {db,message,job}=fixture(t), m1=message("m1"),m2=message("m2"),m3=message("m3");
  job("initial","synthesize",[m1,m2],[],0);
  commitContextLibraryPlan(db,"initial",{operations:[{type:"create",sources:["m1"],content:"第一件事。"},{type:"create",sources:["m2"],content:"第二件事。"}]});
  const entries=db.prepare("SELECT id,version FROM context_library_entries ORDER BY content").all();
  const target=entries[0], neighbor=entries[1];
  const revision=db.prepare("SELECT revision FROM context_scopes WHERE id='scope'").get().revision;
  job("stale","synthesize",[m3],entries.map(e=>({id:e.id,version:e.version,conversationId:"conv",personRefs:[]})),revision);
  const coordinator=Object.assign(Object.create(ContextLibraryCoordinator.prototype), {db, wake() {}});
  coordinator.clearEntry(target.id);
  assert.equal(db.prepare("SELECT status FROM context_library_entries WHERE id=?").get(target.id).status,"forgotten");
  assert.equal(db.prepare("SELECT status FROM context_library_entries WHERE id=?").get(neighbor.id).status,"active");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_versions WHERE entry_id=?").get(target.id).n,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_sources WHERE entry_id=? AND version=2").get(target.id).n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,3);
  assert.equal(db.prepare("SELECT active FROM context_records WHERE message_id='m3'").get().active,1);
  assert.throws(()=>commitContextLibraryPlan(db,"stale",{operations:[{type:"create",sources:["m3"],content:"旧结果。"}]}),/CONTEXT_VERSION_CONFLICT/);
  coordinator.clearEntry(target.id);
  assert.throws(()=>coordinator.clearEntry("missing"),/NOT_FOUND/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n,1);
});
