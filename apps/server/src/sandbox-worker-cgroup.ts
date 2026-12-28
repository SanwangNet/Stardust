import { mkdir, readFile, statfs, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import type { SandboxResourceLimits } from "./sandbox-runtime.js";

const cgroupMount = "/sys/fs/cgroup";
const service = "/system.slice/stardust-sandbox-worker.service";
const workerGroup = service + "/worker";
export const workerContainerCgroupParent = service + "/containers";
const controllers = ["cpu", "memory", "pids"];

function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

export function unifiedProcessCgroup(procCgroup: string): string | undefined {
  return procCgroup.split("\n").find(line => line.startsWith("0::"))?.slice(3);
}

async function ensureGroup(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function enableControllers(group: string): Promise<void> {
  const available = words(await readFile(group + "/cgroup.controllers", "utf8"));
  const missing = controllers.filter(name => !available.includes(name));
  if (missing.length > 0) throw new Error("Unavailable cgroup controllers in " + group + ": " + missing.join(", "));
  const procs = (await readFile(group + "/cgroup.procs", "utf8")).trim();
  if (procs) throw new Error("Delegated cgroup must contain no direct processes: " + group);
  const controlFile = group + "/cgroup.subtree_control";
  const current = words(await readFile(controlFile, "utf8"));
  if (!controllers.every(name => current.includes(name))) {
    await writeFile(controlFile, controllers.map(name => "+" + name).join(" "));
    const enabled = words(await readFile(controlFile, "utf8"));
    if (!controllers.every(name => enabled.includes(name))) throw new Error("Failed to enable cgroup controllers in " + group);
  }
}

/** Run before starting any Podman child, in the non-root systemd Worker itself. */
export async function prepareWorkerContainerCgroups(): Promise<void> {
  const current = unifiedProcessCgroup(await readFile("/proc/self/cgroup", "utf8"));
  if (current !== service && current !== workerGroup) {
    throw new Error("Worker is outside the expected delegated service cgroup: " + (current ?? "no unified cgroup"));
  }
  if ((await statfs(cgroupMount)).type !== 0x63677270) throw new Error("Worker requires a cgroup v2 filesystem");
  if (current === service) {
    await ensureGroup(cgroupMount + workerGroup);
    await writeFile(cgroupMount + workerGroup + "/cgroup.procs", String(process.pid));
  }
  const moved = unifiedProcessCgroup(await readFile("/proc/self/cgroup", "utf8"));
  if (moved !== workerGroup) throw new Error("Worker did not enter its cgroup leaf");
  await enableControllers(cgroupMount + service);
  await ensureGroup(cgroupMount + workerContainerCgroupParent);
  await enableControllers(cgroupMount + workerContainerCgroupParent);
}

export function assertContainerCgroupLimits(
  files: { cpu: string; memory: string; pids: string },
  resources: Pick<SandboxResourceLimits, "cpus" | "memoryBytes" | "pidsLimit">,
): void {
  const [quotaRaw, periodRaw, extra] = words(files.cpu);
  const quota = Number(quotaRaw);
  const period = Number(periodRaw);
  const memory = Number(files.memory.trim());
  const pids = Number(files.pids.trim());
  if (extra || !Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota <= 0 || period <= 0 ||
    Math.abs(quota - resources.cpus * period) > 1 ||
    !Number.isSafeInteger(memory) || memory <= 0 || memory > resources.memoryBytes || resources.memoryBytes - memory >= 65536 ||
    pids !== resources.pidsLimit) {
    throw new Error(`Unexpected container cgroup limits: cpu.max=${files.cpu.trim()}, memory.max=${files.memory.trim()}, pids.max=${files.pids.trim()}`);
  }
}

export async function inspectWorkerContainerCgroup(
  pid: number | null,
  containerId: string | null,
  resources: Pick<SandboxResourceLimits, "cpus" | "memoryBytes" | "pidsLimit">,
): Promise<{ path: string; processPath: string; cpu: string; memory: string; pids: string; freeze: string; frozen: string }> {
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 1 || !containerId || !/^[a-f0-9]{64}$/.test(containerId)) {
    throw new Error("Container inspect did not identify a host PID and full container ID");
  }
  const path = workerContainerCgroupParent + "/libpod-" + containerId;
  const processPath = unifiedProcessCgroup(await readFile(`/proc/${pid}/cgroup`, "utf8"));
  if (!processPath || posix.normalize(processPath) !== processPath ||
    (processPath !== path && !processPath.startsWith(path + "/"))) {
    throw new Error("Container PID is outside its dedicated cgroup: " + (processPath ?? "no unified cgroup"));
  }
  const read = async (name: string) => (await readFile(cgroupMount + path + "/" + name, "utf8")).trim();
  const [cpu, memory, pids, freeze, events] = await Promise.all([
    read("cpu.max"), read("memory.max"), read("pids.max"), read("cgroup.freeze"), read("cgroup.events"),
  ]);
  assertContainerCgroupLimits({ cpu, memory, pids }, resources);
  const frozen = events.match(/^frozen ([01])$/m)?.[1];
  if (!/^[01]$/.test(freeze) || frozen === undefined || !/^populated 1$/m.test(events)) {
    throw new Error("Container cgroup has no observable populated freezer state: " + path);
  }
  return { path, processPath, cpu, memory, pids, freeze, frozen };
}
