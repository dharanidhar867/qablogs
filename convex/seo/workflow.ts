import { v } from "convex/values";
import { internal } from "../_generated/api";
import { reportProgress } from "../ops/runs";
import { workflow } from "../workflows";

/**
 * M07 searchIntelligence: one keyword-research run of a site (architecture §6.3). Started by
 * `startSearchIntelligence` (seo/start.ts); the seoRun row keeps the outcome, counts and cost.
 *
 * Stages, in order, as their tasks land (each a step or a fan-out through seoPool):
 *   seeds      M07.5  profile × locations × modifiers, competitors, LLM seeds
 *   expansion  M07.6  DataForSEO ideas / related / suggestions (keywordCache first)
 *   metrics    M07.6  difficulty, intent, exact volumes
 *   filter     M07.6  rules + keyword_relevance (Haiku)
 *   strength   M07.7  site KD ceiling
 *   clustering M07.8  SERP overlap, embedding fallback, cluster_name
 *   scoring    M07.9  opportunity score + coverage
 *   competitors M07.10 derived competitors
 *   then: notify M08 (topic planning) once it exists.
 * GSC sync and signals (M07.3/M07.4) slot in first when the Google integration exists (phase 2).
 *
 * Built so far: M07.1 skeleton, M07.5 seeds, M07.6 expansion, metrics and filter, M07.7 strength, M07.8 clustering, M07.9 scoring, M07.10 competitors. Each stage reads
 * and writes the run's keywords in `siteKeywords` (index by_run), so a restarted step redoes only
 * itself. See the comment in the handler on where new steps go.
 */
export const searchIntelligence = workflow
  .define({ args: { seoRunId: v.id("seoRuns") } })
  .handler(async (step, { seoRunId }): Promise<{ siteId: string }> => {
    await reportProgress(step, "starting", 2);
    const site = await step.runQuery(internal.seo.internal.runContext, { seoRunId });
    await step.runMutation(internal.seo.internal.recordStage, { seoRunId, stage: "starting" });

    // Stages are inserted before "finishing" while no run is in flight (checked each time); once
    // runs can be in flight in production, add steps after the last one only.
    const retry = { retry: { maxAttempts: 3, initialBackoffMs: 30_000, base: 2 } };
    await reportProgress(step, "seeds", 10); // M07.5
    await step.runAction(internal.seo.seeds.build, { seoRunId }, retry);
    await reportProgress(step, "expansion", 25); // M07.6
    await step.runAction(internal.seo.expand.run, { seoRunId }, retry);
    await reportProgress(step, "metrics", 45);
    await step.runAction(internal.seo.expand.metrics, { seoRunId }, retry);
    await reportProgress(step, "filter", 60);
    await step.runAction(internal.seo.filter.run, { seoRunId }, retry);
    await reportProgress(step, "strength", 65); // M07.7
    await step.runAction(internal.seo.strength.estimate, { seoRunId }, retry);
    await reportProgress(step, "clustering", 70); // M07.8
    // SERPs in time-boxed steps until the shortlist is done (bounded; what's left goes to the embedding fallback).
    for (let i = 0; i < 30; i++) {
      const { remaining } = await step.runAction(internal.seo.cluster.fetchSerps, { seoRunId }, retry);
      if (remaining === 0) break;
    }
    await step.runAction(internal.seo.cluster.run, { seoRunId }, retry);
    await reportProgress(step, "scoring", 90); // M07.9
    await step.runAction(internal.seo.score.run, { seoRunId }, retry);
    await reportProgress(step, "competitors", 95); // M07.10
    await step.runMutation(internal.seo.competitors.derive, { seoRunId });

    await reportProgress(step, "finishing", 98);
    await step.runMutation(internal.seo.internal.recordStage, { seoRunId, stage: "finishing" });
    return { siteId: site.siteId };
  });
