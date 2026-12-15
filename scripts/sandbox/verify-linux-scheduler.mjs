#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
if (process.platform !== "linux" || process.getuid() === 0 || process.argv[2] !== "--confirm-linux-scheduler-check") {
  throw new Error("Usage as an unprivileged Linux Podman user: node --experimental-sqlite <verify-linux-scheduler.mjs> --confirm-linux-scheduler-check");
}

const dist = existsSync(new URL("./podman-runtime.js", import.meta.url))
  ? new URL("./", import.meta.url) : new URL("../../apps/server/dist/", import.meta.url);
const { PodmanRuntime } = await import(new URL("podman-runtime.js", dist).href);
const { SandboxScheduler } = await import(new URL("sandbox-scheduler.js", dist).href);
const { ExtensionManager } = await import(new URL("extension-manager.js", dist).href);
const { ToolRuns } = await import(new URL("tool-runs.js", dist).href);
const { LogService } = await import(new URL("logger.js", dist).href);
const { createSandboxAgentService } = await import(new URL("sandbox-agent-service.js", dist).href);
const { bundledExtensions } = await import(new URL("extensions/index.js", dist).href);

const directory = await mkdtemp(join(tmpdir(), "stardust-s2-2-"));
const db = new DatabaseSync(join(directory, "retention.sqlite"));
const runtime = new PodmanRuntime({ durableRuntimeRoot: directory });
const scheduler = new SandboxScheduler({ db, runtime });
const id = () => "sbx-s22-" + randomUUID().replaceAll("-", "");
const [first, second, third] = [id(), id(), id()];
const owned = [first, second, third];
// The scheduler's idle timer is unref'ed. Keep the standalone check alive
// while it waits for FIFO activation and bound the wait with the same timer.
const deadline = new AbortController();
const signal = deadline.signal;
const timeout = setTimeout(() => deadline.abort(new Error("S2.2/S3.2 Linux scheduler check timed out")), 270_000);

async function starttime(pid) {
  try {
    const raw = await readFile("/proc/" + pid + "/stat", "utf8");
    const value = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
    assert.match(value, /^\d+$/);
    return value;
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ESRCH") return null;
    throw err;
  }
}

async function kernelFrozen(pid) {
  const membership = await readFile("/proc/" + pid + "/cgroup", "utf8");
  const scope = membership.split("\n").find(line => line.startsWith("0::"))?.slice(3);
  assert.ok(scope?.startsWith("/") && !scope.split("/").includes(".."), "readable unified cgroup membership");
  return /^frozen 1$/m.test(await readFile(join("/sys/fs/cgroup", scope, "cgroup.events"), "utf8"));
}

async function waitForState(sandboxId, expected) {
  while (scheduler.getInstance(sandboxId)?.schedulingState !== expected) {
    await delay(100, undefined, { signal });
  }
  return runtime.inspect(sandboxId, { signal });
}

function request(sandboxId, requestId) {
  const pending = scheduler.acquireLease({
    sandboxId, requestId, createIfMissing: {}, signal, allowDegradedForAdminVerify: true,
  });
  void pending.catch(() => {});
  return pending;
}

async function execute(sandboxId, script) {
  const result = await scheduler.execute({
    sandboxId, signal, allowDegradedForAdminVerify: true,
    execution: { argv: ["/bin/bash", "-ec", script], timeoutMs: 30_000 },
  });
  assert.equal(result.execution.exitCode, 0, result.execution.stderr);
}

