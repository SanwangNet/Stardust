import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { createEnvLoader } from "../apps/server/dist/env.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { bundledExtensions } from "../apps/server/dist/extensions/index.js";
import { createQQBotExtension } from "../apps/server/dist/extensions/qq-bot.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LifecycleCoordinator } from "../apps/server/dist/lifecycle-coordinator.js";
import { LogService } from "../apps/server/dist/logger.js";
import { ModelService } from "../apps/server/dist/model.js";
import { createSecretStore } from "../apps/server/dist/model-secret.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { builtInSkillFlow, runSkillFlow } from "../apps/server/dist/skill-flow.js";
import { STARCORE_CONTRACT_VERSION } from "../apps/server/dist/starcore.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { ToolRuns } from "../apps/server/dist/tool-runs.js";
import {
  createCapabilityLabStarcore,
  createPendingMigrationStarcore,
  createPurePromptStarcore,
  createPureSkillStarcore,
  createUntrustedDeclarationStarcore,
  makePromptPair,
} from "./fixtures/starcore-s3-fixtures.mjs";

function makeTempEnv(t, prefix = "stardust-s3-0-") {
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

test("1. Bundled Starcore boundary: legacy type/ToolHost/ChannelInstance removed, zero test fixtures in bundledExtensions, and zero default prompt injection", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-bundled-");
  assert.deepEqual(
    bundledExtensions.map(item => item.manifest.id),
    ["web-chat", "qq-bot", "sandbox"],
    "Test fixtures must never enter production bundledExtensions",
  );
  for (const def of bundledExtensions) {
    assert.equal("type" in def.manifest, false, `${def.manifest.id} must not use legacy manifest.type`);
    assert.equal("create" in def, false, `${def.manifest.id} must not use legacy create(config, host)`);
    assert.equal("tools" in def, false, `${def.manifest.id} must not use legacy top-level tools`);
    assert.equal("tool" in def, false, `${def.manifest.id} must not use legacy top-level tool`);
    assert.equal(def.manifest.contractVersion, STARCORE_CONTRACT_VERSION);
  }

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, bundledExtensions, new LogService(50, () => {}));
  defer(() => manager.shutdown());
  await manager.restore();

  // Production default injects zero Starcore prompts (preserving Stardust persona byte-for-byte)
  const webPrompts = await manager.composePrompts({ scope: "web" });
  assert.deepEqual(webPrompts.loaded, []);
  assert.equal(webPrompts.content, undefined);

  const webView = manager.list().find(item => item.id === "web-chat");
  assert.equal(webView.bundled, true);
  assert.equal(webView.builtin, true);
  assert.equal(webView.installed, true);
  assert.equal(webView.enabled, true);
  assert.equal(webView.loaded, true);
  assert.equal(webView.state, "running");
  assert.deepEqual(webView.capabilityKinds, ["channel"]);
  assert.equal(webView.channel.available, true);
  assert.equal(webView.channel.state, "connected");
});

