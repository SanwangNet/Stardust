import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { librarySourceStillValid } from "./context-library.js";
import { redactContextText } from "./context-common.js";
import { resolveMessageIdentityAndPerson, resolvePersonNameInfo } from "./memory-store.js";

export type LibraryEntryView = {
  id:string; scopeId:string; conversationId:string; version:number; content:string;
  persons:Record<string,string>; personBySender?:Record<string,string>; personRefs:string[]; createdAt:string; updatedAt:string;
};
const alias=(conversationId:string,sender:string)=>`成员-${createHash("sha256").update(JSON.stringify([conversationId,sender])).digest("hex").slice(0,16)}`;

/** Reads only valid current entries from a caller-authorized conversation. */
export function readLibraryEntries(db:DatabaseSync,scopeId:string,conversationId:string):LibraryEntryView[] {
  const entries=db.prepare(`SELECT id,scope_id AS scopeId,conversation_id AS conversationId,version,content,
    created_at AS createdAt,updated_at AS updatedAt FROM context_library_entries
    WHERE scope_id=? AND conversation_id=? AND status='active' ORDER BY created_at,id`).all(scopeId,conversationId);
  return projectRows(db,scopeId,conversationId,entries);
}

/** Returns a version only while its source chain is still valid and authorized by the caller. */
export function readLibraryVersion(db:DatabaseSync,scopeId:string,conversationId:string,entryId:string,version:number):LibraryEntryView|undefined {
  const rows=db.prepare(`SELECT e.id,e.scope_id AS scopeId,e.conversation_id AS conversationId,v.version,v.content,
    e.created_at AS createdAt,v.created_at AS updatedAt FROM context_library_entries e
    JOIN context_library_versions v ON v.entry_id=e.id WHERE e.scope_id=? AND e.conversation_id=? AND e.id=? AND v.version=?`)
    .all(scopeId,conversationId,entryId,version);
  return projectRows(db,scopeId,conversationId,rows)[0];
}

function projectRows(db:DatabaseSync,scopeId:string,conversationId:string,entries:Record<string,unknown>[]):LibraryEntryView[] {
  const hasPeople=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='people'").get());
  const baseSecrets=db.prepare(`SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey
    FROM messages m JOIN message_provenance p ON p.message_id=m.id
    WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`).all(conversationId)
    .flatMap(row=>[row.accountKey,row.spaceKey,row.senderKey].filter((item):item is string=>typeof item==="string"));
  const sources=db.prepare("SELECT message_id AS messageId FROM context_library_sources WHERE entry_id=? AND version=?");
  const people=db.prepare(`SELECT cp.ref,cp.message_id AS messageId,c.channel_id AS channelId,p.author_kind AS authorKind,
    p.account_key AS accountKey,p.sender_key AS senderKey,p.space_key AS spaceKey,p.conversation_type AS conversationType,
    (SELECT coalesce(member.display_name,ident.display_name) FROM identities ident
      LEFT JOIN memberships member ON member.identity_id=ident.id AND member.space_id=ident.scope_space_id
      LEFT JOIN spaces space ON space.id=ident.scope_space_id
      WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key
        AND ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND space.space_type='group' AND space.external_id=p.space_key)
          OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
    FROM context_library_people cp JOIN messages m ON m.id=cp.message_id
    JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=cp.message_id
    WHERE cp.entry_id=? AND cp.version=?`);
  return entries.flatMap(row=>{
    const id=String(row.id),version=Number(row.version),sourceRows=sources.all(id,version);
    if(!sourceRows.length || sourceRows.some(source=>!librarySourceStillValid(db,scopeId,String(source.messageId),conversationId))) return [];
    const persons:Record<string,string>=Object.create(null),personBySender:Record<string,string>=Object.create(null),personRefs:string[]=[];
    const entrySecrets=[...baseSecrets];
    const peopleRows=people.all(id,version);
    const resolvedPeople=peopleRows.map(person=>hasPeople ? resolveMessageIdentityAndPerson(db,person) : null);
    for(const item of resolvedPeople) if(item) entrySecrets.push(item.personId);
    for(let idx=0; idx<peopleRows.length; idx++) {
      const person=peopleRows[idx]!, resolved=resolvedPeople[idx];
      const ref=String(person.ref),messageId=String(person.messageId);
      if(typeof person.senderKey!=="string" || alias(conversationId,person.senderKey)!==ref || !librarySourceStillValid(db,scopeId,messageId,conversationId)) return [];
      if(resolved) {
        const info=resolvePersonNameInfo(db,resolved.personId,{currentSceneName:resolved.currentSceneName,secrets:entrySecrets});
        personBySender[ref]=info.personRef;
        persons[ref]=info.displayName;
      } else {
        persons[ref]=typeof person.currentName==="string" && person.currentName ? redactContextText(person.currentName,entrySecrets) : ref;
      }
      personRefs.push(ref);
    }
    let content="",offset=0,raw=String(row.content);
    for(const match of raw.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
      if(!Object.hasOwn(persons,match[1]!)) continue;
      content+=redactContextText(raw.slice(offset,match.index),entrySecrets)+match[0];
      offset=match.index!+match[0].length;
    }
    content+=redactContextText(raw.slice(offset),entrySecrets);
    return [{id,scopeId,conversationId,version,content,persons,personBySender,personRefs,createdAt:String(row.createdAt),updatedAt:String(row.updatedAt)}];
  });
}
