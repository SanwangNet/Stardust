// Isolated in-memory fixture for visual checks; it never opens the user's database.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ConversationService } from "../../apps/server/dist/conversation.js";
import { createStardustServer } from "../../apps/server/dist/app.js";
import { ExtensionManager } from "../../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../../apps/server/dist/extensions/web-chat.js";
import { createQQBotExtension } from "../../apps/server/dist/extensions/qq-bot.js";

const model = {
  getConfig: () => ({ baseUrl: "https://example.test/v1", modelId: "test-model", timeoutMs: 30000, stream: false, keyConfigured: true }),
  chatContext: async () => "已记录，我们按渠道与上下文域方案继续推进。",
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
                content: ref ? `[[person:${ref}]]确认群聊上下文域与里程碑已收尾。` : "Web 渠道多会话里程碑已整理精简。",
              },
            ],
          })
        : JSON.stringify({ operations: [] });
    }
    const sources = [...xml.matchAll(/<message\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
    const ref = /sender="([^"]+)"/.exec(xml)?.[1];
    const target = /<summary id="([^"]+)" version="(\d+)">/.exec(xml);
    const content = ref
      ? `[[person:${ref}]]在群内讨论上下文域独立容量、整理阈值与长期经历演进方案。`
      : "Web 渠道讨论了多会话共享容量与长期上下文库管理策略。";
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
store.people.observeSpaceMember({
  space: { providerId: "qq", accountId: "bot-secret", spaceType: "group", externalId: "room-fe", displayName: "前端体验群", ...meta },
  identity: { identityType: "qq_group_member", scopeKind: "space", externalId: "sender-mu", displayName: "小沐", ...meta },
  membership: { displayName: "小沐", ...meta },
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

store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 2, organizeThreshold: 16000, autoOrganize: false });
store.startContext();

const webConvA = store.create("架构演进讨论");
const webConvB = store.create("接口验收清单");
await store.submit(webConvA.id, randomUUID(), "请确认渠道上下文与上下文域的层级关系。");
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-rd", senderId: "sender-bai", senderName: "小白", messageId: "rd-1", timestamp: new Date().toISOString(), content: "我们核对一下各群独立上下文域的容量和阈值" },
  "收到，已记录研发群上下文域计划。",
);
for (let i = 0; i < 100 && store.library.overview().scopes.filter((s) => s.entryCount > 0).length < 2; i++) await sleep(20);

store.library.configure({ ...store.library.settings(), modelId: "test-model", capacity: 50, organizeThreshold: 16000, autoOrganize: true });
await store.submit(webConvA.id, randomUUID(), "补充上下文记录阅览器的状态区分说明。");
await store.submit(webConvB.id, randomUUID(), "核对手动整理与阈值覆盖接口。");
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-ops", senderId: "sender-qing", senderName: "阿青", messageId: "ops-1", timestamp: new Date().toISOString(), content: "今晚值班巡检一切正常" },
  "已记录巡检状态。",
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "private", conversationId: "user-lin", senderId: "user-lin", senderName: "小林", messageId: "lin-1", timestamp: new Date().toISOString(), content: "私聊确认明天发布的变更说明" },
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-fe", senderId: "sender-mu", senderName: "小沐", messageId: "fe-1", timestamp: new Date().toISOString(), content: "全局上下文卡片样式已对齐重构前层级" },
);
store.recordQQ(
  { channelId: "qq-bot", identityAccountId: "bot-secret", conversationType: "group", conversationId: "room-unlisted", senderId: "sender-anon", messageId: "un-1", timestamp: new Date().toISOString(), content: "尚未同步群资料的新增测试群消息" },
);

const extensions = new ExtensionManager(process.cwd(), model, [webChatExtension, createQQBotExtension()]);
const app = createStardustServer({
  setupService: { getInitializationState: () => ({ initialized: true }), getSetupConfig: () => ({ web: { title: "Stardust" } }) },
  extensionManager: {
    restore: async () => {},
    shutdown: async () => {},
    availableTools: () => [],
    availableTargets: () => [],
    channelContextContracts: () =>
      extensions.channelContextContracts().map((item) => (item.channelId === "qq-bot" ? { ...item, installed: true } : item)),
  },
  modelService: model,
  conversationService: store,
});
app.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${app.address().port}/#/model/context`));
