import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ContextLibraryAccess, ELIGIBLE_CONTEXT_RECORD, type LibraryAudience } from "./context-library-access.js";
import { sharedContextRecord } from "./context-assembler.js";
import { captureLibraryRecord, commitContextLibraryPlan, type LibraryAttemptSnapshot, type LibraryRecord } from "./context-library.js";
import { CONTEXT_LIBRARY_SETTINGS_KEY, consolidateChannelScopes } from "./context-library-migration.js";
import {
  CONTEXT_STARCORE_DEFAULTS_KEY,
  countScopeActiveRecords,
  enforceScopeRollingWindow,
  resolveChannelDefaultsFromDb,
  resolveScopePolicyFromDb,
  scopeHasEligibleSynthesisBatch,
  selectConversationSegment,
  syncScopeSynthesisCycle,
  synthesisTriggerCount,
  type StarcoreDeclaredDefaults,
} from "./context-lifecycle.js";
import { readLibraryEntries, readLibraryVersion } from "./context-library-reader.js";
import { contextScopeId, type ContextScopeMode, type TrustedContextSource } from "./context-scope.js";
import { bindLibraryConversation } from "./context-library-bindings.js";
import { ContextPlanValidationError, detectIncompleteJsonOutput, parseRawContextPlanOutput, type ContextPlanDiagnostic } from "./context-plan.js";
import { serializeLibraryXml, type LibraryXmlEntry, type LibraryXmlRecord } from "./context-library-xml.js";
import { synthesisPrompt, organizationPrompt } from "./context-library-prompt.js";
import { compressionFailureDiagnostic, validatedCompressionModel } from "./model.js";
import { contextAlias, redactContextText } from "./context-common.js";

export type StarcoreContextContract = {
  starcoreId: string;
  channelId: string;
  name: string;
  scopeStrategy: ContextScopeMode;
  shortTermCapacity?: number;
  synthesisTriggerRatio?: number;
  longTermCapacity?: number;
  installed?: boolean;
};

const builtInContracts: readonly StarcoreContextContract[] = [
  { starcoreId: "qq-bot", channelId: "qq-bot", name: "QQ", scopeStrategy: "channel", shortTermCapacity: 50, synthesisTriggerRatio: 80, longTermCapacity: 16000, installed: false },
  { starcoreId: "web-chat", channelId: "web", name: "Web", scopeStrategy: "channel", shortTermCapacity: 50, synthesisTriggerRatio: 80, longTermCapacity: 16000, installed: true },
];
const channelRank = (channelId: string) => (channelId === "qq-bot" ? 0 : channelId === "web" ? 1 : 2);

type Planning = {
  minRecords: number;
  minBytes: number;
  maxWaitMs: number;
  maxRecords: number;
  maxInputBytes: number;
  maxGapMs: number;
};

type Settings = {
  modelId: string;
  synthesisPrompt: string;
  organizePrompt: string;
  stream: boolean;
  capacity: number;
  triggerRatio: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  planning: Planning;
};

type StoredSettings = Settings & {
  globalOverrides?: {
    capacity?: boolean;
    triggerRatio?: boolean;
    organizeThreshold?: boolean;
  };
};

type ChannelOverrideInput = {
  capacity?: number | null;
  triggerRatio?: number | null;
  organizeThreshold?: number | null;
  autoOrganize?: boolean | null;
};

type Compressor = (
  modelId: string,
  prompt: string,
  input: string,
  signal: AbortSignal,
  context?: {
    taskId: string;
    stream?: boolean;
    privateTexts?: string[];
    maxOutputTokens?: number;
    responseMeta?: { finishReason?: string; truncated?: boolean };
  },
) => Promise<string>;

const defaults: Settings = {
  modelId: "",
  synthesisPrompt: "",
  organizePrompt: "",
  stream: false,
  capacity: 50,
  triggerRatio: 80,
  organizeThreshold: 16000,
  autoOrganize: true,
  planning: { minRecords: 4, minBytes: 256, maxWaitMs: 900000, maxRecords: 50, maxInputBytes: 64000, maxGapMs: 1800000 },
};

type Scope = {
  id: string;
  channelId: string;
  capacity: number;
  triggerRatio: number;
  triggerCount: number;
  threshold: number;
  autoOrganize: number;
  revision: number;
  lastOrganizedRevision: number | null;
  retryAt: number | null;
};

type ConversationFailureState = {
  failures: number;
  maxOrdinal: number;
  error: string;
};

type TaskCycleState = {
  kind: "synthesize" | "organize";
  manual?: boolean;
  cycleBeforeBytes?: number;
  proposedBytes?: number;
  hadNegativeRejected?: boolean;
  conversationId?: string;
  conversations?: string[];
  records: LibraryRecord[];
  entries: { id: string; conversationId: string; version: number; personRefs: string[] }[];
  scopeRevision: number;
  xml?: string;
  beforeBytes?: number;
  organizeNextCursor?: string;
  completedBatches?: number;
  lastAttemptMaxOrdinal?: number;
  retryAfter?: number;
  conversationFailures?: Record<string, ConversationFailureState>;
};

const MAX_CYCLE_BATCHES = 20;
const MAX_DIAGNOSTIC_OUTPUT_BYTES = 65_536;
const MAX_DIAGNOSTIC_PROMPT_BYTES = 32_768;
const MAX_DIAGNOSTIC_XML_BYTES = 204_800;

function clipUtf8(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, clipped: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buf[end - 1]!;
    if (lead >= 0xc0) end--;
  }
  return { text: buf.subarray(0, end).toString("utf8"), clipped: true };
}

function sanitizeDiagnosticPayload(
  raw: string,
  extraSecrets: readonly string[],
  maxBytes: number,
): { text: string; clipped: boolean } {
  let cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (extraSecrets.length) {
    cleaned = redactContextText(cleaned, [...extraSecrets]);
  }
  cleaned = cleaned
    .replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*[^\r\n"']+/gi, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, "[REDACTED]")
    .replace(/\b(?:sk|api[-_]?key)[-_][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]");
  return clipUtf8(cleaned, maxBytes);
}

function sanitizeModelLabel(modelId: string, extraSecrets: readonly string[]): string | null {
  const trimmed = modelId.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!trimmed) return null;
  const safe = sanitizeDiagnosticPayload(trimmed, extraSecrets, 128).text.trim();
  return safe && !safe.includes("[REDACTED]") ? safe : null;
}

function parseStoredValidationError(raw: unknown): ContextPlanDiagnostic | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ContextPlanDiagnostic>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.code !== "string" || typeof parsed.message !== "string") {
      return null;
    }
    return parsed as ContextPlanDiagnostic;
  } catch {
    return null;
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(new Error(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "COMPRESSION_TIMEOUT" : "INTERRUPTED"));
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      },
    );
  });
}

function parseTaskState(raw: string, fallbackKind: "synthesize" | "organize"): TaskCycleState {
  try {
    const parsed = JSON.parse(raw) as Partial<TaskCycleState>;
    return {
      kind: parsed.kind === "organize" ? "organize" : fallbackKind,
      manual: parsed.manual,
      cycleBeforeBytes: typeof parsed.cycleBeforeBytes === "number" ? parsed.cycleBeforeBytes : typeof parsed.beforeBytes === "number" ? parsed.beforeBytes : undefined,
      proposedBytes: typeof parsed.proposedBytes === "number" ? parsed.proposedBytes : undefined,
      hadNegativeRejected: parsed.hadNegativeRejected === true,
      conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : undefined,
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations.filter((v): v is string => typeof v === "string") : [],
      records: Array.isArray(parsed.records) ? parsed.records : [],
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      scopeRevision: typeof parsed.scopeRevision === "number" ? parsed.scopeRevision : 0,
      organizeNextCursor: typeof parsed.organizeNextCursor === "string" ? parsed.organizeNextCursor : undefined,
      completedBatches: typeof parsed.completedBatches === "number" ? parsed.completedBatches : 0,
      lastAttemptMaxOrdinal: typeof parsed.lastAttemptMaxOrdinal === "number" ? parsed.lastAttemptMaxOrdinal : undefined,
      retryAfter: typeof parsed.retryAfter === "number" ? parsed.retryAfter : undefined,
      conversationFailures: parsed.conversationFailures && typeof parsed.conversationFailures === "object" && !Array.isArray(parsed.conversationFailures)
        ? { ...parsed.conversationFailures }
        : {},
    };
  } catch {
    return { kind: fallbackKind, records: [], entries: [], scopeRevision: 0, conversations: [], completedBatches: 0, conversationFailures: {} };
  }
}

/** A scope serializes jobs; it is never treated as permission to read another conversation. */
export class ContextLibraryCoordinator {
  private active = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private processingScopeId?: string;
  private readonly contracts = new Map<string, StarcoreContextContract>();
  readonly access: ContextLibraryAccess;

  constructor(
    private readonly db: DatabaseSync,
    private readonly compress?: Compressor,
    private readonly providerReady = () => true,
  ) {
    this.access = new ContextLibraryAccess(db, channelId => this.declaredDefaults(channelId));
    this.registerStarcoreContracts(builtInContracts);
  }

  private declaredDefaults(channelId: string): StarcoreDeclaredDefaults | undefined {
    const item = this.contracts.get(channelId);
    if (!item) return undefined;
    return {
      shortTermCapacity: item.shortTermCapacity,
      synthesisTriggerRatio: item.synthesisTriggerRatio,
      longTermCapacity: item.longTermCapacity,
    };
  }

  registerStarcoreContracts(contracts: readonly StarcoreContextContract[]): void {
    const channelManaged: string[] = [];
    let hasCustomDefaults = false;
    for (const item of contracts) {
      if (!item.channelId || !item.starcoreId || !["channel", "instance", "conversation"].includes(item.scopeStrategy)) continue;
      const existing = this.contracts.get(item.channelId);
      const shortTermCapacity =
        typeof item.shortTermCapacity === "number" && Number.isInteger(item.shortTermCapacity) && item.shortTermCapacity >= 1 && item.shortTermCapacity <= 200
          ? item.shortTermCapacity
          : existing?.shortTermCapacity ?? 50;
      const synthesisTriggerRatio =
        typeof item.synthesisTriggerRatio === "number" && Number.isInteger(item.synthesisTriggerRatio) && item.synthesisTriggerRatio >= 1 && item.synthesisTriggerRatio <= 100
          ? item.synthesisTriggerRatio
          : existing?.synthesisTriggerRatio ?? 80;
      const longTermCapacity =
        typeof item.longTermCapacity === "number" && Number.isSafeInteger(item.longTermCapacity) && item.longTermCapacity >= 1 && item.longTermCapacity <= 10_000_000
          ? item.longTermCapacity
          : existing?.longTermCapacity ?? 16000;
      if (shortTermCapacity !== 50 || synthesisTriggerRatio !== 80 || longTermCapacity !== 16000) hasCustomDefaults = true;
      this.contracts.set(item.channelId, {
        ...item,
        shortTermCapacity,
        synthesisTriggerRatio,
        longTermCapacity,
        installed: item.installed ?? true,
      });
      if (item.scopeStrategy === "channel") channelManaged.push(item.channelId);
    }

    const existingDefaultsRow = this.db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_STARCORE_DEFAULTS_KEY);
    if (hasCustomDefaults || existingDefaultsRow) {
      const serialized = JSON.stringify(
        Object.fromEntries(
          [...this.contracts.entries()].map(([cid, c]) => [
            cid,
            { shortTermCapacity: c.shortTermCapacity, synthesisTriggerRatio: c.synthesisTriggerRatio, longTermCapacity: c.longTermCapacity },
          ]),
        ),
      );
      if (existingDefaultsRow?.value !== serialized) {
        this.db.prepare("INSERT INTO agent_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(CONTEXT_STARCORE_DEFAULTS_KEY, serialized);
        for (const row of this.db.prepare("SELECT id, channel_id AS channelId FROM context_scopes").all()) {
          const policy = resolveScopePolicyFromDb(this.db, String(row.id), this.declaredDefaults(String(row.channelId)));
          enforceScopeRollingWindow(this.db, String(row.id), policy.capacity);
        }
      }
    }

    if (channelManaged.length) {
      const needsConsolidation = channelManaged.filter(
        id => !!this.db.prepare("SELECT 1 FROM context_scopes WHERE channel_id=? AND mode<>'channel' LIMIT 1").get(id),
      );
      if (needsConsolidation.length) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          consolidateChannelScopes(this.db, needsConsolidation);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
    }
  }

  starcoreContract(channelId: string): StarcoreContextContract {
    return (
      this.contracts.get(channelId) ?? {
        starcoreId: channelId,
        channelId,
        name: channelId,
        scopeStrategy: "channel",
        shortTermCapacity: 50,
        synthesisTriggerRatio: 80,
        longTermCapacity: 16000,
        installed: true,
      }
    );
  }

  records(conversationId: string, before?: number) {
    return this.access.records(conversationId, before);
  }
  entriesForConversation(conversationId: string, before?: number, audience?: LibraryAudience) {
    return this.access.entries(conversationId, before, audience);
  }
  groupName(conversationId: string) {
    return this.access.groupName(conversationId);
  }
  grants() {
    return this.access.grants();
  }
  grant(sourceId: string, targetId: string) {
    return this.access.grant(sourceId, targetId);
  }
  revokeGrant(id: string): void {
    this.access.revokeGrant(id);
  }
  authorizedSources(targetId: string) {
    return this.access.authorizedSources(targetId);
  }
  assertGrants(targetId: string, grantIds: string[]): void {
    this.access.assertGrants(targetId, grantIds);
  }
  excludedCounts(conversationIds: string[]) {
    return this.access.excludedCounts(conversationIds);
  }
  version(conversationId: string) {
    return this.access.version(conversationId);
  }

  capacityForConversation(conversationId: string): number {
    const id = this.access.scopeForConversation(conversationId);
    if (id) return this.scope(id).capacity;
    const conv = this.db.prepare("SELECT channel_id AS channelId FROM conversations WHERE id=?").get(conversationId);
    if (conv) {
      const channelId = String(conv.channelId);
      if (this.starcoreContract(channelId).scopeStrategy === "channel") {
        const row = this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? AND mode='channel' LIMIT 1").get(channelId);
        if (row) return this.scope(String(row.id)).capacity;
      }
      return resolveChannelDefaultsFromDb(this.db, channelId, this.declaredDefaults(channelId)).effectiveDefaultCapacity;
    }
    return this.settings().capacity;
  }

