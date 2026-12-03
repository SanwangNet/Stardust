import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactContextText } from "./context-common.js";
import { logger } from "./logger.js";
import { ensureMemoryIndexDiagnosticColumns, hasMemoryIndexTables } from "./memory-index-schema.js";
import { collectPlatformSecrets, VALID_MEMORY_ENTRY_SQL as VALID_ENTRY_SQL } from "./memory-store.js";

export const MEMORY_EMBEDDING_TEXT_SPEC = 1;
const SCAN_PAGE_SIZE = 256;
const BACKFILL_PAGE_SIZE = 128;
const MAX_ATTEMPTS = 4;
const MAX_DIMENSIONS = 16_384;
const MAX_SEARCH_RESULTS = 200;

export type MemoryEmbeddingProviderState = "not_configured" | "disabled" | "authorization_required" | "enabled";

export type MemoryEmbeddingModel = {
  getEmbeddingProfile?(): {
    identity: string;
    providerId: string;
    modelId: string;
    dimensions: number | null;
    batchSize: number;
  } | undefined;
  getEmbeddingConfigState?(): {
    state: MemoryEmbeddingProviderState;
    providerId: string | null;
    modelId: string | null;
    dimensions: number | null;
  };
  sanitizeEmbeddingText?(text: string): string;
  embed?(input: string | readonly string[], signal?: AbortSignal, expectedIdentity?: string): Promise<{
    vectors: number[][];
    dimensions: number;
    durationMs: number;
  }>;
};

export type MemoryIndexAvailabilityReason =
  | "ready"
  | "building_partial"
  | "degraded_available"
  | "empty_memories"
  | "semantic_disabled"
  | "model_not_configured"
  | "provider_unauthorized"
  | "not_started"
  | "building_empty"
  | "index_build_failed"
  | "config_mismatch"
  | "dimension_mismatch"
  | "database_error";

export type MemoryIndexAvailability = {
  searchable: boolean;
  code: MemoryIndexAvailabilityReason;
  providerState: MemoryEmbeddingProviderState | null;
  providerId: string | null;
  modelId: string | null;
  total: number;
  indexed: number;
  pending: number;
  failed: number;
  dimensions: number | null;
  expectedDimensions: number | null;
};

export type MemoryEmbeddingDiagnostic = {
  stage: "background_index" | "realtime_search";
  providerId: string | null;
  modelId: string | null;
  category: string;
  httpStatus: number | null;
  providerCode: string | null;
  providerType: string | null;
  providerMessage: string | null;
  durationMs: number | null;
  attempts: number;
  retryAt: string | null;
  recordedAt: string;
};

type Profile = NonNullable<ReturnType<NonNullable<MemoryEmbeddingModel["getEmbeddingProfile"]>>> & { configKey: string };
type IndexState = {
  generation: number;
  configKey: string | null;
  providerId: string | null;
  modelId: string | null;
  requestedDimensions: number | null;
  dimensions: number | null;
  backfillAfter: string | null;
  backfillComplete: number;
  failureStreak: number;
  retryAt: number | null;
  lastError: string | null;
  lastDiagnostic: string | null;
  requestCount: number;
  lastDurationMs: number | null;
  updatedAt: string;
};
type CurrentSpace = { generation: number; configKey: string; dimensions: number };
type Job = { id: string; version: number; content: string; attempts: number };
type PreparedJob = Job & { text: string; fingerprint: string };

export type MemoryIndexStatus = {
  enabled: boolean;
  providerId: string | null;
  modelId: string | null;
  dimensions: number | null;
  total: number;
  indexed: number;
  pending: number;
  failed: number;
  state: "disabled" | "empty" | "building" | "ready" | "degraded";
  lastError: string | null;
  retryAt: number | null;
  requestCount: number;
  lastDurationMs: number | null;
  updatedAt: string;
  availability: MemoryIndexAvailability;
  lastDiagnostic: MemoryEmbeddingDiagnostic | null;
  lastSearchDiagnostic: MemoryEmbeddingDiagnostic | null;
};

export type MemoryVectorMatch = { id: string; version: number; similarity: number };

export type MemoryVectorSearch = {
  matches: MemoryVectorMatch[];
  called: boolean;
  modelId: string | null;
  queryText: string;
  durationMs: number;
  embeddingDurationMs: number;
  reason: string | null;
  diagnostic: MemoryEmbeddingDiagnostic | null;
};

export type MemoryVectorSearchOptions = { limit: number; minimumSimilarity: number; signal?: AbortSignal };
export type MemoryVectorScanMetrics = { rows: number; readMs: number; similarityMs: number; sortMs: number };

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function stripInternalReferences(text: string): string {
  return text
    .replace(/\[\[person:(?:\[已隐藏\]|[^\[\]\r\n]+)\]\]/giu, "该人物")
    .replace(/(?:人物|成员)-[a-f0-9]{16}\b/giu, "该人物")
    .replace(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/giu, "");
}

function normalizeText(text: string): string {
  return stripInternalReferences(text.normalize("NFKC")).replace(/\s+/gu, " ").trim();
}

