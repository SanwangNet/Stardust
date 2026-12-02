import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";

const event=(id,content="猫 当前",conversation="group-secret",sender="sender-alice",account="bot-secret",type="group")=>({channelId:"qq-bot",identityAccountId:account,conversationType:type,conversationId:conversation,senderId:sender,messageId:id,content,timestamp:new Date().toISOString()});
const until=async fn=>{for(let i=0;i<500;i++){const x=fn();if(x)return x;await sleep(20);}assert.fail("condition not reached");};
const model={chatContext:async()=>"回复",compressContext:async(_model,_prompt,xml)=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);return JSON.stringify({operations:[{type:"create",sources,content:"猫喜欢吃鱼，sender-alice 参加讨论。"}]});}};
const configure=store=>{store.library.configure({...store.library.settings(),modelId:"test",capacity:2,autoOrganize:false});store.startContext();};

for(const mode of ["memory","file"])test(`QQ context remains source-scoped and hides platform identifiers (${mode})`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),"qq-context-library-")),path=mode==="memory"?":memory:":join(dir,"db.sqlite"),store=new ConversationService(model,path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});configure(store);
 const old=event("old","猫原始消息"),owner=qqKeys(old).conversationId;store.recordQQ(old,"收到");
 const entry=await until(()=>store.library.entriesForConversation(owner)[0]);store.library.configure({...store.library.settings(),modelId:""});
 const result=await store.context.forQQ(event("current","猫喜欢什么")).prepare(),text=JSON.stringify(result.messages);
 assert.deepEqual(result.selectedEntryIds,[entry.id]);assert.match(text,/猫喜欢吃鱼/);assert.match(text,/\[已隐藏\]/);assert.doesNotMatch(text,/sender-alice|bot-secret|group-secret/);assert.equal(result.messages.at(-1).content,"猫喜欢什么");
 for(const other of [event("other","猫","other-group"),event("other","猫","group-secret","sender-alice","other-bot"),event("other","猫","private-secret","sender-alice","bot-secret","private")]){
   const snapshot=await store.context.forQQ(other).prepare();assert.deepEqual(snapshot.selectedEntryIds,[entry.id]);assert.match(JSON.stringify(snapshot.messages),/猫喜欢吃鱼/);assert.doesNotMatch(JSON.stringify(snapshot.messages),/sender-alice|bot-secret|group-secret|other-group|other-bot|private-secret/);
 }
 const web=store.create();const webPrepared=await store.context.forWeb(web.id).prepare("猫");assert.match(JSON.stringify(webPrepared),/猫喜欢吃鱼/);assert.doesNotMatch(JSON.stringify(webPrepared),/sender-alice|bot-secret|group-secret/);
});

test("invalidated source data cannot be injected as a trusted long-term entry",async t=>{
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());configure(store);const msg=event("old","待变更的猫"),id=qqKeys(msg).conversationId;store.recordQQ(msg,"收到");
 const entry=await until(()=>store.library.entriesForConversation(id)[0]);store.library.configure({...store.library.settings(),modelId:""});
 const source=store.library.entrySources(entry.id).find(row=>row.role==="user");store.db.prepare("UPDATE messages SET content=? WHERE id=?").run("修改后的原文",source.id);
 const snapshot=await store.context.forQQ(event("new","继续")).prepare();assert.deepEqual(snapshot.selectedEntryIds,[]);assert.doesNotMatch(JSON.stringify(snapshot.messages),/猫喜欢吃鱼/);assert.match(JSON.stringify(snapshot.messages),/修改后的原文/);
});

test("person associations keep conversation-scoped aliases while sharing global context",async t=>{
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());const meta={observedAt:"2026-01-01T00:00:00Z",source:"test"};
 const observe=(room,sender)=>store.people.observeSpaceMember({space:{providerId:"qq",accountId:"bot-secret",spaceType:"group",externalId:room,...meta},identity:{identityType:"qq_group_member",scopeKind:"space",externalId:sender,...meta},membership:meta});
 const a=observe("group-secret","sender-alice"),b=observe("other-group","sender-alice");store.people.reassignIdentity(b.identity.id,a.identity.personId,0,"确认身份");
 configure(store);store.recordQQ(event("a","猫原始消息"),"收到");await until(()=>store.library.entriesForConversation(qqKeys(event("a")).conversationId).length);
 const snapshot=await store.context.forQQ(event("other","猫","other-group")).prepare();assert.equal(snapshot.selectedEntryIds.length,1);assert.match(JSON.stringify(snapshot.messages),/猫喜欢吃鱼/);assert.doesNotMatch(JSON.stringify(snapshot.messages),new RegExp(`sender-alice|group-secret|other-group|bot-secret|${a.identity.personId}`));
});

test("administration lists scoped entries and blocks cross-origin requests",async t=>{
 const store=new ConversationService(model,":memory:");configure(store);const msg=event("admin"),owner=qqKeys(msg).conversationId;store.recordQQ(msg,"收到");await until(()=>store.library.entriesForConversation(owner).length);
 const app=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[]},modelService:model,conversationService:store});app.listen(0,"127.0.0.1");await once(app,"listening");
 t.after(async()=>{app.closeAllConnections();await new Promise(resolve=>app.close(resolve));});const origin=`http://127.0.0.1:${app.address().port}`,data=await (await fetch(`${origin}/api/v1/context`)).json();
 const scope=data.scopes.find(item=>item.conversations.some(conversation=>conversation.id===owner));assert.ok(scope);const entries=await (await fetch(`${origin}/api/v1/context/scopes/${scope.id}/entries`)).json();assert.match(entries.entries[0].content,/猫喜欢吃鱼/);assert.doesNotMatch(JSON.stringify(entries),/sender-alice|bot-secret|group-secret/);
 assert.equal((await fetch(`${origin}/api/v1/context`,{headers:{origin:"https://evil.test"}})).status,403);const web=store.create();assert.match(JSON.stringify(await store.context.forWeb(web.id).prepare("猫")),/猫喜欢吃鱼/);
});
