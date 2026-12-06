import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  statfs,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { applicationRoot, runtimePaths } from "./env.js";
import { logger, type LogService } from "./logger.js";
import {
  createInitialUnknownCapabilities,
  DEFAULT_EXEC_MAX_OUTPUT_BYTES,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_SANDBOX_BASE_IMAGE,
  MAX_EXEC_OUTPUT_BYTES_CEILING,
  MAX_EXEC_TIMEOUT_MS,
  normalizeSandboxResourceLimits,
  SANDBOX_CONTRACT_VERSION,
  SandboxRuntimeError,
  validateSandboxEnvMap,
  validateSandboxId,
  validateSandboxPosixCwd,
  type ExecConvergenceAction,
  type RuntimeCapabilities,
  type RuntimeDiagnosticItem,
  type RuntimeProbeOptions,
  type SandboxCreateRequest,
  type SandboxDiskUsage,
  type SandboxExecuteRequest,
  type SandboxExecuteResult,
  type SandboxMountStatus,
  type SandboxResourceLimits,
  type SandboxRuntime,
  type SandboxRuntimeInstance,
  type SandboxRuntimeState,
  type SandboxState,
  type SandboxVerificationReport,
  type VerifiedReadonlyMount,
} from "./sandbox-runtime.js";
import { computeVerifiedMountsFingerprint, type StorageService } from "./storage-service.js";

const TRUSTED_PODMAN_CANDIDATES = ["/usr/bin/podman", "/usr/local/bin/podman"] as const;
const SAFE_PODMAN_ENV_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const BASE_IMAGE_NAME_RE = /^[a-z0-9][a-z0-9._/:@-]{1,190}$/i;

const LABEL_MANAGED = "io.stardust.managed";
const LABEL_INSTALLATION_ID = "io.stardust.installation_id";
const LABEL_SANDBOX_ID = "io.stardust.sandbox_id";
const LABEL_CONTRACT_VERSION = "io.stardust.contract_version";
const LABEL_STARCORE_ID = "io.stardust.starcore_id";
const LABEL_DISPLAY_NAME_B64 = "io.stardust.display_name_b64";
const LABEL_MOUNT_FINGERPRINT = "io.stardust.mount_fingerprint";
const LABEL_MOUNTS_B64 = "io.stardust.mounts_b64";
const LABEL_RESOURCES_B64 = "io.stardust.resources_b64";

// Linux capability bit positions (<linux/capability.h>): CAP_SETGID = 6, CAP_SETUID = 7
const CAP_SETGID_BIT = 1n << 6n;
const CAP_SETUID_BIT = 1n << 7n;

const IN_CONTAINER_REAPER_SCRIPT = [
  'target="$1"',
  '[ -n "$target" ] || exit 2',
  'find_pids() {',
  '  for envf in /proc/[0-9]*/environ; do',
  '    pid="${envf#/proc/}"',
  '    pid="${pid%/environ}"',
  '    [ "$pid" = "$$" ] && continue',
  '    [ "$pid" = "1" ] && continue',
  '    if tr "\\000" "\\n" < "$envf" 2>/dev/null | grep -qx "__STARDUST_EXEC_ID=$target"; then',
  '      printf "%s\\n" "$pid"',
  '    fi',
  '  done',
  '}',
  'pids="$(find_pids)"',
  'if [ -n "$pids" ]; then',
  '  kill -TERM $pids 2>/dev/null || true',
  '  sleep 0.08',
  '  rem="$(find_pids)"',
  '  if [ -n "$rem" ]; then',
  '    kill -KILL $rem 2>/dev/null || true',
  '    sleep 0.05',
  '  fi',
  'fi',
  'final="$(find_pids)"',
  '[ -z "$final" ]',
].join("\n");

export interface CommandRunOptions {
  env: Readonly<Record<string, string>>;
  stdin?: string | Uint8Array;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onStdoutChunk?: (chunk: Buffer) => void;
  onStderrChunk?: (chunk: Buffer) => void;
}

export interface CommandRunResult {
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  spawnErrorCode?: string;
}

export type PodmanCommandRunner = (
  executable: string,
  argv: readonly string[],
  options: CommandRunOptions,
) => Promise<CommandRunResult>;

export interface HostProbeInspector {
  platform: NodeJS.Platform;
  arch: string;
  getUid: () => number | null;
  getGid: () => number | null;
  getUsername: () => string | null;
  getHomeDir: () => string | null;
  getXdgRuntimeDir: () => string | null;
  resolveBinary: (candidates: readonly string[]) => Promise<string | null>;
  readTextIfExists: (filePath: string) => Promise<string | null>;
  pathReadableWritable: (dirPath: string) => Promise<{ exists: boolean; writable: boolean }>;
  statfsBytes: (targetPath: string) => Promise<{ freeBytes: number | null; availableBytes: number | null }>;
  computeDirectoryBytesBounded: (dirPath: string, maxEntries?: number) => Promise<number | null>;
}

export interface PodmanRuntimeOptions {
  dataRoot?: string;
  durableRuntimeRoot?: string;
  appRoot?: string;
  /** Optional isolated directory OUTSIDE STARDUST_STORAGE_ROOT for Podman graphroot/state. */
  sandboxRuntimeRoot?: string;
  podmanBinary?: string;
  baseImage?: string;
  cgroupManager?: "systemd" | "cgroupfs";
  storageService?: Pick<StorageService, "verifySandboxMountSources" | "resolveSandboxMountPlan">;
  logs?: LogService;
  runner?: PodmanCommandRunner;
  hostInspector?: HostProbeInspector;
}

interface PersistedInstallationMeta {
  format: 1;
  installationId: string;
  createdAt: string;
}

interface StoredMountSummaryItem {
  directory: string;
  directoryId: string;
  mountPath: string;
  sourceRealPath: string;
  dev: number;
  ino: number;
}

function isInsideOrSamePath(parentPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentPath), resolve(candidatePath));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function sanitizeDiagnosticLine(raw: string, maxChars = 320): string {
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/\b(?:sk|token|secret|api[-_]?key)[-_][A-Za-z0-9_-]{4,}\b/gi, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic|QQBot)\s+[^\s,;"']+/gi, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

async function atomicWriteJson0600(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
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

export const defaultPodmanCommandRunner: PodmanCommandRunner = (executable, argv, options) => {
  return new Promise<CommandRunResult>((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise({
        exitCode: null,
        signalName: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: true,
      });
      return;
    }

    let child;
    try {
      child = spawn(executable, [...argv], {
        shell: false,
        windowsHide: true,
        env: { ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "SPAWN_FAILED";
      resolvePromise({
        exitCode: null,
        signalName: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(code, "utf8"),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
        spawnErrorCode: code,
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill("SIGTERM");
      } catch {}
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 600);
      killEscalationTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, Math.max(100, options.timeoutMs));
    timeoutTimer.unref?.();

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      terminateChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - stdoutBytes;
        const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
        options.onStdoutChunk?.(slice);
        if (slice.byteLength < buf.byteLength) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - stderrBytes;
        const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
        options.onStderrChunk?.(slice);
        if (slice.byteLength < buf.byteLength) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    // Write stdin or close immediately so non-interactive commands never block waiting for stdin EOF.
    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) {
        const payload = typeof options.stdin === "string" ? Buffer.from(options.stdin, "utf8") : Buffer.from(options.stdin);
        child.stdin.end(payload);
      } else {
        child.stdin.end();
      }
    }

    const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, spawnErrorCode?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode,
        signalName,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        cancelled,
        ...(spawnErrorCode ? { spawnErrorCode } : {}),
      });
    };

    child.once("error", (err: NodeJS.ErrnoException) => {
      finish(null, null, err.code ?? "SPAWN_ERROR");
    });

    child.once("close", (code, sig) => {
      finish(code, sig);
    });
  });
};

function createDefaultHostInspector(): HostProbeInspector {
  return {
    platform: process.platform,
    arch: process.arch,
    getUid: () => (typeof process.getuid === "function" ? process.getuid() : null),
    getGid: () => (typeof process.getgid === "function" ? process.getgid() : null),
    getUsername: () => {
      try {
        return userInfo().username || null;
      } catch {
        return null;
      }
    },
    getHomeDir: () => {
      const envHome = process.env.STARDUST_SANDBOX_HOME ?? process.env.HOME;
      if (envHome && isAbsolute(envHome)) return envHome;
      try {
        const h = userInfo().homedir;
        return h && isAbsolute(h) ? h : null;
      } catch {
        return null;
      }
    },
    getXdgRuntimeDir: () => {
      const xdg = process.env.STARDUST_SANDBOX_XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR;
      if (xdg && isAbsolute(xdg)) return xdg;
      if (typeof process.getuid === "function") {
        const candidate = `/run/user/${process.getuid()}`;
        return candidate;
      }
      return null;
    },
    resolveBinary: async (candidates) => {
      for (const candidate of candidates) {
        if (!candidate || !isAbsolute(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) continue;
        try {
          const st = await lstat(candidate);
          const resolved = await realpath(candidate);
          const targetStat = await lstat(resolved);
          if (!targetStat.isFile()) continue;
          if (process.platform !== "win32" && (targetStat.mode & 0o002) !== 0) {
            continue; // Refuse world-writable binary!
          }
          await access(resolved, fsConstants.X_OK);
          void st;
          return resolved;
        } catch {
          continue;
        }
      }
      return null;
    },
    readTextIfExists: async (filePath) => {
      try {
        return await readFile(filePath, "utf8");
      } catch {
        return null;
      }
    },
    pathReadableWritable: async (dirPath) => {
      try {
        const st = await lstat(dirPath);
        if (!st.isDirectory() || st.isSymbolicLink()) return { exists: false, writable: false };
        try {
          await access(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
          return { exists: true, writable: true };
        } catch {
          return { exists: true, writable: false };
        }
      } catch {
        return { exists: false, writable: false };
      }
    },
    statfsBytes: async (targetPath) => {
      try {
        const raw = await statfs(targetPath, { bigint: true });
        const bsize = BigInt(raw.bsize);
        const free = BigInt(raw.bfree) * bsize;
        const avail = BigInt(raw.bavail) * bsize;
        const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
        return {
          freeBytes: free <= maxSafe ? Number(free) : Number.MAX_SAFE_INTEGER,
          availableBytes: avail <= maxSafe ? Number(avail) : Number.MAX_SAFE_INTEGER,
        };
      } catch {
        return { freeBytes: null, availableBytes: null };
      }
    },
    computeDirectoryBytesBounded: async (dirPath, maxEntries = 25_000) => {
      try {
        const rootSt = await lstat(dirPath);
        if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return null;
        let total = 0;
        let seen = 0;
        const queue = [dirPath];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          let names: string[];
          try {
            names = await readdir(cur);
          } catch {
            return null;
          }
          for (const name of names) {
            if (++seen > maxEntries) return null;
            try {
              const st = await lstat(join(cur, name));
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) queue.push(join(cur, name));
              else if (st.isFile()) total += st.size;
            } catch {
              continue;
            }
          }
        }
        return total;
      } catch {
        return null;
      }
    },
  };
}

