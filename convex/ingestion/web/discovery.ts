"use node";

import { v } from "convex/values";
import { gunzipSync } from "node:zlib";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { internalAction } from "../../_generated/server";
import { appError, isAppError } from "../../lib/errors";
import { decodeEntities } from "../../lib/node/htmlExtract";
import { takeToken } from "../../limits";
import { retryable } from "../../pools";
import { classifyByRules } from "./classify";
import { firecrawlConfigured, firecrawlMap } from "./clients/firecrawl";
import type { RunContext } from "./internal";
import { parseFeed, parseSitemap } from "./parsers";
import { makeCrawler, politeFetch, type Crawler } from "./polite";
import { sitePageUrl } from "./urls";

/**
 * M04.3 discovery. Order (spec): sitemaps (robots → /sitemap.xml → /sitemap_index.xml →
 * /wp-sitemap.xml → .gz; indexes ≤ 3 deep, ≤ 50 child sitemaps), platform APIs (WordPress REST,
 * Shopify JSON), RSS/Atom feeds; then, if that found almost nothing, Firecrawl map, then our own
 * breadth-first crawl. Every request is polite (robots + 1 req/s). Upserts sources `discovered`.
 */

type Item = {
  url: string;
  via: string;
  title?: string;
  lastmod?: number;
  publishedAt?: number;
  pageType?: string;
  pageTypeBy?: string;
  wp?: { type: "post" | "page"; id: number };
};

const DEFAULT_SITEMAPS = ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml", "/sitemap.xml.gz"];
const MAX_CHILD_SITEMAPS = 50;
const MAX_SITEMAP_DEPTH = 3;
/** A sitemap/API/feed that yields fewer URLs than this (e.g. only the home page) is treated as missing. */
const FALLBACK_BELOW = 3;
/** Breadth-first crawl only while Firecrawl map found fewer than this. */
const ENOUGH = 10;
const BFS_MAX_URLS = 500;
const BFS_MAX_DEPTH = 3;
/** Stop discovering after this long (an action has 10 minutes). */
const TIME_BUDGET_MS = 7 * 60_000;
const UPSERT_BATCH = 300;

/** Monotonic milliseconds for the time budget (wall-clock time can jump). */
const elapsed = () => performance.now();

class Found {
  readonly items = new Map<string, Item>();
  constructor(
    private domain: string,
    private max: number,
  ) {}
  get size() {
    return this.items.size;
  }
  get full() {
    return this.items.size >= this.max;
  }
  add(href: string, item: Omit<Item, "url">, base?: string): boolean {
    const url = sitePageUrl(this.domain, href, base);
    if (!url) return false;
    const existing = this.items.get(url);
    if (existing) {
      // Richer sources (APIs, feeds) fill in what a bare sitemap entry lacks.
      this.items.set(url, {
        ...existing,
        title: existing.title ?? item.title,
        lastmod: existing.lastmod ?? item.lastmod,
        publishedAt: existing.publishedAt ?? item.publishedAt,
        wp: existing.wp ?? item.wp,
        pageType: item.pageType ?? existing.pageType,
        pageTypeBy: item.pageType ? item.pageTypeBy : existing.pageTypeBy,
      });
      return false;
    }
    if (this.full) return false;
    this.items.set(url, { url, ...item });
    return true;
  }
}

/** Body as text, un-gzipping `.gz` sitemaps (gzip magic bytes; capped at 50 MB uncompressed). */
export function decodeBody(body: Buffer): string {
  const gz = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b;
  return gz ? gunzipSync(body, { maxOutputLength: 50 * 1024 * 1024 }).toString("utf8") : body.toString("utf8");
}

async function fetchText(ctx: ActionCtx, c: Crawler, url: string, maxBytes = 10 * 1024 * 1024): Promise<string | null> {
  try {
    const res = await politeFetch(ctx, c, url, { maxBytes, timeoutMs: 20_000 });
    if (res.status !== 200) return null;
    return decodeBody(res.body);
  } catch (e) {
    if (isAppError(e, "FETCH_BLOCKED") || isAppError(e, "FETCH_FAILED") || isAppError(e, "FETCH_TOO_LARGE")) return null;
    if (e instanceof Error && /gunzip|incorrect header|maxOutputLength/i.test(e.message)) return null;
    throw e;
  }
}

