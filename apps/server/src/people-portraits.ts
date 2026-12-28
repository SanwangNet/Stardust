import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function installPeopleDirectory(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS people_portraits (
    identity_id TEXT PRIMARY KEY REFERENCES identities(id) ON DELETE CASCADE,
    mime TEXT NOT NULL, body BLOB NOT NULL, digest TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS people_space_names (
    space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE, name TEXT NOT NULL
  );`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qq_identity_profiles'").get()) {
    const insert = db.prepare("INSERT OR IGNORE INTO people_portraits VALUES(?,?,?,?)");
    for (const row of db.prepare("SELECT identity_id,body FROM qq_identity_profiles WHERE body IS NOT NULL AND length(body)<=?").iterate(AVATAR_MAX_BYTES)) {
      if (typeof row.identity_id !== "string" || !(row.body instanceof Uint8Array)) continue;
      const body = Buffer.from(row.body);
      const mime = avatarMime(body);
      if (mime) insert.run(row.identity_id, mime, body, createHash("sha256").update(body).digest("hex"));
    }
  }
}

export class PeoplePortraits {
  constructor(private readonly db: DatabaseSync) {}

  installed(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='people_portraits'").get();
  }
  personPortrait(personId: string) {
    return this.db.prepare(`SELECT p.identity_id AS avatarId,p.digest AS avatarVersion
      FROM identities i JOIN people_portraits p ON p.identity_id=i.id
      WHERE i.person_id=? ORDER BY i.last_seen_at DESC,i.id LIMIT 1`).get(personId) ?? {};
  }
  avatar(identityId: string) {
    return this.db.prepare("SELECT body,mime FROM people_portraits WHERE identity_id=?").get(identityId) as { body: Uint8Array; mime: string } | undefined;
  }
  publish(identityId: string, bytes: Uint8Array, signal: AbortSignal): boolean {
    if (signal.aborted || !(bytes instanceof Uint8Array) || bytes.byteLength > AVATAR_MAX_BYTES) return false;
    const body = Buffer.from(bytes);
    const mime = avatarMime(body);
    if (!mime) return false;
    return !!this.db.prepare(`INSERT INTO people_portraits
      SELECT id,?,?,? FROM identities WHERE id=?
      ON CONFLICT(identity_id) DO UPDATE SET mime=excluded.mime,body=excluded.body,digest=excluded.digest
      WHERE people_portraits.digest != excluded.digest`)
      .run(mime, body, createHash("sha256").update(body).digest("hex"), identityId).changes || !!this.avatar(identityId);
  }
  spaceName(spaceId: string): string | null {
    const row = this.db.prepare("SELECT name FROM people_space_names WHERE space_id=?").get(spaceId);
    return typeof row?.name === "string" ? row.name : null;
  }
  setSpaceName(spaceId: string, value: string | null): void {
    if (!this.db.prepare("SELECT 1 FROM spaces WHERE id=?").get(spaceId)) throw new Error("NOT_FOUND");
    if (!value) this.db.prepare("DELETE FROM people_space_names WHERE space_id=?").run(spaceId);
    else this.db.prepare(`INSERT INTO people_space_names VALUES(?,?) ON CONFLICT(space_id) DO UPDATE SET name=excluded.name`).run(spaceId, value);
  }
}

export const AVATAR_MAX_BYTES = 256 * 1024;
export function avatarMime(body: Buffer): string | undefined {
  if (body.length > AVATAR_MAX_BYTES) return;
  const valid = (x: number, y: number) => x > 0 && y > 0 && x <= 2048 && y <= 2048;
  if (body.length >= 45 && body.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      body.readUInt32BE(8) === 13 && body.toString("ascii", 12, 16) === "IHDR" &&
      valid(body.readUInt32BE(16), body.readUInt32BE(20))) {
    let hasData = false;
    for (let offset = 33; offset + 12 <= body.length;) {
      const length = body.readUInt32BE(offset);
      const type = body.toString("ascii", offset + 4, offset + 8);
      offset += length + 12;
      if (offset > body.length || ["acTL", "fcTL", "fdAT"].includes(type)) break;
      if (type === "IDAT") hasData = true;
      if (type === "IEND") {
        if (hasData && length === 0 && offset === body.length) return "image/png";
        break;
      }
    }
  }
  if (body.length > 4 && body.readUInt16BE(0) === 0xffd8 && body.readUInt16BE(body.length - 2) === 0xffd9) {
    for (let i = 2; i + 9 < body.length;) {
      if (body[i] !== 0xff) break;
      const marker = body[i + 1]!;
      if (marker === 0xff) { i++; continue; }
      const length = body.readUInt16BE(i + 2);
      if (length < 2 || i + 2 + length > body.length || marker === 0xda) break;
      if (length >= 8 && [0xc0, 0xc1, 0xc2, 0xc3].includes(marker) && valid(body.readUInt16BE(i + 5), body.readUInt16BE(i + 7))) return "image/jpeg";
      i += 2 + length;
    }
  }
  // Allow static WebP only, with a dimension-bearing VP8/VP8L image chunk.
  if (body.length >= 30 && body.toString("ascii", 0, 4) === "RIFF" && body.readUInt32LE(4) === body.length - 8
      && body.toString("ascii", 8, 12) === "WEBP") {
    const frameBytes = body.readUInt32LE(16);
    if (frameBytes < 5 || 20 + frameBytes + (frameBytes % 2) !== body.length) return;
    const chunk = body.toString("ascii", 12, 16);
    if (chunk === "VP8 " && body.subarray(23, 26).equals(Buffer.from("9d012a", "hex"))
        && valid(body.readUInt16LE(26) & 0x3fff, body.readUInt16LE(28) & 0x3fff)) return "image/webp";
    if (chunk === "VP8L" && body[20] === 0x2f) {
      const dimensions = body.readUInt32LE(21);
      if (valid((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1)) return "image/webp";
    }
  }
}

