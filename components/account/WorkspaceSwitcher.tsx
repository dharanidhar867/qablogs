"use client";

import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { CreateWorkspaceForm } from "@/components/account/CreateWorkspaceForm";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

const NEW = "__new__";

export function WorkspaceSwitcher() {
  const mine = useQuery(api.core.orgs.mine);
  const setActive = useMutation(api.core.orgs.setActive);
  const [creating, setCreating] = useState(false);
  if (!mine || mine.length === 0) return null;
  const active = mine.find((o) => o.active)?.id ?? mine[0].id;

  return (
    <div className="relative">
      <select
        value={active}
        onChange={(e) => {
          if (e.target.value === NEW) setCreating(true);
          else void setActive({ orgId: e.target.value as Id<"organizations"> });
        }}
        className="rounded-md border border-zinc-300 px-2 py-1 text-sm"
      >
        {mine.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
        <option value={NEW}>+ New workspace…</option>
      </select>
      {creating && (
        <div className="absolute top-10 left-0 z-10 w-80 rounded-lg border border-zinc-200 bg-white p-4 shadow-lg">
          <CreateWorkspaceForm onCreated={() => setCreating(false)} />
          <button onClick={() => setCreating(false)} className="mt-2 text-xs text-zinc-500 underline">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
