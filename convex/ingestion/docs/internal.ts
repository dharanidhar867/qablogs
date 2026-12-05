import { vResultValidator, vWorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import { internal } from "../../_generated/api";
import { internalMutation, internalQuery } from "../../_generated/server";
import { getSetting } from "../../lib/settings";
import { readableError } from "../../ops/runs";
import { pools } from "../../pools";

/** M05 internal functions for the documentIngestion workflow and owner notes. */

export const getDocContext = internalQuery({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const s = await ctx.db.get(sourceId);
    if (!s) return null;
    const scope = { siteId: s.siteId, orgId: s.orgId };
    return {
      sourceId,
      orgId: s.orgId,
      siteId: s.siteId,
      kind: s.kind,
      status: s.status,
      fileStorageId: s.fileStorageId ?? null,
      fileName: s.fileName ?? "document",
      noteText: s.noteText ?? null,
      settings: {
        scannedCharsPerPage: await getSetting(ctx, "docs.scannedCharsPerPageThreshold", scope),
        pdfPartPages: await getSetting(ctx, "docs.pdfPartPages", scope),
        sheetMaxRows: await getSetting(ctx, "docs.sheetMaxRows", scope),
      },
    };
  },
});
export type DocContext = {
  sourceId: import("../../_generated/dataModel").Id<"sources">;
  orgId: import("../../_generated/dataModel").Id<"organizations">;
  siteId: import("../../_generated/dataModel").Id<"sites">;
  kind: "page" | "document" | "owner_input";
  status: string;
  fileStorageId: import("../../_generated/dataModel").Id<"_storage"> | null;
  fileName: string;
  noteText: string | null;
  settings: { scannedCharsPerPage: number; pdfPartPages: number; sheetMaxRows: number };
};

export const saveDocument = internalMutation({
  args: {
    sourceId: v.id("sources"),
    markdownStorageId: v.id("_storage"),
    title: v.string(),
    headings: v.array(v.string()),
    wordCount: v.number(),
    language: v.optional(v.string()),
    contentHash: v.string(),
    docMeta: v.optional(
      v.object({ mimeType: v.string(), bytes: v.number(), pages: v.optional(v.number()), parser: v.string(), parts: v.optional(v.number()) }),
    ),
  },
  handler: async (ctx, { sourceId, ...f }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) {
      // Deleted while it was being parsed: don't leak the Markdown.
      await ctx.storage.delete(f.markdownStorageId);
      return;
    }
    if (s.markdownStorageId && s.markdownStorageId !== f.markdownStorageId) await ctx.storage.delete(s.markdownStorageId);
    const now = Date.now();
    await ctx.db.patch(sourceId, {
      ...f,
      docMeta: f.docMeta ?? s.docMeta,
      quality: { textChars: f.wordCount, textHtmlRatio: 1, reasons: [] },
      status: "fetched",
      lastError: undefined,
      fetchedAt: now,
      updatedAt: now,
    });
    // M06 hand-off. While the site is still onboarding, the site's brain build picks the source up
    // with everything else; after that, each new or changed document or note is processed alone.
    const site = await ctx.db.get(s.siteId);
    if (site && BRAIN_LIVE.has(site.status)) {
      await pools.llmFastPool.enqueueAction(ctx, internal.brain.process.processSource, { sourceId });
    }
  },
});

/** Site statuses after the first brain build, when sources are processed one by one. */
const BRAIN_LIVE = new Set(["brain_review", "active", "paused"]);

export const markDocFailed = internalMutation({
  args: { sourceId: v.id("sources"), error: v.string(), docMeta: v.optional(v.object({ mimeType: v.string(), bytes: v.number(), parser: v.string() })) },
  handler: async (ctx, { sourceId, error, docMeta }): Promise<void> => {
    const s = await ctx.db.get(sourceId);
    if (!s) return;
    await ctx.db.patch(sourceId, { status: "fetch_failed", lastError: error.slice(0, 500), ...(docMeta ? { docMeta } : {}), updatedAt: Date.now() });
  },
});

/** documentIngestion completion: a failed or cancelled run leaves the source fetch_failed with the reason. */
export const onDocumentComplete = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ sourceId: v.id("sources") }) },
  handler: async (ctx, { result, context }): Promise<void> => {
    if (result.kind === "success") return;
    const s = await ctx.db.get(context.sourceId);
    if (!s || s.status === "fetched" || s.status === "processed") return;
    const error =
      result.kind === "canceled"
        ? "Processing was stopped."
        : friendlyDocError(readableError(result.error));
    await ctx.db.patch(s._id, { status: "fetch_failed", lastError: error.slice(0, 500), updatedAt: Date.now() });
  },
});

function friendlyDocError(err: string): string {
  if (err.startsWith("PARSE_FAILED: ")) return err.slice("PARSE_FAILED: ".length);
  if (err.startsWith("MODEL_REFUSAL")) return "We couldn't transcribe this document automatically; our team will take a look.";
  if (/AI_DISABLED|CONFIG_MISSING|BUDGET_EXCEEDED|INSUFFICIENT_CREDITS/.test(err)) {
    return "This document needs AI transcription, which isn't available right now. Try again later.";
  }
  return err.replace(/^[A-Z_]+: /, "");
}

export const MAX_NOTE_CHARS = 20_000;
