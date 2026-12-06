import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { locationCodeFor } from "../sites/rules";
import {
  bulkKeywordDifficulty,
  dataforseoSandbox,
  normaliseKeyword,
  searchIntent,
  searchVolume,
  serpOrganic,
  type KeywordMetrics,
  type SerpResult,
} from "./clients/dataforseo";

/**
 * M07.2 cache-through over the GLOBAL `keywordCache` and `serpSnapshots` tables, with spend
 * recorded on the run. Stages call these helpers from their actions instead of the raw client for
 * anything cacheable:
 *
 *   keywordMetrics(ctx, { keywords, locationCode, language, need: ["volume", "kd", "intent"], run })
 *   serpSnapshot(ctx, { keyword, locationCode, language, run })
 *   storeKeywords(ctx, rows, where)       // write-through for expansion results (ideas, related, …)
 *   recordSpend(ctx, run, costUsd, stats) // cost of uncached calls (expansion, ranked_keywords)
 *
 * `run` ({ seoRunId, stage }) is optional; when given, cost and counts (dfsCalls, keywordCacheHits,
 * keywordCacheMisses, serpCacheHits, serpFetched) are added to the seoRun via `recordStage`.
 *
 * In Sandbox mode (DATAFORSEO_SANDBOX=true) the caches are neither read nor written: Sandbox
 * answers are dummy data and must never reach the shared tables. Calls are free there anyway.
 *
 * A cached row older than its TTL counts as absent; when it is refetched it is replaced whole, so
 * fresh and stale fields never mix under one `fetchedAt`.
 */

export type KeywordField = "volume" | "kd" | "intent";
export type RunRef = { seoRunId: Id<"seoRuns">; stage: string };
type Where = { locationCode: number; language: string };

const DAY = 86_400_000;
/** Keys per cache query/mutation (one index read or write each). */
const CACHE_CHUNK = 500;
/** Keywords per DataForSEO bulk call (search_volume, bulk_keyword_difficulty, search_intent). */
const BULK = 1000;

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

const keywordFields = {
  volume: v.optional(v.number()),
  cpc: v.optional(v.number()),
  kd: v.optional(v.number()),
  intent: v.optional(v.string()),
  trend: v.optional(v.array(v.number())),
  noData: v.optional(v.array(v.string())),
};

/** A cache row as the helpers see it: metrics plus the fields DataForSEO had nothing for. */
type Cached = KeywordMetrics & { noData?: string[] };

/** `noData` without the fields that now have a value. */
const pruneNoData = (noData: string[], row: Record<string, unknown>) => {
  const left = [...new Set(noData)].filter((f) => row[f] === undefined);
  return left.length ? left : undefined;
};

// ── Cache tables ─────────────────────────────────────────────────────────────────────────

/** The fresh cache rows among `keywords` (already normalised). */
export const cachedKeywords = internalQuery({
  args: { keywords: v.array(v.string()), locationCode: v.number(), language: v.string() },
  handler: async (ctx, { keywords, locationCode, language }) => {
    const ttl = (await getSetting(ctx, "seo.keywordCacheTtlDays")) * DAY;
    const out: Array<Cached & { fetchedAt: number }> = [];
    for (const keyword of keywords) {
      const row = await ctx.db
        .query("keywordCache")
        .withIndex("by_key", (q) => q.eq("keyword", keyword).eq("locationCode", locationCode).eq("language", language))
        .first();
      if (row && Date.now() - row.fetchedAt < ttl) {
        out.push({ keyword, volume: row.volume, cpc: row.cpc, kd: row.kd, intent: row.intent, trend: row.trend, noData: row.noData, fetchedAt: row.fetchedAt });
      }
    }
    return out;
  },
});

/**
 * Upsert keyword rows. A fresh row is merged (fields sent replace, fields not sent stay) and keeps
 * its `fetchedAt`, so its oldest field decides when it expires; a stale row is replaced whole.
 * `noData` accumulates on merge and loses any field that has a value.
 */
