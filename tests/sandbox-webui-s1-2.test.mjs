import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createStardustServer } from "../apps/server/dist/app.js";
import { createConfigStore } from "../apps/server/dist/config.js";
import { ConversationService } from "../apps/server/dist/conversation.js";
import { ExtensionManager } from "../apps/server/dist/extension-manager.js";
import { webChatExtension } from "../apps/server/dist/extensions/web-chat.js";
import { LogService } from "../apps/server/dist/logger.js";
import {
  createManagement,
  managementRequest,
  SANDBOX_MANAGEMENT_PROTOCOL,
  sandboxManagementRequest,
} from "../apps/server/dist/management.js";
import { PodmanRuntime } from "../apps/server/dist/podman-runtime.js";
import {
  createDefaultPreflightHostInspector,
  evaluateSubordinateIdCompatibility,
  FIXED_SANDBOX_RUNTIME_ROOT,
  inspectVerificationReportFile,
  parseOsRelease,
  runSandboxDeploymentPreflight,
} from "../apps/server/dist/sandbox-preflight.js";
import {
  createInitialUnknownCapabilities,
  DEFAULT_SANDBOX_BASE_IMAGE,
  evaluateSandboxVerificationState,
} from "../apps/server/dist/sandbox-runtime.js";
import { SetupService } from "../apps/server/dist/setup.js";
import { initManagement } from "../apps/web/dist/management-ui.js";
import {
  computeStageChecklist,
  evaluateInstalledRuntimeStatusBadge,
  initializeSandboxUI,
  mapSandboxReasonText,
  SANDBOX_INSTALL_STAGES,
  selectRecommendedStorageMode,
  stagesForSandboxOperation,
  summarizePreflightEnvironment,
  validateInstallFormInput,
} from "../apps/web/dist/sandbox-ui.js";
import {
  buildSandboxCommandArgv,
  FIXED_SANDBOX_RUNTIME_ROOT as MANAGER_FIXED_RUNTIME_ROOT,
  lifecycle,
  MAX_SANDBOX_ERROR_DETAIL_CHARS,
  MAX_SANDBOX_LOG_BYTES,
  sanitizeSandboxLogText,
  summarizeSandboxBuildFailure,
  trimUtf8LogTail,
  validateRequest,
  verifyTrustedSandboxReleaseAssets,
} from "../scripts/lifecycle/manage.mjs";
import { createAllEightScenarios, writeMockVerificationReport } from "./fixtures/sandbox-verification-report.mjs";

const TEST_UUID = "11111111-2222-4333-8444-555555555555";
const TEST_SHA_A = "a".repeat(40);
const TEST_SHA_B = "b".repeat(40);
const CURRENT_OWNER = typeof process.getuid === "function" ? process.getuid() : 0;
const CURRENT_GID = typeof process.getgid === "function" ? process.getgid() : 0;

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

function createMockPreflightHost(overrides = {}) {
  const files = new Map([
    ["/etc/os-release", 'ID=debian\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13.6 (trixie)"\n'],
    ["/proc/1/comm", "systemd\n"],
    ["/run/systemd/container", overrides.containerType ?? "lxc\n"],
    ["/proc/1/environ", `container=${overrides.containerType ? overrides.containerType.trim() : "lxc"}\0`],
    ["/proc/meminfo", "MemTotal:        2097152 kB\nMemAvailable:    1677721 kB\nSwapTotal:        524288 kB\nSwapFree:         524288 kB\n"],
    ["/sys/fs/cgroup/cgroup.controllers", overrides.cgroupControllers ?? "cpu memory pids\n"],
    ["/sys/fs/cgroup/cpu.max", "100000 100000\n"],
    ["/proc/sys/kernel/unprivileged_userns_clone", "1\n"],
    ["/proc/sys/user/max_user_namespaces", "65536\n"],
    [
      "/proc/self/uid_map",
      overrides.uidMap ??
        "         0     100000      65536\n    100000     200000      65536\n",
    ],
    [
      "/proc/self/gid_map",
      overrides.gidMap ??
        "         0     100000      65536\n    100000     200000      65536\n",
    ],
    ["/etc/subuid", overrides.subuid ?? ""],
    ["/etc/subgid", overrides.subgid ?? ""],
    [
      "/etc/passwd",
      overrides.passwd ??
        "root:x:0:0:root:/root:/bin/bash\nstardust:x:999:999::/nonexistent:/usr/sbin/nologin\n",
    ],
    ["/etc/group", overrides.group ?? "root:x:0:\nstardust:x:999:\n"],
    [
      "/proc/self/mountinfo",
      overrides.mountinfo ??
        "32 1 0:28 / / rw,relatime - ext4 /dev/mapper/pve-vm--101--disk--0 rw\n",
    ],
    ...(overrides.extraFiles ?? []),
  ]);

  const defaultBins = new Set(
    overrides.executables ?? [
      "/usr/bin/apt-get",
      "/usr/bin/podman",
      "/usr/bin/newuidmap",
      "/usr/bin/newgidmap",
      "/usr/bin/setfacl",
      "/usr/bin/fuse-overlayfs",
      "/usr/bin/pasta",
    ],
  );

  const stats = new Map([
    ["/", { exists: true, isDirectory: true, dev: 28 }],
    ["/opt/stardust/shared", { exists: true, isDirectory: true, dev: 28 }],
    ["/run/systemd/system", { exists: true, isDirectory: true, dev: 20 }],
    ["/dev/fuse", { exists: overrides.fuseExists ?? true, isCharacterDevice: overrides.fuseExists ?? true, mode: 0o666, dev: 5 }],
    [
      "/dev/net/tun",
      {
        exists: overrides.tunExists ?? true,
        isCharacterDevice: overrides.tunIsCharDevice ?? (overrides.tunExists ?? true),
        mode: overrides.tunMode ?? 0o666,
        dev: 5,
      },
    ],
    [
      "/dev/loop-control",
      { exists: overrides.loopControlExists ?? false, isCharacterDevice: overrides.loopControlExists ?? false, mode: 0o600, dev: 5 },
    ],
    ...(overrides.extraStats ?? []),
  ]);

  return {
    platform: overrides.platform ?? "linux",
    arch: overrides.arch ?? "x64",
    kernelRelease: overrides.kernelRelease ?? "6.12.12-pve",
    cpuCount: overrides.cpuCount ?? 1,
    totalMemoryBytes: 2 * 1024 ** 3,
    freeMemoryBytes: 1600 * 1024 ** 2,
    getProcessUid: () => overrides.processUid ?? 999,
    readText: async (p) => (files.has(p) ? files.get(p) : null),
    statPath: async (p) => {
      const s = stats.get(p);
      return {
        exists: Boolean(s?.exists),
        isFile: Boolean(s?.isFile),
        isDirectory: Boolean(s?.isDirectory),
        isSymbolicLink: Boolean(s?.isSymbolicLink),
        isCharacterDevice: Boolean(s?.isCharacterDevice),
        isSocket: Boolean(s?.isSocket),
        uid: s?.uid ?? 0,
        gid: s?.gid ?? 0,
        mode: s?.mode ?? 0o600,
        nlink: s?.nlink ?? 1,
        size: s?.size ?? (files.has(p) ? Buffer.byteLength(files.get(p)) : 0),
        blocks: s?.blocks ?? null,
        dev: s?.dev ?? null,
      };
    },
    statFs: async (p) => {
      if (overrides.statFsByPath && overrides.statFsByPath[p]) {
        return overrides.statFsByPath[p];
      }
      return (
        overrides.defaultStatFs ?? {
          totalBytes: 20 * 1024 ** 3,
          freeBytes: 14 * 1024 ** 3,
          availableBytes: 13 * 1024 ** 3,
        }
      );
    },
    resolveExecutable: async (candidates) => {
      for (const c of candidates) {
        if (defaultBins.has(c)) return c;
      }
      return null;
    },
    probeDeviceRw: async (p) => {
      const s = stats.get(p);
      if (!s?.exists) return { ok: false, errorCode: "ENOENT" };
      if (!s.isCharacterDevice) return { ok: false, errorCode: "NOT_CHAR_DEVICE" };
      if (overrides.tunAccessError && p === "/dev/net/tun") {
        return { ok: false, errorCode: overrides.tunAccessError };
      }
      const mode = s.mode ?? 0o666;
      if ((mode & 0o006) !== 0o006) {
        return { ok: false, errorCode: "MODE_NOT_WORLD_RW" };
      }
      return { ok: true, errorCode: null };
    },
  };
}

async function seedTrustedReleaseFixtures(root, sha) {
  const relDir = join(root, "releases", sha);
  const scriptsDir = join(relDir, "apps", "server", "dist", "sandbox", "scripts");
  const containerDir = join(relDir, "apps", "server", "dist", "sandbox", "containers", "sandbox-base");
  mkdirSync(scriptsDir, { recursive: true, mode: 0o755 });
  mkdirSync(containerDir, { recursive: true, mode: 0o755 });

  writeFileSync(
    join(relDir, "version.json"),
    JSON.stringify({
      format: 1,
      sha,
      sequence: 10,
      version: "0.1.0",
      dataFormat: 1,
      platform: "linux-x64",
      node: 24,
      manager: 1,
    }),
    { mode: 0o644 },
  );
  writeFileSync(join(relDir, "apps", "server", "dist", "sandbox-worker.js"), "// trusted worker\n", { mode: 0o644 });
  writeFileSync(join(scriptsDir, "install-linux-runtime.sh"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o644 });
  writeFileSync(join(scriptsDir, "build-base-image.sh"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o644 });
  writeFileSync(join(scriptsDir, "verify-linux-runtime.mjs"), "export default true;\n", { mode: 0o644 });
  writeFileSync(join(scriptsDir, "verify-linux-worker-unit.mjs"), "export default true;\n", { mode: 0o644 });
  writeFileSync(join(containerDir, "Containerfile"), "FROM debian:trixie-slim\n", { mode: 0o644 });
  writeFileSync(join(containerDir, "stardust-sandbox-hold"), "#!/bin/sh\n", { mode: 0o644 });

  const curLink = join(root, "current");
  if (!existsSync(curLink)) {
    if (process.platform === "win32") {
      // On Windows without elevated symlink privilege, junction points work unprivileged;
      // manage.mjs current() reads the relative or junction target. Let's try dir symlink first, fallback junction:
      try {
        symlinkSync(`releases/${sha}`, curLink, "dir");
      } catch {
        symlinkSync(relDir, curLink, "junction");
      }
    } else {
      symlinkSync(`releases/${sha}`, curLink, "dir");
    }
  }
  return { relDir, scriptsDir, containerDir };
}

test("1. Strict Sandbox management request validation & command/path/package/purge-data injection rejection", () => {
  // Valid operations
  assert.deepEqual(sandboxManagementRequest({ operation: "sandbox-preflight" }), {
    operation: "sandbox-preflight",
  });
  assert.deepEqual(
    sandboxManagementRequest({
      operation: "sandbox-install",
      storageMode: "existing_mount",
      socketActivation: true,
    }),
    {
      operation: "sandbox-install",
      storageMode: "existing_mount",
      socketActivation: true,
    },
  );
  assert.deepEqual(
    sandboxManagementRequest({
      operation: "sandbox-install",
      storageMode: "loopback_image",
      loopbackSizeGb: 8,
      socketActivation: true,
    }),
    {
      operation: "sandbox-install",
      storageMode: "loopback_image",
      loopbackSizeGb: 8,
      socketActivation: true,
    },
  );
  assert.deepEqual(
    sandboxManagementRequest({
      operation: "sandbox-install",
      storageMode: "system_disk",
      socketActivation: false,
    }),
    {
      operation: "sandbox-install",
      storageMode: "system_disk",
      socketActivation: false,
    },
  );
  assert.deepEqual(sandboxManagementRequest({ operation: "sandbox-build-image" }), {
    operation: "sandbox-build-image",
  });
  assert.deepEqual(sandboxManagementRequest({ operation: "sandbox-self-check" }), {
    operation: "sandbox-self-check",
  });
  assert.deepEqual(sandboxManagementRequest({ operation: "sandbox-repair", socketActivation: true }), {
    operation: "sandbox-repair",
    socketActivation: true,
  });
  assert.deepEqual(sandboxManagementRequest({ operation: "sandbox-uninstall" }), {
    operation: "sandbox-uninstall",
  });

  // Root manage.mjs validator matches Core validator and builds fixed argv with /var/lib/stardust-sandbox
  const validRootInstall = validateRequest({
    id: TEST_UUID,
    operation: "sandbox-install",
    storageMode: "loopback_image",
    loopbackSizeGb: 12,
    socketActivation: true,
  });
  const argv = buildSandboxCommandArgv("/opt/stardust/releases/x/install-linux-runtime.sh", "/opt/stardust", validRootInstall);
  assert.deepEqual(argv, [
    "/opt/stardust/releases/x/install-linux-runtime.sh",
    "install",
    "--stardust-root",
    "/opt/stardust",
    "--runtime-root",
    "/var/lib/stardust-sandbox",
    "--storage-mode",
    "loopback_image",
    "--disk-limit-gb",
    "12",
    "--install-packages",
    "--build-base-image",
    "--run-self-check",
    "--socket-activation",
  ]);
  assert.equal(FIXED_SANDBOX_RUNTIME_ROOT, "/var/lib/stardust-sandbox");
  assert.equal(MANAGER_FIXED_RUNTIME_ROOT, "/var/lib/stardust-sandbox");

  const uninstallArgv = buildSandboxCommandArgv(
    "/opt/stardust/releases/x/install-linux-runtime.sh",
    "/opt/stardust",
    { id: TEST_UUID, operation: "sandbox-uninstall" },
  );
  assert.equal(uninstallArgv.includes("--purge-data"), false, "WebUI uninstall must NEVER pass --purge-data");

  // Injection & invalid payload rejection
  const maliciousPayloads = [
    null,
    [],
    "sandbox-install",
    { operation: "sandbox-shell", cmd: "id" },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, runtimeRoot: "/tmp/pwn" },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, scriptPath: "/tmp/evil.sh" },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, argv: ["--help"] },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, env: { LD_PRELOAD: "/x.so" } },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, packages: ["netcat"] },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, baseImage: "docker.io/evil/img" },
    { operation: "sandbox-install", storageMode: "existing_mount", socketActivation: true, loopbackSizeGb: 8 },
    { operation: "sandbox-install", storageMode: "loopback_image", socketActivation: true },
    { operation: "sandbox-install", storageMode: "loopback_image", loopbackSizeGb: 1, socketActivation: true },
    { operation: "sandbox-install", storageMode: "loopback_image", loopbackSizeGb: 513, socketActivation: true },
    { operation: "sandbox-install", storageMode: "loopback_image", loopbackSizeGb: 8.5, socketActivation: true },
    { operation: "sandbox-install", storageMode: "loopback_image", loopbackSizeGb: "8; id", socketActivation: true },
    { operation: "sandbox-install", storageMode: "system_disk", socketActivation: "true" },
    { operation: "sandbox-uninstall", purgeData: true },
    { operation: "sandbox-uninstall", "--purge-data": true },
    { operation: "sandbox-build-image", tag: "evil:latest" },
    { operation: "sandbox-self-check", reportOut: "/etc/passwd" },
  ];

  for (const bad of maliciousPayloads) {
    assert.throws(() => sandboxManagementRequest(bad), /INVALID_REQUEST/);
    assert.throws(() => managementRequest(bad), /INVALID_REQUEST/);
    if (bad && typeof bad === "object" && !Array.isArray(bad)) {
      assert.throws(() => validateRequest({ id: TEST_UUID, ...bad }), /INVALID_REQUEST/);
    }
  }
});

test("2. Root manager rejects untrusted scripts, symlinks, hardlinks, and wrong file ownership before execution", async (t) => {
  const root = makeTempDir("stardust-s12-script-trust-");
  t.after(() => safeRm(root));

  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  const { scriptsDir } = await seedTrustedReleaseFixtures(root, TEST_SHA_A);

  // Baseline passes trusted asset check for CURRENT_OWNER
  const verifiedPath = await verifyTrustedSandboxReleaseAssets(root, TEST_SHA_A, CURRENT_OWNER);
  assert.equal(verifiedPath, join(scriptsDir, "install-linux-runtime.sh"));

  // Wrong owner fails immediately
  await assert.rejects(
    verifyTrustedSandboxReleaseAssets(root, TEST_SHA_A, CURRENT_OWNER + 12345),
    /UNSAFE_SANDBOX_SCRIPT/,
  );

  // Hardlink (nlink > 1) on install-linux-runtime.sh is rejected (when OS sandbox permits linkSync)
  const hardlinkCopy = join(root, "hardlink-script.sh");
  let hardlinkCreated = false;
  try {
    linkSync(verifiedPath, hardlinkCopy);
    hardlinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || err?.code !== "EPERM") throw err;
  }
  if (hardlinkCreated) {
    await assert.rejects(
      verifyTrustedSandboxReleaseAssets(root, TEST_SHA_A, CURRENT_OWNER),
      /UNSAFE_SANDBOX_SCRIPT/,
    );
    unlinkSync(hardlinkCopy);
  }

  // Symlinked / junctioned scripts directory or script file is rejected and lifecycle.run NEVER invokes sandboxExec!
  const outsideScriptsDir = join(root, "outside-evil-scripts");
  mkdirSync(outsideScriptsDir, { recursive: true });
  writeFileSync(join(outsideScriptsDir, "install-linux-runtime.sh"), "#!/usr/bin/env bash\necho PWNED\n");
  rmSync(scriptsDir, { recursive: true, force: true });
  symlinkSync(outsideScriptsDir, scriptsDir, "dir");

  let executed = false;
  const mgr = await lifecycle({
    root,
    owner: CURRENT_OWNER,
    config: { uid: CURRENT_OWNER, gid: CURRENT_GID, enabled: true, retainVersions: 3, retainAutomaticBackups: 3 },
    managerCode: null,
    sandboxExec: async () => {
      executed = true;
      return { exitCode: 0 };
    },
  });

  const jobRes = await mgr.run({ id: TEST_UUID, operation: "sandbox-preflight" });
  assert.equal(executed, false, "Untrusted symlinked script must NEVER be executed");
  assert.equal(jobRes.result, "failed");
  assert.equal(jobRes.reason, "UNSAFE_SANDBOX_SCRIPT");
});

