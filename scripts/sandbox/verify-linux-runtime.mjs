#!/usr/bin/env node
// @ts-check
/**
 * Stardust Sandbox S1 — Standalone Linux Technical Self-Check CLI
 *
 * Explicitly invoked by a Linux administrator (as the unprivileged sandbox user, NOT root)
 * to verify real Rootless Podman capabilities across Scenarios A through H without touching
 * real user Storage, SQLite databases, production Worker state, or existing containers.
 *
 * Usage:
 *   node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check [--report-out <file>] [--runtime-root <dir>] [--base-image <tag>]
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * @typedef {typeof import("../../apps/server/src/podman-runtime.js")} PodmanRuntimeModule
 * @typedef {typeof import("../../apps/server/src/sandbox-worker.js")} SandboxWorkerModule
 * @typedef {typeof import("../../apps/server/src/sandbox-worker-client.js")} SandboxWorkerClientModule
 * @typedef {typeof import("../../apps/server/src/storage-service.js")} StorageServiceModule
 * @typedef {typeof import("../../apps/server/src/logger.js")} LoggerModule
 * @typedef {import("../../apps/server/src/podman-runtime.js").PodmanRuntime} PodmanRuntimeInstance
 * @typedef {import("../../apps/server/src/sandbox-worker.js").SandboxWorkerServer} SandboxWorkerServerInstance
 * @typedef {import("../../apps/server/src/sandbox-worker-client.js").WorkerSandboxRuntimeClient} WorkerSandboxRuntimeClientInstance
 * @typedef {import("../../apps/server/src/storage-service.js").StarcoreDescriptor} StarcoreDescriptor
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").RuntimeCapabilities} RuntimeCapabilities
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxExecuteRequest} SandboxExecuteRequest
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxExecuteResult} SandboxExecuteResult
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxVerificationReport} SandboxVerificationReport
 * @typedef {import("../../apps/server/src/sandbox-runtime.js").SandboxVerificationScenarioResult} SandboxVerificationScenarioResult
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Support both packaged release layout (`/opt/stardust/current/apps/server/dist/sandbox/scripts`)
// and repository source layout (`<repo>/scripts/sandbox`).
const isPackagedDistLayout = existsSync(join(resolve(__dirname, "..", ".."), "podman-runtime.js"));
const serverDistDir = isPackagedDistLayout
  ? resolve(__dirname, "..", "..")
  : resolve(__dirname, "..", "..", "apps", "server", "dist");
const detectedAppRoot = isPackagedDistLayout
  ? resolve(serverDistDir, "..", "..", "..")
  : resolve(__dirname, "..", "..");

// Reserve >= 640 MiB when selecting temp parent so StorageService's 512 MiB minFreeDiskBytes check
// does not fail on tiny RAM-backed tmpfs mounts when /var/tmp has ample rootfs disk space.
const PREFERRED_TEMP_FREE_BYTES = 640n * 1024n * 1024n;
const MAX_UNIX_SOCKET_BYTES = 100;

/**
 * Normalize path casing on Windows for accurate lexical containment comparison while keeping POSIX case-sensitive.
 *
 * @param {string} p
 * @returns {string}
 */
function normalizeForComparison(p) {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True if `candidatePath` equals `parentPath` or resides inside `parentPath`.
 *
 * @param {string} parentPath
 * @param {string} candidatePath
 * @returns {boolean}
 */
export function isInsideOrSamePath(parentPath, candidatePath) {
  const normParent = normalizeForComparison(parentPath);
  const normCandidate = normalizeForComparison(candidatePath);
  const rel = relative(normParent, normCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * True ONLY when neither path equals nor contains the other.
 *
 * @param {string} firstPath
 * @param {string} secondPath
 * @returns {boolean}
 */
export function arePathsNonOverlapping(firstPath, secondPath) {
  return !isInsideOrSamePath(firstPath, secondPath) && !isInsideOrSamePath(secondPath, firstPath);
}

/**
 * Resolve canonical `realpathSync` even when leaf path segments do not yet exist on disk,
 * by resolving the deepest existing ancestor directory and re-attaching remaining segments.
 *
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveCanonicalPathSync(targetPath) {
  const abs = resolve(targetPath);
  /** @type {string[]} */
  const tailSegments = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const realBase = realpathSync(cursor);
        return tailSegments.length > 0 ? join(realBase, ...tailSegments.reverse()) : realBase;
      } catch {
        // Fall through to walk up if transient permission error on leaf
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    const baseSegment = relative(parent, cursor);
    if (baseSegment) {
      tailSegments.push(baseSegment);
    }
    cursor = parent;
  }
}

/**
 * Verify that `workRoot` is strictly outside every protected root (checked bidirectionally on both
 * lexical `resolve(...)` paths and canonical `realpathSync(...)` paths).
 *
 * @param {string} workRoot
 * @param {readonly string[]} protectedRoots
 * @returns {void}
 */
export function assertIsolatedSelfCheckWorkRoot(workRoot, protectedRoots) {
  const workLexical = resolve(workRoot);
  const workCanonical = resolveCanonicalPathSync(workRoot);
  for (const rawRoot of protectedRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const rootLexical = resolve(trimmed);
    const rootCanonical = resolveCanonicalPathSync(trimmed);
    if (
      !arePathsNonOverlapping(workLexical, rootLexical) ||
      !arePathsNonOverlapping(workCanonical, rootCanonical) ||
      !arePathsNonOverlapping(workLexical, rootCanonical) ||
      !arePathsNonOverlapping(workCanonical, rootLexical)
    ) {
      throw new Error(
        `SELFCHECK_WORKDIR_ISOLATION_VIOLATION: 自检临时目录 (${workCanonical}) 与受保护目录 (${rootCanonical}) 存在路径重叠。`,
      );
    }
  }
}

/**
 * Allocate an isolated `0700` temporary working directory for self-check that NEVER overlaps with
 * `runtimeRoot`, `runRoot`, `appRoot`, or real Core `STARDUST_STORAGE_ROOT`, even when the caller
 * sets `TMPDIR="$runtime_root/tmp"` for Podman's own temporary storage.
 *
 * @param {{
 *   runtimeRoot?: string | null | undefined;
 *   runRoot?: string | null | undefined;
 *   appRoot?: string | null | undefined;
 *   extraProtectedRoots?: readonly (string | null | undefined)[] | undefined;
 *   candidateBaseDirs?: readonly (string | null | undefined)[] | undefined;
 * }} [options]
 * @returns {string}
 */
export function allocateIsolatedSelfCheckWorkRoot(options = {}) {
  /** @type {string[]} */
  const protectedRoots = [];
  const pushProtected = (/** @type {string | null | undefined} */ p) => {
    if (typeof p === "string" && p.trim()) {
      protectedRoots.push(p.trim());
    }
  };
  pushProtected(options.runtimeRoot);
  pushProtected(options.runRoot);
  pushProtected(options.appRoot);
  if (options.extraProtectedRoots) {
    for (const extra of options.extraProtectedRoots) {
      pushProtected(extra);
    }
  }

  const rawCandidates =
    options.candidateBaseDirs ??
    (process.platform === "win32"
      ? [process.env.TEMP, process.env.TMP, tmpdir()]
      : ["/tmp", "/var/tmp", process.env.TMPDIR, tmpdir(), process.env.XDG_RUNTIME_DIR]);

  /** @type {Array<{ canonicalBase: string; freeBytes: bigint | null }>} */
  const validBases = [];
  /** @type {Set<string>} */
  const seenBases = new Set();

  for (const rawCandidate of rawCandidates) {
    if (typeof rawCandidate !== "string" || !rawCandidate.trim()) continue;
    const candidateAbs = resolve(rawCandidate.trim());
    if (!existsSync(candidateAbs)) continue;

    let canonicalBase;
    try {
      canonicalBase = realpathSync(candidateAbs);
      const st = lstatSync(canonicalBase);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      accessSync(canonicalBase, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      continue;
    }

    const dedupeKey = normalizeForComparison(canonicalBase);
    if (seenBases.has(dedupeKey)) continue;
    seenBases.add(dedupeKey);

    // Check prospective child directory against all protected roots before touching disk
    const prospectiveChild = join(canonicalBase, "stardust-s1-selfcheck-probe00");
    try {
      assertIsolatedSelfCheckWorkRoot(prospectiveChild, protectedRoots);
    } catch {
      continue;
    }

    if (process.platform !== "win32") {
      const prospectiveSock = join(canonicalBase, "stardust-s1-selfcheck-000000", "ipc", "worker.sock");
      if (Buffer.byteLength(prospectiveSock, "utf8") > MAX_UNIX_SOCKET_BYTES) {
        continue;
      }
    }

    /** @type {bigint | null} */
    let freeBytes = null;
    try {
      const fsInfo = statfsSync(canonicalBase, { bigint: true });
      freeBytes = fsInfo.bavail * fsInfo.bsize;
    } catch {
      freeBytes = null;
    }
    validBases.push({ canonicalBase, freeBytes });
  }

  if (validBases.length === 0) {
    throw new Error(
      "SELFCHECK_NO_ISOLATED_TMPDIR: 未找到位于 Runtime 根目录、Core 数据目录及应用目录之外的可写安全临时父目录。",
    );
  }

  // Prefer a base directory with >= 640 MiB free space so StorageService disk reserve checks succeed reliably
  const preferred =
    validBases.find((b) => b.freeBytes !== null && b.freeBytes >= PREFERRED_TEMP_FREE_BYTES) ?? validBases[0];
  assert.ok(preferred);

  const createdRaw = mkdtempSync(join(preferred.canonicalBase, "stardust-s1-selfcheck-"));
  try {
    chmodSync(createdRaw, 0o700);
    const createdCanonical = realpathSync(createdRaw);
    const st = lstatSync(createdCanonical);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("SELFCHECK_WORKDIR_NOT_REAL_DIR: 自检临时目录不是真实目录。");
    }
    if (process.platform !== "win32") {
      if ((st.mode & 0o777) !== 0o700) {
        throw new Error(
          `SELFCHECK_WORKDIR_UNSAFE_MODE: 自检临时目录权限必须严格为 0700（实际为 0${(st.mode & 0o777).toString(8)}）。`,
        );
      }
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error("SELFCHECK_WORKDIR_UID_MISMATCH: 自检临时目录所有者与当前运行账户不一致。");
      }
    }
    assertIsolatedSelfCheckWorkRoot(createdCanonical, protectedRoots);
    if (createdRaw !== createdCanonical) {
      assertIsolatedSelfCheckWorkRoot(createdRaw, protectedRoots);
    }
    return createdCanonical;
  } catch (err) {
    try {
      rmSync(createdRaw, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of rejected candidate dir
    }
    throw err;
  }
}

/**
 * Recognizes direct CLI execution (including via `/opt/stardust/current -> releases/<sha>` symlink)
 * while preventing CLI execution when imported as a module in unit tests.
 *
 * @param {ImportMeta & { main?: unknown }} meta
 * @param {string | undefined} [argv1]
 * @param {readonly string[]} [execArgv]
 * @returns {boolean}
 */
export function isExecutedAsMainModule(meta, argv1 = process.argv[1], execArgv = process.execArgv) {
  if (typeof meta.main === "boolean") {
    return meta.main;
  }
  if (!argv1) {
    return false;
  }
  if (
    execArgv.some(
      (arg) =>
        arg === "-e" ||
        arg === "--eval" ||
        arg.startsWith("--eval=") ||
        arg === "-p" ||
        arg === "--print" ||
        arg.startsWith("--print="),
    )
  ) {
    return false;
  }
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return resolve(argv1) === resolve(fileURLToPath(meta.url));
  }
}

/**
 * Sanitize and bound diagnostic strings (redacting IPC tokens, API keys, Bearer tokens, and secret assignments)
 * so failure diagnostics in reports and CI logs never leak credentials or blow up log size.
 *
 * @param {string | null | undefined} rawText
 * @param {readonly string[]} [explicitSecrets]
 * @param {number} [maxChars]
 * @returns {string}
 */
