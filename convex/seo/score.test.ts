import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { vectorKey } from "../brain/keys";
import { SETTINGS_DEFAULTS } from "../lib/settings";
import { newTest, seedOrg, type T } from "../test.helpers";
import { bagOfWords, fakeSeoVendors, type FakeCalls } from "./fakeVendors.helpers";
import { clusterInputs, ctrAt, normaliseScores, ownRankingUrl, winnability, type ScoreSettings } from "./score";

const SETTINGS: ScoreSettings = {
  ctrCurve: SETTINGS_DEFAULTS["seo.ctrCurve"],
  realisticPosition: 4,
  intentWeights: SETTINGS_DEFAULTS["seo.intentWeights"],
  winnabilityFalloff: 25,
  kdCeiling: 20,
};

describe("rules", () => {
  test("ctrAt: the curve, its last value past the end", () => {
    expect(ctrAt(SETTINGS.ctrCurve, 4)).toBe(0.07);
    expect(ctrAt(SETTINGS.ctrCurve, 3.6)).toBe(0.07);
    expect(ctrAt(SETTINGS.ctrCurve, 15)).toBe(0.018);
    expect(ctrAt({}, 3)).toBe(0);
  });

  test("winnability: 1 up to the ceiling, then down to 0 at ceiling + falloff", () => {
    expect(winnability(20, 20, 25)).toBe(1);
    expect(winnability(30, 20, 25)).toBeCloseTo(0.6);
    expect(winnability(45, 20, 25)).toBe(0);
    expect(winnability(80, 20, 25)).toBe(0);
  });

  test("clusterInputs", () => {
    const members = [
      { keyword: "implant cost", volume: 300, kd: 30, intent: "commercial", relevance: 1 },
      { keyword: "implant price", volume: 100, kd: 10, intent: "transactional", relevance: 0.6 },
    ];
    expect(clusterInputs(members, "implant cost", SETTINGS)).toEqual({
      volume: 400,
      kd: 30,
      trafficPotential: 400 * 0.07,
      relevance: (300 * 1 + 100 * 0.6) / 400,
      intentValue: 0.8,
      winnability: 0.6,
      freshness: 1,
    });
    // Primary without KD → volume-weighted KD of the rest; without intent → "unknown".
    const noKd = [{ keyword: "a", volume: 100 }, { keyword: "b", volume: 300, kd: 40 }, { keyword: "c", volume: 100, kd: 20 }];
    expect(clusterInputs(noKd, "a", SETTINGS)).toMatchObject({ kd: 35, intentValue: 0.5, relevance: 1 });
    // No KD at all → the ceiling.
    expect(clusterInputs([{ keyword: "a" }], "a", SETTINGS)).toMatchObject({ kd: 20, winnability: 1, volume: 0, trafficPotential: 0 });
  });

  test("normaliseScores", () => {
    expect(normaliseScores([2, 1, 0, 0.333])).toEqual([100, 50, 0, 16.7]);
    expect(normaliseScores([0, 0])).toEqual([0, 0]);
  });

  test("ownRankingUrl: the site's host, with or without www, not look-alikes", () => {
    const members = [{ serpUrls: ["other.example/a", "notabcdental.example/x"] }, { serpUrls: ["abcdental.example/implants"] }];
    expect(ownRankingUrl(members, "www.abcdental.example")).toBe("https://abcdental.example/implants");
    expect(ownRankingUrl([{ serpUrls: ["notabcdental.example/x"] }, {}], "abcdental.example")).toBeUndefined();
    expect(ownRankingUrl([{ serpUrls: ["abcdental.example"] }], "abcdental.example")).toBe("https://abcdental.example");
  });
});

// ── The scoring step ─────────────────────────────────────────────────────────────────────

