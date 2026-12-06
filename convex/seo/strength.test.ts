import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { BusinessProfile } from "../brain/types";
import type { SettingKey } from "../lib/settings";
import { newTest, seedOrg, seedStaff, type T } from "../test.helpers";
import { fakeSeoVendors, type FakeCalls, type FakeOptions } from "./fakeVendors.helpers";
import { kdCeilingFrom, percentile } from "./strength";

// Whole searchIntelligence runs (eight stages) can pass the 20 s default under a parallel full suite.
vi.setConfig({ testTimeout: 60_000 });

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: "dentistry" },
  offerings: [{ name: "Dental Implants", category: "Restorative", description: "Titanium implants.", priceInfo: null, url: null, differentiators: [], sourceIds: [] }],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [],
  positioning: { usp: [], proofPoints: [], competitorsNamed: [] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [],
  contentPillars: [],
  gaps: [],
};

const SITE = "abcdental.example";

describe("rules", () => {
  test("percentile interpolates between ranks", () => {
    expect(percentile([10, 20, 30, 40, 50], 0.75)).toBe(40);
    expect(percentile([40, 10, 30, 20], 0.75)).toBeCloseTo(32.5);
    expect(percentile([7], 0.75)).toBe(7);
  });

  test("kdCeilingFrom: the 75th percentile, the default below the minimum sample, the default as a floor", () => {
    const opts = { minKeywords: 4, defaultCeiling: 20 };
    expect(kdCeilingFrom([30, 40, 50, 60], opts)).toEqual({ kdCeiling: 53, usedDefault: false });
    expect(kdCeilingFrom([30, 40, 50], opts)).toEqual({ kdCeiling: 20, usedDefault: true });
    expect(kdCeilingFrom([], opts)).toEqual({ kdCeiling: 20, usedDefault: true });
    expect(kdCeilingFrom([2, 3, 5, 8], opts)).toEqual({ kdCeiling: 20, usedDefault: true });
  });
});

// ── The strength stage in a run ──────────────────────────────────────────────────────────

let calls: FakeCalls;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

const dfsOk = (items: unknown[], cost = 0.03) =>
  new Response(JSON.stringify({ status_code: 20000, cost, tasks: [{ status_code: 20000, status_message: "Ok.", cost, result: [{ items }] }] }), { status: 200 });
const dfsTaskError = (code: number, message: string) =>
  new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: code, status_message: message, cost: 0, result: null }] }), { status: 200 });

/** A ranked_keywords item for the site's own domain. kd undefined → no keyword_properties. */
const ranking = (keyword: string, kd: number | undefined, rank = 3) => ({
  keyword_data: {
    keyword,
    keyword_info: { search_volume: 500, cpc: 1 },
    ...(kd === undefined ? {} : { keyword_properties: { keyword_difficulty: kd } }),
    search_intent_info: { main_intent: "commercial" },
  },
  ranked_serp_element: { serp_item: { type: "organic", rank_group: rank, url: `https://${SITE}/p` } },
});

/** Answer ranked_keywords for the site's own domain with `own`; every other call as usual. */
const ownRankings = (own: () => Response): FakeOptions["override"] => (path, task) =>
  path.includes("ranked_keywords") && task.target === SITE ? own() : undefined;

async function runFor(t: T, override: FakeOptions["override"], settings: Partial<Record<SettingKey, number>> = {}) {
  calls = fakeSeoVendors({ override });
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: SITE, timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  await t.run(async (ctx) => {
    await ctx.db.insert("businessProfiles", { orgId: owner.orgId, siteId, version: 1, data: PROFILE, status: "confirmed", generatedBy: "run1", createdAt: 0 });
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    for (const [key, value] of Object.entries(settings)) await ctx.db.insert("settings", { scope: "global", key, value, updatedAt: 0 });
  });
  const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
  await drain(t);
  const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
  return { owner, siteId, run };
}

describe("strength stage", () => {
  test("an established site: 75th-percentile KD of its top-10 rankings; its metrics go to the cache", async () => {
    const t = newTest();
    const kds = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 15];
    const items = [...kds.map((kd, i) => ranking(`implant topic ${i}`, kd)), ranking("no kd here", undefined)];
    const { run } = await runFor(t, ownRankings(() => dfsOk(items)));

    expect(run.status).toBe("completed");
    // kds sorted: 10 15 20 30 40 50 60 70 80 90 100 → p75 at index 7.5 = 75
    expect(run.kdCeiling).toBe(75);
    expect(run.stats).toMatchObject({ strengthRanked: 12, strengthSample: 11, strengthDefault: 0 });
    expect(run.stats.strengthFailed).toBeUndefined();

    const own = calls.dfs.filter((c) => c.path.includes("ranked_keywords") && c.task.target === SITE);
    expect(own).toHaveLength(1);
    expect(own[0].task).toMatchObject({ limit: 500, filters: [["ranked_serp_element.serp_item.rank_group", "<=", 10]] });

    const cached = await t.run((ctx) => ctx.db.query("keywordCache").collect());
    expect(cached.find((c) => c.keyword === "implant topic 0")).toMatchObject({ kd: 10, volume: 500 });
  });

  test("a new site (too few rankings) gets seo.defaultKdCeiling", async () => {
    const t = newTest();
    const { run } = await runFor(t, ownRankings(() => dfsOk([ranking("one", 60), ranking("two", 70)])), { "seo.defaultKdCeiling": 15 });
    expect(run.status).toBe("completed");
    expect(run.kdCeiling).toBe(15);
    expect(run.stats).toMatchObject({ strengthRanked: 2, strengthSample: 2, strengthDefault: 1 });
  });

  test("no rankings at all (DataForSEO 'no results') → default", async () => {
    const t = newTest();
    const { run } = await runFor(t, ownRankings(() => dfsTaskError(40102, "No Search Results.")));
    expect(run.status).toBe("completed");
    expect(run.kdCeiling).toBe(20);
    expect(run.stats).toMatchObject({ strengthRanked: 0, strengthDefault: 1 });
  });

  test("a call DataForSEO rejects falls back to the default; the run goes on", async () => {
    const t = newTest();
    const { run } = await runFor(t, ownRankings(() => dfsTaskError(40501, "Invalid Field.")));
    expect(run.status).toBe("completed");
    expect(run.kdCeiling).toBe(20);
    expect(run.stats).toMatchObject({ strengthFailed: 1, strengthDefault: 1 });
  });

  test("out of credits fails the run", async () => {
    const t = newTest();
    const { run } = await runFor(t, ownRankings(() => dfsTaskError(40200, "Payment Required.")));
    expect(run.status).toBe("failed");
    expect(run.kdCeiling).toBeUndefined();
  });

  test("staff see the ceiling with the run status; the owner doesn't", async () => {
    const t = newTest();
    const { owner, siteId } = await runFor(t, ownRankings(() => dfsOk([])));
    const staff = await seedStaff(t, "assigned", "editor", [owner.orgId]);
    expect(await staff.as.query(api.seo.public.staffRunStatus, { siteId, orgId: owner.orgId })).toMatchObject({ status: "completed", kdCeiling: 20 });
    expect(await owner.as.query(api.seo.public.runStatus, { siteId })).not.toHaveProperty("kdCeiling");
  });
});
