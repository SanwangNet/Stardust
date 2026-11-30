import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ConversationService as Legacy } from "./fixtures/legacy-context.mjs";
import { qqKeys } from "../apps/server/dist/history-provenance.js";
import { builtInWebContextFlow } from "../apps/server/dist/web-context-flow.js";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ModelError, ModelService } from "../apps/server/dist/model.js";
import { upstreamDiagnostic } from "../apps/server/dist/model-diagnostics.js";
import { compressionPrompt } from "../apps/server/dist/context-compression-prompt.js";
import { migrateContextWindow } from "../apps/server/dist/context-lifecycle.js";
import { LogService } from "../apps/server/dist/logger.js";

const group = (n, room = "group-a", bot = "bot-a", sender = n % 2 ? "source-alice" : "source-bob") => ({
  channelId:"qq-bot", identityAccountId:bot, conversationType:"group", conversationId:room,
  messageId:`message-${n}`, senderId:sender, timestamp:new Date().toISOString(), content:`原始消息 ${n}，关于项目及后续行动的完整内容。`,
});
const settings = { modelId:"compression-model", prompt:"保留测试决策。", threshold:2, maxLevel:2 };
const decision = content => JSON.stringify({decision:"compress",content});
async function until(get, message = "condition not reached") {
  for (let n=0;n<400;n++) {
    const value = get();
    if (value) return value;
    await sleep(20);
  }
  assert.fail(message);
}
function file() {
  const root = mkdtempSync(join(tmpdir(),"stardust-context-"));
  return join(root,"conversations.sqlite");
}
const clean = path => rmSync(dirname(path),{recursive:true,force:true,maxRetries:10,retryDelay:100});
function configure(store, capacity, config = settings) {
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity});
  store.lifecycle.configure(config);
  store.startContext();
}

test("overview groups QQ sessions by a stable redacted bot instance", async t => {
  const store = new ConversationService({chatContext:async()=>""}, ":memory:");
  t.after(()=>store.close());
  await store.context.forQQ(group(1,"room-a","bot-one")).observe();
  await store.context.forQQ(group(2,"room-b","bot-one")).observe();
  await store.context.forQQ(group(3,"room-c","bot-two")).observe();
  const partitions=store.lifecycle.overview().partitions.filter(row=>row.channelId==="qq-bot");
  const alias=room=>partitions.find(row=>row.id===qqKeys(group(1,room,room==="room-c"?"bot-two":"bot-one")).conversationId).botInstance;
  assert.equal(alias("room-a"),alias("room-b"));
  assert.notEqual(alias("room-a"),alias("room-c"));
  assert.doesNotMatch(JSON.stringify(partitions),/bot-one|bot-two/);
});

test("clearing one source removes its context and cancels in-flight compression without re-admitting history", async t => {
  let release;
  let calls=0;
  const store=new ConversationService({chatContext:async()=>"",compressContext:async()=>{
    calls++;
    if (calls===2) await new Promise(resolve=>release=resolve);
    return decision("摘要");
  }},":memory:");
  t.after(()=>{release?.();store.close();});
  configure(store,2);
  const id=qqKeys(group(1)).conversationId;
  const otherId=qqKeys(group(1,"other-room")).conversationId;
  await store.context.forQQ(group(1)).observe();
  await store.context.forQQ(group(2)).observe();
  await until(()=>store.lifecycle.blocks(id).length===1);
  await store.context.forQQ(group(3)).observe();
  await store.context.forQQ(group(4)).observe();
  await until(()=>release);
  await store.context.forQQ(group(5,"other-room")).observe();
  store.lifecycle.clearConversation(id);
  assert.deepEqual(store.lifecycle.records(id),[]);
  assert.deepEqual(store.lifecycle.blocks(id),[]);
  assert.deepEqual(store.lifecycle.overview(id).jobs,[]);
  assert.equal(store.messages(id).length,4);
  assert.equal(store.lifecycle.records(otherId).length,1);
  await store.context.forQQ(group(1)).observe();
  assert.equal(store.lifecycle.records(id).length,0);
  release();
  await sleep(50);
  assert.deepEqual(store.lifecycle.blocks(id),[]);
  await store.context.forQQ(group(6)).observe();
  assert.equal(store.lifecycle.records(id).length,1);
  assert.throws(()=>store.lifecycle.clearConversation(randomUUID()),/NOT_FOUND/);
});

test("50 records freeze a batch, buffer remains readable, and exactly one result advances the window", async t => {
  let release, called = 0, compressionInput;
  const model = {
    chatContext:async()=> "Web 回复",
    synthesizeGlobalContext:async()=>assert.fail("legacy synthesis should not run"),
    async compressContext(id, prompt, input) {
      called++;
      assert.equal(id,settings.modelId);
      assert.match(prompt,/保留测试决策/);
      compressionInput=input;
      await new Promise(resolve=>release=resolve);
      return decision("已记录项目进展");
    },
  };
  const store = new ConversationService(model,":memory:");
  t.after(()=>{release?.();store.close();});
  store.people.upsertSpace({providerId:"qq",accountId:"bot-a",spaceType:"group",externalId:"group-a",displayName:'测试群"&<名称>',observedAt:new Date().toISOString(),source:"test"});
  store.startContext();
  const id=qqKeys(group(0)).conversationId;
  const web=store.create();
  await store.submit(web.id,randomUUID(),"Web 私有输入");
  for(let n=0;n<50;n++) await store.context.forQQ(group(n)).observe();
  const pending=await until(()=>store.lifecycle.overview(id).jobs.find(job=>job.status==="pending"));
  assert.equal(store.lifecycle.overview().configured,false);
  assert.equal(called,0);
  assert.equal(pending.refs.length,50);
  assert.deepEqual(store.lifecycle.overview().channels.map(({channelId,capacity,count})=>[channelId,capacity,count]),[["qq-bot",50,50],["web",50,2]]);
  store.lifecycle.configure(settings);
  await until(()=>release);
  assert.equal([...compressionInput.matchAll(/<message\b/g)].length,50);
  assert.match(compressionInput,/groupname="测试群&quot;&amp;&lt;名称&gt;"/);
  assert.equal(new Set([...compressionInput.matchAll(/\bsender="([^"]+)"/g)].map(match=>match[1])).size,2);
  assert.doesNotMatch(compressionInput,/source-alice|source-bob|Web 私有输入/);
  for(let n=50;n<58;n++) await store.context.forQQ(group(n)).observe();
  assert.equal(store.lifecycle.overview(id).partitions.find(row=>row.id===id).buffered,8);
  const current=group(58), snapshot=await store.context.forQQ(current).prepare();
  assert.equal(snapshot.recentSequences.length,58);
  assert.equal(snapshot.messages.filter(m=>m.content===current.content).length,1);
  assert.match(JSON.stringify(snapshot.messages),/原始消息 57/);
  assert.doesNotMatch(JSON.stringify(snapshot.messages),/Web 私有输入/);
  release();
  await until(()=>store.lifecycle.blocks(id).length===1);
  assert.equal(called,1);
  assert.equal(store.lifecycle.records(id).length,9);
  assert.equal(store.messages(id).length,59);
  assert.equal(store.lifecycle.sources(pending.id).length,50);
  await store.context.forQQ(group(0)).observe();
  assert.equal(store.lifecycle.records(id).length,9);
  const next=await store.context.forQQ(group(59)).prepare();
  assert.deepEqual(next.selectedEntryIds,[pending.id]);
  assert.match(JSON.stringify(next.messages),/已记录项目进展/);
  assert.doesNotMatch(JSON.stringify(next.messages),/原始消息 0，/);
  const unrelated=await store.context.forQQ(group(60,"group-a","another-bot")).prepare();
  assert.deepEqual(unrelated.selectedEntryIds,[]);
  assert.doesNotMatch(JSON.stringify(await store.context.forWeb(web.id).prepare("项目怎么样")),/已记录项目进展/);
  assert.equal(store.globalContext.jobs("web:default").length,0);
  assert.equal(store.globalContext.jobs(id).length,0);
});

test("an already compressed QQ trigger cannot reappear inside historical context",async t=>{
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("包含之前批次的摘要")},":memory:");
  t.after(()=>store.close());configure(store,2,{...settings,maxLevel:1});
  store.recordQQ(group(0));store.recordQQ(group(1));
  const id=qqKeys(group(0)).conversationId;
  await until(()=>store.lifecycle.blocks(id).length===1);
  const snapshot=await store.context.forQQ(group(1)).prepare();
  assert.equal(snapshot.selectedEntryIds.length,0);
  assert.doesNotMatch(snapshot.messages[1].content,/包含之前批次的摘要|原始消息 1/);
  assert.equal(snapshot.messages.at(-1).content,group(1).content);
});

