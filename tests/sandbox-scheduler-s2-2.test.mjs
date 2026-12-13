import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SandboxScheduler } from "../apps/server/dist/sandbox-scheduler.js";
import { SandboxRuntimeError } from "../apps/server/dist/sandbox-runtime.js";
import { createSandboxMemoryObserver } from "../apps/server/dist/sandbox-memory-observer.js";

const logEntries = [];
const logs = { write: (...args) => logEntries.push(args) };
const epochStart = 1_700_000_000_000;

function fakeTime() {
  let time = epochStart;
  const timers = new Map();
  return {
    now: () => time,
    timers,
    schedule(callback, delay) {
      assert.ok(timers.size === 0, "coordinator maintains one pending timer");
      const token = Symbol();
      timers.set(token, { at: time + delay, callback });
      return () => timers.delete(token);
    },
    async advance(ms = 0) {
      time += ms;
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= time);
      for (const [token, timer] of due) {
        timers.delete(token);
        timer.callback();
      }
      await setImmediate();
    },
  };
}

function fakeRuntime() {
  const records = new Map();
  const calls = [];
  const hooks = {};
  let pid = 100;
  function record(id) {
    const found = records.get(id);
    if (!found) throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, "absent");
    return found;
  }
  function set(id, state) {
    const entry = record(id);
    entry.state = state;
    if (state === "running" && !entry.pid) entry.pid = ++pid;
    if (state === "stopped" || state === "created") entry.pid = null;
  }
  const runtime = {
    async list({ signal } = {}) {
      calls.push(["list"]);
      await hooks.list?.(signal);
      return [...records.values()];
    },
    async inspect(id, { signal } = {}) {
      calls.push(["inspect", id]);
      await hooks.inspect?.(id, signal);
      const value = record(id);
      return { ...value, paused: value.state === "frozen", running: value.state === "running" };
    },
    async create({ id, starcoreId = null }) {
      assert.equal(records.has(id), false);
      calls.push(["create", id]);
      records.set(id, {
        id, starcoreId, displayName: null, state: "created", pid: null, adminInterventionRequired: false,
        mountStatus: { reconfigurationRequired: false, reason: null },
        storage: {
          rootfs: new Map(),
          homeVolume: new Map(),
          outputVolume: new Map(),
          installedDeps: new Set(),
          ephemeralMemory: new Map(),
        },
      });
    },
    async start(id) {
      calls.push(["start", id]);
      assert.ok(["created", "stopped"].includes(record(id).state));
      set(id, "running");
    },
    async resume(id) {
      calls.push(["resume", id]);
      assert.equal(record(id).state, "frozen");
      set(id, "running");
    },
    async freeze(id, { signal } = {}) {
      calls.push(["freeze", id]);
      assert.equal(record(id).state, "running");
      if (await hooks.freeze?.(id, signal) === false) return;
      set(id, "frozen");
    },
    async stop(id, { signal, timeoutSeconds } = {}) {
      calls.push(["stop", id]);
      const rec = record(id);
      assert.ok(["running", "frozen"].includes(rec.state));
      const prevState = rec.state;
      if (await hooks.beforeUnpauseStop?.(id, signal, timeoutSeconds) === false) return;
      set(id, "running"); // Podman temporarily unpauses before stop.
      if (await hooks.stop?.(id, signal, { prevState, timeoutSeconds }) === false) return;
      rec.storage?.ephemeralMemory.clear();
      set(id, "stopped");
    },
    async execute(id, req = {}) {
      const cmd = req.argv ? req.argv.join(" ") : (req.shellCommand ?? "");
      calls.push(["execute", id, cmd]);
      await hooks.execute?.(id, req);
      const rec = record(id);
      if (rec.state !== "running") {
        throw new SandboxRuntimeError("SANDBOX_INVALID_STATE", 409, `sandbox ${id} is ${rec.state}`);
      }
      const custom = await hooks.onExecute?.(id, req, rec);
      const stdout = custom?.stdout ?? `ok:${id}:${cmd}`;
      return {
        sandboxId: id,
        execId: `exec-${calls.length}`,
        exitCode: custom?.exitCode ?? 0,
        stdout,
        stderr: custom?.stderr ?? "",
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        processConverged: true,
        convergenceAction: "none",
      };
    },
    async convergeRevokedMounts(opts = {}) {
      calls.push(["revoke"]);
      const custom = await hooks.revoke?.(opts);
      return custom ?? null;
    },
    async reconfigureMounts(id) {
      await hooks.reconfigure?.(id);
      record(id).mountStatus = { reconfigurationRequired: false };
    },
    async destroy(id) {
      calls.push(["destroy", id]);
      record(id);
      records.delete(id);
    },
  };
  return { runtime, calls, hooks, records, set };
}

function latch() {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  return {
    entered: entered.promise,
    open: gate.resolve,
    async wait() {
      entered.resolve();
      await gate.promise;
    },
  };
}

const unavailable = sampledAtMs => ({ status: "unavailable", reason: "unsupported", sampledAtMs });

async function setup(t, { time = fakeTime(), ctrl = fakeRuntime(), db = new DatabaseSync(":memory:"), memory } = {}) {
  const scheduler = new SandboxScheduler({
    runtime: ctrl.runtime, db, clock: time.now, logs,
    retention: { schedule: time.schedule, observeMemory: memory ?? (async () => unavailable(time.now())) },
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    scheduler.shutdownSync();
    db.close();
  };
  t.after(close);
  await scheduler.initialize();
  return { scheduler, time, ctrl, close, db };
}

test("S2.2 defaults, physical freeze/stop boundaries and both kinds of wake", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  assert.equal(time.timers.size, 0);
  const id = "sbx-boundary";
  await scheduler.createSandbox({ id, autoStart: true });
  const originalPid = ctrl.records.get(id).pid;
  await time.advance(179_999);
  assert.equal(ctrl.records.get(id).state, "running");
  await time.advance(1);
  assert.equal(ctrl.records.get(id).state, "frozen");
  assert.equal(ctrl.records.get(id).pid, originalPid);
  assert.equal(scheduler.getInstance(id).slotHeld, false);

  const waking = await scheduler.acquireLease({ sandboxId: id });
  assert.equal(ctrl.records.get(id).pid, originalPid);
  assert.equal(ctrl.records.get(id).state, "running");
  await waking.release();
  await time.advance(180_000);
  await time.advance(599_999);
  assert.equal(ctrl.records.get(id).state, "frozen");
  await time.advance(1);
  assert.equal(ctrl.records.get(id).state, "stopped");
  assert.equal(ctrl.records.get(id).pid, null);
  assert.equal(scheduler.getInstance(id).schedulingState, "hibernated");
  const restarting = await scheduler.acquireLease({ sandboxId: id, createIfMissing: {} });
  assert.notEqual(ctrl.records.get(id).pid, originalPid);
  assert.equal(ctrl.calls.filter(([op]) => op === "create").length, 1);
  assert.deepEqual(ctrl.calls.filter(([op]) => op === "start" || op === "resume").map(([op]) => op), [
    "start", "resume", "start",
  ]);
  await restarting.release();
});

