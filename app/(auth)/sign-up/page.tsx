"use client";

import { useSignUpWithEmailPassword } from "@convex-dev/auth/methods/email-password/react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { AuthCard, buttonClass, inputClass } from "@/components/auth/AuthCard";
import { authErrorMessage } from "@/components/auth/messages";
import { api } from "@/convex/_generated/api";

export default function SignUpPage() {
  const { signUp, pending } = useSignUpWithEmailPassword(api.auth);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const email = String(form.get("email"));
    const result = await signUp({ email, password: String(form.get("password")) });
    if (result.success) setSentTo(email);
    else setError(authErrorMessage(result.userError));
  }

  if (sentTo) {
    return (
      <AuthCard title="Check your email">
        <p className="text-sm text-zinc-700">
          We sent a verification link to <strong>{sentTo}</strong>. Open it <strong>in this browser</strong> within 10
          minutes to finish creating your account.
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Create your account"
      footer={
        <>
          Already have an account?{" "}
          <Link href="/sign-in" className="underline">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <input name="email" type="email" required autoComplete="email" placeholder="Work email" className={inputClass} />
        <input
          name="password"
          type="password"
          required
          minLength={8}
          autoComplete="new-password"
          placeholder="Password (8+ characters)"
          className={inputClass}
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={pending} className={buttonClass}>
          {pending ? "Creating…" : "Create account"}
        </button>
      </form>
    </AuthCard>
  );
}
