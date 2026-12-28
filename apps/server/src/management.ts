import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import type { SandboxStorageMode } from "./sandbox-runtime.js";

const limit = 2 * 1024 ** 3;
const maxSandboxLogReadBytes = 128 * 1024;
const bootId =
  process.platform === "linux"
    ? readFile("/proc/sys/kernel/random/boot_id", "utf8").then(
        (value) => value.trim(),
        () => null,
      )
    : Promise.resolve(null);

export const SANDBOX_MANAGEMENT_PROTOCOL = 1;
export const releaseSha = /^[a-f0-9]{40}$/;
export const backupId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const lifecycleManagementOperations = [
  "check",
  "update",
  "backup",
  "restore",
  "rollback",
  "upload",
  "delete",
] as const;

export const sandboxManagementOperations = [
  "sandbox-preflight",
  "sandbox-install",
  "sandbox-build-image",
  "sandbox-self-check",
  "sandbox-repair",
  "sandbox-uninstall",
] as const;

export const managementOperations = [
  ...lifecycleManagementOperations,
  ...sandboxManagementOperations,
] as const;

export type LifecycleOperation = (typeof lifecycleManagementOperations)[number];
export type SandboxManagementOperation = (typeof sandboxManagementOperations)[number];
export type Operation = (typeof managementOperations)[number];

const validStorageModes: readonly SandboxStorageMode[] = [
  "existing_mount",
  "loopback_image",
  "system_disk",
];

export type SandboxManagementRequest =
  | { operation: "sandbox-preflight" }
  | {
      operation: "sandbox-install";
      storageMode: "existing_mount" | "system_disk";
      socketActivation: boolean;
    }
  | {
      operation: "sandbox-install";
      storageMode: "loopback_image";
      loopbackSizeGb: number;
      socketActivation: boolean;
    }
  | { operation: "sandbox-build-image" }
  | { operation: "sandbox-self-check" }
  | { operation: "sandbox-repair"; socketActivation?: boolean }
  | { operation: "sandbox-uninstall" };

export type ManagementRequest =
  | { operation: LifecycleOperation; target?: string; backup?: string }
  | SandboxManagementRequest;

export interface PublicManagementJob {
  id: string;
  operation: string;
  phase: string;
  targetSha: string | null;
  result: string;
  reason: string | null;
  detail?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  completedPhases?: string[];
  failedPhase?: string | null;
}

export interface SandboxJobLogSnapshot {
  jobId: string | null;
  operation: string | null;
  content: string;
  truncated: boolean;
  bytes: number;
  updatedAt: string | null;
}

export function isSandboxManagementOperation(op: unknown): op is SandboxManagementOperation {
  return typeof op === "string" && (sandboxManagementOperations as readonly string[]).includes(op);
}

export function sandboxManagementRequest(input: unknown): SandboxManagementRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("INVALID_REQUEST");
  }
  const value = input as Record<string, unknown>;
  const operation = value.operation;
  if (!isSandboxManagementOperation(operation)) {
    throw new Error("INVALID_REQUEST");
  }
  const keys = Object.keys(value).sort().join(",");

  if (
    operation === "sandbox-preflight" ||
    operation === "sandbox-build-image" ||
    operation === "sandbox-self-check" ||
    operation === "sandbox-uninstall"
  ) {
    if (keys !== "operation") throw new Error("INVALID_REQUEST");
    return { operation };
  }

  if (operation === "sandbox-repair") {
    if (keys === "operation") {
      return { operation };
    }
    if (keys === "operation,socketActivation" && typeof value.socketActivation === "boolean") {
      return { operation, socketActivation: value.socketActivation };
    }
    throw new Error("INVALID_REQUEST");
  }

  // operation === "sandbox-install"
  const storageMode = value.storageMode;
  const socketActivation = value.socketActivation;
  if (
    typeof storageMode !== "string" ||
    !(validStorageModes as readonly string[]).includes(storageMode) ||
    typeof socketActivation !== "boolean"
  ) {
    throw new Error("INVALID_REQUEST");
  }

  if (storageMode === "loopback_image") {
    const loopbackSizeGb = value.loopbackSizeGb;
    if (
      keys !== "loopbackSizeGb,operation,socketActivation,storageMode" ||
      typeof loopbackSizeGb !== "number" ||
      !Number.isSafeInteger(loopbackSizeGb) ||
      loopbackSizeGb < 2 ||
      loopbackSizeGb > 512
    ) {
      throw new Error("INVALID_REQUEST");
    }
    return {
      operation: "sandbox-install",
      storageMode: "loopback_image",
      loopbackSizeGb,
      socketActivation,
    };
  }

  if (keys !== "operation,socketActivation,storageMode") {
    throw new Error("INVALID_REQUEST");
  }
  return {
    operation: "sandbox-install",
    storageMode: storageMode as "existing_mount" | "system_disk",
    socketActivation,
  };
}

