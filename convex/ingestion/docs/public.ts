import type { WorkflowId } from "@convex-dev/workflow";
import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { audit } from "../../lib/audit";
import { appError } from "../../lib/errors";
import { orgMutation, orgQuery } from "../../lib/functions";
import { getSetting } from "../../lib/settings";
import { assertSameOrg } from "../../lib/tenancy";
import { claimUpload, deleteUpload } from "../../lib/uploads";
import { runForEntity, startWorkflow } from "../../ops/runs";
import { getOwnSite } from "../../sites/access";
import { workflow } from "../../workflows";
import { extensionOf } from "./detect";
import { MAX_NOTE_CHARS } from "./internal";

/**
 * M05.1 / M05.5 / M05.6: document uploads and owner notes (portal). Any workspace member may
 * add or remove them. Uploads: generateUploadUrl → POST file → registerUpload, which claims the
 * file, checks size and extension (the real type is checked from the bytes in the workflow) and
 * starts documentIngestion. Rejections delete the file and are returned, not thrown (a throw
 * would roll the delete back).
 */

export const MAX_DOCS_PER_SITE = 200;
export const MAX_NOTES_PER_SITE = 50;
/** Trust order for conflicting facts (M06): owner_input > document > page. */
const PRIORITY = { owner_input: 3, document: 2 } as const;

export type RegisterResult = { ok: true; sourceId: Id<"sources"> } | { ok: false; error: string };

