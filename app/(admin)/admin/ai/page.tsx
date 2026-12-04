"use client";

import { useAction, useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];
const usd = (n: number) => (n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(2)}`);

export default function AiAdminPage() {
  return (
    <div className="flex flex-col gap-10">
      <h1 className="text-2xl font-semibold">AI gateway</h1>
      <HealthCheck />
      <Costs />
      <Routes />
      <RecentRuns />
    </div>
  );
}

function HealthCheck() {
  const run = useAction(api.ai.admin.runSmokeTest);
  const refresh = useAction(api.ai.admin.refreshPrices);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go(fn: () => Promise<string>) {
    setBusy(true);
    setStatus(null);
    try {
      setStatus(await fn());
    } catch (e) {
      setStatus(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="flex flex-wrap items-center gap-3 text-sm">
      <button
        disabled={busy}
        onClick={() =>
          go(async () => {
            const r = await run({});
            return `${r.ok ? "OK" : "WRONG ANSWER"}: ${r.servedModel ?? r.model}, ${usd(r.costUsd)}, ${r.latencyMs} ms`;
          })
        }
        className="rounded-md bg-zinc-900 px-3 py-1.5 text-white disabled:opacity-50"
      >
        Run live test
      </button>
      <button
        disabled={busy}
        onClick={() =>
          go(async () => {
            const r = await refresh({});
            return `Prices updated: ${r.updated.join(", ") || "none"}${r.failed.length ? `; failed: ${r.failed.join(", ")}` : ""}`;
          })
        }
        className="rounded-md border border-zinc-300 px-3 py-1.5 disabled:opacity-50"
      >
        Refresh prices
      </button>
      {status && <span className="text-zinc-700">{status}</span>}
    </section>
  );
}

function Costs() {
  const [days, setDays] = useState(30);
  const [sinceMs] = useState(() => Date.now());
  const data = useQuery(api.ai.admin.costSummary, { sinceMs: sinceMs - days * 86_400_000 });
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <h2 className="font-medium">Spend</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="rounded border px-2 py-1 text-sm">
          <option value={1}>last 24 h</option>
          <option value={7}>last 7 days</option>
          <option value={30}>last 30 days</option>
        </select>
      </div>
      {!data ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : (
        <>
          <p className="text-sm">
            {data.total.calls} calls · {usd(data.total.costUsd)} · cache hit{" "}
            {data.total.inputTokens ? Math.round((100 * data.total.cacheRead) / data.total.inputTokens) : 0}% · {data.total.errors} not ok
            {data.truncated && " (first 10,000 calls)"}
          </p>
          <div className="grid gap-6 md:grid-cols-2">
            <AggTable title="By task" rows={data.byTask} />
            <AggTable title="By model" rows={data.byModel} />
          </div>
        </>
      )}
    </section>
  );
}

function AggTable({
  title,
  rows,
}: {
  title: string;
  rows: Array<{ key: string; calls: number; costUsd: number; inputTokens: number; cacheRead: number; errors: number; latencyMs: number }>;
}) {
  return (
    <table className="w-full text-left text-sm">
      <thead className="border-b border-zinc-200 text-zinc-500">
        <tr>
          <th className="py-1.5">{title}</th>
          <th>Calls</th>
          <th>Cost</th>
          <th>Cache</th>
          <th>Avg ms</th>
          <th>Not ok</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} className="border-b border-zinc-100">
            <td className="py-1.5 font-mono">{r.key}</td>
            <td>{r.calls}</td>
            <td>{usd(r.costUsd)}</td>
            <td>{r.inputTokens ? Math.round((100 * r.cacheRead) / r.inputTokens) : 0}%</td>
            <td>{r.calls ? Math.round(r.latencyMs / r.calls) : 0}</td>
            <td>{r.errors}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Routes() {
  const routes = useQuery(api.ai.admin.listRoutes, {});
  const upsert = useMutation(api.ai.admin.upsertRoute);
  const reset = useMutation(api.ai.admin.resetRoute);
  const [error, setError] = useState<string | null>(null);
  if (!routes) return <p className="text-sm text-zinc-600">Loading routes…</p>;

  type Route = (typeof routes)[number];
  const save = async (r: Route, patch: Partial<Route>) => {
    setError(null);
    const next = { ...r, ...patch };
    try {
      await upsert({
        task: next.task,
        tier: next.tier,
        model: next.model,
        effort: next.effort,
        maxOutputTokens: next.maxOutputTokens,
        mode: next.mode,
        providers: next.providers,
        fallbackModels: next.fallbackModels,
        timeoutMs: next.timeoutMs,
        enabled: next.enabled,
      });
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Model routes</h2>
      <p className="text-sm text-zinc-600">Changes apply to the next call. Bold rows override the code defaults.</p>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <table className="w-full text-left text-sm">
        <thead className="border-b border-zinc-200 text-zinc-500">
          <tr>
            <th className="py-1.5">Task</th>
            <th>Tier</th>
            <th>Model</th>
            <th>Effort</th>
            <th>Max out</th>
            <th>Mode</th>
            <th>Providers</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {routes.map((r) => (
            <tr key={`${r.task}/${r.tier}`} className={`border-b border-zinc-100 ${r.overridden ? "font-semibold" : ""}`}>
              <td className="py-1.5 font-mono">{r.task}</td>
              <td>{r.tier}</td>
              <td>
                <input
                  defaultValue={r.model}
                  onBlur={(e) => e.target.value !== r.model && save(r, { model: e.target.value.trim() })}
                  className="w-40 rounded border px-1 font-mono"
                />
              </td>
              <td>
                <select value={r.effort} onChange={(e) => save(r, { effort: e.target.value as Effort })} className="rounded border px-1">
                  {EFFORTS.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  type="number"
                  defaultValue={r.maxOutputTokens}
                  onBlur={(e) => Number(e.target.value) !== r.maxOutputTokens && save(r, { maxOutputTokens: Number(e.target.value) })}
                  className="w-24 rounded border px-1"
                />
              </td>
              <td>
                <select value={r.mode} onChange={(e) => save(r, { mode: e.target.value as "sync" | "stream" })} className="rounded border px-1">
                  <option>sync</option>
                  <option>stream</option>
                </select>
              </td>
              <td className="font-mono text-xs">{r.providers.join(" → ")}</td>
              <td>
                {r.overridden && (
                  <button onClick={() => reset({ task: r.task, tier: r.tier })} className="text-xs text-zinc-500 underline">
                    reset
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function RecentRuns() {
  const runs = useQuery(api.ai.admin.recentRuns, { limit: 30 });
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Recent calls</h2>
      {!runs ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-1.5">When</th>
              <th>Task</th>
              <th>Model</th>
              <th>Outcome</th>
              <th>Tokens in / cached / out</th>
              <th>Cost</th>
              <th>ms</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="border-b border-zinc-100" title={r.error ?? undefined}>
                <td className="py-1.5">{new Date(r.at).toLocaleString()}</td>
                <td className="font-mono">{r.task}</td>
                <td className="font-mono text-xs">{r.model}</td>
                <td className={r.outcome === "ok" ? "" : "text-red-600"}>{r.outcome}</td>
                <td>
                  {r.tokens.input} / {r.tokens.cacheRead} / {r.tokens.output}
                </td>
                <td>{usd(r.costUsd)}</td>
                <td>{r.latencyMs}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
