import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { BlockList } from "node:net";
import { checkServerIdentity } from "node:tls";

const hosts = new Set(["q.qlogo.cn", "q1.qlogo.cn", "q2.qlogo.cn", "q3.qlogo.cn", "q4.qlogo.cn", "thirdqq.qlogo.cn", "qqbot.qlogo.cn", "user.qlogo.cn"]);
const reserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) reserved.addSubnet(network, prefix);

import { AVATAR_MAX_BYTES, avatarMime } from "../people-portraits.js";
export type AvatarJob = { id: string; url: string; generation: number; attemptedAt: number; etag: string | null; modified: string | null };
type Headers = { etag: string | null; modified: string | null };
export type AvatarResult = ({ state: "unchanged" } | { state: "downloaded"; body: Buffer; mime: string }) & Headers;

export function qqAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value.startsWith("//") ? "https:" + value : value);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash && hosts.has(url.hostname)) return url.href;
  } catch { /* An invalid observation does not affect message handling. */ }
}

export async function downloadQQAvatar(job: AvatarJob, stop: AbortSignal): Promise<AvatarResult> {
  const address = qqAvatarUrl(job.url);
  if (!address) throw new Error("AVATAR_SOURCE");
  const url = new URL(address), signal = AbortSignal.any([stop, AbortSignal.timeout(6000)]);
  const resolver = new Resolver({ timeout: 1500, tries: 2 });
  const cancelLookup = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancelLookup, { once: true });
  let ip: string | undefined;
  try { ip = (await resolver.resolve4(url.hostname)).find(value => !reserved.check(value)); }
  finally { signal.removeEventListener("abort", cancelLookup); }
  signal.throwIfAborted();
  if (!ip) throw new Error("AVATAR_SOURCE");

  return new Promise((resolve, reject) => {
    // Dial the validated DNS result while preserving HTTPS certificate and Host checks.
    const req = request({
      hostname: ip, servername: url.hostname, agent: false, signal, path: url.pathname + url.search,
      checkServerIdentity: (_, certificate) => checkServerIdentity(url.hostname, certificate),
      headers: { Host: url.hostname, Accept: "image/png,image/jpeg,image/webp",
        ...(job.etag ? { "If-None-Match": job.etag } : {}),
        ...(job.modified ? { "If-Modified-Since": job.modified } : {}) },
    }, res => {
      const header = (name: string) => {
        const value = res.headers[name];
        return typeof value === "string" && value.length <= 512 && /^[\x20-\x7e]+$/.test(value) ? value : null;
      };
      res.on("error", reject);
      if (res.statusCode === 304 && (job.etag || job.modified)) {
        res.destroy();
        resolve({ state: "unchanged", etag: header("etag") ?? job.etag, modified: header("last-modified") ?? job.modified });
        return;
      }
      const contentType = header("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (res.statusCode !== 200 || !["image/png", "image/jpeg", "image/webp"].includes(contentType ?? "")
          || Number(header("content-length")) > AVATAR_MAX_BYTES) {
        res.destroy();
        reject(new Error("AVATAR_RESPONSE"));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > AVATAR_MAX_BYTES) { res.destroy(new Error("AVATAR_LIMIT")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks, size), mime = avatarMime(body);
        if (!mime || mime !== contentType) { reject(new Error("AVATAR_TYPE")); return; }
        resolve({ state: "downloaded", body, mime, etag: header("etag"), modified: header("last-modified") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

