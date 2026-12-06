import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export type ScoredCluster = Doc<"clusters"> & { score: number; inputs: NonNullable<Doc<"clusters">["inputs"]> };

/**
 * The site's current scored set (M07): active or used clusters with a score, all from one run,
 * highest score first. A run scores its new clusters before archiving the old set, so while one is
 * going this is the newest completed run's set; with no completed run, the newest run's.
 * Read by the Opportunities view (M07.11) and topic planning (M08).
 */
export async function currentScoredSet(ctx: Pick<QueryCtx, "db">, siteId: Id<"sites">): Promise<{ run: Doc<"seoRuns">; clusters: ScoredCluster[] } | null> {
  const rows: ScoredCluster[] = [];
  for (const status of ["active", "used"] as const) {
    const found = await ctx.db.query("clusters").withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", status)).collect();
    rows.push(...found.filter((c): c is ScoredCluster => c.score !== undefined && c.inputs !== undefined));
  }
  if (!rows.length) return null;
  const runs = (await Promise.all([...new Set(rows.map((c) => c.runId))].map((id) => ctx.db.get(id)))).filter((r) => r !== null);
  const newest = (list: Doc<"seoRuns">[]) => list.reduce<Doc<"seoRuns"> | null>((a, r) => (!a || r.startedAt > a.startedAt ? r : a), null);
  const run = newest(runs.filter((r) => r.status === "completed")) ?? newest(runs);
  if (!run) return null;
  const clusters = rows.filter((c) => c.runId === run._id).sort((a, b) => b.score - a.score || b.inputs.volume - a.inputs.volume);
  return { run, clusters };
}
