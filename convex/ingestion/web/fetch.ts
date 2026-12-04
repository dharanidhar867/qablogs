"use node";

import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { internalAction } from "../../_generated/server";
import { isAppError, isRetryable } from "../../lib/errors";
import { decodeEntities, extractFragment } from "../../lib/node/htmlExtract";
import { putText } from "../../lib/storage";
import { retryable } from "../../pools";
import { CONTENT_TYPES } from "./classify";
import { firecrawlConfigured } from "./clients/firecrawl";
import type { FetchContext } from "./internal";
import { makeCrawler, politeFetch } from "./polite";
import { fetchRendered, fetchTier1, hashOfResult, markdownHeadings, markdownText, type FetchResult } from "./router";
import { sitePageUrl } from "./urls";

/**
 * M04.6–M04.8 page jobs. `page` runs in crawlPool (tier 1 / WordPress REST); escalations become
 * `pageRendered` jobs in firecrawlPool (tier 2, then 3 if enabled) inside the same fan-out.
 * Every outcome is written to the source; a retryable error is also re-thrown so the pool
 * retries (a later success overwrites the failure).
 */

type JobArgs = { sourceId: Id<"sources">; crawlRunId: Id<"crawlRuns">; workflowId: string };
const jobArgs = { sourceId: v.id("sources"), crawlRunId: v.id("crawlRuns"), workflowId: v.string() };

const PENDING = new Set(["selected", "fetching", "fetch_failed"]);

function siteLinks(domain: string, links: string[], base: string): string[] {
  const out = new Set<string>();
  for (const l of links) {
    const u = sitePageUrl(domain, l, base);
    if (u) out.add(u);
    if (out.size >= 300) break;
  }
  return [...out];
}

async function save(ctx: ActionCtx, fc: FetchContext, r: FetchResult, extra: { language?: string; publishedAt?: number } = {}) {
  const markdownStorageId = await putText(ctx, r.markdown, "text/markdown;charset=utf-8");
  const rawHtmlStorageId = r.html ? await putText(ctx, r.html, "text/html;charset=utf-8") : undefined;
  const e = r.extracted;
  await ctx.runMutation(internal.ingestion.web.internal.saveFetched, {
    sourceId: fc.source.id,
    fetchTier: r.tier,
    httpStatus: r.status,
    canonicalUrl: e?.canonicalUrl,
    title: r.title,
    metaDescription: r.meta?.description,
    h1: e?.h1,
    headings: e?.headings ?? markdownHeadings(r.markdown),
    wordCount: e?.wordCount ?? (markdownText(r.markdown).split(/\s+/).filter(Boolean).length),
    language: e?.language ?? extra.language ?? r.meta?.language,
    publishedAt: e?.publishedAt ?? extra.publishedAt,
    markdownStorageId,
    rawHtmlStorageId,
    rawHtmlRetentionDays: fc.settings.rawHtmlRetentionDays,
    internalLinks: siteLinks(fc.domain, r.links, r.finalUrl),
    quality: r.quality,
    contentHash: hashOfResult(r),
    etag: r.headers?.etag,
    lastModifiedHeader: r.headers?.["last-modified"],
  });
}

async function fail(ctx: ActionCtx, sourceId: Id<"sources">, error: string, httpStatus?: number, fetchTier?: number) {
  await ctx.runMutation(internal.ingestion.web.internal.markFetchResult, { sourceId, status: "fetch_failed", error, httpStatus, fetchTier });
}

/** WordPress shortcut: the post/page body from the REST API (clean content, no scraping). */
async function fetchViaWordPress(ctx: ActionCtx, fc: FetchContext): Promise<FetchResult> {
  const c = makeCrawler(fc.domain, fc.origin, fc.profile.robotsTxt, fc.settings.perDomainRps, fc.profile.crawlDelaySec);
  const { type, id } = fc.source.wp!;
  const res = await politeFetch(ctx, c, `${fc.origin}/wp-json/wp/v2/${type}s/${id}?_fields=id,link,title,content,date_gmt`, { skipRobots: true });
  if (res.status !== 200) throw Object.assign(new Error(`WordPress REST ${res.status}`), { httpStatus: res.status });
  const body = JSON.parse(res.text()) as { link?: string; title?: { rendered?: string }; content?: { rendered?: string }; date_gmt?: string };
  const html = body.content?.rendered ?? "";
  const frag = extractFragment(html, body.link ?? fc.source.url);
  const reasons = CONTENT_TYPES.has(fc.source.pageType) && frag.textChars < 200 ? ["thin_text"] : [];
  return {
    tier: 1,
    ok: true,
    status: 200,
    finalUrl: body.link ?? fc.source.url,
    markdown: frag.markdown,
    title: body.title?.rendered ? decodeEntities(body.title.rendered) : (fc.source.title ?? undefined),
    meta: frag.language ? { language: frag.language } : undefined,
    links: frag.links,
    quality: { textChars: frag.textChars, textHtmlRatio: 1, reasons },
    escalate: false,
    extracted: {
      headings: frag.headings,
      markdown: frag.markdown,
      textChars: frag.textChars,
      wordCount: frag.wordCount,
      readabilityOk: true,
      links: frag.links,
      contentHash: frag.contentHash,
      language: frag.language,
      publishedAt: body.date_gmt ? Date.parse(`${body.date_gmt}Z`) || undefined : undefined,
    },
  };
}