async function fromSitemaps(ctx: ActionCtx, c: Crawler, rc: RunContext, found: Found, deadline: number): Promise<boolean> {
  const listed = rc.profile?.sitemapUrls ?? [];
  const roots = [...listed, ...DEFAULT_SITEMAPS.map((p) => `${c.origin}${p}`)];
  const seen = new Set<string>();
  let children = 0;
  let any = false;

  const visit = async (url: string, depth: number): Promise<void> => {
    if (seen.has(url) || depth > MAX_SITEMAP_DEPTH || elapsed() > deadline || found.full) return;
    seen.add(url);
    const text = await fetchText(ctx, c, url);
    const parsed = text ? parseSitemap(text) : null;
    if (!parsed) return;
    any = true;
    if (parsed.kind === "index") {
      for (const e of parsed.entries) {
        if (children >= MAX_CHILD_SITEMAPS) break;
        children++;
        await visit(e.loc, depth + 1);
      }
    } else {
      for (const e of parsed.entries) found.add(e.loc, { via: "sitemap", lastmod: e.lastmod });
    }
  };

  for (const root of roots) {
    // Robots-listed sitemaps are all read; the default locations stop at the first that works.
    if (any && !listed.includes(root)) break;
    await visit(root, 1);
  }
  return any;
}

type WpItem = { id: number; link: string; title?: { rendered?: string }; date_gmt?: string; modified_gmt?: string };

async function fromWordPress(ctx: ActionCtx, c: Crawler, found: Found, deadline: number): Promise<boolean> {
  let any = false;
  for (const type of ["page", "post"] as const) {
    for (let page = 1; page <= 50 && elapsed() < deadline && !found.full; page++) {
      const url = `${c.origin}/wp-json/wp/v2/${type}s?per_page=100&page=${page}&_fields=id,link,title,date_gmt,modified_gmt&orderby=modified&order=desc`;
      const text = await fetchText(ctx, c, url);
      if (!text) break;
      let rows: WpItem[];
      try {
        rows = JSON.parse(text) as WpItem[];
      } catch {
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) break;
      any = true;
      for (const r of rows) {
        if (typeof r.link !== "string" || typeof r.id !== "number") continue;
        const ruleType = classifyByRules(r.link);
        found.add(r.link, {
          via: "wordpress",
          title: r.title?.rendered ? decodeEntities(r.title.rendered) : undefined,
          publishedAt: r.date_gmt ? Date.parse(`${r.date_gmt}Z`) || undefined : undefined,
          lastmod: r.modified_gmt ? Date.parse(`${r.modified_gmt}Z`) || undefined : undefined,
          // A WordPress post is a blog post unless its URL says otherwise.
          pageType: type === "post" && (!ruleType || ruleType === "other") ? "blog_post" : (ruleType ?? undefined),
          pageTypeBy: type === "post" && (!ruleType || ruleType === "other") ? "wordpress" : "rule",
          wp: { type, id: r.id },
        });
      }
      if (rows.length < 100) break;
    }
  }
  return any;
}

async function fromShopify(ctx: ActionCtx, c: Crawler, found: Found, deadline: number): Promise<boolean> {
  let any = false;
  for (const [path, prefix, pageType] of [
    ["collections.json", "collections", "category"],
    ["products.json", "products", "product"],
  ] as const) {
    for (let page = 1; page <= 20 && elapsed() < deadline && !found.full; page++) {
      const text = await fetchText(ctx, c, `${c.origin}/${path}?limit=250&page=${page}`);
      if (!text) break;
      let rows: Array<{ handle?: string; title?: string; updated_at?: string; published_at?: string }>;
      try {
        rows = (JSON.parse(text) as Record<string, typeof rows>)[prefix] ?? [];
      } catch {
        break;
      }
      if (rows.length === 0) break;
      any = true;
      for (const r of rows) {
        if (!r.handle) continue;
        found.add(`${c.origin}/${prefix}/${r.handle}`, {
          via: "shopify",
          title: r.title,
          lastmod: r.updated_at ? Date.parse(r.updated_at) || undefined : undefined,
          publishedAt: r.published_at ? Date.parse(r.published_at) || undefined : undefined,
          pageType,
          pageTypeBy: "shopify",
        });
      }
      if (rows.length < 250) break;
    }
  }
  return any;
}

async function fromFeeds(ctx: ActionCtx, c: Crawler, rc: RunContext, found: Found): Promise<boolean> {
  let any = false;
  const feeds = rc.profile?.feedUrls.length ? rc.profile.feedUrls : [`${c.origin}/feed`];
  for (const feed of feeds.slice(0, 3)) {
    const text = await fetchText(ctx, c, feed, 5 * 1024 * 1024);
    const items = text ? parseFeed(text) : null;
    if (!items) continue;
    any = true;
    for (const i of items) {
      const ruleType = classifyByRules(i.url);
      found.add(i.url, {
        via: "feed",
        title: i.title,
        publishedAt: i.publishedAt,
        pageType: !ruleType || ruleType === "other" ? "blog_post" : ruleType,
        pageTypeBy: !ruleType || ruleType === "other" ? "feed" : "rule",
      });
    }
  }
  return any;
}

