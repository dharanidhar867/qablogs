import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { inventorySummaryPrompt, inventorySummarySchema } from "../ai/prompts/inventorySummary";
import { appError } from "../lib/errors";
import { hashKey } from "../lib/ids";
import { getSetting } from "../lib/settings";
import { siteEmbeddingModel } from "./internal";
import { vectorKey } from "./keys";
import { embedLogged } from "./clients/logged";
import { batchesOf, mapLimit } from "./process";

/**
 * M06.8 content inventory: one `contentInventory` row per existing blog post on the client's site.
 *
 *   blog_post sources (fetched with body → their page summary; older ones → title only)
 *     → skip posts whose row is up to date (same input fingerprint and embedding model)
 *     → summary (2 sentences, blank for title-only) + primary topic (Haiku, a batch of posts per call)
 *     → embed `title + summary` (OpenRouter, input_type "document")
 *     → upsert by (site, URL) → prune rows whose post is gone
 *
 * Runs as a brainBuild step after processing (so fetched posts have their summaries) and again at
 * refresh (M04.10). An unchanged site costs nothing: no AI or embedding call is made. Rows for posts
 * we published (`ours`, M15) are never touched here.
 */

/** Sources read per candidates page (each also reads its summary and inventory row). */
const PAGE_SIZE = 100;
/** Parallel Haiku calls. */
const PARALLEL_CALLS = 4;
const MAX_TITLE_CHARS = 300;
const MAX_SUMMARY_CHARS = 600;
const MAX_TOPIC_CHARS = 120;

/** Skip reasons that mean the URL is not a live post of this site. */
const GONE_REASONS = new Set(["robots", "removed", "offsite", "excluded_type"]);

type SourceLike = Pick<Doc<"sources">, "url" | "pageType" | "status" | "skipReason" | "httpStatus">;

/** Whether a source belongs in the inventory: a blog post of the site that still exists. */
export function isInventoryPost(s: SourceLike): boolean {
  if (!s.url || s.pageType !== "blog_post") return false;
  if (s.status === "skipped" && s.skipReason && GONE_REASONS.has(s.skipReason)) return false;
  // A 404/410 is a dead post; a timeout or 5xx is not proof of that.
  if (s.status === "fetch_failed" && s.httpStatus !== undefined && s.httpStatus >= 400 && s.httpStatus < 500) return false;
  return true;
}

/** A readable title from a URL's last path segment: ".../dental-implant-cost/" → "Dental implant cost". */
export function titleFromUrl(url: string): string {
  let segment = "";
  try {
    segment = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  } catch {
    return url;
  }
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // keep it encoded
  }
  const words = segment
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[-_+]+/g, " ")
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : url;
}

export type InventoryCandidate = {
  url: string;
  title: string;
  /** The post's page summary (M06.4), or null when only the title is known. */
  text: string | null;
  publishedAt?: number;
  inputHash: string;
  /** Same input, other embedding model (a re-embed): re-embed with these, no LLM call. */
  reuse?: { summary: string; primaryTopic: string };
};

// ---------------------------------------------------------------- queries and mutations

export const config = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId, orgId: site.orgId };
    return {
      orgId: site.orgId,
      embeddingModel: await siteEmbeddingModel(ctx, siteId, site.orgId),
      maxPosts: await getSetting(ctx, "brain.inventoryMaxPosts", scope),
      batchSize: await getSetting(ctx, "brain.inventoryBatchSize", scope),
    };
  },
});

/**
 * One page of the site's blog posts: those whose inventory row is missing or out of date
 * (`stale`), and how many are already up to date.
 */
