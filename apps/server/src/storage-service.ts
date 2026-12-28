import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, renameSync, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  statfs,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { applicationRoot, runtimePaths } from "./env.js";
import { logger, type LogService } from "./logger.js";
import type { VerifiedReadonlyMount } from "./sandbox-runtime.js";
import { SandboxStorageAccessController, type SandboxStorageAclOptions } from "./sandbox-acl.js";
import {
  checkRealPathContainment,
  classifyFsStats,
  INTERNAL_STORAGE_STAGING_DIR,
  INTERNAL_UPLOAD_TEMP_PREFIX,
  isExactUploadTempFileName,
  isInternalUploadTempName,
  mapSystemStorageError,
  openVerifiedRegularFileForRead,
  parseStorageRelativePath,
  StorageError,
  validateStorageEntryName,
  verifyRealStorageRoot,
  walkVerifiedDirectorySegments,
} from "./storage-security.js";

export const DEFAULT_STORAGE_DIRECTORIES = ["memes", "attachments", "resources", "outputs"] as const;
export type DefaultStorageDirectory = (typeof DEFAULT_STORAGE_DIRECTORIES)[number];

export const DEFAULT_STORAGE_DIRECTORY_DESCRIPTIONS: Record<DefaultStorageDirectory, string> = {
  memes: "未来 QQ 星核表情包等媒体资源。",
  attachments: "渠道接收的图片、文档及其他附件。",
  resources: "用户及获得授权的星核长期保存的文件。",
  outputs: "未来沙盒导出的持久产物。",
};

export const DEFAULT_QUOTA_ENABLED = false;
export const DEFAULT_QUOTA_BYTES = 20 * 1024 ** 3; // 20 GiB
export const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 ** 2; // 512 MiB
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024 ** 2; // 256 MiB

export const MAX_CONFIGURABLE_BYTES = Number.MAX_SAFE_INTEGER;
export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 200;

// Mirrors scripts/lifecycle/files.mjs & scripts/lifecycle/archive.py limits for backup compatibility reporting.
export const LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES = 2 * 1024 ** 3; // 2 GiB (.tar.gz)
export const LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES = 8 * 1024 ** 3; // 8 GiB extracted
export const LIFECYCLE_BACKUP_ENTRY_LIMIT = 250_000;

export const MAX_SCAN_ENTRIES = 200_000;
export const MAX_SCAN_DEPTH = 32;

const SCAN_CONCURRENCY = 4;
const STATFS_CHECK_INTERVAL_BYTES = 256n * 1024n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const FORBIDDEN_HOST_IDENTITY_KEYS = new Set([
  "starcoreId",
  "ownerId",
  "accountId",
  "instanceFingerprint",
]);

export type StorageOperation = "list" | "read" | "write" | "delete";

export interface StoragePermissionDeclaration {
  directory: string;
  operations: StorageOperation[];
  description?: string;
}

export interface StorageSettings {
  quotaEnabled: boolean;
  quotaBytes: number;
  minFreeDiskBytes: number;
  maxFileBytes: number;
}

export interface StorageEntryInfo {
  name: string;
  path: string;
  type: "file" | "directory" | "unsafe";
  size: number | null;
  sizeState: "known" | "pending" | "unknown";
  mtime: string | null;
  protected: boolean;
  description?: string;
  unsafeReason?: "symlink" | "hardlink" | "special" | "untrusted_temp";
}

export type StorageSortField = "name" | "type" | "size" | "mtime";
export type StorageSortOrder = "asc" | "desc";

export interface StorageListOptions {
  offset?: number;
  limit?: number;
  sort?: StorageSortField;
  order?: StorageSortOrder;
  signal?: AbortSignal;
}

export interface StorageListResult {
  path: string;
  breadcrumbs: { label: string; path: string }[];
  parentPath: string | null;
  entries: StorageEntryInfo[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  sort: StorageSortField;
  order: StorageSortOrder;
}

export interface StatFsLike {
  bsize: number | bigint;
  blocks: number | bigint;
  bfree: number | bigint;
  bavail: number | bigint;
}

export type StatFsReader = (path: string, options?: { bigint?: boolean }) => Promise<StatFsLike>;

export interface StorageFilesystemCapacity {
  status: "ok" | "unavailable";
  totalBytes: number | null;
  freeBytes: number | null;
  availableBytes: number | null;
  usedBytes: number | null;
  totalBytesBigInt: string | null;
  freeBytesBigInt: string | null;
  availableBytesBigInt: string | null;
  usedBytesBigInt: string | null;
  exactSafeInteger: boolean;
  diagnostic: { code: string; message: string } | null;
}

export interface StorageRootDirectoryUsage {
  name: string;
  protected: boolean;
  description?: string;
  bytes: number | null;
  fileCount: number | null;
  directoryCount: number | null;
  complete: boolean;
}

export interface StorageUsageSummary {
  totalBytes: number | null;
  totalBytesBigInt: string | null;
  fileCount: number | null;
  directoryCount: number | null;
  unsafeEntryCount: number;
  rootDirectories: StorageRootDirectoryUsage[];
  lastScanAt: string | null;
  scanStatus: "idle" | "scanning" | "stale" | "error";
  complete: boolean;
  lastScanError: { code: string; message: string } | null;
}

export interface StorageQuotaRuntimeState {
  settings: StorageSettings;
  overQuota: boolean;
  quotaRemainingBytes: number | null;
  diskWritableBytes: number | null;
  effectiveWritableBytes: number | null;
  inFlightReservedBytes: number;
}

export interface StorageBackupCompatibility {
  includedInSharedBackup: boolean;
  compressedArchiveLimitBytes: number;
  uncompressedExtractLimitBytes: number;
  maxArchiveEntries: number;
  status: "ok" | "approaching_limit" | "exceeds_limit" | "unknown";
  warning: string | null;
}

export interface StorageOverview {
  available: boolean;
  defaultDirectories: readonly string[];
  filesystem: StorageFilesystemCapacity;
  usage: StorageUsageSummary;
  quota: StorageQuotaRuntimeState;
  backup: StorageBackupCompatibility;
  suspendedGrantsCount: number;
}

export interface DirectoryIdentityRecord {
  id: string;
  createdAt: string;
  dev?: number;
  ino?: number;
  birthtimeMs?: number;
}

export interface StarcoreDirGrant {
  directoryId: string;
  read: boolean;
  write: boolean;
  delete: boolean;
  updatedAt: string;
}

export interface SandboxDirGrant {
  directoryId: string;
  readonly: true;
  updatedAt: string;
}

interface PersistedStorageConfig {
  version: 1;
  settings: StorageSettings;
  directoryRegistry: Record<string, DirectoryIdentityRecord>;
  starcoreGrants: Record<string, Record<string, StarcoreDirGrant>>;
  sandboxGrants: Record<string, Record<string, SandboxDirGrant>>;
}

interface ActiveUploadTempRecord {
  id: string;
  tempName: string;
  parentRelPath: string;
  inStaging?: boolean;
  localStageTempName?: string;
  localStageIno?: number;
  localStageDev?: number;
  createdAt: string;
  state: "opening" | "created";
  intentAtMs: number;
  dev?: number;
  ino?: number;
  birthtimeMs?: number;
  uid?: number;
}

interface PersistedUploadJournal {
  version: 1;
  activeTemps: Record<string, ActiveUploadTempRecord>;
}

interface InternalUsageSnapshot {
  totalBytesBig: bigint;
  fileCount: number;
  directoryCount: number;
  unsafeEntryCount: number;
  directoryBytes: Map<string, bigint>;
  rootStats: Map<string, { bytesBig: bigint; fileCount: number; directoryCount: number }>;
  scannedAt: string;
  complete: boolean;
}

export interface StarcoreDescriptor {
  id: string;
  name: string;
  installed: boolean;
  enabled: boolean;
  builtin?: boolean;
  declaredStorage?: StoragePermissionDeclaration[];
}

export interface SuspendedDirectoryGrantInfo {
  reason: "identity_changed";
  read: boolean;
  write: boolean;
  delete: boolean;
  sandboxReadonly: boolean;
}

export interface StarcoreDirectoryPermissionItem {
  directory: string;
  protected: boolean;
  declaredOperations: StorageOperation[];
  read: boolean;
  write: boolean;
  delete: boolean;
  sandboxReadonly: boolean;
  suspendedGrant?: SuspendedDirectoryGrantInfo;
}

export interface SandboxMountPlanEntry {
  directory: string;
  mountPath: string;
  mode: "ro";
  valid: boolean;
  invalidReason?: string;
}

export interface SandboxMountPlan {
  starcoreId: string;
  implementedRuntime: false;
  configuredDirectories: string[];
  mounts: SandboxMountPlanEntry[];
  previewLines: string[];
}

export interface StarcorePermissionsView {
  starcoreId: string;
  starcoreName: string;
  installed: boolean;
  enabled: boolean;
  declaredStorage: StoragePermissionDeclaration[];
  directories: StarcoreDirectoryPermissionItem[];
  sandboxPlan: SandboxMountPlan;
}

export interface StoragePermissionsOverview {
  rootDirectories: { name: string; protected: boolean; description?: string }[];
  starcores: StarcorePermissionsView[];
}

export interface StarcoreStorageWriteOptions {
  overwrite?: boolean;
  declaredLength?: number;
  signal?: AbortSignal;
}

export interface StarcoreStorageHost {
  openPrivateRoot?(): Promise<string>;
  findPrivateRoot?(): Promise<string | undefined>;
  list(path: string, options?: { offset?: number; limit?: number; signal?: AbortSignal }): Promise<StorageListResult>;
  stat(path: string): Promise<StorageEntryInfo>;
  readStream(path: string, options?: { signal?: AbortSignal }): Promise<NodeJS.ReadableStream>;
  writeStream(
    path: string,
    stream: NodeJS.ReadableStream | WebReadableStream<Uint8Array>,
    options?: StarcoreStorageWriteOptions,
  ): Promise<StorageEntryInfo>;
  mkdir(path: string): Promise<StorageEntryInfo>;
  rename(path: string, newName: string): Promise<StorageEntryInfo>;
  move(sourcePath: string, targetDir: string, options?: { newName?: string }): Promise<StorageEntryInfo>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
}

export interface UploadStreamOptions {
  declaredLength?: number;
  overwrite?: boolean;
  signal?: AbortSignal;
  actor?: string;
  onProgress?: (writtenBytes: number) => void;
}

export interface VerifiedSandboxMountSet {
  ok: boolean;
  starcoreId: string;
  mounts: VerifiedReadonlyMount[];
  fingerprint: string;
  errorCode?: "SANDBOX_MOUNT_INVALID" | "SANDBOX_MOUNT_UNSAFE_CONTENT";
  errorMessage?: string;
}

export interface SandboxGrantChangeEvent {
  starcoreId?: string;
  reason: string;
}

export type SandboxGrantChangeListener = (event: SandboxGrantChangeEvent) => void | Promise<void>;
export type RenameFunction = (oldPath: string, newPath: string) => Promise<void>;

export interface StorageServiceOptions {
  resourceRoot?: string;
  dataRoot?: string;
  durableRuntimeRoot?: string;
  appRoot?: string;
  statfsFn?: StatFsReader;
  renameFn?: RenameFunction;
  sandboxAcl?: SandboxStorageAclOptions | SandboxStorageAccessController;
  onSandboxGrantsChanged?: SandboxGrantChangeListener;
  logs?: LogService;
  isStarcoreActive?: (starcoreId: string) => boolean;
  listStarcores?: () => StarcoreDescriptor[];
  maxScanEntries?: number;
  maxScanDepth?: number;
}

function hasDirectoryIdentityChanged(rec: DirectoryIdentityRecord, st: Stats): boolean {
  const hasRecordedIno = rec.ino !== undefined && rec.ino !== 0 && st.ino !== 0;
  if (hasRecordedIno && (rec.ino !== st.ino || (rec.dev !== undefined && rec.dev !== st.dev))) {
    return true;
  }
  if (
    rec.birthtimeMs !== undefined &&
    rec.birthtimeMs > 0 &&
    st.birthtimeMs > 0 &&
    Math.abs(rec.birthtimeMs - st.birthtimeMs) > 1
  ) {
    if (!hasRecordedIno || process.platform === "win32") {
      return true;
    }
  }
  return false;
}

function isProtectedDefaultDir(name: string): name is DefaultStorageDirectory {
  return (DEFAULT_STORAGE_DIRECTORIES as readonly string[]).includes(name);
}

function defaultDirectoryId(name: DefaultStorageDirectory): string {
  return `default:${name}`;
}

function safeBigIntToNumber(value: bigint): { num: number; exact: boolean } {
  if (value <= MAX_SAFE_BIGINT) {
    return { num: Number(value), exact: true };
  }
  return { num: Number.MAX_SAFE_INTEGER, exact: false };
}

function validateNonNegativeSafeInt(value: unknown, fieldLabel: string, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < min) {
    throw new StorageError("INVALID_INPUT", 400, `${fieldLabel}必须是不少于 ${min} 的有效整数。`);
  }
  return value;
}

function assertNoForbiddenIdentityKeys(input: unknown): void {
  if (!input || typeof input !== "object") return;
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (FORBIDDEN_HOST_IDENTITY_KEYS.has(key)) {
      throw new StorageError(
        "STORAGE_PERMISSION_DENIED",
        403,
        "星核身份由 Core Host 可信绑定，禁止在参数中伪造或指定所有者标识。",
      );
    }
  }
}

