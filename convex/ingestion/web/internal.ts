import { vResultValidator, vWorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import { internal } from "../../_generated/api";
import { startBrainBuild } from "../../brain/start";
import type { Doc, Id } from "../../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../../_generated/server";
import { appError } from "../../lib/errors";
import { getSetting } from "../../lib/settings";
import { crawlLimitConfig } from "../../limits";
import { extendFanOut, fanOut } from "../../ops/fanout";
import { readableError } from "../../ops/runs";
import { applySiteTransition } from "../../sites/internal";

/**
 * M04 internal queries/mutations for the ingestion actions and workflow. Actions never write in
 * loops; they call these with batches (CONVENTIONS §3).
 */

const BATCH = 300;
/** Same-origin links kept per page. */
const MAX_LINKS = 300;

// ---------------------------------------------------------------- context

export const getRunContext = internalQuery({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: async (ctx, { crawlRunId }) => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) throw appError("NOT_FOUND", "Crawl run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const org = await ctx.db.get(run.orgId);
    const scope = { siteId: site._id, orgId: run.orgId, plan: org?.plan };
    const profile = await ctx.db
      .query("siteCrawlProfile")
      .withIndex("by_site", (q) => q.eq("siteId", site._id))
      .unique();
    return {
      crawlRunId,
      mode: run.mode,
      orgId: run.orgId,
      siteId: site._id,
      domain: site.domain,
      origin: profile?.origin ?? site.canonicalOrigin ?? `https://${site.domain}`,
      language: site.locale.language,
      profile: profile
        ? {
            robotsTxt: profile.robotsTxt ?? null,
            crawlDelaySec: profile.crawlDelaySec ?? null,
            sitemapUrls: profile.sitemapUrls,
            feedUrls: profile.feedUrls,
            platform: profile.platform,
            wpRestApi: profile.wpRestApi,
            renderRequired: profile.renderRequired,
          }
        : null,
      settings: {
        perDomainRps: await getSetting(ctx, "crawl.perDomainRps", scope),
        pageBudget: await getSetting(ctx, "crawl.pageBudget", scope),
        maxDiscovery: await getSetting(ctx, "crawl.maxDiscovery", scope),
        blogPostsWithBody: await getSetting(ctx, "crawl.blogPostsWithBody", scope),
        llmClassifyMax: await getSetting(ctx, "crawl.llmClassifyMax", scope),
        bfsMaxPages: await getSetting(ctx, "crawl.bfsMaxPages", scope),
        tier3Enabled: await getSetting(ctx, "crawl.tier3Enabled", scope),
        rawHtmlRetentionDays: await getSetting(ctx, "crawl.rawHtmlRetentionDays", scope),
      },
    };
  },
});
export type RunContext = {
  crawlRunId: Id<"crawlRuns">;
  mode: "initial" | "refresh";
  orgId: Id<"organizations">;
  siteId: Id<"sites">;
  domain: string;
  origin: string;
  language: string;
  profile: {
    robotsTxt: string | null;
    crawlDelaySec: number | null;
    sitemapUrls: string[];
    feedUrls: string[];
    platform: string;
    wpRestApi: boolean;
    renderRequired: boolean;
  } | null;
  settings: {
    perDomainRps: number;
    pageBudget: number;
    maxDiscovery: number;
    blogPostsWithBody: number;
    llmClassifyMax: number;
    bfsMaxPages: number;
    tier3Enabled: boolean;
    rawHtmlRetentionDays: number;
  };
};

// ---------------------------------------------------------------- preflight

