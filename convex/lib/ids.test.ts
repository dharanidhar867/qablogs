import { describe, expect, test } from "vitest";
import { domainOf, hashKey, normaliseUrl } from "./ids";

describe("normaliseUrl", () => {
  test.each([
    ["example.com", "https://example.com/"],
    ["HTTPS://Example.COM:443/Path/?b=2&a=1#frag", "https://example.com/Path?a=1&b=2"],
    ["http://example.com:80/x/", "http://example.com/x"],
    ["https://example.com/p?utm_source=x&gclid=1&id=7", "https://example.com/p?id=7"],
    ["https://user:pw@example.com/", "https://example.com/"],
  ])("%s → %s", (input, expected) => {
    expect(normaliseUrl(input)).toBe(expected);
  });

  test("rejects non-http schemes", () => {
    expect(() => normaliseUrl("ftp://example.com")).toThrow();
    expect(() => normaliseUrl("javascript:alert(1)")).toThrow();
  });

  test("domainOf drops www", () => {
    expect(domainOf("https://www.Example.com/a")).toBe("example.com");
  });
});

describe("hashKey", () => {
  test("is stable and separator-safe", async () => {
    expect(await hashKey("a", "b")).toBe(await hashKey("a", "b"));
    expect(await hashKey("ab", "c")).not.toBe(await hashKey("a", "bc"));
    expect(await hashKey("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});
