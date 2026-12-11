// @ts-check
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

/**
 * @typedef {typeof import("../apps/server/src/sandbox-runtime.js")} SandboxRuntimeModule
 * @typedef {typeof import("../apps/server/src/sandbox-scheduler-store.js")} SandboxSchedulerStoreModule
 * @typedef {typeof import("../apps/server/src/sandbox-scheduler.js")} SandboxSchedulerModule
 * @typedef {typeof import("../apps/server/src/storage-service.js")} StorageServiceModule
 * @typedef {typeof import("../apps/server/src/conversation.js")} ConversationModule
 * @typedef {typeof import("../apps/server/src/context-library-migration.js")} ContextLibraryMigrationModule
 * @typedef {typeof import("../apps/server/src/app.js")} AppModule
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxRuntime} SandboxRuntime
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxRuntimeInstance} SandboxRuntimeInstance
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxRuntimeState} SandboxRuntimeState
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxCreateRequest} SandboxCreateRequest
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxExecuteRequest} SandboxExecuteRequest
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxExecuteResult} SandboxExecuteResult
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxRevocationConvergenceReport} SandboxRevocationConvergenceReport
 * @typedef {import("../apps/server/src/sandbox-runtime.js").SandboxState} SandboxState
 * @typedef {import("../apps/server/src/storage-service.js").StorageService} StorageService
 */

const distRoot = new URL("../apps/server/dist/", import.meta.url);

/** @returns {Promise<SandboxRuntimeModule>} */
async function loadRuntimeMod() {
  return /** @type {SandboxRuntimeModule} */ (
    await import(new URL("sandbox-runtime.js", distRoot).href)
  );
}

/** @returns {Promise<SandboxSchedulerStoreModule>} */
async function loadStoreMod() {
  return /** @type {SandboxSchedulerStoreModule} */ (
    await import(new URL("sandbox-scheduler-store.js", distRoot).href)
  );
}

/** @returns {Promise<SandboxSchedulerModule>} */
async function loadSchedulerMod() {
  return /** @type {SandboxSchedulerModule} */ (
    await import(new URL("sandbox-scheduler.js", distRoot).href)
  );
}

/** @returns {Promise<StorageServiceModule>} */
async function loadStorageMod() {
  return /** @type {StorageServiceModule} */ (
    await import(new URL("storage-service.js", distRoot).href)
  );
}

/** @returns {Promise<ConversationModule>} */
async function loadConversationMod() {
  return /** @type {ConversationModule} */ (
    await import(new URL("conversation.js", distRoot).href)
  );
}

/** @returns {Promise<ContextLibraryMigrationModule>} */
async function loadMigrationMod() {
  return /** @type {ContextLibraryMigrationModule} */ (
    await import(new URL("context-library-migration.js", distRoot).href)
  );
}

/** @returns {Promise<AppModule>} */
async function loadAppMod() {
  return /** @type {AppModule} */ (
    await import(new URL("app.js", distRoot).href)
  );
}

/**
 * @param {string} [prefix]
 * @returns {string}
 */
function makeTempDir(prefix = "stardust-s2-1-") {
  const base = process.platform === "linux" && existsSync("/tmp") ? "/tmp" : tmpdir();
  return realpathSync(mkdtempSync(join(base, prefix)));
}

/**
 * @param {string} dir
 */
