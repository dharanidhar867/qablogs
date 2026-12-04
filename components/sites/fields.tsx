"use client";

import { useState } from "react";
import { COUNTRIES, LANGUAGES, WEEKDAY_NAMES, type Cadence } from "@/convex/sites/rules";

/** Shared site form fields (onboarding wizard and site settings). */

const input = "rounded-md border border-zinc-300 px-2 py-1.5 text-sm";

export function CadenceFields({ value, onChange }: { value: Cadence; onChange: (c: Cadence) => void }) {
  const toggle = (day: number) => {
    const weekdays = value.weekdays.includes(day) ? value.weekdays.filter((d) => d !== day) : [...value.weekdays, day].sort((a, b) => a - b);
    onChange({ ...value, weekdays, postsPerWeek: Math.max(1, weekdays.length) });
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">Publishing days</span>
        <div className="flex flex-wrap gap-1">
          {[1, 2, 3, 4, 5, 6, 7].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => toggle(d)}
              aria-pressed={value.weekdays.includes(d)}
              className={`w-12 rounded-md border px-2 py-1 text-sm ${value.weekdays.includes(d) ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300"}`}
            >
              {WEEKDAY_NAMES[d]}
            </button>
          ))}
        </div>
        <span className="text-xs text-zinc-500">
          {value.weekdays.length} post{value.weekdays.length === 1 ? "" : "s"} a week, one on each picked day.
        </span>
      </div>
      <label className="flex items-center gap-2 text-sm">
        Publish at
        <select value={value.publishHourLocal} onChange={(e) => onChange({ ...value, publishHourLocal: Number(e.target.value) })} className={input}>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {String(h).padStart(2, "0")}:00
            </option>
          ))}
        </select>
        local time
      </label>
    </div>
  );
}

export type LocaleInput = { language: string; countryCode: string };

export function LocaleFields({ value, onChange }: { value: LocaleInput; onChange: (l: LocaleInput) => void }) {
  return (
    <div className="flex flex-wrap gap-4">
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Language of your posts</span>
        <select value={value.language} onChange={(e) => onChange({ ...value, language: e.target.value })} className={input}>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Main market</span>
        <select value={value.countryCode} onChange={(e) => onChange({ ...value, countryCode: e.target.value })} className={input}>
          {[...COUNTRIES]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
    </div>
  );
}

function timezones(): string[] {
  try {
    const list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone");
    if (list && list.length > 0) return list.includes("UTC") ? list : ["UTC", ...list];
  } catch {
    // older browsers: fall through
  }
  return ["UTC"];
}

export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function TimezoneSelect({ value, onChange }: { value: string; onChange: (tz: string) => void }) {
  const [options] = useState(() => {
    const all = timezones();
    return all.includes(value) ? all : [value, ...all];
  });
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">Timezone</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={input}>
        {options.map((tz) => (
          <option key={tz}>{tz}</option>
        ))}
      </select>
    </label>
  );
}

/** Guess the market from the browser locale (e.g. "en-IN" → IN), if we support it. */
export function browserCountry(): string {
  try {
    const region = new Intl.Locale(navigator.language).maximize().region;
    if (region && COUNTRIES.some((c) => c.code === region)) return region;
  } catch {
    // fall through
  }
  return "US";
}

export function browserLanguage(): string {
  try {
    const lang = navigator.language.split("-")[0].toLowerCase();
    if (LANGUAGES.some((l) => l.code === lang)) return lang;
  } catch {
    // fall through
  }
  return "en";
}
