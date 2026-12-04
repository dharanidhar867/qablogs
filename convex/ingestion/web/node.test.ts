// @vitest-environment node
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test, vi } from "vitest";
import { decodeEntities, extractFragment, extractPage } from "../../lib/node/htmlExtract";
import { firecrawlMap, firecrawlScrape } from "./clients/firecrawl";
import { decodeBody } from "./discovery";
import { parseSitemap } from "./parsers";
import { markdownHeadings, markdownText } from "./router";

const PAGE = `<!doctype html><html lang="en-GB"><head>
<title>Drain Cleaning | Acme Plumbing</title>
<meta name="description" content="Fast drain cleaning in Austin.">
<link rel="canonical" href="/services/drain-cleaning">
<meta property="article:published_time" content="2025-02-01T09:00:00Z">
</head><body>
<header><nav><a href="/">Home</a><a href="/about">About</a><a href="/contact">Contact</a></nav></header>
<div class="cookie-banner">We use cookies. <button>Accept</button></div>
<main><article>
<h1>Drain cleaning</h1>
<p>Blocked drains are one of the most common problems we fix. Our licensed plumbers clear kitchen sinks,
bathroom drains and main sewer lines using hydro-jetting and camera inspection, so you know exactly what was wrong.</p>
<h2>What it costs</h2>
<table><thead><tr><th>Job</th><th>Price</th></tr></thead><tbody><tr><td>Sink drain</td><td>$129</td></tr><tr><td>Main line</td><td>$349</td></tr></tbody></table>
<p>We serve all of Austin and Round Rock, seven days a week. See our <a href="/pricing">full price list</a> or
<a href="https://other.example/x">a partner</a>. Every job comes with a 90-day guarantee and upfront pricing.</p>
<h3>Why choose us</h3><p>Family owned since 2008, with more than four thousand five-star reviews from local homeowners.</p>
<img src="/img/van.jpg" alt="Our van">
</article></main>
<footer><p>© Acme Plumbing · <a href="/privacy">Privacy</a></p></footer>
</body></html>`;

