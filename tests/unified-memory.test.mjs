import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";
import { setTimeout as sleep } from "node:timers/promises";

const event=(id,room="group-a",bot="bot-a",type="group")=>({channelId:"qq-bot",identityAccountId:bot,conversationType:type,conversationId:room,senderId:"sender-a",messageId:id,content:`QQ秘密 ${id}`,timestamp:new Date().toISOString()});
const until=async fn=>{for(let i=0;i<500;i++){const x=fn();if(x)return x;await sleep(20);}assert.fail("condition not reached");};

test("Web, groups, private chats and Bot instances remain isolated unless explicitly granted",async t=>{
 const store=new ConversationService({chatContext:async()=>"回复"},":memory:");t.after(()=>store.close());const web=store.create();await store.submit(web.id,randomUUID(),"Web 私有历史");
 const group=event("group"),other=event("other","group-b"),bot=event("bot","group-a","bot-b"),priv=event("private","private-a","bot-a","private");for(const msg of [group,other,bot,priv])store.recordQQ(msg);
 const groupId=qqKeys(group).conversationId,webSnapshot=await store.context.forWeb(web.id).prepare("Web 请求");assert.doesNotMatch(JSON.stringify(webSnapshot.messages),/QQ秘密/);
 for(const msg of [group,other,bot,priv]){const current={...msg,messageId:`next-${msg.messageId}`,content:"当前"},snapshot=await store.context.forQQ(current).prepare();assert.match(JSON.stringify(snapshot.messages),new RegExp(`QQ秘密 ${msg.messageId}`));assert.doesNotMatch(JSON.stringify(snapshot.messages),/Web 私有历史/);}
 store.library.grant(web.id,groupId);const shared=await store.context.forQQ({...group,messageId:"granted",content:"查询"}).prepare();assert.match(JSON.stringify(shared.messages),/Web 私有历史/);assert.doesNotMatch(JSON.stringify(shared.messages),/QQ秘密 other|QQ秘密 bot|QQ秘密 private/);
});

test("invalid and deleted source data cannot be injected through a grant",async t=>{
 const store=new ConversationService({chatContext:async()=>"回复"},":memory:");t.after(()=>store.close());const web=store.create();await store.submit(web.id,randomUUID(),"不应恢复的 Web 内容");const msg=event("qq"),owner=qqKeys(msg).conversationId;store.recordQQ(msg);const grant=store.library.grant(web.id,owner);
 let snapshot=await store.context.forQQ({...msg,messageId:"before",content:"查询"}).prepare();assert.match(JSON.stringify(snapshot.messages),/不应恢复的 Web 内容/);store.delete(web.id);
 snapshot=await store.context.forQQ({...msg,messageId:"after",content:"查询"}).prepare();assert.doesNotMatch(JSON.stringify(snapshot.messages),/不应恢复的 Web 内容/);assert.ok(store.library.grants().some(item=>item.id===grant.id && item.revokedAt));
});

test("a model cannot promote repeated or foreign background into unrelated source evidence",async t=>{
 let foreign;const model={chatContext:async()=>"答复",compressContext:async(_id,_prompt,xml)=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);return JSON.stringify({operations:[{type:"create",sources:[...sources,foreign],content:"伪造来源"}]});}};
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());const source=store.create(),target=store.create();await store.submit(source.id,randomUUID(),"仅来源的内容");foreign=store.messages(source.id)[0].id;
 await store.submit(target.id,randomUUID(),"目标内容");store.library.configure({...store.library.settings(),modelId:"test",capacity:2,autoOrganize:false});store.startContext();
 await until(()=>store.library.overview().jobs.some(job=>job.error==="INVALID_CONTEXT_PLAN"));assert.equal(store.library.entriesForConversation(target.id).length,0);assert.equal(store.library.records(target.id).length,2);assert.equal(store.messages(source.id).length,2);
});

test("legacy range-only summaries remain stored but are not injected as verified context",async t=>{
 const store=new ConversationService({chatContext:async()=>"答复"},":memory:");t.after(()=>store.close());const web=store.create();await store.submit(web.id,randomUUID(),"历史资料");
 store.db.prepare("INSERT INTO global_context_entries(id,owner,topic,content,created_at,updated_at,version) VALUES('legacy','web:default','旧主题','旧摘要秘密','2026','2026',1)").run();
 assert.equal(store.db.prepare("SELECT content FROM global_context_entries WHERE id='legacy'").get().content,"旧摘要秘密");const snapshot=await store.context.forWeb(web.id).prepare("查询");assert.doesNotMatch(JSON.stringify(snapshot.messages),/旧摘要秘密/);
});
