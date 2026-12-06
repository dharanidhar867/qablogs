import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { BusinessProfile } from "../brain/types";
import { newTest, seedOrg, type T } from "../test.helpers";
import { fakeSeoVendors, volumeOf, type FakeCalls } from "./fakeVendors.helpers";
import { brandOf, cleanSeed, localCities, profileSeeds, withModifiers } from "./seeds";

// Whole searchIntelligence runs (eight stages) can pass the 20 s default under a parallel full suite.
vi.setConfig({ testTimeout: 60_000 });

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: "dentistry" },
  offerings: [
    { name: "Dental Implants", category: "Restorative", description: "Titanium implants.", priceInfo: null, url: null, differentiators: [], sourceIds: [] },
    { name: "Teeth whitening (in-clinic)", category: "Cosmetic", description: "Whitening.", priceInfo: null, url: null, differentiators: [], sourceIds: [] },
  ],
  locations: [{ city: "Pune", region: "Maharashtra", country: "IN", serviceArea: null, isHQ: true }],
  audiences: [{ persona: "Adults missing a tooth", painPoints: ["fear of pain"], goals: ["eat normally"], objections: ["cost"], sophistication: "novice" }],
  positioning: { usp: [], proofPoints: [], competitorsNamed: [] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [],
  contentPillars: [{ name: "Oral hygiene", description: "Daily care.", relatedOfferings: [] }],
  gaps: [],
};

describe("seed rules", () => {
  test("cleanSeed: lowercase, punctuation out, 1–7 words", () => {
    expect(cleanSeed("  Teeth Whitening (In-Clinic)! ")).toBe("teeth whitening in-clinic");
    expect(cleanSeed("what's the cost?")).toBe("what's the cost");
    expect(cleanSeed("दांत का इलाज")).toBe("दांत का इलाज");
    expect(cleanSeed("one two three four five six seven eight")).toBeNull();
    expect(cleanSeed("!!! 123")).toBeNull();
  });

  test("local business: offering names first, then with the city, then modifiers; pillars aren't seeds", () => {
    const seeds = profileSeeds(PROFILE);
    expect(seeds.slice(0, 2)).toEqual(["dental implants", "teeth whitening in-clinic"]);
    expect(seeds.some((s) => s.includes("oral hygiene"))).toBe(false);
    expect(seeds).toEqual(expect.arrayContaining(["dental implants pune", "dental implants cost", "best dental implants", "dental implants near me", "best dental implants in pune"]));
    expect(seeds.indexOf("dental implants pune")).toBeLessThan(seeds.indexOf("dental implants cost"));
    expect(new Set(seeds).size).toBe(seeds.length);
  });

  test("long offering names are kept as they are, without modifiers", () => {
    const seeds = withModifiers(["Back-office paperwork without the keyboard", "AI chatbot"], ["pune"]);
    expect(seeds).toContain("back-office paperwork without the keyboard");
    expect(seeds.filter((s) => s.startsWith("back-office"))).toHaveLength(1);
    expect(seeds).toEqual(expect.arrayContaining(["ai chatbot pune", "ai chatbot cost", "best ai chatbot", "ai chatbot near me"]));
    expect(withModifiers(["free audit"], [])).toEqual(["free audit", "best free audit"]);
  });

  test("a business in many cities is national: no city or 'near me' seeds", () => {
    const national = { ...PROFILE, locations: ["Pune", "Mumbai", "Delhi", "Chennai", "Kolkata", "Jaipur"].map((city) => ({ ...PROFILE.locations[0], city })) };
    expect(localCities(national)).toEqual([]);
    const seeds = profileSeeds(national);
    expect(seeds.some((s) => s.includes("pune") || s.includes("near me"))).toBe(false);
    expect(seeds).toContain("dental implants cost");
  });

  test("brandOf takes the registrable name", () => {
    expect(brandOf("www.practo.com")).toBe("practo");
    expect(brandOf("https://smile-clinic.co.in/about")).toBe("smile-clinic");
    expect(brandOf("clovedental.in")).toBe("clovedental");
  });
});

// ── The seeds stage in a run ─────────────────────────────────────────────────────────────

let llm: "ok" | "kill" = "ok";
let calls: FakeCalls;

beforeEach(() => {
  llm = "ok";
  calls = fakeSeoVendors({
    seeds: {
      headTerms: [{ offering: "Dental Implants", terms: ["Tooth implant", "dental implants"] }],
      keywords: ["How long do dental implants last?", "implants vs bridges", "dental implants", "x".repeat(90)],
    },
  });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

async function liveSite(t: T, competitors: Array<{ domain: string; source: "owner" | "derived"; active?: boolean }> = []) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abcdental.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  await t.run(async (ctx) => {
    await ctx.db.insert("businessProfiles", { orgId: owner.orgId, siteId, version: 1, data: PROFILE, status: "confirmed", generatedBy: "run1", createdAt: 0 });
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    for (const [i, c] of competitors.entries()) {
      await ctx.db.insert("competitors", { orgId: owner.orgId, siteId, domain: c.domain, source: c.source, active: c.active ?? true, createdAt: i });
    }
    if (llm === "kill") await ctx.db.insert("settings", { scope: "global", key: "ai.killSwitch", value: true, updatedAt: 0 });
  });
  return { owner, siteId };
}

const keywords = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("siteKeywords").withIndex("by_site_keyword", (q) => q.eq("siteId", siteId)).collect());
const runOf = (t: T, id: Id<"seoRuns">) => t.run((ctx) => ctx.db.get(id));