export function sanitizeSelfCheckDiagnostic(rawText, explicitSecrets = [], maxChars = 640) {
  if (typeof rawText !== "string" || rawText.length === 0) {
    return "";
  }
  let cleaned = rawText;
  for (const secret of explicitSecrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  cleaned = cleaned
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(
      /\b((?:IPC_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|API_KEY|SECRET|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*)([^\s"'`]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  if (cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars)}…[truncated ${cleaned.length - maxChars} chars]`;
  }
  return cleaned;
}

export const SCENARIO_F_SLEEPER_CHILD_PY = [
  "import json, os, sys, time",
  "pid_file = sys.argv[1]",
  "marker = sys.argv[2] if len(sys.argv) > 2 else ''",
  "pid = os.getpid()",
  "raw = open(f'/proc/{pid}/stat', 'r', encoding='utf-8', errors='replace').read()",
  "starttime = raw[raw.rfind(')') + 1:].split()[19]",
  "try:",
  "    exe_target = os.readlink(f'/proc/{pid}/exe')",
  "    if exe_target.endswith(' (deleted)'):",
  "        exe_target = exe_target[:-10]",
  "    exe_path = os.path.realpath(exe_target) if os.path.exists(exe_target) else exe_target",
  "except OSError:",
  "    exe_path = ''",
  "raw_cmd = open(f'/proc/{pid}/cmdline', 'rb').read()",
  "parts = raw_cmd.split(b'\\x00') if raw_cmd else []",
  "while parts and parts[-1] == b'':",
  "    parts.pop()",
  "argv = [x.decode('utf-8', 'replace') for x in parts]",
  "record = {",
  "    'pid': pid,",
  "    'starttime': starttime,",
  "    'exe': exe_path,",
  "    'argv': argv,",
  "    'marker': marker,",
  "}",
  "tmp = pid_file + '.tmp'",
  "with open(tmp, 'w', encoding='utf-8') as fh:",
  "    fh.write(json.dumps(record) + '\\n')",
  "    fh.flush()",
  "os.replace(tmp, pid_file)",
  "time.sleep(120)",
  "",
].join("\n");

export const SCENARIO_F_PROC_AUDIT_PY = [
  "import json, os, sys",
  "pid_file = sys.argv[1]",
  "marker = sys.argv[2]",
  "proc_root = os.environ.get('STARDUST_AUDIT_PROC_ROOT') or '/proc'",
  "shm_root = os.environ.get('STARDUST_AUDIT_SHM_ROOT') or '/dev/shm'",
  "self_pid = int(os.environ.get('STARDUST_AUDIT_SELF_PID') or os.getpid())",
  "audit_exec_id = os.environ.get('__STARDUST_EXEC_ID', '').strip()",
  "audit_script_path = os.environ.get('STARDUST_AUDIT_SCRIPT_PATH') or '/home/agent/proc_audit.py'",
  "target_script_path = os.environ.get('STARDUST_TARGET_SCRIPT_PATH') or '/home/agent/sleeper_child.py'",
  "",
  "def read_stat_tail(pid_num):",
  "    try:",
  "        raw = open(f'{proc_root}/{pid_num}/stat', 'r', encoding='utf-8', errors='replace').read()",
  "        idx = raw.rfind(')')",
  "        if idx == -1:",
  "            return None",
  "        fields = raw[idx + 1:].split()",
  "        if len(fields) < 20:",
  "            return None",
  "        return {",
  "            'state': fields[0],",
  "            'ppid': int(fields[1]),",
  "            'pgrp': int(fields[2]),",
  "            'sess': int(fields[3]),",
  "            'starttime': fields[19],",
  "        }",
  "    except (OSError, ValueError):",
  "        return None",
  "",
  "def read_cmdline(pid_num):",
  "    try:",
  "        raw_cmd = open(f'{proc_root}/{pid_num}/cmdline', 'rb').read()",
  "        if not raw_cmd:",
  "            return []",
  "        parts = raw_cmd.split(b'\\x00')",
  "        while parts and parts[-1] == b'':",
  "            parts.pop()",
  "        return [x.decode('utf-8', 'replace') for x in parts]",
  "    except OSError:",
  "        return []",
  "",
  "def read_exe_path(pid_num):",
  "    try:",
  "        target = os.readlink(f'{proc_root}/{pid_num}/exe')",
  "        if target.endswith(' (deleted)'):",
  "            target = target[:-10]",
  "        if proc_root == '/proc' and os.path.exists(target):",
  "            return os.path.realpath(target)",
  "        if os.name == 'nt' and proc_root != '/proc':",
  "            target = target.replace('\\\\', '/')",
  "            if target.startswith('//?/'):",
  "                target = target[4:]",
  "            if len(target) >= 3 and target[1] == ':' and target[2] == '/':",
  "                target = target[2:]",
  "        return target",
  "    except OSError:",
  "        return ''",
  "",
  "def read_environ_set(pid_num):",
  "    try:",
  "        raw_env = open(f'{proc_root}/{pid_num}/environ', 'rb').read()",
  "        return {x.decode('utf-8', 'replace') for x in raw_env.split(b'\\x00') if x}",
  "    except OSError:",
  "        return set()",
  "",
  "target_record = None",
  "if os.path.isfile(pid_file):",
  "    try:",
  "        parsed = json.loads(open(pid_file, 'r', encoding='utf-8', errors='replace').read().strip())",
  "        if isinstance(parsed, dict) and isinstance(parsed.get('pid'), int) and isinstance(parsed.get('starttime'), str):",
  "            target_record = parsed",
  "    except (OSError, ValueError):",
  "        target_record = None",
  "if target_record is None:",
  "    print(json.dumps({'clean': False, 'error': 'missing_or_invalid_target_record', 'pidFile': pid_file}))",
  "    sys.exit(2)",
  "",
  "leader_pid = None",
  "leader_start = ''",
  "if audit_exec_id:",
  "    try:",
  "        lparts = open(f'{shm_root}/.stardust-leader-{audit_exec_id}', 'r', encoding='utf-8', errors='replace').read().strip().split()",
  "        if lparts and lparts[0].isdigit():",
  "            leader_pid = int(lparts[0])",
  "            leader_start = lparts[1] if len(lparts) > 1 else ''",
  "    except OSError:",
  "        pass",
  "",
  "audit_chain = {}",
  "self_stat = read_stat_tail(self_pid)",
  "audit_chain[self_pid] = {",
  "    'pid': self_pid,",
  "    'role': 'audit_self',",
  "    'starttime': self_stat['starttime'] if self_stat else '',",
  "    'exe': read_exe_path(self_pid),",
  "}",
  "if audit_exec_id and self_stat:",
  "    cur_ppid = self_stat['ppid']",
  "    visited = {self_pid}",
  "    while cur_ppid > 1 and cur_ppid not in visited:",
  "        visited.add(cur_ppid)",
  "        anc_stat = read_stat_tail(cur_ppid)",
  "        if not anc_stat or anc_stat['state'] == 'Z':",
  "            break",
  "        anc_argv = read_cmdline(cur_ppid)",
  "        anc_env = read_environ_set(cur_ppid)",
  "        anc_exe = read_exe_path(cur_ppid)",
  "        anc_exe_base = os.path.basename(anc_exe) if anc_exe else ''",
  "        leader_ok = (cur_ppid == leader_pid and (not leader_start or anc_stat['starttime'] == leader_start)) if leader_pid is not None else False",
  "        env_ok = f'__STARDUST_EXEC_ID={audit_exec_id}' in anc_env",
  "        shell_exe_ok = (not anc_exe) or anc_exe_base in ('sh', 'dash', 'bash', 'busybox')",
  "        has_exact_audit_wrapper_argv = (",
  "            len(anc_argv) == 10",
  "            and anc_argv[0] == '/bin/sh'",
  "            and anc_argv[1] == '-c'",
  "            and 'leader_file=\"/dev/shm/.stardust-leader-$exec_id\"' in anc_argv[2]",
  "            and anc_argv[3] == 'stardust-exec'",
  "            and anc_argv[4] == audit_exec_id",
  "            and anc_argv[5] == '--'",
  "            and os.path.basename(anc_argv[6]).startswith('python3')",
  "            and anc_argv[7] == audit_script_path",
  "            and anc_argv[8] == pid_file",
  "            and anc_argv[9] == marker",
  "        )",
  "        if (leader_ok or env_ok) and (leader_pid is None or leader_ok) and shell_exe_ok and has_exact_audit_wrapper_argv:",
  "            audit_chain[cur_ppid] = {",
  "                'pid': cur_ppid,",
  "                'role': 'audit_exec_wrapper',",
  "                'starttime': anc_stat['starttime'],",
  "                'exe': anc_exe,",
  "            }",
  "            cur_ppid = anc_stat['ppid']",
  "        else:",
  "            break",
  "",
  "rec_pid = int(target_record['pid'])",
  "rec_start = str(target_record['starttime'])",
  "rec_exe = str(target_record.get('exe') or '')",
  "sys_py_exe = os.path.realpath(sys.executable) if proc_root == '/proc' else ''",
  "survivors = []",
  "for entry in sorted(os.listdir(proc_root), key=lambda s: int(s) if s.isdigit() else -1):",
  "    if not entry.isdigit():",
  "        continue",
  "    p = int(entry)",
  "    if p in audit_chain:",
  "        continue",
  "    st = read_stat_tail(p)",
  "    if not st or st['state'] == 'Z':",
  "        continue",
  "    exe = read_exe_path(p)",
  "    argv = read_cmdline(p)",
  "    matches = []",
  "    if p == rec_pid and st['starttime'] == rec_start and (not rec_exe or not exe or exe == rec_exe):",
  "        matches.append('target_identity')",
  "    exe_base = os.path.basename(exe) if exe else ''",
  "    exe_is_python = bool(exe) and (",
  "        (rec_exe and exe == rec_exe)",
  "        or (sys_py_exe and exe == sys_py_exe)",
  "        or exe_base == 'python3'",
  "        or exe_base.startswith('python3.')",
  "    )",
  "    argv0_base = os.path.basename(argv[0]) if len(argv) >= 1 and argv[0] else ''",
  "    argv_is_exact_target = (",
  "        len(argv) == 4",
  "        and (argv0_base == 'python3' or argv0_base.startswith('python3.'))",
  "        and argv[1] == target_script_path",
  "        and argv[2] == pid_file",
  "        and argv[3] == marker",
  "    )",
  "    if (exe_is_python or not exe) and argv_is_exact_target:",
  "        matches.append('target_exe_and_argv')",
  "    if any(marker in arg for arg in argv):",
  "        matches.append('residual_exec_marker')",
  "    if matches:",
  "        survivors.append({",
  "            'pid': p,",
  "            'matches': matches,",
  "            'exe': exe,",
  "            'argv': argv,",
  "            **st,",
  "        })",
  "audit_chain_list = list(audit_chain.values())",
  "if survivors:",
  "    print(json.dumps({'clean': False, 'auditChain': audit_chain_list, 'survivors': survivors}))",
  "    sys.exit(1)",
  "print(json.dumps({'clean': True, 'auditChain': audit_chain_list}))",
  "",
].join("\n");

/**
 * Parse Linux cgroup v2 `cgroup.events` text (`populated 0|1`, `frozen 0|1`).
 *
 * @param {string} rawEventsText
 * @returns {{ populated: number | null; frozen: number | null }}
 */
export function parseCgroupEventsText(rawEventsText) {
  /** @type {number | null} */
  let populated = null;
  /** @type {number | null} */
  let frozen = null;
  for (const rawLine of rawEventsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [key, valStr, ...extra] = line.split(/\s+/);
    if (extra.length > 0 || !valStr || (valStr !== "0" && valStr !== "1")) {
      continue;
    }
    if (key === "populated") populated = Number(valStr);
    else if (key === "frozen") frozen = Number(valStr);
  }
  return { populated, frozen };
}

/**
 * @typedef {{
 *   cgroupDir: string;
 *   eventsPopulated: number;
 *   eventsFrozen: number;
 *   cgroupFreeze: number | null;
 *   initPidInProcs: boolean;
 * }} VerifiedCgroupFreezerSnapshot
 */

/**
 * Resolve the exact leaf cgroup v2 directory containing the verified owned container's init PID
 * (`hostInitPid` in `cgroup.procs`), and read real kernel `cgroup.events` (`frozen 0|1`) + `cgroup.freeze`.
 *
 * @param {{
 *   cgroupRoot?: string;
 *   expectedContainerId: string;
 *   hostInitPid: number;
 *   inspectCgroupPath?: string | null;
 *   procPidCgroupText?: string | null;
 *   procSelfCgroupText?: string | null;
 * }} params
 * @returns {VerifiedCgroupFreezerSnapshot}
 */
export function resolveVerifiedContainerFreezerCgroup(params) {
  const {
    cgroupRoot = "/sys/fs/cgroup",
    expectedContainerId,
    hostInitPid,
    inspectCgroupPath = null,
    procPidCgroupText = null,
    procSelfCgroupText = null,
  } = params;

  if (typeof expectedContainerId !== "string" || !expectedContainerId.trim()) {
    throw new Error("SELFCHECK_FREEZER_CONTAINER_ID_INVALID: 缺少受管容器 ID。");
  }
  if (!Number.isInteger(hostInitPid) || hostInitPid <= 1) {
    throw new Error(`SELFCHECK_FREEZER_INIT_PID_INVALID: 容器宿主机主进程 PID 无效 (${String(hostInitPid)})。`);
  }
  if (!cgroupRoot || !isAbsolute(cgroupRoot) || !existsSync(cgroupRoot)) {
    throw new Error(`SELFCHECK_FREEZER_CGROUP_ROOT_MISSING: cgroup v2 根目录不存在 (${String(cgroupRoot)})。`);
  }
  const canonicalCgRoot = realpathSync(cgroupRoot);

  /**
   * @param {string | null | undefined} txt
   * @returns {string | null}
   */
  const extractUnifiedRelPath = (txt) => {
    if (typeof txt !== "string") return null;
    for (const rawLine of txt.split(/\r?\n/)) {
      if (rawLine.startsWith("0::")) {
        const rel = rawLine.slice(3).trim();
        if (rel.startsWith("/") && !rel.split("/").includes("..")) {
          return rel;
        }
      }
    }
    return null;
  };

  /** @type {string[]} */
  const candidates = [];
  /** @type {Set<string>} */
  const seenCandidates = new Set();
  /** @param {string} candPath */
  const pushCandidate = (candPath) => {
    const key = normalizeForComparison(candPath);
    if (!seenCandidates.has(key)) {
      seenCandidates.add(key);
      candidates.push(candPath);
    }
  };

  const pidRel = extractUnifiedRelPath(procPidCgroupText);
  if (pidRel && pidRel !== "/") {
    pushCandidate(join(canonicalCgRoot, pidRel.replace(/^\/+/, "")));
    const selfRel = extractUnifiedRelPath(procSelfCgroupText);
    if (selfRel && selfRel !== "/" && pidRel.startsWith(`${selfRel}/`)) {
      const stripped = pidRel.slice(selfRel.length).replace(/^\/+/, "");
      if (stripped) {
        pushCandidate(join(canonicalCgRoot, stripped));
      }
    }
  }

  if (
    typeof inspectCgroupPath === "string" &&
    inspectCgroupPath.trim() &&
    !inspectCgroupPath.split("/").includes("..")
  ) {
    const cleanInspect = inspectCgroupPath.trim().replace(/^\/+/, "");
    if (cleanInspect) {
      pushCandidate(join(canonicalCgRoot, cleanInspect, "container"));
      pushCandidate(join(canonicalCgRoot, cleanInspect));
    }
  }

  /** @type {string[]} */
  const candidateNotes = [];
  for (const cand of candidates) {
    if (!existsSync(cand)) {
      candidateNotes.push(`${cand}:missing`);
      continue;
    }
    const st = lstatSync(cand);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      candidateNotes.push(`${cand}:not_dir`);
      continue;
    }
    const candReal = realpathSync(cand);
    if (
      !isInsideOrSamePath(canonicalCgRoot, candReal) ||
      normalizeForComparison(candReal) === normalizeForComparison(canonicalCgRoot)
    ) {
      candidateNotes.push(`${cand}:outside_cgroup_root`);
      continue;
    }
    const procsPath = join(candReal, "cgroup.procs");
    const eventsPath = join(candReal, "cgroup.events");
    if (!existsSync(procsPath) || !existsSync(eventsPath)) {
      candidateNotes.push(`${candReal}:missing_procs_or_events`);
      continue;
    }
    const procsLines = readFileSync(procsPath, "utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!procsLines.includes(String(hostInitPid))) {
      candidateNotes.push(`${candReal}:init_pid_not_in_procs`);
      continue;
    }

    const parsedEvents = parseCgroupEventsText(readFileSync(eventsPath, "utf8"));
    if (parsedEvents.populated === null || parsedEvents.frozen === null) {
      throw new Error(`SELFCHECK_CGROUP_EVENTS_INVALID: 无法解析 ${eventsPath} 中的 populated/frozen 字段。`);
    }

    /** @type {number | null} */
    let cgroupFreeze = null;
    const freezeCtrlPath = join(candReal, "cgroup.freeze");
    if (existsSync(freezeCtrlPath)) {
      const rawFreeze = readFileSync(freezeCtrlPath, "utf8").trim();
      if (rawFreeze !== "0" && rawFreeze !== "1") {
        throw new Error(`SELFCHECK_CGROUP_FREEZE_CTRL_INVALID: ${freezeCtrlPath} 值异常 (${rawFreeze})。`);
      }
      cgroupFreeze = Number(rawFreeze);
    }

    return {
      cgroupDir: candReal,
      eventsPopulated: parsedEvents.populated,
      eventsFrozen: parsedEvents.frozen,
      cgroupFreeze,
      initPidInProcs: true,
    };
  }

  throw new Error(
    `SELFCHECK_CGROUP_FREEZER_UNRESOLVED: 未能定位包含容器主进程 PID ${hostInitPid} 的受控 cgroup v2 叶子节点 (${sanitizeSelfCheckDiagnostic(candidateNotes.join(", "), [], 240)})。`,
  );
}

/**
 * @typedef {{
 *   volumeName: string;
 *   mountpointCanonical: string;
 *   containerId: string;
 * }} VerifiedHomeVolumeMount
 */

/**
 * Strictly validates container & named volume ownership labels, `/home/agent` mount source/mountpoint identity,
 * non-symlink real directory type, UID ownership, and containment inside `<expectedGraphRoot>/volumes/<volName>`
 * (disjoint from all Core/Storage/application roots). For administrator self-check ONLY — never exposed to Agent.
 *
 * @param {{
 *   rawContainer: Record<string, unknown> | null | undefined;
 *   rawVolume: Record<string, unknown> | null | undefined;
 *   expectedSandboxId: string;
 *   expectedInstallationId: string;
 *   expectedContainerId: string;
 *   expectedGraphRoot: string;
 *   protectedRoots: readonly (string | null | undefined)[];
 *   expectedUid?: number | null;
 * }} params
 * @returns {VerifiedHomeVolumeMount}
 */
export function resolveVerifiedHomeVolumeMount(params) {
  const {
    rawContainer,
    rawVolume,
    expectedSandboxId,
    expectedInstallationId,
    expectedContainerId,
    expectedGraphRoot,
    protectedRoots,
    expectedUid = typeof process.getuid === "function" ? process.getuid() : null,
  } = params;

  if (!rawContainer || typeof rawContainer !== "object") {
    throw new Error("SELFCHECK_VOLUME_CONTAINER_MISSING: 缺少受管容器 inspect 数据。");
  }
  const cId = typeof rawContainer.Id === "string" ? rawContainer.Id.trim() : "";
  if (!cId || cId !== expectedContainerId) {
    throw new Error(`SELFCHECK_VOLUME_CONTAINER_ID_MISMATCH: 容器 ID 不匹配 (${cId || "empty"})。`);
  }
  const cConfig = /** @type {{ Labels?: Record<string, string> } | undefined} */ (rawContainer.Config);
  const cLabels = cConfig?.Labels ?? {};
  if (
    cLabels["io.stardust.managed"] !== "true" ||
    cLabels["io.stardust.installation_id"] !== expectedInstallationId ||
    cLabels["io.stardust.sandbox_id"] !== expectedSandboxId ||
    cLabels["io.stardust.contract_version"] !== "s1.v1"
  ) {
    throw new Error("SELFCHECK_VOLUME_CONTAINER_OWNERSHIP_MISMATCH: 容器所有权标签校验未通过。");
  }

  const expectedVolumeName = `stardust-sbx-${expectedSandboxId}-home`;
  const rawMounts = Array.isArray(rawContainer.Mounts) ? rawContainer.Mounts : [];
  const homeMounts = rawMounts.filter(
    (m) => m && typeof m === "object" && /** @type {{ Destination?: unknown }} */ (m).Destination === "/home/agent",
  );
  if (homeMounts.length !== 1) {
    throw new Error(`SELFCHECK_HOME_MOUNT_COUNT_INVALID: /home/agent 挂载条目数量异常 (${homeMounts.length})。`);
  }
  const homeMount = /** @type {{ Type?: unknown; Name?: unknown; Source?: unknown; Destination?: unknown; RW?: unknown }} */ (
    homeMounts[0]
  );
  if (homeMount.Type !== "volume" || homeMount.RW !== true || homeMount.Name !== expectedVolumeName) {
    throw new Error(
      `SELFCHECK_HOME_MOUNT_SPEC_INVALID: /home/agent 挂载类型或卷名不匹配 (type=${String(homeMount.Type)}, name=${String(homeMount.Name)}, rw=${String(homeMount.RW)})。`,
    );
  }
  if (typeof homeMount.Source !== "string" || !homeMount.Source.trim() || !isAbsolute(homeMount.Source)) {
    throw new Error("SELFCHECK_HOME_MOUNT_SOURCE_INVALID: 容器 /home/agent 挂载源路径无效。");
  }

  if (!rawVolume || typeof rawVolume !== "object") {
    throw new Error("SELFCHECK_VOLUME_INSPECT_MISSING: 缺少持久卷 inspect 数据。");
  }
  if (rawVolume.Name !== expectedVolumeName) {
    throw new Error(`SELFCHECK_VOLUME_NAME_MISMATCH: 持久卷名称不匹配 (${String(rawVolume.Name)})。`);
  }
  const vLabels = /** @type {Record<string, string> | undefined} */ (rawVolume.Labels) ?? {};
  if (
    vLabels["io.stardust.managed"] !== "true" ||
    vLabels["io.stardust.installation_id"] !== expectedInstallationId ||
    vLabels["io.stardust.sandbox_id"] !== expectedSandboxId ||
    vLabels["io.stardust.contract_version"] !== "s1.v1" ||
    vLabels["io.stardust.volume_role"] !== "home"
  ) {
    throw new Error("SELFCHECK_VOLUME_OWNERSHIP_MISMATCH: 持久卷所有权或角色标签校验未通过。");
  }
  const rawMountpoint = typeof rawVolume.Mountpoint === "string" ? rawVolume.Mountpoint.trim() : "";
  if (!rawMountpoint || !isAbsolute(rawMountpoint)) {
    throw new Error("SELFCHECK_VOLUME_MOUNTPOINT_INVALID: 持久卷 Mountpoint 不是有效绝对路径。");
  }

  if (!expectedGraphRoot || !isAbsolute(expectedGraphRoot) || !existsSync(expectedGraphRoot)) {
    throw new Error("SELFCHECK_GRAPHROOT_INVALID: 无法核实受控 Podman graphroot 路径。");
  }
  const graphRootCanonical = realpathSync(expectedGraphRoot);
  for (const rootItem of protectedRoots) {
    if (typeof rootItem !== "string" || !rootItem.trim()) continue;
    const canonicalProtected = resolveCanonicalPathSync(rootItem.trim());
    if (!arePathsNonOverlapping(graphRootCanonical, canonicalProtected)) {
      throw new Error(`SELFCHECK_GRAPHROOT_OVERLAPS_PROTECTED: graphroot 与受保护目录重叠 (${canonicalProtected})。`);
    }
  }

  const mountpointStat = lstatSync(rawMountpoint);
  const sourceStat = lstatSync(homeMount.Source);
  if (mountpointStat.isSymbolicLink() || !mountpointStat.isDirectory()) {
    throw new Error("SELFCHECK_VOLUME_MOUNTPOINT_NOT_DIR: 持久卷 Mountpoint 不是真实非符号链接目录。");
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error("SELFCHECK_MOUNT_SOURCE_NOT_DIR: 容器挂载 Source 不是真实非符号链接目录。");
  }
  const mountpointCanonical = realpathSync(rawMountpoint);
  const sourceCanonical = realpathSync(homeMount.Source);
  if (normalizeForComparison(mountpointCanonical) !== normalizeForComparison(sourceCanonical)) {
    throw new Error("SELFCHECK_VOLUME_SOURCE_MISMATCH: 容器 /home/agent 挂载源与命名卷 Mountpoint 不一致。");
  }

  const expectedVolumeParent = join(graphRootCanonical, "volumes", expectedVolumeName);
  if (
    !isInsideOrSamePath(expectedVolumeParent, mountpointCanonical) ||
    normalizeForComparison(mountpointCanonical) === normalizeForComparison(graphRootCanonical)
  ) {
    throw new Error(`SELFCHECK_VOLUME_PATH_OUTSIDE_BOUNDARY: 持久卷路径超出受控卷目录边界 (${mountpointCanonical})。`);
  }

  for (const rootItem of protectedRoots) {
    if (typeof rootItem !== "string" || !rootItem.trim()) continue;
    const canonicalProtected = resolveCanonicalPathSync(rootItem.trim());
    if (!arePathsNonOverlapping(mountpointCanonical, canonicalProtected)) {
      throw new Error("SELFCHECK_VOLUME_OVERLAPS_PROTECTED: 持久卷路径与受保护目录存在重叠。");
    }
  }

  if (process.platform !== "win32" && expectedUid !== null && mountpointStat.uid !== expectedUid) {
    throw new Error(
      `SELFCHECK_VOLUME_UID_MISMATCH: 持久卷目录所有者 UID (${mountpointStat.uid}) 与自检账户 (${expectedUid}) 不一致。`,
    );
  }

  return {
    volumeName: expectedVolumeName,
    mountpointCanonical,
    containerId: cId,
  };
}

/**
 * @typedef {{
 *   pid: number;
 *   starttime: string;
 *   count: number;
 *   ino: number;
 * }} HostObservedCounterSample
 */

/**
 * Strictly read-only (`O_RDONLY | O_NOFOLLOW`), fd-verified host observation of Scenario C's counter file
 * inside the verified `/home/agent` named volume (`mountpointCanonical`). For administrator self-check ONLY.
 *
 * @param {string} mountpointCanonical
 * @param {string} counterFileName
 * @param {number | null} [expectedUid]
 * @returns {HostObservedCounterSample}
 */
export function readVerifiedHostCounterSample(
  mountpointCanonical,
  counterFileName,
  expectedUid = typeof process.getuid === "function" ? process.getuid() : null,
) {
  if (
    typeof counterFileName !== "string" ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(counterFileName) ||
    counterFileName === "." ||
    counterFileName === ".."
  ) {
    throw new Error("SELFCHECK_COUNTER_FILENAME_INVALID: 计数文件名不合法。");
  }
  const dirStat = lstatSync(mountpointCanonical);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("SELFCHECK_COUNTER_DIR_UNSAFE: 持久卷目录状态异常或被替换为符号链接。");
  }
  if (process.platform !== "win32" && expectedUid !== null && dirStat.uid !== expectedUid) {
    throw new Error("SELFCHECK_COUNTER_DIR_UID_MISMATCH: 持久卷目录所有者异常。");
  }
  const dirReal = realpathSync(mountpointCanonical);
  const candidateFile = join(dirReal, counterFileName);

  const leafStat = lstatSync(candidateFile);
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new Error("SELFCHECK_COUNTER_FILE_NOT_REGULAR: 计数文件不是普通非符号链接文件。");
  }
  const realFile = realpathSync(candidateFile);
  if (normalizeForComparison(realFile) !== normalizeForComparison(join(dirReal, counterFileName))) {
    throw new Error("SELFCHECK_COUNTER_PATH_ESCAPED: 计数文件真实路径越出持久卷边界。");
  }

  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(candidateFile, openFlags);
  let rawContent = "";
  let fileIno = 0;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.isSymbolicLink()) {
      throw new Error("SELFCHECK_COUNTER_FD_NOT_REGULAR: 打开的计数文件描述符不是普通文件。");
    }
    if (fdStat.nlink !== 1) {
      throw new Error(`SELFCHECK_COUNTER_HARDLINK_REJECTED: 拒绝读取多硬链接计数文件 (nlink=${fdStat.nlink})。`);
    }
    if (fdStat.size <= 0 || fdStat.size > 4096) {
      throw new Error(`SELFCHECK_COUNTER_SIZE_INVALID: 计数文件大小超出预期范围 (${fdStat.size} bytes)。`);
    }
    if (process.platform !== "win32" && expectedUid !== null && fdStat.uid !== expectedUid) {
      throw new Error(
        `SELFCHECK_COUNTER_UID_MISMATCH: 计数文件所有者 UID (${fdStat.uid}) 与自检账户 (${expectedUid}) 不一致。`,
      );
    }
    fileIno = Number(fdStat.ino ?? 0);
    rawContent = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(rawContent.trim());
  } catch {
    throw new Error(
      `SELFCHECK_COUNTER_JSON_INVALID: 无法解析计数文件内容: ${sanitizeSelfCheckDiagnostic(rawContent, [], 120)}`,
    );
  }
  const obj = /** @type {{ pid?: unknown; starttime?: unknown; count?: unknown } | null} */ (
    parsed && typeof parsed === "object" ? parsed : null
  );
  if (
    !obj ||
    typeof obj.pid !== "number" ||
    !Number.isInteger(obj.pid) ||
    obj.pid <= 1 ||
    typeof obj.starttime !== "string" ||
    !/^\d+$/.test(obj.starttime) ||
    typeof obj.count !== "number" ||
    !Number.isInteger(obj.count) ||
    obj.count < 1
  ) {
    throw new Error("SELFCHECK_COUNTER_SCHEMA_INVALID: 计数文件字段不符合 { pid, starttime, count } 契约。");
  }

  return {
    pid: obj.pid,
    starttime: obj.starttime,
    count: obj.count,
    ino: fileIno,
  };
}

