import { constants as fsConstants, type Stats } from "node:fs";
import { access, lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type StorageErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "INVALID_STORAGE_PATH"
  | "STORAGE_ACCESS_DENIED"
  | "FILE_NOT_FOUND"
  | "DIRECTORY_NOT_FOUND"
  | "TARGET_ALREADY_EXISTS"
  | "DIRECTORY_NOT_EMPTY"
  | "PROTECTED_DIRECTORY"
  | "UNSAFE_FILE_TYPE"
  | "STORAGE_QUOTA_EXCEEDED"
  | "DISK_SPACE_INSUFFICIENT"
  | "FILE_TOO_LARGE"
  | "UPLOAD_INTERRUPTED"
  | "STORAGE_SCAN_FAILED"
  | "STORAGE_PERMISSION_DENIED"
  | "INVALID_INPUT";

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly status: number;

  constructor(code: StorageErrorCode, status: number, message: string) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    this.status = status;
  }
}

export const INTERNAL_UPLOAD_TEMP_PREFIX = ".stardust-upload-";
export const INTERNAL_STORAGE_STAGING_DIR = ".stardust-staging";
const INTERNAL_UPLOAD_TEMP_EXACT_RE =
  /^\.stardust-upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
export const MAX_STORAGE_PATH_BYTES = 1024;
export const MAX_STORAGE_SEGMENT_BYTES = 255;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(\..*)?$/i;

export function hasLoneSurrogates(value: string): boolean {
  return LONE_SURROGATE_RE.test(value);
}

export function isInternalUploadTempName(name: string): boolean {
  return name.startsWith(INTERNAL_UPLOAD_TEMP_PREFIX);
}

export function isExactUploadTempFileName(name: string): boolean {
  return INTERNAL_UPLOAD_TEMP_EXACT_RE.test(name);
}

export function validateStorageEntryName(raw: unknown, allowInternalTemp = false): string {
  if (typeof raw !== "string" || !raw) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "文件或目录名称不能为空。");
  }
  if (hasLoneSurrogates(raw) || CONTROL_CHAR_RE.test(raw)) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "名称包含无效的 UTF-8 编码或控制字符。");
  }
  if (raw === "." || raw === "..") {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "不允许使用相对跳转目录名称。");
  }
  if (raw.includes("/") || raw.includes("\\") || raw.includes(":")) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "名称包含跨平台非法分隔符或冒号。");
  }
  if (/[<>|"?*]/.test(raw)) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "名称包含跨平台保留特殊字符。");
  }
  if (raw.endsWith(" ") || raw.endsWith(".")) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "名称末尾不能包含空格或英文句点。");
  }
  const byteLength = Buffer.byteLength(raw, "utf8");
  if (byteLength === 0 || byteLength > MAX_STORAGE_SEGMENT_BYTES) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "单个文件或目录名称长度超出 255 字节限制。");
  }
  if (WINDOWS_RESERVED_NAME_RE.test(raw)) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "不允许使用系统保留设备名称。");
  }
  if (raw === INTERNAL_STORAGE_STAGING_DIR) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "不允许使用内部跨卷暂存保留目录名称。");
  }
  if (!allowInternalTemp && isInternalUploadTempName(raw)) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "不允许使用内部临时文件保留前缀。");
  }
  return raw;
}

export interface ParsedStoragePath {
  normalized: string;
  segments: string[];
  isRoot: boolean;
}

export function parseStorageRelativePath(raw: unknown, options: { allowRoot?: boolean } = {}): ParsedStoragePath {
  if (typeof raw !== "string") {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "存储路径必须是有效的相对路径字符串。");
  }
  if (hasLoneSurrogates(raw) || CONTROL_CHAR_RE.test(raw)) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "存储路径包含无效编码或控制字符。");
  }
  if (raw === "") {
    if (options.allowRoot) {
      return { normalized: "", segments: [], isRoot: true };
    }
    throw new StorageError("INVALID_STORAGE_PATH", 400, "必须指定具体的相对路径。");
  }
  if (
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.includes("\\") ||
    raw.includes(":") ||
    isAbsolute(raw) ||
    /^[a-zA-Z]:/.test(raw)
  ) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "存储接口仅接受规范化的 Storage 内部相对路径。");
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_STORAGE_PATH_BYTES) {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "存储路径总长度超出上限。");
  }
  const parts = raw.split("/");
  const segments: string[] = [];
  for (const part of parts) {
    if (!part) {
      throw new StorageError("INVALID_STORAGE_PATH", 400, "存储路径包含空路径段。");
    }
    segments.push(validateStorageEntryName(part));
  }
  return {
    normalized: segments.join("/"),
    segments,
    isRoot: false,
  };
}

