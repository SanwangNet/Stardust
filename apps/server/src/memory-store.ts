import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { installConsolidationTables } from "./memory-consolidation-store.js";
import { contextAlias, personRef, redactContextText } from "./context-common.js";
import { ELIGIBLE_CONTEXT_RECORD_SQL } from "./context-lifecycle.js";
import { contextConversationId, escapeContextXml } from "./context-xml.js";
import { MAX_SPLIT_SOURCE_REFERENCES, type MemoryClassification, type MemoryKind } from "./memory-plan.js";

export const MEMORY_SETTINGS_KEY = "memory.v1";
export const DEFAULT_MEMORY_INTERVAL_HOURS = 72;
export const DEFAULT_MEMORY_TIMEOUT_MS = 300_000;
export const MIN_MEMORY_TIMEOUT_MS = 10_000;
export const MAX_MEMORY_TIMEOUT_MS = 1_800_000;
export const DEFAULT_MEMORY_INPUT_BUDGET_BYTES = 32_000;
export const DEFAULT_MEMORY_MAX_OUTPUT_TOKENS = 3_000;
export const DEFAULT_MEMORY_LOAD_BUDGET_BYTES = 12_000;

export type MemorySettings = {
  autoConsolidate: boolean;
  consolidationIntervalHours: number;
  consolidationInputBudgetBytes: number;
  consolidationBatchSize: number;
  consolidationModelId: string;
  autoReflect: boolean;
  intervalHours: number;
  modelId: string;
  prompt: string;
  stream: boolean;
  timeoutMs: number;
  inputBudgetBytes: number;
  maxOutputTokens: number;
  loadBudgetBytes: number;
  semanticEnabled: boolean;
  candidateLimit: number;
  minimumSimilarity: number;
  queryBudgetBytes: number;
  reflectionCandidateBudgetBytes: number;
};

export const defaultMemorySettings: MemorySettings = {
  autoConsolidate: false,
  consolidationIntervalHours: 168,
  consolidationInputBudgetBytes: 32_000,
  consolidationBatchSize: 8,
  consolidationModelId: "",
  autoReflect: true,
  intervalHours: DEFAULT_MEMORY_INTERVAL_HOURS,
  modelId: "",
  prompt: "",
  stream: false,
  timeoutMs: DEFAULT_MEMORY_TIMEOUT_MS,
  inputBudgetBytes: DEFAULT_MEMORY_INPUT_BUDGET_BYTES,
  maxOutputTokens: DEFAULT_MEMORY_MAX_OUTPUT_TOKENS,
  loadBudgetBytes: DEFAULT_MEMORY_LOAD_BUDGET_BYTES,
  semanticEnabled: true,
  candidateLimit: 16,
  minimumSimilarity: 0.35,
  queryBudgetBytes: 1600,
  reflectionCandidateBudgetBytes: 10_000,
};

export type MemoryLoadStatus = {
  state: "empty" | "loaded" | "retrieved";
  totalBytes: number;
  totalBytesIsLowerBound?: boolean;
  loadedBytes: number;
  budgetBytes: number;
  entryCount: number;
  impressionCount: number;
  pressureRatio: number;
  warning: string | null;
};

export type MemoryPersonSummary = {
  personId: string;
  personRef: string;
  displayName: string;
  status: string;
};

export type MemoryEntryView = {
  id: string;
  version: number;
  content: string;
  rawContent: string;
  status: "active" | "forgotten" | "merged" | "split" | "invalid";
  origin: "reflection" | "user_corrected";
  userCorrectedSequence: number | null;
  forgottenBy: "model" | "user" | null;
  mergedIntoId: string | null;
  sourceCount: number;
  people: MemoryPersonSummary[];
  kind: MemoryKind;
  subjects: MemoryPersonSummary[];
  createdAt: string;
  updatedAt: string;
};

export const memoryPersonRef = personRef;

const attr = (name: string, value: string | undefined | null) =>
  value ? ` ${name}="${escapeContextXml(value, true)}"` : "";

export function hasMemoryTables(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_entries'").get(),
  );
}

export function hasMemoryDiagnosticColumns(db: DatabaseSync): boolean {
  if (!hasMemoryTables(db)) return false;
  const cols = new Set(db.prepare("PRAGMA table_info(memory_attempts)").all().map(r => String(r.name)));
  return ["request_stream", "duration_ms", "error_diagnostic", "timeout_ms", "cancel_source"].every(col => cols.has(col));
}