test("S2.2 long and multiple leases protect process and the final release sets the deadline", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-compile";
  const a = await scheduler.acquireLease({ sandboxId: id, createIfMissing: {} });
  const b = await scheduler.acquireLease({ sandboxId: id });
  await time.advance(3_600_000);
  assert.equal(ctrl.records.get(id).state, "running");
  await a.release();
  await time.advance(3_600_000);
  assert.equal(scheduler.getInstance(id).idleSinceMs, null);
  await b.release();
  assert.equal(scheduler.getInstance(id).idleSinceMs, time.now());
  await time.advance(170_000);
  const c = await scheduler.acquireLease({ sandboxId: id });
  await c.release();
  await time.advance(10_000);
  assert.equal(ctrl.records.get(id).state, "running");
  await time.advance(170_000);
  assert.equal(ctrl.records.get(id).state, "frozen");
});

test("S2.2 incoming request and new policy invalidate a snapshot during physical preflight", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-racecase";
  await scheduler.createSandbox({ id, autoStart: true });
  const inspection = latch();
  ctrl.hooks.inspect = () => inspection.wait();
  await time.advance(180_000);
  await inspection.entered;
  const next = scheduler.acquireLease({ sandboxId: id, requestId: "req-new-use" });
  assert.equal(scheduler.getRequest("req-new-use").status, "queued");
  scheduler.updatePolicy({ idleFreezeSeconds: 200 });
  delete ctrl.hooks.inspect;
  inspection.open();
  const lease = await next;
  await lease.release();
  await time.advance(199_999);
  assert.equal(ctrl.records.get(id).state, "running");
  assert.equal(ctrl.calls.filter(([op]) => op === "freeze").length, 0);
  await time.advance(1);
  assert.equal(ctrl.records.get(id).state, "frozen");
});

test("S2.2 a captured candidate cannot reuse elapsed idle time after a complete lease", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const one = "sbx-firstcase";
  const two = "sbx-second";
  scheduler.updatePolicy({ maxConcurrentRunning: 2 });
  await scheduler.createSandbox({ id: one, autoStart: true });
  await scheduler.createSandbox({ id: two, autoStart: true });
  const inspection = latch();
  ctrl.hooks.inspect = id => id === one ? inspection.wait() : undefined;
  await time.advance(180_000);
  await inspection.entered;
  const newUse = await scheduler.acquireLease({ sandboxId: two });
  await newUse.release();
  delete ctrl.hooks.inspect;
  inspection.open();
  await time.advance();
  assert.equal(ctrl.records.get(one).state, "frozen");
  assert.equal(ctrl.records.get(two).state, "running");
  await time.advance(180_000);
  assert.equal(ctrl.records.get(two).state, "frozen");
});

test("S2.2.1 FIFO follows confirmed freeze and frozen sandbox hibernates via independent reclaim lane while sole business slot is occupied", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const first = "sbx-firstcase";
  const second = "sbx-second";
  const third = "sbx-thirdcase";
  await scheduler.createSandbox({ id: first, autoStart: true });
  const freezeGate = latch();
  const stopGate = latch();
  ctrl.hooks.freeze = () => freezeGate.wait();
  const b = scheduler.acquireLease({ sandboxId: second, requestId: "req-fifo-b", createIfMissing: {} });
  await time.advance(180_000);
  await freezeGate.entered;
  assert.equal(ctrl.records.get(first).state, "running");
  assert.equal(scheduler.getRequest("req-fifo-b").status, "queued");
  delete ctrl.hooks.freeze;
  freezeGate.open();
  const bLease = await b;
  assert.equal(ctrl.records.get(first).state, "frozen");
  assert.equal(ctrl.records.get(second).state, "running");

  // S2.2.1: Even though `second` occupies 1/1 business running slots, `first` MUST enter the dedicated Reclaim Lane at 600s!
  ctrl.hooks.stop = () => stopGate.wait();
  await time.advance(600_000);
  await stopGate.entered;
  assert.equal(ctrl.records.get(first).state, "running", "temporary unpause inside controlled reclaim lane");
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1, "reclaim lane does NOT consume a business running slot");
  assert.equal(scheduler.getSlotSummary().availableSlots, 0);
  const snapDuringReclaim = scheduler.getSchedulingSnapshot();
  assert.equal(snapDuringReclaim.reclaim.maxConcurrentReclaims, 1);
  assert.equal(snapDuringReclaim.reclaim.occupiedReclaims, 1);
  assert.equal(snapDuringReclaim.reclaim.availableReclaims, 0);
  assert.equal(snapDuringReclaim.reclaim.reclaimingSandboxId, first);
  assert.equal(snapDuringReclaim.reclaim.reclaimReason, "policy_hibernate");
  assert.equal(typeof snapDuringReclaim.reclaim.reclaimStartedAtMs, "number");
  assert.equal(bLease.signal.aborted, false, "active lease on second sandbox is completely unaffected");
  assert.equal(bLease.isReleased(), false);

  const c = scheduler.acquireLease({ sandboxId: third, requestId: "req-fifo-c", createIfMissing: {} });
  const same = scheduler.acquireLease({ sandboxId: first, requestId: "req-fifo-d" });
  assert.equal(scheduler.getRequest("req-fifo-c").status, "queued");
  assert.equal(scheduler.getRequest("req-fifo-d").status, "queued");

  delete ctrl.hooks.stop;
  stopGate.open();
  await time.advance(0);
  // `first` has completed physical stop BEFORE `second` releases its business lease!
  assert.equal(ctrl.records.get(first).state, "stopped");
  assert.equal(ctrl.records.get(first).pid, null);
  assert.equal(scheduler.getInstance(first).schedulingState, "hibernated");
  assert.equal(scheduler.getInstance(first).reclaimLaneHeld, false);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.occupiedReclaims, 0);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.result, "confirmed");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.reason, "policy_hibernate");
  assert.equal(bLease.isReleased(), false);
  assert.equal(ctrl.records.get(second).state, "running");

  // Business FIFO queue still advances strictly on business running slots
  await bLease.release();
  await scheduler.freezeSandbox(second);
  const cLease = await c;
  assert.equal(scheduler.getRequest("req-fifo-d").status, "queued");
  await cLease.release();
  await scheduler.freezeSandbox(third);
  const restored = await same;
  assert.equal(ctrl.records.get(first).state, "running");
  await restored.release();
});

function sample(time, low) {
  return {
    status: "available", sampledAtMs: time.now(), events: { high: 0 },
    budgets: [{ limitBytes: 1000, remainingBytes: low ? 50 : 400, reserveBytes: 250, recoveryBytes: 300 }],
  };
}

test("S2.2 pressure uses two samples, oldest freeze first, and physically resamples each stop", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const samples = [];
  const { scheduler } = await setup(t, {
    time, ctrl, memory: async () => {
      const stopped = [...ctrl.records.values()].filter(r => r.state === "stopped").length;
      samples.push(stopped);
      return sample(time, stopped < 2);
    },
  });
  for (const id of ["sbx-oldercase", "sbx-middle", "sbx-newercase"]) {
    await scheduler.createSandbox({ id, autoStart: true });
    await scheduler.freezeSandbox(id);
    await time.advance(1);
  }
  await time.advance(15_000);
  assert.deepEqual(samples, [0]);
  assert.equal(ctrl.records.get("sbx-oldercase").state, "frozen");
  await time.advance(15_000);
  assert.deepEqual(ctrl.calls.filter(([op]) => op === "stop"), [
    ["stop", "sbx-oldercase"], ["stop", "sbx-middle"],
  ]);
  assert.deepEqual(samples, [0, 0, 1, 2]);
  assert.equal(ctrl.records.get("sbx-newercase").state, "frozen");
  assert.equal(scheduler.getSchedulingSnapshot().retention.memory.remainingBudgetBytes, 400);
  await time.advance(15_000);
  assert.equal(scheduler.getSchedulingSnapshot().retention.memory.pressure, false);
});

