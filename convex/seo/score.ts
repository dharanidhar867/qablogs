import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { mapLimit } from "../brain/process";
import { embedLogged } from "../brain/clients/logged";
import { findSimilarInventory } from "../brain/retrieve";
import { appError, isAppError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { recordSpend } from "./dfs";

/**
 * M07.9 scoring and coverage (architecture §6.5), stage `scoring`, the run's last stage.
 *
 * Per cluster, from its keywords' snapshot in siteKeywords:
 *   volume           Σ volume
 *   trafficPotential Σ volume × ctrAt(seo.realisticPosition) on the `seo.ctrCurve`. One position for
 *                    every keyword until GSC (M07.3) and CTR learning (M17.7) give real ones.
 *   kd               the primary keyword's KD, else the volume-weighted KD of the rest, else the
 *                    site's kdCeiling (unknown difficulty is usually the easy long tail)
 *   relevance        volume-weighted mean (a keyword without a score counts as 1)
 *   intentValue      `seo.intentWeights` of the primary keyword's intent (`unknown` when none)
 *   winnability      1 up to the run's kdCeiling, then linearly to 0 at ceiling + `seo.winnabilityFalloff` (25)
 *   freshness        1 (1.2 with GSC striking-distance / unserved-demand queries, M07.4)
 *   raw = trafficPotential × relevance × intentValue × winnability × freshness
 *   score = 100 × raw / max raw over the run's clusters, one decimal
 *
 * Coverage (`coveredByUrl`), for the `seo.coverageCheckMax` (300) highest-raw clusters: a page of the
 * site already in a member keyword's top 10 (the saved serpUrls, free), else the closest inventory
 * post with similarity ≥ `seo.coverageMinSimilarity` (0.75, the architecture's "unserved demand"
 * line). Covered clusters keep their score: M08 decides between a refresh and a new post.
 *
 * Then the site's active clusters from earlier runs are archived (`used` ones stay), so readers see
 * one scored set. Re-running the step recomputes everything.
 */

const COVERAGE_PARALLEL = 8;
const ROWS_PER_MUTATION = 200;

// ── Rules (pure) ─────────────────────────────────────────────────────────────────────────

export type ScoreSettings = {
  ctrCurve: Record<string, number>;
  realisticPosition: number;
  intentWeights: Record<string, number>;
  winnabilityFalloff: number;
  kdCeiling: number;
};

export type Member = { keyword: string; volume?: number; kd?: number; intent?: string; relevance?: number };

export type ScoreInputs = {
  volume: number;
  kd: number;
  trafficPotential: number;
  relevance: number;
  intentValue: number;
  winnability: number;
  freshness: number;
};

/** Expected CTR at a position: the curve's value, else its last position's beyond it, else 0. */
export function ctrAt(curve: Record<string, number>, position: number): number {
  const p = Math.max(1, Math.round(position));
  if (curve[String(p)] !== undefined) return curve[String(p)];
  const known = Object.keys(curve).map(Number).filter((n) => Number.isFinite(n) && n <= p);
  return known.length ? curve[String(Math.max(...known))] : 0;
}

export function winnability(kd: number, ceiling: number, falloff: number): number {
  if (kd <= ceiling) return 1;
  return Math.max(0, 1 - (kd - ceiling) / Math.max(1, falloff));
}

function weighted(members: Member[], value: (m: Member) => number | undefined): number | undefined {
  let sum = 0;
  let weight = 0;
  for (const m of members) {
    const x = value(m);
    if (x === undefined) continue;
    const w = Math.max(1, m.volume ?? 0);
    sum += x * w;
    weight += w;
  }
  return weight ? sum / weight : undefined;
}

export function clusterInputs(members: Member[], primaryKeyword: string, s: ScoreSettings): ScoreInputs {
  const primary = members.find((m) => m.keyword === primaryKeyword);
  const volume = members.reduce((n, m) => n + (m.volume ?? 0), 0);
  const kd = primary?.kd ?? weighted(members, (m) => m.kd) ?? s.kdCeiling;
  const intent = primary?.intent ?? "unknown";
  return {
    volume,
    kd: Math.round(kd * 10) / 10,
    trafficPotential: volume * ctrAt(s.ctrCurve, s.realisticPosition),
    relevance: weighted(members, (m) => m.relevance ?? 1) ?? 1,
    intentValue: s.intentWeights[intent] ?? s.intentWeights.unknown ?? 0.5,
    winnability: winnability(kd, s.kdCeiling, s.winnabilityFalloff),
    freshness: 1,
  };
}

export const rawScore = (i: ScoreInputs) => i.trafficPotential * i.relevance * i.intentValue * i.winnability * i.freshness;

/** 0–100 against the best cluster, one decimal. */
export function normaliseScores(raws: number[]): number[] {
  const max = Math.max(0, ...raws);
  return raws.map((r) => (max > 0 ? Math.round((1000 * r) / max) / 10 : 0));
}

/** The first of the site's own pages in the members' top 10 (members highest volume first). */
export function ownRankingUrl(members: Array<{ serpUrls?: string[] }>, domain: string): string | undefined {
  const host = domain.toLowerCase().replace(/^www\./, "");
  for (const m of members) {
    const hit = m.serpUrls?.find((u) => u === host || u.startsWith(`${host}/`));
    if (hit) return `https://${hit}`;
  }
  return undefined;
}

// ── Reads and writes ─────────────────────────────────────────────────────────────────────

export const scoreInput = internalQuery({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }) => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId: site._id, orgId: site.orgId };
    const defaultCeiling = await getSetting(ctx, "seo.defaultKdCeiling", scope);
    const clusters = await ctx.db
      .query("clusters")
      .withIndex("by_site_run", (q) => q.eq("siteId", site._id).eq("runId", seoRunId))
      .collect();
    const rows = await ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect();
    const byCluster = new Map<string, Array<Member & { serpUrls?: string[] }>>();
    for (const r of rows) {
      if (!r.clusterId || r.excluded) continue;
      const list = byCluster.get(r.clusterId) ?? [];
      list.push({ keyword: r.keyword, volume: r.volume, kd: r.kd, intent: r.intent, relevance: r.relevance, serpUrls: r.serpUrls });
      byCluster.set(r.clusterId, list);
    }
    const hasInventory = (await ctx.db.query("contentInventory").withIndex("by_site_url", (q) => q.eq("siteId", site._id)).first()) !== null;
    return {
      orgId: site.orgId,
      siteId: site._id,
      domain: site.domain,
      hasInventory,
      settings: {
        ctrCurve: await getSetting(ctx, "seo.ctrCurve", scope),
        realisticPosition: await getSetting(ctx, "seo.realisticPosition", scope),
        intentWeights: await getSetting(ctx, "seo.intentWeights", scope),
        winnabilityFalloff: await getSetting(ctx, "seo.winnabilityFalloff", scope),
        kdCeiling: run.kdCeiling ?? defaultCeiling,
      } satisfies ScoreSettings,
      coverageMax: await getSetting(ctx, "seo.coverageCheckMax", scope),
      coverageMin: await getSetting(ctx, "seo.coverageMinSimilarity", scope),
      clusters: clusters.map((c) => ({
        id: c._id,
        name: c.name,
        primaryKeyword: c.primaryKeyword,
        // Highest volume first, as the cluster lists them.
        members: c.keywords.map((k) => byCluster.get(c._id)?.find((m) => m.keyword === k)).filter((m) => m !== undefined),
      })),
    };
  },
});