export const saveProfile = internalMutation({
  args: {
    crawlRunId: v.id("crawlRuns"),
    origin: v.string(),
    robotsTxt: v.optional(v.string()),
    crawlDelaySec: v.optional(v.number()),
    sitemapUrls: v.array(v.string()),
    feedUrls: v.array(v.string()),
    platform: v.string(),
    wpRestApi: v.boolean(),
    renderRequired: v.boolean(),
    blocked: v.boolean(),
  },
  handler: async (ctx, { crawlRunId, ...p }): Promise<void> => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) return;
    const existing = await ctx.db
      .query("siteCrawlProfile")
      .withIndex("by_site", (q) => q.eq("siteId", run.siteId))
      .unique();
    const now = Date.now();
    if (existing) {
      // Keep the domain memo across runs: once a site needs rendering, it still does.
      await ctx.db.patch(existing._id, { ...p, renderRequired: existing.renderRequired || p.renderRequired, updatedAt: now });
    } else {
      await ctx.db.insert("siteCrawlProfile", { orgId: run.orgId, siteId: run.siteId, ...p, tier1Failures: 0, tier1Attempts: 0, updatedAt: now });
    }
    await ctx.db.patch(run.siteId, { platform: p.platform, updatedAt: now });
  },
});

// ---------------------------------------------------------------- discovery

const discoveredItem = v.object({
  url: v.string(),
  via: v.string(),
  title: v.optional(v.string()),
  lastmod: v.optional(v.number()),
  publishedAt: v.optional(v.number()),
  pageType: v.optional(v.string()),
  pageTypeBy: v.optional(v.string()),
  wp: v.optional(v.object({ type: v.union(v.literal("post"), v.literal("page")), id: v.number() })),
});

/** Insert or refresh discovered URLs (≤ BATCH per call). Fetched pages keep their status. */
export const upsertDiscovered = internalMutation({
  args: { crawlRunId: v.id("crawlRuns"), items: v.array(discoveredItem) },
  handler: async (ctx, { crawlRunId, items }): Promise<number> => {
    if (items.length > BATCH) throw appError("INVALID_ARGUMENT", `At most ${BATCH} per batch`);
    const run = await ctx.db.get(crawlRunId);
    if (!run) throw appError("NOT_FOUND", "Crawl run not found");
    const now = Date.now();
    let inserted = 0;
    for (const item of items) {
      const existing = await ctx.db
        .query("sources")
        .withIndex("by_site_url", (q) => q.eq("siteId", run.siteId).eq("url", item.url))
        .first();
      if (existing) {
        const keep = existing.status === "fetched" || existing.status === "processed" || existing.status === "stale";
        await ctx.db.patch(existing._id, {
          crawlRunId,
          discoveredVia: existing.discoveredVia ?? item.via,
          discoveredTitle: item.title ?? existing.discoveredTitle,
          // This listing's lastmod, even when absent: refresh skips a page on lastmod alone, so a
          // date the sitemap no longer gives must not be trusted (M04.10).
          lastmod: item.lastmod,
          publishedAt: item.publishedAt ?? existing.publishedAt,
          wp: item.wp ?? existing.wp,
          ...(item.pageType && existing.pageTypeBy !== "llm" ? { pageType: item.pageType, pageTypeBy: item.pageTypeBy } : {}),
          ...(keep ? {} : { status: "discovered" as const, skipReason: undefined }),
          lastSeenAt: now,
          refreshOutcome: undefined,
          updatedAt: now,
        });
      } else {
        await ctx.db.insert("sources", {
          orgId: run.orgId,
          siteId: run.siteId,
          kind: "page",
          url: item.url,
          pageType: item.pageType ?? "unknown",
          pageTypeBy: item.pageType ? (item.pageTypeBy ?? "rule") : undefined,
          priority: 1,
          status: "discovered",
          discoveredVia: item.via,
          discoveredTitle: item.title,
          lastmod: item.lastmod,
          publishedAt: item.publishedAt,
          wp: item.wp,
          crawlRunId,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });
        inserted++;
      }
    }
    return inserted;
  },
});

export const setRunInfo = internalMutation({
  args: { crawlRunId: v.id("crawlRuns"), discovered: v.optional(v.number()), selected: v.optional(v.number()), discoveryMethods: v.optional(v.array(v.string())) },
  handler: async (ctx, { crawlRunId, discovered, selected, discoveryMethods }): Promise<void> => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) return;
    await ctx.db.patch(crawlRunId, {
      stats: { ...run.stats, ...(discovered !== undefined ? { discovered } : {}), ...(selected !== undefined ? { selected } : {}) },
      ...(discoveryMethods ? { discoveryMethods } : {}),
    });
  },
});

