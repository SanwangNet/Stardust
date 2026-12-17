import { randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runtimePaths } from "./env.js";
import { logger, type LogService } from "./logger.js";
import {
  createInitialUnknownCapabilities,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_SANDBOX_BASE_IMAGE,
  DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
  DEFAULT_SANDBOX_WORKER_TOKEN_PATH,
  evaluateSandboxPackageBoundary,
  evaluateSandboxVerificationState,
  MAX_EXEC_TIMEOUT_MS,
  SANDBOX_WORKER_PROTOCOL_VERSION,
  SandboxRuntimeError,
  validateSandboxId,
  WORKER_CREATE_RPC_TIMEOUT_MS,
  WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS,
  type AttestedVerificationReportEnvelope,
  type RuntimeCapabilities,
  type RuntimeProbeOptions,
  type SandboxCreateRequest,
  type SandboxExecuteRequest,
  type SandboxExecuteResult,
  type SandboxMountStatus,
  type SandboxPackageBoundaryEvaluation,
  type SandboxPackageBoundaryRequest,
  type SandboxRevocationConvergenceItem,
  type SandboxRevocationConvergenceReport,
  type SandboxRuntime,
  type SandboxRuntimeInstance,
  type SandboxRuntimeState,
  type SandboxVerificationEvaluation,
  type SandboxVerificationReport,
  type VerifiedReadonlyMount,
} from "./sandbox-runtime.js";
import {
  computeVerificationReportStatSignatureSync,
  encodeWorkerFrame,
  inspectVerificationReportFile,
  inspectVerificationReportFileSync,
  MAX_WORKER_RESPONSE_FRAME_BYTES,
  readReleaseShaMarker,
  type SandboxWorkerMethod,
  type SandboxWorkerOutgoingFrame,
  type SandboxWorkerResultFrame,
} from "./sandbox-worker-protocol.js";
import { computeVerifiedMountsFingerprint, type StorageService } from "./storage-service.js";

export interface QuarantineRecord {
  sandboxId: string;
  starcoreId: string | null;
  adminInterventionRequired: boolean;
  reason: string;
  failedAt: string;
  lastError: string;
}

interface PersistedQuarantineState {
  format: 1;
  entries: Record<string, QuarantineRecord>;
}

interface PersistedInstallationMeta {
  format: 1;
  installationId: string;
  createdAt: string;
}

export interface WorkerSandboxRuntimeClientOptions {
  durableRuntimeRoot?: string;
  dataRoot?: string;
  socketPath?: string;
  tokenFilePath?: string;
  /** Optional explicit token for isolated unit tests. */
  explicitAuthToken?: string;
  baseImage?: string;
  coreSha?: string;
  allowWindowsNamedPipeForTest?: boolean;
  /**
   * When true (used ONLY by isolated live self-check sharing an existing Podman graphroot),
   * convergeRevokedMounts() converges only sandboxes belonging to this client's installationId
   * and does NOT stop running/frozen sandboxes belonging to other installationIds (e.g. production Core).
   */
  skipDisplacedInstallationSweep?: boolean;
  storageService?: Pick<StorageService, "verifySandboxMountSources" | "resolveSandboxMountPlan"> & {
    registerSandboxGrantChangeListener?: StorageService["registerSandboxGrantChangeListener"];
  };
  logs?: LogService;
}

