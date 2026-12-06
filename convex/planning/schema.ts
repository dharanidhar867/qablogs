import { defineTable } from "convex/server";
import { v } from "convex/values";
import { EMBEDDING_DIMENSIONS } from "../brain/schema";

/**
 * M08 Topic Planning tables. Composed into convex/schema.ts.
 *
 * Differences from the spec sketch:
 * - `topics.dedupeEmbedding` is optional (set by the dedupe guard, M08.3) and goes with
 *   `embeddingModel` and `vectorKey` ("<siteId>|<model>", see brain/keys.ts): vector filters can't
 *   AND two fields, and the key keeps the site and the model together, as the brain's indexes do.
 * - `calendarSlots.postId` is a string until the posts table arrives (M10.1).
 * - `planningRuns.status` is a union, like `seoRuns`, with `lastError`, `endedAt` and `costUsd`.
 */

export const planningReasonValidator = v.union(
  v.literal("initial"),
  v.literal("backlog_low"),
  v.literal("monthly_replan"),
  v.literal("manual"),
);
export const planningRunStatusValidator = v.union(v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("cancelled"));

export const topicKindValidator = v.union(v.literal("new"), v.literal("refresh"));
export const topicTierValidator = v.union(v.literal("standard"), v.literal("advanced"));
export const topicSourceValidator = v.union(
  v.literal("gsc_striking"),
  v.literal("gsc_unserved"),
  v.literal("keyword_research"),
  v.literal("competitor_gap"),
  v.literal("owner_request"),
  v.literal("refresh_signal"),
);
export const topicStatusValidator = v.union(
  v.literal("proposed"),
  v.literal("approved"),
  v.literal("rejected"),
  v.literal("scheduled"),
  v.literal("in_production"),
  v.literal("done"),
);
export const slotStatusValidator = v.union(
  v.literal("open"),
  v.literal("filled"),
  v.literal("producing"),
  v.literal("published"),
  v.literal("skipped"),
);

export const planningTables = {
  /** One topic-planning run of a site (M08.2): why it ran, how many topics it asked for and kept. */
  planningRuns: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    reason: planningReasonValidator,
    requested: v.number(),
    produced: v.number(),
    rejectedByGuards: v.number(),
    /** LLM spend of the run, in USD. */
    costUsd: v.number(),
    /** When the run saved its topics; a retried step after that saves nothing. */
    savedAt: v.optional(v.number()),
    status: planningRunStatusValidator,
    workflowId: v.optional(v.string()),
    lastError: v.optional(v.string()),
    startedBy: v.optional(v.id("users")),
    at: v.number(),
    endedAt: v.optional(v.number()),
  }).index("by_site_at", ["siteId", "at"]),

  /** A topic card: everything the brief and the writer need (architecture §7.3). */
  topics: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    clusterId: v.optional(v.id("clusters")),
    planningRunId: v.optional(v.id("planningRuns")),
    kind: topicKindValidator,
    /** The site's page a `refresh` card rewrites. */
    refreshTargetUrl: v.optional(v.string()),
    /** Keyword-led, benefit-led and question-led; each ≤ 60 characters. */
    titleOptions: v.array(v.string()),
    chosenTitle: v.string(),
    primaryKeyword: v.string(),
    secondaryKeywords: v.array(v.string()),
    questionsToAnswer: v.array(v.string()),
    searchIntent: v.string(),
    funnelStage: v.string(),
    contentType: v.string(),
    targetPersona: v.string(),
    angle: v.string(),
    positioningNote: v.string(),
    pillar: v.optional(v.string()),
    offeringsToFeature: v.array(v.string()),
    cta: v.object({ text: v.string(), url: v.string() }),
    internalLinkTargets: v.array(v.string()),
    targetWordCount: v.optional(v.number()),
    tier: topicTierValidator,
    tierReasons: v.array(v.string()),
    tierOverriddenBy: v.optional(v.id("users")),
    /** factIds / chunkIds the planner thought relevant. */
    evidenceHints: v.array(v.string()),
    scores: v.object({ opportunity: v.number(), relevance: v.number(), kd: v.number(), volume: v.number() }),
    source: topicSourceValidator,
    /** Embedding of title + primary keyword + angle, for the dedupe guard (M08.3). */
    dedupeEmbedding: v.optional(v.array(v.float64())),
    embeddingModel: v.optional(v.string()),
    /** "<siteId>|<model>" (brain/keys.ts), the vector filter. */
    vectorKey: v.optional(v.string()),
    status: topicStatusValidator,
    scheduledFor: v.optional(v.number()),
    rejectReason: v.optional(v.string()),
  })
    .index("by_site_status", ["siteId", "status"])
    .index("by_site_scheduled", ["siteId", "scheduledFor"])
    .index("by_planningRun", ["planningRunId"])
    .vectorIndex("by_dedupe", { vectorField: "dedupeEmbedding", dimensions: EMBEDDING_DIMENSIONS, filterFields: ["vectorKey"] }),

  /** One publishing slot: a day and hour from the site's cadence, in its timezone, stored as UTC ms. */
  calendarSlots: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    /** UTC ms of the local publish day and hour. */
    publishAt: v.number(),
    /** The local date, "YYYY-MM-DD" in the site's timezone (display, and checking a slot still fits the cadence). */
    localDate: v.string(),
    topicId: v.optional(v.id("topics")),
    /** The post made for this slot (an Id<"posts"> once M10.1 adds the table). */
    postId: v.optional(v.string()),
    productionJobId: v.optional(v.id("_scheduled_functions")),
    publishJobId: v.optional(v.id("_scheduled_functions")),
    status: slotStatusValidator,
  }).index("by_site_publishAt", ["siteId", "publishAt"]),
};
