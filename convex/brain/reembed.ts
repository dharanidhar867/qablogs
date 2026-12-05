import { vResultValidator, vWorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { fanOut, MAX_FAN_OUT } from "../ops/fanout";
import { runForEntity, startWorkflow } from "../ops/runs";
import { retryable } from "../pools";
import { embedLogged } from "./clients/logged";
import { vectorKey, vectorTypeKey } from "./keys";
import { batchesOf } from "./process";
import { trustForSourceKind } from "./types";

/**
 * M06.10 re-embed migration: the site's chunks move to a new embedding model without a gap in
 * retrieval. Triggered when the effective `brain.embeddingModel` differs from the model the site
 * reads (`checkAll`, scheduled whenever that setting changes). Steps (workflow `brainReembed`):
 *
 *   begin → copy every processed source's chunks to the new model, beside the old ones (embedPool;
 *   searches keep reading the old model: the vector keys carry the model) → find gaps and fill them
 *   → add the new chunk ids to facts → cut over (brainState.embeddingModel) → delete the old-model
 *   chunks → drop dead chunk ids from facts → re-embed the inventory (no LLM calls).
 *
 * While it runs, processSource writes chunks for both models. A failed run removes the partial
 * new-model rows (or, if it failed after cut-over, the old ones) and clears `brainState.reembed`.
 */

const WRITE_BATCH = 50;
const PAGE = 200;

// ---------------------------------------------------------------- start

async function startReembed(ctx: MutationCtx, state: Doc<"brainState">, model: string): Promise<void> {
  const { workflowId } = await startWorkflow(
    ctx,
    internal.brain.workflow.brainReembed,
    { siteId: state.siteId, model },
    {
      name: "brainReembed",
      orgId: state.orgId,
      siteId: state.siteId,
      entity: { table: "sites", id: state.siteId },
      stage: "queued",
      onComplete: internal.brain.reembed.onComplete,
      context: { siteId: state.siteId, model, fromModel: state.embeddingModel },
    },
  );
  await ctx.db.patch(state._id, { reembed: { model, startedAt: Date.now(), workflowId }, updatedAt: Date.now() });
}

/**
 * Starts a re-embed for every site whose effective embedding model differs from the one it reads.
 * Scheduled when `brain.embeddingModel` is set or removed at any scope; safe to run any time.
 */
export const checkAll = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ started: number }> => {
    let started = 0;
    for await (const state of ctx.db.query("brainState")) {
      const model = await getSetting(ctx, "brain.embeddingModel", { siteId: state.siteId, orgId: state.orgId });
      if (model === state.embeddingModel) continue;
      if (state.reembed) continue; // one at a time; its cut-over re-checks the setting
      const run = await runForEntity(ctx, "sites", state.siteId);
      if (run?.status === "running") {
        // A brain build is going: try again once it has had time to finish.
        await ctx.scheduler.runAfter(30 * 60_000, internal.brain.reembed.checkAll, {});
        continue;
      }
      await startReembed(ctx, state, model);
      started++;
    }
    return { started };
  },
});

// ---------------------------------------------------------------- workflow steps

export const begin = internalMutation({
  args: { siteId: v.id("sites"), model: v.string() },
  handler: async (ctx, { siteId, model }): Promise<{ fromModel: string } | { skip: string }> => {
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    if (!state) return { skip: "no brain yet" };
    if (state.embeddingModel === model) return { skip: "already on this model" };
    if (state.reembed?.model !== model) throw appError("INVALID_TRANSITION", "Another re-embed owns this site");
    return { fromModel: state.embeddingModel };
  },
});

/** Fan out one embedSource job per processed source (embedPool). */
export const enqueue = internalMutation({
  args: { workflowId: v.string(), siteId: v.id("sites"), fromModel: v.string(), model: v.string() },
  handler: async (ctx, { workflowId, siteId, fromModel, model }): Promise<{ total: number }> => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const sources = await ctx.db
      .query("sources")
      .withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "processed"))
      .take(MAX_FAN_OUT);
    const r = await fanOut(ctx, {
      workflowId,
      name: "reembed",
      pool: "embedPool",
      fn: internal.brain.reembed.embedSource,
      items: sources.map((s) => ({ siteId, sourceId: s._id, fromModel, model })),
      orgId: site.orgId,
      progress: [5, 80],
    });
    return { total: r.total };
  },
});

/** A source's chunks for one model, without their embeddings. */
export const sourceChunks = internalQuery({
  args: { sourceId: v.id("sources"), model: v.string() },
  handler: async (ctx, { sourceId, model }) => {
    const s = await ctx.db.get(sourceId);
    if (!s) return null;
    const rows = await ctx.db
      .query("chunks")
      .withIndex("by_source_position", (q) => q.eq("sourceId", sourceId))
      .collect();
    return {
      orgId: s.orgId,
      siteId: s.siteId,
      chunks: rows
        .filter((c) => c.embeddingModel === model)
        .map((c) => ({ position: c.position, headingPath: c.headingPath, text: c.text, contextPrefix: c.contextPrefix, searchText: c.searchText, tokenCount: c.tokenCount })),
    };
  },
});

