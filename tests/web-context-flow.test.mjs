import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { assembleLibraryContext } from "../apps/server/dist/context-library-assembler.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { builtInWebContextFlow, runWebContextFlow } from "../apps/server/dist/web-context-flow.js";

const history=[{id:"m1",channelId:"web",conversationId:"session",role:"user",content:"过去的问题",sequence:11},{id:"m2",channelId:"web",conversationId:"session",role:"assistant",content:"过去的回答",sequence:12}];
const entries=[{id:"entry",version:1,channelId:"web",conversationId:"session",content:"猫住在窗台",firstSequence:1,lastSequence:2}];
const options={conversationId:"session",current:"猫在哪里？",instructions:"系统指令",budgetBytes:1800,recentLimit:50,useHistoryTool:true};
function detach(flow,source){const graph=flow.graphs.find(item=>item.id==="context");graph.edges=graph.edges.filter(edge=>!(edge.from.node===source && edge.to.node==="assembler"));}

test("flow assembles authorized library sources and prunes disconnected nodes",async()=>{
 const calls={recent:0,global:0},sources={recent:()=>{calls.recent++;return history;},global:()=>{calls.global++;return entries;}},flow=builtInWebContextFlow();
 const expected=(recent,long)=>assembleLibraryContext(recent,long,options.current,options.budgetBytes,options.instructions);
 assert.deepEqual(await runWebContextFlow(flow,sources,options),expected(history,entries));assert.deepEqual(calls,{recent:1,global:1});
 detach(flow,"recent");assert.deepEqual(await runWebContextFlow(flow,sources,options),expected([],entries));assert.deepEqual(calls,{recent:1,global:2});
 detach(flow,"global");assert.deepEqual(await runWebContextFlow(flow,sources,options),expected([],[]));assert.deepEqual(calls,{recent:1,global:2});
 const separate=builtInWebContextFlow();detach(separate,"global");assert.deepEqual(await runWebContextFlow(separate,sources,options),expected(history,[]));assert.deepEqual(calls,{recent:2,global:2});
});

test("flow preserves role, XML safety and budget even without history tools",async()=>{
 const sources={recent:()=>history,global:()=>entries};const result=await runWebContextFlow(builtInWebContextFlow(),sources,{...options,useHistoryTool:false});
 assert.match(result.messages[1].content,/<message role="user">过去的问题<\/message><message role="assistant">过去的回答<\/message>/);
 assert.match(result.messages[1].content,/<summary>猫住在窗台<\/summary>/);assert.equal(result.messages.at(-1).content,options.current);
 await assert.rejects(runWebContextFlow(builtInWebContextFlow(),sources,{...options,budgetBytes:20}),/CONTEXT_FLOW_FAILED: CONTEXT_TOO_LARGE/);
});

test("invalid required connection, provider errors and cancellation never fall back",async()=>{
 const flow=builtInWebContextFlow();detach(flow,"current");let calls=0;const sources={recent:()=>{calls++;return history;},global:()=>{calls++;return entries;}};
 await assert.rejects(runWebContextFlow(flow,sources,options),/CONTEXT_FLOW_INVALID: MISSING_REQUIRED_INPUT: assembler.current/);assert.equal(calls,0);
 await assert.rejects(runWebContextFlow(builtInWebContextFlow(),{recent:()=>{throw Error("private database detail");},global:()=>{calls++;return entries;}},options),/CONTEXT_FLOW_FAILED: NODE_FAILED/);assert.equal(calls,0);
 const controller=new AbortController(),slow={recent:async signal=>{assert.equal(signal,controller.signal);controller.abort();return history;},global:()=>{calls++;return entries;}};
 await assert.rejects(runWebContextFlow(builtInWebContextFlow(),slow,{...options,signal:controller.signal}),/CONTEXT_FLOW_CANCELLED: CANCELLED/);assert.equal(calls,0);
});

