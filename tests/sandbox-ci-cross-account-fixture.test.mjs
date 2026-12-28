import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { copyCrossAccountPackage, removeCrossAccountFixture, verifyWithCleanup } from "../scripts/sandbox/ci-cross-account-fixture.mjs";

test("a staged Core module resolves relative JS and packaged dependencies without the original tree", async t => {
  const root = mkdtempSync(join(tmpdir(), "stardust-cross-account-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "unpacked");
  const target = join(root, "fixture", "package");
  const writeSource = (name, contents) => {
    const path = join(source, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  const entry = "apps/server/dist/sandbox-worker-client.js";
  writeSource("package.json", '{"type":"module"}');
  writeSource("version.json", '{"format":1}');
  writeSource(entry, 'export { ready } from "./runtime.js";');
  writeSource("apps/server/dist/runtime.js", 'export { ready } from "fixture-dependency";');
  writeSource("node_modules/fixture-dependency/package.json", '{"type":"module","exports":"./index.js"}');
  writeSource("node_modules/fixture-dependency/index.js", 'export const ready = true;');
  writeSource("node_modules/.bin/fixture-dependency", "npm command shim");
  writeSource("shared/ipc.token", "private");
  writeSource(".env", "private");

  copyCrossAccountPackage(source, target);
  rmSync(source, { recursive: true });
  assert.equal((await import(pathToFileURL(join(target, entry)).href)).ready, true);
  assert.ok(existsSync(join(target, "version.json")));
  for (const name of [".env", "shared", "node_modules/.bin"]) {
    assert.equal(existsSync(join(target, name)), false, name);
  }
});

test("privileged fixture removal rejects paths outside the generated CI directory", () => {
  for (const path of ["/run", "/tmp/stardust-oci-cross-account-12345678", "/run/stardust-oci-cross-account-12345678/.."]) {
    assert.throws(() => removeCrossAccountFixture(path), { code: "ERR_ASSERTION" });
  }
});

test("cleanup attempts every action and preserves the original acceptance error", () => {
  const acceptanceError = new Error("ERR_MODULE_NOT_FOUND");
  const cleanupError = Object.assign(new Error("Core data is private"), { code: "EACCES" });
  const actions = [];
  assert.throws(() => verifyWithCleanup(
    () => { throw acceptanceError; },
    [() => { throw cleanupError; }, () => actions.push("remaining fixture removed")],
    errors => actions.push(...errors),
  ), error => error === acceptanceError);
  assert.deepEqual(actions, ["remaining fixture removed", cleanupError]);
});

test("a cleanup failure still fails an otherwise successful acceptance", () => {
  const cleanupError = new Error("temporary directory is busy");
  assert.throws(() => verifyWithCleanup(
    () => {}, [() => { throw cleanupError; }],
    errors => assert.deepEqual(errors, [cleanupError]),
  ), error => error instanceof AggregateError && error.errors[0] === cleanupError);
});
