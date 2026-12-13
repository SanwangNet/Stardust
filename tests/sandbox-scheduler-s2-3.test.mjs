import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LogService } from "../apps/server/dist/logger.js";
import { SandboxRuntimeError } from "../apps/server/dist/sandbox-runtime.js";
import { SandboxScheduler } from "../apps/server/dist/sandbox-scheduler.js";
import {
  MAX_RETAINED_TERMINAL_LEASES,
  MAX_RETAINED_TERMINAL_REQUESTS,
} from "../apps/server/dist/sandbox-scheduler-store.js";
import { sanitizeSchedulerDiagnosticText } from "../apps/server/dist/sandbox-scheduler-api.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { StorageService } from "../apps/server/dist/storage-service.js";
import { initializeSandboxSchedulerUI } from "../apps/web/dist/sandbox-scheduler-ui.js";
import { initializeSandboxUI } from "../apps/web/dist/sandbox-ui.js";

const MiB = 1024 * 1024;

function makeTempDir(prefix = "stardust-s23-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {
    // Ignore transient Windows cleanup locks.
  }
}

function createControlledRuntime(opts = {}) {
  const records = new Map();
  const calls = [];
  const hooks = {};
  let pidCounter = 2000;
  let workerReachable = opts.workerReachable ?? true;
  let workerBridgeConfigured = opts.workerBridgeConfigured ?? true;
  let podmanInstalled = opts.podmanInstalled ?? true;

  function getRecord(id) {
    const rec = records.get(id);
    if (!rec) {
      throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `未找到沙盒 ${id}`);
    }
    return rec;
  }

  function toSnapshot(rec) {
    return {
      id: rec.id,
      containerName: `stardust-sbx-${rec.id}`,
      containerId: `cid-${rec.id}`,
      installationId: "inst-s23",
      contractVersion: "s1.v1",
      displayName: rec.displayName,
      starcoreId: rec.starcoreId,
      image: "localhost/stardust-sandbox-base:debian13-s1",
      rootfsPreservationMode: rec.rootfsPreservationMode ?? "base_image",
      state: rec.state,
      createdAt: rec.createdAt,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      networkMode: "none",
      resources: {
        cpus: 1,
        memoryBytes: 512 * MiB,
        memorySwapBytes: 512 * MiB,
        pidsLimit: 128,
        shmBytes: 64 * MiB,
      },
      mountStatus: {
        appliedFingerprint: "fp-1",
        currentFingerprint: "fp-1",
        mounts: rec.mounts ?? [],
        reconfigurationRequired: Boolean(rec.reconfigurationRequired),
        ...(rec.mountReason ? { reason: rec.mountReason } : {}),
      },
      adminInterventionRequired: Boolean(rec.adminInterventionRequired),
      adminInterventionReason: rec.adminInterventionReason ?? null,
      pid: rec.state === "running" || rec.state === "frozen" ? rec.pid : null,
      running: rec.state === "running",
      paused: rec.state === "frozen",
      oomKilled: false,
      exitCode: rec.state === "stopped" ? 0 : null,
      memoryUsageBytes: rec.memoryUsageBytes ?? (rec.state === "running" || rec.state === "frozen" ? 96 * MiB : null),
      effectiveCgroupLimits: null,
      diskUsage: {
        imageBytes: 180 * MiB,
        writableLayerBytes: rec.writableLayerBytes ?? 12 * MiB,
        homeVolumeBytes: rec.homeVolumeBytes ?? 24 * MiB,
        outputVolumeBytes: rec.outputVolumeBytes ?? 4 * MiB,
        runtimeDataRootBytes: null,
        filesystemFreeBytes: null,
        filesystemAvailableBytes: null,
      },
      errorDiagnostic: rec.errorDiagnostic ?? null,
    };
  }

  const runtime = {
    getCachedCapabilities() {
      return {
        status: podmanInstalled && workerReachable ? "available" : "unavailable",
        checkedAt: new Date().toISOString(),
        probeMode: "lightweight",
        executionMode: workerBridgeConfigured ? "worker_bridge" : "direct",
        platform: "linux",
        arch: "x64",
        podmanInstalled,
        podmanBinary: podmanInstalled ? "/usr/bin/podman" : null,
        podmanVersion: podmanInstalled ? "5.4.0" : null,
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
          runtimeTotalLimitBytes: 8 * 1024 * MiB,
          perSandboxHardQuotaAvailable: false,
          directoryUsageBytes: 120 * MiB,
          filesystemFreeBytes: 7 * 1024 * MiB,
          filesystemAvailableBytes: 7 * 1024 * MiB,
          effectiveProtectionLevel: "dedicated_runtime_volume",
          detail: "isolated",
        },
        workerBridge: {
          configured: workerBridgeConfigured,
          connected: workerReachable,
          socketPath: workerBridgeConfigured ? "/run/stardust-sandbox/worker.sock" : null,
          protocolVersion: "s1.1.v1",
          workerPid: workerReachable ? 1995 : null,
          workerSha: null,
          coreSha: null,
          versionMatched: true,
          socketActivation: true,
        },
        baseImageName: "localhost/stardust-sandbox-base:debian13-s1",
        baseImagePresent: podmanInstalled,
        baseImageId: podmanInstalled ? "img-s23" : null,
        baseImageSizeBytes: 180 * MiB,
        runtimeUser: {
          uid: 995,
          gid: 995,
          username: "stardust-sandbox",
          homeDir: "/var/lib/stardust-sandbox/home",
          xdgRuntimeDir: "/run/user/995",
        },
        storageDriver: "overlay",
        graphRoot: null,
        runRoot: null,
        filesystemFreeBytes: 7 * 1024 * MiB,
        filesystemAvailableBytes: 7 * 1024 * MiB,
        systemdCompatibility: {
          coreServiceDetected: true,
          capabilityBoundingSetRestricted: true,
          cgroupDelegated: true,
          summary: "ok",
        },
        warnings: [],
        failureReasons: [],
      };
    },
    async probe() {
      calls.push(["probe"]);
      return this.getCachedCapabilities();
    },
    async list({ signal } = {}) {
      calls.push(["list"]);
      if (hooks.list) await hooks.list(signal);
      if (!workerReachable) {
        throw new SandboxRuntimeError(
          "SANDBOX_RUNTIME_UNAVAILABLE",
          503,
          "无法连接 Sandbox Worker IPC /run/stardust-sandbox/worker.sock (token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef)",
        );
      }
      if (!podmanInstalled) {
        throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "未检测到 podman 可执行文件。");
      }
      return [...records.values()].map(toSnapshot);
    },
    async inspect(id, { signal } = {}) {
      calls.push(["inspect", id]);
      if (hooks.inspect) await hooks.inspect(id, signal);
      if (!workerReachable) {
        throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox Worker 暂不可达。");
      }
      return toSnapshot(getRecord(id));
    },
    async create(req) {
      calls.push(["create", req.id]);
      if (hooks.create) await hooks.create(req);
      const nowIso = new Date().toISOString();
      records.set(req.id, {
        id: req.id,
        displayName: req.displayName ?? null,
        starcoreId: req.starcoreId ?? null,
        state: "created",
        pid: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
        mounts: (req.explicitVerifiedMounts ?? []).map((m) => ({
          directory: m.directory,
          mountPath: m.mountPath,
          mode: "ro",
        })),
        reconfigurationRequired: false,
        adminInterventionRequired: false,
      });
      return toSnapshot(records.get(req.id));
    },
    async start(id, { signal } = {}) {
      calls.push(["start", id]);
      if (hooks.start) await hooks.start(id, signal);
      const rec = getRecord(id);
      rec.state = "running";
      rec.pid = ++pidCounter;
      rec.startedAt = new Date().toISOString();
      return toSnapshot(rec);
    },
    async resume(id, { signal } = {}) {
      calls.push(["resume", id]);
      if (hooks.resume) await hooks.resume(id, signal);
      const rec = getRecord(id);
      rec.state = "running";
      if (!rec.pid) rec.pid = ++pidCounter;
      return toSnapshot(rec);
    },
    async freeze(id, { signal } = {}) {
      calls.push(["freeze", id]);
      if (hooks.freeze) await hooks.freeze(id, signal);
      const rec = getRecord(id);
      rec.state = "frozen";
      return toSnapshot(rec);
    },
    async stop(id, { signal, timeoutSeconds } = {}) {
      calls.push(["stop", id]);
      const rec = getRecord(id);
      if (hooks.stop) {
        const proceed = await hooks.stop(id, signal, timeoutSeconds, rec);
        if (proceed === false) return toSnapshot(rec);
      }
      rec.state = "stopped";
      rec.pid = null;
      rec.finishedAt = new Date().toISOString();
      return toSnapshot(rec);
    },
    async execute(id, req = {}) {
      calls.push(["execute", id]);
      if (hooks.execute) await hooks.execute(id, req);
      const rec = getRecord(id);
      if (rec.state !== "running") {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, `沙盒 ${id} 未处于运行状态`);
      }
      return {
        sandboxId: id,
        execId: `exec-${calls.length}`,
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        stdoutBytes: 3,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 2,
        timedOut: false,
        cancelled: false,
        processConverged: true,
        convergenceAction: "none",
      };
    },
    async reconfigureMounts(id) {
      calls.push(["reconfigureMounts", id]);
      const rec = getRecord(id);
      rec.reconfigurationRequired = false;
      return toSnapshot(rec);
    },
    async convergeRevokedMounts() {
      calls.push(["convergeRevokedMounts"]);
      return { affectedSandboxIds: [], stoppedSandboxIds: [], reconfiguredSandboxIds: [], quarantinedSandboxIds: [] };
    },
    async destroy(id) {
      calls.push(["destroy", id]);
      getRecord(id);
      records.delete(id);
    },
    evaluatePackageInstallBoundary(req) {
      return {
        allowedInCurrentPolicy: req.scope === "sandbox_user_package" && !req.requiresNetworkDownload,
        scope: req.scope,
        manager: req.manager,
        packages: req.packages,
        reason: "ok",
      };
    },
  };

  return {
    runtime,
    records,
    calls,
    hooks,
    setWorkerReachable(v) {
      workerReachable = v;
    },
    setPodmanInstalled(v) {
      podmanInstalled = v;
    },
    seedRecord(id, overrides = {}) {
      const nowIso = new Date().toISOString();
      const state = overrides.state ?? "stopped";
      records.set(id, {
        id,
        displayName: overrides.displayName ?? null,
        starcoreId: overrides.starcoreId ?? null,
        state,
        pid: state === "running" || state === "frozen" ? ++pidCounter : null,
        createdAt: nowIso,
        startedAt: state === "running" || state === "frozen" ? nowIso : null,
        finishedAt: state === "stopped" ? nowIso : null,
        mounts: overrides.mounts ?? [],
        reconfigurationRequired: Boolean(overrides.reconfigurationRequired),
        mountReason: overrides.mountReason ?? null,
        adminInterventionRequired: Boolean(overrides.adminInterventionRequired),
        adminInterventionReason: overrides.adminInterventionReason ?? null,
        memoryUsageBytes: overrides.memoryUsageBytes,
        errorDiagnostic: overrides.errorDiagnostic ?? null,
      });
    },
  };
}

