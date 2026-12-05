import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { fanOut, MAX_FAN_OUT } from "../ops/fanout";
import { applySiteTransition } from "../sites/internal";
import { detachSource, mergeFacts } from "./facts";
import { vectorKey, vectorTypeKey } from "./keys";
import { factTypeValidator } from "./schema";
import { trustForSourceKind } from "./types";

/** The embedding and rerank models in use (global → plan → org → site settings). */
export const models = internalQuery({
  args: { siteId: v.optional(v.id("sites")), orgId: v.optional(v.id("organizations")) },
  returns: v.object({ embeddingModel: v.string(), rerankModel: v.string() }),
  handler: async (ctx, { siteId, orgId }) => {
    const scope = { siteId, orgId };
    return {
      embeddingModel: await getSetting(ctx, "brain.embeddingModel", scope),
      rerankModel: await getSetting(ctx, "brain.rerankModel", scope),
    };
  },
});

/** The model a site's chunks use: its brain state's, or the setting for a site with no brain yet. */
export async function siteEmbeddingModel(ctx: QueryCtx, siteId: Id<"sites">, orgId: Id<"organizations">): Promise<string> {
  const state = await ctx.db
    .query("brainState")
    .withIndex("by_site", (q) => q.eq("siteId", siteId))
    .unique();
  return state?.embeddingModel ?? (await getSetting(ctx, "brain.embeddingModel", { siteId, orgId }));
}

async function ensureBrainState(ctx: MutationCtx, orgId: Id<"organizations">, siteId: Id<"sites">, model: string): Promise<void> {
  const state = await ctx.db
    .query("brainState")
    .withIndex("by_site", (q) => q.eq("siteId", siteId))
    .unique();
  if (!state) await ctx.db.insert("brainState", { orgId, siteId, embeddingModel: model, updatedAt: Date.now() });
}

/** Everything processSource needs about a source, or why it should be skipped. */
export const loadForProcessing = internalQuery({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const s = await ctx.db.get(sourceId);
    if (!s) return { skip: "not_found" as const };
    if (s.status !== "fetched") return { skip: `status_${s.status}` as const };
    if (!s.markdownStorageId) return { skip: "no_markdown" as const };
    const scope = { siteId: s.siteId, orgId: s.orgId };
    const profile = await ctx.db
      .query("businessProfiles")
      .withIndex("by_site_status", (q) => q.eq("siteId", s.siteId).eq("status", "confirmed"))
      .first();
    return {
      skip: null,
      source: {
        _id: s._id,
        orgId: s.orgId,
        siteId: s.siteId,
        kind: s.kind,
        url: s.url ?? null,
        fileName: s.fileName ?? null,
        title: s.title ?? s.discoveredTitle ?? s.fileName ?? null,
        pageType: s.pageType,
        contentHash: s.contentHash ?? "",
        markdownStorageId: s.markdownStorageId,
      },
      trust: trustForSourceKind(s.kind),
      businessName: (profile?.data as { identity?: { name?: string } } | undefined)?.identity?.name ?? null,
      embeddingModel: await siteEmbeddingModel(ctx, s.siteId, s.orgId),
      /** Set while a re-embed (M06.10) runs: chunks are then written for both models. */
      reembedModel: (await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique())?.reembed?.model ?? null,
      settings: {
        minTokens: await getSetting(ctx, "brain.chunkMinTokens", scope),
        maxTokens: await getSetting(ctx, "brain.chunkMaxTokens", scope),
        contextDocMaxTokens: await getSetting(ctx, "brain.contextDocMaxTokens", scope),
        contextBatchSize: await getSetting(ctx, "brain.contextBatchSize", scope),
        factBatchTokens: await getSetting(ctx, "brain.factBatchTokens", scope),
        summaryInputTokens: await getSetting(ctx, "brain.summaryInputTokens", scope),
      },
    };
  },
});

/** Deletes up to `limit` of a source's chunks; call until `more` is false. */
export const clearSourceChunks = internalMutation({
  args: { sourceId: v.id("sources"), limit: v.optional(v.number()) },
  handler: async (ctx, { sourceId, limit = 200 }) => {
    const rows = await ctx.db
      .query("chunks")
      .withIndex("by_source_position", (q) => q.eq("sourceId", sourceId))
      .take(limit + 1);
    for (const r of rows.slice(0, limit)) await ctx.db.delete(r._id);
    return { deleted: Math.min(rows.length, limit), more: rows.length > limit };
  },
});

/**
 * Writes a batch of embedded chunks for a source; returns their ids in order. A chunk already at
 * the same (source, position, model) is replaced, so overlapping runs can't leave duplicates.
 * Rows for a model the site no longer uses (a re-embed cut over meanwhile) are skipped: `null`.
 */
