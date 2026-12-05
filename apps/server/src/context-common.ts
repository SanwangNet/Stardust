import { createHash } from "node:crypto";

export type ContextRecord = {
  id:string; sequence:number; conversationId:string; channelId:string; starcoreId:string;
  role:"user"|"assistant"; status:string; content:string; createdAt:string;
  senderKey:string|null; accountKey:string|null; spaceKey:string|null;
  identityId:string|null; personId:string|null; spaceId:string|null;
  conversationType:string|null; admittedStatus:string; observedName?:string|null; currentName?:string|null; safeContent?:string;
};
export const contextAlias=(conversationId:string,sender:string)=>`成员-${createHash("sha256").update(JSON.stringify([conversationId,sender])).digest("hex").slice(0,16)}`;
export const personRef=(personId:string)=>`人物-${createHash("sha256").update(JSON.stringify(["stardust-person-ref",personId])).digest("hex").slice(0,16)}`;

export function redactContextText(content:string,secrets:(string|null|undefined)[]):string {
  const keys=[...new Set(secrets.filter((key):key is string=>!!key))].sort((a,b)=>b.length-a.length);
  for(const key of keys) content=content.split(key).join("[已隐藏]");
  return content.replace(/\b(?:sk|rk|pk)-[a-z0-9_-]{12,}\b/gi,"[凭据已隐藏]")
    .replace(/\b(api[_-]?key|app[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?[^\s,;"']{6,}/gi,"$1=[凭据已隐藏]");
}
