import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const coreAccount = "stardust-ci-core";

/** @param {string[]} args */
function fixtureCommand(args) {
  const result = spawnSync("sudo", ["-n", ...args], { cwd: "/", encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `sudo ${args[0]} failed: ${result.stderr.trim().slice(0, 2000)}`);
  return result.stdout.trimEnd();
}

/** @param {string[]} args */
export function runAsCiCore(args) {
  return fixtureCommand(["-u", coreAccount, "--", ...args]);
}

export function makeCrossAccountFixture() {
  // /run is shared with the Worker even with PrivateTmp=yes and has no runner-home ancestors.
  const root = fixtureCommand(["mktemp", "-d", "/run/stardust-oci-cross-account-XXXXXXXX"]);
  assert.match(root, /^\/run\/stardust-oci-cross-account-[A-Za-z0-9]{8}$/);
  return root;
}

/** @param {string} root */
export function removeCrossAccountFixture(root) {
  assert.match(root, /^\/run\/stardust-oci-cross-account-[A-Za-z0-9]{8}$/);
  // The root is allocated directly under /run and includes a Core-owned 0700 directory.
  fixtureCommand(["rm", "-rf", "--one-file-system", "--", root]);
}

/** @param {string} source @param {string} target */
export function copyCrossAccountPackage(source, target) {
  const npmBin = join(source, "node_modules", ".bin");
  for (const entry of ["package.json", "version.json", "apps/server/dist", "node_modules"]) {
    const path = join(source, entry);
    if (entry === "version.json" && !existsSync(path)) continue;
    cpSync(path, join(target, entry), {
      recursive: true,
      filter(file) {
        if (file === npmBin) return false;
        const info = lstatSync(file);
        assert.ok(info.isFile() || info.isDirectory(), `Unexpected fixture package entry: ${file}`);
        return true;
      },
    });
  }
}

/** @param {string} root @param {string} source @param {number} runnerUid @param {number} runnerGid */
export function stageCrossAccountFixture(root, source, runnerUid, runnerGid) {
  const packageRoot = join(root, "package");
  const dataRoot = join(root, "core-data");
  fixtureCommand(["chown", `${runnerUid}:${runnerGid}`, root]);
  mkdirSync(packageRoot, { mode: 0o700 });
  copyCrossAccountPackage(source, packageRoot);
  fixtureCommand(["setfacl", "-m", `u:${coreAccount}:--x`, root]);
  fixtureCommand(["setfacl", "-R", "-P", "-m", `u:${coreAccount}:r-X`, packageRoot]);
  fixtureCommand(["install", "-d", "-o", coreAccount, "-g", coreAccount, "-m", "0700", dataRoot]);
  return { packageRoot, dataRoot };
}

/** @param {string[]} files @param {string[]} directories */
export function auditCorePackageAccess(files, directories) {
  /** @type {Map<string, "file" | "directory">} */
  const paths = new Map();
  for (const path of [...directories, ...files]) {
    assert.ok(isAbsolute(path));
    for (let parent = dirname(path); !paths.has(parent); parent = dirname(parent)) {
      paths.set(parent, "directory");
      if (parent === dirname(parent)) break;
    }
    paths.set(path, files.includes(path) ? "file" : "directory");
  }
  const access = runAsCiCore(["/bin/sh", "-c", [
    'cd / || exit',
    'id -u',
    'while [ "$#" -ne 0 ]; do',
    '  kind=$1 path=$2; shift 2',
    '  r=no; x=no; w=no',
    '  [ -r "$path" ] && r=yes',
    '  [ -x "$path" ] && x=yes',
    '  [ -w "$path" ] && w=yes',
    '  printf "%s read=%s traverse-or-execute=%s write=%s %s\\n" "$kind" "$r" "$x" "$w" "$path"',
    'done',
  ].join("\n"), "core-access", ...[...paths].flatMap(([path, kind]) => [kind, path])]);
  const [uid, ...checks] = access.split("\n");
  const effectiveAcls = fixtureCommand(["getfacl", "-p", "-e", "--", ...paths.keys()]);
  return { uid: Number(uid), checks, effectiveAcls };
}

/**
 * Run all cleanup actions and retain the original acceptance error.
 * @param {() => void} verify
 * @param {(() => void)[]} cleanup
 * @param {(errors: unknown[]) => void} reportCleanupErrors
 */
export function verifyWithCleanup(verify, cleanup, reportCleanupErrors) {
  let acceptanceFailed = false;
  try {
    verify();
  } catch (error) {
    acceptanceFailed = true;
    throw error;
  } finally {
    const cleanupErrors = [];
    for (const action of cleanup) {
      try {
        action();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      reportCleanupErrors(cleanupErrors);
      if (!acceptanceFailed) throw new AggregateError(cleanupErrors, "OCI fixture cleanup failed");
    }
  }
}