export function ensureMemoryDiagnosticColumns(db: DatabaseSync): void {
  const cols = new Set(db.prepare("PRAGMA table_info(memory_attempts)").all().map(r => String(r.name)));
  const additions: [string, string][] = [
    ["request_stream", "INTEGER CHECK(request_stream IN (0, 1))"],
    ["duration_ms", "INTEGER CHECK(duration_ms >= 0)"],
    ["error_diagnostic", "TEXT"],
    ["timeout_ms", "INTEGER CHECK(timeout_ms > 0)"],
    ["cancel_source", "TEXT"],
  ];
  for (const [col, def] of additions) {
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE memory_attempts ADD COLUMN ${col} ${def};`);
    }
  }
}

export function installMemoryTriggers(db: DatabaseSync): void {
  const affectedPeople = (messageId: string) => `
    SELECT p.person_id
    FROM memory_entry_subjects p
    JOIN memory_entries e ON e.id=p.entry_id AND e.version=p.version
    JOIN memory_sources s ON s.entry_id=e.id AND s.version=e.version
    WHERE e.status='active' AND s.message_id=${messageId}`;
  db.exec(`
    DROP TRIGGER IF EXISTS memory_message_deleted;
    DROP TRIGGER IF EXISTS memory_message_changed;
    DROP TRIGGER IF EXISTS memory_provenance_changed;

    CREATE TRIGGER memory_message_deleted BEFORE DELETE ON messages BEGIN
      UPDATE memory_person_impressions
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            needs_refresh = 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE person_id IN (
          SELECT mep.person_id
          FROM memory_entry_people mep
          JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = OLD.id
          UNION
          ${affectedPeople("OLD.id")}
          UNION
          SELECT ie.person_id
          FROM memory_impression_entries ie
          JOIN memory_entries e ON e.id = ie.entry_id
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = OLD.id
        );
      UPDATE memory_overview
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = OLD.id
        );
      UPDATE memory_state
        SET revision = revision + 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = OLD.id
        );
      UPDATE memory_entries
        SET status = 'invalid',
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE status = 'active' AND EXISTS (
          SELECT 1 FROM memory_sources s
          WHERE s.entry_id = memory_entries.id AND s.version = memory_entries.version AND s.message_id = OLD.id
        );
    END;

    CREATE TRIGGER memory_message_changed AFTER UPDATE OF content, status, conversation_id ON messages
      WHEN NEW.content IS NOT OLD.content OR NEW.status IS NOT OLD.status OR NEW.conversation_id IS NOT OLD.conversation_id BEGIN
      UPDATE memory_person_impressions
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            needs_refresh = 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE person_id IN (
          SELECT mep.person_id
          FROM memory_entry_people mep
          JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.id
          UNION
          ${affectedPeople("NEW.id")}
          UNION
          SELECT ie.person_id
          FROM memory_impression_entries ie
          JOIN memory_entries e ON e.id = ie.entry_id
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.id
        );
      UPDATE memory_overview
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.id
        );
      UPDATE memory_state
        SET revision = revision + 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.id
        );
      UPDATE memory_entries
        SET status = 'invalid',
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE status = 'active' AND EXISTS (
          SELECT 1 FROM memory_sources s
          WHERE s.entry_id = memory_entries.id AND s.version = memory_entries.version AND s.message_id = NEW.id
        );
    END;

    CREATE TRIGGER memory_provenance_changed AFTER UPDATE OF channel_id, provider, provenance_kind, author_kind, account_key, sender_key, space_key, conversation_type ON message_provenance
      WHEN NEW.channel_id IS NOT OLD.channel_id OR NEW.provider IS NOT OLD.provider OR NEW.provenance_kind IS NOT OLD.provenance_kind
        OR NEW.author_kind IS NOT OLD.author_kind OR NEW.account_key IS NOT OLD.account_key OR NEW.sender_key IS NOT OLD.sender_key
        OR NEW.space_key IS NOT OLD.space_key OR NEW.conversation_type IS NOT OLD.conversation_type BEGIN
      UPDATE memory_person_impressions
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            needs_refresh = 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE person_id IN (
          SELECT mep.person_id
          FROM memory_entry_people mep
          JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.message_id
          UNION
          ${affectedPeople("NEW.message_id")}
          UNION
          SELECT ie.person_id
          FROM memory_impression_entries ie
          JOIN memory_entries e ON e.id = ie.entry_id
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.message_id
        );
      UPDATE memory_overview
        SET status = CASE WHEN status = 'active' THEN 'stale' ELSE status END,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.message_id
        );
      UPDATE memory_state
        SET revision = revision + 1,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND EXISTS (
          SELECT 1 FROM memory_entries e
          JOIN memory_sources s ON s.entry_id = e.id AND s.version = e.version
          WHERE e.status = 'active' AND s.message_id = NEW.message_id
        );
      UPDATE memory_entries
        SET status = 'invalid',
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE status = 'active' AND EXISTS (
          SELECT 1 FROM memory_sources s
          WHERE s.entry_id = memory_entries.id AND s.version = memory_entries.version AND s.message_id = NEW.message_id
        );
    END;
  `);
}

export function installMemoryTables(db: DatabaseSync, nowMs = Date.now()): void {
  installConsolidationTables(db);
  const nowIso = new Date(nowMs).toISOString();
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      last_processed_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_processed_sequence >= 0),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      last_reflected_at TEXT,
      next_reflection_at INTEGER,
      service_state TEXT NOT NULL DEFAULT 'idle',
      service_category TEXT NOT NULL DEFAULT 'NONE',
      service_failures INTEGER NOT NULL DEFAULT 0,
      service_retry_at INTEGER,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_entries (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version > 0),
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'forgotten', 'merged', 'split', 'invalid')),
      origin TEXT NOT NULL DEFAULT 'reflection' CHECK(origin IN ('reflection', 'user_corrected')),
      user_corrected_sequence INTEGER,
      forgotten_by TEXT CHECK(forgotten_by IN ('model', 'user')),
      merged_into_id TEXT REFERENCES memory_entries(id) ON DELETE SET NULL,
      source_count INTEGER NOT NULL DEFAULT 0 CHECK(source_count >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_entries_status ON memory_entries(status, updated_at DESC, id);

    CREATE TABLE IF NOT EXISTS memory_versions (
      entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK(version > 0),
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      actor TEXT NOT NULL CHECK(actor IN ('reflection', 'user', 'system')),
      cycle_id TEXT,
      source_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY(entry_id, version)
    );

    CREATE TABLE IF NOT EXISTS memory_sources (
      entry_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      PRIMARY KEY(entry_id, version, message_id),
      FOREIGN KEY(entry_id, version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memory_sources_message ON memory_sources(message_id);

    CREATE TABLE IF NOT EXISTS memory_entry_people (
      entry_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
      PRIMARY KEY(entry_id, version, person_id),
      FOREIGN KEY(entry_id, version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memory_entry_people_person ON memory_entry_people(person_id, entry_id);

    CREATE TABLE IF NOT EXISTS memory_splits (
      id TEXT PRIMARY KEY,
      parent_entry_id TEXT NOT NULL,
      parent_version INTEGER NOT NULL CHECK(parent_version > 0),
      parent_split_version INTEGER NOT NULL CHECK(parent_split_version = parent_version + 1),
      split_at TEXT NOT NULL,
      actor TEXT NOT NULL CHECK(actor IN ('reflection', 'user', 'system')),
      cycle_id TEXT,
      UNIQUE(parent_entry_id),
      FOREIGN KEY(parent_entry_id, parent_version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE,
      FOREIGN KEY(parent_entry_id, parent_split_version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memory_splits_parent ON memory_splits(parent_entry_id, parent_version);

    CREATE TABLE IF NOT EXISTS memory_split_children (
      split_id TEXT NOT NULL REFERENCES memory_splits(id) ON DELETE CASCADE,
      child_entry_id TEXT NOT NULL,
      child_version INTEGER NOT NULL CHECK(child_version > 0),
      PRIMARY KEY(split_id, child_entry_id),
      UNIQUE(child_entry_id, child_version),
      FOREIGN KEY(child_entry_id, child_version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memory_split_children_entry ON memory_split_children(child_entry_id, child_version);

    CREATE TABLE IF NOT EXISTS memory_person_impressions (
      person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'stale', 'empty', 'invalid')),
      needs_refresh INTEGER NOT NULL DEFAULT 0 CHECK(needs_refresh IN (0, 1)),
      cycle_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_impression_entries (
      person_id TEXT NOT NULL REFERENCES memory_person_impressions(person_id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
      entry_version INTEGER NOT NULL CHECK(entry_version > 0),
      PRIMARY KEY(person_id, entry_id)
    );

    CREATE TABLE IF NOT EXISTS memory_overview (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'stale', 'empty')),
      based_on_revision INTEGER NOT NULL DEFAULT 0,
      cycle_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_cycles (
      id TEXT PRIMARY KEY,
      trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled', 'manual', 'catchup')),
      status TEXT NOT NULL CHECK(status IN ('pending', 'processing', 'done', 'failed', 'cancelled', 'skipped')),
      start_cursor INTEGER NOT NULL CHECK(start_cursor >= 0),
      current_cursor INTEGER NOT NULL CHECK(current_cursor >= 0),
      target_sequence INTEGER NOT NULL CHECK(target_sequence >= 0),
      phase TEXT NOT NULL CHECK(phase IN ('synthesize', 'impressions', 'overview', 'done')),
      snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
      batch_count INTEGER NOT NULL DEFAULT 0,
      updated_impressions INTEGER NOT NULL DEFAULT 0,
      overview_updated INTEGER NOT NULL DEFAULT 0 CHECK(overview_updated IN (0, 1)),
      failures INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_one_open_cycle ON memory_cycles(status) WHERE status IN ('pending', 'processing');

    CREATE TABLE IF NOT EXISTS memory_attempts (
      id TEXT PRIMARY KEY,
      cycle_id TEXT NOT NULL REFERENCES memory_cycles(id) ON DELETE CASCADE,
      attempt_number INTEGER NOT NULL CHECK(attempt_number > 0),
      stage TEXT NOT NULL CHECK(stage IN ('synthesize', 'impression', 'overview')),
      target_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
      model_id TEXT,
      request_stream INTEGER CHECK(request_stream IN (0, 1)),
      timeout_ms INTEGER CHECK(timeout_ms > 0),
      duration_ms INTEGER CHECK(duration_ms >= 0),
      status TEXT NOT NULL CHECK(status IN ('processing', 'done', 'failed', 'cancelled')),
      input_bytes INTEGER,
      output_bytes INTEGER,
      prompt_text TEXT,
      input_text TEXT,
      raw_output TEXT,
      raw_output_clipped INTEGER NOT NULL DEFAULT 0,
      finish_reason TEXT,
      output_truncated INTEGER,
      validation_error TEXT,
      error_diagnostic TEXT,
      cancel_source TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE(cycle_id, attempt_number)
    );
    CREATE INDEX IF NOT EXISTS memory_attempts_cycle ON memory_attempts(cycle_id, attempt_number DESC);
  `);
  const kindColumn = "TEXT NOT NULL DEFAULT 'unclassified' CHECK(kind IN ('unclassified','global','person','relationship'))";
  let upgraded = false;
  for (const table of ["memory_entries", "memory_versions"]) {
    if (db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === "kind")) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN kind ${kindColumn}`);
    upgraded = true;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_entry_subjects (
      entry_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
      PRIMARY KEY(entry_id, version, person_id),
      FOREIGN KEY(entry_id, version) REFERENCES memory_versions(entry_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memory_entry_subjects_person ON memory_entry_subjects(person_id, entry_id, version);
  `);
  if (!db.prepare("PRAGMA table_info(memory_person_impressions)").all().some(column => column.name === "legacy_content")) {
    db.exec(`ALTER TABLE memory_person_impressions ADD COLUMN legacy_content TEXT;
      ALTER TABLE memory_person_impressions ADD COLUMN legacy_updated_at TEXT;`);
  }
  if (upgraded) {
    db.exec(`UPDATE memory_person_impressions
      SET legacy_content=content, legacy_updated_at=updated_at,
          status=CASE WHEN status='active' THEN 'stale' ELSE status END,
          needs_refresh=CASE WHEN status='active' THEN 1 ELSE needs_refresh END
      WHERE trim(content)!=''`);
    db.exec("UPDATE memory_overview SET status='stale' WHERE status='active'");
  }
  ensureMemoryDiagnosticColumns(db);
  installMemoryTriggers(db);

  const settings = readMemorySettingsFromDb(db);
  if (!db.prepare("SELECT 1 FROM agent_settings WHERE key=?").get(MEMORY_SETTINGS_KEY)) {
    db.prepare("INSERT INTO agent_settings(key, value) VALUES(?, ?)").run(MEMORY_SETTINGS_KEY, JSON.stringify(settings));
  }
  const initialNext = settings.autoReflect && settings.modelId ? nowMs + settings.intervalHours * 3_600_000 : null;
  db.prepare(`INSERT OR IGNORE INTO memory_state(id, last_processed_sequence, revision, next_reflection_at, updated_at)
    VALUES(1, 0, 0, ?, ?)`).run(initialNext, nowIso);
  db.prepare(`INSERT OR IGNORE INTO memory_overview(id, content, status, based_on_revision, updated_at)
    VALUES(1, '', 'empty', 0, ?)`).run(nowIso);
}

/** Rebuilds only the entry table so existing version/source/people foreign keys keep their target name. */
export function migrateMemorySplitStatus(db: DatabaseSync): void {
  if (!hasMemoryTables(db)) return;
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_entries'").get();
  if (typeof schema?.sql === "string" && /'split'/.test(schema.sql)) return;
  const foreignKeys = Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 0);
  if (foreignKeys !== 0) throw new Error("MEMORY_SPLIT_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF");

  db.exec(`
    DROP TRIGGER IF EXISTS memory_message_deleted;
    DROP TRIGGER IF EXISTS memory_message_changed;
    DROP TRIGGER IF EXISTS memory_provenance_changed;
    CREATE TABLE memory_entries_m3_1 (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version > 0),
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'forgotten', 'merged', 'split', 'invalid')),
      origin TEXT NOT NULL DEFAULT 'reflection' CHECK(origin IN ('reflection', 'user_corrected')),
      user_corrected_sequence INTEGER,
      forgotten_by TEXT CHECK(forgotten_by IN ('model', 'user')),
      merged_into_id TEXT REFERENCES memory_entries_m3_1(id) ON DELETE SET NULL,
      source_count INTEGER NOT NULL DEFAULT 0 CHECK(source_count >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO memory_entries_m3_1(
      id, version, content, status, origin, user_corrected_sequence, forgotten_by,
      merged_into_id, source_count, created_at, updated_at
    )
    SELECT
      id, version, content, status, origin, user_corrected_sequence, forgotten_by,
      merged_into_id, source_count, created_at, updated_at
    FROM memory_entries;
    DROP TABLE memory_entries;
    ALTER TABLE memory_entries_m3_1 RENAME TO memory_entries;
    CREATE INDEX memory_entries_status ON memory_entries(status, updated_at DESC, id);
  `);
}

export function readMemorySettingsFromDb(db: DatabaseSync): MemorySettings {
  try {
    const row = db.prepare("SELECT value FROM agent_settings WHERE key=?").get(MEMORY_SETTINGS_KEY);
    if (row && typeof row.value === "string") {
      const raw = JSON.parse(row.value) as Partial<MemorySettings>;
      return {
        autoReflect: typeof raw.autoReflect === "boolean" ? raw.autoReflect : defaultMemorySettings.autoReflect,
        intervalHours:
          typeof raw.intervalHours === "number" && Number.isSafeInteger(raw.intervalHours) && raw.intervalHours >= 1 && raw.intervalHours <= 720
            ? raw.intervalHours
            : defaultMemorySettings.intervalHours,
        modelId: typeof raw.modelId === "string" ? raw.modelId : defaultMemorySettings.modelId,
        prompt: typeof raw.prompt === "string" ? raw.prompt : defaultMemorySettings.prompt,
        stream: typeof raw.stream === "boolean" ? raw.stream : defaultMemorySettings.stream,
        timeoutMs:
          typeof raw.timeoutMs === "number" &&
          Number.isSafeInteger(raw.timeoutMs) &&
          raw.timeoutMs >= MIN_MEMORY_TIMEOUT_MS &&
          raw.timeoutMs <= MAX_MEMORY_TIMEOUT_MS
            ? raw.timeoutMs
            : defaultMemorySettings.timeoutMs,
        inputBudgetBytes:
          typeof raw.inputBudgetBytes === "number" && Number.isSafeInteger(raw.inputBudgetBytes) && raw.inputBudgetBytes >= 4096 && raw.inputBudgetBytes <= 200_000
            ? raw.inputBudgetBytes
            : defaultMemorySettings.inputBudgetBytes,
        maxOutputTokens:
          typeof raw.maxOutputTokens === "number" && Number.isSafeInteger(raw.maxOutputTokens) && raw.maxOutputTokens >= 256 && raw.maxOutputTokens <= 16_384
            ? raw.maxOutputTokens
            : defaultMemorySettings.maxOutputTokens,
        loadBudgetBytes:
          typeof raw.loadBudgetBytes === "number" && Number.isSafeInteger(raw.loadBudgetBytes) && raw.loadBudgetBytes >= 512 && raw.loadBudgetBytes <= 500_000
            ? raw.loadBudgetBytes
            : defaultMemorySettings.loadBudgetBytes,
        semanticEnabled: typeof raw.semanticEnabled === "boolean" ? raw.semanticEnabled : defaultMemorySettings.semanticEnabled,
        autoConsolidate: raw.autoConsolidate === true,
        consolidationModelId: validMemoryModelId(raw.consolidationModelId) ? raw.consolidationModelId.trim() : "",
        ...readNumericMemorySettings(raw, defaultMemorySettings, false),
      };
    }
  } catch {
    /* Fall back to Core defaults on malformed row. */
  }
  return { ...defaultMemorySettings };
}

function validMemoryModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

const numericSettingRanges = {
  consolidationIntervalHours: [1, 720],
  consolidationInputBudgetBytes: [4096, 200_000],
  consolidationBatchSize: [1, 32],
  candidateLimit: [1, 64],
  minimumSimilarity: [-1, 1],
  queryBudgetBytes: [128, 8000],
  reflectionCandidateBudgetBytes: [0, 200_000],
} as const;

function readNumericMemorySettings(raw: Record<string, unknown>, defaults: MemorySettings, strict: boolean) {
  const values = {} as Pick<MemorySettings, keyof typeof numericSettingRanges>;
  for (const key of Object.keys(numericSettingRanges) as (keyof typeof numericSettingRanges)[]) {
    const value = raw[key];
    const [min, max] = numericSettingRanges[key];
    if (
      typeof value === "number" && Number.isFinite(value) && value >= min && value <= max &&
      (key === "minimumSimilarity" || Number.isSafeInteger(value))
    ) {
      values[key] = value;
    } else {
      if (strict && value !== undefined) throw new Error("INVALID_INPUT");
      values[key] = defaults[key];
    }
  }
  return values;
}

export function validateMemorySettingsInput(input: unknown, current: MemorySettings): MemorySettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_INPUT");
  const raw = input as Record<string, unknown>;
  const allowed = new Set([
    "autoConsolidate",
    "consolidationModelId",
    "autoReflect",
    "intervalHours",
    "modelId",
    "prompt",
    "stream",
    "timeoutMs",
    "inputBudgetBytes",
    "maxOutputTokens",
    "loadBudgetBytes",
    "semanticEnabled",
    ...Object.keys(numericSettingRanges),
  ]);
  if (!Object.keys(raw).length || Object.keys(raw).some(k => !allowed.has(k))) {
    throw new Error("INVALID_INPUT");
  }
  const autoConsolidate = raw.autoConsolidate === undefined ? current.autoConsolidate : raw.autoConsolidate;
  const consolidationModelId = raw.consolidationModelId === undefined ? current.consolidationModelId : raw.consolidationModelId;
  if (typeof autoConsolidate !== "boolean" || !validMemoryModelId(consolidationModelId)) throw new Error("INVALID_INPUT");
  const autoReflect = raw.autoReflect === undefined ? current.autoReflect : raw.autoReflect;
  const intervalHours = raw.intervalHours === undefined ? current.intervalHours : raw.intervalHours;
  const modelId = raw.modelId === undefined ? current.modelId : raw.modelId;
  const prompt = raw.prompt === undefined ? current.prompt : raw.prompt;
  const stream = raw.stream === undefined ? current.stream : raw.stream;
  const timeoutMs = raw.timeoutMs === undefined ? current.timeoutMs : raw.timeoutMs;
  const inputBudgetBytes = raw.inputBudgetBytes === undefined ? current.inputBudgetBytes : raw.inputBudgetBytes;
  const maxOutputTokens = raw.maxOutputTokens === undefined ? current.maxOutputTokens : raw.maxOutputTokens;
  const loadBudgetBytes = raw.loadBudgetBytes === undefined ? current.loadBudgetBytes : raw.loadBudgetBytes;
  const semanticEnabled = raw.semanticEnabled === undefined ? current.semanticEnabled : raw.semanticEnabled;

  if (
    typeof autoReflect !== "boolean" || typeof semanticEnabled !== "boolean" ||
    typeof intervalHours !== "number" ||
    !Number.isSafeInteger(intervalHours) ||
    intervalHours < 1 ||
    intervalHours > 720 ||
    typeof modelId !== "string" ||
    modelId.length > 256 ||
    /[\x00-\x1f\x7f]/.test(modelId) ||
    typeof prompt !== "string" ||
    Buffer.byteLength(prompt, "utf8") > 8000 ||
    typeof stream !== "boolean" ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_MEMORY_TIMEOUT_MS ||
    timeoutMs > MAX_MEMORY_TIMEOUT_MS ||
    typeof inputBudgetBytes !== "number" ||
    !Number.isSafeInteger(inputBudgetBytes) ||
    inputBudgetBytes < 4096 ||
    inputBudgetBytes > 200_000 ||
    typeof maxOutputTokens !== "number" ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 256 ||
    maxOutputTokens > 16_384 ||
    typeof loadBudgetBytes !== "number" ||
    !Number.isSafeInteger(loadBudgetBytes) ||
    loadBudgetBytes < 512 ||
    loadBudgetBytes > 500_000
  ) {
    throw new Error("INVALID_INPUT");
  }

  return {
    autoConsolidate,
    consolidationModelId: consolidationModelId.trim(),
    autoReflect,
    intervalHours,
    modelId: modelId.trim(),
    prompt: prompt.trim(),
    stream,
    timeoutMs,
    inputBudgetBytes,
    maxOutputTokens,
    loadBudgetBytes,
    semanticEnabled,
    ...readNumericMemorySettings(raw, current, true),
  };
}

export function collectPlatformSecrets(db: DatabaseSync): string[] {
  const secrets = new Set<string>();
  for (const row of db.prepare("SELECT external_id AS ext, account_id AS acc FROM identities").all()) {
    if (typeof row.ext === "string" && row.ext) secrets.add(row.ext);
    if (typeof row.acc === "string" && row.acc) secrets.add(row.acc);
  }
  for (const row of db.prepare("SELECT external_id AS ext, account_id AS acc FROM spaces").all()) {
    if (typeof row.ext === "string" && row.ext) secrets.add(row.ext);
    if (typeof row.acc === "string" && row.acc) secrets.add(row.acc);
  }
  for (const row of db.prepare("SELECT id FROM people").all()) {
    if (typeof row.id === "string" && row.id) secrets.add(row.id);
  }
  return [...secrets];
}

export type PersonNameInfo = {
  personRef: string;
  displayName: string;
  named?: string;
};

export function resolvePersonNameInfo(
  db: DatabaseSync,
  personId: string,
  options: { currentSceneName?: string | null; secrets?: readonly (string | null | undefined)[] } = {},
): PersonNameInfo {
  const ref = personRef(personId);
  const hasAudit = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='people_audit'").get());
  const row = db
    .prepare(
      `SELECT p.manual_name AS manualName,
        CASE WHEN p.display_name_source != 'manual'
          AND NOT EXISTS (SELECT 1 FROM identities i0 WHERE i0.person_id = p.id)
          ${hasAudit ? "AND NOT EXISTS (SELECT 1 FROM people_audit a WHERE (a.source_person_id = p.id OR a.target_person_id = p.id) AND a.operation IN ('person_split','identity_reassign','identity_detach'))" : ""}
          THEN p.display_name END AS fallbackUnboundName,
        (SELECT cand.name FROM (
          SELECT m.display_name AS name, m.display_name_observed_at AS observed_at, 0 AS kind_rank, m.id AS tie_id
            FROM identities i JOIN memberships m ON m.identity_id = i.id
            WHERE i.person_id = p.id AND m.display_name IS NOT NULL AND trim(m.display_name) != ''
          UNION ALL
          SELECT i.display_name AS name, i.display_name_observed_at AS observed_at, 1 AS kind_rank, i.id AS tie_id
            FROM identities i
            WHERE i.person_id = p.id AND i.display_name IS NOT NULL AND trim(i.display_name) != ''
        ) cand ORDER BY cand.observed_at DESC, cand.kind_rank ASC, cand.tie_id ASC LIMIT 1) AS otherIdentityName
      FROM people p WHERE p.id = ?`,
    )
    .get(personId);
  const candidates = [
    typeof row?.manualName === "string" ? row.manualName.trim() : "",
    typeof options.currentSceneName === "string" ? options.currentSceneName.trim() : "",
    typeof row?.otherIdentityName === "string" ? row.otherIdentityName.trim() : "",
    typeof row?.fallbackUnboundName === "string" ? row.fallbackUnboundName.trim() : "",
  ];
  const raw = candidates.find(Boolean) ?? "";
  if (!raw) return { personRef: ref, displayName: ref };
  const safe = redactContextText(raw, [personId, ...(options.secrets ?? [])]).trim();
  if (!safe) return { personRef: ref, displayName: ref };
  return { personRef: ref, displayName: safe, named: safe };
}

export function resolvePersonDisplayName(
  db: DatabaseSync,
  personId: string,
  extraSecrets: readonly string[] = [],
  currentSceneName?: string | null,
): string {
  return resolvePersonNameInfo(db, personId, { currentSceneName, secrets: extraSecrets }).displayName;
}

export function resolvePersonSummary(db: DatabaseSync, personId: string, secrets: readonly string[] = []): MemoryPersonSummary | null {
  const row = db.prepare("SELECT id, status, merged_into_id AS mergedIntoId FROM people WHERE id=?").get(personId);
  if (!row) return null;
  return {
    personId: String(row.id),
    personRef: memoryPersonRef(String(row.id)),
    displayName: resolvePersonDisplayName(db, String(row.id), secrets),
    status: row.mergedIntoId ? "merged" : String(row.status),
  };
}