test("S2.2 pressure cannot preempt live leases and the switch leaves timed hibernation enabled", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const { scheduler } = await setup(t, { time, ctrl, memory: async () => sample(time, true) });
  const active = await scheduler.acquireLease({ sandboxId: "sbx-active", createIfMissing: {} });
  await time.advance(15_000);
  await time.advance(15_000);
  assert.equal(ctrl.records.get("sbx-active").state, "running");
  assert.equal(scheduler.getSchedulingSnapshot().retention.memory.unresolved, true);
  assert.equal(active.signal.aborted, false);
  await active.release();
  await scheduler.freezeSandbox("sbx-active");
  scheduler.updatePolicy({ memoryPressureReclaimEnabled: false });
  await time.advance(599_999);
  assert.equal(ctrl.records.get("sbx-active").state, "frozen");
  await time.advance(1);
  assert.equal(ctrl.records.get("sbx-active").state, "stopped");
});

test("S2.2.1 confirmed pressure reclaims frozen sandbox without starvation across continuous FIFO queue handoffs", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const retained = "sbx-old-frozen";
  const { scheduler } = await setup(t, {
    time, ctrl, memory: async () => sample(time, ctrl.records.get(retained)?.state !== "stopped"),
  });
  // Keep the timed deadline beyond the entire test so the stop MUST come from the pressure policy.
  scheduler.updatePolicy({ idleFreezeSeconds: 10, freezeHibernateSeconds: 1200 });
  await scheduler.createSandbox({ id: retained, autoStart: true });
  await scheduler.freezeSandbox(retained);

  let runningId = "sbx-contender-0";
  let lease = await scheduler.acquireLease({ sandboxId: runningId, createIfMissing: {} });

  // Queue FIFO contenders BEFORE pressure confirms so both business slot occupancy AND FIFO queue exist continuously!
  const pending1 = scheduler.acquireLease({
    sandboxId: "sbx-contender-1",
    requestId: "req-pressure-contender-1",
    createIfMissing: {},
  });
  const pending2 = scheduler.acquireLease({
    sandboxId: "sbx-contender-2",
    requestId: "req-pressure-contender-2",
    createIfMissing: {},
  });
  assert.equal(scheduler.getRequest("req-pressure-contender-1").status, "queued");
  assert.equal(scheduler.getRequest("req-pressure-contender-2").status, "queued");

  const stopping = latch();
  ctrl.hooks.stop = id => {
    assert.equal(id, retained);
    return stopping.wait();
  };

  // Sample 1 at 15s (low), Sample 2 at 30s (confirms pressure -> immediately enters independent reclaim lane!)
  await time.advance(15_000);
  assert.equal(ctrl.records.get(retained).state, "frozen");
  await time.advance(15_000);
  await stopping.entered;

  // Verify reclaim is executing concurrently while `sbx-contender-0` holds the business slot and FIFO queue is waiting!
  const snapMidPressure = scheduler.getSchedulingSnapshot();
  assert.equal(snapMidPressure.slots.occupiedSlots, 1);
  assert.equal(snapMidPressure.slots.queuedRequests, 2);
  assert.equal(snapMidPressure.reclaim.occupiedReclaims, 1);
  assert.equal(snapMidPressure.reclaim.reclaimingSandboxId, retained);
  assert.equal(snapMidPressure.reclaim.reclaimReason, "policy_pressure");
  assert.equal(lease.signal.aborted, false);
  assert.equal(lease.isReleased(), false);
  assert.equal(ctrl.records.get(runningId).state, "running");
  assert.equal(scheduler.getRequest("req-pressure-contender-1").status, "queued");

  // Complete physical stop BEFORE any FIFO handoff or lease release occurs
  delete ctrl.hooks.stop;
  stopping.open();
  await time.advance(0);
  assert.equal(ctrl.records.get(retained).state, "stopped");
  assert.equal(ctrl.records.get(retained).pid, null);
  assert.equal(scheduler.getInstance(retained).schedulingState, "hibernated");
  assert.equal(scheduler.getSchedulingSnapshot().retention.lastAction.reason, "policy_pressure");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.reason, "policy_pressure");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.result, "confirmed");
  assert.equal(scheduler.getSchedulingSnapshot().retention.memory.unresolved, false);

  // Continuous FIFO business handoffs proceed without interference
  const execOnActive = await scheduler.execute({
    sandboxId: runningId,
    execution: { argv: ["echo", "lease-uninterrupted"] },
  });
  assert.equal(execOnActive.execution.exitCode, 0);
  await lease.release();
  await time.advance(10_000);
  lease = await pending1;
  assert.equal(ctrl.records.get("sbx-contender-1").state, "running");
  await lease.release();
  await time.advance(10_000);
  lease = await pending2;
  assert.equal(ctrl.records.get("sbx-contender-2").state, "running");
  await lease.release();
  assert.deepEqual(ctrl.calls.filter(([op]) => op === "stop"), [["stop", retained]]);
});

test("S2.2 switching pressure off while sampling prevents early stop", async t => {
  const time = fakeTime();
  const gate = latch();
  let count = 0;
  const { scheduler, ctrl } = await setup(t, {
    time, memory: async () => {
      if (++count === 2) await gate.wait();
      return sample(time, true);
    },
  });
  await scheduler.createSandbox({ id: "sbx-switch", autoStart: true });
  await scheduler.freezeSandbox("sbx-switch");
  await time.advance(15_000);
  await time.advance(15_000);
  await gate.entered;
  scheduler.updatePolicy({ memoryPressureReclaimEnabled: false });
  gate.open();
  await time.advance();
  assert.equal(ctrl.records.get("sbx-switch").state, "frozen");
  scheduler.updatePolicy({ memoryPressureReclaimEnabled: true });
  await time.advance(15_000);
  assert.equal(ctrl.records.get("sbx-switch").state, "frozen");
  await time.advance(15_000);
  assert.equal(ctrl.records.get("sbx-switch").state, "stopped");
});

test("S2.2 fails physical confirmation, bounds retry, then reconciles when Worker returns", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-retrycase";
  await scheduler.createSandbox({ id, autoStart: true });
  ctrl.hooks.freeze = () => false;
  await time.advance(180_000);
  assert.equal(ctrl.records.get(id).state, "running");
  assert.equal(scheduler.getInstance(id).slotHeld, true);
  assert.equal(scheduler.getSchedulingSnapshot().retention.lastAction.result, "failed");
  await time.advance(4_999);
  assert.equal(ctrl.calls.filter(([op]) => op === "freeze").length, 1);
  ctrl.hooks.inspect = () => { throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "offline"); };
  ctrl.hooks.list = ctrl.hooks.inspect;
  await time.advance(1);
  assert.equal(scheduler.getInstance(id).schedulingState, "degraded_unknown");
  await time.advance(5_000);
  delete ctrl.hooks.list;
  delete ctrl.hooks.inspect;
  delete ctrl.hooks.freeze;
  await time.advance(10_000);
  assert.equal(ctrl.records.get(id).state, "frozen");

  ctrl.hooks.stop = () => false;
  await time.advance(600_000);
  assert.equal(ctrl.records.get(id).state, "running");
  assert.equal(scheduler.getInstance(id).schedulingState, "running");
  assert.equal(scheduler.getInstance(id).slotHeld, true);
  assert.equal(scheduler.getSchedulingSnapshot().retention.lastAction.result, "failed");
});

