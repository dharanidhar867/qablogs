import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { newTest, seedOrg, type T } from "../test.helpers";
import { finaliseProfile, normaliseUrl, type KnownData } from "./profile";
import { startBrainBuild } from "./start";
import type { BusinessProfile } from "./types";

const base = (over: Partial<BusinessProfile> = {}): BusinessProfile => ({
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: "dentistry" },
  offerings: [
    { name: "Implants", category: "Restorative", description: "Implants.", priceInfo: "₹25,000", url: "https://www.abc.example/implants/", differentiators: [], sourceIds: ["s:src1", "s:bogus"] },
    { name: "Whitening", category: "Cosmetic", description: "Whitening.", priceInfo: null, url: "https://abc.example/made-up", differentiators: [], sourceIds: [] },
  ],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [],
  positioning: { usp: ["Since 2009"], proofPoints: [{ claim: "Since 2009", factId: "f:fact1" }, { claim: "Made up", factId: "f:nope" }], competitorsNamed: [] },
  voice: {
    tone: ["warm"], formality: 9, perspective: "we", readingLevel: "plain", doList: [], dontList: [],
    sampleParagraphs: ["We have cared for Pune's smiles since 2009.", "A paragraph the business never wrote."],
  },
  rules: { bannedWords: ["Cheap"], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health", "health"] },
  conversion: { primaryCTA: { text: "Book", url: "https://abc.example/book" }, secondaryCTAs: [{ text: "Call", url: "tel:123" }], leadMagnets: [] },
  linkTargets: [
    { url: "https://abc.example/implants", title: "Implants", pageType: "service", priority: 2 },
    { url: "https://abc.example/implants/", title: "Implants again", pageType: "service", priority: 1 },
    { url: "https://abc.example/nowhere", title: "Nowhere", pageType: "service", priority: 1 },
    { url: "https://abc.example/book", title: "Book", pageType: "contact", priority: 0 },
  ],
  contentPillars: [],
  gaps: [],
  ...over,
});

const KNOWN: KnownData = {
  sourceIds: new Set(["src1"]),
  factIds: new Set(["fact1"]),
  urls: new Map(["https://abc.example/implants", "https://abc.example/book"].map((u) => [normaliseUrl(u), u])),
  copy: "# Home\n\nWe have cared for **Pune's smiles** since 2009.",
  brandKit: { bannedWords: ["cheap", "guaranteed"], bannedClaims: ["painless"], requiredDisclaimers: [] },
};

describe("finaliseProfile", () => {
  test("keeps only real ids, URLs and verbatim paragraphs, and merges the brand kit", () => {
    const { profile, dropped } = finaliseProfile(base(), KNOWN);
    expect(profile.offerings.map((o) => [o.url, o.sourceIds])).toEqual([
      ["https://abc.example/implants", ["src1"]],
      [null, []],
    ]);
    expect(profile.positioning.proofPoints.map((p) => p.factId)).toEqual(["fact1", null]);
    expect(profile.voice.sampleParagraphs).toEqual(["We have cared for Pune's smiles since 2009."]);
    expect(profile.voice.formality).toBe(5);
    expect(profile.rules.bannedWords).toEqual(["cheap", "guaranteed"]);
    expect(profile.rules.bannedClaims).toEqual(["painless"]);
    expect(profile.rules.ymylCategories).toEqual(["health"]);
    expect(profile.conversion.primaryCTA).toEqual({ text: "Book", url: "https://abc.example/book" });
    expect(profile.conversion.secondaryCTAs).toEqual([{ text: "Call", url: null }]);
    // Same page twice → once; unknown page dropped; priority at least 1, sorted.
    expect(profile.linkTargets.map((t) => [t.url, t.priority])).toEqual([
      ["https://abc.example/book", 1],
      ["https://abc.example/implants", 2],
    ]);
    expect(dropped.join("\n")).toMatch(/made-up[\s\S]*nope[\s\S]*never wrote[\s\S]*nowhere/);
  });

  test("normaliseUrl ignores www, trailing slashes, fragments and host case", () => {
    expect(normaliseUrl("https://WWW.Abc.example/Implants/#cost")).toBe("https://abc.example/Implants");
    expect(normaliseUrl("https://abc.example")).toBe("https://abc.example/");
  });
});

