// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { isBlockedAddress, safeFetch, validateTarget } from "./safeFetch";

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return (e as { data?: { code?: string } }).data?.code ?? String(e);
  }
};

describe("isBlockedAddress", () => {
  test.each([
    "127.0.0.1", "10.1.2.3", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fd00::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::10.0.0.1", "not-an-ip",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  test.each(["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );
});

describe("validateTarget", () => {
  test.each([
    "file:///etc/passwd",
    "ftp://example.com/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://localhost/",
    "http://metadata.google.internal/",
    "http://example.com:8080/",
    "http://user:pass@example.com/",
  ])("rejects %s", (url) => expect(() => validateTarget(url)).toThrow());

  test("accepts public http(s) URLs", () => {
    expect(validateTarget("https://example.com/a?b=1").hostname).toBe("example.com");
    expect(validateTarget("http://example.com:80/").hostname).toBe("example.com");
  });
});

describe("safeFetch against a local server", () => {
  let server: http.Server;
  let port: number;
  // Test DNS: "public.test" → loopback (treated as public in tests), "evil.test" → private address.
  const overrides = () => ({
    allowedPorts: [port],
    isBlockedAddress: (ip: string) => ip.startsWith("10."),
    lookup: async (host: string) =>
      host === "evil.test" ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "127.0.0.1", family: 4 }],
  });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/hello") return res.end("hello world");
      if (req.url === "/redirect-evil") {
        res.writeHead(302, { location: `http://evil.test:${port}/` });
        return res.end();
      }
      if (req.url === "/redirect-ok") {
        res.writeHead(301, { location: "/hello" });
        return res.end();
      }
      if (req.url === "/loop") {
        res.writeHead(302, { location: "/loop" });
        return res.end();
      }
      if (req.url === "/big") return res.end("x".repeat(2000));
      if (req.url === "/gzip") {
        res.writeHead(200, { "content-encoding": "gzip" });
        return res.end(zlib.gzipSync("compressed body"));
      }
      if (req.url === "/slow") return setTimeout(() => res.end("late"), 2000);
      if (req.url === "/ua") return res.end(String(req.headers["user-agent"]));
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  test("fetches a page and sends the bot user-agent", async () => {
    const res = await safeFetch(`http://public.test:${port}/hello`, { testOverrides: overrides() });
    expect(res.status).toBe(200);
    expect(res.text()).toBe("hello world");
    const ua = await safeFetch(`http://public.test:${port}/ua`, { testOverrides: overrides() });
    expect(ua.text()).toMatch(/Bot/);
  });

  test("follows safe redirects and records them", async () => {
    const res = await safeFetch(`http://public.test:${port}/redirect-ok`, { testOverrides: overrides() });
    expect(res.text()).toBe("hello world");
    expect(res.redirects).toEqual([`http://public.test:${port}/hello`]);
  });

  test("blocks a redirect to a private address", async () => {
    expect(await codeOf(safeFetch(`http://public.test:${port}/redirect-evil`, { testOverrides: overrides() }))).toBe(
      "SSRF_BLOCKED",
    );
  });

  test("blocks hosts that resolve to private addresses", async () => {
    expect(await codeOf(safeFetch(`http://evil.test:${port}/`, { testOverrides: overrides() }))).toBe("SSRF_BLOCKED");
  });

  test("blocks loopback with default rules", async () => {
    expect(await codeOf(safeFetch(`http://127.0.0.1:${port}/hello`))).toBe("SSRF_BLOCKED");
  });

  test("enforces redirect limit, size cap and timeout; decodes gzip", async () => {
    const o = overrides();
    expect(await codeOf(safeFetch(`http://public.test:${port}/loop`, { testOverrides: o }))).toBe("FETCH_FAILED");
    expect(await codeOf(safeFetch(`http://public.test:${port}/big`, { maxBytes: 1000, testOverrides: o }))).toBe(
      "FETCH_TOO_LARGE",
    );
    expect(await codeOf(safeFetch(`http://public.test:${port}/slow`, { timeoutMs: 200, testOverrides: o }))).toBe(
      "FETCH_FAILED",
    );
    const gz = await safeFetch(`http://public.test:${port}/gzip`, { testOverrides: o });
    expect(gz.text()).toBe("compressed body");
  });
});
