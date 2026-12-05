import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { expectAppError, newTest, seedOrg, seedStaff, type T } from "../test.helpers";
import { vectorKey, vectorTypeKey } from "./keys";
import { contentWords, rrf, subjectMatch } from "./retrieve";

const MODEL = "mongodb/voyage-4-large";

/** A unit vector along `axis` (with a small shared component so every score is defined). */
const axis = (i: number) => Array.from({ length: 1024 }, (_, d) => (d === i ? 1 : 0.01));

let queryAxis = 0;
let rerankFails = false;
let calls: string[];

/** Fake OpenRouter: the query embeds along `queryAxis`; rerank scores by keywords in the document. */
function fakeOpenRouter() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const ok = (p: unknown) => new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
    if (url.endsWith("/embeddings")) {
      calls.push(`embed:${body.input_type}`);
      return ok({ data: (body.input as string[]).map((_, i) => ({ index: i, embedding: axis(queryAxis) })), usage: { total_tokens: 5, cost: 0.000001 } });
    }
    if (url.endsWith("/rerank")) {
      calls.push("rerank");
      if (rerankFails) return new Response(JSON.stringify({ error: { code: 400, message: "bad model" } }), { status: 400 });
      const scoreOf = (d: string) => (d.includes("₹25,000") ? 0.9 : d.includes("Implant") ? 0.6 : 0.05);
      return ok({
        results: (body.documents as string[]).map((d, index) => ({ index, relevance_score: scoreOf(d) })),
        usage: { total_tokens: 100, cost: 0.00001 },
      });
    }
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  queryAxis = 0;
  rerankFails = false;
  calls = [];
  fakeOpenRouter();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
});

const CHUNKS = [
  { pageType: "pricing", url: "/pricing", heading: "Prices > Implants", text: "Implants cost ₹25,000 per tooth, crown included.", axis: 0 },
  { pageType: "service", url: "/implants", heading: "Implants > Aftercare", text: "Implant aftercare: most patients return to work the next day.", axis: 1 },
  { pageType: "home", url: "/", heading: "Welcome", text: "Welcome to the clinic. Book a visit today.", axis: 2 },
];