let calls: FakeCalls;
beforeEach(() => {
  calls = fakeSeoVendors();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const MODEL = SETTINGS_DEFAULTS["brain.embeddingModel"];

type Kw = { keyword: string; volume: number; kd?: number; intent?: string; serpUrls?: string[] };

async function setup(t: T, clusters: Array<{ name?: string; keywords: Kw[] }>, kdCeiling = 20) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abcdental.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  return await t.run(async (ctx) => {
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    const seoRunId = await ctx.db.insert("seoRuns", { orgId: owner.orgId, siteId, trigger: "manual", status: "running", stage: "scoring", stats: {}, costUsd: 0, startedAt: 1, kdCeiling });
    const ids: Id<"clusters">[] = [];
    for (const c of clusters) {
      const clusterId = await ctx.db.insert("clusters", {
        orgId: owner.orgId, siteId, runId: seoRunId, status: "active", method: "serp",
        name: c.name ?? c.keywords[0].keyword, primaryKeyword: c.keywords[0].keyword, keywords: c.keywords.map((k) => k.keyword),
      });
      ids.push(clusterId);
      for (const k of c.keywords) {
        await ctx.db.insert("siteKeywords", {
          orgId: owner.orgId, siteId, runId: seoRunId, clusterId, source: "expansion", excluded: false,
          keyword: k.keyword, volume: k.volume, kd: k.kd, intent: k.intent ?? "commercial", relevance: 1, serpUrls: k.serpUrls,
        });
      }
    }
    return { orgId: owner.orgId, siteId, seoRunId, ids };
  });
}

const get = (t: T, id: Id<"clusters">) => t.run(async (ctx) => (await ctx.db.get(id))!);

describe("scoring stage", () => {
  test("scores 0–100 against the best cluster, stores the inputs, archives older runs' active clusters", async () => {
    const t = newTest();
    const { orgId, siteId, seoRunId, ids } = await setup(t, [
      { keywords: [{ keyword: "implant cost", volume: 1000, kd: 10 }, { keyword: "implant price", volume: 200, kd: 15 }] },
      { keywords: [{ keyword: "braces cost", volume: 900, kd: 30, intent: "informational" }] },
      { keywords: [{ keyword: "veneers", volume: 5000, kd: 90 }] },
    ]);
    const [oldActive, oldUsed] = await t.run(async (ctx) => {
      const oldRun = await ctx.db.insert("seoRuns", { orgId, siteId, trigger: "manual", status: "completed", stage: "done", stats: {}, costUsd: 0, startedAt: 0 });
      const c = { orgId, siteId, runId: oldRun, method: "serp" as const, name: "old", primaryKeyword: "old", keywords: ["old"] };
      return [await ctx.db.insert("clusters", { ...c, status: "active" }), await ctx.db.insert("clusters", { ...c, status: "used" })];
    });

    await t.action(internal.seo.score.run, { seoRunId });

    const [implants, braces, veneers] = await Promise.all(ids.map((id) => get(t, id)));
    expect(implants.score).toBe(100);
    expect(implants.inputs).toEqual({ volume: 1200, kd: 10, trafficPotential: 1200 * 0.07, relevance: 1, intentValue: 0.8, winnability: 1, freshness: 1 });
    // 900 vs 1200 volume, informational 0.5 vs 0.8, winnability 0.6: 100 × 900·0.5·0.6 / (1200·0.8) = 28.125.
    expect(braces.score).toBe(28.1);
    // Far above the ceiling: unwinnable, whatever the volume.
    expect(veneers.score).toBe(0);
    expect(implants.status).toBe("active");

    expect((await get(t, oldActive)).status).toBe("archived");
    expect((await get(t, oldUsed)).status).toBe("used");

    const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
    expect(run.stats).toMatchObject({ clustersScored: 3, clustersArchived: 1, coverageChecked: 3, coveredBySerp: 0, coveredByInventory: 0 });
    // No inventory: no embedding call.
    expect(calls.embedded).toEqual([]);
  });

  test("coverage: the site already in a keyword's top 10, else a close inventory post", async () => {
    const t = newTest();
    const { orgId, siteId, seoRunId, ids } = await setup(t, [
      { keywords: [{ keyword: "implant cost", volume: 500 }, { keyword: "implant price", volume: 100, serpUrls: ["other.example/a", "abcdental.example/implants"] }] },
      { keywords: [{ keyword: "whitening kit", volume: 400 }] },
      { keywords: [{ keyword: "braces cost", volume: 300 }] },
    ]);
    await t.run(async (ctx) => {
      await ctx.db.insert("contentInventory", {
        orgId, siteId, url: "https://abcdental.example/blog/whitening", title: "Whitening kits", summary: "", primaryTopic: "whitening kit", ours: false,
        embedding: bagOfWords("whitening kit"), embeddingModel: MODEL, vectorKey: vectorKey(siteId, MODEL), updatedAt: 0,
      });
    });

    await t.action(internal.seo.score.run, { seoRunId });

    const [implants, whitening, braces] = await Promise.all(ids.map((id) => get(t, id)));
    expect(implants.coveredByUrl).toBe("https://abcdental.example/implants");
    expect(whitening.coveredByUrl).toBe("https://abcdental.example/blog/whitening");
    expect(braces.coveredByUrl).toBeUndefined();
    // Covered clusters keep their score.
    expect(implants.score).toBe(100);
    // Only the clusters not covered by SERP were embedded, as queries.
    expect(calls.embedded).toEqual(["whitening kit", "braces cost"]);
    const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
    expect(run.stats).toMatchObject({ coveredBySerp: 1, coveredByInventory: 1 });
  });

  test("only the seo.coverageCheckMax best clusters are checked; a re-run gives the same result", async () => {
    const t = newTest();
    const { seoRunId, ids } = await setup(t, [
      { keywords: [{ keyword: "implant cost", volume: 500 }] },
      { keywords: [{ keyword: "braces cost", volume: 100, serpUrls: ["abcdental.example/braces"] }] },
    ]);
    await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "seo.coverageCheckMax", value: 1, updatedAt: 0 }));
    await t.action(internal.seo.score.run, { seoRunId });
    await t.action(internal.seo.score.run, { seoRunId });
    expect((await get(t, ids[1])).coveredByUrl).toBeUndefined();
    expect((await get(t, ids[0])).score).toBe(100);
    expect((await get(t, ids[1])).score).toBe(20);
  });
});
