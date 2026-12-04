"use client";

import {
  useCompletePasswordRecovery,
  useStartPasswordRecovery,
} from "@convex-dev/auth/methods/email-password/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, type FormEvent } from "react";
import { AuthCard, buttonClass, inputClass } from "@/components/auth/AuthCard";
import { authErrorMessage } from "@/components/auth/messages";
import { api } from "@/convex/_generated/api";

export default function ResetPasswordPage() {
  return (
    <AuthCard
      title="Reset your password"
      footer={
        <Link href="/sign-in" className="underline">
          Back to sign in
        </Link>
      }
    >
      <Suspense fallback={<p className="text-sm text-zinc-600">Loading…</p>}>
        <ResetFlow />
      </Suspense>
    </AuthCard>
  );
}

function ResetFlow() {
  const code = useSearchParams().get("code");
  return code ? <ChooseNewPassword emailCode={code} /> : <RequestLink />;
}

function RequestLink() {
  const { startPasswordRecovery, pending } = useStartPasswordRecovery(api.auth);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const result = await startPasswordRecovery({ email: String(new FormData(e.currentTarget).get("email")) });
    if (result.success) setSent(true);
    else setError(authErrorMessage(result.userError));
  }

  if (sent) {
    return (
      <p className="text-sm text-zinc-700">
        If that email has an account, a reset link is on its way. Open it <strong>in this browser</strong> within 10
        minutes.
      </p>
    );
  }
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3">
      <input name="email" type="email" required autoComplete="email" placeholder="Email" className={inputClass} />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button type="submit" disabled={pending} className={buttonClass}>
        {pending ? "Sending…" : "Send reset link"}
      </button>
    </form>
  );
}

function ChooseNewPassword({ emailCode }: { emailCode: string }) {
  const state = useCompletePasswordRecovery(api.auth, { emailCode });
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status === "complete") router.replace("/dashboard");
  }, [state.status, router]);

  if (state.status === "loading") return <p className="text-sm text-zinc-600">Checking your link…</p>;
  if (state.status === "complete") return <p className="text-sm text-zinc-600">Password changed. Signing you in…</p>;
  if (state.status === "error") return <p className="text-sm text-red-600">{authErrorMessage(state.userError)}</p>;

  const { completePasswordRecovery, pending } = state;
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const result = await completePasswordRecovery({ newPassword: String(new FormData(e.currentTarget).get("password")) });
    if (result.status !== "complete") setError(authErrorMessage(result.userError));
  }
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3">
      <input
        name="password"
        type="password"
        required
        minLength={8}
        autoComplete="new-password"
        placeholder="New password"
        className={inputClass}
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button type="submit" disabled={pending} className={buttonClass}>
        {pending ? "Saving…" : "Set new password"}
      </button>
    </form>
  );
}
