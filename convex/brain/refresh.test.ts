import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, seedStaff, type T } from "../test.helpers";
import { vectorKey, vectorTypeKey } from "./keys";
import { knownName, resynthesisReason } from "./rules";
import { startBrainBuild } from "./start";
import type { BusinessProfile } from "./types";

const A = "mongodb/voyage-4-large";
const B = "mongodb/voyage-4-lite";

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: "dentistry" },
  offerings: [{ name: "Dental implants", category: "Restorative", description: "Implants.", priceInfo: null, url: null, differentiators: [], sourceIds: [] }],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [],
  positioning: { usp: [], proofPoints: [], competitorsNamed: [] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: [] },
  conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [],
  contentPillars: [],
  gaps: [],
};

let calls: Array<{ kind: "embed" | "llm"; task?: string; inputs?: string[]; model?: string }>;

function fakeVendors() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const ok = (p: unknown) => new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("openrouter.ai")) {
      calls.push({ kind: "embed", inputs: body.input, model: body.model });
      return ok({ data: (body.input as string[]).map((_, i) => ({ index: i, embedding: Array.from({ length: 1024 }, (_, d) => ((d + i) % 5) / 5) })), usage: { total_tokens: 10, cost: 0.000001 } });
    }
    const task = (body.metadata?.task ?? body.text?.format?.name) as string;
    calls.push({ kind: "llm", task });
    const user = (body.input as Array<{ content: Array<{ text?: string }> }>).at(-1)!.content.map((c) => c.text ?? "").join("");
    let output: unknown;
    if (task === "chunk_context") output = { contexts: [...user.matchAll(/<source_material id="(c\d+)"/g)].map((m) => ({ id: m[1], context: `About ${m[1]}.` })) };
    else if (task === "page_summary") output = { summary: "A page of ABC Dental.", entities: [] };
    else if (task === "fact_extract") {
      output = user.includes("teeth whitening")
        ? { facts: [{ type: "offering", subject: "Teeth whitening", value: "In-chair whitening", quote: "We now offer teeth whitening", chunk: "c0", confidence: 0.9 }] }
        : { facts: [] };
    } else if (task === "inventory_summary") {
      output = { posts: [...user.matchAll(/<source_material id="(p\d+)"/g)].map((m) => ({ id: m[1], primaryTopic: "topic", summary: "Summary." })) };
    } else if (task === "profile_synthesis") output = PROFILE;
    else throw new Error(`unexpected task ${task}`);
    if (body.stream) {
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const sse =
        event("response.output_text.delta", { delta: JSON.stringify(output) }) +
        event("response.completed", { response: { id: "r", status: "completed", model: "anthropic/x", usage: { input_tokens: 10, output_tokens: 10 }, cost: { total: 0.001 } } });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return ok({
      id: "resp", model: "anthropic/x", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      usage: { input_tokens: 10, output_tokens: 10 }, cost: { total: 0.0001 },
    });
  });
}

