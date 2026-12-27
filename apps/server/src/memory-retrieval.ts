import type { DatabaseSync } from "node:sqlite";
import type { RecentMessage } from "./context-assembler.js";
import { ELIGIBLE_CONTEXT_RECORD_SQL } from "./context-lifecycle.js";
import type { MemoryEmbeddingDiagnostic, MemoryIndex, MemoryIndexAvailability } from "./memory-index.js";
import { memoryExactMatchBonus, memoryLexemes, memoryLexicalScore } from "./memory-lexical.js";
import {
  collectPlatformSecrets, EMPTY_MEMORY_XML, hasMemoryTables, memoryXmlSerializer,
  readAgentMemoryEntries, readAgentMemoryImpressions, readMemorySettingsFromDb,
  resolvePersonSummary,
  redactMemoryStorageText, renderMemoryTextForDisplay, resolveMessagePersonId,
  type AgentMemoryEntry, type MemoryLoadStatus,
} from "./memory-store.js";

const RECENT_LIMIT = 4;
const ACKNOWLEDGMENT = /^(?:好|好的|好吧|嗯+|哦+|行|可以|了解|收到|谢谢|行吧|ok|okay|thanks)[\p{P}\p{S}\p{Z}\s]*$/iu;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const jsonContentBytes = (text: string) => bytes(JSON.stringify(text)) - 2;
const RECIPROCAL_RANK_OFFSET = 60;
type SemanticResult = Awaited<ReturnType<MemoryIndex["search"]>>;
type RecallReason = "person" | "semantic" | "text" | "full" | "fallback";

export type MemoryQueryInput = {
  current: string;
  recent?: readonly { content: string; id?: string }[];
  currentMessageId?: string;
  personId?: string;
};

export type MemoryRetrievalSummary = {
  strategy: "empty" | "full" | "hybrid" | "fallback";
  embeddingCalled: boolean;
  modelId: string | null;
  embeddingDurationMs: number;
  durationMs: number;
  fallbackReason: string | null;
  candidateCount: number;
  selectedCount: number;
  indexAvailability?: MemoryIndexAvailability | null;
  embeddingDiagnostic?: MemoryEmbeddingDiagnostic | null;
};

type DiagnosticPerson = { personRef: string; displayName: string };

type Candidate = {
  entry: AgentMemoryEntry;
  reasons: RecallReason[];
  similarity: number | null;
  rankScore: number;
};

export function memoryRecentMessages(recent: readonly RecentMessage[], conversationId: string) {
  return recent.filter(record => record.conversationId === conversationId && record.role === "user").slice(-RECENT_LIMIT)
    .map(({ id, content }) => ({ id, content }));
}

function clipUtf8(text: string, budget: number): string {
  let consumed = 0;
  let end = 0;
  for (const character of text) {
    consumed += bytes(character);
    if (consumed > budget) break;
    end += character.length;
  }
  return text.slice(0, end);
}

function queryText(input: MemoryQueryInput, budget: number, clean: (text: string) => string) {
  const searchable = (text: string) => !ACKNOWLEDGMENT.test(text) && memoryLexemes(text).size > 0;
  const previous = (input.recent ?? []).slice(-RECENT_LIMIT)
    .map(item => clipUtf8(clean(item.content), budget).trim())
    .filter(searchable);
  const current = clean(input.current);
  const currentHasTerms = searchable(clipUtf8(current, budget).trim());
  let text = "";
  const parts: string[] = [];
  function add(label: string, content: string, limit: number) {
    const prefix = text ? `\n${label}` : label;
    const part = clipUtf8(content, Math.max(0, Math.min(limit, budget - bytes(text) - bytes(prefix)))).trim();
    if (part) {
      text += prefix + part;
      parts.push(part);
    }
  }
  if (currentHasTerms) add("当前消息\n", current, previous.length ? Math.floor(budget * 0.65) : budget);
  const currentSurface = currentHasTerms ? (parts[0] ?? "") : "";
  for (const content of previous.reverse()) add("同会话近期消息\n", content, Math.floor(budget * 0.35));
  return {
    text,
    currentSurface,
    terms: memoryLexemes(parts.join("\n")),
    currentTerms: currentHasTerms ? memoryLexemes(currentSurface) : new Set<string>(),
  };
}