function sanitizeDiagnosticField(
  value: unknown,
  privateTexts: readonly string[],
  sanitizeModelText?: (text: string) => string,
  maxChars = 512,
): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (privateTexts.length) cleaned = redactContextText(cleaned, [...privateTexts]);
  if (sanitizeModelText) cleaned = sanitizeModelText(cleaned);
  cleaned = cleaned
    .replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*[^\r\n"']+/gi, "[凭据已隐藏]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'}]+/gi, "[凭据已隐藏]")
    .replace(/\b(?:sk|secret|token|api[-_]?key)[-_][A-Za-z0-9_-]{4,}\b/gi, "[凭据已隐藏]")
    .trim();
  return cleaned ? cleaned.slice(0, maxChars) : null;
}

function parseStoredDiagnostic(raw: unknown): MemoryEmbeddingDiagnostic | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryEmbeddingDiagnostic>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.category !== "string") {
      return null;
    }
    return {
      stage: parsed.stage === "realtime_search" ? "realtime_search" : "background_index",
      providerId: typeof parsed.providerId === "string" ? parsed.providerId : null,
      modelId: typeof parsed.modelId === "string" ? parsed.modelId : null,
      category: parsed.category,
      httpStatus: typeof parsed.httpStatus === "number" && Number.isInteger(parsed.httpStatus) ? parsed.httpStatus : null,
      providerCode: typeof parsed.providerCode === "string" ? parsed.providerCode : null,
      providerType: typeof parsed.providerType === "string" ? parsed.providerType : null,
      providerMessage: typeof parsed.providerMessage === "string" ? parsed.providerMessage : null,
      durationMs: typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) ? parsed.durationMs : null,
      attempts: typeof parsed.attempts === "number" && Number.isInteger(parsed.attempts) ? parsed.attempts : 1,
      retryAt: typeof parsed.retryAt === "string" ? parsed.retryAt : null,
      recordedAt: typeof parsed.recordedAt === "string" ? parsed.recordedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

function collectEmbeddingPrivateTexts(db: DatabaseSync): string[] {
  const texts = collectPlatformSecrets(db);
  const addPrompt = (prompt: string) => {
    if (prompt.trim()) texts.push(prompt, normalizeText(prompt));
  };
  const rows = db.prepare("SELECT key, value FROM agent_settings WHERE key IN ('agent.prompt', 'web.prompt', 'memory.v1', 'context.library.v1')").all();
  for (const row of rows) {
    if (typeof row.value !== "string") continue;
    if (row.key === "agent.prompt" || row.key === "web.prompt") {
      addPrompt(row.value);
      continue;
    }
    try {
      const settings = JSON.parse(row.value) as Record<string, unknown> | null;
      for (const key of ["prompt", "synthesisPrompt", "organizePrompt"]) {
        const value = settings?.[key];
        if (typeof value === "string") addPrompt(value);
      }
    } catch { /* Malformed settings carry no active prompt. */ }
  }
  return texts;
}

function unitVector(values: readonly number[], dimensions: number): Float64Array | undefined {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS || values.length !== dimensions) return;
  let maximum = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) return;
    maximum = Math.max(maximum, Math.abs(value));
  }
  if (!maximum) return;
  const scaled = Float64Array.from(values, value => value / maximum);
  let squareSum = 0;
  for (const value of scaled) squareSum += value * value;
  const scale = Math.sqrt(squareSum);
  return scaled.map(value => value / scale);
}

export function encodeMemoryVector(values: readonly number[], dimensions: number): Buffer | undefined {
  const normalized = unitVector(values, dimensions);
  if (!normalized) return;
  const encoded = Buffer.allocUnsafe(dimensions * 4);
  for (let position = 0; position < dimensions; position++) {
    encoded.writeFloatLE(normalized[position]!, position * 4);
  }
  return encoded;
}

function cosineWithStoredVector(query: Float64Array, stored: Uint8Array): number | undefined {
  if (stored.byteLength !== query.length * 4) return;
  const values = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
  let dot = 0;
  let squareSum = 0;
  for (let position = 0; position < query.length; position++) {
    const value = values.getFloat32(position * 4, true);
    dot += value * query[position]!;
    squareSum += value * value;
  }
  if (!Number.isFinite(dot) || !Number.isFinite(squareSum) || squareSum <= 0) return;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(squareSum)));
}