beforeEach(() => {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  calls = [];
  fakeVendors();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.CONCENTRATE_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);
const vec = (n: number) => Array.from({ length: 1024 }, (_, d) => (d === n % 1024 ? 1 : 0.01));

/**
 * A live site whose brain is built: `n` processed pages, each with one chunk (model A), a summary
 * and (on page 0) a price fact; a confirmed profile synthesised just now; a completed refresh run.
 */
async function liveSite(t: T, n: number) {
  const owner = await seedOrg(t, "abc");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abc.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const rows = await t.run(async (ctx) => {
    const orgId = owner.orgId;
    await ctx.db.patch(siteId, { status: "active" });
    await ctx.db.insert("brainState", { orgId, siteId, embeddingModel: A, lastSynthesisAt: Date.now(), updatedAt: 0 });
    await ctx.db.insert("businessProfiles", { orgId, siteId, version: 1, data: PROFILE, status: "confirmed", generatedBy: "test", createdAt: 0 });
    const crawlRunId = await ctx.db.insert("crawlRuns", {
      orgId, siteId, mode: "refresh", status: "completed", stats: { discovered: n, selected: n, fetched: n, failed: 0, tier2: 0, tier3: 0, unchanged: n }, startedAt: Date.now(),
    });
    const sources: Id<"sources">[] = [];
    const chunks: Id<"chunks">[] = [];
    for (let i = 0; i < n; i++) {
      const md = `# Page ${i}\n\nService ${i} of ABC Dental in Pune.`;
      const markdownStorageId = await ctx.storage.store(new Blob([md]));
      const sourceId = await ctx.db.insert("sources", {
        orgId, siteId, kind: "page", url: `https://abc.example/p${i}`, pageType: "service", title: `Page ${i}`, priority: 1, status: "processed",
        markdownStorageId, contentHash: `h${i}`, crawlRunId, refreshOutcome: "unchanged", createdAt: 0, updatedAt: 0,
      });
      sources.push(sourceId);
      chunks.push(
        await ctx.db.insert("chunks", {
          orgId, siteId, sourceId, pageType: "service", headingPath: `Page ${i}`, position: 0, text: md, contextPrefix: `About page ${i}.`,
          searchText: `About page ${i}.\n\n${md}`, tokenCount: 12, embedding: vec(i), embeddingModel: A, vectorKey: vectorKey(siteId, A),
          vectorTypeKey: vectorTypeKey(siteId, A, "service"), trust: "site",
        }),
      );
      await ctx.db.insert("sourceSummaries", { orgId, siteId, sourceId, summary: `Page ${i}.`, entities: [], contentHash: `h${i}` });
    }
    const factId = await ctx.db.insert("facts", {
      orgId, siteId, type: "price", subject: "Dental implants", value: "₹25,000", normalisedKey: "price|dental implants|₹25,000", quote: "Service 0",
      sourceIds: [sources[0]], chunkIds: [chunks[0]], trust: "site", confidence: 0.9, status: "extracted", createdAt: 0, updatedAt: 0,
    });
    return { orgId, siteId, crawlRunId, sources, chunks, factId };
  });
  return { owner, ...rows };
}

/** What a refresh crawl leaves: some pages changed (fetched, new content), some removed. */
async function crawlFound(t: T, s: Awaited<ReturnType<typeof liveSite>>, changed: Record<number, string>, removed: number[]) {
  await t.run(async (ctx) => {
    for (const [i, md] of Object.entries(changed)) {
      const markdownStorageId = await ctx.storage.store(new Blob([md]));
      await ctx.db.patch(s.sources[Number(i)], { status: "fetched", markdownStorageId, contentHash: `h${i}-v2`, refreshOutcome: "changed" });
    }
    for (const i of removed) await ctx.db.patch(s.sources[i], { status: "skipped", skipReason: "removed", refreshOutcome: "removed" });
  });
}

async function runRefreshBuild(t: T, s: Awaited<ReturnType<typeof liveSite>>) {
  await t.run(async (ctx) => {
    await startBrainBuild(ctx, (await ctx.db.get(s.siteId))!, { mode: "refresh", crawlRunId: s.crawlRunId });
  });
  await drain(t);
  return await t.run(async (ctx) => ({
    chunks: await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).collect(),
    summaries: await ctx.db.query("sourceSummaries").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).collect(),
    sources: await Promise.all(s.sources.map((id) => ctx.db.get(id))),
    profiles: await ctx.db.query("businessProfiles").withIndex("by_site_version", (q) => q.eq("siteId", s.siteId)).collect(),
    run: (await ctx.db.query("workflowRuns").collect()).find((r) => r.name === "brainBuild"),
    site: await ctx.db.get(s.siteId),
  }));
}

