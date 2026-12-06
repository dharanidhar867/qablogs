import type { Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { startWorkflow } from "../ops/runs";
import { currentScoredSet } from "../seo/clusters";
import type { planningReasonValidator } from "./schema";

export type PlanningReason = Infer<typeof planningReasonValidator>;

/** Topic statuses that still count toward the backlog (not started, not turned down). */
export const BACKLOG_STATUSES = ["proposed", "approved", "scheduled"] as const;

/** The site's latest planning run, if any. */
export async function latestPlanningRun(ctx: Pick<QueryCtx, "db">, siteId: Id<"sites">): Promise<Doc<"planningRuns"> | null> {
  return await ctx.db.query("planningRuns").withIndex("by_site_at", (q) => q.eq("siteId", siteId)).order("desc").first();
}

/**
 * Topics needed to reach the target backlog (architecture §7.1): postsPerWeek × horizon weeks,
 * minus the topics already proposed, approved or scheduled; at most `planning.maxTopicsPerRun`.
 */
export async function topicsNeeded(ctx: QueryCtx, site: Doc<"sites">): Promise<number> {
  const scope = { siteId: site._id, orgId: site.orgId };
  const target = site.cadence.postsPerWeek * (await getSetting(ctx, "planning.horizonWeeks", scope));
  let have = 0;
  for (const status of BACKLOG_STATUSES) {
    have += (await ctx.db.query("topics").withIndex("by_site_status", (q) => q.eq("siteId", site._id).eq("status", status)).collect()).length;
  }
  return Math.min(Math.max(0, target - have), await getSetting(ctx, "planning.maxTopicsPerRun", scope));
}

/**
 * Create a planningRun and start the topicPlanning workflow (registered with M02 for progress,
 * cancel and restart). Needs a live site with a confirmed profile and scored clusters (M07).
 * Returns null, starting nothing, while another run for the site is going or when no topics are
 * needed. `count` overrides the backlog arithmetic (staff, owner requests).
 */
export async function startTopicPlanning(
  ctx: MutationCtx,
  site: Doc<"sites">,
  opts: { reason: PlanningReason; count?: number; startedBy?: Id<"users"> },
): Promise<Id<"planningRuns"> | null> {
  if (site.status !== "active") throw appError("INVALID_TRANSITION", `Topic planning needs a live site (this one is ${site.status})`);
  if (site.profileVersion === undefined) throw appError("INVALID_TRANSITION", "Topic planning needs a confirmed business profile");
  if (!(await currentScoredSet(ctx, site._id))) throw appError("INVALID_TRANSITION", "Topic planning needs finished keyword research");
  if (opts.count !== undefined && (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 30)) {
    throw appError("INVALID_ARGUMENT", "count must be 1–30");
  }
  const last = await latestPlanningRun(ctx, site._id);
  if (last?.status === "running") return null;
  const requested = opts.count ?? (await topicsNeeded(ctx, site));
  if (requested === 0) return null;

  const planningRunId = await ctx.db.insert("planningRuns", {
    orgId: site.orgId,
    siteId: site._id,
    reason: opts.reason,
    requested,
    produced: 0,
    rejectedByGuards: 0,
    costUsd: 0,
    status: "running",
    startedBy: opts.startedBy,
    at: Date.now(),
  });
  const { workflowId } = await startWorkflow(
    ctx,
    internal.planning.workflow.topicPlanning,
    { planningRunId },
    {
      name: "topicPlanning",
      orgId: site.orgId,
      siteId: site._id,
      entity: { table: "planningRuns", id: planningRunId },
      stage: "queued",
      onComplete: internal.planning.internal.onPlanningComplete,
      context: { planningRunId },
    },
  );
  await ctx.db.patch(planningRunId, { workflowId });
  return planningRunId;
}
