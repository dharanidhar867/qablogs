"use client";

import { useQuery } from "convex/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useState } from "react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { Reach } from "@/convex/seo/public";

/**
 * M07.11 Opportunities: the site's scored keyword clusters, best first, each expandable to its
 * keywords. The portal page shows what a topic is worth to the owner; `staff` adds the score inputs
 * and the keywords' relevance and source (admin site page).
 */

const REACH: Record<Reach, { label: string; className: string; hint: string }> = {
  within_reach: { label: "Within reach", className: "bg-emerald-50 text-emerald-800", hint: "Your site can realistically rank for this now." },
  stretch: { label: "Stretch", className: "bg-amber-50 text-amber-800", hint: "Harder than what your site ranks for today." },
  out_of_reach: { label: "Hard", className: "bg-zinc-100 text-zinc-600", hint: "Well above what your site ranks for today." },
};

const PAGE = 50;
const fmt = (n: number) => n.toLocaleString();

/** Portal page: run progress, then the opportunities list. */
export function OpportunitiesView() {
  const { siteId } = useParams<{ siteId: string }>();
  const id = siteId as Id<"sites">;
  const site = useQuery(api.sites.public.get, { siteId });
  if (site === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (site === null) {
    return (
      <p className="text-sm text-zinc-600">
        Website not found. <Link href="/dashboard" className="underline">Back to the dashboard</Link>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href={`/sites/${site.id}`} className="text-sm text-zinc-500">
          ← {site.domain}
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">Opportunities</h1>
        <p className="text-sm text-zinc-600">
          Topics people search for that fit your business, best first. We plan your posts from these.
        </p>
      </div>
      <RunProgress siteId={id} />
      <Opportunities siteId={id} />
    </div>
  );
}

/** The latest keyword-research run, while it is going or when it failed. */
function RunProgress({ siteId }: { siteId: Id<"sites"> }) {
  const run = useQuery(api.seo.public.runStatus, { siteId });
  if (!run || run.status === "completed") return null;
  if (run.status === "running") {
    return (
      <div className="flex flex-col gap-2 text-sm">
        <div className="flex items-center justify-between text-zinc-700">
          <span>{run.stageLabel}…</span>
          <span>{run.progress}%</span>
        </div>
        <div className="h-2 w-full rounded bg-zinc-200">
          <div className="h-2 rounded bg-zinc-900 transition-all" style={{ width: `${run.progress}%` }} />
        </div>
        <p className="text-xs text-zinc-500">Keyword research takes a few minutes. You can leave this page.</p>
      </div>
    );
  }
  return (
    <p className="text-sm text-red-700">
      {run.status === "cancelled" ? "Keyword research was stopped." : "Keyword research didn't finish."} Our team can restart it; the topics below are from the last finished run.
    </p>
  );
}

type Row = {
  clusterId: Id<"clusters">;
  name: string;
  primaryKeyword: string;
  keywordCount: number;
  volume: number;
  kd: number;
  reach: Reach;
  score: number;
  coveredByUrl: string | null;
  used: boolean;
  inputs?: { trafficPotential: number; relevance: number; intentValue: number; winnability: number; freshness: number };
  method?: "serp" | "embedding";
};

/** The scored clusters as a table; rows expand to their keywords. */
export function Opportunities({ siteId, staff = false }: { siteId: Id<"sites">; staff?: boolean }) {
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<Id<"clusters"> | null>(null);
  const own = useQuery(api.seo.public.clusters, staff ? "skip" : { siteId, limit });
  const asStaff = useQuery(api.seo.public.staffClusters, staff ? { siteId, limit } : "skip");
  const data = staff ? asStaff : own;

  if (data === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (data === null) {
    return <p className="text-sm text-zinc-600">{staff ? "No scored clusters yet." : "No opportunities yet. They appear once keyword research has finished."}</p>;
  }
  const rows: Row[] = data.clusters;
  const cols = staff ? 9 : 6;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-zinc-600">
        {fmt(data.total)} topic{data.total === 1 ? "" : "s"}
        {data.covered ? `, ${fmt(data.covered)} already covered by a page of your site` : ""} · updated {new Date(data.scoredAt).toLocaleDateString()}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-1.5 pr-3">Topic</th>
              <th className="py-1.5 pr-3 text-right" title="Monthly searches, all its keywords together">Searches/mo</th>
              <th className="py-1.5 pr-3 text-right" title="Keyword difficulty, 0–100">Difficulty</th>
              <th className="py-1.5 pr-3">Reach</th>
              {staff && (
                <>
                  <th className="py-1.5 pr-3 text-right" title="Searches × expected CTR at the realistic position">Traffic</th>
                  <th className="py-1.5 pr-3 text-right" title="Relevance × intent value × winnability (× freshness)">Rel · Int · Win</th>
                  <th className="py-1.5 pr-3">Formed by</th>
                </>
              )}
              <th className="w-40 py-1.5 pr-3">Score</th>
              <th className="py-1.5">Your site</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <Fragment key={c.clusterId}>
                <tr className="cursor-pointer border-b border-zinc-100 align-top hover:bg-zinc-50" onClick={() => setOpen(open === c.clusterId ? null : c.clusterId)}>
                  <td className="py-1.5 pr-3">
                    <div className="font-medium">
                      <span className="mr-1 inline-block w-3 text-zinc-400">{open === c.clusterId ? "▾" : "▸"}</span>
                      {c.name}
                      {c.used && <span className="ml-2 rounded bg-sky-50 px-1.5 py-0.5 text-xs text-sky-800">Planned</span>}
                    </div>
                    <div className="ml-4 text-xs text-zinc-500">
                      {c.primaryKeyword}
                      {c.keywordCount > 1 ? ` + ${c.keywordCount - 1} more` : ""}
                    </div>
                  </td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(c.volume)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{Math.round(c.kd)}</td>
                  <td className="py-1.5 pr-3">
                    <span className={`rounded px-1.5 py-0.5 text-xs ${REACH[c.reach].className}`} title={REACH[c.reach].hint}>
                      {REACH[c.reach].label}
                    </span>
                  </td>
                  {staff && c.inputs && (
                    <>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(Math.round(c.inputs.trafficPotential))}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">
                        {c.inputs.relevance.toFixed(2)} · {c.inputs.intentValue.toFixed(1)} · {c.inputs.winnability.toFixed(2)}
                        {c.inputs.freshness !== 1 ? ` · ×${c.inputs.freshness}` : ""}
                      </td>
                      <td className="py-1.5 pr-3 text-zinc-600">{c.method === "embedding" ? "embedding" : "SERP"}</td>
                    </>
                  )}
                  <td className="py-1.5 pr-3">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 w-24 rounded bg-zinc-200">
                        <div className="h-1.5 rounded bg-zinc-900" style={{ width: `${Math.max(2, c.score)}%` }} />
                      </div>
                      <span className="tabular-nums">{Math.round(c.score)}</span>
                    </div>
                  </td>
                  <td className="max-w-56 truncate py-1.5 text-xs">
                    {c.coveredByUrl ? (
                      <a href={c.coveredByUrl} target="_blank" rel="noreferrer" className="text-zinc-600 underline" title={c.coveredByUrl} onClick={(e) => e.stopPropagation()}>
                        Covered
                      </a>
                    ) : (
                      <span className="text-zinc-500">New topic</span>
                    )}
                  </td>
                </tr>
                {open === c.clusterId && (
                  <tr className="border-b border-zinc-100 bg-zinc-50">
                    <td colSpan={cols} className="px-4 py-2">
                      <ClusterKeywords clusterId={c.clusterId} staff={staff} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length < data.total && (
        <button onClick={() => setLimit(limit + PAGE)} className="self-start text-xs underline">
          Show more ({fmt(data.total - rows.length)} left)
        </button>
      )}
    </div>
  );
}

const INTENT: Record<string, string> = {
  transactional: "buying",
  commercial: "comparing",
  informational: "learning",
  navigational: "looking for a site",
};

function ClusterKeywords({ clusterId, staff }: { clusterId: Id<"clusters">; staff: boolean }) {
  const own = useQuery(api.seo.public.clusterKeywords, staff ? "skip" : { clusterId });
  const asStaff = useQuery(api.seo.public.staffClusterKeywords, staff ? { clusterId } : "skip");
  const rows = staff ? asStaff : own;
  if (rows === undefined) return <p className="text-xs text-zinc-600">Loading…</p>;
  if (!rows.length) return <p className="text-xs text-zinc-600">No keywords.</p>;
  return (
    <table className="w-full text-left text-xs">
      <thead className="text-zinc-500">
        <tr>
          <th className="py-1 pr-3">Keyword</th>
          <th className="py-1 pr-3 text-right">Searches/mo</th>
          <th className="py-1 pr-3 text-right">Difficulty</th>
          <th className="py-1 pr-3">Searcher is</th>
          {staff && (
            <>
              <th className="py-1 pr-3 text-right">Relevance</th>
              <th className="py-1 pr-3">Source</th>
              <th className="py-1">SERP</th>
            </>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map((k) => (
          <tr key={k.keyword}>
            <td className="py-0.5 pr-3">
              {k.keyword}
              {k.primary && <span className="ml-1 text-zinc-400">(main)</span>}
            </td>
            <td className="py-0.5 pr-3 text-right tabular-nums">{k.volume === null ? "—" : fmt(k.volume)}</td>
            <td className="py-0.5 pr-3 text-right tabular-nums">{k.kd === null ? "—" : Math.round(k.kd)}</td>
            <td className="py-0.5 pr-3 text-zinc-600">{k.intent ? (INTENT[k.intent] ?? k.intent) : "—"}</td>
            {staff && "source" in k && (
              <>
                <td className="py-0.5 pr-3 text-right tabular-nums">{k.relevance === null ? "—" : k.relevance.toFixed(2)}</td>
                <td className="py-0.5 pr-3 text-zinc-600">{k.source}</td>
                <td className="py-0.5 text-zinc-600">{k.serpChecked ? "yes" : "—"}</td>
              </>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Admin: the latest keyword-research run with stats, cost and KD ceiling. */
export function SeoRunPanel({ siteId }: { siteId: Id<"sites"> }) {
  const run = useQuery(api.seo.public.staffRunStatus, { siteId });
  if (run === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (run === null) return <p className="text-sm text-zinc-600">No keyword research yet (it starts when the owner confirms the profile).</p>;
  const stats = Object.entries(run.stats);
  return (
    <dl className="grid max-w-3xl grid-cols-[10rem_1fr] gap-y-1 text-sm">
      <dt className="text-zinc-500">Run</dt>
      <dd>
        {run.trigger} · {run.status} · {run.stage} ({run.progress}%) · started {new Date(run.startedAt).toLocaleString()}
        {run.endedAt ? ` · ended ${new Date(run.endedAt).toLocaleString()}` : ""}
      </dd>
      <dt className="text-zinc-500">Cost</dt>
      <dd>${run.costUsd.toFixed(3)}</dd>
      <dt className="text-zinc-500">KD ceiling</dt>
      <dd>{run.kdCeiling ?? "—"}</dd>
      <dt className="text-zinc-500">Stats</dt>
      <dd className="text-xs text-zinc-700">{stats.length ? stats.map(([k, n]) => `${k} ${fmt(n)}`).join(" · ") : "—"}</dd>
      {run.lastError && (
        <>
          <dt className="text-zinc-500">Error</dt>
          <dd className="text-red-700">{run.lastError}</dd>
        </>
      )}
    </dl>
  );
}