/** Writes a batch of a source's chunks for `model` (the first batch first clears that model's rows). */
export const writeModelChunks = internalMutation({
  args: {
    sourceId: v.id("sources"),
    model: v.string(),
    clear: v.boolean(),
    chunks: v.array(
      v.object({
        position: v.number(),
        headingPath: v.string(),
        text: v.string(),
        contextPrefix: v.string(),
        searchText: v.string(),
        tokenCount: v.number(),
        embedding: v.array(v.float64()),
      }),
    ),
  },
  handler: async (ctx, { sourceId, model, clear, chunks }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) return;
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique();
    if (state?.reembed?.model !== model) return; // the migration ended meanwhile
    if (clear) {
      const old = await ctx.db
        .query("chunks")
        .withIndex("by_source_position", (q) => q.eq("sourceId", sourceId))
        .collect();
      for (const c of old) if (c.embeddingModel === model) await ctx.db.delete(c._id);
    }
    for (const c of chunks) {
      await ctx.db.insert("chunks", {
        orgId: s.orgId,
        siteId: s.siteId,
        sourceId,
        pageType: s.pageType,
        ...c,
        embeddingModel: model,
        vectorKey: vectorKey(s.siteId, model),
        vectorTypeKey: vectorTypeKey(s.siteId, model, s.pageType),
        trust: trustForSourceKind(s.kind),
      });
    }
  },
});

/** Copies one source's chunks to the new model (re-embedding their search text). Idempotent. */
export const embedSource = internalAction({
  args: { siteId: v.id("sites"), sourceId: v.id("sources"), fromModel: v.string(), model: v.string() },
  handler: retryable(
    async (ctx, { sourceId, fromModel, model }: { siteId: Id<"sites">; sourceId: Id<"sources">; fromModel: string; model: string }): Promise<number> => {
      const loaded = await ctx.runQuery(internal.brain.reembed.sourceChunks, { sourceId, model: fromModel });
      if (!loaded || loaded.chunks.length === 0) return 0;
      const embedded = await embedLogged(ctx, { orgId: loaded.orgId, siteId: loaded.siteId }, loaded.chunks.map((c) => c.searchText), model);
      const rows = loaded.chunks.map((c, i) => ({ ...c, embedding: embedded.vectors[i] }));
      let first = true;
      for (const batch of batchesOf(rows, WRITE_BATCH)) {
        await ctx.runMutation(internal.brain.reembed.writeModelChunks, { sourceId, model, clear: first, chunks: batch });
        first = false;
      }
      return rows.length;
    },
  ),
});

/** One page of a site's chunk positions for a model. */
export const chunkPositions = internalQuery({
  args: { siteId: v.id("sites"), model: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { siteId, model, cursor }) => {
    const page = await ctx.db
      .query("chunks")
      .withIndex("by_site_model", (q) => q.eq("siteId", siteId).eq("embeddingModel", model))
      .paginate({ cursor, numItems: PAGE });
    return { isDone: page.isDone, continueCursor: page.continueCursor, rows: page.page.map((c) => `${c.sourceId}#${c.position}`) };
  },
});

/** Sources whose chunks under the old model aren't all present under the new one. */
export const findGaps = internalAction({
  args: { siteId: v.id("sites"), fromModel: v.string(), model: v.string() },
  handler: async (ctx, { siteId, fromModel, model }): Promise<Id<"sources">[]> => {
    const collect = async (m: string) => {
      const out = new Set<string>();
      let cursor: string | null = null;
      for (;;) {
        const page: { isDone: boolean; continueCursor: string; rows: string[] } = await ctx.runQuery(internal.brain.reembed.chunkPositions, { siteId, model: m, cursor });
        for (const r of page.rows) out.add(r);
        if (page.isDone) return out;
        cursor = page.continueCursor;
      }
    };
    const [from, to] = [await collect(fromModel), await collect(model)];
    const gaps = new Set<string>();
    for (const key of from) if (!to.has(key)) gaps.add(key.split("#")[0]);
    return [...gaps] as Id<"sources">[];
  },
});

