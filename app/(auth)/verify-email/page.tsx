"use client";

import { useCompleteSignUpWithEmailPassword } from "@convex-dev/auth/methods/email-password/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect } from "react";
import { AuthCard } from "@/components/auth/AuthCard";
import { authErrorMessage } from "@/components/auth/messages";
import { api } from "@/convex/_generated/api";

export default function VerifyEmailPage() {
  return (
    <AuthCard title="Verifying your email">
      {/* useSearchParams is request data: stream it inside Suspense (Cache Components). */}
      <Suspense fallback={<p className="text-sm text-zinc-600">Checking your link…</p>}>
        <Verify />
      </Suspense>
    </AuthCard>
  );
}

function Verify() {
  const emailCode = useSearchParams().get("code") ?? "";
  const state = useCompleteSignUpWithEmailPassword(api.auth, { emailCode });
  const router = useRouter();

  useEffect(() => {
    if (state.status === "complete") router.replace("/dashboard");
  }, [state.status, router]);

  if (state.status === "loading") return <p className="text-sm text-zinc-600">Checking your link…</p>;
  if (state.status === "complete") return <p className="text-sm text-zinc-600">Verified. Taking you to your dashboard…</p>;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-red-600">{authErrorMessage(state.userError)}</p>
      <Link href="/sign-up" className="underline">
        Back to sign up
      </Link>
    </div>
  );
}
