import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import type { TopicPlanVars } from "../ai/prompts/topicPlan";
import type { BusinessProfile } from "../brain/types";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { currentScoredSet } from "../seo/clusters";
import { localCities } from "../seo/seeds";
import type { PlanCluster, PlanContext } from "./cards";
import { localTimeOf } from "./rules";

/**
 * M08.2 planning inputs (architecture §7.2), read in one query for the planner:
 *   - the confirmed profile (offerings, audiences, positioning, CTAs, link targets, pillars, gaps)
 *   - the `planning.planClusters` (40) highest-scoring active clusters of the current scored set,
 *     with their primary keyword's intent and funnel and up to 12 keywords
 *   - the `planning.inventoryMax` (150) most recent inventory posts: url, title, summary
 *   - topics of the last `planning.recentTopicDays` (90) days, any status
 *   - the month and market (seasonality), the target funnel mix and the number of topics needed
 * GSC signals (M07.4) and refresh cards (M17) join when they exist.
 */

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const KEYWORDS_SHOWN = 12;
const SUMMARY_CHARS = 300;
const TOPIC_STATUSES = ["proposed", "approved", "rejected", "scheduled", "in_production", "done"] as const;

const line = (parts: Array<string | number | null | undefined>) => parts.map((p) => String(p ?? "—").replace(/[|\n]+/g, " ").trim()).join(" | ");

/** The profile's planning-relevant parts (voice and rules are the writer's business). */
export function profileForPlanning(p: BusinessProfile): string {
  return JSON.stringify({
    business: { name: p.identity.name, type: p.identity.businessType, industry: p.identity.industry, subIndustry: p.identity.subIndustry },
    offerings: p.offerings.map((o) => ({ name: o.name, category: o.category, description: o.description, priceInfo: o.priceInfo, url: o.url })),
    locations: p.locations.map((l) => [l.city, l.region, l.country, l.serviceArea].filter(Boolean).join(", ")),
    audiences: p.audiences,
    positioning: { usp: p.positioning.usp, proofPoints: p.positioning.proofPoints.map((x) => x.claim) },
    callsToAction: [p.conversion.primaryCTA, ...p.conversion.secondaryCTAs].filter(Boolean),
    leadMagnets: p.conversion.leadMagnets,
    linkTargets: p.linkTargets,
    contentPillars: p.contentPillars,
    gaps: p.gaps,
    ymylCategories: p.rules.ymylCategories,
  });
}

export const gather = internalQuery({
  args: { planningRunId: v.id("planningRuns") },
  handler: async (ctx, { planningRunId }): Promise<{ orgId: Id<"organizations">; siteId: Id<"sites">; vars: TopicPlanVars; context: PlanContext }> => {
    const run = await ctx.db.get(planningRunId);
    if (!run) throw appError("NOT_FOUND", "Planning run not found");
    if (run.status === "completed") throw appError("INVALID_TRANSITION", "Planning run already completed");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    if (site.status !== "active") throw appError("INVALID_TRANSITION", `Site is ${site.status}`);
    if (!site.profileVersion) throw appError("INVALID_TRANSITION", "The site has no confirmed profile");
    const profileRow = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_version", (q) => q.eq("siteId", site._id).eq("version", site.profileVersion!))
      .unique();
    if (!profileRow) throw appError("NOT_FOUND", `Profile version ${site.profileVersion} not found`);
    const profile = profileRow.data as BusinessProfile;
    const scope = { siteId: site._id, orgId: site.orgId };

    // Clusters: the best active ones of the current scored set ("used" ones already have a topic).
    const set = await currentScoredSet(ctx, site._id);
    if (!set) throw appError("INVALID_TRANSITION", "Topic planning needs finished keyword research");
    const top = set.clusters.filter((c) => c.status === "active").slice(0, await getSetting(ctx, "planning.planClusters", scope));
    const clusters: PlanCluster[] = [];
    const clusterLines: string[] = [];
    for (const [i, c] of top.entries()) {
      const ref = `c${i + 1}`;
      const primary = await ctx.db
        .query("siteKeywords")
        .withIndex("by_site_keyword", (q) => q.eq("siteId", site._id).eq("keyword", c.primaryKeyword))
        .first();
      clusters.push({
        ref,
        clusterId: c._id,
        primaryKeyword: c.primaryKeyword,
        score: c.score,
        relevance: c.inputs.relevance,
        kd: c.inputs.kd,
        volume: c.inputs.volume,
        coveredByUrl: c.coveredByUrl ?? null,
      });
      clusterLines.push(
        line([
          ref, c.name, c.primaryKeyword, c.inputs.volume, Math.round(c.inputs.kd), primary?.intent, primary?.funnel, Math.round(c.score),
          c.coveredByUrl, c.keywords.slice(0, KEYWORDS_SHOWN).join(", "),
        ]),
      );
    }

    // Inventory: the most recent posts (undated ones last).
    const posts = await ctx.db
      .query("contentInventory")
      .withIndex("by_site_published", (q) => q.eq("siteId", site._id))
      .order("desc")
      .take(await getSetting(ctx, "planning.inventoryMax", scope));

    // Earlier topics, any status, newest first.
    const since = Date.now() - (await getSetting(ctx, "planning.recentTopicDays", scope)) * 86_400_000;
    const recent = [];
    for (const status of TOPIC_STATUSES) {
      const rows = await ctx.db.query("topics").withIndex("by_site_status", (q) => q.eq("siteId", site._id).eq("status", status)).collect();
      recent.push(...rows.filter((t) => t._creationTime >= since));
    }
    recent.sort((a, b) => b._creationTime - a._creationTime);

    const today = localTimeOf(Date.now(), site.timezone);
    const cities = localCities(profile);
    return {
      orgId: site.orgId,
      siteId: site._id,
      vars: {
        profile: profileForPlanning(profile),
        market: { language: site.locale.language, country: site.locale.countryCode, local: cities.length > 0, cities, month: MONTHS[today.month - 1], year: today.year },
        clusters: clusterLines.join("\n"),
        inventory: posts.map((p) => line([p.url, p.title, p.summary.slice(0, SUMMARY_CHARS)])).join("\n"),
        recent: recent.map((t) => line([t.chosenTitle, t.primaryKeyword, t.status])).join("\n"),
        count: run.requested,
        funnelMix: await getSetting(ctx, "planning.funnelMix", scope),
      },
      context: {
        clusters,
        inventoryUrls: posts.map((p) => p.url),
        linkTargetUrls: profile.linkTargets.map((l) => l.url),
        ctas: [profile.conversion.primaryCTA, ...profile.conversion.secondaryCTAs].filter((c) => c !== null),
        offerings: profile.offerings.map((o) => o.name),
        pillars: profile.contentPillars.map((p) => p.name),
        homepage: site.canonicalOrigin ? `${site.canonicalOrigin}/` : `https://${site.domain}/`,
        count: run.requested,
      },
    };
  },
});
