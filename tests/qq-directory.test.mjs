import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { directoryStarcore } from "./fixtures/directory-starcore.mjs";
import { createStardustServer } from "../apps/server/dist/app.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { test } from "node:test";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { avatarMime } from "../apps/server/dist/people-portraits.js";
import { qqAvatarUrl } from "../apps/server/dist/extensions/qq-avatar.js";
import { QQDirectory, readQQDirectory } from "../apps/server/dist/extensions/qq-directory.js";
import { StorageService } from "../apps/server/dist/storage-service.js";

const model = { async chatContext() { throw new Error("unexpected model invocation"); } };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X7O8AAAAASUVORK5CYII=", "base64");
const observedAt = "2026-07-01T12:00:00.000Z";
const identity = { externalId: "person", identityType: "qq_c2c_user" };
const space = { externalId: "group", spaceType: "group" };

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "stardust-directory-"));
  if (!options.manualCleanup) t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const storage = new StorageService({ durableRuntimeRoot: root, isStarcoreActive: () => true, ...options });
  const generation = new AbortController();
  const host = storage.createStarcoreHost("test-directory", generation.signal, true);
  return { root, storage, generation, host, read: name => storage.readStarcorePrivateFile("test-directory", name, 32 * 1024 * 1024) };
}

test("avatar URLs are restricted to known HTTPS hosts and only bounded raster signatures pass", () => {
  assert.equal(qqAvatarUrl("//q.qlogo.cn/avatar"), "https://q.qlogo.cn/avatar");
  for (const url of ["http://q.qlogo.cn/a", "https://q.qlogo.cn.attacker.test/a", "https://q.qlogo.cn@127.0.0.1/a",
    "https://q.qlogo.cn:444/a", "https://127.0.0.1/a", "file:///image.png"]) assert.equal(qqAvatarUrl(url), undefined);
  assert.equal(avatarMime(png), "image/png");
  assert.equal(avatarMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), undefined);
  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(4096, 16);
  assert.equal(avatarMime(oversized), undefined);
});

test("late avatar success cannot publish or commit an attempt after generation revocation", async t => {
  const { generation, host, read } = await fixture(t);
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  let publications = 0;
  const directory = new QQDirectory("account", generation.signal, host, async () => { publications++; return true; },
    async () => { throw new Error("unexpected API"); }, () => { started.resolve(); return result.promise; }, async () => "observed-id");
  directory.observe(identity, observedAt, { avatarUrl: "https://q.qlogo.cn/avatar", unionOpenId: "private-union" });
  await Promise.race([started.promise, delay(3000).then(() => { throw new Error("avatar did not start"); })]);
  const root = await host.openPrivateRoot();
  const files = await host.list(root);
  const entry = files.entries.find(item => item.name.startsWith("portraits-"));
  const before = await host.readStream(entry.relativePath ?? root + "/" + entry.name);
  const original = await Array.fromAsync(before);
  assert.match(Buffer.concat(original).toString(), /private-union/);
  generation.abort();
  result.resolve({ state: "downloaded", body: png, mime: "image/png", etag: "new", modified: null });
  await delay(100);
  assert.equal(publications, 0);
  assert.deepEqual(Buffer.from(await read(entry.name)), Buffer.concat(original));
});

for (const late of ["success", "failure"]) test("revoked group pagination drops late " + late + " and a new generation starts with no cursor", async t => {
  const { generation, host, read, storage } = await fixture(t);
  const second = Promise.withResolvers(), upstream = Promise.withResolvers();
  const directory = new QQDirectory("account", generation.signal, host, async () => false, async (_account, path, query) => {
    if (path.endsWith("/info")) return { name: "old" };
    if (path.endsWith("/bot_state")) return { in_group: true };
    if (!query.cursor) return { members: [{ member_openid: "old" }], next_cursor: "old-cursor" };
    second.resolve();
    return upstream.promise;
  });
  const refresh = directory.refreshSpace(space);
  const rejected = assert.rejects(refresh, { name: "AbortError" });
  await second.promise;
  generation.abort();
  if (late === "success") upstream.resolve({ members: [{ member_openid: "late" }], next_cursor: null });
  else upstream.reject(Object.assign(new Error("late"), { httpStatus: 403 }));
  await rejected;
  assert.deepEqual(await readQQDirectory(read, "account", space, { limit: 10, offset: 0 }), {});
  const next = new AbortController();
  const active = new QQDirectory("account", next.signal, storage.createStarcoreHost("test-directory", next.signal, true), async () => false,
    async (_account, path, query) => {
      if (path.endsWith("/info")) return { name: "fresh" };
      if (path.endsWith("/bot_state")) throw Object.assign(new Error("restricted"), { httpStatus: 403 });
      assert.equal(query.cursor, undefined);
      return { members: [{ member_openid: "new" }, { member_openid: "other" }], next_cursor: null };
    });
  try {
    assert.equal((await active.refreshSpace(space)).state, "available");
    const page = await readQQDirectory(read, "account", space, { limit: 1, offset: 1 });
    assert.equal(page.details.groupBot.state, "restricted");
    assert.deepEqual(page.members.map(item => item.externalId), ["other"]);
    assert.deepEqual(await readQQDirectory(read, "other-account", space), {});
    assert.deepEqual(await readQQDirectory(read, "account", { ...space, externalId: "other-group" }), {});
  } finally { next.abort(); }
});

