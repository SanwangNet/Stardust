import { createConfigStore, ConfigValidationError, type EmbeddingSettings, type StardustConfig } from "./config.js";
import { createSecretStore } from "./model-secret.js";
import {
  compressionDiagnostic,
  createTimeoutSignal,
  extractCancelSource,
  isTimeoutReason,
  ModelError,
  networkDiagnostic,
  safeTarget,
  upstreamDiagnostic,
  type ModelCancelSource,
  type ModelDiagnostic,
} from "./model-diagnostics.js";
import { canonicalEmbeddingBaseUrl, embeddingTarget, redactEmbeddingText, requestEmbeddings, type EmbeddingProfile, type EmbeddingResult } from "./model-embedding.js";
import { collectModelStream, collectModelTurn } from "./model-stream.js";
import { randomUUID } from "node:crypto";
import { logger, type LogService } from "./logger.js";
import { classifyModel, type ModelCategory } from "./model-classification.js";
import type { ConversationContextMessage } from "./conversation-context.js";

export { ModelError } from "./model-diagnostics.js";
export type { ModelCancelSource, ModelDiagnostic } from "./model-diagnostics.js";
export type { EmbeddingProfile, EmbeddingResult } from "./model-embedding.js";

export const MIN_BACKGROUND_MODEL_TIMEOUT_MS = 10_000;
export const MAX_BACKGROUND_MODEL_TIMEOUT_MS = 1_800_000;
export const DEFAULT_CONTEXT_COMPRESSION_TIMEOUT_MS = 180_000;
export const DEFAULT_MEMORY_TIMEOUT_MS = 300_000;

export type BackgroundModelCallContext = {
  taskId: string;
  timeoutMs?: number;
  stream?: boolean;
  privateTexts?: string[];
  maxOutputTokens?: number;
  dispatchTracked?: boolean;
  onDispatch?: () => void;
  responseMeta?: {
    finishReason?: string;
    truncated?: boolean;
    effectiveTimeoutMs?: number;
  };
};

function resolveBackgroundTimeoutMs(requested: number | undefined, fallbackMs: number): number {
  if (typeof requested === "number" && Number.isSafeInteger(requested) && requested > 0) {
    return requested;
  }
  return fallbackMs;
}
const compressionErrors = new WeakSet<ModelError>();
const validatedCompressionModels = new WeakMap<object,string>();
export function compressionFailureDiagnostic(error: unknown): ModelDiagnostic | undefined {
  return error instanceof ModelError && compressionErrors.has(error) ? error.diagnostic : undefined;
}
export function validatedCompressionModel(context: object): string | undefined { return validatedCompressionModels.get(context); }
type ModelSettings = StardustConfig["model"];
export type ToolCall = { id: string; name: string; arguments: string };
export type ModelTurnMessage = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_call_id?: string; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] };
const maxMessage = 32 * 1024;
const maxResponse = 1024 * 1024;

function parseKeyChange(data: Record<string, unknown>, store: ReturnType<typeof createSecretStore>, capability: "chat" | "embedding") {
  const action = data.keyAction;
  if (action !== "keep" && action !== "set" && action !== "clear") throw new ModelError("INVALID_INPUT", 400);
  if (action === "set" ? typeof data.apiKey !== "string" || !data.apiKey : data.apiKey !== undefined) throw new ModelError("INVALID_INPUT", 400);
  const key = action === "set" ? data.apiKey as string : "";
  try { store.validateKey(key, capability); } catch { throw new ModelError("INVALID_INPUT", 400); }
  return { action, key };
}

function invalidConfig(error: ConfigValidationError): ModelError {
  return new ModelError("INVALID_INPUT", 400, { source: "stardust", category: "INVALID_INPUT", code: "INVALID_INPUT", message: error.message });
}

export class ModelService {
  constructor(
    private readonly store: ReturnType<typeof createConfigStore> = createConfigStore(),
    private readonly secrets: ReturnType<typeof createSecretStore> = createSecretStore(),
    private readonly request: typeof fetch = fetch,
    private readonly logs: LogService = logger,
  ) {}

  getConfig() {
    const model = this.store.loadConfig().model;
    const { key, fileKey, source, fileConfigured } = this.secrets.getKey();
    const redact = (value: string) => [key, fileKey].filter(Boolean).reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
    return { baseUrl: redact(model.baseUrl), modelId: redact(model.modelId), timeoutMs: model.timeoutMs, stream: model.stream, keyConfigured: Boolean(key), keySource: source, fileKeyConfigured: fileConfigured, processOverride: source === "process" };
  }

