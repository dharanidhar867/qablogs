"use node";

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { appError } from "../errors";

/**
 * The only way pipeline code fetches arbitrary URLs (CONVENTIONS §3, architecture §4.6).
 *
 * - http/https on ports 80/443 only; no credentials in URLs
 * - DNS is resolved by us and every resolved address is checked against private, loopback,
 *   link-local, metadata, CGNAT, multicast and reserved ranges. The socket connects to the
 *   checked address (custom `lookup`), so DNS rebinding between check and connect is not possible.
 * - Redirects are followed manually (max 5) and every hop is re-validated.
 * - Hard timeout and a streaming size cap on the decompressed body.
 *
 * Node runtime only: import from "use node" action files.
 */

export type SafeFetchOptions = {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Test hooks only. Never pass these from production code. */
  testOverrides?: {
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    isBlockedAddress?: (address: string) => boolean;
    allowedPorts?: number[];
  };
};

export type SafeFetchResult = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  finalUrl: string;
  redirects: string[];
  text: () => string;
};

const DEFAULTS = { timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, maxRedirects: 5 };
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blockList.addSubnet(addr, prefix, "ipv4");
}
for (const [addr, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
  ["2001:db8::", 32], // documentation
  ["100::", 64], // discard
] as const) {
  blockList.addSubnet(addr, prefix, "ipv6");
}

/** Extract an embedded IPv4 address from IPv4-mapped (::ffff:a.b.c.d) or NAT64 (64:ff9b::/96) IPv6. */
function embeddedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const mapped = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** True if connecting to this IP literal must be refused. Unparseable input is blocked. */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, "ipv4");
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return blockList.check(v4, "ipv4");
    return blockList.check(address, "ipv6");
  }
  return true;
}

/** Validate a URL before any network activity. Throws SSRF_BLOCKED / FETCH_FAILED. */
export function validateTarget(rawUrl: string, allowedPorts: number[] = [80, 443]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw appError("FETCH_FAILED", `Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw appError("SSRF_BLOCKED", `Scheme not allowed: ${url.protocol}`);
  }
  if (url.username || url.password) throw appError("SSRF_BLOCKED", "Credentials in URLs are not allowed");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!allowedPorts.includes(port)) throw appError("SSRF_BLOCKED", `Port not allowed: ${port}`);

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw appError("FETCH_FAILED", "URL has no host");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw appError("SSRF_BLOCKED", `Host not allowed: ${host}`);
  }
  if (net.isIP(host) && isBlockedAddress(host)) throw appError("SSRF_BLOCKED", `Address not allowed: ${host}`);
  return url;
}

async function defaultLookup(hostname: string) {
  return await dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function headerRecord(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function decodeStream(res: http.IncomingMessage): Readable {
  const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
  if (encoding === "gzip" || encoding === "x-gzip") return res.pipe(zlib.createGunzip());
  if (encoding === "br") return res.pipe(zlib.createBrotliDecompress());
  if (encoding === "deflate") return res.pipe(zlib.createInflate());
  return res;
}

/** The User-Agent every outbound fetch sends (env BOT_USER_AGENT). */
export function botUserAgent() {
  return process.env.BOT_USER_AGENT || "BlogEngineBot/0.1";
}

async function requestOnce(
  url: URL,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  deadline: number,
  maxBytes: number,
  overrides: SafeFetchOptions["testOverrides"],
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const lookupFn = overrides?.lookup ?? defaultLookup;
  const blocked = overrides?.isBlockedAddress ?? isBlockedAddress;
  const host = url.hostname.replace(/^\[|\]$/g, "");

  // Resolve and check every address before connecting; then pin the connection to a checked one.
  let addresses: Array<{ address: string; family: number }>;
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      addresses = await lookupFn(host);
    } catch {
      throw appError("FETCH_FAILED", `DNS lookup failed for ${host}`);
    }
  }
  if (addresses.length === 0) throw appError("FETCH_FAILED", `No addresses for ${host}`);
  const bad = addresses.find((a) => blocked(a.address));
  if (bad) throw appError("SSRF_BLOCKED", `${host} resolves to a disallowed address (${bad.address})`);
  // Prefer IPv4: many small-business hosts publish AAAA records that are not reachable.
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];

  const remaining = deadline - Date.now();
  if (remaining <= 0) throw appError("FETCH_FAILED", "Request timed out", true);

  const transport = url.protocol === "https:" ? https : http;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      reject(e);
    };

    const req = transport.request(
      url,
      {
        method,
        headers: { "user-agent": botUserAgent(), "accept-encoding": "gzip, deflate, br", ...headers },
        // Connect only to the address we validated.
        lookup: (_hostname, options, callback) => {
          const cb = callback as (err: Error | null, address: unknown, family?: number) => void;
          if ((options as { all?: boolean }).all) cb(null, [pinned]);
          else cb(null, pinned.address, pinned.family);
        },
        servername: net.isIP(host) ? undefined : host,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const resHeaders = headerRecord(res.headers);
        if (method === "HEAD" || REDIRECT_STATUSES.has(status)) {
          res.resume();
          settled = true;
          clearTimeout(timer);
          resolve({ status, headers: resHeaders, body: Buffer.alloc(0) });
          return;
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          fail(appError("FETCH_TOO_LARGE", `Response larger than ${maxBytes} bytes`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const stream = decodeStream(res);
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            stream.destroy();
            fail(appError("FETCH_TOO_LARGE", `Response larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ status, headers: resHeaders, body: Buffer.concat(chunks) });
        });
        stream.on("error", (e) => fail(appError("FETCH_FAILED", `Failed reading response: ${e.message}`, true)));
      },
    );

    const timer = setTimeout(() => fail(appError("FETCH_FAILED", "Request timed out", true)), remaining);
    req.on("error", (e: NodeJS.ErrnoException) => {
      const retryable = ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "EAI_AGAIN"].includes(e.code ?? "");
      fail(appError("FETCH_FAILED", `Request failed: ${e.code ?? e.message}`, retryable));
    });
    req.end();
  });
}

export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  const maxRedirects = options.maxRedirects ?? DEFAULTS.maxRedirects;
  const allowedPorts = options.testOverrides?.allowedPorts ?? [80, 443];
  const deadline = Date.now() + timeoutMs;

  const redirects: string[] = [];
  let url = validateTarget(rawUrl, allowedPorts);
  let currentMethod = method;

  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, currentMethod, options.headers ?? {}, deadline, maxBytes, options.testOverrides);
    if (REDIRECT_STATUSES.has(res.status) && res.headers.location) {
      if (hop >= maxRedirects) throw appError("FETCH_FAILED", `Too many redirects (>${maxRedirects})`);
      const next = new URL(res.headers.location, url).toString();
      redirects.push(next);
      url = validateTarget(next, allowedPorts);
      if (res.status === 303) currentMethod = "GET";
      continue;
    }
    const body = res.body;
    return {
      status: res.status,
      headers: res.headers,
      body,
      finalUrl: url.toString(),
      redirects,
      text: () => body.toString("utf8"),
    };
  }
}
