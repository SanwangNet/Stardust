#!/usr/bin/env node
// @ts-check
/**
 * Stardust Sandbox S1 — Standalone Linux Technical Self-Check CLI
 *
 * Explicitly invoked by a Linux administrator (as the unprivileged sandbox user, NOT root)
 * to verify real Rootless Podman capabilities across Scenarios A through H without touching
 * real user Storage, SQLite databases, production Worker state, or existing containers.
 *
 * Usage:
 *   node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check [--report-out <file>] [--runtime-root <dir>] [--base-image <tag>]
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * @typedef {typeof import("../../apps/server/src/podman-runtime.js")} PodmanRuntimeModule
 * @typedef {typeof import("../../apps/server/src/sandbox-worker.js")} SandboxWorkerModule
 * @typedef {typeof import("../../apps/server/src/sandbox-worker-client.js")} SandboxWorkerClientModule
 * @typedef {typeof import("../../apps/server/src/storage-service.js")} StorageServiceModule
 * @typedef {typeof import("../../apps/server/src/logger.js")} LoggerModule
 * @typedef {import("../../apps/server/src/podman-runtime.js").PodmanRuntime} PodmanRuntimeInstance
 * @typedef {import("../../apps/server/src/sandbox-worker.js").SandboxWorkerServer} SandboxWorkerServerInstance
 * @typedef {import("../../apps/server/src/sandbox-worker-client.js").WorkerSandboxRuntimeClient} WorkerSandboxRuntimeClientInstance
 * @typedef {import("../../apps/server/src/storage-service.js").StarcoreDescriptor} StarcoreDescriptor
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").RuntimeCapabilities} RuntimeCapabilities
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxVerificationReport} SandboxVerificationReport
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxVerificationScenarioResult} SandboxVerificationScenarioResult
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Support both packaged release layout (`/opt/stardust/current/apps/server/dist/sandbox/scripts`)
// and repository source layout (`<repo>/scripts/sandbox`).
const isPackagedDistLayout = existsSync(join(resolve(__dirname, "..", ".."), "podman-runtime.js"));
const serverDistDir = isPackagedDistLayout
  ? resolve(__dirname, "..", "..")
  : resolve(__dirname, "..", "..", "apps", "server", "dist");
const detectedAppRoot = isPackagedDistLayout
  ? resolve(serverDistDir, "..", "..", "..")
  : resolve(__dirname, "..", "..");

// Reserve >= 640 MiB when selecting temp parent so StorageService's 512 MiB minFreeDiskBytes check
// does not fail on tiny RAM-backed tmpfs mounts when /var/tmp has ample rootfs disk space.
const PREFERRED_TEMP_FREE_BYTES = 640n * 1024n * 1024n;
const MAX_UNIX_SOCKET_BYTES = 100;

/**
 * Normalize path casing on Windows for accurate lexical containment comparison while keeping POSIX case-sensitive.
 *
 * @param {string} p
 * @returns {string}
 */
