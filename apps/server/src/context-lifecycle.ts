import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ContextTriggerPolicy } from "./channel.js";
import { bindBuiltInLibraryConversation } from "./context-library-bindings.js";

export const CONTEXT_LIBRARY_SCHEMA = 20;
export const CONTEXT_LIBRARY_SETTINGS_KEY = "context.library.v1";
export const CONTEXT_STARCORE_DEFAULTS_KEY = "context.starcores.v1";
export const CONTEXT_STARCORE_OVERRIDES_KEY = "context.starcore_overrides.v1";
export const CORE_DEFAULT_ASSEMBLY_BUDGET_BYTES = 48_000;
export const supportedContextSchema = (version: number) => version === CONTEXT_LIBRARY_SCHEMA;

export function resolveAssemblyBudgetBytesFromDb(db: DatabaseSync, fallback = CORE_DEFAULT_ASSEMBLY_BUDGET_BYTES): number {
  try {
    const row = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
    if (row && typeof row.value === "string") {
      const parsed = JSON.parse(row.value) as { assemblyBudgetBytes?: unknown };
      if (
        typeof parsed.assemblyBudgetBytes === "number" &&
        Number.isSafeInteger(parsed.assemblyBudgetBytes) &&
        parsed.assemblyBudgetBytes >= 1
      ) {
        return parsed.assemblyBudgetBytes;
      }
    }
  } catch {
    /* Fall back to Core default budget. */
  }
  return fallback;
}

export const ELIGIBLE_CONTEXT_RECORD_SQL = `((c.channel_id='web' AND c.scope_id='web:default' AND p.channel_id='web-chat' AND p.provenance_kind='web_local'
  AND (m.role='user' OR m.status='complete'))
  OR (c.channel_id='qq-bot' AND c.scope_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
    AND p.account_key IS NOT NULL AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL)
    OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))))`;
const eligible = ELIGIBLE_CONTEXT_RECORD_SQL;

export type PolicySource =
  | "scope_user"
  | "starcore_user"
  | "global_user"
  | "scope_declared"
  | "starcore_declared"
  | "core";

export type StarcoreDeclaredDefaults = {
  shortTermCapacity?: number;
  synthesisTrigger?: ContextTriggerPolicy;
  synthesisTriggerRatio?: number;
  longTermCapacity?: number;
};

export type StoredPolicyOverride = {
  capacity?: number | null;
  trigger?: ContextTriggerPolicy | null;
  organizeThreshold?: number | null;
  autoOrganize?: boolean | null;
};

export type ResolvedScopePolicy = {
  scopeId: string;
  channelId: string;
  starcoreId: string;
  modelId: string;
  capacity: number;
  trigger: ContextTriggerPolicy;
  triggerRatio: number;
  triggerCount: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  sources: {
    capacity: PolicySource;
    trigger: PolicySource;
    organizeThreshold: PolicySource;
    autoOrganize: PolicySource;
  };
  inherited: {
    capacity: number;
    trigger: ContextTriggerPolicy;
    triggerCount: number;
    organizeThreshold: number;
    autoOrganize: boolean;
  };
  planning: {
    minRecords: number;
    minBytes: number;
    maxWaitMs: number;
    maxRecords: number;
    maxInputBytes: number;
    maxGapMs: number;
  };
};

const CORE_DEFAULT_CAPACITY = 50;
const CORE_DEFAULT_TRIGGER: ContextTriggerPolicy = { type: "ratio", value: 80 };
const CORE_DEFAULT_LONG_TERM_CAPACITY = 16000;

const coreDefaultPlanning = {
  minRecords: 4,
  minBytes: 256,
  maxWaitMs: 900000,
  maxRecords: 50,
  maxInputBytes: 64000,
  maxGapMs: 1800000,
};

const builtInStarcoreDefaults: Readonly<Record<string, StarcoreDeclaredDefaults>> = {
  "qq-bot": { shortTermCapacity: 50, synthesisTrigger: { type: "ratio", value: 80 }, synthesisTriggerRatio: 80, longTermCapacity: 16000 },
  web: { shortTermCapacity: 50, synthesisTrigger: { type: "ratio", value: 80 }, synthesisTriggerRatio: 80, longTermCapacity: 16000 },
};

/** Exact integer ceiling of capacity * (triggerRatio / 100), avoiding IEEE 754 float drift. */
export function synthesisTriggerCount(capacity: number, triggerRatio: number): number {
  const cap = Math.max(1, Math.min(200, Math.trunc(capacity)));
  const ratio = Math.max(1, Math.min(100, Math.trunc(triggerRatio)));
  return Math.max(1, Math.floor((cap * ratio + 99) / 100));
}

export function computeTriggerCount(capacity: number, trigger: ContextTriggerPolicy): number {
  const cap = Math.max(1, Math.min(200, Math.trunc(capacity)));
  if (trigger.type === "count") {
    return Math.max(1, Math.min(cap, Math.trunc(trigger.value)));
  }
  return synthesisTriggerCount(cap, trigger.value);
}

export function effectiveTriggerRatioEquivalent(capacity: number, trigger: ContextTriggerPolicy): number {
  if (trigger.type === "ratio") return trigger.value;
  const cap = Math.max(1, Math.min(200, Math.trunc(capacity)));
  return Math.max(1, Math.min(100, Math.round((Math.min(cap, trigger.value) * 100) / cap)));
}