test("L1 to L2 retires children, traces sources, and stays within the conversation and maximum layer", async t=>{
  const traces=[];
  const store=new ConversationService({chatContext:async()=> "答复",compressContext:async(_id,prompt,input)=>{
    traces.push({prompt,input});
    return decision(prompt.includes("递归压缩") ? "合并" : "任务要点");
  }},":memory:");
  t.after(()=>store.close());
  configure(store,2);
  const id=qqKeys(group(0)).conversationId;
  for(let n=0;n<8;n++) store.recordQQ(group(n));
  await until(()=>store.lifecycle.blocks(id).filter(block=>block.level===2).length===2);
  const data=store.lifecycle.overview(id);
  assert.equal(data.blocks.filter(block=>block.level===1 && !block.active).length,4);
  assert.ok(!traces.some(item=>item.prompt.includes("L3")));
  assert.ok(traces.some(item=>item.input.includes("<short-term><message")));
  assert.ok(traces.some(item=>item.input.includes("<long-term level=\"1\"><summary>任务要点</summary></long-term>")));
  assert.ok(traces.every(item=>item.input.startsWith("<context><channel ") && item.input.endsWith("</context>")));
  assert.ok(data.jobs.every(job=>job.level<2));
  assert.deepEqual(data.topLevel,{level:2,count:2,bytes:12,overThresholdPartitions:1});
  const outer=store.lifecycle.blocks(id)[0], children=store.lifecycle.sources(outer.id);
  assert.equal(children.length,2);
  assert.deepEqual(children.flatMap(child=>store.lifecycle.sources(child.id)).map(source=>source.sequence),[1,2,3,4]);
  const snapshot=await store.context.forQQ(group(9)).prepare();
  assert.equal(snapshot.selectedEntryIds.length,2);
  assert.doesNotMatch(JSON.stringify(snapshot.messages),/任务要点|原始消息 0/);
  const other=await store.context.forQQ(group(10,"group-b")).prepare();
  assert.deepEqual(other.selectedEntryIds,[]);
});

test("failed output remains active across retries, while explicit omission archives only the fixed input", async t=>{
  let broken=true;
  const store=new ConversationService({chatContext:async()=> "答复",compressContext:async()=>broken ? "{}" : '{"decision":"omit"}'},":memory:");
  t.after(()=>store.close());
  configure(store,2);
  const id=qqKeys(group(1)).conversationId;
  store.recordQQ(group(1));store.recordQQ(group(2));
  const job=await until(()=>store.lifecycle.overview(id).jobs.find(job=>job.status==="failed"));
  assert.equal(job.attempts,3);assert.equal(job.error,"INVALID_COMPRESSION_FORMAT");
  assert.equal(store.lifecycle.records(id).length,2);
  broken=false;store.lifecycle.retry(job.id);
  await until(()=>store.lifecycle.overview(id).jobs.find(item=>item.id===job.id && item.status==="omitted"));
  assert.deepEqual(store.lifecycle.records(id),[]);
  assert.deepEqual(store.lifecycle.blocks(id),[]);
  assert.equal(store.messages(id).length,2);
});

test("an interrupted file worker batch resumes with the same job and original references", async t=>{
  const path=file(), id=qqKeys(group(0)).conversationId;
  const model={chatContext:async()=> "答复",compressContext:async()=>new Promise(()=>{})};
  let store=new ConversationService(model,path);
  t.after(()=>{store.close();clean(path);});
  configure(store,2);
  await store.context.forQQ(group(0)).observe();
  await store.context.forQQ(group(1)).observe();
  const running=await until(()=>store.lifecycle.overview(id).jobs.find(job=>job.status==="processing"));
  await store.context.forQQ(group(2)).observe();
  store.close();
  store=new ConversationService({...model,compressContext:async()=>decision("恢复成功")},path);
  configure(store,2);
  await until(()=>store.lifecycle.blocks(id)[0]);
  const result=store.lifecycle.overview(id);
  assert.equal(result.jobs.length,1);
  assert.equal(result.jobs[0].id,running.id);
  assert.equal(result.jobs[0].attempts,2);
  assert.deepEqual(result.jobs[0].refs,running.refs);
  assert.equal(result.records.length,1);
  const source=store.messages(id)[0];
  const db=new DatabaseSync(path);
  db.prepare("DELETE FROM messages WHERE id=?").run(source.id);
  db.close();
  assert.deepEqual(store.lifecycle.blocks(id),[]);
  assert.equal(store.lifecycle.overview(id).blocks[0].valid,false);
});

test("schema 11 upgrades with bounded bootstrap, archived summaries, and no topic job replay", async t=>{
  const path=file(), legacy=new Legacy({chatContext:async()=> "长回应"},path);
  const id=qqKeys(group(0)).conversationId, web=legacy.create();
  await legacy.submit(web.id,randomUUID(),"旧 Web 历史");
  for(let n=0;n<56;n++) legacy.recordQQ(group(n));
  const source=legacy.messages(id)[0];
  const entry=legacy.globalContext.createMemory({owner:id,topic:"旧主题",content:"旧摘要",subject:{kind:"conversation",id},
    visibility:{kind:"conversation",conversationId:id},messageIds:[source.id]});
  legacy.close();
  const store=new ConversationService({chatContext:async()=> "新回应",synthesizeGlobalContext:async()=>assert.fail("legacy job replayed")},path);
  t.after(()=>{store.close();clean(path);});store.startContext();
  assert.equal(store.messages(id).length,56);
  assert.equal(store.lifecycle.records(id).length,50);
  assert.equal(store.globalContext.memorySources(entry)[0].messageId,source.id);
  assert.equal(store.globalContext.counts("web:default").pending,1);
  await store.context.forQQ(group(0)).observe();
  assert.equal(store.lifecycle.records(id).length,50);
  assert.doesNotMatch(JSON.stringify(await store.context.forQQ(group(56)).prepare()),/旧摘要/);
  const db=new DatabaseSync(path);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version,13);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  db.close();
});

