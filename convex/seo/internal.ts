import { vResultValidator, vWorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { readableError } from "../ops/runs";
import { seoRunTriggerValidator } from "./schema";
import { startSearchIntelligence } from "./start";

/**
 * Operator entry point: `npx convex run seo/internal:startForSite '{"siteId":"..."}'`.
 * Returns null when a run is already going for the site.
 */
export const startForSite = internalMutation({
  args: { siteId: v.id("sites"), trigger: v.optional(seoRunTriggerValidator) },
  handler: async (ctx, { siteId, trigger = "manual" }): Promise<Id<"seoRuns"> | null> => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    return await startSearchIntelligence(ctx, site, { trigger });
  },
});

/*
 * Restarts (M02 `restartRun`) resume a failed or cancelled workflow without telling the module, so
 * a closed run is not final until it completes: the next `recordStage` reopens it, and a later
 * success still closes it as completed. Only `completed` is final.
 */

/**
 * First step of every run: what the later stages need about the site. Fails the run if the site
 * stopped being live or the run already completed.
 */
export const runContext = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    if (run.status === "completed") throw appError("INVALID_TRANSITION", "Search run already completed");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    if (site.status !== "active") throw appError("INVALID_TRANSITION", `Site is ${site.status}`);
    return {
      orgId: run.orgId,
      siteId: run.siteId,
      domain: site.domain,
      language: site.locale.language,
      countryCode: site.locale.countryCode,
      profileVersion: site.profileVersion ?? null,
    };
  },
});

/**
 * Record a stage's counts and spend on the run: `stats` keys are added to (not replaced), so a
 * stage can report in several calls; `costUsd` is added to the run's total. Reopens a restarted run.
 */
export const recordStage = internalMutation({
  args: { seoRunId: v.id("seoRuns"), stage: v.string(), stats: v.optional(v.record(v.string(), v.number())), costUsd: v.optional(v.number()) },
  handler: async (ctx, { seoRunId, stage, stats = {}, costUsd = 0 }): Promise<void> => await addToRun(ctx, seoRunId, stage, stats, costUsd),
});

/** `recordStage` for code already in a mutation. */
export async function addToRun(ctx: MutationCtx, seoRunId: Id<"seoRuns">, stage: string, stats: Record<string, number>, costUsd = 0): Promise<void> {
  const run = await ctx.db.get(seoRunId);
  if (!run || run.status === "completed") return;
  const merged = { ...run.stats };
  for (const [k, n] of Object.entries(stats)) merged[k] = (merged[k] ?? 0) + n;
  await ctx.db.patch(seoRunId, {
    status: "running",
    stage,
    stats: merged,
    costUsd: run.costUsd + costUsd,
    lastError: undefined,
    endedAt: undefined,
  });
}

/** The workflow's completion (via the M02 registry): close the run. */
export const onSearchComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ seoRunId: v.id("seoRuns") }) },
  handler: async (ctx, { result, context }): Promise<void> => {
    const run = await ctx.db.get(context.seoRunId);
    if (!run || run.status === "completed") return;
    const endedAt = Date.now();
    if (result.kind === "success") {
      await ctx.db.patch(run._id, { status: "completed", stage: "done", endedAt, lastError: undefined });
      return;
    }
    await ctx.db.patch(run._id, {
      status: result.kind === "failed" ? "failed" : "cancelled",
      lastError: result.kind === "failed" ? readableError(result.error).slice(0, 1_000) : "Cancelled by staff",
      endedAt,
    });
  },
});