function trustedPeople(db: DatabaseSync, input: MemoryQueryInput) {
  const lookup = db.prepare(`SELECT c.channel_id AS channelId, p.author_kind AS authorKind,
    p.account_key AS accountKey, p.sender_key AS senderKey, p.space_key AS spaceKey,
    p.conversation_type AS conversationType FROM messages m
    JOIN conversations c ON c.id=m.conversation_id JOIN message_provenance p ON p.message_id=m.id
    WHERE m.id=? AND m.role='user' AND ${ELIGIBLE_CONTEXT_RECORD_SQL}`);
  const personForMessage = (id: string | undefined) => {
    const row = id ? lookup.get(id) : undefined;
    return row ? resolveMessagePersonId(db, row) : null;
  };
  const current = input.personId ?? personForMessage(input.currentMessageId);
  const near = new Set((input.recent ?? []).slice(-RECENT_LIMIT).map(item => personForMessage(item.id)).filter((id): id is string => !!id && id !== current));
  return { current, near };
}

function rankEntries(
  entries: readonly AgentMemoryEntry[],
  query: ReturnType<typeof queryText>,
  people: ReturnType<typeof trustedPeople>,
  semantic: SemanticResult | undefined,
  limit: number,
) {
  const candidates = new Map<string, Candidate>();
  const entryById = new Map(entries.map(entry => [entry.id, entry]));
  const stable = (a: AgentMemoryEntry, b: AgentMemoryEntry) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  function add(entry: AgentMemoryEntry, reason: RecallReason, index: number, similarity: number | null = null) {
    let item = candidates.get(entry.id);
    if (!item) {
      item = { entry, reasons: [], similarity: null, rankScore: 0 };
      candidates.set(entry.id, item);
    }
    item.reasons.push(reason);
    item.similarity ??= similarity;
    item.rankScore += 1 / (RECIPROCAL_RANK_OFFSET + index + 1);
  }
  semantic?.matches.forEach((match, rank) => {
    const entry = entryById.get(match.id);
    if (entry?.version === match.version) add(entry, "semantic", rank, match.similarity);
  });
  if (query.terms.size) {
    entries.map(entry => {
      const content = entry.content.replace(/\[\[person:[^\]]+\]\]/g, " ");
      const score =
        memoryLexicalScore(query.terms, content) +
        memoryLexicalScore(query.currentTerms, content) +
        memoryExactMatchBonus(query.currentSurface, content);
      return { entry, score };
    }).filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || stable(a.entry, b.entry))
      .slice(0, limit)
      .forEach(({ entry }, rank) => add(entry, "text", rank));
  }
  const direct = (entry: AgentMemoryEntry) => people.current !== null && entry.subjectIds.includes(people.current);
  const topical = entries.filter(entry => candidates.has(entry.id) && (direct(entry) || entry.subjectIds.some(id => people.near.has(id))));
  topical.sort((a, b) => Number(direct(b)) - Number(direct(a)) ||
    candidates.get(b.id)!.rankScore - candidates.get(a.id)!.rankScore || stable(a, b))
    .slice(0, limit).forEach((entry, rank) => add(entry, "person", rank));
  if (!query.terms.size) {
    entries.filter(direct).sort(stable).slice(0, Math.min(limit, 2)).forEach((entry, rank) => add(entry, "person", rank));
  }
  return [...candidates.values()].sort((a, b) => b.rankScore - a.rankScore || stable(a.entry, b.entry));
}

type MemoryRetrievalOptions = {
    index?: MemoryIndex;
    remainingJsonBytes?: number;
    signal?: AbortSignal;
    sanitize?: (text: string) => string;
    privateTexts?: readonly string[];
    diagnostic?: boolean;
    forceRetrieval?: boolean;
    allowEmbedding?: boolean;
};

function withReadSnapshot<T>(db: DatabaseSync, read: () => T): T {
  db.exec("SAVEPOINT memory_retrieval");
  try {
    return read();
  } finally {
    db.exec("RELEASE memory_retrieval");
  }
}

export function retrieveAgentMemory(db: DatabaseSync, input: MemoryQueryInput, options: MemoryRetrievalOptions = {}) {
  return withReadSnapshot(db, () => retrieveFromSnapshot(db, input, options));
}

