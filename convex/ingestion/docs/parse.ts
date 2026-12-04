"use node";

import { v } from "convex/values";
import { OfficeConverter } from "officeparser";
import { PDFDocument } from "pdf-lib";
import { extractText, getDocumentProxy } from "unpdf";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { internalAction } from "../../_generated/server";
import { runAi } from "../../ai/gateway";
import { pdfTranscribePrompt } from "../../ai/prompts/pdfTranscribe";
import { sheetSummaryPrompt } from "../../ai/prompts/sheetSummary";
import { appError, isAppError } from "../../lib/errors";
import { contentHashOf, detectLanguage } from "../../lib/node/htmlExtract";
import { getText, putText } from "../../lib/storage";
import { retryable } from "../../pools";
import { markdownHeadings, markdownText } from "../web/router";
import {
  decodeText,
  detectDocType,
  normaliseOfficeMarkdown,
  pdfNeedsTranscription,
  pdfTextToMarkdown,
  titleFrom,
  trimLargeTables,
  type DocType,
} from "./detect";
import type { DocContext } from "./internal";

/**
 * M05.2–M05.5 parsers. `parse` detects the real type (magic bytes) and converts directly when it
 * can; PDFs without a usable text layer come back as parts for `transcribePart` (Claude, M01
 * `pdf_transcribe`), joined by `finalize`. Results are saved as Markdown in storage.
 */

/** Attachments go to Claude base64-encoded; the gateway allows 32 MB in total. */
const MAX_PART_BYTES = 24 * 1024 * 1024;
const MAX_SUMMARISED_TABLES = 3;
const MAX_SUMMARY_CHARS = 60_000;

type Meta = { mimeType: string; bytes: number; pages?: number; parser: string; parts?: number };
export type PdfPart = { storageId: Id<"_storage">; firstPage: number; lastPage: number };
export type ParseResult =
  | { kind: "done" }
  | { kind: "rejected"; reason: string }
  | { kind: "transcribe"; parts: PdfPart[]; meta: Meta; reason: string };

async function loadContext(ctx: ActionCtx, sourceId: Id<"sources">): Promise<DocContext> {
  const dc: DocContext | null = await ctx.runQuery(internal.ingestion.docs.internal.getDocContext, { sourceId });
  if (!dc) throw appError("NOT_FOUND", "Document was deleted");
  return dc;
}

async function saveMarkdown(ctx: ActionCtx, dc: DocContext, markdown: string, meta: Meta | undefined) {
  const text = markdownText(markdown);
  if (!text) throw appError("PARSE_FAILED", "We couldn't find any text in this document.");
  const markdownStorageId = await putText(ctx, markdown, "text/markdown;charset=utf-8");
  await ctx.runMutation(internal.ingestion.docs.internal.saveDocument, {
    sourceId: dc.sourceId,
    markdownStorageId,
    title: titleFrom(markdown, dc.fileName),
    headings: markdownHeadings(markdown),
    wordCount: text.split(/\s+/).filter(Boolean).length,
    language: detectLanguage(text),
    contentHash: contentHashOf(text),
    docMeta: meta,
  });
}

/** officeparser → Markdown (images dropped: they'd be name-only references). */
async function officeToMarkdown(bytes: Buffer, type: DocType): Promise<string> {
  let md: string;
  try {
    const out = await OfficeConverter.convert(bytes, "md", { parseConfig: { fileType: type, extractAttachments: false } } as never);
    md = String((out as { value: unknown }).value ?? "");
  } catch (e) {
    throw appError("PARSE_FAILED", `This file couldn't be read (${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}). Is it damaged or password-protected?`);
  }
  return normaliseOfficeMarkdown(md, type)
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/!\[[^\]]*\]\((?!https?:)[^)]*\)/g, "");
}