test("private cache survives stop and deletion leaves Core portrait intact", async t => {
  const { host, generation, storage, read } = await fixture(t);
  const store = new ConversationService(model, ":memory:");
  t.after(() => store.close());
  const person = store.people.observeIdentity({ ...identity, observedAt, source: "test", providerId: "qq", accountId: "account", scope: { kind: "account" } });
  assert.ok(store.people.portraits.publish(person.id, png, generation.signal));
  const root = await host.openPrivateRoot();
  await host.writeStream(root + "/entry.json", Readable.from([Buffer.from("{}")]));
  const outsider = storage.createStarcoreHost("other", generation.signal, true);
  await assert.rejects(outsider.readStream(root + "/entry.json"), { code: "STORAGE_PERMISSION_DENIED" });
  generation.abort();
  assert.equal(Buffer.from(await read("entry.json")).toString(), "{}");
  await storage.deleteStarcorePrivateData("test-directory");
  assert.equal(await read("entry.json"), undefined);
  assert.deepEqual(Buffer.from(store.people.portraits.avatar(person.id).body), png);
  const target = store.people.observeIdentity({ ...identity, externalId: "other", observedAt, source: "test", providerId: "qq", accountId: "account", scope: { kind: "account" } });
  const opts = { nameChoice: "target", noteChoice: "target" };
  const preview = store.people.previewMerge(person.personId, target.personId, opts);
  store.people.mergePeople(person.personId, target.personId, opts, preview.fingerprint, "人工核对");
  assert.equal(store.people.portraits.personPortrait(target.personId).avatarId, person.id);
  store.db.prepare("DELETE FROM identities WHERE id=?").run(person.id);
  assert.equal(store.people.portraits.publish(person.id, png, new AbortController().signal), false);
  assert.equal(store.people.portraits.avatar(person.id), undefined);
});

test("Storage checks generation again after cross-volume staging, preserving the previous file", async t => {
  let revoke;
  let exhausted = 0;
  const atomic = async (from, to) => {
    if (!revoke) return rename(from, to);
    if (++exhausted === 1) throw Object.assign(new Error("fixture cross-volume"), { code: "EXDEV" });
    throw new Error("revoked upload reached final rename");
  };
  const { generation, host, read } = await fixture(t, {
    renameFn: atomic,
    statfsFn: async () => {
      if (revoke && exhausted && ++revoke.calls === 2) generation.abort();
      return { bsize: 4096n, blocks: 1_000_000n, bfree: 1_000_000n, bavail: 1_000_000n };
    },
  });
  const root = await host.openPrivateRoot();
  const file = root + "/cache.json";
  await host.writeStream(file, Readable.from(["previous"].map(value => Buffer.from(value))));
  revoke = { calls: 0 };
  await assert.rejects(host.writeStream(file, Readable.from([Buffer.from("new")]), { overwrite: true }), { code: "UPLOAD_INTERRUPTED" });
  assert.equal(exhausted, 1);
  assert.equal(Buffer.from(await read("cache.json")).toString(), "previous");
});

test("restored private root inherits no grant until administrator reconfirms it", async t => {
  const { root, host } = await fixture(t);
  const path = await host.openPrivateRoot();
  const original = join(root, "storage", path);
  await host.writeStream(path + "/record.json", Readable.from([Buffer.from("{}")]));
  await rename(original, join(root, "previous"));
  await mkdir(original);
  const reopened = new StorageService({ durableRuntimeRoot: root, isStarcoreActive: () => true,
    listStarcores: () => [{ id: "test-directory", name: "Test", installed: true, enabled: true, declaredStorage: [] }] });
  const lease = new AbortController();
  const restored = reopened.createStarcoreHost("test-directory", lease.signal, true);
  await assert.rejects(restored.openPrivateRoot(), { code: "STORAGE_PERMISSION_DENIED" });
  await reopened.updateStarcorePermissions("test-directory", { starcorePermissions: { [path]: { read: true, write: true, delete: true } } });
  assert.equal(await restored.openPrivateRoot(), path);
});

