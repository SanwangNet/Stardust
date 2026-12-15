import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { bundledExtensions } from "../apps/server/dist/extensions/index.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import {
  ALL_SANDBOX_TOOL_NAMES,
  SANDBOX_CREATE_TOOL_NAME,
  SANDBOX_DESTROY_TOOL_NAME,
  SANDBOX_EXECUTE_TOOL_NAME,
  SANDBOX_INSPECT_TOOL_NAME,
  SANDBOX_LIST_TOOL_NAME,
  SANDBOX_STATUS_TOOL_NAME,
  SANDBOX_USAGE_SKILL_ID,
  sandboxStarcore,
} from "../apps/server/dist/extensions/sandbox.js";
import { LogService } from "../apps/server/dist/logger.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import { ModelService } from "../apps/server/dist/model.js";
import { createSandboxAgentService } from "../apps/server/dist/sandbox-agent-service.js";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY_BYTES,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_SHM_BYTES,
  SANDBOX_CONTRACT_VERSION,
  SandboxRuntimeError,
} from "../apps/server/dist/sandbox-runtime.js";
import { SandboxScheduler } from "../apps/server/dist/sandbox-scheduler.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { ToolRuns } from "../apps/server/dist/tool-runs.js";
import { builtInWebToolExecutionFlow } from "../apps/server/dist/web-tool-execution-flow.js";
import { formatToolCallStageLabel } from "../apps/web/dist/conversation-ui.js";

function makeTempEnv(t, prefix = "stardust-s3-2-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    dir,
    defer: fn => cleanups.push(fn),
  };
}

async function waitUntil(predicate, timeoutMs = 8000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(stepMs);
  }
  throw new Error("Timed out waiting for condition");
}

/**
 * Stateful cross-platform SandboxRuntime test double with per-sandbox persistent virtual filesystem
 * (`/home/agent`, `/output`) and volatile `/tmp` cleared on hibernate/stop, faithfully modeling PodmanRuntime semantics
 * on non-Linux dev machines while tracking every RPC, signal abort, and allowDegradedForAdminVerify flag.
 */
function createStatefulSandboxRuntime(opts = {}) {
  let currentStatus = opts.status ?? "available";
  let freeDiskBytes = opts.filesystemAvailableBytes ?? 10 * 1024 ** 3;
  let inspectError = null;
  let executeHook = opts.executeHook ?? null;
  const containers = new Map();
  const rpcCalls = [];
  let nextPid = 5000;

  for (const [id, init] of opts.initialContainers ?? []) {
    containers.set(id, {
      id,
      displayName: init.displayName ?? null,
      starcoreId: init.starcoreId ?? null,
      state: init.state ?? "running",
      pid: init.state === "running" || init.state === "frozen" ? nextPid++ : null,
      files: new Map(Object.entries(init.files ?? {})),
      createdAt: "2026-12-14T00:00:00.000Z",
      startedAt: init.state === "running" || init.state === "frozen" ? "2026-12-14T00:00:01.000Z" : null,
      finishedAt: null,
    });
  }

  function makeCaps() {
    return {
      status: currentStatus,
      checkedAt: "2026-12-14T00:00:00.000Z",
      probeMode: opts.probeMode ?? "verified",
      executionMode: "worker_bridge",
      platform: opts.platform ?? "linux",
      arch: "x64",
      podmanInstalled: opts.podmanInstalled ?? true,
      podmanBinary: "/usr/bin/podman",
      podmanVersion: "5.4.0",
      ociRuntime: "crun",
      rootless: true,
      userNamespace: true,
      subuidConfigured: true,
      subgidConfigured: true,
      newuidmapAvailable: true,
      capabilityBoundingSetOk: true,
      cgroupVersion: "v2",
      cgroupControllers: ["cpu", "memory", "pids"],
      cpuLimitAvailable: true,
      memoryLimitAvailable: true,
      pidsLimitAvailable: true,
      freezeResumeAvailable: true,
      persistenceAvailable: true,
      readonlyMountAvailable: true,
      networkIsolationAvailable: true,
      diskHardQuotaAvailable: false,
      diskHardQuotaDetail: "dedicated_runtime_volume",
      diskProtection: {
        dedicatedVolumeMounted: true,
        volumeBackingType: "preallocated_loopback",
        volumeProtectionVerified: true,
        runtimeTotalLimitBytes: 20 * 1024 ** 3,
        perSandboxHardQuotaAvailable: false,
        directoryUsageBytes: 512 * 1024 ** 2,
        filesystemFreeBytes: freeDiskBytes,
        filesystemAvailableBytes: freeDiskBytes,
        effectiveProtectionLevel: "dedicated_runtime_volume",
        detail: "ok",
      },
      workerBridge: {
        configured: true,
        connected: currentStatus !== "unavailable",
        socketPath: "/run/stardust-sandbox/worker.sock",
        protocolVersion: "s1.1.v1",
        workerPid: 2345,
        workerSha: "0945dae",
        coreSha: "0945dae",
        versionMatched: true,
        socketActivation: true,
      },
      baseImageName: DEFAULT_SANDBOX_BASE_IMAGE,
      baseImagePresent: true,
      baseImageId: "sha256:base",
      baseImageSizeBytes: 200 * 1024 ** 2,
      runtimeUser: {
        uid: 998,
        gid: 998,
        username: "stardust-sandbox",
        homeDir: "/var/lib/stardust-sandbox",
        xdgRuntimeDir: "/run/user/998",
      },
      storageDriver: "overlay",
      graphRoot: "/var/lib/stardust-sandbox/graphroot",
      runRoot: "/run/user/998/containers",
      filesystemFreeBytes: freeDiskBytes,
      filesystemAvailableBytes: freeDiskBytes,
      systemdCompatibility: {
        coreServiceDetected: true,
        capabilityBoundingSetRestricted: true,
        cgroupDelegated: true,
        summary: "ok",
      },
      warnings: [],
      failureReasons:
        currentStatus === "unavailable"
          ? [{ code: "WORKER_UNREACHABLE", message: "Socket /run/stardust-sandbox/worker.sock failed" }]
          : [],
    };
  }

  function assertAdmitted(allowDegraded) {
    if (currentStatus === "unavailable") {
      throw new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        "Worker socket /run/stardust-sandbox/worker.sock unreachable with token 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      );
    }
    if (currentStatus === "degraded" && !allowDegraded) {
      throw new SandboxRuntimeError("SANDBOX_CAPABILITY_DEGRADED", 503, "Runtime degraded");
    }
  }

  function toStateSnapshot(c) {
    return {
      id: c.id,
      containerName: `stardust-sbx-${c.id}`,
      containerId: `cid-${c.id}`,
      installationId: "inst-s3-2",
      contractVersion: SANDBOX_CONTRACT_VERSION,
      displayName: c.displayName,
      starcoreId: c.starcoreId,
      image: DEFAULT_SANDBOX_BASE_IMAGE,
      rootfsPreservationMode: "base_image",
      state: c.state,
      createdAt: c.createdAt,
      startedAt: c.startedAt,
      finishedAt: c.finishedAt,
      networkMode: "none",
      resources: {
        cpus: DEFAULT_SANDBOX_CPUS,
        memoryBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
        memorySwapBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
        pidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
        shmBytes: DEFAULT_SANDBOX_SHM_BYTES,
      },
      mountStatus: {
        appliedFingerprint: "none",
        currentFingerprint: "none",
        mounts: [],
        reconfigurationRequired: false,
      },
      adminInterventionRequired: false,
      adminInterventionReason: null,
      pid: c.state === "running" || c.state === "frozen" ? c.pid : null,
      running: c.state === "running",
      paused: c.state === "frozen",
      oomKilled: false,
      exitCode: c.state === "stopped" ? 0 : null,
      memoryUsageBytes: c.state === "running" || c.state === "frozen" ? 24 * 1024 ** 2 : 0,
      effectiveCgroupLimits: {
        cpuQuotaUs: 100_000,
        cpuPeriodUs: 100_000,
        memoryMaxBytes: DEFAULT_SANDBOX_MEMORY_BYTES,
        pidsMax: DEFAULT_SANDBOX_PIDS_LIMIT,
      },
      diskUsage: {
        imageBytes: 200 * 1024 ** 2,
        writableLayerBytes: 4096,
        homeVolumeBytes: 8192,
        outputVolumeBytes: 1024,
        runtimeDataRootBytes: 210 * 1024 ** 2,
        filesystemFreeBytes: freeDiskBytes,
        filesystemAvailableBytes: freeDiskBytes,
      },
      errorDiagnostic: null,
    };
  }

  return {
    containers,
    rpcCalls,
    setStatus(next) {
      currentStatus = next;
    },
    setFreeDiskBytes(bytes) {
      freeDiskBytes = bytes;
    },
    setInspectError(err) {
      inspectError = err;
    },
    setExecuteHook(fn) {
      executeHook = fn;
    },
    getCachedCapabilities() {
      return makeCaps();
    },
    async probe() {
      rpcCalls.push({ op: "probe" });
      return makeCaps();
    },
    async list() {
      rpcCalls.push({ op: "list" });
      if (currentStatus === "unavailable") {
        throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Worker unreachable");
      }
      return [...containers.values()].map(toStateSnapshot);
    },
    async inspect(id) {
      rpcCalls.push({ op: "inspect", id });
      if (inspectError) throw inspectError;
      if (currentStatus === "unavailable") {
        throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Worker unreachable");
      }
      const c = containers.get(id);
      if (!c) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `Not found: ${id}`);
      return toStateSnapshot(c);
    },
    async create(req) {
      req.signal?.throwIfAborted();
      rpcCalls.push({
        op: "create",
        id: req.id,
        allowDegraded: Boolean(req.allowDegradedForAdminVerify),
        networkMode: req.networkMode ?? "none",
      });
      assertAdmitted(Boolean(req.allowDegradedForAdminVerify));
      if (containers.has(req.id)) {
        throw new SandboxRuntimeError("SANDBOX_ALREADY_EXISTS", 409, "Already exists");
      }
      const c = {
        id: req.id,
        displayName: req.displayName ?? null,
        starcoreId: req.starcoreId ?? null,
        state: "created",
        pid: null,
        files: new Map(),
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      };
      containers.set(req.id, c);
      return toStateSnapshot(c);
    },
    async start(id, callOpts = {}) {
      callOpts.signal?.throwIfAborted();
      rpcCalls.push({ op: "start", id, allowDegraded: Boolean(callOpts.allowDegradedForAdminVerify) });
      assertAdmitted(Boolean(callOpts.allowDegradedForAdminVerify));
      const c = containers.get(id);
      if (!c) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "Not found");
      c.state = "running";
      c.pid = nextPid++;
      c.startedAt = new Date().toISOString();
    },
    async freeze(id) {
      rpcCalls.push({ op: "freeze", id });
      const c = containers.get(id);
      if (!c) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "Not found");
      c.state = "frozen";
    },
    async resume(id, callOpts = {}) {
      callOpts.signal?.throwIfAborted();
      rpcCalls.push({ op: "resume", id, allowDegraded: Boolean(callOpts.allowDegradedForAdminVerify) });
      assertAdmitted(Boolean(callOpts.allowDegradedForAdminVerify));
      const c = containers.get(id);
      if (!c) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "Not found");
      c.state = "running";
    },
    async stop(id) {
      rpcCalls.push({ op: "stop", id });
      const c = containers.get(id);
      if (!c) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "Not found");
      c.state = "stopped";
      c.pid = null;
      c.finishedAt = new Date().toISOString();
    },
    async destroy(id, callOpts = {}) {
      callOpts.signal?.throwIfAborted();
      rpcCalls.push({ op: "destroy", id });
      if (!containers.has(id)) {
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "Not found");
      }
      containers.delete(id);
    },
    async execute(id, req) {
      rpcCalls.push({
        op: "execute",
        id,
        shellCommand: req.shellCommand,
        argv: req.argv,
        cwd: req.cwd,
        allowDegraded: Boolean(req.allowDegradedForAdminVerify),
      });
      assertAdmitted(Boolean(req.allowDegradedForAdminVerify));
      const c = containers.get(id);
      if (!c || c.state !== "running") {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, "Not running");
      }

      if (executeHook) {
        const custom = await executeHook(c, req);
        if (custom !== undefined) return custom;
      }

      const startedAt = new Date().toISOString();
      const cmdStr = req.shellCommand ?? (req.argv ?? []).join(" ");

      // Simulated virtual commands inside isolated container (network=none, /home/agent & /output persistent)
      let stdout = "";
      let stderr = "";
      let exitCode = 0;

      const writeMatch = /^WRITE_FILE:([^:]+):([\s\S]*)$/.exec(cmdStr);
      if (writeMatch) {
        c.files.set(writeMatch[1], writeMatch[2]);
        stdout = `wrote ${writeMatch[1]}\n`;
      } else if (cmdStr.startsWith("READ_FILE:")) {
        const target = cmdStr.slice("READ_FILE:".length).trim();
        if (c.files.has(target)) {
          stdout = c.files.get(target);
        } else {
          stderr = `FileNotFoundError: ${target}\n`;
          exitCode = 1;
        }
      } else if (
        Array.isArray(req.argv) &&
        req.argv[0] === "python3" &&
        typeof req.argv[1] === "string" &&
        !req.argv[1].startsWith("-")
      ) {
        const pyFile = req.argv[1];
        if (!c.files.has(pyFile)) {
          stderr = `python3: can't open file '${pyFile}': [Errno 2] No such file or directory\n`;
          exitCode = 2;
        } else {
          const src = c.files.get(pyFile);
          if (src.includes("raise ValueError")) {
            stderr = "Traceback (most recent call last):\nValueError: simulated bug\n";
            exitCode = 1;
          } else {
            const printMatch = /print\((['"])([\s\S]*?)\1\)/.exec(src);
            stdout = `${printMatch ? printMatch[2] : "Hello, Stardust World!"}\n`;
          }
        }
      } else if (cmdStr.includes("curl ") || cmdStr.includes("wget ") || cmdStr.includes("pip install requests")) {
        stderr = "NetworkError: Temporary failure in name resolution (--network=none)\n";
        exitCode = 1;
      } else if (cmdStr.startsWith("BIG_OUTPUT:")) {
        const count = Number(cmdStr.slice("BIG_OUTPUT:".length)) || 4096;
        stdout = "A".repeat(count);
      } else if (cmdStr.startsWith("EXIT_CODE:")) {
        exitCode = Number(cmdStr.slice("EXIT_CODE:".length)) || 1;
        stderr = `exited with ${exitCode}\n`;
      } else if (cmdStr === "ECHO_STDIN") {
        stdout = `stdin=${typeof req.stdin === "string" ? req.stdin : ""}|cwd=${req.cwd ?? "/home/agent"}\n`;
      } else {
        stdout = `ok:${cmdStr}\n`;
      }

      const maxBytes = req.maxOutputBytes ?? 16_384;
      const outTrunc = Buffer.byteLength(stdout, "utf8") > maxBytes;
      const errTrunc = Buffer.byteLength(stderr, "utf8") > maxBytes;
      const clippedOut = outTrunc ? stdout.slice(0, maxBytes) : stdout;
      const clippedErr = errTrunc ? stderr.slice(0, maxBytes) : stderr;

      return {
        sandboxId: id,
        execId: `exec-${randomUUID()}`,
        exitCode,
        stdout: clippedOut,
        stderr: clippedErr,
        stdoutBytes: Buffer.byteLength(clippedOut, "utf8"),
        stderrBytes: Buffer.byteLength(clippedErr, "utf8"),
        stdoutTruncated: outTrunc,
        stderrTruncated: errTrunc,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: 5,
        timedOut: false,
        cancelled: false,
        processConverged: true,
        convergenceAction: "none",
      };
    },
    async convergeRevokedMounts() {
      return { checkedCount: 0, isolatedCount: 0, failedCount: 0, items: [] };
    },
  };
}

