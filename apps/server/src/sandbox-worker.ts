import { createServer, type Server, type Socket } from "node:net";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LogService } from "./logger.js";
import { PodmanRuntime, type PodmanRuntimeOptions } from "./podman-runtime.js";
import { prepareWorkerContainerCgroups, workerContainerCgroupParent } from "./sandbox-worker-cgroup.js";
import {
  DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
  DEFAULT_SANDBOX_WORKER_TOKEN_PATH,
  evaluateSandboxPackageBoundary,
  SANDBOX_WORKER_PROTOCOL_VERSION,
  SandboxRuntimeError,
  validateSandboxId,
  type RuntimeProbeOptions,
  type SandboxPackageBoundaryRequest,
  type SandboxResourceLimits,
  type VerifiedReadonlyMount,
} from "./sandbox-runtime.js";
import {
  DEFAULT_WORKER_MAX_CONCURRENT_EXECS,
  DEFAULT_WORKER_MAX_CONCURRENT_REQUESTS,
  encodeWorkerFrame,
  MAX_WORKER_REQUEST_FRAME_BYTES,
  parseAndValidateIncomingFrame,
  parseAndValidateVerificationEnvelope,
  readReleaseShaMarker,
  verifyWorkerSharedToken,
  type SandboxWorkerCallFrame,
  type SandboxWorkerOutgoingFrame,
} from "./sandbox-worker-protocol.js";
import { classifyFsStats, isInternalUploadTempName, validateStorageEntryName } from "./storage-security.js";

const SD_LISTEN_FDS_START = 3;

export interface SandboxWorkerServerOptions {
  socketPath?: string;
  /** Shared secret token (or loaded from tokenFilePath). */
  authToken: string;
  /** Isolated Worker runtime directory (e.g. /var/lib/stardust-sandbox), NEVER inside STARDUST_STORAGE_ROOT. */
  sandboxRuntimeRoot: string;
  /** Optional override for Worker's local state directory (used by isolated self-check so production worker-state is never touched). */
  workerStateDir?: string;
  /** Optional allowed parent directory for read-only Storage mounts (e.g. /opt/stardust/shared/storage). */
  allowedMountParent?: string;
  /** Core durable root path ONLY for verifying graphroot/mount non-overlap (Worker NEVER reads files inside it!). */
  forbiddenCoreRoot?: string;
  maxConcurrentRequests?: number;
  maxConcurrentExecs?: number;
  /** Optional idle auto-exit in ms when started via systemd socket activation. */
  idleExitMs?: number;
  useSystemdSocketActivation?: boolean;
  /** Test-only flag permitting Windows named pipe (`\\.\pipe\...`) on win32 test hosts. */
  allowWindowsNamedPipeForTest?: boolean;
  /** Optional explicit release SHA marker (defaults to reading version.json). */
  workerSha?: string;
  podmanOptions?: Omit<PodmanRuntimeOptions, "durableRuntimeRoot" | "sandboxRuntimeRoot" | "storageService">;
  logs?: LogService;
  onIdleExit?: () => void;
}