export function decodeSafePathComponent(encoded: string): string {
  if (typeof encoded !== "string") {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "路径参数无效。");
  }
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "路径包含无法解码的非法编码序列。");
  }
}

export function checkRealPathContainment(realRoot: string, realCandidate: string): { inside: boolean; isRoot: boolean } {
  const rel = relative(realRoot, realCandidate);
  if (rel === "") {
    return { inside: true, isRoot: true };
  }
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { inside: false, isRoot: false };
  }
  return { inside: true, isRoot: false };
}

export type ClassifiedFsKind =
  | { kind: "file" }
  | { kind: "directory" }
  | { kind: "unsafe"; reason: "symlink" | "hardlink" | "special" };

export function classifyFsStats(stats: Stats): ClassifiedFsKind {
  if (stats.isSymbolicLink()) {
    return { kind: "unsafe", reason: "symlink" };
  }
  if (stats.isDirectory()) {
    return { kind: "directory" };
  }
  if (stats.isFile()) {
    if (stats.nlink > 1) {
      return { kind: "unsafe", reason: "hardlink" };
    }
    return { kind: "file" };
  }
  return { kind: "unsafe", reason: "special" };
}

export function mapSystemStorageError(
  error: unknown,
  fallbackTarget: "file" | "directory" | "general" = "general",
): StorageError {
  if (error instanceof StorageError) {
    return error;
  }
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
  switch (code) {
    case "ENOSPC":
    case "EDQUOT":
      return new StorageError("DISK_SPACE_INSUFFICIENT", 507, "所在文件系统可用空间不足，无法完成写入。");
    case "EACCES":
    case "EPERM":
      return new StorageError("STORAGE_ACCESS_DENIED", 403, "文件系统拒绝访问该存储资源。");
    case "EROFS":
      return new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 所在文件系统当前处于只读状态。");
    case "ENOENT":
      if (fallbackTarget === "directory") {
        return new StorageError("DIRECTORY_NOT_FOUND", 404, "目标目录不存在。");
      }
      if (fallbackTarget === "file") {
        return new StorageError("FILE_NOT_FOUND", 404, "目标文件不存在。");
      }
      return new StorageError("FILE_NOT_FOUND", 404, "请求的存储资源不存在。");
    case "EEXIST":
      return new StorageError("TARGET_ALREADY_EXISTS", 409, "同名文件或目录已存在。");
    case "ENOTEMPTY":
      return new StorageError("DIRECTORY_NOT_EMPTY", 409, "目录非空，需明确确认后才能递归删除。");
    case "ENOTDIR":
      return new StorageError("DIRECTORY_NOT_FOUND", 404, "路径中的上级节点不是有效目录。");
    case "EISDIR":
      return new StorageError("INVALID_STORAGE_PATH", 400, "不能对目录执行普通文件操作。");
    case "ELOOP":
      return new StorageError("UNSAFE_FILE_TYPE", 422, "检测到不受支持的链接嵌套路径。");
    default:
      return new StorageError("STORAGE_UNAVAILABLE", 503, "存储文件系统操作未完成，请检查存储目录状态。");
  }
}

export async function verifyRealStorageRoot(
  storageDir: string,
  options: { forbiddenSameOrChildRoots?: string[] } = {},
): Promise<string> {
  if (typeof storageDir !== "string" || !storageDir.trim() || !isAbsolute(storageDir) || CONTROL_CHAR_RE.test(storageDir)) {
    throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 资源根目录配置无效。");
  }
  const resolved = resolve(storageDir);
  for (const forbidden of options.forbiddenSameOrChildRoots ?? []) {
    if (!forbidden) continue;
    const resolvedForbidden = resolve(forbidden);
    const rel = relative(resolved, resolvedForbidden);
    // Reject if Storage root IS the runtime data root or an ancestor that contains the runtime data root.
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 资源根目录不得直接暴露持久运行数据根目录或应用根目录。");
    }
  }

  let rootStats: Stats;
  try {
    rootStats = await lstat(resolved);
  } catch (error) {
    throw mapSystemStorageError(error, "general");
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 资源根目录必须是真实目录，不支持符号链接或特殊文件。");
  }

  let realRoot: string;
  try {
    const mode = process.platform === "win32"
      ? fsConstants.R_OK | fsConstants.W_OK
      : fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK;
    await access(resolved, mode);
    realRoot = await realpath(resolved);
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 资源根目录不可访问或不可写。");
  }

  for (const forbidden of options.forbiddenSameOrChildRoots ?? []) {
    if (!forbidden) continue;
    try {
      const realForbidden = await realpath(resolve(forbidden));
      const rel = relative(realRoot, realForbidden);
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        throw new StorageError("STORAGE_UNAVAILABLE", 503, "Storage 实际路径与受保护运行目录重叠，已拒绝启用。");
      }
    } catch (error) {
      if (error instanceof StorageError) throw error;
    }
  }

  return realRoot;
}

