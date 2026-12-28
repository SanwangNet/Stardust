import { constants as fsConstants } from "node:fs";
import { access, lstat, open, statfs } from "node:fs/promises";
import { availableParallelism, cpus, freemem, release as osRelease, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_SANDBOX_BASE_IMAGE,
  DEFAULT_SANDBOX_WORKER_SOCKET_PATH,
  evaluateSandboxVerificationState,
  type RuntimeCapabilities,
  type SandboxStorageMode,
  type SandboxVerificationEvaluation,
  type SandboxVerificationReport,
} from "./sandbox-runtime.js";

export const FIXED_SANDBOX_RUNTIME_ROOT = "/var/lib/stardust-sandbox";
export const FIXED_SANDBOX_LOOP_IMAGE_PATH = "/var/lib/stardust-sandbox-volume.ext4";
export const FIXED_SANDBOX_USER = "stardust-sandbox";
export const FIXED_SANDBOX_IPC_GROUP = "stardust-sandbox-ipc";
export const FIXED_SANDBOX_DEPLOYMENT_META_PATH = "/etc/stardust-sandbox/deployment.json";
export const DEFAULT_LOOPBACK_SIZE_GB = 8;
export const MIN_LOOPBACK_SIZE_GB = 2;
export const MAX_LOOPBACK_SIZE_GB = 512;
export const MIN_LOOPBACK_HOST_HEADROOM_BYTES = 2 * 1024 ** 3; // 2 GiB
export const REQUIRED_SUBID_COUNT = 65_536;

export type PreflightItemStatus =
  | "satisfied"
  | "unsatisfied"
  | "unverified"
  | "admin_required"
  | "unsupported";

export type VirtualizationKind =
  | "bare_metal"
  | "kvm"
  | "lxc"
  | "container"
  | "vm_other"
  | "unknown";

export interface UidGidMapEntry {
  nsStart: number;
  hostStart: number;
  count: number;
}

export interface IdInterval {
  start: number;
  end: number;
}

export interface SubordinateIdEvaluation {
  status: PreflightItemStatus;
  uidMappings: UidGidMapEntry[];
  gidMappings: UidGidMapEntry[];
  mergedUidNsRanges: IdInterval[];
  mergedGidNsRanges: IdInterval[];
  isUnprivilegedNamespace: boolean;
  configuredSubuidRange: string | null;
  configuredSubgidRange: string | null;
  candidateSubuidRange: string | null;
  candidateSubgidRange: string | null;
  blockingCode: "LXC_SUBID_UNMAPPED" | "SUBID_RANGE_CONFLICT" | "MAP_UNAVAILABLE" | null;
  summary: string;
  diagnostic: string | null;
  suggestedRemediation: string | null;
}

export interface MountTopologyInspection {
  runtimeRoot: string;
  runtimeDirExists: boolean;
  isDedicatedMountpoint: boolean;
  mountPoint: string | null;
  fsType: string | null;
  mountSource: string | null;
  deviceId: number | null;
  coreSharedDeviceId: number | null;
  rootDeviceId: number | null;
  backingKind:
    | "dedicated_block_or_volume"
    | "preallocated_loopback"
    | "sparse_loopback"
    | "shared_system_disk"
    | "unmounted";
  physicalProtectionVerified: boolean;
  thinOrSharedPoolCaveat: boolean;
  physicalProtectionNote: string;
  totalBytes: number | null;
  freeBytes: number | null;
  availableBytes: number | null;
  hostRootTotalBytes: number | null;
  hostRootFreeBytes: number | null;
  hostRootAvailableBytes: number | null;
}

export interface SandboxStorageModeOption {
  mode: SandboxStorageMode;
  label: string;
  available: boolean;
  recommended: boolean;
  technicalVerificationOnly: boolean;
  disabledReason: string | null;
  description: string;
  warning: string | null;
  defaultSizeGb?: number;
  minSizeGb?: number;
  maxSizeGb?: number;
}

export interface SandboxPreflightCheckItem {
  id:
    | "os_kernel"
    | "systemd"
    | "virtualization"
    | "compute_resources"
    | "cgroup_v2"
    | "user_namespace"
    | "uid_gid_mapping"
    | "subordinate_id"
    | "host_dependencies"
    | "fuse_device"
    | "tun_device"
    | "runtime_account_service"
    | "runtime_directory_mount"
    | "disk_capacity_protection"
    | "base_image"
    | "verification_report"
    | "management_protocol";
  label: string;
  status: PreflightItemStatus;
  statusLabel: string;
  value: string;
  detail: string | null;
  remediation: string | null;
  blockingForInstall: boolean;
}

export interface SandboxDeploymentStateSummary {
  installed: boolean;
  workerConfigured: boolean;
  workerSocketPresent: boolean;
  workerUnitPresent: boolean;
  workerSocketUnitPresent: boolean;
  socketActivationEnabled: boolean | null;
  configuredStorageMode: SandboxStorageMode | null;
  configuredLoopbackSizeGb: number | null;
  runtimeUsername: string | null;
  runtimeUid: number | null;
  runtimeGid: number | null;
  ipcGroupConfigured: boolean;
}

export interface SandboxPreflightReport {
  checkedAt: string;
  runtimeRoot: string;
  staticCheckOnlyNote: string;
  platformSupported: boolean;
  installAllowed: boolean;
  blockingReasons: { code: string; message: string }[];
  hostSummary: {
    osName: string;
    osId: string | null;
    osVersionId: string | null;
    kernelRelease: string;
    arch: string;
    systemdAvailable: boolean;
    virtualization: VirtualizationKind;
    virtualizationLabel: string;
    cpuCores: number;
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    swapTotalBytes: number | null;
    swapFreeBytes: number | null;
    cgroupV2: boolean;
    cgroupControllers: string[];
    fuseDeviceAvailable: boolean;
    tunDeviceAvailable: boolean;
    tunDeviceError: string | null;
    loopDeviceSupported: boolean;
    loopDeviceUnsupportedReason: string | null;
  };
  subordinateIds: SubordinateIdEvaluation;
  mountTopology: MountTopologyInspection;
  deployment: SandboxDeploymentStateSummary;
  storageModes: SandboxStorageModeOption[];
  dependencies: {
    aptGetAvailable: boolean;
    items: {
      name: string;
      packageName: string;
      present: boolean;
      binaryPath: string | null;
    }[];
  };
  managementSupport: {
    enabled: boolean;
    sandboxProtocolSupported: boolean;
    protocolVersion: number | null;
    reason: string | null;
  };
  verification: SandboxVerificationEvaluation;
  checks: SandboxPreflightCheckItem[];
}

export interface PreflightStatInfo {
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  isCharacterDevice: boolean;
  isSocket: boolean;
  uid: number;
  gid: number;
  mode: number;
  nlink: number;
  size: number;
  blocks: number | null;
  dev: number | null;
}

export interface PreflightStatFsInfo {
  totalBytes: number | null;
  freeBytes: number | null;
  availableBytes: number | null;
}

export interface PreflightHostInspector {
  platform: NodeJS.Platform;
  arch: string;
  kernelRelease: string;
  cpuCount: number;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  getProcessUid: () => number | null;
  readText: (path: string, maxBytes?: number) => Promise<string | null>;
  statPath: (path: string) => Promise<PreflightStatInfo>;
  statFs: (path: string) => Promise<PreflightStatFsInfo>;
  resolveExecutable: (candidates: readonly string[]) => Promise<string | null>;
  probeDeviceRw?: (path: string) => Promise<{ ok: boolean; errorCode: string | null }>;
}

export function createDefaultPreflightHostInspector(): PreflightHostInspector {
  return {
    platform: process.platform,
    arch: process.arch,
    kernelRelease: osRelease(),
    cpuCount: typeof availableParallelism === "function" ? availableParallelism() : Math.max(1, cpus().length),
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
    getProcessUid: () => (typeof process.getuid === "function" ? process.getuid() : null),
    readText: async (path: string, maxBytes = 256 * 1024) => {
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        fh = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
        const st = await fh.stat();
        // Follow valid system file symlinks (e.g. Debian /etc/os-release -> ../usr/lib/os-release),
        // while rejecting directories, FIFOs, sockets, and device nodes.
        if (!st.isFile() || st.size > maxBytes) {
          return null;
        }
        const cap = Math.max(1, Math.min(maxBytes, 1024 * 1024));
        const chunks: Buffer[] = [];
        let total = 0;
        while (total < cap) {
          const sliceLen = Math.min(16_384, cap - total);
          const buf = Buffer.allocUnsafe(sliceLen);
          const { bytesRead } = await fh.read(buf, 0, sliceLen, null);
          if (bytesRead <= 0) break;
          chunks.push(buf.subarray(0, bytesRead));
          total += bytesRead;
        }
        return Buffer.concat(chunks, total).toString("utf8");
      } catch {
        return null;
      } finally {
        if (fh) {
          await fh.close().catch(() => {});
        }
      }
    },
    statPath: async (path: string): Promise<PreflightStatInfo> => {
      try {
        const st = await lstat(path);
        return {
          exists: true,
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          isSymbolicLink: st.isSymbolicLink(),
          isCharacterDevice: st.isCharacterDevice(),
          isSocket: st.isSocket(),
          uid: st.uid,
          gid: st.gid,
          mode: st.mode,
          nlink: st.nlink,
          size: st.size,
          blocks: typeof st.blocks === "number" ? st.blocks : null,
          dev: typeof st.dev === "number" ? st.dev : null,
        };
      } catch {
        return {
          exists: false,
          isFile: false,
          isDirectory: false,
          isSymbolicLink: false,
          isCharacterDevice: false,
          isSocket: false,
          uid: -1,
          gid: -1,
          mode: 0,
          nlink: 0,
          size: 0,
          blocks: null,
          dev: null,
        };
      }
    },
    statFs: async (path: string): Promise<PreflightStatFsInfo> => {
      try {
        const fs = await statfs(path);
        const bsize = Number(fs.bsize);
        return {
          totalBytes: Number(fs.blocks) * bsize,
          freeBytes: Number(fs.bfree) * bsize,
          availableBytes: Number(fs.bavail) * bsize,
        };
      } catch {
        return { totalBytes: null, freeBytes: null, availableBytes: null };
      }
    },
    resolveExecutable: async (candidates: readonly string[]) => {
      for (const candidate of candidates) {
        try {
          const st = await lstat(candidate);
          if (!st.isFile() && !st.isSymbolicLink()) continue;
          await access(candidate, fsConstants.X_OK);
          return candidate;
        } catch {
          continue;
        }
      }
      return null;
    },
    probeDeviceRw: async (path: string) => {
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        fh = await open(path, fsConstants.O_RDWR | (fsConstants.O_NONBLOCK ?? 0));
        const st = await fh.stat();
        if (!st.isCharacterDevice()) {
          return { ok: false, errorCode: "NOT_CHAR_DEVICE" };
        }
        if ((st.mode & 0o006) !== 0o006) {
          return { ok: false, errorCode: "MODE_NOT_WORLD_RW" };
        }
        return { ok: true, errorCode: null };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return {
          ok: false,
          errorCode: typeof code === "string" && code ? code : "OPEN_FAILED",
        };
      } finally {
        if (fh) {
          await fh.close().catch(() => {});
        }
      }
    },
  };
}

