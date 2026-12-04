"use client";

import { useSignInWithEmailPassword } from "@convex-dev/auth/methods/email-password/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { AuthCard, buttonClass, inputClass } from "@/components/auth/AuthCard";
import { authErrorMessage } from "@/components/auth/messages";
import { api } from "@/convex/_generated/api";

export default function SignInPage() {
  const { signIn, pending } = useSignInWithEmailPassword(api.auth);
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const result = await signIn({ email: String(form.get("email")), password: String(form.get("password")) });
    if (result.status === "complete") router.push("/dashboard");
    else setError(authErrorMessage(result.userError));
  }

  return (
    <AuthCard
      title="Sign in"
      footer={
        <div className="flex justify-between">
          <Link href="/sign-up" className="underline">
            Create an account
          </Link>
          <Link href="/reset-password" className="underline">
            Forgot password?
          </Link>
        </div>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <input name="email" type="email" required autoComplete="email" placeholder="Email" className={inputClass} />
        <input name="password" type="password" required autoComplete="current-password" placeholder="Password" className={inputClass} />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={pending} className={buttonClass}>
          {pending ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </AuthCard>
  );
}
