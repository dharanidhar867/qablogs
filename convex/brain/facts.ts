import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { factTypeValidator, trustValidator } from "./schema";
import { TRUST_RANK, type FactType, type Trust } from "./types";

/**
 * M06.5 facts ledger: normalisation, merge and conflict detection.
 *
 * - The same fact found again (same type, subject and value after normalising) gains a source
 *   instead of becoming a second row.
 * - A different value for the same subject is a conflict only for types that hold one value per
 *   subject (a price, a year…). A business can have many awards, testimonials or policies.
 * - Conflicting facts are both marked `conflict` and linked; retrieval prefers the more trusted
 *   one until the owner resolves it. An owner-verified fact stays verified.
 */

/** Types where one subject has one true value; another value for it is a conflict. */
export const SINGLE_VALUED: ReadonlySet<FactType> = new Set<FactType>(["price", "duration", "year", "count", "statistic"]);

const CURRENCY_WORDS: Array<[RegExp, string]> = [
  [/\b(?:rs\.?|inr|rupees?)\s*/gi, "₹"],
  [/\b(?:usd|us\$)\s*/gi, "$"],
];

/** Lower-case, unify currency words and dashes, drop thousands separators and most punctuation. */
export function normalise(text: string): string {
  let t = text.normalize("NFKC").toLowerCase();
  for (const [re, sym] of CURRENCY_WORDS) t = t.replace(re, sym);
  t = t
    .replace(/[‐-―−]/g, "-") // dashes → "-"
    .replace(/(\d),(?=\d{2,3}\b)/g, "$1") // 25,000 / 1,00,000 → 25000 / 100000
    .replace(/(\d)\s*-\s*(\d|₹|\$)/g, "$1-$2")
    .replace(/[^\p{L}\p{N}₹$€£%.\-\s]/gu, " ")
    .replace(/\.(?!\d)/g, " ") // keep decimal points only
    .replace(/\s+/g, " ")
    .trim();
  return t;
}

export function factKey(type: FactType, subject: string, value: string): string {
  return `${type}|${normalise(subject)}|${normalise(value)}`;
}

