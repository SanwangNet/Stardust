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
    async stop(id, { signal } = {}) {
      calls.push(["stop", id]);
      assert.ok(["running", "frozen"].includes(record(id).state));
      set(id, "running"); // Podman temporarily unpauses before stop.
      if (await hooks.stop?.(id, signal) === false) return;
      set(id, "stopped");
    },
    async convergeRevokedMounts() {
      calls.push(["revoke"]);
      await hooks.revoke?.();
      return null;
    },
    async reconfigureMounts(id) {
      await hooks.reconfigure?.(id);
      record(id).mountStatus = { reconfigurationRequired: false };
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

test("S2.2 FIFO follows confirmed freeze and stop's unpause uses one full slot", async t => {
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
  await time.advance(600_000);
  assert.equal(ctrl.records.get(first).state, "frozen", "running lease fills the only slot");
  await bLease.release();
  await scheduler.freezeSandbox(second);
  ctrl.hooks.stop = () => stopGate.wait();
  await time.advance(0);
  await stopGate.entered;
  assert.equal(ctrl.records.get(first).state, "running");
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
  const c = scheduler.acquireLease({ sandboxId: third, requestId: "req-fifo-c", createIfMissing: {} });
  const same = scheduler.acquireLease({ sandboxId: first, requestId: "req-fifo-d" });
  assert.equal(scheduler.getRequest("req-fifo-c").status, "queued");
  assert.equal(scheduler.getRequest("req-fifo-d").status, "queued");
  delete ctrl.hooks.stop;
  stopGate.open();
  const cLease = await c;
  assert.equal(ctrl.records.get(first).state, "stopped");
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

test("S2.2 confirmed pressure waits for a safe slot through repeated FIFO handoffs", async t => {
  const time = fakeTime();
  const ctrl = fakeRuntime();
  const retained = "sbx-old-frozen";
  const { scheduler } = await setup(t, {
    time, ctrl, memory: async () => sample(time, ctrl.records.get(retained)?.state !== "stopped"),
  });
  // Keep the timed deadline beyond the entire test so the final stop must
  // come from the pressure policy.
  scheduler.updatePolicy({ idleFreezeSeconds: 10, freezeHibernateSeconds: 1200 });
  await scheduler.createSandbox({ id: retained, autoStart: true });
  await scheduler.freezeSandbox(retained);
  const frozenAt = scheduler.getInstance(retained).frozenAtMs;

  let runningId = "sbx-contender-0";
  let lease = await scheduler.acquireLease({ sandboxId: runningId, createIfMissing: {} });
  await time.advance(15_000);
  await time.advance(15_000);
  assert.equal(scheduler.getSchedulingSnapshot().retention.memory.pressure, true);

  for (let turn = 1; turn <= 5; turn++) {
    const nextId = "sbx-contender-" + turn;
    const requestId = "req-pressure-contender-" + turn;
    const pending = scheduler.acquireLease({ sandboxId: nextId, requestId, createIfMissing: {} });
    await time.advance(150_000);
    assert.equal(scheduler.getRequest(requestId).status, "queued");
    assert.equal(scheduler.getSchedulingSnapshot().retention.memory.unresolved, true);
    assert.equal(lease.signal.aborted, false);
    assert.equal(lease.isReleased(), false);
    assert.equal(ctrl.records.get(runningId).state, "running");
    await lease.release();
    await time.advance(10_000);
    lease = await pending;
    assert.equal(ctrl.records.get(runningId).state, "frozen");
    assert.equal(ctrl.records.get(nextId).state, "running");
    assert.equal(ctrl.records.get(retained).state, "frozen");
    assert.equal(scheduler.getInstance(retained).frozenAtMs, frozenAt);
    assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);
    runningId = nextId;
  }

  assert.ok(time.now() - frozenAt > 600_000);
  assert.deepEqual(ctrl.calls.filter(([op]) => op === "stop"), []);
  assert.equal(lease.signal.aborted, false);
  await lease.release();

  const stopping = latch();
  ctrl.hooks.stop = id => {
    assert.equal(id, retained);
    return stopping.wait();
  };
  await time.advance(10_000);
  await time.advance(15_000);
  await stopping.entered;
  assert.equal(ctrl.records.get(runningId).state, "frozen");
  assert.equal(ctrl.records.get(retained).state, "running", "temporary unpause");
  const followerId = "sbx-pressure-follower";
  const follower = scheduler.acquireLease({
    sandboxId: followerId, requestId: "req-pressure-follower", createIfMissing: {},
  });
  assert.equal(scheduler.getRequest("req-pressure-follower").status, "queued");
  assert.equal(ctrl.records.has(followerId), false);
  assert.equal(scheduler.getSlotSummary().occupiedSlots, 1);

  stopping.open();
  await (await follower).release();
  assert.equal(ctrl.records.get(retained).state, "stopped");
  assert.equal(ctrl.records.get(retained).pid, null);
  assert.equal(scheduler.getInstance(retained).schedulingState, "hibernated");
  assert.equal(ctrl.records.get(followerId).state, "running");
  assert.deepEqual(ctrl.calls.filter(([op]) => op === "stop"), [["stop", retained]]);
  assert.equal(scheduler.getSchedulingSnapshot().retention.lastAction.reason, "policy_pressure");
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
