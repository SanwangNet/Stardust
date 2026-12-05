import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { contextAlias, personRef } from "../apps/server/dist/context-common.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";
import { serializeLibraryXml } from "../apps/server/dist/context-library-xml.js";

const event=(n,sender="sender-secret-a",room="room-secret-a",name)=>({channelId:"qq-bot",identityAccountId:"bot-secret",conversationType:"group",conversationId:room,messageId:`event-${room}-${n}`,senderId:sender,...(name?{senderName:name}:{}),timestamp:"2026-01-01T00:00:00Z",content:`第 ${n} 次经历：${"讨论项目进展并计划继续测试。".repeat(12)}`});
const observeName=(store,sender,room,name,date)=>store.people.observeSpaceMember({space:{providerId:"qq",accountId:"bot-secret",spaceType:"group",externalId:room,observedAt:date,source:"message_sender"},identity:{identityType:"qq_group_member",scopeKind:"space",externalId:sender,displayName:name,observedAt:date,source:"message_sender"},membership:{displayName:name,observedAt:date,source:"message_sender"}});
async function until(get){for(let i=0;i<500;i++){const result=get();if(result)return result;await sleep(20);}assert.fail("condition not reached");}
const xmlOf=snapshot=>snapshot.messages.map(message=>message.content).join("\n");
const configure=store=>{store.library.configure({...store.library.settings(),modelId:"m",capacity:2,autoOrganize:false});store.startContext();};
const sources=xml=>[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
function response(xml,body){const target=/<summary id="([^"]+)" version="(\d+)"/.exec(xml);return JSON.stringify({operations:[target?{type:"update",target:target[1],version:Number(target[2]),sources:sources(xml),content:body}:{type:"create",sources:sources(xml),content:body}]});}

test("historical and current names remain scoped, escaped and distinguish same-name senders",async t=>{
 const store=new ConversationService({chatContext:async()=>"ok"},":memory:");t.after(()=>store.close());
 const a="sender-secret-a",b="sender-secret-b",room="room-secret-a",first=observeName(store,a,room,'小<白>&"',"2025-01-01T00:00:00.000Z");
 observeName(store,b,room,'小<白>&"',"2025-01-01T00:00:00.000Z");await store.context.forQQ(event(1,a,room,'小<白>&"')).observe();await store.context.forQQ(event(2,b,room,'小<白>&"')).observe();
 observeName(store,a,room,"新名字","2025-02-01T00:00:00.000Z");await store.context.forQQ(event(3,a,room)).observe();observeName(store,a,"room-secret-b","另一个群昵称","2025-03-01T00:00:00.000Z");
 const id=qqKeys(event(1)).conversationId,aliasA=contextAlias(id,a),aliasB=contextAlias(id,b),snapshot=await store.context.forQQ(event(4,a,room,"当前昵称")).prepare(),xml=xmlOf(snapshot);
 assert.notEqual(aliasA,aliasB);assert.match(xml,new RegExp(`name="小&lt;白&gt;&amp;&quot;" sender="${aliasA}"`));assert.match(xml,new RegExp(`name="小&lt;白&gt;&amp;&quot;" sender="${aliasB}"`));assert.match(xml,new RegExp(`name="新名字" sender="${aliasA}"`));
 assert.ok(snapshot.messages.some(message=>message.role==="user" && message.content.startsWith("<trigger-environment") && message.content.includes('name="当前昵称"')));assert.ok(!snapshot.messages.find(message=>message.role==="system").content.includes("当前昵称"));
 for(const secret of [a,b,room,"bot-secret","另一个群昵称",first.identity.id])assert.ok(!xml.includes(secret));
 const records=store.library.records(id);assert.equal(records[0].observedName,'小<白>&"');assert.equal(records[2].observedName,null);assert.equal(records[2].currentName,"新名字");
 assert.deepEqual(store.db.prepare("SELECT name FROM identity_name_history WHERE identity_id=? AND space_id=? ORDER BY observed_at").all(first.identity.id,first.space.id).map(row=>row.name),['小<白>&"',"新名字"]);
});