describe("page extraction", () => {
  test("main content, metadata, absolute links, tables kept, nav and footer dropped", () => {
    const e = extractPage(PAGE, "https://acme.example/services/drain-cleaning");
    expect(e.title).toBe("Drain Cleaning | Acme Plumbing");
    expect(e.metaDescription).toBe("Fast drain cleaning in Austin.");
    expect(e.canonicalUrl).toBe("https://acme.example/services/drain-cleaning");
    expect(e.h1).toBe("Drain cleaning");
    expect(e.headings).toEqual(["## What it costs", "### Why choose us"]);
    expect(e.language).toBe("en");
    expect(e.publishedAt).toBe(Date.parse("2025-02-01T09:00:00Z"));
    expect(e.readabilityOk).toBe(true);
    expect(e.markdown).toContain("| Sink drain | $129 |");
    expect(e.markdown).toContain("[full price list](https://acme.example/pricing)");
    expect(e.markdown).toContain("https://acme.example/img/van.jpg");
    expect(e.markdown).not.toMatch(/We use cookies|© Acme/);
    expect(e.links).toEqual(expect.arrayContaining(["https://acme.example/about", "https://other.example/x"]));
    expect(e.textChars).toBeGreaterThan(300);
    expect(e.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the hash ignores whitespace and markup changes, not text changes", () => {
    const a = extractPage(PAGE, "https://acme.example/x").contentHash;
    const b = extractPage(PAGE.replace("<h1>Drain cleaning</h1>", "<h1>\n  Drain   cleaning </h1>"), "https://acme.example/x").contentHash;
    const c = extractPage(PAGE.replace("$129", "$139"), "https://acme.example/x").contentHash;
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  test("an empty SPA shell has no main content", () => {
    const e = extractPage(`<html><body><div id="root"></div><script src="/app.js"></script></body></html>`, "https://spa.example/");
    expect(e.readabilityOk).toBe(false);
    expect(e.textChars).toBe(0);
  });

  test("WordPress fragments and entities", () => {
    const f = extractFragment(`<p>Hello <a href="/x">there</a></p><h2>Part</h2><p>${"words ".repeat(60)}</p>`, "https://wp.example/post/");
    expect(f.markdown).toContain("[there](https://wp.example/x)");
    expect(f.headings).toEqual(["## Part"]);
    expect(decodeEntities("Tips &amp; tricks &#8211; part 2")).toBe("Tips & tricks – part 2");
  });

  test("markdown helpers", () => {
    expect(markdownHeadings("# T\n## A\ntext\n### B\n#### C")).toEqual(["## A", "### B"]);
    expect(markdownText("## Hi [link](https://x) ![img](a.png) **bold**")).toBe("Hi link bold");
  });
});

describe("gzip sitemaps", () => {
  test("gzipped and plain bodies decode the same", () => {
    const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://x.com/a</loc></url></urlset>`;
    expect(parseSitemap(decodeBody(gzipSync(Buffer.from(xml))))?.entries).toEqual([{ loc: "https://x.com/a", lastmod: undefined }]);
    expect(decodeBody(Buffer.from(xml))).toBe(xml);
  });
});

describe("Firecrawl client (recorded shapes)", () => {
  afterEach(() => {
    delete process.env.FIRECRAWL_API_KEY;
  });
  const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }));

  test("scrape maps v2 fields and sends the request we expect", async () => {
    process.env.FIRECRAWL_API_KEY = "fc-test";
    const fetchImpl = respond(200, {
      success: true,
      data: {
        markdown: "# Hello\n\nWorld",
        links: ["https://x.com/a", { bad: true }],
        metadata: { title: ["Hello", "dup"], description: "Desc", language: "en", sourceURL: "https://x.com", url: "https://www.x.com/", statusCode: 200 },
      },
    });
    const r = await firecrawlScrape("https://x.com", { fetchImpl, enhancedProxy: true });
    expect(r).toMatchObject({ markdown: "# Hello\n\nWorld", links: ["https://x.com/a"], title: "Hello", description: "Desc", finalUrl: "https://www.x.com/", statusCode: 200 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer fc-test");
    expect(JSON.parse(init.body as string)).toMatchObject({ url: "https://x.com", onlyMainContent: true, proxy: "enhanced", maxAge: 0, formats: [{ type: "markdown" }, { type: "links" }] });
  });

  test("errors: 429 retryable with Retry-After, 402 and 401 are not", async () => {
    process.env.FIRECRAWL_API_KEY = "fc-test";
    await expect(firecrawlScrape("https://x.com", { fetchImpl: respond(429, { error: "Rate limit exceeded" }, { "retry-after": "7" }) })).rejects.toMatchObject({
      data: { code: "VENDOR_RATE_LIMIT", retryable: true, retryAfterMs: 7_000 },
    });
    await expect(firecrawlScrape("https://x.com", { fetchImpl: respond(402, { success: false, error: "Payment Required" }) })).rejects.toMatchObject({
      data: { code: "INSUFFICIENT_CREDITS", retryable: false },
    });
    await expect(firecrawlScrape("https://x.com", { fetchImpl: respond(401, { success: false, error: "Unauthorized" }) })).rejects.toMatchObject({
      data: { code: "VENDOR_AUTH" },
    });
    await expect(firecrawlScrape("https://x.com", { fetchImpl: respond(502, { success: false, error: "Bad gateway" }) })).rejects.toMatchObject({
      data: { code: "VENDOR_ERROR", retryable: true },
    });
  });

  test("missing key fails clearly", async () => {
    await expect(firecrawlScrape("https://x.com", { fetchImpl: respond(200, {}) })).rejects.toMatchObject({ data: { code: "CONFIG_MISSING" } });
  });

  test("map returns link objects (and tolerates strings)", async () => {
    process.env.FIRECRAWL_API_KEY = "fc-test";
    const links = await firecrawlMap("https://x.com", { fetchImpl: respond(200, { success: true, links: [{ url: "https://x.com/a", title: "A" }, "https://x.com/b", { title: "no url" }] }) });
    expect(links).toEqual([{ url: "https://x.com/a", title: "A" }, { url: "https://x.com/b" }]);
  });
});
