import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { BusinessProfile } from "../brain/types";
import { restartRun } from "../ops/runs";
import { expectAppError, newTest, seedOrg, seedStaff, type T } from "../test.helpers";
import { fakeSeoVendors } from "./fakeVendors.helpers";

// Whole searchIntelligence runs (eight stages) can pass the 20 s default under a parallel full suite.
vi.setConfig({ testTimeout: 60_000 });

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: null },
  offerings: [{ name: "Implants", category: "Restorative", description: "Titanium implants.", priceInfo: "₹25,000", url: null, differentiators: [], sourceIds: [] }],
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

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

/** An org with a site; `live` makes it active with a confirmed profile, otherwise it waits in brain_review with a draft. */
async function setup(t: T, opts: { live: boolean } = { live: true }) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  await t.run(async (ctx) => {
    await ctx.db.insert("businessProfiles", {
      orgId: owner.orgId, siteId, version: 1, data: PROFILE, status: opts.live ? "confirmed" : "draft", generatedBy: "run1", createdAt: 0,
    });
    await ctx.db.patch(siteId, opts.live ? { status: "active", profileVersion: 1 } : { status: "brain_review" });  });
  return { owner, siteId };
}

const seoRuns = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("seoRuns").withIndex("by_site_started", (q) => q.eq("siteId", siteId)).collect());
const registry = (t: T, seoRunId: Id<"seoRuns">) =>
  t.run(async (ctx) => (await ctx.db.query("workflowRuns").collect()).find((r) => r.entityId === seoRunId)!);

describe("searchIntelligence run (M07.1 skeleton)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeSeoVendors();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("the owner's first profile confirm starts an onboarding run, which completes", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t, { live: false });
    await owner.as.mutation(api.brain.public.confirmProfile, { siteId, version: 1 });

    const [run] = await seoRuns(t, siteId);
    expect(run).toMatchObject({ trigger: "onboarding", status: "running", startedBy: owner.userId, costUsd: 0 });
    expect(run.workflowId).toBeDefined();
    expect(await owner.as.query(api.seo.public.runStatus, { siteId })).toMatchObject({ status: "running", stageLabel: "Starting" });

    await drain(t);
    const [done] = await seoRuns(t, siteId);
    expect(done).toMatchObject({ status: "completed", stage: "done" });
    // The site has no competitors: the run derived some from the (fake) Google results.
    expect(done.stats.competitorsDerived).toBeGreaterThan(0);
    const derived = await t.run((ctx) => ctx.db.query("competitors").withIndex("by_site_domain", (q) => q.eq("siteId", siteId)).collect());
    expect(derived.length).toBe(done.stats.competitorsDerived);
    expect(derived.every((c) => c.source === "derived" && c.active)).toBe(true);
    expect(done.endedAt).toBeDefined();
    expect(await registry(t, done._id)).toMatchObject({ name: "searchIntelligence", status: "completed", siteId, entityTable: "seoRuns" });
    expect(await owner.as.query(api.seo.public.runStatus, { siteId })).toMatchObject({ status: "completed", progress: 100, stageLabel: "Done" });
  });

  test("confirming a later profile version does not start another run", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await t.run((ctx) =>
      ctx.db.insert("businessProfiles", { orgId: owner.orgId, siteId, version: 2, data: PROFILE, status: "draft", generatedBy: "run2", createdAt: 1 }),
    );
    await owner.as.mutation(api.brain.public.confirmProfile, { siteId, version: 2 });
    expect(await seoRuns(t, siteId)).toHaveLength(0);
  });

  test("needs a live site with a confirmed profile; one run at a time", async () => {
    const t = newTest();
    const { siteId: waiting } = await setup(t, { live: false });
    await expectAppError(t.mutation(internal.seo.internal.startForSite, { siteId: waiting }), "INVALID_TRANSITION");

    const t2 = newTest();
    const { siteId } = await setup(t2);
    const first = await t2.mutation(internal.seo.internal.startForSite, { siteId });
    expect(first).not.toBeNull();
    expect(await t2.mutation(internal.seo.internal.startForSite, { siteId })).toBeNull();
    await drain(t2);
    const again = await t2.mutation(internal.seo.internal.startForSite, { siteId });
    expect(again).not.toBeNull();
    expect((await seoRuns(t2, siteId)).map((r) => r.trigger)).toEqual(["manual", "manual"]);
  });

  test("a run fails when the site stops being live, and a restart completes it", async () => {
    const t = newTest();
    const { siteId } = await setup(t);
    const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await t.run((ctx) => ctx.db.patch(siteId, { status: "paused" }));
    await drain(t);
    expect((await seoRuns(t, siteId))[0]).toMatchObject({ status: "failed", lastError: "INVALID_TRANSITION: Site is paused" });

    await t.run((ctx) => ctx.db.patch(siteId, { status: "active" }));
    await t.run(async (ctx) => restartRun(ctx, (await ctx.db.query("workflowRuns").collect()).find((r) => r.entityId === seoRunId)!));
    await drain(t);
    const [run] = await seoRuns(t, siteId);
    expect(run).toMatchObject({ status: "completed", stage: "done" });
    expect(run.lastError).toBeUndefined();
    expect(await registry(t, seoRunId)).toMatchObject({ status: "completed", restarts: 1 });
  });

  test("recordStage adds up counts and cost", async () => {
    const t = newTest();
    const { siteId } = await setup(t);
    const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;
    await t.mutation(internal.seo.internal.recordStage, { seoRunId, stage: "expansion", stats: { cacheHits: 3, cacheMisses: 2 }, costUsd: 0.01 });
    await t.mutation(internal.seo.internal.recordStage, { seoRunId, stage: "expansion", stats: { cacheHits: 1 }, costUsd: 0.02 });
    const [run] = await seoRuns(t, siteId);
    expect(run.stats).toEqual({ cacheHits: 4, cacheMisses: 2 });
    expect(run.costUsd).toBeCloseTo(0.03);
    expect(run.stage).toBe("expansion");
  });
});

