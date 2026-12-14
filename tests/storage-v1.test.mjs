import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LogService } from "../apps/server/dist/logger.js";
import { SetupService } from "../apps/server/dist/setup.js";
import {
  classifyFsStats,
} from "../apps/server/dist/storage-security.js";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MIN_FREE_DISK_BYTES,
  DEFAULT_QUOTA_BYTES,
  DEFAULT_QUOTA_ENABLED,
  DEFAULT_STORAGE_DIRECTORIES,
  LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
  LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
  StorageService,
} from "../apps/server/dist/storage-service.js";

function makeTempRoot(prefix = "stardust-storage-v1-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function safeCleanup(dir) {
  const rel = relative(tmpdir(), dir);
  assert.ok(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

async function readAllBytes(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function createIsolatedServer(t, extra = {}) {
  const root = extra.root ?? makeTempRoot();
  const logs = new LogService(200, () => {});
  const setup = new SetupService(createConfigStore(root));
  await setup.completeInitialization({ service: { description: "Storage Test" }, web: { title: "Stardust" } });

  const packages = extra.packages ?? [
    webChatExtension,
    createQQBotExtension(async () => ({
      on() { return this; },
      start() { return new Promise(() => {}); },
      stop() {},
    })),
  ];
  const extensions = new ExtensionManager(root, { chat: async () => "ok" }, packages, logs);

  const storage =
    extra.storageService ??
    new StorageService({
      durableRuntimeRoot: root,
      logs,
      ...(extra.statfsFn ? { statfsFn: extra.statfsFn } : {}),
    });

  const conversations = extra.withConversations
    ? new ConversationService(
        {
          chat: async () => "对话正常",
          chatContext: async () => "上下文对话正常",
        },
        join(root, "data", "conversations.sqlite"),
      )
    : undefined;

  let lifecycleRef = null;
  const server = createStardustServer({
    setupService: setup,
    extensionManager: extensions,
    storageService: storage,
    logService: logs,
    ...(conversations ? { conversationService: conversations } : {}),
    onLifecycleReady: (coord) => {
      lifecycleRef = coord;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (lifecycleRef) {
      await lifecycleRef.stop();
    }
    await extensions.shutdown();
    if (conversations) {
      try {
        conversations.close();
      } catch {
        // Server close hook may have already closed ConversationService.
      }
    }
    if (!extra.keepRoot) {
      safeCleanup(root);
    }
  });

  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const sessionRes = await fetch(`${origin}/api/v1/control-session`);
  assert.equal(sessionRes.status, 200);
  const { token } = await sessionRes.json();

  const api = (path, options = {}) => {
    const method = options.method ?? "GET";
    const headers = {
      "X-Stardust-Control-Token": options.token ?? token,
      ...(method !== "GET" ? { Origin: options.originHeader ?? origin } : {}),
      ...(options.body !== undefined && !(options.rawBody instanceof Uint8Array)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(options.headers ?? {}),
    };
    return fetch(`${origin}${path}`, {
      method,
      headers,
      body:
        options.rawBody !== undefined
          ? options.rawBody
          : options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
    });
  };

  return { root, logs, extensions, storage, conversations, server, origin, token, api };
}

test("1. Default directory initialization, protected roots, Unicode filenames, upload/download, move, rename, delete & restart persistence", async (t) => {
  const root = makeTempRoot("stardust-storage-crud-");
  t.after(() => safeCleanup(root));

  let storage = new StorageService({ durableRuntimeRoot: root });
  const realStorageDir = await storage.initialize();
  assert.equal(realStorageDir, join(root, "storage"));

  // Default 4 directories exist and contain zero demo files
  const rootList = await storage.listDirectory("");
  assert.deepEqual(
    rootList.entries.map((e) => e.name).sort(),
    [...DEFAULT_STORAGE_DIRECTORIES].sort(),
  );
  for (const entry of rootList.entries) {
    assert.equal(entry.type, "directory");
    assert.equal(entry.protected, true);
    const inner = await storage.listDirectory(entry.path);
    assert.equal(inner.total, 0);
  }

  // Protected root directories cannot be deleted, renamed, or moved
  for (const defDir of DEFAULT_STORAGE_DIRECTORIES) {
    await assert.rejects(storage.deleteItem(defDir, { recursive: true }), { code: "PROTECTED_DIRECTORY" });
    await assert.rejects(storage.renameItem(defDir, `${defDir}-renamed`), { code: "PROTECTED_DIRECTORY" });
    await assert.rejects(storage.moveItem(defDir, "resources"), { code: "PROTECTED_DIRECTORY" });
  }

  // Multi-level directory creation & Chinese/Unicode filenames with spaces
  const nestedDir = await storage.createDirectory("resources/2026 项目组/设计稿 Archive");
  assert.equal(nestedDir.type, "directory");
  assert.equal(nestedDir.path, "resources/2026 项目组/设计稿 Archive");

  const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, ...Buffer.from("星尘持久资源测试 — Unicode 🚀")]);
  const uploaded = await storage.uploadStream(
    "resources/2026 项目组/设计稿 Archive",
    "架构说明 (初稿).bin",
    Readable.from([payload.subarray(0, 10), payload.subarray(10)]),
    { declaredLength: payload.length },
  );
  assert.equal(uploaded.size, payload.length);
  assert.equal(uploaded.path, "resources/2026 项目组/设计稿 Archive/架构说明 (初稿).bin");

  // Default conflict protection rejects overwriting existing file
  await assert.rejects(
    storage.uploadStream(
      "resources/2026 项目组/设计稿 Archive",
      "架构说明 (初稿).bin",
      Readable.from([Buffer.from("new")]),
    ),
    { code: "TARGET_ALREADY_EXISTS" },
  );

  // Explicit overwrite replaces file cleanly
  const updatedPayload = Buffer.concat([payload, Buffer.from(" · v2")]);
  await storage.uploadStream(
    "resources/2026 项目组/设计稿 Archive",
    "架构说明 (初稿).bin",
    Readable.from([updatedPayload]),
    { overwrite: true },
  );

  // Download stream matches byte-for-byte
  const dl = await storage.openDownloadStream("resources/2026 项目组/设计稿 Archive/架构说明 (初稿).bin");
  const downloadedBytes = await readAllBytes(dl.stream);
  assert.deepEqual(downloadedBytes, updatedPayload);

  // Rename file & move file
  const renamed = await storage.renameItem(
    "resources/2026 项目组/设计稿 Archive/架构说明 (初稿).bin",
    "架构说明 (正式版).bin",
  );
  assert.equal(renamed.path, "resources/2026 项目组/设计稿 Archive/架构说明 (正式版).bin");

  const moved = await storage.moveItem(renamed.path, "outputs");
  assert.equal(moved.path, "outputs/架构说明 (正式版).bin");

  // Moving directory into itself or child is rejected
  await assert.rejects(storage.moveItem("resources/2026 项目组", "resources/2026 项目组/设计稿 Archive"), {
    code: "INVALID_STORAGE_PATH",
  });

  // Re-initializing / restarting StorageService preserves all files & directories
  storage = new StorageService({ durableRuntimeRoot: root });
  await storage.initialize();
  const afterRestart = await storage.statItem("outputs/架构说明 (正式版).bin");
  assert.equal(afterRestart.size, updatedPayload.length);

  // Non-empty directory requires explicit recursive: true
  await storage.uploadStream("resources/2026 项目组", "readme.txt", Readable.from([Buffer.from("keep")]));
  await assert.rejects(storage.deleteItem("resources/2026 项目组", { recursive: false }), {
    code: "DIRECTORY_NOT_EMPTY",
  });
  await storage.deleteItem("resources/2026 项目组", { recursive: true });
  await assert.rejects(storage.statItem("resources/2026 项目组"), { code: "FILE_NOT_FOUND" });
});

test("2. Upload cancellation, failed atomic replacement, and safe Storage-owned temp file cleanup", async (t) => {
  const root = makeTempRoot("stardust-storage-temp-");
  t.after(() => safeCleanup(root));

  const starcoreStub = [{ id: "web-chat", name: "Web 对话", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: root,
    listStarcores: () => starcoreStub,
    isStarcoreActive: () => true,
  });
  const realStorage = await storage.initialize();

  // Foreign temp files created by user or another tool must NEVER be deleted by Storage
  const foreignUserTmp = join(realStorage, "resources", "user-working-draft.tmp");
  const untrustedPrefixedTmp = join(realStorage, "resources", ".stardust-upload-untrusted.tmp");
  writeFileSync(foreignUserTmp, "do-not-touch-1");
  writeFileSync(untrustedPrefixedTmp, "do-not-touch-2");

  // Create original file before testing failed overwrite & cancelled overwrite
  const originalContent = Buffer.from("ORIGINAL_INTACT_CONTENT_12345");
  await storage.uploadStream("resources", "important.dat", Readable.from([originalContent]));

  // Aborting an in-flight overwrite stream cleans up Storage's temp file and keeps original file intact
  const abortController = new AbortController();
  async function* abortingChunks() {
    yield Buffer.from("PARTIAL_CHUNK_ONE_");
    abortController.abort();
    yield Buffer.from("PARTIAL_CHUNK_TWO_");
  }

  await assert.rejects(
    storage.uploadStream("resources", "important.dat", abortingChunks(), {
      overwrite: true,
      signal: abortController.signal,
    }),
    { code: "UPLOAD_INTERRUPTED" },
  );

  // Verify original file is 100% intact and foreign temp files were NOT deleted
  const checkRead = await storage.openDownloadStream("resources/important.dat");
  assert.deepEqual(await readAllBytes(checkRead.stream), originalContent);
  assert.equal(readFileSync(foreignUserTmp, "utf8"), "do-not-touch-1");
  assert.equal(readFileSync(untrustedPrefixedTmp, "utf8"), "do-not-touch-2");

  // Untrusted .stardust-upload-* file is flagged as unsafe in list and blocked from download
  const list = await storage.listDirectory("resources");
  const untrustedEntry = list.entries.find((e) => e.name === ".stardust-upload-untrusted.tmp");
  assert.equal(untrustedEntry?.type, "unsafe");
  await assert.rejects(storage.openDownloadStream("resources/.stardust-upload-untrusted.tmp"), {
    code: "INVALID_STORAGE_PATH",
  });

  // Simulate crash leaving:
  // (a) a genuinely Storage-created & journal-verified temp file -> MUST be cleaned on startup
  // (b) a file with matching .stardust-upload-<uuid>.tmp name whose inode/birthtime does NOT match the journal -> MUST NOT be unlinked
  // (c) a pre-existing non-empty file where crash occurred during "opening" (e.g. open O_EXCL failed with EEXIST) -> MUST NOT be unlinked
  const crashTempName = `.stardust-upload-${randomUUID()}.tmp`;
  const crashTempPath = join(realStorage, "resources", crashTempName);
  writeFileSync(crashTempPath, "orphaned-upload-bytes", { mode: 0o600 });
  const crashStat = lstatSync(crashTempPath);

  const mismatchedTempName = `.stardust-upload-${randomUUID()}.tmp`;
  const mismatchedTempPath = join(realStorage, "resources", mismatchedTempName);
  writeFileSync(mismatchedTempPath, "externally-replaced-file", { mode: 0o600 });
  const mismatchStat = lstatSync(mismatchedTempPath);

  const failedOpenName = `.stardust-upload-${randomUUID()}.tmp`;
  const failedOpenPath = join(realStorage, "resources", failedOpenName);
  writeFileSync(failedOpenPath, "pre-existing-data-not-created-by-storage", { mode: 0o600 });

  writeFileSync(
    join(root, "data", "storage-uploads.json"),
    JSON.stringify({
      version: 1,
      activeTemps: {
        orphan1: {
          id: "orphan1",
          tempName: crashTempName,
          parentRelPath: "resources",
          createdAt: new Date().toISOString(),
          state: "created",
          intentAtMs: Date.now() - 500,
          dev: crashStat.dev,
          ino: crashStat.ino,
          birthtimeMs: crashStat.birthtimeMs,
          ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
        },
        mismatched: {
          id: "mismatched",
          tempName: mismatchedTempName,
          parentRelPath: "resources",
          createdAt: new Date().toISOString(),
          state: "created",
          intentAtMs: Date.now() - 500,
          dev: mismatchStat.dev,
          ino: mismatchStat.ino + 999999,
          birthtimeMs: Math.max(1, mismatchStat.birthtimeMs - 60_000),
        },
        failedOpen: {
          id: "failedOpen",
          tempName: failedOpenName,
          parentRelPath: "resources",
          createdAt: new Date().toISOString(),
          state: "opening",
          intentAtMs: Date.now(),
        },
      },
    }),
  );

  const recoveredStorage = new StorageService({ durableRuntimeRoot: root });
  await recoveredStorage.initialize();
  assert.equal(existsSync(crashTempPath), false, "Verified Storage-owned orphan temp file should be cleaned on startup");
  assert.equal(existsSync(mismatchedTempPath), true, "Temp file with mismatched inode/birthtime MUST NOT be deleted");
  assert.equal(existsSync(failedOpenPath), true, "Non-empty file from unconfirmed 'opening' record MUST NOT be deleted");
  assert.equal(existsSync(foreignUserTmp), true, "Foreign .tmp file must remain untouched");
  assert.equal(existsSync(untrustedPrefixedTmp), true, "Unjournaled temp file must not be blindly unlinked");
});

test("3. Path traversal, Windows reserved names, junctions, hardlinks to .env & SQLite, and delete boundary containment", async (t) => {
  const { root, api, storage, conversations } = await createIsolatedServer(t, { withConversations: true });
  await storage.initialize();

  // Create real sensitive files in durable runtime root outside storage/
  const rootEnvFile = join(root, ".env");
  const rootConfigFile = join(root, "config.toml");
  writeFileSync(rootEnvFile, "OPENAI_API_KEY=sk-super-secret-env\n");
  const sqliteFile = conversations.databasePath;
  assert.equal(existsSync(sqliteFile), true);

  // Reject path traversal, absolute paths, drive letters, UNC, NUL/control chars, Windows reserved device names
  const illegalPaths = [
    "../.env",
    "resources/../../.env",
    "resources/../../../etc/passwd",
    "/etc/passwd",
    "\\Windows\\System32\\drivers\\etc\\hosts",
    "\\\\server\\share\\secret.txt",
    "C:\\Windows\\win.ini",
    "C:/Users/Public/test.txt",
    "resources/file:ads",
    "resources/CON",
    "resources/nul.txt",
    "resources/com1.log",
    "resources/lpt9",
    "resources/trailing-dot.",
    "resources/trailing-space ",
    "resources/bad\x00name.txt",
    "resources/bad\x1fname.txt",
  ];

  for (const badPath of illegalPaths) {
    await assert.rejects(storage.statItem(badPath), { code: "INVALID_STORAGE_PATH" }, `Expected rejection for ${badPath}`);
    await assert.rejects(storage.openDownloadStream(badPath), { code: "INVALID_STORAGE_PATH" });
  }

  // HTTP URL-encoded traversal & invalid UTF-8 percent-encoding checks
  for (const rawQuery of [
    "path=%2e%2e%2f.env",
    "path=resources%2f..%2f..%2fconfig.toml",
    "path=..%5c.env",
    "path=%FF%FE",
    "path=%C0%AFetc",
  ]) {
    const res = await api(`/api/v1/storage/list?${rawQuery}`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "INVALID_STORAGE_PATH");
    assert.doesNotMatch(JSON.stringify(body), /sk-super-secret|stardust-storage-v1/i);
  }

  // Reject initializing StorageService directly on durable runtime root
  const misconfigured = new StorageService({
    durableRuntimeRoot: root,
    resourceRoot: root,
  });
  await assert.rejects(misconfigured.initialize(), { code: "STORAGE_UNAVAILABLE" });

  // Deterministic unit check of classifyFsStats for symlinks, hardlinks (nlink > 1), FIFOs, sockets, and device nodes
  assert.deepEqual(
    classifyFsStats({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }),
    { kind: "unsafe", reason: "symlink" },
  );
  assert.deepEqual(
    classifyFsStats({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, nlink: 2 }),
    { kind: "unsafe", reason: "hardlink" },
  );
  assert.deepEqual(
    classifyFsStats({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false }),
    { kind: "unsafe", reason: "special" },
  );

  // External sensitive directory outside Storage (simulating sibling host directory with .env and SQLite DB)
  const outsideSecretDir = makeTempRoot("stardust-outside-secret-");
  t.after(() => safeCleanup(outsideSecretDir));
  const outsideEnvFile = join(outsideSecretDir, ".env");
  const outsideSqliteFile = join(outsideSecretDir, "conversations.sqlite");
  writeFileSync(outsideEnvFile, "OPENAI_API_KEY=sk-outside-secret\n");
  writeFileSync(outsideSqliteFile, "SQLite format 3\0sensitive-history-rows");

  // Subtest 3a: Real filesystem hardlinks to .env and conversations.sqlite
  await t.test("3a. Real external hardlinks to .env & SQLite are flagged unsafe and blocked", async (st) => {
    const hardlinkEnv = join(root, "storage", "resources", "linked-env.txt");
    const hardlinkDb = join(root, "storage", "resources", "linked-db.sqlite");
    try {
      linkSync(outsideEnvFile, hardlinkEnv);
      linkSync(outsideSqliteFile, hardlinkDb);
    } catch (err) {
      if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EACCES")) {
        st.skip(`当前 Windows 运行沙盒不允许创建硬链接: ${err.code}`);
        return;
      }
      throw err;
    }

    const resList = await storage.listDirectory("resources");
    assert.equal(resList.entries.find((e) => e.name === "linked-env.txt")?.type, "unsafe");
    assert.equal(resList.entries.find((e) => e.name === "linked-db.sqlite")?.type, "unsafe");

    await assert.rejects(storage.openDownloadStream("resources/linked-env.txt"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.openDownloadStream("resources/linked-db.sqlite"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.deleteItem("resources/linked-env.txt"), { code: "UNSAFE_FILE_TYPE" });
  });

  // Subtest 3b: Real directory Junction / symlink pointing to external secret dir & recursive delete boundary containment
  await t.test("3b. Real directory Junction / symlink & recursive delete never cross Storage boundary", async (st) => {
    await storage.createDirectory("resources/sandbox-trap");
    const junctionPath = join(root, "storage", "resources", "sandbox-trap", "escape-root");
    try {
      symlinkSync(outsideSecretDir, junctionPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EACCES")) {
        st.skip(`当前 Windows 运行沙盒不允许创建目录链接/Junction: ${err.code}`);
        return;
      }
      throw err;
    }
    assert.equal(lstatSync(junctionPath).isSymbolicLink(), true);

    await assert.rejects(storage.listDirectory("resources/sandbox-trap/escape-root"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.openDownloadStream("resources/sandbox-trap/escape-root/.env"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(
      storage.uploadStream("resources/sandbox-trap/escape-root", "pwn.txt", Readable.from([Buffer.from("x")])),
      { code: "UNSAFE_FILE_TYPE" },
    );
    await assert.rejects(storage.deleteItem("resources/sandbox-trap/escape-root/.env"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.deleteItem("resources/sandbox-trap/escape-root", { recursive: true }), {
      code: "UNSAFE_FILE_TYPE",
    });

    const scanSummary = await storage.rescan();
    assert.equal(scanSummary.fileCount, 0);
    assert.ok(scanSummary.unsafeEntryCount >= 1);

    await storage.deleteItem("resources/sandbox-trap", { recursive: true });
    assert.equal(existsSync(outsideEnvFile), true, ".env outside Storage MUST remain intact");
    assert.equal(readFileSync(outsideEnvFile, "utf8"), "OPENAI_API_KEY=sk-outside-secret\n");
    assert.equal(existsSync(outsideSqliteFile), true, "conversations.sqlite outside Storage MUST remain intact");
  });

  // Subtest 3c: Real file symlink pointing to .env and conversations.sqlite
  await t.test("3c. Real file symlinks to .env & SQLite are rejected without reading target", async (st) => {
    const symEnvPath = join(root, "storage", "resources", "sym-env.txt");
    const symDbPath = join(root, "storage", "resources", "sym-db.sqlite");
    try {
      symlinkSync(rootEnvFile, symEnvPath, "file");
      symlinkSync(sqliteFile, symDbPath, "file");
    } catch (err) {
      if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EACCES")) {
        st.skip(`当前 Windows 环境不允许非特权创建文件符号链接: ${err.code}`);
        return;
      }
      throw err;
    }
    await assert.rejects(storage.openDownloadStream("resources/sym-env.txt"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.openDownloadStream("resources/sym-db.sqlite"), { code: "UNSAFE_FILE_TYPE" });
    await assert.rejects(storage.statItem("resources/sym-env.txt"), { code: "UNSAFE_FILE_TYPE" });
    assert.equal(readFileSync(rootEnvFile, "utf8"), "OPENAI_API_KEY=sk-super-secret-env\n");
    assert.equal(existsSync(sqliteFile), true);
  });

  // Subtest 3d: Real POSIX FIFO special file & chmod 000 permission handling on Linux
  await t.test("3d. Real POSIX FIFO special file & unreadable subdirectory handling", { skip: process.platform === "win32" }, async () => {
    const fifoPath = join(root, "storage", "resources", "named-pipe.fifo");
    const mkfifoRes = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    assert.equal(mkfifoRes.status, 0, `mkfifo failed: ${mkfifoRes.stderr}`);
    try {
      const list = await storage.listDirectory("resources");
      const fifoItem = list.entries.find((e) => e.name === "named-pipe.fifo");
      assert.equal(fifoItem?.type, "unsafe");
      assert.equal(fifoItem?.unsafeReason, "special");
      await assert.rejects(storage.openDownloadStream("resources/named-pipe.fifo"), { code: "UNSAFE_FILE_TYPE" });
      await assert.rejects(storage.statItem("resources/named-pipe.fifo"), { code: "UNSAFE_FILE_TYPE" });
    } finally {
      rmSync(fifoPath, { force: true });
    }

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const { chmodSync } = await import("node:fs");
      await storage.createDirectory("resources/locked-sub");
      await storage.uploadStream("resources/locked-sub", "hidden.bin", Readable.from([Buffer.alloc(2048, 7)]));
      const lockedFull = join(root, "storage", "resources", "locked-sub");
      chmodSync(lockedFull, 0o000);
      try {
        await storage.updateSettings({ quotaEnabled: true, quotaBytes: 1500 });
        const scan = await storage.rescan();
        assert.equal(scan.complete, false, "Unreadable chmod 000 directory must mark scan incomplete");
        assert.equal(scan.scanStatus, "error");
        // Must NEVER allow quota-governed upload when scan is incomplete due to permission error!
        await assert.rejects(
          storage.uploadStream("resources", "bypass-attempt.bin", Readable.from([Buffer.alloc(100, 1)])),
          { code: "STORAGE_SCAN_FAILED" },
        );
      } finally {
        chmodSync(lockedFull, 0o700);
        await storage.updateSettings({ quotaEnabled: false });
      }
    }
  });
});

test("4. statfs bigint math, free vs available distinction, statfs failure, quotas, over-quota, serialized concurrent writes & mid-stream ENOSPC", async (t) => {
  const root = makeTempRoot("stardust-storage-quota-");
  t.after(() => safeCleanup(root));

  let statfsMode = "normal";
  let availableBlocks = 500n; // 500 * 4096 = 2,048,000 B available to non-root service user
  const statfsFn = async () => {
    if (statfsMode === "fail") {
      const err = new Error("statfs syscall unavailable");
      err.code = "ENOSYS";
      throw err;
    }
    if (statfsMode === "huge") {
      // > Number.MAX_SAFE_INTEGER (e.g. 16 PiB)
      return {
        bsize: 4096n,
        blocks: 4_503_599_627_370_496n,
        bfree: 2_000_000_000_000_000n,
        bavail: 1_800_000_000_000_000n,
      };
    }
    return {
      bsize: 4096n,
      blocks: 10_000n, // total = 40,960,000 B
      bfree: 2_000n,   // free  = 8,192,000 B (includes root-reserved blocks)
      bavail: availableBlocks, // available = availableBlocks * 4096 B
    };
  };

  const storage = new StorageService({ durableRuntimeRoot: root, statfsFn });
  await storage.initialize();

  // Verify default settings match documented defaults
  assert.deepEqual(storage.getSettings(), {
    quotaEnabled: DEFAULT_QUOTA_ENABLED,
    quotaBytes: DEFAULT_QUOTA_BYTES,
    minFreeDiskBytes: DEFAULT_MIN_FREE_DISK_BYTES,
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  });

  // Set small deterministic limits for testing: minFree = 1,000,000 B, maxFile = 8,000 B, quota = 10,000 B
  await storage.updateSettings({
    quotaEnabled: true,
    quotaBytes: 10_000,
    minFreeDiskBytes: 1_000_000,
    maxFileBytes: 8_000,
  });

  let overview = await storage.getOverview();
  assert.equal(overview.filesystem.status, "ok");
  assert.equal(overview.filesystem.totalBytes, 40_960_000);
  assert.equal(overview.filesystem.freeBytes, 8_192_000);
  assert.equal(overview.filesystem.availableBytes, 2_048_000);
  assert.equal(overview.filesystem.usedBytes, 40_960_000 - 8_192_000);
  // Effective writable uses availableBytes (2,048,000 - 1,000,000 = 1,048,000), clamped by quota (10,000) -> 10,000
  assert.equal(overview.quota.diskWritableBytes, 1_048_000);
  assert.equal(overview.quota.effectiveWritableBytes, 10_000);

  // BigInt huge volume serialization test
  statfsMode = "huge";
  const hugeFs = await storage.queryFilesystemCapacity();
  assert.equal(hugeFs.status, "ok");
  assert.equal(hugeFs.exactSafeInteger, false);
  assert.equal(hugeFs.totalBytesBigInt, (4_503_599_627_370_496n * 4096n).toString());

  // statfs failure reports null ("未知"), never 0 B
  statfsMode = "fail";
  const failedOverview = await storage.getOverview();
  assert.equal(failedOverview.filesystem.status, "unavailable");
  assert.equal(failedOverview.filesystem.totalBytes, null);
  assert.equal(failedOverview.filesystem.availableBytes, null);
  assert.equal(failedOverview.filesystem.diagnostic?.code, "ENOSYS");
  statfsMode = "normal";

  // Reject single file exceeding maxFileBytes (even if Content-Length is omitted!)
  await assert.rejects(
    storage.uploadStream("resources", "too-big.bin", Readable.from([Buffer.alloc(8_001, 1)])),
    { code: "FILE_TOO_LARGE" },
  );

  // Concurrent uploads serialized: two 6,000 B uploads racing against a 10,000 B quota -> only 1 succeeds!
  const [r1, r2] = await Promise.allSettled([
    storage.uploadStream("resources", "race-a.bin", Readable.from([Buffer.alloc(3_000, 65), Buffer.alloc(3_000, 65)])),
    storage.uploadStream("resources", "race-b.bin", Readable.from([Buffer.alloc(3_000, 66), Buffer.alloc(3_000, 66)])),
  ]);
  const succeeded = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(succeeded.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "STORAGE_QUOTA_EXCEEDED");

  overview = await storage.getOverview();
  assert.equal(overview.usage.totalBytes, 6_000);

  // Lower quota below current usage (6,000 B -> quota 4,000 B):
  // - No files deleted
  // - overQuota = true
  // - New uploads blocked
  // - Download, rename, move, and delete STILL allowed!
  await storage.updateSettings({ quotaBytes: 4_000 });
  overview = await storage.getOverview();
  assert.equal(overview.quota.overQuota, true);
  assert.equal(overview.quota.effectiveWritableBytes, 0);

  const survivorName = (await storage.listDirectory("resources")).entries[0].name;
  await assert.rejects(
    storage.uploadStream("resources", "tiny.bin", Readable.from([Buffer.from("x")])),
    { code: "STORAGE_QUOTA_EXCEEDED" },
  );

  // Download allowed while over quota
  const dlOver = await storage.openDownloadStream(`resources/${survivorName}`);
  assert.equal((await readAllBytes(dlOver.stream)).length, 6_000);

  // Rename & move allowed while over quota
  const renamedOver = await storage.renameItem(`resources/${survivorName}`, "kept-over-quota.bin");
  const movedOver = await storage.moveItem(renamedOver.path, "attachments");
  assert.equal(movedOver.path, "attachments/kept-over-quota.bin");

  // Mid-stream disk space drop below minFreeDiskBytes during overwrite preserves original file!
  await storage.updateSettings({ quotaEnabled: false }); // Even with quota disabled, minFreeDiskBytes & maxFileBytes apply!
  let chunkIdx = 0;
  async function* spaceDroppingStream() {
    yield Buffer.from("FIRST_HALF_");
    chunkIdx++;
    availableBlocks = 100n; // 409,600 B < minFreeDiskBytes (1,000,000 B)!
    yield Buffer.from("SECOND_HALF_");
  }
  await assert.rejects(
    storage.uploadStream("attachments", "kept-over-quota.bin", spaceDroppingStream(), { overwrite: true }),
    { code: "DISK_SPACE_INSUFFICIENT" },
  );
  assert.equal(chunkIdx, 1);
  // Original 6,000 B file must still be completely intact!
  const checkAfterEnospc = await storage.openDownloadStream("attachments/kept-over-quota.bin");
  assert.equal((await readAllBytes(checkAfterEnospc.stream)).length, 6_000);

  // Delete allowed
  await storage.deleteItem("attachments/kept-over-quota.bin");
  availableBlocks = 500n;
  overview = await storage.getOverview();
  assert.equal(overview.usage.totalBytes, 0);
});

test("5. Starcore Host permissions, declaration != grant, anti-spoofing, write != delete, disable revocation, independent Sandbox grants & same-name directory non-inheritance", async (t) => {
  let capturedHost = null;
  const customStarcore = {
    manifest: {
      id: "media-star",
      name: "媒体测试星核",
      version: "1.0.0",
      description: "测试 Storage Host 权限边界",
      fields: [],
      services: [{ service: "storage", permissions: ["storage_access"] }],
      storage: [
        { directory: "memes", operations: ["list", "read", "write", "delete"] },
        { directory: "resources", operations: ["list", "read"] },
      ],
    },
    bindings: {
      createInstance(ctx) {
        capturedHost = ctx.services.storage;
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
        };
      },
    },
  };

  const { extensions, storage, api } = await createIsolatedServer(t, {
    packages: [webChatExtension, customStarcore],
  });

  await extensions.install("media-star");
  await extensions.enable("media-star");
  assert.ok(capturedHost, "host.storage should be injected by ExtensionManager");

  // 5.1 Declaration != Grant: even though media-star declared memes & resources, all calls fail before user grant!
  await assert.rejects(capturedHost.list("memes"), { code: "STORAGE_PERMISSION_DENIED" });
  await assert.rejects(
    capturedHost.writeStream("memes/a.txt", Readable.from([Buffer.from("hi")])),
    { code: "STORAGE_PERMISSION_DENIED" },
  );

  // 5.2 Cannot access Storage root "" or spoof owner identity
  await assert.rejects(capturedHost.list(""), { code: "INVALID_STORAGE_PATH" });
  await assert.rejects(
    capturedHost.list("memes", { starcoreId: "web-chat" }),
    { code: "STORAGE_PERMISSION_DENIED" },
  );

  // 5.3 Grant read-only on resources -> can read/list, CANNOT write!
  let putRes = await api("/api/v1/storage/permissions/media-star", {
    method: "PUT",
    body: {
      starcorePermissions: {
        resources: { read: true, write: false, delete: false },
      },
      sandboxDirectories: ["attachments"],
    },
  });
  assert.equal(putRes.status, 200);

  await storage.uploadStream("resources", "guide.txt", Readable.from([Buffer.from("hello-starcore")]));
  const listRes = await capturedHost.list("resources");
  assert.equal(listRes.entries.length, 1);
  assert.equal((await readAllBytes(await capturedHost.readStream("resources/guide.txt"))).toString("utf8"), "hello-starcore");
  await assert.rejects(
    capturedHost.writeStream("resources/blocked.txt", Readable.from([Buffer.from("no")])),
    { code: "STORAGE_PERMISSION_DENIED" },
  );

  // 5.4 Grant write WITHOUT delete on memes -> can mkdir, writeStream (new), rename, CANNOT remove or overwrite!
  await storage.updateStarcorePermissions("media-star", {
    starcorePermissions: {
      memes: { read: true, write: true, delete: false },
    },
    sandboxDirectories: ["attachments", "resources"],
  });

  await capturedHost.mkdir("memes/pack-1");
  await capturedHost.writeStream("memes/pack-1/smile.png", Readable.from([Buffer.from("PNG_DATA")]));
  await capturedHost.rename("memes/pack-1/smile.png", "happy.png");

  // Write does NOT imply delete or overwrite!
  await assert.rejects(capturedHost.remove("memes/pack-1/happy.png"), { code: "STORAGE_PERMISSION_DENIED" });
  await assert.rejects(
    capturedHost.writeStream("memes/pack-1/happy.png", Readable.from([Buffer.from("OVERWRITE")]), { overwrite: true }),
    { code: "STORAGE_PERMISSION_DENIED" },
  );

  // 5.5 Sandbox grants are independent from Starcore Host permissions
  const mountPlan = await storage.resolveSandboxMountPlan("media-star");
  assert.equal(mountPlan.implementedRuntime, false);
  assert.deepEqual(mountPlan.configuredDirectories, ["attachments", "resources"]);
  assert.ok(!mountPlan.configuredDirectories.includes("memes"));

  // 5.6 Custom directory defaults to ungranted, and deleted directory's grant NEVER transfers to new same-named directory!
  await storage.createDirectory("custom-dataset");
  await assert.rejects(capturedHost.list("custom-dataset"), { code: "STORAGE_PERMISSION_DENIED" });

  // Grant both Starcore R/W and Sandbox readonly to custom-dataset
  await storage.updateStarcorePermissions("media-star", {
    starcorePermissions: {
      memes: { read: true, write: true, delete: true },
      "custom-dataset": { read: true, write: true, delete: false },
    },
    sandboxDirectories: ["custom-dataset", "resources"],
  });
  assert.equal((await capturedHost.list("custom-dataset")).total, 0);
  assert.ok((await storage.resolveSandboxMountPlan("media-star")).configuredDirectories.includes("custom-dataset"));

  // Delete custom-dataset and recreate a brand-new directory with the EXACT SAME NAME "custom-dataset"
  await storage.deleteItem("custom-dataset");
  await storage.createDirectory("custom-dataset");

  // Old grants MUST NOT transfer to the new "custom-dataset"!
  await assert.rejects(capturedHost.list("custom-dataset"), { code: "STORAGE_PERMISSION_DENIED" });
  const planAfterRecreate = await storage.resolveSandboxMountPlan("media-star");
  assert.ok(
    !planAfterRecreate.configuredDirectories.includes("custom-dataset"),
    "Recreated same-name directory must NOT inherit old Sandbox grant",
  );

  // 5.7 Disabling starcore immediately revokes capturedHost while keeping saved files intact
  const oldCapturedHost = capturedHost;
  await extensions.disable("media-star");
  await assert.rejects(oldCapturedHost.list("memes"), { code: "STARCORE_GENERATION_INVALID" });
  // Saved file in memes still exists
  assert.equal((await storage.statItem("memes/pack-1/happy.png")).size, 8);

  // Re-enabling gives a new host lease, while oldCapturedHost stays permanently dead, and revoking permission blocks new host too
  await extensions.enable("media-star");
  await assert.rejects(oldCapturedHost.list("memes"), { code: "STARCORE_GENERATION_INVALID" });
  assert.equal((await capturedHost.stat("memes/pack-1/happy.png")).size, 8);

  await storage.updateStarcorePermissions("media-star", { starcorePermissions: {} });
  await assert.rejects(capturedHost.list("memes"), { code: "STORAGE_PERMISSION_DENIED" });
});

test("6. HTTP API security: anonymous download blocked, single-use download ticket, static isolation, Storage unavailability isolation & deployment version switch", async (t) => {
  const { root, origin, api, storage, conversations } = await createIsolatedServer(t, { withConversations: true });

  // Upload an HTML/SVG script payload and verify it cannot execute same-origin and cannot be downloaded anonymously
  const xssHtml = Buffer.from("<!doctype html><script>window.__pwned = true;</script>");
  const upRes = await api("/api/v1/storage/upload?dir=resources&name=%E6%B5%8B%E8%AF%95%E9%A1%B5%E9%9D%A2.html&overwrite=0", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    rawBody: xssHtml,
  });
  assert.equal(upRes.status, 201);

  // Not exposed as Web static asset
  const staticProbe = await fetch(`${origin}/storage/resources/%E6%B5%8B%E8%AF%95%E9%A1%B5%E9%9D%A2.html`);
  assert.equal(staticProbe.status, 404);

  // Anonymous GET without control token or ticket is rejected (no permanent public download URLs!)
  const anonDl = await fetch(`${origin}/api/v1/storage/download?path=${encodeURIComponent("resources/测试页面.html")}`);
  assert.equal(anonDl.status, 403);

  // Cross-origin POST with forged Origin is rejected
  const csrfRes = await api("/api/v1/storage/mkdir", {
    method: "POST",
    originHeader: "https://evil.example",
    body: { path: "resources/csrf" },
  });
  assert.equal(csrfRes.status, 403);

  // Issue single-use download ticket -> 1st download succeeds with attachment + nosniff + sandbox CSP, 2nd reuse fails!
  const ticketRes = await api("/api/v1/storage/download-ticket", {
    method: "POST",
    body: { path: "resources/测试页面.html" },
  });
  assert.equal(ticketRes.status, 200);
  const { ticket } = await ticketRes.json();

  const validDl = await fetch(
    `${origin}/api/v1/storage/download?path=${encodeURIComponent("resources/测试页面.html")}&ticket=${encodeURIComponent(ticket)}`,
  );
  assert.equal(validDl.status, 200);
  assert.equal(validDl.headers.get("content-type"), "application/octet-stream");
  assert.equal(validDl.headers.get("x-content-type-options"), "nosniff");
  assert.match(validDl.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.match(validDl.headers.get("content-disposition") ?? "", /filename\*=UTF-8''%E6%B5%8B%E8%AF%95%E9%A1%B5%E9%9D%A2\.html/);
  assert.deepEqual(Buffer.from(await validDl.arrayBuffer()), xssHtml);

  // Reusing the single-use ticket is rejected!
  const replayDl = await fetch(
    `${origin}/api/v1/storage/download?path=${encodeURIComponent("resources/测试页面.html")}&ticket=${encodeURIComponent(ticket)}`,
  );
  assert.equal(replayDl.status, 403);

  // Backup limit compatibility calculation check (> 2 GiB warning & > 8 GiB exceeds_limit)
  assert.equal(LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES, 2 * 1024 ** 3);
  assert.equal(LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES, 8 * 1024 ** 3);

  // Simulated release version switch: v1 and v2 release directories stay clean while shared/storage persists
  const deployRoot = makeTempRoot("stardust-storage-deploy-");
  t.after(() => safeCleanup(deployRoot));
  const sharedRoot = join(deployRoot, "shared");
  const releaseV1 = join(deployRoot, "releases", "v1");
  const releaseV2 = join(deployRoot, "releases", "v2");
  mkdirSync(sharedRoot, { recursive: true });
  mkdirSync(releaseV1, { recursive: true });
  mkdirSync(releaseV2, { recursive: true });

  const sV1 = new StorageService({ durableRuntimeRoot: sharedRoot, appRoot: releaseV1 });
  await sV1.initialize();
  await sV1.uploadStream("outputs", "artifact-v1.txt", Readable.from([Buffer.from("persisted-across-upgrade")]));

  const sV2 = new StorageService({ durableRuntimeRoot: sharedRoot, appRoot: releaseV2 });
  await sV2.initialize();
  const persisted = await sV2.openDownloadStream("outputs/artifact-v1.txt");
  assert.equal((await readAllBytes(persisted.stream)).toString("utf8"), "persisted-across-upgrade");
  assert.equal(existsSync(join(releaseV1, "storage")), false);
  assert.equal(existsSync(join(releaseV2, "storage")), false);

  // Storage initialization failure does NOT break ordinary Web chat, Context, Memory, or Lifecycle
  const brokenRoot = makeTempRoot("stardust-storage-broken-");
  t.after(() => safeCleanup(brokenRoot));
  writeFileSync(join(brokenRoot, "storage"), "not-a-directory"); // Corrupt storage path with regular file
  const brokenStorage = new StorageService({ durableRuntimeRoot: brokenRoot });
  await assert.rejects(brokenStorage.initialize(), { code: "STORAGE_UNAVAILABLE" });
  // Conversations in the main server remain completely functional
  const conv = conversations.create("独立会话不受影响");
  assert.equal(conv.title, "独立会话不受影响");
});

test("7. Scan cache cancellation preserves last valid snapshot & archive.py backup/extract round-trip includes storage/ and storage.json", async (t) => {
  const root = makeTempRoot("stardust-storage-backup-");
  t.after(() => safeCleanup(root));

  const starcoreStub = [{ id: "web-chat", name: "Web 对话", installed: true, enabled: true, declaredStorage: [] }];
  const storage = new StorageService({
    durableRuntimeRoot: root,
    listStarcores: () => starcoreStub,
    isStarcoreActive: () => true,
  });
  await storage.initialize();
  await storage.uploadStream("resources", "doc-a.txt", Readable.from([Buffer.from("alpha-12345")]));
  await storage.updateStarcorePermissions("web-chat", {
    starcorePermissions: { resources: { read: true, write: false, delete: false } },
    sandboxDirectories: ["resources"],
  });

  const validSummary = await storage.rescan();
  assert.equal(validSummary.complete, true);
  assert.equal(validSummary.totalBytes, 11);

  // Aborting a scan preserves the previous valid usage total while marking incomplete/stale
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(storage.rescan(alreadyAborted.signal), { code: "STORAGE_SCAN_FAILED" });
  const afterCancel = await storage.getUsageSummary();
  assert.equal(afterCancel.totalBytes, 11, "Previous valid totalBytes snapshot is preserved on scan cancellation");
  assert.equal(afterCancel.complete, false);
  assert.equal(afterCancel.scanStatus, "stale");

  // Manual rescan restores complete idle state
  const restoredScan = await storage.rescan();
  assert.equal(restoredScan.complete, true);
  assert.equal(restoredScan.scanStatus, "idle");

  await t.test("7b. scripts/lifecycle/archive.py round-trip & symmetric ARCHIVE_LIMIT enforcement", async (st) => {
    const pyCmd = ["python3", "python"].find((bin) => {
      const check = spawnSync(bin, ["--version"], { stdio: "ignore" });
      return check.status === 0;
    });
    if (!pyCmd) {
      if (process.platform === "linux") {
        assert.fail("Linux 测试环境必须具备 python3 以验证 archive.py");
      }
      st.skip("当前非 Linux 环境未安装 Python，跳过 archive.py 归档解压往返测试");
      return;
    }

    const archiveScript = join(process.cwd(), "scripts", "lifecycle", "archive.py");
    const workDir = makeTempRoot("stardust-backup-tar-");
    const tarGzPath = join(workDir, "backup.tar.gz");
    const metaPath = join(workDir, "backup.json");
    const extractedDir = makeTempRoot("stardust-backup-restored-");
    st.after(() => {
      safeCleanup(workDir);
      safeCleanup(extractedDir);
    });

    writeFileSync(
      metaPath,
      JSON.stringify({
        format: 2,
        version: "a".repeat(40),
        dataFormat: 2,
        sequence: 1,
        createdAt: new Date().toISOString(),
      }),
    );

    const backupRun = spawnSync(pyCmd, ["-I", archiveScript, "backup", tarGzPath, root, metaPath], { encoding: "utf8" });
    assert.equal(backupRun.status, 0, `archive.py backup failed: ${backupRun.stderr}`);

    const extractRun = spawnSync(pyCmd, ["-I", archiveScript, "extract", tarGzPath, extractedDir, "backup"], {
      encoding: "utf8",
    });
    assert.equal(extractRun.status, 0, `archive.py extract failed: ${extractRun.stderr}`);

    const restoredStorage = new StorageService({
      durableRuntimeRoot: join(extractedDir, "shared"),
      listStarcores: () => starcoreStub,
      isStarcoreActive: () => true,
    });
    await restoredStorage.initialize();
    const dl = await restoredStorage.openDownloadStream("resources/doc-a.txt");
    assert.equal((await readAllBytes(dl.stream)).toString("utf8"), "alpha-12345");
    const perms = await restoredStorage.getPermissionsOverview();
    assert.equal(perms.starcores[0].directories.find((d) => d.directory === "resources")?.read, true);
    assert.deepEqual(perms.starcores[0].sandboxPlan.configuredDirectories, ["resources"]);

    // Verify archive.py backup NEVER creates an unrestorable archive when uncompressed bytes > LIMIT (even if highly compressible < COMPRESSED_LIMIT) or entries > COUNT
    const overUncompressedTar = join(workDir, "over-uncompressed.tar.gz");
    const limitScript = [
      "import runpy, sys",
      "mod = runpy.run_path(sys.argv[1])",
      "mod['backup'].__globals__['LIMIT'] = 5",
      "mod['backup'](sys.argv[2], sys.argv[3], sys.argv[4])",
    ].join("; ");
    const overLimitRun = spawnSync(pyCmd, ["-I", "-c", limitScript, archiveScript, overUncompressedTar, root, metaPath], {
      encoding: "utf8",
    });
    assert.notEqual(overLimitRun.status, 0);
    assert.match(overLimitRun.stderr, /ARCHIVE_LIMIT/);
    assert.equal(existsSync(overUncompressedTar), false, "Failed backup must clean up partial archive");

    const overCountTar = join(workDir, "over-count.tar.gz");
    const countScript = [
      "import runpy, sys",
      "mod = runpy.run_path(sys.argv[1])",
      "mod['backup'].__globals__['COUNT'] = 3",
      "mod['backup'](sys.argv[2], sys.argv[3], sys.argv[4])",
    ].join("; ");
    const overCountRun = spawnSync(pyCmd, ["-I", "-c", countScript, archiveScript, overCountTar, root, metaPath], {
      encoding: "utf8",
    });
    assert.notEqual(overCountRun.status, 0);
    assert.match(overCountRun.stderr, /ARCHIVE_LIMIT/);
    assert.equal(existsSync(overCountTar), false);
  });
});

test("8. Incomplete directory scan (entry limit / depth limit) fails closed when quota is enabled and never lets underestimated usage bypass quota", async (t) => {
  const root = makeTempRoot("stardust-storage-scan-bounds-");
  t.after(() => safeCleanup(root));

  // 8.1 Depth limit exceeded: deep file puts real usage over quota, shallow scan sees 0 B -> MUST block write!
  const deepStorage = new StorageService({
    durableRuntimeRoot: root,
    maxScanDepth: 2,
  });
  await deepStorage.initialize();
  await deepStorage.createDirectory("resources/level2/level3");
  // Place 900 B at depth 3 (beyond maxScanDepth = 2) while setting quota = 500 B
  await deepStorage.uploadStream("resources/level2/level3", "deep.bin", Readable.from([Buffer.alloc(900, 1)]));
  await deepStorage.updateSettings({ quotaEnabled: true, quotaBytes: 500 });

  const depthSummary = await deepStorage.rescan();
  assert.equal(depthSummary.complete, false);
  assert.equal(depthSummary.scanStatus, "error");
  assert.equal(depthSummary.lastScanError?.code, "SCAN_DEPTH_LIMIT_EXCEEDED");

  const depthOverview = await deepStorage.getOverview();
  assert.equal(depthOverview.quota.quotaRemainingBytes, null, "Must not report false positive remaining quota");
  assert.equal(depthOverview.quota.effectiveWritableBytes, null);

  await assert.rejects(
    deepStorage.uploadStream("resources", "sneak.bin", Readable.from([Buffer.alloc(100, 2)])),
    { code: "STORAGE_SCAN_FAILED" },
  );
  await assert.rejects(deepStorage.createDirectory("resources/new-sub"), { code: "STORAGE_SCAN_FAILED" });

  // 8.2 Entry limit exceeded -> also fails closed when quota is enabled!
  const entryRoot = makeTempRoot("stardust-storage-entry-bounds-");
  t.after(() => safeCleanup(entryRoot));
  const boundedStorage = new StorageService({
    durableRuntimeRoot: entryRoot,
    maxScanEntries: 6, // 4 default dirs + 2 files = 6, 3rd file triggers limit!
  });
  await boundedStorage.initialize();
  for (let i = 0; i < 4; i++) {
    await boundedStorage.uploadStream("resources", `f-${i}.bin`, Readable.from([Buffer.alloc(300, i)]));
  }
  await boundedStorage.updateSettings({ quotaEnabled: true, quotaBytes: 1_000 });
  const entrySummary = await boundedStorage.rescan();
  assert.equal(entrySummary.complete, false);
  assert.equal(entrySummary.lastScanError?.code, "SCAN_ENTRY_LIMIT_EXCEEDED");
  await assert.rejects(
    boundedStorage.uploadStream("resources", "extra.bin", Readable.from([Buffer.alloc(50, 9)])),
    { code: "STORAGE_SCAN_FAILED" },
  );

  // If even the partial lower-bound scan ALREADY exceeds quotaBytes, report STORAGE_QUOTA_EXCEEDED directly
  await boundedStorage.updateSettings({ quotaEnabled: true, quotaBytes: 100 });
  await assert.rejects(
    boundedStorage.uploadStream("resources", "extra2.bin", Readable.from([Buffer.alloc(10, 9)])),
    { code: "STORAGE_QUOTA_EXCEEDED" },
  );
});

test("9. Backup restore directory dev/ino/birthtimeMs change suspends custom directory grants without silent inheritance or silent loss", async (t) => {
  const sourceRoot = makeTempRoot("stardust-storage-restore-src-");
  const restoredRoot = makeTempRoot("stardust-storage-restore-dst-");
  t.after(() => {
    safeCleanup(sourceRoot);
    safeCleanup(restoredRoot);
  });

  let hostRef = null;
  const starcorePkg = {
    manifest: {
      id: "vault-star",
      name: "归档星核",
      version: "1.0.0",
      description: "测试备份恢复后的自定义目录授权挂起与重确认",
      fields: [],
      services: [{ service: "storage", permissions: ["storage_access"] }],
      storage: [{ directory: "resources", operations: ["list", "read"] }],
    },
    bindings: {
      createInstance(ctx) {
        hostRef = ctx.services.storage;
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
        };
      },
    },
  };

  // Phase 1: Create custom root directory, upload file, and grant Starcore + Sandbox permissions
  const srcLogs = new LogService(100, () => {});
  const srcExt = new ExtensionManager(sourceRoot, { chat: async () => "ok" }, [webChatExtension, starcorePkg], srcLogs);
  const srcStorage = new StorageService({
    durableRuntimeRoot: sourceRoot,
    logs: srcLogs,
    isStarcoreActive: (id) => srcExt.isStarcoreStorageActive(id),
    listStarcores: () => srcExt.starcoreStorageDescriptors(),
  });
  srcExt.setStorageHost((id, getSig) => srcStorage.createStarcoreHost(id, getSig));
  await srcExt.install("vault-star");
  await srcExt.enable("vault-star");

  await srcStorage.createDirectory("custom-vault");
  await srcStorage.uploadStream("custom-vault", "secret.txt", Readable.from([Buffer.from("restored-payload")]));
  await srcStorage.updateStarcorePermissions("vault-star", {
    starcorePermissions: {
      resources: { read: true, write: false, delete: false },
      "custom-vault": { read: true, write: true, delete: false },
    },
    sandboxDirectories: ["resources", "custom-vault"],
  });
  assert.equal((await hostRef.list("custom-vault")).total, 1);
  await srcExt.shutdown();

  // Phase 2: Simulate backup extraction into restoredRoot (freshly mkdir'd directories with new ino & birthtimeMs!)
  await new Promise((r) => setTimeout(r, 15));
  mkdirSync(join(restoredRoot, "data"), { recursive: true });
  writeFileSync(join(restoredRoot, "data", "extensions.json"), readFileSync(join(sourceRoot, "data", "extensions.json")));
  writeFileSync(join(restoredRoot, "data", "storage.json"), readFileSync(join(sourceRoot, "data", "storage.json")));
  mkdirSync(join(restoredRoot, "storage", "custom-vault"), { recursive: true });
  writeFileSync(
    join(restoredRoot, "storage", "custom-vault", "secret.txt"),
    readFileSync(join(sourceRoot, "storage", "custom-vault", "secret.txt")),
  );

  // Boot restored instance
  let restoredHost = null;
  const restoredPkg = {
    ...starcorePkg,
    bindings: {
      createInstance(ctx) {
        restoredHost = ctx.services.storage;
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
        };
      },
    },
  };
  const dstLogs = new LogService(100, () => {});
  const dstExt = new ExtensionManager(restoredRoot, { chat: async () => "ok" }, [webChatExtension, restoredPkg], dstLogs);
  const dstStorage = new StorageService({
    durableRuntimeRoot: restoredRoot,
    logs: dstLogs,
    isStarcoreActive: (id) => dstExt.isStarcoreStorageActive(id),
    listStarcores: () => dstExt.starcoreStorageDescriptors(),
  });
  dstExt.setStorageHost((id, getSig) => dstStorage.createStarcoreHost(id, getSig));
  t.after(async () => {
    await dstExt.shutdown();
  });
  await dstExt.restore();
  await dstStorage.initialize();

  // 1) Protected default directory ("resources") stays valid, while custom-vault MUST NOT silently inherit runtime access!
  await restoredHost.list("resources");
  await assert.rejects(restoredHost.list("custom-vault"), { code: "STORAGE_PERMISSION_DENIED" });

  // 2) Sandbox mount plan excludes suspended custom-vault from active configuredDirectories while surfacing invalidReason
  const sbPlan = await dstStorage.resolveSandboxMountPlan("vault-star");
  assert.deepEqual(sbPlan.configuredDirectories, ["resources"]);
  const vaultMount = sbPlan.mounts.find((m) => m.directory === "custom-vault");
  assert.equal(vaultMount?.valid, false);
  assert.match(vaultMount?.invalidReason ?? "", /挂起/);

  // 3) Zero silent loss: Overview reports suspendedGrantsCount = 1, logs contain DIRECTORY_IDENTITY_CHANGED,
  //    and Permissions API exposes the exact pre-restore grant in suspendedGrant!
  const overview = await dstStorage.getOverview();
  assert.equal(overview.suspendedGrantsCount, 1);
  const logItems = dstLogs.read().entries;
  assert.ok(logItems.some((item) => item.details?.code === "DIRECTORY_IDENTITY_CHANGED"));

  const perms = await dstStorage.getPermissionsOverview();
  const vaultStarView = perms.starcores.find((s) => s.starcoreId === "vault-star");
  const customDirPerm = vaultStarView.directories.find((d) => d.directory === "custom-vault");
  assert.equal(customDirPerm.read, false);
  assert.equal(customDirPerm.write, false);
  assert.equal(customDirPerm.sandboxReadonly, false);
  assert.deepEqual(customDirPerm.suspendedGrant, {
    reason: "identity_changed",
    read: true,
    write: true,
    delete: false,
    sandboxReadonly: true,
  });

  // 4) Admin re-confirms & saves -> suspended state clears and runtime access resumes cleanly
  await dstStorage.updateStarcorePermissions("vault-star", {
    starcorePermissions: {
      resources: { read: true, write: false, delete: false },
      "custom-vault": { read: true, write: true, delete: false },
    },
    sandboxDirectories: ["resources", "custom-vault"],
  });
  assert.equal((await dstStorage.getOverview()).suspendedGrantsCount, 0);
  assert.equal((await restoredHost.list("custom-vault")).total, 1);
  assert.deepEqual((await dstStorage.resolveSandboxMountPlan("vault-star")).configuredDirectories, [
    "resources",
    "custom-vault",
  ]);
});

test("10. ExtensionManager & StorageService release AbortSignal / AbortController references on starcore reload, disable, uninstall & shutdown", () => {
  const root = makeTempRoot("stardust-signal-gc-");
  try {
    const script = `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { Readable } from "node:stream";
      import { ExtensionManager } from "./apps/server/dist/extension-manager.js";
      import { StorageService } from "./apps/server/dist/storage-service.js";
      import { skillContractHash } from "./apps/server/dist/skill-flow.js";

      const root = process.argv[1];
      const skillContent = "# Demo Skill\\nSafe instructions.";
      const contentHash = createHash("sha256").update(skillContent).digest("hex");
      const rawSkill = {
        id: "gc-star:demo-skill",
        owner: "gc-star",
        name: "Demo Skill",
        description: "GC verification skill",
        version: "1.0.0",
        channels: ["web"],
        keywords: ["demo"],
        defaultEnabled: true,
        requiredCapabilities: [],
        contentHash,
      };
      const binding = {
        id: rawSkill.id,
        owner: "gc-star",
        contentHash,
        contractHash: skillContractHash(rawSkill),
        load: async () => skillContent,
      };

      const instanceRefs = [];
      const signalRefs = [];

      const pkg = {
        manifest: {
          id: "gc-star",
          name: "GC 测试星核",
          version: "1.0.0",
          description: "验证信号释放",
          fields: [{ key: "endpoint", env: "GC_STAR_ENDPOINT", label: "Endpoint", sensitive: false, required: false }],
          services: [{ service: "storage", permissions: ["storage_access"] }],
          capabilities: {
            channel: { channelId: "gc-star", name: "GC 测试星核", description: "" },
            tools: [{
              name: "gc_ping",
              description: "Ping",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            }],
            skills: [rawSkill],
          },
          storage: [{ directory: "resources", operations: ["list", "read", "write"] }],
        },
        bindings: {
          tools: [{
            name: "gc_ping",
            validate: (v) => (v && typeof v === "object" ? {} : null),
            prepare: () => ({ approval: { operation: "ping", targetDescription: "gc", risk: "none" } }),
            execute: async () => ({ status: "completed", message: "pong" }),
          }],
          createInstance(ctx) {
            const inst = {
              hostStorage: ctx.services.storage,
              start() { ctx.setRuntimeState("running"); },
              stop() {},
            };
            instanceRefs.push(new WeakRef(inst));
            return inst;
          },
        },
      };

      const ext = new ExtensionManager(root, { chat: async () => "ok" }, [pkg], undefined, [binding]);
      const storage = new StorageService({
        durableRuntimeRoot: root,
        isStarcoreActive: (id) => ext.isStarcoreStorageActive(id),
        listStarcores: () => ext.starcoreStorageDescriptors(),
      });
      ext.setStorageHost((id, getSig) => storage.createStarcoreHost(id, getSig));

      await ext.install("gc-star");
      await ext.enable("gc-star");
      await ext.setToolEnabled("gc-star", "gc_ping", true);
      await storage.updateStarcorePermissions("gc-star", {
        starcorePermissions: { resources: { read: true, write: true, delete: false } },
      });

      // 1) Active signal liveness across GC (Node 26 regression check), isolated in helper frames so V8 top-level async frame registers do not pin locals
      async function phaseOne() {
        let abortedFired = false;
        const tSig = ext.toolSignal("gc_ping");
        const cSig = ext.channelSignal("gc-star");
        const sSig = ext.skillSnapshot("web")[0].signal;
        assert.ok(tSig && cSig && sSig);
        tSig.addEventListener("abort", () => { abortedFired = true; }, { once: true });
        signalRefs.push(new WeakRef(tSig), new WeakRef(cSig), new WeakRef(sSig));

        // Repeated readStream with a long-lived caller AbortController must remove its abort listener on stream close
        const longLived = new AbortController();
        await storage.uploadStream("resources", "probe.txt", Readable.from([Buffer.from("abc")]));
        for (let i = 0; i < 20; i++) {
          const { stream } = await storage.openDownloadStream("resources/probe.txt", { signal: longLived.signal });
          for await (const _ of stream) {}
        }

        global.gc();
        await ext.saveConfig("gc-star", { endpoint: "https://example.invalid" }); // triggers stop + relaunch!
        assert.equal(abortedFired, true, "Composite toolSignal must fire abort on reload even after GC");
      }
      await phaseOne();

      // Acquire signals on the relaunched instance, then disable -> uninstall -> shutdown
      function phaseTwo() {
        const tSig2 = ext.toolSignal("gc_ping");
        const cSig2 = ext.channelSignal("gc-star");
        signalRefs.push(new WeakRef(tSig2), new WeakRef(cSig2));
      }
      phaseTwo();

      await ext.disable("gc-star");
      await ext.uninstall("gc-star", true);
      await ext.shutdown();

      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setImmediate(r));
        global.gc();
      }

      for (const ref of instanceRefs) {
        assert.equal(ref.deref(), undefined, "Stopped/uninstalled Starcore instance must be garbage-collected");
      }
      for (const ref of signalRefs) {
        assert.equal(ref.deref(), undefined, "Retired composite AbortSignals must be garbage-collected");
      }
    `;

    const run = spawnSync(
      process.execPath,
      ["--expose-gc", "--experimental-sqlite", "--input-type=module", "-e", script, root],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    assert.equal(run.status, 0, `GC verification child failed:\\nSTDOUT: ${run.stdout}\\nSTDERR: ${run.stderr}`);
  } finally {
    safeCleanup(root);
  }
});

test("11. Cross-directory move of files & directories enforces source (read + delete) and target (write) permissions", async (t) => {
  let hostRef = null;
  const moveStarcore = {
    manifest: {
      id: "mover-star",
      name: "跨目录移动测试星核",
      version: "1.0.0",
      description: "验证跨目录移动源与目标权限",
      fields: [],
      services: [{ service: "storage", permissions: ["storage_access"] }],
      storage: [
        { directory: "attachments", operations: ["list", "read", "write", "delete"] },
        { directory: "resources", operations: ["list", "read", "write", "delete"] },
      ],
    },
    bindings: {
      createInstance(ctx) {
        hostRef = ctx.services.storage;
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
        };
      },
    },
  };

  const { extensions, storage } = await createIsolatedServer(t, {
    packages: [webChatExtension, moveStarcore],
  });
  await extensions.install("mover-star");
  await extensions.enable("mover-star");

  await storage.uploadStream("attachments", "doc.pdf", Readable.from([Buffer.from("PDF_BYTES")]));
  await storage.createDirectory("attachments/batch/sub");
  await storage.uploadStream("attachments/batch/sub", "item.txt", Readable.from([Buffer.from("ITEM")]));

  // 12.1 Source has read + write WITHOUT delete -> move out of attachments MUST be rejected!
  await storage.updateStarcorePermissions("mover-star", {
    starcorePermissions: {
      attachments: { read: true, write: true, delete: false },
      resources: { read: true, write: true, delete: true },
    },
  });
  await assert.rejects(hostRef.move("attachments/doc.pdf", "resources"), { code: "STORAGE_PERMISSION_DENIED" });

  // 12.2 Source has write + delete WITHOUT read -> move into readable resources MUST be rejected (prevents read escalation)!
  await storage.updateStarcorePermissions("mover-star", {
    starcorePermissions: {
      attachments: { read: false, write: true, delete: true },
      resources: { read: true, write: true, delete: true },
    },
  });
  await assert.rejects(hostRef.move("attachments/doc.pdf", "resources"), { code: "STORAGE_PERMISSION_DENIED" });

  // 12.3 Source has read + delete, target has read WITHOUT write -> move into resources MUST be rejected!
  await storage.updateStarcorePermissions("mover-star", {
    starcorePermissions: {
      attachments: { read: true, write: false, delete: true },
      resources: { read: true, write: false, delete: false },
    },
  });
  await assert.rejects(hostRef.move("attachments/doc.pdf", "resources"), { code: "STORAGE_PERMISSION_DENIED" });

  // 12.4 Source has read + delete AND target has write -> cross-directory move of both file and directory succeeds!
  await storage.updateStarcorePermissions("mover-star", {
    starcorePermissions: {
      attachments: { read: true, write: false, delete: true },
      resources: { read: true, write: true, delete: false },
    },
  });
  const movedFile = await hostRef.move("attachments/doc.pdf", "resources", { newName: "archived-doc.pdf" });
  assert.equal(movedFile.path, "resources/archived-doc.pdf");
  await assert.rejects(storage.statItem("attachments/doc.pdf"), { code: "FILE_NOT_FOUND" });
  assert.equal((await storage.statItem("resources/archived-doc.pdf")).size, 9);

  const movedDir = await hostRef.move("attachments/batch", "resources");
  assert.equal(movedDir.path, "resources/batch");
  assert.equal((await storage.statItem("resources/batch/sub/item.txt")).size, 4);

  // 12.5 Starcore cannot move a root directory itself or move items into Storage root ""
  await assert.rejects(hostRef.move("resources", "attachments"), { code: "STORAGE_PERMISSION_DENIED" });
  await assert.rejects(hostRef.move("resources/archived-doc.pdf", ""), { code: "INVALID_STORAGE_PATH" });
});
