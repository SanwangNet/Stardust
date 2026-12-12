import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelService } from "../apps/server/dist/model.js";
import { upstreamDiagnostic } from "../apps/server/dist/model-diagnostics.js";
import { LogService } from "../apps/server/dist/logger.js";

function sseFrame(content) { return `data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`; }

test("provider rejects context capacity with a structured error, distinct from ordinary bad requests",async ()=>{
  let code="context_length_exceeded";
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>Response.json({error:{code}},{status:400}));
  const run=()=>model.compressContext("compress","指令","输入",new AbortController().signal);
  await assert.rejects(run(),{code:"CONTEXT_TOO_LARGE"});
  code="invalid_model";
  await assert.rejects(run(),{code:"UPSTREAM_BAD_REQUEST"});
});

test("compression failure diagnostics suppress credentials and echoed input",async ()=>{
  const key="sk-private-credential-123", content="一段不应泄露的私密对话原文";
  const logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key,fileKey:""})},async()=>Response.json({error:{code:"invalid_model",message:`${key} ${content}`}},{status:400}),logs);
  const input=JSON.stringify([{content}]);
  await assert.rejects(model.compressContext("compress","私人压缩指令",input,new AbortController().signal,{taskId:"task-1"}), error=>{
    assert.equal(error.diagnostic.status,400);
    assert.equal(error.diagnostic.code,"invalid_model");
    assert.doesNotMatch(JSON.stringify(error.diagnostic),/sk-private-credential-123|一段不应泄露的私密对话原文/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(logs.read()),/sk-private-credential-123|一段不应泄露的私密对话原文|私人压缩指令/);
});

test("compression network diagnostics distinguish connection failures without logging raw exceptions",async ()=>{
  const logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{throw Object.assign(new Error("private exception data"),{cause:{code:"ECONNREFUSED"}});},logs);
  await assert.rejects(model.compressContext("compress","instructions","private content",new AbortController().signal,{taskId:"task-2"}), error=>{
    assert.equal(error.diagnostic.category,"CONNECTION_REFUSED");
    assert.equal(error.diagnostic.code,"ECONNREFUSED");
    return true;
  });
  assert.doesNotMatch(JSON.stringify(logs.read()),/private exception data|private content/);
});

test("compression streaming is independent of the main model and joins SSE chunks",async ()=>{
  const requests=[];
  let mainStream=false;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:mainStream}})},
    {getKey:()=>({key:"",fileKey:""})},async(_url,init)=>{
      const body=JSON.parse(init.body);requests.push({body,accept:init.headers.Accept});
      if(!body.stream) return Response.json({choices:[{message:{content:"普通回复"}}]});
      const raw=Buffer.from(sseFrame('{"decision":"compress","content":"摘')+sseFrame('要"}')+'data: [DONE]\n\n');
      return new Response(new ReadableStream({start(c){ for(let i=0;i<raw.length;i+=3)c.enqueue(raw.subarray(i,i+3));c.close(); }}),{headers:{"content-type":"text/event-stream"}});
    },new LogService(20,()=>{}));
  await model.chatContext([{role:"user",content:"普通输入"}]);
  assert.equal(await model.compressContext("compress","指令","输入",new AbortController().signal,{taskId:"test",stream:true}),'{"decision":"compress","content":"摘要"}');
  mainStream=true;
  await model.compressContext("compress","指令","输入",new AbortController().signal,{taskId:"test",stream:false});
  await model.chatContext([{role:"user",content:"普通输入"}]);
  assert.deepEqual(requests.map(r=>r.body.stream),[false,true,false,true]);
  assert.deepEqual(requests.map(r=>r.accept),["application/json","text/event-stream","application/json","text/event-stream"]);
});

test("streamed compression diagnoses incomplete streams, timeouts, and SSE provider errors",async t=>{
  let mode="incomplete";const logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:40,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{
      const body=mode==="incomplete" ? sseFrame('{"decision":') : mode==="error" ? 'event: error\ndata: {"error":{"code":"stream_problem","message":"Upstream failed."}}\n\n' : new ReadableStream({start(c){c.enqueue(Buffer.from(sseFrame('{"decision":')));}});
      return new Response(body,{headers:{"content-type":"text/event-stream"}});
    },logs);
  const run=(timeoutMs)=>model.compressContext("compress","指令","输入",new AbortController().signal,{taskId:"stream-task",stream:true,timeoutMs});
  await assert.rejects(run(),error=>error.code==="STREAM_INCOMPLETE" && error.diagnostic.category==="STREAM_INCOMPLETE");
  mode="error";await assert.rejects(run(),error=>error.diagnostic.code==="stream_problem" && error.diagnostic.status===200);
  t.mock.timers.enable({apis:["setTimeout"]});
  mode="timeout";
  let timedOutErr=null;
  const pending=run(180_000).catch(err=>{timedOutErr=err;});
  for(let i=0;i<6;i++) await new Promise(r=>setImmediate(r));
  t.mock.timers.tick(40);
  for(let i=0;i<6;i++) await new Promise(r=>setImmediate(r));
  assert.equal(timedOutErr,null,"Main model 40ms timeout must not truncate background compression");
  t.mock.timers.tick(180_000);
  await pending;
  assert.equal(timedOutErr?.code,"TIMEOUT");
  assert.equal(timedOutErr?.diagnostic?.category,"TIMEOUT");
  const entries=logs.read().entries;assert.equal(entries.length,3);assert.ok(entries.every(e=>e.details.taskId==="stream-task"));
});

test("Retry-After accepts valid HTTP dates and rejects arbitrary header text",async ()=>{
  const date=new Date(Date.now()+40_000).toUTCString();
  const good=await upstreamDiagnostic(Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"retry-after":date}}),"https://example.test",[],"");
  const bad=await upstreamDiagnostic(Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"retry-after":"invalid"}}),"https://example.test",[],"");
  assert.ok(good.retryAfterMs>=38_000 && good.retryAfterMs<=40_000);assert.equal(bad.retryAfterMs,undefined);
});
