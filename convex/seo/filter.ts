import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalQuery } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { keywordRelevancePrompt, keywordRelevanceSchema } from "../ai/prompts/keywordRelevance";
import { mapLimit } from "../brain/process";
import type { BusinessProfile } from "../brain/types";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { recordSpend } from "./dfs";
import type { RunKeyword } from "./expand";
import { brandOf, isBranded, localCities, profileForSeeds } from "./seeds";

/**
 * M07.6 filter (architecture §6.3 step 4). Cheap rules first, then M01 `keyword_relevance` (Haiku)
 * on what survives, in batches of `seo.relevanceBatch`:
 *
 *   competitor_brand  contains a competitor's brand (their domains and the profile's competitorsNamed)
 *   own_brand         contains the business's own brand: people searching it find the site anyway
 *   low_volume        below `seo.minVolumeLocal` (10) for local businesses, else `seo.minVolumeNational` (50)
 *   not_relevant      relevance below `seo.minRelevance` (0.5); wrong places and other industries land here
 *   not_judged        the model skipped it
 *
 * Every keyword of the run gets a verdict (`excluded`, `excludeReason`, `relevance`). If the model is
 * unavailable for good (budget, kill switch), the rules' result stands (`stats.relevanceFailed`).
 * A run whose keywords are all excluded still completes (it happens in Sandbox mode, whose data is
 * dummy); later stages then have nothing to cluster.
 */

const PARALLEL_CALLS = 4;

/** A brand as compared: lowercase letters and digits only. */
const brandKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export type RuleInput = {
  minVolume: number;
  competitorBrands: string[];
  ownBrands: string[];
};

/** The rule verdict for one keyword, or null when it passes to the relevance check. */
export function ruleVerdict(k: Pick<RunKeyword, "keyword" | "volume">, r: RuleInput): string | null {
  if (r.competitorBrands.some((b) => isBranded(k.keyword, b))) return "competitor_brand";
  if (r.ownBrands.some((b) => isBranded(k.keyword, b))) return "own_brand";
  if ((k.volume ?? 0) < r.minVolume) return "low_volume";
  return null;
}

export const filterInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site?.profileVersion) throw appError("INVALID_TRANSITION", "The site has no confirmed profile");
    const profile = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_version", (q) => q.eq("siteId", site._id).eq("version", site.profileVersion!))
      .unique();
    if (!profile) throw appError("NOT_FOUND", `Profile version ${site.profileVersion} not found`);
    const scope = { siteId: site._id, orgId: site.orgId };
    const competitors = await ctx.db.query("competitors").withIndex("by_site_domain", (q) => q.eq("siteId", site._id)).collect();
    return {
      orgId: site.orgId,
      siteId: site._id,
      domain: site.domain,
      language: site.locale.language,
      country: site.locale.countryCode,
      profile: profile.data as BusinessProfile,
      competitorDomains: competitors.map((c) => c.domain),
      minVolumeLocal: await getSetting(ctx, "seo.minVolumeLocal", scope),
      minVolumeNational: await getSetting(ctx, "seo.minVolumeNational", scope),
      minRelevance: await getSetting(ctx, "seo.minRelevance", scope),
      batch: await getSetting(ctx, "seo.relevanceBatch", scope),
    };
  },
});

export const run = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ kept: number }> => {
    const input = await ctx.runQuery(internal.seo.filter.filterInput, { seoRunId });
    const rows = await ctx.runQuery(internal.seo.expand.runKeywords, { seoRunId });
    const cities = localCities(input.profile);
    const rules: RuleInput = {
      minVolume: cities.length ? input.minVolumeLocal : input.minVolumeNational,
      competitorBrands: [...input.competitorDomains.map(brandOf), ...input.profile.positioning.competitorsNamed].map(brandKey).filter((b) => b.length >= 3),
      ownBrands: [brandOf(input.domain), input.profile.identity.name].map(brandKey).filter((b) => b.length >= 3),
    };

    const verdict = new Map<string, { excluded: boolean; excludeReason?: string; relevance?: number }>();
    const toJudge: string[] = [];
    for (const r of rows) {
      const reason = ruleVerdict(r, rules);
      if (reason) verdict.set(r.keyword, { excluded: true, excludeReason: reason });
      else toJudge.push(r.keyword);
    }

    const stats: Record<string, number> = { relevanceCalls: 0 };
    const batches: string[][] = [];
    for (let i = 0; i < toJudge.length; i += input.batch) batches.push(toJudge.slice(i, i + input.batch));
    const market = { language: input.language, country: input.country, local: cities.length > 0, cities };
    const profile = profileForSeeds(input.profile);
    let llmDown = false;
    await mapLimit(batches, PARALLEL_CALLS, async (keywords) => {
      if (llmDown) return;
      try {
        const r = await runAi(ctx, {
          prompt: keywordRelevancePrompt,
          vars: { market, profile, keywords },
          schema: keywordRelevanceSchema,
          context: { orgId: input.orgId, siteId: input.siteId },
          maxOutputTokens: 500 + 20 * keywords.length,
        });
        stats.relevanceCalls++;
        await recordSpend(ctx, { seoRunId, stage: "filter" }, r.costUsd, {});
        const score = new Map(r.output.scores.map((s) => [s.n, Math.min(1, Math.max(0, s.relevance))]));
        keywords.forEach((k, i) => {
          const rel = score.get(i + 1);
          if (rel === undefined) verdict.set(k, { excluded: true, excludeReason: "not_judged" });
          else verdict.set(k, rel < input.minRelevance ? { excluded: true, excludeReason: "not_relevant", relevance: rel } : { excluded: false, relevance: rel });
        });
      } catch (e) {
        if (!isAppError(e) || e.data.retryable) throw e;
        llmDown = true;
      }
    });
    if (llmDown) {
      stats.relevanceFailed = 1;
      // Rules only: whatever the model didn't score stays in.
      for (const k of toJudge) if (!verdict.has(k)) verdict.set(k, { excluded: false });
    }

    const updates = rows.map((r) => ({ keyword: r.keyword, ...verdict.get(r.keyword)! }));
    for (let i = 0; i < updates.length; i += 400) {
      await ctx.runMutation(internal.seo.expand.patchRunKeywords, { seoRunId, rows: updates.slice(i, i + 400) });
    }
    const count = (reason: string) => updates.filter((u) => u.excludeReason === reason).length;
    const kept = updates.filter((u) => !u.excluded).length;
    await recordSpend(ctx, { seoRunId, stage: "filter" }, 0, {
      ...stats,
      kept,
      excludedCompetitorBrand: count("competitor_brand"),
      excludedOwnBrand: count("own_brand"),
      excludedLowVolume: count("low_volume"),
      excludedNotRelevant: count("not_relevant"),
      excludedNotJudged: count("not_judged"),
    });
    return { kept };
  },
});
