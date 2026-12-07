import { spawn } from "node:child_process";
import { constants as fsConstants, readFileSync } from "node:fs";
import { access, chmod, lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  checkRealPathContainment,
  classifyFsStats,
  isInternalUploadTempName,
  StorageError,
} from "./storage-security.js";

const TRUSTED_SETFACL_CANDIDATES = ["/usr/bin/setfacl", "/bin/setfacl"] as const;
const ACL_BATCH_SIZE = 64;

export interface AclCommandResult {
  exitCode: number | null;
  stderr: string;
}

export type AclCommandRunner = (executable: string, argv: readonly string[]) => Promise<AclCommandResult>;

export const defaultAclCommandRunner: AclCommandRunner = (executable, argv) => {
  return new Promise<AclCommandResult>((resolvePromise) => {
    let child;
    try {
      child = spawn(executable, [...argv], {
        shell: false,
        windowsHide: true,
        env: {
          PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          LANG: "C.UTF-8",
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "SPAWN_FAILED";
      resolvePromise({ exitCode: null, stderr: msg });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    child.stderr.on("data", (chunk: Buffer) => {
      if (total < 8192) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    });
    child.on("error", (err) => {
      resolvePromise({ exitCode: null, stderr: err.message });
    });
    child.on("close", (code) => {
      resolvePromise({ exitCode: code, stderr: Buffer.concat(chunks).toString("utf8").trim() });
    });
  });
};

export interface SandboxStorageAclOptions {
  /** Numeric UID of the isolated `stardust-sandbox` runtime user, or null if not configured. */
  sandboxRuntimeUid?: number | null;
  /** Current Core UID (defaults to process.getuid()). */
  coreUid?: number | null;
  runner?: AclCommandRunner;
  setfaclBinary?: string;
}

function parseEnvSandboxUid(): number | null {
  const raw = process.env.STARDUST_SANDBOX_UID?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const uid = Number(raw);
    if (Number.isSafeInteger(uid) && uid > 0 && uid <= 2_147_483_646) return uid;
  }
  const username = process.env.STARDUST_SANDBOX_USER?.trim();
  if (username && process.platform === "linux" && /^[a-z_][a-z0-9_-]{0,31}$/i.test(username)) {
    try {
      const passwd = readFileSync("/etc/passwd", "utf8");
      for (const line of passwd.split(/\r?\n/)) {
        const parts = line.split(":");
        if (parts[0] === username && parts[2] && /^\d+$/.test(parts[2])) {
          const resolvedUid = Number(parts[2]);
          if (Number.isSafeInteger(resolvedUid) && resolvedUid > 0 && resolvedUid <= 2_147_483_646) {
            return resolvedUid;
          }
        }
      }
    } catch {
      // Ignore if /etc/passwd cannot be read.
    }
  }
  return null;
}

/**
 * Manages narrow, cross-account POSIX ACLs between `stardust` (Core owner of `shared/storage`)
 * and `stardust-sandbox` (isolated Rootless Podman Worker user):
 * - NEVER grants world-read (`0777` / `o+r` / `o+x` strictly forbidden).
 * - NEVER grants `r` (listing) on `STARDUST_STORAGE_ROOT` (`shared/`) or `shared/storage/`:
 *   only `--x` traverse is granted on `shared/` and `shared/storage/` when >= 1 directory is sandbox-granted,
 *   keeping `.env`, `config.toml`, `data/conversations.sqlite`, `data/storage.json`, `env/`, and ungranted
 *   `storage/*` directories completely inaccessible (`0700` / `0600`, `EACCES`) to `stardust-sandbox`.
 * - When zero directories are sandbox-granted, strips `--x` from `shared/` and `shared/storage/`, restoring pure `0700`.
 * - Granted directories get `u:<sandboxUid>:r-x` on directories and `u:<sandboxUid>:r--` on verified regular files (`nlink === 1`).
 */
export class SandboxStorageAccessController {
  private readonly sandboxUid: number | null;
  private readonly coreUid: number | null;
  private readonly runner: AclCommandRunner;
  private resolvedSetfacl: string | null | undefined;
  private readonly explicitSetfacl: string | undefined;

  constructor(options: SandboxStorageAclOptions = {}) {
    this.sandboxUid =
      options.sandboxRuntimeUid !== undefined ? options.sandboxRuntimeUid : parseEnvSandboxUid();
    this.coreUid =
      options.coreUid !== undefined
        ? options.coreUid
        : typeof process.getuid === "function"
          ? process.getuid()
          : null;
    this.runner = options.runner ?? defaultAclCommandRunner;
    this.explicitSetfacl = options.setfaclBinary;
  }

  get targetSandboxUid(): number | null {
    return this.sandboxUid;
  }

  isCrossAccountSyncRequired(): boolean {
    if (this.sandboxUid === null || this.sandboxUid <= 0) return false;
    if (this.coreUid !== null && this.sandboxUid === this.coreUid) return false;
    return true;
  }

  private async resolveSetfaclBinary(): Promise<string> {
    if (this.explicitSetfacl) return this.explicitSetfacl;
    if (this.resolvedSetfacl !== undefined) {
      if (!this.resolvedSetfacl) {
        throw new StorageError(
          "STORAGE_UNAVAILABLE",
          503,
          "宿主机缺少 setfacl 工具（acl 软件包），无法为独立沙盒账户配置精细只读目录权限。",
        );
      }
      return this.resolvedSetfacl;
    }
    for (const candidate of TRUSTED_SETFACL_CANDIDATES) {
      try {
        await access(candidate, fsConstants.X_OK);
        this.resolvedSetfacl = candidate;
        return candidate;
      } catch {
        // Check next candidate.
      }
    }
    this.resolvedSetfacl = null;
    throw new StorageError(
      "STORAGE_UNAVAILABLE",
      503,
      "宿主机缺少 setfacl 工具（请安装 acl 软件包），无法为独立沙盒账户配置精细只读目录权限。",
    );
  }

  private async runSetfaclBatched(flag: "-m" | "-x", spec: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const bin = await this.resolveSetfaclBinary();
    for (let i = 0; i < paths.length; i += ACL_BATCH_SIZE) {
      const batch = paths.slice(i, i + ACL_BATCH_SIZE);
      // `-h` avoids dereferencing symlinks if supported; all paths are already lstat-verified non-symlinks before batching.
      const res = await this.runner(bin, [flag, spec, "--", ...batch]);
      if (res.exitCode !== 0) {
        throw new StorageError(
          "STORAGE_ACCESS_DENIED",
          503,
          `更新跨账户沙盒只读 POSIX ACL 失败：${res.stderr || `退出码 ${res.exitCode}`}`,
        );
      }
    }
  }

  private async collectVerifiedTreeTargets(
    realStorageRoot: string,
    startRealPath: string,
    maxEntries = 200_000,
    maxDepth = 32,
  ): Promise<{ directories: string[]; files: string[] }> {
    const st = await lstat(startRealPath);
    const cls = classifyFsStats(st);
    if (cls.kind === "unsafe") {
      return { directories: [], files: [] };
    }
    if (cls.kind === "file") {
      return { directories: [], files: [startRealPath] };
    }

    const directories: string[] = [startRealPath];
    const files: string[] = [];
    const queue: { path: string; depth: number }[] = [{ path: startRealPath, depth: 1 }];
    let visited = 0;

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.depth > maxDepth) {
        throw new StorageError("STORAGE_SCAN_FAILED", 503, "同步沙盒只读 ACL 时目录深度超出安全上限。");
      }
      const names = await readdir(cur.path);
      for (const name of names) {
        visited++;
        if (visited > maxEntries) {
          throw new StorageError("STORAGE_SCAN_FAILED", 503, "同步沙盒只读 ACL 时条目数量超出安全上限。");
        }
        if (isInternalUploadTempName(name) || name === ".stardust-staging") {
          continue;
        }
        const childFull = join(cur.path, name);
        const childStat = await lstat(childFull);
        const childCls = classifyFsStats(childStat);
        if (childCls.kind === "unsafe") {
          continue;
        }
        if (childCls.kind === "file") {
          files.push(childFull);
          continue;
        }
        const realChild = await realpath(childFull);
        const containment = checkRealPathContainment(realStorageRoot, realChild);
        if (!containment.inside || containment.isRoot) {
          continue;
        }
        directories.push(realChild);
        queue.push({ path: realChild, depth: cur.depth + 1 });
      }
    }

    return { directories, files };
  }

  /**
   * Synchronize traverse-only (`--x`) ACL on `durableRuntimeRoot` (`shared/`) and `realStorageRoot` (`shared/storage/`),
   * and ensure every root directory in `storage/` either has read-only ACLs (if in `activeGrantedDirs`) or is stripped back to `0700`/`0600`.
   */
  async syncAllRootDirectories(params: {
    durableRuntimeRoot: string | undefined;
    realStorageRoot: string;
    allRegisteredDirs: readonly string[];
    activeGrantedDirs: ReadonlySet<string>;
  }): Promise<void> {
    if (!this.isCrossAccountSyncRequired()) return;
    const uid = this.sandboxUid!;

    const traverseAncestors: string[] = [];
    if (params.durableRuntimeRoot) {
      const st = await lstat(params.durableRuntimeRoot);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        traverseAncestors.push(await realpath(params.durableRuntimeRoot));
      }
    }
    traverseAncestors.push(params.realStorageRoot);

    if (params.activeGrantedDirs.size === 0) {
      // Strip all traverse ACLs and restore pure 0700 when no sandbox grants exist!
      for (const dirName of params.allRegisteredDirs) {
        await this.revokeSubtree(params.realStorageRoot, join(params.realStorageRoot, dirName)).catch(() => {});
      }
      await this.runSetfaclBatched("-x", `u:${uid}`, traverseAncestors);
      if (!this.explicitSetfacl && process.platform === "linux") {
        for (const anc of traverseAncestors) {
          await chmod(anc, 0o700).catch(() => {});
        }
      }
      return;
    }

    // Grant ONLY traverse (`--x`, NO read/listing, NO write!) on shared/ and shared/storage/
    await this.runSetfaclBatched("-m", `u:${uid}:--x`, traverseAncestors);

    for (const dirName of params.allRegisteredDirs) {
      const targetDir = join(params.realStorageRoot, dirName);
      let existsDir = false;
      try {
        const st = await lstat(targetDir);
        existsDir = !st.isSymbolicLink() && st.isDirectory();
      } catch {
        existsDir = false;
      }
      if (!existsDir) continue;

      if (params.activeGrantedDirs.has(dirName)) {
        const realDir = await realpath(targetDir);
        await this.grantSubtree(params.realStorageRoot, realDir);
      } else {
        await this.revokeSubtree(params.realStorageRoot, targetDir);
      }
    }
  }

  async grantSubtree(realStorageRoot: string, targetRealPath: string): Promise<void> {
    if (!this.isCrossAccountSyncRequired()) return;
    const uid = this.sandboxUid!;
    const { directories, files } = await this.collectVerifiedTreeTargets(realStorageRoot, targetRealPath);
    await this.runSetfaclBatched("-m", `u:${uid}:r-x`, directories);
    await this.runSetfaclBatched("-m", `u:${uid}:r--`, files);
  }

  async revokeSubtree(realStorageRoot: string, targetPath: string): Promise<void> {
    if (!this.isCrossAccountSyncRequired()) return;
    const uid = this.sandboxUid!;
    let realTarget: string;
    try {
      const st = await lstat(targetPath);
      if (st.isSymbolicLink()) return;
      realTarget = st.isDirectory() ? await realpath(targetPath) : targetPath;
    } catch {
      return;
    }
    const { directories, files } = await this.collectVerifiedTreeTargets(realStorageRoot, realTarget);
    await this.runSetfaclBatched("-x", `u:${uid}`, [...files, ...directories]);
    if (!this.explicitSetfacl && process.platform === "linux") {
      for (const f of files) await chmod(f, 0o600).catch(() => {});
      for (const d of directories) await chmod(d, 0o700).catch(() => {});
    }
  }
}
