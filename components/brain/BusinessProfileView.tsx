"use client";

import { useMutation, useQuery } from "convex/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { FactView } from "@/convex/brain/public";
import type { BusinessProfile, FactType, Trust } from "@/convex/brain/types";

/** M06.7 "Your business": the profile as an editable form, conflicting facts, all facts, Confirm. */

type Data = BusinessProfile;

const FACT_LABEL: Record<FactType, string> = {
  price: "Prices",
  duration: "Durations",
  year: "Years",
  count: "Numbers",
  certification: "Certifications",
  award: "Awards",
  guarantee: "Guarantees",
  statistic: "Statistics",
  team_credential: "Team credentials",
  policy: "Policies",
  testimonial: "Testimonials",
  location_detail: "Locations",
  offering: "Offerings",
};

const TRUST_LABEL: Record<Trust, string> = {
  owner: "you entered this",
  document: "from a document you uploaded",
  site: "from your website",
  third_party: "from another website",
};

const YMYL = ["health", "finance", "legal", "safety"] as const;

export function BusinessProfileView() {
  const { siteId } = useParams<{ siteId: string }>();
  const site = useQuery(api.sites.public.get, { siteId });
  const view = useQuery(api.brain.public.getProfile, site ? { siteId: site.id } : "skip");

  if (site === undefined || (site && view === undefined)) return <p className="text-sm text-zinc-600">Loading…</p>;
  if (site === null || !view) {
    return (
      <p className="text-sm text-zinc-600">
        Website not found. <Link href="/dashboard" className="underline">Back to the dashboard</Link>
      </p>
    );
  }

  const back = (
    <Link href={`/sites/${site.id}`} className="text-sm text-zinc-500">
      ← {site.domain}
    </Link>
  );

  if (!view.profile) {
    return (
      <div className="flex flex-col gap-4">
        {back}
        <h1 className="text-2xl font-semibold">Your business</h1>
        <p className="text-sm text-zinc-600">
          {view.siteStatus === "ingesting"
            ? "We're reading your website and documents. Your business profile will appear here when it's ready, usually within 15 minutes."
            : "Your business profile will appear here once we've read your website."}
        </p>
      </div>
    );
  }

  const { profile } = view;
  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-2">
        {back}
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl font-semibold">Your business</h1>
          <span className="rounded bg-zinc-100 px-2 py-0.5 text-xs text-zinc-700">
            {profile.status === "confirmed" ? `Confirmed (version ${profile.version})` : `Draft, version ${profile.version}`}
          </span>
        </div>
        <p className="max-w-2xl text-sm text-zinc-600">
          We wrote this profile from your website and documents. Every post we write uses it, so please check it, correct anything
          that&apos;s wrong, and confirm it.
          {view.confirmedVersion !== null && profile.status === "draft" && ` Posts keep using version ${view.confirmedVersion} until you confirm this one.`}
        </p>
      </div>

      {view.conflicts.length > 0 && (
        <Section title="Please check these" hint="We found different values for the same thing. Pick the right one, or enter it.">
          <div className="flex flex-col gap-4">
            {view.conflicts.map((c) => (
              <Conflict key={c.key} conflict={c} canEdit={view.canEdit} />
            ))}
          </div>
        </Section>
      )}

      <ProfileForm
        key={`${profile.id}`}
        siteId={site.id}
        version={profile.version}
        status={profile.status}
        initial={profile.data}
        canEdit={view.canEdit}
      />

      <Section title={`Facts we found (${view.factCount})`} hint="Used to keep posts accurate. Corrections you make in the profile become facts too.">
        <Facts facts={view.facts} />
      </Section>
    </div>
  );
}

// ── Conflicts ────────────────────────────────────────────────────────────────────────────