test("channel capacity spans groups, private talks and Bot accounts, with isolated subjobs and bounded failure", async t=>{
  const inputs=[];
  const low=group(0,"low-room"), first=qqKeys(low).conversationId;
  const middle=group(1,"main-room");
  const priv={...group(20,"private-target","bot-b"),conversationType:"private"};
  const store=new ConversationService({
    chatContext:async()=> "Web回复",
    async compressContext(_model,_prompt,input) {
      inputs.push(input);
      if (input.includes("低活跃")) throw new Error("NETWORK_ERROR");
      return decision("项目记录");
    },
  },":memory:");
  t.after(()=>store.close());store.startContext();
  store.recordQQ({...low,content:"低活跃会话里的项目事项"});
  for(let i=1;i<=19;i++) store.recordQQ({...middle,messageId:`middle-${i}`,content:`群聊项目原文 ${i}`});
  for(let i=20;i<=48;i++) store.recordQQ({...priv,messageId:`private-${i}`,content:`私聊项目原文 ${i}`});
  const web=store.create();
  await store.submit(web.id,randomUUID(),"Web 独立容量");
  await sleep(80);
  assert.equal(store.lifecycle.overview().jobs.length,0);
  store.recordQQ({...priv,messageId:"private-49",content:"私聊最后一条项目原文"});
  const queued=await until(()=>{const data=store.lifecycle.overview();return data.jobs.length===2 && data;});
  const qq=queued.channels.find(channel=>channel.channelId==="qq-bot");
  assert.equal(qq.queued,49);assert.equal(qq.reason,"MODEL_NOT_CONFIGURED");
  assert.deepEqual(queued.jobs.map(job=>job.refs.length).sort((a,b)=>a-b),[19,30]);
  assert.equal(inputs.length,0);
  store.lifecycle.configure(settings);
  const finished=await until(()=>{const data=store.lifecycle.overview();return data.jobs.filter(job=>job.status==="done").length===2 && data;});
  assert.equal(finished.jobs.filter(job=>job.status==="done").length,2);
  assert.equal(finished.jobs.some(job=>job.resolution==="split"),false);
  assert.equal(store.lifecycle.records(first).length,1);
  for(const xml of inputs) assert.equal([...xml.matchAll(/<conversation\b/g)].length,1);
  assert.equal(store.messages(qqKeys(priv).conversationId).length,30);
  assert.equal(store.lifecycle.records(web.id).length,2);
});

test("confirmed input limits split ordered fixed batches and isolate a single blocked record", async t=>{
  const attempts=[];
  const store=new ConversationService({chatContext:async()=> "答复",compressContext:async(_id,_prompt,input)=>{
    const rows=[...input.matchAll(/<message\b[^>]*>(.*?)<\/message>/gs)].map(match=>match[1]);
    attempts.push(rows.map(row=>row.includes("永远超限") ? 1 : Number(/原始消息 (\d+)/.exec(row)?.[1])+1));
    if (rows.length>2 || rows.some(row=>row.includes("永远超限"))) throw new ModelError("CONTEXT_TOO_LARGE",400);
    return decision("事项");
  }},":memory:");
  t.after(()=>store.close());configure(store,4,{...settings,maxLevel:1});
  const start=group(0),id=qqKeys(start).conversationId;
  store.recordQQ({...start,content:"永远超限的记录原文"});
  for(let n=1;n<4;n++) store.recordQQ(group(n));
  const finished=await until(()=>{const data=store.lifecycle.overview(id);return data.jobs.some(job=>job.status==="done") && data.jobs.some(job=>job.resolution==="blocked") && data;});
  assert.deepEqual(attempts,[[1,2,3,4],[1,2],[3,4]]);
  assert.deepEqual(store.lifecycle.records(id).map(record=>record.sequence),[1,2]);
  assert.equal(finished.channels[0].blocked,2);
  assert.equal(finished.jobs.find(job=>job.resolution==="blocked").error,"SPLIT_TOO_SMALL");
  assert.ok(finished.jobs.filter(job=>job.resolution==="split").every(job=>job.inputBytes>0));
  assert.equal(store.messages(id).length,4);
});

test("deleting a frozen source retains surviving records for later planning", async t=>{
  const path=file(),id=qqKeys(group(0)).conversationId;
  let release,calls=0;
  const store=new ConversationService({chatContext:async()=> "答复",async compressContext(){
    if (++calls===1) await new Promise(resolve=>release=resolve);
    return decision("新摘要");
  }},path);
  t.after(()=>{release?.();store.close();clean(path);});
  configure(store,3,{...settings,maxLevel:1});
  for(let n=0;n<3;n++) store.recordQQ(group(n));
  await until(()=>release);
  const original=store.messages(id);
  const db=new DatabaseSync(path);db.prepare("DELETE FROM messages WHERE id=?").run(original[1].id);db.close();
  release();
  const data=await until(()=>{const view=store.lifecycle.overview(id);return view.jobs.some(job=>job.resolution==="replanned") && view;});
  const invalid=data.jobs.find(job=>job.resolution==="replanned");
  assert.equal(invalid.error,"SOURCE_INVALID");
  assert.deepEqual(store.lifecycle.records(id).map(row=>row.id).sort(),[original[0].id,original[2].id].sort());
  assert.equal(store.lifecycle.blocks(id).length,0);
});

test("an invalid ancestor is retired and its surviving descendants return to active context",async t=>{
  const path=file(),id=qqKeys(group(0)).conversationId;
  const store=new ConversationService({chatContext:async()=> "答复",compressContext:async(_id,prompt)=>decision(prompt.includes("递归压缩")?"合并":"事项")},path);
  t.after(()=>{store.close();clean(path);});
  configure(store,2);
  for(let n=0;n<4;n++) store.recordQQ(group(n));
  const root=await until(()=>store.lifecycle.blocks(id).find(block=>block.level===2));
  const children=store.lifecycle.sources(root.id);
  const db=new DatabaseSync(path);db.prepare("DELETE FROM messages WHERE id=?").run(store.messages(id)[0].id);db.close();
  const restored=await until(()=>store.lifecycle.blocks(id).find(block=>block.id===children[1].id));
  assert.equal(restored.level,1);
  assert.deepEqual(store.lifecycle.records(id).map(record=>record.sequence),[2]);
  assert.deepEqual(store.lifecycle.sources(restored.id).map(source=>source.sequence),[3,4]);
  const old=store.lifecycle.overview(id).blocks.find(block=>block.id===root.id);
  assert.equal(old.active,0);assert.equal(old.valid,false);
});

