import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contextScopeId, type ContextScopeMode, type TrustedContextSource } from "./context-scope.js";

/** Call inside the same transaction as the trusted source writer. */
export function bindLibraryConversation(db:DatabaseSync,source:TrustedContextSource,mode:ContextScopeMode="channel"):string {
  const conversation=db.prepare("SELECT channel_id AS channelId,starcore_id AS starcoreId FROM conversations WHERE id=?").get(source.conversationId);
  if(!conversation || conversation.channelId!==source.channelId || conversation.starcoreId!==source.starcoreId) throw new Error("INVALID_CONTEXT_SCOPE");
  const instanceId=source.instanceId ? createHash("sha256").update(JSON.stringify([source.starcoreId,source.instanceId])).digest("hex") : undefined;
  const scopeId=contextScopeId({...source,instanceId},mode);
  const prior=db.prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id=?").get(source.conversationId);
  if(prior && prior.scopeId!==scopeId) throw new Error("CONTEXT_SCOPE_CONFLICT");
  db.prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key) VALUES(?,?,?,?,?)").run(scopeId,mode,source.channelId,source.starcoreId,instanceId ?? null);
  db.prepare("INSERT OR IGNORE INTO context_scope_conversations(scope_id,conversation_id) VALUES(?,?)").run(scopeId,source.conversationId);
  return scopeId;
}

const defaultStrategies:Readonly<Record<string,{starcoreId:string;strategy:ContextScopeMode}>>={
  web:{starcoreId:"web-chat",strategy:"channel"},
  "qq-bot":{starcoreId:"qq-bot",strategy:"channel"},
};

/** Derive channel scope bindings from the starcore's declared strategy and trusted provenance. */
export function bindBuiltInLibraryConversation(db:DatabaseSync,conversationId:string,declaredStrategy?:ContextScopeMode):string {
  const row=db.prepare("SELECT channel_id AS channelId,starcore_id AS starcoreId,scope_id AS scopeId FROM conversations WHERE id=?").get(conversationId);
  if(!row) throw new Error("INVALID_CONTEXT_SCOPE");
  const channelId=String(row.channelId),starcoreId=String(row.starcoreId);
  const strategy=declaredStrategy ?? defaultStrategies[channelId]?.strategy;
  if(!strategy) throw new Error("INVALID_CONTEXT_SCOPE");
  if(channelId==="web") {
    if(row.scopeId!=="web:default") throw new Error("INVALID_CONTEXT_SCOPE");
    return bindLibraryConversation(db,{channelId,starcoreId,conversationId},"channel");
  }
  if(channelId==="qq-bot") {
    if(row.scopeId!==conversationId) throw new Error("INVALID_CONTEXT_SCOPE");
    const accounts=db.prepare(`SELECT DISTINCT p.account_key AS accountKey FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL LIMIT 2`).all(conversationId);
    if(accounts.length!==1 || typeof accounts[0]?.accountKey!=="string") throw new Error("INVALID_CONTEXT_SCOPE");
    if(strategy==="channel") return bindLibraryConversation(db,{channelId,starcoreId,conversationId},"channel");
    return bindLibraryConversation(db,{channelId,starcoreId,conversationId,instanceId:accounts[0].accountKey},strategy);
  }
  if(strategy==="channel") return bindLibraryConversation(db,{channelId,starcoreId,conversationId},"channel");
  if(row.scopeId!==conversationId) throw new Error("INVALID_CONTEXT_SCOPE");
  const accounts=db.prepare(`SELECT DISTINCT p.account_key AS accountKey FROM messages m JOIN message_provenance p ON p.message_id=m.id
    WHERE m.conversation_id=? AND p.channel_id=? AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL LIMIT 2`).all(conversationId,channelId);
  if(accounts.length!==1 || typeof accounts[0]?.accountKey!=="string") throw new Error("INVALID_CONTEXT_SCOPE");
  return bindLibraryConversation(db,{channelId,starcoreId,conversationId,instanceId:accounts[0].accountKey},strategy);
}
