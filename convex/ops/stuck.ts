import type { WorkflowId } from "@convex-dev/workflow";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { getSetting } from "../lib/settings";
import { workflow } from "../workflows";
import { restartRun } from "./runs";

/**
 * M02.6 stuck sweeper (hourly cron) and journal cleanup (daily cron).
 *
 * A run is stuck when its current stage has lasted longer than `ops.stuckMultiplier` × the
 * expected duration from `ops.stageMinutes`. The sweeper marks it (`stuckAt`), logs an alert
 * (picked up by Sentry/Axiom once M18 lands) and, if `ops.autoRestart` is on, restarts it from
 * its first unfinished step, at most MAX_AUTO_RESTARTS times per run.
 */

const MINUTE = 60_000;
const SWEEP_BATCH = 500;
export const MAX_AUTO_RESTARTS = 3;
const CLEANUP_BATCH = 50;

/** Expected stage duration: "<workflow>.<stage>", then "<workflow>", then "default", then 60 min. */
export function expectedStageMs(stageMinutes: Record<string, number>, name: string, stage: string): number {
  const minutes = stageMinutes[`${name}.${stage}`] ?? stageMinutes[name] ?? stageMinutes.default ?? 60;
  return Math.max(1, minutes) * MINUTE;
}

export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ checked: number; stuck: number; restarted: number }> => {
    const now = Date.now();
    // Oldest stage first, so a backlog still reaches the worst cases.
    const runs = await ctx.db
      .query("workflowRuns")
      .withIndex("by_status_stageStartedAt", (q) => q.eq("status", "running"))
      .take(SWEEP_BATCH);

    type Policy = { multiplier: number; stageMinutes: Record<string, number>; autoRestart: boolean };
    const policies = new Map<string, Policy>();
    const policyFor = async (orgId: Id<"organizations"> | undefined): Promise<Policy> => {
      const cacheKey = orgId ?? "global";
      const cached = policies.get(cacheKey);
      if (cached) return cached;
      const scope = orgId ? { orgId } : {};
      const policy = {
        multiplier: await getSetting(ctx, "ops.stuckMultiplier", scope),
        stageMinutes: await getSetting(ctx, "ops.stageMinutes", scope),
        autoRestart: await getSetting(ctx, "ops.autoRestart", scope),
      };
      policies.set(cacheKey, policy);
      return policy;
    };

    let stuck = 0;
    let restarted = 0;
    for (const run of runs) {
      if (run.restarting) continue;
      const policy = await policyFor(run.orgId);
      const limitMs = Math.max(1, policy.multiplier) * expectedStageMs(policy.stageMinutes, run.name, run.stage);
      const ageMs = now - run.stageStartedAt;
      if (ageMs <= limitMs) continue;
      stuck++;
      if (!run.stuckAt) {
        await ctx.db.patch(run._id, { stuckAt: now });
        console.error(
          JSON.stringify({
            alert: "workflow_stuck",
            runId: run._id,
            workflow: run.name,
            workflowId: run.workflowId,
            orgId: run.orgId,
            stage: run.stage,
            stageMinutes: Math.round(ageMs / MINUTE),
            limitMinutes: Math.round(limitMs / MINUTE),
          }),
        );
      }
      if (policy.autoRestart && run.restarts < MAX_AUTO_RESTARTS && run.workflowId) {
        try {
          await restartRun(ctx, (await ctx.db.get(run._id))!);
          restarted++;
        } catch (e) {
          console.error(JSON.stringify({ alert: "workflow_restart_failed", runId: run._id, error: String(e) }));
        }
      }
    }
    return { checked: runs.length, stuck, restarted };
  },
});

/**
 * Delete the step journals of runs that finished more than `ops.workflowRetentionDays` ago
 * (the component keeps them forever otherwise), plus their fan-out counters. The registry row
 * stays, marked `cleanedUp`, so history and costs remain visible.
 */
export const cleanupFinished = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ cleaned: number }> => {
    const days = await getSetting(ctx, "ops.workflowRetentionDays");
    const cutoff = Date.now() - Math.max(1, days) * 24 * 60 * MINUTE;
    const runs: Doc<"workflowRuns">[] = await ctx.db
      .query("workflowRuns")
      .withIndex("by_cleanedUp_finishedAt", (q) => q.eq("cleanedUp", undefined).gt("finishedAt", 0).lt("finishedAt", cutoff))
      .take(CLEANUP_BATCH);
    for (const run of runs) {
      if (run.workflowId) {
        try {
          await workflow.cleanup(ctx, run.workflowId as WorkflowId);
        } catch (e) {
          console.warn(`cleanup ${run.workflowId}: ${String(e)}`);
        }
        const fanOuts = await ctx.db
          .query("fanOuts")
          .withIndex("by_workflowId", (q) => q.eq("workflowId", run.workflowId!))
          .collect();
        for (const f of fanOuts) await ctx.db.delete(f._id);
      }
      await ctx.db.patch(run._id, { cleanedUp: true });
    }
    if (runs.length === CLEANUP_BATCH) await ctx.scheduler.runAfter(0, internal.ops.stuck.cleanupFinished, {});
    return { cleaned: runs.length };
  },
});