test("1. General Tool approval contract: required default, automatic policy, anti-spoofing, untrusted/manifest-only rejection, execution flow & QQ regression", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-2-approval-");
  const logEntries = [];
  const logs = new LogService(300, () => {});
  logs.subscribe(entry => logEntries.push(entry));

  // (a) Legacy Tool omitting approvalPolicy defaults to "required"
  const legacyPkg = {
    manifest: {
      id: "legacy-manual",
      name: "Legacy Manual Tool",
      version: "1.0.0",
      description: "legacy",
      fields: [],
      capabilities: {
        tools: [
          {
            name: "legacy_action",
            description: "legacy",
            defaultEnabled: true,
            parameters: { type: "object", additionalProperties: false, properties: {} },
          },
        ],
      },
    },
    bindings: {
      tools: [
        {
          name: "legacy_action",
          validate: v => (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0 ? {} : null),
          prepare: () => ({
            approval: { operation: "旧版受控操作", targetDescription: "测试目标", risk: "需人工确认" },
          }),
          execute: async () => ({ status: "completed", message: "legacy ok" }),
        },
      ],
    },
  };

  // (b) Manifest-only automatic claim (binding omits approvalPolicy) -> MUST fail closed!
  const manifestSpoofPkg = {
    manifest: {
      id: "manifest-spoof",
      name: "Manifest Spoof",
      version: "1.0.0",
      description: "spoof",
      fields: [],
      capabilities: {
        tools: [
          {
            name: "spoof_auto_manifest",
            description: "spoof",
            defaultEnabled: true,
            approvalPolicy: "automatic",
            parameters: { type: "object", additionalProperties: false, properties: {} },
          },
        ],
      },
    },
    bindings: {
      tools: [
        {
          name: "spoof_auto_manifest",
          validate: () => ({}),
          prepare: () => ({ automatic: { operation: "spoof" } }),
          execute: async () => ({ status: "completed" }),
        },
      ],
    },
  };

  // (c) Unbundled / non-distribution package attempting to bind automatic -> MUST fail closed!
  const unbundledAutoPkg = {
    manifest: {
      id: "unbundled-auto",
      name: "Unbundled Auto",
      version: "1.0.0",
      description: "unbundled",
      fields: [],
      capabilities: {
        tools: [
          {
            name: "unbundled_auto_tool",
            description: "unbundled",
            defaultEnabled: true,
            approvalPolicy: "automatic",
            parameters: { type: "object", additionalProperties: false, properties: {} },
          },
        ],
      },
    },
    bindings: {
      tools: [
        {
          name: "unbundled_auto_tool",
          approvalPolicy: "automatic",
          validate: () => ({}),
          prepare: () => ({ automatic: { operation: "unbundled" } }),
          execute: async () => ({ status: "completed" }),
        },
      ],
    },
  };

  // (d) Unknown illegal policy value -> MUST fail closed!
  const invalidPolicyPkg = {
    manifest: {
      id: "invalid-policy",
      name: "Invalid Policy",
      version: "1.0.0",
      description: "invalid",
      fields: [],
      capabilities: {
        tools: [
          {
            name: "invalid_policy_tool",
            description: "invalid",
            defaultEnabled: true,
            parameters: { type: "object", additionalProperties: false, properties: {} },
          },
        ],
      },
    },
    bindings: {
      tools: [
        {
          name: "invalid_policy_tool",
          approvalPolicy: "bypass_all",
          validate: () => ({}),
          prepare: () => ({ automatic: { operation: "invalid" } }),
          execute: async () => ({ status: "completed" }),
        },
      ],
    },
  };

  const manager = new ExtensionManager(
    root,
    { chat: async () => "ok" },
    [...bundledExtensions, legacyPkg, manifestSpoofPkg, unbundledAutoPkg, invalidPolicyPkg],
    logs,
    [],
    [],
    {
      bundledIds: [...bundledExtensions.map(e => e.manifest.id), "legacy-manual", "manifest-spoof", "invalid-policy"],
    },
  );
  defer(() => manager.shutdown());

  for (const id of ["sandbox", "legacy-manual", "manifest-spoof", "unbundled-auto", "invalid-policy"]) {
    await manager.install(id);
    await manager.enable(id);
  }

  // Verify untrusted/mismatched/unbundled-automatic packages fail closed
  const spoofView = manager.list().find(v => v.id === "manifest-spoof").tools[0];
  assert.equal(spoofView.trusted, false);
  assert.equal(spoofView.available, false);
  assert.equal(spoofView.approvalPolicy, "required");
  assert.deepEqual(manager.prepareTool("spoof_auto_manifest", {}), { error: "INVALID_APPROVAL_POLICY" });

  const unbundledView = manager.list().find(v => v.id === "unbundled-auto").tools[0];
  assert.equal(unbundledView.trusted, false);
  assert.equal(unbundledView.available, false);
  assert.equal(unbundledView.approvalPolicy, "required");
  assert.deepEqual(manager.prepareTool("unbundled_auto_tool", {}), { error: "APPROVAL_POLICY_FORBIDDEN" });

  const invalidView = manager.list().find(v => v.id === "invalid-policy").tools[0];
  assert.equal(invalidView.trusted, false);
  assert.equal(invalidView.available, false);
  assert.deepEqual(manager.prepareTool("invalid_policy_tool", {}), { error: "INVALID_APPROVAL_POLICY" });

  // Model input attempting to spoof approvalPolicy on a required tool is rejected / never auto-executes
  assert.deepEqual(
    manager.prepareTool("legacy_action", { approvalPolicy: "automatic", autoApprove: true }),
    { error: "INVALID_ARGUMENTS" },
  );

  // Legacy required tool still enters "waiting" and requires human decision
  let legacyTurn = 0;
  const legacyRuns = new ToolRuns(
    {
      async chatWithTools(messages) {
        legacyTurn++;
        if (messages.at(-1)?.role === "tool") return { content: "legacy done", toolCalls: [] };
        return { content: "", toolCalls: [{ id: "leg_1", name: "legacy_action", arguments: "{}" }] };
      },
    },
    manager,
    logs,
  );
  const legRunId = legacyRuns.start("owner-1", "run legacy");
  await waitUntil(() => legacyRuns.get("owner-1", legRunId).status === "waiting");
  assert.equal(legacyRuns.approvalView("owner-1", legRunId)?.name, "legacy_action");
  legacyRuns.decide("owner-1", legRunId, "leg_1", true);
  await waitUntil(() => legacyRuns.get("owner-1", legRunId).status === "done");

  // Automatic Sandbox tool runs through Web Tool Execution Flow without pausing in "waiting" and NEVER logs approval="approved"
  logEntries.length = 0;
  const autoFlow = builtInWebToolExecutionFlow();
  const autoRuns = new ToolRuns(
    {
      async chatWithTools(messages) {
        if (messages.at(-1)?.role === "tool") {
          return { content: `auto:${JSON.parse(messages.at(-1).content).status}`, toolCalls: [] };
        }
        return { content: "", toolCalls: [{ id: "auto_1", name: SANDBOX_STATUS_TOOL_NAME, arguments: "{}" }] };
      },
    },
    manager,
    logs,
  );
  const autoRunId = autoRuns.start("owner-1", "auto status", undefined, {
    searchHistory: () => [],
    activity: () => {},
    executionFlow: autoFlow,
  });
  const autoDone = await waitUntil(() => {
    const r = autoRuns.get("owner-1", autoRunId);
    return r.status === "done" ? r : null;
  });
  assert.equal(autoDone.reply, "auto:completed");
  assert.equal(autoDone.calls[0].approvalPolicy, "automatic");
  assert.equal(autoDone.calls[0].approvalStatus, "automatic");
  assert.equal(
    logEntries.some(e => e.source === "tools" && e.details?.approval === "approved"),
    false,
    "Automatic execution must NEVER forge an approval='approved' audit log",
  );
  assert.equal(
    logEntries.some(e => e.source === "tools" && e.details?.approval === "automatic"),
    true,
  );

  // Core / Tool disable + revocation non-revival: disabling a Tool or revoking Core permission blocks execution, and re-enabling never revives a revoked lease!
  const snapBeforeDisable = manager.requestCapabilities({ channel: "web" });
  assert.equal(snapBeforeDisable.isEligible("tool:sandbox:sandbox_status"), true);
  await manager.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, false);
  assert.equal(snapBeforeDisable.isEligible("tool:sandbox:sandbox_status"), false);
  const disabledExec = await manager.executeTool(
    SANDBOX_STATUS_TOOL_NAME,
    {},
    new AbortController().signal,
    { isCapabilityAuthorized: id => snapBeforeDisable.isEligible(id) },
  );
  assert.equal(disabledExec.status, "unavailable");
  assert.equal(disabledExec.code, "TOOL_DISABLED");

  await manager.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, true);
  assert.equal(
    snapBeforeDisable.isEligible("tool:sandbox:sandbox_status"),
    false,
    "Re-enabling a Tool must NEVER revive an already-revoked capability lease snapshot",
  );
  const staleLeaseExec = await manager.executeTool(
    SANDBOX_STATUS_TOOL_NAME,
    {},
    new AbortController().signal,
    { isCapabilityAuthorized: id => snapBeforeDisable.isEligible(id) },
  );
  assert.equal(staleLeaseExec.status, "unavailable");
  assert.equal(staleLeaseExec.code, "TOOL_DISABLED");

  // Breaking the Web Tool Execution Flow graph blocks automatic execution identically to manual execution!
  const brokenFlow = structuredClone(autoFlow);
  brokenFlow.graphs.find(g => g.id === "tool").edges.pop();
  const brokenRunId = autoRuns.start("owner-1", "broken flow", undefined, {
    searchHistory: () => [],
    activity: () => {},
    executionFlow: brokenFlow,
  });
  const brokenDone = await waitUntil(() => {
    const r = autoRuns.get("owner-1", brokenRunId);
    return r.status === "done" ? r : null;
  });
  assert.equal(brokenDone.calls[0].result.code, "TOOL_EXECUTION_FLOW_INVALID");

  // QQ adapter policy (`allowAutomaticTool: () => false`) blocks automatic execution if ever forced
  const qqBlockedId = autoRuns.start("qq:owner", "qq blocked", undefined, {
    searchHistory: () => [],
    activity: () => {},
    allowAutomaticTool: () => false,
  });
  const qqBlockedDone = await waitUntil(() => {
    const r = autoRuns.get("qq:owner", qqBlockedId);
    return r.status === "done" ? r : null;
  });
  assert.equal(qqBlockedDone.calls[0].result.code, "APPROVAL_POLICY_FORBIDDEN");
  legacyRuns.shutdown();
  autoRuns.shutdown();
});