export const candidates = internalQuery({
  args: { siteId: v.id("sites"), embeddingModel: v.string(), cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, { siteId, embeddingModel, cursor, numItems }) => {
    const page = await ctx.db
      .query("sources")
      .withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("pageType", "blog_post"))
      .paginate({ cursor, numItems: Math.min(numItems, PAGE_SIZE) });
    const stale: InventoryCandidate[] = [];
    const redated: Array<{ url: string; publishedAt?: number }> = [];
    let posts = 0;
    let upToDate = 0;
    for (const s of page.page) {
      if (!isInventoryPost(s)) continue;
      const url = s.url!;
      posts++;
      const summary = await ctx.db
        .query("sourceSummaries")
        .withIndex("by_source", (q) => q.eq("sourceId", s._id))
        .unique();
      const title = (s.title || s.h1 || s.discoveredTitle || titleFromUrl(url)).replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
      const text = summary?.summary.trim() || null;
      const publishedAt = s.publishedAt ?? s.lastmod;
      // The date isn't part of the fingerprint: sitemaps often re-stamp lastmod, and a new date
      // alone needs no summary or embedding (it is patched in place).
      const inputHash = await hashKey("inventory-v2", title, text ?? "");
      const row = await ctx.db
        .query("contentInventory")
        .withIndex("by_site_url", (q) => q.eq("siteId", siteId).eq("url", url))
        .first();
      if (row?.ours || (row && row.inputHash === inputHash && row.embeddingModel === embeddingModel)) {
        upToDate++;
        if (row && !row.ours && row.publishedAt !== publishedAt) redated.push({ url, publishedAt });
        continue;
      }
      const reuse = row && row.inputHash === inputHash ? { summary: row.summary, primaryTopic: row.primaryTopic } : undefined;
      stale.push({ url, title, text, publishedAt, inputHash, reuse });
    }
    return { isDone: page.isDone, continueCursor: page.continueCursor, posts, upToDate, stale, redated };
  },
});

export const upsert = internalMutation({
  args: {
    siteId: v.id("sites"),
    embeddingModel: v.string(),
    rows: v.array(
      v.object({
        url: v.string(),
        title: v.string(),
        summary: v.string(),
        primaryTopic: v.string(),
        publishedAt: v.optional(v.number()),
        embedding: v.array(v.float64()),
        inputHash: v.string(),
      }),
    ),
  },
  handler: async (ctx, { siteId, embeddingModel, rows }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const now = Date.now();
    let inserted = 0;
    let updated = 0;
    for (const r of rows) {
      const existing = await ctx.db
        .query("contentInventory")
        .withIndex("by_site_url", (q) => q.eq("siteId", siteId).eq("url", r.url))
        .collect();
      if (existing.some((x) => x.ours)) continue;
      const fields = { ...r, embeddingModel, vectorKey: vectorKey(siteId, embeddingModel), updatedAt: now };
      if (existing.length) {
        // Keeps the GSC fields (M07/M17) and collapses any duplicate rows for the URL.
        await ctx.db.patch(existing[0]._id, fields);
        for (const dup of existing.slice(1)) await ctx.db.delete(dup._id);
        updated++;
      } else {
        await ctx.db.insert("contentInventory", { orgId: site.orgId, siteId, ours: false, ...fields });
        inserted++;
      }
    }
    return { inserted, updated };
  },
});

/** New dates for rows whose content is unchanged (no summary or embedding needed). */
export const redate = internalMutation({
  args: { siteId: v.id("sites"), rows: v.array(v.object({ url: v.string(), publishedAt: v.optional(v.number()) })) },
  handler: async (ctx, { siteId, rows }): Promise<void> => {
    for (const r of rows) {
      const row = await ctx.db
        .query("contentInventory")
        .withIndex("by_site_url", (q) => q.eq("siteId", siteId).eq("url", r.url))
        .first();
      if (row && !row.ours) await ctx.db.patch(row._id, { publishedAt: r.publishedAt, updatedAt: Date.now() });
    }
  },
});