describe("seeds stage", () => {
  test("profile, LLM and competitor seeds are saved with their source; cost and counts on the run", async () => {
    const t = newTest();
    const { siteId } = await liveSite(t, [
      { domain: "clovedental.in", source: "derived" },
      { domain: "www.smileclinic.example", source: "owner" },
      { domain: "gone.example", source: "owner", active: false },
    ]);
    const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await drain(t);

    const run = (await runOf(t, seoRunId))!;
    expect(run.status).toBe("completed");
    const rows = await keywords(t, siteId);
    const by = (k: string) => rows.find((r) => r.keyword === k);
    expect(by("dental implants")).toMatchObject({ source: "profile_seed", excluded: false, runId: seoRunId });
    expect(by("tooth implant cost")).toMatchObject({ source: "llm_seed" });
    expect(by("how long do dental implants last")).toMatchObject({ source: "llm_seed" });
    // Head terms get the modifiers too.
    expect(by("tooth implant")).toMatchObject({ source: "llm_seed" });
    expect(by("best tooth implant in pune")).toMatchObject({ source: "llm_seed" });
    // Already a profile seed: the profile source wins.
    expect(by("dental implants pune")).toMatchObject({ source: "llm_seed" });
    // With the LLM, offering names are seeds as they are; the head terms carry the modifiers.
    expect(rows.filter((r) => r.source === "profile_seed").map((r) => r.keyword).sort()).toEqual(["dental implants", "teeth whitening in-clinic"]);
    expect(by("root canal treatment pune")).toMatchObject({ source: "competitor" });
    // The competitor's own brand is dropped; too-long phrases are dropped.
    expect(by("clove dental pune")).toBeUndefined();
    expect(by("smile clinic pune")).toBeUndefined();
    expect(rows.some((r) => r.keyword.startsWith("xxx"))).toBe(false);

    // Owner-entered competitor first; inactive ones skipped; top-20 positions only.
    // (The site's own domain is asked later, by the strength stage.)
    const ranked = calls.dfs.filter((c) => c.path.includes("ranked_keywords") && c.task.target !== "abcdental.example").map((c) => c.task);
    expect(ranked.map((c) => c.target)).toEqual(["www.smileclinic.example", "clovedental.in"]);
    expect(ranked[0]).toMatchObject({ location_code: 2356, language_code: "en", filters: [["ranked_serp_element.serp_item.rank_group", "<=", 20]] });

    // Seeds cost: one Sonnet call and two ranked_keywords calls (later stages add their own).
    expect(run.costUsd).toBeGreaterThan(0.002 + 2 * 0.02);
    expect(run.stats).toMatchObject({ seeds: rows.filter((r) => r.source !== "expansion").length, seedsCompetitor: 1 });
    expect(run.stats.seedsLlm).toBe(rows.filter((r) => r.source === "llm_seed").length);
    expect(run.stats.seedsProfile).toBe(rows.filter((r) => r.source === "profile_seed").length);
    // Competitor metrics went into the shared cache for free.
    const cached = await t.run((ctx) => ctx.db.query("keywordCache").collect());
    expect(cached.find((c) => c.keyword === "root canal treatment pune")).toMatchObject({ volume: volumeOf("root canal treatment pune"), kd: 20, locationCode: 2356 });
  });

  test("without the LLM (kill switch) the run still seeds from the profile", async () => {
    llm = "kill";
    const t = newTest();
    const { siteId } = await liveSite(t);
    const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await drain(t);
    const run = (await runOf(t, seoRunId))!;
    expect(run.status).toBe("completed");
    expect(run.stats).toMatchObject({ llmSeedsFailed: 1, seedsLlm: 0 });
    const rows = (await keywords(t, siteId)).filter((r) => r.source !== "expansion");
    expect(rows.every((r) => r.source === "profile_seed")).toBe(true);
    // The relevance check is down too: the rules' verdict stands.
    expect(run.stats).toMatchObject({ relevanceFailed: 1 });
    // The fallback adds the modifiers to the offering names.
    expect(rows.map((r) => r.keyword)).toEqual(expect.arrayContaining(["dental implants pune", "dental implants cost", "best dental implants"]));
  });

  test("a DataForSEO auth failure fails the run", async () => {
    const t = newTest();
    const { siteId } = await liveSite(t, [{ domain: "clovedental.in", source: "owner" }]);
    fakeSeoVendors({ override: (path) => (path.startsWith("ai:") ? undefined : new Response("{}", { status: 401 })) });
    const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await drain(t);
    expect(await runOf(t, seoRunId)).toMatchObject({ status: "failed", lastError: expect.stringContaining("VENDOR_AUTH") });
  });

  test("a later run moves existing keywords to itself instead of duplicating them", async () => {
    const t = newTest();
    const { siteId } = await liveSite(t);
    // No derived competitors, which would give the second run extra seeds.
    await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "seo.derivedCompetitors", value: 0, updatedAt: 0 }));
    const first = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await drain(t);
    const n = (await keywords(t, siteId)).length;
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("siteKeywords").collect())[0];
      await ctx.db.patch(row._id, { excluded: true, excludeReason: "old" });
    });
    const second = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await drain(t);
    const rows = await keywords(t, siteId);
    expect(rows).toHaveLength(n);
    expect(rows.every((r) => r.runId === second && r.excludeReason !== "old")).toBe(true);
    expect(first).not.toBe(second);
  });
});