test("oversized model context reports zero dispatches with authorized sources intact", async t=>{
  let sends=0;
  const store=new ConversationService({chatContext:async()=>{sends++;return "答复";}},":memory:",1000);
  t.after(()=>store.close());
  const web=store.create(), q={...group(0),content:"较大的已授权输入".repeat(130)};
  store.recordQQ(q);
  store.lifecycle.grant(qqKeys(q).conversationId,web.id);
  await assert.rejects(store.submit(web.id,randomUUID(),"当前触发"),/CONTEXT_TOO_LARGE/);
  const trace=store.context.diagnostics.list()[0];
  assert.equal(sends,0);assert.equal(trace.dispatches,0);
  assert.equal(trace.error,"CONTEXT_TOO_LARGE");assert.ok(trace.inputBytes>1000);
  assert.equal(trace.short[0].channelId,"qq-bot");
  assert.equal(store.lifecycle.records(qqKeys(q).conversationId).length,1);
});

test("schema 12 upgrade retains active references, blocks and pending jobs without rewriting history", async t=>{
  const path=file(), legacy=new Legacy({chatContext:async()=> "答复"},path);
  const first=group(1), id=qqKeys(first).conversationId;
  legacy.recordQQ(first);legacy.recordQQ(group(2));legacy.recordQQ(group(3));
  const original=legacy.messages(id);
  legacy.close();
  const db=new DatabaseSync(path);
  migrateContextWindow(db);
  db.prepare("UPDATE context_records SET active=0 WHERE message_id=?").run(original[0].id);
  const done=randomUUID(), pending=randomUUID();
  const insert=db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at) VALUES(?,?,0,?,?,?)");
  insert.run(done,id,JSON.stringify([original[0].id]),"done","2026-01-01");
  insert.run(pending,id,JSON.stringify([original[1].id]),"pending","2026-01-02");
  db.prepare(`INSERT INTO context_blocks(id,conversation_id,level,content,first_at,last_at,first_sequence,last_sequence,created_at,model_id)
    VALUES(?,?,1,'已有压缩','2026-01-01','2026-01-01',1,1,'2026-01-01','original')`).run(done,id);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version,12);db.close();
  const store=new ConversationService({chatContext:async()=> "答复"},path);
  t.after(()=>{store.close();clean(path);});
  assert.deepEqual(store.messages(id),original);
  assert.deepEqual(store.lifecycle.records(id).map(row=>row.id),original.slice(1).map(row=>row.id));
  assert.equal(store.lifecycle.blocks(id)[0].id,done);
  assert.equal(store.lifecycle.sources(done)[0].id,original[0].id);
  assert.equal(store.lifecycle.overview(id).jobs.find(job=>job.id===pending).status,"pending");
});

test("new Web flow reads active blocks only when connected and retains complete authorized input or fails", async t=>{
  const store=new ConversationService({chatContext:async()=> "原始助手答复",compressContext:async()=>decision("Web 事件摘要")},":memory:",48_000,50,{contextFlow:{enabled:true}});
  t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"web",capacity:2});
  store.lifecycle.configure(settings);store.startContext();
  const web=store.create(), handle=store.context.forWeb(web.id);
  await handle.submit(randomUUID(),"完整原始用户内容，后续需要关注的事件。");
  await until(()=>store.lifecycle.blocks(web.id)[0]);
  assert.match(JSON.stringify(await handle.prepare("当前新问题")),/Web 事件摘要/);
  const flow=builtInWebContextFlow(), graph=flow.graphs.find(g=>g.id==="context");
  graph.edges=graph.edges.filter(edge=>edge.to.port!=="global");
  const read=store.lifecycle.blocks.bind(store.lifecycle);
  store.lifecycle.blocks=()=>assert.fail("disconnected long-term source was queried");
  assert.doesNotMatch(JSON.stringify(await handle.prepare("当前新问题",{flowDefinition:flow})),/Web 事件摘要/);
  store.lifecycle.blocks=read;
  graph.edges=graph.edges.filter(edge=>edge.to.port!=="current");
  await assert.rejects(handle.prepare("当前新问题",{flowDefinition:flow}),/MISSING_REQUIRED_INPUT/);
  const id=qqKeys(group(1)).conversationId;
  store.lifecycle.configure({...settings,modelId:""});
  store.recordQQ({...group(1),content:"甲".repeat(10000)});
  await assert.rejects(store.context.forQQ({...group(2),content:"乙".repeat(10000)}).prepare(),/CONTEXT_TOO_LARGE/);
  assert.equal(store.lifecycle.records(id).length,2);
});

test("control plane selects a compression model and reports independent provider requests", async t=>{
  const sent=[];
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main-model",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"credential-value",fileKey:""})},async(_url,init)=>{
      sent.push(JSON.parse(init.body));
      assert.equal(init.headers.Authorization,"Bearer credential-value");
      return Response.json({choices:[{message:{content:"答复"}}]});
    });
  const store=new ConversationService(model,":memory:");
  const app=createStardustServer({setupService:{getInitializationState:()=>({initialized:true})},extensionManager:{restore:async()=>{},shutdown:async()=>{},availableTools:()=>[]},
    modelService:model,conversationService:store});
  app.listen(0,"127.0.0.1");await once(app,"listening");
  t.after(()=>new Promise(resolve=>{app.closeAllConnections();app.close(resolve);}));
  const origin=`http://127.0.0.1:${app.address().port}`;
  const put=(originHeader,value=settings)=>fetch(origin+"/api/v1/context/settings",{method:"PUT",headers:{origin:originHeader,"content-type":"application/json"},body:JSON.stringify(value)});
  assert.equal((await put("https://other.test")).status,403);
  assert.equal((await put(origin)).status,200);
  const state=await (await fetch(origin+"/api/v1/context")).json();
  assert.equal(state.settings.modelId,"compression-model");
  assert.equal(state.settings.stream,false);
  assert.equal((await put(origin,{...settings,stream:true})).status,200);
  assert.equal((await (await fetch(origin+"/api/v1/context")).json()).settings.stream,true);
  const conversation=store.create();
  await store.submit(conversation.id,randomUUID(),"保留原始聊天记录");
  const clear=(id,originHeader)=>fetch(`${origin}/api/v1/context/conversations/${id}`,{method:"DELETE",headers:{origin:originHeader}});
  assert.equal((await clear(conversation.id,"https://other.test")).status,403);
  assert.equal(store.lifecycle.records(conversation.id).length,2);
  assert.equal((await clear(randomUUID(),origin)).status,404);
  assert.equal((await clear(conversation.id,origin)).status,200);
  assert.equal(store.lifecycle.records(conversation.id).length,0);
  assert.equal(store.messages(conversation.id).length,2);
  sent.length=0;
  await model.chatContext([{role:"user",content:"普通输入"}]);
  await model.compressContext(state.settings.modelId,"独立压缩提示","来源输入",new AbortController().signal);
  assert.deepEqual(sent.map(item=>item.model),["main-model","compression-model"]);
  assert.equal(sent[1].tools,undefined);
  assert.equal(sent[1].messages[0].content,"独立压缩提示");
});