async function startTestServer(t, options = {}) {
  const root = makeTempDir("stardust-s23-srv-");
  t.after(() => safeRm(root));
  const sharedRoot = join(root, "shared");
  mkdirSync(sharedRoot, { recursive: true });

  const logs = new LogService(200, () => {});
  const setup = new SetupService(createConfigStore(sharedRoot));
  if (options.initialized !== false) {
    await setup.completeInitialization({
      service: { description: "S2.3 Scheduler Test" },
      web: { title: "Stardust" },
    });
  }
  const modelCalls = [];
  const model = {
    chat: async (...args) => {
      modelCalls.push(args);
      return "ok";
    },
    chatContext: async (...args) => {
      modelCalls.push(args);
      return "ok";
    },
    chatWithTools: async (...args) => {
      modelCalls.push(args);
      return { content: "ok", toolCalls: [] };
    },
  };
  const extensions = new ExtensionManager(sharedRoot, model, [webChatExtension], logs);
  const storage = new StorageService({ durableRuntimeRoot: sharedRoot, logs });
  const conversations = new ConversationService(model, join(sharedRoot, "stardust.db"));

  let readyScheduler = null;
  const server = createStardustServer({
    setupService: setup,
    modelService: model,
    conversationService: conversations,
    extensionManager: extensions,
    storageService: storage,
    logService: logs,
    ...(options.sandboxRuntime ? { sandboxRuntime: options.sandboxRuntime } : {}),
    ...(options.sandboxRetention ? { sandboxRetention: options.sandboxRetention } : {}),
    ...(options.sandboxSchedulerClock ? { sandboxSchedulerClock: options.sandboxSchedulerClock } : {}),
    ...(options.sandboxPreflightHost ? { sandboxPreflightHost: options.sandboxPreflightHost } : {}),
    onSandboxSchedulerReady: (s) => {
      readyScheduler = s;
    },
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await extensions.shutdown();
    try {
      conversations.close();
    } catch {}
  });

  async function getControlToken() {
    const res = await fetch(`${origin}/api/v1/control-session`);
    assert.equal(res.status, 200);
    const body = await res.json();
    return body.token;
  }

  return {
    root,
    sharedRoot,
    origin,
    setup,
    storage,
    logs,
    modelCalls,
    getScheduler: () => readyScheduler,
    getControlToken,
  };
}