let testError;
try {
  const initialized = await scheduler.initialize({ signal });
  assert.equal(initialized.runtimeReachable, true, "Rootless Podman must be available");
  scheduler.updatePolicy({ idleFreezeSeconds: 10, freezeHibernateSeconds: 30, memoryPressureReclaimEnabled: false });

  const active = await request(first, "req-s22-first");
  await execute(first, [
    "mkdir -p /home/agent/s22/fixture",
    "cd /home/agent/s22",
    "printf 'note\\n' > /home/agent/s22/note.txt",
    "printf 'artifact\\n' > /output/s22.txt",
    "printf 'rootfs\\n' > /tmp/s22-rootfs.txt",
    "printf '%s\\n' '{\"name\":\"stardust-s22-fixture\",\"version\":\"1.0.0\",\"main\":\"index.js\"}' > fixture/package.json",
    "printf '%s\\n' 'module.exports = 42' > fixture/index.js",
    "npm pack --offline --ignore-scripts ./fixture",
    "npm install --offline --ignore-scripts --no-audit --no-fund ./stardust-s22-fixture-1.0.0.tgz",
    "rm -r fixture stardust-s22-fixture-1.0.0.tgz",
    "node -e 'if (require(\"stardust-s22-fixture\") !== 42) process.exit(1)'",
  ].join("\n"));

  const initial = await runtime.inspect(first, { signal });
  assert.ok(initial.running && !initial.paused && initial.pid);
  const originalStart = await starttime(initial.pid);
  assert.ok(originalStart);

  const b = request(second, "req-s22-second");
  const c = request(third, "req-s22-third");
  await delay(11_000, undefined, { signal });
  const stillActive = await runtime.inspect(first, { signal });
  assert.ok(stillActive.running && !stillActive.paused);
  assert.equal(stillActive.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(scheduler.getRequest("req-s22-second").status, "queued");
  assert.equal(scheduler.getRequest("req-s22-third").status, "queued");
  await active.release();

  const bLease = await b;
  const frozen = await runtime.inspect(first, { signal });
  assert.equal(frozen.state, "frozen");
  assert.ok(frozen.paused && !frozen.running);
  assert.equal(frozen.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(await kernelFrozen(initial.pid), true);
  assert.equal(scheduler.getRequest("req-s22-third").status, "queued");

  const waking = request(first, "req-s22-resume");
  await bLease.release();
  const cLease = await c;
  assert.equal(scheduler.getRequest("req-s22-resume").status, "queued");
  await cLease.release();

  const resumed = await waking;
  const running = await runtime.inspect(first, { signal });
  assert.ok(running.running && !running.paused);
  assert.equal(running.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);
  assert.equal(await kernelFrozen(initial.pid), false);
  await resumed.release();

  // S2.2.1 live verification: with `maxConcurrentRunning = 1`, let Sandbox B (`second`) hold an active lease
  // and run an in-flight task while Sandbox A (`first`) is `frozen` and reaches `freezeHibernateSeconds`.
  assert.equal(scheduler.getPolicy().maxConcurrentRunning, 1);
  const refrozen = await waitForState(first, "frozen");
  assert.equal(refrozen.state, "frozen");
  assert.ok(refrozen.paused && !refrozen.running);
  assert.equal(refrozen.pid, initial.pid);
  assert.equal(await starttime(initial.pid), originalStart);

  const bHoldLease = await request(second, "req-s221-b-hold");
  const bBefore = await runtime.inspect(second, { signal });
  assert.ok(bBefore.running && !bBefore.paused && bBefore.pid);
  const bHoldStart = await starttime(bBefore.pid);
  assert.ok(bHoldStart);
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
  assert.equal(scheduler.getSlotSummary().availableSlots, 0);

  let reclaimWindowActive = false;
  let reclaimStopObserved = false;
  let commandsEnteredADuringReclaim = 0;
  let queuedDuringReclaim = null;

  const origExecute = runtime.execute.bind(runtime);
  const origStop = runtime.stop.bind(runtime);
  runtime.execute = async (targetId, req) => {
    if (targetId === first && (reclaimWindowActive || scheduler.getInstance(first)?.reclaimLaneHeld)) {
      commandsEnteredADuringReclaim++;
    }
    return origExecute(targetId, req);
  };
  runtime.stop = async (targetId, opts) => {
    if (targetId === first) {
      reclaimWindowActive = true;
      reclaimStopObserved = true;
      const midSnap = scheduler.getSchedulingSnapshot();
      assert.equal(midSnap.slots.maxConcurrentRunning, 1);
      assert.equal(midSnap.slots.occupiedSlots, 1, "Sandbox B still holds the sole business slot during A's reclaim");
      assert.equal(midSnap.reclaim.maxConcurrentReclaims, 1);
      assert.equal(midSnap.reclaim.occupiedReclaims, 1);
      assert.equal(midSnap.reclaim.reclaimingSandboxId, first);
      assert.equal(midSnap.reclaim.reclaimReason, "policy_hibernate");
      queuedDuringReclaim = scheduler.execute({
        sandboxId: first,
        requestId: "req-s221-during-reclaim",
        signal,
        allowDegradedForAdminVerify: true,
        execution: { argv: ["/bin/bash", "-ec", "printf 'after-reclaim'"], timeoutMs: 30_000 },
      });
      void queuedDuringReclaim.catch(() => {});
      assert.equal(scheduler.getRequest("req-s221-during-reclaim")?.status, "queued");
    }
    try {
      return await origStop(targetId, opts);
    } finally {
      if (targetId === first) reclaimWindowActive = false;
    }
  };

  let bTaskSettled = false;
  const bInFlightTask = scheduler.execute({
    sandboxId: second,
    requestId: "req-s221-b-inflight",
    signal,
    allowDegradedForAdminVerify: true,
    execution: {
      argv: [
        "/bin/bash",
        "-ec",
        "rm -f /tmp/s221-release-b; for _ in $(seq 1 450); do [ -f /tmp/s221-release-b ] && break; sleep 0.2; done; test -f /tmp/s221-release-b; rm -f /tmp/s221-release-b; printf 'b-task-ok'",
      ],
      timeoutMs: 120_000,
    },
  }).finally(() => {
    bTaskSettled = true;
  });
  void bInFlightTask.catch(() => {});

  // Sandbox A MUST physically stop via the independent Reclaim Lane BEFORE Sandbox B releases its lease!
  const stopped = await waitForState(first, "hibernated");
  assert.equal(reclaimStopObserved, true);
  assert.equal(bHoldLease.isReleased(), false);
  assert.equal(bHoldLease.signal.aborted, false);
  assert.equal(bTaskSettled, false, "Sandbox B in-flight task must still be running uninterrupted when A finishes stopping");

  const bDuring = await runtime.inspect(second, { signal });
  assert.ok(bDuring.running && !bDuring.paused);
  assert.equal(bDuring.pid, bBefore.pid);
  assert.equal(await starttime(bBefore.pid), bHoldStart);

  // Verify A's original process terminated, active process memory is 0, and zero commands entered A during reclaim
  assert.equal(stopped.state, "stopped");
  assert.ok(!stopped.running && !stopped.paused);
  assert.equal(stopped.pid, null);
  assert.equal(stopped.memoryUsageBytes, 0);
  assert.notEqual(await starttime(initial.pid), originalStart);
  assert.equal(commandsEnteredADuringReclaim, 0);
  assert.ok(queuedDuringReclaim);
  assert.equal(scheduler.getRequest("req-s221-during-reclaim")?.status, "queued");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.occupiedReclaims, 0);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.result, "confirmed");

  // Complete Sandbox B's in-flight task cleanly and release the business slot
  runtime.execute = origExecute;
  runtime.stop = origStop;
  await execute(second, "touch /tmp/s221-release-b");
  const bTaskResult = await bInFlightTask;
  assert.equal(bTaskResult.execution.exitCode, 0, bTaskResult.execution.stderr);
  assert.equal(bTaskResult.execution.stdout, "b-task-ok");
  assert.equal(bTaskResult.execution.cancelled, false);
  assert.equal(bTaskResult.execution.timedOut, false);
  await bHoldLease.release();
  await scheduler.freezeSandbox(second, { signal });

  // Queued request on Sandbox A now acquires the freed business slot and restarts A cleanly
  const queuedExecResult = await queuedDuringReclaim;
  assert.equal(queuedExecResult.execution.exitCode, 0, queuedExecResult.execution.stderr);
  assert.equal(queuedExecResult.execution.stdout, "after-reclaim");

  const restarted = await request(first, "req-s22-restart");
  const after = await runtime.inspect(first, { signal });
  assert.ok(after.running && !after.paused);
  assert.equal(after.containerId, initial.containerId);
  assert.ok(after.pid !== initial.pid || await starttime(after.pid) !== originalStart);
  await execute(first, [
    'test "$(cat /home/agent/s22/note.txt)" = note',
    'test "$(cat /output/s22.txt)" = artifact',
    'test "$(cat /tmp/s22-rootfs.txt)" = rootfs',
    "cd /home/agent/s22",
    "node -e 'if (require(\"stardust-s22-fixture\") !== 42) process.exit(1)'",
  ].join("\n"));
  await restarted.release();
  await scheduler.freezeSandbox(first, { signal });

  // S3.2 live Rootless Podman + real Python 3 autonomous Agent execution check:
  // (a) Verify degraded Runtime on unverified shared /tmp fails closed without allowDegradedForAdminVerify bypass
  await runtime.probe({ mode: "lightweight", signal });
  const extDir = join(directory, "s32-extensions");
  await mkdir(extDir, { recursive: true, mode: 0o700 });
  const logs = new LogService(200, () => {});
  let extManager = null;
  let toolRuns = null;
  let s32Scheduler = null;
  try {
    extManager = new ExtensionManager(extDir, { chat: async () => "ok" }, bundledExtensions, logs);
    await extManager.install("sandbox");
    await extManager.enable("sandbox");

    const webCallerMeta = {
      agentId: "stardust-main",
      source: { starcoreId: "web-chat", channelId: "web", conversationId: "s32-live" },
    };

    if (runtime.getCachedCapabilities().status === "degraded") {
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
        "sandbox_create",
        { displayName: "degraded-blocked" },
        signal,
        webCallerMeta,
      );
      assert.equal(degradedCreate.status, "failed");
      assert.equal(degradedCreate.code, "RUNTIME_CAPABILITY_DEGRADED");
    }

    // Stop the S2.2 scheduler instance (and its 10s/30s retention timer) before opening s32Scheduler on the same SQLite DB
    scheduler.shutdownSync();

    // (b) Live multi-turn ToolRuns Agent loop executing real Python 3 inside Rootless Podman container
    // (CI /tmp lacks a dedicated loopback disk mount; wrap ONLY the CI harness adapter while executing real Podman containers & Python 3)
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
              assert.equal(Boolean(arg1?.allowDegradedForAdminVerify), false, "Core must never set allowDegradedForAdminVerify");
              if (typeof arg1?.id === "string" && !owned.includes(arg1.id)) {
                owned.push(arg1.id);
              }
              return target.create({ ...arg1, allowDegradedForAdminVerify: true });
            }
            assert.equal(Boolean(arg2?.allowDegradedForAdminVerify), false, "Core must never set allowDegradedForAdminVerify");
            return target[prop](arg1, { ...arg2, allowDegradedForAdminVerify: true });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    s32Scheduler = new SandboxScheduler({ db, runtime: ciVerifiedRuntime });
    await s32Scheduler.initialize({ signal });
    s32Scheduler.updatePolicy({
      idleFreezeSeconds: 180,
      freezeHibernateSeconds: 600,
      memoryPressureReclaimEnabled: false,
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
    let modelAssertionError = null;
    const liveAgentModel = {
      async chatWithTools(messages) {
        try {
          modelStep++;
        const last = messages.at(-1);
        if (modelStep === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c0", name: "sandbox_status", arguments: "{}" }],
          };
        }
        if (modelStep === 2) {
          const statusPayload = JSON.parse(last.content);
          assert.equal(statusPayload.status, "completed");
          assert.equal(statusPayload.data.state, "ready");
          assert.equal(statusPayload.data.commandExecAvailable, true);
          return {
            content: "",
            toolCalls: [{ id: "c1", name: "sandbox_list", arguments: "{}" }],
          };
        }
        if (modelStep === 3) {
          const listPayload = JSON.parse(last.content);
          assert.equal(listPayload.status, "completed");
          // Legacy S2 sandboxes (`first`, `second`, `third`) MUST NOT be enumerated as Agent-owned!
          assert.equal(listPayload.data.total, 0);
          return {
            content: "",
            toolCalls: [
              {
                id: "c2",
                name: "sandbox_create",
                arguments: JSON.stringify({ displayName: "s32-live-py", purpose: "Live Python Hello World" }),
              },
            ],
          };
        }
        if (modelStep === 4) {
          const createPayload = JSON.parse(last.content);
          assert.equal(createPayload.status, "completed");
          createdS32Id = createPayload.data.sandboxId;
          if (!owned.includes(createdS32Id)) owned.push(createdS32Id);
          return {
            content: "",
            toolCalls: [
              {
                id: "c2b",
                name: "sandbox_inspect",
                arguments: JSON.stringify({ sandboxId: createdS32Id }),
              },
            ],
          };
        }
        if (modelStep === 5) {
          const inspectPayload = JSON.parse(last.content);
          assert.equal(inspectPayload.status, "completed");
          assert.equal(inspectPayload.data.exists, true);
          assert.equal(inspectPayload.data.reusable, true);
          return {
            content: "",
            toolCalls: [
              {
                id: "c3",
                name: "sandbox_execute",
                arguments: JSON.stringify({
                  sandboxId: createdS32Id,
                  command: "cat <<'EOF' > /home/agent/hello_s32.py\nimport sys\nprint('Hello, Stardust S3.2 from Python ' + sys.version.split()[0])\nEOF",
                }),
              },
            ],
          };
        }
        if (modelStep === 6) {
          const writePayload = JSON.parse(last.content);
          assert.equal(writePayload.status, "completed");
          assert.equal(writePayload.data.exitCode, 0);
          return {
            content: "",
            toolCalls: [
              {
                id: "c4",
                name: "sandbox_execute",
                arguments: JSON.stringify({
                  sandboxId: createdS32Id,
                  argv: ["python3", "/home/agent/hello_s32.py"],
                }),
              },
            ],
          };
        }
        if (modelStep === 7) {
          const runPayload = JSON.parse(last.content);
          assert.equal(runPayload.status, "completed");
          assert.equal(runPayload.data.exitCode, 0);
          assert.match(runPayload.data.stdout, /^Hello, Stardust S3\.2 from Python 3\./);
          return {
            content: "",
            toolCalls: [
              {
                id: "c5",
                name: "sandbox_destroy",
                arguments: JSON.stringify({ sandboxId: createdS32Id }),
              },
            ],
          };
        }
          const destroyPayload = JSON.parse(last.content);
          assert.equal(destroyPayload.status, "completed");
          assert.equal(destroyPayload.data.destroyed, true);
          return { content: "Live Python OK: " + createdS32Id, toolCalls: [] };
        } catch (err) {
          modelAssertionError ??= err;
          throw err;
        }
      },
    };

    toolRuns = new ToolRuns(liveAgentModel, extManager, logs);
    const onDeadlineAbort = () => toolRuns?.shutdown();
    signal.addEventListener("abort", onDeadlineAbort, { once: true });
    try {
      const runId = toolRuns.start(
        "web:s32-live",
        "Write and execute Python Hello World",
        undefined,
        {
          searchHistory: () => [],
          activity: () => {},
          maxToolCalls: 12,
        },
        { starcoreId: "web-chat", channelId: "web", conversationId: "s32-live" },
      );
      while (["working", "executing"].includes(toolRuns.get("web:s32-live", runId).status)) {
        await delay(50, undefined, { signal });
      }
      const finalRun = toolRuns.get("web:s32-live", runId);
      if (modelAssertionError) throw modelAssertionError;
      assert.equal(finalRun.status, "done", finalRun.error);
      assert.ok(createdS32Id);
      assert.match(finalRun.reply, /^Live Python OK: sbx-/);
    } finally {
      signal.removeEventListener("abort", onDeadlineAbort);
    }

    // Unowned S2 sandbox (`first`) and destroyed S3.2 sandbox (`createdS32Id`) must both reject execution!
    const unownedExec = await extManager.executeTool(
      "sandbox_execute",
      { sandboxId: first, command: "id" },
      signal,
      webCallerMeta,
    );
    assert.equal(unownedExec.status, "failed");
    assert.equal(unownedExec.code, "SANDBOX_OWNERSHIP_MISMATCH");

    const staleExec = await extManager.executeTool(
      "sandbox_execute",
      { sandboxId: createdS32Id, command: "id" },
      signal,
      webCallerMeta,
    );
    assert.equal(staleExec.status, "failed");
    assert.equal(staleExec.code, "SANDBOX_DESTROYED");
  } finally {
    toolRuns?.shutdown();
    if (extManager) {
      await extManager.shutdown().catch(() => {});
    }
    s32Scheduler?.shutdownSync();
  }
} catch (err) {
  testError = err;
} finally {
  clearTimeout(timeout);
  scheduler.shutdownSync();
  db.close();
  const cleanupErrors = [];
  for (const sandboxId of owned) {
    try {
      await runtime.destroy(sandboxId);
    } catch (err) {
      if (err.code !== "SANDBOX_NOT_FOUND") cleanupErrors.push(err);
    }
  }
  if (cleanupErrors.length) {
    throw new AggregateError(
      [...(testError ? [testError] : []), ...cleanupErrors],
      "Scheduler check cleanup failed. Local test state retained at " + directory,
    );
  }
  await rm(directory, { recursive: true, force: true });
}
if (testError) throw testError;
console.log("S2.2 Linux scheduler check passed");

