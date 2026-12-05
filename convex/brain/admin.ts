import { v } from "convex/values";
import { internal } from "../_generated/api";
import { appError } from "../lib/errors";
import { adminAction } from "../lib/functions";
import { findSimilarInventory, hybridRetrieve, type RetrieveResult, type SimilarPost } from "./retrieve";

/**
 * M06.9 admin retrieval playground: a query → the evidence a brief or draft would get, with ranks
 * and scores, plus the closest existing posts. Admins only, because each run costs (embed + rerank,
 * logged to aiRuns).
 */
export const retrievalPlayground = adminAction({
  args: {
    siteId: v.id("sites"),
    query: v.string(),
    k: v.optional(v.number()),
    pageTypes: v.optional(v.array(v.string())),
    includeFacts: v.optional(v.boolean()),
  },
  handler: async (ctx, { siteId, query, k, pageTypes, includeFacts }): Promise<RetrieveResult & { similarPosts: SimilarPost[] }> => {
    const cfg = await ctx.runQuery(internal.brain.retrieve.config, { siteId });
    if (ctx.org && ctx.org._id !== cfg.orgId) throw appError("FORBIDDEN", "Site is not in this organization");
    if (k !== undefined && (k < 1 || k > 50)) throw appError("INVALID_ARGUMENT", "k must be 1–50");
    const result = await hybridRetrieve(ctx, { siteId, query, k, pageTypes, includeFacts, debug: true });
    const similarPosts = await findSimilarInventory(ctx, { siteId, text: query, limit: 5 });
    return { ...result, similarPosts };
  },
});
