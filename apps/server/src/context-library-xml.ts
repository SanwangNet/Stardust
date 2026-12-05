import { contextConversationId, escapeContextXml, type XmlContextMessage } from "./context-xml.js";

export type LibraryXmlRecord = XmlContextMessage & {id:string};
export type LibraryXmlEntry = {
  id:string; version:number; conversationId:string; channelId:string;
  conversationType?:string|null; groupname?:string|null;
  content:string; persons?:Readonly<Record<string,string>>; personBySender?:Readonly<Record<string,string>>;
};
const attr=(name:string,value:string|undefined|null)=>value ? ` ${name}="${escapeContextXml(value,true)}"` : "";

function safeSummary(entry:LibraryXmlEntry, planning=false):string {
  let output="",offset=0;
  for(const match of entry.content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
    const ref=match[1]!;
    output+=escapeContextXml(entry.content.slice(offset,match.index));
    if (entry.persons && Object.hasOwn(entry.persons,ref)) {
      const unified=!planning && entry.personBySender && Object.hasOwn(entry.personBySender,ref) ? entry.personBySender[ref] : undefined;
      output+=unified
        ? `<person${attr("ref",unified)}${attr("sender",ref)}>${escapeContextXml(entry.persons[ref]!)}</person>`
        : `<person${attr("ref",ref)}>${escapeContextXml(entry.persons[ref]!)}</person>`;
    } else {
      output+=escapeContextXml(match[0]);
    }
    offset=match.index!+match[0].length;
  }
  return output+escapeContextXml(entry.content.slice(offset));
}

/** Identifiers and versions are included only for a model preparing an operation plan. */
export function serializeLibraryXml(records:LibraryXmlRecord[],entries:LibraryXmlEntry[],planning=false):string {
  type Conversation={type?:string|null;groupname?:string|null;records:LibraryXmlRecord[];entries:LibraryXmlEntry[]};
  const channels=new Map<string,Map<string,Conversation>>();
  const get=(channelId:string,id:string,type?:string|null,groupname?:string|null):Conversation=>{
    if(!channelId || !id) throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
    let channel=channels.get(channelId);if(!channel){channel=new Map();channels.set(channelId,channel);}
    let conversation=channel.get(id);if(!conversation){conversation={type,groupname,records:[],entries:[]};channel.set(id,conversation);}
    else {if(!conversation.type && type)conversation.type=type;if(!conversation.groupname && groupname)conversation.groupname=groupname;}
    return conversation;
  };
  for(const entry of entries)get(entry.channelId,entry.conversationId,entry.conversationType,entry.groupname).entries.push(entry);
  for(const record of records)get(record.channelId,record.conversationId,record.conversationType,record.groupname).records.push(record);
  let result="<context>";
  for(const [channelId,conversations] of channels) {
    result+=`<channel${attr("id",channelId)}>`;
    for(const [id,conversation] of conversations) {
      result+=`<conversation${attr("id",contextConversationId(id))}${attr("type",conversation.type)}${attr("groupname",conversation.type==="group" ? conversation.groupname : undefined)}>`;
      if(conversation.entries.length) {
        result+="<long-term>";
        for(const entry of conversation.entries) {
          if(!Number.isSafeInteger(entry.version) || entry.version<1) throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
          result+=`<summary${planning ? attr("id",entry.id)+attr("version",String(entry.version)) : ""}>${safeSummary(entry,planning)}</summary>`;
        }
        result+="</long-term>";
      }
      if(conversation.records.length) {
        result+="<short-term>";
        for(const record of [...conversation.records].sort((a,b)=>a.sequence-b.sequence)) {
          result+=`<message${attr("role",record.role)}${attr("name",record.name)}${attr("sender",record.sender)}${!planning ? attr("person",record.person) : ""}${attr("time",record.time)}${attr("status",record.status)}${attr("name-source",record.nameSource)}${planning ? attr("id",record.id) : ""}>${escapeContextXml(record.content)}</message>`;
        }
        result+="</short-term>";
      }
      result+="</conversation>";
    }
    result+="</channel>";
  }
  return result+"</context>";
}
