import { ConversationService as CurrentConversationService } from "../../apps/server/dist/conversation.js";

/** Current service for tests of legacy data; there is no legacy runtime mode. */
export class ConversationService extends CurrentConversationService {
  constructor(model, path, budget, limit, options) {
    super(model, path, budget, limit, options);
  }
}

/** Construct old-version database fixtures by removing only test-created context tables. */
export function removeContextSchemaForFixture(db) {
  db.exec(`PRAGMA foreign_keys=OFF;
    DROP TRIGGER IF EXISTS memory_message_deleted; DROP TRIGGER IF EXISTS memory_message_changed; DROP TRIGGER IF EXISTS memory_provenance_changed;
    DROP TRIGGER IF EXISTS context_library_message_deleted; DROP TRIGGER IF EXISTS context_library_message_changed; DROP TRIGGER IF EXISTS context_library_provenance_changed;
    DROP TRIGGER IF EXISTS context_identity_name_insert; DROP TRIGGER IF EXISTS context_identity_name_update;
    DROP TRIGGER IF EXISTS context_member_name_insert; DROP TRIGGER IF EXISTS context_member_name_update;
    DROP TRIGGER IF EXISTS context_grants_conversation_removed;
    DROP TRIGGER IF EXISTS memory_vector_entry_insert; DROP TRIGGER IF EXISTS memory_vector_entry_change;
    DROP TABLE IF EXISTS lifecycle_attempts; DROP TABLE IF EXISTS lifecycle_runs; DROP TABLE IF EXISTS lifecycle_tasks;
    DROP TABLE IF EXISTS memory_vectors; DROP TABLE IF EXISTS memory_vector_state;
    DROP TABLE IF EXISTS memory_attempts; DROP TABLE IF EXISTS memory_cycles; DROP TABLE IF EXISTS memory_overview;
    DROP TABLE IF EXISTS memory_impression_entries; DROP TABLE IF EXISTS memory_person_impressions;
    DROP TABLE IF EXISTS memory_entry_subjects; DROP TABLE IF EXISTS memory_split_children; DROP TABLE IF EXISTS memory_splits;
    DROP TABLE IF EXISTS memory_entry_people; DROP TABLE IF EXISTS memory_sources; DROP TABLE IF EXISTS memory_versions;
    DROP TABLE IF EXISTS memory_entries; DROP TABLE IF EXISTS memory_state;
    DROP TABLE IF EXISTS context_library_job_records; DROP TABLE IF EXISTS context_library_people; DROP TABLE IF EXISTS context_library_sources;
    DROP TABLE IF EXISTS context_library_versions; DROP TABLE IF EXISTS context_library_entries; DROP TABLE IF EXISTS context_library_attempts; DROP TABLE IF EXISTS context_library_job_failures;
    DROP TABLE IF EXISTS context_library_jobs; DROP TABLE IF EXISTS context_scope_conversations; DROP TABLE IF EXISTS context_scopes;
    DROP TABLE IF EXISTS context_library_service; DROP TABLE IF EXISTS context_record_exits; DROP TABLE IF EXISTS context_record_timing; DROP TABLE IF EXISTS context_archived_records;
    DROP TABLE IF EXISTS context_records; DROP TABLE IF EXISTS context_bootstrap; DROP TABLE IF EXISTS context_message_names;
    DROP TABLE IF EXISTS context_grants; DROP TABLE IF EXISTS identity_name_history;
    DELETE FROM agent_settings WHERE key IN ('context.library.v1','memory.v1'); PRAGMA foreign_keys=ON;`);
}
