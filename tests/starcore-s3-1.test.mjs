import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createEnvLoader } from "../apps/server/dist/env.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { bundledExtensions } from "../apps/server/dist/extensions/index.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import {
  SANDBOX_STARCORE_ID,
  SANDBOX_STATUS_CAPABILITY_ID,
  SANDBOX_STATUS_TOOL_NAME,
  SANDBOX_USAGE_SKILL_CONTENT,
  SANDBOX_USAGE_SKILL_CONTENT_HASH,
  SANDBOX_USAGE_SKILL_ID,
  sandboxStarcore,
  sandboxUsageSkillBinding,
  sandboxUsageSkillDeclaration,
} from "../apps/server/dist/extensions/sandbox.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LifecycleCoordinator } from "../apps/server/dist/lifecycle-coordinator.js";
import { LogService } from "../apps/server/dist/logger.js";
import { ModelService } from "../apps/server/dist/model.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  normalizeSandboxResourceLimits,
  SandboxRuntimeError,
} from "../apps/server/dist/sandbox-runtime.js";
import { SandboxScheduler } from "../apps/server/dist/sandbox-scheduler.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { builtInSkillFlow, runSkillFlow, skillContractHash } from "../apps/server/dist/skill-flow.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { ToolRuns } from "../apps/server/dist/tool-runs.js";

function makeTempEnv(t, prefix = "stardust-s3-1-") {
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
  return { dir, defer: fn => cleanups.push(fn) };
}

async function waitUntil(predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail("Timed out waiting for condition");
}

function createControlledSandboxRuntime(initial = {}) {
  const state = {
    platform: initial.platform ?? "linux",
    status: initial.status ?? "available",
    probeMode: initial.probeMode ?? "verified",
    podmanInstalled: initial.podmanInstalled ?? true,
    workerConfigured: initial.workerConfigured ?? true,
    workerConnected: initial.workerConnected ?? true,
    listError: initial.listError ?? null,
    containers: new Map(initial.containers ?? []),
  };

  const rpcCalls = {
    probe: 0,
    list: 0,
    inspect: 0,
    create: 0,
    start: 0,
    resume: 0,
    freeze: 0,
    stop: 0,
    destroy: 0,
    execute: 0,
    reconfigureMounts: 0,
    convergeRevokedMounts: 0,
  };

  const totalRpcCalls = () => Object.values(rpcCalls).reduce((sum, n) => sum + n, 0);

  const buildCapabilities = () => ({
    status: state.status,
    checkedAt: "2026-12-14T00:00:00.000Z",
    probeMode: state.probeMode,
    executionMode: state.workerConfigured ? "worker_bridge" : "direct",
    platform: state.platform,
    arch: "x64",
    podmanInstalled: state.podmanInstalled,
    podmanBinary: state.podmanInstalled ? "/usr/bin/podman" : null,
    podmanVersion: state.podmanInstalled ? "5.4.0" : null,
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
    diskHardQuotaDetail: "dedicated volume",
    diskProtection: {
      dedicatedVolumeMounted: true,
      volumeBackingType: "dedicated_block_device",
      volumeProtectionVerified: true,
      runtimeTotalLimitBytes: 20 * 1024 ** 3,
      perSandboxHardQuotaAvailable: false,
      directoryUsageBytes: 128 * 1024 ** 2,
      filesystemFreeBytes: 18 * 1024 ** 3,
      filesystemAvailableBytes: 18 * 1024 ** 3,
      effectiveProtectionLevel: "dedicated_runtime_volume",
      detail: "/var/lib/stardust-sandbox isolated",
    },
    workerBridge: {
      configured: state.workerConfigured,
      connected: state.workerConnected,
      socketPath: "/run/stardust-sandbox/worker.sock",
      protocolVersion: "s1.1.v1",
      workerPid: 4242,
      workerSha: "e82fd412b3c7b2835f8d0dabe434cd8b48317e08",
      coreSha: "e82fd412b3c7b2835f8d0dabe434cd8b48317e08",
      versionMatched: true,
      socketActivation: true,
    },
    baseImageName: DEFAULT_SANDBOX_BASE_IMAGE,
    baseImagePresent: true,
    baseImageId: "sha256:deadbeef",
    baseImageSizeBytes: 120 * 1024 ** 2,
    runtimeUser: {
      uid: 1997,
      gid: 1997,
      username: "stardust-sandbox",
      homeDir: "/var/lib/stardust-sandbox/home",
      xdgRuntimeDir: "/run/user/1997",
    },
    storageDriver: "overlay",
    graphRoot: "/var/lib/stardust-sandbox/graphroot",
    runRoot: "/run/user/1997/stardust-podman-runroot",
    filesystemFreeBytes: 18 * 1024 ** 3,
    filesystemAvailableBytes: 18 * 1024 ** 3,
    systemdCompatibility: {
      coreServiceDetected: true,
      capabilityBoundingSetRestricted: true,
      cgroupDelegated: true,
      summary: "ok",
    },
    warnings: [],
    failureReasons:
      state.status === "unavailable"
        ? [
            {
              code: "WORKER_IPC_FAILED",
              message:
                "Failed socket /run/stardust-sandbox/worker.sock token=0123456789abcdef0123456789abcdef0123456789abcdef",
            },
          ]
        : [],
  });

  const makeInstance = (id, entry) => ({
    id,
    containerName: `stardust-sbx-${id}`,
    containerId: `cid-${id}`,
    installationId: "inst-s3-1",
    contractVersion: "s1.v1",
    displayName: entry.displayName ?? `SecretProject-${id}`,
    starcoreId: entry.starcoreId ?? null,
    image: DEFAULT_SANDBOX_BASE_IMAGE,
    rootfsPreservationMode: "base_image",
    state: entry.state,
    createdAt: "2026-12-14T00:00:00.000Z",
    startedAt: entry.state === "running" || entry.state === "frozen" ? "2026-12-14T00:01:00.000Z" : null,
    finishedAt: entry.state === "stopped" ? "2026-12-14T00:02:00.000Z" : null,
    networkMode: "none",
    resources: normalizeSandboxResourceLimits(),
    mountStatus: {
      appliedFingerprint: "fp-clean",
      currentFingerprint: "fp-clean",
      mounts: [{ directory: "resources", mountPath: "/mnt/storage/resources", mode: "ro" }],
      reconfigurationRequired: false,
    },
    adminInterventionRequired: false,
    adminInterventionReason: null,
  });

  const runtime = {
    state,
    rpcCalls,
    totalRpcCalls,
    getCachedCapabilities() {
      return buildCapabilities();
    },
    async probe() {
      rpcCalls.probe++;
      return buildCapabilities();
    },
    async list() {
      rpcCalls.list++;
      if (state.listError) throw state.listError;
      return [...state.containers.entries()].map(([id, entry]) => makeInstance(id, entry));
    },
    async inspect(id) {
      rpcCalls.inspect++;
      if (state.listError) throw state.listError;
      const entry = state.containers.get(id);
      if (!entry) {
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `Not found: ${id}`);
      }
      const base = makeInstance(id, entry);
      return {
        ...base,
        pid: entry.state === "running" || entry.state === "frozen" ? 9001 : null,
        running: entry.state === "running",
        paused: entry.state === "frozen",
        oomKilled: false,
        exitCode: entry.state === "stopped" ? 0 : null,
        memoryUsageBytes: entry.state === "running" || entry.state === "frozen" ? 32 * 1024 ** 2 : 0,
        effectiveCgroupLimits: null,
        diskUsage: null,
        errorDiagnostic: null,
      };
    },
    async create(req) {
      rpcCalls.create++;
      state.containers.set(req.id, { state: "created", starcoreId: req.starcoreId ?? null });
      return makeInstance(req.id, state.containers.get(req.id));
    },
    async start(id) {
      rpcCalls.start++;
      const entry = state.containers.get(id);
      if (!entry) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, id);
      entry.state = "running";
    },
    async resume(id) {
      rpcCalls.resume++;
      const entry = state.containers.get(id);
      if (!entry) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, id);
      entry.state = "running";
    },
    async freeze(id) {
      rpcCalls.freeze++;
      const entry = state.containers.get(id);
      if (!entry) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, id);
      entry.state = "frozen";
    },
    async stop(id) {
      rpcCalls.stop++;
      const entry = state.containers.get(id);
      if (!entry) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, id);
      entry.state = "stopped";
    },
    async destroy(id) {
      rpcCalls.destroy++;
      state.containers.delete(id);
    },
    async execute() {
      rpcCalls.execute++;
      throw new Error("UNEXPECTED_EXECUTE_RPC");
    },
    async reconfigureMounts(id) {
      rpcCalls.reconfigureMounts++;
      return makeInstance(id, state.containers.get(id));
    },
    async convergeRevokedMounts(opts = {}) {
      rpcCalls.convergeRevokedMounts++;
      return { checkedCount: 0, isolatedCount: 0, failedCount: 0, items: [], starcoreId: opts.starcoreId };
    },
  };

  return runtime;
}