// ── brainBuild end to end ────────────────────────────────────────────────────────────────

const PAGES: Record<string, { type: string; title: string; md: string }> = {
  "https://abc.example/": { type: "home", title: "ABC Dental", md: "# ABC Dental\n\nWe have cared for Pune's smiles since 2009. Book a visit today." },
  "https://abc.example/implants": { type: "service", title: "Implants", md: "# Implants\n\nImplants start at ₹25,000 per tooth, crown included." },
};

let profileCalls = 0;

function fakeVendors() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const ok = (p: unknown) => new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("openrouter.ai")) {
      return ok({ data: (body.input as string[]).map((_, i) => ({ index: i, embedding: Array.from({ length: 1024 }, (_, d) => ((d * (i + 1)) % 5) / 5) })), usage: { total_tokens: 10, cost: 0.000001 } });
    }
    const task = (body.metadata?.task ?? body.text?.format?.name) as string;
    const user = (body.input as Array<{ content: Array<{ text?: string }> }>).at(-1)!.content.map((c) => c.text ?? "").join("");
    let output: unknown;
    if (task === "chunk_context") {
      output = { contexts: [...user.matchAll(/<source_material id="(c\d+)"/g)].map((m) => ({ id: m[1], context: `About ${m[1]}.` })) };
    } else if (task === "page_summary") {
      output = { summary: user.includes("Implants start") ? "Implants from ₹25,000." : "ABC Dental, Pune, since 2009.", entities: ["Implants"] };
    } else if (task === "fact_extract") {
      output = user.includes("Implants start")
        ? { facts: [{ type: "price", subject: "Implants", value: "₹25,000 per tooth", quote: "Implants start at ₹25,000 per tooth", chunk: "c0", confidence: 0.9 }] }
        : { facts: [] };
    } else if (task === "profile_synthesis") {
      // The profile grammar is too large for providers, so its schema travels in the prompt.
      const asks = JSON.stringify(body.input);
      if (body.text !== undefined || !asks.includes("json_schema") || !asks.includes("proofPoints")) {
        throw new Error("profile_synthesis should send its schema in the prompt, not as text.format");
      }
      profileCalls++;
      const sourceIds = [...user.matchAll(/<source_material id="(s:[^"]+)"/g)].map((m) => m[1]);
      const factIds = [...user.matchAll(/(f:[a-z0-9]+) \| price/g)].map((m) => m[1]);
      output = base({
        offerings: [
          { name: "Implants", category: "Restorative", description: "Implants.", priceInfo: "₹25,000 per tooth", url: "https://abc.example/implants", differentiators: [], sourceIds: [...sourceIds, "s:bogus"] },
        ],
        positioning: { usp: [], proofPoints: [{ claim: "Implants from ₹25,000", factId: factIds[0] ?? null }], competitorsNamed: [] },
        conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
        linkTargets: [{ url: "https://abc.example/implants", title: "Implants", pageType: "service", priority: 1 }],
      });
    } else throw new Error(`unexpected task ${task}`);
    // Long tasks (profile_synthesis) stream: answer with the SSE events the gateway reads.
    if (body.stream) {
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const sse =
        event("response.output_text.delta", { delta: JSON.stringify(output) }) +
        event("response.completed", {
          response: { id: "r", status: "completed", model: "anthropic/x", usage: { input_tokens: 100, output_tokens: 50 }, cost: { total: 0.001 } },
        });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return ok({
      id: "resp", model: "anthropic/x", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      usage: { input_tokens: 100, output_tokens: 50 }, cost: { total: 0.001 },
    });
  });
}