// Lightweight interactive DOM harness for testing `initializeSandboxSchedulerUI` & `initializeSandboxUI`
function createSchedulerDomHarness(origin, initialHash = "#/model/sandbox/scheduler") {
  function matchesSimple(node, sel) {
    if (!node || typeof node !== "object" || !node.tagName) return false;
    const dataMatch = /^\[data-([a-z0-9-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/i.exec(sel);
    if (dataMatch) {
      const camel = dataMatch[1].replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      if (dataMatch[2] === undefined) return node.dataset?.[camel] !== undefined;
      return String(node.dataset?.[camel]) === dataMatch[2];
    }
    if (sel.startsWith("#")) return node.id === sel.slice(1);
    if (sel.startsWith(".")) return node.className.split(/\s+/).includes(sel.slice(1));
    return node.tagName.toLowerCase() === sel.toLowerCase();
  }

  class FakeElement extends EventTarget {
    constructor(tag = "div") {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parent = null;
      this.dataset = {};
      this.attributes = new Map();
      this.style = { setProperty() {} };
      this.classList = {
        add: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.add(x));
          this.className = [...s].join(" ");
        },
        remove: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.delete(x));
          this.className = [...s].join(" ");
        },
        toggle: (x, force) => {
          const has = this.classList.contains(x);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(x);
          else this.classList.remove(x);
          return next;
        },
        contains: (x) => this.className.split(/\s+/).filter(Boolean).includes(x),
      };
    }
    id = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    open = false;
    value = "";
    min = "";
    max = "";
    type = "";
    title = "";
    href = "";
    _text = "";
    get textContent() {
      return `${this._text}${this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")}`;
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attributes.set(k, sv);
      if (k === "id") this.id = sv;
      if (k === "class") this.className = sv;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[camel] = sv;
      }
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === "object") n.parent = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (el) => {
        for (const ch of el.children || []) {
          if (ch && typeof ch === "object") {
            if (matchesSimple(ch, sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSimple(cur, sel)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
    }
    focus() {}
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    }
  }

  function visibleText(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    if (node.hidden) return "";
    if (node.tagName === "DIALOG" && !node.open) return "";
    if (node.tagName === "DETAILS" && !node.open) {
      const summary = (node.children || []).find((c) => c?.tagName === "SUMMARY");
      return visibleText(summary);
    }
    return `${node._text || ""} ${(node.children || []).map(visibleText).join(" ")}`.replace(/\s+/g, " ").trim();
  }

  const byId = new Map();
  const rootBody = new FakeElement("body");
  const pageSection = new FakeElement("section");
  pageSection.setAttribute("data-page", "/model/sandbox/scheduler");
  rootBody.append(pageSection);

  const register = (id, tag = "div", parent = pageSection) => {
    const node = new FakeElement(tag);
    node.id = id;
    byId.set(id, node);
    parent.append(node);
    return node;
  };

  register("sandbox-scheduler-refresh", "button", rootBody);
  register("sandbox-scheduler-feedback", "p");
  register("sbx-sched-top-badge");
  register("sbx-sched-status-notice", "p");
  register("sbx-kpi-slots-value", "strong");
  register("sbx-kpi-slots-badge", "span");
  register("sbx-kpi-slots-note", "small");
  register("sbx-kpi-queue-value", "strong");
  register("sbx-kpi-queue-note", "small");
  register("sbx-kpi-reclaim-value", "strong");
  register("sbx-kpi-reclaim-badge", "span");
  register("sbx-kpi-reclaim-note", "small");
  register("sbx-sched-memory-section");
  register("sbx-sched-counts-strip");

  register("sbx-sched-instances-count", "span");
  const instFilters = register("sbx-sched-instance-filters");
  for (const f of ["all", "running", "frozen", "hibernated", "abnormal"]) {
    const b = new FakeElement("button");
    b.setAttribute("data-sbx-inst-filter", f);
    instFilters.append(b);
  }
  register("sbx-sched-instances-body");

  const policyForm = register("sbx-sched-policy-form", "form");
  const dirtyBadge = register("sbx-policy-dirty-badge", "span");
  dirtyBadge.hidden = true;
  register("sbx-policy-max-running", "input", policyForm);
  register("sbx-policy-idle-freeze", "input", policyForm);
  register("sbx-policy-freeze-hibernate", "input", policyForm);
  register("sbx-policy-pressure-reclaim", "input", policyForm);
  register("sbx-policy-pressure-text", "span", policyForm);
  register("sbx-policy-feedback", "p", policyForm);
  register("sbx-policy-reset", "button", policyForm);
  register("sbx-policy-save", "button", policyForm);

  register("sbx-sched-retention-summary");
  const reqFilters = register("sbx-sched-request-filters");
  for (const f of ["all", "queued", "active", "succeeded", "failed", "unknown_outcome", "cancelled"]) {
    const b = new FakeElement("button");
    b.setAttribute("data-sbx-req-filter", f);
    reqFilters.append(b);
  }
  register("sbx-sched-requests-body");
  register("sbx-sched-requests-pagination");

  for (const [dlgId, titleId, badgeId, subId, fbId, bodyId] of [
    [
      "sbx-instance-detail-dialog",
      "sbx-instance-detail-title",
      "sbx-instance-detail-badge",
      "sbx-instance-detail-subtitle",
      "sbx-instance-detail-feedback",
      "sbx-instance-detail-body",
    ],
    [
      "sbx-destroy-confirm-dialog",
      "sbx-destroy-confirm-title",
      null,
      null,
      "sbx-destroy-confirm-feedback",
      "sbx-destroy-confirm-body",
    ],
    [
      "sbx-request-detail-dialog",
      "sbx-request-detail-title",
      "sbx-request-detail-badge",
      null,
      "sbx-request-detail-feedback",
      "sbx-request-detail-body",
    ],
  ]) {
    const dlg = register(dlgId, "dialog");
    register(titleId, "h2", dlg);
    if (badgeId) register(badgeId, "span", dlg);
    if (subId) register(subId, "p", dlg);
    register(fbId, "p", dlg);
    register(bodyId, "div", dlg);
    const closeBtn = new FakeElement("button");
    closeBtn.setAttribute("data-sbx-sched-close", dlgId);
    dlg.append(closeBtn);
  }

  const fakeWin = new EventTarget();
  const timers = new Map();
  let nextTimerId = 1;
  fakeWin.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms, kind: "timeout" });
    return id;
  };
  fakeWin.clearTimeout = (id) => {
    timers.delete(id);
  };
  fakeWin.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms, kind: "interval" });
    return id;
  };
  fakeWin.clearInterval = (id) => {
    timers.delete(id);
  };

  const fakeDoc = new EventTarget();
  fakeDoc.hidden = false;
  fakeDoc.body = rootBody;
  fakeDoc.documentElement = new FakeElement("html");
  fakeDoc.createElement = (tag) => new FakeElement(tag);
  fakeDoc.getElementById = (id) => byId.get(id) ?? null;
  fakeDoc.querySelector = (sel) =>
    sel === '[data-page="/model/sandbox/scheduler"]' ? pageSection : rootBody.querySelector(sel);
  fakeDoc.querySelectorAll = (sel) => rootBody.querySelectorAll(sel);

  const fakeLoc = { hash: initialHash, origin };
  const realFetch = globalThis.fetch;
  const fetchRequests = [];

  const overrides = {
    window: fakeWin,
    document: fakeDoc,
    location: fakeLoc,
    fetch: async (url, init) => {
      const fullUrl = String(url).startsWith("/") ? `${origin}${url}` : String(url);
      fetchRequests.push({
        url: String(url),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return realFetch(fullUrl, init);
    },
  };

  const saved = Object.fromEntries(
    Object.keys(overrides).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
  }

  function restore() {
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }

  return {
    byId,
    pageSection,
    fakeWin,
    fakeDoc,
    fakeLoc,
    timers,
    fetchRequests,
    visibleText,
    restore,
  };
}

test("1 & 2. Scheduler singleton wiring, initialization state, and safe degradation when Runtime is uninstalled", async (t) => {
  // 2. Runtime uninstalled (no sandboxRuntime configured, non-Linux / no worker socket):
  // Reading and updating persisted policy in SQLite MUST work with ZERO Podman/Worker calls!
  const prevSocket = process.env.STARDUST_SANDBOX_SOCKET;
  delete process.env.STARDUST_SANDBOX_SOCKET;
  t.after(() => {
    if (prevSocket !== undefined) process.env.STARDUST_SANDBOX_SOCKET = prevSocket;
  });

  const uninstalledSrv = await startTestServer(t);
  const token = await uninstalledSrv.getControlToken();

  const ov1 = await fetch(`${uninstalledSrv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(ov1.status, 200);
  assert.equal(ov1.headers.get("cache-control"), "no-store");
  const body1 = await ov1.json();
  assert.equal(body1.status.state, "runtime_uninstalled");
  assert.equal(body1.status.runtimeConfigured, false);
  assert.equal(body1.memory.status, "unavailable");
  assert.equal(body1.memory.unavailableReason, "runtime_uninstalled");
  assert.equal(body1.policy.maxConcurrentRunning, 1);
  assert.equal(body1.policy.idleFreezeSeconds, 180);
  assert.equal(body1.policy.freezeHibernateSeconds, 600);
  assert.equal(body1.policy.memoryPressureReclaimEnabled, true);

  // Singleton check: subsequent requests reuse the exact same SandboxScheduler instance
  const schedulerRef1 = uninstalledSrv.getScheduler();
  assert.ok(schedulerRef1);

  // Policy update works safely while Runtime is uninstalled
  const putPolicy = await fetch(`${uninstalledSrv.origin}/api/v1/sandbox/scheduler/policy`, {
    method: "PUT",
    headers: {
      Origin: uninstalledSrv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      maxConcurrentRunning: 3,
      idleFreezeSeconds: 240,
      freezeHibernateSeconds: 900,
      memoryPressureReclaimEnabled: false,
    }),
  });
  assert.equal(putPolicy.status, 200);
  const putBody = await putPolicy.json();
  assert.equal(putBody.policy.maxConcurrentRunning, 3);
  assert.equal(putBody.policy.idleFreezeSeconds, 240);
  assert.equal(putBody.policy.freezeHibernateSeconds, 900);
  assert.equal(putBody.policy.memoryPressureReclaimEnabled, false);
  assert.equal(uninstalledSrv.getScheduler(), schedulerRef1, "Must reuse single SandboxScheduler singleton");

  // Lifecycle action when Runtime is uninstalled rejects with 503 SANDBOX_RUNTIME_UNAVAILABLE
  const actRes = await fetch(`${uninstalledSrv.origin}/api/v1/sandbox/scheduler/instances/sbx-none-01/actions`, {
    method: "POST",
    headers: {
      Origin: uninstalledSrv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(actRes.status, 503);
  assert.equal((await actRes.json()).code, "SANDBOX_RUNTIME_UNAVAILABLE");

  // 1b. Scheduler initializing state: slow startup container reconciliation returns `scheduler_initializing` without hanging GET
  const slowRt = createControlledRuntime();
  let releaseInitList;
  slowRt.hooks.list = () =>
    new Promise((resolve) => {
      releaseInitList = resolve;
    });

  const initSrv = await startTestServer(t, { sandboxRuntime: slowRt.runtime });
  const initTok = await initSrv.getControlToken();
  const initRes = await fetch(`${initSrv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": initTok },
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.status.state, "scheduler_initializing");
  assert.equal(initJson.status.schedulerInitialized, false);
  releaseInitList?.();
  await delay(30);

  const afterInitRes = await fetch(`${initSrv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": initTok },
  });
  const afterInitJson = await afterInitRes.json();
  assert.equal(afterInitJson.status.state, "healthy_empty");
  assert.equal(afterInitJson.status.schedulerInitialized, true);
});

test("3, 4, 5, 6, 7 & 19. Worker unreachable state, auth/Same-Origin/token security, strict validation & pagination, zero GET side effects, policy bounds, and diagnostic redaction", async (t) => {
  // Verify uninitialized server blocks scheduler API with 403 SETUP_REQUIRED
  const uninitSrv = await startTestServer(t, { initialized: false });
  const uninitRes = await fetch(`${uninitSrv.origin}/api/v1/sandbox/scheduler`);
  assert.equal(uninitRes.status, 403);
  assert.equal((await uninitRes.json()).error, "SETUP_REQUIRED");

  const rt = createControlledRuntime();
  rt.seedRecord("sbx-alpha-1", { displayName: "Alpha", starcoreId: "qq-bot", state: "running" });
  rt.seedRecord("sbx-beta-01", { displayName: "Beta", starcoreId: "qq-bot", state: "frozen" });
  rt.seedRecord("sbx-gamma-1", { displayName: "Gamma", state: "stopped" });
  rt.seedRecord("sbx-quar-01", {
    displayName: "Quarantined",
    state: "stopped",
    adminInterventionRequired: true,
    adminInterventionReason:
      "容器内路径 /home/agent 与 /mnt/storage/docs 挂载校验失败; Bearer eyJhbGciOiJIUzI1NiJ9.secret token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef /etc/stardust-sandbox/ipc.token C:\\Users\\Tenqui\\secret.key; podman --root /var/lib/stardust-sandbox/graphroot container inspect --env SECRET_KEY=sk-secret-999",
  });

  const srv = await startTestServer(t, { sandboxRuntime: rt.runtime });
  const token = await srv.getControlToken();

  // Wait for lazy scheduler startup on first authorized call
  const warm = await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(warm.status, 200);
  const warmBody = await warm.json();
  assert.equal(warmBody.status.state, "degraded_or_quarantined");

  // 4. Same-Origin & Control Token checks
  const noTok = await fetch(`${srv.origin}/api/v1/sandbox/scheduler`);
  assert.equal(noTok.status, 403);
  assert.equal((await noTok.json()).code, "CONTROL_TOKEN_REQUIRED");

  const badTok = await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": "wrong-token" },
  });
  assert.equal(badTok.status, 403);

  const missingOriginOnPut = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/policy`, {
    method: "PUT",
    headers: { "X-Stardust-Control-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ maxConcurrentRunning: 2 }),
  });
  assert.equal(missingOriginOnPut.status, 403);
  assert.equal((await missingOriginOnPut.json()).error, "INVALID_ORIGIN");

  const evilOriginOnPost = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-alpha-1/actions`, {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "freeze" }),
  });
  assert.equal(evilOriginOnPost.status, 403);

  // Wait for server.on("listening") background startup tasks (`storage.initialize` + `convergeRevokedMounts`) to settle before measuring GET side effects
  for (let i = 0; i < 40 && !rt.calls.some((c) => c[0] === "convergeRevokedMounts"); i++) {
    await delay(15);
  }
  const callsBeforeReads = rt.calls.length;
  for (const path of [
    "/api/v1/sandbox/scheduler",
    "/api/v1/sandbox/scheduler/instances?status=all&limit=2&offset=0",
    "/api/v1/sandbox/scheduler/instances/sbx-alpha-1",
    "/api/v1/sandbox/scheduler/instances/sbx-quar-01",
    "/api/v1/sandbox/scheduler/requests?status=all&limit=10&offset=0",
  ]) {
    const r = await fetch(`${srv.origin}${path}`, {
      headers: { "X-Stardust-Control-Token": token },
    });
    assert.equal(r.status, 200, `GET ${path} should succeed`);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.equal(rt.calls.length, callsBeforeReads, "Read-only GET endpoints must trigger ZERO Runtime/Podman calls");
  assert.equal(srv.modelCalls.length, 0, "Read-only GET endpoints must trigger ZERO model calls");

  // 19. Sensitive diagnostic redaction check
  const quarDetailRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-quar-01`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  const quarDetail = await quarDetailRes.json();
  const diagText = JSON.stringify(quarDetail);
  assert.equal(diagText.includes("sk-secret-999"), false, "Env secret redacted");
  assert.equal(diagText.includes("eyJhbGciOiJIUzI1NiJ9"), false, "Bearer token redacted");
  assert.equal(
    diagText.includes("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
    false,
    "64-char hex IPC token redacted",
  );
  assert.equal(diagText.includes("/var/lib/stardust-sandbox"), false, "Linux host graphroot redacted");
  assert.equal(diagText.includes("/etc/stardust-sandbox/ipc.token"), false, "Host token path redacted");
  assert.equal(diagText.includes("C:\\Users\\Tenqui"), false, "Windows host path redacted");
  assert.equal(quarDetail.instance.lastErrorMessage.includes("/home/agent"), true, "In-sandbox /home/agent preserved");
  assert.equal(
    quarDetail.instance.lastErrorMessage.includes("/mnt/storage/docs"),
    true,
    "In-sandbox /mnt/storage/docs preserved",
  );
  assert.ok(sanitizeSchedulerDiagnosticText("STARDUST_IPC_TOKEN=topsecret")?.includes("[环境变量已脱敏]"));

  // 5. Strict query validation, unknown query rejection, body validation, and bounded pagination
  for (const badQuery of [
    "/api/v1/sandbox/scheduler?extra=1",
    "/api/v1/sandbox/scheduler/instances?unknown=1",
    "/api/v1/sandbox/scheduler/instances?limit=0",
    "/api/v1/sandbox/scheduler/instances?limit=101",
    "/api/v1/sandbox/scheduler/instances?offset=-1",
    "/api/v1/sandbox/scheduler/instances?status=invalid_state",
    "/api/v1/sandbox/scheduler/instances?limit=5&limit=10",
    "/api/v1/sandbox/scheduler/instances/sbx-alpha-1?foo=bar",
    "/api/v1/sandbox/scheduler/requests?foo=bar",
    "/api/v1/sandbox/scheduler/requests?sandboxId=INVALID_UPPERCASE",
    "/api/v1/sandbox/scheduler/requests?limit=200",
  ]) {
    const r = await fetch(`${srv.origin}${badQuery}`, {
      headers: { "X-Stardust-Control-Token": token },
    });
    assert.equal(r.status, 400, `Expected 400 for ${badQuery}`);
    assert.equal((await r.json()).code, "INVALID_QUERY_PARAMS");
  }

  // Bounded pagination on /instances
  const page1 = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances?status=all&limit=2&offset=0`, {
      headers: { "X-Stardust-Control-Token": token },
    })
  ).json();
  const page2 = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances?status=all&limit=2&offset=2`, {
      headers: { "X-Stardust-Control-Token": token },
    })
  ).json();
  assert.equal(page1.total, 4);
  assert.equal(page1.items.length, 2);
  assert.equal(page2.items.length, 2);
  assert.notEqual(page1.items[0].sandboxId, page2.items[0].sandboxId);

  // Reject `force: true` and unknown fields on `/actions`
  const forceAttempt = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-alpha-1/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "destroy", force: true }),
  });
  assert.equal(forceAttempt.status, 400);

  // Oversized body -> 413
  const hugeAttempt = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/policy`, {
    method: "PUT",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ pad: "x".repeat(5000) }),
  });
  assert.equal(hugeAttempt.status, 413);

  // 7. Policy range validation
  for (const invalidPolicy of [
    {},
    { maxConcurrentRunning: 0 },
    { maxConcurrentRunning: 65 },
    { maxConcurrentRunning: 1.5 },
    { idleFreezeSeconds: 9 },
    { idleFreezeSeconds: 86_401 },
    { freezeHibernateSeconds: 29 },
    { freezeHibernateSeconds: 604_801 },
    { memoryPressureReclaimEnabled: "yes" },
    { maxConcurrentReclaims: 2 },
  ]) {
    const r = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/policy`, {
      method: "PUT",
      headers: {
        Origin: srv.origin,
        "X-Stardust-Control-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(invalidPolicy),
    });
    assert.equal(r.status, 400, `Invalid policy ${JSON.stringify(invalidPolicy)} must be rejected with 400`);
    assert.equal((await r.json()).code, "SANDBOX_POLICY_INVALID");
  }

  // 3. Worker unreachable state
  rt.setWorkerReachable(false);
  await srv.getScheduler().reconcile();
  const unreachableRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  const unreachableBody = await unreachableRes.json();
  assert.equal(unreachableBody.status.state, "worker_unreachable");
  assert.equal(unreachableBody.status.workerReachable, false);
  assert.equal(
    unreachableBody.status.message.includes("/run/stardust-sandbox/worker.sock"),
    false,
    "Worker error message in overview must redact host socket path & token",
  );
  assert.equal(
    unreachableBody.status.message.includes("0123456789abcdef"),
    false,
    "Worker error message in overview must redact IPC token",
  );
  assert.equal(unreachableBody.slots.occupiedSlots, 1, "Occupied running slot conservatively retained when Worker drops");
});

