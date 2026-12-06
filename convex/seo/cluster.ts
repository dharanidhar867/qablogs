import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { clusterNamePrompt, clusterNameSchema } from "../ai/prompts/clusterName";
import { mapLimit } from "../brain/process";
import { embedLogged } from "../brain/clients/logged";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { normaliseKeyword } from "./clients/dataforseo";
import { recordSpend, serpSnapshot } from "./dfs";

/**
 * M07.8 clustering (architecture §6.3 step 6), stage `clustering`, in two kinds of step:
 *
 * fetchSerps  Google's top 10 (cache first) for the shortlist: the `seo.serpShortlist` (300) kept
 *             keywords with the highest volume × relevance. Each keyword's top-10 URLs are saved on
 *             its siteKeywords row (`serpUrls`; [] when DataForSEO had nothing), so clustering never
 *             reads the global cache (which Sandbox mode skips). Time-boxed: the workflow repeats
 *             the step until nothing is left, so 300 slow SERP calls never meet the action limit.
 * run         1. SERP overlap: keywords in priority order; each keyword not yet placed starts a
 *                cluster, and later keywords sharing ≥ `seo.serpOverlapMin` (3) top-10 URLs with
 *                that first keyword (the hub) join it. Comparing with the hub, not with any member,
 *                keeps clusters from chaining into one huge topic.
 *             2. Embedding fallback: kept keywords without SERP data (the `seo.embedClusterMax`
 *                (1000) highest-priority ones) join the cluster whose hub is most similar, cosine
 *                ≥ `seo.embedClusterMin` (0.85), or start their own. The rest stay unclustered.
 *             3. Names: clusters of 2+ keywords go to M01 `cluster_name` (Haiku), which also picks
 *                the primary keyword; a one-keyword cluster is named after its keyword. If the
 *                model is unavailable for good, the hub names the cluster.
 *             4. Saved as `clusters` rows of the run (score and inputs come with M07.9), and each
 *                keyword's `clusterId` set. A retried step replaces the run's clusters.
 * A cluster holds at most `seo.clusterMaxKeywords` (50) keywords.
 */

const SERP_PARALLEL = 6;
/** A fetchSerps step stops starting SERP calls after this long, well inside the action limit. */
const SERP_STEP_BUDGET_MS = 4 * 60_000;
const NAME_PARALLEL = 4;
/** Keywords of a cluster shown to the naming model. */
const NAME_KEYWORDS = 15;
const CLUSTERS_PER_MUTATION = 100;

// ── Rules (pure) ─────────────────────────────────────────────────────────────────────────

export type KeptKeyword = {
  keyword: string;
  volume?: number;
  kd?: number;
  intent?: string;
  relevance?: number;
  serpUrls?: string[];
};

/** Clustering order: volume × relevance, highest first; keyword breaks ties. */
export function byPriority<T extends KeptKeyword>(rows: T[]): T[] {
  const p = (r: KeptKeyword) => (r.volume ?? 0) * (r.relevance ?? 1);
  return [...rows].sort((a, b) => p(b) - p(a) || a.keyword.localeCompare(b.keyword));
}

/** A result URL as compared between SERPs: host without www, path without trailing slash, no query. */
export function normaliseUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

/** SERP-overlap clusters: indexes into `items` (priority order), hub first. */
export function clusterBySerp(items: Array<{ urls: string[] }>, opts: { minShared: number; maxSize: number }): number[][] {
  const sets = items.map((i) => new Set(i.urls));
  const placed = new Array<boolean>(items.length).fill(false);
  const out: number[][] = [];
  for (let h = 0; h < items.length; h++) {
    if (placed[h]) continue;
    placed[h] = true;
    const cluster = [h];
    for (let j = h + 1; j < items.length && cluster.length < opts.maxSize; j++) {
      if (placed[j]) continue;
      let shared = 0;
      for (const u of sets[j]) if (sets[h].has(u)) shared++;
      if (shared >= opts.minShared) {
        placed[j] = true;
        cluster.push(j);
      }
    }
    out.push(cluster);
  }
  return out;
}

