import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalQuery, type ActionCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { embedLogged, rerankLogged } from "./clients/logged";
import { siteEmbeddingModel } from "./internal";
import { vectorKey, vectorTypeKey } from "./keys";
import { trustValidator } from "./schema";
import { TRUST_LEVELS, type Trust } from "./types";

/**
 * M06.9 hybrid retrieval (architecture §5.4) and inventory similarity.
 *
 *   query → embed (input_type "query")
 *         → vector search on chunks (one site + model key, or OR-ed site + model + page-type keys)
 *         + full-text search on contextualised chunk text (site + model, ANDed)
 *         → reciprocal rank fusion (k = 60) → top `brain.retrieveCandidates`
 *         → rerank → score ≥ `brain.rerankThreshold` → top k chunks
 *         + facts (verified/extracted) linked to those chunks or whose subject matches the query
 *
 * Every vector search filters on exactly one combined key (see ./keys.ts), so it can never return
 * another site's rows. A rerank outage degrades to the fused order rather than failing the caller.
 * Embedding and rerank calls are logged to aiRuns with their cost.
 */

const RRF_K = 60;
/** Convex caps vector search results at 256. */
const MAX_VECTOR_RESULTS = 256;
/** Convex full-text search uses at most 16 terms. */
const MAX_SEARCH_TERMS = 16;
/** Facts read per status when matching facts to a query. */
const MAX_FACTS_SCANNED = 2_000;
/** A fact matches the query by subject when at least this share of its subject's words is in the query. */
const SUBJECT_MATCH_SHARE = 0.5;

export type EvidenceDetail = {
  kind: "chunk" | "fact";
  sourceTitle?: string;
  headingPath?: string;
  pageType?: string;
  vectorRank?: number;
  textRank?: number;
  rrf?: number;
  factType?: string;
  factStatus?: string;
  /** Why a fact was included: linked to a retrieved chunk, or its subject matched the query. */
  matchedBy?: "chunk" | "subject";
};

export type EvidenceItem = {
  /** "chunk:<id>" | "fact:<id>": the ids drafts cite. */
  id: string;
  text: string;
  sourceUrl?: string;
  trust: Trust;
  /** Rerank relevance (0–1); a fact gets its best linked chunk's score. Absent when rerank was unavailable. */
  score?: number;
  /** Only with `debug: true` (admin playground). */
  detail?: EvidenceDetail;
};

export type RetrieveArgs = {
  siteId: Id<"sites">;
  query: string;
  k?: number;
  pageTypes?: string[];
  includeFacts?: boolean;
  debug?: boolean;
};

export type RetrieveResult = {
  items: EvidenceItem[];
  stats: { model: string; vector: number; text: number; fused: number; reranked: boolean; kept: number; facts: number; costUsd: number; latencyMs: number };
};

// ---------------------------------------------------------------- pure helpers

/** Reciprocal rank fusion of ranked id lists: score = Σ 1 / (k + rank), rank from 1. */
export function rrf(lists: string[][], k = RRF_K): Array<{ id: string; score: number; ranks: Array<number | undefined> }> {
  const byId = new Map<string, { id: string; score: number; ranks: Array<number | undefined> }>();
  lists.forEach((list, li) => {
    list.forEach((id, i) => {
      let e = byId.get(id);
      if (!e) {
        e = { id, score: 0, ranks: lists.map(() => undefined) };
        byId.set(id, e);
      }
      if (e.ranks[li] !== undefined) return; // a list repeating an id counts once
      e.ranks[li] = i + 1;
      e.score += 1 / (k + i + 1);
    });
  });
  return [...byId.values()].sort((a, b) => b.score - a.score);
}

const STOPWORDS = new Set(
  "the and for with from what how why when where who which our your their this that are was were has have had not but can will you its into per about more most than then them they his her all any how much does did get best near".split(" "),
);

