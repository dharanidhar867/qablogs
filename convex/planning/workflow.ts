import { v } from "convex/values";
import { internal } from "../_generated/api";
import { reportProgress } from "../ops/runs";
import { workflow } from "../workflows";

/**
 * M08 topicPlanning: one planning run of a site (architecture §7). Started by
 * `startTopicPlanning` (planning/start.ts); the planningRun row keeps the outcome, counts and cost.
 *
 *   planning  M08.2  gather inputs → topic_plan (Opus) → check cards → save as proposed
 *                    (guards and tiering, M08.3, run inside this step before the save)
 *   then, as they land: approval policy + slot filling (M08.4).
 */
export const topicPlanning = workflow
  .define({ args: { planningRunId: v.id("planningRuns") } })
  .handler(async (step, { planningRunId }): Promise<{ produced: number }> => {
    await reportProgress(step, "starting", 5);
    await step.runMutation(internal.planning.internal.markRunning, { planningRunId });
    await reportProgress(step, "planning", 20);
    const { produced } = await step.runAction(internal.planning.generate.plan, { planningRunId }, { retry: { maxAttempts: 3, initialBackoffMs: 30_000, base: 2 } });
    await reportProgress(step, "finishing", 95);
    return { produced };
  });
