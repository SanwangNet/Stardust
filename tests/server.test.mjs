import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { createStardustServer, readRunningCommit } from "../apps/server/dist/app.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const server = createStardustServer({ version: "test-version" });
let origin;

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("/api/health 返回真实的 TypeScript Server 状态", async () => {
  const response = await fetch(`${origin}/api/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "ok");
  assert.equal(body.service, "Stardust");
  assert.equal(body.version, "test-version");
  assert.match(body.runningSha, /^(development|[a-f0-9]{40})$/);
  assert.ok(body.uptimeMs >= 0);
  assert.ok(Number.isFinite(Date.parse(body.checkedAt)));
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("不支持在健康检查接口上写入", async () => {
  const response = await fetch(`${origin}/api/health`, { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal((await response.json()).error, "METHOD_NOT_ALLOWED");
});

test("运行版本只接受已发布的完整 SHA 元数据", () => {
  const root = mkdtempSync(join(tmpdir(), "stardust-version-"));
  try {
    const marker = join(root, ".stardust-candidate.json"), sha = "a".repeat(40);
    assert.equal(readRunningCommit(root), "development");
    writeFileSync(marker, JSON.stringify({status:"staged", sha}));
    assert.equal(readRunningCommit(root), "development");
    writeFileSync(marker, JSON.stringify({status:"prepared", sha}));
    assert.equal(readRunningCommit(root), sha);
    writeFileSync(marker, JSON.stringify({status:"prepared", sha:"invalid"}));
    assert.equal(readRunningCommit(root), "development");
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test("WebUI 首页与静态脚本由同一进程提供", async () => {
  const html = await fetch(origin);
  assert.equal(html.status, 200);
  const page = await html.text();
  assert.match(page, /服务状态/);
  assert.doesNotMatch(page, /服务名称|setup-name/);
  const js = await fetch(`${origin}/main.js`);
  assert.equal(js.status, 200);
  const main = await js.text();
  assert.match(main, /api\/health/);
  const imports = [...main.matchAll(/\bimport\s+(?:[^;]*?\s+from\s+)?["']\.\/([^"']+\.js)["']/g)].map(match => match[1]);
  assert.ok(imports.includes("navigation-transition.js"));
  assert.ok(imports.includes("navigation-diagnostics.js"));
  for (const module of imports) {
    const response = await fetch(`${origin}/${module}`);
    assert.equal(response.status, 200, `主脚本依赖 ${module} 必须可访问`);
    assert.match(response.headers.get("content-type"), /javascript/);
  }
  assert.match(page, /data-page="\/model\/flow"/);
  for (const module of ["flow-board.js", "flow-project-board.js", "flow-project.js", "flow-project-geometry.js", "flow-project-migration.js", "flow-project-repair.js", "flow-project-simplify.js", "flow-default-project.js"]) {
    const response = await fetch(`${origin}/${module}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /javascript/);
  }
  const motion = await fetch(`${origin}/navigation-motion.js`);
  assert.equal(motion.status, 404);
  const css = await fetch(`${origin}/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
});

test("未知资源 404，且不提供任意文件访问", async () => {
  const response = await fetch(`${origin}/not-here`);
  assert.equal(response.status, 404);
  const envProbe = await fetch(`${origin}/.env`);
  assert.equal(envProbe.status, 404);
});

test("正式服务提供 Hubot Sans 字体及许可证", async () => {
  for (const [path, type] of [
    ["/fonts/hubot-sans.css", "text/css"],
    ["/fonts/files/hubot-sans-latin-standard-normal.woff2", "font/woff2"],
    ["/fonts/LICENSE-hubot-sans", "text/plain"],
  ]) {
    const response = await fetch(`${origin}${path}`);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get("content-type").startsWith(type), path);
    assert.ok((await response.arrayBuffer()).byteLength > 0, path);
  }
  assert.equal((await fetch(`${origin}/fonts/files/hubot-sans-other.woff2`)).status, 404);
});