function safeRm(dir) {
  const allowedRoots = [realpathSync(tmpdir())];
  if (process.platform === "linux" && existsSync("/tmp")) {
    allowedRoots.push(realpathSync("/tmp"));
  }
  const inside = allowedRoots.some((r) => {
    const rel = relative(r, dir);
    return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
  assert.ok(inside, `Refusing to remove directory outside temp root: ${dir}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

/**
 * Deterministic manual clock — zero real `sleep` timers.
 * @param {number} [initialMs]
 */
function createManualClock(initialMs = Date.parse("2026-12-11T00:00:00.000Z")) {
  let currentMs = initialMs;
  return {
    now: () => currentMs,
    advance: (deltaMs = 0) => {
      currentMs += deltaMs;
      return currentMs;
    },
    set: (nextMs = initialMs) => {
      currentMs = nextMs;
      return currentMs;
    },
  };
}

/**
 * @template T
 * @returns {{ promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void }}
 */
function createDeferred() {
  /** @type {(value: T) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Flushes microtask queues deterministically without wall-clock `setTimeout`.
 * @param {number} [turns]
 */
async function flushMicrotasks(turns = 24) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/**
 * Controlled in-memory `SandboxRuntime` double with deterministic operation gates, call logs,
 * failure injectors, physical drift mutation helpers, and optional real `StorageService` mount tracking.
 *
 * @param {{
 *   runtimeMod: SandboxRuntimeModule;
 *   clock: { now: () => number };
 *   storageService?: StorageService;
 * }} opts
 */
function createControlledRuntime(opts) {
  const { runtimeMod, clock, storageService } = opts;
  const {
    SandboxRuntimeError,
    createInitialUnknownCapabilities,
    validateSandboxId,
    DEFAULT_SANDBOX_CPUS,
    DEFAULT_SANDBOX_MEMORY_BYTES,
    DEFAULT_SANDBOX_PIDS_LIMIT,
    DEFAULT_SANDBOX_SHM_BYTES,
    SANDBOX_CONTRACT_VERSION,
  } = runtimeMod;

  const defaultResources = {
    cpus: DEFAULT_SANDBOX_CPUS,
    memoryBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
    memorySwapBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
    pidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
    shmBytes: DEFAULT_SANDBOX_SHM_BYTES,
  };

  /**
   * @typedef {{
   *   id: string;
   *   containerName: string;
   *   containerId: string;
   *   displayName: string | null;
   *   starcoreId: string | null;
   *   state: SandboxState;
   *   running: boolean;
   *   paused: boolean;
   *   pid: number | null;
   *   exitCode: number | null;
   *   errorDiagnostic: string | null;
   *   createdAt: string;
   *   startedAt: string | null;
   *   finishedAt: string | null;
   *   appliedFingerprint: string;
   *   mounts: { directory: string; mountPath: string; mode: "ro" }[];
   *   adminInterventionRequired: boolean;
   *   adminInterventionReason: string | null;
   * }} PhysicalContainerRecord
   */

  /** @type {Map<string, PhysicalContainerRecord>} */
  const containers = new Map();

  /** @type {{ op: string; sandboxId: string; atMs: number; detail?: string }[]} */
  const calls = [];

  /** @type {Map<string, { entered: { promise: Promise<void>; resolve: (v: void) => void }; gate: { promise: Promise<void>; resolve: (v: void) => void; reject: (e?: unknown) => void } }[]>} */
  const gatesByKey = new Map();

  /** @type {Map<string, Error>} */
  const nextFailuresByKey = new Map();

  let listUnreachableError = /** @type {Error | null} */ (null);
  const inspectFailuresBySandbox = new Map();
  const stopFailuresOnRevoke = new Set();
  let execCounter = 0;

  /**
   * @param {string} op
   * @param {string} sandboxId
   */
  function installGate(op, sandboxId) {
    const key = `${op}:${sandboxId}`;
    const entered = /** @type {{ promise: Promise<void>; resolve: (v: void) => void }} */ (createDeferred());
    const gate = /** @type {{ promise: Promise<void>; resolve: (v: void) => void; reject: (e?: unknown) => void }} */ (
      createDeferred()
    );
    const list = gatesByKey.get(key) ?? [];
    list.push({ entered, gate });
    gatesByKey.set(key, list);
    return {
      entered: entered.promise,
      release: () => gate.resolve(),
      fail: (/** @type {unknown} */ err) => gate.reject(err),
    };
  }

  /**
   * @param {string} op
   * @param {string} sandboxId
   * @param {Error} error
   */
  function failNext(op, sandboxId, error) {
    nextFailuresByKey.set(`${op}:${sandboxId}`, error);
  }

  /**
   * @param {string} op
   * @param {string} sandboxId
   * @param {AbortSignal | undefined} signal
   */
  async function enterOperation(op, sandboxId, signal) {
    const key = `${op}:${sandboxId}`;
    const injectedErr = nextFailuresByKey.get(key);
    if (injectedErr) {
      nextFailuresByKey.delete(key);
      throw injectedErr;
    }

    const queue = gatesByKey.get(key);
    const activeGate = queue?.shift();
    if (queue && queue.length === 0) {
      gatesByKey.delete(key);
    }
    if (!activeGate) {
      if (signal?.aborted) {
        throw new SandboxRuntimeError(
          op === "execute" ? "SANDBOX_EXEC_CANCELLED" : "SANDBOX_COMMAND_FAILED",
          499,
          `操作 ${op} 已取消。`,
        );
      }
      return;
    }

    activeGate.entered.resolve();
    if (!signal) {
      await activeGate.gate.promise;
      return;
    }
    if (signal.aborted) {
      throw new SandboxRuntimeError(
        op === "execute" ? "SANDBOX_EXEC_CANCELLED" : "SANDBOX_COMMAND_FAILED",
        499,
        `操作 ${op} 已通过 AbortSignal 取消。`,
      );
    }

    await new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(
          new SandboxRuntimeError(
            op === "execute" ? "SANDBOX_EXEC_CANCELLED" : "SANDBOX_COMMAND_FAILED",
            499,
            `操作 ${op} 已通过 AbortSignal 取消。`,
          ),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      activeGate.gate.promise.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(undefined);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  /**
   * @param {string | null} starcoreId
   */
  async function resolveCurrentStorageMounts(starcoreId) {
    if (!storageService || !starcoreId) {
      return {
        ok: true,
        fingerprint: "empty-mounts",
        mounts: /** @type {{ directory: string; mountPath: string; mode: "ro" }[]} */ ([]),
        reason: /** @type {string | undefined} */ (undefined),
      };
    }
    const verified = await storageService.verifySandboxMountSources(starcoreId);
    if (!verified.ok) {
      return {
        ok: false,
        fingerprint: null,
        mounts: /** @type {{ directory: string; mountPath: string; mode: "ro" }[]} */ ([]),
        reason: verified.errorMessage ?? "Storage 目录挂载校验失败。",
      };
    }
    return {
      ok: true,
      fingerprint: verified.fingerprint,
      mounts: verified.mounts.map((m) => ({
        directory: m.directory,
        mountPath: m.mountPath,
        mode: /** @type {const} */ ("ro"),
      })),
      reason: undefined,
    };
  }

  /**
   * @param {PhysicalContainerRecord} rec
   * @returns {Promise<{ currentFingerprint: string | null; reconfigurationRequired: boolean; reason?: string }>}
   */
  async function evaluateMountDrift(rec) {
    if (!storageService || !rec.starcoreId) {
      return {
        currentFingerprint: rec.appliedFingerprint,
        reconfigurationRequired: false,
      };
    }
    const current = await resolveCurrentStorageMounts(rec.starcoreId);
    if (!current.ok || current.fingerprint !== rec.appliedFingerprint) {
      return {
        currentFingerprint: current.fingerprint,
        reconfigurationRequired: true,
        reason: current.reason ?? "Storage 目录授权集合或目录身份已变更，需重新配置容器只读挂载。",
      };
    }
    return {
      currentFingerprint: current.fingerprint,
      reconfigurationRequired: false,
    };
  }

  /**
   * @param {PhysicalContainerRecord} rec
   * @returns {Promise<SandboxRuntimeInstance>}
   */
  async function toInstanceSnapshot(rec) {
    const drift = await evaluateMountDrift(rec);
    return {
      id: rec.id,
      containerName: rec.containerName,
      containerId: rec.containerId,
      installationId: "inst-test-s2-1",
      contractVersion: SANDBOX_CONTRACT_VERSION,
      displayName: rec.displayName,
      starcoreId: rec.starcoreId,
      image: "localhost/stardust-sandbox-base:debian13-s1",
      state: rec.state,
      createdAt: rec.createdAt,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      networkMode: "none",
      resources: { ...defaultResources },
      mountStatus: {
        appliedFingerprint: rec.appliedFingerprint,
        currentFingerprint: drift.currentFingerprint,
        mounts: [...rec.mounts],
        reconfigurationRequired: drift.reconfigurationRequired,
        ...(drift.reason ? { reason: drift.reason } : {}),
      },
      adminInterventionRequired: rec.adminInterventionRequired,
      adminInterventionReason: rec.adminInterventionReason,
    };
  }

  /** @type {Record<string, (id: string, req: SandboxExecuteRequest) => Promise<Partial<SandboxExecuteResult>> | Partial<SandboxExecuteResult>>} */
  const customExecHandlers = {};

  const cachedCaps = createInitialUnknownCapabilities("localhost/stardust-sandbox-base:debian13-s1", "worker_bridge");
  cachedCaps.status = "available";

  /** @type {SandboxRuntime} */
  const runtime = {
    getCachedCapabilities() {
      return structuredClone(cachedCaps);
    },

    async probe() {
      return structuredClone(cachedCaps);
    },

    async create(/** @type {SandboxCreateRequest} */ request) {
      const validId = validateSandboxId(request.id);
      calls.push({ op: "create", sandboxId: validId, atMs: clock.now() });
      await enterOperation("create", validId, request.signal);
      if (containers.has(validId)) {
        throw new SandboxRuntimeError("SANDBOX_ALREADY_EXISTS", 409, `沙盒 ${validId} 已存在。`);
      }
      const mountInfo = await resolveCurrentStorageMounts(request.starcoreId ?? null);
      if (!mountInfo.ok || mountInfo.fingerprint === null) {
        throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 409, mountInfo.reason ?? "挂载无效。");
      }
      const nowIso = new Date(clock.now()).toISOString();
      /** @type {PhysicalContainerRecord} */
      const rec = {
        id: validId,
        containerName: `stardust-sbx-${validId}`,
        containerId: `cid-${validId}`,
        displayName: request.displayName ?? null,
        starcoreId: request.starcoreId ?? null,
        state: "created",
        running: false,
        paused: false,
        pid: null,
        exitCode: null,
        errorDiagnostic: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
        appliedFingerprint: mountInfo.fingerprint,
        mounts: mountInfo.mounts,
        adminInterventionRequired: false,
        adminInterventionReason: null,
      };
      containers.set(validId, rec);
      return await toInstanceSnapshot(rec);
    },

    async start(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "start", sandboxId: validId, atMs: clock.now() });
      await enterOperation("start", validId, options?.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      if (rec.adminInterventionRequired) {
        throw new SandboxRuntimeError(
          "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
          423,
          rec.adminInterventionReason ?? "隔离锁定。",
        );
      }
      const drift = await evaluateMountDrift(rec);
      if (drift.reconfigurationRequired) {
        throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, drift.reason ?? "需重配挂载。");
      }
      rec.state = "running";
      rec.running = true;
      rec.paused = false;
      rec.pid = 4100 + containers.size;
      rec.startedAt = new Date(clock.now()).toISOString();
      rec.finishedAt = null;
    },

    async freeze(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "freeze", sandboxId: validId, atMs: clock.now() });
      await enterOperation("freeze", validId, options?.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      if (!rec.running || rec.paused) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, `沙盒 ${validId} 非运行态，无法冻结。`);
      }
      // Podman raw state semantics: paused=true, running=false
      rec.state = "frozen";
      rec.running = false;
      rec.paused = true;
    },

    async resume(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "resume", sandboxId: validId, atMs: clock.now() });
      await enterOperation("resume", validId, options?.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      if (!rec.paused) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, `沙盒 ${validId} 非冻结态，无法恢复。`);
      }
      const drift = await evaluateMountDrift(rec);
      if (drift.reconfigurationRequired) {
        rec.state = "stopped";
        rec.running = false;
        rec.paused = false;
        rec.pid = null;
        throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, drift.reason ?? "需重配挂载。");
      }
      rec.state = "running";
      rec.running = true;
      rec.paused = false;
    },

    async stop(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "stop", sandboxId: validId, atMs: clock.now() });
      await enterOperation("stop", validId, options?.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      rec.state = "stopped";
      rec.running = false;
      rec.paused = false;
      rec.pid = null;
      rec.exitCode = 0;
      rec.finishedAt = new Date(clock.now()).toISOString();
    },

    async inspect(sandboxId) {
      const validId = validateSandboxId(sandboxId);
      const inspectErr = inspectFailuresBySandbox.get(validId);
      if (inspectErr) {
        throw inspectErr;
      }
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      const inst = await toInstanceSnapshot(rec);
      return {
        ...inst,
        running: rec.running,
        paused: rec.paused,
        pid: rec.pid,
        exitCode: rec.exitCode,
        oomKilled: false,
        memoryUsageBytes: rec.running || rec.paused ? 32 * 1024 * 1024 : 0,
        effectiveCgroupLimits: {
          cpuQuotaUs: 100_000,
          cpuPeriodUs: 100_000,
          memoryMaxBytes: defaultResources.memoryBytes,
          pidsMax: defaultResources.pidsLimit,
        },
        diskUsage: null,
        errorDiagnostic: rec.errorDiagnostic,
      };
    },

    async execute(sandboxId, request) {
      const validId = validateSandboxId(sandboxId);
      const cmdDesc = request.argv ? request.argv.join(" ") : (request.shellCommand ?? "");
      calls.push({ op: "execute", sandboxId: validId, atMs: clock.now(), detail: cmdDesc });
      const startedIso = new Date(clock.now()).toISOString();
      await enterOperation("execute", validId, request.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      if (!rec.running || rec.paused) {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, `沙盒 ${validId} 未处于运行态。`);
      }

      const custom = customExecHandlers[validId];
      const patch = custom ? await custom(validId, request) : {};
      if (patch.stoppedSandboxToConverge) {
        rec.state = "stopped";
        rec.running = false;
        rec.paused = false;
        rec.pid = null;
        rec.exitCode = 137;
      }

      execCounter += 1;
      const stdout = patch.stdout ?? `ok:${validId}:${cmdDesc}`;
      const stderr = patch.stderr ?? "";
      return {
        sandboxId: validId,
        execId: patch.execId ?? `exec-${execCounter}`,
        exitCode: patch.exitCode !== undefined ? patch.exitCode : 0,
        stdout,
        stderr,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        stderrBytes: Buffer.byteLength(stderr, "utf8"),
        stdoutTruncated: false,
        stderrTruncated: false,
        startedAt: startedIso,
        finishedAt: new Date(clock.now()).toISOString(),
        durationMs: patch.durationMs ?? 5,
        timedOut: patch.timedOut ?? false,
        cancelled: patch.cancelled ?? false,
        processConverged: patch.processConverged ?? true,
        convergenceAction: patch.convergenceAction ?? "none",
        ...(patch.stoppedSandboxToConverge !== undefined
          ? { stoppedSandboxToConverge: patch.stoppedSandboxToConverge }
          : {}),
        ...(patch.interruptedConcurrentExecIds !== undefined
          ? { interruptedConcurrentExecIds: patch.interruptedConcurrentExecIds }
          : {}),
      };
    },

    async reconfigureMounts(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "reconfigureMounts", sandboxId: validId, atMs: clock.now() });
      await enterOperation("reconfigureMounts", validId, options?.signal);
      const rec = containers.get(validId);
      if (!rec) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      const nextMounts = await resolveCurrentStorageMounts(rec.starcoreId);
      if (!nextMounts.ok || nextMounts.fingerprint === null) {
        throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 409, nextMounts.reason ?? "挂载无效。");
      }
      rec.appliedFingerprint = nextMounts.fingerprint;
      rec.mounts = nextMounts.mounts;
      rec.state = "stopped";
      rec.running = false;
      rec.paused = false;
      rec.pid = null;
      return await toInstanceSnapshot(rec);
    },

    async convergeRevokedMounts(options) {
      calls.push({ op: "convergeRevokedMounts", sandboxId: options?.starcoreId ?? "*", atMs: clock.now() });
      /** @type {SandboxRevocationConvergenceReport["items"]} */
      const items = [];
      let isolatedCount = 0;
      let failedCount = 0;
      for (const rec of containers.values()) {
        if (options?.starcoreId && rec.starcoreId !== options.starcoreId) continue;
        if (!rec.starcoreId) continue;
        const drift = await evaluateMountDrift(rec);
        if (!drift.reconfigurationRequired) continue;

        const prevState = rec.state;
        if (stopFailuresOnRevoke.has(rec.id)) {
          rec.adminInterventionRequired = true;
          rec.adminInterventionReason = `撤销目录授权时停止沙盒 ${rec.id} 失败，需管理员介入隔离。`;
          failedCount += 1;
          items.push({
            sandboxId: rec.id,
            starcoreId: rec.starcoreId,
            previousState: prevState,
            action: "failed_admin_required",
            converged: false,
            error: rec.adminInterventionReason,
          });
          continue;
        }

        if (rec.running || rec.paused) {
          rec.state = "stopped";
          rec.running = false;
          rec.paused = false;
          rec.pid = null;
          rec.finishedAt = new Date(clock.now()).toISOString();
          isolatedCount += 1;
          items.push({
            sandboxId: rec.id,
            starcoreId: rec.starcoreId,
            previousState: prevState,
            action: "stopped_isolated",
            converged: true,
          });
        } else {
          items.push({
            sandboxId: rec.id,
            starcoreId: rec.starcoreId,
            previousState: prevState,
            action: "already_stopped",
            converged: true,
          });
        }
      }

      return {
        checkedCount: containers.size,
        isolatedCount,
        failedCount,
        items,
      };
    },

    async list() {
      if (listUnreachableError) {
        throw listUnreachableError;
      }
      const out = [];
      for (const rec of containers.values()) {
        out.push(await toInstanceSnapshot(rec));
      }
      return out;
    },

    async destroy(sandboxId, options) {
      const validId = validateSandboxId(sandboxId);
      calls.push({ op: "destroy", sandboxId: validId, atMs: clock.now() });
      await enterOperation("destroy", validId, options?.signal);
      if (!containers.has(validId)) {
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒 ${validId} 不存在。`);
      }
      containers.delete(validId);
    },
  };

  return {
    runtime,
    containers,
    calls,
    customExecHandlers,
    installGate,
    failNext,
    setListUnreachable: (/** @type {Error | null} */ err) => {
      listUnreachableError = err;
    },
    setInspectFailure: (/** @type {string} */ sandboxId, /** @type {Error | null} */ err) => {
      if (err) inspectFailuresBySandbox.set(sandboxId, err);
      else inspectFailuresBySandbox.delete(sandboxId);
    },
    setFailStopOnRevoke: (/** @type {string} */ sandboxId, /** @type {boolean} */ fail) => {
      if (fail) stopFailuresOnRevoke.add(sandboxId);
      else stopFailuresOnRevoke.delete(sandboxId);
    },
    seedExternalContainer: (
      /** @type {string} */ id,
      /** @type {{ state: SandboxState; running: boolean; paused: boolean; starcoreId?: string | null }} */ stateSpec,
    ) => {
      const validId = validateSandboxId(id);
      const nowIso = new Date(clock.now()).toISOString();
      containers.set(validId, {
        id: validId,
        containerName: `stardust-sbx-${validId}`,
        containerId: `cid-${validId}`,
        displayName: validId,
        starcoreId: stateSpec.starcoreId ?? null,
        state: stateSpec.state,
        running: stateSpec.running,
        paused: stateSpec.paused,
        pid: stateSpec.running || stateSpec.paused ? 5500 : null,
        exitCode: stateSpec.running || stateSpec.paused ? null : 0,
        errorDiagnostic: null,
        createdAt: nowIso,
        startedAt: stateSpec.running || stateSpec.paused ? nowIso : null,
        finishedAt: !stateSpec.running && !stateSpec.paused ? nowIso : null,
        appliedFingerprint: "empty-mounts",
        mounts: [],
        adminInterventionRequired: false,
        adminInterventionReason: null,
      });
    },
  };
}

