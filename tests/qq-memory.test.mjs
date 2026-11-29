import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { ConversationService } from '../apps/server/dist/conversation.js';
import { qqKeys } from '../apps/server/dist/history-provenance.js';

const event=(id,conversation='group-a',sender='alice',account='bot',type='group')=>({channelId:'qq-bot',identityAccountId:account,conversationType:type,conversationId:conversation,senderId:sender,messageId:id,content:`事实 ${id}`,timestamp:new Date().toISOString()});
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}throw Error('timeout');}

test('QQ delivered turns are deduplicated, scoped, attributed and revised',async t=>{
 const inputs=[];const model={chatContext:async()=>'',synthesizeGlobalContext:async(_s,input)=>{inputs.push(JSON.parse(input));return JSON.stringify({updates:[{topic:'事实',content:`版本 ${inputs.length}`}]});}};
 const store=new ConversationService(model,':memory:');t.after(()=>store.close());store.globalContext.start();
 const a=event('one'),owner=qqKeys(a).conversationId,h=store.context.forQQ(a);
 await h.prepare();await h.saveReply('答复','pending');assert.equal(store.globalContext.jobs(owner).length,0);
 await h.saveReply('答复','complete');await until(()=>store.globalContext.counts(owner).done===1);
 await h.saveReply('答复','complete');assert.equal(store.globalContext.jobs(owner).length,1);
 const first=store.globalContext.entries(owner)[0];assert.equal(store.globalContext.memoryScope(first.id).visibilityConversationId,owner);
 const b=event('two','group-a','bob');await store.context.forQQ(b).saveReply('答复二','complete');await until(()=>store.globalContext.counts(owner).done===2);
 const updated=store.globalContext.entries(owner)[0];assert.equal(updated.id,first.id);assert.equal(updated.version,2);
 const sources=store.globalContext.memorySources(first.id);assert.deepEqual(sources.map(x=>x.role),['user','assistant','user','assistant']);assert.deepEqual(sources.filter(x=>x.role==='user').map(x=>x.senderKey),['alice','bob']);
 assert.equal(JSON.parse(sources[1].eventKey)[1],'one');assert.match(inputs[1].turn[0].senderKey,/^成员-[0-9a-f]{16}$/);assert.match(inputs[1].priorSources.find(x=>x.role==='user').senderKey,/^成员-[0-9a-f]{16}$/);assert.notEqual(inputs[1].turn[0].senderKey,inputs[1].priorSources.find(x=>x.role==='user').senderKey);
 for(const other of [event('three','group-b'),event('four','group-a','alice','other'),event('five','private-a','alice','bot','private')]) {await store.context.forQQ(other).saveReply('答复','complete');await until(()=>store.globalContext.counts(qqKeys(other).conversationId).done===1);assert.equal(store.globalContext.entries(qqKeys(other).conversationId).length,1);}
 assert.equal(store.globalContext.entries('web:default').length,0);
 for(const status of ['pending','failed','unknown']) {const msg=event(status);await store.context.forQQ(msg).saveReply('不可用',status);}assert.equal(store.globalContext.jobs(owner).length,2);
});

test('file worker persists jobs before wake, and pending jobs resume after restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-memory-')),path=join(dir,'db.sqlite');let store; t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
 const m=event('restart');store=new ConversationService({chatContext:async()=>''},path);await store.context.forQQ(m).saveReply('答复','complete');const owner=qqKeys(m).conversationId;assert.equal(store.globalContext.counts(owner).pending,1);store.close();
 store=new ConversationService({chatContext:async()=>'',synthesizeGlobalContext:async()=>JSON.stringify({updates:[{topic:'事实',content:'持久'}]})},path);store.globalContext.start();await until(()=>store.globalContext.counts(owner).done===1);assert.equal(store.globalContext.entries(owner)[0].content,'持久');
});

test('an older pending reply gains verifiable origin when delivery completes',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-pending-')),path=join(dir,'db.sqlite');
 const store=new ConversationService({chatContext:async()=>'',synthesizeGlobalContext:async()=>JSON.stringify({updates:[{topic:'旧轮次',content:'已送达'}]})},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const msg=event('old-pending'),owner=qqKeys(msg).conversationId;await store.context.forQQ(msg).saveReply('答复','pending');
 const db=new DatabaseSync(path);db.prepare("UPDATE message_provenance SET event_key=NULL WHERE author_kind='agent'").run();db.close();
 store.globalContext.start();await store.context.forQQ(msg).saveReply('答复','complete');await until(()=>store.globalContext.counts(owner).done===1);assert.equal(store.globalContext.entries(owner)[0].content,'已送达');
});