/** Statuses of a page whose content we hold. */
const HELD = ["fetched", "processed", "stale"] as const;

/**
 * Refresh runs (M04.10): pages we hold that discovery didn't list this time join the run too, so
 * they are re-checked. Only a 404/410 removes a page; a sitemap that got shorter never does.
 */
export const adoptHeldPages = internalMutation({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: async (ctx, { crawlRunId }): Promise<{ held: number; adopted: number }> => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) throw appError("NOT_FOUND", "Crawl run not found");
    let held = 0;
    let adopted = 0;
    for (const status of HELD) {
      const rows = await ctx.db
        .query("sources")
        .withIndex("by_site_status", (q) => q.eq("siteId", run.siteId).eq("status", status))
        .take(5_000);
      for (const s of rows) {
        if (s.kind !== "page" || !s.url) continue;
        held++;
        if (s.crawlRunId === crawlRunId) continue;
        await ctx.db.patch(s._id, { crawlRunId, refreshOutcome: undefined, updatedAt: Date.now() });
        adopted++;
      }
    }
    return { held, adopted };
  },
});

// ---------------------------------------------------------------- classification

export const listUnclassified = internalQuery({
  args: { siteId: v.id("sites"), crawlRunId: v.id("crawlRuns"), limit: v.number() },
  handler: async (ctx, { siteId, crawlRunId, limit }) => {
    const rows = await ctx.db
      .query("sources")
      .withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("pageType", "unknown"))
      .take(Math.min(limit, 2_000));
    return rows.filter((r) => r.crawlRunId === crawlRunId && r.url).map((r) => ({ id: r._id, url: r.url!, title: r.discoveredTitle ?? null }));
  },
});

export const setPageTypes = internalMutation({
  args: { items: v.array(v.object({ id: v.id("sources"), pageType: v.string(), by: v.string() })) },
  handler: async (ctx, { items }): Promise<void> => {
    if (items.length > BATCH) throw appError("INVALID_ARGUMENT", `At most ${BATCH} per batch`);
    for (const { id, pageType, by } of items) await ctx.db.patch(id, { pageType, pageTypeBy: by, updatedAt: Date.now() });
  },
});

// ---------------------------------------------------------------- selection

export const listRunSources = internalQuery({
  args: { siteId: v.id("sites"), crawlRunId: v.id("crawlRuns"), cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, { siteId, crawlRunId, cursor, numItems }) => {
    const page = await ctx.db
      .query("sources")
      .withIndex("by_site_run", (q) => q.eq("siteId", siteId).eq("crawlRunId", crawlRunId))
      .paginate({ cursor, numItems: Math.min(numItems, 1_000) });
    return {
      isDone: page.isDone,
      continueCursor: page.continueCursor,
      page: page.page.map((s) => ({
        id: s._id,
        url: s.url ?? "",
        pageType: s.pageType,
        status: s.status,
        publishedAt: s.publishedAt ?? null,
        lastmod: s.lastmod ?? null,
      })),
    };
  },
});

export const applySelection = internalMutation({
  args: {
    decisions: v.array(
      v.object({
        id: v.id("sources"),
        selected: v.boolean(),
        reason: v.optional(v.union(v.literal("budget"), v.literal("excluded_type"), v.literal("robots"), v.literal("inventory_only"))),
      }),
    ),
  },
  handler: async (ctx, { decisions }): Promise<void> => {
    if (decisions.length > BATCH) throw appError("INVALID_ARGUMENT", `At most ${BATCH} per batch`);
    const now = Date.now();
    for (const d of decisions) {
      const s = await ctx.db.get(d.id);
      if (!s) continue;
      const done = s.status === "fetched" || s.status === "processed";
      if (d.selected) {
        if (!done) await ctx.db.patch(d.id, { status: "selected", skipReason: undefined, updatedAt: now });
      } else if (!done) {
        await ctx.db.patch(d.id, { status: "skipped", skipReason: d.reason, updatedAt: now });
      }
    }
  },
});

