import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { keywordSeedsPrompt, keywordSeedsSchema } from "../ai/prompts/keywordSeeds";
import type { BusinessProfile } from "../brain/types";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { rankedKeywords } from "./clients/dataforseo";
import { recordSpend, storeKeywords } from "./dfs";

const notNull = <T>(x: T | null): x is T => x !== null;

/**
 * M07.5 seed builder (architecture §6.3 step 1). Seeds are the starting phrases the expansion stage
 * (M07.6) sends to DataForSEO. Three sources, in this order of priority:
 *
 *   profile_seed  the offering names
 *   llm_seed      from M01 `keyword_seeds` (Sonnet): each offering's head terms (how people search
 *                 for it) × the business's cities and the modifiers "cost", "best", "near me"
 *                 (cities and "near me" for local businesses), then 30–60 phrases from pain points
 *                 and questions. Without the LLM, short offering names get those modifiers instead.
 *   competitor    what each competitor ranks top 20 for (DataForSEO ranked_keywords), its own
 *                 brand terms dropped; the metrics that come with them go into keywordCache
 *
 * Capped at `seo.maxSeeds`, in that order. GSC seeds (top and striking-distance queries) join in
 * milestone 12. Saved to `siteKeywords` for the run; a keyword already there from an earlier run
 * is moved to this run.
 */

const MAX_WORDS = 7;
const MAX_CHARS = 80;
/** Most cities combined with offerings (a business in many cities is national, not local). */
const MAX_CITIES = 5;

/** A search phrase as we store it: lowercase, letters (with their combining marks, e.g. Devanagari vowel signs)/digits/spaces/'&-, 1–7 words, ≤ 80 chars. Null if unusable. */
export function cleanSeed(raw: string): string | null {
  const s = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s'&-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.length > MAX_CHARS) return null;
  const words = s.split(" ").length;
  return words <= MAX_WORDS && /\p{L}/u.test(s) ? s : null;
}

/** The business's cities, when it serves a few of them (local); empty for national businesses. */
export function localCities(profile: BusinessProfile): string[] {
  const cities = [...new Set(profile.locations.map((l) => cleanSeed(l.city)).filter((c): c is string => Boolean(c)))];
  return cities.length > 0 && cities.length <= MAX_CITIES ? cities : [];
}

/** Terms short enough to combine with a city or modifier (longer offering names are marketing phrases, not searches). */
const MAX_MODIFIED_WORDS = 4;

/**
 * `terms` as given, then each short one with the cities, then with the modifiers "cost", "best"
 * (and "near me", "best … in <city>" when local). Most important first.
 */
export function withModifiers(terms: string[], cities: string[]): string[] {
  const clean = [...new Set(terms.map(cleanSeed).filter((t): t is string => Boolean(t)))];
  const short = clean.filter((t) => t.split(" ").length <= MAX_MODIFIED_WORDS);
  const out: Array<string | null> = [...clean];
  for (const t of short) for (const c of cities) out.push(cleanSeed(`${t} ${c}`));
  for (const t of short) {
    out.push(/\bfree\b/.test(t) ? null : cleanSeed(`${t} cost`), cleanSeed(`best ${t}`));
    if (cities.length) out.push(cleanSeed(`${t} near me`), ...cities.map((c) => cleanSeed(`best ${t} in ${c}`)));
  }
  return [...new Set(out.filter((s): s is string => Boolean(s)))];
}

/** The offering names as seeds. */
export function offeringNames(profile: BusinessProfile): string[] {
  return [...new Set(profile.offerings.map((o) => cleanSeed(o.name)).filter(notNull))];
}

/**
 * Profile seeds without the LLM: the offering names with modifiers. (With it, the LLM's head terms
 * get the modifiers instead: offering names are often marketing phrases nobody searches with
 * "best" or "cost".) Content pillars are themes, not searches; the LLM turns them into phrases.
 */
export function profileSeeds(profile: BusinessProfile): string[] {
  return withModifiers(
    profile.offerings.map((o) => o.name),
    localCities(profile),
  );
}

