import { closeModal, inlineNotice, modalNotice, openModal } from "./modal-ui.js";
import {
  createAttrTag,
  createKvGrid,
  createStatusTag,
  createThinBar,
  type KvItem,
  type StatusTagTone,
} from "./ui-primitives.js";

type StorageOperation = "list" | "read" | "write" | "delete";
type StorageSortField = "name" | "type" | "size" | "mtime";
type StorageSortOrder = "asc" | "desc";
type CapacityUnit = "MiB" | "GiB";

interface StorageSettings {
  quotaEnabled: boolean;
  quotaBytes: number;
  minFreeDiskBytes: number;
  maxFileBytes: number;
}

interface StorageFilesystemCapacity {
  status: "ok" | "unavailable";
  totalBytes: number | null;
  freeBytes: number | null;
  availableBytes: number | null;
  usedBytes: number | null;
  totalBytesBigInt: string | null;
  freeBytesBigInt: string | null;
  availableBytesBigInt: string | null;
  usedBytesBigInt: string | null;
  exactSafeInteger: boolean;
  diagnostic: { code: string; message: string } | null;
}

interface StorageRootDirectoryUsage {
  name: string;
  protected: boolean;
  description?: string;
  bytes: number | null;
  fileCount: number | null;
  directoryCount: number | null;
  complete: boolean;
}

interface StorageUsageSummary {
  totalBytes: number | null;
  totalBytesBigInt: string | null;
  fileCount: number | null;
  directoryCount: number | null;
  unsafeEntryCount: number;
  rootDirectories: StorageRootDirectoryUsage[];
  lastScanAt: string | null;
  scanStatus: "idle" | "scanning" | "stale" | "error";
  complete: boolean;
  lastScanError: { code: string; message: string } | null;
}

interface StorageOverview {
  available: boolean;
  defaultDirectories: string[];
  filesystem: StorageFilesystemCapacity;
  usage: StorageUsageSummary;
  quota: {
    settings: StorageSettings;
    overQuota: boolean;
    quotaRemainingBytes: number | null;
    diskWritableBytes: number | null;
    effectiveWritableBytes: number | null;
    inFlightReservedBytes: number;
  };
  backup: {
    includedInSharedBackup: boolean;
    compressedArchiveLimitBytes: number;
    uncompressedExtractLimitBytes: number;
    maxArchiveEntries: number;
    status: "ok" | "approaching_limit" | "exceeds_limit" | "unknown";
    warning: string | null;
  };
  suspendedGrantsCount?: number;
}

interface StorageEntryInfo {
  name: string;
  path: string;
  type: "file" | "directory" | "unsafe";
  size: number | null;
  sizeState: "known" | "pending" | "unknown";
  mtime: string | null;
  protected: boolean;
  description?: string;
  unsafeReason?: "symlink" | "hardlink" | "special" | "untrusted_temp";
}

interface StorageListResult {
  path: string;
  breadcrumbs: { label: string; path: string }[];
  parentPath: string | null;
  entries: StorageEntryInfo[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  sort: StorageSortField;
  order: StorageSortOrder;
}

interface StarcorePermissionDeclaration {
  directory: string;
  operations: StorageOperation[];
  description?: string;
}

interface StarcoreDirectoryPermissionItem {
  directory: string;
  protected: boolean;
  declaredOperations: StorageOperation[];
  read: boolean;
  write: boolean;
  delete: boolean;
  sandboxReadonly: boolean;
  suspendedGrant?: {
    reason: "identity_changed";
    read: boolean;
    write: boolean;
    delete: boolean;
    sandboxReadonly: boolean;
  };
}

interface SandboxMountPlan {
  starcoreId: string;
  implementedRuntime: false;
  configuredDirectories: string[];
  mounts: {
    directory: string;
    mountPath: string;
    mode: "ro";
    valid: boolean;
    invalidReason?: string;
  }[];
  previewLines: string[];
}

interface StarcorePermissionsView {
  starcoreId: string;
  starcoreName: string;
  installed: boolean;
  enabled: boolean;
  declaredStorage: StarcorePermissionDeclaration[];
  directories: StarcoreDirectoryPermissionItem[];
  sandboxPlan: SandboxMountPlan;
}

interface SandboxRuntimeDiagnosticItem {
  code: string;
  message: string;
}

interface SandboxRuntimeCapabilitiesView {
  status: "available" | "degraded" | "unavailable" | "unknown";
  checkedAt: string | null;
  probeMode: "unprobed" | "lightweight" | "verified";
  executionMode?: "worker_bridge" | "direct" | "unconfigured";
  platform: string;
  arch: string;
  podmanInstalled: boolean;
  podmanBinary: string | null;
  podmanVersion: string | null;
  ociRuntime: string | null;
  rootless: boolean | null;
  userNamespace: boolean | null;
  subuidConfigured: boolean | null;
  subgidConfigured: boolean | null;
  newuidmapAvailable: boolean | null;
  capabilityBoundingSetOk: boolean | null;
  cgroupVersion: string | null;
  cgroupControllers: string[];
  cpuLimitAvailable: boolean | null;
  memoryLimitAvailable: boolean | null;
  pidsLimitAvailable: boolean | null;
  freezeResumeAvailable: boolean | null;
  persistenceAvailable: boolean | null;
  readonlyMountAvailable: boolean | null;
  networkIsolationAvailable: boolean | null;
  diskHardQuotaAvailable: boolean;
  diskHardQuotaDetail: string;
  diskProtection?: {
    dedicatedVolumeMounted: boolean;
    volumeBackingType?: "dedicated_block_device" | "preallocated_loopback" | "sparse_loopback" | "unverified_mount" | "shared_filesystem";
    volumeProtectionVerified?: boolean;
    runtimeTotalLimitBytes: number | null;
    perSandboxHardQuotaAvailable: boolean;
    directoryUsageBytes: number | null;
    filesystemFreeBytes: number | null;
    filesystemAvailableBytes: number | null;
    effectiveProtectionLevel: "per_sandbox_hard_quota" | "dedicated_runtime_volume" | "none";
    detail: string;
  };
  workerBridge?: {
    configured: boolean;
    connected: boolean;
    socketPath: string | null;
    protocolVersion: string | null;
    workerPid: number | null;
    workerSha: string | null;
    coreSha: string | null;
    versionMatched: boolean | null;
    socketActivation: boolean | null;
  };
  baseImageName: string;
  baseImagePresent: boolean | null;
  runtimeUser: {
    uid: number | null;
    gid: number | null;
    username: string | null;
  };
  storageDriver: string | null;
  systemdCompatibility: {
    summary: string;
  };
  warnings: SandboxRuntimeDiagnosticItem[];
  failureReasons: SandboxRuntimeDiagnosticItem[];
}

interface SandboxVerificationScenarioView {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  summary: string;
  error?: string;
}

interface SandboxRuntimeStatusView {
  stage: string;
  agentExposureEnabled: boolean;
  capabilities: SandboxRuntimeCapabilitiesView;
  discoveredInstances?: {
    id: string;
    displayName: string | null;
    starcoreId: string | null;
    state: string;
    reconfigurationRequired: boolean;
    adminInterventionRequired: boolean;
    adminInterventionReason: string | null;
    rootfsPreservationMode: "base_image" | "committed_rootfs_snapshot";
  }[];
  verificationReport: {
    verifiedAt: string;
    podmanVersion: string | null;
    baseImage: string;
    baseImageSizeBytes: number | null;
    overallPassed: boolean;
    scenarios: SandboxVerificationScenarioView[];
  } | null;
}

interface StoragePermissionsOverview {
  rootDirectories: { name: string; protected: boolean; description?: string }[];
  starcores: StarcorePermissionsView[];
}

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const PAGE_LIMIT = 100;

let sharedControlToken = "";

class StorageClientError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "StorageClientError";
    this.code = code;
    this.status = status;
  }
}

async function ensureControlToken(signal?: AbortSignal, forceRefresh = false): Promise<string> {
  if (sharedControlToken && !forceRefresh) return sharedControlToken;
  const res = await fetch("/api/v1/control-session", {
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new StorageClientError("STORAGE_ACCESS_DENIED", res.status, "无法获取管理端会话令牌，请检查访问来源。");
  }
  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new StorageClientError("STORAGE_ACCESS_DENIED", 403, "管理端会话令牌为空。");
  }
  sharedControlToken = data.token;
  return sharedControlToken;
}

async function storageApi<T>(
  url: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  retried = false,
): Promise<T> {
  const method = options.method ?? "GET";
  const timeout = AbortSignal.timeout(15_000);
  const fetchSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const token = await ensureControlToken(fetchSignal);

  const headers: Record<string, string> = {
    "X-Stardust-Control-Token": token,
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, {
    method,
    cache: "no-store",
    signal: fetchSignal,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  if (res.status === 403 && !retried) {
    const errPayload = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (errPayload.error === "STORAGE_ACCESS_DENIED" || errPayload.error === "UNAVAILABLE") {
      sharedControlToken = "";
      await ensureControlToken(fetchSignal, true);
      return await storageApi<T>(url, options, true);
    }
    throw new StorageClientError(
      errPayload.error ?? "STORAGE_ACCESS_DENIED",
      403,
      errPayload.message ?? "当前请求未被授权。",
    );
  }

  const payload = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) {
    throw new StorageClientError(
      payload.error ?? "STORAGE_UNAVAILABLE",
      res.status,
      payload.message ?? mapStorageErrorText(payload.error),
    );
  }
  return payload;
}

export function mapStorageErrorText(code?: string): string {
  switch (code) {
    case "STORAGE_UNAVAILABLE":
      return "Storage 资源目录当前不可用，请检查服务目录权限与挂载状态。";
    case "INVALID_STORAGE_PATH":
      return "文件或目录路径包含非法字符、保留名称或越界路径段。";
    case "STORAGE_ACCESS_DENIED":
      return "存储访问被拒绝，请检查系统权限或管理会话状态。";
    case "FILE_NOT_FOUND":
      return "目标文件不存在，可能已被移动或删除。";
    case "DIRECTORY_NOT_FOUND":
      return "目标目录不存在，请刷新目录列表。";
    case "TARGET_ALREADY_EXISTS":
      return "同名文件或目录已存在。";
    case "DIRECTORY_NOT_EMPTY":
      return "目录非空，需明确确认递归删除。";
    case "PROTECTED_DIRECTORY":
      return "根级默认资源目录受系统保护，不支持删除、移动或重命名。";
    case "UNSAFE_FILE_TYPE":
      return "检测到符号链接、多硬链接或特殊文件，已拒绝执行该操作。";
    case "STORAGE_QUOTA_EXCEEDED":
      return "超出 Storage 配额上限，请清理空间或调高配额后再试。";
    case "DISK_SPACE_INSUFFICIENT":
      return "所在文件系统剩余可用空间不足（需保留最小安全空间）。";
    case "FILE_TOO_LARGE":
      return "文件体积超出单文件大小上限。";
    case "UPLOAD_INTERRUPTED":
      return "文件上传已取消或中断，临时文件已清理。";
    case "STORAGE_SCAN_FAILED":
      return "存储占用扫描未完成，当前显示最近一次有效结果。";
    case "STORAGE_PERMISSION_DENIED":
      return "星核缺少目标目录所需的访问授权。";
    default:
      return "存储操作未能完成，请稍后重试。";
  }
}

export function formatBinaryBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "未知";
  }
  if (bytes === 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  if (bytes < GIB) return `${(bytes / MIB).toFixed(bytes < 10 * MIB ? 2 : 1)} MiB`;
  if (bytes < TIB) return `${(bytes / GIB).toFixed(bytes < 10 * GIB ? 2 : 1)} GiB`;
  return `${(bytes / TIB).toFixed(2)} TiB`;
}

