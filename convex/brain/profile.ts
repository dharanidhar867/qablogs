import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { profileSynthesisPrompt } from "../ai/prompts/profileSynthesis";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { estimateTokens } from "./chunking";
import { quoteFound } from "./facts";
import { businessProfileSchema, parseBusinessProfile, TRUST_RANK, type BusinessProfile } from "./types";

/**
 * M06.6 profile synthesis: summaries + facts + brand kit + the strongest original copy → Opus 5.5
 * (task profile_synthesis) → checked against real data → a new `draft` businessProfiles version.
 */

/** Page types whose copy best shows what the business is and how it writes, best first. */
const COPY_RANK: Record<string, number> = {
  home: 0, about: 1, service: 2, product: 3, pricing: 4, location: 5, team: 6, contact: 7, case_study: 8,
  testimonial: 9, faq: 10, owner_note: 11, document: 12, category: 13, blog_post: 14,
};
/** Pages never offered as link targets. */
const NOT_LINKABLE = new Set(["legal", "utility", "tag_archive", "pagination", "blog_index", "other", "unknown"]);
/** Most tokens of copy taken from one source, so one long page can't crowd out the rest. */
const COPY_PER_SOURCE_TOKENS = 4_000;
const MAX_SUMMARIES = 400;
const MAX_FACTS = 500;
const MAX_PAGES = 300;

// ── Checking the model's output against real data ────────────────────────────────────────

export function normaliseUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.host.toLowerCase().replace(/^www\./, "")}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

const uniqueCI = (xs: string[]) => {
  const seen = new Set<string>();
  return xs.map((x) => x.trim()).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
};

export type KnownData = {
  sourceIds: Set<string>;
  factIds: Set<string>;
  /** normaliseUrl(url) → the URL as stored. */
  urls: Map<string, string>;
  copy: string;
  brandKit: { bannedWords: string[]; bannedClaims: string[]; requiredDisclaimers: string[] } | null;
};

/**
 * Keeps only ids, URLs and quoted paragraphs that exist, merges the brand kit's rules in, and
 * clamps ranges. Returns the profile and what was dropped (for the run log).
 */
export function finaliseProfile(raw: BusinessProfile, known: KnownData): { profile: BusinessProfile; dropped: string[] } {
  const dropped: string[] = [];
  const url = (u: string | null, where: string): string | null => {
    if (!u) return null;
    const hit = known.urls.get(normaliseUrl(u));
    if (!hit) dropped.push(`${where}: unknown URL ${u}`);
    return hit ?? null;
  };
  const stripId = (id: string, prefix: string) => id.trim().replace(new RegExp(`^${prefix}:`), "");

  const offerings = raw.offerings.map((o) => ({
    ...o,
    url: url(o.url, `offering "${o.name}"`),
    sourceIds: [...new Set(o.sourceIds.map((s) => stripId(s, "s")))].filter((s) => known.sourceIds.has(s)),
  }));

  const proofPoints = raw.positioning.proofPoints.map((p) => {
    const id = p.factId ? stripId(p.factId, "f") : null;
    if (id && !known.factIds.has(id)) dropped.push(`proof point "${p.claim}": unknown fact ${p.factId}`);
    return { ...p, factId: id && known.factIds.has(id) ? id : null };
  });

  const sampleParagraphs = raw.voice.sampleParagraphs.filter((p) => {
    const ok = quoteFound(p, known.copy);
    if (!ok) dropped.push(`sample paragraph not found in the copy: "${p.slice(0, 60)}…"`);
    return ok;
  });

  const seenTargets = new Set<string>();
  const linkTargets = raw.linkTargets
    .map((t) => ({ ...t, url: url(t.url, `link target "${t.title}"`) }))
    .filter((t): t is typeof t & { url: string } => t.url !== null && !seenTargets.has(t.url) && Boolean(seenTargets.add(t.url)))
    .map((t) => ({ ...t, priority: Math.max(1, Math.round(t.priority)) }))
    .sort((a, b) => a.priority - b.priority);

  const kit = known.brandKit;
  const cta = (c: { text: string; url: string | null }, where: string) => ({ text: c.text, url: url(c.url, where) });

  const profile: BusinessProfile = {
    ...raw,
    offerings,
    positioning: { ...raw.positioning, proofPoints },
    voice: { ...raw.voice, formality: Math.min(5, Math.max(1, Math.round(raw.voice.formality))), sampleParagraphs },
    rules: {
      ...raw.rules,
      bannedWords: uniqueCI([...(kit?.bannedWords ?? []), ...raw.rules.bannedWords]),
      bannedClaims: uniqueCI([...(kit?.bannedClaims ?? []), ...raw.rules.bannedClaims]),
      requiredDisclaimers: uniqueCI([...(kit?.requiredDisclaimers ?? []), ...raw.rules.requiredDisclaimers]),
      ymylCategories: [...new Set(raw.rules.ymylCategories)],
    },
    conversion: {
      ...raw.conversion,
      primaryCTA: raw.conversion.primaryCTA ? cta(raw.conversion.primaryCTA, "primary CTA") : null,
      secondaryCTAs: raw.conversion.secondaryCTAs.map((c) => cta(c, `CTA "${c.text}"`)),
    },
    linkTargets,
  };
  return { profile: parseBusinessProfile(profile), dropped };
}