test("unknown names fall back to the stable alias and later observations do not rewrite the message",async t=>{
 const store=new ConversationService({chatContext:async()=>"ok"},":memory:");t.after(()=>store.close());const first=event(1),id=qqKeys(first).conversationId,alias=contextAlias(id,first.senderId);
 await store.context.forQQ(first).observe();let xml=xmlOf(await store.context.forQQ(event(2)).prepare());assert.match(xml,new RegExp(`<message role="user" sender="${alias}"`));
 observeName(store,first.senderId,first.conversationId,"后来知道的名称","2025-03-01T00:00:00.000Z");xml=xmlOf(await store.context.forQQ(event(3)).prepare());assert.match(xml,new RegExp(`name="后来知道的名称" sender="${alias}"`));assert.match(xml,/name-source="current"/);assert.equal(store.library.records(id)[0].observedName,null);
});

test("identifiers embedded inside names and summaries are redacted while verified references remain intact",async t=>{
 const inputs=[],model={chatContext:async()=>"ok",compressContext:async(_id,_prompt,xml)=>{inputs.push(xml);const ref=/sender="([^"]+)"/.exec(xml)?.[1];return response(xml,`[[person:${ref}]]参与项目讨论，附加xsender-secret-ay。`);}};
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());const name="昵称xsender-secret-ay",id=qqKeys(event(1)).conversationId,ref=contextAlias(id,"sender-secret-a");
 const obs=observeName(store,"sender-secret-a","room-secret-a",name,"2025-01-01T00:00:00.000Z");configure(store);await store.context.forQQ(event(1,"sender-secret-a","room-secret-a",name)).observe();await store.context.forQQ(event(2,"sender-secret-a","room-secret-a",name)).observe();
 const first=await until(()=>store.library.entriesForConversation(id)[0]);assert.ok(!inputs[0].includes("sender-secret-a"));assert.match(inputs[0],/昵称x\[已隐藏\]y/);assert.ok(!first.content.includes("sender-secret-a"));assert.ok(first.content.includes(`[[person:${ref}]]`));assert.equal(first.persons[ref],"昵称x[已隐藏]y");
 const xml=xmlOf(await store.context.forQQ(event(3,"sender-secret-a","room-secret-a",name)).prepare());assert.ok(!xml.includes("sender-secret-a"));assert.match(xml,new RegExp(`<person ref="${personRef(obs.identity.personId)}" sender="${ref}">昵称x\\[已隐藏\\]y</person>`));
});

test("verified references survive repeated updates and resolve the latest scoped name",async t=>{
 const inputs=[],model={chatContext:async()=>"ok",compressContext:async(_id,_prompt,xml)=>{inputs.push(xml);const ref=/<(?:message[^>]*sender|person[^>]*ref)="([^"]+)"/.exec(xml)?.[1];assert.ok(ref);return response(xml,`[[person:${ref}]]参与项目讨论。`);}};
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());const obs=observeName(store,"sender-secret-a","room-secret-a","旧名称","2025-01-01T00:00:00.000Z");configure(store);
 const id=qqKeys(event(1)).conversationId,ref=contextAlias(id,"sender-secret-a");for(let n=1;n<=2;n++)await store.context.forQQ(event(n,"sender-secret-a","room-secret-a","旧名称")).observe();
 let current=await until(()=>store.library.entriesForConversation(id)[0]);const entryId=current.id;assert.match(inputs[0],new RegExp(`name="旧名称" sender="${ref}"`));
 observeName(store,"sender-secret-a","room-secret-a",'新<&名称',"2025-02-01T00:00:00.000Z");assert.equal(store.library.entriesForConversation(id)[0].persons[ref],"新<&名称");
 for(let version=2;version<=4;version++){for(let n=version*2-1;n<=version*2;n++)await store.context.forQQ(event(n,"sender-secret-a","room-secret-a",'新<&名称')).observe();current=await until(()=>{const entry=store.library.entriesForConversation(id)[0];return entry?.version===version && entry;});assert.equal(current.id,entryId);assert.equal(current.persons[ref],"新<&名称");}
 assert.ok(inputs.some(xml=>xml.includes(`<person ref="${ref}">新&lt;&amp;名称</person>`)));const xml=xmlOf(await store.context.forQQ(event(9)).prepare());assert.match(xml,new RegExp(`<person ref="${personRef(obs.identity.personId)}" sender="${ref}">新&lt;&amp;名称</person>`));assert.doesNotMatch(xml,/sender-secret-a|room-secret-a|bot-secret/);
});