/** Deletes a page of rows (not ours) whose post is no longer a live blog post of the site. */
export const prune = internalMutation({
  args: { siteId: v.id("sites"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { siteId, cursor }) => {
    const page = await ctx.db
      .query("contentInventory")
      .withIndex("by_site_url", (q) => q.eq("siteId", siteId))
      .paginate({ cursor, numItems: PAGE_SIZE });
    let deleted = 0;
    for (const row of page.page) {
      if (row.ours) continue;
      const sources = await ctx.db
        .query("sources")
        .withIndex("by_site_url", (q) => q.eq("siteId", siteId).eq("url", row.url))
        .collect();
      if (!sources.some(isInventoryPost)) {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { isDone: page.isDone, continueCursor: page.continueCursor, deleted };
  },
});

// ---------------------------------------------------------------- build

/** brainBuild step (and refresh): brings the site's content inventory up to date. */
export const build = internalAction({
  args: { siteId: v.id("sites") },
  handler: async (
    ctx,
    { siteId },
  ): Promise<{ posts: number; upToDate: number; inserted: number; updated: number; deleted: number; truncated: boolean }> => {
    const cfg = await ctx.runQuery(internal.brain.inventory.config, { siteId });
    const scope = { orgId: cfg.orgId, siteId };

    // 1. Find the posts whose rows need (re)building, up to the cap.
    const stale: InventoryCandidate[] = [];
    let posts = 0;
    let upToDate = 0;
    let truncated = false;
    let cursor: string | null = null;
    for (;;) {
      const page: {
        isDone: boolean;
        continueCursor: string;
        posts: number;
        upToDate: number;
        stale: InventoryCandidate[];
        redated: Array<{ url: string; publishedAt?: number }>;
      } = await ctx.runQuery(internal.brain.inventory.candidates, { siteId, embeddingModel: cfg.embeddingModel, cursor, numItems: PAGE_SIZE });
      if (page.redated.length) await ctx.runMutation(internal.brain.inventory.redate, { siteId, rows: page.redated });
      posts += page.posts;
      upToDate += page.upToDate;
      stale.push(...page.stale);
      if (posts >= cfg.maxPosts) {
        truncated = !page.isDone || posts > cfg.maxPosts;
        break;
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const todo = stale.slice(0, Math.max(0, cfg.maxPosts - upToDate));

    // 2. Summary + topic (one Haiku call per batch; reused after a model change), embedding, upsert.
    let inserted = 0;
    let updated = 0;
    await mapLimit(batchesOf(todo, Math.max(1, cfg.batchSize)), PARALLEL_CALLS, async (batch) => {
      const ids = batch.map((_, i) => `p${i}`);
      const needAi = batch.some((p) => !p.reuse);
      const r = needAi
        ? await runAi(ctx, {
            prompt: inventorySummaryPrompt,
            vars: { posts: batch.flatMap((p, i) => (p.reuse ? [] : [{ id: ids[i], url: p.url, title: p.title, text: p.text }])) },
            schema: inventorySummarySchema,
            context: scope,
            maxOutputTokens: 200 + 150 * batch.length,
          })
        : null;
      const byId = new Map((r?.output.posts ?? []).map((x) => [x.id.trim(), x]));
      const rows = batch.map((p, i) => {
        if (p.reuse) return { ...p, ...p.reuse };
        const out = byId.get(ids[i]);
        // A title-only post never gets a summary, whatever the model wrote.
        const summary = p.text ? (out?.summary.replace(/\s+/g, " ").trim() || p.text).slice(0, MAX_SUMMARY_CHARS) : "";
        const primaryTopic = (out?.primaryTopic.replace(/\s+/g, " ").trim() || p.title).slice(0, MAX_TOPIC_CHARS);
        return { ...p, summary, primaryTopic };
      });
      const embedded = await embedLogged(
        ctx,
        scope,
        rows.map((x) => (x.summary ? `${x.title}\n\n${x.summary}` : x.title)),
        cfg.embeddingModel,
      );
      const written = await ctx.runMutation(internal.brain.inventory.upsert, {
        siteId,
        embeddingModel: cfg.embeddingModel,
        rows: rows.map((x, i) => ({
          url: x.url,
          title: x.title,
          summary: x.summary,
          primaryTopic: x.primaryTopic,
          publishedAt: x.publishedAt,
          embedding: embedded.vectors[i],
          inputHash: x.inputHash,
        })),
      });
      inserted += written.inserted;
      updated += written.updated;
    });

    // 3. Drop rows whose post is gone.
    let deleted = 0;
    let pruneCursor: string | null = null;
    for (;;) {
      const r: { isDone: boolean; continueCursor: string; deleted: number } = await ctx.runMutation(internal.brain.inventory.prune, {
        siteId,
        cursor: pruneCursor,
      });
      deleted += r.deleted;
      if (r.isDone) break;
      pruneCursor = r.continueCursor;
    }

    return { posts: Math.min(posts, cfg.maxPosts), upToDate, inserted, updated, deleted, truncated };
  },
});
