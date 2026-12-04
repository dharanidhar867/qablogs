import Link from "next/link";
import type { ReactNode } from "react";
import { RequireWorkspace } from "@/components/account/RequireWorkspace";
import { SignOutButton } from "@/components/account/SignOutButton";
import { WorkspaceSwitcher } from "@/components/account/WorkspaceSwitcher";

/** Client portal shell. Every page inside is org-scoped. proxy.ts requires sign-in. */
export default function PortalLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b border-zinc-200 px-6 py-3">
        <div className="flex items-center gap-6">
          <Link href="/dashboard" className="font-semibold">
            Blog Engine
          </Link>
          <WorkspaceSwitcher />
        </div>
        <SignOutButton />
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-8">
        <RequireWorkspace>{children}</RequireWorkspace>
      </main>
    </div>
  );
}
