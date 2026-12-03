import { createHash } from "node:crypto";
import { defaultEmbeddingSettings, type EmbeddingSettings, type StardustConfig } from "./config.js";
import { ModelError, networkDiagnostic, upstreamDiagnostic } from "./model-diagnostics.js";

export type EmbeddingProfile = {
  identity: string;
  providerId: EmbeddingSettings["providerId"];
  modelId: string;
  dimensions: number | null;
  timeoutMs: number;
  batchSize: number;
};

export type EmbeddingResult = { vectors: number[][]; dimensions: number; durationMs: number };

const maxInputBytes = 16 * 1024;
const maxBatchBytes = 512 * 1024;
const maxResponseBytes = 16 * 1024 * 1024;
const maxDimensions = 8192;
const redacted = "[凭据已隐藏]";

export function canonicalEmbeddingBaseUrl(baseUrl: string): string {
  return baseUrl ? new URL(baseUrl).toString().replace(/\/+$/, "") : "";
}

export function embeddingTarget(config: StardustConfig) {
  const settings = config.embedding ?? defaultEmbeddingSettings;
  const { providerId, modelId, dimensions, timeoutMs, batchSize } = settings;
  const baseUrl = canonicalEmbeddingBaseUrl(providerId === "shared" ? config.model.baseUrl : settings.baseUrl);
  const endpoint = baseUrl ? `${baseUrl}/embeddings` : "";
  const profile: EmbeddingProfile = {
    providerId, modelId, dimensions, timeoutMs, batchSize,
    identity: createHash("sha256").update(JSON.stringify(["openai-compatible", providerId, endpoint, modelId, dimensions])).digest("hex"),
  };
  const configured = Boolean(endpoint && modelId);
  const authorized = configured && settings.enabled && baseUrl === canonicalEmbeddingBaseUrl(settings.authorizedBaseUrl);
  return { settings, baseUrl, endpoint, profile, configured, authorized };
}

export function redactEmbeddingText(text: string, secrets: readonly string[]): string {
  const sanitized = text
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'}]+/gi, redacted)
    .replace(/(?:\b(?:api[-_ ]?key|access[-_ ]?(?:token|key)|password|(?:app[-_ ]?)?secret|token|authorization|cookie|[\w-]+_(?:API_KEY|SECRET|TOKEN|PASSWORD|ACCESS_KEY_ID))|密钥|密码|令牌)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'}]+)/gi, redacted)
    .replace(/\b(?:sk|secret|token|api[-_]?key)[-_][A-Za-z0-9_-]{4,}\b/gi, redacted)
    .replace(/https?:\/\/[^\s"'<>]+/gi, (candidate) => {
      try {
        const url = new URL(candidate);
        if (!(url.username || url.password || url.search || url.hash)) return candidate;
        url.username = ""; url.password = ""; url.search = ""; url.hash = "";
        return url.toString();
      } catch { return candidate; }
    });
  return [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)
    .reduce((value, secret) => value.replaceAll(secret, redacted), sanitized);
}

async function readEmbeddingJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new ModelError("EMPTY_EMBEDDING_RESPONSE", 502);
  if (Number(response.headers.get("content-length")) > maxResponseBytes) {
    void response.body.cancel().catch(() => {});
    throw new ModelError("INVALID_EMBEDDING_RESPONSE", 502);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    for (;;) {
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) { ended = true; break; }
      size += part.value.length;
      if (size > maxResponseBytes) throw new ModelError("INVALID_EMBEDDING_RESPONSE", 502);
      chunks.push(part.value);
    }
    if (!size) throw new ModelError("EMPTY_EMBEDDING_RESPONSE", 502);
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
    catch { throw new ModelError("INVALID_EMBEDDING_RESPONSE", 502); }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!ended) cancel();
    reader.releaseLock();
  }
}