/** A crude English singular, applied the same way to queries and subjects so the two meet. */
function singular(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`; // therapies → therapy
  if (w.length > 4 && /(ss|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2); // glasses → glass, braces stays below
  if (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) return w.slice(0, -1); // implants → implant, braces → brace
  return w;
}

/** Lower-cased content words, singularised ("implants" → "implant"). */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !STOPWORDS.has(w)).map(singular);
}

/** Share of a fact subject's content words that appear in the query (0 when the subject has none). */
export function subjectMatch(subject: string, queryWords: Set<string>): number {
  const words = [...new Set(contentWords(subject))];
  if (!words.length) return 0;
  return words.filter((w) => queryWords.has(w)).length / words.length;
}

const TRUST_RANK = new Map(TRUST_LEVELS.map((t, i) => [t, i]));

// ---------------------------------------------------------------- queries

export const config = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId, orgId: site.orgId };
    return {
      orgId: site.orgId,
      embeddingModel: await siteEmbeddingModel(ctx, siteId, site.orgId),
      rerankModel: await getSetting(ctx, "brain.rerankModel", scope),
      k: await getSetting(ctx, "brain.retrieveK", scope),
      candidates: await getSetting(ctx, "brain.retrieveCandidates", scope),
      threshold: await getSetting(ctx, "brain.rerankThreshold", scope),
    };
  },
});

/** Full-text search over the site's chunks for one embedding model (filters AND here). */
export const fullText = internalQuery({
  args: { siteId: v.id("sites"), model: v.string(), query: v.string(), limit: v.number(), pageTypes: v.optional(v.array(v.string())) },
  handler: async (ctx, { siteId, model, query, limit, pageTypes }): Promise<Id<"chunks">[]> => {
    const terms = query.match(/[\p{L}\p{N}]+/gu)?.slice(0, MAX_SEARCH_TERMS).join(" ") ?? "";
    if (!terms) return [];
    const one = pageTypes?.length === 1 ? pageTypes[0] : undefined;
    const rows = await ctx.db
      .query("chunks")
      .withSearchIndex("by_text", (q) => {
        const base = q.search("searchText", terms).eq("siteId", siteId).eq("embeddingModel", model);
        return one ? base.eq("pageType", one) : base;
      })
      // Several page types can't be OR-ed in a search filter: over-fetch and filter.
      .take(pageTypes && pageTypes.length > 1 ? limit * 3 : limit);
    const allowed = pageTypes?.length ? new Set(pageTypes) : null;
    return rows.filter((r) => !allowed || allowed.has(r.pageType)).slice(0, limit).map((r) => r._id);
  },
});

/** The chunks behind a list of ids, with their source, skipping any not of this site. */
export const loadChunks = internalQuery({
  args: { siteId: v.id("sites"), ids: v.array(v.id("chunks")) },
  handler: async (ctx, { siteId, ids }) => {
    const sources = new Map<Id<"sources">, Doc<"sources"> | null>();
    const out = [];
    for (const id of ids) {
      const c = await ctx.db.get(id);
      if (!c || c.siteId !== siteId) continue;
      if (!sources.has(c.sourceId)) sources.set(c.sourceId, await ctx.db.get(c.sourceId));
      const s = sources.get(c.sourceId);
      out.push({
        id: c._id,
        text: c.text,
        searchText: c.searchText,
        headingPath: c.headingPath,
        pageType: c.pageType,
        trust: c.trust,
        sourceUrl: s?.url ?? undefined,
        sourceTitle: s?.title ?? s?.fileName ?? s?.discoveredTitle ?? undefined,
      });
    }
    return out;
  },
});

/** Verified and extracted facts linked to the given chunks or whose subject matches the query. */
export const matchFacts = internalQuery({
  args: { siteId: v.id("sites"), chunkIds: v.array(v.id("chunks")), query: v.string(), limit: v.number() },
  handler: async (ctx, { siteId, chunkIds, query, limit }) => {
    const wanted = new Set<string>(chunkIds);
    const queryWords = new Set(contentWords(query));
    const matches: Array<{ fact: Doc<"facts">; chunkId?: Id<"chunks">; subject: number }> = [];
    for (const status of ["verified", "extracted"] as const) {
      const facts = await ctx.db
        .query("facts")
        .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", status))
        .take(MAX_FACTS_SCANNED);
      for (const f of facts) {
        const chunkId = f.chunkIds.find((c) => wanted.has(c));
        const subject = subjectMatch(f.subject, queryWords);
        if (chunkId || subject >= SUBJECT_MATCH_SHARE) matches.push({ fact: f, chunkId, subject });
      }
    }
    // Owner-verified first, then most trusted, then linked to a retrieved chunk, then subject overlap.
    matches.sort(
      (a, b) =>
        Number(b.fact.status === "verified") - Number(a.fact.status === "verified") ||
        (TRUST_RANK.get(a.fact.trust) ?? 9) - (TRUST_RANK.get(b.fact.trust) ?? 9) ||
        Number(Boolean(b.chunkId)) - Number(Boolean(a.chunkId)) ||
        b.subject - a.subject ||
        b.fact.confidence - a.fact.confidence,
    );
    const out = [];
    for (const m of matches.slice(0, limit)) {
      const source = m.fact.sourceIds.length ? await ctx.db.get(m.fact.sourceIds[0]) : null;
      out.push({
        id: m.fact._id,
        type: m.fact.type,
        subject: m.fact.subject,
        value: m.fact.value,
        status: m.fact.status,
        trust: m.fact.trust,
        chunkId: m.chunkId,
        sourceUrl: source?.url ?? undefined,
      });
    }
    return out;
  },
});

export const loadInventory = internalQuery({
  args: { siteId: v.id("sites"), ids: v.array(v.id("contentInventory")) },
  handler: async (ctx, { siteId, ids }) => {
    const out = [];
    for (const id of ids) {
      const r = await ctx.db.get(id);
      if (!r || r.siteId !== siteId) continue;
      out.push({ id: r._id, url: r.url, title: r.title, summary: r.summary, primaryTopic: r.primaryTopic, ours: r.ours, publishedAt: r.publishedAt });
    }
    return out;
  },
});

// ---------------------------------------------------------------- retrieval

/** Hybrid retrieval for one site. Call from an action (vector search is action-only). */
export async function hybridRetrieve(ctx: ActionCtx, args: RetrieveArgs): Promise<RetrieveResult> {
  const started = Date.now();
  const query = args.query.replace(/\s+/g, " ").trim();
  if (!query) throw appError("INVALID_ARGUMENT", "The query is empty");
  const cfg = await ctx.runQuery(internal.brain.retrieve.config, { siteId: args.siteId });
  const scope = { orgId: cfg.orgId, siteId: args.siteId };
  const k = Math.max(1, Math.floor(args.k ?? cfg.k));
  const n = Math.min(MAX_VECTOR_RESULTS, Math.max(k, cfg.candidates));
  const pageTypes = args.pageTypes?.map((t) => t.trim()).filter(Boolean);
  const model = cfg.embeddingModel;
  let costUsd = 0;

  const embedded = await embedLogged(ctx, scope, [query], model, "query");
  costUsd += embedded.costUsd;
  const [vec, fts] = await Promise.all([
    ctx.vectorSearch("chunks", "by_embedding", {
      vector: embedded.vectors[0],
      limit: n,
      filter: pageTypes?.length
        ? (q) => q.or(...pageTypes.map((t) => q.eq("vectorTypeKey", vectorTypeKey(args.siteId, model, t))))
        : (q) => q.eq("vectorKey", vectorKey(args.siteId, model)),
    }),
    ctx.runQuery(internal.brain.retrieve.fullText, { siteId: args.siteId, model, query, limit: n, pageTypes }),
  ]);

  const fused = rrf([vec.map((r) => r._id as string), fts as string[]]).slice(0, n);
  const chunks = await ctx.runQuery(internal.brain.retrieve.loadChunks, { siteId: args.siteId, ids: fused.map((f) => f.id as Id<"chunks">) });
  const fusedById = new Map(fused.map((f) => [f.id, f]));

  // Rerank; on a vendor failure keep the fused order (already logged as an error run).
  let ranked: Array<{ chunk: (typeof chunks)[number]; score?: number }>;
  let reranked = false;
  try {
    const r = await rerankLogged(ctx, scope, query, chunks.map((c) => c.searchText), { model: cfg.rerankModel, topN: chunks.length });
    costUsd += r.costUsd;
    reranked = true;
    ranked = r.results.filter((x) => x.score >= cfg.threshold).map((x) => ({ chunk: chunks[x.index], score: x.score }));
  } catch (e) {
    if (!chunks.length) throw e;
    ranked = chunks.map((chunk) => ({ chunk }));
  }
  const top = ranked.slice(0, k);

  const chunkItems: EvidenceItem[] = top.map(({ chunk: c, score }) => {
    const f = fusedById.get(c.id);
    return {
      id: `chunk:${c.id}`,
      text: c.text,
      sourceUrl: c.sourceUrl,
      trust: c.trust,
      score,
      ...(args.debug
        ? { detail: { kind: "chunk" as const, sourceTitle: c.sourceTitle, headingPath: c.headingPath, pageType: c.pageType, vectorRank: f?.ranks[0], textRank: f?.ranks[1], rrf: f?.score } }
        : {}),
    };
  });

  let factItems: EvidenceItem[] = [];
  if (args.includeFacts ?? true) {
    const scoreOf = new Map(top.map((t) => [t.chunk.id as string, t.score]));
    const facts = await ctx.runQuery(internal.brain.retrieve.matchFacts, { siteId: args.siteId, chunkIds: top.map((t) => t.chunk.id), query, limit: k });
    factItems = facts.map((f) => ({
      id: `fact:${f.id}`,
      text: `${f.subject}: ${f.value}`,
      sourceUrl: f.sourceUrl,
      trust: f.trust,
      score: f.chunkId ? scoreOf.get(f.chunkId) : undefined,
      ...(args.debug ? { detail: { kind: "fact" as const, factType: f.type, factStatus: f.status, matchedBy: f.chunkId ? ("chunk" as const) : ("subject" as const) } } : {}),
    }));
  }

  const seen = new Set<string>();
  const items = [...factItems, ...chunkItems].filter((x) => !seen.has(x.id) && seen.add(x.id));
  return {
    items,
    stats: { model, vector: vec.length, text: fts.length, fused: fused.length, reranked, kept: top.length, facts: factItems.length, costUsd, latencyMs: Date.now() - started },
  };
}

const evidenceValidator = v.object({
  id: v.string(),
  text: v.string(),
  sourceUrl: v.optional(v.string()),
  trust: trustValidator,
  score: v.optional(v.number()),
});

/** Evidence for a query (M09 brief, M10 draft, M13 verification). */
export const retrieve = internalAction({
  args: {
    siteId: v.id("sites"),
    query: v.string(),
    k: v.optional(v.number()),
    pageTypes: v.optional(v.array(v.string())),
    includeFacts: v.optional(v.boolean()),
  },
  returns: v.array(evidenceValidator),
  handler: async (ctx, args): Promise<EvidenceItem[]> => (await hybridRetrieve(ctx, args)).items,
});

// ---------------------------------------------------------------- inventory similarity

export type SimilarPost = { id: Id<"contentInventory">; url: string; title: string; summary: string; primaryTopic: string; ours: boolean; publishedAt?: number; score: number };

/**
 * The site's existing posts closest to a text (embedded as a query) or a ready embedding:
 * duplicate checks (M08) and internal link candidates (M11). Score is cosine similarity.
 */
export async function findSimilarInventory(
  ctx: ActionCtx,
  args: { siteId: Id<"sites">; text?: string; embedding?: number[]; limit?: number; minScore?: number },
): Promise<SimilarPost[]> {
  const cfg = await ctx.runQuery(internal.brain.retrieve.config, { siteId: args.siteId });
  let vector = args.embedding;
  if (!vector) {
    const text = args.text?.replace(/\s+/g, " ").trim();
    if (!text) throw appError("INVALID_ARGUMENT", "Give a text or an embedding");
    vector = (await embedLogged(ctx, { orgId: cfg.orgId, siteId: args.siteId }, [text], cfg.embeddingModel, "query")).vectors[0];
  }
  const hits = await ctx.vectorSearch("contentInventory", "by_embedding", {
    vector,
    limit: Math.min(MAX_VECTOR_RESULTS, Math.max(1, args.limit ?? 10)),
    filter: (q) => q.eq("vectorKey", vectorKey(args.siteId, cfg.embeddingModel)),
  });
  const kept = hits.filter((h) => h._score >= (args.minScore ?? 0));
  const rows = await ctx.runQuery(internal.brain.retrieve.loadInventory, { siteId: args.siteId, ids: kept.map((h) => h._id) });
  const score = new Map(kept.map((h) => [h._id as string, h._score]));
  return rows.map((r) => ({ ...r, score: score.get(r.id) ?? 0 })).sort((a, b) => b.score - a.score);
}

export const similarInventory = internalAction({
  args: {
    siteId: v.id("sites"),
    text: v.optional(v.string()),
    embedding: v.optional(v.array(v.float64())),
    limit: v.optional(v.number()),
    minScore: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<SimilarPost[]> => await findSimilarInventory(ctx, args),
});
