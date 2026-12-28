import { migrateHistoryProvenance, recordQQ, qqKeys } from "./history-provenance.js";
import { ContextService, type WebContextHandle } from "./context-service.js";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { resolveIdentity } from "./identity-resolver.js";
import type { ChannelMessage } from "./channel.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectConfigRoot } from "./env.js";
import { buildConversationContext, type ConversationContextMessage } from "./conversation-context.js";
import { ModelError, type BackgroundModelCallContext } from "./model.js";
import { GlobalContextService, migrateGlobalContext, migrateGlobalContextOutcome, migrateGlobalContextEvidence, migrateMemoryScopes, migrateMemoryIdentity, WEB_CONTEXT_OWNER } from "./global-context.js";
import { searchHistory, type HistoryEvidence } from "./history-search.js";
import type { HistoryToolModel, ModelActivity } from "./history-agent.js";
import { logger } from "./logger.js";
import { AgentCore, migrateAgentCore, WEB_CHANNEL_ID, WEB_SCOPE_ID, WEB_STARCORE_ID } from "./agent-core.js";
import { migratePeople, migratePeopleManagement, migratePeopleMerge, PeopleRepository } from "./people.js";
import { installPeopleDirectory } from "./people-portraits.js";
import { finishLegacyDirectory, readLegacyDirectory } from "./people-directory-upgrade.js";
import type { DirectoryProvider } from "./people-directory.js";
import type { ExecutableFlow } from "./executable-flow.js";
import { admitContextRecords } from "./context-lifecycle.js";
import { CONTEXT_LIBRARY_SCHEMA, migrateContextLibrary } from "./context-library-migration.js";
import { ContextLibraryCoordinator } from "./context-library-coordinator.js";
import { MemoryCoordinator, type MemoryModelCaller } from "./memory-coordinator.js";
import { MemoryIndex, type MemoryEmbeddingModel } from "./memory-index.js";
import { resolvePersonSummary, type MemoryLoadStatus } from "./memory-store.js";
import { retrieveAgentMemory } from "./memory-retrieval.js";
import { prepareLibraryQQContext } from "./context-library-prepare.js";
import { sharedContextRecord } from "./context-assembler.js";
import { bindBuiltInLibraryConversation } from "./context-library-bindings.js";
import type { ContextModelObserver, ContextSelection } from "./context-observability.js";

export type Conversation = { id: string; title: string; source: string; starcoreId: string; channelId: string; scopeId: string; createdAt: string; updatedAt: string };
export type ConversationMessage = { id: string; conversationId: string; role: "user" | "assistant"; content: string; createdAt: string; status: "pending" | "complete" | "failed" | "unknown"; requestId: string; sequence: number };
export interface ConversationModel extends MemoryEmbeddingModel {
  chatContext(messages: ConversationContextMessage[], signal?: AbortSignal): Promise<string>;
  synthesizeGlobalContext?(system: string, input: string, signal?: AbortSignal): Promise<string>;
  compressContext?(modelId: string, system: string, input: string, signal: AbortSignal, context?: BackgroundModelCallContext): Promise<string>;
  reflectMemory?: MemoryModelCaller;
  contextCompressionAvailable?(): boolean;
  chatWithTools?: HistoryToolModel["chatWithTools"];
}
export type ConversationOptions = {
  contextFlow?: { enabled: boolean; definition?: ExecutableFlow };
  memoryClock?: () => number;
  contextClock?: () => number;
};
export type WebSubmitExecute = (context: ConversationContextMessage[], activity: (activity: Omit<ModelActivity, "requestId">) => void, evidence: (item: HistoryEvidence) => void, modelObserver?:ContextModelObserver) => Promise<string>;
export type WebSubmitOptions = { signal?: AbortSignal; flowDefinition?: ExecutableFlow; starcorePromptBlock?: string; prepareSkills?: (context: ConversationContextMessage[], budgetBytes: number) => Promise<{ message?: ConversationContextMessage; assertAvailable: () => void }>; contextHandle?: WebContextHandle };

