import { createHash } from "node:crypto";

export type ContextScopeMode = "channel"|"instance"|"conversation";
export type TrustedContextSource = {
  channelId:string;
  starcoreId:string;
  instanceId?:string;
  conversationId:string;
};

/** Scope keys determine lifecycle ownership only; they never authorize a read. */
export function contextScopeId(source:TrustedContextSource, mode:ContextScopeMode = "channel"):string {
  const valid=(value:unknown):value is string=>typeof value==="string" && !!value && value.length<=1024 && !/[\u0000-\u001f\u007f]/.test(value);
  if (!valid(source.channelId) || !valid(source.starcoreId) || !valid(source.conversationId)
    || !["channel","instance","conversation"].includes(mode)) throw new Error("INVALID_CONTEXT_SCOPE");
  if (mode!=="channel" && !valid(source.instanceId)) throw new Error("INVALID_CONTEXT_SCOPE");
  const parts=mode==="channel" ? [source.channelId]
    : mode==="instance" ? [source.channelId,source.starcoreId,source.instanceId!]
      : [source.channelId,source.starcoreId,source.instanceId!,source.conversationId];
  return `scope-${createHash("sha256").update(JSON.stringify([mode,...parts])).digest("hex")}`;
}
