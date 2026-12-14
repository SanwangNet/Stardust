import { setTimeout as delay } from "node:timers/promises";
import type { ConversationContextMessage } from "./conversation-context.js";
import { ModelError, type ModelService, type ModelTurnMessage, type ToolCall } from "./model.js";
import { formatContextBudgetExceededMessage, type ContextModelObserver } from "./context-observability.js";

/** Source is server-supplied provenance. It does not grant capabilities. */
export type ChatAgentSource = { kind?: "chat"; starcoreId: string; channelId: string; conversationId: string };
export type LifecycleAgentSource = {
  kind: "lifecycle";
  starcoreId: string;
  definitionId: string;
  taskId: string;
  runId: string;
  conversationId?: string;
  personId?: string;
};
export type AgentSource = ChatAgentSource | LifecycleAgentSource;
export type AgentRequest = {
  source: AgentSource;
  current: string;
  messages: ConversationContextMessage[];
  signal?: AbortSignal;
  modelContext?: { eventId?: string };
  modelObserver?: ContextModelObserver;
  maxBytes?: number;
};
export type AgentResult = { source: AgentSource; content: string };
type AgentModel = Partial<Pick<ModelService, "chatContext" | "chatWithTools">>;
type ToolDefinitions = Parameters<NonNullable<AgentModel["chatWithTools"]>>[1];

/** A trusted server adapter binds the request to the existing Core run and its policy. */
export type AgentRunHandle = {
  get(): { status: string; reply?: string; error?: string };
  cancel(): void;
  close(): void;
  isClosed(): boolean;
};
export type AgentRunFactory = (request: AgentRequest) => AgentRunHandle | Promise<AgentRunHandle>;

export const DEFAULT_MAX_TOOL_CALLS = 4;
export const MAX_TOOL_CALLS_CEILING = 32;

export type AgentStepState = {
  source: AgentSource;
  messages: ModelTurnMessage[];
  queue: ToolCall[];
  limits: { toolCalls: number; maxToolCalls?: number };
  signal: AbortSignal;
  isWorking(): boolean;
  modelObserver?: ContextModelObserver;
  maxBytes?: number;
};
export type AgentCoreTools = {
  /** Core appends a tool result before returning true, or returns false to pause the run. */
  process(call: ToolCall): Promise<boolean>;
  definitions(): ToolDefinitions;
};
export type AgentStepResult = { status: "done"; content: string } | { status: "paused" | "cancelled" } | { status: "error"; error: string };

/** Coordinates model turns. Tool admission, authorization and execution remain with Core. */
export class AgentOrchestrator {
  constructor(private readonly model: AgentModel) {}

  async execute(request: AgentRequest, execution: AgentRunFactory | { mode: "model-only" }): Promise<AgentResult> {
    const source = { ...request.source };
    if (request.signal?.aborted) throw new ModelError("REQUEST_CANCELLED", 499);
    const limitBytes = Math.max(96_000, request.maxBytes ?? 96_000);
    const bytes = Buffer.byteLength(JSON.stringify(request.messages), "utf8");
    if (bytes > limitBytes) {
      request.modelObserver?.(bytes, "CONTEXT_TOO_LARGE");
      throw new ModelError("CONTEXT_TOO_LARGE", 400, {
        source: "stardust",
        category: "CONTEXT_TOO_LARGE",
        code: "CONTEXT_TOO_LARGE",
        message: formatContextBudgetExceededMessage(bytes, limitBytes),
      });
    }
    if (typeof execution !== "function" || typeof this.model.chatWithTools !== "function") {
      if (!this.model.chatContext) throw new ModelError("NOT_CONFIGURED", 400);
      request.modelObserver?.(bytes);
      let content: string;
      try {
        content = await this.model.chatContext(request.messages, request.signal, request.modelContext);
      } catch (error) {
        if (error instanceof ModelError && error.code === "CONTEXT_TOO_LARGE") request.modelObserver?.(bytes, error.code);
        throw error;
      }
      if (request.signal?.aborted) throw new ModelError("REQUEST_CANCELLED", 499);
      return { source, content };
    }

    const handle = await execution({ ...request, source });
    const cancel = () => handle.cancel();
    request.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (request.signal?.aborted) cancel();
      while (!handle.isClosed()) {
        if (request.signal?.aborted) throw new ModelError("REQUEST_CANCELLED", 499);
        const run = handle.get();
        if (run.status === "done") return { source, content: run.reply ?? "" };
        if (run.status === "error") throw new ModelError(run.error ?? "TOOL_RUN_FAILED", 502);
        await delay(200);
      }
      throw new ModelError("REQUEST_CANCELLED", 499);
    } finally {
      request.signal?.removeEventListener("abort", cancel);
      handle.close();
    }
  }

  /** Resume the same model/tool loop after a Core approval or result. */
  async advance(state: AgentStepState, core: AgentCoreTools): Promise<AgentStepResult> {
    if (!this.model.chatWithTools) throw new ModelError("NOT_CONFIGURED", 400);
    const limitBytes = Math.max(96_000, state.maxBytes ?? 96_000);
    const rawMaxCalls = state.limits.maxToolCalls;
    const maxToolCalls =
      typeof rawMaxCalls === "number" && Number.isInteger(rawMaxCalls) && rawMaxCalls >= 1
        ? Math.min(MAX_TOOL_CALLS_CEILING, rawMaxCalls)
        : DEFAULT_MAX_TOOL_CALLS;
    while (state.isWorking() && !state.signal.aborted) {
      while (state.queue.length) {
        if (++state.limits.toolCalls > maxToolCalls) return { status: "error", error: "TOOL_CALL_LIMIT" };
        if (!(await core.process(state.queue.shift()!))) return { status: "paused" };
        if (state.signal.aborted) return { status: "cancelled" };
      }
      const tools = core.definitions();
      const bytes = Buffer.byteLength(JSON.stringify(state.messages), "utf8");
      if (bytes > limitBytes) {
        state.modelObserver?.(bytes, "CONTEXT_TOO_LARGE");
        return { status: "error", error: "CONTEXT_TOO_LARGE" };
      }
      state.modelObserver?.(bytes);
      let response: Awaited<ReturnType<NonNullable<AgentModel["chatWithTools"]>>>;
      try {
        response = await this.model.chatWithTools(state.messages, tools, state.signal);
      } catch (error) {
        if (error instanceof ModelError && error.code === "CONTEXT_TOO_LARGE") state.modelObserver?.(bytes, error.code);
        throw error;
      }
      if (state.signal.aborted) return { status: "cancelled" };
      if (!response.toolCalls.length) return { status: "done", content: response.content };
      state.messages.push({
        role: "assistant",
        content: response.content || null,
        tool_calls: response.toolCalls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
      });
      state.queue.push(...response.toolCalls);
    }
    return { status: state.signal.aborted ? "cancelled" : "paused" };
  }
}
