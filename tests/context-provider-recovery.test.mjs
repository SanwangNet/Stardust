import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ModelService } from "../apps/server/dist/model.js";
import { LogService } from "../apps/server/dist/logger.js";
import { qqKeys } from "../apps/server/dist/history-provenance.js";

const event=n=>({channelId:"qq-bot",identityAccountId:"bot",conversationType:"group",conversationId:"room",senderId:"sender",messageId:`m${n}`,timestamp:"2026-01-01T00:00:00Z",content:`项目讨论 ${n}`});
const until=async fn=>{for(let n=0;n<500;n++){const value=fn();if(value)return value;await sleep(20);}assert.fail("condition not reached");};
const modelFor=fetcher=>new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
  {getKey:()=>({key:"",fileKey:""})},fetcher,new LogService(20,()=>{}));
const success=init=>{const xml=JSON.parse(init.body).messages.at(-1).content,sources=[...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
  return Response.json({choices:[{message:{content:JSON.stringify({operations:[{type:"omit",sources}]})}}]});};
function start(t,fetcher){const store=new ConversationService(modelFor(fetcher),":memory:");t.after(()=>store.close());
  store.library.configure({...store.library.settings(),modelId:"model-a",capacity:2,autoOrganize:false});store.startContext();store.recordQQ(event(1));store.recordQQ(event(2));return store;}

test("an in-flight failure from old settings does not pause the newly configured model",async t=>{
  let release,calls=0;const store=start(t,async(_url,init)=>{calls++;if(calls===1){await new Promise(resolve=>release=resolve);return Response.json({error:{code:"invalid_api_key"}},{status:401});}return success(init);});
  await until(()=>release);store.library.configure({...store.library.settings(),modelId:"model-b"});release();
  await until(()=>store.library.overview().jobs.some(job=>job.status==="done"));assert.equal(calls,2);assert.equal(store.library.overview().service.state,"ready");
});

test("unknown 403 does not pause the entire service or consume source records",async t=>{
  let calls=0;const store=start(t,async()=>{calls++;return Response.json({error:{code:"custom_error"}},{status:403});});
  await until(()=>store.library.overview().jobs.some(job=>job.status==="failed"));
  assert.equal(calls,3);assert.equal(store.library.overview().service.state,"ready");assert.equal(store.library.records(qqKeys(event(1)).conversationId).length,2);
});

test("service outages do not exhaust validation retries",async t=>{
  let calls=0;const store=start(t,async()=>++calls<=3 ? Response.json({error:{code:"busy"}},{status:503}) : Response.json({choices:[{message:{content:"{}"}}]}));
  for(let n=1;n<=3;n++){await until(()=>calls===n && store.library.overview().service.state==="unavailable");store.library.resumeService();}
  const job=await until(()=>store.library.overview().jobs.find(item=>item.attempts===4 && item.error==="INVALID_CONTEXT_PLAN"));
  assert.equal(job.status,"pending");assert.equal(store.library.records(qqKeys(event(1)).conversationId).length,2);
});

test("authentication failure pauses the service and configuration change recovers it",async t=>{
  let broken=true,calls=0;const store=start(t,async(_url,init)=>{calls++;return broken?Response.json({error:{code:"invalid_api_key"}},{status:401}):success(init);});
  await until(()=>store.library.overview().service.state==="auth_failed");assert.equal(calls,1);
  assert.equal(store.library.records(qqKeys(event(1)).conversationId).length,2);
  broken=false;store.library.configure({...store.library.settings(),modelId:"model-b"});await until(()=>store.library.overview().jobs.some(job=>job.status==="done"));
  assert.equal(calls,2);assert.equal(store.library.overview().service.state,"ready");
});

test("rate limiting honors Retry-After and explicit resume allows recovery",async t=>{
  let limited=true,calls=0;const store=start(t,async(_url,init)=>{calls++;return limited?Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"Retry-After":"30"}}):success(init);});
  const paused=await until(()=>{const state=store.library.overview().service;return state.state==="rate_limited" && state;});
  assert.ok(paused.retryAt-Date.now()>25000);await sleep(200);assert.equal(calls,1);
  limited=false;store.library.resumeService();await until(()=>store.library.overview().jobs.some(job=>job.status==="done"));assert.equal(calls,2);
});
