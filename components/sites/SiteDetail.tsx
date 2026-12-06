"use client";

import { useMutation, useQuery } from "convex/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { errorMessage } from "@/components/errors";
import { BrandKitSection } from "@/components/sites/BrandKitSection";
import { DocumentsSection } from "@/components/sites/DocumentsSection";
import { SourcesList } from "@/components/sites/SourcesList";
import { CadenceFields, LocaleFields, TimezoneSelect } from "@/components/sites/fields";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { SiteView } from "@/convex/sites/public";
import { validateCadence, WEEKDAY_NAMES } from "@/convex/sites/rules";

const STATUS_LABEL: Record<SiteView["status"], string> = {
  onboarding: "Setting up",
  ingesting: "Reading your site",
  ingest_failed: "Reading failed",
  brain_review: "Profile ready to review",
  active: "Active",
  paused: "Paused",
};

export function SiteDetail() {
  const { siteId } = useParams<{ siteId: string }>();
  const site = useQuery(api.sites.public.get, { siteId });
  const me = useQuery(api.core.me.current);
  if (site === undefined || me === undefined) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (site === null) {
    return (
      <p className="text-sm text-zinc-600">
        Website not found. <Link href="/dashboard" className="underline">Back to the dashboard</Link>
      </p>
    );
  }
  const isOwner = me.role === "owner";
  return (
    <div className="flex flex-col gap-10">
      <div>
        <Link href="/dashboard" className="text-sm text-zinc-500">
          ← Dashboard
        </Link>
        <div className="mt-2 flex items-baseline gap-3">
          <h1 className="text-2xl font-semibold">{site.domain}</h1>
          <span className="rounded bg-zinc-100 px-2 py-0.5 text-xs text-zinc-700">{STATUS_LABEL[site.status]}</span>
        </div>
      </div>
      {site.status === "brain_review" && (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
          <p>Your business profile is ready. Check it and confirm it so we can start planning posts.</p>
          <Link href={`/sites/${site.id}/business`} className="shrink-0 rounded-md bg-zinc-900 px-4 py-2 text-white">
            Review profile
          </Link>
        </div>
      )}
      {(site.status === "active" || site.status === "paused") && (
        <div className="flex gap-4 text-sm">
          <Link href={`/sites/${site.id}/business`} className="underline">
            Your business profile
          </Link>
          <Link href={`/sites/${site.id}/opportunities`} className="underline">
            Opportunities
          </Link>
        </div>
      )}
      <UrlCheck site={site} />
      <Checklist site={site} isOwner={isOwner} />
      {site.status !== "onboarding" && (
        <Section title="Pages we read">
          <SourcesList siteId={site.id} />
        </Section>
      )}
      <Section title="Publishing settings">
        {isOwner ? <SettingsForm site={site} /> : <SettingsSummary site={site} />}
      </Section>
      <Section title="Brand kit" hint="Optional. Used for images and to keep posts on-brand.">
        <BrandKitSection siteId={site.id} />
      </Section>
      <Section title="Documents and notes" hint="Optional. Brochures, price lists and notes fill gaps your website leaves.">
        <DocumentsSection siteId={site.id} />
      </Section>
      <Section title="Competitors" hint="Optional. We also find competitors from search results later.">
        <Competitors siteId={site.id} />
      </Section>
      <Section title="Connections" hint="Optional. Without them we use keyword data only and deliver posts for you to paste.">
        <Integrations siteId={site.id} />
      </Section>
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="font-medium">{title}</h2>
        {hint && <p className="text-sm text-zinc-600">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function UrlCheck({ site }: { site: SiteView }) {
  const recheck = useMutation(api.sites.public.recheckUrl);
  const { urlCheck } = site;
  const box = "rounded-lg border p-4 text-sm";
  if (urlCheck.status === "pending") return <div className={`${box} border-zinc-200 text-zinc-700`}>Checking {site.domain}…</div>;
  if (urlCheck.status === "failed") {
    return (
      <div className={`${box} flex flex-col gap-2 border-red-200 bg-red-50 text-red-800`}>
        <p>We couldn&apos;t confirm your website. {urlCheck.message}</p>
        <button onClick={() => recheck({ siteId: site.id })} className="self-start rounded-md border border-red-300 bg-white px-3 py-1 text-red-800">
          Check again
        </button>
      </div>
    );
  }
  return (
    <div className={`${box} border-emerald-200 bg-emerald-50 text-emerald-900`}>
      <p>
        Found your site at <span className="font-mono">{site.canonicalOrigin ?? site.domain}</span>. Not the right address? Check for typos,
        or contact us.
      </p>
      {urlCheck.message && <p className="mt-1 text-emerald-800">{urlCheck.message}</p>}
    </div>
  );
}

function Checklist({ site, isOwner }: { site: SiteView; isOwner: boolean }) {
  const start = useMutation(api.sites.public.startIngestion);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reviewPending = site.review?.status === "pending";
  const rejected = site.review?.status === "rejected";
  const failed = site.status === "ingest_failed";

  const startButton = (label: string) =>
    isOwner ? (
      <button
        disabled={!site.readyForIngestion || busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await start({ siteId: site.id });
          } catch (e) {
            setError(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
        className="mt-3 rounded-md bg-zinc-900 px-4 py-2 text-white disabled:opacity-50"
      >
        {label}
      </button>
    ) : (
      <p className="mt-2 text-zinc-500">A workspace owner can start this.</p>
    );

  return (
    <section className="flex flex-col gap-1 rounded-lg border border-zinc-200 p-4 text-sm">
      <h2 className="font-medium">{site.status === "onboarding" ? "Next: read your website" : "Reading your website"}</h2>
      {rejected ? (
        <p className="text-red-700">This domain is registered to another account, so we can&apos;t set it up here. Contact us if this is your site.</p>
      ) : reviewPending ? (
        <p className="text-zinc-700">This domain is already registered with another account. Our team will confirm it with you before we read the site.</p>
      ) : site.status === "onboarding" ? (
        <>
          <p className="text-zinc-700">
            {site.readyForIngestion ? "Your site is ready. Add the optional details below first if you like." : "Waiting for the website check to pass."}
          </p>
          {startButton("Start reading my site")}
        </>
      ) : (
        <>
          <IngestionProgress siteId={site.id} />
          {failed && startButton("Try again")}
        </>
      )}
      {error && <p className="text-red-600">{error}</p>}
    </section>
  );
}

function IngestionProgress({ siteId }: { siteId: Id<"sites"> }) {
  const run = useQuery(api.ingestion.web.public.runStatus, { siteId });
  if (run === undefined) return <p className="text-zinc-600">Loading…</p>;
  if (run === null) return <p className="text-zinc-600">Not started yet.</p>;
  if (run.status === "running") {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between text-zinc-700">
          <span>
            {run.stageLabel}
            {run.pagesTotal !== null && run.stage === "fetching" ? ` (${run.pagesDone} of ${run.pagesTotal} pages)` : ""}…
          </span>
          <span>{run.progress}%</span>
        </div>
        <div className="h-2 w-full rounded bg-zinc-200">
          <div className="h-2 rounded bg-zinc-900 transition-all" style={{ width: `${run.progress}%` }} />
        </div>
        <p className="text-xs text-zinc-500">You can leave this page; reading continues in the background.</p>
      </div>
    );
  }
  if (run.status === "completed") {
    return (
      <p className="text-zinc-700">
        We read {run.stats.fetched} page{run.stats.fetched === 1 ? "" : "s"} of your site
        {run.stats.failed ? ` (${run.stats.failed} couldn't be read)` : ""}. Next we&apos;ll draft your business profile for you to review.
      </p>
    );
  }
  return (
    <div className="text-red-700">
      <p>{run.status === "cancelled" ? "Reading was stopped." : "We couldn't read your site."}</p>
      {run.lastError && <p className="text-xs">{friendlyIngestionError(run.lastError)}</p>}
      <p className="mt-1 text-zinc-600">You can try again, or upload documents about your business instead (coming soon).</p>
    </div>
  );
}

function friendlyIngestionError(err: string): string {
  if (err.includes("FETCH_BLOCKED")) return "Your site's robots.txt blocks our reader. Allow BlogEngineBot, or upload documents instead.";
  if (/could not be read|No page could be read/.test(err)) return "Most pages couldn't be read. Your site may block automated visitors.";
  if (err.includes("No pages found")) return "We couldn't find any pages on your site.";
  return err.replace(/^[A-Z_]+: /, "");
}

const POLICY_LABEL: Record<SiteView["approvalPolicy"], string> = {
  every_post: "I approve every post",
  auto_after_days: "Publish automatically if I don't respond within N days",
  auto_standard_only: "Publish standard posts automatically; I approve in-depth ones",
  auto_all: "Publish everything automatically",
};

function SettingsSummary({ site }: { site: SiteView }) {
  return (
    <ul className="text-sm text-zinc-700">
      <li>
        {site.cadence.weekdays.map((d) => WEEKDAY_NAMES[d]).join(", ")} at {String(site.cadence.publishHourLocal).padStart(2, "0")}:00 ({site.timezone})
      </li>
      <li>
        Language {site.locale.language}, market {site.locale.countryCode}
      </li>
      <li>{POLICY_LABEL[site.approvalPolicy]}</li>
      <li>{site.publishMode === "draft_first" ? "Posts go to your CMS as drafts first" : "Posts go live directly"}</li>
      <li className="text-zinc-500">Only workspace owners can change these.</li>
    </ul>
  );
}

function SettingsForm({ site }: { site: SiteView }) {
  const update = useMutation(api.sites.public.update);
  const [cadence, setCadence] = useState(site.cadence);
  const [locale, setLocale] = useState({ language: site.locale.language, countryCode: site.locale.countryCode });
  const [timezone, setTimezone] = useState(site.timezone);
  const [approvalPolicy, setPolicy] = useState(site.approvalPolicy);
  const [autoApproveDays, setDays] = useState(site.autoApproveDays ?? 3);
  const [publishMode, setMode] = useState(site.publishMode);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    const cadenceError = validateCadence(cadence);
    if (cadenceError) return setStatus({ ok: false, text: cadenceError });
    try {
      await update({
        siteId: site.id,
        cadence,
        locale,
        timezone,
        approvalPolicy,
        publishMode,
        ...(approvalPolicy === "auto_after_days" ? { autoApproveDays } : {}),
      });
      setStatus({ ok: true, text: "Saved" });
    } catch (e) {
      setStatus({ ok: false, text: errorMessage(e) });
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <CadenceFields value={cadence} onChange={setCadence} />
      <LocaleFields value={locale} onChange={setLocale} />
      <TimezoneSelect value={timezone} onChange={setTimezone} />
      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="mb-1 font-medium">Approval</legend>
        {(Object.keys(POLICY_LABEL) as Array<SiteView["approvalPolicy"]>).map((p) => (
          <label key={p} className="flex items-center gap-2">
            <input type="radio" checked={approvalPolicy === p} onChange={() => setPolicy(p)} />
            {POLICY_LABEL[p].replace("N days", `${autoApproveDays} days`)}
          </label>
        ))}
        {approvalPolicy === "auto_after_days" && (
          <label className="ml-6 flex items-center gap-2">
            Days
            <input
              type="number"
              min={1}
              max={30}
              value={autoApproveDays}
              onChange={(e) => setDays(Number(e.target.value))}
              className="w-16 rounded-md border border-zinc-300 px-2 py-1"
            />
          </label>
        )}
      </fieldset>
      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="mb-1 font-medium">Publishing</legend>
        <label className="flex items-center gap-2">
          <input type="radio" checked={publishMode === "draft_first"} onChange={() => setMode("draft_first")} />
          Send posts to my CMS as drafts first
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={publishMode === "live"} onChange={() => setMode("live")} />
          Publish approved posts live
        </label>
      </fieldset>
      <div className="flex items-center gap-3">
        <button onClick={save} className="rounded-md bg-zinc-900 px-4 py-2 text-sm text-white">
          Save settings
        </button>
        {status && <span className={`text-sm ${status.ok ? "text-emerald-700" : "text-red-600"}`}>{status.text}</span>}
      </div>
    </div>
  );
}

function Competitors({ siteId }: { siteId: Id<"sites"> }) {
  const list = useQuery(api.competitors.public.list, { siteId });
  const add = useMutation(api.competitors.public.add);
  const remove = useMutation(api.competitors.public.remove);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2 text-sm">
      {list && list.length > 0 && (
        <ul className="flex flex-col gap-1">
          {list.map((c) => (
            <li key={c.id} className="flex items-center gap-3">
              <span className="font-mono">{c.domain}</span>
              {c.source === "derived" && <span className="text-xs text-zinc-500">found by us</span>}
              <button onClick={() => remove({ competitorId: c.id })} className="text-xs text-zinc-500 underline">
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            await add({ siteId, url });
            setUrl("");
          } catch (err) {
            setError(errorMessage(err));
          }
        }}
        className="flex gap-2"
      >
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="competitor.com" className="rounded-md border border-zinc-300 px-2 py-1.5" />
        <button className="rounded-md border border-zinc-300 px-3 py-1.5">Add</button>
      </form>
      {error && <p className="text-red-600">{error}</p>}
    </div>
  );
}

const INTEGRATION_CARDS = [
  { kind: "gsc", name: "Google Search Console", why: "Real search data for topics and results reports." },
  { kind: "wordpress", name: "WordPress", why: "Publish posts straight to your site." },
] as const;

function Integrations({ siteId }: { siteId: Id<"sites"> }) {
  const rows = useQuery(api.sites.public.integrations, { siteId });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {INTEGRATION_CARDS.map((card) => {
        const row = rows?.find((r) => r.kind === card.kind);
        return (
          <div key={card.kind} className="rounded-lg border border-zinc-200 p-4 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-medium">{card.name}</span>
              <span className={`text-xs ${row?.status === "connected" ? "text-emerald-700" : row?.status === "error" ? "text-red-600" : "text-zinc-500"}`}>
                {row ? row.status : "not connected"}
              </span>
            </div>
            <p className="mt-1 text-zinc-600">{card.why}</p>
            {row?.lastError && <p className="mt-1 text-red-600">{row.lastError}</p>}
            {/* Connect flows: M03.5 (Google OAuth) and M03.6 (WordPress application password). */}
            <button disabled className="mt-3 rounded-md border border-zinc-300 px-3 py-1 opacity-50" title="Coming soon">
              {row ? "Reconnect" : "Connect"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