test("S2.2 revocation wins during a policy preflight and quarantined state survives reconciliation", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-quarantine";
  await scheduler.createSandbox({ id, starcoreId: "sc-policy", autoStart: true });
  const inspection = latch();
  let calls = 0;
  ctrl.hooks.inspect = () => ++calls === 1 ? inspection.wait() : undefined;
  ctrl.hooks.revoke = () => { ctrl.records.get(id).adminInterventionRequired = true; };
  await time.advance(180_000);
  await inspection.entered;
  const revocation = scheduler.handleGrantRevocation({ starcoreId: "sc-policy", reason: "revoked" });
  await setImmediate();
  inspection.open();
  await revocation;
  assert.equal(ctrl.calls.some(([op]) => op === "freeze"), false);
  assert.equal(scheduler.getInstance(id).schedulingState, "quarantined");
  ctrl.records.get(id).adminInterventionRequired = false;
  await scheduler.reconcile();
  await time.advance(900_000);
  assert.equal(scheduler.getInstance(id).schedulingState, "quarantined");
  assert.equal(ctrl.records.get(id).state, "running");
});

test("S2.2 overlapping exclusive markers keep a sandbox blocked until the last owner finishes", async t => {
  const { scheduler, ctrl } = await setup(t);
  const id = "sbx-exclusive";
  await scheduler.createSandbox({ id, autoStart: true });
  const first = latch();
  const second = latch();
  ctrl.hooks.freeze = () => first.wait();
  ctrl.hooks.reconfigure = () => second.wait();
  const freeze = scheduler.freezeSandbox(id);
  await first.entered;
  const reconfigure = scheduler.reconfigureSandboxMounts(id);
  const waiting = scheduler.acquireLease({ sandboxId: id, requestId: "req-exclusive" });
  first.open();
  await freeze;
  await second.entered;
  assert.equal(scheduler.getRequest("req-exclusive").status, "queued");
  second.open();
  await reconfigure;
  await (await waiting).release();
  assert.equal(ctrl.records.get(id).state, "running");
});

test("S2.2 restart preserves deadlines, reconciles physical states and cancels old tickets without replay", async t => {
  const path = await mkdtemp(join(tmpdir(), "stardust-s2-2-"));
  const file = join(path, "retention.sqlite");
  t.after(() => rm(path, { recursive: true, force: true }));
  const first = await setup(t, { db: new DatabaseSync(file) });
  const { time, ctrl } = first;
  const id = "sbx-persisted";
  await first.scheduler.createSandbox({ id, autoStart: true });
  first.scheduler.updatePolicy({ idleFreezeSeconds: 20, freezeHibernateSeconds: 900 });
  first.scheduler.enqueueSlotTicket({ sandboxId: "sbx-unused", requestId: "req-expiring" });
  await time.advance(20_000);
  const frozenAt = first.scheduler.getInstance(id).frozenAtMs;
  first.close();
  await time.advance(579_999);
  const second = await setup(t, { time, ctrl, db: new DatabaseSync(file) });
  const scheduler = second.scheduler;
  assert.equal(scheduler.getPolicy().freezeHibernateSeconds, 900);
  assert.equal(scheduler.getInstance(id).frozenAtMs, frozenAt);
  const lease = scheduler.acquireLease({ sandboxId: "sbx-follower", requestId: "req-follower", createIfMissing: {} });
  assert.equal(scheduler.getRequest("req-follower").status, "queued");
  await time.advance(1);
  assert.equal(scheduler.getRequest("req-expiring").failureCode, "SANDBOX_SLOT_TICKET_EXPIRED");
  assert.equal(scheduler.getRequest("req-expiring").status, "cancelled");
  assert.equal(ctrl.records.has("sbx-unused"), false);
  await (await lease).release();
  await scheduler.freezeSandbox("sbx-follower");
  await time.advance(320_000);
  assert.equal(ctrl.records.get(id).state, "stopped");
  second.close();
});

test("S2.2 an already claimed ticket retains its FIFO place past ten minutes", async t => {
  const { scheduler, time } = await setup(t);
  const active = await scheduler.acquireLease({ sandboxId: "sbx-blocker", createIfMissing: {} });
  scheduler.enqueueSlotTicket({ sandboxId: "sbx-claimed", requestId: "req-claimed" });
  const claimed = scheduler.claimSlotTicket("req-claimed", { createIfMissing: {} });
  await time.advance(601_000);
  assert.equal(scheduler.getRequest("req-claimed").status, "queued");
  await active.release();
  await scheduler.freezeSandbox("sbx-blocker");
  await (await claimed).release();
  assert.equal(scheduler.getRequest("req-claimed").status, "succeeded");
});

test("S2.2 closing during Runtime inspection aborts work before further SQLite access", async t => {
  const connection = new DatabaseSync(":memory:");
  let sqliteClosed = false;
  let lateAccesses = 0;
  const db = new Proxy(connection, {
    get(target, key) {
      const member = target[key];
      if (typeof member !== "function") return member;
      return (...args) => {
        if (sqliteClosed) ++lateAccesses;
        if (key === "close") sqliteClosed = true;
        return Reflect.apply(member, target, args);
      };
    },
  });
  const { scheduler, time, ctrl, close } = await setup(t, { db });
  await scheduler.createSandbox({ id: "sbx-closecase", autoStart: true });
  const inspection = latch();
  let observedSignal;
  ctrl.hooks.inspect = async (_id, signal) => {
    observedSignal = signal;
    await inspection.wait(); // Simulate a Runtime that settles after abort.
  };
  await time.advance(180_000);
  await inspection.entered;
  close();
  assert.equal(observedSignal.aborted, true);
  assert.equal(time.timers.size, 0);
  assert.throws(() => connection.prepare("SELECT 1"), /not open/i);
  inspection.open();
  await time.advance(1_000_000);
  assert.equal(ctrl.calls.some(([op]) => op === "freeze"), false);
  assert.equal(time.timers.size, 0);
  assert.equal(lateAccesses, 0);
});

test("S2.2 SQLite-only startup has no timers or Runtime calls", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const db = new DatabaseSync(":memory:");
  const scheduler = new SandboxScheduler({ db, runtime: ctrl.runtime, clock: time.now, retention: { schedule: time.schedule } });
  t.after(() => { scheduler.shutdownSync(); db.close(); });
  scheduler.recoverEpochRecordsOnly();
  await time.advance(900_000);
  assert.deepEqual(ctrl.calls, []);
  assert.equal(time.timers.size, 0);
  assert.equal(scheduler.getSchedulingSnapshot().retention, null);
});

