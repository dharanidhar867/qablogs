import { vResultValidator, vWorkflowId, type RunResult, type WorkflowCtx, type WorkflowId } from "@convex-dev/workflow";
import { createFunctionHandle, type FunctionArgs, type FunctionHandle, type FunctionReference } from "convex/server";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { workflow } from "../workflows";

/**
 * M02.2 run registry and progress. Start every workflow with `startWorkflow` and report stages
 * with `reportProgress`; the admin console, portal progress bars and the stuck sweeper read
 * `workflowRuns`.
 */

export const WORKFLOW_NAMES = [
  "siteIngestion",
  "documentIngestion",
  "brainBuild",
  "brainReembed",
  "searchIntelligence",
  "topicPlanning",
  "postProduction",
  "publish",
  "refreshPost",
  "demoFanOut",
] as const;
export type WorkflowName = (typeof WORKFLOW_NAMES)[number];

/** What the owning module's onComplete receives (same shape as the workflow component's). */
export type WorkflowOnCompleteArgs = { workflowId: WorkflowId; result: RunResult; context: unknown };

export type StartWorkflowOptions = {
  name: WorkflowName;
  orgId?: Id<"organizations">;
  siteId?: string;
  /** The row this workflow works on, so its screen can find the run (`runForEntity`). */
  entity?: { table: string; id: string };
  /** Initial stage label. Default "queued". */
  stage?: string;
  /**
   * The module's own completion handler (e.g. to set `crawlRuns.status`). Called after the
   * registry is updated, with `context`. A cancel from the admin console arrives as
   * `result.kind === "canceled"`; a restart does not call it.
   */
  onComplete?: FunctionReference<"mutation", "internal", WorkflowOnCompleteArgs>;
  context?: unknown;
};

/**
 * Start a workflow and register it. Starts asynchronously (through the workflow pool), so the
 * registry row exists before the first step runs.
 */
export async function startWorkflow<F extends FunctionReference<"mutation", "internal">>(
  ctx: MutationCtx,
  ref: F,
  args: FunctionArgs<F>["args"],
  opts: StartWorkflowOptions,
): Promise<{ runId: Id<"workflowRuns">; workflowId: WorkflowId }> {
  const now = Date.now();
  const runId = await ctx.db.insert("workflowRuns", {
    name: opts.name,
    orgId: opts.orgId,
    siteId: opts.siteId,
    entityTable: opts.entity?.table,
    entityId: opts.entity?.id,
    status: "running",
    stage: opts.stage ?? "queued",
    progress: 0,
    stageStartedAt: now,
    startedAt: now,
    updatedAt: now,
    restarts: 0,
    onCompleteHandle: opts.onComplete ? await createFunctionHandle(opts.onComplete) : undefined,
    onCompleteContext: opts.context,
  });
  const workflowId = await workflow.start(ctx, ref, args, {
    startAsync: true,
    onComplete: internal.ops.runs.onWorkflowComplete,
    context: { runId },
  });
  await ctx.db.patch(runId, { workflowId });
  return { runId, workflowId };
}

/**
 * Record a stage change and/or progress (0–100) from inside a workflow. Runs inline in the
 * workflow's transaction, so it costs no extra function call.
 *
 *   await reportProgress(step, "fetching", 20);
 */
export async function reportProgress(step: WorkflowCtx, stage: string, progress?: number): Promise<void> {
  await step.runMutation(
    internal.ops.runs.setProgress,
    { workflowId: step.workflowId, stage, progress },
    { inline: true },
  );
}

/**
 * The latest run for an entity row, for module screens (progress bars). The caller has already
 * checked the entity belongs to the caller's org.
 */
export async function runForEntity(ctx: QueryCtx, table: string, id: string): Promise<Doc<"workflowRuns"> | null> {
  return await ctx.db
    .query("workflowRuns")
    .withIndex("by_entity", (q) => q.eq("entityTable", table).eq("entityId", id))
    .order("desc")
    .first();
}

export async function getRunByWorkflowId(ctx: MutationCtx, workflowId: string): Promise<Doc<"workflowRuns"> | null> {
  return await ctx.db
    .query("workflowRuns")
    .withIndex("by_workflowId", (q) => q.eq("workflowId", workflowId))
    .unique();
}

export const clampProgress = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/**
 * Failure strings from the components are serialized ConvexErrors
 * (`ConvexError: {"code":"X","message":"..."}`); show `X: ...` instead.
 */
export function readableError(raw: string): string {
  // The JSON is on one line; the string may repeat it with stack lines after.
  const match = raw.match(/ConvexError: (\{[^\n]*\})/);
  if (match) {
    try {
      const data = JSON.parse(match[1]) as { code?: unknown; message?: unknown };
      if (typeof data.message === "string") return typeof data.code === "string" ? `${data.code}: ${data.message}` : data.message;
    } catch {
      // not JSON after all: fall through
    }
  }
  return raw;
}

