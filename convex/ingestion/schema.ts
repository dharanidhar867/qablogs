import { defineTable } from "convex/server";
import { v } from "convex/values";

/** M04 Website Ingestion tables (sources is shared with M05). Composed into convex/schema.ts. */

export const sourceStatusValidator = v.union(
  v.literal("discovered"),
  v.literal("selected"),
  v.literal("skipped"),
  v.literal("fetching"),
  v.literal("fetched"),
  v.literal("fetch_failed"),
  v.literal("processed"),
  v.literal("stale"),
);

export const crawlRunStatusValidator = v.union(
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
);

export const crawlStatsValidator = v.object({
  discovered: v.number(),
  selected: v.number(),
  fetched: v.number(),
  failed: v.number(),
  tier2: v.number(),
  tier3: v.number(),
  unchanged: v.number(),
  /** Refresh runs (M04.10): pages new to us, changed since last read, and gone (404/410). */
  added: v.optional(v.number()),
  changed: v.optional(v.number()),
  removed: v.optional(v.number()),
});

/** What the last crawl run found for a page (M04.10); M06.10 re-processes "new" and "changed". */
export const refreshOutcomeValidator = v.union(
  v.literal("new"),
  v.literal("changed"),
  v.literal("unchanged"),
  v.literal("removed"),
  v.literal("error"),
);

export const ingestionTables = {
  /**
   * One ingestion run of a site. Stage and progress live in the M02 run registry
   * (`workflowRuns`, entity `crawlRuns/<id>`); this row keeps the outcome and counts.
   */
  crawlRuns: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    mode: v.union(v.literal("initial"), v.literal("refresh")),
    status: crawlRunStatusValidator,
    stats: crawlStatsValidator,
    /** How discovery found URLs: sitemap | wordpress | shopify | feed | firecrawl_map | bfs (comma-joined). */
    discoveryMethods: v.optional(v.array(v.string())),
    workflowId: v.optional(v.string()),
    lastError: v.optional(v.string()),
    startedBy: v.optional(v.id("users")),
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
  }).index("by_site_started", ["siteId", "startedAt"]),

  /** Per-site crawl memory: robots, sitemaps, platform, and whether pages need rendering. */
  siteCrawlProfile: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    origin: v.string(),
    robotsTxt: v.optional(v.string()),
    crawlDelaySec: v.optional(v.number()),
    sitemapUrls: v.array(v.string()),
    feedUrls: v.array(v.string()),
    /** wordpress | shopify | webflow | nextjs | wix | squarespace | spa | unknown */
    platform: v.string(),
    /** WordPress REST API answers at /wp-json/ (content shortcut, no scraping). */
    wpRestApi: v.boolean(),
    renderRequired: v.boolean(),
    /** robots.txt disallows the whole site for our bot. */
    blocked: v.boolean(),
    tier1Failures: v.number(),
    tier1Attempts: v.number(),
    updatedAt: v.number(),
  }).index("by_site", ["siteId"]),

  /** A page, document or owner note: the unit the Brain (M06) reads. */
  sources: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    kind: v.union(v.literal("page"), v.literal("document"), v.literal("owner_input")),
    url: v.optional(v.string()),
    canonicalUrl: v.optional(v.string()),
    fileStorageId: v.optional(v.id("_storage")),
    fileName: v.optional(v.string()),
    /** home | about | service | product | category | location | blog_post | ... | document | unknown */
    pageType: v.string(),
    /** How the type was decided: rule | llm | default. */
    pageTypeBy: v.optional(v.string()),
    /** Selection priority (higher first); also trust: owner_input > document > page. */
    priority: v.number(),
    status: sourceStatusValidator,
    /** Why a source was skipped: budget | excluded_type | robots | inventory_only | removed | offsite. */
    skipReason: v.optional(v.string()),
    /** Where discovery found it, and the title it gave (sitemap/feed/API), for classification and inventory. */
    discoveredVia: v.optional(v.string()),
    discoveredTitle: v.optional(v.string()),
    /** WordPress REST object, when the site has the API: content comes from it instead of scraping. */
    wp: v.optional(v.object({ type: v.union(v.literal("post"), v.literal("page")), id: v.number() })),
    fetchTier: v.optional(v.number()),
    httpStatus: v.optional(v.number()),
    title: v.optional(v.string()),
    metaDescription: v.optional(v.string()),
    h1: v.optional(v.string()),
    headings: v.optional(v.array(v.string())),
    wordCount: v.optional(v.number()),
    language: v.optional(v.string()),
    publishedAt: v.optional(v.number()),
    lastmod: v.optional(v.number()),
    markdownStorageId: v.optional(v.id("_storage")),
    rawHtmlStorageId: v.optional(v.id("_storage")),
    /** When the raw HTML is deleted (crawl.rawHtmlRetentionDays). */
    rawHtmlExpiresAt: v.optional(v.number()),
    /** Same-origin links found on the page (bounded). */
    internalLinks: v.optional(v.array(v.string())),
    quality: v.optional(v.object({ textChars: v.number(), textHtmlRatio: v.number(), reasons: v.array(v.string()) })),
    contentHash: v.optional(v.string()),
    etag: v.optional(v.string()),
    lastModifiedHeader: v.optional(v.string()),
    fetchedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    /** The crawl run that last selected this source. */
    crawlRunId: v.optional(v.id("crawlRuns")),
    /** When discovery last listed this URL (sitemap, API, feed…); older than the run = no longer listed. */
    lastSeenAt: v.optional(v.number()),
    /** Result of the latest crawl run for this page (M04.10). An error on a re-check keeps the old content. */
    refreshOutcome: v.optional(refreshOutcomeValidator),
    workflowId: v.optional(v.string()),
    /** M05.5 owner notes: the text as written (also stored as Markdown for M06). */
    noteText: v.optional(v.string()),
    /** M05 documents. */
    docMeta: v.optional(
      v.object({
        mimeType: v.string(),
        bytes: v.number(),
        pages: v.optional(v.number()),
        parser: v.string(),
        parts: v.optional(v.number()),
      }),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_site_status", ["siteId", "status"])
    .index("by_site_url", ["siteId", "url"])
    .index("by_site_type", ["siteId", "pageType"])
    .index("by_site_run", ["siteId", "crawlRunId"])
    .index("by_rawHtmlExpiresAt", ["rawHtmlExpiresAt"]),
};
