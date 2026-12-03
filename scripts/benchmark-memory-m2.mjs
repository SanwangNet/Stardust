import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { encodeMemoryVector, MemoryIndex, rankMemoryVectors } from "../apps/server/dist/memory-index.js";
import { retrieveAgentMemory } from "../apps/server/dist/memory-retrieval.js";
import { serializeMemoryXml } from "../apps/server/dist/memory-store.js";

const dimensions = 1536;
const repeats = 5;
const date = "2026-12-03T00:00:00.000Z";
const profile = { identity: "synthetic", providerId: "synthetic", modelId: "synthetic", dimensions, batchSize: 16 };
const query = Array.from({ length: dimensions }, (_, index) => (index === 0 ? 1 : 0));
const model = {
  getEmbeddingProfile: () => profile,
  embed: async () => ({ vectors: [query], dimensions, durationMs: 0 }),
};
const parts = [
  "Stardust 的长期认知方案验证了持久化记忆与计划回顾流程。",
  "不同采样周期会影响项目级事实的反思与证据选择。",
  "可视化页面测试应覆盖项目文档、界面设置和场景切换。",
  "风筝制作要选择合适的竹条、纸张及线圈，观察现场风向。",
];
const textAt = index => `${parts[index % parts.length]} ${parts[(index + 1) % parts.length]} 合成条目 ${index}。`;
const median = values => [...values].sort((a, b) => a - b)[values.length >>> 1];
const rounded = value => Math.round(value * 100) / 100;
const mib = value => rounded(value / 1_048_576);

async function benchmark(size) {
  const directory = mkdtempSync(join(tmpdir(), "stardust-memory-bench-"));
  const path = join(directory, "memory.sqlite");
  const conversation = new ConversationService({ chatContext: async () => "fixture" }, path);
  const conversationId = conversation.create().id;
  conversation.close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
  try {
    const index = new MemoryIndex(db, model);
    await index.runOnce();
    const record = db.prepare(`INSERT INTO messages(id, conversation_id, role, content, created_at, status, request_id)
      VALUES(?, ?, 'user', ?, ?, 'complete', ?)`);
    const memory = db.prepare(`INSERT INTO memory_entries(id,version,content,status,source_count,created_at,updated_at)
      VALUES(?, 1, ?, 'active', 1, ?, ?)`);
    const version = db.prepare(`INSERT INTO memory_versions(entry_id,version,content,status,actor,source_count,created_at)
      VALUES(?, 1, ?, 'active', 'reflection', 1, ?)`);
    const source = db.prepare("INSERT INTO memory_sources(entry_id,version,message_id) VALUES(?,1,?)");
    db.exec("BEGIN IMMEDIATE");
    for (let item = 0; item < size; item++) {
      const id = `memory-${String(item).padStart(5, "0")}`;
      const messageId = `message-${id}`;
      const text = textAt(item);
      record.run(messageId, conversationId, text, date, messageId);
      memory.run(id, text, date, date);
      version.run(id, text, date);
      source.run(id, messageId);
    }
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    const withoutVectors = statSync(path).size;

    const vectors = parts.map((_, slot) => encodeMemoryVector(query.map((value, position) =>
      position === slot ? 100 : value + Math.sin(position * (slot + 1)) / 10), dimensions));
    const update = db.prepare(`UPDATE memory_vectors SET status='ready', vector=?, dimensions=?, text_fingerprint=? WHERE entry_id=?`);
    db.exec("BEGIN IMMEDIATE");
    for (let item = 0; item < size; item++) {
      update.run(vectors[item % vectors.length], dimensions, "0".repeat(64), `memory-${String(item).padStart(5, "0")}`);
    }
    db.prepare("UPDATE memory_vector_state SET dimensions=? WHERE id=1").run(dimensions);
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    const withVectors = statSync(path).size;
    const space = db.prepare("SELECT generation, config_key AS configKey, dimensions FROM memory_vector_state WHERE id=1").get();
    const normalized = Float64Array.from(query);
    const request = { current: "Stardust 的长期认知方案是什么？", recent: [{ content: "讨论了持久化记忆与计划回顾流程" }] };
    const samples = [];
    let selectedCount;
    for (let pass = 0; pass <= repeats; pass++) {
      globalThis.gc?.();
      const before = process.memoryUsage();
      const vectorMetrics = { rows: 0, readMs: 0, similarityMs: 0, sortMs: 0 };
      const scanStart = performance.now();
      const matches = rankMemoryVectors(db, space, normalized, 20, 0.5, vectorMetrics);
      const scanMs = performance.now() - scanStart;
      const xmlStart = performance.now();
      serializeMemoryXml(db, matches.map(({ id }) => ({ content: textAt(Number(id.slice(-5))), personIds: [] })), []);
      const xmlMs = performance.now() - xmlStart;
      const fullStart = performance.now();
      const retrieved = await retrieveAgentMemory(db, request, { index, forceRetrieval: true, remainingJsonBytes: 12_000 });
      const fullMs = performance.now() - fullStart;
      selectedCount = retrieved.selectedMemoryIds.length;
      const after = process.memoryUsage();
      if (pass) samples.push({ scanMs, ...vectorMetrics, xmlMs, fullMs, rss: after.rss, rssChange: after.rss - before.rss, heap: after.heapUsed });
    }
    const metric = key => rounded(median(samples.map(sample => sample[key])));
    return {
      entries: size, dimensions, readyVectorsRead: metric("rows"), selectedMemoryCount: selectedCount,
      vectorBlobMiB: mib(size * dimensions * 4), totalDatabaseMiB: mib(withVectors), addedDatabaseMiB: mib(withVectors - withoutVectors),
      vectorReadMs: metric("readMs"), cosineMs: metric("similarityMs"), topKSortMs: metric("sortMs"),
      completeVectorScanMs: metric("scanMs"), xmlForTop20Ms: metric("xmlMs"), fullLocalRetrievalMs: metric("fullMs"),
      observedRssMiB: mib(metric("rss")), observedRssChangeMiB: mib(metric("rssChange")), observedHeapMiB: mib(metric("heap")),
    };
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ node: process.version, platform: `${process.platform}/${process.arch}`, runs: repeats }));
for (const entries of [100, 1_000, 10_000]) console.log(JSON.stringify(await benchmark(entries)));
