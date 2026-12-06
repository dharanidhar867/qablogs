"use client";

import { useConvex, usePaginatedQuery } from "convex/react";
import { useState } from "react";
import { api } from "@/convex/_generated/api";
import type { Doc, Id } from "@/convex/_generated/dataModel";

type Status = Doc<"sources">["status"] | "read";
/** Pages we have the content of, before or after the brain processed them. */
const hasContent = (s: { status: Doc<"sources">["status"] }) => s.status === "fetched" || s.status === "processed";
const FILTERS: Array<{ label: string; status?: Status }> = [
  { label: "Read", status: "read" },
  { label: "All" },
  { label: "Failed", status: "fetch_failed" },
  { label: "Skipped", status: "skipped" },
  { label: "Queued", status: "selected" },
];

const SKIP_LABEL: Record<string, string> = {
  budget: "over page budget",
  excluded_type: "not useful (tag, archive, legal…)",
  robots: "blocked by robots.txt",
  inventory_only: "older post: title only",
  removed: "removed from site",
};

/**
 * M04.11 source browser: the site's pages with type, status and how they were read. `staff`
 * uses the staff queries (admin console); otherwise the portal's org-scoped ones.
 */
export function SourcesList({ siteId, staff = false }: { siteId: Id<"sites">; staff?: boolean }) {
  const [filter, setFilter] = useState(0);
  const status = FILTERS[filter].status;
  const query = staff ? api.ingestion.web.public.staffSources : api.ingestion.web.public.sources;
  const { results, status: loadStatus, loadMore } = usePaginatedQuery(query, { siteId, ...(status ? { status } : {}) }, { initialNumItems: 50 });
  const convex = useConvex();

  async function open(sourceId: Id<"sources">) {
    const url = await convex.query(staff ? api.ingestion.web.public.staffMarkdownUrl : api.ingestion.web.public.markdownUrl, { sourceId });
    if (url) window.open(url, "_blank", "noopener");
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex gap-1">
        {FILTERS.map((f, i) => (
          <button key={f.label} onClick={() => setFilter(i)} className={`rounded-md px-2.5 py-1 ${i === filter ? "bg-zinc-900 text-white" : "border border-zinc-300"}`}>
            {f.label}
          </button>
        ))}
      </div>
      {loadStatus === "LoadingFirstPage" ? (
        <p className="text-zinc-600">Loading…</p>
      ) : results.length === 0 ? (
        <p className="text-zinc-600">Nothing here.</p>
      ) : (
        <table className="w-full table-fixed text-left">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="w-1/2 py-1.5">Page</th>
              <th>Type</th>
              <th>Status</th>
              <th>How</th>
              {staff && <th>Words</th>}
            </tr>
          </thead>
          <tbody>
            {results.map((s) => (
              <tr key={s.id} className="border-b border-zinc-100 align-top" title={s.lastError ?? s.qualityReasons.join(", ") ?? undefined}>
                <td className="truncate py-1.5">
                  <div className="truncate">{s.title ?? s.url}</div>
                  <div className="truncate text-xs text-zinc-500">{s.url}</div>
                </td>
                <td>
                  {s.pageType.replace("_", " ")}
                  {staff && s.pageTypeBy && <span className="text-xs text-zinc-400"> ({s.pageTypeBy})</span>}
                </td>
                <td>
                  {s.status === "skipped" ? (SKIP_LABEL[s.skipReason ?? ""] ?? "skipped") : s.status.replace("_", " ")}
                  {s.qualityReasons.length > 0 && hasContent(s) && <span className="text-xs text-amber-700"> · partial</span>}
                </td>
                <td>
                  {s.fetchTier ? (s.fetchTier === 1 ? (s.discoveredVia === "wordpress" ? "WordPress API" : "direct") : "browser") : ""}
                  {hasContent(s) && (
                    <button onClick={() => open(s.id)} className="ml-2 text-xs underline">
                      view
                    </button>
                  )}
                </td>
                {staff && <td>{s.wordCount ?? ""}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {loadStatus === "CanLoadMore" && (
        <button onClick={() => loadMore(50)} className="self-start text-xs underline">
          Show more
        </button>
      )}
    </div>
  );
}