/** Single-server conversation store. Request IDs are unique within a conversation. */
export class ConversationService {
  async upgradeDirectory(provider: string, account: string, runtime: DirectoryProvider, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const data = readLegacyDirectory(this.db, provider, account);
    if (!data.portraits.length && !data.spaces.length) return;
    await runtime.importLegacy!(data);
    signal.throwIfAborted();
    finishLegacyDirectory(this.db, provider, account);
  }
  private readonly db: DatabaseSync;
  private contextDb?: DatabaseSync;
  private readonly running = new Set<string>();
  private readonly activities = new Map<string, ModelActivity>();
  readonly globalContext: GlobalContextService;
  readonly library: ContextLibraryCoordinator;
  readonly memory: MemoryCoordinator;
  readonly memoryIndex: MemoryIndex;
  readonly agent: AgentCore;
  readonly people: PeopleRepository;
  readonly context: ContextService;
  readonly databasePath: string;

  /** Read-only runtime configuration for the flow overview; no request data is exposed. */
  contextFlowConfiguration(): { enabled?: boolean; definition?: ExecutableFlow; historyToolSupported: boolean } {
    return { enabled: this.options.contextFlow?.enabled, definition: this.options.contextFlow?.definition && structuredClone(this.options.contextFlow.definition), historyToolSupported: typeof this.model.chatWithTools === "function" };
  }
  webContextSettings() {
    const effectiveBudget = this.library ? this.library.assemblyBudgetBytes(this.budgetBytes) : this.budgetBytes;
    return { flowEnabled:this.options.contextFlow?.enabled, flowDefinition:this.options.contextFlow?.definition, historyToolSupported:typeof this.model.chatWithTools === "function", budgetBytes:effectiveBudget, recentMessageLimit:this.recentMessageLimit };
  }

