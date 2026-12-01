import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";

const until=async fn=>{for(let i=0;i<500;i++){const value=fn();if(value)return value;await sleep(20);}assert.fail("condition not reached");};
const makePlan=xml=>{const sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);return JSON.stringify({operations:[{type:"create",sources,content:"保留的经历"}]});};
const configure=store=>{store.library.configure({...store.library.settings(),modelId:"test",capacity:2,autoOrganize:false});store.startContext();};

test("library provenance retains the exact source messages and their distinct roles",async t=>{
 const inputs=[],model={chatContext:async()=>"助手的独立陈述",compressContext:async(_id,_prompt,xml)=>{inputs.push(xml);return makePlan(xml);}};
 const store=new ConversationService(model,":memory:");t.after(()=>store.close());const conversation=store.create();configure(store);
 await store.submit(conversation.id,randomUUID(),"用户的独立陈述");const entry=await until(()=>store.library.entriesForConversation(conversation.id)[0]);
 const refs=store.library.entrySources(entry.id);assert.deepEqual(refs.map(row=>row.role),["user","assistant"]);assert.deepEqual(refs.map(row=>row.content),["用户的独立陈述","助手的独立陈述"]);
 assert.match(inputs[0],/<message role="user"/);assert.match(inputs[0],/<message role="assistant"/);assert.equal(store.messages(conversation.id).length,2);
});

test("retrieved evidence is not relabelled or attributed as a new conversation source",async t=>{
 const model={chatContext:async()=>"普通回复",compressContext:async(_id,_prompt,xml)=>makePlan(xml)},store=new ConversationService(model,":memory:");t.after(()=>store.close());
 const source=store.create("来源"),target=store.create("目标");await store.submit(source.id,randomUUID(),"仅来源会话包含独特证据");
 const evidence=store.searchHistory({keywords:["独特证据"]});assert.ok(evidence.some(row=>row.conversationId===source.id));
 await store.submit(target.id,randomUUID(),"请查询",false,async(_context,_activity,onEvidence)=>{for(const item of evidence)onEvidence(item);return "目标会话答复";});configure(store);
 const entry=await until(()=>store.library.entriesForConversation(target.id)[0]);const refs=store.library.entrySources(entry.id);
 assert.deepEqual(refs.map(row=>row.content),["请查询","目标会话答复"]);assert.ok(refs.every(row=>!row.content.includes("独特证据")));assert.equal(store.messages(source.id).length,2);
});

test("clearing an in-flight source prevents a late response from restoring context",async t=>{
 let release,xml;const model={chatContext:async()=>"回复",compressContext:async(_id,_prompt,input)=>{xml=input;return await new Promise(resolve=>release=resolve);}};
 const store=new ConversationService(model,":memory:");t.after(()=>{release?.(makePlan(xml));store.close();});const conversation=store.create();configure(store);
 await store.submit(conversation.id,randomUUID(),"清空前的原始资料");await until(()=>release);const scope=store.library.access.scopeForConversation(conversation.id);
 store.library.clearConversation(conversation.id);release(makePlan(xml));await sleep(100);
 assert.equal(store.library.entries(scope).length,0);assert.equal(store.library.records(conversation.id).length,0);assert.equal(store.messages(conversation.id).length,2);
});

test("deleting a source during synthesis cannot restore a stale result",async t=>{
 let release,xml;const store=new ConversationService({chatContext:async()=>"回复",compressContext:async(_id,_prompt,input)=>{xml=input;return await new Promise(resolve=>release=resolve);}},":memory:");
 t.after(()=>{release?.(makePlan(xml));store.close();});const other=store.create("其他会话"),source=store.create("来源");configure(store);
 await store.submit(source.id,randomUUID(),"删除前的资料");await until(()=>release);const scope=store.library.access.scopeForConversation(other.id);store.delete(source.id);release(makePlan(xml));await sleep(100);
 assert.equal(store.library.entries(scope).length,0);assert.equal(store.messages(other.id).length,0);
});
