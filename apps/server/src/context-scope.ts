import { createHash } from "node:crypto";

export type ContextScopeMode = "channel" | "instance" | "conversation";
export type TrustedContextSource = {
  channelId: string;
  starcoreId: string;
  instanceId?: string;
  conversationId: string;
};

const validIdPart = (value: unknown, max = 1024): value is string =>
  typeof value === "string" && !!value && value === value.trim() && Buffer.byteLength(value, "utf8") <= max && !/[\u0000-\u001f\u007f]/.test(value);

export function hashStarcoreInstanceKey(starcoreId: string, instanceId: string): string {
  if (!validIdPart(starcoreId) || !validIdPart(instanceId)) throw new Error("INVALID_CONTEXT_SCOPE");
  return createHash("sha256").update(JSON.stringify([starcoreId, instanceId])).digest("hex");
}

export function hashStarcoreScopeKey(starcoreId: string, scopeKey: string): string {
  if (!validIdPart(starcoreId) || !validIdPart(scopeKey)) throw new Error("INVALID_CONTEXT_SCOPE");
  return createHash("sha256").update(JSON.stringify(["scope-key", starcoreId, scopeKey])).digest("hex");
}

/** Scope keys determine lifecycle ownership only; they never authorize a read. */
export function contextScopeId(source: TrustedContextSource, mode: ContextScopeMode = "channel"): string {
  if (
    !validIdPart(source.channelId) ||
    !validIdPart(source.starcoreId) ||
    !validIdPart(source.conversationId) ||
    !["channel", "instance", "conversation"].includes(mode)
  ) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  if (mode !== "channel" && !validIdPart(source.instanceId)) throw new Error("INVALID_CONTEXT_SCOPE");
  const parts =
    mode === "channel"
      ? [source.channelId]
      : mode === "instance"
        ? [source.channelId, source.starcoreId, source.instanceId!]
        : [source.channelId, source.starcoreId, source.instanceId!, source.conversationId];
  return `scope-${createHash("sha256").update(JSON.stringify([mode, ...parts])).digest("hex")}`;
}

/** Deterministic scope ID for starcore-requested independent context scopes. */
export function dynamicContextScopeId(input: {
  channelId: string;
  starcoreId: string;
  instanceKey?: string | null;
  scopeKeyHash: string;
}): string {
  if (!validIdPart(input.channelId) || !validIdPart(input.starcoreId) || !validIdPart(input.scopeKeyHash)) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  if (input.instanceKey !== undefined && input.instanceKey !== null && !validIdPart(input.instanceKey)) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  return `scope-${createHash("sha256")
    .update(JSON.stringify(["dynamic", input.channelId, input.starcoreId, input.instanceKey ?? "", input.scopeKeyHash]))
    .digest("hex")}`;
}