test("provider rejects context capacity with a structured error, distinct from ordinary bad requests",async ()=>{
  let code="context_length_exceeded";
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>Response.json({error:{code}},{status:400}));
  const run=()=>model.compressContext("compress","指令","输入",new AbortController().signal);
  await assert.rejects(run(),{code:"CONTEXT_TOO_LARGE"});
  code="invalid_model";
  await assert.rejects(run(),{code:"UPSTREAM_BAD_REQUEST"});
});

test("compression diagnostics retain safe provider failures across restart without changing retry behavior", async t=>{
  const path=file(), key="sk-private-credential-123", original="秘密原文不应出现在诊断记录里";
  const logs=new LogService(100,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key,fileKey:""})},async()=>Response.json({error:{code:"model_unavailable",type:"invalid_model",message:"The requested model is unavailable."}},{status:401}),logs);
  let store=new ConversationService(model,path);
  t.after(()=>{store?.close();clean(path);});
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});
  store.lifecycle.configure({...settings,modelId:"vendor/compression"});
  await store.context.forQQ({...group(1),content:original}).observe();
  await store.context.forQQ({...group(2),content:original}).observe();
  store.startContext();
  const failed=await until(()=>store.lifecycle.overview().jobs.find(job=>job.error==="PROVIDER_REJECTED"));
  assert.equal(failed.error,"PROVIDER_REJECTED");
  assert.equal(failed.attempts,1);
  assert.equal(failed.failureDiagnostic.category,"AUTH_FAILED");
  assert.equal(failed.failureDiagnostic.status,401);
  assert.equal(failed.failureDiagnostic.code,"model_unavailable");
  assert.equal(failed.failureDiagnostic.modelId,"vendor/compression");
  assert.equal(typeof failed.failureDiagnostic.durationMs,"number");
  assert.equal(failed.failureDiagnostic.message,"The requested model is unavailable.");
  const logged=logs.read().entries.find(entry=>entry.source==="context-compression");
  assert.equal(logged.details.taskId,failed.id);
  assert.equal(logged.details.modelId,"vendor/compression");
  assert.equal(logged.details.status,401);
  assert.equal(logged.details.code,"model_unavailable");
  assert.doesNotMatch(JSON.stringify([logged,failed.failureDiagnostic]),/sk-private-credential-123|秘密原文/);
  store.close();store=undefined;
  store=new ConversationService(model,path);
  assert.deepEqual(store.lifecycle.overview().jobs.find(job=>job.id===failed.id).failureDiagnostic,failed.failureDiagnostic);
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

test("compression XML error diagnostics do not expose raw source fragments",async t=>{
  const secret="用户说了独特而隐私的内容",logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"credential-value",fileKey:""})},async(_url,init)=>{
      const input=JSON.parse(init.body).messages.at(-1).content;
      assert.match(input,/<context><channel id="qq-bot">/);assert.match(input,/&lt;隐私&gt;/);
      return Response.json({error:{code:"invalid_model",message:secret.slice(0,8)}},{status:401});
    },logs);
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);
  await store.context.forQQ({...group(1),content:`${secret}<隐私>`}).observe();
  await store.context.forQQ(group(2)).observe();store.startContext();
  const failed=await until(()=>store.lifecycle.overview().jobs.find(job=>job.error==="PROVIDER_REJECTED"));
  assert.equal(failed.failureDiagnostic.code,"invalid_model");
  assert.doesNotMatch(JSON.stringify([failed.failureDiagnostic,logs.read()]),new RegExp(secret.slice(0,8)));
});

test("rate-limited compression keeps the diagnostic while retrying and clears it after success",async t=>{
  let calls=0;
  const logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"primary",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>++calls===1
      ? Response.json({error:{code:"rate_limit_exceeded",message:"Quota exhausted."}},{status:429})
      : Response.json({choices:[{message:{content:'{"decision":"omit"}'}}]}),logs);
  const store=new ConversationService(model,":memory:");
  t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});
  store.lifecycle.configure(settings);
  await store.context.forQQ(group(1)).observe();
  await store.context.forQQ(group(2)).observe();
  store.startContext();
  const pending=await until(()=>store.lifecycle.overview().jobs.find(job=>job.status==="pending" && job.attempts===1));
  assert.equal(pending.error,"RATE_LIMITED");
  assert.equal(pending.failureDiagnostic.category,"RATE_LIMITED");
  assert.equal(pending.failureDiagnostic.status,429);
  const finished=await until(()=>store.lifecycle.overview().jobs.find(job=>job.id===pending.id && job.status==="omitted"));
  assert.equal(finished.attempts,2);
  assert.equal(finished.failureDiagnostic,null);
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

function sseFrame(content) {
  return `data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`;
}

test("compression stream setting defaults for old data, persists, and validates input",async t=>{
  const path=file();
  let store=new ConversationService({chatContext:async()=>"答复"},path);
  t.after(()=>{store?.close();clean(path);});
  const db=new DatabaseSync(path);
  db.prepare("INSERT OR REPLACE INTO agent_settings(key,value) VALUES(?,?)").run("context.compression.v1",JSON.stringify(settings));
  db.close();
  assert.equal(store.lifecycle.settings().stream,false);
  assert.equal(store.lifecycle.configure({...settings,stream:true}).stream,true);
  assert.throws(()=>store.lifecycle.configure({...settings,stream:"true"}),/INVALID_INPUT/);
  // Old clients can still save without discarding a setting they do not know about.
  assert.equal(store.lifecycle.configure(settings).stream,true);
  store.close();store=undefined;
  store=new ConversationService({chatContext:async()=>"答复"},path);
  assert.equal(store.lifecycle.settings().stream,true);
  assert.equal(store.lifecycle.configure({...settings,stream:false}).stream,false);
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

test("saving stream setting retries failed compression and waits for the complete SSE result",async t=>{
  const requests=[];let controller;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async(_url,init)=>{
      const body=JSON.parse(init.body);requests.push(body.stream);
      if(!body.stream)return Response.json({error:{code:"stream_required",message:"Streaming required."}},{status:400});
      return new Response(new ReadableStream({start(c){controller=c;c.enqueue(Buffer.from(sseFrame('{"decision":"compress",')));}}),{headers:{"content-type":"text/event-stream"}});
    },new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>{try{controller?.close();}catch{}store.close();});
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);
  const id=qqKeys(group(1)).conversationId;
  await store.context.forQQ(group(1)).observe();await store.context.forQQ(group(2)).observe();store.startContext();
  const failed=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.status==="failed"));
  assert.equal(failed.failureDiagnostic.code,"stream_required");assert.equal(failed.failureDiagnostic.status,400);
  store.lifecycle.configure({...settings,stream:true});
  await until(()=>controller);
  assert.equal(store.lifecycle.overview(id).jobs.find(j=>j.id===failed.id).status,"processing");
  assert.equal(store.lifecycle.records(id).length,2);
  const tail=Buffer.from(sseFrame('"content":"摘要"}')+'data: [DONE]\n\n');
  for(let i=0;i<tail.length;i+=2)controller.enqueue(tail.subarray(i,i+2));controller.close();controller=undefined;
  const done=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.id===failed.id && j.status==="done"));
  assert.equal(done.attempts,1);assert.equal(done.failureDiagnostic,null);
  assert.equal(store.lifecycle.blocks(id)[0].content,"摘要");assert.equal(store.lifecycle.records(id).length,0);
  assert.deepEqual(requests,[false,false,false,true]);
});