function isSubPathStrict(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function verifyWorkerMountTree(allowedParentReal: string | null, mount: VerifiedReadonlyMount): Promise<VerifiedReadonlyMount> {
  const dirName = validateStorageEntryName(mount.directory);
  if (
    mount.mode !== "ro" ||
    mount.mountPath !== `/mnt/${dirName}` ||
    typeof mount.directoryId !== "string" ||
    !mount.directoryId ||
    typeof mount.sourceRealPath !== "string" ||
    !isAbsolute(mount.sourceRealPath) ||
    mount.sourceRealPath.includes(",") ||
    mount.sourceRealPath.includes("\n") ||
    mount.sourceRealPath.includes("\r")
  ) {
    throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 422, `挂载项 ${dirName} 参数不满足只读安全约束。`);
  }

  let st;
  let realSource: string;
  try {
    st = await lstat(mount.sourceRealPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SandboxRuntimeError("SANDBOX_MOUNT_INVALID", 422, `挂载源 ${dirName} 不是真实目录。`);
    }
    realSource = await realpath(mount.sourceRealPath);
  } catch (err) {
    if (err instanceof SandboxRuntimeError) throw err;
    throw new SandboxRuntimeError(
      "SANDBOX_MOUNT_INVALID",
      403,
      `沙盒运行账户（stardust-sandbox）无法读取挂载目录 ${dirName}，请检查目录授权与只读 ACL。`,
    );
  }

  if (allowedParentReal && !isSubPathStrict(allowedParentReal, realSource)) {
    throw new SandboxRuntimeError(
      "SANDBOX_MOUNT_INVALID",
      403,
      `挂载目录 ${dirName} 不在受控的 Storage 资源根目录范围内，Worker 已拒绝挂载。`,
    );
  }

  if (mount.ino !== 0 && st.ino !== 0 && (st.ino !== mount.ino || st.dev !== mount.dev)) {
    throw new SandboxRuntimeError(
      "SANDBOX_MOUNT_INVALID",
      409,
      `挂载目录 ${dirName} 底层节点标识（dev/ino）与 Core 授权快照不一致，拒绝挂载。`,
    );
  }

  // Worker-side defense-in-depth subtree check: reject symlinks, hardlinks, special files, and temp files
  const queue: { path: string; depth: number }[] = [{ path: realSource, depth: 1 }];
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth > 32) {
      throw new SandboxRuntimeError("SANDBOX_MOUNT_UNSAFE_CONTENT", 422, `挂载目录 ${dirName} 嵌套超过 32 层上限。`);
    }
    let names: string[];
    try {
      names = await readdir(cur.path);
    } catch {
      throw new SandboxRuntimeError(
        "SANDBOX_MOUNT_INVALID",
        403,
        `沙盒运行账户无法遍历授权子目录（${dirName}），请确认只读 ACL 已完整同步。`,
      );
    }
    for (const name of names) {
      visited++;
      if (visited > 200_000) {
        throw new SandboxRuntimeError("SANDBOX_MOUNT_UNSAFE_CONTENT", 422, `挂载目录 ${dirName} 条目数超出上限。`);
      }
      if (isInternalUploadTempName(name)) {
        throw new SandboxRuntimeError("SANDBOX_MOUNT_UNSAFE_CONTENT", 422, `挂载目录 ${dirName} 存在未清理的上传临时文件。`);
      }
      const full = join(cur.path, name);
      const childStat = await lstat(full);
      const cls = classifyFsStats(childStat);
      if (cls.kind === "unsafe") {
        throw new SandboxRuntimeError(
          "SANDBOX_MOUNT_UNSAFE_CONTENT",
          422,
          `挂载目录 ${dirName} 内包含不安全节点（${cls.reason}），拒绝挂载。`,
        );
      }
      if (cls.kind === "directory") {
        const realChild = await realpath(full);
        if (!isSubPathStrict(realSource, realChild)) {
          throw new SandboxRuntimeError("SANDBOX_MOUNT_UNSAFE_CONTENT", 422, `挂载目录 ${dirName} 子目录越出边界。`);
        }
        queue.push({ path: realChild, depth: cur.depth + 1 });
      }
    }
  }

  return {
    directory: dirName,
    directoryId: mount.directoryId,
    sourceRealPath: realSource,
    mountPath: `/mnt/${dirName}`,
    mode: "ro",
    dev: st.dev,
    ino: st.ino,
  };
}

function parseExplicitMountsParam(raw: unknown): VerifiedReadonlyMount[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "挂载目录列表格式无效或数量超出上限。");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new SandboxRuntimeError("SANDBOX_INVALID_INPUT", 400, "挂载项格式无效。");
    }
    const m = item as Record<string, unknown>;
    return {
      directory: String(m.directory ?? ""),
      directoryId: String(m.directoryId ?? ""),
      sourceRealPath: String(m.sourceRealPath ?? ""),
      mountPath: String(m.mountPath ?? ""),
      mode: "ro" as const,
      dev: typeof m.dev === "number" && Number.isFinite(m.dev) ? m.dev : 0,
      ino: typeof m.ino === "number" && Number.isFinite(m.ino) ? m.ino : 0,
    };
  });
}

export class SandboxWorkerServer {
  private readonly socketPath: string | null;
  private readonly authToken: string;
  private readonly sandboxRuntimeRoot: string;
  private readonly workerStateDir: string;
  private readonly allowedMountParent: string | null;
  private readonly forbiddenCoreRoot: string;
  private readonly maxConcurrentRequests: number;
  private readonly maxConcurrentExecs: number;
  private readonly idleExitMs: number;
  private readonly socketActivation: boolean;
  private readonly allowWindowsPipe: boolean;
  private readonly logs: LogService;
  private readonly workerSha: string;
  private readonly runtime: PodmanRuntime;

