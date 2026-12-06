"use client";

import { useQuery } from "convex/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { RetrievalPlayground } from "@/components/brain/RetrievalPlayground";
import { Opportunities, SeoRunPanel } from "@/components/seo/Opportunities";
import { SourcesList } from "@/components/sites/SourcesList";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

export function AdminSiteDetail() {
  const { siteId } = useParams<{ siteId: string }>();
  const id = siteId as Id<"sites">;
  const run = useQuery(api.ingestion.web.public.staffRunStatus, { siteId: id });
  return (
    <div className="flex flex-col gap-8">
      <Link href="/admin/sites" className="text-sm text-zinc-500">
        ← Sites
      </Link>
      <section className="flex flex-col gap-2 text-sm">
        <h1 className="text-2xl font-semibold">Ingestion</h1>
        {run === undefined ? (
          <p className="text-zinc-600">Loading…</p>
        ) : run === null ? (
          <p className="text-zinc-600">This site hasn&apos;t been read yet.</p>
        ) : (
          <dl className="grid max-w-2xl grid-cols-[10rem_1fr] gap-y-1">
            <dt className="text-zinc-500">Run</dt>
            <dd>
              {run.mode} · {run.status} · {run.stage} ({run.progress}%) · started {new Date(run.startedAt).toLocaleString()}
              {run.endedAt ? ` · ended ${new Date(run.endedAt).toLocaleString()}` : ""}
            </dd>
            <dt className="text-zinc-500">Discovery</dt>
            <dd>{run.discoveryMethods.join(", ") || "—"}</dd>
            <dt className="text-zinc-500">Pages</dt>
            <dd>
              {run.stats.discovered} found · {run.stats.selected} selected · {run.stats.fetched} read ({run.stats.tier2} rendered, {run.stats.tier3} hard) ·{" "}
              {run.stats.failed} failed
              {run.pagesTotal !== null ? ` · jobs ${run.pagesDone}/${run.pagesTotal}` : ""}
            </dd>
            {run.lastError && (
              <>
                <dt className="text-zinc-500">Error</dt>
                <dd className="text-red-700">{run.lastError}</dd>
              </>
            )}
            <dt className="text-zinc-500">Workflow</dt>
            <dd>
              <Link href="/admin/workflows" className="underline">
                cancel / restart in Workflows
              </Link>
            </dd>
          </dl>
        )}
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Sources</h2>
        <SourcesList siteId={id} staff />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Keyword research</h2>
        <SeoRunPanel siteId={id} />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Opportunities</h2>
        <Opportunities siteId={id} staff />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Retrieval playground</h2>
        <RetrievalPlayground siteId={id} />
      </section>
    </div>
  );
}