async function atomicWriteJsonFile(filePath: string, payload: unknown): Promise<void> {
  const parent = dirname(filePath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function removeLinkEntryOnly(entryPath: string): Promise<void> {
  const st = await lstat(entryPath);
  if (!st.isSymbolicLink()) {
    throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标不是符号链接节点。");
  }
  try {
    await unlink(entryPath);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
    if (process.platform === "win32" && (code === "EPERM" || code === "EISDIR" || code === "EACCES")) {
      const recheck = await lstat(entryPath);
      if (!recheck.isSymbolicLink()) {
        throw mapSystemStorageError(error, "general");
      }
      await rmdir(entryPath);
      return;
    }
    throw error;
  }
}

function toNodeAsyncIterable(
  stream: NodeJS.ReadableStream | WebReadableStream<Uint8Array> | AsyncIterable<Uint8Array | Buffer>,
): AsyncIterable<Uint8Array | Buffer> {
  if (typeof (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    return stream as AsyncIterable<Uint8Array | Buffer>;
  }
  return Readable.fromWeb(stream as WebReadableStream<Uint8Array>);
}

function buildBreadcrumbs(normalizedPath: string): { label: string; path: string }[] {
  const crumbs: { label: string; path: string }[] = [{ label: "Storage", path: "" }];
  if (!normalizedPath) return crumbs;
  const parts = normalizedPath.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function computeVerifiedMountsFingerprint(mounts: readonly VerifiedReadonlyMount[]): string {
  const canonical = [...mounts]
    .sort((a, b) => a.directory.localeCompare(b.directory, "en"))
    .map((m) => ({
      directory: m.directory,
      directoryId: m.directoryId,
      sourceRealPath: m.sourceRealPath,
      mountPath: m.mountPath,
      mode: m.mode,
      dev: m.dev,
      ino: m.ino,
    }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export { computeVerifiedMountsFingerprint };
export class StorageService {
  private readonly resourceRoot: string;
  private readonly dataRoot: string;
  private readonly durableRuntimeRoot: string | undefined;
  private readonly appRoot: string;
  private readonly configFilePath: string;
  private readonly uploadJournalPath: string;
  private readonly uploadStagingRoot: string;
  private readonly statfsFn: StatFsReader;
  private readonly hasCustomStatfs: boolean;
  private readonly renameFn: RenameFunction;
  private readonly customRename: boolean;
  private readonly aclController: SandboxStorageAccessController;
  private readonly grantChangeListeners = new Set<SandboxGrantChangeListener>();
  private readonly logs: LogService;
  private readonly maxScanEntries: number;
  private readonly maxScanDepth: number;
  private isStarcoreActiveFn: (starcoreId: string) => boolean;
  private listStarcoresFn: () => StarcoreDescriptor[];

  private initializedPromise: Promise<string> | null = null;
  private realStorageRoot: string | null = null;
  private lastInitError: StorageError | null = null;

  private config: PersistedStorageConfig = {
    version: 1,
    settings: {
      quotaEnabled: DEFAULT_QUOTA_ENABLED,
      quotaBytes: DEFAULT_QUOTA_BYTES,
      minFreeDiskBytes: DEFAULT_MIN_FREE_DISK_BYTES,
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    },
    directoryRegistry: {},
    starcoreGrants: {},
    sandboxGrants: {},
  };

  private activeTemps = new Map<string, ActiveUploadTempRecord>();
  private configLoaded = false;

  private usageSnapshot: InternalUsageSnapshot | null = null;
  private scanStatus: "idle" | "scanning" | "stale" | "error" = "idle";
  private lastScanError: { code: string; message: string } | null = null;
  private activeScanPromise: Promise<InternalUsageSnapshot> | null = null;
  private activeScanController: AbortController | null = null;

  private writeQueueTail: Promise<void> = Promise.resolve();
  private inFlightReservedBig = 0n;

  constructor(options: StorageServiceOptions = {}) {
    const baseDurableRoot = options.durableRuntimeRoot
      ? resolve(options.durableRuntimeRoot)
      : undefined;
    this.durableRuntimeRoot = baseDurableRoot ?? runtimePaths.storageRoot;
    this.appRoot = options.appRoot ? resolve(options.appRoot) : applicationRoot;
    this.resourceRoot = options.resourceRoot
      ? resolve(options.resourceRoot)
      : join(this.durableRuntimeRoot, "storage");
    this.dataRoot = options.dataRoot
      ? resolve(options.dataRoot)
      : join(this.durableRuntimeRoot, "data");
    this.configFilePath = join(this.dataRoot, "storage.json");
    this.uploadJournalPath = join(this.dataRoot, "storage-uploads.json");
    this.uploadStagingRoot = join(this.dataRoot, "upload-staging");
    this.hasCustomStatfs = Boolean(options.statfsFn);
    this.statfsFn = options.statfsFn ?? ((target, opts) => statfs(target, { bigint: opts?.bigint ?? true }));
    this.customRename = !!options.renameFn;
    this.renameFn = options.renameFn ?? ((oldPath, newPath) => rename(oldPath, newPath));
    this.aclController =
      options.sandboxAcl instanceof SandboxStorageAccessController
        ? options.sandboxAcl
        : new SandboxStorageAccessController(options.sandboxAcl);
    if (options.onSandboxGrantsChanged) {
      this.grantChangeListeners.add(options.onSandboxGrantsChanged);
    }
    this.logs = options.logs ?? logger;
    this.maxScanEntries =
      typeof options.maxScanEntries === "number" && Number.isSafeInteger(options.maxScanEntries) && options.maxScanEntries >= 1
        ? options.maxScanEntries
        : MAX_SCAN_ENTRIES;
    this.maxScanDepth =
      typeof options.maxScanDepth === "number" && Number.isSafeInteger(options.maxScanDepth) && options.maxScanDepth >= 1
        ? options.maxScanDepth
        : MAX_SCAN_DEPTH;
    this.isStarcoreActiveFn = options.isStarcoreActive ?? (() => false);
    this.listStarcoresFn = options.listStarcores ?? (() => []);
  }

  bindExtensionRuntime(bindings: {
    isStarcoreActive: (starcoreId: string) => boolean;
    listStarcores: () => StarcoreDescriptor[];
  }): void {
    this.isStarcoreActiveFn = bindings.isStarcoreActive;
    this.listStarcoresFn = bindings.listStarcores;
  }

  get configuredResourceRoot(): string {
    return this.resourceRoot;
  }

  get sandboxAccessController(): SandboxStorageAccessController {
    return this.aclController;
  }

  registerSandboxGrantChangeListener(listener: SandboxGrantChangeListener): () => void {
    this.grantChangeListeners.add(listener);
    return () => {
      this.grantChangeListeners.delete(listener);
    };
  }

  async notifySandboxGrantsChanged(event: SandboxGrantChangeEvent): Promise<void> {
    for (const listener of [...this.grantChangeListeners]) {
      try {
        await listener(event);
      } catch (err) {
        this.logs.write("ERROR", "storage", "通知沙盒运行时收敛挂载变更时发生异常。", {
          code: "SANDBOX_GRANT_NOTIFY_ERROR",
          ...(event.starcoreId ? { channel: event.starcoreId } : {}),
        });
        void err;
      }
    }
  }

  private computeActiveSandboxGrantedRootDirs(): Set<string> {
    const activeDirs = new Set<string>();
    const starcoreList = this.listStarcoresFn();
    const starcoreMap = new Map(starcoreList.map((s) => [s.id, s]));

    for (const [starcoreId, grants] of Object.entries(this.config.sandboxGrants)) {
      const desc = starcoreMap.get(starcoreId);
      const runnable = desc ? desc.installed && desc.enabled : this.isStarcoreActiveFn(starcoreId);
      if (!runnable) continue;
      for (const [dirName, grant] of Object.entries(grants)) {
        const reg = this.config.directoryRegistry[dirName];
        if (reg && reg.id === grant.directoryId && !dirName.toLowerCase().startsWith("starcore-private-")) {
          activeDirs.add(dirName);
        }
      }
    }
    return activeDirs;
  }

  async syncCrossAccountSandboxAcls(realRootArg?: string): Promise<void> {
    if (!this.aclController.isCrossAccountSyncRequired()) return;
    const realRoot = realRootArg ?? (await this.initialize());
    const activeGrantedDirs = this.computeActiveSandboxGrantedRootDirs();
    const allRegisteredDirs = [
      ...new Set([...DEFAULT_STORAGE_DIRECTORIES, ...Object.keys(this.config.directoryRegistry)]),
    ];
    await this.aclController.syncAllRootDirectories({
      durableRuntimeRoot: this.durableRuntimeRoot,
      realStorageRoot: realRoot,
      allRegisteredDirs,
      activeGrantedDirs,
    });
  }

  async initialize(): Promise<string> {
    if (this.realStorageRoot) {
      return await this.verifyReadyRoot();
    }
    if (!this.initializedPromise) {
      this.initializedPromise = this.performInitialize().finally(() => {
        this.initializedPromise = null;
      });
    }
    return await this.initializedPromise;
  }

  private async performInitialize(): Promise<string> {
    try {
      await this.loadPersistedState();

      // Reject early if resourceRoot points to durableRuntimeRoot or appRoot before creating directories.
      for (const forbidden of [this.durableRuntimeRoot, this.appRoot, this.dataRoot]) {
        if (!forbidden) continue;
        const resolvedForbidden = resolve(forbidden);
        if (resolve(this.resourceRoot) === resolvedForbidden) {
          throw new StorageError(
            "STORAGE_UNAVAILABLE",
            503,
            "Storage 资源根目录不得与持久运行数据目录、内部 data 目录或应用根目录相同。",
          );
        }
      }

      // Check existing resourceRoot before mkdir so we never follow a pre-existing symlink at storage/.
      try {
        const existing = await lstat(this.resourceRoot);
        if (existing.isSymbolicLink() || !existing.isDirectory()) {
          throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 资源根目录不是真实目录，拒绝初始化。");
        }
      } catch (error) {
        if (error instanceof StorageError) throw error;
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "ENOENT") {
          throw mapSystemStorageError(error, "general");
        }
        await mkdir(this.resourceRoot, { recursive: true, mode: 0o700 });
      }

      const realRoot = await verifyRealStorageRoot(this.resourceRoot, {
        forbiddenSameOrChildRoots: [this.durableRuntimeRoot ?? "", this.appRoot, this.dataRoot],
      });

      // Idempotently initialize the 4 default root directories without touching existing user files.
      for (const defaultDir of DEFAULT_STORAGE_DIRECTORIES) {
        const target = join(realRoot, defaultDir);
        try {
          const st = await lstat(target);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new StorageError(
              "STORAGE_UNAVAILABLE",
              503,
              `默认资源目录 ${defaultDir} 被非目录或链接占用，Storage 初始化中止。`,
            );
          }
          const realDefault = await realpath(target);
          const check = checkRealPathContainment(realRoot, realDefault);
          if (!check.inside || check.isRoot) {
            throw new StorageError("STORAGE_UNAVAILABLE", 503, `默认资源目录 ${defaultDir} 越出安全边界。`);
          }
        } catch (error) {
          if (error instanceof StorageError) throw error;
          const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
          if (code !== "ENOENT") {
            throw mapSystemStorageError(error, "directory");
          }
          await mkdir(target, { mode: 0o700 });
        }
      }

      this.realStorageRoot = realRoot;
      this.lastInitError = null;

      await this.cleanupOwnedOrphanedTemps(realRoot);
      await this.syncRootDirectoryIdentities(realRoot);
      await this.syncCrossAccountSandboxAcls(realRoot).catch(() => {});

      // Start initial usage scan asynchronously if not already running.
      if (!this.usageSnapshot && !this.activeScanPromise) {
        void this.rescan().catch(() => {});
      }

      return realRoot;
    } catch (error) {
      const mapped = mapSystemStorageError(error, "general");
      this.realStorageRoot = null;
      this.lastInitError = mapped;
      this.logs.write("ERROR", "storage", "Storage 初始化失败。", { code: mapped.code, stage: "init" });
      throw mapped;
    }
  }

  private async verifyReadyRoot(): Promise<string> {
    const realRoot = await verifyRealStorageRoot(this.resourceRoot, {
      forbiddenSameOrChildRoots: [this.durableRuntimeRoot ?? "", this.appRoot, this.dataRoot],
    });
    this.realStorageRoot = realRoot;
    return realRoot;
  }

  private async loadPersistedState(): Promise<void> {
    if (this.configLoaded) return;
    await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });

    try {
      const st = await lstat(this.configFilePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new StorageError("STORAGE_UNAVAILABLE", 503, "存储配置文件状态异常。");
      }
      const text = await readFile(this.configFilePath, "utf8");
      const parsed = JSON.parse(text) as Partial<PersistedStorageConfig>;
      if (parsed && typeof parsed === "object") {
        const s = parsed.settings;
        if (s && typeof s === "object") {
          this.config.settings = {
            quotaEnabled: typeof s.quotaEnabled === "boolean" ? s.quotaEnabled : DEFAULT_QUOTA_ENABLED,
            quotaBytes:
              typeof s.quotaBytes === "number" && Number.isSafeInteger(s.quotaBytes) && s.quotaBytes >= 1
                ? s.quotaBytes
                : DEFAULT_QUOTA_BYTES,
            minFreeDiskBytes:
              typeof s.minFreeDiskBytes === "number" && Number.isSafeInteger(s.minFreeDiskBytes) && s.minFreeDiskBytes >= 0
                ? s.minFreeDiskBytes
                : DEFAULT_MIN_FREE_DISK_BYTES,
            maxFileBytes:
              typeof s.maxFileBytes === "number" && Number.isSafeInteger(s.maxFileBytes) && s.maxFileBytes >= 1
                ? s.maxFileBytes
                : DEFAULT_MAX_FILE_BYTES,
          };
        }
        if (parsed.directoryRegistry && typeof parsed.directoryRegistry === "object") {
          for (const [dirName, rec] of Object.entries(parsed.directoryRegistry)) {
            if (!rec || typeof rec !== "object" || typeof rec.id !== "string" || !rec.id) continue;
            try {
              validateStorageEntryName(dirName);
              this.config.directoryRegistry[dirName] = {
                id: rec.id,
                createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
                ...(typeof rec.dev === "number" ? { dev: rec.dev } : {}),
                ...(typeof rec.ino === "number" ? { ino: rec.ino } : {}),
                ...(typeof rec.birthtimeMs === "number" ? { birthtimeMs: rec.birthtimeMs } : {}),
              };
            } catch {
              // Ignore malformed directory names.
            }
          }
        }
        if (parsed.starcoreGrants && typeof parsed.starcoreGrants === "object") {
          for (const [starcoreId, dirMap] of Object.entries(parsed.starcoreGrants)) {
            if (!dirMap || typeof dirMap !== "object") continue;
            const cleanMap: Record<string, StarcoreDirGrant> = {};
            for (const [dirName, grant] of Object.entries(dirMap)) {
              if (!grant || typeof grant !== "object" || typeof grant.directoryId !== "string") continue;
              cleanMap[dirName] = {
                directoryId: grant.directoryId,
                read: Boolean(grant.read),
                write: Boolean(grant.write),
                delete: Boolean(grant.delete),
                updatedAt: typeof grant.updatedAt === "string" ? grant.updatedAt : new Date().toISOString(),
              };
            }
            this.config.starcoreGrants[starcoreId] = cleanMap;
          }
        }
        if (parsed.sandboxGrants && typeof parsed.sandboxGrants === "object") {
          for (const [starcoreId, dirMap] of Object.entries(parsed.sandboxGrants)) {
            if (!dirMap || typeof dirMap !== "object") continue;
            const cleanMap: Record<string, SandboxDirGrant> = {};
            for (const [dirName, grant] of Object.entries(dirMap)) {
              if (!grant || typeof grant !== "object" || typeof grant.directoryId !== "string") continue;
              cleanMap[dirName] = {
                directoryId: grant.directoryId,
                readonly: true,
                updatedAt: typeof grant.updatedAt === "string" ? grant.updatedAt : new Date().toISOString(),
              };
            }
            this.config.sandboxGrants[starcoreId] = cleanMap;
          }
        }
      }
    } catch (error) {
      if (error instanceof StorageError) throw error;
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (code !== "ENOENT") {
        throw new StorageError("STORAGE_UNAVAILABLE", 503, "无法读取 Storage 持久化配置。");
      }
    }

    try {
      const st = await lstat(this.uploadJournalPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const text = await readFile(this.uploadJournalPath, "utf8");
        const journal = JSON.parse(text) as Partial<PersistedUploadJournal>;
        if (journal?.activeTemps && typeof journal.activeTemps === "object") {
          for (const [id, rec] of Object.entries(journal.activeTemps)) {
            if (
              rec &&
              typeof rec.tempName === "string" &&
              isExactUploadTempFileName(rec.tempName) &&
              typeof rec.parentRelPath === "string" &&
              (rec.state === "opening" || rec.state === "created")
            ) {
              this.activeTemps.set(id, {
                id,
                tempName: rec.tempName,
                parentRelPath: rec.parentRelPath,
                ...(typeof rec.inStaging === "boolean" ? { inStaging: rec.inStaging } : {}),
                ...(typeof rec.localStageTempName === "string" && isExactUploadTempFileName(rec.localStageTempName)
                  ? { localStageTempName: rec.localStageTempName }
                  : {}),
                ...(typeof rec.localStageIno === "number" ? { localStageIno: rec.localStageIno } : {}),
                ...(typeof rec.localStageDev === "number" ? { localStageDev: rec.localStageDev } : {}),
                createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
                state: rec.state,
                intentAtMs: typeof rec.intentAtMs === "number" && Number.isFinite(rec.intentAtMs) ? rec.intentAtMs : 0,
                ...(typeof rec.dev === "number" ? { dev: rec.dev } : {}),
                ...(typeof rec.ino === "number" ? { ino: rec.ino } : {}),
                ...(typeof rec.birthtimeMs === "number" ? { birthtimeMs: rec.birthtimeMs } : {}),
                ...(typeof rec.uid === "number" ? { uid: rec.uid } : {}),
              });
            }
          }
        }
      }
    } catch {
      // Non-fatal if upload journal is absent or empty.
    }

    for (const defaultDir of DEFAULT_STORAGE_DIRECTORIES) {
      if (!this.config.directoryRegistry[defaultDir]) {
        this.config.directoryRegistry[defaultDir] = {
          id: defaultDirectoryId(defaultDir),
          createdAt: new Date().toISOString(),
        };
      } else {
        this.config.directoryRegistry[defaultDir]!.id = defaultDirectoryId(defaultDir);
      }
    }

    this.configLoaded = true;
  }

  private async savePersistedConfig(): Promise<void> {
    await atomicWriteJsonFile(this.configFilePath, this.config);
  }

  private async saveUploadJournal(): Promise<void> {
    const payload: PersistedUploadJournal = {
      version: 1,
      activeTemps: Object.fromEntries(this.activeTemps),
    };
    await atomicWriteJsonFile(this.uploadJournalPath, payload);
  }

  private matchesOwnedTempMetadata(rec: ActiveUploadTempRecord, st: Stats): boolean {
    if (classifyFsStats(st).kind !== "file") return false;
    if (typeof process.getuid === "function") {
      const currentUid = process.getuid();
      if (st.uid !== currentUid) return false;
      if (rec.uid !== undefined && rec.uid !== currentUid) return false;
      if ((st.mode & 0o177) !== 0) return false;
    }
    if (rec.state === "created") {
      const hasIno = rec.ino !== undefined && rec.ino !== 0 && st.ino !== 0;
      if (hasIno) {
        if (rec.ino !== st.ino || (rec.dev !== undefined && rec.dev !== st.dev)) return false;
        if (
          process.platform === "win32" &&
          rec.birthtimeMs !== undefined &&
          rec.birthtimeMs > 0 &&
          st.birthtimeMs > 0 &&
          Math.abs(rec.birthtimeMs - st.birthtimeMs) > 2
        ) {
          return false;
        }
        return true;
      }
      if (rec.birthtimeMs !== undefined && rec.birthtimeMs > 0 && st.birthtimeMs > 0) {
        return Math.abs(rec.birthtimeMs - st.birthtimeMs) <= 2;
      }
      return false;
    }
    // state === "opening": zero bytes could have been written before Phase 2 journal commit.
    if (st.size !== 0 || rec.intentAtMs <= 0) return false;
    if (st.birthtimeMs > 0 && st.birthtimeMs < rec.intentAtMs - 2_000) return false;
    return true;
  }

  private async ensureUploadStagingDir(): Promise<string | null> {
    try {
      await mkdir(this.uploadStagingRoot, { recursive: true, mode: 0o700 });
      const st = await lstat(this.uploadStagingRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      const realStaging = await realpath(this.uploadStagingRoot);
      const realData = await realpath(this.dataRoot);
      const containment = checkRealPathContainment(realData, realStaging);
      if (!containment.inside || containment.isRoot) return null;
      return realStaging;
    } catch {
      return null;
    }
  }

  private async ensureStorageLocalStagingDir(realRoot: string): Promise<string> {
    const localStageDir = join(realRoot, INTERNAL_STORAGE_STAGING_DIR);
    await mkdir(localStageDir, { recursive: true, mode: 0o700 });
    const st = await lstat(localStageDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "内部跨卷暂存目录类型异常。");
    }
    const realLocal = await realpath(localStageDir);
    const containment = checkRealPathContainment(realRoot, realLocal);
    if (!containment.inside || containment.isRoot) {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "内部跨卷暂存目录越出 Storage 边界。");
    }
    return realLocal;
  }

  private async cleanupOwnedOrphanedTemps(realRoot: string): Promise<void> {
    if (this.activeTemps.size === 0) return;
    let cleaned = 0;
    const realStaging = await this.ensureUploadStagingDir();
    for (const [id, rec] of [...this.activeTemps.entries()]) {
      try {
        validateStorageEntryName(rec.tempName, true);
        if (!isExactUploadTempFileName(rec.tempName)) {
          this.activeTemps.delete(id);
          continue;
        }

        // Also clean up any interrupted EXDEV local-staging copy in storage/.stardust-staging/
        if (rec.localStageTempName && isExactUploadTempFileName(rec.localStageTempName)) {
          const localStageDir = join(realRoot, INTERNAL_STORAGE_STAGING_DIR);
          const localCandidate = join(localStageDir, rec.localStageTempName);
          try {
            const lst = await lstat(localCandidate);
            const uidOk =
              typeof process.getuid !== "function" ||
              (lst.uid === process.getuid() && (lst.mode & 0o177) === 0);
            const inoOk =
              rec.localStageIno === undefined ||
              rec.localStageIno === 0 ||
              lst.ino === 0 ||
              (lst.ino === rec.localStageIno && (rec.localStageDev === undefined || lst.dev === rec.localStageDev));
            if (classifyFsStats(lst).kind === "file" && uidOk && inoOk) {
              const realLocalCandidate = await realpath(localCandidate);
              const cCheck = checkRealPathContainment(realRoot, realLocalCandidate);
              if (cCheck.inside && !cCheck.isRoot) {
                await unlink(localCandidate);
                cleaned++;
              }
            }
          } catch {
            // Ignore if local stage file was already absent.
          }
          await rmdir(localStageDir).catch(() => {});
        }

        let candidateDir: string;
        let expectedRoot: string;
        if (rec.inStaging) {
          if (!realStaging) {
            this.activeTemps.delete(id);
            continue;
          }
          candidateDir = realStaging;
          expectedRoot = realStaging;
        } else {
          const parentParsed = parseStorageRelativePath(rec.parentRelPath, { allowRoot: true });
          candidateDir = await walkVerifiedDirectorySegments(realRoot, parentParsed.segments);
          expectedRoot = realRoot;
        }
        const candidatePath = join(candidateDir, rec.tempName);
        const st = await lstat(candidatePath);
        if (!this.matchesOwnedTempMetadata(rec, st)) {
          this.logs.write("WARN", "storage", "跳过身份或权限特征不匹配的残留临时文件清理。", {
            code: "UNVERIFIED_TEMP_SKIPPED",
            stage: "startup_cleanup",
          });
          continue;
        }
        const realCandidate = await realpath(candidatePath);
        const containment = checkRealPathContainment(expectedRoot, realCandidate);
        if (!containment.inside || containment.isRoot) {
          this.logs.write("WARN", "storage", "跳过越界路径临时文件清理。", {
            code: "UNSAFE_TEMP_SKIPPED",
            stage: "startup_cleanup",
          });
          continue;
        }
        await unlink(candidatePath);
        cleaned++;
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "ENOENT" && !(error instanceof StorageError && error.code === "DIRECTORY_NOT_FOUND")) {
          this.logs.write("WARN", "storage", "清理残留临时文件时遇到异常。", { code: "TEMP_CLEANUP_WARNING", stage: "startup_cleanup" });
        }
      } finally {
        this.activeTemps.delete(id);
      }
    }
    await rmdir(join(realRoot, INTERNAL_STORAGE_STAGING_DIR)).catch(() => {});
    await this.saveUploadJournal().catch(() => {});
    if (cleaned > 0) {
      this.logs.write("INFO", "storage", "已清理上次中断遗留的受控上传临时文件。", { code: "TEMP_CLEANED", inputCount: cleaned });
    }
  }

  private isOwnedActiveTemp(parentRelPath: string, name: string): boolean {
    if (!isInternalUploadTempName(name)) return false;
    for (const rec of this.activeTemps.values()) {
      if (rec.parentRelPath === parentRelPath && rec.tempName === name) {
        return true;
      }
    }
    return false;
  }

  private invalidateDirectoryGrantsByName(dirName: string, oldDirectoryId?: string): boolean {
    if (isProtectedDefaultDir(dirName)) return false;
    let mutated = false;
    if (this.config.directoryRegistry[dirName]) {
      delete this.config.directoryRegistry[dirName];
      mutated = true;
    }
    for (const starcoreMap of Object.values(this.config.starcoreGrants)) {
      const existing = starcoreMap[dirName];
      if (existing && (!oldDirectoryId || existing.directoryId === oldDirectoryId)) {
        delete starcoreMap[dirName];
        mutated = true;
      }
    }
    for (const sandboxMap of Object.values(this.config.sandboxGrants)) {
      const existing = sandboxMap[dirName];
      if (existing && (!oldDirectoryId || existing.directoryId === oldDirectoryId)) {
        delete sandboxMap[dirName];
        mutated = true;
      }
    }
    return mutated;
  }

  private hasGrantsForDirectory(dirName: string): boolean {
    for (const starcoreMap of Object.values(this.config.starcoreGrants)) {
      const g = starcoreMap[dirName];
      if (g && (g.read || g.write || g.delete)) return true;
    }
    for (const sandboxMap of Object.values(this.config.sandboxGrants)) {
      if (sandboxMap[dirName]) return true;
    }
    return false;
  }

  private countSuspendedGrants(): number {
    const affected = new Set<string>();
    for (const [starcoreId, starcoreMap] of Object.entries(this.config.starcoreGrants)) {
      for (const [dirName, grant] of Object.entries(starcoreMap)) {
        const reg = this.config.directoryRegistry[dirName];
        if (reg && grant.directoryId !== reg.id && (grant.read || grant.write || grant.delete)) {
          affected.add(`${starcoreId}:${dirName}`);
        }
      }
    }
    for (const [starcoreId, sandboxMap] of Object.entries(this.config.sandboxGrants)) {
      for (const [dirName, grant] of Object.entries(sandboxMap)) {
        const reg = this.config.directoryRegistry[dirName];
        if (reg && grant.directoryId !== reg.id) {
          affected.add(`${starcoreId}:${dirName}`);
        }
      }
    }
    return affected.size;
  }

  private async syncRootDirectoryIdentities(realRoot: string): Promise<void> {
    const known = Object.entries(this.config.directoryRegistry);
    let entries: string[];
    try {
      entries = await readdir(realRoot);
    } catch (error) {
      throw mapSystemStorageError(error, "directory");
    }

    const validDiskDirs = new Map<string, Stats>();
    for (const name of entries) {
      if (isInternalUploadTempName(name) || name === INTERNAL_STORAGE_STAGING_DIR) continue;
      try {
        validateStorageEntryName(name);
      } catch {
        continue;
      }
      try {
        const full = join(realRoot, name);
        const st = await lstat(full);
        if (classifyFsStats(st).kind !== "directory") continue;
        const realFull = await realpath(full);
        const containment = checkRealPathContainment(realRoot, realFull);
        if (!containment.inside || containment.isRoot) continue;
        validDiskDirs.set(name, st);
      } catch {
        continue;
      }
    }

    let changed = false;

    // Reconcile custom directories:
    // - Missing directories revoke grants with explicit warning log.
    // - Directories whose dev/ino/birthtimeMs changed (e.g., backup restore or external recreate) get a new directoryId
    //   while keeping previous grant records in suspended (pending reconfirmation) state: zero silent inheritance, zero silent loss.
    for (const [dirName, rec] of known) {
      if (this.config.directoryRegistry[dirName] !== rec) continue;
      if (isProtectedDefaultDir(dirName)) continue;
      const st = validDiskDirs.get(dirName);
      if (!st) {
        const hadGrants = this.hasGrantsForDirectory(dirName);
        if (this.invalidateDirectoryGrantsByName(dirName, rec.id)) {
          changed = true;
          if (hadGrants) {
            this.logs.write("WARN", "storage", "自定义根目录已不存在，关联的星核与沙盒授权已清理。", {
              code: "DIRECTORY_MISSING_GRANTS_REVOKED",
              scope: dirName,
            });
          }
        }
        continue;
      }
      if (hasDirectoryIdentityChanged(rec, st)) {
        const hadGrants = this.hasGrantsForDirectory(dirName);
        this.config.directoryRegistry[dirName] = {
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          dev: st.dev,
          ino: st.ino,
          birthtimeMs: st.birthtimeMs,
        };
        changed = true;
        if (hadGrants) {
          this.logs.write(
            "WARN",
            "storage",
            "检测到自定义目录底层文件系统标识变更（如备份恢复或外部重建），原有授权已挂起待管理员重新确认。",
            {
              code: "DIRECTORY_IDENTITY_CHANGED",
              scope: dirName,
            },
          );
        }
      } else if (rec.dev === undefined && rec.ino === undefined) {
        rec.dev = st.dev;
        rec.ino = st.ino;
        rec.birthtimeMs = st.birthtimeMs;
        changed = true;
      }
    }

    // Prune grants only when the root directory itself no longer exists in directoryRegistry.
    // Mismatched directoryIds on existing directories remain suspended so the admin is explicitly notified.
    for (const starcoreMap of Object.values(this.config.starcoreGrants)) {
      for (const dirName of Object.keys(starcoreMap)) {
        if (!this.config.directoryRegistry[dirName]) {
          delete starcoreMap[dirName];
          changed = true;
        }
      }
    }
    for (const sandboxMap of Object.values(this.config.sandboxGrants)) {
      for (const dirName of Object.keys(sandboxMap)) {
        if (!this.config.directoryRegistry[dirName]) {
          delete sandboxMap[dirName];
          changed = true;
        }
      }
    }

    // Register newly discovered root directories (always ungranted by default).
    for (const [dirName, st] of validDiskDirs) {
      if (isProtectedDefaultDir(dirName)) continue;
      if (!this.config.directoryRegistry[dirName]) {
        this.config.directoryRegistry[dirName] = {
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          dev: st.dev,
          ino: st.ino,
          birthtimeMs: st.birthtimeMs,
        };
        changed = true;
      }
    }

    if (changed) {
      await this.savePersistedConfig();
    }
  }

  private async readStatfsBigInt(realRoot: string): Promise<
    | {
        ok: true;
        totalBig: bigint;
        freeBig: bigint;
        availableBig: bigint;
        usedBig: bigint;
      }
    | {
        ok: false;
        code: string;
        message: string;
      }
  > {
    try {
      const raw = await this.statfsFn(realRoot, { bigint: true });
      if (!raw || typeof raw !== "object") {
        throw new Error("EMPTY_STATFS");
      }
      const bsize = BigInt(raw.bsize);
      const blocks = BigInt(raw.blocks);
      const bfree = BigInt(raw.bfree);
      const bavail = BigInt(raw.bavail);
      if (bsize <= 0n || blocks < 0n || bfree < 0n || bavail < 0n) {
        throw new Error("INVALID_STATFS_NUMBERS");
      }
      const totalBig = blocks * bsize;
      const freeBig = bfree * bsize;
      const availableBig = bavail * bsize;
      const usedBig = totalBig >= freeBig ? totalBig - freeBig : 0n;
      return { ok: true, totalBig, freeBig, availableBig, usedBig };
    } catch (error) {
      const rawCode =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? ((error as { code: string }).code)
          : "STATFS_FAILED";
      return {
        ok: false,
        code: rawCode,
        message: "无法通过 statfs 获取所在文件系统容量统计。",
      };
    }
  }

  async queryFilesystemCapacity(): Promise<StorageFilesystemCapacity> {
    const realRoot = await this.initialize();
    const res = await this.readStatfsBigInt(realRoot);
    if (!res.ok) {
      return {
        status: "unavailable",
        totalBytes: null,
        freeBytes: null,
        availableBytes: null,
        usedBytes: null,
        totalBytesBigInt: null,
        freeBytesBigInt: null,
        availableBytesBigInt: null,
        usedBytesBigInt: null,
        exactSafeInteger: false,
        diagnostic: { code: res.code, message: res.message },
      };
    }
    const total = safeBigIntToNumber(res.totalBig);
    const free = safeBigIntToNumber(res.freeBig);
    const avail = safeBigIntToNumber(res.availableBig);
    const used = safeBigIntToNumber(res.usedBig);
    const exactSafeInteger = total.exact && free.exact && avail.exact && used.exact;
    return {
      status: "ok",
      totalBytes: total.num,
      freeBytes: free.num,
      availableBytes: avail.num,
      usedBytes: used.num,
      totalBytesBigInt: res.totalBig.toString(),
      freeBytesBigInt: res.freeBig.toString(),
      availableBytesBigInt: res.availableBig.toString(),
      usedBytesBigInt: res.usedBig.toString(),
      exactSafeInteger,
      diagnostic: null,
    };
  }

  cancelScan(): void {
    if (this.activeScanController) {
      this.activeScanController.abort();
    }
  }

  async rescan(signal?: AbortSignal): Promise<StorageUsageSummary> {
    const realRoot = await this.initialize();
    if (this.activeScanController) {
      this.activeScanController.abort();
    }
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    this.activeScanController = controller;
    const promise = this.performUsageScan(realRoot, controller.signal).finally(() => {
      signal?.removeEventListener("abort", onCallerAbort);
      if (this.activeScanPromise === promise) {
        this.activeScanPromise = null;
      }
      if (this.activeScanController === controller) {
        this.activeScanController = null;
      }
    });
    this.activeScanPromise = promise;
    await promise;
    return await this.getUsageSummary();
  }

  private async performUsageScan(realRoot: string, signal?: AbortSignal): Promise<InternalUsageSnapshot> {
    this.scanStatus = "scanning";
    await this.syncRootDirectoryIdentities(realRoot);

    let totalBytesBig = 0n;
    let fileCount = 0;
    let directoryCount = 0;
    let unsafeEntryCount = 0;
    let visitedItems = 0;
    let incompleteReason: { code: string; message: string } | null = null;
    let entryLimitHit = false;

    const recordIncomplete = (code: string, message: string) => {
      if (!incompleteReason) {
        incompleteReason = { code, message };
      }
    };

    type DirNode = {
      relPath: string;
      realPath: string;
      parentRelPath: string | null;
      rootDir: string | null;
      depth: number;
      ownBytesBig: bigint;
    };

    const nodes = new Map<string, DirNode>();
    const postOrder: DirNode[] = [];
    const rootStats = new Map<string, { bytesBig: bigint; fileCount: number; directoryCount: number }>();

    const rootNode: DirNode = {
      relPath: "",
      realPath: realRoot,
      parentRelPath: null,
      rootDir: null,
      depth: 0,
      ownBytesBig: 0n,
    };
    nodes.set("", rootNode);

    const queue: DirNode[] = [rootNode];

    try {
      while (queue.length > 0 && !entryLimitHit) {
        if (signal?.aborted) {
          throw new StorageError("STORAGE_SCAN_FAILED", 499, "存储目录扫描已取消。");
        }
        const batch = queue.splice(0, SCAN_CONCURRENCY);
        const discoveredChildren: DirNode[] = [];

        await Promise.all(
          batch.map(async (dirNode) => {
            if (entryLimitHit) return;
            postOrder.push(dirNode);
            let names: string[];
            try {
              names = await readdir(dirNode.realPath);
            } catch (error) {
              const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
              if (dirNode.relPath !== "" && code === "ENOENT") {
                return;
              }
              if (dirNode.relPath === "") {
                throw mapSystemStorageError(error, "directory");
              }
              recordIncomplete(
                "SCAN_PERMISSION_OR_IO_ERROR",
                "部分存储子目录因权限或文件系统错误无法读取，占用统计不完整。",
              );
              return;
            }

            for (const name of names) {
              if (signal?.aborted) {
                throw new StorageError("STORAGE_SCAN_FAILED", 499, "存储目录扫描已取消。");
              }
              if (visitedItems >= this.maxScanEntries) {
                entryLimitHit = true;
                recordIncomplete(
                  "SCAN_ENTRY_LIMIT_EXCEEDED",
                  `存储目录条目数量超过扫描上限（${this.maxScanEntries.toLocaleString("zh-CN")} 项），占用统计不完整。`,
                );
                break;
              }
              visitedItems++;
              if (visitedItems % 64 === 0) {
                await new Promise<void>((r) => setImmediate(r));
              }

              if (dirNode.relPath === "" && name === INTERNAL_STORAGE_STAGING_DIR) {
                continue;
              }
              if (isInternalUploadTempName(name)) {
                if (this.isOwnedActiveTemp(dirNode.relPath, name)) {
                  continue;
                }
                unsafeEntryCount++;
                continue;
              }

              const childRel = dirNode.relPath ? `${dirNode.relPath}/${name}` : name;
              const childFull = join(dirNode.realPath, name);
              let st: Stats;
              try {
                st = await lstat(childFull);
              } catch (error) {
                const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
                if (code === "ENOENT") continue;
                recordIncomplete(
                  "SCAN_PERMISSION_OR_IO_ERROR",
                  "部分存储条目无法读取元数据，占用统计不完整。",
                );
                continue;
              }

              const cls = classifyFsStats(st);
              if (cls.kind === "unsafe") {
                unsafeEntryCount++;
                continue;
              }

              const topRoot = dirNode.rootDir ?? (dirNode.relPath === "" ? name : dirNode.relPath.split("/")[0]!);

              if (cls.kind === "file") {
                const sizeBig = BigInt(st.size);
                totalBytesBig += sizeBig;
                fileCount++;
                dirNode.ownBytesBig += sizeBig;
                if (dirNode.relPath !== "") {
                  const rStat = rootStats.get(topRoot);
                  if (rStat) {
                    rStat.bytesBig += sizeBig;
                    rStat.fileCount++;
                  }
                }
                continue;
              }

              // cls.kind === "directory"
              let realChild: string;
              try {
                realChild = await realpath(childFull);
              } catch (error) {
                const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
                if (code === "ENOENT") continue;
                unsafeEntryCount++;
                recordIncomplete(
                  "SCAN_PERMISSION_OR_IO_ERROR",
                  "部分存储子目录真实路径校验失败或权限不足，占用统计不完整。",
                );
                continue;
              }
              const containment = checkRealPathContainment(realRoot, realChild);
              if (!containment.inside || containment.isRoot) {
                unsafeEntryCount++;
                continue;
              }

              directoryCount++;
              if (dirNode.relPath === "") {
                rootStats.set(name, { bytesBig: 0n, fileCount: 0, directoryCount: 0 });
              } else {
                const rStat = rootStats.get(topRoot);
                if (rStat) rStat.directoryCount++;
              }

              const childDepth = dirNode.depth + 1;
              if (childDepth > this.maxScanDepth) {
                recordIncomplete(
                  "SCAN_DEPTH_LIMIT_EXCEEDED",
                  `存储目录嵌套超过最大扫描深度（${this.maxScanDepth} 层），占用统计不完整。`,
                );
                continue;
              }

              const childNode: DirNode = {
                relPath: childRel,
                realPath: realChild,
                parentRelPath: dirNode.relPath,
                rootDir: topRoot,
                depth: childDepth,
                ownBytesBig: 0n,
              };
              nodes.set(childRel, childNode);
              discoveredChildren.push(childNode);
            }
          }),
        );

        if (!entryLimitHit) {
          queue.push(...discoveredChildren);
        }
      }

      const directoryBytes = new Map<string, bigint>();
      for (let i = postOrder.length - 1; i >= 0; i--) {
        const node = postOrder[i]!;
        const prev = directoryBytes.get(node.relPath) ?? 0n;
        const totalForNode = prev + node.ownBytesBig;
        directoryBytes.set(node.relPath, totalForNode);
        if (node.parentRelPath !== null) {
          directoryBytes.set(node.parentRelPath, (directoryBytes.get(node.parentRelPath) ?? 0n) + totalForNode);
        }
      }

      const complete = incompleteReason === null;
      const snapshot: InternalUsageSnapshot = {
        totalBytesBig,
        fileCount,
        directoryCount,
        unsafeEntryCount,
        directoryBytes,
        rootStats,
        scannedAt: new Date().toISOString(),
        complete,
      };
      this.usageSnapshot = snapshot;
      if (incompleteReason) {
        const reason: { code: string; message: string } = incompleteReason;
        this.scanStatus = "error";
        this.lastScanError = reason;
        this.logs.write("WARN", "storage", reason.message, { code: reason.code, stage: "scan" });
      } else {
        this.scanStatus = "idle";
        this.lastScanError = null;
      }
      return snapshot;
    } catch (error) {
      const cancelled = signal?.aborted || (error instanceof StorageError && error.status === 499);
      const errObj = {
        code: cancelled ? "SCAN_CANCELLED" : "STORAGE_SCAN_FAILED",
        message: cancelled ? "存储占用扫描已取消，当前保留最近一次有效统计。" : "存储目录扫描未完成，部分目录无法读取。",
      };
      this.scanStatus = cancelled ? "stale" : "error";
      this.lastScanError = errObj;
      if (this.usageSnapshot) {
        this.usageSnapshot.complete = false;
      }
      if (!cancelled) {
        this.logs.write("ERROR", "storage", "Storage 目录占用扫描失败。", { code: errObj.code, stage: "scan" });
      }
      throw new StorageError("STORAGE_SCAN_FAILED", 500, errObj.message);
    }
  }

  private markUsageStale(): void {
    if (this.usageSnapshot) {
      this.usageSnapshot.complete = false;
    }
    if (this.scanStatus === "idle") {
      this.scanStatus = "stale";
    }
  }

  private applyIncrementalDelta(parentRelPath: string, byteDelta: bigint, fileDelta: number, dirDelta: number): void {
    const snap = this.usageSnapshot;
    if (!snap || !snap.complete) {
      this.markUsageStale();
      return;
    }
    const nextTotal = snap.totalBytesBig + byteDelta;
    snap.totalBytesBig = nextTotal >= 0n ? nextTotal : 0n;
    snap.fileCount = Math.max(0, snap.fileCount + fileDelta);
    snap.directoryCount = Math.max(0, snap.directoryCount + dirDelta);

    // Update ancestor directory byte totals if all ancestors are known.
    let cursor: string | null = parentRelPath;
    while (cursor !== null) {
      const existing = snap.directoryBytes.get(cursor);
      if (existing !== undefined) {
        const nextVal = existing + byteDelta;
        snap.directoryBytes.set(cursor, nextVal >= 0n ? nextVal : 0n);
      }
      if (cursor === "") {
        cursor = null;
      } else {
        const idx = cursor.lastIndexOf("/");
        cursor = idx === -1 ? "" : cursor.slice(0, idx);
      }
    }

    if (parentRelPath !== "") {
      const rootName = parentRelPath.split("/")[0]!;
      const rStat = snap.rootStats.get(rootName);
      if (rStat) {
        const nextRootBytes = rStat.bytesBig + byteDelta;
        rStat.bytesBig = nextRootBytes >= 0n ? nextRootBytes : 0n;
        rStat.fileCount = Math.max(0, rStat.fileCount + fileDelta);
        rStat.directoryCount = Math.max(0, rStat.directoryCount + dirDelta);
      }
    }
  }

  async getUsageSummary(): Promise<StorageUsageSummary> {
    await this.initialize();
    if (!this.usageSnapshot && this.activeScanPromise) {
      await this.activeScanPromise.catch(() => {});
    }
    const snap = this.usageSnapshot;
    const registeredNames = Object.keys(this.config.directoryRegistry);
    const orderedRootNames = [
      ...DEFAULT_STORAGE_DIRECTORIES,
      ...registeredNames.filter((n) => !isProtectedDefaultDir(n)).sort((a, b) => a.localeCompare(b, "zh-CN")),
    ];

    const rootDirectories: StorageRootDirectoryUsage[] = orderedRootNames.map((name) => {
      const stat = snap?.rootStats.get(name);
      const isDef = isProtectedDefaultDir(name);
      const bytesNum = stat ? safeBigIntToNumber(stat.bytesBig).num : null;
      return {
        name,
        protected: isDef,
        ...(isDef ? { description: DEFAULT_STORAGE_DIRECTORY_DESCRIPTIONS[name] } : {}),
        bytes: bytesNum,
        fileCount: stat ? stat.fileCount : null,
        directoryCount: stat ? stat.directoryCount : null,
        complete: Boolean(snap?.complete && stat),
      };
    });

    return {
      totalBytes: snap ? safeBigIntToNumber(snap.totalBytesBig).num : null,
      totalBytesBigInt: snap ? snap.totalBytesBig.toString() : null,
      fileCount: snap ? snap.fileCount : null,
      directoryCount: snap ? snap.directoryCount : null,
      unsafeEntryCount: snap ? snap.unsafeEntryCount : 0,
      rootDirectories,
      lastScanAt: snap ? snap.scannedAt : null,
      scanStatus: this.activeScanPromise ? "scanning" : this.scanStatus,
      complete: Boolean(snap?.complete && this.scanStatus === "idle"),
      lastScanError: this.lastScanError,
    };
  }

  getSettings(): StorageSettings {
    return { ...this.config.settings };
  }

  async updateSettings(input: unknown): Promise<StorageSettings> {
    await this.initialize();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new StorageError("INVALID_INPUT", 400, "存储设置参数格式无效。");
    }
    assertNoForbiddenIdentityKeys(input);
    const raw = input as Record<string, unknown>;
    const allowedKeys = new Set(["quotaEnabled", "quotaBytes", "minFreeDiskBytes", "maxFileBytes"]);
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.has(key)) {
        throw new StorageError("INVALID_INPUT", 400, `包含未知的存储设置字段：${key}`);
      }
    }

    const quotaEnabled =
      raw.quotaEnabled !== undefined ? raw.quotaEnabled : this.config.settings.quotaEnabled;
    if (typeof quotaEnabled !== "boolean") {
      throw new StorageError("INVALID_INPUT", 400, "配额启用开关必须是布尔值。");
    }

    const quotaBytes =
      raw.quotaBytes !== undefined
        ? validateNonNegativeSafeInt(raw.quotaBytes, "Storage 最大容量", 1)
        : this.config.settings.quotaBytes;

    const minFreeDiskBytes =
      raw.minFreeDiskBytes !== undefined
        ? validateNonNegativeSafeInt(raw.minFreeDiskBytes, "最小磁盘预留空间", 0)
        : this.config.settings.minFreeDiskBytes;

    const maxFileBytes =
      raw.maxFileBytes !== undefined
        ? validateNonNegativeSafeInt(raw.maxFileBytes, "单文件最大大小", 1)
        : this.config.settings.maxFileBytes;

    this.config.settings = {
      quotaEnabled,
      quotaBytes,
      minFreeDiskBytes,
      maxFileBytes,
    };
    await this.savePersistedConfig();
    this.logs.write("INFO", "storage", "已更新 Storage 空间限制配置。", {
      code: quotaEnabled ? "QUOTA_ENABLED" : "QUOTA_DISABLED",
      stage: "settings",
    });
    return this.getSettings();
  }

  private computeBackupCompatibility(usage: StorageUsageSummary): StorageBackupCompatibility {
    if (usage.totalBytes === null || usage.fileCount === null || usage.directoryCount === null) {
      return {
        includedInSharedBackup: true,
        compressedArchiveLimitBytes: LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
        uncompressedExtractLimitBytes: LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
        maxArchiveEntries: LIFECYCLE_BACKUP_ENTRY_LIMIT,
        status: "unknown",
        warning: null,
      };
    }

    const totalEntries = usage.fileCount + usage.directoryCount;
    if (
      usage.totalBytes > LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES ||
      totalEntries > LIFECYCLE_BACKUP_ENTRY_LIMIT
    ) {
      return {
        includedInSharedBackup: true,
        compressedArchiveLimitBytes: LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
        uncompressedExtractLimitBytes: LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
        maxArchiveEntries: LIFECYCLE_BACKUP_ENTRY_LIMIT,
        status: "exceeds_limit",
        warning:
          "当前 Storage 资源总量或条目数已超出整机备份恢复上限（解压后 8 GiB / 250,000 条目），执行系统备份或恢复将会失败。",
      };
    }

    if (
      usage.totalBytes > LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES ||
      totalEntries > Math.floor(LIFECYCLE_BACKUP_ENTRY_LIMIT * 0.8)
    ) {
      return {
        includedInSharedBackup: true,
        compressedArchiveLimitBytes: LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
        uncompressedExtractLimitBytes: LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
        maxArchiveEntries: LIFECYCLE_BACKUP_ENTRY_LIMIT,
        status: "approaching_limit",
        warning:
          "Storage 位于持久数据目录内并随系统备份一并归档；当前逻辑体积已超过压缩归档上限（2 GiB），若压缩率不足可能导致备份归档失败。",
      };
    }

    if (!usage.complete) {
      return {
        includedInSharedBackup: true,
        compressedArchiveLimitBytes: LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
        uncompressedExtractLimitBytes: LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
        maxArchiveEntries: LIFECYCLE_BACKUP_ENTRY_LIMIT,
        status: "unknown",
        warning: "存储目录占用扫描未完整完成，当前无法完整确认整机备份容量限制。",
      };
    }

    return {
      includedInSharedBackup: true,
      compressedArchiveLimitBytes: LIFECYCLE_BACKUP_COMPRESSED_LIMIT_BYTES,
      uncompressedExtractLimitBytes: LIFECYCLE_BACKUP_UNCOMPRESSED_LIMIT_BYTES,
      maxArchiveEntries: LIFECYCLE_BACKUP_ENTRY_LIMIT,
      status: "ok",
      warning: null,
    };
  }

  async getOverview(): Promise<StorageOverview> {
    await this.initialize();
    const [filesystem, usage] = await Promise.all([
      this.queryFilesystemCapacity(),
      this.getUsageSummary(),
    ]);

    const settings = this.getSettings();
    const reservedBig = this.inFlightReservedBig;
    const usedBig = this.usageSnapshot ? this.usageSnapshot.totalBytesBig : null;
    const availBig =
      filesystem.status === "ok" && filesystem.availableBytesBigInt !== null
        ? BigInt(filesystem.availableBytesBigInt)
        : null;

    const quotaBig = BigInt(settings.quotaBytes);
    const minFreeBig = BigInt(settings.minFreeDiskBytes);

    const overQuota = Boolean(settings.quotaEnabled && usedBig !== null && usedBig > quotaBig);

    let quotaRemainingBig: bigint | null = null;
    if (settings.quotaEnabled) {
      if (overQuota) {
        quotaRemainingBig = 0n;
      } else if (usedBig !== null && usage.complete) {
        const rem = quotaBig - usedBig - reservedBig;
        quotaRemainingBig = rem > 0n ? rem : 0n;
      }
    }

    let diskWritableBig: bigint | null = null;
    if (availBig !== null) {
      const rem = availBig - minFreeBig - reservedBig;
      diskWritableBig = rem > 0n ? rem : 0n;
    }

    let effectiveWritableBig: bigint | null = null;
    if (settings.quotaEnabled) {
      if (overQuota) {
        effectiveWritableBig = 0n;
      } else if (quotaRemainingBig !== null && diskWritableBig !== null) {
        effectiveWritableBig = quotaRemainingBig < diskWritableBig ? quotaRemainingBig : diskWritableBig;
      }
    } else if (diskWritableBig !== null) {
      effectiveWritableBig = diskWritableBig;
    }

    return {
      available: true,
      defaultDirectories: DEFAULT_STORAGE_DIRECTORIES,
      filesystem,
      usage,
      quota: {
        settings,
        overQuota,
        quotaRemainingBytes: quotaRemainingBig !== null ? safeBigIntToNumber(quotaRemainingBig).num : null,
        diskWritableBytes: diskWritableBig !== null ? safeBigIntToNumber(diskWritableBig).num : null,
        effectiveWritableBytes: effectiveWritableBig !== null ? safeBigIntToNumber(effectiveWritableBig).num : null,
        inFlightReservedBytes: safeBigIntToNumber(reservedBig).num,
      },
      backup: this.computeBackupCompatibility(usage),
      suspendedGrantsCount: this.countSuspendedGrants(),
    };
  }

  private buildEntryInfo(
    name: string,
    relPath: string,
    st: Stats,
    realStorageRoot: string,
    realFullOrUndefined?: string,
  ): StorageEntryInfo {
    const isRootLevel = !relPath.includes("/");
    const protectedDir = isRootLevel && isProtectedDefaultDir(name);

    if (isInternalUploadTempName(name)) {
      return {
        name,
        path: relPath,
        type: "unsafe",
        size: null,
        sizeState: "unknown",
        mtime: st.mtime ? st.mtime.toISOString() : null,
        protected: false,
        unsafeReason: "untrusted_temp",
      };
    }

    const cls = classifyFsStats(st);
    if (cls.kind === "unsafe") {
      return {
        name,
        path: relPath,
        type: "unsafe",
        size: null,
        sizeState: "unknown",
        mtime: st.mtime ? st.mtime.toISOString() : null,
        protected: false,
        unsafeReason: cls.reason,
      };
    }

    if (cls.kind === "directory") {
      if (realFullOrUndefined) {
        const containment = checkRealPathContainment(realStorageRoot, realFullOrUndefined);
        if (!containment.inside || containment.isRoot) {
          return {
            name,
            path: relPath,
            type: "unsafe",
            size: null,
            sizeState: "unknown",
            mtime: st.mtime ? st.mtime.toISOString() : null,
            protected: false,
            unsafeReason: "symlink",
          };
        }
      }
      const snap = this.usageSnapshot;
      const knownBytes = snap?.complete ? snap.directoryBytes.get(relPath) : undefined;
      return {
        name,
        path: relPath,
        type: "directory",
        size: knownBytes !== undefined ? safeBigIntToNumber(knownBytes).num : null,
        sizeState: knownBytes !== undefined ? "known" : this.activeScanPromise ? "pending" : "unknown",
        mtime: st.mtime ? st.mtime.toISOString() : null,
        protected: protectedDir,
        ...(protectedDir ? { description: DEFAULT_STORAGE_DIRECTORY_DESCRIPTIONS[name] } : {}),
      };
    }

    return {
      name,
      path: relPath,
      type: "file",
      size: st.size,
      sizeState: "known",
      mtime: st.mtime ? st.mtime.toISOString() : null,
      protected: false,
    };
  }

  async listDirectory(rawPath = "", options: StorageListOptions = {}): Promise<StorageListResult> {
    assertNoForbiddenIdentityKeys(options);
    const realRoot = await this.initialize();
    if (!this.usageSnapshot && this.activeScanPromise) {
      await Promise.race([
        this.activeScanPromise.catch(() => {}),
        new Promise<void>((resolveTimer) => {
          const timer = setTimeout(resolveTimer, 60);
          timer.unref?.();
        }),
      ]);
    }
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: true });
    const realDir = await walkVerifiedDirectorySegments(realRoot, parsed.segments, {
      missingAs: "DIRECTORY_NOT_FOUND",
    });

    const offset =
      options.offset !== undefined ? validateNonNegativeSafeInt(options.offset, "分页偏移 offset", 0) : 0;
    const rawLimit =
      options.limit !== undefined ? validateNonNegativeSafeInt(options.limit, "分页数量 limit", 1) : DEFAULT_LIST_LIMIT;
    const limit = Math.min(rawLimit, MAX_LIST_LIMIT);
    const sort: StorageSortField =
      options.sort === "size" || options.sort === "mtime" || options.sort === "type" ? options.sort : "name";
    const order: StorageSortOrder = options.order === "desc" ? "desc" : "asc";

    let names: string[];
    try {
      names = await readdir(realDir);
    } catch (error) {
      throw mapSystemStorageError(error, "directory");
    }

    const entries: StorageEntryInfo[] = [];
    for (const name of names) {
      if (options.signal?.aborted) {
        throw new StorageError("STORAGE_UNAVAILABLE", 400, "目录读取已取消。");
      }
      // Hide Storage-owned active temp files and internal cross-mount staging dir from ordinary listing.
      if ((parsed.isRoot && name === INTERNAL_STORAGE_STAGING_DIR) || this.isOwnedActiveTemp(parsed.normalized, name)) {
        continue;
      }
      const entryRel = parsed.isRoot ? name : `${parsed.normalized}/${name}`;
      const fullPath = join(realDir, name);
      let st: Stats;
      try {
        st = await lstat(fullPath);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code === "ENOENT") continue;
        throw mapSystemStorageError(error, "general");
      }

      let realChildDir: string | undefined;
      if (!st.isSymbolicLink() && st.isDirectory()) {
        try {
          realChildDir = await realpath(fullPath);
        } catch {
          // Handled as unsafe if realpath fails.
        }
      }
      entries.push(this.buildEntryInfo(name, entryRel, st, realRoot, realChildDir));
    }

    const dirRank = (t: StorageEntryInfo["type"]): number => (t === "directory" ? 0 : t === "file" ? 1 : 2);
    const factor = order === "desc" ? -1 : 1;

    entries.sort((a, b) => {
      // Directories stay grouped before files unless explicitly sorting by mtime? Keeping directories first matches standard file managers unless sorting by type.
      if (sort !== "type" && a.type !== b.type && (a.type === "directory" || b.type === "directory")) {
        return dirRank(a.type) - dirRank(b.type);
      }
      if (sort === "type") {
        const rDiff = dirRank(a.type) - dirRank(b.type);
        if (rDiff !== 0) return rDiff * factor;
        const extA = a.type === "file" ? (a.name.split(".").pop() ?? "").toLowerCase() : "";
        const extB = b.type === "file" ? (b.name.split(".").pop() ?? "").toLowerCase() : "";
        const extCmp = extA.localeCompare(extB, "zh-CN");
        if (extCmp !== 0) return extCmp * factor;
      } else if (sort === "size") {
        const sA = a.size ?? -1;
        const sB = b.size ?? -1;
        if (sA !== sB) return (sA - sB) * factor;
      } else if (sort === "mtime") {
        const tA = a.mtime ? Date.parse(a.mtime) : 0;
        const tB = b.mtime ? Date.parse(b.mtime) : 0;
        if (tA !== tB) return (tA - tB) * factor;
      }
      return a.name.localeCompare(b.name, "zh-CN", { numeric: true }) * factor;
    });

    const total = entries.length;
    const paged = entries.slice(offset, offset + limit);
    const parentPath = parsed.isRoot
      ? null
      : parsed.segments.length === 1
        ? ""
        : parsed.segments.slice(0, -1).join("/");

    return {
      path: parsed.normalized,
      breadcrumbs: buildBreadcrumbs(parsed.normalized),
      parentPath,
      entries: paged,
      total,
      offset,
      limit,
      hasMore: offset + paged.length < total,
      sort,
      order,
    };
  }

  async statItem(rawPath: string): Promise<StorageEntryInfo> {
    const realRoot = await this.initialize();
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: true });
    if (parsed.isRoot) {
      const st = await lstat(realRoot);
      const snap = this.usageSnapshot;
      return {
        name: "storage",
        path: "",
        type: "directory",
        size: snap?.complete ? safeBigIntToNumber(snap.totalBytesBig).num : null,
        sizeState: snap?.complete ? "known" : "unknown",
        mtime: st.mtime ? st.mtime.toISOString() : null,
        protected: true,
      };
    }

    const parentSegments = parsed.segments.slice(0, -1);
    const leafName = parsed.segments[parsed.segments.length - 1]!;
    const realParent = await walkVerifiedDirectorySegments(realRoot, parentSegments, {
      missingAs: "DIRECTORY_NOT_FOUND",
    });
    const fullPath = join(realParent, leafName);
    let st: Stats;
    try {
      st = await lstat(fullPath);
    } catch (error) {
      throw mapSystemStorageError(error, "general");
    }

    let realDir: string | undefined;
    if (!st.isSymbolicLink() && st.isDirectory()) {
      realDir = await realpath(fullPath);
    }
    const info = this.buildEntryInfo(leafName, parsed.normalized, st, realRoot, realDir);
    if (info.type === "unsafe") {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标节点是不受支持的链接、多硬链接或特殊文件。");
    }
    return info;
  }

  private runWriteExclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new StorageError("UPLOAD_INTERRUPTED", 400, "操作在排队阶段已取消。"));
        return;
      }

      let abortedWhileQueued = false;
      const onAbort = () => {
        abortedWhileQueued = true;
        rejectPromise(new StorageError("UPLOAD_INTERRUPTED", 400, "操作在等待写入锁时已取消。"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const task = async () => {
        signal?.removeEventListener("abort", onAbort);
        if (abortedWhileQueued || signal?.aborted) {
          return;
        }
        try {
          const result = await fn();
          resolvePromise(result);
        } catch (error) {
          rejectPromise(error);
        }
      };

      const next = this.writeQueueTail.then(task, task);
      this.writeQueueTail = next.then(
        () => undefined,
        () => undefined,
      );
    });
  }

  private async ensureQuotaAllowsMetadataOrDirWrite(realRoot: string): Promise<void> {
    const settings = this.config.settings;
    const fsCap = await this.readStatfsBigInt(realRoot);
    if (fsCap.ok && fsCap.availableBig <= BigInt(settings.minFreeDiskBytes)) {
      throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "所在文件系统剩余空间已低于最小预留安全阈值。");
    }
    if (settings.quotaEnabled) {
      if (!this.usageSnapshot || !this.usageSnapshot.complete || this.scanStatus !== "idle") {
        await this.performUsageScan(realRoot);
      }
      if (this.usageSnapshot && this.usageSnapshot.totalBytesBig > BigInt(settings.quotaBytes)) {
        throw new StorageError("STORAGE_QUOTA_EXCEEDED", 507, "当前 Storage 已超出配额上限，请先清理空间后再创建新资源。");
      }
      if (!this.usageSnapshot || !this.usageSnapshot.complete) {
        const reasonMsg = this.lastScanError?.message ?? "存储目录占用扫描不完整。";
        throw new StorageError(
          "STORAGE_SCAN_FAILED",
          503,
          `${reasonMsg}启用配额期间拒绝使用低估或不完整的占用统计放行写入。`,
        );
      }
    }
  }

  async createDirectory(rawPath: string, actor = "user", privateOwner?: string): Promise<StorageEntryInfo> {
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: false });
    return await this.runWriteExclusive(async () => {
      const realRoot = await this.initialize();
      await this.ensureQuotaAllowsMetadataOrDirWrite(realRoot);

      let currentDir = realRoot;
      let currentRel = "";
      let createdLeaf = false;
      let createdCount = 0;

      for (let i = 0; i < parsed.segments.length; i++) {
        const seg = parsed.segments[i]!;
        const nextRel = currentRel ? `${currentRel}/${seg}` : seg;
        const candidate = join(currentDir, seg);
        const isLeaf = i === parsed.segments.length - 1;

        let st: Stats | null = null;
        try {
          st = await lstat(candidate);
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
          if (code !== "ENOENT") {
            throw mapSystemStorageError(error, "directory");
          }
        }

        if (st) {
          const cls = classifyFsStats(st);
          if (cls.kind === "unsafe") {
            throw new StorageError("UNSAFE_FILE_TYPE", 422, "路径中存在不受支持的符号链接或特殊文件。");
          }
          if (cls.kind !== "directory") {
            throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名文件已存在，无法创建目录。");
          }
          if (isLeaf && createdCount === 0) {
            throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名目录已存在。");
          }
          const realNext = await realpath(candidate);
          const check = checkRealPathContainment(realRoot, realNext);
          if (!check.inside || check.isRoot) {
            throw new StorageError("UNSAFE_FILE_TYPE", 422, "目录路径越出安全边界。");
          }
          currentDir = realNext;
          currentRel = nextRel;
          continue;
        }

        try {
          await mkdir(candidate, { mode: 0o700 });
        } catch (error) {
          throw mapSystemStorageError(error, "directory");
        }
        createdCount++;
        if (isLeaf) createdLeaf = true;

        const postStat = await lstat(candidate);
        if (classifyFsStats(postStat).kind !== "directory") {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "新创建的目录类型校验未通过。");
        }
        const realNext = await realpath(candidate);
        const check = checkRealPathContainment(realRoot, realNext);
        if (!check.inside || check.isRoot) {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "新创建的目录越出安全边界。");
        }

        // Register fresh identity for custom root-level directories (ungranted by default).
        if (i === 0 && !isProtectedDefaultDir(seg)) {
          this.invalidateDirectoryGrantsByName(seg);
          this.config.directoryRegistry[seg] = {
            id: randomUUID(),
            createdAt: new Date().toISOString(),
            dev: postStat.dev,
            ino: postStat.ino,
            birthtimeMs: postStat.birthtimeMs,
          };
          if (privateOwner && isLeaf) {
            this.config.starcoreGrants[privateOwner] ??= {};
            this.config.starcoreGrants[privateOwner]![seg] = {
              directoryId: this.config.directoryRegistry[seg]!.id,
              read: true, write: true, delete: true, updatedAt: new Date().toISOString(),
            };
          }
          await this.savePersistedConfig();
        }

        if (this.usageSnapshot?.complete) {
          this.usageSnapshot.directoryBytes.set(nextRel, 0n);
          if (i === 0) {
            this.usageSnapshot.rootStats.set(seg, { bytesBig: 0n, fileCount: 0, directoryCount: 0 });
            this.usageSnapshot.directoryCount += 1;
          } else {
            this.applyIncrementalDelta(currentRel, 0n, 0, 1);
          }
        } else {
          this.markUsageStale();
        }

        currentDir = realNext;
        currentRel = nextRel;
      }

      if (!createdLeaf && createdCount === 0) {
        throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名目录已存在。");
      }

      const finalStat = await lstat(currentDir);
      const topSeg = parsed.segments[0]!;
      if (this.computeActiveSandboxGrantedRootDirs().has(topSeg)) {
        await this.aclController.grantSubtree(realRoot, join(realRoot, topSeg)).catch(() => {});
      }
      this.logs.write("INFO", "storage", "已创建存储目录。", { code: "MKDIR", scope: actor });
      return this.buildEntryInfo(
        parsed.segments[parsed.segments.length - 1]!,
        parsed.normalized,
        finalStat,
        realRoot,
        currentDir,
      );
    });
  }

  async uploadStream(
    rawParentDir: string,
    rawFileName: string,
    source: NodeJS.ReadableStream | WebReadableStream<Uint8Array> | AsyncIterable<Uint8Array | Buffer>,
    options: UploadStreamOptions = {},
  ): Promise<StorageEntryInfo> {
    assertNoForbiddenIdentityKeys(options);
    const parentParsed = parseStorageRelativePath(rawParentDir, { allowRoot: true });
    const fileName = validateStorageEntryName(rawFileName);
    const targetRelPath = parentParsed.isRoot ? fileName : `${parentParsed.normalized}/${fileName}`;
    const overwrite = Boolean(options.overwrite);
    const actor = options.actor ?? "user";

    if (options.declaredLength !== undefined) {
      if (
        typeof options.declaredLength !== "number" ||
        !Number.isFinite(options.declaredLength) ||
        !Number.isSafeInteger(options.declaredLength) ||
        options.declaredLength < 0
      ) {
        throw new StorageError("INVALID_INPUT", 400, "声明的文件大小无效。");
      }
    }

    return await this.runWriteExclusive(async () => {
      const realRoot = await this.initialize();
      const settings = this.config.settings;

      if (options.declaredLength !== undefined && options.declaredLength > settings.maxFileBytes) {
        throw new StorageError("FILE_TOO_LARGE", 413, "文件大小超出单文件最大限制。");
      }

      const realParent = await walkVerifiedDirectorySegments(realRoot, parentParsed.segments, {
        missingAs: "DIRECTORY_NOT_FOUND",
      });

      const targetPath = join(realParent, fileName);
      try {
        const preTarget = await lstat(targetPath);
        const cls = classifyFsStats(preTarget);
        if (cls.kind === "unsafe") {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标位置存在不受支持的链接或特殊文件，拒绝覆盖。");
        }
        if (cls.kind === "directory") {
          throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名目录已存在，不能覆盖为普通文件。");
        }
        if (!overwrite) {
          throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名文件已存在，请确认覆盖或重命名后再上传。");
        }
      } catch (error) {
        if (error instanceof StorageError) throw error;
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "ENOENT") {
          throw mapSystemStorageError(error, "file");
        }
      }

      // Never rely solely on stale cache for quota enforcement.
      if (settings.quotaEnabled) {
        if (!this.usageSnapshot || !this.usageSnapshot.complete || this.scanStatus !== "idle") {
          await this.performUsageScan(realRoot);
        }
      }

      const currentUsedBig = this.usageSnapshot ? this.usageSnapshot.totalBytesBig : 0n;
      const quotaBig = BigInt(settings.quotaBytes);
      const maxFileBig = BigInt(settings.maxFileBytes);
      const minFreeBig = BigInt(settings.minFreeDiskBytes);

      if (settings.quotaEnabled) {
        if (currentUsedBig > quotaBig) {
          throw new StorageError(
            "STORAGE_QUOTA_EXCEEDED",
            507,
            "当前 Storage 已超出配额上限，请先删除或清理文件后再上传。",
          );
        }
        if (!this.usageSnapshot || !this.usageSnapshot.complete) {
          const reasonMsg = this.lastScanError?.message ?? "存储目录占用扫描不完整。";
          throw new StorageError(
            "STORAGE_SCAN_FAILED",
            503,
            `${reasonMsg}启用配额期间拒绝使用低估或不完整的占用统计放行写入。`,
          );
        }
        if (options.declaredLength !== undefined && currentUsedBig + BigInt(options.declaredLength) > quotaBig) {
          throw new StorageError(
            "STORAGE_QUOTA_EXCEEDED",
            507,
            "上传该文件将超出 Storage 配额上限。",
          );
        }
      }

      const initialFs = await this.readStatfsBigInt(realRoot);
      if (initialFs.ok) {
        const neededBig = BigInt(options.declaredLength ?? 0);
        if (
          initialFs.availableBig < minFreeBig + neededBig ||
          (options.declaredLength === undefined && initialFs.availableBig <= minFreeBig)
        ) {
          throw new StorageError(
            "DISK_SPACE_INSUFFICIENT",
            507,
            "所在文件系统可用空间不足（需保留最小磁盘预留空间）。",
          );
        }
      }

      const tempId = randomUUID();
      const tempName = `${INTERNAL_UPLOAD_TEMP_PREFIX}${tempId}.tmp`;
      // Stage in-flight upload temp files outside storage/ inside data/upload-staging/ whenever available
      // (even if data/ and storage/ are on different mount points!), so read-only Sandbox bind mounts of
      // storage/<dir> NEVER see partial or unpublished upload temp files.
      let useStaging = false;
      let crossMountStaging = false;
      let tempDir = realParent;
      const realStaging = await this.ensureUploadStagingDir();
      if (realStaging) {
        try {
          const [stagingStat, parentStat] = await Promise.all([lstat(realStaging), lstat(realParent)]);
          useStaging = true;
          tempDir = realStaging;
          crossMountStaging = stagingStat.dev !== parentStat.dev;
        } catch {
          useStaging = false;
        }
      }

      if (useStaging && realStaging) {
        const stagingFs = await this.readStatfsBigInt(realStaging);
        if (stagingFs.ok) {
          const neededBig = BigInt(options.declaredLength ?? 0);
          if (
            stagingFs.availableBig < minFreeBig + neededBig ||
            (options.declaredLength === undefined && stagingFs.availableBig <= minFreeBig)
          ) {
            throw new StorageError(
              "DISK_SPACE_INSUFFICIENT",
              507,
              "上传暂存目录所在文件系统可用空间不足（需保留最小磁盘预留空间）。",
            );
          }
        }
      }

      const tempPath = join(tempDir, tempName);
      let localStagePath: string | null = null;
      let localStageHandle: FileHandle | undefined;
      const intentAtMs = Date.now();
      const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;

      const tempRecord: ActiveUploadTempRecord = {
        id: tempId,
        tempName,
        parentRelPath: parentParsed.normalized,
        inStaging: useStaging,
        createdAt: new Date(intentAtMs).toISOString(),
        state: "opening",
        intentAtMs,
        ...(currentUid !== undefined ? { uid: currentUid } : {}),
      };
      this.activeTemps.set(tempId, tempRecord);
      await this.saveUploadJournal();

      const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
      let tempHandle: FileHandle | undefined;
      let tempCreated = false;
      let published = false;
      let writtenBig = 0n;
      let bytesSinceStatfs = 0n;

      try {
        this.inFlightReservedBig = BigInt(options.declaredLength ?? 0);
        try {
          tempHandle = await open(
            tempPath,
            fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollowFlag,
            0o600,
          );
          tempCreated = true;
        } catch (error) {
          throw mapSystemStorageError(error, "file");
        }

        const createdTempStat = await tempHandle.stat();
        if (classifyFsStats(createdTempStat).kind !== "file") {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "新建临时上传文件类型异常。");
        }
        tempRecord.state = "created";
        tempRecord.dev = createdTempStat.dev;
        tempRecord.ino = createdTempStat.ino;
        tempRecord.birthtimeMs = createdTempStat.birthtimeMs;
        if (typeof process.getuid === "function") {
          tempRecord.uid = createdTempStat.uid;
        }
        await this.saveUploadJournal();

        for await (const rawChunk of toNodeAsyncIterable(source)) {
          if (options.signal?.aborted) {
            throw new StorageError("UPLOAD_INTERRUPTED", 400, "文件上传已取消或连接中断。");
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (chunk.byteLength === 0) continue;

          const chunkBig = BigInt(chunk.byteLength);
          const nextWrittenBig = writtenBig + chunkBig;

          if (nextWrittenBig > maxFileBig) {
            throw new StorageError("FILE_TOO_LARGE", 413, "上传数据实际大小超出单文件最大限制。");
          }
          if (settings.quotaEnabled && currentUsedBig + nextWrittenBig > quotaBig) {
            throw new StorageError("STORAGE_QUOTA_EXCEEDED", 507, "上传过程中超出 Storage 配额限制。");
          }

          const declaredBig = BigInt(options.declaredLength ?? 0);
          this.inFlightReservedBig = nextWrittenBig > declaredBig ? nextWrittenBig : declaredBig;

          if (writtenBig === 0n || bytesSinceStatfs + chunkBig >= STATFS_CHECK_INTERVAL_BYTES || this.hasCustomStatfs) {
            const liveFs = await this.readStatfsBigInt(realRoot);
            if (liveFs.ok && liveFs.availableBig < minFreeBig + chunkBig) {
              throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "写入过程中所在文件系统可用空间不足。");
            }
            if (useStaging && realStaging) {
              const liveStageFs = await this.readStatfsBigInt(realStaging);
              if (liveStageFs.ok && liveStageFs.availableBig < minFreeBig + chunkBig) {
                throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "写入过程中上传暂存文件系统可用空间不足。");
              }
            }
            bytesSinceStatfs = 0n;
          } else {
            bytesSinceStatfs += chunkBig;
          }

          let offset = 0;
          while (offset < chunk.byteLength) {
            if (options.signal?.aborted) {
              throw new StorageError("UPLOAD_INTERRUPTED", 400, "文件上传已取消或连接中断。");
            }
            try {
              const { bytesWritten } = await tempHandle.write(chunk, offset, chunk.byteLength - offset);
              if (bytesWritten <= 0) {
                throw new StorageError("STORAGE_UNAVAILABLE", 503, "临时文件写入提前终止。");
              }
              offset += bytesWritten;
            } catch (error) {
              throw mapSystemStorageError(error, "file");
            }
          }

          writtenBig = nextWrittenBig;
          options.onProgress?.(Number(writtenBig));
        }

        if (options.signal?.aborted) {
          throw new StorageError("UPLOAD_INTERRUPTED", 400, "文件上传在提交前已取消。");
        }

        const postTempStat = await tempHandle.stat();
        if (classifyFsStats(postTempStat).kind !== "file") {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "临时上传文件类型复核失败。");
        }
        await tempHandle.sync();
        await tempHandle.close();
        tempHandle = undefined;

        const finalFs = await this.readStatfsBigInt(realRoot);
        if (finalFs.ok && finalFs.availableBig < minFreeBig) {
          throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "文件写入后剩余磁盘空间低于最小安全预留值，已回滚。");
        }

        const recheckedParent = await walkVerifiedDirectorySegments(realRoot, parentParsed.segments, {
          missingAs: "DIRECTORY_NOT_FOUND",
        });
        if (recheckedParent !== realParent) {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "上传期间目标上级目录发生变化，已拒绝发布文件。");
        }

        let replacedExisting = false;
        let replacedOldBytesBig = 0n;
        try {
          const preCommitTarget = await lstat(targetPath);
          const cls = classifyFsStats(preCommitTarget);
          if (cls.kind === "unsafe") {
            throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标位置存在不受支持的链接或特殊文件。");
          }
          if (cls.kind === "directory") {
            throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名目录已存在，拒绝覆盖。");
          }
          if (!overwrite) {
            throw new StorageError("TARGET_ALREADY_EXISTS", 409, "同名文件已存在，拒绝覆盖。");
          }
          const realExisting = await realpath(targetPath);
          const check = checkRealPathContainment(realRoot, realExisting);
          if (!check.inside || check.isRoot) {
            throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标文件越出安全边界。");
          }
          replacedExisting = true;
          replacedOldBytesBig = BigInt(preCommitTarget.size);
        } catch (error) {
          if (error instanceof StorageError) throw error;
          const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
          if (code !== "ENOENT") {
            throw mapSystemStorageError(error, "file");
          }
        }

        const assertCommitAllowed = () => {
          if (options.signal?.aborted) {
            throw new StorageError("UPLOAD_INTERRUPTED", 400, "文件上传在提交前已取消。");
          }
        };
        try {
          assertCommitAllowed();
          if (options.actor?.startsWith("starcore:") && !this.customRename) renameSync(tempPath, targetPath);
          else await this.renameFn(tempPath, targetPath);
          published = true;
        } catch (error) {
          const errCode =
            error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
          if (errCode !== "EXDEV") {
            throw mapSystemStorageError(error, "file");
          }

          // Cross-filesystem safe commit (data/upload-staging -> storage/.stardust-staging -> atomic rename to targetPath):
          // Never touches or truncates existing targetPath on mid-copy failure, and never exposes partial files in storage/<dir>!
          const realLocalStageDir = await this.ensureStorageLocalStagingDir(realRoot);
          localStagePath = join(realLocalStageDir, tempName);
          tempRecord.localStageTempName = tempName;
          await this.saveUploadJournal();

          let srcReadHandle: FileHandle | undefined;
          try {
            localStageHandle = await open(
              localStagePath,
              fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollowFlag,
              0o600,
            );
            const lst = await localStageHandle.stat();
            tempRecord.localStageIno = lst.ino;
            tempRecord.localStageDev = lst.dev;
            await this.saveUploadJournal();

            srcReadHandle = await open(tempPath, fsConstants.O_RDONLY | noFollowFlag);
            const copyBuf = Buffer.allocUnsafe(128 * 1024);
            let copiedBig = 0n;
            while (true) {
              if (options.signal?.aborted) {
                throw new StorageError("UPLOAD_INTERRUPTED", 400, "跨文件系统提交期间上传已取消。");
              }
              const { bytesRead } = await srcReadHandle.read(copyBuf, 0, copyBuf.byteLength, null);
              if (bytesRead === 0) break;
              const liveTargetFs = await this.readStatfsBigInt(realRoot);
              if (liveTargetFs.ok && liveTargetFs.availableBig < minFreeBig + BigInt(bytesRead)) {
                throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "跨卷复制过程中目标文件系统可用空间不足。");
              }
              let wOff = 0;
              while (wOff < bytesRead) {
                const { bytesWritten } = await localStageHandle.write(copyBuf, wOff, bytesRead - wOff);
                if (bytesWritten <= 0) {
                  throw new StorageError("STORAGE_UNAVAILABLE", 503, "跨卷暂存文件写入提前终止。");
                }
                wOff += bytesWritten;
              }
              copiedBig += BigInt(bytesRead);
            }
            if (copiedBig !== writtenBig) {
              throw new StorageError("STORAGE_UNAVAILABLE", 503, "跨卷暂存文件字节校验不一致，已回滚。");
            }
            await localStageHandle.sync();
            await localStageHandle.close();
            localStageHandle = undefined;
            await srcReadHandle.close();
            srcReadHandle = undefined;

            const postCopyFs = await this.readStatfsBigInt(realRoot);
            if (postCopyFs.ok && postCopyFs.availableBig < minFreeBig) {
              throw new StorageError("DISK_SPACE_INSUFFICIENT", 507, "跨卷写入后目标磁盘空间低于最小预留阈值，已回滚。");
            }

            assertCommitAllowed();
            if (options.actor?.startsWith("starcore:") && !this.customRename) renameSync(localStagePath, targetPath);
            else await this.renameFn(localStagePath, targetPath);
            published = true;
            localStagePath = null;
            await unlink(tempPath).catch(() => {});
            await rmdir(realLocalStageDir).catch(() => {});
          } catch (copyErr) {
            if (srcReadHandle) await srcReadHandle.close().catch(() => {});
            throw mapSystemStorageError(copyErr, "file");
          }
        }

        this.activeTemps.delete(tempId);
        await this.saveUploadJournal().catch(() => {});

        const finalStat = await lstat(targetPath);
        if (!parentParsed.isRoot) {
          const topRootDir = parentParsed.segments[0]!;
          if (this.computeActiveSandboxGrantedRootDirs().has(topRootDir)) {
            await this.aclController.grantSubtree(realRoot, targetPath).catch(() => {});
          }
        }
        this.applyIncrementalDelta(
          parentParsed.normalized,
          writtenBig - replacedOldBytesBig,
          replacedExisting ? 0 : 1,
          0,
        );

        this.logs.write("INFO", "storage", "已完成存储文件写入。", {
          code: replacedExisting ? "UPLOAD_REPLACED" : "UPLOAD_CREATED",
          scope: actor,
        });

        return this.buildEntryInfo(fileName, targetRelPath, finalStat, realRoot);
      } catch (error) {
        if (options.signal?.aborted && !(error instanceof StorageError && error.code === "UPLOAD_INTERRUPTED")) {
          const abortedErr = new StorageError("UPLOAD_INTERRUPTED", 400, "文件上传已取消或连接中断。");
          this.logs.write("WARN", "storage", "文件上传已中断并清理临时文件。", { code: "UPLOAD_INTERRUPTED", scope: actor });
          throw abortedErr;
        }
        const mapped = mapSystemStorageError(error, "file");
        this.logs.write("WARN", "storage", "文件写入未完成。", {
          code: mapped.code,
          scope: actor,
        });
        throw mapped;
      } finally {
        this.inFlightReservedBig = 0n;
        if (tempHandle) {
          await tempHandle.close().catch(() => {});
        }
        if (localStageHandle) {
          await localStageHandle.close().catch(() => {});
        }
        if (!published) {
          if (localStagePath) {
            await unlink(localStagePath).catch(() => {});
            await rmdir(join(realRoot, INTERNAL_STORAGE_STAGING_DIR)).catch(() => {});
          }
          if (tempCreated) {
            try {
              const st = await lstat(tempPath);
              if (this.matchesOwnedTempMetadata(tempRecord, st)) {
                await unlink(tempPath);
              }
            } catch {
              // Ignore if temp file was already absent.
            }
          }
          this.activeTemps.delete(tempId);
          await this.saveUploadJournal().catch(() => {});
        }
      }
    }, options.signal);
  }

  async openDownloadStream(
    rawPath: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ stream: NodeJS.ReadableStream; info: StorageEntryInfo }> {
    assertNoForbiddenIdentityKeys(options);
    const realRoot = await this.initialize();
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: false });
    const parentSegments = parsed.segments.slice(0, -1);
    const fileName = parsed.segments[parsed.segments.length - 1]!;
    const realParent = await walkVerifiedDirectorySegments(realRoot, parentSegments, {
      missingAs: "FILE_NOT_FOUND",
    });

    const { handle, stats } = await openVerifiedRegularFileForRead(realRoot, realParent, fileName);
    const stream = handle.createReadStream({ autoClose: true });

    if (options.signal) {
      const sig = options.signal;
      if (sig.aborted) {
        stream.destroy(new StorageError("STORAGE_UNAVAILABLE", 400, "读取流已取消。"));
      } else {
        const onAbort = () => {
          stream.destroy(new StorageError("STORAGE_UNAVAILABLE", 400, "读取流已取消。"));
        };
        sig.addEventListener("abort", onAbort, { once: true });
        stream.once("close", () => {
          sig.removeEventListener("abort", onAbort);
        });
      }
    }

    return {
      stream,
      info: this.buildEntryInfo(fileName, parsed.normalized, stats, realRoot),
    };
  }

  async renameItem(rawPath: string, rawNewName: string, actor = "user"): Promise<StorageEntryInfo> {
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: false });
    const newName = validateStorageEntryName(rawNewName);

    if (parsed.segments.length === 1 && isProtectedDefaultDir(parsed.segments[0]!)) {
      throw new StorageError("PROTECTED_DIRECTORY", 403, "默认根级资源目录受保护，不允许重命名。");
    }

    const oldName = parsed.segments[parsed.segments.length - 1]!;
    if (oldName === newName) {
      return await this.statItem(parsed.normalized);
    }

    const parentSegments = parsed.segments.slice(0, -1);
    const parentRel = parentSegments.join("/");
    const targetRel = parentRel ? `${parentRel}/${newName}` : newName;

    return await this.runWriteExclusive(async () => {
      const realRoot = await this.initialize();
      const realParent = await walkVerifiedDirectorySegments(realRoot, parentSegments, {
        missingAs: "DIRECTORY_NOT_FOUND",
      });

      const sourceFull = join(realParent, oldName);
      const targetFull = join(realParent, newName);

      let srcStat: Stats;
      try {
        srcStat = await lstat(sourceFull);
      } catch (error) {
        throw mapSystemStorageError(error, "general");
      }
      const srcCls = classifyFsStats(srcStat);
      if (srcCls.kind === "unsafe") {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "拒绝重命名符号链接、多硬链接或特殊文件。");
      }
      const realSource = await realpath(sourceFull);
      const srcContainment = checkRealPathContainment(realRoot, realSource);
      if (!srcContainment.inside || srcContainment.isRoot) {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "源路径越出安全边界。");
      }

      try {
        await lstat(targetFull);
        throw new StorageError("TARGET_ALREADY_EXISTS", 409, "目标名称已被占用。");
      } catch (error) {
        if (error instanceof StorageError) throw error;
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "ENOENT") {
          throw mapSystemStorageError(error, "general");
        }
      }

      try {
        await rename(sourceFull, targetFull);
      } catch (error) {
        throw mapSystemStorageError(error, "general");
      }

      const finalStat = await lstat(targetFull);
      let realTargetDir: string | undefined;
      if (srcCls.kind === "directory") {
        realTargetDir = await realpath(targetFull);
        // Custom root directory rename invalidates old directory grants and registers new ungranted directoryId!
        if (parsed.segments.length === 1) {
          const hadGrants = this.hasGrantsForDirectory(oldName);
          this.invalidateDirectoryGrantsByName(oldName);
          this.config.directoryRegistry[newName] = {
            id: randomUUID(),
            createdAt: new Date().toISOString(),
            dev: finalStat.dev,
            ino: finalStat.ino,
            birthtimeMs: finalStat.birthtimeMs,
          };
          await this.savePersistedConfig();
          if (hadGrants) {
            await this.syncCrossAccountSandboxAcls(realRoot).catch(() => {});
            await this.notifySandboxGrantsChanged({
              reason: `根目录 ${oldName} 已重命名为 ${newName}，原有挂载授权已自动撤销。`,
            });
          }
        }
        this.markUsageStale();
        void this.rescan().catch(() => {});
      }

      this.logs.write("INFO", "storage", "已重命名存储条目。", { code: "RENAME", scope: actor });
      return this.buildEntryInfo(newName, targetRel, finalStat, realRoot, realTargetDir);
    });
  }

  async moveItem(
    rawSourcePath: string,
    rawTargetDir: string,
    rawNewName?: string,
    actor = "user",
  ): Promise<StorageEntryInfo> {
    const sourceParsed = parseStorageRelativePath(rawSourcePath, { allowRoot: false });
    const targetDirParsed = parseStorageRelativePath(rawTargetDir, { allowRoot: true });

    if (sourceParsed.segments.length === 1 && isProtectedDefaultDir(sourceParsed.segments[0]!)) {
      throw new StorageError("PROTECTED_DIRECTORY", 403, "默认根级资源目录受保护，不允许移动。");
    }

    const sourceLeaf = sourceParsed.segments[sourceParsed.segments.length - 1]!;
    const finalName = rawNewName !== undefined ? validateStorageEntryName(rawNewName) : sourceLeaf;
    const targetRel = targetDirParsed.isRoot ? finalName : `${targetDirParsed.normalized}/${finalName}`;

    if (targetRel === sourceParsed.normalized) {
      throw new StorageError("INVALID_STORAGE_PATH", 400, "源路径与目标路径相同。");
    }
    if (
      targetDirParsed.normalized === sourceParsed.normalized ||
      targetDirParsed.normalized.startsWith(`${sourceParsed.normalized}/`) ||
      targetRel.startsWith(`${sourceParsed.normalized}/`)
    ) {
      throw new StorageError("INVALID_STORAGE_PATH", 400, "不能将目录移动到其自身或下级子目录中。");
    }

    const sourceParentSegments = sourceParsed.segments.slice(0, -1);

    return await this.runWriteExclusive(async () => {
      const realRoot = await this.initialize();
      const realSourceParent = await walkVerifiedDirectorySegments(realRoot, sourceParentSegments, {
        missingAs: "DIRECTORY_NOT_FOUND",
      });
      const realTargetDir = await walkVerifiedDirectorySegments(realRoot, targetDirParsed.segments, {
        missingAs: "DIRECTORY_NOT_FOUND",
      });

      const sourceFull = join(realSourceParent, sourceLeaf);
      const targetFull = join(realTargetDir, finalName);

      let srcStat: Stats;
      try {
        srcStat = await lstat(sourceFull);
      } catch (error) {
        throw mapSystemStorageError(error, "general");
      }

      const srcCls = classifyFsStats(srcStat);
      if (srcCls.kind === "unsafe") {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "拒绝移动符号链接、多硬链接或特殊文件。");
      }

      const realSource = await realpath(sourceFull);
      const srcContainment = checkRealPathContainment(realRoot, realSource);
      if (!srcContainment.inside || srcContainment.isRoot) {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "源路径越出安全边界。");
      }

      // Also prevent moving a directory into its own realpath descendant.
      if (srcCls.kind === "directory") {
        const descendantCheck = checkRealPathContainment(realSource, realTargetDir);
        if (descendantCheck.inside) {
          throw new StorageError("INVALID_STORAGE_PATH", 400, "不能将目录移动到其自身或下级子目录中。");
        }
      }

      try {
        await lstat(targetFull);
        throw new StorageError("TARGET_ALREADY_EXISTS", 409, "目标目录中已存在同名文件或目录。");
      } catch (error) {
        if (error instanceof StorageError) throw error;
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code !== "ENOENT") {
          throw mapSystemStorageError(error, "general");
        }
      }

      try {
        await rename(sourceFull, targetFull);
      } catch (error) {
        throw mapSystemStorageError(error, "general");
      }

      const finalStat = await lstat(targetFull);
      let realMovedDir: string | undefined;
      if (srcCls.kind === "directory") {
        realMovedDir = await realpath(targetFull);
      }

      // Moving a custom root directory out of root or moving a directory into root updates directoryRegistry safely.
      let registryChanged = false;
      if (srcCls.kind === "directory" && sourceParsed.segments.length === 1) {
        if (this.invalidateDirectoryGrantsByName(sourceLeaf)) {
          registryChanged = true;
        }
      }
      if (srcCls.kind === "directory" && targetDirParsed.isRoot && !isProtectedDefaultDir(finalName)) {
        this.invalidateDirectoryGrantsByName(finalName);
        this.config.directoryRegistry[finalName] = {
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          dev: finalStat.dev,
          ino: finalStat.ino,
          birthtimeMs: finalStat.birthtimeMs,
        };
        registryChanged = true;
      }
      if (registryChanged) {
        await this.savePersistedConfig();
        await this.syncCrossAccountSandboxAcls(realRoot).catch(() => {});
        await this.notifySandboxGrantsChanged({
          reason: `根目录 ${sourceLeaf} 已发生移动，原有沙盒挂载授权已失效。`,
        });
      } else {
        const activeGranted = this.computeActiveSandboxGrantedRootDirs();
        const srcTop = sourceParsed.segments[0]!;
        const dstTop = targetDirParsed.isRoot ? finalName : targetDirParsed.segments[0]!;
        const wasGranted = activeGranted.has(srcTop);
        const nowGranted = !targetDirParsed.isRoot && activeGranted.has(dstTop);
        if (nowGranted) {
          await this.aclController.grantSubtree(realRoot, targetFull).catch(() => {});
        } else if (wasGranted && !nowGranted) {
          await this.aclController.revokeSubtree(realRoot, targetFull).catch(() => {});
        }
      }

      this.markUsageStale();
      void this.rescan().catch(() => {});

      this.logs.write("INFO", "storage", "已移动存储条目。", {
        code: "MOVE",
        scope: actor,
      });

      return this.buildEntryInfo(finalName, targetRel, finalStat, realRoot, realMovedDir);
    });
  }

  private async deleteVerifiedDirectoryRecursive(
    realRoot: string,
    realDir: string,
  ): Promise<{ bytesRemoved: bigint; filesRemoved: number; dirsRemoved: number }> {
    const check = checkRealPathContainment(realRoot, realDir);
    if (!check.inside || check.isRoot) {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "拒绝删除越出 Storage 根目录的目录。");
    }

    let names: string[];
    try {
      names = await readdir(realDir);
    } catch (error) {
      throw mapSystemStorageError(error, "directory");
    }

    let bytesRemoved = 0n;
    let filesRemoved = 0;
    let dirsRemoved = 0;

    for (const name of names) {
      const childFull = join(realDir, name);
      let st: Stats;
      try {
        st = await lstat(childFull);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        if (code === "ENOENT") continue;
        throw mapSystemStorageError(error, "general");
      }

      // CRITICAL: Never follow symlinks or junctions during recursive delete! Only remove the link node itself.
      if (st.isSymbolicLink()) {
        await removeLinkEntryOnly(childFull);
        continue;
      }

      if (st.isDirectory()) {
        const realChild = await realpath(childFull);
        const childCheck = checkRealPathContainment(realRoot, realChild);
        if (!childCheck.inside || childCheck.isRoot) {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "子目录实际路径越出 Storage 边界，已中止删除。");
        }
        const sub = await this.deleteVerifiedDirectoryRecursive(realRoot, realChild);
        bytesRemoved += sub.bytesRemoved;
        filesRemoved += sub.filesRemoved;
        dirsRemoved += sub.dirsRemoved;
        await rmdir(childFull);
        dirsRemoved += 1;
        continue;
      }

      // Regular file (or hardlink/special node inside the deleted directory: unlink only the directory entry, never follow).
      await unlink(childFull);
      if (st.isFile() && st.nlink === 1 && !isInternalUploadTempName(name)) {
        bytesRemoved += BigInt(st.size);
        filesRemoved += 1;
      }
    }

    return { bytesRemoved, filesRemoved, dirsRemoved };
  }

  async deleteItem(
    rawPath: string,
    options: { recursive?: boolean; actor?: string } = {},
  ): Promise<void> {
    assertNoForbiddenIdentityKeys(options);
    const parsed = parseStorageRelativePath(rawPath, { allowRoot: false });
    const actor = options.actor ?? "user";

    if (parsed.segments.length === 1 && isProtectedDefaultDir(parsed.segments[0]!)) {
      throw new StorageError("PROTECTED_DIRECTORY", 403, "默认根级资源目录受保护，不允许删除。");
    }

    const parentSegments = parsed.segments.slice(0, -1);
    const parentRel = parentSegments.join("/");
    const leafName = parsed.segments[parsed.segments.length - 1]!;

    await this.runWriteExclusive(async () => {
      const realRoot = await this.initialize();
      const realParent = await walkVerifiedDirectorySegments(realRoot, parentSegments, {
        missingAs: "FILE_NOT_FOUND",
      });
      const targetFull = join(realParent, leafName);

      let st: Stats;
      try {
        st = await lstat(targetFull);
      } catch (error) {
        throw mapSystemStorageError(error, "file");
      }

      if (st.isSymbolicLink()) {
        throw new StorageError(
          "UNSAFE_FILE_TYPE",
          422,
          "目标是不受支持的符号链接或 Junction，拒绝执行普通删除操作。",
        );
      }

      if (st.isDirectory()) {
        const realTargetDir = await realpath(targetFull);
        const check = checkRealPathContainment(realRoot, realTargetDir);
        if (!check.inside || check.isRoot) {
          throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标目录越出 Storage 边界，拒绝删除。");
        }

        const children = await readdir(realTargetDir);
        if (children.length > 0 && !options.recursive) {
          throw new StorageError("DIRECTORY_NOT_EMPTY", 409, "目录非空，需明确确认递归删除。");
        }

        let removedStats = { bytesRemoved: 0n, filesRemoved: 0, dirsRemoved: 0 };
        try {
          if (children.length > 0) {
            removedStats = await this.deleteVerifiedDirectoryRecursive(realRoot, realTargetDir);
          }
          await rmdir(targetFull);
        } catch (error) {
          this.markUsageStale();
          const mapped = mapSystemStorageError(error, "directory");
          this.logs.write("ERROR", "storage", "删除目录时发生异常。", { code: mapped.code, scope: actor });
          throw mapped;
        }

        if (parsed.segments.length === 1) {
          const hadGrants = this.hasGrantsForDirectory(leafName);
          if (this.invalidateDirectoryGrantsByName(leafName)) {
            await this.savePersistedConfig();
          }
          if (hadGrants) {
            await this.syncCrossAccountSandboxAcls(realRoot).catch(() => {});
            await this.notifySandboxGrantsChanged({
              reason: `根目录 ${leafName} 已被删除，关联沙盒挂载授权已撤销。`,
            });
          }
        }

        if (this.usageSnapshot?.complete) {
          this.usageSnapshot.directoryBytes.delete(parsed.normalized);
          if (parsed.segments.length === 1) {
            this.usageSnapshot.rootStats.delete(leafName);
            const nextTotal = this.usageSnapshot.totalBytesBig - removedStats.bytesRemoved;
            this.usageSnapshot.totalBytesBig = nextTotal >= 0n ? nextTotal : 0n;
            this.usageSnapshot.fileCount = Math.max(0, this.usageSnapshot.fileCount - removedStats.filesRemoved);
            this.usageSnapshot.directoryCount = Math.max(
              0,
              this.usageSnapshot.directoryCount - removedStats.dirsRemoved - 1,
            );
            this.usageSnapshot.directoryBytes.set("", this.usageSnapshot.totalBytesBig);
          } else {
            this.applyIncrementalDelta(
              parentRel,
              -removedStats.bytesRemoved,
              -removedStats.filesRemoved,
              -(removedStats.dirsRemoved + 1),
            );
          }
        } else {
          this.markUsageStale();
        }

        this.logs.write("INFO", "storage", "已删除存储目录。", {
          code: "DELETE_DIRECTORY",
          scope: actor,
        });
        return;
      }

      const cls = classifyFsStats(st);
      if (cls.kind === "unsafe") {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标具有多个硬链接或是特殊文件，拒绝普通删除。");
      }

      const realFile = await realpath(targetFull);
      const check = checkRealPathContainment(realRoot, realFile);
      if (!check.inside || check.isRoot) {
        throw new StorageError("UNSAFE_FILE_TYPE", 422, "目标文件越出安全边界，拒绝删除。");
      }

      try {
        await unlink(targetFull);
      } catch (error) {
        const mapped = mapSystemStorageError(error, "file");
        this.logs.write("ERROR", "storage", "删除文件失败。", { code: mapped.code, scope: actor });
        throw mapped;
      }

      this.applyIncrementalDelta(parentRel, -BigInt(st.size), -1, 0);
      this.logs.write("INFO", "storage", "已删除存储文件。", { code: "DELETE_FILE", scope: actor });
    });
  }

  // --- Starcore Permissions & Future Sandbox Read-Only Mount Planning ---

  private orderedRootDirectoryMeta(): { name: string; id: string; protected: boolean; description?: string }[] {
    const customNames = Object.keys(this.config.directoryRegistry)
      .filter((n) => !isProtectedDefaultDir(n))
      .sort((a, b) => a.localeCompare(b, "zh-CN"));

    return [
      ...DEFAULT_STORAGE_DIRECTORIES.map((name) => ({
        name,
        id: this.config.directoryRegistry[name]?.id ?? defaultDirectoryId(name),
        protected: true,
        description: DEFAULT_STORAGE_DIRECTORY_DESCRIPTIONS[name],
      })),
      ...customNames.map((name) => ({
        name,
        id: this.config.directoryRegistry[name]!.id,
        protected: false,
      })),
    ];
  }

  async resolveSandboxMountPlan(starcoreId: string): Promise<SandboxMountPlan> {
    const realRoot = await this.initialize();
    await this.syncRootDirectoryIdentities(realRoot);

    const sandboxMap = this.config.sandboxGrants[starcoreId] ?? {};
    const starcoreList = this.listStarcoresFn();
    const starcoreMeta = starcoreList.find((item) => item.id === starcoreId);
    const starcoreRunnable = starcoreMeta ? starcoreMeta.installed && starcoreMeta.enabled : this.isStarcoreActiveFn(starcoreId);

    const configuredDirectories = Object.keys(sandboxMap).sort((a, b) => {
      const idxA = (DEFAULT_STORAGE_DIRECTORIES as readonly string[]).indexOf(a);
      const idxB = (DEFAULT_STORAGE_DIRECTORIES as readonly string[]).indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b, "zh-CN");
    });

    const mounts: SandboxMountPlanEntry[] = [];
    for (const dirName of configuredDirectories) {
      const grant = sandboxMap[dirName]!;
      const reg = this.config.directoryRegistry[dirName];
      if (!reg || reg.id !== grant.directoryId) {
        mounts.push({
          directory: dirName,
          mountPath: `/mnt/${dirName}`,
          mode: "ro",
          valid: false,
          invalidReason: "目录底层标识已变更（如备份恢复或外部重建），原只读授权已挂起待确认",
        });
        continue;
      }

      const candidate = join(realRoot, dirName);
      try {
        const st = await lstat(candidate);
        if (classifyFsStats(st).kind !== "directory") {
          mounts.push({
            directory: dirName,
            mountPath: `/mnt/${dirName}`,
            mode: "ro",
            valid: false,
            invalidReason: "目录已被替换为链接或非目录节点",
          });
          continue;
        }
        const realCandidate = await realpath(candidate);
        const containment = checkRealPathContainment(realRoot, realCandidate);
        if (!containment.inside || containment.isRoot) {
          mounts.push({
            directory: dirName,
            mountPath: `/mnt/${dirName}`,
            mode: "ro",
            valid: false,
            invalidReason: "挂载源越出 Storage 根目录边界",
          });
          continue;
        }
        mounts.push({
          directory: dirName,
          mountPath: `/mnt/${dirName}`,
          mode: "ro",
          valid: starcoreRunnable,
          ...(!starcoreRunnable ? { invalidReason: "星核当前未启用，启用后按此只读计划生效" } : {}),
        });
      } catch {
        mounts.push({
          directory: dirName,
          mountPath: `/mnt/${dirName}`,
          mode: "ro",
          valid: false,
          invalidReason: "目录不存在或不可访问",
        });
      }
    }

    const activeDirs = configuredDirectories.filter((d) => {
      const reg = this.config.directoryRegistry[d];
      return Boolean(reg && reg.id === sandboxMap[d]?.directoryId);
    });

    const previewLines: string[] = ["/mnt/"];
    if (activeDirs.length === 0) {
      previewLines.push("└── （未授权任何只读目录）");
    } else {
      activeDirs.forEach((dirName, idx) => {
        const branch = idx === activeDirs.length - 1 ? "└──" : "├──";
        previewLines.push(`${branch} ${dirName}/`);
      });
    }

    return {
      starcoreId,
      implementedRuntime: false,
      configuredDirectories: activeDirs,
      mounts,
      previewLines,
    };
  }

  private async verifySubtreeSafeForSandboxMount(realRoot: string, dirName: string, realDir: string): Promise<string | null> {
    // Reject if an in-flight fallback upload (non-staging EXDEV) is active inside this directory tree.
    for (const rec of this.activeTemps.values()) {
      if (!rec.inStaging && (rec.parentRelPath === dirName || rec.parentRelPath.startsWith(`${dirName}/`))) {
        return `目录 ${dirName} 当前存在未隔离至暂存区的在途上传临时文件，拒绝直接挂载。`;
      }
    }

    const queue: { path: string; depth: number }[] = [{ path: realDir, depth: 1 }];
    let visited = 0;

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth > this.maxScanDepth) {
        return `授权目录 ${dirName} 嵌套超过安全深度上限（${this.maxScanDepth} 层），无法完成挂载前边界验证。`;
      }
      let names: string[];
      try {
        names = await readdir(current.path);
      } catch {
        return `授权目录 ${dirName} 内存在无法读取的子目录，拒绝在未完整验证下执行沙盒挂载。`;
      }
      for (const name of names) {
        visited++;
        if (visited > this.maxScanEntries) {
          return `授权目录 ${dirName} 条目数超过挂载前校验上限（${this.maxScanEntries.toLocaleString("zh-CN")} 项）。`;
        }
        if (isInternalUploadTempName(name)) {
          return `授权目录 ${dirName} 内检测到未清理的内部保留临时文件（${name}），为避免绕过过滤暴露未发布内容已阻止挂载。`;
        }
        const childFull = join(current.path, name);
        let st: Stats;
        try {
          st = await lstat(childFull);
        } catch {
          return `授权目录 ${dirName} 内存在无法读取元数据的节点，已阻止挂载。`;
        }
        const cls = classifyFsStats(st);
        if (cls.kind === "unsafe") {
          return `授权目录 ${dirName} 内包含符号链接、多硬链接文件或特殊设备节点（${cls.reason}），拒绝直接 bind mount 以防逃逸。`;
        }
        if (cls.kind === "directory") {
          let realChild: string;
          try {
            realChild = await realpath(childFull);
          } catch {
            return `授权目录 ${dirName} 内子目录真实路径解析失败，已阻止挂载。`;
          }
          const check = checkRealPathContainment(realRoot, realChild);
          if (!check.inside || check.isRoot) {
            return `授权目录 ${dirName} 内子目录越出 Storage 边界，已阻止挂载。`;
          }
          queue.push({ path: realChild, depth: current.depth + 1 });
        }
      }
    }
    return null;
  }

  async verifySandboxMountSources(starcoreId: string): Promise<VerifiedSandboxMountSet> {
    const realRoot = await this.initialize();
    const plan = await this.resolveSandboxMountPlan(starcoreId);

    const invalidEntry = plan.mounts.find((m) => !m.valid);
    if (invalidEntry) {
      return {
        ok: false,
        starcoreId,
        mounts: [],
        fingerprint: "",
        errorCode: "SANDBOX_MOUNT_INVALID",
        errorMessage: `沙盒目录 ${invalidEntry.directory} 当前不可挂载：${invalidEntry.invalidReason ?? "授权状态无效"}`,
      };
    }

    const verified: VerifiedReadonlyMount[] = [];
    for (const dirName of plan.configuredDirectories) {
      validateStorageEntryName(dirName);
      const reg = this.config.directoryRegistry[dirName];
      const grant = this.config.sandboxGrants[starcoreId]?.[dirName];
      if (!reg || !grant || grant.directoryId !== reg.id) {
        return {
          ok: false,
          starcoreId,
          mounts: [],
          fingerprint: "",
          errorCode: "SANDBOX_MOUNT_INVALID",
          errorMessage: `目录 ${dirName} 的沙盒只读授权未生效或需要重新确认。`,
        };
      }
      const realDir = await walkVerifiedDirectorySegments(realRoot, [dirName], {
        missingAs: "DIRECTORY_NOT_FOUND",
      });
      if (realDir.includes(",") || realDir.includes("\n") || realDir.includes("\r")) {
        return {
          ok: false,
          starcoreId,
          mounts: [],
          fingerprint: "",
          errorCode: "SANDBOX_MOUNT_INVALID",
          errorMessage: `目录 ${dirName} 宿主机真实路径包含不兼容的挂载分隔字符。`,
        };
      }
      const st = await lstat(realDir);
      if (!isProtectedDefaultDir(dirName) && hasDirectoryIdentityChanged(reg, st)) {
        return {
          ok: false,
          starcoreId,
          mounts: [],
          fingerprint: "",
          errorCode: "SANDBOX_MOUNT_INVALID",
          errorMessage: `目录 ${dirName} 底层节点标识已变化，原有授权已挂起。`,
        };
      }
      const unsafeReason = await this.verifySubtreeSafeForSandboxMount(realRoot, dirName, realDir);
      if (unsafeReason) {
        return {
          ok: false,
          starcoreId,
          mounts: [],
          fingerprint: "",
          errorCode: "SANDBOX_MOUNT_UNSAFE_CONTENT",
          errorMessage: unsafeReason,
        };
      }
      verified.push({
        directory: dirName,
        directoryId: reg.id,
        sourceRealPath: realDir,
        mountPath: `/mnt/${dirName}`,
        mode: "ro",
        dev: st.dev,
        ino: st.ino,
      });
    }

    if (this.aclController.isCrossAccountSyncRequired()) {
      try {
        await this.syncCrossAccountSandboxAcls(realRoot);
      } catch (err) {
        return {
          ok: false,
          starcoreId,
          mounts: [],
          fingerprint: "",
          errorCode: "SANDBOX_MOUNT_INVALID",
          errorMessage:
            err instanceof Error
              ? err.message
              : "无法向独立沙盒运行账户（stardust-sandbox）同步只读 POSIX ACL，已拒绝挂载。",
        };
      }
    }

    verified.sort((a, b) => a.directory.localeCompare(b.directory, "en"));
    const fingerprint = computeVerifiedMountsFingerprint(verified);
    return {
      ok: true,
      starcoreId,
      mounts: verified,
      fingerprint,
    };
  }

  async getPermissionsOverview(customDescriptors?: StarcoreDescriptor[]): Promise<StoragePermissionsOverview> {
    const realRoot = await this.initialize();
    await this.syncRootDirectoryIdentities(realRoot);

    const rootMeta = this.orderedRootDirectoryMeta();
    const descriptors = customDescriptors ?? this.listStarcoresFn();

    const starcores: StarcorePermissionsView[] = [];
    for (const desc of descriptors) {
      const declared = desc.declaredStorage ?? [];
      const declaredByDir = new Map<string, StorageOperation[]>();
      for (const decl of declared) {
        declaredByDir.set(decl.directory, [...decl.operations]);
      }

      const starcoreMap = this.config.starcoreGrants[desc.id] ?? {};
      const sandboxMap = this.config.sandboxGrants[desc.id] ?? {};

      const directories: StarcoreDirectoryPermissionItem[] = rootMeta.map((rootDir) => {
        const hostGrant = starcoreMap[rootDir.name];
        const hostValid = Boolean(hostGrant && hostGrant.directoryId === rootDir.id);
        const sbGrant = sandboxMap[rootDir.name];
        const sbValid = Boolean(sbGrant && sbGrant.directoryId === rootDir.id);

        const hostSuspended = Boolean(
          hostGrant &&
            hostGrant.directoryId !== rootDir.id &&
            (hostGrant.read || hostGrant.write || hostGrant.delete),
        );
        const sbSuspended = Boolean(sbGrant && sbGrant.directoryId !== rootDir.id);
        const suspendedGrant: SuspendedDirectoryGrantInfo | undefined =
          hostSuspended || sbSuspended
            ? {
                reason: "identity_changed",
                read: hostSuspended ? hostGrant!.read : false,
                write: hostSuspended ? hostGrant!.write : false,
                delete: hostSuspended ? hostGrant!.delete : false,
                sandboxReadonly: sbSuspended,
              }
            : undefined;

        return {
          directory: rootDir.name,
          protected: rootDir.protected,
          declaredOperations: declaredByDir.get(rootDir.name) ?? [],
          read: hostValid ? hostGrant!.read : false,
          write: hostValid ? hostGrant!.write : false,
          delete: hostValid ? hostGrant!.delete : false,
          sandboxReadonly: sbValid,
          ...(suspendedGrant ? { suspendedGrant } : {}),
        };
      });

      const sandboxPlan = await this.resolveSandboxMountPlan(desc.id);

      starcores.push({
        starcoreId: desc.id,
        starcoreName: desc.name,
        installed: desc.installed,
        enabled: desc.enabled,
        declaredStorage: declared,
        directories,
        sandboxPlan,
      });
    }

    return {
      rootDirectories: rootMeta.map(({ name, protected: prot, description }) => ({
        name,
        protected: prot,
        ...(description ? { description } : {}),
      })),
      starcores,
    };
  }

  async updateStarcorePermissions(
    starcoreId: string,
    input: unknown,
  ): Promise<StarcorePermissionsView> {
    if (typeof starcoreId !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(starcoreId) || starcoreId.length > 64) {
      throw new StorageError("INVALID_INPUT", 400, "星核标识无效。");
    }
    const descriptors = this.listStarcoresFn();
    const descriptor = descriptors.find((item) => item.id === starcoreId);
    if (!descriptor) {
      throw new StorageError("INVALID_INPUT", 404, "未找到对应的已注册星核。");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new StorageError("INVALID_INPUT", 400, "权限设置请求体格式无效。");
    }

    const body = input as Record<string, unknown>;
    const allowedTopKeys = new Set(["starcorePermissions", "sandboxDirectories"]);
    for (const k of Object.keys(body)) {
      if (!allowedTopKeys.has(k)) {
        throw new StorageError("INVALID_INPUT", 400, `包含未知的权限配置字段：${k}`);
      }
    }

    const realRoot = await this.initialize();
    await this.syncRootDirectoryIdentities(realRoot);
    const nowIso = new Date().toISOString();

    if (body.starcorePermissions !== undefined) {
      if (
        !body.starcorePermissions ||
        typeof body.starcorePermissions !== "object" ||
        Array.isArray(body.starcorePermissions)
      ) {
        throw new StorageError("INVALID_INPUT", 400, "星核目录权限映射格式无效。");
      }
      const nextHostMap: Record<string, StarcoreDirGrant> = {};
      for (const [dirName, rawPerm] of Object.entries(body.starcorePermissions as Record<string, unknown>)) {
        validateStorageEntryName(dirName);
        const reg = this.config.directoryRegistry[dirName];
        if (!reg) {
          throw new StorageError("DIRECTORY_NOT_FOUND", 404, `根级目录不存在：${dirName}`);
        }
        if (!rawPerm || typeof rawPerm !== "object" || Array.isArray(rawPerm)) {
          throw new StorageError("INVALID_INPUT", 400, `目录 ${dirName} 的权限项无效。`);
        }
        const permObj = rawPerm as Record<string, unknown>;
        for (const pk of Object.keys(permObj)) {
          if (pk !== "read" && pk !== "write" && pk !== "delete") {
            throw new StorageError("INVALID_INPUT", 400, `不支持的星核权限操作字段：${pk}`);
          }
        }
        if (
          typeof permObj.read !== "boolean" ||
          typeof permObj.write !== "boolean" ||
          typeof permObj.delete !== "boolean"
        ) {
          throw new StorageError("INVALID_INPUT", 400, `目录 ${dirName} 的读取/写入/删除权限必须为布尔值。`);
        }
        if (permObj.read || permObj.write || permObj.delete) {
          nextHostMap[dirName] = {
            directoryId: reg.id,
            read: permObj.read,
            write: permObj.write,
            delete: permObj.delete,
            updatedAt: nowIso,
          };
        }
      }
      this.config.starcoreGrants[starcoreId] = nextHostMap;
    }

    if (body.sandboxDirectories !== undefined) {
      if (!Array.isArray(body.sandboxDirectories)) {
        throw new StorageError("INVALID_INPUT", 400, "沙盒只读目录授权列表必须是字符串数组。");
      }
      const nextSandboxMap: Record<string, SandboxDirGrant> = {};
      for (const rawDir of body.sandboxDirectories) {
        const dirName = validateStorageEntryName(rawDir);
        if (dirName.toLowerCase().startsWith("starcore-private-")) {
          throw new StorageError("STORAGE_PERMISSION_DENIED", 403, "星核私有目录不能挂载至沙盒。");
        }
        const reg = this.config.directoryRegistry[dirName];
        if (!reg) {
          throw new StorageError("DIRECTORY_NOT_FOUND", 404, `沙盒授权目录不存在：${dirName}`);
        }
        nextSandboxMap[dirName] = {
          directoryId: reg.id,
          readonly: true,
          updatedAt: nowIso,
        };
      }
      this.config.sandboxGrants[starcoreId] = nextSandboxMap;
    }

    await this.savePersistedConfig();
    if (body.sandboxDirectories !== undefined) {
      await this.syncCrossAccountSandboxAcls(realRoot).catch((err) => {
        this.logs.write("WARN", "storage", "同步跨账户沙盒目录只读 ACL 未完成。", {
          code: "SANDBOX_ACL_SYNC_WARNING",
          channel: starcoreId,
        });
        void err;
      });
      await this.notifySandboxGrantsChanged({
        starcoreId,
        reason: `管理员更新了星核 ${starcoreId} 的沙盒只读目录授权。`,
      });
    }
    this.logs.write("INFO", "storage", "已更新星核资源访问与沙盒只读目录授权。", {
      code: "PERMISSIONS_UPDATED",
      channel: starcoreId,
      stage: "permissions",
    });

    const overview = await this.getPermissionsOverview([descriptor]);
    return overview.starcores[0]!;
  }

  private async verifyStarcoreAccess(
    starcoreId: string,
    lease: AbortSignal | (() => AbortSignal | undefined) | undefined,
    rawPath: string,
    requiredOp: StorageOperation,
    options: { requireInsideRootDir?: boolean } = {},
  ): Promise<string> {
    const resolvedSignal = typeof lease === "function" ? lease() : lease;
    const leaseInvalid = typeof lease === "function" ? !resolvedSignal || resolvedSignal.aborted : Boolean(resolvedSignal?.aborted);
    if (leaseInvalid || !this.isStarcoreActiveFn(starcoreId)) {
      this.logs.write("WARN", "storage", "已拒绝未启用或已停用星核的 Storage Host 调用。", {
        code: "STORAGE_PERMISSION_DENIED",
        channel: starcoreId,
        kind: requiredOp,
      });
      throw new StorageError("STORAGE_PERMISSION_DENIED", 403, "星核当前未启用或运行租约已失效，禁止访问 Storage。");
    }

    const parsed = parseStorageRelativePath(rawPath, { allowRoot: false });
    const rootDir = parsed.segments[0]!;
    if (rootDir.toLowerCase().startsWith("starcore-private-") && rootDir !== this.privateDirectoryName(starcoreId)) {
      throw new StorageError("STORAGE_PERMISSION_DENIED", 403, "不能访问其他星核的私有目录。");
    }
    if (options.requireInsideRootDir && parsed.segments.length < 2) {
      throw new StorageError(
        "STORAGE_PERMISSION_DENIED",
        403,
        "星核只能在已授权的根级目录内部创建、修改或删除子资源，不能直接改动根级目录本身。",
      );
    }

    const realRoot = await this.initialize();
    const reg = this.config.directoryRegistry[rootDir];
    const grant = this.config.starcoreGrants[starcoreId]?.[rootDir];

    if (!reg || !grant || grant.directoryId !== reg.id) {
      const isSuspended = Boolean(reg && grant && grant.directoryId !== reg.id);
      this.logs.write("WARN", "storage", "已拒绝未获授权或授权挂起待确认的星核目录访问请求。", {
        code: isSuspended ? "DIRECTORY_IDENTITY_CHANGED" : "STORAGE_PERMISSION_DENIED",
        channel: starcoreId,
        scope: rootDir,
        kind: requiredOp,
      });
      throw new StorageError(
        "STORAGE_PERMISSION_DENIED",
        403,
        isSuspended
          ? `目录 ${rootDir} 的底层文件系统标识已变更（如备份恢复或外部重建），原有授权已挂起待管理员重新确认。`
          : `星核未获得目录 ${rootDir} 的访问授权。`,
      );
    }

    // Verify root directory identity has not been externally swapped since last sync.
    if (!isProtectedDefaultDir(rootDir)) {
      try {
        const st = await lstat(join(realRoot, rootDir));
        if (classifyFsStats(st).kind !== "directory" || hasDirectoryIdentityChanged(reg, st)) {
          if (classifyFsStats(st).kind === "directory") {
            this.config.directoryRegistry[rootDir] = {
              id: randomUUID(),
              createdAt: new Date().toISOString(),
              dev: st.dev,
              ino: st.ino,
              birthtimeMs: st.birthtimeMs,
            };
          } else {
            this.invalidateDirectoryGrantsByName(rootDir, reg.id);
          }
          await this.savePersistedConfig();
          this.logs.write("WARN", "storage", "目录底层标识发生变更，星核授权已挂起待重新确认。", {
            code: "DIRECTORY_IDENTITY_CHANGED",
            channel: starcoreId,
            scope: rootDir,
          });
          throw new StorageError(
            "STORAGE_PERMISSION_DENIED",
            403,
            `目录 ${rootDir} 的文件系统标识已变更，原有授权已挂起待管理员重新确认。`,
          );
        }
      } catch (error) {
        if (error instanceof StorageError) throw error;
        throw new StorageError("DIRECTORY_NOT_FOUND", 404, `授权目录 ${rootDir} 不存在。`);
      }
    }

    const allowed =
      requiredOp === "list" || requiredOp === "read"
        ? grant.read
        : requiredOp === "write"
          ? grant.write
          : grant.delete;

    if (!allowed) {
      this.logs.write("WARN", "storage", "星核缺少所需的文件操作权限。", {
        code: "STORAGE_PERMISSION_DENIED",
        channel: starcoreId,
        scope: rootDir,
        kind: requiredOp,
      });
      throw new StorageError(
        "STORAGE_PERMISSION_DENIED",
        403,
        `星核未获得目录 ${rootDir} 的 ${requiredOp} 权限。`,
      );
    }

    return parsed.normalized;
  }

  createStarcoreHost(
    starcoreId: string,
    lease?: AbortSignal | (() => AbortSignal | undefined),
    privateStorage = false,
  ): StarcoreStorageHost {
    return {
      ...(privateStorage ? {
        openPrivateRoot: () => this.openStarcorePrivateRoot(starcoreId, lease),
        findPrivateRoot: () => this.findStarcorePrivateRoot(starcoreId, lease),
      } : {}),
      list: async (path, options = {}) => {
        assertNoForbiddenIdentityKeys(options);
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "list");
        return await this.listDirectory(normalized, options);
      },
      stat: async (path) => {
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "read");
        return await this.statItem(normalized);
      },
      readStream: async (path, options = {}) => {
        assertNoForbiddenIdentityKeys(options);
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "read");
        const { stream } = await this.openDownloadStream(normalized, options);
        return stream;
      },
      writeStream: async (path, stream, options = {}) => {
        assertNoForbiddenIdentityKeys(options);
        const generationSignal = typeof lease === "function" ? lease() : lease;
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "write", {
          requireInsideRootDir: true,
        });
        if (options.overwrite) {
          try {
            await this.statItem(normalized);
            await this.verifyStarcoreAccess(starcoreId, lease, path, "delete", {
              requireInsideRootDir: true,
            });
          } catch (error) {
            if (error instanceof StorageError && error.code !== "FILE_NOT_FOUND" && error.code !== "DIRECTORY_NOT_FOUND") {
              throw error;
            }
          }
        }
        const segments = normalized.split("/");
        const fileName = segments.pop()!;
        const parentDir = segments.join("/");
        const signal = generationSignal && options.signal
          ? AbortSignal.any([generationSignal, options.signal])
          : generationSignal ?? options.signal;
        return await this.uploadStream(parentDir, fileName, stream, {
          ...(options.declaredLength !== undefined ? { declaredLength: options.declaredLength } : {}),
          ...(options.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
          ...(signal ? { signal } : {}),
          actor: `starcore:${starcoreId}`,
        });
      },
      mkdir: async (path) => {
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "write", {
          requireInsideRootDir: true,
        });
        return await this.createDirectory(normalized, `starcore:${starcoreId}`);
      },
      rename: async (path, newName) => {
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "write", {
          requireInsideRootDir: true,
        });
        return await this.renameItem(normalized, newName, `starcore:${starcoreId}`);
      },
      move: async (sourcePath, targetDir, options = {}) => {
        assertNoForbiddenIdentityKeys(options);
        const targetDirParsed = parseStorageRelativePath(targetDir, { allowRoot: false });
        const normalizedSource = await this.verifyStarcoreAccess(starcoreId, lease, sourcePath, "read", {
          requireInsideRootDir: true,
        });
        await this.verifyStarcoreAccess(starcoreId, lease, sourcePath, "delete", {
          requireInsideRootDir: true,
        });
        const sourceLeaf = normalizedSource.split("/").pop()!;
        const finalName =
          options.newName !== undefined ? validateStorageEntryName(options.newName) : sourceLeaf;
        const destPath = `${targetDirParsed.normalized}/${finalName}`;
        await this.verifyStarcoreAccess(starcoreId, lease, destPath, "write", {
          requireInsideRootDir: true,
        });
        return await this.moveItem(
          normalizedSource,
          targetDirParsed.normalized,
          options.newName,
          `starcore:${starcoreId}`,
        );
      },
      remove: async (path, options = {}) => {
        assertNoForbiddenIdentityKeys(options);
        const normalized = await this.verifyStarcoreAccess(starcoreId, lease, path, "delete", {
          requireInsideRootDir: true,
        });
        await this.deleteItem(normalized, {
          recursive: Boolean(options.recursive),
          actor: `starcore:${starcoreId}`,
        });
      },
    };
  }

  private privateDirectoryName(starcoreId: string): string {
    return "starcore-private-" + createHash("sha256").update(starcoreId).digest("hex").slice(0, 32);
  }

  private async findStarcorePrivateRoot(starcoreId: string, lease?: AbortSignal | (() => AbortSignal | undefined)): Promise<string | undefined> {
    const name = this.privateDirectoryName(starcoreId);
    const candidate = await lstat(join(this.resourceRoot, name)).catch(() => undefined);
    if (!candidate || classifyFsStats(candidate).kind !== "directory") return;
    const root = await this.initialize();
    if (!(await this.verifiedPrivateDirectory(root, starcoreId))) return;
    return await this.verifyStarcoreAccess(starcoreId, lease, name, "read");
  }

  private async openStarcorePrivateRoot(starcoreId: string, lease?: AbortSignal | (() => AbortSignal | undefined)): Promise<string> {
    const name = this.privateDirectoryName(starcoreId);
    const signal = typeof lease === "function" ? lease() : lease;
    if (!signal || signal.aborted || !this.isStarcoreActiveFn(starcoreId)) {
      throw new StorageError("STORAGE_PERMISSION_DENIED", 403, "星核运行租约已失效。");
    }
    await this.initialize();
    if (!this.config.directoryRegistry[name]) {
      // Grant only a root created by this operation. Never adopt a same-name directory.
      await this.createDirectory(name, `starcore:${starcoreId}`, starcoreId);
    }
    return await this.verifyStarcoreAccess(starcoreId, signal, name, "read");
  }

  async readStarcorePrivateFile(starcoreId: string, name: string, maxBytes: number): Promise<Uint8Array | undefined> {
    validateStorageEntryName(name);
    const root = this.privateDirectoryName(starcoreId);
    const realRoot = await this.initialize();
    const directory = await this.verifiedPrivateDirectory(realRoot, starcoreId);
    if (!directory) return;
    const path = `${root}/${name}`;
    try {
      const { stream } = await this.openDownloadStream(path, {});
      const chunks: Buffer[] = [];
      let count = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.from(chunk);
        count += bytes.length;
        if (count > maxBytes) throw new StorageError("FILE_TOO_LARGE", 413, "缓存文件超过读取限制。");
        chunks.push(bytes);
      }
      return Buffer.concat(chunks, count);
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== "FILE_NOT_FOUND") throw error;
    }
  }

  private async verifiedPrivateDirectory(realRoot: string, starcoreId: string): Promise<string | undefined> {
    const name = this.privateDirectoryName(starcoreId);
    const entry = this.config.directoryRegistry[name];
    const grant = this.config.starcoreGrants[starcoreId]?.[name];
    if (!entry || !grant?.read || grant.directoryId !== entry.id) return;
    const directory = join(realRoot, name);
    const stat = await lstat(directory).catch(() => undefined);
    if (!stat || classifyFsStats(stat).kind !== "directory" || hasDirectoryIdentityChanged(entry, stat)) return;
    return directory;
  }

  async deleteStarcorePrivateData(starcoreId: string): Promise<void> {
    const realRoot = await this.initialize();
    const name = this.privateDirectoryName(starcoreId);
    if (!this.config.directoryRegistry[name]) return;
    if (!(await this.verifiedPrivateDirectory(realRoot, starcoreId)) || !this.config.starcoreGrants[starcoreId]?.[name]?.delete) {
      throw new StorageError("STORAGE_PERMISSION_DENIED", 403, "请确认星核私有目录授权后重试清理。");
    }
    await this.deleteItem(name, { recursive: true, actor: "user" });
  }
}