/** Keep the first rows of big tables; summarise the rest with Haiku when available. */
async function withSheetSummaries(ctx: ActionCtx, dc: DocContext, markdown: string): Promise<string> {
  const { markdown: trimmed, dropped } = trimLargeTables(markdown, dc.settings.sheetMaxRows);
  if (dropped.length === 0) return trimmed;
  const summaries: string[] = [];
  for (const table of dropped.slice(0, MAX_SUMMARISED_TABLES)) {
    let rows = table.rows;
    while (rows.join("\n").length > MAX_SUMMARY_CHARS) rows = rows.slice(0, Math.floor(rows.length / 2));
    try {
      const { output } = await runAi(ctx, {
        prompt: sheetSummaryPrompt,
        vars: { fileName: dc.fileName, header: table.header, rows, totalRows: dc.settings.sheetMaxRows + table.rows.length },
        context: { orgId: dc.orgId, siteId: dc.siteId },
      });
      summaries.push(`**Columns ${table.header}: the other ${table.rows.length} rows**\n\n${output.trim()}`);
    } catch (e) {
      // No summary is fine: the first rows are kept and the note says how many were left out.
      if (!isAppError(e)) throw e;
    }
  }
  return summaries.length ? `${trimmed}\n\n## Rows not shown above\n\n${summaries.join("\n\n")}` : trimmed;
}

/** Split a PDF into parts of ≤ `pagesPerPart` pages and ≤ MAX_PART_BYTES each (halving as needed). */
async function splitPdf(ctx: ActionCtx, src: PDFDocument, pagesPerPart: number): Promise<PdfPart[]> {
  const total = src.getPageCount();
  const parts: PdfPart[] = [];
  const build = async (from: number, to: number): Promise<void> => {
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src, Array.from({ length: to - from + 1 }, (_, i) => from + i));
    for (const p of pages) doc.addPage(p);
    const bytes = await doc.save();
    if (bytes.length > MAX_PART_BYTES) {
      if (from === to) throw appError("PARSE_FAILED", `Page ${from + 1} is too large to transcribe (over ${MAX_PART_BYTES / 1048576} MB).`);
      const mid = Math.floor((from + to) / 2);
      await build(from, mid);
      await build(mid + 1, to);
      return;
    }
    const storageId = await ctx.storage.store(new Blob([new Uint8Array(bytes)], { type: "application/pdf" }));
    parts.push({ storageId, firstPage: from + 1, lastPage: to + 1 });
  };
  for (let start = 0; start < total; start += pagesPerPart) await build(start, Math.min(total, start + pagesPerPart) - 1);
  return parts;
}

async function parsePdf(ctx: ActionCtx, dc: DocContext, bytes: Buffer, meta: Meta): Promise<ParseResult> {
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    pages = (await extractText(pdf, { mergePages: false })).text as string[];
  } catch (e) {
    if (e instanceof Error && /password/i.test(`${e.name} ${e.message}`)) {
      throw appError("PARSE_FAILED", "This PDF is password-protected. Upload an unlocked copy.");
    }
    throw appError("PARSE_FAILED", "This PDF couldn't be opened. It may be damaged; try re-saving it.");
  }
  const check = pdfNeedsTranscription(pages, dc.settings.scannedCharsPerPage);
  if (!check.transcribe) {
    await saveMarkdown(ctx, dc, pdfTextToMarkdown(pages), { ...meta, pages: pages.length, parser: "unpdf" });
    return { kind: "done" };
  }
  let src: PDFDocument;
  try {
    src = await PDFDocument.load(bytes);
  } catch {
    throw appError("PARSE_FAILED", "This PDF is password-protected or damaged. Upload an unlocked copy.");
  }
  const parts = await splitPdf(ctx, src, Math.max(1, dc.settings.pdfPartPages));
  return { kind: "transcribe", parts, meta: { ...meta, pages: src.getPageCount(), parser: "claude_pdf", parts: parts.length }, reason: check.reason! };
}