function compareMatches(left: MemoryVectorMatch, right: MemoryVectorMatch): number {
  return right.similarity - left.similarity || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/** Read bounded pages for compatibility with Node 22.12, which has no StatementSync.iterate. */
export function rankMemoryVectors(
  db: DatabaseSync, space: CurrentSpace, query: Float64Array, limit: number, minimumSimilarity: number,
  metrics?: MemoryVectorScanMetrics,
): MemoryVectorMatch[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isFinite(minimumSimilarity) || query.length !== space.dimensions) return [];
  const read = db.prepare(`SELECT v.entry_id AS id, v.entry_version AS version, v.vector
    FROM memory_vectors v JOIN memory_entries e ON e.id = v.entry_id AND e.version = v.entry_version
    WHERE v.status = 'ready' AND v.generation = ? AND v.config_key = ? AND v.dimensions = ?
      AND v.entry_id > ? AND e.status = 'active'
    ORDER BY v.entry_id LIMIT ?`);
  const validate = db.prepare(`SELECT 1 FROM memory_entries e WHERE e.id = ? AND e.version = ? AND ${VALID_ENTRY_SQL}`);
  const matches: MemoryVectorMatch[] = [];
  let after = "";
  for (;;) {
    const readStarted = metrics && performance.now();
    const rows = read.all(space.generation, space.configKey, space.dimensions, after, SCAN_PAGE_SIZE);
    if (metrics && readStarted !== undefined) {
      metrics.readMs += performance.now() - readStarted;
      metrics.rows += rows.length;
    }
    for (const row of rows) {
      const started = metrics && performance.now();
      const similarity = row.vector instanceof Uint8Array ? cosineWithStoredVector(query, row.vector) : undefined;
      const scored = metrics && performance.now();
      if (metrics && started !== undefined && scored !== undefined) metrics.similarityMs += scored - started;
      if (similarity === undefined || similarity < minimumSimilarity) continue;
      const match = { id: String(row.id), version: Number(row.version), similarity };
      if (matches.length === limit && compareMatches(match, matches[limit - 1]!) >= 0) {
        if (metrics && scored !== undefined) metrics.sortMs += performance.now() - scored;
        continue;
      }
      // Invalid evidence may never take a result slot. Rows that score below a full top-K cannot affect it.
      if (!validate.get(match.id, match.version)) {
        if (metrics && scored !== undefined) metrics.sortMs += performance.now() - scored;
        continue;
      }
      let left = 0;
      let right = matches.length;
      while (left < right) {
        const middle = (left + right) >>> 1;
        if (compareMatches(match, matches[middle]!) < 0) right = middle;
        else left = middle + 1;
      }
      matches.splice(left, 0, match);
      if (matches.length > limit) matches.pop();
      if (metrics && scored !== undefined) metrics.sortMs += performance.now() - scored;
    }
    if (rows.length < SCAN_PAGE_SIZE) return matches;
    after = String(rows.at(-1)!.id);
  }
}

const PUBLIC_EMBEDDING_CODES = new Set([
  "AUTH_FAILED", "RATE_LIMITED", "NETWORK_ERROR", "DNS_ERROR", "TLS_ERROR", "CONNECTION_REFUSED", "TIMEOUT",
  "EMBEDDING_CONFIG_CHANGED", "EMBEDDING_SENSITIVE_INPUT", "EMBEDDING_UNSUPPORTED", "EMPTY_EMBEDDING_RESPONSE",
  "INVALID_EMBEDDING_RESPONSE", "INVALID_EMBEDDING_VECTOR", "EMBEDDING_DIMENSION_MISMATCH", "EMBEDDING_BATCH_MISMATCH",
  "NOT_CONFIGURED", "REQUEST_CANCELLED", "INVALID_INPUT", "UPSTREAM_HTTP_ERROR", "UPSTREAM_UNAVAILABLE",
  "MODEL_NOT_FOUND", "UPSTREAM_BAD_REQUEST", "UPSTREAM_ERROR", "UPSTREAM_FORBIDDEN", "UPSTREAM_PAYLOAD_TOO_LARGE",
  "CONNECTION_INTERRUPTED", "CONNECTION_FAILED",
]);

function errorCode(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && PUBLIC_EMBEDDING_CODES.has(code) ? code : "EMBEDDING_FAILED";
}

function retryAfterMs(error: unknown): number {
  if (!(error instanceof Error) || !("diagnostic" in error) || !error.diagnostic || typeof error.diagnostic !== "object") return 0;
  const retryAfter = "retryAfterMs" in error.diagnostic ? error.diagnostic.retryAfterMs : undefined;
  return typeof retryAfter === "number" && Number.isFinite(retryAfter) ? Math.max(0, Math.round(retryAfter)) : 0;
}

