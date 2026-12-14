import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const MAX_LIFECYCLE_DELAY_MS = 10 * 365 * 24 * 60 * 60 * 1_000;
export const MIN_LIFECYCLE_DELAY_MS = 100;
export const MIN_LIFECYCLE_INTERVAL_MS = 1_000;
export const MAX_LIFECYCLE_TASK_DATA_BYTES = 16_384;
export const MAX_LIFECYCLE_DIAGNOSTIC_TEXT_BYTES = 65_536;
export const MAX_ACTIVE_TASKS_PER_STARCORE = 200;

export type LifecycleSchedule =
  | { type: "delay"; delayMs: number }
  | { type: "at"; executeAt: string }
  | { type: "interval"; intervalMs: number; startAt?: string };

export type LifecycleTaskStatus =
  | "scheduled"
  | "paused"
  | "running"
  | "completed"
  | "cancelled"
  | "blocked"
  | "failed";

export type LifecycleRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown_outcome"
  | "skipped";

export type LifecycleTriggerKind = "scheduled" | "manual" | "recovery";

export type LifecycleResultStatus = "not_ready" | "pending" | "acknowledged" | "delivery_failed";

export type LifecycleBlockedReason =
  | "STARCORE_DISABLED"
  | "STARCORE_PENDING_MIGRATION"
  | "STARCORE_UNINSTALLED"
  | "STARCORE_DISCONNECTED"
  | "DEFINITION_MISSING"
  | "INSTANCE_MISMATCH"
  | "CONTRACT_INCOMPATIBLE";

export interface LifecycleDefinition {
  id: string;
  name: string;
  description: string;
  prompt: string;
  skills?: string[];
  tools?: string[];
}

export interface NormalizedLifecycleDefinition {
  id: string;
  qualifiedId: string;
  ownerId: string;
  name: string;
  description: string;
  prompt: string;
  skills: string[];
  tools: string[];
  contractHash: string;
}

export interface LifecycleTaskRequest {
  definitionId: string;
  key: string;
  name?: string;
  schedule: LifecycleSchedule;
  data?: Record<string, unknown>;
  conversationId?: string | null;
  personId?: string | null;
}

export interface LifecycleTaskUpdate {
  name?: string;
  schedule?: LifecycleSchedule;
  data?: Record<string, unknown>;
  conversationId?: string | null;
  personId?: string | null;
}

export interface LifecycleTaskHandle {
  id: string;
  created: boolean;
  key: string;
  definitionId: string;
  status: LifecycleTaskStatus;
  nextRunAt: string | null;
  version: number;
}

export interface LifecycleToolCallSummary {
  callId: string;
  name: string;
  status: string;
  code?: string;
  durationMs?: number;
}

export interface LifecycleExecutionResult {
  runId: string;
  taskId: string;
  starcoreId: string;
  definitionId: string;
  key: string;
  name: string;
  trigger: LifecycleTriggerKind;
  status: LifecycleRunStatus;
  outputText: string | null;
  loadedSkills: string[];
  toolSummary: LifecycleToolCallSummary[];
  errorCategory: string | null;
  errorMessage: string | null;
  scheduledAt: string;
  startedAt: string;
  finishedAt: string;
  resultStatus: LifecycleResultStatus;
}

