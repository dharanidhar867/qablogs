// @vitest-environment node
import { OfficeConverter } from "officeparser";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { expectAppError, newTest, seedOrg, type T } from "../../test.helpers";

/**
 * M05 end to end with real parsers (officeparser, unpdf, pdf-lib) and the real workflow; the
 * LLM API is mocked where a test needs it.
 */

const llmCalls: Array<{ body: Record<string, unknown> }> = [];
let llmReply = "";

beforeEach(() => {
  llmCalls.length = 0;
  delete process.env.CONCENTRATE_API_KEY;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    llmCalls.push({ body: JSON.parse(String(init.body)) });
    return new Response(
      JSON.stringify({
        id: "resp_1",
        model: "anthropic/claude-haiku-5-5",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: llmReply }] }],
        usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 800, output_tokens_details: { reasoning_tokens: 0 } },
        cost: { total: 0.0123, byok: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.CONCENTRATE_API_KEY;
});

async function setup(t: T) {
  const owner = await seedOrg(t, "acme");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "US" } });
  return { owner, siteId };
}

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);
const store = (t: T, data: Uint8Array, type = "application/octet-stream") => t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(data)], { type })));
const getSource = (t: T, id: Id<"sources">) => t.run(async (ctx) => (await ctx.db.get(id))!);
const markdownOf = (t: T, id: Id<"sources">) =>
  t.run(async (ctx) => {
    const s = (await ctx.db.get(id))!;
    return await (await ctx.storage.get(s.markdownStorageId!))!.text();
  });

async function officeFile(md: string, fmt: "docx" | "pptx" | "xlsx"): Promise<Uint8Array> {
  const out = await OfficeConverter.convert(Buffer.from(md), fmt, { parseConfig: { fileType: "md" } } as never);
  return new Uint8Array((out as unknown as { value: ArrayBuffer }).value);
}

async function textPdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([600, 800]);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 760 - i * 16, size: 11, font }));
  }
  return await doc.save();
}

async function upload(t: T, as: Awaited<ReturnType<typeof seedOrg>>["as"], siteId: Id<"sites">, data: Uint8Array, fileName: string) {
  const storageId = await store(t, data);
  return { storageId, result: await as.mutation(api.ingestion.docs.public.registerUpload, { siteId, storageId, fileName }) };
}

const PROSE = "We are a family-owned plumbing company in Austin, serving homes since 2008 with upfront prices.";