function bytesToUnitDisplay(bytes: number): { value: string; unit: CapacityUnit } {
  if (bytes >= GIB && bytes % GIB === 0) {
    return { value: String(bytes / GIB), unit: "GiB" };
  }
  if (bytes >= GIB && (bytes / GIB) >= 1 && Number((bytes / GIB).toFixed(2)) * GIB === bytes) {
    return { value: String(Number((bytes / GIB).toFixed(2))), unit: "GiB" };
  }
  return { value: String(Math.max(0, Math.round((bytes / MIB) * 100) / 100)), unit: "MiB" };
}

function parseUnitInputToBytes(rawVal: string, unit: CapacityUnit, allowZero: boolean): number | null {
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || (allowZero ? num < 0 : num <= 0)) return null;
  const factor = unit === "GiB" ? GIB : MIB;
  const bytes = Math.round(num * factor);
  if (!Number.isSafeInteger(bytes) || (allowZero ? bytes < 0 : bytes < 1)) return null;
  return bytes;
}

function formatShortMtime(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const pad = (n: number) => String(n).padStart(2, "0");
  if (sameYear) {
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function formatFileTypeLabel(entry: StorageEntryInfo): string {
  if (entry.type === "directory") return "文件夹";
  if (entry.type === "unsafe") {
    if (entry.unsafeReason === "symlink") return "链接异常";
    if (entry.unsafeReason === "hardlink") return "多硬链接";
    if (entry.unsafeReason === "untrusted_temp") return "未知临时项";
    return "特殊节点";
  }
  const dotIdx = entry.name.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < entry.name.length - 1) {
    const ext = entry.name.slice(dotIdx + 1).toUpperCase();
    if (ext.length <= 8 && /^[A-Z0-9]+$/.test(ext)) return ext;
  }
  return "文件";
}

function createEntrySvgIcon(entry: StorageEntryInfo): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("storage-entry-icon");
  svg.dataset.kind = entry.type;

  const paths: string[] = [];
  if (entry.type === "directory") {
    paths.push("M3 6h6l2 2.5H21v10.5H3V6z");
    if (entry.protected) {
      paths.push("M12 11.5v4", "M10 13.5h4");
    }
  } else if (entry.type === "unsafe") {
    paths.push("M12 4L21 19.5H3L12 4z", "M12 10v4.2", "M12 16.8h.01");
  } else {
    const ext = (entry.name.split(".").pop() ?? "").toLowerCase();
    if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext)) {
      paths.push("M4 4h16v16H4z", "M8.5 9.5h.01", "M4 16.5l4.5-4.5 3.5 3.5 3-3 5 4");
    } else {
      paths.push("M6 3.5h8.5L19 8v12.5H6V3.5z", "M14 3.5V8.5h5", "M9 13h6", "M9 16.5h4.5");
    }
  }

  for (const d of paths) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function formatDeclaredOpsLabel(ops: readonly StorageOperation[]): string {
  if (!ops.length) return "未声明";
  const labels: string[] = [];
  if (ops.includes("list") || ops.includes("read")) labels.push("读");
  if (ops.includes("write")) labels.push("写");
  if (ops.includes("delete")) labels.push("删");
  return `声明：${labels.join("/")}`;
}

function buildSandboxPreviewText(directories: readonly string[]): string {
  if (directories.length === 0) {
    return "/mnt/\n└── （未授权任何只读目录）";
  }
  const lines = ["/mnt/"];
  directories.forEach((dir, idx) => {
    lines.push(`${idx === directories.length - 1 ? "└──" : "├──"} ${dir}/`);
  });
  return lines.join("\n");
}

function renderStarcorePermissionsEditor(
  view: StarcorePermissionsView,
  onSaved: (updated: StarcorePermissionsView) => void,
  editorSource: "storage-page" | "starcore-subpage" = "storage-page",
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "storage-perm-editor";
  wrap.dataset.starcoreId = view.starcoreId;

  const statusLine = document.createElement("div");
  statusLine.className = "storage-perm-status-bar";
  const statusLeft = document.createElement("div");
  statusLeft.className = "storage-perm-status-tags";
  statusLeft.append(
    createStatusTag(
      !view.installed ? "未装载" : view.enabled ? "星核已启用" : "星核已停用",
      !view.installed ? "neutral" : view.enabled ? "ok" : "warn",
    ),
    createAttrTag(view.starcoreId),
  );
  if (!view.enabled) {
    const inactiveHint = document.createElement("span");
    inactiveHint.className = "context-note";
    inactiveHint.textContent = "星核停用期间 Host 接口已自动阻断；已保存文件与授权策略仍安全保留。";
    statusLeft.append(inactiveHint);
  }
  statusLine.append(statusLeft);
  wrap.append(statusLine);

  const feedbackEl = document.createElement("p");
  const notice = inlineNotice(feedbackEl);
  wrap.append(feedbackEl);

  const suspendedItems = view.directories.filter((d) => Boolean(d.suspendedGrant));
  if (suspendedItems.length > 0) {
    const suspendedBanner = document.createElement("div");
    suspendedBanner.className = "sd-alert-banner";
    suspendedBanner.dataset.tone = "warn";
    suspendedBanner.dataset.suspendedPermBanner = view.starcoreId;
    const textSpan = document.createElement("span");
    const names = suspendedItems.map((d) => `「${d.directory}」`).join("、");
    textSpan.textContent = `目录 ${names} 的底层文件系统标识已变更（如备份恢复或外部重建）。为防止不可信目录静默继承权限，原有授权已挂起；核实目录内容后可恢复原勾选并点击「保存权限配置」重新生效。`;
    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "setup-secondary sd-btn-compact";
    restoreBtn.textContent = "填入挂起前授权";
    restoreBtn.addEventListener("click", () => {
      for (const item of suspendedItems) {
        const sg = item.suspendedGrant!;
        const grp = hostInputs.get(item.directory);
        if (grp) {
          grp.read.checked = sg.read;
          grp.write.checked = sg.write;
          grp.delete.checked = sg.delete;
        }
        const sb = sandboxInputs.get(item.directory);
        if (sb) {
          sb.checked = sg.sandboxReadonly;
          sb.dispatchEvent(new Event("change"));
        }
      }
      notice.show("已填入挂起前的授权勾选，请核实无误后点击「保存权限配置」确认生效。", "info");
    });
    suspendedBanner.append(textSpan, " ", restoreBtn);
    wrap.append(suspendedBanner);
  }

  const columns = document.createElement("div");
  columns.className = "storage-perm-columns";

  // Left Column: Starcore Storage Host R/W/D Matrix
  const hostPanel = document.createElement("section");
  hostPanel.className = "storage-perm-box";
  const hostHead = document.createElement("header");
  hostHead.className = "storage-perm-box-head";
  const hostTitle = document.createElement("h3");
  hostTitle.textContent = "星核文件访问权限（Storage Host）";
  const hostDesc = document.createElement("p");
  hostDesc.className = "context-note";
  hostDesc.textContent = "控制此星核通过 Core Host 接口操作目录的权限。声明不等于授权；写入权限不自动包含删除权限。";
  hostHead.append(hostTitle, hostDesc);

  const hostTableWrap = document.createElement("div");
  hostTableWrap.className = "storage-perm-table-wrap";
  const hostTable = document.createElement("table");
  hostTable.className = "storage-perm-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const col of ["目录", "星核声明", "读取", "写入", "删除"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = col;
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = document.createElement("tbody");
  const hostInputs = new Map<
    string,
    { read: HTMLInputElement; write: HTMLInputElement; delete: HTMLInputElement }
  >();

  for (const item of view.directories) {
    const tr = document.createElement("tr");
    tr.dataset.permDir = item.directory;

    const dirTd = document.createElement("td");
    dirTd.className = "storage-perm-dir-cell";
    const dirNameSpan = document.createElement("span");
    dirNameSpan.className = "storage-perm-dir-name";
    dirNameSpan.textContent = item.directory;
    dirTd.append(dirNameSpan);
    if (!item.protected) {
      dirTd.append(createAttrTag("自定义"));
    }
    if (item.suspendedGrant) {
      dirTd.append(createStatusTag("待重新确认", "warn"));
    }

    const declTd = document.createElement("td");
    if (item.declaredOperations.length > 0) {
      declTd.append(createStatusTag(formatDeclaredOpsLabel(item.declaredOperations), "active"));
    } else {
      const noneSpan = document.createElement("span");
      noneSpan.className = "context-note";
      noneSpan.textContent = "未声明";
      declTd.append(noneSpan);
    }

    const makeCheckCell = (checked: boolean, opLabel: string, opKey: string) => {
      const td = document.createElement("td");
      td.className = "storage-perm-check-cell";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      input.dataset.hostPerm = `${item.directory}:${opKey}`;
      input.setAttribute("aria-label", `${view.starcoreName} ${item.directory} ${opLabel}权限`);
      td.append(input);
      return { td, input };
    };

    const rCell = makeCheckCell(item.read, "读取", "read");
    const wCell = makeCheckCell(item.write, "写入", "write");
    const dCell = makeCheckCell(item.delete, "删除", "delete");
    hostInputs.set(item.directory, {
      read: rCell.input,
      write: wCell.input,
      delete: dCell.input,
    });

    tr.append(dirTd, declTd, rCell.td, wCell.td, dCell.td);
    tbody.append(tr);
  }

  hostTable.append(thead, tbody);
  hostTableWrap.append(hostTable);
  hostPanel.append(hostHead, hostTableWrap);

  // Right Column: Future Sandbox Read-Only Mount Grants
  const sandboxPanel = document.createElement("section");
  sandboxPanel.className = "storage-perm-box";
  const sbHead = document.createElement("header");
  sbHead.className = "storage-perm-box-head";
  const sbTitleRow = document.createElement("div");
  sbTitleRow.className = "storage-perm-title-row";
  const sbTitle = document.createElement("h3");
  sbTitle.textContent = "沙盒目录授权（未来只读挂载计划）";
  sbTitleRow.append(sbTitle, createAttrTag("仅只读挂载计划"));
  const sbDesc = document.createElement("p");
  sbDesc.className = "context-note";
  sbDesc.textContent = "独立配置未来该星核所属 Sandbox 可只读访问的根级目录。当前尚未启动真实沙盒运行时。";
  sbHead.append(sbTitleRow, sbDesc);

  const sbList = document.createElement("div");
  sbList.className = "storage-sandbox-check-list";
  const sandboxInputs = new Map<string, HTMLInputElement>();

  const previewTitle = document.createElement("div");
  previewTitle.className = "storage-mount-preview-head";
  const previewLabel = document.createElement("span");
  previewLabel.className = "small-label";
  previewLabel.textContent = "MOUNT PLAN PREVIEW · 未来挂载计划预览（非运行态）";
  previewTitle.append(previewLabel);

  const previewPre = document.createElement("pre");
  previewPre.className = "storage-mount-preview";

  const refreshMountPreview = () => {
    const selected: string[] = [];
    for (const item of view.directories) {
      if (sandboxInputs.get(item.directory)?.checked) {
        selected.push(item.directory);
      }
    }
    previewPre.textContent = buildSandboxPreviewText(selected);
  };

  for (const item of view.directories) {
    const row = document.createElement("label");
    row.className = "storage-sandbox-row";
    const left = document.createElement("span");
    left.className = "storage-sandbox-row-left";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = item.sandboxReadonly;
    cb.dataset.sandboxPerm = item.directory;
    cb.setAttribute("aria-label", `${view.starcoreName} 沙盒只读挂载 ${item.directory}`);
    const nameSpan = document.createElement("span");
    nameSpan.className = "storage-perm-dir-name";
    nameSpan.textContent = item.directory;
    left.append(cb, nameSpan);

    const modeTag = createStatusTag(
      cb.checked ? "只读 (/mnt)" : item.suspendedGrant?.sandboxReadonly ? "挂起待确认" : "未授权",
      cb.checked ? "ok" : item.suspendedGrant?.sandboxReadonly ? "warn" : "neutral",
    );
    cb.addEventListener("change", () => {
      modeTag.textContent = cb.checked ? "只读 (/mnt)" : "未授权";
      modeTag.dataset.tone = cb.checked ? "ok" : "neutral";
      refreshMountPreview();
    });

    sandboxInputs.set(item.directory, cb);
    row.append(left, modeTag);
    sbList.append(row);
  }

  refreshMountPreview();
  sandboxPanel.append(sbHead, sbList, previewTitle, previewPre);

  columns.append(hostPanel, sandboxPanel);

  const actionsBar = document.createElement("div");
  actionsBar.className = "storage-perm-actions";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "setup-primary";
  saveBtn.dataset.storageSavePerm = view.starcoreId;
  saveBtn.textContent = "保存权限配置";

  const revokeAllBtn = document.createElement("button");
  revokeAllBtn.type = "button";
  revokeAllBtn.className = "setup-secondary";
  revokeAllBtn.textContent = "清空全部授权";

  revokeAllBtn.addEventListener("click", () => {
    for (const grp of hostInputs.values()) {
      grp.read.checked = false;
      grp.write.checked = false;
      grp.delete.checked = false;
    }
    for (const cb of sandboxInputs.values()) {
      cb.checked = false;
      cb.dispatchEvent(new Event("change"));
    }
    notice.show("已取消勾选，点击「保存权限配置」后持久化生效。", "info");
  });

  saveBtn.addEventListener("click", () => {
    saveBtn.disabled = true;
    revokeAllBtn.disabled = true;
    const starcorePermissions: Record<string, { read: boolean; write: boolean; delete: boolean }> = {};
    for (const [dir, grp] of hostInputs.entries()) {
      starcorePermissions[dir] = {
        read: grp.read.checked,
        write: grp.write.checked,
        delete: grp.delete.checked,
      };
    }
    const sandboxDirectories: string[] = [];
    for (const [dir, cb] of sandboxInputs.entries()) {
      if (cb.checked) sandboxDirectories.push(dir);
    }

    void storageApi<{ permissions: StarcorePermissionsView }>(
      `/api/v1/storage/permissions/${encodeURIComponent(view.starcoreId)}`,
      {
        method: "PUT",
        body: { starcorePermissions, sandboxDirectories },
      },
    )
      .then((res) => {
        onSaved(res.permissions);
        notice.show("已保存星核访问权限与沙盒只读目录授权。", "ok");
        window.dispatchEvent(
          new CustomEvent("stardust-storage-permissions-updated", {
            detail: { starcoreId: view.starcoreId, source: editorSource },
          }),
        );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "保存权限失败。";
        notice.show(msg, "error");
      })
      .finally(() => {
        saveBtn.disabled = false;
        revokeAllBtn.disabled = false;
      });
  });

  actionsBar.append(saveBtn, revokeAllBtn);
  wrap.append(columns, actionsBar);
  return wrap;
}