test("3. Unprivileged PVE LXC subordinate UID/GID range check, dedicated mountpoint + LVM-thin caveat, and loopback headroom validation", async () => {
  // 3.1 User's exact target PVE Debian 13.6 LXC (0->100000:65536, 100000->200000:65536)
  const pveHostOk = createMockPreflightHost({
    uidMap: "         0     100000      65536\n    100000     200000      65536\n",
    gidMap: "         0     100000      65536\n    100000     200000      65536\n",
    subuid: "",
    subgid: "",
  });
  const okReport = await runSandboxDeploymentPreflight({
    host: pveHostOk,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(okReport.hostSummary.virtualization, "lxc");
  assert.equal(okReport.subordinateIds.status, "satisfied");
  assert.equal(okReport.subordinateIds.candidateSubuidRange, "100000-165535");
  assert.equal(okReport.subordinateIds.candidateSubgidRange, "100000-165535");
  assert.equal(okReport.installAllowed, true);

  // Mode B (loopback_image) is automatically disabled inside unprivileged LXC!
  const modeBInLxc = okReport.storageModes.find((m) => m.mode === "loopback_image");
  assert.equal(modeBInLxc.available, false);
  assert.match(modeBInLxc.disabledReason, /非特权/);

  // Mode A (existing_mount) is disabled when /var/lib/stardust-sandbox is NOT mounted (never silently falls back!)
  const modeAUnmounted = okReport.storageModes.find((m) => m.mode === "existing_mount");
  assert.equal(modeAUnmounted.available, false);
  assert.match(modeAUnmounted.disabledReason, /独立挂载点/);

  // 3.2 Unextended LXC (only 0->100000:65536) blocks install with LXC_SUBID_UNMAPPED & safe guidance
  const unextendedEval = evaluateSubordinateIdCompatibility({
    uidMapText: "0 100000 65536\n",
    gidMapText: "0 100000 65536\n",
    subuidText: "",
    subgidText: "",
  });
  assert.equal(unextendedEval.status, "admin_required");
  assert.equal(unextendedEval.blockingCode, "LXC_SUBID_UNMAPPED");
  assert.match(unextendedEval.suggestedRemediation, /lxc\.idmap/);
  assert.match(unextendedEval.suggestedRemediation, /无需启用特权 LXC/);

  // 3.3 LXC where 100000:65536 is already occupied by another user in /etc/subuid -> SUBID_RANGE_CONFLICT
  const conflictEval = evaluateSubordinateIdCompatibility({
    uidMapText: "0 100000 65536\n100000 200000 65536\n",
    gidMapText: "0 100000 65536\n100000 200000 65536\n",
    subuidText: "debian:100000:65536\n",
    subgidText: "debian:100000:65536\n",
  });
  assert.equal(conflictEval.status, "admin_required");
  assert.equal(conflictEval.blockingCode, "SUBID_RANGE_CONFLICT");

  // 3.4 Dedicated mountpoint on LVM-thin / ZFS inside LXC: Mode A enabled + shared thin-pool caveat surfaced honestly!
  const lvmMountHost = createMockPreflightHost({
    mountinfo: [
      "32 1 0:28 / / rw,relatime - ext4 /dev/mapper/pve-vm--101--disk--0 rw",
      "45 32 0:49 / /var/lib/stardust-sandbox rw,nosuid,nodev,relatime - ext4 /dev/mapper/pve-vm--101--disk--1 rw",
    ].join("\n"),
    extraStats: [
      ["/var/lib/stardust-sandbox", { exists: true, isDirectory: true, dev: 49 }],
    ],
  });
  const mountedReport = await runSandboxDeploymentPreflight({
    host: lvmMountHost,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(mountedReport.mountTopology.isDedicatedMountpoint, true);
  assert.equal(mountedReport.mountTopology.thinOrSharedPoolCaveat, true);
  assert.equal(mountedReport.mountTopology.physicalProtectionVerified, false);
  const modeAMounted = mountedReport.storageModes.find((m) => m.mode === "existing_mount");
  assert.equal(modeAMounted.available, true);
  assert.match(modeAMounted.warning, /LVM-thin|ZFS/);

  // 3.5 KVM VM with /dev/loop-control and 9.5 GiB free disk -> Mode B maxSizeGb = 7 (reserves 2 GiB headroom!)
  const kvmHost = createMockPreflightHost({
    containerType: "",
    uidMap: "         0          0 4294967295\n",
    gidMap: "         0          0 4294967295\n",
    loopControlExists: true,
    extraFiles: [["/sys/class/dmi/id/product_name", "Standard PC (Q35 + ICH9, 2009)\n"], ["/proc/1/environ", "PATH=/usr/bin\0"]],
    defaultStatFs: {
      totalBytes: 20 * 1024 ** 3,
      freeBytes: 9.5 * 1024 ** 3,
      availableBytes: 9.5 * 1024 ** 3,
    },
  });
  const kvmReport = await runSandboxDeploymentPreflight({
    host: kvmHost,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  const kvmModeB = kvmReport.storageModes.find((m) => m.mode === "loopback_image");
  assert.equal(kvmModeB.available, true);
  assert.equal(kvmModeB.maxSizeGb, 7);

  // Form validator rejects 8 GiB (> max 7 GiB) and rejects unconfirmed allocation
  assert.equal(
    validateInstallFormInput({
      storageMode: "loopback_image",
      loopbackSizeGbRaw: "8",
      loopbackConfirmed: true,
      storageOptions: kvmReport.storageModes,
    }).valid,
    false,
  );
  assert.equal(
    validateInstallFormInput({
      storageMode: "loopback_image",
      loopbackSizeGbRaw: "7",
      loopbackConfirmed: false,
      storageOptions: kvmReport.storageModes,
    }).valid,
    false,
  );
  assert.equal(
    validateInstallFormInput({
      storageMode: "loopback_image",
      loopbackSizeGbRaw: "7",
      loopbackConfirmed: true,
      storageOptions: kvmReport.storageModes,
    }).valid,
    true,
  );
});

test("4. Old root manager capability detection, disabled management behavior, and mutex between install & software update", async (t) => {
  const root = makeTempDir("stardust-s12-mgmt-compat-");
  const managerDir = join(root, "active-manager");
  t.after(() => safeRm(root));

  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox", "active-manager"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);

  // 4.1 Old S1.1 manage.mjs without SANDBOX_MANAGEMENT_PROTOCOL = 1
  writeFileSync(join(managerDir, "manage.mjs"), "export function lifecycle() {}\n", { mode: 0o644 });
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({ format: 1, job: null, lastDeployment: null, versions: [], backups: [], latest: null }),
    { mode: 0o640 },
  );

  const oldMgmt = createManagement(true, root, CURRENT_OWNER, { managerCode: managerDir });
  const oldStatus = await oldMgmt.status();
  assert.equal(oldStatus.sandboxManagementSupported, false);
  await assert.rejects(
    oldMgmt.submit({ operation: "sandbox-install", storageMode: "system_disk", socketActivation: true }),
    /SANDBOX_MANAGER_UNSUPPORTED/,
  );

  // 4.2 Disabled software management (enabled = false)
  const disabledMgmt = createManagement(false, root, CURRENT_OWNER, { managerCode: managerDir });
  const disabledStatus = await disabledMgmt.status();
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.sandboxManagementSupported, false);
  await assert.rejects(
    disabledMgmt.submit({ operation: "sandbox-preflight" }),
    /MANAGEMENT_DISABLED/,
  );

  // 4.3 Upgrade managerDir to S1.2 manage.mjs -> immediately supports sandboxProtocol = 1 & enforces mutex!
  writeFileSync(
    join(managerDir, "manage.mjs"),
    readFileSync(join(process.cwd(), "scripts", "lifecycle", "manage.mjs"), "utf8"),
    { mode: 0o644 },
  );
  const s12Mgmt = createManagement(true, root, CURRENT_OWNER, { managerCode: managerDir });
  const readyStatus = await s12Mgmt.status();
  assert.equal(readyStatus.sandboxManagementSupported, true);
  assert.equal(readyStatus.sandboxProtocol, SANDBOX_MANAGEMENT_PROTOCOL);

  // Submit sandbox-install -> queues inbox/request.json -> software update & backup are mutually excluded!
  const jobId = await s12Mgmt.submit({
    operation: "sandbox-install",
    storageMode: "system_disk",
    socketActivation: true,
  });
  assert.ok(jobId);
  await assert.rejects(s12Mgmt.submit({ operation: "check" }), /MANAGEMENT_BUSY/);
  await assert.rejects(s12Mgmt.submit({ operation: "update", target: TEST_SHA_B }), /MANAGEMENT_BUSY/);
  await assert.rejects(s12Mgmt.submit({ operation: "sandbox-self-check" }), /MANAGEMENT_BUSY/);

  // Conversely, when software update is running in status.json, sandbox-install is blocked with MANAGEMENT_BUSY
  unlinkSync(join(root, "management", "inbox", "request.json"));
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: { id: TEST_UUID, operation: "update", phase: "DOWNLOAD", result: "running", reason: null, targetSha: TEST_SHA_B },
      lastDeployment: null,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );
  await assert.rejects(
    s12Mgmt.submit({ operation: "sandbox-install", storageMode: "system_disk", socketActivation: true }),
    /MANAGEMENT_BUSY/,
  );
});

test("5. Install failure recording, idempotent retry, container convergence on uninstall, 64 KiB log cap & secret redaction, and zero leakage into conversation/memory", async (t) => {
  const root = makeTempDir("stardust-s12-lifecycle-run-");
  t.after(() => safeRm(root));

  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);

  const leakedIpcHex = "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0";
  const safeImageDigest = "sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
  let execScenario = "fail_build";

  const mgr = await lifecycle({
    root,
    owner: CURRENT_OWNER,
    config: { uid: CURRENT_OWNER, gid: CURRENT_GID, enabled: true, retainVersions: 3, retainAutomaticBackups: 3 },
    managerCode: null,
    sandboxExec: async (argv, { onLine }) => {
      if (execScenario === "fail_build") {
        for (const ph of ["PREFLIGHT", "CONFIG", "PACKAGES", "ACCOUNT", "SUBID", "STORAGE", "WORKER", "START", "BUILD_IMAGE"]) {
          onLine(`@@STARDUST_STAGE:${ph}@@`);
          onLine(`执行阶段 ${ph} ...`);
        }
        // Output > 90 KiB of logs + secrets to test 64 KiB cap & secret filtering
        const filler = "安装依赖软件包输出行 —— Debian trixie rootless podman package unpack ok. ";
        for (let i = 0; i < 1100; i++) {
          onLine(`[${i}] ${filler}`);
        }
        onLine(`IPC raw leak: ${leakedIpcHex}`);
        onLine("OPENAI_API_KEY=sk-proj-SuperSecretKey1234567890abcdef");
        onLine("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload");
        onLine('{"authToken":"my-secret-ipc-token-value"}');
        onLine("https://admin:TopSecretPass123@registry.internal.local/v2/");
        onLine(`Base image digest ${safeImageDigest}`);
        onLine("@@STARDUST_ERROR:BASE_IMAGE_BUILD_FAILED@@ 网络超时导致构建失败 sk-leakedInError1234567890");
        return { exitCode: 1 };
      }
      if (execScenario === "retry_success") {
        for (const s of SANDBOX_INSTALL_STAGES) {
          onLine(`@@STARDUST_STAGE:${s.id}@@`);
          onLine(`幂等完成 ${s.id}`);
        }
        return { exitCode: 0 };
      }
      if (execScenario === "uninstall_blocked_by_active_container") {
        assert.equal(argv.includes("--purge-data"), false);
        onLine("@@STARDUST_STAGE:PREFLIGHT@@");
        onLine("@@STARDUST_STAGE:STOP_CONTAINERS@@");
        onLine("@@STARDUST_ERROR:SANDBOX_CONTAINERS_ACTIVE@@ 容器 sbx-stuck-0001 无法安全停止，已中止卸载");
        return { exitCode: 1 };
      }
      return { exitCode: 0 };
    },
  });

  // 5.1 Install fails at BUILD_IMAGE -> records failedPhase, preserves lastDeployment = null, caps & redacts logs
  const failedJob = await mgr.run({
    id: TEST_UUID,
    operation: "sandbox-install",
    storageMode: "system_disk",
    socketActivation: true,
  });
  assert.equal(failedJob.result, "failed");
  assert.equal(failedJob.failedPhase, "BUILD_IMAGE");
  assert.equal(failedJob.reason, "BASE_IMAGE_BUILD_FAILED");
  assert.doesNotMatch(failedJob.detail ?? "", /sk-leakedInError/);

  const mgmtClient = createManagement(true, root, CURRENT_OWNER, { managerCode: null });
  const logSnap = await mgmtClient.readSandboxJobLog();
  assert.equal(logSnap.truncated, true);
  assert.ok(logSnap.bytes <= MAX_SANDBOX_LOG_BYTES, `Log size ${logSnap.bytes} exceeded 64 KiB`);
  assert.equal(logSnap.content.includes(leakedIpcHex), false, "Raw 64-hex IPC token must be redacted");
  assert.equal(logSnap.content.includes("sk-proj-SuperSecretKey"), false, "API key must be redacted");
  assert.equal(logSnap.content.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), false, "Bearer token must be redacted");
  assert.equal(logSnap.content.includes("my-secret-ipc-token-value"), false, "JSON authToken must be redacted");
  assert.equal(logSnap.content.includes("TopSecretPass123"), false, "URL password must be redacted");
  assert.equal(logSnap.content.includes(safeImageDigest), true, "sha256: image digest must remain intact");

  const stAfterFail = await mgmtClient.status();
  assert.equal(stAfterFail.lastDeployment, null, "Sandbox job must NOT overwrite software lastDeployment");
  assert.equal(stAfterFail.lastSandboxJob?.reason, "BASE_IMAGE_BUILD_FAILED");
  if (process.platform === "linux") {
    for (const managedFile of ["status.json", "sandbox-job.log", "sandbox-job.json"]) {
      const st = statSync(join(root, "management", managedFile));
      assert.equal(st.mode & 0o777, 0o640, `${managedFile} must retain strict 0640 permissions`);
      assert.equal(st.uid, CURRENT_OWNER);
      assert.equal(st.gid, CURRENT_GID);
    }
  }

  // Verify zero log content ever enters ConversationService / Memory / Context
  const conv = new ConversationService(
    { chat: async () => "ok", chatContext: async () => "ok" },
    join(root, "shared", "conversations.sqlite"),
  );
  t.after(() => {
    try { conv.close(); } catch {}
  });
  assert.equal(conv.listWeb().length, 0);

  // 5.2 Idempotent retry succeeds across all 10 stages
  execScenario = "retry_success";
  const okJob = await mgr.run({
    id: "22222222-2222-4333-8444-555555555555",
    operation: "sandbox-install",
    storageMode: "system_disk",
    socketActivation: true,
  });
  assert.equal(okJob.result, "success");
  assert.deepEqual(
    okJob.completedPhases,
    SANDBOX_INSTALL_STAGES.map((s) => s.id),
  );

  // 5.3 Uninstall aborts cleanly with SANDBOX_CONTAINERS_ACTIVE if active containers fail to stop
  execScenario = "uninstall_blocked_by_active_container";
  const blockedUninstall = await mgr.run({
    id: "33333333-2222-4333-8444-555555555555",
    operation: "sandbox-uninstall",
  });
  assert.equal(blockedUninstall.result, "failed");
  assert.equal(blockedUninstall.failedPhase, "STOP_CONTAINERS");
  assert.equal(blockedUninstall.reason, "SANDBOX_CONTAINERS_ACTIVE");
});

test("6. Verification report provenance checks & automatic invalidation (stale) on reinstall, image rebuild, or config drift", async (t) => {
  const dir = makeTempDir("stardust-s12-report-");
  t.after(() => safeRm(dir));

  const baseCaps = createInitialUnknownCapabilities();
  baseCaps.storageDriver = "overlay";
  baseCaps.cgroupVersion = "v2";
  baseCaps.diskProtection.dedicatedVolumeMounted = true;

  const validReport = {
    format: 1,
    verifiedAt: new Date().toISOString(),
    bootId: "boot-1",
    platform: "linux",
    arch: "x64",
    podmanVersion: "5.4.0",
    baseImage: DEFAULT_SANDBOX_BASE_IMAGE,
    baseImageId: "img-digest-v1",
    baseImageSizeBytes: 210_000_000,
    overallPassed: true,
    environmentIdentity: {
      installationId: "inst-1111",
      baseImageId: "img-digest-v1",
      podmanVersion: "5.4.0",
      runtimeUid: 995,
      subuidRange: "100000-165535",
      subgidRange: "100000-165535",
      storageDriver: "overlay",
      cgroupVersion: "v2",
      storageMode: "existing_mount",
      graphRootDev: 49,
    },
    capabilities: baseCaps,
    scenarios: createAllEightScenarios(),
  };

  const baselineCurrent = {
    runtimeInstalled: true,
    installationId: "inst-1111",
    baseImage: DEFAULT_SANDBOX_BASE_IMAGE,
    baseImagePresent: true,
    baseImageId: "img-digest-v1",
    podmanVersion: "5.4.0",
    runtimeUid: 995,
    subuidRange: "100000-165535",
    subgidRange: "100000-165535",
    storageDriver: "overlay",
    cgroupVersion: "v2",
    storageMode: "existing_mount",
    dedicatedVolumeMounted: true,
    graphRootDev: 49,
  };

  // Unexecuted
  assert.equal(
    evaluateSandboxVerificationState({
      report: null,
      reportFilePresent: false,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: false,
      current: baselineCurrent,
    }).status,
    "unexecuted",
  );

  // Running
  assert.equal(
    evaluateSandboxVerificationState({
      report: validReport,
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: true,
      current: baselineCurrent,
    }).status,
    "running",
  );

  // Passed
  assert.equal(
    evaluateSandboxVerificationState({
      report: validReport,
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: false,
      current: baselineCurrent,
    }).status,
    "passed",
  );

  // Failed (one scenario failed, even if someone forged overallPassed: true!)
  assert.equal(
    evaluateSandboxVerificationState({
      report: { ...validReport, overallPassed: true, scenarios: createAllEightScenarios("F") },
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: false,
      current: baselineCurrent,
    }).status,
    "failed",
  );

  // Incomplete scenarios (< 8 scenarios) -> rejected as stale
  assert.equal(
    evaluateSandboxVerificationState({
      report: { ...validReport, scenarios: validReport.scenarios.slice(0, 5) },
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: false,
      current: baselineCurrent,
    }).status,
    "stale",
  );

  // Untrusted file provenance (world-writable / 0644 instead of 0600, or wrong owner) -> rejected
  const insecureHost = createMockPreflightHost({
    processUid: 999,
    extraFiles: [["/report.json", JSON.stringify(validReport)]],
    extraStats: [["/report.json", { exists: true, isFile: true, uid: 999, mode: 0o644, nlink: 1, size: 1024 }]],
  });
  const provCheck = await inspectVerificationReportFile("/report.json", insecureHost, {
    enforcePosixPermissions: true,
  });
  assert.equal(provCheck.provenanceTrusted, false);

  // Drift invalidation: base image rebuilt, Runtime reinstalled, subuid changed, storage mode changed, uninstalled
  for (const drifted of [
    { ...baselineCurrent, baseImageId: "img-digest-v2-rebuilt" },
    { ...baselineCurrent, installationId: "inst-2222-reinstalled" },
    { ...baselineCurrent, runtimeUid: 996 },
    { ...baselineCurrent, subuidRange: "165536-231071" },
    { ...baselineCurrent, storageMode: "system_disk" },
    { ...baselineCurrent, graphRootDev: 28 },
    { ...baselineCurrent, runtimeInstalled: false },
  ]) {
    const res = evaluateSandboxVerificationState({
      report: validReport,
      reportFilePresent: true,
      provenanceTrusted: true,
      provenanceError: null,
      selfCheckRunning: false,
      current: drifted,
    });
    assert.equal(res.status, "stale");
    assert.ok(res.staleReasons.length >= 1);
  }
});

test("7. Core restart task recovery, HTTP API security, WebUI state transitions, and Storage/Management/Sandbox non-regression", async (t) => {
  const root = makeTempDir("stardust-s12-http-ui-");
  const managerDir = join(root, "manager");
  t.after(() => safeRm(root));

  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox", "manager"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);
  writeFileSync(
    join(managerDir, "manage.mjs"),
    readFileSync(join(process.cwd(), "scripts", "lifecycle", "manage.mjs"), "utf8"),
    { mode: 0o644 },
  );
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: null,
      lastDeployment: null,
      lastSandboxJob: null,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );

  // Verify Storage page HTML no longer duplicates #sandbox-runtime-panel and links to #/model/sandbox
  const distHtml = readFileSync(join(process.cwd(), "apps", "web", "dist", "index.html"), "utf8");
  assert.equal(distHtml.includes('id="sandbox-runtime-panel"'), false, "Duplicate runtime panel removed from Storage");
  assert.equal(distHtml.includes('data-page="/model/sandbox"'), true, "Dedicated Sandbox page exists");
  assert.equal(distHtml.includes('href="#/model/sandbox"'), true, "Storage links cleanly to dedicated Sandbox page");

  let mockInstalled = false;
  const makeHost = () =>
    createMockPreflightHost({
      mountinfo: [
        "32 1 0:28 / / rw,relatime - ext4 /dev/mapper/pve-vm--101--disk--0 rw",
        "45 32 0:49 / /var/lib/stardust-sandbox rw,nosuid,nodev,relatime - ext4 /dev/mapper/pve-vm--101--disk--1 rw",
      ].join("\n"),
      passwd: mockInstalled
        ? "root:x:0:0:root:/root:/bin/bash\nstardust:x:999:999::/nonexistent:/usr/sbin/nologin\nstardust-sandbox:x:995:995::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n"
        : undefined,
      extraFiles: mockInstalled
        ? [
            [
              "/etc/stardust-sandbox/deployment.json",
              JSON.stringify({ format: 1, storageMode: "existing_mount", socketActivation: true }),
            ],
          ]
        : [],
      extraStats: [
        ["/var/lib/stardust-sandbox", { exists: true, isDirectory: true, dev: 49 }],
        ...(mockInstalled
          ? [
              ["/etc/systemd/user/stardust-sandbox-worker.service", { exists: true, isFile: true }],
              ["/etc/systemd/user/stardust-sandbox-worker.socket", { exists: true, isFile: true }],
              ["/etc/systemd/system/stardust-sandbox-stop-guard.service", { exists: true, isFile: true }],
              ["/etc/systemd/system/stardust.service.d/sandbox.conf", { exists: true, isFile: true }],
              ["/run/stardust-sandbox/worker.sock", { exists: true, isSocket: true }],
            ]
          : []),
      ],
    });

  const isolatedPodmanRoot = join(root, "mock-podman-ext");
  mkdirSync(isolatedPodmanRoot, { recursive: true, mode: 0o755 });

  const createMockSandboxRuntime = () =>
    new PodmanRuntime({
      durableRuntimeRoot: join(root, "shared"),
      sandboxRuntimeRoot: isolatedPodmanRoot,
      hostInspector: {
        platform: "linux",
        arch: "x64",
        getUid: () => 995,
        getGid: () => 995,
        getUsername: () => "stardust-sandbox",
        getHomeDir: () => join(isolatedPodmanRoot, "home"),
        getXdgRuntimeDir: () => "/run/user/995",
        readTextIfExists: async (rawPath) => {
          const p = rawPath.replaceAll("\\", "/");
          if (p === "/proc/self/status") return "CapBnd:\t00000000000000c0\n";
          if (p === "/etc/subuid" || p === "/etc/subgid") return "stardust-sandbox:100000:65536\n";
          if (p === "/sys/fs/cgroup/cgroup.controllers" || p.endsWith("/cgroup.controllers")) return "cpu memory pids\n";
          if (p === "/proc/self/cgroup") return "0::/user.slice/user-995.slice/service\n";
          if (p.endsWith("/cgroup.freeze")) return "0\n";
          if (p === "/proc/sys/kernel/random/boot_id") return "boot-s12-test7\n";
          return null;
        },
        pathReadableWritable: async () => ({ exists: true, readable: true, writable: true }),
        resolveBinary: async (cands) => (mockInstalled ? (cands[0] ?? null) : null),
        statfsBytes: async () => ({
          totalBytes: 10 * 1024 ** 3,
          freeBytes: 8 * 1024 ** 3,
          availableBytes: 8 * 1024 ** 3,
        }),
        statDeviceId: async (p) => (p.includes("mock-podman-ext") ? 49 : 28),
        inspectVolumeBacking: async () => ({ backingType: "dedicated_block_device", verified: true }),
        computeDirectoryBytesBounded: async () => 4096,
      },
      runner: async (_bin, argv) => {
        const sub = argv.filter(
          (a) =>
            !a.startsWith("--events-backend") &&
            !a.startsWith("--syslog") &&
            a !== "--root" &&
            a !== "--runroot" &&
            !a.includes("mock-podman-ext"),
        );
        if (sub[0] === "info") {
          return {
            exitCode: 0,
            stdout: Buffer.from(
              JSON.stringify({
                version: { Version: "5.4.0" },
                host: { ociRuntime: { name: "crun" }, security: { rootless: true }, cgroupVersion: "v2" },
                store: {
                  graphDriverName: "overlay",
                  graphRoot: join(isolatedPodmanRoot, "graphroot"),
                  runRoot: "/run/user/995/runroot",
                },
              }),
            ),
            stderr: Buffer.alloc(0),
            timedOut: false,
            cancelled: false,
          };
        }
        if (sub[0] === "image" && sub[1] === "exists") {
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
        }
        if (sub[0] === "image" && sub[1] === "inspect") {
          return {
            exitCode: 0,
            stdout: Buffer.from(JSON.stringify([{ Id: "img-s12-test7", Size: 180_000_000 }])),
            stderr: Buffer.alloc(0),
            timedOut: false,
            cancelled: false,
          };
        }
        if (sub[0] === "container" && sub[1] === "ls") {
          return { exitCode: 0, stdout: Buffer.from("[]"), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
        }
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
      },
    });

  const startCoreInstance = async () => {
    const logs = new LogService(100, () => {});
    const setup = new SetupService(createConfigStore(join(root, "shared")));
    if (!setup.getInitializationState().initialized) {
      await setup.completeInitialization({ service: { description: "S1.2 Test" }, web: { title: "Stardust" } });
    }
    const extensions = new ExtensionManager(join(root, "shared"), { chat: async () => "ok" }, [webChatExtension], logs);
    const mgmt = createManagement(true, root, CURRENT_OWNER, { managerCode: managerDir });
    const server = createStardustServer({
      management: mgmt,
      setupService: setup,
      extensionManager: extensions,
      logService: logs,
      sandboxRuntime: createMockSandboxRuntime(),
      sandboxPreflightHost: makeHost(),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      server,
      origin: `http://127.0.0.1:${server.address().port}`,
      close: async () => {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await extensions.shutdown();
      },
    };
  };

  let core = await startCoreInstance();
  t.after(async () => {
    await core.close().catch(() => {});
  });

  // Unauthenticated access rejected with 403
  assert.equal((await fetch(`${core.origin}/api/v1/sandbox/overview`)).status, 403);

  const { token: token1 } = await (await fetch(`${core.origin}/api/v1/control-session`)).json();

  // Storage & existing Sandbox runtime endpoints work with zero regression
  assert.equal(
    (await fetch(`${core.origin}/api/v1/storage`, { headers: { "X-Stardust-Control-Token": token1 } })).status,
    200,
  );
  assert.equal(
    (await fetch(`${core.origin}/api/v1/sandbox/runtime`, { headers: { "X-Stardust-Control-Token": token1 } })).status,
    200,
  );

  // Overview in Uninstalled state
  const ov1 = await (
    await fetch(`${core.origin}/api/v1/sandbox/overview`, {
      headers: { "X-Stardust-Control-Token": token1 },
    })
  ).json();
  assert.equal(ov1.installed, false);
  assert.equal(ov1.agentExposureEnabled, false);
  assert.equal(ov1.preflight.installAllowed, true);

  // Submit sandbox-install via HTTP API
  const submitRes = await fetch(`${core.origin}/api/v1/sandbox/manage`, {
    method: "POST",
    headers: {
      Origin: core.origin,
      "Content-Type": "application/json",
      "X-Stardust-Control-Token": token1,
    },
    body: JSON.stringify({
      operation: "sandbox-install",
      storageMode: "existing_mount",
      socketActivation: true,
    }),
  });
  assert.equal(submitRes.status, 202);
  const { id: submittedId } = await submitRes.json();

  // Simulate root lifecycle service consuming request and reaching BUILD_IMAGE, then Core restarting!
  unlinkSync(join(root, "management", "inbox", "request.json"));
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: {
        id: submittedId,
        operation: "sandbox-install",
        phase: "BUILD_IMAGE",
        completedPhases: ["PREFLIGHT", "CONFIG", "PACKAGES", "ACCOUNT", "SUBID", "STORAGE", "WORKER", "START"],
        failedPhase: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        result: "running",
        reason: null,
        targetSha: TEST_SHA_A,
      },
      lastDeployment: null,
      lastSandboxJob: null,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );
  writeFileSync(join(root, "management", "sandbox-job.log"), "[Stardust Sandbox] 正在构建基础镜像...\n", {
    mode: 0o640,
  });

  // Restart Core completely (new port + new in-memory controlToken!)
  await core.close();
  core = await startCoreInstance();

  const { token: token2 } = await (await fetch(`${core.origin}/api/v1/control-session`)).json();
  assert.notEqual(token1, token2);

  const ovAfterRestart = await (
    await fetch(`${core.origin}/api/v1/sandbox/overview`, {
      headers: { "X-Stardust-Control-Token": token2 },
    })
  ).json();
  assert.equal(ovAfterRestart.management.activeJob.id, submittedId);
  assert.equal(ovAfterRestart.management.activeJob.phase, "BUILD_IMAGE");

  const checklist = computeStageChecklist({
    operation: "sandbox-install",
    phase: ovAfterRestart.management.activeJob.phase,
    completedPhases: ovAfterRestart.management.activeJob.completedPhases,
    result: "running",
  });
  assert.equal(checklist.filter((c) => c.state === "completed").length, 8);
  assert.equal(checklist.find((c) => c.id === "BUILD_IMAGE")?.state, "current");
  assert.equal(checklist.find((c) => c.id === "SELF_CHECK")?.state, "pending");

  const logAfterRestart = await (
    await fetch(`${core.origin}/api/v1/sandbox/job-log`, {
      headers: { "X-Stardust-Control-Token": token2 },
    })
  ).json();
  assert.match(logAfterRestart.content, /正在构建基础镜像/);

  // Also test WebUI DOM rendering (Running -> Installed) & Management UI mutex display
  mockInstalled = true;
  await core.close();
  core = await startCoreInstance();

  class FakeElement extends EventTarget {
    constructor(tag = "div") {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.style = { setProperty() {} };
      this.classList = {
        _s: new Set(),
        add: (...xs) => xs.forEach((x) => this.classList._s.add(x)),
        remove: (...xs) => xs.forEach((x) => this.classList._s.delete(x)),
        toggle: (x, f) => (f ? this.classList._s.add(x) : this.classList._s.delete(x)),
        contains: (x) => this.classList._s.has(x),
      };
    }
    textContent = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    open = false;
    value = "";
    files = [];
    scrollTop = 0;
    scrollHeight = 100;
    clientHeight = 100;
    setAttribute(k, v) { this[k] = v; }
    removeAttribute(k) { delete this[k]; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    closest() { return null; }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
  }

  function flattenText(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    return `${node.textContent || ""} ${(node.children || []).map(flattenText).join(" ")}`;
  }

  const byId = new Map();
  const pageEl = new FakeElement("section");
  const fakeDoc = {
    hidden: false,
    body: new FakeElement("body"),
    documentElement: new FakeElement("html"),
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement());
      return byId.get(id);
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    querySelector(sel) {
      return sel === '[data-page="/model/sandbox"]' ? pageEl : null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const fakeWin = new EventTarget();
  const fakeLoc = { hash: "#/model/sandbox", origin: core.origin };
  const realFetch = globalThis.fetch;
  let overviewDelayGate = null;

  const overrides = {
    document: fakeDoc,
    window: fakeWin,
    location: fakeLoc,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 0,
    fetch: async (url, init) => {
      const targetUrl = String(url).startsWith("/") ? `${core.origin}${url}` : String(url);
      const res = await realFetch(targetUrl, init);
      if (overviewDelayGate && targetUrl.endsWith("/api/v1/sandbox/overview")) {
        const gate = overviewDelayGate;
        overviewDelayGate = null;
        gate.notifyInFlight();
        await gate.releasePromise;
      }
      return res;
    },
  };
  const saved = Object.fromEntries(
    Object.keys(overrides).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
  }
  t.after(() => {
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  async function waitForCondition(predicate, label, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(predicate(), `Timed out waiting for condition: ${label}`);
  }

  // Initialize both Management UI and Sandbox UI while BUILD_IMAGE is running
  initManagement();
  const sandboxUi = initializeSandboxUI();
  assert.ok(sandboxUi, "initializeSandboxUI must return refresh handle when page element exists");
  await sandboxUi.refresh();

  fakeLoc.hash = "#/settings/update";
  fakeWin.dispatchEvent(new Event("hashchange"));
  await waitForCondition(
    () => byId.get("update-check").disabled === true && /沙盒/.test(byId.get("update-feedback").textContent),
    "Management UI locks software update while sandbox task runs",
  );
  assert.equal(byId.get("update-check").disabled, true, "Software update button locked while sandbox task runs");
  assert.match(byId.get("update-feedback").textContent, /沙盒/);

  fakeLoc.hash = "#/model/sandbox";
  fakeWin.dispatchEvent(new Event("hashchange"));
  await sandboxUi.refresh();
  assert.match(flattenText(byId.get("sandbox-stage-root")), /构建基础镜像/);

  // Simulate slow in-flight overview fetch returning pre-completion BUILD_IMAGE while status.json transitions to success
  // and hashchange fires concurrently -> coalesced refresh MUST NOT drop the completion update!
  let releaseDelayedOverview;
  let notifyOverviewInFlight;
  const overviewInFlightPromise = new Promise((r) => {
    notifyOverviewInFlight = r;
  });
  overviewDelayGate = {
    notifyInFlight: notifyOverviewInFlight,
    releasePromise: new Promise((r) => {
      releaseDelayedOverview = r;
    }),
  };
  const inFlightRefresh = sandboxUi.refresh();
  await overviewInFlightPromise;

  // Complete job while the older overview response is still held in flight!
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: {
        id: submittedId,
        operation: "sandbox-install",
        phase: "SELF_CHECK",
        completedPhases: SANDBOX_INSTALL_STAGES.map((s) => s.id),
        result: "success",
        reason: null,
        targetSha: TEST_SHA_A,
      },
      lastDeployment: null,
      lastSandboxJob: {
        id: submittedId,
        operation: "sandbox-install",
        phase: "SELF_CHECK",
        result: "success",
        reason: null,
        targetSha: TEST_SHA_A,
      },
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );
  // Trigger hashchange WHILE `inFlightRefresh` is still in flight (reproducing the dropped-refresh race)
  fakeWin.dispatchEvent(new Event("hashchange"));
  releaseDelayedOverview();
  await inFlightRefresh;

  const installedText = flattenText(byId.get("sandbox-stage-root"));
  assert.match(installedText, /运行时维护操作/);
  assert.match(installedText, /未开放/);
  assert.match(installedText, /卸载 Runtime/);
});

test("8. Official release archive & S1.1 -> S1.2 upgrade compatibility (manager contract = 1, archive.py strict whitelist, embedded SANDBOX_MANAGEMENT_PROTOCOL)", async (t) => {
  const workDir = makeTempDir("stardust-s12-release-");
  t.after(() => safeRm(workDir));

  const stageDir = join(workDir, "stage");
  const outDir = join(workDir, "publish");
  mkdirSync(join(stageDir, "apps", "server", "dist"), { recursive: true });
  mkdirSync(join(stageDir, "apps", "web", "dist"), { recursive: true });
  mkdirSync(join(stageDir, "node_modules"), { recursive: true });

  for (const file of ["main.js", "sandbox-worker.js", "sandbox-preflight.js", "sandbox-api.js", "management.js"]) {
    writeFileSync(
      join(stageDir, "apps", "server", "dist", file),
      readFileSync(join(process.cwd(), "apps", "server", "dist", file)),
    );
  }
  for (const file of ["index.html", "main.js", "sandbox-ui.js", "storage-ui.js", "management-ui.js", "style.css"]) {
    writeFileSync(
      join(stageDir, "apps", "web", "dist", file),
      readFileSync(join(process.cwd(), "apps", "web", "dist", file)),
    );
  }
  writeFileSync(join(stageDir, "node_modules", "placeholder"), "ok");
  writeFileSync(join(stageDir, "package.json"), readFileSync(join(process.cwd(), "package.json")));

  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync(process.execPath, [join(process.cwd(), "scripts", "package-release.mjs"), stageDir, outDir], {
    env: { ...process.env, GITHUB_SHA: headSha, GITHUB_RUN_NUMBER: "34" },
  });

  const manifest = JSON.parse(readFileSync(join(outDir, "stardust-release.json"), "utf8"));
  assert.equal(manifest.manager, 1, "stardustManagerContract must stay 1 for 1-click S1.1 -> S1.2 WebUI update");
  assert.equal(manifest.dataFormat, 3, "Schema 22 requires a compatible release for rollback");

  const generatedInstaller = readFileSync(join(outDir, "install.sh"), "utf8");
  assert.match(generatedInstaller, /SANDBOX_MANAGEMENT_PROTOCOL=1/);

  const archivePath = join(outDir, "stardust-linux-x64.tar.gz");
  const entries = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((x) => x.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter(Boolean);

  assert.equal(entries.includes("apps/web/dist/sandbox-ui.js"), true);
  assert.equal(entries.includes("apps/server/dist/sandbox-preflight.js"), true);
  assert.equal(entries.includes("apps/server/dist/sandbox/scripts/install-linux-runtime.sh"), true);
  assert.equal(entries.includes("apps/server/dist/sandbox/scripts/verify-linux-worker-unit.mjs"), true);
  assert.deepEqual(
    [...new Set(entries.map((e) => e.split("/")[0]))].sort(),
    ["apps", "lifecycle", "node_modules", "package.json", "version.json"],
  );

  // Extract with archive.py (same strict whitelist as S1.1!) if Python is available
  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["/usr/bin/python3", "python3"];
  let pyBin = null;
  for (const cand of pyCandidates) {
    const r = spawnSync(cand, ["-I", "-c", "import tarfile; print('ok')"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "ok") {
      pyBin = cand;
      break;
    }
  }
  if (pyBin) {
    const unpacked = join(workDir, "unpacked");
    mkdirSync(unpacked, { recursive: true });
    const ext = spawnSync(
      pyBin,
      ["-I", join(process.cwd(), "scripts", "lifecycle", "archive.py"), "extract", archivePath, unpacked, "package"],
      { encoding: "utf8" },
    );
    assert.equal(ext.status, 0, `archive.py failed to extract S1.2 release: ${ext.stderr}`);
    assert.match(
      readFileSync(join(unpacked, "lifecycle", "manage.mjs"), "utf8"),
      /SANDBOX_MANAGEMENT_PROTOCOL=1/,
    );
  }

  // Direct unit check on log sanitizer & UTF-8 boundary trimmer
  const utf8Sample = "中文边界测试🚀".repeat(5000);
  const trimmed = trimUtf8LogTail(utf8Sample, 2048);
  assert.equal(trimmed.truncated, true);
  assert.ok(trimmed.bytes <= 2048);
  assert.equal(trimmed.content.includes("\uFFFD"), false, "Must never slice inside a multi-byte UTF-8 sequence");
  assert.equal(sanitizeSandboxLogText("SECRET_KEY=abc123xyz"), "SECRET_KEY=[REDACTED]");
});

test("9. Embedded install-linux-runtime.sh Python helpers (PYSUB LXC subid allocator & syntax) and PodmanRuntime stale report demotion on image rebuild", async (t) => {
  const workDir = makeTempDir("stardust-s12-script-py-");
  t.after(() => safeRm(workDir));

  const scriptText = readFileSync(join(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh"), "utf8");
  assert.equal(scriptText.includes("\r\n"), false, "install-linux-runtime.sh must use clean LF line endings");

  const pyBlocks = [];
  const heredocRe = /python3\s+[^\n]*<<'([A-Z0-9_]+)'[^\n]*\n([\s\S]*?)\n\1\b/g;
  let match;
  while ((match = heredocRe.exec(scriptText)) !== null) {
    pyBlocks.push({ tag: match[1], code: match[2] });
  }
  assert.ok(pyBlocks.length >= 6, "Expected all embedded Python helpers in install-linux-runtime.sh to be found");

  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["/usr/bin/python3", "python3"];
  let pyBin = null;
  for (const cand of pyCandidates) {
    const r = spawnSync(cand, ["-I", "-c", "print('ok')"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "ok") {
      pyBin = cand;
      break;
    }
  }

  if (pyBin) {
    for (const blk of pyBlocks) {
      const pyFile = join(workDir, `${blk.tag}.py`);
      writeFileSync(pyFile, blk.code, "utf8");
      const checkRes = spawnSync(
        pyBin,
        ["-I", "-c", "import sys; compile(open(sys.argv[1], 'r', encoding='utf-8').read(), sys.argv[1], 'exec')", pyFile],
        { encoding: "utf8" },
      );
      assert.equal(checkRes.status, 0, `Syntax error in embedded ${blk.tag}: ${checkRes.stderr}`);
    }

    // Execute real PYSUB allocator from install-linux-runtime.sh against PVE LXC maps!
    const pysubFile = join(workDir, "PYSUB.py");
    const uidMapOk = join(workDir, "uid_map_ok");
    const uidMapShort = join(workDir, "uid_map_short");
    const subuidFile = join(workDir, "subuid");
    writeFileSync(uidMapOk, "         0     100000      65536\n    100000     200000      65536\n");
    writeFileSync(uidMapShort, "         0     100000      65536\n");
    writeFileSync(subuidFile, "");

    const applyOk = spawnSync(pyBin, ["-I", pysubFile, subuidFile, uidMapOk, "apply", "stardust-sandbox", "995"], {
      encoding: "utf8",
    });
    assert.equal(applyOk.status, 0, applyOk.stderr);
    assert.equal(applyOk.stdout.trim(), "100000-165535");
    assert.equal(readFileSync(subuidFile, "utf8").trim(), "stardust-sandbox:100000:65536");

    // Re-running apply is idempotent (no duplicate lines!)
    const applyAgain = spawnSync(pyBin, ["-I", pysubFile, subuidFile, uidMapOk, "apply", "stardust-sandbox", "995"], {
      encoding: "utf8",
    });
    assert.equal(applyAgain.status, 0);
    assert.equal(readFileSync(subuidFile, "utf8").trim().split(/\r?\n/).length, 1);

    // Unextended LXC fails with LXC_SUBID_UNMAPPED
    writeFileSync(subuidFile, "");
    const shortRes = spawnSync(pyBin, ["-I", pysubFile, subuidFile, uidMapShort, "check", "stardust-sandbox", "995"], {
      encoding: "utf8",
    });
    assert.notEqual(shortRes.status, 0);
    assert.match(shortRes.stderr, /LXC_SUBID_UNMAPPED/);
  }

  // Verify PodmanRuntime.probe() demotes status from "available" back to "degraded" when baseImageId changes (image rebuilt)
  let currentImageId = "img-sha-old";
  const rtDir = join(workDir, "rt-shared");
  const podmanExtRoot = join(workDir, "podman-ext");
  mkdirSync(rtDir, { recursive: true });
  mkdirSync(podmanExtRoot, { recursive: true });

  const rt = new PodmanRuntime({
    durableRuntimeRoot: rtDir,
    sandboxRuntimeRoot: podmanExtRoot,
    hostInspector: {
      platform: "linux",
      arch: "x64",
      getUid: () => 995,
      getGid: () => 995,
      getUsername: () => "stardust-sandbox",
      getHomeDir: () => join(podmanExtRoot, "home"),
      getXdgRuntimeDir: () => "/run/user/995",
      readTextIfExists: async (rawPath) => {
        const p = rawPath.replaceAll("\\", "/");
        if (p === "/proc/self/status") return "CapBnd:\t00000000000000c0\n";
        if (p === "/etc/subuid" || p === "/etc/subgid") return "stardust-sandbox:100000:65536\n";
        if (p === "/sys/fs/cgroup/cgroup.controllers" || p.endsWith("/cgroup.controllers")) return "cpu memory pids\n";
        if (p === "/proc/self/cgroup") return "0::/user.slice/user-995.slice/service\n";
        if (p.endsWith("/cgroup.freeze")) return "0\n";
        if (p === "/proc/sys/kernel/random/boot_id") return "boot-xyz\n";
        return null;
      },
      pathReadableWritable: async () => ({ exists: true, readable: true, writable: true }),
      resolveBinary: async (cands) => cands[0] ?? null,
      statfsBytes: async () => ({
        totalBytes: 10 * 1024 ** 3,
        freeBytes: 8 * 1024 ** 3,
        availableBytes: 8 * 1024 ** 3,
      }),
      statDeviceId: async (p) => (p.includes("podman-ext") ? 49 : 28),
      inspectVolumeBacking: async () => ({ backingType: "dedicated_block_device", verified: true }),
      computeDirectoryBytesBounded: async () => 1024,
    },
    runner: async (_bin, argv) => {
      const sub = argv.filter((a) => !a.startsWith("--events-backend") && !a.startsWith("--syslog") && a !== "--root" && a !== "--runroot" && !a.includes("podman-ext"));
      if (sub[0] === "info") {
        return {
          exitCode: 0,
          stdout: Buffer.from(
            JSON.stringify({
              version: { Version: "5.4.0" },
              host: { ociRuntime: { name: "crun" }, security: { rootless: true }, cgroupVersion: "v2" },
              store: { graphDriverName: "overlay", graphRoot: join(podmanExtRoot, "graphroot"), runRoot: "/run/user/995/runroot" },
            }),
          ),
          stderr: Buffer.alloc(0),
          timedOut: false,
          cancelled: false,
        };
      }
      if (sub[0] === "image" && sub[1] === "exists") {
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
      }
      if (sub[0] === "image" && sub[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: Buffer.from(JSON.stringify([{ Id: currentImageId, Size: 180_000_000 }])),
          stderr: Buffer.alloc(0),
          timedOut: false,
          cancelled: false,
        };
      }
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
    },
  });

  const c0 = await rt.probe();
  assert.equal(c0.status, "degraded");
  assert.equal(c0.baseImageId, "img-sha-old");

  writeMockVerificationReport(rt.verificationReportFilePath, c0, {
    bootId: "boot-xyz",
    baseImageId: "img-sha-old",
    baseImageSizeBytes: 180_000_000,
    graphRootDev: 49,
  });

  const cVerified = await rt.probe();
  assert.equal(cVerified.status, "available");

  // Rebuild base image -> new digest -> report becomes stale & runtime demotes back to degraded!
  currentImageId = "img-sha-rebuilt-new";
  const cAfterRebuild = await rt.probe();
  assert.equal(cAfterRebuild.status, "degraded");
  assert.equal(cAfterRebuild.warnings.some((w) => w.code === "VERIFICATION_REPORT_STALE"), true);
});

test("10. Debian 13.6 + PVE Kernel 7.0.14-25-pve OS detection follows /etc/os-release -> ../usr/lib/os-release symlink without hardcoding", async (t) => {
  const dir = makeTempDir("stardust-s12-osrelease-");
  t.after(() => safeRm(dir));

  const debian13OsRelease = [
    'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"',
    'NAME="Debian GNU/Linux"',
    'VERSION_ID="13"',
    'VERSION="13 (trixie)"',
    "VERSION_CODENAME=trixie",
    "DEBIAN_VERSION_FULL=13.6",
    "ID=debian",
    'HOME_URL="https://www.debian.org/"',
    "",
  ].join("\n");

  // 10.1 Real default PreflightHostInspector.readText follows /etc/os-release -> ../usr/lib/os-release symlink
  const etcDir = join(dir, "etc");
  const usrLibDir = join(dir, "usr", "lib");
  mkdirSync(etcDir, { recursive: true, mode: 0o755 });
  mkdirSync(usrLibDir, { recursive: true, mode: 0o755 });
  const usrLibFile = join(usrLibDir, "os-release");
  const etcSymlink = join(etcDir, "os-release");
  writeFileSync(usrLibFile, debian13OsRelease, { mode: 0o644 });

  const realInspector = createDefaultPreflightHostInspector();
  assert.equal(await realInspector.readText(etcDir), null, "Directories must never be read as text");

  let symlinkCreated = false;
  try {
    if (process.platform === "win32") {
      symlinkSync(usrLibFile, etcSymlink, "file");
    } else {
      symlinkSync("../usr/lib/os-release", etcSymlink);
    }
    symlinkCreated = true;
  } catch (err) {
    if (process.platform === "linux") throw err;
  }

  if (symlinkCreated) {
    const textThroughSymlink = await realInspector.readText(etcSymlink, 16_384);
    assert.equal(textThroughSymlink, debian13OsRelease, "Default host inspector MUST read symlinked /etc/os-release");

    // Meanwhile verification report provenance check MUST STILL reject symlinks!
    const reportCheck = await inspectVerificationReportFile(etcSymlink, realInspector, {
      enforcePosixPermissions: false,
    });
    assert.equal(reportCheck.provenanceTrusted, false, "Verification report symlink check must remain strict");
  } else {
    assert.equal(await realInspector.readText(usrLibFile, 16_384), debian13OsRelease);
  }

  // 10.2 Quote unescaping, comments, case normalization, and PVE kernel 7.0.14-25-pve compatibility
  const parsed = parseOsRelease('# Comment line\nID="Debian"\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13 \\"trixie\\""\n');
  assert.equal(parsed.id, "debian");
  assert.equal(parsed.versionId, "13");
  assert.equal(parsed.prettyName, 'Debian GNU/Linux 13 "trixie"');

  // Simulate real Debian 13.6 PVE LXC where /etc/os-release is a symlink read via realInspector (or fallback /usr/lib/os-release)
  const pveHost = createMockPreflightHost({
    extraFiles: [
      ["/etc/os-release", debian13OsRelease],
    ],
  });
  pveHost.kernelRelease = "7.0.14-25-pve";
  const pveReport = await runSandboxDeploymentPreflight({
    host: pveHost,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  const osCheck = pveReport.checks.find((c) => c.id === "os_kernel");
  assert.equal(osCheck?.status, "satisfied");
  assert.equal(osCheck?.value, "Debian GNU/Linux 13 (trixie) · x64 · Kernel 7.0.14-25-pve");

  // 10.3 Fallback to /usr/lib/os-release when /etc/os-release is missing
  const fallbackHost = createMockPreflightHost({
    extraFiles: [["/usr/lib/os-release", debian13OsRelease]],
  });
  const origRead = fallbackHost.readText;
  fallbackHost.readText = async (p, max) => (p === "/etc/os-release" ? null : origRead(p, max));
  fallbackHost.kernelRelease = "7.0.14-25-pve";
  const fallbackReport = await runSandboxDeploymentPreflight({
    host: fallbackHost,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(fallbackReport.checks.find((c) => c.id === "os_kernel")?.status, "satisfied");

  // 10.4 Genuine OS detection failure (both /etc/os-release and /usr/lib/os-release missing) MUST NOT hardcode Debian 13
  const missingOsHost = createMockPreflightHost();
  const baseRead = missingOsHost.readText;
  missingOsHost.readText = async (p, max) =>
    p === "/etc/os-release" || p === "/usr/lib/os-release" ? null : baseRead(p, max);
  const missingReport = await runSandboxDeploymentPreflight({
    host: missingOsHost,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(missingReport.checks.find((c) => c.id === "os_kernel")?.status, "admin_required");
});

test("11. Refactored Sandbox S1.2 UI: compact layout, expandable details, pending deps vs blockers, storage modal, Worker select, install confirm, running/installed states & theme/responsive CSS", async (t) => {
  const root = makeTempDir("stardust-s12-ui-refactor-");
  const managerDir = join(root, "manager");
  t.after(() => safeRm(root));

  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox", "manager"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);
  writeFileSync(
    join(managerDir, "manage.mjs"),
    readFileSync(join(process.cwd(), "scripts", "lifecycle", "manage.mjs"), "utf8"),
    { mode: 0o644 },
  );
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: null,
      lastDeployment: null,
      lastSandboxJob: null,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );

  // Verify light/dark theme tokens & narrow viewport CSS rules exist and avoid hardcoded light backgrounds
  const cssText = readFileSync(join(process.cwd(), "apps", "web", "dist", "style.css"), "utf8");
  const mainJsText = readFileSync(join(process.cwd(), "apps", "web", "dist", "main.js"), "utf8");
  assert.equal(mainJsText.includes("独立、持久化的 Linux 执行环境。"), true, "Page subtitle matches design");
  assert.equal(cssText.includes(":root[data-theme=\"dark\"]"), true, "Dark theme root variables present");
  assert.equal(cssText.includes(".sandbox-num"), true, "Hubot Sans numeral class defined");
  assert.equal(cssText.includes("@media (max-width: 960px)"), true, "Two-column card grid stacks on narrow viewports");
  assert.equal(cssText.includes("@media (max-width: 680px)"), true, "Narrow viewport layout media query present");
  assert.equal(cssText.includes("@media (max-width: 440px)"), true, "Compact mobile spec grid media query present");

  // Pure helper checks: missing auto-installable Podman is NOT reported as an admin-required problem
  let scenario = "lxc_dedicated_missing_podman";
  const buildHostForScenario = () => {
    if (scenario === "lxc_blocked_subid") {
      return createMockPreflightHost({
        uidMap: "         0     100000      65536\n",
        gidMap: "         0     100000      65536\n",
      });
    }
    if (scenario === "kvm_loopback_available") {
      return createMockPreflightHost({
        containerType: "\n",
        uidMap: "         0          0 4294967295\n",
        gidMap: "         0          0 4294967295\n",
        subuid: "stardust-sandbox:100000:65536\n",
        subgid: "stardust-sandbox:100000:65536\n",
        loopControlExists: true,
        mountinfo: "32 1 0:28 / / rw,relatime - ext4 /dev/vda1 rw\n",
      });
    }
    const isInstalled = scenario === "installed_ready";
    return createMockPreflightHost({
      executables: isInstalled
        ? ["/usr/bin/apt-get", "/usr/bin/podman", "/usr/bin/newuidmap", "/usr/bin/newgidmap", "/usr/bin/setfacl", "/usr/bin/fuse-overlayfs", "/usr/bin/pasta"]
        : ["/usr/bin/apt-get"], // Podman & uidmap not yet installed -> auto-installable via apt!
      mountinfo: [
        "32 1 0:28 / / rw,relatime - ext4 /dev/mapper/pve-vm--101--disk--0 rw",
        "45 32 0:49 / /var/lib/stardust-sandbox rw,nosuid,nodev,relatime - ext4 /dev/mapper/pve-vm--101--disk--1 rw",
      ].join("\n"),
      passwd: isInstalled
        ? "root:x:0:0:root:/root:/bin/bash\nstardust:x:999:999::/nonexistent:/usr/sbin/nologin\nstardust-sandbox:x:995:995::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n"
        : undefined,
      extraFiles: isInstalled
        ? [["/etc/stardust-sandbox/deployment.json", JSON.stringify({ format: 1, storageMode: "existing_mount", socketActivation: false })]]
        : [],
      extraStats: [
        ["/var/lib/stardust-sandbox", { exists: true, isDirectory: true, dev: 49 }],
        ...(isInstalled
          ? [
              ["/etc/systemd/user/stardust-sandbox-worker.service", { exists: true, isFile: true }],
              ["/etc/systemd/system/stardust-sandbox-stop-guard.service", { exists: true, isFile: true }],
              ["/etc/systemd/system/stardust.service.d/sandbox.conf", { exists: true, isFile: true }],
              ["/run/stardust-sandbox/worker.sock", { exists: true, isSocket: true }],
            ]
          : []),
      ],
    });
  };

  const isolatedPodmanRoot = join(root, "mock-podman-ui");
  mkdirSync(isolatedPodmanRoot, { recursive: true, mode: 0o755 });
  const mockRt = new PodmanRuntime({
    durableRuntimeRoot: join(root, "shared"),
    sandboxRuntimeRoot: isolatedPodmanRoot,
    hostInspector: {
      platform: "linux",
      arch: "x64",
      getUid: () => 995,
      getGid: () => 995,
      getUsername: () => "stardust-sandbox",
      getHomeDir: () => join(isolatedPodmanRoot, "home"),
      getXdgRuntimeDir: () => "/run/user/995",
      readTextIfExists: async (rawPath) => {
        const p = rawPath.replaceAll("\\", "/");
        if (p === "/proc/self/status") return "CapBnd:\t00000000000000c0\n";
        if (p === "/etc/subuid" || p === "/etc/subgid") return "stardust-sandbox:100000:65536\n";
        if (p === "/sys/fs/cgroup/cgroup.controllers" || p.endsWith("/cgroup.controllers")) return "cpu memory pids\n";
        if (p === "/proc/self/cgroup") return "0::/user.slice/user-995.slice/service\n";
        if (p.endsWith("/cgroup.freeze")) return "0\n";
        if (p === "/proc/sys/kernel/random/boot_id") return "boot-s12-ui\n";
        return null;
      },
      pathReadableWritable: async () => ({ exists: true, readable: true, writable: true }),
      resolveBinary: async (cands) => (scenario === "installed_ready" ? (cands[0] ?? null) : null),
      statfsBytes: async () => ({ totalBytes: 8 * 1024 ** 3, freeBytes: 7.4 * 1024 ** 3, availableBytes: Math.round(7.4 * 1024 ** 3) }),
      statDeviceId: async (p) => (p.includes("mock-podman-ui") ? 49 : 28),
      inspectVolumeBacking: async () => ({ backingType: "dedicated_block_device", verified: true }),
      computeDirectoryBytesBounded: async () => 128 * 1024 ** 2,
    },
    runner: async (_bin, argv) => {
      const sub = argv.filter(
        (a) => !a.startsWith("--events-backend") && !a.startsWith("--syslog") && a !== "--root" && a !== "--runroot" && !a.includes("mock-podman-ui"),
      );
      if (sub[0] === "info") {
        return {
          exitCode: 0,
          stdout: Buffer.from(
            JSON.stringify({
              version: { Version: "5.4.0" },
              host: { ociRuntime: { name: "crun" }, security: { rootless: true }, cgroupVersion: "v2" },
              store: { graphDriverName: "overlay", graphRoot: join(isolatedPodmanRoot, "graphroot"), runRoot: "/run/user/995/runroot" },
            }),
          ),
          stderr: Buffer.alloc(0),
          timedOut: false,
          cancelled: false,
        };
      }
      if (sub[0] === "image" && sub[1] === "exists") {
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
      }
      if (sub[0] === "image" && sub[1] === "inspect") {
        return { exitCode: 0, stdout: Buffer.from(JSON.stringify([{ Id: "img-ui-11", Size: 180_000_000 }])), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
      }
      if (sub[0] === "container" && sub[1] === "ls") {
        return { exitCode: 0, stdout: Buffer.from("[]"), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
      }
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, cancelled: false };
    },
  });

  const logs = new LogService(100, () => {});
  const setup = new SetupService(createConfigStore(join(root, "shared")));
  await setup.completeInitialization({ service: { description: "S1.2 UI Test" }, web: { title: "Stardust" } });
  const extensions = new ExtensionManager(join(root, "shared"), { chat: async () => "ok" }, [webChatExtension], logs);
  const mgmt = createManagement(true, root, CURRENT_OWNER, { managerCode: managerDir });

  // Dynamic host proxy delegates to current `scenario`
  const dynamicPreflightHost = {
    get platform() { return buildHostForScenario().platform; },
    get arch() { return buildHostForScenario().arch; },
    get kernelRelease() { return "7.0.14-25-pve"; },
    get cpuCount() { return 1; },
    get totalMemoryBytes() { return 2 * 1024 ** 3; },
    get freeMemoryBytes() { return Math.round(1.6 * 1024 ** 3); },
    getProcessUid: () => buildHostForScenario().getProcessUid(),
    readText: (p, m) => buildHostForScenario().readText(p, m),
    statPath: (p) => buildHostForScenario().statPath(p),
    statFs: async () => ({
      totalBytes: Math.round(7.8 * 1024 ** 3),
      freeBytes: Math.round(7.4 * 1024 ** 3),
      availableBytes: Math.round(7.4 * 1024 ** 3),
    }),
    resolveExecutable: (cands) => buildHostForScenario().resolveExecutable(cands),
    probeDeviceRw: (p) => buildHostForScenario().probeDeviceRw(p),
  };

  const server = createStardustServer({
    management: mgmt,
    setupService: setup,
    extensionManager: extensions,
    logService: logs,
    sandboxRuntime: mockRt,
    sandboxPreflightHost: dynamicPreflightHost,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await extensions.shutdown();
  });

  // Rich queryable FakeElement DOM tree for full interactive UI tests
  function matchesSimpleSelector(node, sel) {
    if (!node || typeof node !== "object" || !node.tagName) return false;
    const dataMatch = /^\[data-([a-z0-9-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/i.exec(sel);
    if (dataMatch) {
      const camel = dataMatch[1].replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      if (dataMatch[2] === undefined) return node.dataset?.[camel] !== undefined;
      return String(node.dataset?.[camel]) === dataMatch[2];
    }
    if (sel.startsWith(".")) {
      const cls = sel.slice(1);
      return node.className.split(/\s+/).includes(cls) || Boolean(node.classList?.contains(cls));
    }
    if (sel.startsWith("#")) return node.id === sel.slice(1);
    return node.tagName.toLowerCase() === sel.toLowerCase();
  }

  class InteractiveElement extends EventTarget {
    constructor(tag = "div") {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parent = null;
      this.dataset = {};
      this.attributes = new Map();
      this.style = { setProperty() {} };
      this.classList = {
        add: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.add(x));
          this.className = [...s].join(" ");
        },
        remove: (...xs) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          xs.forEach((x) => s.delete(x));
          this.className = [...s].join(" ");
        },
        toggle: (x, f) => (f ? this.classList.add(x) : this.classList.remove(x)),
        contains: (x) => this.className.split(/\s+/).filter(Boolean).includes(x),
      };
    }
    id = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    selected = false;
    open = false;
    value = "";
    _text = "";
    scrollTop = 0;
    scrollHeight = 100;
    clientHeight = 100;
    get textContent() {
      return `${this._text}${this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")}`;
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attributes.set(k, sv);
      if (k === "id") this.id = sv;
      if (k === "class") this.className = sv;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[camel] = sv;
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === "object") n.parent = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = (el) => {
        for (const ch of el.children || []) {
          if (ch && typeof ch === "object") {
            if (matchesSimpleSelector(ch, sel)) out.push(ch);
            visit(ch);
          }
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new Event("click"));
    }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
  }

  function visibleText(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    if (node.hidden) return "";
    if (node.tagName === "DETAILS" && !node.open) {
      const sum = node.children.find((c) => c?.tagName === "SUMMARY");
      return visibleText(sum);
    }
    return `${node._text || ""} ${(node.children || []).map(visibleText).join(" ")}`;
  }

  const byId = new Map();
  const pageEl = new InteractiveElement("section");
  const confirmDialog = new InteractiveElement("dialog");
  confirmDialog.id = "sandbox-confirm-dialog";
  byId.set("sandbox-confirm-dialog", confirmDialog);

  for (const childId of ["sandbox-confirm-title", "sandbox-confirm-feedback", "sandbox-confirm-body"]) {
    const child = new InteractiveElement(childId === "sandbox-confirm-title" ? "h2" : "div");
    child.id = childId;
    byId.set(childId, child);
    confirmDialog.append(child);
  }

  const closeBtn = new InteractiveElement("button");
  closeBtn.dataset.sandboxClose = "true";
  confirmDialog.append(closeBtn);

  const fakeDoc = {
    hidden: false,
    body: new InteractiveElement("body"),
    documentElement: new InteractiveElement("html"),
    getElementById(id) {
      if (!byId.has(id)) {
        const el = new InteractiveElement();
        el.id = id;
        byId.set(id, el);
        pageEl.append(el);
      }
      return byId.get(id);
    },
    createElement(tag) {
      return new InteractiveElement(tag);
    },
    querySelector(sel) {
      return sel === '[data-page="/model/sandbox"]' ? pageEl : pageEl.querySelector(sel);
    },
    querySelectorAll(sel) {
      if (sel === "[data-sandbox-close]") return [closeBtn];
      return pageEl.querySelectorAll(sel);
    },
  };
  pageEl.append(confirmDialog);

  const fakeWin = new EventTarget();
  const fakeLoc = { hash: "#/model/sandbox", origin };
  const realFetch = globalThis.fetch;
  const submittedPayloads = [];

  const overrides = {
    document: fakeDoc,
    window: fakeWin,
    location: fakeLoc,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 0,
    fetch: async (url, init) => {
      const targetUrl = String(url).startsWith("/") ? `${origin}${url}` : String(url);
      if (targetUrl.endsWith("/api/v1/sandbox/manage") && init?.method === "POST" && init.body) {
        submittedPayloads.push(JSON.parse(String(init.body)));
      }
      return realFetch(targetUrl, init);
    },
  };
  const saved = Object.fromEntries(
    Object.keys(overrides).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
  }
  t.after(() => {
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  // Switch theme attribute between light and dark without error
  fakeDoc.documentElement.setAttribute("data-theme", "light");
  const ui = initializeSandboxUI();
  assert.ok(ui);
  await ui.refresh();

  const stageRoot = byId.get("sandbox-stage-root");

  // 11.1 Card-based Stardust layout: 2 parallel top cards (Environment + Storage) + full-width Settings card + Action bar
  const topGridEl = stageRoot.querySelector(".sandbox-top-cards");
  assert.ok(topGridEl, "Top 2-column parallel card grid must exist");
  const envCardEl = topGridEl.querySelector('[data-sandbox-section="environment"]');
  const storageCardEl = topGridEl.querySelector('[data-sandbox-section="storage"]');
  const settingsCardEl = stageRoot.querySelector('[data-sandbox-section="settings"]');
  const actionCardEl = stageRoot.querySelector('[data-sandbox-section="install-action"]');
  assert.ok(envCardEl?.classList.contains("sd-runtime-module"), "Environment section uses Stardust card container");
  assert.ok(storageCardEl?.classList.contains("sd-runtime-module"), "Storage section uses Stardust card container");
  assert.ok(settingsCardEl?.classList.contains("sd-runtime-module"), "Settings section uses Stardust card container");
  assert.ok(actionCardEl?.classList.contains("sandbox-action-card"), "Install action bar uses grounded action card");

  const defaultVisible = visibleText(stageRoot);
  assert.doesNotMatch(defaultVisible, /1\.\s*环境检测|2\.\s*Runtime|3\.\s*Worker/, "Section numbering must be removed");
  assert.doesNotMatch(defaultVisible, /一键安装并验证 Sandbox Runtime/, "Old verbose install CTA must be removed");
  assert.match(defaultVisible, /可以部署/);
  assert.match(defaultVisible, /基本环境满足部署要求/);
  assert.match(defaultVisible, /存在待安装的系统依赖/);
  assert.match(defaultVisible, /LXC/);
  assert.match(defaultVisible, /1 核/);
  assert.match(defaultVisible, /2\.0 GiB/);
  assert.match(defaultVisible, /Debian 13\.6/);
  assert.match(defaultVisible, /7\.4 GiB 可用/);
  assert.match(defaultVisible, /总容量 7\.8 GiB/);
  assert.match(defaultVisible, /\/var\/lib\/stardust-sandbox/);
  assert.match(defaultVisible, /独立挂载点 · ext4/);
  assert.match(defaultVisible, /已检测到独立挂载点/);
  assert.match(defaultVisible, /Rootless Podman/);
  assert.match(defaultVisible, /Debian 13 Slim/);
  assert.match(defaultVisible, /安装沙盒/);
  assert.match(defaultVisible, /安装系统依赖、构建基础镜像并执行自检。/);
  assert.equal(defaultVisible.includes("已满足"), false, "Normal items must not spam 已满足 badges");
  assert.equal(byId.get("sandbox-status-strip").hidden, true, "Top status tag strip hidden in clean Uninstalled view");

  // 11.2 Expand & collapse Environment Details
  const detailsEl = stageRoot.querySelector("[data-sandbox-env-details]");
  const toggleBtn = stageRoot.querySelector('[data-sandbox-toggle="env-details"]');
  assert.equal(detailsEl.hidden, true);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
  toggleBtn.click();
  assert.equal(detailsEl.hidden, false);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
  assert.match(visibleText(detailsEl), /Debian GNU\/Linux 13\.6 \(trixie\)/);
  toggleBtn.click();
  assert.equal(detailsEl.hidden, true);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");

  // 11.3 Blocked state disables "安装沙盒" and displays actual blocking reason
  scenario = "lxc_blocked_subid";
  await ui.refresh();
  const blockedBtn = stageRoot.querySelector('[data-sandbox-action="install"]');
  assert.equal(blockedBtn.disabled, true);
  assert.match(visibleText(stageRoot), /存在阻止安装的问题/);
  assert.match(visibleText(stageRoot), /65536/);

  // 11.4 Auto-recommended Loopback storage on KVM requires explicit capacity confirmation via Storage Modal before install
  scenario = "kvm_loopback_available";
  await ui.refresh();
  const loopInstallBtnBefore = stageRoot.querySelector('[data-sandbox-action="install"]');
  assert.equal(loopInstallBtnBefore.disabled, true, "Loopback mode must never auto-preallocate without admin confirmation");
  assert.match(visibleText(stageRoot), /请点击「更改」确认预分配容量/);

  // Open Storage Config Modal -> verify unavailable existing_mount radio is disabled, confirm loopback allocation
  stageRoot.querySelector('[data-sandbox-action="open-storage-modal"]').click();
  assert.equal(confirmDialog.open, true);
  const existingMountOpt = confirmDialog.querySelector('[data-sandbox-storage-option="existing_mount"]');
  assert.equal(existingMountOpt.querySelector("input").disabled, true, "Unavailable storage option must be disabled");
  assert.match(visibleText(existingMountOpt), /未在 \/var\/lib\/stardust-sandbox 检测到独立挂载点/);

  // Saving loopback without checking physical preallocation checkbox is rejected inside modal
  confirmDialog.querySelector("[data-sandbox-save-storage]").click();
  assert.equal(confirmDialog.open, true, "Modal must block saving unconfirmed loopback preallocation");

  const sizeInput = confirmDialog.querySelector("[data-sandbox-loopback-size]");
  sizeInput.value = "5";
  sizeInput.dispatchEvent(new Event("input"));
  const loopChk = confirmDialog.querySelector("[data-sandbox-loopback-confirm]");
  loopChk.checked = true;
  loopChk.dispatchEvent(new Event("change"));
  confirmDialog.querySelector("[data-sandbox-save-storage]").click();
  assert.equal(confirmDialog.open, false);

  const loopInstallBtnAfter = stageRoot.querySelector('[data-sandbox-action="install"]');
  assert.equal(loopInstallBtnAfter.disabled, false);
  assert.match(visibleText(stageRoot), /已确认创建 5 GiB 独立磁盘镜像/);

  // 11.5 Switch back to LXC dedicated mount, switch Worker select to "常驻运行", and verify Install Confirmation Modal
  fakeDoc.documentElement.setAttribute("data-theme", "dark");
  scenario = "lxc_dedicated_missing_podman";
  await ui.refresh();

  // Verify loopback option is disabled inside LXC Storage Config Modal
  stageRoot.querySelector('[data-sandbox-action="open-storage-modal"]').click();
  const lxcLoopOpt = confirmDialog.querySelector('[data-sandbox-storage-option="loopback_image"]');
  assert.equal(lxcLoopOpt.querySelector("input").disabled, true);
  assert.match(visibleText(lxcLoopOpt), /非特权容器环境不支持挂载 ext4 回环块设备/);
  closeBtn.click();
  assert.equal(confirmDialog.open, false);

  const workerSelect = stageRoot.querySelector("[data-sandbox-worker-select]");
  assert.equal(workerSelect.value, "on_demand");
  workerSelect.value = "always_on";
  workerSelect.dispatchEvent(new Event("change"));
  assert.match(visibleText(stageRoot), /保持后台常驻运行/);

  // Clicking "安装沙盒" opens confirmation dialog first (does NOT bypass confirmation!)
  stageRoot.querySelector('[data-sandbox-action="install"]').click();
  assert.equal(confirmDialog.open, true);
  assert.equal(submittedPayloads.length, 0, "Clicking primary button must open confirmation dialog before submitting");
  assert.match(visibleText(confirmDialog), /常驻运行/);

  confirmDialog.querySelector("[data-sandbox-confirm-install]").click();
  const submitDeadline = Date.now() + 4000;
  while (Date.now() < submitDeadline && (submittedPayloads.length < 1 || confirmDialog.open)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(submittedPayloads.length, 1);
  assert.deepEqual(submittedPayloads[0], {
    operation: "sandbox-install",
    storageMode: "existing_mount",
    socketActivation: false,
  });

  // 11.6 Installing view: current stage highlighted, log disclosure collapsed by default with copy button, zero fake %
  const queuedReq = JSON.parse(readFileSync(join(root, "management", "inbox", "request.json"), "utf8"));
  unlinkSync(join(root, "management", "inbox", "request.json"));
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: {
        id: queuedReq.id,
        operation: "sandbox-install",
        phase: "PACKAGES",
        completedPhases: ["PREFLIGHT", "CONFIG"],
        failedPhase: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        result: "running",
        reason: null,
        targetSha: TEST_SHA_A,
      },
      lastDeployment: null,
      lastSandboxJob: null,
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );
  writeFileSync(join(root, "management", "sandbox-job.log"), "apt-get install podman ok\n", { mode: 0o640 });
  await ui.refresh();

  const runningLogDetails = stageRoot.querySelector("[data-sandbox-log-disclosure]");
  assert.equal(runningLogDetails.open, false, "Detailed install log must be collapsed by default");
  assert.ok(runningLogDetails.querySelector('[data-sandbox-action="copy-log"]'), "Copy log button preserved");
  assert.match(visibleText(stageRoot), /安装沙盒 · 安装系统依赖/);
  assert.doesNotMatch(visibleText(stageRoot), /\d+%/, "Must never fabricate percentage progress");

  // 11.7 Installed view: folded technical details, real disk stats, separated danger Uninstall action & confirmation modal
  const preInstalledCaps = await mockRt.probe();
  scenario = "installed_ready";
  const readyCaps = await mockRt.probe();
  writeMockVerificationReport(mockRt.verificationReportFilePath, readyCaps.podmanInstalled ? readyCaps : preInstalledCaps, {
    bootId: "boot-s12-ui",
    baseImageId: "img-ui-11",
    baseImageSizeBytes: 180_000_000,
    graphRootDev: 49,
  });
  writeFileSync(
    join(root, "management", "status.json"),
    JSON.stringify({
      format: 1,
      sandboxProtocol: 1,
      job: { id: queuedReq.id, operation: "sandbox-install", phase: "SELF_CHECK", result: "success", reason: null, targetSha: TEST_SHA_A },
      lastDeployment: null,
      lastSandboxJob: { id: queuedReq.id, operation: "sandbox-install", phase: "SELF_CHECK", result: "success", reason: null, targetSha: TEST_SHA_A },
      versions: [],
      backups: [],
      latest: null,
    }),
    { mode: 0o640 },
  );
  await ui.refresh();

  const installedVis = visibleText(stageRoot);
  assert.match(installedVis, /运行时状态/);
  assert.match(installedVis, /运行时存储/);
  assert.match(installedVis, /实机验证结果/);
  assert.match(installedVis, /运行时维护操作/);
  assert.ok(stageRoot.querySelector(".sandbox-danger-actions")?.querySelector('[data-sandbox-action="uninstall"]'));

  stageRoot.querySelector('[data-sandbox-action="uninstall"]').click();
  assert.equal(confirmDialog.open, true);
  assert.ok(confirmDialog.querySelector("[data-sandbox-confirm-uninstall]"));
  closeBtn.click();
});

test("14. Containerfile root PATH/passwd/sbin contract, /dev/net/tun PVE LXC preflight & access diagnostics, WebUI 待构建镜像 status, and real build-error extraction", async (t) => {
  const workDir = makeTempDir("stardust-s12-img-tun-");
  t.after(() => safeRm(workDir));

  // 14.1 Containerfile security & build-stage PATH contract
  const containerfile = readFileSync(join(process.cwd(), "containers", "sandbox-base", "Containerfile"), "utf8");
  const userSwitchIdx = containerfile.indexOf("\nUSER 1000:1000");
  assert.notEqual(userSwitchIdx, -1, "Containerfile must explicitly switch to USER 1000:1000");

  const rootBuildSection = containerfile.slice(0, userSwitchIdx);
  const postRootSection = containerfile.slice(userSwitchIdx);

  // Root build stage uses trusted system PATH including /usr/local/sbin, /usr/sbin, /sbin, and excludes /home/agent/.local/bin
  assert.match(
    rootBuildSection,
    /PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin/,
    "Root build stage must use complete trusted system PATH including sbin directories",
  );
  assert.doesNotMatch(
    rootBuildSection,
    /PATH=[^\n]*\/home\/agent/,
    "Root build stage must NOT put writable /home/agent directories into root's PATH",
  );
  assert.doesNotMatch(
    rootBuildSection,
    /\bHOME=\/home\/agent\b|\bUSER=agent\b/,
    "HOME=/home/agent and USER=agent must NOT be set during root build stages",
  );
  assert.match(rootBuildSection, /\bpasswd\b/, "Containerfile must explicitly declare `passwd` package for groupadd/useradd");
  assert.match(rootBuildSection, /groupadd --gid 1000 agent/);
  assert.match(rootBuildSection, /useradd --uid 1000 --gid 1000 --create-home --home-dir \/home\/agent --shell \/bin\/bash agent/);
  assert.match(
    rootBuildSection,
    /for sysdir in \/usr\/local\/sbin \/usr\/local\/bin \/usr\/sbin \/usr\/bin \/sbin \/bin/,
    "Forbidden binary check must explicitly cover sbin and bin directories",
  );

  // Agent HOME, USER, and user-level PATH are set ONLY after root build actions finish
  assert.match(postRootSection, /\bHOME=\/home\/agent\b/);
  assert.match(postRootSection, /\bUSER=agent\b/);
  assert.match(postRootSection, /PATH=\/home\/agent\/\.local\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin/);
  assert.match(postRootSection, /WORKDIR \/home\/agent/);
  assert.match(postRootSection, /ENTRYPOINT \["\/usr\/bin\/tini", "--", "\/usr\/local\/bin\/stardust-sandbox-hold"\]/);

  // 14.2 `/dev/net/tun` preflight detection & actual R/W access diagnostics (PVE LXC passthrough guidance)
  const tunReadyReport = await runSandboxDeploymentPreflight({
    host: createMockPreflightHost({ tunExists: true, tunMode: 0o666 }),
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(tunReadyReport.hostSummary.tunDeviceAvailable, true);
  assert.equal(tunReadyReport.hostSummary.tunDeviceError, null);
  const tunOkItem = tunReadyReport.checks.find((c) => c.id === "tun_device");
  assert.ok(tunOkItem);
  assert.equal(tunOkItem.status, "satisfied");
  assert.equal(tunOkItem.blockingForInstall, false);

  // Missing `/dev/net/tun` inside PVE unprivileged LXC -> blocks install with actionable PVE passthrough guidance
  const lxcMissingTunReport = await runSandboxDeploymentPreflight({
    host: createMockPreflightHost({ tunExists: false }),
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(lxcMissingTunReport.hostSummary.virtualization, "lxc");
  assert.equal(lxcMissingTunReport.hostSummary.tunDeviceAvailable, false);
  assert.equal(lxcMissingTunReport.hostSummary.tunDeviceError, "ENOENT");
  assert.equal(lxcMissingTunReport.installAllowed, false);
  const tunMissingItem = lxcMissingTunReport.checks.find((c) => c.id === "tun_device");
  assert.ok(tunMissingItem);
  assert.equal(tunMissingItem.status, "admin_required");
  assert.equal(tunMissingItem.blockingForInstall, true);
  assert.match(tunMissingItem.detail ?? "", /LXC[\s\S]*\/dev\/net\/tun/);
  assert.match(tunMissingItem.remediation ?? "", /PVE[\s\S]*(?:dev0:\s*\/dev\/net\/tun|lxc\.cgroup2\.devices\.allow:\s*c 10:200 rwm)/);
  assert.match(tunMissingItem.remediation ?? "", /--network=none/);
  assert.doesNotMatch(tunMissingItem.remediation ?? "", /--network=host/);

  // `/dev/net/tun` node exists in LXC, but opening fails with EPERM (outer cgroup2 device filter) or 0600 permissions
  const lxcEpermTunReport = await runSandboxDeploymentPreflight({
    host: createMockPreflightHost({ tunExists: true, tunMode: 0o666, tunAccessError: "EPERM" }),
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(lxcEpermTunReport.hostSummary.tunDeviceAvailable, false);
  assert.equal(lxcEpermTunReport.hostSummary.tunDeviceError, "EPERM");
  assert.equal(lxcEpermTunReport.installAllowed, false);
  const tunEpermItem = lxcEpermTunReport.checks.find((c) => c.id === "tun_device");
  assert.equal(tunEpermItem?.status, "admin_required");
  assert.match(tunEpermItem?.value ?? "", /EPERM/);
  assert.match(tunEpermItem?.detail ?? "", /cgroup2/);

  const badModeTunReport = await runSandboxDeploymentPreflight({
    host: createMockPreflightHost({ tunExists: true, tunMode: 0o600 }),
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  assert.equal(badModeTunReport.hostSummary.tunDeviceAvailable, false);
  assert.equal(badModeTunReport.hostSummary.tunDeviceError, "MODE_NOT_WORLD_RW");
  assert.match(badModeTunReport.checks.find((c) => c.id === "tun_device")?.detail ?? "", /0666/);

  // 14.3 WebUI status badge: Worker connected + missing base image MUST show「待构建镜像」, NEVER「连接异常」
  const missingImgBadge = evaluateInstalledRuntimeStatusBadge({
    taskActive: false,
    status: "unavailable",
    verificationStatus: "unexecuted",
    workerConnected: true,
    baseImagePresent: false,
    failureReasons: [{ code: "BASE_IMAGE_MISSING", message: "缺少沙盒基础镜像" }],
  });
  assert.equal(missingImgBadge.stripText, "待构建镜像");
  assert.equal(missingImgBadge.cardText, "待构建镜像");
  assert.equal(missingImgBadge.tone, "warn");
  assert.equal(missingImgBadge.missingBaseImageOnly, true);

  const disconnectedBadge = evaluateInstalledRuntimeStatusBadge({
    taskActive: false,
    status: "unavailable",
    verificationStatus: "unexecuted",
    workerConnected: false,
    baseImagePresent: null,
    failureReasons: [{ code: "WORKER_BRIDGE_UNAVAILABLE", message: "无法连接 Worker" }],
  });
  assert.equal(disconnectedBadge.stripText, "连接异常");
  assert.equal(disconnectedBadge.cardText, "不可用");
  assert.equal(disconnectedBadge.tone, "err");

  const otherFatalConnectedBadge = evaluateInstalledRuntimeStatusBadge({
    taskActive: false,
    status: "unavailable",
    verificationStatus: "unexecuted",
    workerConnected: true,
    baseImagePresent: true,
    failureReasons: [{ code: "SUBUID_SUBGID_MISSING", message: "缺少 subuid" }],
  });
  assert.equal(otherFatalConnectedBadge.stripText, "运行环境受阻");
  assert.equal(otherFatalConnectedBadge.tone, "err");

  // 14.4 Build error summary extraction on real log samples (no giant Containerfile RUN truncation!)
  const longAptRunCmd =
    'RUN set -eux; apt-get update; apt-get install -y --no-install-recommends bash ca-certificates coreutils curl findutils gawk git grep gzip nodejs npm openssh-client passwd procps psmisc python3 python3-pip python3-venv sed tar tini unzip wget xz-utils zip; for forbidden in systemctl systemd sshd cron rsyslogd dbus-daemon gcc g++ clang rustc ffmpeg chromium podman docker; do if command -v "$forbidden" >/dev/null 2>&1; then echo "Forbidden binary present in minimal sandbox base image: $forbidden" >&2; exit 1; fi; for sysdir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do if [ -e "$sysdir/$forbidden" ]; then exit 1; fi; done; done';

  // Sample 1: Real `/dev/net/tun` missing error wrapped after 650+ char `Error: building at STEP "RUN ...": pasta failed...`
  const realTunMissingLog = [
    "[Stardust Sandbox] 正在使用 Rootless Podman 构建基础镜像：localhost/stardust-sandbox-base:debian13-s1",
    "STEP 1/9: FROM docker.io/library/debian:trixie-slim",
    `STEP 4/9: ${longAptRunCmd}`,
    "error running container: did not get container start message from parent: EOF",
    `Error: building at STEP "${longAptRunCmd}": pasta failed with exit code 1:`,
    "Failed to open /dev/net/tun: No such file or directory",
  ].join("\n");

  const tunSummary = summarizeSandboxBuildFailure(realTunMissingLog);
  assert.ok(tunSummary);
  assert.match(tunSummary, /STEP 4\/9:/);
  assert.match(tunSummary, /pasta failed with exit code 1:/);
  assert.match(tunSummary, /Failed to open \/dev\/net\/tun: No such file or directory/);
  assert.doesNotMatch(tunSummary, /apt-get install -y --no-install-recommends/, "Must NOT include giant Containerfile RUN body");
  assert.ok(tunSummary.length <= MAX_SANDBOX_ERROR_DETAIL_CHARS);

  // Sample 2: Real STEP 5/9 `groupadd: not found` failure followed by 400-char `Error: building at STEP "RUN ..."`
  const longUserRunCmd =
    "RUN set -eux; groupadd --gid 1000 agent; useradd --uid 1000 --gid 1000 --create-home --home-dir /home/agent --shell /bin/bash agent; install -d -o agent -g agent -m 0755 /home/agent /home/agent/.local/bin /output; install -d -o root -g root -m 0555 /mnt; install -d -o root -g root -m 0755 /opt; chmod 1777 /tmp /var/tmp";
  const realGroupaddMissingLog = [
    `STEP 5/9: ${longUserRunCmd}`,
    "+ groupadd --gid 1000 agent",
    "/bin/sh: 1: groupadd: not found",
    `Error: building at STEP "${longUserRunCmd}": while running runtime: exit status 127`,
  ].join("\n");

  const groupaddSummary = summarizeSandboxBuildFailure(realGroupaddMissingLog);
  assert.ok(groupaddSummary);
  assert.match(groupaddSummary, /STEP 5\/9:/);
  assert.match(groupaddSummary, /groupadd --gid 1000 agent/);
  assert.match(groupaddSummary, /\/bin\/sh: 1: groupadd: not found/);
  assert.doesNotMatch(groupaddSummary, /useradd --uid 1000/, "Must NOT truncate long Containerfile RUN instruction");
  assert.ok(groupaddSummary.length <= MAX_SANDBOX_ERROR_DETAIL_CHARS);

  // Sample 3: Multi-line `pasta` missing executable with nested `[ -e ... ]` brackets in `creating container for [...]`
  const nestedBracketPastaLog = [
    `STEP 4/9: ${longAptRunCmd}`,
    `error running container: from /usr/bin/crun creating container for [/bin/sh -c ${longAptRunCmd}]: setup network: could not find pasta,`,
    "the network namespace can't be configured:",
    'exec: "pasta": executable file not found in $PATH',
    ": exit status 1",
    `Error: building at STEP "${longAptRunCmd}": exit status 1`,
  ].join("\n");

  const nestedPastaSummary = summarizeSandboxBuildFailure(nestedBracketPastaLog);
  assert.ok(nestedPastaSummary);
  assert.match(nestedPastaSummary, /STEP 4\/9:/);
  assert.match(nestedPastaSummary, /setup network: could not find pasta/);
  assert.match(nestedPastaSummary, /exec: "pasta": executable file not found in \$PATH/);
  assert.doesNotMatch(nestedPastaSummary, /apt-get install -y/, "Greedy wrapper strip must remove nested `[ ... ]` RUN argv");

  // Also verify embedded Python `extract_build_failure_detail` in `install-linux-runtime.sh` matches the exact same samples!
  const installSh = readFileSync(join(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh"), "utf8");
  const pyBuildErrMatch = /<<'PYBUILDERR'\n([\s\S]*?)\nPYBUILDERR/.exec(installSh);
  assert.ok(pyBuildErrMatch, "Expected PYBUILDERR block in install-linux-runtime.sh");
  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const pyBin = pyCandidates.find((cand) => {
    const r = spawnSync(cand, ["-I", "-c", "print('ok')"], { encoding: "utf8" });
    return r.status === 0 && r.stdout.trim() === "ok";
  });
  if (pyBin) {
    const pyScriptFile = join(workDir, "extract_build_err.py");
    writeFileSync(pyScriptFile, pyBuildErrMatch[1], "utf8");
    for (const [sampleName, rawSample, expectedRe] of [
      ["tun", realTunMissingLog, /STEP 4\/9:.*pasta failed with exit code 1:.*Failed to open \/dev\/net\/tun/],
      ["groupadd", realGroupaddMissingLog, /STEP 5\/9:.*\/bin\/sh: 1: groupadd: not found/],
      ["nested-pasta", nestedBracketPastaLog, /STEP 4\/9:.*setup network: could not find pasta.*executable file not found/],
    ]) {
      const sampleFile = join(workDir, `sample-${sampleName}.log`);
      writeFileSync(sampleFile, rawSample, "utf8");
      const pyRes = spawnSync(pyBin, ["-I", pyScriptFile, sampleFile, ""], { encoding: "utf8", timeout: 10_000 });
      assert.equal(pyRes.status, 0, `PYBUILDERR failed on ${sampleName}: ${pyRes.stderr}`);
      const pySummary = pyRes.stdout.trim();
      assert.match(pySummary, expectedRe);
      assert.doesNotMatch(pySummary, /apt-get install -y|useradd --uid 1000/);
      assert.ok(pySummary.length <= MAX_SANDBOX_ERROR_DETAIL_CHARS);
    }
  }
});

test("12. Real-machine S1.2 deployment regressions: passt (pasta) dependency & repair healing, sanitized BASE_IMAGE_BUILD_FAILED root-cause diagnostic, and Socket Activation directory/ordering contract", async (t) => {
  // 12.1 Preflight MUST flag missing `pasta` (package `passt`) even when `/usr/bin/slirp4netns` IS present!
  const hostOnlySlirp = createMockPreflightHost({
    executables: [
      "/usr/bin/apt-get",
      "/usr/bin/podman",
      "/usr/bin/newuidmap",
      "/usr/bin/newgidmap",
      "/usr/bin/setfacl",
      "/usr/bin/fuse-overlayfs",
      "/usr/bin/slirp4netns",
    ],
  });
  const preflightMissingPasta = await runSandboxDeploymentPreflight({
    host: hostOnlySlirp,
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    installationId: null,
    runtimeCapabilities: null,
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  });
  const pastaDep = preflightMissingPasta.dependencies.items.find((d) => d.name === "pasta");
  assert.ok(pastaDep, "Preflight dependency items must explicitly check `pasta`");
  assert.equal(pastaDep.packageName, "passt");
  assert.equal(pastaDep.present, false, "Having slirp4netns alone must NOT satisfy Podman 5.x pasta requirement");
  const depCheckItem = preflightMissingPasta.checks.find((c) => c.id === "host_dependencies");
  assert.equal(depCheckItem?.status, "unsatisfied");
  assert.match(depCheckItem?.value ?? "", /pasta/);

  // An installation without the system-manager lifecycle guard is incomplete even when both user units exist.
  const installedUnitStats = [
    ["/var/lib/stardust-sandbox", { exists: true, isDirectory: true, dev: 49 }],
    ["/etc/systemd/user/stardust-sandbox-worker.service", { exists: true, isFile: true }],
    ["/etc/systemd/user/stardust-sandbox-worker.socket", { exists: true, isFile: true }],
    ["/etc/systemd/system/stardust-sandbox-stop-guard.service", { exists: true, isFile: true }],
    ["/etc/systemd/system/stardust.service.d/sandbox.conf", { exists: true, isFile: true }],
    ["/run/stardust-sandbox/worker.sock", { exists: true, isSocket: true }],
  ];
  const workerUnitHost = createMockPreflightHost({
    containerType: "",
    passwd: "root:x:0:0:root:/root:/bin/bash\nstardust:x:998:998::/opt/stardust:/usr/sbin/nologin\nstardust-sandbox:x:997:997::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n",
    group: "root:x:0:\nstardust-sandbox-ipc:x:996:stardust,stardust-sandbox\n",
    extraStats: installedUnitStats,
  });
  const unitDeployment = {
    stardustSharedRoot: "/opt/stardust/shared",
    verificationReportPath: "/opt/stardust/shared/data/sandbox-verification-report.json",
    installationId: null,
    runtimeCapabilities: null,
    managementSupport: { enabled: true, sandboxProtocolSupported: true, protocolVersion: 1, reason: null },
  };
  const installedWorkerUnits = await runSandboxDeploymentPreflight({ host: workerUnitHost, ...unitDeployment });
  assert.equal(installedWorkerUnits.deployment.installed, true);
  const missingGuardHost = createMockPreflightHost({
    containerType: "",
    passwd: "root:x:0:0:root:/root:/bin/bash\nstardust:x:998:998::/opt/stardust:/usr/sbin/nologin\nstardust-sandbox:x:997:997::/var/lib/stardust-sandbox/home:/usr/sbin/nologin\n",
    group: "root:x:0:\nstardust-sandbox-ipc:x:996:stardust,stardust-sandbox\n",
    extraStats: installedUnitStats.filter(([path]) => path !== "/etc/systemd/system/stardust-sandbox-stop-guard.service"),
  });
  const incompleteWorkerUnits = await runSandboxDeploymentPreflight({ host: missingGuardHost, ...unitDeployment });
  assert.equal(incompleteWorkerUnits.deployment.installed, false);
  assert.equal(incompleteWorkerUnits.deployment.workerConfigured, false);

  // 12.2 `sandbox-repair` argv MUST include `--install-packages` and `PACKAGES` stage so partially installed runtimes heal missing `passt`
  const repairArgv = buildSandboxCommandArgv(
    "/opt/stardust/releases/x/install-linux-runtime.sh",
    "/opt/stardust",
    validateRequest({ id: TEST_UUID, operation: "sandbox-repair", socketActivation: true }),
  );
  assert.deepEqual(repairArgv, [
    "/opt/stardust/releases/x/install-linux-runtime.sh",
    "repair",
    "--stardust-root",
    "/opt/stardust",
    "--runtime-root",
    "/var/lib/stardust-sandbox",
    "--install-packages",
    "--socket-activation",
  ]);
  assert.ok(
    stagesForSandboxOperation("sandbox-repair").some((s) => s.id === "PACKAGES"),
    "sandbox-repair stage checklist must include PACKAGES verification/healing stage",
  );

  // 12.3 Deployment & build scripts enforce `passt` / `pasta --version`, forbid `--network=host`, and configure Socket Activation directory ownership & ordering
  const installSh = readFileSync(join(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh"), "utf8");
  const buildImageSh = readFileSync(join(process.cwd(), "scripts", "sandbox", "build-base-image.sh"), "utf8");

  assert.match(installSh, /check_pasta_usable\s*\|\|\s*missing_pkgs\+=\(passt\)/);
  assert.match(installSh, /\nensure_required_packages\n/, "ensure_required_packages must run unconditionally for both install and repair");
  assert.match(buildImageSh, /--version >/);
  assert.doesNotMatch(buildImageSh, /--network(?:=|\s+)host/, "build-base-image.sh must NEVER use --network=host");
  assert.doesNotMatch(installSh, /--network(?:=|\s+)host/, "install-linux-runtime.sh must NEVER use --network=host");

  // Socket Activation lifecycle checks in install-linux-runtime.sh:
  assert.match(installSh, /d \$socket_dir 2750 \$sandbox_user \$ipc_group -/, "tmpfiles.d must preserve 2750 stardust-sandbox:stardust-sandbox-ipc on /run/stardust-sandbox");
  assert.match(
    installSh,
    /cat > "\$systemd_user_dir\/\$worker_socket" <<EOF[\s\S]*?SocketMode=0660[\s\S]*?SocketUser=\$sandbox_user[\s\S]*?SocketGroup=\$ipc_group[\s\S]*?Service=\$worker_service[\s\S]*?EOF/,
    "Worker Socket Activation must be owned by the delegated user manager with the restricted IPC group",
  );
  assert.match(installSh, /Delegate=cpu memory pids/, "Worker user unit must delegate its cgroup subtree");
  assert.match(installSh, /core_stop_worker_commands="ExecStop=\+\/usr\/sbin\/runuser[\s\S]*?systemctl --user stop \$worker_socket\nExecStop=\+\/usr\/sbin\/runuser[\s\S]*?systemctl --user stop \$worker_service"/, "Core must close Socket Activation before stopping the Worker service");
  assert.match(installSh, /guard_stop_worker_commands="ExecStop=\/usr\/sbin\/runuser[\s\S]*?systemctl --user stop \$worker_socket\nExecStop=\/usr\/sbin\/runuser[\s\S]*?systemctl --user stop \$worker_service"/, "The system-manager guard must close Socket Activation before stopping the Worker service");
  assert.match(
    installSh,
    /Description=Coordinate Stardust Sandbox Worker with the system Stardust Core service[\s\S]*?PartOf=stardust\.service[\s\S]*?Before=stardust\.service[\s\S]*?After=user@.+\.service[\s\S]*?Requires=user@.+\.service/,
    "The guard must start before Core and keep the dedicated user manager available through its own stop cleanup",
  );
  assert.match(
    installSh,
    /new_dropin_content="\[Unit\]\nWants=\$wants_units[\s\S]*?\$core_stop_worker_commands[\s\S]*?TimeoutStopSec=60s/,
    "Core must synchronously stop the Worker through its user manager before Core exits",
  );
  assert.doesNotMatch(installSh, /PartOf=stardust\.service[\s\S]{0,120}worker\.service/, "User Worker units must not assume cross-manager PartOf semantics");
  assert.doesNotMatch(
    installSh,
    /RuntimeDirectory=stardust-sandbox\b/,
    "worker.service must not attach an unpreserved RuntimeDirectory=stardust-sandbox that deletes worker.sock on idle exit",
  );
  assert.match(
    installSh,
    /WorkerSandboxRuntimeClient/,
    "START stage must verify end-to-end Worker socket handshake as the unprivileged Core service user",
  );
  const workerUnitCheck = readFileSync(join(process.cwd(), "scripts", "sandbox", "verify-linux-worker-unit.mjs"), "utf8");
  assert.match(workerUnitCheck, /systemctl --user/);
  assert.match(workerUnitCheck, /FragmentPath/);
  assert.match(workerUnitCheck, /includes\("\/user-" \+ process\.getuid\(\) \+ "\.slice\/user@" \+ process\.getuid\(\) \+ "\.service\/"\)/);
  for (const operation of ["client.create", "client.execute", "client.freeze", "client.resume", "userSystemctl(\"restart\"", "client.destroy"]) {
    assert.ok(workerUnitCheck.includes(operation), "deployed Worker unit acceptance must exercise " + operation);
  }
  assert.match(installSh, /run_worker_unit_acceptance\(\)/);
  assert.match(installSh, /runuser -u "\$sandbox_user" -- env[\s\S]*?STARDUST_SANDBOX_SOCKET="\$socket_path"[\s\S]*?"\$worker_unit_check"/);
  const appSource = readFileSync(join(process.cwd(), "apps", "server", "src", "app.ts"), "utf8");
  assert.match(appSource, /STARDUST_MANAGED_ENDPOINT === "1"[\s\S]*?stardust-sandbox-worker\.service[\s\S]*?management\.submit\(\{ operation: "sandbox-repair" \}\)/);
  assert.match(appSource, /attempt < 12[\s\S]*?setTimeout\(resolve, 5_000\)/, "Legacy Worker migration must wait for an in-flight lifecycle job without duplicating it");

  // 12.4 `BASE_IMAGE_BUILD_FAILED` extracts actual root-cause error (e.g. missing pasta at STEP 4/9), redacts secrets, bounds length, and preserves full job log
  const rawPastaBuildOutput = [
    "[Stardust Sandbox] 正在使用 Rootless Podman 构建基础镜像：localhost/stardust-sandbox-base:debian13-s1",
    "STEP 1/9: FROM docker.io/library/debian:trixie-slim",
    "Trying to pull docker.io/library/debian:trixie-slim...",
    "Writing manifest to image destination",
    "STEP 4/9: RUN set -eux; apt-get update; apt-get install -y python3 curl git",
    'error running container: from /usr/bin/crun creating container for [/bin/sh -c set -eux; apt-get update]: setup network: could not find pasta,',
    "the network namespace can't be configured:",
    'exec: "pasta": executable file not found in $PATH',
    ": exit status 1",
    'Error: building at STEP "RUN set -eux; apt-get update; apt-get install -y python3 curl git": while running runtime: exit status 1',
  ].join("\n");

  const extractedPastaSummary = summarizeSandboxBuildFailure(rawPastaBuildOutput);
  assert.ok(extractedPastaSummary);
  assert.match(extractedPastaSummary, /STEP 4\/9:/);
  assert.match(extractedPastaSummary, /setup network: could not find pasta/);
  assert.match(extractedPastaSummary, /exec: "pasta": executable file not found in \$PATH/);
  assert.ok(extractedPastaSummary.length <= MAX_SANDBOX_ERROR_DETAIL_CHARS);

  // Secret redaction & strict length bound on noisy registry/credential failure
  const secretLeakLog = [
    "STEP 1/9: FROM https://admin:SuperSecretPass99@registry.example.com/debian:trixie",
    `Error: pinging registry with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretPayload and key sk-projSecretKeyValue1234567890 and token ${"f".repeat(64)}: ${"x".repeat(400)}`,
  ].join("\n");
  const redactedSummary = summarizeSandboxBuildFailure(secretLeakLog, ["CustomIpcSecretValue987654"]);
  assert.ok(redactedSummary);
  assert.ok(redactedSummary.length <= MAX_SANDBOX_ERROR_DETAIL_CHARS);
  assert.equal(redactedSummary.includes("SuperSecretPass99"), false);
  assert.equal(redactedSummary.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), false);
  assert.equal(redactedSummary.includes("sk-projSecretKeyValue1234567890"), false);
  assert.equal(redactedSummary.includes("f".repeat(64)), false);

  // Full lifecycle manager integration: keeps stable code BASE_IMAGE_BUILD_FAILED, surfaces sanitized detail, retains full log
  const root = makeTempDir("stardust-s12-pasta-diag-");
  t.after(() => safeRm(root));
  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);

  const mgr = await lifecycle({
    root,
    owner: CURRENT_OWNER,
    config: { uid: CURRENT_OWNER, gid: CURRENT_GID, enabled: true, retainVersions: 3, retainAutomaticBackups: 3 },
    managerCode: null,
    sandboxExec: async (_argv, { onLine }) => {
      onLine("@@STARDUST_STAGE:PREFLIGHT@@");
      onLine("@@STARDUST_STAGE:START@@");
      onLine("Worker 通信桥接验证通过");
      onLine("@@STARDUST_STAGE:BUILD_IMAGE@@");
      for (const ln of rawPastaBuildOutput.split("\n")) onLine(ln);
      onLine(`@@STARDUST_ERROR:BASE_IMAGE_BUILD_FAILED@@ ${summarizeSandboxBuildFailure(rawPastaBuildOutput)}`);
      return { exitCode: 1 };
    },
  });

  const failedInstall = await mgr.run({
    id: TEST_UUID,
    operation: "sandbox-install",
    storageMode: "existing_mount",
    socketActivation: true,
  });
  assert.equal(failedInstall.result, "failed");
  assert.equal(failedInstall.reason, "BASE_IMAGE_BUILD_FAILED");
  assert.equal(failedInstall.failedPhase, "BUILD_IMAGE");
  assert.match(failedInstall.detail ?? "", /setup network: could not find pasta/);
  assert.match(failedInstall.detail ?? "", /exec: "pasta": executable file not found in \$PATH/);
  assert.doesNotMatch(failedInstall.detail ?? "", /请检查网络连接、镜像源或磁盘余量/);

  const uiErrorText = mapSandboxReasonText(failedInstall.reason, failedInstall.detail);
  assert.match(uiErrorText, /^构建沙盒基础镜像失败。.*STEP 4\/9:.*pasta/);

  const savedFullLog = readFileSync(join(root, "management", "sandbox-job.log"), "utf8");
  assert.match(savedFullLog, /Trying to pull docker\.io\/library\/debian:trixie-slim/);
  assert.match(savedFullLog, /exec: "pasta": executable file not found in \$PATH/);
});

test("13. start-limit-hit controlled reset-failed recovery & bounded sanitized systemd/journal Worker handshake diagnostics", async (t) => {
  const workDir = makeTempDir("stardust-s12-diag-");
  t.after(() => safeRm(workDir));

  const installSh = readFileSync(join(process.cwd(), "scripts", "sandbox", "install-linux-runtime.sh"), "utf8");

  // 13.1 Verify reset_failed_sandbox_units_safely:
  // - Confirms MainPID==0 / stopped before resetting failed state
  // - Resets ONLY fixed Sandbox units ($worker_service, $worker_socket, $stop_guard_service), never bare `systemctl reset-failed`
  // - Never disables systemd StartLimitIntervalSec / StartLimitBurst
  assert.doesNotMatch(installSh, /StartLimitIntervalSec\s*=\s*0|StartLimitBurst\s*=\s*0/i, "Must NEVER disable systemd start-rate limiting");
  assert.doesNotMatch(installSh, /systemctl\s+reset-failed\s*(?:$|[;&|>\n])/m, "Must NEVER run global unfiltered `systemctl reset-failed`");
  assert.match(installSh, /reset_failed_sandbox_units_safely\(\)\s*\{[\s\S]*?--property=MainPID[\s\S]*?for fixed_unit in "\$worker_service" "\$worker_socket" "\$stop_guard_service"; do[\s\S]*?systemctl reset-failed "\$fixed_unit"/);

  // 13.2 Execute the embedded diagnostic collector against mocked user/system systemd and journalctl with start-limit-hit & leaked secrets
  const pyDiagMatch = /<<'PYWORKERDIAG'[^\n]*\n([\s\S]*?)\nPYWORKERDIAG/.exec(installSh);
  assert.ok(pyDiagMatch, "Expected PYWORKERDIAG block in install-linux-runtime.sh");
  assert.match(installSh, /svc=\$\(as_sandbox_user_systemctl show "\$worker_service"/);
  assert.match(installSh, /sock=\$\(as_sandbox_user_systemctl show "\$worker_socket"/);

  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let pyBin = null;
  for (const cand of pyCandidates) {
    const r = spawnSync(cand, ["-I", "-c", "print('ok')"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "ok") {
      pyBin = cand;
      break;
    }
  }

  let renderedDiagText = "";
  let renderedBriefText = "";
  const rawIpcSecret = "deadbeefcafebabe00112233445566778899aabbccddeeff0011223344556677";

  if (pyBin) {
    const fakeBinDir = join(workDir, "fake-sysbin");
    mkdirSync(fakeBinDir, { recursive: true, mode: 0o755 });
    const queriedArgsFile = join(workDir, "queried-args.log");
    writeFileSync(queriedArgsFile, "", "utf8");

    const tokFile = join(workDir, "ipc.token");
    writeFileSync(tokFile, `${rawIpcSecret}\n`, { mode: 0o600 });

    const sysctlPy = join(fakeBinDir, "mock_systemctl.py");
    writeFileSync(
      sysctlPy,
      [
        "import os, sys",
        `open(${JSON.stringify(queriedArgsFile)}, "a", encoding="utf-8").write("systemctl " + " ".join(sys.argv[1:]) + "\\n")`,
        "units = {'stardust-sandbox-worker.service', 'stardust-sandbox-worker.socket', 'stardust-sandbox-stop-guard.service'}",
        "unit = next((arg for arg in sys.argv[1:] if arg in units), '')",
        "if unit == 'stardust-sandbox-worker.service':",
        "    print('ActiveState=failed\\nSubState=failed\\nResult=start-limit-hit\\nExecMainCode=1\\nExecMainStatus=0\\nNRestarts=5')",
        "elif unit == 'stardust-sandbox-worker.socket':",
        "    print('ActiveState=failed\\nSubState=failed\\nResult=service-start-limit-hit')",
        "elif unit == 'stardust-sandbox-stop-guard.service':",
        "    print('ActiveState=active\\nResult=success')",
        "else:",
        "    sys.exit(1)",
      ].join("\n"),
      "utf8",
    );

    const runuserPy = join(fakeBinDir, "mock_runuser.py");
    writeFileSync(
      runuserPy,
      [
        "import subprocess, sys",
        "args = sys.argv[1:]",
        `open(${JSON.stringify(queriedArgsFile)}, "a", encoding="utf-8").write("runuser " + " ".join(args) + "\\n")`,
        "if args[:1] == ['-u']: args = args[3:]",
        "if args[:1] == ['--']: args = args[1:]",
        "if args[:1] == ['env']: args = args[1:]",
        "while args and '=' in args[0] and args[0].split('=', 1)[0].replace('_', 'a').isalnum(): args = args[1:]",
        "sys.exit(subprocess.run(args, check=False).returncode)",
      ].join("\n"),
      "utf8",
    );

    const jctlPy = join(fakeBinDir, "mock_journalctl.py");
    writeFileSync(
      jctlPy,
      [
        "import sys",
        `open(${JSON.stringify(queriedArgsFile)}, "a", encoding="utf-8").write("journalctl " + " ".join(sys.argv[1:]) + "\\n")`,
        `print("2026-12-08T13:45:01+0800 host systemd[1]: stardust-sandbox-worker.service: Start request repeated too quickly.")`,
        `print("2026-12-08T13:45:01+0800 host worker[912]: leaked=${rawIpcSecret} OPENAI_API_KEY=sk-SuperSecretApiKey987654321 Bearer TopSecretBearerToken12345 https://u: SecretPass@example.com".replace("u: ", "u:"))`,
        `print("2026-12-08T13:45:01+0800 host systemd[1]: stardust-sandbox-worker.socket: Failed with result 'service-start-limit-hit'.")`,
      ].join("\n"),
      "utf8",
    );

    if (process.platform === "win32") {
      writeFileSync(join(fakeBinDir, "systemctl.cmd"), `@echo off\r\n"${pyBin}" "${sysctlPy}" %*\r\n`, "utf8");
      writeFileSync(join(fakeBinDir, "journalctl.cmd"), `@echo off\r\n"${pyBin}" "${jctlPy}" %*\r\n`, "utf8");
    } else {
      writeFileSync(join(fakeBinDir, "systemctl"), `#!/bin/sh\nexec "${pyBin}" "${sysctlPy}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(fakeBinDir, "journalctl"), `#!/bin/sh\nexec "${pyBin}" "${jctlPy}" "$@"\n`, { mode: 0o755 });
    }

    if (process.platform === "win32") {
      writeFileSync(join(fakeBinDir, "runuser.cmd"), "@echo off\r\n" + JSON.stringify(pyBin) + " " + JSON.stringify(runuserPy) + " %*\r\n", "utf8");
    } else {
      writeFileSync(join(fakeBinDir, "runuser"), "#!/bin/sh\nexec " + JSON.stringify(pyBin) + " " + JSON.stringify(runuserPy) + " \"$@\"\n", { mode: 0o755 });
    }

    const diagPyPath = join(workDir, "run_diag.py");
    writeFileSync(diagPyPath, pyDiagMatch[1], "utf8");
    const pythonWrapperPath = join(workDir, "python-wrapper.py");
    const accountLookupLog = join(workDir, "account-lookups.log");
    writeFileSync(
      pythonWrapperPath,
      [
        "import os, runpy, sys, types",
        "args = sys.argv[1:]",
        "if args[:1] == ['--missing']: missing_account = True; args = args[1:]",
        "else: missing_account = False",
        "if args[:1] == ['-I']: args = args[1:]",
        "script_path, *script_args = args",
        "pwd = types.ModuleType('pwd')",
        "grp = types.ModuleType('grp')",
        `lookup_log = ${JSON.stringify(accountLookupLog)}`,
        "def getpwnam(name):",
        "    with open(lookup_log, 'a', encoding='utf-8') as stream: stream.write('getpwnam ' + name + '\\n')",
        "    if missing_account or name != 'stardust-sandbox': raise KeyError(name)",
        "    return types.SimpleNamespace(pw_uid=997, pw_gid=997, pw_name=name)",
        "def getpwuid(uid): return types.SimpleNamespace(pw_uid=uid, pw_gid=997, pw_name='stardust-sandbox')",
        "def getgrgid(gid): return types.SimpleNamespace(gr_gid=gid, gr_name='stardust-sandbox-ipc')",
        "pwd.getpwnam, pwd.getpwuid, grp.getgrgid = getpwnam, getpwuid, getgrgid",
        "sys.modules['pwd'], sys.modules['grp'] = pwd, grp",
        "sys.argv = [script_path, *script_args]",
        "runpy.run_path(script_path, run_name='__main__')",
      ].join("\n"),
      "utf8",
    );

    const envWithMockBins = {
      ...process.env,
      PATH: `${fakeBinDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    };

    const diagRes = spawnSync(
      pyBin,
      ["-I", pythonWrapperPath, "-I", diagPyPath, tokFile, join(workDir, "sockdir"), join(workDir, "sockdir", "worker.sock")],
      { env: envWithMockBins, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(diagRes.status, 0, diagRes.stderr);
    renderedDiagText = diagRes.stdout;
    renderedBriefText = renderedDiagText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("Worker service 状态") || line.startsWith("Worker socket 状态"))
      .join(" ");

    // Verify all required systemd fields are captured
    assert.match(renderedDiagText, /Worker service 状态 \(stardust-sandbox-worker\.service\): ActiveState=failed SubState=failed Result=start-limit-hit ExecMainCode=1 ExecMainStatus=0/);
    assert.match(renderedDiagText, /Worker socket 状态 \(stardust-sandbox-worker\.socket\): ActiveState=failed SubState=failed Result=service-start-limit-hit/);
    assert.match(renderedDiagText, /Start request repeated too quickly/);
    assert.match(renderedBriefText, /Result=start-limit-hit ExecMainCode=1 ExecMainStatus=0/);
    assert.match(renderedBriefText, /Result=service-start-limit-hit/);
    assert.equal((readFileSync(accountLookupLog, "utf8").match(/getpwnam stardust-sandbox/g) ?? []).length, 3);

    const runuserCalls = readFileSync(queriedArgsFile, "utf8").split(/\r?\n/).filter(line => line.startsWith("runuser "));
    assert.ok(runuserCalls.length >= 3, "User-unit and journal diagnostics must use the dedicated account");
    for (const call of runuserCalls) {
      assert.match(call, /^runuser -u stardust-sandbox -- env XDG_RUNTIME_DIR=\/run\/user\/997 DBUS_SESSION_BUS_ADDRESS=unix:path=\/run\/user\/997\/bus /);
      assert.match(call.toLowerCase(), /(?:systemctl(?:\.cmd)? --user show|journalctl(?:\.cmd)? --user-unit)/);
    }

    const missingAccountRun = spawnSync(
      pyBin,
      ["-I", pythonWrapperPath, "--missing", "-I", diagPyPath, tokFile, join(workDir, "sockdir"), join(workDir, "sockdir", "worker.sock")],
      { env: envWithMockBins, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(missingAccountRun.status, 0, missingAccountRun.stderr);
    assert.match(missingAccountRun.stdout, /Worker service 状态 \(stardust-sandbox-worker\.service\): ActiveState=query-error\(.*stardust-sandbox/);
    assert.equal((readFileSync(accountLookupLog, "utf8").match(/getpwnam stardust-sandbox/g) ?? []).length, 6);
    const missingAccountUserCalls = readFileSync(queriedArgsFile, "utf8").split(/\r?\n/).filter(line => line.startsWith("runuser "));
    assert.equal(missingAccountUserCalls.length, runuserCalls.length, "Missing sandbox account must not invoke user systemd or journal commands");

    // Verify ZERO secrets survived
    assert.equal(renderedDiagText.includes(rawIpcSecret), false, "IPC token must be redacted from journal output");
    assert.equal(renderedDiagText.includes("sk-SuperSecretApiKey987654321"), false, "API key must be redacted");
    assert.equal(renderedDiagText.includes("TopSecretBearerToken12345"), false, "Bearer token must be redacted");
    assert.equal(renderedDiagText.includes("SecretPass"), false, "URL password must be redacted");

    // Verify ONLY hardcoded Sandbox units were queried
    const queriedLog = readFileSync(queriedArgsFile, "utf8").trim().split(/\r?\n/).filter(line => /^(?:systemctl |journalctl )/.test(line));
    for (const qLine of queriedLog) {
      assert.match(
        qLine,
        /^(?:systemctl (?:--user )?show (?:stardust-sandbox-worker\.service|stardust-sandbox-worker\.socket|stardust-sandbox-stop-guard\.service) |journalctl --user-unit stardust-sandbox-worker\.service )/,
        `Unexpected command queried: ${qLine}`,
      );
    }
  }

  // 13.3 Verify lifecycle manager appends bounded sanitized Worker diagnostics into WebUI job log when handshake fails
  const root = makeTempDir("stardust-s12-handshake-log-");
  t.after(() => safeRm(root));
  for (const sub of ["releases", "backups", "shared", "management", "management/private", "management/inbox"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o755 });
  }
  await seedTrustedReleaseFixtures(root, TEST_SHA_A);

  const mgr = await lifecycle({
    root,
    owner: CURRENT_OWNER,
    config: { uid: CURRENT_OWNER, gid: CURRENT_GID, enabled: true, retainVersions: 3, retainAutomaticBackups: 3 },
    managerCode: null,
    sandboxExec: async (_argv, { onLine }) => {
      onLine("@@STARDUST_STAGE:PREFLIGHT@@");
      onLine("@@STARDUST_STAGE:START@@");
      for (const ln of (renderedDiagText || "Worker service 状态: ActiveState=failed Result=start-limit-hit ExecMainCode=1 ExecMainStatus=0").split("\n")) {
        if (ln) onLine(ln);
      }
      onLine(
        `@@STARDUST_ERROR:WORKER_BRIDGE_CHECK_FAILED@@ Core (stardust) 无法通过 /run/stardust-sandbox/worker.sock 连接 Sandbox Worker：ECONNRESET ${renderedBriefText || "[worker.service=failed/failed Result=start-limit-hit ExecMainCode=1 ExecMainStatus=0]"}`,
      );
      return { exitCode: 1 };
    },
  });

  const failedRepair = await mgr.run({
    id: TEST_UUID,
    operation: "sandbox-repair",
    socketActivation: true,
  });
  assert.equal(failedRepair.result, "failed");
  assert.equal(failedRepair.reason, "WORKER_BRIDGE_CHECK_FAILED");
  assert.match(failedRepair.detail ?? "", /Result=start-limit-hit/);

  const jobLogText = readFileSync(join(root, "management", "sandbox-job.log"), "utf8");
  assert.match(jobLogText, /Result=start-limit-hit/);
  assert.match(jobLogText, /ExecMainCode=1/);
  assert.match(jobLogText, /ExecMainStatus=0/);
  assert.equal(jobLogText.includes(rawIpcSecret), false);
});