/** Whether `quote` appears in `text`, ignoring case, spacing and Markdown emphasis. */
export function quoteFound(quote: string, text: string): boolean {
  const clean = (s: string) =>
    s
      .normalize("NFKC")
      .replace(/[*_`]/g, "")
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const q = clean(quote);
  return q.length >= 3 && clean(text).includes(q);
}

const maxTrust = (a: Trust, b: Trust): Trust => (TRUST_RANK[a] >= TRUST_RANK[b] ? a : b);

/** Appends ids not already present, keeping at most `max` (existing ones first). */
function addCapped<T extends string>(list: T[], add: T[], max: number): T[] {
  const out = [...list];
  for (const x of add) if (!out.includes(x) && out.length < max) out.push(x);
  return out;
}

export type NewFact = {
  type: FactType;
  subject: string;
  value: string;
  quote: string;
  chunkId?: Id<"chunks">;
  confidence: number;
};

/**
 * Removes a source from every fact that cites it (before re-processing or deleting it). A fact left
 * with no sources is deleted unless the owner verified it.
 */
export async function detachSource(ctx: MutationCtx, siteId: Id<"sites">, sourceId: Id<"sources">): Promise<number> {
  let changed = 0;
  const facts = await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).take(10_000);
  for (const f of facts) {
    if (!f.sourceIds.includes(sourceId)) continue;
    const sourceIds = f.sourceIds.filter((id) => id !== sourceId);
    const chunkIds: Id<"chunks">[] = [];
    for (const c of f.chunkIds) {
      const chunk = await ctx.db.get(c);
      if (chunk && chunk.sourceId !== sourceId) chunkIds.push(c);
    }
    if (sourceIds.length === 0 && f.status !== "verified") {
      await unlinkConflicts(ctx, f);
      await ctx.db.delete(f._id);
    } else {
      await ctx.db.patch(f._id, { sourceIds, chunkIds, updatedAt: Date.now() });
    }
    changed++;
  }
  return changed;
}

/** Drops `f` from the conflict lists of the facts it conflicts with; a fact left alone is no longer in conflict. */
async function unlinkConflicts(ctx: MutationCtx, f: Doc<"facts">): Promise<void> {
  for (const otherId of f.conflictWith ?? []) {
    const other = await ctx.db.get(otherId);
    if (!other) continue;
    const rest = (other.conflictWith ?? []).filter((id) => id !== f._id);
    await ctx.db.patch(other._id, {
      conflictWith: rest.length ? rest : undefined,
      status: rest.length === 0 && other.status === "conflict" ? "extracted" : other.status,
      updatedAt: Date.now(),
    });
  }
}

/** Upserts facts from one source; returns how many were inserted, merged and put in conflict. */
export async function mergeFacts(
  ctx: MutationCtx,
  args: {
    orgId: Id<"organizations">;
    siteId: Id<"sites">;
    sourceId?: Id<"sources">;
    trust: Trust;
    facts: NewFact[];
    maxRefs: number;
    /** Owner edits arrive verified. */
    status?: "extracted" | "verified";
  },
): Promise<{ inserted: number; merged: number; conflicts: number }> {
  const { orgId, siteId, sourceId, trust, maxRefs } = args;
  const now = Date.now();
  let inserted = 0;
  let merged = 0;
  let conflicts = 0;

  for (const nf of args.facts) {
    const key = factKey(nf.type, nf.subject, nf.value);
    const same = await ctx.db
      .query("facts")
      .withIndex("by_site_key", (q) => q.eq("siteId", siteId).eq("normalisedKey", key))
      .first();
    // The owner rejected this exact fact: finding it again doesn't bring it back.
    if (same?.status === "rejected" && args.status !== "verified") continue;
    // (An owner re-entering a rejected value verifies that row rather than adding a second one.)
    if (same) {
      const higher = TRUST_RANK[trust] > TRUST_RANK[same.trust];
      await ctx.db.patch(same._id, {
        sourceIds: sourceId ? addCapped(same.sourceIds, [sourceId], maxRefs) : same.sourceIds,
        chunkIds: nf.chunkId ? addCapped(same.chunkIds, [nf.chunkId], maxRefs) : same.chunkIds,
        trust: maxTrust(same.trust, trust),
        confidence: Math.max(same.confidence, nf.confidence),
        quote: higher ? nf.quote : same.quote,
        status: args.status === "verified" ? "verified" : same.status,
        updatedAt: now,
      });
      merged++;
      continue;
    }

    const id = await ctx.db.insert("facts", {
      orgId,
      siteId,
      type: nf.type,
      subject: nf.subject.trim(),
      value: nf.value.trim(),
      normalisedKey: key,
      quote: nf.quote.trim(),
      sourceIds: sourceId ? [sourceId] : [],
      chunkIds: nf.chunkId ? [nf.chunkId] : [],
      trust,
      confidence: nf.confidence,
      status: args.status ?? "extracted",
      createdAt: now,
      updatedAt: now,
    });
    inserted++;

    if (!SINGLE_VALUED.has(nf.type)) continue;
    const subjectPrefix = `${nf.type}|${normalise(nf.subject)}|`;
    const rivals = await ctx.db
      .query("facts")
      .withIndex("by_site_key", (q) => q.eq("siteId", siteId).gte("normalisedKey", subjectPrefix).lt("normalisedKey", subjectPrefix + "￿"))
      .take(50);
    const others = rivals.filter((r) => r._id !== id && r.status !== "rejected");
    if (others.length === 0) continue;

    const mine = await ctx.db.get(id);
    if (!mine) continue;
    const otherIds = others.map((o) => o._id);
    // An owner-verified value stands; the new one is the odd one out.
    await ctx.db.patch(id, { status: mine.status === "verified" ? "verified" : "conflict", conflictWith: otherIds });
    for (const o of others) {
      await ctx.db.patch(o._id, {
        status: o.status === "verified" ? "verified" : "conflict",
        conflictWith: addCapped(o.conflictWith ?? [], [id], 50),
        updatedAt: now,
      });
    }
    conflicts++;
  }
  return { inserted, merged, conflicts };
}

/** `brain.facts.merge` (spec name): merge facts for a site, e.g. owner edits from the profile form. */
export const merge = internalMutation({
  args: {
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    sourceId: v.optional(v.id("sources")),
    trust: trustValidator,
    status: v.optional(v.union(v.literal("extracted"), v.literal("verified"))),
    facts: v.array(
      v.object({
        type: factTypeValidator,
        subject: v.string(),
        value: v.string(),
        quote: v.string(),
        chunkId: v.optional(v.id("chunks")),
        confidence: v.number(),
      }),
    ),
    maxRefs: v.optional(v.number()),
  },
  handler: async (ctx, args) => mergeFacts(ctx, { ...args, maxRefs: args.maxRefs ?? 20 }),
});
