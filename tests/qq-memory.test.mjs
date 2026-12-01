import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";

const event=(id,conversation="group-a",sender="alice",account="bot-secret",type="group")=>({channelId:"qq-bot",identityAccountId:account,conversationType:type,conversationId:conversation,senderId:sender,messageId:id,content:`事实 ${id}`,timestamp:new Date().toISOString()});
const until=async fn=>{for(let i=0;i<500;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,20));}assert.fail("condition not reached");};
const plan=xml=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]),target=/<summary id="([^"]+)" version="(\d+)"/.exec(xml);return JSON.stringify({operations:[target?{type:"update",target:target[1],version:Number(target[2]),sources,content:"更新经历"}:{type:"create",sources,content:"原有经历"}]});};
const configure=store=>{store.library.configure({...store.library.settings(),modelId:"test",capacity:2,autoOrganize:false});store.startContext();};

test("QQ delivered turns are deduplicated, scoped, attributed and revised",async t=>{
 const inputs=[],store=new ConversationService({chatContext:async()=>"",compressContext:async(_id,_prompt,xml)=>{inputs.push(xml);return plan(xml);}},":memory:");t.after(()=>store.close());configure(store);
 const a=event("one"),owner=qqKeys(a).conversationId,h=store.context.forQQ(a);await h.prepare();await h.saveReply("答复","pending");assert.equal(store.library.records(owner).length,1);
 await h.saveReply("答复","complete");const first=await until(()=>store.library.entriesForConversation(owner)[0]);await h.saveReply("答复","complete");assert.equal(store.library.entriesForConversation(owner).length,1);
 const b=event("two","group-a","bob");await store.context.forQQ(b).saveReply("答复二","complete");const updated=await until(()=>{const entry=store.library.entriesForConversation(owner)[0];return entry?.version===2&&entry;});
 assert.equal(updated.id,first.id);const sources=store.library.entrySources(first.id);assert.deepEqual(sources.map(x=>x.role),["user","assistant","user","assistant"]);assert.notEqual(sources[0].sender,sources[2].sender);assert.doesNotMatch(JSON.stringify(inputs),/alice|bob|group-a|bot-secret/);
 for(const other of [event("three","group-b"),event("four","group-a","alice","other"),event("five","private-a","alice","bot","private")]){await store.context.forQQ(other).saveReply("答复","complete");await until(()=>store.library.entriesForConversation(qqKeys(other).conversationId).length===1);}
 const web=store.create();assert.doesNotMatch(JSON.stringify(await store.context.forWeb(web.id).prepare("查询")),/原有经历|更新经历/);
 for(const status of ["pending","failed"]) {const msg=event(status);await store.context.forQQ(msg).saveReply("不可用",status);assert.ok(!store.library.records(owner).some(record=>record.content==="不可用"));}
});

test("file-backed raw records are synthesized after restart without loss",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"qq-context-restart-")),path=join(dir,"db.sqlite");let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
 const msg=event("restart");store=new ConversationService({chatContext:async()=>""},path);await store.context.forQQ(msg).saveReply("答复","complete");const owner=qqKeys(msg).conversationId;assert.equal(store.library.records(owner).length,2);store.close();
 store=new ConversationService({chatContext:async()=>"",compressContext:async(_id,_prompt,xml)=>plan(xml)},path);configure(store);await until(()=>store.library.entriesForConversation(owner).length===1);assert.equal(store.messages(owner).length,2);
});

test("an older pending reply gains verifiable origin when delivery completes",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"qq-pending-")),path=join(dir,"db.sqlite"),store=new ConversationService({chatContext:async()=>"",compressContext:async(_id,_prompt,xml)=>plan(xml)},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const msg=event("old-pending"),owner=qqKeys(msg).conversationId;await store.context.forQQ(msg).saveReply("答复","pending");const db=new DatabaseSync(path);db.prepare("UPDATE message_provenance SET event_key=NULL WHERE author_kind='agent'").run();db.close();configure(store);
 await store.context.forQQ(msg).saveReply("答复","complete");await until(()=>store.library.entriesForConversation(owner).length===1);const check=new DatabaseSync(path);const row=check.prepare("SELECT event_key FROM message_provenance WHERE author_kind='agent'").get();assert.equal(JSON.parse(row.event_key)[1],"old-pending");check.close();
});

