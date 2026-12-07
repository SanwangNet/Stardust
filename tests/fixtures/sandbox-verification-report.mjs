import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_SANDBOX_BASE_IMAGE } from "../../apps/server/dist/sandbox-runtime.js";

const SCENARIO_SPECS = [
  ["A", "开发环境与持久工程"],
  ["B", "超时控制与脱离进程树清理"],
  ["C", "内存与进程限额保护"],
  ["D", "冻结与恢复"],
  ["E", "停止、再启动与重建持久性"],
  ["F", "网络隔离"],
  ["G", "Storage 只读挂载与授权撤销收敛"],
  ["H", "重启发现与残留清理"],
];

export function createAllEightScenarios(failId = null) {
  return SCENARIO_SPECS.map(([id, name]) => ({
    id,
    name,
    passed: id !== failId,
    durationMs: 120,
    summary: id === failId ? "模拟自检失败" : `${name} 验收通过`,
    ...(id === failId ? { error: "SIMULATED_SCENARIO_FAILURE" } : {}),
  }));
}

export function buildContractVerificationReport(capabilities, overrides = {}) {
  const baseImage = overrides.baseImage ?? capabilities?.baseImageName ?? DEFAULT_SANDBOX_BASE_IMAGE;
  const baseImageId =
    overrides.baseImageId !== undefined ? overrides.baseImageId : (capabilities?.baseImageId ?? null);
  const podmanVersion = overrides.podmanVersion ?? capabilities?.podmanVersion ?? "5.4.0";
  const dedicatedVolumeMounted = Boolean(capabilities?.diskProtection?.dedicatedVolumeMounted);

  const defaultIdentity = {
    installationId: overrides.installationId ?? null,
    baseImageId,
    podmanVersion,
    runtimeUid: capabilities?.runtimeUser?.uid ?? null,
    subuidRange: overrides.subuidRange ?? "100000-165535",
    subgidRange: overrides.subgidRange ?? "100000-165535",
    storageDriver: capabilities?.storageDriver ?? "overlay",
    cgroupVersion: capabilities?.cgroupVersion ?? "v2",
    storageMode:
      overrides.storageMode ?? (dedicatedVolumeMounted ? "existing_mount" : "system_disk"),
    graphRootDev: overrides.graphRootDev ?? null,
  };

  return {
    format: 1,
    verifiedAt: overrides.verifiedAt ?? new Date().toISOString(),
    bootId: overrides.bootId ?? "boot-s1-test-uuid",
    platform: overrides.platform ?? "linux",
    arch: overrides.arch ?? "x64",
    podmanVersion,
    baseImage,
    baseImageId,
    baseImageSizeBytes:
      overrides.baseImageSizeBytes ?? capabilities?.baseImageSizeBytes ?? 200_000_000,
    overallPassed: overrides.overallPassed ?? true,
    environmentIdentity:
      overrides.environmentIdentity === null
        ? undefined
        : {
            ...defaultIdentity,
            ...(overrides.environmentIdentity ?? {}),
          },
    capabilities,
    scenarios: overrides.scenarios ?? createAllEightScenarios(overrides.failScenarioId ?? null),
  };
}

export function writeMockVerificationReport(reportPath, capabilities, overrides = {}) {
  const mode = overrides.fileMode ?? 0o600;
  mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
  const report = buildContractVerificationReport(capabilities, overrides);
  writeFileSync(reportPath, JSON.stringify(report), { mode });
  chmodSync(reportPath, mode);
  return report;
}