export interface LifecycleTaskView {
  id: string;
  starcoreId: string;
  starcoreName: string;
  definitionId: string;
  definitionName: string;
  key: string;
  name: string;
  recurring: boolean;
  schedule: LifecycleSchedule;
  data: Record<string, unknown>;
  conversationId: string | null;
  personId: string | null;
  status: LifecycleTaskStatus;
  blockedReason: LifecycleBlockedReason | null;
  firstScheduledAt: string;
  currentScheduledAt: string | null;
  nextRunAt: string | null;
  lastRunId: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastRunStatus: LifecycleRunStatus | null;
  lastErrorCategory: string | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  retryAfter: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface LifecycleAttemptErrorDiagnostic {
  source: "stardust" | "upstream";
  category: string;
  status: number | null;
  code: string | null;
  type: string | null;
  message: string | null;
  networkCategory: string | null;
  stream: boolean;
  durationMs: number;
  modelId: string | null;
}

export interface LifecycleAttemptView {
  id: string;
  runId: string;
  taskId: string;
  attemptNumber: number;
  modelId: string | null;
  requestStream: boolean | null;
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  promptText: string | null;
  inputText: string | null;
  inputBytes: number | null;
  rawOutput: string | null;
  rawOutputClipped: boolean;
  outputBytes: number | null;
  finishReason: string | null;
  outputTruncated: boolean;
  errorCategory: string | null;
  errorDiagnostic: LifecycleAttemptErrorDiagnostic | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface LifecycleRunView {
  id: string;
  taskId: string;
  taskVersion: number;
  starcoreId: string;
  definitionId: string;
  key: string;
  trigger: LifecycleTriggerKind;
  status: LifecycleRunStatus;
  scheduledAt: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  externalSideEffect: boolean;
  outputText: string | null;
  loadedSkills: string[];
  toolSummary: LifecycleToolCallSummary[];
  errorCategory: string | null;
  errorMessage: string | null;
  resultStatus: LifecycleResultStatus;
  resultDeliveredAt: string | null;
  resultError: string | null;
  attemptCount: number;
  createdAt: string;
}

export interface LifecycleHost {
  ensureTask(request: LifecycleTaskRequest, signal?: AbortSignal): Promise<LifecycleTaskHandle>;
  getTask(taskId: string): Promise<LifecycleTaskView>;
  listTasks(options?: { status?: LifecycleTaskStatus[]; limit?: number }): Promise<LifecycleTaskView[]>;
  updateTask(taskId: string, request: LifecycleTaskUpdate): Promise<LifecycleTaskHandle>;
  cancelTask(taskId: string): Promise<void>;
  listPendingResults(options?: { limit?: number }): Promise<LifecycleExecutionResult[]>;
  acknowledgeResult(runId: string): Promise<void>;
}

export class LifecycleError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    message?: string,
  ) {
    super(message ?? code);
  }
}

const LOCAL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TASK_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,191}$/;
const ISO_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const SENSITIVE_KEY_RE =
  /^(?:api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|approval[_-]?token|auth[_-]?token|authorization|password|secret|private[_-]?key|client[_-]?secret|session[_-]?token|cookie)$/i;
const SENSITIVE_VALUE_RE = /(?:^Bearer\s+\S+|^sk-[A-Za-z0-9_-]{12,}|STARDUST_QQ_APPROVAL_TOKEN)/i;

const noControlChars = (value: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

export function clipUtf8Text(text: string, maxBytes = MAX_LIFECYCLE_DIAGNOSTIC_TEXT_BYTES): { text: string; clipped: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, clipped: false };
  let out = "";
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return { text: out, clipped: true };
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let current = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim().length >= 4) {
      current = current.replaceAll(secret, "[REDACTED]");
    }
  }
  return current.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
}

export function computeStarcoreInstanceFingerprint(starcoreId: string, nonSensitiveIdentity: Record<string, string>): string {
  const entries = Object.entries(nonSensitiveIdentity)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify(["lifecycle-instance-v1", starcoreId, entries]))
    .digest("hex");
}

export function resolveLifecycleDefinitionId(ownerId: string, rawId: unknown): string {
  if (typeof rawId !== "string" || !rawId.trim()) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  const trimmed = rawId.trim();
  if (trimmed.includes(":")) {
    const idx = trimmed.indexOf(":");
    const prefix = trimmed.slice(0, idx);
    const local = trimmed.slice(idx + 1);
    if (prefix !== ownerId) {
      throw new LifecycleError("LIFECYCLE_OWNER_FORBIDDEN", 403);
    }
    if (!LOCAL_ID_RE.test(local)) {
      throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
    }
    return local;
  }
  if (!LOCAL_ID_RE.test(trimmed)) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  return trimmed;
}