/** Validates a mutually-exclusive trigger input (`trigger` or legacy `triggerRatio`). */
export function parseTriggerPolicyInput(
  triggerInput: unknown,
  triggerRatioInput?: unknown,
): ContextTriggerPolicy | null | undefined {
  if (triggerInput !== undefined && triggerRatioInput !== undefined) {
    // Reject simultaneous distinct trigger inputs; only allow if legacy caller echoed matching ratio or null.
    if (triggerInput === null && triggerRatioInput === null) return null;
    if (
      triggerInput &&
      typeof triggerInput === "object" &&
      !Array.isArray(triggerInput) &&
      (triggerInput as { type?: unknown }).type === "ratio" &&
      (triggerInput as { value?: unknown }).value === triggerRatioInput
    ) {
      // Compatible echo of the exact same ratio policy.
    } else {
      throw new Error("INVALID_INPUT");
    }
  }

  if (triggerInput !== undefined) {
    if (triggerInput === null) return null;
    if (!triggerInput || typeof triggerInput !== "object" || Array.isArray(triggerInput)) {
      throw new Error("INVALID_INPUT");
    }
    const keys = Object.keys(triggerInput).sort().join(",");
    if (keys !== "type,value") throw new Error("INVALID_INPUT");
    const { type, value } = triggerInput as { type: unknown; value: unknown };
    if (type === "ratio") {
      if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 100) throw new Error("INVALID_INPUT");
      return { type: "ratio", value: Number(value) };
    }
    if (type === "count") {
      if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 200) throw new Error("INVALID_INPUT");
      return { type: "count", value: Number(value) };
    }
    throw new Error("INVALID_INPUT");
  }

  if (triggerRatioInput !== undefined) {
    if (triggerRatioInput === null) return null;
    if (!Number.isInteger(triggerRatioInput) || Number(triggerRatioInput) < 1 || Number(triggerRatioInput) > 100) {
      throw new Error("INVALID_INPUT");
    }
    return { type: "ratio", value: Number(triggerRatioInput) };
  }

  return undefined;
}

/** Rejects fixed count trigger exceeding capacity without silently clamping user settings. */
export function assertTriggerFitsCapacity(capacity: number, trigger: ContextTriggerPolicy): void {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 200) throw new Error("INVALID_INPUT");
  if (trigger.type === "ratio") {
    if (!Number.isInteger(trigger.value) || trigger.value < 1 || trigger.value > 100) throw new Error("INVALID_INPUT");
    return;
  }
  if (trigger.type === "count") {
    if (!Number.isInteger(trigger.value) || trigger.value < 1 || trigger.value > 200) throw new Error("INVALID_INPUT");
    if (trigger.value > capacity) throw new Error("CONTEXT_TRIGGER_CONFLICT");
    return;
  }
  throw new Error("INVALID_INPUT");
}

function coerceStoredTrigger(mode: unknown, value: unknown, legacyRatio?: unknown): ContextTriggerPolicy | undefined {
  if (mode === "ratio" && typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100) {
    return { type: "ratio", value };
  }
  if (mode === "count" && typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 200) {
    return { type: "count", value };
  }
  if (typeof legacyRatio === "number" && Number.isInteger(legacyRatio) && legacyRatio >= 1 && legacyRatio <= 100) {
    return { type: "ratio", value: legacyRatio };
  }
  return undefined;
}

function coerceTriggerObject(raw: unknown, legacyRatio?: unknown): ContextTriggerPolicy | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { type?: unknown; value?: unknown };
    const parsed = coerceStoredTrigger(obj.type, obj.value);
    if (parsed) return parsed;
  }
  return coerceStoredTrigger(undefined, undefined, legacyRatio);
}

export function isBatchSegmentEligible(
  recordCount: number,
  contentBytes: number,
  minRecords: number,
  minBytes: number,
  triggerCount: number,
): boolean {
  if (recordCount <= 0) return false;
  const effectiveMinRecords = Math.max(1, Math.min(minRecords, triggerCount));
  if (minBytes > 0 && contentBytes >= minBytes) return true;
  if (recordCount < effectiveMinRecords) return false;
  if (minBytes === 0 || effectiveMinRecords < minRecords) return true;
  return contentBytes >= Math.min(minBytes, 32);
}

export function selectConversationSegment<T extends { createdAt: string; content: string }>(
  available: readonly T[],
  planning: { minRecords: number; minBytes: number; maxRecords: number; maxGapMs: number },
  triggerCount: number,
): T[] {
  if (!available.length) return [];
  const effectiveMinRecords = Math.max(1, Math.min(planning.minRecords, triggerCount));
  let start = 0;
  while (start < available.length) {
    const window = available.slice(start, start + planning.maxRecords);
    let end = window.length;
    let runningBytes = Buffer.byteLength(window[0]!.content, "utf8");
    for (let i = 1; i < window.length; i++) {
      const gap = Date.parse(window[i]!.createdAt) - Date.parse(window[i - 1]!.createdAt);
      if (gap > planning.maxGapMs && isBatchSegmentEligible(i, runningBytes, planning.minRecords, planning.minBytes, triggerCount)) {
        end = i;
        break;
      }
      runningBytes += Buffer.byteLength(window[i]!.content, "utf8");
    }
    const candidate = window.slice(0, end);
    const candidateBytes = candidate.reduce((sum, item) => sum + Buffer.byteLength(item.content, "utf8"), 0);
    if (isBatchSegmentEligible(candidate.length, candidateBytes, planning.minRecords, planning.minBytes, triggerCount)) {
      return candidate;
    }
    if (start + end >= available.length) break;
    start += end;
  }
  const fallback = available.slice(0, planning.maxRecords);
  const fallbackBytes = fallback.reduce((sum, item) => sum + Buffer.byteLength(item.content, "utf8"), 0);
  if (fallback.length >= effectiveMinRecords && isBatchSegmentEligible(fallback.length, fallbackBytes, planning.minRecords, planning.minBytes, triggerCount)) {
    return fallback;
  }
  return [];
}

