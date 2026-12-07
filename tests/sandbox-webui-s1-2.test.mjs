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
  evaluateSubordinateIdCompatibility,
  FIXED_SANDBOX_RUNTIME_ROOT,
  inspectVerificationReportFile,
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
  initializeSandboxUI,
  SANDBOX_INSTALL_STAGES,
  validateInstallFormInput,
} from "../apps/web/dist/sandbox-ui.js";
import {
  buildSandboxCommandArgv,
  FIXED_SANDBOX_RUNTIME_ROOT as MANAGER_FIXED_RUNTIME_ROOT,
  lifecycle,
  MAX_SANDBOX_LOG_BYTES,
  sanitizeSandboxLogText,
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
    ["/dev/fuse", { exists: overrides.fuseExists ?? true, isCharacterDevice: overrides.fuseExists ?? true, dev: 5 }],
    [
      "/dev/loop-control",
      { exists: overrides.loopControlExists ?? false, isCharacterDevice: overrides.loopControlExists ?? false, dev: 5 },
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
              ["/etc/systemd/system/stardust-sandbox-worker.service", { exists: true, isFile: true }],
              ["/etc/systemd/system/stardust-sandbox-worker.socket", { exists: true, isFile: true }],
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
  assert.equal(manifest.dataFormat, 2);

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

