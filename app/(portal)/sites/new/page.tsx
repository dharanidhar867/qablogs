"use client";

import { useMutation } from "convex/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { errorMessage } from "@/components/errors";
import {
  browserCountry,
  browserLanguage,
  browserTimezone,
  CadenceFields,
  LocaleFields,
  TimezoneSelect,
  type LocaleInput,
} from "@/components/sites/fields";
import { api } from "@/convex/_generated/api";
import { DEFAULT_CADENCE, parseSiteUrl, validateCadence, type Cadence } from "@/convex/sites/rules";

/** Onboarding wizard, steps 1–2 (M03.2). The optional steps and the start live on the site page. */
export default function NewSitePage() {
  const create = useMutation(api.sites.public.create);
  const router = useRouter();
  const [step, setStep] = useState<1 | 2>(1);
  const [url, setUrl] = useState("");
  const [domain, setDomain] = useState("");
  const [cadence, setCadence] = useState<Cadence>(DEFAULT_CADENCE);
  const [locale, setLocale] = useState<LocaleInput>({ language: "en", countryCode: "US" });
  const [timezone, setTimezone] = useState("UTC");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function next(e: FormEvent) {
    e.preventDefault();
    const parsed = parseSiteUrl(url);
    if (typeof parsed === "string") return setError(parsed);
    setError(null);
    setDomain(parsed.domain);
    // Browser defaults are read here, not at render, so server and client markup match.
    setTimezone(browserTimezone());
    setLocale({ language: browserLanguage(), countryCode: browserCountry() });
    setStep(2);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const cadenceError = validateCadence(cadence);
    if (cadenceError) return setError(cadenceError);
    setBusy(true);
    setError(null);
    try {
      const siteId = await create({ url, cadence, timezone, locale });
      router.push(`/sites/${siteId}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <div>
        <Link href="/dashboard" className="text-sm text-zinc-500">
          ← Dashboard
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">Add your website</h1>
        <p className="text-sm text-zinc-600">Step {step} of 2</p>
      </div>

      {step === 1 ? (
        <form onSubmit={next} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Website address</span>
            <input
              autoFocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="example.com"
              className="rounded-md border border-zinc-300 px-3 py-2"
            />
          </label>
          <p className="text-xs text-zinc-500">We read your public pages to learn about your business. Nothing on your site changes.</p>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button className="self-start rounded-md bg-zinc-900 px-4 py-2 text-sm text-white">Continue</button>
        </form>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-6">
          <p className="text-sm">
            Website: <span className="font-medium">{domain}</span>{" "}
            <button type="button" onClick={() => setStep(1)} className="text-zinc-500 underline">
              change
            </button>
          </p>
          <section className="flex flex-col gap-3">
            <h2 className="font-medium">How often should we publish?</h2>
            <CadenceFields value={cadence} onChange={setCadence} />
          </section>
          <section className="flex flex-col gap-3">
            <h2 className="font-medium">Language and market</h2>
            <LocaleFields value={locale} onChange={setLocale} />
            <TimezoneSelect value={timezone} onChange={setTimezone} />
          </section>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button disabled={busy} className="self-start rounded-md bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50">
            {busy ? "Adding…" : "Add website"}
          </button>
        </form>
      )}
    </div>
  );
}
