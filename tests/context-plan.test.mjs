import assert from "node:assert/strict";
import { test } from "node:test";
import { validateContextPlan } from "../apps/server/dist/context-plan.js";
import { contextScopeId } from "../apps/server/dist/context-scope.js";

const records=[{id:"m1",conversationId:"c1",personRefs:["p1"]},{id:"m2",conversationId:"c1",personRefs:["p2"]},{id:"m3",conversationId:"c2",personRefs:["p3"]}];
const entries=[{id:"e1",conversationId:"c1",version:2,personRefs:["p1"]},{id:"e2",conversationId:"c1",version:1,personRefs:["p2"]},{id:"e3",conversationId:"c2",version:3,personRefs:["p3"]}];
const synthesis={kind:"synthesize",records,entries};
const validate=ops=>validateContextPlan({operations:ops},synthesis);
const update={type:"update",target:"e1",version:2,sources:["m1"],content:"[[person:p1]]继续处理已有经历。"};
const create={type:"create",sources:["m2"],content:"[[person:p2]]开始新的经历。"};
const omit={type:"omit",sources:["m3"]};

test("scope keys distinguish trusted sources without using display names",()=>{
  const a={channelId:"qq-bot",starcoreId:"qq-bot",instanceId:"bot-a",conversationId:"room-a"};
  const b={...a,instanceId:"bot-b"}, c={...a,conversationId:"room-b"};
  assert.equal(contextScopeId(a),contextScopeId(b));
  assert.equal(contextScopeId(a),contextScopeId(c));
  assert.notEqual(contextScopeId(a,"instance"),contextScopeId(b,"instance"));
  assert.equal(contextScopeId(a,"instance"),contextScopeId(c,"instance"));
  assert.notEqual(contextScopeId(a,"conversation"),contextScopeId(c,"conversation"));
  assert.notEqual(contextScopeId(a,"conversation"),contextScopeId(b,"conversation"));
  assert.throws(()=>contextScopeId({...a,instanceId:undefined},"conversation"),/INVALID_CONTEXT_SCOPE/);
  assert.doesNotMatch(contextScopeId(a,"conversation"),/bot-a|room-a/);
});

test("a complete synthesis can update, create and omit while tracing every input",()=>{
  assert.deepEqual(validate([update,create,omit]),[update,create,omit]);
  const repeated={...create,sources:["m1","m2"]};
  assert.deepEqual(validate([update,repeated,omit]),[update,repeated,omit]);
  assert.throws(()=>validate([update,create]),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validate([update,{...create,sources:["m1","m2"]},{type:"omit",sources:["m1","m3"]}]),/INVALID_CONTEXT_PLAN/);
});

test("plans reject stale, duplicate, unknown and cross-conversation targets",()=>{
  for (const bad of [
    {...update,version:1}, {...update,target:"missing"}, {...update,sources:["m3"]},
    {...create,sources:["m2","m3"]}, {...create,content:"[[person:p3]]做了事"},
    {...create,content:"[[person:p"}, {...create,content:"[[person:unknown]]做了事"},
  ]) assert.throws(()=>validate([bad,create,omit]),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validate([{type:"merge",targets:[{id:"e1",version:2},{id:"e3",version:3}],sources:["m1"],content:"合并"},create,omit]),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validate([update,{...update,sources:["m2"]},omit]),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validate([{...update,unexpected:true},create,omit]),/INVALID_CONTEXT_PLAN/);
});

test("organizing permits no-op, updates, merges and forgetting without new sources",()=>{
  const input={kind:"organize",records:[],entries};
  assert.deepEqual(validateContextPlan({operations:[]},input),[]);
  const operations=[{type:"merge",targets:[{id:"e1",version:2},{id:"e2",version:1}],sources:[],content:"[[person:p1]]与[[person:p2]]一起完成经历。"},{type:"forget",target:"e3",version:3}];
  assert.deepEqual(validateContextPlan({operations},input),operations);
  assert.throws(()=>validateContextPlan({operations:[{type:"forget",target:"e1",version:2}]},synthesis),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validateContextPlan({operations:[{type:"create",sources:[],content:"伪造"}]},input),/INVALID_CONTEXT_PLAN/);
  assert.throws(()=>validateContextPlan({operations:[{type:"update",target:"e1",version:1,sources:[],content:"错误版本"}]},input),/INVALID_CONTEXT_PLAN/);
});
