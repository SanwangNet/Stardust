import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { SandboxRetentionCoordinator, type SandboxRetentionOptions } from "./sandbox-retention.js";
import { logger, type LogService } from "./logger.js";
import {
  SandboxRuntimeError,
  validateSandboxId,
  type SandboxCreateRequest,
  type SandboxExecuteRequest,
  type SandboxExecuteResult,
  type SandboxRevocationConvergenceReport,
  type SandboxRuntime,
  type SandboxRuntimeState,
} from "./sandbox-runtime.js";
import {
  SandboxSchedulerError,
  SandboxSchedulerStore,
  validateSchedulerRequestId,
  type EpochCrashReconciliationSummary,
  type SandboxLifecycleRetentionCandidates,
  type SandboxMemoryPressureContext,
  type SandboxMemoryPressureStrategy,
  type SandboxPhysicalState,
  type SandboxScheduledInstanceView,
  type SandboxSchedulerErrorCode,
  type SandboxSchedulerPolicy,
  type SandboxSchedulerPolicyUpdate,
  type SandboxSchedulingState,
  type SchedulerLeaseView,
  type SchedulerRequestView,
} from "./sandbox-scheduler-store.js";
import type { SandboxGrantChangeEvent, StorageService } from "./storage-service.js";

export interface SandboxSchedulerOptions {
  db: DatabaseSync;
  runtime: SandboxRuntime;
  storageService?: StorageService;
  clock?: () => number;
  logs?: LogService;
  /** Optional deterministic epoch identifier for restart recovery testing. */
  schedulerEpoch?: string;
  retention?: SandboxRetentionOptions;
  /** Plug-in strategy for selecting frozen sandboxes under confirmed memory pressure. */
  memoryPressureStrategy?: SandboxMemoryPressureStrategy;
}

export interface SandboxSlotSummary {
  maxConcurrentRunning: number;
  occupiedSlots: number;
  availableSlots: number;
  /** Positive when `maxConcurrentRunning` was lowered below current `occupiedSlots` (natural drain active). */
  drainingExcessSlots: number;
  queuedRequests: number;
}

export interface SandboxReconciliationReport {
  schedulerEpoch: string;
  runtimeReachable: boolean;
  epochRecovery: EpochCrashReconciliationSummary | null;
  reconciledSandboxIds: string[];
  adoptedRunningSandboxIds: string[];
  releasedStaleSlotSandboxIds: string[];
  quarantinedSandboxIds: string[];
  slotSummary: SandboxSlotSummary;
}

export interface SandboxLeaseReleaseOptions {
  outcome?: "succeeded" | "failed" | "cancelled";
  failureCode?: string;
  failureReason?: string;
}

export interface SandboxLeaseHandle {
  readonly leaseId: string;
  readonly requestId: string | null;
  readonly sandboxId: string;
  readonly acquiredAt: string;
  /** Aborted when urgent security revocation (e.g. Storage grant revocation) or Core shutdown preempts this lease. */
  readonly signal: AbortSignal;
  isReleased(): boolean;
  release(options?: SandboxLeaseReleaseOptions): Promise<SchedulerLeaseView>;
}

export interface SandboxAcquireLeaseRequest {
  requestId?: string;
  sandboxId: string;
  starcoreId?: string;
  displayName?: string;
  purpose?: string;
  /** Optional creation spec if the sandbox container has not been created yet. */
  createIfMissing?: Omit<SandboxCreateRequest, "id" | "signal">;
  /** When true and `activeLeaseCount === 0`, automatically reconfigures stale Storage mounts before starting. */
  autoReconfigureMounts?: boolean;
  allowDegradedForAdminVerify?: boolean;
  signal?: AbortSignal;
}

export interface SandboxScheduledExecuteRequest extends SandboxAcquireLeaseRequest {
  execution: SandboxExecuteRequest;
}

export interface SandboxScheduledExecuteResult {
  request: SchedulerRequestView;
  lease: SchedulerLeaseView;
  instance: SandboxScheduledInstanceView;
  execution: SandboxExecuteResult;
}

export interface SandboxEnqueueSlotTicketRequest {
  requestId?: string;
  sandboxId: string;
  starcoreId?: string;
  purpose?: string;
}

/**
 * Default S2.2 reserved memory-pressure strategy:
 * Selects ONLY `frozen` sandboxes with zero active leases, ordered by oldest `frozenAtMs` first (FIFO frozen eviction).
 * Never selects `running`, `activating`, or lease-holding sandboxes. Not invoked by any background timer in S2.1.
 */
export const defaultOldestFrozenFirstPressureStrategy: SandboxMemoryPressureStrategy = {
  selectFrozenReclaimTargets(context: SandboxMemoryPressureContext): readonly string[] {
    if (!context.policy.memoryPressureReclaimEnabled) return [];
    return context.instances
      .filter((inst) => inst.schedulingState === "frozen" && !inst.slotHeld && inst.activeLeaseCount === 0)
      .sort((a, b) => {
        const fa = a.frozenAtMs ?? Number.MAX_SAFE_INTEGER;
        const fb = b.frozenAtMs ?? Number.MAX_SAFE_INTEGER;
        return fa - fb || a.sandboxId.localeCompare(b.sandboxId);
      })
      .map((inst) => inst.sandboxId);
  },
};

type LiveQueuedWaiter = {
  requestId: string;
  sandboxId: string;
  starcoreId: string | null;
  displayName: string | null;
  purpose: string | null;
  createIfMissing?: Omit<SandboxCreateRequest, "id" | "signal">;
  autoReconfigureMounts: boolean;
  allowDegradedForAdminVerify: boolean;
  callerSignal?: AbortSignal;
  onCallerAbort?: () => void;
  abortController: AbortController;
  resolveLease: (handle: SandboxLeaseHandle) => void;
  rejectLease: (err: unknown) => void;
};

type LiveLeaseEntry = {
  leaseId: string;
  sandboxId: string;
  requestId: string | null;
  abortController: AbortController;
  released: boolean;
  releasePromise: Promise<SchedulerLeaseView> | null;
};

const unclaimedTicketLifetimeMs = 600_000;

type ExclusiveTransition = { kind: "freezing" | "stopping" | "destroying" | "reconfiguring" | "revoking" };

type SharedActivationEntry = {
  promise: Promise<SandboxScheduledInstanceView>;
  abortController: AbortController;
  waiters: Set<string>;
};

