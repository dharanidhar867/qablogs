import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { SETTINGS_DEFAULTS } from "../lib/settings";
import { newTest, seedOrg, type T } from "../test.helpers";
import { isExcludedDomain, parseBlocklist, rankDomains } from "./competitors";

describe("rules", () => {
  const blocklist = parseBlocklist(SETTINGS_DEFAULTS["seo.directoryBlocklist"]);

  test("excluded: the site itself, gov/edu, blocklisted domains and brands", () => {
    const own = "www.abcdental.example";
    for (const host of ["abcdental.example", "blog.abcdental.example", "mohfw.gov.in", "health.nic.in", "harvard.edu", "ox.ac.uk", "en.wikipedia.org", "amazon.in", "in.linkedin.com", "www.practo.com", "x.com", "pubmed.ncbi.nlm.nih.gov"]) {
      expect([host, isExcludedDomain(host, own, blocklist)]).toEqual([host, true]);
    }
    for (const host of ["smileclinic.in", "clovedental.in", "notabcdental.example", "xperts.com", "governance-tools.com"]) {
      expect([host, isExcludedDomain(host, own, blocklist)]).toEqual([host, false]);
    }
  });

  test("parseBlocklist: entries with a dot are domains, others brands", () => {
    expect(parseBlocklist(" Yelp , foo.co.uk,,")).toEqual({ domains: ["foo.co.uk"], brands: new Set(["yelp"]) });
  });

  test("rankDomains: once per keyword, then by total volume", () => {
    const rows = [
      { volume: 100, serpUrls: ["a.example/1", "a.example/2", "b.example/x"] },
      { volume: 50, serpUrls: ["b.example/y", "c.example"] },
      { volume: 500, serpUrls: ["c.example/z"] },
      { serpUrls: [] },
    ];
    expect(rankDomains(rows)).toEqual([
      { domain: "c.example", keywords: 2, volume: 550 },
      { domain: "b.example", keywords: 2, volume: 150 },
      { domain: "a.example", keywords: 1, volume: 100 },
    ]);
  });
});

// ── The derivation step ──────────────────────────────────────────────────────────────────

type Competitor = { domain: string; source: "owner" | "derived"; active: boolean };

async function setup(t: T, serps: string[][], competitors: Competitor[] = [], settings: Record<string, number> = {}) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abcdental.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const seoRunId = await t.run(async (ctx) => {
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    for (const [key, value] of Object.entries(settings)) await ctx.db.insert("settings", { scope: "global", key, value, updatedAt: 0 });
    const runId = await ctx.db.insert("seoRuns", { orgId: owner.orgId, siteId, trigger: "manual", status: "running", stage: "competitors", stats: {}, costUsd: 0, startedAt: 0 });
    for (const [i, hosts] of serps.entries()) {
      await ctx.db.insert("siteKeywords", {
        orgId: owner.orgId, siteId, runId, keyword: `kw ${i}`, source: "expansion", excluded: false, volume: 100 - i,
        serpUrls: hosts.map((h, r) => `${h}/page-${i}-${r}`),
      });
    }
    // An excluded keyword's SERP doesn't count.
    await ctx.db.insert("siteKeywords", {
      orgId: owner.orgId, siteId, runId, keyword: "excluded", source: "expansion", excluded: true, volume: 999,
      serpUrls: ["junk.example/1", "junk.example/2"],
    });
    for (const c of competitors) await ctx.db.insert("competitors", { orgId: owner.orgId, siteId, createdAt: 0, ...c });
    return runId;
  });
  return { owner, siteId, seoRunId };
}

const competitorsOf = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("competitors").withIndex("by_site_domain", (q) => q.eq("siteId", siteId)).collect());

const SERPS = [
  ["rival-a.in", "rival-b.in", "practo.com", "abcdental.example", "mohfw.gov.in", "junk.example"],
  ["rival-a.in", "rival-b.in", "practo.com", "abcdental.example", "mohfw.gov.in", "rival-c.in"],
  ["rival-a.in", "rival-b.in", "practo.com", "abcdental.example", "mohfw.gov.in", "rival-c.in"],
  ["rival-a.in", "rival-c.in", "rival-d.in", "junk.example"],
];

describe("competitors stage", () => {
  test("domains in ≥ 3 shortlisted top 10s become derived competitors, most frequent first; the site, directories and gov don't", async () => {
    const t = newTest();
    const { owner, siteId, seoRunId } = await setup(t, SERPS);
    expect(await t.mutation(internal.seo.competitors.derive, { seoRunId })).toEqual({ added: ["rival-a.in", "rival-b.in", "rival-c.in"] });

    // The owner sees them in the competitors list.
    const listed = await owner.as.query(api.competitors.public.list, { siteId });
    expect(listed.map((c) => [c.domain, c.source])).toEqual([["rival-a.in", "derived"], ["rival-b.in", "derived"], ["rival-c.in", "derived"]]);
    const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
    expect(run.stats).toMatchObject({ competitorsDerived: 3 });
  });

  test("seo.derivedCompetitors caps them, counting derived ones already active; removed ones never come back", async () => {
    const t = newTest();
    const { siteId, seoRunId } = await setup(
      t,
      SERPS,
      [
        { domain: "rival-a.in", source: "derived", active: false },
        { domain: "old-rival.in", source: "derived", active: true },
      ],
      { "seo.derivedCompetitors": 2 },
    );
    expect(await t.mutation(internal.seo.competitors.derive, { seoRunId })).toEqual({ added: ["rival-b.in"] });
    const rows = await competitorsOf(t, siteId);
    expect(rows.find((r) => r.domain === "rival-a.in")).toMatchObject({ active: false });
    expect(rows.filter((r) => r.active).map((r) => r.domain).sort()).toEqual(["old-rival.in", "rival-b.in"]);
  });

  test("a site whose owner named competitors gets none derived", async () => {
    const t = newTest();
    const { siteId, seoRunId } = await setup(t, SERPS, [{ domain: "smileclinic.in", source: "owner", active: true }]);
    expect(await t.mutation(internal.seo.competitors.derive, { seoRunId })).toEqual({ added: [] });
    expect((await competitorsOf(t, siteId)).map((r) => r.domain)).toEqual(["smileclinic.in"]);
    const run = (await t.run((ctx) => ctx.db.get(seoRunId)))!;
    expect(run.stats).toMatchObject({ competitorsSkipped: 1, competitorsDerived: 0 });
  });
});
