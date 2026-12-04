"use client";

import { useMutation } from "convex/react";
import { useState, type FormEvent } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";

export function CreateWorkspaceForm({ onCreated }: { onCreated?: () => void }) {
  const create = useMutation(api.core.orgs.create);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    try {
      await create({ name: String(new FormData(e.currentTarget).get("name")) });
      onCreated?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3">
      <input
        name="name"
        required
        minLength={2}
        maxLength={80}
        placeholder="Business name, e.g. Smile Dental Clinic"
        className="rounded-md border border-zinc-300 px-3 py-2 text-sm"
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button type="submit" disabled={pending} className="rounded-md bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50">
        {pending ? "Creating…" : "Create workspace"}
      </button>
    </form>
  );
}