// ── Input ────────────────────────────────────────────────────────────────────────────────

export const synthesisInput = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId, orgId: site.orgId };

    const sources = await ctx.db
      .query("sources")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "processed"))
      .take(2_000);
    const byId = new Map(sources.map((s) => [s._id as string, s]));

    const summaries = (await ctx.db.query("sourceSummaries").withIndex("by_site", (q) => q.eq("siteId", siteId)).take(5_000))
      .filter((x) => byId.has(x.sourceId) && x.summary.trim())
      .map((x) => ({ x, s: byId.get(x.sourceId)! }))
      .sort((a, b) => (COPY_RANK[a.s.pageType] ?? 50) - (COPY_RANK[b.s.pageType] ?? 50))
      .slice(0, MAX_SUMMARIES)
      .map(({ x, s }) => ({
        id: `s:${s._id}`,
        source: s.url ?? s.fileName ?? undefined,
        text: `${s.pageType}${s.title ? ` | ${s.title}` : ""}\n${x.summary}${x.entities.length ? `\nEntities: ${x.entities.join(", ")}` : ""}`,
      }));

    const facts = (await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).take(5_000))
      .filter((f) => f.status !== "rejected")
      .sort((a, b) => TRUST_RANK[b.trust] - TRUST_RANK[a.trust] || b.confidence - a.confidence)
      .slice(0, MAX_FACTS);

    const pages = sources
      .filter((s) => s.kind === "page" && s.url && !NOT_LINKABLE.has(s.pageType))
      .sort((a, b) => (COPY_RANK[a.pageType] ?? 50) - (COPY_RANK[b.pageType] ?? 50))
      .slice(0, MAX_PAGES);

    const copySources = sources
      .filter((s) => s.markdownStorageId && COPY_RANK[s.pageType] !== undefined && s.pageType !== "blog_post")
      .sort((a, b) => COPY_RANK[a.pageType] - COPY_RANK[b.pageType] || b.priority - a.priority)
      .slice(0, 60)
      .map((s) => ({ id: s._id, storageId: s.markdownStorageId!, label: s.url ?? s.fileName ?? s.title ?? s.pageType }));

    const kit = await ctx.db.query("brandKits").withIndex("by_site", (q) => q.eq("siteId", siteId)).first();
    const previous = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "confirmed"))
      .first();

    return {
      orgId: site.orgId,
      site: { domain: site.domain, language: site.locale.language, country: site.locale.countryCode },
      brandKit: kit ? { bannedWords: kit.bannedWords, bannedClaims: kit.bannedClaims, requiredDisclaimers: kit.requiredDisclaimers } : null,
      previous: (previous?.data as object | undefined) ?? null,
      summaries,
      facts: facts.map((f) => `f:${f._id} | ${f.type} | ${f.subject} | ${f.value} | ${f.trust} | ${f.status}`).join("\n"),
      factIds: facts.map((f) => f._id as string),
      sourceIds: sources.map((s) => s._id as string),
      pages: pages.map((s) => ({ url: s.url!, line: `${s.url} | ${s.pageType} | ${s.title ?? ""}` })),
      copySources,
      rawCopyTokens: await getSetting(ctx, "brain.profileRawCopyTokens", scope),
    };
  },
});