  private server: Server | null = null;
  private activeSockets = new Set<Socket>();
  private activeRequests = new Map<string, { controller: AbortController; isExec: boolean }>();
  private activeExecCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private readonly onIdleExit: (() => void) | undefined;

  constructor(options: SandboxWorkerServerOptions) {
    if (!options.authToken || options.authToken.length < 16) {
      throw new Error("WORKER_AUTH_TOKEN_REQUIRED");
    }
    this.authToken = options.authToken;
    this.sandboxRuntimeRoot = resolve(options.sandboxRuntimeRoot);
    this.workerStateDir = options.workerStateDir
      ? resolve(options.workerStateDir)
      : options.podmanOptions?.dataRoot
        ? resolve(options.podmanOptions.dataRoot)
        : join(this.sandboxRuntimeRoot, "worker-state");
    this.allowedMountParent = options.allowedMountParent ? resolve(options.allowedMountParent) : null;
    this.forbiddenCoreRoot = options.forbiddenCoreRoot
      ? resolve(options.forbiddenCoreRoot)
      : this.allowedMountParent
        ? dirname(this.allowedMountParent)
        : join(this.sandboxRuntimeRoot, "..", "__core_isolated__");
    this.socketPath = options.socketPath ?? null;
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? DEFAULT_WORKER_MAX_CONCURRENT_REQUESTS;
    this.maxConcurrentExecs = options.maxConcurrentExecs ?? DEFAULT_WORKER_MAX_CONCURRENT_EXECS;
    this.idleExitMs = options.idleExitMs ?? 0;
    this.socketActivation = Boolean(options.useSystemdSocketActivation);
    this.allowWindowsPipe = Boolean(options.allowWindowsNamedPipeForTest);
    this.logs = options.logs ?? new LogService(200);
    this.workerSha = options.workerSha ?? readReleaseShaMarker();
    this.onIdleExit = options.onIdleExit;

    if (!this.socketActivation && this.socketPath !== null) {
      this.validateListenEndpoint(this.socketPath);
    }

    // Worker's PodmanRuntime stores its own worker-local metadata inside workerStateDir (default sandboxRuntimeRoot/worker-state),
    // NEVER touching STARDUST_STORAGE_ROOT or Core's SQLite/config/.env!
    this.runtime = new PodmanRuntime({
      ...(options.podmanOptions ?? {}),
      durableRuntimeRoot: this.forbiddenCoreRoot,
      dataRoot: this.workerStateDir,
      sandboxRuntimeRoot: this.sandboxRuntimeRoot,
      workerDelegatedAuthMode: true,
      logs: this.logs,
    });
  }

  get underlyingRuntime(): PodmanRuntime {
    return this.runtime;
  }