async function fromFirecrawlMap(ctx: ActionCtx, c: Crawler, found: Found): Promise<boolean> {
  if (!firecrawlConfigured()) return false;
  try {
    await takeToken(ctx, "firecrawlGlobal", { maxWaitMs: 30_000 });
    const links = await firecrawlMap(c.origin, { limit: 5_000 });
    for (const l of links) found.add(l.url, { via: "firecrawl_map", title: l.title });
    return links.length > 0;
  } catch (e) {
    // Map is a fallback: a vendor problem drops to our own crawl instead of failing the run.
    if (isAppError(e)) return false;
    throw e;
  }
}

const HREF = /<a\b[^>]*?\bhref\s*=\s*["']([^"'#]+)/gi;

async function fromBfs(ctx: ActionCtx, c: Crawler, found: Found, maxPages: number, deadline: number): Promise<boolean> {
  const queue: Array<{ url: string; depth: number }> = [{ url: `${c.origin}/`, depth: 0 }];
  const visited = new Set<string>();
  let fetched = 0;
  const before = found.size;
  while (queue.length && fetched < maxPages && elapsed() < deadline && found.size < BFS_MAX_URLS) {
    const { url, depth } = queue.shift()!;
    if (visited.has(url)) continue;
    visited.add(url);
    let html: string;
    let finalUrl: string;
    try {
      const res = await politeFetch(ctx, c, url, { maxBytes: 3 * 1024 * 1024 });
      fetched++;
      if (res.status !== 200 || !/html/i.test(res.headers["content-type"] ?? "")) continue;
      html = res.text();
      finalUrl = res.finalUrl;
    } catch (e) {
      if (isAppError(e) && !isAppError(e, "VENDOR_RATE_LIMIT")) continue;
      throw e;
    }
    found.add(finalUrl, { via: "bfs" });
    if (depth >= BFS_MAX_DEPTH) continue;
    for (const m of html.matchAll(HREF)) {
      const href = m[1].replace(/&amp;/g, "&");
      const abs = sitePageUrl(c.domain, href, finalUrl);
      if (!abs || visited.has(abs)) continue;
      if (found.add(abs, { via: "bfs" })) queue.push({ url: abs, depth: depth + 1 });
    }
  }
  return found.size > before;
}

export const run = internalAction({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: retryable(async (ctx, { crawlRunId }: { crawlRunId: Id<"crawlRuns"> }): Promise<{ discovered: number; methods: string[] }> => {
    const rc: RunContext = await ctx.runQuery(internal.ingestion.web.internal.getRunContext, { crawlRunId });
    if (!rc.profile) throw appError("NOT_FOUND", "Run preflight first");
    const c = makeCrawler(rc.domain, rc.origin, rc.profile.robotsTxt, rc.settings.perDomainRps, rc.profile.crawlDelaySec);
    const deadline = elapsed() + TIME_BUDGET_MS;
    const found = new Found(rc.domain, rc.settings.maxDiscovery);
    const methods: string[] = [];

    found.add(`${c.origin}/`, { via: "home", pageType: "home", pageTypeBy: "rule" });
    if (await fromSitemaps(ctx, c, rc, found, deadline)) methods.push("sitemap");
    if (rc.profile.wpRestApi && (await fromWordPress(ctx, c, found, deadline))) methods.push("wordpress");
    if (rc.profile.platform === "shopify" && (await fromShopify(ctx, c, found, deadline))) methods.push("shopify");
    if (await fromFeeds(ctx, c, rc, found)) methods.push("feed");
    // Fallbacks only for sites with no sitemap, API or feed at all (a small sitemap is still the
    // site's own list of pages; Firecrawl map would spend a credit to add little).
    const needFallback = methods.length === 0 || found.size < FALLBACK_BELOW;
    // A refresh never pays for a map: the pages we hold are re-checked anyway, and BFS is free.
    if (needFallback && rc.mode === "initial" && (await fromFirecrawlMap(ctx, c, found))) methods.push("firecrawl_map");
    if (needFallback && found.size < ENOUGH && (await fromBfs(ctx, c, found, rc.settings.bfsMaxPages, deadline))) methods.push("bfs");

    const items = [...found.items.values()].map((i) => {
      if (i.pageType) return i;
      const rule = classifyByRules(i.url);
      return rule ? { ...i, pageType: rule, pageTypeBy: "rule" } : i;
    });
    for (let i = 0; i < items.length; i += UPSERT_BATCH) {
      await ctx.runMutation(internal.ingestion.web.internal.upsertDiscovered, { crawlRunId, items: items.slice(i, i + UPSERT_BATCH) });
    }
    await ctx.runMutation(internal.ingestion.web.internal.setRunInfo, { crawlRunId, discovered: items.length, discoveryMethods: methods });
    return { discovered: items.length, methods };
  }),
});
