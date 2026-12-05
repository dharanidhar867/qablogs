import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, type T } from "../test.helpers";
import { estimateTokens } from "./chunking";
import { checkFacts, documentForContext } from "./process";

const PAGE = `# Dental implants

ABC Dental has placed implants in Pune since 2009. Our surgeons use titanium implants with ceramic crowns.

## Cost

Implants start at ₹25,000 per tooth, including the crown. EMI is available.

## Aftercare

Most patients return to work the next day.`;

type Body = { model: string; input?: Array<{ role: string; content: Array<{ text?: string }> }>; text?: { format?: { name?: string } } };

let calls: Array<{ url: string; task?: string; body: Body }>;
/** Facts the fake fact_extract returns (quotes are checked against the chunks). */
let factsReply: unknown[];

/** The fake concentrate.ai + OpenRouter: answers by URL and by the structured-output name (= task). */
function fakeVendors() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body & { input?: unknown };
    const task = (body as Body).text?.format?.name;
    calls.push({ url, task, body: body as Body });
    const ok = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

    if (url.includes("openrouter.ai")) {
      const input = body.input as unknown as string[];
      return ok({
        model: "voyage-4-large",
        data: input.map((_, i) => ({ index: i, embedding: Array.from({ length: 1024 }, (_, d) => ((d + i) % 7) / 7) })),
        usage: { total_tokens: input.length * 50, cost: input.length * 0.000006 },
      });
    }

    const userText = (body as Body).input?.at(-1)?.content.map((c) => c.text ?? "").join("") ?? "";
    let output: unknown;
    if (task === "chunk_context") {
      const ids = [...userText.matchAll(/<source_material id="(c\d+)"/g)].map((m) => m[1]);
      output = { contexts: ids.map((id) => ({ id, context: `Context for ${id} from ABC Dental's implants page.` })) };
    } else if (task === "page_summary") {
      output = { summary: "ABC Dental offers implants in Pune from ₹25,000.", entities: ["Dental implants", "Pune", "Dental implants"] };
    } else if (task === "fact_extract") {
      output = { facts: factsReply };
    } else throw new Error(`unexpected task ${task}`);
    return ok({
      id: "resp_1",
      model: "anthropic/claude-haiku-5-5",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      usage: { input_tokens: 100, output_tokens: 20 },
      cost: { total: 0.0001 },
    });
  });
}

beforeEach(() => {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  calls = [];
  factsReply = [
    { type: "price", subject: "Dental implants", value: "₹25,000 per tooth", quote: "Implants start at ₹25,000 per tooth", chunk: "c0", confidence: 0.95 },
    { type: "year", subject: "ABC Dental", value: "2009", quote: "placed implants in Pune since 2009", chunk: "c0", confidence: 0.9 },
    // Not in the text: dropped.
    { type: "guarantee", subject: "Implants", value: "lifetime warranty", quote: "lifetime warranty on every implant", chunk: "c0", confidence: 0.9 },
  ];
  fakeVendors();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CONCENTRATE_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

async function seedSource(t: T, markdown = PAGE) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "US" } });
  const sourceId = await t.run(async (ctx) => {
    const markdownStorageId = await ctx.storage.store(new Blob([markdown], { type: "text/markdown" }));
    return ctx.db.insert("sources", {
      orgId: owner.orgId, siteId, kind: "page", pageType: "service", url: "https://acme.example/implants", title: "Dental implants",
      priority: 1, status: "fetched", markdownStorageId, contentHash: "h1", createdAt: 0, updatedAt: 0,
    });
  });
  return { orgId: owner.orgId, siteId, sourceId };
}

const brainRows = (t: T, siteId: Id<"sites">) =>
  t.run(async (ctx) => ({
    chunks: await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", siteId)).collect(),
    facts: await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).collect(),
    summaries: await ctx.db.query("sourceSummaries").withIndex("by_site", (q) => q.eq("siteId", siteId)).collect(),
    state: await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique(),
    runs: await ctx.db.query("aiRuns").collect(),
  }));

