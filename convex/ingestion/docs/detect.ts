/**
 * M05 pure helpers: file type by magic bytes, Markdown normalisation for converted Office files,
 * scanned/complex PDF detection, large-table trimming, titles. No Node APIs (tests run anywhere).
 */

export const DOC_TYPES = ["pdf", "docx", "pptx", "xlsx", "csv", "txt", "md"] as const;
export type DocType = (typeof DOC_TYPES)[number];

export type Detected = { ok: true; type: DocType; mimeType: string } | { ok: false; reason: string };

const MIME: Record<DocType, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
};

const startsWith = (b: Uint8Array, sig: number[]) => sig.every((x, i) => b[i] === x);

/** ASCII search in bytes (ZIP central-directory file names are stored uncompressed). */
function containsAscii(b: Uint8Array, needle: string): boolean {
  const n = Array.from(needle, (c) => c.charCodeAt(0));
  outer: for (let i = 0; i <= b.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) if (b[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
}

export function extensionOf(fileName: string): string {
  const m = fileName.toLowerCase().match(/\.([a-z0-9]{1,6})$/);
  return m ? m[1] : "";
}

/** Looks like text: no NUL bytes and mostly printable in the first 8 KB. */
function looksLikeText(b: Uint8Array): boolean {
  const sample = b.subarray(0, 8192);
  if (sample.length === 0) return false;
  let control = 0;
  for (const c of sample) {
    if (c === 0) return false;
    if (c < 9 || (c > 13 && c < 32)) control++;
  }
  return control / sample.length < 0.01;
}

/**
 * The real type from the bytes; the file name only chooses between text flavours. A renamed
 * executable (or anything else unknown) is rejected whatever its extension says.
 */
export function detectDocType(bytes: Uint8Array, fileName: string): Detected {
  const ext = extensionOf(fileName);
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { ok: true, type: "pdf", mimeType: MIME.pdf }; // %PDF-
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    // ZIP: Office Open XML is told apart by its part names, which sit in the central directory
    // at the end (and in the first local header at the start): search those, not 50 MB.
    const head = bytes.subarray(0, 64 * 1024);
    const tail = bytes.subarray(Math.max(0, bytes.length - 1024 * 1024));
    const has = (name: string) => containsAscii(head, name) || containsAscii(tail, name);
    if (has("word/document.xml")) return { ok: true, type: "docx", mimeType: MIME.docx };
    if (has("ppt/presentation.xml")) return { ok: true, type: "pptx", mimeType: MIME.pptx };
    if (has("xl/workbook.xml")) return { ok: true, type: "xlsx", mimeType: MIME.xlsx };
    return { ok: false, reason: "This ZIP file isn't a Word, PowerPoint or Excel document." };
  }
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return { ok: false, reason: "Old Office formats (.doc, .xls, .ppt) aren't supported. Save it as .docx, .xlsx or .pptx and upload again." };
  }
  if (startsWith(bytes, [0x4d, 0x5a]) || startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return { ok: false, reason: "Programs can't be uploaded. Upload a document (PDF, Word, PowerPoint, Excel, CSV or text)." };
  }
  if (looksLikeText(bytes)) {
    if (ext === "csv") return { ok: true, type: "csv", mimeType: MIME.csv };
    if (ext === "md" || ext === "markdown") return { ok: true, type: "md", mimeType: MIME.md };
    if (ext === "txt" || ext === "text" || ext === "") return { ok: true, type: "txt", mimeType: MIME.txt };
    return { ok: false, reason: `.${ext} files aren't supported. Upload PDF, Word, PowerPoint, Excel, CSV, Markdown or plain text.` };
  }
  return { ok: false, reason: `This file type isn't supported${ext ? ` (.${ext})` : ""}. Upload PDF, Word, PowerPoint, Excel, CSV, Markdown or plain text.` };
}

/** Text from bytes: UTF-8 (BOM stripped), falling back to Latin-1 for old Windows exports. */
export function decodeText(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("latin1").decode(bytes);
  }
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/**
 * Clean up officeparser's Markdown: drop the metadata front matter and heading ids, unescape
 * "\$", turn each slide's bold first line into "## Slide N: title" (PPTX), collapse blank runs.
 */
