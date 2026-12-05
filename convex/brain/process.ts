import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { runAi } from "../ai/gateway";
import { chunkContextPrompt, chunkContextSchema } from "../ai/prompts/chunkContext";
import { factExtractPrompt, factExtractSchema } from "../ai/prompts/factExtract";
import { sourceSummaryPrompt, sourceSummarySchema } from "../ai/prompts/sourceSummary";
import { appError } from "../lib/errors";
import { retryable } from "../pools";
import { chunk, estimateTokens, type Chunk } from "./chunking";
import { embedLogged } from "./clients/logged";
import { quoteFound, type NewFact } from "./facts";

/**
 * M06.4 processSource: one source (page, document or owner note) into the brain.
 *
 *   markdown → chunk() → contextualise (Haiku, document cached, batches of chunks)
 *            → embed contextPrefix + text (OpenRouter, input_type "document")
 *            → replace the source's chunks → summary (Haiku) + facts (Haiku, quotes checked)
 *            → finishSource: summary, facts merge, fetched → processed
 *
 * Idempotent: a retry clears the chunks written by an earlier attempt and writes them again, and
 * finishSource only runs on a `fetched` source whose content hash hasn't changed. LLM calls are
 * logged by the gateway; embedding calls are logged here (aiRuns, costSource "openrouter").
 */

const INSERT_BATCH = 25;
/** Parallel Haiku calls per source (after the first, which writes the document cache). */
const PARALLEL_CALLS = 4;
/** Longest context prefix kept (the prompt asks for ≤ 50 words). */
const MAX_CONTEXT_CHARS = 400;
/** Facts kept per source, highest confidence first. */
const MAX_FACTS_PER_SOURCE = 200;

type Loaded = NonNullable<Awaited<ReturnType<typeof loadSource>>>;
type Source = Loaded["source"];

async function loadSource(ctx: ActionCtx, sourceId: Id<"sources">) {
  const loaded = await ctx.runQuery(internal.brain.internal.loadForProcessing, { sourceId });
  return loaded.skip ? null : loaded;
}

