import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ConversationService, removeContextSchemaForFixture } from './fixtures/legacy-context.mjs';
import { migrateMemoryScopes } from '../apps/server/dist/global-context.js';
import { ContextAccessPolicy } from '../apps/server/dist/context-access-policy.js';
import { qqKeys } from '../apps/server/dist/history-provenance.js';
import { createStardustServer } from '../apps/server/dist/app.js';
import { once } from 'node:events';

const qq = (group, id) => ({channelId:'qq-bot',identityAccountId:'bot',conversationType:'group',conversationId:group,senderId:'member',messageId:id,content:'群消息',timestamp:new Date().toISOString()});
const drop10 = `DROP TRIGGER global_context_scope_default; DROP TRIGGER global_context_source_removed;
 DROP TABLE global_context_message_sources; DROP TABLE global_context_revisions; DROP TABLE global_context_scope; PRAGMA user_version=9;`;
const until = async fn => { for(let i=0;i<300;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));} throw Error('timeout'); };

test('schema 9 data, sources, pending jobs and legacy Web visibility survive upgrade and restart', async t => {
 const root=mkdtempSync(join(tmpdir(),'memory-migration-')),path=join(root,'db.sqlite'); let store;
 t.after(()=>{try{store?.close()}catch{} rmSync(root,{recursive:true,force:true});});
 const model={chatContext:async()=> '答复',synthesizeGlobalContext:async()=>'{"updates":[]}'};
 store=new ConversationService(model,path); const a=store.create(); await store.submit(a.id,randomUUID(),'原始消息');
 const sourceRows=store.messages(a.id);store.globalContext.enqueue('web:default',a.id,sourceRows[0].requestId,sourceRows[0].sequence,sourceRows[1].sequence,new Date().toISOString());
 let db=new DatabaseSync(path);db.prepare("INSERT INTO global_context_entries(id,owner,topic,content,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?)").run('old','web:default','猫','旧记忆','2020','2020',3);
 const job=db.prepare('SELECT * FROM synthesis_jobs').get();db.prepare('INSERT INTO global_context_sources VALUES(?,?,?,?,?)').run('old',job.id,a.id,job.start_sequence,job.end_sequence);
 db.close();store.close();store=undefined;db=new DatabaseSync(path);removeContextSchemaForFixture(db);db.exec(drop10);db.close();
 store=new ConversationService(model,path);assert.equal(store.globalContext.entries('web:default')[0].id,'old');
 assert.equal(store.globalContext.entries('web:default')[0].content,'旧记忆');assert.equal(store.globalContext.entries('web:default')[0].version,3);
 assert.equal(store.globalContext.entries('web:default')[0].sources.length,1);assert.equal(store.globalContext.jobs('web:default').length,1);
 assert.equal(store.globalContext.memoryScope('old').visibility,'web_local');assert.equal(store.globalContext.memoryScope('old').subjectKind,'legacy');
 assert.deepEqual(store.globalContext.entries('web:default',{channelId:'qq-bot',conversationId:'other'}),[]);
 assert.deepEqual(store.globalContext.memorySources('old').map(x=>x.authorKind),['web_user','agent']);
 store.close();store=new ConversationService(model,path);
 assert.equal(store.globalContext.entries('web:default')[0].content,'旧记忆');
 db=new DatabaseSync(path);assert.equal(db.prepare('PRAGMA user_version').get().user_version,20);db.exec('PRAGMA user_version=11');migrateMemoryScopes(db);db.exec('PRAGMA user_version=20');db.close();
});

test('scope migration rolls back transaction on collision', t=>{
 const root=mkdtempSync(join(tmpdir(),'memory-rollback-')),path=join(root,'db.sqlite'); const store=new ConversationService({chatContext:async()=>''},path);store.close();
 const db=new DatabaseSync(path);t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});db.exec(drop10+' CREATE TABLE global_context_scope(bad TEXT);');
 assert.throws(()=>migrateMemoryScopes(db));assert.equal(db.prepare('PRAGMA user_version').get().user_version,9);
 assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='global_context_revisions'").get().n,0);
});

