import { defineTable } from "convex/server";
import { v } from "convex/values";

/** M01 AI Gateway tables. Composed into convex/schema.ts. */

export const effortValidator = v.union(
  v.literal("none"),
  v.literal("minimal"),
  v.literal("low"),
  v.literal("medium"),
  v.literal("high"),
  v.literal("xhigh"),
  v.literal("max"),
);

export const tierValidator = v.union(v.literal("any"), v.literal("standard"), v.literal("advanced"));

export const outcomeValidator = v.union(
  v.literal("ok"),
  v.literal("refusal"),
  v.literal("max_tokens"),
  v.literal("invalid_output"),
  v.literal("error"),
);

export const aiTables = {
  /**
   * Which model handles which task. Rows override the defaults in ai/tasks.ts, so routes can be
   * changed from the admin console without a deploy.
   */
  modelRoutes: defineTable({
    task: v.string(),
    tier: tierValidator,
    model: v.string(), // concentrate model slug, e.g. "claude-sonnet-5-5"
    effort: effortValidator,
    maxOutputTokens: v.number(), // includes reasoning tokens
    mode: v.union(v.literal("sync"), v.literal("stream")),
    /** Ordered provider preference; also the whitelist. */
    providers: v.array(v.string()),
    /** Models tried after the primary model's providers are exhausted. */
    fallbackModels: v.array(v.string()),
    timeoutMs: v.number(),
    enabled: v.boolean(),
    updatedAt: v.number(),
  }).index("by_task_tier", ["task", "tier"]),

  /** USD per 1M tokens, for pre-call estimates. Actual cost comes from each response. */
  modelPrices: defineTable({
    model: v.string(),
    input: v.number(),
    output: v.number(),
    cacheRead: v.number(),
    cacheWrite5m: v.number(),
    cacheWrite1h: v.number(),
    source: v.union(v.literal("seed"), v.literal("concentrate")),
    updatedAt: v.number(),
  }).index("by_model", ["model"]),

  /** One row per attempt (repairs and length retries log their own rows). */
  aiRuns: defineTable({
    orgId: v.optional(v.id("organizations")),
    siteId: v.optional(v.string()),
    postId: v.optional(v.string()),
    task: v.string(),
    tier: tierValidator,
    promptVersion: v.string(),
    model: v.string(),
    servedModel: v.optional(v.string()),
    effort: effortValidator,
    mode: v.string(),
    attempt: v.number(),
    tokens: v.object({
      input: v.number(),
      output: v.number(),
      reasoning: v.number(),
      cacheRead: v.number(),
      cacheWrite: v.number(),
    }),
    costUsd: v.number(),
    costSource: v.union(v.literal("concentrate"), v.literal("openrouter"), v.literal("estimate"), v.literal("none")),
    latencyMs: v.number(),
    outcome: outcomeValidator,
    errorCode: v.optional(v.string()),
    error: v.optional(v.string()),
    responseId: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_at", ["at"])
    .index("by_org_at", ["orgId", "at"])
    .index("by_task_at", ["task", "at"]),
};
