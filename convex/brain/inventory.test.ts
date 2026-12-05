import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, type T } from "../test.helpers";
import { isInventoryPost, titleFromUrl } from "./inventory";

let calls: Array<{ url: string; task?: string; user?: string; input?: string[] }>;

/** The fake concentrate.ai + OpenRouter. inventory_summary answers every post it is sent. */
function fakeVendors() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const ok = (p: unknown) => new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("openrouter.ai")) {
      calls.push({ url, input: body.input });
      return ok({
        model: "voyage-4-large",
        data: (body.input as string[]).map((_, i) => ({ index: i, embedding: Array.from({ length: 1024 }, (_, d) => ((d + i) % 3) / 3) })),
        usage: { total_tokens: 20, cost: 0.000002 },
      });
    }
    const task = body.text?.format?.name as string;
    const user = (body.input as Array<{ content: Array<{ text?: string }> }>).at(-1)!.content.map((c) => c.text ?? "").join("");
    calls.push({ url, task, user });
    if (task !== "inventory_summary") throw new Error(`unexpected task ${task}`);
    const ids = [...user.matchAll(/<source_material id="(p\d+)"/g)].map((m) => m[1]);
    // The model writes a summary even for title-only posts; the build must blank those.
    const output = { posts: ids.map((id) => ({ id, primaryTopic: ` topic  ${id} `, summary: `Model summary of ${id}. Second sentence.` })) };
    return ok({
      id: "resp", model: "anthropic/claude-haiku-5-5", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      usage: { input_tokens: 100, output_tokens: 50 }, cost: { total: 0.0001 },
    });
  });
}

beforeEach(() => {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  calls = [];
  fakeVendors();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CONCENTRATE_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

const ORIGIN = "https://abc.example";

async function seedSite(t: T) {
  const owner = await seedOrg(t, "abc");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "abc.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const ids = await t.run(async (ctx) => {
    const base = { orgId: owner.orgId, siteId, kind: "page" as const, priority: 1, createdAt: 0, updatedAt: 0 };
    const withBody = await ctx.db.insert("sources", {
      ...base, url: `${ORIGIN}/blog/implant-cost`, pageType: "blog_post", status: "processed", title: "How much do implants cost?", publishedAt: 1_700_000_000_000,
    });
    await ctx.db.insert("sourceSummaries", {
      orgId: owner.orgId, siteId, sourceId: withBody, summary: "Implants at ABC Dental cost ₹25,000 per tooth.", entities: [], contentHash: "h1",
    });
    const titleOnly = await ctx.db.insert("sources", {
      ...base, url: `${ORIGIN}/blog/whitening-tips`, pageType: "blog_post", status: "skipped", skipReason: "inventory_only", discoveredTitle: "Whitening tips", lastmod: 1_600_000_000_000,
    });
    const noTitle = await ctx.db.insert("sources", {
      ...base, url: `${ORIGIN}/blog/braces-for-adults/`, pageType: "blog_post", status: "skipped", skipReason: "budget",
    });
    // Not in the inventory: blocked by robots, a dead link, not a post.
    await ctx.db.insert("sources", { ...base, url: `${ORIGIN}/blog/private`, pageType: "blog_post", status: "skipped", skipReason: "robots" });
    await ctx.db.insert("sources", { ...base, url: `${ORIGIN}/blog/gone`, pageType: "blog_post", status: "fetch_failed", httpStatus: 404 });
    await ctx.db.insert("sources", { ...base, url: `${ORIGIN}/implants`, pageType: "service", status: "processed", title: "Implants" });
    return { withBody, titleOnly, noTitle };
  });
  return { owner, siteId, ...ids };
}

async function inventory(t: T, siteId: Id<"sites">) {
  const rows = await t.run((ctx) => ctx.db.query("contentInventory").withIndex("by_site_url", (q) => q.eq("siteId", siteId)).collect());
  return new Map(rows.map((r) => [r.url, r]));
}

