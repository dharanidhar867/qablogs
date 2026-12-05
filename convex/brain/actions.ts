import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { embed, keyInfo, rerank } from "./clients/openrouter";

/**
 * M06.3 health check for the OpenRouter key and the configured models: key info, one document
 * embed, one query embed and one rerank. Costs a fraction of a cent. Run with
 * `npx convex run brain/actions:checkOpenRouter`.
 */
export const checkOpenRouter = internalAction({
  args: {},
  returns: v.any(),
  handler: async (ctx) => {
    const { embeddingModel, rerankModel } = await ctx.runQuery(internal.brain.internal.models, {});
    const key = await keyInfo();
    const docs = await embed(["ABC Dental places implants from ₹25,000.", "Our clinic is open Monday to Saturday."], {
      model: embeddingModel,
      inputType: "document",
    });
    const query = await embed(["implant cost"], { model: embeddingModel, inputType: "query" });
    const ranked = await rerank(
      "implant cost",
      ["Our clinic is open Monday to Saturday.", "ABC Dental places implants from ₹25,000."],
      { model: rerankModel },
    );
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
    return {
      key: { label: key.label, limitRemainingUsd: key.limitRemainingUsd, usageUsd: key.usageUsd },
      embedding: {
        model: docs.model,
        dimensions: docs.vectors[0].length,
        tokens: docs.tokens + query.tokens,
        costUsd: docs.costUsd + query.costUsd,
        // The implant text should sit closer to the query than the opening-hours text.
        similarity: { implants: dot(query.vectors[0], docs.vectors[0]), hours: dot(query.vectors[0], docs.vectors[1]) },
      },
      rerank: { model: ranked.model, results: ranked.results, tokens: ranked.tokens, costUsd: ranked.costUsd },
    };
  },
});