test("streamed compression still validates completed JSON and preserves source records",async t=>{
  let output='{}';
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>new Response(sseFrame(output)+'data: [DONE]\n\n',{headers:{"content-type":"text/event-stream"}}),new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure({...settings,stream:true});
  const id=qqKeys(group(1)).conversationId;
  await store.context.forQQ(group(1)).observe();await store.context.forQQ(group(2)).observe();store.startContext();
  const job=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.status==="pending" && j.attempts===1));
  assert.equal(job.error,"INVALID_COMPRESSION_FORMAT");assert.equal(job.failureDiagnostic.category,"INVALID_COMPRESSION_FORMAT");
  assert.equal(store.lifecycle.records(id).length,2);assert.equal(store.lifecycle.blocks(id).length,0);
  output=JSON.stringify({decision:"compress",content:"超长".repeat(500)});
  const oversized=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.id===job.id && j.resolution==="no_gain"));
  assert.equal(oversized.error,"COMPRESSION_NO_GAIN");assert.equal(store.lifecycle.records(id).length,2);
});

test("streamed compression diagnoses incomplete streams, timeouts, and SSE provider errors",async ()=>{
  let mode="incomplete";const logs=new LogService(20,()=>{});
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:40,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{
      const body=mode==="incomplete" ? sseFrame('{"decision":') : mode==="error" ? 'event: error\ndata: {"error":{"code":"stream_problem","message":"Upstream failed."}}\n\n' : new ReadableStream({start(c){c.enqueue(Buffer.from(sseFrame('{"decision":')));}});
      return new Response(body,{headers:{"content-type":"text/event-stream"}});
    },logs);
  const run=()=>model.compressContext("compress","指令","输入",new AbortController().signal,{taskId:"stream-task",stream:true});
  await assert.rejects(run(),error=>error.code==="STREAM_INCOMPLETE" && error.diagnostic.category==="STREAM_INCOMPLETE");
  mode="error";await assert.rejects(run(),error=>error.diagnostic.code==="stream_problem" && error.diagnostic.status===200);
  mode="timeout";await assert.rejects(run(),error=>error.code==="TIMEOUT" && error.diagnostic.category==="TIMEOUT");
  const entries=logs.read().entries;assert.equal(entries.length,3);assert.ok(entries.every(e=>e.details.taskId==="stream-task"));
});

const planning = {minRecords:4,minBytes:256,maxWaitMs:1000,maxRecords:50,maxInputBytes:64_000,maxGapMs:1_800_000};
test("small low-activity sessions wait and then leave the window without losing authorized context",async t=>{
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("摘要")},":memory:");t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});store.lifecycle.configure({...settings,planning});store.startContext();
  const original={...group(1,"quiet-room"),content:"不能丢掉的原始信息"};await store.context.forQQ(original).observe();
  await until(()=>store.lifecycle.overview().channels.some(c=>c.archived===1));
  const view=store.lifecycle.overview();assert.equal(view.jobs.length,0);assert.equal(view.channels[0].count,0);
  assert.equal(store.lifecycle.records(qqKeys(original).conversationId)[0].content,original.content);
  const web=store.create();store.lifecycle.grant(qqKeys(original).conversationId,web.id);
  const snapshot=await store.context.forWeb(web.id).prepare("当前问题");assert.match(JSON.stringify(snapshot.messages),/不能丢掉的原始信息/);
  assert.equal(store.lifecycle.blocks(qqKeys(original).conversationId).length,0);
});

test("a valid summary over 80 percent may succeed if XML representation shrinks",async t=>{
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("c".repeat(75))},":memory:");t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ({...group(1),content:"a".repeat(40)});store.recordQQ({...group(2),content:"b".repeat(40)});
  const job=await until(()=>store.lifecycle.overview().jobs.find(j=>j.status==="done"));
  assert.equal(job.inputBytes,80);assert.equal(job.outputBytes,75);
  assert.ok(job.metrics.contextAfterBytes<job.metrics.contextBeforeBytes);
  assert.ok(job.metrics.requestBytes>job.metrics.xmlInputBytes);
});

test("no gain archives raw records without claiming compression and allows a later combined batch",async t=>{
  let calls=0;
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision(++calls===1?"c".repeat(1000):"后续摘要")},":memory:");t.after(()=>store.close());
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ({...group(1),content:"甲"});store.recordQQ({...group(2),content:"乙"});
  const noGain=await until(()=>store.lifecycle.overview().jobs.find(j=>j.resolution==="no_gain"));
  assert.equal(noGain.error,"COMPRESSION_NO_GAIN");assert.equal(calls,1);
  assert.equal(store.lifecycle.overview().channels[0].archived,2);assert.equal(store.lifecycle.records(qqKeys(group(1)).conversationId).length,2);
  await sleep(1200);assert.equal(calls,1);
  store.recordQQ({...group(3),content:"后续内容需要保留"});store.recordQQ({...group(4),content:"补充上下文的信息"});
  const next=await until(()=>store.lifecycle.overview().jobs.find(j=>j.status==="done"));
  assert.ok(next.priorIds.includes(noGain.id));assert.equal(calls,2);
});

test("old unstarted and failed fragments are replanned with auditable source links",async t=>{
  const path=file();let store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("合并经历")},path);
  t.after(()=>{store?.close();clean(path);});store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});store.lifecycle.configure({...settings,maxLevel:1});
  for(let n=0;n<4;n++)store.recordQQ(group(n));
  const id=qqKeys(group(0)).conversationId,records=store.lifecycle.records(id),old=[randomUUID(),randomUUID()];
  const db=new DatabaseSync(path);const insert=db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,attempts,created_at,resolution,error) VALUES(?,?,0,?,?,?,?,?,?)");
  insert.run(old[0],id,JSON.stringify([records[0].id]),"pending",0,new Date().toISOString(),null,null);
  insert.run(old[1],id,JSON.stringify([records[1].id]),"failed",3,new Date().toISOString(),"permanent","COMPRESSION_FAILED");db.close();
  store.startContext();const completed=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.status==="done"));
  assert.equal(completed.refs.length,4);assert.deepEqual(new Set(completed.priorIds),new Set(old));
  const all=store.lifecycle.overview(id).jobs;assert.ok(old.every(oldId=>all.find(j=>j.id===oldId).resolution==="replanned"));
  assert.equal(store.messages(id).length,4);
});