const inputsValidator = v.object({
  volume: v.number(),
  kd: v.number(),
  trafficPotential: v.number(),
  relevance: v.number(),
  intentValue: v.number(),
  winnability: v.number(),
  freshness: v.number(),
});

export const saveScores = internalMutation({
  args: {
    seoRunId: v.id("seoRuns"),
    rows: v.array(v.object({ clusterId: v.id("clusters"), inputs: inputsValidator, score: v.number(), coveredByUrl: v.optional(v.string()) })),
  },
  handler: async (ctx, { seoRunId, rows }): Promise<void> => {
    for (const r of rows) {
      const c = await ctx.db.get(r.clusterId);
      if (!c || c.runId !== seoRunId) continue;
      await ctx.db.patch(r.clusterId, { inputs: r.inputs, score: r.score, coveredByUrl: r.coveredByUrl });
    }
  },
});

/** Archive the site's active clusters from other runs, a slice at a time. Returns how many it archived. */
export const archiveOlder = internalMutation({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<number> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const active = await ctx.db
      .query("clusters")
      .withIndex("by_site_status", (q) => q.eq("siteId", run.siteId).eq("status", "active"))
      .collect();
    const older = active.filter((c) => c.runId !== seoRunId).slice(0, 500);
    for (const c of older) await ctx.db.patch(c._id, { status: "archived" });
    return older.length;
  },
});