function normalizeForComparison(p) {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True if `candidatePath` equals `parentPath` or resides inside `parentPath`.
 *
 * @param {string} parentPath
 * @param {string} candidatePath
 * @returns {boolean}
 */
export function isInsideOrSamePath(parentPath, candidatePath) {
  const normParent = normalizeForComparison(parentPath);
  const normCandidate = normalizeForComparison(candidatePath);
  const rel = relative(normParent, normCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * True ONLY when neither path equals nor contains the other.
 *
 * @param {string} firstPath
 * @param {string} secondPath
 * @returns {boolean}
 */
export function arePathsNonOverlapping(firstPath, secondPath) {
  return !isInsideOrSamePath(firstPath, secondPath) && !isInsideOrSamePath(secondPath, firstPath);
}

/**
 * Resolve canonical `realpathSync` even when leaf path segments do not yet exist on disk,
 * by resolving the deepest existing ancestor directory and re-attaching remaining segments.
 *
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveCanonicalPathSync(targetPath) {
  const abs = resolve(targetPath);
  /** @type {string[]} */
  const tailSegments = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const realBase = realpathSync(cursor);
        return tailSegments.length > 0 ? join(realBase, ...tailSegments.reverse()) : realBase;
      } catch {
        // Fall through to walk up if transient permission error on leaf
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    const baseSegment = relative(parent, cursor);
    if (baseSegment) {
      tailSegments.push(baseSegment);
    }
    cursor = parent;
  }
}

/**
 * Verify that `workRoot` is strictly outside every protected root (checked bidirectionally on both
 * lexical `resolve(...)` paths and canonical `realpathSync(...)` paths).
 *
 * @param {string} workRoot
 * @param {readonly string[]} protectedRoots
 * @returns {void}
 */
export function assertIsolatedSelfCheckWorkRoot(workRoot, protectedRoots) {
  const workLexical = resolve(workRoot);
  const workCanonical = resolveCanonicalPathSync(workRoot);
  for (const rawRoot of protectedRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const rootLexical = resolve(trimmed);
    const rootCanonical = resolveCanonicalPathSync(trimmed);
    if (
      !arePathsNonOverlapping(workLexical, rootLexical) ||
      !arePathsNonOverlapping(workCanonical, rootCanonical) ||
      !arePathsNonOverlapping(workLexical, rootCanonical) ||
      !arePathsNonOverlapping(workCanonical, rootLexical)
    ) {
      throw new Error(
        `SELFCHECK_WORKDIR_ISOLATION_VIOLATION: 自检临时目录 (${workCanonical}) 与受保护目录 (${rootCanonical}) 存在路径重叠。`,
      );
    }
  }
}

/**
 * Allocate an isolated `0700` temporary working directory for self-check that NEVER overlaps with
 * `runtimeRoot`, `runRoot`, `appRoot`, or real Core `STARDUST_STORAGE_ROOT`, even when the caller
 * sets `TMPDIR="$runtime_root/tmp"` for Podman's own temporary storage.
 *
 * @param {{
 *   runtimeRoot?: string | null | undefined;
 *   runRoot?: string | null | undefined;
 *   appRoot?: string | null | undefined;
 *   extraProtectedRoots?: readonly (string | null | undefined)[] | undefined;
 *   candidateBaseDirs?: readonly (string | null | undefined)[] | undefined;
 * }} [options]
 * @returns {string}
 */
export function allocateIsolatedSelfCheckWorkRoot(options = {}) {
  /** @type {string[]} */
  const protectedRoots = [];
  const pushProtected = (/** @type {string | null | undefined} */ p) => {
    if (typeof p === "string" && p.trim()) {
      protectedRoots.push(p.trim());
    }
  };
  pushProtected(options.runtimeRoot);
  pushProtected(options.runRoot);
  pushProtected(options.appRoot);
  if (options.extraProtectedRoots) {
    for (const extra of options.extraProtectedRoots) {
      pushProtected(extra);
    }
  }

  const rawCandidates =
    options.candidateBaseDirs ??
    (process.platform === "win32"
      ? [process.env.TEMP, process.env.TMP, tmpdir()]
      : ["/tmp", "/var/tmp", process.env.TMPDIR, tmpdir(), process.env.XDG_RUNTIME_DIR]);

  /** @type {Array<{ canonicalBase: string; freeBytes: bigint | null }>} */
  const validBases = [];
  /** @type {Set<string>} */
  const seenBases = new Set();

  for (const rawCandidate of rawCandidates) {
    if (typeof rawCandidate !== "string" || !rawCandidate.trim()) continue;
    const candidateAbs = resolve(rawCandidate.trim());
    if (!existsSync(candidateAbs)) continue;

    let canonicalBase;
    try {
      canonicalBase = realpathSync(candidateAbs);
      const st = lstatSync(canonicalBase);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      accessSync(canonicalBase, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      continue;
    }

    const dedupeKey = normalizeForComparison(canonicalBase);
    if (seenBases.has(dedupeKey)) continue;
    seenBases.add(dedupeKey);

    // Check prospective child directory against all protected roots before touching disk
    const prospectiveChild = join(canonicalBase, "stardust-s1-selfcheck-probe00");
    try {
      assertIsolatedSelfCheckWorkRoot(prospectiveChild, protectedRoots);
    } catch {
      continue;
    }

    if (process.platform !== "win32") {
      const prospectiveSock = join(canonicalBase, "stardust-s1-selfcheck-000000", "ipc", "worker.sock");
      if (Buffer.byteLength(prospectiveSock, "utf8") > MAX_UNIX_SOCKET_BYTES) {
        continue;
      }
    }

    /** @type {bigint | null} */
    let freeBytes = null;
    try {
      const fsInfo = statfsSync(canonicalBase, { bigint: true });
      freeBytes = fsInfo.bavail * fsInfo.bsize;
    } catch {
      freeBytes = null;
    }
    validBases.push({ canonicalBase, freeBytes });
  }

  if (validBases.length === 0) {
    throw new Error(
      "SELFCHECK_NO_ISOLATED_TMPDIR: 未找到位于 Runtime 根目录、Core 数据目录及应用目录之外的可写安全临时父目录。",
    );
  }

  // Prefer a base directory with >= 640 MiB free space so StorageService disk reserve checks succeed reliably
  const preferred =
    validBases.find((b) => b.freeBytes !== null && b.freeBytes >= PREFERRED_TEMP_FREE_BYTES) ?? validBases[0];
  assert.ok(preferred);

  const createdRaw = mkdtempSync(join(preferred.canonicalBase, "stardust-s1-selfcheck-"));
  try {
    chmodSync(createdRaw, 0o700);
    const createdCanonical = realpathSync(createdRaw);
    const st = lstatSync(createdCanonical);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("SELFCHECK_WORKDIR_NOT_REAL_DIR: 自检临时目录不是真实目录。");
    }
    if (process.platform !== "win32") {
      if ((st.mode & 0o777) !== 0o700) {
        throw new Error(
          `SELFCHECK_WORKDIR_UNSAFE_MODE: 自检临时目录权限必须严格为 0700（实际为 0${(st.mode & 0o777).toString(8)}）。`,
        );
      }
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error("SELFCHECK_WORKDIR_UID_MISMATCH: 自检临时目录所有者与当前运行账户不一致。");
      }
    }
    assertIsolatedSelfCheckWorkRoot(createdCanonical, protectedRoots);
    if (createdRaw !== createdCanonical) {
      assertIsolatedSelfCheckWorkRoot(createdRaw, protectedRoots);
    }
    return createdCanonical;
  } catch (err) {
    try {
      rmSync(createdRaw, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of rejected candidate dir
    }
    throw err;
  }
}

/**
 * Recognizes direct CLI execution (including via `/opt/stardust/current -> releases/<sha>` symlink)
 * while preventing CLI execution when imported as a module in unit tests.
 *
 * @param {ImportMeta & { main?: unknown }} meta
 * @param {string | undefined} [argv1]
 * @param {readonly string[]} [execArgv]
 * @returns {boolean}
 */
export function isExecutedAsMainModule(meta, argv1 = process.argv[1], execArgv = process.execArgv) {
  if (typeof meta.main === "boolean") {
    return meta.main;
  }
  if (!argv1) {
    return false;
  }
  if (
    execArgv.some(
      (arg) =>
        arg === "-e" ||
        arg === "--eval" ||
        arg.startsWith("--eval=") ||
        arg === "-p" ||
        arg === "--print" ||
        arg.startsWith("--print="),
    )
  ) {
    return false;
  }
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return resolve(argv1) === resolve(fileURLToPath(meta.url));
  }
}

/**
 * @typedef {{
 *   confirmed: boolean;
 *   viaWorker: boolean;
 *   reportOut: string | null;
 *   runtimeRoot: string | null;
 *   runRoot: string | null;
 *   baseImage: string | undefined;
 * }} SelfCheckCliArgs
 */

/**
 * @param {readonly string[]} argv
 * @returns {SelfCheckCliArgs}
 */
export function parseArgs(argv) {
  /** @type {SelfCheckCliArgs} */
  const opts = {
    confirmed: false,
    viaWorker: true,
    reportOut: null,
    runtimeRoot: process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim() || null,
    runRoot: process.env.STARDUST_SANDBOX_RUNROOT?.trim() || null,
    baseImage: process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() || undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm-linux-self-check") {
      opts.confirmed = true;
    } else if (arg === "--via-worker") {
      opts.viaWorker = true;
    } else if (arg === "--direct") {
      opts.viaWorker = false;
    } else if (arg === "--report-out") {
      const next = argv[++i];
      if (!next) throw new Error("--report-out 需要指定输出 JSON 路径。");
      opts.reportOut = next;
    } else if (arg === "--runtime-root") {
      const next = argv[++i];
      if (!next) throw new Error("--runtime-root 需要指定隔离目录路径。");
      opts.runtimeRoot = next;
    } else if (arg === "--runroot") {
      const next = argv[++i];
      if (!next) throw new Error("--runroot 需要指定运行态目录路径。");
      opts.runRoot = next;
    } else if (arg === "--base-image") {
      const next = argv[++i];
      if (!next) throw new Error("--base-image 需要指定镜像标签。");
      opts.baseImage = next;
    } else {
      throw new Error(`未知参数：${arg ?? ""}`);
    }
  }
  return opts;
}

/**
 * @returns {Promise<void>}
 */