test("schema 13 gains additive metadata without rewriting existing records or jobs",async t=>{
  const path=file();let store=new ConversationService({chatContext:async()=>"答复"},path);
  t.after(()=>{store?.close();clean(path);});store.recordQQ(group(1));
  const id=qqKeys(group(1)).conversationId,record=store.lifecycle.records(id)[0],jobId=randomUUID();store.close();store=undefined;
  const db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");
  db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at) VALUES(?,?,0,?,'pending',?)").run(jobId,id,JSON.stringify([record.id]),new Date().toISOString());
  db.exec("DROP TABLE context_job_links; DROP TABLE context_job_failures; DROP TABLE context_archived_records; DROP TABLE context_record_timing; DROP TABLE context_job_metrics; DROP TABLE context_compression_service");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version,13);db.close();
  store=new ConversationService({chatContext:async()=>"答复"},path);
  assert.equal(store.lifecycle.records(id)[0].id,record.id);assert.deepEqual(store.lifecycle.overview(id).jobs[0].refs,[record.id]);
  const check=new DatabaseSync(path);assert.equal(check.prepare("PRAGMA user_version").get().user_version,13);assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(),[]);check.close();
});

test("an old unstarted split fragment is archived without disturbing the parent or calling the model",async t=>{
  const path=file();let calls=0;const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>{calls++;return decision("摘要");}},path);
  t.after(()=>{store.close();clean(path);});store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});store.lifecycle.configure(settings);
  for(let n=0;n<4;n++)store.recordQQ(group(n));
  const id=qqKeys(group(0)).conversationId,records=store.lifecycle.records(id),parent=randomUUID(),child=randomUUID(),db=new DatabaseSync(path),now=new Date().toISOString();
  db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at,resolution,error) VALUES(?,?,0,?,'failed',?,'split','COMPRESSION_INPUT_TOO_LARGE')").run(parent,id,JSON.stringify(records.map(r=>r.id)),now);
  db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at,parent_id,depth) VALUES(?,?,0,?,'pending',?,?,1)").run(child,id,JSON.stringify([records[0].id]),now,parent);db.close();
  store.startContext();const view=await until(()=>{const v=store.lifecycle.overview(id);return v.jobs.find(j=>j.id===child)?.resolution==="replanned"&&v;});
  assert.equal(calls,0);assert.equal(view.channels[0].archived,1);assert.equal(view.jobs.find(j=>j.id===parent).resolution,"split");
  assert.equal(store.lifecycle.records(id).length,4);
});

test("401 pauses the queue without consuming uncalled jobs; settings permit recovery",async t=>{
  let broken=true,calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{calls++;return broken?Response.json({error:{code:"invalid_api_key"}},{status:401}):Response.json({choices:[{message:{content:'{"decision":"omit"}'}}]});},new LogService(50,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});
  store.lifecycle.configure({...settings,planning:{...planning,minRecords:2}});
  for(const [i,room] of [[1,"a"],[2,"a"],[3,"b"],[4,"b"]])store.recordQQ(group(i,room));store.startContext();
  const paused=await until(()=>{const v=store.lifecycle.overview();return v.service.state==="auth_failed"&&v;});
  assert.equal(calls,1);assert.deepEqual(paused.jobs.map(j=>j.attempts).sort(),[0,1]);
  await sleep(1100);assert.equal(calls,1);
  broken=false;store.lifecycle.configure({...settings,planning:{...planning,minRecords:2}});
  await until(()=>store.lifecycle.overview().jobs.filter(j=>j.status==="omitted").length===2);
});

test("429 honors Retry-After globally and manual recovery unblocks the queue",async t=>{
  let limited=true,calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{calls++;return limited?Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"Retry-After":"30"}}):Response.json({choices:[{message:{content:'{"decision":"omit"}'}}]});},new LogService(50,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ(group(1));store.recordQQ(group(2));
  const paused=await until(()=>{const s=store.lifecycle.overview().service;return s.state==="rate_limited"&&s;});
  assert.ok(paused.retryAt-Date.now()>25_000);await sleep(1100);assert.equal(calls,1);
  limited=false;store.lifecycle.resumeService();await until(()=>store.lifecycle.overview().jobs.some(j=>j.status==="omitted"));
});

test("an old in-flight provider failure cannot pause a newly changed configuration",async t=>{
  let release,calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{calls++;if(calls===1){await new Promise(resolve=>{release=resolve;});return Response.json({error:{code:"invalid_api_key"}},{status:401});}return Response.json({choices:[{message:{content:'{"decision":"omit"}'}}]});},new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>{release?.();store.close();});
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();store.recordQQ(group(1));store.recordQQ(group(2));
  await until(()=>release);store.lifecycle.configure({...settings,modelId:"new-model"});release();
  await until(()=>store.lifecycle.overview().jobs.some(job=>job.status==="omitted"));
  assert.equal(calls,2);assert.equal(store.lifecycle.overview().service.state,"ready");
});

test("reserved failed records do not cause one-message follow-up jobs",async t=>{
  let calls=0;
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>{calls++;throw new Error("mock failure");}},":memory:");
  t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});
  store.lifecycle.configure({...settings,planning:{...planning,maxWaitMs:60_000}});store.startContext();
  for(let i=1;i<=4;i++)store.recordQQ(group(i,"failed-room"));
  await until(()=>store.lifecycle.overview().jobs.some(j=>j.status==="failed"));
  store.recordQQ(group(10,"small-room"));await sleep(1200);
  const view=store.lifecycle.overview();assert.equal(calls,3);assert.equal(view.jobs.length,1);
  assert.equal(view.channels[0].blocked,4);assert.equal(store.lifecycle.records(qqKeys(group(10,"small-room")).conversationId).length,1);
});

test("service network failure backs off without classifying a split",async t=>{
  let calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{calls++;throw Object.assign(new Error("private"),{cause:{code:"ECONNRESET"}});},new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ(group(1));store.recordQQ(group(2));
  const view=await until(()=>{const v=store.lifecycle.overview();return v.service.state==="unavailable"&&v;});
  assert.equal(calls,1);assert.equal(view.jobs.length,1);assert.equal(view.jobs[0].resolution,null);assert.equal(view.jobs[0].attempts,1);
  assert.equal(store.lifecycle.records(qqKeys(group(1)).conversationId).length,2);
});

test("repeated service failures eventually require manual recovery",async t=>{
  const path=file();let calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>{calls++;return Response.json({error:{code:"busy"}},{status:503});},new LogService(20,()=>{}));
  const store=new ConversationService(model,path);t.after(()=>{store.close();clean(path);});
  store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();store.recordQQ(group(1));store.recordQQ(group(2));
  await until(()=>store.lifecycle.overview().service.state==="unavailable");
  const db=new DatabaseSync(path);db.prepare("UPDATE context_compression_service SET failures=5,retry_at=0 WHERE id=1").run();db.prepare("UPDATE context_jobs SET available_at=0 WHERE status='pending'").run();db.close();
  store.wakeContext();await until(()=>store.lifecycle.overview().service.state==="recovery_paused");
  assert.equal(calls,2);await sleep(1100);assert.equal(calls,2);
});