test("S2.1-1: 默认策略、ConversationService Schema 兼容性与三域正交状态建模（Running / Frozen / Hibernated / Queued）", async () => {
  const [runtimeMod, storeMod, schedulerMod, conversationMod, migrationMod] = await Promise.all([
    loadRuntimeMod(),
    loadStoreMod(),
    loadSchedulerMod(),
    loadConversationMod(),
    loadMigrationMod(),
  ]);

  const tempDir = makeTempDir("stardust-s2-schema-");
  try {
    const dbPath = join(tempDir, "conversations.sqlite");
    const conv = new conversationMod.ConversationService(
      {
        async chatContext() {
          return "ok";
        },
      },
      dbPath,
    );

    const checkDb = new DatabaseSync(dbPath);
    try {
      const verRow = /** @type {{ user_version: number }} */ (checkDb.prepare("PRAGMA user_version").get());
      assert.equal(verRow.user_version, migrationMod.CONTEXT_LIBRARY_SCHEMA);
      assert.equal(storeMod.hasSandboxSchedulerTables(checkDb), true);
    } finally {
      checkDb.close();
      conv.close();
    }

    const db = new DatabaseSync(dbPath);
    const clock = createManualClock();
    const ctrl = createControlledRuntime({ runtimeMod, clock });
    const scheduler = new schedulerMod.SandboxScheduler({
      db,
      runtime: ctrl.runtime,
      clock: clock.now,
    });

    try {
      await scheduler.initialize();

      // Default policy: 1 slot, 180s idle freeze, 600s freeze hibernate
      const policy = scheduler.getPolicy();
      assert.equal(policy.maxConcurrentRunning, 1);
      assert.equal(policy.idleFreezeSeconds, 180);
      assert.equal(policy.freezeHibernateSeconds, 600);
      assert.equal(policy.memoryPressureReclaimEnabled, true);

      // Invalid policy values rejected
      assert.throws(
        () => scheduler.updatePolicy({ maxConcurrentRunning: 0 }),
        /** @param {any} err */ (err) => err?.code === "SANDBOX_POLICY_INVALID" && err?.status === 400,
      );
      assert.throws(
        () => scheduler.updatePolicy({ idleFreezeSeconds: 3 }),
        /** @param {any} err */ (err) => err?.code === "SANDBOX_POLICY_INVALID",
      );

      // 1) Create without autoStart -> Hibernated (`physicalState = "created"`, `slotHeld = false`)
      const created = await scheduler.createSandbox({ id: "sbx-alpha01", displayName: "Alpha" });
      assert.equal(created.physicalState, "created");
      assert.equal(created.schedulingState, "hibernated");
      assert.equal(created.slotHeld, false);
      assert.equal(scheduler.getSlotSummary().occupiedSlots, 0);

      // `resumeSandbox` on Hibernated is explicitly rejected (Hibernated != Frozen; no CRIU process restore)
      await assert.rejects(
        () => scheduler.resumeSandbox("sbx-alpha01"),
        /** @param {any} err */ (err) => err?.code === "SANDBOX_INVALID_STATE",
      );

      // 2) Start -> Running (`physicalState = "running"`, `slotHeld = true`)
      const started = await scheduler.startSandbox("sbx-alpha01");
      assert.equal(started.physicalState, "running");
      assert.equal(started.schedulingState, "running");
      assert.equal(started.slotHeld, true);
      assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

      // 3) Queue a request for `sbx-beta01` while `sbx-alpha01` occupies the 1 slot:
      // `Queued` is strictly a request state — `sbx-beta01` physical/scheduling state is NEVER `"queued"`!
      await ctrl.runtime.create({ id: "sbx-beta01" });
      const execGate = ctrl.installGate("execute", "sbx-beta01");
      const betaPromise = scheduler.execute({
        requestId: "req-beta-queued-check",
        sandboxId: "sbx-beta01",
        execution: { argv: ["echo", "beta"] },
      });
      await flushMicrotasks();

      const betaReq = scheduler.getRequest("req-beta-queued-check");
      assert.ok(betaReq);
      assert.equal(betaReq.status, "queued");
      const betaInstBefore = scheduler.getInstance("sbx-beta01");
      assert.equal(betaInstBefore, null);

      // 4) Freeze `sbx-alpha01` -> Frozen (`physicalState = "frozen"`, `slotHeld = false`), releasing slot for `sbx-beta01`!
      clock.advance(5_000);
      const frozenAlpha = await scheduler.freezeSandbox("sbx-alpha01");
      assert.equal(frozenAlpha.physicalState, "frozen");
      assert.equal(frozenAlpha.schedulingState, "frozen");
      assert.equal(frozenAlpha.slotHeld, false);
      assert.ok(frozenAlpha.frozenAt !== null);

      // `sbx-beta01` automatically claimed the released slot and entered `execute`
      await execGate.entered;
      const betaRunning = scheduler.getInstance("sbx-beta01");
      assert.ok(betaRunning);
      assert.equal(betaRunning.schedulingState, "running");
      assert.equal(betaRunning.slotHeld, true);
      assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

      execGate.release();
      const betaRes = await betaPromise;
      assert.equal(betaRes.request.status, "succeeded");
      assert.equal(betaRes.execution.stdout, "ok:sbx-beta01:echo beta");

      // 5) Hibernate `sbx-beta01` -> Hibernated (`physicalState = "stopped"`, `slotHeld = false`)
      const hibBeta = await scheduler.hibernateSandbox("sbx-beta01");
      assert.equal(hibBeta.physicalState, "stopped");
      assert.equal(hibBeta.schedulingState, "hibernated");
      assert.equal(hibBeta.slotHeld, false);
      assert.equal(scheduler.getSlotSummary().occupiedSlots, 0);

      // 6) Resume frozen `sbx-alpha01` -> reserves slot and uses `runtime.resume` (NOT `runtime.start`)
      const startCallsBefore = ctrl.calls.filter((c) => c.op === "start" && c.sandboxId === "sbx-alpha01").length;
      const resumedAlpha = await scheduler.resumeSandbox("sbx-alpha01");
      const startCallsAfter = ctrl.calls.filter((c) => c.op === "start" && c.sandboxId === "sbx-alpha01").length;
      const resumeCallsAfter = ctrl.calls.filter((c) => c.op === "resume" && c.sandboxId === "sbx-alpha01").length;
      assert.equal(startCallsAfter, startCallsBefore);
      assert.equal(resumeCallsAfter, 1);
      assert.equal(resumedAlpha.schedulingState, "running");
      assert.equal(resumedAlpha.slotHeld, true);
      assert.equal(resumedAlpha.frozenAt, null);
    } finally {
      scheduler.shutdownSync();
      db.close();
    }
  } finally {
    safeRm(tempDir);
  }
});