export function resolvePersonSenderAliases(db: DatabaseSync, personId: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT m.conversation_id AS conversationId, p.sender_key AS senderKey
       FROM identities i
       LEFT JOIN spaces sp ON sp.id = i.scope_space_id
       JOIN message_provenance p
         ON p.provider = 'qq' AND p.channel_id = 'qq-bot' AND p.provenance_kind = 'trusted_channel'
         AND p.account_key = i.account_id AND p.sender_key = i.external_id
         AND ((i.identity_type = 'qq_group_member' AND i.scope_kind = 'space' AND p.conversation_type = 'group' AND p.space_key = sp.external_id)
           OR (i.identity_type = 'qq_c2c_user' AND i.scope_kind = 'account' AND p.conversation_type = 'private'))
       JOIN messages m ON m.id = p.message_id
       WHERE i.person_id = ?
       LIMIT 24`,
    )
    .all(personId);
  const aliases = new Set<string>();
  for (const row of rows) {
    if (typeof row.conversationId === "string" && typeof row.senderKey === "string") {
      aliases.add(contextAlias(row.conversationId, row.senderKey));
    }
  }
  return [...aliases];
}

export function redactMemoryStorageText(rawContent: string, secrets: readonly string[] = []): string {
  let output = "";
  let offset = 0;
  for (const match of rawContent.matchAll(/\[\[person:([0-9a-f-]{36})\]\]/gi)) {
    output += redactContextText(rawContent.slice(offset, match.index), [...secrets]);
    output += match[0];
    offset = match.index! + match[0].length;
  }
  return output + redactContextText(rawContent.slice(offset), [...secrets]);
}

export function renderMemoryTextForDisplay(db: DatabaseSync, rawContent: string, secrets: readonly string[] = []): string {
  let output = "";
  let offset = 0;
  for (const match of rawContent.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
    const token = match[1]!;
    output += rawContent.slice(offset, match.index);
    const personRow = db.prepare("SELECT id FROM people WHERE id=?").get(token);
    output += personRow ? resolvePersonDisplayName(db, token, secrets) : token;
    offset = match.index! + match[0].length;
  }
  return redactContextText(output + rawContent.slice(offset), [...secrets]);
}

export function renderMemoryTextForXml(
  db: DatabaseSync,
  rawContent: string,
  secrets: readonly string[] = [],
  refByPersonId?: ReadonlyMap<string, { ref: string; name: string }>,
): string {
  let output = "";
  let offset = 0;
  const redactSlice = (part: string) => escapeContextXml(redactContextText(part, [...secrets]));
  for (const match of rawContent.matchAll(/\[\[person:([^\]\[]+)\]\]/g)) {
    const personId = match[1]!;
    output += redactSlice(rawContent.slice(offset, match.index));
    const resolved = refByPersonId?.get(personId) ?? {
      ref: memoryPersonRef(personId),
      name: resolvePersonDisplayName(db, personId, secrets),
    };
    const exists = Boolean(db.prepare("SELECT 1 FROM people WHERE id=? AND merged_into_id IS NULL").get(personId));
    output += exists
      ? `<person${attr("ref", resolved.ref)}>${escapeContextXml(resolved.name)}</person>`
      : redactSlice(resolved.name);
    offset = match.index! + match[0].length;
  }
  return output + redactSlice(rawContent.slice(offset));
}

const VALID_MEMORY_SOURCE_SQL = `SELECT m.id, m.sequence, m.conversation_id AS conversationId, m.role, m.content, m.created_at AS createdAt,
  c.channel_id AS channelId, p.conversation_type AS conversationType, p.account_key AS accountKey,
  p.sender_key AS senderKey, p.space_key AS spaceKey, p.author_kind AS authorKind
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  JOIN message_provenance p ON p.message_id = m.id
  WHERE m.id = ? AND ${ELIGIBLE_CONTEXT_RECORD_SQL}`;

export function memorySourceStillValid(db: DatabaseSync, messageId: string): boolean {
  return Boolean(db.prepare(VALID_MEMORY_SOURCE_SQL).get(messageId));
}

export function readMemorySubjectIds(db: DatabaseSync, entryId: string, version: number): string[] {
  return db.prepare(
    "SELECT person_id FROM memory_entry_subjects WHERE entry_id=? AND version=? ORDER BY person_id",
  ).all(entryId, version).map(row => String(row.person_id));
}

function subjectsHaveEvidence(db: DatabaseSync, entryId: string, version: number, subjectIds: readonly string[]): boolean {
  if (!subjectIds.length) return true;
  const sources = db.prepare("SELECT message_id FROM memory_sources WHERE entry_id=? AND version=?").all(entryId, version);
  const evidence = db.prepare(VALID_MEMORY_SOURCE_SQL);
  const people = new Set(sources.map(source => {
    const row = evidence.get(String(source.message_id));
    return row ? resolveMessagePersonId(db, row) : null;
  }));
  return subjectIds.every(id => people.has(id));
}

/** Called after the version and its evidence have been written, under the same write transaction. */
export function writeMemoryClassification(
  db: DatabaseSync, entryId: string, version: number, classification: MemoryClassification,
): void {
  if (!subjectsHaveEvidence(db, entryId, version, classification.subjectIds)) throw new Error("MEMORY_SUBJECT_EVIDENCE_CHANGED");
  db.prepare("UPDATE memory_entries SET kind=? WHERE id=? AND version=?").run(classification.kind, entryId, version);
  db.prepare("UPDATE memory_versions SET kind=? WHERE entry_id=? AND version=?").run(classification.kind, entryId, version);
  const insert = db.prepare("INSERT INTO memory_entry_subjects(entry_id, version, person_id) VALUES(?,?,?)");
  for (const id of classification.subjectIds) insert.run(entryId, version, id);
}

export function copyMemoryClassification(db: DatabaseSync, entryId: string, from: number, to: number): void {
  db.prepare(`UPDATE memory_versions SET kind=(
    SELECT kind FROM memory_versions WHERE entry_id=? AND version=?
  ) WHERE entry_id=? AND version=?`).run(entryId, from, entryId, to);
  db.prepare(`INSERT INTO memory_entry_subjects(entry_id, version, person_id)
    SELECT entry_id, ?, person_id FROM memory_entry_subjects WHERE entry_id=? AND version=?`).run(to, entryId, from);
}

export function resolveMessageIdentityAndPerson(
  db: DatabaseSync,
  row: {
    channelId?: unknown;
    authorKind?: unknown;
    accountKey?: unknown;
    senderKey?: unknown;
    spaceKey?: unknown;
    conversationType?: unknown;
  },
): { identityId: string; personId: string; spaceId?: string; currentSceneName?: string } | null {
  if (
    row.channelId !== "qq-bot" ||
    row.authorKind !== "platform_user" ||
    typeof row.accountKey !== "string" ||
    typeof row.senderKey !== "string"
  ) {
    return null;
  }
  if (row.conversationType === "group" && typeof row.spaceKey === "string") {
    const found = db
      .prepare(
        `SELECT i.id AS identityId, p.id AS personId, s.id AS spaceId,
                coalesce(m.display_name, i.display_name) AS currentSceneName
         FROM spaces s
         JOIN identities i ON i.provider_id = 'qq' AND i.account_id = s.account_id
           AND i.identity_type = 'qq_group_member' AND i.scope_kind = 'space' AND i.scope_space_id = s.id
           AND i.external_id = ?
         JOIN people p ON p.id = i.person_id AND p.merged_into_id IS NULL
         LEFT JOIN memberships m ON m.space_id = s.id AND m.identity_id = i.id
         WHERE s.provider_id = 'qq' AND s.account_id = ? AND s.space_type = 'group' AND s.external_id = ?
         LIMIT 1`,
      )
      .get(row.senderKey, row.accountKey, row.spaceKey);
    if (typeof found?.identityId !== "string" || typeof found?.personId !== "string") return null;
    return {
      identityId: found.identityId,
      personId: found.personId,
      ...(typeof found.spaceId === "string" ? { spaceId: found.spaceId } : {}),
      ...(typeof found.currentSceneName === "string" && found.currentSceneName.trim() ? { currentSceneName: found.currentSceneName.trim() } : {}),
    };
  }
  if (row.conversationType === "private") {
    const found = db
      .prepare(
        `SELECT i.id AS identityId, p.id AS personId, i.display_name AS currentSceneName
         FROM identities i
         JOIN people p ON p.id = i.person_id AND p.merged_into_id IS NULL
         WHERE i.provider_id = 'qq' AND i.account_id = ? AND i.identity_type = 'qq_c2c_user'
           AND i.scope_kind = 'account' AND i.external_id = ?
         LIMIT 1`,
      )
      .get(row.accountKey, row.senderKey);
    if (typeof found?.identityId !== "string" || typeof found?.personId !== "string") return null;
    return {
      identityId: found.identityId,
      personId: found.personId,
      ...(typeof found.currentSceneName === "string" && found.currentSceneName.trim() ? { currentSceneName: found.currentSceneName.trim() } : {}),
    };
  }
  return null;
}

export function resolveMessagePersonId(
  db: DatabaseSync,
  row: Parameters<typeof resolveMessageIdentityAndPerson>[1],
): string | null {
  return resolveMessageIdentityAndPerson(db, row)?.personId ?? null;
}

/** SQL predicate for current active entries aliased as `e`. */
export const VALID_MEMORY_ENTRY_SQL = `e.status = 'active' AND e.source_count > 0 AND EXISTS (
  SELECT 1 FROM memory_sources s
  LEFT JOIN messages m ON m.id = s.message_id
  LEFT JOIN conversations c ON c.id = m.conversation_id
  LEFT JOIN message_provenance p ON p.message_id = m.id
  WHERE s.entry_id = e.id AND s.version = e.version
  GROUP BY s.entry_id
  HAVING count(*) = e.source_count AND count(CASE WHEN ${ELIGIBLE_CONTEXT_RECORD_SQL} THEN 1 END) = e.source_count
)`;

export function entryHasValidEvidence(db: DatabaseSync, entryId: string, version: number, expectedSourceCount: number): boolean {
  if (expectedSourceCount < 1) return false;
  const rows = db
    .prepare("SELECT message_id AS messageId FROM memory_sources WHERE entry_id=? AND version=?")
    .all(entryId, version);
  if (rows.length !== expectedSourceCount) return false;
  for (const row of rows) {
    if (!memorySourceStillValid(db, String(row.messageId))) return false;
  }
  return true;
}

/** Called inside PeopleRepository transactions whenever people are merged or identities change person ownership. */
export function revalidateMemoryOnPeopleChange(
  db: DatabaseSync,
  change:
    | { kind: "merge"; sourcePersonId: string; targetPersonId: string; mergedAt?: string }
    | { kind: "undo_merge"; sourcePersonId: string; targetPersonId: string; movedIdentityIds: readonly string[]; mergedAt?: string | null }
    | { kind: "identity_change"; personIds: readonly string[]; movedIdentityIds?: readonly string[] },
): void {
  if (!hasMemoryTables(db)) return;
  const now = change.kind === "merge" && change.mergedAt ? change.mergedAt : new Date().toISOString();
  const affectedPeople = change.kind === "identity_change" ? change.personIds : [change.sourcePersonId, change.targetPersonId];
  const subjectEntries = db.prepare(
    `SELECT DISTINCT e.id, e.version FROM memory_entry_subjects s
     JOIN memory_entries e ON e.id=s.entry_id AND e.version=s.version
     WHERE e.status='active' AND s.person_id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(affectedPeople));
  for (const entry of subjectEntries) {
    const id = String(entry.id);
    const version = Number(entry.version);
    const subjects = readMemorySubjectIds(db, id, version);
    if (subjectsHaveEvidence(db, id, version, subjects)) continue;
    db.prepare("UPDATE memory_entries SET status='invalid', updated_at=? WHERE id=?").run(now, id);
    db.prepare(`UPDATE memory_person_impressions SET status='stale', needs_refresh=1, updated_at=?
      WHERE status='active' AND person_id IN (SELECT value FROM json_each(?))`).run(now, JSON.stringify(subjects));
    db.prepare("UPDATE memory_overview SET status='stale', updated_at=? WHERE status='active'").run(now);
  }
  if (change.kind === "merge") {
    const { sourcePersonId, targetPersonId } = change;
    const affectedEntries = db
      .prepare(
        `SELECT e.id, e.version, e.content
         FROM memory_entries e
         JOIN memory_entry_people mep ON mep.entry_id = e.id AND mep.version = e.version
         WHERE e.status = 'active' AND mep.person_id = ?`,
      )
      .all(sourcePersonId);

    for (const entry of affectedEntries) {
      const entryId = String(entry.id);
      const version = Number(entry.version);
      const updatedContent = String(entry.content).split(`[[person:${sourcePersonId}]]`).join(`[[person:${targetPersonId}]]`);
      if (!readMemorySubjectIds(db, entryId, version).includes(targetPersonId)) {
        db.prepare("INSERT OR IGNORE INTO memory_entry_people(entry_id, version, person_id) VALUES(?, ?, ?)").run(
          entryId, version, targetPersonId,
        );
      }
      db.prepare("DELETE FROM memory_entry_people WHERE entry_id=? AND version=? AND person_id=?").run(
        entryId,
        version,
        sourcePersonId,
      );
      if (updatedContent !== String(entry.content)) {
        db.prepare("UPDATE memory_entries SET content=?, updated_at=? WHERE id=?").run(updatedContent, now, entryId);
        db.prepare("UPDATE memory_versions SET content=? WHERE entry_id=? AND version=?").run(updatedContent, entryId, version);
      }
    }

    db.prepare(
      "UPDATE memory_person_impressions SET status='invalid', needs_refresh=0, updated_at=? WHERE person_id=?",
    ).run(now, sourcePersonId);
    db.prepare("DELETE FROM memory_impression_entries WHERE person_id=?").run(sourcePersonId);

    const targetHasMemories = Boolean(
      db
        .prepare(
          `SELECT 1 FROM memory_entry_subjects mep
           JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
           WHERE e.status = 'active' AND mep.person_id = ? LIMIT 1`,
        )
        .get(targetPersonId),
    );
    if (targetHasMemories) {
      db.prepare(
        `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, updated_at)
         VALUES(?, '', 'stale', 1, ?)
         ON CONFLICT(person_id) DO UPDATE SET status='stale', needs_refresh=1, updated_at=excluded.updated_at`,
      ).run(targetPersonId, now);
    } else {
      db.prepare(
        "UPDATE memory_person_impressions SET status='stale', needs_refresh=1, updated_at=? WHERE person_id=? AND status='active'",
      ).run(now, targetPersonId);
    }

    if (affectedEntries.length > 0) {
      db.prepare("UPDATE memory_overview SET status='stale', updated_at=? WHERE id=1 AND status='active'").run(now);
    }
    db.prepare("UPDATE memory_state SET revision = revision + 1, updated_at = ? WHERE id = 1").run(now);
    return;
  }

  let changedAny = false;
  if (change.kind === "undo_merge") {
    const { sourcePersonId, targetPersonId, mergedAt } = change;
    const candidateEntries = db
      .prepare(
        `SELECT e.id, e.version, e.content, e.updated_at AS updatedAt
         FROM memory_entries e
         JOIN memory_entry_people mep ON mep.entry_id = e.id AND mep.version = e.version
         WHERE e.status = 'active' AND mep.person_id = ?`,
      )
      .all(targetPersonId);
    for (const entry of candidateEntries) {
      const entryId = String(entry.id);
      const version = Number(entry.version);
      if (mergedAt && String(entry.updatedAt) > mergedAt) continue;
      const linkedRows = db
        .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
        .all(entryId, version);
      if (linkedRows.length !== 1 || String(linkedRows[0]?.personId) !== targetPersonId) continue;
      const sources = db
        .prepare(
          `SELECT c.channel_id AS channelId, p.author_kind AS authorKind, p.account_key AS accountKey,
                  p.sender_key AS senderKey, p.space_key AS spaceKey, p.conversation_type AS conversationType
           FROM memory_sources s
           JOIN messages m ON m.id = s.message_id
           JOIN conversations c ON c.id = m.conversation_id
           JOIN message_provenance p ON p.message_id = m.id
           WHERE s.entry_id = ? AND s.version = ?`,
        )
        .all(entryId, version);
      const resolvedIds = sources
        .map(src => resolveMessageIdentityAndPerson(db, src)?.personId)
        .filter((pid): pid is string => Boolean(pid));
      if (resolvedIds.length > 0 && resolvedIds.every(pid => pid === sourcePersonId)) {
        const restoredContent = String(entry.content).split(`[[person:${targetPersonId}]]`).join(`[[person:${sourcePersonId}]]`);
        db.prepare("INSERT OR IGNORE INTO memory_entry_people(entry_id, version, person_id) VALUES(?, ?, ?)").run(
          entryId,
          version,
          sourcePersonId,
        );
        db.prepare("DELETE FROM memory_entry_people WHERE entry_id=? AND version=? AND person_id=?").run(
          entryId,
          version,
          targetPersonId,
        );
        if (restoredContent !== String(entry.content)) {
          db.prepare("UPDATE memory_entries SET content=?, updated_at=? WHERE id=?").run(restoredContent, now, entryId);
          db.prepare("UPDATE memory_versions SET content=? WHERE entry_id=? AND version=?").run(restoredContent, entryId, version);
        }
        changedAny = true;
      }
    }
  }

  const personIds = change.kind === "undo_merge" ? [change.targetPersonId, change.sourcePersonId] : change.personIds;
  const movedSet = new Set((change.movedIdentityIds ?? []).filter(Boolean));
  const uniquePersons = [...new Set(personIds.filter(Boolean))];
  if (!uniquePersons.length) return;
  let invalidatedAny = false;

  for (const pid of uniquePersons) {
    const entries = db
      .prepare(
        `SELECT e.id, e.version
         FROM memory_entries e
         JOIN memory_entry_people mep ON mep.entry_id = e.id AND mep.version = e.version
         WHERE e.status = 'active' AND mep.person_id = ?`,
      )
      .all(pid);

    for (const entry of entries) {
      const entryId = String(entry.id);
      const version = Number(entry.version);
      const sources = db
        .prepare(
          `SELECT c.channel_id AS channelId, p.author_kind AS authorKind, p.account_key AS accountKey,
                  p.sender_key AS senderKey, p.space_key AS spaceKey, p.conversation_type AS conversationType
           FROM memory_sources s
           JOIN messages m ON m.id = s.message_id
           JOIN conversations c ON c.id = m.conversation_id
           JOIN message_provenance p ON p.message_id = m.id
           WHERE s.entry_id = ? AND s.version = ?`,
        )
        .all(entryId, version);

      const linkedRows = db
        .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
        .all(entryId, version);
      const linkedIds = [...linkedRows.map(r => String(r.personId)), ...readMemorySubjectIds(db, entryId, version)];
      const linkedSet = new Set(linkedIds);
      const resolvedPersons = new Set<string>();
      let movedSourceMismatch = false;
      for (const src of sources) {
        const resolved = resolveMessageIdentityAndPerson(db, src);
        if (resolved) {
          resolvedPersons.add(resolved.personId);
          if (movedSet.has(resolved.identityId) && !linkedSet.has(resolved.personId)) {
            movedSourceMismatch = true;
          }
        }
      }
      const allStillMatch = !movedSourceMismatch && linkedIds.every(linkedId => resolvedPersons.has(linkedId));
      if (!allStillMatch) {
        db.prepare("UPDATE memory_entries SET status='invalid', updated_at=? WHERE id=? AND status='active'").run(now, entryId);
        invalidatedAny = true;
      }
    }

    const hasMemories = Boolean(
      db
        .prepare(
          `SELECT 1 FROM memory_entry_subjects mep
           JOIN memory_entries e ON e.id = mep.entry_id AND e.version = mep.version
           WHERE e.status = 'active' AND mep.person_id = ? LIMIT 1`,
        )
        .get(pid),
    );
    if (hasMemories) {
      db.prepare(
        `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, updated_at)
         VALUES(?, '', 'stale', 1, ?)
         ON CONFLICT(person_id) DO UPDATE SET
           status = CASE WHEN status IN ('active', 'invalid') THEN 'stale' ELSE status END,
           needs_refresh = 1,
           updated_at = excluded.updated_at`,
      ).run(pid, now);
    } else {
      db.prepare(
        "UPDATE memory_person_impressions SET status = CASE WHEN status='active' THEN 'stale' ELSE status END, needs_refresh = 1, updated_at = ? WHERE person_id = ?",
      ).run(now, pid);
    }
  }

  if (invalidatedAny || changedAny) {
    db.prepare("UPDATE memory_overview SET status='stale', updated_at=? WHERE id=1 AND status='active'").run(now);
  }
  db.prepare("UPDATE memory_state SET revision = revision + 1, updated_at = ? WHERE id = 1").run(now);
}