/** The brand part of a competitor's domain ("www.practo.com" → "practo"), for dropping its brand terms. */
export function brandOf(domain: string): string {
  const host = domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  const labels = host.split(".");
  // example.co.in → example; example.com → example
  const i = labels.length >= 3 && labels.at(-2)!.length <= 3 ? labels.length - 3 : labels.length - 2;
  return labels[Math.max(0, i)] ?? host;
}

/** The keyword contains the brand (spaces and punctuation ignored); brands under 3 letters never match. */
export const isBranded = (keyword: string, brand: string) => brand.length >= 3 && keyword.replace(/[\s'&-]/g, "").includes(brand.replace(/-/g, ""));

/** What the profile says that matters for keyword ideas (no voice, rules or link targets). */
export function profileForSeeds(p: BusinessProfile): string {
  return JSON.stringify({
    business: { name: p.identity.name, type: p.identity.businessType, industry: p.identity.industry, subIndustry: p.identity.subIndustry },
    offerings: p.offerings.map((o) => ({ name: o.name, category: o.category, description: o.description })),
    audiences: p.audiences.map((a) => ({ persona: a.persona, painPoints: a.painPoints, goals: a.goals, objections: a.objections })),
    contentPillars: p.contentPillars.map((c) => ({ name: c.name, description: c.description })),
    locations: p.locations.map((l) => [l.city, l.region, l.country, l.serviceArea].filter(Boolean).join(", ")),
  });
}

// ── Data ─────────────────────────────────────────────────────────────────────────────────

export const seedsInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    if (!site.profileVersion) throw appError("INVALID_TRANSITION", "The site has no confirmed profile");
    const profile = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_version", (q) => q.eq("siteId", site._id).eq("version", site.profileVersion!))
      .unique();
    if (!profile) throw appError("NOT_FOUND", `Profile version ${site.profileVersion} not found`);
    const scope = { siteId: site._id, orgId: site.orgId };
    const competitors = (await ctx.db.query("competitors").withIndex("by_site_domain", (q) => q.eq("siteId", site._id)).collect())
      .filter((c) => c.active && c.domain !== site.domain)
      .sort((a, b) => (a.source === b.source ? a.createdAt - b.createdAt : a.source === "owner" ? -1 : 1));
    return {
      orgId: site.orgId,
      siteId: site._id,
      locationCode: site.locale.dataforseoLocationCode,
      language: site.locale.language,
      country: site.locale.countryCode,
      profile: profile.data as BusinessProfile,
      competitors: competitors.slice(0, await getSetting(ctx, "seo.seedCompetitors", scope)).map((c) => c.domain),
      maxSeeds: await getSetting(ctx, "seo.maxSeeds", scope),
      competitorLimit: await getSetting(ctx, "seo.competitorSeedLimit", scope),
    };
  },
});

const sourceValidator = v.union(v.literal("profile_seed"), v.literal("llm_seed"), v.literal("competitor"));

/** Upsert seeds into siteKeywords for the run (first source wins within a run). */
export const saveSeeds = internalMutation({
  args: { seoRunId: v.id("seoRuns"), seeds: v.array(v.object({ keyword: v.string(), source: sourceValidator })) },
  handler: async (ctx, { seoRunId, seeds }): Promise<number> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    let added = 0;
    for (const { keyword, source } of seeds) {
      const existing: Doc<"siteKeywords"> | null = await ctx.db
        .query("siteKeywords")
        .withIndex("by_site_keyword", (q) => q.eq("siteId", run.siteId).eq("keyword", keyword))
        .first();
      if (existing?.runId === seoRunId) continue;
      if (existing) {
        // Moves to this run: the last run's SERP and cluster don't carry over.
        await ctx.db.patch(existing._id, { source, runId: seoRunId, excluded: false, excludeReason: undefined, serpUrls: undefined, clusterId: undefined });
      } else {
        await ctx.db.insert("siteKeywords", { orgId: run.orgId, siteId: run.siteId, keyword, source, excluded: false, runId: seoRunId });
      }
      added++;
    }
    return added;
  },
});

