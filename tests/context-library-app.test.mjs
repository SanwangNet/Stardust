import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

async function until(fn) {for(let i=0;i<500;i++){const value=await fn();if(value)return value;await sleep(20);}assert.fail("condition not reached");}
function start(root,hold=false) {
  const child=fork(new URL("./fixtures/context-library-app.mjs",import.meta.url),[],{env:{...process.env,STARDUST_STORAGE_ROOT:root,STARDUST_TEST_HOLD:hold?"1":"0"},stdio:["ignore","ignore","pipe","ipc"]});
  const calls=[],events=[];let origin,error="";child.stderr.on("data",chunk=>error+=String(chunk));
  child.on("message",message=>{if(message.type==="listening")origin=`http://127.0.0.1:${message.port}`;if(message.type==="dispatch")calls.push(message.xml);if(message.type?.startsWith("qq-"))events.push(message);});
  return {child,calls,events,ready:()=>until(()=>{if(child.exitCode!==null)throw Error(error);return origin;}),close:()=>new Promise(resolve=>{child.once("exit",resolve);child.send("close");})};
}
test("formal application creates, updates, organizes and recovers context across restart",async t=>{
  const root=mkdtempSync(join(tmpdir(),"stardust-formal-context-"));let app=start(root,true);
  t.after(async()=>{if(app?.child.connected)await app.close();rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  let origin=await app.ready();
  const page=await (await fetch(origin+"/")).text(),main=await (await fetch(origin+"/main.js")).text();
  assert.match(page,/id="global-content"/);assert.doesNotMatch(page,/最高压缩层级|层级合并规则/);
  assert.match(main,/initializeContextLibraryUI/);assert.doesNotMatch(main,/initializeGlobalContextUI/);
  const request=async(path,method="GET",body)=>{const result=await fetch(origin+path,{method,headers:{origin,...(body===undefined?{}:{"content-type":"application/json"})},...(body===undefined?{}:{body:JSON.stringify(body)})});const json=await result.json();assert.ok(result.ok,JSON.stringify(json));return json;};
  let state=await request("/api/v1/context");
  await request("/api/v1/context/settings","PUT",{...state.settings,modelId:"test",capacity:2,organizeThreshold:1,autoOrganize:true});
  const {conversation}=await request("/api/v1/conversations","POST",{title:"项目"});
  const send=content=>request(`/api/v1/conversations/${conversation.id}/messages`,"POST",{requestId:randomUUID(),content});
  await send("开始项目");
  state=await until(async()=>{const data=await request("/api/v1/context");return data.jobs.some(job=>job.kind==="organize" && job.status==="done") && data;});
  const scope=state.scopes[0].id;
  let entries=(await request(`/api/v1/context/scopes/${scope}/entries`)).entries;
  assert.equal(entries.length,1);const entryId=entries[0].id;
  await request(`/api/v1/context/scopes/${scope}/settings`,"PUT",{capacity:null,organizeThreshold:null,autoOrganize:false});
  await send("再次讨论并完成项目");
  entries=await until(async()=>{const rows=(await request(`/api/v1/context/scopes/${scope}/entries`)).entries;return rows[0]?.version===2 && rows;});
  assert.equal(entries[0].id,entryId);assert.match(entries[0].content,/成功经历/);
  const answer=await send("项目状态是什么");assert.match(JSON.stringify(answer),/读取到更新后的经历/);
  await until(async()=>{const data=await request("/api/v1/context");return !data.jobs.some(job=>["pending","processing"].includes(job.status));});
  const manual=await request(`/api/v1/context/scopes/${scope}/organize`,"POST");
  await until(async()=>{const data=await request("/api/v1/context");return data.jobs.some(job=>job.id===manual.jobId && job.status==="done");});
  await send("固定挂起");
  await until(async()=>{const data=await request("/api/v1/context");return data.jobs.some(job=>job.kind==="synthesize" && job.status==="processing");});
  await app.close();app=start(root);origin=await app.ready();
  await until(async()=>{const data=await request("/api/v1/context");return data.jobs.some(job=>job.kind==="synthesize" && job.status==="done" && app.calls.some(xml=>xml.includes("固定挂起")));});
  entries=(await request(`/api/v1/context/scopes/${scope}/entries`)).entries;
  assert.equal(entries[0].id,entryId);assert.ok(entries[0].version>=3);
  for(const [n,bot,type,conversationId] of [[1,"bot-a","group","group-a"],[2,"bot-a","private","user-a"],[3,"bot-b","group","group-a"]]) {
    app.child.send({type:"qq",value:{channelId:"qq-bot",identityAccountId:bot,conversationType:type,conversationId,senderId:"sender-a",senderName:"小白",messageId:`qq-${n}`,timestamp:new Date().toISOString(),content:`QQ 测试 ${n}`}});
    const result=await until(()=>app.events.find(event=>event.id===`qq-${n}`));assert.equal(result.type,"qq-done",result.error);
  }
  const qqScopes=(await request("/api/v1/context")).scopes.filter(item=>item.channelId==="qq-bot");
  assert.equal(qqScopes.length,3);
  assert.equal(qqScopes.filter(item=>item.mode==="channel").length,1);
  assert.equal(qqScopes.filter(item=>item.kind==="group").length,2);
  assert.equal(qqScopes.reduce((sum,item)=>sum+item.conversations.length,0),3);
  const db=new DatabaseSync(join(root,"data","conversations.sqlite"));
  try {assert.equal(db.prepare("PRAGMA user_version").get().user_version,17);assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('context_jobs','context_blocks','context_grants')").get().n,0);assert.ok(db.prepare("SELECT count(*) AS n FROM messages").get().n>=8);}finally{db.close();}
});