describe("inventory.build", () => {
  test("summarises and embeds every live blog post; title-only posts get no summary", async () => {
    const t = newTest();
    const { siteId } = await seedSite(t);
    const r = await t.action(internal.brain.inventory.build, { siteId });
    expect(r).toEqual({ posts: 3, upToDate: 0, inserted: 3, updated: 0, deleted: 0, truncated: false });

    const rows = await inventory(t, siteId);
    expect([...rows.keys()].sort()).toEqual([`${ORIGIN}/blog/braces-for-adults/`, `${ORIGIN}/blog/implant-cost`, `${ORIGIN}/blog/whitening-tips`]);

    const body = rows.get(`${ORIGIN}/blog/implant-cost`)!;
    expect(body).toMatchObject({
      title: "How much do implants cost?",
      ours: false,
      publishedAt: 1_700_000_000_000,
      embeddingModel: "mongodb/voyage-4-large",
      vectorKey: `${siteId}|mongodb/voyage-4-large`,
    });
    expect(body.summary).toMatch(/^Model summary of p\d\. Second sentence\.$/);
    expect(body.primaryTopic).toMatch(/^topic p\d$/);
    expect(body.embedding).toHaveLength(1024);

    expect(rows.get(`${ORIGIN}/blog/whitening-tips`)).toMatchObject({ title: "Whitening tips", summary: "", publishedAt: 1_600_000_000_000 });
    expect(rows.get(`${ORIGIN}/blog/braces-for-adults/`)).toMatchObject({ title: "Braces for adults", summary: "" });

    // One Haiku call for the batch; the post's page summary is its input. One embedding call of title + summary.
    const llm = calls.filter((c) => c.task);
    expect(llm).toHaveLength(1);
    expect(llm[0].user).toContain("Implants at ABC Dental cost ₹25,000 per tooth.");
    expect(llm[0].user).toContain("(title only)");
    const embeds = calls.filter((c) => c.input);
    expect(embeds).toHaveLength(1);
    expect(embeds[0].input).toContain(`How much do implants cost?\n\n${body.summary}`);
    expect(embeds[0].input).toContain("Whitening tips");

    const runs = await t.run((ctx) => ctx.db.query("aiRuns").collect());
    expect(runs.map((x) => x.task).sort()).toEqual(["embed", "inventory_summary"]);
  });

  test("a rebuild of an unchanged site makes no calls; changed and removed posts are handled", async () => {
    const t = newTest();
    const { siteId, owner, withBody, titleOnly } = await seedSite(t);
    await t.action(internal.brain.inventory.build, { siteId });
    calls = [];

    expect(await t.action(internal.brain.inventory.build, { siteId })).toEqual({ posts: 3, upToDate: 3, inserted: 0, updated: 0, deleted: 0, truncated: false });
    expect(calls).toHaveLength(0);

    // The post's page summary changed; another post was removed; a post we published exists.
    await t.run(async (ctx) => {
      const s = await ctx.db.query("sourceSummaries").withIndex("by_source", (q) => q.eq("sourceId", withBody)).unique();
      await ctx.db.patch(s!._id, { summary: "Implants now cost ₹28,000." });
      await ctx.db.patch(titleOnly, { skipReason: "removed" });
      await ctx.db.insert("contentInventory", {
        orgId: owner.orgId, siteId, url: `${ORIGIN}/blog/ours`, title: "Ours", summary: "", primaryTopic: "ours", ours: true,
        embedding: Array(1024).fill(0), embeddingModel: "mongodb/voyage-4-large", vectorKey: "x", updatedAt: 0,
      });
    });
    const r = await t.action(internal.brain.inventory.build, { siteId });
    expect(r).toEqual({ posts: 2, upToDate: 1, inserted: 0, updated: 1, deleted: 1, truncated: false });
    const llm = calls.filter((c) => c.task);
    expect(llm).toHaveLength(1);
    expect(llm[0].user).toContain("Implants now cost ₹28,000.");
    expect(llm[0].user).not.toContain("Braces");

    const rows = await inventory(t, siteId);
    expect(rows.has(`${ORIGIN}/blog/whitening-tips`)).toBe(false);
    expect(rows.get(`${ORIGIN}/blog/ours`)).toMatchObject({ ours: true, title: "Ours" });
  });

  test("a new embedding model rebuilds every row", async () => {
    const t = newTest();
    const { siteId, owner } = await seedSite(t);
    await t.action(internal.brain.inventory.build, { siteId });
    await t.run(async (ctx) => {
      await ctx.db.insert("brainState", { orgId: owner.orgId, siteId, embeddingModel: "mongodb/voyage-4-lite", updatedAt: 0 });
    });
    const r = await t.action(internal.brain.inventory.build, { siteId });
    expect(r).toMatchObject({ upToDate: 0, updated: 3 });
    const rows = await inventory(t, siteId);
    for (const row of rows.values()) expect(row).toMatchObject({ embeddingModel: "mongodb/voyage-4-lite", vectorKey: `${siteId}|mongodb/voyage-4-lite` });
  });

  test("stops at brain.inventoryMaxPosts", async () => {
    const t = newTest();
    const { siteId } = await seedSite(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("settings", { key: "brain.inventoryMaxPosts", scope: "global", value: 2, updatedAt: 0 } as never);
    });
    const r = await t.action(internal.brain.inventory.build, { siteId });
    expect(r).toMatchObject({ posts: 2, inserted: 2, truncated: true });
  });
});

describe("helpers", () => {
  test("isInventoryPost keeps live blog posts only", () => {
    const post = { url: `${ORIGIN}/blog/a`, pageType: "blog_post", status: "processed" as const, skipReason: undefined, httpStatus: undefined };
    expect(isInventoryPost(post)).toBe(true);
    expect(isInventoryPost({ ...post, status: "skipped", skipReason: "inventory_only" })).toBe(true);
    expect(isInventoryPost({ ...post, status: "fetch_failed", httpStatus: 503 })).toBe(true);
    expect(isInventoryPost({ ...post, status: "fetch_failed", httpStatus: 410 })).toBe(false);
    expect(isInventoryPost({ ...post, status: "skipped", skipReason: "removed" })).toBe(false);
    expect(isInventoryPost({ ...post, pageType: "service" })).toBe(false);
    expect(isInventoryPost({ ...post, url: undefined })).toBe(false);
  });

  test("titleFromUrl reads the last path segment", () => {
    expect(titleFromUrl("https://abc.example/blog/dental-implant-cost/")).toBe("Dental implant cost");
    expect(titleFromUrl("https://abc.example/2024/05/caf%C3%A9_menu.html")).toBe("Café menu");
    expect(titleFromUrl("https://abc.example/")).toBe("https://abc.example/");
  });
});
