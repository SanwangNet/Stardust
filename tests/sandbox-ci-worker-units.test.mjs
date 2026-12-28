import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderCiWorkerUnits, workerServiceName, workerSocketName } from "../scripts/sandbox/render-ci-worker-units.mjs";

const config = {
  nodeExecutable: "/opt/node bin/node",
  workerScriptPath: "/opt/stardust dist%/$release/sandbox-worker.js",
  workingDirectory: "/opt/stardust dist%/$release",
  socketPath: "/tmp/stardust CI%/worker.sock",
  tokenFilePath: "/tmp/stardust CI%/ipc.token",
  runtimeRoot: "/tmp/stardust CI%",
  runRoot: "/tmp/stardust-run",
  simCoreRoot: '/tmp/core "test"\\data',
  uid: 1001,
  gid: 1001,
  ipcGroup: "stardust-ci-ipc",
  imageTag: "localhost/stardust-sandbox-base:ci-verify",
};

test("CI Worker units serialize raw paths, environment assignments, and Exec argv separately", () => {
  const { serviceUnit, socketUnit } = renderCiWorkerUnits(config);
  const service = serviceUnit.split("\n");
  const socket = socketUnit.split("\n");
  for (const unit of [service, socket]) {
    assert.ok(unit.includes("ConditionPathExists=/opt/stardust dist%%/$release/sandbox-worker.js"));
  }
  assert.ok(service.includes("WorkingDirectory=/opt/stardust dist%%/$release"));
  assert.ok(socket.includes("ListenStream=/tmp/stardust CI%%/worker.sock"));
  assert.ok(service.includes('Environment="STARDUST_SANDBOX_TOKEN_FILE=/tmp/stardust CI%%/ipc.token"'));
  assert.ok(service.includes(String.raw`Environment="STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT=/tmp/core \"test\"\\data"`));
  const exec = '"/opt/node bin/node" "--experimental-sqlite" "/opt/stardust dist%%/$$release/sandbox-worker.js"';
  assert.ok(service.includes('ExecStart=' + exec + ' "--idle-exit-ms" "5000"'));
  assert.ok(service.includes('ExecStop=' + exec + ' "--stop-active-containers"'));
});

test("CI Worker units retain the installer lifecycle contract with cross-account IPC", () => {
  const installer = readFileSync(new URL("../scripts/sandbox/install-linux-runtime.sh", import.meta.url), "utf8")
    .replaceAll("\r\n", "\n");
  const installedService = installer.split('cat > "$worker_unit_dir/$worker_service" <<EOF')[1].split("\nEOF")[0];
  const installedSocket = installer.split('cat > "$worker_unit_dir/$worker_socket" <<EOF')[1].split("\nEOF")[0];
  const { serviceUnit, socketUnit } = renderCiWorkerUnits(config);
  const sharedServiceFields = /^(?:Type|UMask|PrivateTmp|Delegate|KillMode|TimeoutStopSec|Restart|RestartSec|WantedBy)=.*$/gm;
  const sharedSocketFields = /^(?:RemoveOnStop|WantedBy)=.*$/gm;
  assert.deepEqual(serviceUnit.match(sharedServiceFields), installedService.match(sharedServiceFields));
  assert.deepEqual(socketUnit.match(sharedSocketFields), installedSocket.match(sharedSocketFields));
  assert.ok(serviceUnit.split("\n").includes("PartOf=" + workerSocketName));
  assert.match(serviceUnit, /^User=1001\nGroup=1001\nSupplementaryGroups=stardust-ci-ipc$/m);
  assert.match(serviceUnit, /^Requires=user@1001\.service$/m);
  assert.match(serviceUnit, /^PrivateTmp=yes$/m);
  assert.throws(() => renderCiWorkerUnits({ ...config, uid: 0 }));
  assert.ok(socketUnit.split("\n").includes("Service=" + workerServiceName));
  assert.match(socketUnit, /^DirectoryMode=2750\nSocketMode=0660\nSocketUser=1001\nSocketGroup=stardust-ci-ipc$/m);
});

test("CI Worker units reject invalid or ambiguous raw paths and injected directives", () => {
  assert.throws(() => renderCiWorkerUnits({ ...config, socketPath: "relative.sock" }), /absolute path/);
  assert.throws(() => renderCiWorkerUnits({ ...config, workingDirectory: "/opt/path " }), /trailing whitespace/);
  assert.throws(() => renderCiWorkerUnits({ ...config, socketPath: "/tmp/worker.sock\\" }), /backslashes/);
  assert.throws(() => renderCiWorkerUnits({ ...config, workerScriptPath: "/opt/dist\n[Service]" }), /control characters/);
  assert.throws(() => renderCiWorkerUnits({ ...config, imageTag: "image\nExecStart=/bin/false" }), /control characters/);
});
