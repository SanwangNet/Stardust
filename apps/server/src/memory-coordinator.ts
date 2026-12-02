import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contextAlias, redactContextText } from "./context-common.js";
import { ContextLibraryAccess } from "./context-library-access.js";
import { ELIGIBLE_CONTEXT_RECORD_SQL } from "./context-lifecycle.js";
import { contextConversationId, escapeContextXml } from "./context-xml.js";
import { logger, type LogService } from "./logger.js";
import { compressionFailureDiagnostic } from "./model.js";
import {
  MemoryPlanValidationError,
  memoryOverviewPrompt,
  memoryReflectionPrompt,
  personImpressionPrompt,
  validateMemoryOverviewOutput,
  validateMemorySynthesisPlan,
  validatePersonImpressionOutput,
  type MemoryBatchSource,
  type MemoryExistingItem,
  type MemoryValidationDiagnostic,
} from "./memory-plan.js";
import {
  MEMORY_SETTINGS_KEY,
  collectPlatformSecrets,
  correctMemoryEntryByUser,
  entryHasValidEvidence,
  forgetMemoryEntryByUser,
  getMemoryEntryDetailForAdmin,
  hasMemoryTables,
  installMemoryTables,
  isPersonImpressionValid,
  listMemoryEntriesForAdmin,
  memoryPersonRef,
  memorySourceStillValid,
  newMemoryId,
  prepareMemoryForAgent,
  readMemorySettingsFromDb,
  redactMemoryStorageText,
  renderMemoryTextForDisplay,
  renderMemoryTextForXml,
  resolveMessagePersonId,
  resolvePersonDisplayName,
  validateMemorySettingsInput,
  type MemoryEntryView,
  type MemorySettings,
} from "./memory-store.js";

export type MemoryModelCaller = (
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

type CycleSnapshot = {
  retryAfter?: number;
  manualConsolidationDone?: boolean;
  failedPersonIds?: string[];
};

const MAX_TIMER_MS = 2_147_483_647;
const MAX_BATCH_MESSAGES = 60;
const MAX_DIAGNOSTIC_PROMPT_BYTES = 32_768;
const MAX_DIAGNOSTIC_INPUT_BYTES = 204_800;
const MAX_DIAGNOSTIC_OUTPUT_BYTES = 65_536;

const attr = (name: string, value: string | undefined | null) =>
  value ? ` ${name}="${escapeContextXml(value, true)}"` : "";

function clipUtf8(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, clipped: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  if (end > 0 && buf[end - 1]! >= 0xc0) end--;
  return { text: buf.subarray(0, end).toString("utf8"), clipped: true };
}

function sanitizeDiagnostic(raw: string, secrets: readonly string[], maxBytes: number): { text: string; clipped: boolean } {
  let cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (secrets.length) cleaned = redactContextText(cleaned, [...secrets]);
  cleaned = cleaned
    .replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*[^\r\n"']+/gi, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, "[REDACTED]")
    .replace(/\b(?:sk|api[-_]?key)[-_][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]");
  return clipUtf8(cleaned, maxBytes);
}

function parseSnapshot(raw: unknown): CycleSnapshot {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CycleSnapshot) : {};
  } catch {
    return {};
  }
}

function parseValidationError(raw: unknown): MemoryValidationDiagnostic | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryValidationDiagnostic>;
    return parsed && typeof parsed.code === "string" && typeof parsed.message === "string"
      ? (parsed as MemoryValidationDiagnostic)
      : null;
  } catch {
    return null;
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new Error(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "REFLECTION_TIMEOUT" : "INTERRUPTED"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      val => {
        cleanup();
        resolve(val);
      },
      err => {
        cleanup();
        reject(err);
      },
    );
  });
}

export class MemoryCoordinator {
  private active = false;
  private running = false;
  private workerTimer?: ReturnType<typeof setTimeout>;
  private scheduleTimer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;

  constructor(
    private readonly db: DatabaseSync,
    private readonly callModel?: MemoryModelCaller,
    private readonly providerReady: () => boolean = () => true,
    private readonly now: () => number = Date.now,
    private readonly logs: LogService = logger,
  ) {
    if (!hasMemoryTables(this.db)) {
      installMemoryTables(this.db, this.now());
    }
  }

  settings(): MemorySettings {
    return readMemorySettingsFromDb(this.db);
  }

