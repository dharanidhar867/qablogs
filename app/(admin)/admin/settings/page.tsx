"use client";

import { useMutation, useQuery } from "convex/react";
import { useState, type FormEvent } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

type Scope = "global" | "plan" | "org" | "site";

export default function SettingsPage() {
  const data = useQuery(api.core.settings.list, {});
  const setSetting = useMutation(api.core.settings.set);
  const removeSetting = useMutation(api.core.settings.remove);

  const [scope, setScope] = useState<Scope>("global");
  const [scopeId, setScopeId] = useState("");
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<string | null>(null);

  if (data === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value; // plain strings may be typed without quotes
    }
    try {
      await setSetting({ scope, scopeId: scope === "global" ? undefined : scopeId, key, value: parsed });
      setStatus("Saved.");
    } catch (err) {
      setStatus(errorMessage(err));
    }
  }

  async function onRemove(settingId: Id<"settings">) {
    try {
      await removeSetting({ settingId });
    } catch (err) {
      setStatus(errorMessage(err));
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <p className="text-sm text-zinc-600">
        Values resolve site → org → plan → global → default. Only admins can change them; every change is audited.
      </p>

      <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-200 p-4 text-sm">
        <label className="flex flex-col gap-1">
          Scope
          <select value={scope} onChange={(e) => setScope(e.target.value as Scope)} className="rounded border px-2 py-1">
            <option value="global">global</option>
            <option value="plan">plan</option>
            <option value="org">org</option>
            <option value="site">site</option>
          </select>
        </label>
        {scope !== "global" && (
          <label className="flex flex-col gap-1">
            {scope === "plan" ? "Plan (starter, growth, premium, internal)" : `${scope} id`}
            <input value={scopeId} onChange={(e) => setScopeId(e.target.value)} className="rounded border px-2 py-1" />
          </label>
        )}
        <label className="flex flex-col gap-1">
          Key
          <select value={key} onChange={(e) => setKey(e.target.value)} className="rounded border px-2 py-1">
            <option value="">Select…</option>
            {data.defaults.map((d) => (
              <option key={d.key} value={d.key}>
                {d.key}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Value (JSON)
          <input value={value} onChange={(e) => setValue(e.target.value)} className="rounded border px-2 py-1" />
        </label>
        <button type="submit" disabled={!key} className="rounded-md bg-zinc-900 px-4 py-1.5 text-white disabled:opacity-50">
          Save
        </button>
        {status && <span className="text-zinc-600">{status}</span>}
      </form>

      <section>
        <h2 className="mb-2 font-medium">Overrides</h2>
        {data.overrides.length === 0 ? (
          <p className="text-sm text-zinc-600">None. Defaults apply everywhere.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 text-zinc-500">
              <tr>
                <th className="py-2">Key</th>
                <th>Scope</th>
                <th>Value</th>
                <th>Updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.overrides.map((o) => (
                <tr key={o.id} className="border-b border-zinc-100">
                  <td className="py-2 font-mono">{o.key}</td>
                  <td>
                    {o.scope}
                    {o.scopeId ? `: ${o.scopeId}` : ""}
                  </td>
                  <td className="font-mono">{JSON.stringify(o.value)}</td>
                  <td>{new Date(o.updatedAt).toLocaleString()}</td>
                  <td>
                    <button onClick={() => onRemove(o.id)} className="text-red-600 underline">
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2 className="mb-2 font-medium">Defaults</h2>
        <table className="w-full text-left text-sm">
          <tbody>
            {data.defaults.map((d) => (
              <tr key={d.key} className="border-b border-zinc-100">
                <td className="py-1.5 font-mono">{d.key}</td>
                <td className="font-mono">{JSON.stringify(d.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