  private refreshIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleExitMs <= 0 || this.closing) {
      return;
    }
    if (this.activeRequests.size === 0 && this.activeSockets.size === 0) {
      this.idleTimer = setTimeout(() => {
        if (this.activeRequests.size === 0 && this.activeSockets.size === 0 && !this.closing) {
          void this.runtime
            .hasActiveManagedContainers()
            .then((hasActive) => {
              if (hasActive) {
                this.refreshIdleTimer();
              } else if (this.activeRequests.size === 0 && this.activeSockets.size === 0 && !this.closing) {
                this.onIdleExit?.();
              }
            })
            .catch(() => {
              this.onIdleExit?.();
            });
        }
      }, this.idleExitMs);
      this.idleTimer.unref?.();
    }
  }

  private validateListenEndpoint(targetPath: string): void {
    if (process.platform === "win32" && this.allowWindowsPipe && targetPath.startsWith("\\\\.\\pipe\\")) {
      return;
    }
    if (targetPath.startsWith("\\\\.\\pipe\\")) {
      throw new Error("INVALID_UNIX_SOCKET_PATH");
    }
    const trimmed = targetPath.trim();
    if (!trimmed || targetPath.includes("\x00")) {
      throw new Error("INVALID_UNIX_SOCKET_PATH");
    }
    const isWindowsDrivePath = process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(targetPath);
    const hasForbiddenColon = isWindowsDrivePath ? targetPath.slice(2).includes(":") : targetPath.includes(":");
    if (
      /^\d+$/.test(trimmed) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed) ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
      hasForbiddenColon
    ) {
      throw new Error("TCP_LISTEN_FORBIDDEN");
    }
    if (!isAbsolute(targetPath) || Buffer.byteLength(targetPath, "utf8") > 104) {
      throw new Error("INVALID_UNIX_SOCKET_PATH");
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(this.workerStateDir, { recursive: true, mode: 0o700 });

    const srv = createServer({ allowHalfOpen: false }, (socket) => this.handleConnection(socket));
    this.server = srv;

    if (this.socketActivation) {
      const listenPid = Number(process.env.LISTEN_PID ?? "0");
      const listenFds = Number(process.env.LISTEN_FDS ?? "0");
      if (listenPid !== process.pid || listenFds < 1) {
        throw new Error("SYSTEMD_SOCKET_ACTIVATION_FD_MISSING");
      }
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once("error", rejectListen);
        srv.listen({ fd: SD_LISTEN_FDS_START }, () => {
          srv.off("error", rejectListen);
          resolveListen();
        });
      });
      this.refreshIdleTimer();
      return;
    }

    if (!this.socketPath) {
      throw new Error("UNIX_SOCKET_PATH_REQUIRED");
    }
    this.validateListenEndpoint(this.socketPath);

    const isWindowsPipe = process.platform === "win32" && this.socketPath.startsWith("\\\\.\\pipe\\");
    if (!isWindowsPipe) {
      const parentDir = dirname(this.socketPath);
      await mkdir(parentDir, { recursive: true, mode: 0o750 });
      const parentStat = await lstat(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || (parentStat.mode & 0o002) !== 0) {
        throw new Error("UNSAFE_UNIX_SOCKET_DIRECTORY");
      }
      try {
        const existing = await lstat(this.socketPath);
        if (!existing.isSocket()) {
          throw new Error("SOCKET_PATH_OCCUPIED_BY_NON_SOCKET");
        }
        await unlink(this.socketPath);
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
        if (code !== "ENOENT") throw err;
      }
    }

    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once("error", rejectListen);
      srv.listen(this.socketPath!, () => {
        srv.off("error", rejectListen);
        resolveListen();
      });
    });

    if (!isWindowsPipe) {
      await chmod(this.socketPath, 0o660);
    }
    this.refreshIdleTimer();
  }

  async stop(options: { stopManagedContainers?: boolean } = {}): Promise<void> {
    this.closing = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const entry of this.activeRequests.values()) {
      entry.controller.abort();
    }
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((r) => srv.close(() => r()));
    }

    if (options.stopManagedContainers) {
      await this.runtime
        .stopAllActiveSandboxes({ reason: "Sandbox Worker 服务停机或生命周期操作收敛。" })
        .catch(() => {});
    }

    if (
      this.socketPath &&
      !this.socketActivation &&
      !(process.platform === "win32" && this.socketPath.startsWith("\\\\.\\pipe\\"))
    ) {
      try {
        const st = await lstat(this.socketPath);
        if (st.isSocket()) {
          await unlink(this.socketPath);
        }
      } catch {
        // Ignore if already removed.
      }
    }
  }

  private workerMeta() {
    return {
      protocolVersion: SANDBOX_WORKER_PROTOCOL_VERSION,
      workerPid: process.pid,
      workerSha: this.workerSha,
      socketActivation: this.socketActivation,
    };
  }

  private writeFrameSafe(socket: Socket, frame: SandboxWorkerOutgoingFrame): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(encodeWorkerFrame(frame));
    } catch {
      socket.destroy();
    }
  }

  private handleConnection(socket: Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    this.activeSockets.add(socket);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const socketRequestIds = new Set<string>();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(MAX_EXEC_SOCKET_IDLE_MS, () => {
      if (socketRequestIds.size === 0) {
        socket.destroy();
      }
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_WORKER_REQUEST_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
        if (!line) continue;
        void this.dispatchLine(socket, line, socketRequestIds);
      }
    });

    const cleanupSocket = () => {
      this.activeSockets.delete(socket);
      for (const reqId of socketRequestIds) {
        const active = this.activeRequests.get(reqId);
        if (active) {
          active.controller.abort();
        }
      }
      socketRequestIds.clear();
      this.refreshIdleTimer();
    };

    socket.on("close", cleanupSocket);
    socket.on("error", cleanupSocket);
  }

  private async dispatchLine(socket: Socket, line: string, socketRequestIds: Set<string>): Promise<void> {
    let frame;
    try {
      frame = parseAndValidateIncomingFrame(line);
    } catch {
      socket.destroy();
      return;
    }

    if (!verifyWorkerSharedToken(this.authToken, frame.authToken)) {
      this.logs.write("WARN", "sandbox-worker", "拒绝未通过 IPC 令牌验证的本地连接请求。", {
        code: "WORKER_AUTH_REJECTED",
      });
      socket.destroy();
      return;
    }

    if (frame.protocolVersion !== SANDBOX_WORKER_PROTOCOL_VERSION) {
      if (frame.type === "call") {
        this.writeFrameSafe(socket, {
          type: "result",
          requestId: frame.requestId,
          ok: false,
          workerMeta: this.workerMeta(),
          error: {
            code: "SANDBOX_RUNTIME_UNAVAILABLE",
            status: 503,
            message: `Sandbox Worker 协议版本不匹配（Worker=${SANDBOX_WORKER_PROTOCOL_VERSION}, Client=${frame.protocolVersion}），请重启 stardust-sandbox-worker 服务。`,
          },
        });
      }
      return;
    }

    if (frame.type === "cancel") {
      const target = this.activeRequests.get(frame.targetRequestId);
      if (target) {
        target.controller.abort();
      }
      return;
    }

    await this.handleCall(socket, frame, socketRequestIds);
  }

  private async verifyMountsOnWorker(rawMounts: unknown): Promise<VerifiedReadonlyMount[]> {
    const parsed = parseExplicitMountsParam(rawMounts);
    if (parsed.length === 0) return [];

    let allowedParentReal: string | null = null;
    if (this.allowedMountParent) {
      try {
        const st = await lstat(this.allowedMountParent);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error("INVALID_ALLOWED_MOUNT_PARENT");
        }
        allowedParentReal = await realpath(this.allowedMountParent);
      } catch {
        throw new SandboxRuntimeError(
          "SANDBOX_MOUNT_INVALID",
          403,
          "Worker 无法访问受控 Storage 根目录（请检查目录遍历权限与挂载路径配置）。",
        );
      }
    }

    const verified: VerifiedReadonlyMount[] = [];
    for (const m of parsed) {
      verified.push(await verifyWorkerMountTree(allowedParentReal, m));
    }
    return verified;
  }

  private async handleCall(
    socket: Socket,
    frame: SandboxWorkerCallFrame,
    socketRequestIds: Set<string>,
  ): Promise<void> {
    const isExec = frame.method === "execute";
    if (this.activeRequests.size >= this.maxConcurrentRequests || (isExec && this.activeExecCount >= this.maxConcurrentExecs)) {
      this.writeFrameSafe(socket, {
        type: "result",
        requestId: frame.requestId,
        ok: false,
        workerMeta: this.workerMeta(),
        error: {
          code: "SANDBOX_RUNTIME_UNAVAILABLE",
          status: 503,
          message: "Sandbox Runtime Worker 当前并发请求已达安全上限，请稍后重试。",
        },
      });
      return;
    }

    const controller = new AbortController();
    this.activeRequests.set(frame.requestId, { controller, isExec });
    socketRequestIds.add(frame.requestId);
    if (isExec) this.activeExecCount++;

    try {
      // Bind Core's authoritative installationId so Worker operates strictly on this Core installation's containers
      this.runtime.bindExpectedInstallationId(frame.installationId);

      const p = frame.params;
      if (
        frame.method === "probe" ||
        frame.method === "create" ||
        frame.method === "start" ||
        frame.method === "resume" ||
        frame.method === "execute" ||
        frame.method === "reconfigureMounts"
      ) {
        const envelope = parseAndValidateVerificationEnvelope(p.verificationEnvelope);
        this.runtime.bindAttestedVerificationEnvelope(envelope);
      }

      let result: unknown;

      switch (frame.method) {
        case "ping": {
          result = {
            alive: true,
            ...this.workerMeta(),
            uid: typeof process.getuid === "function" ? process.getuid() : null,
            gid: typeof process.getgid === "function" ? process.getgid() : null,
          };
          break;
        }
        case "probe": {
          const opts: RuntimeProbeOptions = {
            ...(p.mode === "lightweight" ? { mode: "lightweight" as const } : {}),
            signal: controller.signal,
          };
          result = await this.runtime.probe(opts);
          break;
        }
        case "create": {
          const id = validateSandboxId(p.id);
          const verifiedMounts = await this.verifyMountsOnWorker(p.explicitVerifiedMounts);
          result = await this.runtime.create({
            id,
            ...(typeof p.displayName === "string" ? { displayName: p.displayName } : {}),
            ...(typeof p.starcoreId === "string" ? { starcoreId: p.starcoreId } : {}),
            explicitVerifiedMounts: verifiedMounts,
            ...(p.resources && typeof p.resources === "object"
              ? { resources: p.resources as Partial<SandboxResourceLimits> }
              : {}),
            networkMode: "none",
            allowDegradedForAdminVerify: Boolean(p.allowDegradedForAdminVerify),
            signal: controller.signal,
          });
          break;
        }
        case "start": {
          const id = validateSandboxId(p.id);
          if (typeof p.expectedMountFingerprint === "string") {
            const snap = await this.runtime.inspect(id, { signal: controller.signal });
            if (snap.mountStatus.appliedFingerprint !== p.expectedMountFingerprint) {
              throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, "容器挂载指纹与 Core 当前授权不一致，需重新配置挂载。");
            }
          }
          await this.runtime.start(id, {
            allowDegradedForAdminVerify: Boolean(p.allowDegradedForAdminVerify),
            signal: controller.signal,
          });
          result = { ok: true };
          break;
        }
        case "freeze": {
          const id = validateSandboxId(p.id);
          await this.runtime.freeze(id, { signal: controller.signal });
          result = { ok: true };
          break;
        }
        case "resume": {
          const id = validateSandboxId(p.id);
          if (typeof p.expectedMountFingerprint === "string") {
            const snap = await this.runtime.inspect(id, { signal: controller.signal });
            if (snap.mountStatus.appliedFingerprint !== p.expectedMountFingerprint) {
              throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, "容器挂载指纹与 Core 当前授权不一致，需重新配置挂载。");
            }
          }
          await this.runtime.resume(id, {
            allowDegradedForAdminVerify: Boolean(p.allowDegradedForAdminVerify),
            signal: controller.signal,
          });
          result = { ok: true };
          break;
        }
        case "stop": {
          const id = validateSandboxId(p.id);
          await this.runtime.stop(id, {
            ...(typeof p.timeoutSeconds === "number" ? { timeoutSeconds: p.timeoutSeconds } : {}),
            signal: controller.signal,
          });
          result = { ok: true };
          break;
        }
        case "inspect": {
          const id = validateSandboxId(p.id);
          result = await this.runtime.inspect(id, {
            includeDiskUsage: Boolean(p.includeDiskUsage),
            signal: controller.signal,
          });
          break;
        }
        case "execute": {
          const id = validateSandboxId(p.id);
          if (typeof p.expectedMountFingerprint === "string") {
            const snap = await this.runtime.inspect(id, { signal: controller.signal });
            if (snap.mountStatus.appliedFingerprint !== p.expectedMountFingerprint) {
              throw new SandboxRuntimeError("SANDBOX_MOUNT_RECONFIG_REQUIRED", 409, "容器挂载指纹与 Core 当前授权不一致，需重新配置挂载。");
            }
          }
          const streamChunks = Boolean(p.streamChunks);
          const stdinBuf =
            typeof p.stdinBase64 === "string" ? Buffer.from(p.stdinBase64, "base64") : undefined;
          result = await this.runtime.execute(id, {
            ...(Array.isArray(p.argv) ? { argv: p.argv as string[] } : {}),
            ...(typeof p.shellCommand === "string" ? { shellCommand: p.shellCommand } : {}),
            ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
            ...(stdinBuf !== undefined ? { stdin: stdinBuf } : {}),
            ...(p.env && typeof p.env === "object" && !Array.isArray(p.env)
              ? { env: p.env as Record<string, string> }
              : {}),
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
            ...(typeof p.maxOutputBytes === "number" ? { maxOutputBytes: p.maxOutputBytes } : {}),
            allowDegradedForAdminVerify: Boolean(p.allowDegradedForAdminVerify),
            signal: controller.signal,
            ...(streamChunks
              ? {
                  onStdoutChunk: (chunk) => {
                    this.writeFrameSafe(socket, {
                      type: "chunk",
                      requestId: frame.requestId,
                      stream: "stdout",
                      dataBase64: chunk.toString("base64"),
                    });
                  },
                  onStderrChunk: (chunk) => {
                    this.writeFrameSafe(socket, {
                      type: "chunk",
                      requestId: frame.requestId,
                      stream: "stderr",
                      dataBase64: chunk.toString("base64"),
                    });
                  },
                }
              : {}),
          });
          break;
        }
        case "reconfigureMounts": {
          const id = validateSandboxId(p.id);
          const verifiedMounts = await this.verifyMountsOnWorker(p.explicitVerifiedMounts);
          result = await this.runtime.reconfigureMounts(id, {
            explicitVerifiedMounts: verifiedMounts,
            allowDegradedForAdminVerify: Boolean(p.allowDegradedForAdminVerify),
            signal: controller.signal,
          });
          break;
        }
        case "stopAllActive": {
          result = await this.runtime.stopAllActiveSandboxes({
            ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
            ...(typeof p.onlyMismatchedInstallationId === "string"
              ? { onlyMismatchedInstallationId: p.onlyMismatchedInstallationId }
              : {}),
            signal: controller.signal,
          });
          break;
        }
        case "evaluatePackageBoundary": {
          result = evaluateSandboxPackageBoundary(p as unknown as SandboxPackageBoundaryRequest);
          break;
        }
        case "list": {
          result = await this.runtime.list({ signal: controller.signal });
          break;
        }
        case "destroy": {
          const id = validateSandboxId(p.id);
          await this.runtime.destroy(id, { signal: controller.signal });
          result = { ok: true };
          break;
        }
      }

      this.writeFrameSafe(socket, {
        type: "result",
        requestId: frame.requestId,
        ok: true,
        workerMeta: this.workerMeta(),
        result,
      });
    } catch (error) {
      const mapped =
        error instanceof SandboxRuntimeError
          ? { code: error.code, status: error.status, message: error.message }
          : {
              code: "SANDBOX_COMMAND_FAILED" as const,
              status: 503,
              message: "Sandbox Worker 执行请求未完成。",
            };
      this.writeFrameSafe(socket, {
        type: "result",
        requestId: frame.requestId,
        ok: false,
        workerMeta: this.workerMeta(),
        error: mapped,
      });
    } finally {
      this.activeRequests.delete(frame.requestId);
      socketRequestIds.delete(frame.requestId);
      if (isExec) this.activeExecCount = Math.max(0, this.activeExecCount - 1);
      this.refreshIdleTimer();
    }
  }
}

