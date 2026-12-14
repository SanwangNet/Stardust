import { Worker } from "node:worker_threads";
import type { ChannelMessage, ChannelDeliveryResult } from "./channel.js";
import type { ConversationService, ConversationMessage, WebSubmitExecute, WebSubmitOptions } from "./conversation.js";
import type { ConversationContextMessage } from "./conversation-context.js";
import { sharedContextRecord, type RecentMessage } from "./context-assembler.js";
import { contextAlias, personRef, redactContextText } from "./context-common.js";
import { ContextCapacityError, type ContextSelection } from "./context-observability.js";
import {
  assembleAgentMemory,
  assembleLibraryContext,
  LibraryCapacityError,
  serializeLifecycleEnvironment,
  type TriggerEnvironment,
} from "./context-library-assembler.js";
import { LibraryDiagnostics, librarySelection } from "./context-library-observability.js";
import type { AuthorizedLibraryEntry } from "./context-library-access.js";
import { builtInWebContextFlow, runWebContextFlow } from "./web-context-flow.js";
import type { HistoryEvidence, HistoryResult } from "./history-search.js";
import type { ExecutableFlow } from "./executable-flow.js";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { qqKeys } from "./history-provenance.js";
import { historyContext, type ScopedHistorySearch } from "./scoped-history-search.js";
import { EMPTY_MEMORY_XML, resolvePersonSummary, type MemoryLoadStatus } from "./memory-store.js";
import { memoryRecentMessages, type MemoryQueryInput } from "./memory-retrieval.js";

/** A handle is created by Core from an admitted event, and exposes no source selector. */
export interface StarcoreContextHandle {
  observe(signal?: AbortSignal): Promise<void>;
  prepare(signal?: AbortSignal): Promise<ContextSnapshot>;
  saveReply(reply: string, status: "pending" | "complete" | "failed" | "unknown"): Promise<void>;
  search(input: unknown, signal?: AbortSignal): Promise<unknown>;
}
export type ContextBudget = { maxMessages: number; maxBytes: number };
export type ContextSnapshot = {
  messages: ConversationContextMessage[];
  persisted: boolean;
  boundary?: number;
  recentSequences?: number[];
  selectedEntryIds?: string[];
  selectedMemoryIds?: string[];
  memoryStatus?: MemoryLoadStatus;
  budget?: ContextBudget;
  selection?: ContextSelection;
};
export type LifecycleCognitionInput = {
  starcoreId: string;
  starcoreName: string;
  definitionName: string;
  definitionDescription: string;
  lifecyclePrompt: string;
  taskName: string;
  trigger: "scheduled" | "manual" | "recovery";
  scheduledAt: string;
  executedAt: string;
  taskData: Record<string, unknown>;
  starcorePromptBlock?: string;
  personId?: string | null;
  conversationId?: string | null;
  prepareSkills?: (
    context: ConversationContextMessage[],
    budgetBytes: number,
  ) => Promise<{ message?: ConversationContextMessage; loaded: string[]; assertAvailable: () => void }>;
  signal?: AbortSignal;
};
export type LifecycleCognitionSnapshot = ContextSnapshot & {
  loadedSkills: string[];
  assertSkills: () => void;
};
export interface WebContextHandle {
  shortTerm(current: string): ConversationContextMessage[];
  prepare(
    current: string,
    options?: { signal?: AbortSignal; flowDefinition?: ExecutableFlow; excludeMessageId?: string; starcorePromptBlock?: string },
  ): (ContextSnapshot & { selectedEntryIds: string[] }) | Promise<ContextSnapshot & { selectedEntryIds: string[] }>;
  search(input: unknown, onResult?: (evidence: HistoryEvidence) => void): HistoryResult[];
  submit(
    requestId: string,
    current: string,
    retry?: boolean,
    execute?: WebSubmitExecute,
    options?: WebSubmitOptions,
  ): Promise<ConversationMessage[]>;
}

function groupNames(lifecycle: { groupName(id: string): string | undefined }) {
  const cache = new Map<string, string | undefined>();
  return (id: string | undefined, type: string | null | undefined) => {
    if (!id || type !== "group") return undefined;
    if (!cache.has(id)) cache.set(id, lifecycle.groupName(id));
    return cache.get(id);
  };
}

function withGroupName<T extends { conversationId?: string; conversationType?: string | null }>(
  item: T,
  nameFor: ReturnType<typeof groupNames>,
): T {
  const groupname = nameFor(item.conversationId, item.conversationType);
  return groupname ? { ...item, groupname } : item;
}

