// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { expectAppError, newTest, seedOrg, type T } from "../../test.helpers";

/**
 * End-to-end ingestion with the real workflow, pools and rate limiter; only the network is
 * mocked: safeFetch (client sites) and global fetch (Firecrawl). No LLM key â†’ classification
 * falls back to rules + "other".
 */

type Route = { status?: number; body: string; type?: string; headers?: Record<string, string> };
let routes: Record<string, Route> = {};
const fetched: string[] = [];

vi.mock("../../lib/node/safeFetch", () => ({
  botUserAgent: () => "BlogEngineBot/0.1",
  safeFetch: async (url: string) => {
    fetched.push(url);
    const u = new URL(url);
    const key = `${u.host}${u.pathname}`;
    const route = routes[`${key}${u.search}`] ?? routes[key] ?? { status: 404, body: "Not found", type: "text/html" };
    const body = Buffer.from(route.body);
    return {
      status: route.status ?? 200,
      headers: { "content-type": route.type ?? "text/html; charset=utf-8", ...(route.headers ?? {}) },
      body,
      finalUrl: url,
      redirects: [],
      text: () => body.toString("utf8"),
    };
  },
}));

const firecrawl = vi.fn(async (_url: string, init: RequestInit) => {
  const { url } = JSON.parse(init.body as string) as { url: string };
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        markdown: `# Rendered ${url}\n\n${"This page was rendered in a browser and has plenty of text about the business. ".repeat(6)}`,
        links: [],
        metadata: { title: `Rendered ${new URL(url).pathname}`, url, statusCode: 200, language: "en" },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
});

beforeEach(() => {
  routes = {};
  fetched.length = 0;
  firecrawl.mockClear();
  vi.stubGlobal("fetch", firecrawl);
  delete process.env.CONCENTRATE_API_KEY;
  delete process.env.FIRECRAWL_API_KEY;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const json = (v: unknown): Route => ({ body: JSON.stringify(v), type: "application/json" });
const xml = (s: string): Route => ({ body: s, type: "application/xml" });
const para = (topic: string) => `<p>${`${topic} is something we do every day for homeowners across the city, with upfront prices. `.repeat(5)}</p>`;
const htmlPage = (title: string, body: string, head = "") => `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body><main><article><h1>${title}</h1>${body}</article></main></body></html>`;

async function setup(t: T, domain: string) {
  const owner = await seedOrg(t, domain.split(".")[0]);
  // Fast politeness for tests (the limiter still runs: 1 request per 5 ms per domain).
  await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "crawl.perDomainRps", value: 200, updatedAt: Date.now() }));
  // Fake the scheduler clock but not performance.now(): discovery's time budget is monotonic, and
  // fake-timer jumps (minutes at a time while the pools idle) would otherwise end it at once.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  const siteId = await owner.as.mutation(api.sites.public.create, { url: domain, timezone: "UTC", locale: { language: "en", countryCode: "US" } });
  await t.mutation(internal.sites.internal.recordUrlCheck, { siteId, status: "ok", canonicalOrigin: `https://${domain}` });
  return { owner, siteId };
}

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);
const sourcesOf = (t: T, siteId: Id<"sites">) => t.run((ctx) => ctx.db.query("sources").withIndex("by_site_url", (q) => q.eq("siteId", siteId)).collect());
const runOf = (t: T, siteId: Id<"sites">) =>
  t.run(async (ctx) => (await ctx.db.query("crawlRuns").withIndex("by_site_started", (q) => q.eq("siteId", siteId)).order("desc").first())!);