export const writeKeywords = internalMutation({
  args: { rows: v.array(v.object({ keyword: v.string(), ...keywordFields })), locationCode: v.number(), language: v.string() },
  handler: async (ctx, { rows, locationCode, language }): Promise<void> => {
    const ttl = (await getSetting(ctx, "seo.keywordCacheTtlDays")) * DAY;
    const now = Date.now();
    for (const r of rows) {
      const defined = Object.fromEntries(Object.entries(r).filter(([, x]) => x !== undefined)) as typeof r;
      const existing = await ctx.db
        .query("keywordCache")
        .withIndex("by_key", (q) => q.eq("keyword", r.keyword).eq("locationCode", locationCode).eq("language", language))
        .first();
      if (existing && now - existing.fetchedAt < ttl) {
        const noData = pruneNoData([...(existing.noData ?? []), ...(r.noData ?? [])], { ...existing, ...defined });
        await ctx.db.patch(existing._id, { ...defined, noData });
        continue;
      }
      const row = { ...defined, noData: pruneNoData(r.noData ?? [], defined), locationCode, language, fetchedAt: now };
      if (existing) await ctx.db.replace(existing._id, row);
      else await ctx.db.insert("keywordCache", row);
    }
  },
});

export const cachedSerp = internalQuery({
  args: { keyword: v.string(), locationCode: v.number(), language: v.string() },
  handler: async (ctx, { keyword, locationCode, language }): Promise<Doc<"serpSnapshots"> | null> => {
    const ttl = (await getSetting(ctx, "seo.serpCacheTtlDays")) * DAY;
    const row = await ctx.db
      .query("serpSnapshots")
      .withIndex("by_key", (q) => q.eq("keyword", keyword).eq("locationCode", locationCode).eq("language", language))
      .first();
    return row && Date.now() - row.fetchedAt < ttl ? row : null;
  },
});

const serpValidator = {
  organic: v.array(v.object({ rank: v.number(), url: v.string(), domain: v.string(), title: v.string() })),
  paa: v.array(v.string()),
  features: v.array(v.string()),
};

export const writeSerp = internalMutation({
  args: { keyword: v.string(), locationCode: v.number(), language: v.string(), ...serpValidator },
  handler: async (ctx, args): Promise<Id<"serpSnapshots">> => {
    const row = { ...args, fetchedAt: Date.now() };
    const existing = await ctx.db
      .query("serpSnapshots")
      .withIndex("by_key", (q) => q.eq("keyword", args.keyword).eq("locationCode", args.locationCode).eq("language", args.language))
      .first();
    if (existing) {
      await ctx.db.replace(existing._id, row);
      return existing._id;
    }
    return await ctx.db.insert("serpSnapshots", row);
  },
});

/**
 * Operator: drop a cached SERP so the next request refetches it.
 *   npx convex run seo/dfs:forgetSerp '{"keyword":"dentist pune","countryCode":"IN","language":"en"}'
 */
export const forgetSerp = internalMutation({
  args: { keyword: v.string(), countryCode: v.string(), language: v.string() },
  handler: async (ctx, { keyword, countryCode, language }): Promise<boolean> => {
    const locationCode = locationCodeFor(countryCode);
    if (locationCode === null) throw appError("INVALID_ARGUMENT", `Unsupported country: ${countryCode}`);
    const row = await ctx.db
      .query("serpSnapshots")
      .withIndex("by_key", (q) => q.eq("keyword", normaliseKeyword(keyword)).eq("locationCode", locationCode).eq("language", language))
      .first();
    if (row) await ctx.db.delete(row._id);
    return Boolean(row);
  },
});

// ── Helpers for stage actions ────────────────────────────────────────────────────────────

/** Add spend and counts to the run (no-op without a run). */
export async function recordSpend(ctx: ActionCtx, run: RunRef | undefined, costUsd: number, stats: Record<string, number>): Promise<void> {
  if (!run) return;
  await ctx.runMutation(internal.seo.internal.recordStage, { seoRunId: run.seoRunId, stage: run.stage, stats, costUsd });
}