type ChannelInstructions = { system: string };

export function withChannelInstructions(messages: ConversationContextMessage[], instructions: ChannelInstructions) {
  return [
    { role: "system" as const, content: [instructions.system, ...messages.filter(item => item.role === "system").map(item => item.content)].join("\n") },
    ...messages.filter(item => item.role !== "system"),
  ];
}

export class ContextService {
  readonly libraryDiagnostics = new LibraryDiagnostics();
  private readonly workers = new Set<Worker>();
  private closed = false;
  private readonly webHandles = new WeakMap<WebContextHandle, string>();

  constructor(
    private readonly store: ConversationService,
    private history?: ScopedHistorySearch,
  ) {}

  setHistorySearch(history: ScopedHistorySearch): void {
    if (this.closed) throw new Error("CONTEXT_UNAVAILABLE");
    this.history = history;
  }

  private withMemory(
    base: ReturnType<typeof assembleLibraryContext>,
    query: MemoryQueryInput,
    budgetBytes: number,
    signal?: AbortSignal,
  ) {
    return assembleAgentMemory(this.store["db"], base, query, budgetBytes, {
      index: this.store.memoryIndex, sanitize: text => this.store.sanitizeEmbeddingText(text), signal,
      privateTexts: this.store.memoryPrivateTexts(),
    });
  }

  /** Assembles unified global context for any non-QQ Starcore channel event. */
  async prepareForChannel(message: ChannelMessage, instructions?: ChannelInstructions, signal?: AbortSignal): Promise<ContextSnapshot> {
    if (this.closed) throw new Error("CONTEXT_UNAVAILABLE");
    const library = this.store.library;
    const access = library.access;
    const nameFor = groupNames(access);
    const budgetBytes = library.assemblyBudgetBytes();
    const convKey = `${message.channelId}:${message.conversationType}:${message.conversationId}`;
    const secrets = [message.identityAccountId, message.conversationId, message.senderId];
    const allSources = access.sources();
    const rawRecords = allSources.flatMap(source => access.records(source.id)).sort((a, b) => a.sequence - b.sequence);
    const recent = rawRecords.map(record => ({
      ...withGroupName(sharedContextRecord(record), nameFor),
      content: redactContextText(record.safeContent ?? record.content, secrets),
    }));
    const entries = allSources
      .flatMap(source => access.agentEntries(source.id))
      .map(entry => withGroupName(entry, nameFor))
      .sort((a, b) => a.firstSequence - b.firstSequence);
    const selection = librarySelection(
      access,
      convKey,
      rawRecords.map(({ id, channelId, conversationId }) => ({ id, channelId, conversationId })),
      entries,
    );
    const currentSender = message.senderId ? contextAlias(convKey, message.senderId) : undefined;
    const currentName =
      typeof message.senderName === "string" &&
      message.senderName.trim() &&
      Buffer.byteLength(message.senderName, "utf8") <= 512 &&
      !/[\u0000-\u001f\u007f]/.test(message.senderName)
        ? redactContextText(message.senderName.trim(), secrets)
        : undefined;
    const triggerEnvironment: TriggerEnvironment = {
      channelId: message.channelId,
      conversationId: convKey,
      conversationType: message.conversationType,
      ...(currentSender ? { sender: currentSender } : {}),
      ...(currentName ? { senderName: currentName } : {}),
    };
    try {
      const base = assembleLibraryContext(
        recent,
        entries,
        message.content,
        budgetBytes,
        undefined,
        selection,
        currentSender,
        currentName,
        triggerEnvironment,
      );
      if (instructions) base.messages = withChannelInstructions(base.messages, instructions);
      const assembled = await this.withMemory(base, { current: redactContextText(message.content, secrets) }, budgetBytes, signal);
      return {
        ...assembled,
        persisted: false,
        budget: { maxMessages: library.settings().capacity, maxBytes: budgetBytes },
      };
    } catch (error) {
      if (error instanceof LibraryCapacityError) {
        this.libraryDiagnostics.observe(access, convKey, message.channelId, selection, budgetBytes)(error.bytes, error.message);
      }
      throw error;
    }
  }