export const setProgress = internalMutation({
  args: { workflowId: v.string(), stage: v.optional(v.string()), progress: v.optional(v.number()) },
  handler: async (ctx, { workflowId, stage, progress }): Promise<void> => {
    const run = await getRunByWorkflowId(ctx, workflowId);
    if (!run || run.status !== "running") return;
    const now = Date.now();
    const patch: Partial<Doc<"workflowRuns">> = { updatedAt: now };
    if (stage !== undefined && stage !== run.stage) {
      patch.stage = stage;
      patch.stageStartedAt = now;
      patch.stuckAt = undefined;
    }
    if (progress !== undefined && Number.isFinite(progress)) patch.progress = clampProgress(progress);
    await ctx.db.patch(run._id, patch);
  },
});

/** The workflow component calls this exactly once per completion (success, failure or cancel). */
export const onWorkflowComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ runId: v.id("workflowRuns") }) },
  handler: async (ctx, { workflowId, result, context }): Promise<void> => {
    const run = await ctx.db.get(context.runId);
    if (!run) return;
    // ops is cancelling this run only to restart it: not a real completion.
    if (run.restarting && result.kind === "canceled") return;
    const now = Date.now();
    if (result.kind === "success") {
      await ctx.db.patch(run._id, { status: "completed", stage: "done", progress: 100, finishedAt: now, updatedAt: now, stuckAt: undefined, lastError: undefined });
    } else if (result.kind === "failed") {
      await ctx.db.patch(run._id, { status: "failed", finishedAt: now, updatedAt: now, stuckAt: undefined, lastError: readableError(result.error).slice(0, 2_000) });
    } else {
      await ctx.db.patch(run._id, { status: "cancelled", finishedAt: now, updatedAt: now, stuckAt: undefined });
    }
    if (run.onCompleteHandle) {
      await ctx.scheduler.runAfter(0, run.onCompleteHandle as FunctionHandle<"mutation", WorkflowOnCompleteArgs>, {
        workflowId,
        result,
        context: run.onCompleteContext,
      });
    }
  },
});

/** Step number of the first step that didn't finish successfully, or undefined if all did. */
async function firstUnfinishedStep(ctx: MutationCtx, workflowId: WorkflowId): Promise<number | undefined> {
  let cursor: string | null = null;
  for (;;) {
    const page = await workflow.listSteps(ctx, workflowId, { order: "asc", paginationOpts: { cursor, numItems: 100 } });
    const step = page.page.find((s) => s.runResult?.kind !== "success");
    if (step) return step.stepNumber;
    if (page.isDone) return undefined;
    cursor = page.continueCursor;
  }
}

/**
 * Restart a failed, cancelled or stuck run from its first unfinished step: completed steps are
 * kept (their results replay), the unfinished one and everything after it run again. A running
 * (stuck) workflow is cancelled first; that cancel is not reported to the module.
 */
export async function restartRun(ctx: MutationCtx, run: Doc<"workflowRuns">): Promise<void> {
  if (!run.workflowId) throw appError("INVALID_ARGUMENT", "Run has no workflow");
  if (run.status === "completed") throw appError("INVALID_TRANSITION", "Run already completed");
  const workflowId = run.workflowId as WorkflowId;
  await ctx.db.patch(run._id, { restarting: true });
  const status = await workflow.status(ctx, workflowId);
  if (status.type === "inProgress") await workflow.cancel(ctx, workflowId);
  const from = await firstUnfinishedStep(ctx, workflowId);
  await workflow.restart(ctx, workflowId, { from, startAsync: true });
  const now = Date.now();
  await ctx.db.patch(run._id, {
    status: "running",
    restarting: undefined,
    restarts: run.restarts + 1,
    stuckAt: undefined,
    finishedAt: undefined,
    lastError: undefined,
    stageStartedAt: now,
    updatedAt: now,
  });
}

/** Operator entry points for the CLI (`npx convex run ops/runs:restart '{"runId":"..."}'`). */
export const restart = internalMutation({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }): Promise<void> => {
    const run = await ctx.db.get(runId);
    if (!run) throw appError("NOT_FOUND", "Run not found");
    await restartRun(ctx, run);
  },
});

export const cancel = internalMutation({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }): Promise<void> => {
    const run = await ctx.db.get(runId);
    if (!run) throw appError("NOT_FOUND", "Run not found");
    await cancelRun(ctx, run);
  },
});

/** Cancel a running workflow. The registry and the module's onComplete see `canceled`. */
export async function cancelRun(ctx: MutationCtx, run: Doc<"workflowRuns">): Promise<void> {
  if (run.status !== "running" || !run.workflowId) throw appError("INVALID_TRANSITION", `Run is ${run.status}`);
  await workflow.cancel(ctx, run.workflowId as WorkflowId);
}
