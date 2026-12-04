"use node";

import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { internalAction } from "../../_generated/server";
import { urlClassifyPrompt, urlClassifySchema } from "../../ai/prompts/urlClassify";
import { runAi } from "../../ai/gateway";
import { isAppError } from "../../lib/errors";
import { botUserAgent } from "../../lib/node/safeFetch";
import { retryable } from "../../pools";
import { planSelection, type SelectionInput } from "./classify";
import type { RunContext } from "./internal";
import { parseRobots } from "./parsers";
import { botToken, pathDepth } from "./urls";

/** M04.4 LLM classification and M04.5 selection: one action each, run as workflow steps. */

const LLM_BATCH = 200;
const WRITE_BATCH = 300;

/** Errors that mean "no LLM right now": classify by default instead of failing the run. */
const NO_LLM = new Set(["AI_DISABLED", "CONFIG_MISSING", "BUDGET_EXCEEDED", "INSUFFICIENT_CREDITS", "VENDOR_AUTH", "MODEL_REFUSAL", "VALIDATION_FAILED"]);

export const classifyUnknown = internalAction({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: retryable(async (ctx, { crawlRunId }: { crawlRunId: Id<"crawlRuns"> }): Promise<{ llm: number; defaulted: number }> => {
    const rc: RunContext = await ctx.runQuery(internal.ingestion.web.internal.getRunContext, { crawlRunId });
    const unknown = await ctx.runQuery(internal.ingestion.web.internal.listUnclassified, { siteId: rc.siteId, crawlRunId, limit: 2_000 });
    const forLlm = unknown.slice(0, rc.settings.llmClassifyMax);
    const results = new Map<string, string>();
    let llmAvailable = true;
    for (let start = 0; start < forLlm.length && llmAvailable; start += LLM_BATCH) {
      const batch = forLlm.slice(start, start + LLM_BATCH);
      try {
        const { output } = await runAi(ctx, {
          prompt: urlClassifyPrompt,
          vars: { items: batch.map((u, i) => ({ i, path: new URL(u.url).pathname, title: u.title })) },
          schema: urlClassifySchema,
          context: { orgId: rc.orgId, siteId: rc.siteId },
        });
        for (const r of output.items) if (batch[r.i]) results.set(batch[r.i].id, r.type);
      } catch (e) {
        if (isAppError(e) && NO_LLM.has(e.data.code)) llmAvailable = false;
        else throw e;
      }
    }
    const updates = unknown.map((u) => ({ id: u.id, pageType: results.get(u.id) ?? "other", by: results.has(u.id) ? "llm" : "default" }));
    for (let i = 0; i < updates.length; i += WRITE_BATCH) {
      await ctx.runMutation(internal.ingestion.web.internal.setPageTypes, { items: updates.slice(i, i + WRITE_BATCH) });
    }
    return { llm: results.size, defaulted: updates.length - results.size };
  }),
});

export const select = internalAction({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: retryable(async (ctx, { crawlRunId }: { crawlRunId: Id<"crawlRuns"> }): Promise<{ selected: number; considered: number }> => {
    const rc: RunContext = await ctx.runQuery(internal.ingestion.web.internal.getRunContext, { crawlRunId });
    const robots = parseRobots(`${rc.origin}/robots.txt`, rc.profile?.robotsTxt ?? null, botToken(botUserAgent()));
    const inputs: SelectionInput[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: {
        isDone: boolean;
        continueCursor: string;
        page: Array<{ id: Id<"sources">; url: string; pageType: string; status: string; publishedAt: number | null; lastmod: number | null }>;
      } = await ctx.runQuery(internal.ingestion.web.internal.listRunSources, { siteId: rc.siteId, crawlRunId, cursor, numItems: 1_000 });
      for (const s of page.page) {
        if (!s.url) continue;
        inputs.push({
          id: s.id,
          url: s.url,
          pageType: s.pageType,
          alreadyFetched: s.status === "fetched" || s.status === "processed",
          robotsAllowed: robots.isAllowed(s.url),
          publishedAt: s.publishedAt ?? undefined,
          lastmod: s.lastmod ?? undefined,
          depth: pathDepth(s.url),
        });
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const decisions = planSelection(inputs, rc.settings.pageBudget, rc.settings.blogPostsWithBody);
    for (let i = 0; i < decisions.length; i += WRITE_BATCH) {
      await ctx.runMutation(internal.ingestion.web.internal.applySelection, {
        decisions: decisions.slice(i, i + WRITE_BATCH).map((d) => ({ id: d.id as Id<"sources">, selected: d.selected, reason: d.reason })),
      });
    }
    const selected = decisions.filter((d) => d.selected).length;
    await ctx.runMutation(internal.ingestion.web.internal.setRunInfo, { crawlRunId, selected });
    return { selected, considered: inputs.length };
  }),
});