const MAX_EXEC_SOCKET_IDLE_MS = 35 * 60_000;

async function readSecureTokenFile(tokenPath: string): Promise<string> {
  const resolved = resolve(tokenPath);
  const st = await lstat(resolved);
  if (st.isSymbolicLink() || !st.isFile() || st.size < 16 || st.size > 4096) {
    throw new Error("UNSAFE_WORKER_TOKEN_FILE");
  }
  if (process.platform !== "win32" && (st.mode & fsConstants.S_IROTH) !== 0) {
    throw new Error("WORLD_READABLE_WORKER_TOKEN_FILE");
  }
  const token = (await readFile(resolved, "utf8")).trim();
  if (token.length < 16) {
    throw new Error("EMPTY_WORKER_TOKEN_FILE");
  }
  return token;
}

// Standalone CLI Entrypoint when run directly (including via `/opt/stardust/current -> releases/<sha>` symlink).
// Prioritizes Node.js 24+ `import.meta.main`, falling back to `realpathSync` canonical comparison on both sides.
export function isExecutedAsMainModule(
  meta: ImportMeta & { main?: unknown },
  argv1: string | undefined = process.argv[1],
  execArgv: readonly string[] = process.execArgv,
): boolean {
  if (typeof meta.main === "boolean") {
    return meta.main;
  }
  if (!argv1) {
    return false;
  }
  if (
    execArgv.some(
      (arg) =>
        arg === "-e" ||
        arg === "--eval" ||
        arg.startsWith("--eval=") ||
        arg === "-p" ||
        arg === "--print" ||
        arg.startsWith("--print="),
    )
  ) {
    return false;
  }
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return false;
  }
}

