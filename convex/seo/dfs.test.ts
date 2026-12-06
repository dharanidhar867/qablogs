import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { isAppError } from "../lib/errors";
import { expectAppError, newTest, seedOrg, type T } from "../test.helpers";
import { dfsPost, rankedKeywords, relatedKeywords, keywordIdeas, serpOrganic } from "./clients/dataforseo";

/** Fixtures trimmed from real DataForSEO v3 responses (docs.dataforseo.com, Dec 2026). */
const envelope = (result: unknown[], cost = 0.01, code = 20000, message = "Ok.") => ({
  version: "0.1.20261201",
  status_code: 20000,
  status_message: "Ok.",
  cost,
  tasks_count: 1,
  tasks_error: code === 20000 ? 0 : 1,
  tasks: [{ id: "t1", status_code: code, status_message: message, cost, result_count: result.length, result }],
});

const labsItem = (keyword: string, volume: number, kd: number, intent: string) => ({
  se_type: "google",
  keyword,
  keyword_info: {
    search_volume: volume,
    cpc: 1.25,
    monthly_searches: [
      { year: 2026, month: 11, search_volume: volume + 10 },
      { year: 2026, month: 10, search_volume: volume },
    ],
  },
  keyword_properties: { keyword_difficulty: kd },
  search_intent_info: { main_intent: intent },
});

const FIXTURES: Record<string, (task: Record<string, unknown>) => unknown> = {
  "/keywords_data/google_ads/search_volume/live": (task) =>
    envelope(
      (task.keywords as string[])
        .filter((k) => k !== "unknown phrase")
        .map((k) => ({ keyword: k, search_volume: 320, cpc: 2.5, monthly_searches: [{ year: 2026, month: 11, search_volume: 300 }, { year: 2026, month: 10, search_volume: 340 }] })),
      0.075,
    ),
  "/dataforseo_labs/google/bulk_keyword_difficulty/live": (task) =>
    envelope([{ items: (task.keywords as string[]).filter((k) => k !== "unknown phrase").map((k) => ({ se_type: "google", keyword: k, keyword_difficulty: 14 })) }], 0.0101),
  "/dataforseo_labs/google/search_intent/live": (task) =>
    envelope([{ items: (task.keywords as string[]).map((k) => ({ keyword: k, keyword_intent: { label: "commercial", probability: 0.9 } })) }], 0.0011),
  "/serp/google/organic/live/advanced": () =>
    envelope(
      [
        {
          keyword: "dentist pune",
          item_types: ["local_pack", "organic", "people_also_ask"],
          items: [
            { type: "local_pack", rank_group: 1, title: "Smile Clinic" },
            { type: "organic", rank_group: 1, url: "https://www.practo.com/pune/dentist", domain: "www.practo.com", title: "Best Dentists in Pune" },
            { type: "people_also_ask", items: [{ type: "people_also_ask_element", title: "How much does a dentist cost in Pune?" }] },
            { type: "organic", rank_group: 2, url: "https://google.com/goto?url=CAES", domain: "google.com", title: "unresolved" },
            { type: "organic", rank_group: 2, url: "https://abcdental.example/", domain: "abcdental.example", title: "ABC Dental" },
          ],
        },
      ],
      0.002,
    ),
};

let calls: Array<{ path: string; task: Record<string, unknown>; auth: string | null }> = [];

function stubDfs(override?: (path: string) => Response | undefined) {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.dataforseo.com/v3", "");
    const task = (JSON.parse(init.body as string) as Array<Record<string, unknown>>)[0];
    calls.push({ path, task, auth: new Headers(init.headers).get("authorization") });
    const o = override?.(path);
    if (o) return o;
    const f = FIXTURES[path];
    if (!f) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(f(task)), { status: 200 });
  });
}

const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  process.env.DATAFORSEO_LOGIN = "login@example.com";
  process.env.DATAFORSEO_PASSWORD = "api-pass";
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DATAFORSEO_LOGIN;
  delete process.env.DATAFORSEO_PASSWORD;
});

