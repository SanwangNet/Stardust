import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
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
  SandboxErrorCode,
  SandboxPackageBoundaryRequest,
  SandboxResourceLimits,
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

  // Reject any attempt to pass raw Podman CLI / host shell keys in frame envelope
  if ("podmanArgs" in obj || "hostShell" in obj || "rawCommand" in obj) {
    throw new Error("FORBIDDEN_RAW_COMMAND_FIELD");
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