describe("brainBuild refresh (M06.10)", () => {
  test("3 changed pages: only their chunks are re-embedded; the removed page's data goes; the profile is kept", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 25);
    await crawlFound(t, s, { 3: "# Page 3\n\nNew text for page 3.", 7: "# Page 7\n\nNew text for page 7.", 9: "# Page 9\n\nNew text for page 9." }, [0]);
    const out = await runRefreshBuild(t, s);

    expect(out.run).toMatchObject({ status: "completed" });
    // Only the three changed pages were embedded (one chunk each).
    const embedded = calls.filter((c) => c.kind === "embed").flatMap((c) => c.inputs ?? []);
    expect(embedded).toHaveLength(3);
    expect(embedded.every((x) => /New text for page (3|7|9)/.test(x))).toBe(true);
    // Unchanged pages keep their very chunks; the removed page has none, and no summary.
    const keptIds = new Set(out.chunks.map((c) => c._id));
    for (const i of [1, 2, 4, 5, 24]) expect(keptIds.has(s.chunks[i])).toBe(true);
    expect(out.chunks.filter((c) => c.sourceId === s.sources[0])).toEqual([]);
    expect(out.summaries.some((x) => x.sourceId === s.sources[0])).toBe(false);
    expect(out.chunks).toHaveLength(24);
    // The removed page's fact is gone with it (no other source); the changed pages are processed again.
    expect(await t.run((ctx) => ctx.db.get(s.factId))).toBeNull();
    for (const i of [3, 7, 9]) expect(out.sources[i]).toMatchObject({ status: "processed" });
    // 4 of 24 sources changed (≤ 20%) and the profile is fresh: no new draft.
    expect(calls.some((c) => c.task === "profile_synthesis")).toBe(false);
    expect(out.profiles.map((p) => p.status)).toEqual(["confirmed"]);
    expect(out.site?.status).toBe("active");
  });

  test("an unchanged site makes no AI or embedding calls", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 5);
    const out = await runRefreshBuild(t, s);
    expect(out.run).toMatchObject({ status: "completed" });
    expect(calls).toEqual([]);
  });

  test("a new offering in the facts makes a new draft for the owner; the site stays active", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 10);
    await crawlFound(t, s, { 2: "# Page 2\n\nWe now offer teeth whitening at every visit." }, []);
    const out = await runRefreshBuild(t, s);
    expect(out.run).toMatchObject({ status: "completed" });
    expect(calls.filter((c) => c.task === "profile_synthesis")).toHaveLength(1);
    expect(out.profiles.map((p) => [p.version, p.status])).toEqual([
      [1, "confirmed"],
      [2, "draft"],
    ]);
    expect(out.site?.status).toBe("active");
  });

  test("a fact that only came back (its page was re-processed) is not new", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 10);
    // The whitening offering was already known before the refresh (from page 2's previous version).
    await t.run(async (ctx) => {
      await ctx.db.insert("facts", {
        orgId: s.orgId, siteId: s.siteId, type: "offering", subject: "Teeth whitening", value: "In-chair whitening",
        normalisedKey: "offering|teeth whitening|in-chair whitening", quote: "We now offer teeth whitening", sourceIds: [s.sources[2]], chunkIds: [],
        trust: "site", confidence: 0.9, status: "extracted", createdAt: 0, updatedAt: 0,
      });
    });
    await crawlFound(t, s, { 2: "# Page 2\n\nWe now offer teeth whitening at every visit, with a new photo." }, []);
    const out = await runRefreshBuild(t, s);
    expect(out.run).toMatchObject({ status: "completed" });
    expect(calls.some((c) => c.task === "profile_synthesis")).toBe(false);
  });
});

describe("cleanup", () => {
  test("deleting a document removes its chunks, summary and facts", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 3);
    const docId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("sources", {
        orgId: s.orgId, siteId: s.siteId, kind: "document", fileName: "prices.pdf", pageType: "document", priority: 2, status: "processed", createdAt: 0, updatedAt: 0,
      });
      for (let p = 0; p < 150; p++) {
        await ctx.db.insert("chunks", {
          orgId: s.orgId, siteId: s.siteId, sourceId: id, pageType: "document", headingPath: "", position: p, text: "x", contextPrefix: "", searchText: "x",
          tokenCount: 1, embedding: vec(p), embeddingModel: A, vectorKey: vectorKey(s.siteId, A), vectorTypeKey: vectorTypeKey(s.siteId, A, "document"), trust: "document",
        });
      }
      await ctx.db.insert("sourceSummaries", { orgId: s.orgId, siteId: s.siteId, sourceId: id, summary: "Prices.", entities: [], contentHash: "d" });
      // A fact only this document states goes; one it shares with a page stays, without it.
      await ctx.db.insert("facts", {
        orgId: s.orgId, siteId: s.siteId, type: "price", subject: "Whitening", value: "₹5,000", normalisedKey: "k1", quote: "q", sourceIds: [id], chunkIds: [],
        trust: "document", confidence: 1, status: "extracted", createdAt: 0, updatedAt: 0,
      });
      await ctx.db.patch(s.factId, { sourceIds: [s.sources[0], id] });
      return id;
    });
    await s.owner.as.mutation(api.ingestion.docs.public.remove, { sourceId: docId });
    await drain(t);
    const left = await t.run(async (ctx) => ({
      chunks: (await ctx.db.query("chunks").withIndex("by_source_position", (q) => q.eq("sourceId", docId)).collect()).length,
      summary: await ctx.db.query("sourceSummaries").withIndex("by_source", (q) => q.eq("sourceId", docId)).first(),
      facts: await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", s.siteId)).collect(),
    }));
    expect(left.chunks).toBe(0);
    expect(left.summary).toBeNull();
    expect(left.facts.map((f) => [f.subject, f.sourceIds])).toEqual([["Dental implants", [s.sources[0]]]]);
  });
});

