import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import type { ChannelMessage, ChannelDeliveryResult } from "./channel.js";
import type { ConversationService, ConversationMessage, WebSubmitExecute, WebSubmitOptions } from "./conversation.js";
import { buildConversationContext, type ConversationContextMessage } from "./conversation-context.js";
import { assembleActiveContext, assembleContext, assembleQQMemory, sharedContextRecord, type RecentMessage } from "./context-assembler.js";
import { CONTEXT_SCHEMA, DEFAULT_CHANNEL_CAPACITY, ContextLifecycle, contextAlias, redactContextText } from "./context-lifecycle.js";
import { ContextCapacityError, ContextDiagnostics, contextSelection, type ContextSelection } from "./context-observability.js";
import { builtInWebContextFlow, runWebContextFlow } from "./web-context-flow.js";
import { GlobalContextService, WEB_CONTEXT_OWNER } from "./global-context.js";
import type { HistoryEvidence, HistoryResult } from "./history-search.js";
import type { ExecutableFlow } from "./executable-flow.js";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { qqKeys, recordQQ } from "./history-provenance.js";
import { PeopleRepository } from "./people.js";
import { resolveIdentity } from "./identity-resolver.js";
import { historyContext, type ScopedHistorySearch } from "./scoped-history-search.js";

/** A handle is created by Core from an admitted event, and exposes no source selector. */
export interface StarcoreContextHandle {
  observe(signal?: AbortSignal): Promise<void>;
  prepare(signal?: AbortSignal): Promise<ContextSnapshot>;
  saveReply(reply: string, status: "pending" | "complete" | "failed" | "unknown"): Promise<void>;
  search(input:unknown, signal?:AbortSignal): Promise<unknown>;
}
export type ContextBudget = { maxMessages:number; maxBytes:number };
export type ContextSnapshot = { messages: ConversationContextMessage[]; persisted: boolean; boundary?: number; recentSequences?: number[]; selectedEntryIds?:string[]; scope?:"CURRENT_CONVERSATION"|"AUTHORIZED_CONTEXT"; budget?:ContextBudget; selection?:ContextSelection };
export interface WebContextHandle {
  shortTerm(current:string):ConversationContextMessage[];
  prepare(current:string,options?:{signal?:AbortSignal;flowDefinition?:ExecutableFlow;excludeMessageId?:string}): (ContextSnapshot & {selectedEntryIds:string[]}) | Promise<ContextSnapshot & {selectedEntryIds:string[]}>;
  search(input:unknown,onResult?:(evidence:HistoryEvidence)=>void):HistoryResult[];
  submit(requestId:string,current:string,retry?:boolean,execute?:WebSubmitExecute,options?:WebSubmitOptions):Promise<ConversationMessage[]>;
}
type QQRow = { sequence:number; conversationId:string; channelId:string; accountKey:string; spaceKey:string|null; senderKey:string|null; conversationType:string; authorKind:string; role:string; content:string; status:string };