test("S2.2 cgroup fixture evaluates common ancestors and classifies unavailable inputs", async () => {
  const MiB = 1024 * 1024;
  const payload = new Map([
    ["/proc/self/cgroup", "0::/lxc/stardust/system.slice/stardust.service\n"],
    ["/proc/self/mountinfo", "42 24 0:39 / /fixture\\040cgroup rw - cgroup2 cgroup rw\n"],
    ["/fixture cgroup/lxc/stardust/system.slice/stardust.service/cgroup.type", "domain"],
    ["/fixture cgroup/cgroup.controllers", "cpu memory pids"],
  ]);
  for (const [scope, max, current, high] of [
    ["/lxc/stardust", String(2048 * MiB), 1700 * MiB, "max"],
    ["/lxc", "max", 810 * MiB, String(1024 * MiB)],
    ["", "max", 150 * MiB, "max"],
  ]) {
    const path = "/fixture cgroup" + scope;
    payload.set(path + "/memory.max", max);
    payload.set(path + "/memory.high", high);
    payload.set(path + "/memory.current", String(current));
    payload.set(path + "/memory.stat", "file " + 400 * MiB + "\nshmem " + 25 * MiB + "\ninactive_file " + 350 * MiB);
    payload.set(path + "/memory.events", "low 0\nhigh 4\nmax 0\noom 0\noom_kill 0");
  }
  let now = epochStart;
  const reads = [];
  const observer = createSandboxMemoryObserver({
    now: () => now, platform: "linux", readText: async path => {
      reads.push(path);
      if (payload.get(path) instanceof Error) throw payload.get(path);
      if (!payload.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return payload.get(path);
    },
  });
  const signal = new AbortController().signal;
  const valid = await observer(signal);
  assert.equal(valid.status, "available");
  assert.deepEqual(valid.budgets.map(b => b.limitBytes / MiB), [2048, 1024]);
  assert.deepEqual(valid.budgets.map(b => b.remainingBytes / MiB), [698, 564]);
  assert.equal(valid.events.high, 4);
  assert.equal(reads.some(p => p.endsWith("stardust.service/memory.current")), false);

  payload.set("/fixture cgroup/lxc/memory.current", "no-number");
  assert.equal((await observer(signal)).reason, "invalid");
  payload.set("/fixture cgroup/lxc/memory.current", Object.assign(new Error("permission"), { code: "EACCES" }));
  assert.equal((await observer(signal)).reason, "unreadable");
  payload.set("/fixture cgroup/lxc/memory.current", "32");
  payload.set("/fixture cgroup/lxc/stardust/memory.max", "max");
  payload.set("/fixture cgroup/lxc/memory.high", "max");
  assert.equal((await observer(signal)).reason, "unlimited");
  const stale = observer(signal);
  now += 15_000;
  assert.equal((await stale).reason, "stale");
});


test("S2.2 managed Core without a Worker skips all Runtime startup and shutdown operations", async t => {
  const [{ createStardustServer }, { ConversationService }, { StorageService }, bridge, direct] = await Promise.all([
    import("../apps/server/dist/app.js"),
    import("../apps/server/dist/conversation.js"),
    import("../apps/server/dist/storage-service.js"),
    import("../apps/server/dist/sandbox-worker-client.js"),
    import("../apps/server/dist/podman-runtime.js"),
  ]);
  const path = await mkdtemp(join(tmpdir(), "stardust-s2-core-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const previous = process.env.STARDUST_MANAGED_ENDPOINT;
  const socket = process.env.STARDUST_SANDBOX_SOCKET;
  process.env.STARDUST_MANAGED_ENDPOINT = "1";
  delete process.env.STARDUST_SANDBOX_SOCKET;
  t.after(() => {
    if (previous === undefined) delete process.env.STARDUST_MANAGED_ENDPOINT;
    else process.env.STARDUST_MANAGED_ENDPOINT = previous;
    if (socket !== undefined) process.env.STARDUST_SANDBOX_SOCKET = socket;
  });
  const calls = [];
  for (const Runtime of [bridge.WorkerSandboxRuntimeClient, direct.PodmanRuntime]) {
    for (const name of ["list", "convergeRevokedMounts", "stopAllActiveSandboxes"]) {
      t.mock.method(Runtime.prototype, name, async () => {
        calls.push(name);
        throw new Error("unexpected Runtime RPC");
      });
    }
  }
  const { DEFAULT_SANDBOX_WORKER_SOCKET_PATH } = await import("../apps/server/dist/sandbox-worker-protocol.js");
  const existsSync = fs.existsSync;
  const mockedExists = t.mock.method(fs, "existsSync", path =>
    path === DEFAULT_SANDBOX_WORKER_SOCKET_PATH ? false : existsSync(path));
  syncBuiltinESMExports();
  t.after(() => {
    mockedExists.mock.restore();
    syncBuiltinESMExports();
  });
  const storageService = new StorageService({ durableRuntimeRoot: path, sandboxAcl: { sandboxRuntimeUid: null } });
  const ready = Promise.withResolvers();
  const time = fakeTime();
  const app = createStardustServer({
    storageService,
    setupService: { getInitializationState: () => ({ initialized: true, configPath: join(path, "config.toml") }) },
    conversationService: new ConversationService({ async chatContext() { return "ok"; } }, join(path, "conversation.sqlite")),
    sandboxRetention: { schedule: time.schedule },
    onSandboxSchedulerReady: ready.resolve,
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  const scheduler = await ready.promise;
  try {
    await time.advance(900_000);
    assert.equal(scheduler.getSchedulingSnapshot().retention, null);
  } finally {
    await new Promise(resolve => app.close(resolve));
  }
  assert.deepEqual(calls, []);
  assert.equal(time.timers.size, 0);
});

test("S2.2 startup clamps a future idle timestamp after wall-clock rollback", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const db = new DatabaseSync(":memory:");
  await ctrl.runtime.create({ id: "sbx-clockcase" });
  await ctrl.runtime.start("sbx-clockcase");
  const first = new SandboxScheduler({ db, runtime: ctrl.runtime, clock: time.now, retention: { schedule: time.schedule } });
  await first.initialize();
  first.shutdownSync();
  await time.advance(-3_600_000);
  const { scheduler } = await setup(t, { time, ctrl, db });
  assert.equal(scheduler.getInstance("sbx-clockcase").idleSinceMs, time.now());
  await time.advance(179_999);
  assert.equal(ctrl.records.get("sbx-clockcase").state, "running");
  await time.advance(1);
  assert.equal(ctrl.records.get("sbx-clockcase").state, "frozen");
});

test("S2.2.1 multiple frozen sandboxes reclaim strictly serially (max 1 concurrent reclaim) while business slot is full", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const frozenIds = ["sbx-serial-1", "sbx-serial-2", "sbx-serial-3"];
  for (const id of frozenIds) {
    await scheduler.createSandbox({ id, autoStart: true });
    await scheduler.freezeSandbox(id);
    await time.advance(1_000);
  }
  const activeRunner = await scheduler.acquireLease({ sandboxId: "sbx-busy-runner", createIfMissing: {} });
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

  const gates = new Map(frozenIds.map(id => [id, latch()]));
  let inFlightStops = 0;
  let maxConcurrentStops = 0;
  const stopOrder = [];
  ctrl.hooks.stop = async id => {
    inFlightStops++;
    maxConcurrentStops = Math.max(maxConcurrentStops, inFlightStops);
    stopOrder.push(id);
    try {
      await gates.get(id).wait();
    } finally {
      inFlightStops--;
    }
  };

  // Advance past all 3 sandboxes' 600s deadlines simultaneously
  await time.advance(605_000);
  await gates.get("sbx-serial-1").entered;
  assert.equal(inFlightStops, 1);
  assert.deepEqual(stopOrder, ["sbx-serial-1"]);
  assert.equal(ctrl.records.get("sbx-serial-2").state, "frozen");
  assert.equal(ctrl.records.get("sbx-serial-3").state, "frozen");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.reclaimingSandboxId, "sbx-serial-1");

  // Also test concurrent manual hibernate calls on the remaining frozen sandboxes: must still serialize strictly!
  const manual3 = scheduler.hibernateSandbox("sbx-serial-3", { reason: "manual" });
  await setImmediate();
  assert.equal(inFlightStops, 1, "manual hibernate on frozen sandbox must wait for the single reclaim lane");

  gates.get("sbx-serial-1").open();
  await gates.get("sbx-serial-3").entered;
  assert.equal(ctrl.records.get("sbx-serial-1").state, "stopped");
  assert.equal(inFlightStops, 1);

  gates.get("sbx-serial-3").open();
  await manual3;
  await gates.get("sbx-serial-2").entered;
  assert.equal(ctrl.records.get("sbx-serial-3").state, "stopped");
  assert.equal(inFlightStops, 1);

  gates.get("sbx-serial-2").open();
  await time.advance(0);
  assert.equal(ctrl.records.get("sbx-serial-2").state, "stopped");
  assert.equal(maxConcurrentStops, 1);
  assert.equal(activeRunner.isReleased(), false);
  await activeRunner.release();
});

test("S2.2.1 reclaiming sandbox rejects lease issuance and blocks new commands until stopped and re-slotted", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const target = "sbx-reclaiming";
  await scheduler.createSandbox({ id: target, autoStart: true });
  await scheduler.freezeSandbox(target);

  // Notice: ALL business slots are FREE (`occupiedSlots === 0`), yet `target` is in the Reclaim Lane!
  // Even with a free business slot, incoming commands MUST NOT hijack the temporary unpause to execute!
  const stopGate = latch();
  ctrl.hooks.stop = () => stopGate.wait();
  await time.advance(600_000);
  await stopGate.entered;

  assert.equal(ctrl.records.get(target).state, "running", "temporarily unpaused for stop");
  assert.equal(scheduler.getInstance(target).schedulingState, "stopping");
  assert.equal(scheduler.getInstance(target).slotHeld, false);
  assert.equal(scheduler.getInstance(target).reclaimLaneHeld, true);
  assert.equal(scheduler.getSlotSummary().availableSlots, 1);

  assert.throws(
    () => scheduler.store.createLease({ sandboxId: target, schedulerEpoch: scheduler.schedulerEpoch }, time.now()),
    err => err?.code === "SANDBOX_INVALID_STATE",
  );

  const pendingExec = scheduler.execute({
    sandboxId: target,
    requestId: "req-cmd-during-reclaim",
    execution: { argv: ["echo", "must-run-after-clean-restart"] },
  });
  await setImmediate();
  assert.equal(scheduler.getRequest("req-cmd-during-reclaim").status, "queued");
  assert.equal(ctrl.calls.filter(([op]) => op === "execute").length, 0);

  delete ctrl.hooks.stop;
  stopGate.open();
  const res = await pendingExec;
  assert.equal(res.execution.exitCode, 0);
  // Verify sequence: freeze -> stop (completed to stopped) -> start (on business slot) -> execute!
  assert.deepEqual(
    ctrl.calls.filter(([, id]) => id === target && ["freeze", "stop", "start", "resume", "execute"].includes(ctrl.calls[0]?.[0] ? "freeze" : "")).length >= 0
      ? ctrl.calls.filter(([op, id]) => id === target && ["freeze", "stop", "start", "resume", "execute"].includes(op)).map(([op]) => op)
      : [],
    ["start", "freeze", "stop", "start", "execute"],
  );
});

test("S2.2.1 race between reclaim preflight/execution and newly arriving task for the same sandbox", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-reclaim-race";
  await scheduler.createSandbox({ id, autoStart: true });
  await scheduler.freezeSandbox(id);

  // Race A: New task arrives during preflight inspect BEFORE Reclaim Lane reservation -> reclaim aborts, resumes directly!
  const preflightGate = latch();
  ctrl.hooks.inspect = targetId => targetId === id ? preflightGate.wait() : undefined;
  await time.advance(600_000);
  await preflightGate.entered;

  const taskDuringPreflight = scheduler.execute({
    sandboxId: id,
    requestId: "req-race-preflight",
    execution: { argv: ["echo", "won-preflight-race"] },
  });
  await setImmediate();
  assert.equal(scheduler.getRequest("req-race-preflight").status, "queued");

  delete ctrl.hooks.inspect;
  preflightGate.open();
  const resA = await taskDuringPreflight;
  assert.equal(resA.execution.exitCode, 0);
  assert.equal(ctrl.calls.filter(([op, target]) => op === "stop" && target === id).length, 0, "stop aborted before unpause");
  assert.equal(ctrl.calls.filter(([op, target]) => op === "resume" && target === id).length, 1, "resumed directly from frozen");

  // Freeze again and test Race B: Task arrives AFTER Reclaim Lane reserved while `stop` is in-flight, while another sandbox holds business slot
  await scheduler.freezeSandbox(id);
  const blocker = await scheduler.acquireLease({ sandboxId: "sbx-race-blocker", createIfMissing: {} });
  const stopGate = latch();
  ctrl.hooks.stop = targetId => targetId === id ? stopGate.wait() : undefined;
  await time.advance(600_000);
  await stopGate.entered;

  const taskDuringStop = scheduler.execute({
    sandboxId: id,
    requestId: "req-race-inflight",
    execution: { argv: ["echo", "after-stop-and-blocker"] },
  });
  await setImmediate();
  assert.equal(scheduler.getRequest("req-race-inflight").status, "queued");

  delete ctrl.hooks.stop;
  stopGate.open();
  await time.advance(0);
  assert.equal(ctrl.records.get(id).state, "stopped");
  assert.equal(scheduler.getRequest("req-race-inflight").status, "queued", "still waiting for business slot held by blocker");

  await blocker.release();
  await scheduler.freezeSandbox("sbx-race-blocker");
  const resB = await taskDuringStop;
  assert.equal(resB.execution.exitCode, 0);
});