export function createStarcoreStoragePermissionsPanel(starcoreId: string, starcoreName: string): HTMLElement {
  const stack = document.createElement("div");
  stack.className = "sd-panel-stack";
  stack.dataset.starcoreStoragePage = starcoreId;

  const panelSection = document.createElement("section");
  panelSection.className = "sd-panel-section";
  const heading = document.createElement("div");
  heading.className = "sd-panel-heading";
  const kicker = document.createElement("span");
  kicker.className = "small-label";
  kicker.textContent = "STORAGE & SANDBOX";
  const h2 = document.createElement("h2");
  h2.textContent = `${starcoreName} 资源存储与沙盒授权`;
  const desc = document.createElement("p");
  desc.textContent = "分别管理此星核通过 Storage Host 读写目录的权限，以及未来所属 Sandbox 的 /mnt 只读目录挂载计划。";
  heading.append(kicker, h2, desc);

  const body = document.createElement("div");
  body.className = "sd-panel-body is-wide";
  const loading = document.createElement("p");
  loading.className = "context-note";
  loading.textContent = "正在读取存储目录授权状态…";
  body.append(loading);

  panelSection.append(heading, body);
  stack.append(panelSection);

  let loadingSeq = 0;
  const load = async () => {
    const seq = ++loadingSeq;
    try {
      const data = await storageApi<StoragePermissionsOverview>("/api/v1/storage/permissions");
      if (seq !== loadingSeq) return;
      const target = data.starcores.find((s) => s.starcoreId === starcoreId);
      if (!target) {
        const empty = document.createElement("p");
        empty.className = "sd-empty-note";
        empty.textContent = "未找到该星核的存储权限记录。";
        body.replaceChildren(empty);
        return;
      }
      let currentViewRef = target;
      body.replaceChildren(
        renderStarcorePermissionsEditor(
          currentViewRef,
          (updated) => {
            currentViewRef = updated;
          },
          "starcore-subpage",
        ),
      );
    } catch (err) {
      if (seq !== loadingSeq) return;
      const errNote = document.createElement("p");
      errNote.className = "sd-alert-banner";
      errNote.textContent = err instanceof Error ? err.message : "无法读取存储权限信息。";
      body.replaceChildren(errNote);
    }
  };

  window.addEventListener("hashchange", () => {
    if (location.hash === `#/extensions/installed/${starcoreId}/storage`) {
      void load();
    }
  });
  window.addEventListener("stardust-storage-permissions-updated", (ev) => {
    const detail = (ev as CustomEvent<{ starcoreId?: string; source?: string }>).detail;
    if (detail?.source === "starcore-subpage" && detail?.starcoreId === starcoreId) return;
    if (!detail?.starcoreId || detail.starcoreId !== starcoreId || location.hash === `#/extensions/installed/${starcoreId}/storage`) {
      void load();
    }
  });

  queueMicrotask(() => {
    if (location.hash === `#/extensions/installed/${starcoreId}/storage`) {
      void load();
    }
  });

  // Also load lazily when the section becomes visible.
  const observer = new MutationObserver(() => {
    const sec = stack.closest<HTMLElement>(".nav-page");
    if (sec && !sec.hidden && body.firstElementChild === loading) {
      void load();
    }
  });
  if (typeof document !== "undefined" && document.body) {
    observer.observe(document.body, { attributes: true, subtree: true, attributeFilter: ["hidden"] });
  }

  return stack;
}