function hasSubIdEntry(fileText: string | null, username: string | null, uid: number | null): boolean {
  if (!fileText) return false;
  for (const rawLine of fileText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const [owner, startStr, countStr] = parts as [string, string, string];
    const start = Number(startStr);
    const count = Number(countStr);
    if (!Number.isInteger(start) || !Number.isInteger(count) || count < 1000) continue;
    if ((username && owner === username) || (uid !== null && owner === String(uid))) {
      return true;
    }
  }
  return false;
}

function parseCapBndAllowsSetuidSetgid(procStatusText: string | null): boolean | null {
  if (!procStatusText) return null;
  const match = /^CapBnd:\s*([0-9a-fA-F]{16})\s*$/m.exec(procStatusText);
  if (!match) return null;
  try {
    const mask = BigInt(`0x${match[1]}`);
    return (mask & CAP_SETUID_BIT) !== 0n && (mask & CAP_SETGID_BIT) !== 0n;
  } catch {
    return null;
  }
}

function parseSelfCgroupRelativePath(procCgroupText: string | null): string | null {
  if (!procCgroupText) return null;
  for (const line of procCgroupText.split(/\r?\n/)) {
    if (line.startsWith("0::")) {
      const rel = line.slice(3).trim();
      return rel || "/";
    }
  }
  return null;
}

function encodeLabelJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeLabelJson<T>(encoded: string | undefined): T | null {
  if (!encoded || typeof encoded !== "string") return null;
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export class PodmanRuntime implements SandboxRuntime {
  private readonly dataRoot: string;
  private readonly durableRuntimeRoot: string;
  private readonly appRoot: string;
  private readonly configuredSandboxRoot: string | null;
  private readonly configuredPodmanBinary: string | null;
  private readonly baseImage: string;
  private readonly explicitCgroupManager: "systemd" | "cgroupfs" | undefined;
  private readonly storageService: Pick<StorageService, "verifySandboxMountSources" | "resolveSandboxMountPlan"> | undefined;
  private readonly logs: LogService;
  private readonly runner: PodmanCommandRunner;
  private readonly host: HostProbeInspector;

  private readonly installationFilePath: string;
  private readonly verificationReportPath: string;
  private installationId: string | null = null;
  private cachedCapabilities: RuntimeCapabilities;
  private resolvedPodmanBinary: string | null = null;

  constructor(options: PodmanRuntimeOptions = {}) {
    this.durableRuntimeRoot = options.durableRuntimeRoot
      ? resolve(options.durableRuntimeRoot)
      : runtimePaths.storageRoot;
    this.appRoot = options.appRoot ? resolve(options.appRoot) : applicationRoot;
    this.dataRoot = options.dataRoot ? resolve(options.dataRoot) : join(this.durableRuntimeRoot, "data");
    const envSandboxRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim();
    this.configuredSandboxRoot = options.sandboxRuntimeRoot
      ? resolve(options.sandboxRuntimeRoot)
      : envSandboxRoot
        ? resolve(envSandboxRoot)
        : null;
    const envPodmanBin = process.env.STARDUST_PODMAN_BINARY?.trim();
    this.configuredPodmanBinary = options.podmanBinary ?? (envPodmanBin || null);
    const candidateImage = options.baseImage ?? process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() ?? DEFAULT_SANDBOX_BASE_IMAGE;
    if (!BASE_IMAGE_NAME_RE.test(candidateImage) || candidateImage.startsWith("-")) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "基础镜像标识格式不安全或无效。");
    }
    this.baseImage = candidateImage;
    this.explicitCgroupManager = options.cgroupManager;
    this.storageService = options.storageService;
    this.logs = options.logs ?? logger;
    this.runner = options.runner ?? defaultPodmanCommandRunner;
    this.host = options.hostInspector ?? createDefaultHostInspector();

    this.installationFilePath = join(this.dataRoot, "sandbox-installation.json");
    this.verificationReportPath = join(this.dataRoot, "sandbox-verification-report.json");
    this.cachedCapabilities = createInitialUnknownCapabilities(this.baseImage);
  }

  get verificationReportFilePath(): string {
    return this.verificationReportPath;
  }

  get baseImageName(): string {
    return this.baseImage;
  }

  getCachedCapabilities(): RuntimeCapabilities {
    return structuredClone(this.cachedCapabilities);
  }

  async ensureInstallationId(): Promise<string> {
    if (this.installationId) return this.installationId;
    await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
    try {
      const st = await lstat(this.installationFilePath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const parsed = JSON.parse(await readFile(this.installationFilePath, "utf8")) as Partial<PersistedInstallationMeta>;
        if (
          parsed?.format === 1 &&
          typeof parsed.installationId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.installationId)
        ) {
          this.installationId = parsed.installationId.toLowerCase();
          return this.installationId;
        }
      }
    } catch {
      // Generate fresh installation ID below if absent.
    }
    const freshId = randomUUID().toLowerCase();
    const meta: PersistedInstallationMeta = {
      format: 1,
      installationId: freshId,
      createdAt: new Date().toISOString(),
    };
    await atomicWriteJson0600(this.installationFilePath, meta);
    this.installationId = freshId;
    return freshId;
  }

  async readVerificationReport(): Promise<SandboxVerificationReport | null> {
    try {
      const st = await lstat(this.verificationReportPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return null;
      const parsed = JSON.parse(await readFile(this.verificationReportPath, "utf8")) as SandboxVerificationReport;
      if (!parsed || parsed.format !== 1 || typeof parsed.verifiedAt !== "string" || !Array.isArray(parsed.scenarios)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private assertIsolatedSandboxRoot(candidateRoot: string): void {
    // CRITICAL (Section 二十): Podman graphroot/state MUST NOT live inside STARDUST_STORAGE_ROOT (shared/)
    // or applicationRoot, so Podman overlay layers, hardlinks, and whiteout nodes never break Lifecycle backups!
    if (
      isInsideOrSamePath(this.durableRuntimeRoot, candidateRoot) ||
      isInsideOrSamePath(candidateRoot, this.durableRuntimeRoot) ||
      isInsideOrSamePath(this.appRoot, candidateRoot)
    ) {
      throw new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        "Podman 运行时数据目录不得位于 STARDUST_STORAGE_ROOT（shared）或应用程序目录内部，以免污染整机备份归档。",
      );
    }
  }

  private buildCleanPodmanEnv(): Record<string, string> {
    const homeDir =
      this.configuredSandboxRoot
        ? join(this.configuredSandboxRoot, "home")
        : (this.host.getHomeDir() ?? "/tmp");
    const xdgRuntime = this.host.getXdgRuntimeDir();
    const env: Record<string, string> = {
      PATH: SAFE_PODMAN_ENV_PATH,
      HOME: homeDir,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    if (xdgRuntime) {
      env.XDG_RUNTIME_DIR = xdgRuntime;
    }
    if (this.configuredSandboxRoot) {
      env.XDG_DATA_HOME = join(this.configuredSandboxRoot, "xdg-data");
      env.XDG_CONFIG_HOME = join(this.configuredSandboxRoot, "xdg-config");
      env.TMPDIR = join(this.configuredSandboxRoot, "tmp");
    }
    return env;
  }

  private buildGlobalPodmanArgs(): string[] {
    const args: string[] = ["--events-backend=file", "--syslog=false"];
    if (this.configuredSandboxRoot) {
      this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      args.push(
        "--root",
        join(this.configuredSandboxRoot, "graphroot"),
        "--runroot",
        join(this.configuredSandboxRoot, "runroot"),
      );
    }
    if (this.explicitCgroupManager) {
      args.push("--cgroup-manager", this.explicitCgroupManager);
    }
    return args;
  }

  private async resolveTrustedPodmanBinary(): Promise<string | null> {
    const candidates = this.configuredPodmanBinary
      ? [this.configuredPodmanBinary]
      : [...TRUSTED_PODMAN_CANDIDATES];
    const resolved = await this.host.resolveBinary(candidates);
    this.resolvedPodmanBinary = resolved;
    return resolved;
  }

  private async execPodman(
    subArgs: readonly string[],
    options: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      stdin?: string | Uint8Array;
      signal?: AbortSignal;
      onStdoutChunk?: (chunk: Buffer) => void;
      onStderrChunk?: (chunk: Buffer) => void;
    } = {},
  ): Promise<CommandRunResult> {
    const bin = this.resolvedPodmanBinary ?? (await this.resolveTrustedPodmanBinary());
    if (!bin) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "未在可信系统路径找到 Podman 可执行文件。");
    }
    if (this.configuredSandboxRoot) {
      this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      for (const sub of ["home", "xdg-data", "xdg-config", "tmp", "graphroot", "runroot"]) {
        await mkdir(join(this.configuredSandboxRoot, sub), { recursive: true, mode: 0o700 });
      }
    }
    const argv = [...this.buildGlobalPodmanArgs(), ...subArgs];
    return await this.runner(bin, argv, {
      env: this.buildCleanPodmanEnv(),
      timeoutMs: options.timeoutMs ?? 15_000,
      maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onStdoutChunk ? { onStdoutChunk: options.onStdoutChunk } : {}),
      ...(options.onStderrChunk ? { onStderrChunk: options.onStderrChunk } : {}),
    });
  }

  async probe(options: RuntimeProbeOptions = {}): Promise<RuntimeCapabilities> {
    const checkedAt = new Date().toISOString();
    const uid = this.host.getUid();
    const gid = this.host.getGid();
    const username = this.host.getUsername();
    const homeDir = this.host.getHomeDir();
    const xdgRuntimeDir = this.host.getXdgRuntimeDir();

    const warnings: RuntimeDiagnosticItem[] = [];
    const failureReasons: RuntimeDiagnosticItem[] = [];

    const caps: RuntimeCapabilities = {
      ...createInitialUnknownCapabilities(this.baseImage),
      checkedAt,
      probeMode: "lightweight",
      platform: this.host.platform,
      arch: this.host.arch,
      runtimeUser: {
        uid,
        gid,
        username,
        homeDir,
        xdgRuntimeDir,
      },
      warnings,
      failureReasons,
    };

    // 1. Platform gate (Windows / macOS fail closed cleanly without touching host)
    if (this.host.platform !== "linux") {
      caps.status = "unavailable";
      failureReasons.push({
        code: "UNSUPPORTED_PLATFORM",
        message: `当前运行平台为 ${this.host.platform}；Stardust Rootless Podman 沙盒运行时仅在 Linux 宿主机上可用。`,
      });
      caps.systemdCompatibility = {
        coreServiceDetected: false,
        capabilityBoundingSetRestricted: false,
        cgroupDelegated: false,
        summary: "非 Linux 开发环境，未启用 Linux systemd 与 Rootless Podman 运行时。",
      };
      this.cachedCapabilities = caps;
      return structuredClone(caps);
    }

    if (this.configuredSandboxRoot) {
      try {
        this.assertIsolatedSandboxRoot(this.configuredSandboxRoot);
      } catch (err) {
        caps.status = "unavailable";
        failureReasons.push({
          code: "INVALID_SANDBOX_RUNTIME_ROOT",
          message: err instanceof Error ? err.message : "沙盒运行时根目录配置不安全。",
        });
        this.cachedCapabilities = caps;
        return structuredClone(caps);
      }
    }

    // 2. Host kernel & systemd boundary inspection (read-only /proc, /etc, /sys/fs/cgroup)
    if (uid === 0) {
      caps.rootless = false;
      failureReasons.push({
        code: "ROOT_EXECUTION_FORBIDDEN",
        message: "禁止以 root (UID 0) 直接运行沙盒运行时；必须使用低权限非特权用户运行 Rootless Podman。",
      });
    }

    const procStatus = await this.host.readTextIfExists("/proc/self/status");
    const capBndOk = parseCapBndAllowsSetuidSetgid(procStatus);
    caps.capabilityBoundingSetOk = capBndOk;
    if (capBndOk === false) {
      failureReasons.push({
        code: "CAPABILITY_BOUNDING_SET_RESTRICTED",
        message:
          "当前进程的 CapabilityBoundingSet 屏蔽了 CAP_SETUID / CAP_SETGID（如 stardust.service 默认仅保留 CAP_NET_BIND_SERVICE），导致 newuidmap / newgidmap 无法建立 Rootless 用户命名空间映射。需使用独立低权限沙盒运行账户及受控服务边界。",
      });
    }

    const [subuidText, subgidText, newuidmapBin, newgidmapBin] = await Promise.all([
      this.host.readTextIfExists("/etc/subuid"),
      this.host.readTextIfExists("/etc/subgid"),
      this.host.resolveBinary(["/usr/bin/newuidmap", "/bin/newuidmap"]),
      this.host.resolveBinary(["/usr/bin/newgidmap", "/bin/newgidmap"]),
    ]);

    caps.subuidConfigured = hasSubIdEntry(subuidText, username, uid);
    caps.subgidConfigured = hasSubIdEntry(subgidText, username, uid);
    caps.newuidmapAvailable = Boolean(newuidmapBin && newgidmapBin);
    caps.userNamespace = Boolean(
      caps.subuidConfigured && caps.subgidConfigured && caps.newuidmapAvailable && capBndOk !== false,
    );

    if (!caps.subuidConfigured || !caps.subgidConfigured) {
      failureReasons.push({
        code: "SUBUID_SUBGID_MISSING",
        message: `当前运行用户（${username ?? `UID ${uid}`}）缺少 /etc/subuid 或 /etc/subgid 从属 UID/GID 范围配置（需至少 65536 个映射 ID）。`,
      });
    }
    if (!caps.newuidmapAvailable) {
      failureReasons.push({
        code: "UIDMAP_HELPER_MISSING",
        message: "宿主机缺少 uidmap 工具（/usr/bin/newuidmap 与 /usr/bin/newgidmap）。",
      });
    }

    if (homeDir) {
      const homeCheck = await this.host.pathReadableWritable(homeDir);
      if (!homeCheck.exists && !this.configuredSandboxRoot) {
        failureReasons.push({
          code: "HOME_DIRECTORY_MISSING",
          message: `运行用户的 HOME 目录（${homeDir}）不存在（如 --no-create-home 系统账户），Rootless Podman 无法初始化默认存储。`,
        });
      }
    }

    // 3. cgroup v2 & controller delegation inspection
    const rootControllersText = await this.host.readTextIfExists("/sys/fs/cgroup/cgroup.controllers");
    const procCgroupText = await this.host.readTextIfExists("/proc/self/cgroup");
    let cgroupDelegated = false;

    if (rootControllersText !== null) {
      caps.cgroupVersion = "v2";
      const selfRel = parseSelfCgroupRelativePath(procCgroupText);
      const selfCgDir =
        selfRel && selfRel !== "/"
          ? join("/sys/fs/cgroup", selfRel.replace(/^\/+/, ""))
          : "/sys/fs/cgroup";
      const parentCgDir = selfCgDir === "/sys/fs/cgroup" ? "/sys/fs/cgroup" : dirname(selfCgDir);
      const effectiveControllersText =
        (await this.host.readTextIfExists(join(selfCgDir, "cgroup.controllers"))) ??
        (await this.host.readTextIfExists(join(parentCgDir, "cgroup.controllers"))) ??
        rootControllersText;
      const controllers = effectiveControllersText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      caps.cgroupControllers = controllers;

      const xdgCheck = xdgRuntimeDir ? await this.host.pathReadableWritable(xdgRuntimeDir) : { exists: false, writable: false };
      const selfCgCheck = await this.host.pathReadableWritable(selfCgDir);
      cgroupDelegated = Boolean(xdgCheck.writable || selfCgCheck.writable);

      caps.cpuLimitAvailable = controllers.includes("cpu") && cgroupDelegated;
      caps.memoryLimitAvailable = controllers.includes("memory") && cgroupDelegated;
      caps.pidsLimitAvailable = controllers.includes("pids") && cgroupDelegated;

      // cgroup v2 built-in cgroup.freeze is present on non-root cgroups in Linux >= 5.2
      const freezeFileCheck =
        selfCgDir !== "/sys/fs/cgroup"
          ? await this.host.readTextIfExists(join(selfCgDir, "cgroup.freeze"))
          : "0";
      caps.freezeResumeAvailable = freezeFileCheck !== null && cgroupDelegated;

      if (!cgroupDelegated) {
        warnings.push({
          code: "CGROUP_DELEGATION_UNCONFIRMED",
          message:
            "当前进程所在的 systemd cgroup 未启用用户级委派（如 Delegate=no 或缺少 /run/user/<uid> systemd user session），Rootless CPU/内存/PIDs/Freezer 控制可能受阻。",
        });
      }
      if (!controllers.includes("cpu") || !controllers.includes("memory") || !controllers.includes("pids")) {
        warnings.push({
          code: "CGROUP_CONTROLLERS_INCOMPLETE",
          message: `当前 cgroup v2 可用控制器为 [${controllers.join(", ") || "无"}]，缺少 cpu / memory / pids 中的至少一项（常见于未放开委派的 LXC 容器或未开启 systemd 委派）。`,
        });
      }
    } else {
      caps.cgroupVersion = "v1";
      caps.cpuLimitAvailable = false;
      caps.memoryLimitAvailable = false;
      caps.pidsLimitAvailable = false;
      caps.freezeResumeAvailable = false;
      failureReasons.push({
        code: "CGROUP_V2_REQUIRED",
        message: "检测到非 cgroup v2 环境；Rootless Podman 资源硬限制与安全冻结要求启用统一 cgroup v2 层级。",
      });
    }

    // 4. Podman binary & podman info inspection
    const podmanBin = await this.resolveTrustedPodmanBinary();
    caps.podmanBinary = podmanBin;
    caps.podmanInstalled = Boolean(podmanBin);

    if (!podmanBin) {
      failureReasons.push({
        code: "PODMAN_NOT_INSTALLED",
        message: "宿主机未安装 Podman（未在 /usr/bin/podman 或 /usr/local/bin/podman 找到可执行文件）。普通对话、上下文、记忆与存储功能不受影响。",
      });
    } else if (failureReasons.length === 0) {
      const infoRes = await this.execPodman(["info", "--format", "json"], {
        timeoutMs: 12_000,
        maxOutputBytes: 512 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (infoRes.exitCode !== 0) {
        const diag = sanitizeDiagnosticLine(infoRes.stderr.toString("utf8") || infoRes.stdout.toString("utf8"));
        failureReasons.push({
          code: "PODMAN_INFO_FAILED",
          message: `执行 podman info 失败：${diag || `退出码 ${infoRes.exitCode}`}`,
        });
      } else {
        try {
          const info = JSON.parse(infoRes.stdout.toString("utf8")) as {
            version?: { Version?: string };
            host?: {
              ociRuntime?: { name?: string };
              security?: { rootless?: boolean };
              cgroupVersion?: string;
            };
            store?: {
              graphDriverName?: string;
              graphRoot?: string;
              runRoot?: string;
              graphOptions?: Record<string, unknown>;
            };
          };
          caps.podmanVersion = info.version?.Version ?? null;
          caps.ociRuntime = info.host?.ociRuntime?.name ?? null;
          caps.rootless = typeof info.host?.security?.rootless === "boolean" ? info.host.security.rootless : uid !== 0;
          caps.storageDriver = info.store?.graphDriverName ?? null;
          caps.graphRoot = info.store?.graphRoot ?? null;
          caps.runRoot = info.store?.runRoot ?? null;

          if (caps.rootless !== true) {
            failureReasons.push({
              code: "PODMAN_NOT_ROOTLESS",
              message: "Podman 当前未处于 Rootless 模式，已拒绝启用。",
            });
          }
          if (
            caps.graphRoot &&
            (isInsideOrSamePath(this.durableRuntimeRoot, caps.graphRoot) ||
              isInsideOrSamePath(this.appRoot, caps.graphRoot))
          ) {
            failureReasons.push({
              code: "UNSAFE_GRAPHROOT_LOCATION",
              message: "Podman graphroot 位于 Stardust shared 数据目录或程序目录内部，会破坏备份归档隔离，已拒绝启用。",
            });
          }

          if (caps.graphRoot) {
            const fsBytes = await this.host.statfsBytes(dirname(caps.graphRoot));
            caps.filesystemFreeBytes = fsBytes.freeBytes;
            caps.filesystemAvailableBytes = fsBytes.availableBytes;
          }

          // Honest check for per-sandbox hard disk quota support (Section 十四):
          // Rootless overlay / fuse-overlayfs on ext4/btrfs does NOT provide unprivileged per-container hard disk quotas;
          // only XFS mounted with pquota and explicit overlay.size storage option supports hard quota.
          const graphOptsJson = JSON.stringify(info.store?.graphOptions ?? {});
          if (caps.storageDriver === "overlay" && /size/i.test(graphOptsJson)) {
            caps.diskHardQuotaAvailable = true;
            caps.diskHardQuotaDetail = "底层存储驱动已配置 overlay size 配额参数（仍需实机验证 XFS pquota 强制生效）。";
          } else {
            caps.diskHardQuotaAvailable = false;
            caps.diskHardQuotaDetail = `当前存储驱动为 ${caps.storageDriver ?? "未知"}（Rootless 模式），底层未提供单沙盒独立磁盘硬配额；S1 仅开放受控管理员技术验证，禁止面向不可信用户开放自动执行。`;
            warnings.push({
              code: "DISK_HARD_QUOTA_UNAVAILABLE",
              message: caps.diskHardQuotaDetail,
            });
          }

          // Base image presence check (read-only)
          const imgRes = await this.execPodman(["image", "exists", "--", this.baseImage], {
            timeoutMs: 8_000,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          caps.baseImagePresent = imgRes.exitCode === 0;
          if (!caps.baseImagePresent) {
            warnings.push({
              code: "BASE_IMAGE_NOT_BUILT",
              message: `尚未在当前 Podman 存储中构建官方沙盒基础镜像（${this.baseImage}）。请由管理员执行 scripts/sandbox/build-base-image.sh 构建。`,
            });
          }

          caps.persistenceAvailable = Boolean(caps.graphRoot);
          caps.readonlyMountAvailable = true;
          caps.networkIsolationAvailable = true;
        } catch {
          failureReasons.push({
            code: "PODMAN_INFO_PARSE_ERROR",
            message: "无法解析 podman info 返回的 JSON 数据。",
          });
        }
      }
    }

    const coreManagedService = process.env.STARDUST_MANAGED_ENDPOINT === "1";
    caps.systemdCompatibility = {
      coreServiceDetected: coreManagedService,
      capabilityBoundingSetRestricted: capBndOk === false,
      cgroupDelegated,
      summary:
        capBndOk === false
          ? "检测到受限的 systemd 服务边界（CapabilityBoundingSet 屏蔽了 CAP_SETUID/CAP_SETGID，且 stardust.service 使用 Delegate=no）；Core 服务本身不可直接启动 Rootless Podman，需通过独立低权限沙盒运行账户（如 stardust-sandbox）及启用 Delegate=yes 的独立服务单元执行。"
          : cgroupDelegated
            ? "当前运行环境具备用户命名空间与 cgroup v2 委派条件。"
            : "当前进程尚未处于已委派的 systemd user scope（建议使用 systemd-run --user --scope -p Delegate=yes 或独立沙盒服务单元运行）。",
    };

    // Determine final truthful status:
    // - Any failureReason -> "unavailable"
    // - Base image missing or CPU/memory/PIDs/freeze unavailable -> "degraded" (or "unavailable" if base image missing prevents creation)
    // - Check if a matching live verification report from current boot exists!
    const currentBootId = (await this.host.readTextIfExists("/proc/sys/kernel/random/boot_id"))?.trim() ?? null;
    const report = await this.readVerificationReport();
    const verifiedOnCurrentBoot = Boolean(
      report &&
        report.overallPassed &&
        report.baseImage === this.baseImage &&
        report.podmanVersion === caps.podmanVersion &&
        (!currentBootId || report.bootId === currentBootId),
    );

    if (failureReasons.length > 0) {
      caps.status = "unavailable";
    } else if (!caps.baseImagePresent) {
      caps.status = "unavailable";
      failureReasons.push({
        code: "BASE_IMAGE_MISSING",
        message: `缺少沙盒基础镜像 ${this.baseImage}，在构建基础镜像前不允许创建沙盒。`,
      });
    } else if (
      !caps.cpuLimitAvailable ||
      !caps.memoryLimitAvailable ||
      !caps.pidsLimitAvailable ||
      !caps.freezeResumeAvailable
    ) {
      caps.status = "degraded";
      warnings.push({
        code: "RESOURCE_LIMITS_DEGRADED",
        message: "CPU、内存、PIDs 或 Freezer cgroup 控制未完整就绪，环境仅处于受限降级状态，不得标记为完整可用。",
      });
    } else if (verifiedOnCurrentBoot) {
      caps.probeMode = "verified";
      caps.status = "available";
    } else {
      caps.status = "degraded";
      warnings.push({
        code: "LIVE_SELF_CHECK_REQUIRED",
        message:
          "轻量只读检查已通过，但当前启动周期尚未运行真实容器级自检（验证实际 cgroup 限额、真实冻结恢复与只读挂载），暂标记为受限状态（degraded）。管理员可运行 scripts/sandbox/verify-linux-runtime.mjs 完成实机验证。",
      });
    }

    this.cachedCapabilities = caps;
    return structuredClone(caps);
  }

  private containerNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}`;
  }

  private homeVolumeNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}-home`;
  }

  private outputVolumeNameFor(sandboxId: string): string {
    return `stardust-sbx-${sandboxId}-output`;
  }

  private async ensureRuntimePermitsOperation(allowDegraded = false, signal?: AbortSignal): Promise<RuntimeCapabilities> {
    const caps =
      this.cachedCapabilities.probeMode === "unprobed"
        ? await this.probe({ signal })
        : this.cachedCapabilities;
    if (caps.status === "unavailable") {
      const firstReason = caps.failureReasons[0]?.message ?? "当前宿主机环境不满足 Rootless Podman 安全运行条件。";
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, firstReason);
    }
    if (caps.status === "degraded" && !allowDegraded) {
      throw new SandboxRuntimeError(
        "SANDBOX_CAPABILITY_DEGRADED",
        503,
        "当前沙盒运行时处于未完整验证或受限降级状态（degraded），仅允许显式授权的管理员技术验证调用。",
      );
    }
    return caps;
  }

  private async resolveDesiredMounts(
    starcoreId: string | null,
    explicitVerifiedMounts?: readonly VerifiedReadonlyMount[],
  ): Promise<{ mounts: VerifiedReadonlyMount[]; fingerprint: string }> {
    if (explicitVerifiedMounts !== undefined) {
      for (const m of explicitVerifiedMounts) {
        if (
          !m.directory ||
          !isAbsolute(m.sourceRealPath) ||
          m.sourceRealPath.includes(",") ||
          m.sourceRealPath.includes("\n") ||
          !m.mountPath.startsWith("/mnt/") ||
          m.mode !== "ro" ||
          isInsideOrSamePath(m.sourceRealPath, this.durableRuntimeRoot) ||
          isInsideOrSamePath(m.sourceRealPath, this.dataRoot) ||
          isInsideOrSamePath(m.sourceRealPath, this.appRoot)
        ) {
          throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 422, "显式验证挂载项越出安全边界或格式无效。");
        }
      }
      const sorted = [...explicitVerifiedMounts].sort((a, b) => a.directory.localeCompare(b.directory, "en"));
      return {
        mounts: sorted,
        fingerprint: computeVerifiedMountsFingerprint(sorted),
      };
    }

    if (!starcoreId) {
      return {
        mounts: [],
        fingerprint: computeVerifiedMountsFingerprint([]),
      };
    }

    if (!this.storageService) {
      throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 503, "当前运行时未绑定 StorageService，无法验证星核挂载目录授权。");
    }

    const res = await this.storageService.verifySandboxMountSources(starcoreId);
    if (!res.ok) {
      throw new SandboxRuntimeError(
        res.errorCode ?? "SANDBOX_MOUNT_INVALID",
        403,
        res.errorMessage ?? "星核沙盒只读目录授权校验未通过。",
      );
    }
    return {
      mounts: res.mounts,
      fingerprint: res.fingerprint,
    };
  }

  private async inspectOwnedRawContainer(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const validId = validateSandboxId(id);
    const installationId = await this.ensureInstallationId();
    const cName = this.containerNameFor(validId);

    // First verify whether any container with cName exists and strictly check Stardust ownership labels!
    const res = await this.execPodman(["container", "inspect", "--format", "json", "--", cName], {
      timeoutMs: 10_000,
      maxOutputBytes: 512 * 1024,
      ...(signal ? { signal } : {}),
    });

    if (res.exitCode !== 0) {
      const errText = res.stderr.toString("utf8");
      if (/no such container|does not exist|not found/i.test(errText)) {
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒环境 ${validId} 不存在。`);
      }
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `查询沙盒状态失败：${sanitizeDiagnosticLine(errText)}`,
      );
    }

    let parsedList: unknown;
    try {
      parsedList = JSON.parse(res.stdout.toString("utf8"));
    } catch {
      throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "无法解析 Podman 容器检查输出。");
    }

    const rawObj = Array.isArray(parsedList) ? parsedList[0] : parsedList;
    if (!rawObj || typeof rawObj !== "object") {
      throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒环境 ${validId} 不存在。`);
    }

    const config = (rawObj as { Config?: { Labels?: Record<string, string> } }).Config;
    const labels = config?.Labels ?? {};
    if (
      labels[LABEL_MANAGED] !== "true" ||
      labels[LABEL_INSTALLATION_ID] !== installationId ||
      labels[LABEL_SANDBOX_ID] !== validId ||
      labels[LABEL_CONTRACT_VERSION] !== SANDBOX_CONTRACT_VERSION
    ) {
      this.logs.write("WARN", "sandbox", "检测到非当前 Stardust 实例创建的同名容器，已拒绝接管或操作。", {
        code: "SANDBOX_OWNERSHIP_MISMATCH",
        scope: validId,
      });
      throw new SandboxRuntimeError(
        "SANDBOX_OWNERSHIP_MISMATCH",
        403,
        "目标容器不属于当前 Stardust 实例，禁止接管、读取或修改。",
      );
    }

    return rawObj as Record<string, unknown>;
  }

  private async evaluateLiveMountStatus(
    starcoreId: string | null,
    appliedFingerprint: string,
    storedMounts: readonly StoredMountSummaryItem[],
  ): Promise<SandboxMountStatus> {
    const mountSummary = storedMounts.map((m) => ({
      directory: m.directory,
      mountPath: m.mountPath,
      mode: "ro" as const,
    }));

    if (!starcoreId) {
      // Explicit/unmounted sandboxes still verify that any explicit mount's underlying inode has not changed on host!
      for (const m of storedMounts) {
        try {
          const st = await lstat(m.sourceRealPath);
          if (!st.isDirectory() || st.isSymbolicLink() || (m.ino !== 0 && st.ino !== 0 && (st.ino !== m.ino || st.dev !== m.dev))) {
            return {
              appliedFingerprint,
              currentFingerprint: null,
              mounts: mountSummary,
              reconfigurationRequired: true,
              reason: `挂载目录 ${m.directory} 底层节点已变更或不可访问，必须重新配置挂载。`,
            };
          }
        } catch {
          return {
            appliedFingerprint,
            currentFingerprint: null,
            mounts: mountSummary,
            reconfigurationRequired: true,
            reason: `挂载目录 ${m.directory} 已不存在，必须重新配置挂载。`,
          };
        }
      }
      return {
        appliedFingerprint,
        currentFingerprint: appliedFingerprint,
        mounts: mountSummary,
        reconfigurationRequired: false,
      };
    }

    if (!this.storageService) {
      return {
        appliedFingerprint,
        currentFingerprint: null,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: "未连接 StorageService，无法复核星核目录挂载授权。",
      };
    }

    const check = await this.storageService.verifySandboxMountSources(starcoreId);
    if (!check.ok) {
      return {
        appliedFingerprint,
        currentFingerprint: null,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: check.errorMessage ?? "Storage 目录授权已失效或挂起。",
      };
    }

    if (check.fingerprint !== appliedFingerprint) {
      return {
        appliedFingerprint,
        currentFingerprint: check.fingerprint,
        mounts: mountSummary,
        reconfigurationRequired: true,
        reason: "管理员已修改或撤销 Storage 沙盒目录授权，原容器挂载配置已过期，需重新配置后方可继续使用。",
      };
    }

    return {
      appliedFingerprint,
      currentFingerprint: check.fingerprint,
      mounts: mountSummary,
      reconfigurationRequired: false,
    };
  }

  private mapRawInspectToState(
    raw: Record<string, unknown>,
    mountStatus: SandboxMountStatus,
    extra: {
      memoryUsageBytes?: number | null;
      effectiveCgroupLimits?: SandboxRuntimeState["effectiveCgroupLimits"];
      diskUsage?: SandboxDiskUsage | null;
    } = {},
  ): SandboxRuntimeState {
    const config = (raw.Config as { Image?: string; Labels?: Record<string, string> } | undefined) ?? {};
    const labels = config.Labels ?? {};
    const stateObj =
      (raw.State as {
        Status?: string;
        Running?: boolean;
        Paused?: boolean;
        OOMKilled?: boolean;
        Pid?: number;
        ExitCode?: number;
        Error?: string;
        StartedAt?: string;
        FinishedAt?: string;
      } | undefined) ?? {};
    const hostConfig = (raw.HostConfig as { NetworkMode?: string } | undefined) ?? {};

    const rawStatus = (stateObj.Status ?? "").toLowerCase();
    let state: SandboxState = "unknown";
    if (stateObj.Paused || rawStatus === "paused") {
      state = "frozen";
    } else if (stateObj.Running || rawStatus === "running") {
      state = "running";
    } else if (rawStatus === "created" || rawStatus === "configured") {
      state = "created";
    } else if (rawStatus === "exited" || rawStatus === "stopped") {
      state = stateObj.Error ? "error" : "stopped";
    } else if (stateObj.Error) {
      state = "error";
    }

    const displayNameObj = decodeLabelJson<{ name: string }>(labels[LABEL_DISPLAY_NAME_B64]);
    const resources =
      decodeLabelJson<SandboxResourceLimits>(labels[LABEL_RESOURCES_B64]) ?? normalizeSandboxResourceLimits();
    const starcoreRaw = labels[LABEL_STARCORE_ID] ?? "";

    return {
      id: labels[LABEL_SANDBOX_ID] ?? "",
      containerName: typeof raw.Name === "string" ? raw.Name.replace(/^\//, "") : "",
      containerId: typeof raw.Id === "string" ? raw.Id : null,
      installationId: labels[LABEL_INSTALLATION_ID] ?? "",
      contractVersion: labels[LABEL_CONTRACT_VERSION] ?? SANDBOX_CONTRACT_VERSION,
      displayName: displayNameObj?.name ?? null,
      starcoreId: starcoreRaw || null,
      image: config.Image ?? this.baseImage,
      state,
      createdAt: typeof raw.Created === "string" ? raw.Created : null,
      startedAt: stateObj.StartedAt && !stateObj.StartedAt.startsWith("0001-") ? stateObj.StartedAt : null,
      finishedAt: stateObj.FinishedAt && !stateObj.FinishedAt.startsWith("0001-") ? stateObj.FinishedAt : null,
      networkMode: hostConfig.NetworkMode === "none" ? "none" : "unknown",
      resources,
      mountStatus,
      pid: typeof stateObj.Pid === "number" && stateObj.Pid > 0 ? stateObj.Pid : null,
      running: Boolean(stateObj.Running && !stateObj.Paused),
      paused: Boolean(stateObj.Paused),
      oomKilled: Boolean(stateObj.OOMKilled),
      exitCode: typeof stateObj.ExitCode === "number" ? stateObj.ExitCode : null,
      memoryUsageBytes: extra.memoryUsageBytes ?? (state === "stopped" || state === "created" ? 0 : null),
      effectiveCgroupLimits: extra.effectiveCgroupLimits ?? null,
      diskUsage: extra.diskUsage ?? null,
      errorDiagnostic: stateObj.Error ? sanitizeDiagnosticLine(stateObj.Error) : null,
    };
  }

  private async readContainerCgroupTelemetry(raw: Record<string, unknown>): Promise<{
    memoryUsageBytes: number | null;
    effectiveCgroupLimits: SandboxRuntimeState["effectiveCgroupLimits"];
  }> {
    const stateObj = (raw.State as { CgroupPath?: string; Running?: boolean; Paused?: boolean } | undefined) ?? {};
    const cgRel = stateObj.CgroupPath;
    if (!cgRel || typeof cgRel !== "string" || (!stateObj.Running && !stateObj.Paused)) {
      return {
        memoryUsageBytes: stateObj.Running || stateObj.Paused ? null : 0,
        effectiveCgroupLimits: null,
      };
    }

    const cgDir = join("/sys/fs/cgroup", cgRel.replace(/^\/+/, ""));
    const [memCurText, memMaxText, cpuMaxText, pidsMaxText] = await Promise.all([
      this.host.readTextIfExists(join(cgDir, "memory.current")),
      this.host.readTextIfExists(join(cgDir, "memory.max")),
      this.host.readTextIfExists(join(cgDir, "cpu.max")),
      this.host.readTextIfExists(join(cgDir, "pids.max")),
    ]);

    const parseByteVal = (txt: string | null): number | null => {
      if (!txt) return null;
      const t = txt.trim();
      if (!/^\d+$/.test(t)) return null;
      const n = Number(t);
      return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
    };

    let cpuQuotaUs: number | null = null;
    let cpuPeriodUs: number | null = null;
    if (cpuMaxText) {
      const [qStr, pStr] = cpuMaxText.trim().split(/\s+/);
      if (qStr && /^\d+$/.test(qStr)) cpuQuotaUs = Number(qStr);
      if (pStr && /^\d+$/.test(pStr)) cpuPeriodUs = Number(pStr);
    }

    const memoryUsageBytes = parseByteVal(memCurText);
    const memoryMaxBytes = parseByteVal(memMaxText);
    const pidsMax = parseByteVal(pidsMaxText);

    const hasAnyLimit = cpuQuotaUs !== null || memoryMaxBytes !== null || pidsMax !== null;
    return {
      memoryUsageBytes,
      effectiveCgroupLimits: hasAnyLimit
        ? {
            cpuQuotaUs,
            cpuPeriodUs,
            memoryMaxBytes,
            pidsMax,
          }
        : null,
    };
  }

  private async ensurePersistentVolume(volName: string, id: string, installationId: string, role: "home" | "output", signal?: AbortSignal): Promise<void> {
    const inspectRes = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
      timeoutMs: 8_000,
      ...(signal ? { signal } : {}),
    });
    if (inspectRes.exitCode === 0) {
      const arr = JSON.parse(inspectRes.stdout.toString("utf8")) as { Labels?: Record<string, string> }[];
      const labels = arr[0]?.Labels ?? {};
      if (
        labels[LABEL_MANAGED] !== "true" ||
        labels[LABEL_INSTALLATION_ID] !== installationId ||
        labels[LABEL_SANDBOX_ID] !== id
      ) {
        throw new SandboxRuntimeError("SANDBOX_OWNERSHIP_MISMATCH", 403, `持久卷 ${volName} 不归属当前 Stardust 沙盒实例。`);
      }
      return;
    }

    const createRes = await this.execPodman(
      [
        "volume",
        "create",
        "--label",
        `${LABEL_MANAGED}=true`,
        "--label",
        `${LABEL_INSTALLATION_ID}=${installationId}`,
        "--label",
        `${LABEL_SANDBOX_ID}=${id}`,
        "--label",
        `${LABEL_CONTRACT_VERSION}=${SANDBOX_CONTRACT_VERSION}`,
        "--label",
        `io.stardust.volume_role=${role}`,
        "--",
        volName,
      ],
      { timeoutMs: 10_000, ...(signal ? { signal } : {}) },
    );
    if (createRes.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `创建沙盒持久卷失败：${sanitizeDiagnosticLine(createRes.stderr.toString("utf8"))}`,
      );
    }
  }

  private async createContainerInternal(params: {
    id: string;
    installationId: string;
    displayName: string | null;
    starcoreId: string | null;
    resources: SandboxResourceLimits;
    mounts: readonly VerifiedReadonlyMount[];
    fingerprint: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const cName = this.containerNameFor(params.id);
    const homeVol = this.homeVolumeNameFor(params.id);
    const outVol = this.outputVolumeNameFor(params.id);

    await this.ensurePersistentVolume(homeVol, params.id, params.installationId, "home", params.signal);
    await this.ensurePersistentVolume(outVol, params.id, params.installationId, "output", params.signal);

    const storedMounts: StoredMountSummaryItem[] = params.mounts.map((m) => ({
      directory: m.directory,
      directoryId: m.directoryId,
      mountPath: m.mountPath,
      sourceRealPath: m.sourceRealPath,
      dev: m.dev,
      ino: m.ino,
    }));

    const labels: [string, string][] = [
      [LABEL_MANAGED, "true"],
      [LABEL_INSTALLATION_ID, params.installationId],
      [LABEL_SANDBOX_ID, params.id],
      [LABEL_CONTRACT_VERSION, SANDBOX_CONTRACT_VERSION],
      [LABEL_STARCORE_ID, params.starcoreId ?? ""],
      [LABEL_MOUNT_FINGERPRINT, params.fingerprint],
      [LABEL_MOUNTS_B64, encodeLabelJson(storedMounts)],
      [LABEL_RESOURCES_B64, encodeLabelJson(params.resources)],
    ];
    if (params.displayName) {
      labels.push([LABEL_DISPLAY_NAME_B64, encodeLabelJson({ name: params.displayName })]);
    }

    const createArgs: string[] = [
      "container",
      "create",
      "--name",
      cName,
      "--hostname",
      "sandbox",
      "--network",
      "none",
      "--userns",
      "keep-id:uid=1000,gid=1000",
      "--user",
      "1000:1000",
      "--workdir",
      "/home/agent",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--cpus",
      String(params.resources.cpus),
      "--memory",
      `${params.resources.memoryBytes}b`,
      "--memory-swap",
      `${params.resources.memorySwapBytes}b`,
      "--pids-limit",
      String(params.resources.pidsLimit),
      "--shm-size",
      `${params.resources.shmBytes}b`,
      "--mount",
      `type=volume,src=${homeVol},dst=/home/agent,nosuid=true,nodev=true`,
      "--mount",
      `type=volume,src=${outVol},dst=/output,nosuid=true,nodev=true`,
    ];

    for (const m of params.mounts) {
      createArgs.push(
        "--mount",
        `type=bind,src=${m.sourceRealPath},dst=${m.mountPath},ro=true,nosuid=true,nodev=true`,
      );
    }

    for (const [k, v] of labels) {
      createArgs.push("--label", `${k}=${v}`);
    }

    createArgs.push("--", this.baseImage);

    const res = await this.execPodman(createArgs, {
      timeoutMs: 30_000,
      ...(params.signal ? { signal: params.signal } : {}),
    });

    if (res.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `创建沙盒容器失败：${sanitizeDiagnosticLine(res.stderr.toString("utf8"))}`,
      );
    }
  }

  async create(request: SandboxCreateRequest): Promise<SandboxRuntimeInstance> {
    const id = validateSandboxId(request.id);
    if (request.networkMode !== undefined && request.networkMode !== "none") {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "S1 沙盒运行时默认且仅允许无外部网络模式（networkMode = none）。");
    }
    const displayName =
      typeof request.displayName === "string" && request.displayName.trim()
        ? request.displayName.trim().slice(0, 120)
        : null;
    const starcoreId =
      typeof request.starcoreId === "string" && request.starcoreId.trim()
        ? request.starcoreId.trim()
        : null;
    if (starcoreId && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(starcoreId)) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "关联星核 ID 格式无效。");
    }

    await this.ensureRuntimePermitsOperation(Boolean(request.allowDegradedForAdminVerify), request.signal);
    const installationId = await this.ensureInstallationId();
    const resources = normalizeSandboxResourceLimits(request.resources);

    // Reject duplicate creation without clobbering existing sandbox
    const checkExisting = await this.execPodman(
      ["container", "exists", "--", this.containerNameFor(id)],
      { timeoutMs: 8_000, ...(request.signal ? { signal: request.signal } : {}) },
    );
    if (checkExisting.exitCode === 0) {
      throw new SandboxRuntimeError("SANDBOX_ALREADY_EXISTS", 409, `沙盒 ${id} 已存在，不会覆盖现有持久环境。`);
    }

    const { mounts, fingerprint } = await this.resolveDesiredMounts(starcoreId, request.explicitVerifiedMounts);

    await this.createContainerInternal({
      id,
      installationId,
      displayName,
      starcoreId,
      resources,
      mounts,
      fingerprint,
      ...(request.signal ? { signal: request.signal } : {}),
    });

    this.logs.write("INFO", "sandbox", "已创建 Linux 沙盒实例。", {
      code: "SANDBOX_CREATED",
      scope: id,
      ...(starcoreId ? { channel: starcoreId } : {}),
    });

    return await this.inspect(id, { ...(request.signal ? { signal: request.signal } : {}) });
  }

  private async quarantineAndStopOnMountDrift(id: string, currentState: SandboxState, reason: string): Promise<never> {
    const cName = this.containerNameFor(id);
    if (currentState === "frozen") {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }
    if (currentState === "running" || currentState === "frozen") {
      await this.execPodman(["container", "stop", "-t", "2", "--", cName], { timeoutMs: 12_000 }).catch(() => {});
    }
    this.logs.write("WARN", "sandbox", "沙盒挂载目录授权已变更或失效，已隔离停止旧容器并阻止继续执行。", {
      code: "SANDBOX_MOUNT_RECONFIG_REQUIRED",
      scope: id,
    });
    throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, reason);
  }

  async start(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const state = await this.inspect(validId, { signal: options.signal });

    if (state.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        state.state,
        state.mountStatus.reason ?? "沙盒挂载授权已过期，需重新配置挂载后方可启动。",
      );
    }

    if (state.state === "running") return;
    if (state.state === "frozen") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        "沙盒当前处于冻结（frozen）状态，请调用 resume 恢复，而非 start。",
      );
    }

    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "start", "--", cName], {
      timeoutMs: 20_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `启动沙盒失败：${sanitizeDiagnosticLine(res.stderr.toString("utf8"))}`,
      );
    }

    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "running") {
      throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, `沙盒启动后未能进入 running 状态（实际状态：${post.state}）。`);
    }
    this.logs.write("INFO", "sandbox", "沙盒已启动。", { code: "SANDBOX_STARTED", scope: validId });
  }

  async freeze(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const pre = await this.inspect(validId, { signal: options.signal });
    if (pre.state === "frozen") return;
    if (pre.state !== "running") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `仅运行中（running）的沙盒可执行冻结，当前状态为 ${pre.state}。`,
      );
    }

    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "pause", "--", cName], {
      timeoutMs: 12_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_FREEZE_FAILED",
        503,
        `沙盒冻结（pause）失败：${sanitizeDiagnosticLine(res.stderr.toString("utf8"))}`,
      );
    }

    // Verify true kernel pause state rather than trusting exit code alone!
    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "frozen" || !post.paused) {
      throw new SandboxRuntimeError("SANDBOX_FREEZE_FAILED", 503, "执行冻结后容器真实状态未进入 paused/frozen。");
    }
    this.logs.write("INFO", "sandbox", "沙盒进程已真实冻结（cgroup freezer）。", {
      code: "SANDBOX_FROZEN",
      scope: validId,
    });
  }

  async resume(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const pre = await this.inspect(validId, { signal: options.signal });

    if (pre.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        pre.state,
        pre.mountStatus.reason ?? "沙盒冻结期间目录挂载授权已变更，已阻止在旧挂载下恢复并安全停止容器。",
      );
    }

    if (pre.state !== "frozen") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `仅冻结（frozen）状态的沙盒可执行 resume，当前状态为 ${pre.state}。`,
      );
    }

    const cName = this.containerNameFor(validId);
    const res = await this.execPodman(["container", "unpause", "--", cName], {
      timeoutMs: 12_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_RESUME_FAILED",
        503,
        `恢复冻结沙盒失败：${sanitizeDiagnosticLine(res.stderr.toString("utf8"))}`,
      );
    }

    const post = await this.inspect(validId, { signal: options.signal });
    if (post.state !== "running" || post.paused) {
      throw new SandboxRuntimeError("SANDBOX_RESUME_FAILED", 503, "执行恢复后容器真实状态未回到 running。");
    }
    this.logs.write("INFO", "sandbox", "沙盒已从冻结状态恢复运行。", { code: "SANDBOX_RESUMED", scope: validId });
  }

  async stop(id: string, options: { signal?: AbortSignal; timeoutSeconds?: number } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const pre = await this.inspect(validId, { signal: options.signal });
    if (pre.state === "stopped" || pre.state === "created") return;

    const cName = this.containerNameFor(validId);
    if (pre.state === "frozen") {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }

    const stopTimeout =
      typeof options.timeoutSeconds === "number" && Number.isInteger(options.timeoutSeconds) && options.timeoutSeconds >= 0 && options.timeoutSeconds <= 60
        ? options.timeoutSeconds
        : 5;

    const res = await this.execPodman(["container", "stop", "-t", String(stopTimeout), "--", cName], {
      timeoutMs: (stopTimeout + 10) * 1000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `停止沙盒失败：${sanitizeDiagnosticLine(res.stderr.toString("utf8"))}`,
      );
    }
    this.logs.write("INFO", "sandbox", "沙盒已停止（持久文件系统保留）。", { code: "SANDBOX_STOPPED", scope: validId });
  }

  private async queryDiskUsageForSandbox(id: string, raw: Record<string, unknown>, signal?: AbortSignal): Promise<SandboxDiskUsage> {
    const graphRoot = this.cachedCapabilities.graphRoot;
    const fsStats = graphRoot
      ? await this.host.statfsBytes(dirname(graphRoot))
      : { freeBytes: null, availableBytes: null };

    const sizeRw = typeof raw.SizeRw === "number" && raw.SizeRw >= 0 ? raw.SizeRw : null;
    const sizeRootFs = typeof raw.SizeRootFs === "number" && raw.SizeRootFs >= 0 ? raw.SizeRootFs : null;
    const imageBytes = sizeRootFs !== null && sizeRw !== null && sizeRootFs >= sizeRw ? sizeRootFs - sizeRw : null;

    const inspectVolumeBytes = async (volName: string): Promise<number | null> => {
      const vRes = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
        timeoutMs: 6_000,
        ...(signal ? { signal } : {}),
      });
      if (vRes.exitCode !== 0) return null;
      try {
        const arr = JSON.parse(vRes.stdout.toString("utf8")) as { Mountpoint?: string }[];
        const mp = arr[0]?.Mountpoint;
        return mp ? await this.host.computeDirectoryBytesBounded(mp) : null;
      } catch {
        return null;
      }
    };

    const [homeVolumeBytes, outputVolumeBytes, runtimeDataRootBytes] = await Promise.all([
      inspectVolumeBytes(this.homeVolumeNameFor(id)),
      inspectVolumeBytes(this.outputVolumeNameFor(id)),
      graphRoot ? this.host.computeDirectoryBytesBounded(graphRoot, 50_000) : Promise.resolve(null),
    ]);

    return {
      imageBytes,
      writableLayerBytes: sizeRw,
      homeVolumeBytes,
      outputVolumeBytes,
      runtimeDataRootBytes,
      filesystemFreeBytes: fsStats.freeBytes,
      filesystemAvailableBytes: fsStats.availableBytes,
    };
  }

  async inspect(id: string, options: { signal?: AbortSignal; includeDiskUsage?: boolean } = {}): Promise<SandboxRuntimeState> {
    const validId = validateSandboxId(id);
    const rawArgs = options.includeDiskUsage
      ? ["container", "inspect", "--size", "--format", "json", "--", this.containerNameFor(validId)]
      : null;

    let raw: Record<string, unknown>;
    if (rawArgs) {
      await this.inspectOwnedRawContainer(validId, options.signal);
      const sizedRes = await this.execPodman(rawArgs, {
        timeoutMs: 15_000,
        maxOutputBytes: 512 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (sizedRes.exitCode !== 0) {
        throw new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "读取沙盒存储层占用失败。");
      }
      const parsed = JSON.parse(sizedRes.stdout.toString("utf8")) as Record<string, unknown>[];
      raw = parsed[0]!;
    } else {
      raw = await this.inspectOwnedRawContainer(validId, options.signal);
    }

    const labels = ((raw.Config as { Labels?: Record<string, string> } | undefined)?.Labels) ?? {};
    const starcoreId = labels[LABEL_STARCORE_ID] || null;
    const appliedFp = labels[LABEL_MOUNT_FINGERPRINT] ?? "";
    const storedMounts = decodeLabelJson<StoredMountSummaryItem[]>(labels[LABEL_MOUNTS_B64]) ?? [];

    const [mountStatus, cgTelemetry, diskUsage] = await Promise.all([
      this.evaluateLiveMountStatus(starcoreId, appliedFp, storedMounts),
      this.readContainerCgroupTelemetry(raw),
      options.includeDiskUsage ? this.queryDiskUsageForSandbox(validId, raw, options.signal) : Promise.resolve(null),
    ]);

    return this.mapRawInspectToState(raw, mountStatus, {
      memoryUsageBytes: cgTelemetry.memoryUsageBytes,
      effectiveCgroupLimits: cgTelemetry.effectiveCgroupLimits,
      diskUsage,
    });
  }

  async execute(id: string, request: SandboxExecuteRequest): Promise<SandboxExecuteResult> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(request.allowDegradedForAdminVerify), request.signal);

    const hasArgv = Array.isArray(request.argv) && request.argv.length > 0;
    const hasShell = typeof request.shellCommand === "string" && request.shellCommand.length > 0;
    if ((hasArgv && hasShell) || (!hasArgv && !hasShell)) {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_INPUT",
        400,
        "执行请求必须且只能指定 argv 或 shellCommand 之一。",
      );
    }

    let commandArgv: string[];
    if (hasArgv) {
      if (
        request.argv!.length > 256 ||
        request.argv!.some((arg) => typeof arg !== "string" || arg.includes("\x00") || Buffer.byteLength(arg, "utf8") > 32_768)
      ) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "argv 参数包含非法字符或超出长度上限。");
      }
      commandArgv = [...request.argv!];
    } else {
      if (request.shellCommand!.includes("\x00") || Buffer.byteLength(request.shellCommand!, "utf8") > 131_072) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "shellCommand 包含空字节或超出 128 KiB 上限。");
      }
      // Interpreted strictly INSIDE the verified container, NEVER on the host!
      commandArgv = ["/bin/bash", "-lc", request.shellCommand!];
    }

    const cwd = validateSandboxPosixCwd(request.cwd);
    const cleanUserEnv = validateSandboxEnvMap(request.env);
    const timeoutMs =
      request.timeoutMs !== undefined
        ? Math.min(Math.max(100, Math.trunc(request.timeoutMs)), MAX_EXEC_TIMEOUT_MS)
        : DEFAULT_EXEC_TIMEOUT_MS;
    const maxOutputBytes =
      request.maxOutputBytes !== undefined
        ? Math.min(Math.max(256, Math.trunc(request.maxOutputBytes)), MAX_EXEC_OUTPUT_BYTES_CEILING)
        : DEFAULT_EXEC_MAX_OUTPUT_BYTES;

    const currentState = await this.inspect(validId, { signal: request.signal });
    if (currentState.mountStatus.reconfigurationRequired) {
      await this.quarantineAndStopOnMountDrift(
        validId,
        currentState.state,
        currentState.mountStatus.reason ?? "沙盒挂载授权已变更，已阻止在过期挂载下执行命令。",
      );
    }
    if (currentState.state !== "running") {
      throw new SandboxRuntimeError(
        "SANDBOX_INVALID_STATE",
        409,
        `沙盒当前状态为 ${currentState.state}，必须在 running 状态下执行命令。`,
      );
    }

    const execId = randomUUID();
    const cName = this.containerNameFor(validId);

    const execArgs: string[] = ["container", "exec"];
    if (request.stdin !== undefined) {
      execArgs.push("-i");
    }
    execArgs.push(
      "--user",
      "1000:1000",
      "--workdir",
      cwd,
      "--env",
      "HOME=/home/agent",
      "--env",
      "USER=agent",
      "--env",
      "LOGNAME=agent",
      "--env",
      "PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin",
      "--env",
      "LANG=C.UTF-8",
      "--env",
      `__STARDUST_EXEC_ID=${execId}`,
    );

    for (const [k, v] of Object.entries(cleanUserEnv)) {
      execArgs.push("--env", `${k}=${v}`);
    }

    execArgs.push(cName, "--", ...commandArgv);

    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();

    const runRes = await this.execPodman(execArgs, {
      timeoutMs,
      maxOutputBytes,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
      ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
    });

    let processConverged = true;
    let convergenceAction: ExecConvergenceAction = "none";

    // CRITICAL (Section 十九): Killing host `podman exec` does NOT guarantee in-sandbox processes exited!
    // Actively reap every in-sandbox process bearing __STARDUST_EXEC_ID; if PID table is saturated, stop container safely.
    if (runRes.timedOut || runRes.cancelled) {
      const reapRes = await this.execPodman(
        ["container", "exec", "--user", "1000:1000", cName, "--", "/bin/sh", "-c", IN_CONTAINER_REAPER_SCRIPT, "reap", execId],
        { timeoutMs: 5_000 },
      ).catch(() => null);

      if (reapRes && reapRes.exitCode === 0) {
        processConverged = true;
        convergenceAction = "reaped_exec_tree";
      } else {
        // Fallback safe convergence: forcibly kill & stop container so no untracked runaway process survives on host!
        const killRes = await this.execPodman(["container", "kill", "--", cName], { timeoutMs: 8_000 }).catch(() => null);
        await this.execPodman(["container", "stop", "-t", "1", "--", cName], { timeoutMs: 8_000 }).catch(() => null);
        processConverged = Boolean(killRes && killRes.exitCode === 0);
        convergenceAction = processConverged ? "container_stopped" : "unverified";
        this.logs.write("WARN", "sandbox", "命令超时或取消后无法单点回收子进程树，已安全停止整个沙盒容器以收敛负载。", {
          code: "SANDBOX_EXEC_CONVERGED_BY_STOP",
          scope: validId,
        });
      }
    }

    const finishedMs = Date.now();
    return {
      sandboxId: validId,
      execId,
      exitCode: runRes.timedOut || runRes.cancelled ? null : runRes.exitCode,
      stdout: runRes.stdout.toString("utf8"),
      stderr: runRes.stderr.toString("utf8"),
      stdoutBytes: runRes.stdout.byteLength,
      stderrBytes: runRes.stderr.byteLength,
      stdoutTruncated: runRes.stdoutTruncated,
      stderrTruncated: runRes.stderrTruncated,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      timedOut: runRes.timedOut,
      cancelled: runRes.cancelled,
      processConverged,
      convergenceAction,
    };
  }

  async reconfigureMounts(
    id: string,
    options: {
      explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SandboxRuntimeInstance> {
    const validId = validateSandboxId(id);
    await this.ensureRuntimePermitsOperation(Boolean(options.allowDegradedForAdminVerify), options.signal);
    const installationId = await this.ensureInstallationId();
    const existing = await this.inspect(validId, { signal: options.signal });

    // 1. Validate new desired mount set BEFORE touching the existing container!
    const { mounts, fingerprint } = await this.resolveDesiredMounts(
      existing.starcoreId,
      options.explicitVerifiedMounts,
    );

    // 2. Stop existing container cleanly and remove ONLY the container shell (keeping persistent /home/agent and /output volumes intact!).
    await this.stop(validId, { signal: options.signal });
    const cName = this.containerNameFor(validId);
    const rmRes = await this.execPodman(["container", "rm", "--", cName], {
      timeoutMs: 15_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (rmRes.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `移除旧挂载容器壳失败：${sanitizeDiagnosticLine(rmRes.stderr.toString("utf8"))}`,
      );
    }

    // 3. Recreate container re-attaching existing persistent volumes + newly verified /mnt/* read-only mounts.
    await this.createContainerInternal({
      id: validId,
      installationId,
      displayName: existing.displayName,
      starcoreId: existing.starcoreId,
      resources: existing.resources,
      mounts,
      fingerprint,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    this.logs.write("INFO", "sandbox", "已完成沙盒只读挂载配置更新（保留 /home/agent 与 /output 持久卷）。", {
      code: "SANDBOX_MOUNTS_RECONFIGURED",
      scope: validId,
    });

    return await this.inspect(validId, { signal: options.signal });
  }

  async list(options: { signal?: AbortSignal } = {}): Promise<SandboxRuntimeInstance[]> {
    const caps =
      this.cachedCapabilities.probeMode === "unprobed"
        ? await this.probe({ signal: options.signal })
        : this.cachedCapabilities;
    if (!caps.podmanInstalled || this.host.platform !== "linux") {
      return [];
    }

    const installationId = await this.ensureInstallationId();
    const psRes = await this.execPodman(
      [
        "container",
        "ls",
        "--all",
        "--filter",
        `label=${LABEL_MANAGED}=true`,
        "--filter",
        `label=${LABEL_INSTALLATION_ID}=${installationId}`,
        "--filter",
        `label=${LABEL_CONTRACT_VERSION}=${SANDBOX_CONTRACT_VERSION}`,
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: 12_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (psRes.exitCode !== 0) {
      return [];
    }

    const names = psRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("stardust-sbx-"));

    const results: SandboxRuntimeInstance[] = [];
    for (const cName of names) {
      const candidateId = cName.slice("stardust-sbx-".length);
      try {
        validateSandboxId(candidateId);
        const st = await this.inspect(candidateId, { signal: options.signal });
        results.push(st);
      } catch {
        // Ignore containers failing strict label or ID verification.
      }
    }
    return results;
  }

  async destroy(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const installationId = await this.ensureInstallationId();
    // Strictly verify ownership BEFORE deleting container or volumes!
    const existing = await this.inspect(validId, { signal: options.signal });
    const cName = this.containerNameFor(validId);

    if (existing.state === "frozen") {
      await this.execPodman(["container", "unpause", "--", cName], { timeoutMs: 8_000 }).catch(() => {});
    }
    if (existing.state === "running" || existing.state === "frozen") {
      await this.execPodman(["container", "stop", "-t", "2", "--", cName], { timeoutMs: 12_000 }).catch(() => {});
    }

    const rmContainer = await this.execPodman(["container", "rm", "-f", "--", cName], {
      timeoutMs: 15_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (rmContainer.exitCode !== 0) {
      throw new SandboxRuntimeError(
        "SANDBOX_COMMAND_FAILED",
        503,
        `销毁沙盒容器失败：${sanitizeDiagnosticLine(rmContainer.stderr.toString("utf8"))}`,
      );
    }

    // Remove ONLY the two owned, label-verified volumes for this sandbox; NEVER touch Storage or unknown volumes!
    for (const volName of [this.homeVolumeNameFor(validId), this.outputVolumeNameFor(validId)]) {
      const vInspect = await this.execPodman(["volume", "inspect", "--format", "json", "--", volName], {
        timeoutMs: 8_000,
      });
      if (vInspect.exitCode === 0) {
        try {
          const arr = JSON.parse(vInspect.stdout.toString("utf8")) as { Labels?: Record<string, string> }[];
          const labels = arr[0]?.Labels ?? {};
          if (
            labels[LABEL_MANAGED] === "true" &&
            labels[LABEL_INSTALLATION_ID] === installationId &&
            labels[LABEL_SANDBOX_ID] === validId
          ) {
            await this.execPodman(["volume", "rm", "--", volName], { timeoutMs: 10_000 });
          }
        } catch {
          // Leave unverified volumes untouched.
        }
      }
    }

    this.logs.write("INFO", "sandbox", "已销毁沙盒实例及其专属工作卷（Storage 已导出资源不受影响）。", {
      code: "SANDBOX_DESTROYED",
      scope: validId,
    });
  }
}