export function normalizeLifecycleDefinition(ownerId: string, raw: LifecycleDefinition): NormalizedLifecycleDefinition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  const id = resolveLifecycleDefinitionId(ownerId, raw.id);
  if (
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    raw.name.trim().length > 120 ||
    !noControlChars(raw.name)
  ) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  if (
    typeof raw.description !== "string" ||
    !raw.description.trim() ||
    raw.description.trim().length > 600 ||
    !noControlChars(raw.description)
  ) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  if (
    typeof raw.prompt !== "string" ||
    !raw.prompt.trim() ||
    Buffer.byteLength(raw.prompt, "utf8") > 16_000 ||
    !noControlChars(raw.prompt)
  ) {
    throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
  }
  const skills: string[] = [];
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.length > 16) {
      throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
    }
    for (const skillId of raw.skills) {
      if (typeof skillId !== "string" || !/^[a-z0-9-]+:[a-z0-9-]+$/.test(skillId) || skillId.length > 128) {
        throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
      }
      if (!skills.includes(skillId)) skills.push(skillId);
    }
  }
  const tools: string[] = [];
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.length > 16) {
      throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
    }
    for (const toolName of raw.tools) {
      if (typeof toolName !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(toolName)) {
        throw new LifecycleError("INVALID_LIFECYCLE_DEFINITION", 400);
      }
      if (!tools.includes(toolName)) tools.push(toolName);
    }
  }
  const name = raw.name.trim();
  const description = raw.description.trim();
  const prompt = raw.prompt.trim();
  const contractHash = createHash("sha256")
    .update(JSON.stringify([ownerId, id, name, description, prompt, skills, tools]))
    .digest("hex");
  return {
    id,
    qualifiedId: `${ownerId}:${id}`,
    ownerId,
    name,
    description,
    prompt,
    skills,
    tools,
    contractHash,
  };
}

export function parseStrictIsoTimestamp(value: unknown): number {
  if (typeof value !== "string") throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  const match = ISO_OFFSET_RE.exec(value.trim());
  if (!match) throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const msText = match[7] ? match[7].padEnd(3, "0") : "000";
  const ms = Number(msText);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  }
  const localUtcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    localUtcCheck.getUTCFullYear() !== year ||
    localUtcCheck.getUTCMonth() !== month - 1 ||
    localUtcCheck.getUTCDate() !== day ||
    localUtcCheck.getUTCHours() !== hour ||
    localUtcCheck.getUTCMinutes() !== minute ||
    localUtcCheck.getUTCSeconds() !== second
  ) {
    throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  }
  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 23 || offM > 59) throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    offsetMinutes = sign * (offH * 60 + offM);
  }
  const epochMs = localUtcCheck.getTime() - offsetMinutes * 60_000;
  if (!Number.isSafeInteger(epochMs) || epochMs <= 0) {
    throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  }
  return epochMs;
}

export function validateAndComputeSchedule(
  raw: unknown,
  nowMs: number,
): {
  schedule: LifecycleSchedule;
  scheduleType: "delay" | "at" | "interval";
  firstScheduledAtMs: number;
  nextRunAtMs: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (obj.type === "delay") {
    if (keys.some(k => k !== "type" && k !== "delayMs")) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    const delayMs = obj.delayMs;
    if (
      typeof delayMs !== "number" ||
      !Number.isSafeInteger(delayMs) ||
      delayMs < MIN_LIFECYCLE_DELAY_MS ||
      delayMs > MAX_LIFECYCLE_DELAY_MS
    ) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    const targetMs = nowMs + delayMs;
    return {
      schedule: { type: "delay", delayMs },
      scheduleType: "delay",
      firstScheduledAtMs: targetMs,
      nextRunAtMs: targetMs,
    };
  }
  if (obj.type === "at") {
    if (keys.some(k => k !== "type" && k !== "executeAt")) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    const targetMs = parseStrictIsoTimestamp(obj.executeAt);
    if (targetMs - nowMs > MAX_LIFECYCLE_DELAY_MS) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    return {
      schedule: { type: "at", executeAt: (obj.executeAt as string).trim() },
      scheduleType: "at",
      firstScheduledAtMs: targetMs,
      nextRunAtMs: targetMs,
    };
  }
  if (obj.type === "interval") {
    if (keys.some(k => k !== "type" && k !== "intervalMs" && k !== "startAt")) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    const intervalMs = obj.intervalMs;
    if (
      typeof intervalMs !== "number" ||
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < MIN_LIFECYCLE_INTERVAL_MS ||
      intervalMs > MAX_LIFECYCLE_DELAY_MS
    ) {
      throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
    }
    let firstMs: number;
    let normalizedStartAt: string | undefined;
    if (obj.startAt !== undefined) {
      firstMs = parseStrictIsoTimestamp(obj.startAt);
      if (firstMs - nowMs > MAX_LIFECYCLE_DELAY_MS) {
        throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
      }
      normalizedStartAt = (obj.startAt as string).trim();
    } else {
      firstMs = nowMs + intervalMs;
    }
    return {
      schedule: normalizedStartAt
        ? { type: "interval", intervalMs, startAt: normalizedStartAt }
        : { type: "interval", intervalMs },
      scheduleType: "interval",
      firstScheduledAtMs: firstMs,
      nextRunAtMs: firstMs,
    };
  }
  throw new LifecycleError("INVALID_LIFECYCLE_SCHEDULE", 400);
}

