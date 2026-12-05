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

/** `recheck`: a refresh run (M04.10) re-checking a page we already hold. */
type JobArgs = { sourceId: Id<"sources">; crawlRunId: Id<"crawlRuns">; workflowId: string; recheck?: boolean };
const jobArgs = { sourceId: v.id("sources"), crawlRunId: v.id("crawlRuns"), workflowId: v.string(), recheck: v.optional(v.boolean()) };

const PENDING = new Set(["selected", "fetching", "fetch_failed"]);
/** Pages whose content we hold: a re-check may only replace it with a newer copy. */
const HELD = new Set(["fetched", "processed", "stale"]);
const DAY_MS = 86_400_000;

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

const errorText = (e: unknown) => (isAppError(e) ? `${e.data.code}: ${e.data.message}` : String(e));

function unchanged(ctx: ActionCtx, sourceId: Id<"sources">, headers?: Record<string, string>) {
  return ctx.runMutation(internal.ingestion.web.internal.markRecheck, {
    sourceId,
    outcome: "unchanged",
    etag: headers?.etag,
    lastModifiedHeader: headers?.["last-modified"],
  });
}

function recheckFailed(ctx: ActionCtx, sourceId: Id<"sources">, error: string) {
  return ctx.runMutation(internal.ingestion.web.internal.markRecheck, { sourceId, outcome: "error", error });
}

/** Saves a re-fetched page only when its content changed; otherwise just notes it unchanged. */
async function saveIfChanged(ctx: ActionCtx, fc: FetchContext, r: FetchResult): Promise<string> {
  if (fc.source.contentHash && hashOfResult(r) === fc.source.contentHash) {
    await unchanged(ctx, fc.source.id, r.headers);
    return "unchanged_hash";
  }
  await save(ctx, fc, r);
  return "changed";
}

/** A page read through Firecrawl is re-rendered only when our copy is older than crawl.renderRecheckDays. */
const renderDue = (fc: FetchContext) => !fc.source.fetchedAt || Date.now() - fc.source.fetchedAt > fc.settings.renderRecheckDays * DAY_MS;

/**
 * M04.10 re-check of a page we hold, cheapest signal first:
 *  1. discovery listed it this run with a lastmod no newer than our copy → unchanged, no request;
 *  2. conditional GET → 304 unchanged, 404/410 removed;
 *  3. same content hash → unchanged (nothing re-processed downstream).
 * Rendered pages (site memo or this page escalated before) can't be judged from tier 1, so they
 * are re-rendered only when due: an unchanged site costs no Firecrawl calls week to week.
 * A failed check keeps the old content (outcome "error").
 */
async function recheckPage(ctx: ActionCtx, fc: FetchContext, c: ReturnType<typeof makeCrawler>, args: JobArgs): Promise<string> {
  const s = fc.source;
  if (s.listedThisRun && s.lastmod && s.fetchedAt && s.lastmod <= s.fetchedAt) {
    await unchanged(ctx, s.id);
    return "unchanged_lastmod";
  }
  try {
    if (s.wp && fc.profile.wpRestApi) return await saveIfChanged(ctx, fc, await fetchViaWordPress(ctx, fc));
    const r = await fetchTier1(ctx, c, s.url, s.pageType, { etag: s.etag, lastModified: s.lastModifiedHeader });
    if (r.status === 304) {
      await unchanged(ctx, s.id, r.headers);
      return "unchanged_304";
    }
    if (r.status === 404 || r.status === 410) {
      await ctx.runMutation(internal.ingestion.web.internal.markFetchResult, { sourceId: s.id, status: "skipped", skipReason: "removed", httpStatus: r.status, fetchTier: 1 });
      return "removed";
    }
    const rendered = fc.profile.renderRequired || (s.fetchTier ?? 1) >= 2;
    if (rendered || r.escalate) {
      if (renderDue(fc) && firecrawlConfigured()) {
        await ctx.runMutation(internal.ingestion.web.internal.escalate, { workflowId: args.workflowId, sourceId: s.id, crawlRunId: args.crawlRunId, tier: 2, recheck: true });
        return "tier2";
      }
      if (rendered && r.status < 400) {
        await unchanged(ctx, s.id);
        return "unchanged_not_due";
      }
      // A page tier 1 used to read is now blocked or thin: keep our copy, flag the run.
      await recheckFailed(ctx, s.id, r.quality.reasons.join(", ") || `HTTP ${r.status}`);
      return "error";
    }
    if (r.status < 400) return await saveIfChanged(ctx, fc, r);
    await recheckFailed(ctx, s.id, `HTTP ${r.status}`);
    return "error";
  } catch (e) {
    await recheckFailed(ctx, s.id, errorText(e));
    if (isAppError(e) && isRetryable(e)) throw e;
    return "error";
  }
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
  handler: retryable(async (ctx, args: JobArgs): Promise<string> => {
    const { sourceId, crawlRunId, workflowId } = args;
    const fc: FetchContext | null = await ctx.runQuery(internal.ingestion.web.internal.getFetchContext, { sourceId, crawlRunId });
    if (!fc) return "skip";
    const recheck = Boolean(args.recheck) && HELD.has(fc.source.status);
    if (!recheck && !PENDING.has(fc.source.status)) return "skip";
    const c = makeCrawler(fc.domain, fc.origin, fc.profile.robotsTxt, fc.settings.perDomainRps, fc.profile.crawlDelaySec);
    if (!c.robots.isAllowed(fc.source.url)) {
      await ctx.runMutation(internal.ingestion.web.internal.markFetchResult, { sourceId, status: "skipped", skipReason: "robots" });
      return "robots";
    }
    if (recheck) return await recheckPage(ctx, fc, c, args);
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
  handler: retryable(async (ctx, args: JobArgs & { tier: 2 | 3 }): Promise<string> => {
    const { sourceId, crawlRunId, workflowId, tier } = args;
    const fc: FetchContext | null = await ctx.runQuery(internal.ingestion.web.internal.getFetchContext, { sourceId, crawlRunId });
    if (!fc) return "skip";
    const recheck = Boolean(args.recheck) && HELD.has(fc.source.status);
    if (!recheck && !PENDING.has(fc.source.status)) return "skip";
    if (recheck) {
      // Re-render of a page we hold: replace it only if the content changed; a failure keeps it.
      try {
        const r = await fetchRendered(ctx, fc.source.url, tier, fc.source.pageType);
        if (r.status === 404 || r.status === 410) {
          await ctx.runMutation(internal.ingestion.web.internal.markFetchResult, { sourceId, status: "skipped", skipReason: "removed", httpStatus: r.status, fetchTier: tier });
          return "removed";
        }
        if (r.ok || (r.status < 400 && r.quality.textChars > 0)) return await saveIfChanged(ctx, fc, r);
        await recheckFailed(ctx, sourceId, r.quality.reasons.join(", ") || `HTTP ${r.status}`);
        return "error";
      } catch (e) {
        await recheckFailed(ctx, sourceId, errorText(e));
        if (isAppError(e) && isRetryable(e)) throw e;
        return "error";
      }
    }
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
