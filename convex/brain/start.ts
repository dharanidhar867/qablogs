import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { runForEntity, startWorkflow } from "../ops/runs";

/**
 * Starts brainBuild for a site, registered against the site so its progress shows:
 * - initial: from the siteIngestion completion handler after a successful first crawl;
 * - refresh (M06.10): after a successful weekly refresh crawl. Skipped while another brain run
 *   (build or re-embed) is going for the site; its `fetched` pages are picked up by the next one.
 */
export async function startBrainBuild(
  ctx: MutationCtx,
  site: { _id: Id<"sites">; orgId: Id<"organizations"> },
  opts: { mode: "initial" } | { mode: "refresh"; crawlRunId: Id<"crawlRuns"> } = { mode: "initial" },
) {
  if (opts.mode === "refresh") {
    const last = await runForEntity(ctx, "sites", site._id);
    if (last?.status === "running") return null;
  }
  return await startWorkflow(
    ctx,
    internal.brain.workflow.brainBuild,
    opts.mode === "refresh" ? { siteId: site._id, mode: "refresh" as const, crawlRunId: opts.crawlRunId } : { siteId: site._id },
    { name: "brainBuild", orgId: site.orgId, siteId: site._id, entity: { table: "sites", id: site._id }, stage: "queued" },
  );
}
