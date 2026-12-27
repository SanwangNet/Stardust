import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyWorkerUnitFragment } from "../scripts/sandbox/verify-linux-worker-unit.mjs";

test("Worker FragmentPath accepts the installed unit and its XDG directory alias", async t => {
  const root = await mkdtemp(join(tmpdir(), "stardust-worker-fragment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installedDir = join(root, "etc", "systemd", "user");
  const xdgDir = join(root, "etc", "xdg", "systemd", "user");
  const unitName = "stardust-sandbox-worker.service";
  const installedPath = join(installedDir, unitName);
  const fragmentPath = join(xdgDir, unitName);
  const contents = "[Service]\nDelegate=cpu memory pids\n";

  await mkdir(installedDir, { recursive: true });
  await mkdir(join(xdgDir, ".."), { recursive: true });
  await writeFile(installedPath, contents);
  assert.ok((await verifyWorkerUnitFragment(installedPath, installedPath)).isFile());

  if (process.platform === "win32") {
    await symlink(installedDir, xdgDir, "junction");
  } else {
    await symlink("../../systemd/user", xdgDir, "dir");
  }
  assert.ok((await verifyWorkerUnitFragment(fragmentPath, installedPath)).isFile());

  await rm(xdgDir);
  await mkdir(xdgDir);
  await writeFile(fragmentPath, contents);
  await assert.rejects(verifyWorkerUnitFragment(fragmentPath, installedPath), /does not resolve/);
  await assert.rejects(verifyWorkerUnitFragment(join(xdgDir, "missing.service"), installedPath), { code: "ENOENT" });
  await assert.rejects(verifyWorkerUnitFragment("", installedPath), /must be absolute/);
  await assert.rejects(verifyWorkerUnitFragment(unitName, installedPath), /must be absolute/);
  await assert.rejects(verifyWorkerUnitFragment(installedDir, installedDir), /must be a regular file/);
});