export function initializeStorageUI(): void {
  const pageSection = document.querySelector<HTMLElement>('[data-page="/model/storage"]');
  if (!pageSection) return;

  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

  const feedbackEl = el("storage-feedback");
  const pageNotice = inlineNotice(feedbackEl);

  const bannerEl = el("storage-service-banner");
  const bannerTitle = el("storage-banner-title");
  const bannerDesc = el("storage-banner-desc");

  const metricsEl = el("storage-overview-metrics");

  const quotaBadge = el("storage-quota-badge");
  const quotaPrimary = el("storage-quota-primary");
  const quotaDenomWrap = el("storage-quota-denom-wrap");
  const quotaDenom = el("storage-quota-denom");
  const quotaCaption = el("storage-quota-caption");
  const quotaBarSlot = el("storage-quota-bar-slot");
  const quotaSpecs = el("storage-quota-specs");

  const fsBadge = el("storage-fs-badge");
  const fsPrimary = el("storage-fs-primary");
  const fsDenomWrap = el("storage-fs-denom-wrap");
  const fsDenom = el("storage-fs-denom");
  const fsCaption = el("storage-fs-caption");
  const fsBarSlot = el("storage-fs-bar-slot");
  const fsSpecs = el("storage-fs-specs");

  const breadcrumbsEl = el("storage-breadcrumbs");
  const upBtn = el<HTMLButtonElement>("storage-up-btn");
  const mkdirBtn = el<HTMLButtonElement>("storage-mkdir-btn");
  const uploadBtn = el<HTMLButtonElement>("storage-upload-btn");
  const fileInput = el<HTMLInputElement>("storage-file-input");
  const rescanBtn = el<HTMLButtonElement>("storage-rescan-btn");
  const listRefreshBtn = el<HTMLButtonElement>("storage-list-refresh-btn");
  const headerRefreshBtn = document.getElementById("storage-refresh") as HTMLButtonElement | null;

  const uploadStrip = el("storage-upload-strip");
  const uploadStripName = el("storage-upload-name");
  const uploadStripStats = el("storage-upload-stats");
  const uploadStripBarSlot = el("storage-upload-bar-slot");
  const uploadCancelBtn = el<HTMLButtonElement>("storage-upload-cancel");

  const tableBody = el("storage-table-body");
  const emptyState = el("storage-empty-state");
  const paginationEl = el("storage-pagination");

  const permTabsEl = el("storage-perm-tabs");
  const permBodyEl = el("storage-perm-body");
  const sandboxProbeBtn = document.getElementById("sandbox-runtime-probe-btn") as HTMLButtonElement | null;
  const sandboxRuntimePanel = document.getElementById("sandbox-runtime-panel");

  // Settings Modal
  const settingsDialog = el<HTMLDialogElement>("storage-settings-dialog");
  const settingsFeedback = el("storage-settings-feedback");
  const settingsNotice = modalNotice(settingsDialog, settingsFeedback);
  const settingsForm = el<HTMLFormElement>("storage-settings-form");
  const quotaEnabledInput = el<HTMLInputElement>("storage-setting-quota-enabled");
  const quotaValueInput = el<HTMLInputElement>("storage-setting-quota-value");
  const quotaUnitSelect = el<HTMLSelectElement>("storage-setting-quota-unit");
  const minFreeValueInput = el<HTMLInputElement>("storage-setting-minfree-value");
  const minFreeUnitSelect = el<HTMLSelectElement>("storage-setting-minfree-unit");
  const maxFileValueInput = el<HTMLInputElement>("storage-setting-maxfile-value");
  const maxFileUnitSelect = el<HTMLSelectElement>("storage-setting-maxfile-unit");
  const settingsLivePreview = el("storage-settings-live-preview");
  const settingsQuotaWarn = el("storage-settings-quota-warn");

  // Action Modal (reused cleanly for mkdir / rename / move / delete / conflict)
  const actionDialog = el<HTMLDialogElement>("storage-action-dialog");
  const actionTitle = el("storage-action-title");
  const actionFeedback = el("storage-action-feedback");
  const actionNotice = modalNotice(actionDialog, actionFeedback);
  const actionBody = el("storage-action-body");

  let latestOverview: StorageOverview | null = null;
  let latestPermissions: StoragePermissionsOverview | null = null;
  let selectedPermStarcoreId: string | null = null;

  let currentDir = "";
  let currentOffset = 0;
  let currentSort: StorageSortField = "name";
  let currentOrder: StorageSortOrder = "asc";
  let currentList: StorageListResult | null = null;

  let activeXhr: XMLHttpRequest | null = null;
  let uploadQueueAborted = false;
  let loadGeneration = 0;

  function isPageActive(): boolean {
    return !pageSection!.hidden;
  }

  function updateSortHeaders(): void {
    const sortBtns = Array.from(pageSection!.querySelectorAll<HTMLButtonElement>("[data-storage-sort]"));
    for (const btn of sortBtns) {
      const field = btn.dataset.storageSort as StorageSortField;
      const indicator = btn.querySelector(".storage-sort-indicator") as HTMLElement | null;
      if (field === currentSort) {
        btn.dataset.active = "true";
        if (indicator) indicator.textContent = currentOrder === "asc" ? "↑" : "↓";
      } else {
        delete btn.dataset.active;
        if (indicator) indicator.textContent = "";
      }
    }
  }

  function renderOverview(overview: StorageOverview): void {
    latestOverview = overview;
    const { filesystem, usage, quota, backup } = overview;

    // 1. Banner (Over-Quota > Scan Error / FS Unavailable > Backup Warning)
    if (quota.overQuota) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "err";
      bannerTitle.textContent = "Storage 已超出配额上限";
      bannerDesc.textContent = `当前文件逻辑总大小（${formatBinaryBytes(usage.totalBytes)}）高于已配置上限（${formatBinaryBytes(quota.settings.quotaBytes)}）。新增上传已暂停；您仍可正常下载、删除、重命名或移动已有文件。`;
    } else if (filesystem.status === "unavailable" && filesystem.diagnostic) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "所在文件系统容量未知";
      bannerDesc.textContent = `${filesystem.diagnostic.message}（${filesystem.diagnostic.code}）`;
    } else if (usage.lastScanError) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "目录占用统计尚未完整完成";
      bannerDesc.textContent = usage.lastScanError.message;
    } else if ((overview.suspendedGrantsCount ?? 0) > 0) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "warn";
      bannerTitle.textContent = "存在待重新确认的目录访问授权";
      bannerDesc.textContent = `检测到 ${overview.suspendedGrantsCount} 项自定义目录的底层标识发生变化（如备份恢复或外部目录重建）。原有授权已安全挂起，请在下方「星核与沙盒访问权限」模块核实并保存确认。`;
    } else if (backup.warning) {
      bannerEl.hidden = false;
      bannerEl.dataset.tone = backup.status === "exceeds_limit" ? "err" : "warn";
      bannerTitle.textContent = "整机备份体积提示";
      bannerDesc.textContent = backup.warning;
    } else {
      bannerEl.hidden = true;
    }

    // 2. Top 4 Core Metric Cells
    const scanText =
      usage.scanStatus === "scanning"
        ? "正在扫描目录…"
        : usage.scanStatus === "stale"
          ? "部分变更待重扫"
          : usage.scanStatus === "error"
            ? "上次扫描中断"
            : usage.lastScanAt
              ? `扫描于 ${formatShortMtime(usage.lastScanAt)}`
              : "等待扫描";

    const cells: { label: string; num: string; sub: string; warn?: boolean }[] = [
      {
        label: "Storage 已使用",
        num: usage.totalBytes !== null ? formatBinaryBytes(usage.totalBytes) : "未知",
        sub: usage.complete ? "普通文件逻辑大小总和" : "统计待刷新或扫描中",
        warn: quota.overQuota,
      },
      {
        label: "文件系统可用",
        num: filesystem.status === "ok" ? formatBinaryBytes(filesystem.availableBytes) : "未知",
        sub:
          filesystem.status === "ok" && filesystem.freeBytes !== null && filesystem.availableBytes !== null
            ? filesystem.freeBytes > filesystem.availableBytes
              ? `物理总空闲 ${formatBinaryBytes(filesystem.freeBytes)}（含系统预留）`
              : "当前服务用户实际可用空间"
            : "statfs 未返回有效数据",
      },
      {
        label: "预计可继续写入",
        num:
          quota.effectiveWritableBytes !== null
            ? formatBinaryBytes(quota.effectiveWritableBytes)
            : "未知",
        sub: quota.settings.quotaEnabled
          ? "取剩余配额与可用磁盘扣除预留的较小值"
          : `已扣除磁盘预留 ${formatBinaryBytes(quota.settings.minFreeDiskBytes)}`,
        warn: quota.effectiveWritableBytes === 0,
      },
      {
        label: "文件数量",
        num: usage.fileCount !== null ? usage.fileCount.toLocaleString("zh-CN") : "未知",
        sub: `${usage.directoryCount !== null ? `${usage.directoryCount.toLocaleString("zh-CN")} 个目录` : "目录待统计"} · ${scanText}`,
      },
    ];

    metricsEl.replaceChildren();
    for (const c of cells) {
      const card = document.createElement("div");
      card.className = "context-metric";
      if (c.warn) card.dataset.tone = "warn";
      const dt = document.createElement("span");
      dt.className = "context-metric-label";
      dt.textContent = c.label;
      const dd = document.createElement("strong");
      dd.className = "context-metric-value";
      dd.textContent = c.num;
      const sub = document.createElement("span");
      sub.className = "context-metric-secondary";
      sub.textContent = c.sub;
      card.append(dt, dd, sub);
      metricsEl.append(card);
    }

    // 3. Module A: Storage Quota Bar & Specs
    if (!quota.settings.quotaEnabled) {
      quotaBadge.textContent = "未限制";
      quotaBadge.dataset.tone = "neutral";
      quotaPrimary.textContent = "未限制";
      quotaDenomWrap.hidden = true;
      quotaCaption.textContent = `当前实际占用 ${formatBinaryBytes(usage.totalBytes)}`;
      quotaBarSlot.replaceChildren(createThinBar(0, { extraClass: "is-medium" }));
    } else {
      const ratio =
        usage.totalBytes !== null && quota.settings.quotaBytes > 0
          ? (usage.totalBytes / quota.settings.quotaBytes) * 100
          : 0;
      const tone: StatusTagTone = quota.overQuota ? "err" : ratio >= 85 ? "warn" : "ok";
      quotaBadge.textContent = quota.overQuota ? "已超出配额" : "已启用限制";
      quotaBadge.dataset.tone = tone;
      quotaPrimary.textContent = formatBinaryBytes(usage.totalBytes);
      quotaDenomWrap.hidden = false;
      quotaDenom.textContent = formatBinaryBytes(quota.settings.quotaBytes);
      quotaCaption.textContent = quota.overQuota
        ? "超出上限，仅允许下载、删除与移动"
        : `剩余配额 ${formatBinaryBytes(quota.quotaRemainingBytes)}`;
      quotaBarSlot.replaceChildren(
        createThinBar(ratio, {
          tone: quota.overQuota ? "err" : ratio >= 85 ? "warn" : "accent",
          extraClass: "is-medium",
        }),
      );
    }

    const quotaKv: KvItem[] = [
      { key: "单文件大小上限", value: formatBinaryBytes(quota.settings.maxFileBytes), mono: true },
      { key: "磁盘最小预留空间", value: formatBinaryBytes(quota.settings.minFreeDiskBytes), mono: true },
      {
        key: "在途写入预留",
        value: quota.inFlightReservedBytes > 0 ? formatBinaryBytes(quota.inFlightReservedBytes) : "0 B",
        mono: true,
      },
    ];
    quotaSpecs.replaceChildren(createKvGrid(quotaKv));

    // 4. Module B: Underlying Filesystem Capacity (statfs)
    if (filesystem.status !== "ok" || filesystem.totalBytes === null || filesystem.usedBytes === null) {
      fsBadge.textContent = "容量未知";
      fsBadge.dataset.tone = "warn";
      fsPrimary.textContent = "未知";
      fsDenomWrap.hidden = true;
      fsCaption.textContent = filesystem.diagnostic?.message ?? "无法读取文件系统容量";
      fsBarSlot.replaceChildren(createThinBar(0, { extraClass: "is-medium" }));
      fsSpecs.replaceChildren(
        createKvGrid([
          { key: "服务可用容量 (bavail)", value: "未知", mono: true, tone: "warn" },
          { key: "物理空闲容量 (bfree)", value: "未知", mono: true },
          { key: "诊断代码", value: filesystem.diagnostic?.code ?? "STATFS_FAILED", mono: true },
        ]),
      );
    } else {
      const fsRatio = filesystem.totalBytes > 0 ? (filesystem.usedBytes / filesystem.totalBytes) * 100 : 0;
      fsBadge.textContent = fsRatio >= 90 ? "空间紧张" : "运行正常";
      fsBadge.dataset.tone = fsRatio >= 90 ? "warn" : "ok";
      fsPrimary.textContent = `${formatBinaryBytes(filesystem.usedBytes)} 已使用`;
      fsDenomWrap.hidden = false;
      fsDenom.textContent = `${formatBinaryBytes(filesystem.totalBytes)} 总容量`;
      fsCaption.textContent = `${fsRatio.toFixed(1)}%`;
      fsBarSlot.replaceChildren(
        createThinBar(fsRatio, {
          tone: fsRatio >= 92 ? "err" : fsRatio >= 82 ? "warn" : "accent",
          extraClass: "is-medium",
        }),
      );
      const backupStatusText =
        backup.status === "ok"
          ? "可纳入整机归档（上限 2 GiB 压缩 / 8 GiB 解压）"
          : backup.status === "approaching_limit"
            ? "接近或超过 2 GiB 压缩归档阈值"
            : backup.status === "exceeds_limit"
              ? "已超出 8 GiB / 25 万条目备份限制"
              : "待统计完成";
      fsSpecs.replaceChildren(
        createKvGrid([
          { key: "服务可用容量 (available)", value: formatBinaryBytes(filesystem.availableBytes), mono: true },
          { key: "物理未用容量 (free)", value: formatBinaryBytes(filesystem.freeBytes), mono: true },
          {
            key: "备份与恢复兼容",
            value: backupStatusText,
            ...(backup.status === "exceeds_limit"
              ? { tone: "err" as const }
              : backup.status === "approaching_limit"
                ? { tone: "warn" as const }
                : {}),
          },
        ]),
      );
    }
  }

  function renderFileList(list: StorageListResult): void {
    currentList = list;
    currentDir = list.path;
    currentOffset = list.offset;
    updateSortHeaders();

    // Breadcrumbs
    breadcrumbsEl.replaceChildren();
    list.breadcrumbs.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "storage-crumb-sep";
        sep.textContent = "/";
        sep.setAttribute("aria-hidden", "true");
        breadcrumbsEl.append(sep);
      }
      const isLast = idx === list.breadcrumbs.length - 1;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = isLast ? "storage-crumb is-current" : "storage-crumb";
      btn.textContent = crumb.label;
      if (isLast) {
        btn.setAttribute("aria-current", "location");
      } else {
        btn.addEventListener("click", () => {
          currentDir = crumb.path;
          currentOffset = 0;
          void refreshDirectoryOnly();
        });
      }
      breadcrumbsEl.append(btn);
    });

    upBtn.disabled = list.parentPath === null;

    // Rows
    tableBody.replaceChildren();
    if (list.entries.length === 0) {
      emptyState.hidden = false;
      emptyState.textContent =
        list.path === ""
          ? "当前暂无资源目录，请检查初始化状态或点击刷新。"
          : "当前目录为空，可点击「新建目录」或「上传文件」添加持久资源。";
    } else {
      emptyState.hidden = true;
      for (const entry of list.entries) {
        const tr = document.createElement("tr");
        tr.className = "storage-row";
        tr.dataset.entryPath = entry.path;
        tr.dataset.entryType = entry.type;

        // Col 1: Name
        const nameTd = document.createElement("td");
        nameTd.className = "storage-cell-name";
        const nameWrap = document.createElement("div");
        nameWrap.className = "storage-name-wrap";
        nameWrap.append(createEntrySvgIcon(entry));

        if (entry.type === "directory") {
          const openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "storage-dir-link";
          openBtn.textContent = entry.name;
          openBtn.addEventListener("click", () => {
            currentDir = entry.path;
            currentOffset = 0;
            void refreshDirectoryOnly();
          });
          nameWrap.append(openBtn);
          if (entry.protected) {
            nameWrap.append(createAttrTag("默认目录"));
          }
        } else {
          const fileSpan = document.createElement("span");
          fileSpan.className = "storage-file-label";
          fileSpan.textContent = entry.name;
          nameWrap.append(fileSpan);
          if (entry.type === "unsafe") {
            nameWrap.append(createStatusTag("异常项", "warn"));
          }
        }
        nameTd.append(nameWrap);
        if (entry.description) {
          const hint = document.createElement("p");
          hint.className = "storage-entry-subnote";
          hint.textContent = entry.description;
          nameTd.append(hint);
        }

        // Col 2: Type
        const typeTd = document.createElement("td");
        typeTd.className = "storage-cell-type";
        typeTd.textContent = formatFileTypeLabel(entry);

        // Col 3: Size
        const sizeTd = document.createElement("td");
        sizeTd.className = "storage-cell-size";
        if (entry.type === "directory") {
          if (entry.sizeState === "known" && entry.size !== null) {
            sizeTd.textContent = formatBinaryBytes(entry.size);
          } else if (entry.sizeState === "pending") {
            sizeTd.textContent = "待扫描";
            sizeTd.dataset.muted = "true";
          } else {
            sizeTd.textContent = "未知";
            sizeTd.dataset.muted = "true";
          }
        } else if (entry.type === "file") {
          sizeTd.textContent = formatBinaryBytes(entry.size);
        } else {
          sizeTd.textContent = "—";
          sizeTd.dataset.muted = "true";
        }

        // Col 4: mtime
        const mtimeTd = document.createElement("td");
        mtimeTd.className = "storage-cell-mtime";
        mtimeTd.textContent = formatShortMtime(entry.mtime);

        // Col 5: Actions
        const actTd = document.createElement("td");
        actTd.className = "storage-cell-actions";
        const actGroup = document.createElement("div");
        actGroup.className = "storage-row-actions";

        const makeRowBtn = (label: string, action: () => void, danger = false) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = danger
            ? "sd-btn-danger sd-btn-compact"
            : "setup-secondary sd-btn-compact";
          b.textContent = label;
          b.addEventListener("click", action);
          return b;
        };

        if (entry.type === "directory") {
          actGroup.append(
            makeRowBtn("进入", () => {
              currentDir = entry.path;
              currentOffset = 0;
              void refreshDirectoryOnly();
            }),
          );
          if (!entry.protected) {
            actGroup.append(
              makeRowBtn("重命名", () => openRenameDialog(entry)),
              makeRowBtn("移动", () => openMoveDialog(entry)),
              makeRowBtn("删除", () => openDeleteDialog(entry), true),
            );
          }
        } else if (entry.type === "file") {
          actGroup.append(
            makeRowBtn("下载", () => void triggerFileDownload(entry)),
            makeRowBtn("重命名", () => openRenameDialog(entry)),
            makeRowBtn("移动", () => openMoveDialog(entry)),
            makeRowBtn("删除", () => openDeleteDialog(entry), true),
          );
        } else {
          const blockedNote = document.createElement("span");
          blockedNote.className = "context-note";
          blockedNote.textContent = "禁止跟随链接";
          actGroup.append(blockedNote);
        }

        actTd.append(actGroup);
        tr.append(nameTd, typeTd, sizeTd, mtimeTd, actTd);
        tableBody.append(tr);
      }
    }

    // Pagination
    paginationEl.replaceChildren();
    const showPaging = list.offset > 0 || list.hasMore;
    paginationEl.hidden = !showPaging;
    if (showPaging) {
      const prev = document.createElement("button");
      prev.type = "button";
      prev.className = "setup-secondary sd-btn-compact";
      prev.textContent = "上一页";
      prev.disabled = list.offset <= 0;
      prev.addEventListener("click", () => {
        currentOffset = Math.max(0, list.offset - list.limit);
        void refreshDirectoryOnly();
      });

      const summary = document.createElement("span");
      summary.className = "context-note";
      summary.textContent = `第 ${list.offset + 1}–${list.offset + list.entries.length} 项 / 共 ${list.total} 项`;

      const next = document.createElement("button");
      next.type = "button";
      next.className = "setup-secondary sd-btn-compact";
      next.textContent = "下一页";
      next.disabled = !list.hasMore;
      next.addEventListener("click", () => {
        currentOffset = list.offset + list.limit;
        void refreshDirectoryOnly();
      });

      paginationEl.append(prev, summary, next);
    }
  }

  function renderPermissionsSection(perms: StoragePermissionsOverview): void {
    latestPermissions = perms;
    permTabsEl.replaceChildren();
    permBodyEl.replaceChildren();

    if (perms.starcores.length === 0) {
      const empty = document.createElement("p");
      empty.className = "sd-empty-note";
      empty.textContent = "当前没有已注册的星核模块。";
      permBodyEl.append(empty);
      return;
    }

    if (!selectedPermStarcoreId || !perms.starcores.some((s) => s.starcoreId === selectedPermStarcoreId)) {
      const qq = perms.starcores.find((s) => s.starcoreId === "qq-bot");
      selectedPermStarcoreId = qq ? qq.starcoreId : perms.starcores[0]!.starcoreId;
    }

    for (const sc of perms.starcores) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "storage-starcore-tab";
      const active = sc.starcoreId === selectedPermStarcoreId;
      tab.setAttribute("aria-pressed", String(active));
      tab.dataset.permTab = sc.starcoreId;
      tab.textContent = sc.starcoreName;
      tab.addEventListener("click", () => {
        selectedPermStarcoreId = sc.starcoreId;
        if (latestPermissions) renderPermissionsSection(latestPermissions);
      });
      permTabsEl.append(tab);
    }

    const activeView = perms.starcores.find((s) => s.starcoreId === selectedPermStarcoreId)!;
    permBodyEl.append(
      renderStarcorePermissionsEditor(
        activeView,
        (updated) => {
          if (!latestPermissions) return;
          const idx = latestPermissions.starcores.findIndex((s) => s.starcoreId === updated.starcoreId);
          if (idx >= 0) latestPermissions.starcores[idx] = updated;
        },
        "storage-page",
      ),
    );
  }

  function formatTriStateBool(val: boolean | null): string {
    if (val === null) return "待检测";
    return val ? "可用" : "不可用";
  }

  function renderSandboxRuntimeStatus(data: SandboxRuntimeStatusView): void {
    if (!sandboxRuntimePanel) return;
    sandboxRuntimePanel.replaceChildren();

    const caps = data.capabilities;
    const moduleCard = document.createElement("div");
    moduleCard.className = "sd-runtime-module sandbox-runtime-card";

    const head = document.createElement("header");
    head.className = "sd-runtime-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "storage-perm-status-tags";
    const h3 = document.createElement("h3");
    h3.textContent = "Rootless Podman 运行时能力";

    const statusLabelMap: Record<SandboxRuntimeCapabilitiesView["status"], { text: string; tone: StatusTagTone }> = {
      available: { text: "已验证可用", tone: "ok" },
      degraded: { text: "受限 / 待实机自检", tone: "warn" },
      unavailable: { text: "当前不可用", tone: "err" },
      unknown: { text: "尚未探测", tone: "neutral" },
    };
    const stInfo = statusLabelMap[caps.status] ?? statusLabelMap.unknown;
    titleWrap.append(h3, createStatusTag(stInfo.text, stInfo.tone), createAttrTag("S1.1 受控 Worker 桥接"));
    head.append(titleWrap);
    moduleCard.append(head);

    const quarantined = (data.discoveredInstances ?? []).filter((inst) => inst.adminInterventionRequired);
    if (caps.failureReasons.length > 0 || caps.warnings.length > 0 || quarantined.length > 0) {
      const diagBox = document.createElement("div");
      diagBox.className = "sandbox-diag-list";
      for (const inst of quarantined) {
        const row = document.createElement("p");
        row.className = "sd-alert-banner";
        row.dataset.tone = "err";
        row.textContent = `[SANDBOX_ADMIN_INTERVENTION_REQUIRED] 沙盒 ${inst.id} 在挂载授权撤销时未能完成运行时停止收敛，已阻断后续执行：${inst.adminInterventionReason ?? "需管理员检查 Runtime Worker 状态并完成恢复。"}`;
        diagBox.append(row);
      }
      for (const item of caps.failureReasons) {
        const row = document.createElement("p");
        row.className = "sd-alert-banner";
        row.dataset.tone = "err";
        row.textContent = `[${item.code}] ${item.message}`;
        diagBox.append(row);
      }
      for (const item of caps.warnings) {
        const row = document.createElement("p");
        row.className = "sd-alert-banner";
        row.dataset.tone = "warn";
        row.textContent = `[${item.code}] ${item.message}`;
        diagBox.append(row);
      }
      moduleCard.append(diagBox);
    }

    const wb = caps.workerBridge;
    const dp = caps.diskProtection;
    const workerValue = !wb
      ? "待检测"
      : wb.configured
        ? wb.connected
          ? `已连接 (${wb.socketPath ?? "Unix Socket"})${wb.workerPid !== null ? ` · PID ${wb.workerPid}` : ""}${wb.versionMatched === false ? " · 版本不一致" : wb.versionMatched === true ? " · 版本匹配" : ""}`
          : `未连接 (${wb.socketPath ?? "Unix Socket"})`
        : caps.executionMode === "direct"
          ? "直连模式（开发/自检环境）"
          : "未配置（Core 普通功能不受影响）";

    const diskProtectionValue =
      caps.probeMode === "unprobed"
        ? "尚未检测"
        : dp
          ? dp.effectiveProtectionLevel === "per_sandbox_hard_quota"
            ? `单沙盒硬配额 (${caps.storageDriver ?? "overlay"})${dp.runtimeTotalLimitBytes !== null ? ` · 卷上限 ${formatBinaryBytes(dp.runtimeTotalLimitBytes)}` : ""}`
            : dp.effectiveProtectionLevel === "dedicated_runtime_volume"
              ? `独立 Runtime 数据卷${dp.volumeBackingType === "preallocated_loopback" ? "（已预分配物理空间）" : ""}${dp.runtimeTotalLimitBytes !== null ? ` · 上限 ${formatBinaryBytes(dp.runtimeTotalLimitBytes)}` : ""}${dp.directoryUsageBytes !== null ? ` · 当前占用统计 ${formatBinaryBytes(dp.directoryUsageBytes)}` : ""}`
              : dp.volumeBackingType === "sparse_loopback"
                ? `${caps.storageDriver ?? "未知"} · 稀疏回环卷未隔离宿主机空间（仅限管理员验证）`
                : `${caps.storageDriver ?? "未知"} · 缺少已验证独立卷或硬配额（仅允许管理员技术验证）`
          : `${caps.storageDriver ?? "未知"} · 硬配额:${caps.diskHardQuotaAvailable ? "已支持" : "不支持（仅限管理员验证）"}`;

    const kvItems: KvItem[] = [
      {
        key: "Runtime Worker 桥接",
        value: workerValue,
        mono: true,
        ...(wb?.configured && (!wb.connected || wb.versionMatched === false) ? { tone: "warn" as const } : {}),
      },
      {
        key: "宿主机平台与运行账户",
        value: `${caps.platform} (${caps.arch})${caps.runtimeUser.username ? ` · ${caps.runtimeUser.username}` : ""}${caps.runtimeUser.uid !== null ? ` (UID ${caps.runtimeUser.uid})` : ""}`,
        mono: true,
      },
      {
        key: "Podman 与 OCI 运行时",
        value:
          caps.probeMode === "unprobed"
            ? "尚未检测"
            : caps.podmanInstalled
              ? `Podman ${caps.podmanVersion ?? "已安装"}${caps.ociRuntime ? ` · ${caps.ociRuntime}` : ""}`
              : "未安装",
        mono: true,
        ...(caps.probeMode !== "unprobed" && !caps.podmanInstalled ? { tone: "warn" as const } : {}),
      },
      {
        key: "Rootless 与 UserNS",
        value:
          caps.probeMode === "unprobed"
            ? "尚未检测"
            : `Rootless: ${formatTriStateBool(caps.rootless)} / UserNS: ${formatTriStateBool(caps.userNamespace)}`,
        ...(caps.userNamespace === false ? { tone: "err" as const } : {}),
      },
      {
        key: "cgroup 与资源硬限制",
        value:
          caps.probeMode === "unprobed"
            ? "尚未检测"
            : `${caps.cgroupVersion ?? "未知"} · CPU:${formatTriStateBool(caps.cpuLimitAvailable)} / 内存:${formatTriStateBool(caps.memoryLimitAvailable)} / PIDs:${formatTriStateBool(caps.pidsLimitAvailable)}`,
      },
      {
        key: "冻结恢复与网络隔离",
        value:
          caps.probeMode === "unprobed"
            ? "尚未检测"
            : `Freeze:${formatTriStateBool(caps.freezeResumeAvailable)} · 只读挂载:${formatTriStateBool(caps.readonlyMountAvailable)} · 网络默认关闭(--network=none)`,
      },
      {
        key: "磁盘隔离与配额保护",
        value: diskProtectionValue,
        ...(caps.probeMode !== "unprobed" && (dp ? dp.effectiveProtectionLevel === "none" : !caps.diskHardQuotaAvailable)
          ? { tone: "warn" as const }
          : {}),
      },
      {
        key: "官方基础镜像",
        value:
          caps.baseImagePresent === null
            ? `${caps.baseImageName}（待检测）`
            : `${caps.baseImageName}（${caps.baseImagePresent ? "已就绪" : "未构建"}）`,
        mono: true,
      },
      {
        key: "systemd 部署边界说明",
        value: caps.systemdCompatibility.summary,
      },
    ];
    moduleCard.append(createKvGrid(kvItems));

    const reportWrap = document.createElement("div");
    reportWrap.className = "sandbox-report-box";
    const reportHead = document.createElement("div");
    reportHead.className = "storage-mount-preview-head";
    const reportLabel = document.createElement("span");
    reportLabel.className = "small-label";
    reportLabel.textContent = "VERIFICATION REPORT · Linux 实机自检报告";
    reportHead.append(reportLabel);
    reportWrap.append(reportHead);

    if (!data.verificationReport) {
      const emptyNote = document.createElement("p");
      emptyNote.className = "context-note";
      emptyNote.textContent =
        "当前尚未生成 Linux 实机自检报告。在已部署 Sandbox Runtime 的 Linux 主机上，管理员可执行 install-linux-runtime.sh self-check（或运行 apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs --confirm-linux-self-check）验证 A–H 全部场景。";
      reportWrap.append(emptyNote);
    } else {
      const rep = data.verificationReport;
      const summaryLine = document.createElement("p");
      summaryLine.className = "context-note";
      const passCount = rep.scenarios.filter((s) => s.passed).length;
      summaryLine.textContent = `验证时间：${formatShortMtime(rep.verifiedAt)} · 结果：${passCount}/${rep.scenarios.length} 项通过${rep.baseImageSizeBytes !== null ? ` · 镜像大小：${formatBinaryBytes(rep.baseImageSizeBytes)}` : ""}`;
      reportWrap.append(summaryLine);

      const list = document.createElement("div");
      list.className = "sandbox-scenario-list";
      for (const sc of rep.scenarios) {
        const itemRow = document.createElement("div");
        itemRow.className = "sandbox-scenario-row";
        itemRow.append(
          createStatusTag(sc.passed ? "通过" : "失败", sc.passed ? "ok" : "err"),
          createAttrTag(`场景 ${sc.id}`),
        );
        const txt = document.createElement("span");
        txt.className = "context-note";
        txt.textContent = `${sc.name} — ${sc.error ? sc.error : sc.summary}`;
        itemRow.append(txt);
        list.append(itemRow);
      }
      reportWrap.append(list);
    }

    moduleCard.append(reportWrap);
    sandboxRuntimePanel.append(moduleCard);
  }

  async function refreshDirectoryOnly(): Promise<void> {
    const q = new URLSearchParams({
      path: currentDir,
      offset: String(currentOffset),
      limit: String(PAGE_LIMIT),
      sort: currentSort,
      order: currentOrder,
    });
    try {
      const list = await storageApi<StorageListResult>(`/api/v1/storage/list?${q.toString()}`);
      renderFileList(list);
    } catch (err) {
      if (err instanceof StorageClientError && err.code === "DIRECTORY_NOT_FOUND" && currentDir !== "") {
        currentDir = "";
        currentOffset = 0;
        pageNotice.show("原目录已不存在，已返回 Storage 根目录。", "info");
        await refreshDirectoryOnly();
        return;
      }
      pageNotice.show(err instanceof Error ? err.message : "读取目录列表失败。", "error");
    }
  }

  async function refreshAll(showToast = false): Promise<void> {
    const gen = ++loadGeneration;
    const q = new URLSearchParams({
      path: currentDir,
      offset: String(currentOffset),
      limit: String(PAGE_LIMIT),
      sort: currentSort,
      order: currentOrder,
    });
    try {
      const [overview, list, perms, sbxStatus] = await Promise.all([
        storageApi<StorageOverview>("/api/v1/storage"),
        storageApi<StorageListResult>(`/api/v1/storage/list?${q.toString()}`).catch(async (err: unknown) => {
          if (err instanceof StorageClientError && err.code === "DIRECTORY_NOT_FOUND" && currentDir !== "") {
            currentDir = "";
            currentOffset = 0;
            return await storageApi<StorageListResult>(`/api/v1/storage/list?path=&offset=0&limit=${PAGE_LIMIT}&sort=${currentSort}&order=${currentOrder}`);
          }
          throw err;
        }),
        storageApi<StoragePermissionsOverview>("/api/v1/storage/permissions"),
        storageApi<SandboxRuntimeStatusView>("/api/v1/sandbox/runtime").catch(() => null),
      ]);
      if (gen !== loadGeneration) return;
      renderOverview(overview);
      renderFileList(list);
      renderPermissionsSection(perms);
      if (sbxStatus) renderSandboxRuntimeStatus(sbxStatus);
      if (showToast) {
        pageNotice.show("存储状态已刷新。", "ok");
      }
    } catch (err) {
      if (gen !== loadGeneration) return;
      const message = err instanceof Error ? err.message : "无法读取 Storage 状态。";
      bannerEl.hidden = false;
      bannerEl.dataset.tone = "err";
      bannerTitle.textContent = "Storage 服务不可用";
      bannerDesc.textContent = message;
      pageNotice.show(message, "error");
    }
  }

  // --- Download ---
  async function triggerFileDownload(entry: StorageEntryInfo): Promise<void> {
    try {
      const ticketRes = await storageApi<{ ticket: string }>("/api/v1/storage/download-ticket", {
        method: "POST",
        body: { path: entry.path },
      });
      const url = `/api/v1/storage/download?path=${encodeURIComponent(entry.path)}&ticket=${encodeURIComponent(ticketRes.ticket)}`;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = entry.name;
      anchor.rel = "noopener";
      anchor.style.display = "none";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      pageNotice.show(err instanceof Error ? err.message : "无法启动文件下载。", "error");
    }
  }

  // --- Mkdir Modal ---
  function openMkdirDialog(): void {
    actionTitle.textContent = "新建目录";
    actionBody.replaceChildren();

    const form = document.createElement("form");
    form.className = "context-settings-form";

    const field = document.createElement("div");
    field.className = "context-field";
    const lbl = document.createElement("label");
    lbl.htmlFor = "storage-mkdir-input";
    lbl.textContent = currentDir ? `在「${currentDir}」下新建目录` : "在 Storage 根目录下新建自定义目录";
    const input = document.createElement("input");
    input.id = "storage-mkdir-input";
    input.type = "text";
    input.required = true;
    input.maxLength = 255;
    input.placeholder = "输入目录名称（支持多级相对路径，如 projects/2026）";
    const hint = document.createElement("span");
    hint.className = "field-hint";
    hint.textContent = "允许中文、空格及常规 Unicode 字符；新增根级自定义目录默认不向任何星核或沙盒授权。";
    field.append(lbl, input, hint);

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(actionDialog));
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "setup-primary";
    submitBtn.textContent = "创建";
    foot.append(cancelBtn, submitBtn);

    form.append(field, foot);
    actionBody.append(form);
    openModal(actionDialog);
    input.focus();

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const raw = input.value.trim();
      if (!raw) {
        actionNotice.show("请输入目录名称。", "error");
        return;
      }
      const fullRel = currentDir ? `${currentDir}/${raw}` : raw;
      submitBtn.disabled = true;
      const cap = actionNotice.capture();
      void storageApi("/api/v1/storage/mkdir", {
        method: "POST",
        body: { path: fullRel },
      })
        .then(async () => {
          closeModal(actionDialog);
          pageNotice.show(`已创建目录「${raw}」。`, "ok");
          await refreshAll();
        })
        .catch((err: unknown) => {
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "创建目录失败。", "error");
          }
        })
        .finally(() => {
          submitBtn.disabled = false;
        });
    });
  }

  // --- Rename Modal ---
  function openRenameDialog(entry: StorageEntryInfo): void {
    actionTitle.textContent = entry.type === "directory" ? "重命名目录" : "重命名文件";
    actionBody.replaceChildren();

    const form = document.createElement("form");
    form.className = "context-settings-form";
    const field = document.createElement("div");
    field.className = "context-field";
    const lbl = document.createElement("label");
    lbl.htmlFor = "storage-rename-input";
    lbl.textContent = "新名称";
    const input = document.createElement("input");
    input.id = "storage-rename-input";
    input.type = "text";
    input.required = true;
    input.maxLength = 255;
    input.value = entry.name;
    field.append(lbl, input);

    if (entry.type === "directory" && !entry.path.includes("/")) {
      const warn = document.createElement("span");
      warn.className = "field-hint";
      warn.textContent = "重命名根级自定义目录会使原有星核与沙盒目录授权自动失效，需在重命名后重新确认授权。";
      field.append(warn);
    }

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(actionDialog));
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "setup-primary";
    submitBtn.textContent = "保存";
    foot.append(cancelBtn, submitBtn);

    form.append(field, foot);
    actionBody.append(form);
    openModal(actionDialog);
    input.select();

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const newName = input.value.trim();
      if (!newName) {
        actionNotice.show("请输入有效的新名称。", "error");
        return;
      }
      submitBtn.disabled = true;
      const cap = actionNotice.capture();
      void storageApi("/api/v1/storage/rename", {
        method: "POST",
        body: { path: entry.path, newName },
      })
        .then(async () => {
          closeModal(actionDialog);
          pageNotice.show(`已重命名为「${newName}」。`, "ok");
          await refreshAll();
        })
        .catch((err: unknown) => {
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "重命名失败。", "error");
          }
        })
        .finally(() => {
          submitBtn.disabled = false;
        });
    });
  }

  // --- Move Modal ---
  function openMoveDialog(entry: StorageEntryInfo): void {
    actionTitle.textContent = `移动「${entry.name}」`;
    actionBody.replaceChildren();

    const form = document.createElement("form");
    form.className = "context-settings-form";

    const dirField = document.createElement("div");
    dirField.className = "context-field";
    const dirLbl = document.createElement("label");
    dirLbl.htmlFor = "storage-move-target-dir";
    dirLbl.textContent = "目标相对目录（留空表示移动到 Storage 根目录）";
    const dirInput = document.createElement("input");
    dirInput.id = "storage-move-target-dir";
    dirInput.type = "text";
    dirInput.setAttribute("list", "storage-known-dirs-datalist");
    const parentIdx = entry.path.lastIndexOf("/");
    dirInput.value = parentIdx >= 0 ? entry.path.slice(0, parentIdx) : "";
    dirInput.placeholder = "例如：resources 或 outputs/archive";

    const dataList = document.createElement("datalist");
    dataList.id = "storage-known-dirs-datalist";
    for (const rootDir of latestOverview?.usage.rootDirectories ?? []) {
      if (rootDir.name !== entry.path) {
        dataList.append(new Option(rootDir.name, rootDir.name));
      }
    }
    dirField.append(dirLbl, dirInput, dataList);
    if (entry.type === "directory" && !entry.path.includes("/")) {
      const moveHint = document.createElement("span");
      moveHint.className = "field-hint";
      moveHint.textContent = "将根级自定义目录移入子目录后，其原有的根级星核与沙盒目录授权将自动解除。";
      dirField.append(moveHint);
    }

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(actionDialog));
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "setup-primary";
    submitBtn.textContent = "移动";
    foot.append(cancelBtn, submitBtn);

    form.append(dirField, foot);
    actionBody.append(form);
    openModal(actionDialog);
    dirInput.focus();

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const targetDir = dirInput.value.trim().replace(/^\/+|\/+$/g, "");
      submitBtn.disabled = true;
      const cap = actionNotice.capture();
      void storageApi("/api/v1/storage/move", {
        method: "POST",
        body: { sourcePath: entry.path, targetDir },
      })
        .then(async () => {
          closeModal(actionDialog);
          pageNotice.show(`已移动「${entry.name}」至 ${targetDir || "Storage 根目录"}。`, "ok");
          await refreshAll();
        })
        .catch((err: unknown) => {
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "移动失败。", "error");
          }
        })
        .finally(() => {
          submitBtn.disabled = false;
        });
    });
  }

  // --- Delete & Recursive Non-Empty Confirmation Modal ---
  function openDeleteDialog(entry: StorageEntryInfo, forceRecursiveConfirm = false): void {
    actionTitle.textContent = forceRecursiveConfirm
      ? "确认递归删除非空目录"
      : entry.type === "directory"
        ? "删除目录"
        : "删除文件";
    actionBody.replaceChildren();

    const desc = document.createElement("p");
    desc.className = "storage-confirm-copy";
    desc.textContent = forceRecursiveConfirm
      ? `目录「${entry.name}」非空，内部包含子文件或子目录。确认将其及其内部全部持久资源永久删除？此操作不可恢复。`
      : entry.type === "directory"
        ? `确认删除目录「${entry.name}」？若目录内包含文件，下一步将要求二次确认递归删除。`
        : `确认永久删除文件「${entry.name}」（${formatBinaryBytes(entry.size)}）？删除后不可恢复。`;

    const foot = document.createElement("div");
    foot.className = "context-dialog-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "setup-secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => closeModal(actionDialog));
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "sd-btn-danger";
    confirmBtn.dataset.storageConfirmDelete = forceRecursiveConfirm ? "recursive" : "single";
    confirmBtn.textContent = forceRecursiveConfirm ? "确认递归删除" : "确认删除";
    foot.append(cancelBtn, confirmBtn);

    actionBody.append(desc, foot);
    if (!actionDialog.open) {
      openModal(actionDialog);
    }
    confirmBtn.focus();

    confirmBtn.addEventListener("click", () => {
      confirmBtn.disabled = true;
      const cap = actionNotice.capture();
      void storageApi("/api/v1/storage/delete", {
        method: "POST",
        body: { path: entry.path, recursive: forceRecursiveConfirm },
      })
        .then(async () => {
          closeModal(actionDialog);
          pageNotice.show(`已删除「${entry.name}」。`, "ok");
          await refreshAll();
        })
        .catch((err: unknown) => {
          confirmBtn.disabled = false;
          if (err instanceof StorageClientError && err.code === "DIRECTORY_NOT_EMPTY" && !forceRecursiveConfirm) {
            actionNotice.reset();
            openDeleteDialog(entry, true);
            return;
          }
          if (cap.active()) {
            cap.show(err instanceof Error ? err.message : "删除失败。", "error");
          }
        });
    });
  }

  // --- Conflict Overwrite Prompt ---
  function askOverwriteConfirmation(fileName: string, fileSize: number): Promise<boolean> {
    return new Promise((resolveChoice) => {
      let settled = false;
      const finish = (choice: boolean) => {
        if (settled) return;
        settled = true;
        resolveChoice(choice);
      };

      actionTitle.textContent = "检测到同名文件冲突";
      actionBody.replaceChildren();
      const copy = document.createElement("p");
      copy.className = "storage-confirm-copy";
      copy.textContent = `当前目录下已存在「${fileName}」。是否上传新文件（${formatBinaryBytes(fileSize)}）并替换原有文件？若上传中断或空间不足，原文件将保持完好。`;

      const foot = document.createElement("div");
      foot.className = "context-dialog-foot";
      const skipBtn = document.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "setup-secondary";
      skipBtn.textContent = "跳过此文件";
      skipBtn.addEventListener("click", () => {
        finish(false);
        closeModal(actionDialog);
      });

      const replaceBtn = document.createElement("button");
      replaceBtn.type = "button";
      replaceBtn.className = "setup-primary";
      replaceBtn.dataset.storageConfirmOverwrite = "true";
      replaceBtn.textContent = "替换原文件";
      replaceBtn.addEventListener("click", () => {
        finish(true);
        closeModal(actionDialog);
      });

      foot.append(skipBtn, replaceBtn);
      actionBody.append(copy, foot);
      openModal(actionDialog, { onClose: () => finish(false) });
      skipBtn.focus();
    });
  }

  // --- Streaming XHR Upload with Live Progress & Cancel ---
  function uploadSingleFileXhr(
    dir: string,
    file: File,
    overwrite: boolean,
    token: string,
  ): Promise<StorageEntryInfo> {
    return new Promise((resolveUpload, rejectUpload) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;

      const q = new URLSearchParams({
        dir,
        name: file.name,
        overwrite: overwrite ? "1" : "0",
      });

      xhr.open("POST", `/api/v1/storage/upload?${q.toString()}`, true);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-Stardust-Control-Token", token);

      const updateProgress = (loaded: number, total: number) => {
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100;
        uploadStripStats.textContent = `${formatBinaryBytes(loaded)} / ${formatBinaryBytes(total)} · ${pct}%`;
        uploadStripBarSlot.replaceChildren(createThinBar(pct, { tone: "accent" }));
      };

      updateProgress(0, file.size);
      xhr.upload.addEventListener("progress", (ev) => {
        if (ev.lengthComputable) {
          updateProgress(ev.loaded, ev.total);
        }
      });

      xhr.addEventListener("load", () => {
        activeXhr = null;
        let parsed: { entry?: StorageEntryInfo; error?: string; message?: string } = {};
        try {
          parsed = JSON.parse(xhr.responseText || "{}") as typeof parsed;
        } catch {
          // Ignore parse error on non-JSON response.
        }
        if (xhr.status >= 200 && xhr.status < 300 && parsed.entry) {
          updateProgress(file.size, file.size);
          resolveUpload(parsed.entry);
          return;
        }
        rejectUpload(
          new StorageClientError(
            parsed.error ?? "STORAGE_UNAVAILABLE",
            xhr.status,
            parsed.message ?? mapStorageErrorText(parsed.error),
          ),
        );
      });

      xhr.addEventListener("abort", () => {
        activeXhr = null;
        rejectUpload(new StorageClientError("UPLOAD_INTERRUPTED", 400, "已取消上传并清理临时文件。"));
      });

      xhr.addEventListener("error", () => {
        activeXhr = null;
        rejectUpload(new StorageClientError("STORAGE_UNAVAILABLE", 0, "上传连接异常中断。"));
      });

      xhr.send(file);
    });
  }

  async function processFileUploads(files: File[]): Promise<void> {
    if (!files.length || activeXhr) return;
    uploadQueueAborted = false;
    uploadBtn.disabled = true;
    let uploadedCount = 0;
    const targetDir = currentDir;

    try {
      let token = await ensureControlToken();
      for (let i = 0; i < files.length; i++) {
        if (uploadQueueAborted) break;
        const file = files[i]!;
        let overwrite = false;

        // Pre-check conflict against loaded directory listing if in same dir
        const existingInList =
          currentList?.path === targetDir
            ? currentList.entries.find((e) => e.name === file.name)
            : undefined;

        if (existingInList?.type === "file") {
          const confirmed = await askOverwriteConfirmation(file.name, file.size);
          if (!confirmed) continue;
          overwrite = true;
        }

        uploadStrip.hidden = false;
        uploadStripName.textContent =
          files.length > 1 ? `正在上传 (${i + 1}/${files.length})：${file.name}` : `正在上传：${file.name}`;

        try {
          await uploadSingleFileXhr(targetDir, file, overwrite, token);
          uploadedCount++;
        } catch (err) {
          if (err instanceof StorageClientError && err.status === 403) {
            sharedControlToken = "";
            token = await ensureControlToken(undefined, true);
            await uploadSingleFileXhr(targetDir, file, overwrite, token);
            uploadedCount++;
            continue;
          }
          if (err instanceof StorageClientError && err.code === "TARGET_ALREADY_EXISTS" && !overwrite) {
            uploadStrip.hidden = true;
            const confirmed = await askOverwriteConfirmation(file.name, file.size);
            if (!confirmed) continue;
            uploadStrip.hidden = false;
            await uploadSingleFileXhr(targetDir, file, true, token);
            uploadedCount++;
            continue;
          }
          throw err;
        }
      }

      if (uploadedCount > 0) {
        pageNotice.show(`成功上传 ${uploadedCount} 个文件。`, "ok");
      }
    } catch (err) {
      const tone = err instanceof StorageClientError && err.code === "UPLOAD_INTERRUPTED" ? "info" : "error";
      pageNotice.show(err instanceof Error ? err.message : "上传未完成。", tone);
    } finally {
      uploadStrip.hidden = true;
      uploadBtn.disabled = false;
      fileInput.value = "";
      await refreshAll();
    }
  }

  uploadCancelBtn.addEventListener("click", () => {
    uploadQueueAborted = true;
    activeXhr?.abort();
  });

  uploadBtn.addEventListener("click", () => {
    if (!activeXhr) fileInput.click();
  });

  fileInput.addEventListener("change", () => {
    const selected = Array.from(fileInput.files ?? []);
    if (selected.length > 0) {
      void processFileUploads(selected);
    }
  });

  // --- Storage Settings Modal & Live Reactive Preview ---
  function updateSettingsLiveCalculation(): void {
    const enabled = quotaEnabledInput.checked;
    quotaValueInput.disabled = !enabled;
    quotaUnitSelect.disabled = !enabled;

    const parsedQuota = parseUnitInputToBytes(quotaValueInput.value, quotaUnitSelect.value as CapacityUnit, false);
    const parsedMinFree = parseUnitInputToBytes(minFreeValueInput.value, minFreeUnitSelect.value as CapacityUnit, true);
    const parsedMaxFile = parseUnitInputToBytes(maxFileValueInput.value, maxFileUnitSelect.value as CapacityUnit, false);

    const usedBytes = latestOverview?.usage.totalBytes ?? null;
    const availBytes =
      latestOverview?.filesystem.status === "ok" ? latestOverview.filesystem.availableBytes : null;
    const inFlight = latestOverview?.quota.inFlightReservedBytes ?? 0;

    let estimatedWritableText = "未知";
    let showBelowUsedWarn = false;

    if (enabled && parsedQuota !== null && usedBytes !== null && parsedQuota < usedBytes) {
      showBelowUsedWarn = true;
    }

    const diskAfterReserve =
      availBytes !== null && parsedMinFree !== null ? Math.max(0, availBytes - parsedMinFree - inFlight) : null;

    if (enabled) {
      if (parsedQuota !== null && usedBytes !== null && diskAfterReserve !== null) {
        const quotaRem = Math.max(0, parsedQuota - usedBytes - inFlight);
        estimatedWritableText = formatBinaryBytes(Math.min(quotaRem, diskAfterReserve));
      } else if (parsedQuota !== null && usedBytes !== null) {
        const quotaRem = Math.max(0, parsedQuota - usedBytes - inFlight);
        estimatedWritableText = `${formatBinaryBytes(quotaRem)}（文件系统可用容量未知）`;
      }
    } else if (diskAfterReserve !== null) {
      estimatedWritableText = formatBinaryBytes(diskAfterReserve);
    }

    settingsQuotaWarn.hidden = !showBelowUsedWarn;
    if (showBelowUsedWarn) {
      settingsQuotaWarn.textContent =
        "设定的最大容量低于当前实际已用空间：保存后不会自动删除任何已有文件，但将拒绝新增写入直至释放空间。";
    }

    settingsLivePreview.replaceChildren(
      createKvGrid([
        {
          key: "当前实际占用",
          value: usedBytes !== null ? formatBinaryBytes(usedBytes) : "未知",
          mono: true,
        },
        {
          key: "预计剩余可写入空间",
          value: estimatedWritableText,
          mono: true,
          ...(showBelowUsedWarn ? { tone: "warn" as const } : {}),
        },
        {
          key: "单文件限制预览",
          value: parsedMaxFile !== null ? formatBinaryBytes(parsedMaxFile) : "请输入有效正数",
          mono: true,
        },
      ]),
    );
  }

  function openSettingsDialog(): void {
    const settings = latestOverview?.quota.settings ?? {
      quotaEnabled: false,
      quotaBytes: 20 * GIB,
      minFreeDiskBytes: 512 * MIB,
      maxFileBytes: 256 * MIB,
    };
    quotaEnabledInput.checked = settings.quotaEnabled;

    const qDisp = bytesToUnitDisplay(settings.quotaBytes);
    quotaValueInput.value = qDisp.value;
    quotaUnitSelect.value = qDisp.unit;

    const mfDisp = bytesToUnitDisplay(settings.minFreeDiskBytes);
    minFreeValueInput.value = mfDisp.value;
    minFreeUnitSelect.value = mfDisp.unit;

    const maxDisp = bytesToUnitDisplay(settings.maxFileBytes);
    maxFileValueInput.value = maxDisp.value;
    maxFileUnitSelect.value = maxDisp.unit;

    updateSettingsLiveCalculation();
    openModal(settingsDialog);
  }

  for (const ctrl of [
    quotaEnabledInput,
    quotaValueInput,
    quotaUnitSelect,
    minFreeValueInput,
    minFreeUnitSelect,
    maxFileValueInput,
    maxFileUnitSelect,
  ]) {
    ctrl.addEventListener("input", updateSettingsLiveCalculation);
    ctrl.addEventListener("change", updateSettingsLiveCalculation);
  }

  settingsForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const quotaEnabled = quotaEnabledInput.checked;
    const quotaBytes = quotaEnabled
      ? parseUnitInputToBytes(quotaValueInput.value, quotaUnitSelect.value as CapacityUnit, false)
      : (parseUnitInputToBytes(quotaValueInput.value, quotaUnitSelect.value as CapacityUnit, false) ??
        latestOverview?.quota.settings.quotaBytes ??
        20 * GIB);
    const minFreeDiskBytes = parseUnitInputToBytes(
      minFreeValueInput.value,
      minFreeUnitSelect.value as CapacityUnit,
      true,
    );
    const maxFileBytes = parseUnitInputToBytes(
      maxFileValueInput.value,
      maxFileUnitSelect.value as CapacityUnit,
      false,
    );

    if (quotaBytes === null || minFreeDiskBytes === null || maxFileBytes === null) {
      settingsNotice.show("请填写有效的容量数值（最大容量与单文件上限须大于 0，磁盘预留须不小于 0）。", "error");
      return;
    }

    const submitBtn = settingsForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    const cap = settingsNotice.capture();

    void storageApi<{ settings: StorageSettings; overview: StorageOverview }>("/api/v1/storage/settings", {
      method: "PUT",
      body: {
        quotaEnabled,
        quotaBytes,
        minFreeDiskBytes,
        maxFileBytes,
      },
    })
      .then((res) => {
        closeModal(settingsDialog);
        renderOverview(res.overview);
        pageNotice.show("存储空间限制设置已保存。", "ok");
      })
      .catch((err: unknown) => {
        if (cap.active()) {
          cap.show(err instanceof Error ? err.message : "保存设置失败。", "error");
        }
      })
      .finally(() => {
        if (submitBtn) submitBtn.disabled = false;
      });
  });

  // --- Wire Toolbar & Dialog Close Buttons ---
  document.querySelectorAll<HTMLElement>("[data-storage-open='storage-settings-dialog']").forEach((btn) => {
    btn.addEventListener("click", openSettingsDialog);
  });
  document.querySelectorAll<HTMLElement>("[data-storage-close]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dlg = btn.closest("dialog");
      if (dlg) closeModal(dlg);
    });
  });

  upBtn.addEventListener("click", () => {
    if (currentList?.parentPath !== null && currentList?.parentPath !== undefined) {
      currentDir = currentList.parentPath;
      currentOffset = 0;
      void refreshDirectoryOnly();
    }
  });

  mkdirBtn.addEventListener("click", openMkdirDialog);

  rescanBtn.addEventListener("click", () => {
    rescanBtn.disabled = true;
    void storageApi("/api/v1/storage/rescan", { method: "POST" })
      .then(async () => {
        await refreshAll();
        pageNotice.show("已完成 Storage 目录重新扫描。", "ok");
      })
      .catch((err: unknown) => {
        pageNotice.show(err instanceof Error ? err.message : "重新扫描失败。", "error");
      })
      .finally(() => {
        rescanBtn.disabled = false;
      });
  });

  listRefreshBtn.addEventListener("click", () => {
    void refreshAll(true);
  });
  headerRefreshBtn?.addEventListener("click", () => {
    void refreshAll(true);
  });

  sandboxProbeBtn?.addEventListener("click", () => {
    sandboxProbeBtn.disabled = true;
    void storageApi<SandboxRuntimeStatusView>("/api/v1/sandbox/runtime/probe", {
      method: "POST",
    })
      .then((res) => {
        renderSandboxRuntimeStatus(res);
        pageNotice.show("已完成宿主机沙盒运行时轻量能力检测。", "ok");
      })
      .catch((err: unknown) => {
        pageNotice.show(err instanceof Error ? err.message : "检测沙盒运行时能力失败。", "error");
      })
      .finally(() => {
        sandboxProbeBtn.disabled = false;
      });
  });

  pageSection.querySelectorAll<HTMLButtonElement>("[data-storage-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const field = btn.dataset.storageSort as StorageSortField;
      if (currentSort === field) {
        currentOrder = currentOrder === "asc" ? "desc" : "asc";
      } else {
        currentSort = field;
        currentOrder = field === "mtime" || field === "size" ? "desc" : "asc";
      }
      currentOffset = 0;
      void refreshDirectoryOnly();
    });
  });

  window.addEventListener("stardust-storage-permissions-updated", (ev) => {
    const detail = (ev as CustomEvent<{ source?: string }>).detail;
    if (detail?.source === "storage-page") return;
    if (isPageActive()) {
      void storageApi<StoragePermissionsOverview>("/api/v1/storage/permissions")
        .then((perms) => renderPermissionsSection(perms))
        .catch(() => {});
    }
  });

  const syncVisibility = () => {
    if (location.hash.slice(1) === "/model/storage") {
      void refreshAll();
    }
  };
  window.addEventListener("hashchange", syncVisibility);
  window.addEventListener("stardust-conversations-ready", syncVisibility);

  // Initial load if user opened #/model/storage directly
  queueMicrotask(syncVisibility);
}
