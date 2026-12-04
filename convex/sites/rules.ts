import type { Infer } from "convex/values";
import { domainOf, normaliseUrl } from "../lib/ids";
import type { cadenceValidator, siteStatusValidator } from "./schema";

/**
 * M03 pure rules: URL parsing, cadence/locale/timezone validation and the site state machine.
 * Pure and runtime-agnostic: used by Convex functions and by the portal forms.
 * Functions return an error message (string) or the parsed value; callers turn messages into
 * INVALID_ARGUMENT errors.
 */

export type Cadence = Infer<typeof cadenceValidator>;
export type SiteStatus = Infer<typeof siteStatusValidator>;

/** Default for new sites: 2 posts a week, Tuesday and Friday, 10:00 local. */
export const DEFAULT_CADENCE: Cadence = { postsPerWeek: 2, weekdays: [2, 5], publishHourLocal: 10 };

export const WEEKDAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** Markets we target keyword data for. `numeric` is ISO 3166-1 numeric. */
export const COUNTRIES = [
  { code: "US", name: "United States", numeric: 840 },
  { code: "GB", name: "United Kingdom", numeric: 826 },
  { code: "IN", name: "India", numeric: 356 },
  { code: "CA", name: "Canada", numeric: 124 },
  { code: "AU", name: "Australia", numeric: 36 },
  { code: "NZ", name: "New Zealand", numeric: 554 },
  { code: "IE", name: "Ireland", numeric: 372 },
  { code: "ZA", name: "South Africa", numeric: 710 },
  { code: "SG", name: "Singapore", numeric: 702 },
  { code: "MY", name: "Malaysia", numeric: 458 },
  { code: "PH", name: "Philippines", numeric: 608 },
  { code: "ID", name: "Indonesia", numeric: 360 },
  { code: "TH", name: "Thailand", numeric: 764 },
  { code: "AE", name: "United Arab Emirates", numeric: 784 },
  { code: "SA", name: "Saudi Arabia", numeric: 682 },
  { code: "IL", name: "Israel", numeric: 376 },
  { code: "TR", name: "Turkey", numeric: 792 },
  { code: "EG", name: "Egypt", numeric: 818 },
  { code: "NG", name: "Nigeria", numeric: 566 },
  { code: "KE", name: "Kenya", numeric: 404 },
  { code: "PK", name: "Pakistan", numeric: 586 },
  { code: "BD", name: "Bangladesh", numeric: 50 },
  { code: "LK", name: "Sri Lanka", numeric: 144 },
  { code: "JP", name: "Japan", numeric: 392 },
  { code: "KR", name: "South Korea", numeric: 410 },
  { code: "HK", name: "Hong Kong", numeric: 344 },
  { code: "DE", name: "Germany", numeric: 276 },
  { code: "FR", name: "France", numeric: 250 },
  { code: "ES", name: "Spain", numeric: 724 },
  { code: "IT", name: "Italy", numeric: 380 },
  { code: "NL", name: "Netherlands", numeric: 528 },
  { code: "BE", name: "Belgium", numeric: 56 },
  { code: "CH", name: "Switzerland", numeric: 756 },
  { code: "AT", name: "Austria", numeric: 40 },
  { code: "SE", name: "Sweden", numeric: 752 },
  { code: "NO", name: "Norway", numeric: 578 },
  { code: "DK", name: "Denmark", numeric: 208 },
  { code: "FI", name: "Finland", numeric: 246 },
  { code: "PL", name: "Poland", numeric: 616 },
  { code: "PT", name: "Portugal", numeric: 620 },
  { code: "BR", name: "Brazil", numeric: 76 },
  { code: "MX", name: "Mexico", numeric: 484 },
  { code: "AR", name: "Argentina", numeric: 32 },
  { code: "CL", name: "Chile", numeric: 152 },
  { code: "CO", name: "Colombia", numeric: 170 },
] as const;

