import { createHash } from "node:crypto";

/** Values supplied here have already passed the source and authorization checks. */
export type XmlContextMessage = { channelId:string; conversationId:string; conversationType?:string|null; groupname?:string|null; role:string; name?:string; sender?:string; person?:string; time?:string; status?:string; nameSource?:"current"; content:string; sequence:number };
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
