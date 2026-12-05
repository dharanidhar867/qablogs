import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, type T } from "../test.helpers";
import { detachSource, factKey, normalise, quoteFound } from "./facts";

describe("normalise and factKey", () => {
  test("currency words, separators, dashes and case don't change the key", () => {
    expect(normalise("Rs. 25,000 – Rs 45,000")).toBe(normalise("₹25000-₹45000"));
    expect(normalise("INR 1,00,000")).toBe(normalise("₹100000"));
    expect(factKey("price", "Dental Implants", "₹25,000")).toBe(factKey("price", "dental implants", "Rs 25000"));
    expect(factKey("price", "Implants", "₹25,000")).not.toBe(factKey("price", "Implants", "₹26,000"));
    expect(factKey("price", "Implants", "₹25,000")).not.toBe(factKey("count", "Implants", "₹25,000"));
  });
  test("decimals survive, sentence dots don't", () => {
    expect(normalise("Rated 4.8.")).toBe("rated 4.8");
  });
});

describe("quoteFound", () => {
  test("ignores case, spacing, emphasis and curly quotes", () => {
    const text = "Implants **start at ₹25,000** per tooth.\nWe’re open daily.";
    expect(quoteFound("start at ₹25,000 per tooth", text)).toBe(true);
    expect(quoteFound("we're open daily", text)).toBe(true);
    expect(quoteFound("start at ₹20,000", text)).toBe(false);
    expect(quoteFound("a", text)).toBe(false);
  });
});

async function setup(t: T) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "US" } });
  const [page, doc] = await t.run(async (ctx) => {
    const base = { orgId: owner.orgId, siteId, priority: 1, status: "processed" as const, createdAt: 0, updatedAt: 0 };
    return [
      await ctx.db.insert("sources", { ...base, kind: "page", pageType: "pricing", url: "https://acme.example/prices" }),
      await ctx.db.insert("sources", { ...base, kind: "document", pageType: "document", fileName: "prices.pdf" }),
    ];
  });
  return { orgId: owner.orgId, siteId, page, doc };
}

const fact = (type: "price" | "award", subject: string, value: string) => ({ type, subject, value, quote: `${subject} ${value}`, confidence: 0.9 });
const allFacts = (t: T, siteId: Id<"sites">) =>
  t.run(async (ctx) => ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).collect());

describe("merge", () => {
  test("the same fact from two sources is one row with both sources and the higher trust", async () => {
    const t = newTest();
    const { orgId, siteId, page, doc } = await setup(t);
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹25,000")] });
    const r = await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: doc, trust: "document", facts: [fact("price", "implants", "Rs 25000")] });
    expect(r).toEqual({ inserted: 0, merged: 1, conflicts: 0 });
    const facts = await allFacts(t, siteId);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ sourceIds: [page, doc], trust: "document", status: "extracted" });
  });

  test("a different price for the same subject is a conflict on both sides", async () => {
    const t = newTest();
    const { orgId, siteId, page, doc } = await setup(t);
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹25,000")] });
    const r = await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: doc, trust: "document", facts: [fact("price", "Implants", "₹30,000")] });
    expect(r.conflicts).toBe(1);
    const facts = await allFacts(t, siteId);
    expect(facts.map((f) => f.status)).toEqual(["conflict", "conflict"]);
    expect(facts[0].conflictWith).toEqual([facts[1]._id]);
    expect(facts[1].conflictWith).toEqual([facts[0]._id]);
  });

  test("many-valued types (awards) never conflict", async () => {
    const t = newTest();
    const { orgId, siteId, page } = await setup(t);
    await t.mutation(internal.brain.facts.merge, {
      orgId, siteId, sourceId: page, trust: "site",
      facts: [fact("award", "ABC Dental", "Best Clinic 2024"), fact("award", "ABC Dental", "Patient Choice 2025")],
    });
    expect((await allFacts(t, siteId)).map((f) => f.status)).toEqual(["extracted", "extracted"]);
  });

  test("an owner-verified value stays verified when a scraped one disagrees", async () => {
    const t = newTest();
    const { orgId, siteId, page } = await setup(t);
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, trust: "owner", status: "verified", facts: [fact("price", "Implants", "₹28,000")] });
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹25,000")] });
    const facts = await allFacts(t, siteId);
    expect(facts.find((f) => f.trust === "owner")?.status).toBe("verified");
    expect(facts.find((f) => f.trust === "site")?.status).toBe("conflict");
  });

  test("a rejected fact isn't brought back by finding it again", async () => {
    const t = newTest();
    const { orgId, siteId, page } = await setup(t);
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹1")] });
    await t.run(async (ctx) => {
      const [f] = await ctx.db.query("facts").collect();
      await ctx.db.patch(f._id, { status: "rejected" });
    });
    const r = await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹1")] });
    expect(r).toEqual({ inserted: 0, merged: 0, conflicts: 0 });
    expect((await allFacts(t, siteId)).map((f) => f.status)).toEqual(["rejected"]);
  });

  test("detaching a source deletes facts only it supported and clears their conflicts", async () => {
    const t = newTest();
    const { orgId, siteId, page, doc } = await setup(t);
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: page, trust: "site", facts: [fact("price", "Implants", "₹25,000"), fact("award", "ABC", "Best 2024")] });
    await t.mutation(internal.brain.facts.merge, { orgId, siteId, sourceId: doc, trust: "document", facts: [fact("price", "Implants", "₹30,000"), fact("award", "ABC", "Best 2024")] });
    await t.run(async (ctx) => {
      await detachSource(ctx, siteId, page);
    });
    const facts = await allFacts(t, siteId);
    expect(facts.map((f) => [f.value, f.status, f.sourceIds]).sort()).toEqual([
      ["Best 2024", "extracted", [doc]],
      ["₹30,000", "extracted", [doc]],
    ]);
    expect(facts.find((f) => f.value === "₹30,000")?.conflictWith).toBeUndefined();
  });
});
