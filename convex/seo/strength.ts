import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { rankedKeywords } from "./clients/dataforseo";
import { recordSpend, storeKeywords } from "./dfs";

/**
 * M07.7 site strength (architecture §6.3 step 5): how hard a keyword the site can realistically
 * win, as `seoRuns.kdCeiling`, which scoring (M07.9) turns into winnability.
 *
 * `ranked_keywords` for the site's own domain, top-10 positions only → 75th-percentile KD of those
 * rankings. A site with fewer than `seo.strengthMinKeywords` such rankings (new sites, Sandbox) gets
 * `seo.defaultKdCeiling`, which is also the floor: a site ranking only for very easy terms is not
 * judged weaker than a brand-new one. GSC as a second source comes with M07.3.
 *
 * Stats: `strengthRanked` (top-10 rankings returned), `strengthSample` (those with a KD),
 * `strengthDefault` (1 when the default was used), `strengthFailed` (1 when DataForSEO rejected
 * the call; the default is used and the run goes on). The ceiling itself is not a stat, since
 * stats add up across retries: it is `seoRuns.kdCeiling`, shown in `staffRunStatus`.
 */

/** Linear-interpolated percentile (p in 0–1) of a non-empty list. */
export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** The KD ceiling from the KDs of the site's top-10 rankings. */
export function kdCeilingFrom(kds: number[], opts: { minKeywords: number; defaultCeiling: number }): { kdCeiling: number; usedDefault: boolean } {
  if (kds.length < Math.max(1, opts.minKeywords)) return { kdCeiling: opts.defaultCeiling, usedDefault: true };
  const p75 = Math.round(percentile(kds, 0.75));
  return p75 > opts.defaultCeiling ? { kdCeiling: p75, usedDefault: false } : { kdCeiling: opts.defaultCeiling, usedDefault: true };
}

export const strengthInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId: site._id, orgId: site.orgId };
    return {
      domain: site.domain,
      locationCode: site.locale.dataforseoLocationCode,
      language: site.locale.language,
      defaultCeiling: await getSetting(ctx, "seo.defaultKdCeiling", scope),
      minKeywords: await getSetting(ctx, "seo.strengthMinKeywords", scope),
      limit: await getSetting(ctx, "seo.strengthRankedLimit", scope),
    };
  },
});

export const saveKdCeiling = internalMutation({
  args: { seoRunId: v.id("seoRuns"), kdCeiling: v.number() },
  handler: async (ctx, { seoRunId, kdCeiling }): Promise<void> => {
    const run = await ctx.db.get(seoRunId);
    if (!run || run.status === "completed") return;
    await ctx.db.patch(seoRunId, { kdCeiling });
  },
});

/** Errors that end the run rather than falling back to the default ceiling. */
const fatal = (e: unknown) => isAppError(e) && ["VENDOR_AUTH", "INSUFFICIENT_CREDITS", "CONFIG_MISSING"].includes(e.data.code);

export const estimate = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ kdCeiling: number }> => {
    const input = await ctx.runQuery(internal.seo.strength.strengthInput, { seoRunId });
    const where = { locationCode: input.locationCode, language: input.language };
    const stage = { seoRunId, stage: "strength" };
    const stats: Record<string, number> = { strengthRanked: 0, strengthSample: 0 };

    let kds: number[] = [];
    try {
      const r = await rankedKeywords(input.domain, { ...where, maxPosition: 10, limit: input.limit });
      await recordSpend(ctx, stage, r.costUsd, { dfsCalls: 1 });
      // The site's own rankings come with Labs metrics: free cache rows for later runs.
      await storeKeywords(ctx, r.keywords, where);
      kds = r.keywords.map((k) => k.kd).filter((kd): kd is number => kd !== undefined);
      stats.strengthRanked = r.keywords.length;
      stats.strengthSample = kds.length;
    } catch (e) {
      if (fatal(e) || !isAppError(e) || e.data.retryable) throw e;
      stats.strengthFailed = 1;
    }

    const { kdCeiling, usedDefault } = kdCeilingFrom(kds, input);
    await ctx.runMutation(internal.seo.strength.saveKdCeiling, { seoRunId, kdCeiling });
    await recordSpend(ctx, stage, 0, { ...stats, strengthDefault: usedDefault ? 1 : 0 });
    return { kdCeiling };
  },
});
