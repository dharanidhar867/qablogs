import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { SettingKey } from "../lib/settings";
import { newTest, seedOrg, type T } from "../test.helpers";
import { attachByEmbedding, byPriority, clusterBySerp, normaliseUrl, tidyName } from "./cluster";
import { fakeSeoVendors, type FakeCalls, type FakeOptions } from "./fakeVendors.helpers";

describe("rules", () => {
  test("normaliseUrl: host without www, no trailing slash, no query", () => {
    expect(normaliseUrl("https://www.Practo.com/pune/dentist/?utm=x#top")).toBe("practo.com/pune/dentist");
    expect(normaliseUrl("http://example.com/")).toBe("example.com");
  });

  test("byPriority: volume × relevance, keyword breaks ties", () => {
    const rows = [
      { keyword: "b", volume: 100, relevance: 0.5 },
      { keyword: "a", volume: 60, relevance: 1 },
      { keyword: "c", volume: 50 },
      { keyword: "aa", volume: 50 },
    ];
    expect(byPriority(rows).map((r) => r.keyword)).toEqual(["a", "aa", "b", "c"]);
  });

  test("clusterBySerp joins keywords to the hub only, so clusters don't chain", () => {
    const u = (...xs: number[]) => xs.map((x) => `u${x}`);
    const items = [{ urls: u(1, 2, 3, 4) }, { urls: u(1, 2, 3, 9) }, { urls: u(5, 6, 7, 9) }, { urls: u(2, 3, 4, 8) }];
    // 0~1 (3 shared), 0~3 (3 shared), 1~2 share only u9; 2 has no overlap with hub 0.
    expect(clusterBySerp(items, { minShared: 3, maxSize: 50 })).toEqual([[0, 1, 3], [2]]);
    expect(clusterBySerp(items, { minShared: 3, maxSize: 2 })).toEqual([[0, 1], [2], [3]]);
  });

  test("attachByEmbedding: the most similar cluster with room, else a new one", () => {
    const hubs = [
      { vector: [1, 0, 0], size: 1 },
      { vector: [0, 1, 0], size: 2 },
    ];
    const at = attachByEmbedding(hubs, [[0.9, 0.1, 0], [0, 0, 1], [0.05, 0, 1], [0, 1, 0.1]], { minCosine: 0.85, maxSize: 2 });
    // → hub 0; new cluster 2; joins new cluster 2; hub 1 is full → new cluster 3.
    expect(at).toEqual([0, 2, 2, 3]);
  });

  test("tidyName", () => {
    expect(tidyName('  "Dental  implant cost" ', "x")).toBe("Dental implant cost");
    expect(tidyName("   ", "dental implants")).toBe("dental implants");
  });
});

// ── The clustering steps ─────────────────────────────────────────────────────────────────