function unit(v: number[]): Float64Array {
  let n = 0;
  for (const x of v) n += x * x;
  const len = Math.sqrt(n) || 1;
  return Float64Array.from(v, (x) => x / len);
}

function dot(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Embedding fallback. `hubs` are the vectors of existing clusters' hubs with their sizes;
 * `leftovers` (priority order) each join the most similar cluster with room and cosine ≥ minCosine,
 * or start a new one (with themselves as hub). Returns, per leftover, the cluster index: below
 * `hubs.length` an existing cluster, from there the new clusters in order.
 */
export function attachByEmbedding(
  hubs: Array<{ vector: number[]; size: number }>,
  leftovers: number[][],
  opts: { minCosine: number; maxSize: number },
): number[] {
  const clusters = hubs.map((h) => ({ v: unit(h.vector), size: h.size }));
  return leftovers.map((vector) => {
    const u = unit(vector);
    let best = -1;
    let bestSim = opts.minCosine;
    for (let c = 0; c < clusters.length; c++) {
      if (clusters[c].size >= opts.maxSize) continue;
      const sim = dot(u, clusters[c].v);
      if (sim >= bestSim) {
        best = c;
        bestSim = sim;
      }
    }
    if (best >= 0) {
      clusters[best].size++;
      return best;
    }
    clusters.push({ v: u, size: 1 });
    return clusters.length - 1;
  });
}

/** A model-given name, tidied; the primary keyword when there is none. */
export function tidyName(name: string | undefined, fallback: string): string {
  const n = (name ?? "").replace(/["“”]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return n || fallback;
}

// ── Reads and writes ─────────────────────────────────────────────────────────────────────

export const clusterInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId: site._id, orgId: site.orgId };
    return {
      orgId: site.orgId,
      siteId: site._id,
      locationCode: site.locale.dataforseoLocationCode,
      language: site.locale.language,
      country: site.locale.countryCode,
      shortlist: await getSetting(ctx, "seo.serpShortlist", scope),
      minShared: await getSetting(ctx, "seo.serpOverlapMin", scope),
      minCosine: await getSetting(ctx, "seo.embedClusterMin", scope),
      embedMax: await getSetting(ctx, "seo.embedClusterMax", scope),
      maxSize: await getSetting(ctx, "seo.clusterMaxKeywords", scope),
      nameBatch: await getSetting(ctx, "seo.clusterNameBatch", scope),
      embeddingModel: await getSetting(ctx, "brain.embeddingModel", scope),
    };
  },
});

/** The run's kept keywords, with what clustering needs. */
export const keptKeywords = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<KeptKeyword[]> => {
    const rows = await ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect();
    return rows
      .filter((r) => !r.excluded)
      .map(({ keyword, volume, kd, intent, relevance, serpUrls }) => ({ keyword, volume, kd, intent, relevance, serpUrls }));
  },
});

export const saveSerps = internalMutation({
  args: { seoRunId: v.id("seoRuns"), rows: v.array(v.object({ keyword: v.string(), serpUrls: v.array(v.string()) })) },
  handler: async (ctx, { seoRunId, rows }): Promise<void> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    for (const { keyword, serpUrls } of rows) {
      const row = await ctx.db
        .query("siteKeywords")
        .withIndex("by_site_keyword", (q) => q.eq("siteId", run.siteId).eq("keyword", keyword))
        .first();
      if (row?.runId === seoRunId) await ctx.db.patch(row._id, { serpUrls });
    }
  },
});

/** Remove the run's clusters and the keywords' links to them, a slice at a time. Returns whether done. */
export const clearClusters = internalMutation({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<boolean> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const clusters = await ctx.db
      .query("clusters")
      .withIndex("by_site_run", (q) => q.eq("siteId", run.siteId).eq("runId", seoRunId))
      .take(200);
    for (const c of clusters) {
      const members = await ctx.db
        .query("siteKeywords")
        .withIndex("by_site_cluster", (q) => q.eq("siteId", run.siteId).eq("clusterId", c._id))
        .collect();
      for (const m of members) await ctx.db.patch(m._id, { clusterId: undefined });
      await ctx.db.delete(c._id);
    }
    return clusters.length < 200;
  },
});

