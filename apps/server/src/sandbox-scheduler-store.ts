import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validateSandboxId, type SandboxErrorCode, type SandboxState } from "./sandbox-runtime.js";

export const DEFAULT_MAX_CONCURRENT_RUNNING = 1;
export const MAX_CONCURRENT_RUNNING_CEILING = 64;
export const MAX_CONCURRENT_RECLAIMS = 1;
export const DEFAULT_RECLAIM_STOP_TIMEOUT_SECONDS = 1;
export const DEFAULT_RECLAIM_TRANSITION_TIMEOUT_MS = 25_000;
export const DEFAULT_IDLE_FREEZE_SECONDS = 180;
export const MIN_IDLE_FREEZE_SECONDS = 10;
export const MAX_IDLE_FREEZE_SECONDS = 86_400;
export const DEFAULT_FREEZE_HIBERNATE_SECONDS = 600;
export const MIN_FREEZE_HIBERNATE_SECONDS = 30;
export const MAX_FREEZE_HIBERNATE_SECONDS = 604_800;
export const MAX_SCHEDULER_QUEUE_DEPTH = 512;
export const MAX_RETAINED_TERMINAL_REQUESTS = 1000;
export const MAX_RETAINED_TERMINAL_LEASES = 1000;

/**
 * Physical container state observed strictly from `SandboxRuntime.inspect()` / `list()`.
 * Never conflated with scheduler slot state or queued request state.
 */
export type SandboxPhysicalState = "absent" | SandboxState;

/**
 * Core scheduler lifecycle & slot occupancy state for a sandbox instance.
 * Note: `"queued"` is a request state (`SchedulerRequestStatus`), NEVER a sandbox state.
 */
export type SandboxSchedulingState =
  | "provisioning"
  | "activating"
  | "running"
  | "freezing"
  | "frozen"
  | "stopping"
  | "hibernated"
  | "destroying"
  | "destroyed"
  | "quarantined"
  | "degraded_unknown";

/**
 * Execution lifecycle of an individual scheduled request in the persistent FIFO queue.
 */
export type SchedulerRequestStatus =
  | "queued"
  | "preparing"
  | "executing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown_outcome";

export type SchedulerRequestKind = "execute" | "lease" | "slot_ticket" | "lifecycle";

export type SchedulerLeaseStatus = "active" | "released" | "revoked" | "interrupted";

export type SandboxReclaimReason = "policy_hibernate" | "policy_pressure" | "manual";

export type SandboxSchedulerErrorCode =
  | SandboxErrorCode
  | "SANDBOX_SCHEDULER_CLOSED"
  | "SANDBOX_RETENTION_DEFERRED"
  | "SANDBOX_RECLAIM_BUSY"
  | "SANDBOX_POLICY_INVALID"
  | "SANDBOX_QUEUE_FULL"
  | "SANDBOX_REQUEST_NOT_FOUND"
  | "SANDBOX_REQUEST_INVALID_STATE"
  | "SANDBOX_REQUEST_CANCELLED"
  | "SANDBOX_REQUEST_INTERRUPTED"
  | "SANDBOX_REQUEST_PENDING"
  | "SANDBOX_LEASE_ACTIVE"
  | "SANDBOX_LEASE_NOT_FOUND"
  | "SANDBOX_DESTROYED";

export class SandboxSchedulerError extends Error {
  readonly code: SandboxSchedulerErrorCode;
  readonly status: number;

  constructor(code: SandboxSchedulerErrorCode, status: number, message: string) {
    super(message);
    this.name = "SandboxSchedulerError";
    this.code = code;
    this.status = status;
  }
}

export interface SandboxSchedulerPolicy {
  maxConcurrentRunning: number;
  idleFreezeSeconds: number;
  freezeHibernateSeconds: number;
  memoryPressureReclaimEnabled: boolean;
  updatedAt: string;
}

export interface SandboxSchedulerPolicyUpdate {
  maxConcurrentRunning?: number;
  idleFreezeSeconds?: number;
  freezeHibernateSeconds?: number;
  memoryPressureReclaimEnabled?: boolean;
}

export interface SandboxScheduledInstanceView {
  sandboxId: string;
  starcoreId: string | null;
  displayName: string | null;
  physicalState: SandboxPhysicalState;
  schedulingState: SandboxSchedulingState;
  slotHeld: boolean;
  reclaimLaneHeld: boolean;
  reclaimLocked: boolean;
  reclaimReason: SandboxReclaimReason | null;
  reclaimStartedAtMs: number | null;
  reclaimStartedAt: string | null;
  activeLeaseCount: number;
  reconfigurationRequired: boolean;
  adminInterventionRequired: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastActivityAtMs: number | null;
  lastActivityAt: string | null;
  idleSinceMs: number | null;
  idleSince: string | null;
  frozenAtMs: number | null;
  frozenAt: string | null;
  hibernatedAtMs: number | null;
  hibernatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SchedulerRequestView {
  queueSeq: number;
  requestId: string;
  sandboxId: string;
  starcoreId: string | null;
  kind: SchedulerRequestKind;
  operation: string;
  durableTicket: boolean;
  schedulerEpoch: string;
  status: SchedulerRequestStatus;
  execDispatched: boolean;
  leaseId: string | null;
  queuedAtMs: number;
  queuedAt: string;
  startedAtMs: number | null;
  startedAt: string | null;
  finishedAtMs: number | null;
  finishedAt: string | null;
  failureCode: string | null;
  failureReason: string | null;
  updatedAt: string;
}

export interface SchedulerLeaseView {
  leaseId: string;
  sandboxId: string;
  requestId: string | null;
  schedulerEpoch: string;
  purpose: string | null;
  status: SchedulerLeaseStatus;
  acquiredAtMs: number;
  acquiredAt: string;
  releasedAtMs: number | null;
  releasedAt: string | null;
  releaseReason: string | null;
}

export interface SandboxAgentOwnershipView {
  sandboxId: string;
  ownerAgentId: string;
  providerStarcoreId: string;
  storageStarcoreId: string | null;
  createdByChannel: string;
  createdByConversationId: string | null;
  createdByRequestId: string | null;
  displayName: string | null;
  purpose: string | null;
  createdAtMs: number;
  createdAt: string;
  lastUsedAtMs: number;
  lastUsedAt: string;
  destroyedAtMs: number | null;
  destroyedAt: string | null;
}

/**
 * S2.2 reserved candidate evaluation snapshot (read-only in S2.1; no background timer is started in S2.1).
 */
export interface SandboxLifecycleRetentionCandidates {
  evaluatedAtMs: number;
  evaluatedAt: string;
  policy: SandboxSchedulerPolicy;
  idleFreezeCandidates: {
    sandboxId: string;
    idleSince: string;
    idleDurationMs: number;
  }[];
  freezeHibernateCandidates: {
    sandboxId: string;
    frozenAt: string;
    frozenDurationMs: number;
  }[];
}

/**
 * S2.2 reserved plug-in interface for memory-pressure reclamation (no concrete memory threshold active in S2.1).
 */
export interface SandboxMemoryPressureContext {
  evaluatedAtMs: number;
  policy: SandboxSchedulerPolicy;
  instances: readonly SandboxScheduledInstanceView[];
  observedFrozenMemoryBytesBySandbox?: Readonly<Record<string, number | null>>;
  hostAvailableMemoryBytes?: number | null;
}

export interface SandboxMemoryPressureStrategy {
  /**
   * Returns ordered `sandboxId`s of `frozen` sandboxes eligible to be stopped (`hibernated`) under memory pressure.
   * Must NEVER return any sandbox with `activeLeaseCount > 0` or `schedulingState !== "frozen"`.
   */
  selectFrozenReclaimTargets(context: SandboxMemoryPressureContext): readonly string[];
}

export interface EpochCrashReconciliationSummary {
  interruptedLeaseCount: number;
  unknownOutcomeRequestIds: string[];
  interruptedRequestIds: string[];
  retainedQueuedRequestIds: string[];
}

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,95}$/;
const ALLOWED_POLICY_KEYS = new Set([
  "maxConcurrentRunning",
  "idleFreezeSeconds",
  "freezeHibernateSeconds",
  "memoryPressureReclaimEnabled",
]);

function sanitizeSchedulerText(raw: string | null | undefined, maxBytes = 1024): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)\s*[=:]\s*)([^\s,;'"`]+)/gi, "$1[REDACTED]")
    .replace(/\b[0-9a-f]{48,128}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;
  let out = "";
  let used = 0;
  for (const ch of cleaned) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes - 3) break;
    out += ch;
    used += b;
  }
  return `${out}...`;
}

export function validateSchedulerRequestId(raw: unknown): string {
  if (raw === undefined) return `sreq-${randomUUID()}`;
  if (typeof raw !== "string" || !REQUEST_ID_RE.test(raw.trim())) {
    throw new SandboxSchedulerError(
      "SANDBOX_INVALID_INPUT",
      400,
      "无效的调度请求标识（仅允许 4–96 位字母、数字、连字符与下划线）。",
    );
  }
  return raw.trim();
}

