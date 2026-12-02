import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { migrateContextLibrary } from "../apps/server/dist/context-library-migration.js";
import { ContextLibraryCoordinator } from "../apps/server/dist/context-library-coordinator.js";
import { readLibraryEntries } from "../apps/server/dist/context-library-reader.js";
import { recordQQ, qqKeys } from "../apps/server/dist/history-provenance.js";
import { prepareLibraryQQContext } from "../apps/server/dist/context-library-prepare.js";
import { routeContextLibrary } from "../apps/server/dist/context-library-api.js";

async function until(get) {for(let i=0;i<400;i++){const result=get();if(result)return result;await sleep(20);}assert.fail("condition not reached");}
const qq=n=>({channelId:"qq-bot",identityAccountId:"bot",conversationType:"group",conversationId:"room",senderId:"alice",messageId:`m${n}`,timestamp:"2026-01-01T00:00:00Z",content:`第 ${n} 次活动：${"讨论项目安排。".repeat(30)}`});

test("scope capacity schedules real synthesis, automatic no-op backs off and manual organizing still works",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"context-coordinator-")),path=join(dir,"data.sqlite");
  let store=new ConversationService({chatContext:async()=>"ok"},path),db,coordinator;
  t.after(()=>{coordinator?.stop();try{db?.close();store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  store.recordQQ(qq(1));store.recordQQ(qq(2));store.close();store=undefined;
  db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");migrateContextLibrary(db);
  const scopeId=db.prepare("SELECT id FROM context_scopes").get().id;
  const settings=JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  settings.modelId="mock";settings.capacity=2;settings.organizeThreshold=1;settings.autoOrganize=true;
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));
  const inputs=[];
  coordinator=new ContextLibraryCoordinator(db,async(_id,_prompt,xml)=>{
    inputs.push(xml);
    if(!xml.includes("<short-term>")) return JSON.stringify({operations:[]});
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    const ref=/<message\b[^>]*\bsender="([^"]+)"/.exec(xml)?.[1];
    return JSON.stringify({operations:[{type:"create",sources,content:`[[person:${ref}]]讨论项目。`}]});
  });
  coordinator.start();
  await until(()=>db.prepare("SELECT count(*) AS n FROM context_library_jobs WHERE kind='organize' AND status='done'").get().n===1);
  const conversation=db.prepare("SELECT conversation_id AS id FROM context_scope_conversations WHERE scope_id=?").get(scopeId).id;
  assert.equal(readLibraryEntries(db,scopeId,conversation).length,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n,0);
  assert.equal(inputs.length,2);
  await sleep(1500);assert.equal(inputs.length,2);
  db.prepare("UPDATE context_scopes SET auto_organize=0,organize_threshold=999999 WHERE id=?").run(scopeId);
  const manual=coordinator.startOrganize(scopeId);assert.ok(manual);
  assert.equal(coordinator.startOrganize(scopeId),null);
  await until(()=>db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(manual)?.status==="done");
  const job=db.prepare("SELECT before_bytes AS beforeBytes,after_bytes AS afterBytes FROM context_library_jobs WHERE id=?").get(manual);
  assert.ok(job.beforeBytes>0);assert.equal(job.beforeBytes,job.afterBytes);assert.equal(inputs.length,3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,2);
});