test("QQ private root refuses unregistered contents and honors revocation and reconfirmation", async t => {
  const options = {
    listStarcores: () => [{ id: "qq-bot", name: "QQ", installed: true, enabled: true, declaredStorage: [] }],
  };
  const { root, storage } = await fixture(t, options);
  const lease = new AbortController();
  const unregistered = storage.createStarcoreHost("qq-bot", lease.signal, true);
  const name = "starcore-private-" + createHash("sha256").update("qq-bot").digest("hex").slice(0, 32);
  const existing = join(root, "storage", name);
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, "existing.json"), "{}");
  await assert.rejects(unregistered.openPrivateRoot(), { code: "STORAGE_PERMISSION_DENIED" });
  assert.equal(await storage.readStarcorePrivateFile("qq-bot", "existing.json", 1024), undefined);

  const { storage: freshStorage } = await fixture(t, options);
  const host = freshStorage.createStarcoreHost("qq-bot", lease.signal, true);
  assert.equal(await host.findPrivateRoot(), undefined);
  assert.equal(await host.openPrivateRoot(), name);
  await host.writeStream(name + "/record.json", Readable.from([Buffer.from('{"cached":true}')]));
  await freshStorage.updateStarcorePermissions("qq-bot", { starcorePermissions: {} });
  await assert.rejects(host.openPrivateRoot(), { code: "STORAGE_PERMISSION_DENIED" });
  await assert.rejects(host.readStream(name + "/record.json"), { code: "STORAGE_PERMISSION_DENIED" });
  assert.equal(await freshStorage.readStarcorePrivateFile("qq-bot", "record.json", 1024), undefined);
  await freshStorage.updateStarcorePermissions("qq-bot", { starcorePermissions: { [name]: { read: true, write: true, delete: true } } });
  assert.equal(await host.openPrivateRoot(), name);
  const restored = await host.readStream(name + "/record.json");
  assert.equal(Buffer.concat(await Array.fromAsync(restored)).toString(), '{"cached":true}');
});

