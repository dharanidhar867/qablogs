import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { detachSource } from "./facts";

/**
 * M06.10 cleanup: a source's brain data (chunks, summary, its share of facts) goes when the source
 * goes: a page removed from the site (refresh found a 404/410) or a deleted document or note.
 * The source row may already be gone, so the site is passed in. Chunks are deleted in batches
 * (they carry embeddings, so a big document can't go in one mutation).
 */

const CHUNK_BATCH = 100;

/** Deletes up to `limit` of a source's chunks (every model); `more` if some are left. */
async function deleteChunks(ctx: MutationCtx, sourceId: Id<"sources">, limit: number): Promise<{ deleted: number; more: boolean }> {
  const rows = await ctx.db
    .query("chunks")
    .withIndex("by_source_position", (q) => q.eq("sourceId", sourceId))
    .take(limit + 1);
  for (const r of rows.slice(0, limit)) await ctx.db.delete(r._id);
  return { deleted: Math.min(rows.length, limit), more: rows.length > limit };
}

/** The summary and fact links of a source (after its chunks are gone). */
async function finishRemoval(ctx: MutationCtx, siteId: Id<"sites">, sourceId: Id<"sources">): Promise<void> {
  const summaries = await ctx.db
    .query("sourceSummaries")
    .withIndex("by_source", (q) => q.eq("sourceId", sourceId))
    .collect();
  for (const s of summaries) await ctx.db.delete(s._id);
  await detachSource(ctx, siteId, sourceId);
}

/** Removes a source's brain data, rescheduling itself until all its chunks are gone. */
export const removeSource = internalMutation({
  args: { siteId: v.id("sites"), sourceId: v.id("sources") },
  handler: async (ctx, { siteId, sourceId }): Promise<{ done: boolean }> => {
    const r = await deleteChunks(ctx, sourceId, CHUNK_BATCH);
    if (r.more) {
      await ctx.scheduler.runAfter(0, internal.brain.cleanup.removeSource, { siteId, sourceId });
      return { done: false };
    }
    await finishRemoval(ctx, siteId, sourceId);
    return { done: true };
  },
});

/**
 * brainBuild (refresh) step: clears the brain data of the pages the crawl run found removed.
 * Bounded per call; the workflow calls it until `more` is false.
 */
export const removeRunSources = internalMutation({
  args: { siteId: v.id("sites"), crawlRunId: v.id("crawlRuns") },
  handler: async (ctx, { siteId, crawlRunId }): Promise<{ removed: number; more: boolean }> => {
    const sources = await ctx.db
      .query("sources")
      .withIndex("by_site_run", (q) => q.eq("siteId", siteId).eq("crawlRunId", crawlRunId))
      .take(5_000);
    let budget = CHUNK_BATCH * 2;
    let removed = 0;
    for (const s of sources) {
      if (s.refreshOutcome !== "removed" || s.status !== "skipped") continue;
      const chunk = await ctx.db
        .query("chunks")
        .withIndex("by_source_position", (q) => q.eq("sourceId", s._id))
        .first();
      const summary = await ctx.db
        .query("sourceSummaries")
        .withIndex("by_source", (q) => q.eq("sourceId", s._id))
        .first();
      if (!chunk && !summary) continue; // already clean
      if (budget <= 0) return { removed, more: true };
      const r = await deleteChunks(ctx, s._id, budget);
      budget -= r.deleted;
      if (r.more) return { removed, more: true };
      await finishRemoval(ctx, siteId, s._id);
      removed++;
    }
    return { removed, more: false };
  },
});
