import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { BusinessProfile } from "../brain/types";
import type { SettingKey } from "../lib/settings";
import { newTest, seedOrg, type T } from "../test.helpers";
import { funnelFor } from "./expand";
import { fakeSeoVendors, volumeOf, type FakeCalls } from "./fakeVendors.helpers";
import { ruleVerdict } from "./filter";

// Whole searchIntelligence runs (eight stages) can pass the 20 s default under a parallel full suite.
vi.setConfig({ testTimeout: 60_000 });

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: "dentistry" },
  offerings: [{ name: "Dental Implants", category: "Restorative", description: "Titanium implants.", priceInfo: null, url: null, differentiators: [], sourceIds: [] }],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [],
  positioning: { usp: [], proofPoints: [], competitorsNamed: ["Smile Studio"] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [],
  contentPillars: [],
  gaps: [],
};

const SEEDS = {
  headTerms: [{ offering: "Dental Implants", terms: ["tooth implant"] }],
  keywords: ["how long do dental implants last", "abc dental reviews", "smile studio prices"],
};

describe("rules", () => {
  const rules = { minVolume: 10, competitorBrands: ["clovedental", "smilestudio"], ownBrands: ["abcdental"] };
  test("brands first, then volume", () => {
    expect(ruleVerdict({ keyword: "clove dental offers", volume: 900 }, rules)).toBe("competitor_brand");
    expect(ruleVerdict({ keyword: "smile studio prices", volume: 900 }, rules)).toBe("competitor_brand");
    expect(ruleVerdict({ keyword: "abc dental reviews", volume: 900 }, rules)).toBe("own_brand");
    expect(ruleVerdict({ keyword: "implant cost", volume: 9 }, rules)).toBe("low_volume");
    expect(ruleVerdict({ keyword: "implant cost", volume: undefined }, rules)).toBe("low_volume");
    expect(ruleVerdict({ keyword: "implant cost", volume: 10 }, rules)).toBeNull();
  });
  test("funnel from intent", () => {
    expect([funnelFor("informational"), funnelFor("commercial"), funnelFor("transactional"), funnelFor(undefined)]).toEqual(["tofu", "mofu", "bofu", undefined]);
  });
});

