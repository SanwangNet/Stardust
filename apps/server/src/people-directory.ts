export type DirectoryIdentity = {
  identityType: string;
  externalId: string;
  spaceExternalId?: string;
  spaceType?: string;
};

export type DirectorySpace = { externalId: string; spaceType: string };
export type DirectoryState = "unverified" | "available" | "restricted" | "unrecognized" | "unavailable" | "cooldown";
export type DirectoryRecord = { state: DirectoryState; syncedAt: string | null; payload: Record<string, unknown> };
export type DirectoryDetails = { groupInfo: DirectoryRecord; groupBot: DirectoryRecord; groupMembers: DirectoryRecord };
export type DirectoryMember = { id: string; identityType: string; externalId: string; name?: string; card?: string; role?: string; isBot?: boolean };
export type DirectoryDeclaration = {
  providerId: string;
  accountField: string;
  avatar?: boolean;
  spaceTypes?: readonly string[];
  members?: boolean;
  refreshMember?: boolean;
};

export type DirectoryCacheReader = (read: (name: string) => Promise<Uint8Array | undefined>,
  accountId: string, space: DirectorySpace, page?: { limit: number; offset: number }) =>
  Promise<{ details?: DirectoryDetails; members?: DirectoryMember[] }>;

export type DirectoryProvider = {
  refreshAvatar?(identity: DirectoryIdentity): boolean | Promise<boolean>;
  refreshSpace?(space: DirectorySpace, memberId?: string): Promise<{ state: DirectoryState; details?: DirectoryDetails }>;
  members?(space: DirectorySpace, limit: number, offset: number): Promise<DirectoryMember[]>;
  importLegacy?(input: LegacyDirectoryData): Promise<void>;
};

export type LegacyDirectoryData = {
  portraits: Record<string, unknown>[];
  spaces: { space: DirectorySpace; cache: Record<string, unknown>[]; members: Record<string, unknown>[] }[];
};

export type PublishDirectoryPortrait = (identity: DirectoryIdentity, body: Uint8Array, observedIdentityId: string) => Promise<boolean>;
export type ResolveDirectoryIdentity = (identity: DirectoryIdentity) => Promise<string | undefined>;

export function directoryText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (text && Buffer.byteLength(text) <= limit && !/[\u0000-\u001f\u007f]/u.test(text)) return text;
}