const isMainModule = isExecutedAsMainModule(import.meta);

if (isMainModule) {
  void (async () => {
    let socketPath = process.env.STARDUST_SANDBOX_SOCKET ?? DEFAULT_SANDBOX_WORKER_SOCKET_PATH;
    let tokenFile = process.env.STARDUST_SANDBOX_TOKEN_FILE ?? DEFAULT_SANDBOX_WORKER_TOKEN_PATH;
    let runtimeRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT ?? "/var/lib/stardust-sandbox";
    let runRoot = process.env.STARDUST_SANDBOX_RUNROOT ?? "";
    let allowedMountParent = process.env.STARDUST_SANDBOX_MOUNT_PARENT ?? "/opt/stardust/shared/storage";
    let forbiddenCoreRoot = process.env.STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT ?? "/opt/stardust/shared";
    let baseImage = process.env.STARDUST_SANDBOX_BASE_IMAGE ?? undefined;
    let idleExitMs = Number(process.env.STARDUST_SANDBOX_IDLE_EXIT_MS ?? "0") || 0;
    let stopContainersOnly = false;

    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--socket") socketPath = argv[++i] ?? "";
      else if (arg === "--token-file") tokenFile = argv[++i] ?? "";
      else if (arg === "--runtime-root") runtimeRoot = argv[++i] ?? "";
      else if (arg === "--runroot") runRoot = argv[++i] ?? "";
      else if (arg === "--allowed-mount-parent") allowedMountParent = argv[++i] ?? "";
      else if (arg === "--forbidden-core-root") forbiddenCoreRoot = argv[++i] ?? "";
      else if (arg === "--base-image") baseImage = argv[++i] ?? undefined;
      else if (arg === "--idle-exit-ms") idleExitMs = Number(argv[++i] ?? "0") || 0;
      else if (arg === "--stop-active-containers") stopContainersOnly = true;
      else throw new Error(`未知的 Worker 参数：${arg}`);
    }

    if (process.platform !== "linux") {
      console.error("[Stardust Sandbox Worker] 仅支持在 Linux 环境中运行。");
      process.exit(1);
    }
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      console.error("[Stardust Sandbox Worker] 严禁以 root (UID 0) 运行 Sandbox Runtime Worker。");
      process.exit(1);
    }

    // Keep Podman children within the system service's own cgroup delegation.
    const cgroupManager = process.env.STARDUST_SANDBOX_CGROUP_MANAGER === "cgroupfs" ? "cgroupfs" : undefined;
    if (stopContainersOnly) {
      const cleanupRt = new PodmanRuntime({
        durableRuntimeRoot: forbiddenCoreRoot,
        dataRoot: join(resolve(runtimeRoot), "worker-state"),
        sandboxRuntimeRoot: runtimeRoot,
        ...(runRoot ? { sandboxRunRoot: runRoot } : {}),
        ...(cgroupManager ? { cgroupManager } : {}),
        ...(baseImage ? { baseImage } : {}),
        workerDelegatedAuthMode: true,
      });
      const stopRes = await cleanupRt.stopAllActiveSandboxes({
        reason: "systemd ExecStop 容器停机收敛。",
        strictVerify: true,
      });
      if (stopRes.failedCount > 0) {
        console.error(
          `[Stardust Sandbox Worker] 停止活跃沙盒容器未完全收敛（已停止=${stopRes.stoppedCount}，失败=${stopRes.failedCount}）。`,
        );
        process.exit(1);
      }
      console.log(
        `[Stardust Sandbox Worker] 已完成沙盒容器停机收敛核验（已停止=${stopRes.stoppedCount}，失败=0）。`,
      );
      process.exit(0);
    }
    if (!existsSync(tokenFile)) {
      console.error(`[Stardust Sandbox Worker] 缺少受控 IPC 令牌文件：${tokenFile}`);
      process.exit(1);
    }

    const authToken = await readSecureTokenFile(tokenFile);
    const socketActivated =
      Number(process.env.LISTEN_PID ?? "0") === process.pid && Number(process.env.LISTEN_FDS ?? "0") >= 1;

    if (cgroupManager === "cgroupfs") await prepareWorkerContainerCgroups();

    const worker = new SandboxWorkerServer({
      socketPath,
      authToken,
      sandboxRuntimeRoot: runtimeRoot,
      allowedMountParent,
      forbiddenCoreRoot,
      idleExitMs,
      useSystemdSocketActivation: socketActivated,
      podmanOptions: {
        ...(cgroupManager ? { cgroupManager, cgroupParent: workerContainerCgroupParent } : {}),
        ...(baseImage ? { baseImage } : {}),
        ...(runRoot ? { sandboxRunRoot: runRoot } : {}),
      },
      onIdleExit: () => {
        void worker.stop().finally(() => process.exit(0));
      },
    });

    const shutdown = () => {
      void worker.stop({ stopManagedContainers: true }).finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    await worker.start();
    console.log(
      `[Stardust Sandbox Worker] 已启动（PID=${process.pid}, UID=${process.getuid?.()}, Socket=${socketActivated ? "systemd-fd:3" : socketPath}）`,
    );
  })().catch((err) => {
    console.error(`[Stardust Sandbox Worker] 启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
