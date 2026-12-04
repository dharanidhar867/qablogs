import { describe, expect, test } from "vitest";
import { assessQuality, classifyByRules, planSelection, shouldEscalate, type SelectionInput } from "./classify";
import { detectPlatform, findFeedLinks, looksLikeEmptySpa, parseFeed, parseRobots, parseSitemap } from "./parsers";
import { botToken, sitePageUrl } from "./urls";

describe("robots.txt", () => {
  const txt = `User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n\nUser-agent: BlogEngineBot\nDisallow: /no-bots/\n\nSitemap: https://example.com/sitemap_index.xml\n`;
  test("rules for our bot, crawl delay, sitemaps", () => {
    const r = parseRobots("https://example.com/robots.txt", txt, "BlogEngineBot");
    expect(r.isAllowed("https://example.com/no-bots/x")).toBe(false);
    // A specific group replaces "*" for our bot.
    expect(r.isAllowed("https://example.com/private/x")).toBe(true);
    expect(r.sitemaps).toEqual(["https://example.com/sitemap_index.xml"]);
    expect(r.blocksSite).toBe(false);
    const other = parseRobots("https://example.com/robots.txt", txt, "OtherBot");
    expect(other.isAllowed("https://example.com/private/x")).toBe(false);
    expect(other.crawlDelaySec).toBe(5);
  });
  test("Disallow: / blocks the site; missing robots allows everything", () => {
    expect(parseRobots("https://x.com/robots.txt", "User-agent: *\nDisallow: /\n", "BlogEngineBot").blocksSite).toBe(true);
    const none = parseRobots("https://x.com/robots.txt", null, "BlogEngineBot");
    expect(none.isAllowed("https://x.com/anything")).toBe(true);
    expect(none.blocksSite).toBe(false);
  });
  test("bot token from the user agent", () => {
    expect(botToken("BlogEngineBot/1.0 (+https://example.com/bot)")).toBe("BlogEngineBot");
  });
});