/** Write-through: store metrics that came back from an uncached call (expansion, ranked_keywords). */
export async function storeKeywords(ctx: ActionCtx, rows: Cached[], where: Where): Promise<void> {
  if (dataforseoSandbox()) return;
  const clean = rows.map(({ keyword, volume, cpc, kd, intent, trend, noData }) => ({ keyword: normaliseKeyword(keyword), volume, cpc, kd, intent, trend, noData }));
  for (const part of chunks(clean, CACHE_CHUNK)) await ctx.runMutation(internal.seo.dfs.writeKeywords, { rows: part, ...where });
}

/** The cache answers `field` for this row: a value, or DataForSEO had none. */
const has = (row: Cached | undefined, field: KeywordField) => row !== undefined && (row[field] !== undefined || Boolean(row.noData?.includes(field)));

/**
 * Metrics for `keywords`, cache first: only the fields in `need` that no fresh cache row has are
 * fetched (volume + CPC + trend from Google Ads, KD from bulk_keyword_difficulty, intent from
 * search_intent), stored, and returned with the cached ones. A keyword Google Ads has no volume for
 * is stored with volume 0; one with no KD or intent is marked in `noData` and comes back without
 * that field. Either way it isn't asked for again until the row expires.
 */
export async function keywordMetrics(
  ctx: ActionCtx,
  args: Where & { keywords: string[]; need: KeywordField[]; run?: RunRef },
): Promise<{ metrics: Map<string, KeywordMetrics>; costUsd: number; cacheHits: number; cacheMisses: number; calls: number }> {
  const where = { locationCode: args.locationCode, language: args.language };
  const keys = [...new Set(args.keywords.map(normaliseKeyword).filter(Boolean))];
  const metrics = new Map<string, Cached>();
  for (const part of dataforseoSandbox() ? [] : chunks(keys, CACHE_CHUNK)) {
    for (const row of await ctx.runQuery(internal.seo.dfs.cachedKeywords, { keywords: part, ...where })) {
      const { fetchedAt, ...m } = row;
      void fetchedAt;
      metrics.set(row.keyword, m);
    }
  }
  const cacheHits = keys.filter((k) => args.need.every((f) => has(metrics.get(k), f))).length;
  const missing = (f: KeywordField) => (args.need.includes(f) ? keys.filter((k) => !has(metrics.get(k), f)) : []);
  const fetched = new Map<string, Cached>();
  const merge = (r: Cached) => {
    const prev = fetched.get(r.keyword) ?? { keyword: r.keyword };
    fetched.set(r.keyword, { ...prev, ...Object.fromEntries(Object.entries(r).filter(([, x]) => x !== undefined)) });
  };
  /** Keywords of `part` the call returned no `field` for. */
  const markNoData = (part: string[], field: KeywordField) => {
    for (const k of part) {
      const r = fetched.get(k);
      if (r?.[field] === undefined) merge({ keyword: k, noData: [...(r?.noData ?? []), field] });
    }
  };

  let costUsd = 0;
  let calls = 0;
  for (const part of chunks(missing("volume"), BULK)) {
    const res = await searchVolume(part, where);
    costUsd += res.costUsd;
    calls++;
    const got = new Map(res.rows.map((r) => [r.keyword, r]));
    for (const k of part) {
      const r = got.get(k);
      merge({ keyword: k, volume: r?.volume ?? 0, cpc: r?.cpc, trend: r?.trend });
    }
  }
  for (const part of chunks(missing("kd"), BULK)) {
    const res = await bulkKeywordDifficulty(part, where);
    costUsd += res.costUsd;
    calls++;
    res.rows.filter((r) => r.kd !== undefined).forEach(merge);
    markNoData(part, "kd");
  }
  for (const part of chunks(missing("intent"), BULK)) {
    const res = await searchIntent(part);
    costUsd += res.costUsd;
    calls++;
    res.rows.filter((r) => r.intent !== undefined).forEach(merge);
    markNoData(part, "intent");
  }

  // Store only what was asked for; a stale cached row, if any, is replaced by these fields.
  const asked = new Set(keys);
  const toStore = [...fetched.values()].filter((r) => asked.has(r.keyword));
  await storeKeywords(ctx, toStore, where);
  for (const r of toStore) metrics.set(r.keyword, { ...(metrics.get(r.keyword) ?? {}), ...r });
  const out = new Map<string, KeywordMetrics>();
  for (const [k, m] of metrics) {
    const { noData, ...rest } = m;
    void noData;
    out.set(k, rest);
  }

  const cacheMisses = keys.length - cacheHits;
  await recordSpend(ctx, args.run, costUsd, { dfsCalls: calls, keywordCacheHits: cacheHits, keywordCacheMisses: cacheMisses });
  return { metrics: out, costUsd, cacheHits, cacheMisses, calls };
}

