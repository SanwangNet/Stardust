import type { QQBotInboundMessage } from "@tencent-connect/qqbot-nodejs";

export type QQProfileObservation = {
  avatarUrl?: string;
  memberOpenId?: string;
  unionOpenId?: string;
  isBot?: boolean;
};

export function platformText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const normalized = value.trim();
  if (!normalized || Buffer.byteLength(normalized) > limit || /[\u0000-\u001f\u007f]/u.test(normalized)) return;
  return normalized;
}

export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function platformId(value: unknown): string | undefined {
  const checked = platformText(value, 1024);
  return checked === value ? checked : undefined;
}

export function readQQAuthor(message: QQBotInboundMessage) {
  const author = message.author;
  const raw = objectValue(message.raw?.author);
  const memberOpenId = message.kind === "group" ? platformId(raw.member_openid) ?? platformId(author?.id) : undefined;
  const name = platformText(author?.name, 512) ?? platformText(raw.nickname, 512)
    ?? platformText(raw.username, 512) ?? platformText(message.senderName, 512);
  const rawId = message.kind === "group" ? raw.member_openid : raw.user_openid;
  const id = platformId(author?.id) ?? platformId(rawId) ?? platformId(message.senderId);
  const isBot = author?.isBot ?? (typeof raw.bot === "boolean" ? raw.bot : message.senderIsBot);
  return {
    id, name, card: platformText(raw.member_nick, 512) ?? platformText(raw.member_nickname, 512) ?? platformText(raw.card, 512),
    role: platformText(raw.role, 128) ?? platformText(raw.member_role, 128),
    profile: {
      avatarUrl: platformText(author?.avatar, 2048) ?? platformText(raw.avatar, 2048),
      memberOpenId,
      unionOpenId: platformId(raw.union_openid),
      isBot: typeof isBot === "boolean" ? isBot : undefined,
    } satisfies QQProfileObservation,
  };
}
