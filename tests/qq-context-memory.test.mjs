import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { ConversationService } from '../apps/server/dist/conversation.js';
import { createStardustServer } from '../apps/server/dist/app.js';
import { qqKeys } from '../apps/server/dist/history-provenance.js';
import { assembleQQMemory } from '../apps/server/dist/context-assembler.js';

const event=(id,content='猫 当前',conversation='group-secret',sender='sender-alice',account='bot-secret',type='group')=>({channelId:'qq-bot',identityAccountId:account,conversationType:type,conversationId:conversation,senderId:sender,messageId:id,content,timestamp:new Date().toISOString()});
function seed(store,msg,topic,content) {
 store.recordQQ(msg,'收到');const id=qqKeys(msg).conversationId,source=store.messages(id).find(m=>m.role==='user' && m.requestId===qqKeys(msg).eventKey);
 return store.globalContext.createMemory({owner:id,topic,content,subject:{kind:'conversation',id},visibility:{kind:'conversation',conversationId:id},messageIds:[source.id]});
}

for(const mode of ['memory','file']) test(`QQ memory is scoped, selected and member identifiers are protected (${mode})`,async t=>{
 const oldUnified=process.env.STARDUST_UNIFIED_MEMORY;process.env.STARDUST_UNIFIED_MEMORY='0';t.after(()=>{if(oldUnified===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=oldUnified;});
 const dir=mkdtempSync(join(tmpdir(),'qq-context-memory-')),path=mode==='memory'?':memory:':join(dir,'db.sqlite');const store=new ConversationService({chatContext:async()=>''},path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const old=event('old','猫原始消息'),id=seed(store,old,'猫','sender-alice 说猫喜欢吃鱼，sender-bob 说猫喜欢睡觉；bot-secret group-secret');
 store.recordQQ(event('bob','别的事','group-secret','sender-bob'));
 seed(store,event('weather','天气晴朗'),'天气','天气晴朗');
 for(let n=0;n<55;n++)store.recordQQ(event(`filler-${n}`,`普通消息 ${n}`));
 const result=await store.context.forQQ(event('current','猫喜欢什么')).prepare(),text=JSON.stringify(result.messages);
 assert.deepEqual(result.selectedEntryIds,[id]);assert.match(text,/猫喜欢吃鱼/);assert.match(text,/成员-[0-9a-f]{16}/);assert.doesNotMatch(text,/sender-alice|sender-bob|bot-secret|group-secret|天气晴朗/);
 assert.match(text,/可能过时或有误/);assert.match(text,/助手推测不等于用户确认/);assert.match(text,/不同成员/);assert.ok(result.messages.reduce((n,m)=>n+Buffer.byteLength(m.content)+32,0)<=36000);
 assert.equal(result.messages.at(-1).content,'猫喜欢什么');assert.ok(!result.recentSequences.includes(store.messages(qqKeys(old).conversationId)[0].sequence));
 for(const other of [event('other','猫','other-group'),event('other','猫','group-secret','sender-alice','other-bot'),event('other','猫','private-secret','sender-alice','bot-secret','private')]) {
   const snap=await store.context.forQQ(other).prepare();assert.deepEqual(snap.selectedEntryIds,[]);assert.doesNotMatch(JSON.stringify(snap.messages),/猫喜欢吃鱼/);
 }
 const web=store.create();assert.doesNotMatch(JSON.stringify(await store.context.forWeb(web.id).prepare('猫')),/猫喜欢吃鱼/);
});

test('ranking preserves useful partial overlap, eliminates full duplicates and respects both budgets',()=>{
 const messages=[{role:'user',content:'猫已经吃鱼'},{role:'user',content:'猫是什么情况'}],source=[{conversationId:'c',startSequence:1,endSequence:2}];
 const entries=[{id:'partial',topic:'猫',content:'猫已经吃鱼，过去住在北京',sources:source},{id:'duplicate',topic:'猫',content:'猫已经吃鱼',sources:source},...Array.from({length:6},(_,i)=>({id:`extra${i}`,topic:'猫',content:'有趣'.repeat(400),sources:source}))];
 const result=assembleQQMemory(messages,'猫',entries);assert.ok(result.selectedEntryIds.includes('partial'));assert.ok(!result.selectedEntryIds.includes('duplicate'));assert.ok(result.selectedEntryIds.length<=4);
 assert.ok(Buffer.byteLength(result.messages[0].content)+32<=6000);
 const large=[{role:'user',content:'长'.repeat(11950)},{role:'user',content:'猫'}];assert.deepEqual(assembleQQMemory(large,'猫',entries).selectedEntryIds,[]);
});

test('hidden and unavailable memories are never injected; injection can be disabled',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-memory-deny-')),path=join(dir,'db.sqlite'),store=new ConversationService({chatContext:async()=>''},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const msg=event('old'),id=seed(store,msg,'猫','猫的秘密长期内容'),db=new DatabaseSync(path);db.prepare("UPDATE global_context_scope SET visibility='none',visibility_conversation_id=NULL WHERE entry_id=?").run(id);
 let snapshot=await store.context.forQQ(event('now','猫')).prepare();assert.deepEqual(snapshot.selectedEntryIds,[]);
 db.prepare("UPDATE global_context_scope SET visibility='conversation',visibility_conversation_id=? WHERE entry_id=?").run(qqKeys(msg).conversationId,id);
 const previous=process.env.STARDUST_QQ_LONG_TERM_MEMORY;process.env.STARDUST_QQ_LONG_TERM_MEMORY='0';try {snapshot=await store.context.forQQ(event('disabled','猫')).prepare();assert.deepEqual(snapshot.selectedEntryIds,[]);} finally {if(previous===undefined) delete process.env.STARDUST_QQ_LONG_TERM_MEMORY;else process.env.STARDUST_QQ_LONG_TERM_MEMORY=previous;}
 db.exec('DROP TABLE global_context_message_sources');db.close();snapshot=await store.context.forQQ(event('broken','猫')).prepare();assert.deepEqual(snapshot.selectedEntryIds,[]);assert.match(JSON.stringify(snapshot.messages),/猫/);
});

test('person memory needing review is excluded even inside its conversation',async t=>{
 const store=new ConversationService({chatContext:async()=>''},':memory:');t.after(()=>store.close());const a=event('a','猫','group-secret','sender-alice'),b=event('b','猫','group-secret','sender-bob');
 const observe=msg=>store.people.observeSpaceMember({space:{providerId:'qq',accountId:msg.identityAccountId,spaceType:'group',externalId:msg.conversationId,observedAt:msg.timestamp,source:'message'},identity:{identityType:'qq_group_member',scopeKind:'space',externalId:msg.senderId,observedAt:msg.timestamp,source:'message'},membership:{observedAt:msg.timestamp,source:'message'}});
 const first=observe(a);observe(b);store.recordQQ(a,'收到');store.recordQQ(b,'收到');const owner=qqKeys(a).conversationId,ids=store.messages(owner).filter(m=>m.role==='user').map(m=>m.id);
 const id=store.globalContext.createMemory({owner,topic:'猫',content:'猫的待复核内容',subject:{kind:'person',id:first.identity.personId},visibility:{kind:'conversation',conversationId:owner},messageIds:ids});
 assert.equal(store.globalContext.memoryScope(id).subjectStatus,'needs_review');const snapshot=await store.context.forQQ(event('next','猫')).prepare();assert.deepEqual(snapshot.selectedEntryIds,[]);assert.doesNotMatch(JSON.stringify(snapshot.messages),/待复核内容/);
});

test('local management lists QQ scopes, entries and jobs without granting model access',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-memory-admin-')),path=join(dir,'db.sqlite'),model={chatContext:async()=>''},store=new ConversationService(model,path);
 const msg=event('admin'),owner=qqKeys(msg).conversationId;seed(store,msg,'猫','管理可见的猫');
 const app=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[]},modelService:model,conversationService:store});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(async()=>{app.closeAllConnections();await new Promise(r=>app.close(r));rmSync(dir,{recursive:true,force:true});});const origin=`http://127.0.0.1:${app.address().port}`;
 const scopes=await (await fetch(`${origin}/api/v1/global-context/scopes`)).json();assert.ok(scopes.scopes.some(scope=>scope.id===owner && scope.conversationType==='group'));
 const data=await (await fetch(`${origin}/api/v1/global-context?scope=${owner}`)).json();assert.equal(data.entries[0].content,'管理可见的猫');
 const all=await (await fetch(`${origin}/api/v1/global-context?scope=all`)).json();assert.ok(all.entries.some(entry=>entry.owner===owner && entry.content==='管理可见的猫'));
 const jobs=await (await fetch(`${origin}/api/v1/global-context/jobs?scope=${owner}`)).json();assert.equal(jobs.jobs.length,1);
 assert.equal((await fetch(`${origin}/api/v1/global-context?scope=other`)).status,404);assert.equal((await fetch(`${origin}/api/v1/global-context?scope=${owner}`,{headers:{origin:'https://evil.test'}})).status,403);
 assert.deepEqual(store.globalContext.entries('web:default',{channelId:'web',scopeId:'web:default'}),[]);
});