test("legacy avatar and group tables survive failure and are cleaned after verified private import", async t => {
  const { root, generation, host, read } = await fixture(t, { manualCleanup: true });
  const path = join(root, "conversations.sqlite");
  let store = new ConversationService(model, path);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const person = store.people.observeIdentity({ ...identity, observedAt, source: "test", providerId: "qq", accountId: "account", scope: { kind: "account" } });
  const { space: target } = store.people.observeSpaceMember({
    space: { ...space, observedAt, source: "test", providerId: "qq", accountId: "account" },
    identity: { identityType: "qq_group_member", externalId: "sender", scopeKind: "space", observedAt, source: "test" },
    membership: { observedAt, source: "test" },
  });
  store.db.exec(`CREATE TABLE qq_identity_profiles(identity_id TEXT, observed_at TEXT, member_open_id TEXT,union_open_id TEXT,is_bot INTEGER,avatar_url TEXT,cached_url TEXT,mime TEXT,body BLOB,digest TEXT,etag TEXT,modified TEXT,last_attempt INTEGER,next_attempt INTEGER);
    CREATE TABLE qq_group_cache(space_id TEXT, part TEXT,payload TEXT,synced_at TEXT,state TEXT,retry_at INTEGER);
    CREATE TABLE qq_group_members_cache(id TEXT,space_id TEXT,member_open_id TEXT,name TEXT,card TEXT,role TEXT,is_bot INTEGER);`);
  store.db.prepare("INSERT INTO qq_identity_profiles VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(person.id, observedAt, null, "union-original", 0, "https://q.qlogo.cn/avatar", null, "image/png", png, "legacy-digest", null, null, 0, 0);
  store.db.prepare("INSERT INTO qq_group_cache VALUES(?,?,?,?,?,?)").run(target.id, "info", '{"name":"Cached"}', observedAt, "available", 60_000);
  store.db.prepare("INSERT INTO qq_group_members_cache VALUES(?,?,?,?,?,?,?)").run("legacy", target.id, "external", "Cached member", null, null, 0);
  store.close();
  store = new ConversationService(model, path);
  assert.deepEqual(Buffer.from(store.people.portraits.avatar(person.id).body), png);
  await assert.rejects(store.upgradeDirectory("qq", "account", { importLegacy: async () => { throw new Error("interrupted"); } }, generation.signal), /interrupted/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM qq_identity_profiles").get().n, 1);
  const directory = new QQDirectory("account", generation.signal, host, async () => false, async () => { throw new Error("network"); });
  try {
    await store.upgradeDirectory("qq", "account", directory, generation.signal);
    await store.upgradeDirectory("qq", "account", directory, generation.signal);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('qq_identity_profiles','qq_group_cache','qq_group_members_cache')").get().n, 0);
    assert.equal((await readQQDirectory(read, "account", space, { limit: 1, offset: 0 })).members[0].name, "Cached member");
    assert.deepEqual(Buffer.from(store.people.portraits.avatar(person.id).body), png);
    assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, 23);
  } finally { generation.abort(); }
});

test("Orbit fixture reuses the protected directory API with account and space scope", async t => {
  const root = await mkdtemp(join(tmpdir(), "stardust-orbit-"));
  let ctx;
  const manager = new ExtensionManager(root, model, [directoryStarcore({ context: next => { ctx = next; } })]);
  const store = new ConversationService(model, ":memory:");
  const server = createStardustServer({ extensionManager: manager, conversationService: store, modelService: model,
    setupService: { getInitializationState: () => ({ initialized: true }) }, storageService: new StorageService({ durableRuntimeRoot: root }) });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await manager.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await manager.install("orbit-directory");
  await manager.saveConfig("orbit-directory", { account: "fixture-bot" });
  await manager.enable("orbit-directory");
  const at = { observedAt, source: "test" };
  const add = (accountId, externalId, displayName, time = at) => store.people.observeSpaceMember({
    space: { providerId: "orbit", accountId, spaceType: "group", externalId, displayName, ...time },
    identity: { identityType: "room_member", scopeKind: "space", externalId: "observed-member", ...at },
    membership: at,
  });
  const own = add("fixture-bot", "fixture-group", "城市观测旧名称");
  const other = add("other-account", "fixture-group", "其他账号群组");
  const wrongSpace = add("fixture-bot", "different-group");
  const later = { ...at, observedAt: "2026-07-02T12:00:00.000Z" };
  for (let i = 0; i < 65; i++) add("other-account", "unmatched-" + i, "无关群组", later);
  const newerMatch = add("other-account", "newer-match", "城市观测档案", later);
  store.people.portraits.setSpaceName(own.space.id, "本地展示别名");
  const observed = { identityType: "room_member", externalId: "observed-member", spaceExternalId: "fixture-group", spaceType: "group" };
  assert.equal(await ctx.services.channel.resolveDirectoryIdentity(observed), own.identity.id);
  assert.equal(await ctx.services.channel.publishDirectoryPortrait(observed, png, other.identity.id), false);
  assert.equal(await ctx.services.channel.publishDirectoryPortrait(observed, png, wrongSpace.identity.id), false);
  assert.equal(await ctx.services.channel.publishDirectoryPortrait(observed, png, own.identity.id), true);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const { token } = await (await fetch(origin + "/api/v1/control-session")).json();
  const req = (path, method = "GET") => fetch(origin + path, { method, headers: { "x-stardust-control-token": token, origin } });
  const ownPath = "/api/v1/spaces/" + own.space.id;
  const result = await (await req(ownPath)).json();
  assert.equal(result.space.platformName, "Orbit");
  assert.equal(result.space.refreshAvailable, true);
  assert.equal(result.space.platformMemberCount, 28);
  const search = async (query, offset = 0) => {
    const response = await req("/api/v1/spaces?limit=1&offset=" + offset + "&q=" + encodeURIComponent(query));
    assert.equal(response.status, 200);
    return await response.json();
  };
  for (const name of ["城市观测小组", "城市观测旧名称", "本地展示别名"]) {
    const result = await search(name);
    assert.deepEqual(result.items.map(row => [row.id, row.displayName]), [[own.space.id, "本地展示别名"]]);
    assert.equal(result.hasMore, false);
  }
  const firstMatch = await search("城市观测");
  assert.deepEqual(firstMatch.items.map(row => row.id), [newerMatch.space.id]);
  assert.equal(firstMatch.hasMore, true);
  const secondMatch = await search("城市观测", 1);
  assert.deepEqual(secondMatch.items.map(row => row.id), [own.space.id]);
  assert.equal(secondMatch.hasMore, false);
  const page = await (await req(ownPath + "/platform-members?limit=1")).json();
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0].personId, own.identity.personId);
  assert.equal(page.items[0].externalId, undefined);
  assert.equal((await req("/api/v1/spaces/" + other.space.id + "/refresh", "POST")).status, 503);
  await manager.uninstall("orbit-directory", false);
  assert.equal((await req("/api/v1/identities/" + own.identity.id + "/avatar")).status, 200);
  assert.equal((await (await req(ownPath)).json()).space.refreshAvailable, false);
  assert.equal((await (await req(ownPath)).json()).space.platformMemberCount, 28);
  assert.deepEqual((await search("城市观测小组")).items.map(row => row.id), [own.space.id]);
});