describe("seo read side: tenancy", () => {
  test("other orgs and unassigned staff can't read a site's run; the owner doesn't see cost", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await t.mutation(internal.seo.internal.startForSite, { siteId });
    const other = await seedOrg(t, "other");
    await expectAppError(other.as.query(api.seo.public.runStatus, { siteId }));

    const stranger = await seedStaff(t, "stranger", "editor");
    await expectAppError(stranger.as.query(api.seo.public.staffRunStatus, { siteId, orgId: owner.orgId }));
    const assigned = await seedStaff(t, "assigned", "editor", [owner.orgId]);
    expect(await assigned.as.query(api.seo.public.staffRunStatus, { siteId, orgId: owner.orgId })).toMatchObject({ status: "running", costUsd: 0 });
    await expectAppError(assigned.as.query(api.seo.public.staffRunStatus, { siteId, orgId: other.orgId }));

    const own = await owner.as.query(api.seo.public.runStatus, { siteId });
    expect(own).not.toHaveProperty("costUsd");
  });
});

describe("opportunities (M07.11)", () => {
  const INPUTS = { volume: 100, kd: 10, trafficPotential: 7, relevance: 0.9, intentValue: 0.8, winnability: 1, freshness: 1 };

  /** A run with scored clusters (name → score, winnability) and the given status, started at `startedAt`. */
  async function scoredRun(
    t: T,
    o: { orgId: Id<"organizations">; siteId: Id<"sites"> },
    status: "running" | "completed",
    startedAt: number,
    clusters: { name: string; score?: number; winnability?: number; covered?: string; archived?: boolean }[],
  ) {
    return await t.run(async (ctx) => {
      const runId = await ctx.db.insert("seoRuns", { ...o, trigger: "manual", status, stage: "done", stats: {}, costUsd: 1.5, startedAt });
      const ids: Id<"clusters">[] = [];
      for (const c of clusters) {
        const keywords = [`${c.name} cost`, `best ${c.name}`];
        const clusterId = await ctx.db.insert("clusters", {
          ...o,
          name: c.name,
          primaryKeyword: keywords[0],
          keywords,
          method: "serp",
          ...(c.score === undefined ? {} : { score: c.score, inputs: { ...INPUTS, winnability: c.winnability ?? 1 } }),
          coveredByUrl: c.covered,
          runId,
          status: c.archived ? "archived" : "active",
        });
        for (const [i, keyword] of keywords.entries()) {
          await ctx.db.insert("siteKeywords", {
            ...o, keyword, source: "expansion", volume: 10 * (i + 1), kd: 5, intent: "commercial", relevance: 0.9,
            serpUrls: ["a.com/x"], clusterId, excluded: false, runId,
          });
        }
        ids.push(clusterId);
      }
      return ids;
    });
  }

  test("the newest completed run's scored clusters, best first; keywords by volume", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const o = { orgId: owner.orgId, siteId };
    await scoredRun(t, o, "completed", 1, [{ name: "old", score: 100, archived: true }]);
    const [, implants] = await scoredRun(t, o, "completed", 2, [
      { name: "veneers", score: 40, winnability: 0.4 },
      { name: "implants", score: 100, covered: "https://acme.example/implants" },
      { name: "braces", score: 10, winnability: 0 },
    ]);
    // A newer run that is still going: its clusters are unscored or partly scored.
    await scoredRun(t, o, "running", 3, [{ name: "new", score: 100 }, { name: "pending" }]);

    const res = await owner.as.query(api.seo.public.clusters, { siteId });
    expect(res).toMatchObject({ total: 3, covered: 1 });
    expect(res!.clusters.map((c) => [c.name, c.reach])).toEqual([
      ["implants", "within_reach"],
      ["veneers", "stretch"],
      ["braces", "out_of_reach"],
    ]);
    expect(res!.clusters[0]).toMatchObject({ keywordCount: 2, coveredByUrl: "https://acme.example/implants", used: false });
    expect(res!.clusters[0]).not.toHaveProperty("inputs");
    expect((await owner.as.query(api.seo.public.clusters, { siteId, limit: 1 }))!.clusters).toHaveLength(1);

    const kws = await owner.as.query(api.seo.public.clusterKeywords, { clusterId: implants });
    expect(kws.map((k) => [k.keyword, k.primary])).toEqual([
      ["best implants", false],
      ["implants cost", true],
    ]);
    expect(kws[0]).not.toHaveProperty("relevance");
  });

  test("without a completed run, the newest run's scored set; null before any scoring", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    expect(await owner.as.query(api.seo.public.clusters, { siteId })).toBeNull();
    await scoredRun(t, { orgId: owner.orgId, siteId }, "running", 1, [{ name: "pending" }]);
    expect(await owner.as.query(api.seo.public.clusters, { siteId })).toBeNull();
    await scoredRun(t, { orgId: owner.orgId, siteId }, "running", 2, [{ name: "implants", score: 100 }]);
    expect((await owner.as.query(api.seo.public.clusters, { siteId }))!.clusters.map((c) => c.name)).toEqual(["implants"]);
  });

  test("staff see score inputs and keyword detail; other orgs and unassigned staff are refused", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const [clusterId] = await scoredRun(t, { orgId: owner.orgId, siteId }, "completed", 1, [{ name: "implants", score: 100 }]);

    const other = await seedOrg(t, "other");
    await expectAppError(other.as.query(api.seo.public.clusters, { siteId }));
    await expectAppError(other.as.query(api.seo.public.clusterKeywords, { clusterId }));

    const stranger = await seedStaff(t, "stranger", "editor");
    await expectAppError(stranger.as.query(api.seo.public.staffClusters, { siteId, orgId: owner.orgId }));
    await expectAppError(stranger.as.query(api.seo.public.staffClusterKeywords, { clusterId }));
    const assigned = await seedStaff(t, "assigned", "editor", [owner.orgId]);
    await expectAppError(assigned.as.query(api.seo.public.staffClusters, { siteId, orgId: other.orgId }));

    const res = await assigned.as.query(api.seo.public.staffClusters, { siteId, orgId: owner.orgId });
    expect(res!.clusters[0]).toMatchObject({ method: "serp", inputs: { trafficPotential: 7 } });
    const kws = await assigned.as.query(api.seo.public.staffClusterKeywords, { clusterId, orgId: owner.orgId });
    expect(kws[0]).toMatchObject({ relevance: 0.9, source: "expansion", serpChecked: true });
  });
});