test("1. Sandbox Starcore registration, default uninstalled boundary, independent Tool/Skill persistence, restart recovery, and clean uninstall", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-1-reg-");

  // 1.1 Formal bundled registration
  const ids = bundledExtensions.map(item => item.manifest.id);
  assert.deepEqual(ids, ["web-chat", "qq-bot", "sandbox"]);
  assert.equal(sandboxStarcore.manifest.id, SANDBOX_STARCORE_ID);
  assert.equal(Boolean(sandboxStarcore.manifest.builtin), false);
  assert.equal(sandboxStarcore.manifest.capabilities?.channel, undefined);
  assert.equal(sandboxStarcore.manifest.context, undefined);
  assert.equal(sandboxStarcore.manifest.capabilities?.lifecycles, undefined);
  assert.equal(sandboxStarcore.manifest.capabilities?.prompts, undefined);
  assert.equal(sandboxStarcore.manifest.storage, undefined);
  assert.equal(sandboxStarcore.bindings?.createInstance, undefined, "Stateless capability Starcore must not spawn a background StarcoreInstance");
  assert.deepEqual(sandboxStarcore.manifest.services, [
    { service: "sandbox", permissions: ["status_read"] },
  ]);

  const logs = new LogService(100, () => {});
  const manager1 = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, logs);
  defer(() => manager1.shutdown());
  await manager1.restore();

  // 1.2 Default uninstalled & zero model exposure
  let sbxView = manager1.list().find(v => v.id === "sandbox");
  assert.equal(sbxView.bundled, true);
  assert.equal(sbxView.builtin, false);
  assert.equal(sbxView.installed, false);
  assert.equal(sbxView.enabled, false);
  assert.equal(sbxView.loaded, false);
  assert.equal(sbxView.state, "stopped");
  assert.equal(sbxView.channel, undefined);
  assert.equal(sbxView.storageDeclared, false);
  assert.deepEqual(sbxView.capabilityKinds, ["tool", "skill"]);
  assert.deepEqual(
    sbxView.managementPages.map(p => p.pageKind),
    ["config", "tools", "skills"],
  );
  assert.equal(manager1.availableTools().some(tool => tool.name === SANDBOX_STATUS_TOOL_NAME), false);
  assert.equal(
    manager1.skillSnapshot("web").find(s => s.declaration.id === SANDBOX_USAGE_SKILL_ID).available,
    false,
  );

  // 1.3 Install & enable without any Channel
  await manager1.install("sandbox");
  sbxView = manager1.list().find(v => v.id === "sandbox");
  assert.equal(sbxView.installed, true);
  assert.equal(sbxView.enabled, false);
  assert.equal(sbxView.tools[0].unavailableReason, "extension_disabled");
  assert.equal(sbxView.skills[0].unavailableReason, "extension_disabled");

  await manager1.enable("sandbox");
  sbxView = manager1.list().find(v => v.id === "sandbox");
  assert.equal(sbxView.enabled, true);
  assert.equal(sbxView.loaded, true);
  assert.equal(sbxView.state, "running");
  const gen1 = sbxView.generationId;
  assert.equal(typeof gen1, "string");
  assert.equal(sbxView.tools[0].available, true);
  assert.equal(sbxView.skills[0].available, true);

  // 1.4 Independent Tool & Skill toggles + dependency cascade
  await manager1.setSkillEnabled("sandbox", SANDBOX_USAGE_SKILL_ID, false);
  sbxView = manager1.list().find(v => v.id === "sandbox");
  assert.equal(sbxView.tools[0].available, true, "Disabling Skill must not disable Tool");
  assert.equal(sbxView.skills[0].enabled, false);
  assert.equal(sbxView.skills[0].available, false);
  assert.equal(sbxView.skills[0].unavailableReason, "disabled");

  await manager1.setSkillEnabled("sandbox", SANDBOX_USAGE_SKILL_ID, true);
  await manager1.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, false);
  sbxView = manager1.list().find(v => v.id === "sandbox");
  assert.equal(sbxView.tools[0].enabled, false);
  assert.equal(sbxView.tools[0].available, false);
  assert.equal(sbxView.skills[0].enabled, true);
  assert.equal(sbxView.skills[0].available, false, "Disabling required Tool must suppress dependent Skill");
  assert.equal(sbxView.skills[0].unavailableReason, "dependency_unavailable");

  // 1.5 Persistence & restart recovery
  await manager1.shutdown();
  const manager2 = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, logs);
  defer(() => manager2.shutdown());
  await manager2.restore();

  const recovered = manager2.list().find(v => v.id === "sandbox");
  assert.equal(recovered.installed, true);
  assert.equal(recovered.enabled, true);
  assert.equal(recovered.loaded, true);
  assert.equal(recovered.state, "running");
  assert.notEqual(recovered.generationId, gen1, "Restart must mint a fresh generationId");
  assert.equal(recovered.tools[0].enabled, false);
  assert.equal(recovered.skills[0].enabled, true);
  assert.equal(recovered.skills[0].available, false);
  assert.equal(recovered.skills[0].unavailableReason, "dependency_unavailable");

  await manager2.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, true);
  const activeLease = manager2.toolSignal(SANDBOX_STATUS_TOOL_NAME);
  assert.equal(activeLease.aborted, false);

  // 1.6 Uninstall revokes lease and withdraws all capabilities cleanly
  await manager2.uninstall("sandbox", true);
  assert.equal(activeLease.aborted, true);
  const afterUninstall = manager2.list().find(v => v.id === "sandbox");
  assert.equal(afterUninstall.installed, false);
  assert.equal(afterUninstall.enabled, false);
  assert.equal(afterUninstall.loaded, false);
  assert.equal(afterUninstall.state, "stopped");
  assert.equal(manager2.availableTools().some(t => t.name === SANDBOX_STATUS_TOOL_NAME), false);
});