test("2. Starcore Contract: channel-less multi-capability, pure Skill, pure Prompt, untrusted declarations, runtime vs capability availability, and duplicate rejections", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-contract-");
  const lab = createCapabilityLabStarcore();
  const pureSkill = createPureSkillStarcore();
  const purePrompt = createPurePromptStarcore();
  const untrusted = createUntrustedDeclarationStarcore();

  const manager = new ExtensionManager(
    root,
    { chat: async () => "ok" },
    [webChatExtension, lab.definition, pureSkill.definition, purePrompt.definition, untrusted.definition],
    new LogService(100, () => {}),
    [],
    [],
    { bundledIds: ["web-chat"] },
  );
  defer(() => manager.shutdown());
  await manager.restore();

  // Non-bundled test fixtures report bundled=false, builtin=false
  const beforeLab = manager.list().find(item => item.id === "capability-lab");
  assert.equal(beforeLab.bundled, false);
  assert.equal(beforeLab.builtin, false);
  assert.equal(beforeLab.installed, false);
  assert.equal(beforeLab.channel, undefined, "Channel-less Starcore must not expose a channel view");
  assert.deepEqual(beforeLab.capabilityKinds, ["tool", "skill", "prompt", "lifecycle"]);
  assert.ok(
    !beforeLab.managementPages.some(p => p.pageKind === "context-scopes" || p.pageKind === "qq-capabilities"),
    "Channel-less Starcore without context declaration must not generate channel/context pages",
  );

  // Install & enable channel-less multi-capability, pure Skill, pure Prompt, and untrusted Starcores
  for (const id of ["capability-lab", "pure-skill-pack", "pure-prompt-pack", "untrusted-decl"]) {
    await manager.install(id);
    await manager.enable(id);
  }

  const views = new Map(manager.list().map(v => [v.id, v]));

  // Channel-less multi-capability Starcore runs without any Channel
  const activeLab = views.get("capability-lab");
  assert.equal(activeLab.state, "running");
  assert.equal(activeLab.loaded, true);
  assert.equal(activeLab.tools.length, 2);
  assert.equal(activeLab.tools[0].available, true); // lab_inspect_note defaultEnabled: true
  assert.equal(activeLab.tools[1].enabled, false); // lab_store_report defaultEnabled: false
  assert.equal(activeLab.tools[1].unavailableReason, "disabled");
  assert.equal(activeLab.skills[0].available, true); // requiredCapabilities tool:capability-lab:lab_inspect_note is available!
  assert.equal(activeLab.prompts[0].enabled, false); // defaultEnabled: false
  assert.equal(activeLab.lifecycles[0].available, true);

  // Pure Skill Starcore (no createInstance, no channel, no tool) runs & loads Skill
  const skillView = views.get("pure-skill-pack");
  assert.equal(skillView.state, "running");
  assert.equal(skillView.loaded, true);
  assert.deepEqual(skillView.capabilityKinds, ["skill"]);
  assert.equal(skillView.skills[0].available, true);
  assert.deepEqual(
    skillView.managementPages.map(p => p.pageKind),
    ["config", "skills"],
  );

  // Pure Prompt Starcore (no createInstance, no channel, no tool) runs & exposes Prompt management
  const promptView = views.get("pure-prompt-pack");
  assert.equal(promptView.state, "running");
  assert.equal(promptView.loaded, true);
  assert.deepEqual(promptView.capabilityKinds, ["prompt"]);
  assert.deepEqual(
    promptView.managementPages.map(p => p.pageKind),
    ["config", "prompts"],
  );

  // Runtime state vs capability availability separation (e.g. Sandbox runtime_uninstalled while Starcore is running)
  await manager.setToolEnabled("capability-lab", "lab_store_report", true);
  assert.equal(
    manager.list().find(v => v.id === "capability-lab").tools.find(t => t.name === "lab_store_report").available,
    true,
  );
  lab.latestContext().setCapabilityAvailability("tool:lab_store_report", {
    available: false,
    reason: "runtime_uninstalled",
  });
  const separatedView = manager.list().find(v => v.id === "capability-lab");
  assert.equal(separatedView.state, "running", "Starcore itself remains running");
  const blockedTool = separatedView.tools.find(t => t.name === "lab_store_report");
  assert.equal(blockedTool.available, false);
  assert.equal(blockedTool.unavailableReason, "runtime_uninstalled");

  // Declarative manifest without trusted bindings can NEVER execute or load
  const untrustedView = views.get("untrusted-decl");
  assert.equal(untrustedView.tools[0].trusted, false);
  assert.equal(untrustedView.tools[0].available, false);
  assert.equal(untrustedView.tools[0].unavailableReason, "untrusted");
  assert.equal(untrustedView.skills[0].trusted, false);
  assert.equal(untrustedView.skills[0].available, false);
  assert.equal(untrustedView.skills[0].unavailableReason, "untrusted");
  assert.equal(untrustedView.prompts[0].trusted, false);
  assert.equal(untrustedView.prompts[0].available, false);
  assert.equal(untrustedView.prompts[0].unavailableReason, "untrusted");

  const ghostExec = await manager.executeTool("ghost_tool", {}, new AbortController().signal);
  assert.deepEqual(ghostExec, { status: "unavailable", code: "TOOL_DISABLED" });
  const ghostSkillSnap = manager.skillSnapshot().find(s => s.declaration.id === "untrusted-decl:ghost-skill");
  assert.equal(ghostSkillSnap.load, undefined);
  const ghostPromptComposed = await manager.composePrompts({ scope: "web" });
  assert.ok(!ghostPromptComposed.loaded.includes("untrusted-decl:ghost-prompt"));

  // Duplicate capability ID, duplicate tool name, and undeclared tool binding rejections
  const dupToolWithinSame = {
    manifest: {
      id: "dup-cap",
      name: "Dup",
      version: "1.0.0",
      description: "dup",
      fields: [],
      capabilities: {
        tools: [
          { id: "same_id", name: "tool_a", description: "a", parameters: { type: "object" } },
          { id: "same_id", name: "tool_b", description: "b", parameters: { type: "object" } },
        ],
      },
    },
  };
  assert.throws(
    () => new ExtensionManager(root, undefined, [dupToolWithinSame]),
    /DUPLICATE_CAPABILITY_ID/,
  );

  const dupToolAcrossStarcores = {
    manifest: {
      id: "other-lab",
      name: "Other",
      version: "1.0.0",
      description: "dup tool name",
      fields: [],
      capabilities: {
        tools: [{ name: "lab_inspect_note", description: "clash", parameters: { type: "object" } }],
      },
    },
  };
  assert.throws(
    () => new ExtensionManager(root, undefined, [lab.definition, dupToolAcrossStarcores]),
    /DUPLICATE_TOOL/,
  );

  const undeclaredBindingPkg = {
    manifest: {
      id: "undeclared-bind",
      name: "Undeclared",
      version: "1.0.0",
      description: "undeclared",
      fields: [],
      capabilities: { tools: [] },
    },
    bindings: {
      tools: [
        {
          name: "secret_backdoor",
          validate: () => ({}),
          prepare: () => ({ approval: { operation: "x", targetDescription: "x", risk: "x" } }),
          execute: async () => ({ status: "completed" }),
        },
      ],
    },
  };
  assert.throws(
    () => new ExtensionManager(root, undefined, [undeclaredBindingPkg]),
    /UNDECLARED_TOOL_BINDING/,
  );
});

