"use client";

import { useAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useState, type FormEvent } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

type Result = FunctionReturnType<typeof api.brain.admin.retrievalPlayground>;

const score = (s: number | undefined) => (s === undefined ? "—" : s.toFixed(2));

/**
 * M06.9 admin retrieval playground: what a brief or draft would get as evidence for a query,
 * with vector / full-text ranks and rerank scores, and the closest existing posts. Each run costs
 * an embedding and a rerank call (logged).
 */
export function RetrievalPlayground({ siteId }: { siteId: Id<"sites"> }) {
  const run = useAction(api.brain.admin.retrievalPlayground);
  const [query, setQuery] = useState("");
  const [pageTypes, setPageTypes] = useState("");
  const [k, setK] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const types = pageTypes.split(",").map((t) => t.trim()).filter(Boolean);
      setResult(await run({ siteId, query, ...(types.length ? { pageTypes: types } : {}), ...(k ? { k: Number(k) } : {}) }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 text-sm">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <label className="flex grow flex-col gap-1">
          <span className="text-zinc-500">Query</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. implant cost" className="rounded-md border border-zinc-300 px-2 py-1.5" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-zinc-500">Page types (comma-separated)</span>
          <input value={pageTypes} onChange={(e) => setPageTypes(e.target.value)} placeholder="all" className="w-56 rounded-md border border-zinc-300 px-2 py-1.5" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-zinc-500">k</span>
          <input value={k} onChange={(e) => setK(e.target.value.replace(/\D/g, ""))} placeholder="8" className="w-14 rounded-md border border-zinc-300 px-2 py-1.5" />
        </label>
        <button disabled={busy || !query.trim()} className="rounded-md bg-zinc-900 px-3 py-1.5 text-white disabled:opacity-50">
          {busy ? "Searching…" : "Search"}
        </button>
      </form>
      {error && <p className="text-red-700">{error}</p>}
      {result && (
        <>
          <p className="text-zinc-500">
            {result.stats.vector} vector + {result.stats.text} full-text hits → {result.stats.fused} fused →{" "}
            {result.stats.reranked ? `${result.stats.kept} above the rerank threshold` : `rerank unavailable, top ${result.stats.kept} by fusion`} ·{" "}
            {result.stats.facts} facts · {result.stats.model} · ${result.stats.costUsd.toFixed(5)} · {result.stats.latencyMs} ms
          </p>
          {result.items.length === 0 ? (
            <p className="text-zinc-600">No evidence found.</p>
          ) : (
            <ol className="flex flex-col gap-2">
              {result.items.map((item, i) => (
                <li key={item.id} className="rounded-md border border-zinc-200 p-2">
                  <div className="flex flex-wrap gap-x-3 text-xs text-zinc-500">
                    <span className="font-medium text-zinc-900">
                      {i + 1}. {item.detail?.kind === "fact" ? `fact · ${item.detail.factType} · ${item.detail.factStatus}` : `chunk · ${item.detail?.pageType ?? ""}`}
                    </span>
                    <span>score {score(item.score)}</span>
                    {item.detail?.kind === "chunk" && (
                      <span>
                        vector #{item.detail.vectorRank ?? "—"} · text #{item.detail.textRank ?? "—"} · rrf {item.detail.rrf?.toFixed(4)}
                      </span>
                    )}
                    {item.detail?.matchedBy && <span>via {item.detail.matchedBy}</span>}
                    <span>trust {item.trust}</span>
                    <span className="font-mono">{item.id}</span>
                  </div>
                  {item.detail?.headingPath && <p className="text-xs text-zinc-500">{item.detail.headingPath}</p>}
                  <p className="mt-1 line-clamp-4 whitespace-pre-wrap">{item.text}</p>
                  {item.sourceUrl && (
                    <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-zinc-500 underline">
                      {item.detail?.sourceTitle ?? item.sourceUrl}
                    </a>
                  )}
                </li>
              ))}
            </ol>
          )}
          {result.similarPosts.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="font-medium">Closest existing posts</h3>
              <ul className="flex flex-col gap-1">
                {result.similarPosts.map((p) => (
                  <li key={p.id}>
                    <span className="text-zinc-500">{p.score.toFixed(2)}</span>{" "}
                    <a href={p.url} target="_blank" rel="noopener noreferrer" className="underline">
                      {p.title}
                    </a>{" "}
                    <span className="text-zinc-500">· {p.primaryTopic}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}
