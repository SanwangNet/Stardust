#!/usr/bin/env node
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function verifyWorkerUnitFragment(fragmentPath, installedPath) {
  assert.ok(isAbsolute(fragmentPath), "Worker FragmentPath must be absolute");
  const installed = await lstat(installedPath);
  assert.ok(installed.isFile(), `Installed Worker unit must be a regular file: ${installedPath}`);
  const [fragment, expected] = await Promise.all([realpath(fragmentPath), realpath(installedPath)]);
  assert.equal(fragment, expected,
    `Worker FragmentPath ${fragmentPath} does not resolve to the installed unit at ${installedPath}`);
  return installed;
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url);
if (isMain) await verifyWorkerUnitLifecycle();

async function verifyWorkerUnitLifecycle() {

  if (process.platform !== "linux" || process.getuid?.() === 0) {
    throw new Error("Run as the unprivileged account that owns the deployed Worker unit on Linux.");
  }

  const clientModulePath = fileURLToPath(new URL("../../sandbox-worker-client.js", import.meta.url));
  const { WorkerSandboxRuntimeClient } = await import(pathToFileURL(clientModulePath).href);
  const unitName = "stardust-sandbox-worker.service";
  const socketPath = process.env.STARDUST_SANDBOX_SOCKET?.trim();
  const tokenFilePath = process.env.STARDUST_SANDBOX_TOKEN_FILE?.trim();
  const runtimeRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim();
  const coreDataRoot = process.env.STARDUST_SANDBOX_TEST_CORE_DATA_ROOT?.trim();
  const selfCheckReportPath = process.env.STARDUST_SANDBOX_SELFCHECK_REPORT_PATH?.trim();
  const storageMode = process.env.STARDUST_SANDBOX_TEST_STORAGE_MODE?.trim();
  assert.ok(socketPath && tokenFilePath && runtimeRoot, "Run with the deployed Worker environment values.");
  assert.ok(coreDataRoot && selfCheckReportPath, "Run with an isolated Core data directory and a completed A–H report.");
  assert.ok(["existing_mount", "loopback_image"].includes(storageMode), "Worker acceptance requires dedicated runtime-volume protection.");
  assert.ok(!coreDataRoot.startsWith(runtimeRoot + "/"), "Test Core data must be outside the Worker runtime root.");

  function userSystemctl(...args) {
    const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `systemctl --user ${args.join(" ")} failed: ${(result.stderr || "").slice(0, 800)}`);
    return result.stdout.trim();
  }

  function getProperty(output, key) {
    return output.split(/\r?\n/).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
  }

  const unitProps = userSystemctl("show", unitName, "--property=FragmentPath,Delegate,ControlGroup");
  const fragmentPath = getProperty(unitProps, "FragmentPath");
  // Ubuntu may load this unit through /etc/xdg/systemd/user, a directory symlink.
  const installedUnit = await verifyWorkerUnitFragment(fragmentPath, `/etc/systemd/user/${unitName}`);
  assert.equal(installedUnit.uid, 0, "Installed Worker unit must be owned by root");
  assert.equal(installedUnit.mode & 0o022, 0, "Installed Worker unit must not be group- or world-writable");
  assert.match(getProperty(unitProps, "Delegate").toLowerCase(), /^(?:yes|.+(?:cpu|memory|pids).+)$/);

  const client = new WorkerSandboxRuntimeClient({
    durableRuntimeRoot: coreDataRoot,
    socketPath,
    tokenFilePath,
  });
  const signal = AbortSignal.timeout(180_000);
  const initialCapabilities = await client.probe({ mode: "lightweight", signal });
  assert.equal(initialCapabilities.workerBridge.connected, true);
  assert.equal(initialCapabilities.podmanInstalled, true);
  assert.equal(initialCapabilities.baseImagePresent, true);
  assert.notEqual(initialCapabilities.diskProtection.effectiveProtectionLevel, "none");

  const rawReportStat = await lstat(selfCheckReportPath);
  assert.equal(rawReportStat.isFile(), true, "A–H report must be a regular file");
  assert.equal(rawReportStat.isSymbolicLink(), false, "A–H report must not be a symlink");
  assert.equal(rawReportStat.nlink, 1, "A–H report must not have additional hard links");
  assert.equal(rawReportStat.uid, process.getuid(), "A–H report must belong to the current Core test account");
  assert.equal(rawReportStat.mode & 0o777, 0o600, "A–H report must retain private Core permissions");
  const rawReport = JSON.parse(await readFile(selfCheckReportPath, "utf8"));
  assert.equal(rawReport.overallPassed, true, "Worker unit acceptance requires a successful real A–H self-check report");
  assert.equal(rawReport.baseImage, initialCapabilities.baseImageName, "A–H report must attest the currently installed base image");
  assert.deepEqual(
    rawReport.scenarios?.map(scenario => scenario.id),
    ["A", "B", "C", "D", "E", "F", "G", "H"],
    "Worker unit acceptance requires the complete ordered A–H scenario set",
  );
  assert.ok(rawReport.scenarios.every(scenario => scenario.passed === true));
  const installationId = await client.ensureInstallationId();
  await mkdir(coreDataRoot, { recursive: true, mode: 0o700 });
  const reportPath = client.verificationReportFilePath;
  const report = {
    ...rawReport,
    baseImage: initialCapabilities.baseImageName,
    baseImageId: initialCapabilities.baseImageId ?? rawReport.baseImageId ?? null,
    podmanVersion: initialCapabilities.podmanVersion ?? rawReport.podmanVersion,
    capabilities: {
      ...rawReport.capabilities,
      ...initialCapabilities,
      diskProtection: {
        ...rawReport.capabilities?.diskProtection,
        ...initialCapabilities.diskProtection,
      },
    },
    environmentIdentity: {
      installationId,
      baseImageId: initialCapabilities.baseImageId ?? rawReport.baseImageId ?? null,
      podmanVersion: initialCapabilities.podmanVersion ?? rawReport.podmanVersion ?? null,
      runtimeUid: process.getuid(),
      subuidRange: null,
      subgidRange: null,
      storageDriver: initialCapabilities.storageDriver ?? null,
      cgroupVersion: initialCapabilities.cgroupVersion ?? "v2",
      storageMode,
      graphRootDev: initialCapabilities.diskProtection.graphRootDev ?? null,
    },
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await chmod(reportPath, 0o600);
  const reportStat = await lstat(reportPath);
  assert.equal(reportStat.isFile(), true);
  assert.equal(reportStat.isSymbolicLink(), false);
  assert.equal(reportStat.mode & 0o777, 0o600);
  assert.equal(await lstat(`${runtimeRoot}/worker-state/sandbox-verification-report.json`).then(() => true, () => false), false);

  const capabilities = await client.probe({ mode: "lightweight", signal });
  assert.equal(capabilities.status, "available");
  assert.equal(capabilities.probeMode, "verified");
  assert.equal(capabilities.workerBridge.connected, true);

  const workerPid = capabilities.workerBridge.workerPid;
  assert.ok(Number.isInteger(workerPid) && workerPid > 1);
  const cgroupText = await readFile(`/proc/${workerPid}/cgroup`, "utf8");
  assert.match(cgroupText, new RegExp(`/user-${process.getuid()}\\.slice/user@${process.getuid()}\\.service/`));
  assert.match(cgroupText, /stardust-sandbox-worker\.service/);

  const sandboxId = `sbx-unit-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  let created = false;
  try {
    created = true;
    await client.create({ id: sandboxId, displayName: "systemd delegated Worker acceptance", networkMode: "none", signal });
    await client.start(sandboxId, { signal });
    const firstExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(firstExec.exitCode, 0);

    await client.freeze(sandboxId, { signal });
    assert.equal((await client.inspect(sandboxId, { signal })).state, "frozen");
    await client.resume(sandboxId, { signal });
    const resumedExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(resumedExec.exitCode, 0);

    userSystemctl("restart", unitName);
    for (let attempt = 0; attempt < 20; attempt++) {
      const recovered = await client.probe({ mode: "lightweight", signal });
      if (recovered.workerBridge.connected && recovered.status === "available") break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const afterRestart = await client.probe({ mode: "lightweight", signal });
    assert.equal(afterRestart.workerBridge.connected, true);
    assert.equal(afterRestart.status, "available");
    assert.ok(Number.isInteger(afterRestart.workerBridge.workerPid) && afterRestart.workerBridge.workerPid > 1);
    const restartedWorkerCgroup = await readFile("/proc/" + afterRestart.workerBridge.workerPid + "/cgroup", "utf8");
    assert.ok(restartedWorkerCgroup.includes("/user-" + process.getuid() + ".slice/user@" + process.getuid() + ".service/"));
    assert.ok(restartedWorkerCgroup.includes("stardust-sandbox-worker.service"));
    await client.start(sandboxId, { signal });
    const restartExec = await client.execute(sandboxId, { argv: ["/bin/true"], signal });
    assert.equal(restartExec.exitCode, 0);
    await client.destroy(sandboxId, { signal });
    created = false;
    console.log("Production user-unit Worker acceptance passed: create, exec, freeze, wake, restart, exec, destroy.");
  } finally {
    if (created) {
      await client.destroy(sandboxId, { signal });
    }
  }
}