describe("processSource", () => {
  test("chunks, contextualises, embeds, summarises and extracts checked facts", async () => {
    const t = newTest();
    const { siteId, sourceId } = await seedSource(t);
    const r = await t.action(internal.brain.process.processSource, { sourceId });
    expect(r).toEqual({ status: "processed", chunks: 1, facts: 2, conflicts: 0 });

    const rows = await brainRows(t, siteId);
    expect(rows.chunks).toHaveLength(1);
    const c = rows.chunks[0];
    expect(c).toMatchObject({
      headingPath: "Dental implants",
      contextPrefix: "Context for c0 from ABC Dental's implants page.",
      embeddingModel: "mongodb/voyage-4-large",
      vectorKey: `${siteId}|mongodb/voyage-4-large`,
      vectorTypeKey: `${siteId}|mongodb/voyage-4-large|service`,
      trust: "site",
    });
    expect(c.searchText.startsWith(`${c.contextPrefix}\n\n# Dental implants`)).toBe(true);
    expect(c.embedding).toHaveLength(1024);

    // The made-up warranty is dropped; the others point at the chunk.
    expect(rows.facts.map((f) => [f.type, f.value])).toEqual([
      ["price", "₹25,000 per tooth"],
      ["year", "2009"],
    ]);
    for (const f of rows.facts) expect(f).toMatchObject({ sourceIds: [sourceId], chunkIds: [c._id], status: "extracted", trust: "site" });

    expect(rows.summaries[0]).toMatchObject({ summary: "ABC Dental offers implants in Pune from ₹25,000.", entities: ["Dental implants", "Pune"], contentHash: "h1" });
    expect(rows.state).toMatchObject({ embeddingModel: "mongodb/voyage-4-large" });
    expect(await t.run(async (ctx) => (await ctx.db.get(sourceId))?.status)).toBe("processed");

    // The embedding call is logged with its OpenRouter cost, next to the three Haiku calls.
    const embedRun = rows.runs.find((x) => x.task === "embed");
    expect(embedRun).toMatchObject({ costSource: "openrouter", outcome: "ok", servedModel: "voyage-4-large", tokens: { input: 50 } });
    expect(embedRun?.costUsd).toBeCloseTo(0.000006);
    expect(rows.runs.map((x) => x.task).sort()).toEqual(["chunk_context", "embed", "fact_extract", "page_summary"]);

    // Embedded text = context + chunk, as a document.
    const embedCall = calls.find((x) => x.url.includes("openrouter.ai"))!;
    expect(embedCall.body).toMatchObject({ model: "mongodb/voyage-4-large", input_type: "document", input: [c.searchText] });
  });

  test("a processed source is skipped; reprocessing after a change leaves no duplicates", async () => {
    const t = newTest();
    const { siteId, sourceId } = await seedSource(t);
    await t.action(internal.brain.process.processSource, { sourceId });
    expect(await t.action(internal.brain.process.processSource, { sourceId })).toMatchObject({ status: "skipped" });

    await t.run(async (ctx) => ctx.db.patch(sourceId, { status: "fetched", contentHash: "h2" }));
    factsReply = [factsReply[0]]; // the year is gone from the new version
    await t.action(internal.brain.process.processSource, { sourceId });
    const rows = await brainRows(t, siteId);
    expect(rows.chunks).toHaveLength(1);
    expect(rows.facts.map((f) => f.type)).toEqual(["price"]);
    expect(rows.facts[0].chunkIds).toEqual([rows.chunks[0]._id]);
    expect(rows.summaries).toHaveLength(1);
  });

  test("a long page splits into several chunks, each with its own context", async () => {
    const t = newTest();
    const section = (n: number) => `## Section ${n}\n\n${Array.from({ length: 60 }, (_, i) => `Sentence ${i} of section ${n} about implants.`).join(" ")}`;
    const { siteId, sourceId } = await seedSource(t, `# Guide\n\n${[1, 2, 3, 4].map(section).join("\n\n")}`);
    factsReply = [];
    const r = await t.action(internal.brain.process.processSource, { sourceId });
    const rows = await brainRows(t, siteId);
    expect(r.chunks).toBeGreaterThan(1);
    expect(rows.chunks).toHaveLength(r.chunks);
    expect(new Set(rows.chunks.map((c) => c.contextPrefix)).size).toBe(r.chunks);
    expect(rows.chunks.map((c) => c.position).sort((a, b) => a - b)).toEqual([...Array(r.chunks).keys()]);
  });

  test("a source whose content changed mid-run is not marked processed", async () => {
    const t = newTest();
    const { sourceId } = await seedSource(t);
    // Simulate a re-fetch landing during processing: the hash no longer matches at finish.
    vi.stubGlobal("fetch", (orig => async (url: string, init: RequestInit) => {
      if (url.includes("openrouter.ai")) await t.run(async (ctx) => ctx.db.patch(sourceId, { contentHash: "h-new" }));
      return orig(url, init);
    })(globalThis.fetch as unknown as (u: string, i: RequestInit) => Promise<Response>));
    expect(await t.action(internal.brain.process.processSource, { sourceId })).toMatchObject({ status: "changed" });
    expect(await t.run(async (ctx) => (await ctx.db.get(sourceId))?.status)).toBe("fetched");
  });
});

describe("helpers", () => {
  test("checkFacts keeps facts whose quote is in the named or another chunk of the batch", () => {
    const batch = [
      { headingPath: "A", position: 0, text: "Open Monday to Saturday.", tokenCount: 6 },
      { headingPath: "B", position: 1, text: "Implants from ₹25,000.", tokenCount: 6 },
    ];
    const out = checkFacts(
      [
        { type: "price", subject: "Implants", value: "₹25,000", quote: "Implants from ₹25,000", chunk: "c0", confidence: 1.4 },
        { type: "policy", subject: "Hours", value: "Mon–Sat", quote: "open monday to saturday", chunk: "c0", confidence: 0.8 },
        { type: "award", subject: "ABC", value: "Best", quote: "Best clinic 2024", chunk: "c1", confidence: 0.9 },
        { type: "price", subject: " ", value: "₹1", quote: "Implants from ₹25,000", chunk: "c1", confidence: 0.9 },
      ],
      batch,
    );
    expect(out.map((f) => [f.type, f.position, f.confidence])).toEqual([
      ["price", 1, 1],
      ["policy", 0, 0.8],
    ]);
  });

  test("documentForContext sends a long document's outline and opening, within budget", () => {
    const long = `# Big\n\n${"Intro paragraph about the clinic. ".repeat(50)}\n\n## Part A\n\n${"Body text. ".repeat(5000)}\n\n## Part B\n\nEnd.`;
    expect(documentForContext(PAGE, "x", 40_000)).toBe(PAGE);
    const out = documentForContext(long, "Big", 2_000);
    expect(out).toContain("## Part A\n## Part B");
    expect(out).toContain("Intro paragraph about the clinic.");
    expect(estimateTokens(out)).toBeLessThanOrEqual(2_000);
  });
});