export function isPersonImpressionValid(db: DatabaseSync, personId: string): boolean {
  const row = db
    .prepare(
      `SELECT imp.status, imp.needs_refresh AS needsRefresh, imp.content, p.merged_into_id AS mergedIntoId
       FROM memory_person_impressions imp
       JOIN people p ON p.id = imp.person_id
       WHERE imp.person_id = ?`,
    )
    .get(personId);
  if (!row || row.mergedIntoId !== null || row.status !== "active" || Number(row.needsRefresh) !== 0 || !String(row.content).trim()) {
    return false;
  }
  const boundEntries = db
    .prepare(
      `SELECT ie.entry_id AS entryId, ie.entry_version AS entryVersion,
              e.status AS currentStatus, e.version AS currentVersion, e.source_count AS sourceCount
       FROM memory_impression_entries ie
       LEFT JOIN memory_entries e ON e.id = ie.entry_id
       WHERE ie.person_id = ?`,
    )
    .all(personId);
  if (!boundEntries.length) return false;
  for (const b of boundEntries) {
    if (b.currentStatus !== "active" || Number(b.currentVersion) !== Number(b.entryVersion)) return false;
    if (!entryHasValidEvidence(db, String(b.entryId), Number(b.currentVersion), Number(b.sourceCount))) return false;
    const stillLinked = db
      .prepare("SELECT 1 FROM memory_entry_subjects WHERE entry_id=? AND version=? AND person_id=?")
      .get(String(b.entryId), Number(b.currentVersion), personId);
    if (!stillLinked) return false;
  }
  return true;
}

type PersonMemoryProfileEntry = {
  id: string; version: number; content: string; updatedAt: string; sourceCount: number; origin: string; kind: MemoryKind;
};

