"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";

export default function AdminHome() {
  const orgs = useQuery(api.core.staff.listOrgs, {});
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">Client organizations</h1>
      {orgs === undefined ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : orgs.length === 0 ? (
        <p className="text-sm text-zinc-600">No organizations yet.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-zinc-500">
            <tr>
              <th className="py-2">Name</th>
              <th>Plan</th>
              <th>Billing</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {orgs.map((o) => (
              <tr key={o._id} className="border-b border-zinc-100">
                <td className="py-2">{o.name}</td>
                <td>{o.plan}</td>
                <td>{o.billingStatus}</td>
                <td>{new Date(o.createdAt).toLocaleDateString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