  configure(input: unknown): MemorySettings {
    const current = this.settings();
    const next = validateMemorySettingsInput(input, current);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const intervalMs = next.intervalHours * 3_600_000;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("INSERT OR REPLACE INTO agent_settings(key, value) VALUES(?, ?)")
        .run(MEMORY_SETTINGS_KEY, JSON.stringify(next));

      const stateRow = this.db
        .prepare("SELECT last_reflected_at AS lastReflectedAt, next_reflection_at AS nextReflectionAt, updated_at AS updatedAt FROM memory_state WHERE id=1")
        .get();

      let nextAt: number | null = null;
      if (next.autoReflect) {
        if (!current.autoReflect || current.intervalHours !== next.intervalHours || stateRow?.nextReflectionAt === null) {
          const baseMs =
            typeof stateRow?.lastReflectedAt === "string" && Number.isFinite(Date.parse(stateRow.lastReflectedAt))
              ? Date.parse(stateRow.lastReflectedAt)
              : nowMs;
          nextAt = Math.max(nowMs + 1000, baseMs + intervalMs);
          if (typeof stateRow?.lastReflectedAt === "string" && baseMs + intervalMs <= nowMs) {
            nextAt = nowMs;
          }
        } else {
          nextAt = Number(stateRow?.nextReflectionAt);
        }
      }

      this.db
        .prepare(
          `UPDATE memory_state
           SET next_reflection_at = ?,
               service_state = CASE WHEN ? != ? THEN 'idle' ELSE service_state END,
               service_category = CASE WHEN ? != ? THEN 'NONE' ELSE service_category END,
               service_failures = CASE WHEN ? != ? THEN 0 ELSE service_failures END,
               service_retry_at = CASE WHEN ? != ? THEN NULL ELSE service_retry_at END,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(
          nextAt,
          next.modelId,
          current.modelId,
          next.modelId,
          current.modelId,
          next.modelId,
          current.modelId,
          next.modelId,
          current.modelId,
          nowIso,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }

    if (this.active) {
      this.armSchedule();
      this.wake(0);
    }
    return next;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        "UPDATE memory_attempts SET status='cancelled', error='INTERRUPTED', finished_at=? WHERE status='processing'",
      )
      .run(nowIso);
    this.db
      .prepare("UPDATE memory_cycles SET status='pending', error='INTERRUPTED' WHERE status='processing'")
      .run();
    this.checkSchedule();
    this.armSchedule();
    this.wake(0);
  }

  stop(): void {
    this.active = false;
    if (this.workerTimer) clearTimeout(this.workerTimer);
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.workerTimer = undefined;
    this.scheduleTimer = undefined;
    this.controller?.abort();
  }

  resumeService(): void {
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        "UPDATE memory_state SET service_state='idle', service_category='NONE', service_failures=0, service_retry_at=NULL, updated_at=? WHERE id=1",
      )
      .run(nowIso);
    if (this.active) {
      this.armSchedule();
      this.wake(0);
    }
  }

  /** Evaluates due periodic schedule immediately (useful on startup, timer wakeup, or virtual clock advancement). */
  checkSchedule(): string | null {
    const cfg = this.settings();
    if (!cfg.autoReflect || !cfg.modelId || !this.callModel || !this.providerReady()) return null;

    const open = this.db
      .prepare("SELECT id FROM memory_cycles WHERE status IN ('pending', 'processing') LIMIT 1")
      .get();
    if (open) return String(open.id);

    const state = this.db
      .prepare(
        "SELECT next_reflection_at AS nextAt, last_reflected_at AS lastAt, service_state AS svcState, service_retry_at AS retryAt FROM memory_state WHERE id=1",
      )
      .get();
    if (!state) return null;
    const nowMs = this.now();
    if (state.svcState !== "idle" && (state.retryAt === null || Number(state.retryAt) > nowMs)) {
      return null;
    }

    const intervalMs = cfg.intervalHours * 3_600_000;
    let nextAt = state.nextAt === null || state.nextAt === undefined ? null : Number(state.nextAt);
    if (nextAt === null) {
      nextAt = nowMs + intervalMs;
      this.db
        .prepare("UPDATE memory_state SET next_reflection_at=?, updated_at=? WHERE id=1")
        .run(nextAt, new Date(nowMs).toISOString());
    }
    if (nowMs < nextAt) return null;

    const overdueMs = nowMs - nextAt;
    const triggerKind: "scheduled" | "catchup" = overdueMs >= 60_000 ? "catchup" : "scheduled";
    const cycleId = this.enqueueCycle(triggerKind);
    if (this.active) this.wake(0);
    return cycleId;
  }

  reflectNow(): { cycleId: string } {
    const cfg = this.settings();
    if (!cfg.modelId || !this.callModel || !this.providerReady()) {
      throw new Error("MEMORY_MODEL_NOT_CONFIGURED");
    }
    const open = this.db
      .prepare("SELECT id FROM memory_cycles WHERE status IN ('pending', 'processing') LIMIT 1")
      .get();
    if (open) {
      throw new Error("MEMORY_CYCLE_IN_PROGRESS");
    }
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        "UPDATE memory_state SET service_state='idle', service_category='NONE', service_failures=0, service_retry_at=NULL, updated_at=? WHERE id=1",
      )
      .run(nowIso);
    const cycleId = this.enqueueCycle("manual");
    if (this.active) this.wake(0);
    return { cycleId };
  }

  retryCycle(cycleId: string): void {
    const cfg = this.settings();
    if (!cfg.modelId || !this.callModel || !this.providerReady()) {
      throw new Error("MEMORY_MODEL_NOT_CONFIGURED");
    }
    const open = this.db
      .prepare("SELECT id FROM memory_cycles WHERE status IN ('pending', 'processing') LIMIT 1")
      .get();
    if (open) throw new Error("MEMORY_CYCLE_IN_PROGRESS");

    const row = this.db
      .prepare("SELECT id, status, snapshot FROM memory_cycles WHERE id=?")
      .get(cycleId);
    if (!row) throw new Error("NOT_FOUND");
    if (row.status !== "failed") throw new Error("CYCLE_NOT_RETRYABLE");

    const snap = parseSnapshot(row.snapshot);
    delete snap.retryAfter;
    delete snap.failedPersonIds;
    const nowIso = new Date(this.now()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE memory_state SET service_state='idle', service_category='NONE', service_failures=0, service_retry_at=NULL, updated_at=? WHERE id=1",
        )
        .run(nowIso);
      this.db
        .prepare(
          "UPDATE memory_cycles SET status='pending', failures=0, error=NULL, finished_at=NULL, snapshot=? WHERE id=? AND status='failed'",
        )
        .run(JSON.stringify(snap), cycleId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
    if (this.active) this.wake(0);
  }

  wake(delay = 0): void {
    if (!this.active || this.running) return;
    if (this.workerTimer) clearTimeout(this.workerTimer);
    const wait = Math.max(0, Math.min(delay, MAX_TIMER_MS));
    this.workerTimer = setTimeout(() => {
      this.workerTimer = undefined;
      void this.process();
    }, wait);
    if (wait >= 1000) this.workerTimer.unref?.();
  }

  private armSchedule(): void {
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    if (!this.active) return;
    const cfg = this.settings();
    if (!cfg.autoReflect) return;

    const state = this.db
      .prepare("SELECT next_reflection_at AS nextAt FROM memory_state WHERE id=1")
      .get();
    if (!state || state.nextAt === null || state.nextAt === undefined) return;
    const nextAt = Number(state.nextAt);
    const delay = Math.max(0, Math.min(nextAt - this.now(), MAX_TIMER_MS));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined;
      if (!this.active) return;
      this.checkSchedule();
      this.armSchedule();
    }, delay);
    this.scheduleTimer.unref?.();
  }

  private maxEligibleSequence(): number {
    const row = this.db
      .prepare(
        `SELECT coalesce(max(m.sequence), 0) AS maxSeq
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         JOIN message_provenance p ON p.message_id = m.id
         WHERE ${ELIGIBLE_CONTEXT_RECORD_SQL}`,
      )
      .get();
    return Number(row?.maxSeq ?? 0);
  }

  private enqueueCycle(triggerKind: "scheduled" | "manual" | "catchup"): string {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cycleId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT last_processed_sequence AS cursor FROM memory_state WHERE id=1")
        .get();
      const cursor = Number(state?.cursor ?? 0);
      const targetSeq = Math.max(cursor, this.maxEligibleSequence());
      this.db
        .prepare(
          `INSERT INTO memory_cycles(
            id, trigger_kind, status, start_cursor, current_cursor, target_sequence,
            phase, snapshot, batch_count, updated_impressions, overview_updated, failures, created_at
          ) VALUES(?, ?, 'pending', ?, ?, ?, 'synthesize', '{}', 0, 0, 0, 0, ?)`,
        )
        .run(cycleId, triggerKind, cursor, cursor, targetSeq, nowIso);
      this.db.exec("COMMIT");
      return cycleId;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  private countActiveValidEntries(): number {
    const rows = this.db
      .prepare("SELECT id, version, source_count AS sourceCount FROM memory_entries WHERE status='active'")
      .all();
    let count = 0;
    for (const row of rows) {
      if (entryHasValidEvidence(this.db, String(row.id), Number(row.version), Number(row.sourceCount))) {
        count++;
      }
    }
    return count;
  }

  private cleanZeroMemoryImpressions(cycleId: string, nowIso: string): void {
    const rows = this.db
      .prepare(
        `SELECT imp.person_id AS personId
         FROM memory_person_impressions imp
         WHERE (imp.status != 'empty' OR imp.needs_refresh = 1)`,
      )
      .all();
    for (const row of rows) {
      const pid = String(row.personId);
      const merged = this.db.prepare("SELECT merged_into_id AS merged FROM people WHERE id=?").get(pid);
      if (merged?.merged) {
        this.db
          .prepare("UPDATE memory_person_impressions SET content='', status='invalid', needs_refresh=0, updated_at=? WHERE person_id=?")
          .run(nowIso, pid);
        this.db.prepare("DELETE FROM memory_impression_entries WHERE person_id=?").run(pid);
        continue;
      }
      const activeMems = this.activeEntriesForPerson(pid);
      if (activeMems.length === 0) {
        this.db
          .prepare("UPDATE memory_person_impressions SET content='', status='empty', needs_refresh=0, cycle_id=?, updated_at=? WHERE person_id=?")
          .run(cycleId, nowIso, pid);
        this.db.prepare("DELETE FROM memory_impression_entries WHERE person_id=?").run(pid);
      }
    }
  }

  private activeEntriesForPerson(personId: string): Array<{ id: string; version: number; content: string }> {
    const rows = this.db
      .prepare(
        `SELECT e.id, e.version, e.content, e.source_count AS sourceCount
         FROM memory_entries e
         JOIN memory_entry_people mep ON mep.entry_id = e.id AND mep.version = e.version
         WHERE e.status = 'active' AND mep.person_id = ?
         ORDER BY e.created_at ASC, e.id ASC`,
      )
      .all(personId);
    return rows
      .filter(r => entryHasValidEvidence(this.db, String(r.id), Number(r.version), Number(r.sourceCount)))
      .map(r => ({ id: String(r.id), version: Number(r.version), content: String(r.content) }));
  }

  private findNextPersonNeedingImpression(excludedIds: ReadonlySet<string>): string | null {
    const candidates = this.db
      .prepare(
        `SELECT DISTINCT p.id AS personId
         FROM people p
         WHERE p.merged_into_id IS NULL AND (
           EXISTS (
             SELECT 1 FROM memory_person_impressions imp
             WHERE imp.person_id = p.id AND (imp.needs_refresh = 1 OR imp.status = 'stale')
           )
           OR EXISTS (
             SELECT 1 FROM memory_entry_people mep
             JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
             WHERE e.status = 'active' AND mep.person_id = p.id
           )
         )
         ORDER BY p.id ASC`,
      )
      .all();

    for (const row of candidates) {
      const pid = String(row.personId);
      if (excludedIds.has(pid)) continue;
      const activeMems = this.activeEntriesForPerson(pid);
      if (!activeMems.length) continue;
      const impRow = this.db
        .prepare("SELECT status, needs_refresh AS needsRefresh FROM memory_person_impressions WHERE person_id=?")
        .get(pid);
      if (!impRow) return pid;
      if (Number(impRow.needsRefresh) === 1 || impRow.status === "stale") return pid;
      if (impRow.status === "empty") continue;
      if (!isPersonImpressionValid(this.db, pid)) return pid;
    }
    return null;
  }

  private overviewNeedsRefresh(): boolean {
    const state = this.db.prepare("SELECT revision FROM memory_state WHERE id=1").get();
    const rev = Number(state?.revision ?? 0);
    const activeCount = this.countActiveValidEntries();
    const ov = this.db
      .prepare("SELECT status, based_on_revision AS basedRev FROM memory_overview WHERE id=1")
      .get();
    if (activeCount === 0) {
      return ov?.status !== "empty" || Number(ov?.basedRev ?? 0) !== rev;
    }
    return !ov || ov.status !== "active" || Number(ov.basedRev) !== rev;
  }

  private selectHistoryBatch(afterSequence: number, upToSequence: number, maxHistoryBytes: number) {
    if (afterSequence >= upToSequence) return [];
    const rows = this.db
      .prepare(
        `SELECT m.id, m.sequence, m.conversation_id AS conversationId, m.role, m.content, m.created_at AS createdAt,
                c.channel_id AS channelId, c.title AS conversationTitle,
                p.conversation_type AS conversationType, p.author_kind AS authorKind,
                p.account_key AS accountKey, p.sender_key AS senderKey, p.space_key AS spaceKey,
                (SELECT name FROM context_message_names WHERE message_id = m.id) AS observedName
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         JOIN message_provenance p ON p.message_id = m.id
         WHERE m.sequence > ? AND m.sequence <= ? AND ${ELIGIBLE_CONTEXT_RECORD_SQL}
         ORDER BY m.sequence ASC
         LIMIT ?`,
      )
      .all(afterSequence, upToSequence, MAX_BATCH_MESSAGES);

    const selected: typeof rows = [];
    let usedBytes = 0;
    for (const row of rows) {
      const textBytes = Buffer.byteLength(String(row.content), "utf8") + 180;
      if (selected.length > 0 && usedBytes + textBytes > maxHistoryBytes) break;
      selected.push(row);
      usedBytes += textBytes;
    }
    return selected;
  }

  private buildSynthesisInput(
    batchRows: ReturnType<MemoryCoordinator["selectHistoryBatch"]>,
    inputBudgetBytes: number,
  ): {
    xml: string;
    sources: MemoryBatchSource[];
    existingItems: MemoryExistingItem[];
    personIdByRef: Map<string, string>;
    privateTexts: string[];
  } {
    const secrets = collectPlatformSecrets(this.db);
    const access = new ContextLibraryAccess(this.db);
    const personIdByRef = new Map<string, string>();
    const knownPersonIds = new Set<string>();
    const privateTexts: string[] = [];

    const registerPerson = (personId: string): string => {
      const ref = memoryPersonRef(personId);
      personIdByRef.set(ref, personId);
      knownPersonIds.add(personId);
      return ref;
    };

    const existingEntriesRaw = this.db
      .prepare(
        `SELECT id, version, content, origin, user_corrected_sequence AS userCorrectedSequence,
                source_count AS sourceCount, updated_at AS updatedAt
         FROM memory_entries
         WHERE status = 'active'
         ORDER BY created_at ASC, id ASC`,
      )
      .all();

    const existingItems: MemoryExistingItem[] = [];
    let existingXml = "<existing-memories>";
    for (const row of existingEntriesRaw) {
      const id = String(row.id);
      const version = Number(row.version);
      const sourceCount = Number(row.sourceCount);
      if (!entryHasValidEvidence(this.db, id, version, sourceCount)) continue;
      const personIds = this.db
        .prepare(
          `SELECT mep.person_id AS personId
           FROM memory_entry_people mep
           JOIN people p ON p.id = mep.person_id AND p.merged_into_id IS NULL
           WHERE mep.entry_id = ? AND mep.version = ?
           ORDER BY mep.person_id ASC`,
        )
        .all(id, version)
        .map(r => String(r.personId));
      const personRefs = personIds.map(registerPerson);
      const userCorrected = row.origin === "user_corrected";
      existingItems.push({
        id,
        version,
        personRefs,
        userCorrected,
        userCorrectedSequence: typeof row.userCorrectedSequence === "number" ? Number(row.userCorrectedSequence) : null,
      });
      const bodyText = String(row.content);
      privateTexts.push(bodyText);
      existingXml += `<memory-entry${attr("id", id)}${attr("version", String(version))}${attr("updated", String(row.updatedAt))}${personRefs.length ? attr("people", personRefs.join(",")) : ""}${userCorrected ? attr("user-corrected", "true") : ""}>${renderMemoryTextForXml(
        this.db,
        bodyText,
        secrets,
      )}</memory-entry>`;
    }
    existingXml += "</existing-memories>";

    const userForgottenRows = this.db
      .prepare(
        `SELECT content, updated_at AS updatedAt
         FROM memory_entries
         WHERE status = 'forgotten' AND forgotten_by = 'user'
         ORDER BY updated_at DESC
         LIMIT 15`,
      )
      .all();
    let forgottenXml = "";
    if (userForgottenRows.length) {
      forgottenXml = "<user-forgotten>";
      for (const row of userForgottenRows) {
        forgottenXml += `<item${attr("at", String(row.updatedAt))}>${escapeContextXml(
          renderMemoryTextForDisplay(this.db, String(row.content), secrets),
        )}</item>`;
      }
      forgottenXml += "</user-forgotten>";
    }

    const sources: MemoryBatchSource[] = [];
    const batchMessageIds = new Set<string>();
    const byChannel = new Map<
      string,
      Map<
        string,
        {
          type: string;
          groupname?: string;
          messages: string[];
        }
      >
    >();

    const singleMessageClip = Math.max(1024, Math.floor(inputBudgetBytes * 0.6));
    for (const row of batchRows) {
      const msgId = String(row.id);
      batchMessageIds.add(msgId);
      const seq = Number(row.sequence);
      const convId = String(row.conversationId);
      const channelId = String(row.channelId);
      const convType = typeof row.conversationType === "string" ? row.conversationType : channelId === "web" ? "web" : "channel";
      const personId = resolveMessagePersonId(this.db, row);
      const personRef = personId ? registerPerson(personId) : null;
      sources.push({ id: msgId, sequence: seq, personRef, personId });

      const senderAlias = typeof row.senderKey === "string" ? contextAlias(convId, row.senderKey) : undefined;
      const senderName =
        typeof row.observedName === "string" && row.observedName.trim()
          ? redactContextText(row.observedName.trim(), secrets)
          : personId
            ? resolvePersonDisplayName(this.db, personId, secrets)
            : undefined;
      const rawBody = redactContextText(String(row.content), secrets);
      privateTexts.push(String(row.content));
      const clippedBody = clipUtf8(rawBody, singleMessageClip).text;

      let chMap = byChannel.get(channelId);
      if (!chMap) {
        chMap = new Map();
        byChannel.set(channelId, chMap);
      }
      let convGroup = chMap.get(convId);
      if (!convGroup) {
        const gname = convType === "group" ? access.groupName(convId) : undefined;
        convGroup = { type: convType, ...(gname ? { groupname: redactContextText(gname, secrets) } : {}), messages: [] };
        chMap.set(convId, convGroup);
      }
      convGroup.messages.push(
        `<message${attr("id", msgId)}${attr("role", String(row.role))}${personRef ? attr("person", personRef) : ""}${senderAlias ? attr("sender", senderAlias) : ""}${senderName ? attr("name", senderName) : ""}${attr("time", String(row.createdAt))}>${escapeContextXml(
          clippedBody,
        )}</message>`,
      );
    }

    let newHistoryXml = "<new-history>";
    for (const [channelId, convs] of byChannel) {
      newHistoryXml += `<channel${attr("id", channelId)}>`;
      for (const [convId, info] of convs) {
        newHistoryXml += `<conversation${attr("id", contextConversationId(convId))}${attr("type", info.type)}${info.groupname ? attr("groupname", info.groupname) : ""}>${info.messages.join(
          "",
        )}</conversation>`;
      }
      newHistoryXml += "</channel>";
    }
    newHistoryXml += "</new-history>";

    let peopleXml = "<known-people>";
    for (const pid of knownPersonIds) {
      const ref = memoryPersonRef(pid);
      const name = resolvePersonDisplayName(this.db, pid, secrets);
      const pRow = this.db.prepare("SELECT status FROM people WHERE id=?").get(pid);
      const status = typeof pRow?.status === "string" ? pRow.status : "provisional";
      let impXml = "";
      if (isPersonImpressionValid(this.db, pid)) {
        const impRow = this.db
          .prepare("SELECT content, updated_at AS updatedAt FROM memory_person_impressions WHERE person_id=?")
          .get(pid);
        if (impRow) {
          impXml = `<impression${attr("updated", String(impRow.updatedAt))}>${renderMemoryTextForXml(
            this.db,
            String(impRow.content),
            secrets,
          )}</impression>`;
        }
      }
      peopleXml += `<person${attr("ref", ref)}${attr("name", name)}${attr("status", status)}>${impXml}</person>`;
    }
    peopleXml += "</known-people>";

    const coreBytes =
      Buffer.byteLength(existingXml, "utf8") +
      Buffer.byteLength(forgottenXml, "utf8") +
      Buffer.byteLength(newHistoryXml, "utf8") +
      Buffer.byteLength(peopleXml, "utf8") +
      128;
    let remainingBudget = Math.max(0, inputBudgetBytes - coreBytes);

    // Background reflection reads active long-term context directly across ALL sources, unaffected by Main Agent synthesis pause!
    let longTermXml = "<long-term-context>";
    if (remainingBudget > 256) {
      for (const src of access.sources()) {
        for (const entry of access.entries(src.id)) {
          let renderedBody = entry.content;
          for (const [ref, name] of Object.entries(entry.persons ?? {})) {
            renderedBody = renderedBody.split(`[[person:${ref}]]`).join(name);
          }
          const itemXml = `<episode${attr("channel", entry.channelId)}${attr("conversation", contextConversationId(entry.conversationId))}>${escapeContextXml(
            redactContextText(renderedBody, secrets),
          )}</episode>`;
          const b = Buffer.byteLength(itemXml, "utf8");
          if (b + 32 > remainingBudget) break;
          longTermXml += itemXml;
          remainingBudget -= b;
        }
      }
    }
    longTermXml += "</long-term-context>";

    let shortTermXml = "<short-term-context>";
    if (remainingBudget > 256) {
      for (const src of access.sources()) {
        for (const rec of access.records(src.id)) {
          if (batchMessageIds.has(rec.id)) continue;
          const itemXml = `<message${attr("channel", rec.channelId)}${attr("conversation", contextConversationId(rec.conversationId))}${attr("role", rec.role)}${attr("time", rec.createdAt)}>${escapeContextXml(
            redactContextText(rec.safeContent ?? rec.content, secrets),
          )}</message>`;
          const b = Buffer.byteLength(itemXml, "utf8");
          if (b + 32 > remainingBudget) break;
          shortTermXml += itemXml;
          remainingBudget -= b;
        }
      }
    }
    shortTermXml += "</short-term-context>";

    const xml = `<memory-reflection>${newHistoryXml}${shortTermXml}${longTermXml}${existingXml}${forgottenXml}${peopleXml}</memory-reflection>`;
    return { xml, sources, existingItems, personIdByRef, privateTexts };
  }

  private commitSynthesisBatch(
    cycleId: string,
    operations: ReturnType<typeof validateMemorySynthesisPlan>,
    batchEndSequence: number | null,
    markManualConsolidationDone = false,
  ): void {
    const nowIso = new Date(this.now()).toISOString();
    const secrets = collectPlatformSecrets(this.db);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cycleRow = this.db
        .prepare("SELECT status, current_cursor AS currentCursor, target_sequence AS targetSeq, snapshot FROM memory_cycles WHERE id=?")
        .get(cycleId);
      if (!cycleRow || cycleRow.status !== "processing") {
        throw new Error("MEMORY_CYCLE_CHANGED");
      }

      const dirtyPersons = new Set<string>();
      let mutatedMemories = false;

      const markPersonDirty = (pid: string) => {
        if (pid) dirtyPersons.add(pid);
      };

      for (const op of operations) {
        if (op.type === "omit") {
          for (const sid of op.sources) {
            if (!memorySourceStillValid(this.db, sid)) throw new Error("MEMORY_SOURCE_CHANGED");
          }
          continue;
        }

        if (op.type === "create") {
          for (const sid of op.sources) {
            if (!memorySourceStillValid(this.db, sid)) throw new Error("MEMORY_SOURCE_CHANGED");
          }
          const entryId = newMemoryId();
          const safeContent = redactMemoryStorageText(op.content, secrets);
          const srcCount = op.sources.length;
          this.db
            .prepare(
              `INSERT INTO memory_entries(id, version, content, status, origin, source_count, created_at, updated_at)
               VALUES(?, 1, ?, 'active', 'reflection', ?, ?, ?)`,
            )
            .run(entryId, safeContent, srcCount, nowIso, nowIso);
          this.db
            .prepare(
              `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
               VALUES(?, 1, ?, 'active', 'reflection', ?, ?, ?)`,
            )
            .run(entryId, safeContent, cycleId, srcCount, nowIso);
          const insSrc = this.db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, 1, ?)");
          for (const sid of op.sources) insSrc.run(entryId, sid);
          const insPerson = this.db.prepare("INSERT OR IGNORE INTO memory_entry_people(entry_id, version, person_id) VALUES(?, 1, ?)");
          for (const pid of op.personIds) {
            insPerson.run(entryId, pid);
            markPersonDirty(pid);
          }
          mutatedMemories = true;
          continue;
        }

        if (op.type === "update") {
          for (const sid of op.sources) {
            if (!memorySourceStillValid(this.db, sid)) throw new Error("MEMORY_SOURCE_CHANGED");
          }
          const cur = this.db
            .prepare("SELECT version, status FROM memory_entries WHERE id=?")
            .get(op.target);
          if (!cur || cur.status !== "active" || Number(cur.version) !== op.version) {
            throw new Error("MEMORY_VERSION_CONFLICT");
          }
          const priorSources = this.db
            .prepare("SELECT message_id AS messageId FROM memory_sources WHERE entry_id=? AND version=?")
            .all(op.target, op.version)
            .map(r => String(r.messageId))
            .filter(sid => memorySourceStillValid(this.db, sid));
          const mergedSources = [...new Set([...priorSources, ...op.sources])];
          if (!mergedSources.length) throw new Error("MEMORY_SOURCE_CHANGED");

          const priorPersons = this.db
            .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
            .all(op.target, op.version)
            .map(r => String(r.personId));
          for (const pid of priorPersons) markPersonDirty(pid);

          const nextVersion = op.version + 1;
          const safeContent = redactMemoryStorageText(op.content, secrets);
          this.db
            .prepare(
              `UPDATE memory_entries
               SET version = ?, content = ?, origin = 'reflection', user_corrected_sequence = NULL, source_count = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextVersion, safeContent, mergedSources.length, nowIso, op.target);
          this.db
            .prepare(
              `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
               VALUES(?, ?, ?, 'active', 'reflection', ?, ?, ?)`,
            )
            .run(op.target, nextVersion, safeContent, cycleId, mergedSources.length, nowIso);
          const insSrc = this.db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, ?, ?)");
          for (const sid of mergedSources) insSrc.run(op.target, nextVersion, sid);
          const insPerson = this.db.prepare("INSERT OR IGNORE INTO memory_entry_people(entry_id, version, person_id) VALUES(?, ?, ?)");
          for (const pid of op.personIds) {
            insPerson.run(op.target, nextVersion, pid);
            markPersonDirty(pid);
          }
          mutatedMemories = true;
          continue;
        }

        if (op.type === "merge") {
          for (const sid of op.sources) {
            if (!memorySourceStillValid(this.db, sid)) throw new Error("MEMORY_SOURCE_CHANGED");
          }
          const unionSources = new Set<string>(op.sources);
          for (const t of op.targets) {
            const cur = this.db
              .prepare("SELECT version, status FROM memory_entries WHERE id=?")
              .get(t.id);
            if (!cur || cur.status !== "active" || Number(cur.version) !== t.version) {
              throw new Error("MEMORY_VERSION_CONFLICT");
            }
            for (const sRow of this.db
              .prepare("SELECT message_id AS messageId FROM memory_sources WHERE entry_id=? AND version=?")
              .all(t.id, t.version)) {
              const sid = String(sRow.messageId);
              if (memorySourceStillValid(this.db, sid)) unionSources.add(sid);
            }
            for (const pRow of this.db
              .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
              .all(t.id, t.version)) {
              markPersonDirty(String(pRow.personId));
            }
          }
          const finalSources = [...unionSources];
          if (!finalSources.length) throw new Error("MEMORY_SOURCE_CHANGED");

          const primary = op.targets[0]!;
          const primaryNextVer = primary.version + 1;
          const safeContent = redactMemoryStorageText(op.content, secrets);
          this.db
            .prepare(
              `UPDATE memory_entries
               SET version = ?, content = ?, origin = 'reflection', user_corrected_sequence = NULL, source_count = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(primaryNextVer, safeContent, finalSources.length, nowIso, primary.id);
          this.db
            .prepare(
              `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
               VALUES(?, ?, ?, 'active', 'reflection', ?, ?, ?)`,
            )
            .run(primary.id, primaryNextVer, safeContent, cycleId, finalSources.length, nowIso);
          const insSrc = this.db.prepare("INSERT INTO memory_sources(entry_id, version, message_id) VALUES(?, ?, ?)");
          for (const sid of finalSources) insSrc.run(primary.id, primaryNextVer, sid);
          const insPerson = this.db.prepare("INSERT OR IGNORE INTO memory_entry_people(entry_id, version, person_id) VALUES(?, ?, ?)");
          for (const pid of op.personIds) {
            insPerson.run(primary.id, primaryNextVer, pid);
            markPersonDirty(pid);
          }

          for (const secondary of op.targets.slice(1)) {
            const secRow = this.db
              .prepare("SELECT content, source_count AS sourceCount FROM memory_entries WHERE id=?")
              .get(secondary.id);
            const secNextVer = secondary.version + 1;
            const secSrcCount = Number(secRow?.sourceCount ?? 0);
            this.db
              .prepare(
                `UPDATE memory_entries
                 SET version = ?, status = 'merged', merged_into_id = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(secNextVer, primary.id, nowIso, secondary.id);
            this.db
              .prepare(
                `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
                 VALUES(?, ?, ?, 'merged', 'reflection', ?, ?, ?)`,
              )
              .run(secondary.id, secNextVer, String(secRow?.content ?? ""), cycleId, secSrcCount, nowIso);
            this.db
              .prepare(
                `INSERT INTO memory_sources(entry_id, version, message_id)
                 SELECT entry_id, ?, message_id FROM memory_sources WHERE entry_id = ? AND version = ?`,
              )
              .run(secNextVer, secondary.id, secondary.version);
            this.db
              .prepare(
                `INSERT INTO memory_entry_people(entry_id, version, person_id)
                 SELECT entry_id, ?, person_id FROM memory_entry_people WHERE entry_id = ? AND version = ?`,
              )
              .run(secNextVer, secondary.id, secondary.version);
          }
          mutatedMemories = true;
          continue;
        }

        if (op.type === "forget") {
          const cur = this.db
            .prepare("SELECT version, content, status, source_count AS sourceCount FROM memory_entries WHERE id=?")
            .get(op.target);
          if (!cur || cur.status !== "active" || Number(cur.version) !== op.version) {
            throw new Error("MEMORY_VERSION_CONFLICT");
          }
          for (const pRow of this.db
            .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
            .all(op.target, op.version)) {
            markPersonDirty(String(pRow.personId));
          }
          const nextVer = op.version + 1;
          const srcCount = Number(cur.sourceCount ?? 0);
          this.db
            .prepare(
              `UPDATE memory_entries
               SET version = ?, status = 'forgotten', forgotten_by = 'model', updated_at = ?
               WHERE id = ?`,
            )
            .run(nextVer, nowIso, op.target);
          this.db
            .prepare(
              `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
               VALUES(?, ?, ?, 'forgotten', 'reflection', ?, ?, ?)`,
            )
            .run(op.target, nextVer, String(cur.content), cycleId, srcCount, nowIso);
          this.db
            .prepare(
              `INSERT INTO memory_sources(entry_id, version, message_id)
               SELECT entry_id, ?, message_id FROM memory_sources WHERE entry_id = ? AND version = ?`,
            )
            .run(nextVer, op.target, op.version);
          this.db
            .prepare(
              `INSERT INTO memory_entry_people(entry_id, version, person_id)
               SELECT entry_id, ?, person_id FROM memory_entry_people WHERE entry_id = ? AND version = ?`,
            )
            .run(nextVer, op.target, op.version);
          mutatedMemories = true;
        }
      }

      for (const pid of dirtyPersons) {
        this.db
          .prepare(
            `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, updated_at)
             VALUES(?, '', 'stale', 1, ?)
             ON CONFLICT(person_id) DO UPDATE SET
               status = CASE WHEN memory_person_impressions.status = 'active' THEN 'stale' ELSE memory_person_impressions.status END,
               needs_refresh = 1,
               updated_at = excluded.updated_at`,
          )
          .run(pid, nowIso);
      }

      if (mutatedMemories) {
        this.db
          .prepare("UPDATE memory_overview SET status = CASE WHEN status='active' THEN 'stale' ELSE status END, updated_at = ? WHERE id = 1")
          .run(nowIso);
        this.db
          .prepare("UPDATE memory_state SET revision = revision + 1, updated_at = ? WHERE id = 1")
          .run(nowIso);
      }

      const snap = parseSnapshot(cycleRow.snapshot);
      delete snap.retryAfter;
      if (markManualConsolidationDone) snap.manualConsolidationDone = true;

      const nextCursor = batchEndSequence !== null ? Math.max(Number(cycleRow.currentCursor), batchEndSequence) : Number(cycleRow.currentCursor);
      if (batchEndSequence !== null) {
        this.db
          .prepare(
            `UPDATE memory_state
             SET last_processed_sequence = max(last_processed_sequence, ?),
                 service_state = 'idle', service_category = 'NONE', service_failures = 0, service_retry_at = NULL,
                 updated_at = ?
             WHERE id = 1`,
          )
          .run(nextCursor, nowIso);
      } else {
        this.db
          .prepare(
            `UPDATE memory_state
             SET service_state = 'idle', service_category = 'NONE', service_failures = 0, service_retry_at = NULL,
                 updated_at = ?
             WHERE id = 1`,
          )
          .run(nowIso);
      }

      const targetSeq = Number(cycleRow.targetSeq);
      const remainingAfter = this.selectHistoryBatch(nextCursor, targetSeq, 4096);
      const nextPhase = remainingAfter.length === 0 ? "impressions" : "synthesize";

      this.db
        .prepare(
          `UPDATE memory_cycles
           SET status = 'pending',
               current_cursor = ?,
               phase = ?,
               batch_count = batch_count + 1,
               failures = 0,
               error = NULL,
               snapshot = ?
           WHERE id = ?`,
        )
        .run(nextCursor, nextPhase, JSON.stringify(snap), cycleId);

      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  private finishCycle(cycleId: string, finalStatus: "done" | "skipped"): void {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cfg = this.settings();
    const nextAt = cfg.autoReflect ? nowMs + cfg.intervalHours * 3_600_000 : null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE memory_cycles
           SET status = ?, phase = 'done', error = NULL, finished_at = ?
           WHERE id = ?`,
        )
        .run(finalStatus, nowIso, cycleId);
      this.db
        .prepare(
          `UPDATE memory_state
           SET last_reflected_at = ?,
               next_reflection_at = ?,
               service_state = 'idle', service_category = 'NONE', service_failures = 0, service_retry_at = NULL,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(nowIso, nextAt, nowIso);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
    this.armSchedule();
  }

  private async process(): Promise<void> {
    if (!this.active || this.running) return;
    this.checkSchedule();

    const cfg = this.settings();
    if (!cfg.modelId || !this.callModel || !this.providerReady()) return;

    const nowMs = this.now();
    const svc = this.db
      .prepare("SELECT service_state AS state, service_retry_at AS retryAt FROM memory_state WHERE id=1")
      .get();
    if (svc && svc.state !== "idle") {
      if (svc.retryAt === null) return;
      const wait = Number(svc.retryAt) - nowMs;
      if (wait > 0) {
        this.wake(wait);
        return;
      }
    }

    const cycle = this.db
      .prepare(
        `SELECT id, trigger_kind AS triggerKind, status, start_cursor AS startCursor,
                current_cursor AS currentCursor, target_sequence AS targetSeq,
                phase, snapshot, batch_count AS batchCount, failures
         FROM memory_cycles
         WHERE status = 'pending'
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .get();
    if (!cycle) return;

    const cycleId = String(cycle.id);
    const snap = parseSnapshot(cycle.snapshot);
    if (typeof snap.retryAfter === "number" && snap.retryAfter > nowMs) {
      this.wake(snap.retryAfter - nowMs);
      return;
    }

    this.running = true;
    let nextDelay = 0;
    let attemptId: string | undefined;
    const secrets = collectPlatformSecrets(this.db);

    try {
      const nowIso = new Date(nowMs).toISOString();
      this.db
        .prepare("UPDATE memory_cycles SET status='processing', started_at=coalesce(started_at, ?) WHERE id=? AND status='pending'")
        .run(nowIso, cycleId);

      const currentCursor = Number(cycle.currentCursor);
      const targetSeq = Number(cycle.targetSeq);
      const triggerKind = String(cycle.triggerKind) as "scheduled" | "manual" | "catchup";
      let phase = String(cycle.phase) as "synthesize" | "impressions" | "overview" | "done";

      if (phase === "synthesize") {
        const historyBudget = Math.max(2048, Math.floor(cfg.inputBudgetBytes * 0.55));
        const batchRows = this.selectHistoryBatch(currentCursor, targetSeq, historyBudget);

        if (batchRows.length === 0) {
          // Advance current_cursor to targetSeq if gaps had only ineligible messages
          if (currentCursor < targetSeq) {
            this.db.exec("BEGIN IMMEDIATE");
            try {
              this.db.prepare("UPDATE memory_state SET last_processed_sequence=max(last_processed_sequence, ?), updated_at=? WHERE id=1").run(targetSeq, nowIso);
              this.db.prepare("UPDATE memory_cycles SET current_cursor=? WHERE id=?").run(targetSeq, cycleId);
              this.db.exec("COMMIT");
            } catch (err) {
              try { this.db.exec("ROLLBACK"); } catch {}
              throw err;
            }
          }

          this.cleanZeroMemoryImpressions(cycleId, nowIso);
          const nextPerson = this.findNextPersonNeedingImpression(new Set(snap.failedPersonIds ?? []));
          const needsOverview = this.overviewNeedsRefresh();
          const activeCount = this.countActiveValidEntries();

          if (
            Number(cycle.batchCount) === 0 &&
            !nextPerson &&
            !needsOverview &&
            !(triggerKind === "manual" && activeCount > 0 && !snap.manualConsolidationDone)
          ) {
            this.finishCycle(cycleId, triggerKind === "manual" ? "done" : "skipped");
            return;
          }

          if (triggerKind === "manual" && Number(cycle.batchCount) === 0 && activeCount > 0 && !snap.manualConsolidationDone) {
            // Run a manual consolidation reflection pass over existing memories & context
            const built = this.buildSynthesisInput([], cfg.inputBudgetBytes);
            const promptText = memoryReflectionPrompt(cfg.prompt);
            attemptId = this.startAttempt(cycleId, "synthesize", null, cfg.modelId, promptText, built.xml, secrets);
            const response = await this.invokeModel(cfg, cycleId, promptText, built.xml, built.privateTexts, attemptId, secrets);
            const validated = validateMemorySynthesisPlan(
              { sources: built.sources, entries: built.existingItems, personIdByRef: built.personIdByRef },
              response,
            );
            this.completeAttempt(attemptId);
            this.commitSynthesisBatch(cycleId, validated, null, true);
            nextDelay = 0;
            return;
          }

          this.db.prepare("UPDATE memory_cycles SET status='pending', phase='impressions' WHERE id=?").run(cycleId);
          nextDelay = 0;
          return;
        }

        const batchEndSeq = Number(batchRows.at(-1)!.sequence);
        const built = this.buildSynthesisInput(batchRows, cfg.inputBudgetBytes);
        const promptText = memoryReflectionPrompt(cfg.prompt);
        attemptId = this.startAttempt(cycleId, "synthesize", null, cfg.modelId, promptText, built.xml, secrets);
        const response = await this.invokeModel(cfg, cycleId, promptText, built.xml, built.privateTexts, attemptId, secrets);
        const validated = validateMemorySynthesisPlan(
          { sources: built.sources, entries: built.existingItems, personIdByRef: built.personIdByRef },
          response,
        );
        this.completeAttempt(attemptId);
        this.commitSynthesisBatch(cycleId, validated, batchEndSeq);
        nextDelay = 0;
        return;
      }

      if (phase === "impressions") {
        this.cleanZeroMemoryImpressions(cycleId, nowIso);
        const failedSet = new Set(snap.failedPersonIds ?? []);
        const personId = this.findNextPersonNeedingImpression(failedSet);
        if (!personId) {
          this.db.prepare("UPDATE memory_cycles SET status='pending', phase='overview' WHERE id=?").run(cycleId);
          nextDelay = 0;
          return;
        }

        const activeMems = this.activeEntriesForPerson(personId);
        const personRef = memoryPersonRef(personId);
        const personName = resolvePersonDisplayName(this.db, personId, secrets);
        const personIdByRef = new Map<string, string>([[personRef, personId]]);
        const allowedRefs = new Set<string>([personRef]);
        for (const mem of activeMems) {
          for (const m of mem.content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
            const pid = m[1]!;
            const r = memoryPersonRef(pid);
            personIdByRef.set(r, pid);
            allowedRefs.add(r);
          }
        }

        const prevImp = this.db
          .prepare("SELECT content, status FROM memory_person_impressions WHERE person_id=?")
          .get(personId);
        const privateTexts = activeMems.map(m => m.content);
        let inputXml = `<person-impression-reflection><person${attr("ref", personRef)}${attr("name", personName)}/><memories>`;
        for (const mem of activeMems) {
          inputXml += `<entry${attr("id", mem.id)}${attr("version", String(mem.version))}>${renderMemoryTextForXml(
            this.db,
            mem.content,
            secrets,
          )}</entry>`;
        }
        inputXml += "</memories>";
        if (prevImp && typeof prevImp.content === "string" && prevImp.content.trim()) {
          inputXml += `<previous-impression>${renderMemoryTextForXml(this.db, String(prevImp.content), secrets)}</previous-impression>`;
        }
        inputXml += "</person-impression-reflection>";

        const promptText = personImpressionPrompt(cfg.prompt);
        attemptId = this.startAttempt(cycleId, "impression", personId, cfg.modelId, promptText, inputXml, secrets);
        const response = await this.invokeModel(cfg, cycleId, promptText, inputXml, privateTexts, attemptId, secrets);
        const result = validatePersonImpressionOutput(response, allowedRefs, personIdByRef);
        this.completeAttempt(attemptId);

        const commitIso = new Date(this.now()).toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
          // Verify the underlying memories have not changed in flight
          const freshMems = this.activeEntriesForPerson(personId);
          if (
            freshMems.length !== activeMems.length ||
            freshMems.some((m, idx) => m.id !== activeMems[idx]!.id || m.version !== activeMems[idx]!.version)
          ) {
            throw new Error("MEMORY_VERSION_CONFLICT");
          }

          if (result.status === "insufficient_evidence") {
            this.db
              .prepare(
                `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, cycle_id, updated_at)
                 VALUES(?, '', 'empty', 0, ?, ?)
                 ON CONFLICT(person_id) DO UPDATE SET
                   content = '', status = 'empty', needs_refresh = 0, cycle_id = excluded.cycle_id, updated_at = excluded.updated_at`,
              )
              .run(personId, cycleId, commitIso);
            this.db.prepare("DELETE FROM memory_impression_entries WHERE person_id=?").run(personId);
          } else {
            const safeImp = redactMemoryStorageText(result.content, secrets);
            this.db
              .prepare(
                `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, cycle_id, updated_at)
                 VALUES(?, ?, 'active', 0, ?, ?)
                 ON CONFLICT(person_id) DO UPDATE SET
                   content = excluded.content, status = 'active', needs_refresh = 0, cycle_id = excluded.cycle_id, updated_at = excluded.updated_at`,
              )
              .run(personId, safeImp, cycleId, commitIso);
            this.db.prepare("DELETE FROM memory_impression_entries WHERE person_id=?").run(personId);
            const insBound = this.db.prepare(
              "INSERT INTO memory_impression_entries(person_id, entry_id, entry_version) VALUES(?, ?, ?)",
            );
            for (const m of freshMems) insBound.run(personId, m.id, m.version);
          }

          delete snap.retryAfter;
          this.db
            .prepare(
              `UPDATE memory_cycles
               SET status = 'pending',
                   updated_impressions = updated_impressions + 1,
                   failures = 0,
                   error = NULL,
                   snapshot = ?
               WHERE id = ?`,
            )
            .run(JSON.stringify(snap), cycleId);
          this.db.exec("COMMIT");
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {}
          throw err;
        }
        nextDelay = 0;
        return;
      }

      if (phase === "overview") {
        const stateRow = this.db.prepare("SELECT revision FROM memory_state WHERE id=1").get();
        const rev = Number(stateRow?.revision ?? 0);
        const activeRows = this.db
          .prepare("SELECT id, version, content, source_count AS sourceCount FROM memory_entries WHERE status='active' ORDER BY created_at ASC, id ASC")
          .all()
          .filter(r => entryHasValidEvidence(this.db, String(r.id), Number(r.version), Number(r.sourceCount)));

        if (activeRows.length === 0) {
          this.db
            .prepare(
              "UPDATE memory_overview SET content='', status='empty', based_on_revision=?, cycle_id=?, updated_at=? WHERE id=1",
            )
            .run(rev, cycleId, nowIso);
          this.finishCycle(cycleId, "done");
          return;
        }

        if (!this.overviewNeedsRefresh()) {
          this.finishCycle(cycleId, "done");
          return;
        }

        const personIdByRef = new Map<string, string>();
        const allowedRefs = new Set<string>();
        const privateTexts: string[] = [];
        let inputXml = "<memory-overview-reflection><memories>";
        for (const r of activeRows) {
          const content = String(r.content);
          privateTexts.push(content);
          const pIds = this.db
            .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
            .all(String(r.id), Number(r.version))
            .map(p => String(p.personId));
          const refs = pIds.map(pid => {
            const ref = memoryPersonRef(pid);
            personIdByRef.set(ref, pid);
            allowedRefs.add(ref);
            return ref;
          });
          for (const m of content.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
            const pid = m[1]!;
            const ref = memoryPersonRef(pid);
            personIdByRef.set(ref, pid);
            allowedRefs.add(ref);
          }
          inputXml += `<entry${refs.length ? attr("people", refs.join(",")) : ""}>${renderMemoryTextForXml(
            this.db,
            content,
            secrets,
          )}</entry>`;
        }
        inputXml += "</memories><impressions>";
        for (const impRow of this.db
          .prepare("SELECT person_id AS personId, content FROM memory_person_impressions WHERE status='active' AND needs_refresh=0 ORDER BY person_id")
          .all()) {
          const pid = String(impRow.personId);
          if (!isPersonImpressionValid(this.db, pid)) continue;
          const ref = memoryPersonRef(pid);
          const name = resolvePersonDisplayName(this.db, pid, secrets);
          personIdByRef.set(ref, pid);
          allowedRefs.add(ref);
          inputXml += `<person${attr("ref", ref)}${attr("name", name)}>${renderMemoryTextForXml(
            this.db,
            String(impRow.content),
            secrets,
          )}</person>`;
        }
        inputXml += "</impressions></memory-overview-reflection>";

        const promptText = memoryOverviewPrompt(cfg.prompt);
        attemptId = this.startAttempt(cycleId, "overview", null, cfg.modelId, promptText, inputXml, secrets);
        const response = await this.invokeModel(cfg, cycleId, promptText, inputXml, privateTexts, attemptId, secrets);
        const overviewContent = validateMemoryOverviewOutput(response, allowedRefs, personIdByRef);
        this.completeAttempt(attemptId);

        const safeOverview = redactMemoryStorageText(overviewContent, secrets);
        const commitIso = new Date(this.now()).toISOString();
        const latestRev = Number(this.db.prepare("SELECT revision FROM memory_state WHERE id=1").get()?.revision ?? rev);
        if (latestRev !== rev) {
          // Another user edit happened concurrently while generating overview -> re-run overview cleanly
          this.db.prepare("UPDATE memory_cycles SET status='pending', phase='overview' WHERE id=?").run(cycleId);
          nextDelay = 0;
          return;
        }
        this.db
          .prepare(
            "UPDATE memory_overview SET content=?, status='active', based_on_revision=?, cycle_id=?, updated_at=? WHERE id=1",
          )
          .run(safeOverview, rev, cycleId, commitIso);
        this.db.prepare("UPDATE memory_cycles SET overview_updated=1 WHERE id=?").run(cycleId);
        this.finishCycle(cycleId, "done");
        return;
      }

      this.finishCycle(cycleId, "done");
    } catch (error) {
      if (!this.active) return;
      const errNowMs = this.now();
      const errNowIso = new Date(errNowMs).toISOString();
      const diagnostic = compressionFailureDiagnostic(error);
      const planDiag = error instanceof MemoryPlanValidationError ? error.diagnostic : null;
      const rawMessage = error instanceof Error ? error.message : "";
      const knownCodes = new Set([
        "INVALID_MEMORY_PLAN",
        "MEMORY_VERSION_CONFLICT",
        "MEMORY_SOURCE_CHANGED",
        "MEMORY_CYCLE_CHANGED",
        "REFLECTION_TIMEOUT",
        "INTERRUPTED",
      ]);
      const category = diagnostic?.category ?? (knownCodes.has(rawMessage) ? rawMessage : "MEMORY_REFLECTION_FAILED");

      if (attemptId) {
        this.db
          .prepare(
            `UPDATE memory_attempts
             SET status = 'failed',
                 error = ?,
                 validation_error = coalesce(?, validation_error),
                 output_truncated = CASE WHEN ? = 1 THEN 1 ELSE output_truncated END,
                 finished_at = ?
             WHERE id = ? AND status = 'processing'`,
          )
          .run(
            category,
            planDiag ? JSON.stringify(planDiag) : null,
            planDiag?.likelyTruncated ? 1 : 0,
            errNowIso,
            attemptId,
          );
      }

      const status = diagnostic?.status;
      const denied =
        status === 403 &&
        [diagnostic?.code, diagnostic?.type].some(
          v =>
            v &&
            ["permission_denied", "insufficient_permissions", "authentication_error", "invalid_api_key", "insufficient_quota"].includes(
              v.toLowerCase(),
            ),
        );
      const permanentService = status === 401 || denied || status === 404;
      const transientService =
        rawMessage === "REFLECTION_TIMEOUT" ||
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

      if (permanentService || transientService) {
        const prior = this.db.prepare("SELECT service_failures AS failures FROM memory_state WHERE id=1").get();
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
            : errNowMs + Math.max(diagnostic?.retryAfterMs ?? 0, Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6)));
        this.db
          .prepare(
            `UPDATE memory_state
             SET service_state = ?, service_category = ?, service_failures = ?, service_retry_at = ?, updated_at = ?
             WHERE id = 1`,
          )
          .run(serviceState, category, failures, retryAt, errNowIso);
        this.db
          .prepare("UPDATE memory_cycles SET status='pending', error=? WHERE id=? AND status='processing'")
          .run(category, cycleId);
        nextDelay = retryAt === null ? 60_000 : Math.max(200, Math.min(60_000, retryAt - errNowMs));
      } else {
        const curCycle = this.db
          .prepare("SELECT failures, snapshot FROM memory_cycles WHERE id=?")
          .get(cycleId);
        const failures = Number(curCycle?.failures ?? 0) + 1;
        const curSnap = parseSnapshot(curCycle?.snapshot);
        if (failures < 3 && !["MEMORY_CYCLE_CHANGED"].includes(category)) {
          const waitMs = 1_000 * 2 ** Math.max(0, failures - 1);
          curSnap.retryAfter = errNowMs + waitMs;
          this.db
            .prepare(
              "UPDATE memory_cycles SET status='pending', failures=?, error=?, snapshot=? WHERE id=? AND status='processing'",
            )
            .run(failures, category, JSON.stringify(curSnap), cycleId);
          nextDelay = waitMs;
        } else {
          delete curSnap.retryAfter;
          const nextScheduled = cfg.autoReflect ? errNowMs + cfg.intervalHours * 3_600_000 : null;
          this.db
            .prepare(
              "UPDATE memory_cycles SET status='failed', failures=?, error=?, finished_at=?, snapshot=? WHERE id=? AND status='processing'",
            )
            .run(failures, category, errNowIso, JSON.stringify(curSnap), cycleId);
          this.db
            .prepare("UPDATE memory_state SET next_reflection_at=?, updated_at=? WHERE id=1")
            .run(nextScheduled, errNowIso);
          this.armSchedule();
        }
      }
      this.logs.write("WARN", "memory", "记忆反思周期执行异常。", { taskId: cycleId, code: category });
    } finally {
      this.controller = undefined;
      this.running = false;
      if (this.active) this.wake(nextDelay);
    }
  }

  private startAttempt(
    cycleId: string,
    stage: "synthesize" | "impression" | "overview",
    targetPersonId: string | null,
    modelId: string,
    promptText: string,
    inputXml: string,
    secrets: readonly string[],
  ): string {
    const attemptId = randomUUID();
    const nowIso = new Date(this.now()).toISOString();
    const numRow = this.db
      .prepare("SELECT coalesce(max(attempt_number), 0) + 1 AS nextNum FROM memory_attempts WHERE cycle_id=?")
      .get(cycleId);
    const attemptNum = Number(numRow?.nextNum ?? 1);
    const safePrompt = sanitizeDiagnostic(promptText, secrets, MAX_DIAGNOSTIC_PROMPT_BYTES).text;
    const safeInput = sanitizeDiagnostic(inputXml, secrets, MAX_DIAGNOSTIC_INPUT_BYTES).text;
    const safeModel = sanitizeDiagnostic(modelId, secrets, 128).text.trim() || null;

    this.db
      .prepare(
        `INSERT INTO memory_attempts(
          id, cycle_id, attempt_number, stage, target_person_id, model_id, status,
          input_bytes, prompt_text, input_text, started_at
        ) VALUES(?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?)`,
      )
      .run(
        attemptId,
        cycleId,
        attemptNum,
        stage,
        targetPersonId,
        safeModel,
        Buffer.byteLength(inputXml, "utf8"),
        safePrompt,
        safeInput,
        nowIso,
      );
    return attemptId;
  }

  private async invokeModel(
    cfg: MemorySettings,
    cycleId: string,
    promptText: string,
    inputXml: string,
    privateTexts: string[],
    attemptId: string,
    secrets: readonly string[],
  ): Promise<string> {
    this.controller = new AbortController();
    const timeout = AbortSignal.timeout(90_000);
    const signal = AbortSignal.any([this.controller.signal, timeout]);
    const callCtx: {
      taskId: string;
      stream?: boolean;
      privateTexts?: string[];
      maxOutputTokens?: number;
      responseMeta?: { finishReason?: string; truncated?: boolean };
    } = {
      taskId: cycleId,
      stream: cfg.stream,
      privateTexts,
      maxOutputTokens: cfg.maxOutputTokens,
    };

    const rawResponse = await abortable(
      this.callModel!(cfg.modelId, promptText, inputXml, signal, callCtx),
      signal,
    );
    const outputBytes = typeof rawResponse === "string" ? Buffer.byteLength(rawResponse, "utf8") : 0;
    const sanitizedOut =
      typeof rawResponse === "string"
        ? sanitizeDiagnostic(rawResponse, secrets, MAX_DIAGNOSTIC_OUTPUT_BYTES)
        : { text: "", clipped: false };
    const finishReason = callCtx.responseMeta?.finishReason ?? null;
    const truncated = callCtx.responseMeta?.truncated === true ? 1 : 0;

    this.db
      .prepare(
        `UPDATE memory_attempts
         SET output_bytes = ?, raw_output = ?, raw_output_clipped = ?, finish_reason = ?, output_truncated = ?
         WHERE id = ?`,
      )
      .run(outputBytes, sanitizedOut.text, sanitizedOut.clipped ? 1 : 0, finishReason, truncated, attemptId);

    return rawResponse;
  }

  private completeAttempt(attemptId: string): void {
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare("UPDATE memory_attempts SET status='done', finished_at=? WHERE id=? AND status='processing'")
      .run(nowIso, attemptId);
  }

  /** Read-only snapshot for #/model/memory; NEVER triggers any model request! */
  overview(filter: { status?: "active" | "inactive" | "all"; personId?: string } = {}) {
    const settings = this.settings();
    const secrets = collectPlatformSecrets(this.db);
    const agentMem = prepareMemoryForAgent(this.db);

    const stateRow = this.db
      .prepare(
        `SELECT last_processed_sequence AS lastProcessedSequence,
                revision,
                last_reflected_at AS lastReflectedAt,
                next_reflection_at AS nextReflectionAt,
                service_state AS serviceState,
                service_category AS serviceCategory,
                service_failures AS serviceFailures,
                service_retry_at AS serviceRetryAt
         FROM memory_state WHERE id = 1`,
      )
      .get();

    const maxSeq = this.maxEligibleSequence();
    const cursor = Number(stateRow?.lastProcessedSequence ?? 0);
    const pendingRawCount = Number(
      this.db
        .prepare(
          `SELECT count(*) AS n
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
           JOIN message_provenance p ON p.message_id = m.id
           WHERE m.sequence > ? AND ${ELIGIBLE_CONTEXT_RECORD_SQL}`,
        )
        .get(cursor)?.n ?? 0,
    );

    const linkedPeopleCount = Number(
      this.db
        .prepare(
          `SELECT count(DISTINCT mep.person_id) AS n
           FROM memory_entry_people mep
           JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
           JOIN people p ON p.id = mep.person_id AND p.merged_into_id IS NULL
           WHERE e.status = 'active'`,
        )
        .get()?.n ?? 0,
    );

    const ovRow = this.db
      .prepare(
        "SELECT content, status, based_on_revision AS basedRev, updated_at AS updatedAt FROM memory_overview WHERE id = 1",
      )
      .get();
    const currentRev = Number(stateRow?.revision ?? 0);
    let ovStatus: "active" | "stale" | "empty" = "empty";
    let ovContent: string | null = null;
    const ovUpdatedAt = typeof ovRow?.updatedAt === "string" ? ovRow.updatedAt : null;

    if (agentMem.loadStatus.entryCount === 0) {
      ovStatus = ovRow?.status === "stale" ? "stale" : "empty";
    } else if (ovRow && ovRow.status === "active" && Number(ovRow.basedRev) === currentRev && String(ovRow.content).trim()) {
      ovStatus = "active";
      ovContent = renderMemoryTextForDisplay(this.db, String(ovRow.content), secrets);
    } else if (ovRow && (ovRow.status === "stale" || (ovRow.status === "active" && Number(ovRow.basedRev) !== currentRev))) {
      ovStatus = "stale";
      ovContent = null; // Never serve outdated overview content after memory correction/forgetting
    }

    const entries = listMemoryEntriesForAdmin(this.db, filter);

    const cycles = this.db
      .prepare(
        `SELECT id, trigger_kind AS triggerKind, status, start_cursor AS startCursor,
                current_cursor AS currentCursor, target_sequence AS targetSequence,
                phase, batch_count AS batchCount, updated_impressions AS updatedImpressions,
                overview_updated AS overviewUpdated, failures, error,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
                (SELECT count(*) FROM memory_attempts a WHERE a.cycle_id = memory_cycles.id) AS attemptCount
         FROM memory_cycles
         ORDER BY created_at DESC
         LIMIT 50`,
      )
      .all()
      .map(c => ({
        id: String(c.id),
        triggerKind: String(c.triggerKind),
        status: String(c.status),
        startCursor: Number(c.startCursor),
        currentCursor: Number(c.currentCursor),
        targetSequence: Number(c.targetSequence),
        phase: String(c.phase),
        batchCount: Number(c.batchCount),
        updatedImpressions: Number(c.updatedImpressions),
        overviewUpdated: Number(c.overviewUpdated) === 1,
        failures: Number(c.failures),
        error: typeof c.error === "string" ? c.error : null,
        attemptCount: Number(c.attemptCount),
        createdAt: String(c.createdAt),
        startedAt: typeof c.startedAt === "string" ? c.startedAt : null,
        finishedAt: typeof c.finishedAt === "string" ? c.finishedAt : null,
      }));

    return {
      configured: Boolean(settings.modelId && this.callModel && this.providerReady()),
      settings,
      runtime: {
        activeEntryCount: agentMem.loadStatus.entryCount,
        linkedPersonCount: linkedPeopleCount,
        activeImpressionCount: agentMem.loadStatus.impressionCount,
        lastProcessedSequence: cursor,
        maxSequence: maxSeq,
        pendingMessageCount: pendingRawCount,
        lastReflectedAt: typeof stateRow?.lastReflectedAt === "string" ? stateRow.lastReflectedAt : null,
        nextReflectionAt:
          settings.autoReflect && typeof stateRow?.nextReflectionAt === "number"
            ? new Date(Number(stateRow.nextReflectionAt)).toISOString()
            : null,
        service: {
          state: String(stateRow?.serviceState ?? "idle"),
          category: String(stateRow?.serviceCategory ?? "NONE"),
          failures: Number(stateRow?.serviceFailures ?? 0),
          retryAt: typeof stateRow?.serviceRetryAt === "number" ? new Date(Number(stateRow.serviceRetryAt)).toISOString() : null,
        },
      },
      loadStatus: agentMem.loadStatus,
      memoryOverview: {
        status: ovStatus,
        content: ovContent,
        updatedAt: ovUpdatedAt,
      },
      entries,
      cycles,
    };
  }

  entryDetail(entryId: string) {
    return getMemoryEntryDetailForAdmin(this.db, entryId);
  }

  correctEntry(entryId: string, input: { content?: unknown; expectedVersion?: unknown }): MemoryEntryView {
    return correctMemoryEntryByUser(this.db, entryId, input);
  }

  forgetEntry(entryId: string, input: { expectedVersion?: unknown } = {}): void {
    forgetMemoryEntryByUser(this.db, entryId, input);
  }

  cycleDetail(cycleId: string) {
    const row = this.db
      .prepare(
        `SELECT id, trigger_kind AS triggerKind, status, start_cursor AS startCursor,
                current_cursor AS currentCursor, target_sequence AS targetSequence,
                phase, batch_count AS batchCount, updated_impressions AS updatedImpressions,
                overview_updated AS overviewUpdated, failures, error,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM memory_cycles WHERE id = ?`,
      )
      .get(cycleId);
    if (!row) throw new Error("NOT_FOUND");
    const secrets = collectPlatformSecrets(this.db);

    const attempts = this.db
      .prepare(
        `SELECT id, attempt_number AS attemptNumber, stage, target_person_id AS targetPersonId,
                model_id AS modelId, status, input_bytes AS inputBytes, output_bytes AS outputBytes,
                prompt_text AS promptText, input_text AS inputText, raw_output AS rawOutput,
                raw_output_clipped AS rawOutputClipped, finish_reason AS finishReason,
                output_truncated AS outputTruncated, validation_error AS validationError,
                error, started_at AS startedAt, finished_at AS finishedAt
         FROM memory_attempts
         WHERE cycle_id = ?
         ORDER BY attempt_number DESC`,
      )
      .all(cycleId)
      .map(a => ({
        id: String(a.id),
        attemptNumber: Number(a.attemptNumber),
        stage: String(a.stage),
        targetPerson:
          typeof a.targetPersonId === "string"
            ? {
                personId: a.targetPersonId,
                displayName: resolvePersonDisplayName(this.db, a.targetPersonId, secrets),
              }
            : null,
        modelId: typeof a.modelId === "string" ? a.modelId : null,
        status: String(a.status),
        inputBytes: typeof a.inputBytes === "number" ? Number(a.inputBytes) : null,
        outputBytes: typeof a.outputBytes === "number" ? Number(a.outputBytes) : null,
        promptText: typeof a.promptText === "string" ? a.promptText : null,
        inputText: typeof a.inputText === "string" ? a.inputText : null,
        rawOutput: typeof a.rawOutput === "string" ? a.rawOutput : null,
        rawOutputClipped: Number(a.rawOutputClipped) === 1,
        finishReason: typeof a.finishReason === "string" ? a.finishReason : null,
        outputTruncated: Number(a.outputTruncated) === 1,
        validationError: parseValidationError(a.validationError),
        error: typeof a.error === "string" ? a.error : null,
        startedAt: String(a.startedAt),
        finishedAt: typeof a.finishedAt === "string" ? a.finishedAt : null,
      }));

    return {
      cycle: {
        id: String(row.id),
        triggerKind: String(row.triggerKind),
        status: String(row.status),
        startCursor: Number(row.startCursor),
        currentCursor: Number(row.currentCursor),
        targetSequence: Number(row.targetSequence),
        phase: String(row.phase),
        batchCount: Number(row.batchCount),
        updatedImpressions: Number(row.updatedImpressions),
        overviewUpdated: Number(row.overviewUpdated) === 1,
        failures: Number(row.failures),
        error: typeof row.error === "string" ? row.error : null,
        createdAt: String(row.createdAt),
        startedAt: typeof row.startedAt === "string" ? row.startedAt : null,
        finishedAt: typeof row.finishedAt === "string" ? row.finishedAt : null,
      },
      attempts,
    };
  }
}