export function managementRequest(input: unknown): ManagementRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_REQUEST");
  const value = input as Record<string, unknown>;
  if (isSandboxManagementOperation(value.operation)) {
    return sandboxManagementRequest(input);
  }
  const operation = value.operation as LifecycleOperation;
  if (!lifecycleManagementOperations.includes(operation) || operation === "upload") {
    throw new Error("INVALID_REQUEST");
  }
  const key =
    operation === "restore" || operation === "delete"
      ? "backup"
      : operation === "update" || operation === "rollback"
        ? "target"
        : undefined;
  if (Object.keys(value).sort().join(",") !== (key ? ["operation", key].sort().join(",") : "operation")) {
    throw new Error("INVALID_REQUEST");
  }
  if (!key) return { operation };
  const argument = value[key];
  if (typeof argument !== "string" || !(key === "backup" ? backupId : releaseSha).test(argument)) {
    throw new Error("INVALID_REQUEST");
  }
  return { operation, [key]: argument };
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function formatPublicJob(item: Record<string, unknown> | null | undefined): PublicManagementJob | null {
  if (!item || typeof item !== "object") return null;
  return {
    id: String(item.id ?? ""),
    operation: String(item.operation ?? ""),
    phase: String(item.phase ?? ""),
    targetSha: typeof item.targetSha === "string" ? item.targetSha : null,
    result: String(item.result ?? ""),
    reason: typeof item.reason === "string" ? item.reason : null,
    ...(typeof item.detail === "string" || item.detail === null ? { detail: item.detail as string | null } : {}),
    ...(typeof item.startedAt === "string" || item.startedAt === null
      ? { startedAt: item.startedAt as string | null }
      : {}),
    ...(typeof item.finishedAt === "string" || item.finishedAt === null
      ? { finishedAt: item.finishedAt as string | null }
      : {}),
    ...(Array.isArray(item.completedPhases)
      ? { completedPhases: item.completedPhases.filter((p): p is string => typeof p === "string") }
      : {}),
    ...(typeof item.failedPhase === "string" || item.failedPhase === null
      ? { failedPhase: item.failedPhase as string | null }
      : {}),
  };
}

export interface CreateManagementOptions {
  /** Override path to root lifecycle manager directory (`/usr/local/lib/stardust-lifecycle`). */
  managerCode?: string | null;
}

