"use client";

import { useQuery } from "convex/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { SignOutButton } from "@/components/account/SignOutButton";
import { api } from "@/convex/_generated/api";

/**
 * Staff console. proxy.ts requires sign-in; staff access is enforced by every Convex
 * staff/admin function, and this layout only hides the UI from non-staff.
 */
export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b border-zinc-200 bg-zinc-50 px-6 py-3">
        <nav className="flex items-center gap-6 text-sm">
          <Link href="/admin" className="font-semibold">
            Admin
          </Link>
          <Link href="/admin/sites">Sites</Link>
          <Link href="/admin/ai">AI gateway</Link>
          <Link href="/admin/workflows">Workflows</Link>
          <Link href="/admin/settings">Settings</Link>
          <Link href="/dashboard" className="text-zinc-500">
            Client portal
          </Link>
        </nav>
        <SignOutButton />
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
        <StaffOnly>{children}</StaffOnly>
      </main>
    </div>
  );
}

function StaffOnly({ children }: { children: ReactNode }) {
  const session = useQuery(api.core.me.session);
  if (session === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  const isStaff = (session.status === "ok" || session.status === "no_active_org") && session.user.isStaff;
  if (!isStaff) return <p className="text-sm text-zinc-600">This area is for staff only.</p>;
  return <>{children}</>;
}