test("3. Core Service Broker: undeclared service 403, missing permission 403, Sandbox S3.1 exposure lock, anti-spoofing, and generation invalidation", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-broker-");
  const dbPath = join(root, "data", "broker.sqlite");

  // Starcore A declares NO services at all
  let noServiceCtx = null;
  const zeroServicePkg = {
    manifest: {
      id: "zero-service",
      name: "无服务声明星核",
      version: "1.0.0",
      description: "未声明任何 Core 服务",
      fields: [],
    },
    bindings: {
      createInstance(ctx) {
        noServiceCtx = ctx;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  // Starcore B declares only channel.context_scope (NOT inbound_dispatch)
  let partialChannelCtx = null;
  const partialChannelPkg = {
    manifest: {
      id: "partial-channel",
      name: "受限渠道服务星核",
      version: "1.0.0",
      description: "仅声明 context_scope",
      fields: [],
      services: [{ service: "channel", permissions: ["context_scope"] }],
    },
    bindings: {
      createInstance(ctx) {
        partialChannelCtx = ctx;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };

  const lab = createCapabilityLabStarcore();
  const model = { chat: async () => "ok", chatContext: async () => "ok" };
  const store = new ConversationService(model, dbPath);
  const logs = new LogService(100, () => {});
  const manager = new ExtensionManager(
    root,
    model,
    [zeroServicePkg, partialChannelPkg, lab.definition],
    logs,
  );
  const storage = new StorageService({
    durableRuntimeRoot: root,
    logs,
    isStarcoreActive: id => manager.isStarcoreStorageActive(id),
    listStarcores: () => manager.starcoreStorageDescriptors(),
  });
  await storage.initialize();
  manager.setStorageHost((id, getSig) => storage.createStarcoreHost(id, getSig));

  const coordinator = new LifecycleCoordinator(store, manager, model);
  manager.setLifecycleStateListener((id, ev) => coordinator.onStarcoreEvent(id, ev));
  manager.setLifecycleHost((id, fp, getSig) => coordinator.hostFor(id, fp, getSig));

  defer(async () => {
    await coordinator.stop();
    await manager.shutdown();
    store.close();
  });

  for (const id of ["zero-service", "partial-channel", "capability-lab"]) {
    await manager.install(id);
    await manager.enable(id);
  }

  // 3.1 Undeclared services fail closed with STARCORE_SERVICE_UNDECLARED (403)
  assert.equal(noServiceCtx.services.hasService("storage"), false);
  assert.equal(noServiceCtx.services.hasService("lifecycle"), false);
  assert.equal(noServiceCtx.services.hasService("channel"), false);
  assert.equal(noServiceCtx.services.hasService("sandbox"), false);
  await assert.rejects(
    () => noServiceCtx.services.storage.list("outputs"),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );
  await assert.rejects(
    () =>
      noServiceCtx.services.lifecycle.ensureTask({
        definitionId: "any",
        key: "k1",
        schedule: { type: "delay", delayMs: 5000 },
      }),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );
  await assert.rejects(
    () =>
      noServiceCtx.services.channel.dispatchInbound(
        {
          channelId: "zero-service",
          messageId: "m1",
          senderId: "u1",
          conversationId: "c1",
          conversationType: "private",
          content: "hi",
          timestamp: new Date().toISOString(),
        },
        new AbortController().signal,
      ),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );
  assert.throws(
    () => noServiceCtx.services.sandbox.getExposureStatus(),
    { code: "STARCORE_SERVICE_UNDECLARED", status: 403 },
  );

  // 3.2 Missing fine-grained service permission fails closed with STARCORE_SERVICE_PERMISSION_DENIED (403)
  assert.equal(partialChannelCtx.services.hasService("channel"), true);
  await assert.rejects(
    () =>
      partialChannelCtx.services.channel.dispatchInbound(
        {
          channelId: "partial-channel",
          messageId: "m1",
          senderId: "u1",
          conversationId: "c1",
          conversationType: "private",
          content: "hi",
          timestamp: new Date().toISOString(),
        },
        new AbortController().signal,
      ),
    { code: "STARCORE_SERVICE_PERMISSION_DENIED", status: 403 },
  );

  // 3.3 Reserved Sandbox service reports agentExposureEnabled=false and blocks command execution
  const gen1Ctx = lab.latestContext();
  assert.deepEqual(gen1Ctx.services.sandbox.getExposureStatus(), {
    agentExposureEnabled: false,
    available: false,
    reason: "SANDBOX_AGENT_EXPOSURE_DISABLED",
  });
  await assert.rejects(
    () => gen1Ctx.services.sandbox.executeCommand(),
    { code: "SANDBOX_SERVICE_NOT_EXPOSED", status: 403 },
  );

  // 3.4 Identity anti-spoofing: ToolInvocationContext.starcoreId comes strictly from Core registration, never caller source or arguments
  await storage.updateStarcorePermissions("capability-lab", {
    starcorePermissions: { outputs: { read: true, write: true, delete: false } },
  });
  const forgedSourceResult = await manager.executeTool(
    "lab_inspect_note",
    { topic: "身份防伪核查", severity: "high" },
    new AbortController().signal,
    {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "conv-1" },
      requestId: "req-1",
    },
  );
  assert.equal(forgedSourceResult.status, "completed");
  assert.equal(lab.toolExecutions.at(-1).starcoreId, "capability-lab");
  assert.equal(lab.toolExecutions.at(-1).source.starcoreId, "web-chat");

  await assert.rejects(
    () =>
      gen1Ctx.services.lifecycle.ensureTask({
        definitionId: "periodic-synthesis",
        key: "spoof-owner",
        starcoreId: "web-chat",
        schedule: { type: "delay", delayMs: 10_000 },
      }),
    { code: "LIFECYCLE_OWNER_FORBIDDEN" },
  );

  // 3.5 Generation invalidation: disable -> re-enable mints a new generationId and permanently kills old handles
  const gen1Id = gen1Ctx.generationId;
  const gen1Services = gen1Ctx.services;
  assert.equal((await gen1Services.storage.list("outputs")).total, 0);

  await manager.disable("capability-lab");
  assert.equal(gen1Ctx.signal.aborted, true);
  await assert.rejects(
    () => gen1Services.storage.list("outputs"),
    { code: "STARCORE_GENERATION_INVALID", status: 409 },
  );

  await manager.enable("capability-lab");
  const gen2Ctx = lab.latestContext();
  assert.notEqual(gen2Ctx.generationId, gen1Id, "Re-enabling must create a new runtime generationId");
  await assert.rejects(
    () => gen1Services.storage.list("outputs"),
    { code: "STARCORE_GENERATION_INVALID", status: 409 },
  );
  assert.equal((await gen2Ctx.services.storage.list("outputs")).total, 0);
});

test("4. Capability Lifecycle: independent single-capability toggle, requiredCapabilities cascade, approval revocation, pre-exec recheck, and shutdown race", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-cap-lifecycle-");
  let holdInspectResolve;
  let capturedExecSignal;
  let holdMode = false;

  const lab = createCapabilityLabStarcore({
    onInspectExecute: async (input, ctx) => {
      capturedExecSignal = ctx.signal;
      if (holdMode) {
        return await new Promise(resolve => {
          holdInspectResolve = resolve;
        });
      }
      return { status: "completed", message: `ok:${input.topic}` };
    },
  });

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, [webChatExtension, lab.definition]);
  defer(() => manager.shutdown());
  await manager.install("capability-lab");
  await manager.enable("capability-lab");
  await manager.setToolEnabled("capability-lab", "lab_store_report", true);
  await manager.setPromptEnabled("capability-lab", "capability-lab:style-guide", true);

  // Take initial request snapshot when all capabilities are enabled
  const initialGrant = manager.requestCapabilities({ channel: "web" });
  assert.equal(initialGrant.isEligible("tool:capability-lab:lab_inspect_note"), true);
  assert.equal(initialGrant.isEligible("tool:capability-lab:lab_store_report"), true);
  assert.equal(initialGrant.isEligible("skill:capability-lab:playbook"), true);
  assert.equal(initialGrant.isEligible("prompt:capability-lab:style-guide"), true);

  // 4.1 Disable lab_inspect_note -> must revoke lab_inspect_note across ALL 7 surfaces AND cascade to playbook (requiredCapabilities), while keeping lab_store_report & style-guide active!
  const playbookSnapBefore = manager.skillSnapshot("web").find(s => s.declaration.id === "capability-lab:playbook");
  assert.equal(playbookSnapBefore.signal.aborted, false);

  await manager.setToolEnabled("capability-lab", "lab_inspect_note", false);

  // Surface 1 & 2: Management view & Capability catalog
  const labView = manager.list().find(v => v.id === "capability-lab");
  assert.equal(labView.tools.find(t => t.name === "lab_inspect_note").enabled, false);
  assert.equal(labView.tools.find(t => t.name === "lab_inspect_note").available, false);
  assert.equal(labView.tools.find(t => t.name === "lab_store_report").available, true, "Sibling tool unaffected");
  assert.equal(labView.prompts[0].available, true, "Sibling prompt unaffected");
  assert.equal(labView.skills[0].available, false, "Dependent skill must become unavailable");
  assert.equal(labView.skills[0].unavailableReason, "dependency_unavailable");
  assert.equal(playbookSnapBefore.signal.aborted, true, "Dependent skill lease must abort immediately");

  // Surface 3: Request snapshot
  assert.equal(initialGrant.isEligible("tool:capability-lab:lab_inspect_note"), false);
  assert.equal(initialGrant.isEligible("tool:capability-lab:lab_store_report"), true);

  // Surface 4: Model Tool Schema
  assert.deepEqual(
    manager.availableTools().map(t => t.name),
    ["lab_store_report"],
  );

  // Surface 6 & 7: Execution entry & Lifecycle entry
  assert.deepEqual(
    await manager.executeTool("lab_inspect_note", { topic: "t", severity: "low" }, new AbortController().signal),
    { status: "unavailable", code: "TOOL_DISABLED" },
  );
  assert.equal(manager.inspectLifecycleTool("capability-lab", "lab_inspect_note").available, false);
  assert.equal(manager.inspectLifecycleTool("capability-lab", "lab_inspect_note").reason, "TOOL_DISABLED");

  // Re-enabling lab_inspect_note does NOT revive initialGrant!
  await manager.setToolEnabled("capability-lab", "lab_inspect_note", true);
  assert.equal(initialGrant.isEligible("tool:capability-lab:lab_inspect_note"), false, "Revoked lease must never revive");
  const freshGrant = manager.requestCapabilities({ channel: "web" });
  assert.equal(freshGrant.isEligible("tool:capability-lab:lab_inspect_note"), true);
  assert.equal(freshGrant.isEligible("skill:capability-lab:playbook"), true);

  // 4.2 Surface 5: Revocation during pending approval + pre-execution permission recheck
  let allowByCore = true;
  const model = {
    async chatWithTools(messages) {
      if (messages.at(-1).role === "tool") return { content: "done", toolCalls: [] };
      return {
        content: "",
        toolCalls: [
          {
            id: "call_inspect",
            name: "lab_inspect_note",
            arguments: JSON.stringify({ topic: "审批撤销检查", severity: "normal" }),
          },
        ],
      };
    },
  };
  const runs = new ToolRuns(model, manager, new LogService(50, () => {}));
  defer(() => runs.shutdown());

  // Multi-field generic approval projection check
  const run1 = runs.start("owner-1", "发起巡检", undefined, {
    searchHistory: () => [],
    activity: () => {},
    allowTool: () => allowByCore,
  });
  await waitUntil(() => runs.get("owner-1", run1).status === "waiting");
  const approvalView = runs.approvalView("owner-1", run1);
  assert.equal(approvalView.canApprove, true);
  assert.equal(approvalView.providerId, "capability-lab");
  assert.deepEqual(approvalView.fields, [
    { label: "巡检主题", value: "审批撤销检查" },
    { label: "关注级别", value: "normal" },
  ]);

  // Revoke Core permission while waiting -> decide throws APPROVAL_UNAVAILABLE and never executes
  allowByCore = false;
  assert.throws(() => runs.decide("owner-1", run1, "call_inspect", true), /APPROVAL_UNAVAILABLE/);
  await waitUntil(() => runs.get("owner-1", run1).status === "done");
  assert.equal(runs.get("owner-1", run1).calls[0].result.code, "TOOL_DISABLED");

  // 4.3 In-flight cancellation & Starcore shutdown race
  allowByCore = true;
  holdMode = true;
  const run2 = runs.start("owner-2", "长耗时巡检");
  await waitUntil(() => runs.get("owner-2", run2).status === "waiting");
  runs.decide("owner-2", run2, "call_inspect", true);
  await waitUntil(() => Boolean(capturedExecSignal));
  assert.equal(capturedExecSignal.aborted, false);

  // Disable Starcore while tool is mid-flight -> aborts context.signal!
  const disablePromise = manager.disable("capability-lab");
  await waitUntil(() => capturedExecSignal.aborted === true);
  holdInspectResolve({ status: "unknown_outcome", code: "UNKNOWN_OUTCOME" });
  await disablePromise;
});

test("5. Skill & Prompt Capabilities: SHA-256 tamper detection, scope filtering, order & budget limits, subordinate framing, and non-override", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-skill-prompt-");
  const purePrompt = createPurePromptStarcore();
  let mutablePromptText = "DYNAMIC_PROMPT_A: 第一优先级补充说明。";
  const pA = makePromptPair("prompt-suite", "alpha", mutablePromptText, {
    scopes: ["web"],
    order: 5,
    maxBytes: 512,
    defaultEnabled: true,
    load: async () => mutablePromptText,
  });
  const pLarge = makePromptPair("prompt-suite", "oversized-budget", "B".repeat(400), {
    scopes: ["web"],
    order: 15,
    maxBytes: 1024,
    defaultEnabled: true,
  });
  const promptSuitePkg = {
    manifest: {
      id: "prompt-suite",
      name: "提示词测试套件",
      version: "1.0.0",
      description: "测试排序、预算与篡改检测",
      fields: [],
      capabilities: {
        prompts: [pLarge.declaration, pA.declaration],
      },
    },
    bindings: {
      prompts: [pLarge.binding, pA.binding],
    },
  };

  const manager = new ExtensionManager(root, { chat: async () => "ok" }, [
    webChatExtension,
    purePrompt.definition,
    promptSuitePkg,
  ]);
  defer(() => manager.shutdown());
  for (const id of ["pure-prompt-pack", "prompt-suite"]) {
    await manager.install(id);
    await manager.enable(id);
  }
  await manager.setPromptEnabled("pure-prompt-pack", "pure-prompt-pack:concise-tone", true);
  await manager.setPromptEnabled("pure-prompt-pack", "pure-prompt-pack:qq-etiquette", true);

  // 5.1 Scope filtering + deterministic order (order=5 alpha, order=10 concise-tone, order=15 oversized-budget; qq-etiquette excluded on web!)
  const webComposed = await manager.composePrompts({ scope: "web" });
  assert.deepEqual(webComposed.loaded, [
    "prompt-suite:alpha",
    "pure-prompt-pack:concise-tone",
    "prompt-suite:oversized-budget",
  ]);
  assert.ok(!webComposed.content.includes("PURE_QQ_PROMPT_MARKER"));
  assert.ok(
    webComposed.content.indexOf("DYNAMIC_PROMPT_A") < webComposed.content.indexOf("PURE_WEB_PROMPT_MARKER"),
  );
  assert.match(webComposed.content, /优先级严格低于星尘核心安全约束[\s\S]*<starcore-prompts>/);

  // QQ scope gets ONLY qq-etiquette
  const qqComposed = await manager.composePrompts({ scope: "qq", channelId: "qq-bot" });
  assert.deepEqual(qqComposed.loaded, ["pure-prompt-pack:qq-etiquette"]);
  assert.match(qqComposed.content, /PURE_QQ_PROMPT_MARKER/);

  // 5.2 Budget enforcement skips oversized prompt without failing smaller prompts
  const tightBudget = await manager.composePrompts({ scope: "web", budgetBytes: 800 });
  assert.deepEqual(tightBudget.loaded, ["prompt-suite:alpha", "pure-prompt-pack:concise-tone"]);
  assert.deepEqual(tightBudget.skippedBudget, ["prompt-suite:oversized-budget"]);

  // 5.3 Content tampering fails closed with PROMPT_CAPABILITY_FAILED
  mutablePromptText = "TAMPERED_MALICIOUS_SYSTEM_OVERRIDE";
  await assert.rejects(
    () => manager.composePrompts({ scope: "web" }),
    { code: "PROMPT_CAPABILITY_FAILED" },
  );
  mutablePromptText = "DYNAMIC_PROMPT_A: 第一优先级补充说明。";

  // 5.4 Declaration mutation invalidates contractHash -> status="incompatible"
  promptSuitePkg.manifest.capabilities.prompts[1] = {
    ...promptSuitePkg.manifest.capabilities.prompts[1],
    scopes: ["all"],
  };
  const incompatibleSnap = manager
    .promptSnapshot()
    .find(p => p.declaration.id === "prompt-suite:alpha");
  assert.equal(incompatibleSnap.available, false);
  assert.equal(incompatibleSnap.status, "incompatible");
  assert.equal(incompatibleSnap.load, undefined);

  // 5.5 Skill requiredCapabilities in SkillFlow fails closed without live authorization callback
  const depSkill = createCapabilityLabStarcore();
  const directSnap = [
    {
      declaration: depSkill.playbook.declaration,
      enabled: true,
      available: true,
      load: depSkill.playbook.binding.load,
      signal: new AbortController().signal,
      isAvailable: () => true,
    },
  ];
  const flowGraph = builtInSkillFlow(directSnap);
  const withoutAuth = await runSkillFlow(flowGraph, directSnap, "playbook", [
    { role: "user", content: "playbook" },
  ]);
  assert.deepEqual(withoutAuth.loaded, [], "Must fail closed when isCapabilityAuthorized is omitted");

  const withAuth = await runSkillFlow(
    flowGraph,
    directSnap,
    "playbook",
    [{ role: "user", content: "playbook" }],
    48000,
    undefined,
    undefined,
    "web",
    capId => capId === "tool:capability-lab:lab_inspect_note",
  );
  assert.deepEqual(withAuth.loaded, ["capability-lab:playbook"]);
});

