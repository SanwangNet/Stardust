import type {
  ChannelSendResult,
  MessageTarget,
  ToolCapabilityBinding,
  ToolCapabilityDeclaration,
} from "../starcore.js";

export interface QQMessageTargetBridge {
  listTargets(generationId?: string): MessageTarget[];
  send(
    generationId: string | undefined,
    target: string,
    content: string,
    signal: AbortSignal,
  ): Promise<ChannelSendResult>;
}

export const qqSendMessageToolDeclaration: ToolCapabilityDeclaration = {
  id: "send_message",
  name: "send_message",
  title: "主动发送 QQ 消息",
  legacyExtensionId: "send-message",
  defaultEnabled: false,
  description: "向已知渠道目标发送一条文本；必须使用提供的目标引用。",
  parameters: {
    type: "object",
    properties: {
      channel: { type: "string", enum: ["qq-bot"] },
      target: { type: "string" },
      content: { type: "string", minLength: 1, maxLength: 1500 },
    },
    required: ["channel", "target", "content"],
    additionalProperties: false,
  },
};

export function createQQSendMessageToolBinding(
  bridge: QQMessageTargetBridge,
): ToolCapabilityBinding {
  return {
    id: "send_message",
    name: "send_message",
    validate(input) {
      if (!input || typeof input !== "object" || Array.isArray(input)) return null;
      const data = input as Record<string, unknown>;
      if (
        Object.keys(data).length !== 3 ||
        data.channel !== "qq-bot" ||
        typeof data.target !== "string" ||
        !/^[0-9a-f-]{36}$/.test(data.target) ||
        typeof data.content !== "string" ||
        !data.content.trim() ||
        Array.from(data.content).length > 1500 ||
        Buffer.byteLength(data.content, "utf8") > 6000
      ) {
        return null;
      }
      return { channel: data.channel, target: data.target, content: data.content };
    },
    prepare(input, context) {
      const channel = input.channel as string;
      const target = input.target as string;
      const content = input.content as string;
      const targets = bridge.listTargets(context.generationId);
      const selected = targets.find(
        item => item.id === target && Date.parse(item.expiresAt) > Date.now(),
      );
      if (!selected) return { error: "TARGET_UNAVAILABLE" };
      if (targets.filter(item => item.scope === selected.scope).length !== 1) {
        return { error: "TARGET_AMBIGUOUS" };
      }
      return {
        approval: {
          operation: "主动发送文本",
          targetDescription: selected.description,
          channel,
          content,
          risk: "将向所选渠道发送真实消息；平台可能拒绝，网络中断时发送结果可能未知。",
          expiresAt: selected.expiresAt,
        },
      };
    },
    execute(input, context) {
      return bridge.send(
        context.generationId,
        input.target as string,
        input.content as string,
        context.signal,
      );
    },
    buildInvocationHint(context) {
      const allTargets = bridge.listTargets(context.generationId);
      const filtered =
        context.targetRef === undefined
          ? allTargets
          : allTargets.filter(item => item.id === context.targetRef);
      if (!filtered.length) return undefined;
      return `以下是已知的可用消息渠道及目标引用。仅可使用这些引用；同类型多个目标无法明确区分时必须询问用户，不可猜测。\n${JSON.stringify([{ channel: "qq-bot", targets: filtered }])}`;
    },
  };
}