/**
 * Advances a fixed-interval schedule to the next future slot strictly after `nowMs`.
 * If multiple intervals were missed during downtime or pause, all missed intermediate
 * cycles are skipped rather than burst-replayed.
 */
export function computeNextIntervalSlotMs(firstScheduledAtMs: number, intervalMs: number, nowMs: number): number {
  if (firstScheduledAtMs > nowMs) return firstScheduledAtMs;
  const elapsed = nowMs - firstScheduledAtMs;
  const steps = Math.floor(elapsed / intervalMs) + 1;
  return firstScheduledAtMs + steps * intervalMs;
}

export function validateLifecycleTaskKey(key: unknown): string {
  if (typeof key !== "string" || !TASK_KEY_RE.test(key.trim())) {
    throw new LifecycleError("INVALID_LIFECYCLE_KEY", 400);
  }
  return key.trim();
}

export function validateLifecycleTaskName(name: unknown, fallback: string): string {
  if (name === undefined) return fallback;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.trim().length > 120 ||
    !noControlChars(name)
  ) {
    throw new LifecycleError("INVALID_LIFECYCLE_NAME", 400);
  }
  return name.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateLifecycleTaskData(
  raw: unknown,
  secrets: readonly string[] = [],
): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new LifecycleError("INVALID_TASK_DATA", 400);
  }
  const seen = new WeakSet<object>();
  const cleanSecrets = secrets.filter(s => typeof s === "string" && s.trim().length >= 4);

  const inspect = (node: unknown, depth: number): unknown => {
    if (depth > 8) throw new LifecycleError("INVALID_TASK_DATA", 400);
    if (node === null) return null;
    if (typeof node === "boolean") return node;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) throw new LifecycleError("INVALID_TASK_DATA", 400);
      return node;
    }
    if (typeof node === "string") {
      if (!noControlChars(node.replace(/[\n\r\t]/g, " "))) {
        throw new LifecycleError("INVALID_TASK_DATA", 400);
      }
      if (SENSITIVE_VALUE_RE.test(node) || cleanSecrets.some(secret => node.includes(secret))) {
        throw new LifecycleError("TASK_DATA_SENSITIVE_FORBIDDEN", 400);
      }
      return node;
    }
    if (Array.isArray(node)) {
      if (seen.has(node) || node.length > 128) throw new LifecycleError("INVALID_TASK_DATA", 400);
      seen.add(node);
      return node.map(item => inspect(item, depth + 1));
    }
    if (isPlainObject(node)) {
      if (seen.has(node)) throw new LifecycleError("INVALID_TASK_DATA", 400);
      seen.add(node);
      const entries = Object.entries(node);
      if (entries.length > 64) throw new LifecycleError("INVALID_TASK_DATA", 400);
      const out: Record<string, unknown> = {};
      for (const [key, val] of entries) {
        if (!key || key.length > 128 || !noControlChars(key) || key === "__proto__" || key === "constructor" || key === "prototype") {
          throw new LifecycleError("INVALID_TASK_DATA", 400);
        }
        if (SENSITIVE_KEY_RE.test(key)) {
          throw new LifecycleError("TASK_DATA_SENSITIVE_FORBIDDEN", 400);
        }
        if (val === undefined) continue;
        out[key] = inspect(val, depth + 1);
      }
      return out;
    }
    throw new LifecycleError("INVALID_TASK_DATA", 400);
  };

  const normalized = inspect(raw, 0) as Record<string, unknown>;
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, "utf8") > MAX_LIFECYCLE_TASK_DATA_BYTES) {
    throw new LifecycleError("TASK_DATA_TOO_LARGE", 400);
  }
  return normalized;
}