const clusterValidator = v.object({
  name: v.string(),
  primaryKeyword: v.string(),
  keywords: v.array(v.string()),
  method: v.union(v.literal("serp"), v.literal("embedding")),
});

export const insertClusters = internalMutation({
  args: { seoRunId: v.id("seoRuns"), clusters: v.array(clusterValidator) },
  handler: async (ctx, { seoRunId, clusters }): Promise<void> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    for (const c of clusters) {
      const clusterId = await ctx.db.insert("clusters", { orgId: run.orgId, siteId: run.siteId, runId: seoRunId, status: "active", ...c });
      for (const keyword of c.keywords) {
        const row = await ctx.db
          .query("siteKeywords")
          .withIndex("by_site_keyword", (q) => q.eq("siteId", run.siteId).eq("keyword", keyword))
          .first();
        if (row?.runId === seoRunId) await ctx.db.patch(row._id, { clusterId });
      }
    }
  },
});

// ── Steps ────────────────────────────────────────────────────────────────────────────────

/** Errors that end the run rather than skipping one keyword's SERP. */
const fatal = (e: unknown) => isAppError(e) && ["VENDOR_AUTH", "INSUFFICIENT_CREDITS", "CONFIG_MISSING"].includes(e.data.code);

/** SERPs for the shortlist, until done or out of time. Returns how many are still missing. */
export const fetchSerps = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ remaining: number }> => {
    const started = Date.now();
    const input = await ctx.runQuery(internal.seo.cluster.clusterInput, { seoRunId });
    const where = { locationCode: input.locationCode, language: input.language };
    const stage = { seoRunId, stage: "clustering" };
    const short = byPriority(await ctx.runQuery(internal.seo.cluster.keptKeywords, { seoRunId })).slice(0, input.shortlist);
    const todo = short.filter((r) => r.serpUrls === undefined).map((r) => r.keyword);
    let done = 0;
    for (let i = 0; i < todo.length && Date.now() - started < SERP_STEP_BUDGET_MS; i += SERP_PARALLEL * 2) {
      const slice = todo.slice(i, i + SERP_PARALLEL * 2);
      // Spend and counts go on the run once per slice, not once per SERP.
      const spend = { costUsd: 0, stats: { dfsCalls: 0, serpFetched: 0, serpCacheHits: 0, serpFailed: 0 } };
      const rows = await mapLimit(slice, SERP_PARALLEL, async (keyword) => {
        try {
          const s = await serpSnapshot(ctx, { keyword, ...where });
          spend.costUsd += s.costUsd;
          if (s.cached) spend.stats.serpCacheHits++;
          else {
            spend.stats.dfsCalls++;
            spend.stats.serpFetched++;
          }
          return { keyword, serpUrls: s.serp.organic.slice(0, 10).map((o) => normaliseUrl(o.url)) };
        } catch (e) {
          if (fatal(e) || !isAppError(e) || e.data.retryable) throw e;
          spend.stats.serpFailed++;
          return { keyword, serpUrls: [] };
        }
      });
      await ctx.runMutation(internal.seo.cluster.saveSerps, { seoRunId, rows });
      await recordSpend(ctx, stage, spend.costUsd, Object.fromEntries(Object.entries(spend.stats).filter(([, n]) => n > 0)));
      done += rows.length;
    }
    return { remaining: todo.length - done };
  },
});

type Draft = { members: KeptKeyword[]; method: "serp" | "embedding" };

