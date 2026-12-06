import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { orgMutation, orgQuery } from "../lib/functions";
import { getSetting } from "../lib/settings";
import { assertSameOrg, requireRole } from "../lib/tenancy";
import { startSearchIntelligence } from "../seo/start";
import { getOwnSite } from "../sites/access";
import { applySiteTransition } from "../sites/internal";
import { mergeFacts, normalise, type NewFact } from "./facts";
import { parseBusinessProfile, type BusinessProfile, type FactType, type Trust } from "./types";

/**
 * M06.7 portal functions for the "Your business" page: view the profile and facts, save edits
 * (owner), confirm (owner), resolve conflicting facts (owner). Members can view.
 */

const OWNER_QUOTE = "Entered by the business owner in the profile form.";
const MAX_FACTS_SHOWN = 300;

/** The version the owner is working on: the newest draft, else the confirmed one. */
async function currentProfile(ctx: QueryCtx, siteId: Id<"sites">): Promise<Doc<"businessProfiles"> | null> {
  const latest = await ctx.db
    .query("businessProfiles")
    .withIndex("by_site_version", (q) => q.eq("siteId", siteId))
    .order("desc")
    .first();
  if (!latest || latest.status !== "superseded") return latest;
  return await ctx.db
    .query("businessProfiles")
    .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "confirmed"))
    .first();
}

export type FactView = { id: Id<"facts">; type: FactType; subject: string; value: string; quote: string; trust: Trust; status: Doc<"facts">["status"] };

const factView = (f: Doc<"facts">): FactView => ({ id: f._id, type: f.type, subject: f.subject, value: f.value, quote: f.quote, trust: f.trust, status: f.status });

/** Conflicting facts grouped: each group is one subject with the values that disagree. */
function conflictGroups(facts: Doc<"facts">[]): Array<{ key: string; type: FactType; subject: string; options: FactView[] }> {
  const byId = new Map(facts.map((f) => [f._id as string, f]));
  const seen = new Set<string>();
  const groups: Array<{ key: string; type: FactType; subject: string; options: FactView[] }> = [];
  for (const f of facts) {
    if (f.status !== "conflict" || seen.has(f._id)) continue;
    const members = [f, ...(f.conflictWith ?? []).map((id) => byId.get(id)).filter((x): x is Doc<"facts"> => Boolean(x))];
    const fresh = members.filter((m) => !seen.has(m._id) && m.status !== "rejected");
    fresh.forEach((m) => seen.add(m._id));
    if (fresh.length) groups.push({ key: f._id, type: f.type, subject: f.subject, options: fresh.map(factView) });
  }
  return groups;
}

export const getProfile = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await getOwnSite(ctx, siteId);
    const profile = await currentProfile(ctx, siteId);
    const confirmed = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "confirmed"))
      .first();
    const facts = (await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).take(5_000)).filter(
      (f) => f.status !== "rejected",
    );
    return {
      siteStatus: site.status,
      canEdit: ctx.role === "owner",
      profile: profile
        ? {
            id: profile._id,
            version: profile.version,
            status: profile.status,
            data: profile.data as BusinessProfile,
            editedByOwner: profile.generatedBy === "owner_edit",
            createdAt: profile.createdAt,
          }
        : null,
      confirmedVersion: confirmed?.version ?? null,
      conflicts: conflictGroups(facts),
      facts: facts.slice(0, MAX_FACTS_SHOWN).map(factView),
      factCount: facts.length,
    };
  },
});

// ── Owner edits → verified facts ─────────────────────────────────────────────────────────

/** JSON with object keys sorted: stored documents don't keep key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * The facts an owner's edit states: changed or new prices, a changed founding year, new
 * offerings and new locations. Stored as verified owner facts so they outrank scraped ones.
 */
export function ownerFacts(before: BusinessProfile | null, after: BusinessProfile): NewFact[] {
  const facts: NewFact[] = [];
  const fact = (type: FactType, subject: string, value: string) => facts.push({ type, subject, value, quote: OWNER_QUOTE, confidence: 1 });
  const key = (s: string) => normalise(s);
  const oldOfferings = new Map((before?.offerings ?? []).map((o) => [key(o.name), o]));
  for (const o of after.offerings) {
    const old = oldOfferings.get(key(o.name));
    if (!old) fact("offering", o.name, o.description || o.name);
    if (o.priceInfo && normalise(o.priceInfo) !== normalise(old?.priceInfo ?? "")) fact("price", o.name, o.priceInfo);
  }
  if (after.identity.foundedYear && after.identity.foundedYear !== before?.identity.foundedYear) {
    fact("year", after.identity.name, `Founded in ${after.identity.foundedYear}`);
  }
  const place = (l: BusinessProfile["locations"][number]) => [l.city, l.region, l.country].filter(Boolean).join(", ");
  const oldPlaces = new Set((before?.locations ?? []).map((l) => key(place(l))));
  for (const l of after.locations) if (!oldPlaces.has(key(place(l)))) fact("location_detail", after.identity.name, place(l));
  return facts;
}