  saveConfig(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ModelError("INVALID_INPUT", 400);
    const data = input as Record<string, unknown>;
    if (Object.keys(data).some((key) => !["baseUrl", "modelId", "timeoutMs", "stream", "keyAction", "apiKey"].includes(key))) throw new ModelError("INVALID_INPUT", 400);
    if (typeof data.baseUrl !== "string" || typeof data.modelId !== "string" || typeof data.timeoutMs !== "number") throw new ModelError("INVALID_INPUT", 400);
    const { action, key: newKey } = parseKeyChange(data, this.secrets, "chat");
    if (data.stream !== undefined && typeof data.stream !== "boolean") throw new ModelError("INVALID_INPUT", 400);
    const current = this.store.loadConfig();
    const model: ModelSettings = { baseUrl: data.baseUrl.trim(), modelId: data.modelId.trim(), timeoutMs: data.timeoutMs, stream: data.stream === undefined ? current.model.stream : data.stream as boolean };
    const { key: active, fileKey } = this.secrets.getKey();
    if ([active, fileKey, newKey].some((key) => key && (model.baseUrl.includes(key) || model.modelId.includes(key)))) throw new ModelError("INVALID_INPUT", 400);
    try {
      // Config schema validates all fields before either file is changed.
      this.store.validateConfig({ ...current, model });
    } catch (error) {
      if (error instanceof ConfigValidationError) throw invalidConfig(error);
      throw error;
    }
    try {
      this.store.saveConfig({ ...current, model });
      if (action !== "keep") this.secrets.saveKey(newKey);
    } catch {
      this.logs.write("ERROR", "model", "模型配置保存失败；部分修改可能已写入。");
      throw new ModelError("SAVE_FAILED", 500, { source: "stardust", category: "SAVE_FAILED", code: "SAVE_FAILED", message: "保存失败，部分修改可能已写入，请重新加载后检查。" });
    }
    return this.getConfig();
  }

  private embeddingKeys() {
    const chat = this.secrets.getKey();
    const embedding = this.secrets.getKey("embedding");
    return { chat, embedding, all: [chat.key, chat.fileKey, embedding.key, embedding.fileKey] };
  }

  getEmbeddingProfile(): EmbeddingProfile | undefined {
    const target = embeddingTarget(this.store.loadConfig());
    return target.authorized ? target.profile : undefined;
  }

  getEmbeddingConfigState(): {
    state: "not_configured" | "disabled" | "authorization_required" | "enabled";
    providerId: "shared" | "custom";
    modelId: string | null;
    dimensions: number | null;
  } {
    const view = this.getEmbeddingConfig();
    return {
      state: view.state,
      providerId: view.providerId,
      modelId: view.modelId || null,
      dimensions: view.dimensions,
    };
  }

  sanitizeEmbeddingText(text: string): string {
    return redactEmbeddingText(text, this.embeddingKeys().all);
  }

  getEmbeddingConfig() {
    const config = this.store.loadConfig();
    const target = embeddingTarget(config);
    const { chat, embedding, all } = this.embeddingKeys();
    const credential = target.settings.providerId === "shared" ? chat : embedding;
    const redact = (value: string) => all.filter(Boolean).reduce((text, key) => text.replaceAll(key, "[REDACTED]"), value);
    const { enabled, providerId, baseUrl, modelId, timeoutMs, batchSize, dimensions } = target.settings;
    const state: "not_configured" | "disabled" | "authorization_required" | "enabled" = !target.configured
      ? "not_configured"
      : target.authorized
        ? "enabled"
        : enabled
          ? "authorization_required"
          : "disabled";
    return {
      enabled, providerId, baseUrl: redact(baseUrl), sharedBaseUrl: redact(canonicalEmbeddingBaseUrl(config.model.baseUrl)),
      modelId: redact(modelId), timeoutMs, batchSize, dimensions,
      state,
      keyConfigured: Boolean(credential.key), fileKeyConfigured: credential.fileConfigured, processOverride: credential.source === "process",
      customKeyConfigured: Boolean(embedding.key), customFileKeyConfigured: embedding.fileConfigured, customProcessOverride: embedding.source === "process",
    };
  }

  saveEmbeddingConfig(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ModelError("INVALID_INPUT", 400);
    const data = input as Record<string, unknown>;
    if (Object.keys(data).some(key => !["enabled", "providerId", "baseUrl", "sharedBaseUrl", "modelId", "timeoutMs", "batchSize", "dimensions", "keyAction", "apiKey"].includes(key))) throw new ModelError("INVALID_INPUT", 400);
    if (typeof data.enabled !== "boolean" || typeof data.baseUrl !== "string" || typeof data.modelId !== "string" ||
        (data.providerId !== "shared" && data.providerId !== "custom") || typeof data.timeoutMs !== "number" ||
        typeof data.batchSize !== "number" || (data.dimensions !== null && typeof data.dimensions !== "number") ||
        (data.sharedBaseUrl !== undefined && typeof data.sharedBaseUrl !== "string")) throw new ModelError("INVALID_INPUT", 400);
    const { action, key } = parseKeyChange(data, this.secrets, "embedding");
    if (data.providerId === "shared" && action !== "keep") throw new ModelError("INVALID_INPUT", 400);
    const current = this.store.loadConfig();
    const keys = this.embeddingKeys();
    const currentSharedBaseUrl = canonicalEmbeddingBaseUrl(current.model.baseUrl);
    const settings: EmbeddingSettings = {
      enabled: data.enabled, providerId: data.providerId, modelId: data.modelId.trim(),
      baseUrl: data.providerId === "shared" ? current.embedding?.baseUrl ?? "" : data.baseUrl.trim(),
      timeoutMs: data.timeoutMs, batchSize: data.batchSize, dimensions: data.dimensions,
      authorizedBaseUrl: "",
    };
    const effectiveUrl = data.providerId === "shared" ? currentSharedBaseUrl : settings.baseUrl;
    if ([...keys.all, key].some(secret => secret && [settings.baseUrl, settings.modelId, effectiveUrl].some(value => value.includes(secret)))) throw new ModelError("INVALID_INPUT", 400);
    try { this.store.validateConfig({ ...current, embedding: settings }); }
    catch (error) { if (error instanceof ConfigValidationError) throw invalidConfig(error); throw error; }
    if (settings.enabled && (!effectiveUrl || !settings.modelId)) throw new ModelError("NOT_CONFIGURED", 400);
    if (settings.enabled && settings.providerId === "shared" && data.sharedBaseUrl !== undefined && data.sharedBaseUrl !== currentSharedBaseUrl) throw new ModelError("EMBEDDING_CONFIG_CHANGED", 409);
    const previousCustomUrl = canonicalEmbeddingBaseUrl(current.embedding?.baseUrl ?? "");
    if (settings.providerId === "custom" && previousCustomUrl && canonicalEmbeddingBaseUrl(settings.baseUrl) !== previousCustomUrl &&
        keys.embedding.fileConfigured && keys.embedding.source !== "process" && action === "keep") throw new ModelError("EMBEDDING_KEY_ACTION_REQUIRED", 400);
    settings.authorizedBaseUrl = settings.enabled ? canonicalEmbeddingBaseUrl(effectiveUrl) : "";
    try {
      if (action !== "keep") {
        // An interrupted two-file update leaves private Embedding dispatch disabled.
        this.store.saveConfig({ ...current, embedding: { ...settings, baseUrl: "", enabled: false, authorizedBaseUrl: "" } });
        this.secrets.saveKey(key, "embedding");
      }
      this.store.saveConfig({ ...current, embedding: settings });
    } catch {
      this.logs.write("ERROR", "model", "Embedding 配置保存失败，部分修改可能已写入。");
      throw new ModelError("SAVE_FAILED", 500, { source: "stardust", category: "SAVE_FAILED", code: "SAVE_FAILED", message: "保存失败，部分修改可能已写入，请重新加载后检查。" });
    }
    return this.getEmbeddingConfig();
  }