describe("re-embed migration", () => {
  test("changing the embedding model moves chunks, facts and inventory to it", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 4);
    await t.run(async (ctx) => {
      await ctx.db.insert("contentInventory", {
        orgId: s.orgId, siteId: s.siteId, url: "https://abc.example/blog/a", title: "Post", summary: "About implants.", primaryTopic: "implants", ours: false,
        embedding: vec(1), embeddingModel: A, vectorKey: vectorKey(s.siteId, A), updatedAt: 0,
      });
      await ctx.db.insert("sources", {
        orgId: s.orgId, siteId: s.siteId, kind: "page", url: "https://abc.example/blog/a", pageType: "blog_post", title: "Post", priority: 1, status: "skipped",
        skipReason: "inventory_only", createdAt: 0, updatedAt: 0,
      });
    });
    // The inventory row's fingerprint must match, so its summary and topic are reused.
    await t.action(internal.brain.inventory.build, { siteId: s.siteId });
    calls = [];

    const admin = await seedStaff(t, "root", "admin");
    await admin.as.mutation(api.core.settings.set, { scope: "global", key: "brain.embeddingModel", value: B });
    await drain(t);

    const out = await t.run(async (ctx) => ({
      state: await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique(),
      chunks: await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).collect(),
      fact: await ctx.db.get(s.factId),
      inventory: await ctx.db.query("contentInventory").withIndex("by_site_url", (q) => q.eq("siteId", s.siteId)).collect(),
      run: (await ctx.db.query("workflowRuns").collect()).find((r) => r.name === "brainReembed"),
    }));
    expect(out.run).toMatchObject({ status: "completed" });
    expect(out.state).toMatchObject({ embeddingModel: B });
    expect(out.state?.reembed).toBeUndefined();
    expect(out.chunks).toHaveLength(4);
    for (const c of out.chunks) expect(c).toMatchObject({ embeddingModel: B, vectorKey: vectorKey(s.siteId, B), vectorTypeKey: vectorTypeKey(s.siteId, B, "service") });
    // The fact now points at page 0's new chunk only.
    const page0 = out.chunks.find((c) => c.sourceId === s.sources[0])!;
    expect(out.fact?.chunkIds).toEqual([page0._id]);
    // A title-only post: its topic from the first build is kept (reused, not asked again).
    expect(out.inventory[0]).toMatchObject({ embeddingModel: B, vectorKey: vectorKey(s.siteId, B), primaryTopic: "topic", summary: "" });
    // Chunk search texts and the inventory row were embedded with the new model; no LLM call.
    expect(calls.every((c) => c.kind === "embed" && c.model === B)).toBe(true);
    expect(calls.flatMap((c) => c.inputs ?? [])).toHaveLength(5);
  });

  test("retrieval reads the old model until cut-over; processing meanwhile writes both", { timeout: 60_000 }, async () => {
    const t = newTest();
    const s = await liveSite(t, 2);
    await t.run(async (ctx) => {
      const state = (await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique())!;
      await ctx.db.patch(state._id, { reembed: { model: B, startedAt: 0 } });
      await ctx.db.insert("settings", { scope: "global", key: "brain.embeddingModel", value: B, updatedAt: 0 });
    });
    // Copy page 0 to B; reprocess page 1 (a changed page) while the migration runs.
    await t.action(internal.brain.reembed.embedSource, { siteId: s.siteId, sourceId: s.sources[0], fromModel: A, model: B });
    await crawlFound(t, s, { 1: "# Page 1\n\nNew text." }, []);
    await t.action(internal.brain.process.processSource, { sourceId: s.sources[1] });
    const models = await t.run(async (ctx) =>
      (await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).collect()).map((c) => `${c.sourceId === s.sources[0] ? 0 : 1}:${c.embeddingModel}`).sort(),
    );
    expect(models).toEqual([`0:${A}`, `0:${B}`, `1:${A}`, `1:${B}`]);
    expect(await t.action(internal.brain.reembed.findGaps, { siteId: s.siteId, fromModel: A, model: B })).toEqual([]);

    // Searches still embed queries with A until the cut-over, then with B.
    const modelOfQuery = async () => {
      calls = [];
      await t.action(internal.brain.retrieve.retrieve, { siteId: s.siteId, query: "service", includeFacts: false }).catch(() => undefined);
      return calls.find((c) => c.kind === "embed")?.model;
    };
    expect(await modelOfQuery()).toBe(A);
    expect(await t.mutation(internal.brain.reembed.cutOver, { siteId: s.siteId, model: B })).toEqual({ ok: true });
    expect(await modelOfQuery()).toBe(B);
  });

  test("a failed migration removes its partial rows; a cut-over the setting no longer wants is refused", async () => {
    const t = newTest();
    const s = await liveSite(t, 2);
    await t.run(async (ctx) => {
      const state = (await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique())!;
      await ctx.db.patch(state._id, { reembed: { model: B, startedAt: 0 } });
    });
    await t.action(internal.brain.reembed.embedSource, { siteId: s.siteId, sourceId: s.sources[0], fromModel: A, model: B });
    // The setting still says A: the cut-over is refused.
    expect(await t.mutation(internal.brain.reembed.cutOver, { siteId: s.siteId, model: B })).toMatchObject({ ok: false });
    await t.mutation(internal.brain.reembed.onComplete, {
      workflowId: "w" as never,
      result: { kind: "failed", error: "boom" },
      context: { siteId: s.siteId, model: B, fromModel: A },
    });
    await drain(t);
    const out = await t.run(async (ctx) => ({
      state: await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).unique(),
      models: (await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", s.siteId)).collect()).map((c) => c.embeddingModel),
    }));
    expect(out.state).toMatchObject({ embeddingModel: A });
    expect(out.state?.reembed).toBeUndefined();
    expect(out.models).toEqual([A, A]);
  });
});