export function statusLabelForPreflight(status: PreflightItemStatus): string {
  switch (status) {
    case "satisfied":
      return "已满足";
    case "unsatisfied":
      return "未满足";
    case "unverified":
      return "尚未验证";
    case "admin_required":
      return "需要管理员处理";
    case "unsupported":
      return "不支持";
  }
}

export function parseUidGidMap(text: string | null): {
  entries: UidGidMapEntry[];
  mergedNsRanges: IdInterval[];
  isUnprivilegedNamespace: boolean;
} {
  if (!text) {
    return { entries: [], mergedNsRanges: [], isUnprivilegedNamespace: false };
  }
  const entries: UidGidMapEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
    if (!match) continue;
    const nsStart = Number(match[1]);
    const hostStart = Number(match[2]);
    const count = Number(match[3]);
    if (!Number.isSafeInteger(nsStart) || !Number.isSafeInteger(hostStart) || !Number.isSafeInteger(count) || count <= 0) {
      continue;
    }
    entries.push({ nsStart, hostStart, count });
  }
  entries.sort((a, b) => a.nsStart - b.nsStart);

  const mergedNsRanges: IdInterval[] = [];
  for (const entry of entries) {
    const start = entry.nsStart;
    const end = entry.nsStart + entry.count - 1;
    const last = mergedNsRanges[mergedNsRanges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      mergedNsRanges.push({ start, end });
    }
  }

  const zeroEntry = entries.find((e) => e.nsStart <= 0 && e.nsStart + e.count > 0);
  const fullSpan =
    entries.length === 1 &&
    entries[0]!.nsStart === 0 &&
    entries[0]!.hostStart === 0 &&
    entries[0]!.count >= 4_294_967_295;
  const isUnprivilegedNamespace = Boolean(zeroEntry && zeroEntry.hostStart !== 0) || (!fullSpan && entries.length > 0);

  return { entries, mergedNsRanges, isUnprivilegedNamespace };
}

function isRangeInsideMerged(start: number, end: number, merged: readonly IdInterval[]): boolean {
  return merged.some((iv) => start >= iv.start && end <= iv.end);
}

interface SubIdFileEntry {
  owner: string;
  start: number;
  count: number;
  end: number;
}

function parseSubIdFile(text: string | null): SubIdFileEntry[] {
  if (!text) return [];
  const entries: SubIdFileEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const owner = parts[0]!.trim();
    const start = Number(parts[1]);
    const count = Number(parts[2]);
    if (!owner || !Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count <= 0) {
      continue;
    }
    entries.push({ owner, start, count, end: start + count - 1 });
  }
  return entries;
}

function findAllocatableSubIdStart(
  mergedNsRanges: readonly IdInterval[],
  occupied: readonly IdInterval[],
  minStart: number,
  size: number,
): number | null {
  const sortedOccupied = [...occupied].sort((a, b) => a.start - b.start);
  for (const nsRange of mergedNsRanges) {
    let candidate = Math.max(nsRange.start, minStart);
    while (candidate + size - 1 <= nsRange.end) {
      const candidateEnd = candidate + size - 1;
      const conflict = sortedOccupied.find((occ) => occ.start <= candidateEnd && occ.end >= candidate);
      if (!conflict) {
        return candidate;
      }
      candidate = conflict.end + 1;
    }
  }
  return null;
}

export function evaluateSubordinateIdCompatibility(params: {
  uidMapText: string | null;
  gidMapText: string | null;
  subuidText: string | null;
  subgidText: string | null;
  sandboxUsername?: string;
  sandboxUid?: number | null;
  sandboxGid?: number | null;
  requiredCount?: number;
}): SubordinateIdEvaluation {
  const sandboxUsername = params.sandboxUsername ?? FIXED_SANDBOX_USER;
  const sandboxUid = params.sandboxUid ?? null;
  const sandboxGid = params.sandboxGid ?? null;
  const requiredCount = params.requiredCount ?? REQUIRED_SUBID_COUNT;

  const uidMap = parseUidGidMap(params.uidMapText);
  const gidMap = parseUidGidMap(params.gidMapText);
  const isUnprivilegedNamespace = uidMap.isUnprivilegedNamespace || gidMap.isUnprivilegedNamespace;

  if (uidMap.entries.length === 0 || gidMap.entries.length === 0) {
    return {
      status: "unverified",
      uidMappings: uidMap.entries,
      gidMappings: gidMap.entries,
      mergedUidNsRanges: uidMap.mergedNsRanges,
      mergedGidNsRanges: gidMap.mergedNsRanges,
      isUnprivilegedNamespace: false,
      configuredSubuidRange: null,
      configuredSubgidRange: null,
      candidateSubuidRange: null,
      candidateSubgidRange: null,
      blockingCode: "MAP_UNAVAILABLE",
      summary: "无法读取 /proc/self/uid_map 或 /proc/self/gid_map",
      diagnostic: "当前系统未提供 Linux 用户命名空间映射表。",
      suggestedRemediation: null,
    };
  }

  // Verify system account range (0..999 or actual sandboxUid/sandboxGid) is mapped
  const checkUid = sandboxUid ?? 999;
  const checkGid = sandboxGid ?? 999;
  const accountUidMapped = isRangeInsideMerged(checkUid, checkUid, uidMap.mergedNsRanges);
  const accountGidMapped = isRangeInsideMerged(checkGid, checkGid, gidMap.mergedNsRanges);

  const subuidEntries = parseSubIdFile(params.subuidText);
  const subgidEntries = parseSubIdFile(params.subgidText);

  const isSelfOwner = (owner: string, id: number | null) =>
    owner === sandboxUsername || (id !== null && owner === String(id));

  const ownSubuids = subuidEntries.filter((e) => isSelfOwner(e.owner, sandboxUid));
  const otherSubuids = subuidEntries.filter((e) => !isSelfOwner(e.owner, sandboxUid));
  const ownSubgids = subgidEntries.filter((e) => isSelfOwner(e.owner, sandboxGid));
  const otherSubgids = subgidEntries.filter((e) => !isSelfOwner(e.owner, sandboxGid));

  const validOwnUid = ownSubuids.find(
    (e) =>
      e.start >= 65_536 &&
      e.count >= requiredCount &&
      isRangeInsideMerged(e.start, e.start + requiredCount - 1, uidMap.mergedNsRanges) &&
      !otherSubuids.some((o) => o.start <= e.end && o.end >= e.start),
  );
  const validOwnGid = ownSubgids.find(
    (e) =>
      e.start >= 65_536 &&
      e.count >= requiredCount &&
      isRangeInsideMerged(e.start, e.start + requiredCount - 1, gidMap.mergedNsRanges) &&
      !otherSubgids.some((o) => o.start <= e.end && o.end >= e.start),
  );

  const configuredSubuidRange =
    ownSubuids.length > 0 ? `${ownSubuids[0]!.start}-${ownSubuids[0]!.end} (${ownSubuids[0]!.count})` : null;
  const configuredSubgidRange =
    ownSubgids.length > 0 ? `${ownSubgids[0]!.start}-${ownSubgids[0]!.end} (${ownSubgids[0]!.count})` : null;

  // Prefer >= 100000 (standard Linux subuid start, matching 100000..165535 in PVE LXC), fallback to >= 65536
  const candidateUidStart = validOwnUid
    ? validOwnUid.start
    : (findAllocatableSubIdStart(uidMap.mergedNsRanges, otherSubuids, 100_000, requiredCount) ??
      findAllocatableSubIdStart(uidMap.mergedNsRanges, otherSubuids, 65_536, requiredCount));

  const candidateGidStart = validOwnGid
    ? validOwnGid.start
    : (findAllocatableSubIdStart(gidMap.mergedNsRanges, otherSubgids, 100_000, requiredCount) ??
      findAllocatableSubIdStart(gidMap.mergedNsRanges, otherSubgids, 65_536, requiredCount));

  const candidateSubuidRange =
    candidateUidStart !== null ? `${candidateUidStart}-${candidateUidStart + requiredCount - 1}` : null;
  const candidateSubgidRange =
    candidateGidStart !== null ? `${candidateGidStart}-${candidateGidStart + requiredCount - 1}` : null;

  if (accountUidMapped && accountGidMapped && candidateSubuidRange && candidateSubgidRange) {
    const usingExisting = Boolean(validOwnUid && validOwnGid);
    return {
      status: "satisfied",
      uidMappings: uidMap.entries,
      gidMappings: gidMap.entries,
      mergedUidNsRanges: uidMap.mergedNsRanges,
      mergedGidNsRanges: gidMap.mergedNsRanges,
      isUnprivilegedNamespace,
      configuredSubuidRange,
      configuredSubgidRange,
      candidateSubuidRange,
      candidateSubgidRange,
      blockingCode: null,
      summary: usingExisting
        ? `已就绪（subuid ${candidateSubuidRange}，subgid ${candidateSubgidRange}，完整落在当前命名空间有效映射内）`
        : `可安全分配（subuid ${candidateSubuidRange}，subgid ${candidateSubgidRange}，完整落在当前命名空间有效映射内）`,
      diagnostic:
        (ownSubuids.length > 0 && !validOwnUid) || (ownSubgids.length > 0 && !validOwnGid)
          ? `检测到现有 ${sandboxUsername} 的从属 ID 记录（${configuredSubuidRange ?? "无"}）超出当前命名空间有效映射，安装或修复时将自动更正为 ${candidateSubuidRange}。`
          : null,
      suggestedRemediation: null,
    };
  }

  // Construct precise diagnostic explaining why no 65536 block fits
  const formattedUidMap = uidMap.entries
    .map((e) => `${e.nsStart}..${e.nsStart + e.count - 1} -> 外层 ${e.hostStart} (共 ${e.count})`)
    .join("；");
  const maxMappedEnd = uidMap.mergedNsRanges.reduce((acc, r) => Math.max(acc, r.end), 0);
  const conflictWithOtherUsers =
    maxMappedEnd >= 100_000 + requiredCount - 1 &&
    (otherSubuids.length > 0 || otherSubgids.length > 0);

  const blockingCode = conflictWithOtherUsers ? "SUBID_RANGE_CONFLICT" : "LXC_SUBID_UNMAPPED";
  const diagnostic = conflictWithOtherUsers
    ? `当前命名空间已映射 [${formattedUidMap}]，但映射内的 ${requiredCount} 连续 ID 范围已被 /etc/subuid 或 /etc/subgid 中的其他账户（如 ${otherSubuids.map((o) => `${o.owner}:${o.start}:${o.count}`).join(", ")}）占用，导致 ${sandboxUsername} 无法获得有效映射范围内的独立 65536 从属 ID。`
    : `当前非特权容器命名空间仅映射了 [${formattedUidMap}]，缺少可供 Rootless Podman（newuidmap/newgidmap）使用的 ${requiredCount} 个连续从属 UID/GID 映射范围。`;

  const remediation = conflictWithOtherUsers
    ? "建议操作（仅人工维护，Stardust 不会自动修改外层配置）：1) 检查容器内 /etc/subuid 与 /etc/subgid，移除未使用的冲突条目以释放 100000:65536；或 2) 在外层 PVE 宿主机为该非特权 LXC 额外扩展一段 65536 的 lxc.idmap（无需改为特权 LXC，无需关闭 AppArmor 或 seccomp）。"
    : "建议操作（仅人工维护，Stardust 不会自动修改 PVE 宿主机或外层 LXC 配置）：在外层 PVE 宿主机 /etc/subuid 与 /etc/subgid 授权 root:200000:65536，并在 LXC 配置（/etc/pve/lxc/<ID>.conf）中增加 lxc.idmap 外层映射（例如 lxc.idmap: u 0 100000 65536 与 lxc.idmap: u 100000 200000 65536，g 同理），重启 LXC 后即可直接安装；无需启用特权 LXC，严禁关闭 AppArmor 或 seccomp。";

  return {
    status: "admin_required",
    uidMappings: uidMap.entries,
    gidMappings: gidMap.entries,
    mergedUidNsRanges: uidMap.mergedNsRanges,
    mergedGidNsRanges: gidMap.mergedNsRanges,
    isUnprivilegedNamespace,
    configuredSubuidRange,
    configuredSubgidRange,
    candidateSubuidRange,
    candidateSubgidRange,
    blockingCode,
    summary: conflictWithOtherUsers
      ? "命名空间内可用 65536 范围与其他账户冲突"
      : "当前非特权命名空间缺少可用的 65536 从属 UID/GID 映射",
    diagnostic,
    suggestedRemediation: remediation,
  };
}