/** Content languages (ISO 639-1, as DataForSEO expects). */
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Spanish" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "it", name: "Italian" },
  { code: "pt", name: "Portuguese" },
  { code: "nl", name: "Dutch" },
  { code: "sv", name: "Swedish" },
  { code: "da", name: "Danish" },
  { code: "no", name: "Norwegian" },
  { code: "fi", name: "Finnish" },
  { code: "pl", name: "Polish" },
  { code: "tr", name: "Turkish" },
  { code: "ar", name: "Arabic" },
  { code: "he", name: "Hebrew" },
  { code: "hi", name: "Hindi" },
  { code: "id", name: "Indonesian" },
  { code: "ms", name: "Malay" },
  { code: "th", name: "Thai" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
] as const;

/** Google Ads / DataForSEO country geo target: 2000 + ISO numeric (US → 2840, IN → 2356). */
export function locationCodeFor(countryCode: string): number | null {
  const c = COUNTRIES.find((x) => x.code === countryCode.toUpperCase());
  return c ? 2000 + c.numeric : null;
}

export function parseLocale(input: { language: string; countryCode: string }) {
  const language = input.language.trim().toLowerCase();
  const countryCode = input.countryCode.trim().toUpperCase();
  if (!LANGUAGES.some((l) => l.code === language)) return `Unsupported language: ${input.language}`;
  const dataforseoLocationCode = locationCodeFor(countryCode);
  if (dataforseoLocationCode === null) return `Unsupported country: ${input.countryCode}`;
  return { language, countryCode, dataforseoLocationCode };
}

/**
 * Parse what an owner types ("Example.com/blog", "https://www.example.com") into the site's
 * domain and a starting origin. Paths are dropped: a site is its whole host.
 */
export function parseSiteUrl(input: string): { domain: string; origin: string } | string {
  const raw = input.trim();
  if (!raw) return "Enter your website address";
  if (raw.length > 300) return "That address is too long";
  let normalised: string;
  try {
    normalised = normaliseUrl(raw);
  } catch {
    return "That doesn't look like a website address";
  }
  const url = new URL(normalised);
  const host = url.hostname;
  if (url.port) return "Use the site's normal address, without a port number";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":") || host.startsWith("[")) return "Use a domain name, not an IP address";
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".localhost") || host === "localhost") {
    return "Use the public domain of your website (e.g. example.com)";
  }
  if (!/^[a-z0-9.-]+$/.test(host) || host.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    return "That domain isn't valid";
  }
  return { domain: domainOf(normalised), origin: url.origin };
}

/** Same site, allowing for "www." either way. */
export function sameSite(domain: string, host: string): boolean {
  return host.toLowerCase().replace(/^www\./, "") === domain;
}

export function validateCadence(c: Cadence): string | null {
  if (!Number.isInteger(c.postsPerWeek) || c.postsPerWeek < 1 || c.postsPerWeek > 7) return "Posts per week must be 1–7";
  if (c.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return "Weekdays must be 1 (Mon) – 7 (Sun)";
  if (new Set(c.weekdays).size !== c.weekdays.length) return "Each weekday can be picked once";
  if (c.weekdays.length !== c.postsPerWeek) return `Pick ${c.postsPerWeek} publishing day${c.postsPerWeek === 1 ? "" : "s"}`;
  if (!Number.isInteger(c.publishHourLocal) || c.publishHourLocal < 0 || c.publishHourLocal > 23) return "Publish hour must be 0–23";
  return null;
}

export function normaliseCadence(c: Cadence): Cadence {
  return { ...c, weekdays: [...c.weekdays].sort((a, b) => a - b) };
}

export function validateTimezone(tz: string): string | null {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(tz) || tz.length > 64) return `Unknown timezone: ${tz}`;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return null;
  } catch {
    return `Unknown timezone: ${tz}`;
  }
}

/** Site state machine (docs/architecture/state-machines.md). */
export const SITE_TRANSITIONS: Record<SiteStatus, SiteStatus[]> = {
  onboarding: ["ingesting"],
  ingesting: ["brain_review", "ingest_failed"],
  ingest_failed: ["ingesting"],
  brain_review: ["active"],
  active: ["paused"],
  paused: ["active"],
};

export function canTransitionSite(from: SiteStatus, to: SiteStatus): boolean {
  return SITE_TRANSITIONS[from].includes(to);
}
