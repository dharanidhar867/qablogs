import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { mapLimit } from "../brain/process";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { keywordIdeas, keywordSuggestions, relatedKeywords, type KeywordMetrics } from "./clients/dataforseo";
import { keywordMetrics, recordSpend, storeKeywords } from "./dfs";
import { keywordSourceValidator } from "./schema";
import { cleanSeed } from "./seeds";

/**
 * M07.6 expansion and metrics (architecture §6.3 steps 2–3). The run's keywords live in
 * `siteKeywords` (index by_run) with a snapshot of their metrics, so later stages never depend on
 * the global cache (which Sandbox mode skips).
 *
 * expansion  1. seed volumes (Google Ads, cache first: one call per 1000 seeds)
 *            2. keyword_ideas for all seeds, 200 per call (`seo.ideasLimit` results each)
 *            3. related_keywords + keyword_suggestions for the `seo.expandSeeds` highest-volume
 *               seeds only (each is a paid call per seed)
 *            4. new keywords saved as source "expansion", highest volume first, up to
 *               `seo.maxKeywords` including the seeds; their Labs metrics written through to the cache
 * metrics    volume, KD and intent for every keyword of the run (cache first, only missing fields fetched)
 */

const IDEAS_SEEDS_PER_CALL = 200;
/** Parallel related/suggestions calls (DataForSEO allows 30 simultaneous per account; seoPool shares it). */
const PARALLEL = 4;
const ROWS_PER_MUTATION = 400;

/** The funnel stage an intent suggests. */
export function funnelFor(intent: string | undefined): string | undefined {
  if (intent === "informational") return "tofu";
  if (intent === "commercial") return "mofu";
  if (intent === "transactional" || intent === "navigational") return "bofu";
  return undefined;
}

// ── The run's keywords ───────────────────────────────────────────────────────────────────

export type RunKeyword = Pick<Doc<"siteKeywords">, "keyword" | "source" | "volume" | "kd" | "cpc" | "intent" | "relevance" | "excluded" | "excludeReason">;

export const runKeywords = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<RunKeyword[]> => {
    const rows = await ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect();
    return rows.map(({ keyword, source, volume, kd, cpc, intent, relevance, excluded, excludeReason }) => ({
      keyword, source, volume, kd, cpc, intent, relevance, excluded, excludeReason,
    }));
  },
});

const rowValidator = v.object({
  keyword: v.string(),
  /** Used when the keyword is new to this run; a keyword already in the run keeps its source. */
  source: v.optional(keywordSourceValidator),
  volume: v.optional(v.number()),
  kd: v.optional(v.number()),
  cpc: v.optional(v.number()),
  intent: v.optional(v.string()),
  funnel: v.optional(v.string()),
  relevance: v.optional(v.number()),
  excluded: v.optional(v.boolean()),
  excludeReason: v.optional(v.string()),
});

/**
 * Upsert keywords of the run. Fields sent replace, fields not sent stay; `excluded: false` clears
 * the reason. A row from an earlier run moves to this run (keeping nothing of its old verdict).
 */
export const patchRunKeywords = internalMutation({
  args: { seoRunId: v.id("seoRuns"), rows: v.array(rowValidator) },
  handler: async (ctx, { seoRunId, rows }): Promise<void> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    for (const { source, ...r } of rows) {
      const fields = Object.fromEntries(Object.entries(r).filter(([, x]) => x !== undefined)) as typeof r;
      if (r.excluded === false) Object.assign(fields, { excludeReason: undefined });
      const existing = await ctx.db
        .query("siteKeywords")
        .withIndex("by_site_keyword", (q) => q.eq("siteId", run.siteId).eq("keyword", r.keyword))
        .first();
      if (existing?.runId === seoRunId) {
        await ctx.db.patch(existing._id, fields);
      } else if (existing) {
        await ctx.db.replace(existing._id, {
          orgId: run.orgId, siteId: run.siteId, runId: seoRunId, source: source ?? "expansion", excluded: false, ...fields,
          keyword: r.keyword,
        });
      } else {
        await ctx.db.insert("siteKeywords", { orgId: run.orgId, siteId: run.siteId, runId: seoRunId, source: source ?? "expansion", excluded: false, ...fields });
      }
    }
  },
});

async function saveRows(ctx: ActionCtx, seoRunId: Id<"seoRuns">, rows: Array<Infer<typeof rowValidator>>) {
  for (let i = 0; i < rows.length; i += ROWS_PER_MUTATION) {
    await ctx.runMutation(internal.seo.expand.patchRunKeywords, { seoRunId, rows: rows.slice(i, i + ROWS_PER_MUTATION) });
  }
}

const metricFields = (m: KeywordMetrics | undefined) => ({
  volume: m?.volume,
  kd: m?.kd,
  cpc: m?.cpc,
  intent: m?.intent,
  funnel: funnelFor(m?.intent),
});

// ── Expansion ────────────────────────────────────────────────────────────────────────────

export const expandInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId: site._id, orgId: site.orgId };
    return {
      locationCode: site.locale.dataforseoLocationCode,
      language: site.locale.language,
      maxKeywords: await getSetting(ctx, "seo.maxKeywords", scope),
      ideasLimit: await getSetting(ctx, "seo.ideasLimit", scope),
      expandSeeds: await getSetting(ctx, "seo.expandSeeds", scope),
      expandLimit: await getSetting(ctx, "seo.expandLimit", scope),
    };
  },
});