test('subjects, evidence and visibility remain separate, with conservative multi-source intersection', async t=>{
 const root=mkdtempSync(join(tmpdir(),'memory-scope-')),path=join(root,'db.sqlite');const store=new ConversationService({chatContext:async()=> '答复'},path);
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});const web=store.create(),other=store.create();await store.submit(web.id,randomUUID(),'Web 内容');
 const webMessage=store.messages(web.id)[0], a=qq('a','one'),b=qq('b','two');
 const observed=store.people.observeSpaceMember({space:{providerId:'qq',accountId:'bot',spaceType:'group',externalId:'a',observedAt:a.timestamp,source:'message'},identity:{identityType:'qq_group_member',scopeKind:'space',externalId:'member',observedAt:a.timestamp,source:'message'},membership:{observedAt:a.timestamp,source:'message'}});
 store.recordQQ(a);store.recordQQ(b);
 const aa=qqKeys(a).conversationId,bb=qqKeys(b).conversationId, am=store.messages(aa)[0],bm=store.messages(bb)[0];
 const repo=store.globalContext, create=(topic,subject,visibility,messageIds)=>repo.createMemory({owner:'web:default',topic,content:'内容',subject,visibility,messageIds});
 const person=create('人物',{kind:'person',id:observed.identity.personId},{kind:'conversation',conversationId:aa},[am.id]);
 const space=create('空间',{kind:'space',id:observed.space.id},{kind:'conversation',conversationId:aa},[am.id]);
 const conv=create('会话',{kind:'conversation',id:aa},{kind:'conversation',conversationId:aa},[am.id]);
 const global=create('全局',{kind:'global'},{kind:'none'},[webMessage.id]);
 const spaceVisible=create('空间可见',{kind:'space',id:observed.space.id},{kind:'space',spaceId:observed.space.id},[am.id]);
 assert.equal(repo.memoryScope(person).personId,observed.identity.personId);assert.equal(repo.memoryScope(space).spaceId,observed.space.id);assert.equal(repo.memoryScope(conv).conversationId,aa);assert.equal(repo.memoryScope(global).visibility,'none');
 assert.deepEqual(repo.listBySubjectForAdministration({kind:'person',id:observed.identity.personId}).map(x=>x.id),[person]);
 assert.equal(repo.memoryScope(spaceVisible).visibilitySpaceId,observed.space.id);
 assert.deepEqual(repo.entries('web:default',{channelId:'web',scopeId:'web:default',conversationId:other.id}),[]);
 assert.deepEqual(repo.entries('web:default',{channelId:'qq-bot',conversationId:bb}),[]);
 assert.equal(repo.entries('web:default',{channelId:'qq-bot',conversationId:aa}).length,3);
 assert.throws(()=>create('跨范围',{kind:'legacy'},{kind:'conversation',conversationId:aa},[am.id,bm.id]),/MEMORY_SCOPE_DENIED/);
 assert.throws(()=>create('跨渠道',{kind:'legacy'},{kind:'web_local'},[webMessage.id,am.id]),/MEMORY_SCOPE_DENIED/);
 assert.throws(()=>create('不存在',{kind:'person',id:randomUUID()},{kind:'none'},[am.id]),/FOREIGN KEY/);
 assert.equal(repo.memorySources(person)[0].conversationId,aa);assert.equal(repo.memorySources(person)[0].authorKind,'platform_user');
 const originalIdentity=repo.memorySources(person)[0].identityId;
 const second={...qq('a','second'),senderId:'second-member'};
 const secondObserved=store.people.observeSpaceMember({space:{providerId:'qq',accountId:'bot',spaceType:'group',externalId:'a',observedAt:a.timestamp,source:'message'},identity:{identityType:'qq_group_member',scopeKind:'space',externalId:'second-member',observedAt:a.timestamp,source:'message'},membership:{observedAt:a.timestamp,source:'message'}});
 store.people.reassignIdentity(secondObserved.identity.id,observed.identity.personId,0,'确认');store.recordQQ(second);
 const secondMessage=store.messages(aa).find(m=>m.requestId===qqKeys(second).eventKey);
 const multiple=create('多个来源',{kind:'person',id:observed.identity.personId},{kind:'conversation',conversationId:aa},[am.id,secondMessage.id]);
 assert.equal(repo.memoryScope(multiple).subjectStatus,'unchanged');
 const target=store.people.observeIdentity({providerId:'qq',accountId:'bot',identityType:'qq_c2c_user',scope:{kind:'account'},externalId:'another',observedAt:a.timestamp,source:'message'});
 store.people.reassignIdentity(originalIdentity,target.personId,0,'人工转移');
 assert.equal(repo.memorySources(person)[0].identityId,originalIdentity);assert.equal(repo.memoryScope(person).personId,observed.identity.personId);assert.equal(repo.memoryScope(person).visibilityConversationId,aa);
 assert.equal(repo.memoryScope(multiple).subjectStatus,'needs_review');assert.equal(repo.entries('web:default',{channelId:'qq-bot',conversationId:aa}).some(x=>x.id===multiple),false);
 const policy=new ContextAccessPolicy();assert.equal(policy.evaluateMemory({channelId:'qq-bot',conversationId:bb},{visibility:'conversation',visibilityConversationId:aa}),'deny');
 assert.equal(policy.evaluateMemory({channelId:'qq-bot',conversationId:aa},{visibility:'none'}),'deny');
 assert.equal(policy.evaluateMemory({channelId:'web',conversationId:aa},{visibility:'conversation',visibilityConversationId:aa,visibilityChannelId:'qq-bot'}),'deny');
 assert.equal(policy.evaluateMemory({channelId:'qq-bot',conversationId:aa},{visibility:'conversation',visibilityConversationId:aa,visibilityChannelId:'qq-bot'}),'allow');
 store.delete(aa);assert.equal(repo.memoryScope(person),undefined);assert.deepEqual(repo.entries('web:default',{channelId:'qq-bot',conversationId:aa}),[]);
});