test("a shared channel scope organizes each conversation separately without exposing another conversation",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"context-channel-")),path=join(dir,"data.sqlite");
  let store=new ConversationService({chatContext:async()=>"助手回复"},path),db,coordinator;
  t.after(()=>{coordinator?.stop();try{db?.close();store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const a=store.create(),b=store.create();
  await store.submit(a.id,randomUUID(),"第一会话内容");await store.submit(b.id,randomUUID(),"第二会话内容");
  store.close();store=undefined;db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");migrateContextLibrary(db);
  const settings=JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  settings.modelId="mock";settings.capacity=4;settings.triggerRatio=50;settings.autoOrganize=false;settings.organizeThreshold=999999;
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));
  const scopeId=db.prepare("SELECT id FROM context_scopes").get().id, inputs=[];
  coordinator=new ContextLibraryCoordinator(db,async(_model,_prompt,xml)=>{
    inputs.push(xml);
    if(!xml.includes("<short-term>")) return JSON.stringify({operations:[]});
    assert.ok(!(xml.includes("第一会话内容") && xml.includes("第二会话内容")));
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:xml.includes("第一会话内容") ? "第一会话经历" : "第二会话经历"}]});
  });
  coordinator.start();
  await until(()=>db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n===2);
  assert.ok(coordinator.startOrganize(scopeId));
  const organizeJob=await until(()=>db.prepare("SELECT id,attempts FROM context_library_jobs WHERE kind='organize' AND status='done'").get());
  assert.equal(organizeJob.attempts,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_attempts WHERE job_id=? AND status='done'").get(organizeJob.id).n,2);
  const organized=inputs.filter(xml=>!xml.includes("<short-term>"));
  assert.equal(organized.length,2);
  for(const xml of organized) assert.ok(!(xml.includes("第一会话经历") && xml.includes("第二会话经历")));
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_scope_conversations WHERE organize_requested=1").get().n,0);
});