/** A site with three pages (one chunk each) and facts. Every site gets identical text and vectors. */
async function seedSite(t: T, name: string) {
  const owner = await seedOrg(t, name);
  const siteId = await owner.as.mutation(api.sites.public.create, { url: `${name}.example`, timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const ids = await t.run(async (ctx) => {
    const chunkIds: Id<"chunks">[] = [];
    for (const [i, c] of CHUNKS.entries()) {
      const sourceId = await ctx.db.insert("sources", {
        orgId: owner.orgId, siteId, kind: "page", url: `https://${name}.example${c.url}`, pageType: c.pageType, title: c.heading.split(" > ")[0],
        priority: 1, status: "processed", createdAt: 0, updatedAt: 0,
      });
      const contextPrefix = `From ${name}'s ${c.pageType} page.`;
      chunkIds.push(
        await ctx.db.insert("chunks", {
          orgId: owner.orgId, siteId, sourceId, pageType: c.pageType, headingPath: c.heading, position: i, text: c.text, contextPrefix,
          searchText: `${contextPrefix}\n\n${c.text}`, tokenCount: 20, embedding: axis(c.axis), embeddingModel: MODEL,
          vectorKey: vectorKey(siteId, MODEL), vectorTypeKey: vectorTypeKey(siteId, MODEL, c.pageType), trust: "site",
        }),
      );
    }
    const sources = await ctx.db.query("sources").withIndex("by_site_status", (q) => q.eq("siteId", siteId)).collect();
    const pricingSource = sources.find((s) => s.pageType === "pricing")!._id;
    const fact = (over: Record<string, unknown>) =>
      ctx.db.insert("facts", {
        orgId: owner.orgId, siteId, type: "price", subject: "Dental implants", value: "₹25,000 per tooth", normalisedKey: String(Math.random()),
        quote: "Implants cost ₹25,000 per tooth", sourceIds: [pricingSource], chunkIds: [chunkIds[0]], trust: "site", confidence: 0.9,
        status: "extracted", createdAt: 0, updatedAt: 0, ...over,
      } as never);
    const scraped = await fact({});
    const owned = await fact({ value: "₹28,000 per tooth", trust: "owner", status: "verified", chunkIds: [] });
    const rejected = await fact({ value: "₹1 per tooth", status: "rejected" });
    const unrelated = await fact({ type: "year", subject: "The clinic", value: "2009", chunkIds: [] });
    return { chunkIds, scraped, owned, rejected, unrelated };
  });
  return { owner, siteId, ...ids };
}

const retrieve = (t: T, siteId: Id<"sites">, query: string, extra: { pageTypes?: string[]; k?: number; includeFacts?: boolean } = {}) =>
  t.action(internal.brain.retrieve.retrieve, { siteId, query, ...extra });

describe("retrieve", () => {
  test("'implant cost': the price fact and the pricing chunk come first; the owner's price outranks the scraped one", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    const items = await retrieve(t, a.siteId, "implant cost");
    const ids = items.map((x) => x.id);
    expect(ids.slice(0, 3)).toEqual([`fact:${a.owned}`, `fact:${a.scraped}`, `chunk:${a.chunkIds[0]}`]);
    // The welcome chunk is under the rerank threshold; the rejected and unrelated facts never show.
    expect(ids).not.toContain(`chunk:${a.chunkIds[2]}`);
    expect(ids).not.toContain(`fact:${a.rejected}`);
    expect(ids).not.toContain(`fact:${a.unrelated}`);
    expect(items[2]).toMatchObject({ text: CHUNKS[0].text, sourceUrl: "https://abc.example/pricing", trust: "site", score: 0.9 });
    expect(items[0]).toMatchObject({ text: "Dental implants: ₹28,000 per tooth", trust: "owner" });
    expect(items[1].score).toBe(0.9); // linked to the pricing chunk
    expect(items[0]).not.toHaveProperty("detail");

    expect(calls).toEqual(["embed:query", "rerank"]);
    const runs = await t.run((ctx) => ctx.db.query("aiRuns").collect());
    expect(runs.map((r) => [r.task, r.costSource])).toEqual([
      ["embed", "openrouter"],
      ["rerank", "openrouter"],
    ]);
  });

  test("never returns another site's chunks or facts, with or without a page-type filter", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    const b = await seedSite(t, "other");
    const bIds = new Set([...b.chunkIds.map((c) => `chunk:${c}`), ...[b.scraped, b.owned, b.unrelated].map((f) => `fact:${f}`)]);
    for (const pageTypes of [undefined, ["pricing"], ["pricing", "service", "home"]]) {
      for (const axisNo of [0, 1, 2]) {
        queryAxis = axisNo;
        const items = await retrieve(t, a.siteId, "implant cost", { pageTypes, k: 10 });
        expect(items.length).toBeGreaterThan(0);
        for (const x of items) expect(bIds.has(x.id)).toBe(false);
      }
    }
  });

  test("a page-type filter keeps only those types", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    const one = await retrieve(t, a.siteId, "implant aftercare", { pageTypes: ["service"], includeFacts: false });
    expect(one.map((x) => x.id)).toEqual([`chunk:${a.chunkIds[1]}`]);
    const two = await retrieve(t, a.siteId, "implant", { pageTypes: ["service", "pricing"], includeFacts: false, k: 10 });
    expect(two.map((x) => x.id).sort()).toEqual([`chunk:${a.chunkIds[0]}`, `chunk:${a.chunkIds[1]}`].sort());
  });

  test("when rerank fails, the fused order is used without scores", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    rerankFails = true;
    const items = await retrieve(t, a.siteId, "implant cost", { includeFacts: false, k: 2 });
    expect(items.map((x) => x.id)[0]).toBe(`chunk:${a.chunkIds[0]}`);
    expect(items).toHaveLength(2);
    for (const x of items) expect(x.score).toBeUndefined();
    const runs = await t.run((ctx) => ctx.db.query("aiRuns").collect());
    expect(runs.find((r) => r.task === "rerank")).toMatchObject({ outcome: "error" });
  });

  test("an empty query is refused", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    await expectAppError(retrieve(t, a.siteId, "   "), "INVALID_ARGUMENT");
  });
});

