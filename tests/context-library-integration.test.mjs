import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";

async function until(get) {for(let i=0;i<400;i++){const value=get();if(value)return value;await sleep(20);}assert.fail("condition not reached");}

test("the formal library service synthesizes Web context and supports control-plane organization",async t=>{
  const inputs=[],replies=[];
  const model={chatContext:async messages=>{replies.push(messages);return "助手回复";},compressContext:async(_id,_prompt,xml)=>{
    inputs.push(xml);
    if(!xml.includes("<short-term>"))return JSON.stringify({operations:[]});
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:"讨论了项目计划。"}]});
  }};
  const store=new ConversationService(model,":memory:",48000,50,{contextFlow:{enabled:true}});
  const app=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[]},modelService:model,conversationService:store});
  app.listen(0,"127.0.0.1");await once(app,"listening");
  t.after(async()=>{app.closeAllConnections();await new Promise(resolve=>app.close(resolve));});
  const origin=`http://127.0.0.1:${app.address().port}`;
  const script=await fetch(origin+"/context-library-ui.js");
  assert.equal(script.status,200);assert.match(await script.text(),/initializeContextLibraryUI/);
  const settings={...store.library.settings(),modelId:"mock",capacity:2,autoOrganize:false};
  const put=(header)=>fetch(origin+"/api/v1/context/settings",{method:"PUT",headers:{origin:header,"content-type":"application/json"},body:JSON.stringify(settings)});
  assert.equal((await put("https://other.test")).status,403);
  assert.equal((await put(origin)).status,200);
  const a=store.create(),b=store.create();
  store.startContext();
  await store.submit(a.id,randomUUID(),"讨论项目计划");
  await until(()=>store.library.entriesForConversation(a.id).length===1);
  const snapshot=await store.context.forWeb(a.id).prepare("下一步是什么？");
  assert.match(JSON.stringify(snapshot.messages),/讨论了项目计划/);
  assert.doesNotMatch(JSON.stringify(snapshot.messages),/level=/);
  assert.equal(snapshot.messages.at(-1).content,"下一步是什么？");
  assert.doesNotMatch(JSON.stringify((await store.context.forWeb(b.id).prepare("你好")).messages),/讨论了项目计划/);
  const overview=await (await fetch(origin+"/api/v1/context")).json();
  assert.equal(overview.scopes.length,1);
  const scope=overview.scopes[0].id;
  const scopeSettings=await fetch(`${origin}/api/v1/context/scopes/${scope}/settings`,{method:"PUT",headers:{origin,"content-type":"application/json"},body:JSON.stringify({capacity:1,organizeThreshold:null,autoOrganize:false})});
  assert.equal(scopeSettings.status,200);
  assert.equal(store.library.capacityForConversation(a.id),1);
  const organize=await fetch(`${origin}/api/v1/context/scopes/${scope}/organize`,{method:"POST",headers:{origin}});
  assert.equal(organize.status,202);
  const {jobId}=await organize.json();
  await until(()=>store.library.overview().jobs.some(job=>job.id===jobId && job.status==="done"));
  assert.ok(inputs.some(xml=>!xml.includes("<short-term>")));
  assert.equal((await fetch(`${origin}/api/v1/context/conversations/${a.id}`,{method:"DELETE",headers:{origin}})).status,200);
  assert.equal(store.library.entriesForConversation(a.id).length,0);
  assert.equal(store.messages(a.id).length,2);
});