test("later source batches update the same episode, QQ conversations share channel capacity without leaking, and custom starcores can still subdivide",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"context-incremental-")),path=join(dir,"data.sqlite");
  let store=new ConversationService({chatContext:async()=>"ok"},path),db,coordinator;
  t.after(()=>{coordinator?.stop();try{db?.close();store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  store.recordQQ(qq(1));store.recordQQ(qq(2));store.close();store=undefined;
  db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");migrateContextLibrary(db);
  const scopeId=db.prepare("SELECT id FROM context_scopes").get().id, conversationId=qqKeys(qq(1)).conversationId;
  const settings=JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  settings.modelId="mock";settings.capacity=2;settings.autoOrganize=false;
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));
  coordinator=new ContextLibraryCoordinator(db,async(_model,_prompt,xml)=>{
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    const ref=/<message\b[^>]*\bsender="([^"]+)"/.exec(xml)?.[1];
    const target=/<summary id="([^"]+)" version="(\d+)"/.exec(xml);
    return JSON.stringify({operations:[target
      ? {type:"update",target:target[1],version:Number(target[2]),sources,content:`[[person:${ref}]]完成项目。`}
      : {type:"create",sources,content:`[[person:${ref}]]开始项目。`}]});
  });
  coordinator.start();
  const first=await until(()=>readLibraryEntries(db,scopeId,conversationId)[0]);
  recordQQ(db,qq(3));recordQQ(db,qq(4));coordinator.wake();
  const updated=await until(()=>{const entry=readLibraryEntries(db,scopeId,conversationId)[0];return entry?.version===2 && entry;});
  assert.equal(updated.id,first.id);assert.match(updated.content,/完成项目/);
  const call=(method,pathname,body)=>routeContextLibrary({request:{method,headers:{"content-type":"application/json"}},pathname,query:new URLSearchParams(),library:coordinator,readBody:async()=>body});
  const listed=await call("GET",`/api/v1/context/scopes/${scopeId}/entries`);
  assert.equal(listed.status,200);assert.equal(listed.body.entries[0].id,first.id);
  assert.doesNotMatch(JSON.stringify(listed.body),/\[\[person:|alice/);
  assert.equal((await call("PUT",`/api/v1/context/scopes/${scopeId}/settings`,{capacity:0,organizeThreshold:null,autoOrganize:null})).status,400);
  assert.equal((await call("GET",`/api/v1/context/entries/${first.id}/history`)).body.versions.length,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_sources WHERE entry_id=? AND version=2").get(first.id).n,4);
  const other={...qq(5),identityAccountId:"other-bot"};recordQQ(db,other);
  const otherScope=db.prepare("SELECT scope_id AS id FROM context_scope_conversations WHERE conversation_id=?").get(qqKeys(other).conversationId).id;
  assert.notEqual(otherScope,scopeId);
  // Core retains Context Scope extension capability for future starcores declaring subdivided strategies.
  db.prepare("INSERT INTO conversations(id,title,source,created_at,updated_at,starcore_id,channel_id,scope_id) VALUES('ext-c1','扩展会话','ext-ch','2026-01-01','2026-01-01','ext-sc','ext-ch','ext-c1')").run();
  db.prepare("INSERT INTO conversations(id,title,source,created_at,updated_at,starcore_id,channel_id,scope_id) VALUES('ext-c2','扩展会话2','ext-ch','2026-01-01','2026-01-01','ext-sc','ext-ch','ext-c2')").run();
  const extScope1=coordinator.bindConversation({channelId:"ext-ch",starcoreId:"ext-sc",instanceId:"inst-1",conversationId:"ext-c1"},"conversation");
  const extScope2=coordinator.bindConversation({channelId:"ext-ch",starcoreId:"ext-sc",instanceId:"inst-1",conversationId:"ext-c2"},"conversation");
  assert.notEqual(extScope1,extScope2);
  const current=qq(6),snapshot=prepareLibraryQQContext(db,current,2),history=snapshot.messages[1].content;
  assert.match(history,/<long-term><summary><person ref=/);
  assert.match(history,/第 5 次活动/);
  assert.doesNotMatch(history,/level=|other-bot/);
  assert.equal(snapshot.messages.at(-1).content,current.content);
  assert.deepEqual(snapshot.selectedEntryIds,[first.id]);
  coordinator.clearConversation(conversationId);
  assert.equal(readLibraryEntries(db,scopeId,conversationId).length,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE conversation_id IN (?,?)").get(conversationId,qqKeys(other).conversationId).n,6);
  assert.equal(db.prepare("SELECT status FROM context_library_entries WHERE id=?").get(first.id).status,"forgotten");
  const versions=coordinator.entryHistory(first.id);
  assert.deepEqual(versions.map(item=>item.version),[3,2,1]);
  assert.ok(versions.every(item=>item.sourceAvailable && !item.content.includes("[[person:")));
  assert.equal(coordinator.entrySources(first.id,2).length,4);
  const archive=await call("GET",`/api/v1/context/scopes/${scopeId}/archive`);
  assert.equal(archive.status,200);assert.equal(archive.body.entries[0].status,"forgotten");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE conversation_id=? AND active=1").get(qqKeys(other).conversationId).n,1);
});

test("an in-flight snapshot conflict leaves the raw window and existing library untouched",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"context-conflict-")),path=join(dir,"data.sqlite");
  let store=new ConversationService({chatContext:async()=>"ok"},path),db,coordinator,release;
  t.after(()=>{release?.();coordinator?.stop();try{db?.close();store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  store.recordQQ(qq(1));store.recordQQ(qq(2));store.close();store=undefined;
  db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");migrateContextLibrary(db);
  const settings=JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  settings.modelId="mock";settings.capacity=4;settings.triggerRatio=50;settings.autoOrganize=false;
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));
  let calls=0;
  coordinator=new ContextLibraryCoordinator(db,async(_model,_prompt,xml)=>{
    if(++calls===1)await new Promise(resolve=>release=resolve);
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:"记录经历。"}]});
  });
  coordinator.start();await until(()=>release);
  const original=db.prepare("SELECT id FROM messages ORDER BY sequence LIMIT 1").get().id;
  db.prepare("UPDATE messages SET content='来源内容改变' WHERE id=?").run(original);
  recordQQ(db,qq(3));
  release();
  const failed=await until(()=>db.prepare("SELECT id FROM context_library_jobs WHERE status='failed' AND error='CONTEXT_SOURCE_CHANGED'").get());
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n,3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries").get().n,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,3);
  coordinator.retry(failed.id);
  await until(()=>db.prepare("SELECT 1 FROM context_library_jobs WHERE status='done' AND kind='synthesize'").get());
  assert.equal(db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(failed.id).status,"done");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n,3);
});