export const parse = internalAction({
  args: { sourceId: v.id("sources") },
  handler: retryable(async (ctx, { sourceId }: { sourceId: Id<"sources"> }): Promise<ParseResult> => {
    const dc = await loadContext(ctx, sourceId);
    if (!dc.fileStorageId) throw appError("NOT_FOUND", "The uploaded file is missing");
    const blob = await ctx.storage.get(dc.fileStorageId);
    if (!blob) throw appError("NOT_FOUND", "The uploaded file is missing");
    const bytes = Buffer.from(await blob.arrayBuffer());

    const detected = detectDocType(bytes, dc.fileName);
    if (!detected.ok) {
      await ctx.runMutation(internal.ingestion.docs.internal.markDocFailed, {
        sourceId,
        error: detected.reason,
        docMeta: { mimeType: blob.type || "application/octet-stream", bytes: bytes.length, parser: "rejected" },
      });
      return { kind: "rejected", reason: detected.reason };
    }
    const meta: Meta = { mimeType: detected.mimeType, bytes: bytes.length, parser: "" };
    switch (detected.type) {
      case "pdf":
        return await parsePdf(ctx, dc, bytes, meta);
      case "docx":
      case "pptx":
        await saveMarkdown(ctx, dc, await officeToMarkdown(bytes, detected.type), { ...meta, parser: "officeparser" });
        return { kind: "done" };
      case "xlsx":
      case "csv":
        await saveMarkdown(ctx, dc, await withSheetSummaries(ctx, dc, await officeToMarkdown(bytes, detected.type)), { ...meta, parser: "officeparser" });
        return { kind: "done" };
      case "txt":
      case "md": {
        const text = decodeText(bytes).trim();
        await saveMarkdown(ctx, dc, text, { ...meta, parser: "text" });
        return { kind: "done" };
      }
    }
  }),
});

/** Claude transcription of one PDF part → Markdown in storage. */
export const transcribePart = internalAction({
  args: { sourceId: v.id("sources"), storageId: v.id("_storage"), part: v.number(), parts: v.number(), firstPage: v.number(), lastPage: v.number() },
  handler: retryable(
    async (
      ctx,
      a: { sourceId: Id<"sources">; storageId: Id<"_storage">; part: number; parts: number; firstPage: number; lastPage: number },
    ): Promise<Id<"_storage">> => {
      const dc = await loadContext(ctx, a.sourceId);
      const blob = await ctx.storage.get(a.storageId);
      if (!blob) throw appError("NOT_FOUND", "PDF part is missing");
      const dataUrl = `data:application/pdf;base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
      const { output } = await runAi(ctx, {
        prompt: pdfTranscribePrompt,
        vars: { fileName: dc.fileName, part: a.part, parts: a.parts, firstPage: a.firstPage, lastPage: a.lastPage },
        attachments: [{ kind: "pdf", dataUrl }],
        context: { orgId: dc.orgId, siteId: dc.siteId },
      });
      return await putText(ctx, output.trim(), "text/markdown;charset=utf-8");
    },
  ),
});

/** Join transcribed parts in order, save, and delete the temporary part files. */
export const finalize = internalAction({
  args: {
    sourceId: v.id("sources"),
    partMarkdownIds: v.array(v.id("_storage")),
    partPdfIds: v.array(v.id("_storage")),
    meta: v.object({ mimeType: v.string(), bytes: v.number(), pages: v.optional(v.number()), parser: v.string(), parts: v.optional(v.number()) }),
  },
  handler: retryable(
    async (ctx, a: { sourceId: Id<"sources">; partMarkdownIds: Id<"_storage">[]; partPdfIds: Id<"_storage">[]; meta: Meta }): Promise<void> => {
      const dc = await loadContext(ctx, a.sourceId);
      const texts: string[] = [];
      for (const id of a.partMarkdownIds) texts.push(await getText(ctx, id));
      await saveMarkdown(ctx, dc, texts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim(), a.meta);
      for (const id of [...a.partMarkdownIds, ...a.partPdfIds]) await ctx.storage.delete(id).catch(() => undefined);
    },
  ),
});

/** M05.5: an owner note becomes Markdown in storage, like any other source. */
export const storeOwnerNote = internalAction({
  args: { sourceId: v.id("sources") },
  handler: retryable(async (ctx, { sourceId }: { sourceId: Id<"sources"> }): Promise<void> => {
    const dc = await loadContext(ctx, sourceId);
    if (dc.noteText === null) return;
    // A note's title is kept in fileName (titleFrom falls back to it when the note has no heading).
    await saveMarkdown(ctx, dc, dc.noteText.trim(), undefined);
  }),
});