function toErrorCodeAndReason(err: unknown): { code: SandboxSchedulerErrorCode; status: number; message: string } {
  if (err instanceof SandboxSchedulerError) {
    return { code: err.code, status: err.status, message: err.message };
  }
  if (err instanceof SandboxRuntimeError) {
    return { code: err.code, status: err.status, message: err.message };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { code: "SANDBOX_COMMAND_FAILED", status: 503, message: msg || "沙盒运行时操作失败。" };
}

function isPhysicallyStoppedSnapshot(snap: SandboxRuntimeState): boolean {
  return !snap.running && !snap.paused && snap.pid === null &&
    (snap.state === "stopped" || snap.state === "created");
}

function isPhysicallyFrozenSnapshot(snap: SandboxRuntimeState): boolean {
  return snap.paused && !snap.running && snap.state === "frozen";
}

function isPhysicallyRunningSnapshot(snap: SandboxRuntimeState): boolean {
  return snap.running && !snap.paused && snap.state === "running";
}

export class SandboxScheduler {
  readonly store: SandboxSchedulerStore;
  readonly schedulerEpoch: string;

  private readonly runtime: SandboxRuntime;
  private readonly storageService: StorageService | undefined;
  private readonly now: () => number;
  private readonly logs: LogService;
  private readonly memoryPressureStrategy: SandboxMemoryPressureStrategy;

  private epochRecovered = false;
  private closed = false;
  private readonly shutdownController = new AbortController();
  private unregisterGrantListener: (() => void) | null = null;

  /** Per-sandbox mutex serializing all physical state transitions (`create`/`start`/`resume`/`freeze`/`stop`/`destroy`/`reconcile`). */
  private readonly sandboxTransitionChains = new Map<string, Promise<void>>();
  /** Tracks sandboxes currently undergoing an exclusive non-running transition (`freezing` | `stopping` | `destroying` | `reconfiguring` | `revoking`). */
  private readonly exclusiveTransitionBySandbox = new Map<string, Set<ExclusiveTransition>>();
  /** Coalesces concurrent activation (`create`/`start`/`resume`) for multiple requests sharing the same sandbox's single slot. */
  private readonly sharedActivations = new Map<string, SharedActivationEntry>();
  /** Live in-memory waiters for `acquireLease` / `execute` / `claimSlotTicket` in `queued` state, keyed by `requestId`. */
  private readonly liveWaiters = new Map<string, LiveQueuedWaiter>();
  /** Live in-memory waiters currently in `preparing` / `provisioning` state prior to lease issuance, keyed by `requestId`. */
  private readonly preparingWaiters = new Map<string, LiveQueuedWaiter>();
  /** Live in-memory execution leases keyed by `leaseId`. */
  private readonly liveLeases = new Map<string, LiveLeaseEntry>();

  private retention: SandboxRetentionCoordinator | undefined;
  private readonly retentionOptions: SandboxRetentionOptions | undefined;
  private pumping = false;
  private pumpRequested = false;

  constructor(options: SandboxSchedulerOptions) {
    const wallStart = Date.now();
    const monotonicStart = performance.now();
    this.now = options.clock ?? (() => wallStart + Math.floor(performance.now() - monotonicStart));
    this.retentionOptions = options.retention;
    this.logs = options.logs ?? logger;
    this.runtime = options.runtime;
    this.storageService = options.storageService;
    this.schedulerEpoch = options.schedulerEpoch ?? `epoch-${randomUUID()}`;
    this.memoryPressureStrategy = options.memoryPressureStrategy ?? defaultOldestFrozenFirstPressureStrategy;
    this.store = new SandboxSchedulerStore(options.db, this.now());

    if (this.storageService) {
      this.unregisterGrantListener = this.storageService.registerSandboxGrantChangeListener(async (ev) => {
        await this.handleGrantRevocation(ev);
      });
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SandboxSchedulerError("SANDBOX_SCHEDULER_CLOSED", 503, "沙盒调度服务已关闭。");
    }
  }

  getPolicy(): SandboxSchedulerPolicy {
    return this.store.getPolicy();
  }

  /**
   * Updates scheduler policy.
   * When `maxConcurrentRunning` is lowered below `occupiedSlots`, natural drain applies:
   * running sandboxes and active leases are NEVER forcibly interrupted; new slot allocations pause until occupancy drains below the new limit.
   */
  updatePolicy(patch: SandboxSchedulerPolicyUpdate): SandboxSchedulerPolicy {
    this.assertOpen();
    const prev = this.store.getPolicy();
    const next = this.store.updatePolicy(patch, this.now());
    if (next.maxConcurrentRunning > prev.maxConcurrentRunning) {
      void this.pumpQueue();
    }
    this.retention?.changed();
    return next;
  }

  getSlotSummary(): SandboxSlotSummary {
    const policy = this.store.getPolicy();
    const occupiedSlots = this.store.countOccupiedSlots();
    const queuedRequests = this.store.listQueuedRequestsFifo().length;
    return {
      maxConcurrentRunning: policy.maxConcurrentRunning,
      occupiedSlots,
      availableSlots: Math.max(0, policy.maxConcurrentRunning - occupiedSlots),
      drainingExcessSlots: Math.max(0, occupiedSlots - policy.maxConcurrentRunning),
      queuedRequests,
    };
  }

  getInstance(sandboxId: string): SandboxScheduledInstanceView | null {
    return this.store.getInstance(sandboxId);
  }

  listInstances(options?: { includeDestroyed?: boolean; starcoreId?: string }): SandboxScheduledInstanceView[] {
    return this.store.listInstances(options);
  }

  getRequest(requestId: string): SchedulerRequestView | null {
    return this.store.getRequest(requestId);
  }

  listRequests(options?: {
    sandboxId?: string;
    status?: readonly SchedulerRequestView["status"][];
    limit?: number;
  }): SchedulerRequestView[] {
    return this.store.listRequests(options);
  }

  getLease(leaseId: string): SchedulerLeaseView | null {
    return this.store.getLease(leaseId);
  }

  listLeases(options?: { sandboxId?: string; activeOnly?: boolean }): SchedulerLeaseView[] {
    return this.store.listLeases(options);
  }

  collectRetentionCandidates(atMs = this.now()): SandboxLifecycleRetentionCandidates {
    return this.store.collectRetentionCandidates(atMs);
  }

  evaluateMemoryPressureTargets(options?: {
    observedFrozenMemoryBytesBySandbox?: Readonly<Record<string, number | null>>;
    hostAvailableMemoryBytes?: number | null;
  }): readonly string[] {
    return this.memoryPressureStrategy.selectFrozenReclaimTargets({
      evaluatedAtMs: this.now(),
      policy: this.store.getPolicy(),
      instances: this.store.listInstances().filter(inst => this.canRetain(inst, "frozen")),
      ...(options?.observedFrozenMemoryBytesBySandbox
        ? { observedFrozenMemoryBytesBySandbox: options.observedFrozenMemoryBytesBySandbox }
        : {}),
      ...(options?.hostAvailableMemoryBytes !== undefined
        ? { hostAvailableMemoryBytes: options.hostAvailableMemoryBytes }
        : {}),
    });
  }

  private beginExclusive(sandboxId: string, kind: ExclusiveTransition["kind"]): () => void {
    const entry = { kind };
    const operations = this.exclusiveTransitionBySandbox.get(sandboxId) ?? new Set<ExclusiveTransition>();
    operations.add(entry);
    this.exclusiveTransitionBySandbox.set(sandboxId, operations);
    return () => {
      operations.delete(entry);
      if (operations.size === 0) this.exclusiveTransitionBySandbox.delete(sandboxId);
      void this.pumpQueue();
    };
  }

  private isRevoking(sandboxId: string): boolean {
    return [...(this.exclusiveTransitionBySandbox.get(sandboxId) ?? [])].some(entry => entry.kind === "revoking");
  }

  private assertNotRevoking(sandboxId: string): void {
    if (this.isRevoking(sandboxId)) {
      throw new SandboxSchedulerError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, "目录授权正在撤销。");
    }
  }

  private hasPendingUse(sandboxId: string): boolean {
    return this.sharedActivations.has(sandboxId) ||
      [...this.preparingWaiters.values()].some(waiter => waiter.sandboxId === sandboxId) ||
      this.store.listRequests({ sandboxId, status: ["queued"] }).length > 0;
  }

  private canRetain(
    inst: SandboxScheduledInstanceView, state: "running" | "frozen", pending?: ReadonlySet<string>,
  ): boolean {
    return inst.schedulingState === state && inst.physicalState === state &&
      inst.activeLeaseCount === 0 && !inst.adminInterventionRequired && !inst.reconfigurationRequired &&
      !(pending?.has(inst.sandboxId) ?? this.hasPendingUse(inst.sandboxId));
  }

  private ticketDeadline(req: SchedulerRequestView, now: number): number {
    return req.queuedAtMs > now ? now : req.queuedAtMs + unclaimedTicketLifetimeMs;
  }

  /** The coordinator uses the same queue and slot accounting as normal admissions. */
  getRetentionSchedule() {
    this.assertOpen();
    const now = this.now();
    const policy = this.getPolicy();
    const instances = this.listInstances();
    const canReserveStopSlot = this.store.countOccupiedSlots() < policy.maxConcurrentRunning;
    const queued = this.store.listQueuedRequestsFifo();
    const pending = new Set([
      ...this.sharedActivations.keys(),
      ...[...this.preparingWaiters.values()].map(waiter => waiter.sandboxId),
      ...queued.map(req => req.sandboxId),
    ]);
    const ticketDeadlines = queued
      .filter(req => req.durableTicket && !this.liveWaiters.has(req.requestId))
      .map(req => this.ticketDeadline(req, now));
    return {
      instances: instances.map(inst => {
        const running = inst.schedulingState === "running";
        const frozen = inst.schedulingState === "frozen";
        const deadlineMs = running && inst.idleSinceMs !== null
          ? inst.idleSinceMs + policy.idleFreezeSeconds * 1000
          : frozen && inst.frozenAtMs !== null ? inst.frozenAtMs + policy.freezeHibernateSeconds * 1000 : null;
        return {
          sandboxId: inst.sandboxId,
          physicalState: inst.physicalState,
          schedulingState: inst.schedulingState,
          slotHeld: inst.slotHeld,
          activeLeaseCount: inst.activeLeaseCount,
          idleSinceMs: inst.idleSinceMs,
          frozenAtMs: inst.frozenAtMs,
          deadlineMs,
          eligible: (running || (frozen && canReserveStopSlot)) &&
            !this.exclusiveTransitionBySandbox.has(inst.sandboxId) &&
            this.canRetain(inst, running ? "running" : "frozen", pending),
        };
      }),
      ticketExpiresAtMs: ticketDeadlines.length ? Math.min(...ticketDeadlines) : null,
      observeMemory: policy.memoryPressureReclaimEnabled && instances.some(inst =>
        !inst.adminInterventionRequired && (inst.physicalState === "running" || inst.physicalState === "frozen")),
      runtimeUnknown: instances.some(inst => inst.schedulingState === "degraded_unknown"),
    };
  }

  /** Trusted in-process read-only diagnostics for S2.3. */
  getSchedulingSnapshot() {
    const schedule = this.getRetentionSchedule();
    return {
      policy: this.getPolicy(),
      slots: this.getSlotSummary(),
      ...schedule,
      retention: this.retention?.diagnostics() ?? null,
    };
  }

  expireUnclaimedSlotTickets(dispatch: boolean): void {
    if (dispatch) {
      void this.pumpQueue();
    } else {
      for (const req of this.store.listQueuedRequestsFifo()) this.expireTicket(req);
    }
  }

  private expireTicket(req: SchedulerRequestView): boolean {
    const now = this.now();
    if (!req.durableTicket || req.status !== "queued" || this.liveWaiters.has(req.requestId) ||
        this.ticketDeadline(req, now) > now) return false;
    this.store.finalizeRequest(req.requestId, {
      status: "cancelled",
      failureCode: "SANDBOX_SLOT_TICKET_EXPIRED",
      failureReason: "持久槽位票据已超过认领期限。",
    }, now);
    return true;
  }

  private runSerializedOnSandbox<T>(sandboxId: string, task: () => Promise<T>): Promise<T> {
    const validId = validateSandboxId(sandboxId);
    const prev = this.sandboxTransitionChains.get(validId) ?? Promise.resolve();
    let releaseChain!: () => void;
    const gate = new Promise<void>((r) => {
      releaseChain = r;
    });
    const nextChain = prev.then(() => gate, () => gate);
    this.sandboxTransitionChains.set(validId, nextChain);

    return prev
      .catch(() => {})
      .then(() => {
        this.assertOpen();
        return task();
      })
      .finally(() => {
        releaseChain();
        if (this.sandboxTransitionChains.get(validId) === nextChain) {
          this.sandboxTransitionChains.delete(validId);
        }
      });
  }

  /**
   * Performs SQLite-only crash epoch reconciliation without invoking `SandboxRuntime` subprocesses.
   * Used when Core opens its database on hosts where Sandbox Runtime is not configured/enabled.
   */
  recoverEpochRecordsOnly(): EpochCrashReconciliationSummary | null {
    this.assertOpen();
    if (this.epochRecovered) return null;
    const epochRecovery = this.store.reconcileStaleEpochRecords(this.schedulerEpoch, this.now());
    this.epochRecovered = true;
    if (epochRecovery.unknownOutcomeRequestIds.length > 0 || epochRecovery.interruptedLeaseCount > 0) {
      this.logs.write("WARN", "sandbox-scheduler", "已完成 Core 重启后的沙盒队列与租约恢复对账（未知结果命令已标记且不自动重放）。", {
        code: "SANDBOX_SCHEDULER_EPOCH_RECOVERED",
        stage: "epoch-recovery",
      });
    }
    return epochRecovery;
  }

  /**
   * Startup initialization:
   * 1. Reconciles stale leases and in-flight requests from prior crashed/restarted Core epochs (never replaying `exec_dispatched=1` commands).
   * 2. Reconciles SQLite sandbox state & slot occupancy against actual physical containers via `SandboxRuntime.list()` & `inspect()`.
   */
  async initialize(options?: { signal?: AbortSignal }): Promise<SandboxReconciliationReport> {
    this.assertOpen();
    const epochRecovery = this.recoverEpochRecordsOnly();
    const signal = options?.signal
      ? AbortSignal.any([this.shutdownController.signal, options.signal]) : this.shutdownController.signal;
    const report = await this.reconcileInternal(epochRecovery, signal);
    this.assertOpen();
    this.retention ??= new SandboxRetentionCoordinator(this, this.now, this.logs, this.retentionOptions);
    this.retention.runtimeReconciled(report.runtimeReachable);
    return report;
  }

  /**
   * Re-synchronizes SQLite sandbox state and running slots against real Runtime containers
   * (e.g. after Sandbox Worker restart or external container state drift).
   */
  async reconcile(options?: { signal?: AbortSignal }): Promise<SandboxReconciliationReport> {
    this.assertOpen();
    if (!this.epochRecovered) {
      return await this.initialize(options);
    }
    const signal = options?.signal
      ? AbortSignal.any([this.shutdownController.signal, options.signal]) : this.shutdownController.signal;
    const report = await this.reconcileInternal(null, signal);
    this.retention?.runtimeReconciled(report.runtimeReachable);
    return report;
  }

  private async reconcileInternal(
    epochRecovery: EpochCrashReconciliationSummary | null,
    signal?: AbortSignal,
  ): Promise<SandboxReconciliationReport> {
    const reconciledSandboxIds: string[] = [];
    const adoptedRunningSandboxIds: string[] = [];
    const releasedStaleSlotSandboxIds: string[] = [];
    const quarantinedSandboxIds: string[] = [];

    let listedIds: string[] = [];
    let runtimeReachable = true;

    try {
      const listed = await this.runtime.list({ ...(signal ? { signal } : {}) });
      listedIds = listed.map((item) => item.id);
    } catch {
      runtimeReachable = false;
    }

    this.assertOpen();
    signal?.throwIfAborted();
    const dbInstances = this.store.listInstances({ includeDestroyed: false });
    if (!runtimeReachable) {
      // Fail-closed when Worker / Runtime is unreachable: NEVER release slots of previously slot-holding sandboxes!
      const nowMs = this.now();
      for (const inst of dbInstances) {
        if (!inst.adminInterventionRequired && !this.sandboxTransitionChains.has(inst.sandboxId)) {
          this.store.upsertInstance(
            {
              sandboxId: inst.sandboxId,
              physicalState: "unknown",
              schedulingState: "degraded_unknown",
              slotHeld: inst.slotHeld,
              lastErrorCode: "SANDBOX_RUNTIME_UNAVAILABLE",
              lastErrorMessage: "Sandbox Runtime Worker 当前不可达，保守保留运行槽位占用直至恢复对账。",
            },
            nowMs,
          );
        }
      }
      return {
        schedulerEpoch: this.schedulerEpoch,
        runtimeReachable: false,
        epochRecovery,
        reconciledSandboxIds,
        adoptedRunningSandboxIds,
        releasedStaleSlotSandboxIds,
        quarantinedSandboxIds,
        slotSummary: this.getSlotSummary(),
      };
    }

    const candidateIds = new Set<string>([...dbInstances.map((i) => i.sandboxId), ...listedIds]);

    for (const sbId of candidateIds) {
      await this.runSerializedOnSandbox(sbId, async () => {
        const before = this.store.getInstance(sbId);
        signal?.throwIfAborted();
        const updated = await this.syncInstanceFromInspect(sbId, signal, true);
        if (updated.schedulingState === "degraded_unknown") runtimeReachable = false;
        reconciledSandboxIds.push(sbId);
        if (!before?.slotHeld && updated.slotHeld && updated.schedulingState === "running") {
          adoptedRunningSandboxIds.push(sbId);
        }
        if (before?.slotHeld && !updated.slotHeld) {
          releasedStaleSlotSandboxIds.push(sbId);
        }
        if (updated.schedulingState === "quarantined") {
          quarantinedSandboxIds.push(sbId);
        }
      });
    }

    void this.pumpQueue();

    return {
      schedulerEpoch: this.schedulerEpoch,
      runtimeReachable,
      epochRecovery,
      reconciledSandboxIds,
      adoptedRunningSandboxIds,
      releasedStaleSlotSandboxIds,
      quarantinedSandboxIds,
      slotSummary: this.getSlotSummary(),
    };
  }

  /**
   * Authoritatively inspects a single sandbox via `runtime.inspect(sandboxId)` and reconciles SQLite state & slot occupancy.
   */
  private async syncInstanceFromInspect(
    sandboxId: string,
    signal?: AbortSignal,
    preserveQuarantine = false,
  ): Promise<SandboxScheduledInstanceView> {
    const validId = validateSandboxId(sandboxId);
    this.assertOpen();
    const existing = this.store.getInstance(validId);
    const nowMs = this.now();

    let snap: SandboxRuntimeState | null = null;
    try {
      snap = await this.runtime.inspect(validId, { ...(signal ? { signal } : {}) });
    } catch (err) {
      this.assertOpen();
      signal?.throwIfAborted();
      if (preserveQuarantine && existing?.adminInterventionRequired) return existing;
      if (err instanceof SandboxRuntimeError && err.code === "SANDBOX_NOT_FOUND") {
        // Container confirmed physically absent -> release any stale slot!
        return this.store.upsertInstance(
          {
            sandboxId: validId,
            physicalState: "absent",
            schedulingState: existing ? "destroyed" : "destroyed",
            slotHeld: false,
            reconfigurationRequired: false,
            adminInterventionRequired: false,
            idleSinceMs: null,
            frozenAtMs: null,
            hibernatedAtMs: null,
          },
          nowMs,
        );
      }

      // Inspect failed for another reason (e.g. Worker dropped mid-reconcile): fail-closed on slot!
      const keepSlot = Boolean(existing?.slotHeld);
      const diag = toErrorCodeAndReason(err);
      return this.store.upsertInstance(
        {
          sandboxId: validId,
          physicalState: "unknown",
          schedulingState: existing?.adminInterventionRequired ? "quarantined" : "degraded_unknown",
          slotHeld: keepSlot,
          lastErrorCode: diag.code,
          lastErrorMessage: diag.message,
        },
        nowMs,
      );
    }

    this.assertOpen();
    signal?.throwIfAborted();
    return this.recordPhysicalSnapshot(validId, snap, this.store.getInstance(validId), preserveQuarantine);
  }

  private recordPhysicalSnapshot(
    validId: string,
    snap: SandboxRuntimeState,
    existing: SandboxScheduledInstanceView | null,
    preserveQuarantine = false,
  ): SandboxScheduledInstanceView {
    const nowMs = this.now();
    const activeLeases = this.store.countActiveLeasesForSandbox(validId);

    if (snap.adminInterventionRequired || (preserveQuarantine && existing?.adminInterventionRequired)) {
      const stillOccupyingResources = Boolean(snap.running || snap.paused || snap.state === "unknown");
      return this.store.upsertInstance(
        {
          sandboxId: validId,
          starcoreId: snap.starcoreId,
          displayName: snap.displayName,
          physicalState: snap.state,
          schedulingState: "quarantined",
          slotHeld: stillOccupyingResources || (Boolean(existing?.slotHeld) && !isPhysicallyStoppedSnapshot(snap)),
          reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
          adminInterventionRequired: true,
          lastErrorCode: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
          lastErrorMessage: snap.adminInterventionReason ?? "沙盒需管理员介入修复隔离状态。",
          idleSinceMs: null,
        },
        nowMs,
      );
    }

    if (isPhysicallyRunningSnapshot(snap)) {
      return this.store.upsertInstance(
        {
          sandboxId: validId,
          starcoreId: snap.starcoreId,
          displayName: snap.displayName,
          physicalState: "running",
          schedulingState: "running",
          slotHeld: true,
          reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
          adminInterventionRequired: false,
          lastErrorCode: null,
          lastErrorMessage: null,
          lastActivityAtMs: existing?.lastActivityAtMs ?? nowMs,
          idleSinceMs: activeLeases === 0 ? Math.min(existing?.idleSinceMs ?? nowMs, nowMs) : null,
          frozenAtMs: null,
          hibernatedAtMs: null,
        },
        nowMs,
      );
    }

    if (isPhysicallyFrozenSnapshot(snap)) {
      return this.store.upsertInstance(
        {
          sandboxId: validId,
          starcoreId: snap.starcoreId,
          displayName: snap.displayName,
          physicalState: "frozen",
          schedulingState: "frozen",
          slotHeld: false,
          reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
          adminInterventionRequired: false,
          lastErrorCode: null,
          lastErrorMessage: null,
          lastActivityAtMs: existing?.lastActivityAtMs ?? nowMs,
          idleSinceMs: null,
          frozenAtMs: Math.min(existing?.frozenAtMs ?? nowMs, nowMs),
          hibernatedAtMs: null,
        },
        nowMs,
      );
    }

    if (isPhysicallyStoppedSnapshot(snap)) {
      return this.store.upsertInstance(
        {
          sandboxId: validId,
          starcoreId: snap.starcoreId,
          displayName: snap.displayName,
          physicalState: snap.state,
          schedulingState: "hibernated",
          slotHeld: false,
          reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
          adminInterventionRequired: false,
          lastErrorCode: null,
          lastErrorMessage: null,
          lastActivityAtMs: existing?.lastActivityAtMs ?? nowMs,
          idleSinceMs: null,
          frozenAtMs: null,
          hibernatedAtMs: existing?.hibernatedAtMs ?? nowMs,
        },
        nowMs,
      );
    }

    // Physical state is "unknown" or an unexpected intermediate state: keep slot conservatively if already held!
    return this.store.upsertInstance(
      {
        sandboxId: validId,
        starcoreId: snap.starcoreId,
        displayName: snap.displayName,
        physicalState: snap.state,
        schedulingState: "degraded_unknown",
        slotHeld: Boolean(existing?.slotHeld || snap.running),
        reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
        adminInterventionRequired: false,
        lastErrorCode: "SANDBOX_INVALID_STATE",
        lastErrorMessage: snap.errorDiagnostic ?? `沙盒物理状态异常（${snap.state}）。`,
      },
      nowMs,
    );
  }

  /**
   * Reserves a running slot (waiting in persistent FIFO queue if needed) and creates a new sandbox container.
   * When `autoStart` is false (default), releases the reserved slot ONLY after `runtime.inspect` confirms the new container is non-running (`created`).
   */
  async createSandbox(
    request: SandboxCreateRequest & { autoStart?: boolean; requestId?: string },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(request.id);
    const autoStart = Boolean(request.autoStart);

    if (autoStart) {
      const lease = await this.acquireLease({
        ...(request.requestId ? { requestId: request.requestId } : {}),
        sandboxId: validId,
        ...(request.starcoreId ? { starcoreId: request.starcoreId } : {}),
        ...(request.displayName ? { displayName: request.displayName } : {}),
        purpose: "create_and_start",
        createIfMissing: {
          ...(request.displayName !== undefined ? { displayName: request.displayName } : {}),
          ...(request.starcoreId !== undefined ? { starcoreId: request.starcoreId } : {}),
          ...(request.explicitVerifiedMounts !== undefined
            ? { explicitVerifiedMounts: request.explicitVerifiedMounts }
            : {}),
          ...(request.resources !== undefined ? { resources: request.resources } : {}),
          ...(request.networkMode !== undefined ? { networkMode: request.networkMode } : {}),
          ...(request.allowDegradedForAdminVerify !== undefined
            ? { allowDegradedForAdminVerify: request.allowDegradedForAdminVerify }
            : {}),
        },
        allowDegradedForAdminVerify: Boolean(request.allowDegradedForAdminVerify),
        ...(request.signal ? { signal: request.signal } : {}),
      });
      await lease.release({ outcome: "succeeded" });
      return this.store.getInstance(validId)!;
    }

    // Reserve a slot via FIFO queue before provisioning so concurrent creates/starts never over-allocate slots!
    const reqRecord = this.store.enqueueRequest(
      {
        ...(request.requestId ? { requestId: request.requestId } : {}),
        sandboxId: validId,
        starcoreId: request.starcoreId ?? null,
        kind: "lifecycle",
        operation: "create",
        schedulerEpoch: this.schedulerEpoch,
      },
      this.now(),
    );

    const slotLease = await this.waitForSlotReservationOnly(reqRecord.requestId, validId, {
      starcoreId: request.starcoreId ?? null,
      displayName: request.displayName ?? null,
      targetSchedulingState: "provisioning",
      ...(request.signal ? { signal: request.signal } : {}),
    });

    try {
      return await this.runSerializedOnSandbox(validId, async () => {
        this.assertNotRevoking(validId);
        this.store.markRequestExecuting(reqRecord.requestId, { leaseId: null, execDispatched: false }, this.now());
        await this.runtime.create({
          ...request,
          id: validId,
          ...(slotLease.signal ? { signal: slotLease.signal } : {}),
        });
        const synced = await this.syncInstanceFromInspect(validId, this.shutdownController.signal);
        this.assertNotRevoking(validId);
        this.store.finalizeRequest(reqRecord.requestId, { status: "succeeded" }, this.now());
        return synced;
      });
    } catch (err) {
      if (this.closed) throw err;
      await this.runSerializedOnSandbox(validId, async () => {
        await this.syncInstanceFromInspect(validId).catch(() => {});
      });
      this.assertOpen();
      const diag = toErrorCodeAndReason(err);
      this.store.finalizeRequest(
        reqRecord.requestId,
        {
          status: slotLease.signal.aborted ? "cancelled" : "failed",
          failureCode: diag.code,
          failureReason: diag.message,
        },
        this.now(),
      );
      throw err;
    } finally {
      this.preparingWaiters.delete(reqRecord.requestId);
      slotLease.cleanup();
      void this.pumpQueue();
    }
  }

  /**
   * Starts a hibernated (`created`/`stopped`) sandbox or resumes a `frozen` sandbox after reserving a running slot in FIFO order.
   */
  async startSandbox(
    sandboxId: string,
    options?: {
      requestId?: string;
      allowDegradedForAdminVerify?: boolean;
      autoReconfigureMounts?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(sandboxId);
    const lease = await this.acquireLease({
      ...(options?.requestId ? { requestId: options.requestId } : {}),
      sandboxId: validId,
      purpose: "lifecycle_start",
      autoReconfigureMounts: Boolean(options?.autoReconfigureMounts),
      allowDegradedForAdminVerify: Boolean(options?.allowDegradedForAdminVerify),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    await lease.release({ outcome: "succeeded" });
    return this.store.getInstance(validId)!;
  }

  /**
   * Resumes a `frozen` sandbox after reserving a running slot in FIFO order.
   */
  async resumeSandbox(
    sandboxId: string,
    options?: {
      requestId?: string;
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(sandboxId);
    const cur = this.store.getInstance(validId);
    if (cur && cur.schedulingState === "hibernated") {
      throw new SandboxSchedulerError(
        "SANDBOX_INVALID_STATE",
        409,
        `沙盒 ${validId} 当前处于休眠已停止状态（hibernated），请调用 startSandbox 启动而非 resumeSandbox。`,
      );
    }
    const lease = await this.acquireLease({
      ...(options?.requestId ? { requestId: options.requestId } : {}),
      sandboxId: validId,
      purpose: "lifecycle_resume",
      allowDegradedForAdminVerify: Boolean(options?.allowDegradedForAdminVerify),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    await lease.release({ outcome: "succeeded" });
    return this.store.getInstance(validId)!;
  }

  /**
   * Freezes a `running` sandbox using real cgroup v2 freezer (`runtime.freeze`), releasing its running slot
   * ONLY after `runtime.inspect` confirms `paused === true && running === false`.
   * Rejects with `SANDBOX_LEASE_ACTIVE` whenever any active execution lease is held on the sandbox.
   */
  async freezeSandbox(
    sandboxId: string,
    options?: {
      reason?: "manual" | "policy_idle" | "policy_pressure";
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    return this.retireSandbox(sandboxId, "freeze", options);
  }

  /** Stops the container while retaining its writable rootfs and named volumes. */
  async hibernateSandbox(
    sandboxId: string,
    options?: {
      reason?: "manual" | "policy_hibernate" | "policy_pressure";
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    return this.retireSandbox(sandboxId, "hibernate", options);
  }

  private assertRetentionAllowed(
    sandboxId: string,
    action: "freeze" | "hibernate",
    reason: string | undefined,
  ): void {
    const deferred = () => new SandboxSchedulerError(
      "SANDBOX_RETENTION_DEFERRED", 409, "沙盒回收条件已变更，等待重新评估。",
    );
    if (this.isRevoking(sandboxId)) throw deferred();
    if (!reason || reason === "manual") return;

    const inst = this.store.getInstance(sandboxId);
    const state = action === "freeze" ? "running" : "frozen";
    if (!inst || !this.canRetain(inst, state) || (this.exclusiveTransitionBySandbox.get(sandboxId)?.size ?? 0) > 1) {
      throw deferred();
    }
    const policy = this.store.getPolicy();
    if (reason === "policy_pressure" &&
        (!policy.memoryPressureReclaimEnabled || !this.retention?.canReclaimPressure())) throw deferred();
    const since = action === "freeze" ? inst.idleSinceMs : inst.frozenAtMs;
    const waitMs = (action === "freeze" ? policy.idleFreezeSeconds : policy.freezeHibernateSeconds) * 1000;
    if (since === null || since > this.now() || (reason !== "policy_pressure" && this.now() - since < waitMs)) {
      throw deferred();
    }
  }

  private async retireSandbox(
    sandboxId: string,
    action: "freeze" | "hibernate",
    options?: {
      reason?: "manual" | "policy_idle" | "policy_hibernate" | "policy_pressure";
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(sandboxId);
    const freeze = action === "freeze";
    const label = freeze ? "冻结" : "停止/休眠";
    const automated = Boolean(options?.reason && options.reason !== "manual");
    this.assertZeroActiveLeases(validId, label);
    this.assertRetentionAllowed(validId, action, options?.reason);
    const release = this.beginExclusive(validId, freeze ? "freezing" : "stopping");
    const shutdown = this.shutdownController.signal;
    const signal = options?.signal ? AbortSignal.any([shutdown, options.signal]) : shutdown;

    try {
      return await this.runSerializedOnSandbox(validId, async () => {
        signal.throwIfAborted();
        this.assertZeroActiveLeases(validId, label);
        this.assertRetentionAllowed(validId, action, options?.reason);

        let preSnap: SandboxRuntimeState;
        try {
          preSnap = await this.runtime.inspect(validId, { signal });
        } catch (err) {
          this.assertOpen();
          signal.throwIfAborted();
          if (err instanceof SandboxRuntimeError && err.code === "SANDBOX_NOT_FOUND") {
            await this.syncInstanceFromInspect(validId, shutdown, automated);
          } else {
            const diag = toErrorCodeAndReason(err);
            const current = this.store.getInstance(validId);
            if (current && !current.adminInterventionRequired && !this.isRevoking(validId)) {
              this.store.upsertInstance({
                sandboxId: validId, physicalState: "unknown", schedulingState: "degraded_unknown", slotHeld: current.slotHeld,
                lastErrorCode: diag.code, lastErrorMessage: diag.message,
              }, this.now());
            }
          }
          throw err;
        }

        signal.throwIfAborted();
        this.assertZeroActiveLeases(validId, label);
        this.assertRetentionAllowed(validId, action, options?.reason);
        const existing = this.store.getInstance(validId);
        if (((freeze || automated) && preSnap.adminInterventionRequired) ||
            (automated && preSnap.mountStatus.reconfigurationRequired)) {
          this.recordPhysicalSnapshot(validId, preSnap, existing, automated);
          throw new SandboxSchedulerError(
            preSnap.adminInterventionRequired ? "SANDBOX_ADMIN_INTERVENTION_REQUIRED" : "SANDBOX_RETENTION_DEFERRED",
            preSnap.adminInterventionRequired ? 423 : 409, "沙盒授权需要收敛或管理员介入。",
          );
        }

        const running = isPhysicallyRunningSnapshot(preSnap);
        const frozen = isPhysicallyFrozenSnapshot(preSnap);
        const suitable = freeze ? running : frozen || (!automated && running);
        if (!suitable) {
          const synced = this.recordPhysicalSnapshot(validId, preSnap, existing, automated);
          if (automated) {
            throw new SandboxSchedulerError("SANDBOX_RETENTION_DEFERRED", 409, "运行时状态已变更，已更新对账。");
          }
          if ((freeze && frozen) || (!freeze && isPhysicallyStoppedSnapshot(preSnap))) return synced;
          throw new SandboxSchedulerError("SANDBOX_INVALID_STATE", 409, `沙盒 ${validId} 当前无法${label}（${preSnap.state}）。`);
        }

        // Stopping a frozen container temporarily unpauses it. The reservation
        // and the transition marker must both exist before issuing that RPC.
        if (frozen && !existing?.slotHeld && this.getSlotSummary().availableSlots === 0) {
          throw new SandboxSchedulerError(
            automated ? "SANDBOX_RETENTION_DEFERRED" : "SANDBOX_INVALID_STATE",
            409, "等待可用于停止冻结沙盒的运行槽位。",
          );
        }
        this.store.upsertInstance({
          sandboxId: validId,
          starcoreId: preSnap.starcoreId,
          displayName: preSnap.displayName,
          physicalState: preSnap.state,
          schedulingState: freeze ? "freezing" : "stopping",
          slotHeld: true,
        }, this.now());

        try {
          if (freeze) {
            await this.runtime.freeze(validId, { signal });
          } else {
            await this.runtime.stop(validId, {
              ...(options?.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
              signal,
            });
          }
        } catch (err) {
          const synced = await this.syncInstanceFromInspect(validId, shutdown, automated);
          if (!synced.adminInterventionRequired && !this.isRevoking(validId)) {
            const diag = toErrorCodeAndReason(err);
            this.store.upsertInstance({
              ...synced, lastErrorCode: diag.code, lastErrorMessage: diag.message,
            }, this.now());
          }
          throw err;
        }

        if (this.isRevoking(validId)) {
          // Authorization convergence owns the final diagnostic and state.
          await this.syncInstanceFromInspect(validId, shutdown, true);
          throw new SandboxSchedulerError("SANDBOX_RETENTION_DEFERRED", 409, "目录授权正在撤销。");
        }
        const confirmed = await this.syncInstanceFromInspect(validId, shutdown, automated);
        if (confirmed.schedulingState !== (freeze ? "frozen" : "hibernated") || confirmed.slotHeld) {
          const code = freeze ? "SANDBOX_FREEZE_FAILED" : "SANDBOX_COMMAND_FAILED";
          const message = `沙盒 ${label}后未确认目标物理状态（${confirmed.physicalState}）。`;
          if (!confirmed.adminInterventionRequired) {
            this.store.upsertInstance({ ...confirmed, lastErrorCode: code, lastErrorMessage: message }, this.now());
          }
          throw new SandboxSchedulerError(code, 503, message);
        }
        return confirmed;
      });
    } finally {
      release();
    }
  }

  async stopSandbox(
    sandboxId: string,
    options?: {
      reason?: "manual" | "policy_hibernate" | "policy_pressure";
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<SandboxScheduledInstanceView> {
    return await this.hibernateSandbox(sandboxId, options);
  }

  async reconfigureSandboxMounts(
    sandboxId: string,
    options?: { allowDegradedForAdminVerify?: boolean; signal?: AbortSignal },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(sandboxId);
    this.assertZeroActiveLeases(validId, "重配置只读挂载");
    const endExclusive = this.beginExclusive(validId, "reconfiguring");

    try {
      return await this.runSerializedOnSandbox(validId, async () => {
        this.assertNotRevoking(validId);
        this.assertZeroActiveLeases(validId, "重配置只读挂载");
        await this.runtime.reconfigureMounts(validId, {
          allowDegradedForAdminVerify: Boolean(options?.allowDegradedForAdminVerify),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        return await this.syncInstanceFromInspect(validId);
      });
    } finally {
      endExclusive();
    }
  }

  async destroySandbox(
    sandboxId: string,
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<SandboxScheduledInstanceView> {
    this.assertOpen();
    const validId = validateSandboxId(sandboxId);
    if (!options?.force) {
      this.assertZeroActiveLeases(validId, "销毁");
    }

    const endExclusive = this.beginExclusive(validId, "destroying");
    try {
      if (options?.force) {
        this.preemptActiveLeasesAndWaitersForSandbox(validId, "SANDBOX_DESTROYED", "管理员强制销毁沙盒实例。");
      }

      return await this.runSerializedOnSandbox(validId, async () => {
        this.assertNotRevoking(validId);
        if (!options?.force) {
          this.assertZeroActiveLeases(validId, "销毁");
        }
        const existing = this.store.getInstance(validId);
        if (existing) {
          this.store.upsertInstance(
            {
              sandboxId: validId,
              physicalState: existing.physicalState,
              schedulingState: "destroying",
              slotHeld: existing.slotHeld,
              idleSinceMs: null,
            },
            this.now(),
          );
        }

        try {
          await this.runtime.destroy(validId, { ...(options?.signal ? { signal: options.signal } : {}) });
        } catch (err) {
          if (!(err instanceof SandboxRuntimeError && err.code === "SANDBOX_NOT_FOUND")) {
            await this.syncInstanceFromInspect(validId);
            throw err;
          }
        }

        const synced = await this.syncInstanceFromInspect(validId);
        if (synced.physicalState !== "absent" || synced.slotHeld) {
          throw new SandboxSchedulerError(
            "SANDBOX_COMMAND_FAILED",
            503,
            `销毁沙盒 ${validId} 后容器仍存在（物理状态：${synced.physicalState}）。`,
          );
        }

        // Reject any queued requests targeting this destroyed sandbox that do not specify `createIfMissing`
        this.failQueuedRequestsWithoutCreateSpec(validId, "SANDBOX_NOT_FOUND", `沙盒 ${validId} 已被销毁。`);
        return synced;
      });
    } finally {
      endExclusive();
    }
  }

  /**
   * Urgent Security Preemption: Storage directory grant revocation / Starcore deactivation.
   * Always takes precedence over ordinary scheduling policies AND active execution leases!
   */
  async handleGrantRevocation(event: SandboxGrantChangeEvent): Promise<SandboxRevocationConvergenceReport | null> {
    if (this.closed) return null;

    // Identify potentially affected sandboxes (by starcoreId if specified, else all starcore-bound sandboxes)
    const affectedInstances = this.store
      .listInstances({ includeDestroyed: false })
      .filter((inst) => (event.starcoreId ? inst.starcoreId === event.starcoreId : Boolean(inst.starcoreId)));

    const releaseBarriers = affectedInstances.map(inst => this.beginExclusive(inst.sandboxId, "revoking"));

    try {
      const pendingTransitions = affectedInstances.map(inst => this.sandboxTransitionChains.get(inst.sandboxId));
      await Promise.all(pendingTransitions);
      if (this.closed) return null;
      let report: SandboxRevocationConvergenceReport | null = null;
      if (typeof this.runtime.convergeRevokedMounts === "function") {
        report = await this.runtime.convergeRevokedMounts({
          ...(event.starcoreId ? { starcoreId: event.starcoreId } : {}),
          reason: event.reason,
          signal: this.shutdownController.signal,
        }).catch(() => null);
      }

      if (this.closed) return report;
      const idsToSync = new Set<string>(affectedInstances.map((i) => i.sandboxId));
      if (report) {
        for (const item of report.items) {
          idsToSync.add(item.sandboxId);
        }
      }

      for (const sbId of idsToSync) {
        const reportItem = report?.items.find((it) => it.sandboxId === sbId);
        // Preempt active leases & in-flight activations ONLY on sandboxes whose mounts were actually revoked/invalidated!
        await this.runSerializedOnSandbox(sbId, async () => {
          let synced = await this.syncInstanceFromInspect(sbId, this.shutdownController.signal, true);
          const staleMountStillLive = synced.reconfigurationRequired &&
            (synced.physicalState === "running" || synced.physicalState === "frozen");
          if (!synced.adminInterventionRequired &&
              ((reportItem && !reportItem.converged) || synced.physicalState === "unknown" || staleMountStillLive)) {
            synced = this.store.upsertInstance({
              ...synced,
              schedulingState: "quarantined",
              slotHeld: synced.slotHeld || synced.physicalState === "unknown" || synced.physicalState === "running",
              adminInterventionRequired: true,
              lastErrorCode: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
              lastErrorMessage: event.reason,
            }, this.now());
          }
          if (reportItem || synced.reconfigurationRequired || synced.adminInterventionRequired) {
            this.preemptActiveLeasesAndWaitersForSandbox(
              sbId,
              synced.adminInterventionRequired
                ? "SANDBOX_ADMIN_INTERVENTION_REQUIRED"
                : "SANDBOX_MOUNT_RECONFIG_REQUIRED",
              event.reason,
              { rejectQueuedWithoutAutoReconfig: true, quarantined: synced.adminInterventionRequired },
            );
            // Re-sync after revoking active leases so `activeLeaseCount` and `idleSince` reflect 0 active leases
            await this.syncInstanceFromInspect(sbId, this.shutdownController.signal, true);
          }
        });
      }

      return report;
    } finally {
      for (const release of releaseBarriers) release();
    }
  }

  private assertZeroActiveLeases(sandboxId: string, actionLabel: string): void {
    const dbActive = this.store.countActiveLeasesForSandbox(sandboxId);
    const memActive = [...this.liveLeases.values()].filter((l) => l.sandboxId === sandboxId && !l.released).length;
    if (dbActive > 0 || memActive > 0) {
      throw new SandboxSchedulerError(
        "SANDBOX_LEASE_ACTIVE",
        409,
        `沙盒 ${sandboxId} 当前持有 ${Math.max(dbActive, memActive)} 个有效执行租约，禁止执行${actionLabel}操作。`,
      );
    }
  }

  private preemptActiveLeasesAndWaitersForSandbox(
    sandboxId: string,
    code: SandboxSchedulerErrorCode,
    reason: string,
    opts?: { rejectQueuedWithoutAutoReconfig?: boolean; quarantined?: boolean },
  ): void {
    const nowMs = this.now();

    // 1. Revoke all active leases on this sandbox (both in-memory signals and SQLite lease rows)
    const activeDbLeases = this.store.listLeases({ sandboxId, activeOnly: true });
    for (const dbLease of activeDbLeases) {
      const live = this.liveLeases.get(dbLease.leaseId);
      if (live && !live.released) {
        live.released = true;
        live.abortController.abort(new SandboxSchedulerError(code, 409, reason));
        this.liveLeases.delete(dbLease.leaseId);
      }
      this.store.releaseLease(dbLease.leaseId, { terminalStatus: "revoked", reason }, nowMs);
      if (dbLease.requestId) {
        const req = this.store.getRequest(dbLease.requestId);
        if (req && (req.status === "preparing" || req.status === "executing")) {
          this.store.finalizeRequest(
            dbLease.requestId,
            { status: "interrupted", failureCode: code, failureReason: reason },
            nowMs,
          );
        }
      }
    }

    // 2. Abort any shared in-flight activation on this sandbox
    const sharedAct = this.sharedActivations.get(sandboxId);
    if (sharedAct) {
      sharedAct.abortController.abort(new SandboxSchedulerError(code, 409, reason));
    }

    // 3. Cancel/reject incompatible queued or preparing waiters on this sandbox
    const openRequests = this.store.listRequests({ sandboxId, status: ["queued", "preparing"] });
    for (const req of openRequests) {
      const waiter = this.liveWaiters.get(req.requestId) ?? this.preparingWaiters.get(req.requestId);
      const canAutoReconfig = Boolean(waiter?.autoReconfigureMounts && !opts?.quarantined);
      if (opts?.rejectQueuedWithoutAutoReconfig && canAutoReconfig && req.status === "queued") {
        continue;
      }
      this.store.finalizeRequest(
        req.requestId,
        {
          status: "interrupted",
          failureCode: code,
          failureReason: reason,
        },
        nowMs,
      );
      if (waiter) {
        this.cleanupWaiterListeners(waiter);
        this.liveWaiters.delete(req.requestId);
        this.preparingWaiters.delete(req.requestId);
        waiter.abortController.abort(new SandboxSchedulerError(code, opts?.quarantined ? 423 : 409, reason));
        if (req.status === "queued") {
          waiter.rejectLease(new SandboxSchedulerError(code, opts?.quarantined ? 423 : 409, reason));
        }
      }
    }
  }

  private failQueuedRequestsWithoutCreateSpec(
    sandboxId: string,
    code: SandboxSchedulerErrorCode,
    reason: string,
  ): void {
    const nowMs = this.now();
    const queued = this.store.listRequests({ sandboxId, status: ["queued"] });
    for (const req of queued) {
      const waiter = this.liveWaiters.get(req.requestId);
      if (waiter?.createIfMissing) continue;
      this.store.finalizeRequest(req.requestId, { status: "failed", failureCode: code, failureReason: reason }, nowMs);
      if (waiter) {
        this.cleanupWaiterListeners(waiter);
        this.liveWaiters.delete(req.requestId);
        waiter.rejectLease(new SandboxSchedulerError(code, 404, reason));
      }
    }
  }

  /**
   * Enqueues a durable FIFO slot ticket in SQLite (`durableTicket = true`) that survives Core restarts
   * in `queued` state with its original `requestId`, `queueSeq`, and `queuedAt`.
   */
  enqueueSlotTicket(request: SandboxEnqueueSlotTicketRequest): SchedulerRequestView {
    this.assertOpen();
    const validSandboxId = validateSandboxId(request.sandboxId);
    const requestId = validateSchedulerRequestId(request.requestId);
    const ticket = this.store.enqueueRequest(
      {
        requestId,
        sandboxId: validSandboxId,
        starcoreId: request.starcoreId ?? null,
        kind: "slot_ticket",
        operation: request.purpose ?? "slot_ticket",
        durableTicket: true,
        schedulerEpoch: this.schedulerEpoch,
      },
      this.now(),
    );
    void this.pumpQueue();
    return ticket;
  }

  /**
   * Claims an existing queued durable slot ticket in its original persisted FIFO order and acquires an execution lease.
   */
  async claimSlotTicket(
    requestId: string,
    options?: Omit<SandboxAcquireLeaseRequest, "requestId" | "sandboxId">,
  ): Promise<SandboxLeaseHandle> {
    this.assertOpen();
    const existing = this.store.getRequest(requestId);
    if (!existing) {
      throw new SandboxSchedulerError("SANDBOX_REQUEST_NOT_FOUND", 404, `未找到排队票据 ${requestId}。`);
    }
    if (this.expireTicket(existing)) void this.pumpQueue();
    if (this.store.getRequest(requestId)?.status !== "queued") {
      throw new SandboxSchedulerError(
        "SANDBOX_REQUEST_INVALID_STATE",
        409,
        `排队票据 ${requestId} 当前状态为 ${existing.status}，无法认领。`,
      );
    }
    if (this.liveWaiters.has(requestId)) {
      throw new SandboxSchedulerError("SANDBOX_REQUEST_INVALID_STATE", 409, `排队票据 ${requestId} 已在等待认领中。`);
    }
    return await this.attachWaiterAndPump(existing, {
      sandboxId: existing.sandboxId,
      ...(options?.starcoreId ?? existing.starcoreId ? { starcoreId: options?.starcoreId ?? existing.starcoreId! } : {}),
      ...(options?.displayName ? { displayName: options.displayName } : {}),
      ...(options?.purpose ? { purpose: options.purpose } : { purpose: existing.operation }),
      ...(options?.createIfMissing ? { createIfMissing: options.createIfMissing } : {}),
      autoReconfigureMounts: Boolean(options?.autoReconfigureMounts),
      allowDegradedForAdminVerify: Boolean(options?.allowDegradedForAdminVerify),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  /**
   * Cancels a `queued` request immediately (zero Runtime side effects) or aborts an in-flight `preparing`/`executing` request.
   */
  cancelRequest(requestId: string, reason = "调用方已取消沙盒排队或执行请求。"): boolean {
    const req = this.store.getRequest(requestId);
    if (!req) return false;

    if (req.status === "queued") {
      this.store.finalizeRequest(
        requestId,
        {
          status: "cancelled",
          failureCode: "SANDBOX_REQUEST_CANCELLED",
          failureReason: reason,
        },
        this.now(),
      );
      const waiter = this.liveWaiters.get(requestId);
      if (waiter) {
        this.cleanupWaiterListeners(waiter);
        this.liveWaiters.delete(requestId);
        waiter.abortController.abort();
        waiter.rejectLease(new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, reason));
      }
      void this.pumpQueue();
      return true;
    }

    if (req.status === "preparing" || req.status === "executing") {
      const waiter = this.liveWaiters.get(requestId) ?? this.preparingWaiters.get(requestId);
      if (waiter) {
        waiter.abortController.abort(new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, reason));
        return true;
      }
      if (req.leaseId) {
        const liveLease = this.liveLeases.get(req.leaseId);
        if (liveLease && !liveLease.released) {
          liveLease.abortController.abort(new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, reason));
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Schedules and acquires an active execution lease on `request.sandboxId` (creating/starting/resuming the container
   * in FIFO slot order if needed, or coalescing onto the sandbox's already-held running slot without duplicate slot allocation).
   */
  async acquireLease(request: SandboxAcquireLeaseRequest): Promise<SandboxLeaseHandle> {
    return await this.enqueueAndAcquireLeaseInternal(request, "lease", request.purpose ?? "lease");
  }

  /**
   * Schedules and executes a command inside `request.sandboxId` under a managed execution lease:
   * - Persists FIFO queue entry in SQLite.
   * - Reserves/reuses running slot and ensures container is physically `running` (`start` from `hibernated` or `resume` from `frozen`).
   * - Marks `exec_dispatched = 1` before `runtime.execute` so crash recovery never replays ambiguous executions.
   * - Guarantees lease release and post-convergence slot accounting (`stoppedSandboxToConverge`) in `finally`.
   */
  async execute(request: SandboxScheduledExecuteRequest): Promise<SandboxScheduledExecuteResult> {
    const leaseHandle = await this.enqueueAndAcquireLeaseInternal(
      request,
      "execute",
      request.purpose ?? "execute",
      { deferRequestCompletionToCaller: true },
    );
    const requestId = leaseHandle.requestId!;

    const execAbort = new AbortController();
    const forwardAbort = () => execAbort.abort();
    leaseHandle.signal.addEventListener("abort", forwardAbort, { once: true });
    request.signal?.addEventListener("abort", forwardAbort, { once: true });
    request.execution.signal?.addEventListener("abort", forwardAbort, { once: true });
    if (leaseHandle.signal.aborted || request.signal?.aborted || request.execution.signal?.aborted) {
      execAbort.abort();
    }

    let execResult: SandboxExecuteResult | null = null;
    try {
      if (execAbort.signal.aborted) {
        throw new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "命令下发前执行请求已取消。");
      }

      this.assertNotRevoking(request.sandboxId);
      // Persist `exec_dispatched = 1` strictly BEFORE invoking `runtime.execute`!
      this.store.markRequestExecuting(
        requestId,
        { leaseId: leaseHandle.leaseId, execDispatched: true },
        this.now(),
      );

      execResult = await this.runtime.execute(request.sandboxId, {
        ...request.execution,
        ...(request.allowDegradedForAdminVerify !== undefined
          ? { allowDegradedForAdminVerify: request.allowDegradedForAdminVerify }
          : {}),
        signal: execAbort.signal,
      });

      if (execResult.cancelled) {
        await leaseHandle.release({
          outcome: "cancelled",
          failureCode: "SANDBOX_EXEC_CANCELLED",
          failureReason: "沙盒命令执行已取消。",
        });
      } else {
        await leaseHandle.release({ outcome: "succeeded" });
      }

      if (execResult.stoppedSandboxToConverge) {
        await this.runSerializedOnSandbox(request.sandboxId, async () => {
          const synced = await this.syncInstanceFromInspect(request.sandboxId);
          if (synced.schedulingState === "hibernated") {
            this.preemptActiveLeasesAndWaitersForSandbox(
              request.sandboxId,
              "SANDBOX_COMMAND_FAILED",
              "沙盒因进程收敛保护已整体停止。",
            );
          }
        });
        void this.pumpQueue();
      }

      this.assertOpen();
      return {
        request: this.store.getRequest(requestId)!,
        lease: this.store.getLease(leaseHandle.leaseId)!,
        instance: this.store.getInstance(request.sandboxId)!,
        execution: execResult,
      };
    } catch (err) {
      const diag = toErrorCodeAndReason(err);
      const isCancelled =
        diag.code === "SANDBOX_EXEC_CANCELLED" ||
        diag.code === "SANDBOX_REQUEST_CANCELLED" ||
        Boolean(request.signal?.aborted || request.execution.signal?.aborted);

      await leaseHandle
        .release({
          outcome: isCancelled ? "cancelled" : "failed",
          failureCode: diag.code,
          failureReason: diag.message,
        })
        .catch(() => {});

      await this.runSerializedOnSandbox(request.sandboxId, async () => {
        await this.syncInstanceFromInspect(request.sandboxId).catch(() => {});
      });
      void this.pumpQueue();
      throw err;
    } finally {
      leaseHandle.signal.removeEventListener("abort", forwardAbort);
      request.signal?.removeEventListener("abort", forwardAbort);
      request.execution.signal?.removeEventListener("abort", forwardAbort);
    }
  }

  private async enqueueAndAcquireLeaseInternal(
    request: SandboxAcquireLeaseRequest,
    kind: "lease" | "execute",
    operation: string,
    opts?: { deferRequestCompletionToCaller?: boolean },
  ): Promise<SandboxLeaseHandle> {
    this.assertOpen();
    const validSandboxId = validateSandboxId(request.sandboxId);

    if (request.signal?.aborted) {
      throw new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "请求在提交入队前已取消。");
    }

    const curInst = this.store.getInstance(validSandboxId);
    if (curInst?.adminInterventionRequired || curInst?.schedulingState === "quarantined") {
      throw new SandboxSchedulerError(
        "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
        423,
        curInst.lastErrorMessage ?? `沙盒 ${validSandboxId} 当前处于安全隔离锁定状态，需管理员介入修复。`,
      );
    }

    const reqView = this.store.enqueueRequest(
      {
        ...(request.requestId ? { requestId: request.requestId } : {}),
        sandboxId: validSandboxId,
        starcoreId: request.starcoreId ?? curInst?.starcoreId ?? null,
        kind,
        operation,
        durableTicket: false,
        schedulerEpoch: this.schedulerEpoch,
      },
      this.now(),
    );

    return await this.attachWaiterAndPump(reqView, request, opts);
  }

  private attachWaiterAndPump(
    reqView: SchedulerRequestView,
    request: SandboxAcquireLeaseRequest,
    opts?: { deferRequestCompletionToCaller?: boolean },
  ): Promise<SandboxLeaseHandle> {
    if (request.signal?.aborted) {
      this.cancelRequest(reqView.requestId, "请求入队时已被调用方信号取消。");
      return Promise.reject(
        new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "请求已被调用方信号取消。"),
      );
    }

    return new Promise<SandboxLeaseHandle>((resolveLease, rejectLease) => {
      const abortController = new AbortController();
      const waiter: LiveQueuedWaiter = {
        requestId: reqView.requestId,
        sandboxId: reqView.sandboxId,
        starcoreId: request.starcoreId ?? reqView.starcoreId ?? null,
        displayName: request.displayName ?? null,
        purpose: request.purpose ?? reqView.operation,
        ...(request.createIfMissing ? { createIfMissing: request.createIfMissing } : {}),
        autoReconfigureMounts: Boolean(request.autoReconfigureMounts),
        allowDegradedForAdminVerify: Boolean(request.allowDegradedForAdminVerify),
        ...(request.signal ? { callerSignal: request.signal } : {}),
        abortController,
        resolveLease: (handle) => {
          void opts;
          resolveLease(handle);
        },
        rejectLease,
      };

      if (request.signal) {
        const onCallerAbort = () => {
          this.cancelRequest(reqView.requestId, "调用方 AbortSignal 已取消请求。");
        };
        waiter.onCallerAbort = onCallerAbort;
        request.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      this.liveWaiters.set(reqView.requestId, waiter);
      void this.pumpQueue();
    });
  }

  private cleanupWaiterListeners(waiter: LiveQueuedWaiter): void {
    if (waiter.callerSignal && waiter.onCallerAbort) {
      waiter.callerSignal.removeEventListener("abort", waiter.onCallerAbort);
      waiter.onCallerAbort = undefined;
    }
  }

  private waitForSlotReservationOnly(
    requestId: string,
    sandboxId: string,
    params: {
      starcoreId: string | null;
      displayName: string | null;
      targetSchedulingState: "provisioning";
      signal?: AbortSignal;
    },
  ): Promise<{ signal: AbortSignal; cleanup: () => void }> {
    return new Promise((resolveSlot, rejectSlot) => {
      const abortController = new AbortController();
      const waiter: LiveQueuedWaiter = {
        requestId,
        sandboxId,
        starcoreId: params.starcoreId,
        displayName: params.displayName,
        purpose: "provision_only",
        autoReconfigureMounts: false,
        allowDegradedForAdminVerify: false,
        ...(params.signal ? { callerSignal: params.signal } : {}),
        abortController,
        resolveLease: () => {
          resolveSlot({
            signal: abortController.signal,
            cleanup: () => this.cleanupWaiterListeners(waiter),
          });
        },
        rejectLease: (err) => {
          this.cleanupWaiterListeners(waiter);
          rejectSlot(err);
        },
      };

      if (params.signal) {
        if (params.signal.aborted) {
          this.cancelRequest(requestId, "创建沙盒请求在排队前已取消。");
          rejectSlot(new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "创建沙盒请求已取消。"));
          return;
        }
        const onCallerAbort = () => {
          this.cancelRequest(requestId, "调用方 AbortSignal 已取消创建沙盒请求。");
        };
        waiter.onCallerAbort = onCallerAbort;
        params.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      this.liveWaiters.set(requestId, waiter);
      void this.pumpQueue();
    });
  }

  /**
   * Deterministic FIFO queue dispatcher with same-sandbox slot coalescing and natural-drain enforcement.
   */
  private async pumpQueue(): Promise<void> {
    if (this.closed) return;
    if (this.pumping) {
      this.pumpRequested = true;
      return;
    }

    this.pumping = true;
    try {
      do {
        this.pumpRequested = false;
        if (this.closed) break;

        const queuedList = this.store.listQueuedRequestsFifo();
        /**
         * Strict FIFO head-of-line fairness across DISTINCT sandboxes:
         * - Any request targeting a sandbox that ALREADY holds a running slot (and is not undergoing an exclusive
         *   non-running transition like `freezing`/`stopping`/`destroying`/`revoking`) requires 0 new slots and can
         *   coalesce immediately onto that running/activating sandbox without risking deadlock.
         * - Once an older queued request `R_head` is waiting for a NEW slot (or waiting for its own sandbox's exclusive
         *   transition to finish), NO newer queued request for a *different* unslotted sandbox may leapfrog `R_head`!
         */
        let headBlockedForNewSlot = false;

        for (const req of queuedList) {
          if (this.closed) break;

          // Unclaimed durable slot tickets stay queued in FIFO position (holding FIFO fairness!) until claimed or cancelled
          const waiter = this.liveWaiters.get(req.requestId);
          if (!waiter) {
            if (req.durableTicket && !this.expireTicket(req)) {
              headBlockedForNewSlot = true;
            }
            continue;
          }

          if (waiter.callerSignal?.aborted || waiter.abortController.signal.aborted) {
            this.cancelRequest(req.requestId, "排队请求已取消。");
            continue;
          }

          // Never dispatch onto a sandbox currently mid-freeze / mid-stop / mid-destroy / mid-revocation!
          if (this.exclusiveTransitionBySandbox.has(req.sandboxId)) {
            headBlockedForNewSlot = true;
            continue;
          }

          const existingInst = this.store.getInstance(req.sandboxId);
          if (existingInst?.adminInterventionRequired || existingInst?.schedulingState === "quarantined") {
            const reason =
              existingInst.lastErrorMessage ?? `沙盒 ${req.sandboxId} 处于安全隔离状态，需管理员介入处理。`;
            this.store.finalizeRequest(
              req.requestId,
              {
                status: "failed",
                failureCode: "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
                failureReason: reason,
              },
              this.now(),
            );
            this.cleanupWaiterListeners(waiter);
            this.liveWaiters.delete(req.requestId);
            waiter.rejectLease(new SandboxSchedulerError("SANDBOX_ADMIN_INTERVENTION_REQUIRED", 423, reason));
            continue;
          }

          const alreadyHoldsSlot = Boolean(
            existingInst?.slotHeld &&
              (existingInst.schedulingState === "running" ||
                existingInst.schedulingState === "activating" ||
                existingInst.schedulingState === "provisioning"),
          );

          if (!alreadyHoldsSlot && headBlockedForNewSlot) {
            // Preserve strict FIFO ordering among distinct sandboxes competing for new slots
            continue;
          }

          const targetSchedState =
            waiter.purpose === "provision_only"
              ? "provisioning"
              : existingInst?.schedulingState === "running"
                ? "running"
                : "activating";

          const slotAttempt = this.store.tryReserveRunningSlot(
            {
              sandboxId: req.sandboxId,
              starcoreId: waiter.starcoreId,
              displayName: waiter.displayName,
              targetSchedulingState: targetSchedState,
            },
            this.now(),
          );

          if (!slotAttempt.granted) {
            headBlockedForNewSlot = true;
            continue;
          }

          // Slot reserved (or existing slot coalesced)! Transition request to `preparing` and dispatch!
          const prepared = this.store.transitionRequestToPreparing(req.requestId, this.schedulerEpoch, this.now());
          if (!prepared) {
            continue;
          }

          this.liveWaiters.delete(req.requestId);
          this.preparingWaiters.set(req.requestId, waiter);

          if (waiter.purpose === "provision_only") {
            waiter.resolveLease(null as unknown as SandboxLeaseHandle);
            continue;
          }

          void this.activateAndGrantLease(prepared, waiter);
        }
      } while (this.pumpRequested && !this.closed);
    } finally {
      this.pumping = false;
      this.retention?.changed();
    }
  }

  private async activateAndGrantLease(reqView: SchedulerRequestView, waiter: LiveQueuedWaiter): Promise<void> {
    try {
      await this.ensureSandboxRunningCoalesced(waiter);

      if (waiter.abortController.signal.aborted || waiter.callerSignal?.aborted || this.closed) {
        throw new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "容器就绪后请求已取消。");
      }

      // Issue persisted & live execution lease inside a serialized check so no `freeze`/`stop` can race between activation and lease creation!
      const leaseHandle = await this.runSerializedOnSandbox(waiter.sandboxId, async () => {
        if (waiter.abortController.signal.aborted || waiter.callerSignal?.aborted || this.closed) {
          throw new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "签发执行租约前请求已取消。");
        }
        this.assertNotRevoking(waiter.sandboxId);
        const inst = this.store.getInstance(waiter.sandboxId);
        if (!inst || !inst.slotHeld || inst.schedulingState !== "running") {
          throw new SandboxSchedulerError(
            "SANDBOX_INVALID_STATE",
            409,
            `沙盒 ${waiter.sandboxId} 在签发租约前状态已变更（${inst?.schedulingState ?? "absent"}）。`,
          );
        }

        const dbLease = this.store.createLease(
          {
            sandboxId: waiter.sandboxId,
            requestId: reqView.requestId,
            schedulerEpoch: this.schedulerEpoch,
            purpose: waiter.purpose,
          },
          this.now(),
        );

        // For pure `lease` / `slot_ticket` / `lifecycle` requests (not `execute`), `execDispatched` stays `false`!
        if (reqView.kind !== "execute") {
          this.store.markRequestExecuting(
            reqView.requestId,
            { leaseId: dbLease.leaseId, execDispatched: false },
            this.now(),
          );
        }

        return this.createLiveLeaseHandle(dbLease, reqView.requestId);
      });

      this.cleanupWaiterListeners(waiter);
      waiter.resolveLease(leaseHandle);
    } catch (err) {
      this.cleanupWaiterListeners(waiter);
      if (this.closed) {
        waiter.rejectLease(err);
        return;
      }
      const diag = toErrorCodeAndReason(err);
      const isCancelled =
        diag.code === "SANDBOX_REQUEST_CANCELLED" ||
        diag.code === "SANDBOX_EXEC_CANCELLED" ||
        Boolean(waiter.callerSignal?.aborted || waiter.abortController.signal.aborted);

      this.store.finalizeRequest(
        reqView.requestId,
        {
          status: isCancelled ? "cancelled" : diag.code === "SANDBOX_SCHEDULER_CLOSED" ? "interrupted" : "failed",
          failureCode: diag.code,
          failureReason: diag.message,
        },
        this.now(),
      );

      // Reconcile physical state when no sibling coalesced activation is still running on this sandbox,
      // so failed/aborted activations release their reserved slot before rejecting and pumping the FIFO queue.
      if (!this.sharedActivations.has(waiter.sandboxId)) {
        await this.runSerializedOnSandbox(waiter.sandboxId, async () => {
          if (!this.sharedActivations.has(waiter.sandboxId)) {
            await this.syncInstanceFromInspect(waiter.sandboxId).catch(() => {});
          }
        }).catch(() => {});
      }

      waiter.rejectLease(err);
      void this.pumpQueue();
    } finally {
      this.preparingWaiters.delete(reqView.requestId);
      void this.pumpQueue();
    }
  }

  /**
   * Coalesces concurrent container activation (`create` / `reconfigureMounts` / `start` / `resume`) for the same `sandboxId`
   * so multiple requests targeting the same sandbox never trigger duplicate `start`/`resume` calls or abort each other prematurely.
   */
  private async ensureSandboxRunningCoalesced(waiter: LiveQueuedWaiter): Promise<SandboxScheduledInstanceView> {
    const sbId = waiter.sandboxId;
    let entry = this.sharedActivations.get(sbId);

    if (!entry) {
      const groupAbort = new AbortController();
      const onShutdown = () => groupAbort.abort();
      this.shutdownController.signal.addEventListener("abort", onShutdown, { once: true });

      const promise = this.runSerializedOnSandbox(sbId, async () => {
        return await this.performPhysicalActivation(sbId, waiter, groupAbort.signal);
      }).finally(() => {
        this.shutdownController.signal.removeEventListener("abort", onShutdown);
        this.sharedActivations.delete(sbId);
      });

      entry = {
        promise,
        abortController: groupAbort,
        waiters: new Set([waiter.requestId]),
      };
      this.sharedActivations.set(sbId, entry);
    } else {
      entry.waiters.add(waiter.requestId);
    }

    const currentEntry = entry;
    let waiterAbortRace!: () => void;
    const abortWaiterPromise = new Promise<never>((_, rejectAbort) => {
      waiterAbortRace = () => {
        currentEntry.waiters.delete(waiter.requestId);
        if (currentEntry.waiters.size === 0) {
          currentEntry.abortController.abort();
        }
        rejectAbort(new SandboxSchedulerError("SANDBOX_REQUEST_CANCELLED", 499, "等待沙盒启动期间请求已取消。"));
      };
    });

    if (waiter.abortController.signal.aborted || waiter.callerSignal?.aborted) {
      waiterAbortRace();
    }
    waiter.abortController.signal.addEventListener("abort", waiterAbortRace, { once: true });

    try {
      return await Promise.race([currentEntry.promise, abortWaiterPromise]);
    } finally {
      waiter.abortController.signal.removeEventListener("abort", waiterAbortRace);
      currentEntry.waiters.delete(waiter.requestId);
    }
  }

  private async performPhysicalActivation(
    sandboxId: string,
    waiter: LiveQueuedWaiter,
    signal: AbortSignal,
  ): Promise<SandboxScheduledInstanceView> {
    let snap: SandboxRuntimeState | null = null;
    try {
      snap = await this.runtime.inspect(sandboxId, { signal });
    } catch (err) {
      if (!(err instanceof SandboxRuntimeError && err.code === "SANDBOX_NOT_FOUND")) {
        await this.syncInstanceFromInspect(sandboxId).catch(() => {});
        throw err;
      }
    }

    this.assertOpen();
    signal.throwIfAborted();
    this.assertNotRevoking(sandboxId);
    if (!snap) {
      if (!waiter.createIfMissing) {
        await this.syncInstanceFromInspect(sandboxId).catch(() => {});
        throw new SandboxRuntimeError("SANDBOX_NOT_FOUND", 404, `沙盒环境 ${sandboxId} 不存在。`);
      }
      this.store.upsertInstance(
        {
          sandboxId,
          starcoreId: waiter.createIfMissing.starcoreId ?? waiter.starcoreId,
          displayName: waiter.createIfMissing.displayName ?? waiter.displayName,
          physicalState: "absent",
          schedulingState: "provisioning",
          slotHeld: true,
          idleSinceMs: null,
        },
        this.now(),
      );
      await this.runtime.create({
        ...waiter.createIfMissing,
        id: sandboxId,
        allowDegradedForAdminVerify: Boolean(
          waiter.createIfMissing.allowDegradedForAdminVerify ?? waiter.allowDegradedForAdminVerify,
        ),
        signal,
      });
      snap = await this.runtime.inspect(sandboxId, { signal });
    }

    this.assertOpen();
    signal.throwIfAborted();
    if (snap.adminInterventionRequired) {
      await this.syncInstanceFromInspect(sandboxId);
      throw new SandboxSchedulerError(
        "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
        423,
        snap.adminInterventionReason ?? `沙盒 ${sandboxId} 处于安全隔离锁定状态，需管理员修复。`,
      );
    }

    if (snap.mountStatus.reconfigurationRequired) {
      const activeLeases = this.store.countActiveLeasesForSandbox(sandboxId);
      if (waiter.autoReconfigureMounts && activeLeases === 0) {
        await this.runtime.reconfigureMounts(sandboxId, {
          allowDegradedForAdminVerify: waiter.allowDegradedForAdminVerify,
          signal,
        });
        snap = await this.runtime.inspect(sandboxId, { signal });
      } else {
        // Isolate stale running/frozen container before rejecting!
        if (snap.running || snap.paused) {
          await this.runtime.stop(sandboxId, { timeoutSeconds: 2 }).catch(() => {});
        }
        await this.syncInstanceFromInspect(sandboxId);
        throw new SandboxRuntimeError(
          "SANDBOX_MOUNT_RECONFIG_REQUIRED",
          409,
          snap.mountStatus.reason ?? "Storage 目录授权已变更或撤销，需重新配置挂载后方可启动。",
        );
      }
    }

    this.assertOpen();
    signal.throwIfAborted();
    this.assertNotRevoking(sandboxId);
    if (!isPhysicallyRunningSnapshot(snap)) {
      this.store.upsertInstance(
        {
          sandboxId,
          starcoreId: snap.starcoreId,
          displayName: snap.displayName,
          physicalState: snap.state,
          schedulingState: "activating",
          slotHeld: true,
          idleSinceMs: null,
        },
        this.now(),
      );

      if (isPhysicallyFrozenSnapshot(snap)) {
        await this.runtime.resume(sandboxId, {
          allowDegradedForAdminVerify: waiter.allowDegradedForAdminVerify,
          signal,
        });
      } else {
        await this.runtime.start(sandboxId, {
          allowDegradedForAdminVerify: waiter.allowDegradedForAdminVerify,
          signal,
        });
      }
    }

    const postView = await this.syncInstanceFromInspect(sandboxId, signal);
    if (postView.schedulingState !== "running" || !postView.slotHeld) {
      throw new SandboxSchedulerError(
        "SANDBOX_INVALID_STATE",
        503,
        `启动或恢复沙盒 ${sandboxId} 后物理状态未确认为 running（实际：${postView.physicalState}）。`,
      );
    }
    return postView;
  }

  private createLiveLeaseHandle(dbLease: SchedulerLeaseView, requestId: string | null): SandboxLeaseHandle {
    const abortController = new AbortController();
    const liveEntry: LiveLeaseEntry = {
      leaseId: dbLease.leaseId,
      sandboxId: dbLease.sandboxId,
      requestId,
      abortController,
      released: false,
      releasePromise: null,
    };
    this.liveLeases.set(dbLease.leaseId, liveEntry);

    return {
      leaseId: dbLease.leaseId,
      requestId,
      sandboxId: dbLease.sandboxId,
      acquiredAt: dbLease.acquiredAt,
      signal: abortController.signal,
      isReleased: () => liveEntry.released,
      release: (options?: SandboxLeaseReleaseOptions): Promise<SchedulerLeaseView> => {
        if (liveEntry.releasePromise) {
          return liveEntry.releasePromise;
        }
        liveEntry.released = true;
        this.liveLeases.delete(dbLease.leaseId);

        liveEntry.releasePromise = Promise.resolve().then(() => {
          this.assertOpen();
          const nowMs = this.now();
          const outcome = options?.outcome ?? "succeeded";
          const res = this.store.releaseLease(
            dbLease.leaseId,
            {
              terminalStatus: "released",
              reason: options?.failureReason ?? outcome,
            },
            nowMs,
          );
          if (requestId) {
            this.store.finalizeRequest(
              requestId,
              {
                status: outcome,
                failureCode: options?.failureCode ?? null,
                failureReason: options?.failureReason ?? null,
              },
              nowMs,
            );
          }
          this.retention?.changed();
          return res.lease;
        });

        return liveEntry.releasePromise;
      },
    };
  }

  /**
   * Synchronously aborts in-memory waiters and unregisters listeners during Core server shutdown
   * before `ConversationService` closes the underlying SQLite connection.
   */
  shutdownSync(): void {
    if (this.closed) return;
    this.closed = true;
    this.retention?.shutdown();
    this.shutdownController.abort();

    if (this.unregisterGrantListener) {
      this.unregisterGrantListener();
      this.unregisterGrantListener = null;
    }

    const nowMs = this.now();
    for (const [reqId, waiter] of [...this.liveWaiters.entries()]) {
      this.cleanupWaiterListeners(waiter);
      this.liveWaiters.delete(reqId);
      waiter.abortController.abort();
      try {
        const req = this.store.getRequest(reqId);
        if (req && (req.status === "queued" || req.status === "preparing") && !req.durableTicket) {
          this.store.finalizeRequest(
            reqId,
            {
              status: "interrupted",
              failureCode: "SANDBOX_SCHEDULER_CLOSED",
              failureReason: "Core 服务关闭，排队中的内存请求已安全中断。",
            },
            nowMs,
          );
        }
      } catch {
        // Ignore if SQLite handle is already closing.
      }
      waiter.rejectLease(new SandboxSchedulerError("SANDBOX_SCHEDULER_CLOSED", 503, "沙盒调度服务已关闭。"));
    }

    for (const [reqId, waiter] of [...this.preparingWaiters.entries()]) {
      this.cleanupWaiterListeners(waiter);
      this.preparingWaiters.delete(reqId);
      waiter.abortController.abort(new SandboxSchedulerError("SANDBOX_SCHEDULER_CLOSED", 503, "沙盒调度服务已关闭。"));
    }

    for (const [leaseId, live] of [...this.liveLeases.entries()]) {
      live.released = true;
      live.abortController.abort();
      this.liveLeases.delete(leaseId);
      try {
        this.store.releaseLease(
          leaseId,
          { terminalStatus: "interrupted", reason: "SANDBOX_SCHEDULER_CLOSED" },
          nowMs,
        );
      } catch {
        // Ignore if SQLite handle is already closing.
      }
    }
  }
}
