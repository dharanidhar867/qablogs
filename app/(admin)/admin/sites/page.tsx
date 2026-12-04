"use client";

import { useMutation, useQuery } from "convex/react";
import Link from "next/link";
import { useState } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

/** M03 admin: duplicate-domain review queue and the sites overview. */
export default function AdminSitesPage() {
  const session = useQuery(api.core.me.session);
  const isAdmin = session?.status !== "signed_out" && session?.user.staffRole === "admin";
  return (
    <div className="flex flex-col gap-10">
      <h1 className="text-2xl font-semibold">Sites</h1>
      {isAdmin && <ReviewQueue />}
      {isAdmin ? <AllSites /> : <p className="text-sm text-zinc-600">Open a client organization to see its sites.</p>}
    </div>
  );
}

function ReviewQueue() {
  const queue = useQuery(api.sites.staff.reviewQueue, {});
  const decide = useMutation(api.sites.staff.decideReview);
  const [error, setError] = useState<string | null>(null);
  async function act(siteId: Id<"sites">, approve: boolean) {
    if (!window.confirm(approve ? "Allow this organization to use the domain?" : "Reject this domain for this organization?")) return;
    setError(null);
    try {
      await decide({ siteId, approve });
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Domain review</h2>
      <p className="text-sm text-zinc-600">These domains were added by more than one organization. Confirm ownership with the client before approving.</p>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {queue === undefined ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : queue.length === 0 ? (
        <p className="text-sm text-zinc-600">Nothing to review.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-1.5">Domain</th>
              <th>Requested by</th>
              <th>Also registered by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {queue.map((r) => (
              <tr key={r.id} className="border-b border-zinc-100">
                <td className="py-1.5 font-mono">{r.domain}</td>
                <td>
                  {r.orgName} <span className="text-zinc-500">({new Date(r.createdAt).toLocaleDateString()})</span>
                </td>
                <td>{r.others.map((o) => `${o.orgName} (${o.status})`).join(", ")}</td>
                <td className="flex gap-3 py-1.5">
                  <button onClick={() => act(r.id, true)} className="text-xs underline">
                    approve
                  </button>
                  <button onClick={() => act(r.id, false)} className="text-xs text-red-700 underline">
                    reject
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function AllSites() {
  const sites = useQuery(api.sites.staff.list, {});
  return (
    <section className="flex flex-col gap-2">
      <h2 className="font-medium">Recent sites</h2>
      {sites === undefined ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-1.5">Domain</th>
              <th>Organization</th>
              <th>Status</th>
              <th>URL check</th>
              <th>Review</th>
              <th>Added</th>
            </tr>
          </thead>
          <tbody>
            {sites.map((s) => (
              <tr key={s.id} className="border-b border-zinc-100">
                <td className="py-1.5 font-mono">
                  <Link href={`/admin/sites/${s.id}`} className="underline">
                    {s.domain}
                  </Link>
                </td>
                <td>{s.orgName}</td>
                <td>{s.status}</td>
                <td>{s.urlCheck}</td>
                <td>{s.review ?? ""}</td>
                <td>{new Date(s.createdAt).toLocaleDateString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
