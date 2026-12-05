import type { DatabaseSync } from "node:sqlite";
import type { ChannelMessage } from "./channel.js";
import { ContextAccessPolicy } from "./context-access-policy.js";
import { sharedContextRecord } from "./context-assembler.js";
import { contextAlias, redactContextText } from "./context-common.js";
import { ContextLibraryAccess } from "./context-library-access.js";
import { assembleAgentMemory, assembleLibraryContext, type LibrarySelection, type TriggerEnvironment } from "./context-library-assembler.js";
import { librarySelection } from "./context-library-observability.js";
import { admitContextRecords, resolveAssemblyBudgetBytesFromDb } from "./context-lifecycle.js";
import { qqKeys, recordQQ } from "./history-provenance.js";
import { resolveIdentity, type IdentityInput } from "./identity-resolver.js";
import { memoryRecentMessages, type MemoryQueryInput } from "./memory-retrieval.js";
import { PeopleRepository } from "./people.js";

/** Builds the unified global context snapshot for QQ under one transaction after admitting the trusted event. */
export function prepareLibraryQQContext(
  db: DatabaseSync,
  message: ChannelMessage,
  capacity = 50,
  explicitBudgetBytes?: number,
  deferMemory = false,
) {
  const keys = qqKeys(message),
    request = { conversationId: keys.conversationId, channelId: "qq-bot" };
  db.exec("BEGIN IMMEDIATE");
  try {
    recordQQ(db, message, undefined, undefined, true, true);
    const current = db
      .prepare(
        `SELECT m.id, m.sequence FROM messages m JOIN conversations c ON c.id=m.conversation_id
         JOIN message_provenance p ON p.message_id=m.id WHERE m.conversation_id=? AND c.channel_id='qq-bot' AND c.scope_id=?
         AND m.request_id=? AND m.role='user' AND p.provenance_kind='trusted_channel' AND p.channel_id='qq-bot' AND p.provider='qq'
         AND p.account_key=? AND p.conversation_type=? AND p.space_key IS ? AND p.sender_key=?`,
      )
      .get(
        keys.conversationId,
        keys.conversationId,
        keys.eventKey,
        message.identityAccountId!,
        message.conversationType,
        message.conversationType === "group" ? message.conversationId : null,
        message.senderId,
      );
    const policy = new ContextAccessPolicy();
    if (!current || policy.evaluateHistory(request, request, "CURRENT_CONVERSATION") !== "allow") {
      throw new Error("CONTEXT_SOURCE_UNAVAILABLE");
    }
    const boundary = Number(current.sequence),
      access = new ContextLibraryAccess(db);
    const budgetBytes =
      typeof explicitBudgetBytes === "number" && Number.isSafeInteger(explicitBudgetBytes) && explicitBudgetBytes >= 1
        ? explicitBudgetBytes
        : resolveAssemblyBudgetBytesFromDb(db);

    const eventRawName =
      typeof message.senderName === "string" &&
      message.senderName.trim() &&
      Buffer.byteLength(message.senderName, "utf8") <= 512 &&
      !/[\u0000-\u001f\u007f]/.test(message.senderName)
        ? message.senderName.trim()
        : undefined;
    const identityInput: IdentityInput = {
      channelId: "qq-bot",
      accountId: message.identityAccountId!,
      senderId: message.senderId,
      conversationType: message.conversationType,
      ...(message.conversationType === "group" ? { groupId: message.conversationId } : {}),
      ...(eventRawName ? { senderName: eventRawName } : {}),
    };
    const resolvedIdentity = resolveIdentity(new PeopleRepository(db), identityInput);
    const authorizedIdentity =
      resolvedIdentity.kind === "resolved" && policy.evaluate(identityInput, resolvedIdentity, "current_identity") === "allow"
        ? resolvedIdentity
        : undefined;

    const localRecords = access
      .records(keys.conversationId, boundary)
      .filter(
        record =>
          record.accountKey === message.identityAccountId &&
          record.conversationType === message.conversationType &&
          record.spaceKey === (message.conversationType === "group" ? message.conversationId : null),
      );

    const groupNames = new Map<string, string | undefined>();
    const groupName = (id: string, type: string | null | undefined) => {
      if (type !== "group") return undefined;
      if (!groupNames.has(id)) groupNames.set(id, access.groupName(id));
      return groupNames.get(id);
    };

    const otherSources = access.sources().filter(source => source.id !== keys.conversationId);
    const otherRecords = otherSources.flatMap(source => access.records(source.id, boundary));
    const allRawRecords = [...otherRecords, ...localRecords].sort((a, b) => a.sequence - b.sequence);
    const personIdSecrets = [
      authorizedIdentity?.personId,
      ...allRawRecords.map(record => record.personId),
    ];
    const secrets = [
      message.identityAccountId,
      message.conversationId,
      message.senderId,
      ...localRecords.map(record => record.senderKey),
      ...personIdSecrets,
    ];
    const recent = allRawRecords.map(record => ({
      ...sharedContextRecord(record),
      groupname: groupName(record.conversationId, record.conversationType),
      content: redactContextText(
        record.safeContent ?? record.content,
        record.conversationId === keys.conversationId
          ? secrets
          : [message.identityAccountId, message.conversationId, message.senderId, ...personIdSecrets],
      ),
    }));

    const audience = {
      accountKey: message.identityAccountId!,
      conversationType: message.conversationType,
      spaceKey: message.conversationType === "group" ? message.conversationId : null,
    };
    const entries = [
      ...access.agentEntries(keys.conversationId, boundary, audience),
      ...otherSources.flatMap(source => access.agentEntries(source.id, boundary)),
    ]
      .map(entry => ({ ...entry, groupname: groupName(entry.conversationId, entry.conversationType) }))
      .sort((a, b) => a.firstSequence - b.firstSequence);

    const selection: LibrarySelection = librarySelection(
      access,
      keys.conversationId,
      allRawRecords.map(({ id, channelId, conversationId }) => ({ id, channelId, conversationId })),
      entries,
    );

    const currentSender = contextAlias(keys.conversationId, message.senderId);
    const currentPersonRef = authorizedIdentity?.personRef;
    const currentName = authorizedIdentity
      ? authorizedIdentity.displayName === authorizedIdentity.personRef
        ? authorizedIdentity.personRef
        : redactContextText(authorizedIdentity.displayName, secrets).trim() || authorizedIdentity.personRef
      : eventRawName
        ? redactContextText(eventRawName, secrets)
        : access.senderDisplayName(
            message.identityAccountId!,
            message.senderId,
            message.conversationType,
            message.conversationType === "group" ? message.conversationId : null,
            secrets,
          );
    const currentGroupName = message.conversationType === "group" ? groupName(keys.conversationId, "group") : undefined;

    const triggerEnvironment: TriggerEnvironment = {
      channelId: "qq-bot",
      conversationId: keys.conversationId,
      conversationType: message.conversationType,
      sender: currentSender,
      ...(currentPersonRef ? { personRef: currentPersonRef } : {}),
      ...(currentName ? { senderName: currentName } : {}),
      ...(currentGroupName ? { groupName: currentGroupName } : {}),
    };

    let assembled: ReturnType<typeof assembleLibraryContext>;
    const memoryQuery: MemoryQueryInput = {
      current: redactContextText(message.content, secrets),
      currentMessageId: String(current.id),
      recent: memoryRecentMessages(recent, keys.conversationId),
    };
    try {
      assembled = assembleLibraryContext(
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
    } finally {
      admitContextRecords(db, keys.conversationId, keys.eventKey);
    }
    const prepared = deferMemory ? assembled : assembleAgentMemory(db, assembled, memoryQuery, budgetBytes);
    db.exec("COMMIT");
    return {
      ...prepared,
      memoryQuery,
      persisted: true,
      boundary,
      recentSequences: localRecords.map(record => record.sequence),
      budget: { maxMessages: capacity, maxBytes: budgetBytes },
    };
  } catch (error) {
    if (error instanceof Error && error.message === "CONTEXT_TOO_LARGE") db.exec("COMMIT");
    else db.exec("ROLLBACK");
    throw error;
  }
}

/** Assembles unified global context for a Web conversation while verifying Web source ownership. */
export function prepareLibraryWebContext(
  db: DatabaseSync,
  conversationId: string,
  current: string,
  options: { budgetBytes?: number; instructions?: string; excludeMessageId?: string; capacity?: number } = {},
) {
  const source = db.prepare("SELECT id,channel_id AS channelId,scope_id AS scopeId FROM conversations WHERE id=?").get(conversationId);
  if (!source || source.channelId !== "web" || source.scopeId !== "web:default") throw new Error("HISTORY_ACCESS_DENIED");
  db.exec("BEGIN");
  try {
    const access = new ContextLibraryAccess(db);
    if (!access.hasSource(conversationId)) throw new Error("HISTORY_ACCESS_DENIED");
    const budgetBytes = options.budgetBytes ?? resolveAssemblyBudgetBytesFromDb(db);
    const names = new Map<string, string | undefined>();
    const groupName = (id: string, type: string | null | undefined) => {
      if (type !== "group") return undefined;
      if (!names.has(id)) names.set(id, access.groupName(id));
      return names.get(id);
    };
    const allSources = access.sources();
    const records = allSources
      .flatMap(item => access.records(item.id))
      .filter(record => record.id !== options.excludeMessageId)
      .sort((a, b) => a.sequence - b.sequence);
    const recent = records.map(record => ({
      ...sharedContextRecord(record),
      groupname: groupName(record.conversationId, record.conversationType),
    }));
    const entries = allSources
      .flatMap(item => access.agentEntries(item.id))
      .map(entry => ({ ...entry, groupname: groupName(entry.conversationId, entry.conversationType) }))
      .sort((a, b) => a.firstSequence - b.firstSequence);
    const selection = librarySelection(
      access,
      conversationId,
      records.map(({ id, channelId, conversationId: cid }) => ({ id, channelId, conversationId: cid })),
      entries,
    );
    const triggerEnvironment: TriggerEnvironment = {
      channelId: "web",
      conversationId,
      conversationType: "web",
    };
    const base = assembleLibraryContext(
      recent,
      entries,
      current,
      budgetBytes,
      options.instructions,
      selection,
      undefined,
      undefined,
      triggerEnvironment,
    );
    const result = assembleAgentMemory(db, base, { current, recent: memoryRecentMessages(recent, conversationId) }, budgetBytes);
    db.exec("COMMIT");
    return {
      ...result,
      persisted: false,
      budget: { maxMessages: options.capacity ?? 50, maxBytes: budgetBytes },
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