export function readPersonMemoryProfile(db: DatabaseSync, personId: string) {
  if (!hasMemoryTables(db)) {
    return {
      impression: { status: "empty" as const, content: null as string | null, updatedAt: null as string | null },
      memories: [] as PersonMemoryProfileEntry[],
      relatedMemories: [] as PersonMemoryProfileEntry[],
    };
  }
  const secrets = collectPlatformSecrets(db);
  const impRow = db
    .prepare(`SELECT content, status, updated_at AS updatedAt, legacy_content AS legacyContent,
      legacy_updated_at AS legacyUpdatedAt FROM memory_person_impressions WHERE person_id=?`)
    .get(personId);

  let impStatus: "active" | "stale" | "empty" = "empty";
  let impContent: string | null = null;
  const impUpdatedAt = typeof impRow?.updatedAt === "string" ? impRow.updatedAt : null;
  if (impRow) {
    if (isPersonImpressionValid(db, personId)) {
      impStatus = "active";
      impContent = renderMemoryTextForDisplay(db, String(impRow.content), secrets);
    } else if (impRow.status === "stale" || impRow.status === "active") {
      impStatus = "stale";
    }
  }

  const memRows = db
    .prepare(
      `SELECT e.id, e.version, e.kind, e.content, e.updated_at AS updatedAt, e.source_count AS sourceCount, e.origin
       FROM memory_entries e
       JOIN memory_entry_subjects mep ON mep.entry_id = e.id AND mep.version = e.version
       WHERE ${VALID_MEMORY_ENTRY_SQL} AND mep.person_id = ?
         AND ((e.kind = 'person' AND (SELECT count(*) FROM memory_entry_subjects s WHERE s.entry_id=e.id AND s.version=e.version) = 1)
           OR (e.kind = 'relationship' AND (SELECT count(*) FROM memory_entry_subjects s WHERE s.entry_id=e.id AND s.version=e.version) >= 2))
       ORDER BY e.updated_at DESC, e.id ASC
       LIMIT 100`,
    )
    .all(personId);

  const project = (row: (typeof memRows)[number]): PersonMemoryProfileEntry => ({
    id: String(row.id),
    version: Number(row.version),
    content: renderMemoryTextForDisplay(db, String(row.content), secrets),
    updatedAt: String(row.updatedAt),
    sourceCount: Number(row.sourceCount),
    origin: String(row.origin),
    kind: row.kind as MemoryKind,
  });
  const memories = memRows.filter(row =>
    entryHasValidEvidence(db, String(row.id), Number(row.version), Number(row.sourceCount)) &&
    subjectsHaveEvidence(db, String(row.id), Number(row.version), readMemorySubjectIds(db, String(row.id), Number(row.version))),
  ).map(project);
  const relatedMemories = (["global", "unclassified"] as const).flatMap(kind => db.prepare(
    `SELECT e.id, e.version, e.kind, e.content, e.updated_at AS updatedAt, e.source_count AS sourceCount, e.origin
     FROM memory_entries e
     JOIN memory_entry_people p ON p.entry_id=e.id AND p.version=e.version
     JOIN people owner ON owner.id=p.person_id AND owner.merged_into_id IS NULL
     WHERE ${VALID_MEMORY_ENTRY_SQL} AND p.person_id=? AND e.kind=?
     ORDER BY e.updated_at DESC,e.id ASC LIMIT 100`,
  ).all(personId, kind)
    .filter(row => entryHasValidEvidence(db, String(row.id), Number(row.version), Number(row.sourceCount)))
    .map(project));

  return {
    impression: {
      status: impStatus,
      content: impContent,
      updatedAt: impUpdatedAt,
    },
    legacyImpression: typeof impRow?.legacyContent === "string" ? {
      content: renderMemoryTextForDisplay(db, impRow.legacyContent, secrets),
      updatedAt: typeof impRow.legacyUpdatedAt === "string" ? impRow.legacyUpdatedAt : null,
    } : null,
    memories,
    relatedMemories,
  };
}

export type AgentMemoryEntry = {
  id: string; version: number; content: string; personIds: readonly string[]; updatedAt: string;
  kind: MemoryKind; subjectIds: readonly string[];
};
export type AgentMemoryImpression = { personId: string; content: string };
export const EMPTY_MEMORY_XML = "<memory></memory>";

export function memoryXmlSerializer(db: DatabaseSync, secrets: readonly string[] = []) {
  const refMap = new Map<string, { ref: string; name: string }>();
  const ensurePerson = (pid: string) => {
    let cached = refMap.get(pid);
    if (!cached) {
      cached = { ref: memoryPersonRef(pid), name: resolvePersonDisplayName(db, pid, secrets) };
      refMap.set(pid, cached);
    }
    return cached;
  };
  const entry = (entry: Pick<AgentMemoryEntry, "content" | "personIds"> & Partial<Pick<AgentMemoryEntry, "kind" | "subjectIds">>) => {
    const kind = entry.kind ?? "unclassified";
    const subjects = entry.subjectIds ?? [];
    const subjectIds = new Set(subjects);
    const classification = attr("kind", kind) + attr("subjects", subjects.map(id => ensurePerson(id).ref).join(","));
    const people = entry.personIds.filter(id => !subjectIds.has(id)).map(id => ensurePerson(id).ref);
    return `<entry${classification}${attr("people", people.join(","))}>${renderMemoryTextForXml(
      db,
      entry.content,
      secrets,
      refMap,
    )}</entry>`;
  };
  const impression = (imp: AgentMemoryImpression) => {
    const info = ensurePerson(imp.personId);
    const aliases = resolvePersonSenderAliases(db, imp.personId);
    return `<person${attr("ref", info.ref)}${attr("name", info.name)}${aliases.length ? attr("aliases", aliases.join(",")) : ""}><impression>${renderMemoryTextForXml(
      db,
      imp.content,
      secrets,
      refMap,
    )}</impression></person>`;
  };
  return { entry, impression };
}

export function serializeMemoryXml(
  db: DatabaseSync,
  entries: ReadonlyArray<Pick<AgentMemoryEntry, "content" | "personIds">>,
  impressions: readonly AgentMemoryImpression[],
  secrets: readonly string[] = [],
): string {
  const serialize = memoryXmlSerializer(db, secrets);
  return `<memory>${entries.map(serialize.entry).join("")}${impressions.map(serialize.impression).join("")}</memory>`;
}

/** The source-count comparison also rejects partially deleted or newly ineligible evidence. */
export function readAgentMemoryEntries(db: DatabaseSync, limit = -1): AgentMemoryEntry[] {
  return db
    .prepare(
      `SELECT e.id, e.version, e.kind, e.content, e.updated_at AS updatedAt,
          (SELECT json_group_array(person_id ORDER BY person_id) FROM memory_entry_subjects ep
           WHERE ep.entry_id=e.id AND ep.version=e.version) AS subjectIds,
          (SELECT json_group_array(person_id ORDER BY person_id)
           FROM memory_entry_people ep JOIN people person ON person.id=ep.person_id AND person.merged_into_id IS NULL
           WHERE ep.entry_id=e.id AND ep.version=e.version) AS personIds
        FROM memory_entries e
        WHERE ${VALID_MEMORY_ENTRY_SQL}
        ORDER BY e.created_at, e.id LIMIT ?`,
    )
    .all(limit)
    .map(row => ({
      id: String(row.id), version: Number(row.version), content: String(row.content),
      updatedAt: String(row.updatedAt), personIds: JSON.parse(String(row.personIds)) as string[],
      kind: row.kind as MemoryKind, subjectIds: JSON.parse(String(row.subjectIds)) as string[],
    }));
}

export function readAgentMemoryImpressions(db: DatabaseSync): AgentMemoryImpression[] {
  const rawImpressions = db
    .prepare(
      `SELECT imp.person_id AS personId, imp.content
       FROM memory_person_impressions imp
       JOIN people p ON p.id = imp.person_id AND p.merged_into_id IS NULL
       WHERE imp.status = 'active' AND imp.needs_refresh = 0
       ORDER BY imp.person_id ASC`,
    )
    .all();

  const validImpressions: Array<{ personId: string; content: string }> = [];
  for (const row of rawImpressions) {
    const personId = String(row.personId);
    if (isPersonImpressionValid(db, personId)) {
      validImpressions.push({ personId, content: String(row.content) });
    }
  }

  return validImpressions;
}

/** Read-only size estimate for management surfaces. Live requests use the event-aware retrieval path. */
export function prepareMemoryForAgent(db: DatabaseSync) {
  const { loadBudgetBytes: budgetBytes } = readMemorySettingsFromDb(db);
  const entries = hasMemoryTables(db) ? readAgentMemoryEntries(db) : [];
  const impressions = entries.length ? readAgentMemoryImpressions(db) : [];
  const fullXml = entries.length || impressions.length ? serializeMemoryXml(db, entries, impressions, collectPlatformSecrets(db)) : EMPTY_MEMORY_XML;
  const totalBytes = fullXml === EMPTY_MEMORY_XML ? 0 : Buffer.byteLength(fullXml, "utf8");
  const state: MemoryLoadStatus["state"] = !totalBytes ? "empty" : totalBytes > budgetBytes ? "retrieved" : "loaded";
  const loadStatus: MemoryLoadStatus = {
    state, totalBytes, loadedBytes: state === "loaded" ? totalBytes : 0, budgetBytes,
    entryCount: entries.length, impressionCount: impressions.length,
    pressureRatio: Math.round(100 * totalBytes / budgetBytes),
    warning: state === "retrieved" ? "完整记忆超出加载预算，主 Agent 将按当前话题和人物检索。" : null,
  };
  return {
    xml: state === "loaded" ? fullXml : EMPTY_MEMORY_XML,
    loaded: state === "loaded",
    selectedMemoryIds: state === "loaded" ? entries.map(e => e.id) : [],
    loadStatus,
  };
}

type AdminEntryFilter = {
  status?: "active" | "inactive" | "all";
  personId?: string;
  kind?: MemoryKind;
  q?: string;
};

export function listMemoryEntriesForAdmin(
  db: DatabaseSync,
  filter: AdminEntryFilter = {},
): MemoryEntryView[] {
  return readMemoryEntryPage(db, filter, 300, 0).items;
}