  constructor(private readonly model: ConversationModel, path = join(projectConfigRoot, "data", "conversations.sqlite"), private readonly budgetBytes = 48_000, private readonly recentMessageLimit = 50, private readonly options: ConversationOptions = {}) {
    this.databasePath = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > CONTEXT_LIBRARY_SCHEMA) throw new Error("UNSUPPORTED_SCHEMA");
    if (version === 0) this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','complete','failed','unknown')), request_id TEXT NOT NULL, UNIQUE(conversation_id, request_id, role));
      CREATE INDEX messages_conversation_sequence ON messages(conversation_id, sequence);
      PRAGMA user_version = 1; COMMIT;`);
    if (version < 2) migrateGlobalContext(this.db);
    if (version < 3) migrateGlobalContextOutcome(this.db);
    if (version < 4) migrateGlobalContextEvidence(this.db);
    if (version < 5) migrateAgentCore(this.db);
    if (version < 6) migratePeople(this.db);
    if (version < 7) migratePeopleManagement(this.db);
    if (version < 8) migratePeopleMerge(this.db);
    if (version < 9) migrateHistoryProvenance(this.db);
    if (version < 10) migrateMemoryScopes(this.db);
    if (version < 11) migrateMemoryIdentity(this.db);
    {
      migrateContextLibrary(this.db);
      installPeopleDirectory(this.db);
      if (path !== ":memory:") {
        this.contextDb = new DatabaseSync(path);
        this.contextDb.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=250");
      }
      this.library = new ContextLibraryCoordinator(
        this.contextDb ?? this.db,
        model.compressContext?.bind(model),
        model.contextCompressionAvailable?.bind(model),
        options.contextClock ?? options.memoryClock,
      );
      this.memory = new MemoryCoordinator(
        this.contextDb ?? this.db,
        (model.reflectMemory ?? model.compressContext)?.bind(model),
        model.contextCompressionAvailable?.bind(model),
        options.memoryClock,
      );
      this.memoryIndex = new MemoryIndex(this.contextDb ?? this.db, model, () => this.memory.settings().semanticEnabled);
    }
    this.db.prepare("UPDATE messages SET status = 'unknown' WHERE status = 'pending' AND conversation_id IN (SELECT id FROM conversations WHERE channel_id != 'qq-bot')").run();
    this.globalContext = new GlobalContextService(this.db);
    this.agent = new AgentCore(this.db);
    this.people = new PeopleRepository(this.db);
    this.context = new ContextService(this);
    } catch (error) { try { this.contextDb?.close(); this.db.close(); } catch {} throw error; }
  }

  create(title = "新对话", source = "web"): Conversation {
    if (typeof title !== "string" || !title.trim() || title.length > 120 || !/^[a-z][a-z0-9_-]{0,31}$/.test(source)) throw new Error("INVALID_INPUT");
    const id = randomUUID(), now = new Date().toISOString();
    if(this.library && source==="web") this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO conversations (id,title,source,created_at,updated_at,starcore_id,channel_id,scope_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, title.trim(), source, now, now, source === "web" ? WEB_STARCORE_ID : source, source, source === "web" ? WEB_SCOPE_ID : `unbound:${source}`);
      if(this.library && source==="web") {bindBuiltInLibraryConversation(this.db,id);this.db.exec("COMMIT");}
    } catch(error) {if(this.library && source==="web")try {this.db.exec("ROLLBACK");} catch {} throw error;}
    return this.get(id);
  }
  list(): Conversation[] {
    return this.db.prepare("SELECT id, title, source, starcore_id AS starcoreId, channel_id AS channelId, scope_id AS scopeId, created_at AS createdAt, updated_at AS updatedAt FROM conversations ORDER BY updated_at DESC, id DESC").all() as unknown as Conversation[];
  }
  get(id: string): Conversation {
    const row = this.db.prepare("SELECT id, title, source, starcore_id AS starcoreId, channel_id AS channelId, scope_id AS scopeId, created_at AS createdAt, updated_at AS updatedAt FROM conversations WHERE id = ?").get(id);
    if (!row) throw new Error("NOT_FOUND");
    return row as unknown as Conversation;
  }
  messages(id: string, after = 0, limit = -1): ConversationMessage[] {
    this.get(id);
    return this.db.prepare("SELECT sequence, id, conversation_id AS conversationId, role, content, created_at AS createdAt, status, request_id AS requestId FROM messages WHERE conversation_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?").all(id, after, limit) as unknown as ConversationMessage[];
  }
  private requestMessages(id: string, requestId: string): ConversationMessage[] {
    return this.db.prepare("SELECT sequence, id, conversation_id AS conversationId, role, content, created_at AS createdAt, status, request_id AS requestId FROM messages WHERE conversation_id = ? AND request_id = ? ORDER BY sequence ASC").all(id, requestId) as unknown as ConversationMessage[];
  }
  readRecentContext(id: string, excludeMessageId?: string) {
    if(this.library && this.get(id).channelId===WEB_CHANNEL_ID) return this.library.records(id).filter(record=>record.id!==excludeMessageId).map(sharedContextRecord);
    return this.messages(id).filter((message) => message.status === "complete").map(({ role, content, sequence }) => ({ role, content, sequence }));
  }
  rename(id: string, title: string): Conversation {
    if (typeof title !== "string" || !title.trim() || title.length > 120) throw new Error("INVALID_INPUT");
    const result = this.db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(title.trim(), new Date().toISOString(), id);
    if (!result.changes) throw new Error("NOT_FOUND");
    return this.get(id);
  }
  delete(id: string): void {
    if (this.running.has(id)) throw new Error("CONVERSATION_BUSY");
    if (!this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id).changes) throw new Error("NOT_FOUND");
  }
  activity(id: string, requestId: string): ModelActivity | null {
    this.get(id);
    return this.activities.get(`${id}/${requestId}`) ?? null;
  }
  getWeb(id: string): Conversation { const item = this.get(id); if (item.channelId !== WEB_CHANNEL_ID || item.scopeId !== WEB_SCOPE_ID) throw new Error("NOT_FOUND"); return item; }
  listWeb(): Conversation[] { return this.list().filter((item) => item.channelId === WEB_CHANNEL_ID && item.scopeId === WEB_SCOPE_ID); }
  /** Trusted Core ingress; this never exposes provenance to a model or public API. */
  startContext(): void {
    this.library.start();
    this.startMemory();
  }
  startMemory(): void {
    this.memory.start();
    this.memoryIndex.start();
  }
  onEmbeddingConfigSaved(): void {
    this.memoryIndex.notifyConfigSaved();
  }
  sanitizeEmbeddingText(text: string): string { return this.model.sanitizeEmbeddingText?.(text) ?? text; }
  memoryPrivateTexts(): readonly string[] {
    const { agentPrompt, webPrompt } = this.agent.settings();
    return [agentPrompt, webPrompt, this.agent.instructions(), this.agent.instructions("qq-bot"), this.memory.settings().prompt].filter(Boolean);
  }
  async testMemoryRetrieval(input: { query: string; personId?: string; forceRetrieval: boolean; useEmbedding: boolean }, signal?: AbortSignal) {
    if (input.personId) {
      const person = resolvePersonSummary(this.db, input.personId);
      if (!person || person.status === "merged") throw new Error("NOT_FOUND");
    }
    return await retrieveAgentMemory(this.db, { current: input.query, personId: input.personId }, {
      index: this.memoryIndex, sanitize: text => this.sanitizeEmbeddingText(text), privateTexts: this.memoryPrivateTexts(),
      diagnostic: true, forceRetrieval: input.forceRetrieval, allowEmbedding: input.useEmbedding, signal,
    });
  }
  wakeContext(): void {
    this.library.wake();
  }
  recordQQ(message: ChannelMessage, reply?: string, status?: "pending" | "complete" | "failed" | "unknown"): void { recordQQ(this.db, message, reply, status); this.wakeContext(); }
  prepareQQContext(message: ChannelMessage, deferMemory = false) {
    try {return prepareLibraryQQContext(this.db,message,this.library.capacityForConversation(qqKeys(message).conversationId),this.library.assemblyBudgetBytes(this.budgetBytes),deferMemory);} finally {this.wakeContext();}
  }
  /** Restricted to the caller's current conversation. Other dimensions require future policy. */
  historyProvenance(currentConversationId: string, requestedConversationId: string, after = 0, limit = 50) {
    const current = this.get(currentConversationId);
    const requested = this.get(requestedConversationId);
    if (new ContextAccessPolicy().evaluateHistory({ conversationId: current.id, channelId: current.channelId }, { conversationId: requested.id, channelId: requested.channelId }, "CURRENT_CONVERSATION") !== "allow") throw new Error("HISTORY_ACCESS_DENIED");
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("INVALID_INPUT");
    this.get(currentConversationId);
    const rows = this.db.prepare(`SELECT m.sequence,m.id,m.conversation_id AS conversationId,m.role,m.content,m.created_at AS createdAt,
      p.channel_id AS channelId,p.provider,p.conversation_type AS conversationType,p.author_kind AS authorKind,p.provenance_kind AS provenanceKind,
      p.identity_state AS identityState,p.space_state AS spaceState,p.identity_id AS identityId,p.space_id AS spaceId,
      p.account_key AS accountKey,p.sender_key AS senderKey,p.space_key AS spaceKey,p.observed_at AS observedAt
      FROM messages m JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND m.sequence>? ORDER BY m.sequence LIMIT ?`).all(currentConversationId,after,limit);
    return rows.map(row => {
      let identityId = row.identityId, spaceId = row.spaceId, currentPersonId: string | null = null;
      let identityState = row.identityState, spaceState = row.spaceState;
      if (row.provenanceKind === "trusted_channel" && row.channelId === "qq-bot" && typeof row.accountKey === "string") {
        if (row.conversationType === "group" && typeof row.spaceKey === "string") {
          const space = this.people.findSpace("qq", row.accountKey, "group", row.spaceKey);
          if (space) { spaceId = space.id; spaceState = "known"; }
        }
        if (row.authorKind === "platform_user" && typeof row.senderKey === "string" && (row.conversationType === "group" || row.conversationType === "private")) {
          const result = resolveIdentity(this.people, { channelId: "qq-bot", accountId: row.accountKey, senderId: row.senderKey, conversationType: row.conversationType, ...(typeof row.spaceKey === "string" ? { groupId: row.spaceKey } : {}) });
          if (result.kind === "resolved") { identityId = result.identityId; identityState = "known"; currentPersonId = result.personId; }
        }
      }
      const { accountKey, senderKey, spaceKey, ...safe } = row;
      return { ...safe, identityState, spaceState, identityId, spaceId, currentPersonId };
    });
  }
  searchHistory(input: unknown, onResult?: (evidence: HistoryEvidence) => void) {
    return searchHistory(this.db, WEB_CONTEXT_OWNER, input, onResult);
  }
  private saveUserRequest(id: string, requestId: string, content: string, existing: ConversationMessage | undefined, status: "pending" | "failed"): number {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let sequence: number;
      if (existing) {
        sequence = existing.sequence;
        this.db.prepare("UPDATE messages SET status=? WHERE id=?").run(status,existing.id);
      } else {
        sequence = Number(this.db.prepare(`INSERT INTO messages(id,conversation_id,role,content,created_at,status,request_id)
          VALUES(?,?,'user',?,?,?,?)`).run(randomUUID(),id,content,now,status,requestId).lastInsertRowid);
      }
      this.db.prepare("UPDATE conversations SET updated_at=? WHERE id=?").run(now,id);
      if(this.get(id).channelId===WEB_CHANNEL_ID && this.get(id).scopeId===WEB_SCOPE_ID) admitContextRecords(this.db,id,requestId);
      this.db.exec("COMMIT");
      this.wakeContext();
      return sequence;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  async submit(id: string, requestId: string, content: string, retry = false, execute?: WebSubmitExecute, options: WebSubmitOptions = {}): Promise<ConversationMessage[]> {
    const conversation = this.get(id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || typeof content !== "string" || !content.trim() || Buffer.byteLength(content, "utf8") > 32_000) throw new Error("INVALID_INPUT");
    const existing = this.requestMessages(id, requestId);
    if (existing.length) {
      if (existing[0]?.content !== content) throw new Error("REQUEST_ID_CONFLICT");
      if (!retry || existing[0]?.status === "pending" || existing[0]?.status === "complete") return existing;
      const last = this.db.prepare("SELECT id FROM messages WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 1").get(id);
      if (last?.id !== existing[0]?.id) throw new Error("RETRY_OUTDATED");
    } else if (retry) {
      throw new Error("NOT_FOUND");
    }
    if (this.running.has(id)) throw new Error("CONVERSATION_BUSY");
    // The graph can await nodes, so reserve the conversation before the first await.
    this.running.add(id);
    try {
      let context: ConversationContextMessage[], selectedEntryIds: string[] = [];
      let webSnapshot: { persisted:boolean; boundary?:number; selection?:ContextSelection; memoryStatus?:MemoryLoadStatus } | undefined;
      if (conversation.channelId === WEB_CHANNEL_ID && conversation.scopeId === WEB_SCOPE_ID) {
        const handle=options.contextHandle ?? this.context.forWeb(id);
        if (!this.context.ownsWebHandle(handle,id)) throw new Error("HISTORY_ACCESS_DENIED");
        try {
          const prepared = handle.prepare(content, { signal: options.signal, flowDefinition: options.flowDefinition, excludeMessageId: existing[0]?.id, starcorePromptBlock: options.starcorePromptBlock });
          const snapshot = prepared instanceof Promise ? await prepared : prepared;
          webSnapshot = snapshot;
          context = snapshot.messages; selectedEntryIds = snapshot.selectedEntryIds;
        } catch (error) {
          if (error instanceof Error && ["CONTEXT_TOO_LARGE","CONTEXT_FLOW_FAILED: CONTEXT_TOO_LARGE"].includes(error.message)) {
            this.saveUserRequest(id,requestId,content,existing[0],"failed");
          }
          throw error;
        }
      } else {
        const history = this.readRecentContext(id);
        context = buildConversationContext(history.map(({ role, content: text }) => ({ role, content: text })), content, this.budgetBytes, [], this.recentMessageLimit);
      }
      let assertSkills = () => {};
      const activeBudgetBytes = this.webContextSettings().budgetBytes;
      if (options.prepareSkills && conversation.channelId === WEB_CHANNEL_ID && conversation.scopeId === WEB_SCOPE_ID) {
        const hasSystem = context.some(message => message.role === "system");
        const withInstructions: ConversationContextMessage[] = hasSystem ? context : [{ role: "system", content: this.agent.instructions("web", options.starcorePromptBlock) }, ...context];
        const skills = await options.prepareSkills(withInstructions, activeBudgetBytes);
        assertSkills = skills.assertAvailable;
        if (skills.message) context = [...withInstructions.slice(0, -1), skills.message, ...withInstructions.slice(-1)];
        assertSkills();
      }
      for (const entryId of selectedEntryIds) logger.write("DEBUG", "context", "已选取全局上下文条目。", { requestId, code: entryId });
      const currentSequence = this.saveUserRequest(id,requestId,content,existing[0],"pending");
      if (webSnapshot) { webSnapshot.boundary=currentSequence; webSnapshot.persisted=true; }
      const evidenceEpoch = this.globalContext.epoch(WEB_CONTEXT_OWNER);
      const evidence = new Map<number, HistoryEvidence>();
      let reply: string;
      try {
        const key = `${id}/${requestId}`;
        const setActivity = (activity: Omit<ModelActivity, "requestId">) => this.activities.set(key, { requestId, ...activity });
        const observer=webSnapshot?.selection ? this.context.libraryDiagnostics.observe(this.library.access,id,conversation.channelId,webSnapshot.selection,activeBudgetBytes) : undefined;
        try {
          assertSkills();
          if (execute) reply=await execute(context,setActivity,item=>{if (evidence.size<30 && !evidence.has(item.sequence)) evidence.set(item.sequence,item);},observer);
          else {
            const bytes=Buffer.byteLength(JSON.stringify(context));
            observer?.(bytes);
            try { reply=await this.model.chatContext(context); }
            catch (error) {
              if (error instanceof ModelError && error.code==="CONTEXT_TOO_LARGE") observer?.(bytes,error.code);
              throw error;
            }
          }
        }
        finally { this.activities.delete(key); }
        if (typeof reply !== "string" || !reply.trim()) throw new Error("INVALID_RESPONSE");
      } catch (error) {
        const uncertain = error instanceof ModelError && ["NETWORK_ERROR", "TIMEOUT", "REQUEST_CANCELLED", "STREAM_INCOMPLETE"].includes(error.code);
        this.db.prepare("UPDATE messages SET status = ? WHERE conversation_id = ? AND request_id = ? AND role = 'user' AND status = 'pending'").run(uncertain ? "unknown" : "failed", id, requestId);
        throw error;
      }
      const completed = new Date().toISOString();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("UPDATE messages SET status = 'complete' WHERE conversation_id = ? AND request_id = ? AND role = 'user'").run(id, requestId);
        this.db.prepare("INSERT INTO messages (id, conversation_id, role, content, created_at, status, request_id) VALUES (?, ?, 'assistant', ?, ?, 'complete', ?)").run(randomUUID(), id, reply, completed, requestId);
        this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(completed, id);
        if(conversation.channelId===WEB_CHANNEL_ID && conversation.scopeId===WEB_SCOPE_ID) admitContextRecords(this.db,id,requestId);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        try { this.db.prepare("UPDATE messages SET status = 'unknown' WHERE conversation_id = ? AND request_id = ? AND role = 'user' AND status = 'pending'").run(id, requestId); } catch { /* Preserve the database error. */ }
        throw error;
      }
      this.wakeContext();
      return this.requestMessages(id, requestId);
    } finally { this.running.delete(id); }
  }
  close(): void {
    this.memoryIndex?.stop();
    this.memory?.stop();
    this.library?.stop();
    this.globalContext.stop();
    if (this.running.size) throw new Error("CONVERSATION_BUSY");
    this.context.shutdown();
    this.contextDb?.close();
    this.db.close();
  }
}
