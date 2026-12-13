import { readFile } from "node:fs/promises";
import { posix } from "node:path";

export type SandboxMemoryBudget = {
  limitBytes: number;
  remainingBytes: number;
  reserveBytes: number;
  recoveryBytes: number;
  currentBytes?: number;
  reclaimableCacheBytes?: number;
};

export type SandboxMemoryObservation = { sampledAtMs: number } & (
  | { status: "available"; budgets: readonly SandboxMemoryBudget[]; events: Readonly<Record<string, number>> }
  | { status: "unavailable"; reason: "unsupported" | "unlimited" | "unreadable" | "invalid" | "stale" }
);

export type SandboxMemoryObserver = (signal: AbortSignal) => Promise<SandboxMemoryObservation>;

const MiB = 1024 * 1024;

function counter(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new SyntaxError("Invalid cgroup counter");
  }
  return Number(value);
}

function limit(value: string): number {
  return value === "max" ? Infinity : counter(value);
}

function counters(text: string): Record<string, number> {
  return Object.fromEntries(text.trim().split("\n").map((line) => {
    const [name, value, extra] = line.trim().split(/\s+/);
    if (!name || extra) throw new SyntaxError("Invalid cgroup counter row");
    return [name, counter(value)];
  }));
}

function mountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * The packaged topology places Core and Worker in system.slice. Rootless Podman
 * uses either that Worker subtree or a user.slice subtree in the same systemd
 * instance. Only their common ancestor and its parents cover all three.
 */
export function createSandboxMemoryObserver(options: {
  now: () => number;
  platform?: NodeJS.Platform;
  readText?: (path: string, signal: AbortSignal) => Promise<string>;
}): SandboxMemoryObserver {
  const readText = options.readText ?? ((path, signal) => readFile(path, { encoding: "utf8", signal }));
  return async (signal) => {
    const sampledAtMs = options.now();
    if ((options.platform ?? process.platform) !== "linux") {
      return { status: "unavailable", reason: "unsupported", sampledAtMs };
    }
    try {
      const [membership, mountInfo] = await Promise.all([
        readText("/proc/self/cgroup", signal),
        readText("/proc/self/mountinfo", signal),
      ]);
      const core = membership.split("\n").find(line => line.startsWith("0::"))?.slice(3);
      const coreSuffix = "/system.slice/stardust.service";
      if (!core?.endsWith(coreSuffix) || posix.normalize(core) !== core) {
        return { status: "unavailable", reason: "unsupported", sampledAtMs };
      }

      const mount = mountInfo.split("\n").map(line => {
        const [metadata, fs] = line.split(" - ");
        const [, , , root, target] = metadata!.split(" ");
        return fs?.startsWith("cgroup2 ") && root === "/" && target?.startsWith("/")
          ? mountPath(target)
          : null;
      }).find(target => target !== null);
      if (!mount) return { status: "unavailable", reason: "unsupported", sampledAtMs };

      // Validate that this mount presents the same view as /proc/self/cgroup.
      await readText(posix.join(mount, core, "cgroup.type"), signal);
      const budgets: SandboxMemoryBudget[] = [];
      const events: Record<string, number> = {};
      let scope = core.slice(0, -coreSuffix.length) || "/";
      for (;;) {
        const directory = posix.join(mount, scope);
        const read = async (name: string) => (await readText(posix.join(directory, name), signal)).trim();
        let max: number;
        try {
          max = limit(await read("memory.max"));
        } catch (err) {
          // The controller cannot impose limits on the kernel's global root.
          // A namespaced, limited root exposes the normal control files.
          if (scope === "/" && errno(err) === "ENOENT") {
            try {
              await read("memory.current");
            } catch (currentErr) {
              if (errno(currentErr) === "ENOENT") {
                const controllers = (await read("cgroup.controllers")).split(/\s+/);
                if (controllers.includes("memory")) break;
                return { status: "unavailable", reason: "unsupported", sampledAtMs };
              }
              throw currentErr;
            }
          }
          throw err;
        }

        const [highText, currentText, statText, eventText] = await Promise.all([
          read("memory.high").catch(err => {
            if (errno(err) === "ENOENT") return "max";
            throw err;
          }),
          read("memory.current"),
          read("memory.stat"),
          read("memory.events"),
        ]);
        const high = limit(highText);
        const budget = Math.min(max, high);
        const current = counter(currentText);
        const stat = counters(statText);
        const layerEvents = counters(eventText);
        for (const name of ["file", "shmem", "inactive_file"]) {
          if (stat[name] === undefined) throw new SyntaxError("Incomplete memory.stat");
        }
        for (const name of ["high", "max", "oom", "oom_kill"]) {
          if (layerEvents[name] === undefined) throw new SyntaxError("Incomplete memory.events");
          events[name] = Math.max(events[name] ?? 0, layerEvents[name]);
        }
        if (Number.isFinite(budget) && budget > 0) {
          const cache = Math.min(
            stat.inactive_file!,
            Math.max(0, stat.file! - stat.shmem! - (stat.file_dirty ?? 0) - (stat.file_writeback ?? 0)),
            current,
          );
          const reserveBytes = Math.floor(Math.min(Math.max(256 * MiB, budget * 0.15), budget * 0.25));
          budgets.push({
            limitBytes: budget,
            remainingBytes: Math.max(0, budget - (current - cache)),
            reserveBytes,
            recoveryBytes: Math.min(budget, reserveBytes + Math.ceil(budget * 0.05)),
            currentBytes: current,
            reclaimableCacheBytes: cache,
          });
        } else if (budget === 0) {
          throw new SyntaxError("Zero cgroup budget");
        }
        if (scope === "/") break;
        scope = posix.dirname(scope);
      }
      if (options.now() - sampledAtMs >= 15_000) {
        return { status: "unavailable", reason: "stale", sampledAtMs };
      }
      return budgets.length
        ? { status: "available", budgets, events, sampledAtMs }
        : { status: "unavailable", reason: "unlimited", sampledAtMs };
    } catch (err) {
      signal.throwIfAborted();
      return { status: "unavailable", reason: err instanceof SyntaxError ? "invalid" : "unreadable", sampledAtMs };
    }
  };
}

