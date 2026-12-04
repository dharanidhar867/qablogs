"use client";

import { useCompleteChangeEmail } from "@convex-dev/auth/methods/email-password/react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { AuthCard } from "@/components/auth/AuthCard";
import { authErrorMessage } from "@/components/auth/messages";
import { api } from "@/convex/_generated/api";

export default function ConfirmEmailChangePage() {
  return (
    <AuthCard title="Confirming your new email">
      <Suspense fallback={<p className="text-sm text-zinc-600">Checking your link…</p>}>
        <Confirm />
      </Suspense>
    </AuthCard>
  );
}

function Confirm() {
  const emailCode = useSearchParams().get("code") ?? "";
  const state = useCompleteChangeEmail(api.auth, { emailCode });
  if (state.status === "loading") return <p className="text-sm text-zinc-600">Checking your link…</p>;
  if (state.status === "complete") {
    return (
      <p className="text-sm text-zinc-700">
        Your email address was changed.{" "}
        <Link href="/dashboard" className="underline">
          Continue
        </Link>
      </p>
    );
  }
  return <p className="text-sm text-red-600">{authErrorMessage(state.userError)}</p>;
}
