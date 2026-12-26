#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "linux" || process.getuid?.() === 0) {
  throw new Error("Run as the unprivileged account that owns the deployed Worker unit on Linux.");
}

const clientModulePath = fileURLToPath(new URL("../../sandbox-worker-client.js", import.meta.url));
const { WorkerSandboxRuntimeClient } = await import(pathToFileURL(clientModulePath).href);
const unitName = "stardust-sandbox-worker.service";
const socketPath = process.env.STARDUST_SANDBOX_SOCKET?.trim();
const tokenFilePath = process.env.STARDUST_SANDBOX_TOKEN_FILE?.trim();
const runtimeRoot = process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim();
assert.ok(socketPath && tokenFilePath && runtimeRoot, "Run with the deployed Worker environment values.");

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
assert.match(fragmentPath, /^\/etc\/systemd\/user\/stardust-sandbox-worker\.service$/);
assert.match(getProperty(unitProps, "Delegate").toLowerCase(), /^(?:yes|.+(?:cpu|memory|pids).+)$/);

const client = new WorkerSandboxRuntimeClient({
  durableRuntimeRoot: runtimeRoot,
  socketPath,
  tokenFilePath,
});
const signal = AbortSignal.timeout(180_000);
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