export function hasLifecycleTables(db: DatabaseSync): boolean {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('lifecycle_tasks','lifecycle_runs','lifecycle_attempts')",
    )
    .all();
  return rows.length === 3;
}

export function installLifecycleTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS lifecycle_tasks(
    id TEXT PRIMARY KEY,
    starcore_id TEXT NOT NULL,
    starcore_name TEXT NOT NULL,
    instance_fingerprint TEXT NOT NULL,
    definition_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    name TEXT NOT NULL,
    schedule_type TEXT NOT NULL CHECK(schedule_type IN ('delay','at','interval')),
    schedule_json TEXT NOT NULL CHECK(json_valid(schedule_json)),
    data_json TEXT NOT NULL CHECK(json_valid(data_json)),
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK(status IN ('scheduled','paused','running','completed','cancelled','blocked','failed')),
    blocked_reason TEXT,
    first_scheduled_at_ms INTEGER NOT NULL,
    first_scheduled_at TEXT NOT NULL,
    next_run_at_ms INTEGER,
    next_run_at TEXT,
    current_scheduled_at TEXT,
    last_run_id TEXT,
    last_started_at TEXT,
    last_finished_at TEXT,
    last_run_status TEXT,
    last_error_category TEXT,
    last_error_message TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures >= 0),
    retry_after_ms INTEGER,
    version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(starcore_id, definition_id, task_key)
  );
  CREATE INDEX IF NOT EXISTS lifecycle_tasks_due ON lifecycle_tasks(status, next_run_at_ms);
  CREATE INDEX IF NOT EXISTS lifecycle_tasks_starcore ON lifecycle_tasks(starcore_id, status);

  CREATE TABLE IF NOT EXISTS lifecycle_runs(
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES lifecycle_tasks(id) ON DELETE CASCADE,
    task_version INTEGER NOT NULL,
    starcore_id TEXT NOT NULL,
    definition_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled','manual','recovery')),
    status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled','interrupted','unknown_outcome','skipped')),
    scheduled_at TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    external_side_effect INTEGER NOT NULL DEFAULT 0 CHECK(external_side_effect IN (0,1)),
    output_text TEXT,
    loaded_skills_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(loaded_skills_json)),
    tool_summary_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tool_summary_json)),
    error_category TEXT,
    error_message TEXT,
    result_status TEXT NOT NULL DEFAULT 'not_ready' CHECK(result_status IN ('not_ready','pending','acknowledged','delivery_failed')),
    result_delivered_at TEXT,
    result_error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lifecycle_runs_task ON lifecycle_runs(task_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS lifecycle_runs_pending_results ON lifecycle_runs(starcore_id, result_status, created_at ASC);

  CREATE TABLE IF NOT EXISTS lifecycle_attempts(
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES lifecycle_runs(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES lifecycle_tasks(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL CHECK(attempt_number > 0),
    model_id TEXT,
    request_stream INTEGER CHECK(request_stream IN (0,1)),
    status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','interrupted')),
    prompt_text TEXT,
    input_text TEXT,
    input_bytes INTEGER,
    raw_output TEXT,
    raw_output_clipped INTEGER NOT NULL DEFAULT 0 CHECK(raw_output_clipped IN (0,1)),
    output_bytes INTEGER,
    finish_reason TEXT,
    output_truncated INTEGER NOT NULL DEFAULT 0 CHECK(output_truncated IN (0,1)),
    error_category TEXT,
    error_diagnostic TEXT,
    duration_ms INTEGER,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE(run_id, attempt_number)
  );
  CREATE INDEX IF NOT EXISTS lifecycle_attempts_run ON lifecycle_attempts(run_id, attempt_number ASC);`);
}
