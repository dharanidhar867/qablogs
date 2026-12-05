import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { expectAppError, newTest, seedOrg, signUp, type T } from "../test.helpers";
import { ownerFacts } from "./public";
import type { BusinessProfile } from "./types";

const PROFILE: BusinessProfile = {
  identity: { name: "ABC Dental", legalName: null, tagline: null, foundedYear: 2009, businessType: "clinic", industry: "healthcare", subIndustry: null },
  offerings: [{ name: "Implants", category: "Restorative", description: "Titanium implants.", priceInfo: "₹25,000", url: null, differentiators: [], sourceIds: [] }],
  locations: [{ city: "Pune", region: null, country: "IN", serviceArea: null, isHQ: true }],
  audiences: [],
  positioning: { usp: [], proofPoints: [], competitorsNamed: [] },
  voice: { tone: ["warm"], formality: 3, perspective: "we", readingLevel: "plain", doList: [], dontList: [], sampleParagraphs: [] },
  rules: { bannedWords: [], bannedClaims: [], requiredDisclaimers: [], ymylCategories: ["health"] },
  conversion: { primaryCTA: null, secondaryCTAs: [], leadMagnets: [] },
  linkTargets: [],
  contentPillars: [],
  gaps: [],
};

const withPrice = (price: string): BusinessProfile => ({ ...PROFILE, offerings: [{ ...PROFILE.offerings[0], priceInfo: price }] });

/** An org with a site in brain_review, a v1 draft profile and a scraped price fact. */
async function setup(t: T) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const sourceId = await t.run(async (ctx) => {
    await ctx.db.patch(siteId, { status: "brain_review" });
    await ctx.db.insert("businessProfiles", { orgId: owner.orgId, siteId, version: 1, data: PROFILE, status: "draft", generatedBy: "run1", createdAt: 0 });
    return ctx.db.insert("sources", { orgId: owner.orgId, siteId, kind: "page", pageType: "pricing", priority: 1, status: "processed", createdAt: 0, updatedAt: 0 });
  });
  await t.mutation(internal.brain.facts.merge, {
    orgId: owner.orgId, siteId, sourceId, trust: "site",
    facts: [{ type: "price", subject: "Implants", value: "₹25,000", quote: "Implants ₹25,000", confidence: 0.9 }],
  });
  return { owner, siteId, sourceId };
}

const factsOf = (t: T, siteId: Id<"sites">) =>
  t.run(async (ctx) => ctx.db.query("facts").withIndex("by_site_type", (q) => q.eq("siteId", siteId)).collect());

describe("ownerFacts", () => {
  test("changed prices, a new founding year, new offerings and new places become facts", () => {
    const after: BusinessProfile = {
      ...PROFILE,
      identity: { ...PROFILE.identity, foundedYear: 2008 },
      offerings: [{ ...PROFILE.offerings[0], priceInfo: "₹28,000" }, { ...PROFILE.offerings[0], name: "Whitening", description: "Laser whitening.", priceInfo: null }],
      locations: [...PROFILE.locations, { city: "Mumbai", region: "Maharashtra", country: "IN", serviceArea: null, isHQ: false }],
    };
    expect(ownerFacts(PROFILE, after).map((f) => [f.type, f.subject, f.value])).toEqual([
      ["price", "Implants", "₹28,000"],
      ["offering", "Whitening", "Laser whitening."],
      ["year", "ABC Dental", "Founded in 2008"],
      ["location_detail", "ABC Dental", "Mumbai, Maharashtra, IN"],
    ]);
    expect(ownerFacts(PROFILE, PROFILE)).toEqual([]);
    // Same price written differently isn't a change.
    expect(ownerFacts(PROFILE, withPrice("Rs 25000"))).toEqual([]);
  });
});

describe("getProfile", () => {
  test("shows the draft, its facts and conflicts; members can view but not edit", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    const view = await owner.as.query(api.brain.public.getProfile, { siteId });
    expect(view).toMatchObject({ siteStatus: "brain_review", canEdit: true, confirmedVersion: null, conflicts: [], factCount: 1 });
    expect(view.profile).toMatchObject({ version: 1, status: "draft", editedByOwner: false });

    const m = await signUp(t, "member@example.com");
    await t.run(async (ctx) => {
      await ctx.db.insert("memberships", { orgId: owner.orgId, userId: m.userId, role: "member" });
      await ctx.db.patch(m.userId, { activeOrgId: owner.orgId });
    });
    expect((await m.as.query(api.brain.public.getProfile, { siteId })).canEdit).toBe(false);
    await expectAppError(m.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹1") }));
    await expectAppError(m.as.mutation(api.brain.public.confirmProfile, { siteId, version: 1 }));
  });

  test("another org can't read or change it", async () => {
    const t = newTest();
    const { siteId } = await setup(t);
    const [fact] = await factsOf(t, siteId);
    const other = await seedOrg(t, "rival");
    await expectAppError(other.as.query(api.brain.public.getProfile, { siteId }));
    await expectAppError(other.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: PROFILE }));
    await expectAppError(other.as.mutation(api.brain.public.confirmProfile, { siteId, version: 1 }));
    await expectAppError(other.as.mutation(api.brain.public.resolveConflict, { factId: fact._id, value: "₹1" }));
  });
});