interface ParsedMountEntry {
  mountPoint: string;
  majorMinor: string;
  rootPath: string;
  fsType: string;
  mountSource: string;
}

export function parseMountInfo(mountInfoText: string | null): ParsedMountEntry[] {
  if (!mountInfoText) return [];
  const entries: ParsedMountEntry[] = [];
  for (const rawLine of mountInfoText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf(" - ");
    if (sep === -1) continue;
    const left = line.slice(0, sep).trim().split(/\s+/);
    const right = line.slice(sep + 3).trim().split(/\s+/);
    if (left.length < 5 || right.length < 2) continue;
    const majorMinor = left[2] ?? "";
    const rootPath = (left[3] ?? "/").replace(/\\040/g, " ");
    const mountPoint = (left[4] ?? "").replace(/\\040/g, " ");
    const fsType = right[0] ?? "";
    const mountSource = (right[1] ?? "").replace(/\\040/g, " ");
    if (!mountPoint) continue;
    entries.push({ mountPoint, majorMinor, rootPath, fsType, mountSource });
  }
  return entries;
}

function findGoverningMount(targetPath: string, mounts: readonly ParsedMountEntry[]): ParsedMountEntry | null {
  const clean = targetPath.length > 1 ? targetPath.replace(/\/+$/, "") : targetPath;
  let best: ParsedMountEntry | null = null;
  for (const m of mounts) {
    if (m.mountPoint === clean || m.mountPoint === "/" || clean.startsWith(`${m.mountPoint}/`)) {
      if (!best || m.mountPoint.length >= best.mountPoint.length) {
        best = m;
      }
    }
  }
  return best;
}

export function parseOsRelease(text: string | null): {
  id: string | null;
  versionId: string | null;
  versionCodename: string | null;
  prettyName: string | null;
} {
  if (!text) return { id: null, versionId: null, versionCodename: null, prettyName: null };
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      v = v.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    } else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
      v = v.slice(1, -1);
    }
    map.set(k, v);
  }
  return {
    id: map.get("ID")?.trim().toLowerCase() || null,
    versionId: map.get("VERSION_ID")?.trim() || null,
    versionCodename: map.get("VERSION_CODENAME")?.trim().toLowerCase() || null,
    prettyName: map.get("PRETTY_NAME")?.trim() || null,
  };
}

function detectVirtualization(params: {
  systemdContainer: string | null;
  proc1Environ: string | null;
  dmiProductName: string | null;
  dmiSysVendor: string | null;
  cpuinfo: string | null;
  isUnprivilegedNamespace: boolean;
}): { kind: VirtualizationKind; label: string } {
  const containerHint = (
    params.systemdContainer?.trim() ||
    (/(?:^|\x00|\s)container=([a-zA-Z0-9_-]+)/.exec(params.proc1Environ ?? "")?.[1] ?? "")
  ).toLowerCase();

  if (containerHint === "lxc" || containerHint === "lxc-libvirt") {
    return {
      kind: "lxc",
      label: params.isUnprivilegedNamespace ? "PVE / Linux 非特权 LXC 容器" : "LXC 容器",
    };
  }
  if (containerHint) {
    return { kind: "container", label: `容器环境 (${containerHint})` };
  }
  if (params.isUnprivilegedNamespace) {
    return { kind: "lxc", label: "非特权容器用户命名空间（疑似 LXC）" };
  }

  const hw = `${params.dmiProductName ?? ""} ${params.dmiSysVendor ?? ""}`.toLowerCase();
  if (hw.includes("kvm") || hw.includes("qemu") || hw.includes("bochs") || hw.includes("proxmox")) {
    return { kind: "kvm", label: "KVM / QEMU 虚拟机" };
  }
  if (
    hw.includes("vmware") ||
    hw.includes("virtualbox") ||
    hw.includes("virtual machine") ||
    hw.includes("xen") ||
    hw.includes("amazon ec2")
  ) {
    return { kind: "vm_other", label: `虚拟机 (${(params.dmiSysVendor || params.dmiProductName || "VM").trim()})` };
  }
  if (params.cpuinfo && /^flags\s*:.*\bhypervisor\b/m.test(params.cpuinfo)) {
    return { kind: "kvm", label: "KVM / Hypervisor 虚拟机" };
  }
  if (params.dmiProductName || params.dmiSysVendor) {
    return { kind: "bare_metal", label: "物理机（Bare Metal）" };
  }
  return { kind: "unknown", label: "未识别虚拟化类型" };
}

function parseMemInfo(
  meminfoText: string | null,
  cgroupMemMaxText: string | null,
  cgroupMemCurText: string | null,
  cgroupSwapMaxText: string | null,
  fallbackTotal: number,
  fallbackFree: number,
): {
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
} {
  if (!meminfoText) {
    return {
      memTotalBytes: fallbackTotal > 0 ? fallbackTotal : null,
      memAvailableBytes: fallbackFree > 0 ? fallbackFree : null,
      swapTotalBytes: null,
      swapFreeBytes: null,
    };
  }
  const kbMap = new Map<string, number>();
  for (const raw of meminfoText.split(/\r?\n/)) {
    const m = /^([A-Za-z_()]+):\s*(\d+)\s*kB/i.exec(raw.trim());
    if (m) kbMap.set(m[1]!, Number(m[2]) * 1024);
  }
  let memTotal = kbMap.get("MemTotal") ?? fallbackTotal;
  let memAvail = kbMap.get("MemAvailable") ?? kbMap.get("MemFree") ?? fallbackFree;
  let swapTotal = kbMap.get("SwapTotal") ?? 0;
  let swapFree = kbMap.get("SwapFree") ?? 0;

  const parseCgLimit = (txt: string | null): number | null => {
    const clean = txt?.trim();
    if (!clean || clean === "max") return null;
    const n = Number(clean);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };

  const cgMemMax = parseCgLimit(cgroupMemMaxText);
  const cgMemCur = parseCgLimit(cgroupMemCurText);
  const cgSwapMax = parseCgLimit(cgroupSwapMaxText);

  if (cgMemMax !== null && cgMemMax < memTotal) {
    memTotal = cgMemMax;
    if (cgMemCur !== null) {
      memAvail = Math.max(0, cgMemMax - cgMemCur);
    } else {
      memAvail = Math.min(memAvail, cgMemMax);
    }
  }
  if (cgSwapMax !== null && cgSwapMax < swapTotal) {
    swapTotal = cgSwapMax;
    swapFree = Math.min(swapFree, cgSwapMax);
  }

  return {
    memTotalBytes: memTotal,
    memAvailableBytes: memAvail,
    swapTotalBytes: swapTotal,
    swapFreeBytes: swapFree,
  };
}

