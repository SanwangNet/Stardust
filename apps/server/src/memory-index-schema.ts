import type { DatabaseSync } from "node:sqlite";

export function hasMemoryIndexTables(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('memory_vector_state', 'memory_vectors')").get();
  return Number(row?.count) === 2;
}

export function hasMemoryIndexDiagnosticColumns(db: DatabaseSync): boolean {
  if (!hasMemoryIndexTables(db)) return false;
  const cols = new Set(db.prepare("PRAGMA table_info(memory_vector_state)").all().map(r => String(r.name)));
  return cols.has("last_diagnostic");
}

export function ensureMemoryIndexDiagnosticColumns(db: DatabaseSync): void {
  const cols = new Set(db.prepare("PRAGMA table_info(memory_vector_state)").all().map(r => String(r.name)));
  if (!cols.has("last_diagnostic")) {
    db.exec("ALTER TABLE memory_vector_state ADD COLUMN last_diagnostic TEXT;");
  }
}

export function installMemoryIndexTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_vector_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
      config_key TEXT,
      provider_id TEXT,
      model_id TEXT,
      text_spec INTEGER,
      requested_dimensions INTEGER CHECK(requested_dimensions > 0),
      dimensions INTEGER CHECK(dimensions > 0),
      backfill_after TEXT,
      backfill_complete INTEGER NOT NULL DEFAULT 0 CHECK(backfill_complete IN (0, 1)),
      failure_streak INTEGER NOT NULL DEFAULT 0 CHECK(failure_streak >= 0),
      retry_at INTEGER,
      last_error TEXT,
      last_diagnostic TEXT,
      request_count INTEGER NOT NULL DEFAULT 0 CHECK(request_count >= 0),
      last_duration_ms INTEGER CHECK(last_duration_ms >= 0),
      updated_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO memory_vector_state(id, updated_at) VALUES(1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

    CREATE TABLE IF NOT EXISTS memory_vectors (
      entry_id TEXT PRIMARY KEY REFERENCES memory_entries(id) ON DELETE CASCADE,
      entry_version INTEGER NOT NULL CHECK(entry_version > 0),
      generation INTEGER NOT NULL CHECK(generation >= 0),
      config_key TEXT,
      provider_id TEXT,
      model_id TEXT,
      text_spec INTEGER,
      dimensions INTEGER CHECK(dimensions > 0),
      text_fingerprint TEXT CHECK(length(text_fingerprint) = 64),
      vector BLOB,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'ready', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      retry_at INTEGER,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK((status = 'ready' AND typeof(vector) = 'blob' AND dimensions IS NOT NULL
          AND length(vector) = 4 * dimensions AND text_fingerprint IS NOT NULL AND config_key IS NOT NULL
          AND provider_id IS NOT NULL AND model_id IS NOT NULL AND text_spec IS NOT NULL)
        OR (status != 'ready' AND vector IS NULL))
    );
    CREATE INDEX IF NOT EXISTS memory_vectors_ready ON memory_vectors(generation, entry_id) WHERE status = 'ready';
    CREATE INDEX IF NOT EXISTS memory_vectors_due ON memory_vectors(generation, status, retry_at, entry_id);
    CREATE INDEX IF NOT EXISTS memory_vector_backfill ON memory_entries(id) WHERE status = 'active';

    CREATE TRIGGER IF NOT EXISTS memory_vector_entry_insert AFTER INSERT ON memory_entries
      WHEN NEW.status = 'active' BEGIN
      INSERT INTO memory_vectors(entry_id, entry_version, generation, config_key, provider_id, model_id, text_spec, created_at, updated_at)
      SELECT NEW.id, NEW.version, generation, config_key, provider_id, model_id, text_spec,
        NEW.updated_at, NEW.updated_at FROM memory_vector_state WHERE id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS memory_vector_entry_change AFTER UPDATE OF version, content, status, source_count ON memory_entries
      WHEN NEW.version IS NOT OLD.version OR NEW.content IS NOT OLD.content OR NEW.status IS NOT OLD.status
        OR NEW.source_count IS NOT OLD.source_count BEGIN
      DELETE FROM memory_vectors WHERE entry_id = NEW.id;
      INSERT INTO memory_vectors(entry_id, entry_version, generation, config_key, provider_id, model_id, text_spec, created_at, updated_at)
      SELECT NEW.id, NEW.version, generation, config_key, provider_id, model_id, text_spec, NEW.updated_at, NEW.updated_at
      FROM memory_vector_state WHERE id = 1 AND NEW.status = 'active';
    END;
  `);
  ensureMemoryIndexDiagnosticColumns(db);
}