export const saveProfileEdits = orgMutation({
  args: { siteId: v.id("sites"), baseVersion: v.number(), data: v.any() },
  handler: async (ctx, { siteId, baseVersion, data }): Promise<{ version: number }> => {
    requireRole(ctx, "owner");
    await getOwnSite(ctx, siteId);
    const current = await currentProfile(ctx, siteId);
    if (!current) throw appError("NOT_FOUND", "There is no profile to edit yet");
    if (current.version !== baseVersion) {
      throw appError("INVALID_ARGUMENT", "The profile changed since you opened it. Reload the page to see the latest version.");
    }
    let profile: BusinessProfile;
    try {
      profile = parseBusinessProfile(data);
    } catch (e) {
      throw appError("INVALID_ARGUMENT", e instanceof Error ? e.message : "Invalid profile");
    }
    const before = current.data as BusinessProfile;
    if (canonical(before) === canonical(profile)) return { version: current.version };

    const latest = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_version", (q) => q.eq("siteId", siteId))
      .order("desc")
      .first();
    // Only one unconfirmed draft at a time; the confirmed version stays until the next confirm.
    if (current.status === "draft") await ctx.db.patch(current._id, { status: "superseded" });
    const version = (latest?.version ?? 0) + 1;
    const id = await ctx.db.insert("businessProfiles", {
      orgId: ctx.org._id,
      siteId,
      version,
      data: profile,
      status: "draft",
      generatedBy: "owner_edit",
      createdAt: Date.now(),
    });

    const facts = ownerFacts(before, profile);
    if (facts.length) {
      await mergeFacts(ctx, {
        orgId: ctx.org._id,
        siteId,
        trust: "owner",
        status: "verified",
        facts,
        maxRefs: await getSetting(ctx, "brain.factMaxRefs", { siteId, orgId: ctx.org._id }),
      });
    }
    await audit(ctx, "profile.edited", "businessProfiles", id, { version: current.version }, { version, ownerFacts: facts.length });
    return { version };
  },
});

export const confirmProfile = orgMutation({
  args: { siteId: v.id("sites"), version: v.number() },
  handler: async (ctx, { siteId, version }): Promise<void> => {
    requireRole(ctx, "owner");
    const site = await getOwnSite(ctx, siteId);
    const current = await currentProfile(ctx, siteId);
    if (!current || current.version !== version) {
      throw appError("INVALID_ARGUMENT", "The profile changed since you opened it. Reload the page and confirm again.");
    }
    if (current.status === "confirmed") return;
    const now = Date.now();
    const previous = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "confirmed"))
      .collect();
    for (const p of previous) await ctx.db.patch(p._id, { status: "superseded" });
    await ctx.db.patch(current._id, { status: "confirmed", confirmedBy: ctx.user._id, confirmedAt: now });
    await ctx.db.patch(siteId, { profileVersion: version, updatedAt: now });
    if (site.status === "brain_review") {
      await applySiteTransition(ctx, siteId, "active", "brain_review");
      // First confirm: the site is live, so its first keyword research starts (M07).
      const live = await ctx.db.get(siteId);
      if (live) await startSearchIntelligence(ctx, live, { trigger: "onboarding", startedBy: ctx.user._id });
    }
    await audit(ctx, "profile.confirmed", "businessProfiles", current._id, { version: previous[0]?.version ?? null }, { version });
  },
});

// ── Conflicts ────────────────────────────────────────────────────────────────────────────

export const resolveConflict = orgMutation({
  args: {
    /** Any fact of the conflict group. */
    factId: v.id("facts"),
    /** The value that is right… */
    keepFactId: v.optional(v.id("facts")),
    /** …or the correct value, when none of them is. */
    value: v.optional(v.string()),
  },
  handler: async (ctx, { factId, keepFactId, value }): Promise<void> => {
    requireRole(ctx, "owner");
    if (!keepFactId === !value?.trim()) throw appError("INVALID_ARGUMENT", "Pick one value or enter the correct one");
    const fact = await ctx.db.get(factId);
    assertSameOrg(ctx, fact);
    const group = [fact];
    for (const id of fact.conflictWith ?? []) {
      const other = await ctx.db.get(id);
      if (other && other.siteId === fact.siteId) group.push(other);
    }
    if (keepFactId && !group.some((f) => f._id === keepFactId)) throw appError("INVALID_ARGUMENT", "That value isn't part of this conflict");

    const now = Date.now();
    for (const f of group) {
      const keep = f._id === keepFactId;
      await ctx.db.patch(f._id, {
        status: keep ? "verified" : "rejected",
        trust: keep ? "owner" : f.trust,
        conflictWith: undefined,
        updatedAt: now,
      });
    }
    if (value?.trim()) {
      await mergeFacts(ctx, {
        orgId: ctx.org._id,
        siteId: fact.siteId,
        trust: "owner",
        status: "verified",
        facts: [{ type: fact.type, subject: fact.subject, value: value.trim(), quote: OWNER_QUOTE, confidence: 1 }],
        maxRefs: await getSetting(ctx, "brain.factMaxRefs", { siteId: fact.siteId, orgId: ctx.org._id }),
      });
    }
    await audit(
      ctx,
      "fact.conflict_resolved",
      "facts",
      factId,
      group.map((f) => ({ id: f._id, value: f.value })),
      keepFactId ? { kept: keepFactId } : { value: value!.trim() },
    );
  },
});
