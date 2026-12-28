import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LegacyDirectoryData } from "./people-directory.js";

// Read only the workspace-era schema. The live directory never queries these tables.
export function readLegacyDirectory(db: DatabaseSync, providerId: string, accountId: string): LegacyDirectoryData {
  const exists = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const portraits = exists("qq_identity_profiles") ? db.prepare(`SELECT i.identity_type AS identityType, i.external_id AS externalId,
    s.external_id AS spaceExternalId, s.space_type AS spaceType, p.observed_at AS observedAt, p.member_open_id AS memberOpenId,
    p.union_open_id AS unionOpenId,p.is_bot AS isBot,p.avatar_url AS url,p.cached_url AS cachedUrl,p.etag,p.modified,
    p.last_attempt AS last,p.next_attempt AS next
    FROM qq_identity_profiles p JOIN identities i ON i.id=p.identity_id LEFT JOIN spaces s ON s.id=i.scope_space_id
    WHERE i.provider_id=? AND i.account_id=?`).all(providerId, accountId) : [];
  const spaces: LegacyDirectoryData["spaces"] = [];
  if (exists("qq_group_cache") && exists("qq_group_members_cache")) {
    const targets = db.prepare(`SELECT id,external_id AS externalId,space_type AS spaceType FROM spaces s
      WHERE provider_id=? AND account_id=? AND EXISTS(SELECT 1 FROM qq_group_cache g WHERE g.space_id=s.id)`).all(providerId, accountId);
    for (const target of targets) {
      spaces.push({ space: { externalId: String(target.externalId), spaceType: String(target.spaceType) },
        cache: db.prepare("SELECT part,payload,synced_at AS syncedAt,state,retry_at AS retryAt FROM qq_group_cache WHERE space_id=?").all(target.id as SQLInputValue),
        members: db.prepare("SELECT id,member_open_id AS openId,name,card,role,is_bot AS isBot FROM qq_group_members_cache WHERE space_id=? ORDER BY id").all(target.id as SQLInputValue) });
    }
  }
  return { portraits, spaces };
}

export function finishLegacyDirectory(db: DatabaseSync, providerId: string, accountId: string): void {
  const tables = ["qq_identity_profiles", "qq_group_members_cache", "qq_group_cache"];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of tables) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      if (table === "qq_identity_profiles") {
        db.prepare(`DELETE FROM qq_identity_profiles WHERE identity_id IN (SELECT id FROM identities WHERE provider_id=? AND account_id=?)
          AND (body IS NULL OR EXISTS(SELECT 1 FROM people_portraits WHERE identity_id=qq_identity_profiles.identity_id AND people_portraits.body=qq_identity_profiles.body))`).run(providerId, accountId);
      } else {
        db.prepare(`DELETE FROM ${table} WHERE space_id IN (SELECT id FROM spaces WHERE provider_id=? AND account_id=?)`).run(providerId, accountId);
      }
      if (!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) db.exec(`DROP TABLE ${table}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