function Conflict({ conflict, canEdit }: { conflict: { type: FactType; subject: string; options: FactView[] }; canEdit: boolean }) {
  const resolve = useMutation(api.brain.public.resolveConflict);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (args: { keepFactId?: Id<"facts">; value?: string }) => {
    setBusy(true);
    setError(null);
    try {
      await resolve({ factId: conflict.options[0].id, ...args });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm">
      <p className="font-medium">
        {FACT_LABEL[conflict.type].replace(/s$/, "")}: {conflict.subject}
      </p>
      <ul className="mt-2 flex flex-col gap-2">
        {conflict.options.map((o) => (
          <li key={o.id} className="flex items-start justify-between gap-4 rounded-md bg-white p-2">
            <div>
              <p className="font-medium">{o.value}</p>
              <p className="text-xs text-zinc-600">
                {TRUST_LABEL[o.trust]}
                {o.trust !== "owner" && <>: &ldquo;{o.quote}&rdquo;</>}
              </p>
            </div>
            {canEdit && (
              <button disabled={busy} onClick={() => run({ keepFactId: o.id })} className="shrink-0 rounded-md border border-zinc-300 px-3 py-1 disabled:opacity-50">
                This is right
              </button>
            )}
          </li>
        ))}
      </ul>
      {canEdit && (
        <div className="mt-3 flex items-center gap-2">
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="Or enter the correct value" className="w-72 rounded-md border border-zinc-300 bg-white px-2 py-1.5" />
          <button disabled={busy || !value.trim()} onClick={() => run({ value })} className="rounded-md border border-zinc-300 bg-white px-3 py-1 disabled:opacity-50">
            Save
          </button>
        </div>
      )}
      {error && <p className="mt-2 text-red-700">{error}</p>}
    </div>
  );
}

// ── Facts ────────────────────────────────────────────────────────────────────────────────

function Facts({ facts }: { facts: FactView[] }) {
  if (facts.length === 0) return <p className="text-sm text-zinc-600">No facts yet.</p>;
  const byType = new Map<FactType, FactView[]>();
  for (const f of facts) byType.set(f.type, [...(byType.get(f.type) ?? []), f]);
  return (
    <div className="flex flex-col gap-2 text-sm">
      {[...byType.entries()].map(([type, list]) => (
        <details key={type} className="rounded-md border border-zinc-200 p-3">
          <summary className="cursor-pointer font-medium">
            {FACT_LABEL[type]} ({list.length})
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {list.map((f) => (
              <li key={f.id} className="flex gap-2">
                <span className="text-zinc-500">{f.subject}:</span>
                <span>{f.value}</span>
                {f.status === "verified" && <span className="text-xs text-emerald-700">confirmed</span>}
                {f.status === "conflict" && <span className="text-xs text-amber-700">needs checking</span>}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

// ── The profile form ─────────────────────────────────────────────────────────────────────

/** Trims text, drops empty list entries and rows without their key field. */
function clean(d: Data): Data {
  const t = (s: string) => s.trim();
  const n = (s: string | null) => (s && s.trim() ? s.trim() : null);
  const list = (xs: string[]) => xs.map(t).filter(Boolean);
  return {
    ...d,
    identity: {
      ...d.identity,
      name: t(d.identity.name),
      legalName: n(d.identity.legalName),
      tagline: n(d.identity.tagline),
      businessType: t(d.identity.businessType),
      industry: t(d.identity.industry),
      subIndustry: n(d.identity.subIndustry),
      foundedYear: d.identity.foundedYear && Number.isFinite(d.identity.foundedYear) ? Math.round(d.identity.foundedYear) : null,
    },
    offerings: d.offerings
      .filter((o) => o.name.trim())
      .map((o) => ({ ...o, name: t(o.name), category: t(o.category), description: t(o.description), priceInfo: n(o.priceInfo), url: n(o.url), differentiators: list(o.differentiators) })),
    locations: d.locations
      .filter((l) => l.city.trim())
      .map((l) => ({ ...l, city: t(l.city), region: n(l.region), country: t(l.country), serviceArea: n(l.serviceArea) })),
    audiences: d.audiences
      .filter((a) => a.persona.trim())
      .map((a) => ({ ...a, persona: t(a.persona), painPoints: list(a.painPoints), goals: list(a.goals), objections: list(a.objections) })),
    positioning: { ...d.positioning, usp: list(d.positioning.usp), competitorsNamed: list(d.positioning.competitorsNamed) },
    voice: {
      ...d.voice,
      tone: list(d.voice.tone),
      readingLevel: t(d.voice.readingLevel),
      doList: list(d.voice.doList),
      dontList: list(d.voice.dontList),
      sampleParagraphs: list(d.voice.sampleParagraphs),
    },
    rules: { ...d.rules, bannedWords: list(d.rules.bannedWords), bannedClaims: list(d.rules.bannedClaims), requiredDisclaimers: list(d.rules.requiredDisclaimers) },
    conversion: {
      primaryCTA: d.conversion.primaryCTA && d.conversion.primaryCTA.text.trim() ? { text: t(d.conversion.primaryCTA.text), url: n(d.conversion.primaryCTA.url) } : null,
      secondaryCTAs: d.conversion.secondaryCTAs.filter((c) => c.text.trim()).map((c) => ({ text: t(c.text), url: n(c.url) })),
      leadMagnets: list(d.conversion.leadMagnets),
    },
    contentPillars: d.contentPillars
      .filter((p) => p.name.trim())
      .map((p) => ({ ...p, name: t(p.name), description: t(p.description), relatedOfferings: list(p.relatedOfferings) })),
  };
}

function ProfileForm(props: { siteId: Id<"sites">; version: number; status: string; initial: Data; canEdit: boolean }) {
  const { siteId, version, status, initial, canEdit } = props;
  const save = useMutation(api.brain.public.saveProfileEdits);
  const confirm = useMutation(api.brain.public.confirmProfile);
  const [d, setD] = useState<Data>(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const dirty = JSON.stringify(d) !== JSON.stringify(initial);

  /** Immutable update of one top-level section. */
  const set = <K extends keyof Data>(key: K, value: Data[K]) => {
    setD((prev) => ({ ...prev, [key]: value }));
    setMessage(null);
  };

  async function submit(andConfirm: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      let v = version;
      if (dirty) v = (await save({ siteId, baseVersion: version, data: clean(d) })).version;
      if (andConfirm) await confirm({ siteId, version: v });
      setMessage({ ok: true, text: andConfirm ? "Confirmed. We'll use this profile for your posts." : "Saved" });
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  const id = d.identity;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit(false);
      }}
      className="flex flex-col gap-10"
    >
      <fieldset disabled={!canEdit || busy} className="flex flex-col gap-10">
        <Section title="About the business">
          <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2">
            <Text label="Business name" value={id.name} onChange={(name) => set("identity", { ...id, name })} />
            <Text label="Tagline" value={id.tagline ?? ""} onChange={(tagline) => set("identity", { ...id, tagline })} />
            <Text label="Type of business" value={id.businessType} onChange={(businessType) => set("identity", { ...id, businessType })} placeholder="clinic, agency, shop…" />
            <Text label="Industry" value={id.industry} onChange={(industry) => set("identity", { ...id, industry })} />
            <Text label="Speciality" value={id.subIndustry ?? ""} onChange={(subIndustry) => set("identity", { ...id, subIndustry })} />
            <Text
              label="Year founded"
              value={id.foundedYear ? String(id.foundedYear) : ""}
              onChange={(y) => set("identity", { ...id, foundedYear: y.trim() ? Number(y.replace(/\D/g, "")) || null : null })}
            />
          </div>
        </Section>

        <Section title="What you offer" hint="Each service or product line. Prices as you'd state them to a customer.">
          <Rows
            items={d.offerings}
            onChange={(offerings) => set("offerings", offerings)}
            blank={{ name: "", category: "", description: "", priceInfo: null, url: null, differentiators: [], sourceIds: [] }}
            addLabel="Add an offering"
            render={(o, up) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Text label="Name" value={o.name} onChange={(name) => up({ ...o, name })} />
                <Text label="Category" value={o.category} onChange={(category) => up({ ...o, category })} />
                <Text label="Price" value={o.priceInfo ?? ""} onChange={(priceInfo) => up({ ...o, priceInfo })} placeholder="e.g. from ₹25,000 per tooth" />
                <Text label="Page on your site" value={o.url ?? ""} onChange={(url) => up({ ...o, url })} />
                <div className="sm:col-span-2">
                  <Text label="Description" multiline value={o.description} onChange={(description) => up({ ...o, description })} />
                </div>
                <div className="sm:col-span-2">
                  <Lines label="What makes it different" value={o.differentiators} onChange={(differentiators) => up({ ...o, differentiators })} />
                </div>
              </div>
            )}
          />
        </Section>

        <Section title="Where you work">
          <Rows
            items={d.locations}
            onChange={(locations) => set("locations", locations)}
            blank={{ city: "", region: null, country: "", serviceArea: null, isHQ: false }}
            addLabel="Add a location"
            render={(l, up) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                <Text label="City" value={l.city} onChange={(city) => up({ ...l, city })} />
                <Text label="State / region" value={l.region ?? ""} onChange={(region) => up({ ...l, region })} />
                <Text label="Country" value={l.country} onChange={(country) => up({ ...l, country })} />
                <Text label="Area served" value={l.serviceArea ?? ""} onChange={(serviceArea) => up({ ...l, serviceArea })} />
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={l.isHQ} onChange={(e) => up({ ...l, isHQ: e.target.checked })} /> Main location
                </label>
              </div>
            )}
          />
        </Section>

        <Section title="Who your customers are">
          <Rows
            items={d.audiences}
            onChange={(audiences) => set("audiences", audiences)}
            blank={{ persona: "", painPoints: [], goals: [], objections: [], sophistication: "novice" }}
            addLabel="Add a customer type"
            render={(a, up) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Text label="Who they are" value={a.persona} onChange={(persona) => up({ ...a, persona })} />
                <Select
                  label="How much they already know"
                  value={a.sophistication}
                  options={[["novice", "New to the topic"], ["intermediate", "Some knowledge"], ["expert", "Experts"]]}
                  onChange={(sophistication) => up({ ...a, sophistication })}
                />
                <Lines label="Their problems" value={a.painPoints} onChange={(painPoints) => up({ ...a, painPoints })} />
                <Lines label="What they want" value={a.goals} onChange={(goals) => up({ ...a, goals })} />
                <Lines label="What makes them hesitate" value={a.objections} onChange={(objections) => up({ ...a, objections })} />
              </div>
            )}
          />
        </Section>

        <Section title="What sets you apart">
          <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2">
            <Lines label="Strengths" value={d.positioning.usp} onChange={(usp) => set("positioning", { ...d.positioning, usp })} />
            <Lines label="Competitors you mention by name" value={d.positioning.competitorsNamed} onChange={(competitorsNamed) => set("positioning", { ...d.positioning, competitorsNamed })} />
          </div>
        </Section>

        <Section title="How you write" hint="Posts follow this voice. The sample paragraphs are taken word for word from your own copy.">
          <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2">
            <Text label="Tone" value={d.voice.tone.join(", ")} onChange={(s) => set("voice", { ...d.voice, tone: s.split(",") })} placeholder="warm, reassuring, expert" />
            <Select
              label="Formality"
              value={String(d.voice.formality)}
              options={[["1", "1: very casual"], ["2", "2: casual"], ["3", "3: neutral"], ["4", "4: formal"], ["5", "5: very formal"]]}
              onChange={(f) => set("voice", { ...d.voice, formality: Number(f) })}
            />
            <Select
              label="Speaks as"
              value={d.voice.perspective}
              options={[["we", "We / our"], ["I", "I / my"], ["third", "The business by name"]]}
              onChange={(perspective) => set("voice", { ...d.voice, perspective })}
            />
            <Text label="Reading level" value={d.voice.readingLevel} onChange={(readingLevel) => set("voice", { ...d.voice, readingLevel })} />
            <Lines label="Always do" value={d.voice.doList} onChange={(doList) => set("voice", { ...d.voice, doList })} />
            <Lines label="Never do" value={d.voice.dontList} onChange={(dontList) => set("voice", { ...d.voice, dontList })} />
            <div className="sm:col-span-2">
              <Paragraphs label="Sample paragraphs" value={d.voice.sampleParagraphs} onChange={(sampleParagraphs) => set("voice", { ...d.voice, sampleParagraphs })} />
            </div>
          </div>
        </Section>

        <Section title="Rules for every post">
          <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-3">
            <Lines label="Words to avoid" value={d.rules.bannedWords} onChange={(bannedWords) => set("rules", { ...d.rules, bannedWords })} />
            <Lines label="Claims never to make" value={d.rules.bannedClaims} onChange={(bannedClaims) => set("rules", { ...d.rules, bannedClaims })} />
            <Lines label="Disclaimers to include" value={d.rules.requiredDisclaimers} onChange={(requiredDisclaimers) => set("rules", { ...d.rules, requiredDisclaimers })} />
          </div>
          <div className="flex flex-wrap gap-4 text-sm">
            <span className="text-zinc-600">Sensitive topics (posts get extra expert review):</span>
            {YMYL.map((c) => (
              <label key={c} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={d.rules.ymylCategories.includes(c)}
                  onChange={(e) =>
                    set("rules", { ...d.rules, ymylCategories: e.target.checked ? [...d.rules.ymylCategories, c] : d.rules.ymylCategories.filter((x) => x !== c) })
                  }
                />
                {c}
              </label>
            ))}
          </div>
        </Section>

        <Section title="What readers should do next">
          <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2">
            <Text
              label="Main call to action"
              value={d.conversion.primaryCTA?.text ?? ""}
              onChange={(text) => set("conversion", { ...d.conversion, primaryCTA: { text, url: d.conversion.primaryCTA?.url ?? null } })}
              placeholder="Book a consultation"
            />
            <Text
              label="Its link"
              value={d.conversion.primaryCTA?.url ?? ""}
              onChange={(url) => set("conversion", { ...d.conversion, primaryCTA: { text: d.conversion.primaryCTA?.text ?? "", url } })}
            />
            <Lines label="Free guides or offers" value={d.conversion.leadMagnets} onChange={(leadMagnets) => set("conversion", { ...d.conversion, leadMagnets })} />
          </div>
        </Section>

        <Section title="Topics you can write about">
          <Rows
            items={d.contentPillars}
            onChange={(contentPillars) => set("contentPillars", contentPillars)}
            blank={{ name: "", description: "", relatedOfferings: [] }}
            addLabel="Add a topic"
            render={(p, up) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Text label="Topic" value={p.name} onChange={(name) => up({ ...p, name })} />
                <Text label="What it covers" value={p.description} onChange={(description) => up({ ...p, description })} />
              </div>
            )}
          />
        </Section>
      </fieldset>

      {canEdit && (
        <div className="sticky bottom-0 flex items-center gap-3 border-t border-zinc-200 bg-white py-3 text-sm">
          <button type="submit" disabled={busy || !dirty} className="rounded-md border border-zinc-300 px-4 py-2 disabled:opacity-50">
            Save changes
          </button>
          {(status === "draft" || dirty) && (
            <button type="button" disabled={busy} onClick={() => void submit(true)} className="rounded-md bg-zinc-900 px-4 py-2 text-white disabled:opacity-50">
              {dirty ? "Save and confirm" : "Confirm profile"}
            </button>
          )}
          {message && <span className={message.ok ? "text-emerald-700" : "text-red-700"}>{message.text}</span>}
        </div>
      )}
    </form>
  );
}

// ── Small form pieces ────────────────────────────────────────────────────────────────────

const inputClass = "rounded-md border border-zinc-300 px-2 py-1.5 text-sm disabled:bg-zinc-50";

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

function Text(p: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; multiline?: boolean }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{p.label}</span>
      {p.multiline ? (
        <textarea rows={3} value={p.value} placeholder={p.placeholder} onChange={(e) => p.onChange(e.target.value)} className={inputClass} />
      ) : (
        <input value={p.value} placeholder={p.placeholder} onChange={(e) => p.onChange(e.target.value)} className={inputClass} />
      )}
    </label>
  );
}

/** A list of short strings, one per line. */
function Lines(p: { label: string; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{p.label}</span>
      <textarea rows={Math.max(3, p.value.length + 1)} value={p.value.join("\n")} onChange={(e) => p.onChange(e.target.value.split("\n"))} className={inputClass} />
      <span className="text-xs text-zinc-500">One per line</span>
    </label>
  );
}

/** Paragraphs separated by a blank line. */
function Paragraphs(p: { label: string; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{p.label}</span>
      <textarea rows={8} value={p.value.join("\n\n")} onChange={(e) => p.onChange(e.target.value.split(/\n\s*\n/))} className={inputClass} />
      <span className="text-xs text-zinc-500">Leave a blank line between paragraphs</span>
    </label>
  );
}

function Select<V extends string>(p: { label: string; value: V; options: Array<[V, string]>; onChange: (v: V) => void }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{p.label}</span>
      <select value={p.value} onChange={(e) => p.onChange(e.target.value as V)} className={inputClass}>
        {p.options.map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Editable rows with add and remove. */
function Rows<T>(p: { items: T[]; onChange: (items: T[]) => void; blank: T; addLabel: string; render: (item: T, update: (item: T) => void) => ReactNode }) {
  return (
    <div className="flex max-w-3xl flex-col gap-3">
      {p.items.map((item, i) => (
        <div key={i} className="relative rounded-md border border-zinc-200 p-3">
          {p.render(item, (next) => p.onChange(p.items.map((x, j) => (j === i ? next : x))))}
          <button type="button" onClick={() => p.onChange(p.items.filter((_, j) => j !== i))} className="mt-2 text-xs text-zinc-500 underline">
            Remove
          </button>
        </div>
      ))}
      <button type="button" onClick={() => p.onChange([...p.items, structuredClone(p.blank)])} className="self-start rounded-md border border-zinc-300 px-3 py-1 text-sm">
        {p.addLabel}
      </button>
    </div>
  );
}