export const insertChunks = internalMutation({
  args: {
    sourceId: v.id("sources"),
    embeddingModel: v.string(),
    chunks: v.array(
      v.object({
        headingPath: v.string(),
        position: v.number(),
        text: v.string(),
        contextPrefix: v.string(),
        tokenCount: v.number(),
        embedding: v.array(v.float64()),
      }),
    ),
  },
  handler: async (ctx, { sourceId, embeddingModel, chunks }): Promise<Array<Id<"chunks"> | null>> => {
    const s = await ctx.db.get(sourceId);
    if (!s) throw appError("NOT_FOUND", "Source not found");
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique();
    if (state && state.embeddingModel !== embeddingModel && state.reembed?.model !== embeddingModel) return chunks.map(() => null);
    const ids: Array<Id<"chunks"> | null> = [];
    for (const c of chunks) {
      const clash = await ctx.db
        .query("chunks")
        .withIndex("by_source_position", (q) => q.eq("sourceId", sourceId).eq("position", c.position))
        .collect();
      for (const old of clash) if (old.embeddingModel === embeddingModel) await ctx.db.delete(old._id);
      ids.push(
        await ctx.db.insert("chunks", {
          orgId: s.orgId,
          siteId: s.siteId,
          sourceId,
          pageType: s.pageType,
          headingPath: c.headingPath,
          position: c.position,
          text: c.text,
          contextPrefix: c.contextPrefix,
          searchText: c.contextPrefix ? `${c.contextPrefix}\n\n${c.text}` : c.text,
          tokenCount: c.tokenCount,
          embedding: c.embedding,
          embeddingModel,
          vectorKey: vectorKey(s.siteId, embeddingModel),
          vectorTypeKey: vectorTypeKey(s.siteId, embeddingModel, s.pageType),
          trust: trustForSourceKind(s.kind),
        }),
      );
    }
    return ids;
  },
});

/**
 * The last write of processSource: summary, facts (detached from the old version of the source,
 * then merged) and `fetched → processed`. If the source changed while it was being processed
 * (new content hash), nothing is marked processed and the caller reports it.
 */
export const finishSource = internalMutation({
  args: {
    sourceId: v.id("sources"),
    expectedHash: v.string(),
    embeddingModel: v.string(),
    summary: v.string(),
    entities: v.array(v.string()),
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
  },
  handler: async (ctx, args) => {
    const s = await ctx.db.get(args.sourceId);
    if (!s) return { status: "not_found" as const };
    if ((s.contentHash ?? "") !== args.expectedHash || s.status !== "fetched") return { status: "changed" as const };
    const now = Date.now();

    const existing = await ctx.db
      .query("sourceSummaries")
      .withIndex("by_source", (q) => q.eq("sourceId", s._id))
      .unique();
    const summary = { orgId: s.orgId, siteId: s.siteId, sourceId: s._id, summary: args.summary, entities: args.entities, contentHash: args.expectedHash };
    if (existing) await ctx.db.replace(existing._id, summary);
    else await ctx.db.insert("sourceSummaries", summary);

    await detachSource(ctx, s.siteId, s._id);
    const merged = await mergeFacts(ctx, {
      orgId: s.orgId,
      siteId: s.siteId,
      sourceId: s._id,
      trust: trustForSourceKind(s.kind),
      facts: args.facts,
      maxRefs: await getSetting(ctx, "brain.factMaxRefs", { siteId: s.siteId, orgId: s.orgId }),
    });

    await ensureBrainState(ctx, s.orgId, s.siteId, args.embeddingModel);
    await ctx.db.patch(s._id, { status: "processed", lastError: undefined, updatedAt: now });
    return { status: "processed" as const, ...merged };
  },
});

/** brainBuild step: fan out processSource over the site's fetched sources (idempotent per workflow). */
export const enqueueProcessing = internalMutation({
  args: { workflowId: v.string(), siteId: v.id("sites") },
  handler: async (ctx, { workflowId, siteId }): Promise<{ total: number; alreadyStarted: boolean }> => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const sources = await ctx.db
      .query("sources")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "fetched"))
      .take(MAX_FAN_OUT);
    const r = await fanOut(ctx, {
      workflowId,
      name: "process",
      pool: "llmFastPool",
      fn: internal.brain.process.processSource,
      items: sources.map((s) => ({ sourceId: s._id })),
      orgId: site.orgId,
      progress: [5, 80],
    });
    return { total: r.total, alreadyStarted: r.alreadyStarted };
  },
});

export const processedCount = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const processed = await ctx.db
      .query("sources")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "processed"))
      .take(5_000);
    return { processed: processed.length };
  },
});

/** brainBuild's last step: the first build moves the site from ingesting to brain_review. */
export const finishBuild = internalMutation({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    if (site?.status === "ingesting") await applySiteTransition(ctx, siteId, "brain_review", "ingesting");
  },
});