test("validated references and their source names survive database restart",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"context-person-")),path=join(dir,"history.sqlite"),model={chatContext:async()=>"ok",compressContext:async(_id,_prompt,xml)=>response(xml,`[[person:${/sender="([^"]+)"/.exec(xml)?.[1]}]]参与项目讨论。`)};let store=new ConversationService(model,path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});observeName(store,"sender-secret-a","room-secret-a","原名称","2025-01-01T00:00:00.000Z");configure(store);store.recordQQ(event(1,"sender-secret-a","room-secret-a","原名称"));store.recordQQ(event(2,"sender-secret-a","room-secret-a","原名称"));
 const id=qqKeys(event(1)).conversationId,ref=contextAlias(id,"sender-secret-a");await until(()=>store.library.entriesForConversation(id).length);store.close();store=new ConversationService(model,path);observeName(store,"sender-secret-a","room-secret-a","重启后名称","2025-02-01T00:00:00.000Z");assert.equal(store.library.entriesForConversation(id)[0].persons[ref],"重启后名称");assert.match(store.library.entries(store.library.access.scopeForConversation(id))[0].content,/重启后名称/);
});

for(const [label,ref] of [["unknown","invented"],["other conversation",contextAlias(qqKeys(event(90,"sender-secret-b","room-secret-b")).conversationId,"sender-secret-b")]])test(`${label} references cannot commit and source messages remain active`,async t=>{
 const store=new ConversationService({chatContext:async()=>"ok",compressContext:async(_id,_prompt,xml)=>response(xml,`[[person:${ref}]]参与讨论`)},":memory:");t.after(()=>store.close());if(label==="other conversation")await store.context.forQQ(event(90,"sender-secret-b","room-secret-b")).observe();configure(store);
 await store.context.forQQ(event(1)).observe();await store.context.forQQ(event(2)).observe();const id=qqKeys(event(1)).conversationId;await until(()=>store.library.overview().jobs.find(job=>job.error==="INVALID_CONTEXT_PLAN"));assert.equal(store.library.records(id).length,2);assert.equal(store.library.entriesForConversation(id).length,0);if(label==="other conversation")assert.doesNotMatch(xmlOf(await store.context.forQQ(event(3)).prepare()),new RegExp(`<person ref="${ref}">`));
});

test("only verified references become person elements and XML content stays escaped",()=>{
 const entry={channelId:"qq-bot",conversationId:"id",version:1,id:"b",content:'[[person:成员-abc]]<person ref="forged">坏</person> [[person:unknown]]',persons:{"成员-abc":'名字<&"'}};
 const xml=serializeLibraryXml([], [entry]);assert.match(xml,/<person ref="成员-abc">名字&lt;&amp;"<\/person>/);assert.match(xml,/&lt;person ref="forged"&gt;坏&lt;\/person&gt;/);assert.match(xml,/\[\[person:unknown\]\]/);assert.equal((xml.match(/<person /g)??[]).length,1);
});

test("malformed platform-member identifiers in model output are redacted without guessing short IDs",async t=>{
 const store=new ConversationService({chatContext:async()=>"ok",compressContext:async(_id,_prompt,xml)=>response(xml,"成员-sender-secret-a 参加讨论，5670 是未确认的旧标识。")},":memory:");t.after(()=>store.close());configure(store);await store.context.forQQ(event(1)).observe();await store.context.forQQ(event(2)).observe();
 const id=qqKeys(event(1)).conversationId,entry=await until(()=>store.library.entriesForConversation(id)[0]);assert.match(entry.content,/\[已隐藏/);assert.match(entry.content,/5670/);assert.doesNotMatch(entry.content,/sender-secret-a/);assert.equal(store.messages(id).length,2);
});