/**
 * @typedef {{
 *   confirmed: boolean;
 *   viaWorker: boolean;
 *   reportOut: string | null;
 *   runtimeRoot: string | null;
 *   runRoot: string | null;
 *   baseImage: string | undefined;
 * }} SelfCheckCliArgs
 */

/**
 * @param {readonly string[]} argv
 * @returns {SelfCheckCliArgs}
 */
export function parseArgs(argv) {
  /** @type {SelfCheckCliArgs} */
  const opts = {
    confirmed: false,
    viaWorker: true,
    reportOut: null,
    runtimeRoot: process.env.STARDUST_SANDBOX_RUNTIME_ROOT?.trim() || null,
    runRoot: process.env.STARDUST_SANDBOX_RUNROOT?.trim() || null,
    baseImage: process.env.STARDUST_SANDBOX_BASE_IMAGE?.trim() || undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm-linux-self-check") {
      opts.confirmed = true;
    } else if (arg === "--via-worker") {
      opts.viaWorker = true;
    } else if (arg === "--direct") {
      opts.viaWorker = false;
    } else if (arg === "--report-out") {
      const next = argv[++i];
      if (!next) throw new Error("--report-out 需要指定输出 JSON 路径。");
      opts.reportOut = next;
    } else if (arg === "--runtime-root") {
      const next = argv[++i];
      if (!next) throw new Error("--runtime-root 需要指定隔离目录路径。");
      opts.runtimeRoot = next;
    } else if (arg === "--runroot") {
      const next = argv[++i];
      if (!next) throw new Error("--runroot 需要指定运行态目录路径。");
      opts.runRoot = next;
    } else if (arg === "--base-image") {
      const next = argv[++i];
      if (!next) throw new Error("--base-image 需要指定镜像标签。");
      opts.baseImage = next;
    } else {
      throw new Error(`未知参数：${arg ?? ""}`);
    }
  }
  return opts;
}

/**
 * @returns {Promise<void>}
 */