test("service outages do not exhaust task-specific validation retries",async t=>{
  let calls=0;
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>++calls<=3 ? Response.json({error:{code:"busy"}},{status:503}) : Response.json({choices:[{message:{content:"{}"}}]}),new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();store.recordQQ(group(1));store.recordQQ(group(2));
  for(let i=1;i<=3;i++) {await until(()=>calls===i && store.lifecycle.overview().service.state==="unavailable");store.lifecycle.resumeService();}
  const job=await until(()=>store.lifecycle.overview().jobs.find(j=>j.attempts===4 && j.error==="INVALID_COMPRESSION_FORMAT"));
  assert.equal(job.status,"pending");assert.equal(store.lifecycle.records(qqKeys(group(1)).conversationId).length,2);
});

test("local oversized request splits without recording a model attempt",async t=>{
  const path=file();const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("摘要")},path);
  t.after(()=>{store.close();clean(path);});store.lifecycle.registerChannel({channelId:"qq-bot",capacity:10});store.lifecycle.configure({...settings,maxLevel:1});
  for(let i=0;i<9;i++)store.recordQQ({...group(i),content:"x".repeat(31_000)+i});
  const id=qqKeys(group(0)).conversationId,refs=store.lifecycle.records(id).map(r=>r.id),jobId=randomUUID();
  const db=new DatabaseSync(path);db.prepare("INSERT INTO context_jobs(id,conversation_id,level,refs,status,created_at) VALUES(?,?,0,?,'pending',?)").run(jobId,id,JSON.stringify(refs),new Date().toISOString());db.close();
  store.startContext();const parent=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.id===jobId && j.resolution==="split"));
  assert.equal(parent.attempts,0);assert.ok(parent.metrics.requestBytes>256_000);
});

test("compression prompt keeps XML semantics, layer guidance and the fixed protocol around custom instructions",()=>{
  for(let level=0;level<4;level++) {
    const prompt=compressionPrompt(level,"用户补充指引");
    assert.match(prompt,/<context>/);assert.match(prompt,/<long-term level="x">/);
    assert.match(prompt,new RegExp(`L${level} → L${level+1}`));
    assert.ok(prompt.indexOf("用户补充指引")<prompt.lastIndexOf("输出必须严格"));
    assert.match(prompt,/不要输出完整 XML 文档|不要输出 Markdown 代码围栏/);
  }
});

test("a too-large valid output has its own error and never becomes omit",async t=>{
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>decision("大".repeat(3000))},":memory:");
  t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ(group(1));store.recordQQ(group(2));
  const job=await until(()=>store.lifecycle.overview().jobs.find(j=>j.error==="COMPRESSION_OUTPUT_TOO_LARGE"));
  assert.equal(job.status,"pending");assert.equal(store.lifecycle.records(qqKeys(group(1)).conversationId).length,2);assert.equal(store.lifecycle.blocks(qqKeys(group(1)).conversationId).length,0);
});

test("a recursive no-gain result does not repeatedly call the model",async t=>{
  let calls=0;
  const store=new ConversationService({chatContext:async()=>"答复",compressContext:async(_model,prompt)=>{calls++;return decision(prompt.includes("递归压缩")?"长".repeat(500):"事项");}},":memory:");
  t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  for(let n=0;n<4;n++)store.recordQQ(group(n));const id=qqKeys(group(0)).conversationId;
  const failed=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.level===1 && j.error==="COMPRESSION_NO_GAIN"));
  assert.equal(failed.status,"failed");const before=calls;await sleep(1200);assert.equal(calls,before);
  assert.equal(store.lifecycle.blocks(id).filter(b=>b.level===1).length,2);
});

test("unknown 403 is not guessed to be a service-wide authentication failure",async t=>{
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>Response.json({error:{code:"unknown_restriction"}},{status:403}),new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:2});store.lifecycle.configure(settings);store.startContext();
  store.recordQQ(group(1));store.recordQQ(group(2));
  const view=await until(()=>{const v=store.lifecycle.overview();return v.jobs.some(j=>j.attempts===1&&j.status==="pending")&&v;});
  assert.equal(view.service.state,"ready");assert.equal(view.jobs[0].resolution,null);
  assert.equal(view.jobs[0].failureDiagnostic.category,"UPSTREAM_FORBIDDEN");
});

test("HTTP 413 alone does not prove the model context window was exceeded",async t=>{
  const model=new ModelService({loadConfig:()=>({model:{baseUrl:"https://example.test/v1",modelId:"main",timeoutMs:5000,stream:false}})},
    {getKey:()=>({key:"",fileKey:""})},async()=>Response.json({error:{code:"payload_too_large"}},{status:413}),new LogService(20,()=>{}));
  const store=new ConversationService(model,":memory:");t.after(()=>store.close());store.lifecycle.registerChannel({channelId:"qq-bot",capacity:4});store.lifecycle.configure(settings);store.startContext();
  for(let n=0;n<4;n++)store.recordQQ(group(n));
  const view=await until(()=>{const v=store.lifecycle.overview();return v.jobs.some(j=>j.attempts===1&&j.status==="pending")&&v;});
  assert.equal(view.jobs.length,1);assert.equal(view.jobs[0].failureDiagnostic.category,"UPSTREAM_PAYLOAD_TOO_LARGE");
  assert.equal(view.jobs[0].resolution,null);assert.equal(view.service.state,"ready");
});

test("a single locally oversized record is blocked without dispatch or truncation",async t=>{
  let calls=0;
  const path=file(),store=new ConversationService({chatContext:async()=>"答复",compressContext:async()=>{calls++;return decision("摘要");}},path);
  t.after(()=>{store.close();clean(path);});store.lifecycle.registerChannel({channelId:"qq-bot",capacity:50});store.lifecycle.configure(settings);
  const content="经历".repeat(50_000);store.recordQQ(group(1));
  const id=qqKeys(group(1)).conversationId;
  const db=new DatabaseSync(path);db.prepare("UPDATE messages SET content=? WHERE conversation_id=?").run(content,id);db.close();store.startContext();
  const job=await until(()=>store.lifecycle.overview(id).jobs.find(j=>j.error==="SINGLE_SOURCE_TOO_LARGE"));
  assert.equal(job.resolution,"blocked");assert.equal(job.attempts,0);assert.equal(calls,0);
  assert.equal(store.lifecycle.records(id)[0].content,content);
});

test("Retry-After accepts valid HTTP dates and rejects arbitrary header text",async ()=>{
  const date=new Date(Date.now()+40_000).toUTCString();
  const good=await upstreamDiagnostic(Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"retry-after":date}}),"https://example.test",[],"");
  const bad=await upstreamDiagnostic(Response.json({error:{code:"rate_limit_exceeded"}},{status:429,headers:{"retry-after":"invalid"}}),"https://example.test",[],"");
  assert.ok(good.retryAfterMs>=38_000 && good.retryAfterMs<=40_000);assert.equal(bad.retryAfterMs,undefined);
});