export function readMemoryEntryPage(db: DatabaseSync, filter: AdminEntryFilter, limit: number, offset: number) {
  if (!hasMemoryTables(db)) return { items: [], total: 0, limit, offset };
  const secrets = collectPlatformSecrets(db);
  const statusMode = filter.status ?? "all";
  const where = `WHERE (? = 'all' OR (? = 'active' AND (${VALID_MEMORY_ENTRY_SQL}))
         OR (? = 'inactive' AND NOT (${VALID_MEMORY_ENTRY_SQL})))
         AND (? IS NULL OR e.kind = ?)
         AND (? = '' OR instr(lower(e.content), lower(?)) > 0)
         AND (? IS NULL OR EXISTS (
           SELECT 1 FROM memory_entry_people mep
           WHERE mep.entry_id = e.id AND mep.version = e.version AND mep.person_id = ?
           UNION ALL
           SELECT 1 FROM memory_entry_subjects mep
           WHERE mep.entry_id = e.id AND mep.version = e.version AND mep.person_id = ?
         ))`;
  const args = [statusMode, statusMode, statusMode, filter.kind ?? null, filter.kind ?? null,
    filter.q ?? "", filter.q ?? "", filter.personId ?? null, filter.personId ?? null, filter.personId ?? null];
  const total = Number(db.prepare(`SELECT count(*) AS total FROM memory_entries e ${where}`).get(...args)?.total ?? 0);
  const rows = db
    .prepare(
      `SELECT id, version, kind, content, status, origin,
              user_corrected_sequence AS userCorrectedSequence,
              forgotten_by AS forgottenBy,
              merged_into_id AS mergedIntoId,
              source_count AS sourceCount,
              created_at AS createdAt,
              updated_at AS updatedAt
       FROM memory_entries e
       ${where}
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset);

  const items = rows.map(row => {
    const entryId = String(row.id);
    const version = Number(row.version);
    const sourceCount = Number(row.sourceCount);
    let effectiveStatus = row.status as MemoryEntryView["status"];
    if (effectiveStatus === "active" && !entryHasValidEvidence(db, entryId, version, sourceCount)) {
      effectiveStatus = "invalid";
    }
    const people = db
      .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=? ORDER BY person_id")
      .all(entryId, version)
      .flatMap(r => {
        const summary = resolvePersonSummary(db, String(r.personId), secrets);
        return summary ? [summary] : [];
      });
    return {
      id: entryId,
      version,
      content: renderMemoryTextForDisplay(db, String(row.content), secrets),
      rawContent: String(row.content),
      status: effectiveStatus,
      origin: (row.origin === "user_corrected" ? "user_corrected" : "reflection") as "reflection" | "user_corrected",
      userCorrectedSequence: typeof row.userCorrectedSequence === "number" ? Number(row.userCorrectedSequence) : null,
      forgottenBy: (row.forgottenBy === "user" || row.forgottenBy === "model" ? row.forgottenBy : null) as "model" | "user" | null,
      mergedIntoId: typeof row.mergedIntoId === "string" ? row.mergedIntoId : null,
      sourceCount,
      people,
      kind: row.kind as MemoryKind,
      subjects: readMemorySubjects(db, entryId, version, secrets),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  });
  return { items, total, limit, offset };
}

export function readActiveMemoryKindCounts(db: DatabaseSync): Record<MemoryKind, number> {
  const counts = { global: 0, person: 0, relationship: 0, unclassified: 0 };
  const rows = db.prepare(`SELECT kind, count(*) AS count FROM memory_entries e
    WHERE ${VALID_MEMORY_ENTRY_SQL} GROUP BY kind`).all();
  for (const row of rows) counts[row.kind as MemoryKind] = Number(row.count);
  return counts;
}

function memoryEntryEvidencePeople(db: DatabaseSync, entryId: string, version: number) {
  const sources = db.prepare("SELECT message_id FROM memory_sources WHERE entry_id=? AND version=?").all(entryId, version);
  const read = db.prepare(VALID_MEMORY_SOURCE_SQL);
  const evidencePeople = new Map<string, string[]>();
  for (const source of sources) {
    const id = String(source.message_id);
    const message = read.get(id);
    const person = message && resolveMessagePersonId(db, message);
    if (!person) continue;
    const ids = evidencePeople.get(person) ?? [];
    ids.push(id);
    evidencePeople.set(person, ids);
  }
  return evidencePeople;
}

function readMemorySubjects(db: DatabaseSync, entryId: string, version: number, secrets: readonly string[]) {
  return readMemorySubjectIds(db, entryId, version).flatMap(id => {
    const summary = resolvePersonSummary(db, id, secrets);
    return summary ? [summary] : [];
  });
}

export function getMemoryEntryDetailForAdmin(db: DatabaseSync, entryId: string) {
  const row = db
    .prepare(
      `SELECT id, version, kind, content, status, origin,
              user_corrected_sequence AS userCorrectedSequence,
              forgotten_by AS forgottenBy,
              merged_into_id AS mergedIntoId,
              source_count AS sourceCount,
              created_at AS createdAt,
              updated_at AS updatedAt
       FROM memory_entries WHERE id = ?`,
    )
    .get(entryId);
  if (!row) throw new Error("NOT_FOUND");
  const secrets = collectPlatformSecrets(db);
  const version = Number(row.version);
  const sourceCount = Number(row.sourceCount);
  let effectiveStatus = row.status as MemoryEntryView["status"];
  if (effectiveStatus === "active" && !entryHasValidEvidence(db, entryId, version, sourceCount)) {
    effectiveStatus = "invalid";
  }

  const people = db
    .prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=? ORDER BY person_id")
    .all(entryId, version)
    .flatMap(r => {
      const summary = resolvePersonSummary(db, String(r.personId), secrets);
      return summary ? [summary] : [];
    });

  const versions = db
    .prepare(
      `SELECT version, kind, content, status, actor, cycle_id AS cycleId, source_count AS sourceCount, created_at AS createdAt
       FROM memory_versions
       WHERE entry_id = ?
       ORDER BY version DESC`,
    )
    .all(entryId)
    .map(v => ({
      version: Number(v.version),
      kind: v.kind as MemoryKind,
      subjects: readMemorySubjects(db, entryId, Number(v.version), secrets),
      content: renderMemoryTextForDisplay(db, String(v.content), secrets),
      status: String(v.status),
      actor: String(v.actor),
      cycleId: typeof v.cycleId === "string" ? v.cycleId : null,
      sourceCount: Number(v.sourceCount),
      createdAt: String(v.createdAt),
    }));

  const sources = db
    .prepare(
      `SELECT s.message_id AS messageId, m.conversation_id AS conversationId, m.sequence, m.role,
              m.content, m.status, m.created_at AS createdAt,
              c.channel_id AS channelId, c.title AS conversationTitle,
              p.conversation_type AS conversationType, p.sender_key AS senderKey,
              p.account_key AS accountKey, p.space_key AS spaceKey,
              (SELECT name FROM context_message_names WHERE message_id = m.id) AS observedName
       FROM memory_sources s
       LEFT JOIN messages m ON m.id = s.message_id
       LEFT JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN message_provenance p ON p.message_id = m.id
       WHERE s.entry_id = ? AND s.version = ?
       ORDER BY coalesce(m.sequence, 0) ASC, s.message_id ASC`,
    )
    .all(entryId, version)
    .map(src => {
      const msgId = String(src.messageId);
      const available = typeof src.conversationId === "string" && memorySourceStillValid(db, msgId);
      const convId = typeof src.conversationId === "string" ? src.conversationId : "";
      let groupName: string | null = null;
      if (src.conversationType === "group" && typeof src.accountKey === "string" && typeof src.spaceKey === "string") {
        const sp = db
          .prepare("SELECT display_name AS name FROM spaces WHERE provider_id='qq' AND account_id=? AND space_type='group' AND external_id=? LIMIT 1")
          .get(src.accountKey, src.spaceKey);
        if (typeof sp?.name === "string" && sp.name.trim()) groupName = redactContextText(sp.name.trim(), secrets);
      }
      const sender =
        convId && typeof src.senderKey === "string" ? contextAlias(convId, src.senderKey) : null;
      const senderName =
        typeof src.observedName === "string" && src.observedName.trim()
          ? redactContextText(src.observedName.trim(), secrets)
          : null;
      return {
        id: msgId,
        available,
        channelId: typeof src.channelId === "string" ? src.channelId : null,
        conversationRef: convId ? contextConversationId(convId) : null,
        conversationTitle: groupName ?? (typeof src.conversationTitle === "string" ? redactContextText(src.conversationTitle, secrets) : null),
        conversationType: typeof src.conversationType === "string" ? src.conversationType : null,
        role: typeof src.role === "string" ? src.role : null,
        sender,
        senderName,
        createdAt: typeof src.createdAt === "string" ? src.createdAt : null,
        content: typeof src.content === "string" ? redactContextText(src.content, secrets) : null,
      };
    });

  const splitParents = db.prepare(
    `SELECT s.id AS splitId, s.parent_version AS parentVersion, s.parent_split_version AS parentSplitVersion,
            s.split_at AS splitAt, s.actor, s.cycle_id AS cycleId
     FROM memory_splits s WHERE s.parent_entry_id=? ORDER BY s.split_at, s.id`,
  ).all(entryId).map(split => ({
    splitId: String(split.splitId),
    parentVersion: Number(split.parentVersion),
    parentSplitVersion: Number(split.parentSplitVersion),
    splitAt: String(split.splitAt),
    actor: String(split.actor),
    cycleId: typeof split.cycleId === "string" ? split.cycleId : null,
    children: db.prepare(
      `SELECT c.child_entry_id AS entryId, c.child_version AS initialVersion,
              e.version AS currentVersion, e.status, e.content
       FROM memory_split_children c JOIN memory_entries e ON e.id=c.child_entry_id
       WHERE c.split_id=? ORDER BY c.child_entry_id`,
    ).all(String(split.splitId)).map(child => ({
      entryId: String(child.entryId),
      initialVersion: Number(child.initialVersion),
      currentVersion: Number(child.currentVersion),
      status: String(child.status),
      content: renderMemoryTextForDisplay(db, String(child.content), secrets),
    })),
  }));
  const splitOrigins = db.prepare(
    `SELECT s.id AS splitId, s.parent_entry_id AS parentEntryId,
            s.parent_version AS parentVersion, s.parent_split_version AS parentSplitVersion,
            c.child_version AS initialVersion, s.split_at AS splitAt, s.actor, s.cycle_id AS cycleId
     FROM memory_split_children c JOIN memory_splits s ON s.id=c.split_id
     WHERE c.child_entry_id=? ORDER BY s.split_at, s.id`,
  ).all(entryId).map(split => ({
    splitId: String(split.splitId),
    parentEntryId: String(split.parentEntryId),
    parentVersion: Number(split.parentVersion),
    parentSplitVersion: Number(split.parentSplitVersion),
    initialVersion: Number(split.initialVersion),
    splitAt: String(split.splitAt),
    actor: String(split.actor),
    cycleId: typeof split.cycleId === "string" ? split.cycleId : null,
  }));

  const evidencePeople = memoryEntryEvidencePeople(db, entryId, version);
  const parentPeople = new Set([...readMemorySubjectIds(db, entryId, version), ...people.map(person => person.personId)]);
  const splitReason = effectiveStatus !== "active" ? "只有来源有效的当前记忆可以拆分。"
    : row.origin === "user_corrected" ? "该记忆已有人工纠正保护，无法拆分。"
    : sourceCount > MAX_SPLIT_SOURCE_REFERENCES ? "原版本证据数量超出单次拆分限制。"
    : null;
  const management = {
    splitAllowed: splitReason === null,
    splitReason,
    people: [...new Set([...evidencePeople.keys(), ...people.map(person => person.personId)])].flatMap(personId => {
      const summary = resolvePersonSummary(db, personId, secrets);
      const sourceIds = evidencePeople.get(personId) ?? [];
      return summary ? [{
        ...summary, sourceIds,
        splitSubject: sourceIds.length > 0 && (row.kind === "unclassified" || parentPeople.has(personId)),
        splitRelated: sourceIds.length > 0 && parentPeople.has(personId),
      }] : [];
    }),
  };
  const mergeOrigins = db.prepare(
    `SELECT e.id AS entryId, v.version, v.content
     FROM memory_entries e JOIN memory_versions v ON v.entry_id=e.id AND v.version=e.version-1
     WHERE e.merged_into_id=? ORDER BY e.updated_at DESC, e.id`,
  ).all(entryId).map(origin => ({
    entryId: String(origin.entryId), version: Number(origin.version),
    content: renderMemoryTextForDisplay(db, String(origin.content), secrets),
  }));
  return {
    entry: {
      id: entryId,
      version,
      content: renderMemoryTextForDisplay(db, String(row.content), secrets),
      rawContent: String(row.content),
      status: effectiveStatus,
      origin: (row.origin === "user_corrected" ? "user_corrected" : "reflection") as "reflection" | "user_corrected",
      userCorrectedSequence: typeof row.userCorrectedSequence === "number" ? Number(row.userCorrectedSequence) : null,
      forgottenBy: (row.forgottenBy === "user" || row.forgottenBy === "model" ? row.forgottenBy : null) as "model" | "user" | null,
      mergedIntoId: typeof row.mergedIntoId === "string" ? row.mergedIntoId : null,
      sourceCount,
      people,
      kind: row.kind as MemoryKind,
      subjects: readMemorySubjects(db, entryId, version, secrets),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    },
    versions,
    sources,
    splitLineage: { origins: splitOrigins, splits: splitParents },
    mergeLineage: { origins: mergeOrigins },
    management,
  };
}

export type MemoryCorrection = {
  content?: unknown;
  expectedVersion?: unknown;
  kind?: unknown;
  subjects?: unknown;
  people?: unknown;
};

export function correctMemoryEntryByUser(
  db: DatabaseSync,
  entryId: string,
  input: MemoryCorrection,
): MemoryEntryView {
  if (typeof input.content !== "string" || !input.content.trim() || Buffer.byteLength(input.content, "utf8") > 6000) {
    throw new Error("INVALID_INPUT");
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.content)) throw new Error("INVALID_INPUT");
  if (input.expectedVersion !== undefined && (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 1)) {
    throw new Error("INVALID_INPUT");
  }
  const editClassification = input.kind !== undefined || input.subjects !== undefined;
  if ((editClassification || input.people !== undefined) && input.expectedVersion === undefined) throw new Error("INVALID_INPUT");

  db.exec("BEGIN IMMEDIATE");
  try {
    const secrets = collectPlatformSecrets(db);
    const cleaned = redactContextText(input.content.trim(), secrets);
    const row = db
      .prepare("SELECT id, version, status, source_count AS sourceCount FROM memory_entries WHERE id=?")
      .get(entryId);
    if (!row) throw new Error("NOT_FOUND");
    const currentVersion = Number(row.version);
    if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== currentVersion) {
      throw new Error("MEMORY_VERSION_CONFLICT");
    }
    if (row.status !== "active") throw new Error("MEMORY_NOT_ACTIVE");
    const sourceCount = Number(row.sourceCount);
    if (!entryHasValidEvidence(db, entryId, currentVersion, sourceCount)) {
      throw new Error("MEMORY_EVIDENCE_INVALID");
    }

    const oldSubjects = readMemorySubjectIds(db, entryId, currentVersion);
    const oldPeople = db.prepare("SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?")
      .all(entryId, currentVersion).map(person => String(person.personId));
    const evidencePeople = new Map([...memoryEntryEvidencePeople(db, entryId, currentVersion).keys()]
      .map(id => [memoryPersonRef(id), id]));
    const relatedPeople = new Map([...oldPeople.map(id => [memoryPersonRef(id), id] as const), ...evidencePeople]);
    const resolveRefs = (refs: unknown, allowed: ReadonlyMap<string, string>) => {
      if (!Array.isArray(refs) || refs.length > allowed.size || new Set(refs).size !== refs.length) throw new Error("INVALID_INPUT");
      return refs.map(ref => {
        const id = typeof ref === "string" ? allowed.get(ref) : undefined;
        if (!id) throw new Error("INVALID_INPUT");
        return id;
      });
    };
    let classification: MemoryClassification | undefined;
    if (editClassification) {
      const kind = input.kind;
      if (kind !== "global" && kind !== "person" && kind !== "relationship" && kind !== "unclassified") throw new Error("INVALID_INPUT");
      const subjectIds = resolveRefs(input.subjects === undefined ? [] : input.subjects, evidencePeople);
      if (kind === "person" ? subjectIds.length !== 1 : kind === "relationship" ? subjectIds.length < 2 : subjectIds.length !== 0) {
        throw new Error("INVALID_INPUT");
      }
      classification = { kind, subjectIds };
    }
    const subjectIds = classification?.subjectIds ?? oldSubjects;
    const nextPeople = (input.people === undefined ? oldPeople : resolveRefs(input.people, relatedPeople)).filter(id => !subjectIds.includes(id));

    const maxSeqRow = db.prepare("SELECT coalesce(max(sequence), 0) AS maxSeq FROM messages").get();
    const maxSeq = Number(maxSeqRow?.maxSeq ?? 0);
    const nextVersion = currentVersion + 1;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE memory_entries
       SET version = ?, content = ?, origin = 'user_corrected', user_corrected_sequence = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextVersion, cleaned, maxSeq, now, entryId);

    db.prepare(
      `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
       VALUES(?, ?, ?, 'active', 'user', NULL, ?, ?)`,
    ).run(entryId, nextVersion, cleaned, sourceCount, now);

    db.prepare(
      `INSERT INTO memory_sources(entry_id, version, message_id)
       SELECT entry_id, ?, message_id FROM memory_sources WHERE entry_id = ? AND version = ?`,
    ).run(nextVersion, entryId, currentVersion);

    const insertPerson = db.prepare("INSERT INTO memory_entry_people(entry_id, version, person_id) VALUES(?,?,?)");
    for (const id of nextPeople) insertPerson.run(entryId, nextVersion, id);
    if (classification) writeMemoryClassification(db, entryId, nextVersion, classification);
    else copyMemoryClassification(db, entryId, currentVersion, nextVersion);
    const linkedPersons = new Set([...oldSubjects, ...oldPeople, ...subjectIds, ...nextPeople]);

    for (const pid of linkedPersons) {
      db.prepare(
        `INSERT INTO memory_person_impressions(person_id, content, status, needs_refresh, updated_at)
         VALUES(?, '', 'stale', 1, ?)
         ON CONFLICT(person_id) DO UPDATE SET status=CASE WHEN status='active' THEN 'stale' ELSE status END,
         needs_refresh=1, updated_at=excluded.updated_at`,
      ).run(pid, now);
    }

    db.prepare("UPDATE memory_overview SET status = CASE WHEN status='active' THEN 'stale' ELSE status END, updated_at = ? WHERE id = 1").run(now);
    db.prepare("UPDATE memory_state SET revision = revision + 1, updated_at = ? WHERE id = 1").run(now);
    db.exec("COMMIT");
    return getMemoryEntryDetailForAdmin(db, entryId).entry;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

export function forgetMemoryEntryByUser(
  db: DatabaseSync,
  entryId: string,
  input: { expectedVersion?: unknown } = {},
): void {
  if (input.expectedVersion !== undefined && (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 1)) {
    throw new Error("INVALID_INPUT");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare("SELECT id, version, content, status, source_count AS sourceCount FROM memory_entries WHERE id=?")
      .get(entryId);
    if (!row) throw new Error("NOT_FOUND");
    const currentVersion = Number(row.version);
    if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== currentVersion) {
      throw new Error("MEMORY_VERSION_CONFLICT");
    }
    if (row.status === "forgotten") {
      db.exec("COMMIT");
      return;
    }

    const now = new Date().toISOString();
    const affectedIds = new Set<string>();
    const pendingIds = [entryId];
    const splitChildren = db.prepare(
      "SELECT c.child_entry_id AS entryId FROM memory_splits s JOIN memory_split_children c ON c.split_id=s.id WHERE s.parent_entry_id=?",
    );
    const mergedTarget = db.prepare("SELECT merged_into_id AS mergedIntoId FROM memory_entries WHERE id=?");
    while (pendingIds.length) {
      const currentId = pendingIds.pop()!;
      if (affectedIds.has(currentId)) continue;
      affectedIds.add(currentId);
      for (const child of splitChildren.all(currentId)) {
        if (typeof child.entryId === "string") pendingIds.push(child.entryId);
      }
      const merged = mergedTarget.get(currentId)?.mergedIntoId;
      if (typeof merged === "string") pendingIds.push(merged);
    }

    const dirtyPersons = new Set<string>();
    for (const affectedId of affectedIds) {
      const affected = db.prepare(
        "SELECT version, content, status, forgotten_by AS forgottenBy, source_count AS sourceCount FROM memory_entries WHERE id=?",
      ).get(affectedId);
      if (!affected || affected.forgottenBy === "user") continue;
      const version = Number(affected.version);
      const nextVersion = version + 1;
      const sourceCount = Number(affected.sourceCount);
      for (const id of readMemorySubjectIds(db, affectedId, version)) dirtyPersons.add(id);
      for (const person of db.prepare(
        "SELECT person_id AS personId FROM memory_entry_people WHERE entry_id=? AND version=?",
      ).all(affectedId, version)) dirtyPersons.add(String(person.personId));
      db.prepare(
        `UPDATE memory_entries
         SET version=?, status='forgotten', forgotten_by='user', updated_at=?
         WHERE id=? AND version=?`,
      ).run(nextVersion, now, affectedId, version);
      db.prepare(
        `INSERT INTO memory_versions(entry_id, version, content, status, actor, cycle_id, source_count, created_at)
         VALUES(?, ?, ?, 'forgotten', 'user', NULL, ?, ?)`,
      ).run(affectedId, nextVersion, String(affected.content), sourceCount, now);
      db.prepare(
        `INSERT INTO memory_sources(entry_id, version, message_id)
         SELECT entry_id, ?, message_id FROM memory_sources WHERE entry_id=? AND version=?`,
      ).run(nextVersion, affectedId, version);
      copyMemoryClassification(db, affectedId, version, nextVersion);
      db.prepare(
        `INSERT INTO memory_entry_people(entry_id, version, person_id)
         SELECT entry_id, ?, person_id FROM memory_entry_people WHERE entry_id=? AND version=?`,
      ).run(nextVersion, affectedId, version);
    }

    for (const pid of dirtyPersons) {
      db.prepare(
        "UPDATE memory_person_impressions SET status = CASE WHEN status='active' THEN 'stale' ELSE status END, needs_refresh = 1, updated_at = ? WHERE person_id = ?",
      ).run(now, pid);
    }

    db.prepare("UPDATE memory_overview SET status = CASE WHEN status='active' THEN 'stale' ELSE status END, updated_at = ? WHERE id = 1").run(now);
    db.prepare("UPDATE memory_state SET revision = revision + 1, updated_at = ? WHERE id = 1").run(now);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

export function newMemoryId(): string {
  return randomUUID();
}
