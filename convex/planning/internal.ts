import { vResultValidator, vWorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { appError } from "../lib/errors";
import { readableError } from "../ops/runs";
import { planningReasonValidator, topicKindValidator, topicTierValidator } from "./schema";
import { startTopicPlanning } from "./start";

/**
 * Operator entry point: `npx convex run planning/internal:startForSite '{"siteId":"…"}'`, optional
 * `count` (else the backlog arithmetic) and `reason` (default manual). Returns null when a run is
 * already going or no topics are needed.
 */
export const startForSite = internalMutation({
  args: { siteId: v.id("sites"), count: v.optional(v.number()), reason: v.optional(planningReasonValidator) },
  handler: async (ctx, { siteId, count, reason = "manual" }): Promise<Id<"planningRuns"> | null> => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    return await startTopicPlanning(ctx, site, { reason, count });
  },
});

/** The run's saved topic count, or null if it hasn't saved yet. */
export const savedCount = internalQuery({
  args: { planningRunId: v.id("planningRuns") },
  handler: async (ctx, { planningRunId }): Promise<number | null> => {
    const run = await ctx.db.get(planningRunId);
    if (!run) throw appError("NOT_FOUND", "Planning run not found");
    return run.savedAt === undefined ? null : run.produced;
  },
});

export const plannedTopicValidator = v.object({
  clusterId: v.id("clusters"),
  kind: topicKindValidator,
  refreshTargetUrl: v.optional(v.string()),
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
  tier: topicTierValidator,
  tierReasons: v.array(v.string()),
  evidenceHints: v.array(v.string()),
  scores: v.object({ opportunity: v.number(), relevance: v.number(), kd: v.number(), volume: v.number() }),
  source: v.literal("keyword_research"),
});

/** Save the run's checked cards as `proposed` topics, once. */
export const saveTopics = internalMutation({
  args: { planningRunId: v.id("planningRuns"), topics: v.array(plannedTopicValidator), rejected: v.number(), costUsd: v.number() },
  handler: async (ctx, { planningRunId, topics, rejected, costUsd }): Promise<{ produced: number; rejected: number }> => {
    const run = await ctx.db.get(planningRunId);
    if (!run) throw appError("NOT_FOUND", "Planning run not found");
    if (run.savedAt !== undefined) return { produced: run.produced, rejected: run.rejectedByGuards };
    for (const t of topics) {
      await ctx.db.insert("topics", { ...t, orgId: run.orgId, siteId: run.siteId, planningRunId, status: "proposed" });
    }
    await ctx.db.patch(planningRunId, {
      produced: topics.length,
      rejectedByGuards: rejected,
      costUsd: run.costUsd + costUsd,
      savedAt: Date.now(),
    });
    return { produced: topics.length, rejected };
  },
});

/** The workflow's end: close the planning run (a restarted run can still complete later). */
export const onPlanningComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ planningRunId: v.id("planningRuns") }) },
  handler: async (ctx, { result, context }): Promise<void> => {
    const run = await ctx.db.get(context.planningRunId);
    if (!run || run.status === "completed") return;
    const endedAt = Date.now();
    if (result.kind === "success") {
      await ctx.db.patch(run._id, { status: "completed", endedAt, lastError: undefined });
      return;
    }
    await ctx.db.patch(run._id, {
      status: result.kind === "failed" ? "failed" : "cancelled",
      lastError: result.kind === "failed" ? readableError(result.error).slice(0, 1_000) : "Cancelled by staff",
      endedAt,
    });
  },
});

/** Reopen a restarted run (M02 restarts resume the workflow without telling the module). */
export const markRunning = internalMutation({
  args: { planningRunId: v.id("planningRuns") },
  handler: async (ctx, { planningRunId }): Promise<void> => {
    const run = await ctx.db.get(planningRunId);
    if (!run) throw appError("NOT_FOUND", "Planning run not found");
    if (run.status === "completed") throw appError("INVALID_TRANSITION", "Planning run already completed");
    if (run.status !== "running") await ctx.db.patch(planningRunId, { status: "running", lastError: undefined, endedAt: undefined });
  },
});