beforeEach(() => {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  profileCalls = 0;
  fakeVendors();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.CONCENTRATE_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

async function ingestingSite(t: T) {
  const owner = await seedOrg(t, "abc");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abc.example", timezone: "Asia/Kolkata", locale: { language: "en", countryCode: "IN" } });
  await t.run(async (ctx) => {
    await ctx.db.patch(siteId, { status: "ingesting" });
    await ctx.db.insert("brandKits", {
      orgId: owner.orgId, siteId, colors: [], imageStyle: "photo", bannedWords: ["cheap"], bannedClaims: [], requiredDisclaimers: [], mediaLibrary: [], updatedAt: 0,
    });
    for (const [url, p] of Object.entries(PAGES)) {
      const markdownStorageId = await ctx.storage.store(new Blob([p.md]));
      await ctx.db.insert("sources", {
        orgId: owner.orgId, siteId, kind: "page", url, pageType: p.type, title: p.title, priority: 1, status: "fetched",
        markdownStorageId, contentHash: url, createdAt: 0, updatedAt: 0,
      });
    }
  });
  return { owner, siteId };
}

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

describe("brainBuild", () => {
  test("processes every source, writes a checked draft profile, and moves the site to brain_review", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { siteId } = await ingestingSite(t);
    await t.run(async (ctx) => {
      const site = (await ctx.db.get(siteId))!;
      await startBrainBuild(ctx, site);
    });
    await drain(t);

    const out = await t.run(async (ctx) => ({
      site: await ctx.db.get(siteId),
      sources: await ctx.db.query("sources").withIndex("by_site_status", (q) => q.eq("siteId", siteId)).collect(),
      profiles: await ctx.db.query("businessProfiles").withIndex("by_site_version", (q) => q.eq("siteId", siteId)).collect(),
      facts: await ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).collect(),
      run: await ctx.db.query("workflowRuns").collect(),
      state: await ctx.db.query("brainState").withIndex("by_site", (q) => q.eq("siteId", siteId)).unique(),
    }));
    expect(out.site?.status).toBe("brain_review");
    expect(out.sources.map((s) => s.status)).toEqual(["processed", "processed"]);
    expect(profileCalls).toBe(1);
    expect(out.profiles).toHaveLength(1);
    const p = out.profiles[0];
    expect(p).toMatchObject({ version: 1, status: "draft" });
    const data = p.data as BusinessProfile;
    // Real source ids only, the real fact id kept, the brand kit's banned word merged in.
    expect(data.offerings[0].sourceIds.sort()).toEqual(out.sources.map((s) => s._id as string).sort());
    expect(data.positioning.proofPoints[0].factId).toBe(out.facts.find((f) => f.type === "price")!._id);
    expect(data.rules.bannedWords.map((w) => w.toLowerCase())).toContain("cheap");
    expect(data.voice.sampleParagraphs).toEqual(["We have cared for Pune's smiles since 2009."]);
    expect(out.state?.lastSynthesisAt).toBeTypeOf("number");
    expect(out.run.find((r) => r.name === "brainBuild")).toMatchObject({ status: "completed" });
  });

  test("a second synthesis supersedes the unconfirmed draft", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { siteId } = await ingestingSite(t);
    await t.run(async (ctx) => startBrainBuild(ctx, (await ctx.db.get(siteId))!));
    await drain(t);
    await t.action(internal.brain.profile.synthesize, { siteId });
    const profiles = await t.run((ctx) => ctx.db.query("businessProfiles").withIndex("by_site_version", (q) => q.eq("siteId", siteId)).collect());
    expect(profiles.map((p) => [p.version, p.status])).toEqual([
      [1, "superseded"],
      [2, "draft"],
    ]);
  });

  test("with nothing processable the build fails and the site stays ingesting", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { siteId } = await ingestingSite(t);
    await t.run(async (ctx) => {
      for (const s of await ctx.db.query("sources").collect()) await ctx.db.patch(s._id, { status: "fetch_failed" as const });
    });
    await t.run(async (ctx) => startBrainBuild(ctx, (await ctx.db.get(siteId))!));
    await drain(t);
    const out = await t.run(async (ctx) => ({ site: await ctx.db.get(siteId), runs: await ctx.db.query("workflowRuns").collect() }));
    expect(out.site?.status).toBe("ingesting");
    expect(out.runs.find((r) => r.name === "brainBuild")).toMatchObject({ status: "failed" });
    expect(profileCalls).toBe(0);
  });
});