let calls: FakeCalls;
beforeEach(() => {
  calls = fakeSeoVendors({ seeds: SEEDS });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

async function runFor(t: T, settings: Partial<Record<SettingKey, number>> = {}) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abcdental.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  await t.run(async (ctx) => {
    await ctx.db.insert("businessProfiles", { orgId: owner.orgId, siteId, version: 1, data: PROFILE, status: "confirmed", generatedBy: "run1", createdAt: 0 });
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    await ctx.db.insert("competitors", { orgId: owner.orgId, siteId, domain: "clovedental.in", source: "owner", active: true, createdAt: 0 });
    for (const [key, value] of Object.entries(settings)) await ctx.db.insert("settings", { scope: "global", key, value, updatedAt: 0 });
  });
  const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
  await drain(t);
  const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
  const rows = await t.run((ctx) => ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect());
  return { siteId, seoRunId, run, rows, by: (k: string) => rows.find((r) => r.keyword === k) };
}

const paths = () => calls.dfs.map((c) => c.path.replace("/dataforseo_labs/google/", "").replace("/keywords_data/google_ads/", "").replace("/live", ""));

describe("expansion → metrics → filter", () => {
  test("a run expands the seeds, measures them and keeps the relevant ones", async () => {
    const t = newTest();
    const { run, rows, by } = await runFor(t, { "seo.expandSeeds": 2 });
    expect(run.status).toBe("completed");

    // Order of paid calls: competitor rankings (seeds), seed volumes, ideas once, then related +
    // suggestions for the 2 highest-volume seeds only.
    const p = paths();
    expect(p.slice(0, 3)).toEqual(["ranked_keywords", "search_volume", "keyword_ideas"]);
    expect(p.filter((x) => x === "keyword_ideas")).toHaveLength(1);
    expect(p.filter((x) => x === "related_keywords")).toHaveLength(2);
    expect(p.filter((x) => x === "keyword_suggestions")).toHaveLength(2);
    const ideasTask = calls.dfs.find((c) => c.path.includes("keyword_ideas"))!.task;
    expect(ideasTask).toMatchObject({ location_code: 2356, language_code: "en", limit: 1000 });

    // Expansion rows, with the Labs metrics as a snapshot.
    expect(by("dental implants guide")).toMatchObject({ source: "expansion", volume: volumeOf("dental implants guide"), kd: 20, intent: "commercial", funnel: "mofu" });
    // Labs data already had KD and intent, so metrics only asked for the seeds' gaps.
    const kdAsked = calls.dfs.filter((c) => c.path.includes("bulk_keyword_difficulty")).flatMap((c) => c.task.keywords as string[]);
    expect(kdAsked).not.toContain("dental implants guide");
    expect(kdAsked).toContain("tooth implant cost");
    expect(by("tooth implant cost")).toMatchObject({ kd: 30, intent: "informational", funnel: "tofu" });

    // Verdicts.
    expect(by("clove dental offers")).toMatchObject({ excluded: true, excludeReason: "competitor_brand" });
    expect(by("smile studio prices")).toMatchObject({ excluded: true, excludeReason: "competitor_brand" });
    expect(by("abc dental reviews")).toMatchObject({ excluded: true, excludeReason: "own_brand" });
    expect(by("rare dental thing")).toMatchObject({ excluded: true, excludeReason: "low_volume" });
    expect(by("dentist jobs mumbai")).toMatchObject({ excluded: true, excludeReason: "not_relevant", relevance: 0.1 });
    expect(by("dental implants guide")).toMatchObject({ excluded: false, relevance: 0.9 });
    expect(by("dental implants guide")!.excludeReason).toBeUndefined();

    const kept = rows.filter((r) => !r.excluded);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept.every((r) => r.volume !== undefined && r.kd !== undefined && r.relevance !== undefined)).toBe(true);
    expect(run.stats).toMatchObject({
      expandedSeeds: 2,
      keywords: rows.length,
      kept: kept.length,
      excludedCompetitorBrand: 2,
      excludedOwnBrand: 1,
      excludedLowVolume: 1,
      excludedNotRelevant: 1,
      relevanceCalls: 1,
    });
    expect(run.costUsd).toBeGreaterThan(0);

    // Then clustering (M07.8): every kept keyword lands in one of the run's clusters, excluded ones in none.
    expect(kept.every((r) => r.clusterId !== undefined)).toBe(true);
    expect(rows.filter((r) => r.excluded).every((r) => r.clusterId === undefined)).toBe(true);
    expect(run.stats.clusters).toBeGreaterThan(0);

    // Then scoring (M07.9): every cluster scored, the best at 100.
    const clusters = await t.run((ctx) => ctx.db.query("clusters").collect());
    expect(clusters.every((c) => c.score !== undefined && c.inputs !== undefined)).toBe(true);
    expect(Math.max(...clusters.map((c) => c.score!))).toBe(100);
    expect(run.stats.clustersScored).toBe(clusters.length);
  });

  test("seo.maxKeywords caps the run, keeping the highest-volume new keywords", async () => {
    const t = newTest();
    const first = await runFor(newTest());
    const seeds = first.rows.filter((r) => r.source !== "expansion").length;
    const { rows } = await runFor(t, { "seo.maxKeywords": seeds + 3 });
    const added = rows.filter((r) => r.source === "expansion");
    expect(added).toHaveLength(3);
    const all = first.rows.filter((r) => r.source === "expansion").map((r) => r.volume ?? 0).sort((a, b) => b - a);
    expect(added.map((r) => r.volume).sort((a, b) => b! - a!)).toEqual(all.slice(0, 3));
  });

  test("relevance runs in batches", async () => {
    const t = newTest();
    const { run, rows } = await runFor(t, { "seo.relevanceBatch": 5 });
    const judged = rows.filter((r) => r.relevance !== undefined).length;
    expect(run.stats.relevanceCalls).toBe(Math.ceil(judged / 5));
    expect(calls.llm.filter((x) => x === "keyword_relevance")).toHaveLength(Math.ceil(judged / 5));
  });

  test("a run where every keyword fails the rules still completes (as in Sandbox mode)", async () => {
    const t = newTest();
    const { run, rows } = await runFor(t, { "seo.minVolumeLocal": 1_000_000 });
    expect(run.status).toBe("completed");
    expect(rows.every((r) => r.excluded && r.excludeReason !== undefined)).toBe(true);
    expect(run.stats).toMatchObject({ kept: 0, relevanceCalls: 0 });
    expect(calls.llm).not.toContain("keyword_relevance");
  });

  test("an expansion call DataForSEO rejects is skipped; the run goes on", async () => {
    const t = newTest();
    calls = fakeSeoVendors({
      seeds: SEEDS,
      override: (path) =>
        path.includes("keyword_suggestions")
          ? new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 40501, status_message: "Invalid Field.", cost: 0, result: null }] }), { status: 200 })
          : undefined,
    });
    const { run } = await runFor(t, { "seo.expandSeeds": 2 });
    expect(run.status).toBe("completed");
    expect(run.stats.expandFailed).toBe(2);
  });
});
