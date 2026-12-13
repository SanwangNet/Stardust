import type { SandboxScheduler } from "./sandbox-scheduler.js";
import { SandboxSchedulerError } from "./sandbox-scheduler-store.js";
import { createSandboxMemoryObserver, type SandboxMemoryObservation, type SandboxMemoryObserver } from "./sandbox-memory-observer.js";
import type { LogService } from "./logger.js";

export interface SandboxRetentionOptions {
  /** Schedule one callback and return its cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
  observeMemory?: SandboxMemoryObserver;
}

type Action = "freeze" | "hibernate";
type Reason = "policy_idle" | "policy_hibernate" | "policy_pressure";
type Reclaim = {
  sandboxId: string;
  action: Action;
  reason: Reason;
  startedAtMs: number;
  atMs: number;
  result: "confirmed" | "failed";
  errorCode?: string;
};
type Retry = { sandboxId: string; failures: number; untilMs: number; lastErrorCode: string };

const sampleIntervalMs = 15_000;

function scheduleTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function retryDelay(failures: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4));
}

export class SandboxRetentionCoordinator {
  private readonly stop = new AbortController();
  private readonly observeMemory: SandboxMemoryObserver;
  private readonly schedule: NonNullable<SandboxRetentionOptions["schedule"]>;
  private readonly retries = new Map<string, Retry>();
  private cancelTimer: (() => void) | undefined;
  private nextWakeMs = Infinity;
  private sampleAtMs = Infinity;
  private reconcileAtMs = Infinity;
  private reconcileFailures = 0;
  private running = false;
  private observation: SandboxMemoryObservation | null = null;
  private pressure = false;
  private blockedPressure = false;
  private lowSamples = 0;
  private recoverySamples = 0;
  private lastAction: Reclaim | null = null;

  constructor(
    private readonly scheduler: SandboxScheduler,
    private readonly now: () => number,
    private readonly logs: LogService,
    options: SandboxRetentionOptions = {},
  ) {
    this.schedule = options.schedule ?? scheduleTimer;
    this.observeMemory = options.observeMemory ?? createSandboxMemoryObserver({ now });
  }

  runtimeReconciled(reachable: boolean): void {
    if (this.stop.signal.aborted) return;
    if (reachable) {
      this.reconcileFailures = 0;
      this.reconcileAtMs = Infinity;
    } else {
      this.reconcileAtMs = this.now() + retryDelay(++this.reconcileFailures);
    }
    this.changed();
  }

  changed(): void {
    if (this.stop.signal.aborted) return;
    const now = this.now();
    const plan = this.scheduler.getRetentionSchedule();
    if (!plan.observeMemory) {
      this.sampleAtMs = Infinity;
      this.observation = null;
      this.pressure = false;
      this.blockedPressure = false;
      this.lowSamples = 0;
      this.recoverySamples = 0;
    } else if (!Number.isFinite(this.sampleAtMs)) {
      this.sampleAtMs = now + sampleIntervalMs;
    }
    if (plan.runtimeUnknown && !Number.isFinite(this.reconcileAtMs)) {
      this.reconcileAtMs = now + retryDelay(++this.reconcileFailures);
    }
    if (this.running) return;

    const managedIds = new Set(plan.instances.map(item => item.sandboxId));
    for (const sandboxId of this.retries.keys()) {
      if (!managedIds.has(sandboxId)) this.retries.delete(sandboxId);
    }
    let wakeAt = plan.ticketExpiresAtMs ?? Infinity;
    if (Number.isFinite(this.reconcileAtMs)) {
      wakeAt = Math.min(wakeAt, this.reconcileAtMs);
    } else {
      wakeAt = Math.min(wakeAt, this.sampleAtMs);
      for (const item of plan.instances) {
        if (item.deadlineMs === null || !item.eligible) continue;
        wakeAt = Math.min(wakeAt, Math.max(item.deadlineMs, this.retries.get(item.sandboxId)?.untilMs ?? 0));
      }
    }
    if (wakeAt === this.nextWakeMs) return;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.nextWakeMs = wakeAt;
    if (!Number.isFinite(wakeAt)) return;
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = undefined;
      this.nextWakeMs = Infinity;
      void this.cycle();
    }, Math.min(2_147_483_647, Math.max(0, wakeAt - now)));
  }

  private async cycle(): Promise<void> {
    const { signal } = this.stop;
    if (this.running || signal.aborted) return;
    this.running = true;
    try {
      this.scheduler.expireUnclaimedSlotTickets(!Number.isFinite(this.reconcileAtMs));
      if (this.reconcileAtMs <= this.now()) {
        await this.scheduler.reconcile({ signal });
        signal.throwIfAborted();
      }
      if (Number.isFinite(this.reconcileAtMs)) return;

      const candidates = this.scheduler.collectRetentionCandidates();
      const idleEligible = new Set(this.scheduler.getRetentionSchedule().instances
        .filter(item => item.eligible).map(item => item.sandboxId));
      for (const { sandboxId } of candidates.idleFreezeCandidates) {
        if (idleEligible.has(sandboxId)) await this.reclaim(sandboxId, "freeze", "policy_idle");
        signal.throwIfAborted();
        if (Number.isFinite(this.reconcileAtMs) || this.scheduler.getRetentionSchedule().runtimeUnknown) return;
      }
      for (const { sandboxId } of candidates.freezeHibernateCandidates) {
        const eligibleNow = this.scheduler.getRetentionSchedule().instances
          .some(item => item.sandboxId === sandboxId && item.eligible);
        if (eligibleNow) await this.reclaim(sandboxId, "hibernate", "policy_hibernate");
        signal.throwIfAborted();
        if (Number.isFinite(this.reconcileAtMs) || this.scheduler.getRetentionSchedule().runtimeUnknown) return;
      }

      if (this.sampleAtMs > this.now() || !this.scheduler.getRetentionSchedule().observeMemory) return;
      let low = await this.sample();
      if (!low || !this.pressure) return;

      const attempted = new Set<string>();
      while (low && !signal.aborted && this.scheduler.getPolicy().memoryPressureReclaimEnabled) {
        const eligibleNow = new Set(this.scheduler.getRetentionSchedule().instances
          .filter(item => item.eligible).map(item => item.sandboxId));
        const target = this.scheduler.evaluateMemoryPressureTargets().find(id =>
          eligibleNow.has(id) && !attempted.has(id) && this.canRetry(id));
        if (!target) {
          if (!this.blockedPressure) {
            this.logs.write("WARN", "sandbox-scheduler", "内存压力未缓解，当前无可安全休眠的冻结沙盒。", {
              code: "SANDBOX_MEMORY_PRESSURE_UNRESOLVED",
            });
          }
          this.blockedPressure = true;
          break;
        }
        attempted.add(target);
        const confirmed = await this.reclaim(target, "hibernate", "policy_pressure");
        if (signal.aborted || Number.isFinite(this.reconcileAtMs) || this.scheduler.getRetentionSchedule().runtimeUnknown) return;
        if (confirmed) low = await this.sample();
      }
    } catch {
      if (!signal.aborted) {
        this.runtimeReconciled(false);
        this.logs.write("WARN", "sandbox-scheduler", "后台回收周期中断，已安排 Runtime 重新对账。", {
          code: "SANDBOX_RETENTION_CYCLE_FAILED",
        });
      }
    } finally {
      this.running = false;
      this.changed();
    }
  }

  private canRetry(id: string): boolean {
    return (this.retries.get(id)?.untilMs ?? 0) <= this.now();
  }

  private async reclaim(sandboxId: string, action: Action, reason: Reason): Promise<boolean> {
    const { signal } = this.stop;
    if (signal.aborted || !this.canRetry(sandboxId)) return false;
    const startedAtMs = this.now();
    try {
      if (action === "freeze") {
        await this.scheduler.freezeSandbox(sandboxId, { reason: "policy_idle", signal });
      } else {
        await this.scheduler.hibernateSandbox(sandboxId, {
          reason: reason === "policy_pressure" ? reason : "policy_hibernate", signal,
        });
      }
      if (signal.aborted) return false;
      this.retries.delete(sandboxId);
      this.lastAction = { sandboxId, action, reason, startedAtMs, atMs: this.now(), result: "confirmed" };
      return true;
    } catch (err) {
      if (signal.aborted) return false;
      const code = err instanceof Error && "code" in err && typeof err.code === "string"
        ? err.code : "SANDBOX_COMMAND_FAILED";
      if (err instanceof SandboxSchedulerError && code === "SANDBOX_RETENTION_DEFERRED") return false;
      const failures = (this.retries.get(sandboxId)?.failures ?? 0) + 1;
      const atMs = this.now();
      this.retries.set(sandboxId, { sandboxId, failures, untilMs: atMs + retryDelay(failures), lastErrorCode: code });
      this.lastAction = { sandboxId, action, reason, startedAtMs, atMs, result: "failed", errorCode: code };
      this.logs.write("WARN", "sandbox-scheduler", "沙盒自动回收失败，重试已退避。", {
        code, scope: sandboxId, stage: action,
      });
      return false;
    }
  }

  private async sample(): Promise<boolean> {
    const { signal } = this.stop;
    if (signal.aborted || !this.scheduler.getPolicy().memoryPressureReclaimEnabled) return false;
    const sampledAt = this.now();
    const observed = await this.observeMemory(signal).catch(() => ({
      status: "unavailable", reason: "unreadable", sampledAtMs: sampledAt,
    } as const));
    signal.throwIfAborted();
    if (!this.scheduler.getPolicy().memoryPressureReclaimEnabled) return false;
    const now = this.now();
    this.sampleAtMs = now + sampleIntervalMs;
    this.observation = observed.sampledAtMs > now || now - observed.sampledAtMs >= sampleIntervalMs
      ? { status: "unavailable", reason: "stale", sampledAtMs: observed.sampledAtMs }
      : observed;
    if (this.observation.status === "unavailable") {
      this.lowSamples = 0;
      this.recoverySamples = 0;
      return false;
    }
    const low = this.observation.budgets.some(budget => budget.remainingBytes < budget.reserveBytes);
    const recovered = this.observation.budgets.every(budget => budget.remainingBytes >= budget.recoveryBytes);
    this.lowSamples = low ? Math.min(2, this.lowSamples + 1) : 0;
    this.recoverySamples = recovered ? Math.min(2, this.recoverySamples + 1) : 0;
    if (this.lowSamples >= 2) this.pressure = true;
    if (this.recoverySamples >= 2) this.pressure = false;
    if (!low) this.blockedPressure = false;
    return low;
  }

  canReclaimPressure(): boolean {
    const observed = this.observation;
    return this.pressure && observed?.status === "available" &&
      this.now() - observed.sampledAtMs < sampleIntervalMs &&
      observed.budgets.some(budget => budget.remainingBytes < budget.reserveBytes);
  }

  diagnostics() {
    const observed = this.observation;
    const observation = observed && this.now() - observed.sampledAtMs >= sampleIntervalMs && !this.running
      ? { status: "unavailable", reason: "stale", sampledAtMs: observed.sampledAtMs } as const : observed;
    const budgets = observation?.status === "available" ? observation.budgets : [];
    return {
      memory: {
        status: observation?.status ?? (Number.isFinite(this.sampleAtMs) ? "pending" : "idle"),
        observation: observation ? structuredClone(observation) : null,
        pressure: observation?.status === "available" && this.pressure,
        unresolved: observation?.status === "available" && this.blockedPressure,
        effectiveLimitBytes: budgets.length ? Math.min(...budgets.map(budget => budget.limitBytes)) : null,
        remainingBudgetBytes: budgets.length ? Math.min(...budgets.map(budget => budget.remainingBytes)) : null,
      },
      lastAction: this.lastAction ? { ...this.lastAction } : null,
      retry: [...this.retries.values()].map(entry => ({ ...entry })),
      reconcileAtMs: Number.isFinite(this.reconcileAtMs) ? this.reconcileAtMs : null,
      reconcileFailures: this.reconcileFailures,
      reconcileBackoffMs: this.reconcileFailures > 0 ? retryDelay(this.reconcileFailures) : 0,
    };
  }

  shutdown(): void {
    this.stop.abort();
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }
}