export function hasSandboxSchedulerTables(db: DatabaseSync): boolean {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
        'sandbox_scheduler_policy',
        'sandbox_scheduler_instances',
        'sandbox_scheduler_requests',
        'sandbox_scheduler_leases'
      )`,
    )
    .all();
  return rows.length === 4;
}

export function installSandboxSchedulerTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sandbox_scheduler_policy(
      id INTEGER PRIMARY KEY CHECK(id = 1),
      max_concurrent_running INTEGER NOT NULL CHECK(max_concurrent_running >= 1 AND max_concurrent_running <= 64),
      idle_freeze_seconds INTEGER NOT NULL CHECK(idle_freeze_seconds >= 10 AND idle_freeze_seconds <= 86400),
      freeze_hibernate_seconds INTEGER NOT NULL CHECK(freeze_hibernate_seconds >= 30 AND freeze_hibernate_seconds <= 604800),
      memory_pressure_reclaim_enabled INTEGER NOT NULL DEFAULT 1 CHECK(memory_pressure_reclaim_enabled IN (0, 1)),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sandbox_scheduler_instances(
      sandbox_id TEXT PRIMARY KEY,
      starcore_id TEXT,
      display_name TEXT,
      physical_state TEXT NOT NULL CHECK(physical_state IN ('absent','created','running','frozen','stopped','destroyed','error','unknown')),
      scheduling_state TEXT NOT NULL CHECK(scheduling_state IN (
        'provisioning','activating','running','freezing','frozen','stopping','hibernated','destroying','destroyed','quarantined','degraded_unknown'
      )),
      slot_held INTEGER NOT NULL DEFAULT 0 CHECK(slot_held IN (0, 1)),
      reclaim_lane_held INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_lane_held IN (0, 1)),
      reclaim_locked INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_locked IN (0, 1)),
      reclaim_reason TEXT CHECK(reclaim_reason IS NULL OR reclaim_reason IN ('policy_hibernate','policy_pressure','manual')),
      reclaim_started_at_ms INTEGER,
      reclaim_started_at TEXT,
      active_lease_count INTEGER NOT NULL DEFAULT 0 CHECK(active_lease_count >= 0),
      reconfiguration_required INTEGER NOT NULL DEFAULT 0 CHECK(reconfiguration_required IN (0, 1)),
      admin_intervention_required INTEGER NOT NULL DEFAULT 0 CHECK(admin_intervention_required IN (0, 1)),
      last_error_code TEXT,
      last_error_message TEXT,
      last_activity_at_ms INTEGER,
      last_activity_at TEXT,
      idle_since_ms INTEGER,
      idle_since TEXT,
      frozen_at_ms INTEGER,
      frozen_at TEXT,
      hibernated_at_ms INTEGER,
      hibernated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sandbox_scheduler_instances_slot ON sandbox_scheduler_instances(slot_held, scheduling_state);
    CREATE INDEX IF NOT EXISTS sandbox_scheduler_instances_starcore ON sandbox_scheduler_instances(starcore_id, scheduling_state);
  `);

  const existingColumns = new Set(
    (db.prepare("PRAGMA table_info(sandbox_scheduler_instances)").all() as { name?: string }[])
      .map((col) => col.name)
      .filter((name): name is string => typeof name === "string"),
  );
  if (!existingColumns.has("reclaim_lane_held")) {
    db.exec(
      "ALTER TABLE sandbox_scheduler_instances ADD COLUMN reclaim_lane_held INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_lane_held IN (0, 1))",
    );
  }
  if (!existingColumns.has("reclaim_locked")) {
    db.exec(
      "ALTER TABLE sandbox_scheduler_instances ADD COLUMN reclaim_locked INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_locked IN (0, 1))",
    );
  }
  if (!existingColumns.has("reclaim_reason")) {
    db.exec(
      "ALTER TABLE sandbox_scheduler_instances ADD COLUMN reclaim_reason TEXT CHECK(reclaim_reason IS NULL OR reclaim_reason IN ('policy_hibernate','policy_pressure','manual'))",
    );
  }
  if (!existingColumns.has("reclaim_started_at_ms")) {
    db.exec("ALTER TABLE sandbox_scheduler_instances ADD COLUMN reclaim_started_at_ms INTEGER");
  }
  if (!existingColumns.has("reclaim_started_at")) {
    db.exec("ALTER TABLE sandbox_scheduler_instances ADD COLUMN reclaim_started_at TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS sandbox_scheduler_instances_reclaim ON sandbox_scheduler_instances(reclaim_lane_held, reclaim_locked)",
  );

  db.exec(`

    CREATE TABLE IF NOT EXISTS sandbox_scheduler_requests(
      queue_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL UNIQUE,
      sandbox_id TEXT NOT NULL,
      starcore_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('execute','lease','slot_ticket','lifecycle')),
      operation TEXT NOT NULL,
      durable_ticket INTEGER NOT NULL DEFAULT 0 CHECK(durable_ticket IN (0, 1)),
      scheduler_epoch TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN (
        'queued','preparing','executing','succeeded','failed','cancelled','interrupted','unknown_outcome'
      )),
      exec_dispatched INTEGER NOT NULL DEFAULT 0 CHECK(exec_dispatched IN (0, 1)),
      lease_id TEXT,
      queued_at_ms INTEGER NOT NULL,
      queued_at TEXT NOT NULL,
      started_at_ms INTEGER,
      started_at TEXT,
      finished_at_ms INTEGER,
      finished_at TEXT,
      failure_code TEXT,
      failure_reason TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sandbox_scheduler_requests_fifo ON sandbox_scheduler_requests(status, queue_seq ASC);
    CREATE INDEX IF NOT EXISTS sandbox_scheduler_requests_sandbox ON sandbox_scheduler_requests(sandbox_id, status, queue_seq ASC);

    CREATE TABLE IF NOT EXISTS sandbox_scheduler_leases(
      lease_id TEXT PRIMARY KEY,
      sandbox_id TEXT NOT NULL,
      request_id TEXT,
      scheduler_epoch TEXT NOT NULL,
      purpose TEXT,
      status TEXT NOT NULL CHECK(status IN ('active','released','revoked','interrupted')),
      acquired_at_ms INTEGER NOT NULL,
      acquired_at TEXT NOT NULL,
      released_at_ms INTEGER,
      released_at TEXT,
      release_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS sandbox_scheduler_leases_active ON sandbox_scheduler_leases(sandbox_id, status);

    CREATE TABLE IF NOT EXISTS sandbox_agent_ownership(
      sandbox_id TEXT PRIMARY KEY,
      owner_agent_id TEXT NOT NULL,
      provider_starcore_id TEXT NOT NULL,
      storage_starcore_id TEXT,
      created_by_channel TEXT NOT NULL,
      created_by_conversation_id TEXT,
      created_by_request_id TEXT,
      display_name TEXT,
      purpose TEXT,
      created_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at_ms INTEGER NOT NULL,
      last_used_at TEXT NOT NULL,
      destroyed_at_ms INTEGER,
      destroyed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS sandbox_agent_ownership_owner
      ON sandbox_agent_ownership(owner_agent_id, provider_starcore_id, destroyed_at_ms, last_used_at_ms DESC);
  `);
}

type RawPolicyRow = {
  max_concurrent_running: number;
  idle_freeze_seconds: number;
  freeze_hibernate_seconds: number;
  memory_pressure_reclaim_enabled: number;
  updated_at: string;
};

type RawInstanceRow = {
  sandbox_id: string;
  starcore_id: string | null;
  display_name: string | null;
  physical_state: SandboxPhysicalState;
  scheduling_state: SandboxSchedulingState;
  slot_held: number;
  reclaim_lane_held: number;
  reclaim_locked: number;
  reclaim_reason: SandboxReclaimReason | null;
  reclaim_started_at_ms: number | null;
  reclaim_started_at: string | null;
  active_lease_count: number;
  reconfiguration_required: number;
  admin_intervention_required: number;
  last_error_code: string | null;
  last_error_message: string | null;
  last_activity_at_ms: number | null;
  last_activity_at: string | null;
  idle_since_ms: number | null;
  idle_since: string | null;
  frozen_at_ms: number | null;
  frozen_at: string | null;
  hibernated_at_ms: number | null;
  hibernated_at: string | null;
  created_at: string;
  updated_at: string;
};

type RawRequestRow = {
  queue_seq: number;
  request_id: string;
  sandbox_id: string;
  starcore_id: string | null;
  kind: SchedulerRequestKind;
  operation: string;
  durable_ticket: number;
  scheduler_epoch: string;
  status: SchedulerRequestStatus;
  exec_dispatched: number;
  lease_id: string | null;
  queued_at_ms: number;
  queued_at: string;
  started_at_ms: number | null;
  started_at: string | null;
  finished_at_ms: number | null;
  finished_at: string | null;
  failure_code: string | null;
  failure_reason: string | null;
  updated_at: string;
};

