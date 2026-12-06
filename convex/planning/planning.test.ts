import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { TopicCardOutput } from "../ai/prompts/topicPlan";
import type { BusinessProfile } from "../brain/types";
import { expectAppError, newTest, seedOrg, type T } from "../test.helpers";

vi.setConfig({ testTimeout: 30_000 });

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: null },
  offerings: [{ name: "Implants", category: "Restorative", description: "Titanium implants.", priceInfo: "₹25,000", url: "https://acme.example/implants", differentiators: [], sourceIds: [] }],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [{ persona: "Adults missing teeth", painPoints: ["cost"], goals: [], objections: [], sophistication: "novice" }],
  positioning: { usp: [], proofPoints: [], competitorsNamed: [] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: { text: "Book a visit", url: "https://acme.example/book" }, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [{ url: "https://acme.example/implants", title: "Implants", pageType: "service", priority: 1 }],
  contentPillars: [{ name: "Restorative dentistry", description: "Fixing teeth", relatedOfferings: ["Implants"] }],
  gaps: [],
};

const card = (cluster: string, title: string): TopicCardOutput => ({
  cluster,
  kind: "new",
  refreshTargetUrl: null,
  titleOptions: [title, `${title} explained`, `What is ${title}?`],
  primaryKeyword: title.toLowerCase(),
  secondaryKeywords: [],
  questionsToAnswer: ["How much?"],
  searchIntent: "commercial",
  funnelStage: "mofu",
  contentType: "cost-guide",
  targetPersona: "Adults missing teeth",
  angle: "Real prices",
  positioningNote: "15 years",
  pillar: "Restorative dentistry",
  offeringsToFeature: ["Implants"],
  cta: { text: "Book", url: "https://acme.example/book" },
  internalLinkTargets: ["https://acme.example/implants"],
});

/** Answers topic_plan (streamed, as the gateway asks for it) and records what the prompt said. */
function fakeOpus(cards: TopicCardOutput[]) {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  const prompts: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.metadata?.task !== "topic_plan") throw new Error(`unexpected task ${body.metadata?.task}`);
    prompts.push(JSON.stringify(body.input));
    const output = { topics: cards };
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const sse =
      event("response.output_text.delta", { delta: JSON.stringify(output) }) +
      event("response.completed", {
        response: { id: "r", status: "completed", model: "anthropic/x", usage: { input_tokens: 1000, output_tokens: 500 }, cost: { total: 0.25 } },
      });
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  return prompts;
}

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

/** A live site with a confirmed profile, a completed keyword run with 3 scored clusters, and one blog post. */
async function setup(t: T, opts: { clusters?: boolean } = {}) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "Asia/Kolkata", locale: { language: "en", countryCode: "IN" } });
  const o = { orgId: owner.orgId, siteId };
  const clusterIds = await t.run(async (ctx) => {
    for (const j of await ctx.db.system.query("_scheduled_functions").collect()) if (j.state.kind === "pending") await ctx.scheduler.cancel(j._id);
    await ctx.db.insert("businessProfiles", { ...o, version: 1, data: PROFILE, status: "confirmed", generatedBy: "run1", createdAt: 0 });
    await ctx.db.patch(siteId, { status: "active", profileVersion: 1 });
    await ctx.db.insert("contentInventory", {
      ...o, url: "https://acme.example/blog/implant-care", title: "Caring for implants", summary: "Daily care tips.", primaryTopic: "implant care",
      ours: false, embedding: new Array(1024).fill(0), embeddingModel: "m", vectorKey: "k", publishedAt: 1, updatedAt: 0,
    });
    if (opts.clusters === false) return [];
    const runId = await ctx.db.insert("seoRuns", { ...o, trigger: "onboarding", status: "completed", stage: "done", stats: {}, costUsd: 1, startedAt: 1 });
    const ids: Id<"clusters">[] = [];
    for (const [i, name] of ["Implant cost", "Implants vs bridges", "Implant pain"].entries()) {
      const primary = name.toLowerCase();
      const id = await ctx.db.insert("clusters", {
        ...o, name, primaryKeyword: primary, keywords: [primary, `${primary} pune`], method: "serp", runId, status: "active",
        score: 100 - i * 30, inputs: { volume: 500 - i * 100, kd: 10 + i, trafficPotential: 35, relevance: 0.9, intentValue: 0.8, winnability: 1, freshness: 1 },
      });
      await ctx.db.insert("siteKeywords", { ...o, keyword: primary, source: "expansion", volume: 400, kd: 10, intent: "commercial", funnel: "mofu", clusterId: id, excluded: false, runId });
      ids.push(id);
    }
    return ids;
  });
  return { owner, siteId, clusterIds };
}