// ---------------------------------------------------------------- fetching

/** Fan out one crawlPool job per selected page, started at the domain's polite pace. */
export const enqueueFetches = internalMutation({
  args: { workflowId: v.string(), crawlRunId: v.id("crawlRuns") },
  handler: async (ctx, { workflowId, crawlRunId }): Promise<number> => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) throw appError("NOT_FOUND", "Crawl run not found");
    const selected = (
      await ctx.db
        .query("sources")
        .withIndex("by_site_status", (q) => q.eq("siteId", run.siteId).eq("status", "selected"))
        .take(1_000)
    ).filter((s) => s.crawlRunId === crawlRunId);
    // A refresh also re-checks every page we hold (conditional GET / hash: cheap when unchanged).
    const held =
      run.mode === "refresh"
        ? (
            await ctx.db
              .query("sources")
              .withIndex("by_site_run", (q) => q.eq("siteId", run.siteId).eq("crawlRunId", crawlRunId))
              .take(5_000)
          ).filter((s) => s.kind === "page" && (HELD as readonly string[]).includes(s.status))
        : [];
    const profile = await ctx.db
      .query("siteCrawlProfile")
      .withIndex("by_site", (q) => q.eq("siteId", run.siteId))
      .unique();
    const rps = await getSetting(ctx, "crawl.perDomainRps", { siteId: run.siteId, orgId: run.orgId });
    // Rendered sites go to Firecrawl, which doesn't hit the client's server from us: no stagger.
    const staggerMs = profile?.renderRequired ? 0 : crawlLimitConfig(rps, profile?.crawlDelaySec).period;
    await fanOut(ctx, {
      workflowId,
      name: "fetch",
      pool: "crawlPool",
      fn: internal.ingestion.web.fetch.page,
      items: [
        ...selected.map((s) => ({ sourceId: s._id, crawlRunId, workflowId })),
        ...held.map((s) => ({ sourceId: s._id, crawlRunId, workflowId, recheck: true })),
      ],
      orgId: run.orgId,
      progress: [25, 95],
      staggerMs,
    });
    return selected.length + held.length;
  },
});

export const getFetchContext = internalQuery({
  args: { sourceId: v.id("sources"), crawlRunId: v.optional(v.id("crawlRuns")) },
  handler: async (ctx, { sourceId, crawlRunId }) => {
    const s = await ctx.db.get(sourceId);
    if (!s || !s.url) return null;
    const run = crawlRunId ? await ctx.db.get(crawlRunId) : null;
    const site = await ctx.db.get(s.siteId);
    const profile = await ctx.db
      .query("siteCrawlProfile")
      .withIndex("by_site", (q) => q.eq("siteId", s.siteId))
      .unique();
    if (!site || !profile) return null;
    const scope = { siteId: s.siteId, orgId: s.orgId };
    return {
      source: {
        id: s._id,
        url: s.url,
        pageType: s.pageType,
        status: s.status,
        wp: s.wp ?? null,
        etag: s.etag ?? null,
        lastModifiedHeader: s.lastModifiedHeader ?? null,
        title: s.discoveredTitle ?? null,
        publishedAt: s.publishedAt ?? null,
        contentHash: s.contentHash ?? null,
        fetchedAt: s.fetchedAt ?? null,
        fetchTier: s.fetchTier ?? null,
        lastmod: s.lastmod ?? null,
        /** Discovery listed the URL during this run (so its lastmod is current). */
        listedThisRun: Boolean(run && s.lastSeenAt !== undefined && s.lastSeenAt >= run.startedAt),
      },
      siteId: s.siteId,
      domain: site.domain,
      origin: profile.origin,
      profile: {
        robotsTxt: profile.robotsTxt ?? null,
        crawlDelaySec: profile.crawlDelaySec ?? null,
        renderRequired: profile.renderRequired,
        wpRestApi: profile.wpRestApi,
      },
      settings: {
        perDomainRps: await getSetting(ctx, "crawl.perDomainRps", scope),
        tier3Enabled: await getSetting(ctx, "crawl.tier3Enabled", scope),
        rawHtmlRetentionDays: await getSetting(ctx, "crawl.rawHtmlRetentionDays", scope),
        renderRecheckDays: await getSetting(ctx, "crawl.renderRecheckDays", scope),
      },
    };
  },
});