export class MemoryIndex {
  private active = false;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private loggedWorkerError = false;
  private lastSearchError: { configKey: string; diagnostic: MemoryEmbeddingDiagnostic } | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly model: MemoryEmbeddingModel,
    private readonly enabled: () => boolean = () => true,
    private readonly now: () => number = Date.now,
  ) {
    try {
      if (hasMemoryIndexTables(this.db)) ensureMemoryIndexDiagnosticColumns(this.db);
    } catch { /* Read-only or unmigrated databases are reported through diagnoseAvailability. */ }
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.arm(0);
  }

  stop(): void {
    this.active = false;
    clearTimeout(this.timer);
    this.controller?.abort();
  }

  wake(): void {
    if (this.active && !this.controller) this.arm(0);
  }

  /** Clears stale retry backoffs on the active generation when credentials/timeouts change and wakes indexing immediately. */
  notifyConfigSaved(): void {
    try {
      const profile = this.profile();
      if (profile) {
        const state = this.state();
        if (state.configKey === profile.configKey && (state.failureStreak > 0 || state.retryAt !== null || state.lastError !== null)) {
          const stamp = new Date(this.now()).toISOString();
          this.transaction(() => {
            this.db.prepare(`UPDATE memory_vector_state SET failure_streak = 0, retry_at = NULL, last_error = NULL,
              last_diagnostic = NULL, updated_at = ? WHERE id = 1 AND config_key = ?`).run(stamp, profile.configKey);
            this.db.prepare(`UPDATE memory_vectors SET status = 'pending', attempts = 0, retry_at = NULL, error_code = NULL,
              updated_at = ? WHERE generation = ? AND config_key = ? AND (status = 'failed' OR retry_at IS NOT NULL)`)
              .run(stamp, state.generation, profile.configKey);
          });
        }
      }
      this.lastSearchError = null;
    } catch { /* Defer database error reporting to status/diagnoseAvailability. */ }
    this.wake();
  }

  private arm(delayMs: number): void {
    clearTimeout(this.timer);
    if (!this.active) return;
    this.timer = setTimeout(async () => {
      let progressed = false;
      try {
        progressed = await this.runOnce();
        this.loggedWorkerError = false;
      } catch {
        if (!this.loggedWorkerError) logger.write("WARN", "memory", "向量索引暂时无法访问数据库或模型配置。");
        this.loggedWorkerError = true;
      } finally {
        this.arm(progressed ? 30 : 1_500);
      }
    }, delayMs);
    this.timer.unref();
  }

  private profile(): Profile | undefined {
    if (!this.enabled() || !this.model.embed) return;
    const profile = this.model.getEmbeddingProfile?.();
    if (profile) return { ...profile, configKey: digest(JSON.stringify([profile.identity, MEMORY_EMBEDDING_TEXT_SPEC])) };
  }

  private state(): IndexState {
    return this.db.prepare(`SELECT generation, config_key AS configKey, provider_id AS providerId, model_id AS modelId,
      requested_dimensions AS requestedDimensions, dimensions, backfill_after AS backfillAfter,
      backfill_complete AS backfillComplete, failure_streak AS failureStreak, retry_at AS retryAt,
      last_error AS lastError, last_diagnostic AS lastDiagnostic, request_count AS requestCount,
      last_duration_ms AS lastDurationMs, updated_at AS updatedAt
      FROM memory_vector_state WHERE id = 1`).get() as unknown as IndexState;
  }

  private transaction<T>(commit: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = commit();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  private activate(profile: Profile): IndexState {
    this.db.prepare(`UPDATE memory_vector_state SET generation = generation + 1, config_key = ?, provider_id = ?,
      model_id = ?, text_spec = ?, requested_dimensions = ?, dimensions = NULL, backfill_after = NULL,
      backfill_complete = 0, failure_streak = 0, retry_at = NULL, last_error = NULL, last_diagnostic = NULL,
      last_duration_ms = NULL, updated_at = ? WHERE id = 1`).run(profile.configKey, profile.providerId, profile.modelId,
        MEMORY_EMBEDDING_TEXT_SPEC, profile.dimensions, new Date(this.now()).toISOString());
    this.lastSearchError = null;
    return this.state();
  }

  private buildDiagnostic(
    stage: "background_index" | "realtime_search",
    profile: Profile,
    category: string,
    error: unknown,
    durationMs: number,
    attempts: number,
    retryAtMs: number | null,
    privateTexts: readonly string[],
    fallbackMessage?: string,
  ): MemoryEmbeddingDiagnostic {
    const sanitize = this.model.sanitizeEmbeddingText?.bind(this.model);
    const rawDiag = error instanceof Error && "diagnostic" in error && error.diagnostic && typeof error.diagnostic === "object"
      ? (error.diagnostic as Record<string, unknown>)
      : undefined;
    const rawStatus = rawDiag?.status;
    const httpStatus = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
      ? rawStatus
      : null;
    const providerCode = sanitizeDiagnosticField(rawDiag?.code, privateTexts, sanitize, 128);
    const providerType = sanitizeDiagnosticField(rawDiag?.type, privateTexts, sanitize, 128);
    const providerMessage = sanitizeDiagnosticField(rawDiag?.message ?? fallbackMessage, privateTexts, sanitize, 512);
    const diagDuration = typeof rawDiag?.durationMs === "number" && Number.isFinite(rawDiag.durationMs) && rawDiag.durationMs >= 0
      ? Math.round(rawDiag.durationMs)
      : Math.max(0, Math.round(durationMs));
    return {
      stage,
      providerId: sanitizeDiagnosticField(profile.providerId, privateTexts, sanitize, 64),
      modelId: sanitizeDiagnosticField(profile.modelId, privateTexts, sanitize, 256),
      category,
      httpStatus,
      providerCode: providerCode && !providerCode.includes("[") ? providerCode : null,
      providerType: providerType && !providerType.includes("[") ? providerType : null,
      providerMessage,
      durationMs: diagDuration,
      attempts: Math.max(1, attempts),
      retryAt: retryAtMs !== null ? new Date(retryAtMs).toISOString() : null,
      recordedAt: new Date(this.now()).toISOString(),
    };
  }

  private inspectCore(): {
    profile: Profile | undefined;
    cfgState: ReturnType<NonNullable<MemoryEmbeddingModel["getEmbeddingConfigState"]>> | undefined;
    state: IndexState;
    matching: boolean;
    total: number;
    indexed: number;
    failed: number;
    pending: number;
    dimMismatchCount: number;
    lastError: string | null;
    lastDiagnostic: MemoryEmbeddingDiagnostic | null;
    availability: MemoryIndexAvailability;
  } {
    let semanticEnabled = true;
    let cfgState: ReturnType<NonNullable<MemoryEmbeddingModel["getEmbeddingConfigState"]>> | undefined;
    let profile: Profile | undefined;
    try {
      semanticEnabled = Boolean(this.enabled());
      cfgState = this.model.getEmbeddingConfigState?.();
      profile = semanticEnabled ? this.profile() : undefined;
    } catch {
      semanticEnabled = false;
    }

    const state = this.state();
    const matching = Boolean(profile && profile.configKey === state.configKey);
    const result = this.db.prepare(`SELECT count(*) AS total,
      count(CASE WHEN v.status = 'ready' AND v.dimensions = ? THEN 1 END) AS indexed,
      count(CASE WHEN v.status = 'failed' THEN 1 END) AS failed,
      count(CASE WHEN v.status = 'ready' AND (? IS NULL OR v.dimensions != ?) THEN 1 END) AS dimMismatch
      FROM memory_entries e LEFT JOIN memory_vectors v ON v.entry_id = e.id AND v.entry_version = e.version
        AND v.generation = ? AND v.config_key = ? WHERE ${VALID_ENTRY_SQL}`)
      .get(state.dimensions, state.dimensions, state.dimensions, state.generation, matching ? state.configKey : null);

    const total = Number(result?.total ?? 0);
    const indexed = Number(result?.indexed ?? 0);
    const failed = Number(result?.failed ?? 0);
    const dimMismatchCount = Number(result?.dimMismatch ?? 0);
    const pending = Math.max(0, total - indexed - failed);

    const latestFailedJob = matching && failed && !state.lastError
      ? this.db.prepare(`SELECT v.error_code AS code FROM memory_vectors v JOIN memory_entries e
        ON e.id = v.entry_id AND e.version = v.entry_version WHERE v.generation = ? AND v.config_key = ?
        AND v.status = 'failed' AND ${VALID_ENTRY_SQL} ORDER BY v.updated_at DESC, v.entry_id LIMIT 1`)
        .get(state.generation, state.configKey)
      : undefined;

    const lastError = matching ? state.lastError ?? (latestFailedJob ? String(latestFailedJob.code) : null) : null;
    const lastDiagnostic = matching ? parseStoredDiagnostic(state.lastDiagnostic) : null;

    const providerId = profile?.providerId ?? cfgState?.providerId ?? null;
    const modelId = profile?.modelId ?? cfgState?.modelId ?? null;
    const expectedDimensions = profile?.dimensions ?? cfgState?.dimensions ?? null;
    const dimensions = matching ? state.dimensions : null;
    const providerState = cfgState?.state ?? (profile ? "enabled" : null);

    let code: MemoryIndexAvailabilityReason;
    let searchable = false;

    if (!semanticEnabled) {
      code = "semantic_disabled";
    } else if (!this.model.embed) {
      code = "model_not_configured";
    } else if (cfgState && cfgState.state === "not_configured") {
      code = "model_not_configured";
    } else if (cfgState && (cfgState.state === "disabled" || cfgState.state === "authorization_required")) {
      code = "provider_unauthorized";
    } else if (!profile) {
      code = "model_not_configured";
    } else if (total === 0) {
      code = "empty_memories";
    } else if (state.configKey === null && state.generation === 0) {
      code = "not_started";
    } else if (!matching) {
      code = "config_mismatch";
    } else if (
      (profile.dimensions !== null && state.dimensions !== null && profile.dimensions !== state.dimensions) ||
      (indexed === 0 && (dimMismatchCount > 0 || lastError === "EMBEDDING_DIMENSION_MISMATCH"))
    ) {
      code = "dimension_mismatch";
    } else if (indexed === 0) {
      if (failed > 0 || state.failureStreak > 0 || lastError !== null) {
        code = "index_build_failed";
      } else if (!state.backfillComplete && state.backfillAfter === null && !this.controller) {
        code = "not_started";
      } else {
        code = "building_empty";
      }
    } else {
      searchable = true;
      code = failed > 0 || lastError !== null ? "degraded_available" : pending > 0 ? "building_partial" : "ready";
    }

    return {
      profile,
      cfgState,
      state,
      matching,
      total,
      indexed,
      failed,
      pending,
      dimMismatchCount,
      lastError,
      lastDiagnostic,
      availability: {
        searchable,
        code,
        providerState,
        providerId,
        modelId,
        total,
        indexed,
        pending,
        failed,
        dimensions,
        expectedDimensions,
      },
    };
  }

  diagnoseAvailability(): MemoryIndexAvailability {
    try {
      return this.inspectCore().availability;
    } catch {
      let cfgState: ReturnType<NonNullable<MemoryEmbeddingModel["getEmbeddingConfigState"]>> | undefined;
      try { cfgState = this.model.getEmbeddingConfigState?.(); } catch {}
      return {
        searchable: false,
        code: "database_error",
        providerState: cfgState?.state ?? null,
        providerId: cfgState?.providerId ?? null,
        modelId: cfgState?.modelId ?? null,
        total: 0,
        indexed: 0,
        pending: 0,
        failed: 0,
        dimensions: null,
        expectedDimensions: cfgState?.dimensions ?? null,
      };
    }
  }

  status(): MemoryIndexStatus {
    try {
      const core = this.inspectCore();
      const { profile, state, matching, total, indexed, pending, failed, lastError, lastDiagnostic, availability } = core;
      const lastSearchDiagnostic = profile && this.lastSearchError?.configKey === profile.configKey
        ? this.lastSearchError.diagnostic
        : null;
      return {
        enabled: Boolean(profile),
        providerId: profile?.providerId ?? availability.providerId,
        modelId: profile?.modelId ?? availability.modelId,
        dimensions: matching ? state.dimensions : null,
        total,
        indexed,
        pending,
        failed,
        state: !profile ? "disabled" : total === 0 ? "empty" : failed || lastError ? "degraded" : pending ? "building" : "ready",
        lastError,
        retryAt: matching ? state.retryAt : null,
        requestCount: state.requestCount,
        lastDurationMs: matching ? state.lastDurationMs : null,
        updatedAt: state.updatedAt,
        availability,
        lastDiagnostic,
        lastSearchDiagnostic,
      };
    } catch {
      const availability = this.diagnoseAvailability();
      return {
        enabled: false,
        providerId: availability.providerId,
        modelId: availability.modelId,
        dimensions: null,
        total: 0,
        indexed: 0,
        pending: 0,
        failed: 0,
        state: "degraded",
        lastError: "DATABASE_ERROR",
        retryAt: null,
        requestCount: 0,
        lastDurationMs: null,
        updatedAt: new Date(this.now()).toISOString(),
        availability,
        lastDiagnostic: null,
        lastSearchDiagnostic: null,
      };
    }
  }

  rebuild(): MemoryIndexStatus {
    const profile = this.profile();
    if (!profile) throw new Error("EMBEDDING_NOT_CONFIGURED");
    this.transaction(() => this.activate(profile));
    this.controller?.abort();
    if (!this.controller) this.arm(0);
    return this.status();
  }

  private space(profile: Profile): CurrentSpace | undefined {
    const state = this.state();
    if (state.configKey === profile.configKey && state.dimensions) {
      return { generation: state.generation, dimensions: state.dimensions, configKey: state.configKey };
    }
  }

  private hasVectors(space: CurrentSpace): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM memory_vectors v JOIN memory_entries e
      ON e.id = v.entry_id AND e.version = v.entry_version
      WHERE v.status = 'ready' AND v.generation = ? AND v.config_key = ? AND v.dimensions = ? AND ${VALID_ENTRY_SQL} LIMIT 1`)
      .get(space.generation, space.configKey, space.dimensions));
  }

  canSearch(): boolean {
    return this.diagnoseAvailability().searchable;
  }

  async search(query: string, options: MemoryVectorSearchOptions): Promise<MemoryVectorSearch> {
    const started = performance.now();
    let called = false;
    let modelId: string | null = null;
    let queryText = "";
    let embeddingDurationMs = 0;
    let diagnostic: MemoryEmbeddingDiagnostic | null = null;
    const finish = (reason: string | null, matches: MemoryVectorMatch[] = []): MemoryVectorSearch => ({
      matches, called, modelId, queryText, durationMs: Math.round(performance.now() - started), embeddingDurationMs, reason, diagnostic,
    });
    let result: Awaited<ReturnType<NonNullable<MemoryEmbeddingModel["embed"]>>>;
    try {
      const profile = this.profile();
      if (!profile) {
        const availability = this.diagnoseAvailability();
        return finish(availability.code === "ready" ? "not_configured" : availability.code);
      }
      modelId = profile.modelId;
      const space = this.space(profile);
      if (!space || !this.hasVectors(space)) {
        const availability = this.diagnoseAvailability();
        return finish(availability.searchable ? "empty_index" : availability.code);
      }
      const privateTexts = collectEmbeddingPrivateTexts(this.db);
      queryText = this.embeddingText(query, privateTexts);
      if (!queryText) return finish("empty_query");
      if (options.signal?.aborted) return finish("request_cancelled");
      called = true;
      const requestStarted = performance.now();
      try {
        result = await this.model.embed!(queryText, options.signal, profile.identity);
        embeddingDurationMs = result.durationMs;
      } catch (error) {
        const code = errorCode(error);
        if (["NOT_CONFIGURED", "EMBEDDING_CONFIG_CHANGED", "INVALID_INPUT", "EMBEDDING_SENSITIVE_INPUT"].includes(code)) called = false;
        const elapsed = Math.round(performance.now() - requestStarted);
        if (called) embeddingDurationMs = elapsed;
        if (!options.signal?.aborted && code !== "REQUEST_CANCELLED") {
          const retryDelay = retryAfterMs(error);
          diagnostic = this.buildDiagnostic(
            "realtime_search",
            profile,
            code,
            error,
            elapsed,
            1,
            retryDelay > 0 ? this.now() + retryDelay : null,
            [...privateTexts, query, queryText],
          );
          this.lastSearchError = { configKey: profile.configKey, diagnostic };
        }
        return finish(options.signal?.aborted ? "request_cancelled" : code);
      }
      if (options.signal?.aborted) return finish("request_cancelled");
      if (this.profile()?.configKey !== profile.configKey || this.state().generation !== space.generation) {
        return finish("configuration_changed");
      }
      if (result.dimensions !== space.dimensions) {
        diagnostic = this.buildDiagnostic(
          "realtime_search",
          profile,
          "EMBEDDING_DIMENSION_MISMATCH",
          undefined,
          embeddingDurationMs,
          1,
          null,
          [...privateTexts, query, queryText],
          `查询返回维度 ${result.dimensions} 与当前索引维度 ${space.dimensions} 不一致。`,
        );
        this.lastSearchError = { configKey: profile.configKey, diagnostic };
        return finish("dimension_mismatch");
      }
      const vector = result.vectors.length === 1 ? unitVector(result.vectors[0]!, result.dimensions) : undefined;
      if (!vector) return finish("invalid_vector");
      this.lastSearchError = null;
      const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(options.limit)));
      const matches = rankMemoryVectors(this.db, space, vector, limit, options.minimumSimilarity);
      const matchesCurrentIndex = this.db.prepare(`SELECT 1 FROM memory_vectors v JOIN memory_entries e
        ON e.id = v.entry_id AND e.version = v.entry_version WHERE v.entry_id = ? AND v.entry_version = ?
        AND v.status = 'ready' AND v.generation = ? AND v.config_key = ? AND ${VALID_ENTRY_SQL}`);
      return finish(null, matches.filter(match => matchesCurrentIndex.get(match.id, match.version, space.generation, space.configKey)));
    } catch {
      return finish("database_error");
    }
  }

  private embeddingText(content: string, privateTexts: string[]): string {
    const clean = stripInternalReferences(redactContextText(content, privateTexts));
    const sanitize = this.model.sanitizeEmbeddingText?.bind(this.model) ?? ((text: string) => text);
    return sanitize(redactContextText(normalizeText(sanitize(clean)), privateTexts)).trim();
  }

  private backfill(state: IndexState, profile: Profile): void {
    if (state.backfillComplete) return;
    const entries = this.db.prepare(`SELECT e.id, e.version FROM memory_entries e
      WHERE e.id > ? AND ${VALID_ENTRY_SQL} ORDER BY e.id LIMIT ?`).all(state.backfillAfter ?? "", BACKFILL_PAGE_SIZE);
    const ensurePending = this.db.prepare(`INSERT INTO memory_vectors(entry_id, entry_version, generation, config_key,
      provider_id, model_id, text_spec, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET entry_version = excluded.entry_version,
      generation = excluded.generation, config_key = excluded.config_key, provider_id = excluded.provider_id,
      model_id = excluded.model_id, text_spec = excluded.text_spec, status = 'pending', vector = NULL,
      dimensions = NULL, text_fingerprint = NULL, attempts = 0, retry_at = NULL, error_code = NULL,
      created_at = excluded.created_at, updated_at = excluded.updated_at
      WHERE memory_vectors.generation != excluded.generation OR memory_vectors.config_key IS NOT excluded.config_key
        OR memory_vectors.entry_version != excluded.entry_version`);
    const stamp = new Date(this.now()).toISOString();
    for (const entry of entries) ensurePending.run(String(entry.id), Number(entry.version), state.generation, profile.configKey,
      profile.providerId, profile.modelId, MEMORY_EMBEDDING_TEXT_SPEC, stamp, stamp);
    this.db.prepare("UPDATE memory_vector_state SET backfill_after = ?, backfill_complete = ? WHERE id = 1")
      .run(entries.length ? String(entries.at(-1)!.id) : state.backfillAfter, Number(entries.length < BACKFILL_PAGE_SIZE));
  }

  private currentJobStatement() {
    return this.db.prepare(`SELECT 1 FROM memory_vectors v JOIN memory_entries e
      ON e.id = v.entry_id AND e.version = v.entry_version WHERE v.entry_id = ? AND v.entry_version = ?
      AND v.generation = ? AND v.config_key = ? AND v.status = 'pending' AND v.attempts = ? AND e.content = ? AND ${VALID_ENTRY_SQL}`);
  }

  async runOnce(): Promise<boolean> {
    if (this.controller) return false;
    const profile = this.profile();
    if (!profile) return false;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const timestamp = this.now();
      let state = this.state();
      const needsBackfill = state.configKey !== profile.configKey || !state.backfillComplete;
      if (needsBackfill) state = this.transaction(() => {
        const current = this.state();
        const configured = current.configKey === profile.configKey ? current : this.activate(profile);
        this.backfill(configured, profile);
        return configured;
      });
      if (state.retryAt && timestamp < state.retryAt) return needsBackfill;
      const pending = this.db.prepare(`SELECT v.entry_id AS id, v.entry_version AS version, e.content, v.attempts
        FROM memory_vectors v JOIN memory_entries e ON e.id = v.entry_id AND e.version = v.entry_version
        WHERE v.generation = ? AND v.config_key = ? AND v.status = 'pending'
          AND (v.retry_at IS NULL OR v.retry_at <= ?) AND ${VALID_ENTRY_SQL}
        ORDER BY v.retry_at, v.entry_id LIMIT ?`).all(state.generation, profile.configKey, timestamp,
          Math.max(1, Math.min(64, Math.floor(profile.batchSize)))) as unknown as Job[];
      if (!pending.length) return needsBackfill;

      const privateTexts = collectEmbeddingPrivateTexts(this.db);
      const current = this.currentJobStatement();
      const stillCurrent = (job: Job) => current.get(job.id, job.version, state.generation, profile.configKey, job.attempts, job.content);
      const jobs: PreparedJob[] = [];
      for (const job of pending) {
        if (!stillCurrent(job)) continue;
        const text = this.embeddingText(job.content, privateTexts);
        if (!text) {
          this.db.prepare(`UPDATE memory_vectors SET status = 'failed', error_code = 'EMPTY_TEXT', updated_at = ?
            WHERE entry_id = ? AND entry_version = ? AND generation = ? AND status = 'pending'`)
            .run(new Date(this.now()).toISOString(), job.id, job.version, state.generation);
          continue;
        }
        jobs.push({ ...job, text, fingerprint: digest(text) });
      }
      if (!jobs.length || this.profile()?.configKey !== profile.configKey || this.state().generation !== state.generation) return true;

      let result: Awaited<ReturnType<NonNullable<MemoryEmbeddingModel["embed"]>>> | undefined;
      let failure: string | null = null;
      let caughtError: unknown;
      const started = performance.now();
      let providerRetryDelay = 0;
      this.db.prepare("UPDATE memory_vector_state SET request_count = request_count + 1 WHERE id = 1 AND generation = ?")
        .run(state.generation);
      try {
        result = await this.model.embed!(jobs.map(job => job.text), controller.signal, profile.identity);
      } catch (error) {
        caughtError = error;
        failure = errorCode(error);
        providerRetryDelay = retryAfterMs(error);
      }
      if (controller.signal.aborted || this.profile()?.configKey !== profile.configKey) return true;
      const duration = Math.round(performance.now() - started);
      const blob = result?.vectors.map(vector => encodeMemoryVector(vector, result!.dimensions));
      if (result && (blob?.length !== jobs.length || blob.some(vector => !vector))) failure = "EMBEDDING_INVALID_RESPONSE";

      this.transaction(() => {
        const latest = this.state();
        if (latest.generation !== state.generation || latest.configKey !== profile.configKey) return;
        let dimFallbackMessage: string | undefined;
        if (result && ((latest.dimensions !== null && latest.dimensions !== result.dimensions)
          || (profile.dimensions !== null && profile.dimensions !== result.dimensions))) {
          failure = "EMBEDDING_DIMENSION_MISMATCH";
          const expectedDim = latest.dimensions ?? profile.dimensions;
          dimFallbackMessage = `批次返回维度 ${result.dimensions} 与期望维度 ${expectedDim} 不一致。`;
        }
        const finished = this.now();
        const stamp = new Date(finished).toISOString();
        if (failure) {
          const delay = Math.min(300_000, Math.max(providerRetryDelay, 5_000 * 2 ** Math.min(6, latest.failureStreak)));
          const fail = this.db.prepare(`UPDATE memory_vectors SET status = ?, attempts = ?, retry_at = ?,
            error_code = ?, text_fingerprint = ?, updated_at = ? WHERE entry_id = ?`);
          let failedJobs = 0;
          let anyPendingRetry = false;
          for (const job of jobs) {
            if (!stillCurrent(job)) continue;
            const attempts = job.attempts + 1;
            const exhausted = attempts >= MAX_ATTEMPTS;
            if (!exhausted) anyPendingRetry = true;
            fail.run(exhausted ? "failed" : "pending", attempts,
              exhausted ? null : finished + delay, failure, job.fingerprint, stamp, job.id);
            failedJobs++;
          }
          if (failedJobs) {
            const nextStreak = latest.failureStreak + 1;
            const nextRetryAt = anyPendingRetry || !latest.backfillComplete ? finished + delay : null;
            const diagnostic = this.buildDiagnostic(
              "background_index",
              profile,
              failure,
              caughtError,
              result?.durationMs ?? duration,
              nextStreak,
              nextRetryAt,
              [...privateTexts, ...jobs.map(j => j.content), ...jobs.map(j => j.text)],
              dimFallbackMessage,
            );
            this.db.prepare(`UPDATE memory_vector_state SET failure_streak = ?,
              retry_at = ?, last_error = ?, last_diagnostic = ?, last_duration_ms = ?, updated_at = ? WHERE id = 1`)
              .run(nextStreak, nextRetryAt, failure, JSON.stringify(diagnostic), duration, stamp);
          }
          return;
        }
        if (!result || !blob) return;
        const save = this.db.prepare(`UPDATE memory_vectors SET status = 'ready', dimensions = ?, text_fingerprint = ?,
          vector = ?, attempts = 0, retry_at = NULL, error_code = NULL, updated_at = ? WHERE entry_id = ?`);
        let saved = 0;
        for (let position = 0; position < jobs.length; position++) {
          const job = jobs[position]!;
          if (!stillCurrent(job)) continue;
          save.run(result.dimensions, job.fingerprint, blob[position]!, stamp, job.id);
          saved++;
        }
        this.db.prepare(`UPDATE memory_vector_state SET dimensions = coalesce(dimensions, ?), failure_streak = 0,
          retry_at = NULL, last_error = NULL, last_diagnostic = NULL, last_duration_ms = ?, updated_at = ? WHERE id = 1`)
          .run(saved ? result.dimensions : null, duration, stamp);
      });
      return true;
    } finally {
      this.controller = undefined;
    }
  }
}