test("QQ worker reads the library without leaking another bot or exposing platform IDs",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"stardust-library-worker-"));
  const store=new ConversationService({chatContext:async()=>"ok"},join(dir,"db.sqlite"),48000,50);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const message=(n,bot="bot-secret")=>({channelId:"qq-bot",identityAccountId:bot,conversationType:"group",conversationId:"group-secret",senderId:"person-secret",senderName:"小白",messageId:`event-${n}`,timestamp:"2026-01-01T00:00:00Z",content:`项目进度 ${n}`});
  await store.context.forQQ(message(1)).observe();
  await store.context.forQQ(message(2,"other-secret")).observe();
  const current=message(3),snapshot=await store.context.forQQ(current).prepare();
  assert.match(JSON.stringify(snapshot.messages),/小白/);
  assert.match(JSON.stringify(snapshot.messages),/项目进度 1/);
  assert.doesNotMatch(JSON.stringify(snapshot.messages),/bot-secret|group-secret|person-secret|other-secret|项目进度 2|level=/);
  assert.equal(snapshot.messages.at(-1).content,current.content);
  assert.notEqual(store.library.access.scopeForConversation(qqKeys(message(1)).conversationId),store.library.access.scopeForConversation(qqKeys(message(2,"other-secret")).conversationId));
});

test("closing during synthesis safely recovers the fixed task after restart",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"stardust-library-restart-")),path=join(dir,"db.sqlite");
  let started=false,store=new ConversationService({chatContext:async()=>"回复",compressContext:async()=>{started=true;return new Promise(()=>{});}},path,48000,50);
  t.after(()=>{try{store?.close();}catch{}rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const conversation=store.create();
  store.library.configure({...store.library.settings(),modelId:"mock",capacity:2,autoOrganize:false});
  store.startContext();await store.submit(conversation.id,randomUUID(),"原始记录");
  await until(()=>started);
  store.close();store=undefined;
  await sleep(20);
  const model={chatContext:async()=>"回复",compressContext:async(_id,_prompt,xml)=>{
    const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
    return JSON.stringify({operations:[{type:"create",sources,content:"保留的经历"}]});
  }};
  store=new ConversationService(model,path,48000,50);
  store.startContext();
  await until(()=>store.library.entriesForConversation(conversation.id).length===1);
  assert.equal(store.messages(conversation.id).length,2);
});

test("a revoked cross-channel grant blocks Web model dispatch after context preparation",async t=>{
  const model={chatContext:async()=>assert.fail("revoked data must not be sent")};
  const store=new ConversationService(model,":memory:",48000,50);
  t.after(()=>store.close());
  const web=store.create();
  const message={channelId:"qq-bot",identityAccountId:"bot-private",conversationType:"group",conversationId:"group-private",senderId:"person-private",senderName:"小白",messageId:"one",timestamp:"2026-01-01T00:00:00Z",content:"已授权的来源内容"};
  await store.context.forQQ(message).observe();
  const source=qqKeys(message).conversationId,grant=store.library.grant(source,web.id);
  const prepared=await store.context.forWeb(web.id).prepare("提问");
  assert.match(JSON.stringify(prepared.messages),/已授权的来源内容/);
  assert.doesNotMatch(JSON.stringify(prepared.messages),/bot-private|group-private|person-private/);
  await assert.rejects(store.submit(web.id,randomUUID(),"提问",false,async(_context,_activity,_evidence,observer)=>{
    store.library.revokeGrant(grant.id);observer(100);assert.fail("revoked dispatch must fail");
  }),error=>error.code==="CONTEXT_GRANT_REVOKED");
  assert.equal(store.messages(web.id).length,1);
  assert.doesNotMatch(JSON.stringify((await store.context.forWeb(web.id).prepare("再次提问")).messages),/已授权的来源内容/);
});

test("the Web snapshot revision changes when an active record is edited in place",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"stardust-library-revision-")),path=join(dir,"db.sqlite");
  const store=new ConversationService({chatContext:async()=>"回复"},path,48000,50);
  const db=new DatabaseSync(path);
  t.after(()=>{db.close();store.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const conversation=store.create();await store.submit(conversation.id,randomUUID(),"原始内容");
  const before=store.library.version(conversation.id);
  db.prepare("UPDATE messages SET content=? WHERE conversation_id=? AND role='user'").run("修改后的内容",conversation.id);
  const after=store.library.version(conversation.id);
  assert.notEqual(before,after);
  assert.match(after,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(after,/内容/);
});