test("2. Core Service Broker boundaries: undeclared service/permission 403, generation retirement 409, cancellation 499, command_exec lock, and zero secret/path leakage", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-1-broker-");

  let noSandboxCtx = null;
  const noSandboxPkg = {
    manifest: {
      id: "no-sandbox-svc",
      name: "无沙盒权限星核",
      version: "1.0.0",
      description: "未声明 sandbox 服务",
      fields: [],
    },
    bindings: {
      createInstance(ctx) {
        noSandboxCtx = ctx;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  let execOnlyCtx = null;
  const execOnlyPkg = {
    manifest: {
      id: "exec-only-svc",
      name: "仅声明执行权限星核",
      version: "1.0.0",
      description: "未声明 status_read",
      fields: [],
      services: [{ service: "sandbox", permissions: ["command_exec"] }],
    },
    bindings: {
      createInstance(ctx) {
        execOnlyCtx = ctx;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  let capturedToolContext = null;
  const inspectorPkg = {
    manifest: {
      id: "status-probe",
      name: "状态探针测试星核",
      version: "1.0.0",
      description: "仅声明 sandbox.status_read",
      fields: [],
      services: [{ service: "sandbox", permissions: ["status_read"] }],
      capabilities: {
        tools: [
          {
            name: "capture_sandbox_ctx",
            description: "capture",
            defaultEnabled: true,
            parameters: { type: "object", additionalProperties: false, properties: {} },
          },
        ],
      },
    },
    bindings: {
      tools: [
        {
          name: "capture_sandbox_ctx",
          validate: v => (v && typeof v === "object" && !Array.isArray(v) ? {} : null),
          prepare: () => ({ approval: { operation: "probe", targetDescription: "probe", risk: "none" } }),
          async execute(_input, ctx) {
            capturedToolContext = ctx;
            const status = ctx.services.sandbox.getStatus();
            return { status: "completed", data: { status } };
          },
        },
      ],
    },
  };

  const logs = new LogService(100, () => {});
  const manager = new ExtensionManager(
    root,
    { chat: async () => "ok" },
    [noSandboxPkg, execOnlyPkg, inspectorPkg, sandboxStarcore],
    logs,
  );
  defer(() => manager.shutdown());

  // Attempt to inject hostile/sensitive extra fields from a raw provider to prove Broker sanitization strips them
  manager.setSandboxStatusProvider(() => ({
    state: "ready",
    platformSupported: true,
    runtimeConfigured: true,
    runtimeReady: true,
    schedulerReady: true,
    statusReadAvailable: true,
    commandExecAvailable: true, // Broker must force this to false!
    agentExposureEnabled: true, // Broker must force this to false!
    reasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    commandExecReasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    capacity: {
      maxConcurrentRunning: 2,
      occupiedSlots: 1,
      availableSlots: 1,
      queuedRequests: 0,
      hostGraphRoot: "/var/lib/stardust-sandbox/graphroot",
      ipcToken: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      secretSandboxIds: ["sbx-otheruser01"],
    },
    workerSocketPath: "/run/stardust-sandbox/worker.sock",
    rawEnv: { OPENAI_API_KEY: "sk-live-secret" },
  }));

  for (const id of ["no-sandbox-svc", "exec-only-svc", "status-probe", "sandbox"]) {
    await manager.install(id);
    await manager.enable(id);
  }

  // 2.1 Undeclared sandbox service -> 403 STARCORE_SERVICE_UNDECLARED
  assert.throws(
    () => noSandboxCtx.services.sandbox.getStatus(),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );
  await assert.rejects(
    () => noSandboxCtx.services.sandbox.executeCommand(),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );

  // 2.2 Missing status_read permission -> 403 STARCORE_SERVICE_PERMISSION_DENIED; command_exec still locked -> 403 SANDBOX_SERVICE_NOT_EXPOSED
  assert.throws(
    () => execOnlyCtx.services.sandbox.getStatus(),
    { code: "STARCORE_SERVICE_PERMISSION_DENIED", status: 403 },
  );
  assert.throws(
    () => execOnlyCtx.services.sandbox.getExposureStatus(),
    { code: "STARCORE_SERVICE_PERMISSION_DENIED", status: 403 },
  );
  await assert.rejects(
    () => execOnlyCtx.services.sandbox.executeCommand(),
    { code: "SANDBOX_SERVICE_NOT_EXPOSED", status: 403 },
  );

  // 2.3 Starcore with status_read ONLY cannot invoke executeCommand (403 STARCORE_SERVICE_PERMISSION_DENIED)
  const callController = new AbortController();
  const res = await manager.executeTool("capture_sandbox_ctx", {}, callController.signal);
  assert.equal(res.status, "completed");
  await assert.rejects(
    () => capturedToolContext.services.sandbox.executeCommand(),
    { code: "STARCORE_SERVICE_PERMISSION_DENIED", status: 403 },
  );

  // 2.4 Sanitization & immutability: zero sensitive fields, forced commandExecAvailable=false & agentExposureEnabled=false
  const projected = res.data.status;
  assert.equal(Object.isFrozen(projected), true);
  assert.equal(Object.isFrozen(projected.capacity), true);
  assert.equal(projected.commandExecAvailable, false);
  assert.equal(projected.agentExposureEnabled, false);
  const serialized = JSON.stringify(projected);
  assert.doesNotMatch(serialized, /\/var\/lib|\/run\/stardust|0123456789abcdef|sbx-otheruser|sk-live-secret|workerSocketPath|hostGraphRoot/);
  assert.deepEqual(Object.keys(projected).sort(), [
    "agentExposureEnabled",
    "capacity",
    "commandExecAvailable",
    "commandExecReasonCode",
    "platformSupported",
    "reasonCode",
    "runtimeConfigured",
    "runtimeReady",
    "schedulerReady",
    "state",
    "statusReadAvailable",
  ]);
  assert.deepEqual(Object.keys(projected.capacity).sort(), [
    "availableSlots",
    "maxConcurrentRunning",
    "occupiedSlots",
    "queuedRequests",
  ]);

  // 2.5 Cancelled request signal -> 499 REQUEST_CANCELLED
  callController.abort();
  assert.throws(
    () => capturedToolContext.services.sandbox.getStatus(),
    { code: "REQUEST_CANCELLED", status: 499 },
  );

  // 2.6 Retired generation handle permanently fails even after Starcore is re-enabled -> 409 STARCORE_GENERATION_INVALID
  const freshController = new AbortController();
  await manager.executeTool("capture_sandbox_ctx", {}, freshController.signal);
  const gen1Handle = capturedToolContext.services.sandbox;
  await manager.disable("status-probe");
  assert.throws(
    () => gen1Handle.getStatus(),
    { code: "STARCORE_GENERATION_INVALID", status: 409 },
  );
  await manager.enable("status-probe");
  assert.throws(
    () => gen1Handle.getStatus(),
    { code: "STARCORE_GENERATION_INVALID", status: 409 },
  );
});

test("3. sandbox_status Tool states, strict empty-input validation, approval lifecycle, revocation non-revival, and zero container/scheduler side effects", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-1-tool-");
  const logs = new LogService(100, () => {});
  const setup = { getInitializationState: () => ({ initialized: true }) };

  // Helper to spin up a real Core server with controlled runtime/scheduler configuration
  async function bootCore(serverOpts = {}) {
    const subDir = mkdtempSync(join(root, "case-"));
    const ext = new ExtensionManager(subDir, { chat: async () => "ok" }, bundledExtensions, logs);
    const convStore = new ConversationService(
      { chat: async () => "ok", chatContext: async () => "ok" },
      join(subDir, "data", "case.sqlite"),
    );
    await ext.install("sandbox");
    await ext.enable("sandbox");
    const srv = createStardustServer({
      setupService: setup,
      extensionManager: ext,
      conversationService: convStore,
      logService: logs,
      ...serverOpts,
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    defer(async () => {
      srv.closeAllConnections();
      await new Promise(resolve => srv.close(resolve));
      await ext.shutdown();
      try {
        convStore.close();
      } catch {}
    });
    return { ext, srv, convStore };
  }

  // 3.1 Unsupported platform
  {
    const winRt = createControlledSandboxRuntime({ platform: "win32" });
    const { ext } = await bootCore({ sandboxRuntime: winRt, sandboxRuntimeConfigured: false });
    const out = await ext.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
    assert.equal(out.status, "completed");
    assert.equal(out.data.state, "unsupported_platform");
    assert.equal(out.data.platformSupported, false);
    assert.equal(out.data.runtimeReady, false);
    assert.equal(out.data.schedulerReady, false);
    assert.equal(out.data.statusReadAvailable, true);
    assert.equal(out.data.commandExecAvailable, false);
    assert.equal(out.data.reasonCode, "PLATFORM_UNSUPPORTED");
    assert.equal(winRt.totalRpcCalls(), 0, "Status query must cause zero Runtime RPC calls");
  }

  // 3.2 Runtime not installed / unconfigured on Linux
  {
    const uninstRt = createControlledSandboxRuntime({
      platform: "linux",
      podmanInstalled: false,
      workerConfigured: false,
    });
    const { ext } = await bootCore({ sandboxRuntime: uninstRt, sandboxRuntimeConfigured: false });
    const sbxView = ext.list().find(v => v.id === "sandbox");
    assert.equal(sbxView.state, "running", "Uninstalled Runtime must NOT mark Sandbox Starcore as load error");
    const out = await ext.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
    assert.equal(out.status, "completed");
    assert.equal(out.data.state, "runtime_unconfigured");
    assert.equal(out.data.platformSupported, true);
    assert.equal(out.data.runtimeConfigured, false);
    assert.equal(out.data.runtimeReady, false);
    assert.equal(out.data.schedulerReady, false);
    assert.equal(out.data.commandExecAvailable, false);
    assert.equal(out.data.reasonCode, "RUNTIME_NOT_INSTALLED");
    assert.equal(uninstRt.totalRpcCalls(), 0);
  }

  // 3.3 Runtime configured, but Scheduler NOT yet initialized (must NOT force initialization!)
  {
    let holdList;
    const listEntered = new Promise(resolve => {
      holdList = resolve;
    });
    let releaseInit;
    const initGate = new Promise(resolve => {
      releaseInit = resolve;
    });
    const slowRt = createControlledSandboxRuntime({ platform: "linux", status: "available" });
    slowRt.list = async () => {
      slowRt.rpcCalls.list++;
      holdList();
      await initGate;
      return [];
    };
    const { ext } = await bootCore({ sandboxRuntime: slowRt, sandboxRuntimeConfigured: true });
    await listEntered;
    const rpcBefore = slowRt.totalRpcCalls();
    const out = await ext.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
    assert.equal(out.status, "completed");
    assert.equal(out.data.state, "scheduler_not_ready");
    assert.equal(out.data.runtimeConfigured, true);
    assert.equal(out.data.schedulerReady, false);
    assert.equal(out.data.commandExecAvailable, false);
    assert.equal(out.data.reasonCode, "SCHEDULER_NOT_INITIALIZED");
    assert.equal(out.data.capacity, null);
    assert.equal(slowRt.totalRpcCalls(), rpcBefore, "Querying scheduler_not_ready must not trigger extra Runtime RPCs");
    releaseInit();
  }

  // 3.4 Runtime / Worker unavailable
  {
    const brokenRt = createControlledSandboxRuntime({
      platform: "linux",
      status: "unavailable",
      workerConfigured: true,
      workerConnected: false,
      listError: new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        "Socket /run/stardust-sandbox/worker.sock unreachable",
      ),
    });
    let readySched = null;
    const { ext } = await bootCore({
      sandboxRuntime: brokenRt,
      sandboxRuntimeConfigured: true,
      onSandboxSchedulerReady: s => {
        readySched = s;
      },
    });
    await waitUntil(() => readySched !== null);
    const rpcBefore = brokenRt.totalRpcCalls();
    const out = await ext.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
    assert.equal(out.status, "completed");
    assert.equal(out.data.state, "unavailable");
    assert.equal(out.data.runtimeReady, false);
    assert.equal(out.data.schedulerReady, false);
    assert.equal(out.data.commandExecAvailable, false);
    assert.equal(out.data.reasonCode, "WORKER_UNREACHABLE");
    assert.doesNotMatch(JSON.stringify(out), /\/run\/stardust-sandbox/);
    assert.equal(brokenRt.totalRpcCalls(), rpcBefore);
  }

  // 3.5 Healthy Runtime & Scheduler + existing running/frozen/hibernated containers + Storage grants -> ZERO side effects!
  {
    const healthyRt = createControlledSandboxRuntime({
      platform: "linux",
      status: "available",
      containers: [
        ["sbx-active01", { state: "running", starcoreId: "qq-bot" }],
        ["sbx-frozen02", { state: "frozen", starcoreId: "qq-bot" }],
        ["sbx-hibern03", { state: "stopped", starcoreId: "qq-bot" }],
      ],
    });
    const caseDir = mkdtempSync(join(root, "healthy-"));
    const storage = new StorageService({ durableRuntimeRoot: caseDir, logs });
    await storage.initialize();
    const ext = new ExtensionManager(caseDir, { chat: async () => "ok" }, bundledExtensions, logs);
    const convStore = new ConversationService(
      { chat: async () => "ok", chatContext: async () => "ok" },
      join(caseDir, "data", "healthy.sqlite"),
    );
    await ext.install("qq-bot");
    await ext.install("sandbox");
    await ext.enable("sandbox");

    let scheduler = null;
    const srv = createStardustServer({
      setupService: setup,
      extensionManager: ext,
      conversationService: convStore,
      storageService: storage,
      sandboxRuntime: healthyRt,
      sandboxRuntimeConfigured: true,
      logService: logs,
      onSandboxSchedulerReady: s => {
        scheduler = s;
      },
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    defer(async () => {
      srv.closeAllConnections();
      await new Promise(resolve => srv.close(resolve));
      await ext.shutdown();
      try {
        convStore.close();
      } catch {}
    });

    await waitUntil(() => scheduler !== null && scheduler.getRuntimeHealthSnapshot().initialized);
    await storage.updateStarcorePermissions("qq-bot", {
      starcorePermissions: { resources: { read: true, write: false, delete: false } },
      sandboxDirectories: ["resources"],
    });

    const beforeInstances = scheduler.listInstances();
    const beforeSnapshot = scheduler.getSchedulingSnapshot();
    const beforePerms = await storage.getPermissionsOverview();
    const beforeRpc = { ...healthyRt.rpcCalls };

    // Strict input validation rejects all extra parameters
    for (const badInput of [
      null,
      undefined,
      [],
      "status",
      42,
      { sandboxId: "sbx-active01" },
      { ownerId: "qq-bot" },
      { command: "uname -a" },
      { path: "/etc/shadow" },
      { filter: {} },
      { scope: "detailed" },
    ]) {
      const rejected = ext.prepareTool(SANDBOX_STATUS_TOOL_NAME, badInput);
      assert.deepEqual(rejected, { error: "INVALID_ARGUMENTS" });
    }

    // Valid empty-object execution
    const out = await ext.executeTool(SANDBOX_STATUS_TOOL_NAME, {}, new AbortController().signal);
    assert.equal(out.status, "completed");
    assert.equal(out.data.state, "ready");
    assert.equal(out.data.platformSupported, true);
    assert.equal(out.data.runtimeConfigured, true);
    assert.equal(out.data.runtimeReady, true);
    assert.equal(out.data.schedulerReady, true);
    assert.equal(out.data.statusReadAvailable, true);
    assert.equal(out.data.commandExecAvailable, false);
    assert.equal(out.data.agentExposureEnabled, false);
    assert.equal(out.data.reasonCode, "COMMAND_EXEC_NOT_EXPOSED");
    assert.deepEqual(out.data.capacity, {
      maxConcurrentRunning: 1,
      occupiedSlots: 1,
      availableSlots: 0,
      queuedRequests: 0,
    });
    // Must not expose any sandbox IDs, owner starcore IDs, or mount directories
    assert.doesNotMatch(
      JSON.stringify(out),
      /sbx-active01|sbx-frozen02|sbx-hibern03|SecretProject|\/mnt\/storage|\/var\/lib/,
    );

    // Zero side effects on Runtime RPCs, container states, retention schedule, or Storage grants
    assert.deepEqual(healthyRt.rpcCalls, beforeRpc);
    assert.deepEqual(scheduler.listInstances(), beforeInstances);
    assert.deepEqual(scheduler.getSchedulingSnapshot().slots, beforeSnapshot.slots);

    // 3.6 Approval flow via ToolRuns: deny, approve, mid-approval revoke, and non-revival on re-enable
    let toolModelCalls = 0;
    const toolModel = {
      async chatWithTools(messages) {
        toolModelCalls++;
        if (messages.at(-1)?.role === "tool") {
          return { content: `结果:${messages.at(-1).content}`, toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [{ id: `call-${toolModelCalls}`, name: SANDBOX_STATUS_TOOL_NAME, arguments: "{}" }],
        };
      },
    };
    const runs = new ToolRuns(toolModel, ext, logs);

    // (a) Denial does not execute Tool
    const denyRunId = runs.start("owner-a", "check status");
    await waitUntil(() => runs.get("owner-a", denyRunId).status === "waiting");
    const approvalView = runs.approvalView("owner-a", denyRunId);
    assert.equal(approvalView.name, SANDBOX_STATUS_TOOL_NAME);
    assert.equal(approvalView.providerId, "sandbox");
    assert.equal(approvalView.canApprove, true);
    assert.match(approvalView.risk, /仅查询 Sandbox 基础设施状态，不执行命令，不修改沙盒/);
    runs.decide("owner-a", denyRunId, approvalView.callId, false);
    const deniedDone = await waitUntil(() => {
      const r = runs.get("owner-a", denyRunId);
      return r.status === "done" ? r : null;
    });
    assert.match(deniedDone.reply, /"status":"denied"/);

    // (b) Disable capability while waiting -> re-enable capability -> old pending approval CANNOT revive!
    const revokeRunId = runs.start("owner-a", "check status before disable");
    await waitUntil(() => runs.get("owner-a", revokeRunId).status === "waiting");
    const pendingCallId = runs.approvalView("owner-a", revokeRunId).callId;

    await ext.disable("sandbox");
    await ext.enable("sandbox");

    assert.throws(
      () => runs.decide("owner-a", revokeRunId, pendingCallId, true),
      /APPROVAL_UNAVAILABLE/,
    );
    const revokedDone = await waitUntil(() => {
      const r = runs.get("owner-a", revokeRunId);
      return r.status === "done" ? r : null;
    });
    assert.match(revokedDone.reply, /TOOL_DISABLED/);

    // (c) Uninstalling Sandbox Starcore does not stop Scheduler, touch unrelated sandboxes, or alter Storage grants
    await ext.uninstall("sandbox", true);
    assert.equal(scheduler.getRuntimeHealthSnapshot().initialized, true);
    assert.deepEqual(
      scheduler.listInstances().map(i => [i.sandboxId, i.schedulingState]),
      [
        ["sbx-active01", "running"],
        ["sbx-frozen02", "frozen"],
        ["sbx-hibern03", "hibernated"],
      ],
    );
    const afterPerms = await storage.getPermissionsOverview();
    assert.deepEqual(
      afterPerms.starcores.find(s => s.starcoreId === "qq-bot").directories,
      beforePerms.starcores.find(s => s.starcoreId === "qq-bot").directories,
    );
  }
});

test("4. sandbox:usage Skill: dual-hash verification, keyword/@mention selection, unrelated skip, Tool dependency revocation, cancellation, and QQ/Lifecycle isolation", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-1-skill-");
  const logs = new LogService(100, () => {});
  const qqPkg = createQQBotExtension(async () => ({
    on() {},
    async start() {},
    async stop() {},
  }));

  const dbPath = join(root, "data", "s3-1-skill.sqlite");
  const model = {
    chat: async () => "ok",
    chatContext: async () => "ok",
    chatWithTools: async () => ({ content: "ok", toolCalls: [] }),
  };
  const conversations = new ConversationService(model, dbPath);
  const manager = new ExtensionManager(root, model, [webChatExtension, qqPkg, sandboxStarcore], logs);
  const lifecycle = new LifecycleCoordinator(conversations, manager, model, logs);
  defer(async () => {
    await lifecycle.stop();
    await manager.shutdown();
    conversations.close();
  });

  await manager.restore();
  await manager.install("sandbox");
  await manager.enable("sandbox");

  // 4.1 Verify contentHash and contractHash match actual declaration & content
  assert.equal(sandboxUsageSkillDeclaration.contentHash, SANDBOX_USAGE_SKILL_CONTENT_HASH);
  assert.equal(
    sandboxUsageSkillBinding.contractHash,
    skillContractHash(sandboxUsageSkillDeclaration),
  );

  const webGrant = manager.requestCapabilities({ channel: "web" });
  assert.equal(webGrant.isEligible(SANDBOX_STATUS_CAPABILITY_ID), true);
  assert.equal(webGrant.isEligible(`skill:${SANDBOX_USAGE_SKILL_ID}`), true);

  const snapshots = manager.skillSnapshot("web", webGrant.isEligible);
  const graph = builtInSkillFlow(snapshots);

  // 4.2 Keyword selection ("沙盒", "运行代码") & explicit @sandbox:usage selection (including Chinese punctuation)
  const byKeyword = await runSkillFlow(
    graph,
    snapshots,
    "我想在沙盒里运行代码处理文件",
    [{ role: "user", content: "我想在沙盒里运行代码处理文件" }],
    48_000,
    undefined,
    [],
    "web",
    webGrant.isEligible,
  );
  assert.deepEqual(byKeyword.loaded, [SANDBOX_USAGE_SKILL_ID]);
  assert.ok(byKeyword.message.content.includes(SANDBOX_USAGE_SKILL_CONTENT.split("\n")[0]));
  assert.ok(byKeyword.message.content.includes("sandbox_status"));
  assert.ok(byKeyword.message.content.includes("commandExecAvailable"));

  const byExplicitMention = await runSkillFlow(
    graph,
    snapshots,
    "请参考@sandbox:usage，说明当前限制",
    [{ role: "user", content: "请参考@sandbox:usage，说明当前限制" }],
    48_000,
    undefined,
    [],
    "web",
    webGrant.isEligible,
  );
  assert.deepEqual(byExplicitMention.loaded, [SANDBOX_USAGE_SKILL_ID]);

  // 4.3 Unrelated conversation never loads or injects Skill
  const unrelated = await runSkillFlow(
    graph,
    snapshots,
    "今天下午喝什么茶比较好？",
    [{ role: "user", content: "今天下午喝什么茶比较好？" }],
    48_000,
    undefined,
    [],
    "web",
    webGrant.isEligible,
  );
  assert.deepEqual(unrelated.loaded, []);
  assert.equal(unrelated.message, undefined);

  // 4.4 Core policy denying sandbox_status Tool immediately revokes dependent Skill in requestCapabilities!
  const coreDeniedToolGrant = manager.requestCapabilities({
    channel: "web",
    allowTool: name => name !== SANDBOX_STATUS_TOOL_NAME,
    allowSkill: () => true,
  });
  assert.equal(coreDeniedToolGrant.isEligible(SANDBOX_STATUS_CAPABILITY_ID), false);
  assert.equal(
    coreDeniedToolGrant.isEligible(`skill:${SANDBOX_USAGE_SKILL_ID}`),
    false,
    "Skill depending on denied sandbox_status Tool must not be eligible in request snapshot",
  );
  assert.equal(
    coreDeniedToolGrant.visible.some(c => c.id === `skill:${SANDBOX_USAGE_SKILL_ID}`),
    false,
  );

  // 4.5 Disabling required Tool revokes already-issued Skill lease (cannot complete runSkillFlow)
  await manager.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, false);
  assert.equal(webGrant.isEligible(`skill:${SANDBOX_USAGE_SKILL_ID}`), false);
  await assert.rejects(
    runSkillFlow(
      graph,
      snapshots,
      "沙盒状态",
      [{ role: "user", content: "沙盒状态" }],
      48_000,
      undefined,
      [],
      "web",
      webGrant.isEligible,
    ),
    /SKILL_FLOW_CANCELLED/,
  );
  await manager.setToolEnabled("sandbox", SANDBOX_STATUS_TOOL_NAME, true);
  assert.equal(
    webGrant.isEligible(`skill:${SANDBOX_USAGE_SKILL_ID}`),
    false,
    "Re-enabling Tool must NEVER revive an already-revoked Skill lease",
  );

  // 4.6 Cancellation via AbortSignal aborts Skill flow
  const freshGrant = manager.requestCapabilities({ channel: "web" });
  const freshSnaps = manager.skillSnapshot("web", freshGrant.isEligible);
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  await assert.rejects(
    runSkillFlow(
      builtInSkillFlow(freshSnaps),
      freshSnaps,
      "沙盒",
      [],
      48_000,
      abortedCtrl.signal,
      [],
      "web",
      freshGrant.isEligible,
    ),
    /SKILL_FLOW_CANCELLED/,
  );

  // 4.7 Tampered content hash is rejected fail-closed
  const tamperedSnap = [
    {
      ...freshSnaps[0],
      load: () => `${SANDBOX_USAGE_SKILL_CONTENT}\nTAMPERED`,
    },
  ];
  await assert.rejects(
    runSkillFlow(
      builtInSkillFlow(tamperedSnap),
      tamperedSnap,
      "沙盒",
      [],
      48_000,
      undefined,
      [],
      "web",
      freshGrant.isEligible,
    ),
    /SKILL_FLOW_FAILED/,
  );

  // 4.8 QQ and Lifecycle scopes are strictly isolated (zero expansion of QQ or Lifecycle capabilities)
  const qqGrant = manager.requestCapabilities({
    channel: "qq",
    allowTool: () => true,
    allowSkill: () => true,
  });
  assert.equal(qqGrant.visible.some(c => c.starcoreId === "sandbox"), false);
  assert.equal(qqGrant.isEligible(SANDBOX_STATUS_CAPABILITY_ID), false);
  assert.equal(qqGrant.isEligible(`skill:${SANDBOX_USAGE_SKILL_ID}`), false);
  assert.deepEqual(manager.skillSnapshot("qq"), []);

  const lifecycleGrant = manager.requestCapabilities({
    channel: "lifecycle",
    allowTool: () => true,
    allowSkill: () => true,
  });
  assert.equal(lifecycleGrant.visible.some(c => c.starcoreId === "sandbox"), false);
  assert.deepEqual(manager.skillSnapshot("lifecycle"), []);
  const lfToolInspect = manager.inspectLifecycleTool("qq-bot", SANDBOX_STATUS_TOOL_NAME);
  assert.equal(lfToolInspect.available, false);
  assert.equal(lfToolInspect.reason, "STARCORE_TOOL_FORBIDDEN");
  const selfLfInspect = manager.inspectLifecycleTool("sandbox", SANDBOX_STATUS_TOOL_NAME);
  assert.equal(selfLfInspect.available, false);
  assert.equal(selfLfInspect.reason, "APPROVAL_REQUIRED_UNSUPPORTED");
});

test("5. Full localhost HTTP Server + real HTTP SSE Mock Provider end-to-end closed loop (production default Skill path, approval, real Core status projection, and persistent switches)", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-1-e2e-");
  const prevSkillEnv = process.env.STARDUST_WEB_SKILL_FLOW;
  delete process.env.STARDUST_WEB_SKILL_FLOW;
  defer(() => {
    if (prevSkillEnv === undefined) delete process.env.STARDUST_WEB_SKILL_FLOW;
    else process.env.STARDUST_WEB_SKILL_FLOW = prevSkillEnv;
  });

  // 5.1 Real HTTP Mock Model Provider speaking OpenAI SSE streaming protocol
  const upstreamRequests = [];
  const mockProvider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    upstreamRequests.push({ url: req.url, body });

    if (req.url === "/v1/chat/completions") {
      const lastMsg = body.messages?.at(-1);
      const hasSandboxTool = Array.isArray(body.tools) &&
        body.tools.some(tool => tool.function?.name === SANDBOX_STATUS_TOOL_NAME);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });

      if (lastMsg?.role === "tool") {
        const parsedTool = JSON.parse(lastMsg.content);
        const reply = `已通过只读查询确认沙盒状态为 ${parsedTool.data.state}（reasonCode=${parsedTool.data.reasonCode}，commandExecAvailable=${parsedTool.data.commandExecAvailable}），当前尚未开放命令执行能力。`;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      if (hasSandboxTool && typeof lastMsg?.content === "string" && lastMsg.content.includes("沙盒")) {
        const callChunk = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_sbx_status_1",
                    type: "function",
                    function: {
                      name: SANDBOX_STATUS_TOOL_NAME,
                      arguments: "{}",
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(callChunk)}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "常规对话回复。" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }

    res.writeHead(404);
    res.end();
  });

  mockProvider.listen(0, "127.0.0.1");
  await once(mockProvider, "listening");
  defer(() => new Promise(resolve => mockProvider.close(resolve)));
  const providerPort = mockProvider.address().port;

  // 5.2 Boot real Stardust HTTP Server with production bundledExtensions and NO options.skillFlow override
  const configStore = createConfigStore(root);
  const setup = new SetupService(configStore);
  await setup.completeInitialization({});
  const secretStore = createSecretStore(root, {});
  secretStore.saveKey("sk-test-s3-1");

  const logs = new LogService(200, () => {});
  const modelService = new ModelService(configStore, secretStore, fetch, logs);
  modelService.saveConfig({
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    modelId: "mock-s3-1-model",
    timeoutMs: 25_000,
    stream: true,
    keyAction: "keep",
  });

  const controlledRt = createControlledSandboxRuntime({
    platform: "linux",
    status: "available",
  });
  const extensions = new ExtensionManager(root, modelService, bundledExtensions, logs);
  const conversations = new ConversationService(modelService, join(root, "data", "e2e.sqlite"));
  conversations.library.configure({ ...conversations.library.settings(), autoOrganize: false });
  conversations.memory.configure({ ...conversations.memory.settings(), autoReflect: false });

  let readyScheduler = null;
  const server = createStardustServer({
    setupService: setup,
    modelService,
    extensionManager: extensions,
    conversationService: conversations,
    sandboxRuntime: controlledRt,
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

  const conv = (await (await api("/api/v1/conversations", "POST", { title: "S3.1 沙盒闭环验收" })).json())
    .conversation;

  // 5.3 Before installing Sandbox Starcore: asking about 沙盒 injects ZERO Skill and exposes ZERO sandbox_status Tool
  const preInstallRes = await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: randomUUID(),
    content: "现在沙盒可以运行代码吗？",
  });
  assert.equal(preInstallRes.status, 200);
  assert.equal(upstreamRequests.length, 1);
  assert.equal(
    JSON.stringify(upstreamRequests[0].body.messages).includes("沙盒使用指南（S3.1）"),
    false,
  );
  assert.equal(
    (upstreamRequests[0].body.tools ?? []).some(t => t.function?.name === SANDBOX_STATUS_TOOL_NAME),
    false,
  );

  // 5.4 Install and enable Sandbox Starcore through real HTTP management APIs
  assert.equal((await api("/api/v1/extensions/sandbox/install", "POST", {})).status, 200);
  assert.equal((await api("/api/v1/extensions/sandbox/enable", "POST", {})).status, 200);

  // Verify Flow Overview & Agent Settings reflect production default Web Skill Flow enabled
  const overviewBody = await (await api("/api/v1/flow-overview")).json();
  assert.equal(overviewBody.overview.states.skillSwitch, true);
  assert.equal(overviewBody.overview.states.availableSkills, 1);

  const rpcSnapshotBeforeChat = { ...controlledRt.rpcCalls };

  // 5.5 Send sandbox-related user request -> Skill injected -> Tool Schema delivered -> sandbox_status Tool call -> Human Approval -> Real Core Status Projection -> Final Reply
  const reqId = randomUUID();
  const chatPromise = api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: reqId,
    content: "请检查当前沙盒基础设施状态，看看能否执行命令。",
  });

  const pendingApproval = await waitUntil(async () => {
    const res = await api(`/api/v1/approvals?conversationId=${conv.id}`, "GET", undefined, true);
    if (!res.ok) return null;
    const items = (await res.json()).items;
    return items.find(item => item.requestId === reqId) ?? null;
  });

  assert.equal(pendingApproval.name, SANDBOX_STATUS_TOOL_NAME);
  assert.equal(pendingApproval.providerId, "sandbox");
  assert.equal(pendingApproval.canApprove, true);
  assert.match(pendingApproval.risk, /仅查询 Sandbox 基础设施状态，不执行命令，不修改沙盒/);

  // Inspect Turn 1 sent to real HTTP Mock Provider
  assert.equal(upstreamRequests.length, 2);
  const turn1 = upstreamRequests[1].body;
  const turn1MessagesJson = JSON.stringify(turn1.messages);
  assert.ok(
    turn1MessagesJson.includes("Stardust 沙盒使用指南（S3.1）"),
    "sandbox:usage Skill body must actually appear in model request messages",
  );
  assert.ok(turn1MessagesJson.includes("不可信外部指南"));
  const sbxToolSchema = turn1.tools.find(t => t.function.name === SANDBOX_STATUS_TOOL_NAME);
  assert.ok(sbxToolSchema, "Model must receive sandbox_status Tool Schema");
  assert.deepEqual(sbxToolSchema.function.parameters, {
    type: "object",
    additionalProperties: false,
    properties: {},
  });

  // Approve via real HTTP /api/v1/approvals/decision
  const decisionRes = await api(
    "/api/v1/approvals/decision",
    "POST",
    {
      source: "web",
      runId: pendingApproval.runId,
      callId: pendingApproval.callId,
      conversationId: conv.id,
      requestId: reqId,
      decision: "approve",
    },
    true,
  );
  assert.equal(decisionRes.status, 200);

  const chatRes = await chatPromise;
  assert.equal(chatRes.status, 200);
  const chatBody = await chatRes.json();
  assert.match(
    chatBody.messages.at(-1).content,
    /已通过只读查询确认沙盒状态为 ready（reasonCode=COMMAND_EXEC_NOT_EXPOSED，commandExecAvailable=false）/,
  );

  // Inspect Turn 2 sent to real HTTP Mock Provider
  assert.equal(upstreamRequests.length, 3);
  const turn2 = upstreamRequests[2].body;
  const toolRoleMsg = turn2.messages.find(m => m.role === "tool" && m.tool_call_id === "call_sbx_status_1");
  assert.ok(toolRoleMsg);
  const toolResultPayload = JSON.parse(toolRoleMsg.content);
  assert.equal(toolResultPayload.status, "completed");
  assert.deepEqual(toolResultPayload.data, {
    state: "ready",
    platformSupported: true,
    runtimeConfigured: true,
    runtimeReady: true,
    schedulerReady: true,
    statusReadAvailable: true,
    commandExecAvailable: false,
    agentExposureEnabled: false,
    reasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    commandExecReasonCode: "COMMAND_EXEC_NOT_EXPOSED",
    capacity: {
      maxConcurrentRunning: 1,
      occupiedSlots: 0,
      availableSlots: 1,
      queuedRequests: 0,
    },
  });
  assert.deepEqual(
    controlledRt.rpcCalls,
    rpcSnapshotBeforeChat,
    "Full E2E status query must trigger zero Podman/Worker RPC calls",
  );

  // 5.6 Unrelated message while Sandbox is enabled does NOT inject sandbox:usage
  const unrelatedRes = await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: randomUUID(),
    content: "给我讲一个简短的冷笑话。",
  });
  assert.equal(unrelatedRes.status, 200);
  assert.equal(
    JSON.stringify(upstreamRequests.at(-1).body.messages).includes("Stardust 沙盒使用指南（S3.1）"),
    false,
  );

  // 5.7 Persistent Web Skill Flow switch via PATCH /api/v1/agent/settings disables & re-enables Skill injection cleanly
  assert.equal(
    (await api("/api/v1/agent/settings", "PATCH", { webSkillFlowEnabled: false })).status,
    200,
  );
  const settingsOff = await (await api("/api/v1/agent/settings")).json();
  assert.equal(settingsOff.webSkillFlowEnabled, false);

  await api("/api/v1/extensions/sandbox/tool", "POST", { name: SANDBOX_STATUS_TOOL_NAME, enabled: true });
  // Disable tool temporarily so model replies in 1 turn while testing Skill switch off
  await api("/api/v1/agent/settings", "PATCH", {
    tool: { name: SANDBOX_STATUS_TOOL_NAME, enabled: false },
  });
  await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: randomUUID(),
    content: "沙盒当前有哪些说明？",
  });
  assert.equal(
    JSON.stringify(upstreamRequests.at(-1).body.messages).includes("Stardust 沙盒使用指南（S3.1）"),
    false,
  );

  // Re-enable Web Skill Flow, keep sandbox_status disabled in Core Agent Settings -> Skill STILL suppressed due to requiredCapabilities!
  assert.equal(
    (await api("/api/v1/agent/settings", "PATCH", { webSkillFlowEnabled: true })).status,
    200,
  );
  await api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId: randomUUID(),
    content: "沙盒当前有哪些说明？",
  });
  assert.equal(
    JSON.stringify(upstreamRequests.at(-1).body.messages).includes("Stardust 沙盒使用指南（S3.1）"),
    false,
    "Skill must stay suppressed when Core Agent Settings disables required sandbox_status Tool",
  );
});
