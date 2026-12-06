import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { topicPlanPrompt, topicPlanSchema } from "../ai/prompts/topicPlan";
import { normaliseCards } from "./cards";

/**
 * M08.2 the planning step: gather the inputs, one M01 `topic_plan` call (Opus, streamed), check
 * the cards (cards.ts) and save them as `proposed` topics. Saving is idempotent per run, so a
 * retried step after a save does nothing. Guards and tiering (M08.3) go between the check and the
 * save; the approval policy and slot filling (M08.4) after it.
 */
export const plan = internalAction({
  args: { planningRunId: v.id("planningRuns") },
  handler: async (ctx, { planningRunId }): Promise<{ produced: number; rejected: number }> => {
    const already = await ctx.runQuery(internal.planning.internal.savedCount, { planningRunId });
    if (already !== null) return { produced: already, rejected: 0 };

    const input = await ctx.runQuery(internal.planning.inputs.gather, { planningRunId });
    const r = await runAi(ctx, {
      prompt: topicPlanPrompt,
      vars: input.vars,
      schema: topicPlanSchema,
      context: { orgId: input.orgId, siteId: input.siteId },
    });
    const { topics, rejected } = normaliseCards(r.output.topics, input.context);
    if (rejected.length) console.log(JSON.stringify({ event: "topic_plan_rejected", planningRunId, rejected }));
    return await ctx.runMutation(internal.planning.internal.saveTopics, { planningRunId, topics, rejected: rejected.length, costUsd: r.costUsd });
  },
});