  /**
   * Read-only cognition assembly for Lifecycle executions.
   * Reads active short-term context, non-paused long-term episodes and retrieved Memory
   * without writing messages, advancing cursors, or waking Context/Memory background workers.
   */
  async prepareForLifecycle(input: LifecycleCognitionInput): Promise<LifecycleCognitionSnapshot> {
    if (this.closed) throw new Error("CONTEXT_UNAVAILABLE");
    const library = this.store.library;
    const access = library.access;
    const nameFor = groupNames(access);
    const budgetBytes = library.assemblyBudgetBytes();
    const allSources = access.sources();
    const rawRecords = allSources.flatMap(source => access.records(source.id)).sort((a, b) => a.sequence - b.sequence);
    const recent = rawRecords.map(record => ({
      ...withGroupName(sharedContextRecord(record), nameFor),
      content: record.safeContent ?? record.content,
    }));
    const entries = allSources
      .flatMap(source => access.agentEntries(source.id))
      .map(entry => withGroupName(entry, nameFor))
      .sort((a, b) => a.firstSequence - b.firstSequence);
    const selectionKey = input.conversationId ?? `lifecycle:${input.starcoreId}`;
    const selection = librarySelection(
      access,
      selectionKey,
      rawRecords.map(({ id, channelId, conversationId }) => ({ id, channelId, conversationId })),
      entries,
    );

    let verifiedPersonId: string | undefined;
    let verifiedPersonRef: string | undefined;
    let personNote: string | undefined;
    if (typeof input.personId === "string" && input.personId.trim()) {
      const person = resolvePersonSummary(this.store["db"], input.personId.trim());
      if (person && person.status !== "merged") {
        verifiedPersonId = person.personId;
        verifiedPersonRef = personRef(person.personId);
        personNote = `本次生命周期任务已验证关联人物：${JSON.stringify(person.displayName)}（person=${verifiedPersonRef}，仅作任务背景参考，并非该人物正在实时发言）。`;
      }
    }

    const taskDataJson = JSON.stringify(input.taskData ?? {});
    const lifecycleCarrier = serializeLifecycleEnvironment({
      name: input.taskName,
      owner: input.starcoreName,
      trigger: input.trigger,
      scheduledAt: input.scheduledAt,
      executedAt: input.executedAt,
      ...(verifiedPersonRef ? { personRef: verifiedPersonRef } : {}),
      taskDataJson,
    });

    const systemInstructions = [
      this.store.agent.instructions("lifecycle", input.starcorePromptBlock),
      `\n生命周期专用指令（所属星核：${input.starcoreName} · 生命周期定义：${input.definitionName}）：\n${input.lifecyclePrompt}`,
      personNote,
    ]
      .filter(Boolean)
      .join("\n");

    const base = assembleLibraryContext(
      recent,
      entries,
      lifecycleCarrier,
      budgetBytes,
      systemInstructions,
      selection,
      undefined,
      undefined,
      undefined,
      EMPTY_MEMORY_XML,
    );

    const safeDataPreview = taskDataJson.length <= 800 ? taskDataJson : taskDataJson.slice(0, 800);
    const memoryQueryText = [
      input.taskName,
      input.definitionName,
      input.definitionDescription,
      safeDataPreview !== "{}" ? safeDataPreview : "",
    ]
      .filter(Boolean)
      .join("\n");

    const assembled = await this.withMemory(
      base,
      { current: memoryQueryText, ...(verifiedPersonId ? { personId: verifiedPersonId } : {}) },
      budgetBytes,
      input.signal,
    );

    let messages = assembled.messages;
    let loadedSkills: string[] = [];
    let assertSkills = () => {};
    if (input.prepareSkills) {
      const preparedSkills = await input.prepareSkills(messages, budgetBytes);
      loadedSkills = preparedSkills.loaded;
      assertSkills = preparedSkills.assertAvailable;
      if (preparedSkills.message) {
        messages = [...messages.slice(0, -1), preparedSkills.message, ...messages.slice(-1)];
        const totalBytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
        if (totalBytes > budgetBytes) {
          throw new LibraryCapacityError(totalBytes, assembled.selection, budgetBytes);
        }
      }
      assertSkills();
    }

    return {
      ...assembled,
      messages,
      loadedSkills,
      assertSkills,
      persisted: false,
      budget: { maxMessages: library.settings().capacity, maxBytes: budgetBytes },
    };
  }

