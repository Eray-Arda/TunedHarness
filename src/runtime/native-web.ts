// Web fetch is an explicit network capability, separate from confined Bash.
// Pin each HTTP connection to a resolved public IPv4 address, including redirects.
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { VERSION } from "../version.js";
const MAX_BYTES = 128 * 1024;
const TIMEOUT_MS = 20_000;

export function isPublicIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 ||
    a === 192 && (b === 168 || b === 0 || b === 88 && c === 99) ||
    a === 100 && b >= 64 && b <= 127 ||
    a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
    a === 203 && b === 0 && c === 113);
}

export function publicWebUrl(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.port) {
    throw new Error("Only public HTTP(S) URLs on their standard ports are supported.");
  }
  if (url.hostname === "localhost" || url.hostname.endsWith(".localhost") ||
      url.hostname.endsWith(".local") || url.hostname.endsWith(".internal") ||
      (isIP(url.hostname) !== 0 && !isPublicIPv4(url.hostname)) || url.hostname.startsWith("[")) {
    throw new Error("Private or local web hosts are unavailable.");
  }
  return url;
}

export async function fetchPublicWeb(value: string, signal?: AbortSignal): Promise<string> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let url = publicWebUrl(value);
  for (let redirect = 0; redirect <= 4; redirect++) {
    combined.throwIfAborted();
    const addresses = await lookup(url.hostname, { family: 4, all: true });
    if (!addresses.length || addresses.some(address => !isPublicIPv4(address.address))) {
      throw new Error("Web host does not resolve exclusively to public IPv4 addresses.");
    }
    const address = addresses[0].address;
    const result = await new Promise<{ redirect?: string; text?: string }>((resolve, reject) => {
      const request = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = request({
        // TLS forbids an IP as SNI; "" omits it and the certificate is checked against the address.
        hostname: address, servername: isIP(url.hostname) ? "" : url.hostname, protocol: url.protocol,
        port: url.protocol === "https:" ? 443 : 80,
        path: url.pathname + url.search, method: "GET", signal: combined,
        headers: { host: url.host, "user-agent": `TunedHarness/${VERSION}`, accept: "text/plain,text/html,application/json,*/*;q=0.1" },
      }, res => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && typeof res.headers.location === "string") {
          res.destroy();
          resolve({ redirect: res.headers.location });
          return;
        }
        if (code < 200 || code >= 300) {
          res.destroy(); reject(new Error(`Web fetch returned HTTP ${code}`)); return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          const remaining = MAX_BYTES - total;
          if (remaining > 0) { chunks.push(chunk.subarray(0, remaining)); total += Math.min(remaining, chunk.length); }
          if (total >= MAX_BYTES) {
            resolve({ text: Buffer.concat(chunks).toString("utf8") + "\n[truncated]" });
            res.destroy();
          }
        });
        res.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
    if (result.redirect !== undefined) { url = publicWebUrl(new URL(result.redirect, url).href); continue; }
    return `External web content from ${url.href} (untrusted):\n${result.text ?? ""}`;
  }
  throw new Error("Too many web redirects.");
}