// ── Stage ────────────────────────────────────────────────────────────────────────────────

/** Errors that end the run rather than just skipping one seed source. */
const fatal = (e: unknown) => isAppError(e) && ["VENDOR_AUTH", "INSUFFICIENT_CREDITS", "CONFIG_MISSING"].includes(e.data.code);

export const build = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ seeds: number }> => {
    const input = await ctx.runQuery(internal.seo.seeds.seedsInput, { seoRunId });
    const run = { seoRunId, stage: "seeds" };
    const where = { locationCode: input.locationCode, language: input.language };
    const stats: Record<string, number> = {};

    const names = offeringNames(input.profile);
    let fromProfile = names;

    // LLM seeds. A retryable failure retries the step; a lasting one (budget, kill switch, bad
    // output) only costs the LLM seeds, since the other sources still make a run.
    let fromLlm: string[] = [];
    const cities = localCities(input.profile);
    try {
      const r = await runAi(ctx, {
        prompt: keywordSeedsPrompt,
        vars: {
          market: { language: input.language, country: input.country, local: cities.length > 0, cities },
          profile: profileForSeeds(input.profile),
          existing: names.slice(0, 150),
        },
        schema: keywordSeedsSchema,
        context: { orgId: input.orgId, siteId: input.siteId },
      });
      const heads = r.output.headTerms.flatMap((h) => h.terms.slice(0, 3)).map(cleanSeed).filter(notNull);
      const phrases = r.output.keywords.map(cleanSeed).filter(notNull).slice(0, 80);
      fromLlm = [...withModifiers(heads, cities), ...phrases];
      await recordSpend(ctx, run, r.costUsd, {});
    } catch (e) {
      if (!isAppError(e) || e.data.retryable) throw e;
      stats.llmSeedsFailed = 1;
      fromProfile = profileSeeds(input.profile);
    }

    // Competitor rankings: their top-20 keywords minus their own brand.
    const fromCompetitors: string[] = [];
    for (const domain of input.competitors) {
      try {
        const r = await rankedKeywords(domain, { ...where, maxPosition: 20, limit: input.competitorLimit });
        await recordSpend(ctx, run, r.costUsd, { dfsCalls: 1 });
        await storeKeywords(ctx, r.keywords, where);
        const brand = brandOf(domain);
        for (const k of r.keywords) {
          const s = cleanSeed(k.keyword);
          if (s && !isBranded(s, brand)) fromCompetitors.push(s);
        }
      } catch (e) {
        if (fatal(e) || !isAppError(e) || e.data.retryable) throw e;
        stats.competitorsFailed = (stats.competitorsFailed ?? 0) + 1;
      }
    }

    const seen = new Set<string>();
    const seeds: Array<{ keyword: string; source: "profile_seed" | "llm_seed" | "competitor" }> = [];
    for (const [list, source] of [
      [fromProfile, "profile_seed"],
      [fromLlm, "llm_seed"],
      [fromCompetitors, "competitor"],
    ] as const) {
      for (const keyword of list) {
        if (seeds.length >= input.maxSeeds) break;
        if (seen.has(keyword)) continue;
        seen.add(keyword);
        seeds.push({ keyword, source });
      }
    }
    if (seeds.length === 0) throw appError("VALIDATION_FAILED", "No keyword seeds: the profile has no offerings and no other source gave any");
    for (let i = 0; i < seeds.length; i += 500) await ctx.runMutation(internal.seo.seeds.saveSeeds, { seoRunId, seeds: seeds.slice(i, i + 500) });

    const count = (s: string) => seeds.filter((x) => x.source === s).length;
    await recordSpend(ctx, run, 0, {
      ...stats,
      seeds: seeds.length,
      seedsProfile: count("profile_seed"),
      seedsLlm: count("llm_seed"),
      seedsCompetitor: count("competitor"),
    });
    return { seeds: seeds.length };
  },
});