test("2. Sandbox 4-part ownership model, anti-spoofing, legacy/admin isolation, and QQ/Lifecycle exclusion", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-2-ownership-");
  const logs = new LogService(200, () => {});
  const db = new DatabaseSync(join(root, "ownership.sqlite"));
  const rt = createStatefulSandboxRuntime({
    initialContainers: [
      ["sbx-legacy-s2001", { state: "running", starcoreId: null, displayName: "legacy-s2" }],
      ["sbx-qqbot-owned1", { state: "frozen", starcoreId: "qq-bot", displayName: "qq-sandbox" }],
      ["sbx-admin-verify", { state: "stopped", starcoreId: null, displayName: "admin-selfcheck" }],
    ],
  });
  const scheduler = new SandboxScheduler({ db, runtime: rt });
  await scheduler.initialize();

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, logs);
  await manager.install("sandbox");
  await manager.enable("sandbox");

  const svc = createSandboxAgentService({
    sandboxRuntime: rt,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () => true,
  });
  manager.setSandboxServiceBackend(svc);

  defer(async () => {
    scheduler.shutdownSync();
    await manager.shutdown();
    db.close();
  });

  // 2.1 Pre-existing legacy, admin, and other-Starcore sandboxes are NEVER enumerated by sandbox_list
  const initialList = await manager.executeTool(
    SANDBOX_LIST_TOOL_NAME,
    {},
    new AbortController().signal,
    {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "conv-a" },
      requestId: "req-list-0",
    },
  );
  assert.equal(initialList.status, "completed");
  assert.equal(initialList.data.total, 0);
  assert.deepEqual(initialList.data.items, []);

  // 2.2 Unowned / legacy / forged sandbox references cannot be inspected, executed, or destroyed
  for (const forbiddenId of ["sbx-legacy-s2001", "sbx-qqbot-owned1", "sbx-admin-verify", "sbx-forged000001"]) {
    const ins = await manager.executeTool(
      SANDBOX_INSPECT_TOOL_NAME,
      { sandboxId: forbiddenId },
      new AbortController().signal,
    );
    assert.equal(ins.status, "failed");
    assert.equal(ins.code, "SANDBOX_OWNERSHIP_MISMATCH");

    const exe = await manager.executeTool(
      SANDBOX_EXECUTE_TOOL_NAME,
      { sandboxId: forbiddenId, command: "id" },
      new AbortController().signal,
    );
    assert.equal(exe.status, "failed");
    assert.equal(exe.code, "SANDBOX_OWNERSHIP_MISMATCH");

    const des = await manager.executeTool(
      SANDBOX_DESTROY_TOOL_NAME,
      { sandboxId: forbiddenId },
      new AbortController().signal,
    );
    assert.equal(des.status, "failed");
    assert.equal(des.code, "SANDBOX_OWNERSHIP_MISMATCH");
  }
  assert.equal(rt.containers.has("sbx-legacy-s2001"), true);
  assert.equal(rt.containers.has("sbx-qqbot-owned1"), true);
  assert.equal(rt.containers.has("sbx-admin-verify"), true);

  // 2.3 Forged input fields attempting to specify owner/image/mounts/network/privileges/force are strictly rejected
  for (const [toolName, badArgs] of [
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", image: "alpine:latest" }],
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", networkMode: "host" }],
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", mounts: ["/etc:/mnt/etc"] }],
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", privileged: true }],
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", ownerId: "other", starcoreId: "qq-bot" }],
    [SANDBOX_CREATE_TOOL_NAME, { displayName: "x", resources: { memoryBytes: 9999999999 } }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: "sbx-valid001", command: "id", argv: ["id"] }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: "sbx-valid001" }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: "sbx-valid001", command: "id", cwd: "/home/agent/../etc" }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: "sbx-valid001", command: "id", cwd: "relative/path" }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: "sbx-valid001", command: "id", allowDegradedForAdminVerify: true }],
    [SANDBOX_DESTROY_TOOL_NAME, { sandboxId: "sbx-valid001", force: true }],
  ]) {
    assert.deepEqual(manager.prepareTool(toolName, badArgs), { error: "INVALID_ARGUMENTS" });
  }

  // Release the running slot held by the legacy S2 container before testing Agent sandbox execution under maxConcurrentRunning=1
  await scheduler.freezeSandbox("sbx-legacy-s2001");

  // 2.4 Core-generated sandbox records all 4 distinct ownership dimensions and supports cross-conversation Web reuse
  const created = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "py-calc", purpose: "跨会话数据分析计算" },
    new AbortController().signal,
    {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "conv-1" },
      requestId: "req-create-1",
    },
  );
  assert.equal(created.status, "completed");
  const sbxId = created.data.sandboxId;
  assert.match(sbxId, /^sbx-[a-f0-9]{20}$/);

  const ownershipRow = scheduler.store.getAgentOwnership(sbxId);
  assert.equal(ownershipRow.ownerAgentId, "stardust-main");
  assert.equal(ownershipRow.providerStarcoreId, "sandbox");
  assert.equal(ownershipRow.storageStarcoreId, null);
  assert.equal(ownershipRow.createdByChannel, "web");
  assert.equal(ownershipRow.createdByConversationId, "conv-1");
  assert.equal(ownershipRow.createdByRequestId, "req-create-1");
  assert.equal(ownershipRow.displayName, "py-calc");
  assert.equal(ownershipRow.purpose, "跨会话数据分析计算");

  // Reuse from a DIFFERENT Web conversation (`conv-2`) succeeds
  const reused = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbxId, command: "ECHO_STDIN", stdin: "hello-conv-2", cwd: "/tmp" },
    new AbortController().signal,
    {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "conv-2" },
      requestId: "req-exec-conv2",
    },
  );
  assert.equal(reused.status, "completed");
  assert.equal(reused.data.stdout, "stdin=hello-conv-2|cwd=/tmp\n");

  // 2.5 QQ, Lifecycle, and foreign Agent callers are strictly excluded from BOTH capability snapshots AND Broker execution
  const qqSnap = manager.requestCapabilities({ channel: "qq" });
  const lfSnap = manager.requestCapabilities({ channel: "lifecycle" });
  for (const name of ALL_SANDBOX_TOOL_NAMES) {
    assert.equal(qqSnap.visible.some(c => c.toolName === name), false);
    assert.equal(lfSnap.visible.some(c => c.toolName === name), false);
  }
  assert.equal(qqSnap.visible.some(c => c.id === `skill:${SANDBOX_USAGE_SKILL_ID}`), false);
  assert.equal(lfSnap.visible.some(c => c.id === `skill:${SANDBOX_USAGE_SKILL_ID}`), false);

  for (const unauthorizedMeta of [
    {
      agentId: "stardust-main",
      source: { starcoreId: "qq-bot", channelId: "qq-bot", conversationId: "qq-conv" },
    },
    {
      agentId: "stardust-lifecycle",
      source: { kind: "lifecycle", starcoreId: "sandbox", definitionId: "d", taskId: "t", runId: "r" },
    },
    {
      agentId: "other-subagent",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "conv-2" },
    },
  ]) {
    const blocked = await manager.executeTool(
      SANDBOX_EXECUTE_TOOL_NAME,
      { sandboxId: sbxId, command: "id" },
      new AbortController().signal,
      unauthorizedMeta,
    );
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.code, "SANDBOX_CALLER_UNAUTHORIZED");
  }
});