// ── Step ─────────────────────────────────────────────────────────────────────────────────

export const run = internalAction({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ scored: number }> => {
    const input = await ctx.runQuery(internal.seo.score.scoreInput, { seoRunId });
    const stage = { seoRunId, stage: "scoring" };
    const stats: Record<string, number> = { coveredBySerp: 0, coveredByInventory: 0 };

    const scored = input.clusters.map((c) => {
      const inputs = clusterInputs(c.members, c.primaryKeyword, input.settings);
      return { ...c, inputs, raw: rawScore(inputs), coveredByUrl: undefined as string | undefined };
    });
    const scores = normaliseScores(scored.map((c) => c.raw));

    // Coverage, best clusters first.
    const toCheck = [...scored].sort((a, b) => b.raw - a.raw).slice(0, input.coverageMax);
    const needInventory: typeof toCheck = [];
    for (const c of toCheck) {
      c.coveredByUrl = ownRankingUrl(c.members, input.domain);
      if (c.coveredByUrl) stats.coveredBySerp++;
      else needInventory.push(c);
    }
    if (input.hasInventory && needInventory.length > 0) {
      try {
        const cfg = await ctx.runQuery(internal.brain.retrieve.config, { siteId: input.siteId });
        const e = await embedLogged(
          ctx,
          { orgId: input.orgId, siteId: input.siteId },
          needInventory.map((c) => (c.name === c.primaryKeyword ? c.name : `${c.name}: ${c.primaryKeyword}`)),
          cfg.embeddingModel,
          "query",
        );
        await recordSpend(ctx, stage, e.costUsd, {});
        await mapLimit(needInventory.map((c, i) => ({ c, vector: e.vectors[i] })), COVERAGE_PARALLEL, async ({ c, vector }) => {
          const [best] = await findSimilarInventory(ctx, { siteId: input.siteId, embedding: vector, limit: 1, minScore: input.coverageMin });
          if (best) {
            c.coveredByUrl = best.url;
            stats.coveredByInventory++;
          }
        });
      } catch (e) {
        if (!isAppError(e) || e.data.retryable) throw e;
        stats.coverageFailed = 1;
      }
    }
    stats.coverageChecked = toCheck.length;

    const rows = scored.map((c, i) => ({ clusterId: c.id, inputs: c.inputs, score: scores[i], coveredByUrl: c.coveredByUrl }));
    for (let i = 0; i < rows.length; i += ROWS_PER_MUTATION) {
      await ctx.runMutation(internal.seo.score.saveScores, { seoRunId, rows: rows.slice(i, i + ROWS_PER_MUTATION) });
    }
    let archived = 0;
    for (let n = -1; n !== 0; ) {
      n = await ctx.runMutation(internal.seo.score.archiveOlder, { seoRunId });
      archived += n;
    }
    await recordSpend(ctx, stage, 0, { ...stats, clustersScored: rows.length, clustersArchived: archived });
    return { scored: rows.length };
  },
});
