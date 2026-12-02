// Isolated in-memory fixture for visual checks; it never opens the user's database.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../../apps/server/dist/conversation.js";
import { createStardustServer } from "../../apps/server/dist/app.js";
import { ExtensionManager } from "../../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../../apps/server/dist/extensions/web-chat.js";
import { createQQBotExtension } from "../../apps/server/dist/extensions/qq-bot.js";
import { LogService } from "../../apps/server/dist/logger.js";

const tempExtRoot = mkdtempSync(join(tmpdir(), "stardust-browser-ext-"));
process.on("exit", () => {
  try {
    rmSync(tempExtRoot, { recursive: true, force: true });
  } catch {}
});

const model = {
  getConfig: () => ({ baseUrl: "https://example.test/v1", modelId: "test-model", timeoutMs: 30000, stream: false, keyConfigured: true }),
  chat: async () => "已记录，按统一上下文域接口推进。",
  chatContext: async () => "已记录，按统一上下文域接口推进。",
  compressContext: async (_model, _prompt, xml) => {
    if (!xml.includes("<short-term>")) {
      const summary = /<summary id="([^"]+)" version="(\d+)">([\s\S]*?)<\/summary>/.exec(xml);
      const ref = /<person ref="([^"]+)">/.exec(xml)?.[1];
      return summary
        ? JSON.stringify({
            operations: [
              {
                type: "update",
                target: summary[1],
                version: Number(summary[2]),
                sources: [],
                content: ref ? `[[person:${ref}]]确认群聊记录与里程碑已精简归档。` : "Web 渠道多会话里程碑已整理精简。",
              },
            ],
          })
        : JSON.stringify({ operations: [] });
    }
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
    const ref = /sender="([^"]+)"/.exec(xml)?.[1];
    const target = /<summary id="([^"]+)" version="(\d+)">/.exec(xml);
    const content = ref
      ? `[[person:${ref}]]在群内确认各群聊独立上下文域与长期整理方案。`
      : "Web 渠道讨论了默认上下文域短期容量与长期上下文库管理策略。";
    return JSON.stringify({
      operations: [target ? { type: "update", target: target[1], version: Number(target[2]), sources, content } : { type: "create", sources, content }],
    });
  },
};

const store = new ConversationService(model, ":memory:", 48000, 50);
const meta = { observedAt: "2026-01-01T00:00:00Z", source: "test" };
store.people.observeSpaceMember({
  space: { providerId: "qq", accountId: "bot-secret", spaceType: "group", externalId: "room-rd", displayName: "星尘研发群", ...meta },
  identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "sender-bai", displayName: "小白", ...meta },
  membership: { displayName: "小白", ...meta },
});
store.people.observeSpaceMember({
  space: { providerId: "qq", accountId: "bot-secret", spaceType: "group", externalId: "room-ops", displayName: "运维值班群", ...meta },
  identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "sender-qing", displayName: "阿青", ...meta },
  membership: { displayName: "阿青", ...meta },
});
store.people.observeIdentity({
  providerId: "qq",
  accountId: "bot-secret",
  identityType: "qq_c2c_user",
  scope: { kind: "account" },
  externalId: "user-lin",
  displayName: "小林",
  ...meta,
});

const baseSettings = store.library.settings();
store.library.configure({
  ...baseSettings,
  modelId: "test-model",
  capacity: 2,
  organizeThreshold: 16000,
  autoOrganize: false,
  planning: { ...baseSettings.planning, maxWaitMs: 3600000 },
});
store.startContext();

const webConvA = store.create("架构演进讨论");
const webConvB = store.create("接口验收清单");
await store.submit(webConvA.id, randomUUID(), "请确认统一上下文域接口与全局上下文页面布局。");
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-rd", senderId: "sender-bai", senderName: "小白", messageId: "rd-1", timestamp: new Date().toISOString(), content: "我们核对一下每个群聊独立上下文域的容量规划逻辑" },
  "收到，已记录研发群讨论。",
);
for (let i = 0; i < 100 && store.library.overview().channels.filter((c) => c.entryCount > 0).length < 2; i++) await sleep(20);

store.library.configure({
  ...store.library.settings(),
  modelId: "test-model",
  capacity: 50,
  trigger: { type: "ratio", value: 80 },
  globalOverrides: { capacity: false, trigger: false, organizeThreshold: false },
  organizeThreshold: 16000,
  autoOrganize: true,
  planning: { ...baseSettings.planning, maxWaitMs: 3600000 },
});
await store.submit(webConvA.id, randomUUID(), "补充上下文记录阅览器的交互核对。");
await store.submit(webConvB.id, randomUUID(), "核对集中设置中的全局默认策略。");
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-rd", senderId: "sender-bai", senderName: "小白", messageId: "rd-2", timestamp: new Date().toISOString(), content: "研发群跟进第二阶段联调安排" },
  "已同步至活跃短期上下文。",
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-ops", senderId: "sender-qing", senderName: "阿青", messageId: "ops-1", timestamp: new Date().toISOString(), content: "今晚值班巡检一切正常" },
  "已记录巡检状态。",
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "private", conversationId: "user-lin", senderId: "user-lin", senderName: "小林", messageId: "lin-1", timestamp: new Date().toISOString(), content: "私聊确认明天发布的变更说明" },
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-unlisted", senderId: "sender-anon", messageId: "un-1", timestamp: new Date().toISOString(), content: "尚未同步群资料的新增测试群消息" },
);

const extensions = new ExtensionManager(tempExtRoot, model, [webChatExtension, createQQBotExtension()], new LogService(100, () => {}));
await extensions.install("qq-bot");

const app = createStardustServer({
  setupService: { getInitializationState: () => ({ initialized: true }), getSetupConfig: () => ({ web: { title: "Stardust" } }) },
  extensionManager: extensions,
  modelService: model,
  conversationService: store,
});
app.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${app.address().port}/#/model/context`));