  embed(input: string | readonly string[], cancellation?: AbortSignal, expectedIdentity?: string): Promise<EmbeddingResult> {
    return this.runEmbedding(input, cancellation, expectedIdentity, false);
  }

  async testEmbeddingConnection(cancellation?: AbortSignal) {
    const result = await this.runEmbedding("Stardust embedding connection check.", cancellation, undefined, true);
    return { ok: true, capability: "available", dimensions: result.dimensions, durationMs: result.durationMs };
  }

  private async runEmbedding(input: string | readonly string[], cancellation: AbortSignal | undefined, expectedIdentity: string | undefined, connectionTest: boolean): Promise<EmbeddingResult> {
    const target = embeddingTarget(this.store.loadConfig());
    if (!target.configured || (!connectionTest && !target.authorized)) throw new ModelError("NOT_CONFIGURED", 400);
    if (expectedIdentity !== undefined && expectedIdentity !== target.profile.identity) throw new ModelError("EMBEDDING_CONFIG_CHANGED", 409);
    const { chat, embedding, all } = this.embeddingKeys();
    if (all.some(secret => secret && (target.endpoint.includes(secret) || target.profile.modelId.includes(secret)))) throw new ModelError("INVALID_INPUT", 400);
    const credential = target.profile.providerId === "shared" ? chat : embedding;
    const inputCount = typeof input === "string" ? 1 : Array.isArray(input) ? input.length : 0;
    const stage = connectionTest ? "embedding-test" : "embedding";
    try {
      const result = await requestEmbeddings(this.request, target.endpoint, target.profile, credential.key, all, input, cancellation, connectionTest);
      this.logs.write("INFO", "model", "Embedding 请求完成。", { stage, inputCount, dimensions: result.dimensions, durationMs: result.durationMs });
      return result;
    } catch (error) {
      if (error instanceof ModelError) this.logs.write("WARN", "model", "Embedding 请求未完成。", { stage, inputCount, code: error.code, durationMs: error.diagnostic.durationMs, status: error.diagnostic.status });
      throw error;
    }
  }

