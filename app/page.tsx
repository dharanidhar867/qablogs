import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-6 py-24">
      <h1 className="text-3xl font-semibold tracking-tight">Blog Engine</h1>
      <p className="text-zinc-600">SEO blog posts written from your website and published on a schedule.</p>
      <div className="flex gap-3">
        <Link href="/sign-in" className="rounded-md bg-zinc-900 px-4 py-2 text-sm text-white">
          Sign in
        </Link>
        <Link href="/sign-up" className="rounded-md border border-zinc-300 px-4 py-2 text-sm">
          Create account
        </Link>
      </div>
    </main>
  );
}