describe("rules", () => {
  const base = { changedSources: 0, totalSources: 100, daysSinceSynthesis: 10, newOfferings: [], newLocations: [], changedShare: 0.2, maxAgeDays: 90 };
  test("re-synthesise on new offerings/locations, > 20% changed, or an old synthesis", () => {
    expect(resynthesisReason(base)).toBeNull();
    expect(resynthesisReason({ ...base, changedSources: 20 })).toBeNull();
    expect(resynthesisReason({ ...base, changedSources: 21 })).toMatch(/21 of 100/);
    expect(resynthesisReason({ ...base, daysSinceSynthesis: 91 })).toMatch(/91 days/);
    expect(resynthesisReason({ ...base, daysSinceSynthesis: null })).toMatch(/never/);
    expect(resynthesisReason({ ...base, newOfferings: ["Whitening"] })).toMatch(/offering: Whitening/);
    expect(resynthesisReason({ ...base, newLocations: ["Mumbai branch"] })).toMatch(/location/);
  });

  test("knownName matches names loosely (case, plural, qualifiers)", () => {
    expect(knownName("Dental Implants", ["dental implants"])).toBe(true);
    expect(knownName("Implants", ["Dental implants"])).toBe(true);
    expect(knownName("Kothrud, Pune", ["Pune"])).toBe(true);
    expect(knownName("Teeth whitening", ["Dental implants"])).toBe(false);
  });
});
