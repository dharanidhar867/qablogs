import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { orgQuery, staffQuery } from "../lib/functions";
import { appError } from "../lib/errors";
import { assertSameOrg } from "../lib/tenancy";
import { runForEntity } from "../ops/runs";
import { getOwnSite } from "../sites/access";
import { currentScoredSet } from "./clusters";
import { latestSeoRun } from "./start";

/**
 * M07 read side: the latest run's status, and the Opportunities view (M07.11): the site's scored
 * clusters and each cluster's keywords. Owners see what a topic is worth to them; staff also see the
 * score inputs, how each cluster formed and the run's cost. GSC signals come with M07.4.
 */

const STAGE_LABEL: Record<string, string> = {
  queued: "Starting",
  starting: "Starting",
  seeds: "Gathering keyword ideas",
  expansion: "Finding related searches",
  metrics: "Checking search volumes",
  filter: "Keeping what fits your business",
  strength: "Estimating what you can rank for",
  clustering: "Grouping keywords into topics",
  scoring: "Scoring topics",
  competitors: "Finding competitors",
  finishing: "Wrapping up",
  done: "Done",
};

async function runStatusFor(ctx: QueryCtx, site: Doc<"sites">) {
  const run = await latestSeoRun(ctx, site._id);
  if (!run) return null;
  const wf = await runForEntity(ctx, "seoRuns", run._id);
  const stage = run.status === "running" ? (wf?.stage ?? run.stage) : run.stage;
  return {
    seoRunId: run._id,
    trigger: run.trigger,
    status: run.status,
    stage,
    stageLabel: STAGE_LABEL[stage] ?? stage,
    progress: run.status === "completed" ? 100 : (wf?.progress ?? 0),
    stats: run.stats,
    lastError: run.lastError ?? null,
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? null,
  };
}

/** The site's latest keyword-research run (portal). Cost stays staff-only. */
export const runStatus = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => await runStatusFor(ctx, await getOwnSite(ctx, siteId)),
});

/** A site staff may read: in the org they selected (assigned staff), or any site for admins. */
async function staffSite(ctx: QueryCtx & { org: Doc<"organizations"> | null; staffRole: string }, siteId: Id<"sites">) {
  const site = await ctx.db.get(siteId);
  if (!site) throw appError("NOT_FOUND", "Site not found");
  if (ctx.org ? site.orgId !== ctx.org._id : ctx.staffRole !== "admin") throw appError("FORBIDDEN", "Not assigned to this organization");
  return site;
}

/** The same for staff, with the run's cost. */
export const staffRunStatus = staffQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await staffSite(ctx, siteId);
    const status = await runStatusFor(ctx, site);
    if (!status) return null;
    const run = (await ctx.db.get(status.seoRunId))!;
    return { ...status, costUsd: run.costUsd, kdCeiling: run.kdCeiling ?? null };
  },
});

// ── Opportunities (M07.11) ────────────────────────────────────────────────────────────────

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
/** A cluster holds ≤ `seo.clusterMaxKeywords` (50) keywords; this only bounds the read. */
const MAX_CLUSTER_KEYWORDS = 200;

/** How winnable a topic is for this site, from scoring's `winnability` (1 = at or under its KD ceiling). */
export type Reach = "within_reach" | "stretch" | "out_of_reach";
export function reachOf(winnability: number): Reach {
  if (winnability >= 1) return "within_reach";
  return winnability > 0 ? "stretch" : "out_of_reach";
}

function clusterView(c: Doc<"clusters">) {
  const inputs = c.inputs!;
  return {
    clusterId: c._id,
    name: c.name,
    primaryKeyword: c.primaryKeyword,
    keywordCount: c.keywords.length,
    /** Monthly searches, all the cluster's keywords together. */
    volume: inputs.volume,
    kd: inputs.kd,
    reach: reachOf(inputs.winnability),
    score: c.score!,
    coveredByUrl: c.coveredByUrl ?? null,
    /** Already picked for a topic (M08). */
    used: c.status === "used",
  };
}

async function clustersFor(ctx: QueryCtx, site: Doc<"sites">, limit: number | undefined, staff: boolean) {
  const set = await currentScoredSet(ctx, site._id);
  if (!set) return null;
  const n = Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
  return {
    seoRunId: set.run._id,
    scoredAt: set.run.endedAt ?? set.run.startedAt,
    total: set.clusters.length,
    covered: set.clusters.filter((c) => c.coveredByUrl).length,
    clusters: set.clusters.slice(0, n).map((c) => (staff ? { ...clusterView(c), inputs: c.inputs!, method: c.method } : clusterView(c))),
  };
}

async function keywordsFor(ctx: QueryCtx, cluster: Doc<"clusters">, staff: boolean) {
  const rows = await ctx.db
    .query("siteKeywords")
    .withIndex("by_site_cluster", (q) => q.eq("siteId", cluster.siteId).eq("clusterId", cluster._id))
    .take(MAX_CLUSTER_KEYWORDS);
  return rows
    .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0) || a.keyword.localeCompare(b.keyword))
    .map((k) => {
      const view = { keyword: k.keyword, volume: k.volume ?? null, kd: k.kd ?? null, intent: k.intent ?? null, primary: k.keyword === cluster.primaryKeyword };
      return staff ? { ...view, relevance: k.relevance ?? null, source: k.source, serpChecked: k.serpUrls !== undefined && k.serpUrls.length > 0 } : view;
    });
}

/** Portal "Opportunities": the site's scored topics, best first (`limit` default 100, at most 500). Null before any scoring. */
export const clusters = orgQuery({
  args: { siteId: v.id("sites"), limit: v.optional(v.number()) },
  handler: async (ctx, { siteId, limit }) => await clustersFor(ctx, await getOwnSite(ctx, siteId), limit, false),
});

/** The keywords of one cluster, highest volume first. */
export const clusterKeywords = orgQuery({
  args: { clusterId: v.id("clusters") },
  handler: async (ctx, { clusterId }) => {
    const cluster = await ctx.db.get(clusterId);
    assertSameOrg(ctx, cluster);
    return await keywordsFor(ctx, cluster, false);
  },
});

/** Staff: the same set with each cluster's score inputs and how it formed. */
export const staffClusters = staffQuery({
  args: { siteId: v.id("sites"), limit: v.optional(v.number()) },
  handler: async (ctx, { siteId, limit }) => await clustersFor(ctx, await staffSite(ctx, siteId), limit, true),
});

/** Staff: a cluster's keywords with relevance, source and whether Google's top 10 was fetched for it. */
export const staffClusterKeywords = staffQuery({
  args: { clusterId: v.id("clusters") },
  handler: async (ctx, { clusterId }) => {
    const cluster = await ctx.db.get(clusterId);
    if (!cluster) throw appError("NOT_FOUND", "Cluster not found");
    await staffSite(ctx, cluster.siteId);
    return await keywordsFor(ctx, cluster, true);
  },
});
