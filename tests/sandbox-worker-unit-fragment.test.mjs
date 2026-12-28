import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertPodmanProbe,
  assertUnitDelegation,
  assertWorkerCgroup,
  parseSystemdProperties,
  unifiedCgroup,
  verifyWorkerUnitFragment,
} from "../scripts/sandbox/verify-linux-worker-unit.mjs";

test("pre-build Worker probe allows a confirmed missing image only after successful rootless info", () => {
  const caps = {
    podmanInstalled: true, rootless: true, podmanVersion: "5.4.2",
    graphRoot: "/store/graphroot", runRoot: "/run/store",
    diskProtection: { effectiveProtectionLevel: "dedicated_runtime_volume" },
    baseImagePresent: false, failureReasons: [{ code: "BASE_IMAGE_MISSING" }],
  };
  assert.doesNotThrow(() => assertPodmanProbe(caps, true));
  assert.throws(() => assertPodmanProbe(caps, false), /reported failures/);
  assert.throws(() => assertPodmanProbe({ ...caps, rootless: false }, true), /Rootless Podman/);
  assert.throws(() => assertPodmanProbe({ ...caps, baseImagePresent: null,
    failureReasons: [{ code: "PODMAN_INFO_FAILED", exitCode: 125 }] }, true), /reported failures/);
  assert.throws(() => assertPodmanProbe({ ...caps, baseImagePresent: null,
    failureReasons: [] }, true), /presence must be known/);
});

test("systemd delegation requires an affirmative bool and the requested controllers when reported", () => {
  const unit = parseSystemdProperties(
    "LoadState=loaded\r\nActiveState=inactive\r\nDelegate=yes\r\nDelegateControllers=pids  cpu memory\r\n"
    + "DropInPaths=/etc/systemd/user/worker.service.d/extra=1.conf\r\n",
  );
  assert.equal(unit.DropInPaths, "/etc/systemd/user/worker.service.d/extra=1.conf");
  assert.doesNotThrow(() => assertUnitDelegation(unit, "Worker"));
  assert.throws(() => assertUnitDelegation({ ...unit, Delegate: "no" }, "Worker"), /Delegate must be yes/);
  assert.throws(() => assertUnitDelegation({ ...unit, Delegate: "cpu memory pids" }, "Worker"), /Delegate must be yes/);
  assert.throws(() => assertUnitDelegation({ ...unit, DelegateControllers: "" }, "Worker"), /missing controllers/);
  assert.throws(() => assertUnitDelegation({ ...unit, DelegateControllers: "cpuset memory pids" }, "Worker"), /cpu/);
  assert.throws(() => assertUnitDelegation({ ...unit, LoadState: "not-found" }, "Worker"), /must be loaded/);
  assert.throws(() => assertUnitDelegation({ ...unit, NeedDaemonReload: "yes" }, "Worker"), /daemon-reload/);
  const { DelegateControllers, ...oldSystemd } = unit;
  assert.doesNotThrow(() => assertUnitDelegation(oldSystemd, "Worker"));
});

test("Worker RPC PID and unified cgroup must match the active systemd unit under the user manager", () => {
  const manager = { ControlGroup: "/user.slice/user-1001.slice/user@1001.service" };
  const group = manager.ControlGroup + "/app.slice/stardust-sandbox-worker.service";
  const unit = { ActiveState: "active", MainPID: "123", ControlGroup: group };
  assert.equal(unifiedCgroup(`9:cpu:/legacy\n0::${group}/supervisor\n`), group + "/supervisor");
  assert.doesNotThrow(() => assertWorkerCgroup(group + "/supervisor", unit, manager, 123));
  assert.throws(() => assertWorkerCgroup(group + "-other", unit, manager, 123), /service cgroup/);
  assert.throws(() => assertWorkerCgroup(unifiedCgroup("9:cpu:/legacy"), unit, manager, 123), /service cgroup/);
  assert.throws(() => assertWorkerCgroup(group, unit, manager, 124), /MainPID/);
  assert.throws(() => assertWorkerCgroup(group, { ...unit, ActiveState: "inactive" }, manager, 123), /must be active/);
  assert.throws(() => assertWorkerCgroup(group, unit, { ControlGroup: "/user.slice/user-1002.slice/user@1002.service" }, 123), /user manager/);
});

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