export function createManagement(
  enabled: boolean,
  root = "/opt/stardust",
  owner = 0,
  options: CreateManagementOptions = {},
) {
  const dir = join(root, "management");
  const inbox = join(dir, "inbox");
  const requestPath = join(inbox, "request.json");
  const sandboxLogPath = join(dir, "sandbox-job.log");
  const sandboxMetaPath = join(dir, "sandbox-job.json");
  const managerCode =
    options.managerCode !== undefined
      ? options.managerCode
      : root === "/opt/stardust"
        ? "/usr/local/lib/stardust-lifecycle"
        : null;
  let submitting = false;

  async function evaluateSandboxProtocolSupport(
    rawStatus: Record<string, unknown> | null,
  ): Promise<{ supported: boolean; protocolVersion: number | null; reason: string | null }> {
    if (!enabled) {
      return {
        supported: false,
        protocolVersion: null,
        reason: "软件管理未启用（STARDUST_MANAGEMENT_ENABLED=0），当前页面处于只读模式。",
      };
    }

    const lastDep = rawStatus?.lastDeployment as Record<string, unknown> | null | undefined;
    if (lastDep?.reason === "MANAGER_SWITCH_FAILED") {
      return {
        supported: false,
        protocolVersion: null,
        reason:
          "上次软件更新时特权生命周期管理器切换失败（MANAGER_SWITCH_FAILED）；请由宿主机管理员检查并执行 install.sh --refresh-manager 修复。",
      };
    }

    if (managerCode !== null) {
      try {
        const resolvedManagerDir = resolve(managerCode);
        const dirStat = await lstat(resolvedManagerDir);
        if (
          !dirStat.isDirectory() ||
          dirStat.isSymbolicLink() ||
          dirStat.uid !== owner ||
          (process.platform !== "win32" && (dirStat.mode & 0o022) !== 0) ||
          (await realpath(resolvedManagerDir)) !== resolvedManagerDir
        ) {
          return {
            supported: false,
            protocolVersion: null,
            reason: "特权生命周期管理器目录权限或所有权校验未通过。",
          };
        }
        const manageMjsPath = join(resolvedManagerDir, "manage.mjs");
        const handle = await open(
          manageMjsPath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
        let sourceText = "";
        try {
          const st = await handle.stat();
          if (
            !st.isFile() ||
            st.nlink !== 1 ||
            st.uid !== owner ||
            (process.platform !== "win32" && (st.mode & 0o022) !== 0) ||
            st.size > 1024 * 1024
          ) {
            return {
              supported: false,
              protocolVersion: null,
              reason: "特权生命周期管理器代码文件权限或所有权不安全。",
            };
          }
          sourceText = await handle.readFile("utf8");
        } finally {
          await handle.close();
        }

        if (!/\bSANDBOX_MANAGEMENT_PROTOCOL\s*=\s*1\b/.test(sourceText)) {
          return {
            supported: false,
            protocolVersion: null,
            reason:
              "当前生效的 root 生命周期管理服务为旧版本，尚未支持 Sandbox 管理协议（v1）。请通过「软件更新」升级或由管理员执行 sudo bash install.sh --refresh-manager。",
          };
        }

        // Also confirm the active release contains the trusted sandbox install script if `current` exists
        const currentDir = join(root, "current");
        const curStat = await lstat(currentDir).catch((err) => (missing(err) ? null : Promise.reject(err)));
        if (curStat) {
          const scriptPath = join(
            currentDir,
            "apps",
            "server",
            "dist",
            "sandbox",
            "scripts",
            "install-linux-runtime.sh",
          );
          const scriptHandle = await open(
            scriptPath,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
          ).catch(() => null);
          if (!scriptHandle) {
            return {
              supported: false,
              protocolVersion: SANDBOX_MANAGEMENT_PROTOCOL,
              reason: "当前激活发布版本中未找到受信任的 Sandbox 部署脚本资产。",
            };
          }
          try {
            const st = await scriptHandle.stat();
            if (
              !st.isFile() ||
              st.nlink !== 1 ||
              st.uid !== owner ||
              (process.platform !== "win32" && (st.mode & 0o022) !== 0)
            ) {
              return {
                supported: false,
                protocolVersion: SANDBOX_MANAGEMENT_PROTOCOL,
                reason: "当前发布版本中的 Sandbox 部署脚本权限或所有权校验未通过。",
              };
            }
          } finally {
            await scriptHandle.close();
          }
        }

        return {
          supported: true,
          protocolVersion: SANDBOX_MANAGEMENT_PROTOCOL,
          reason: null,
        };
      } catch {
        return {
          supported: false,
          protocolVersion: null,
          reason: "无法读取或核验特权生命周期管理器协议版本。",
        };
      }
    }

    // Fallback when managerCode is null (e.g. isolated unit tests): check explicit protocol field in status.json
    if (rawStatus?.sandboxProtocol === SANDBOX_MANAGEMENT_PROTOCOL) {
      return {
        supported: true,
        protocolVersion: SANDBOX_MANAGEMENT_PROTOCOL,
        reason: null,
      };
    }
    return {
      supported: false,
      protocolVersion: null,
      reason:
        "当前运行中的特权管理服务未声明 Sandbox 管理协议支持（sandboxProtocol=1）；请升级管理服务后再执行沙盒部署。",
    };
  }

  async function status() {
    if (!enabled) {
      return {
        enabled,
        pending: false,
        job: null,
        lastDeployment: null,
        lastSandboxJob: null,
        sandboxProtocol: null,
        sandboxManagementSupported: false,
        sandboxManagementReason: "软件管理未启用（当前仅只读展示）。",
        versions: [],
        backups: [],
        latest: null,
        current: null,
      };
    }
    const file = await open(
      join(dir, "status.json"),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    let value: Record<string, unknown>;
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== owner ||
        (process.platform !== "win32" && (stat.mode & 0o022) !== 0) ||
        stat.size > 512 * 1024
      ) {
        throw new Error("MANAGEMENT_UNAVAILABLE");
      }
      value = JSON.parse(await file.readFile("utf8")) as Record<string, unknown>;
      if (value?.format !== 1) throw new Error("MANAGEMENT_UNAVAILABLE");
    } finally {
      await file.close();
    }

    const pending = await lstat(requestPath).then(
      () => true,
      (error) => {
        if (!missing(error)) throw error;
        return false;
      },
    );
    const boot = await bootId;
    const rawJob = (value.job as Record<string, unknown> | null | undefined) ?? null;
    const job =
      rawJob?.result === "running" && boot && rawJob.bootId && rawJob.bootId !== boot
        ? {
            ...rawJob,
            result: "failed",
            reason: "INTERRUPTED",
            failedPhase: typeof rawJob.phase === "string" ? rawJob.phase : null,
          }
        : rawJob;

    const sbxSupport = await evaluateSandboxProtocolSupport(value);

    return {
      enabled,
      pending,
      job: formatPublicJob(job),
      lastDeployment: formatPublicJob((value.lastDeployment as Record<string, unknown> | null) ?? null),
      managerVersion: typeof value.managerVersion === "number" && Number.isSafeInteger(value.managerVersion) && value.managerVersion > 0 ? value.managerVersion : 1,
      lastSandboxJob: formatPublicJob((value.lastSandboxJob as Record<string, unknown> | null) ?? null),
      sandboxProtocol: sbxSupport.protocolVersion,
      sandboxManagementSupported: sbxSupport.supported,
      sandboxManagementReason: sbxSupport.reason,
      versions: value.versions,
      backups: value.backups,
      latest: value.latest,
      current: value.current ?? null,
    };
  }

  async function submit(request: ManagementRequest, upload?: Readable): Promise<string> {
    if (!enabled) throw new Error("MANAGEMENT_DISABLED");
    // Re-validate request structure defensively before writing inbox/request.json
    const validated: ManagementRequest =
      request.operation === "upload" ? { operation: "upload" } : managementRequest(request);
    if (isSandboxManagementOperation(validated.operation) && upload) {
      throw new Error("INVALID_REQUEST");
    }
    if (submitting) throw new Error("MANAGEMENT_BUSY");
    submitting = true;
    const id = randomUUID();
    const temp = join(inbox, id + ".tmp");
    const archive = join(inbox, id + ".tar.gz");
    let queued = false;
    try {
      const state = await status();
      if (isSandboxManagementOperation(validated.operation) && !state.sandboxManagementSupported) {
        throw new Error("SANDBOX_MANAGER_UNSUPPORTED");
      }
      if (state.pending || state.job?.result === "running") throw new Error("MANAGEMENT_BUSY");
      await access(inbox, constants.W_OK);
      if (upload) {
        let size = 0;
        await pipeline(
          upload,
          new Transform({
            transform(chunk: Buffer, _encoding, done) {
              size += chunk.length;
              if (size > limit) done(new Error("UPLOAD_TOO_LARGE"));
              else done(null, chunk);
            },
          }),
          createWriteStream(archive, { flags: "wx", mode: 0o600 }),
        );
        if (!size) throw new Error("INVALID_REQUEST");
      }
      const file = await open(temp, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ ...validated, id }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, requestPath);
      queued = true;
      return id;
    } finally {
      submitting = false;
      await unlink(temp).catch(() => {});
      if (upload && !queued) await unlink(archive).catch(() => {});
    }
  }

  async function download(id: string) {
    if (!enabled || !backupId.test(id)) throw new Error("MANAGEMENT_DISABLED");
    const file = await open(
      join(root, "backups", id + ".tar.gz"),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== owner ||
        stat.nlink !== 1 ||
        (process.platform !== "win32" && (stat.mode & 0o022) !== 0) ||
        stat.size > limit
      ) {
        throw new Error("INVALID_BACKUP");
      }
      return { stream: file.createReadStream(), size: stat.size };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async function readSandboxJobLog(): Promise<SandboxJobLogSnapshot> {
    if (!enabled) {
      return { jobId: null, operation: null, content: "", truncated: false, bytes: 0, updatedAt: null };
    }
    type SandboxLogMeta = {
      id?: unknown;
      operation?: unknown;
      logTruncated?: unknown;
      updatedAt?: unknown;
    };
    let meta = null as SandboxLogMeta | null;
    try {
      const metaHandle = await open(
        sandboxMetaPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const st = await metaHandle.stat();
        if (
          st.isFile() &&
          st.nlink === 1 &&
          st.uid === owner &&
          (process.platform === "win32" || (st.mode & 0o022) === 0) &&
          st.size <= 32 * 1024
        ) {
          meta = JSON.parse(await metaHandle.readFile("utf8")) as typeof meta;
        }
      } finally {
        await metaHandle.close();
      }
    } catch (error) {
      if (!missing(error)) {
        // Ignore transient metadata read failure while log is updating.
      }
    }

    try {
      const logHandle = await open(
        sandboxLogPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const st = await logHandle.stat();
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          st.uid !== owner ||
          (process.platform !== "win32" && (st.mode & 0o022) !== 0) ||
          st.size > maxSandboxLogReadBytes
        ) {
          throw new Error("SANDBOX_LOG_UNSAFE");
        }
        const raw = await logHandle.readFile("utf8");
        return {
          jobId: typeof meta?.id === "string" ? meta.id : null,
          operation: typeof meta?.operation === "string" ? meta.operation : null,
          content: raw,
          truncated: Boolean(meta?.logTruncated),
          bytes: Buffer.byteLength(raw, "utf8"),
          updatedAt: typeof meta?.updatedAt === "string" ? meta.updatedAt : st.mtime.toISOString(),
        };
      } finally {
        await logHandle.close();
      }
    } catch (error) {
      if (missing(error)) {
        return {
          jobId: typeof meta?.id === "string" ? meta.id : null,
          operation: typeof meta?.operation === "string" ? meta.operation : null,
          content: "",
          truncated: false,
          bytes: 0,
          updatedAt: typeof meta?.updatedAt === "string" ? meta.updatedAt : null,
        };
      }
      throw error;
    }
  }

  return { enabled, status, submit, download, readSandboxJobLog };
}