/** Google's top 10 for a keyword, cache first (≤ `seo.serpCacheTtlDays` old is reused). */
export async function serpSnapshot(
  ctx: ActionCtx,
  args: Where & { keyword: string; run?: RunRef },
): Promise<{ snapshotId: Id<"serpSnapshots"> | null; serp: SerpResult; cached: boolean; costUsd: number }> {
  const keyword = normaliseKeyword(args.keyword);
  const where = { locationCode: args.locationCode, language: args.language };
  const sandbox = dataforseoSandbox();
  const hit = sandbox ? null : await ctx.runQuery(internal.seo.dfs.cachedSerp, { keyword, ...where });
  if (hit) {
    await recordSpend(ctx, args.run, 0, { serpCacheHits: 1 });
    return { snapshotId: hit._id, serp: { organic: hit.organic, paa: hit.paa, features: hit.features }, cached: true, costUsd: 0 };
  }
  const { serp, costUsd } = await serpOrganic(keyword, where);
  // Sandbox: nothing is stored, so there is no snapshot id.
  const snapshotId = sandbox ? null : await ctx.runMutation(internal.seo.dfs.writeSerp, { keyword, ...where, ...serp });
  await recordSpend(ctx, args.run, costUsd, { dfsCalls: 1, serpFetched: 1 });
  return { snapshotId, serp, cached: false, costUsd };
}

// ── Operator check ───────────────────────────────────────────────────────────────────────

/**
 * Try the client end to end on this deployment (spends a little DataForSEO credit on a cold cache):
 *   npx convex run seo/dfs:probe '{"keywords":["dentist pune"],"countryCode":"IN","language":"en","serp":true}'
 * Run it twice: the second run should be all cache hits at $0.
 */
export const probe = internalAction({
  args: {
    keywords: v.array(v.string()),
    countryCode: v.string(),
    language: v.string(),
    serp: v.optional(v.boolean()),
    /** Record the spend on this run (stage "probe"). */
    seoRunId: v.optional(v.id("seoRuns")),
  },
  handler: async (ctx, { keywords, countryCode, language, serp, seoRunId }) => {
    const run = seoRunId ? { seoRunId, stage: "probe" } : undefined;
    if (keywords.length > 20) throw appError("INVALID_ARGUMENT", "The probe takes at most 20 keywords");
    const locationCode = locationCodeFor(countryCode);
    if (locationCode === null) throw appError("INVALID_ARGUMENT", `Unsupported country: ${countryCode}`);
    const m = await keywordMetrics(ctx, { keywords, locationCode, language, need: ["volume", "kd", "intent"], run });
    const s = serp && keywords[0] ? await serpSnapshot(ctx, { keyword: keywords[0], locationCode, language, run }) : null;
    return {
      sandbox: dataforseoSandbox(),
      locationCode,
      metrics: [...m.metrics.values()],
      keywordCache: { hits: m.cacheHits, misses: m.cacheMisses, calls: m.calls, costUsd: m.costUsd },
      serp: s ? { cached: s.cached, costUsd: s.costUsd, top3: s.serp.organic.slice(0, 3), paa: s.serp.paa.slice(0, 3), features: s.serp.features } : null,
      totalCostUsd: m.costUsd + (s?.costUsd ?? 0),
    };
  },
});