async function runLiveSelfCheckCli() {
  /** @type {SelfCheckCliArgs} */
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Stardust Sandbox S1] 参数错误：${msg}`);
    process.exit(2);
  }

  if (!args.confirmed) {
    console.error(
      [
        "Stardust Sandbox S1 — Linux 独立实机自检工具",
        "",
        "安全要求：",
        "  1. 仅在 Linux 非 root 运行时账户下由管理员主动执行；",
        "  2. 自检仅在临时隔离目录中模拟 Storage 挂载并创建专用测试容器，结束后自动精确清理；",
        "  3. 必须显式传入 --confirm-linux-self-check 参数以确认主动运行。",
        "",
        "示例命令：",
        "  npm run build",
        "  bash scripts/sandbox/build-base-image.sh",
        "  node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check",
      ].join("\n"),
    );
    process.exit(2);
  }

  if (process.platform !== "linux") {
    console.error(`[Stardust Sandbox S1] 当前平台为 ${process.platform}，无法执行真实 Linux Rootless Podman 自检。`);
    process.exit(1);
  }

  if (typeof process.getuid === "function" && process.getuid() === 0) {
    console.error("[Stardust Sandbox S1] 拒绝以 root (UID 0) 执行自检；请切换到非特权 Rootless Podman 运行账户。");
    process.exit(1);
  }

  const distPodmanPath = join(serverDistDir, "podman-runtime.js");
  const distStoragePath = join(serverDistDir, "storage-service.js");
  if (!existsSync(distPodmanPath) || !existsSync(distStoragePath)) {
    console.error(
      "[Stardust Sandbox S1] 未找到编译产物 podman-runtime.js，请确认在已构建的发布目录或执行 `npm run build` 后运行。",
    );
    process.exit(1);
  }

  const { PodmanRuntime } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(join(serverDistDir, "podman-runtime.js")).href)
  );
  const { SandboxWorkerServer } = /** @type {SandboxWorkerModule} */ (
    await import(pathToFileURL(join(serverDistDir, "sandbox-worker.js")).href)
  );
  const { WorkerSandboxRuntimeClient } = /** @type {SandboxWorkerClientModule} */ (
    await import(pathToFileURL(join(serverDistDir, "sandbox-worker-client.js")).href)
  );
  const { StorageService } = /** @type {StorageServiceModule} */ (
    await import(pathToFileURL(join(serverDistDir, "storage-service.js")).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (
    await import(pathToFileURL(join(serverDistDir, "logger.js")).href)
  );

  const extraProtectedRoots = [
    process.env.STARDUST_STORAGE_ROOT,
    process.env.STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT,
    "/opt/stardust/shared",
    ...(isInsideOrSamePath("/opt/stardust", detectedAppRoot) ? ["/opt/stardust"] : []),
  ];

  const workRoot = allocateIsolatedSelfCheckWorkRoot({
    runtimeRoot: args.runtimeRoot,
    runRoot: args.runRoot,
    appRoot: detectedAppRoot,
    extraProtectedRoots,
  });

  const mockDurableRoot = join(workRoot, "mock-shared");
  const mockWorkerStateDir = join(workRoot, "mock-worker-state");
  const mockDirectStateDir = join(workRoot, "mock-direct-state");
  const mockWorkerRuntimeRoot = args.runtimeRoot ? resolve(args.runtimeRoot) : join(workRoot, "mock-worker-runtime");
  const outsideSecretDir = join(workRoot, "outside-secrets");
  const ipcDir = join(workRoot, "ipc");
  mkdirSync(mockDurableRoot, { recursive: true, mode: 0o700 });
  mkdirSync(mockWorkerStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(mockDirectStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(mockWorkerRuntimeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(outsideSecretDir, { recursive: true, mode: 0o700 });
  mkdirSync(ipcDir, { recursive: true, mode: 0o700 });

  const ipcSocketPath = join(ipcDir, "worker.sock");
  const ipcTokenPath = join(ipcDir, "ipc.token");
  const ipcSharedToken = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  writeFileSync(ipcTokenPath, `${ipcSharedToken}\n`, { mode: 0o600 });

  const logs = new LogService(500, () => {});
  /** @type {StarcoreDescriptor[]} */
  const starcoreList = [
    { id: "selfcheck-star", name: "自检测试星核", installed: true, enabled: true, declaredStorage: [] },
  ];

  const mockStorage = new StorageService({
    durableRuntimeRoot: mockDurableRoot,
    sandboxAcl: { sandboxRuntimeUid: null },
    logs,
    isStarcoreActive: () => true,
    listStarcores: () => starcoreList,
  });
  await mockStorage.initialize();

  /** @type {SandboxWorkerServerInstance | null} */
  let activeWorkerServer = null;

  /**
   * @returns {Promise<SandboxWorkerServerInstance>}
   */
  async function startSelfCheckWorkerServer() {
    const srv = new SandboxWorkerServer({
      socketPath: ipcSocketPath,
      authToken: ipcSharedToken,
      sandboxRuntimeRoot: mockWorkerRuntimeRoot,
      workerStateDir: mockWorkerStateDir,
      allowedMountParent: join(mockDurableRoot, "storage"),
      forbiddenCoreRoot: mockDurableRoot,
      podmanOptions: {
        ...(args.baseImage ? { baseImage: args.baseImage } : {}),
        ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
      },
      logs,
    });
    await srv.start();
    return srv;
  }

  /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
  let runtime;
  if (args.viaWorker) {
    activeWorkerServer = await startSelfCheckWorkerServer();
    runtime = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: mockDurableRoot,
      socketPath: ipcSocketPath,
      tokenFilePath: ipcTokenPath,
      skipDisplacedInstallationSweep: true,
      ...(args.baseImage ? { baseImage: args.baseImage } : {}),
      storageService: mockStorage,
      logs,
    });
  } else {
    runtime = new PodmanRuntime({
      durableRuntimeRoot: mockDurableRoot,
      dataRoot: mockDirectStateDir,
      ...(args.runtimeRoot ? { sandboxRuntimeRoot: resolve(args.runtimeRoot) } : {}),
      ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
      ...(args.baseImage ? { baseImage: args.baseImage } : {}),
      storageService: mockStorage,
      logs,
    });
  }

  /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
  let activeRuntimeForCleanup = runtime;

  /** @type {Set<string>} */
  const createdSandboxIds = new Set();
  /** @type {Set<string>} */
  const externalContainerNames = new Set();

  /**
   * @param {string} tag
   * @returns {string}
   */
  function makeTestSandboxId(tag) {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
    const id = `sbx-chk-${tag}-${suffix}`;
    createdSandboxIds.add(id);
    return id;
  }

  /**
   * @returns {string[]}
   */
  function buildPodmanCliPrefix() {
    const prefix = ["--events-backend=file", "--syslog=false"];
    const effectiveRoot = args.viaWorker
      ? mockWorkerRuntimeRoot
      : args.runtimeRoot
        ? resolve(args.runtimeRoot)
        : null;
    if (effectiveRoot) {
      const effectiveRunRoot = args.runRoot ? resolve(args.runRoot) : join(effectiveRoot, "runroot");
      prefix.push("--root", join(effectiveRoot, "graphroot"), "--runroot", effectiveRunRoot);
    } else if (args.runRoot) {
      prefix.push("--runroot", resolve(args.runRoot));
    }
    return prefix;
  }

  /**
   * Preserve Podman's own TMPDIR inside `<effectiveRoot>/tmp` so container/image layers never fill system `/tmp`.
   *
   * @returns {NodeJS.ProcessEnv}
   */
  function buildPodmanCliEnv() {
    const effectiveRoot = args.viaWorker
      ? mockWorkerRuntimeRoot
      : args.runtimeRoot
        ? resolve(args.runtimeRoot)
        : null;
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: effectiveRoot ? join(effectiveRoot, "home") : (process.env.HOME ?? "/tmp"),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    if (process.env.XDG_RUNTIME_DIR) {
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
      env.DBUS_SESSION_BUS_ADDRESS =
        process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=")
          ? process.env.DBUS_SESSION_BUS_ADDRESS
          : `unix:path=${process.env.XDG_RUNTIME_DIR}/bus`;
    }
    if (effectiveRoot) {
      env.XDG_DATA_HOME = join(effectiveRoot, "xdg-data");
      env.XDG_CONFIG_HOME = join(effectiveRoot, "xdg-config");
      env.TMPDIR = join(effectiveRoot, "tmp");
    }
    return env;
  }

  /** @type {Promise<void> | null} */
  let cleanupPromise = null;

  /**
   * Strictly removes ONLY self-check test sandboxes (`sbx-chk-*`), Scenario G test external containers,
   * the temporary self-check Worker socket server, and `workRoot` — NEVER pruning Podman storage or
   * touching production containers, volumes, base images, or production `worker-state/`.
   *
   * @returns {Promise<void>}
   */
  function cleanupAllTestArtifacts() {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    cleanupPromise = (async () => {
      const podmanBin =
        activeRuntimeForCleanup.getCachedCapabilities().podmanBinary ??
        runtime.getCachedCapabilities().podmanBinary ??
        "/usr/bin/podman";

      for (const id of [...createdSandboxIds]) {
        let destroyedCleanly = false;
        try {
          await activeRuntimeForCleanup.destroy(id);
          destroyedCleanly = true;
        } catch {
          try {
            if (activeRuntimeForCleanup !== runtime) {
              await runtime.destroy(id);
              destroyedCleanly = true;
            }
          } catch {
            // Fallback below cleans exact test container & test volumes if Worker already exited
          }
        }
        if (!destroyedCleanly && existsSync(podmanBin)) {
          const cName = `stardust-sbx-${id}`;
          const homeVol = `stardust-vol-${id}-home`;
          const outVol = `stardust-vol-${id}-output`;
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "unpause", "--", cName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", cName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          for (const volName of [homeVol, outVol]) {
            try {
              spawnSync(podmanBin, [...buildPodmanCliPrefix(), "volume", "rm", "--", volName], {
                stdio: "ignore",
                env: buildPodmanCliEnv(),
              });
            } catch {}
          }
        }
        createdSandboxIds.delete(id);
      }

      if (existsSync(podmanBin)) {
        for (const extName of [...externalContainerNames]) {
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", extName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          externalContainerNames.delete(extName);
        }
      }

      if (activeWorkerServer) {
        try {
          await activeWorkerServer.stop({ stopManagedContainers: false });
        } catch {}
        activeWorkerServer = null;
      }
      try {
        rmSync(workRoot, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  }

  const onSignal = (/** @type {number} */ code) => {
    void cleanupAllTestArtifacts().finally(() => {
      process.exit(code);
    });
  };
  const sigintHandler = () => onSignal(130);
  const sigtermHandler = () => onSignal(143);
  process.once("SIGINT", sigintHandler);
  process.once("SIGTERM", sigtermHandler);

  /** @type {SandboxVerificationScenarioResult[]} */
  const scenarios = [];

  /**
   * @param {SandboxVerificationScenarioResult["id"]} id
   * @param {string} name
   * @param {() => Promise<{ summary: string; details?: Record<string, unknown> }>} fn
   * @returns {Promise<void>}
   */
  async function runScenario(id, name, fn) {
    const t0 = Date.now();
    process.stdout.write(`[Scenario ${id}] ${name} ... `);
    try {
      const result = await fn();
      const durationMs = Date.now() - t0;
      console.log(`PASS (${durationMs}ms) — ${result.summary}`);
      scenarios.push({
        id,
        name,
        passed: true,
        durationMs,
        summary: result.summary,
        ...(result.details ? { details: result.details } : {}),
      });
    } catch (err) {
      const durationMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      console.log(`FAIL (${durationMs}ms) — ${message}`);
      scenarios.push({
        id,
        name,
        passed: false,
        durationMs,
        summary: "验证未通过",
        error: message,
      });
    }
  }

  /**
   * Reconcile `diskProtection.dedicatedVolumeMounted` against the real Core `shared` filesystem (`st_dev`)
   * when available, so allocating `workRoot` on a separate `/tmp` `tmpfs` never falsely marks a
   * `system_disk` installation as having a dedicated volume.
   *
   * @param {RuntimeCapabilities} caps
   * @returns {RuntimeCapabilities}
   */
  function reconcileDiskProtectionWithRealCore(caps) {
    const cloned = structuredClone(caps);
    if (!args.runtimeRoot) {
      return cloned;
    }
    const realCoreCandidates = [
      process.env.STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT,
      process.env.STARDUST_STORAGE_ROOT,
      "/opt/stardust/shared",
    ];
    const realCorePath = realCoreCandidates.find((p) => typeof p === "string" && p.trim() && existsSync(p.trim()));
    if (!realCorePath) {
      return cloned;
    }
    try {
      const rtDev = lstatSync(mockWorkerRuntimeRoot).dev;
      const coreDev = lstatSync(realCorePath.trim()).dev;
      if (rtDev === coreDev) {
        cloned.diskProtection.dedicatedVolumeMounted = false;
        cloned.diskProtection.volumeBackingType = "shared_filesystem";
        cloned.diskProtection.volumeProtectionVerified = false;
        cloned.diskProtection.runtimeTotalLimitBytes = null;
        if (!cloned.diskHardQuotaAvailable) {
          cloned.diskProtection.effectiveProtectionLevel = "none";
        }
      }
    } catch {
      // Preserve probed diskProtection if Core root cannot be lstat'd by unprivileged account.
    }
    return cloned;
  }

  try {
    const initialCaps = await runtime.probe({ mode: "lightweight" });
    if (initialCaps.status === "unavailable") {
      console.error("[Stardust Sandbox S1] 轻量前置能力检测未通过：");
      for (const reason of initialCaps.failureReasons) {
        console.error(`  - [${reason.code}] ${reason.message}`);
      }
      if (args.reportOut) {
        const bootId = existsSync("/proc/sys/kernel/random/boot_id")
          ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
          : null;
        /** @type {SandboxVerificationReport} */
        const failedPrecheckReport = {
          format: 1,
          verifiedAt: new Date().toISOString(),
          bootId,
          platform: process.platform,
          arch: process.arch,
          podmanVersion: initialCaps.podmanVersion,
          baseImage: runtime.baseImageName,
          baseImageId: initialCaps.baseImageId ?? null,
          baseImageSizeBytes: initialCaps.baseImageSizeBytes ?? null,
          overallPassed: false,
          capabilities: reconcileDiskProtectionWithRealCore(initialCaps),
          scenarios: [],
        };
        const outPath = isAbsolute(args.reportOut) ? args.reportOut : resolve(process.cwd(), args.reportOut);
        mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
        writeFileSync(outPath, `${JSON.stringify(failedPrecheckReport, null, 2)}\n`, { mode: 0o600 });
      }
      // Set exitCode without calling process.exit() so async `finally` cleanup ALWAYS runs!
      process.exitCode = 1;
      return;
    }

    /** @type {string | null} */
    let baseImageId = initialCaps.baseImageId ?? null;
    /** @type {number | null} */
    let baseImageSizeBytes = initialCaps.baseImageSizeBytes ?? null;
    if (initialCaps.podmanBinary) {
      const imgCheck = spawnSync(
        initialCaps.podmanBinary,
        [...buildPodmanCliPrefix(), "image", "inspect", "--format", "{{.Id}} {{.Size}}", "--", runtime.baseImageName],
        { encoding: "utf8", env: buildPodmanCliEnv() },
      );
      if (imgCheck.status === 0) {
        const parts = imgCheck.stdout.trim().split(/\s+/);
        if (parts[0]) baseImageId = parts[0];
        if (parts[1] && /^\d+$/.test(parts[1])) {
          baseImageSizeBytes = Number(parts[1]);
        }
      }
    }

    // Scenario A: Complete minimal Linux dev environment
    await runScenario("A", "完整且精简的 Linux 开发环境验证", async () => {
      const id = makeTestSandboxId("devenv");
      const created = await runtime.create({
        id,
        displayName: "Scenario A DevEnv",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(created.state, "created");
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      const checkCmd = [
        "set -e",
        "bash --version | head -n 1",
        "python3 --version",
        "node --version",
        "npm --version",
        "git --version",
        "python3 -m venv /home/agent/test-venv",
        "/home/agent/test-venv/bin/python -c 'import sys; assert \"test-venv\" in sys.prefix'",
        "comm1=$(cat /proc/1/comm)",
        'test "$comm1" != "systemd"',
        "! command -v systemctl >/dev/null 2>&1",
        "! command -v sshd >/dev/null 2>&1",
        'echo "PID1=$comm1 UID=$(id -u)"',
      ].join(" && ");

      const res = await runtime.execute(id, {
        shellCommand: checkCmd,
        timeoutMs: 30_000,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(res.exitCode, 0, `开发环境自检失败: ${res.stderr}`);
      assert.match(res.stdout, /UID=1000/);

      await runtime.destroy(id);
      createdSandboxIds.delete(id);
      return {
        summary: "Bash、Python3/venv、Node.js/npm、Git 可用，以 UID 1000 运行且容器内无 systemd/sshd 守护进程。",
      };
    });

    // Scenario B: Persistent filesystem across stop/start & cross-sandbox isolation
    await runScenario("B", "持久文件系统保留与多沙盒隔离验证", async () => {
      const id1 = makeTestSandboxId("persist1");
      const id2 = makeTestSandboxId("persist2");
      await runtime.create({ id: id1, allowDegradedForAdminVerify: true });
      await runtime.create({ id: id2, allowDegradedForAdminVerify: true });
      await runtime.start(id1, { allowDegradedForAdminVerify: true });
      await runtime.start(id2, { allowDegradedForAdminVerify: true });

      const writeRes = await runtime.execute(id1, {
        shellCommand:
          "echo 'persistent-note-v1' > /home/agent/work.txt && echo 'output-artifact' > /output/result.txt && python3 -m venv /home/agent/pvenv",
        timeoutMs: 25_000,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(writeRes.exitCode, 0);

      // Sandbox 2 must NOT see Sandbox 1's files
      const isoRes = await runtime.execute(id2, {
        shellCommand: "test ! -e /home/agent/work.txt && test ! -e /output/result.txt",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(isoRes.exitCode, 0, "不同沙盒的可写工作目录未正确隔离");

      // Stop Sandbox 1 and restart it -> files and venv must survive
      await runtime.stop(id1);
      const stoppedState = await runtime.inspect(id1);
      assert.equal(stoppedState.state, "stopped");
      assert.equal(stoppedState.running, false);

      await runtime.start(id1, { allowDegradedForAdminVerify: true });
      const checkAfterRestart = await runtime.execute(id1, {
        shellCommand:
          'test "$(cat /home/agent/work.txt)" = "persistent-note-v1" && test "$(cat /output/result.txt)" = "output-artifact" && /home/agent/pvenv/bin/python --version',
        allowDegradedForAdminVerify: true,
      });
      assert.equal(checkAfterRestart.exitCode, 0, "停止重启后持久文件或 Python 虚拟环境丢失");

      await runtime.destroy(id1);
      await runtime.destroy(id2);
      createdSandboxIds.delete(id1);
      createdSandboxIds.delete(id2);
      return {
        summary: "停止并重启后 /home/agent、/output 与虚拟环境完整保留，不同沙盒间文件系统严格隔离。",
      };
    });

    // Scenario C: True cgroup freeze & resume (same PID pauses advancing while frozen, then continues counting)
    await runScenario("C", "真实进程冻结（cgroup freezer）与原进程恢复验证", async () => {
      const id = makeTestSandboxId("freeze");
      await runtime.create({ id, allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      const counterScript = [
        "import os, time",
        "p = os.getpid()",
        "prev = time.time()",
        "max_gap = 0.0",
        "for i in range(1, 2000):",
        "    tmp = '/home/agent/cnt.tmp'",
        "    with open(tmp, 'w') as fh:",
        "        fh.write(f'{p}:{i}:{max_gap:.3f}')",
        "    os.replace(tmp, '/home/agent/cnt')",
        "    time.sleep(0.05)",
        "    now = time.time()",
        "    gap = now - prev",
        "    if gap > max_gap:",
        "        max_gap = gap",
        "    prev = now",
      ].join("\n");

      const startCounter = await runtime.execute(id, {
        shellCommand: `nohup python3 -u -c ${JSON.stringify(counterScript)} >/dev/null 2>&1 & for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s /home/agent/cnt ] && break; sleep 0.05; done && cat /home/agent/cnt`,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(startCounter.exitCode, 0, `启动持续计数进程失败: ${startCounter.stderr}`);
      const [origPid, origCountStr] = startCounter.stdout.trim().split(":");
      assert.ok(origPid && /^\d+$/.test(origPid), `无效的计数进程 PID: ${startCounter.stdout}`);
      const origCount = Number(origCountStr);
      assert.ok(Number.isFinite(origCount) && origCount >= 1);

      await runtime.freeze(id);
      const frozenSnap1 = await runtime.inspect(id);
      assert.equal(frozenSnap1.state, "frozen");
      assert.equal(frozenSnap1.paused, true);

      await new Promise((r) => setTimeout(r, 650));
      const frozenSnap2 = await runtime.inspect(id);
      assert.equal(frozenSnap2.state, "frozen");
      assert.equal(frozenSnap2.paused, true);

      // Executing while frozen must be rejected with SANDBOX_INVALID_STATE
      await assert.rejects(
        runtime.execute(id, { shellCommand: "cat /home/agent/cnt", allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_INVALID_STATE" },
      );

      await runtime.resume(id, { allowDegradedForAdminVerify: true });
      const resumedSnap = await runtime.inspect(id);
      assert.equal(resumedSnap.state, "running");
      assert.equal(resumedSnap.paused, false);

      await new Promise((r) => setTimeout(r, 350));
      const afterResume = await runtime.execute(id, {
        shellCommand: "cat /home/agent/cnt",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(afterResume.exitCode, 0);
      const [resumedPid, resumedCountStr, maxGapStr] = afterResume.stdout.trim().split(":");
      assert.equal(resumedPid, origPid, "恢复后进程 PID 变化，并非真实原进程恢复");
      assert.ok(Number(resumedCountStr) > origCount, "恢复后原进程未能继续推进计数");
      assert.ok(
        Number(maxGapStr) >= 0.45,
        `冻结期间进程未被真实暂停（观测到的最大单步挂钟间隔仅为 ${maxGapStr ?? "unknown"}s）`,
      );

      await runtime.destroy(id);
      createdSandboxIds.delete(id);
      return {
        summary: `成功冻结并恢复同一进程（PID ${origPid}），冻结期间停止推进且内存状态完整保留。`,
        details: { frozenMemoryBytes: frozenSnap1.memoryUsageBytes },
      };
    });

    // Scenario D: Storage read-only mount, unauthorized isolation, symlink escape block & grant revocation quarantine
    await runScenario("D", "Storage 只读挂载、越界链接阻断与撤销授权隔离验证", async () => {
      const hostEnvSecret = join(mockDurableRoot, ".env");
      writeFileSync(hostEnvSecret, "OPENAI_API_KEY=sk-selfcheck-do-not-leak\n", { mode: 0o600 });
      writeFileSync(join(outsideSecretDir, "outside.txt"), "OUTSIDE_HOST_SECRET\n", { mode: 0o600 });

      await mockStorage.createDirectory("allowed-pack");
      await mockStorage.createDirectory("forbidden-pack");
      await mockStorage.uploadStream("allowed-pack", "readme.txt", Readable.from([Buffer.from("RO_MOUNT_OK")]));
      await mockStorage.uploadStream("forbidden-pack", "private.txt", Readable.from([Buffer.from("NEVER_MOUNTED")]));

      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: ["allowed-pack"],
      });

      const id = makeTestSandboxId("romount");
      await runtime.create({ id, starcoreId: "selfcheck-star", allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // Authorized dir readable, write fails with EROFS, unauthorized dir absent;
      // also write rootfs writable-layer state (/var/tmp) + volume state (/home/agent, /output) and spawn a background job
      const roCheck = await runtime.execute(id, {
        shellCommand: [
          'test "$(cat /mnt/allowed-pack/readme.txt)" = "RO_MOUNT_OK"',
          "! touch /mnt/allowed-pack/write-attempt.txt 2>/dev/null",
          "test ! -e /mnt/forbidden-pack",
          "test ! -e /mnt/.env",
          "echo 'home-kept' > /home/agent/reconf-home.txt",
          "echo 'output-kept' > /output/reconf-out.txt",
          "echo 'rootfs-upperdir-kept' > /var/tmp/reconf-rootfs.txt",
          "nohup sleep 120 >/dev/null 2>&1 &",
        ].join(" && "),
        allowDegradedForAdminVerify: true,
      });
      assert.equal(roCheck.exitCode, 0, `Storage 只读挂载或未授权隔离校验失败: ${roCheck.stderr}`);

      // Revoking directory grant MUST IMMEDIATELY stop the running sandbox (without waiting for next execute!)
      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: [],
      });
      const quarantinedImmediately = await runtime.inspect(id);
      assert.equal(
        quarantinedImmediately.state,
        "stopped",
        "授权撤销后正在运行且存在后台进程的旧挂载容器必须被立即停止隔离",
      );
      await assert.rejects(
        runtime.execute(id, { shellCommand: "cat /mnt/allowed-pack/readme.txt", allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_MOUNT_RECONFIG_REQUIRED" },
      );

      // Reconfigure mounts preserving /home/agent, /output AND container rootfs writable layer (/var/tmp/reconf-rootfs.txt)
      const reconfigured = await runtime.reconfigureMounts(id, { allowDegradedForAdminVerify: true });
      assert.equal(reconfigured.rootfsPreservationMode, "committed_rootfs_snapshot");
      await runtime.start(id, { allowDegradedForAdminVerify: true });
      const postReconf = await runtime.execute(id, {
        shellCommand: [
          "test ! -e /mnt/allowed-pack",
          'test "$(cat /home/agent/reconf-home.txt)" = "home-kept"',
          'test "$(cat /output/reconf-out.txt)" = "output-kept"',
          'test "$(cat /var/tmp/reconf-rootfs.txt)" = "rootfs-upperdir-kept"',
        ].join(" && "),
        allowDegradedForAdminVerify: true,
      });
      assert.equal(postReconf.exitCode, 0, "重配置挂载后持久工作目录或容器根文件系统可写层丢失");

      // Symlink inside Storage directory must block mount creation before container launch
      symlinkSync(join(outsideSecretDir, "outside.txt"), join(mockDurableRoot, "storage", "allowed-pack", "escape.lnk"));
      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: ["allowed-pack"],
      });
      const badId = makeTestSandboxId("badlnk");
      await assert.rejects(
        runtime.create({ id: badId, starcoreId: "selfcheck-star", allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_MOUNT_UNSAFE_CONTENT" },
      );
      createdSandboxIds.delete(badId);

      await runtime.destroy(id);
      createdSandboxIds.delete(id);
      return {
        summary: "已授权目录严格只读、未授权目录不可见、符号链接挂载前阻断、撤销授权立即停机隔离。",
      };
    });

    // Scenario E: Actual cgroup v2 CPU, Memory, PIDs limits & Network Isolation (with localhost loopback working)
    await runScenario("E", "CPU / 内存 / PIDs 实际 cgroup 限制与网络隔离验证", async () => {
      const id = makeTestSandboxId("limits");
      await runtime.create({
        id,
        resources: {
          cpus: 1,
          memoryBytes: 256 * 1024 ** 2,
          pidsLimit: 64,
        },
        allowDegradedForAdminVerify: true,
      });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // 1. Verify kernel cgroup v2 files inside container
      const cgRes = await runtime.execute(id, {
        shellCommand: [
          "cat /sys/fs/cgroup/cpu.max",
          "cat /sys/fs/cgroup/memory.max",
          "cat /sys/fs/cgroup/pids.max",
        ].join(" && "),
        allowDegradedForAdminVerify: true,
      });
      assert.equal(cgRes.exitCode, 0, `读取沙盒内部 cgroup 文件失败: ${cgRes.stderr}`);
      const [cpuLine = "", memLine = "", pidsLine = ""] = cgRes.stdout.trim().split(/\r?\n/);
      assert.notEqual(cpuLine.split(/\s+/)[0], "max", `CPU 配额未实际生效: ${cpuLine}`);
      assert.equal(Number(memLine.trim()), 256 * 1024 ** 2, `内存硬限制未实际生效: ${memLine}`);
      assert.equal(Number(pidsLine.trim()), 64, `PIDs 硬限制未实际生效: ${pidsLine}`);

      // 2. Verify external network & cloud metadata blocked, while internal 127.0.0.1 HTTP server works!
      const netRes = await runtime.execute(id, {
        shellCommand: [
          "python3 -c 'import socket,sys\ns=socket.socket()\ns.settimeout(1.5)\ntry:\n s.connect((\"169.254.169.254\",80)); sys.exit(1)\nexcept OSError:\n pass'",
          "node -e 'const http=require(\"http\"); const srv=http.createServer((_,res)=>{res.setHeader(\"Connection\",\"close\");res.end(\"LOCAL_OK\");}); srv.listen(0,\"127.0.0.1\",async()=>{ const addr=srv.address(); const port=typeof addr===\"object\"&&addr?addr.port:0; const r=await fetch(\"http://127.0.0.1:\"+port); const t=await r.text(); srv.close(()=>process.exit(t===\"LOCAL_OK\"?0:1)); });'",
        ].join(" && "),
        timeoutMs: 15_000,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(netRes.exitCode, 0, `网络隔离或容器内部 localhost 回环测试失败: ${netRes.stderr}`);

      await runtime.destroy(id);
      createdSandboxIds.delete(id);
      return {
        summary: `cgroup v2 实测生效（cpu.max=${cpuLine}, memory.max=${memLine}, pids.max=${pidsLine}），外部网络阻断且内部 localhost 可用。`,
      };
    });

    // Scenario F: Exec exit codes, stdin, stdout/stderr separation, output truncation, timeout, cancellation & orphan reaping
    await runScenario("F", "命令执行、标准输入、输出截断、超时取消及子进程收敛验证", async () => {
      const id = makeTestSandboxId("exec");
      await runtime.create({ id, allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // Normal stdin + stdout/stderr + non-zero exit code
      const ioRes = await runtime.execute(id, {
        shellCommand: 'read line; printf "OUT:%s" "$line"; printf "ERR_MSG" >&2; exit 42',
        stdin: "hello-sandbox\n",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(ioRes.exitCode, 42);
      assert.equal(ioRes.stdout, "OUT:hello-sandbox");
      assert.equal(ioRes.stderr, "ERR_MSG");

      // Output byte limit truncation
      const truncRes = await runtime.execute(id, {
        shellCommand: "head -c 4096 /dev/zero | tr '\\0' 'A'",
        maxOutputBytes: 1024,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(truncRes.stdoutBytes, 1024);
      assert.equal(truncRes.stdoutTruncated, true);

      // Timeout with detached background grandchild -> must reap grandchild cleanly!
      const timeoutRes = await runtime.execute(id, {
        shellCommand: "(sleep 120 >/dev/null 2>&1 &) ; sleep 120",
        timeoutMs: 1_200,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(timeoutRes.timedOut, true);
      assert.equal(timeoutRes.processConverged, true);
      if (timeoutRes.stoppedSandboxToConverge) {
        await runtime.start(id, { allowDegradedForAdminVerify: true });
      }

      // Deterministic user cancellation via AbortController once in-container process signals READY on stdout!
      const abortCtrl = new AbortController();
      let cancelTriggered = false;
      const cancelRes = await runtime.execute(id, {
        shellCommand: '(sleep 120 >/dev/null 2>&1 &) ; printf "READY\\n"; sleep 120',
        timeoutMs: 30_000,
        signal: abortCtrl.signal,
        onStdoutChunk: (chunk) => {
          if (!cancelTriggered && chunk.toString("utf8").includes("READY")) {
            cancelTriggered = true;
            abortCtrl.abort();
          }
        },
        allowDegradedForAdminVerify: true,
      });
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.processConverged, true);
      if (cancelRes.stoppedSandboxToConverge) {
        await runtime.start(id, { allowDegradedForAdminVerify: true });
      }

      // Confirm zero leftover `sleep 120` processes remain inside the sandbox!
      const psCheck = await runtime.execute(id, {
        shellCommand: "! ps -ef | grep '[s]leep 120'",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(psCheck.exitCode, 0, "超时或取消后沙盒内部仍残留后台子进程");

      // Also verify process that detaches (setsid), wipes environment (env={}), AND closes FDs (close_fds=True):
      // Reaper must never blindly assume convergence when environ match is empty; it must converge (by reaping or stopping container).
      const stealthRes = await runtime.execute(id, {
        shellCommand:
          "python3 -c 'import subprocess,time; subprocess.Popen([\"sleep\",\"120\"], start_new_session=True, env={}, close_fds=True); time.sleep(120)'",
        timeoutMs: 1_200,
        allowDegradedForAdminVerify: true,
      });
      assert.equal(stealthRes.timedOut, true);
      assert.equal(stealthRes.processConverged, true);
      if (stealthRes.stoppedSandboxToConverge) {
        await runtime.start(id, { allowDegradedForAdminVerify: true });
      }
      const postStealthPs = await runtime.execute(id, {
        shellCommand: "! ps -ef | grep '[s]leep 120'",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(postStealthPs.exitCode, 0, "清除环境变量并脱离会话的子进程未被彻底收敛");

      await runtime.destroy(id);
      createdSandboxIds.delete(id);
      return {
        summary: "退出码、stdin、流截断、超时及取消均正常，后台派生的子进程树已被完全回收清零。",
      };
    });

    // Scenario G: Non-Stardust container ownership isolation
    await runScenario("G", "Runtime 实例所有权边界验证（不接管/不销毁外部容器）", async () => {
      const podmanBin = initialCaps.podmanBinary;
      if (!podmanBin) {
        throw new Error("缺少可用的 Podman 可执行文件路径");
      }

      const extName = `non-stardust-verify-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const spoofId = `sbx-foreign-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const spoofContainerName = `stardust-sbx-${spoofId}`;

      externalContainerNames.add(extName);
      externalContainerNames.add(spoofContainerName);

      try {
        const mkExt = spawnSync(
          podmanBin,
          [
            ...buildPodmanCliPrefix(),
            "container",
            "create",
            "--name",
            extName,
            "--network",
            "none",
            "--",
            runtime.baseImageName,
          ],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(mkExt.status, 0, `创建外部对照容器失败: ${mkExt.stderr}`);

        const mkSpoof = spawnSync(
          podmanBin,
          [
            ...buildPodmanCliPrefix(),
            "container",
            "create",
            "--name",
            spoofContainerName,
            "--network",
            "none",
            "--",
            runtime.baseImageName,
          ],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(mkSpoof.status, 0, `创建伪造同名对照容器失败: ${mkSpoof.stderr}`);

        const listed = await runtime.list();
        assert.equal(
          listed.some((item) => item.containerName === extName || item.containerName === spoofContainerName),
          false,
          "list() 不得返回非当前 Stardust 实例创建的外部容器",
        );

        await assert.rejects(runtime.inspect(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.stop(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.freeze(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.resume(spoofId, { allowDegradedForAdminVerify: true }), {
          code: "SANDBOX_OWNERSHIP_MISMATCH",
        });
        await assert.rejects(runtime.destroy(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });

        // Confirm neither external container was deleted by any of the rejected operations above
        for (const cName of [extName, spoofContainerName]) {
          /** @type {number | null} */
          const existsStatus = spawnSync(
            podmanBin,
            [...buildPodmanCliPrefix(), "container", "exists", "--", cName],
            { encoding: "utf8", env: buildPodmanCliEnv() },
          ).status;
          assert.equal(existsStatus, 0, `外部容器 ${cName} 被意外删除`);
        }

        return {
          summary: "未带当前 Stardust installationId 标签的外部容器与伪造同名容器均被严格拒绝接管、停止或删除。",
        };
      } finally {
        for (const cName of [extName, spoofContainerName]) {
          spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", cName], {
            stdio: "ignore",
            env: buildPodmanCliEnv(),
          });
          externalContainerNames.delete(cName);
        }
      }
    });

    // Scenario H: Restart discovery across fresh Worker & Core Runtime instances
    await runScenario("H", "重启后持久沙盒实例重新发现验证", async () => {
      const id = makeTestSandboxId("rediscover");
      await runtime.create({ id, displayName: "Restart Persist", allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });
      const writeMarker = await runtime.execute(id, {
        shellCommand: "echo 'survived-restart' > /home/agent/marker.txt",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(writeMarker.exitCode, 0);

      /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
      let restartedRuntime;
      if (args.viaWorker && activeWorkerServer) {
        // Simulate Sandbox Runtime Worker restart (without stopping active containers) and fresh Core client reconnection
        await activeWorkerServer.stop({ stopManagedContainers: false });
        activeWorkerServer = await startSelfCheckWorkerServer();
        restartedRuntime = new WorkerSandboxRuntimeClient({
          durableRuntimeRoot: mockDurableRoot,
          socketPath: ipcSocketPath,
          tokenFilePath: ipcTokenPath,
          skipDisplacedInstallationSweep: true,
          ...(args.baseImage ? { baseImage: args.baseImage } : {}),
          storageService: mockStorage,
          logs,
        });
      } else {
        // Create a brand-new PodmanRuntime pointing to the same durableRuntimeRoot & isolated direct state dir
        restartedRuntime = new PodmanRuntime({
          durableRuntimeRoot: mockDurableRoot,
          dataRoot: mockDirectStateDir,
          ...(args.runtimeRoot ? { sandboxRuntimeRoot: resolve(args.runtimeRoot) } : {}),
          ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
          ...(args.baseImage ? { baseImage: args.baseImage } : {}),
          storageService: mockStorage,
          logs,
        });
      }
      activeRuntimeForCleanup = restartedRuntime;

      await restartedRuntime.probe({ mode: "lightweight" });

      const discovered = await restartedRuntime.list();
      const found = discovered.find((item) => item.id === id);
      assert.ok(found, "新 Runtime 实例未能重新发现此前创建的持久沙盒");
      assert.equal(found.displayName, "Restart Persist");
      assert.equal(found.state, "running");

      const inspected = await restartedRuntime.inspect(id);
      assert.equal(inspected.state, "running");
      assert.equal(inspected.running, true);

      const readMarker = await restartedRuntime.execute(id, {
        shellCommand: "cat /home/agent/marker.txt",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(readMarker.exitCode, 0);
      assert.equal(readMarker.stdout.trim(), "survived-restart");

      await restartedRuntime.destroy(id);
      createdSandboxIds.delete(id);

      const postDestroyList = await restartedRuntime.list();
      assert.equal(
        postDestroyList.some((item) => item.id === id),
        false,
        "销毁后测试沙盒不得残留在实例列表中",
      );

      return {
        summary: "重建 Runtime 管理实例后准确识别已有 Stardust 沙盒及其持久工作文件，无重复创建或遗失。",
      };
    });

    const overallPassed = scenarios.length === 8 && scenarios.every((s) => s.passed);
    const bootId = existsSync("/proc/sys/kernel/random/boot_id")
      ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      : null;

    const reconciledCaps = reconcileDiskProtectionWithRealCore(initialCaps);
    const finalAvailabilityStatus =
      overallPassed && reconciledCaps.diskProtection.effectiveProtectionLevel !== "none"
        ? "available"
        : "degraded";

    /** @type {SandboxVerificationReport} */
    const finalReport = {
      format: 1,
      verifiedAt: new Date().toISOString(),
      bootId,
      platform: process.platform,
      arch: process.arch,
      podmanVersion: reconciledCaps.podmanVersion,
      baseImage: runtime.baseImageName,
      baseImageId,
      baseImageSizeBytes,
      overallPassed,
      capabilities: {
        ...reconciledCaps,
        baseImageId,
        baseImageSizeBytes,
        status: finalAvailabilityStatus,
        probeMode: overallPassed ? "verified" : "lightweight",
      },
      scenarios,
    };

    if (args.reportOut) {
      const outPath = isAbsolute(args.reportOut) ? args.reportOut : resolve(process.cwd(), args.reportOut);
      mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
      writeFileSync(outPath, `${JSON.stringify(finalReport, null, 2)}\n`, { mode: 0o600 });
      console.log(`[Stardust Sandbox S1] 已保存结构化验证报告：${outPath}`);
    }

    console.log(
      `\n[Stardust Sandbox S1] 实机验收汇总：${scenarios.filter((s) => s.passed).length}/${scenarios.length} 通过`,
    );
    if (!overallPassed) {
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", sigintHandler);
    process.off("SIGTERM", sigtermHandler);
    await cleanupAllTestArtifacts();
  }
}

if (isExecutedAsMainModule(import.meta)) {
  await runLiveSelfCheckCli();
}