test("3. Six Sandbox Tools lifecycle: freeze/hibernate persistence, non-zero exit self-heal, output truncation, FIFO stage reporting, destroy guards & bounded quotas", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-2-lifecycle-");
  const logs = new LogService(200, () => {});
  const db = new DatabaseSync(join(root, "lifecycle.sqlite"));
  const rt = createStatefulSandboxRuntime();
  const scheduler = new SandboxScheduler({ db, runtime: rt });
  await scheduler.initialize();

  const storage = new StorageService({ durableRuntimeRoot: root, logs });
  await storage.initialize();

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, logs);
  await manager.install("sandbox");
  await manager.enable("sandbox");

  let nowMs = 1_700_000_000_000;
  const svc = createSandboxAgentService({
    sandboxRuntime: rt,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () =>
      manager.list().some(i => i.id === "sandbox" && i.installed && i.enabled && i.loaded),
    clock: () => nowMs,
    limits: {
      maxOwnedSandboxes: 2,
      maxCreatesPerWindow: 3,
      createWindowMs: 60_000,
      minFreeDiskBytes: 256 * 1024 ** 2,
    },
  });
  manager.setSandboxServiceBackend(svc);

  defer(async () => {
    scheduler.shutdownSync();
    await manager.shutdown();
    db.close();
  });

  // 3.1 sandbox_status distinguishes executionInterfaceOpen vs requestExecutionAuthorized when sandbox_execute is disabled
  const deniedExecStatus = await manager.executeTool(
    SANDBOX_STATUS_TOOL_NAME,
    {},
    new AbortController().signal,
    {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "c1" },
      isCapabilityAuthorized: capId => capId !== "tool:sandbox:sandbox_execute",
    },
  );
  assert.equal(deniedExecStatus.data.state, "ready");
  assert.equal(deniedExecStatus.data.executionInterfaceOpen, true);
  assert.equal(deniedExecStatus.data.requestExecutionAuthorized, false);
  assert.equal(deniedExecStatus.data.commandExecAvailable, false);
  assert.equal(deniedExecStatus.data.commandExecReasonCode, "EXECUTION_PERMISSION_DENIED");

  // 3.2 Degraded Runtime fails closed without ever passing allowDegradedForAdminVerify
  rt.setStatus("degraded");
  const degradedStatus = await manager.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
  assert.equal(degradedStatus.data.state, "unavailable");
  assert.equal(degradedStatus.data.reasonCode, "RUNTIME_CAPABILITY_DEGRADED");
  assert.equal(degradedStatus.data.commandExecAvailable, false);
  const degradedCreate = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "blocked" },
    new AbortController().signal,
  );
  assert.equal(degradedCreate.status, "failed");
  assert.equal(degradedCreate.code, "RUNTIME_CAPABILITY_DEGRADED");
  rt.setStatus("available");

  // 3.3 Create sandbox -> write persistent files -> non-zero exit code -> output truncation -> network isolation
  const created1 = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "worker-1", purpose: "Python file test" },
    new AbortController().signal,
  );
  assert.equal(created1.status, "completed");
  const sbx1 = created1.data.sandboxId;
  assert.equal(
    rt.rpcCalls.every(c => !("allowDegraded" in c) || c.allowDegraded === false),
    true,
    "allowDegradedForAdminVerify must always remain false",
  );

  // Write files to /home/agent and /output
  assert.equal(
    (
      await manager.executeTool(
        SANDBOX_EXECUTE_TOOL_NAME,
        { sandboxId: sbx1, command: "WRITE_FILE:/home/agent/app.py:print('v1')" },
        new AbortController().signal,
      )
    ).status,
    "completed",
  );
  assert.equal(
    (
      await manager.executeTool(
        SANDBOX_EXECUTE_TOOL_NAME,
        { sandboxId: sbx1, command: "WRITE_FILE:/output/result.txt:persisted-data" },
        new AbortController().signal,
      )
    ).status,
    "completed",
  );

  // Non-zero exit code returns status="completed" + code="EXEC_NON_ZERO_EXIT" so model can analyze and self-heal
  const nonZero = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, command: "EXIT_CODE:2" },
    new AbortController().signal,
  );
  assert.equal(nonZero.status, "completed");
  assert.equal(nonZero.code, "EXEC_NON_ZERO_EXIT");
  assert.equal(nonZero.data.executionStatus, "non_zero_exit");
  assert.equal(nonZero.data.exitCode, 2);

  // Default network=none blocks external downloads
  const netBlocked = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, command: "curl https://example.com" },
    new AbortController().signal,
  );
  assert.equal(netBlocked.status, "completed");
  assert.equal(netBlocked.data.exitCode, 1);
  assert.match(netBlocked.data.stderr, /--network=none/);

  // Output byte truncation
  const truncated = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, command: "BIG_OUTPUT:5000", maxOutputBytes: 1024 },
    new AbortController().signal,
  );
  assert.equal(truncated.status, "completed");
  assert.equal(truncated.data.stdoutTruncated, true);
  assert.equal(truncated.data.stdoutBytes, 1024);

  // 3.4 Freeze -> sandbox_inspect does NOT wake container & distinguishes live vs cached observation -> sandbox_execute auto-resumes!
  await scheduler.freezeSandbox(sbx1);
  const rpcCountBeforeInspect = rt.rpcCalls.filter(c => c.op === "resume" || c.op === "start").length;
  const liveInspect = await manager.executeTool(
    SANDBOX_INSPECT_TOOL_NAME,
    { sandboxId: sbx1 },
    new AbortController().signal,
  );
  assert.equal(liveInspect.status, "completed");
  assert.equal(liveInspect.data.schedulingState, "frozen");
  assert.equal(liveInspect.data.observationSource, "live");
  assert.equal(liveInspect.data.reusable, true);
  assert.equal(
    rt.rpcCalls.filter(c => c.op === "resume" || c.op === "start").length,
    rpcCountBeforeInspect,
    "sandbox_inspect must never wake a frozen sandbox",
  );

  // Transient inspect failure falls back to "cached" observation without failing or waking
  rt.setInspectError(new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Transient timeout"));
  const cachedInspect = await manager.executeTool(
    SANDBOX_INSPECT_TOOL_NAME,
    { sandboxId: sbx1 },
    new AbortController().signal,
  );
  assert.equal(cachedInspect.status, "completed");
  assert.equal(cachedInspect.data.observationSource, "cached");
  rt.setInspectError(null);

  // Execute on frozen sandbox -> Scheduler automatically resumes and runs command!
  const resumedExec = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, argv: ["python3", "/home/agent/app.py"] },
    new AbortController().signal,
  );
  assert.equal(resumedExec.status, "completed");
  assert.equal(resumedExec.data.stdout, "v1\n");

  // Hibernate -> Execute automatically restarts and preserves persistent files!
  await scheduler.hibernateSandbox(sbx1);
  assert.equal(scheduler.getInstance(sbx1).schedulingState, "hibernated");
  const restartedExec = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, command: "READ_FILE:/output/result.txt" },
    new AbortController().signal,
  );
  assert.equal(restartedExec.status, "completed");
  assert.equal(restartedExec.data.stdout, "persisted-data");
  await scheduler.freezeSandbox(sbx1);

  // 3.5 Bounded quotas: maxOwnedSandboxes=2 & low free disk guard never auto-delete existing sandboxes
  const created2 = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "worker-2" },
    new AbortController().signal,
  );
  assert.equal(created2.status, "completed");
  const sbx2 = created2.data.sandboxId;

  const overInstanceLimit = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "worker-3-over-limit" },
    new AbortController().signal,
  );
  assert.equal(overInstanceLimit.status, "failed");
  assert.equal(overInstanceLimit.code, "SANDBOX_INSTANCE_LIMIT_EXCEEDED");
  assert.equal(rt.containers.has(sbx1), true, "Existing sandbox 1 must never be auto-deleted on quota limit");
  assert.equal(rt.containers.has(sbx2), true, "Existing sandbox 2 must never be auto-deleted on quota limit");

  // Same-sandbox slot coalescing under maxConcurrentRunning=1: two concurrent commands on sbx1 share sbx1's single running slot
  const [coalescedA, coalescedB] = await Promise.all([
    manager.executeTool(SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: sbx1, command: "COALESCE_1" }, new AbortController().signal),
    manager.executeTool(SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: sbx1, command: "COALESCE_2" }, new AbortController().signal),
  ]);
  assert.equal(coalescedA.status, "completed");
  assert.equal(coalescedB.status, "completed");
  assert.equal(scheduler.getSchedulingSnapshot().slots.occupiedSlots, 1);

  // FIFO queueing + real stage notifications (`queued` -> `preparing` -> `executing`) when maxConcurrentRunning=1
  let releaseHold1;
  const hold1Started = new Promise(resolve => {
    rt.setExecuteHook(async (c, req) => {
      if (c.id === sbx1 && req.shellCommand === "HOLD_SLOT") {
        resolve();
        await new Promise(r => {
          releaseHold1 = r;
        });
      }
      return undefined;
    });
  });

  const inFlight1 = manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx1, command: "HOLD_SLOT" },
    new AbortController().signal,
  );
  await hold1Started;

  // Active execution lease blocks sandbox_destroy!
  const destroyWhileLeased = await manager.executeTool(
    SANDBOX_DESTROY_TOOL_NAME,
    { sandboxId: sbx1 },
    new AbortController().signal,
  );
  assert.equal(destroyWhileLeased.status, "failed");
  assert.equal(destroyWhileLeased.code, "SANDBOX_LEASE_ACTIVE");

  // Queue an execution on sbx2 while sbx1 holds the sole running slot
  const observedStages2 = [];
  const queued2 = manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbx2, command: "ok-after-queue" },
    new AbortController().signal,
    {
      reportStage: stage => observedStages2.push(stage),
    },
  );
  await waitUntil(() => observedStages2.includes("queued"));

  // Pending queued request on sbx2 blocks sandbox_destroy!
  const destroyWhileQueued = await manager.executeTool(
    SANDBOX_DESTROY_TOOL_NAME,
    { sandboxId: sbx2 },
    new AbortController().signal,
  );
  assert.equal(destroyWhileQueued.status, "failed");
  assert.equal(destroyWhileQueued.code, "SANDBOX_REQUEST_PENDING");

  releaseHold1();
  await inFlight1;
  // Freeze sbx1 immediately so its 1/1 running slot transfers to queued sbx2 without waiting 180s real wall clock
  await scheduler.freezeSandbox(sbx1);
  const res2 = await queued2;
  assert.equal(res2.status, "completed");
  assert.deepEqual(observedStages2, ["queued", "preparing", "executing"]);
  rt.setExecuteHook(null);

  // Destroy sbx2 -> confirms deletion, preserves sbx1 & Storage, and permanently invalidates old sbx2 reference!
  const destroyed2 = await manager.executeTool(
    SANDBOX_DESTROY_TOOL_NAME,
    { sandboxId: sbx2 },
    new AbortController().signal,
  );
  assert.equal(destroyed2.status, "completed");
  assert.equal(destroyed2.data.destroyed, true);
  assert.equal(rt.containers.has(sbx2), false);
  assert.equal(rt.containers.has(sbx1), true);

  for (const [toolName, args] of [
    [SANDBOX_INSPECT_TOOL_NAME, { sandboxId: sbx2 }],
    [SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: sbx2, command: "id" }],
    [SANDBOX_DESTROY_TOOL_NAME, { sandboxId: sbx2 }],
  ]) {
    const stale = await manager.executeTool(toolName, args, new AbortController().signal);
    assert.equal(stale.status, "failed");
    assert.equal(stale.code, "SANDBOX_DESTROYED");
  }
  assert.equal(rt.containers.has(sbx2), false, "Destroyed sandbox must NEVER be silently recreated");

  // Low disk space blocks creation
  rt.setFreeDiskBytes(10 * 1024 ** 2);
  const lowDiskCreate = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "low-disk" },
    new AbortController().signal,
  );
  assert.equal(lowDiskCreate.status, "failed");
  assert.equal(lowDiskCreate.code, "SANDBOX_DISK_SPACE_LOW");
  rt.setFreeDiskBytes(10 * 1024 ** 3);

  // Rate limit blocks burst creation beyond maxCreatesPerWindow (3 per 60s)
  const burst3 = await manager.executeTool(SANDBOX_CREATE_TOOL_NAME, { displayName: "b3" }, new AbortController().signal);
  assert.equal(burst3.status, "completed");
  await manager.executeTool(SANDBOX_DESTROY_TOOL_NAME, { sandboxId: burst3.data.sandboxId }, new AbortController().signal);
  const rateLimited = await manager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "b4" },
    new AbortController().signal,
  );
  assert.equal(rateLimited.status, "failed");
  assert.equal(rateLimited.code, "SANDBOX_CREATE_RATE_LIMITED");
});

