import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { redactContextText, type ContextGrant, type ContextRecord } from "./context-common.js";
import { ELIGIBLE_CONTEXT_RECORD_SQL, isScopeLongTermPaused, type StarcoreDeclaredDefaults } from "./context-lifecycle.js";
import { readLibraryEntries, type LibraryEntryView } from "./context-library-reader.js";

type ContextSource={id:string;channelId:string;conversationType:string|null};
export type LibraryAudience={accountKey:string;conversationType:string;spaceKey:string|null};
export type AuthorizedLibraryEntry=LibraryEntryView & {channelId:string;conversationType:string|null;firstSequence:number;lastSequence:number;groupname?:string};
const grantFields="id,source_id AS sourceId,target_id AS targetId,created_at AS createdAt,revoked_at AS revokedAt";
export const ELIGIBLE_CONTEXT_RECORD=ELIGIBLE_CONTEXT_RECORD_SQL;
const eligible=ELIGIBLE_CONTEXT_RECORD;

/** Lifecycle ownership is separate from the existing conversation-level read policy. */
export class ContextLibraryAccess {
  constructor(private readonly db:DatabaseSync, private readonly lookupDefaults?:(channelId:string)=>StarcoreDeclaredDefaults|undefined) {}
  private source(id:string):ContextSource|undefined {
    return this.db.prepare(`SELECT c.id,c.channel_id AS channelId,(SELECT p.conversation_type FROM messages m
      JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=c.id AND p.channel_id='qq-bot' AND p.provenance_kind='trusted_channel' LIMIT 1) AS conversationType
      FROM conversations c WHERE c.id=? AND ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))`).get(id) as ContextSource|undefined;
  }
  scopeForConversation(conversationId:string):string|undefined {
    const row=this.db.prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id=?").get(conversationId);
    return row ? String(row.scopeId) : undefined;
  }
  isScopeLongTermPaused(scopeId:string):boolean {
    const ch=this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
    const inMemory=ch && typeof ch.channelId==="string" ? this.lookupDefaults?.(ch.channelId) : undefined;
    return isScopeLongTermPaused(this.db,scopeId,inMemory);
  }
  isLongTermPausedForConversation(conversationId:string):boolean {
    const scopeId=this.scopeForConversation(conversationId);
    return scopeId ? this.isScopeLongTermPaused(scopeId) : false;
  }
  grants():ContextGrant[] {return this.db.prepare(`SELECT ${grantFields} FROM context_grants ORDER BY rowid DESC`).all() as unknown as ContextGrant[];}
  grant(sourceId:string,targetId:string):ContextGrant {
    const source=this.source(sourceId),target=this.source(targetId);
    if(!source || !target || source.channelId===target.channelId) throw new Error("INVALID_INPUT");
    if(this.db.prepare("SELECT 1 FROM context_grants WHERE source_id=? AND target_id=? AND revoked_at IS NULL").get(sourceId,targetId)) throw new Error("GRANT_EXISTS");
    const result={id:randomUUID(),sourceId,targetId,createdAt:new Date().toISOString(),revokedAt:null};
    this.db.prepare("INSERT INTO context_grants(id,source_id,target_id,created_at) VALUES(?,?,?,?)").run(result.id,sourceId,targetId,result.createdAt);return result;
  }
  revokeGrant(id:string):void {if(!this.db.prepare("UPDATE context_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(new Date().toISOString(),id).changes) throw new Error("NOT_FOUND");}
  authorizedSources(targetId:string):(ContextSource & {grant?:ContextGrant})[] {
    const target=this.source(targetId);if(!target)return [];
    const policy=new ContextAccessPolicy(),result:(ContextSource & {grant?:ContextGrant})[]=[target];
    const grants=this.db.prepare(`SELECT ${grantFields} FROM context_grants WHERE target_id=? AND revoked_at IS NULL ORDER BY rowid`).all(targetId) as unknown as ContextGrant[];
    for(const grant of grants) {const source=this.source(grant.sourceId);if(source && policy.evaluateContextRead(target,source,grant))result.push({...source,grant});}
    return result;
  }
  assertGrants(targetId:string,grantIds:string[]):void {
    const allowed=new Set(this.authorizedSources(targetId).map(item=>item.grant?.id));
    if(grantIds.some(id=>!allowed.has(id))) throw new Error("CONTEXT_GRANT_REVOKED");
  }
  groupName(conversationId:string):string|undefined {
    const row=this.db.prepare(`SELECT s.display_name AS name,p.account_key AS accountKey,p.space_key AS spaceKey FROM messages m
      JOIN message_provenance p ON p.message_id=m.id JOIN spaces s ON s.provider_id='qq' AND s.account_id=p.account_key
      AND s.space_type='group' AND s.external_id=p.space_key WHERE m.conversation_id=? AND p.channel_id='qq-bot'
      AND p.provider='qq' AND p.provenance_kind='trusted_channel' AND p.conversation_type='group' AND s.display_name IS NOT NULL LIMIT 1`).get(conversationId);
    if(typeof row?.name!=="string" || !row.name.trim())return undefined;
    const senders=this.db.prepare(`SELECT DISTINCT p.sender_key AS sender FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel' AND p.sender_key IS NOT NULL LIMIT 10001`).all(conversationId);
    if(senders.length>10000)return undefined;
    return redactContextText(row.name,[typeof row.accountKey==="string"?row.accountKey:null,typeof row.spaceKey==="string"?row.spaceKey:null,
      ...senders.map(item=>typeof item.sender==="string"?item.sender:null)]);
  }
  records(conversationId:string,before?:number):ContextRecord[] {
    const records=this.db.prepare(`SELECT m.id,m.sequence,m.conversation_id AS conversationId,c.channel_id AS channelId,c.starcore_id AS starcoreId,
      m.role,m.status,m.content,m.created_at AS createdAt,p.sender_key AS senderKey,p.account_key AS accountKey,p.space_key AS spaceKey,
      p.identity_id AS identityId,i.person_id AS personId,p.space_id AS spaceId,p.conversation_type AS conversationType,r.admitted_status AS admittedStatus,
      (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
      (SELECT coalesce(mem.display_name,ident.display_name) FROM identities ident
        LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id LEFT JOIN spaces s ON s.id=ident.scope_space_id
        WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
          ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
            OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
      FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id LEFT JOIN identities i ON i.id=p.identity_id
      WHERE r.conversation_id=? AND r.active=1 AND (? IS NULL OR m.sequence<?) AND ${eligible} ORDER BY m.sequence`)
      .all(conversationId,before ?? null,before ?? null) as unknown as ContextRecord[];
    const secrets=this.db.prepare(`SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey FROM messages m
      JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`).all(conversationId)
      .flatMap(row=>[row.accountKey,row.spaceKey,row.senderKey].filter((value):value is string=>typeof value==="string"));
    return records.map(record=>({...record,safeContent:redactContextText(record.content,secrets),
      observedName:record.observedName ? redactContextText(record.observedName,secrets):null,
      currentName:record.currentName ? redactContextText(record.currentName,secrets):null}));
  }
  entries(conversationId:string,before?:number,audience?:LibraryAudience):AuthorizedLibraryEntry[] {
    const source=this.source(conversationId),scopeId=this.scopeForConversation(conversationId);
    if(!source || !scopeId)return [];
    const readSources=this.db.prepare(`SELECT m.sequence,p.account_key AS accountKey,p.space_key AS spaceKey,p.conversation_type AS conversationType
      FROM context_library_sources s JOIN messages m ON m.id=s.message_id JOIN message_provenance p ON p.message_id=m.id
      WHERE s.entry_id=? AND s.version=? ORDER BY m.sequence`);
    return readLibraryEntries(this.db,scopeId,conversationId).flatMap(entry=>{
      const sources=readSources.all(entry.id,entry.version);
      if(!sources.length || (before!==undefined && sources.some(row=>Number(row.sequence)>=before)) ||
        (audience && sources.some(row=>row.accountKey!==audience.accountKey || row.spaceKey!==audience.spaceKey || row.conversationType!==audience.conversationType)))return [];
      return [{...entry,channelId:source.channelId,conversationType:source.conversationType,
        firstSequence:Number(sources[0]!.sequence),lastSequence:Number(sources.at(-1)!.sequence)}];
    });
  }
  /** Main Agent read projection: pauses long-term entries while the owning scope has an active synthesis cycle. */
  agentEntries(conversationId:string,before?:number,audience?:LibraryAudience):AuthorizedLibraryEntry[] {
    const scopeId=this.scopeForConversation(conversationId);
    if(!scopeId || this.isScopeLongTermPaused(scopeId)) return [];
    return this.entries(conversationId,before,audience);
  }
  version(conversationId:string):string {
    // Include mutable content, provenance, status, names and synthesis-pause state.
    const raw=this.records(conversationId);
    const paused=this.isLongTermPausedForConversation(conversationId);
    const entries=this.db.prepare("SELECT id,version FROM context_library_entries WHERE conversation_id=? AND status='active' ORDER BY id").all(conversationId);
    return createHash("sha256").update(JSON.stringify([raw,paused,entries])).digest("hex");
  }
  excludedCounts(conversationIds:string[]):{short:number;long:number} {
    const ids=JSON.stringify(conversationIds);
    const short=Number(this.db.prepare(`SELECT count(*) AS n FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
      JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
      WHERE r.active=1 AND ${eligible} AND r.conversation_id NOT IN (SELECT value FROM json_each(?))`).get(ids)?.n);
    const long=Number(this.db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE status='active' AND conversation_id NOT IN (SELECT value FROM json_each(?))").get(ids)?.n);
    return {short,long};
  }
}