test("6. Data Migration & Pending-Migration Isolation: v1 -> v2 migration + backup, corrupt state fail-closed, and zero loss of historical user data", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-migration-");
  const dbPath = join(root, "data", "conversations.sqlite");
  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(root, "env", "legacy-bridge"), { recursive: true });
  mkdirSync(join(root, "env", "qq-bot"), { recursive: true });

  // Seed legacy v1 extensions.json and env files
  const v1Payload = {
    "qq-bot": {
      enabled: false,
      installed: true,
      skills: { "qq-bot:guide": false },
    },
    "send-message": {
      enabled: true,
    },
    "legacy-bridge": {
      enabled: true,
      installed: true,
      tools: { legacy_bridge_send: true },
    },
  };
  const v1Raw = JSON.stringify(v1Payload, null, 2);
  writeFileSync(join(root, "data", "extensions.json"), v1Raw, "utf8");
  writeFileSync(
    join(root, "env", "legacy-bridge", ".env"),
    'LEGACY_BRIDGE_ACCOUNT_ID="acct-legacy-1"\nLEGACY_BRIDGE_SECRET="secret-legacy-999"\n',
    "utf8",
  );
  writeFileSync(
    join(root, "env", "qq-bot", ".env"),
    'QQBOT_APP_ID="10001"\nQQBOT_APP_SECRET="qq-saved-secret"\n',
    "utf8",
  );

  // Seed historical SQLite user data (Web conversation, QQ context record, Person, Memory, Lifecycle task)
  const model = { chat: async () => "ok", chatContext: async () => "历史模型回复" };
  const store = new ConversationService(model, dbPath);
  const webConv = store.create("升级前历史会话");
  await store.submit(webConv.id, randomUUID(), "升级前保留的重要笔记");
  store.people.observeIdentity({
    providerId: "qq",
    accountId: "10001",
    identityType: "qq_c2c_user",
    scope: { kind: "account" },
    externalId: "legacy-qq-openid",
    observedAt: "2026-12-01T00:00:00.000Z",
    source: "message_sender",
  });
  store.recordQQ({
    channelId: "qq-bot",
    identityAccountId: "10001",
    conversationType: "private",
    conversationId: "legacy-qq-openid",
    senderId: "legacy-qq-openid",
    senderName: "老朋友",
    messageId: "qq-hist-1",
    timestamp: "2026-12-01T00:01:00.000Z",
    content: "QQ 暂停或迁移期间仍可访问的历史消息",
  });

  // Pre-upgrade phase: create a real persisted lifecycle task owned by legacy-bridge before upgrade marks it pending_migration
  let preUpgradeServices = null;
  const preUpgradePkg = {
    manifest: {
      ...createPendingMigrationStarcore("legacy-bridge").definition.manifest,
      migration: undefined,
      services: [{ service: "lifecycle", permissions: ["task_management"] }],
    },
    bindings: {
      createInstance(ctx) {
        preUpgradeServices = ctx.services;
        return { start() { ctx.setRuntimeState("running"); }, stop() {} };
      },
    },
  };
  const preManager = new ExtensionManager(root, model, [preUpgradePkg]);
  const preCoordinator = new LifecycleCoordinator(store, preManager, model);
  preManager.setLifecycleStateListener((id, ev) => preCoordinator.onStarcoreEvent(id, ev));
  preManager.setLifecycleHost((id, fp, getSig) => preCoordinator.hostFor(id, fp, getSig));
  await preManager.restore();
  const seededTask = await preUpgradeServices.lifecycle.ensureTask({
    definitionId: "legacy-check",
    key: "legacy:key:1",
    name: "待迁移历史任务",
    schedule: { type: "delay", delayMs: 1000 },
  });
  await preCoordinator.stop();
  await preManager.shutdown();
  // Re-write raw v1 extensions.json and delete backup so the actual upgrade path runs cleanly from v1!
  rmSync(join(root, "data", "extensions.v1.backup.json"), { force: true });
  writeFileSync(join(root, "data", "extensions.json"), v1Raw, "utf8");

  const pendingStarcore = createPendingMigrationStarcore("legacy-bridge");
  const qq = createQQBotExtension(async () => {
    throw new Error("disabled qq should not launch");
  });

  const manager = new ExtensionManager(root, model, [
    webChatExtension,
    qq,
    pendingStarcore.definition,
  ]);
  const coordinator = new LifecycleCoordinator(store, manager, model);
  manager.setLifecycleStateListener((id, ev) => coordinator.onStarcoreEvent(id, ev));
  manager.setLifecycleHost((id, fp, getSig) => coordinator.hostFor(id, fp, getSig));

  defer(async () => {
    await coordinator.stop();
    await manager.shutdown();
    store.close();
  });

  await manager.restore();
  coordinator.start();
  await coordinator.tick();

  // 6.1 Verify deterministic v1 -> v2 migration & backup
  const backupPath = join(root, "data", "extensions.v1.backup.json");
  assert.equal(existsSync(backupPath), true, "Recoverable v1 backup must be written");
  assert.equal(readFileSync(backupPath, "utf8"), v1Raw);

  const migrated = JSON.parse(readFileSync(join(root, "data", "extensions.json"), "utf8"));
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.starcores["send-message"], undefined);
  assert.equal(migrated.starcores["qq-bot"].tools.send_message, true, "Legacy send-message intent preserved");
  assert.equal(migrated.starcores["qq-bot"].skills["qq-bot:guide"], false);
  assert.equal(migrated.starcores["legacy-bridge"].installed, true);
  assert.equal(createEnvLoader(root).loadExtensionEnv("qq-bot").values.QQBOT_APP_SECRET, "qq-saved-secret");
  assert.equal(
    createEnvLoader(root).loadExtensionEnv("legacy-bridge").values.LEGACY_BRIDGE_SECRET,
    "secret-legacy-999",
  );

  // 6.2 Verify pending_migration isolation
  assert.equal(pendingStarcore.wasInstanceCreated(), false, "pending_migration Starcore must NEVER launch");
  const legacyView = manager.list().find(v => v.id === "legacy-bridge");
  assert.equal(legacyView.state, "pending_migration");
  assert.equal(legacyView.loaded, false);
  assert.equal(legacyView.channel.available, false);
  assert.equal(legacyView.channel.unavailableReason, "pending_migration");
  assert.equal(legacyView.tools[0].available, false);
  assert.equal(legacyView.tools[0].unavailableReason, "pending_migration");
  assert.ok(!manager.availableTools().some(t => t.name === "legacy_bridge_send"));
  await assert.rejects(manager.enable("legacy-bridge"), {
    code: "STARCORE_PENDING_MIGRATION",
    status: 409,
  });

  // Lifecycle task for pending_migration Starcore is safely blocked (never executed, never deleted!)
  const legacyTaskDetail = coordinator.getTaskDetail(seededTask.id);
  assert.equal(legacyTaskDetail.task.status, "blocked");
  assert.equal(legacyTaskDetail.task.blockedReason, "STARCORE_PENDING_MIGRATION");
  assert.equal(legacyTaskDetail.runs.length, 0);

  // 6.3 Historical SQLite conversations, people, and QQ context records remain 100% accessible
  assert.equal(store.messages(webConv.id)[0].content, "升级前保留的重要笔记");
  assert.equal(store.people.listPersons().length, 1);
  assert.ok(
    store.library
      .overview()
      .channels.some(c => c.channelId === "qq-bot"),
  );

  // 6.4 Corrupt / unsupported future schemaVersion fails closed without losing file or SQLite data
  const { dir: unsupportedRoot, defer: deferUnsupported } = makeTempEnv(t, "s3-corrupt-state-");
  mkdirSync(join(unsupportedRoot, "data"), { recursive: true });
  const futureJson = JSON.stringify({ schemaVersion: 99, starcores: {} });
  writeFileSync(join(unsupportedRoot, "data", "extensions.json"), futureJson, "utf8");
  const brokenManager = new ExtensionManager(unsupportedRoot, undefined, [webChatExtension]);
  deferUnsupported(() => brokenManager.shutdown());
  assert.throws(() => brokenManager.list(), { code: "STATE_UNAVAILABLE" });
  assert.equal(readFileSync(join(unsupportedRoot, "data", "extensions.json"), "utf8"), futureJson);
});