const topicsOf = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("topics").withIndex("by_site_status", (q) => q.eq("siteId", siteId)).collect());
const runsOf = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("planningRuns").withIndex("by_site_at", (q) => q.eq("siteId", siteId)).collect());

describe("topicPlanning (M08.2)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("plans the backlog: inputs in the prompt, checked cards saved as proposed, cost recorded", async () => {
    const t = newTest();
    const { siteId, clusterIds } = await setup(t);
    const prompts = fakeOpus([card("c1", "Implant cost"), card("c2", "Implants vs bridges"), card("c7", "Invented cluster")]);

    const planningRunId = await t.mutation(internal.planning.internal.startForSite, { siteId, reason: "initial" });
    expect(planningRunId).not.toBeNull();
    await drain(t);

    // The prompt carried the clusters with refs, the inventory, the profile and the count (2/week × 3 weeks).
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("c1 | Implant cost | implant cost | 500 | 10 | commercial | mofu | 100");
    expect(prompts[0]).toContain("https://acme.example/blog/implant-care | Caring for implants");
    expect(prompts[0]).toContain("Restorative dentistry");
    expect(prompts[0]).toContain("Write 6 topic cards.");

    const topics = await topicsOf(t, siteId);
    expect(topics.map((x) => [x.chosenTitle, x.clusterId, x.status])).toEqual([
      ["Implant cost", clusterIds[0], "proposed"],
      ["Implants vs bridges", clusterIds[1], "proposed"],
    ]);
    expect(topics[0]).toMatchObject({ planningRunId, scores: { opportunity: 100, volume: 500 }, cta: { url: "https://acme.example/book" } });

    const [run] = await runsOf(t, siteId);
    expect(run).toMatchObject({ status: "completed", reason: "initial", requested: 6, produced: 2, rejectedByGuards: 1, costUsd: 0.25 });
  });

  test("saving is once per run; one run at a time; the backlog decides the count", async () => {
    const t = newTest();
    const { siteId } = await setup(t);
    const prompts = fakeOpus([card("c1", "Implant cost")]);
    const planningRunId = (await t.mutation(internal.planning.internal.startForSite, { siteId }))!;
    expect(await t.mutation(internal.planning.internal.startForSite, { siteId })).toBeNull();
    await drain(t);

    // Re-running the step after the save calls nothing and saves nothing.
    expect(await t.action(internal.planning.generate.plan, { planningRunId })).toEqual({ produced: 1, rejected: 0 });
    expect(prompts).toHaveLength(1);
    expect(await topicsOf(t, siteId)).toHaveLength(1);

    // 6 wanted, 1 proposed → the next run asks for 5; an explicit count wins.
    await t.mutation(internal.planning.internal.startForSite, { siteId });
    await drain(t);
    expect(prompts[1]).toContain("Write 5 topic cards.");
    expect(prompts[1]).toContain("Implant cost | implant cost | proposed");
    await t.mutation(internal.planning.internal.startForSite, { siteId, count: 1 });
    await drain(t);
    expect(prompts[2]).toContain("Write 1 topic card.");
  });

  test("needs keyword research; nothing to plan when the backlog is full", async () => {
    const t = newTest();
    const { siteId } = await setup(t, { clusters: false });
    fakeOpus([]);
    await expectAppError(t.mutation(internal.planning.internal.startForSite, { siteId }), "INVALID_TRANSITION");

    const full = newTest();
    const { siteId: s2, clusterIds } = await setup(full);
    await full.run(async (ctx) => {
      const site = (await ctx.db.get(s2))!;
      for (let i = 0; i < 6; i++) {
        await ctx.db.insert("topics", {
          orgId: site.orgId, siteId: s2, clusterId: clusterIds[0], kind: "new", titleOptions: ["t"], chosenTitle: `t${i}`, primaryKeyword: "k",
          secondaryKeywords: [], questionsToAnswer: [], searchIntent: "commercial", funnelStage: "mofu", contentType: "guide", targetPersona: "p",
          angle: "a", positioningNote: "n", offeringsToFeature: [], cta: { text: "c", url: "u" }, internalLinkTargets: [], tier: "standard",
          tierReasons: [], evidenceHints: [], scores: { opportunity: 1, relevance: 1, kd: 1, volume: 1 }, source: "keyword_research", status: "approved",
        });
      }
    });
    expect(await full.mutation(internal.planning.internal.startForSite, { siteId: s2 })).toBeNull();
  });
});