test("clearing an episode replans an in-flight synthesis under the same task", async t => {
  const dir = mkdtempSync(join(tmpdir(), "context-clear-in-flight-"));
  const path = join(dir, "data.sqlite");
  const store = new ConversationService({ chatContext: async () => "ok" }, path);
  store.recordQQ(qq(1));
  store.recordQQ(qq(2));
  store.close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  migrateContextLibrary(db);
  const settings = JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  Object.assign(settings, { modelId: "mock", capacity: 2, autoOrganize: false });
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));

  const inputs = [];
  let release;
  const coordinator = new ContextLibraryCoordinator(db, async (_model, _prompt, xml) => {
    inputs.push(xml);
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match => match[1]);
    if (inputs.length === 2) {
      const target = /<summary id="([^"]+)" version="(\d+)"/.exec(xml);
      assert.ok(target);
      await new Promise(resolve => { release = resolve; });
      return JSON.stringify({ operations: [{ type: "update", target: target[1], version: Number(target[2]), sources, content: "旧快照不应写入。" }] });
    }
    const content = inputs.length === 1 ? "即将清除的长期经历。" : "根据新消息重新规划。";
    return JSON.stringify({ operations: [{ type: "create", sources, content }] });
  });
  t.after(() => {
    release?.();
    coordinator.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  coordinator.start();
  const entry = await until(() => db.prepare("SELECT id FROM context_library_entries WHERE status='active'").get());
  recordQQ(db, qq(3));
  recordQQ(db, qq(4));
  coordinator.wake();
  await until(() => release);
  const task = db.prepare("SELECT id FROM context_library_jobs WHERE kind='synthesize' AND status='processing'").get();
  coordinator.clearEntry(entry.id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE active=1").get().n, 2);
  release();
  await until(() => db.prepare("SELECT status FROM context_library_jobs WHERE id=?").get(task.id)?.status === "done");

  assert.equal(inputs.length, 3);
  assert.ok(inputs[1].includes(entry.id));
  assert.ok(!inputs[2].includes(entry.id));
  assert.ok(!inputs[2].includes("即将清除的长期经历"));
  assert.deepEqual(db.prepare("SELECT status,error FROM context_library_attempts WHERE job_id=? ORDER BY attempt_number").all(task.id)
    .map(row => [row.status, row.error]), [["cancelled", "CONTEXT_VERSION_CONFLICT"], ["done", null]]);
  assert.deepEqual(db.prepare("SELECT content FROM context_library_entries WHERE status='active'").all().map(row => row.content), ["根据新消息重新规划。"]);
  assert.equal(db.prepare("SELECT status FROM context_library_entries WHERE id=?").get(entry.id).status, "forgotten");
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_library_job_failures WHERE job_id=?").get(task.id).n, 0);
});

test("large manual organization processes every entry in bounded batches without looping",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"context-organize-batches-")),path=join(dir,"data.sqlite");
  let store=new ConversationService({chatContext:async()=>"ok"},path),db,coordinator;
  t.after(()=>{coordinator?.stop();try{db?.close();store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  for(let n=1;n<=4;n++)store.recordQQ(qq(n));
  store.close();store=undefined;db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");migrateContextLibrary(db);
  const scopeId=db.prepare("SELECT id FROM context_scopes").get().id;
  const settings=JSON.parse(db.prepare("SELECT value FROM agent_settings WHERE key='context.library.v1'").get().value);
  settings.modelId="mock";settings.capacity=4;settings.autoOrganize=false;
  settings.planning={minRecords:1,minBytes:0,maxWaitMs:1000,maxRecords:50,maxInputBytes:4096,maxGapMs:1800000};
  db.prepare("UPDATE agent_settings SET value=? WHERE key='context.library.v1'").run(JSON.stringify(settings));
  const organized=[];
  coordinator=new ContextLibraryCoordinator(db,async(_id,_prompt,xml)=>{
    if(!xml.includes("<short-term>")) {
      const ids=[...xml.matchAll(/<summary id="([^"]+)"/g)].map(match=>match[1]);
      assert.ok(Buffer.byteLength(xml)<=4096);organized.push(...ids);return JSON.stringify({operations:[]});
    }
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:sources.map((id,index)=>({type:"create",sources:[id],content:`经历${index}：${"记录".repeat(400)}`}))});
  });
  coordinator.start();
  await until(()=>db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active'").get().n===4);
  assert.ok(coordinator.startOrganize(scopeId));
  await until(()=>db.prepare("SELECT count(*) AS n FROM context_scope_conversations WHERE organize_requested=1").get().n===0);
  const expected=db.prepare("SELECT id FROM context_library_entries WHERE status='active' ORDER BY id").all().map(row=>row.id);
  assert.deepEqual([...organized].sort(),expected);
  assert.equal(new Set(organized).size,4);
  await sleep(1200);assert.equal(organized.length,4);
});

