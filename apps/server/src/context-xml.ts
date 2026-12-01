import { createHash } from "node:crypto";

/** Values supplied here have already passed the source and authorization checks. */
export type XmlContextMessage = { channelId:string; conversationId:string; conversationType?:string|null; groupname?:string|null; role:string; name?:string; sender?:string; time?:string; status?:string; nameSource?:"current"; content:string; sequence:number };
export type XmlContextSummary = { channelId:string; conversationId:string; conversationType?:string|null; groupname?:string|null; level:number; firstAt:string; firstSequence:number; id:string; content:string; persons?:Record<string,string> };
export const contextConversationId = (id:string) => createHash("sha256").update(id).digest("hex").slice(0,24);

/** XML 1.0 rejects control characters and lone surrogates. Replace only those
 * code points; escape CR explicitly so XML line-ending normalization preserves it. */
export function escapeContextXml(value:string, attribute=false):string {
  let output="";
  for (const character of value) {
    const cp=character.codePointAt(0)!;
    if (!(cp===9 || cp===10 || cp===13 || (cp>=0x20 && cp<=0xd7ff) || (cp>=0xe000 && cp<=0xfffd) || (cp>=0x10000 && cp<=0x10ffff))) { output+="\ufffd"; continue; }
    if (character==="&") output+="&amp;";
    else if (character==="<") output+="&lt;";
    else if (character===">") output+="&gt;";
    else if (character==='"' && attribute) output+="&quot;";
    else if (character==="\r") output+="&#13;";
    else if (attribute && character==="\n") output+="&#10;";
    else if (attribute && character==="\t") output+="&#9;";
    else output+=character;
  }
  return output;
}
const attr=(name:string,value:string|undefined|null)=>value ? ` ${name}="${escapeContextXml(value,true)}"` : "";

/** Only references supplied by Core become XML elements; all other text is escaped. */
function summaryXml(content:string, persons?:Record<string,string>):string {
  let output="", offset=0;
  for (const match of content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
    output+=escapeContextXml(content.slice(offset,match.index));
    const ref=match[1]!;
    output+=persons && Object.hasOwn(persons,ref) ? `<person${attr("ref",ref)}>${escapeContextXml(persons[ref]!)}</person>` : escapeContextXml(match[0]);
    offset=match.index!+match[0].length;
  }
  return output+escapeContextXml(content.slice(offset));
}

/** Compact, deterministic serialization. No permissions are inferred from XML. */
export function serializeContextXml(messages:XmlContextMessage[], summaries:XmlContextSummary[]):string {
  const channels=new Map<string,Map<string,{type?:string|null; groupname?:string|null; messages:XmlContextMessage[]; summaries:XmlContextSummary[]}>>();
  const conversation=(channelId:string,id:string,type?:string|null,groupname?:string|null)=>{
    if (!channelId || !id) throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
    let channel=channels.get(channelId);if(!channel){channel=new Map();channels.set(channelId,channel);}
    let item=channel.get(id);if(!item){item={type,groupname,messages:[],summaries:[]};channel.set(id,item);}else {if(!item.type && type)item.type=type;if(!item.groupname && groupname)item.groupname=groupname;}
    return item;
  };
  for(const item of summaries)conversation(item.channelId,item.conversationId,item.conversationType,item.groupname).summaries.push(item);
  for(const item of messages)conversation(item.channelId,item.conversationId,item.conversationType,item.groupname).messages.push(item);
  let xml="<context>";
  for(const [channelId,conversations] of channels) {
    xml+=`<channel${attr("id",channelId)}>`;
    for(const [id,group] of conversations) {
      xml+=`<conversation${attr("id",contextConversationId(id))}${attr("type",group.type)}${attr("groupname",group.type==="group" ? group.groupname : undefined)}>`;
      for(const block of group.summaries.sort((a,b)=>a.firstAt.localeCompare(b.firstAt)||a.firstSequence-b.firstSequence||a.id.localeCompare(b.id))) {
        if (!Number.isSafeInteger(block.level) || block.level<1) throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
        xml+=`<long-term level="${block.level}"><summary>${summaryXml(block.content,block.persons)}</summary></long-term>`;
      }
      if(group.messages.length){xml+="<short-term>";for(const message of group.messages.sort((a,b)=>a.sequence-b.sequence)) xml+=`<message${attr("role",message.role)}${attr("name",message.name)}${attr("sender",message.sender)}${attr("time",message.time)}${attr("status",message.status)}${attr("name-source",message.nameSource)}>${escapeContextXml(message.content)}</message>`;xml+="</short-term>";}
      xml+="</conversation>";
    }
    xml+="</channel>";
  }
  return xml+"</context>";
}