  /** The trusted caller binds channel/account/conversation once, before any model input. */
  forQQ(input: ChannelMessage, instructions?: ChannelInstructions): StarcoreContextHandle {
    const message = Object.freeze({ ...input });
    qqKeys(message);
    let snapshot: ContextSnapshot | undefined;
    return Object.freeze({
      observe: (signal?: AbortSignal) => this.execute(message, "observe", undefined, undefined, signal).then(() => {}),
      prepare: async (signal?: AbortSignal) => {
        try {
          const { memoryQuery, ...base } = await this.execute(message, "prepare", undefined, undefined, signal) as
            ReturnType<ConversationService["prepareQQContext"]>;
          if (instructions) base.messages = withChannelInstructions(base.messages, instructions);
          snapshot = { ...base, ...await this.withMemory(base, memoryQuery, base.budget.maxBytes, signal) };
          return snapshot;
        } catch (error) {
          if ((error instanceof ContextCapacityError || error instanceof LibraryCapacityError) && error.selection && this.store.library) {
            this.libraryDiagnostics.observe(
              this.store.library.access,
              qqKeys(message).conversationId,
              "qq-bot",
              error.selection,
              error.budgetBytes,
            )(error.bytes, error.message);
          }
          throw error;
        }
      },
      saveReply: (reply: string, status: "pending" | "complete" | "failed" | "unknown") =>
        this.execute(message, "reply", reply, status).then(() => {}),
      search: (input: unknown, signal?: AbortSignal) => {
        if (!this.history || !snapshot?.boundary) return Promise.reject(new Error("HISTORY_SOURCE_UNAVAILABLE"));
        return this.history.search(
          this.store.databasePath,
          { ...historyContext(message), beforeSequence: snapshot.boundary, recentSequences: snapshot.recentSequences },
          input,
          signal,
        );
      },
    });
  }

  /** Web uses the same Core service and reads unified global context across all channels and scopes. */
  ownsWebHandle(handle: WebContextHandle, conversationId: string): boolean {
    return this.webHandles.get(handle) === conversationId && !this.closed;
  }

  forWeb(conversationId: string): WebContextHandle {
    const id = this.store.getWeb(conversationId).id;
    const check = () => {
      if (this.closed) throw new Error("CONTEXT_UNAVAILABLE");
      const source = this.store.getWeb(id);
      if (new ContextAccessPolicy().evaluateWebHistory(source) !== "allow") throw new Error("HISTORY_ACCESS_DENIED");
    };
    const handle: WebContextHandle = Object.freeze({
      shortTerm: (current: string) => {
        check();
        const settings = this.store.webContextSettings();
        return assembleLibraryContext(this.store.library.records(id).map(sharedContextRecord), [], current, settings.budgetBytes).messages;
      },
      prepare: (current: string, options: { signal?: AbortSignal; flowDefinition?: ExecutableFlow; excludeMessageId?: string; starcorePromptBlock?: string } = {}) => {
        check();
        const config = this.store.webContextSettings();
        const graphEnabled = config.flowEnabled ?? process.env.STARDUST_WEB_CONTEXT_FLOW === "1";
        const useHistoryTool = config.historyToolSupported;
        const library = this.store.library;
        const access = library.access,
          nameFor = groupNames(access);
        let version: string | undefined;
        const checkVersion = () => {
          const currentVersion = access.globalVersion();
          if (version !== undefined && version !== currentVersion) throw new Error("CONTEXT_CHANGED");
          version = currentVersion;
        };
        const readRecent = (): RecentMessage[] | Promise<RecentMessage[]> => {
          check();
          checkVersion();
          const local = this.store.readRecentContext(id, options.excludeMessageId);
          const other = access
            .sources()
            .filter(source => source.id !== id)
            .flatMap(source => access.records(source.id))
            .filter(record => record.id !== options.excludeMessageId)
            .map(record => withGroupName(sharedContextRecord(record), nameFor));
          const combine = (rows: RecentMessage[]) => [...other, ...rows].sort((a, b) => a.sequence - b.sequence);
          return local instanceof Promise ? local.then(combine) : combine(local);
        };
        const readGlobal = () => {
          check();
          checkVersion();
          return access
            .sources()
            .flatMap(source => access.agentEntries(source.id))
            .map(entry => withGroupName(entry, nameFor))
            .sort((a, b) => a.firstSequence - b.firstSequence);
        };
        const instructions = this.store.agent.instructions("web", options.starcorePromptBlock),
          budgetBytes = config.budgetBytes;
        const triggerEnvironment: TriggerEnvironment = {
          channelId: "web",
          conversationId: id,
          conversationType: "web",
        };
        const assemble = (recent: RecentMessage[], entries: AuthorizedLibraryEntry[]) => {
          if (version !== undefined) checkVersion();
          const selection = librarySelection(
            access,
            id,
            recent.flatMap(record =>
              record.id ? [{ id: record.id, channelId: record.channelId ?? "web", conversationId: record.conversationId ?? id }] : [],
            ),
            entries,
          );
          try {
            const base = assembleLibraryContext(
              recent,
              entries,
              current,
              budgetBytes,
              instructions,
              selection,
              undefined,
              undefined,
              triggerEnvironment,
            );
            return this.withMemory(base, { current, recent: memoryRecentMessages(recent, id) }, budgetBytes, options.signal);
          } catch (error) {
            if (error instanceof LibraryCapacityError) {
              this.libraryDiagnostics.observe(access, id, "web", selection, budgetBytes)(error.bytes, error.message);
            }
            throw error;
          }
        };
        const snapshot = <T extends { selection?: ContextSelection }>(result: T | Promise<T>) => {
          const finish = (value: T) => ({
            ...value,
            persisted: false,
            budget: { maxMessages: library.capacityForConversation(id), maxBytes: budgetBytes },
          });
          return result instanceof Promise ? result.then(finish) : finish(result);
        };
        if (graphEnabled) {
          return runWebContextFlow(
            options.flowDefinition ?? config.flowDefinition ?? builtInWebContextFlow(),
            { recent: readRecent, global: readGlobal },
            {
              conversationId: id,
              current,
              instructions: instructions ?? "",
              budgetBytes,
              recentLimit: config.recentMessageLimit,
              useHistoryTool,
              assembleLibrary: assemble,
              signal: options.signal,
            },
          ).then(snapshot);
        }
        const recent = readRecent();
        return recent instanceof Promise ? recent.then(rows => snapshot(assemble(rows, readGlobal()))) : snapshot(assemble(recent, readGlobal()));
      },
      search: (input: unknown, onResult?: (evidence: HistoryEvidence) => void) => {
        check();
        return this.store.searchHistory(input, onResult);
      },
      submit: (requestId: string, current: string, retry = false, execute?: WebSubmitExecute, options?: WebSubmitOptions) => {
        check();
        return this.store.submit(id, requestId, current, retry, execute, { ...options, contextHandle: handle });
      },
    });
    this.webHandles.set(handle, id);
    return handle;
  }