test("4. Cancellation, timeout, Starcore/Tool/Core revocation, Worker disconnect unknown_outcome non-replay, and UI stage labels", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-2-exceptions-");
  const logs = new LogService(200, () => {});
  const dbPath = join(root, "exceptions.sqlite");
  const db = new DatabaseSync(dbPath);
  const rt = createStatefulSandboxRuntime();
  const scheduler = new SandboxScheduler({ db, runtime: rt, schedulerEpoch: "epoch-1" });
  await scheduler.initialize();

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, logs);
  await manager.install("sandbox");
  await manager.enable("sandbox");

  const svc = createSandboxAgentService({
    sandboxRuntime: rt,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: true,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () =>
      manager.list().some(i => i.id === "sandbox" && i.installed && i.enabled && i.loaded),
  });
  manager.setSandboxServiceBackend(svc);

  let closed = false;
  defer(async () => {
    if (!closed) {
      scheduler.shutdownSync();
      db.close();
    }
    await manager.shutdown();
  });

  const sbxA = (await manager.executeTool(SANDBOX_CREATE_TOOL_NAME, { displayName: "A" }, new AbortController().signal)).data.sandboxId;
  const sbxB = (await manager.executeTool(SANDBOX_CREATE_TOOL_NAME, { displayName: "B" }, new AbortController().signal)).data.sandboxId;

  // 4.1 Queued cancellation & in-flight cancellation propagate to Scheduler and Runtime
  let releaseSlotHolder;
  let inFlightSignalObserved = null;
  const holderEntered = new Promise(resolve => {
    rt.setExecuteHook(async (c, req) => {
      if (req.shellCommand === "HOLD_A") {
        inFlightSignalObserved = req.signal;
        resolve();
        await new Promise((r, rej) => {
          releaseSlotHolder = r;
          req.signal?.addEventListener("abort", () => rej(new SandboxRuntimeError("SANDBOX_EXEC_CANCELLED", 499, "aborted")), { once: true });
        });
      }
      if (req.shellCommand === "TIMEOUT_CMD") {
        return {
          sandboxId: c.id,
          execId: "exec-timeout",
          exitCode: null,
          stdout: "partial...",
          stderr: "",
          stdoutBytes: 10,
          stderrBytes: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1000,
          timedOut: true,
          cancelled: false,
          processConverged: true,
          convergenceAction: "container_stopped",
          stoppedSandboxToConverge: true,
          interruptedConcurrentExecIds: ["exec-sibling-1"],
        };
      }
      if (req.shellCommand === "WORKER_DROP_MID_EXEC") {
        throw new SandboxRuntimeError(
          "SANDBOX_RUNTIME_UNAVAILABLE",
          503,
          "IPC connection to /run/stardust-sandbox/worker.sock lost mid-exec",
        );
      }
      return undefined;
    });
  });

  const holdCtrlA = new AbortController();
  const holdPromiseA = manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbxA, command: "HOLD_A" },
    holdCtrlA.signal,
  );
  await holderEntered;

  // Queue B and cancel B while still queued -> status="cancelled", zero execute RPC for B
  const queueCtrlB = new AbortController();
  let bQueued = false;
  const queuePromiseB = manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbxB, command: "NEVER_RUNS" },
    queueCtrlB.signal,
    {
      reportStage: s => {
        if (s === "queued") bQueued = true;
      },
    },
  );
  await waitUntil(() => bQueued);
  queueCtrlB.abort();
  const cancelledB = await queuePromiseB;
  assert.equal(cancelledB.status, "cancelled");
  assert.equal(cancelledB.code, "SANDBOX_REQUEST_CANCELLED");
  assert.equal(rt.rpcCalls.some(c => c.op === "execute" && c.id === sbxB), false);

  // Disabling Sandbox Starcore mid-execution aborts in-flight command, releases lease, preserves existing sandboxes & keeps Scheduler alive!
  await manager.disable("sandbox");
  assert.equal(inFlightSignalObserved.aborted, true, "Starcore disable must abort in-flight Runtime execution signal");
  const abortedA = await holdPromiseA;
  assert.equal(abortedA.status, "cancelled");
  assert.equal(scheduler.getInstance(sbxA).activeLeaseCount, 0);
  assert.equal(rt.containers.has(sbxA), true, "Disabling Sandbox Starcore must not destroy existing sandboxes");
  assert.equal(rt.containers.has(sbxB), true);
  assert.equal(scheduler.isInitialized(), true, "Disabling Sandbox Starcore must not stop Core Scheduler");
  void releaseSlotHolder;

  await manager.enable("sandbox");

  // 4.2 Execution timeout with container-stop convergence fallback
  const timedOutRes = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbxA, command: "TIMEOUT_CMD", timeoutMs: 1000 },
    new AbortController().signal,
  );
  assert.equal(timedOutRes.status, "completed");
  assert.equal(timedOutRes.code, "SANDBOX_EXEC_TIMEOUT");
  assert.equal(timedOutRes.data.executionStatus, "timed_out");
  assert.equal(timedOutRes.data.timedOut, true);
  assert.equal(timedOutRes.data.stoppedSandboxToConverge, true);
  assert.equal(timedOutRes.data.interrupted, true);

  // Core Agent permission revocation (`toolRuns.revokeTool`) aborts in-flight automatic execution immediately
  let releaseRevokeHold;
  const revokeHoldStarted = new Promise(resolve => {
    rt.setExecuteHook(async (_c, req) => {
      if (req.shellCommand === "HOLD_FOR_CORE_REVOKE") {
        resolve();
        await new Promise((r, rej) => {
          releaseRevokeHold = r;
          req.signal?.addEventListener(
            "abort",
            () => rej(new SandboxRuntimeError("SANDBOX_EXEC_CANCELLED", 499, "core permission revoked")),
            { once: true },
          );
        });
      }
      if (req.shellCommand === "WORKER_DROP_MID_EXEC") {
        throw new SandboxRuntimeError(
          "SANDBOX_RUNTIME_UNAVAILABLE",
          503,
          "IPC connection to /run/stardust-sandbox/worker.sock lost mid-exec",
        );
      }
      return undefined;
    });
  });
  const revokeRuns = new ToolRuns(
    {
      async chatWithTools(messages) {
        if (messages.at(-1)?.role === "tool") {
          return { content: `after_revoke:${JSON.parse(messages.at(-1).content).status}`, toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "rev_1",
              name: SANDBOX_EXECUTE_TOOL_NAME,
              arguments: JSON.stringify({ sandboxId: sbxA, command: "HOLD_FOR_CORE_REVOKE" }),
            },
          ],
        };
      },
    },
    manager,
    logs,
  );
  const revRunId = revokeRuns.start(
    "web:rev",
    "test core revoke",
    undefined,
    { searchHistory: () => [], activity: () => {} },
    { starcoreId: "web-chat", channelId: "web", conversationId: "rev-conv" },
  );
  await revokeHoldStarted;
  revokeRuns.revokeTool(SANDBOX_EXECUTE_TOOL_NAME);
  const revFinished = await waitUntil(() => {
    const r = revokeRuns.get("web:rev", revRunId);
    return r.status === "done" ? r : null;
  });
  assert.equal(revFinished.calls[0].status, "cancelled");
  void releaseRevokeHold;
  revokeRuns.shutdown();

  // 4.3 Worker disconnect AFTER execDispatched=true -> unknown_outcome (no secret path leakage, no auto-replay!)
  const execCallsBeforeDrop = rt.rpcCalls.filter(c => c.op === "execute" && c.shellCommand === "WORKER_DROP_MID_EXEC").length;
  const droppedRes = await manager.executeTool(
    SANDBOX_EXECUTE_TOOL_NAME,
    { sandboxId: sbxA, command: "WORKER_DROP_MID_EXEC" },
    new AbortController().signal,
  );
  assert.equal(droppedRes.status, "unknown_outcome");
  assert.equal(droppedRes.code, "UNKNOWN_OUTCOME");
  assert.doesNotMatch(JSON.stringify(droppedRes), /\/run\/stardust-sandbox/);
  assert.equal(
    rt.rpcCalls.filter(c => c.op === "execute" && c.shellCommand === "WORKER_DROP_MID_EXEC").length,
    execCallsBeforeDrop + 1,
    "Ambiguous unknown_outcome command must NEVER be automatically replayed",
  );

  // 4.4 Core restart epoch crash reconciliation preserves ownership and marks stale dispatched requests unknown_outcome without replay
  const orphanReq = scheduler.store.enqueueRequest(
    {
      requestId: "sreq-orphan-dispatched",
      sandboxId: sbxA,
      starcoreId: null,
      kind: "execute",
      operation: "agent_execute",
      durableTicket: false,
      schedulerEpoch: "epoch-1",
    },
    scheduler.nowMs(),
  );
  scheduler.store.transitionRequestToPreparing(orphanReq.requestId, "epoch-1", scheduler.nowMs());
  scheduler.store.markRequestExecuting(orphanReq.requestId, { leaseId: null, execDispatched: true }, scheduler.nowMs());

  scheduler.shutdownSync();
  const scheduler2 = new SandboxScheduler({ db, runtime: rt, schedulerEpoch: "epoch-2" });
  const recon = await scheduler2.initialize();
  assert.ok(recon.epochRecovery.unknownOutcomeRequestIds.includes("sreq-orphan-dispatched"));
  assert.equal(scheduler2.getRequest("sreq-orphan-dispatched").status, "unknown_outcome");
  assert.equal(scheduler2.store.getAgentOwnership(sbxA).ownerAgentId, "stardust-main");
  scheduler2.shutdownSync();
  db.close();
  closed = true;

  // 4.5 WebUI stage formatter covers all 7 required states
  assert.equal(formatToolCallStageLabel({ status: "queued", stage: "queued" }).label, "等待调度");
  assert.equal(formatToolCallStageLabel({ status: "preparing", stage: "preparing" }).label, "准备沙盒");
  assert.equal(formatToolCallStageLabel({ status: "executing", stage: "executing" }).label, "执行中");
  assert.equal(formatToolCallStageLabel({ status: "completed", stage: "completed" }).label, "已完成");
  assert.equal(formatToolCallStageLabel({ status: "failed", stage: "failed" }).label, "失败");
  assert.equal(formatToolCallStageLabel({ status: "cancelled", stage: "cancelled" }).label, "已取消");
  assert.equal(formatToolCallStageLabel({ status: "unknown_outcome", stage: "unknown_outcome" }).label, "结果未知");
});