  private rawStoredSettings(): Partial<StoredSettings> {
    const row = this.db.prepare("SELECT value FROM agent_settings WHERE key=?").get(CONTEXT_LIBRARY_SETTINGS_KEY);
    return row && typeof row.value === "string" ? (JSON.parse(row.value) as Partial<StoredSettings>) : {};
  }

  settings(): Settings {
    const data = this.rawStoredSettings();
    return {
      modelId: typeof data.modelId === "string" ? data.modelId : defaults.modelId,
      synthesisPrompt: typeof data.synthesisPrompt === "string" ? data.synthesisPrompt : defaults.synthesisPrompt,
      organizePrompt: typeof data.organizePrompt === "string" ? data.organizePrompt : defaults.organizePrompt,
      stream: typeof data.stream === "boolean" ? data.stream : defaults.stream,
      capacity: typeof data.capacity === "number" ? data.capacity : defaults.capacity,
      triggerRatio: typeof data.triggerRatio === "number" ? data.triggerRatio : defaults.triggerRatio,
      organizeThreshold: typeof data.organizeThreshold === "number" ? data.organizeThreshold : defaults.organizeThreshold,
      autoOrganize: typeof data.autoOrganize === "boolean" ? data.autoOrganize : defaults.autoOrganize,
      planning: { ...defaults.planning, ...(data.planning ?? {}) },
    };
  }