describe("saveProfileEdits", () => {
  test("saves a new draft version; an edited price becomes a verified owner fact", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    expect(await owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹28,000") })).toEqual({ version: 2 });

    const view = await owner.as.query(api.brain.public.getProfile, { siteId });
    expect(view.profile).toMatchObject({ version: 2, status: "draft", editedByOwner: true });
    expect(view.profile!.data.offerings[0].priceInfo).toBe("₹28,000");

    const facts = await factsOf(t, siteId);
    expect(facts.find((f) => f.trust === "owner")).toMatchObject({ type: "price", value: "₹28,000", status: "verified" });
    // The scraped price disagrees: shown to the owner as a conflict.
    expect(facts.find((f) => f.trust === "site")?.status).toBe("conflict");
    expect(view.conflicts).toHaveLength(1);
    expect(view.conflicts[0].options.map((o) => o.value).sort()).toEqual(["₹25,000", "₹28,000"]);

    const versions = await t.run((ctx) => ctx.db.query("businessProfiles").collect());
    expect(versions.map((p) => [p.version, p.status])).toEqual([[1, "superseded"], [2, "draft"]]);
  });

  test("a stale save and an invalid profile are refused; no change saves nothing", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹28,000") });
    await expectAppError(owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹30,000") }), "INVALID_ARGUMENT");
    await expectAppError(
      owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 2, data: { ...PROFILE, voice: { ...PROFILE.voice, formality: 9 } } }),
      "INVALID_ARGUMENT",
    );
    expect(await owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 2, data: withPrice("₹28,000") })).toEqual({ version: 2 });
  });
});

describe("confirmProfile", () => {
  test("confirms the draft, records the version and activates the site", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await owner.as.mutation(api.brain.public.confirmProfile, { siteId, version: 1 });
    const out = await t.run(async (ctx) => ({ site: await ctx.db.get(siteId), profiles: await ctx.db.query("businessProfiles").collect(), audit: await ctx.db.query("auditLog").collect() }));
    expect(out.site).toMatchObject({ status: "active", profileVersion: 1 });
    expect(out.profiles[0]).toMatchObject({ status: "confirmed", confirmedBy: owner.userId });
    expect(out.audit.some((a) => a.action === "profile.confirmed")).toBe(true);

    // A later edit is a new draft; confirming it supersedes v1. The site stays active.
    await owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹28,000") });
    expect((await owner.as.query(api.brain.public.getProfile, { siteId })).confirmedVersion).toBe(1);
    await owner.as.mutation(api.brain.public.confirmProfile, { siteId, version: 2 });
    const profiles = await t.run((ctx) => ctx.db.query("businessProfiles").collect());
    expect(profiles.map((p) => [p.version, p.status])).toEqual([[1, "superseded"], [2, "confirmed"]]);
    expect((await t.run((ctx) => ctx.db.get(siteId)))?.profileVersion).toBe(2);
  });

  test("confirming an old version is refused", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await owner.as.mutation(api.brain.public.saveProfileEdits, { siteId, baseVersion: 1, data: withPrice("₹28,000") });
    await expectAppError(owner.as.mutation(api.brain.public.confirmProfile, { siteId, version: 1 }), "INVALID_ARGUMENT");
  });
});

describe("resolveConflict", () => {
  async function conflicted(t: T) {
    const s = await setup(t);
    await t.mutation(internal.brain.facts.merge, {
      orgId: s.owner.orgId, siteId: s.siteId, sourceId: s.sourceId, trust: "site",
      facts: [{ type: "price", subject: "Implants", value: "₹30,000", quote: "Implants ₹30,000", confidence: 0.9 }],
    });
    const facts = await factsOf(t, s.siteId);
    return { ...s, a: facts.find((f) => f.value === "₹25,000")!, b: facts.find((f) => f.value === "₹30,000")! };
  }

  test("keeping one value verifies it and rejects the other", async () => {
    const t = newTest();
    const { owner, siteId, a, b } = await conflicted(t);
    await owner.as.mutation(api.brain.public.resolveConflict, { factId: a._id, keepFactId: b._id });
    const facts = await factsOf(t, siteId);
    expect(facts.map((f) => [f.value, f.status, f.trust, f.conflictWith]).sort()).toEqual([
      ["₹25,000", "rejected", "site", undefined],
      ["₹30,000", "verified", "owner", undefined],
    ]);
    expect((await owner.as.query(api.brain.public.getProfile, { siteId })).conflicts).toEqual([]);
  });

  test("entering the right value rejects both and adds a verified owner fact", async () => {
    const t = newTest();
    const { owner, siteId, a } = await conflicted(t);
    await owner.as.mutation(api.brain.public.resolveConflict, { factId: a._id, value: "₹27,500" });
    const facts = await factsOf(t, siteId);
    expect(facts.filter((f) => f.status !== "rejected").map((f) => [f.value, f.status, f.trust])).toEqual([["₹27,500", "verified", "owner"]]);
    await expectAppError(owner.as.mutation(api.brain.public.resolveConflict, { factId: a._id }), "INVALID_ARGUMENT");
  });
});