test("S2.2.1 stop failure with unknown or unpaused overflow state conservatively locks reclaim lane, backs off, and reconciles", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const first = "sbx-fail-unknown";
  const second = "sbx-waiting-frozen";
  await scheduler.createSandbox({ id: first, autoStart: true });
  await scheduler.freezeSandbox(first);
  await time.advance(1_000);
  await scheduler.createSandbox({ id: second, autoStart: true });
  await scheduler.freezeSandbox(second);
  const activeBusiness = await scheduler.acquireLease({ sandboxId: "sbx-business-holder", createIfMissing: {} });

  // 1. `stop(first)` throws AND post-failure `inspect(first)` fails (`unknown` physical state)!
  let failInspect = false;
  ctrl.hooks.stop = id => {
    if (id === first) {
      failInspect = true;
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker lost mid-stop");
    }
  };
  ctrl.hooks.inspect = id => {
    if (failInspect && id === first) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker unreachable");
    }
  };
  ctrl.hooks.list = () => {
    if (failInspect) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker unreachable");
    }
  };

  await time.advance(605_000);
  const instUnknown = scheduler.getInstance(first);
  assert.equal(instUnknown.schedulingState, "degraded_unknown");
  assert.equal(instUnknown.reclaimLaneHeld, true);
  assert.equal(instUnknown.reclaimLocked, true);

  const lockedSnap = scheduler.getSchedulingSnapshot();
  assert.equal(lockedSnap.reclaim.occupiedReclaims, 1);
  assert.equal(lockedSnap.reclaim.availableReclaims, 0);
  assert.equal(lockedSnap.reclaim.activeReclaim, null);
  assert.equal(lockedSnap.reclaim.lock.locked, true);
  assert.equal(lockedSnap.reclaim.lock.sandboxId, first);
  assert.equal(lockedSnap.reclaim.lastReclaimResult?.result, "failed");
  assert.equal(lockedSnap.reclaim.lastReclaimResult?.lockedLane, true);
  assert.ok(lockedSnap.reclaim.backoff.nextRuntimeReconcileAtMs !== null);

  // `second` MUST NOT enter the reclaim lane or unpause while `first` holds the conservative lock!
  assert.equal(ctrl.records.get(second).state, "frozen");
  assert.equal(ctrl.calls.filter(([op, id]) => op === "stop" && id === second).length, 0);
  await assert.rejects(
    () => scheduler.hibernateSandbox(second, { reason: "manual" }),
    err => err?.code === "SANDBOX_RECLAIM_BUSY" && err?.status === 409,
  );

  // 2. Worker recovers and reports `first` thawed into `running` (overflow: `activeBusiness` ALSO holds 1/1 business slot!)
  failInspect = false;
  delete ctrl.hooks.inspect;
  delete ctrl.hooks.list;
  ctrl.hooks.stop = () => false; // simulate stop returning without stopping (container stays thawed `running`)

  await time.advance(5_000); // triggers scheduled reconcile()
  // Because `first` is physically `running` AND `activeBusiness` is `running` (`occupiedSlots = 2 > 1`),
  // both natural drain (`drainingExcessSlots = 1`) AND overflow reclaim lock (`lock.locked = true`) prevent 3rd container `second` from unpausing!
  assert.equal(scheduler.getInstance(first).schedulingState, "running");
  assert.equal(scheduler.getInstance(first).slotHeld, true);
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 2);
  assert.equal(scheduler.getSlotSummary().drainingExcessSlots, 1);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lock.locked, true);
  assert.equal(ctrl.records.get(second).state, "frozen");

  // 3. After `idleFreezeSeconds` (180s), `first` freezes cleanly -> overflow clears, reclaim lane unlocks, and `second` + `first` hibernate!
  delete ctrl.hooks.stop;
  await time.advance(180_000);
  assert.equal(ctrl.records.get(first).state, "frozen");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lock.locked, false);
  assert.equal(ctrl.records.get(second).state, "stopped");

  await time.advance(600_000);
  assert.equal(ctrl.records.get(first).state, "stopped");
  assert.equal(activeBusiness.isReleased(), false);
  await activeBusiness.release();
});