test("an invalid QQ source does not expose data or block another conversation or Web",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"qq-isolation-")),path=join(dir,"db.sqlite"),inputs=[],store=new ConversationService({chatContext:async()=>"Web答复",compressContext:async(_id,_prompt,xml)=>{inputs.push(xml);return plan(xml);}},path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const bad=event("bad"),good=event("good","group-b");await store.context.forQQ(bad).saveReply("答复","complete");await store.context.forQQ(good).saveReply("答复","complete");
 const db=new DatabaseSync(path);db.prepare("UPDATE message_provenance SET provenance_kind='unknown' WHERE message_id=(SELECT id FROM messages WHERE conversation_id=? AND role='user')").run(qqKeys(bad).conversationId);db.close();
 const badId=qqKeys(bad).conversationId;
 assert.deepEqual(store.library.records(badId).map(row=>[row.role,row.content]),[["assistant","答复"]]);
 const web=store.create();await store.submit(web.id,randomUUID(),"Web独有");
 const cur=store.library.settings();
 store.library.configure({...cur,modelId:"test",capacity:4,triggerRatio:25,autoOrganize:false,planning:{...cur.planning,minRecords:1,minBytes:0}});store.startContext();
 await until(()=>store.library.entriesForConversation(qqKeys(good).conversationId).length===1 && store.library.entriesForConversation(badId).length===1 && store.library.entriesForConversation(web.id).length===1);
 const badEntries=store.library.entriesForConversation(badId);
 assert.equal(badEntries.length,1);
 for(const entry of badEntries)assert.deepEqual(store.library.entrySources(entry.id).map(source=>[source.role,source.content]),[["assistant","答复"]]);
 assert.doesNotMatch(JSON.stringify(inputs),/事实 bad/);assert.equal(store.messages(qqKeys(bad).conversationId).length,2);
 const qqInput=inputs.find(xml=>xml.includes("事实 good"));assert.doesNotMatch(qqInput,/Web独有|事实 bad/);const webInput=inputs.find(xml=>xml.includes("Web独有"));assert.doesNotMatch(webInput,/事实 good|事实 bad/);
});

test("model execution does not delay delivery and clearing in flight prevents resurrection",async t=>{
 let release,started=false,xml;const model={chatContext:async()=>"",compressContext:async(_id,_prompt,input)=>{xml=input;started=true;return await new Promise(resolve=>release=resolve);}};
 const store=new ConversationService(model,":memory:");t.after(()=>{release?.(plan(xml));store.close();});configure(store);const msg=event("race"),owner=qqKeys(msg).conversationId;
 await store.context.forQQ(msg).saveReply("答复","complete");await until(()=>started);store.library.clearConversation(owner);release(plan(xml));await new Promise(r=>setTimeout(r,100));assert.equal(store.library.entriesForConversation(owner).length,0);assert.equal(store.messages(owner).length,2);
});

for(const change of ["delete-source","delete-entry","change-version"])test(`in-flight ${change} cannot restore invalidated context`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),"qq-race-")),path=join(dir,"db.sqlite");let release,started=false,calls=0,held;
 const model={chatContext:async()=>"",compressContext:async(_id,_prompt,xml)=>{if(++calls===2){started=true;held=xml;return await new Promise(resolve=>release=resolve);}return plan(xml);}};
 const store=new ConversationService(model,path);t.after(()=>{release?.(plan(held));store.close();rmSync(dir,{recursive:true,force:true});});configure(store);
 const a=event("old"),owner=qqKeys(a).conversationId;await store.context.forQQ(a).saveReply("答复","complete");const entry=await until(()=>store.library.entriesForConversation(owner)[0]);const source=store.library.entrySources(entry.id)[0];
 await store.context.forQQ(event("new")).saveReply("答复","complete");await until(()=>started);const db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");
 if(change==="delete-source")db.prepare("DELETE FROM messages WHERE id=?").run(source.id);
 if(change==="delete-entry")db.prepare("DELETE FROM context_library_entries WHERE id=?").run(entry.id);
 if(change==="change-version")db.prepare("UPDATE context_library_entries SET version=version+1,content='外部更新' WHERE id=?").run(entry.id);
 db.close();release(plan(held));await until(()=>store.library.overview().jobs.some(job=>job.status==="failed"));
 if(change==="delete-source" || change==="delete-entry")assert.equal(store.library.entriesForConversation(owner).length,0);
 else {const check=new DatabaseSync(path);assert.equal(check.prepare("SELECT content FROM context_library_entries WHERE id=?").get(entry.id).content,"外部更新");check.close();}
 assert.ok(store.library.records(owner).some(record=>record.content.includes("事实 new")));
});

test("revoking a cross-channel grant prevents an already prepared context from being dispatched",async t=>{
 const store=new ConversationService({chatContext:async()=>""},":memory:");t.after(()=>store.close());const source=event("source"),owner=qqKeys(source).conversationId;store.recordQQ(source);const web=store.create(),grant=store.library.grant(owner,web.id),snapshot=await store.context.forWeb(web.id).prepare("查询");
 assert.match(JSON.stringify(snapshot.messages),/事实 source/);const observer=store.context.libraryDiagnostics.observe(store.library.access,web.id,"web",snapshot.selection);store.library.revokeGrant(grant.id);assert.throws(()=>observer(100),/CONTEXT_GRANT_REVOKED/);assert.doesNotMatch(JSON.stringify(await store.context.forWeb(web.id).prepare("查询")),/事实 source/);
});