describe("siteIngestion workflow", () => {
  test("WordPress: discovers via sitemap + REST, reads content via REST, zero Firecrawl calls", { timeout: 60_000 }, async () => {
    process.env.FIRECRAWL_API_KEY = "fc-test";
    const d = "wp.example";
    routes = {
      [`${d}/robots.txt`]: { body: `User-agent: *\nDisallow: /wp-admin/\nSitemap: https://${d}/wp-sitemap.xml\n`, type: "text/plain" },
      [`${d}/`]: { body: htmlPage("WP Plumbing", para("Plumbing"), `<meta name="generator" content="WordPress 6.8"><link rel="alternate" type="application/rss+xml" href="/feed/">`) },
      [`${d}/wp-json/`]: json({ namespaces: ["oembed/1.0", "wp/v2"] }),
      [`${d}/feed/`]: xml(`<rss version="2.0"><channel><item><title>How to fix a tap</title><link>https://${d}/fix-a-tap/</link><pubDate>Thu, 01 Oct 2026 08:00:00 GMT</pubDate></item></channel></rss>`),
      [`${d}/wp-sitemap.xml`]: xml(`<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://${d}/wp-sitemap-pages.xml</loc></sitemap><sitemap><loc>https://${d}/wp-sitemap-posts.xml</loc></sitemap></sitemapindex>`),
      [`${d}/wp-sitemap-pages.xml`]: xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://${d}/</loc></url><url><loc>https://${d}/about/</loc></url><url><loc>https://${d}/services/drains/</loc></url><url><loc>https://${d}/tag/pipes/</loc></url></urlset>`),
      [`${d}/wp-sitemap-posts.xml`]: xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://${d}/fix-a-tap/</loc><lastmod>2026-10-01</lastmod></url></urlset>`),
      [`${d}/wp-json/wp/v2/pages`]: json([
        { id: 1, link: `https://${d}/`, title: { rendered: "Home" }, modified_gmt: "2026-01-01T00:00:00" },
        { id: 2, link: `https://${d}/about/`, title: { rendered: "About &amp; history" } },
        { id: 3, link: `https://${d}/services/drains/`, title: { rendered: "Drains" } },
      ]),
      [`${d}/wp-json/wp/v2/posts`]: json([{ id: 10, link: `https://${d}/fix-a-tap/`, title: { rendered: "How to fix a tap" }, date_gmt: "2026-10-01T08:00:00" }]),
      [`${d}/wp-json/wp/v2/pages/1`]: json({ link: `https://${d}/`, title: { rendered: "Home" }, content: { rendered: para("Plumbing") } }),
      [`${d}/wp-json/wp/v2/pages/2`]: json({ link: `https://${d}/about/`, title: { rendered: "About &amp; history" }, content: { rendered: para("Our history") } }),
      [`${d}/wp-json/wp/v2/pages/3`]: json({ link: `https://${d}/services/drains/`, title: { rendered: "Drains" }, content: { rendered: `<h2>Prices</h2><table><tr><th>Job</th><th>Price</th></tr><tr><td>Drain</td><td>$99</td></tr></table>${para("Drain cleaning")}` } }),
      [`${d}/wp-json/wp/v2/posts/10`]: json({ link: `https://${d}/fix-a-tap/`, title: { rendered: "How to fix a tap" }, content: { rendered: para("Fixing a tap") }, date_gmt: "2026-10-01T08:00:00" }),
    };
    const t = newTest();
    const { owner, siteId } = await setup(t, d);
    await owner.as.mutation(api.sites.public.startIngestion, { siteId });
    expect((await owner.as.query(api.sites.public.get, { siteId }))!.status).toBe("ingesting");
    await drain(t);

    const run = await runOf(t, siteId);
    expect(run.status).toBe("completed");
    expect(run.discoveryMethods).toEqual(expect.arrayContaining(["sitemap", "wordpress", "feed"]));
    expect(run.stats).toMatchObject({ fetched: 4, failed: 0, tier2: 0, tier3: 0 });
    expect(firecrawl).not.toHaveBeenCalled();

    const sources = await sourcesOf(t, siteId);
    const byUrl = Object.fromEntries(sources.map((s) => [s.url, s]));
    expect(byUrl[`https://${d}/about`]).toMatchObject({ status: "fetched", pageType: "about", title: "About & history", fetchTier: 1, wp: { type: "page", id: 2 } });
    expect(byUrl[`https://${d}/fix-a-tap`]).toMatchObject({ status: "fetched", pageType: "blog_post", publishedAt: Date.parse("2026-10-01T08:00:00Z") });
    expect(byUrl[`https://${d}/tag/pipes`]).toMatchObject({ status: "skipped", skipReason: "excluded_type" });
    // No HTML page was scraped: content came from the REST API.
    expect(fetched.filter((u) => /\/(about|services|fix-a-tap)\/?$/.test(new URL(u).pathname))).toEqual([]);

    // Markdown is stored, tables included.
    const drains = byUrl[`https://${d}/services/drains`];
    const md = await t.run(async (ctx) => await (await ctx.storage.get(drains.markdownStorageId!))!.text());
    expect(md).toContain("| Drain | $99 |");

    // Portal status and the site stays ingesting until M06 drafts the profile.
    const status = await owner.as.query(api.ingestion.web.public.runStatus, { siteId });
    expect(status).toMatchObject({ status: "completed", progress: 100, stats: { fetched: 4 } });
    expect((await owner.as.query(api.sites.public.get, { siteId }))!.status).toBe("ingesting");
    await expectAppError(owner.as.mutation(api.sites.public.startIngestion, { siteId }), "INVALID_TRANSITION");
  });

  test("JavaScript-only site: flagged renderRequired at preflight, every page read through Firecrawl", { timeout: 60_000 }, async () => {
    process.env.FIRECRAWL_API_KEY = "fc-test";
    const d = "spa.example";
    const shell = `<!doctype html><html><head><title>App</title></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div><script src="/static/app.js"></script></body></html>`;
    routes = {
      [`${d}/`]: { body: shell },
      [`${d}/sitemap.xml`]: xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["", "about", "services/design", "pricing", "contact", "services/branding"].map((p) => `<url><loc>https://${d}/${p}</loc></url>`).join("")}</urlset>`),
    };
    const t = newTest();
    const { owner, siteId } = await setup(t, d);
    await owner.as.mutation(api.sites.public.startIngestion, { siteId });
    await drain(t);

    const profile = await t.run((ctx) => ctx.db.query("siteCrawlProfile").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique());
    expect(profile).toMatchObject({ platform: "spa", renderRequired: true });
    const run = await runOf(t, siteId);
    expect(run.status).toBe("completed");
    expect(run.stats).toMatchObject({ fetched: 6, tier2: 6 });
    expect(firecrawl).toHaveBeenCalledTimes(6);
    // No page was fetched by us apart from the homepage (URL check + preflight): all went to Firecrawl.
    expect(fetched.filter((u) => !/robots\.txt|sitemap|feed/.test(u) && new URL(u).pathname !== "/")).toEqual([]);
  });

  test("robots.txt blocking the whole site fails the run and the site", { timeout: 60_000 }, async () => {
    const d = "closed.example";
    routes = {
      [`${d}/robots.txt`]: { body: "User-agent: *\nDisallow: /\n", type: "text/plain" },
      [`${d}/`]: { body: htmlPage("Closed", para("Closed")) },
    };
    const t = newTest();
    const { owner, siteId } = await setup(t, d);
    await owner.as.mutation(api.sites.public.startIngestion, { siteId });
    await drain(t);
    const run = await runOf(t, siteId);
    expect(run.status).toBe("failed");
    expect(run.lastError).toMatch(/FETCH_BLOCKED/);
    const site = (await owner.as.query(api.sites.public.get, { siteId }))!;
    expect(site.status).toBe("ingest_failed");
    expect(site.readyForIngestion).toBe(true); // the owner can retry
  });

  test("no sitemap and no Firecrawl: breadth-first crawl finds the pages; thin pages kept with reasons", { timeout: 60_000 }, async () => {
    const d = "plain.example";
    routes = {
      [`${d}/`]: { body: htmlPage("Bakery", `${para("Fresh bread")}<a href="/about">About</a> <a href="/menu">Menu</a> <a href="https://elsewhere.example/">x</a>`) },
      [`${d}/about`]: { body: htmlPage("About us", `${para("Our bakery")}<a href="/team">Team</a>`) },
      [`${d}/menu`]: { body: htmlPage("Menu", "<p>Bread $4.</p>") },
      [`${d}/team`]: { body: htmlPage("Team", para("Our bakers")) },
    };
    const t = newTest();
    const { owner, siteId } = await setup(t, d);
    await owner.as.mutation(api.sites.public.startIngestion, { siteId });
    await drain(t);
    const run = await runOf(t, siteId);
    expect(run.discoveryMethods).toEqual(["bfs"]);
    expect(run.status).toBe("completed");
    const sources = await sourcesOf(t, siteId);
    expect(sources.map((s) => s.url).sort()).toEqual([`https://${d}/`, `https://${d}/about`, `https://${d}/menu`, `https://${d}/team`]);
    const menu = sources.find((s) => s.url === `https://${d}/menu`)!;
    // "menu" has no URL rule â†’ "other" (no LLM key) â†’ content type; thin, but no Firecrawl â†’ kept, flagged.
    expect(menu).toMatchObject({ status: "fetched", fetchTier: 1, pageType: "other" });
    expect(menu.quality?.reasons).toContain("thin_text");
    expect(sources.find((s) => s.url === `https://${d}/team`)).toMatchObject({ pageType: "team", status: "fetched" });
  });
});