  async listModels(cancellation?: AbortSignal): Promise<{ models: string[]; categories: Record<string, ModelCategory> }> {
    const { baseUrl, timeoutMs } = this.store.loadConfig().model;
    if (!baseUrl) throw new ModelError("NOT_CONFIGURED", 400);
    const { key, fileKey } = this.secrets.getKey();
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/models`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const timeout = createTimeoutSignal(timeoutMs);
    const signal = cancellation ? AbortSignal.any([timeout.signal, cancellation]) : timeout.signal;
    try {
      const response = await this.request(endpoint, { headers, redirect: "error", signal });
      if (!response.ok) {
        const diagnostic = await upstreamDiagnostic(response, endpoint, [key, fileKey], "", signal);
        diagnostic.timeoutMs = timeoutMs;
        throw new ModelError(diagnostic.category, 502, diagnostic);
      }
      const invalid = () => new ModelError("INVALID_RESPONSE", 502);
      if (Number(response.headers.get("content-length")) > maxResponse || !response.body) throw invalid();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let size = 0; let ended = false;
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      try {
        for (;;) {
          const part = await reader.read();
          if (signal.aborted) throw signal.reason;
          if (part.done) { ended = true; break; }
          size += part.value.length; if (size > maxResponse) throw invalid();
          chunks.push(part.value);
        }
      } finally { signal.removeEventListener("abort", cancel); if (!ended) cancel(); reader.releaseLock(); }
      let data: unknown;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw invalid(); }
      const entries = (data as { data?: unknown })?.data;
      if (!Array.isArray(entries) || entries.length > 10000) throw invalid();
      const ids = entries.map((entry: unknown) => (entry as { id?: unknown } | null)?.id);
      if (ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/.test(id) || [key, fileKey].some((secret) => secret && id.includes(secret)))) throw invalid();
      const categories: Record<string, ModelCategory> = Object.create(null) as Record<string, ModelCategory>;
      for (let i = 0; i < entries.length; i++) {
        const id = ids[i] as string;
        const category = classifyModel(id, entries[i]);
        categories[id] = categories[id] === "chat" || category === "chat" ? "chat" : "other";
      }
      return { models: [...new Set(ids as string[])].sort((a, b) => a.localeCompare(b)), categories };
    } catch (error) {
      if (error instanceof ModelError) throw error;
      const timedOut = timeout.aborted || Boolean(cancellation?.aborted && isTimeoutReason(cancellation.reason));
      if (cancellation?.aborted && !timedOut) {
        throw new ModelError("REQUEST_CANCELLED", 499, {
          source: "stardust",
          category: "REQUEST_CANCELLED",
          code: "REQUEST_CANCELLED",
          timeoutMs,
          cancelSource: extractCancelSource(cancellation.reason) ?? "manual_cancel",
        });
      }
      const diagnostic = networkDiagnostic(error, timedOut, endpoint, [key, fileKey], "");
      diagnostic.timeoutMs = timeoutMs;
      if (diagnostic.category === "TIMEOUT") diagnostic.cancelSource = "timeout";
      throw new ModelError(diagnostic.category, diagnostic.category === "TIMEOUT" ? 504 : 502, diagnostic);
    } finally {
      timeout.cleanup();
    }
  }

  async chat(message: unknown, cancellation?: AbortSignal, context?: { eventId?: string }, onContent?: (chunk: string) => void): Promise<string> {
    const requestId = randomUUID();
    const started = Date.now();
    this.logs.write("DEBUG", "model", "模型请求开始。", { requestId, eventId: context?.eventId });
    try {
      const reply = await this.performChat(message, cancellation, onContent);
      this.logs.write("INFO", "model", "模型请求完成。", { requestId, eventId: context?.eventId, durationMs: Date.now() - started });
      return reply;
    } catch (error) {
      let secrets: string[] = typeof message === "string" ? [message] : [];
      try { const keys = this.secrets.getKey(); secrets = [...secrets, keys.key, keys.fileKey]; } catch {}
      const diagnostic = error instanceof ModelError ? error.diagnostic : undefined;
      this.logs.write("ERROR", "model", "模型请求失败。", { requestId, eventId: context?.eventId, durationMs: Date.now() - started, status: diagnostic?.status, code: diagnostic?.code, category: diagnostic?.category, message: diagnostic?.message }, secrets);
      throw error;
    }
  }
  async chatContext(messages: ConversationContextMessage[], cancellation?: AbortSignal, context?: { eventId?: string; responseMeta?: { finishReason?: string; truncated?: boolean } }): Promise<string> {
    if (!Array.isArray(messages) || !messages.length || messages.some((entry) => !entry || !["system", "user", "assistant"].includes(entry.role) || typeof entry.content !== "string" || !entry.content.trim()) || messages.at(-1)?.role !== "user") throw new ModelError("INVALID_INPUT", 400);
    const last = messages.at(-1)!;
    const requestId = randomUUID(), started = Date.now();
    this.logs.write("DEBUG", "model", "模型请求开始。", { requestId, eventId: context?.eventId });
    try {
      let rawFinishReason: string | undefined;
      const reply = await this.performChat(last.content, cancellation, undefined, messages, undefined, undefined, undefined, {
        onFinishReason: (reason) => { rawFinishReason = reason; },
      });
      if (context) {
        const cleanReason = typeof rawFinishReason === "string" && /^[\w.:/-]{1,64}$/.test(rawFinishReason) ? rawFinishReason : undefined;
        const truncated = cleanReason !== undefined && ["length", "max_tokens", "model_context_window_exceeded", "incomplete"].includes(cleanReason.toLowerCase());
        context.responseMeta = { ...(cleanReason !== undefined ? { finishReason: cleanReason } : {}), truncated };
      }
      this.logs.write("INFO", "model", "模型请求完成。", { requestId, eventId: context?.eventId, durationMs: Date.now() - started });
      return reply;
    } catch (error) {
      const diagnostic = error instanceof ModelError ? error.diagnostic : undefined;
      let secrets = messages.map((entry) => entry.content);
      try { const keys = this.secrets.getKey(); secrets = [...secrets, keys.key, keys.fileKey]; } catch {}
      this.logs.write("ERROR", "model", "模型请求失败。", { requestId, eventId: context?.eventId, durationMs: Date.now() - started, status: diagnostic?.status, code: diagnostic?.code, category: diagnostic?.category, message: diagnostic?.message }, secrets);
      throw error;
    }
  }
  async synthesizeGlobalContext(system: string, input: string, cancellation?: AbortSignal): Promise<string> {
    const started = Date.now();
    try {
      const result = await this.performChat(input, cancellation, undefined, [{ role: "system", content: system }, { role: "user", content: input }], 2000);
      this.logs.write("INFO", "global-context", "全局上下文综合完成。", { durationMs: Date.now() - started });
      return result;
    } catch (error) {
      this.logs.write("WARN", "global-context", "全局上下文综合失败。", { durationMs: Date.now() - started, code: error instanceof ModelError ? error.code : "SYNTHESIS_FAILED" });
      throw error;
    }
  }
  contextCompressionAvailable(): boolean {
    return !!this.store.loadConfig().model.baseUrl;
  }
  reflectMemory(
    modelId: string,
    system: string,
    input: string,
    signal: AbortSignal,
    context?: BackgroundModelCallContext,
  ): Promise<string> {
    const effectiveTimeoutMs = resolveBackgroundTimeoutMs(context?.timeoutMs, DEFAULT_MEMORY_TIMEOUT_MS);
    return this.runBackgroundStructuredChat("memory-reflection", modelId, system, input, signal, effectiveTimeoutMs, context);
  }
  compressContext(
    modelId: string,
    system: string,
    input: string,
    signal: AbortSignal,
    context?: BackgroundModelCallContext,
  ): Promise<string> {
    const effectiveTimeoutMs = resolveBackgroundTimeoutMs(context?.timeoutMs, DEFAULT_CONTEXT_COMPRESSION_TIMEOUT_MS);
    return this.runBackgroundStructuredChat("context-compression", modelId, system, input, signal, effectiveTimeoutMs, context);
  }
  private async runBackgroundStructuredChat(
    scope: "memory-reflection" | "context-compression",
    modelId: string,
    system: string,
    input: string,
    signal: AbortSignal,
    effectiveTimeoutMs: number,
    context?: BackgroundModelCallContext,
  ): Promise<string> {
    if (context) {
      context.dispatchTracked = true;
      context.responseMeta = { ...context.responseMeta, effectiveTimeoutMs };
    }
    const started = Date.now();
    let secrets: string[] = [];
    let keysLoaded = false;
    const privateTexts = [system, input, ...(context?.privateTexts ?? [])];
    try {
      const rows: unknown = JSON.parse(input);
      if (Array.isArray(rows)) for (const row of rows) {
        if (row && typeof row === "object" && typeof (row as {content?:unknown}).content === "string") privateTexts.push((row as {content:string}).content);
      }
    } catch { /* Input may be supplied directly by a caller. */ }
    try {
      const settings = this.store.loadConfig().model;
      const { key, fileKey } = this.secrets.getKey();
      secrets = [key, fileKey];
      keysLoaded = true;
      if (!modelId.trim() || secrets.some(secret=>secret && modelId.includes(secret))) throw new ModelError("INVALID_INPUT",400);
      const safeModelId = compressionDiagnostic({source:"stardust",category:"VALID",modelId},secrets,privateTexts).modelId;
      if (safeModelId && context) validatedCompressionModels.set(context,safeModelId);
      let rawFinishReason: string | undefined;
      const output = await this.performChat(
        input,
        signal,
        undefined,
        [{role:"system",content:system},{role:"user",content:input}],
        context?.maxOutputTokens ?? 3000,
        { baseUrl: settings.baseUrl, modelId, timeoutMs: effectiveTimeoutMs, stream: context?.stream === true },
        context?.onDispatch,
        { allowEmptyContent: true, onFinishReason: reason => { rawFinishReason = reason; } },
      );
      if (context) {
        const cleanReason =
          typeof rawFinishReason === "string" &&
          /^[\w.:/-]{1,64}$/.test(rawFinishReason) &&
          !secrets.some(secret => secret && rawFinishReason!.includes(secret))
            ? rawFinishReason
            : undefined;
        const truncated =
          cleanReason !== undefined &&
          ["length", "max_tokens", "model_context_window_exceeded", "incomplete"].includes(cleanReason.toLowerCase());
        context.responseMeta = {
          effectiveTimeoutMs,
          ...(cleanReason !== undefined ? { finishReason: cleanReason } : {}),
          truncated,
        };
      }
      return output;
    } catch (error) {
      const original = error instanceof ModelError ? error : new ModelError("COMPRESSION_FAILED", 502);
      const inferredCancelSource: ModelCancelSource | undefined =
        original.diagnostic.cancelSource ??
        (original.diagnostic.category === "TIMEOUT"
          ? "timeout"
          : original.code === "REQUEST_CANCELLED"
            ? extractCancelSource(signal.reason) ?? "manual_cancel"
            : undefined);
      const diagnostic = compressionDiagnostic(
        {
          ...original.diagnostic,
          modelId: keysLoaded ? modelId : undefined,
          timeoutMs: original.diagnostic.timeoutMs ?? effectiveTimeoutMs,
          cancelSource: inferredCancelSource,
          durationMs: Date.now() - started,
        },
        secrets,
        privateTexts,
      );
      const logScope = scope === "memory-reflection" ? "memory" : "context-compression";
      const logMessage = scope === "memory-reflection" ? "记忆反思模型请求失败。" : "上下文压缩请求失败。";
      this.logs.write(
        diagnostic.category === "REQUEST_CANCELLED" ? "WARN" : "ERROR",
        logScope,
        logMessage,
        {
          taskId: context?.taskId,
          modelId: diagnostic.modelId,
          status: diagnostic.status,
          code: diagnostic.code,
          category: diagnostic.category,
          message: diagnostic.message,
          durationMs: diagnostic.durationMs,
          timeoutMs: diagnostic.timeoutMs,
          cancelSource: diagnostic.cancelSource,
        },
        [...secrets, ...privateTexts],
      );
      const failure = new ModelError(
        diagnostic.category === "UPSTREAM_PAYLOAD_TOO_LARGE" ? diagnostic.category : original.code,
        original.status,
        diagnostic,
      );
      compressionErrors.add(failure);
      throw failure;
    }
  }
  async chatWithTools(messages: ModelTurnMessage[], tools: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[], cancellation?: AbortSignal): Promise<{ content: string; toolCalls: ToolCall[] }> {
    const { baseUrl, modelId, timeoutMs, stream } = this.store.loadConfig().model;
    if (!baseUrl || !modelId) throw new ModelError("NOT_CONFIGURED", 400);
    const { key, fileKey } = this.secrets.getKey();
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const privateText = messages.map((entry) => entry.content ?? "").join("\n");
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const timeout = createTimeoutSignal(timeoutMs);
    const signal = cancellation ? AbortSignal.any([timeout.signal, cancellation]) : timeout.signal;
    const started = Date.now(); const requestId = randomUUID();
    this.logs.write("DEBUG", "model", "工具对话模型请求开始。", { requestId });
    try {
      const response = await this.request(endpoint, { method: "POST", headers, body: JSON.stringify({ model: modelId, messages, ...(tools.length ? { tools } : {}), stream }), redirect: "error", signal });
      if (!response.ok) { const diagnostic = await upstreamDiagnostic(response, endpoint, [key, fileKey], privateText, signal); diagnostic.timeoutMs = timeoutMs; throw new ModelError(diagnostic.category, 502, diagnostic); }
      const invalid = () => new ModelError("INVALID_RESPONSE", 502);
      if (Number(response.headers.get("content-length")) > maxResponse) { await response.body?.cancel(); throw invalid(); }
      let turn: { content: string; toolCalls: ToolCall[] };
      if (stream) {
        const contentType = response.headers.get("content-type") ?? "";
        if (!/^text\/event-stream(?:\s*;|\s*$)/i.test(contentType) && /^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
          const errReader = response.body?.getReader();
          if (!errReader) throw invalid();
          const errChunks: Uint8Array[] = [];
          let errSize = 0;
          try {
            for (;;) {
              const part = await errReader.read();
              if (signal.aborted) throw signal.reason;
              if (part.done) break;
              errSize += part.value.byteLength;
              if (errSize > 65_536) { void errReader.cancel().catch(() => {}); throw invalid(); }
              errChunks.push(part.value);
            }
          } finally { try { errReader.releaseLock(); } catch {} }
          const errRaw = Buffer.concat(errChunks).toString("utf8");
          let parsedErr: Record<string, unknown> | undefined;
          try {
            const val = JSON.parse(errRaw) as unknown;
            if (val && typeof val === "object" && !Array.isArray(val)) parsedErr = val as Record<string, unknown>;
          } catch { throw invalid(); }
          if (parsedErr && ((parsedErr.error !== null && parsedErr.error !== undefined) || (Array.isArray(parsedErr.errors) && parsedErr.errors.length > 0))) {
            const diagnostic = await upstreamDiagnostic(new Response(errRaw, { status: response.status, headers: { "content-type": "application/json" } }), endpoint, [key, fileKey], privateText);
            diagnostic.status = response.status;
            throw new ModelError(diagnostic.category, 502, diagnostic);
          }
          throw invalid();
        }
        turn = await collectModelTurn(response, signal, maxResponse, invalid, () => new ModelError("STREAM_INCOMPLETE", 502), async (data) => {
          const diagnostic = await upstreamDiagnostic(new Response(data, { status: 200, headers: { "content-type": "application/json" } }), endpoint, [key, fileKey], privateText);
          return new ModelError(diagnostic.category, 502, diagnostic);
        });
      } else {
        const reader = response.body?.getReader(); if (!reader) throw invalid();
        const chunks: Uint8Array[] = []; let size = 0; let ended = false;
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener("abort", cancel, { once: true }); if (signal.aborted) cancel();
        try {
          for (;;) { const part = await reader.read(); if (signal.aborted) throw signal.reason; if (part.done) { ended = true; break; } size += part.value.length; if (size > maxResponse) throw invalid(); chunks.push(part.value); }
        } finally { signal.removeEventListener("abort", cancel); if (!ended) cancel(); try { reader.releaseLock(); } catch {} }
        let data: { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[]; error?: unknown; errors?: unknown };
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof data; } catch { throw invalid(); }
        if (data && typeof data === "object" && !Array.isArray(data) && !Array.isArray(data.choices) && (data.error != null || (Array.isArray(data.errors) && data.errors.length > 0))) {
          const diagnostic = await upstreamDiagnostic(new Response(JSON.stringify(data), { status: response.status, headers: { "content-type": "application/json" } }), endpoint, [key, fileKey], privateText);
          diagnostic.status = response.status;
          throw new ModelError(diagnostic.category, 502, diagnostic);
        }
        const msg = Array.isArray(data?.choices) ? data.choices[0]?.message : undefined;
        if (!msg || (msg.content != null && typeof msg.content !== "string") || (msg.tool_calls != null && !Array.isArray(msg.tool_calls))) throw invalid();
        const calls = (msg.tool_calls ?? []) as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
        if (calls.length > 8 || calls.some((call) => !call || call.type !== "function" || typeof call.id !== "string" || !call.id || call.id.length > 256 || typeof call.function?.name !== "string" || !call.function.name || call.function.name.length > 128 || typeof call.function.arguments !== "string" || call.function.arguments.length > 32768)) throw invalid();
        turn = { content: (msg.content as string | null | undefined) ?? "", toolCalls: calls.map((call) => ({ id: call.id as string, name: call.function!.name as string, arguments: call.function!.arguments as string })) };
        if (!turn.content.trim() && !turn.toolCalls.length) throw invalid();
      }
      if (new Set(turn.toolCalls.map((call) => call.id)).size !== turn.toolCalls.length || [key, fileKey].filter(Boolean).some((secret) => turn.toolCalls.some((call) => call.arguments.includes(secret) || call.id.includes(secret) || call.name.includes(secret)))) throw invalid();
      turn.content = [key, fileKey].filter(Boolean).reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), turn.content);
      this.logs.write("INFO", "model", "工具对话模型请求完成。", { requestId, durationMs: Date.now() - started });
      return turn;
    } catch (error) {
      const timedOut = timeout.aborted || Boolean(cancellation?.aborted && isTimeoutReason(cancellation.reason));
      const normalized =
        error instanceof ModelError
          ? error
          : cancellation?.aborted && !timedOut
            ? new ModelError("REQUEST_CANCELLED", 499, {
                source: "stardust",
                category: "REQUEST_CANCELLED",
                code: "REQUEST_CANCELLED",
                timeoutMs,
                cancelSource: extractCancelSource(cancellation.reason) ?? "manual_cancel",
              })
            : (() => {
                const diagnostic = networkDiagnostic(error, timedOut, endpoint, [key, fileKey], privateText);
                diagnostic.timeoutMs = timeoutMs;
                if (diagnostic.category === "TIMEOUT") diagnostic.cancelSource = "timeout";
                return new ModelError(diagnostic.category, diagnostic.category === "TIMEOUT" ? 504 : 502, diagnostic);
              })();
      this.logs.write("ERROR", "model", "工具对话模型请求失败。", { requestId, durationMs: Date.now() - started, status: normalized.diagnostic.status, code: normalized.diagnostic.code, category: normalized.diagnostic.category }, [key, fileKey, privateText]);
      throw normalized;
    } finally {
      timeout.cleanup();
    }
  }
  private async performChat(
    message: unknown,
    cancellation?: AbortSignal,
    onContent?: (chunk: string) => void,
    messages?: ConversationContextMessage[],
    maxTokens?: number,
    compressionSettings?: ModelSettings,
    onDispatch?: () => void,
    responseOptions?: { allowEmptyContent?: boolean; onFinishReason?: (reason: string | undefined) => void },
  ): Promise<string> {
    if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message, "utf8") > (compressionSettings ? 256_000 : maxMessage)) throw new ModelError("INVALID_INPUT", 400);
    const privateText = messages?.map((entry) => entry.content).join("\n") ?? message;
    const { baseUrl, modelId, timeoutMs, stream } = compressionSettings ?? this.store.loadConfig().model;
    if (!baseUrl || !modelId) throw new ModelError("NOT_CONFIGURED", 400);
    const { key, fileKey } = this.secrets.getKey();
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const timeout = createTimeoutSignal(timeoutMs);
    const signal = cancellation ? AbortSignal.any([timeout.signal, cancellation]) : timeout.signal;
    try {
      onDispatch?.();
      const response = await this.request(endpoint, { method: "POST", headers, body: JSON.stringify({ model: modelId, messages: messages ?? [{ role: "user", content: message }], stream, ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }) }), redirect: "error", signal });
      if (!response.ok) {
        const diagnostic = await upstreamDiagnostic(response, endpoint, [key, fileKey], privateText, signal);
        diagnostic.timeoutMs = timeoutMs;
        throw new ModelError(diagnostic.category, 502, diagnostic);
      }
      const invalidResponse = () => new ModelError("INVALID_RESPONSE", 502, { source: "upstream", category: "INVALID_RESPONSE", status: response.status, target: safeTarget(endpoint, [key, fileKey], privateText) });
      if (Number(response.headers.get("content-length")) > maxResponse) { await response.body?.cancel(); throw invalidResponse(); }
      if (stream) {
        const incomplete = () => new ModelError("STREAM_INCOMPLETE", 502, { source: "upstream", category: "STREAM_INCOMPLETE", status: response.status, target: safeTarget(endpoint, [key, fileKey], privateText) });
        const streamError = async (data: string) => {
          const errorHeaders = new Headers({ "content-type": "application/json" });
          const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
          if (requestId) errorHeaders.set("x-request-id", requestId);
          const diagnostic = await upstreamDiagnostic(new Response(data, { status: 200, headers: errorHeaders }), endpoint, [key, fileKey], privateText);
          diagnostic.status = response.status;
          return new ModelError(diagnostic.category, 502, diagnostic);
        };
        const contentType = response.headers.get("content-type") ?? "";
        if (!/^text\/event-stream(?:\s*;|\s*$)/i.test(contentType) && /^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
          const errReader = response.body?.getReader();
          if (!errReader) throw invalidResponse();
          const errChunks: Uint8Array[] = [];
          let errSize = 0;
          try {
            for (;;) {
              const part = await errReader.read();
              if (signal.aborted) throw signal.reason;
              if (part.done) break;
              errSize += part.value.byteLength;
              if (errSize > 65_536) { void errReader.cancel().catch(() => {}); throw invalidResponse(); }
              errChunks.push(part.value);
            }
          } finally {
            try { errReader.releaseLock(); } catch {}
          }
          const errRaw = Buffer.concat(errChunks).toString("utf8");
          let parsedErr: Record<string, unknown> | undefined;
          try {
            const val = JSON.parse(errRaw) as unknown;
            if (val && typeof val === "object" && !Array.isArray(val)) parsedErr = val as Record<string, unknown>;
          } catch {
            throw invalidResponse();
          }
          if (
            parsedErr &&
            ((parsedErr.error !== null && parsedErr.error !== undefined) ||
              (Array.isArray(parsedErr.errors) && parsedErr.errors.length > 0))
          ) {
            throw await streamError(errRaw);
          }
          throw invalidResponse();
        }
        const secrets = [key, fileKey].filter(Boolean);
        let pending = "";
        const emit = (chunk: string, final = false) => {
          pending += chunk;
          let end = pending.length;
          if (!final) for (const secret of secrets) {
            for (let length = Math.min(secret.length - 1, pending.length); length > 0; length--) {
              if (pending.endsWith(secret.slice(0, length))) { end = Math.min(end, pending.length - length); break; }
            }
          }
          // A complete secret can cross a boundary caused by a different secret's prefix.
          for (const secret of secrets) for (let index = pending.indexOf(secret); index !== -1 && index < end; index = pending.indexOf(secret, index + 1)) {
            if (index + secret.length > end) end = index;
          }
          const safe = secrets.reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), pending.slice(0, end));
          pending = pending.slice(end);
          if (safe) onContent?.(safe);
        };
        const text = await collectModelStream(
          response,
          signal,
          maxResponse,
          invalidResponse,
          incomplete,
          streamError,
          onContent ? (chunk) => emit(chunk) : undefined,
          responseOptions,
        );
        if (onContent) emit("", true);
        return [key, fileKey].filter(Boolean).reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), text);
      }
      const reader = response.body?.getReader();
      if (!reader) throw invalidResponse();
      const chunks: Uint8Array[] = [];
      let size = 0;
      let reachedEnd = false;
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (signal.aborted) throw signal.reason;
          if (done) { reachedEnd = true; break; }
          size += value.byteLength;
          if (size > maxResponse) throw invalidResponse();
          chunks.push(value);
        }
      } finally {
        signal.removeEventListener("abort", cancel);
        if (!reachedEnd) cancel();
        try { reader.releaseLock(); } catch { /* Cancellation can still be settling. */ }
      }
      let data: unknown;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw invalidResponse(); }
      if (
        data && typeof data === "object" && !Array.isArray(data) &&
        !Array.isArray((data as { choices?: unknown }).choices) &&
        ((data as { error?: unknown }).error != null ||
          (Array.isArray((data as { errors?: unknown }).errors) && (data as { errors: unknown[] }).errors.length > 0))
      ) {
        const errorHeaders = new Headers({ "content-type": "application/json" });
        const reqId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
        if (reqId) errorHeaders.set("x-request-id", reqId);
        const diagnostic = await upstreamDiagnostic(new Response(JSON.stringify(data), { status: response.status, headers: errorHeaders }), endpoint, [key, fileKey], privateText);
        diagnostic.status = response.status;
        throw new ModelError(diagnostic.category, 502, diagnostic);
      }
      const choices = (data as { choices?: unknown })?.choices;
      const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
      if (!firstChoice || typeof firstChoice !== "object") throw invalidResponse();
      const rawReason = (firstChoice as { finish_reason?: unknown }).finish_reason;
      const finishReason = typeof rawReason === "string" && rawReason.trim() ? rawReason.trim().slice(0, 64) : undefined;
      const msgObj = (firstChoice as { message?: unknown }).message;
      if (!msgObj || typeof msgObj !== "object" || Array.isArray(msgObj)) throw invalidResponse();
      const rawContent = (msgObj as { content?: unknown }).content;
      const rawToolCalls = (msgObj as { tool_calls?: unknown }).tool_calls;
      if (responseOptions?.allowEmptyContent) {
        if (rawToolCalls != null && (!Array.isArray(rawToolCalls) || rawToolCalls.length > 0)) throw invalidResponse();
        if (rawContent !== undefined && rawContent !== null && typeof rawContent !== "string") throw invalidResponse();
        responseOptions.onFinishReason?.(finishReason);
        const text = typeof rawContent === "string" ? rawContent : "";
        return [key, fileKey].filter(Boolean).reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), text);
      }
      if (typeof rawContent !== "string" || !rawContent.trim()) throw invalidResponse();
      responseOptions?.onFinishReason?.(finishReason);
      return [key, fileKey].filter(Boolean).reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), rawContent);
    } catch (error) {
      if (error instanceof ModelError) {
        if (error.diagnostic.timeoutMs === undefined) error.diagnostic.timeoutMs = timeoutMs;
        throw error;
      }
      const timedOut = timeout.aborted || Boolean(cancellation?.aborted && isTimeoutReason(cancellation.reason));
      if (cancellation?.aborted && !timedOut) {
        throw new ModelError("REQUEST_CANCELLED", 499, {
          source: "stardust",
          category: "REQUEST_CANCELLED",
          code: "REQUEST_CANCELLED",
          timeoutMs,
          cancelSource: extractCancelSource(cancellation.reason) ?? "manual_cancel",
        });
      }
      const diagnostic = networkDiagnostic(error, timedOut, endpoint, [key, fileKey], privateText);
      diagnostic.timeoutMs = timeoutMs;
      if (diagnostic.category === "TIMEOUT") diagnostic.cancelSource = "timeout";
      throw new ModelError(diagnostic.category, diagnostic.category === "TIMEOUT" ? 504 : 502, diagnostic);
    } finally {
      timeout.cleanup();
    }
  }
  async testConnection(cancellation?: AbortSignal): Promise<void> {
    try { await this.chat("Hello", cancellation); this.logs.write("INFO", "model", "模型连接测试成功。"); }
    catch (error) { this.logs.write("WARN", "model", "模型连接测试失败。"); throw error; }
  }
}

export const modelService = new ModelService();
