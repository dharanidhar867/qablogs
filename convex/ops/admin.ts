import type { WorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { adminMutation, staffQuery } from "../lib/functions";
import { POOL_CONFIG, POOL_NAMES } from "../pools";
import { workflow } from "../workflows";
import { demoArgs, startDemoRun } from "./demo";
import { cancelRun, restartRun } from "./runs";

/** M02.7 admin console functions: workflows by status, steps, cancel/restart, demo. */

const viewValidator = v.union(
  v.literal("running"),
  v.literal("stuck"),
  v.literal("failed"),
  v.literal("completed"),
  v.literal("cancelled"),
);

function toView(r: Doc<"workflowRuns">, orgNames: Map<string, string>) {
  return {
    id: r._id,
    name: r.name,
    workflowId: r.workflowId ?? null,
    orgId: r.orgId ?? null,
    orgName: r.orgId ? (orgNames.get(r.orgId) ?? null) : null,
    entity: r.entityTable && r.entityId ? `${r.entityTable}/${r.entityId}` : null,
    status: r.status,
    stage: r.stage,
    progress: r.progress,
    stageStartedAt: r.stageStartedAt,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    finishedAt: r.finishedAt ?? null,
    stuckAt: r.stuckAt ?? null,
    restarts: r.restarts,
    lastError: r.lastError ?? null,
  };
}

/**
 * Runs in one view, newest first. "stuck" = running and flagged by the sweeper.
 * Staff see the runs of orgs they may access (admins: all, including system runs).
 */
export const listRuns = staffQuery({
  args: { view: viewValidator, limit: v.optional(v.number()) },
  handler: async (ctx, { view, limit }) => {
    const n = Math.min(Math.max(limit ?? 50, 1), 200);
    const status = view === "stuck" ? "running" : view;
    const q = ctx.db
      .query("workflowRuns")
      .withIndex("by_status_startedAt", (q) => q.eq("status", status))
      .order("desc");
    const allowed = ctx.staffRole === "admin" ? null : await assignedOrgIds(ctx);
    const rows: Doc<"workflowRuns">[] = [];
    for await (const r of q) {
      if (view === "stuck" && !r.stuckAt) continue;
      if (allowed && (!r.orgId || !allowed.has(r.orgId))) continue;
      rows.push(r);
      if (rows.length >= n) break;
    }
    const orgNames = new Map<string, string>();
    for (const orgId of new Set(rows.flatMap((r) => (r.orgId ? [r.orgId] : [])))) {
      const org = await ctx.db.get(orgId);
      if (org) orgNames.set(orgId, org.name);
    }
    return rows.map((r) => toView(r, orgNames));
  },
});

async function assignedOrgIds(ctx: { db: import("../_generated/server").QueryCtx["db"]; user: Doc<"users"> }) {
  const rows = await ctx.db
    .query("staffAssignments")
    .withIndex("by_user_org", (q) => q.eq("userId", ctx.user._id))
    .collect();
  return new Set<string>(rows.map((r) => r.orgId));
}

/** The step journal of one run (first 200 steps). */
export const runSteps = staffQuery({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) throw appError("NOT_FOUND", "Run not found");
    if (ctx.staffRole !== "admin") {
      const allowed = await assignedOrgIds(ctx);
      if (!run.orgId || !allowed.has(run.orgId)) throw appError("FORBIDDEN", "Not assigned to this organization");
    }
    if (!run.workflowId || run.cleanedUp) return [];
    const page = await workflow.listSteps(ctx, run.workflowId as WorkflowId, { order: "asc", paginationOpts: { cursor: null, numItems: 200 } });
    return page.page.map((s) => ({
      stepNumber: s.stepNumber,
      name: s.name,
      kind: s.kind,
      startedAt: s.startedAt,
      completedAt: s.completedAt ?? null,
      result: s.runResult?.kind ?? "running",
      error: s.runResult?.kind === "failed" ? s.runResult.error.slice(0, 500) : null,
    }));
  },
});

export const poolConfig = staffQuery({
  args: {},
  handler: async () =>
    POOL_NAMES.map((name) => ({
      name,
      maxParallelism: POOL_CONFIG[name].maxParallelism,
      maxAttempts: POOL_CONFIG[name].retry.maxAttempts,
      initialBackoffMs: POOL_CONFIG[name].retry.initialBackoffMs,
      base: POOL_CONFIG[name].retry.base,
    })),
});

async function getRun(ctx: { db: import("../_generated/server").QueryCtx["db"] }, runId: Doc<"workflowRuns">["_id"]) {
  const run = await ctx.db.get(runId);
  if (!run) throw appError("NOT_FOUND", "Run not found");
  return run;
}

/** Cancel a running workflow. The owning module's onComplete sets its entity to cancelled. */
export const cancel = adminMutation({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }) => {
    const run = await getRun(ctx, runId);
    await cancelRun(ctx, run);
    await audit(ctx, "workflow.cancelled", "workflowRuns", runId, { status: run.status, stage: run.stage }, { status: "cancelled" }, run.orgId);
  },
});

/** Restart a failed, cancelled or stuck run from its first unfinished step. */
export const restart = adminMutation({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }) => {
    const run = await getRun(ctx, runId);
    await restartRun(ctx, run);
    await audit(ctx, "workflow.restarted", "workflowRuns", runId, { status: run.status, stage: run.stage }, { status: "running" }, run.orgId);
  },
});

/** Start the demo fan-out (milestone 2 check). Uses a real pool, so prefer a quiet one. */
export const startDemo = adminMutation({
  args: demoArgs,
  handler: async (ctx, args): Promise<Id<"workflowRuns">> => {
    const runId = await startDemoRun(ctx, args);
    await audit(ctx, "workflow.demo_started", "workflowRuns", runId, undefined, args);
    return runId;
  },
});

/** Live concurrency numbers for a demo run. */
export const demoProbe = staffQuery({
  args: { runId: v.id("workflowRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run?.workflowId || run.name !== "demoFanOut") return null;
    const p = await ctx.db
      .query("demoProbes")
      .withIndex("by_runKey", (q) => q.eq("runKey", run.workflowId!))
      .unique();
    return p ? { active: p.active, maxActive: p.maxActive, done: p.done } : null;
  },
});