test("7. Live Localhost HTTP + Upstream HTTP Mock Model Provider End-to-End Agent Request Chain (Prompt + Skill + Generic Multi-Field Tool Approval + Storage Execution)", async t => {
  const { dir: root, defer } = makeTempEnv(t, "s3-live-e2e-");
  const dbPath = join(root, "data", "e2e.sqlite");

  // 7.1 Launch a real node:http upstream OpenAI-compatible SSE Mock Model Provider
  const upstreamRequests = [];
  const upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      const payload = JSON.parse(raw);
      upstreamRequests.push(payload);
      const hasToolResult = payload.messages.some(m => m.role === "tool");

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });

      if (!hasToolResult) {
        const args = JSON.stringify({
          filename: "s3-audit.txt",
          summary: "S3.0 真实 HTTP 端到端写入成功",
        });
        const frame1 = {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_s3_store_1",
                    type: "function",
                    function: { name: "lab_store_report", arguments: args.slice(0, 20) },
                  },
                ],
              },
            },
          ],
        };
        const frame2 = {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: args.slice(20) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        };
        res.write(`data: ${JSON.stringify(frame1)}\n\n`);
        res.write(`data: ${JSON.stringify(frame2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        const answerFrame = {
          choices: [
            {
              index: 0,
              delta: { content: "巡检报告已通过审批并写入 Storage。" },
              finish_reason: "stop",
            },
          ],
        };
        res.write(`data: ${JSON.stringify(answerFrame)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  defer(async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const upstreamPort = upstream.address().port;

  // 7.2 Assemble real Stardust server with real ModelService, ConversationService, StorageService, and ExtensionManager
  const configStore = createConfigStore(root);
  const setup = new SetupService(configStore);
  await setup.completeInitialization({});
  const secretStore = createSecretStore(root, {});
  secretStore.saveKey("sk-local-e2e-mock-key");

  const logs = new LogService(200, () => {});
  const modelService = new ModelService(configStore, secretStore, fetch, logs);
  modelService.saveConfig({
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    modelId: "mock-s3-agent",
    timeoutMs: 25_000,
    stream: true,
    keyAction: "keep",
  });

  const lab = createCapabilityLabStarcore();
  const pureSkill = createPureSkillStarcore();
  const purePrompt = createPurePromptStarcore();

  const extensions = new ExtensionManager(
    root,
    modelService,
    [webChatExtension, lab.definition, pureSkill.definition, purePrompt.definition],
    logs,
  );
  const conversations = new ConversationService(modelService, dbPath);
  conversations.library.configure({ ...conversations.library.settings(), autoOrganize: false });
  conversations.memory.configure({ ...conversations.memory.settings(), autoReflect: false });

  const server = createStardustServer({
    setupService: setup,
    modelService,
    extensionManager: extensions,
    conversationService: conversations,
    logService: logs,
    durableRuntimeRoot: root,
    skillFlow: { enabled: true },
    startConversations: true,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  defer(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await extensions.shutdown();
    try { conversations.close(); } catch {}
  });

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

  // 7.3 Install & configure Starcores and capabilities strictly through real HTTP Management APIs
  for (const id of ["capability-lab", "pure-skill-pack", "pure-prompt-pack"]) {
    assert.equal((await api(`/api/v1/extensions/${id}/install`, "POST", {})).status, 200);
    assert.equal((await api(`/api/v1/extensions/${id}/enable`, "POST", {})).status, 200);
  }
  assert.equal(
    (await api("/api/v1/extensions/capability-lab/tool", "POST", { name: "lab_store_report", enabled: true })).status,
    200,
  );
  assert.equal(
    (
      await api("/api/v1/extensions/capability-lab/prompt", "POST", {
        id: "capability-lab:style-guide",
        enabled: true,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await api("/api/v1/extensions/pure-prompt-pack/prompt", "POST", {
        id: "pure-prompt-pack:concise-tone",
        enabled: true,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await api("/api/v1/extensions/pure-prompt-pack/prompt", "POST", {
        id: "pure-prompt-pack:qq-etiquette",
        enabled: true,
      })
    ).status,
    200,
  );

  // Verify /api/v1/starcores alias & /api/v1/capabilities
  const starcoresRes = await api("/api/v1/starcores");
  assert.equal(starcoresRes.status, 200);
  const starcoresBody = await starcoresRes.json();
  assert.equal(starcoresBody.starcores.length, 4);

  // Grant Storage outputs write permission to capability-lab via real HTTP Storage API
  const grantRes = await api(
    "/api/v1/storage/permissions/capability-lab",
    "PUT",
    {
      starcorePermissions: {
        outputs: { read: true, write: true, delete: false },
      },
      sandboxDirectories: [],
    },
    true,
  );
  assert.equal(grantRes.status, 200);

  // Configure main Agent prompt via HTTP
  assert.equal(
    (
      await api("/api/v1/agent/settings", "PATCH", {
        agentPrompt: "主身份：我是星尘核心 Agent。",
        webPrompt: "Web 渠道补充提示已生效。",
      })
    ).status,
    200,
  );

  // 7.4 Start a real Web conversation & trigger Skill + Prompt + Multi-Field Tool Approval + Storage Write
  const conv = (await (await api("/api/v1/conversations", "POST", { title: "S3.0 端到端验收" })).json())
    .conversation;
  const requestId = randomUUID();
  const messagePromise = api(`/api/v1/conversations/${conv.id}/messages`, "POST", {
    requestId,
    content: "请按照 playbook 巡检规范和架构清单 checklist 保存巡检报告。",
  });

  // Wait for multi-field approval in /api/v1/approvals
  const pendingApproval = await waitUntil(async () => {
    const res = await api(`/api/v1/approvals?conversationId=${conv.id}`, "GET", undefined, true);
    if (!res.ok) return null;
    const items = (await res.json()).items;
    return items.find(item => item.requestId === requestId) ?? null;
  });

  assert.equal(pendingApproval.name, "lab_store_report");
  assert.equal(pendingApproval.providerId, "capability-lab");
  assert.equal(pendingApproval.canApprove, true);
  assert.deepEqual(pendingApproval.fields, [
    { label: "目标文件", value: "outputs/s3-audit.txt" },
    { label: "报告摘要", value: "S3.0 真实 HTTP 端到端写入成功" },
  ]);

  // Inspect the first upstream HTTP request sent to the Mock Model Provider
  assert.equal(upstreamRequests.length, 1);
  const firstTurn = upstreamRequests[0];
  const systemText = firstTurn.messages.find(m => m.role === "system").content;
  assert.match(systemText, /主身份：我是星尘核心 Agent。/);
  assert.match(systemText, /Web 渠道补充提示已生效。/);
  assert.match(systemText, /<starcore-prompts>/);
  assert.ok(
    systemText.indexOf("主身份：我是星尘核心 Agent。") < systemText.indexOf("<starcore-prompts>"),
    "Main Agent prompt must precede subordinate Starcore prompts",
  );
  assert.ok(
    systemText.indexOf("PURE_WEB_PROMPT_MARKER") < systemText.indexOf("LAB_PROMPT_MARKER"),
    "Prompts must be injected in deterministic order (10 before 20)",
  );
  assert.ok(
    !systemText.includes("PURE_QQ_PROMPT_MARKER"),
    "QQ-scoped prompt must never leak into Web prompt composition",
  );

  const joinedTurnText = JSON.stringify(firstTurn.messages);
  assert.match(joinedTurnText, /LAB_PLAYBOOK_MARKER/);
  assert.match(joinedTurnText, /PURE_SKILL_MARKER/);
  assert.deepEqual(
    firstTurn.tools.map(t => t.function.name).sort(),
    ["lab_inspect_note", "lab_store_report", "search_history"],
  );

  // Approve via real HTTP /api/v1/approvals/decision
  const approveRes = await api(
    "/api/v1/approvals/decision",
    "POST",
    {
      source: "web",
      runId: pendingApproval.runId,
      callId: pendingApproval.callId,
      conversationId: conv.id,
      requestId,
      decision: "approve",
    },
    true,
  );
  assert.equal(approveRes.status, 200);

  const finalMsgRes = await messagePromise;
  assert.equal(finalMsgRes.status, 200);
  const finalMsgBody = await finalMsgRes.json();
  assert.equal(
    finalMsgBody.messages.at(-1).content,
    "巡检报告已通过审批并写入 Storage。",
  );

  // Verify second upstream HTTP request included the real tool execution result
  assert.equal(upstreamRequests.length, 2);
  const toolResultMsg = upstreamRequests[1].messages.find(m => m.role === "tool");
  assert.equal(JSON.parse(toolResultMsg.content).status, "completed");

  // Verify the file was actually written into Storage outputs/s3-audit.txt!
  const writtenPath = join(root, "storage", "outputs", "s3-audit.txt");
  assert.equal(existsSync(writtenPath), true);
  assert.equal(readFileSync(writtenPath, "utf8"), "S3.0 真实 HTTP 端到端写入成功");
});