  configure(input: unknown): Settings {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_INPUT");
    const raw = input as Settings & {
      triggerRatio?: unknown;
      channelCapacities?: unknown;
      channelOverrides?: unknown;
      globalOverrides?: unknown;
    };
    const optionalKeys = new Set(["triggerRatio", "channelCapacities", "channelOverrides", "globalOverrides"]);
    const requiredKeys = Object.keys(raw)
      .filter(k => !optionalKeys.has(k))
      .sort()
      .join(",");
    const current = this.settings();
    const triggerRatio = raw.triggerRatio === undefined ? current.triggerRatio : raw.triggerRatio;
    if (
      requiredKeys !== "autoOrganize,capacity,modelId,organizePrompt,organizeThreshold,planning,stream,synthesisPrompt" ||
      typeof raw.modelId !== "string" ||
      raw.modelId.length > 256 ||
      /[\x00-\x1f\x7f]/.test(raw.modelId) ||
      typeof raw.synthesisPrompt !== "string" ||
      Buffer.byteLength(raw.synthesisPrompt) > 8000 ||
      typeof raw.organizePrompt !== "string" ||
      Buffer.byteLength(raw.organizePrompt) > 8000 ||
      typeof raw.stream !== "boolean" ||
      typeof raw.autoOrganize !== "boolean" ||
      !Number.isInteger(raw.capacity) ||
      raw.capacity < 1 ||
      raw.capacity > 200 ||
      !Number.isInteger(triggerRatio) ||
      Number(triggerRatio) < 1 ||
      Number(triggerRatio) > 100 ||
      !Number.isSafeInteger(raw.organizeThreshold) ||
      raw.organizeThreshold < 1 ||
      raw.organizeThreshold > 10000000 ||
      !raw.planning ||
      typeof raw.planning !== "object" ||
      Array.isArray(raw.planning) ||
      Object.keys(raw.planning).sort().join(",") !== "maxGapMs,maxInputBytes,maxRecords,maxWaitMs,minBytes,minRecords" ||
      !Number.isInteger(raw.planning.minRecords) ||
      raw.planning.minRecords < 1 ||
      raw.planning.minRecords > 200 ||
      !Number.isInteger(raw.planning.maxRecords) ||
      raw.planning.maxRecords < raw.planning.minRecords ||
      raw.planning.maxRecords > 200 ||
      !Number.isInteger(raw.planning.minBytes) ||
      raw.planning.minBytes < 0 ||
      raw.planning.minBytes > 200000 ||
      !Number.isInteger(raw.planning.maxInputBytes) ||
      raw.planning.maxInputBytes < 4096 ||
      raw.planning.maxInputBytes > 200000 ||
      !Number.isInteger(raw.planning.maxWaitMs) ||
      raw.planning.maxWaitMs < 1000 ||
      raw.planning.maxWaitMs > 86400000 ||
      !Number.isInteger(raw.planning.maxGapMs) ||
      raw.planning.maxGapMs < 1000 ||
      raw.planning.maxGapMs > 604800000
    ) {
      throw new Error("INVALID_INPUT");
    }

    const mergedChannelOverrides = new Map<string, ChannelOverrideInput>();
    if (raw.channelCapacities !== undefined) {
      if (!raw.channelCapacities || typeof raw.channelCapacities !== "object" || Array.isArray(raw.channelCapacities)) {
        throw new Error("INVALID_INPUT");
      }
      for (const [channelId, cap] of Object.entries(raw.channelCapacities as Record<string, unknown>)) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channelId)) throw new Error("INVALID_INPUT");
        if (this.starcoreContract(channelId).scopeStrategy !== "channel") throw new Error("SCOPE_SUBDIVIDED");
        if (cap !== null && (!Number.isInteger(cap) || Number(cap) < 1 || Number(cap) > 200)) throw new Error("INVALID_INPUT");
        mergedChannelOverrides.set(channelId, { ...(mergedChannelOverrides.get(channelId) ?? {}), capacity: cap as number | null });
      }
    }
    if (raw.channelOverrides !== undefined) {
      if (!raw.channelOverrides || typeof raw.channelOverrides !== "object" || Array.isArray(raw.channelOverrides)) {
        throw new Error("INVALID_INPUT");
      }
      for (const [channelId, entry] of Object.entries(raw.channelOverrides as Record<string, unknown>)) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channelId)) throw new Error("INVALID_INPUT");
        if (this.starcoreContract(channelId).scopeStrategy !== "channel") throw new Error("SCOPE_SUBDIVIDED");
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("INVALID_INPUT");
        const val = entry as Record<string, unknown>;
        if (Object.keys(val).some(k => !["capacity", "triggerRatio", "organizeThreshold", "autoOrganize"].includes(k))) {
          throw new Error("INVALID_INPUT");
        }
        if (val.capacity !== undefined && val.capacity !== null && (!Number.isInteger(val.capacity) || Number(val.capacity) < 1 || Number(val.capacity) > 200)) {
          throw new Error("INVALID_INPUT");
        }
        if (val.triggerRatio !== undefined && val.triggerRatio !== null && (!Number.isInteger(val.triggerRatio) || Number(val.triggerRatio) < 1 || Number(val.triggerRatio) > 100)) {
          throw new Error("INVALID_INPUT");
        }
        if (
          val.organizeThreshold !== undefined &&
          val.organizeThreshold !== null &&
          (!Number.isSafeInteger(val.organizeThreshold) || Number(val.organizeThreshold) < 1 || Number(val.organizeThreshold) > 10000000)
        ) {
          throw new Error("INVALID_INPUT");
        }
        if (val.autoOrganize !== undefined && val.autoOrganize !== null && typeof val.autoOrganize !== "boolean") {
          throw new Error("INVALID_INPUT");
        }
        const prev = mergedChannelOverrides.get(channelId) ?? {};
        mergedChannelOverrides.set(channelId, {
          ...prev,
          ...(val.capacity !== undefined ? { capacity: val.capacity as number | null } : {}),
          ...(val.triggerRatio !== undefined ? { triggerRatio: val.triggerRatio as number | null } : {}),
          ...(val.organizeThreshold !== undefined ? { organizeThreshold: val.organizeThreshold as number | null } : {}),
          ...(val.autoOrganize !== undefined ? { autoOrganize: val.autoOrganize as boolean | null } : {}),
        });
      }
    }

    if (raw.globalOverrides !== undefined) {
      if (!raw.globalOverrides || typeof raw.globalOverrides !== "object" || Array.isArray(raw.globalOverrides)) {
        throw new Error("INVALID_INPUT");
      }
      const go = raw.globalOverrides as Record<string, unknown>;
      if (
        Object.keys(go).some(k => !["capacity", "triggerRatio", "organizeThreshold"].includes(k)) ||
        (go.capacity !== undefined && typeof go.capacity !== "boolean") ||
        (go.triggerRatio !== undefined && typeof go.triggerRatio !== "boolean") ||
        (go.organizeThreshold !== undefined && typeof go.organizeThreshold !== "boolean")
      ) {
        throw new Error("INVALID_INPUT");
      }
    }
    const explicitGlobal = (raw.globalOverrides ?? {}) as { capacity?: boolean; triggerRatio?: boolean; organizeThreshold?: boolean };
    const priorStored = this.rawStoredSettings();
    const priorOverrides = priorStored.globalOverrides ?? {};
    const globalOverrides = {
      capacity:
        explicitGlobal.capacity !== undefined
          ? explicitGlobal.capacity
          : priorOverrides.capacity === true || raw.capacity !== (priorStored.capacity ?? defaults.capacity),
      triggerRatio:
        explicitGlobal.triggerRatio !== undefined
          ? explicitGlobal.triggerRatio
          : raw.triggerRatio !== undefined
            ? priorOverrides.triggerRatio === true || Number(triggerRatio) !== (priorStored.triggerRatio ?? defaults.triggerRatio)
            : Boolean(priorOverrides.triggerRatio),
      organizeThreshold:
        explicitGlobal.organizeThreshold !== undefined
          ? explicitGlobal.organizeThreshold
          : priorOverrides.organizeThreshold === true || raw.organizeThreshold !== (priorStored.organizeThreshold ?? defaults.organizeThreshold),
    };

    const settings: Settings = {
      modelId: raw.modelId.trim(),
      synthesisPrompt: raw.synthesisPrompt.trim(),
      organizePrompt: raw.organizePrompt.trim(),
      stream: raw.stream,
      capacity: raw.capacity,
      triggerRatio: Number(triggerRatio),
      organizeThreshold: raw.organizeThreshold,
      autoOrganize: raw.autoOrganize,
      planning: raw.planning,
    };
    const toStore: StoredSettings = {
      ...settings,
      ...(globalOverrides.capacity || globalOverrides.triggerRatio || globalOverrides.organizeThreshold ? { globalOverrides } : {}),
    };

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("INSERT INTO agent_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(CONTEXT_LIBRARY_SETTINGS_KEY, JSON.stringify(toStore));
      for (const [channelId, ov] of mergedChannelOverrides) {
        const hasNonNull =
          (ov.capacity !== undefined && ov.capacity !== null) ||
          (ov.triggerRatio !== undefined && ov.triggerRatio !== null) ||
          (ov.organizeThreshold !== undefined && ov.organizeThreshold !== null) ||
          (ov.autoOrganize !== undefined && ov.autoOrganize !== null);
        const existingScope = this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? AND mode='channel' LIMIT 1").get(channelId);
        const scopeId = existingScope ? String(existingScope.id) : hasNonNull ? this.ensureChannelScope(channelId) : undefined;
        if (!scopeId) continue;
        if (ov.capacity !== undefined) this.db.prepare("UPDATE context_scopes SET capacity=? WHERE id=?").run(ov.capacity, scopeId);
        if (ov.triggerRatio !== undefined) this.db.prepare("UPDATE context_scopes SET trigger_ratio=? WHERE id=?").run(ov.triggerRatio, scopeId);
        if (ov.organizeThreshold !== undefined) this.db.prepare("UPDATE context_scopes SET organize_threshold=? WHERE id=?").run(ov.organizeThreshold, scopeId);
        if (ov.autoOrganize !== undefined) {
          this.db.prepare("UPDATE context_scopes SET auto_organize=? WHERE id=?").run(ov.autoOrganize === null ? null : ov.autoOrganize ? 1 : 0, scopeId);
        }
      }
      const svcRow = this.db.prepare("SELECT retry_at AS retryAt FROM context_library_service WHERE id=1").get();
      const serviceBlocked = Boolean(svcRow && (svcRow.retryAt === null || Number(svcRow.retryAt) > Date.now()));
      for (const scopeRow of this.db.prepare("SELECT id, channel_id AS channelId FROM context_scopes").all()) {
        const sid = String(scopeRow.id);
        const chId = String(scopeRow.channelId);
        const policy = resolveScopePolicyFromDb(this.db, sid, this.declaredDefaults(chId));
        syncScopeSynthesisCycle(this.db, sid, this.declaredDefaults(chId));
        const hasFailedSynth = Boolean(
          this.db
            .prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND (status='failed' OR (status='pending' AND attempts>0)) LIMIT 1")
            .get(sid),
        );
        if (
          !policy.modelId ||
          !this.compress ||
          !this.providerReady() ||
          serviceBlocked ||
          hasFailedSynth ||
          !scopeHasEligibleSynthesisBatch(this.db, sid, policy)
        ) {
          enforceScopeRollingWindow(this.db, sid, policy.capacity);
        }
      }
      this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.wake();
    return settings;
  }

  configureScope(scopeId: string, input: unknown): void {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_INPUT");
    const value = input as Record<string, unknown>;
    const keys = Object.keys(value)
      .filter(k => k !== "triggerRatio")
      .sort()
      .join(",");
    if (
      keys !== "autoOrganize,capacity,organizeThreshold" ||
      (value.capacity !== null && (!Number.isInteger(value.capacity) || Number(value.capacity) < 1 || Number(value.capacity) > 200)) ||
      (value.triggerRatio !== undefined &&
        value.triggerRatio !== null &&
        (!Number.isInteger(value.triggerRatio) || Number(value.triggerRatio) < 1 || Number(value.triggerRatio) > 100)) ||
      (value.organizeThreshold !== null &&
        (!Number.isSafeInteger(value.organizeThreshold) || Number(value.organizeThreshold) < 1 || Number(value.organizeThreshold) > 10000000)) ||
      (value.autoOrganize !== null && typeof value.autoOrganize !== "boolean")
    ) {
      throw new Error("INVALID_INPUT");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT channel_id AS channelId, trigger_ratio AS triggerRatio FROM context_scopes WHERE id=?").get(scopeId);
      if (!current) throw new Error("NOT_FOUND");
      const nextRatio = value.triggerRatio === undefined ? (current.triggerRatio as number | null) : (value.triggerRatio as number | null);
      const changed = this.db
        .prepare("UPDATE context_scopes SET capacity=?, trigger_ratio=?, organize_threshold=?, auto_organize=? WHERE id=?")
        .run(
          value.capacity as number | null,
          nextRatio,
          value.organizeThreshold as number | null,
          value.autoOrganize === null ? null : value.autoOrganize ? 1 : 0,
          scopeId,
        );
      if (!changed.changes) throw new Error("NOT_FOUND");
      const chId = String(current.channelId);
      const policy = resolveScopePolicyFromDb(this.db, scopeId, this.declaredDefaults(chId));
      syncScopeSynthesisCycle(this.db, scopeId, this.declaredDefaults(chId));
      const svcRow = this.db.prepare("SELECT retry_at AS retryAt FROM context_library_service WHERE id=1").get();
      const serviceBlocked = Boolean(svcRow && (svcRow.retryAt === null || Number(svcRow.retryAt) > Date.now()));
      const hasFailedSynth = Boolean(
        this.db
          .prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND (status='failed' OR (status='pending' AND attempts>0)) LIMIT 1")
          .get(scopeId),
      );
      if (
        !policy.modelId ||
        !this.compress ||
        !this.providerReady() ||
        serviceBlocked ||
        hasFailedSynth ||
        !scopeHasEligibleSynthesisBatch(this.db, scopeId, policy)
      ) {
        enforceScopeRollingWindow(this.db, scopeId, policy.capacity);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.wake();
  }

  retry(jobId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const job = this.db.prepare("SELECT scope_id AS scopeId, kind, snapshot FROM context_library_jobs WHERE id=? AND status='failed'").get(jobId);
      if (!job) throw new Error("NOT_FOUND");
      const scopeId = String(job.scopeId);
      if (this.db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing') AND id<>?").get(scopeId, jobId)) {
        throw new Error("CONTEXT_SCOPE_CONFLICT");
      }
      const state = parseTaskState(String(job.snapshot), job.kind as "synthesize" | "organize");
      state.conversationFailures = {};
      state.retryAfter = undefined;
      if (job.kind === "organize") {
        this.db
          .prepare(`UPDATE context_scope_conversations SET organize_requested=1 WHERE scope_id=? AND EXISTS(
            SELECT 1 FROM context_library_entries e WHERE e.scope_id=context_scope_conversations.scope_id
              AND e.conversation_id=context_scope_conversations.conversation_id AND e.status='active')`)
          .run(scopeId);
      }
      // Keep the exact same Task ID; its next Attempt will replan from current valid short-term/long-term state.
      this.db
        .prepare("UPDATE context_library_jobs SET status='pending', error=NULL, finished_at=NULL, snapshot=? WHERE id=? AND status='failed'")
        .run(JSON.stringify(state), jobId);
      this.db.prepare("DELETE FROM context_library_job_failures WHERE job_id=?").run(jobId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.wake();
  }

  resumeService(): void {
    this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();
    this.wake();
  }

  /** Explicit clearing is scoped to one trusted conversation and keeps raw history. */
  clearConversation(conversationId: string): void {
    const source = this.db
      .prepare(`SELECT c.id,sc.scope_id AS scopeId FROM conversations c
      LEFT JOIN context_scope_conversations sc ON sc.conversation_id=c.id WHERE c.id=?
      AND ((c.channel_id='web' AND c.scope_id='web:default') OR (c.channel_id='qq-bot' AND c.scope_id=c.id))`)
      .get(conversationId);
    if (!source) throw new Error("NOT_FOUND");
    const scopeId = typeof source.scopeId === "string" ? source.scopeId : undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      this.db.prepare(`INSERT OR REPLACE INTO context_record_exits(message_id,reason,exited_at)
        SELECT message_id,'CONTEXT_CLEARED',? FROM context_records WHERE conversation_id=? AND active=1`).run(now, conversationId);
      this.db.prepare("UPDATE context_records SET active=0 WHERE conversation_id=? AND active=1").run(conversationId);
      this.db.prepare("DELETE FROM context_archived_records WHERE message_id IN (SELECT message_id FROM context_records WHERE conversation_id=?)").run(conversationId);
      if (scopeId) {
        this.db
          .prepare(`UPDATE context_library_attempts SET status='cancelled', error='CONTEXT_CLEARED', finished_at=?
            WHERE status='processing' AND job_id IN (SELECT id FROM context_library_jobs WHERE scope_id=?)`)
          .run(now, scopeId);
        this.db
          .prepare("UPDATE context_library_jobs SET status='cancelled',error='CONTEXT_CLEARED',finished_at=? WHERE scope_id=? AND status IN ('pending','processing')")
          .run(now, scopeId);
        const failedJobs = this.db.prepare("SELECT id, kind, snapshot FROM context_library_jobs WHERE scope_id=? AND status='failed'").all(scopeId);
        for (const fJob of failedJobs) {
          const fId = String(fJob.id);
          const fState = parseTaskState(String(fJob.snapshot), fJob.kind as "synthesize" | "organize");
          delete fState.conversationFailures?.[conversationId];
          if (fState.conversationId === conversationId && Object.keys(fState.conversationFailures ?? {}).length === 0) {
            this.db.prepare("UPDATE context_library_jobs SET status='cancelled',error='CONTEXT_CLEARED',finished_at=? WHERE id=?").run(now, fId);
          } else {
            this.db.prepare("UPDATE context_library_jobs SET snapshot=? WHERE id=?").run(JSON.stringify(fState), fId);
          }
        }
        const entries = this.db
          .prepare("SELECT id,version,content FROM context_library_entries WHERE scope_id=? AND conversation_id=? AND status='active'")
          .all(scopeId, conversationId);
        if (entries.length) {
          const jobId = randomUUID();
          this.db
            .prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,created_at,finished_at) VALUES(?,?,'organize','done','{}',?,?)")
            .run(jobId, scopeId, now, now);
          const update = this.db.prepare("UPDATE context_library_entries SET version=?,status='forgotten',updated_at=? WHERE id=? AND version=? AND status='active'");
          const version = this.db.prepare("INSERT INTO context_library_versions(entry_id,version,content,status,job_id,created_at) VALUES(?,?,?,'forgotten',?,?)");
          const sources = this.db.prepare(
            "INSERT INTO context_library_sources(entry_id,version,message_id) SELECT ?,?,message_id FROM context_library_sources WHERE entry_id=? AND version=?",
          );
          const people = this.db.prepare(
            "INSERT INTO context_library_people(entry_id,version,ref,message_id) SELECT ?,?,ref,message_id FROM context_library_people WHERE entry_id=? AND version=?",
          );
          for (const entry of entries) {
            const id = String(entry.id),
              prior = Number(entry.version),
              next = prior + 1;
            if (!update.run(next, now, id, prior).changes) throw new Error("CONTEXT_VERSION_CONFLICT");
            version.run(id, next, String(entry.content), jobId, now);
            sources.run(id, next, id, prior);
            people.run(id, next, id, prior);
          }
        }
        this.db.prepare("UPDATE context_scopes SET revision=revision+1 WHERE id=?").run(scopeId);
        this.db
          .prepare(
            "UPDATE context_scope_conversations SET library_revision=library_revision+1,organize_requested=0,organize_cursor=NULL,organize_batch_revision=NULL WHERE scope_id=? AND conversation_id=?",
          )
          .run(scopeId, conversationId);
        const scopeRow = this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
        if (scopeRow) syncScopeSynthesisCycle(this.db, scopeId, this.declaredDefaults(String(scopeRow.channelId)));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (scopeId && this.processingScopeId === scopeId) this.controller?.abort();
    this.wake();
  }

  bindConversation(source: TrustedContextSource, mode: ContextScopeMode = "channel"): string {
    this.db.exec("BEGIN IMMEDIATE");
    let scopeId: string;
    try {
      scopeId = bindLibraryConversation(this.db, source, mode);
      const policy = resolveScopePolicyFromDb(this.db, scopeId, this.declaredDefaults(source.channelId));
      enforceScopeRollingWindow(this.db, scopeId, policy.capacity);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.wake();
    return scopeId;
  }

  private scope(scopeId: string): Scope {
    const row = this.db
      .prepare(`SELECT id,channel_id AS channelId,revision,last_organized_revision AS lastOrganizedRevision,organize_retry_at AS retryAt
      FROM context_scopes WHERE id=?`)
      .get(scopeId);
    if (!row) throw new Error("NOT_FOUND");
    const channelId = String(row.channelId);
    const policy = resolveScopePolicyFromDb(this.db, scopeId, this.declaredDefaults(channelId));
    return {
      id: scopeId,
      channelId,
      capacity: policy.capacity,
      triggerRatio: policy.triggerRatio,
      triggerCount: policy.triggerCount,
      threshold: policy.organizeThreshold,
      autoOrganize: policy.autoOrganize ? 1 : 0,
      revision: Number(row.revision ?? 0),
      lastOrganizedRevision: typeof row.lastOrganizedRevision === "number" ? Number(row.lastOrganizedRevision) : null,
      retryAt: typeof row.retryAt === "number" ? Number(row.retryAt) : null,
    };
  }

  private entryXml(scopeId: string, conversationId: string): LibraryXmlEntry[] {
    const reader = new ContextLibraryAccess(this.db, cid => this.declaredDefaults(cid));
    const context = this.db
      .prepare(`SELECT c.channel_id AS channelId,(SELECT p.conversation_type FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=c.id AND p.provenance_kind='trusted_channel' LIMIT 1) AS conversationType FROM conversations c WHERE c.id=?`)
      .get(conversationId);
    if (!context) throw new Error("NOT_FOUND");
    const groupname = reader.groupName(conversationId);
    return readLibraryEntries(this.db, scopeId, conversationId).map(entry => ({
      ...entry,
      channelId: String(context.channelId),
      conversationType: typeof context.conversationType === "string" ? context.conversationType : null,
      groupname,
    }));
  }

  private scopeEntries(scopeId: string): LibraryXmlEntry[] {
    return this.db
      .prepare("SELECT conversation_id AS id FROM context_scope_conversations WHERE scope_id=? ORDER BY conversation_id")
      .all(scopeId)
      .flatMap(row => this.entryXml(scopeId, String(row.id)));
  }

  private measureXmlBytes(entries: LibraryXmlEntry[]): number {
    return entries.length ? Buffer.byteLength(serializeLibraryXml([], entries)) : 0;
  }

  private conversationSecrets(conversationId: string): string[] {
    return this.db
      .prepare(`SELECT DISTINCT p.account_key AS accountKey,p.space_key AS spaceKey,p.sender_key AS senderKey FROM messages m
      JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel'`)
      .all(conversationId)
      .flatMap(row => [row.accountKey, row.spaceKey, row.senderKey].filter((value): value is string => typeof value === "string"));
  }

  private conversationLabel(conversationId: string, channelId: string, rawTitle: string): { title: string; conversationType: string | null } {
    if (channelId === "web") return { title: rawTitle || "Web 会话", conversationType: null };
    const secrets = this.conversationSecrets(conversationId);
    const meta = this.db
      .prepare(`SELECT p.conversation_type AS conversationType,p.account_key AS accountKey,
      (SELECT p2.sender_key FROM messages m2 JOIN message_provenance p2 ON p2.message_id=m2.id
        WHERE m2.conversation_id=? AND p2.author_kind='platform_user' AND p2.sender_key IS NOT NULL ORDER BY m2.sequence DESC LIMIT 1) AS senderKey
      FROM messages m JOIN message_provenance p ON p.message_id=m.id
      WHERE m.conversation_id=? AND p.provenance_kind='trusted_channel' ORDER BY m.sequence DESC LIMIT 1`)
      .get(conversationId, conversationId);
    const type = typeof meta?.conversationType === "string" ? meta.conversationType : null;
    if (type === "group") {
      const group = this.access.groupName(conversationId);
      return { title: group || `群聊 · ${conversationId.slice(0, 8)}`, conversationType: "group" };
    }
    if (type === "private") {
      const accountKey = typeof meta?.accountKey === "string" ? meta.accountKey : null;
      const senderKey = typeof meta?.senderKey === "string" ? meta.senderKey : null;
      let resolved: string | null = null;
      if (accountKey && senderKey) {
        const personRow = this.db
          .prepare(`SELECT coalesce(pe.manual_name,ident.display_name,pe.display_name) AS name
          FROM identities ident JOIN people pe ON pe.id=ident.person_id
          WHERE ident.provider_id='qq' AND ident.account_id=? AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account' AND ident.external_id=? LIMIT 1`)
          .get(accountKey, senderKey);
        if (typeof personRow?.name === "string" && personRow.name.trim()) resolved = personRow.name.trim();
      }
      if (!resolved) {
        const observedRow = this.db
          .prepare(`SELECT cmn.name FROM messages m JOIN message_provenance p ON p.message_id=m.id
          JOIN context_message_names cmn ON cmn.message_id=m.id
          WHERE m.conversation_id=? AND p.author_kind='platform_user' ORDER BY m.sequence DESC LIMIT 1`)
          .get(conversationId);
        if (typeof observedRow?.name === "string" && observedRow.name.trim()) resolved = observedRow.name.trim();
      }
      const safe = resolved ? redactContextText(resolved, secrets) : "";
      const fallback = senderKey ? `私聊 · ${contextAlias(conversationId, senderKey).slice(0, 9)}` : `私聊 · ${conversationId.slice(0, 8)}`;
      return { title: safe || fallback, conversationType: "private" };
    }
    const clean = rawTitle && rawTitle !== "QQ 对话" ? redactContextText(rawTitle, secrets) : "";
    return { title: clean || `会话 · ${conversationId.slice(0, 8)}`, conversationType: type };
  }

  private ensureChannelScope(channelId: string): string {
    const contract = this.starcoreContract(channelId);
    if (contract.scopeStrategy !== "channel") throw new Error("SCOPE_SUBDIVIDED");
    const existing = this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? AND mode='channel' LIMIT 1").get(channelId);
    if (existing) return String(existing.id);
    const scopeId = contextScopeId({ channelId, starcoreId: contract.starcoreId, conversationId: channelId }, "channel");
    this.db
      .prepare("INSERT OR IGNORE INTO context_scopes(id,mode,channel_id,starcore_id,instance_key) VALUES(?,'channel',?,?,NULL)")
      .run(scopeId, channelId, contract.starcoreId);
    return scopeId;
  }

  configureChannel(channelId: string, input: unknown): void {
    const scopeId = this.ensureChannelScope(channelId);
    this.configureScope(scopeId, input);
  }

  startChannelOrganize(channelId: string): string | null {
    const scopeRows = this.db
      .prepare("SELECT id FROM context_scopes WHERE channel_id=? ORDER BY CASE WHEN mode='channel' THEN 0 ELSE 1 END, id")
      .all(channelId);
    for (const row of scopeRows) {
      const jobId = this.startOrganize(String(row.id));
      if (jobId) return jobId;
    }
    return null;
  }

  private formatJobView(
    job: Record<string, unknown>,
    scopeById: Map<
      string,
      {
        id: string;
        channelId: string;
        title: string;
        conversations: { id: string; title: string }[];
      }
    >,
    attemptLimit = 20,
    includePayloads = false,
  ) {
    const jobId = String(job.id);
    const scopeId = String(job.scopeId);
    const scope = scopeById.get(scopeId);
    const state = parseTaskState(String(job.snapshot ?? "{}"), String(job.kind) === "organize" ? "organize" : "synthesize");
    const convTitleFor = (cid: string | null | undefined): string | null => {
      if (!cid) return null;
      const hit = scope?.conversations.find(c => c.id === cid);
      if (hit) return hit.title;
      const convRow = this.db.prepare("SELECT title, channel_id AS channelId FROM conversations WHERE id=?").get(cid);
      return convRow ? this.conversationLabel(cid, String(convRow.channelId), String(convRow.title)).title : `会话 · ${cid.slice(0, 8)}`;
    };

    const convId = typeof job.conversationId === "string" ? job.conversationId : state.conversationId ?? null;
    const convTitle = convTitleFor(convId);
    const sourceIds = state.conversations?.length ? state.conversations : convId ? [convId] : [];
    const sourceConversations = [...new Set(sourceIds.map(cid => convTitleFor(cid)).filter((v): v is string => Boolean(v)))];

    const channelName = scope ? this.starcoreContract(scope.channelId).name : "上下文";
    const scopeTitle = scope
      ? this.starcoreContract(scope.channelId).scopeStrategy === "channel"
        ? sourceConversations.length > 1
          ? `${channelName}（${sourceConversations.length} 个会话）`
          : convTitle
            ? `${channelName} / ${convTitle}`
            : channelName
        : `${channelName} / ${scope.title}`
      : scopeId;

    const payloadColumns = includePayloads
      ? ", prompt_text AS promptText, input_xml AS inputXml, raw_output AS rawOutput"
      : "";
    const attemptRows = this.db
      .prepare(`SELECT id, attempt_number AS attemptNumber, conversation_id AS conversationId, model_id AS modelId, status,
        record_count AS recordCount, entry_count AS entryCount, input_bytes AS inputBytes, output_bytes AS outputBytes,
        before_bytes AS beforeBytes, after_bytes AS afterBytes, finish_reason AS finishReason,
        output_truncated AS outputTruncated, raw_output_clipped AS rawOutputClipped,
        (raw_output IS NOT NULL) AS hasRawOutput, validation_error AS validationError,
        outcome, error, started_at AS startedAt, finished_at AS finishedAt${payloadColumns}
        FROM context_library_attempts WHERE job_id=? ORDER BY attempt_number DESC LIMIT ?`)
      .all(jobId, attemptLimit)
      .map(att => {
        const aConvId = typeof att.conversationId === "string" ? att.conversationId : null;
        return {
          id: String(att.id),
          attemptNumber: Number(att.attemptNumber),
          conversationId: aConvId,
          conversationTitle: convTitleFor(aConvId),
          modelId: typeof att.modelId === "string" ? att.modelId : null,
          status: String(att.status),
          recordCount: Number(att.recordCount ?? 0),
          entryCount: Number(att.entryCount ?? 0),
          inputBytes: typeof att.inputBytes === "number" ? Number(att.inputBytes) : null,
          outputBytes: typeof att.outputBytes === "number" ? Number(att.outputBytes) : null,
          beforeBytes: typeof att.beforeBytes === "number" ? Number(att.beforeBytes) : null,
          afterBytes: typeof att.afterBytes === "number" ? Number(att.afterBytes) : null,
          finishReason: typeof att.finishReason === "string" ? att.finishReason : null,
          outputTruncated: typeof att.outputTruncated === "number" ? att.outputTruncated === 1 : null,
          rawOutputClipped: Number(att.rawOutputClipped ?? 0) === 1,
          hasRawOutput: Number(att.hasRawOutput ?? 0) === 1,
          validationError: parseStoredValidationError(att.validationError),
          ...(includePayloads
            ? {
                promptText: typeof att.promptText === "string" ? att.promptText : null,
                inputXml: typeof att.inputXml === "string" ? att.inputXml : null,
                rawOutput: typeof att.rawOutput === "string" ? att.rawOutput : null,
              }
            : {}),
          outcome: typeof att.outcome === "string" ? att.outcome : null,
          error: typeof att.error === "string" ? att.error : null,
          startedAt: String(att.startedAt),
          finishedAt: typeof att.finishedAt === "string" ? att.finishedAt : null,
        };
      });

    const latestValidationError =
      attemptRows.find(a => a.status === "failed" && a.validationError)?.validationError ?? null;

    return {
      id: jobId,
      scopeId,
      channelId: scope?.channelId ?? null,
      scopeTitle,
      conversationId: convId,
      conversationTitle: convTitle,
      sourceConversations,
      kind: String(job.kind),
      status: String(job.status),
      attempts: Number(job.attempts ?? 0),
      error: typeof job.error === "string" ? job.error : null,
      latestValidationError,
      organizeOutcome: typeof job.organizeOutcome === "string" ? job.organizeOutcome : null,
      proposedBytes: state.proposedBytes ?? null,
      createdAt: String(job.createdAt),
      finishedAt: typeof job.finishedAt === "string" ? job.finishedAt : null,
      inputBytes: typeof job.inputBytes === "number" ? Number(job.inputBytes) : null,
      outputBytes: typeof job.outputBytes === "number" ? Number(job.outputBytes) : null,
      beforeBytes: typeof job.beforeBytes === "number" ? Number(job.beforeBytes) : null,
      afterBytes: typeof job.afterBytes === "number" ? Number(job.afterBytes) : null,
      recordCount: Number(job.recordCount ?? 0),
      entryCount: Number(job.entryCount ?? 0),
      attemptHistory: attemptRows,
    };
  }

  jobDetail(jobId: string) {
    const row = this.db
      .prepare(`SELECT id,scope_id AS scopeId,kind,status,attempts,error,organize_outcome AS organizeOutcome,
        created_at AS createdAt,finished_at AS finishedAt,snapshot,
        input_bytes AS inputBytes,output_bytes AS outputBytes,before_bytes AS beforeBytes,after_bytes AS afterBytes,
        json_extract(snapshot,'$.conversationId') AS conversationId,
        json_array_length(snapshot,'$.records') AS recordCount,
        json_array_length(snapshot,'$.entries') AS entryCount
        FROM context_library_jobs WHERE id=?`)
      .get(jobId);
    if (!row) throw new Error("NOT_FOUND");
    const overviewData = this.overview();
    const scopeById = new Map(overviewData.scopes.map(item => [item.id, item]));
    return this.formatJobView(row, scopeById, 100, true);
  }

  /** Administrative projection: raw job snapshots and platform keys never leave Core. */
  overview() {
    const settings = this.settings();
    const configured = !!settings.modelId && !!this.compress && this.providerReady();
    const scopes = this.db
      .prepare(`SELECT id,mode,channel_id AS channelId,starcore_id AS starcoreId,instance_key AS instanceKey,
        capacity AS capacityOverride,trigger_ratio AS triggerRatioOverride,
        organize_threshold AS thresholdOverride,auto_organize AS autoOrganizeOverride,
        last_organized_at AS lastOrganizedAt,last_organize_before AS lastOrganizeBefore,
        last_organize_after AS lastOrganizeAfter,last_organize_outcome AS lastOrganizeOutcome
        FROM context_scopes ORDER BY channel_id,id`)
      .all()
      .map(row => {
        const id = String(row.id),
          channelId = String(row.channelId),
          mode = String(row.mode),
          config = this.scope(id),
          entries = this.scopeEntries(id);
        const usage = this.db
          .prepare(`SELECT
            sum(CASE WHEN r.active=1 AND ar.message_id IS NULL THEN 1 ELSE 0 END) AS shortCount,
            sum(CASE WHEN r.active=1 AND ar.message_id IS NOT NULL THEN 1 ELSE 0 END) AS archived,
            sum(CASE WHEN r.active=0 AND ex.reason IN ('WINDOW_EVICTED','ARCHIVE_OVER_BUDGET') THEN 1 ELSE 0 END) AS evictedCount
            FROM context_records r JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
            JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
            JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
            LEFT JOIN context_archived_records ar ON ar.message_id=r.message_id
            LEFT JOIN context_record_exits ex ON ex.message_id=r.message_id
            WHERE sc.scope_id=? AND ${ELIGIBLE_CONTEXT_RECORD}`)
          .get(id);
        const archivedEntryCount = Number(
          this.db.prepare("SELECT count(*) AS n FROM context_library_entries WHERE scope_id=? AND status<>'active'").get(id)?.n ?? 0,
        );
        const status =
          this.db
            .prepare(`SELECT id,kind,status,error,organize_outcome AS organizeOutcome,created_at AS createdAt,finished_at AS finishedAt,
            before_bytes AS beforeBytes,after_bytes AS afterBytes,attempts FROM context_library_jobs
            WHERE scope_id=? ORDER BY rowid DESC LIMIT 1`)
            .get(id) ?? null;
        const longBytes = this.measureXmlBytes(entries);
        const longTermPressure = longBytes >= config.threshold;
        const activeEntryConvs = new Set(entries.map(e => e.conversationId));
        const unorganizedActive = activeEntryConvs.size
          ? this.db
              .prepare(`SELECT conversation_id AS cid, library_revision AS rev, last_organized_revision AS lastRev
                FROM context_scope_conversations WHERE scope_id=?`)
              .all(id)
              .some(sc => activeEntryConvs.has(String(sc.cid)) && sc.lastRev !== sc.rev)
          : false;
        const organizeConverged = longTermPressure && activeEntryConvs.size > 0 && !unorganizedActive;
        const longTermPaused = this.access.isScopeLongTermPaused(id);

        const conversations = this.db
          .prepare(`SELECT c.id,c.title,c.channel_id AS channelId,c.updated_at AS updatedAt,
          (SELECT count(*) FROM messages m WHERE m.conversation_id=c.id) AS totalMessages
          FROM context_scope_conversations sc JOIN conversations c ON c.id=sc.conversation_id
          WHERE sc.scope_id=? ORDER BY c.updated_at DESC,c.id`)
          .all(id)
          .map(conv => {
            const convId = String(conv.id),
              convChannel = String(conv.channelId);
            const label = this.conversationLabel(convId, convChannel, String(conv.title));
            const convUsage = this.db
              .prepare(`SELECT
              sum(CASE WHEN r.active=1 AND ar.message_id IS NULL THEN 1 ELSE 0 END) AS shortCount,
              sum(CASE WHEN r.active=1 AND ar.message_id IS NOT NULL THEN 1 ELSE 0 END) AS archived,
              sum(CASE WHEN r.active=0 AND ex.reason IN ('WINDOW_EVICTED','ARCHIVE_OVER_BUDGET') THEN 1 ELSE 0 END) AS evictedCount
              FROM context_records r JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
              JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
              LEFT JOIN context_archived_records ar ON ar.message_id=r.message_id
              LEFT JOIN context_record_exits ex ON ex.message_id=r.message_id
              WHERE r.conversation_id=? AND ${ELIGIBLE_CONTEXT_RECORD}`)
              .get(convId);
            return {
              id: convId,
              title: label.title,
              rawTitle: String(conv.title),
              channelId: convChannel,
              conversationType: label.conversationType,
              shortCount: Number(convUsage?.shortCount ?? 0),
              archived: Number(convUsage?.archived ?? 0),
              evictedCount: Number(convUsage?.evictedCount ?? 0),
              totalMessages: Number(conv.totalMessages ?? 0),
            };
          });
        const primary = conversations[0];
        const botInstance =
          typeof row.instanceKey === "string" ? createHash("sha256").update("scope-bot:").update(row.instanceKey).digest("hex").slice(0, 12) : null;
        const kind =
          mode === "channel"
            ? "channel"
            : mode === "instance"
              ? "instance"
              : primary?.conversationType === "group"
                ? "group"
                : primary?.conversationType === "private"
                  ? "private"
                  : "conversation";
        const title =
          mode === "channel"
            ? this.starcoreContract(channelId).name
            : mode === "instance"
              ? botInstance
                ? `实例 · ${botInstance.slice(0, 8)}`
                : `实例 · ${id.slice(6, 14)}`
              : primary?.title ?? `上下文域 · ${id.slice(6, 14)}`;
        return {
          id,
          mode,
          kind,
          title,
          botInstance,
          channelId,
          starcoreId: String(row.starcoreId),
          capacity: config.capacity,
          triggerRatio: config.triggerRatio,
          triggerCount: config.triggerCount,
          overrides: {
            capacity: (row.capacityOverride as number | null) ?? null,
            triggerRatio: (row.triggerRatioOverride as number | null) ?? null,
            organizeThreshold: (row.thresholdOverride as number | null) ?? null,
            autoOrganize: row.autoOrganizeOverride === null ? null : !!row.autoOrganizeOverride,
          },
          shortCount: Number(usage?.shortCount ?? 0),
          archived: Number(usage?.archived ?? 0),
          evictedCount: Number(usage?.evictedCount ?? 0),
          entryCount: entries.length,
          archivedEntryCount,
          longBytes,
          longTermPaused,
          longTermPressure,
          organizeConverged,
          organizeThreshold: config.threshold,
          autoOrganize: !!config.autoOrganize,
          lastOrganizedAt: (row.lastOrganizedAt as string | null) ?? null,
          lastOrganizeBefore: (row.lastOrganizeBefore as number | null) ?? null,
          lastOrganizeAfter: (row.lastOrganizeAfter as number | null) ?? null,
          lastOrganizeOutcome: (row.lastOrganizeOutcome as string | null) ?? null,
          task: status as {
            id: string;
            kind: string;
            status: string;
            error: string | null;
            organizeOutcome: string | null;
            attempts: number;
            createdAt: string;
            finishedAt: string | null;
            beforeBytes: number | null;
            afterBytes: number | null;
          } | null,
          conversations,
        };
      });

    const scopeById = new Map(scopes.map(item => [item.id, item]));
    const channelOrder = new Set<string>();
    for (const contract of this.contracts.values()) {
      if (contract.installed || scopes.some(s => s.channelId === contract.channelId)) channelOrder.add(contract.channelId);
    }
    for (const scope of scopes) channelOrder.add(scope.channelId);
    const sortedChannelIds = [...channelOrder].sort((a, b) => channelRank(a) - channelRank(b) || a.localeCompare(b));

    const channels = sortedChannelIds.map(channelId => {
      const contract = this.starcoreContract(channelId);
      const chDefaults = resolveChannelDefaultsFromDb(this.db, channelId, this.declaredDefaults(channelId));
      const subdivided = contract.scopeStrategy !== "channel";
      const memberScopes = scopes.filter(item => item.channelId === channelId);
      const channelScope = !subdivided ? memberScopes[0] ?? null : null;
      const shortCount = memberScopes.reduce((sum, item) => sum + item.shortCount, 0);
      const archived = memberScopes.reduce((sum, item) => sum + item.archived, 0);
      const evictedCount = memberScopes.reduce((sum, item) => sum + item.evictedCount, 0);
      const capacity = subdivided
        ? memberScopes.reduce((sum, item) => sum + item.capacity, 0)
        : channelScope
          ? channelScope.capacity
          : chDefaults.effectiveDefaultCapacity;
      const triggerRatio = channelScope ? channelScope.triggerRatio : chDefaults.effectiveDefaultTriggerRatio;
      const triggerCount = channelScope ? channelScope.triggerCount : synthesisTriggerCount(capacity, triggerRatio);
      const excess = Math.max(0, shortCount - capacity);
      const entryCount = memberScopes.reduce((sum, item) => sum + item.entryCount, 0);
      const archivedEntryCount = memberScopes.reduce((sum, item) => sum + item.archivedEntryCount, 0);
      const longBytes = memberScopes.reduce((sum, item) => sum + item.longBytes, 0);
      const longTermPaused = memberScopes.some(item => item.longTermPaused);
      const longTermPressure = memberScopes.some(item => item.longTermPressure);
      const organizeConverged = memberScopes.some(item => item.organizeConverged);
      const conversations = memberScopes.flatMap(item => item.conversations);
      const processing = memberScopes.filter(item => item.task?.status === "processing").length;
      const queued = memberScopes.filter(item => item.task?.status === "pending").length;
      const failed = memberScopes.filter(item => item.task?.status === "failed").length;
      const reason = failed
        ? "FAILED"
        : processing
          ? memberScopes.some(item => item.task?.status === "processing" && item.task?.kind === "organize")
            ? "ORGANIZING"
            : "SYNTHESIZING"
          : queued
            ? "QUEUED"
            : !settings.modelId && shortCount >= triggerCount && capacity > 0
              ? "MODEL_NOT_CONFIGURED"
              : !configured && shortCount >= triggerCount && capacity > 0
                ? "PROVIDER_UNAVAILABLE"
                : null;
      return {
        channelId,
        starcoreId: contract.starcoreId,
        name: contract.name,
        scopeStrategy: contract.scopeStrategy,
        subdivided,
        defaultScopeId: channelScope?.id ?? null,
        shortCount,
        archived,
        evictedCount,
        capacity,
        triggerRatio,
        triggerCount,
        excess,
        entryCount,
        archivedEntryCount,
        longBytes,
        longTermPaused,
        longTermPressure,
        organizeConverged,
        scopeCount: subdivided ? memberScopes.length : memberScopes.length ? 1 : 0,
        conversationCount: conversations.length,
        processing,
        queued,
        failed,
        reason,
        organizeThreshold: channelScope ? channelScope.organizeThreshold : chDefaults.effectiveDefaultOrganizeThreshold,
        autoOrganize: channelScope ? channelScope.autoOrganize : settings.autoOrganize,
        overrides: channelScope ? channelScope.overrides : { capacity: null, triggerRatio: null, organizeThreshold: null, autoOrganize: null },
        lastOrganizedAt: channelScope?.lastOrganizedAt ?? null,
        lastOrganizeBefore: channelScope?.lastOrganizeBefore ?? null,
        lastOrganizeAfter: channelScope?.lastOrganizeAfter ?? null,
        lastOrganizeOutcome: channelScope?.lastOrganizeOutcome ?? null,
        task: channelScope?.task ?? null,
        conversations,
        scopes: subdivided ? memberScopes : [],
      };
    });

    const configurableChannelIds = new Set<string>([...this.contracts.keys(), ...sortedChannelIds]);
    const channelSettings = [...configurableChannelIds]
      .sort((a, b) => channelRank(a) - channelRank(b) || a.localeCompare(b))
      .filter(channelId => this.starcoreContract(channelId).scopeStrategy === "channel")
      .map(channelId => {
        const contract = this.starcoreContract(channelId);
        const chDefaults = resolveChannelDefaultsFromDb(this.db, channelId, this.declaredDefaults(channelId));
        const channelScope = scopes.find(item => item.channelId === channelId && item.mode === "channel");
        return {
          channelId,
          starcoreId: contract.starcoreId,
          name: contract.name,
          defaultCapacity: chDefaults.effectiveDefaultCapacity,
          defaultTriggerRatio: chDefaults.effectiveDefaultTriggerRatio,
          defaultOrganizeThreshold: chDefaults.effectiveDefaultOrganizeThreshold,
          starcoreDefaults: {
            capacity: chDefaults.starcoreCapacity,
            triggerRatio: chDefaults.starcoreTriggerRatio,
            organizeThreshold: chDefaults.starcoreOrganizeThreshold,
          },
          capacityOverride: channelScope?.overrides.capacity ?? null,
          triggerRatioOverride: channelScope?.overrides.triggerRatio ?? null,
          organizeThresholdOverride: channelScope?.overrides.organizeThreshold ?? null,
          autoOrganizeOverride: channelScope?.overrides.autoOrganize ?? null,
        };
      });

    const service =
      this.db.prepare("SELECT state,category,retry_at AS retryAt FROM context_library_service WHERE id=1").get() ??
      (!settings.modelId || !this.compress || !this.providerReady()
        ? { state: "not_configured", category: "MODEL_NOT_CONFIGURED", retryAt: null }
        : { state: "ready", category: null, retryAt: null });

    const jobs = this.db
      .prepare(`SELECT id,scope_id AS scopeId,kind,status,attempts,error,organize_outcome AS organizeOutcome,
        created_at AS createdAt,finished_at AS finishedAt,snapshot,
        input_bytes AS inputBytes,output_bytes AS outputBytes,before_bytes AS beforeBytes,after_bytes AS afterBytes,
        json_extract(snapshot,'$.conversationId') AS conversationId,
        json_array_length(snapshot,'$.records') AS recordCount,
        json_array_length(snapshot,'$.entries') AS entryCount
        FROM context_library_jobs ORDER BY rowid DESC LIMIT 200`)
      .all()
      .map(job => this.formatJobView(job, scopeById, 20));

    return { settings, channelSettings, configured, service, channels, scopes, jobs };
  }

  entries(scopeId: string) {
    const scopeRow = this.db.prepare("SELECT channel_id AS channelId,mode,instance_key AS instanceKey FROM context_scopes WHERE id=?").get(scopeId);
    if (!scopeRow) throw new Error("NOT_FOUND");
    const channelId = String(scopeRow.channelId);
    const convTitles = new Map<string, string>();
    for (const row of this.db
      .prepare("SELECT c.id,c.title FROM context_scope_conversations sc JOIN conversations c ON c.id=sc.conversation_id WHERE sc.scope_id=?")
      .all(scopeId)) {
      convTitles.set(String(row.id), this.conversationLabel(String(row.id), channelId, String(row.title)).title);
    }
    return this.db
      .prepare("SELECT conversation_id AS id FROM context_scope_conversations WHERE scope_id=? ORDER BY conversation_id")
      .all(scopeId)
      .flatMap(row => readLibraryEntries(this.db, scopeId, String(row.id)))
      .map(entry => ({
        ...entry,
        channelId,
        conversationTitle: convTitles.get(entry.conversationId) ?? "会话",
        content: entry.content.replace(/\[\[person:([^\]\[]+)\]\]/g, (match, ref: string) =>
          Object.hasOwn(entry.persons, ref) ? entry.persons[ref]! : match,
        ),
      }));
  }

  archivedEntries(scopeId: string) {
    const scopeRow = this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
    if (!scopeRow) throw new Error("NOT_FOUND");
    const channelId = String(scopeRow.channelId);
    return this.db
      .prepare(`SELECT e.id,e.scope_id AS scopeId,e.conversation_id AS conversationId,e.version,e.status,e.updated_at AS updatedAt,c.title
      FROM context_library_entries e JOIN conversations c ON c.id=e.conversation_id
      WHERE e.scope_id=? AND e.status<>'active' ORDER BY e.updated_at DESC,e.id`)
      .all(scopeId)
      .map(row => ({
        id: String(row.id),
        scopeId: String(row.scopeId),
        conversationId: String(row.conversationId),
        conversationTitle: this.conversationLabel(String(row.conversationId), channelId, String(row.title)).title,
        version: Number(row.version),
        status: String(row.status),
        updatedAt: String(row.updatedAt),
      }));
  }

  channelEntries(channelId: string) {
    const scopeRows = this.db.prepare("SELECT id FROM context_scopes WHERE channel_id=? ORDER BY id").all(channelId);
    return {
      entries: scopeRows.flatMap(row => this.entries(String(row.id))),
      archived: scopeRows.flatMap(row => this.archivedEntries(String(row.id))),
    };
  }

  conversationRecords(conversationId: string) {
    if (!this.access.authorizedSources(conversationId).some(source => source.id === conversationId)) throw new Error("NOT_FOUND");
    const conv = this.db.prepare("SELECT id,title,channel_id AS channelId,starcore_id AS starcoreId FROM conversations WHERE id=?").get(conversationId);
    if (!conv) throw new Error("NOT_FOUND");
    const channelId = String(conv.channelId),
      starcoreId = String(conv.starcoreId);
    const label = this.conversationLabel(conversationId, channelId, String(conv.title));
    const secrets = this.conversationSecrets(conversationId);
    const scopeId = this.access.scopeForConversation(conversationId);
    const rows = this.db
      .prepare(`SELECT m.id,m.sequence,m.role,m.status,m.content,m.created_at AS createdAt,
      p.sender_key AS senderKey,p.identity_id AS identityId,i.person_id AS personId,p.conversation_type AS conversationType,
      r.active AS recordActive,ex.reason AS exitReason,ex.exited_at AS exitedAt,
      ar.archived_at AS archivedAt,ar.reason AS archiveReason,
      CASE WHEN r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD} THEN 1 ELSE 0 END AS eligibleActive,
      (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
      (SELECT coalesce(pe.manual_name,mem.display_name,ident.display_name,pe.display_name) FROM identities ident
        LEFT JOIN people pe ON pe.id=ident.person_id
        LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
        LEFT JOIN spaces s ON s.id=ident.scope_space_id
        WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
          ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
            OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName,
      (SELECT jr.outcome FROM context_library_job_records jr WHERE jr.message_id=m.id ORDER BY jr.rowid DESC LIMIT 1) AS synthesisOutcome
      FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
      LEFT JOIN identities i ON i.id=p.identity_id
      LEFT JOIN context_records r ON r.message_id=m.id AND r.conversation_id=m.conversation_id
      LEFT JOIN context_record_exits ex ON ex.message_id=m.id
      LEFT JOIN context_archived_records ar ON ar.message_id=m.id
      WHERE m.conversation_id=? ORDER BY m.sequence ASC`)
      .all(conversationId);
    const linkedStmt = this.db.prepare(`SELECT DISTINCT e.id,e.version,e.status,e.scope_id AS scopeId
      FROM context_library_sources s JOIN context_library_entries e ON e.id=s.entry_id AND e.version=s.version
      WHERE s.message_id=? AND e.conversation_id=? ORDER BY e.updated_at DESC,e.id`);
    return rows.map(row => {
      const id = String(row.id);
      const eligibleActive = Number(row.eligibleActive) === 1;
      const archived = eligibleActive && row.archivedAt !== null;
      const activeShortTerm = eligibleActive && row.archivedAt === null;
      const recordState = activeShortTerm ? ("short_term" as const) : archived ? ("archived" as const) : ("history" as const);
      const observedName = typeof row.observedName === "string" ? redactContextText(row.observedName, secrets) : null;
      const currentName = typeof row.currentName === "string" ? redactContextText(row.currentName, secrets) : null;
      const linkedEntries = linkedStmt.all(id, conversationId).map(link => {
        const entryId = String(link.id),
          ver = Number(link.version),
          entryScope = String(link.scopeId ?? scopeId ?? "");
        const safe = entryScope ? readLibraryVersion(this.db, entryScope, conversationId, entryId, ver) : undefined;
        const text = safe
          ? safe.content.replace(/\[\[person:([^\]\[]+)\]\]/g, (m, ref: string) => (Object.hasOwn(safe.persons, ref) ? safe.persons[ref]! : m))
          : null;
        return { id: entryId, version: ver, status: String(link.status), content: text };
      });
      return {
        id,
        sequence: Number(row.sequence),
        conversationId,
        conversationTitle: label.title,
        channelId,
        starcoreId,
        conversationType: typeof row.conversationType === "string" ? row.conversationType : label.conversationType,
        role: String(row.role),
        status: String(row.status),
        content: redactContextText(String(row.content), secrets),
        createdAt: String(row.createdAt),
        sender: typeof row.senderKey === "string" ? contextAlias(conversationId, row.senderKey) : null,
        personId: typeof row.personId === "string" ? row.personId : null,
        identityId: typeof row.identityId === "string" ? row.identityId : null,
        name: observedName ?? currentName ?? null,
        nameSource: observedName ? ("observed" as const) : currentName ? ("current" as const) : null,
        activeShortTerm,
        archived,
        recordState,
        exitReason: typeof row.exitReason === "string" ? row.exitReason : null,
        exitedAt: typeof row.exitedAt === "string" ? row.exitedAt : null,
        synthesisOutcome: typeof row.synthesisOutcome === "string" ? (row.synthesisOutcome as "retained" | "omitted") : null,
        linkedEntries,
      };
    });
  }

  entryHistory(entryId: string) {
    const entry = this.db.prepare("SELECT scope_id AS scopeId,conversation_id AS conversationId,status FROM context_library_entries WHERE id=?").get(entryId);
    if (!entry) throw new Error("NOT_FOUND");
    const scopeId = String(entry.scopeId),
      conversationId = String(entry.conversationId);
    const versions = this.db
      .prepare(`SELECT version,status,job_id AS jobId,created_at AS createdAt FROM context_library_versions
      WHERE entry_id=? ORDER BY version DESC`)
      .all(entryId);
    return versions.map(version => {
      const safe = readLibraryVersion(this.db, scopeId, conversationId, entryId, Number(version.version));
      const content = safe
        ? safe.content.replace(/\[\[person:([^\]\[]+)\]\]/g, (match, ref: string) => (Object.hasOwn(safe.persons, ref) ? safe.persons[ref]! : match))
        : null;
      return { ...version, content, persons: safe?.persons ?? {}, sourceAvailable: !!safe };
    });
  }

  entrySources(entryId: string, version?: number) {
    const entry = this.db.prepare("SELECT conversation_id AS conversationId,version FROM context_library_entries WHERE id=?").get(entryId);
    if (!entry) throw new Error("NOT_FOUND");
    const conversationId = String(entry.conversationId),
      requested = version ?? Number(entry.version);
    if (
      !Number.isSafeInteger(requested) ||
      requested < 1 ||
      !this.db.prepare("SELECT 1 FROM context_library_versions WHERE entry_id=? AND version=?").get(entryId, requested)
    ) {
      throw new Error("NOT_FOUND");
    }
    const secrets = this.conversationSecrets(conversationId);
    return this.db
      .prepare(`SELECT m.id,m.sequence,m.role,m.status,m.content,m.created_at AS createdAt,p.sender_key AS senderKey,
      (SELECT name FROM context_message_names WHERE message_id=m.id) AS observedName,
      (SELECT coalesce(pe.manual_name,mem.display_name,ident.display_name,pe.display_name) FROM identities ident
        LEFT JOIN people pe ON pe.id=ident.person_id
        LEFT JOIN memberships mem ON mem.identity_id=ident.id AND mem.space_id=ident.scope_space_id
        LEFT JOIN spaces s ON s.id=ident.scope_space_id
        WHERE ident.provider_id='qq' AND ident.account_id=p.account_key AND ident.external_id=p.sender_key AND
          ((p.conversation_type='group' AND ident.identity_type='qq_group_member' AND ident.scope_kind='space' AND s.space_type='group' AND s.external_id=p.space_key)
            OR (p.conversation_type='private' AND ident.identity_type='qq_c2c_user' AND ident.scope_kind='account')) LIMIT 1) AS currentName
      FROM context_library_sources s JOIN messages m ON m.id=s.message_id JOIN message_provenance p ON p.message_id=m.id
      WHERE s.entry_id=? AND s.version=? AND m.conversation_id=? ORDER BY m.sequence`)
      .all(entryId, requested, conversationId)
      .map(row => {
        const rawName = typeof row.observedName === "string" ? row.observedName : typeof row.currentName === "string" ? row.currentName : null;
        return {
          id: row.id,
          sequence: row.sequence,
          role: row.role,
          status: row.status,
          createdAt: row.createdAt,
          name: rawName ? redactContextText(rawName, secrets) : null,
          sender: typeof row.senderKey === "string" ? contextAlias(conversationId, row.senderKey) : null,
          content: redactContextText(String(row.content), secrets),
        };
      });
  }

  private scopeMaxOrdinal(scopeId: string): number {
    return Number(
      this.db
        .prepare(`SELECT coalesce(max(r.ordinal),0) AS m FROM context_records r
        JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}`)
        .get(scopeId)?.m ?? 0,
    );
  }

  private conversationMaxOrdinal(conversationId: string): number {
    return Number(
      this.db
        .prepare(`SELECT coalesce(max(r.ordinal),0) AS m FROM context_records r
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
        WHERE r.conversation_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}`)
        .get(conversationId)?.m ?? 0,
    );
  }

  private hasMoreOrganizeWork(scopeId: string, state: TaskCycleState, currentBytes: number): boolean {
    const scope = this.scope(scopeId);
    const scopeEntries = this.scopeEntries(scopeId);
    const eligible = new Set(scopeEntries.map(entry => entry.conversationId));
    const candidates = this.db
      .prepare(`SELECT conversation_id AS conversationId, organize_requested AS requested,
        library_revision AS revision, last_organized_revision AS lastRevision, organize_retry_at AS retryAt
        FROM context_scope_conversations WHERE scope_id=? ORDER BY organize_requested DESC, conversation_id`)
      .all(scopeId);
    return candidates.some(row => {
      const cid = String(row.conversationId);
      if (!eligible.has(cid)) return false;
      const fail = state.conversationFailures?.[cid];
      if (fail && fail.failures >= 3 && Number(row.revision) <= fail.maxOrdinal) return false;
      return (
        Number(row.requested) === 1 ||
        (!state.manual && !!scope.autoOrganize && currentBytes >= scope.threshold && row.lastRevision !== row.revision && (row.retryAt === null || Number(row.retryAt) <= Date.now()))
      );
    });
  }

  private selectSynthesisCandidate(
    scopeId: string,
    state: TaskCycleState,
  ): { conversationId: string; records: LibraryXmlRecord[]; maxOrdinal: number } | null {
    const scope = this.scope(scopeId);
    const settings = this.settings();
    const effectiveMinRecords = Math.max(1, Math.min(settings.planning.minRecords, scope.triggerCount));
    const convRows = this.db
      .prepare(`SELECT r.conversation_id AS conversationId, min(r.ordinal) AS firstOrdinal, max(r.ordinal) AS maxOrdinal
        FROM context_records r
        JOIN context_scope_conversations sc ON sc.conversation_id=r.conversation_id
        JOIN messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
        JOIN conversations c ON c.id=m.conversation_id
        JOIN message_provenance p ON p.message_id=m.id
        WHERE sc.scope_id=? AND r.active=1 AND ${ELIGIBLE_CONTEXT_RECORD}
        GROUP BY r.conversation_id
        ORDER BY firstOrdinal ASC`)
      .all(scopeId);

    const reader = new ContextLibraryAccess(this.db, cid => this.declaredDefaults(cid));
    const ranked: {
      conversationId: string;
      records: LibraryXmlRecord[];
      maxOrdinal: number;
      tier: number;
      firstOrdinal: number;
    }[] = [];

    for (const row of convRows) {
      const convId = String(row.conversationId);
      const maxOrdinal = Number(row.maxOrdinal ?? 0);
      const firstOrdinal = Number(row.firstOrdinal ?? 0);
      const failure = state.conversationFailures?.[convId];
      if (failure && failure.failures >= 3 && maxOrdinal <= failure.maxOrdinal) continue;

      const available = reader.records(convId);
      const segment = selectConversationSegment(available, settings.planning, scope.triggerCount);
      if (!segment.length) continue;

      const segmentBytes = segment.reduce((sum, item) => sum + Buffer.byteLength(item.content, "utf8"), 0);
      const fullBatch = segment.length >= effectiveMinRecords && segmentBytes >= settings.planning.minBytes;
      const groupname = reader.groupName(convId);
      const xmlRecords = segment.map(record => {
        const data = sharedContextRecord(record);
        return { ...data, id: record.id, channelId: record.channelId, conversationId: convId, groupname } as LibraryXmlRecord;
      });
      ranked.push({ conversationId: convId, records: xmlRecords, maxOrdinal, tier: fullBatch ? 0 : 1, firstOrdinal });
    }

    if (!ranked.length) return null;
    ranked.sort((a, b) => a.tier - b.tier || a.firstOrdinal - b.firstOrdinal);
    const chosen = ranked[0]!;
    return { conversationId: chosen.conversationId, records: chosen.records, maxOrdinal: chosen.maxOrdinal };
  }

  private ensureScopeTasks(scopeId: string): void {
    const scopeRow = this.db.prepare("SELECT channel_id AS channelId FROM context_scopes WHERE id=?").get(scopeId);
    if (!scopeRow) return;
    const channelId = String(scopeRow.channelId);
    const inMemory = this.declaredDefaults(channelId);
    const policy = resolveScopePolicyFromDb(this.db, scopeId, inMemory);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      syncScopeSynthesisCycle(this.db, scopeId, inMemory);
      const svcRow = this.db.prepare("SELECT retry_at AS retryAt FROM context_library_service WHERE id=1").get();
      const serviceBlocked = Boolean(svcRow && (svcRow.retryAt === null || Number(svcRow.retryAt) > Date.now()));
      const hasFailedSynth = Boolean(
        this.db
          .prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND kind='synthesize' AND (status='failed' OR (status='pending' AND attempts>0)) LIMIT 1")
          .get(scopeId),
      );
      if (
        !policy.modelId ||
        !this.compress ||
        !this.providerReady() ||
        serviceBlocked ||
        hasFailedSynth ||
        !scopeHasEligibleSynthesisBatch(this.db, scopeId, policy)
      ) {
        enforceScopeRollingWindow(this.db, scopeId, policy.capacity);
      }
      if (policy.modelId && policy.autoOrganize) {
        const openAny = this.db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing','failed') LIMIT 1").get(scopeId);
        if (!openAny) {
          const scopeEntries = this.scopeEntries(scopeId);
          const totalBytes = this.measureXmlBytes(scopeEntries);
          if (totalBytes >= policy.organizeThreshold) {
            const eligible = new Set(scopeEntries.map(e => e.conversationId));
            const candidate = this.db
              .prepare(`SELECT conversation_id AS conversationId, library_revision AS revision, last_organized_revision AS lastRevision, organize_retry_at AS retryAt
                FROM context_scope_conversations WHERE scope_id=? ORDER BY conversation_id`)
              .all(scopeId)
              .find(
                r =>
                  eligible.has(String(r.conversationId)) &&
                  r.lastRevision !== r.revision &&
                  (r.retryAt === null || Number(r.retryAt) <= Date.now()),
              );
            if (candidate) {
              const scopeRev = Number(this.db.prepare("SELECT revision FROM context_scopes WHERE id=?").get(scopeId)?.revision ?? 0);
              const initState: TaskCycleState = {
                kind: "organize",
                manual: false,
                cycleBeforeBytes: totalBytes,
                records: [],
                entries: [],
                scopeRevision: scopeRev,
                conversations: [],
                completedBatches: 0,
                conversationFailures: {},
              };
              this.db
                .prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at,before_bytes) VALUES(?,?,'organize','pending',?,0,?,?)")
                .run(randomUUID(), scopeId, JSON.stringify(initState), new Date().toISOString(), totalBytes);
            }
          }
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  startOrganize(scopeId: string): string | null {
    this.db.exec("BEGIN IMMEDIATE");
    let id: string | null = null;
    try {
      const scope = this.scope(scopeId);
      if (this.db.prepare("SELECT 1 FROM context_library_jobs WHERE scope_id=? AND status IN ('pending','processing','failed')").get(scopeId)) {
        this.db.exec("COMMIT");
        return null;
      }
      if (this.db.prepare("SELECT 1 FROM context_scope_conversations WHERE scope_id=? AND organize_requested=1").get(scopeId)) {
        this.db.exec("COMMIT");
        return null;
      }
      const scopeEntries = this.scopeEntries(scopeId);
      if (!scopeEntries.length) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db
        .prepare(`UPDATE context_scope_conversations SET organize_requested=1 WHERE scope_id=? AND EXISTS(
        SELECT 1 FROM context_library_entries e WHERE e.scope_id=context_scope_conversations.scope_id
          AND e.conversation_id=context_scope_conversations.conversation_id AND e.status='active')`)
        .run(scopeId);
      const totalBytes = this.measureXmlBytes(scopeEntries);
      const initState: TaskCycleState = {
        kind: "organize",
        manual: true,
        cycleBeforeBytes: totalBytes,
        records: [],
        entries: [],
        scopeRevision: scope.revision,
        conversations: [],
        completedBatches: 0,
        conversationFailures: {},
      };
      id = randomUUID();
      this.db
        .prepare("INSERT INTO context_library_jobs(id,scope_id,kind,status,snapshot,attempts,created_at,before_bytes) VALUES(?,?,'organize','pending',?,0,?,?)")
        .run(id, scopeId, JSON.stringify(initState), new Date().toISOString(), totalBytes);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.wake();
    return id;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    const now = new Date().toISOString();
    this.db.prepare("UPDATE context_library_attempts SET status='failed',error='INTERRUPTED',finished_at=? WHERE status='processing'").run(now);
    this.db.prepare("UPDATE context_library_jobs SET status='pending',error='INTERRUPTED' WHERE status='processing'").run();
    this.wake();
  }

  stop(): void {
    const wasActive = this.active;
    this.active = false;
    clearTimeout(this.timer);
    if (wasActive) {
      // Persist interruption while the database is still open; start() also recovers if locked at shutdown.
      try {
        const now = new Date().toISOString();
        this.db.prepare("UPDATE context_library_attempts SET status='failed',error='INTERRUPTED',finished_at=? WHERE status='processing'").run(now);
        this.db.prepare("UPDATE context_library_jobs SET status='pending',error='INTERRUPTED' WHERE status='processing'").run();
      } catch {}
    }
    this.controller?.abort();
  }

  wake(delay = 0): void {
    if (!this.active || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.process(), delay);
    this.timer.unref();
  }

  private prepareNextAttempt(jobId: string):
    | { action: "none" }
    | { action: "settled" }
    | { action: "continue_immediately" }
    | {
        action: "dispatch";
        scopeId: string;
        kind: "synthesize" | "organize";
        attemptId: string;
        attemptSnapshot: LibraryAttemptSnapshot;
        xml: string;
        prompt: string;
        currentScopeBytes: number;
        cycleBeforeBytes: number;
        conversationId: string;
        conversationOrdinalKey: number;
      } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const job = this.db
        .prepare("SELECT id, scope_id AS scopeId, kind, status, snapshot, attempts FROM context_library_jobs WHERE id=? AND status='pending'")
        .get(jobId);
      if (!job) {
        this.db.exec("COMMIT");
        return { action: "none" };
      }
      const scopeId = String(job.scopeId);
      const kind = String(job.kind) === "organize" ? ("organize" as const) : ("synthesize" as const);
      const scope = this.scope(scopeId);
      const settings = this.settings();
      const scopeEntries = this.scopeEntries(scopeId);
      const currentScopeBytes = this.measureXmlBytes(scopeEntries);
      const state = parseTaskState(String(job.snapshot), kind);
      state.cycleBeforeBytes ??= currentScopeBytes;
      const now = new Date().toISOString();

      let conversationId: string | undefined;
      let records: LibraryXmlRecord[] = [];
      let organizeCursor: string | undefined;
      let conversationOrdinalKey = 0;

      if (kind === "synthesize") {
        const failures = { ...(state.conversationFailures ?? {}) };
        for (const [cid, info] of Object.entries(failures)) {
          const curMax = this.conversationMaxOrdinal(cid);
          if (curMax > info.maxOrdinal || curMax === 0) delete failures[cid];
        }
        state.conversationFailures = failures;

        const candidate = this.selectSynthesisCandidate(scopeId, state);
        if (!candidate) {
          const remainingFailures = Object.values(failures);
          if (remainingFailures.length > 0) {
            const err = remainingFailures.at(-1)!.error;
            this.db
              .prepare("UPDATE context_library_jobs SET status='failed', error=?, finished_at=?, snapshot=?, before_bytes=?, after_bytes=? WHERE id=?")
              .run(err, now, JSON.stringify(state), state.cycleBeforeBytes, currentScopeBytes, jobId);
          } else {
            this.db
              .prepare("UPDATE context_library_jobs SET status='done', error=NULL, finished_at=?, snapshot=?, before_bytes=?, after_bytes=? WHERE id=?")
              .run(now, JSON.stringify(state), state.cycleBeforeBytes, currentScopeBytes, jobId);
          }
          this.db.exec("COMMIT");
          return { action: "settled" };
        }
        conversationId = candidate.conversationId;
        records = candidate.records;
        conversationOrdinalKey = candidate.maxOrdinal;
      } else {
        const eligible = new Set(scopeEntries.map(e => e.conversationId));
        const candidates = this.db
          .prepare(`SELECT conversation_id AS conversationId, organize_requested AS requested,
            library_revision AS revision, last_organized_revision AS lastRevision, organize_retry_at AS retryAt,
            organize_cursor AS cursor, organize_batch_revision AS batchRevision
            FROM context_scope_conversations WHERE scope_id=? ORDER BY organize_requested DESC, conversation_id`)
          .all(scopeId);
        const failures = { ...(state.conversationFailures ?? {}) };
        for (const row of candidates) {
          const cid = String(row.conversationId);
          const fail = failures[cid];
          if (fail && Number(row.revision) > fail.maxOrdinal) delete failures[cid];
        }
        state.conversationFailures = failures;

        const picked = candidates.find(row => {
          const cid = String(row.conversationId);
          if (!eligible.has(cid)) return false;
          const fail = failures[cid];
          if (fail && fail.failures >= 3 && Number(row.revision) <= fail.maxOrdinal) return false;
          return (
            Number(row.requested) === 1 ||
            (!state.manual &&
              !!scope.autoOrganize &&
              currentScopeBytes >= scope.threshold &&
              row.lastRevision !== row.revision &&
              (row.retryAt === null || Number(row.retryAt) <= Date.now()))
          );
        });
        if (!picked) {
          const remainingFailures = Object.values(failures);
          if (remainingFailures.length > 0) {
            const err = remainingFailures.at(-1)!.error;
            this.db
              .prepare("UPDATE context_library_jobs SET status='failed', error=?, finished_at=?, snapshot=?, before_bytes=?, after_bytes=? WHERE id=?")
              .run(err, now, JSON.stringify(state), state.cycleBeforeBytes, currentScopeBytes, jobId);
          } else {
            const finalOutcome =
              currentScopeBytes < state.cycleBeforeBytes ? "improved" : state.hadNegativeRejected ? "negative_rejected" : "no_gain";
            this.db
              .prepare(`UPDATE context_scopes SET last_organized_at=?, last_organized_revision=revision,
                organize_retry_at=?, last_organize_before=?, last_organize_after=?, last_organize_outcome=? WHERE id=?`)
              .run(now, Date.now() + 60000, state.cycleBeforeBytes, currentScopeBytes, finalOutcome, scopeId);
            this.db
              .prepare(
                "UPDATE context_library_jobs SET status='done', error=NULL, finished_at=?, snapshot=?, before_bytes=?, after_bytes=?, organize_outcome=? WHERE id=?",
              )
              .run(now, JSON.stringify(state), state.cycleBeforeBytes, currentScopeBytes, finalOutcome, jobId);
          }
          this.db.exec("COMMIT");
          return { action: "settled" };
        }
        conversationId = String(picked.conversationId);
        conversationOrdinalKey = Number(picked.revision ?? 0);
        if (typeof picked.cursor === "string" && picked.batchRevision === picked.revision) {
          organizeCursor = picked.cursor;
        }
      }

      const allEntries = scopeEntries
        .filter(entry => entry.conversationId === conversationId && (!organizeCursor || entry.id > organizeCursor))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      if (kind === "organize" && !allEntries.length) {
        this.db
          .prepare(`UPDATE context_scope_conversations SET last_organized_revision=library_revision, organize_requested=0,
            organize_cursor=NULL, organize_batch_revision=NULL WHERE scope_id=? AND conversation_id=?`)
          .run(scopeId, conversationId!);
        this.db.exec("COMMIT");
        return { action: "continue_immediately" };
      }

      const budget = Math.min(200000, Math.max(4096, settings.planning.maxInputBytes));
      const prompt = kind === "organize" ? organizationPrompt(settings.organizePrompt) : synthesisPrompt(settings.synthesisPrompt);
      const fits = (xml: string) =>
        Buffer.byteLength(xml) <= budget &&
        Buffer.byteLength(
          JSON.stringify({
            model: settings.modelId,
            messages: [
              { role: "system", content: prompt },
              { role: "user", content: xml },
            ],
            stream: settings.stream,
            max_tokens: 2048,
          }),
        ) <= 256000;

      let selected: LibraryXmlEntry[] = [];
      if (kind === "synthesize") {
        // Never silently drop active long-term episodes during synthesis; shrink short-term batch first.
        while (records.length > 1 && !fits(serializeLibraryXml(records, allEntries, true))) {
          records.pop();
        }
        selected = allEntries;
      } else {
        for (const entry of allEntries) {
          if (fits(serializeLibraryXml([], [...selected, entry], true))) selected.push(entry);
          else break;
        }
        if (!selected.length && allEntries.length) selected.push(allEntries[0]!);
      }

      const xml = serializeLibraryXml(records, selected, true);
      const inputBytes = Buffer.byteLength(xml);
      const recordsSnapshot = records.map(row => captureLibraryRecord(this.db, scopeId, row.id, conversationId!));
      const byId = new Map(readLibraryEntries(this.db, scopeId, conversationId!).map(entry => [entry.id, entry]));
      const entriesSnapshot = selected.map(entry => {
        const source = byId.get(entry.id)!;
        return { id: entry.id, conversationId: conversationId!, version: entry.version, personRefs: source.personRefs };
      });
      const organizeNextCursor = kind === "organize" && selected.length < allEntries.length ? selected.at(-1)?.id : undefined;

      const attemptSnapshot: LibraryAttemptSnapshot = {
        kind,
        records: recordsSnapshot,
        entries: entriesSnapshot,
        scopeRevision: scope.revision,
        conversationId,
        organizeNextCursor,
      };
      const nextAttemptNo = Number(job.attempts ?? 0) + 1;
      const attemptId = randomUUID();

      state.conversationId = conversationId;
      state.conversations = [...new Set([...(state.conversations ?? []), conversationId!])];
      state.records = recordsSnapshot;
      state.entries = entriesSnapshot;
      state.scopeRevision = scope.revision;
      state.organizeNextCursor = organizeNextCursor;
      state.lastAttemptMaxOrdinal = this.scopeMaxOrdinal(scopeId);
      state.retryAfter = undefined;

      const convSecrets = this.conversationSecrets(conversationId!);
      const safeModel = sanitizeModelLabel(settings.modelId, convSecrets);
      const safePrompt = sanitizeDiagnosticPayload(prompt, convSecrets, MAX_DIAGNOSTIC_PROMPT_BYTES).text;
      const safeXml = sanitizeDiagnosticPayload(xml, convSecrets, MAX_DIAGNOSTIC_XML_BYTES).text;

      if (!fits(xml)) {
        // Explicit bounded diagnostic when even a minimal batch + authorized long-term entries exceed budget.
        this.db
          .prepare(`INSERT INTO context_library_attempts(id,job_id,attempt_number,conversation_id,model_id,status,snapshot,record_count,entry_count,input_bytes,before_bytes,prompt_text,input_xml,error,started_at,finished_at)
            VALUES(?,?,?,?,?,'failed',?,?,?,?,?,?,?,'CONTEXT_INPUT_TOO_LARGE',?,?)`)
          .run(
            attemptId,
            jobId,
            nextAttemptNo,
            conversationId!,
            safeModel,
            JSON.stringify(attemptSnapshot),
            recordsSnapshot.length,
            entriesSnapshot.length,
            inputBytes,
            currentScopeBytes,
            safePrompt,
            safeXml,
            now,
            now,
          );
        state.conversationFailures = {
          ...(state.conversationFailures ?? {}),
          [conversationId!]: { failures: 3, maxOrdinal: conversationOrdinalKey, error: "CONTEXT_INPUT_TOO_LARGE" },
        };
        const hasOther =
          kind === "synthesize"
            ? this.selectSynthesisCandidate(scopeId, state) !== null
            : this.hasMoreOrganizeWork(scopeId, state, currentScopeBytes);
        if (hasOther) {
          this.db
            .prepare("UPDATE context_library_jobs SET status='pending', attempts=?, error='CONTEXT_INPUT_TOO_LARGE', input_bytes=?, snapshot=? WHERE id=?")
            .run(nextAttemptNo, inputBytes, JSON.stringify(state), jobId);
          this.db.exec("COMMIT");
          return { action: "continue_immediately" };
        }
        this.db
          .prepare("UPDATE context_library_jobs SET status='failed', attempts=?, error='CONTEXT_INPUT_TOO_LARGE', finished_at=?, input_bytes=?, snapshot=? WHERE id=?")
          .run(nextAttemptNo, now, inputBytes, JSON.stringify(state), jobId);
        this.db.exec("COMMIT");
        return { action: "settled" };
      }

      this.db
        .prepare(`INSERT INTO context_library_attempts(id,job_id,attempt_number,conversation_id,model_id,status,snapshot,record_count,entry_count,input_bytes,before_bytes,prompt_text,input_xml,started_at)
          VALUES(?,?,?,?,?,'processing',?,?,?,?,?,?,?,?)`)
        .run(
          attemptId,
          jobId,
          nextAttemptNo,
          conversationId!,
          safeModel,
          JSON.stringify(attemptSnapshot),
          recordsSnapshot.length,
          entriesSnapshot.length,
          inputBytes,
          currentScopeBytes,
          safePrompt,
          safeXml,
          now,
        );
      this.db
        .prepare("UPDATE context_library_jobs SET status='processing', attempts=?, error=NULL, input_bytes=?, before_bytes=?, snapshot=? WHERE id=? AND status='pending'")
        .run(nextAttemptNo, inputBytes, state.cycleBeforeBytes, JSON.stringify(state), jobId);
      this.db.exec("COMMIT");
      return {
        action: "dispatch",
        scopeId,
        kind,
        attemptId,
        attemptSnapshot,
        xml,
        prompt,
        currentScopeBytes,
        cycleBeforeBytes: state.cycleBeforeBytes,
        conversationId: conversationId!,
        conversationOrdinalKey,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async process(): Promise<void> {
    if (!this.active || this.running) return;
    this.running = true;
    let nextDelay = 1000;
    let jobId: string | undefined;
    let attemptId: string | undefined;
    let attemptConvId: string | undefined;
    let attemptOrdinalKey = 0;
    let attemptKind: "synthesize" | "organize" = "synthesize";
    let dispatchSettings: string | undefined;
    try {
      const settings = this.settings();
      for (const row of this.db.prepare("SELECT id FROM context_scopes ORDER BY id").all()) {
        this.ensureScopeTasks(String(row.id));
      }
      if (!this.compress || !settings.modelId || !this.providerReady()) {
        nextDelay = 60000;
        return;
      }
      const service = this.db.prepare("SELECT state,retry_at AS retryAt FROM context_library_service WHERE id=1").get();
      if (service && (service.retryAt === null || Number(service.retryAt) > Date.now())) {
        nextDelay = service.retryAt === null ? 60000 : Math.max(200, Math.min(60000, Number(service.retryAt) - Date.now()));
        return;
      }

      const pendingJobs = this.db
        .prepare("SELECT id, scope_id AS scopeId, kind, snapshot FROM context_library_jobs WHERE status='pending' ORDER BY CASE WHEN kind='synthesize' THEN 0 ELSE 1 END, rowid ASC")
        .all();
      if (!pendingJobs.length) {
        nextDelay = 5000;
        return;
      }

      let selectedJobId: string | undefined;
      let earliestWait = 5000;
      for (const row of pendingJobs) {
        const rowKind = String(row.kind) === "organize" ? ("organize" as const) : ("synthesize" as const);
        const st = parseTaskState(String(row.snapshot), rowKind);
        if (typeof st.retryAfter === "number" && st.retryAfter > Date.now()) {
          const scopeChanged =
            rowKind === "synthesize" &&
            typeof st.lastAttemptMaxOrdinal === "number" &&
            this.scopeMaxOrdinal(String(row.scopeId)) > st.lastAttemptMaxOrdinal;
          if (!scopeChanged) {
            earliestWait = Math.min(earliestWait, Math.max(50, st.retryAfter - Date.now()));
            continue;
          }
        }
        selectedJobId = String(row.id);
        break;
      }

      if (!selectedJobId) {
        nextDelay = earliestWait;
        return;
      }

      const prepared = this.prepareNextAttempt(selectedJobId);
      if (prepared.action === "none") {
        nextDelay = 200;
        return;
      }
      if (prepared.action === "settled" || prepared.action === "continue_immediately") {
        nextDelay = 0;
        return;
      }

      jobId = selectedJobId;
      attemptId = prepared.attemptId;
      attemptConvId = prepared.conversationId;
      attemptOrdinalKey = prepared.conversationOrdinalKey;
      attemptKind = prepared.kind;
      this.processingScopeId = prepared.scopeId;

      this.controller = new AbortController();
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(60000)]);
      dispatchSettings = JSON.stringify(settings);
      const compressCtx: {
        taskId: string;
        stream?: boolean;
        privateTexts?: string[];
        maxOutputTokens?: number;
        responseMeta?: { finishReason?: string; truncated?: boolean };
      } = {
        taskId: jobId,
        stream: settings.stream,
        privateTexts: [prepared.xml],
        maxOutputTokens: 2048,
      };
      const response = await abortable(this.compress(settings.modelId, prepared.prompt, prepared.xml, signal, compressCtx), signal);
      if (!this.active || signal.aborted) throw new Error("INTERRUPTED");

      // Persist raw model output & response metadata BEFORE JSON parsing and plan validation so diagnostics survive any failure/rollback.
      const rawText = typeof response === "string" ? response : "";
      const actualOutputBytes = typeof response === "string" ? Buffer.byteLength(response, "utf8") : 0;
      const convSecrets = attemptConvId ? this.conversationSecrets(attemptConvId) : [];
      const sanitizedOut = sanitizeDiagnosticPayload(rawText, convSecrets, MAX_DIAGNOSTIC_OUTPUT_BYTES);
      const verifiedModel = validatedCompressionModel(compressCtx);
      const rawReason = compressCtx.responseMeta?.finishReason;
      const finishReason =
        typeof rawReason === "string" && /^[\w.:/-]{1,64}$/.test(rawReason) && !convSecrets.some(s => s && rawReason.includes(s))
          ? rawReason
          : null;
      const providerTruncated =
        compressCtx.responseMeta?.truncated === true ||
        (finishReason !== null &&
          ["length", "max_tokens", "model_context_window_exceeded", "incomplete"].includes(finishReason.toLowerCase()));
      const outputTruncated = providerTruncated || detectIncompleteJsonOutput(rawText) ? 1 : 0;

      this.db
        .prepare(`UPDATE context_library_attempts
          SET model_id=coalesce(?,model_id), output_bytes=?, raw_output=?, raw_output_clipped=?, finish_reason=?, output_truncated=?
          WHERE id=?`)
        .run(verifiedModel ?? null, actualOutputBytes, sanitizedOut.text, sanitizedOut.clipped ? 1 : 0, finishReason, outputTruncated, attemptId);
      this.db.prepare("UPDATE context_library_jobs SET output_bytes=? WHERE id=?").run(actualOutputBytes, jobId);

      const parsed = parseRawContextPlanOutput(response, 24_000);

      commitContextLibraryPlan(this.db, jobId, parsed, {
        attemptId,
        attemptSnapshot: prepared.attemptSnapshot,
        beforeBytes: prepared.currentScopeBytes,
        cycleBeforeBytes: prepared.cycleBeforeBytes,
        outputBytes: actualOutputBytes,
        measure: (_db, sid) => this.measureXmlBytes(this.scopeEntries(sid)),
        resolveTaskState: (db, result) => {
          const jobRow = db.prepare("SELECT snapshot FROM context_library_jobs WHERE id=?").get(jobId!);
          const state = parseTaskState(String(jobRow?.snapshot ?? "{}"), prepared.kind);
          state.completedBatches = (state.completedBatches ?? 0) + 1;
          if (state.conversationFailures) delete state.conversationFailures[prepared.conversationId];
          if (result.organizeOutcome === "negative_rejected") state.hadNegativeRejected = true;
          if (typeof result.proposedBytes === "number") state.proposedBytes = result.proposedBytes;

          if (prepared.kind === "synthesize") {
            const policy = resolveScopePolicyFromDb(db, prepared.scopeId, this.declaredDefaults(this.scope(prepared.scopeId).channelId));
            enforceScopeRollingWindow(db, prepared.scopeId, policy.capacity);
            const activeCount = countScopeActiveRecords(db, prepared.scopeId);
            const hasMore = scopeHasEligibleSynthesisBatch(db, prepared.scopeId, policy, state.conversationFailures);
            const failedConvs = Object.values(state.conversationFailures ?? {});
            if (state.completedBatches < MAX_CYCLE_BATCHES && hasMore && (activeCount >= policy.triggerCount || failedConvs.length > 0)) {
              return { status: "pending", snapshot: JSON.stringify(state) };
            }
            if (failedConvs.length > 0) {
              return { status: "failed", snapshot: JSON.stringify(state), error: failedConvs.at(-1)!.error };
            }
            return { status: "done", snapshot: JSON.stringify(state) };
          }

          const afterB = result.afterBytes ?? 0;
          const failedConvs = Object.values(state.conversationFailures ?? {});
          if (state.completedBatches < MAX_CYCLE_BATCHES && this.hasMoreOrganizeWork(prepared.scopeId, state, afterB)) {
            return { status: "pending", snapshot: JSON.stringify(state) };
          }
          if (failedConvs.length > 0) {
            return { status: "failed", snapshot: JSON.stringify(state), error: failedConvs.at(-1)!.error };
          }
          const finalOutcome =
            afterB < prepared.cycleBeforeBytes ? "improved" : state.hadNegativeRejected ? "negative_rejected" : "no_gain";
          return { status: "done", snapshot: JSON.stringify(state), organizeOutcome: finalOutcome };
        },
      });
      this.db.prepare("DELETE FROM context_library_service WHERE id=1").run();
      nextDelay = 0;
    } catch (error) {
      if (!this.active) return;
      if (jobId) {
        const now = new Date().toISOString();
        if (dispatchSettings !== undefined && dispatchSettings !== JSON.stringify(this.settings())) {
          if (attemptId) {
            this.db.prepare("UPDATE context_library_attempts SET status='cancelled', error='CONFIG_CHANGED', finished_at=? WHERE id=? AND status='processing'").run(now, attemptId);
          }
          this.db.prepare("UPDATE context_library_jobs SET status='pending', error='CONFIG_CHANGED' WHERE id=? AND status='processing'").run(jobId);
          nextDelay = 0;
          return;
        }
        const diagnostic = compressionFailureDiagnostic(error);
        const known = new Set([
          "CONTEXT_VERSION_CONFLICT",
          "CONTEXT_SOURCE_CHANGED",
          "CONTEXT_JOB_CHANGED",
          "INVALID_CONTEXT_PLAN",
          "COMPRESSION_TIMEOUT",
          "INTERRUPTED",
          "CONTEXT_INPUT_TOO_LARGE",
        ]);
        const message = error instanceof Error ? error.message : "";
        const category = diagnostic?.category ?? (known.has(message) ? message : "CONTEXT_FAILED");
        const status = diagnostic?.status;
        const denied =
          status === 403 &&
          [diagnostic?.code, diagnostic?.type].some(
            value =>
              value &&
              ["permission_denied", "insufficient_permissions", "authentication_error", "invalid_api_key", "insufficient_quota"].includes(
                value.toLowerCase(),
              ),
          );
        const permanentService = status === 401 || denied || status === 404;
        const transient =
          message === "COMPRESSION_TIMEOUT" ||
          (!!diagnostic &&
            (status === 429 ||
              (status !== undefined && status >= 500) ||
              [
                "TIMEOUT",
                "NETWORK_ERROR",
                "DNS_ERROR",
                "CONNECTION_REFUSED",
                "CONNECTION_INTERRUPTED",
                "CONNECTION_FAILED",
                "TLS_ERROR",
                "STREAM_INCOMPLETE",
              ].includes(diagnostic.category)));

        const planDiagnostic = error instanceof ContextPlanValidationError ? error.diagnostic : null;
        if (attemptId) {
          this.db
            .prepare(`UPDATE context_library_attempts
              SET status='failed', error=?, validation_error=coalesce(?, validation_error),
                  output_truncated=CASE WHEN ?=1 THEN 1 ELSE output_truncated END, finished_at=?
              WHERE id=? AND status='processing'`)
            .run(
              category,
              planDiagnostic ? JSON.stringify(planDiagnostic) : null,
              planDiagnostic?.likelyTruncated ? 1 : 0,
              now,
              attemptId,
            );
        }

        if (permanentService || transient) {
          const prior = this.db.prepare("SELECT failures FROM context_library_service WHERE id=1").get();
          const failures = Number(prior?.failures ?? 0) + 1;
          const serviceState = permanentService
            ? status === 404
              ? "config_error"
              : "auth_failed"
            : failures >= 6
              ? "recovery_paused"
              : status === 429
                ? "rate_limited"
                : "unavailable";
          const retryAt =
            permanentService || failures >= 6
              ? null
              : Date.now() + Math.max(diagnostic?.retryAfterMs ?? 0, Math.min(300000, 5000 * 2 ** Math.min(failures - 1, 6)));
          this.db
            .prepare(`INSERT INTO context_library_service(id,state,category,failures,retry_at,updated_at) VALUES(1,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET state=excluded.state,category=excluded.category,failures=excluded.failures,retry_at=excluded.retry_at,updated_at=excluded.updated_at`)
            .run(serviceState, category, failures, retryAt, now);
          this.db.prepare("UPDATE context_library_jobs SET status='pending', error=? WHERE id=? AND status='processing'").run(category, jobId);
          nextDelay = retryAt === null ? 60000 : Math.max(200, Math.min(60000, retryAt - Date.now()));
        } else {
          this.db.exec("BEGIN IMMEDIATE");
          try {
            const jobRow = this.db.prepare("SELECT scope_id AS scopeId, snapshot FROM context_library_jobs WHERE id=? AND status='processing'").get(jobId);
            if (jobRow) {
              const sid = String(jobRow.scopeId);
              const state = parseTaskState(String(jobRow.snapshot), attemptKind);
              this.db
                .prepare("INSERT INTO context_library_job_failures(job_id,failures) VALUES(?,1) ON CONFLICT(job_id) DO UPDATE SET failures=failures+1")
                .run(jobId);
              const immediateBlock = ["CONTEXT_VERSION_CONFLICT", "CONTEXT_SOURCE_CHANGED", "CONTEXT_JOB_CHANGED", "CONTEXT_INPUT_TOO_LARGE"].includes(
                category,
              );
              const cid = attemptConvId ?? state.conversationId ?? "";
              const curOrd =
                attemptKind === "synthesize" && cid
                  ? Math.max(attemptOrdinalKey, this.conversationMaxOrdinal(cid))
                  : attemptOrdinalKey;
              const prevConvFail = cid ? state.conversationFailures?.[cid]?.failures ?? 0 : 0;
              const convFailures = immediateBlock ? 3 : prevConvFail + 1;
              if (cid) {
                state.conversationFailures = {
                  ...(state.conversationFailures ?? {}),
                  [cid]: { failures: convFailures, maxOrdinal: curOrd, error: category },
                };
              }
              state.lastAttemptMaxOrdinal = this.scopeMaxOrdinal(sid);

              if (convFailures < 3) {
                const waitMs = 1000 * 2 ** Math.max(0, convFailures - 1);
                state.retryAfter = Date.now() + waitMs;
                this.db
                  .prepare("UPDATE context_library_jobs SET status='pending', error=?, snapshot=? WHERE id=? AND status='processing'")
                  .run(category, JSON.stringify(state), jobId);
                nextDelay = waitMs;
              } else {
                const currentScopeBytes = this.measureXmlBytes(this.scopeEntries(sid));
                const hasOther =
                  attemptKind === "synthesize"
                    ? this.selectSynthesisCandidate(sid, state) !== null
                    : this.hasMoreOrganizeWork(sid, state, currentScopeBytes);
                if (hasOther) {
                  state.retryAfter = undefined;
                  this.db
                    .prepare("UPDATE context_library_jobs SET status='pending', error=?, snapshot=? WHERE id=? AND status='processing'")
                    .run(category, JSON.stringify(state), jobId);
                  nextDelay = 0;
                } else {
                  state.retryAfter = undefined;
                  this.db
                    .prepare("UPDATE context_library_jobs SET status='failed', error=?, finished_at=?, snapshot=? WHERE id=? AND status='processing'")
                    .run(category, now, JSON.stringify(state), jobId);
                }
              }
            }
            this.db.exec("COMMIT");
          } catch (txErr) {
            this.db.exec("ROLLBACK");
            throw txErr;
          }
        }
      }
    } finally {
      this.controller = undefined;
      this.processingScopeId = undefined;
      this.running = false;
      this.wake(nextDelay);
    }
  }
}
