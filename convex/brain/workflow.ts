import { v } from "convex/values";
import { internal } from "../_generated/api";
import { appError } from "../lib/errors";
import { awaitFanOut } from "../ops/fanout";
import { reportProgress } from "../ops/runs";
import { workflow } from "../workflows";

/**
 * M06 brainBuild.
 *
 * initial (after the first successful crawl): process every fetched source (fan-out of
 * processSource in llmFastPool) → wait → content inventory (M06.8) → synthesise the profile (Opus)
 * → site `ingesting → brain_review`. Fails (the site waits in `ingesting`, and the failed run shows
 * in the admin console) when no source could be processed or synthesis fails after the gateway's
 * repair attempt.
 *
 * refresh (M06.10, after a weekly refresh crawl): clear the brain data of removed pages → process
 * only the sources the crawl left `fetched` (new and changed pages; unchanged ones stay `processed`,
 * so they aren't re-embedded) → inventory (unchanged posts cost nothing) → profile refresh rules
 * (brain/rules.ts): a new draft only for a new offering or location, > 20% of sources changed, or a
 * synthesis older than 90 days. The site's status never changes.
 */
export const brainBuild = workflow
  .define({
    args: {
      siteId: v.id("sites"),
      mode: v.optional(v.union(v.literal("initial"), v.literal("refresh"))),
      crawlRunId: v.optional(v.id("crawlRuns")),
    },
  })
  .handler(
    async (
      step,
      { siteId, mode = "initial", crawlRunId },
    ): Promise<{ processed: number; failed: number; inventoryPosts: number; profileVersion: number | null; resynthesis?: string | null; removed?: number }> => {
      const refresh = mode === "refresh" && crawlRunId !== undefined;

      let removed = 0;
      let keysBefore: string[] = [];
      if (refresh) {
        await reportProgress(step, "cleanup", 2);
        for (let i = 0; i < 200; i++) {
          const r = await step.runMutation(internal.brain.cleanup.removeRunSources, { siteId, crawlRunId });
          removed += r.removed;
          if (!r.more) break;
        }
        keysBefore = await step.runQuery(internal.brain.rules.watchedFactKeys, { siteId });
      }

      await reportProgress(step, "processing", 5);
      await step.runMutation(internal.brain.internal.enqueueProcessing, { workflowId: step.workflowId, siteId });
      const done = await awaitFanOut(step, "process");

      const counts = await step.runQuery(internal.brain.internal.processedCount, { siteId });
      if (counts.processed === 0) {
        throw appError("VALIDATION_FAILED", `No page or document could be processed (${done.failed} failed)`);
      }

      await reportProgress(step, "inventory", 80);
      const inventory = await step.runAction(internal.brain.inventory.build, { siteId }, { retry: { maxAttempts: 3, initialBackoffMs: 30_000, base: 2 } });

      if (refresh) {
        const check = await step.runQuery(internal.brain.rules.resynthesisCheck, { siteId, crawlRunId, keysBefore });
        let profileVersion: number | null = null;
        if (check.reason) {
          await reportProgress(step, "writing profile", 85);
          const profile = await step.runAction(internal.brain.profile.synthesize, { siteId }, { retry: { maxAttempts: 2, initialBackoffMs: 30_000, base: 2 } });
          profileVersion = profile.version;
        }
        return { processed: counts.processed, failed: done.failed, inventoryPosts: inventory.posts, profileVersion, resynthesis: check.reason, removed };
      }

      await reportProgress(step, "writing profile", 85);
      const profile = await step.runAction(internal.brain.profile.synthesize, { siteId }, { retry: { maxAttempts: 2, initialBackoffMs: 30_000, base: 2 } });

      await reportProgress(step, "finishing", 98);
      await step.runMutation(internal.brain.internal.finishBuild, { siteId });
      return { processed: counts.processed, failed: done.failed, inventoryPosts: inventory.posts, profileVersion: profile.version };
    },
  );

/**
 * M06.10 brainReembed: move a site's chunks to a new embedding model with no gap in retrieval
 * (see brain/reembed.ts). Started by `reembed.checkAll` when `brain.embeddingModel` changes.
 */
export const brainReembed = workflow
  .define({ args: { siteId: v.id("sites"), model: v.string() } })
  .handler(async (step, { siteId, model }): Promise<{ skipped?: string; sources?: number; gapsFilled?: number }> => {
    const begun = await step.runMutation(internal.brain.reembed.begin, { siteId, model });
    if ("skip" in begun) return { skipped: begun.skip };
    const { fromModel } = begun;

    await reportProgress(step, "embedding", 5);
    const { total } = await step.runMutation(internal.brain.reembed.enqueue, { workflowId: step.workflowId, siteId, fromModel, model });
    await awaitFanOut(step, "reembed");

    // Sources processed meanwhile already have both models; anything still missing is filled here.
    await reportProgress(step, "checking", 82);
    let gapsFilled = 0;
    for (let pass = 0; ; pass++) {
      const gaps = await step.runAction(internal.brain.reembed.findGaps, { siteId, fromModel, model });
      if (gaps.length === 0) break;
      if (pass >= 2 || gaps.length > 100) throw appError("VALIDATION_FAILED", `${gaps.length} sources are still missing ${model} chunks`);
      for (const sourceId of gaps) await step.runAction(internal.brain.reembed.embedSource, { siteId, sourceId, fromModel, model });
      gapsFilled += gaps.length;
    }

    await reportProgress(step, "facts", 88);
    let cursor: string | null = null;
    for (;;) {
      const page: { isDone: boolean; continueCursor: string } = await step.runMutation(internal.brain.reembed.remapFacts, { siteId, model, cursor });
      if (page.isDone) break;
      cursor = page.continueCursor;
    }

    await reportProgress(step, "cut-over", 92);
    const cut = await step.runMutation(internal.brain.reembed.cutOver, { siteId, model });
    if (!cut.ok) throw appError("INVALID_TRANSITION", `Not cut over: ${cut.reason}`);

    await reportProgress(step, "cleanup", 94);
    for (let i = 0; i < 10_000; i++) {
      const r = await step.runMutation(internal.brain.reembed.deleteModelChunks, { siteId, model: fromModel });
      if (!r.more) break;
    }
    cursor = null;
    for (;;) {
      const page: { isDone: boolean; continueCursor: string } = await step.runMutation(internal.brain.reembed.pruneFactChunkIds, { siteId, cursor });
      if (page.isDone) break;
      cursor = page.continueCursor;
    }

    // Inventory rows are re-embedded in place (their summaries and topics are reused: no LLM calls).
    await reportProgress(step, "inventory", 97);
    await step.runAction(internal.brain.inventory.build, { siteId }, { retry: { maxAttempts: 3, initialBackoffMs: 30_000, base: 2 } });
    return { sources: total, gapsFilled };
  });