test("actual Web flow respects scoped sources, forged scope rejection and graph errors",async t=>{
 const calls=[],flow=builtInWebContextFlow(),model={chatContext:async messages=>{calls.push(structuredClone(messages));return "答复";}},store=new ConversationService(model,":memory:",48000,50,{contextFlow:{enabled:true,definition:flow}});
 const server=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[],availableTargets:()=>[]},modelService:model,conversationService:store});server.listen(0,"127.0.0.1");await once(server,"listening");t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const origin=`http://127.0.0.1:${server.address().port}`,post=(path,body)=>fetch(origin+path,{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
 const a=(await (await post("/api/v1/conversations",{title:"A"})).json()).conversation.id,b=(await (await post("/api/v1/conversations",{title:"B"})).json()).conversation.id;
 const send=async(id,content)=>{const result=await post(`/api/v1/conversations/${id}/messages`,{requestId:randomUUID(),content});assert.equal(result.status,200);};
 await send(a,"A 私人内容");await send(b,"B 私人内容");await send(a,"A 下一轮");assert.match(JSON.stringify(calls.at(-1)),/A 私人内容/);assert.doesNotMatch(JSON.stringify(calls.at(-1)),/B 私人内容/);
 detach(flow,"recent");await send(a,"A 无近期");assert.doesNotMatch(JSON.stringify(calls.at(-1)),/A 私人内容|B 私人内容/);
 const before=calls.length,forged=await post(`/api/v1/conversations/${a}/messages`,{requestId:randomUUID(),content:"猫",scope:"unbound:qq"});assert.equal(forged.status,400);assert.equal(calls.length,before);
 detach(flow,"current");const bad=await post(`/api/v1/conversations/${a}/messages`,{requestId:randomUUID(),content:"猫错误"});assert.equal(bad.status,500);assert.deepEqual(await bad.json(),{error:"CONTEXT_FLOW_INVALID",reason:"MISSING_REQUIRED_INPUT: assembler.current"});assert.equal(calls.length,before);
});

test("request cancellation and source errors stop before persistence or model dispatch",async()=>{
 let models=0,release,started;const model={chatContext:async()=>{models++;return "ok";}},store=new ConversationService(model,":memory:",48000,50,{contextFlow:{enabled:true}});
 try{const id=store.create().id,signal=new AbortController();store.readRecentContext=()=>new Promise(resolve=>{release=resolve;started?.();});const ready=new Promise(resolve=>started=resolve);
 const pending=store.submit(id,randomUUID(),"猫",false,undefined,{signal:signal.signal});await ready;await assert.rejects(store.submit(id,randomUUID(),"并发"),/CONVERSATION_BUSY/);signal.abort();release([]);await assert.rejects(pending,/CONTEXT_FLOW_CANCELLED/);assert.equal(models,0);assert.deepEqual(store.messages(id),[]);
 store.readRecentContext=()=>{throw Error("private source failure");};await assert.rejects(store.submit(id,randomUUID(),"猫"),/CONTEXT_FLOW_FAILED: NODE_FAILED/);assert.equal(models,0);assert.deepEqual(store.messages(id),[]);
 }finally{store.close();}
});

test("flow switch keeps Web on the library context protocol",async()=>{
 const previous=process.env.STARDUST_WEB_CONTEXT_FLOW;process.env.STARDUST_WEB_CONTEXT_FLOW="1";const seen=[],store=new ConversationService({chatContext:async messages=>{seen.push(messages);return "ok";}},":memory:");
 try{const id=store.create().id;await store.submit(id,randomUUID(),"Web输入");process.env.STARDUST_WEB_CONTEXT_FLOW="0";await store.submit(id,randomUUID(),"关闭图");assert.match(JSON.stringify(seen.at(-1)),/Web输入/);assert.match(seen.at(-1).find(message=>message.content.startsWith("<context>")).content,/<short-term>/);assert.equal(seen.at(-1).at(-1).content,"关闭图");}
 finally{store.close();if(previous===undefined)delete process.env.STARDUST_WEB_CONTEXT_FLOW;else process.env.STARDUST_WEB_CONTEXT_FLOW=previous;}
});