export function readStoredStarcoreDefaults(
  db: DatabaseSync,
  channelId: string,
  inMemory?: StarcoreDeclaredDefaults,
): StarcoreDeclaredDefaults {
  if (inMemory) return inMemory;
  const row = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_STARCORE_DEFAULTS_KEY);
  if (row && typeof row.value === "string") {
    try {
      const map = JSON.parse(row.value) as Record<string, StarcoreDeclaredDefaults>;
      if (map && typeof map === "object" && map[channelId]) return map[channelId]!;
    } catch { /* Fall back to built-in declaration. */ }
  }
  return builtInStarcoreDefaults[channelId] ?? {};
}

export function readStoredStarcoreOverridesMap(db: DatabaseSync): Record<string, StoredPolicyOverride> {
  const row = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_STARCORE_OVERRIDES_KEY);
  if (!row || typeof row.value !== "string") return {};
  try {
    const parsed = JSON.parse(row.value) as Record<string, StoredPolicyOverride>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeStoredStarcoreOverridesMap(db: DatabaseSync, map: Record<string, StoredPolicyOverride>): void {
  const cleaned: Record<string, StoredPolicyOverride> = {};
  for (const [key, entry] of Object.entries(map)) {
    if (!entry || typeof entry !== "object") continue;
    const next: StoredPolicyOverride = {};
    if (typeof entry.capacity === "number") next.capacity = entry.capacity;
    if (entry.trigger && typeof entry.trigger === "object") next.trigger = entry.trigger;
    if (typeof entry.organizeThreshold === "number") next.organizeThreshold = entry.organizeThreshold;
    if (typeof entry.autoOrganize === "boolean") next.autoOrganize = entry.autoOrganize;
    if (Object.keys(next).length > 0) cleaned[key] = next;
  }
  if (Object.keys(cleaned).length === 0) {
    db.prepare("DELETE FROM agent_settings WHERE key=?").run(CONTEXT_STARCORE_OVERRIDES_KEY);
  } else {
    db.prepare("INSERT INTO agent_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      CONTEXT_STARCORE_OVERRIDES_KEY,
      JSON.stringify(cleaned),
    );
  }
}

function readGlobalPolicyLayers(db: DatabaseSync) {
  const settingsRow = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
  const raw = settingsRow && typeof settingsRow.value === "string" ? (JSON.parse(settingsRow.value) as Record<string, unknown>) : {};
  const overrides = (raw.globalOverrides && typeof raw.globalOverrides === "object" ? raw.globalOverrides : {}) as {
    capacity?: boolean;
    trigger?: boolean;
    triggerRatio?: boolean;
    organizeThreshold?: boolean;
  };
  const globalCap =
    typeof raw.capacity === "number" && Number.isInteger(raw.capacity) && raw.capacity >= 1 && raw.capacity <= 200
      ? raw.capacity
      : CORE_DEFAULT_CAPACITY;
  const globalTrigger =
    coerceTriggerObject(raw.trigger, raw.triggerRatio) ?? CORE_DEFAULT_TRIGGER;
  const globalThreshold =
    typeof raw.organizeThreshold === "number" &&
    Number.isSafeInteger(raw.organizeThreshold) &&
    raw.organizeThreshold >= 1 &&
    raw.organizeThreshold <= 10_000_000
      ? raw.organizeThreshold
      : CORE_DEFAULT_LONG_TERM_CAPACITY;

  const useGlobalCap =
    overrides.capacity !== undefined
      ? overrides.capacity === true
      : typeof raw.capacity === "number" && raw.capacity !== CORE_DEFAULT_CAPACITY;
  const explicitTriggerOverride = overrides.trigger ?? overrides.triggerRatio;
  const useGlobalTrigger =
    explicitTriggerOverride !== undefined
      ? explicitTriggerOverride === true
      : globalTrigger.type !== CORE_DEFAULT_TRIGGER.type || globalTrigger.value !== CORE_DEFAULT_TRIGGER.value;
  const useGlobalThreshold =
    overrides.organizeThreshold !== undefined
      ? overrides.organizeThreshold === true
      : typeof raw.organizeThreshold === "number" && raw.organizeThreshold !== CORE_DEFAULT_LONG_TERM_CAPACITY;

  const rawPlanning = (raw.planning && typeof raw.planning === "object" && !Array.isArray(raw.planning) ? raw.planning : {}) as Partial<typeof coreDefaultPlanning>;
  const planning = {
    minRecords: typeof rawPlanning.minRecords === "number" ? rawPlanning.minRecords : coreDefaultPlanning.minRecords,
    minBytes: typeof rawPlanning.minBytes === "number" ? rawPlanning.minBytes : coreDefaultPlanning.minBytes,
    maxWaitMs: typeof rawPlanning.maxWaitMs === "number" ? rawPlanning.maxWaitMs : coreDefaultPlanning.maxWaitMs,
    maxRecords: typeof rawPlanning.maxRecords === "number" ? rawPlanning.maxRecords : coreDefaultPlanning.maxRecords,
    maxInputBytes: typeof rawPlanning.maxInputBytes === "number" ? rawPlanning.maxInputBytes : coreDefaultPlanning.maxInputBytes,
    maxGapMs: typeof rawPlanning.maxGapMs === "number" ? rawPlanning.maxGapMs : coreDefaultPlanning.maxGapMs,
  };

  return {
    globalCap,
    globalTrigger,
    globalThreshold,
    useGlobalCap,
    useGlobalTrigger,
    useGlobalThreshold,
    autoOrganize: typeof raw.autoOrganize === "boolean" ? raw.autoOrganize : true,
    hasAutoOrganize: typeof raw.autoOrganize === "boolean",
    modelId: typeof raw.modelId === "string" ? raw.modelId.trim() : "",
    planning,
  };
}

export function resolveChannelDefaultsFromDb(
  db: DatabaseSync,
  channelId: string,
  inMemory?: StarcoreDeclaredDefaults,
): {
  starcoreCapacity: number;
  starcoreTrigger: ContextTriggerPolicy;
  starcoreTriggerRatio: number;
  starcoreOrganizeThreshold: number;
  inheritedCapacity: number;
  inheritedTrigger: ContextTriggerPolicy;
  inheritedOrganizeThreshold: number;
  effectiveDefaultCapacity: number;
  effectiveDefaultTrigger: ContextTriggerPolicy;
  effectiveDefaultTriggerRatio: number;
  effectiveDefaultTriggerCount: number;
  effectiveDefaultOrganizeThreshold: number;
  autoOrganize: boolean;
  starcoreUserOverride: StoredPolicyOverride;
  sources: {
    capacity: PolicySource;
    trigger: PolicySource;
    organizeThreshold: PolicySource;
    autoOrganize: PolicySource;
  };
  modelId: string;
  planning: ResolvedScopePolicy["planning"];
} {
  const contract = readStoredStarcoreDefaults(db, channelId, inMemory);
  const hasStarcoreCap =
    typeof contract.shortTermCapacity === "number" &&
    Number.isInteger(contract.shortTermCapacity) &&
    contract.shortTermCapacity >= 1 &&
    contract.shortTermCapacity <= 200;
  const starcoreCapacity = hasStarcoreCap ? contract.shortTermCapacity! : CORE_DEFAULT_CAPACITY;

  const declaredTrigger = coerceTriggerObject(contract.synthesisTrigger, contract.synthesisTriggerRatio);
  const starcoreTrigger = declaredTrigger ?? CORE_DEFAULT_TRIGGER;
  const starcoreTriggerRatio = effectiveTriggerRatioEquivalent(starcoreCapacity, starcoreTrigger);

  const hasStarcoreThresh =
    typeof contract.longTermCapacity === "number" &&
    Number.isSafeInteger(contract.longTermCapacity) &&
    contract.longTermCapacity >= 1 &&
    contract.longTermCapacity <= 10_000_000;
  const starcoreOrganizeThreshold = hasStarcoreThresh ? contract.longTermCapacity! : CORE_DEFAULT_LONG_TERM_CAPACITY;

  const global = readGlobalPolicyLayers(db);
  const starcoreOverrides = readStoredStarcoreOverridesMap(db)[channelId] ?? {};

  // Inherited before Level 2 (Levels 3 -> 5 -> 6):
  const inheritedCapacity = global.useGlobalCap ? global.globalCap : starcoreCapacity;
  const inheritedCapSource: PolicySource = global.useGlobalCap ? "global_user" : hasStarcoreCap ? "starcore_declared" : "core";

  const inheritedTrigger = global.useGlobalTrigger ? global.globalTrigger : starcoreTrigger;
  const inheritedTrigSource: PolicySource = global.useGlobalTrigger ? "global_user" : declaredTrigger ? "starcore_declared" : "core";

  const inheritedOrganizeThreshold = global.useGlobalThreshold ? global.globalThreshold : starcoreOrganizeThreshold;
  const inheritedThreshSource: PolicySource = global.useGlobalThreshold
    ? "global_user"
    : hasStarcoreThresh
      ? "starcore_declared"
      : "core";

  // Effective Starcore policy (Levels 2 -> 3 -> 5 -> 6):
  const hasUserCap =
    typeof starcoreOverrides.capacity === "number" &&
    Number.isInteger(starcoreOverrides.capacity) &&
    starcoreOverrides.capacity >= 1 &&
    starcoreOverrides.capacity <= 200;
  const effectiveDefaultCapacity = hasUserCap ? starcoreOverrides.capacity! : inheritedCapacity;
  const capSource: PolicySource = hasUserCap ? "starcore_user" : inheritedCapSource;

  const userTrigger = coerceTriggerObject(starcoreOverrides.trigger);
  const effectiveDefaultTrigger = userTrigger ?? inheritedTrigger;
  const trigSource: PolicySource = userTrigger ? "starcore_user" : inheritedTrigSource;

  const hasUserThresh =
    typeof starcoreOverrides.organizeThreshold === "number" &&
    Number.isSafeInteger(starcoreOverrides.organizeThreshold) &&
    starcoreOverrides.organizeThreshold >= 1 &&
    starcoreOverrides.organizeThreshold <= 10_000_000;
  const effectiveDefaultOrganizeThreshold = hasUserThresh ? starcoreOverrides.organizeThreshold! : inheritedOrganizeThreshold;
  const threshSource: PolicySource = hasUserThresh ? "starcore_user" : inheritedThreshSource;

  const hasUserAuto = typeof starcoreOverrides.autoOrganize === "boolean";
  const autoOrganize = hasUserAuto ? starcoreOverrides.autoOrganize! : global.autoOrganize;
  const autoSource: PolicySource = hasUserAuto ? "starcore_user" : global.hasAutoOrganize ? "global_user" : "core";

  return {
    starcoreCapacity,
    starcoreTrigger,
    starcoreTriggerRatio,
    starcoreOrganizeThreshold,
    inheritedCapacity,
    inheritedTrigger,
    inheritedOrganizeThreshold,
    effectiveDefaultCapacity,
    effectiveDefaultTrigger,
    effectiveDefaultTriggerRatio: effectiveTriggerRatioEquivalent(effectiveDefaultCapacity, effectiveDefaultTrigger),
    effectiveDefaultTriggerCount: computeTriggerCount(effectiveDefaultCapacity, effectiveDefaultTrigger),
    effectiveDefaultOrganizeThreshold,
    autoOrganize,
    starcoreUserOverride: starcoreOverrides,
    sources: {
      capacity: capSource,
      trigger: trigSource,
      organizeThreshold: threshSource,
      autoOrganize: autoSource,
    },
    modelId: global.modelId,
    planning: global.planning,
  };
}

/**
 * Full 6-level Context Scope policy resolution:
 * 1. User Scope Override -> 2. User Starcore Override -> 3. User Global Override
 * -> 4. Starcore Scope Declared Default -> 5. Starcore Declared Default -> 6. Core Fallback
 */
export function resolveScopePolicyFromDb(
  db: DatabaseSync,
  scopeId: string,
  inMemory?: StarcoreDeclaredDefaults,
): ResolvedScopePolicy {
  const cols = new Set(db.prepare("PRAGMA table_info(context_scopes)").all().map(r => String(r.name)));
  const hasExtended = cols.has("trigger_mode") && cols.has("declared_capacity");
  const row = db
    .prepare(
      `SELECT id, channel_id AS channelId, starcore_id AS starcoreId, capacity,
        ${cols.has("trigger_ratio") ? "trigger_ratio AS triggerRatio," : "NULL AS triggerRatio,"}
        ${hasExtended ? "trigger_mode AS triggerMode, trigger_value AS triggerValue," : "NULL AS triggerMode, NULL AS triggerValue,"}
        ${hasExtended ? "declared_capacity AS declaredCapacity, declared_trigger_mode AS declaredTriggerMode, declared_trigger_value AS declaredTriggerValue, declared_organize_threshold AS declaredOrganizeThreshold," : "NULL AS declaredCapacity, NULL AS declaredTriggerMode, NULL AS declaredTriggerValue, NULL AS declaredOrganizeThreshold,"}
        organize_threshold AS organizeThreshold, auto_organize AS autoOrganize
       FROM context_scopes WHERE id=?`,
    )
    .get(scopeId);
  if (!row) throw new Error("NOT_FOUND");

  const channelId = String(row.channelId);
  const starcoreId = String(row.starcoreId);

  const contract = readStoredStarcoreDefaults(db, channelId, inMemory);
  const global = readGlobalPolicyLayers(db);
  const starcoreOverrides = readStoredStarcoreOverridesMap(db)[channelId] ?? {};

  // Level 5 & 6: Starcore Declared -> Core Fallback
  const hasStarcoreCap =
    typeof contract.shortTermCapacity === "number" &&
    Number.isInteger(contract.shortTermCapacity) &&
    contract.shortTermCapacity >= 1 &&
    contract.shortTermCapacity <= 200;
  const starcoreDeclTrigger = coerceTriggerObject(contract.synthesisTrigger, contract.synthesisTriggerRatio);
  const hasStarcoreThresh =
    typeof contract.longTermCapacity === "number" &&
    Number.isSafeInteger(contract.longTermCapacity) &&
    contract.longTermCapacity >= 1 &&
    contract.longTermCapacity <= 10_000_000;

  // Level 4: Scope Declared Default
  const hasScopeDeclCap =
    typeof row.declaredCapacity === "number" &&
    Number.isInteger(row.declaredCapacity) &&
    row.declaredCapacity >= 1 &&
    row.declaredCapacity <= 200;
  const scopeDeclTrigger = coerceStoredTrigger(row.declaredTriggerMode, row.declaredTriggerValue);
  const hasScopeDeclThresh =
    typeof row.declaredOrganizeThreshold === "number" &&
    Number.isSafeInteger(row.declaredOrganizeThreshold) &&
    row.declaredOrganizeThreshold >= 1;

  // Level 2: User Starcore Override
  const hasStarcoreUserCap =
    typeof starcoreOverrides.capacity === "number" &&
    Number.isInteger(starcoreOverrides.capacity) &&
    starcoreOverrides.capacity >= 1 &&
    starcoreOverrides.capacity <= 200;
  const starcoreUserTrigger = coerceTriggerObject(starcoreOverrides.trigger);
  const hasStarcoreUserThresh =
    typeof starcoreOverrides.organizeThreshold === "number" &&
    Number.isSafeInteger(starcoreOverrides.organizeThreshold) &&
    starcoreOverrides.organizeThreshold >= 1;
  const hasStarcoreUserAuto = typeof starcoreOverrides.autoOrganize === "boolean";

  // Resolve Inherited (Levels 2 -> 3 -> 4 -> 5 -> 6):
  let inheritedCap: number;
  let inheritedCapSrc: PolicySource;
  if (hasStarcoreUserCap) {
    inheritedCap = starcoreOverrides.capacity!;
    inheritedCapSrc = "starcore_user";
  } else if (global.useGlobalCap) {
    inheritedCap = global.globalCap;
    inheritedCapSrc = "global_user";
  } else if (hasScopeDeclCap) {
    inheritedCap = Number(row.declaredCapacity);
    inheritedCapSrc = "scope_declared";
  } else if (hasStarcoreCap) {
    inheritedCap = contract.shortTermCapacity!;
    inheritedCapSrc = "starcore_declared";
  } else {
    inheritedCap = CORE_DEFAULT_CAPACITY;
    inheritedCapSrc = "core";
  }

  let inheritedTrigger: ContextTriggerPolicy;
  let inheritedTrigSrc: PolicySource;
  if (starcoreUserTrigger) {
    inheritedTrigger = starcoreUserTrigger;
    inheritedTrigSrc = "starcore_user";
  } else if (global.useGlobalTrigger) {
    inheritedTrigger = global.globalTrigger;
    inheritedTrigSrc = "global_user";
  } else if (scopeDeclTrigger) {
    inheritedTrigger = scopeDeclTrigger;
    inheritedTrigSrc = "scope_declared";
  } else if (starcoreDeclTrigger) {
    inheritedTrigger = starcoreDeclTrigger;
    inheritedTrigSrc = "starcore_declared";
  } else {
    inheritedTrigger = CORE_DEFAULT_TRIGGER;
    inheritedTrigSrc = "core";
  }

  let inheritedThresh: number;
  let inheritedThreshSrc: PolicySource;
  if (hasStarcoreUserThresh) {
    inheritedThresh = starcoreOverrides.organizeThreshold!;
    inheritedThreshSrc = "starcore_user";
  } else if (global.useGlobalThreshold) {
    inheritedThresh = global.globalThreshold;
    inheritedThreshSrc = "global_user";
  } else if (hasScopeDeclThresh) {
    inheritedThresh = Number(row.declaredOrganizeThreshold);
    inheritedThreshSrc = "scope_declared";
  } else if (hasStarcoreThresh) {
    inheritedThresh = contract.longTermCapacity!;
    inheritedThreshSrc = "starcore_declared";
  } else {
    inheritedThresh = CORE_DEFAULT_LONG_TERM_CAPACITY;
    inheritedThreshSrc = "core";
  }

  const inheritedAuto = hasStarcoreUserAuto ? starcoreOverrides.autoOrganize! : global.autoOrganize;
  const inheritedAutoSrc: PolicySource = hasStarcoreUserAuto
    ? "starcore_user"
    : global.hasAutoOrganize
      ? "global_user"
      : "core";

  // Level 1: User Scope Override
  const hasScopeUserCap = typeof row.capacity === "number";
  const capacity = hasScopeUserCap ? Number(row.capacity) : inheritedCap;
  const capacitySrc: PolicySource = hasScopeUserCap ? "scope_user" : inheritedCapSrc;

  const scopeUserTrigger = coerceStoredTrigger(row.triggerMode, row.triggerValue, row.triggerRatio);
  const trigger = scopeUserTrigger ?? inheritedTrigger;
  const triggerSrc: PolicySource = scopeUserTrigger ? "scope_user" : inheritedTrigSrc;

  const hasScopeUserThresh = typeof row.organizeThreshold === "number";
  const organizeThreshold = hasScopeUserThresh ? Number(row.organizeThreshold) : inheritedThresh;
  const threshSrc: PolicySource = hasScopeUserThresh ? "scope_user" : inheritedThreshSrc;

  const hasScopeUserAuto = row.autoOrganize !== null && row.autoOrganize !== undefined;
  const autoOrganize = hasScopeUserAuto ? Boolean(row.autoOrganize) : inheritedAuto;
  const autoSrc: PolicySource = hasScopeUserAuto ? "scope_user" : inheritedAutoSrc;

  return {
    scopeId,
    channelId,
    starcoreId,
    modelId: global.modelId,
    capacity,
    trigger,
    triggerRatio: effectiveTriggerRatioEquivalent(capacity, trigger),
    triggerCount: computeTriggerCount(capacity, trigger),
    organizeThreshold,
    autoOrganize,
    sources: {
      capacity: capacitySrc,
      trigger: triggerSrc,
      organizeThreshold: threshSrc,
      autoOrganize: autoSrc,
    },
    inherited: {
      capacity: inheritedCap,
      trigger: inheritedTrigger,
      triggerCount: computeTriggerCount(inheritedCap, inheritedTrigger),
      organizeThreshold: inheritedThresh,
      autoOrganize: inheritedAuto,
    },
    planning: global.planning,
  };
}

export function countScopeActiveRecords(db: DatabaseSync, scopeId: string): number {
  const row = db
    .prepare(`SELECT count(*) AS n FROM context_records r
      JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
      JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
      JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id
      WHERE sc.scope_id=? AND r.active=1 AND ${eligible}`)
    .get(scopeId);
  return Number(row?.n ?? 0);
}

/** Evicts oldest active short-term records exceeding capacity in this scope only, while preserving all raw messages. */
export function enforceScopeRollingWindow(db: DatabaseSync, scopeId: string, explicitCapacity?: number): number {
  const capacity = explicitCapacity ?? resolveScopePolicyFromDb(db, scopeId).capacity;
  const activeRows = db
    .prepare(`SELECT r.message_id AS messageId FROM context_records r
      JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
      JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
      JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id
      WHERE sc.scope_id=? AND r.active=1 AND ${eligible}
      ORDER BY r.ordinal ASC`)
    .all(scopeId);
  const overflow = activeRows.length - capacity;
  if (overflow <= 0) return 0;
  const now = new Date().toISOString();
  const deactivate = db.prepare("UPDATE context_records SET active=0 WHERE message_id=? AND active=1");
  const recordExit = db.prepare("INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at) VALUES(?,'WINDOW_EVICTED',?)");
  let evicted = 0;
  for (let i = 0; i < overflow; i++) {
    const mid = String(activeRows[i]!.messageId);
    const changed = Number(deactivate.run(mid).changes);
    if (changed) {
      recordExit.run(mid, now);
      evicted += changed;
    }
  }
  return evicted;
}

export function scopeHasEligibleSynthesisBatch(
  db: DatabaseSync,
  scopeId: string,
  policy?: ResolvedScopePolicy,
  blocked?: Readonly<Record<string, { failures: number; maxOrdinal: number; error: string }>>,
): boolean {
  const resolved = policy ?? resolveScopePolicyFromDb(db, scopeId);
  const conversations = db
    .prepare(`SELECT r.conversation_id AS conversationId, min(r.ordinal) AS firstOrdinal, max(r.ordinal) AS maxOrdinal
      FROM context_records r
      JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
      JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
      JOIN conversations c ON c.id=m.conversation_id
      JOIN message_provenance p ON p.message_id=m.id
      WHERE sc.scope_id=? AND r.active=1 AND ${eligible}
      GROUP BY r.conversation_id
      ORDER BY firstOrdinal ASC`)
    .all(scopeId);
  const queryRecords = db.prepare(`SELECT m.created_at AS createdAt, m.content
    FROM context_records r
    JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id
    WHERE r.conversation_id=? AND r.active=1 AND ${eligible}
    ORDER BY m.sequence ASC`);
  for (const conv of conversations) {
    const convId = String(conv.conversationId);
    const maxOrd = Number(conv.maxOrdinal ?? 0);
    const failure = blocked?.[convId];
    if (failure && failure.failures >= 3 && maxOrd <= failure.maxOrdinal) continue;
    const rows = queryRecords.all(convId) as { createdAt: string; content: string }[];
    const segment = selectConversationSegment(rows, resolved.planning, resolved.triggerCount);
    if (segment.length > 0) return true;
  }
  return false;
}

/** Opens or wakes the scope's single synthesis cycle when capacity trigger is met. */
export function syncScopeSynthesisCycle(db: DatabaseSync, scopeId: string, inMemory?: StarcoreDeclaredDefaults): string | null {
  const policy = resolveScopePolicyFromDb(db, scopeId, inMemory);
  const existingSynth = db
    .prepare(`SELECT id, status, error, snapshot FROM context_library_jobs
      WHERE scope_id=? AND kind='synthesize'
        AND (status IN ('pending','processing','failed') OR (status='cancelled' AND error='REQUEST_CANCELLED'))
      ORDER BY rowid DESC LIMIT 1`)
    .get(scopeId);
  if (existingSynth) {
    const id = String(existingSynth.id);
    if ((existingSynth.status === "failed" || existingSynth.status === "cancelled") && policy.modelId) {
      let state: { conversationFailures?: Record<string, { failures: number; maxOrdinal: number; error: string }>; retryAfter?: number } = {};
      try { state = JSON.parse(String(existingSynth.snapshot)); } catch {}
      const failures = { ...(state.conversationFailures ?? {}) };
      let changed = false;
      for (const [convId, info] of Object.entries(failures)) {
        const curMax = Number(
          db
            .prepare(`SELECT coalesce(max(r.ordinal),0) AS m FROM context_records r
              JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
              JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
              WHERE r.conversation_id=? AND r.active=1 AND ${eligible}`)
            .get(convId)?.m ?? 0,
        );
        if (curMax > info.maxOrdinal || curMax === 0) {
          delete failures[convId];
          changed = true;
        }
      }
      if (scopeHasEligibleSynthesisBatch(db, scopeId, policy, failures)) {
        const nextState = { ...state, conversationFailures: failures, retryAfter: undefined };
        db.prepare("UPDATE context_library_jobs SET status='pending', error=NULL, finished_at=NULL, snapshot=? WHERE id=? AND status IN ('failed','cancelled')").run(
          JSON.stringify(nextState),
          id,
        );
        return id;
      }
      if (changed) {
        db.prepare("UPDATE context_library_jobs SET snapshot=? WHERE id=?").run(JSON.stringify({ ...state, conversationFailures: failures }), id);
      }
    }
    return id;
  }

  if (!policy.modelId) return null;
  const activeCount = countScopeActiveRecords(db, scopeId);
  if (activeCount < policy.triggerCount) return null;
  if (!scopeHasEligibleSynthesisBatch(db, scopeId, policy)) return null;

  if (db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing') LIMIT 1").get(scopeId)) {
    return null;
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE context_library_jobs SET status='cancelled', error='SUPERSEDED_BY_SYNTHESIS', finished_at=? WHERE scope_id=? AND kind='organize' AND status='failed'").run(
    now,
    scopeId,
  );
  const scopeRev = Number(db.prepare("SELECT revision FROM context_scopes WHERE id=?").get(scopeId)?.revision ?? 0);
  const id = randomUUID();
  const initialState = {
    kind: "synthesize" as const,
    records: [],
    entries: [],
    scopeRevision: scopeRev,
    conversations: [] as string[],
    completedBatches: 0,
    conversationFailures: {},
  };
  db.prepare(`INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at)
    VALUES(?,?,'synthesize','pending',?,0,?)`).run(id, scopeId, JSON.stringify(initialState), now);
  return id;
}

export function isScopeLongTermPaused(db: DatabaseSync, scopeId: string, inMemory?: StarcoreDeclaredDefaults): boolean {
  if (db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND status IN ('pending','processing','failed') LIMIT 1").get(scopeId)) {
    return true;
  }
  let policy: ResolvedScopePolicy;
  try { policy = resolveScopePolicyFromDb(db, scopeId, inMemory); } catch { return false; }
  if (!policy.modelId) return false;
  if (countScopeActiveRecords(db, scopeId) < policy.triggerCount) return false;
  return scopeHasEligibleSynthesisBatch(db, scopeId, policy);
}

/** Install shared context and name infrastructure in the migration transaction. */
export function installContextInfrastructure(db: DatabaseSync, bootstrap: boolean): void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_records(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,admitted_status TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)));
    CREATE INDEX IF NOT EXISTS context_records_active ON context_records(conversation_id,active,ordinal);
    CREATE TABLE IF NOT EXISTS context_record_exits(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,reason TEXT NOT NULL,exited_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_bootstrap(id INTEGER PRIMARY KEY CHECK(id=1),through_sequence INTEGER NOT NULL);
    INSERT OR IGNORE INTO context_bootstrap SELECT 1,coalesce(max(sequence),0) FROM messages;
    CREATE TABLE IF NOT EXISTS context_record_timing(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,admitted_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS context_archived_records(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,archived_at TEXT NOT NULL,reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_message_names(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS identity_name_history (
      identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE, space_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL, observed_at TEXT NOT NULL, source TEXT NOT NULL,
      PRIMARY KEY(identity_id,space_id,observed_at,name)
    );
    CREATE TRIGGER IF NOT EXISTS context_identity_name_insert AFTER INSERT ON identities WHEN NEW.display_name IS NOT NULL BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.id,'',NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_identity_name_update AFTER UPDATE OF display_name ON identities WHEN NEW.display_name IS NOT NULL AND NEW.display_name IS NOT OLD.display_name BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.id,'',NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_member_name_insert AFTER INSERT ON memberships WHEN NEW.display_name IS NOT NULL BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.identity_id,NEW.space_id,NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    CREATE TRIGGER IF NOT EXISTS context_member_name_update AFTER UPDATE OF display_name ON memberships WHEN NEW.display_name IS NOT NULL AND NEW.display_name IS NOT OLD.display_name BEGIN
      INSERT OR IGNORE INTO identity_name_history VALUES(NEW.identity_id,NEW.space_id,NEW.display_name,NEW.display_name_observed_at,NEW.display_name_source);
    END;
    INSERT OR IGNORE INTO identity_name_history SELECT id,'',display_name,display_name_observed_at,display_name_source FROM identities WHERE display_name IS NOT NULL AND display_name_observed_at IS NOT NULL AND display_name_source IS NOT NULL;
    INSERT OR IGNORE INTO identity_name_history SELECT identity_id,space_id,display_name,display_name_observed_at,display_name_source FROM memberships WHERE display_name IS NOT NULL AND display_name_observed_at IS NOT NULL AND display_name_source IS NOT NULL;
  `);
  if (bootstrap) {
    db.exec(
      `INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
       SELECT id,conversation_id,status FROM (
         SELECT m.id,m.conversation_id,m.status,m.sequence,
           row_number() OVER(PARTITION BY m.conversation_id ORDER BY m.sequence DESC) AS position
         FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
         WHERE ${eligible}
       ) WHERE position<=50 ORDER BY sequence`,
    );
  }
}

/** Called in the same transaction as the trusted writer. Consumed references prevent re-admission. */
export function admitContextRecords(db: DatabaseSync, conversationId: string, requestId: string, deferAdmission = false): void {
  if (!supportedContextSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version))) throw new Error("CONTEXT_UNAVAILABLE");
  const scopeId = bindBuiltInLibraryConversation(db, conversationId);
  if (deferAdmission) return;
  db.prepare(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
    SELECT m.id,m.conversation_id,m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND m.request_id=? AND ${eligible}
    AND m.sequence>(SELECT through_sequence FROM context_bootstrap WHERE id=1) ORDER BY m.sequence`).run(conversationId, requestId);
  db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
    SELECT a.message_id,? FROM context_records a JOIN messages m ON m.id=a.message_id WHERE a.conversation_id=? AND m.request_id=?`).run(
    Date.now(),
    conversationId,
    requestId,
  );
  enforceScopeRollingWindow(db, scopeId);
  syncScopeSynthesisCycle(db, scopeId);
}