test("8, 9, 12, 13, 14, 15 & 16. Natural drain, separate business slots vs reclaim lane, active lease protection, non-blocking FIFO wake/start, reclaim safety, request cancel, and destroy Storage safety", async (t) => {
  let clockMs = 1_750_000_000_000;
  const rt = createControlledRuntime();
  rt.seedRecord("sbx-runner-1", { displayName: "Runner 1", starcoreId: "qq-bot", state: "running" });
  rt.seedRecord("sbx-runner-2", { displayName: "Runner 2", starcoreId: "qq-bot", state: "stopped" });
  rt.seedRecord("sbx-frozen-1", { displayName: "Frozen 1", starcoreId: "qq-bot", state: "frozen" });
  rt.seedRecord("sbx-hibern-1", { displayName: "Hibernated 1", starcoreId: "qq-bot", state: "stopped" });

  const srv = await startTestServer(t, {
    sandboxRuntime: rt.runtime,
    sandboxSchedulerClock: () => clockMs,
  });
  const token = await srv.getControlToken();

  // Warm scheduler and create real shared Storage file to verify destroy safety (#16)
  await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  const scheduler = srv.getScheduler();
  assert.ok(scheduler);

  await srv.storage.createDirectory("shared-docs");
  const sharedFileDiskPath = join(srv.sharedRoot, "storage", "shared-docs", "important.txt");
  writeFileSync(sharedFileDiskPath, "DO_NOT_DELETE_SHARED_STORAGE", "utf8");
  assert.equal(existsSync(sharedFileDiskPath), true);

  // Raise maxConcurrentRunning to 2, acquire active leases on both sbx-run-1 and sbx-run-2
  await fetch(`${srv.origin}/api/v1/sandbox/scheduler/policy`, {
    method: "PUT",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ maxConcurrentRunning: 2 }),
  });

  const lease1 = await scheduler.acquireLease({ sandboxId: "sbx-runner-1", purpose: "agent_task_1" });
  const lease2 = await scheduler.acquireLease({ sandboxId: "sbx-runner-2", purpose: "agent_task_2" });

  // 8. Lower maxConcurrentRunning from 2 -> 1: natural drain active, neither active task interrupted!
  const lowerRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/policy`, {
    method: "PUT",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ maxConcurrentRunning: 1 }),
  });
  assert.equal(lowerRes.status, 200);
  const lowerBody = await lowerRes.json();
  assert.equal(lowerBody.draining, true);
  assert.equal(lowerBody.slots.occupiedSlots, 2);
  assert.equal(lowerBody.slots.maxConcurrentRunning, 1);
  assert.equal(lowerBody.slots.drainingExcessSlots, 1);
  assert.equal(lease1.signal.aborted, false);
  assert.equal(lease2.signal.aborted, false);

  // 12. Active lease blocks manual freeze, hibernate, and destroy!
  for (const blockedAction of ["freeze", "hibernate", "destroy"]) {
    const res = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-runner-1/actions`, {
      method: "POST",
      headers: {
        Origin: srv.origin,
        "X-Stardust-Control-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: blockedAction }),
    });
    assert.equal(res.status, 409, `Active lease must block ${blockedAction}`);
    assert.equal((await res.json()).code, "SANDBOX_LEASE_ACTIVE");
  }

  // Release lease2 and manually freeze sbx-run-2 so occupiedSlots drops to 1/1 (still 0 free slots because sbx-run-1 holds lease1!)
  await lease2.release({ outcome: "succeeded" });
  const freezeRun2 = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-runner-2/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "freeze" }),
  });
  assert.equal(freezeRun2.status, 200);

  // 9 & 14. Separate business slots (1/1 held by sbx-run-1) vs dedicated Reclaim Lane (1/1 stopping sbx-frozen-1),
  // and reclaiming instance cannot bypass safety protections!
  let enterReclaimStop;
  const reclaimEntered = new Promise((r) => {
    enterReclaimStop = r;
  });
  let releaseReclaimStop;
  const reclaimGate = new Promise((r) => {
    releaseReclaimStop = r;
  });
  rt.hooks.stop = async (id) => {
    if (id === "sbx-frozen-1") {
      enterReclaimStop();
      await reclaimGate;
    }
    return true;
  };

  clockMs += 601_000;
  const hibernatePromise = scheduler.hibernateSandbox("sbx-frozen-1", { reason: "policy_hibernate" });
  await reclaimEntered;

  const snapDuringReclaim = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
      headers: { "X-Stardust-Control-Token": token },
    })
  ).json();
  assert.equal(snapDuringReclaim.slots.occupiedSlots, 1);
  assert.equal(snapDuringReclaim.slots.maxConcurrentRunning, 1);
  assert.equal(snapDuringReclaim.reclaim.occupiedReclaims, 1);
  assert.equal(snapDuringReclaim.reclaim.maxConcurrentReclaims, 1);
  assert.equal(snapDuringReclaim.reclaim.state, "reclaiming");
  assert.equal(snapDuringReclaim.reclaim.reclaimingSandboxId, "sbx-frozen-1");

  // 14. Reclaiming instance rejects wake/start/freeze/hibernate/destroy with 409 SANDBOX_RECLAIM_BUSY
  for (const act of ["wake", "hibernate", "destroy"]) {
    const r = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-frozen-1/actions`, {
      method: "POST",
      headers: {
        Origin: srv.origin,
        "X-Stardust-Control-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: act }),
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, "SANDBOX_RECLAIM_BUSY");
  }

  // Another frozen sandbox (`sbx-run-2`) also cannot force a concurrent stop while Reclaim Lane is 1/1!
  const secondHibernate = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-runner-2/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "hibernate" }),
  });
  assert.equal(secondHibernate.status, 409);
  assert.equal((await secondHibernate.json()).code, "SANDBOX_RECLAIM_BUSY");

  releaseReclaimStop();
  await hibernatePromise;
  delete rt.hooks.stop;

  // 13. Non-blocking HTTP wake & start obey FIFO while business slot 1/1 is still occupied by sbx-run-1!
  const t0 = Date.now();
  const wakeRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-runner-2/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "wake" }),
  });
  const elapsedMs = Date.now() - t0;
  assert.equal(wakeRes.status, 202, "Wake must return 202 immediately without blocking on busy slot");
  assert.ok(elapsedMs < 1500, `HTTP wake returned promptly in ${elapsedMs}ms`);
  const wakeBody = await wakeRes.json();
  assert.equal(wakeBody.queued, true);
  assert.equal(wakeBody.request.status, "queued");

  const startRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-hibern-1/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(startRes.status, 202);
  const startBody = await startRes.json();
  assert.ok(startBody.request.queueSeq > wakeBody.request.queueSeq, "FIFO sequence strictly monotonic");

  // 15. Cancel queued start request -> transitions to `cancelled`; attempting to cancel an `executing` request returns 409 with real status!
  const cancelQueued = await fetch(
    `${srv.origin}/api/v1/sandbox/scheduler/requests/${encodeURIComponent(startBody.requestId)}/cancel`,
    {
      method: "POST",
      headers: {
        Origin: srv.origin,
        "X-Stardust-Control-Token": token,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(cancelQueued.status, 200);
  const cancelQueuedBody = await cancelQueued.json();
  assert.equal(cancelQueuedBody.cancelled, true);
  assert.equal(cancelQueuedBody.request.status, "cancelled");

  // Active executing request (lease1's requestId) MUST NOT be disguised as cancelled!
  const cancelExecuting = await fetch(
    `${srv.origin}/api/v1/sandbox/scheduler/requests/${encodeURIComponent(lease1.requestId)}/cancel`,
    {
      method: "POST",
      headers: {
        Origin: srv.origin,
        "X-Stardust-Control-Token": token,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(cancelExecuting.status, 409);
  const cancelExecBody = await cancelExecuting.json();
  assert.equal(cancelExecBody.code, "SANDBOX_REQUEST_INVALID_STATE");
  assert.equal(cancelExecBody.request.status, "executing");

  // Release lease1 & freeze sbx-run-1 -> queued wake request for sbx-run-2 automatically dispatches in FIFO order!
  await lease1.release({ outcome: "succeeded" });
  await scheduler.freezeSandbox("sbx-runner-1", { reason: "manual" });
  await delay(40);

  const wakeReqAfter = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler/requests/${encodeURIComponent(wakeBody.requestId)}`, {
      headers: { "X-Stardust-Control-Token": token },
    })
  ).json();
  assert.equal(wakeReqAfter.request.status, "succeeded");
  const run2After = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-runner-2`, {
      headers: { "X-Stardust-Control-Token": token },
    })
  ).json();
  assert.equal(run2After.instance.schedulingState, "running");

  // 16. Destroy hibernated instance `sbx-hibern-1` -> container & volumes removed, shared Storage file remains untouched!
  const destroyRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/sbx-hibern-1/actions`, {
    method: "POST",
    headers: {
      Origin: srv.origin,
      "X-Stardust-Control-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "destroy" }),
  });
  assert.equal(destroyRes.status, 200);
  assert.equal(rt.records.has("sbx-hibern-1"), false);
  assert.equal(existsSync(sharedFileDiskPath), true);
  assert.equal(readFileSync(sharedFileDiskPath, "utf8"), "DO_NOT_DELETE_SHARED_STORAGE");
});