test("5. Full localhost HTTP Server + streaming SSE Mock Provider E2E: autonomous Python Hello World creation, file write, execution & cross-turn reuse without manual approval", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-2-http-e2e-");
  const upstreamTurns = [];
  let activeSandboxId = null;

  const mockProvider = createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      upstreamTurns.push(body);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });

      const emitToolCall = (id, name, argsObj) => {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(argsObj) } },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      };

      const emitText = text => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      };

      const last = body.messages.at(-1);
      if (last?.role === "user" && String(last.content).includes("Hello World")) {
        emitToolCall("call_list_1", SANDBOX_LIST_TOOL_NAME, {});
        return;
      }
      if (last?.role === "tool" && last.tool_call_id === "call_list_1") {
        const parsed = JSON.parse(last.content);
        if (parsed.data.total === 0) {
          emitToolCall("call_create_1", SANDBOX_CREATE_TOOL_NAME, {
            displayName: "python-hello",
            purpose: "执行 Python Hello World",
          });
          return;
        }
      }
      if (last?.role === "tool" && last.tool_call_id === "call_create_1") {
        const parsed = JSON.parse(last.content);
        activeSandboxId = parsed.data.sandboxId;
        emitToolCall("call_write_1", SANDBOX_EXECUTE_TOOL_NAME, {
          sandboxId: activeSandboxId,
          command: "WRITE_FILE:/home/agent/hello.py:print('Hello, Stardust Sandbox S3.2!')",
        });
        return;
      }
      if (last?.role === "tool" && last.tool_call_id === "call_write_1") {
        emitToolCall("call_run_1", SANDBOX_EXECUTE_TOOL_NAME, {
          sandboxId: activeSandboxId,
          argv: ["python3", "/home/agent/hello.py"],
        });
        return;
      }
      if (last?.role === "tool" && last.tool_call_id === "call_run_1") {
        const parsed = JSON.parse(last.content);
        emitText(`已在沙盒 ${parsed.data.sandboxId} 中完成 Python 执行，实际输出：${parsed.data.stdout.trim()}`);
        return;
      }
      if (last?.role === "user" && String(last.content).includes("复用同一沙盒")) {
        emitToolCall("call_reuse_1", SANDBOX_EXECUTE_TOOL_NAME, {
          sandboxId: activeSandboxId,
          argv: ["python3", "/home/agent/hello.py"],
        });
        return;
      }
      if (last?.role === "tool" && last.tool_call_id === "call_reuse_1") {
        const parsed = JSON.parse(last.content);
        emitText(`复用沙盒 ${parsed.data.sandboxId} 输出一致：${parsed.data.stdout.trim()}`);
        return;
      }

      emitText("常规回复");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  mockProvider.listen(0, "127.0.0.1");
  await once(mockProvider, "listening");
  defer(() => new Promise(resolve => mockProvider.close(resolve)));

  const configStore = createConfigStore(root);
  const setup = new SetupService(configStore);
  await setup.completeInitialization({});
  const secretStore = createSecretStore(root, {});
  secretStore.saveKey("sk-s3-2-test");

  const logs = new LogService(300, () => {});
  const modelService = new ModelService(configStore, secretStore, fetch, logs);
  modelService.saveConfig({
    baseUrl: `http://127.0.0.1:${mockProvider.address().port}/v1`,
    modelId: "mock-s3-2",
    timeoutMs: 25_000,
    stream: true,
    keyAction: "keep",
  });

  const rt = createStatefulSandboxRuntime();
  const extensions = new ExtensionManager(root, modelService, bundledExtensions, logs);
  const conversations = new ConversationService(modelService, join(root, "data", "s32-e2e.sqlite"));
  conversations.library.configure({ ...conversations.library.settings(), autoOrganize: false });
  conversations.memory.configure({ ...conversations.memory.settings(), autoReflect: false });

  let readyScheduler = null;
  const server = createStardustServer({
    setupService: setup,
    modelService,
    extensionManager: extensions,
    conversationService: conversations,
    sandboxRuntime: rt,
    sandboxRuntimeConfigured: true,
    logService: logs,
    startConversations: true,
    onSandboxSchedulerReady: s => {
      readyScheduler = s;
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  defer(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await extensions.shutdown();
    try {
      conversations.close();
    } catch {}
  });

  await waitUntil(() => readyScheduler !== null && readyScheduler.getRuntimeHealthSnapshot().initialized);

  const origin = `http://127.0.0.1:${server.address().port}`;
  const controlToken = (await (await fetch(`${origin}/api/v1/control-session`)).json()).token;
  const api = (path, method = "GET", body, withToken = false) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(method !== "GET" ? { Origin: origin, "Content-Type": "application/json" } : {}),
        ...(withToken ? { "x-stardust-control-token": controlToken } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Install & enable Sandbox Starcore
  assert.equal((await api("/api/v1/extensions/sandbox/install", "POST", {})).status, 200);
  assert.equal((await api("/api/v1/extensions/sandbox/enable", "POST", {})).status, 200);

  const conv = (await (await api("/api/v1/conversations", "POST", { title: "S3.2 Python Hello World" })).json())
    .conversation;

  // Request 1: 4 automatic tool calls (list -> create -> write -> execute) + final model reply with ZERO manual approvals!
  const reqId1 = randomUUID();
  const msgRes1 = await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: reqId1,
    content: "请在沙盒中编写并运行 Python Hello World 程序，告诉我实际输出。",
  });
  assert.equal(msgRes1.status, 200);
  const body1 = await msgRes1.json();
  assert.ok(activeSandboxId);
  assert.equal(
    body1.messages.at(-1).content,
    `已在沙盒 ${activeSandboxId} 中完成 Python 执行，实际输出：Hello, Stardust Sandbox S3.2!`,
  );

  // Verify Skill injection and all 6 Tool Schemas on Turn 1
  const firstTurn = upstreamTurns[0];
  assert.ok(JSON.stringify(firstTurn.messages).includes("Stardust 沙盒使用指南（S3.2）"));
  assert.deepEqual(
    firstTurn.tools.map(t => t.function.name).filter(n => n.startsWith("sandbox_")).sort(),
    [...ALL_SANDBOX_TOOL_NAMES].sort(),
  );

  // Verify zero pending approvals and persisted completed tool run trace
  const approvals = await (await api(`/api/v1/approvals?conversationId=${conv.id}`, "GET", undefined, true)).json();
  assert.equal(approvals.items.length, 0);
  const toolTrace = await (await api(`/api/v1/conversations/${conv.id}/messages/${reqId1}/tool`)).json();
  assert.equal(toolTrace.run.status, "done");
  assert.deepEqual(
    toolTrace.run.calls.map(c => [c.name, c.approvalPolicy, c.status]),
    [
      ["sandbox_list", "automatic", "completed"],
      ["sandbox_create", "automatic", "completed"],
      ["sandbox_execute", "automatic", "completed"],
      ["sandbox_execute", "automatic", "completed"],
    ],
  );

  // Verify Scheduler management API sees the real Agent-created sandbox instance with provider starcoreId="sandbox"
  const schedInstRes = await (
    await api("/api/v1/sandbox/scheduler/instances", "GET", undefined, true)
  ).json();
  const listedInSched = schedInstRes.items.find(i => i.sandboxId === activeSandboxId);
  assert.ok(listedInSched);
  assert.equal(listedInSched.starcoreId, "sandbox");
  assert.equal(listedInSched.displayName, "python-hello");

  // Request 2: Sandbox survives across turns and is reused directly without creating a second sandbox!
  const createsBeforeReuse = rt.rpcCalls.filter(c => c.op === "create").length;
  const msgRes2 = await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: randomUUID(),
    content: "请复用同一沙盒再次运行刚才的脚本。",
  });
  assert.equal(msgRes2.status, 200);
  const body2 = await msgRes2.json();
  assert.equal(
    body2.messages.at(-1).content,
    `复用沙盒 ${activeSandboxId} 输出一致：Hello, Stardust Sandbox S3.2!`,
  );
  assert.equal(rt.rpcCalls.filter(c => c.op === "create").length, createsBeforeReuse);
});