test("S2.1-2: 创建/启动/恢复期间槽位预留与确认物理冻结/停止后方可释放槽位", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();

    // 1. `createSandbox` reserves the 1 running slot BEFORE `runtime.create` finishes, preventing concurrent `start` over-allocation
    const createGate1 = ctrl.installGate("create", "sbx-prov-1");
    const createP1 = scheduler.createSandbox({ id: "sbx-prov-1", autoStart: false });
    await createGate1.entered;

    const provView = scheduler.getInstance("sbx-prov-1");
    assert.ok(provView);
    assert.equal(provView.schedulingState, "provisioning");
    assert.equal(provView.slotHeld, true);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

    // Concurrent create+start of `sbx-prov-2` MUST queue while `sbx-prov-1` is still provisioning!
    const createGate2 = ctrl.installGate("create", "sbx-prov-2");
    const startGate2 = ctrl.installGate("start", "sbx-prov-2");
    const createP2 = scheduler.createSandbox({
      id: "sbx-prov-2",
      requestId: "req-prov-2",
      autoStart: true,
    });
    await flushMicrotasks();
    assert.equal(scheduler.getRequest("req-prov-2")?.status, "queued");
    assert.equal(ctrl.calls.filter((c) => c.sandboxId === "sbx-prov-2").length, 0);

    // Once `sbx-prov-1` finishes `create` (`autoStart: false`), `inspect` sees `created` -> slot is released -> `sbx-prov-2` starts!
    createGate1.release();
    const created1 = await createP1;
    assert.equal(created1.schedulingState, "hibernated");
    assert.equal(created1.slotHeld, false);

    await createGate2.entered;
    assert.equal(scheduler.getInstance("sbx-prov-2")?.schedulingState, "provisioning");
    assert.equal(scheduler.getInstance("sbx-prov-2")?.slotHeld, true);
    createGate2.release();

    await startGate2.entered;
    assert.equal(scheduler.getInstance("sbx-prov-2")?.schedulingState, "activating");
    assert.equal(scheduler.getInstance("sbx-prov-2")?.slotHeld, true);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    startGate2.release();

    const started2 = await createP2;
    assert.equal(started2.schedulingState, "running");
    assert.equal(started2.slotHeld, true);

    // 2. During `freezeSandbox("sbx-prov-2")`, slot MUST stay held until `freeze` + `inspect` confirm `frozen`!
    const freezeGate2 = ctrl.installGate("freeze", "sbx-prov-2");
    const startGate1 = ctrl.installGate("start", "sbx-prov-1");
    const startP1 = scheduler.startSandbox("sbx-prov-1", { requestId: "req-start-1" });
    await flushMicrotasks();
    assert.equal(scheduler.getRequest("req-start-1")?.status, "queued");

    const freezeP2 = scheduler.freezeSandbox("sbx-prov-2");
    await freezeGate2.entered;
    assert.equal(scheduler.getInstance("sbx-prov-2")?.schedulingState, "freezing");
    assert.equal(scheduler.getInstance("sbx-prov-2")?.slotHeld, true);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    assert.equal(ctrl.calls.filter((c) => c.op === "start" && c.sandboxId === "sbx-prov-1").length, 0);

    freezeGate2.release();
    await freezeP2;

    // Now `sbx-prov-2` is confirmed `frozen` -> `sbx-prov-1` reserves the slot and enters `start`!
    await startGate1.entered;
    assert.equal(scheduler.getInstance("sbx-prov-2")?.slotHeld, false);
    assert.equal(scheduler.getInstance("sbx-prov-1")?.slotHeld, true);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    startGate1.release();
    await startP1;
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-3: 持久化队列严格 FIFO 调度顺序与持久槽位票据（enqueueSlotTicket / claimSlotTicket）", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();

    for (const id of ["sbx-fifo-0", "sbx-fifo-1", "sbx-fifo-2", "sbx-fifo-3", "sbx-fifo-4"]) {
      await ctrl.runtime.create({ id });
    }

    // Hold the 1 slot on `sbx-fifo-0`
    const lease0 = await scheduler.acquireLease({ sandboxId: "sbx-fifo-0", requestId: "req-fifo-0" });

    /** @type {string[]} */
    const executionOrder = [];

    // Enqueue 1, 2 (as durable slot ticket!), 3, 4 in exact order
    const p1 = scheduler
      .execute({
        requestId: "req-fifo-1",
        sandboxId: "sbx-fifo-1",
        execution: { argv: ["step", "1"] },
      })
      .then(async (res) => {
        executionOrder.push("sbx-fifo-1");
        await scheduler.freezeSandbox("sbx-fifo-1");
        return res;
      });

    clock.advance(100);
    const ticket2 = scheduler.enqueueSlotTicket({
      requestId: "req-fifo-ticket-2",
      sandboxId: "sbx-fifo-2",
      purpose: "durable-fifo-step-2",
    });
    assert.equal(ticket2.durableTicket, true);
    assert.equal(ticket2.status, "queued");

    clock.advance(100);
    const p3 = scheduler
      .execute({
        requestId: "req-fifo-3",
        sandboxId: "sbx-fifo-3",
        execution: { argv: ["step", "3"] },
      })
      .then(async (res) => {
        executionOrder.push("sbx-fifo-3");
        await scheduler.freezeSandbox("sbx-fifo-3");
        return res;
      });

    clock.advance(100);
    const p4 = scheduler
      .execute({
        requestId: "req-fifo-4",
        sandboxId: "sbx-fifo-4",
        execution: { argv: ["step", "4"] },
      })
      .then(async (res) => {
        executionOrder.push("sbx-fifo-4");
        await scheduler.freezeSandbox("sbx-fifo-4");
        return res;
      });

    await flushMicrotasks();
    assert.deepEqual(
      scheduler.listRequests({ status: ["queued"] }).map((r) => r.requestId),
      ["req-fifo-1", "req-fifo-ticket-2", "req-fifo-3", "req-fifo-4"],
    );

    // Release `sbx-fifo-0` lease and freeze -> `sbx-fifo-1` runs and freezes -> queue pauses at unclaimed durable `req-fifo-ticket-2`
    await lease0.release({ outcome: "succeeded" });
    await scheduler.freezeSandbox("sbx-fifo-0");
    await p1;
    await flushMicrotasks();

    assert.deepEqual(executionOrder, ["sbx-fifo-1"]);
    // `req-fifo-3` and `req-fifo-4` did NOT leapfrog unclaimed durable `req-fifo-ticket-2`!
    assert.equal(scheduler.getRequest("req-fifo-3")?.status, "queued");
    assert.equal(scheduler.getRequest("req-fifo-4")?.status, "queued");

    // Claim `req-fifo-ticket-2` -> runs second, then 3, then 4!
    const lease2 = await scheduler.claimSlotTicket("req-fifo-ticket-2");
    executionOrder.push("sbx-fifo-2");
    await lease2.release({ outcome: "succeeded" });
    await scheduler.freezeSandbox("sbx-fifo-2");

    await Promise.all([p3, p4]);
    assert.deepEqual(executionOrder, ["sbx-fifo-1", "sbx-fifo-2", "sbx-fifo-3", "sbx-fifo-4"]);
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-4: 等待队列取消（cancelRequest 与 AbortSignal）及执行中请求取消", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    for (const id of ["sbx-hold01", "sbx-cancel-api", "sbx-cancel-sig", "sbx-after1"]) {
      await ctrl.runtime.create({ id });
    }

    const holdLease = await scheduler.acquireLease({ sandboxId: "sbx-hold01" });

    const pCancelApi = scheduler.execute({
      requestId: "req-cancel-api",
      sandboxId: "sbx-cancel-api",
      execution: { argv: ["echo", "never-1"] },
    });

    const sigAbort = new AbortController();
    const pCancelSig = scheduler.execute({
      requestId: "req-cancel-sig",
      sandboxId: "sbx-cancel-sig",
      signal: sigAbort.signal,
      execution: { argv: ["echo", "never-2"] },
    });

    const pAfter = scheduler.execute({
      requestId: "req-after-cancel",
      sandboxId: "sbx-after1",
      execution: { argv: ["echo", "runs"] },
    });

    await flushMicrotasks();

    // Cancel queued request #1 via `cancelRequest` and #2 via `AbortSignal`
    assert.equal(scheduler.cancelRequest("req-cancel-api", "用户手动取消排队任务"), true);
    sigAbort.abort();

    await assert.rejects(
      () => pCancelApi,
      /** @param {any} err */ (err) => err?.code === "SANDBOX_REQUEST_CANCELLED",
    );
    await assert.rejects(
      () => pCancelSig,
      /** @param {any} err */ (err) => err?.code === "SANDBOX_REQUEST_CANCELLED",
    );

    assert.equal(scheduler.getRequest("req-cancel-api")?.status, "cancelled");
    assert.equal(scheduler.getRequest("req-cancel-sig")?.status, "cancelled");
    // Zero runtime start/execute calls on cancelled queued sandboxes!
    assert.equal(ctrl.calls.filter((c) => c.sandboxId === "sbx-cancel-api" && c.op !== "create").length, 0);
    assert.equal(ctrl.calls.filter((c) => c.sandboxId === "sbx-cancel-sig" && c.op !== "create").length, 0);

    // Release holder -> `sbx-after1` runs cleanly
    await holdLease.release();
    await scheduler.freezeSandbox("sbx-hold01");
    const afterRes = await pAfter;
    assert.equal(afterRes.request.status, "succeeded");

    // In-flight `executing` cancellation releases lease and starts `idleSince`
    const inFlightGate = ctrl.installGate("execute", "sbx-after1");
    const pInFlight = scheduler.execute({
      requestId: "req-inflight-cancel",
      sandboxId: "sbx-after1",
      execution: { argv: ["sleep", "999"] },
    });
    await inFlightGate.entered;
    assert.equal(scheduler.getInstance("sbx-after1")?.activeLeaseCount, 1);
    assert.equal(scheduler.getInstance("sbx-after1")?.idleSince, null);

    clock.advance(4_000);
    assert.equal(scheduler.cancelRequest("req-inflight-cancel", "执行超时用户取消"), true);
    await assert.rejects(
      () => pInFlight,
      /** @param {any} err */ (err) => err?.code === "SANDBOX_EXEC_CANCELLED",
    );

    const reqInFlight = scheduler.getRequest("req-inflight-cancel");
    assert.equal(reqInFlight?.status, "cancelled");
    const afterInst = scheduler.getInstance("sbx-after1");
    assert.equal(afterInst?.activeLeaseCount, 0);
    assert.equal(afterInst?.idleSinceMs, clock.now());
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-5: 同一沙盒多请求槽位归并、单次共享激活与部分等待取消隔离", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    scheduler.updatePolicy({ maxConcurrentRunning: 2 });

    await ctrl.runtime.create({ id: "sbx-coalesce" });
    await ctrl.runtime.create({ id: "sbx-peer01" });

    const startGate = ctrl.installGate("start", "sbx-coalesce");
    const execGateCoalesce1 = ctrl.installGate("execute", "sbx-coalesce");
    const execGateCoalesce2 = ctrl.installGate("execute", "sbx-coalesce");

    // Submit 3 concurrent requests to `sbx-coalesce` (1 will be cancelled mid-start!) + 1 request to `sbx-peer01`
    const pCoalesce1 = scheduler.execute({
      requestId: "req-coal-1",
      sandboxId: "sbx-coalesce",
      execution: { argv: ["job", "1"] },
    });
    const pCoalesceCancel = scheduler.execute({
      requestId: "req-coal-cancel",
      sandboxId: "sbx-coalesce",
      execution: { argv: ["job", "cancel"] },
    });
    const pCoalesce2 = scheduler.execute({
      requestId: "req-coal-2",
      sandboxId: "sbx-coalesce",
      execution: { argv: ["job", "2"] },
    });
    const pPeer = scheduler.execute({
      requestId: "req-peer-1",
      sandboxId: "sbx-peer01",
      execution: { argv: ["peer", "ok"] },
    });

    await startGate.entered;
    const peerRes = await pPeer;
    assert.equal(peerRes.request.status, "succeeded");

    // Both `sbx-coalesce` (3 requests!) and `sbx-peer01` (1 request) together occupy ONLY 2 slots!
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 2);

    // Cancel 1 of the 3 coalesced requests while `runtime.start("sbx-coalesce")` is STILL blocked on `startGate`!
    assert.equal(scheduler.cancelRequest("req-coal-cancel"), true);
    await assert.rejects(
      () => pCoalesceCancel,
      /** @param {any} err */ (err) => err?.code === "SANDBOX_REQUEST_CANCELLED",
    );

    // Release `startGate`: `runtime.start("sbx-coalesce")` was NOT aborted and was called ONLY ONCE!
    startGate.release();
    await Promise.all([execGateCoalesce1.entered, execGateCoalesce2.entered]);

    assert.equal(ctrl.calls.filter((c) => c.op === "start" && c.sandboxId === "sbx-coalesce").length, 1);
    assert.equal(scheduler.getInstance("sbx-coalesce")?.activeLeaseCount, 2);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 2);

    execGateCoalesce1.release();
    execGateCoalesce2.release();
    const [r1, r2] = await Promise.all([pCoalesce1, pCoalesce2]);
    assert.equal(r1.request.status, "succeeded");
    assert.equal(r2.request.status, "succeeded");
    assert.equal(scheduler.getInstance("sbx-coalesce")?.activeLeaseCount, 0);
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-6: 执行租约生命周期保护与“最后一个有效租约释放后开始空闲计时”", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock(1_000_000);
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    await ctrl.runtime.create({ id: "sbx-lease01" });

    // Lease 1 acquired at t = 1_000_000
    const lease1 = await scheduler.acquireLease({
      requestId: "req-lease-1",
      sandboxId: "sbx-lease01",
      purpose: "long-compile",
    });

    // Lease 2 acquired on the same sandbox at t = 1_050_000 (0 extra slots!)
    clock.advance(50_000);
    const lease2 = await scheduler.acquireLease({
      requestId: "req-lease-2",
      sandboxId: "sbx-lease01",
      purpose: "artifact-export",
    });

    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    assert.equal(scheduler.getInstance("sbx-lease01")?.activeLeaseCount, 2);
    assert.equal(scheduler.getInstance("sbx-lease01")?.idleSince, null);

    // Active lease blocks freeze, hibernate/stop, mount reconfiguration, and non-force destroy
    await assert.rejects(
      () => scheduler.freezeSandbox("sbx-lease01", { reason: "policy_idle" }),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_LEASE_ACTIVE" && err?.status === 409,
    );
    await assert.rejects(
      () => scheduler.hibernateSandbox("sbx-lease01", { reason: "policy_pressure" }),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_LEASE_ACTIVE" && err?.status === 409,
    );
    await assert.rejects(
      () => scheduler.reconfigureSandboxMounts("sbx-lease01"),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_LEASE_ACTIVE",
    );
    await assert.rejects(
      () => scheduler.destroySandbox("sbx-lease01"),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_LEASE_ACTIVE",
    );

    // Advance 600s (> 180s) while BOTH leases are active -> STILL not idle!
    clock.advance(600_000);
    assert.equal(scheduler.collectRetentionCandidates().idleFreezeCandidates.length, 0);

    // Release Lease 1 at t = 1_650_000 while Lease 2 is STILL active -> `idleSince` MUST remain `null`!
    await lease1.release({ outcome: "succeeded" });
    assert.equal(scheduler.getInstance("sbx-lease01")?.activeLeaseCount, 1);
    assert.equal(scheduler.getInstance("sbx-lease01")?.idleSince, null);

    // Advance another 300s (> 180s after Lease 1 released!) while Lease 2 is active -> STILL 0 idle candidates!
    clock.advance(300_000);
    assert.equal(scheduler.collectRetentionCandidates().idleFreezeCandidates.length, 0);

    // Release Lease 2 (with `failed` outcome to verify failure release!) at t = 1_950_000 -> `idleSince` starts NOW!
    const tLastRelease = clock.now();
    await lease2.release({ outcome: "failed", failureCode: "BUILD_EXIT_2", failureReason: "make test failed" });
    // Idempotent second release call does NOT shift `idleSince`!
    clock.advance(10_000);
    await lease2.release({ outcome: "failed" });

    const instAfterRelease = scheduler.getInstance("sbx-lease01");
    assert.ok(instAfterRelease);
    assert.equal(instAfterRelease.activeLeaseCount, 0);
    assert.equal(instAfterRelease.idleSinceMs, tLastRelease);
    assert.equal(scheduler.getRequest("req-lease-2")?.status, "failed");

    // Check candidate boundary: 179_999 ms after `tLastRelease` -> not yet eligible; 180_000 ms -> eligible!
    clock.set(tLastRelease + 179_999);
    assert.equal(scheduler.collectRetentionCandidates().idleFreezeCandidates.length, 0);

    clock.set(tLastRelease + 180_000);
    const cands = scheduler.collectRetentionCandidates();
    assert.equal(cands.idleFreezeCandidates.length, 1);
    assert.equal(cands.idleFreezeCandidates[0]?.sandboxId, "sbx-lease01");
    assert.equal(cands.idleFreezeCandidates[0]?.idleDurationMs, 180_000);
    // S2.1 starts NO automatic background timer — sandbox remains `running` until explicitly frozen!
    assert.equal(scheduler.getInstance("sbx-lease01")?.schedulingState, "running");
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-7: 同沙盒并发状态转换互斥序列化（freeze + hibernate 与 freeze 期间新执行请求排队恢复）", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    await scheduler.createSandbox({ id: "sbx-race01", autoStart: true });

    // Case A: `freezeSandbox` in flight while `execute` arrives for the SAME sandbox `sbx-race01`
    const freezeGate = ctrl.installGate("freeze", "sbx-race01");
    const pFreeze = scheduler.freezeSandbox("sbx-race01");
    await freezeGate.entered;

    // `execute` must NOT execute against a mid-freeze container; it waits in queue and then `resume`s!
    const pExec = scheduler.execute({
      requestId: "req-during-freeze",
      sandboxId: "sbx-race01",
      execution: { argv: ["echo", "after-freeze-resume"] },
    });
    await flushMicrotasks();
    assert.equal(scheduler.getRequest("req-during-freeze")?.status, "queued");
    assert.equal(ctrl.calls.filter((c) => c.op === "execute" && c.sandboxId === "sbx-race01").length, 0);

    freezeGate.release();
    const frozenState = await pFreeze;
    assert.equal(frozenState.schedulingState, "frozen");

    const execRes = await pExec;
    assert.equal(execRes.request.status, "succeeded");
    assert.equal(ctrl.calls.filter((c) => c.op === "resume" && c.sandboxId === "sbx-race01").length, 1);

    // Case B: Concurrent `freezeSandbox` + `hibernateSandbox` on idle running `sbx-race01` serialize cleanly to `hibernated`
    const freezeGate2 = ctrl.installGate("freeze", "sbx-race01");
    const pFreeze2 = scheduler.freezeSandbox("sbx-race01");
    const pHibernate2 = scheduler.hibernateSandbox("sbx-race01");
    await freezeGate2.entered;
    freezeGate2.release();

    const [f2, h2] = await Promise.all([pFreeze2, pHibernate2]);
    assert.equal(f2.schedulingState, "frozen");
    assert.equal(h2.schedulingState, "hibernated");
    assert.equal(scheduler.getInstance("sbx-race01")?.schedulingState, "hibernated");
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 0);
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-8: Runtime 操作失败、保守槽位锁定与进程收敛整沙盒停止后的自动对账", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();

    // 1. `create` failure -> `inspect` sees `SANDBOX_NOT_FOUND` -> reserved slot is released!
    ctrl.failNext(
      "create",
      "sbx-fail-create",
      new runtimeMod.SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "模拟镜像层挂载失败"),
    );
    await assert.rejects(
      () => scheduler.createSandbox({ id: "sbx-fail-create", autoStart: false }),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_COMMAND_FAILED",
    );
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 0);

    // 2. `start` failure -> `inspect` confirms container still `created`/`stopped` -> reserved slot is released!
    await scheduler.createSandbox({ id: "sbx-fail-start", autoStart: false });
    ctrl.failNext(
      "start",
      "sbx-fail-start",
      new runtimeMod.SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 503, "模拟 OCI crun 启动失败"),
    );
    await assert.rejects(
      () => scheduler.startSandbox("sbx-fail-start"),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_COMMAND_FAILED",
    );
    assert.equal(scheduler.getInstance("sbx-fail-start")?.schedulingState, "hibernated");
    assert.equal(scheduler.getInstance("sbx-fail-start")?.slotHeld, false);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 0);

    // 3. `freeze` failure while container remains physically `running` -> slot MUST STAY HELD!
    await scheduler.startSandbox("sbx-fail-start");
    ctrl.failNext(
      "freeze",
      "sbx-fail-start",
      new runtimeMod.SandboxRuntimeError("SANDBOX_FREEZE_FAILED", 503, "模拟 cgroup freezer 写入失败"),
    );
    await assert.rejects(
      () => scheduler.freezeSandbox("sbx-fail-start"),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_FREEZE_FAILED",
    );
    assert.equal(scheduler.getInstance("sbx-fail-start")?.schedulingState, "running");
    assert.equal(scheduler.getInstance("sbx-fail-start")?.slotHeld, true);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

    // 4. Worker inspect unreachable during `hibernateSandbox` -> fail-closed `degraded_unknown` keeps slot held until `reconcile()`!
    ctrl.setInspectFailure(
      "sbx-fail-start",
      new runtimeMod.SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "模拟 Worker inspect 超时"),
    );
    await assert.rejects(
      () => scheduler.hibernateSandbox("sbx-fail-start"),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_RUNTIME_UNAVAILABLE",
    );
    assert.equal(scheduler.getInstance("sbx-fail-start")?.schedulingState, "degraded_unknown");
    assert.equal(scheduler.getInstance("sbx-fail-start")?.slotHeld, true);

    // Worker recovers -> `reconcile()` restores accurate `running` state
    ctrl.setInspectFailure("sbx-fail-start", null);
    await scheduler.reconcile();
    assert.equal(scheduler.getInstance("sbx-fail-start")?.schedulingState, "running");

    // 5. `execute` triggers `stoppedSandboxToConverge: true` -> scheduler syncs `hibernated`, frees slot, and runs waiting sandbox!
    await ctrl.runtime.create({ id: "sbx-next-after-converge" });
    const nextP = scheduler.execute({
      requestId: "req-next-after-converge",
      sandboxId: "sbx-next-after-converge",
      execution: { argv: ["echo", "woke-up"] },
    });
    await flushMicrotasks();
    assert.equal(scheduler.getRequest("req-next-after-converge")?.status, "queued");

    ctrl.customExecHandlers["sbx-fail-start"] = () => ({
      exitCode: 137,
      timedOut: true,
      processConverged: true,
      convergenceAction: "container_stopped",
      stoppedSandboxToConverge: true,
    });

    const convExec = await scheduler.execute({
      sandboxId: "sbx-fail-start",
      execution: { argv: ["setsid", "runaway"] },
    });
    assert.equal(convExec.execution.stoppedSandboxToConverge, true);
    assert.equal(scheduler.getInstance("sbx-fail-start")?.schedulingState, "hibernated");
    assert.equal(scheduler.getInstance("sbx-fail-start")?.slotHeld, false);

    const wokeRes = await nextP;
    assert.equal(wokeRes.request.status, "succeeded");
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-9: Core 与 Worker 重启恢复、数据库与物理容器状态漂移对账、未知结果命令绝不自动重放", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const tempDir = makeTempDir("stardust-s2-restart-");

  try {
    const dbPath = join(tempDir, "scheduler-restart.sqlite");
    const clock = createManualClock(5_000_000);
    const ctrl = createControlledRuntime({ runtimeMod, clock });

    for (const id of ["sbx-dispatched", "sbx-preparing", "sbx-ephemeral-q", "sbx-durable-q", "sbx-stale-slot"]) {
      await ctrl.runtime.create({ id });
    }

    // --- Epoch 1 ---
    const db1 = new DatabaseSync(dbPath);
    const scheduler1 = new schedulerMod.SandboxScheduler({
      db: db1,
      runtime: ctrl.runtime,
      clock: clock.now,
      schedulerEpoch: "epoch-core-1",
    });
    await scheduler1.initialize();
    scheduler1.updatePolicy({ maxConcurrentRunning: 3 });

    // `sbx-stale-slot` starts in Epoch 1 so SQLite records `running` + `slotHeld = true`
    await scheduler1.startSandbox("sbx-stale-slot");

    const execDispatchedGate = ctrl.installGate("execute", "sbx-dispatched");
    const startPreparingGate = ctrl.installGate("start", "sbx-preparing");

    // 1) In-flight dispatched command (`exec_dispatched = 1`)
    const pDispatched = scheduler1.execute({
      requestId: "req-crash-dispatched",
      sandboxId: "sbx-dispatched",
      execution: { argv: ["python3", "mutate-data.py"] },
    });
    await execDispatchedGate.entered;

    // 2) In-flight preparing activation (`status = 'preparing'`, `exec_dispatched = 0`)
    const pPreparing = scheduler1.execute({
      requestId: "req-crash-preparing",
      sandboxId: "sbx-preparing",
      execution: { argv: ["echo", "not-yet-dispatched"] },
    });
    await startPreparingGate.entered;

    // All 3 slots are occupied (`sbx-stale-slot`, `sbx-dispatched`, `sbx-preparing`)!
    assert.equal(scheduler1.getSlotSummary().occupiedSlots, 3);

    // 3) Ephemeral queued request (`status = 'queued'`, `durable_ticket = 0`)
    const pEphemeralQueued = scheduler1.execute({
      requestId: "req-crash-ephemeral-q",
      sandboxId: "sbx-ephemeral-q",
      execution: { argv: ["echo", "queued-ephemeral"] },
    });
    await flushMicrotasks();

    // 4) Durable queued slot ticket (`status = 'queued'`, `durable_ticket = 1`)
    const durableTicket = scheduler1.enqueueSlotTicket({
      requestId: "req-crash-durable-ticket",
      sandboxId: "sbx-durable-q",
      purpose: "survive-restart",
    });
    assert.equal(durableTicket.status, "queued");

    // Confirm SQLite states right before simulated Core process kill
    assert.equal(scheduler1.getRequest("req-crash-dispatched")?.status, "executing");
    assert.equal(scheduler1.getRequest("req-crash-dispatched")?.execDispatched, true);
    assert.equal(scheduler1.getRequest("req-crash-preparing")?.status, "preparing");
    assert.equal(scheduler1.getRequest("req-crash-preparing")?.execDispatched, false);
    assert.equal(scheduler1.getRequest("req-crash-ephemeral-q")?.status, "queued");

    const execCountBeforeCrash = ctrl.calls.filter(
      (c) => c.op === "execute" && c.sandboxId === "sbx-dispatched",
    ).length;
    assert.equal(execCountBeforeCrash, 1);

    // Simulate sudden Core `SIGKILL` crash (close SQLite handle directly WITHOUT `scheduler1.shutdownSync()`;
    // Epoch-1 in-flight promises stay permanently frozen just like a dead OS process).
    db1.close();
    void pDispatched.catch(() => {});
    void pPreparing.catch(() => {});
    void pEphemeralQueued.catch(() => {});

    // While Core is down, physical drift happens in Podman / Worker:
    // - `sbx-stale-slot` exited on its own (`stopped`)
    // - `sbx-preparing` never finished starting (`created`)
    // - `sbx-untracked-run` is already physically `running` in Worker!
    const staleRec = ctrl.containers.get("sbx-stale-slot");
    assert.ok(staleRec);
    staleRec.state = "stopped";
    staleRec.running = false;
    staleRec.paused = false;
    staleRec.pid = null;

    ctrl.seedExternalContainer("sbx-untracked-run", {
      state: "running",
      running: true,
      paused: false,
    });

    // --- Epoch 2 (First boot while Worker is temporarily unreachable!) ---
    clock.advance(30_000);
    ctrl.setListUnreachable(
      new runtimeMod.SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Worker 正在重启中"),
    );

    const db2 = new DatabaseSync(dbPath);
    const scheduler2 = new schedulerMod.SandboxScheduler({
      db: db2,
      runtime: ctrl.runtime,
      clock: clock.now,
      schedulerEpoch: "epoch-core-2",
    });

    try {
      const bootReport = await scheduler2.initialize();
      assert.equal(bootReport.runtimeReachable, false);
      assert.ok(bootReport.epochRecovery);

      // Verify crash recovery rules:
      // A) Dispatched command -> `unknown_outcome`, lease `interrupted`, NEVER replayed!
      assert.deepEqual(bootReport.epochRecovery.unknownOutcomeRequestIds, ["req-crash-dispatched"]);
      const recoveredDispatched = scheduler2.getRequest("req-crash-dispatched");
      assert.equal(recoveredDispatched?.status, "unknown_outcome");
      assert.equal(recoveredDispatched?.failureCode, "EXECUTION_OUTCOME_UNKNOWN_ON_RESTART");
      assert.equal(
        ctrl.calls.filter((c) => c.op === "execute" && c.sandboxId === "sbx-dispatched").length,
        1,
        "Dispatched historical command with unknown outcome MUST NEVER be automatically replayed",
      );

      const oldLeases = scheduler2.listLeases({ sandboxId: "sbx-dispatched" });
      assert.equal(oldLeases.length, 1);
      assert.equal(oldLeases[0]?.status, "interrupted");

      // B) Preparing & non-durable queued requests -> `interrupted`
      assert.equal(scheduler2.getRequest("req-crash-preparing")?.status, "interrupted");
      assert.equal(scheduler2.getRequest("req-crash-ephemeral-q")?.status, "interrupted");

      // C) Durable slot ticket -> preserved in `queued` state!
      assert.deepEqual(bootReport.epochRecovery.retainedQueuedRequestIds, ["req-crash-durable-ticket"]);
      assert.equal(scheduler2.getRequest("req-crash-durable-ticket")?.status, "queued");

      // D) Because Worker was unreachable at boot, all 3 previously slot-holding sandboxes kept `slotHeld = true` (`degraded_unknown`)!
      assert.equal(scheduler2.getSlotSummary().occupiedSlots, 3);
      assert.equal(scheduler2.getInstance("sbx-stale-slot")?.schedulingState, "degraded_unknown");

      // Now Worker recovers -> `reconcile()` syncs SQLite with actual physical container states!
      ctrl.setListUnreachable(null);
      const reconReport = await scheduler2.reconcile();
      assert.equal(reconReport.runtimeReachable, true);
      assert.ok(reconReport.releasedStaleSlotSandboxIds.includes("sbx-stale-slot"));
      assert.ok(reconReport.releasedStaleSlotSandboxIds.includes("sbx-preparing"));
      assert.ok(reconReport.adoptedRunningSandboxIds.includes("sbx-untracked-run"));

      // Physical truth now has 2 running containers (`sbx-dispatched` + `sbx-untracked-run`) out of `maxConcurrentRunning = 3`!
      assert.equal(scheduler2.getInstance("sbx-stale-slot")?.schedulingState, "hibernated");
      assert.equal(scheduler2.getInstance("sbx-stale-slot")?.slotHeld, false);
      assert.equal(scheduler2.getInstance("sbx-untracked-run")?.schedulingState, "running");
      assert.equal(scheduler2.getInstance("sbx-untracked-run")?.slotHeld, true);
      assert.equal(scheduler2.getSlotSummary().occupiedSlots, 2);
      assert.equal(scheduler2.getSlotSummary().availableSlots, 1);

      // Surviving durable ticket `req-crash-durable-ticket` can now be claimed and acquires the 3rd slot!
      const claimedLease = await scheduler2.claimSlotTicket("req-crash-durable-ticket");
      assert.equal(claimedLease.sandboxId, "sbx-durable-q");
      assert.equal(scheduler2.getSlotSummary().occupiedSlots, 3);
      await claimedLease.release({ outcome: "succeeded" });
      assert.equal(scheduler2.getRequest("req-crash-durable-ticket")?.status, "succeeded");
    } finally {
      scheduler2.shutdownSync();
      db2.close();
    }
  } finally {
    safeRm(tempDir);
  }
});

