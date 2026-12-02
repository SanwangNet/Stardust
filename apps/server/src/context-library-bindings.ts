import type { DatabaseSync } from "node:sqlite";
import type { ContextPolicyDefaults, ContextTriggerPolicy } from "./channel.js";
import {
  contextScopeId,
  dynamicContextScopeId,
  hashStarcoreInstanceKey,
  hashStarcoreScopeKey,
  type ContextScopeMode,
  type TrustedContextSource,
} from "./context-scope.js";

export type DynamicScopeRegistration = {
  channelId: string;
  starcoreId: string;
  scopeKey: string;
  instanceId?: string;
  displayName?: string;
  defaults?: ContextPolicyDefaults;
  conversationId?: string;
};

function sanitizeScopeDisplayName(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  const cleaned = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  if (!cleaned) return null;
  if (Buffer.byteLength(cleaned, "utf8") > 256) throw new Error("INVALID_CONTEXT_SCOPE");
  return cleaned;
}

function normalizeDeclaredDefaults(defaults?: ContextPolicyDefaults): {
  capacity: number | null;
  triggerMode: "ratio" | "count" | null;
  triggerValue: number | null;
  organizeThreshold: number | null;
} | undefined {
  if (defaults === undefined) return undefined;
  if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) throw new Error("INVALID_CONTEXT_SCOPE");
  let capacity: number | null = null;
  if (defaults.shortTermCapacity !== undefined) {
    if (!Number.isInteger(defaults.shortTermCapacity) || defaults.shortTermCapacity < 1 || defaults.shortTermCapacity > 200) {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    capacity = defaults.shortTermCapacity;
  }
  if (defaults.synthesisTrigger !== undefined && defaults.synthesisTriggerRatio !== undefined) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  let trigger: ContextTriggerPolicy | null = null;
  if (defaults.synthesisTrigger !== undefined) {
    const t = defaults.synthesisTrigger;
    if (!t || typeof t !== "object" || Array.isArray(t) || Object.keys(t).sort().join(",") !== "type,value") {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    if (t.type === "ratio") {
      if (!Number.isInteger(t.value) || t.value < 1 || t.value > 100) throw new Error("INVALID_CONTEXT_SCOPE");
      trigger = { type: "ratio", value: t.value };
    } else if (t.type === "count") {
      if (!Number.isInteger(t.value) || t.value < 1 || t.value > 200) throw new Error("INVALID_CONTEXT_SCOPE");
      if (capacity !== null && t.value > capacity) throw new Error("CONTEXT_TRIGGER_CONFLICT");
      trigger = { type: "count", value: t.value };
    } else {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
  } else if (defaults.synthesisTriggerRatio !== undefined) {
    if (!Number.isInteger(defaults.synthesisTriggerRatio) || defaults.synthesisTriggerRatio < 1 || defaults.synthesisTriggerRatio > 100) {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    trigger = { type: "ratio", value: defaults.synthesisTriggerRatio };
  }
  let organizeThreshold: number | null = null;
  if (defaults.longTermCapacity !== undefined) {
    if (!Number.isSafeInteger(defaults.longTermCapacity) || defaults.longTermCapacity < 1 || defaults.longTermCapacity > 10_000_000) {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    organizeThreshold = defaults.longTermCapacity;
  }
  return {
    capacity,
    triggerMode: trigger?.type ?? null,
    triggerValue: trigger?.value ?? null,
    organizeThreshold,
  };
}

export function qqGroupScopeId(accountKey: string, spaceKey: string): {
  scopeId: string;
  instanceKey: string;
  scopeKeyHash: string;
} {
  const instanceKey = hashStarcoreInstanceKey("qq-bot", accountKey);
  const scopeKeyHash = hashStarcoreScopeKey("qq-bot", `group:${spaceKey}`);
  const scopeId = dynamicContextScopeId({
    channelId: "qq-bot",
    starcoreId: "qq-bot",
    instanceKey,
    scopeKeyHash,
  });
  return { scopeId, instanceKey, scopeKeyHash };
}

/** Idempotent dynamic or default Context Scope registration. Never overwrites user overrides. */
export function ensureDynamicContextScope(db: DatabaseSync, input: DynamicScopeRegistration): string {
  const validPart = (s: unknown): s is string =>
    typeof s === "string" && !!s && s === s.trim() && Buffer.byteLength(s, "utf8") <= 1024 && !/[\u0000-\u001f\u007f]/.test(s);
  if (!validPart(input.channelId) || !validPart(input.starcoreId) || !validPart(input.scopeKey)) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  if (input.instanceId !== undefined && !validPart(input.instanceId)) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  const displayName = sanitizeScopeDisplayName(input.displayName);
  const declared = normalizeDeclaredDefaults(input.defaults);

  const isDefault = input.scopeKey === "default";
  const instanceKey = !isDefault && input.instanceId ? hashStarcoreInstanceKey(input.starcoreId, input.instanceId) : null;
  const scopeKeyVal = isDefault ? "default" : hashStarcoreScopeKey(input.starcoreId, input.scopeKey);
  const mode: ContextScopeMode = isDefault ? "channel" : input.conversationId ? "conversation" : instanceKey ? "instance" : "conversation";
  const scopeId = isDefault
    ? contextScopeId({ channelId: input.channelId, starcoreId: input.starcoreId, conversationId: input.channelId }, "channel")
    : dynamicContextScopeId({
        channelId: input.channelId,
        starcoreId: input.starcoreId,
        instanceKey,
        scopeKeyHash: scopeKeyVal,
      });

  const existing = db
    .prepare("SELECT channel_id AS channelId, starcore_id AS starcoreId FROM context_scopes WHERE id=?")
    .get(scopeId);
  if (existing && (existing.channelId !== input.channelId || existing.starcoreId !== input.starcoreId)) {
    throw new Error("CONTEXT_SCOPE_CONFLICT");
  }

  if (!existing) {
    db.prepare(
      `INSERT INTO context_scopes(
        id, mode, channel_id, starcore_id, instance_key, scope_key, display_name,
        declared_capacity, declared_trigger_mode, declared_trigger_value, declared_organize_threshold
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      scopeId,
      mode,
      input.channelId,
      input.starcoreId,
      instanceKey,
      scopeKeyVal,
      displayName ?? null,
      declared?.capacity ?? null,
      declared?.triggerMode ?? null,
      declared?.triggerValue ?? null,
      declared?.organizeThreshold ?? null,
    );
  } else {
    if (displayName !== undefined) {
      db.prepare("UPDATE context_scopes SET display_name=? WHERE id=?").run(displayName, scopeId);
    }
    if (declared !== undefined) {
      db.prepare(
        `UPDATE context_scopes SET
          declared_capacity=?, declared_trigger_mode=?, declared_trigger_value=?, declared_organize_threshold=?
         WHERE id=?`,
      ).run(declared.capacity, declared.triggerMode, declared.triggerValue, declared.organizeThreshold, scopeId);
    }
  }

  if (input.conversationId !== undefined) {
    if (!validPart(input.conversationId)) throw new Error("INVALID_CONTEXT_SCOPE");
    const conv = db
      .prepare("SELECT channel_id AS channelId, starcore_id AS starcoreId FROM conversations WHERE id=?")
      .get(input.conversationId);
    if (!conv || conv.channelId !== input.channelId || conv.starcoreId !== input.starcoreId) {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    const prior = db
      .prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id=?")
      .get(input.conversationId);
    if (prior && prior.scopeId !== scopeId) throw new Error("CONTEXT_SCOPE_CONFLICT");
    db.prepare("INSERT OR IGNORE INTO context_scope_conversations(scope_id, conversation_id) VALUES(?, ?)").run(
      scopeId,
      input.conversationId,
    );
  }

  return scopeId;
}

/** Call inside the same transaction as the trusted source writer. */
export function bindLibraryConversation(db: DatabaseSync, source: TrustedContextSource, mode: ContextScopeMode = "channel"): string {
  const conversation = db
    .prepare("SELECT channel_id AS channelId, starcore_id AS starcoreId FROM conversations WHERE id=?")
    .get(source.conversationId);
  if (!conversation || conversation.channelId !== source.channelId || conversation.starcoreId !== source.starcoreId) {
    throw new Error("INVALID_CONTEXT_SCOPE");
  }
  const instanceId = source.instanceId ? hashStarcoreInstanceKey(source.starcoreId, source.instanceId) : undefined;
  const scopeId = contextScopeId({ ...source, instanceId }, mode);
  const prior = db
    .prepare("SELECT scope_id AS scopeId FROM context_scope_conversations WHERE conversation_id=?")
    .get(source.conversationId);
  if (prior && prior.scopeId !== scopeId) throw new Error("CONTEXT_SCOPE_CONFLICT");
  db.prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key,scope_key) VALUES(?,?,?,?,?,?)").run(
    scopeId,
    mode,
    source.channelId,
    source.starcoreId,
    instanceId ?? null,
    mode === "channel" ? "default" : null,
  );
  db.prepare("INSERT OR IGNORE INTO context_scope_conversations(scope_id,conversation_id) VALUES(?,?)").run(scopeId, source.conversationId);
  return scopeId;
}

/** Derive scope bindings from trusted provenance and starcore scope rules. */
export function bindBuiltInLibraryConversation(db: DatabaseSync, conversationId: string, declaredStrategy?: ContextScopeMode): string {
  const row = db
    .prepare("SELECT channel_id AS channelId, starcore_id AS starcoreId, scope_id AS scopeId FROM conversations WHERE id=?")
    .get(conversationId);
  if (!row) throw new Error("INVALID_CONTEXT_SCOPE");
  const channelId = String(row.channelId),
    starcoreId = String(row.starcoreId);

  if (channelId === "web") {
    if (row.scopeId !== "web:default") throw new Error("INVALID_CONTEXT_SCOPE");
    return ensureDynamicContextScope(db, { channelId, starcoreId, scopeKey: "default", conversationId });
  }

  if (channelId === "qq-bot") {
    if (row.scopeId !== conversationId) throw new Error("INVALID_CONTEXT_SCOPE");
    const provenance = db
      .prepare(
        `SELECT DISTINCT p.account_key AS accountKey, p.conversation_type AS conversationType, p.space_key AS spaceKey
         FROM messages m JOIN message_provenance p ON p.message_id=m.id
         WHERE m.conversation_id=? AND p.channel_id='qq-bot' AND p.provider='qq'
           AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL LIMIT 2`,
      )
      .all(conversationId);
    if (provenance.length !== 1 || typeof provenance[0]?.accountKey !== "string") {
      throw new Error("INVALID_CONTEXT_SCOPE");
    }
    const accountKey = String(provenance[0].accountKey);
    const convType = typeof provenance[0].conversationType === "string" ? provenance[0].conversationType : null;
    const spaceKey = typeof provenance[0].spaceKey === "string" ? provenance[0].spaceKey : null;

    if (declaredStrategy === "instance" || declaredStrategy === "conversation") {
      return bindLibraryConversation(db, { channelId, starcoreId, conversationId, instanceId: accountKey }, declaredStrategy);
    }

    if (convType === "group") {
      if (!spaceKey) throw new Error("INVALID_CONTEXT_SCOPE");
      return ensureDynamicContextScope(db, {
        channelId,
        starcoreId,
        instanceId: accountKey,
        scopeKey: `group:${spaceKey}`,
        conversationId,
      });
    }

    // QQ private chats (c2c) use the QQ default Context Scope while keeping conversation-level read isolation.
    return ensureDynamicContextScope(db, { channelId, starcoreId, scopeKey: "default", conversationId });
  }

  // Other starcores: preserve any already-bound dynamic scope owned by this starcore, or fall back to its strategy / default scope.
  const existingBinding = db
    .prepare(
      `SELECT sc.scope_id AS scopeId FROM context_scope_conversations sc
       JOIN context_scopes s ON s.id=sc.scope_id
       WHERE sc.conversation_id=? AND s.channel_id=? AND s.starcore_id=? LIMIT 1`,
    )
    .get(conversationId, channelId, starcoreId);
  if (existingBinding && typeof existingBinding.scopeId === "string" && !declaredStrategy) {
    return existingBinding.scopeId;
  }

  const strategy = declaredStrategy ?? "channel";
  if (strategy === "channel") {
    return ensureDynamicContextScope(db, { channelId, starcoreId, scopeKey: "default", conversationId });
  }
  if (row.scopeId !== conversationId) throw new Error("INVALID_CONTEXT_SCOPE");
  const accounts = db
    .prepare(
      `SELECT DISTINCT p.account_key AS accountKey FROM messages m JOIN message_provenance p ON p.message_id=m.id
       WHERE m.conversation_id=? AND p.channel_id=? AND p.provenance_kind='trusted_channel' AND p.account_key IS NOT NULL LIMIT 2`,
    )
    .all(conversationId, channelId);
  if (accounts.length !== 1 || typeof accounts[0]?.accountKey !== "string") throw new Error("INVALID_CONTEXT_SCOPE");
  return bindLibraryConversation(db, { channelId, starcoreId, conversationId, instanceId: String(accounts[0].accountKey) }, strategy);
}