// ── Output ───────────────────────────────────────────────────────────────────────────────

/** Stores a new draft version; an older unconfirmed draft is superseded. */
export const saveDraft = internalMutation({
  args: { siteId: v.id("sites"), data: v.any(), generatedBy: v.string() },
  handler: async (ctx, { siteId, data, generatedBy }): Promise<{ profileId: Id<"businessProfiles">; version: number }> => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const profile = parseBusinessProfile(data);
    const latest = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_version", (q) => q.eq("siteId", siteId))
      .order("desc")
      .first();
    const drafts = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "draft"))
      .collect();
    for (const d of drafts) await ctx.db.patch(d._id, { status: "superseded" });
    const version = (latest?.version ?? 0) + 1;
    const now = Date.now();
    const profileId = await ctx.db.insert("businessProfiles", {
      orgId: site.orgId,
      siteId,
      version,
      data: profile,
      status: "draft",
      generatedBy,
      createdAt: now,
    });
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    if (state) await ctx.db.patch(state._id, { lastSynthesisAt: now, updatedAt: now });
    return { profileId, version };
  },
});

export const synthesize = internalAction({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }): Promise<{ version: number; runId: string; costUsd: number; dropped: string[] }> => {
    const input = await ctx.runQuery(internal.brain.profile.synthesisInput, { siteId });
    if (input.summaries.length === 0) throw appError("VALIDATION_FAILED", "No processed pages or documents to build the profile from");

    // The strongest copy, verbatim, within the token budget.
    const copy: Array<{ id: string; text: string; source?: string }> = [];
    let budget = input.rawCopyTokens;
    for (const s of input.copySources) {
      if (budget < 200) break;
      const blob = await ctx.storage.get(s.storageId);
      if (!blob) continue;
      let text = await blob.text();
      const cap = Math.min(COPY_PER_SOURCE_TOKENS, budget);
      if (estimateTokens(text) > cap) text = text.slice(0, Math.floor((text.length * cap) / estimateTokens(text)));
      budget -= estimateTokens(text);
      copy.push({ id: `copy:${s.id}`, source: s.label, text });
    }

    const r = await runAi(ctx, {
      prompt: profileSynthesisPrompt,
      vars: {
        site: input.site,
        brandKit: input.brandKit,
        previous: input.previous,
        summaries: input.summaries,
        facts: input.facts,
        copy,
        pages: input.pages.map((p) => p.line).join("\n"),
      },
      schema: businessProfileSchema,
      context: { orgId: input.orgId, siteId },
    });

    const { profile, dropped } = finaliseProfile(r.output, {
      sourceIds: new Set(input.sourceIds),
      factIds: new Set(input.factIds),
      urls: new Map(input.pages.map((p) => [normaliseUrl(p.url), p.url])),
      copy: copy.map((c) => c.text).join("\n\n"),
      brandKit: input.brandKit,
    });
    const saved = await ctx.runMutation(internal.brain.profile.saveDraft, { siteId, data: profile, generatedBy: r.runId });
    return { version: saved.version, runId: r.runId, costUsd: r.costUsd, dropped };
  },
});