test('a failed QQ source does not block another conversation or Web',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-isolation-')),path=join(dir,'db.sqlite'),inputs=[];
 const store=new ConversationService({chatContext:async()=> 'Web答复',synthesizeGlobalContext:async(_s,input)=>{inputs.push(JSON.parse(input));return JSON.stringify({updates:[{topic:'主题',content:'摘要'}]});}},path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const bad=event('bad'),good=event('good','group-b');await store.context.forQQ(bad).saveReply('答复','complete');await store.context.forQQ(good).saveReply('答复','complete');
 const db=new DatabaseSync(path);db.prepare("UPDATE message_provenance SET provenance_kind='unknown' WHERE message_id=(SELECT id FROM messages WHERE conversation_id=? AND role='user')").run(qqKeys(bad).conversationId);db.close();
 const web=store.create();await store.submit(web.id,randomUUID(),'Web独有');store.globalContext.start();
 await until(()=>store.globalContext.counts(qqKeys(bad).conversationId).failed===1 && store.globalContext.counts(qqKeys(good).conversationId).done===1 && store.globalContext.counts('web:default').done===1);
 assert.equal(store.globalContext.entries(qqKeys(bad).conversationId).length,0);assert.equal(store.globalContext.entries(qqKeys(good).conversationId).length,1);assert.equal(store.globalContext.entries('web:default').length,1);
 const qqInput=inputs.find(x=>x.turn.some(m=>m.content==='事实 good'));assert.doesNotMatch(JSON.stringify(qqInput),/Web独有|事实 bad/);
 const webInput=inputs.find(x=>x.turn.some(m=>m.content==='Web独有'));assert.doesNotMatch(JSON.stringify(webInput),/事实 good|事实 bad/);
});

test('model execution does not delay delivery and clearing in flight prevents resurrection',async t=>{
 let release,started=false;const gate=new Promise(r=>release=r);const model={chatContext:async()=>'',synthesizeGlobalContext:async()=>{started=true;await gate;return JSON.stringify({updates:[{topic:'事实',content:'不应恢复'}]});}};
 const store=new ConversationService(model,':memory:');t.after(()=>{release();store.close();});store.globalContext.start();const msg=event('race'),owner=qqKeys(msg).conversationId;
 await store.context.forQQ(msg).saveReply('答复','complete');await until(()=>started);store.globalContext.clear(owner);release();await new Promise(r=>setTimeout(r,30));assert.deepEqual(store.globalContext.entries(owner),[]);assert.equal(store.globalContext.jobs(owner).length,0);
});

for (const change of ['delete-source','narrow-scope','delete-entry','change-version']) test(`in-flight ${change} cannot restore invalidated memory`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),'qq-race-')),path=join(dir,'db.sqlite');let release,started=false,calls=0;
 const model={chatContext:async()=>'',synthesizeGlobalContext:async()=>{if(++calls===2){started=true;await new Promise(r=>release=r);}return JSON.stringify({updates:[{topic:'事实',content:'新正文'}]});}};
 const store=new ConversationService(model,path);t.after(()=>{release?.();store.close();rmSync(dir,{recursive:true,force:true});});store.globalContext.start();
 const a=event('old'),owner=qqKeys(a).conversationId;await store.context.forQQ(a).saveReply('答复','complete');await until(()=>store.globalContext.counts(owner).done===1);
 const entry=store.globalContext.entries(owner)[0],source=store.globalContext.memorySources(entry.id)[0];await store.context.forQQ(event('new')).saveReply('答复','complete');await until(()=>started);
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON');
 if(change==='delete-source') db.prepare('DELETE FROM messages WHERE id=?').run(source.messageId);
 if(change==='narrow-scope') db.prepare("UPDATE global_context_scope SET visibility='none',visibility_conversation_id=NULL WHERE entry_id=?").run(entry.id);
 if(change==='delete-entry') db.prepare('DELETE FROM global_context_entries WHERE id=?').run(entry.id);
 if(change==='change-version') db.prepare("UPDATE global_context_entries SET version=version+1,content='外部更新' WHERE id=?").run(entry.id);
 db.close();release();await until(()=>store.globalContext.counts(owner).failed===1);
 if(change==='delete-entry') assert.equal(store.globalContext.entries(owner).length,0);else if(change==='change-version') assert.equal(store.globalContext.entries(owner)[0].content,'外部更新');else assert.equal(store.globalContext.memoryScope(entry.id).visibility,'none');
});
