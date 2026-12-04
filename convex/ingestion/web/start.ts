import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { appError } from "../../lib/errors";
import { startWorkflow } from "../../ops/runs";
import { applySiteTransition } from "../../sites/internal";

const EMPTY_STATS = { discovered: 0, selected: 0, fetched: 0, failed: 0, tier2: 0, tier3: 0, unchanged: 0 };

/** The site's latest crawl run, if any. */
export async function latestCrawlRun(ctx: { db: QueryCtx["db"] }, siteId: Id<"sites">): Promise<Doc<"crawlRuns"> | null> {
  return await ctx.db
    .query("crawlRuns")
    .withIndex("by_site_started", (q) => q.eq("siteId", siteId))
    .order("desc")
    .first();
}

/**
 * Create a crawl run and start the siteIngestion workflow (registered with M02 for progress,
 * cancel and restart). An initial run moves the site to `ingesting`.
 */
export async function startSiteIngestion(
  ctx: MutationCtx,
  site: Doc<"sites">,
  opts: { mode: "initial" | "refresh"; startedBy?: Id<"users"> },
): Promise<Id<"crawlRuns">> {
  const last = await latestCrawlRun(ctx, site._id);
  if (last?.status === "running") throw appError("INVALID_TRANSITION", "This site is already being read");
  if (opts.mode === "initial") await applySiteTransition(ctx, site._id, "ingesting");

  const crawlRunId = await ctx.db.insert("crawlRuns", {
    orgId: site.orgId,
    siteId: site._id,
    mode: opts.mode,
    status: "running",
    stats: EMPTY_STATS,
    startedBy: opts.startedBy,
    startedAt: Date.now(),
  });
  const { workflowId } = await startWorkflow(
    ctx,
    internal.ingestion.web.workflow.siteIngestion,
    { crawlRunId },
    {
      name: "siteIngestion",
      orgId: site.orgId,
      siteId: site._id,
      entity: { table: "crawlRuns", id: crawlRunId },
      stage: "queued",
      onComplete: internal.ingestion.web.internal.onIngestionComplete,
      context: { crawlRunId },
    },
  );
  await ctx.db.patch(crawlRunId, { workflowId });
  return crawlRunId;
}
