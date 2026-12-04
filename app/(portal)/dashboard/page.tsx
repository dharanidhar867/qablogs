"use client";

import { useQuery } from "convex/react";
import Link from "next/link";
import { api } from "@/convex/_generated/api";

export default function DashboardPage() {
  const me = useQuery(api.core.me.current);
  const session = useQuery(api.core.me.session);
  if (!me) return <p className="text-sm text-zinc-600">Loading…</p>;

  const isStaff = session?.status === "ok" && session.user.isStaff;
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">{me.org.name}</h1>
        <p className="text-sm text-zinc-600">
          Plan: {me.org.plan} · Your role: {me.role} · Signed in as {me.user.email}
        </p>
      </div>
      <Sites canAdd={me.role === "owner"} />
      {isStaff && (
        <Link href="/admin" className="text-sm underline">
          Open the admin console
        </Link>
      )}
    </div>
  );
}

const CHECK_LABEL = { pending: "checking…", ok: "found", failed: "check failed" } as const;

function Sites({ canAdd }: { canAdd: boolean }) {
  const sites = useQuery(api.sites.public.list);
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-6">
      <div className="flex items-center justify-between">
        <h2 className="font-medium">Your websites</h2>
        {canAdd && (
          <Link href="/sites/new" className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm text-white">
            Add a website
          </Link>
        )}
      </div>
      {sites === undefined ? (
        <p className="text-sm text-zinc-600">Loading…</p>
      ) : sites.length === 0 ? (
        <p className="text-sm text-zinc-600">
          {canAdd ? "Add your website to get started." : "No websites yet. A workspace owner can add one."}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-zinc-100">
          {sites.map((s) => (
            <li key={s.id} className="flex items-center justify-between py-2 text-sm">
              <Link href={`/sites/${s.id}`} className="font-medium underline-offset-2 hover:underline">
                {s.domain}
              </Link>
              <span className="text-zinc-500">
                {s.status === "onboarding" ? `setting up · site ${CHECK_LABEL[s.urlCheck.status]}` : s.status.replace("_", " ")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