describe("domain memo and access", () => {
  test("3 escalations in the first 5 tier-1 pages mark the domain renderRequired", async () => {
    const t = newTest();
    const { siteId } = await setup(t, "memo.example");
    await t.run(async (ctx) => {
      const site = (await ctx.db.get(siteId))!;
      await ctx.db.insert("siteCrawlProfile", { orgId: site.orgId, siteId, origin: "https://memo.example", sitemapUrls: [], feedUrls: [], platform: "unknown", wpRestApi: false, renderRequired: false, blocked: false, tier1Failures: 0, tier1Attempts: 0, updatedAt: 0 });
    });
    const results = [];
    for (const escalated of [false, true, true, true]) results.push(await t.mutation(internal.ingestion.web.internal.recordTier1, { siteId, escalated }));
    expect(results).toEqual([false, false, false, true]);
  });

  test("only the owner starts ingestion; other orgs can't see run status or sources", async () => {
    const t = newTest();
    const other = await seedOrg(t, "other");
    const { owner, siteId } = await setup(t, "acme.example");
    await expectAppError(other.as.mutation(api.sites.public.startIngestion, { siteId }));
    await expectAppError(other.as.query(api.ingestion.web.public.runStatus, { siteId }));
    await expectAppError(other.as.query(api.ingestion.web.public.sources, { siteId, paginationOpts: { numItems: 10, cursor: null } }));
    expect(await owner.as.query(api.ingestion.web.public.runStatus, { siteId })).toBeNull();
  });
});