export async function walkVerifiedDirectorySegments(
  realStorageRoot: string,
  segments: readonly string[],
  options: { missingAs?: "DIRECTORY_NOT_FOUND" | "FILE_NOT_FOUND" } = {},
): Promise<string> {
  let current = realStorageRoot;
  for (const seg of segments) {
    const candidate = join(current, seg);
    let st: Stats;
    try {
      st = await lstat(candidate);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (code === "ENOENT") {
        const errCode = options.missingAs ?? "DIRECTORY_NOT_FOUND";
        throw new StorageError(errCode, 404, errCode === "DIRECTORY_NOT_FOUND" ? "目标目录不存在。" : "目标路径不存在。");
      }
      throw mapSystemStorageError(error, "directory");
    }
    const cls = classifyFsStats(st);
    if (cls.kind === "unsafe") {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "路径中包含不受支持的符号链接、硬链接或特殊文件。");
    }
    if (cls.kind !== "directory") {
      throw new StorageError("DIRECTORY_NOT_FOUND", 404, "路径中的上级节点不是目录。");
    }
    let realCandidate: string;
    try {
      realCandidate = await realpath(candidate);
    } catch (error) {
      throw mapSystemStorageError(error, "directory");
    }
    const containment = checkRealPathContainment(realStorageRoot, realCandidate);
    if (!containment.inside || containment.isRoot) {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "目录实际路径越出 Storage 资源根目录边界。");
    }
    current = realCandidate;
  }
  return current;
}

export async function openVerifiedRegularFileForRead(
  realStorageRoot: string,
  realParentDir: string,
  fileName: string,
): Promise<{ handle: FileHandle; stats: Stats }> {
  const targetPath = join(realParentDir, fileName);
  let preStats: Stats;
  try {
    preStats = await lstat(targetPath);
  } catch (error) {
    throw mapSystemStorageError(error, "file");
  }

  const preCls = classifyFsStats(preStats);
  if (preCls.kind === "unsafe") {
    throw new StorageError(
      "UNSAFE_FILE_TYPE",
      422,
      preCls.reason === "hardlink"
        ? "拒绝访问具有多个硬链接的文件。"
        : "拒绝访问符号链接、Junction 或特殊文件。",
    );
  }
  if (preCls.kind === "directory") {
    throw new StorageError("INVALID_STORAGE_PATH", 400, "目标是目录，不能作为普通文件下载或读取。");
  }

  let realTarget: string;
  try {
    realTarget = await realpath(targetPath);
  } catch (error) {
    throw mapSystemStorageError(error, "file");
  }
  const containment = checkRealPathContainment(realStorageRoot, realTarget);
  if (!containment.inside || containment.isRoot) {
    throw new StorageError("UNSAFE_FILE_TYPE", 422, "文件实际路径越出 Storage 资源根目录边界。");
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: FileHandle;
  try {
    handle = await open(targetPath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
    if (code === "ELOOP") {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "拒绝跟随符号链接打开文件。");
    }
    throw mapSystemStorageError(error, "file");
  }

  try {
    const postStats = await handle.stat();
    const postCls = classifyFsStats(postStats);
    if (postCls.kind !== "file") {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "打开后文件类型或链接计数校验未通过。");
    }
    if (preStats.ino !== 0 && postStats.ino !== 0 && (preStats.ino !== postStats.ino || preStats.dev !== postStats.dev)) {
      throw new StorageError("UNSAFE_FILE_TYPE", 422, "打开文件期间检测到目标节点发生变化，已中止读取。");
    }
    return { handle, stats: postStats };
  } catch (error) {
    await handle.close().catch(() => {});
    throw mapSystemStorageError(error, "file");
  }
}

export function encodeContentDispositionAttachment(fileName: string): string {
  const asciiFallback = fileName
    .replace(/[\r\n"]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/[;\\]/g, "_") || "download";
  const encodedUtf8 = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}