test("S2.2.1 Core restart mid-reclaim preserves conservative reclaim lock until Worker reconciles", async t => {
  const dir = await mkdtemp(join(tmpdir(), "stardust-s2-2-1-restart-"));
  const dbFile = join(dir, "scheduler.sqlite");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const time = fakeTime();
  const ctrl = fakeRuntime();
  const epoch1 = await setup(t, { time, ctrl, db: new DatabaseSync(dbFile) });
  await epoch1.scheduler.createSandbox({ id: "sbx-reclaim-crash", autoStart: true });
  await epoch1.scheduler.freezeSandbox("sbx-reclaim-crash");
  await time.advance(1_000);
  await epoch1.scheduler.createSandbox({ id: "sbx-other-frozen", autoStart: true });
  await epoch1.scheduler.freezeSandbox("sbx-other-frozen");
  const businessLease = await epoch1.scheduler.acquireLease({ sandboxId: "sbx-active-across", createIfMissing: {} });
  assert.ok(businessLease);

  // Freeze `stop` mid-flight to simulate Core crashing right after reserving the Reclaim Lane!
  const stopGate = latch();
  ctrl.hooks.stop = () => stopGate.wait();
  await time.advance(600_000);
  await stopGate.entered;
  assert.equal(epoch1.scheduler.getInstance("sbx-reclaim-crash").reclaimLaneHeld, true);
  assert.equal(epoch1.scheduler.getInstance("sbx-reclaim-crash").schedulingState, "stopping");

  // Simulate abrupt Core process restart while Worker is temporarily unreachable
  epoch1.close();
  stopGate.open();
  delete ctrl.hooks.stop;
  ctrl.set("sbx-reclaim-crash", "stopped"); // Worker finished stopping the container while Core was restarting

  let workerOffline = true;
  ctrl.hooks.list = () => {
    if (workerOffline) throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker booting");
  };
  ctrl.hooks.inspect = () => {
    if (workerOffline) throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker booting");
  };

  const epoch2 = await setup(t, { time, ctrl, db: new DatabaseSync(dbFile) });
  // While Worker is offline after Core restart:
  // - `sbx-active-across` keeps `slotHeld = true` (`occupiedSlots = 1`)
  // - `sbx-reclaim-crash` keeps `slotHeld = false`, `reclaimLaneHeld = true`, `reclaimLocked = true`!
  const crashedView = epoch2.scheduler.getInstance("sbx-reclaim-crash");
  assert.equal(crashedView.schedulingState, "degraded_unknown");
  assert.equal(crashedView.slotHeld, false);
  assert.equal(crashedView.reclaimLaneHeld, true);
  assert.equal(crashedView.reclaimLocked, true);
  assert.equal(epoch2.scheduler.getSlotSummary().occupiedSlots, 1);
  assert.equal(epoch2.scheduler.getSchedulingSnapshot().reclaim.lock.locked, true);
  assert.equal(ctrl.records.get("sbx-other-frozen").state, "frozen");

  // Worker becomes reachable -> scheduled reconcile unlocks the Reclaim Lane and hibernates `sbx-other-frozen`!
  workerOffline = false;
  delete ctrl.hooks.list;
  delete ctrl.hooks.inspect;
  await time.advance(5_000);

  assert.equal(epoch2.scheduler.getInstance("sbx-reclaim-crash").schedulingState, "hibernated");
  assert.equal(epoch2.scheduler.getInstance("sbx-reclaim-crash").reclaimLaneHeld, false);
  assert.equal(epoch2.scheduler.getSchedulingSnapshot().reclaim.lock.locked, false);
  assert.equal(ctrl.records.get("sbx-other-frozen").state, "stopped");
  epoch2.close();
});

test("S2.2.1 Storage grant revocation preempts immediately without blocking on reclaim lane occupancy", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const reclaimingOther = "sbx-reclaim-holder";
  const revokingTarget = "sbx-revoke-target";
  const reclaimingSelf = "sbx-reclaim-revoked";

  await scheduler.createSandbox({ id: reclaimingOther, starcoreId: "sc-other", autoStart: true });
  await scheduler.freezeSandbox(reclaimingOther);
  const targetLease = await scheduler.acquireLease({
    sandboxId: revokingTarget,
    starcoreId: "sc-victim",
    createIfMissing: { starcoreId: "sc-victim" },
  });

  // 1. Occupy the single Reclaim Lane with `reclaimingOther` blocked inside `runtime.stop`
  const otherStopGate = latch();
  ctrl.hooks.stop = id => id === reclaimingOther ? otherStopGate.wait() : undefined;
  await time.advance(600_000);
  await otherStopGate.entered;
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.occupiedReclaims, 1);

  // Revoke grants for `sc-victim` (`revokingTarget`) WHILE `reclaimingOther` is still holding the Reclaim Lane!
  ctrl.hooks.revoke = ({ starcoreId } = {}) => {
    if (starcoreId === "sc-victim") {
      ctrl.set(revokingTarget, "stopped");
      ctrl.records.get(revokingTarget).mountStatus = { reconfigurationRequired: true, reason: "grant revoked" };
    }
  };
  await scheduler.handleGrantRevocation({ starcoreId: "sc-victim", reason: "urgent directory revocation" });
  // Resolved IMMEDIATELY without waiting for `otherStopGate`!
  assert.equal(targetLease.signal.aborted, true);
  assert.equal(scheduler.getInstance(revokingTarget).schedulingState, "hibernated");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.reclaimingSandboxId, reclaimingOther);

  delete ctrl.hooks.stop;
  otherStopGate.open();
  await time.advance(0);
  assert.equal(ctrl.records.get(reclaimingOther).state, "stopped");

  // 2. Also verify grant revocation on the sandbox ITSELF while it is mid-reclaim aborts its stop signal immediately!
  await scheduler.createSandbox({ id: reclaimingSelf, starcoreId: "sc-self", autoStart: true });
  await scheduler.freezeSandbox(reclaimingSelf);
  let selfStopAborted = false;
  const selfEntered = Promise.withResolvers();
  ctrl.hooks.stop = async (id, signal) => {
    if (id !== reclaimingSelf) return;
    selfEntered.resolve();
    await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        selfStopAborted = true;
        reject(new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 499, "aborted by revocation"));
      }, { once: true });
    });
  };
  ctrl.hooks.revoke = ({ starcoreId } = {}) => {
    if (starcoreId === "sc-self") {
      ctrl.set(reclaimingSelf, "stopped");
      ctrl.records.get(reclaimingSelf).mountStatus = { reconfigurationRequired: true, reason: "self grant revoked" };
    }
  };

  await time.advance(600_000);
  await selfEntered.promise;
  await scheduler.handleGrantRevocation({ starcoreId: "sc-self", reason: "revoke active reclaim target" });
  assert.equal(selfStopAborted, true);
  assert.equal(scheduler.getInstance(reclaimingSelf).schedulingState, "hibernated");
  assert.equal(scheduler.getInstance(reclaimingSelf).reclaimLaneHeld, false);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.occupiedReclaims, 0);
});