test("S2.1-10: 降低最大并行运行上限后的自然排空（Natural Drain，绝不强行中断活跃任务）", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock();
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    scheduler.updatePolicy({ maxConcurrentRunning: 3 });

    for (const id of ["sbx-drain-1", "sbx-drain-2", "sbx-drain-3", "sbx-drain-4"]) {
      await ctrl.runtime.create({ id });
    }

    const l1 = await scheduler.acquireLease({ sandboxId: "sbx-drain-1" });
    const l2 = await scheduler.acquireLease({ sandboxId: "sbx-drain-2" });
    const l3 = await scheduler.acquireLease({ sandboxId: "sbx-drain-3" });
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 3);

    // Lower `maxConcurrentRunning` from 3 down to 1!
    scheduler.updatePolicy({ maxConcurrentRunning: 1 });

    // Active tasks and containers MUST NOT be interrupted, frozen, or stopped!
    assert.equal(l1.signal.aborted, false);
    assert.equal(l2.signal.aborted, false);
    assert.equal(l3.signal.aborted, false);
    const summaryAt3 = scheduler.getSlotSummary();
    assert.equal(summaryAt3.maxConcurrentRunning, 1);
    assert.equal(summaryAt3.occupiedSlots, 3);
    assert.equal(summaryAt3.availableSlots, 0);
    assert.equal(summaryAt3.drainingExcessSlots, 2);

    // Queue `sbx-drain-4` -> must wait until occupancy drains strictly below 1 (i.e. 0)!
    const p4 = scheduler.execute({
      requestId: "req-drain-4",
      sandboxId: "sbx-drain-4",
      execution: { argv: ["echo", "after-natural-drain"] },
    });
    await flushMicrotasks();
    assert.equal(scheduler.getRequest("req-drain-4")?.status, "queued");

    // Drain 1st sandbox (`3 -> 2` occupied, still > 1) -> `sbx-drain-4` MUST still wait!
    await l1.release();
    await scheduler.freezeSandbox("sbx-drain-1");
    await flushMicrotasks();
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 2);
    assert.equal(scheduler.getSlotSummary().drainingExcessSlots, 1);
    assert.equal(scheduler.getRequest("req-drain-4")?.status, "queued");

    // Drain 2nd sandbox (`2 -> 1` occupied, equal to limit 1) -> `sbx-drain-4` MUST still wait!
    await l2.release();
    await scheduler.hibernateSandbox("sbx-drain-2");
    await flushMicrotasks();
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    assert.equal(scheduler.getSlotSummary().drainingExcessSlots, 0);
    assert.equal(scheduler.getSlotSummary().availableSlots, 0);
    assert.equal(scheduler.getRequest("req-drain-4")?.status, "queued");

    // Drain 3rd sandbox (`1 -> 0` occupied, < 1) -> `sbx-drain-4` now acquires the single slot and finishes!
    await l3.release();
    await scheduler.freezeSandbox("sbx-drain-3");
    const res4 = await p4;
    assert.equal(res4.request.status, "succeeded");
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});