export const page = internalAction({
  args: jobArgs,
  handler: retryable(async (ctx, { sourceId, crawlRunId, workflowId }: JobArgs): Promise<string> => {
    const fc: FetchContext | null = await ctx.runQuery(internal.ingestion.web.internal.getFetchContext, { sourceId });
    if (!fc || !PENDING.has(fc.source.status)) return "skip";
    const c = makeCrawler(fc.domain, fc.origin, fc.profile.robotsTxt, fc.settings.perDomainRps, fc.profile.crawlDelaySec);
    if (!c.robots.isAllowed(fc.source.url)) {
      await ctx.runMutation(internal.ingestion.web.internal.markFetchResult, { sourceId, status: "skipped", skipReason: "robots" });
      return "robots";
    }
    try {
      if (fc.source.wp && fc.profile.wpRestApi) {
        await save(ctx, fc, await fetchViaWordPress(ctx, fc));
        return "wordpress";
      }
      if (fc.profile.renderRequired && firecrawlConfigured()) {
        await ctx.runMutation(internal.ingestion.web.internal.escalate, { workflowId, sourceId, crawlRunId, tier: 2 });
        return "tier2";
      }
      const r = await fetchTier1(ctx, c, fc.source.url, fc.source.pageType);
      if (r.status === 304) return "unchanged";
      await ctx.runMutation(internal.ingestion.web.internal.recordTier1, { siteId: fc.siteId, escalated: r.escalate });
      if (!r.escalate && r.status < 400) {
        await save(ctx, fc, r);
        return "tier1";
      }
      if (r.escalate && firecrawlConfigured()) {
        await ctx.runMutation(internal.ingestion.web.internal.escalate, { workflowId, sourceId, crawlRunId, tier: 2 });
        return "tier2";
      }
      // No rendering available: keep what tier 1 got if it has any text, flagged by its reasons.
      if (r.status < 400 && r.quality.textChars > 0) {
        await save(ctx, fc, r);
        return "tier1_degraded";
      }
      await fail(ctx, sourceId, r.quality.reasons.join(", ") || `HTTP ${r.status}`, r.status, 1);
      return "failed";
    } catch (e) {
      await fail(ctx, sourceId, isAppError(e) ? `${e.data.code}: ${e.data.message}` : String(e), (e as { httpStatus?: number }).httpStatus, 1);
      if (isAppError(e) && isRetryable(e)) throw e;
      return "failed";
    }
  }),
});


export const pageRendered = internalAction({
  args: { ...jobArgs, tier: v.union(v.literal(2), v.literal(3)) },
  handler: retryable(async (ctx, { sourceId, crawlRunId, workflowId, tier }: JobArgs & { tier: 2 | 3 }): Promise<string> => {
    const fc: FetchContext | null = await ctx.runQuery(internal.ingestion.web.internal.getFetchContext, { sourceId });
    if (!fc || !PENDING.has(fc.source.status)) return "skip";
    try {
      const r = await fetchRendered(ctx, fc.source.url, tier, fc.source.pageType);
      if (r.ok) {
        await save(ctx, fc, r);
        return `tier${tier}`;
      }
      if (r.escalate && tier === 2 && fc.settings.tier3Enabled) {
        await ctx.runMutation(internal.ingestion.web.internal.escalate, { workflowId, sourceId, crawlRunId, tier: 3 });
        return "tier3";
      }
      if (r.status < 400 && r.quality.textChars > 0) {
        await save(ctx, fc, r);
        return `tier${tier}_degraded`;
      }
      await fail(ctx, sourceId, r.quality.reasons.join(", ") || `HTTP ${r.status}`, r.status, tier);
      return "failed";
    } catch (e) {
      await fail(ctx, sourceId, isAppError(e) ? `${e.data.code}: ${e.data.message}` : String(e), undefined, tier);
      if (isAppError(e) && isRetryable(e)) throw e;
      return "failed";
    }
  }),
});
