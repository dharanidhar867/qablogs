import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { POOL_CONFIG, retryable, vPoolName } from "../pools";
import { workflow } from "../workflows";
import { awaitFanOut, fanOut } from "./fanout";
import { reportProgress, startWorkflow } from "./runs";

/**
 * M02 demo workflow (milestone 2 "done when"): fans out N jobs through a real pool, measures how
 * many ran at once, and checks the pool's parallelism held. `failVerifyTimes` makes the final
 * step fail so a restart can be shown to resume after the fan-out without re-running any job.
 * Started from the admin console (ops/admin.ts startDemo).
 */

export const demoArgs = {
  jobs: v.number(),
  pool: vPoolName,
  jobMs: v.optional(v.number()),
  failEvery: v.optional(v.number()),
  failVerifyTimes: v.optional(v.number()),
};
type DemoStartArgs = { jobs: number; pool: Infer<typeof vPoolName>; jobMs?: number; failEvery?: number; failVerifyTimes?: number };

/** Validate and start a demo run (registered in workflowRuns). */
export async function startDemoRun(ctx: MutationCtx, args: DemoStartArgs): Promise<Id<"workflowRuns">> {
  if (!Number.isInteger(args.jobs) || args.jobs < 1 || args.jobs > 500) throw appError("INVALID_ARGUMENT", "jobs must be 1–500");
  const jobMs = args.jobMs ?? 500;
  if (jobMs < 0 || jobMs > 30_000) throw appError("INVALID_ARGUMENT", "jobMs must be 0–30000");
  const { runId }: { runId: Id<"workflowRuns"> } = await startWorkflow(
    ctx,
    internal.ops.demo.demoFanOut,
    { jobs: args.jobs, pool: args.pool, jobMs, failEvery: args.failEvery ?? 0, failVerifyTimes: args.failVerifyTimes ?? 0 },
    { name: "demoFanOut" },
  );
  return runId;
}

/** CLI entry: `npx convex run ops/demo:start '{"jobs":100,"pool":"imagePool"}'`. */
export const start = internalMutation({
  args: demoArgs,
  handler: async (ctx, args): Promise<Id<"workflowRuns">> => await startDemoRun(ctx, args),
});

export type DemoResult ={ jobs: number; succeeded: number; failed: number; maxActive: number; maxParallelism: number; jobRuns: number };

export const demoFanOut = workflow
  .define({
    args: { jobs: v.number(), pool: vPoolName, jobMs: v.number(), failEvery: v.number(), failVerifyTimes: v.number() },
  })
  .handler(async (step, args): Promise<DemoResult> => {
    await reportProgress(step, "enqueue", 0);
    await step.runMutation(internal.ops.demo.enqueue, { workflowId: step.workflowId, ...args });
    await reportProgress(step, "jobs", 5);
    const fan = await awaitFanOut(step, "jobs");
    await reportProgress(step, "verify", 95);
    const probe = await step.runAction(internal.ops.demo.verify, {
      runKey: step.workflowId,
      jobs: args.jobs,
      maxParallelism: POOL_CONFIG[args.pool].maxParallelism,
    });
    return { jobs: args.jobs, succeeded: fan.succeeded, failed: fan.failed, ...probe };
  });

export const enqueue = internalMutation({
  args: { workflowId: v.string(), jobs: v.number(), pool: vPoolName, jobMs: v.number(), failEvery: v.number(), failVerifyTimes: v.number() },
  handler: async (ctx, args): Promise<void> => {
    const existing = await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", args.workflowId))
      .unique();
    if (!existing) {
      await ctx.db.insert("demoProbes", { runKey: args.workflowId, active: 0, maxActive: 0, done: 0, failVerifyRemaining: args.failVerifyTimes });
    }
    const items = Array.from({ length: args.jobs }, (_, index) => ({
      runKey: args.workflowId,
      jobMs: args.jobMs,
      fail: args.failEvery > 0 && (index + 1) % args.failEvery === 0,
    }));
    await fanOut(ctx, { workflowId: args.workflowId, name: "jobs", pool: args.pool, fn: internal.ops.demo.job, items, progress: [5, 95] });
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One demo job: mark itself active, wait, mark itself done. `fail` throws a non-retryable error. */
export const job = internalAction({
  args: { runKey: v.string(), jobMs: v.number(), fail: v.boolean() },
  handler: retryable(async (ctx, { runKey, jobMs, fail }: { runKey: string; jobMs: number; fail: boolean }): Promise<void> => {
    await ctx.runMutation(internal.ops.demo.probeEnter, { runKey });
    try {
      if (jobMs > 0) await sleep(jobMs);
      if (fail) throw appError("VALIDATION_FAILED", "demo job set to fail");
    } finally {
      await ctx.runMutation(internal.ops.demo.probeExit, { runKey });
    }
  }),
});

export const probeEnter = internalMutation({
  args: { runKey: v.string() },
  handler: async (ctx, { runKey }) => {
    const p = await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", runKey))
      .unique();
    if (!p) return;
    const active = p.active + 1;
    await ctx.db.patch(p._id, { active, maxActive: Math.max(p.maxActive, active) });
  },
});

export const probeExit = internalMutation({
  args: { runKey: v.string() },
  handler: async (ctx, { runKey }) => {
    const p = await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", runKey))
      .unique();
    if (!p) return;
    await ctx.db.patch(p._id, { active: Math.max(0, p.active - 1), done: p.done + 1 });
  },
});

export const probe = internalQuery({
  args: { runKey: v.string() },
  handler: async (ctx, { runKey }) =>
    await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", runKey))
      .unique(),
});

export const consumeVerifyFailure = internalMutation({
  args: { runKey: v.string() },
  handler: async (ctx, { runKey }) => {
    const p = await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", runKey))
      .unique();
    if (p && p.failVerifyRemaining > 0) await ctx.db.patch(p._id, { failVerifyRemaining: p.failVerifyRemaining - 1 });
  },
});

/** Final check: every job ran and the pool never ran more than its parallelism at once. */
export const verify = internalAction({
  args: { runKey: v.string(), jobs: v.number(), maxParallelism: v.number() },
  handler: retryable(
    async (
      ctx,
      { runKey, jobs, maxParallelism }: { runKey: string; jobs: number; maxParallelism: number },
    ): Promise<{ maxActive: number; maxParallelism: number; jobRuns: number }> => {
      const p = await ctx.runQuery(internal.ops.demo.probe, { runKey });
      if (!p) throw appError("NOT_FOUND", "demo probe missing");
      if (p.failVerifyRemaining > 0) {
        await ctx.runMutation(internal.ops.demo.consumeVerifyFailure, { runKey });
        throw appError("VALIDATION_FAILED", "demo: simulated verify failure (restart the run to resume)");
      }
      if (p.done < jobs) throw appError("VALIDATION_FAILED", `only ${p.done}/${jobs} jobs ran`);
      if (p.maxActive > maxParallelism) {
        throw appError("VALIDATION_FAILED", `${p.maxActive} jobs ran at once; pool allows ${maxParallelism}`);
      }
      return { maxActive: p.maxActive, maxParallelism, jobRuns: p.done };
    },
  ),
});