describe("DataForSEO client", () => {
  test("Basic auth, one task per call, cost from the response", async () => {
    stubDfs();
    const { result, costUsd } = await dfsPost("/dataforseo_labs/google/search_intent/live", { keywords: ["a"] });
    expect(costUsd).toBe(0.0011);
    expect(result).toHaveLength(1);
    expect(calls[0].auth).toBe(`Basic ${btoa("login@example.com:api-pass")}`);
  });

  test("errors map to app codes; 'no results' is an empty answer", async () => {
    const cases: Array<[unknown, number, string, boolean]> = [
      [{}, 401, "VENDOR_AUTH", false],
      [{}, 402, "INSUFFICIENT_CREDITS", false],
      [{}, 500, "VENDOR_ERROR", true],
      [envelope([], 0, 40210, "insufficient funds."), 200, "INSUFFICIENT_CREDITS", false],
      [envelope([], 0, 40202, "rate-limit exceeded."), 200, "VENDOR_RATE_LIMIT", true],
      [envelope([], 0, 50401, "internal error - timeout."), 200, "VENDOR_ERROR", true],
      [envelope([], 0, 40501, "invalid field."), 200, "VENDOR_ERROR", false],
      [envelope([], 0, 40104, "please verify your account."), 200, "VENDOR_AUTH", false],
    ];
    for (const [body, status, code, retryable] of cases) {
      const e = await dfsPost("/x", {}, { fetchImpl: json(body, status) as unknown as typeof fetch }).catch((x: unknown) => x);
      expect(isAppError(e, code as never), `${status} ${JSON.stringify(body).slice(0, 60)}`).toBe(true);
      if (isAppError(e)) expect(e.data.retryable).toBe(retryable);
    }
    const empty = await dfsPost("/x", {}, { fetchImpl: json(envelope([], 0.001, 40102, "No Search Results.")) as unknown as typeof fetch });
    expect(empty).toEqual({ result: [], costUsd: 0.001 });
  });

  test("missing credentials are a config error", async () => {
    delete process.env.DATAFORSEO_PASSWORD;
    await expectAppError(dfsPost("/x", {}), "CONFIG_MISSING");
  });

  test("Labs rows normalise to keyword metrics (trend oldest first, lowercase, deduped)", async () => {
    const ideas = envelope([{ items: [labsItem("Dentist Pune", 880, 22, "commercial"), labsItem("dentist  pune", 1, 1, "x"), labsItem("root canal pune", 260, 9, "transactional")] }]);
    const r = await keywordIdeas(["dentist"], { locationCode: 2356, language: "en" }, { fetchImpl: json(ideas) as unknown as typeof fetch });
    expect(r.keywords).toEqual([
      { keyword: "dentist pune", volume: 880, cpc: 1.25, kd: 22, intent: "commercial", trend: [880, 890] },
      { keyword: "root canal pune", volume: 260, cpc: 1.25, kd: 9, intent: "transactional", trend: [260, 270] },
    ]);

    const related = envelope([{ items: [{ se_type: "google", keyword_data: labsItem("teeth whitening pune", 390, 18, "commercial"), depth: 1 }] }]);
    const rel = await relatedKeywords("teeth", { locationCode: 2356, language: "en" }, { fetchImpl: json(related) as unknown as typeof fetch });
    expect(rel.keywords.map((k) => k.keyword)).toEqual(["teeth whitening pune"]);

    const ranked = envelope([
      { items: [{ keyword_data: labsItem("dental implants pune", 590, 31, "commercial"), ranked_serp_element: { serp_item: { type: "organic", rank_group: 7, url: "https://abc.example/implants" } } }] },
    ]);
    const rk = await rankedKeywords("abc.example", { locationCode: 2356, language: "en" }, { fetchImpl: json(ranked) as unknown as typeof fetch });
    expect(rk.keywords[0]).toMatchObject({ keyword: "dental implants pune", position: 7, url: "https://abc.example/implants", kd: 31 });
  });

  test("SERP: organic top results, People Also Ask and features", async () => {
    stubDfs();
    const { serp, costUsd } = await serpOrganic("dentist pune", { locationCode: 2356, language: "en" });
    expect(costUsd).toBe(0.002);
    expect(serp).toEqual({
      organic: [
        { rank: 1, url: "https://www.practo.com/pune/dentist", domain: "practo.com", title: "Best Dentists in Pune" },
        { rank: 2, url: "https://abcdental.example/", domain: "abcdental.example", title: "ABC Dental" },
      ],
      paa: ["How much does a dentist cost in Pune?"],
      features: ["local_pack", "people_also_ask"],
    });
    expect(calls[0].task).toMatchObject({ keyword: "dentist pune", location_code: 2356, language_code: "en", depth: 10, resolve_goto_urls: true, resolve_poisoned_results: true });
  });
});