async function runLiveSelfCheckCli() {
  /** @type {SelfCheckCliArgs} */
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Stardust Sandbox S1] 参数错误：${msg}`);
    process.exit(2);
  }

  if (!args.confirmed) {
    console.error(
      [
        "Stardust Sandbox S1 — Linux 独立实机自检工具",
        "",
        "安全要求：",
        "  1. 仅在 Linux 非 root 运行时账户下由管理员主动执行；",
        "  2. 自检仅在临时隔离目录中模拟 Storage 挂载并创建专用测试容器，结束后自动精确清理；",
        "  3. 必须显式传入 --confirm-linux-self-check 参数以确认主动运行。",
        "",
        "示例命令：",
        "  npm run build",
        "  bash scripts/sandbox/build-base-image.sh",
        "  node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check",
      ].join("\n"),
    );
    process.exit(2);
  }

  if (process.platform !== "linux") {
    console.error(`[Stardust Sandbox S1] 当前平台为 ${process.platform}，无法执行真实 Linux Rootless Podman 自检。`);
    process.exit(1);
  }

  if (typeof process.getuid === "function" && process.getuid() === 0) {
    console.error("[Stardust Sandbox S1] 拒绝以 root (UID 0) 执行自检；请切换到非特权 Rootless Podman 运行账户。");
    process.exit(1);
  }

  const distPodmanPath = join(serverDistDir, "podman-runtime.js");
  const distStoragePath = join(serverDistDir, "storage-service.js");
  if (!existsSync(distPodmanPath) || !existsSync(distStoragePath)) {
    console.error(
      "[Stardust Sandbox S1] 未找到编译产物 podman-runtime.js，请确认在已构建的发布目录或执行 `npm run build` 后运行。",
    );
    process.exit(1);
  }

  const { PodmanRuntime, evaluateRawContainerPhysicallyStopped } = /** @type {PodmanRuntimeModule} */ (
    await import(pathToFileURL(join(serverDistDir, "podman-runtime.js")).href)
  );
  const { SandboxWorkerServer } = /** @type {SandboxWorkerModule} */ (
    await import(pathToFileURL(join(serverDistDir, "sandbox-worker.js")).href)
  );
  const { WorkerSandboxRuntimeClient } = /** @type {SandboxWorkerClientModule} */ (
    await import(pathToFileURL(join(serverDistDir, "sandbox-worker-client.js")).href)
  );
  const { StorageService } = /** @type {StorageServiceModule} */ (
    await import(pathToFileURL(join(serverDistDir, "storage-service.js")).href)
  );
  const { LogService } = /** @type {LoggerModule} */ (
    await import(pathToFileURL(join(serverDistDir, "logger.js")).href)
  );

  const extraProtectedRoots = [
    process.env.STARDUST_STORAGE_ROOT,
    process.env.STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT,
    "/opt/stardust/shared",
    ...(isInsideOrSamePath("/opt/stardust", detectedAppRoot) ? ["/opt/stardust"] : []),
  ];

  const workRoot = allocateIsolatedSelfCheckWorkRoot({
    runtimeRoot: args.runtimeRoot,
    runRoot: args.runRoot,
    appRoot: detectedAppRoot,
    extraProtectedRoots,
  });

  const mockDurableRoot = join(workRoot, "mock-shared");
  const mockWorkerStateDir = join(workRoot, "mock-worker-state");
  const mockDirectStateDir = join(workRoot, "mock-direct-state");
  const mockWorkerRuntimeRoot = args.runtimeRoot ? resolve(args.runtimeRoot) : join(workRoot, "mock-worker-runtime");
  const outsideSecretDir = join(workRoot, "outside-secrets");
  const ipcDir = join(workRoot, "ipc");
  mkdirSync(mockDurableRoot, { recursive: true, mode: 0o700 });
  mkdirSync(mockWorkerStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(mockDirectStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(mockWorkerRuntimeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(outsideSecretDir, { recursive: true, mode: 0o700 });
  mkdirSync(ipcDir, { recursive: true, mode: 0o700 });

  const ipcSocketPath = join(ipcDir, "worker.sock");
  const ipcTokenPath = join(ipcDir, "ipc.token");
  const ipcSharedToken = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  writeFileSync(ipcTokenPath, `${ipcSharedToken}\n`, { mode: 0o600 });

  const logs = new LogService(500, () => {});
  /** @type {StarcoreDescriptor[]} */
  const starcoreList = [
    { id: "selfcheck-star", name: "自检测试星核", installed: true, enabled: true, declaredStorage: [] },
  ];

  const mockStorage = new StorageService({
    durableRuntimeRoot: mockDurableRoot,
    sandboxAcl: { sandboxRuntimeUid: null },
    logs,
    isStarcoreActive: () => true,
    listStarcores: () => starcoreList,
  });
  await mockStorage.initialize();

  /** @type {SandboxWorkerServerInstance | null} */
  let activeWorkerServer = null;

  /**
   * @returns {Promise<SandboxWorkerServerInstance>}
   */
  async function startSelfCheckWorkerServer() {
    const srv = new SandboxWorkerServer({
      socketPath: ipcSocketPath,
      authToken: ipcSharedToken,
      sandboxRuntimeRoot: mockWorkerRuntimeRoot,
      workerStateDir: mockWorkerStateDir,
      allowedMountParent: join(mockDurableRoot, "storage"),
      forbiddenCoreRoot: mockDurableRoot,
      podmanOptions: {
        ...(args.baseImage ? { baseImage: args.baseImage } : {}),
        ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
      },
      logs,
    });
    await srv.start();
    return srv;
  }

  /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
  let runtime;
  if (args.viaWorker) {
    activeWorkerServer = await startSelfCheckWorkerServer();
    runtime = new WorkerSandboxRuntimeClient({
      durableRuntimeRoot: mockDurableRoot,
      socketPath: ipcSocketPath,
      tokenFilePath: ipcTokenPath,
      skipDisplacedInstallationSweep: true,
      ...(args.baseImage ? { baseImage: args.baseImage } : {}),
      storageService: mockStorage,
      logs,
    });
  } else {
    runtime = new PodmanRuntime({
      durableRuntimeRoot: mockDurableRoot,
      dataRoot: mockDirectStateDir,
      ...(args.runtimeRoot ? { sandboxRuntimeRoot: resolve(args.runtimeRoot) } : {}),
      ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
      ...(args.baseImage ? { baseImage: args.baseImage } : {}),
      storageService: mockStorage,
      logs,
    });
  }

  /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
  let activeRuntimeForCleanup = runtime;

  /** @type {Set<string>} */
  const createdSandboxIds = new Set();
  /** @type {Set<string>} */
  const externalContainerNames = new Set();

  /**
   * @param {string} tag
   * @returns {string}
   */
  function makeTestSandboxId(tag) {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
    const id = `sbx-chk-${tag}-${suffix}`;
    createdSandboxIds.add(id);
    return id;
  }

  /**
   * @returns {string[]}
   */
  function buildPodmanCliPrefix() {
    const prefix = ["--events-backend=file", "--syslog=false"];
    const effectiveRoot = args.viaWorker
      ? mockWorkerRuntimeRoot
      : args.runtimeRoot
        ? resolve(args.runtimeRoot)
        : null;
    if (effectiveRoot) {
      const effectiveRunRoot = args.runRoot ? resolve(args.runRoot) : join(effectiveRoot, "runroot");
      prefix.push("--root", join(effectiveRoot, "graphroot"), "--runroot", effectiveRunRoot);
    } else if (args.runRoot) {
      prefix.push("--runroot", resolve(args.runRoot));
    }
    return prefix;
  }

  /**
   * Preserve Podman's own TMPDIR inside `<effectiveRoot>/tmp` so container/image layers never fill system `/tmp`.
   *
   * @returns {NodeJS.ProcessEnv}
   */
  function buildPodmanCliEnv() {
    const effectiveRoot = args.viaWorker
      ? mockWorkerRuntimeRoot
      : args.runtimeRoot
        ? resolve(args.runtimeRoot)
        : null;
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: effectiveRoot ? join(effectiveRoot, "home") : (process.env.HOME ?? "/tmp"),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    if (process.env.XDG_RUNTIME_DIR) {
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
      env.DBUS_SESSION_BUS_ADDRESS =
        process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=")
          ? process.env.DBUS_SESSION_BUS_ADDRESS
          : `unix:path=${process.env.XDG_RUNTIME_DIR}/bus`;
    }
    if (effectiveRoot) {
      env.XDG_DATA_HOME = join(effectiveRoot, "xdg-data");
      env.XDG_CONFIG_HOME = join(effectiveRoot, "xdg-config");
      env.TMPDIR = join(effectiveRoot, "tmp");
    }
    return env;
  }

  /** @type {Promise<void> | null} */
  let cleanupPromise = null;

  /**
   * Strictly removes ONLY self-check test sandboxes (`sbx-chk-*`), Scenario G test external containers,
   * the temporary self-check Worker socket server, and `workRoot` — NEVER pruning Podman storage or
   * touching production containers, volumes, base images, or production `worker-state/`.
   *
   * @returns {Promise<void>}
   */
  function cleanupAllTestArtifacts() {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    cleanupPromise = (async () => {
      const podmanBin =
        activeRuntimeForCleanup.getCachedCapabilities().podmanBinary ??
        runtime.getCachedCapabilities().podmanBinary ??
        "/usr/bin/podman";

      for (const id of [...createdSandboxIds]) {
        let destroyedCleanly = false;
        try {
          await activeRuntimeForCleanup.destroy(id);
          destroyedCleanly = true;
        } catch {
          try {
            if (activeRuntimeForCleanup !== runtime) {
              await runtime.destroy(id);
              destroyedCleanly = true;
            }
          } catch {
            // Fallback below cleans exact test container & test volumes if Worker already exited
          }
        }
        if (!destroyedCleanly && existsSync(podmanBin)) {
          const cName = `stardust-sbx-${id}`;
          const homeVol = `stardust-sbx-${id}-home`;
          const outVol = `stardust-sbx-${id}-output`;
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "unpause", "--", cName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", cName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          for (const volName of [homeVol, outVol]) {
            try {
              spawnSync(podmanBin, [...buildPodmanCliPrefix(), "volume", "rm", "--", volName], {
                stdio: "ignore",
                env: buildPodmanCliEnv(),
              });
            } catch {}
          }
        }
        createdSandboxIds.delete(id);
      }

      if (existsSync(podmanBin)) {
        for (const extName of [...externalContainerNames]) {
          try {
            spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", extName], {
              stdio: "ignore",
              env: buildPodmanCliEnv(),
            });
          } catch {}
          externalContainerNames.delete(extName);
        }
      }

      if (activeWorkerServer) {
        try {
          await activeWorkerServer.stop({ stopManagedContainers: false });
        } catch {}
        activeWorkerServer = null;
      }
      try {
        rmSync(workRoot, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  }

  const onSignal = (/** @type {number} */ code) => {
    void cleanupAllTestArtifacts().finally(() => {
      process.exit(code);
    });
  };
  const sigintHandler = () => onSignal(130);
  const sigtermHandler = () => onSignal(143);
  process.once("SIGINT", sigintHandler);
  process.once("SIGTERM", sigtermHandler);

  /** @type {SandboxVerificationScenarioResult[]} */
  const scenarios = [];

  /**
   * @typedef {{
   *   substep: string;
   *   exitCode: number | null;
   *   stdout: string;
   *   stderr: string;
   *   timedOut: boolean;
   *   cancelled: boolean;
   *   processConverged: boolean;
   *   convergenceAction: string;
   *   stoppedSandboxToConverge: boolean;
   *   interruptedConcurrentExecIds: string[];
   * }} SanitizedExecDiagnostic
   */

  /**
   * @typedef {{
   *   step: (substepName: string) => void;
   *   makeSandbox: (tag: string) => string;
   *   releaseSandbox: (sandboxId: string) => Promise<void>;
   *   recordExec: (substepName: string, res: SandboxExecuteResult) => SandboxExecuteResult;
   *   execOk: (substepName: string, sandboxId: string, req: SandboxExecuteRequest, failurePrefix?: string) => Promise<SandboxExecuteResult>;
   *   setExtraDetail: (key: string, value: unknown) => void;
   * }} ScenarioDiagnosticContext
   */

  /**
   * @param {string | null | undefined} text
   * @param {number} [maxChars]
   * @returns {string}
   */
  function redactDiag(text, maxChars = 640) {
    return sanitizeSelfCheckDiagnostic(text, [ipcSharedToken], maxChars);
  }

  /**
   * @param {string} substep
   * @param {SandboxExecuteResult} res
   * @returns {SanitizedExecDiagnostic}
   */
  function summarizeExecForDiag(substep, res) {
    return {
      substep,
      exitCode: res.exitCode,
      stdout: redactDiag(res.stdout, 512),
      stderr: redactDiag(res.stderr, 512),
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      processConverged: res.processConverged,
      convergenceAction: res.convergenceAction,
      stoppedSandboxToConverge: Boolean(res.stoppedSandboxToConverge),
      interruptedConcurrentExecIds: [...(res.interruptedConcurrentExecIds ?? [])],
    };
  }

  /**
   * @param {SandboxVerificationScenarioResult["id"]} id
   * @param {string} name
   * @param {(ctx: ScenarioDiagnosticContext) => Promise<{ summary: string; details?: Record<string, unknown> }>} fn
   * @returns {Promise<void>}
   */
  async function runScenario(id, name, fn) {
    const t0 = Date.now();
    let currentSubstep = "init";
    /** @type {SanitizedExecDiagnostic | null} */
    let lastExecDiag = null;
    /** @type {Set<string>} */
    const scenarioSandboxes = new Set();
    /** @type {Record<string, unknown>} */
    const extraDiagDetails = {};

    /** @type {ScenarioDiagnosticContext} */
    const ctx = {
      step: (substepName) => {
        currentSubstep = substepName;
      },
      makeSandbox: (tag) => {
        const sbId = makeTestSandboxId(tag);
        scenarioSandboxes.add(sbId);
        return sbId;
      },
      releaseSandbox: async (sandboxId) => {
        await activeRuntimeForCleanup.destroy(sandboxId);
        createdSandboxIds.delete(sandboxId);
        scenarioSandboxes.delete(sandboxId);
      },
      recordExec: (substepName, res) => {
        currentSubstep = substepName;
        lastExecDiag = summarizeExecForDiag(substepName, res);
        return res;
      },
      execOk: async (substepName, sandboxId, req, failurePrefix = "沙盒命令执行返回非零退出码") => {
        currentSubstep = substepName;
        const res = await activeRuntimeForCleanup.execute(sandboxId, req);
        const diag = summarizeExecForDiag(substepName, res);
        lastExecDiag = diag;
        if (res.exitCode !== 0) {
          throw new Error(
            `[${substepName}] ${failurePrefix} (exitCode=${String(res.exitCode)}, stdout=${JSON.stringify(diag.stdout)}, stderr=${JSON.stringify(diag.stderr)})`,
          );
        }
        return res;
      },
      setExtraDetail: (key, value) => {
        extraDiagDetails[key] = value;
      },
    };

    process.stdout.write(`[Scenario ${id}] ${name} ... `);
    try {
      const result = await fn(ctx);
      const durationMs = Date.now() - t0;
      console.log(`PASS (${durationMs}ms) — ${result.summary}`);
      scenarios.push({
        id,
        name,
        passed: true,
        durationMs,
        summary: result.summary,
        ...(result.details ? { details: result.details } : {}),
      });
    } catch (err) {
      const durationMs = Date.now() - t0;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = redactDiag(rawMessage, 800);

      /** @type {Array<Record<string, unknown>>} */
      const containerStates = [];
      for (const sbId of [...scenarioSandboxes]) {
        try {
          const snap = await activeRuntimeForCleanup.inspect(sbId);
          containerStates.push({
            id: sbId,
            state: snap.state,
            running: snap.running,
            paused: snap.paused,
            exitCode: snap.exitCode,
            oomKilled: snap.oomKilled,
            reconfigurationRequired: snap.mountStatus.reconfigurationRequired,
            mounts: snap.mountStatus.mounts.map((m) => m.mountPath),
            errorDiagnostic: redactDiag(snap.errorDiagnostic, 240),
          });
        } catch (inspectErr) {
          containerStates.push({
            id: sbId,
            inspectError: redactDiag(inspectErr instanceof Error ? inspectErr.message : String(inspectErr), 240),
          });
        }
      }

      /** @type {Record<string, unknown>} */
      const failureDetails = {
        failedSubstep: currentSubstep,
        ...(lastExecDiag ? { lastExec: lastExecDiag } : {}),
        ...(containerStates.length > 0 ? { containerStates } : {}),
        ...extraDiagDetails,
      };

      console.log(`FAIL (${durationMs}ms) [substep=${currentSubstep}] — ${message}`);
      console.log(`  [Scenario ${id} Diagnostic] ${JSON.stringify(failureDetails)}`);
      scenarios.push({
        id,
        name,
        passed: false,
        durationMs,
        summary: `验证未通过（子步骤：${currentSubstep}）`,
        error: message,
        details: failureDetails,
      });
    } finally {
      // Clean up any remaining sandboxes created by this scenario before advancing to the next scenario
      for (const sbId of [...scenarioSandboxes]) {
        try {
          await activeRuntimeForCleanup.destroy(sbId);
          createdSandboxIds.delete(sbId);
        } catch {
          // Outer cleanupAllTestArtifacts() retains fallback Podman cleanup if Worker disconnected
        }
        scenarioSandboxes.delete(sbId);
      }
    }
  }

  /**
   * Reconcile `diskProtection.dedicatedVolumeMounted` against the real Core `shared` filesystem (`st_dev`)
   * when available, so allocating `workRoot` on a separate `/tmp` `tmpfs` never falsely marks a
   * `system_disk` installation as having a dedicated volume.
   *
   * @param {RuntimeCapabilities} caps
   * @returns {RuntimeCapabilities}
   */
  function reconcileDiskProtectionWithRealCore(caps) {
    const cloned = structuredClone(caps);
    if (!args.runtimeRoot) {
      return cloned;
    }
    const realCoreCandidates = [
      process.env.STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT,
      process.env.STARDUST_STORAGE_ROOT,
      "/opt/stardust/shared",
    ];
    const realCorePath = realCoreCandidates.find((p) => typeof p === "string" && p.trim() && existsSync(p.trim()));
    if (!realCorePath) {
      return cloned;
    }
    try {
      const rtDev = lstatSync(mockWorkerRuntimeRoot).dev;
      const coreDev = lstatSync(realCorePath.trim()).dev;
      if (rtDev === coreDev) {
        cloned.diskProtection.dedicatedVolumeMounted = false;
        cloned.diskProtection.volumeBackingType = "shared_filesystem";
        cloned.diskProtection.volumeProtectionVerified = false;
        cloned.diskProtection.runtimeTotalLimitBytes = null;
        if (!cloned.diskHardQuotaAvailable) {
          cloned.diskProtection.effectiveProtectionLevel = "none";
        }
      }
    } catch {
      // Preserve probed diskProtection if Core root cannot be lstat'd by unprivileged account.
    }
    return cloned;
  }

  try {
    const initialCaps = await runtime.probe({ mode: "lightweight" });
    if (initialCaps.status === "unavailable") {
      console.error("[Stardust Sandbox S1] 轻量前置能力检测未通过：");
      for (const reason of initialCaps.failureReasons) {
        console.error(`  - [${reason.code}] ${reason.message}`);
      }
      if (args.reportOut) {
        const bootId = existsSync("/proc/sys/kernel/random/boot_id")
          ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
          : null;
        /** @type {SandboxVerificationReport} */
        const failedPrecheckReport = {
          format: 1,
          verifiedAt: new Date().toISOString(),
          bootId,
          platform: process.platform,
          arch: process.arch,
          podmanVersion: initialCaps.podmanVersion,
          baseImage: runtime.baseImageName,
          baseImageId: initialCaps.baseImageId ?? null,
          baseImageSizeBytes: initialCaps.baseImageSizeBytes ?? null,
          overallPassed: false,
          capabilities: reconcileDiskProtectionWithRealCore(initialCaps),
          scenarios: [],
        };
        const outPath = isAbsolute(args.reportOut) ? args.reportOut : resolve(process.cwd(), args.reportOut);
        mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
        writeFileSync(outPath, `${JSON.stringify(failedPrecheckReport, null, 2)}\n`, { mode: 0o600 });
      }
      // Set exitCode without calling process.exit() so async `finally` cleanup ALWAYS runs!
      process.exitCode = 1;
      return;
    }

    /** @type {string | null} */
    let baseImageId = initialCaps.baseImageId ?? null;
    /** @type {number | null} */
    let baseImageSizeBytes = initialCaps.baseImageSizeBytes ?? null;
    if (initialCaps.podmanBinary) {
      const imgCheck = spawnSync(
        initialCaps.podmanBinary,
        [...buildPodmanCliPrefix(), "image", "inspect", "--format", "{{.Id}} {{.Size}}", "--", runtime.baseImageName],
        { encoding: "utf8", env: buildPodmanCliEnv() },
      );
      if (imgCheck.status === 0) {
        const parts = imgCheck.stdout.trim().split(/\s+/);
        if (parts[0]) baseImageId = parts[0];
        if (parts[1] && /^\d+$/.test(parts[1])) {
          baseImageSizeBytes = Number(parts[1]);
        }
      }
    }

    // Scenario A: Complete minimal Linux dev environment
    await runScenario("A", "完整且精简的 Linux 开发环境验证", async (ctx) => {
      ctx.step("A.1-create-and-start");
      const id = ctx.makeSandbox("devenv");
      const created = await runtime.create({
        id,
        displayName: "Scenario A DevEnv",
        allowDegradedForAdminVerify: true,
      });
      assert.equal(created.state, "created");
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      const checkCmd = [
        "set -e",
        "bash --version | head -n 1",
        "python3 --version",
        "node --version",
        "npm --version",
        "git --version",
        "python3 -m venv /home/agent/test-venv",
        "/home/agent/test-venv/bin/python -c 'import sys; assert \"test-venv\" in sys.prefix'",
        "comm1=$(cat /proc/1/comm)",
        'test "$comm1" != "systemd"',
        "! command -v systemctl >/dev/null 2>&1",
        "! command -v sshd >/dev/null 2>&1",
        'echo "PID1=$comm1 UID=$(id -u)"',
      ].join(" && ");

      const res = await ctx.execOk(
        "A.2-verify-toolchains-and-minimal-init",
        id,
        {
          shellCommand: checkCmd,
          timeoutMs: 30_000,
          allowDegradedForAdminVerify: true,
        },
        "开发环境自检失败",
      );
      assert.match(res.stdout, /UID=1000/);

      ctx.step("A.3-destroy");
      await ctx.releaseSandbox(id);
      return {
        summary: "Bash、Python3/venv、Node.js/npm、Git 可用，以 UID 1000 运行且容器内无 systemd/sshd 守护进程。",
      };
    });

    // Scenario B: Persistent filesystem across stop/start & cross-sandbox isolation
    await runScenario("B", "持久文件系统保留与多沙盒隔离验证", async (ctx) => {
      ctx.step("B.1-create-two-sandboxes");
      const id1 = ctx.makeSandbox("persist1");
      const id2 = ctx.makeSandbox("persist2");
      await runtime.create({ id: id1, allowDegradedForAdminVerify: true });
      await runtime.create({ id: id2, allowDegradedForAdminVerify: true });
      await runtime.start(id1, { allowDegradedForAdminVerify: true });
      await runtime.start(id2, { allowDegradedForAdminVerify: true });

      await ctx.execOk(
        "B.2-write-persistent-files-and-venv",
        id1,
        {
          shellCommand:
            "echo 'persistent-note-v1' > /home/agent/work.txt && echo 'output-artifact' > /output/result.txt && python3 -m venv /home/agent/pvenv",
          timeoutMs: 25_000,
          allowDegradedForAdminVerify: true,
        },
        "写入持久文件与虚拟环境失败",
      );

      // Sandbox 2 must NOT see Sandbox 1's files
      await ctx.execOk(
        "B.3-verify-cross-sandbox-isolation",
        id2,
        {
          shellCommand: "test ! -e /home/agent/work.txt && test ! -e /output/result.txt",
          allowDegradedForAdminVerify: true,
        },
        "不同沙盒的可写工作目录未正确隔离",
      );

      // Stop Sandbox 1 and restart it -> files and venv must survive
      ctx.step("B.4-stop-and-restart-sandbox1");
      await runtime.stop(id1);
      const stoppedState = await runtime.inspect(id1);
      assert.equal(stoppedState.state, "stopped");
      assert.equal(stoppedState.running, false);

      await runtime.start(id1, { allowDegradedForAdminVerify: true });
      await ctx.execOk(
        "B.5-verify-files-after-restart",
        id1,
        {
          shellCommand:
            'test "$(cat /home/agent/work.txt)" = "persistent-note-v1" && test "$(cat /output/result.txt)" = "output-artifact" && /home/agent/pvenv/bin/python --version',
          allowDegradedForAdminVerify: true,
        },
        "停止重启后持久文件或 Python 虚拟环境丢失",
      );

      ctx.step("B.6-destroy");
      await ctx.releaseSandbox(id1);
      await ctx.releaseSandbox(id2);
      return {
        summary: "停止并重启后 /home/agent、/output 与虚拟环境完整保留，不同沙盒间文件系统严格隔离。",
      };
    });

    // Scenario C: True cgroup v2 freeze & resume verified via controlled host-side read-only volume observation
    //             and kernel `cgroup.events` (`frozen 1` -> `frozen 0`), independent of IPC / exec scheduling latency.
    await runScenario("C", "真实进程冻结（cgroup freezer）与原进程恢复验证", async (ctx) => {
      ctx.step("C.1-create-and-start");
      const id = ctx.makeSandbox("freeze");
      const podmanBin = initialCaps.podmanBinary;
      assert.ok(podmanBin, "缺少可用的 Podman 可执行文件路径");
      assert.ok(initialCaps.graphRoot, "缺少受控 Podman graphRoot 路径");

      await runtime.create({ id, allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });
      const runningSnap = await runtime.inspect(id);
      assert.equal(runningSnap.state, "running");
      assert.ok(runningSnap.containerId, "运行态沙盒缺少 containerId");
      const expectedContainerId = runningSnap.containerId;
      const expectedInstallationId = runningSnap.installationId;

      /**
       * @returns {Record<string, unknown>}
       */
      const inspectRawOwnedContainer = () => {
        const res = spawnSync(
          podmanBin,
          [...buildPodmanCliPrefix(), "container", "inspect", "--format", "json", "--", `stardust-sbx-${id}`],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(res.status, 0, `podman container inspect 失败: ${redactDiag(res.stderr, 240)}`);
        const arr = /** @type {Record<string, unknown>[]} */ (JSON.parse(res.stdout));
        assert.ok(arr[0], "podman container inspect 返回空数组");
        return arr[0];
      };

      /**
       * @param {Record<string, unknown>} rawContainer
       * @returns {VerifiedCgroupFreezerSnapshot}
       */
      const readLiveFreezerSnapshot = (rawContainer) => {
        const stObj =
          /** @type {{ Pid?: unknown; CgroupPath?: unknown } | undefined} */ (rawContainer.State) ?? {};
        const hostInitPid = typeof stObj.Pid === "number" ? stObj.Pid : 0;
        const inspectCgroupPath = typeof stObj.CgroupPath === "string" ? stObj.CgroupPath : null;
        const procPidCgPath = `/proc/${hostInitPid}/cgroup`;
        const procPidCgroupText = existsSync(procPidCgPath) ? readFileSync(procPidCgPath, "utf8") : null;
        const procSelfCgroupText = existsSync("/proc/self/cgroup") ? readFileSync("/proc/self/cgroup", "utf8") : null;
        return resolveVerifiedContainerFreezerCgroup({
          expectedContainerId,
          hostInitPid,
          inspectCgroupPath,
          procPidCgroupText,
          procSelfCgroupText,
        });
      };

      /**
       * @param {0 | 1} expectedFrozen
       * @param {number} [timeoutMs]
       * @returns {Promise<{ rawContainer: Record<string, unknown>; freezer: VerifiedCgroupFreezerSnapshot }>}
       */
      const waitForKernelFreezerState = async (expectedFrozen, timeoutMs = 2_000) => {
        const deadline = performance.now() + timeoutMs;
        /** @type {VerifiedCgroupFreezerSnapshot | null} */
        let lastFreezer = null;
        /** @type {Record<string, unknown> | null} */
        let lastRaw = null;
        while (performance.now() < deadline) {
          lastRaw = inspectRawOwnedContainer();
          lastFreezer = readLiveFreezerSnapshot(lastRaw);
          if (
            lastFreezer.eventsFrozen === expectedFrozen &&
            (lastFreezer.cgroupFreeze === null || lastFreezer.cgroupFreeze === expectedFrozen)
          ) {
            return { rawContainer: lastRaw, freezer: lastFreezer };
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(
          `cgroup v2 freezer 状态未达到预期 frozen=${expectedFrozen} (实际=${JSON.stringify(lastFreezer)})`,
        );
      };

      // 1 & 2. Locate `/home/agent` named volume from the managed container's actual `Mounts` and strictly verify ownership & path boundaries
      ctx.step("C.2-locate-and-verify-home-volume");
      const rawInitialContainer = inspectRawOwnedContainer();
      const rawMounts = Array.isArray(rawInitialContainer.Mounts) ? rawInitialContainer.Mounts : [];
      const homeMountEntry = /** @type {{ Name?: unknown } | undefined} */ (
        rawMounts.find(
          (m) => m && typeof m === "object" && /** @type {{ Destination?: unknown }} */ (m).Destination === "/home/agent",
        )
      );
      assert.ok(
        homeMountEntry && typeof homeMountEntry.Name === "string" && homeMountEntry.Name.length > 0,
        "容器 inspect Mounts 中未找到 /home/agent 持久卷挂载",
      );
      const volInspectRes = spawnSync(
        podmanBin,
        [...buildPodmanCliPrefix(), "volume", "inspect", "--format", "json", "--", homeMountEntry.Name],
        { encoding: "utf8", env: buildPodmanCliEnv() },
      );
      assert.equal(volInspectRes.status, 0, `podman volume inspect 失败: ${redactDiag(volInspectRes.stderr, 240)}`);
      const rawVolArr = /** @type {Record<string, unknown>[]} */ (JSON.parse(volInspectRes.stdout));
      const protectedRootsForC = [mockDurableRoot, detectedAppRoot, ...extraProtectedRoots];
      const verifiedHomeVol = resolveVerifiedHomeVolumeMount({
        rawContainer: rawInitialContainer,
        rawVolume: rawVolArr[0],
        expectedSandboxId: id,
        expectedInstallationId,
        expectedContainerId,
        expectedGraphRoot: initialCaps.graphRoot,
        protectedRoots: protectedRootsForC,
      });
      const preFreezeCg = readLiveFreezerSnapshot(rawInitialContainer);
      assert.equal(preFreezeCg.eventsPopulated, 1);
      assert.equal(preFreezeCg.eventsFrozen, 0, "冻结前 cgroup.events 中 frozen 必须为 0");
      if (preFreezeCg.cgroupFreeze !== null) {
        assert.equal(preFreezeCg.cgroupFreeze, 0, "冻结前 cgroup.freeze 必须为 0");
      }
      const initialHostInitPid =
        typeof (/** @type {{ Pid?: unknown }} */ (rawInitialContainer.State))?.Pid === "number"
          ? /** @type {{ Pid: number }} */ (rawInitialContainer.State).Pid
          : 0;
      assert.ok(initialHostInitPid > 1);
      ctx.setExtraDetail("homeVolumeVerification", {
        volumeName: verifiedHomeVol.volumeName,
        containerId: verifiedHomeVol.containerId,
        boundaryVerified: true,
      });

      // Stage & launch counter writing atomic `{ pid, starttime, count }` JSON to `/home/agent/cnt`
      ctx.step("C.3-stage-and-launch-counter");
      const counterPySource = [
        "import json, os, time",
        "pid = os.getpid()",
        "raw_stat = open(f'/proc/{pid}/stat', 'r', encoding='utf-8', errors='replace').read()",
        "starttime = raw_stat[raw_stat.rfind(')') + 1:].split()[19]",
        "target_path = '/home/agent/cnt'",
        "tmp_path = '/home/agent/cnt.tmp'",
        "for count in range(1, 12000):",
        "    payload = json.dumps({'pid': pid, 'starttime': starttime, 'count': count}) + '\\n'",
        "    with open(tmp_path, 'w', encoding='utf-8') as fh:",
        "        fh.write(payload)",
        "        fh.flush()",
        "    os.replace(tmp_path, target_path)",
        "    time.sleep(0.04)",
        "",
      ].join("\n");

      await ctx.execOk(
        "C.3a-stage-counter-script",
        id,
        {
          argv: ["/bin/sh", "-c", "cat > /home/agent/freeze_counter.py"],
          stdin: counterPySource,
          allowDegradedForAdminVerify: true,
        },
        "写入冻结计数脚本失败",
      );

      const launchShell = [
        "rm -f /home/agent/cnt /home/agent/cnt.tmp /home/agent/freeze_counter.err /home/agent/freeze_counter.out",
        "nohup python3 -u /home/agent/freeze_counter.py >/home/agent/freeze_counter.out 2>/home/agent/freeze_counter.err </dev/null &",
        "bg_pid=$!",
        "attempt=0",
        'while [ "$attempt" -lt 100 ]; do',
        '  if [ -s /home/agent/cnt ] && kill -0 "$bg_pid" 2>/dev/null; then',
        "    cat /home/agent/cnt",
        "    exit 0",
        "  fi",
        '  if ! kill -0 "$bg_pid" 2>/dev/null; then',
        '    echo "COUNTER_EXITED_EARLY pid=$bg_pid" >&2',
        "    cat /home/agent/freeze_counter.err >&2 2>/dev/null || true",
        "    exit 11",
        "  fi",
        "  sleep 0.04",
        "  attempt=$((attempt + 1))",
        "done",
        'echo "COUNTER_READY_TIMEOUT pid=$bg_pid" >&2',
        "cat /home/agent/freeze_counter.err >&2 2>/dev/null || true",
        "exit 12",
      ].join("\n");

      await ctx.execOk(
        "C.3b-launch-counter-and-await-ready",
        id,
        {
          argv: ["/bin/sh", "-c", launchShell],
          timeoutMs: 15_000,
          allowDegradedForAdminVerify: true,
        },
        "启动持续计数后台进程失败",
      );

      // 3. Verify via host-side read-only observation that the counter is actively advancing BEFORE freeze
      ctx.step("C.4-verify-advancing-before-freeze");
      const initialSample = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
      let preFreezeSample = initialSample;
      const preAdvDeadline = performance.now() + 3_000;
      while (performance.now() < preAdvDeadline) {
        await new Promise((r) => setTimeout(r, 45));
        preFreezeSample = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
        if (preFreezeSample.count >= initialSample.count + 2) {
          break;
        }
      }
      assert.equal(preFreezeSample.pid, initialSample.pid, "冻结前计数进程 PID 意外变化");
      assert.equal(preFreezeSample.starttime, initialSample.starttime, "冻结前计数进程 starttime 意外变化");
      assert.ok(
        preFreezeSample.count >= initialSample.count + 2,
        `冻结前计数进程未正常推进 (${initialSample.count} -> ${preFreezeSample.count})`,
      );

      // 4 & 5. Freeze sandbox via real `runtime.freeze()` and verify kernel cgroup v2 freezer (`cgroup.events` `frozen 1`)
      ctx.step("C.5-freeze-and-verify-cgroup-events-frozen");
      await runtime.freeze(id);
      const frozenSnap1 = await runtime.inspect(id);
      assert.equal(frozenSnap1.state, "frozen");
      assert.equal(frozenSnap1.paused, true);
      assert.equal(frozenSnap1.running, false);

      const { rawContainer: rawFrozenStart, freezer: frozenCgStart } = await waitForKernelFreezerState(1, 2_500);
      assert.equal(rawFrozenStart.Id, expectedContainerId);
      assert.equal(
        /** @type {{ Pid?: unknown }} */ (rawFrozenStart.State)?.Pid,
        initialHostInitPid,
        "冻结后容器宿主机主进程 PID 不得变化",
      );
      assert.equal(frozenCgStart.initPidInProcs, true);
      assert.equal(frozenCgStart.eventsPopulated, 1);
      assert.equal(frozenCgStart.eventsFrozen, 1, "冻结后 cgroup.events 中必须出现 frozen 1");
      if (frozenCgStart.cgroupFreeze !== null) {
        assert.equal(frozenCgStart.cgroupFreeze, 1, "冻结后 cgroup.freeze 必须为 1");
      }

      // 6. Host-side read-only observation across >= 700ms while frozen: count MUST remain strictly unchanged (`delta === 0`)!
      ctx.step("C.6-verify-host-counter-unchanged-during-freeze");
      const frozenSampleStart = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
      assert.equal(frozenSampleStart.pid, initialSample.pid);
      assert.equal(frozenSampleStart.starttime, initialSample.starttime);
      assert.ok(frozenSampleStart.count >= preFreezeSample.count);

      const minFreezeWindowMs = 750;
      const freezeWindowT0 = performance.now();
      while (performance.now() - freezeWindowT0 < minFreezeWindowMs) {
        const remainingMs = Math.ceil(minFreezeWindowMs - (performance.now() - freezeWindowT0));
        await new Promise((r) => setTimeout(r, Math.max(15, remainingMs)));
      }
      const observedFreezeWindowMs = Math.round(performance.now() - freezeWindowT0);
      assert.ok(observedFreezeWindowMs >= 700, `冻结观测窗口不足 700ms (${observedFreezeWindowMs}ms)`);

      const frozenSampleEnd = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
      const frozenCgEnd = readLiveFreezerSnapshot(inspectRawOwnedContainer());
      const frozenSnap2 = await runtime.inspect(id);
      assert.equal(frozenSnap2.state, "frozen");
      assert.equal(frozenSnap2.paused, true);
      assert.equal(frozenCgEnd.eventsFrozen, 1, "冻结观测窗口结束时 cgroup.events 仍须保持 frozen 1");

      ctx.setExtraDetail("cgroupFreezer", {
        preFreeze: {
          eventsPopulated: preFreezeCg.eventsPopulated,
          eventsFrozen: preFreezeCg.eventsFrozen,
          cgroupFreeze: preFreezeCg.cgroupFreeze,
        },
        frozenStart: {
          eventsPopulated: frozenCgStart.eventsPopulated,
          eventsFrozen: frozenCgStart.eventsFrozen,
          cgroupFreeze: frozenCgStart.cgroupFreeze,
        },
        frozenEnd: {
          eventsPopulated: frozenCgEnd.eventsPopulated,
          eventsFrozen: frozenCgEnd.eventsFrozen,
          cgroupFreeze: frozenCgEnd.cgroupFreeze,
        },
      });
      ctx.setExtraDetail("counterSamples", {
        initial: initialSample,
        beforeFreeze: preFreezeSample,
        frozenStart: frozenSampleStart,
        frozenEnd: frozenSampleEnd,
        observedFreezeWindowMs,
      });

      assert.equal(frozenSampleEnd.pid, frozenSampleStart.pid, "冻结期间计数文件记录的 PID 异常变化");
      assert.equal(frozenSampleEnd.starttime, frozenSampleStart.starttime, "冻结期间计数文件记录的 starttime 异常变化");
      assert.equal(
        frozenSampleEnd.count,
        frozenSampleStart.count,
        `冻结 ${observedFreezeWindowMs}ms 期间计数发生推进 (${frozenSampleStart.count} -> ${frozenSampleEnd.count})，进程未被真实冻结`,
      );
      if (frozenSampleStart.ino > 0 && frozenSampleEnd.ino > 0) {
        assert.equal(frozenSampleEnd.ino, frozenSampleStart.ino, "冻结期间计数文件 inode 不得发生替换写入");
      }

      // 7. Executing commands while frozen MUST be rejected with SANDBOX_INVALID_STATE
      ctx.step("C.7-reject-exec-while-frozen");
      await assert.rejects(
        runtime.execute(id, { argv: ["cat", "/home/agent/cnt"], allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_INVALID_STATE" },
      );
      const frozenAfterReject = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
      assert.equal(frozenAfterReject.count, frozenSampleStart.count, "拒绝冻结态 execute 后计数不得变化");

      // 8 & 9. Resume sandbox via `runtime.resume()` and verify kernel cgroup v2 freezer restored (`frozen 0`)
      ctx.step("C.8-resume-and-verify-freezer-restored");
      await runtime.resume(id, { allowDegradedForAdminVerify: true });
      const resumedSnap = await runtime.inspect(id);
      assert.equal(resumedSnap.state, "running");
      assert.equal(resumedSnap.running, true);
      assert.equal(resumedSnap.paused, false);

      const { rawContainer: rawResumed, freezer: resumedCg } = await waitForKernelFreezerState(0, 2_500);
      assert.equal(rawResumed.Id, expectedContainerId);
      assert.equal(
        /** @type {{ Pid?: unknown }} */ (rawResumed.State)?.Pid,
        initialHostInitPid,
        "恢复后容器宿主机主进程 PID 不得变化",
      );
      assert.equal(resumedCg.eventsPopulated, 1);
      assert.equal(resumedCg.eventsFrozen, 0, "恢复后 cgroup.events 中 frozen 必须恢复为 0");
      if (resumedCg.cgroupFreeze !== null) {
        assert.equal(resumedCg.cgroupFreeze, 0, "恢复后 cgroup.freeze 必须恢复为 0");
      }

      // 10. Verify the EXACT SAME process (`pid` + `starttime`) resumes advancing count!
      ctx.step("C.9-verify-same-pid-and-starttime-resumed-advancing");
      let resumedHostSample = frozenSampleEnd;
      const postAdvDeadline = performance.now() + 4_000;
      while (performance.now() < postAdvDeadline) {
        await new Promise((r) => setTimeout(r, 45));
        resumedHostSample = readVerifiedHostCounterSample(verifiedHomeVol.mountpointCanonical, "cnt");
        if (resumedHostSample.count >= frozenSampleEnd.count + 3) {
          break;
        }
      }
      assert.equal(resumedHostSample.pid, initialSample.pid, "恢复后进程 PID 变化，并非真实原进程恢复");
      assert.equal(resumedHostSample.starttime, initialSample.starttime, "恢复后进程 starttime 变化，并非同一进程");
      assert.ok(
        resumedHostSample.count >= frozenSampleEnd.count + 3,
        `恢复后原进程未能继续推进计数 (${frozenSampleEnd.count} -> ${resumedHostSample.count})`,
      );

      // Confirm live `/proc/<pid>/stat` inside the container still belongs to the exact `(pid, starttime)` process
      const verifyLiveInContainerPy = [
        "import json, sys",
        "expected_pid = int(sys.argv[1])",
        "expected_start = sys.argv[2]",
        "raw_stat = open(f'/proc/{expected_pid}/stat', 'r', encoding='utf-8', errors='replace').read()",
        "fields = raw_stat[raw_stat.rfind(')') + 1:].split()",
        "state = fields[0]",
        "starttime = fields[19]",
        "cnt_obj = json.loads(open('/home/agent/cnt', 'r', encoding='utf-8').read().strip())",
        "out = {'pid': expected_pid, 'state': state, 'starttime': starttime, 'count': cnt_obj['count']}",
        "print(json.dumps(out))",
        "if state == 'Z' or starttime != expected_start or cnt_obj['pid'] != expected_pid or cnt_obj['starttime'] != expected_start:",
        "    sys.exit(1)",
      ].join("\n");
      const inContainerLiveRes = await ctx.execOk(
        "C.9b-verify-in-container-live-pid-and-starttime",
        id,
        {
          argv: ["python3", "-c", verifyLiveInContainerPy, String(initialSample.pid), initialSample.starttime],
          allowDegradedForAdminVerify: true,
        },
        "容器内原计数进程 PID / starttime 核验失败",
      );
      const inContainerLive = /** @type {{ pid: number; state: string; starttime: string; count: number }} */ (
        JSON.parse(inContainerLiveRes.stdout.trim())
      );
      assert.equal(inContainerLive.pid, initialSample.pid);
      assert.equal(inContainerLive.starttime, initialSample.starttime);
      assert.ok(inContainerLive.count >= resumedHostSample.count);

      ctx.setExtraDetail("cgroupFreezer", {
        preFreeze: {
          eventsPopulated: preFreezeCg.eventsPopulated,
          eventsFrozen: preFreezeCg.eventsFrozen,
          cgroupFreeze: preFreezeCg.cgroupFreeze,
        },
        frozenStart: {
          eventsPopulated: frozenCgStart.eventsPopulated,
          eventsFrozen: frozenCgStart.eventsFrozen,
          cgroupFreeze: frozenCgStart.cgroupFreeze,
        },
        frozenEnd: {
          eventsPopulated: frozenCgEnd.eventsPopulated,
          eventsFrozen: frozenCgEnd.eventsFrozen,
          cgroupFreeze: frozenCgEnd.cgroupFreeze,
        },
        postResume: {
          eventsPopulated: resumedCg.eventsPopulated,
          eventsFrozen: resumedCg.eventsFrozen,
          cgroupFreeze: resumedCg.cgroupFreeze,
        },
      });
      ctx.setExtraDetail("counterSamples", {
        initial: initialSample,
        beforeFreeze: preFreezeSample,
        frozenStart: frozenSampleStart,
        frozenEnd: frozenSampleEnd,
        observedFreezeWindowMs,
        afterResumeHost: resumedHostSample,
        afterResumeInContainer: inContainerLive,
      });

      ctx.step("C.10-destroy");
      await ctx.releaseSandbox(id);
      return {
        summary: `成功冻结并恢复同一进程（PID ${initialSample.pid}, starttime=${initialSample.starttime}）：cgroup.events 实测 frozen 1 -> 0，冻结 ${observedFreezeWindowMs}ms 期间计数严格保持 ${frozenSampleStart.count} 不变，恢复后推进至 ${inContainerLive.count}。`,
        details: {
          frozenMemoryBytes: frozenSnap1.memoryUsageBytes,
          pid: initialSample.pid,
          starttime: initialSample.starttime,
          countBeforeFreeze: preFreezeSample.count,
          countFrozenStart: frozenSampleStart.count,
          countFrozenEnd: frozenSampleEnd.count,
          observedFreezeWindowMs,
          countAfterResumedRun: inContainerLive.count,
          cgroupEventsFrozenVerified: true,
        },
      };
    });

    // Scenario D: Storage read-only mount, unauthorized isolation, symlink escape block & grant revocation quarantine
    await runScenario("D", "Storage 只读挂载、越界链接阻断与撤销授权隔离验证", async (ctx) => {
      ctx.step("D.1-prepare-storage-grants");
      const hostEnvSecret = join(mockDurableRoot, ".env");
      writeFileSync(hostEnvSecret, "OPENAI_API_KEY=sk-selfcheck-do-not-leak\n", { mode: 0o600 });
      writeFileSync(join(outsideSecretDir, "outside.txt"), "OUTSIDE_HOST_SECRET\n", { mode: 0o600 });

      await mockStorage.createDirectory("allowed-pack");
      await mockStorage.createDirectory("forbidden-pack");
      await mockStorage.uploadStream("allowed-pack", "readme.txt", Readable.from([Buffer.from("RO_MOUNT_OK")]));
      await mockStorage.uploadStream("forbidden-pack", "private.txt", Readable.from([Buffer.from("NEVER_MOUNTED")]));

      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: ["allowed-pack"],
      });

      const id = ctx.makeSandbox("romount");
      await runtime.create({ id, starcoreId: "selfcheck-star", allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // D.2 Verify authorized read-only mount & unauthorized isolation
      await ctx.execOk(
        "D.2-verify-readonly-mount-and-isolation",
        id,
        {
          shellCommand: [
            'test "$(cat /mnt/allowed-pack/readme.txt)" = "RO_MOUNT_OK"',
            "! touch /mnt/allowed-pack/write-attempt.txt 2>/dev/null",
            "test ! -e /mnt/forbidden-pack",
            "test ! -e /mnt/.env",
          ].join(" && "),
          allowDegradedForAdminVerify: true,
        },
        "Storage 只读挂载或未授权目录隔离校验失败",
      );

      // D.3 Seed persistent files across /home/agent, /output, and rootfs writable layer (/var/tmp, /tmp) + background job
      await ctx.execOk(
        "D.3-seed-persistent-volumes-and-rootfs",
        id,
        {
          shellCommand: [
            "set -e",
            "printf 'home-kept-v1\\n' > /home/agent/reconf-home.txt",
            "printf 'output-kept-v1\\n' > /output/reconf-out.txt",
            "printf 'rootfs-upperdir-kept-v1\\n' > /var/tmp/reconf-rootfs.txt",
            "printf 'tmp-upperdir-kept-v1\\n' > /tmp/reconf-tmp.txt",
            "sync",
            "nohup sleep 120 >/dev/null 2>&1 &",
          ].join("\n"),
          allowDegradedForAdminVerify: true,
        },
        "写入挂载重配置前持久化测试文件失败",
      );

      // D.4 Revoking directory grant MUST IMMEDIATELY stop the running sandbox (without waiting for next execute!)
      ctx.step("D.4-revoke-grant-and-verify-immediate-stop");
      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: [],
      });
      // Add a new file on the host in allowed-pack AFTER revocation to confirm zero host mount exposure post-reconfigure
      await mockStorage.uploadStream(
        "allowed-pack",
        "post-revoke-secret.txt",
        Readable.from([Buffer.from("POST_REVOKE_NEVER_VISIBLE")]),
      );

      const quarantinedImmediately = await runtime.inspect(id);
      assert.equal(
        quarantinedImmediately.state,
        "stopped",
        "授权撤销后正在运行且存在后台进程的旧挂载容器必须被立即停止隔离",
      );
      await assert.rejects(
        runtime.execute(id, { argv: ["cat", "/mnt/allowed-pack/readme.txt"], allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_MOUNT_RECONFIG_REQUIRED" },
      );

      // D.5 Reconfigure mounts and inspect host Podman Mounts metadata before starting
      ctx.step("D.5-reconfigure-mounts-and-inspect-container-spec");
      const reconfigured = await runtime.reconfigureMounts(id, { allowDegradedForAdminVerify: true });
      assert.equal(reconfigured.rootfsPreservationMode, "committed_rootfs_snapshot");
      assert.equal(reconfigured.mountStatus.reconfigurationRequired, false);
      assert.equal(reconfigured.mountStatus.mounts.length, 0);

      if (initialCaps.podmanBinary) {
        const rawInspect = spawnSync(
          initialCaps.podmanBinary,
          [...buildPodmanCliPrefix(), "container", "inspect", "--format", "json", "--", `stardust-sbx-${id}`],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(rawInspect.status, 0, `重配置后 podman container inspect 失败: ${rawInspect.stderr}`);
        const rawArr = /** @type {Array<{
          Config?: { Image?: string };
          Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }>;
        }>} */ (JSON.parse(rawInspect.stdout));
        const rawContainer = rawArr[0];
        assert.ok(rawContainer, "podman container inspect 返回空数组");
        const podmanMounts = rawContainer.Mounts ?? [];
        ctx.setExtraDetail(
          "reconfiguredPodmanMounts",
          podmanMounts.map((m) => ({ type: m.Type, name: m.Name, dst: m.Destination })),
        );
        assert.equal(
          podmanMounts.some((m) => m.Type === "bind" || (m.Destination ?? "").startsWith("/mnt/")),
          false,
          `重配置后容器仍残留 /mnt bind 挂载项: ${JSON.stringify(podmanMounts)}`,
        );
        assert.equal(
          podmanMounts.some((m) => m.Destination === "/home/agent"),
          true,
          "重配置后容器缺少 /home/agent 持久命名卷挂载",
        );
        assert.equal(
          podmanMounts.some((m) => m.Destination === "/output"),
          true,
          "重配置后容器缺少 /output 持久命名卷挂载",
        );
      }

      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // D.6 Independently verify kernel /proc/self/mountinfo & absence of revoked Storage files
      //     (distinguishing an empty OCI mountpoint stub directory in committed upperdir from an active mount or leaked file!)
      const verifyUnmountedPy = [
        "import json, os, sys",
        "mnt_mounts = []",
        "with open('/proc/self/mountinfo', 'r', encoding='utf-8') as fh:",
        "    for line in fh:",
        "        parts = line.split()",
        "        if len(parts) >= 5:",
        "            mp = parts[4].replace('\\\\040', ' ')",
        "            if mp == '/mnt' or mp.startswith('/mnt/'):",
        "                mnt_mounts.append(mp)",
        "leaked_paths = [",
        "    p for p in (",
        "        '/mnt/allowed-pack/readme.txt',",
        "        '/mnt/allowed-pack/post-revoke-secret.txt',",
        "        '/mnt/forbidden-pack',",
        "        '/mnt/.env',",
        "    ) if os.path.lexists(p)",
        "]",
        "stub_exists = os.path.lexists('/mnt/allowed-pack')",
        "stub_is_plain_dir = os.path.isdir('/mnt/allowed-pack') and not os.path.islink('/mnt/allowed-pack')",
        "stub_entries = os.listdir('/mnt/allowed-pack') if stub_is_plain_dir else None",
        "report = {",
        "    'mntMounts': mnt_mounts,",
        "    'leakedPaths': leaked_paths,",
        "    'stubExists': stub_exists,",
        "    'stubIsPlainDir': stub_is_plain_dir,",
        "    'stubEntries': stub_entries,",
        "}",
        "print(json.dumps(report))",
        "if mnt_mounts or leaked_paths or (stub_exists and (not stub_is_plain_dir or len(stub_entries or []) > 0)):",
        "    sys.exit(1)",
      ].join("\n");

      const mountCheckRes = await ctx.execOk(
        "D.6-verify-kernel-mountinfo-and-no-storage-leak",
        id,
        {
          argv: ["python3", "-c", verifyUnmountedPy],
          allowDegradedForAdminVerify: true,
        },
        "重配置后原 Storage 授权挂载未解除或存在文件泄漏",
      );
      ctx.setExtraDetail("inContainerMountCheck", JSON.parse(mountCheckRes.stdout.trim()));

      // D.7 Independently verify /home/agent persistent volume data
      const homeReadRes = await ctx.execOk(
        "D.7-verify-home-volume-persisted",
        id,
        {
          argv: ["cat", "/home/agent/reconf-home.txt"],
          allowDegradedForAdminVerify: true,
        },
        "重配置挂载后 /home/agent 持久卷文件读取失败",
      );
      assert.equal(homeReadRes.stdout.trim(), "home-kept-v1", "/home/agent/reconf-home.txt 内容与重配置前不一致");

      // D.8 Independently verify /output persistent volume data
      const outputReadRes = await ctx.execOk(
        "D.8-verify-output-volume-persisted",
        id,
        {
          argv: ["cat", "/output/reconf-out.txt"],
          allowDegradedForAdminVerify: true,
        },
        "重配置挂载后 /output 持久卷文件读取失败",
      );
      assert.equal(outputReadRes.stdout.trim(), "output-kept-v1", "/output/reconf-out.txt 内容与重配置前不一致");

      // D.9 Independently verify container rootfs writable layer (/var/tmp & /tmp) persisted across commit
      const rootfsVarTmpRes = await ctx.execOk(
        "D.9-verify-rootfs-upperdir-var-tmp-persisted",
        id,
        {
          argv: ["cat", "/var/tmp/reconf-rootfs.txt"],
          allowDegradedForAdminVerify: true,
        },
        "重配置挂载后容器根文件系统可写层 (/var/tmp/reconf-rootfs.txt) 丢失",
      );
      assert.equal(
        rootfsVarTmpRes.stdout.trim(),
        "rootfs-upperdir-kept-v1",
        "/var/tmp/reconf-rootfs.txt 内容与重配置前不一致",
      );

      const rootfsTmpRes = await ctx.execOk(
        "D.10-verify-rootfs-upperdir-tmp-persisted",
        id,
        {
          argv: ["cat", "/tmp/reconf-tmp.txt"],
          allowDegradedForAdminVerify: true,
        },
        "重配置挂载后容器根文件系统可写层 (/tmp/reconf-tmp.txt) 丢失",
      );
      assert.equal(rootfsTmpRes.stdout.trim(), "tmp-upperdir-kept-v1", "/tmp/reconf-tmp.txt 内容与重配置前不一致");

      // D.11 Symlink inside Storage directory must block mount creation before container launch
      ctx.step("D.11-verify-symlink-escape-blocked");
      symlinkSync(join(outsideSecretDir, "outside.txt"), join(mockDurableRoot, "storage", "allowed-pack", "escape.lnk"));
      await mockStorage.updateStarcorePermissions("selfcheck-star", {
        sandboxDirectories: ["allowed-pack"],
      });
      const badId = makeTestSandboxId("badlnk");
      await assert.rejects(
        runtime.create({ id: badId, starcoreId: "selfcheck-star", allowDegradedForAdminVerify: true }),
        { code: "SANDBOX_MOUNT_UNSAFE_CONTENT" },
      );
      createdSandboxIds.delete(badId);

      ctx.step("D.12-destroy");
      await ctx.releaseSandbox(id);
      return {
        summary:
          "已授权目录严格只读、未授权目录不可见、撤销授权立即停机、重配置后内核挂载已解除且 /home/agent、/output 与 rootfs 可写层完整保留。",
      };
    });

    // Scenario E: Actual cgroup v2 CPU, Memory, PIDs limits & Network Isolation (with localhost loopback working)
    await runScenario("E", "CPU / 内存 / PIDs 实际 cgroup 限制与网络隔离验证", async (ctx) => {
      ctx.step("E.1-create-and-start-with-limits");
      const id = ctx.makeSandbox("limits");
      await runtime.create({
        id,
        resources: {
          cpus: 1,
          memoryBytes: 256 * 1024 ** 2,
          pidsLimit: 64,
        },
        allowDegradedForAdminVerify: true,
      });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // 1. Verify kernel cgroup v2 files inside container
      const cgRes = await ctx.execOk(
        "E.2-verify-cgroup-v2-limits",
        id,
        {
          shellCommand: [
            "cat /sys/fs/cgroup/cpu.max",
            "cat /sys/fs/cgroup/memory.max",
            "cat /sys/fs/cgroup/pids.max",
          ].join(" && "),
          allowDegradedForAdminVerify: true,
        },
        "读取沙盒内部 cgroup 文件失败",
      );
      const [cpuLine = "", memLine = "", pidsLine = ""] = cgRes.stdout.trim().split(/\r?\n/);
      assert.notEqual(cpuLine.split(/\s+/)[0], "max", `CPU 配额未实际生效: ${cpuLine}`);
      assert.equal(Number(memLine.trim()), 256 * 1024 ** 2, `内存硬限制未实际生效: ${memLine}`);
      assert.equal(Number(pidsLine.trim()), 64, `PIDs 硬限制未实际生效: ${pidsLine}`);

      // 2. Verify external network & cloud metadata blocked, while internal 127.0.0.1 HTTP server works!
      await ctx.execOk(
        "E.3-verify-network-isolation-and-loopback",
        id,
        {
          shellCommand: [
            "python3 -c 'import socket,sys\ns=socket.socket()\ns.settimeout(1.5)\ntry:\n s.connect((\"169.254.169.254\",80)); sys.exit(1)\nexcept OSError:\n pass'",
            "node -e 'const http=require(\"http\"); const srv=http.createServer((_,res)=>{res.setHeader(\"Connection\",\"close\");res.end(\"LOCAL_OK\");}); srv.listen(0,\"127.0.0.1\",async()=>{ const addr=srv.address(); const port=typeof addr===\"object\"&&addr?addr.port:0; const r=await fetch(\"http://127.0.0.1:\"+port); const t=await r.text(); srv.close(()=>process.exit(t===\"LOCAL_OK\"?0:1)); });'",
          ].join(" && "),
          timeoutMs: 15_000,
          allowDegradedForAdminVerify: true,
        },
        "网络隔离或容器内部 localhost 回环测试失败",
      );

      ctx.step("E.4-destroy");
      await ctx.releaseSandbox(id);
      return {
        summary: `cgroup v2 实测生效（cpu.max=${cpuLine}, memory.max=${memLine}, pids.max=${pidsLine}），外部网络阻断且内部 localhost 可用。`,
      };
    });

    // Scenario F: Exec exit codes, stdin, stdout/stderr separation, output truncation, timeout, cancellation & orphan reaping
    await runScenario("F", "命令执行、标准输入、输出截断、超时取消及子进程收敛验证", async (ctx) => {
      ctx.step("F.1-create-and-start");
      const id = ctx.makeSandbox("exec");
      await runtime.create({ id, allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });

      // Stage `/home/agent/proc_audit.py` & `/home/agent/sleeper_child.py` via structured argv + stdin
      // to inspect target `(pid, starttime, exe, exact argv)` while precisely excluding ONLY the current
      // audit command's verified `(audit_self + IN_CONTAINER_EXEC_WRAPPER_SCRIPT)` execution chain.
      await ctx.execOk(
        "F.2-stage-proc-audit-helpers",
        id,
        {
          argv: ["/bin/sh", "-c", "cat > /home/agent/proc_audit.py"],
          stdin: SCENARIO_F_PROC_AUDIT_PY,
          allowDegradedForAdminVerify: true,
        },
        "写入进程身份审计脚本失败",
      );
      await ctx.execOk(
        "F.2b-stage-sleeper-helper",
        id,
        {
          argv: ["/bin/sh", "-c", "cat > /home/agent/sleeper_child.py"],
          stdin: SCENARIO_F_SLEEPER_CHILD_PY,
          allowDegradedForAdminVerify: true,
        },
        "写入受控长睡眠子进程脚本失败",
      );

      // F.2c Positive control: while a real target `sleeper_child.py` is alive, `proc_audit.py`
      //      (running under `IN_CONTAINER_EXEC_WRAPPER_SCRIPT` whose own `/bin/sh` argv ALSO contains `ctrlMarker`)
      //      MUST detect the live target (`exitCode === 1`) and MUST NOT report the audit wrapper in `survivors`.
      ctx.step("F.2c-positive-control-live-target-detected");
      const ctrlMarker = `stardust-f-ctrl-${randomUUID().slice(0, 8)}`;
      const ctrlPidFile = "/home/agent/f_ctrl.pid";
      const spawnCtrlPy = [
        "import os, subprocess, sys, time",
        "pid_file, marker = sys.argv[1], sys.argv[2]",
        "try:",
        "    os.unlink(pid_file)",
        "except OSError:",
        "    pass",
        "subprocess.Popen(",
        "    ['/usr/bin/python3', '/home/agent/sleeper_child.py', pid_file, marker],",
        "    start_new_session=True,",
        "    close_fds=True,",
        "    stdin=subprocess.DEVNULL,",
        "    stdout=subprocess.DEVNULL,",
        "    stderr=subprocess.DEVNULL,",
        ")",
        "deadline = time.monotonic() + 5.0",
        "while time.monotonic() < deadline:",
        "    if os.path.isfile(pid_file) and os.path.getsize(pid_file) > 0:",
        "        with open(pid_file, 'r', encoding='utf-8') as fh:",
        "            print(fh.read().strip())",
        "        sys.exit(0)",
        "    time.sleep(0.02)",
        "sys.exit(1)",
      ].join("\n");

      const ctrlSpawnRes = await ctx.execOk(
        "F.2c-spawn-positive-control-target",
        id,
        {
          argv: ["python3", "-c", spawnCtrlPy, ctrlPidFile, ctrlMarker],
          allowDegradedForAdminVerify: true,
        },
        "启动进程审计阳性对照目标进程失败",
      );
      const ctrlTargetRecord = JSON.parse(ctrlSpawnRes.stdout.trim());
      assert.equal(typeof ctrlTargetRecord.pid, "number");
      assert.ok(ctrlTargetRecord.pid > 1);

      const posCtrlRes = ctx.recordExec(
        "F.2c-positive-control-live-target-detected",
        await runtime.execute(id, {
          argv: ["python3", "/home/agent/proc_audit.py", ctrlPidFile, ctrlMarker],
          allowDegradedForAdminVerify: true,
        }),
      );
      assert.equal(
        posCtrlRes.exitCode,
        1,
        `阳性对照失败：真实目标进程存活时 proc_audit.py 必须返回 exitCode=1，实际=${String(posCtrlRes.exitCode)} stdout=${posCtrlRes.stdout}`,
      );
      const posCtrlReport = JSON.parse(posCtrlRes.stdout.trim());
      assert.equal(posCtrlReport.clean, false);
      assert.ok(
        Array.isArray(posCtrlReport.auditChain) &&
          posCtrlReport.auditChain.some((/** @type {{ role?: string }} */ item) => item.role === "audit_exec_wrapper"),
        `阳性对照必须精确识别当前审计 Wrapper 执行链: ${posCtrlRes.stdout}`,
      );
      assert.equal(
        posCtrlReport.survivors.length,
        1,
        `阳性对照必须仅命中真实存活目标进程且不误报审计 Wrapper: ${posCtrlRes.stdout}`,
      );
      assert.equal(posCtrlReport.survivors[0].pid, ctrlTargetRecord.pid);
      assert.equal(posCtrlReport.survivors[0].starttime, ctrlTargetRecord.starttime);
      assert.ok(posCtrlReport.survivors[0].matches.includes("target_identity"));
      assert.ok(posCtrlReport.survivors[0].matches.includes("target_exe_and_argv"));

      // F.2d Negative control: terminate ONLY the target process (keeping `ctrlPidFile` on disk),
      //      then execute `proc_audit.py` while its parent `IN_CONTAINER_EXEC_WRAPPER_SCRIPT` `/bin/sh`
      //      is actively alive with `ctrlMarker` in its `argv` -> MUST pass (`exitCode === 0`, `clean === true`)!
      ctx.step("F.2d-negative-control-exited-target-with-wrapper-present");
      const killCtrlPy = [
        "import json, os, signal, sys, time",
        "pid_file = sys.argv[1]",
        "rec = json.loads(open(pid_file, 'r', encoding='utf-8').read())",
        "target_pid = int(rec['pid'])",
        "target_start = str(rec['starttime'])",
        "def is_same_live_target():",
        "    try:",
        "        raw = open(f'/proc/{target_pid}/stat', 'r', encoding='utf-8').read()",
        "        fields = raw[raw.rfind(')') + 1:].split()",
        "        return len(fields) >= 20 and fields[0] != 'Z' and fields[19] == target_start",
        "    except OSError:",
        "        return False",
        "if is_same_live_target():",
        "    os.kill(target_pid, signal.SIGKILL)",
        "deadline = time.monotonic() + 5.0",
        "while time.monotonic() < deadline:",
        "    if not is_same_live_target():",
        "        sys.exit(0)",
        "    time.sleep(0.02)",
        "sys.exit(1)",
      ].join("\n");
      await ctx.execOk(
        "F.2d-terminate-control-target",
        id,
        {
          argv: ["python3", "-c", killCtrlPy, ctrlPidFile],
          allowDegradedForAdminVerify: true,
        },
        "终止进程审计对照目标进程失败",
      );

      const negCtrlRes = await ctx.execOk(
        "F.2d-negative-control-exited-target-with-wrapper-present",
        id,
        {
          argv: ["python3", "/home/agent/proc_audit.py", ctrlPidFile, ctrlMarker],
          allowDegradedForAdminVerify: true,
        },
        "阴性对照失败：目标进程已退出而审计 Wrapper 仍存在时 proc_audit.py 必须通过",
      );
      const negCtrlReport = JSON.parse(negCtrlRes.stdout.trim());
      assert.equal(negCtrlReport.clean, true);
      assert.ok(
        Array.isArray(negCtrlReport.auditChain) &&
          negCtrlReport.auditChain.some((/** @type {{ role?: string }} */ item) => item.role === "audit_exec_wrapper"),
        `阴性对照必须确认父级审计 Wrapper 在执行期间实际存在且被精确识别: ${negCtrlRes.stdout}`,
      );
      ctx.setExtraDetail("procAuditControls", {
        positiveSurvivorMatches: posCtrlReport.survivors[0].matches,
        negativeAuditChainRoles: negCtrlReport.auditChain.map((/** @type {{ role?: string }} */ item) => item.role),
      });
      await ctx.execOk(
        "F.2e-clean-control-pidfile",
        id,
        {
          argv: ["rm", "-f", ctrlPidFile],
          allowDegradedForAdminVerify: true,
        },
        "清理进程审计对照 pid 文件失败",
      );

      // F.3 Normal stdin + stdout/stderr + non-zero exit code
      ctx.step("F.3-stdin-stdout-stderr-exitcode");
      const ioRes = ctx.recordExec(
        "F.3-stdin-stdout-stderr-exitcode",
        await runtime.execute(id, {
          shellCommand: 'read line; printf "OUT:%s" "$line"; printf "ERR_MSG" >&2; exit 42',
          stdin: "hello-sandbox\n",
          allowDegradedForAdminVerify: true,
        }),
      );
      assert.equal(ioRes.exitCode, 42);
      assert.equal(ioRes.stdout, "OUT:hello-sandbox");
      assert.equal(ioRes.stderr, "ERR_MSG");

      // F.4 Output byte limit truncation
      ctx.step("F.4-output-truncation");
      const truncRes = ctx.recordExec(
        "F.4-output-truncation",
        await runtime.execute(id, {
          shellCommand: "head -c 4096 /dev/zero | tr '\\0' 'A'",
          maxOutputBytes: 1024,
          allowDegradedForAdminVerify: true,
        }),
      );
      assert.equal(truncRes.stdoutBytes, 1024);
      assert.equal(truncRes.stdoutTruncated, true);

      // F.5 Timeout with detached background grandchild -> must reap grandchild cleanly!
      ctx.step("F.5-timeout-background-child-reap");
      const timeoutMarker = `stardust-f-timeout-${randomUUID().slice(0, 8)}`;
      const timeoutPidFile = "/home/agent/f_timeout.pid";
      const timeoutRes = ctx.recordExec(
        "F.5-timeout-background-child-reap",
        await runtime.execute(id, {
          argv: [
            "/bin/sh",
            "-c",
            `rm -f ${timeoutPidFile}; (python3 /home/agent/sleeper_child.py ${timeoutPidFile} ${timeoutMarker} >/dev/null 2>&1 &) ; while [ ! -s ${timeoutPidFile} ]; do sleep 0.02; done; sleep 120`,
          ],
          timeoutMs: 2_000,
          allowDegradedForAdminVerify: true,
        }),
      );
      assert.equal(timeoutRes.timedOut, true);
      assert.equal(timeoutRes.processConverged, true);
      if (timeoutRes.stoppedSandboxToConverge) {
        await runtime.start(id, { allowDegradedForAdminVerify: true });
      }
      await ctx.execOk(
        "F.5b-verify-timeout-child-reaped",
        id,
        {
          argv: ["python3", "/home/agent/proc_audit.py", timeoutPidFile, timeoutMarker],
          allowDegradedForAdminVerify: true,
        },
        "超时后后台子进程未被彻底回收",
      );

      // F.6 Deterministic user cancellation via AbortController once background child PID is recorded & READY emitted
      ctx.step("F.6-cancel-background-child-reap");
      const cancelMarker = `stardust-f-cancel-${randomUUID().slice(0, 8)}`;
      const cancelPidFile = "/home/agent/f_cancel.pid";
      const abortCtrl = new AbortController();
      let cancelTriggered = false;
      const cancelRes = ctx.recordExec(
        "F.6-cancel-background-child-reap",
        await runtime.execute(id, {
          argv: [
            "/bin/sh",
            "-c",
            `rm -f ${cancelPidFile}; (python3 /home/agent/sleeper_child.py ${cancelPidFile} ${cancelMarker} >/dev/null 2>&1 &) ; while [ ! -s ${cancelPidFile} ]; do sleep 0.02; done; printf "READY\\n"; sleep 120`,
          ],
          timeoutMs: 30_000,
          signal: abortCtrl.signal,
          onStdoutChunk: (chunk) => {
            if (!cancelTriggered && chunk.toString("utf8").includes("READY")) {
              cancelTriggered = true;
              abortCtrl.abort();
            }
          },
          allowDegradedForAdminVerify: true,
        }),
      );
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.processConverged, true);
      if (cancelRes.stoppedSandboxToConverge) {
        await runtime.start(id, { allowDegradedForAdminVerify: true });
      }
      await ctx.execOk(
        "F.6b-verify-cancel-child-reaped",
        id,
        {
          argv: ["python3", "/home/agent/proc_audit.py", cancelPidFile, cancelMarker],
          allowDegradedForAdminVerify: true,
        },
        "取消执行后后台子进程未被彻底回收",
      );

      // F.7 Detached session (`setsid`) + wiped environment (`env={}`) + closed FDs (`close_fds=True`) orphan adopted by PID 1,
      //     PLUS concurrent execution impact verification (`interruptedConcurrentExecIds` + verified container stop)!
      ctx.step("F.7-stealth-setsid-convergence-and-concurrent-impact");
      const preStealthState = await runtime.inspect(id);
      const stealthMarker = `stardust-f-stealth-${randomUUID().slice(0, 8)}`;
      const stealthPidFile = "/home/agent/f_stealth.pid";

      /** @type {() => void} */
      let markConcurrentReady = () => {};
      const concurrentReadyPromise = new Promise((resolveReady) => {
        markConcurrentReady = () => resolveReady(undefined);
      });
      const concurrentExecPromise = runtime.execute(id, {
        argv: ["/bin/sh", "-c", 'printf "CONCURRENT_READY\\n"; exec sleep 60'],
        timeoutMs: 45_000,
        onStdoutChunk: (chunk) => {
          if (chunk.toString("utf8").includes("CONCURRENT_READY")) {
            markConcurrentReady();
          }
        },
        allowDegradedForAdminVerify: true,
      });
      await concurrentReadyPromise;

      const stealthLauncherPy = [
        "import os, subprocess, sys, time",
        "pid_file = sys.argv[1]",
        "marker = sys.argv[2]",
        "try:",
        "    os.unlink(pid_file)",
        "except OSError:",
        "    pass",
        "subprocess.Popen(",
        "    ['/usr/bin/python3', '/home/agent/sleeper_child.py', pid_file, marker],",
        "    start_new_session=True,",
        "    env={},",
        "    close_fds=True,",
        "    stdin=subprocess.DEVNULL,",
        "    stdout=subprocess.DEVNULL,",
        "    stderr=subprocess.DEVNULL,",
        ")",
        "deadline = time.monotonic() + 5.0",
        "while time.monotonic() < deadline:",
        "    if os.path.isfile(pid_file) and os.path.getsize(pid_file) > 0:",
        "        break",
        "    time.sleep(0.02)",
        "time.sleep(120)",
      ].join("\n");

      const stealthRes = ctx.recordExec(
        "F.7-stealth-setsid-timeout",
        await runtime.execute(id, {
          argv: ["python3", "-c", stealthLauncherPy, stealthPidFile, stealthMarker],
          timeoutMs: 1_800,
          allowDegradedForAdminVerify: true,
        }),
      );
      const concurrentRes = await concurrentExecPromise;
      ctx.setExtraDetail("stealthConvergence", {
        convergenceAction: stealthRes.convergenceAction,
        stoppedSandboxToConverge: stealthRes.stoppedSandboxToConverge,
        interruptedConcurrentExecIds: stealthRes.interruptedConcurrentExecIds,
        concurrentExecId: concurrentRes.execId,
      });

      assert.equal(stealthRes.timedOut, true);
      assert.equal(stealthRes.processConverged, true, "脱离会话且清空环境变量的子进程必须完成安全收敛");
      assert.equal(
        stealthRes.stoppedSandboxToConverge,
        true,
        "无法归属的脱离会话孤儿进程必须触发停止整个沙盒容器以保证彻底收敛",
      );
      assert.equal(stealthRes.convergenceAction, "container_stopped");
      assert.ok(
        Array.isArray(stealthRes.interruptedConcurrentExecIds) &&
          stealthRes.interruptedConcurrentExecIds.includes(concurrentRes.execId),
        `停止沙盒收敛时必须如实报告受影响的并发执行 ID（expected ${concurrentRes.execId}, got ${JSON.stringify(stealthRes.interruptedConcurrentExecIds)}）`,
      );
      assert.equal(concurrentRes.processConverged, true, "被并发中断的同沙盒执行任务同样必须完成停机收敛核验");

      // Verify actual physical container stop decoupled from business `error` state (preserving exitCode 137 & errorDiagnostic if present)
      const stoppedAfterStealth = await runtime.inspect(id);
      assert.equal(stoppedAfterStealth.running, false, "停机收敛后沙盒 running 必须为 false");
      assert.equal(stoppedAfterStealth.paused, false, "停机收敛后沙盒 paused 必须为 false");
      assert.equal(stoppedAfterStealth.pid, null, "停机收敛后沙盒不得残留活跃容器主进程 PID");
      assert.equal(stoppedAfterStealth.adminInterventionRequired, false);
      assert.ok(
        stoppedAfterStealth.state === "stopped" ||
          (stoppedAfterStealth.state === "error" && Boolean(stoppedAfterStealth.errorDiagnostic)),
        `停机收敛后沙盒业务状态异常: state=${stoppedAfterStealth.state} diag=${String(stoppedAfterStealth.errorDiagnostic)}`,
      );
      const podmanBinForF7 = initialCaps.podmanBinary;
      assert.ok(podmanBinForF7, "缺少可用的 Podman 可执行文件路径");
      const rawPostStealthInspect = spawnSync(
        podmanBinForF7,
        [...buildPodmanCliPrefix(), "container", "inspect", "--format", "json", "--", `stardust-sbx-${id}`],
        { encoding: "utf8", env: buildPodmanCliEnv() },
      );
      assert.equal(rawPostStealthInspect.status, 0, `停机收敛后原始 podman inspect 失败: ${rawPostStealthInspect.stderr}`);
      const rawPostStealthArr = /** @type {Record<string, unknown>[]} */ (JSON.parse(rawPostStealthInspect.stdout));
      const rawPhysicalEval = evaluateRawContainerPhysicallyStopped(rawPostStealthArr[0], {
        sandboxId: id,
        installationId: preStealthState.installationId,
        expectedContainerId: preStealthState.containerId,
      });
      assert.equal(
        rawPhysicalEval.physicallyStopped,
        true,
        `停机收敛后原始容器物理状态校验未通过: ${JSON.stringify(rawPhysicalEval)}`,
      );

      // Restart sandbox and verify by exact (pid, starttime) & argv marker that zero stealth processes remain
      await runtime.start(id, { allowDegradedForAdminVerify: true });
      await ctx.execOk(
        "F.7b-verify-stealth-orphan-eliminated",
        id,
        {
          argv: ["python3", "/home/agent/proc_audit.py", stealthPidFile, stealthMarker],
          allowDegradedForAdminVerify: true,
        },
        "清除环境变量并脱离会话的子进程未被彻底收敛清零",
      );

      ctx.step("F.8-destroy");
      await ctx.releaseSandbox(id);
      return {
        summary:
          "退出码、stdin、流截断、超时取消、脱离会话孤儿进程停机收敛核验及并发执行影响报告均通过，无任何残留进程。",
      };
    });

    // Scenario G: Non-Stardust container ownership isolation
    await runScenario("G", "Runtime 实例所有权边界验证（不接管/不销毁外部容器）", async (ctx) => {
      ctx.step("G.1-create-external-and-spoof-containers");
      const podmanBin = initialCaps.podmanBinary;
      if (!podmanBin) {
        throw new Error("缺少可用的 Podman 可执行文件路径");
      }

      const extName = `non-stardust-verify-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const spoofId = `sbx-foreign-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const spoofContainerName = `stardust-sbx-${spoofId}`;

      externalContainerNames.add(extName);
      externalContainerNames.add(spoofContainerName);

      try {
        const mkExt = spawnSync(
          podmanBin,
          [
            ...buildPodmanCliPrefix(),
            "container",
            "create",
            "--name",
            extName,
            "--network",
            "none",
            "--",
            runtime.baseImageName,
          ],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(mkExt.status, 0, `创建外部对照容器失败: ${mkExt.stderr}`);

        const mkSpoof = spawnSync(
          podmanBin,
          [
            ...buildPodmanCliPrefix(),
            "container",
            "create",
            "--name",
            spoofContainerName,
            "--network",
            "none",
            "--",
            runtime.baseImageName,
          ],
          { encoding: "utf8", env: buildPodmanCliEnv() },
        );
        assert.equal(mkSpoof.status, 0, `创建伪造同名对照容器失败: ${mkSpoof.stderr}`);

        ctx.step("G.2-verify-list-and-ownership-rejection");
        const listed = await runtime.list();
        assert.equal(
          listed.some((item) => item.containerName === extName || item.containerName === spoofContainerName),
          false,
          "list() 不得返回非当前 Stardust 实例创建的外部容器",
        );

        await assert.rejects(runtime.inspect(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.stop(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.freeze(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });
        await assert.rejects(runtime.resume(spoofId, { allowDegradedForAdminVerify: true }), {
          code: "SANDBOX_OWNERSHIP_MISMATCH",
        });
        await assert.rejects(runtime.destroy(spoofId), { code: "SANDBOX_OWNERSHIP_MISMATCH" });

        // Confirm neither external container was deleted by any of the rejected operations above
        ctx.step("G.3-verify-external-containers-intact");
        for (const cName of [extName, spoofContainerName]) {
          /** @type {number | null} */
          const existsStatus = spawnSync(
            podmanBin,
            [...buildPodmanCliPrefix(), "container", "exists", "--", cName],
            { encoding: "utf8", env: buildPodmanCliEnv() },
          ).status;
          assert.equal(existsStatus, 0, `外部容器 ${cName} 被意外删除`);
        }

        return {
          summary: "未带当前 Stardust installationId 标签的外部容器与伪造同名容器均被严格拒绝接管、停止或删除。",
        };
      } finally {
        for (const cName of [extName, spoofContainerName]) {
          spawnSync(podmanBin, [...buildPodmanCliPrefix(), "container", "rm", "-f", "--", cName], {
            stdio: "ignore",
            env: buildPodmanCliEnv(),
          });
          externalContainerNames.delete(cName);
        }
      }
    });

    // Scenario H: Restart discovery across fresh Worker & Core Runtime instances
    await runScenario("H", "重启后持久沙盒实例重新发现验证", async (ctx) => {
      ctx.step("H.1-create-start-and-seed-marker");
      const id = ctx.makeSandbox("rediscover");
      await runtime.create({ id, displayName: "Restart Persist", allowDegradedForAdminVerify: true });
      await runtime.start(id, { allowDegradedForAdminVerify: true });
      await ctx.execOk(
        "H.1b-write-marker",
        id,
        {
          shellCommand: "echo 'survived-restart' > /home/agent/marker.txt",
          allowDegradedForAdminVerify: true,
        },
        "写入重启验证标记文件失败",
      );

      ctx.step("H.2-restart-worker-and-reconnect-client");
      /** @type {WorkerSandboxRuntimeClientInstance | PodmanRuntimeInstance} */
      let restartedRuntime;
      if (args.viaWorker && activeWorkerServer) {
        // Simulate Sandbox Runtime Worker restart (without stopping active containers) and fresh Core client reconnection
        await activeWorkerServer.stop({ stopManagedContainers: false });
        activeWorkerServer = await startSelfCheckWorkerServer();
        restartedRuntime = new WorkerSandboxRuntimeClient({
          durableRuntimeRoot: mockDurableRoot,
          socketPath: ipcSocketPath,
          tokenFilePath: ipcTokenPath,
          skipDisplacedInstallationSweep: true,
          ...(args.baseImage ? { baseImage: args.baseImage } : {}),
          storageService: mockStorage,
          logs,
        });
      } else {
        // Create a brand-new PodmanRuntime pointing to the same durableRuntimeRoot & isolated direct state dir
        restartedRuntime = new PodmanRuntime({
          durableRuntimeRoot: mockDurableRoot,
          dataRoot: mockDirectStateDir,
          ...(args.runtimeRoot ? { sandboxRuntimeRoot: resolve(args.runtimeRoot) } : {}),
          ...(args.runRoot ? { sandboxRunRoot: resolve(args.runRoot) } : {}),
          ...(args.baseImage ? { baseImage: args.baseImage } : {}),
          storageService: mockStorage,
          logs,
        });
      }
      activeRuntimeForCleanup = restartedRuntime;

      await restartedRuntime.probe({ mode: "lightweight" });

      ctx.step("H.3-verify-rediscovery-and-marker");
      const discovered = await restartedRuntime.list();
      const found = discovered.find((item) => item.id === id);
      assert.ok(found, "新 Runtime 实例未能重新发现此前创建的持久沙盒");
      assert.equal(found.displayName, "Restart Persist");
      assert.equal(found.state, "running");

      const inspected = await restartedRuntime.inspect(id);
      assert.equal(inspected.state, "running");
      assert.equal(inspected.running, true);

      const readMarker = await ctx.execOk(
        "H.3b-read-marker-after-restart",
        id,
        {
          argv: ["cat", "/home/agent/marker.txt"],
          allowDegradedForAdminVerify: true,
        },
        "重启后读取持久标记文件失败",
      );
      assert.equal(readMarker.stdout.trim(), "survived-restart");

      ctx.step("H.4-destroy-and-verify-absent");
      await ctx.releaseSandbox(id);

      const postDestroyList = await restartedRuntime.list();
      assert.equal(
        postDestroyList.some((item) => item.id === id),
        false,
        "销毁后测试沙盒不得残留在实例列表中",
      );

      return {
        summary: "重建 Runtime 管理实例后准确识别已有 Stardust 沙盒及其持久工作文件，无重复创建或遗失。",
      };
    });

    const overallPassed = scenarios.length === 8 && scenarios.every((s) => s.passed);
    const bootId = existsSync("/proc/sys/kernel/random/boot_id")
      ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      : null;

    const reconciledCaps = reconcileDiskProtectionWithRealCore(initialCaps);
    const finalAvailabilityStatus =
      overallPassed && reconciledCaps.diskProtection.effectiveProtectionLevel !== "none"
        ? "available"
        : "degraded";

    /** @type {SandboxVerificationReport} */
    const finalReport = {
      format: 1,
      verifiedAt: new Date().toISOString(),
      bootId,
      platform: process.platform,
      arch: process.arch,
      podmanVersion: reconciledCaps.podmanVersion,
      baseImage: runtime.baseImageName,
      baseImageId,
      baseImageSizeBytes,
      overallPassed,
      capabilities: {
        ...reconciledCaps,
        baseImageId,
        baseImageSizeBytes,
        status: finalAvailabilityStatus,
        probeMode: overallPassed ? "verified" : "lightweight",
      },
      scenarios,
    };

    if (args.reportOut) {
      const outPath = isAbsolute(args.reportOut) ? args.reportOut : resolve(process.cwd(), args.reportOut);
      mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
      writeFileSync(outPath, `${JSON.stringify(finalReport, null, 2)}\n`, { mode: 0o600 });
      console.log(`[Stardust Sandbox S1] 已保存结构化验证报告：${outPath}`);
    }

    console.log(
      `\n[Stardust Sandbox S1] 实机验收汇总：${scenarios.filter((s) => s.passed).length}/${scenarios.length} 通过`,
    );
    if (!overallPassed) {
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", sigintHandler);
    process.off("SIGTERM", sigtermHandler);
    await cleanupAllTestArtifacts();
  }
}

if (isExecutedAsMainModule(import.meta)) {
  await runLiveSelfCheckCli();
}