test("S2.1-11: Storage 目录授权撤销优先于普通调度策略与活跃执行租约（含隔离锁定与 Core 服务接线验证）", async () => {
  const [runtimeMod, schedulerMod, storageMod, appMod, conversationMod] = await Promise.all([
    loadRuntimeMod(),
    loadSchedulerMod(),
    loadStorageMod(),
    loadAppMod(),
    loadConversationMod(),
  ]);

  const tempDir = makeTempDir("stardust-s2-revoke-");
  try {
    const storage = new storageMod.StorageService({
      durableRuntimeRoot: join(tempDir, "runtime"),
    });
    let starcoreAlphaActive = true;
    storage.bindExtensionRuntime({
      isStarcoreActive: (id) => (id === "sc-alpha" ? starcoreAlphaActive : id === "sc-beta"),
      listStarcores: () => [
        { id: "sc-alpha", name: "Alpha Starcore", installed: true, enabled: starcoreAlphaActive },
        { id: "sc-beta", name: "Beta Starcore", installed: true, enabled: true },
      ],
    });
    await storage.initialize();
    await storage.updateStarcorePermissions("sc-alpha", {
      sandboxDirectories: ["resources"],
    });

    const db = new DatabaseSync(":memory:");
    const clock = createManualClock();
    const ctrl = createControlledRuntime({ runtimeMod, clock, storageService: storage });
    const scheduler = new schedulerMod.SandboxScheduler({
      db,
      runtime: ctrl.runtime,
      storageService: storage,
      clock: clock.now,
    });

    try {
      await scheduler.initialize();

      // Create & run `sbx-alpha01` bound to `sc-alpha` with an active in-flight command holding a lease
      await scheduler.createSandbox({ id: "sbx-alpha01", starcoreId: "sc-alpha" });
      await scheduler.createSandbox({ id: "sbx-beta01", starcoreId: "sc-beta" });

      const alphaExecGate = ctrl.installGate("execute", "sbx-alpha01");
      const pAlphaExec = scheduler.execute({
        requestId: "req-alpha-active",
        sandboxId: "sbx-alpha01",
        starcoreId: "sc-alpha",
        execution: { argv: ["cat", "/mnt/resources/report.txt"] },
      });
      await alphaExecGate.entered;
      assert.equal(scheduler.getInstance("sbx-alpha01")?.activeLeaseCount, 1);

      // Queue `sbx-beta01` behind `sbx-alpha01` (maxConcurrentRunning = 1)
      const pBetaExec = scheduler.execute({
        requestId: "req-beta-waiting",
        sandboxId: "sbx-beta01",
        starcoreId: "sc-beta",
        execution: { argv: ["echo", "beta-after-revocation"] },
      });
      await flushMicrotasks();
      assert.equal(scheduler.getRequest("req-beta-waiting")?.status, "queued");

      // Urgent Security Event: Administrator revokes `resources` sandbox directory grant for `sc-alpha`!
      // This MUST preempt `sbx-alpha01`'s active execution lease, physically stop `sbx-alpha01`, free the slot, and dispatch `sbx-beta01`!
      const alphaRejected = assert.rejects(
        pAlphaExec,
        /** @param {any} err */ (err) => err?.code === "SANDBOX_EXEC_CANCELLED",
      );
      await storage.updateStarcorePermissions("sc-alpha", {
        sandboxDirectories: [],
      });
      await alphaRejected;

      const betaDone = await pBetaExec;
      assert.equal(betaDone.request.status, "succeeded");

      const alphaAfterRevoke = scheduler.getInstance("sbx-alpha01");
      assert.ok(alphaAfterRevoke);
      assert.equal(alphaAfterRevoke.schedulingState, "hibernated");
      assert.equal(alphaAfterRevoke.slotHeld, false);
      assert.equal(alphaAfterRevoke.activeLeaseCount, 0);
      assert.equal(alphaAfterRevoke.reconfigurationRequired, true);

      const alphaLeases = scheduler.listLeases({ sandboxId: "sbx-alpha01" });
      assert.equal(alphaLeases[0]?.status, "revoked");

      // Starting `sbx-alpha01` without mount reconfiguration is blocked, while `autoReconfigureMounts: true` converges safely
      await scheduler.freezeSandbox("sbx-beta01");
      await assert.rejects(
        () => scheduler.startSandbox("sbx-alpha01", { autoReconfigureMounts: false }),
        /** @param {any} err */ (err) => err?.code === "SANDBOX_MOUNT_RECONFIG_REQUIRED",
      );
      const reconfiguredAlpha = await scheduler.startSandbox("sbx-alpha01", { autoReconfigureMounts: true });
      assert.equal(reconfiguredAlpha.schedulingState, "running");
      assert.equal(reconfiguredAlpha.reconfigurationRequired, false);

      // Fail-closed Quarantine check: if stopping on revocation FAILS (`adminInterventionRequired = true`),
      // sandbox enters `quarantined`, retains `slotHeld = true` (still running!), and blocks further scheduling with 423!
      await storage.updateStarcorePermissions("sc-alpha", {
        sandboxDirectories: ["resources"],
      });
      await scheduler.hibernateSandbox("sbx-alpha01");
      await scheduler.startSandbox("sbx-alpha01", { autoReconfigureMounts: true });

      ctrl.setFailStopOnRevoke("sbx-alpha01", true);
      starcoreAlphaActive = false;
      await scheduler.handleGrantRevocation({
        starcoreId: "sc-alpha",
        reason: "星核停用但容器停止失败模拟",
      });

      const quarantinedView = scheduler.getInstance("sbx-alpha01");
      assert.equal(quarantinedView?.schedulingState, "quarantined");
      assert.equal(quarantinedView?.adminInterventionRequired, true);
      assert.equal(quarantinedView?.slotHeld, true);

      await assert.rejects(
        () => scheduler.acquireLease({ sandboxId: "sbx-alpha01" }),
        /** @param {any} err */ (err) => err?.code === "SANDBOX_ADMIN_INTERVENTION_REQUIRED" && err?.status === 423,
      );
    } finally {
      scheduler.shutdownSync();
      db.close();
    }

    // Verify `createStardustServer` (`app.ts`) initializes `SandboxScheduler` and cleans up on `server.close()`
    const appDbPath = join(tempDir, "app-conversations.sqlite");
    const appConv = new conversationMod.ConversationService(
      {
        async chatContext() {
          return "ok";
        },
      },
      appDbPath,
    );
    const appClock = createManualClock();
    const appCtrl = createControlledRuntime({ runtimeMod, clock: appClock });
    const readyDeferred = /** @type {{ promise: Promise<import("../apps/server/src/sandbox-scheduler.js").SandboxScheduler>; resolve: (v: any) => void }} */ (
      createDeferred()
    );

    const server = appMod.createStardustServer({
      conversationService: appConv,
      startConversations: true,
      sandboxRuntime: appCtrl.runtime,
      sandboxSchedulerClock: appClock.now,
      onSandboxSchedulerReady: (sched) => readyDeferred.resolve(sched),
      setupService: /** @type {any} */ ({
        getInitializationState: () => ({ initialized: true, configPath: join(tempDir, "cfg.json") }),
      }),
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const boundScheduler = await readyDeferred.promise;
    assert.equal(boundScheduler.getPolicy().maxConcurrentRunning, 1);

    await new Promise((resolve) => server.close(() => resolve(undefined)));
    assert.throws(
      () => boundScheduler.updatePolicy({ maxConcurrentRunning: 2 }),
      /** @param {any} err */ (err) => err?.code === "SANDBOX_SCHEDULER_CLOSED",
    );
  } finally {
    safeRm(tempDir);
  }
});

test("S2.1-12: S2.2 预留接口验证（lastActivityAt / idleSince / frozenAt / 冻结休眠候选 / 内存压力策略）", async () => {
  const [runtimeMod, schedulerMod] = await Promise.all([loadRuntimeMod(), loadSchedulerMod()]);
  const db = new DatabaseSync(":memory:");
  const clock = createManualClock(10_000_000);
  const ctrl = createControlledRuntime({ runtimeMod, clock });
  const scheduler = new schedulerMod.SandboxScheduler({ db, runtime: ctrl.runtime, clock: clock.now });

  try {
    await scheduler.initialize();
    scheduler.updatePolicy({ maxConcurrentRunning: 3 });

    // Create 3 sandboxes: freeze `sbx-frz-old` at t=10_010_000, freeze `sbx-frz-new` at t=10_200_000, keep `sbx-active1` running with a lease
    await scheduler.createSandbox({ id: "sbx-frz-old", autoStart: true });
    await scheduler.createSandbox({ id: "sbx-frz-new", autoStart: true });
    const activeLease = await scheduler.acquireLease({ sandboxId: "sbx-active1", createIfMissing: {} });

    clock.set(10_010_000);
    const fOld = await scheduler.freezeSandbox("sbx-frz-old");
    assert.equal(fOld.frozenAtMs, 10_010_000);
    assert.equal(fOld.idleSince, null);

    clock.set(10_200_000);
    const fNew = await scheduler.freezeSandbox("sbx-frz-new");
    assert.equal(fNew.frozenAtMs, 10_200_000);

    // Memory-pressure strategy selects ONLY `frozen` sandboxes in oldest-`frozenAt` order (never `sbx-active1`!)
    assert.deepEqual(scheduler.evaluateMemoryPressureTargets(), ["sbx-frz-old", "sbx-frz-new"]);

    // Disabling `memoryPressureReclaimEnabled` returns empty target list
    scheduler.updatePolicy({ memoryPressureReclaimEnabled: false });
    assert.deepEqual(scheduler.evaluateMemoryPressureTargets(), []);
    scheduler.updatePolicy({ memoryPressureReclaimEnabled: true });

    // Freeze-to-hibernate candidate threshold (`freezeHibernateSeconds = 600` -> 600_000 ms)
    clock.set(10_010_000 + 599_999);
    assert.equal(scheduler.collectRetentionCandidates().freezeHibernateCandidates.length, 0);

    clock.set(10_010_000 + 600_000);
    const candsAt600 = scheduler.collectRetentionCandidates();
    assert.deepEqual(
      candsAt600.freezeHibernateCandidates.map((c) => c.sandboxId),
      ["sbx-frz-old"],
    );

    await activeLease.release();
  } finally {
    scheduler.shutdownSync();
    db.close();
  }
});