test("10, 11, 16, 17, 18 & 20. Interactive WebUI: memory budgets vs honest unavailable, instance filters & non-negative countdowns, destroy confirmation modal, draft protection on polling, polling cleanup on route switch, and S1.2 non-regression", async (t) => {
  let clockMs = 1_760_000_000_000;
  let memoryMode = "unavailable_unsupported";
  const rt = createControlledRuntime();
  rt.seedRecord("sbx-ui-run", { displayName: "Runner", starcoreId: "qq-bot", state: "running" });
  rt.seedRecord("sbx-ui-frozen", { displayName: "Frozen Overdue", starcoreId: "qq-bot", state: "frozen" });
  rt.seedRecord("sbx-ui-hib", { displayName: "Hibernated Keep", starcoreId: "web-chat", state: "stopped" });
  rt.seedRecord("sbx-ui-quar", {
    displayName: "Isolated Box",
    state: "stopped",
    adminInterventionRequired: true,
    adminInterventionReason: "授权目录指纹不一致，已安全隔离",
  });

  const srv = await startTestServer(t, {
    sandboxRuntime: rt.runtime,
    sandboxSchedulerClock: () => clockMs,
    sandboxRetention: {
      observeMemory: async () => {
        if (memoryMode === "available_multilayer") {
          return {
            status: "available",
            sampledAtMs: clockMs,
            events: { high: 0, max: 0, oom: 0, oom_kill: 0 },
            budgets: [
              {
                limitBytes: 4096 * MiB,
                remainingBytes: 2800 * MiB,
                reserveBytes: 614 * MiB,
                recoveryBytes: 819 * MiB,
                currentBytes: 1600 * MiB,
                reclaimableCacheBytes: 304 * MiB,
              },
              {
                limitBytes: 2048 * MiB,
                remainingBytes: 760 * MiB,
                reserveBytes: 307 * MiB,
                recoveryBytes: 410 * MiB,
                currentBytes: 1500 * MiB,
                reclaimableCacheBytes: 212 * MiB,
              },
            ],
          };
        }
        return {
          status: "unavailable",
          reason: "unsupported",
          sampledAtMs: clockMs,
        };
      },
    },
  });

  // Warm scheduler and trigger one memory sample via retention coordinator
  const token = await srv.getControlToken();
  await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  const scheduler = srv.getScheduler();
  // Seed an `unknown_outcome` historical request in SQLite to verify zero replay button in WebUI!
  const unknownReq = scheduler.store.enqueueRequest(
    {
      sandboxId: "sbx-ui-run",
      starcoreId: "qq-bot",
      kind: "execute",
      operation: "execute",
      schedulerEpoch: "epoch-old-crashed",
    },
    clockMs - 10_000,
  );
  scheduler.store.markRequestExecuting(unknownReq.requestId, { leaseId: null, execDispatched: true }, clockMs - 9000);
  scheduler.store.reconcileStaleEpochRecords(scheduler.schedulerEpoch, clockMs - 8000);

  // Advance clock past freezeHibernateSeconds (600s) so `sbx-ui-frozen` deadline is overdue -> must show 等待回收 (never negative countdown!)
  clockMs += 650_000;

  const dom = createSchedulerDomHarness(srv.origin, "#/model/sandbox/scheduler");
  t.after(() => dom.restore());

  const ui = initializeSandboxSchedulerUI();
  assert.ok(ui);
  await ui.refresh({ manual: true });

  // 11a. Memory observation unavailable -> shows honest reason, NEVER fake 0%, 0.00 GiB, or 内存压力正常!
  const memTextUnavailable = dom.visibleText(dom.byId.get("sbx-sched-memory-section"));
  assert.match(memTextUnavailable, /观测不可用/);
  assert.doesNotMatch(memTextUnavailable, /内存压力正常/);
  assert.doesNotMatch(memTextUnavailable, /0\.00 GiB|0%/);

  // 11b. Switch observer to multi-layer cgroup memory budget and trigger retention sample
  memoryMode = "available_multilayer";
  await scheduler["retention"].sample();
  await ui.refresh({ manual: true });

  const memSection = dom.byId.get("sbx-sched-memory-section");
  const memVisible = dom.visibleText(memSection);
  // Tightest limiting layer is Layer #2 (2.00 GiB limit, 1.26 GiB effective used, 307.0 MiB safety reserve)
  assert.match(memVisible, /主限制预算层级 #2/);
  assert.match(memVisible, /1\.26 GiB \/ 2\.00 GiB/);
  assert.match(memVisible, /内存压力正常/);
  assert.match(memVisible, /安全预留 307 MiB/);
  assert.match(memVisible, /扣除可回收缓存 212 MiB 前原始占用 1\.46 GiB/);
  assert.match(memVisible, /其他祖先 cgroup 预算层级诊断/);

  // 10. Instance list: overdue frozen countdown shows `等待回收` (never negative `-`), hibernated shows `持久文件系统已保留`, quarantined shows reason & no wake button
  const instTableText = dom.visibleText(dom.byId.get("sbx-sched-instances-body"));
  assert.doesNotMatch(instTableText, /-\d{2}:\d{2}/, "Countdowns must NEVER be negative");
  assert.match(instTableText, /等待回收/);
  assert.match(instTableText, /持久文件系统已保留/);
  assert.match(instTableText, /授权目录指纹不一致，已安全隔离/);

  const quarRow = dom.byId.get("sbx-sched-instances-body").querySelector('[data-sandbox-id="sbx-ui-quar"]');
  assert.ok(quarRow);
  assert.equal(quarRow.querySelector('[data-sbx-action="wake"]'), null, "Quarantined instance must not render wake");
  assert.equal(quarRow.querySelector('[data-sbx-action="start"]'), null, "Quarantined instance must not render start");

  // Instance filter tabs: filter by `abnormal` -> shows only `sbx-ui-quar`
  dom.byId.get("sbx-sched-instance-filters").querySelector('[data-sbx-inst-filter="abnormal"]').click();
  await ui.refresh({ manual: true });
  const abnormalRows = dom.byId.get("sbx-sched-instances-body").querySelectorAll("tr");
  assert.equal(abnormalRows.length, 2, "Header row + 1 abnormal row");
  assert.equal(abnormalRows[1].dataset.sandboxId, "sbx-ui-quar");

  // Switch back to `all`
  dom.byId.get("sbx-sched-instance-filters").querySelector('[data-sbx-inst-filter="all"]').click();
  await ui.refresh({ manual: true });

  // Unknown-outcome request row has NO replay/retry/cancel action button (only ID link + 详情)!
  const unknownRow = dom.byId
    .get("sbx-sched-requests-body")
    .querySelector(`[data-request-id="${unknownReq.requestId}"]`);
  assert.ok(unknownRow);
  assert.match(dom.visibleText(unknownRow), /结果未知/);
  const unknownButtons = unknownRow.querySelectorAll("button").map((b) => b.textContent);
  assert.equal(unknownButtons.some((txt) => /重试|重放|取消/.test(txt)), false, "No replay/cancel button on unknown_outcome");

  // Open Instance Detail dialog -> verify resource limits vs observed usage separation
  const hibRow = dom.byId.get("sbx-sched-instances-body").querySelector('[data-sandbox-id="sbx-ui-hib"]');
  hibRow.querySelector('[data-sbx-action="detail"]').click();
  for (let i = 0; i < 40 && !dom.visibleText(dom.byId.get("sbx-instance-detail-dialog")).includes("512 MiB"); i++) {
    await delay(20);
  }
  const detailDlg = dom.byId.get("sbx-instance-detail-dialog");
  assert.equal(detailDlg.open, true);
  const detailText = dom.visibleText(detailDlg);
  assert.match(detailText, /资源配额限制（配置上限）/);
  assert.match(detailText, /实际资源占用观测/);
  assert.match(detailText, /512 MiB/);

  // 16. Destroy secondary confirmation dialog flow in WebUI
  hibRow.querySelector('[data-sbx-action="destroy"]').click();
  const destroyDlg = dom.byId.get("sbx-destroy-confirm-dialog");
  assert.equal(destroyDlg.open, true);
  assert.equal(rt.records.has("sbx-ui-hib"), true, "Clicking destroy button must NOT destroy before confirmation");
  const destroyModalText = dom.visibleText(destroyDlg);
  assert.match(destroyModalText, /不能恢复/);
  assert.match(destroyModalText, /Storage 中的共享目录.*不会被删除/);

  destroyDlg.querySelector('[data-sbx-confirm-destroy="sbx-ui-hib"]').click();
  for (let i = 0; i < 50 && destroyDlg.open; i++) {
    await delay(20);
  }
  assert.equal(destroyDlg.open, false);
  assert.equal(rt.records.has("sbx-ui-hib"), false, "Confirmed destroy deletes sandbox instance");

  // 17. Automatic background refresh MUST NOT overwrite user's unsaved policy form draft (nor `恢复默认` draft)!
  const maxInput = dom.byId.get("sbx-policy-max-running");
  const idleInput = dom.byId.get("sbx-policy-idle-freeze");
  assert.equal(maxInput.value, "1");
  maxInput.value = "4";
  maxInput.dispatchEvent(new Event("input"));
  idleInput.value = "320";
  idleInput.dispatchEvent(new Event("input"));
  assert.equal(dom.byId.get("sbx-policy-dirty-badge").hidden, false);

  // Run multiple refreshes while draft is dirty
  await ui.refresh({ manual: false });
  await ui.refresh({ manual: false });
  assert.equal(maxInput.value, "4", "Background polling must NEVER clobber unsaved maxConcurrentRunning draft");
  assert.equal(idleInput.value, "320", "Background polling must NEVER clobber unsaved idleFreezeSeconds draft");

  // Clicking `恢复默认` updates draft ONLY without issuing PUT /api/v1/sandbox/scheduler/policy
  const putsBeforeReset = dom.fetchRequests.filter((r) => r.method === "PUT").length;
  dom.byId.get("sbx-policy-reset").click();
  assert.equal(maxInput.value, "1");
  assert.equal(idleInput.value, "180");
  assert.equal(
    dom.fetchRequests.filter((r) => r.method === "PUT").length,
    putsBeforeReset,
    "恢复默认 must only modify draft without sending PUT before Save",
  );
  assert.equal(dom.byId.get("sbx-policy-dirty-badge").hidden, false);

  // 18. Route switch away from `/model/sandbox/scheduler` stops and cleans up polling timers!
  assert.equal(ui.isPollingActive(), true);
  dom.fakeLoc.hash = "#/overview/status";
  dom.fakeWin.dispatchEvent(new Event("hashchange"));
  assert.equal(ui.isPollingActive(), false, "Polling must stop immediately when leaving scheduler route");
  assert.equal(dom.timers.size, 0, "All scheduled poll & countdown timers must be cleared on route switch");

  const fetchesAfterLeave = dom.fetchRequests.length;
  await delay(50);
  assert.equal(dom.fetchRequests.length, fetchesAfterLeave, "Zero background polls after switching away");
  ui.destroy();

  // 20. Non-regression check on S1.2 Runtime Deployment HTML, navigation structure, and `/api/v1/sandbox/overview`
  const distHtml = readFileSync(join(process.cwd(), "apps", "web", "dist", "index.html"), "utf8");
  const distMainJs = readFileSync(join(process.cwd(), "apps", "web", "dist", "main.js"), "utf8");
  assert.equal(distHtml.includes('data-page="/model/sandbox"'), true, "S1.2 deployment page preserved");
  assert.equal(distHtml.includes('data-page="/model/sandbox/scheduler"'), true, "S2.3 scheduler page present");
  assert.equal(distMainJs.includes("沙盒运行时"), true, "Sidebar subpage 沙盒运行时 present");
  assert.equal(distMainJs.includes("调度管理"), true, "Sidebar subpage 调度管理 present");
  assert.equal(distMainJs.includes("独立、持久化的 Linux 执行环境。"), true, "S1.2 subtitle preserved");

  const s12Overview = await fetch(`${srv.origin}/api/v1/sandbox/overview`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(s12Overview.status, 200);
  const s12Body = await s12Overview.json();
  assert.equal(s12Body.agentExposureEnabled, false, "S3 Agent exposure remains strictly disabled");
  assert.equal(typeof initializeSandboxUI, "function");
});

test("6. S2-Final: atomic lifecycle activation without phantom lease, coalesced resume, init serialization, bounded pruning, and shutdown recovery", async (t) => {
  const root = makeTempDir("stardust-s2final-core-");
  t.after(() => safeRm(root));
  const dbPath = join(root, "s2final.db");
  const model = {
    chat: async () => "ok",
    chatContext: async () => "ok",
    chatWithTools: async () => ({ content: "ok", toolCalls: [] }),
  };
  let conversations = new ConversationService(model, dbPath);
  t.after(() => {
    try {
      conversations.close();
    } catch {}
  });

  let nowMs = 1_765_000_000_000;
  const rt = createControlledRuntime();
  rt.seedRecord("sbx-final-wake", { state: "frozen", displayName: "Wake Target" });
  rt.seedRecord("sbx-final-hold", { state: "running", displayName: "Slot Holder" });

  let listConcurrency = 0;
  let maxObservedListConcurrency = 0;
  rt.hooks.list = async () => {
    listConcurrency++;
    maxObservedListConcurrency = Math.max(maxObservedListConcurrency, listConcurrency);
    await delay(25);
    listConcurrency--;
  };

  const scheduler = new SandboxScheduler({
    db: conversations["db"],
    runtime: rt.runtime,
    runtimeConfigured: true,
    clock: () => nowMs,
    logs: new LogService(100, () => {}),
  });

  // 6.1 Concurrent `initialize()` + `reconcile()` calls are deduplicated / serialized
  const [initA, initB, recC] = await Promise.all([
    scheduler.initialize(),
    scheduler.initialize(),
    scheduler.reconcile(),
  ]);
  assert.equal(initA.runtimeReachable, true);
  assert.equal(initB.runtimeReachable, true);
  assert.equal(recC.runtimeReachable, true);
  assert.equal(maxObservedListConcurrency, 1, "initialize/reconcile must never overlap runtime.list()");

  // Hold the single running slot on `sbx-final-hold`
  const holdLease = await scheduler.acquireLease({ sandboxId: "sbx-final-hold", purpose: "hold" });

  // 6.2 Submit async `wake` + `acquireLease` on `sbx-final-wake` while slot is full; verify coalesced single physical resume
  let resumeCallsForWake = 0;
  rt.hooks.resume = async (id) => {
    if (id === "sbx-final-wake") {
      resumeCallsForWake++;
      await delay(20);
    }
  };

  const submitted = scheduler.submitLifecycleActivation("sbx-final-wake", { action: "wake" });
  assert.equal(submitted.request.status, "queued");
  assert.throws(
    () => scheduler.submitLifecycleActivation("sbx-final-wake", { action: "wake" }),
    (err) => err.code === "SANDBOX_REQUEST_INVALID_STATE",
  );

  const coalescedLeasePromise = scheduler.acquireLease({ sandboxId: "sbx-final-wake", purpose: "follow-up" });
  await holdLease.release({ outcome: "succeeded" });
  await scheduler.freezeSandbox("sbx-final-hold", { reason: "manual" });

  const coalescedLease = await coalescedLeasePromise;
  for (let i = 0; i < 40 && scheduler.getRequest(submitted.request.requestId)?.status !== "succeeded"; i++) {
    await delay(10);
  }
  assert.equal(scheduler.getRequest(submitted.request.requestId)?.status, "succeeded");
  assert.equal(resumeCallsForWake, 1, "Coalesced wake + lease must perform only 1 physical resume");
  assert.equal(
    scheduler.listLeases({ sandboxId: "sbx-final-wake" }).some((l) => l.requestId === submitted.request.requestId),
    false,
    "Pure lifecycle wake must NEVER insert a transient row into sandbox_scheduler_leases",
  );
  await coalescedLease.release({ outcome: "succeeded" });

  // Freeze `sbx-final-wake`, then wake it alone and IMMEDIATELY freeze it once `succeeded` -> zero phantom SANDBOX_LEASE_ACTIVE!
  await scheduler.freezeSandbox("sbx-final-wake", { reason: "manual" });
  const soloWake = scheduler.submitLifecycleActivation("sbx-final-wake", { action: "wake" });
  for (let i = 0; i < 50 && scheduler.getRequest(soloWake.request.requestId)?.status !== "succeeded"; i++) {
    await delay(10);
  }
  assert.equal(scheduler.getRequest(soloWake.request.requestId)?.status, "succeeded");
  assert.equal(scheduler.getInstance("sbx-final-wake")?.activeLeaseCount, 0);
  assert.notEqual(scheduler.getInstance("sbx-final-wake")?.idleSinceMs, null);
  const frozenImmediately = await scheduler.freezeSandbox("sbx-final-wake", { reason: "manual" });
  assert.equal(frozenImmediately.schedulingState, "frozen");

  // Pending `acquireLease` waiter on `sbx-final-wake` must also block duplicate `submitLifecycleActivation`
  const holdAgain = await scheduler.acquireLease({ sandboxId: "sbx-final-hold", purpose: "hold-2" });
  const pendingLease = scheduler.acquireLease({ sandboxId: "sbx-final-wake", purpose: "queued-lease" });
  assert.throws(
    () => scheduler.submitLifecycleActivation("sbx-final-wake", { action: "wake" }),
    (err) => err.code === "SANDBOX_REQUEST_INVALID_STATE",
  );
  const queuedLeaseReqs = scheduler.listRequests({ sandboxId: "sbx-final-wake", status: ["queued"] });
  assert.equal(queuedLeaseReqs.length, 1);
  scheduler.cancelRequest(queuedLeaseReqs[0].requestId, "cleanup");
  await assert.rejects(pendingLease);

  // 6.3 Bounded terminal pruning preserves active rows AND `unknown_outcome` audit records
  const preservedUnknown = scheduler.store.enqueueRequest(
    {
      sandboxId: "sbx-final-wake",
      starcoreId: null,
      kind: "execute",
      operation: "execute",
      durableTicket: false,
      schedulerEpoch: scheduler.schedulerEpoch,
    },
    ++nowMs,
  );
  scheduler.store.finalizeRequest(
    preservedUnknown.requestId,
    { status: "unknown_outcome", failureCode: "TEST_UNKNOWN", failureReason: "audit row" },
    ++nowMs,
  );

  for (let i = 0; i < MAX_RETAINED_TERMINAL_REQUESTS + 35; i++) {
    const r = scheduler.store.enqueueRequest(
      {
        sandboxId: "sbx-final-hold",
        starcoreId: null,
        kind: "lifecycle",
        operation: "resume",
        durableTicket: false,
        schedulerEpoch: scheduler.schedulerEpoch,
      },
      ++nowMs,
    );
    scheduler.store.finalizeRequest(r.requestId, { status: "succeeded" }, ++nowMs);
  }
  const totalTerminalReqs = scheduler.countRequests({
    status: ["succeeded", "failed", "cancelled", "interrupted", "unknown_outcome"],
  });
  assert.equal(totalTerminalReqs, MAX_RETAINED_TERMINAL_REQUESTS, "Terminal requests must be bounded to 1000");
  assert.equal(
    scheduler.getRequest(preservedUnknown.requestId)?.status,
    "unknown_outcome",
    "unknown_outcome audit record must outlive routine succeeded request pruning",
  );

  for (let i = 0; i < MAX_RETAINED_TERMINAL_LEASES + 20; i++) {
    const l = scheduler.store.createLease(
      {
        sandboxId: "sbx-final-hold",
        schedulerEpoch: scheduler.schedulerEpoch,
        purpose: "prune-check",
      },
      ++nowMs,
    );
    scheduler.store.releaseLease(l.leaseId, { terminalStatus: "released" }, ++nowMs);
  }
  const allLeases = scheduler.listLeases();
  const activeLeases = allLeases.filter((l) => l.status === "active");
  const terminalLeases = allLeases.filter((l) => l.status !== "active");
  assert.equal(activeLeases.length, 1, "Active holdAgain lease must never be pruned");
  assert.equal(terminalLeases.length, MAX_RETAINED_TERMINAL_LEASES, "Terminal leases must be bounded to 1000");

  // 6.4 Shutdown while one request is `executing` (`execDispatched = true`) and one is `preparing`:
  // synchronously records `unknown_outcome` vs `interrupted`, and restart recovers cleanly with zero replay!
  const execReq = scheduler.store.enqueueRequest(
    {
      sandboxId: "sbx-final-hold",
      starcoreId: null,
      kind: "execute",
      operation: "execute",
      durableTicket: false,
      schedulerEpoch: scheduler.schedulerEpoch,
    },
    ++nowMs,
  );
  scheduler.store.markRequestExecuting(execReq.requestId, { leaseId: holdAgain.leaseId, execDispatched: true }, ++nowMs);
  // Link live lease to `execReq` by shutting down an explicit execute in-flight + a preparing activation
  scheduler.updatePolicy({ maxConcurrentRunning: 2 });
  let releaseResumeGate;
  rt.hooks.resume = async (id) => {
    if (id === "sbx-final-wake") {
      await new Promise((r) => {
        releaseResumeGate = r;
      });
    }
  };
  const midPrepWake = scheduler.submitLifecycleActivation("sbx-final-wake", { action: "wake" });
  for (let i = 0; i < 40 && scheduler.getRequest(midPrepWake.request.requestId)?.status !== "preparing"; i++) {
    await delay(10);
  }
  assert.equal(scheduler.getRequest(midPrepWake.request.requestId)?.status, "preparing");

  scheduler.shutdownSync();
  releaseResumeGate?.();
  assert.equal(scheduler.getRequest(midPrepWake.request.requestId)?.status, "interrupted");

  // Restart with a fresh `SandboxScheduler` epoch against the same SQLite DB (`sbx-final-wake` stayed frozen, `sbx-final-hold` stopped)
  rt.records.get("sbx-final-hold").state = "stopped";
  rt.records.get("sbx-final-hold").pid = null;
  rt.hooks.resume = undefined;
  const callsBeforeRestart = rt.calls.length;
  const restarted = new SandboxScheduler({
    db: conversations["db"],
    runtime: rt.runtime,
    runtimeConfigured: true,
    clock: () => ++nowMs,
    logs: new LogService(100, () => {}),
  });
  const recoveryReport = await restarted.initialize();
  assert.equal(recoveryReport.runtimeReachable, true);
  assert.equal(restarted.getRequest(execReq.requestId)?.status, "unknown_outcome");
  assert.equal(restarted.getSlotSummary().occupiedSlots, 0, "Zero ghost slots remain after restart reconciliation");
  const postRestartOps = rt.calls.slice(callsBeforeRestart).map((c) => c[0]);
  assert.equal(postRestartOps.includes("execute"), false, "unknown_outcome must NEVER be replayed on restart");
  restarted.shutdownSync();
});

test("7. S2-Final: cancel race 409 truth, malformed URL 400, 2-sample pressure hysteresis, startup close race, and WebUI detail abort", async (t) => {
  let nowMs = 1_766_000_000_000;
  let currentRemainingBytes = 500 * MiB;
  const rt = createControlledRuntime();
  rt.seedRecord("sbx-race-run", { state: "running", displayName: "Running Holder" });
  rt.seedRecord("sbx-race-frz", { state: "frozen", displayName: "Frozen Candidate" });

  const srv = await startTestServer(t, {
    sandboxRuntime: rt.runtime,
    sandboxSchedulerClock: () => nowMs,
    sandboxRetention: {
      memorySampleIntervalMs: 60_000,
      observeMemory: async () => ({
        status: "available",
        sampledAtMs: nowMs,
        budgets: [
          {
            limitBytes: 1024 * MiB,
            remainingBytes: currentRemainingBytes,
            currentBytes: 1024 * MiB - currentRemainingBytes + 64 * MiB,
            reclaimableCacheBytes: 64 * MiB,
            reserveBytes: 256 * MiB,
            recoveryBytes: 320 * MiB,
          },
        ],
        events: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0 },
      }),
    },
  });
  const token = await srv.getControlToken();
  for (let i = 0; i < 40 && !srv.getScheduler()?.isInitialized(); i++) {
    await delay(15);
  }
  const scheduler = srv.getScheduler();
  assert.ok(scheduler);

  // 7.1 Malformed percent-encoded URL -> 400 INVALID_INPUT (never 500)
  const badUrlRes = await fetch(`${srv.origin}/api/v1/sandbox/scheduler/instances/%E0%A4%A`, {
    headers: { "X-Stardust-Control-Token": token },
  });
  assert.equal(badUrlRes.status, 400);
  const badUrlBody = await badUrlRes.json();
  assert.equal(badUrlBody.code, "INVALID_INPUT");

  // 7.2 2-sample memory pressure hysteresis (`normal` -> `low_headroom` on 1st sample -> `pressure_active` on 2nd -> `normal` after 2 recovery samples)
  // Prevent auto-reclaim from stopping `sbx-race-frz` during hysteresis inspection by holding an active lease on `sbx-race-run` and keeping `freezeHibernateSeconds` high
  const activeRunLease = await scheduler.acquireLease({ sandboxId: "sbx-race-run", purpose: "keep-alive" });
  // Disable memoryPressureReclaim temporarily or hold pending request? Wait: with `memoryPressureReclaimEnabled: true`, let's put `sbx-race-frz` with `reconfigurationRequired: true` so `canRetain` is false (no auto-stop) while `observeMemory` stays true (`physicalState === "frozen"`)!
  rt.records.get("sbx-race-frz").reconfigurationRequired = true;
  await scheduler.reconcile();

  // Sample 0: healthy (`500 MiB >= 256 MiB`)
  await scheduler["retention"].sample();
  let ov = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, { headers: { "X-Stardust-Control-Token": token } })
  ).json();
  assert.equal(ov.memory.pressureState, "normal");

  // Sample 1 below reserve (`180 MiB < 256 MiB`): 1st sample -> `low_headroom` (NOT premature `pressure_active`)
  nowMs += 5_000;
  currentRemainingBytes = 180 * MiB;
  await scheduler["retention"].sample();
  ov = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, { headers: { "X-Stardust-Control-Token": token } })
  ).json();
  assert.equal(ov.memory.pressureState, "low_headroom");

  // Sample 2 below reserve (`170 MiB < 256 MiB`): 2nd consecutive low sample -> confirmed `pressure` (`pressure_unrelieved` because no eligible reclaim target could relieve pressure)
  nowMs += 5_000;
  currentRemainingBytes = 170 * MiB;
  await scheduler["retention"].sample();
  ov = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, { headers: { "X-Stardust-Control-Token": token } })
  ).json();
  assert.equal(
    ov.memory.pressureState === "pressure_active" || ov.memory.pressureState === "pressure_unrelieved",
    true,
    `Expected confirmed pressure on 2nd low sample, got ${ov.memory.pressureState}`,
  );

  // Recovery sample 1 (`400 MiB >= 320 MiB`): still under hysteresis until 2nd recovery sample
  nowMs += 5_000;
  currentRemainingBytes = 400 * MiB;
  await scheduler["retention"].sample();
  // Recovery sample 2 (`420 MiB >= 320 MiB`): pressure cleared -> `normal`
  nowMs += 5_000;
  currentRemainingBytes = 420 * MiB;
  await scheduler["retention"].sample();
  ov = await (
    await fetch(`${srv.origin}/api/v1/sandbox/scheduler`, { headers: { "X-Stardust-Control-Token": token } })
  ).json();
  assert.equal(ov.memory.pressureState, "normal");

  // 7.3 `queued -> preparing/executing` cancel race: returns authoritative 409 and NEVER interrupts active lease!
  rt.records.get("sbx-race-frz").reconfigurationRequired = false;
  await scheduler.reconcile();
  let queuedIdForRace = null;
  const waiterLeasePromise = scheduler.acquireLease({
    sandboxId: "sbx-race-frz",
    requestId: "sreq-cancel-race-0001",
    purpose: "race-target",
  });
  queuedIdForRace = "sreq-cancel-race-0001";
  assert.equal(scheduler.getRequest(queuedIdForRace)?.status, "queued");

  // Advance request out of `queued` into `executing` right before the user's POST /cancel arrives
  await activeRunLease.release({ outcome: "succeeded" });
  await scheduler.freezeSandbox("sbx-race-run", { reason: "manual" });
  const grantedRaceLease = await waiterLeasePromise;
  assert.equal(scheduler.getRequest(queuedIdForRace)?.status, "executing");

  const lateCancelRes = await fetch(
    `${srv.origin}/api/v1/sandbox/scheduler/requests/${encodeURIComponent(queuedIdForRace)}/cancel`,
    {
      method: "POST",
      headers: {
        "X-Stardust-Control-Token": token,
        Origin: srv.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    },
  );
  assert.equal(lateCancelRes.status, 409, "Late cancel after transition to executing must return 409");
  assert.equal(grantedRaceLease.isReleased(), false, "Late cancel must NOT interrupt active execution lease");
  assert.equal(grantedRaceLease.signal.aborted, false);
  await grantedRaceLease.release({ outcome: "succeeded" });

  // 7.4 WebUI aborts in-flight `openInstanceDetail` fetch immediately on route leave
  let capturedDetailSignal = null;
  let releaseDetailFetch;
  const dom = createSchedulerDomHarness(srv.origin, "#/model/sandbox/scheduler");
  t.after(() => dom.restore());
  const baseFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input, init = {}) => {
      const urlStr = typeof input === "string" ? input : input.url;
      if (urlStr.includes("/api/v1/sandbox/scheduler/instances/sbx-race-frz")) {
        capturedDetailSignal = init.signal ?? null;
        await new Promise((r) => {
          releaseDetailFetch = r;
        });
      }
      return baseFetch(input, init);
    },
  });

  const ui = initializeSandboxSchedulerUI();
  await ui.refresh({ manual: true });
  const frzRow = dom.byId.get("sbx-sched-instances-body").querySelector('[data-sandbox-id="sbx-race-frz"]');
  assert.ok(frzRow);
  frzRow.querySelector('[data-sbx-action="detail"]').click();
  for (let i = 0; i < 40 && !capturedDetailSignal; i++) {
    await delay(10);
  }
  assert.ok(capturedDetailSignal, "Instance detail fetch must carry an AbortSignal");
  assert.equal(capturedDetailSignal.aborted, false);

  // Switch away from `#/model/sandbox/scheduler` while detail request is still in-flight
  dom.fakeLoc.hash = "#/model/sandbox";
  dom.fakeWin.dispatchEvent(new Event("hashchange"));
  assert.equal(capturedDetailSignal.aborted, true, "Leaving scheduler route must abort in-flight detail request");
  releaseDetailFetch?.();
  ui.destroy();

  // 7.5 `server.close()` racing with `openConversations()` / `scheduler.initialize()` leaves zero unclosed scheduler
  let lateReadyCalled = false;
  let releaseSlowList;
  const slowRt = createControlledRuntime();
  slowRt.hooks.list = async () => {
    await new Promise((r) => {
      releaseSlowList = r;
    });
  };
  const raceRoot = makeTempDir("stardust-s2final-close-race-");
  t.after(() => safeRm(raceRoot));
  const raceShared = join(raceRoot, "shared");
  mkdirSync(raceShared, { recursive: true });
  const raceLogs = new LogService(50, () => {});
  const raceSetup = new SetupService(createConfigStore(raceShared));
  await raceSetup.completeInitialization({
    service: { description: "Close Race" },
    web: { title: "Stardust" },
  });
  const raceModel = {
    chat: async () => "ok",
    chatContext: async () => "ok",
    chatWithTools: async () => ({ content: "ok", toolCalls: [] }),
  };
  const raceExt = new ExtensionManager(raceShared, raceModel, [webChatExtension], raceLogs);
  const raceStorage = new StorageService({ durableRuntimeRoot: raceShared, logs: raceLogs });
  const raceConv = new ConversationService(raceModel, join(raceShared, "race.db"));
  const raceServer = createStardustServer({
    setupService: raceSetup,
    modelService: raceModel,
    conversationService: raceConv,
    extensionManager: raceExt,
    storageService: raceStorage,
    logService: raceLogs,
    sandboxRuntime: slowRt.runtime,
    onSandboxSchedulerReady: () => {
      lateReadyCalled = true;
    },
  });
  raceServer.listen(0, "127.0.0.1");
  await once(raceServer, "listening");
  for (let i = 0; i < 30 && !releaseSlowList; i++) {
    await delay(10);
  }
  raceServer.closeAllConnections();
  const closeDone = new Promise((r) => raceServer.close(r));
  releaseSlowList?.();
  await closeDone;
  await raceExt.shutdown();
  try {
    raceConv.close();
  } catch {}
  assert.equal(lateReadyCalled, false, "onSandboxSchedulerReady must not fire after serverClosing");
});

