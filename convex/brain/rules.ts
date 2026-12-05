import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import { getSetting } from "../lib/settings";
import type { BusinessProfile } from "./types";

/**
 * M06.10 profile refresh rules (spec "Profile refresh rules"). After a refresh the profile is
 * re-synthesised (a new draft for the owner to confirm) when:
 *  - a new offering or location shows up in the facts, or
 *  - more than `brain.resynthChangedShare` of the sources changed, or
 *  - the last synthesis is more than `brain.resynthMaxAgeDays` old.
 * Otherwise only chunks and facts are refreshed.
 */

export type ResynthesisInput = {
  changedSources: number;
  totalSources: number;
  daysSinceSynthesis: number | null;
  newOfferings: string[];
  newLocations: string[];
  changedShare: number;
  maxAgeDays: number;
};

/** Why the profile should be re-synthesised, or null to keep it. */
export function resynthesisReason(i: ResynthesisInput): string | null {
  if (i.newOfferings.length) return `new offering: ${i.newOfferings.slice(0, 3).join(", ")}`;
  if (i.newLocations.length) return `new location: ${i.newLocations.slice(0, 3).join(", ")}`;
  if (i.totalSources > 0 && i.changedSources / i.totalSources > i.changedShare) {
    return `${i.changedSources} of ${i.totalSources} sources changed`;
  }
  if (i.daysSinceSynthesis === null || i.daysSinceSynthesis > i.maxAgeDays) {
    return i.daysSinceSynthesis === null ? "never synthesised" : `last synthesis ${Math.floor(i.daysSinceSynthesis)} days ago`;
  }
  return null;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N} ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** True when `name` matches a known name: equal, or one contains the other (plural / qualifier). */
export function knownName(name: string, known: string[]): boolean {
  const n = norm(name);
  if (!n) return true;
  return known.some((k) => {
    const m = norm(k);
    return m.length > 0 && (m === n || m.includes(n) || n.includes(m));
  });
}

const DAY_MS = 86_400_000;
const WATCHED: Array<Doc<"facts">["type"]> = ["offering", "location_detail"];
const MAX_KEYS = 2_000;

/**
 * The offering and location facts the site has before a refresh is processed. Re-processing a
 * page deletes and re-creates its facts, so "new" must mean "not there before", not a fresh createdAt.
 */
export const watchedFactKeys = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }): Promise<string[]> => {
    const keys: string[] = [];
    for (const type of WATCHED) {
      const facts = await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("type", type)).take(MAX_KEYS);
      keys.push(...facts.map((f) => f.normalisedKey));
    }
    return keys;
  },
});

/** Inputs for the rules after a refresh run (given the fact keys from before it), and the verdict. */
export const resynthesisCheck = internalQuery({
  args: { siteId: v.id("sites"), crawlRunId: v.id("crawlRuns"), keysBefore: v.array(v.string()) },
  handler: async (ctx, { siteId, crawlRunId, keysBefore }): Promise<{ reason: string | null; input: ResynthesisInput }> => {
    const site = await ctx.db.get(siteId);
    const scope = { siteId, orgId: site?.orgId as Id<"organizations"> | undefined };

    // Sources in the brain, and those this refresh changed (new, changed or gone).
    let totalSources = 0;
    for (const status of ["processed", "fetched"] as const) {
      totalSources += (await ctx.db.query("sources").withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", status)).take(5_000)).length;
    }
    const runSources = await ctx.db
      .query("sources")
      .withIndex("by_site_run", (q) => q.eq("siteId", siteId).eq("crawlRunId", crawlRunId))
      .take(5_000);
    const changedSources = runSources.filter((s) => s.refreshOutcome === "new" || s.refreshOutcome === "changed" || s.refreshOutcome === "removed").length;

    // The profile the owner works from: the confirmed one, else the newest draft.
    const confirmed = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "confirmed"))
      .first();
    const profile = (confirmed ?? (await ctx.db.query("businessProfiles").withIndex("by_site_version", (q) => q.eq("siteId", siteId)).order("desc").first()))
      ?.data as BusinessProfile | undefined;
    const offerings = profile?.offerings.map((o) => o.name) ?? [];
    const places = (profile?.locations ?? []).flatMap((l) => [l.city, l.region, l.serviceArea].filter((x): x is string => Boolean(x)));

    // Offering / location facts that weren't there before this refresh, and that the profile doesn't name.
    const before = new Set(keysBefore);
    const fresh = async (type: Doc<"facts">["type"]) =>
      (await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("type", type)).take(MAX_KEYS)).filter(
        (f) => !before.has(f.normalisedKey) && f.status !== "rejected",
      );
    const newOfferings = [...new Set((await fresh("offering")).map((f) => f.subject).filter((s) => !knownName(s, offerings)))];
    const newLocations = [
      ...new Set((await fresh("location_detail")).filter((f) => !knownName(f.subject, places) && !knownName(f.value, places)).map((f) => f.subject)),
    ];

    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    const input: ResynthesisInput = {
      changedSources,
      totalSources,
      daysSinceSynthesis: state?.lastSynthesisAt ? (Date.now() - state.lastSynthesisAt) / DAY_MS : null,
      newOfferings,
      newLocations,
      changedShare: await getSetting(ctx, "brain.resynthChangedShare", scope),
      maxAgeDays: await getSetting(ctx, "brain.resynthMaxAgeDays", scope),
    };
    return { reason: resynthesisReason(input), input };
  },
});