/** Adds the new model's chunk ids to facts (old ids stay until cut-over), a page at a time. */
export const remapFacts = internalMutation({
  args: { siteId: v.id("sites"), model: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { siteId, model, cursor }): Promise<{ isDone: boolean; continueCursor: string }> => {
    const page = await ctx.db
      .query("facts")
      .withIndex("by_site_type", (q) => q.eq("siteId", siteId))
      .paginate({ cursor, numItems: 100 });
    for (const f of page.page) {
      const add: Id<"chunks">[] = [];
      for (const id of f.chunkIds) {
        const c = await ctx.db.get(id);
        if (!c || c.embeddingModel === model) continue;
        const twins = await ctx.db
          .query("chunks")
          .withIndex("by_source_position", (q) => q.eq("sourceId", c.sourceId).eq("position", c.position))
          .collect();
        const twin = twins.find((t) => t.embeddingModel === model);
        if (twin && !f.chunkIds.includes(twin._id) && !add.includes(twin._id)) add.push(twin._id);
      }
      if (add.length) await ctx.db.patch(f._id, { chunkIds: [...f.chunkIds, ...add], updatedAt: Date.now() });
    }
    return { isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/** Switches the site to the new model, if the migration still owns it and the setting still asks for it. */
export const cutOver = internalMutation({
  args: { siteId: v.id("sites"), model: v.string() },
  handler: async (ctx, { siteId, model }): Promise<{ ok: boolean; reason?: string }> => {
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    if (!state || state.reembed?.model !== model) return { ok: false, reason: "the migration no longer owns this site" };
    const wanted = await getSetting(ctx, "brain.embeddingModel", { siteId, orgId: state.orgId });
    if (wanted !== model) return { ok: false, reason: `the setting now asks for ${wanted}` };
    await ctx.db.patch(state._id, { embeddingModel: model, reembed: undefined, updatedAt: Date.now() });
    return { ok: true };
  },
});

/** Deletes up to a page of the site's chunks for one model; `more` if some are left. */
export const deleteModelChunks = internalMutation({
  args: { siteId: v.id("sites"), model: v.string() },
  handler: async (ctx, { siteId, model }): Promise<{ more: boolean }> => {
    const rows = await ctx.db
      .query("chunks")
      .withIndex("by_site_model", (q) => q.eq("siteId", siteId).eq("embeddingModel", model))
      .take(PAGE + 1);
    for (const r of rows.slice(0, PAGE)) await ctx.db.delete(r._id);
    return { more: rows.length > PAGE };
  },
});

/** Drops fact chunk ids whose chunk is gone, and re-applies the per-fact cap, a page at a time. */
export const pruneFactChunkIds = internalMutation({
  args: { siteId: v.id("sites"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { siteId, cursor }): Promise<{ isDone: boolean; continueCursor: string }> => {
    const site = await ctx.db.get(siteId);
    const maxRefs = await getSetting(ctx, "brain.factMaxRefs", { siteId, orgId: site?.orgId });
    const page = await ctx.db
      .query("facts")
      .withIndex("by_site_type", (q) => q.eq("siteId", siteId))
      .paginate({ cursor, numItems: 100 });
    for (const f of page.page) {
      const live: Id<"chunks">[] = [];
      for (const id of f.chunkIds) if (await ctx.db.get(id)) live.push(id);
      const kept = live.slice(0, maxRefs);
      if (kept.length !== f.chunkIds.length) await ctx.db.patch(f._id, { chunkIds: kept, updatedAt: Date.now() });
    }
    return { isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

// ---------------------------------------------------------------- completion

/** Chunks of one model, deleted in the background (failure cleanup). */
export const purgeModel = internalMutation({
  args: { siteId: v.id("sites"), model: v.string() },
  handler: async (ctx, { siteId, model }): Promise<void> => {
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    // Never the model searches read, nor one a newer migration is writing.
    if (!state || state.embeddingModel === model || state.reembed?.model === model) return;
    const rows = await ctx.db
      .query("chunks")
      .withIndex("by_site_model", (q) => q.eq("siteId", siteId).eq("embeddingModel", model))
      .take(PAGE + 1);
    for (const r of rows.slice(0, PAGE)) await ctx.db.delete(r._id);
    if (rows.length > PAGE) await ctx.scheduler.runAfter(0, internal.brain.reembed.purgeModel, { siteId, model });
  },
});

/** brainReembed completion: a failed or cancelled run leaves no half-migrated rows behind. */
export const onComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ siteId: v.id("sites"), model: v.string(), fromModel: v.string() }) },
  handler: async (ctx, { result, context }): Promise<void> => {
    if (result.kind === "success") return;
    const { siteId, model, fromModel } = context;
    const state = await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique();
    if (!state) return;
    if (state.reembed?.model === model) await ctx.db.patch(state._id, { reembed: undefined, updatedAt: Date.now() });
    // Before cut-over the new model's rows are partial; after it, the old model's are leftovers.
    await ctx.scheduler.runAfter(0, internal.brain.reembed.purgeModel, { siteId, model: state.embeddingModel === model ? fromModel : model });
    // The setting moved on while this ran: migrate to the new value. (A failure for any other reason,
    // e.g. a model with the wrong dimensions, isn't retried: fix the setting and it starts again.)
    const wanted = await getSetting(ctx, "brain.embeddingModel", { siteId, orgId: state.orgId });
    if (wanted !== model && wanted !== state.embeddingModel) await ctx.scheduler.runAfter(0, internal.brain.reembed.checkAll, {});
  },
});