async function atomicWriteJson0600(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export class SandboxQuarantineStore {
  private readonly filePath: string;
  private loaded = false;
  private entries = new Map<string, QuarantineRecord>();

  constructor(dataRoot: string) {
    this.filePath = join(dataRoot, "sandbox-quarantine.json");
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    try {
      const st = await lstat(this.filePath);
      if (!st.isSymbolicLink() && st.isFile() && st.size <= 256 * 1024) {
        const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<PersistedQuarantineState>;
        if (parsed?.format === 1 && parsed.entries && typeof parsed.entries === "object") {
          for (const [id, rec] of Object.entries(parsed.entries)) {
            if (rec && typeof rec.sandboxId === "string" && typeof rec.reason === "string") {
              this.entries.set(id, {
                sandboxId: rec.sandboxId,
                starcoreId: typeof rec.starcoreId === "string" ? rec.starcoreId : null,
                adminInterventionRequired: Boolean(rec.adminInterventionRequired),
                reason: rec.reason,
                failedAt: typeof rec.failedAt === "string" ? rec.failedAt : new Date().toISOString(),
                lastError: typeof rec.lastError === "string" ? rec.lastError : "",
              });
            }
          }
        }
      }
    } catch {
      // File may not exist yet.
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    const payload: PersistedQuarantineState = {
      format: 1,
      entries: Object.fromEntries(this.entries),
    };
    await atomicWriteJson0600(this.filePath, payload);
  }

  async get(sandboxId: string): Promise<QuarantineRecord | undefined> {
    await this.ensureLoaded();
    return this.entries.get(sandboxId);
  }

  async listAll(): Promise<QuarantineRecord[]> {
    await this.ensureLoaded();
    return [...this.entries.values()];
  }

  async markAdminInterventionRequired(record: QuarantineRecord): Promise<void> {
    await this.ensureLoaded();
    this.entries.set(record.sandboxId, record);
    await this.persist();
  }

  async clear(sandboxId: string): Promise<void> {
    await this.ensureLoaded();
    if (this.entries.delete(sandboxId)) {
      await this.persist();
    }
  }
}

export class WorkerSandboxRuntimeClient implements SandboxRuntime {
  private readonly durableRuntimeRoot: string;
  private readonly dataRoot: string;
  private readonly socketPath: string;
  private readonly tokenFilePath: string;
  private readonly explicitAuthToken: string | null;
  private readonly baseImage: string;
  private readonly coreSha: string;
  private readonly allowWindowsPipe: boolean;
  private readonly skipDisplacedInstallationSweep: boolean;
  private readonly storageService:
    | (Pick<StorageService, "verifySandboxMountSources" | "resolveSandboxMountPlan"> & {
        registerSandboxGrantChangeListener?: StorageService["registerSandboxGrantChangeListener"];
      })
    | undefined;
  private readonly logs: LogService;

  private readonly installationFilePath: string;
  private readonly verificationReportPath: string;
  private readonly quarantineStore: SandboxQuarantineStore;
  private readonly knownSandboxes = new Map<string, { starcoreId: string | null; displayName: string | null }>();

  private installationId: string | null = null;
  private cachedCapabilities: RuntimeCapabilities;
  private lastProbedReportSignature: string | null = null;

  constructor(options: WorkerSandboxRuntimeClientOptions = {}) {
    this.durableRuntimeRoot = options.durableRuntimeRoot
      ? resolve(options.durableRuntimeRoot)
      : runtimePaths.storageRoot;
    this.dataRoot = options.dataRoot ? resolve(options.dataRoot) : join(this.durableRuntimeRoot, "data");
    this.socketPath =
      options.socketPath ??
      process.env.STARDUST_SANDBOX_SOCKET?.trim() ??
      DEFAULT_SANDBOX_WORKER_SOCKET_PATH;
    this.tokenFilePath =
      options.tokenFilePath ??
      process.env.STARDUST_SANDBOX_TOKEN_FILE?.trim() ??
      DEFAULT_SANDBOX_WORKER_TOKEN_PATH;
    this.explicitAuthToken = options.explicitAuthToken ?? null;
    this.baseImage =
      options.baseImage ??
      process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() ??
      DEFAULT_SANDBOX_BASE_IMAGE;
    this.coreSha = options.coreSha ?? readReleaseShaMarker();
    this.allowWindowsPipe = Boolean(options.allowWindowsNamedPipeForTest);
    this.skipDisplacedInstallationSweep = Boolean(options.skipDisplacedInstallationSweep);
    this.storageService = options.storageService;
    this.logs = options.logs ?? logger;

    this.installationFilePath = join(this.dataRoot, "sandbox-installation.json");
    this.verificationReportPath = join(this.dataRoot, "sandbox-verification-report.json");
    this.quarantineStore = new SandboxQuarantineStore(this.dataRoot);

    const initCaps = createInitialUnknownCapabilities(this.baseImage, "worker_bridge");
    initCaps.workerBridge.socketPath = this.socketPath;
    initCaps.workerBridge.coreSha = this.coreSha;
    this.cachedCapabilities = initCaps;

    if (typeof this.storageService?.registerSandboxGrantChangeListener === "function") {
      this.storageService.registerSandboxGrantChangeListener(async (ev) => {
        await this.convergeRevokedMounts({
          ...(ev.starcoreId ? { starcoreId: ev.starcoreId } : {}),
          reason: ev.reason,
        });
      });
    }
  }

  get verificationReportFilePath(): string {
    return this.verificationReportPath;
  }

  get baseImageName(): string {
    return this.baseImage;
  }

  hasPendingVerificationReportChange(): boolean {
    if (this.cachedCapabilities.probeMode === "unprobed") {
      return false;
    }
    return computeVerificationReportStatSignatureSync(this.verificationReportPath) !== this.lastProbedReportSignature;
  }

  private readExistingInstallationIdSync(): string | null {
    if (this.installationId) return this.installationId;
    try {
      const st = lstatSync(this.installationFilePath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const parsed = JSON.parse(readFileSync(this.installationFilePath, "utf8")) as Partial<PersistedInstallationMeta>;
        if (
          parsed?.format === 1 &&
          typeof parsed.installationId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.installationId)
        ) {
          this.installationId = parsed.installationId.toLowerCase();
          return this.installationId;
        }
      }
    } catch {
      // Read-only lookup: return null if absent or unreadable.
    }
    return null;
  }

  private evaluateCapabilitiesAgainstEnvelope(
    caps: RuntimeCapabilities,
    envelope: AttestedVerificationReportEnvelope,
    installationId: string | null,
  ): SandboxVerificationEvaluation {
    return evaluateSandboxVerificationState({
      report: envelope.report,
      reportFilePresent: envelope.reportFilePresent,
      provenanceTrusted: envelope.provenanceTrusted,
      provenanceError: envelope.provenanceError,
      selfCheckRunning: false,
      current: {
        runtimeInstalled: caps.podmanInstalled,
        installationId,
        baseImage: this.baseImage,
        baseImagePresent: caps.baseImagePresent,
        baseImageId: caps.baseImageId ?? null,
        podmanVersion: caps.podmanVersion,
        runtimeUid: caps.runtimeUser.uid,
        storageDriver: caps.storageDriver,
        cgroupVersion: caps.cgroupVersion,
        dedicatedVolumeMounted: caps.diskProtection.dedicatedVolumeMounted,
        graphRootDev: caps.diskProtection.graphRootDev ?? null,
      },
      requireCompleteScenarios: true,
    });
  }

  private applyFailClosedVerificationDowngrade(
    target: RuntimeCapabilities,
    envelope: AttestedVerificationReportEnvelope,
    verificationEval: SandboxVerificationEvaluation,
  ): void {
    const report = verificationEval.report;
    const verifiedValid = Boolean(
      report &&
        verificationEval.status === "passed" &&
        report.baseImage === this.baseImage &&
        report.podmanVersion === target.podmanVersion &&
        target.diskProtection.effectiveProtectionLevel !== "none",
    );
    if (
      envelope.reportFilePresent &&
      verificationEval.status === "stale" &&
      !target.warnings.some((w) => w.code === "VERIFICATION_REPORT_STALE")
    ) {
      target.warnings.push({
        code: "VERIFICATION_REPORT_STALE",
        message: `检测到历史实机验证报告已失效：${verificationEval.staleReasons[0] ?? "报告权限、所有权或场景不满足契约。"} 请重新执行实机自检。`,
      });
    }
    if (target.status === "available" && !verifiedValid) {
      target.status = "degraded";
      target.probeMode = "lightweight";
      if (
        !envelope.reportFilePresent &&
        !target.warnings.some((w) => w.code === "LIVE_SELF_CHECK_REQUIRED")
      ) {
        target.warnings.push({
          code: "LIVE_SELF_CHECK_REQUIRED",
          message:
            "轻量只读检查已通过，但当前启动周期尚未运行真实容器级自检（验证实际 cgroup 限额、真实冻结恢复与只读挂载），暂标记为受限状态（degraded）。",
        });
      }
    }
  }

  getCachedCapabilities(): RuntimeCapabilities {
    const cloned = structuredClone(this.cachedCapabilities);
    if (cloned.status === "available" && this.hasPendingVerificationReportChange()) {
      const env = inspectVerificationReportFileSync(this.verificationReportPath);
      const evalRes = this.evaluateCapabilitiesAgainstEnvelope(
        cloned,
        env,
        this.readExistingInstallationIdSync(),
      );
      this.applyFailClosedVerificationDowngrade(cloned, env, evalRes);
    }
    return cloned;
  }

  evaluatePackageInstallBoundary(request: SandboxPackageBoundaryRequest): SandboxPackageBoundaryEvaluation {
    return evaluateSandboxPackageBoundary(request);
  }

  private async readExistingInstallationId(): Promise<string | null> {
    if (this.installationId) return this.installationId;
    try {
      const st = await lstat(this.installationFilePath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const parsed = JSON.parse(await readFile(this.installationFilePath, "utf8")) as Partial<PersistedInstallationMeta>;
        if (
          parsed?.format === 1 &&
          typeof parsed.installationId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.installationId)
        ) {
          this.installationId = parsed.installationId.toLowerCase();
          return this.installationId;
        }
      }
    } catch {
      // Read-only lookup: return null if absent or unreadable.
    }
    return null;
  }

  async ensureInstallationId(): Promise<string> {
    const existing = await this.readExistingInstallationId();
    if (existing) return existing;
    await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
    const fresh = randomUUID().toLowerCase();
    await atomicWriteJson0600(this.installationFilePath, {
      format: 1,
      installationId: fresh,
      createdAt: new Date().toISOString(),
    });
    this.installationId = fresh;
    return fresh;
  }

  private async prepareVerificationEnvelopeForRpc(): Promise<{
    envelope: AttestedVerificationReportEnvelope;
    statSignature: string;
  }> {
    const statSignature = computeVerificationReportStatSignatureSync(this.verificationReportPath);
    const envelope = await inspectVerificationReportFile(this.verificationReportPath);
    if (this.cachedCapabilities.status === "available" && statSignature !== this.lastProbedReportSignature) {
      const installId = await this.readExistingInstallationId();
      const evalRes = this.evaluateCapabilitiesAgainstEnvelope(this.cachedCapabilities, envelope, installId);
      this.applyFailClosedVerificationDowngrade(this.cachedCapabilities, envelope, evalRes);
    }
    return { envelope, statSignature };
  }

  async readVerificationReport(): Promise<SandboxVerificationReport | null> {
    const inspected = await inspectVerificationReportFile(this.verificationReportPath);
    return inspected.provenanceTrusted ? inspected.report : null;
  }

  private async loadAuthToken(): Promise<string> {
    if (this.explicitAuthToken) return this.explicitAuthToken;
    const resolved = resolve(this.tokenFilePath);
    const st = await lstat(resolved);
    if (st.isSymbolicLink() || !st.isFile() || st.size < 16 || st.size > 4096) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox IPC 令牌文件状态异常或长度不安全。");
    }
    if (process.platform !== "win32" && (st.mode & fsConstants.S_IROTH) !== 0) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox IPC 令牌文件存在全局可读风险，已拒绝加载。");
    }
    const token = (await readFile(resolved, "utf8")).trim();
    if (token.length < 16) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox IPC 令牌内容为空或长度不足。");
    }
    return token;
  }

  private async verifySocketEndpoint(): Promise<void> {
    if (process.platform === "win32" && this.allowWindowsPipe && this.socketPath.startsWith("\\\\.\\pipe\\")) {
      return;
    }
    if (process.platform !== "linux") {
      throw new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        `当前运行平台为 ${process.platform}，Linux Sandbox Worker Unix Socket 不可用。`,
      );
    }
    if (!isAbsolute(this.socketPath) || this.socketPath.includes(":")) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox Worker Socket 路径必须是本地绝对路径，禁止使用 TCP 地址。");
    }
    let st;
    try {
      st = await lstat(this.socketPath);
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException | undefined)?.code;
      if (errno === "EACCES" || errno === "EPERM") {
        throw new SandboxRuntimeError(
          "SANDBOX_RUNTIME_UNAVAILABLE",
          503,
          `无法访问 Sandbox Runtime Worker 套接字路径（${this.socketPath}：${errno} 权限不足），请检查套接字父目录权限与通信组配置，或在管理端执行「修复 Runtime」。`,
        );
      }
      throw new SandboxRuntimeError(
        "SANDBOX_RUNTIME_UNAVAILABLE",
        503,
        `未检测到 Sandbox Runtime Worker 套接字（${this.socketPath}）。若需启用沙盒，请由管理员执行 scripts/sandbox/install-linux-runtime.sh 部署。`,
      );
    }
    if (st.isSymbolicLink() || !st.isSocket()) {
      throw new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox Worker Socket 节点不是有效的 Unix Domain Socket。");
    }
  }

  private async rpcCall<T>(
    method: SandboxWorkerMethod,
    params: Record<string, unknown>,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onStdoutChunk?: (chunk: Buffer) => void;
      onStderrChunk?: (chunk: Buffer) => void;
    } = {},
  ): Promise<{ result: T; workerMeta: SandboxWorkerResultFrame["workerMeta"] }> {
    if (options.signal?.aborted) {
      throw new SandboxRuntimeError("SANDBOX_EXEC_CANCELLED", 499, "请求在发送前已取消。");
    }
    await this.verifySocketEndpoint();
    const [authToken, installationId] = await Promise.all([
      this.loadAuthToken(),
      this.ensureInstallationId(),
    ]);

    const requestId = `req_${randomUUID().replace(/-/g, "")}`;
    const timeoutMs = options.timeoutMs ?? 20_000;

    return await new Promise<{ result: T; workerMeta: SandboxWorkerResultFrame["workerMeta"] }>((resolveRpc, rejectRpc) => {
      let settled = false;
      let socket: Socket | null = null;
      let buffer = "";

      const finish = (err: Error | null, val?: { result: T; workerMeta: SandboxWorkerResultFrame["workerMeta"] }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onCallerAbort);
        if (socket && !socket.destroyed) {
          socket.end();
          socket.destroy();
        }
        if (err) rejectRpc(err);
        else resolveRpc(val!);
      };

      const onCallerAbort = () => {
        if (socket && !socket.destroyed && socket.writable) {
          try {
            socket.write(
              encodeWorkerFrame({
                type: "cancel",
                protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
                authToken,
                targetRequestId: requestId,
              }),
            );
          } catch {
            // Socket teardown will also trigger cancellation on Worker.
          }
          // Give Worker up to 6s to reap in-sandbox processes and return structured cancelled result before tearing down socket!
          if (method === "execute") {
            return;
          }
        }
        finish(new SandboxRuntimeError("SANDBOX_EXEC_CANCELLED", 499, "沙盒运行时请求已取消。"));
      };

      const timer = setTimeout(() => {
        if (socket && !socket.destroyed && socket.writable) {
          try {
            socket.write(
              encodeWorkerFrame({
                type: "cancel",
                protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
                authToken,
                targetRequestId: requestId,
              }),
            );
          } catch {
            // Socket close also triggers Worker-side AbortController cancellation.
          }
        }
        finish(
          new SandboxRuntimeError(
            "SANDBOX_RUNTIME_UNAVAILABLE",
            504,
            `等待 Sandbox Worker 响应超时（method=${method}, timeoutMs=${timeoutMs}）。`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      options.signal?.addEventListener("abort", onCallerAbort, { once: true });

      try {
        socket = connect({ path: this.socketPath });
      } catch {
        finish(new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "无法连接 Sandbox Runtime Worker Unix Socket。"));
        return;
      }

      socket.setEncoding("utf8");

      socket.once("connect", () => {
        if (settled || !socket) return;
        try {
          socket.write(
            encodeWorkerFrame({
              type: "call",
              protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
              requestId,
              authToken,
              installationId,
              method,
              params,
            }),
          );
          if (options.signal?.aborted) {
            onCallerAbort();
          }
        } catch {
          finish(new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "向 Sandbox Worker 发送结构化请求失败。"));
        }
      });

      socket.on("data", (chunk: string) => {
        if (settled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer, "utf8") > MAX_WORKER_RESPONSE_FRAME_BYTES) {
          finish(new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 502, "Sandbox Worker 返回帧超出大小安全上限。"));
          return;
        }
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
          if (!line) continue;
          let parsed: SandboxWorkerOutgoingFrame;
          try {
            parsed = JSON.parse(line) as SandboxWorkerOutgoingFrame;
          } catch {
            finish(new SandboxRuntimeError("SANDBOX_COMMAND_FAILED", 502, "无法解析 Sandbox Worker 响应帧。"));
            return;
          }
          if (parsed.requestId !== requestId) continue;
          if (parsed.type === "chunk") {
            const bytes = Buffer.from(parsed.dataBase64, "base64");
            if (parsed.stream === "stdout") options.onStdoutChunk?.(bytes);
            else if (parsed.stream === "stderr") options.onStderrChunk?.(bytes);
            continue;
          }
          if (parsed.type === "result") {
            if (parsed.ok) {
              finish(null, { result: parsed.result as T, workerMeta: parsed.workerMeta });
            } else {
              finish(new SandboxRuntimeError(parsed.error.code, parsed.error.status, parsed.error.message));
            }
            return;
          }
        }
      });

      socket.once("error", (err: NodeJS.ErrnoException) => {
        const errnoNote = typeof err?.code === "string" && /^[A-Z0-9_]{1,24}$/.test(err.code) ? `（${err.code}）` : "";
        finish(
          new SandboxRuntimeError(
            "SANDBOX_RUNTIME_UNAVAILABLE",
            503,
            `连接 Sandbox Runtime Worker 失败${errnoNote}（服务未启动或套接字权限不足）。`,
          ),
        );
      });

      socket.once("close", () => {
        if (!settled) {
          finish(new SandboxRuntimeError("SANDBOX_RUNTIME_UNAVAILABLE", 503, "Sandbox Runtime Worker 连接在响应前已关闭。"));
        }
      });
    });
  }

  private async resolveCoreVerifiedMounts(
    starcoreId: string | null,
    explicitVerifiedMounts?: readonly VerifiedReadonlyMount[],
  ): Promise<{ mounts: VerifiedReadonlyMount[]; fingerprint: string }> {
    if (explicitVerifiedMounts !== undefined) {
      const sorted = [...explicitVerifiedMounts].sort((a, b) => a.directory.localeCompare(b.directory, "en"));
      return { mounts: sorted, fingerprint: computeVerifiedMountsFingerprint(sorted) };
    }
    if (!starcoreId) {
      return { mounts: [], fingerprint: computeVerifiedMountsFingerprint([]) };
    }
    if (!this.storageService) {
      throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 503, "Core 未绑定 StorageService，无法核验目录授权。");
    }
    const res = await this.storageService.verifySandboxMountSources(starcoreId);
    if (!res.ok) {
      throw new SandboxRuntimeError(
        res.errorCode ?? "SANDBOX_MOUNT_INVALID",
        403,
        res.errorMessage ?? "星核沙盒只读目录授权校验未通过。",
      );
    }
    return { mounts: res.mounts, fingerprint: res.fingerprint };
  }

  private async enrichInstanceMountAndQuarantine<T extends SandboxRuntimeInstance>(inst: T): Promise<T> {
    this.knownSandboxes.set(inst.id, { starcoreId: inst.starcoreId, displayName: inst.displayName });
    const qRec = await this.quarantineStore.get(inst.id);

    let mountStatus: SandboxMountStatus = inst.mountStatus;
    if (inst.starcoreId && this.storageService) {
      const check = await this.storageService.verifySandboxMountSources(inst.starcoreId);
      if (!check.ok) {
        mountStatus = {
          ...inst.mountStatus,
          currentFingerprint: null,
          reconfigurationRequired: true,
          reason: check.errorMessage ?? "Storage 目录授权已失效或挂起。",
        };
      } else if (check.fingerprint !== inst.mountStatus.appliedFingerprint) {
        mountStatus = {
          ...inst.mountStatus,
          currentFingerprint: check.fingerprint,
          reconfigurationRequired: true,
          reason: "管理员已变更或撤销 Storage 沙盒目录授权，需重新配置挂载后方可继续使用。",
        };
      } else {
        mountStatus = {
          ...inst.mountStatus,
          currentFingerprint: check.fingerprint,
          reconfigurationRequired: false,
        };
      }
    }

    if (qRec?.adminInterventionRequired) {
      return {
        ...inst,
        state: "error",
        mountStatus: {
          ...mountStatus,
          reconfigurationRequired: true,
          reason: qRec.reason,
        },
        adminInterventionRequired: true,
        adminInterventionReason: `${qRec.reason}（上次自动隔离失败：${qRec.lastError}）`,
      };
    }

    return {
      ...inst,
      mountStatus,
      adminInterventionRequired: false,
      adminInterventionReason: null,
    };
  }

  private async assertNotInAdminQuarantine(id: string): Promise<void> {
    const qRec = await this.quarantineStore.get(id);
    if (qRec?.adminInterventionRequired) {
      throw new SandboxRuntimeError(
        "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
        409,
        `沙盒 ${id} 因目录授权撤销后未能确认安全停止而处于强制隔离状态，需管理员处理（执行 reconfigureMounts 或 destroy）：${qRec.reason}`,
      );
    }
  }

  async probe(options: RuntimeProbeOptions = {}): Promise<RuntimeCapabilities> {
    const checkedAt = new Date().toISOString();
    if (process.platform !== "linux" && !(process.platform === "win32" && this.allowWindowsPipe)) {
      const caps = createInitialUnknownCapabilities(this.baseImage, "worker_bridge");
      caps.checkedAt = checkedAt;
      caps.probeMode = "lightweight";
      caps.status = "unavailable";
      caps.workerBridge.socketPath = this.socketPath;
      caps.workerBridge.coreSha = this.coreSha;
      caps.failureReasons.push({
        code: "UNSUPPORTED_PLATFORM",
        message: `当前运行平台为 ${process.platform}；Linux Sandbox Runtime Worker 仅在 Linux 宿主机上可用。`,
      });
      this.cachedCapabilities = caps;
      return structuredClone(caps);
    }

    try {
      const { envelope: verificationEnvelope, statSignature } = await this.prepareVerificationEnvelopeForRpc();
      const { result: workerCaps, workerMeta } = await this.rpcCall<RuntimeCapabilities>(
        "probe",
        { mode: "lightweight", verificationEnvelope },
        { timeoutMs: 18_000, ...(options.signal ? { signal: options.signal } : {}) },
      );

      const versionMatched =
        workerMeta.workerSha === "development" ||
        this.coreSha === "development" ||
        workerMeta.workerSha === this.coreSha;

      const merged: RuntimeCapabilities = {
        ...workerCaps,
        checkedAt,
        executionMode: "worker_bridge",
        workerBridge: {
          configured: true,
          connected: true,
          socketPath: this.socketPath,
          protocolVersion: workerMeta.protocolVersion,
          workerPid: workerMeta.workerPid,
          workerSha: workerMeta.workerSha,
          coreSha: this.coreSha,
          versionMatched,
          socketActivation: workerMeta.socketActivation,
        },
        warnings: [...workerCaps.warnings],
        failureReasons: [...workerCaps.failureReasons],
      };

      if (!versionMatched) {
        merged.warnings.push({
          code: "WORKER_VERSION_MISMATCH",
          message: `检测到 Stardust Core (${this.coreSha.slice(0, 7)}) 与 Sandbox Worker (${workerMeta.workerSha.slice(0, 7)}) 运行提交不一致（如刚完成软件更新）；建议管理员重启 stardust-sandbox-worker.service 以同步运行时版本。`,
        });
      }

      // Defense-in-depth Core cross-check: Core NEVER unilaterally upgrades a `degraded` Worker to `available`;
      // `available` requires BOTH Worker live runtime admission AND Core's trusted verification report evaluation.
      const installId = await this.readExistingInstallationId();
      const verificationEval = this.evaluateCapabilitiesAgainstEnvelope(merged, verificationEnvelope, installId);
      this.applyFailClosedVerificationDowngrade(merged, verificationEnvelope, verificationEval);
      this.lastProbedReportSignature = statSignature;

      this.cachedCapabilities = merged;
      // Opportunistically retry stopping any previously quarantined sandboxes when Worker comes back online!
      void this.retryQuarantinedStops().catch(() => {});
      return structuredClone(merged);
    } catch (error) {
      const caps = createInitialUnknownCapabilities(this.baseImage, "worker_bridge");
      caps.checkedAt = checkedAt;
      caps.probeMode = "lightweight";
      caps.status = "unavailable";
      caps.workerBridge = {
        configured: true,
        connected: false,
        socketPath: this.socketPath,
        protocolVersion: null,
        workerPid: null,
        workerSha: null,
        coreSha: this.coreSha,
        versionMatched: null,
        socketActivation: null,
      };
      caps.failureReasons.push({
        code: "WORKER_BRIDGE_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "无法通过受控 Unix Socket 连接独立 Sandbox Runtime Worker；普通对话与存储功能不受影响。",
      });
      caps.systemdCompatibility = {
        coreServiceDetected: process.env.STARDUST_MANAGED_ENDPOINT === "1",
        capabilityBoundingSetRestricted: true,
        cgroupDelegated: false,
        summary:
          "Stardust Core 保持 Delegate=no 与最小权限不变，沙盒执行委托给独立 stardust-sandbox-worker 服务；当前尚未连接到该 Worker。",
      };
      this.cachedCapabilities = caps;
      return structuredClone(caps);
    }
  }

  private async retryQuarantinedStops(): Promise<void> {
    const pending = await this.quarantineStore.listAll();
    for (const rec of pending) {
      if (!rec.adminInterventionRequired) continue;
      try {
        await this.rpcCall("stop", { id: rec.sandboxId, timeoutSeconds: 2 }, { timeoutMs: 15_000 });
        const { result: st } = await this.rpcCall<SandboxRuntimeState>(
          "inspect",
          { id: rec.sandboxId },
          { timeoutMs: 10_000 },
        );
        if (!st.running && !st.paused) {
          await this.quarantineStore.clear(rec.sandboxId);
          this.logs.write("INFO", "sandbox", "Worker 恢复连接后已完成挂起沙盒的安全停机收敛。", {
            code: "SANDBOX_QUARANTINE_CONVERGED",
            scope: rec.sandboxId,
          });
        }
      } catch {
        // Keep in quarantine until confirmed stopped or destroyed.
      }
    }
  }

  async create(request: SandboxCreateRequest): Promise<SandboxRuntimeInstance> {
    const id = validateSandboxId(request.id);
    const starcoreId =
      typeof request.starcoreId === "string" && request.starcoreId.trim() ? request.starcoreId.trim() : null;
    const [{ mounts }, { envelope: verificationEnvelope }] = await Promise.all([
      this.resolveCoreVerifiedMounts(starcoreId, request.explicitVerifiedMounts),
      this.prepareVerificationEnvelopeForRpc(),
    ]);

    const { result } = await this.rpcCall<SandboxRuntimeInstance>(
      "create",
      {
        id,
        ...(request.displayName !== undefined ? { displayName: request.displayName } : {}),
        ...(starcoreId ? { starcoreId } : {}),
        explicitVerifiedMounts: mounts,
        ...(request.resources ? { resources: request.resources } : {}),
        networkMode: "none",
        allowDegradedForAdminVerify: Boolean(request.allowDegradedForAdminVerify),
        verificationEnvelope,
      },
      { timeoutMs: WORKER_CREATE_RPC_TIMEOUT_MS, ...(request.signal ? { signal: request.signal } : {}) },
    );

    return await this.enrichInstanceMountAndQuarantine(result);
  }

  private async enforceFreshMountBeforeAction(id: string, signal?: AbortSignal): Promise<SandboxRuntimeState> {
    await this.assertNotInAdminQuarantine(id);
    const current = await this.inspect(id, { ...(signal ? { signal } : {}) });
    if (current.mountStatus.reconfigurationRequired) {
      const reason = current.mountStatus.reason ?? "Storage 目录挂载授权已变更或失效，必须重新配置挂载。";
      if (current.state === "running" || current.state === "frozen") {
        try {
          await this.rpcCall("stop", { id, timeoutSeconds: 2 }, { timeoutMs: 15_000 });
        } catch (err) {
          await this.quarantineStore.markAdminInterventionRequired({
            sandboxId: id,
            starcoreId: current.starcoreId,
            adminInterventionRequired: true,
            reason,
            failedAt: new Date().toISOString(),
            lastError: err instanceof Error ? err.message : "STOP_FAILED",
          });
          throw new SandboxRuntimeError(
            "SANDBOX_ADMIN_INTERVENTION_REQUIRED",
            409,
            `目录授权已失效且停止旧挂载容器失败，沙盒已锁定等待管理员处理：${reason}`,
          );
        }
      }
      throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, reason);
    }
    return current;
  }

  async start(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const [current, { envelope: verificationEnvelope }] = await Promise.all([
      this.enforceFreshMountBeforeAction(validId, options.signal),
      this.prepareVerificationEnvelopeForRpc(),
    ]);
    await this.rpcCall(
      "start",
      {
        id: validId,
        expectedMountFingerprint: current.mountStatus.appliedFingerprint,
        allowDegradedForAdminVerify: Boolean(options.allowDegradedForAdminVerify),
        verificationEnvelope,
      },
      { timeoutMs: 30_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
  }

  async freeze(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.rpcCall("freeze", { id: validId }, { timeoutMs: 20_000, ...(options.signal ? { signal: options.signal } : {}) });
  }

  async resume(id: string, options: { signal?: AbortSignal; allowDegradedForAdminVerify?: boolean } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    const [current, { envelope: verificationEnvelope }] = await Promise.all([
      this.enforceFreshMountBeforeAction(validId, options.signal),
      this.prepareVerificationEnvelopeForRpc(),
    ]);
    await this.rpcCall(
      "resume",
      {
        id: validId,
        expectedMountFingerprint: current.mountStatus.appliedFingerprint,
        allowDegradedForAdminVerify: Boolean(options.allowDegradedForAdminVerify),
        verificationEnvelope,
      },
      { timeoutMs: 25_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
  }

  async stop(id: string, options: { signal?: AbortSignal; timeoutSeconds?: number } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.rpcCall(
      "stop",
      {
        id: validId,
        ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
      },
      { timeoutMs: 75_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
    await this.quarantineStore.clear(validId);
  }

  async inspect(id: string, options: { signal?: AbortSignal; includeDiskUsage?: boolean } = {}): Promise<SandboxRuntimeState> {
    const validId = validateSandboxId(id);
    const { result } = await this.rpcCall<SandboxRuntimeState>(
      "inspect",
      {
        id: validId,
        includeDiskUsage: Boolean(options.includeDiskUsage),
      },
      { timeoutMs: 25_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
    return await this.enrichInstanceMountAndQuarantine(result);
  }

  async execute(id: string, request: SandboxExecuteRequest): Promise<SandboxExecuteResult> {
    const validId = validateSandboxId(id);
    const [current, { envelope: verificationEnvelope }] = await Promise.all([
      this.enforceFreshMountBeforeAction(validId, request.signal),
      this.prepareVerificationEnvelopeForRpc(),
    ]);

    const execTimeout =
      request.timeoutMs !== undefined
        ? Math.min(Math.max(100, Math.trunc(request.timeoutMs)), MAX_EXEC_TIMEOUT_MS)
        : DEFAULT_EXEC_TIMEOUT_MS;

    const stdinBase64 =
      request.stdin !== undefined
        ? Buffer.isBuffer(request.stdin)
          ? request.stdin.toString("base64")
          : typeof request.stdin === "string"
            ? Buffer.from(request.stdin, "utf8").toString("base64")
            : Buffer.from(request.stdin).toString("base64")
        : undefined;

    const streamChunks = Boolean(request.onStdoutChunk || request.onStderrChunk);
    const { result } = await this.rpcCall<SandboxExecuteResult>(
      "execute",
      {
        id: validId,
        expectedMountFingerprint: current.mountStatus.appliedFingerprint,
        ...(request.argv ? { argv: [...request.argv] } : {}),
        ...(request.shellCommand !== undefined ? { shellCommand: request.shellCommand } : {}),
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(stdinBase64 !== undefined ? { stdinBase64 } : {}),
        ...(request.env ? { env: request.env } : {}),
        timeoutMs: execTimeout,
        ...(request.maxOutputBytes !== undefined ? { maxOutputBytes: request.maxOutputBytes } : {}),
        streamChunks,
        allowDegradedForAdminVerify: Boolean(request.allowDegradedForAdminVerify),
        verificationEnvelope,
      },
      {
        timeoutMs: execTimeout + 20_000,
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
        ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
      },
    );
    return result;
  }

  async reconfigureMounts(
    id: string,
    options: {
      explicitVerifiedMounts?: readonly VerifiedReadonlyMount[];
      allowDegradedForAdminVerify?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SandboxRuntimeInstance> {
    const validId = validateSandboxId(id);
    const current = await this.rpcCall<SandboxRuntimeState>("inspect", { id: validId }, { timeoutMs: 20_000 });
    const [{ mounts }, { envelope: verificationEnvelope }] = await Promise.all([
      this.resolveCoreVerifiedMounts(
        current.result.starcoreId,
        options.explicitVerifiedMounts,
      ),
      this.prepareVerificationEnvelopeForRpc(),
    ]);

    const { result } = await this.rpcCall<SandboxRuntimeInstance>(
      "reconfigureMounts",
      {
        id: validId,
        explicitVerifiedMounts: mounts,
        allowDegradedForAdminVerify: Boolean(options.allowDegradedForAdminVerify),
        verificationEnvelope,
      },
      { timeoutMs: WORKER_RECONFIGURE_MOUNTS_RPC_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
    );
    await this.quarantineStore.clear(validId);
    return await this.enrichInstanceMountAndQuarantine(result);
  }

  async convergeRevokedMounts(
    options: { starcoreId?: string; reason?: string; signal?: AbortSignal } = {},
  ): Promise<SandboxRevocationConvergenceReport> {
    const items: SandboxRevocationConvergenceItem[] = [];
    let liveList: SandboxRuntimeInstance[] = [];
    let workerReachable = true;

    try {
      const { result } = await this.rpcCall<SandboxRuntimeInstance[]>(
        "list",
        {},
        { timeoutMs: 15_000, ...(options.signal ? { signal: options.signal } : {}) },
      );
      liveList = result;
    } catch (err) {
      workerReachable = false;
      const errMsg = err instanceof Error ? err.message : "WORKER_UNREACHABLE";
      // Worker is unreachable while grants changed -> mark any known Starcore sandboxes as requiring admin verification/quarantine!
      for (const [sbxId, meta] of this.knownSandboxes.entries()) {
        if (!meta.starcoreId) continue;
        if (options.starcoreId && meta.starcoreId !== options.starcoreId) continue;
        await this.quarantineStore.markAdminInterventionRequired({
          sandboxId: sbxId,
          starcoreId: meta.starcoreId,
          adminInterventionRequired: true,
          reason: options.reason ?? "目录授权已变更或撤销，但当前无法连接 Sandbox Worker 确认容器已停止。",
          failedAt: new Date().toISOString(),
          lastError: errMsg,
        });
        items.push({
          sandboxId: sbxId,
          starcoreId: meta.starcoreId,
          previousState: "unknown",
          action: "failed_admin_required",
          converged: false,
          error: errMsg,
        });
      }
      if (items.length > 0) {
        this.logs.write(
          "ERROR",
          "sandbox",
          "Storage 目录授权撤销期间无法连接 Sandbox Worker，已将关联沙盒锁定为需要管理员处理状态。",
          { code: "SANDBOX_REVOCATION_CONVERGENCE_FAILED", inputCount: items.length },
        );
      }
      return {
        checkedCount: items.length,
        isolatedCount: 0,
        failedCount: items.length,
        items,
      };
    }

    if (!workerReachable) {
      return { checkedCount: 0, isolatedCount: 0, failedCount: 0, items: [] };
    }

    // Also stop any running/frozen containers from a displaced installationId (e.g. after backup restore!)
    if (!this.skipDisplacedInstallationSweep) {
      const currentInstallationId = await this.ensureInstallationId();
      await this.rpcCall(
        "stopAllActive",
        {
          reason: options.reason ?? "收敛非当前实例归属的运行容器",
          onlyMismatchedInstallationId: currentInstallationId,
        },
        { timeoutMs: 25_000, ...(options.signal ? { signal: options.signal } : {}) },
      ).catch(() => {});
    }

    let isolatedCount = 0;
    let failedCount = 0;

    for (const rawInst of liveList) {
      const inst = await this.enrichInstanceMountAndQuarantine(rawInst);
      if (!inst.starcoreId) continue;
      if (options.starcoreId && inst.starcoreId !== options.starcoreId) continue;
      if (!inst.mountStatus.reconfigurationRequired) continue;

      if (inst.state !== "running" && inst.state !== "frozen") {
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "already_stopped",
          converged: true,
        });
        continue;
      }

      try {
        await this.rpcCall("stop", { id: inst.id, timeoutSeconds: 2 }, { timeoutMs: 15_000 });
        const { result: afterStop } = await this.rpcCall<SandboxRuntimeState>(
          "inspect",
          { id: inst.id },
          { timeoutMs: 10_000 },
        );
        if (afterStop.running || afterStop.paused) {
          throw new Error("CONTAINER_STILL_RUNNING_AFTER_STOP");
        }
        await this.quarantineStore.clear(inst.id);
        isolatedCount++;
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "stopped_isolated",
          converged: true,
        });
        this.logs.write("WARN", "sandbox", "因 Storage 目录授权变更或撤销，已立即自动停止运行/冻结中的关联沙盒。", {
          code: "SANDBOX_REVOKED_MOUNT_STOPPED",
          scope: inst.id,
          channel: inst.starcoreId,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "STOP_FAILED";
        failedCount++;
        await this.quarantineStore.markAdminInterventionRequired({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          adminInterventionRequired: true,
          reason: options.reason ?? inst.mountStatus.reason ?? "目录授权已撤销",
          failedAt: new Date().toISOString(),
          lastError: errMsg,
        });
        items.push({
          sandboxId: inst.id,
          starcoreId: inst.starcoreId,
          previousState: inst.state,
          action: "failed_admin_required",
          converged: false,
          error: errMsg,
        });
        this.logs.write("ERROR", "sandbox", "撤销目录授权后自动停止沙盒失败，已锁定该沙盒并标记需要管理员介入。", {
          code: "SANDBOX_REVOCATION_CONVERGENCE_FAILED",
          scope: inst.id,
        });
      }
    }

    return {
      checkedCount: items.length,
      isolatedCount,
      failedCount,
      items,
    };
  }

  async stopAllActiveSandboxes(
    options: { reason?: string; onlyMismatchedInstallationId?: string; signal?: AbortSignal } = {},
  ): Promise<{ stoppedCount: number; failedCount: number }> {
    try {
      const { result } = await this.rpcCall<{ stoppedCount: number; failedCount: number }>(
        "stopAllActive",
        {
          ...(options.reason ? { reason: options.reason } : {}),
          ...(options.onlyMismatchedInstallationId
            ? { onlyMismatchedInstallationId: options.onlyMismatchedInstallationId }
            : {}),
        },
        { timeoutMs: 30_000, ...(options.signal ? { signal: options.signal } : {}) },
      );
      return result;
    } catch {
      return { stoppedCount: 0, failedCount: 0 };
    }
  }

  async list(options: { signal?: AbortSignal } = {}): Promise<SandboxRuntimeInstance[]> {
    try {
      if (this.cachedCapabilities.probeMode === "unprobed") {
        const probed = await this.probe({
          mode: "lightweight",
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!probed.workerBridge.connected) {
          return [];
        }
      }
      const { result } = await this.rpcCall<SandboxRuntimeInstance[]>(
        "list",
        {},
        { timeoutMs: 15_000, ...(options.signal ? { signal: options.signal } : {}) },
      );
      const enriched: SandboxRuntimeInstance[] = [];
      for (const item of result) {
        enriched.push(await this.enrichInstanceMountAndQuarantine(item));
      }
      return enriched;
    } catch {
      return [];
    }
  }

  async destroy(id: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const validId = validateSandboxId(id);
    await this.rpcCall("destroy", { id: validId }, { timeoutMs: 30_000, ...(options.signal ? { signal: options.signal } : {}) });
    this.knownSandboxes.delete(validId);
    await this.quarantineStore.clear(validId);
  }
}
