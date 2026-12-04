import { XMLParser } from "fast-xml-parser";
import robotsParser from "robots-parser";

/**
 * Pure parsers for preflight and discovery: robots.txt, sitemaps, RSS/Atom feeds, platform
 * detection and feed links in HTML. No network; the actions feed them fetched text.
 */

// ---------------------------------------------------------------- robots.txt

export type Robots = {
  isAllowed: (url: string) => boolean;
  crawlDelaySec?: number;
  sitemaps: string[];
  /** Disallows "/" for our bot (or "*"): nothing may be crawled. */
  blocksSite: boolean;
};

export function parseRobots(robotsUrl: string, text: string | null, botToken: string): Robots {
  if (text === null) return { isAllowed: () => true, sitemaps: [], blocksSite: false };
  const robots = robotsParser(robotsUrl, text);
  const origin = new URL(robotsUrl).origin;
  const delay = robots.getCrawlDelay(botToken);
  return {
    isAllowed: (url) => robots.isAllowed(url, botToken) !== false,
    crawlDelaySec: typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? Math.min(delay, 60) : undefined,
    sitemaps: robots.getSitemaps(),
    blocksSite: robots.isAllowed(`${origin}/`, botToken) === false,
  };
}

// ---------------------------------------------------------------- sitemaps

export type SitemapEntry = { loc: string; lastmod?: number };
export type ParsedSitemap = { kind: "index" | "urlset"; entries: SitemapEntry[] };

const xml = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, trimValues: true, processEntities: true });

const asArray = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

function parseDate(s: unknown): number | undefined {
  if (typeof s !== "string" || !s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** Parse a sitemap or sitemap index. Returns null if the text isn't a sitemap. */
export function parseSitemap(text: string): ParsedSitemap | null {
  let doc: Record<string, unknown>;
  try {
    doc = xml.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const index = doc.sitemapindex as { sitemap?: unknown } | undefined;
  if (index) {
    return {
      kind: "index",
      entries: asArray(index.sitemap as Array<{ loc?: string; lastmod?: string }>)
        .filter((s) => typeof s?.loc === "string")
        .map((s) => ({ loc: String(s.loc), lastmod: parseDate(s.lastmod) })),
    };
  }
  const urlset = doc.urlset as { url?: unknown } | undefined;
  if (urlset !== undefined) {
    return {
      kind: "urlset",
      entries: asArray((urlset ?? {}).url as Array<{ loc?: string; lastmod?: string }>)
        .filter((u) => typeof u?.loc === "string")
        .map((u) => ({ loc: String(u.loc), lastmod: parseDate(u.lastmod) })),
    };
  }
  return null;
}

// ---------------------------------------------------------------- feeds

export type FeedItem = { url: string; title?: string; publishedAt?: number };

/** RSS 2.0 or Atom → items. Returns null if the text isn't a feed. */
export function parseFeed(text: string): FeedItem[] | null {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", removeNSPrefix: true, trimValues: true });
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const textOf = (v: unknown): string | undefined =>
    typeof v === "string" ? v : v && typeof v === "object" && "#text" in v ? String((v as Record<string, unknown>)["#text"]) : undefined;

  const rss = doc.rss as { channel?: { item?: unknown } } | undefined;
  if (rss?.channel) {
    return asArray(rss.channel.item as Array<Record<string, unknown>>)
      .map((it) => ({ url: textOf(it.link) ?? "", title: textOf(it.title), publishedAt: parseDate(textOf(it.pubDate) ?? textOf(it.date)) }))
      .filter((i) => i.url);
  }
  const feed = doc.feed as { entry?: unknown } | undefined;
  if (feed) {
    return asArray(feed.entry as Array<Record<string, unknown>>)
      .map((e) => {
        const links = asArray(e.link as Array<Record<string, string>> | Record<string, string>);
        const link = links.find((l) => !l["@rel"] || l["@rel"] === "alternate") ?? links[0];
        return { url: link?.["@href"] ?? "", title: textOf(e.title), publishedAt: parseDate(textOf(e.published) ?? textOf(e.updated)) };
      })
      .filter((i) => i.url);
  }
  return null;
}

/** `<link rel="alternate" type="application/rss+xml|atom+xml" href>` in an HTML head. */
export function findFeedLinks(html: string, base: string): string[] {
  const out = new Set<string>();
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/rel=["']?alternate/i.test(tag) || !/type=["']?application\/(rss|atom)\+xml/i.test(tag)) continue;
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    try {
      out.add(new URL(href.replace(/&amp;/g, "&"), base).toString());
    } catch {
      // ignore bad hrefs
    }
  }
  return [...out].slice(0, 5);
}

// ---------------------------------------------------------------- platform

export type Platform = "wordpress" | "shopify" | "webflow" | "nextjs" | "wix" | "squarespace" | "spa" | "unknown";

/** Detect the platform from one homepage fetch (architecture §4.2 signals table). */
export function detectPlatform(html: string, headers: Record<string, string>, wpJsonOk: boolean): Platform {
  const h = (name: string) => headers[name.toLowerCase()] ?? "";
  if (wpJsonOk || /<meta[^>]+generator[^>]+WordPress/i.test(html) || /\/wp-content\/|\/wp-includes\//i.test(html) || /wp-json/i.test(h("link"))) {
    return "wordpress";
  }
  if (/cdn\.shopify\.com|Shopify\.theme/i.test(html) || h("x-shopid") || /shopify/i.test(h("powered-by"))) return "shopify";
  if (/data-wf-site=/i.test(html)) return "webflow";
  if (/static\.wixstatic\.com|static\.parastorage\.com/i.test(html) || h("x-wix-request-id")) return "wix";
  if (/squarespace/i.test(html) || /squarespace/i.test(h("server"))) return "squarespace";
  if (/__NEXT_DATA__|\/_next\//.test(html)) return "nextjs";
  if (looksLikeEmptySpa(html)) return "spa";
  return "unknown";
}

/** An app shell: tiny body text and an empty mount node, or a noscript "enable JavaScript". */
export function looksLikeEmptySpa(html: string): boolean {
  const emptyMount = /<div[^>]+id=["'](root|app|__next|___gatsby|svelte)["'][^>]*>\s*<\/div>/i.test(html);
  const noscript = /<noscript[^>]*>[\s\S]*?enable javascript[\s\S]*?<\/noscript>/i.test(html);
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  const text = body
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (emptyMount || noscript) && text.length < 200;
}
