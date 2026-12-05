import { v } from "convex/values";
import { internal } from "../../_generated/api";
import { appError } from "../../lib/errors";
import { awaitFanOut } from "../../ops/fanout";
import { reportProgress } from "../../ops/runs";
import { workflow } from "../../workflows";

/**
 * M04.9 siteIngestion: preflight → discover → classify → select → fan out page fetches
 * (crawlPool, escalations in firecrawlPool) → wait → count. Started by `startSiteIngestion`
 * (ingestion/web/start.ts); its completion handler updates crawlRuns and the site, and after an
 * initial run starts M06's brainBuild.
 *
 * Refresh mode (M04.10, weekly cron): the same steps, plus every page we already hold joins the
 * run and is re-checked (lastmod → conditional GET → content hash). Unchanged pages stay as they
 * are; changed and new pages become `fetched`; 404/410 pages become `skipped: removed`. A refresh
 * never changes the site's status.
 *
 * Fails (site → ingest_failed on initial runs) when robots.txt blocks the whole site, nothing is
 * found or fetched, or more than half of the attempted pages fail. Partial results are kept.
 */
export const siteIngestion = workflow
  .define({ args: { crawlRunId: v.id("crawlRuns") } })
  .handler(async (step, { crawlRunId }): Promise<{ fetched: number; failed: number }> => {
    const run = await step.runQuery(internal.ingestion.web.internal.getRunContext, { crawlRunId });
    const refresh = run.mode === "refresh";

    await reportProgress(step, "preflight", 2);
    const pre = await step.runAction(internal.ingestion.web.preflight.run, { crawlRunId });
    if (pre.blocked) throw appError("FETCH_BLOCKED", "robots.txt blocks our crawler from the whole site");

    await reportProgress(step, "discovery", 5);
    const found = await step.runAction(internal.ingestion.web.discovery.run, { crawlRunId });
    let held = 0;
    if (refresh) held = (await step.runMutation(internal.ingestion.web.internal.adoptHeldPages, { crawlRunId })).held;
    if (found.discovered === 0 && held === 0) throw appError("FETCH_FAILED", "No pages found on the site");

    await reportProgress(step, "classify", 15);
    await step.runAction(internal.ingestion.web.stages.classifyUnknown, { crawlRunId });

    await reportProgress(step, "selection", 22);
    await step.runAction(internal.ingestion.web.stages.select, { crawlRunId });

    await reportProgress(step, "fetching", 25);
    await step.runMutation(internal.ingestion.web.internal.enqueueFetches, { workflowId: step.workflowId, crawlRunId });
    await awaitFanOut(step, "fetch");

    await reportProgress(step, "finishing", 96);
    const done = await step.runMutation(internal.ingestion.web.internal.finishRun, { crawlRunId });
    if (done.fetched === 0) throw appError("FETCH_FAILED", "No page could be read");
    if (done.attempted > 0 && done.failed > done.attempted / 2) {
      throw appError("FETCH_FAILED", `${done.failed} of ${done.attempted} pages could not be read`);
    }
    return { fetched: done.fetched, failed: done.failed };
  });