/**
 * Domain memo (spec, architecture §4.5): if 3 of the first 5 tier-1 pages escalate, or later
 * at least 60% of them have, the domain is marked renderRequired and the remaining pages go
 * straight to tier 2.
 */
export const recordTier1 = internalMutation({
  args: { siteId: v.id("sites"), escalated: v.boolean() },
  handler: async (ctx, { siteId, escalated }): Promise<boolean> => {
    const p = await ctx.db
      .query("siteCrawlProfile")
      .withIndex("by_site", (q) => q.eq("siteId", siteId))
      .unique();
    if (!p) return false;
    const tier1Attempts = p.tier1Attempts + 1;
    const tier1Failures = p.tier1Failures + (escalated ? 1 : 0);
    const renderRequired =
      p.renderRequired || (tier1Attempts <= 5 && tier1Failures >= 3) || (tier1Attempts >= 5 && tier1Failures / tier1Attempts >= 0.6);
    await ctx.db.patch(p._id, { tier1Attempts, tier1Failures, renderRequired, updatedAt: Date.now() });
    return renderRequired;
  },
});

/** Hand a page to the Firecrawl pool (tier 2 or 3) as part of the same fan-out. */
export const escalate = internalMutation({
  args: {
    workflowId: v.string(),
    sourceId: v.id("sources"),
    crawlRunId: v.id("crawlRuns"),
    tier: v.union(v.literal(2), v.literal(3)),
    recheck: v.optional(v.boolean()),
  },
  handler: async (ctx, { workflowId, sourceId, crawlRunId, tier, recheck }): Promise<void> => {
    // A re-check keeps the page's status (and content) until the rendered copy is in.
    if (!recheck) await ctx.db.patch(sourceId, { status: "fetching", updatedAt: Date.now() });
    await extendFanOut(ctx, {
      workflowId,
      name: "fetch",
      pool: "firecrawlPool",
      fn: internal.ingestion.web.fetch.pageRendered,
      items: [{ sourceId, crawlRunId, workflowId, tier, ...(recheck ? { recheck } : {}) }],
    });
  },
});

export const saveFetched = internalMutation({
  args: {
    sourceId: v.id("sources"),
    fetchTier: v.number(),
    httpStatus: v.number(),
    canonicalUrl: v.optional(v.string()),
    title: v.optional(v.string()),
    metaDescription: v.optional(v.string()),
    h1: v.optional(v.string()),
    headings: v.array(v.string()),
    wordCount: v.number(),
    language: v.optional(v.string()),
    publishedAt: v.optional(v.number()),
    lastmod: v.optional(v.number()),
    markdownStorageId: v.id("_storage"),
    rawHtmlStorageId: v.optional(v.id("_storage")),
    rawHtmlRetentionDays: v.optional(v.number()),
    internalLinks: v.array(v.string()),
    quality: v.object({ textChars: v.number(), textHtmlRatio: v.number(), reasons: v.array(v.string()) }),
    contentHash: v.string(),
    etag: v.optional(v.string()),
    lastModifiedHeader: v.optional(v.string()),
  },
  handler: async (ctx, { sourceId, rawHtmlRetentionDays, ...f }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) {
      // Source deleted meanwhile: don't leak the stored files.
      await ctx.storage.delete(f.markdownStorageId);
      if (f.rawHtmlStorageId) await ctx.storage.delete(f.rawHtmlStorageId);
      return;
    }
    const now = Date.now();
    const held = (HELD as readonly string[]).includes(s.status);
    if (held && s.contentHash === f.contentHash) {
      // Same content: keep the page as it is (no re-processing), only note the new validators.
      await ctx.storage.delete(f.markdownStorageId);
      if (f.rawHtmlStorageId) await ctx.storage.delete(f.rawHtmlStorageId);
      await ctx.db.patch(sourceId, { etag: f.etag, lastModifiedHeader: f.lastModifiedHeader, refreshOutcome: "unchanged", lastError: undefined, updatedAt: now });
      return;
    }
    // A retried job replaces the previous files.
    if (s.markdownStorageId && s.markdownStorageId !== f.markdownStorageId) await ctx.storage.delete(s.markdownStorageId);
    if (s.rawHtmlStorageId && s.rawHtmlStorageId !== f.rawHtmlStorageId) await ctx.storage.delete(s.rawHtmlStorageId);
    await ctx.db.patch(sourceId, {
      refreshOutcome: held || s.contentHash ? "changed" : "new",
      ...f,
      internalLinks: f.internalLinks.slice(0, MAX_LINKS),
      title: f.title ?? s.discoveredTitle,
      publishedAt: f.publishedAt ?? s.publishedAt,
      rawHtmlExpiresAt: f.rawHtmlStorageId ? now + (rawHtmlRetentionDays ?? 30) * 86_400_000 : undefined,
      status: "fetched",
      lastError: undefined,
      fetchedAt: now,
      updatedAt: now,
    });
  },
});