/** Runs `fn` over items with at most `limit` in flight; results keep the input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function batchesOf<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Groups chunks so each group's tokens stay ≤ budget (a single oversized chunk gets its own group). */
function groupByTokens(chunks: Chunk[], budget: number): Chunk[][] {
  const groups: Chunk[][] = [];
  let cur: Chunk[] = [];
  let tokens = 0;
  for (const c of chunks) {
    if (cur.length && tokens + c.tokenCount > budget) {
      groups.push(cur);
      cur = [];
      tokens = 0;
    }
    cur.push(c);
    tokens += c.tokenCount;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** The text the chunk-context calls see: the whole document, or its outline when too long. */
export function documentForContext(markdown: string, title: string | null, maxTokens: number): string {
  if (estimateTokens(markdown) <= maxTokens) return markdown;
  const headings = markdown.split("\n").filter((l) => /^#{1,3}\s/.test(l));
  const outline = `Outline of a long document${title ? ` "${title}"` : ""}:\n${headings.join("\n")}`;
  // Fill what's left of the budget with the opening, which usually says what the document is.
  const room = Math.max(0, maxTokens - estimateTokens(outline));
  let opening = "";
  for (const para of markdown.split(/\n{2,}/)) {
    if (estimateTokens(opening + para) > room) break;
    opening += `${para}\n\n`;
  }
  return `${outline}\n\nOpening of the document:\n\n${opening.trim()}`;
}

function describe(s: Source): { label: string; documentLabel: string } {
  if (s.kind === "document") return { label: `document "${s.fileName ?? s.title ?? "upload"}"`, documentLabel: `document "${s.fileName ?? s.title}"` };
  if (s.kind === "owner_input") return { label: "note written by the business owner", documentLabel: `owner's note${s.title ? ` "${s.title}"` : ""}` };
  const page = `${s.pageType.replace(/_/g, " ")} page`;
  return { label: `${page} ${s.url ?? ""}`.trim(), documentLabel: `${s.title ? `"${s.title}", ` : ""}${page}${s.url ? ` (${s.url})` : ""}` };
}

const chunkId = (c: Chunk) => `c${c.position}`;

async function contextualise(ctx: ActionCtx, l: Loaded, chunks: Chunk[], markdown: string): Promise<string[]> {
  const { source: s } = l;
  const document = documentForContext(markdown, s.title, l.settings.contextDocMaxTokens);
  const { documentLabel } = describe(s);
  const batches = batchesOf(chunks, l.settings.contextBatchSize);
  const byId = new Map<string, string>();
  const runBatch = async (batch: Chunk[]) => {
    const r = await runAi(ctx, {
      prompt: chunkContextPrompt,
      vars: { documentLabel, document, chunks: batch.map((c) => ({ id: chunkId(c), headingPath: c.headingPath, text: c.text })) },
      schema: chunkContextSchema,
      context: { orgId: s.orgId, siteId: s.siteId },
      maxOutputTokens: 200 + 150 * batch.length,
    });
    for (const x of r.output.contexts) byId.set(x.id, x.context.replace(/\s+/g, " ").trim().slice(0, MAX_CONTEXT_CHARS));
  };
  // The first call writes the document to the cache; the rest read it.
  if (batches.length) await runBatch(batches[0]);
  await mapLimit(batches.slice(1), PARALLEL_CALLS, runBatch);
  // A chunk the model skipped still gets a plain context from its place in the document.
  return chunks.map((c) => byId.get(chunkId(c)) || [s.title, c.headingPath].filter(Boolean).join(": "));
}

async function summarise(ctx: ActionCtx, l: Loaded, chunks: Chunk[]): Promise<{ summary: string; entities: string[] }> {
  const { source: s } = l;
  let text = "";
  let truncated = false;
  for (const c of chunks) {
    if (text && estimateTokens(text) + c.tokenCount > l.settings.summaryInputTokens) {
      truncated = true;
      break;
    }
    text += `${c.text}\n\n`;
  }
  const r = await runAi(ctx, {
    prompt: sourceSummaryPrompt,
    vars: { label: describe(s).label, title: s.title ?? "", text: text.trim(), truncated },
    schema: sourceSummarySchema,
    context: { orgId: s.orgId, siteId: s.siteId },
  });
  const entities = [...new Set(r.output.entities.map((e) => e.trim()).filter(Boolean))].slice(0, 20);
  return { summary: r.output.summary.trim(), entities };
}

/** Extracted facts whose quote is really in the text, with the chunk (by position) it came from. */
export function checkFacts(
  facts: Array<{ type: NewFact["type"]; subject: string; value: string; quote: string; chunk: string; confidence: number }>,
  batch: Chunk[],
): Array<Omit<NewFact, "chunkId"> & { position: number }> {
  const out: Array<Omit<NewFact, "chunkId"> & { position: number }> = [];
  for (const f of facts) {
    if (!f.subject.trim() || !f.value.trim()) continue;
    const quote = f.quote.trim().slice(0, 300);
    const named = batch.find((c) => chunkId(c) === f.chunk.trim());
    // Trust the named chunk first; models sometimes cite the neighbouring one.
    const holder = named && quoteFound(quote, named.text) ? named : batch.find((c) => quoteFound(quote, c.text));
    if (!holder) continue;
    out.push({
      type: f.type,
      subject: f.subject.trim().slice(0, 200),
      value: f.value.trim().slice(0, 500),
      quote,
      confidence: Math.min(1, Math.max(0, Number.isFinite(f.confidence) ? f.confidence : 0.5)),
      position: holder.position,
    });
  }
  return out;
}

async function extractFacts(ctx: ActionCtx, l: Loaded, chunks: Chunk[]) {
  const { source: s } = l;
  const groups = groupByTokens(chunks, l.settings.factBatchTokens);
  const results = await mapLimit(groups, PARALLEL_CALLS, async (batch) => {
    const r = await runAi(ctx, {
      prompt: factExtractPrompt,
      vars: {
        label: describe(s).label,
        businessName: l.businessName,
        chunks: batch.map((c) => ({ id: chunkId(c), headingPath: c.headingPath, text: c.text })),
      },
      schema: factExtractSchema,
      context: { orgId: s.orgId, siteId: s.siteId },
    });
    return checkFacts(r.output.facts, batch);
  });
  return results
    .flat()
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, MAX_FACTS_PER_SOURCE);
}

/**
 * Replaces all of a source's chunks (every model) with the given rows, one set per model (two
 * while a re-embed runs). Returns the ids of the first model's rows by position.
 */
async function replaceChunks(
  ctx: ActionCtx,
  sourceId: Id<"sources">,
  chunks: Array<Chunk & { contextPrefix: string }>,
  sets: Array<{ model: string; vectors: number[][] }>,
): Promise<Map<number, Id<"chunks">>> {
  for (;;) {
    const r = await ctx.runMutation(internal.brain.internal.clearSourceChunks, { sourceId });
    if (!r.more) break;
  }
  const ids = new Map<number, Id<"chunks">>();
  for (const [setIndex, set] of sets.entries()) {
    const rows = chunks.map((c, i) => ({ c, embedding: set.vectors[i] }));
    for (const batch of batchesOf(rows, INSERT_BATCH)) {
      const inserted = await ctx.runMutation(internal.brain.internal.insertChunks, {
        sourceId,
        embeddingModel: set.model,
        chunks: batch.map(({ c, embedding }) => ({
          headingPath: c.headingPath,
          position: c.position,
          text: c.text,
          contextPrefix: c.contextPrefix,
          tokenCount: c.tokenCount,
          embedding,
        })),
      });
      if (setIndex === 0) batch.forEach(({ c }, i) => inserted[i] && ids.set(c.position, inserted[i]!));
    }
  }
  return ids;
}

export const processSource = internalAction({
  args: { sourceId: v.id("sources") },
  handler: retryable(async (ctx, { sourceId }: { sourceId: Id<"sources"> }): Promise<{ status: string; chunks: number; facts: number; conflicts: number }> => {
    const loaded = await loadSource(ctx, sourceId);
    if (!loaded) return { status: "skipped", chunks: 0, facts: 0, conflicts: 0 };
    const { source: s, embeddingModel } = loaded;

    const blob = await ctx.storage.get(s.markdownStorageId);
    if (!blob) throw appError("NOT_FOUND", `Markdown for source ${s._id} is missing from storage`);
    const markdown = await blob.text();
    const chunks = chunk(markdown, {
      minTokens: loaded.settings.minTokens,
      maxTokens: loaded.settings.maxTokens,
      rootTitle: s.title ?? undefined,
    });

    let summary = { summary: "", entities: [] as string[] };
    let facts: Awaited<ReturnType<typeof extractFacts>> = [];
    let ids = new Map<number, Id<"chunks">>();
    if (chunks.length) {
      const [contexts, sum, extracted] = await Promise.all([
        contextualise(ctx, loaded, chunks, markdown),
        summarise(ctx, loaded, chunks),
        extractFacts(ctx, loaded, chunks),
      ]);
      summary = sum;
      facts = extracted;
      const searchTexts = chunks.map((c, i) => (contexts[i] ? `${contexts[i]}\n\n${c.text}` : c.text));
      // While a re-embed runs (M06.10) the chunks are written for both models, so the new model
      // never misses a source that changed mid-migration.
      const models = [embeddingModel, ...(loaded.reembedModel && loaded.reembedModel !== embeddingModel ? [loaded.reembedModel] : [])];
      const sets = [];
      for (const model of models) sets.push({ model, vectors: (await embedLogged(ctx, s, searchTexts, model)).vectors });
      ids = await replaceChunks(ctx, s._id, chunks.map((c, i) => ({ ...c, contextPrefix: contexts[i] })), sets);
    } else {
      await replaceChunks(ctx, s._id, [], []);
    }

    const done = await ctx.runMutation(internal.brain.internal.finishSource, {
      sourceId: s._id,
      expectedHash: s.contentHash,
      embeddingModel,
      summary: summary.summary,
      entities: summary.entities,
      facts: facts.map(({ position, ...f }) => ({ ...f, chunkId: ids.get(position) })),
    });
    if (done.status !== "processed") return { status: done.status, chunks: chunks.length, facts: 0, conflicts: 0 };
    return { status: "processed", chunks: chunks.length, facts: done.inserted + done.merged, conflicts: done.conflicts };
  }),
});