export const generateUploadUrl = orgMutation({
  args: {},
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

async function countKind(ctx: MutationCtx, siteId: Id<"sites">, pageType: string, max: number) {
  return (
    await ctx.db
      .query("sources")
      .withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("pageType", pageType))
      .take(max)
  ).length;
}

export const registerUpload = orgMutation({
  args: { siteId: v.id("sites"), storageId: v.id("_storage"), fileName: v.string() },
  handler: async (ctx, { siteId, storageId, fileName }): Promise<RegisterResult> => {
    const site = await getOwnSite(ctx, siteId);
    await claimUpload(ctx, ctx.org._id, storageId, "document");
    const scope = { siteId, orgId: ctx.org._id, plan: ctx.org.plan };
    const reject = async (error: string): Promise<RegisterResult> => {
      await deleteUpload(ctx, ctx.org._id, storageId);
      return { ok: false, error };
    };

    const name = fileName.trim().replace(/[\\/]+/g, "_").slice(0, 200) || "document";
    const meta = await ctx.db.system.get(storageId);
    if (!meta) return { ok: false, error: "Upload not found. Try again." };
    const maxBytes = await getSetting(ctx, "docs.maxBytes", scope);
    if (meta.size > maxBytes) return await reject(`Files must be under ${Math.round(maxBytes / 1048576)} MB.`);
    if (meta.size === 0) return await reject("This file is empty.");
    const allowed = (await getSetting(ctx, "docs.allowedTypes", scope)).split(",").map((s) => s.trim().toLowerCase());
    const ext = extensionOf(name);
    if (!allowed.includes(ext) && !(ext === "markdown" && allowed.includes("md"))) {
      return await reject(`.${ext || "?"} files aren't supported. Upload ${allowed.map((a) => a.toUpperCase()).join(", ")}.`);
    }
    if ((await countKind(ctx, siteId, "document", MAX_DOCS_PER_SITE)) >= MAX_DOCS_PER_SITE) {
      return await reject(`A site can have at most ${MAX_DOCS_PER_SITE} documents. Remove some first.`);
    }

    const now = Date.now();
    const sourceId = await ctx.db.insert("sources", {
      orgId: ctx.org._id,
      siteId,
      kind: "document",
      pageType: "document",
      priority: PRIORITY.document,
      status: "fetching",
      fileStorageId: storageId,
      fileName: name,
      title: name.replace(/\.[a-z0-9]{1,6}$/i, ""),
      createdAt: now,
      updatedAt: now,
    });
    const { workflowId } = await startWorkflow(
      ctx,
      internal.ingestion.docs.workflow.documentIngestion,
      { sourceId },
      {
        name: "documentIngestion",
        orgId: ctx.org._id,
        siteId: site._id,
        entity: { table: "sources", id: sourceId },
        stage: "queued",
        onComplete: internal.ingestion.docs.internal.onDocumentComplete,
        context: { sourceId },
      },
    );
    await ctx.db.patch(sourceId, { workflowId });
    await audit(ctx, "document.uploaded", "sources", sourceId, undefined, { fileName: name, bytes: meta.size });
    return { ok: true, sourceId };
  },
});

export const addOwnerNote = orgMutation({
  args: { siteId: v.id("sites"), title: v.optional(v.string()), text: v.string() },
  handler: async (ctx, { siteId, title, text }): Promise<Id<"sources">> => {
    await getOwnSite(ctx, siteId);
    const body = text.trim();
    if (body.length < 3) throw appError("INVALID_ARGUMENT", "Write a little more");
    if (body.length > MAX_NOTE_CHARS) throw appError("INVALID_ARGUMENT", `Notes can be at most ${MAX_NOTE_CHARS.toLocaleString()} characters`);
    if ((await countKind(ctx, siteId, "owner_note", MAX_NOTES_PER_SITE)) >= MAX_NOTES_PER_SITE) {
      throw appError("QUOTA_EXCEEDED", `At most ${MAX_NOTES_PER_SITE} notes per site`);
    }
    const name = title?.trim().slice(0, 120) || body.split("\n")[0].slice(0, 60);
    const now = Date.now();
    const sourceId = await ctx.db.insert("sources", {
      orgId: ctx.org._id,
      siteId,
      kind: "owner_input",
      pageType: "owner_note",
      priority: PRIORITY.owner_input,
      status: "fetching",
      fileName: name,
      title: name,
      noteText: body,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.ingestion.docs.parse.storeOwnerNote, { sourceId });
    await audit(ctx, "owner_note.added", "sources", sourceId, undefined, { title: name, chars: body.length });
    return sourceId;
  },
});

export const updateOwnerNote = orgMutation({
  args: { sourceId: v.id("sources"), title: v.optional(v.string()), text: v.string() },
  handler: async (ctx, { sourceId, title, text }) => {
    const s = await ctx.db.get(sourceId);
    assertSameOrg(ctx, s);
    if (s.kind !== "owner_input") throw appError("INVALID_ARGUMENT", "Not a note");
    const body = text.trim();
    if (body.length < 3 || body.length > MAX_NOTE_CHARS) throw appError("INVALID_ARGUMENT", `Notes must be 3–${MAX_NOTE_CHARS.toLocaleString()} characters`);
    const name = title?.trim().slice(0, 120) || s.fileName;
    if (body === s.noteText && name === s.fileName) return;
    await ctx.db.patch(sourceId, { noteText: body, fileName: name, title: name, status: "fetching", updatedAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.ingestion.docs.parse.storeOwnerNote, { sourceId });
    await audit(ctx, "owner_note.updated", "sources", sourceId, { text: s.noteText }, { text: body });
  },
});

/**
 * Remove a document or note: stops its processing, deletes the file and Markdown, and schedules
 * the removal of its chunks, summary and facts (M06.10 `brain.cleanup.removeSource`).
 */
export const remove = orgMutation({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const s = await ctx.db.get(sourceId);
    assertSameOrg(ctx, s);
    if (s.kind === "page") throw appError("INVALID_ARGUMENT", "Website pages are managed by reading the site");
    const run = await runForEntity(ctx, "sources", sourceId);
    if (run?.status === "running" && run.workflowId) await workflow.cancel(ctx, run.workflowId as WorkflowId);
    if (s.fileStorageId) await deleteUpload(ctx, ctx.org._id, s.fileStorageId);
    if (s.markdownStorageId) await ctx.storage.delete(s.markdownStorageId);
    await ctx.db.delete(sourceId);
    await ctx.scheduler.runAfter(0, internal.brain.cleanup.removeSource, { siteId: s.siteId, sourceId });
    await audit(ctx, s.kind === "document" ? "document.removed" : "owner_note.removed", "sources", sourceId, { fileName: s.fileName }, undefined);
  },
});

function docRow(s: Doc<"sources">) {
  return {
    id: s._id,
    kind: s.kind,
    title: s.title ?? s.fileName ?? "Untitled",
    fileName: s.fileName ?? null,
    status: s.status,
    error: s.lastError ?? null,
    bytes: s.docMeta?.bytes ?? null,
    pages: s.docMeta?.pages ?? null,
    parser: s.docMeta?.parser ?? null,
    wordCount: s.wordCount ?? null,
    noteText: s.kind === "owner_input" ? (s.noteText ?? "") : null,
    createdAt: s.createdAt,
  };
}

/** Documents and owner notes of a site, newest first, with live processing stage. */
export const list = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    await getOwnSite(ctx, siteId);
    const [docs, notes] = await Promise.all(
      ["document", "owner_note"].map((t) =>
        ctx.db
          .query("sources")
          .withIndex("by_site_type", (q) => q.eq("siteId", siteId).eq("pageType", t))
          .take(t === "document" ? MAX_DOCS_PER_SITE : MAX_NOTES_PER_SITE),
      ),
    );
    const withStage = await Promise.all(
      docs.map(async (s) => {
        const run = s.status === "fetching" ? await runForEntity(ctx, "sources", s._id) : null;
        return { ...docRow(s), stage: run?.status === "running" ? run.stage : null };
      }),
    );
    return {
      documents: withStage.sort((a, b) => b.createdAt - a.createdAt),
      notes: notes.map((n) => ({ ...docRow(n), stage: null })).sort((a, b) => b.createdAt - a.createdAt),
    };
  },
});