type RawLeaseRow = {
  lease_id: string;
  sandbox_id: string;
  request_id: string | null;
  scheduler_epoch: string;
  purpose: string | null;
  status: SchedulerLeaseStatus;
  acquired_at_ms: number;
  acquired_at: string;
  released_at_ms: number | null;
  released_at: string | null;
  release_reason: string | null;
};

function mapInstanceRow(row: RawInstanceRow): SandboxScheduledInstanceView {
  return {
    sandboxId: row.sandbox_id,
    starcoreId: row.starcore_id,
    displayName: row.display_name,
    physicalState: row.physical_state,
    schedulingState: row.scheduling_state,
    slotHeld: row.slot_held === 1,
    reclaimLaneHeld: row.reclaim_lane_held === 1,
    reclaimLocked: row.reclaim_locked === 1,
    reclaimReason: row.reclaim_reason ?? null,
    reclaimStartedAtMs: row.reclaim_started_at_ms ?? null,
    reclaimStartedAt: row.reclaim_started_at ?? null,
    activeLeaseCount: row.active_lease_count,
    reconfigurationRequired: row.reconfiguration_required === 1,
    adminInterventionRequired: row.admin_intervention_required === 1,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    lastActivityAtMs: row.last_activity_at_ms,
    lastActivityAt: row.last_activity_at,
    idleSinceMs: row.idle_since_ms,
    idleSince: row.idle_since,
    frozenAtMs: row.frozen_at_ms,
    frozenAt: row.frozen_at,
    hibernatedAtMs: row.hibernated_at_ms,
    hibernatedAt: row.hibernated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRequestRow(row: RawRequestRow): SchedulerRequestView {
  return {
    queueSeq: row.queue_seq,
    requestId: row.request_id,
    sandboxId: row.sandbox_id,
    starcoreId: row.starcore_id,
    kind: row.kind,
    operation: row.operation,
    durableTicket: row.durable_ticket === 1,
    schedulerEpoch: row.scheduler_epoch,
    status: row.status,
    execDispatched: row.exec_dispatched === 1,
    leaseId: row.lease_id,
    queuedAtMs: row.queued_at_ms,
    queuedAt: row.queued_at,
    startedAtMs: row.started_at_ms,
    startedAt: row.started_at,
    finishedAtMs: row.finished_at_ms,
    finishedAt: row.finished_at,
    failureCode: row.failure_code,
    failureReason: row.failure_reason,
    updatedAt: row.updated_at,
  };
}

function mapLeaseRow(row: RawLeaseRow): SchedulerLeaseView {
  return {
    leaseId: row.lease_id,
    sandboxId: row.sandbox_id,
    requestId: row.request_id,
    schedulerEpoch: row.scheduler_epoch,
    purpose: row.purpose,
    status: row.status,
    acquiredAtMs: row.acquired_at_ms,
    acquiredAt: row.acquired_at,
    releasedAtMs: row.released_at_ms,
    releasedAt: row.released_at,
    releaseReason: row.release_reason,
  };
}

export class SandboxSchedulerStore {
  private txDepth = 0;

  constructor(
    private readonly db: DatabaseSync,
    initialNowMs = Date.now(),
  ) {
    installSandboxSchedulerTables(this.db);
    this.ensureDefaultPolicy(initialNowMs);
  }

  inTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore secondary rollback failure when SQLite already rolled back.
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  private ensureDefaultPolicy(nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sandbox_scheduler_policy(
          id, max_concurrent_running, idle_freeze_seconds, freeze_hibernate_seconds, memory_pressure_reclaim_enabled, updated_at
        ) VALUES (1, ?, ?, ?, 1, ?)`,
      )
      .run(DEFAULT_MAX_CONCURRENT_RUNNING, DEFAULT_IDLE_FREEZE_SECONDS, DEFAULT_FREEZE_HIBERNATE_SECONDS, nowIso);
  }

  getPolicy(): SandboxSchedulerPolicy {
    const row = this.db
      .prepare(
        `SELECT max_concurrent_running, idle_freeze_seconds, freeze_hibernate_seconds, memory_pressure_reclaim_enabled, updated_at
         FROM sandbox_scheduler_policy WHERE id = 1`,
      )
      .get() as RawPolicyRow | undefined;
    if (!row) {
      this.ensureDefaultPolicy(Date.now());
      return this.getPolicy();
    }
    return {
      maxConcurrentRunning: row.max_concurrent_running,
      idleFreezeSeconds: row.idle_freeze_seconds,
      freezeHibernateSeconds: row.freeze_hibernate_seconds,
      memoryPressureReclaimEnabled: row.memory_pressure_reclaim_enabled === 1,
      updatedAt: row.updated_at,
    };
  }

  updatePolicy(patch: SandboxSchedulerPolicyUpdate, nowMs: number): SandboxSchedulerPolicy {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "调度策略更新参数必须为对象。");
    }
    for (const k of Object.keys(patch)) {
      if (!ALLOWED_POLICY_KEYS.has(k)) {
        throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, `未知的调度策略配置项：${k}`);
      }
    }

    return this.inTransaction(() => {
      const cur = this.getPolicy();
      const maxConcurrentRunning =
        patch.maxConcurrentRunning !== undefined ? patch.maxConcurrentRunning : cur.maxConcurrentRunning;
      const idleFreezeSeconds = patch.idleFreezeSeconds !== undefined ? patch.idleFreezeSeconds : cur.idleFreezeSeconds;
      const freezeHibernateSeconds =
        patch.freezeHibernateSeconds !== undefined ? patch.freezeHibernateSeconds : cur.freezeHibernateSeconds;
      const memoryPressureReclaimEnabled =
        patch.memoryPressureReclaimEnabled !== undefined
          ? patch.memoryPressureReclaimEnabled
          : cur.memoryPressureReclaimEnabled;

      if (
        typeof maxConcurrentRunning !== "number" ||
        !Number.isSafeInteger(maxConcurrentRunning) ||
        maxConcurrentRunning < 1 ||
        maxConcurrentRunning > MAX_CONCURRENT_RUNNING_CEILING
      ) {
        throw new SandboxSchedulerError(
          "SANDBOX_POLICY_INVALID",
          400,
          `最大并行运行沙盒数必须为 1–${MAX_CONCURRENT_RUNNING_CEILING} 的整数。`,
        );
      }
      if (
        typeof idleFreezeSeconds !== "number" ||
        !Number.isSafeInteger(idleFreezeSeconds) ||
        idleFreezeSeconds < MIN_IDLE_FREEZE_SECONDS ||
        idleFreezeSeconds > MAX_IDLE_FREEZE_SECONDS
      ) {
        throw new SandboxSchedulerError(
          "SANDBOX_POLICY_INVALID",
          400,
          `空闲冻结时间必须为 ${MIN_IDLE_FREEZE_SECONDS}–${MAX_IDLE_FREEZE_SECONDS} 秒的整数。`,
        );
      }
      if (
        typeof freezeHibernateSeconds !== "number" ||
        !Number.isSafeInteger(freezeHibernateSeconds) ||
        freezeHibernateSeconds < MIN_FREEZE_HIBERNATE_SECONDS ||
        freezeHibernateSeconds > MAX_FREEZE_HIBERNATE_SECONDS
      ) {
        throw new SandboxSchedulerError(
          "SANDBOX_POLICY_INVALID",
          400,
          `冻结后休眠时间必须为 ${MIN_FREEZE_HIBERNATE_SECONDS}–${MAX_FREEZE_HIBERNATE_SECONDS} 秒的整数。`,
        );
      }
      if (typeof memoryPressureReclaimEnabled !== "boolean") {
        throw new SandboxSchedulerError("SANDBOX_POLICY_INVALID", 400, "内存压力回收开关必须为布尔值。");
      }

      const nowIso = new Date(nowMs).toISOString();
      this.db
        .prepare(
          `UPDATE sandbox_scheduler_policy
           SET max_concurrent_running = ?, idle_freeze_seconds = ?, freeze_hibernate_seconds = ?,
               memory_pressure_reclaim_enabled = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(
          maxConcurrentRunning,
          idleFreezeSeconds,
          freezeHibernateSeconds,
          memoryPressureReclaimEnabled ? 1 : 0,
          nowIso,
        );
      return this.getPolicy();
    });
  }

  countOccupiedSlots(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sandbox_scheduler_instances WHERE slot_held = 1")
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countOccupiedReclaimLanes(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sandbox_scheduler_instances WHERE reclaim_lane_held = 1")
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listReclaimLaneHolders(): SandboxScheduledInstanceView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sandbox_scheduler_instances
         WHERE reclaim_lane_held = 1
         ORDER BY COALESCE(reclaim_started_at_ms, 0) ASC, sandbox_id ASC`,
      )
      .all() as RawInstanceRow[];
    return rows.map(mapInstanceRow);
  }

  getInstance(sandboxId: string): SandboxScheduledInstanceView | null {
    const validId = validateSandboxId(sandboxId);
    const row = this.db
      .prepare("SELECT * FROM sandbox_scheduler_instances WHERE sandbox_id = ?")
      .get(validId) as RawInstanceRow | undefined;
    return row ? mapInstanceRow(row) : null;
  }

  listInstances(options?: { includeDestroyed?: boolean; starcoreId?: string }): SandboxScheduledInstanceView[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (!options?.includeDestroyed) {
      clauses.push("scheduling_state <> 'destroyed'");
    }
    if (options?.starcoreId) {
      clauses.push("starcore_id = ?");
      params.push(options.starcoreId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sandbox_scheduler_instances ${whereSql} ORDER BY created_at ASC, sandbox_id ASC`)
      .all(...params) as RawInstanceRow[];
    return rows.map(mapInstanceRow);
  }

  upsertInstance(
    params: {
      sandboxId: string;
      starcoreId?: string | null;
      displayName?: string | null;
      physicalState: SandboxPhysicalState;
      schedulingState: SandboxSchedulingState;
      slotHeld: boolean;
      reclaimLaneHeld?: boolean;
      reclaimLocked?: boolean;
      reclaimReason?: SandboxReclaimReason | null;
      reclaimStartedAtMs?: number | null;
      reconfigurationRequired?: boolean;
      adminInterventionRequired?: boolean;
      lastErrorCode?: string | null;
      lastErrorMessage?: string | null;
      lastActivityAtMs?: number | null;
      idleSinceMs?: number | null;
      frozenAtMs?: number | null;
      hibernatedAtMs?: number | null;
    },
    nowMs: number,
  ): SandboxScheduledInstanceView {
    const validId = validateSandboxId(params.sandboxId);
    const nowIso = new Date(nowMs).toISOString();
    const toIso = (ms: number | null | undefined): string | null =>
      typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;

    return this.inTransaction(() => {
      const existing = this.getInstance(validId);
      const activeLeases = this.countActiveLeasesForSandbox(validId);

      const starcoreId = params.starcoreId !== undefined ? params.starcoreId : (existing?.starcoreId ?? null);
      const displayName = params.displayName !== undefined ? params.displayName : (existing?.displayName ?? null);
      const reconfigurationRequired =
        params.reconfigurationRequired !== undefined
          ? params.reconfigurationRequired
          : (existing?.reconfigurationRequired ?? false);
      const adminInterventionRequired =
        params.adminInterventionRequired !== undefined
          ? params.adminInterventionRequired
          : (existing?.adminInterventionRequired ?? false);
      const lastErrorCode =
        params.lastErrorCode !== undefined ? sanitizeSchedulerText(params.lastErrorCode, 128) : (existing?.lastErrorCode ?? null);
      const lastErrorMessage =
        params.lastErrorMessage !== undefined
          ? sanitizeSchedulerText(params.lastErrorMessage, 1024)
          : (existing?.lastErrorMessage ?? null);
      const lastActivityAtMs =
        params.lastActivityAtMs !== undefined ? params.lastActivityAtMs : (existing?.lastActivityAtMs ?? null);
      const idleSinceMs =
        activeLeases > 0
          ? null
          : params.idleSinceMs !== undefined
            ? params.idleSinceMs
            : (existing?.idleSinceMs ?? null);
      const frozenAtMs = params.frozenAtMs !== undefined ? params.frozenAtMs : (existing?.frozenAtMs ?? null);
      const hibernatedAtMs =
        params.hibernatedAtMs !== undefined ? params.hibernatedAtMs : (existing?.hibernatedAtMs ?? null);
      const reclaimLaneHeld =
        params.reclaimLaneHeld !== undefined ? params.reclaimLaneHeld : (existing?.reclaimLaneHeld ?? false);
      const reclaimLocked =
        !reclaimLaneHeld
          ? false
          : params.reclaimLocked !== undefined
            ? params.reclaimLocked
            : (existing?.reclaimLocked ?? false);
      const reclaimReason =
        !reclaimLaneHeld
          ? null
          : params.reclaimReason !== undefined
            ? params.reclaimReason
            : (existing?.reclaimReason ?? null);
      const reclaimStartedAtMs =
        !reclaimLaneHeld
          ? null
          : params.reclaimStartedAtMs !== undefined
            ? params.reclaimStartedAtMs
            : (existing?.reclaimStartedAtMs ?? null);
      const createdAt = existing?.createdAt ?? nowIso;

      this.db
        .prepare(
          `INSERT INTO sandbox_scheduler_instances(
            sandbox_id, starcore_id, display_name, physical_state, scheduling_state,
            slot_held, reclaim_lane_held, reclaim_locked, reclaim_reason, reclaim_started_at_ms, reclaim_started_at,
            active_lease_count, reconfiguration_required, admin_intervention_required,
            last_error_code, last_error_message,
            last_activity_at_ms, last_activity_at,
            idle_since_ms, idle_since,
            frozen_at_ms, frozen_at,
            hibernated_at_ms, hibernated_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(sandbox_id) DO UPDATE SET
            starcore_id = excluded.starcore_id,
            display_name = excluded.display_name,
            physical_state = excluded.physical_state,
            scheduling_state = excluded.scheduling_state,
            slot_held = excluded.slot_held,
            reclaim_lane_held = excluded.reclaim_lane_held,
            reclaim_locked = excluded.reclaim_locked,
            reclaim_reason = excluded.reclaim_reason,
            reclaim_started_at_ms = excluded.reclaim_started_at_ms,
            reclaim_started_at = excluded.reclaim_started_at,
            active_lease_count = excluded.active_lease_count,
            reconfiguration_required = excluded.reconfiguration_required,
            admin_intervention_required = excluded.admin_intervention_required,
            last_error_code = excluded.last_error_code,
            last_error_message = excluded.last_error_message,
            last_activity_at_ms = excluded.last_activity_at_ms,
            last_activity_at = excluded.last_activity_at,
            idle_since_ms = excluded.idle_since_ms,
            idle_since = excluded.idle_since,
            frozen_at_ms = excluded.frozen_at_ms,
            frozen_at = excluded.frozen_at,
            hibernated_at_ms = excluded.hibernated_at_ms,
            hibernated_at = excluded.hibernated_at,
            updated_at = excluded.updated_at`,
        )
        .run(
          validId,
          starcoreId,
          displayName,
          params.physicalState,
          params.schedulingState,
          params.slotHeld ? 1 : 0,
          reclaimLaneHeld ? 1 : 0,
          reclaimLocked ? 1 : 0,
          reclaimReason,
          reclaimStartedAtMs,
          toIso(reclaimStartedAtMs),
          activeLeases,
          reconfigurationRequired ? 1 : 0,
          adminInterventionRequired ? 1 : 0,
          lastErrorCode,
          lastErrorMessage,
          lastActivityAtMs,
          toIso(lastActivityAtMs),
          idleSinceMs,
          toIso(idleSinceMs),
          frozenAtMs,
          toIso(frozenAtMs),
          hibernatedAtMs,
          toIso(hibernatedAtMs),
          createdAt,
          nowIso,
        );

      return this.getInstance(validId)!;
    });
  }

  /**
   * Atomically attempts to reserve or reuse 1 running slot for `sandboxId`.
   * - If `sandboxId` ALREADY holds a slot (`slot_held === 1`), returns `{ granted: true, reusedExistingSlot: true }`
   *   without increasing `occupiedSlots` (even during natural drain!).
   * - Otherwise, reserves a slot ONLY when `occupiedSlots < policy.maxConcurrentRunning`.
   */
  tryReserveRunningSlot(
    params: {
      sandboxId: string;
      starcoreId?: string | null;
      displayName?: string | null;
      targetSchedulingState: "provisioning" | "activating" | "running";
      knownPhysicalState?: SandboxPhysicalState;
    },
    nowMs: number,
  ): { granted: boolean; reusedExistingSlot: boolean; occupiedSlots: number; maxConcurrentRunning: number } {
    const validId = validateSandboxId(params.sandboxId);
    return this.inTransaction(() => {
      const policy = this.getPolicy();
      const existing = this.getInstance(validId);

      if (existing?.adminInterventionRequired || existing?.schedulingState === "quarantined") {
        throw new SandboxSchedulerError(
          "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
          423,
          existing.lastErrorMessage ?? `沙盒 ${validId} 当前处于安全隔离状态，需管理员修复后方可调度。`,
        );
      }

      // Never issue or reuse a business running slot while a sandbox is stopping/locked in the independent reclaim lane!
      if (existing?.reclaimLaneHeld || existing?.schedulingState === "stopping") {
        const occupied = this.countOccupiedSlots();
        return {
          granted: false,
          reusedExistingSlot: false,
          occupiedSlots: occupied,
          maxConcurrentRunning: policy.maxConcurrentRunning,
        };
      }

      if (existing?.slotHeld) {
        const occupied = this.countOccupiedSlots();
        return {
          granted: true,
          reusedExistingSlot: true,
          occupiedSlots: occupied,
          maxConcurrentRunning: policy.maxConcurrentRunning,
        };
      }

      const occupied = this.countOccupiedSlots();
      if (occupied >= policy.maxConcurrentRunning) {
        return {
          granted: false,
          reusedExistingSlot: false,
          occupiedSlots: occupied,
          maxConcurrentRunning: policy.maxConcurrentRunning,
        };
      }

      this.upsertInstance(
        {
          sandboxId: validId,
          ...(params.starcoreId !== undefined ? { starcoreId: params.starcoreId } : {}),
          ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
          physicalState: params.knownPhysicalState ?? existing?.physicalState ?? "absent",
          schedulingState: params.targetSchedulingState,
          slotHeld: true,
          idleSinceMs: null,
        },
        nowMs,
      );

      return {
        granted: true,
        reusedExistingSlot: false,
        occupiedSlots: occupied + 1,
        maxConcurrentRunning: policy.maxConcurrentRunning,
      };
    });
  }

  /**
   * Atomically reserves the single global Reclaim Lane (`MAX_CONCURRENT_RECLAIMS = 1`) exclusively for controlled
   * physical stopping of a `frozen` sandbox without consuming any business running slot (`slot_held` stays `0`).
   * Rejects if the target holds active leases, is quarantined, has pending activation requests (for automated reclaim),
   * or if the reclaim lane is already occupied or conservatively locked by an unverified stop failure.
   */
  tryReserveReclaimLane(
    params: {
      sandboxId: string;
      starcoreId?: string | null;
      displayName?: string | null;
      reason: SandboxReclaimReason;
      knownPhysicalState: SandboxPhysicalState;
      disallowPendingRequests: boolean;
    },
    nowMs: number,
  ): {
    granted: boolean;
    deferredByPendingRequest: boolean;
    occupiedReclaims: number;
    locked: boolean;
    holderSandboxId: string | null;
  } {
    const validId = validateSandboxId(params.sandboxId);
    return this.inTransaction(() => {
      const existing = this.getInstance(validId);
      if (existing?.adminInterventionRequired || existing?.schedulingState === "quarantined") {
        throw new SandboxSchedulerError(
          "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
          423,
          existing.lastErrorMessage ?? `沙盒 ${validId} 当前处于安全隔离锁定状态，禁止执行普通资源回收。`,
        );
      }

      const activeLeases = this.countActiveLeasesForSandbox(validId);
      if (activeLeases > 0) {
        throw new SandboxSchedulerError(
          "SANDBOX_LEASE_ACTIVE",
          409,
          `沙盒 ${validId} 当前持有 ${activeLeases} 个有效执行租约，禁止进入回收停机通道。`,
        );
      }

      if (params.disallowPendingRequests) {
        const pendingRow = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sandbox_scheduler_requests WHERE sandbox_id = ? AND status IN ('queued', 'preparing')",
          )
          .get(validId) as { cnt: number } | undefined;
        if (Number(pendingRow?.cnt ?? 0) > 0) {
          const holders = this.listReclaimLaneHolders();
          return {
            granted: false,
            deferredByPendingRequest: true,
            occupiedReclaims: holders.length,
            locked: holders.some((h) => h.reclaimLocked),
            holderSandboxId: holders[0]?.sandboxId ?? null,
          };
        }
      }

      if (existing?.slotHeld) {
        throw new SandboxSchedulerError(
          "SANDBOX_INVALID_STATE",
          409,
          `沙盒 ${validId} 当前持有普通业务运行槽位，禁止混用冻结回收通道。`,
        );
      }

      const holders = this.listReclaimLaneHolders();
      if (holders.length >= MAX_CONCURRENT_RECLAIMS) {
        return {
          granted: false,
          deferredByPendingRequest: false,
          occupiedReclaims: holders.length,
          locked: holders.some((h) => h.reclaimLocked),
          holderSandboxId: holders[0]?.sandboxId ?? null,
        };
      }

      this.upsertInstance(
        {
          sandboxId: validId,
          ...(params.starcoreId !== undefined ? { starcoreId: params.starcoreId } : {}),
          ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
          physicalState: params.knownPhysicalState,
          schedulingState: "stopping",
          slotHeld: false,
          reclaimLaneHeld: true,
          reclaimLocked: false,
          reclaimReason: params.reason,
          reclaimStartedAtMs: nowMs,
          idleSinceMs: null,
        },
        nowMs,
      );

      return {
        granted: true,
        deferredByPendingRequest: false,
        occupiedReclaims: 1,
        locked: false,
        holderSandboxId: validId,
      };
    });
  }

  enqueueRequest(
    params: {
      requestId?: string;
      sandboxId: string;
      starcoreId?: string | null;
      kind: SchedulerRequestKind;
      operation: string;
      durableTicket?: boolean;
      schedulerEpoch: string;
    },
    nowMs: number,
  ): SchedulerRequestView {
    const validSandboxId = validateSandboxId(params.sandboxId);
    const requestId = validateSchedulerRequestId(params.requestId);
    const operation = sanitizeSchedulerText(params.operation, 128) ?? params.kind;
    const nowIso = new Date(nowMs).toISOString();

    return this.inTransaction(() => {
      const dup = this.getRequest(requestId);
      if (dup) {
        throw new SandboxSchedulerError("SANDBOX_INVALID_INPUT", 409, `调度请求标识 ${requestId} 已存在。`);
      }
      const queuedCountRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM sandbox_scheduler_requests WHERE status = 'queued'")
        .get() as { cnt: number } | undefined;
      if (Number(queuedCountRow?.cnt ?? 0) >= MAX_SCHEDULER_QUEUE_DEPTH) {
        throw new SandboxSchedulerError("SANDBOX_QUEUE_FULL", 429, "沙盒等待队列已达上限，请稍后重试。");
      }

      this.db
        .prepare(
          `INSERT INTO sandbox_scheduler_requests(
            request_id, sandbox_id, starcore_id, kind, operation, durable_ticket,
            scheduler_epoch, status, exec_dispatched, lease_id,
            queued_at_ms, queued_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, ?, ?, ?)`,
        )
        .run(
          requestId,
          validSandboxId,
          params.starcoreId ?? null,
          params.kind,
          operation,
          params.durableTicket ? 1 : 0,
          params.schedulerEpoch,
          nowMs,
          nowIso,
          nowIso,
        );

      return this.getRequest(requestId)!;
    });
  }

  getRequest(requestId: string): SchedulerRequestView | null {
    const row = this.db
      .prepare("SELECT * FROM sandbox_scheduler_requests WHERE request_id = ?")
      .get(requestId) as RawRequestRow | undefined;
    return row ? mapRequestRow(row) : null;
  }

  countRequests(options?: {
    sandboxId?: string;
    status?: readonly SchedulerRequestStatus[];
  }): number {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (options?.sandboxId) {
      clauses.push("sandbox_id = ?");
      params.push(validateSandboxId(options.sandboxId));
    }
    if (options?.status && options.status.length > 0) {
      clauses.push(`status IN (${options.status.map(() => "?").join(", ")})`);
      params.push(...options.status);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM sandbox_scheduler_requests ${whereSql}`)
      .get(...params) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listRequests(options?: {
    sandboxId?: string;
    status?: readonly SchedulerRequestStatus[];
    limit?: number;
    offset?: number;
    order?: "fifo" | "management";
  }): SchedulerRequestView[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (options?.sandboxId) {
      clauses.push("sandbox_id = ?");
      params.push(validateSandboxId(options.sandboxId));
    }
    if (options?.status && options.status.length > 0) {
      clauses.push(`status IN (${options.status.map(() => "?").join(", ")})`);
      params.push(...options.status);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      typeof options?.limit === "number" && Number.isSafeInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, 1000)
        : 500;
    const offset =
      typeof options?.offset === "number" && Number.isSafeInteger(options.offset) && options.offset > 0
        ? Math.min(options.offset, 100_000)
        : 0;
    const orderSql =
      options?.order === "management"
        ? "ORDER BY CASE WHEN status IN ('queued', 'preparing', 'executing') THEN 0 ELSE 1 END ASC, CASE WHEN status IN ('queued', 'preparing', 'executing') THEN queue_seq ELSE -queue_seq END ASC"
        : "ORDER BY queue_seq ASC";
    const rows = this.db
      .prepare(`SELECT * FROM sandbox_scheduler_requests ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as RawRequestRow[];
    return rows.map(mapRequestRow);
  }

  listQueuedRequestsFifo(): SchedulerRequestView[] {
    const rows = this.db
      .prepare("SELECT * FROM sandbox_scheduler_requests WHERE status = 'queued' ORDER BY queue_seq ASC")
      .all() as RawRequestRow[];
    return rows.map(mapRequestRow);
  }

  transitionRequestToPreparing(requestId: string, schedulerEpoch: string, nowMs: number): SchedulerRequestView | null {
    const nowIso = new Date(nowMs).toISOString();
    return this.inTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE sandbox_scheduler_requests
           SET status = 'preparing', scheduler_epoch = ?, started_at_ms = COALESCE(started_at_ms, ?),
               started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE request_id = ? AND status = 'queued'`,
        )
        .run(schedulerEpoch, nowMs, nowIso, nowIso, requestId);
      if (!res.changes) return null;
      return this.getRequest(requestId);
    });
  }

  markRequestExecuting(
    requestId: string,
    params: { leaseId: string | null; execDispatched: boolean },
    nowMs: number,
  ): SchedulerRequestView {
    const nowIso = new Date(nowMs).toISOString();
    return this.inTransaction(() => {
      this.db
        .prepare(
          `UPDATE sandbox_scheduler_requests
           SET status = 'executing', exec_dispatched = ?, lease_id = COALESCE(?, lease_id),
               started_at_ms = COALESCE(started_at_ms, ?), started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE request_id = ? AND status IN ('queued', 'preparing', 'executing')`,
        )
        .run(params.execDispatched ? 1 : 0, params.leaseId, nowMs, nowIso, nowIso, requestId);
      const updated = this.getRequest(requestId);
      if (!updated) {
        throw new SandboxSchedulerError("SANDBOX_REQUEST_NOT_FOUND", 404, `未找到调度请求 ${requestId}。`);
      }
      return updated;
    });
  }

  finalizeRequest(
    requestId: string,
    params: {
      status: "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown_outcome";
      failureCode?: string | null;
      failureReason?: string | null;
    },
    nowMs: number,
  ): SchedulerRequestView {
    const nowIso = new Date(nowMs).toISOString();
    const cleanCode = sanitizeSchedulerText(params.failureCode, 128);
    const cleanReason = sanitizeSchedulerText(params.failureReason, 1024);

    return this.inTransaction(() => {
      const cur = this.getRequest(requestId);
      if (!cur) {
        throw new SandboxSchedulerError("SANDBOX_REQUEST_NOT_FOUND", 404, `未找到调度请求 ${requestId}。`);
      }
      if (
        cur.status === "succeeded" ||
        cur.status === "failed" ||
        cur.status === "cancelled" ||
        cur.status === "interrupted" ||
        cur.status === "unknown_outcome"
      ) {
        return cur;
      }
      this.db
        .prepare(
          `UPDATE sandbox_scheduler_requests
           SET status = ?, failure_code = ?, failure_reason = ?,
               finished_at_ms = ?, finished_at = ?, updated_at = ?
           WHERE request_id = ?`,
        )
        .run(params.status, cleanCode, cleanReason, nowMs, nowIso, nowIso, requestId);
      this.pruneTerminalRequestsIfNeeded();
      return this.getRequest(requestId)!;
    });
  }

  /**
   * Atomically completes a pure `lifecycle` (`wake`/`start`) activation request once the container is confirmed
   * physically `running` and holding its business slot, without creating a transient `sandbox_scheduler_leases` row.
   */
  completeLifecycleActivation(
    params: { sandboxId: string; requestId: string },
    nowMs: number,
  ): SchedulerRequestView {
    const validSandboxId = validateSandboxId(params.sandboxId);
    const nowIso = new Date(nowMs).toISOString();
    return this.inTransaction(() => {
      const inst = this.getInstance(validSandboxId);
      if (!inst || !inst.slotHeld || inst.reclaimLaneHeld || inst.schedulingState !== "running") {
        throw new SandboxSchedulerError(
          "SANDBOX_INVALID_STATE",
          409,
          `沙盒 ${validSandboxId} 在完成唤醒/启动前状态已变更（${inst?.schedulingState ?? "absent"}）。`,
        );
      }

      const activeCount = this.countActiveLeasesForSandbox(validSandboxId);
      const nextIdleMs = activeCount === 0 ? (inst.idleSinceMs ?? nowMs) : null;
      const nextIdleIso = nextIdleMs !== null ? new Date(nextIdleMs).toISOString() : null;
      this.db
        .prepare(
          `UPDATE sandbox_scheduler_instances
           SET active_lease_count = ?, last_activity_at_ms = ?, last_activity_at = ?,
               idle_since_ms = ?, idle_since = ?, updated_at = ?
           WHERE sandbox_id = ?`,
        )
        .run(activeCount, nowMs, nowIso, nextIdleMs, nextIdleIso, nowIso, validSandboxId);

      this.db
        .prepare(
          `UPDATE sandbox_scheduler_requests
           SET started_at_ms = COALESCE(started_at_ms, ?), started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE request_id = ?`,
        )
        .run(nowMs, nowIso, nowIso, params.requestId);

      return this.finalizeRequest(params.requestId, { status: "succeeded" }, nowMs);
    });
  }

  private pruneTerminalRequestsIfNeeded(maxRetained = MAX_RETAINED_TERMINAL_REQUESTS): void {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM sandbox_scheduler_requests
         WHERE status IN ('succeeded', 'failed', 'cancelled', 'interrupted', 'unknown_outcome')`,
      )
      .get() as { cnt: number } | undefined;
    const count = Number(row?.cnt ?? 0);
    const excess = count - maxRetained;
    if (excess <= 0) return;

    // Never touch active ('queued' | 'preparing' | 'executing') rows, and prioritize keeping 'unknown_outcome' audit rows.
    this.db
      .prepare(
        `DELETE FROM sandbox_scheduler_requests
         WHERE request_id IN (
           SELECT request_id
           FROM sandbox_scheduler_requests
           WHERE status IN ('succeeded', 'failed', 'cancelled', 'interrupted', 'unknown_outcome')
           ORDER BY CASE WHEN status = 'unknown_outcome' THEN 1 ELSE 0 END ASC, queue_seq ASC
           LIMIT ?
         )`,
      )
      .run(excess);
  }

  private pruneTerminalLeasesIfNeeded(maxRetained = MAX_RETAINED_TERMINAL_LEASES): void {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM sandbox_scheduler_leases
         WHERE status IN ('released', 'revoked', 'interrupted')`,
      )
      .get() as { cnt: number } | undefined;
    const count = Number(row?.cnt ?? 0);
    const excess = count - maxRetained;
    if (excess <= 0) return;

    this.db
      .prepare(
        `DELETE FROM sandbox_scheduler_leases
         WHERE lease_id IN (
           SELECT lease_id
           FROM sandbox_scheduler_leases
           WHERE status IN ('released', 'revoked', 'interrupted')
           ORDER BY COALESCE(released_at_ms, acquired_at_ms) ASC, lease_id ASC
           LIMIT ?
         )`,
      )
      .run(excess);
  }

  countActiveLeasesForSandbox(sandboxId: string): number {
    const validId = validateSandboxId(sandboxId);
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sandbox_scheduler_leases WHERE sandbox_id = ? AND status = 'active'")
      .get(validId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getLease(leaseId: string): SchedulerLeaseView | null {
    const row = this.db
      .prepare("SELECT * FROM sandbox_scheduler_leases WHERE lease_id = ?")
      .get(leaseId) as RawLeaseRow | undefined;
    return row ? mapLeaseRow(row) : null;
  }

  listLeases(options?: { sandboxId?: string; activeOnly?: boolean }): SchedulerLeaseView[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options?.sandboxId) {
      clauses.push("sandbox_id = ?");
      params.push(validateSandboxId(options.sandboxId));
    }
    if (options?.activeOnly) {
      clauses.push("status = 'active'");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sandbox_scheduler_leases ${whereSql} ORDER BY acquired_at_ms ASC, lease_id ASC`)
      .all(...params) as RawLeaseRow[];
    return rows.map(mapLeaseRow);
  }

  /**
   * Atomically creates an active execution lease on a running sandbox, clears `idle_since` to `NULL`,
   * updates `last_activity_at`, and increments `active_lease_count`.
   */
  createLease(
    params: {
      leaseId?: string;
      sandboxId: string;
      requestId?: string | null;
      schedulerEpoch: string;
      purpose?: string | null;
    },
    nowMs: number,
  ): SchedulerLeaseView {
    const validSandboxId = validateSandboxId(params.sandboxId);
    const leaseId = params.leaseId ?? `slease-${randomUUID()}`;
    const nowIso = new Date(nowMs).toISOString();
    const cleanPurpose = sanitizeSchedulerText(params.purpose, 256);

    return this.inTransaction(() => {
      const inst = this.getInstance(validSandboxId);
      if (!inst || !inst.slotHeld || inst.reclaimLaneHeld || inst.schedulingState !== "running") {
        throw new SandboxSchedulerError(
          "SANDBOX_INVALID_STATE",
          409,
          `沙盒 ${validSandboxId} 当前未持有活跃运行槽位（状态：${inst?.schedulingState ?? "absent"}），无法签发执行租约。`,
        );
      }

      this.db
        .prepare(
          `INSERT INTO sandbox_scheduler_leases(
            lease_id, sandbox_id, request_id, scheduler_epoch, purpose, status, acquired_at_ms, acquired_at
          ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(leaseId, validSandboxId, params.requestId ?? null, params.schedulerEpoch, cleanPurpose, nowMs, nowIso);

      const activeCount = this.countActiveLeasesForSandbox(validSandboxId);
      this.db
        .prepare(
          `UPDATE sandbox_scheduler_instances
           SET active_lease_count = ?, last_activity_at_ms = ?, last_activity_at = ?,
               idle_since_ms = NULL, idle_since = NULL, updated_at = ?
           WHERE sandbox_id = ?`,
        )
        .run(activeCount, nowMs, nowIso, nowIso, validSandboxId);

      if (params.requestId) {
        this.db
          .prepare("UPDATE sandbox_scheduler_requests SET lease_id = ?, updated_at = ? WHERE request_id = ?")
          .run(leaseId, nowIso, params.requestId);
      }

      return this.getLease(leaseId)!;
    });
  }

  /**
   * Idempotently releases an active execution lease.
   * Idle timer (`idle_since`) starts ONLY when the LAST active lease on a still-`running` sandbox is released.
   */
  releaseLease(
    leaseId: string,
    params: {
      terminalStatus?: "released" | "revoked" | "interrupted";
      reason?: string | null;
    },
    nowMs: number,
  ): { lease: SchedulerLeaseView; remainingActiveLeases: number; idleStartedAt: string | null } {
    const nowIso = new Date(nowMs).toISOString();
    const terminal = params.terminalStatus ?? "released";
    const cleanReason = sanitizeSchedulerText(params.reason, 256);

    return this.inTransaction(() => {
      const existing = this.getLease(leaseId);
      if (!existing) {
        throw new SandboxSchedulerError("SANDBOX_LEASE_NOT_FOUND", 404, `未找到执行租约 ${leaseId}。`);
      }

      if (existing.status === "active") {
        this.db
          .prepare(
            `UPDATE sandbox_scheduler_leases
             SET status = ?, released_at_ms = ?, released_at = ?, release_reason = ?
             WHERE lease_id = ? AND status = 'active'`,
          )
          .run(terminal, nowMs, nowIso, cleanReason, leaseId);
      }

      const remaining = this.countActiveLeasesForSandbox(existing.sandboxId);
      const inst = this.getInstance(existing.sandboxId);
      let idleStartedAt: string | null = inst?.idleSince ?? null;

      if (inst) {
        const shouldStartIdle = remaining === 0 && inst.schedulingState === "running" && inst.slotHeld;
        const nextIdleMs = shouldStartIdle ? (existing.status === "active" ? nowMs : (inst.idleSinceMs ?? nowMs)) : null;
        const nextIdleIso = nextIdleMs !== null ? new Date(nextIdleMs).toISOString() : null;
        const nextActivityMs = existing.status === "active" ? nowMs : inst.lastActivityAtMs;
        const nextActivityIso = nextActivityMs !== null ? new Date(nextActivityMs).toISOString() : null;
        idleStartedAt = nextIdleIso;

        this.db
          .prepare(
            `UPDATE sandbox_scheduler_instances
             SET active_lease_count = ?, last_activity_at_ms = ?, last_activity_at = ?,
                 idle_since_ms = ?, idle_since = ?, updated_at = ?
             WHERE sandbox_id = ?`,
          )
          .run(remaining, nextActivityMs, nextActivityIso, nextIdleMs, nextIdleIso, nowIso, existing.sandboxId);
      }

      this.pruneTerminalLeasesIfNeeded();
      return {
        lease: this.getLease(leaseId)!,
        remainingActiveLeases: remaining,
        idleStartedAt,
      };
    });
  }

  /**
   * Reconciles orphaned leases and in-flight requests from previous Core process epochs on startup.
   * NEVER replays any command whose `exec_dispatched = 1` (`executing`), marking it `unknown_outcome`.
   */
  reconcileStaleEpochRecords(currentEpoch: string, nowMs: number): EpochCrashReconciliationSummary {
    const nowIso = new Date(nowMs).toISOString();
    return this.inTransaction(() => {
      const staleLeases = this.db
        .prepare("SELECT lease_id, sandbox_id FROM sandbox_scheduler_leases WHERE status = 'active' AND scheduler_epoch <> ?")
        .all(currentEpoch) as { lease_id: string; sandbox_id: string }[];

      for (const l of staleLeases) {
        this.db
          .prepare(
            `UPDATE sandbox_scheduler_leases
             SET status = 'interrupted', released_at_ms = ?, released_at = ?, release_reason = 'CORE_RESTART'
             WHERE lease_id = ?`,
          )
          .run(nowMs, nowIso, l.lease_id);
      }

      // Sync active_lease_count and recover interrupted in-flight transitions across all known instances after clearing dead-epoch leases
      const allInstances = this.db
        .prepare(
          `SELECT sandbox_id, scheduling_state, physical_state, slot_held, reclaim_lane_held, reclaim_locked, idle_since_ms
           FROM sandbox_scheduler_instances`,
        )
        .all() as {
        sandbox_id: string;
        scheduling_state: SandboxSchedulingState;
        physical_state: SandboxPhysicalState;
        slot_held: number;
        reclaim_lane_held: number;
        reclaim_locked: number;
        idle_since_ms: number | null;
      }[];
      const transientStates = new Set<SandboxSchedulingState>([
        "provisioning",
        "activating",
        "freezing",
        "stopping",
        "destroying",
      ]);
      for (const row of allInstances) {
        const active = this.countActiveLeasesForSandbox(row.sandbox_id);
        const wasTransient = transientStates.has(row.scheduling_state);
        const nextSchedulingState: SandboxSchedulingState = wasTransient ? "degraded_unknown" : row.scheduling_state;
        const nextPhysicalState: SandboxPhysicalState = wasTransient ? "unknown" : row.physical_state;
        const keepReclaimHeld = row.reclaim_lane_held === 1 ? 1 : 0;
        const nextReclaimLocked = keepReclaimHeld === 1 && (wasTransient || row.reclaim_locked === 1) ? 1 : 0;
        let nextIdleMs: number | null = null;
        if (active === 0 && row.slot_held === 1) {
          if (nextSchedulingState === "running") nextIdleMs = row.idle_since_ms ?? nowMs;
          if (nextSchedulingState === "degraded_unknown") nextIdleMs = row.idle_since_ms;
        }
        const nextIdleIso = nextIdleMs !== null ? new Date(nextIdleMs).toISOString() : null;
        if (wasTransient && keepReclaimHeld === 1) {
          this.db
            .prepare(
              `UPDATE sandbox_scheduler_instances
               SET scheduling_state = ?, physical_state = ?, reclaim_lane_held = 1, reclaim_locked = 1,
                   active_lease_count = ?, idle_since_ms = ?, idle_since = ?,
                   last_error_code = 'CORE_RESTART_RECLAIM_UNKNOWN',
                   last_error_message = 'Core 重启前沙盒正处于冻结回收停机转换中，保守锁定回收通道直至物理状态完成对账。',
                   updated_at = ?
               WHERE sandbox_id = ?`,
            )
            .run(nextSchedulingState, nextPhysicalState, active, nextIdleMs, nextIdleIso, nowIso, row.sandbox_id);
        } else if (wasTransient) {
          this.db
            .prepare(
              `UPDATE sandbox_scheduler_instances
               SET scheduling_state = ?, physical_state = ?, reclaim_locked = ?,
                   active_lease_count = ?, idle_since_ms = ?, idle_since = ?,
                   last_error_code = COALESCE(last_error_code, 'CORE_RESTART_TRANSITION_UNKNOWN'),
                   last_error_message = COALESCE(last_error_message, 'Core 重启前沙盒正处于生命周期转换中，需通过 Runtime 对账确认物理状态。'),
                   updated_at = ?
               WHERE sandbox_id = ?`,
            )
            .run(
              nextSchedulingState,
              nextPhysicalState,
              nextReclaimLocked,
              active,
              nextIdleMs,
              nextIdleIso,
              nowIso,
              row.sandbox_id,
            );
        } else {
          this.db
            .prepare(
              `UPDATE sandbox_scheduler_instances
               SET reclaim_locked = ?, active_lease_count = ?, idle_since_ms = ?, idle_since = ?, updated_at = ?
               WHERE sandbox_id = ?`,
            )
            .run(nextReclaimLocked, active, nextIdleMs, nextIdleIso, nowIso, row.sandbox_id);
        }
      }

      const staleRequests = this.db
        .prepare(
          `SELECT request_id, kind, status, exec_dispatched, durable_ticket
           FROM sandbox_scheduler_requests
           WHERE scheduler_epoch <> ? AND status IN ('queued', 'preparing', 'executing')
           ORDER BY queue_seq ASC`,
        )
        .all(currentEpoch) as {
        request_id: string;
        kind: SchedulerRequestKind;
        status: SchedulerRequestStatus;
        exec_dispatched: number;
        durable_ticket: number;
      }[];

      const unknownOutcomeRequestIds: string[] = [];
      const interruptedRequestIds: string[] = [];
      const retainedQueuedRequestIds: string[] = [];

      for (const req of staleRequests) {
        if (req.exec_dispatched === 1 || (req.status === "executing" && req.kind !== "lifecycle")) {
          unknownOutcomeRequestIds.push(req.request_id);
          this.db
            .prepare(
              `UPDATE sandbox_scheduler_requests
               SET status = 'unknown_outcome',
                   failure_code = 'EXECUTION_OUTCOME_UNKNOWN_ON_RESTART',
                   failure_reason = 'Core 重启前请求已下发至沙盒运行时，实际执行结果未知；为防止重复副作用，不会自动重放。',
                   finished_at_ms = ?, finished_at = ?, updated_at = ?
               WHERE request_id = ?`,
            )
            .run(nowMs, nowIso, nowIso, req.request_id);
        } else if (req.status === "queued" && req.durable_ticket === 1) {
          retainedQueuedRequestIds.push(req.request_id);
        } else {
          interruptedRequestIds.push(req.request_id);
          const code = req.status === "preparing" ? "CORE_RESTART_INTERRUPTED" : "CORE_RESTART_QUEUE_INTERRUPTED";
          const reason =
            req.status === "preparing"
              ? "Core 重启导致容器准备阶段中断（命令尚未下发执行）。"
              : "Core 重启导致内存会话排队请求中断（命令尚未下发执行）。";
          this.db
            .prepare(
              `UPDATE sandbox_scheduler_requests
               SET status = 'interrupted',
                   failure_code = ?, failure_reason = ?,
                   finished_at_ms = ?, finished_at = ?, updated_at = ?
               WHERE request_id = ?`,
            )
            .run(code, reason, nowMs, nowIso, nowIso, req.request_id);
        }
      }

      this.pruneTerminalLeasesIfNeeded();
      this.pruneTerminalRequestsIfNeeded();
      return {
        interruptedLeaseCount: staleLeases.length,
        unknownOutcomeRequestIds,
        interruptedRequestIds,
        retainedQueuedRequestIds,
      };
    });
  }

  /**
   * Read-only S2.2 candidate evaluator based on persisted `idle_since_ms` and `frozen_at_ms`.
   */
  collectRetentionCandidates(nowMs: number): SandboxLifecycleRetentionCandidates {
    const policy = this.getPolicy();
    const idleThresholdMs = policy.idleFreezeSeconds * 1_000;
    const hibernateThresholdMs = policy.freezeHibernateSeconds * 1_000;
    const instances = this.listInstances({ includeDestroyed: false });

    const idleFreezeCandidates: SandboxLifecycleRetentionCandidates["idleFreezeCandidates"] = [];
    const freezeHibernateCandidates: SandboxLifecycleRetentionCandidates["freezeHibernateCandidates"] = [];

    for (const inst of instances) {
      if (
        inst.schedulingState === "running" &&
        inst.slotHeld &&
        inst.activeLeaseCount === 0 &&
        inst.idleSinceMs !== null &&
        inst.idleSince !== null
      ) {
        const idleDurationMs = Math.max(0, nowMs - inst.idleSinceMs);
        if (idleDurationMs >= idleThresholdMs) {
          idleFreezeCandidates.push({
            sandboxId: inst.sandboxId,
            idleSince: inst.idleSince,
            idleDurationMs,
          });
        }
      } else if (inst.schedulingState === "frozen" && inst.frozenAtMs !== null && inst.frozenAt !== null) {
        const frozenDurationMs = Math.max(0, nowMs - inst.frozenAtMs);
        if (frozenDurationMs >= hibernateThresholdMs) {
          freezeHibernateCandidates.push({
            sandboxId: inst.sandboxId,
            frozenAt: inst.frozenAt,
            frozenDurationMs,
          });
        }
      }
    }

    idleFreezeCandidates.sort((a, b) => b.idleDurationMs - a.idleDurationMs || a.sandboxId.localeCompare(b.sandboxId));
    freezeHibernateCandidates.sort(
      (a, b) => b.frozenDurationMs - a.frozenDurationMs || a.sandboxId.localeCompare(b.sandboxId),
    );

    return {
      evaluatedAtMs: nowMs,
      evaluatedAt: new Date(nowMs).toISOString(),
      policy,
      idleFreezeCandidates,
      freezeHibernateCandidates,
    };
  }

  recordAgentOwnership(
    input: {
      sandboxId: string;
      ownerAgentId: string;
      providerStarcoreId: string;
      storageStarcoreId?: string | null;
      createdByChannel: string;
      createdByConversationId?: string | null;
      createdByRequestId?: string | null;
      displayName?: string | null;
      purpose?: string | null;
    },
    nowMs: number,
  ): SandboxAgentOwnershipView {
    const validId = validateSandboxId(input.sandboxId);
    const iso = new Date(nowMs).toISOString();
    const displayName = sanitizeSchedulerText(input.displayName, 120);
    const purpose = sanitizeSchedulerText(input.purpose, 240);
    this.db
      .prepare(
        `INSERT INTO sandbox_agent_ownership(
          sandbox_id, owner_agent_id, provider_starcore_id, storage_starcore_id,
          created_by_channel, created_by_conversation_id, created_by_request_id,
          display_name, purpose, created_at_ms, created_at, last_used_at_ms, last_used_at,
          destroyed_at_ms, destroyed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        validId,
        input.ownerAgentId,
        input.providerStarcoreId,
        input.storageStarcoreId ?? null,
        input.createdByChannel,
        input.createdByConversationId ?? null,
        input.createdByRequestId ?? null,
        displayName,
        purpose,
        nowMs,
        iso,
        nowMs,
        iso,
      );
    return this.getAgentOwnership(validId)!;
  }

  getAgentOwnership(sandboxId: string): SandboxAgentOwnershipView | null {
    const validId = validateSandboxId(sandboxId);
    const row = this.db
      .prepare("SELECT * FROM sandbox_agent_ownership WHERE sandbox_id = ?")
      .get(validId) as
      | {
          sandbox_id: string;
          owner_agent_id: string;
          provider_starcore_id: string;
          storage_starcore_id: string | null;
          created_by_channel: string;
          created_by_conversation_id: string | null;
          created_by_request_id: string | null;
          display_name: string | null;
          purpose: string | null;
          created_at_ms: number;
          created_at: string;
          last_used_at_ms: number;
          last_used_at: string;
          destroyed_at_ms: number | null;
          destroyed_at: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      sandboxId: row.sandbox_id,
      ownerAgentId: row.owner_agent_id,
      providerStarcoreId: row.provider_starcore_id,
      storageStarcoreId: row.storage_starcore_id,
      createdByChannel: row.created_by_channel,
      createdByConversationId: row.created_by_conversation_id,
      createdByRequestId: row.created_by_request_id,
      displayName: row.display_name,
      purpose: row.purpose,
      createdAtMs: row.created_at_ms,
      createdAt: row.created_at,
      lastUsedAtMs: row.last_used_at_ms,
      lastUsedAt: row.last_used_at,
      destroyedAtMs: row.destroyed_at_ms,
      destroyedAt: row.destroyed_at,
    };
  }

  listAgentOwnedSandboxes(options: {
    ownerAgentId: string;
    providerStarcoreId: string;
    includeDestroyed?: boolean;
  }): SandboxAgentOwnershipView[] {
    const rows = this.db
      .prepare(
        options.includeDestroyed
          ? `SELECT sandbox_id FROM sandbox_agent_ownership
             WHERE owner_agent_id = ? AND provider_starcore_id = ?
             ORDER BY last_used_at_ms DESC, created_at_ms DESC, sandbox_id ASC`
          : `SELECT sandbox_id FROM sandbox_agent_ownership
             WHERE owner_agent_id = ? AND provider_starcore_id = ? AND destroyed_at_ms IS NULL
             ORDER BY last_used_at_ms DESC, created_at_ms DESC, sandbox_id ASC`,
      )
      .all(options.ownerAgentId, options.providerStarcoreId) as { sandbox_id: string }[];
    return rows
      .map(r => this.getAgentOwnership(r.sandbox_id))
      .filter((v): v is SandboxAgentOwnershipView => v !== null);
  }

  touchAgentOwnershipUsage(sandboxId: string, nowMs: number): void {
    const validId = validateSandboxId(sandboxId);
    const iso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `UPDATE sandbox_agent_ownership
         SET last_used_at_ms = MAX(last_used_at_ms, ?), last_used_at = ?
         WHERE sandbox_id = ? AND destroyed_at_ms IS NULL`,
      )
      .run(nowMs, iso, validId);
  }

  markAgentOwnershipDestroyed(sandboxId: string, nowMs: number): SandboxAgentOwnershipView | null {
    const validId = validateSandboxId(sandboxId);
    const iso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `UPDATE sandbox_agent_ownership
         SET destroyed_at_ms = COALESCE(destroyed_at_ms, ?),
             destroyed_at = COALESCE(destroyed_at, ?),
             last_used_at_ms = MAX(last_used_at_ms, ?),
             last_used_at = ?
         WHERE sandbox_id = ?`,
      )
      .run(nowMs, iso, nowMs, iso, validId);
    return this.getAgentOwnership(validId);
  }
}
