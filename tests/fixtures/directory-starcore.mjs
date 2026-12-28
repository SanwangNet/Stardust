export function directoryStarcore(hooks = {}) {
  const syncedAt = "2026-12-01T12:00:00.000Z";
  const details = {
    groupInfo: { state: "available", syncedAt, payload: { name: "城市观测小组", memberCount: 28, description: "记录城市街区与公共空间。" } },
    groupBot: { state: "available", syncedAt, payload: { role: "成员", inGroup: true } },
    groupMembers: { state: "available", syncedAt, payload: { count: 2 } },
  };
  const members = [
    { id: "observed", externalId: "observed-member", identityType: "room_member", name: "周以宁" },
    { id: "unobserved", externalId: "unobserved-member", identityType: "room_member", name: "许季" },
  ];
  return {
    manifest: { id: "orbit-directory", name: "Orbit", version: "1", description: "Directory test fixture",
      fields: [{ key: "account", env: "ORBIT_ACCOUNT", label: "Account", required: true }],
      directory: { providerId: "orbit", accountField: "account", avatar: true, spaceTypes: ["group"], members: true },
      services: [{ service: "channel", permissions: ["directory_portrait"] }] },
    bindings: {
      directoryCache: async (_read, account, space, page) => account !== "fixture-bot" || space.externalId !== "fixture-group" ? {} : {
        details, ...(page ? { members: members.slice(page.offset, page.offset + page.limit) } : {}),
      },
      createInstance(ctx) {
        hooks.context?.(ctx);
        return {
          start() { ctx.setRuntimeState("running"); },
          stop() {},
          directory: {
            refreshAvatar: identity => hooks.refreshAvatar?.(ctx, identity) ?? false,
            refreshSpace: async () => ({ state: "available", details }),
          },
        };
      },
    },
  };
}