describe("document ingestion", () => {
  test("a text-layer PDF is parsed with no LLM call", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const pdf = await textPdf([Array(12).fill(PROSE), Array(12).fill(PROSE)]);
    const { result } = await upload(t, owner.as, siteId, pdf, "About us.pdf");
    expect(result.ok).toBe(true);
    const sourceId = (result as { sourceId: Id<"sources"> }).sourceId;
    await drain(t);
    const s = await getSource(t, sourceId);
    expect(s).toMatchObject({ status: "fetched", kind: "document", pageType: "document", priority: 2, docMeta: { parser: "unpdf", pages: 2, mimeType: "application/pdf" } });
    expect(await markdownOf(t, sourceId)).toContain("family-owned plumbing company");
    expect(llmCalls).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("aiRuns").collect())).toHaveLength(0);
  });

  test("a scanned PDF is transcribed by Claude, tables kept, cost logged", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    process.env.CONCENTRATE_API_KEY = "sk-test";
    // Non-streaming route for the test (the default streams).
    await t.run((ctx) =>
      ctx.db.insert("modelRoutes", {
        task: "pdf_transcribe",
        tier: "any",
        model: "claude-haiku-5-5",
        effort: "low",
        maxOutputTokens: 64_000,
        mode: "sync",
        providers: ["anthropic"],
        fallbackModels: [],
        timeoutMs: 120_000,
        enabled: true,
        updatedAt: Date.now(),
      }),
    );
    llmReply = "# Service menu\n\n| Service | Price |\n| --- | --- |\n| Drain cleaning | $129 |\n| Water heater | $899 |";
    const blank = await PDFDocument.create();
    for (let i = 0; i < 3; i++) blank.addPage([600, 800]);
    const { result } = await upload(t, owner.as, siteId, await blank.save(), "menu-scan.pdf");
    const sourceId = (result as { sourceId: Id<"sources"> }).sourceId;
    await drain(t);

    const s = await getSource(t, sourceId);
    expect(s).toMatchObject({ status: "fetched", title: "Service menu", docMeta: { parser: "claude_pdf", pages: 3, parts: 1 } });
    expect(await markdownOf(t, sourceId)).toContain("| Drain cleaning | $129 |");
    expect(llmCalls).toHaveLength(1);
    const content = (llmCalls[0].body.input as Array<{ content: Array<{ type: string; file_data?: string }> }>).flatMap((m) => m.content);
    expect(content.some((c) => c.type === "input_file" && c.file_data?.startsWith("data:application/pdf;base64,"))).toBe(true);
    const runs = await t.run((ctx) => ctx.db.query("aiRuns").collect());
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ task: "pdf_transcribe", costUsd: 0.0123, outcome: "ok", siteId });
  });

  test("without an LLM a scanned PDF fails with a clear message", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const blank = await PDFDocument.create();
    blank.addPage([600, 800]);
    const { result } = await upload(t, owner.as, siteId, await blank.save(), "scan.pdf");
    await drain(t);
    const s = await getSource(t, (result as { sourceId: Id<"sources"> }).sourceId);
    expect(s.status).toBe("fetch_failed");
    expect(s.lastError).toMatch(/AI transcription/);
  });

  test("a DOCX price list becomes Markdown with its table", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const docx = await officeFile(`# Price list 2026\n\n${PROSE}\n\n| Job | Price |\n|---|---|\n| Sink drain | $129 |\n| Main line | $349 |\n`, "docx");
    const { result } = await upload(t, owner.as, siteId, docx, "prices.docx");
    const sourceId = (result as { sourceId: Id<"sources"> }).sourceId;
    await drain(t);
    expect(await getSource(t, sourceId)).toMatchObject({ status: "fetched", title: "Price list 2026", docMeta: { parser: "officeparser" } });
    const md = await markdownOf(t, sourceId);
    expect(md).toContain("| Sink drain | $129 |");
    expect(md).not.toMatch(/\{#|created:/);
  });

  test("PPTX slides and a large spreadsheet (first rows kept)", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "docs.sheetMaxRows", value: 5, updatedAt: Date.now() }));
    const pptx = await officeFile(`# Welcome to Acme\n\n${PROSE}\n\n# Our services\n\n- Drains\n- Water heaters\n`, "pptx");
    const rows = Array.from({ length: 8 }, (_, i) => `| Part ${i} | ${i * 10} |`).join("\n");
    const xlsx = await officeFile(`| Part | Price |\n|---|---|\n${rows}\n`, "xlsx");
    const p = (await upload(t, owner.as, siteId, pptx, "deck.pptx")).result as { sourceId: Id<"sources"> };
    const x = (await upload(t, owner.as, siteId, xlsx, "parts.xlsx")).result as { sourceId: Id<"sources"> };
    await drain(t);
    const deck = await markdownOf(t, p.sourceId);
    expect(deck).toMatch(/## Slide 1: Welcome to Acme/);
    expect(deck).toMatch(/Water heaters/);
    const sheet = await markdownOf(t, x.sourceId);
    expect(sheet).toContain("| Part 4 | 40 |");
    expect(sheet).not.toContain("| Part 5 |");
    expect(sheet).toContain("3 more rows not shown");
  });

  test("a renamed program is rejected; unsupported or oversize uploads are refused and deleted", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, ...new Array(200).fill(7)]);
    const renamed = (await upload(t, owner.as, siteId, exe, "brochure.pdf")).result as { sourceId: Id<"sources"> };
    await drain(t);
    const s = await getSource(t, renamed.sourceId);
    expect(s.status).toBe("fetch_failed");
    expect(s.lastError).toMatch(/Programs can't be uploaded/);

    const bad = await upload(t, owner.as, siteId, exe, "setup.exe");
    expect(bad.result).toEqual({ ok: false, error: expect.stringMatching(/\.exe files aren't supported/) });
    expect(await t.run((ctx) => ctx.db.system.get(bad.storageId))).toBeNull();

    await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "docs.maxBytes", value: 100, updatedAt: Date.now() }));
    const big = await upload(t, owner.as, siteId, new Uint8Array(500).fill(65), "notes.txt");
    expect(big.result).toEqual({ ok: false, error: expect.stringMatching(/under/) });
    expect(await t.run((ctx) => ctx.db.system.get(big.storageId))).toBeNull();
  });

  test("owner notes: add, edit, list, remove (with its files)", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const noteId = await owner.as.mutation(api.ingestion.docs.public.addOwnerNote, { siteId, title: "Opening hours", text: "We open 7am–7pm every day, including holidays." });
    await drain(t);
    expect(await getSource(t, noteId)).toMatchObject({ status: "fetched", kind: "owner_input", priority: 3, title: "Opening hours" });
    await owner.as.mutation(api.ingestion.docs.public.updateOwnerNote, { sourceId: noteId, text: "We open 6am–8pm every day." });
    await drain(t);
    expect(await markdownOf(t, noteId)).toBe("We open 6am–8pm every day.");

    const docx = await officeFile(`# Menu\n\n${PROSE}`, "docx");
    const { storageId, result } = await upload(t, owner.as, siteId, docx, "menu.docx");
    await drain(t);
    const list = await owner.as.query(api.ingestion.docs.public.list, { siteId });
    expect(list.documents.map((d) => d.title)).toEqual(["Menu"]);
    expect(list.notes.map((n) => [n.title, n.noteText])).toEqual([["Opening hours", "We open 6am–8pm every day."]]);

    const docId = (result as { sourceId: Id<"sources"> }).sourceId;
    const md = (await getSource(t, docId)).markdownStorageId!;
    await owner.as.mutation(api.ingestion.docs.public.remove, { sourceId: docId });
    expect(await t.run((ctx) => ctx.db.get(docId))).toBeNull();
    expect(await t.run((ctx) => ctx.db.system.get(storageId))).toBeNull();
    expect(await t.run((ctx) => ctx.db.system.get(md))).toBeNull();
  });

  test("cross-tenant: another org can't upload to, list, edit or remove this site's documents", { timeout: 60_000 }, async () => {
    const t = newTest();
    const other = await seedOrg(t, "other");
    const { owner, siteId } = await setup(t);
    const noteId = await owner.as.mutation(api.ingestion.docs.public.addOwnerNote, { siteId, text: "Private fact about us." });
    const file = await store(t, new TextEncoder().encode("hello"));
    await expectAppError(other.as.mutation(api.ingestion.docs.public.registerUpload, { siteId, storageId: file, fileName: "a.txt" }));
    await expectAppError(other.as.query(api.ingestion.docs.public.list, { siteId }));
    await expectAppError(other.as.mutation(api.ingestion.docs.public.addOwnerNote, { siteId, text: "Injected note" }));
    await expectAppError(other.as.mutation(api.ingestion.docs.public.updateOwnerNote, { sourceId: noteId, text: "changed" }));
    await expectAppError(other.as.mutation(api.ingestion.docs.public.remove, { sourceId: noteId }));
    expect(await getSource(t, noteId)).toMatchObject({ noteText: "Private fact about us." });
  });
});
