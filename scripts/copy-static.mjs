import { cp, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const webRoot = join(root, "apps", "web");
await mkdir(join(webRoot, "dist"), { recursive: true });
for (const filename of ["index.html", "style.css", "favicon.svg"]) {
  await copyFile(join(webRoot, "src", filename), join(webRoot, "dist", filename));
}
await cp(join(webRoot, "src", "fonts"), join(webRoot, "dist", "fonts"), { recursive: true, force: true });

const serverDistRoot = join(root, "apps", "server", "dist");
const sandboxDistRoot = join(serverDistRoot, "sandbox");
const sandboxAssets = [
  ["scripts/sandbox/install-linux-runtime.sh", "scripts/install-linux-runtime.sh"],
  ["scripts/sandbox/build-base-image.sh", "scripts/build-base-image.sh"],
  ["scripts/sandbox/verify-linux-runtime.mjs", "scripts/verify-linux-runtime.mjs"],
  ["scripts/sandbox/verify-linux-worker-unit.mjs", "scripts/verify-linux-worker-unit.mjs"],
  ["containers/sandbox-base/Containerfile", "containers/sandbox-base/Containerfile"],
  ["containers/sandbox-base/stardust-sandbox-hold", "containers/sandbox-base/stardust-sandbox-hold"],
  ["docs/sandbox-runtime-s1.md", "docs/sandbox-runtime-s1.md"],
];
for (const [srcRel, dstRel] of sandboxAssets) {
  const dstPath = join(sandboxDistRoot, dstRel);
  await mkdir(dirname(dstPath), { recursive: true });
  const text = (await readFile(join(root, srcRel), "utf8")).replaceAll("\r\n", "\n");
  await writeFile(dstPath, text, "utf8");
}
const schedulerVerifyText = (
  await readFile(join(root, "scripts", "sandbox", "verify-linux-scheduler.mjs"), "utf8")
).replaceAll("\r\n", "\n");
await writeFile(join(serverDistRoot, "verify-linux-scheduler.mjs"), schedulerVerifyText, "utf8");

console.log("[Stardust] 前端静态文件已准备好");