export const markFetchResult = internalMutation({
  args: {
    sourceId: v.id("sources"),
    status: v.union(v.literal("fetch_failed"), v.literal("skipped")),
    error: v.optional(v.string()),
    skipReason: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    fetchTier: v.optional(v.number()),
  },
  handler: async (ctx, { sourceId, status, error, skipReason, httpStatus, fetchTier }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) return;
    await ctx.db.patch(sourceId, {
      status,
      lastError: error?.slice(0, 500),
      skipReason,
      httpStatus,
      fetchTier,
      refreshOutcome: skipReason === "removed" ? "removed" : status === "fetch_failed" ? "error" : undefined,
      updatedAt: Date.now(),
    });
  },
});

/**
 * A re-checked page (M04.10) that we keep as it is: unchanged (304, same hash, or not due for a
 * re-render), or a failed check, which keeps the old content and records the error.
 */
export const markRecheck = internalMutation({
  args: {
    sourceId: v.id("sources"),
    outcome: v.union(v.literal("unchanged"), v.literal("error")),
    etag: v.optional(v.string()),
    lastModifiedHeader: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { sourceId, outcome, etag, lastModifiedHeader, error }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) return;
    await ctx.db.patch(sourceId, {
      refreshOutcome: outcome,
      ...(etag ? { etag } : {}),
      ...(lastModifiedHeader ? { lastModifiedHeader } : {}),
      lastError: outcome === "error" ? error?.slice(0, 500) : undefined,
      updatedAt: Date.now(),
    });
  },
});

// ---------------------------------------------------------------- finish

async function countRun(ctx: MutationCtx, run: Doc<"crawlRuns">) {
  const stats = { ...run.stats, fetched: 0, failed: 0, tier2: 0, tier3: 0, unchanged: 0, added: 0, changed: 0, removed: 0 };
  let attempted = 0;
  for await (const s of ctx.db.query("sources").withIndex("by_site_run", (q) => q.eq("siteId", run.siteId).eq("crawlRunId", run._id))) {
    const held = (HELD as readonly string[]).includes(s.status);
    // A failed re-check keeps the old content but counts as a failure of this run.
    const recheckFailed = held && s.refreshOutcome === "error";
    if (held && !recheckFailed) {
      stats.fetched++;
      if (s.fetchTier === 2) stats.tier2++;
      if (s.fetchTier === 3) stats.tier3++;
    }
    if (s.status === "fetch_failed" || recheckFailed) stats.failed++;
    if (held || s.status === "fetch_failed" || s.status === "selected" || s.status === "fetching") attempted++;
    if (s.refreshOutcome === "unchanged") stats.unchanged++;
    if (s.refreshOutcome === "new") stats.added++;
    if (s.refreshOutcome === "changed") stats.changed++;
    if (s.refreshOutcome === "removed") stats.removed++;
  }
  return { stats, attempted };
}

