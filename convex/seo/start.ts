import type { Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { startWorkflow } from "../ops/runs";
import type { seoRunTriggerValidator } from "./schema";

export type SeoRunTrigger = Infer<typeof seoRunTriggerValidator>;

/** The site's latest search-intelligence run, if any. */
export async function latestSeoRun(ctx: { db: QueryCtx["db"] }, siteId: Id<"sites">): Promise<Doc<"seoRuns"> | null> {
  return await ctx.db
    .query("seoRuns")
    .withIndex("by_site_started", (q) => q.eq("siteId", siteId))
    .order("desc")
    .first();
}

/**
 * Create an seoRun and start the searchIntelligence workflow (registered with M02 for progress,
 * cancel and restart). Needs a live site with a confirmed Business Profile: seeds and relevance
 * come from it. Returns null (and starts nothing) while another run for the site is going.
 *
 * Triggers (architecture §6.3): `onboarding` when the owner first confirms the profile (M06),
 * `monthly` from the cron, `manual` by staff.
 */
export async function startSearchIntelligence(
  ctx: MutationCtx,
  site: Doc<"sites">,
  opts: { trigger: SeoRunTrigger; startedBy?: Id<"users"> },
): Promise<Id<"seoRuns"> | null> {
  if (site.status !== "active") throw appError("INVALID_TRANSITION", `Keyword research needs a live site (this one is ${site.status})`);
  if (site.profileVersion === undefined) throw appError("INVALID_TRANSITION", "Keyword research needs a confirmed business profile");
  const last = await latestSeoRun(ctx, site._id);
  if (last?.status === "running") return null;

  const seoRunId = await ctx.db.insert("seoRuns", {
    orgId: site.orgId,
    siteId: site._id,
    trigger: opts.trigger,
    status: "running",
    stage: "queued",
    stats: {},
    costUsd: 0,
    startedBy: opts.startedBy,
    startedAt: Date.now(),
  });
  const { workflowId } = await startWorkflow(
    ctx,
    internal.seo.workflow.searchIntelligence,
    { seoRunId },
    {
      name: "searchIntelligence",
      orgId: site.orgId,
      siteId: site._id,
      entity: { table: "seoRuns", id: seoRunId },
      stage: "queued",
      onComplete: internal.seo.internal.onSearchComplete,
      context: { seoRunId },
    },
  );
  await ctx.db.patch(seoRunId, { workflowId });
  return seoRunId;
}