describe("cache-through (keywordCache / serpSnapshots)", () => {
  const probe = (t: T, keywords: string[], extra: Record<string, unknown> = {}) =>
    t.action(internal.seo.dfs.probe, { keywords, countryCode: "IN", language: "en", ...extra });
  const cache = (t: T) => t.run((ctx) => ctx.db.query("keywordCache").collect());

  test("first call fetches and stores; the second is all cache hits at $0", async () => {
    const t = newTest();
    stubDfs();
    const first = await probe(t, ["Dentist Pune", "root canal pune", "unknown phrase"], { serp: true });
    expect(first.locationCode).toBe(2356);
    expect(first.keywordCache).toEqual({ hits: 0, misses: 3, calls: 3, costUsd: expect.closeTo(0.0862, 6) });
    expect(first.serp).toMatchObject({ cached: false, costUsd: 0.002 });
    expect(first.metrics.find((m) => m.keyword === "dentist pune")).toEqual({
      keyword: "dentist pune", volume: 320, cpc: 2.5, kd: 14, intent: "commercial", trend: [340, 300],
    });
    // Google Ads had no volume (stored as 0) and Labs no KD (marked noData): neither is asked again.
    const unknown = first.metrics.find((m) => m.keyword === "unknown phrase")!;
    expect(unknown).toMatchObject({ volume: 0, intent: "commercial" });
    expect(unknown).not.toHaveProperty("kd");
    expect(unknown).not.toHaveProperty("noData");
    expect(await cache(t)).toHaveLength(3);
    expect((await cache(t)).find((r) => r.keyword === "unknown phrase")).toMatchObject({ volume: 0, noData: ["kd"] });

    const n = calls.length;
    const second = await probe(t, ["dentist pune", "ROOT CANAL PUNE", "unknown phrase"], { serp: true });
    expect(second.keywordCache).toEqual({ hits: 3, misses: 0, calls: 0, costUsd: 0 });
    expect(second.serp).toMatchObject({ cached: true, costUsd: 0 });
    expect(second.totalCostUsd).toBe(0);
    expect(calls.length).toBe(n);
  });

  test("only missing fields are fetched; stale rows are refetched and replaced", async () => {
    vi.useFakeTimers();
    try {
      const t = newTest();
      stubDfs();
      await t.run((ctx) => ctx.db.insert("keywordCache", { keyword: "dentist pune", locationCode: 2356, language: "en", volume: 999, fetchedAt: Date.now() }));
      await probe(t, ["dentist pune"]);
      expect(calls.map((c) => c.path)).toEqual(["/dataforseo_labs/google/bulk_keyword_difficulty/live", "/dataforseo_labs/google/search_intent/live"]);
      const [merged] = await cache(t);
      expect(merged).toMatchObject({ volume: 999, kd: 14, intent: "commercial" });

      vi.setSystemTime(Date.now() + 31 * 86_400_000);
      calls = [];
      await probe(t, ["dentist pune"]);
      expect(calls).toHaveLength(3);
      const [fresh] = await cache(t);
      expect(fresh).toMatchObject({ volume: 320, kd: 14, intent: "commercial" });
      expect(await cache(t)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the cache is shared across sites in the same location, not across countries", async () => {
    const t = newTest();
    stubDfs();
    await probe(t, ["dentist"]);
    calls = [];
    await probe(t, ["dentist"]);
    expect(calls).toHaveLength(0);
    await t.action(internal.seo.dfs.probe, { keywords: ["dentist"], countryCode: "US", language: "en" });
    expect(calls.map((c) => c.task.location_code)).toEqual([2840, 2840, undefined]);
  });

  test("spend and cache counts are added to the run", async () => {
    vi.useFakeTimers();
    try {
      const t = newTest();
      stubDfs();
      const owner = await seedOrg(t, "acme");
      const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
      await t.run((ctx) => ctx.db.patch(siteId, { status: "active", profileVersion: 1 }));
      const seoRunId = (await t.mutation(internal.seo.internal.startForSite, { siteId }))!;

      await probe(t, ["dentist pune", "root canal pune"], { serp: true, seoRunId });
      await probe(t, ["dentist pune", "root canal pune"], { serp: true, seoRunId });
      const run = await t.run((ctx) => ctx.db.get(seoRunId));
      expect(run!.costUsd).toBeCloseTo(0.075 + 0.0101 + 0.0011 + 0.002, 6);
      expect(run!.stats).toEqual({ dfsCalls: 4, keywordCacheHits: 2, keywordCacheMisses: 2, serpFetched: 1, serpCacheHits: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an auth failure fails fast and stores nothing", async () => {
    const t = newTest();
    stubDfs(() => new Response("{}", { status: 401 }));
    await expectAppError(probe(t, ["dentist pune"]), "VENDOR_AUTH");
    expect(await cache(t)).toHaveLength(0);
  });
});

test("forgetSerp drops a cached snapshot so the next request refetches", async () => {
  process.env.DATAFORSEO_LOGIN = "login@example.com";
  process.env.DATAFORSEO_PASSWORD = "api-pass";
  const t = newTest();
  stubDfs();
  await t.action(internal.seo.dfs.probe, { keywords: ["Dentist Pune"], countryCode: "IN", language: "en", serp: true });
  expect(await t.mutation(internal.seo.dfs.forgetSerp, { keyword: "dentist pune", countryCode: "IN", language: "en" })).toBe(true);
  const again = await t.action(internal.seo.dfs.probe, { keywords: ["dentist pune"], countryCode: "IN", language: "en", serp: true });
  expect(again.serp).toMatchObject({ cached: false });
  expect(again.serp!.top3.map((o) => o.domain)).toEqual(["practo.com", "abcdental.example"]);
});

test("Sandbox mode: calls go to sandbox.dataforseo.com and nothing is cached", async () => {
  process.env.DATAFORSEO_LOGIN = "login@example.com";
  process.env.DATAFORSEO_PASSWORD = "api-pass";
  process.env.DATAFORSEO_SANDBOX = "true";
  try {
    const t = newTest();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      hosts.push(new URL(url).host);
      const path = new URL(url).pathname.replace("/v3", "");
      const task = (JSON.parse(init.body as string) as Array<Record<string, unknown>>)[0];
      return new Response(JSON.stringify(FIXTURES[path](task)), { status: 200 });
    });
    const r = await t.action(internal.seo.dfs.probe, { keywords: ["dentist pune"], countryCode: "IN", language: "en", serp: true });
    expect(r.sandbox).toBe(true);
    expect(new Set(hosts)).toEqual(new Set(["sandbox.dataforseo.com"]));
    expect(await t.run((ctx) => ctx.db.query("keywordCache").collect())).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("serpSnapshots").collect())).toHaveLength(0);
  } finally {
    delete process.env.DATAFORSEO_SANDBOX;
  }
});