function retrieveFromSnapshot(db: DatabaseSync, input: MemoryQueryInput, options: MemoryRetrievalOptions) {
  const start = performance.now();
  const settings = readMemorySettingsFromDb(db);
  const xmlBudget = settings.loadBudgetBytes - bytes(EMPTY_MEMORY_XML);
  const jsonBudget = options.remainingJsonBytes ?? Infinity;
  const possibleFullEntryCount = Math.floor(Math.min(xmlBudget, jsonBudget) / bytes("<entry></entry>"));
  const exists = hasMemoryTables(db);

  function snapshot(fullProbe = false) {
    const entries = exists ? readAgentMemoryEntries(db, fullProbe ? possibleFullEntryCount + 1 : -1) : [];
    const impressions = entries.length && (!fullProbe || entries.length <= possibleFullEntryCount) ? readAgentMemoryImpressions(db) : [];
    const secrets = exists ? collectPlatformSecrets(db) : [];
    const serialize = memoryXmlSerializer(db, secrets);
    return { entries, impressions, secrets, serialize };
  }
  let data = snapshot(true);
  let usedBytes = 0, usedJsonBytes = 0;
  const entryXml: string[] = [], impressionXml: string[] = [], selectedMemoryIds: string[] = [];
  const diagnostics: Array<{
    id: string; version: number; content: string; reasons: RecallReason[]; similarity: number | null;
    kind: AgentMemoryEntry["kind"]; subjects: DiagnosticPerson[]; people: DiagnosticPerson[];
    rankScore: number | null; rank: number; result: "selected" | "budget" | "limit" | "duplicate";
  }> = [];
  function fits(fragment: string) {
    const size = bytes(fragment), jsonSize = jsonContentBytes(fragment);
    if (usedBytes + size > xmlBudget || usedJsonBytes + jsonSize > jsonBudget) return false;
    usedBytes += size;
    usedJsonBytes += jsonSize;
    return true;
  }
  function report(
    candidates: Candidate[],
    strategy: MemoryRetrievalSummary["strategy"],
    query: string,
    semantic?: SemanticResult,
    fallbackReason?: string,
    indexAvailability?: MemoryIndexAvailability | null,
    embeddingDiagnostic?: MemoryEmbeddingDiagnostic | null,
  ) {
    const xml = `<memory>${entryXml.join("")}${impressionXml.join("")}</memory>`;
    const loaded = usedBytes > 0;
    const loadedBytes = loaded ? bytes(xml) : 0;
    const totalBytes = strategy === "full" ? loadedBytes : fullBytes;
    const loadStatus: MemoryLoadStatus = {
      state: strategy === "empty" ? "empty" : strategy === "full" ? "loaded" : "retrieved",
      totalBytes, ...(totalBytes && !allFit ? { totalBytesIsLowerBound: true } : {}), loadedBytes, budgetBytes: settings.loadBudgetBytes,
      entryCount: data.entries.length, impressionCount: data.impressions.length,
      pressureRatio: Math.round(100 * totalBytes / settings.loadBudgetBytes), warning: null,
    };
    const summary: MemoryRetrievalSummary = {
      strategy, embeddingCalled: semantic?.called ?? false, modelId: semantic?.modelId ?? indexAvailability?.modelId ?? null,
      embeddingDurationMs: semantic?.embeddingDurationMs ?? 0, durationMs: Math.round(performance.now() - start),
      fallbackReason: fallbackReason ?? null, candidateCount: candidates.length, selectedCount: selectedMemoryIds.length,
      ...(options.diagnostic ? {
        indexAvailability: indexAvailability ?? null,
        embeddingDiagnostic: embeddingDiagnostic ?? semantic?.diagnostic ?? null,
      } : {}),
    };
    return { xml, loaded, selectedMemoryIds, loadStatus, summary, query, candidates: diagnostics };
  }
  const diagnosticPeople = new Map<string, DiagnosticPerson | null>();

  function describePeople(ids: readonly string[]): DiagnosticPerson[] {
    return ids.flatMap(id => {
      if (!diagnosticPeople.has(id)) {
        const person = resolvePersonSummary(db, id, data.secrets);
        diagnosticPeople.set(id, person && person.status !== "merged"
          ? { personRef: person.personRef, displayName: person.displayName }
          : null);
      }
      const person = diagnosticPeople.get(id);
      return person ? [person] : [];
    });
  }
  function note(candidate: Candidate, rank: number, result: (typeof diagnostics)[number]["result"], fallback = false) {
    if (!options.diagnostic) return;
    const { entry, reasons, similarity } = candidate;
    diagnostics.push({
      id: entry.id, version: entry.version, content: renderMemoryTextForDisplay(db, entry.content, data.secrets),
      kind: entry.kind, subjects: describePeople(entry.subjectIds),
      people: describePeople(entry.personIds.filter(id => !entry.subjectIds.includes(id))),
      reasons: fallback ? [...reasons, "fallback"] : reasons, similarity,
      rankScore: reasons.includes("full") ? null : candidate.rankScore, rank, result,
    });
  }

  let fullBytes = 0;
  let allFit = true;
  if (!data.entries.length && !data.impressions.length) return report([], "empty", "");
  for (const entry of data.entries) {
    const fragment = data.serialize.entry(entry);
    if (!fits(fragment)) { fullBytes = bytes(EMPTY_MEMORY_XML) + usedBytes + bytes(fragment); allFit = false; break; }
    entryXml.push(fragment);
    selectedMemoryIds.push(entry.id);
  }
  if (allFit) {
    for (const impression of data.impressions) {
      const fragment = data.serialize.impression(impression);
      if (!fits(fragment)) { fullBytes = bytes(EMPTY_MEMORY_XML) + usedBytes + bytes(fragment); allFit = false; break; }
      impressionXml.push(fragment);
    }
  }
  if (allFit) fullBytes = bytes(EMPTY_MEMORY_XML) + usedBytes;
  if (allFit && !options.forceRetrieval) {
    const candidates = data.entries.map(entry => ({ entry, reasons: ["full" as const], similarity: null, rankScore: 0 }));
    candidates.forEach((item, rank) => note(item, rank + 1, "selected"));
    const query = options.diagnostic ? buildQuery().text : "";
    return report(candidates, "full", query);
  }

  function buildQuery() {
    return queryText(input, settings.queryBudgetBytes, text => {
      const redacted = redactMemoryStorageText(text, [...data.secrets, ...(options.privateTexts ?? [])]);
      return (options.sanitize?.(redacted) ?? redacted)
        .replace(/\[(?:凭据)?已隐藏\]|\[\[person:[^\]]+\]\]/g, " ").trim();
    });
  }
  const query = buildQuery();
  entryXml.length = 0;
  impressionXml.length = 0;
  selectedMemoryIds.length = 0;
  usedBytes = 0;
  usedJsonBytes = 0;

  function select(
    semantic?: SemanticResult,
    reason?: string,
    availability?: MemoryIndexAvailability | null,
    embeddingDiagnostic?: MemoryEmbeddingDiagnostic | null,
  ) {
    options.signal?.throwIfAborted();
    if (!allFit) data = snapshot();
    if (semantic && !readMemorySettingsFromDb(db).semanticEnabled) {
      semantic = { ...semantic, matches: [], reason: "disabled" };
    }
    const fallback = reason ?? semantic?.reason ?? null;
    const people = trustedPeople(db, input);
    const ranked = rankEntries(data.entries, query, people, semantic, settings.candidateLimit);
    const seenImpressions = new Set<string>();
    const selectImpression = (personId: string) => {
      const imp = data.impressions.find(item => item.personId === personId);
      if (!imp || seenImpressions.has(imp.content)) return false;
      const fragment = data.serialize.impression(imp);
      if (fits(fragment)) {
        seenImpressions.add(imp.content);
        impressionXml.push(fragment);
        return true;
      }
      return false;
    };
    if (people.current) selectImpression(people.current);
    const relatedPeople = new Set<string>();
    ranked.forEach((candidate, index) => {
      const fragment = data.serialize.entry(candidate.entry);
      const result = selectedMemoryIds.length >= settings.candidateLimit ? "limit"
        : seenImpressions.has(candidate.entry.content) ? "duplicate" : fits(fragment) ? "selected" : "budget";
      note(candidate, index + 1, result, fallback !== null);
      if (result !== "selected") return;
      selectedMemoryIds.push(candidate.entry.id);
      entryXml.push(fragment);
      for (const id of candidate.entry.subjectIds) relatedPeople.add(id);
    });
    let otherImpressions = 0;
    for (const id of relatedPeople) {
      if (id !== people.current && selectImpression(id) && ++otherImpressions === 2) break;
    }
    return report(
      ranked,
      fallback ? "fallback" : "hybrid",
      semantic?.queryText ?? query.text,
      semantic,
      fallback ?? undefined,
      availability,
      embeddingDiagnostic,
    );
  }

  options.signal?.throwIfAborted();
  const availability = options.index ? options.index.diagnoseAvailability() : null;
  const indexLastFailure = options.diagnostic && options.index ? options.index.status().lastDiagnostic : null;
  if (options.allowEmbedding === false) return select(undefined, "embedding_not_requested", availability, indexLastFailure);
  if (!settings.semanticEnabled) return select(undefined, "disabled", availability);
  if (!query.terms.size) return select(undefined, "empty_query", availability);
  if (jsonBudget < bytes("<entry></entry>")) return select(undefined, "insufficient_budget", availability);
  if (!options.index) return select(undefined, "index_unavailable", null);
  if (!availability?.searchable) {
    return select(undefined, availability?.code ?? "index_unavailable", availability, indexLastFailure);
  }
  return options.index.search(query.text, {
    limit: settings.candidateLimit, minimumSimilarity: settings.minimumSimilarity, signal: options.signal,
  }).then(semantic => withReadSnapshot(db, () => {
    // Never commit a pre-HTTP snapshot to a main request. Current versions, sources and people are read again.
    if (allFit) data = snapshot();
    const freshAvailability = options.diagnostic && options.index ? options.index.diagnoseAvailability() : availability;
    return select(semantic, undefined, freshAvailability, semantic.diagnostic ?? indexLastFailure);
  }), () => withReadSnapshot(db, () => {
    if (allFit) data = snapshot();
    return select(undefined, "embedding_failed", availability, indexLastFailure);
  }));
}