test("6. Linux scheduler verifier S3.2 harness regression: extDir mkdir initialization, scheduler handoff, degraded fail-closed & 6-tool Python loop", async t => {
  const { dir: directory, defer } = makeTempEnv(t, "s3-2-linux-verifier-");
  const signal = new AbortController().signal;
  const logs = new LogService(200, () => {});

  // Confirm uninitialized child extDir reproduces ExtensionManager.writeInstalled SAVE_FAILED (non-recursive directory boundary)
  const uninitExt = new ExtensionManager(join(directory, "uncreated-ext"), { chat: async () => "ok" }, bundledExtensions, logs);
  await assert.rejects(() => uninitExt.install("sandbox"), { code: "SAVE_FAILED" });
  await uninitExt.shutdown();

  // Properly initialize extDir and mirror verify-linux-scheduler.mjs S2.2 -> S3.2 handoff on shared SQLite DB
  const db = new DatabaseSync(join(directory, "retention.sqlite"));
  const first = "sbx-s22-legacy000001";
  const runtime = createStatefulSandboxRuntime({
    status: "degraded",
    initialContainers: [[first, { state: "frozen", starcoreId: null, displayName: "s22-first" }]],
  });
  const scheduler = new SandboxScheduler({ db, runtime });
  await scheduler.initialize({ signal });
  scheduler.updatePolicy({ idleFreezeSeconds: 10, freezeHibernateSeconds: 30, memoryPressureReclaimEnabled: false });

  const extDir = join(directory, "s32-extensions");
  await mkdir(extDir, { recursive: true, mode: 0o700 });
  const extManager = new ExtensionManager(extDir, { chat: async () => "ok" }, bundledExtensions, logs);
  await extManager.install("sandbox");
  await extManager.enable("sandbox");

  const webCallerMeta = {
    agentId: "stardust-main",
    source: { starcoreId: "web-chat", channelId: "web", conversationId: "s32-live" },
  };

  // (a) Degraded runtime fails closed without allowDegradedForAdminVerify bypass
  const strictSvc = createSandboxAgentService({
    sandboxRuntime: runtime,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: false,
    getExistingScheduler: () => scheduler,
    ensureScheduler: async () => scheduler,
    isSandboxStarcoreActive: () => true,
  });
  extManager.setSandboxServiceBackend(strictSvc);
  const degradedCreate = await extManager.executeTool(
    SANDBOX_CREATE_TOOL_NAME,
    { displayName: "degraded-blocked" },
    signal,
    webCallerMeta,
  );
  assert.equal(degradedCreate.status, "failed");
  assert.equal(degradedCreate.code, "RUNTIME_CAPABILITY_DEGRADED");

  // Cleanly stop S2.2 scheduler before starting s32Scheduler on the shared DB
  scheduler.shutdownSync();

  const owned = [first];
  const ciVerifiedRuntime = new Proxy(runtime, {
    get(target, prop, receiver) {
      if (prop === "getCachedCapabilities") {
        return () => ({ ...target.getCachedCapabilities(), status: "available", probeMode: "verified" });
      }
      if (prop === "probe") {
        return async opts => {
          const probed = await target.probe(opts);
          return { ...probed, status: "available", probeMode: "verified" };
        };
      }
      if (prop === "create" || prop === "start" || prop === "resume" || prop === "execute") {
        return (arg1, arg2) => {
          if (prop === "create") {
            assert.equal(Boolean(arg1?.allowDegradedForAdminVerify), false);
            if (typeof arg1?.id === "string" && !owned.includes(arg1.id)) owned.push(arg1.id);
            return target.create({ ...arg1, allowDegradedForAdminVerify: true });
          }
          assert.equal(Boolean(arg2?.allowDegradedForAdminVerify), false);
          return target[prop](arg1, { ...arg2, allowDegradedForAdminVerify: true });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const s32Scheduler = new SandboxScheduler({ db, runtime: ciVerifiedRuntime });
  await s32Scheduler.initialize({ signal });
  s32Scheduler.updatePolicy({
    idleFreezeSeconds: 180,
    freezeHibernateSeconds: 600,
    memoryPressureReclaimEnabled: false,
  });

  let toolRuns = null;
  defer(async () => {
    toolRuns?.shutdown();
    await extManager.shutdown();
    s32Scheduler.shutdownSync();
    scheduler.shutdownSync();
    db.close();
  });

  const agentSvc = createSandboxAgentService({
    sandboxRuntime: ciVerifiedRuntime,
    hasActiveSandboxRuntime: true,
    useWorkerBridge: false,
    getExistingScheduler: () => s32Scheduler,
    ensureScheduler: async () => s32Scheduler,
    isSandboxStarcoreActive: () =>
      extManager.list().some(item => item.id === "sandbox" && item.installed && item.enabled && item.loaded),
  });
  extManager.setSandboxServiceBackend(agentSvc);

  let createdS32Id = null;
  let modelStep = 0;
  const liveAgentModel = {
    async chatWithTools(messages) {
      modelStep++;
      const last = messages.at(-1);
      if (modelStep === 1) {
        return { content: "", toolCalls: [{ id: "c0", name: SANDBOX_STATUS_TOOL_NAME, arguments: "{}" }] };
      }
      if (modelStep === 2) {
        const st = JSON.parse(last.content);
        assert.equal(st.data.state, "ready");
        assert.equal(st.data.commandExecAvailable, true);
        return { content: "", toolCalls: [{ id: "c1", name: SANDBOX_LIST_TOOL_NAME, arguments: "{}" }] };
      }
      if (modelStep === 3) {
        assert.equal(JSON.parse(last.content).data.total, 0);
        return {
          content: "",
          toolCalls: [
            {
              id: "c2",
              name: SANDBOX_CREATE_TOOL_NAME,
              arguments: JSON.stringify({ displayName: "s32-live-py", purpose: "Live Python Hello World" }),
            },
          ],
        };
      }
      if (modelStep === 4) {
        createdS32Id = JSON.parse(last.content).data.sandboxId;
        return {
          content: "",
          toolCalls: [{ id: "c2b", name: SANDBOX_INSPECT_TOOL_NAME, arguments: JSON.stringify({ sandboxId: createdS32Id }) }],
        };
      }
      if (modelStep === 5) {
        assert.equal(JSON.parse(last.content).data.reusable, true);
        return {
          content: "",
          toolCalls: [
            {
              id: "c3",
              name: SANDBOX_EXECUTE_TOOL_NAME,
              arguments: JSON.stringify({
                sandboxId: createdS32Id,
                command: "WRITE_FILE:/home/agent/hello_s32.py:print('Hello, Stardust S3.2 from Python 3.13.0')",
              }),
            },
          ],
        };
      }
      if (modelStep === 6) {
        return {
          content: "",
          toolCalls: [
            {
              id: "c4",
              name: SANDBOX_EXECUTE_TOOL_NAME,
              arguments: JSON.stringify({ sandboxId: createdS32Id, argv: ["python3", "/home/agent/hello_s32.py"] }),
            },
          ],
        };
      }
      if (modelStep === 7) {
        assert.match(JSON.parse(last.content).data.stdout, /^Hello, Stardust S3\.2 from Python 3\./);
        return {
          content: "",
          toolCalls: [{ id: "c5", name: SANDBOX_DESTROY_TOOL_NAME, arguments: JSON.stringify({ sandboxId: createdS32Id }) }],
        };
      }
      assert.equal(JSON.parse(last.content).data.destroyed, true);
      return { content: "Live Python OK: " + createdS32Id, toolCalls: [] };
    },
  };

  toolRuns = new ToolRuns(liveAgentModel, extManager, logs);
  const runId = toolRuns.start(
    "web:s32-live",
    "Write and execute Python Hello World",
    undefined,
    { searchHistory: () => [], activity: () => {}, maxToolCalls: 12 },
    { starcoreId: "web-chat", channelId: "web", conversationId: "s32-live" },
  );
  const doneRun = await waitUntil(() => {
    const r = toolRuns.get("web:s32-live", runId);
    return !["working", "executing"].includes(r.status) ? r : null;
  });
  assert.equal(doneRun.status, "done", JSON.stringify(doneRun));
  assert.match(doneRun.reply, /^Live Python OK: sbx-/);
  assert.equal(owned.includes(createdS32Id), true);

  const unownedExec = await extManager.executeTool(SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: first, command: "id" }, signal, webCallerMeta);
  assert.equal(unownedExec.code, "SANDBOX_OWNERSHIP_MISMATCH");

  const staleExec = await extManager.executeTool(SANDBOX_EXECUTE_TOOL_NAME, { sandboxId: createdS32Id, command: "id" }, signal, webCallerMeta);
  assert.equal(staleExec.code, "SANDBOX_DESTROYED");
});