test('real Web model request loads only entries in its authorized conversation', async t=>{
 const root=mkdtempSync(join(tmpdir(),'memory-web-')),path=join(root,'db.sqlite'),calls=[];
 const model={chatContext:async()=> '答复',chatWithTools:async messages=>{calls.push(structuredClone(messages));return {content:'答复',toolCalls:[]};},compressContext:async(_model,_prompt,xml)=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);return JSON.stringify({operations:[{type:'create',sources,content:'猫的私有会话内容'}]});}};
 const store=new ConversationService(model,path),src=store.create(),target=store.create();await store.submit(src.id,randomUUID(),'猫的来源');store.library.configure({...store.library.settings(),modelId:'test',capacity:2,autoOrganize:false});store.startContext();await until(()=>store.library.entriesForConversation(src.id).length===1);store.library.configure({...store.library.settings(),modelId:''});
 const extensions={restore:async()=>{},shutdown:async()=>{},availableTools:()=>[],availableTargets:()=>[]};
 const server=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:extensions,modelService:model,conversationService:store});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});});
 const origin=`http://127.0.0.1:${server.address().port}`;
 const response=await fetch(`${origin}/api/v1/conversations/${target.id}/messages`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({requestId:randomUUID(),content:'猫之前怎么说的'})});
 assert.equal(response.status,200);const text=JSON.stringify(calls.at(-1));assert.match(text,/猫的私有会话内容/);assert.doesNotMatch(text,/猫的来源/);
 assert.match(JSON.stringify(await store.context.forWeb(src.id).prepare('猫之前怎么说的')),/猫的私有会话内容/);
});

test('synthesis preserves revisions and cannot overwrite a differently scoped entry',async t=>{
 const root=mkdtempSync(join(tmpdir(),'memory-revisions-')),path=join(root,'db.sqlite');
 const model={chatContext:async()=> '答复',compressContext:async(_model,_prompt,xml)=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]),target=/<summary id="([^"]+)" version="(\d+)"/.exec(xml);return JSON.stringify({operations:[target?{type:'update',target:target[1],version:Number(target[2]),sources,content:'版本2'}:{type:'create',sources,content:'版本1'}]});}};
 const store=new ConversationService(model,path);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});const a=store.create(),b=store.create();store.library.configure({...store.library.settings(),modelId:'test',capacity:2,autoOrganize:false});store.startContext();
 await store.submit(a.id,randomUUID(),'猫一');await until(()=>store.library.entriesForConversation(a.id).length===1);
 await store.submit(a.id,randomUUID(),'猫二');await until(()=>store.library.entriesForConversation(a.id)[0]?.version===2);
 const entry=store.library.entriesForConversation(a.id)[0];assert.equal(store.library.entrySources(entry.id).length,4);assert.equal(store.library.entryHistory(entry.id).find(item=>item.version===1).content,'版本1');
 await store.submit(b.id,randomUUID(),'私密');await until(()=>store.library.entriesForConversation(b.id).length===1);
 assert.notEqual(store.library.entriesForConversation(b.id)[0].id,entry.id);assert.equal(store.library.entriesForConversation(a.id)[0].content,'版本2');
 assert.match(JSON.stringify(await store.context.forWeb(b.id).prepare('查询')),/版本2/);
});
