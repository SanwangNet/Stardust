import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function installConsolidationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_consolidation_schedule (
      id INTEGER PRIMARY KEY CHECK(id=1),
      next_at INTEGER
    );
    INSERT OR IGNORE INTO memory_consolidation_schedule(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS memory_consolidation_cycles (
      id TEXT PRIMARY KEY,
      trigger TEXT NOT NULL CHECK(trigger IN ('manual','scheduled','catchup')),
      status TEXT NOT NULL CHECK(status IN ('pending','processing','done','failed')),
      phase TEXT NOT NULL DEFAULT 'scan' CHECK(phase IN ('scan','derive')),
      total INTEGER NOT NULL DEFAULT 0,
      splits INTEGER NOT NULL DEFAULT 0,
      merges INTEGER NOT NULL DEFAULT 0,
      updates INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_consolidation_open
      ON memory_consolidation_cycles((1)) WHERE status IN ('pending','processing');
    CREATE TABLE IF NOT EXISTS memory_consolidation_items (
      cycle_id TEXT NOT NULL REFERENCES memory_consolidation_cycles(id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','modified','unchanged','skipped')),
      reason TEXT,
      PRIMARY KEY(cycle_id,entry_id)
    );
    CREATE INDEX IF NOT EXISTS memory_consolidation_pending
      ON memory_consolidation_items(cycle_id,outcome,entry_id);
    CREATE TABLE IF NOT EXISTS memory_consolidation_attempts (
      id TEXT PRIMARY KEY,
      cycle_id TEXT NOT NULL REFERENCES memory_consolidation_cycles(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('processing','done','failed','interrupted')),
      stage TEXT NOT NULL CHECK(stage IN ('scan','impression','overview')),
      model_id TEXT NOT NULL,
      input_bytes INTEGER NOT NULL,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS memory_consolidation_attempt_cycle
      ON memory_consolidation_attempts(cycle_id,started_at,id);
  `);
}

export function consolidationTransaction<T>(db: DatabaseSync, callback: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function enqueueConsolidation(
  db: DatabaseSync, trigger: "manual" | "scheduled" | "catchup", now: number,
): string {
  return consolidationTransaction(db, () => {
    const open = db.prepare("SELECT id FROM memory_consolidation_cycles WHERE status IN ('pending','processing')").get();
    if (open) return String(open.id);
    const id = randomUUID();
    db.prepare("INSERT INTO memory_consolidation_cycles(id,trigger,status,created_at) VALUES(?,?,'pending',?)")
      .run(id, trigger, new Date(now).toISOString());
    const { changes } = db.prepare(
      "INSERT INTO memory_consolidation_items(cycle_id,entry_id,version) SELECT ?,id,version FROM memory_entries WHERE status='active'",
    ).run(id);
    db.prepare("UPDATE memory_consolidation_cycles SET total=? WHERE id=?").run(changes, id);
    return id;
  });
}

export const CONSOLIDATION_CYCLE_SELECT = `SELECT c.id, c.trigger AS triggerKind, c.status, c.phase, c.total,
  c.splits, c.merges, c.updates, c.failures, c.error, c.created_at AS createdAt,
  c.started_at AS startedAt, c.finished_at AS finishedAt, c.retry_at AS retryAt,
  (SELECT count(*) FROM memory_consolidation_items i WHERE i.cycle_id=c.id AND i.outcome='modified') AS modified,
  (SELECT count(*) FROM memory_consolidation_items i WHERE i.cycle_id=c.id AND i.outcome='unchanged') AS unchanged,
  (SELECT count(*) FROM memory_consolidation_items i WHERE i.cycle_id=c.id AND i.outcome='skipped') AS skipped,
  (SELECT count(*) FROM memory_consolidation_items i WHERE i.cycle_id=c.id AND i.outcome!='pending') AS scanned,
  (SELECT count(*) FROM memory_consolidation_attempts a WHERE a.cycle_id=c.id) AS attemptCount,
  (SELECT count(*) FROM memory_consolidation_attempts a WHERE a.cycle_id=c.id AND a.status='failed') AS failedAttempts
  FROM memory_consolidation_cycles c`;