export const run = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ clusters: number }> => {
    const input = await ctx.runQuery(internal.seo.cluster.clusterInput, { seoRunId });
    const stage = { seoRunId, stage: "clustering" };
    const scope = { orgId: input.orgId, siteId: input.siteId };
    const kept = byPriority(await ctx.runQuery(internal.seo.cluster.keptKeywords, { seoRunId }));
    const stats: Record<string, number> = { serpShortlist: Math.min(kept.length, input.shortlist) };

    // 1. SERP overlap.
    const withSerp = kept.filter((k) => k.serpUrls && k.serpUrls.length > 0);
    const drafts: Draft[] = clusterBySerp(
      withSerp.map((k) => ({ urls: k.serpUrls! })),
      { minShared: input.minShared, maxSize: input.maxSize },
    ).map((idx) => ({ members: idx.map((i) => withSerp[i]), method: "serp" }));
    stats.clusteredBySerp = withSerp.length;

    // 2. Embedding fallback for the rest.
    const rest = kept.filter((k) => !k.serpUrls || k.serpUrls.length === 0);
    const leftovers = rest.slice(0, input.embedMax);
    stats.unclustered = rest.length - leftovers.length;
    if (leftovers.length > 0) {
      try {
        const hubs = drafts.map((d) => d.members[0].keyword);
        const e = await embedLogged(ctx, scope, [...hubs, ...leftovers.map((k) => k.keyword)], input.embeddingModel);
        await recordSpend(ctx, stage, e.costUsd, {});
        const at = attachByEmbedding(
          drafts.map((d, i) => ({ vector: e.vectors[i], size: d.members.length })),
          e.vectors.slice(hubs.length),
          { minCosine: input.minCosine, maxSize: input.maxSize },
        );
        at.forEach((c, i) => {
          if (c >= drafts.length) drafts.push({ members: [], method: "embedding" });
          drafts[c].members.push(leftovers[i]);
        });
        stats.clusteredByEmbedding = leftovers.length;
      } catch (e) {
        if (!isAppError(e) || e.data.retryable) throw e;
        stats.embedFailed = 1;
        stats.unclustered += leftovers.length;
      }
    }

    // 3. Names and primary keywords.
    const named = drafts.map((d) => {
      const keywords = [...d.members].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0) || a.keyword.localeCompare(b.keyword));
      const hub = d.members[0].keyword;
      return { method: d.method, keywords, name: hub, primaryKeyword: hub };
    });
    const toName = named.filter((c) => c.keywords.length > 1);
    const batches: (typeof toName)[] = [];
    for (let i = 0; i < toName.length; i += input.nameBatch) batches.push(toName.slice(i, i + input.nameBatch));
    stats.namingCalls = 0;
    let llmDown = false;
    await mapLimit(batches, NAME_PARALLEL, async (batch) => {
      if (llmDown) return;
      try {
        const r = await runAi(ctx, {
          prompt: clusterNamePrompt,
          vars: {
            market: { language: input.language, country: input.country },
            clusters: batch.map((c) => c.keywords.slice(0, NAME_KEYWORDS).map((k) => ({ keyword: k.keyword, volume: k.volume ?? 0, intent: k.intent ?? null }))),
          },
          schema: clusterNameSchema,
          context: scope,
          maxOutputTokens: 300 + 40 * batch.length,
        });
        stats.namingCalls++;
        await recordSpend(ctx, stage, r.costUsd, {});
        for (const a of r.output.clusters) {
          const c = batch[a.n - 1];
          if (!c) continue;
          const primary = normaliseKeyword(a.primary);
          if (c.keywords.some((k) => k.keyword === primary)) c.primaryKeyword = primary;
          c.name = tidyName(a.name, c.primaryKeyword);
        }
      } catch (e) {
        if (!isAppError(e) || e.data.retryable) throw e;
        llmDown = true;
      }
    });
    if (llmDown) stats.namingFailed = 1;

    // 4. Replace the run's clusters.
    while (!(await ctx.runMutation(internal.seo.cluster.clearClusters, { seoRunId }))) {
      /* a slice per call */
    }
    const rows = named.map((c) => ({ name: c.name, primaryKeyword: c.primaryKeyword, keywords: c.keywords.map((k) => k.keyword), method: c.method }));
    for (let i = 0; i < rows.length; i += CLUSTERS_PER_MUTATION) {
      await ctx.runMutation(internal.seo.cluster.insertClusters, { seoRunId, clusters: rows.slice(i, i + CLUSTERS_PER_MUTATION) });
    }
    stats.clusters = rows.length;
    stats.clustersMulti = toName.length;
    await recordSpend(ctx, stage, 0, stats);
    return { clusters: rows.length };
  },
});
