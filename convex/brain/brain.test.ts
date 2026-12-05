import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { jsonSchemaFor } from "../ai/gateway";
import { newTest, seedOrg } from "../test.helpers";
import { vectorKey, vectorTypeKey } from "./keys";
import { EMBEDDING_DIMENSIONS } from "./schema";
import { businessProfileSchema, parseBusinessProfile, trustForSourceKind, type BusinessProfile } from "./types";

const SAMPLE_PROFILE: BusinessProfile = {
  identity: {
    name: "ABC Dental",
    legalName: null,
    tagline: "Gentle dentistry in Pune",
    foundedYear: 2009,
    businessType: "clinic",
    industry: "healthcare",
    subIndustry: "dentistry",
  },
  offerings: [
    {
      name: "Dental implants",
      category: "Restorative",
      description: "Titanium implants with a ceramic crown.",
      priceInfo: "₹25,000–₹45,000 per implant",
      url: "https://abc.example/implants",
      differentiators: ["Same-day consultation"],
      sourceIds: ["src1"],
    },
  ],
  locations: [{ city: "Pune", region: "Maharashtra", country: "IN", serviceArea: null, isHQ: true }],
  audiences: [
    { persona: "Adults missing teeth", painPoints: ["cost"], goals: ["natural look"], objections: ["pain"], sophistication: "novice" },
  ],
  positioning: { usp: ["15 years of implants"], proofPoints: [{ claim: "2,000 implants placed", factId: null }], competitorsNamed: [] },
  voice: {
    tone: ["warm", "reassuring"],
    formality: 3,
    perspective: "we",
    readingLevel: "plain, grade 8",
    doList: ["explain costs plainly"],
    dontList: ["promise painless treatment"],
    sampleParagraphs: ["We know a missing tooth affects more than your smile."],
  },
  rules: { bannedWords: [], bannedClaims: ["painless"], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: { text: "Book a consultation", url: "https://abc.example/book" }, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [{ url: "https://abc.example/implants", title: "Dental implants", pageType: "service", priority: 1 }],
  contentPillars: [{ name: "Implants", description: "All about implants", relatedOfferings: ["Dental implants"] }],
  gaps: [{ offering: "Dental implants", reason: "no blog post yet" }],
};

describe("BusinessProfile schema", () => {
  test("a complete profile parses", () => {
    expect(parseBusinessProfile(SAMPLE_PROFILE)).toEqual(SAMPLE_PROFILE);
  });

  test("missing fields, out-of-range formality and an empty name are rejected", () => {
    const noIdentity: Partial<BusinessProfile> = { ...SAMPLE_PROFILE };
    delete noIdentity.identity;
    expect(() => parseBusinessProfile(noIdentity)).toThrow(/identity/);
    expect(() => parseBusinessProfile({ ...SAMPLE_PROFILE, voice: { ...SAMPLE_PROFILE.voice, formality: 7 } })).toThrow(/formality/);
    expect(() => parseBusinessProfile({ ...SAMPLE_PROFILE, identity: { ...SAMPLE_PROFILE.identity, name: " " } })).toThrow(/name/);
  });

  test("its JSON schema suits strict structured output: closed objects, every field required", () => {
    const problems: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      const n = node as Record<string, unknown>;
      if (n.type === "object" || (Array.isArray(n.type) && n.type.includes("object"))) {
        if (n.additionalProperties !== false) problems.push(`${path}: additionalProperties`);
        const props = Object.keys((n.properties as object) ?? {});
        const required = new Set((n.required as string[]) ?? []);
        for (const p of props) if (!required.has(p)) problems.push(`${path}.${p}: not required`);
      }
      for (const [k, child] of Object.entries(n)) {
        if (Array.isArray(child)) child.forEach((c, i) => walk(c, `${path}.${k}[${i}]`));
        else walk(child, `${path}.${k}`);
      }
    };
    walk(jsonSchemaFor(businessProfileSchema), "$");
    expect(problems).toEqual([]);
  });
});

describe("trust and vector keys", () => {
  test("trust follows the source kind", () => {
    expect(trustForSourceKind("owner_input")).toBe("owner");
    expect(trustForSourceKind("document")).toBe("document");
    expect(trustForSourceKind("page")).toBe("site");
  });

  test("keys combine site, model and page type", () => {
    const site = "s1" as Id<"sites">;
    expect(vectorKey(site, "mongodb/voyage-4-large")).toBe("s1|mongodb/voyage-4-large");
    expect(vectorTypeKey(site, "mongodb/voyage-4-large", "pricing")).toBe("s1|mongodb/voyage-4-large|pricing");
    expect(vectorKey(site, "m")).not.toBe(vectorKey("s2" as Id<"sites">, "m"));
  });
});

describe("brain tables", () => {
  test("accept a chunk, a fact, a summary, a profile and an inventory row", async () => {
    const t = newTest();
    const owner = await seedOrg(t, "acme");
    const siteId = await owner.as.mutation(api.sites.public.create, {
      url: "acme.example",
      timezone: "UTC",
      locale: { language: "en", countryCode: "US" },
    });
    const model = "mongodb/voyage-4-large";
    const embedding = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i % 7) / 7);

    await t.run(async (ctx) => {
      const now = Date.now();
      const orgId = owner.orgId;
      const sourceId = await ctx.db.insert("sources", {
        orgId, siteId, kind: "page", url: "https://acme.example/pricing", pageType: "pricing",
        priority: 1, status: "fetched", createdAt: now, updatedAt: now,
      });
      await ctx.db.insert("brainState", { orgId, siteId, embeddingModel: model, updatedAt: now });
      const chunkId = await ctx.db.insert("chunks", {
        orgId, siteId, sourceId, pageType: "pricing", headingPath: "Pricing > Implants", position: 0,
        text: "Implants cost ₹25,000.", contextPrefix: "From Acme's pricing page.",
        searchText: "From Acme's pricing page.\n\nImplants cost ₹25,000.", tokenCount: 12, embedding,
        embeddingModel: model, vectorKey: vectorKey(siteId, model), vectorTypeKey: vectorTypeKey(siteId, model, "pricing"),
        trust: "site",
      });
      await ctx.db.insert("facts", {
        orgId, siteId, type: "price", subject: "Implants", value: "₹25,000", normalisedKey: "price|implants|25000",
        quote: "Implants cost ₹25,000.", sourceIds: [sourceId], chunkIds: [chunkId], trust: "site",
        confidence: 0.9, status: "extracted", createdAt: now, updatedAt: now,
      });
      await ctx.db.insert("sourceSummaries", { orgId, siteId, sourceId, summary: "Prices.", entities: ["Implants"], contentHash: "h" });
      await ctx.db.insert("businessProfiles", {
        orgId, siteId, version: 1, data: parseBusinessProfile(SAMPLE_PROFILE), status: "draft", generatedBy: "run1", createdAt: now,
      });
      await ctx.db.insert("contentInventory", {
        orgId, siteId, url: "https://acme.example/blog/a", title: "A", summary: "S", primaryTopic: "implants",
        ours: false, embedding, embeddingModel: model, vectorKey: vectorKey(siteId, model), updatedAt: now,
      });
    });

    const counts = await t.run(async (ctx) => ({
      chunks: (await ctx.db.query("chunks").withIndex("by_site", (q) => q.eq("siteId", siteId)).collect()).length,
      facts: (await ctx.db.query("facts").withIndex("by_site_status", (q) => q.eq("siteId", siteId).eq("status", "extracted")).collect()).length,
    }));
    expect(counts).toEqual({ chunks: 1, facts: 1 });
  });
});