test("invalidated records in a shared scope do not inflate counts or starve eligible conversations",async t=>{
  const inputs=[];
  const store=new ConversationService({chatContext:async()=>"确认回复",compressContext:async(_id,_prompt,xml)=>{
    inputs.push(xml);
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:xml.includes("第二会话") ? "第二会话经历" : "独立回复经历"}]});
  }},":memory:");
  t.after(()=>store.close());
  const first=store.create("第一会话"),second=store.create("第二会话");
  await store.submit(first.id,randomUUID(),"失效用户消息");
  const badUser=store.messages(first.id).find(row=>row.role==="user");
  store.db.prepare("UPDATE message_provenance SET provenance_kind='unknown' WHERE message_id=?").run(badUser.id);
  assert.equal(store.library.overview().scopes[0].shortCount,1);
  await store.submit(second.id,randomUUID(),"第二会话有效消息");
  const cur=store.library.settings();
  store.library.configure({...cur,modelId:"mock",capacity:4,triggerRatio:25,autoOrganize:false,planning:{...cur.planning,minRecords:1,minBytes:0}});
  store.startContext();
  await until(()=>store.library.entriesForConversation(first.id).length===1 && store.library.entriesForConversation(second.id).length===1);
  assert.equal(store.library.overview().scopes[0].shortCount,0);
  assert.doesNotMatch(JSON.stringify(inputs),/失效用户消息/);
  assert.deepEqual(store.library.entrySources(store.library.entriesForConversation(first.id)[0].id).map(row=>[row.role,row.content]),[["assistant","确认回复"]]);
});

test("QQ groups get independent scopes while private chats use QQ default scope without cross-conversation leakage",async t=>{
  const inputs=[];
  const store=new ConversationService({chatContext:async()=>"收到",compressContext:async(_id,_prompt,xml)=>{
    inputs.push(xml);
    assert.ok(!(xml.includes("研发群消息") && xml.includes("私聊消息")));
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:xml.includes("研发群消息") ? "研发群经历" : "私聊经历"}]});
  }},":memory:");
  t.after(()=>store.close());
  store.library.configure({...store.library.settings(),modelId:"mock",capacity:2,autoOrganize:false});
  const nowIso=new Date().toISOString();
  const groupMsg={channelId:"qq-bot",identityAccountId:"bot",conversationType:"group",conversationId:"room-a",senderId:"u1",messageId:"gm1",timestamp:nowIso,content:`研发群消息：${"详细里程碑与接口联调方案说明。".repeat(8)}`};
  const privMsg={channelId:"qq-bot",identityAccountId:"bot",conversationType:"private",conversationId:"user-b",senderId:"u2",messageId:"pm1",timestamp:nowIso,content:"私聊消息"};
  store.recordQQ(groupMsg,"研发群回复");
  store.recordQQ(privMsg);
  const qqChannel=store.library.overview().channels.find(c=>c.channelId==="qq-bot");
  assert.equal(qqChannel.scopes.length,2);
  assert.equal(qqChannel.shortCount,3);
  assert.equal(qqChannel.capacity,4);
  store.startContext();
  const groupConvId=qqKeys(groupMsg).conversationId,privConvId=qqKeys(privMsg).conversationId;
  await until(()=>store.library.entriesForConversation(groupConvId).length===1);
  // Group scope synthesized its 2 records, while QQ default scope retains privMsg untouched!
  assert.equal(store.library.overview().channels.find(c=>c.channelId==="qq-bot").shortCount,1);
  assert.equal(store.library.records(privConvId).length,1);
  const groupPrepared=await store.context.forQQ({...groupMsg,messageId:"gm2",content:"后续提问"}).prepare();
  assert.match(JSON.stringify(groupPrepared.messages),/研发群经历/);
  assert.match(JSON.stringify(groupPrepared.messages),/私聊消息/);
  assert.doesNotMatch(JSON.stringify(groupPrepared.messages),/room-a|user-b|u1|u2/);
});