/** Record final counts. Returns them; the workflow fails the run if more than half failed. */
export const finishRun = internalMutation({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: async (ctx, { crawlRunId }): Promise<{ fetched: number; failed: number; attempted: number }> => {
    const run = await ctx.db.get(crawlRunId);
    if (!run) throw appError("NOT_FOUND", "Crawl run not found");
    const { stats, attempted } = await countRun(ctx, run);
    await ctx.db.patch(crawlRunId, { stats });
    return { fetched: stats.fetched, failed: stats.failed, attempted };
  },
});

/** The siteIngestion workflow's completion handler (via startWorkflow's onComplete). */
export const onIngestionComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ crawlRunId: v.id("crawlRuns") }) },
  handler: async (ctx, { result, context }): Promise<void> => {
    const run = await ctx.db.get(context.crawlRunId);
    if (!run || run.status !== "running") return;
    const now = Date.now();
    if (result.kind === "success") {
      await ctx.db.patch(run._id, { status: "completed", endedAt: now });
      // The site stays `ingesting` until M06 drafts the profile (ingesting → brain_review).
      if (run.mode === "initial") {
        const site = await ctx.db.get(run.siteId);
        if (site?.status === "ingesting") await startBrainBuild(ctx, site);
      }
      // A refresh leaves new/changed pages `fetched` and gone ones `skipped: removed`, each with its
      // refreshOutcome; brainBuild (refresh mode, M06.10) processes them and applies the profile rules.
      if (run.mode === "refresh") {
        const site = await ctx.db.get(run.siteId);
        if (site?.status === "active") await startBrainBuild(ctx, site, { mode: "refresh", crawlRunId: run._id });
      }
      return;
    }
    const { stats } = await countRun(ctx, run);
    await ctx.db.patch(run._id, {
      status: result.kind === "failed" ? "failed" : "cancelled",
      lastError: result.kind === "failed" ? readableError(result.error).slice(0, 1_000) : "Cancelled by staff",
      stats,
      endedAt: now,
    });
    if (run.mode === "initial") {
      const site = await ctx.db.get(run.siteId);
      if (site?.status === "ingesting") await applySiteTransition(ctx, run.siteId, "ingest_failed");
    }
  },
});

/** Daily: delete raw HTML older than crawl.rawHtmlRetentionDays (markdown is kept). */
export const cleanupRawHtml = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const due = await ctx.db
      .query("sources")
      .withIndex("by_rawHtmlExpiresAt", (q) => q.gt("rawHtmlExpiresAt", 0).lt("rawHtmlExpiresAt", Date.now()))
      .take(200);
    for (const s of due) {
      if (s.rawHtmlStorageId) await ctx.storage.delete(s.rawHtmlStorageId);
      await ctx.db.patch(s._id, { rawHtmlStorageId: undefined, rawHtmlExpiresAt: undefined });
    }
    if (due.length === 200) await ctx.scheduler.runAfter(0, internal.ingestion.web.internal.cleanupRawHtml, {});
    return due.length;
  },
});

/** What getFetchContext returns (declared so action files avoid circular type inference). */
export type FetchContext = {
  source: {
    id: Id<"sources">;
    url: string;
    pageType: string;
    status: string;
    wp: { type: "post" | "page"; id: number } | null;
    etag: string | null;
    lastModifiedHeader: string | null;
    title: string | null;
    publishedAt: number | null;
    contentHash: string | null;
    fetchedAt: number | null;
    fetchTier: number | null;
    lastmod: number | null;
    listedThisRun: boolean;
  };
  siteId: Id<"sites">;
  domain: string;
  origin: string;
  profile: { robotsTxt: string | null; crawlDelaySec: number | null; renderRequired: boolean; wpRestApi: boolean };
  settings: { perDomainRps: number; tier3Enabled: boolean; rawHtmlRetentionDays: number; renderRecheckDays: number };
};