describe("similarInventory", () => {
  test("returns the site's own posts, closest first", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    const b = await seedSite(t, "other");
    await t.run(async (ctx) => {
      for (const [site, owner] of [[a.siteId, a.owner.orgId], [b.siteId, b.owner.orgId]] as const) {
        for (const [i, title] of ["Implant cost guide", "Whitening at home"].entries()) {
          await ctx.db.insert("contentInventory", {
            orgId: owner, siteId: site, url: `https://x.example/${site}/${i}`, title, summary: "", primaryTopic: title.toLowerCase(), ours: false,
            embedding: axis(i), embeddingModel: MODEL, vectorKey: vectorKey(site, MODEL), updatedAt: 0,
          });
        }
      }
    });
    const posts = await t.action(internal.brain.retrieve.similarInventory, { siteId: a.siteId, text: "how much are implants", limit: 10 });
    expect(posts.map((p) => p.title)).toEqual(["Implant cost guide", "Whitening at home"]);
    expect(posts.every((p) => p.url.includes(a.siteId))).toBe(true);
    expect(posts[0].score).toBeGreaterThan(0.9);
    // A ready embedding skips the embed call; minScore drops weak matches.
    calls = [];
    const close = await t.action(internal.brain.retrieve.similarInventory, { siteId: a.siteId, embedding: axis(1), minScore: 0.9 });
    expect(close.map((p) => p.title)).toEqual(["Whitening at home"]);
    expect(calls).toEqual([]);
  });
});

describe("retrievalPlayground", () => {
  test("admins get evidence with ranks; owners and non-admin staff are refused", async () => {
    const t = newTest();
    const a = await seedSite(t, "abc");
    const admin = await seedStaff(t, "root", "admin");
    const editor = await seedStaff(t, "ed", "editor", [a.owner.orgId]);
    const r = await admin.as.action(api.brain.admin.retrievalPlayground, { siteId: a.siteId, query: "implant cost" });
    expect(r.items[0].detail).toMatchObject({ kind: "fact", factType: "price", factStatus: "verified", matchedBy: "subject" });
    const chunk = r.items.find((x) => x.id === `chunk:${a.chunkIds[0]}`)!;
    expect(chunk.detail).toMatchObject({ kind: "chunk", pageType: "pricing", headingPath: "Prices > Implants", vectorRank: 1, sourceTitle: "Prices" });
    expect(r.stats).toMatchObject({ model: MODEL, reranked: true, vector: 3 });
    expect(r.similarPosts).toEqual([]);

    await expectAppError(a.owner.as.action(api.brain.admin.retrievalPlayground, { siteId: a.siteId, query: "implant" }));
    await expectAppError(editor.as.action(api.brain.admin.retrievalPlayground, { siteId: a.siteId, query: "implant" }));
  });
});

describe("helpers", () => {
  test("rrf sums reciprocal ranks across lists", () => {
    const fused = rrf([["a", "b", "c"], ["c", "a"]]);
    expect(fused.map((f) => f.id)).toEqual(["a", "c", "b"]);
    expect(fused[0].ranks).toEqual([1, 2]);
    expect(fused[0].score).toBeCloseTo(1 / 61 + 1 / 62);
    expect(fused[2].ranks).toEqual([2, undefined]);
  });

  test("subject matching uses content words, singularised", () => {
    expect(contentWords("How much do Dental Implants cost?")).toEqual(["dental", "implant", "cost"]);
    expect(contentWords("Therapies, glasses, glass, braces, status")).toEqual(["therapy", "glass", "glass", "brace", "status"]);
    const q = new Set(contentWords("implant cost"));
    expect(subjectMatch("Dental implants", q)).toBe(0.5);
    expect(subjectMatch("ABC Dental", q)).toBe(0);
    expect(subjectMatch("the", q)).toBe(0);
  });
});
