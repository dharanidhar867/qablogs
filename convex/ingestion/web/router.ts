"use node";

import type { ActionCtx } from "../../_generated/server";
import { appError, isAppError } from "../../lib/errors";
import { contentHashOf, extractPage, type Extracted } from "../../lib/node/htmlExtract";
import { takeToken } from "../../limits";
import { assessQuality, CONTENT_TYPES, shouldEscalate, type Quality } from "./classify";
import { firecrawlConfigured, firecrawlScrape } from "./clients/firecrawl";
import { looksLikeEmptySpa } from "./parsers";
import { makeCrawler, politeFetch, type Crawler } from "./polite";
import { sitePageUrl } from "./urls";

/**
 * M04.6–M04.8 fetch tiers and the router contract (spec "Contracts"). Ingestion runs tier 1 in
 * crawlPool and hands escalations to firecrawlPool (ingestion/web/fetch.ts); M09 uses
 * `fetchWithRouter` inline for a handful of competitor pages.
 */

export type FetchResult = {
  tier: 1 | 2 | 3;
  ok: boolean;
  status: number;
  finalUrl: string;
  html?: string;
  markdown: string;
  title?: string;
  meta?: Record<string, string>;
  links: string[];
  quality: Quality;
  extracted?: Extracted;
  headers?: Record<string, string>;
  /** True when tier 1 was thin and rendering should be tried. */
  escalate: boolean;
};

/** Tier 1: polite plain HTTP + Readability. Conditional GET when etag / last-modified are known. */
export async function fetchTier1(
  ctx: ActionCtx,
  c: Crawler,
  url: string,
  pageType: string,
  conditional?: { etag?: string | null; lastModified?: string | null },
): Promise<FetchResult> {
  const headers: Record<string, string> = { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" };
  if (conditional?.etag) headers["if-none-match"] = conditional.etag;
  if (conditional?.lastModified) headers["if-modified-since"] = conditional.lastModified;
  const res = await politeFetch(ctx, c, url, { headers });
  if (res.status === 304) {
    return { tier: 1, ok: true, status: 304, finalUrl: res.finalUrl, markdown: "", links: [], quality: { textChars: 0, textHtmlRatio: 0, reasons: [] }, headers: res.headers, escalate: false };
  }
  const type = res.headers["content-type"] ?? "";
  if (type && !/html|xml/i.test(type)) {
    const quality = { textChars: 0, textHtmlRatio: 0, reasons: [`not_html:${type.split(";")[0]}`] };
    return { tier: 1, ok: false, status: res.status, finalUrl: res.finalUrl, markdown: "", links: [], quality, headers: res.headers, escalate: false };
  }
  const html = res.text();
  const extracted = extractPage(html, res.finalUrl);
  const quality = assessQuality({
    status: res.status,
    headers: res.headers,
    htmlLength: html.length,
    title: extracted.title,
    textChars: extracted.textChars,
    readabilityOk: extracted.readabilityOk,
    emptySpa: looksLikeEmptySpa(html),
    pageType,
  });
  const escalate = shouldEscalate(quality, res.status);
  return {
    tier: 1,
    ok: res.status < 400 && !escalate,
    status: res.status,
    finalUrl: res.finalUrl,
    html,
    markdown: extracted.markdown,
    title: extracted.title,
    meta: extracted.metaDescription ? { description: extracted.metaDescription } : undefined,
    links: extracted.links,
    quality,
    extracted,
    headers: res.headers,
    escalate,
  };
}

/** Headings ("## …") from Markdown, for pages that come back from Firecrawl as Markdown only. */
export function markdownHeadings(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((l) => /^#{2,3}\s+\S/.test(l))
    .map((l) => l.replace(/\s+/g, " ").trim())
    .slice(0, 60);
}

/** Rough plain text of Markdown (quality and hashing). */
export function markdownText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`|~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Tier 2 (rendered) or 3 (enhanced proxy) through Firecrawl. Takes a firecrawlGlobal token. */
export async function fetchRendered(ctx: ActionCtx, url: string, tier: 2 | 3, pageType: string, opts: { waitForMs?: number } = {}): Promise<FetchResult> {
  await takeToken(ctx, "firecrawlGlobal", { maxWaitMs: 30_000 });
  const r = await firecrawlScrape(url, { enhancedProxy: tier === 3, waitForMs: opts.waitForMs ?? (tier === 3 ? 3_000 : 1_500) });
  const text = markdownText(r.markdown);
  const reasons: string[] = [];
  if (r.statusCode >= 400) reasons.push(`http_${r.statusCode}`);
  if (r.error) reasons.push("render_error");
  if (CONTENT_TYPES.has(pageType) && text.length < 200) reasons.push("thin_text");
  const quality = { textChars: text.length, textHtmlRatio: 0, reasons };
  return {
    tier,
    ok: r.statusCode < 400 && reasons.length === 0,
    status: r.statusCode,
    finalUrl: r.finalUrl,
    markdown: r.markdown,
    title: r.title,
    meta: { ...(r.description ? { description: r.description } : {}), ...(r.language ? { language: r.language } : {}) },
    links: r.links,
    quality,
    escalate: reasons.length > 0 && r.statusCode !== 404 && r.statusCode !== 410,
  };
}

export function hashOfResult(r: FetchResult): string {
  return r.extracted?.contentHash ?? contentHashOf(markdownText(r.markdown));
}

/**
 * Router (spec contract): tier 1, escalating while quality fails, up to tier 2 (3 with
 * `allowTier3`). Polite per domain. For small inline uses (M09 competitor pages); ingestion
 * itself escalates through the pools.
 */
export async function fetchWithRouter(
  ctx: ActionCtx,
  url: string,
  opts: { pageType?: string; forceTier?: 1 | 2 | 3; allowTier3?: boolean; rps?: number; robotsTxt?: string | null } = {},
): Promise<FetchResult> {
  const pageType = opts.pageType ?? "other";
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (!sitePageUrl(host, url)) throw appError("FETCH_FAILED", `Not a page URL: ${url}`);
  let result: FetchResult | null = null;
  if (!opts.forceTier || opts.forceTier === 1) {
    const crawler = makeCrawler(host, new URL(url).origin, opts.robotsTxt ?? null, opts.rps ?? 1);
    result = await fetchTier1(ctx, crawler, url, pageType);
    if (!result.escalate || !firecrawlConfigured()) return result;
  }
  const maxTier = opts.allowTier3 ? 3 : 2;
  for (let tier = Math.max(2, opts.forceTier ?? 2) as 2 | 3; tier <= maxTier; tier = (tier + 1) as 2 | 3) {
    try {
      result = await fetchRendered(ctx, url, tier, pageType);
    } catch (e) {
      if (result && isAppError(e)) return result;
      throw e;
    }
    if (!result.escalate) return result;
  }
  return result!;
}
