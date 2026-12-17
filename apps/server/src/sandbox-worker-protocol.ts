import { lstatSync, readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { applicationRoot } from "./env.js";

export function readReleaseShaMarker(root: string = applicationRoot): string {
  try {
    const published = JSON.parse(readFileSync(join(root, "version.json"), "utf8")) as {
      format?: unknown;
      sha?: unknown;
    };
    if (published.format === 1 && typeof published.sha === "string" && /^[a-f0-9]{40}$/.test(published.sha)) {
      return published.sha;
    }
  } catch {
    // Source checkout or development fixture.
  }
  return "development";
}
import type {
  AttestedVerificationReportEnvelope,
  SandboxErrorCode,
  SandboxPackageBoundaryRequest,
  SandboxResourceLimits,
  SandboxVerificationReport,
  VerifiedReadonlyMount,
} from "./sandbox-runtime.js";

export const MAX_WORKER_REQUEST_FRAME_BYTES = 512 * 1024; // 512 KiB max incoming RPC frame
export const MAX_WORKER_RESPONSE_FRAME_BYTES = 10 * 1024 * 1024; // 10 MiB max outgoing RPC frame
export const DEFAULT_WORKER_MAX_CONCURRENT_REQUESTS = 16;
export const DEFAULT_WORKER_MAX_CONCURRENT_EXECS = 4;

export type SandboxWorkerMethod =
  | "ping"
  | "probe"
  | "create"
  | "start"
  | "freeze"
  | "resume"
  | "stop"
  | "inspect"
  | "execute"
  | "reconfigureMounts"
  | "stopAllActive"
  | "evaluatePackageBoundary"
  | "list"
  | "destroy";

export interface SandboxWorkerCallFrame {
  type: "call";
  protocolVersion: string;
  requestId: string;
  authToken: string;
  installationId: string;
  method: SandboxWorkerMethod;
  params: Record<string, unknown>;
}

export interface SandboxWorkerCancelFrame {
  type: "cancel";
  protocolVersion: string;
  authToken: string;
  targetRequestId: string;
}

export type SandboxWorkerIncomingFrame = SandboxWorkerCallFrame | SandboxWorkerCancelFrame;

export interface SandboxWorkerChunkFrame {
  type: "chunk";
  requestId: string;
  stream: "stdout" | "stderr";
  dataBase64: string;
}

export interface SandboxWorkerResultFrame {
  type: "result";
  requestId: string;
  ok: true;
  workerMeta: {
    protocolVersion: string;
    workerPid: number;
    workerSha: string;
    socketActivation: boolean;
  };
  result: unknown;
}

export interface SandboxWorkerErrorFrame {
  type: "result";
  requestId: string;
  ok: false;
  workerMeta: {
    protocolVersion: string;
    workerPid: number;
    workerSha: string;
    socketActivation: boolean;
  };
  error: {
    code: SandboxErrorCode;
    status: number;
    message: string;
  };
}

export type SandboxWorkerOutgoingFrame =
  | SandboxWorkerChunkFrame
  | SandboxWorkerResultFrame
  | SandboxWorkerErrorFrame;

export interface ValidatedWorkerCreateParams {
  id: string;
  displayName?: string;
  starcoreId?: string;
  explicitVerifiedMounts: VerifiedReadonlyMount[];
  resources?: Partial<SandboxResourceLimits>;
  networkMode?: "none";
  allowDegradedForAdminVerify?: boolean;
}

export interface ValidatedWorkerExecuteParams {
  id: string;
  argv?: string[];
  shellCommand?: string;
  cwd?: string;
  stdinBase64?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  streamChunks?: boolean;
  allowDegradedForAdminVerify?: boolean;
}

export interface ValidatedWorkerPackageParams extends SandboxPackageBoundaryRequest {}

const ALLOWED_METHODS = new Set<SandboxWorkerMethod>([
  "ping",
  "probe",
  "create",
  "start",
  "freeze",
  "resume",
  "stop",
  "inspect",
  "execute",
  "reconfigureMounts",
  "stopAllActive",
  "evaluatePackageBoundary",
  "list",
  "destroy",
]);

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORBIDDEN_VERIFICATION_OVERRIDE_KEYS = [
  "verified",
  "forceVerified",
  "overrideCapabilities",
  "forceAvailable",
] as const;

function hasForbiddenVerificationOverrideField(record: Record<string, unknown>): boolean {
  for (const key of FORBIDDEN_VERIFICATION_OVERRIDE_KEYS) {
    if (key in record) return true;
  }
  return false;
}

function isValidFormatV1ReportShape(parsed: unknown): parsed is SandboxVerificationReport {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const candidate = parsed as Partial<SandboxVerificationReport>;
  return (
    candidate.format === 1 &&
    typeof candidate.verifiedAt === "string" &&
    Number.isFinite(Date.parse(candidate.verifiedAt)) &&
    typeof candidate.overallPassed === "boolean" &&
    typeof candidate.baseImage === "string" &&
    Array.isArray(candidate.scenarios)
  );
}

export function computeVerificationReportStatSignatureSync(reportPath: string): string {
  try {
    const st = lstatSync(reportPath);
    return `${st.dev}:${st.ino}:${st.mode}:${st.uid}:${st.nlink}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return "absent";
    }
    return "unreadable";
  }
}

export async function inspectVerificationReportFile(reportPath: string): Promise<AttestedVerificationReportEnvelope> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(reportPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { reportFilePresent: false, provenanceTrusted: true, provenanceError: null, report: null };
    }
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告文件状态无法安全核实。",
      report: null,
    };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 512 * 1024) {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告文件类型、硬链接计数或体积超出安全边界。",
      report: null,
    };
  }
  if (process.platform === "linux") {
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    if ((st.mode & 0o077) !== 0) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: "自检报告文件包含组或其他用户访问权限位，拒绝作为可信实机报告加载。",
        report: null,
      };
    }
    if (myUid !== null && st.uid !== myUid && st.uid !== 0) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: `自检报告文件所有者 UID (${st.uid}) 非当前服务账户或 root，拒绝加载。`,
        report: null,
      };
    }
  }
  try {
    const parsed = JSON.parse(await readFile(reportPath, "utf8")) as unknown;
    if (!isValidFormatV1ReportShape(parsed)) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: "自检报告 JSON 结构不符合 format v1 契约。",
        report: null,
      };
    }
    return {
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      report: parsed,
    };
  } catch {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "无法读取或解析自检报告文件内容。",
      report: null,
    };
  }
}

export function inspectVerificationReportFileSync(reportPath: string): AttestedVerificationReportEnvelope {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(reportPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { reportFilePresent: false, provenanceTrusted: true, provenanceError: null, report: null };
    }
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告文件状态无法安全核实。",
      report: null,
    };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 512 * 1024) {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告文件类型、硬链接计数或体积超出安全边界。",
      report: null,
    };
  }
  if (process.platform === "linux") {
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    if ((st.mode & 0o077) !== 0) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: "自检报告文件包含组或其他用户访问权限位，拒绝作为可信实机报告加载。",
        report: null,
      };
    }
    if (myUid !== null && st.uid !== myUid && st.uid !== 0) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: `自检报告文件所有者 UID (${st.uid}) 非当前服务账户或 root，拒绝加载。`,
        report: null,
      };
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
    if (!isValidFormatV1ReportShape(parsed)) {
      return {
        reportFilePresent: true,
        provenanceTrusted: false,
        provenanceError: "自检报告 JSON 结构不符合 format v1 契约。",
        report: null,
      };
    }
    return {
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      report: parsed,
    };
  } catch {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "无法读取或解析自检报告文件内容。",
      report: null,
    };
  }
}

export function parseAndValidateVerificationEnvelope(
  raw: unknown,
): AttestedVerificationReportEnvelope | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告传输信封结构不合法。",
      report: null,
    };
  }
  const obj = raw as Record<string, unknown>;
  if (hasForbiddenVerificationOverrideField(obj)) {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告传输信封包含禁止的直接准入覆盖字段。",
      report: null,
    };
  }
  if (typeof obj.reportFilePresent !== "boolean" || typeof obj.provenanceTrusted !== "boolean") {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: "自检报告传输信封字段类型不合法。",
      report: null,
    };
  }
  const provenanceError =
    typeof obj.provenanceError === "string" && obj.provenanceError.trim()
      ? obj.provenanceError.trim().slice(0, 512)
      : null;

  if (!obj.reportFilePresent) {
    return {
      reportFilePresent: false,
      provenanceTrusted: true,
      provenanceError: null,
      report: null,
    };
  }
  if (!obj.provenanceTrusted || !isValidFormatV1ReportShape(obj.report)) {
    return {
      reportFilePresent: true,
      provenanceTrusted: false,
      provenanceError: provenanceError ?? "自检报告来源不可信或 JSON 结构不符合 format v1 契约。",
      report: null,
    };
  }
  return {
    reportFilePresent: true,
    provenanceTrusted: true,
    provenanceError: null,
    report: obj.report,
  };
}

export function computeVerificationEnvelopeDigest(
  envelope: AttestedVerificationReportEnvelope | null,
): string {
  if (!envelope) return "none";
  return createHash("sha256").update(JSON.stringify(envelope), "utf8").digest("hex");
}

export function verifyWorkerSharedToken(expectedToken: string, candidateToken: unknown): boolean {
  if (!expectedToken || typeof candidateToken !== "string" || !candidateToken) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const candidateBuf = Buffer.from(candidateToken, "utf8");
  if (expectedBuf.byteLength === 0 || expectedBuf.byteLength !== candidateBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

export function isValidInstallationUuid(raw: unknown): raw is string {
  return typeof raw === "string" && UUID_RE.test(raw);
}

export function parseAndValidateIncomingFrame(line: string): SandboxWorkerIncomingFrame {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error("INVALID_JSON_FRAME");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("INVALID_FRAME_OBJECT");
  }
  const obj = raw as Record<string, unknown>;

  // Reject any attempt to pass raw Podman CLI / host shell keys or self-declared verified overrides in frame envelope
  if ("podmanArgs" in obj || "hostShell" in obj || "rawCommand" in obj) {
    throw new Error("FORBIDDEN_RAW_COMMAND_FIELD");
  }
  if (hasForbiddenVerificationOverrideField(obj)) {
    throw new Error("FORBIDDEN_VERIFICATION_OVERRIDE_FIELD");
  }

  if (obj.type === "cancel") {
    if (
      typeof obj.protocolVersion !== "string" ||
      typeof obj.authToken !== "string" ||
      typeof obj.targetRequestId !== "string" ||
      !REQUEST_ID_RE.test(obj.targetRequestId)
    ) {
      throw new Error("INVALID_CANCEL_FRAME");
    }
    return {
      type: "cancel",
      protocolVersion: obj.protocolVersion,
      authToken: obj.authToken,
      targetRequestId: obj.targetRequestId,
    };
  }

  if (obj.type === "call") {
    if (
      typeof obj.protocolVersion !== "string" ||
      typeof obj.requestId !== "string" ||
      !REQUEST_ID_RE.test(obj.requestId) ||
      typeof obj.authToken !== "string" ||
      typeof obj.installationId !== "string" ||
      !UUID_RE.test(obj.installationId) ||
      typeof obj.method !== "string" ||
      !ALLOWED_METHODS.has(obj.method as SandboxWorkerMethod) ||
      !obj.params ||
      typeof obj.params !== "object" ||
      Array.isArray(obj.params)
    ) {
      throw new Error("INVALID_CALL_FRAME");
    }
    const params = obj.params as Record<string, unknown>;
    if ("podmanArgs" in params || "hostShell" in params || "rawCommand" in params) {
      throw new Error("FORBIDDEN_RAW_COMMAND_FIELD");
    }
    if (hasForbiddenVerificationOverrideField(params)) {
      throw new Error("FORBIDDEN_VERIFICATION_OVERRIDE_FIELD");
    }
    return {
      type: "call",
      protocolVersion: obj.protocolVersion,
      requestId: obj.requestId,
      authToken: obj.authToken,
      installationId: obj.installationId.toLowerCase(),
      method: obj.method as SandboxWorkerMethod,
      params,
    };
  }

  throw new Error("UNKNOWN_FRAME_TYPE");
}

export function encodeWorkerFrame(frame: SandboxWorkerOutgoingFrame | SandboxWorkerIncomingFrame): string {
  const text = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_WORKER_RESPONSE_FRAME_BYTES) {
    throw new Error("FRAME_SIZE_EXCEEDED");
  }
  return text;
}
