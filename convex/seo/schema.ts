import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * M07 Search Intelligence tables. Composed into convex/schema.ts.
 *
 * `keywordCache` and `serpSnapshots` are GLOBAL (no orgId): keyword and SERP data are market data,
 * not client data, so every client in the same location/language shares them and repeat runs cost
 * less. Everything else is tenant data.
 *
 * The GSC tables (`gscQueryAgg`, `gscPageDaily`, `gscSignals`) arrive with M07.3/M07.4, which wait
 * for the Google integration (phase 2).
 */

export const seoRunStatusValidator = v.union(v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("cancelled"));
export const seoRunTriggerValidator = v.union(v.literal("onboarding"), v.literal("monthly"), v.literal("manual"));

export const keywordSourceValidator = v.union(
  v.literal("profile_seed"),
  v.literal("llm_seed"),
  v.literal("gsc"),
  v.literal("competitor"),
  v.literal("expansion"),
);

export const clusterStatusValidator = v.union(v.literal("active"), v.literal("used"), v.literal("archived"));

export const seoTables = {
  /**
   * One keyword-research run of a site. Stage and progress live in the M02 run registry
   * (`workflowRuns`, entity `seoRuns/<id>`); this row keeps the outcome, counts and cost.
   */
  seoRuns: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    trigger: seoRunTriggerValidator,
    status: seoRunStatusValidator,
    /** Last stage reached (mirrors the registry, kept for history once the registry row is old). */
    stage: v.string(),
    /** Counts per stage, e.g. seeds, expanded, kept, clusters, cacheHits, cacheMisses. */
    stats: v.record(v.string(), v.number()),
    /** DataForSEO + LLM spend of this run, in USD. */
    costUsd: v.number(),
    /** Highest keyword difficulty the site can realistically win (M07.7 strength); set from that stage on. */
    kdCeiling: v.optional(v.number()),
    workflowId: v.optional(v.string()),
    lastError: v.optional(v.string()),
    startedBy: v.optional(v.id("users")),
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
  }).index("by_site_started", ["siteId", "startedAt"]),

  /** GLOBAL keyword metrics, keyed by (keyword, location, language); TTL `seo.keywordCacheTtlDays`. */
  keywordCache: defineTable({
    keyword: v.string(),
    locationCode: v.number(),
    language: v.string(),
    /** Monthly searches; unset when only KD or intent has been fetched. */
    volume: v.optional(v.number()),
    cpc: v.optional(v.number()),
    /** Keyword difficulty 0–100. */
    kd: v.optional(v.number()),
    intent: v.optional(v.string()),
    /** Monthly search volumes, oldest first (seasonality). */
    trend: v.optional(v.array(v.number())),
    /** Fields DataForSEO was asked for and had no value ("kd", "intent"); not asked again until the row expires. */
    noData: v.optional(v.array(v.string())),
    fetchedAt: v.number(),
  }).index("by_key", ["keyword", "locationCode", "language"]),

  /** GLOBAL Google top-10 snapshots for clustering and briefs; TTL `seo.serpCacheTtlDays`. */
  serpSnapshots: defineTable({
    keyword: v.string(),
    locationCode: v.number(),
    language: v.string(),
    organic: v.array(v.object({ rank: v.number(), url: v.string(), domain: v.string(), title: v.string() })),
    /** People Also Ask questions. */
    paa: v.array(v.string()),
    features: v.array(v.string()),
    fetchedAt: v.number(),
  }).index("by_key", ["keyword", "locationCode", "language"]),

  /** A keyword considered for a site, where it came from, and whether it was kept. */
  siteKeywords: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    keyword: v.string(),
    source: keywordSourceValidator,
    /** This run's metrics (a snapshot: later stages read them here, not from the global cache). */
    volume: v.optional(v.number()),
    kd: v.optional(v.number()),
    cpc: v.optional(v.number()),
    /** 0–1, from the relevance check. */
    relevance: v.optional(v.number()),
    intent: v.optional(v.string()),
    funnel: v.optional(v.string()),
    /** This run's Google top 10 (normalised URLs) when the keyword was shortlisted; [] when there was none. */
    serpUrls: v.optional(v.array(v.string())),
    clusterId: v.optional(v.id("clusters")),
    excluded: v.boolean(),
    excludeReason: v.optional(v.string()),
    runId: v.id("seoRuns"),
  })
    .index("by_site_keyword", ["siteId", "keyword"])
    .index("by_site_cluster", ["siteId", "clusterId"])
    .index("by_run", ["runId"]),

  /** A topic the site can win: keywords Google treats as one, with its score inputs and score. */
  clusters: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    name: v.string(),
    primaryKeyword: v.string(),
    /** At most `seo.clusterMaxKeywords` (50), highest volume first. */
    keywords: v.array(v.string()),
    /** How it formed (M07.8): around a keyword with SERP data, or by embedding among keywords without. */
    method: v.union(v.literal("serp"), v.literal("embedding")),
    /** Raw inputs, so a scoring change can re-score without new API calls. Set by scoring (M07.9). */
    inputs: v.optional(v.object({
      volume: v.number(),
      kd: v.number(),
      trafficPotential: v.number(),
      relevance: v.number(),
      intentValue: v.number(),
      winnability: v.number(),
      freshness: v.number(),
    })),
    /** 0–100. Set by scoring (M07.9). */
    score: v.optional(v.number()),
    pillar: v.optional(v.string()),
    /** An existing page already targeting this cluster. */
    coveredByUrl: v.optional(v.string()),
    runId: v.id("seoRuns"),
    status: clusterStatusValidator,
  })
    .index("by_site_score", ["siteId", "score"])
    .index("by_site_status", ["siteId", "status"])
    .index("by_site_run", ["siteId", "runId"]),
};
