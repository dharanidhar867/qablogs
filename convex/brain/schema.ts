import { defineTable } from "convex/server";
import { v } from "convex/values";
import { FACT_STATUSES, FACT_TYPES, PROFILE_STATUSES, TRUST_LEVELS } from "./types";

/** M06 Business Brain tables. Composed into convex/schema.ts. */

/** Every embedding model we use must output this many dimensions (the vector indexes are fixed). */
export const EMBEDDING_DIMENSIONS = 1024;

const literals = <T extends string>(values: readonly T[]) =>
  v.union(...(values.map((x) => v.literal(x)) as [ReturnType<typeof v.literal<T>>, ...ReturnType<typeof v.literal<T>>[]]));

export const factTypeValidator = literals(FACT_TYPES);
export const factStatusValidator = literals(FACT_STATUSES);
export const trustValidator = literals(TRUST_LEVELS);
export const profileStatusValidator = literals(PROFILE_STATUSES);

export const brainTables = {
  /** Per-site brain state: which embedding model searches use, and any re-embed in progress. */
  brainState: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    /** The model whose rows searches read (part of every vector key). */
    embeddingModel: v.string(),
    /** Set while a re-embed to a new model runs (M06.10); cleared at cut-over. */
    reembed: v.optional(v.object({ model: v.string(), startedAt: v.number(), workflowId: v.optional(v.string()) })),
    lastSynthesisAt: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_site", ["siteId"]),

  /** Knowledge-base chunks: source text split by heading, with context and an embedding. */
  chunks: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    sourceId: v.id("sources"),
    pageType: v.string(),
    /** e.g. "Services > Implants > Cost" */
    headingPath: v.string(),
    position: v.number(),
    /** Original chunk text (≤ ~800 tokens). */
    text: v.string(),
    /** Contextual-retrieval prefix (1–2 sentences placing the chunk in its document). */
    contextPrefix: v.string(),
    /** contextPrefix + "\n\n" + text: what is embedded and full-text indexed. */
    searchText: v.string(),
    tokenCount: v.number(),
    embedding: v.array(v.float64()),
    embeddingModel: v.string(),
    /** See ./keys.ts: vector filters can't AND fields, so site + model (+ page type) are one key. */
    vectorKey: v.string(),
    vectorTypeKey: v.string(),
    trust: trustValidator,
  })
    .index("by_source_position", ["sourceId", "position"])
    .index("by_site", ["siteId"])
    .index("by_site_model", ["siteId", "embeddingModel"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: EMBEDDING_DIMENSIONS,
      filterFields: ["vectorKey", "vectorTypeKey"],
    })
    .searchIndex("by_text", { searchField: "searchText", filterFields: ["siteId", "embeddingModel", "pageType"] }),

  /** Facts ledger: atomic, source-linked claims (prices, years, credentials, …). */
  facts: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    type: factTypeValidator,
    /** e.g. "Dental implants" */
    subject: v.string(),
    /** e.g. "₹25,000–₹45,000 per implant" */
    value: v.string(),
    /** Dedupe key: type + normalised subject + normalised value. */
    normalisedKey: v.string(),
    quote: v.string(),
    /** Bounded: merge keeps at most `brain.factMaxRefs` of each, most trusted first. */
    sourceIds: v.array(v.id("sources")),
    chunkIds: v.array(v.id("chunks")),
    /** Highest trust among the fact's sources (owner edits are "owner"). */
    trust: trustValidator,
    confidence: v.number(),
    status: factStatusValidator,
    conflictWith: v.optional(v.array(v.id("facts"))),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_site_type", ["siteId", "type"])
    .index("by_site_key", ["siteId", "normalisedKey"])
    .index("by_site_status", ["siteId", "status"]),

  /** One summary per source (input to profile synthesis). */
  sourceSummaries: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    sourceId: v.id("sources"),
    summary: v.string(),
    entities: v.array(v.string()),
    /** The source's contentHash when summarised; a refresh with the same hash skips it. */
    contentHash: v.string(),
  })
    .index("by_source", ["sourceId"])
    .index("by_site", ["siteId"]),

  /** Versioned Business Profile; `data` is a BusinessProfile, validated by zod on every write. */
  businessProfiles: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    version: v.number(),
    data: v.any(),
    status: profileStatusValidator,
    /** aiRunId of the synthesis, or "owner_edit". */
    generatedBy: v.string(),
    confirmedBy: v.optional(v.id("users")),
    confirmedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_site_version", ["siteId", "version"])
    .index("by_site_status", ["siteId", "status"]),

  /** Existing posts on the client's site (+ ones we publish): duplicates and link targets. */
  contentInventory: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    url: v.string(),
    title: v.string(),
    summary: v.string(),
    primaryTopic: v.string(),
    publishedAt: v.optional(v.number()),
    ours: v.boolean(),
    /** Set when M15 publishes the post (the posts table arrives with M10). */
    postId: v.optional(v.string()),
    /** Embedding of title + summary. */
    embedding: v.array(v.float64()),
    embeddingModel: v.string(),
    /** "<siteId>|<model>" (see ./keys.ts). */
    vectorKey: v.string(),
    gsc28d: v.optional(v.object({ clicks: v.number(), impressions: v.number(), ctr: v.number(), position: v.number() })),
    topQueries: v.optional(v.array(v.string())),
    /** Fingerprint of the title, summary input and date the row was built from; unchanged posts are skipped. */
    inputHash: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_site_url", ["siteId", "url"])
    .index("by_site_published", ["siteId", "publishedAt"])
    .vectorIndex("by_embedding", { vectorField: "embedding", dimensions: EMBEDDING_DIMENSIONS, filterFields: ["vectorKey"] }),
};
