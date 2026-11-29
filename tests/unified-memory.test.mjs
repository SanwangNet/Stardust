import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ConversationService } from '../apps/server/dist/conversation.js';
import { qqKeys } from '../apps/server/dist/history-provenance.js';

const event=(id,conversation='group-a',type='group',account='bot-a',sender='same-member')=>({channelId:'qq-bot',identityAccountId:account,conversationType:type,conversationId:conversation,senderId:sender,messageId:id,content:`猫的信息 ${id}`,timestamp:new Date().toISOString()});
function qqMemory(store,msg,content) {
 store.recordQQ(msg,'明白');const owner=qqKeys(msg).conversationId,source=store.messages(owner)[0];
 return store.globalContext.createMemory({owner,topic:'猫',content,subject:{kind:'conversation',id:owner},visibility:{kind:'conversation',conversationId:owner},messageIds:[source.id]});
}
test('unified memory recalls Web, groups, private chats and accounts while keeping source identity and one budget',async t=>{
 const previous=process.env.STARDUST_UNIFIED_MEMORY;delete process.env.STARDUST_UNIFIED_MEMORY;t.after(()=>{if(previous===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=previous;});
 const dir=mkdtempSync(join(tmpdir(),'unified-memory-')),path=join(dir,'data.sqlite'),store=new ConversationService({chatContext:async()=> '好的'},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const web=store.create('Web');await store.submit(web.id,randomUUID(),'我的猫叫小白');const w=store.messages(web.id)[0];
 const wid=store.globalContext.createMemory({owner:'web:default',topic:'猫',content:'猫叫小白，喜欢看书',subject:{kind:'legacy'},visibility:{kind:'web_local'},messageIds:[w.id]});
 const a=event('a'),b=event('b','group-b','group','bot-b'),priv=event('p','private-b','private','bot-b');
 const aid=qqMemory(store,a,'same-member 说猫喜欢散步 api_key=secret-value-12345'),bid=qqMemory(store,b,'same-member 说猫喜欢看雪'),pid=qqMemory(store,priv,'same-member 说猫喜欢睡觉');
 const target=event('current','group-c','group','bot-c','another-member');target.content='猫喜欢什么';
 const snapshot=await store.context.forQQ(target).prepare(),text=JSON.stringify(snapshot.messages);
 for(const id of [wid,aid,bid,pid]) assert.ok(snapshot.selectedEntryIds.includes(id));
 assert.match(text,/Web 对话/);assert.match(text,/QQ 群聊/);assert.match(text,/QQ 私聊/);assert.match(text,/更新/);assert.doesNotMatch(text,/group-a|group-b|private-b|bot-a|bot-b|same-member|secret-value-12345/);
 const alias=msg=>`成员-${createHash('sha256').update(JSON.stringify([qqKeys(msg).conversationId,msg.senderId])).digest('hex').slice(0,16)}`;
 assert.notEqual(alias(a),alias(b));assert.match(text,new RegExp(alias(a)));assert.match(text,new RegExp(alias(b)));
 assert.ok(snapshot.selectedEntryIds.length<=4);const background=snapshot.messages.find(m=>m.content.startsWith('以下长期记忆'));assert.ok(Buffer.byteLength(background.content)+32<=6000);assert.ok(snapshot.messages.reduce((n,m)=>n+Buffer.byteLength(m.content)+32,0)<=36000);
 const webSnapshot=await store.context.forWeb(web.id).prepare('猫喜欢什么');assert.ok(webSnapshot.selectedEntryIds.includes(aid));assert.ok(webSnapshot.selectedEntryIds.includes(wid));assert.match(JSON.stringify(webSnapshot.messages),/QQ 群聊/);
 assert.equal(store.globalContext.entries('web:default').length,1);assert.equal(store.globalContext.entries(qqKeys(a).conversationId).length,1);assert.equal(store.globalContext.memoryScope(aid).visibilityConversationId,qqKeys(a).conversationId);
 process.env.STARDUST_UNIFIED_MEMORY='0';const isolated=await store.context.forQQ(event('isolated','group-c','group','bot-c','another-member')).prepare();assert.deepEqual(isolated.selectedEntryIds,[]);
});

test('hidden, invalid and review-required entries do not enter unified memory',async t=>{
 const previous=process.env.STARDUST_UNIFIED_MEMORY;delete process.env.STARDUST_UNIFIED_MEMORY;t.after(()=>{if(previous===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=previous;});
 const dir=mkdtempSync(join(tmpdir(),'unified-invalid-')),path=join(dir,'data.sqlite'),store=new ConversationService({chatContext:async()=>''},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const a=event('hidden'),b=event('deleted','group-b');const hidden=qqMemory(store,a,'猫的隐藏信息'),removed=qqMemory(store,b,'猫的失效信息');
 const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON');db.prepare("UPDATE global_context_scope SET visibility='none',visibility_conversation_id=NULL WHERE entry_id=?").run(hidden);
 const source=store.globalContext.memorySources(removed)[0];db.prepare('DELETE FROM messages WHERE id=?').run(source.messageId);db.close();
 const q=event('current','group-c');q.content='猫';const snap=await store.context.forQQ(q).prepare();assert.ok(!snap.selectedEntryIds.includes(hidden));assert.ok(!snap.selectedEntryIds.includes(removed));
 assert.doesNotMatch(JSON.stringify(snap.messages),/隐藏信息|失效信息/);
});

test('a Web memory with a deleted source is not recalled in QQ',async t=>{
 const previous=process.env.STARDUST_UNIFIED_MEMORY;delete process.env.STARDUST_UNIFIED_MEMORY;t.after(()=>{if(previous===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=previous;});
 const dir=mkdtempSync(join(tmpdir(),'unified-web-source-')),path=join(dir,'data.sqlite'),store=new ConversationService({chatContext:async()=> '收到',synthesizeGlobalContext:async()=>JSON.stringify({updates:[{topic:'猫',content:'猫喜欢爬山'}]})},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const web=store.create();await store.submit(web.id,randomUUID(),'猫喜欢爬山');store.globalContext.start();for(let i=0;i<400 && store.globalContext.counts('web:default').done!==1;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(store.globalContext.counts('web:default').done,1);const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON');db.prepare("DELETE FROM messages WHERE conversation_id=? AND role='user'").run(web.id);db.close();
 const q=event('current','group-c');q.content='猫喜欢什么';const snapshot=await store.context.forQQ(q).prepare();assert.doesNotMatch(JSON.stringify(snapshot.messages),/猫喜欢爬山/);
});

test('repeating injected background in an assistant reply does not by itself create a new memory',async t=>{
 const previous=process.env.STARDUST_UNIFIED_MEMORY;delete process.env.STARDUST_UNIFIED_MEMORY;t.after(()=>{if(previous===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=previous;});
 const seen=[];const model={chatContext:async messages=>{seen.push(messages);return '猫非常喜欢吃鱼';},synthesizeGlobalContext:async(_system,input)=>JSON.stringify({updates:JSON.parse(input).source?[{topic:'猫',content:'猫非常喜欢吃鱼'}]:[]})};
 const store=new ConversationService(model,':memory:');t.after(()=>store.close());const a=event('source');qqMemory(store,a,'猫非常喜欢吃鱼');
 const web=store.create();store.globalContext.start();await store.submit(web.id,randomUUID(),'猫怎么样');for(let i=0;i<400 && store.globalContext.counts('web:default').done!==1;i++)await new Promise(r=>setTimeout(r,10));
 assert.ok(JSON.stringify(seen[0]).includes('猫非常喜欢吃鱼'));assert.equal(store.globalContext.counts('web:default').done,1);assert.deepEqual(store.globalContext.entries('web:default'),[]);
});

test('legacy range-only summaries remain intact but are not injected when complete evidence cannot be established',async t=>{
 const previous=process.env.STARDUST_UNIFIED_MEMORY;delete process.env.STARDUST_UNIFIED_MEMORY;t.after(()=>{if(previous===undefined)delete process.env.STARDUST_UNIFIED_MEMORY;else process.env.STARDUST_UNIFIED_MEMORY=previous;});
 const dir=mkdtempSync(join(tmpdir(),'unified-legacy-')),path=join(dir,'data.sqlite'),store=new ConversationService({chatContext:async()=> '答复'},path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const web=store.create();await store.submit(web.id,randomUUID(),'旧猫来源');const job=store.globalContext.jobs('web:default')[0],db=new DatabaseSync(path);
 db.prepare("INSERT INTO global_context_entries(id,owner,topic,content,created_at,updated_at,version) VALUES('legacy-range','web:default','猫','猫旧摘要','2026','2026',1)").run();
 db.prepare('INSERT INTO global_context_sources(entry_id,job_id,conversation_id,start_sequence,end_sequence) VALUES(?,?,?,?,?)').run('legacy-range',job.id,web.id,job.startSequence,job.endSequence);db.close();
 const q=event('legacy-check','group-c');q.content='猫';const snapshot=await store.context.forQQ(q).prepare();assert.doesNotMatch(JSON.stringify(snapshot.messages),/猫旧摘要/);
 assert.equal(store.globalContext.entries('web:default').find(entry=>entry.id==='legacy-range').content,'猫旧摘要');assert.equal(store.globalContext.memoryScope('legacy-range').visibility,'web_local');
});
