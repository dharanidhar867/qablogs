import { describe, expect, test } from "vitest";
import {
  decodeText,
  detectDocType,
  normaliseOfficeMarkdown,
  pdfNeedsTranscription,
  pdfTextToMarkdown,
  titleFrom,
  trimLargeTables,
} from "./detect";

const bytes = (s: string | number[]) => (typeof s === "string" ? new TextEncoder().encode(s) : new Uint8Array(s));
const zipWith = (name: string) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...bytes(`....${name}....`)]);

describe("type detection by magic bytes", () => {
  test("real types, whatever the name", () => {
    expect(detectDocType(bytes("%PDF-1.7\n..."), "brochure.pdf")).toMatchObject({ ok: true, type: "pdf" });
    expect(detectDocType(bytes("%PDF-1.4"), "no-extension")).toMatchObject({ ok: true, type: "pdf" });
    expect(detectDocType(zipWith("word/document.xml"), "prices.docx")).toMatchObject({ ok: true, type: "docx" });
    expect(detectDocType(zipWith("ppt/presentation.xml"), "deck.pptx")).toMatchObject({ ok: true, type: "pptx" });
    expect(detectDocType(zipWith("xl/workbook.xml"), "sheet.xlsx")).toMatchObject({ ok: true, type: "xlsx" });
  });
  test("a renamed program or a random archive is rejected", () => {
    expect(detectDocType(bytes([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0]), "brochure.pdf")).toMatchObject({ ok: false, reason: expect.stringMatching(/Programs/) });
    expect(detectDocType(zipWith("payload/evil.js"), "file.docx")).toMatchObject({ ok: false });
    expect(detectDocType(bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), "old.doc")).toMatchObject({ ok: false, reason: expect.stringMatching(/\.docx/) });
    expect(detectDocType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), "photo.png")).toMatchObject({ ok: false });
  });
  test("text files: the extension picks the flavour", () => {
    expect(detectDocType(bytes("name,price\nA,1\n"), "list.csv")).toMatchObject({ ok: true, type: "csv" });
    expect(detectDocType(bytes("# Notes\n"), "notes.md")).toMatchObject({ ok: true, type: "md" });
    expect(detectDocType(bytes("hello"), "readme.txt")).toMatchObject({ ok: true, type: "txt" });
    expect(detectDocType(bytes("<html></html>"), "page.html")).toMatchObject({ ok: false });
  });
  test("decoding: BOM stripped, Latin-1 fallback, CRLF normalised", () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("a\r\nb")]))).toBe("a\nb");
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe("café");
  });
});

describe("Markdown normalisation", () => {
  test("front matter, heading ids and escaped dollars", () => {
    const md = "---\ncreated: x\n---\n\n# Price list {#price-list}\n\nFrom \\$99.\n\n\n\n## Prices {#prices}\n";
    expect(normaliseOfficeMarkdown(md, "docx")).toBe("# Price list\n\nFrom $99.\n\n## Prices");
  });
  test("slides get headings; sheets become sections", () => {
    const pptx = "---\na: b\n---\n\n---\n\n**Welcome**\n\nWe fix drains.\n\n---\n\n**Prices**\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
    expect(normaliseOfficeMarkdown(pptx, "pptx")).toBe("## Slide 1: Welcome\n\nWe fix drains.\n\n## Slide 2: Prices\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    const xlsx = "---\na: b\n---\n\n---\n\n| x |\n| --- |\n| 1 |\n\n---\n\n| y |\n| --- |\n| 2 |";
    expect(normaliseOfficeMarkdown(xlsx, "xlsx")).toBe("## Sheet 1\n\n| x |\n| --- |\n| 1 |\n\n## Sheet 2\n\n| y |\n| --- |\n| 2 |");
  });
  test("large tables keep their first rows", () => {
    const rows = Array.from({ length: 5 }, (_, i) => `| item ${i} | ${i} |`);
    const md = `Intro\n\n| Item | Price |\n| --- | --- |\n${rows.join("\n")}\n\nAfter`;
    const { markdown, dropped } = trimLargeTables(md, 3);
    expect(markdown).toContain("| item 2 | 2 |");
    expect(markdown).not.toContain("| item 3 |");
    expect(markdown).toContain("*(2 more rows not shown)*");
    expect(markdown).toContain("After");
    expect(dropped).toEqual([{ header: "| Item | Price |", rows: ["| item 3 | 3 |", "| item 4 | 4 |"] }]);
    expect(trimLargeTables(md, 10).dropped).toEqual([]);
  });
});

describe("PDF heuristics", () => {
  const prose = "We are a family-owned plumbing company serving Austin since 2008. ".repeat(8);
  test("scanned: almost no text on most pages", () => {
    expect(pdfNeedsTranscription(["", " ", "12"], 100)).toEqual({ transcribe: true, reason: "scanned" });
    expect(pdfNeedsTranscription([], 100)).toEqual({ transcribe: true, reason: "scanned" });
  });
  test("complex layout: mostly short lines (tables, columns)", () => {
    const table = Array.from({ length: 60 }, (_, i) => (i % 2 ? `$${i}9` : `Item ${i}`)).join("\n");
    expect(pdfNeedsTranscription([table, table], 100)).toEqual({ transcribe: true, reason: "complex_layout" });
  });
  test("normal prose stays on the free path", () => {
    expect(pdfNeedsTranscription([prose, prose, prose], 100)).toEqual({ transcribe: false });
  });
  test("text pages → paragraphs, hyphenation joined", () => {
    expect(pdfTextToMarkdown(["Line one\ncontinues here.\n\nSecond para-\ngraph.", ""])).toBe("Line one continues here.\n\nSecond paragraph.");
  });
  test("titles", () => {
    expect(titleFrom("# Price list 2026\n\ntext", "x.pdf")).toBe("Price list 2026");
    expect(titleFrom("## Slide 1: Welcome to Acme\n", "deck.pptx")).toBe("Welcome to Acme");
    expect(titleFrom("## Sheet 1\n\n| a |", "price_list-2026.xlsx")).toBe("price list 2026");
    expect(titleFrom("no heading", "Brochure.pdf")).toBe("Brochure");
  });
});