export function normaliseOfficeMarkdown(md: string, type: DocType): string {
  let out = md.replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
  out = out.replace(/^(#{1,6} .*?)[ \t]*\{#[^}]*\}[ \t]*$/gm, "$1").replace(/\\\$/g, "$");
  if (type === "pptx") {
    const slides = out.split(/\n-{3,}\n/).map((s) => s.trim()).filter(Boolean);
    out = slides
      .map((slide, i) => {
        const lines = slide.split("\n");
        const title = lines[0].match(/^\*\*(.+?)\*\*$/)?.[1] ?? lines[0].match(/^#{1,6}\s+(.+)$/)?.[1];
        return title ? `## Slide ${i + 1}: ${title}\n${lines.slice(1).join("\n")}` : `## Slide ${i + 1}\n\n${slide}`;
      })
      .join("\n\n");
  } else if (type === "xlsx") {
    // Sheets are separated by thematic breaks; keep them as sections.
    out = out
      .split(/\n-{3,}\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s, i) => `## Sheet ${i + 1}\n\n${s}`)
      .join("\n\n");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Keep at most `maxRows` data rows per Markdown table. Returns the trimmed Markdown and the
 * dropped rows (with their header) for an optional summary.
 */
export function trimLargeTables(md: string, maxRows: number): { markdown: string; dropped: Array<{ header: string; rows: string[] }> } {
  const lines = md.split("\n");
  const out: string[] = [];
  const dropped: Array<{ header: string; rows: string[] }> = [];
  for (let i = 0; i < lines.length; ) {
    const isTable = lines[i].startsWith("|") && /^\|\s*:?-{3,}/.test(lines[i + 1] ?? "");
    if (!isTable) {
      out.push(lines[i++]);
      continue;
    }
    const header = lines[i];
    out.push(lines[i], lines[i + 1]);
    i += 2;
    const rows: string[] = [];
    while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
    out.push(...rows.slice(0, maxRows));
    if (rows.length > maxRows) {
      const rest = rows.slice(maxRows);
      dropped.push({ header, rows: rest });
      out.push("", `*(${rest.length} more rows not shown)*`);
    }
  }
  return { markdown: out.join("\n"), dropped };
}

/**
 * A PDF's text layer is unusable when most pages carry almost no text (scanned), or when it's
 * mostly very short lines (tables, columns, brochures): both go to Claude transcription.
 */
export function pdfNeedsTranscription(pages: string[], scannedCharsPerPage: number): { transcribe: boolean; reason?: "scanned" | "complex_layout" } {
  if (pages.length === 0) return { transcribe: true, reason: "scanned" };
  const counts = pages.map((p) => p.replace(/\s+/g, "").length).sort((a, b) => a - b);
  const median = counts[Math.floor(counts.length / 2)];
  if (median < scannedCharsPerPage) return { transcribe: true, reason: "scanned" };
  const lines = pages.flatMap((p) => p.split("\n").map((l) => l.trim()).filter(Boolean));
  const short = lines.filter((l) => l.length < 25).length;
  if (lines.length >= 40 && short / lines.length > 0.6) return { transcribe: true, reason: "complex_layout" };
  return { transcribe: false };
}

/** Plain PDF text pages → Markdown paragraphs (soft line breaks joined). */
export function pdfTextToMarkdown(pages: string[]): string {
  return pages
    .map((p) =>
      p
        .replace(/\r\n?/g, "\n")
        .replace(/-\n(?=[a-z])/g, "") // hyphenated line breaks
        .split(/\n{2,}/)
        .map((para) => para.replace(/\s*\n\s*/g, " ").trim())
        .filter(Boolean)
        .join("\n\n"),
    )
    .filter(Boolean)
    .join("\n\n");
}

/** First Markdown H1 (or H2), else the file name without extension. */
export function titleFrom(markdown: string, fileName: string): string {
  const h = markdown.match(/^#{1,2}\s+(.+)$/m)?.[1]?.trim();
  if (h && h.length <= 200 && !/^(Slide|Sheet) \d+$/.test(h)) return h.replace(/^Slide \d+:\s*/, "");
  return fileName.replace(/\.[a-z0-9]{1,6}$/i, "").replace(/[_-]+/g, " ").trim() || fileName;
}