/** Errors that end the run; anything else non-retryable only skips one call. */
const fatal = (e: unknown) => isAppError(e) && ["VENDOR_AUTH", "INSUFFICIENT_CREDITS", "CONFIG_MISSING"].includes(e.data.code);

export const run = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ keywords: number }> => {
    const input = await ctx.runQuery(internal.seo.expand.expandInput, { seoRunId });
    const where = { locationCode: input.locationCode, language: input.language };
    const stage = { seoRunId, stage: "expansion" };
    const seeds = (await ctx.runQuery(internal.seo.expand.runKeywords, { seoRunId })).map((r) => r.keyword);
    if (seeds.length === 0) throw appError("VALIDATION_FAILED", "The run has no seeds");
    const stats: Record<string, number> = { expandFailed: 0 };

    // 1. Seed volumes, so the paid per-seed expansion goes to the seeds people search most.
    const seedMetrics = await keywordMetrics(ctx, { ...where, keywords: seeds, need: ["volume"], run: stage });

    const found = new Map<string, KeywordMetrics>();
    const add = (rows: KeywordMetrics[]) => {
      for (const r of rows) {
        const k = cleanSeed(r.keyword);
        if (k && !found.has(k)) found.set(k, { ...r, keyword: k });
      }
    };
    const attempt = async <T>(call: () => Promise<T>): Promise<T | null> => {
      try {
        return await call();
      } catch (e) {
        if (fatal(e) || !isAppError(e) || e.data.retryable) throw e;
        stats.expandFailed++;
        return null;
      }
    };

    // 2. keyword_ideas for every seed, in batches of 200.
    for (let i = 0; i < seeds.length; i += IDEAS_SEEDS_PER_CALL) {
      const r = await attempt(() => keywordIdeas(seeds.slice(i, i + IDEAS_SEEDS_PER_CALL), { ...where, limit: input.ideasLimit }));
      if (!r) continue;
      await recordSpend(ctx, stage, r.costUsd, { dfsCalls: 1 });
      add(r.keywords);
    }

    // 3. related + suggestions for the top seeds by volume (seed order breaks ties).
    const top = seeds
      .map((k, i) => ({ k, i, vol: seedMetrics.metrics.get(k)?.volume ?? 0 }))
      .filter((s) => s.vol > 0)
      .sort((a, b) => b.vol - a.vol || a.i - b.i)
      .slice(0, input.expandSeeds)
      .map((s) => s.k);
    await mapLimit(top, PARALLEL, async (seed) => {
      for (const call of [
        () => relatedKeywords(seed, { ...where, depth: 2, limit: input.expandLimit }),
        () => keywordSuggestions(seed, { ...where, limit: input.expandLimit }),
      ]) {
        const r = await attempt(call);
        if (!r) continue;
        await recordSpend(ctx, stage, r.costUsd, { dfsCalls: 1 });
        add(r.keywords);
      }
    });

    // 4. Write-through, then the run's keywords: seeds plus the highest-volume new ones.
    await storeKeywords(ctx, [...found.values()], where);
    const seedSet = new Set(seeds);
    const fresh = [...found.values()]
      .filter((r) => !seedSet.has(r.keyword))
      .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))
      .slice(0, Math.max(0, input.maxKeywords - seeds.length));
    await saveRows(ctx, seoRunId, [
      ...seeds.map((k) => ({ keyword: k, ...metricFields({ keyword: k, ...found.get(k), ...seedMetrics.metrics.get(k) }) })),
      ...fresh.map((r) => ({ keyword: r.keyword, source: "expansion" as const, ...metricFields(r) })),
    ]);

    await recordSpend(ctx, stage, 0, {
      ...stats,
      expandedSeeds: top.length,
      candidates: found.size,
      keywords: seeds.length + fresh.length,
    });
    return { keywords: seeds.length + fresh.length };
  },
});

// ── Metrics ──────────────────────────────────────────────────────────────────────────────

export const metrics = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ keywords: number }> => {
    const input = await ctx.runQuery(internal.seo.expand.expandInput, { seoRunId });
    const rows = await ctx.runQuery(internal.seo.expand.runKeywords, { seoRunId });
    // What the run already knows (Labs data from expansion) counts; only the gaps are fetched.
    const known = new Map(rows.map((r) => [r.keyword, r]));
    const need = rows.filter((r) => r.volume === undefined || r.kd === undefined || r.intent === undefined).map((r) => r.keyword);
    const m = await keywordMetrics(ctx, {
      locationCode: input.locationCode,
      language: input.language,
      keywords: need,
      need: ["volume", "kd", "intent"],
      run: { seoRunId, stage: "metrics" },
    });
    const updates = need.map((k) => {
      const had = known.get(k)!;
      const got = m.metrics.get(k);
      const merged = { keyword: k, volume: had.volume ?? got?.volume, kd: had.kd ?? got?.kd, cpc: had.cpc ?? got?.cpc, intent: had.intent ?? got?.intent };
      return { keyword: k, ...metricFields(merged) };
    });
    await saveRows(ctx, seoRunId, updates);
    await recordSpend(ctx, { seoRunId, stage: "metrics" }, 0, { metricsFetched: need.length });
    return { keywords: rows.length };
  },
});