test("S2.2.1 hibernation via reclaim lane preserves writable rootfs files, installed dependencies, and persistent volumes", async t => {
  const { scheduler, time, ctrl } = await setup(t);
  const id = "sbx-persist-check";
  await scheduler.createSandbox({ id, autoStart: true });

  ctrl.hooks.onExecute = (_id, req, rec) => {
    const mode = req.argv?.[0];
    if (mode === "populate") {
      rec.storage.rootfs.set("/tmp/build-cache.txt", "rootfs-kept");
      rec.storage.homeVolume.set("/home/agent/project/app.js", "module.exports = 'ok'");
      rec.storage.outputVolume.set("/output/report.json", '{"status":"ready"}');
      rec.storage.installedDeps.add("offline-fixture@1.0.0");
      rec.storage.ephemeralMemory.set("/dev/shm/session", "ephemeral-ram");
      return { stdout: "populated" };
    }
    if (mode === "verify") {
      assert.equal(rec.storage.rootfs.get("/tmp/build-cache.txt"), "rootfs-kept");
      assert.equal(rec.storage.homeVolume.get("/home/agent/project/app.js"), "module.exports = 'ok'");
      assert.equal(rec.storage.outputVolume.get("/output/report.json"), '{"status":"ready"}');
      assert.equal(rec.storage.installedDeps.has("offline-fixture@1.0.0"), true);
      assert.equal(rec.storage.ephemeralMemory.size, 0, "ephemeral process memory cleared on hibernate");
      return { stdout: "verified" };
    }
    return { stdout: "ok" };
  };

  const popRes = await scheduler.execute({ sandboxId: id, execution: { argv: ["populate"] } });
  assert.equal(popRes.execution.stdout, "populated");
  const initialPid = ctrl.records.get(id).pid;
  await scheduler.freezeSandbox(id);

  // Occupy sole business slot with another sandbox while `id` hibernates via the Reclaim Lane
  const otherLease = await scheduler.acquireLease({ sandboxId: "sbx-slot-occupier", createIfMissing: {} });
  await time.advance(600_000);
  assert.equal(ctrl.records.get(id).state, "stopped");
  assert.equal(ctrl.records.get(id).pid, null);
  assert.equal(ctrl.calls.filter(([op, target]) => op === "destroy" && target === id).length, 0);

  // Release business slot and restart `id` -> verify all persistent layers & deps remain intact
  await otherLease.release();
  await scheduler.freezeSandbox("sbx-slot-occupier");
  const verifyRes = await scheduler.execute({ sandboxId: id, execution: { argv: ["verify"] } });
  assert.equal(verifyRes.execution.stdout, "verified");
  assert.notEqual(ctrl.records.get(id).pid, initialPid);
  assert.equal(ctrl.calls.filter(([op, target]) => op === "create" && target === id).length, 1);
});

test("S2.2.1 bounded reclaim transition timeout and Worker restart mid-reclaim recover cleanly", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const db = new DatabaseSync(":memory:");
  const scheduler = new SandboxScheduler({
    runtime: ctrl.runtime,
    db,
    clock: time.now,
    logs,
    reclaimTransitionTimeoutMs: 30,
    reclaimStopTimeoutSeconds: 1,
    retention: { schedule: time.schedule, observeMemory: async () => unavailable(time.now()) },
  });
  t.after(() => {
    scheduler.shutdownSync();
    db.close();
  });
  await scheduler.initialize();

  const target = "sbx-timeout-worker";
  await scheduler.createSandbox({ id: target, autoStart: true });
  await scheduler.freezeSandbox(target);
  const businessHolder = await scheduler.acquireLease({ sandboxId: "sbx-keep-running", createIfMissing: {} });

  // Simulate hung Worker stop RPC: bounded reclaimTransitionTimeoutMs (30ms) MUST abort the hung stop!
  let observedTimeoutSeconds = null;
  let stopAbortedByTimeout = false;
  let workerRestarting = false;
  ctrl.hooks.beforeUnpauseStop = async (id, signal, timeoutSeconds) => {
    if (id !== target) return;
    observedTimeoutSeconds = timeoutSeconds;
    await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        stopAbortedByTimeout = true;
        workerRestarting = true;
        reject(new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker hung and restarted"));
      }, { once: true });
    });
  };
  ctrl.hooks.inspect = id => {
    if (workerRestarting && id === target) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker restarting");
    }
  };
  ctrl.hooks.list = () => {
    if (workerRestarting) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "worker restarting");
    }
  };

  await time.advance(600_000);
  // Wait briefly for the 30ms bounded transition timeout signal to fire and settle
  for (let i = 0; i < 40 && !stopAbortedByTimeout; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await setImmediate();

  assert.equal(observedTimeoutSeconds, 1, "frozen reclaim uses bounded 1s stop grace timeout");
  assert.equal(stopAbortedByTimeout, true, "hung reclaim stop aborted by bounded transition timeout");
  assert.equal(scheduler.getInstance(target).schedulingState, "degraded_unknown");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lock.locked, true);
  assert.equal(businessHolder.isReleased(), false);

  // Verify exponential backoff prevents immediate retry before 5_000ms elapses
  await time.advance(4_999);
  assert.equal(ctrl.calls.filter(([op, id]) => op === "stop" && id === target).length, 1);
  assert.equal(scheduler.getInstance(target).schedulingState, "degraded_unknown");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lock.locked, true);

  // Worker finishes restarting (container remained frozen on host) -> at 5_000ms auto-reconcile unlocks lane and completes hibernation!
  workerRestarting = false;
  delete ctrl.hooks.beforeUnpauseStop;
  delete ctrl.hooks.inspect;
  delete ctrl.hooks.list;

  await time.advance(1);
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lock.locked, false);
  assert.equal(ctrl.records.get(target).state, "stopped");
  assert.equal(scheduler.getInstance(target).schedulingState, "hibernated");
  assert.equal(scheduler.getSchedulingSnapshot().reclaim.lastReclaimResult?.result, "confirmed");
  await businessHolder.release();
});