describe("sitemaps and feeds", () => {
  test("sitemap index and urlset", () => {
    const index = `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://example.com/post-sitemap.xml</loc><lastmod>2026-11-02T10:00:00+00:00</lastmod></sitemap>
      <sitemap><loc>https://example.com/page-sitemap.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemap(index)).toEqual({
      kind: "index",
      entries: [
        { loc: "https://example.com/post-sitemap.xml", lastmod: Date.parse("2026-11-02T10:00:00+00:00") },
        { loc: "https://example.com/page-sitemap.xml", lastmod: undefined },
      ],
    });
    const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
      <url><loc>https://example.com/</loc></url>
      <url><loc>https://example.com/services/&amp;x</loc><lastmod>2026-01-01</lastmod><image:image><image:loc>https://example.com/a.jpg</image:loc></image:image></url></urlset>`;
    const parsed = parseSitemap(urlset)!;
    expect(parsed.kind).toBe("urlset");
    expect(parsed.entries.map((e) => e.loc)).toEqual(["https://example.com/", "https://example.com/services/&x"]);
    expect(parseSitemap("<html><body>Not found</body></html>")).toBeNull();
    expect(parseSitemap(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>`)).toEqual({ kind: "urlset", entries: [] });
  });

  test("RSS and Atom", () => {
    const rss = `<rss version="2.0"><channel><title>Blog</title>
      <item><title>Hello &amp; welcome</title><link>https://example.com/blog/hello</link><pubDate>Tue, 03 Nov 2026 10:00:00 GMT</pubDate></item>
      <item><title>Two</title><link>https://example.com/blog/two</link></item></channel></rss>`;
    expect(parseFeed(rss)).toEqual([
      { url: "https://example.com/blog/hello", title: "Hello & welcome", publishedAt: Date.parse("Tue, 03 Nov 2026 10:00:00 GMT") },
      { url: "https://example.com/blog/two", title: "Two", publishedAt: undefined },
    ]);
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>A</title><link rel="alternate" href="https://example.com/a"/><published>2026-10-01T00:00:00Z</published></entry></feed>`;
    expect(parseFeed(atom)).toEqual([{ url: "https://example.com/a", title: "A", publishedAt: Date.parse("2026-10-01T00:00:00Z") }]);
    expect(parseFeed("not xml at all <")).toBeNull();
  });

  test("feed links in the HTML head", () => {
    const html = `<head><link rel="alternate" type="application/rss+xml" title="Feed" href="/feed/"><link rel="stylesheet" href="/a.css"></head>`;
    expect(findFeedLinks(html, "https://example.com")).toEqual(["https://example.com/feed/"]);
  });
});

describe("platform detection", () => {
  test("signals table", () => {
    expect(detectPlatform(`<meta name="generator" content="WordPress 6.8">`, {}, false)).toBe("wordpress");
    expect(detectPlatform(`<link href="/wp-content/themes/x/style.css">`, {}, false)).toBe("wordpress");
    expect(detectPlatform("", {}, true)).toBe("wordpress");
    expect(detectPlatform(`<script src="https://cdn.shopify.com/s/x.js"></script>`, {}, false)).toBe("shopify");
    expect(detectPlatform(`<html data-wf-site="abc">`, {}, false)).toBe("webflow");
    expect(detectPlatform(`<script id="__NEXT_DATA__">{}</script><p>${"text ".repeat(100)}</p>`, {}, false)).toBe("nextjs");
    expect(detectPlatform(`<img src="https://static.wixstatic.com/x.png">`, {}, false)).toBe("wix");
    expect(detectPlatform(`<body><div id="root"></div><script src="/app.js"></script></body>`, {}, false)).toBe("spa");
    expect(detectPlatform(`<body><h1>Plumbing</h1><p>${"We fix pipes. ".repeat(30)}</p></body>`, {}, false)).toBe("unknown");
  });
  test("empty SPA shell vs a server-rendered app", () => {
    expect(looksLikeEmptySpa(`<body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body>`)).toBe(true);
    expect(looksLikeEmptySpa(`<body><div id="root"><h1>Hi</h1><p>${"real content ".repeat(40)}</p></div></body>`)).toBe(false);
  });
});

describe("URL rules", () => {
  test.each([
    ["https://example.com/", "home"],
    ["https://example.com/en/", "home"],
    ["https://example.com/about-us", "about"],
    ["https://example.com/fr-ca/about/", "about"],
    ["https://example.com/services/drain-cleaning", "service"],
    ["https://example.com/services", "service"],
    ["https://example.com/products/blue-shirt", "product"],
    ["https://example.com/collections/shirts", "category"],
    ["https://example.com/product-category/shoes/", "category"],
    ["https://example.com/locations/austin", "location"],
    ["https://example.com/service-areas/north", "location"],
    ["https://example.com/blog/how-to-fix-a-tap", "blog_post"],
    ["https://example.com/blog", "blog_index"],
    ["https://example.com/2025/03/my-post/", "blog_post"],
    ["https://example.com/blogs/news/launch", "blog_post"],
    ["https://example.com/case-studies/acme", "case_study"],
    ["https://example.com/testimonials", "testimonial"],
    ["https://example.com/pricing", "pricing"],
    ["https://example.com/faq", "faq"],
    ["https://example.com/contact-us", "contact"],
    ["https://example.com/our-team", "team"],
    ["https://example.com/privacy-policy", "legal"],
    ["https://example.com/tag/plumbing", "tag_archive"],
    ["https://example.com/category/news", "tag_archive"],
    ["https://example.com/author/jane", "tag_archive"],
    ["https://example.com/blog/page/3", "pagination"],
    ["https://example.com/shop?page=2", "pagination"],
    ["https://example.com/cart", "utility"],
    ["https://example.com/my-account/orders", "utility"],
    ["https://example.com/?s=pipes", "utility"],
    ["https://example.com/emergency-plumber-austin", null],
  ])("%s → %s", (url, type) => {
    expect(classifyByRules(url)).toBe(type);
  });
});

describe("site URLs", () => {
  test("same site, normalised, no files or other hosts", () => {
    expect(sitePageUrl("example.com", "/about/?utm_source=x#team", "https://www.example.com/")).toBe("https://www.example.com/about");
    expect(sitePageUrl("example.com", "https://other.com/x")).toBeNull();
    expect(sitePageUrl("example.com", "https://example.com/brochure.pdf")).toBeNull();
    expect(sitePageUrl("example.com", "mailto:a@example.com")).toBeNull();
    expect(sitePageUrl("example.com", "https://shop.example.com/x")).toBeNull();
  });
});

describe("selection budget", () => {
  const item = (id: string, pageType: string, extra: Partial<SelectionInput> = {}): SelectionInput => ({
    id,
    url: `https://x.com/${id}`,
    pageType,
    alreadyFetched: false,
    robotsAllowed: true,
    depth: 1,
    ...extra,
  });

  test("priority order, exclusions, robots, blog inventory", () => {
    const items = [
      item("post-old", "blog_post", { publishedAt: 1 }),
      item("post-new", "blog_post", { publishedAt: 3 }),
      item("post-mid", "blog_post", { publishedAt: 2 }),
      item("svc", "service"),
      item("home", "home", { depth: 0 }),
      item("tag", "tag_archive"),
      item("secret", "about", { robotsAllowed: false }),
      item("cs", "case_study"),
      item("misc", "other"),
      item("prod", "product"),
    ];
    const d = Object.fromEntries(planSelection(items, 5, 2).map((x) => [x.id, x]));
    expect(d.home.selected && d.svc.selected && d.cs.selected).toBe(true);
    expect(d["post-new"].selected && d["post-mid"].selected).toBe(true);
    expect(d["post-old"]).toMatchObject({ selected: false, reason: "inventory_only" });
    expect(d.tag).toMatchObject({ selected: false, reason: "excluded_type" });
    expect(d.secret).toMatchObject({ selected: false, reason: "robots" });
    expect(d.prod).toMatchObject({ selected: false, reason: "budget" });
    expect(d.misc).toMatchObject({ selected: false, reason: "budget" });
  });

  test("already-fetched pages keep their place; products are sampled evenly", () => {
    const products = Array.from({ length: 10 }, (_, i) => item(`p${i}`, "product"));
    const d = planSelection([item("done", "other", { alreadyFetched: true }), ...products], 3, 50);
    expect(d.find((x) => x.id === "done")!.selected).toBe(true);
    expect(d.filter((x) => x.selected && x.id.startsWith("p")).map((x) => x.id)).toEqual(["p0", "p5"]);
  });
});

describe("quality test", () => {
  const base = { status: 200, headers: {}, htmlLength: 20_000, title: "Plumbing", textChars: 3_000, readabilityOk: true, emptySpa: false, pageType: "service" };
  test("good page passes", () => {
    expect(assessQuality(base).reasons).toEqual([]);
  });
  test("each escalation reason", () => {
    expect(assessQuality({ ...base, status: 503, headers: { "cf-ray": "x" }, title: "Just a moment..." }).reasons).toContain("bot_challenge");
    expect(assessQuality({ ...base, textChars: 120 }).reasons).toContain("thin_text");
    expect(assessQuality({ ...base, textChars: 120, pageType: "contact" }).reasons).not.toContain("thin_text");
    expect(assessQuality({ ...base, htmlLength: 500_000, textChars: 900 }).reasons).toContain("low_text_ratio");
    expect(assessQuality({ ...base, emptySpa: true }).reasons).toContain("js_required");
    expect(assessQuality({ ...base, readabilityOk: false }).reasons).toContain("no_main_content");
  });
  test("a 404 is not worth rendering", () => {
    const q = assessQuality({ ...base, status: 404, textChars: 50 });
    expect(shouldEscalate(q, 404)).toBe(false);
    expect(shouldEscalate(assessQuality({ ...base, textChars: 50 }), 200)).toBe(true);
  });
});
