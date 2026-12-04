import { sendEvent, type WorkflowCtx, type WorkflowId } from "@convex-dev/workflow";
import { vOnCompleteArgs, type RetryBehavior } from "@convex-dev/workpool";
import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import { v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { pools, type PoolName } from "../pools";
import { clampProgress, getRunByWorkflowId, readableError } from "./runs";

/**
 * M02.3 fan-out with a completion counter. A workflow must not run hundreds of steps, so:
 *
 *   // <module>/internal.ts: a mutation the workflow runs as one step
 *   export const enqueuePages = internalMutation({
 *     args: { workflowId: v.string(), crawlRunId: v.id("crawlRuns") },
 *     handler: async (ctx, { workflowId, crawlRunId }) => {
 *       const pages = ...;
 *       await fanOut(ctx, { workflowId, name: "fetch", pool: "crawlPool",
 *         fn: internal.ingestion.web.actions.fetchPage, items: pages.map((p) => ({ sourceId: p._id })),
 *         progress: [20, 80] });
 *     },
 *   });
 *
 *   // <module>/workflow.ts
 *   await step.runMutation(internal.ingestion.internal.enqueuePages, { workflowId: step.workflowId, crawlRunId });
 *   const done = await awaitFanOut(step, "fetch");   // { succeeded, failed, ... }
 *
 * The enqueue is idempotent per (workflow, name), so a replayed or restarted step never
 * enqueues twice. Jobs are retried by the pool; `onComplete` fires once per job at its final
 * outcome, and the last one wakes the workflow.
 */

/** Most jobs one fan-out may enqueue (one mutation; keep well inside transaction limits). */
export const MAX_FAN_OUT = 1_000;
const MAX_ERRORS_KEPT = 20;

export const fanOutKey = (workflowId: string, name: string) => `${workflowId}/${name}`;
export const fanOutEvent = (name: string) => `fanout:${name}`;

export type FanOutSummary = {
  total: number;
  pending: number;
  succeeded: number;
  failed: number;
  canceled: number;
  errors: Array<{ workId: string; error: string }>;
};

export async function fanOut<Args extends DefaultFunctionArgs>(
  ctx: MutationCtx,
  opts: {
    workflowId: string;
    /** Unique within the workflow, e.g. "fetch". */
    name: string;
    pool: PoolName;
    fn: FunctionReference<"action", "internal", Args>;
    items: Args[];
    orgId?: Id<"organizations">;
    /** Move the run's progress from..to as jobs finish. */
    progress?: [from: number, to: number];
    /** Override the pool's retry policy for these jobs. */
    retry?: boolean | RetryBehavior;
    /**
     * Start job i at i × staggerMs instead of all at once. For per-domain politeness: jobs of one
     * site arrive at the rate limiter's pace instead of occupying pool slots while they wait.
     */
    staggerMs?: number;
  },
): Promise<{ fanOutId: Id<"fanOuts">; total: number; alreadyStarted: boolean }> {
  const key = fanOutKey(opts.workflowId, opts.name);
  const existing = await ctx.db
    .query("fanOuts")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  if (existing) return { fanOutId: existing._id, total: existing.total, alreadyStarted: true };
  if (opts.items.length > MAX_FAN_OUT) {
    throw appError("INVALID_ARGUMENT", `Fan-out ${opts.name} has ${opts.items.length} jobs (max ${MAX_FAN_OUT}); split it`);
  }

  const total = opts.items.length;
  const now = Date.now();
  const fanOutId = await ctx.db.insert("fanOuts", {
    key,
    workflowId: opts.workflowId,
    name: opts.name,
    eventName: fanOutEvent(opts.name),
    pool: opts.pool,
    orgId: opts.orgId,
    total,
    pending: total,
    succeeded: 0,
    failed: 0,
    canceled: 0,
    errors: [],
    progressFrom: opts.progress?.[0],
    progressTo: opts.progress?.[1],
    createdAt: now,
    completedAt: total === 0 ? now : undefined,
  });
  await enqueueJobs(ctx, fanOutId, opts.pool, opts.fn, opts.items, opts.retry, opts.staggerMs);
  // Nothing to wait for: awaitFanOut sees pending = 0 and doesn't wait.
  return { fanOutId, total, alreadyStarted: false };
}

async function enqueueJobs<Args extends DefaultFunctionArgs>(
  ctx: MutationCtx,
  fanOutId: Id<"fanOuts">,
  pool: PoolName,
  fn: FunctionReference<"action", "internal", Args>,
  items: Args[],
  retry?: boolean | RetryBehavior,
  staggerMs?: number,
) {
  if (items.length === 0) return;
  const options = { onComplete: internal.ops.fanout.onItemComplete, context: { fanOutId }, ...(retry === undefined ? {} : { retry }) };
  if (!staggerMs || staggerMs <= 0) {
    await pools[pool].enqueueActionBatch(ctx, fn, items, options);
    return;
  }
  for (let i = 0; i < items.length; i++) {
    await pools[pool].enqueueAction(ctx, fn, items[i], { ...options, runAfter: i * staggerMs });
  }
}

/**
 * Add jobs to a fan-out that is still running, e.g. a crawl job handing its page to the
 * Firecrawl pool. Call it from the job that is replaced (before that job returns): the counter
 * goes up before that job's completion brings it down, so the workflow can't wake early.
 */
export async function extendFanOut<Args extends DefaultFunctionArgs>(
  ctx: MutationCtx,
  opts: { workflowId: string; name: string; pool: PoolName; fn: FunctionReference<"action", "internal", Args>; items: Args[]; retry?: boolean | RetryBehavior },
): Promise<void> {
  const row = await ctx.db
    .query("fanOuts")
    .withIndex("by_key", (q) => q.eq("key", fanOutKey(opts.workflowId, opts.name)))
    .unique();
  if (!row) throw appError("NOT_FOUND", `Fan-out ${opts.name} was never started`);
  if (row.pending <= 0) throw appError("INVALID_TRANSITION", `Fan-out ${opts.name} has already finished`);
  if (opts.items.length === 0) return;
  await ctx.db.patch(row._id, { total: row.total + opts.items.length, pending: row.pending + opts.items.length });
  await enqueueJobs(ctx, row._id, opts.pool, opts.fn, opts.items, opts.retry);
}

/**
 * Wait (without using any resources) until every job of the fan-out `name` has finished.
 * Returns the counts; deciding what a failed job means is the workflow's call.
 */
export async function awaitFanOut(step: WorkflowCtx, name: string): Promise<FanOutSummary> {
  const args = { workflowId: step.workflowId, name };
  const before = await step.runQuery(internal.ops.fanout.summary, args, { inline: true });
  if (!before) throw appError("NOT_FOUND", `Fan-out ${name} was never started`);
  if (before.pending > 0) await step.awaitEvent({ name: fanOutEvent(name) });
  const after = await step.runQuery(internal.ops.fanout.summary, args, { inline: true });
  return after ?? before;
}

async function readSummary(ctx: QueryCtx, workflowId: string, name: string): Promise<FanOutSummary | null> {
  const row = await ctx.db
    .query("fanOuts")
    .withIndex("by_key", (q) => q.eq("key", fanOutKey(workflowId, name)))
    .unique();
  if (!row) return null;
  return {
    total: row.total,
    pending: row.pending,
    succeeded: row.succeeded,
    failed: row.failed,
    canceled: row.canceled,
    errors: row.errors.map((e) => ({ workId: e.workId, error: e.error })),
  };
}

export const summary = internalQuery({
  args: { workflowId: v.string(), name: v.string() },
  handler: async (ctx, { workflowId, name }): Promise<FanOutSummary | null> => await readSummary(ctx, workflowId, name),
});

export const onItemComplete = internalMutation({
  args: vOnCompleteArgs(v.object({ fanOutId: v.id("fanOuts") })),
  handler: async (ctx, { workId, context, result }): Promise<void> => {
    const row = await ctx.db.get(context.fanOutId);
    if (!row || row.pending <= 0) return;
    const pending = row.pending - 1;
    const now = Date.now();
    const errors =
      result.kind === "failed" && row.errors.length < MAX_ERRORS_KEPT
        ? [...row.errors, { workId, error: readableError(result.error).slice(0, 500) }]
        : row.errors;
    await ctx.db.patch(row._id, {
      pending,
      succeeded: row.succeeded + (result.kind === "success" ? 1 : 0),
      failed: row.failed + (result.kind === "failed" ? 1 : 0),
      canceled: row.canceled + (result.kind === "canceled" ? 1 : 0),
      errors,
      completedAt: pending === 0 ? now : undefined,
    });

    if (row.progressFrom !== undefined && row.progressTo !== undefined) {
      const run = await getRunByWorkflowId(ctx, row.workflowId);
      if (run && run.status === "running") {
        const done = row.total - pending;
        const progress = clampProgress(row.progressFrom + ((row.progressTo - row.progressFrom) * done) / row.total);
        if (progress !== run.progress) await ctx.db.patch(run._id, { progress, updatedAt: now });
      }
    }

    if (pending === 0) {
      try {
        await sendEvent(ctx, components.workflow, { workflowId: row.workflowId as WorkflowId, name: row.eventName });
      } catch (e) {
        // The workflow was cancelled or cleaned up; a restarted one re-checks the counter instead.
        console.warn(`fan-out ${row.key}: could not wake workflow: ${String(e)}`);
      }
    }
  },
});
