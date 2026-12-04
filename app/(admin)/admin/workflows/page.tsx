"use client";

import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

const VIEWS = ["running", "stuck", "failed", "completed", "cancelled"] as const;
type View = (typeof VIEWS)[number];
const POOLS = ["crawlPool", "firecrawlPool", "llmFastPool", "llmWritePool", "embedPool", "seoPool", "imagePool", "publishPool"] as const;
type Pool = (typeof POOLS)[number];

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 90 * 60) return `${Math.round(s / 60)}m`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};

export default function WorkflowsAdminPage() {
  const [view, setView] = useState<View>("running");
  const [selected, setSelected] = useState<Id<"workflowRuns"> | null>(null);
  return (
    <div className="flex flex-col gap-10">
      <h1 className="text-2xl font-semibold">Workflows</h1>
      <section className="flex flex-col gap-3">
        <div className="flex gap-1 text-sm">
          {VIEWS.map((v) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`rounded-md px-3 py-1 ${view === v ? "bg-zinc-900 text-white" : "border border-zinc-300"}`}
            >
              {v}
            </button>
          ))}
        </div>
        <Runs view={view} selected={selected} onSelect={setSelected} />
      </section>
      {selected && <Steps runId={selected} />}
      <Demo onStarted={(id) => { setView("running"); setSelected(id); }} />
      <Pools />
    </div>
  );
}

function Runs({ view, selected, onSelect }: { view: View; selected: Id<"workflowRuns"> | null; onSelect: (id: Id<"workflowRuns">) => void }) {
  const runs = useQuery(api.ops.admin.listRuns, { view, limit: 100 });
  const cancel = useMutation(api.ops.admin.cancel);
  const restart = useMutation(api.ops.admin.restart);
  const [error, setError] = useState<string | null>(null);
  async function act(fn: () => Promise<unknown>, confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  if (runs === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (runs.length === 0) return <p className="text-sm text-zinc-600">No {view} workflows.</p>;
  return (
    <>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <table className="w-full text-left text-sm">
        <thead className="border-b border-zinc-200 text-zinc-500">
          <tr>
            <th className="py-1.5">Workflow</th>
            <th>Org</th>
            <th>Stage</th>
            <th>Progress</th>
            <th>In stage</th>
            <th>Started</th>
            <th>Restarts</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr
              key={r.id}
              onClick={() => onSelect(r.id)}
              className={`cursor-pointer border-b border-zinc-100 ${selected === r.id ? "bg-zinc-50" : ""}`}
              title={r.lastError ?? r.entity ?? undefined}
            >
              <td className="py-1.5 font-mono">{r.name}</td>
              <td>{r.orgName ?? (r.orgId ? "?" : "system")}</td>
              <td>
                {r.stage}
                {r.stuckAt && <span className="ml-2 rounded bg-amber-100 px-1.5 text-xs text-amber-800">stuck</span>}
              </td>
              <td>
                <div className="h-1.5 w-24 rounded bg-zinc-200">
                  <div className="h-1.5 rounded bg-zinc-800" style={{ width: `${r.progress}%` }} />
                </div>
              </td>
              <td>{r.status === "running" ? ago(r.stageStartedAt) : "—"}</td>
              <td>{ago(r.startedAt)} ago</td>
              <td>{r.restarts}</td>
              <td className="flex gap-2 py-1.5" onClick={(e) => e.stopPropagation()}>
                {r.status === "running" && (
                  <button onClick={() => act(() => cancel({ runId: r.id }), `Cancel ${r.name}?`)} className="text-xs text-red-700 underline">
                    cancel
                  </button>
                )}
                {(r.status === "failed" || r.status === "cancelled" || r.stuckAt) && (
                  <button
                    onClick={() => act(() => restart({ runId: r.id }), `Restart ${r.name} from its first unfinished step?`)}
                    className="text-xs underline"
                  >
                    restart
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {view === "failed" && <p className="text-xs text-zinc-500">Hover a row for its error.</p>}
    </>
  );
}

function Steps({ runId }: { runId: Id<"workflowRuns"> }) {
  const steps = useQuery(api.ops.admin.runSteps, { runId });
  const probe = useQuery(api.ops.admin.demoProbe, { runId });
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Steps</h2>
      {probe && (
        <p className="text-sm text-zinc-700">
          Demo: {probe.done} job runs finished · {probe.active} running now · max at once {probe.maxActive}
        </p>
      )}
      {steps === undefined ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : steps.length === 0 ? (
        <p className="text-sm text-zinc-600">No steps recorded (not started yet, or cleaned up).</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-1.5">#</th>
              <th>Step</th>
              <th>Kind</th>
              <th>Result</th>
              <th>Took</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((s) => (
              <tr key={s.stepNumber} className="border-b border-zinc-100" title={s.error ?? undefined}>
                <td className="py-1.5">{s.stepNumber}</td>
                <td className="font-mono text-xs">{s.name}</td>
                <td>{s.kind}</td>
                <td className={s.result === "failed" ? "text-red-600" : ""}>{s.result}</td>
                <td>{s.completedAt ? `${((s.completedAt - s.startedAt) / 1000).toFixed(1)} s` : "…"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Demo({ onStarted }: { onStarted: (id: Id<"workflowRuns">) => void }) {
  const start = useMutation(api.ops.admin.startDemo);
  const [jobs, setJobs] = useState(100);
  const [pool, setPool] = useState<Pool>("imagePool");
  const [jobMs, setJobMs] = useState(500);
  const [failVerify, setFailVerify] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Demo fan-out</h2>
      <p className="text-sm text-zinc-600">
        Fans out jobs through a real pool and checks its parallelism held. &ldquo;Fail final step once&rdquo; leaves the run failed after
        the jobs finish; restart it to see it resume without re-running any job.
      </p>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label>
          Jobs <input type="number" value={jobs} min={1} max={500} onChange={(e) => setJobs(Number(e.target.value))} className="w-20 rounded border px-1" />
        </label>
        <label>
          Pool{" "}
          <select value={pool} onChange={(e) => setPool(e.target.value as Pool)} className="rounded border px-1">
            {POOLS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label>
          ms per job <input type="number" value={jobMs} min={0} max={30000} onChange={(e) => setJobMs(Number(e.target.value))} className="w-20 rounded border px-1" />
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={failVerify} onChange={(e) => setFailVerify(e.target.checked)} /> Fail final step once
        </label>
        <button
          onClick={async () => {
            setError(null);
            try {
              onStarted(await start({ jobs, pool, jobMs, failVerifyTimes: failVerify ? 1 : 0 }));
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-white"
        >
          Start
        </button>
        {error && <span className="text-red-600">{error}</span>}
      </div>
    </section>
  );
}

function Pools() {
  const pools = useQuery(api.ops.admin.poolConfig, {});
  if (!pools) return null;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Pools</h2>
      <table className="w-full max-w-xl text-left text-sm">
        <thead className="border-b border-zinc-200 text-zinc-500">
          <tr>
            <th className="py-1.5">Pool</th>
            <th>Max parallel</th>
            <th>Attempts</th>
            <th>Backoff</th>
          </tr>
        </thead>
        <tbody>
          {pools.map((p) => (
            <tr key={p.name} className="border-b border-zinc-100">
              <td className="py-1.5 font-mono">{p.name}</td>
              <td>{p.maxParallelism}</td>
              <td>{p.maxAttempts}</td>
              <td>
                {p.initialBackoffMs / 1000} s ×{p.base}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