  private async execute(
    message: ChannelMessage,
    operation: "prepare" | "reply" | "observe",
    reply?: string,
    status?: "pending" | "complete" | "failed" | "unknown",
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || signal?.aborted) throw new Error("CONTEXT_UNAVAILABLE");
    if (this.store.databasePath === ":memory:") {
      return operation === "prepare" ? this.store.prepareQQContext(message, true) : this.store.recordQQ(message, reply, status);
    }
    if (this.workers.size >= 8) throw new Error("CONTEXT_UNAVAILABLE");
    const budgetBytes = this.store.library?.assemblyBudgetBytes();
    return new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(new URL("./context-worker.js", import.meta.url), {
          workerData: {
            path: this.store.databasePath,
            message,
            operation,
            reply,
            status,
            capacity: this.store.library?.capacityForConversation(qqKeys(message).conversationId),
            budgetBytes,
          },
        });
      } catch {
        reject(new Error("CONTEXT_UNAVAILABLE"));
        return;
      }
      this.workers.add(worker);
      let done = false;
      const finish = (
        ok: boolean,
        value?: unknown,
        error?: { bytes: number; budgetBytes?: number; selection?: ContextSelection },
      ) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.workers.delete(worker);
        void worker.terminate().catch(() => {});
        this.store.wakeContext();
        ok
          ? resolve(value)
          : reject(
              error ? new ContextCapacityError(error.bytes, error.selection, error.budgetBytes ?? budgetBytes) : new Error("CONTEXT_UNAVAILABLE"),
            );
      };
      const abort = () => finish(false),
        timer = setTimeout(() => finish(false), 2000);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      worker.once(
        "message",
        (result: { ok: boolean; value?: unknown; error?: { bytes: number; budgetBytes?: number; selection?: ContextSelection } }) =>
          finish(result.ok, result.value, result.error),
      );
      worker.once("error", () => finish(false));
      worker.once("exit", () => finish(false));
    });
  }

  shutdown() {
    this.closed = true;
    for (const worker of this.workers) void worker.terminate().catch(() => {});
    this.workers.clear();
  }
}

export function deliveryStatus(result: ChannelDeliveryResult): "complete" | "failed" | "unknown" {
  return result.status === "delivered" ? "complete" : result.status === "unknown_outcome" ? "unknown" : "failed";
}