function parsePasswdUser(
  passwdText: string | null,
  username: string,
): { uid: number; gid: number; homeDir: string } | null {
  if (!passwdText) return null;
  for (const raw of passwdText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length >= 6 && parts[0] === username) {
      const uid = Number(parts[2]);
      const gid = Number(parts[3]);
      if (Number.isSafeInteger(uid) && Number.isSafeInteger(gid)) {
        return { uid, gid, homeDir: parts[5]! };
      }
    }
  }
  return null;
}

function parseGroupEntry(
  groupText: string | null,
  groupName: string,
): { gid: number; members: string[] } | null {
  if (!groupText) return null;
  for (const raw of groupText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length >= 4 && parts[0] === groupName) {
      const gid = Number(parts[2]);
      const members = parts[3]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (Number.isSafeInteger(gid)) {
        return { gid, members };
      }
    }
  }
  return null;
}

function formatGiBShort(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes === 0) return "0 B";
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  const mib = bytes / 1024 ** 2;
  return `${Math.round(mib)} MiB`;
}

export async function inspectVerificationReportFile(
  reportPath: string,
  host: PreflightHostInspector,
  options: { enforcePosixPermissions?: boolean; expectedOwnerUid?: number | null } = {},
): Promise<{
  filePresent: boolean;
  provenanceTrusted: boolean;
  provenanceError: string | null;
  report: SandboxVerificationReport | null;
}> {
  const st = await host.statPath(reportPath);
  if (!st.exists) {
    return { filePresent: false, provenanceTrusted: true, provenanceError: null, report: null };
  }
  if (st.isSymbolicLink || !st.isFile || st.nlink !== 1) {
    return {
      filePresent: true,
      provenanceTrusted: false,
      provenanceError: "实机自检报告路径包含符号链接、非普通文件或硬链接（不予采信）。",
      report: null,
    };
  }
  if (st.size <= 0 || st.size > 512 * 1024) {
    return {
      filePresent: true,
      provenanceTrusted: false,
      provenanceError: "实机自检报告文件体积异常（超出 512 KiB 安全上限）。",
      report: null,
    };
  }

  const checkPosix = options.enforcePosixPermissions ?? host.platform === "linux";
  if (checkPosix) {
    if ((st.mode & 0o077) !== 0) {
      return {
        filePresent: true,
        provenanceTrusted: false,
        provenanceError: "实机自检报告文件权限过宽（非 0600 私有权限），存在被非授信进程篡改风险。",
        report: null,
      };
    }
    const expectedUid = options.expectedOwnerUid !== undefined ? options.expectedOwnerUid : host.getProcessUid();
    if (expectedUid !== null && st.uid !== expectedUid && st.uid !== 0) {
      return {
        filePresent: true,
        provenanceTrusted: false,
        provenanceError: `实机自检报告文件所有者异常（uid=${st.uid}），必须由 Core 服务用户或 root 持有。`,
        report: null,
      };
    }
  }

  const rawText = await host.readText(reportPath, 512 * 1024);
  if (!rawText) {
    return {
      filePresent: true,
      provenanceTrusted: false,
      provenanceError: "无法读取实机自检报告内容。",
      report: null,
    };
  }
  try {
    const parsed = JSON.parse(rawText) as SandboxVerificationReport;
    if (
      !parsed ||
      parsed.format !== 1 ||
      typeof parsed.verifiedAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.verifiedAt)) ||
      typeof parsed.baseImage !== "string" ||
      typeof parsed.overallPassed !== "boolean" ||
      !Array.isArray(parsed.scenarios)
    ) {
      return {
        filePresent: true,
        provenanceTrusted: false,
        provenanceError: "实机自检报告 JSON 结构不符合规范（format=1）。",
        report: null,
      };
    }
    return { filePresent: true, provenanceTrusted: true, provenanceError: null, report: parsed };
  } catch {
    return {
      filePresent: true,
      provenanceTrusted: false,
      provenanceError: "实机自检报告 JSON 解析失败。",
      report: null,
    };
  }
}

export interface RunSandboxPreflightOptions {
  host?: PreflightHostInspector;
  stardustSharedRoot: string;
  runtimeRoot?: string;
  workerSocketPath?: string;
  verificationReportPath: string;
  installationId?: string | null;
  runtimeCapabilities?: RuntimeCapabilities | null;
  selfCheckRunning?: boolean;
  enforcePosixReportPermissions?: boolean;
  managementSupport: {
    enabled: boolean;
    sandboxProtocolSupported: boolean;
    protocolVersion: number | null;
    reason: string | null;
  };
}

