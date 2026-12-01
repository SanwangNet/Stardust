import type { DatabaseSync } from "node:sqlite";
import { bindBuiltInLibraryConversation } from "./context-library-bindings.js";
export const supportedContextSchema = (version:number) => version===14;
const eligible = `((c.channel_id='web' AND c.scope_id='web:default' AND p.channel_id='web-chat' AND p.provenance_kind='web_local'
  AND (m.role='user' OR m.status='complete'))
  OR (c.channel_id='qq-bot' AND c.scope_id=c.id AND p.channel_id='qq-bot' AND p.provider='qq' AND p.provenance_kind='trusted_channel'
    AND p.account_key IS NOT NULL AND ((m.role='user' AND m.status='complete' AND p.author_kind='platform_user' AND p.sender_key IS NOT NULL)
    OR (m.role='assistant' AND m.status IN ('complete','unknown') AND p.author_kind='agent'))))`;

/** Install shared context and name infrastructure in the migration transaction. */
export function installContextInfrastructure(db:DatabaseSync,bootstrap:boolean):void {
  db.exec(`CREATE TABLE IF NOT EXISTS context_records(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,admitted_status TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)));
    CREATE INDEX IF NOT EXISTS context_records_active ON context_records(conversation_id,active,ordinal);
    CREATE TABLE IF NOT EXISTS context_bootstrap(id INTEGER PRIMARY KEY CHECK(id=1),through_sequence INTEGER NOT NULL);
    INSERT OR IGNORE INTO context_bootstrap SELECT 1,coalesce(max(sequence),0) FROM messages;
    CREATE TABLE IF NOT EXISTS context_record_timing(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,admitted_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS context_archived_records(message_id TEXT PRIMARY KEY REFERENCES context_records(message_id) ON DELETE CASCADE,archived_at TEXT NOT NULL,reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_message_names(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_grants(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,target_id TEXT NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS context_grants_active ON context_grants(target_id,source_id) WHERE revoked_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS context_grants_conversation_removed AFTER DELETE ON conversations BEGIN UPDATE context_grants SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL AND (source_id=OLD.id OR target_id=OLD.id); END;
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
  if(bootstrap) db.exec(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status) SELECT id,conversation_id,status FROM (SELECT m.id,m.conversation_id,m.status,m.sequence,row_number() OVER(PARTITION BY m.conversation_id ORDER BY m.sequence DESC) AS position FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id WHERE ${eligible}) WHERE position<=50 ORDER BY sequence`);
}

/** Called in the same transaction as the trusted writer. Consumed references prevent re-admission. */
export function admitContextRecords(db: DatabaseSync, conversationId: string, requestId: string): void {
  if (!supportedContextSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version))) throw new Error("CONTEXT_UNAVAILABLE");
  bindBuiltInLibraryConversation(db,conversationId);
  db.prepare(`INSERT OR IGNORE INTO context_records(message_id,conversation_id,admitted_status)
    SELECT m.id,m.conversation_id,m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
    JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND m.request_id=? AND ${eligible}
    AND m.sequence>(SELECT through_sequence FROM context_bootstrap WHERE id=1) ORDER BY m.sequence`).run(conversationId, requestId);
  db.prepare(`INSERT OR IGNORE INTO context_record_timing(message_id,admitted_at)
    SELECT a.message_id,? FROM context_records a JOIN messages m ON m.id=a.message_id WHERE a.conversation_id=? AND m.request_id=?`).run(Date.now(),conversationId,requestId);
}
