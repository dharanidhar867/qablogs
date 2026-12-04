"use client";

import { useMutation, useQuery } from "convex/react";
import type { ReactNode } from "react";
import { CreateWorkspaceForm } from "@/components/account/CreateWorkspaceForm";
import { api } from "@/convex/_generated/api";

/**
 * Gate for the client portal: renders children only when the user has an active workspace.
 * Otherwise offers to pick one of theirs or create a new one.
 */
export function RequireWorkspace({ children }: { children: ReactNode }) {
  const session = useQuery(api.core.me.session);
  if (session === undefined) return <Notice>Loading…</Notice>;
  if (session.status === "signed_out") return <Notice>Your session ended. Please sign in again.</Notice>;
  if (session.status === "no_active_org") return <ChooseWorkspace />;
  return <>{children}</>;
}

function ChooseWorkspace() {
  const mine = useQuery(api.core.orgs.mine);
  const setActive = useMutation(api.core.orgs.setActive);
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 py-12">
      {mine && mine.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">Your workspaces</h2>
          {mine.map((o) => (
            <button
              key={o.id}
              onClick={() => setActive({ orgId: o.id })}
              className="rounded-md border border-zinc-200 px-4 py-2 text-left text-sm hover:bg-zinc-50"
            >
              {o.name} <span className="text-zinc-500">({o.role})</span>
            </button>
          ))}
        </section>
      )}
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Create a workspace for your business</h2>
        <CreateWorkspaceForm />
      </section>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="mx-auto py-16 text-sm text-zinc-600">{children}</p>;
}