export async function runSandboxDeploymentPreflight(
  options: RunSandboxPreflightOptions,
): Promise<SandboxPreflightReport> {
  const host = options.host ?? createDefaultPreflightHostInspector();
  const checkedAt = new Date().toISOString();
  const runtimeRoot = options.runtimeRoot ?? FIXED_SANDBOX_RUNTIME_ROOT;
  const workerSocketPath = options.workerSocketPath ?? DEFAULT_SANDBOX_WORKER_SOCKET_PATH;
  const sharedRoot = resolve(options.stardustSharedRoot);

  const staticCheckOnlyNote =
    "静态环境预检通过不等同于实际容器运行能力通过；部署后仍须由独立 stardust-sandbox 账户完成 A–H 实机容器自检。";

  const [
    osReleaseText,
    proc1Comm,
    systemdContainer,
    proc1Environ,
    dmiProduct,
    dmiVendor,
    cpuinfo,
    meminfo,
    cgMemMax,
    cgMemCur,
    cgSwapMax,
    cgCpuMax,
    cgControllersText,
    usernsCloneText,
    maxUserNsText,
    uidMapText,
    gidMapText,
    subuidText,
    subgidText,
    passwdText,
    groupText,
    mountInfoText,
    deploymentMetaText,
    systemdRunDir,
    fuseStat,
    tunStat,
    loopControlStat,
    runtimeDirStat,
    sharedDirStat,
    rootDirStat,
    workerServiceStat,
    workerSocketUnitStat,
    workerStopGuardStat,
    coreDropinStat,
    workerSockStat,
  ] = await Promise.all([
    host.readText("/etc/os-release", 16_384).then((v) => v ?? host.readText("/usr/lib/os-release", 16_384)),
    host.readText("/proc/1/comm", 256),
    host.readText("/run/systemd/container", 256),
    host.readText("/proc/1/environ", 32_768),
    host.readText("/sys/class/dmi/id/product_name", 512),
    host.readText("/sys/class/dmi/id/sys_vendor", 512),
    host.readText("/proc/cpuinfo", 65_536),
    host.readText("/proc/meminfo", 32_768),
    host.readText("/sys/fs/cgroup/memory.max", 128),
    host.readText("/sys/fs/cgroup/memory.current", 128),
    host.readText("/sys/fs/cgroup/memory.swap.max", 128),
    host.readText("/sys/fs/cgroup/cpu.max", 128),
    host.readText("/sys/fs/cgroup/cgroup.controllers", 1024),
    host.readText("/proc/sys/kernel/unprivileged_userns_clone", 64),
    host.readText("/proc/sys/user/max_user_namespaces", 64),
    host.readText("/proc/self/uid_map", 8192),
    host.readText("/proc/self/gid_map", 8192),
    host.readText("/etc/subuid", 65_536),
    host.readText("/etc/subgid", 65_536),
    host.readText("/etc/passwd", 131_072),
    host.readText("/etc/group", 131_072),
    host.readText("/proc/self/mountinfo", 262_144),
    host.readText(FIXED_SANDBOX_DEPLOYMENT_META_PATH, 8192),
    host.statPath("/run/systemd/system"),
    host.statPath("/dev/fuse"),
    host.statPath("/dev/net/tun"),
    host.statPath("/dev/loop-control"),
    host.statPath(runtimeRoot),
    host.statPath(sharedRoot),
    host.statPath("/"),
    host.statPath("/usr/local/lib/systemd/system/stardust-sandbox-worker.service").then(async (entry) => {
      if (entry.isFile) return entry;
      const legacy = await host.statPath("/etc/systemd/user/stardust-sandbox-worker.service");
      return legacy.isFile ? legacy : host.statPath("/etc/systemd/system/stardust-sandbox-worker.service");
    }),
    host.statPath("/usr/local/lib/systemd/system/stardust-sandbox-worker.socket").then(async (entry) => {
      if (entry.isFile) return entry;
      const legacy = await host.statPath("/etc/systemd/user/stardust-sandbox-worker.socket");
      return legacy.isFile ? legacy : host.statPath("/etc/systemd/system/stardust-sandbox-worker.socket");
    }),
    host.statPath("/etc/systemd/system/stardust-sandbox-stop-guard.service"),
    host.statPath("/etc/systemd/system/stardust.service.d/sandbox.conf"),
    host.statPath(workerSocketPath),
  ]);

  const depSpecs = [
    { name: "podman", packageName: "podman", paths: ["/usr/bin/podman", "/usr/local/bin/podman"] },
    { name: "newuidmap", packageName: "uidmap", paths: ["/usr/bin/newuidmap", "/bin/newuidmap"] },
    { name: "newgidmap", packageName: "uidmap", paths: ["/usr/bin/newgidmap", "/bin/newgidmap"] },
    { name: "setfacl", packageName: "acl", paths: ["/usr/bin/setfacl", "/bin/setfacl"] },
    { name: "fuse-overlayfs", packageName: "fuse-overlayfs", paths: ["/usr/bin/fuse-overlayfs", "/usr/local/bin/fuse-overlayfs"] },
    { name: "pasta", packageName: "passt", paths: ["/usr/bin/pasta", "/bin/pasta", "/usr/local/bin/pasta"] },
  ] as const;

  const [aptGetBin, ...depBins] = await Promise.all([
    host.resolveExecutable(["/usr/bin/apt-get", "/bin/apt-get"]),
    ...depSpecs.map((spec) => host.resolveExecutable(spec.paths)),
  ]);

  const osInfo = parseOsRelease(osReleaseText);
  const isLinux = host.platform === "linux";
  const systemdAvailable = isLinux && (proc1Comm?.trim() === "systemd" || systemdRunDir.isDirectory);

  const sandboxUser = parsePasswdUser(passwdText, FIXED_SANDBOX_USER);
  const ipcGroup = parseGroupEntry(groupText, FIXED_SANDBOX_IPC_GROUP);

  const subIdEval = isLinux
    ? evaluateSubordinateIdCompatibility({
        uidMapText,
        gidMapText,
        subuidText,
        subgidText,
        sandboxUsername: FIXED_SANDBOX_USER,
        sandboxUid: sandboxUser?.uid ?? null,
        sandboxGid: sandboxUser?.gid ?? null,
      })
    : {
        status: "unsupported" as const,
        uidMappings: [],
        gidMappings: [],
        mergedUidNsRanges: [],
        mergedGidNsRanges: [],
        isUnprivilegedNamespace: false,
        configuredSubuidRange: null,
        configuredSubgidRange: null,
        candidateSubuidRange: null,
        candidateSubgidRange: null,
        blockingCode: "MAP_UNAVAILABLE" as const,
        summary: `当前操作系统 (${host.platform}) 不支持 Linux 用户命名空间映射`,
        diagnostic: null,
        suggestedRemediation: null,
      };

  const virt = isLinux
    ? detectVirtualization({
        systemdContainer,
        proc1Environ,
        dmiProductName: dmiProduct,
        dmiSysVendor: dmiVendor,
        cpuinfo,
        isUnprivilegedNamespace: subIdEval.isUnprivilegedNamespace,
      })
    : { kind: "unknown" as const, label: `${host.platform} 非 Linux 环境` };

  // CPU quota check for cgroup v2 containers
  let effectiveCpus = host.cpuCount;
  if (cgCpuMax) {
    const parts = cgCpuMax.trim().split(/\s+/);
    if (parts.length === 2 && parts[0] !== "max") {
      const quota = Number(parts[0]);
      const period = Number(parts[1]);
      if (quota > 0 && period > 0) {
        effectiveCpus = Math.max(0.1, Math.min(effectiveCpus, Math.round((quota / period) * 100) / 100));
      }
    }
  }

  const mem = parseMemInfo(meminfo, cgMemMax, cgMemCur, cgSwapMax, host.totalMemoryBytes, host.freeMemoryBytes);
  const cgroupV2 = isLinux && cgControllersText !== null;
  const cgroupControllers = cgControllersText
    ? cgControllersText
        .trim()
        .split(/\s+/)
        .filter(Boolean)
    : [];

  // Mount topology & statfs
  const mounts = parseMountInfo(mountInfoText);
  const rootMount = findGoverningMount("/", mounts);
  const sharedMount = findGoverningMount(sharedRoot, mounts);
  const runtimeMount = runtimeDirStat.exists ? findGoverningMount(runtimeRoot, mounts) : null;

  const [runtimeFs, hostRootFs] = await Promise.all([
    runtimeDirStat.exists ? host.statFs(runtimeRoot) : host.statFs(dirname(runtimeRoot)),
    host.statFs("/"),
  ]);

  const isDedicatedMountpoint = Boolean(
    isLinux &&
      runtimeDirStat.exists &&
      runtimeDirStat.isDirectory &&
      !runtimeDirStat.isSymbolicLink &&
      ((runtimeMount &&
        runtimeMount.mountPoint === runtimeRoot &&
        runtimeMount.majorMinor !== (rootMount?.majorMinor ?? "") &&
        runtimeMount.majorMinor !== (sharedMount?.majorMinor ?? "")) ||
        (runtimeDirStat.dev !== null &&
          rootDirStat.dev !== null &&
          sharedDirStat.dev !== null &&
          runtimeDirStat.dev !== rootDirStat.dev &&
          runtimeDirStat.dev !== sharedDirStat.dev &&
          runtimeMount?.mountPoint === runtimeRoot)),
  );

  let backingKind: MountTopologyInspection["backingKind"] = runtimeDirStat.exists
    ? "shared_system_disk"
    : "unmounted";
  let physicalProtectionVerified = false;
  let thinOrSharedPoolCaveat = false;
  let physicalProtectionNote = "尚未创建独立挂载点；当前路径位于系统根磁盘分区。";

  if (isDedicatedMountpoint && runtimeMount) {
    const loopMatch = /^\/dev\/(loop\d+)$/.exec(runtimeMount.mountSource);
    if (loopMatch) {
      const backingPath = (await host.readText(`/sys/block/${loopMatch[1]}/loop/backing_file`, 1024))?.trim() ?? null;
      const backingSt = backingPath ? await host.statPath(backingPath) : null;
      if (backingSt?.exists && backingSt.blocks !== null) {
        const alloc = backingSt.blocks * 512;
        if (sharedDirStat.dev !== null && backingSt.dev === sharedDirStat.dev && alloc < backingSt.size) {
          backingKind = "sparse_loopback";
          physicalProtectionVerified = false;
          physicalProtectionNote = `警告：独立回环挂载卷 (${backingPath}) 为稀疏文件（已分配 ${formatGiBShort(alloc)} < 标称 ${formatGiBShort(backingSt.size)}），写满时仍可能耗尽 Core 所在分区。`;
        } else {
          backingKind = "preallocated_loopback";
          physicalProtectionVerified = true;
          physicalProtectionNote = `已挂载物理空间完整预分配的独立 ext4 回环卷 (${runtimeMount.mountSource})，不会耗尽 Core 所在磁盘空间。`;
        }
      } else {
        backingKind = "dedicated_block_or_volume";
        physicalProtectionVerified = false;
        thinOrSharedPoolCaveat = true;
        physicalProtectionNote = `已挂载回环设备 (${runtimeMount.mountSource})，但当前权限下无法读取底层 backing_file 预分配块状态。`;
      }
    } else {
      backingKind = "dedicated_block_or_volume";
      const maybeThinOrPool =
        virt.kind === "lxc" ||
        virt.kind === "container" ||
        runtimeMount.fsType === "zfs" ||
        runtimeMount.fsType === "btrfs" ||
        runtimeMount.mountSource.startsWith("/dev/mapper/") ||
        runtimeMount.rootPath !== "/";
      thinOrSharedPoolCaveat = maybeThinOrPool;
      physicalProtectionVerified = !maybeThinOrPool;
      physicalProtectionNote = maybeThinOrPool
        ? `已挂载独立文件系统（${runtimeMount.mountSource || "独立挂载卷"} · ${runtimeMount.fsType || "fs"}），具备独立文件系统容量上限；若外层宿主机使用 LVM-thin 或 ZFS 共享存储池，底层共享池耗尽保护需由外层宿主机保证，容器内无法直接核实。`
        : `已挂载独立块设备分区（${runtimeMount.mountSource} · ${runtimeMount.fsType}），具备独立磁盘空间边界。`;
    }
  } else if (runtimeDirStat.exists) {
    physicalProtectionNote = "与系统根分区或 Stardust Core 共用同一文件系统，缺少独立磁盘耗尽保护（仅供管理员技术验证）。";
  }

  const mountTopology: MountTopologyInspection = {
    runtimeRoot,
    runtimeDirExists: runtimeDirStat.exists && runtimeDirStat.isDirectory && !runtimeDirStat.isSymbolicLink,
    isDedicatedMountpoint,
    mountPoint: runtimeMount?.mountPoint ?? null,
    fsType: runtimeMount?.fsType ?? null,
    mountSource: runtimeMount?.mountSource ?? null,
    deviceId: runtimeDirStat.dev,
    coreSharedDeviceId: sharedDirStat.dev,
    rootDeviceId: rootDirStat.dev,
    backingKind,
    physicalProtectionVerified,
    thinOrSharedPoolCaveat,
    physicalProtectionNote,
    totalBytes: runtimeFs.totalBytes,
    freeBytes: runtimeFs.freeBytes,
    availableBytes: runtimeFs.availableBytes,
    hostRootTotalBytes: hostRootFs.totalBytes,
    hostRootFreeBytes: hostRootFs.freeBytes,
    hostRootAvailableBytes: hostRootFs.availableBytes,
  };

  // Loopback device capability check (Mode B)
  // Linux kernel forbids mounting ext4 loop devices inside non-init user namespaces (e.g. unprivileged LXC)!
  let loopDeviceSupported = false;
  let loopDeviceUnsupportedReason: string | null = null;
  if (!isLinux) {
    loopDeviceUnsupportedReason = "当前不是 Linux 宿主机。";
  } else if (subIdEval.isUnprivilegedNamespace || virt.kind === "lxc" || virt.kind === "container") {
    loopDeviceSupported = false;
    loopDeviceUnsupportedReason =
      "当前处于非特权容器/用户命名空间（如 PVE 非特权 LXC），Linux 内核禁止在非初始用户命名空间内挂载 ext4 回环块设备。请在 PVE 宿主机侧为 /var/lib/stardust-sandbox 配置独立挂载点（模式 A）或选用系统磁盘验证模式（模式 C）。";
  } else if (!loopControlStat.exists || !loopControlStat.isCharacterDevice) {
    loopDeviceSupported = false;
    loopDeviceUnsupportedReason = "未检测到 /dev/loop-control 字符设备，当前宿主机内核未启用安全的 loop 回环卷能力。";
  } else {
    loopDeviceSupported = true;
  }

  // Deployment metadata (if already installed)
  let configuredStorageMode: SandboxStorageMode | null = null;
  let configuredLoopbackSizeGb: number | null = null;
  let metaSocketActivation: boolean | null = null;
  if (deploymentMetaText) {
    try {
      const parsedMeta = JSON.parse(deploymentMetaText) as {
        storageMode?: unknown;
        loopbackSizeGb?: unknown;
        socketActivation?: unknown;
      };
      if (
        parsedMeta.storageMode === "existing_mount" ||
        parsedMeta.storageMode === "loopback_image" ||
        parsedMeta.storageMode === "system_disk"
      ) {
        configuredStorageMode = parsedMeta.storageMode;
      }
      if (typeof parsedMeta.loopbackSizeGb === "number" && Number.isSafeInteger(parsedMeta.loopbackSizeGb)) {
        configuredLoopbackSizeGb = parsedMeta.loopbackSizeGb;
      }
      if (typeof parsedMeta.socketActivation === "boolean") {
        metaSocketActivation = parsedMeta.socketActivation;
      }
    } catch {
      // Ignore malformed optional deployment metadata.
    }
  }
  if (!configuredStorageMode && (workerServiceStat.isFile || coreDropinStat.isFile)) {
    configuredStorageMode =
      backingKind === "preallocated_loopback"
        ? "loopback_image"
        : isDedicatedMountpoint
          ? "existing_mount"
          : "system_disk";
  }

  const runtimeInstalled = Boolean(
    isLinux &&
      sandboxUser &&
      (workerServiceStat.isFile || workerSocketUnitStat.isFile) &&
      workerStopGuardStat.isFile &&
      coreDropinStat.isFile,
  );
  const socketActivationEnabled =
    workerSocketUnitStat.isFile
      ? true
      : workerServiceStat.isFile
        ? false
        : metaSocketActivation;

  const deployment: SandboxDeploymentStateSummary = {
    installed: runtimeInstalled,
    workerConfigured: coreDropinStat.isFile && workerStopGuardStat.isFile,
    workerSocketPresent: workerSockStat.isSocket,
    workerUnitPresent: workerServiceStat.isFile,
    workerSocketUnitPresent: workerSocketUnitStat.isFile,
    socketActivationEnabled,
    configuredStorageMode,
    configuredLoopbackSizeGb,
    runtimeUsername: sandboxUser ? FIXED_SANDBOX_USER : null,
    runtimeUid: sandboxUser?.uid ?? null,
    runtimeGid: sandboxUser?.gid ?? null,
    ipcGroupConfigured: Boolean(ipcGroup),
  };

  // Verification report provenance & drift evaluation
  const caps = options.runtimeCapabilities ?? null;
  const reportInspect = await inspectVerificationReportFile(options.verificationReportPath, host, {
    ...(options.enforcePosixReportPermissions !== undefined
      ? { enforcePosixPermissions: options.enforcePosixReportPermissions }
      : {}),
  });
  const verification = evaluateSandboxVerificationState({
    report: reportInspect.report,
    reportFilePresent: reportInspect.filePresent,
    provenanceTrusted: reportInspect.provenanceTrusted,
    provenanceError: reportInspect.provenanceError,
    selfCheckRunning: Boolean(options.selfCheckRunning),
    current: {
      runtimeInstalled,
      installationId: options.installationId ?? null,
      baseImage: caps?.baseImageName ?? DEFAULT_SANDBOX_BASE_IMAGE,
      baseImagePresent: caps?.baseImagePresent ?? null,
      baseImageId: caps?.baseImageId ?? null,
      podmanVersion: caps?.podmanVersion ?? null,
      runtimeUid: sandboxUser?.uid ?? caps?.runtimeUser.uid ?? null,
      subuidRange: subIdEval.configuredSubuidRange
        ? subIdEval.configuredSubuidRange.split(" ")[0] ?? null
        : null,
      subgidRange: subIdEval.configuredSubgidRange
        ? subIdEval.configuredSubgidRange.split(" ")[0] ?? null
        : null,
      storageDriver: caps?.storageDriver ?? null,
      cgroupVersion: cgroupV2 ? "v2" : caps?.cgroupVersion ?? null,
      storageMode: configuredStorageMode,
      dedicatedVolumeMounted: isDedicatedMountpoint,
      graphRootDev: runtimeDirStat.exists ? runtimeDirStat.dev : null,
    },
  });

  // Storage mode options (A, B, C)
  const hostAvailBytes = hostRootFs.availableBytes ?? runtimeFs.availableBytes ?? 0;
  const maxAllocatableLoopGb =
    hostAvailBytes > MIN_LOOPBACK_HOST_HEADROOM_BYTES
      ? Math.floor((hostAvailBytes - MIN_LOOPBACK_HOST_HEADROOM_BYTES) / 1024 ** 3)
      : 0;
  const maxLoopSizeGb = Math.min(MAX_LOOPBACK_SIZE_GB, Math.max(0, maxAllocatableLoopGb));
  const modeBAvailable =
    loopDeviceSupported &&
    !isDedicatedMountpoint &&
    maxLoopSizeGb >= MIN_LOOPBACK_SIZE_GB;
  const modeBDisabledReason = !loopDeviceSupported
    ? loopDeviceUnsupportedReason
    : isDedicatedMountpoint
      ? `/var/lib/stardust-sandbox 已存在独立挂载点（${mountTopology.mountSource ?? "已挂载"}），拒绝覆盖已有挂载点，请直接选用模式 A。`
      : maxLoopSizeGb < MIN_LOOPBACK_SIZE_GB
        ? `所在磁盘剩余可用空间（${formatGiBShort(hostAvailBytes)}）不足以在保留 2 GiB 系统安全余量的前提下预分配至少 ${MIN_LOOPBACK_SIZE_GB} GiB 独立镜像卷。`
        : null;

  const storageModes: SandboxStorageModeOption[] = [
    {
      mode: "existing_mount",
      label: "A. 使用现有独立挂载点（推荐）",
      available: isDedicatedMountpoint && backingKind !== "sparse_loopback",
      recommended: true,
      technicalVerificationOnly: false,
      disabledReason: !isDedicatedMountpoint
        ? "尚未在固定路径 /var/lib/stardust-sandbox 检测到独立挂载点（支持独立磁盘、独立 LVM 卷或 PVE LXC 独立 mp 挂载点），禁止静默回退至系统根磁盘。"
        : backingKind === "sparse_loopback"
          ? "当前挂载点为稀疏（sparse）回环镜像，无法提供可靠的宿主机磁盘耗尽保护。"
          : null,
      description:
        "直接使用管理员挂载至 /var/lib/stardust-sandbox 的独立磁盘、LVM 逻辑卷或 PVE LXC 独立挂载卷，写满沙盒卷不会波及根分区与 Core SQLite 数据库。",
      warning: thinOrSharedPoolCaveat
        ? "底层存储提示：独立挂载卷可限制单个文件系统容量上限，但若外层宿主机使用 LVM-thin 或 ZFS 共享存储池，仍需在外层监控共享池总余量。"
        : null,
    },
    {
      mode: "loopback_image",
      label: "B. 创建物理预分配独立磁盘镜像",
      available: modeBAvailable,
      recommended: !isDedicatedMountpoint && modeBAvailable,
      technicalVerificationOnly: false,
      disabledReason: modeBDisabledReason,
      description:
        "复用 S1.1 物理空间预分配（fallocate/dd + 非稀疏块校验 + nodiscard）创建固定容量的独立 ext4 镜像卷并挂载至 /var/lib/stardust-sandbox，同时强制保留至少 2 GiB 宿主机安全余量。",
      warning: modeBAvailable
        ? `创建时将立即实际占用所填 GiB 磁盘物理空间（默认建议 ${Math.min(DEFAULT_LOOPBACK_SIZE_GB, maxLoopSizeGb)} GiB，当前最多可分配 ${maxLoopSizeGb} GiB）。`
        : null,
      defaultSizeGb: Math.max(MIN_LOOPBACK_SIZE_GB, Math.min(DEFAULT_LOOPBACK_SIZE_GB, maxLoopSizeGb || DEFAULT_LOOPBACK_SIZE_GB)),
      minSizeGb: MIN_LOOPBACK_SIZE_GB,
      maxSizeGb: Math.max(MIN_LOOPBACK_SIZE_GB, maxLoopSizeGb),
    },
    {
      mode: "system_disk",
      label: "C. 使用系统磁盘（仅供技术验证）",
      available: isLinux && !isDedicatedMountpoint,
      recommended: false,
      technicalVerificationOnly: true,
      disabledReason: !isLinux
        ? "仅支持 Linux 环境。"
        : isDedicatedMountpoint
          ? "/var/lib/stardust-sandbox 已是独立挂载点，请直接选用模式 A，系统不会卸载或更改已有挂载点。"
          : null,
      description:
        "直接在现有系统磁盘上创建 /var/lib/stardust-sandbox 运行目录，适合无独立挂载卷时的快速技术验证。",
      warning:
        "缺少独立磁盘空间隔离保护（容器与镜像写入与系统/Core 共用分区），仅用于管理员技术验证，不会因此开放 Agent 自动执行。",
    },
  ];

  // Build the 16 structured preflight items
  const depItems = depSpecs.map((spec, idx) => ({
    name: spec.name,
    packageName: spec.packageName,
    present: Boolean(depBins[idx]),
    binaryPath: depBins[idx] ?? null,
  }));
  const missingDeps = depItems.filter((d) => !d.present);

  const usernsEnabled =
    isLinux &&
    (usernsCloneText === null || usernsCloneText.trim() === "1") &&
    (maxUserNsText === null || Number(maxUserNsText.trim()) > 0);

  const requiredControllers = ["cpu", "memory", "pids"];
  const missingControllers = requiredControllers.filter((c) => !cgroupControllers.includes(c));
  const cgroupOk = cgroupV2 && missingControllers.length === 0;

  const isDebian13 = Boolean(
    osInfo.id === "debian" &&
      ((osInfo.versionId !== null && /^13(?:\.|$)/.test(osInfo.versionId)) ||
        osInfo.versionCodename === "trixie"),
  );
  const isDebian13X64 = Boolean(isLinux && host.arch === "x64" && isDebian13);
  const osStatus: PreflightItemStatus = !isLinux
    ? "unsupported"
    : host.arch !== "x64" && host.arch !== "arm64"
      ? "unsupported"
      : isDebian13X64
        ? "satisfied"
        : osInfo.id === "debian" || osInfo.id === "ubuntu"
          ? "unverified"
          : "admin_required";

  const memEnough = mem.memTotalBytes !== null && mem.memTotalBytes >= 1024 * 1024 * 1024; // >= 1 GiB

  // TUN device (/dev/net/tun) existence & actual unprivileged R/W open capability probe (required by pasta during image build;
  // zero ioctl/TUNSETIFF is issued, so probing creates no network interface and has zero host side effects).
  let tunDeviceAvailable = false;
  let tunDeviceError: string | null = null;
  if (!isLinux) {
    tunDeviceAvailable = false;
    tunDeviceError = "UNSUPPORTED_PLATFORM";
  } else if (!tunStat.exists) {
    tunDeviceAvailable = false;
    tunDeviceError = "ENOENT";
  } else if (!tunStat.isCharacterDevice) {
    tunDeviceAvailable = false;
    tunDeviceError = "NOT_CHAR_DEVICE";
  } else if (typeof host.probeDeviceRw === "function") {
    const tunProbe = await host.probeDeviceRw("/dev/net/tun");
    tunDeviceAvailable = tunProbe.ok;
    tunDeviceError = tunProbe.ok ? null : (tunProbe.errorCode ?? "OPEN_FAILED");
  } else if ((tunStat.mode & 0o777) !== 0o600 && (tunStat.mode & 0o006) !== 0o006) {
    tunDeviceAvailable = false;
    tunDeviceError = "MODE_NOT_WORLD_RW";
  } else {
    tunDeviceAvailable = true;
    tunDeviceError = null;
  }

  const isContainerVirt = virt.kind === "lxc" || virt.kind === "container";
  const tunValue = !isLinux
    ? "不支持"
    : tunDeviceAvailable
      ? "/dev/net/tun 字符设备就绪（可读写访问）"
      : !tunStat.exists
        ? "未检测到 /dev/net/tun"
        : !tunStat.isCharacterDevice
          ? "/dev/net/tun 不是有效的字符设备"
          : tunDeviceError === "MODE_NOT_WORLD_RW" || tunDeviceError === "EACCES"
            ? "/dev/net/tun 权限不足（非特权账户不可读写）"
            : `/dev/net/tun 实际访问被拒绝（${tunDeviceError ?? "OPEN_FAILED"}）`;

  const tunDetail =
    !isLinux || tunDeviceAvailable
      ? null
      : !tunStat.exists
        ? isContainerVirt
          ? "当前非特权 LXC 容器内缺少 /dev/net/tun 字符设备，Rootless Podman (pasta) 无法在构建基础镜像阶段配置网络命名空间。"
          : "宿主机缺少 /dev/net/tun 字符设备，Rootless Podman (pasta) 无法在构建基础镜像阶段配置网络命名空间。"
        : !tunStat.isCharacterDevice
          ? "/dev/net/tun 路径存在但不是内核 TUN 字符设备（c 10:200），pasta 无法创建构建期网络接口。"
          : tunDeviceError === "MODE_NOT_WORLD_RW" || tunDeviceError === "EACCES"
            ? "/dev/net/tun 设备节点已存在，但权限不满足 0666（crw-rw-rw-），导致非特权 stardust-sandbox 账户无法读写该设备。"
            : isContainerVirt
              ? `/dev/net/tun 设备节点已存在，但实际读写打开失败（${tunDeviceError ?? "OPEN_FAILED"}），常见于外层 LXC 未放行 cgroup2 设备控制列表（c 10:200 rwm）。`
              : `/dev/net/tun 设备节点已存在，但实际读写打开失败（${tunDeviceError ?? "OPEN_FAILED"}），请确认宿主机已加载 tun 内核模块。`;

  const tunRemediation =
    !isLinux || tunDeviceAvailable
      ? null
      : isContainerVirt
        ? "请由管理员在外层 PVE 宿主机为该 LXC 配置 /dev/net/tun 设备直通（例如在 /etc/pve/lxc/<CTID>.conf 中添加 dev0: /dev/net/tun，或添加 lxc.cgroup2.devices.allow: c 10:200 rwm 与 lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file），重启 LXC 容器后再执行安装；无需改为特权 LXC。该设备仅用于基础镜像构建期 pasta 网络命名空间，Agent 沙盒容器默认固定 --network=none 断网隔离。"
        : "请由宿主机管理员加载 tun 内核模块（modprobe tun）并确认 /dev/net/tun 字符设备权限为 0666（crw-rw-rw-）。该设备仅用于基础镜像构建期 pasta 网络命名空间，Agent 沙盒容器默认固定 --network=none 断网隔离。";

  const checks: SandboxPreflightCheckItem[] = [
    {
      id: "os_kernel",
      label: "操作系统与内核",
      status: osStatus,
      statusLabel: statusLabelForPreflight(osStatus),
      value: isLinux
        ? `${osInfo.prettyName ?? osInfo.id ?? "Linux"} · ${host.arch} · Kernel ${host.kernelRelease}`
        : `${host.platform} (${host.arch})`,
      detail: !isLinux
        ? "Stardust Linux Sandbox Runtime 依赖 Linux 用户命名空间、cgroup v2 与 Rootless Podman，不支持非 Linux 宿主机。"
        : !isDebian13X64
          ? "官方正式支持基线为 Debian 13 x86_64；其他发行版可能需要管理员确认软件源包名称。"
          : null,
      remediation: null,
      blockingForInstall: !isLinux || osStatus === "unsupported",
    },
    {
      id: "systemd",
      label: "systemd 服务环境",
      status: !isLinux ? "unsupported" : systemdAvailable ? "satisfied" : "unsatisfied",
      statusLabel: statusLabelForPreflight(!isLinux ? "unsupported" : systemdAvailable ? "satisfied" : "unsatisfied"),
      value: systemdAvailable ? "PID 1 = systemd（可用）" : "未检测到 systemd",
      detail: !systemdAvailable && isLinux ? "Worker 服务隔离、Socket Activation 与用户级 cgroup 委派均依赖 systemd。" : null,
      remediation: null,
      blockingForInstall: !systemdAvailable,
    },
    {
      id: "virtualization",
      label: "虚拟化类型",
      status: !isLinux ? "unsupported" : "satisfied",
      statusLabel: statusLabelForPreflight(!isLinux ? "unsupported" : "satisfied"),
      value: virt.label,
      detail:
        virt.kind === "lxc"
          ? "检测到非特权 LXC 容器环境；需开启 nesting=1 并确保外层 UID/GID 映射覆盖 Runtime 从属 ID 范围，且不支持容器内 loop 挂载 ext4。"
          : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "compute_resources",
      label: "可用 CPU / 内存 / Swap",
      status: !isLinux ? "unsupported" : memEnough ? "satisfied" : "admin_required",
      statusLabel: statusLabelForPreflight(!isLinux ? "unsupported" : memEnough ? "satisfied" : "admin_required"),
      value: `${effectiveCpus} vCPU · 内存 ${formatGiBShort(mem.memAvailableBytes)} 可用 / ${formatGiBShort(mem.memTotalBytes)} 总计 · Swap ${formatGiBShort(mem.swapTotalBytes)}`,
      detail: !memEnough && isLinux ? "可用总内存低于 1 GiB，构建镜像或运行 512 MiB 沙盒可能触发宿主机内存不足（OOM）。" : null,
      remediation: null,
      blockingForInstall: isLinux && !memEnough,
    },
    {
      id: "cgroup_v2",
      label: "cgroup v2 与隔离控制器",
      status: !isLinux
        ? "unsupported"
        : cgroupOk
          ? "satisfied"
          : cgroupV2
            ? "admin_required"
            : "unsatisfied",
      statusLabel: statusLabelForPreflight(
        !isLinux ? "unsupported" : cgroupOk ? "satisfied" : cgroupV2 ? "admin_required" : "unsatisfied",
      ),
      value: cgroupV2
        ? `cgroup v2 · [${cgroupControllers.join(", ") || "无控制器"}]`
        : isLinux
          ? "未启用统一 cgroup v2 层级"
          : "不支持",
      detail:
        isLinux && !cgroupOk
          ? cgroupV2
            ? `缺少必需控制器 [${missingControllers.join(", ")}]，无法对沙盒施加硬性的 CPU / 内存 / 进程数隔离。`
            : "内核未启用 cgroup v2 统一层级，无法提供真实的 CPU、内存、PIDs 与 Freezer 硬隔离。"
          : null,
      remediation: null,
      blockingForInstall: !cgroupV2,
    },
    {
      id: "user_namespace",
      label: "用户命名空间能力",
      status: !isLinux ? "unsupported" : usernsEnabled ? "satisfied" : "admin_required",
      statusLabel: statusLabelForPreflight(!isLinux ? "unsupported" : usernsEnabled ? "satisfied" : "admin_required"),
      value: !isLinux
        ? "不支持"
        : usernsEnabled
          ? `已启用${maxUserNsText ? ` (max_user_namespaces=${maxUserNsText.trim()})` : ""}`
          : "非特权 UserNS 被禁用",
      detail:
        isLinux && !usernsEnabled
          ? "内核禁用了非特权用户命名空间（unprivileged_userns_clone=0 或 max_user_namespaces=0），Rootless Podman 无法运行。"
          : null,
      remediation:
        isLinux && !usernsEnabled
          ? "请由宿主机管理员启用 kernel.unprivileged_userns_clone=1 且确保 user.max_user_namespaces >= 15000（LXC 需开启 nesting=1）。"
          : null,
      blockingForInstall: !usernsEnabled,
    },
    {
      id: "uid_gid_mapping",
      label: "当前进程 UID/GID 映射",
      status: !isLinux
        ? "unsupported"
        : subIdEval.uidMappings.length > 0 && subIdEval.gidMappings.length > 0
          ? "satisfied"
          : "unverified",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : subIdEval.uidMappings.length > 0 && subIdEval.gidMappings.length > 0
            ? "satisfied"
            : "unverified",
      ),
      value:
        subIdEval.uidMappings.length > 0
          ? subIdEval.uidMappings
              .map((m) => `${m.nsStart}→${m.hostStart} (${m.count})`)
              .join(", ")
          : "未读取",
      detail: subIdEval.isUnprivilegedNamespace
        ? "当前处于外层已映射的非特权用户命名空间；内层 Rootless Podman 的从属 UID/GID 必须完整落在此映射范围内。"
        : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "subordinate_id",
      label: "subordinate UID/GID 可用范围",
      status: subIdEval.status,
      statusLabel: statusLabelForPreflight(subIdEval.status),
      value: subIdEval.summary,
      detail: subIdEval.diagnostic,
      remediation: subIdEval.suggestedRemediation,
      blockingForInstall: subIdEval.status !== "satisfied",
    },
    {
      id: "host_dependencies",
      label: "Podman 与系统依赖",
      status: !isLinux
        ? "unsupported"
        : missingDeps.length === 0
          ? "satisfied"
          : aptGetBin
            ? "unsatisfied"
            : "admin_required",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : missingDeps.length === 0
            ? "satisfied"
            : aptGetBin
              ? "unsatisfied"
              : "admin_required",
      ),
      value:
        missingDeps.length === 0
          ? "已全部安装 (podman, uidmap, acl, fuse-overlayfs, passt)"
          : `待安装：${missingDeps.map((d) => d.name).join(", ")}${aptGetBin ? "（安装流程将自动通过 apt 补齐）" : ""}`,
      detail:
        missingDeps.length > 0 && !aptGetBin
          ? "缺少必要运行工具且当前环境无 apt-get，需管理员手动安装对应软件包。"
          : null,
      remediation: null,
      blockingForInstall: isLinux && missingDeps.length > 0 && !aptGetBin,
    },
    {
      id: "fuse_device",
      label: "FUSE 设备 (/dev/fuse)",
      status: !isLinux
        ? "unsupported"
        : fuseStat.exists && fuseStat.isCharacterDevice
          ? "satisfied"
          : "unverified",
      statusLabel: statusLabelForPreflight(
        !isLinux ? "unsupported" : fuseStat.exists && fuseStat.isCharacterDevice ? "satisfied" : "unverified",
      ),
      value: fuseStat.exists && fuseStat.isCharacterDevice ? "/dev/fuse 字符设备就绪" : "未检测到 /dev/fuse",
      detail:
        isLinux && (!fuseStat.exists || !fuseStat.isCharacterDevice)
          ? "未检测到 /dev/fuse；Linux 5.13+ 在 ext4 上可使用内核原生 rootless overlay，但在 ZFS 等底层文件系统上 fuse-overlayfs 需要 /dev/fuse。"
          : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "tun_device",
      label: "TUN 设备 (/dev/net/tun)",
      status: !isLinux ? "unsupported" : tunDeviceAvailable ? "satisfied" : "admin_required",
      statusLabel: statusLabelForPreflight(!isLinux ? "unsupported" : tunDeviceAvailable ? "satisfied" : "admin_required"),
      value: tunValue,
      detail: tunDetail,
      remediation: tunRemediation,
      blockingForInstall: isLinux && !tunDeviceAvailable && caps?.baseImagePresent !== true,
    },
    {
      id: "runtime_account_service",
      label: "Runtime 账户与 Worker 服务",
      status: !isLinux
        ? "unsupported"
        : runtimeInstalled && workerSockStat.isSocket
          ? "satisfied"
          : runtimeInstalled
            ? "admin_required"
            : "unsatisfied",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : runtimeInstalled && workerSockStat.isSocket
            ? "satisfied"
            : runtimeInstalled
              ? "admin_required"
              : "unsatisfied",
      ),
      value: !runtimeInstalled
        ? sandboxUser
          ? `账户 ${FIXED_SANDBOX_USER} (UID ${sandboxUser.uid}) 已存在，Worker 服务未部署`
          : "尚未安装"
        : `${FIXED_SANDBOX_USER} (UID ${sandboxUser?.uid}) · ${
            socketActivationEnabled ? "Socket Activation" : "常驻 Worker"
          } · Socket ${workerSockStat.isSocket ? "已就绪" : "未就绪"}`,
      detail:
        runtimeInstalled && !workerSockStat.isSocket
          ? `未检测到受控套接字 ${workerSocketPath}，可使用「修复 Runtime」恢复服务与套接字。`
          : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "runtime_directory_mount",
      label: "Runtime 目录与挂载点",
      status: !isLinux
        ? "unsupported"
        : isDedicatedMountpoint && backingKind !== "sparse_loopback"
          ? "satisfied"
          : backingKind === "sparse_loopback"
            ? "admin_required"
            : "unverified",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : isDedicatedMountpoint && backingKind !== "sparse_loopback"
            ? "satisfied"
            : backingKind === "sparse_loopback"
              ? "admin_required"
              : "unverified",
      ),
      value: isDedicatedMountpoint
        ? `${runtimeRoot}（独立挂载点 · ${mountTopology.fsType ?? "fs"} · ${mountTopology.mountSource ?? "volume"}）`
        : runtimeDirStat.exists
          ? `${runtimeRoot}（系统磁盘目录，非独立挂载点）`
          : `${runtimeRoot}（尚未创建，非独立挂载点）`,
      detail: mountTopology.physicalProtectionNote,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "disk_capacity_protection",
      label: "磁盘容量、剩余空间与保护方式",
      status: !isLinux
        ? "unsupported"
        : isDedicatedMountpoint && physicalProtectionVerified
          ? "satisfied"
          : isDedicatedMountpoint && thinOrSharedPoolCaveat
            ? "unverified"
            : "unsatisfied",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : isDedicatedMountpoint && physicalProtectionVerified
            ? "satisfied"
            : isDedicatedMountpoint && thinOrSharedPoolCaveat
              ? "unverified"
              : "unsatisfied",
      ),
      value: isDedicatedMountpoint
        ? `独立卷可用 ${formatGiBShort(runtimeFs.availableBytes)} / 总量 ${formatGiBShort(runtimeFs.totalBytes)} · ${
            physicalProtectionVerified ? "物理空间已隔离" : "文件系统限额独立（底层共享池未核实）"
          }`
        : `系统磁盘可用 ${formatGiBShort(hostRootFs.availableBytes)} / 总量 ${formatGiBShort(hostRootFs.totalBytes)} · 无独立卷保护`,
      detail: thinOrSharedPoolCaveat ? mountTopology.physicalProtectionNote : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "base_image",
      label: "官方沙盒基础镜像",
      status: !isLinux
        ? "unsupported"
        : caps?.baseImagePresent === true
          ? "satisfied"
          : runtimeInstalled
            ? "unsatisfied"
            : "unverified",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : caps?.baseImagePresent === true
            ? "satisfied"
            : runtimeInstalled
              ? "unsatisfied"
              : "unverified",
      ),
      value:
        caps?.baseImagePresent === true
          ? `${caps.baseImageName}（已构建${caps.baseImageSizeBytes ? ` · ${formatGiBShort(caps.baseImageSizeBytes)}` : ""}）`
          : `${caps?.baseImageName ?? DEFAULT_SANDBOX_BASE_IMAGE}（${runtimeInstalled ? "未构建" : "安装时构建"}）`,
      detail: null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "verification_report",
      label: "A–H 实机容器自检报告",
      status: !isLinux
        ? "unsupported"
        : verification.status === "passed"
          ? "satisfied"
          : verification.status === "failed"
            ? "unsatisfied"
            : "unverified",
      statusLabel: statusLabelForPreflight(
        !isLinux
          ? "unsupported"
          : verification.status === "passed"
            ? "satisfied"
            : verification.status === "failed"
              ? "unsatisfied"
              : "unverified",
      ),
      value: `${verification.statusLabel}${
        verification.report
          ? `（${verification.report.scenarios.filter((s) => s.passed).length}/${verification.report.scenarios.length} 项）`
          : ""
      }`,
      detail: verification.staleReasons.length > 0 ? verification.staleReasons.join(" ") : null,
      remediation: null,
      blockingForInstall: false,
    },
    {
      id: "management_protocol",
      label: "特权管理服务 Sandbox 协议",
      status: !options.managementSupport.enabled
        ? "admin_required"
        : options.managementSupport.sandboxProtocolSupported
          ? "satisfied"
          : "admin_required",
      statusLabel: statusLabelForPreflight(
        options.managementSupport.enabled && options.managementSupport.sandboxProtocolSupported
          ? "satisfied"
          : "admin_required",
      ),
      value: !options.managementSupport.enabled
        ? "软件管理已禁用（当前仅只读展示）"
        : options.managementSupport.sandboxProtocolSupported
          ? `已支持 (protocol v${options.managementSupport.protocolVersion ?? 1})`
          : "旧版管理服务（不支持 Sandbox 管理协议）",
      detail: options.managementSupport.reason,
      remediation:
        options.managementSupport.enabled && !options.managementSupport.sandboxProtocolSupported
          ? "请先通过「软件更新」升级至包含 S1.2 管理器的正式发布包，或由宿主机管理员执行 sudo bash install.sh --refresh-manager 更新特权管理器。"
          : null,
      blockingForInstall: !options.managementSupport.enabled || !options.managementSupport.sandboxProtocolSupported,
    },
  ];

  const blockingReasons: { code: string; message: string }[] = [];
  for (const item of checks) {
    if (item.blockingForInstall) {
      blockingReasons.push({
        code: item.id.toUpperCase(),
        message: `${item.label}：${item.detail ?? item.value}`,
      });
    }
  }
  const anyStorageAvailable = storageModes.some((m) => m.available);
  if (isLinux && !anyStorageAvailable) {
    blockingReasons.push({
      code: "NO_AVAILABLE_STORAGE_MODE",
      message: "当前没有可用的 Runtime 存储模式，请检查磁盘剩余空间或挂载点状态。",
    });
  }

  return {
    checkedAt,
    runtimeRoot,
    staticCheckOnlyNote,
    platformSupported: isLinux,
    installAllowed: isLinux && blockingReasons.length === 0,
    blockingReasons,
    hostSummary: {
      osName: isLinux ? (osInfo.prettyName ?? osInfo.id ?? "Linux") : host.platform,
      osId: osInfo.id,
      osVersionId: osInfo.versionId,
      kernelRelease: host.kernelRelease,
      arch: host.arch,
      systemdAvailable,
      virtualization: virt.kind,
      virtualizationLabel: virt.label,
      cpuCores: effectiveCpus,
      memoryTotalBytes: mem.memTotalBytes,
      memoryAvailableBytes: mem.memAvailableBytes,
      swapTotalBytes: mem.swapTotalBytes,
      swapFreeBytes: mem.swapFreeBytes,
      cgroupV2,
      cgroupControllers,
      fuseDeviceAvailable: fuseStat.exists && fuseStat.isCharacterDevice,
      tunDeviceAvailable,
      tunDeviceError,
      loopDeviceSupported,
      loopDeviceUnsupportedReason,
    },
    subordinateIds: subIdEval,
    mountTopology,
    deployment,
    storageModes,
    dependencies: {
      aptGetAvailable: Boolean(aptGetBin),
      items: depItems,
    },
    managementSupport: options.managementSupport,
    verification,
    checks,
  };
}