function validateVectors(payload: unknown, count: number, expectedDimensions: number | null) {
  const data = (payload as { data?: unknown } | null)?.data;
  if (Array.isArray(data) && data.length === 0) throw new ModelError("EMPTY_EMBEDDING_RESPONSE", 502);
  if (!Array.isArray(data) || data.length !== count) throw new ModelError("EMBEDDING_BATCH_MISMATCH", 502);
  const vectors = new Array<number[]>(count);
  let dimensions = expectedDimensions;
  for (const row of data) {
    const entry = row as { index?: unknown; embedding?: unknown } | null;
    const index = entry?.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || vectors[index]) throw new ModelError("EMBEDDING_BATCH_MISMATCH", 502);
    const vector = entry?.embedding;
    if (!Array.isArray(vector) || !vector.length || vector.length > maxDimensions) throw new ModelError("INVALID_EMBEDDING_VECTOR", 502);
    dimensions ??= vector.length;
    if (vector.length !== dimensions) throw new ModelError("EMBEDDING_DIMENSION_MISMATCH", 502);
    if (vector.some((value) => typeof value !== "number" || !Number.isFinite(value) || !Number.isFinite(Math.fround(value))) ||
        !vector.some((value) => Math.fround(value) !== 0)) throw new ModelError("INVALID_EMBEDDING_VECTOR", 502);
    vectors[index] = vector as number[];
  }
  return { vectors, dimensions: dimensions! };
}

const unsupportedErrors = new Set(["unsupported_endpoint", "unsupported_model", "model_not_supported", "unsupported_operation", "not_implemented", "embedding_not_supported", "embeddings_not_supported"]);

export async function requestEmbeddings(
  request: typeof fetch,
  endpoint: string,
  profile: EmbeddingProfile,
  key: string,
  secrets: string[],
  input: string | readonly string[],
  cancellation?: AbortSignal,
  connectionTest = false,
): Promise<EmbeddingResult> {
  const startedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  const timeout = AbortSignal.timeout(profile.timeoutMs);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  try {
    signal.throwIfAborted();
    if (typeof input !== "string" && !Array.isArray(input)) throw new ModelError("INVALID_INPUT", 400);
    const items = typeof input === "string" ? [input] : Array.from(input);
    if (!items.length || items.length > profile.batchSize || items.some((text) =>
      typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > maxInputBytes) ||
      items.reduce((size, text) => size + Buffer.byteLength(text), 0) > maxBatchBytes) throw new ModelError("INVALID_INPUT", 400);
    if (!connectionTest && items.some((text) => redactEmbeddingText(text, secrets) !== text)) throw new ModelError("EMBEDDING_SENSITIVE_INPUT", 400);
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const response = await request(endpoint, {
      method: "POST", redirect: "error", headers, signal,
      body: JSON.stringify({ model: profile.modelId, input: typeof input === "string" ? input : items, ...(profile.dimensions !== null && { dimensions: profile.dimensions }) }),
    });
    signal.throwIfAborted();
    if (!response.ok) {
      const diagnostic = await upstreamDiagnostic(response, endpoint, secrets, connectionTest ? items[0]! : "", signal);
      signal.throwIfAborted();
      const category = response.status === 405 || response.status === 501 || [diagnostic.code, diagnostic.type].some(value => value && unsupportedErrors.has(value.toLowerCase()))
        ? "EMBEDDING_UNSUPPORTED" : diagnostic.category;
      // Private requests never surface untrusted error fields, which can echo individual words or encode the input.
      const details = connectionTest ? diagnostic : { source: diagnostic.source, status: diagnostic.status, retryAfterMs: diagnostic.retryAfterMs };
      throw new ModelError(category, 502, { ...details, category, durationMs: elapsedMs() });
    }
    const result = validateVectors(await readEmbeddingJson(response, signal), items.length, profile.dimensions);
    return { ...result, durationMs: elapsedMs() };
  } catch (error) {
    if (cancellation?.aborted) throw new ModelError("REQUEST_CANCELLED", 499, { source: "stardust", category: "REQUEST_CANCELLED", durationMs: elapsedMs() });
    if (error instanceof ModelError) throw new ModelError(error.code, error.status, { ...error.diagnostic, durationMs: elapsedMs() });
    const diagnostic = networkDiagnostic(error, timeout.aborted, endpoint, secrets, "");
    if (!connectionTest) delete diagnostic.target;
    throw new ModelError(diagnostic.category, diagnostic.category === "TIMEOUT" ? 504 : 502, { ...diagnostic, durationMs: elapsedMs() });
  }
}
