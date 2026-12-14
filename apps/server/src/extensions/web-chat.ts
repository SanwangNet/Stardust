import type { StarcoreDefinition } from "../starcore.js";
import { webContextDeclaration } from "../starcore-flow.js";

/** The Web transport is hosted by the Core HTTP server; Core owns its conversations and session security. */
export const webChatExtension: StarcoreDefinition = {
  flow: webContextDeclaration("1.0.0"),
  manifest: {
    id: "web-chat",
    name: "Web 对话",
    version: "1.0.0",
    contractVersion: 1,
    builtin: true,
    description: "通过 Web 与星尘对话。内置星核，不可卸载。",
    fields: [],
    capabilities: {
      channel: {
        id: "channel:web-chat:web",
        channelId: "web",
        name: "Web 对话渠道",
        description: "提供本机/受控浏览器 Web 对话入口与流式活动通知。",
      },
      skills: [],
      prompts: [],
    },
    context: {
      channelId: "web",
      displayName: "Web",
      scopeStrategy: "channel",
      shortTermCapacity: 50,
      synthesisTriggerRatio: 80,
      longTermCapacity: 16000,
    },
    managementPages: [
      { pageId: "prompt", pageKind: "web-prompt", title: "提示词", description: "配置 Web 渠道的提示词。" },
      { pageId: "tools", pageKind: "web-tools", title: "Tool", description: "管理此渠道可以使用的 Tool。" },
      { pageId: "skills", pageKind: "skills", title: "Skill", description: "查看 Web 对话可用的 Skill。" },
      { pageId: "config", pageKind: "config", title: "星核状态", description: "启用或停用 Web 对话星核。" },
    ],
    storage: [
      { directory: "attachments", operations: ["list", "read", "write"], description: "读取与保存对话附件" },
      { directory: "resources", operations: ["list", "read"], description: "读取用户共享资源" },
    ],
  },
};

export const webChatStarcore = webChatExtension;