let calls: FakeCalls;
beforeEach(() => {
  calls = fakeSeoVendors();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

type Kw = { keyword: string; volume: number; relevance?: number; excluded?: boolean };

async function setup(t: T, keywords: Kw[], settings: Partial<Record<SettingKey, number | boolean>> = {}) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abcdental.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const seoRunId = await t.run(async (ctx) => {
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    for (const [key, value] of Object.entries(settings)) await ctx.db.insert("settings", { scope: "global", key, value, updatedAt: 0 });
    const runId = await ctx.db.insert("seoRuns", { orgId: owner.orgId, siteId, trigger: "manual", status: "running", stage: "clustering", stats: {}, costUsd: 0, startedAt: 0 });
    for (const k of keywords) {
      await ctx.db.insert("siteKeywords", {
        orgId: owner.orgId, siteId, runId, keyword: k.keyword, source: "expansion",
        volume: k.volume, relevance: k.relevance ?? 0.9, intent: "commercial", excluded: k.excluded ?? false,
      });
    }
    return runId;
  });
  return { siteId, seoRunId };
}

async function cluster(t: T, seoRunId: Id<"seoRuns">) {
  while ((await t.action(internal.seo.cluster.fetchSerps, { seoRunId })).remaining > 0) {
    /* next slice */
  }
  await t.action(internal.seo.cluster.run, { seoRunId });
}

const clustersOf = (t: T, siteId: Id<"sites">) =>
  t.run(async (ctx) => (await ctx.db.query("clusters").withIndex("by_site_run", (q) => q.eq("siteId", siteId)).collect()).sort((a, b) => a.primaryKeyword.localeCompare(b.primaryKeyword)));
const runOf = async (t: T, id: Id<"seoRuns">) => (await t.run((ctx) => ctx.db.get(id)))!;
const serpCalls = () => calls.dfs.filter((c) => c.path.startsWith("/serp/")).map((c) => c.task.keyword);

describe("clustering stage", () => {
  test("SERP overlap groups keywords; multi-keyword clusters are named by the model; keywords link to their cluster", async () => {
    const t = newTest();
    const { siteId, seoRunId } = await setup(t, [
      { keyword: "implant cost", volume: 500 },
      { keyword: "implant price", volume: 400 },
      { keyword: "implant pain", volume: 300 },
      { keyword: "braces cost", volume: 200 },
      { keyword: "whitening kit", volume: 100 },
      { keyword: "implant jobs", volume: 900, excluded: true },
    ]);
    await cluster(t, seoRunId);

    expect(serpCalls().sort()).toEqual(["braces cost", "implant cost", "implant pain", "implant price", "whitening kit"]);
    const cs = await clustersOf(t, siteId);
    expect(cs.map((c) => ({ name: c.name, primary: c.primaryKeyword, keywords: c.keywords, method: c.method, status: c.status }))).toEqual([
      { name: "braces cost", primary: "braces cost", keywords: ["braces cost"], method: "serp", status: "active" },
      // The fake model picks the second keyword (in upper case) and quotes the name: both cleaned up.
      { name: "Topic: implant cost", primary: "implant price", keywords: ["implant cost", "implant price", "implant pain"], method: "serp", status: "active" },
      { name: "whitening kit", primary: "whitening kit", keywords: ["whitening kit"], method: "serp", status: "active" },
    ]);
    expect(cs[1].score).toBeUndefined();
    expect(calls.llm.filter((x) => x === "cluster_name")).toHaveLength(1);
    expect(calls.embedded).toEqual([]);

    const rows = await t.run((ctx) => ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect());
    const by = (k: string) => rows.find((r) => r.keyword === k)!;
    expect(by("implant pain").clusterId).toBe(cs[1]._id);
    expect(by("implant jobs").clusterId).toBeUndefined();
    expect(by("implant cost").serpUrls).toContain("implant-site1.example/implant");

    const run = await runOf(t, seoRunId);
    expect(run.stats).toMatchObject({ serpShortlist: 5, serpFetched: 5, clusteredBySerp: 5, clusters: 3, clustersMulti: 1, namingCalls: 1, unclustered: 0 });
    expect(run.costUsd).toBeGreaterThan(5 * 0.004);
  });

  test("beyond the shortlist, keywords cluster by embedding; past seo.embedClusterMax they stay unclustered", async () => {
    const t = newTest();
    const { siteId, seoRunId } = await setup(
      t,
      [
        { keyword: "implant cost", volume: 500 },
        { keyword: "braces cost", volume: 400 },
        { keyword: "implant cost pune", volume: 300 },
        { keyword: "whitening kit", volume: 200 },
        { keyword: "whitening strips", volume: 100 },
      ],
      { "seo.serpShortlist": 2, "seo.embedClusterMax": 2, "seo.embedClusterMin": 0.8 },
    );
    await cluster(t, seoRunId);

    expect(serpCalls().sort()).toEqual(["braces cost", "implant cost"]);
    // Hubs first, then the leftovers.
    expect(calls.embedded).toEqual(["implant cost", "braces cost", "implant cost pune", "whitening kit"]);
    const cs = await clustersOf(t, siteId);
    expect(cs.map((c) => [c.keywords, c.method])).toEqual([
      [["braces cost"], "serp"],
      [["implant cost", "implant cost pune"], "serp"],
      [["whitening kit"], "embedding"],
    ]);
    const run = await runOf(t, seoRunId);
    expect(run.stats).toMatchObject({ clusteredBySerp: 2, clusteredByEmbedding: 2, unclustered: 1, clusters: 3 });
  });

  test("a SERP DataForSEO rejects is skipped (the keyword falls back to embeddings); fetched SERPs aren't asked again", async () => {
    const t = newTest();
    calls = fakeSeoVendors({
      override: (path, task) =>
        path.startsWith("/serp/") && task.keyword === "braces cost"
          ? new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 40501, status_message: "Invalid Field.", cost: 0, result: null }] }), { status: 200 })
          : undefined,
    });
    const { seoRunId } = await setup(t, [
      { keyword: "implant cost", volume: 500 },
      { keyword: "braces cost", volume: 400 },
    ]);
    expect(await t.action(internal.seo.cluster.fetchSerps, { seoRunId })).toEqual({ remaining: 0 });
    expect(await t.action(internal.seo.cluster.fetchSerps, { seoRunId })).toEqual({ remaining: 0 });
    expect(serpCalls()).toHaveLength(2);
    await t.action(internal.seo.cluster.run, { seoRunId });
    expect(calls.embedded).toContain("braces cost");
    expect((await runOf(t, seoRunId)).stats).toMatchObject({ serpFailed: 1, clusteredBySerp: 1, clusteredByEmbedding: 1 });
  });

  test("out of DataForSEO credits fails the step", async () => {
    const t = newTest();
    calls = fakeSeoVendors({
      override: (path) =>
        path.startsWith("/serp/")
          ? new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 40200, status_message: "Payment Required.", cost: 0, result: null }] }), { status: 200 })
          : undefined,
    });
    const { seoRunId } = await setup(t, [{ keyword: "implant cost", volume: 500 }]);
    await expect(t.action(internal.seo.cluster.fetchSerps, { seoRunId })).rejects.toThrow();
  });

  test("without the model, the hub names the cluster; embedding failure leaves leftovers unclustered", async () => {
    const t = newTest();
    calls = fakeSeoVendors({
      override: (path) => (path === "openrouter:embeddings" ? new Response(JSON.stringify({ error: { code: 400, message: "bad model" } }), { status: 400 }) : undefined),
    } satisfies FakeOptions);
    const { siteId, seoRunId } = await setup(
      t,
      [
        { keyword: "implant cost", volume: 500 },
        { keyword: "implant price", volume: 400 },
        { keyword: "whitening kit", volume: 100 },
      ],
      { "ai.killSwitch": true, "seo.serpShortlist": 2 },
    );
    await cluster(t, seoRunId);
    const cs = await clustersOf(t, siteId);
    expect(cs.map((c) => [c.name, c.primaryKeyword, c.keywords])).toEqual([["implant cost", "implant cost", ["implant cost", "implant price"]]]);
    expect((await runOf(t, seoRunId)).stats).toMatchObject({ namingFailed: 1, embedFailed: 1, unclustered: 1 });
  });

  test("a retried step replaces the run's clusters", async () => {
    const t = newTest();
    const { siteId, seoRunId } = await setup(t, [
      { keyword: "implant cost", volume: 500 },
      { keyword: "implant price", volume: 400 },
      { keyword: "braces cost", volume: 200 },
    ]);
    await cluster(t, seoRunId);
    const first = await clustersOf(t, siteId);
    await t.action(internal.seo.cluster.run, { seoRunId });
    const second = await clustersOf(t, siteId);
    expect(second).toHaveLength(2);
    expect(second.map((c) => c._id)).not.toEqual(first.map((c) => c._id));
    const rows = await t.run((ctx) => ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect());
    expect(new Set(rows.map((r) => r.clusterId))).toEqual(new Set(second.map((c) => c._id)));
  });
});
