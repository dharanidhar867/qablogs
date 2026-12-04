import Link from "next/link";
import type { ReactNode } from "react";

export function AuthCard({ title, children, footer }: { title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-sm rounded-xl border border-zinc-200 p-8 shadow-sm">
        <Link href="/" className="text-sm font-semibold text-zinc-500">
          Blog Engine
        </Link>
        <h1 className="mt-2 mb-6 text-xl font-semibold">{title}</h1>
        {children}
        {footer && <div className="mt-6 text-sm text-zinc-600">{footer}</div>}
      </div>
    </main>
  );
}

export const inputClass = "w-full rounded-md border border-zinc-300 px-3 py-2 text-sm";
export const buttonClass = "w-full rounded-md bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50";