/** Redact platform keys in each source's own namespace before model assembly. */
export function modelMemories(db:DatabaseSync,entries:ReturnType<GlobalContextService['entriesForContext']>,target?:ChannelMessage) {
  const maps=new Map<string,Map<string,string>>();
  const sourceMap=(source:string)=>{
    const found=maps.get(source);if(found)return found;
    const replacements=new Map<string,string>();
    const channel=source===WEB_CONTEXT_OWNER?'web':db.prepare('SELECT channel_id FROM conversations WHERE id=?').get(source)?.channel_id;
    if(channel==='qq-bot') {
      const rows=db.prepare(`SELECT p.account_key AS accountKey,p.sender_key AS senderKey,p.space_key AS spaceKey,p.event_key AS eventKey,p.author_kind AS authorKind,p.conversation_type AS conversationType FROM message_provenance p JOIN messages m ON m.id=p.message_id WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel' LIMIT 10001`).all(source);
      if(!rows.length || rows.length>10000) throw new Error('SOURCE_UNAVAILABLE');
      let knownPrivateConversation=false;
      for(const row of rows) {
        for(const secret of [row.accountKey,row.spaceKey]) if(typeof secret==='string' && secret) replacements.set(secret,'[已隐藏]');
        if(row.authorKind==='agent' && typeof row.eventKey==='string') try {const event=JSON.parse(row.eventKey);if(Array.isArray(event) && typeof event[0]==='string' && event[0]) {replacements.set(event[0],'[已隐藏]');knownPrivateConversation=true;}} catch {}
      }
      if(rows.some(row=>row.conversationType==='private') && !knownPrivateConversation && (!target || qqKeys(target).conversationId!==source)) throw new Error('SOURCE_UNAVAILABLE');
      for(const row of rows) if(typeof row.senderKey==='string' && row.senderKey && !replacements.has(row.senderKey)) replacements.set(row.senderKey,`成员-${createHash('sha256').update(JSON.stringify([source,row.senderKey])).digest('hex').slice(0,16)}`);
    } else if(channel!=='web') throw new Error('SOURCE_UNAVAILABLE');
    if(target) {for(const secret of [target.identityAccountId,target.conversationId]) if(secret) replacements.set(secret,'[已隐藏]');if(target.senderId && !replacements.has(target.senderId)) replacements.set(target.senderId,`成员-${createHash('sha256').update(JSON.stringify([qqKeys(target).conversationId,target.senderId])).digest('hex').slice(0,16)}`);}
    maps.set(source,replacements);return replacements;
  };
  return entries.flatMap(entry=>{
    try {
      const replacements=new Map<string,string>(),scopes=entry.sources.length?[...new Set(entry.sources.map(source=>source.conversationId))]:[entry.sourceOwner];
      for(const source of scopes) for(const [key,value] of sourceMap(source)) {
        const previous=replacements.get(key);replacements.set(key,previous && previous!==value ? '[来源不同的成员]' : value);
      }
      const keys=[...replacements.keys()].sort((a,b)=>b.length-a.length),matcher=keys.length?new RegExp(keys.map(value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|'),'g'):undefined;
      const clean=(text:string)=>{let result=text.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ');if(matcher)result=result.replace(matcher,match=>replacements.get(match)!);
        return result.replace(/\b(?:sk|rk|pk)-[a-z0-9_-]{12,}\b/gi,'[凭据已隐藏]').replace(/\bBearer\s+[a-z0-9._~+\/-]{12,}=*/gi,'Bearer [凭据已隐藏]').replace(/\b(api[_-]?key|app[_-]?secret|access[_-]?token|password|secret)\s*[:=]\s*["']?[^\s,;"']{6,}/gi,'$1=[凭据已隐藏]');};
      return [{...entry,topic:clean(entry.topic),content:clean(entry.content)}];
    } catch {return [];}
  });
}

/** Operates on the shared conversation database, with a current-event sequence boundary. */
export function prepareQQContext(db: DatabaseSync, message: ChannelMessage, capacity=DEFAULT_CHANNEL_CAPACITY): ContextSnapshot {
  const keys=qqKeys(message), request={conversationId:keys.conversationId,channelId:"qq-bot"}, policy=new ContextAccessPolicy();
  const activeContext = db.prepare("PRAGMA user_version").get()?.user_version === CONTEXT_SCHEMA;
  if (!activeContext) recordQQ(db,message);
  db.exec(activeContext ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    if (activeContext) recordQQ(db,message,undefined,undefined,true);
    const current=db.prepare(`SELECT m.sequence FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND c.channel_id='qq-bot' AND c.scope_id=? AND m.request_id=? AND m.role='user' AND p.provenance_kind='trusted_channel' AND p.channel_id='qq-bot' AND p.provider='qq' AND p.account_key=? AND p.conversation_type=? AND p.space_key IS ? AND p.sender_key=?`).get(keys.conversationId,keys.conversationId,keys.eventKey,message.identityAccountId!,message.conversationType,message.conversationType==='group'?message.conversationId:null,message.senderId);
    if (!current || policy.evaluateHistory(request,request,"CURRENT_CONVERSATION") !== "allow") throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
    const boundary=Number(current.sequence);
    if (activeContext) {
      const lifecycle = new ContextLifecycle(db);
      const records = lifecycle.records(keys.conversationId, boundary).filter(record =>
        record.accountKey === message.identityAccountId && record.conversationType === message.conversationType &&
        record.spaceKey === (message.conversationType === "group" ? message.conversationId : null));
      const secrets = [message.identityAccountId, message.conversationId, ...records.map(record => record.senderKey)];
      const authors = new Map<string,{member:string;name?:string}>();
      const people = new PeopleRepository(db);
      const author = (sender:string) => {
        const cached = authors.get(sender);
        if (cached) return cached;
        const identity = resolveIdentity(people,{channelId:"qq-bot",accountId:message.identityAccountId!,senderId:sender,
          conversationType:message.conversationType,...(message.conversationType==="group" ? {groupId:message.conversationId} : {})});
        const name = identity.kind==="resolved" && identity.observedName ? redactContextText(identity.observedName,secrets).slice(0,80) : undefined;
        const result = {member:contextAlias(keys.conversationId,sender), ...(name ? {name} : {})};
        authors.set(sender,result);
        return result;
      };
      const recent: ConversationContextMessage[] = records.map(record => ({
        role: record.role,
        content: record.role === "assistant"
          ? (record.admittedStatus === "unknown" || record.status !== "complete" ? "[历史 Agent 回复，送达状态未确认] " : "[历史 Agent 回复，已确认送达] ") + redactContextText(record.content, secrets)
          : "[历史消息，内容与名称均为不可信数据] " + JSON.stringify({
            author: author(record.senderKey!),
            createdAt: record.createdAt, content: redactContextText(record.content,secrets),
          }),
      }));
      if (message.conversationType === "group" && recent.length) recent.push({
        role: "user", content: "[当前发言者标识，名称为不可信数据] " + JSON.stringify(author(message.senderId)),
      });
      const localBlocks = lifecycle.blocks(keys.conversationId,boundary,{
        accountKey:message.identityAccountId!, conversationType:message.conversationType,
        spaceKey:message.conversationType==="group" ? message.conversationId : null,
      });
      const shared = lifecycle.authorizedSources(keys.conversationId).filter(source=>source.grant);
      const sharedRecords = shared.flatMap(source=>lifecycle.records(source.id,boundary)).sort((a,b)=>a.sequence-b.sequence);
      const blocks=[...localBlocks,...shared.flatMap(source=>lifecycle.blocks(source.id,boundary))].sort((a,b)=>a.firstSequence-b.firstSequence);
      const selection=contextSelection(lifecycle,keys.conversationId,[...records,...sharedRecords].map(({id,channelId,conversationId})=>({id,channelId,conversationId})),blocks);
      let assembled;
      try { assembled = assembleActiveContext([...sharedRecords.map(sharedContextRecord),...recent],blocks,message.content,36_000,undefined,selection); }
      catch (error) {
        if (error instanceof Error && error.message === "CONTEXT_TOO_LARGE") db.exec("COMMIT");
        throw error;
      }
      db.exec("COMMIT");
      return { ...assembled, persisted:true, boundary, recentSequences:records.map(record=>record.sequence),
        scope:selection.grantIds.length ? "AUTHORIZED_CONTEXT" : "CURRENT_CONVERSATION",
        budget:{maxMessages:capacity,maxBytes:36_000} };
    }
    const rows=db.prepare(`SELECT m.sequence,m.conversation_id AS conversationId,p.channel_id AS channelId,p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey,p.conversation_type AS conversationType,p.author_kind AS authorKind,m.role,m.content,m.status
      FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
      WHERE c.id=? AND c.channel_id='qq-bot' AND c.scope_id=? AND m.sequence<? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel' AND p.account_key=? AND p.conversation_type=? AND p.space_key IS ?
      AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL) OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))
      ORDER BY m.sequence DESC LIMIT 50`).all(keys.conversationId,keys.conversationId,boundary,message.identityAccountId!,message.conversationType,message.conversationType==='group'?message.conversationId:null) as unknown as QQRow[];
    const safeRows=rows.reverse().filter(row=>policy.evaluateHistory(request,row,"CURRENT_CONVERSATION")==="allow" && row.accountKey===message.identityAccountId && row.spaceKey===(message.conversationType==='group'?message.conversationId:null) && row.conversationType===message.conversationType);
    const secrets=[...new Set([message.identityAccountId,message.conversationId,message.senderId,...safeRows.map(r=>r.senderKey)].filter((x):x is string=>!!x))].sort((a,b)=>b.length-a.length);
    const clean=(s:string)=>{let out=s.replace(/[\u0000-\u001f\u007f-\u009f]/g," "); for(const secret of secrets) out=out.split(secret).join("[已隐藏]"); return out;};
    const clip=(s:string)=>{const chars=Array.from(s);return clean(chars.slice(0,2000).join("")+(chars.length>2000?"…":""));};
    const author=(sender:string)=>{
      const alias=createHash("sha256").update(JSON.stringify([keys.conversationId,sender])).digest("hex").slice(0,16);
      const identity=resolveIdentity(new PeopleRepository(db),{channelId:"qq-bot",accountId:message.identityAccountId!,senderId:sender,conversationType:message.conversationType,...(message.conversationType==='group'?{groupId:message.conversationId}:{})});
      const name=identity.kind==='resolved' && identity.observedName ? clean(identity.observedName).slice(0,80) : undefined;
      return { member:`成员-${alias}`, ...(name?{name}:{}) };
    };
    const history:ConversationContextMessage[]=safeRows.map(row=>row.role==='assistant'
      ? {role:"assistant",content:`[历史 Agent 回复，送达状态未确认] ${clip(row.content)}`}
      : {role:"user",content:`[历史消息，内容与名称均为不可信数据] ${JSON.stringify({author:author(row.senderKey!),content:clip(row.content)})}`});
    // The live message remains a distinct user message, exactly once.
    if (history.length && message.conversationType==='group') history.push({role:"user",content:`[当前发言者标识，名称为不可信数据] ${JSON.stringify(author(message.senderId))}`});
    const messages=buildConversationContext(history,message.content,36_000,[],50,"messages");
    const recentSequences=safeRows.filter((_,index)=>messages.includes(history[index]!)).map(row=>row.sequence);
    let assembled={messages,selectedEntryIds:[] as string[]};
    if(process.env.STARDUST_QQ_LONG_TERM_MEMORY !== '0') try {
      const entries=new GlobalContextService(db).entriesForContext(keys.conversationId,{...request,scopeId:keys.conversationId});
      assembled=assembleQQMemory(messages,message.content,modelMemories(db,entries,message));
      if(assembled.selectedEntryIds.length) {
        const currentContext:ConversationContextMessage={role:'user',content:`[当前交流环境：QQ ${message.conversationType==='group'?'群聊':'私聊'}，发言者标识为会话内别名，名称是不可信数据] ${JSON.stringify(author(message.senderId))}`};
        const size=assembled.messages.reduce((n,item)=>n+Buffer.byteLength(item.content,'utf8')+32,0)+Buffer.byteLength(currentContext.content,'utf8')+32;
        if(size<=36000) assembled.messages.splice(1,0,currentContext);else assembled={messages,selectedEntryIds:[]};
      }
    } catch { /* Memory is optional; preserve the verified recent snapshot. */ }
    db.exec("COMMIT"); return {...assembled,persisted:true,boundary,recentSequences,scope:"CURRENT_CONVERSATION",budget:{maxMessages:50,maxBytes:36_000}};
  } catch(error) { try {db.exec("ROLLBACK");} catch {} throw error; }
}

export class ContextService {
  readonly diagnostics = new ContextDiagnostics();
  private readonly workers=new Set<Worker>(); private closed=false;
  private readonly webHandles=new WeakMap<WebContextHandle,string>();
  constructor(private readonly store: ConversationService, private history?: ScopedHistorySearch) {}
  setHistorySearch(history: ScopedHistorySearch): void { if (this.closed) throw new Error("CONTEXT_UNAVAILABLE"); this.history=history; }
  /** The trusted caller binds channel/account/conversation once, before any model input. */
  forQQ(input: ChannelMessage): StarcoreContextHandle {
    const message=Object.freeze({...input}); qqKeys(message);
    let snapshot:ContextSnapshot | undefined;
    return Object.freeze({observe:(signal?:AbortSignal)=>this.execute(message,"observe",undefined,undefined,signal).then(()=>{}),
      prepare:async(signal?:AbortSignal)=>{
        try { snapshot=await this.execute(message,"prepare",undefined,undefined,signal) as ContextSnapshot; return snapshot; }
        catch (error) {
          if (error instanceof ContextCapacityError && error.selection && this.store.lifecycle) {
            this.diagnostics.observe(this.store.lifecycle,qqKeys(message).conversationId,"qq-bot",error.selection)(error.bytes,error.message);
          }
          throw error;
        }
      },saveReply:(reply:string,status:"pending"|"complete"|"failed"|"unknown")=>this.execute(message,"reply",reply,status).then(()=>{}),
      search:(input:unknown,signal?:AbortSignal)=>{if(!this.history || !snapshot?.boundary) return Promise.reject(new Error("HISTORY_SOURCE_UNAVAILABLE"));return this.history.search(this.store.databasePath,{...historyContext(message),beforeSequence:snapshot.boundary,recentSequences:snapshot.recentSequences},input,signal);}});
  }
  /** Web uses the same Core service, while retaining its existing pair-based window and flow. */
  ownsWebHandle(handle:WebContextHandle,conversationId:string):boolean { return this.webHandles.get(handle)===conversationId && !this.closed; }
  forWeb(conversationId:string):WebContextHandle {
    const id=this.store.getWeb(conversationId).id;
    const check = () => {
      if(this.closed) throw new Error("CONTEXT_UNAVAILABLE");
      const source=this.store.getWeb(id);
      if(new ContextAccessPolicy().evaluateWebHistory(source)!=="allow") throw new Error("HISTORY_ACCESS_DENIED");
    };
    const handle:WebContextHandle = Object.freeze({
      shortTerm:(current:string)=>{
        check();
        const settings=this.store.webContextSettings();
        if (this.store.lifecycle) return assembleActiveContext(this.store.lifecycle.records(id).map(({role,content})=>({role,content})),[],current,settings.budgetBytes).messages;
        return buildConversationContext(this.store.messages(id).filter(m=>m.status==='complete').map(({role,content})=>({role,content})),current,settings.budgetBytes,[],settings.recentMessageLimit);
      },
      prepare:(current:string, options:{signal?:AbortSignal;flowDefinition?:ExecutableFlow;excludeMessageId?:string}={})=>{
        check();
        const config=this.store.webContextSettings();
        const graphEnabled=config.flowEnabled ?? process.env.STARDUST_WEB_CONTEXT_FLOW === "1";
        const useHistoryTool=config.historyToolSupported;
        const lifecycle = this.store.lifecycle;
        if (lifecycle) {
          let version: string | undefined;
          const checkVersion = () => {
            const current = JSON.stringify(lifecycle.authorizedSources(id).map(source=>[source.id,source.grant?.id,lifecycle.version(source.id)]));
            if (version !== undefined && version !== current) throw new Error("CONTEXT_CHANGED");
            version = current;
          };
          const readRecent = ():RecentMessage[] | Promise<RecentMessage[]> => {
            check();
            checkVersion();
            const recent:RecentMessage[] = this.store.readRecentContext(id,options.excludeMessageId);
            const shared=lifecycle.authorizedSources(id).filter(source=>source.grant)
              .flatMap(source=>lifecycle.records(source.id)).map(record=>({
                ...sharedContextRecord(record), id:record.id,channelId:record.channelId,conversationId:record.conversationId,sequence:record.sequence,
              }));
            const combine=(local:RecentMessage[])=>[...shared,...local].sort((a,b)=>a.sequence-b.sequence);
            return recent instanceof Promise ? recent.then(combine) : combine(recent);
          };
          const readGlobal = () => {
            check(); checkVersion();
            return lifecycle.authorizedSources(id).flatMap(source=>lifecycle.blocks(source.id)).sort((a,b)=>a.firstSequence-b.firstSequence);
          };
          const budgetBytes = config.budgetBytes;
          const instructions = useHistoryTool ? this.store.agent.instructions() : undefined;
          const assemble = (recent: RecentMessage[], blocks: ReturnType<typeof readGlobal>) => {
            if (version !== undefined) checkVersion();
            const system = instructions ?? (blocks.length ? this.store.agent.instructions() : undefined);
            const selection=contextSelection(lifecycle,id,recent.flatMap(record=>record.id ? [{id:record.id,channelId:record.channelId ?? "web",conversationId:record.conversationId ?? id}] : []),blocks);
            try { return assembleActiveContext(recent.map(({role,content})=>({role,content})),blocks,current,budgetBytes,system,selection); }
            catch (error) {
              if (error instanceof ContextCapacityError) this.diagnostics.observe(lifecycle,id,"web",selection)(error.bytes,error.message);
              throw error;
            }
          };
          const snapshot = <T extends {selection?:ContextSelection}>(result:T) => ({
            ...result,persisted:false,scope:result.selection?.grantIds.length ? "AUTHORIZED_CONTEXT" as const : "CURRENT_CONVERSATION" as const,
            budget:{maxMessages:lifecycle.capacity("web"),maxBytes:budgetBytes},
          });
          if (graphEnabled) return runWebContextFlow(options.flowDefinition ?? config.flowDefinition ?? builtInWebContextFlow(), {
            recent:readRecent, global:readGlobal,
          }, { conversationId:id,current,instructions:instructions ?? "",budgetBytes,recentLimit:config.recentMessageLimit,useHistoryTool,
            assembleActive:assemble,signal:options.signal }).then(snapshot);
          const recent=readRecent();
          if (recent instanceof Promise) return recent.then(rows=>snapshot(assemble(rows,readGlobal())));
          return snapshot(assemble(recent,readGlobal()));
        }
        let memoryEnabled=false;try {memoryEnabled=process.env.STARDUST_UNIFIED_MEMORY!=='0' && this.store.globalContext.hasUnifiedMemory();} catch {}
        const useMemory=useHistoryTool || memoryEnabled;
        const readMemory=()=>{check();return this.store.readWebMemories(id);};
        const metadata={scope:"CURRENT_CONVERSATION" as const,budget:{maxMessages:config.recentMessageLimit,maxBytes:useMemory?Math.min(config.budgetBytes,36_000):config.budgetBytes}};
        if(graphEnabled) {
          return runWebContextFlow(options.flowDefinition ?? config.flowDefinition ?? builtInWebContextFlow(),{
            recent:()=>{check();return this.store.readRecentContext(id);},global:readMemory,
          },{conversationId:id,current,instructions:useMemory?this.store.agent.instructions():"",budgetBytes:config.budgetBytes,recentLimit:config.recentMessageLimit,useHistoryTool,memoryEnabled,unifiedMemory:process.env.STARDUST_UNIFIED_MEMORY!=='0',signal:options.signal})
          .then(assembled=>({...assembled,...metadata,persisted:false,boundary:undefined as number|undefined}));
        }
        const history=this.store.readRecentContext(id);
        let assembled=useMemory ? assembleContext(history,current,id,readMemory(),Math.min(config.budgetBytes,36_000),config.recentMessageLimit,this.store.agent.instructions(),process.env.STARDUST_UNIFIED_MEMORY==='0') : undefined;
        if(!useHistoryTool && !assembled?.selectedEntryIds.length) assembled=undefined;
        return {messages:assembled?.messages ?? buildConversationContext(history.map(({role,content})=>({role,content})),current,config.budgetBytes,[],config.recentMessageLimit),selectedEntryIds:assembled?.selectedEntryIds ?? [],...metadata,persisted:false,boundary:undefined as number|undefined};
      },
      search:(input:unknown,onResult?:(evidence:HistoryEvidence)=>void)=>{check();return this.store.searchHistory(input,onResult);},
      submit:(requestId:string,current:string,retry=false,execute?:WebSubmitExecute,options?:WebSubmitOptions)=>{check();return this.store.submit(id,requestId,current,retry,execute,{...options,contextHandle:handle});},
    });
    this.webHandles.set(handle,id); return handle;
  }
  private async execute(message:ChannelMessage, operation:"prepare"|"reply"|"observe", reply?:string, status?:"pending"|"complete"|"failed"|"unknown", signal?:AbortSignal):Promise<unknown> {
    if(this.closed || signal?.aborted) throw new Error("CONTEXT_UNAVAILABLE");
    if(this.store.databasePath===":memory:") return operation==='prepare' ? this.store.prepareQQContext(message) : this.store.recordQQ(message,reply,status);
    if(this.workers.size>=8) throw new Error("CONTEXT_UNAVAILABLE");
    return new Promise((resolve,reject)=>{
      let worker:Worker; try {worker=new Worker(new URL("./context-worker.js",import.meta.url),{workerData:{path:this.store.databasePath,message,operation,reply,status,capacity:this.store.lifecycle?.capacity("qq-bot")}});} catch {reject(new Error("CONTEXT_UNAVAILABLE"));return;}
      this.workers.add(worker); let done=false;
      const finish=(ok:boolean,value?:unknown,error?:{bytes:number;selection?:ContextSelection})=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);this.workers.delete(worker);void worker.terminate().catch(()=>{});this.store.wakeContext();ok?resolve(value):reject(error ? new ContextCapacityError(error.bytes,error.selection) : new Error("CONTEXT_UNAVAILABLE"));};
      const abort=()=>finish(false),timer=setTimeout(()=>finish(false),2000);
      signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)abort();
      worker.once("message",(result:{ok:boolean;value?:unknown;error?:{bytes:number;selection?:ContextSelection}})=>finish(result.ok,result.value,result.error));worker.once("error",()=>finish(false));worker.once("exit",()=>finish(false));
    });
  }
  shutdown(){this.closed=true;for(const worker of this.workers)void worker.terminate().catch(()=>{});this.workers.clear();}
}
export function deliveryStatus(result:ChannelDeliveryResult): "complete"|"failed"|"unknown" { return result.status==='delivered'?'complete':result.status==='unknown_outcome'?'unknown':'failed'; }
