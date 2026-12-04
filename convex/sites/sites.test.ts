import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { checkImage, cleanList, normaliseColor, normaliseColors } from "../brandKits/rules";
import { expectAppError, newTest, seedOrg, seedStaff, signUp, type T } from "../test.helpers";
import {
  canTransitionSite,
  DEFAULT_CADENCE,
  locationCodeFor,
  parseLocale,
  parseSiteUrl,
  validateCadence,
  validateTimezone,
} from "./rules";
import { interpretError, interpretFetch } from "./urlCheck";

// Creating a site schedules the real URL check (network). Fake timers keep it from firing;
// its decision logic is unit-tested below via interpretFetch / interpretError.
afterEach(() => vi.useRealTimers());

const NEW_SITE = { timezone: "Asia/Kolkata", locale: { language: "en", countryCode: "IN" } };

async function owner(t: T, name: string) {
  const o = await seedOrg(t, name);
  vi.useFakeTimers();
  return o;
}

async function createSite(as: Awaited<ReturnType<typeof seedOrg>>["as"], url = "https://www.Example.com/about") {
  return await as.mutation(api.sites.public.create, { url, ...NEW_SITE });
}

describe("sites: pure rules", () => {
  test("parseSiteUrl normalises to the domain and rejects non-public hosts", () => {
    expect(parseSiteUrl("Example.com")).toEqual({ domain: "example.com", origin: "https://example.com" });
    expect(parseSiteUrl("https://WWW.example.com/blog?utm_source=x#top")).toEqual({ domain: "example.com", origin: "https://www.example.com" });
    expect(parseSiteUrl("http://shop.example.co.uk/")).toEqual({ domain: "shop.example.co.uk", origin: "http://shop.example.co.uk" });
    expect(parseSiteUrl("  example.com.  ")).toMatchObject({ domain: "example.com" });
    expect(parseSiteUrl("")).toMatch(/Enter/);
    expect(parseSiteUrl("localhost")).toMatch(/public domain/);
    expect(parseSiteUrl("http://192.168.1.10")).toMatch(/IP address/);
    expect(parseSiteUrl("ftp://example.com")).toMatch(/doesn't look like/);
    expect(parseSiteUrl("https://example.com:8443")).toMatch(/port/);
    expect(parseSiteUrl("intranet")).toMatch(/public domain/);
    expect(parseSiteUrl("bad_host.com")).toMatch(/isn't valid/);
  });

  test("cadence: one post per picked weekday, 1–7 a week, hour 0–23", () => {
    expect(validateCadence(DEFAULT_CADENCE)).toBeNull();
    expect(validateCadence({ postsPerWeek: 2, weekdays: [2], publishHourLocal: 10 })).toMatch(/Pick 2/);
    expect(validateCadence({ postsPerWeek: 1, weekdays: [8], publishHourLocal: 10 })).toMatch(/Weekdays/);
    expect(validateCadence({ postsPerWeek: 2, weekdays: [3, 3], publishHourLocal: 10 })).toMatch(/once/);
    expect(validateCadence({ postsPerWeek: 0, weekdays: [], publishHourLocal: 10 })).toMatch(/1–7/);
    expect(validateCadence({ postsPerWeek: 1, weekdays: [1], publishHourLocal: 24 })).toMatch(/hour/);
  });

  test("locale maps countries to DataForSEO location codes", () => {
    expect(locationCodeFor("US")).toBe(2840);
    expect(locationCodeFor("in")).toBe(2356);
    expect(locationCodeFor("AU")).toBe(2036);
    expect(locationCodeFor("ZZ")).toBeNull();
    expect(parseLocale({ language: "EN", countryCode: "gb" })).toEqual({ language: "en", countryCode: "GB", dataforseoLocationCode: 2826 });
    expect(parseLocale({ language: "xx", countryCode: "US" })).toMatch(/language/);
  });

  test("timezones must be IANA names", () => {
    expect(validateTimezone("Asia/Kolkata")).toBeNull();
    expect(validateTimezone("America/Argentina/Buenos_Aires")).toBeNull();
    expect(validateTimezone("UTC")).toBeNull();
    expect(validateTimezone("Mars/Olympus")).toMatch(/Unknown/);
    expect(validateTimezone("<script>")).toMatch(/Unknown/);
  });

  test("site state machine", () => {
    expect(canTransitionSite("onboarding", "ingesting")).toBe(true);
    expect(canTransitionSite("ingest_failed", "ingesting")).toBe(true);
    expect(canTransitionSite("onboarding", "active")).toBe(false);
    expect(canTransitionSite("active", "onboarding")).toBe(false);
  });

  test("URL check interpretation", () => {
    expect(interpretFetch("example.com", { status: 200, finalUrl: "https://www.example.com/" })).toEqual({
      status: "ok",
      httpStatus: 200,
      canonicalOrigin: "https://www.example.com",
    });
    expect(interpretFetch("example.com", { status: 403, finalUrl: "https://example.com/" })).toMatchObject({ status: "ok", message: expect.stringMatching(/block bots/) });
    expect(interpretFetch("example.com", { status: 200, finalUrl: "https://other.com/" })).toMatchObject({ status: "failed", message: expect.stringMatching(/redirects to other.com/) });
    expect(interpretFetch("example.com", { status: 404, finalUrl: "https://example.com/" })).toMatchObject({ status: "failed", httpStatus: 404 });
    expect(interpretFetch("example.com", { status: 500, finalUrl: "https://example.com/" })).toMatchObject({ status: "failed", httpStatus: 500 });
    expect(interpretError("nope.example", { code: "FETCH_FAILED", message: "DNS lookup failed for nope.example", retryable: false })).toMatchObject({
      status: "failed",
      message: expect.stringMatching(/couldn't find nope.example/),
    });
    expect(interpretError("x.com", { code: "SSRF_BLOCKED", message: "x", retryable: false })).toMatchObject({ status: "failed", message: expect.stringMatching(/private/) });
    expect(interpretError("x.com", { code: "FETCH_FAILED", message: "Request timed out", retryable: true })).toMatchObject({ message: expect.stringMatching(/too long/) });
    expect(interpretError("x.com", { code: "FETCH_TOO_LARGE", message: "x", retryable: false })).toMatchObject({ status: "ok" });
  });

  test("brand kit rules", () => {
    expect(normaliseColor("#ABC")).toBe("#aabbcc");
    expect(normaliseColor("1a2B3c")).toBe("#1a2b3c");
    expect(normaliseColor("red")).toEqual({ error: "Not a hex colour: red" });
    expect(normaliseColors(["#fff", "#FFFFFF", "#000"])).toEqual(["#ffffff", "#000000"]);
    expect(cleanList("bannedWords", [" cheap ", "Cheap", "", "best  ever"])).toEqual(["cheap", "best ever"]);
    expect(cleanList("bannedWords", ["x".repeat(81)])).toMatchObject({ error: expect.stringMatching(/80/) });
    expect(checkImage({ contentType: "image/png", size: 1000 }, 2_000_000)).toBeNull();
    expect(checkImage({ contentType: "image/svg+xml", size: 1000 }, 2_000_000)).toMatch(/PNG/);
    expect(checkImage({ contentType: "image/png", size: 3_000_000 }, 2_000_000)).toMatch(/under 2 MB/);
  });
});

describe("sites: create, update, review", () => {
  test("owner creates a site: onboarding, default cadence, brand kit, URL check queued", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    const siteId = await createSite(a.as);
    const site = await a.as.query(api.sites.public.get, { siteId });
    expect(site).toMatchObject({
      domain: "example.com",
      status: "onboarding",
      cadence: DEFAULT_CADENCE,
      timezone: "Asia/Kolkata",
      locale: { language: "en", countryCode: "IN", dataforseoLocationCode: 2356 },
      approvalPolicy: "every_post",
      publishMode: "draft_first",
      urlCheck: { status: "pending" },
      review: null,
      readyForIngestion: false,
    });
    const kit = await a.as.query(api.brandKits.public.get, { siteId });
    expect(kit).toMatchObject({ colors: [], imageStyle: "photo", media: [], logo: null });
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.map((s) => s.name)).toContain("sites/actions:validateUrl");

    // URL check result arrives: canonical origin recorded, site ready for ingestion.
    await t.mutation(internal.sites.internal.recordUrlCheck, { siteId, status: "ok", httpStatus: 200, canonicalOrigin: "https://www.example.com" });
    expect(await a.as.query(api.sites.public.get, { siteId })).toMatchObject({ canonicalOrigin: "https://www.example.com", readyForIngestion: true });
  });

  test("get returns null for a malformed or deleted site id", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    expect(await a.as.query(api.sites.public.get, { siteId: "not-an-id" })).toBeNull();
    const siteId = await createSite(a.as);
    await t.run((ctx) => ctx.db.delete(siteId));
    expect(await a.as.query(api.sites.public.get, { siteId })).toBeNull();
  });

  test("the same domain twice in one org is rejected (www or not)", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    await createSite(a.as, "example.com");
    await expectAppError(createSite(a.as, "https://www.example.com"), "INVALID_ARGUMENT");
  });

  test("a domain another org has is flagged for staff review; only admins decide", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    const admin = await seedStaff(t, "ada", "admin");
    const editor = await seedStaff(t, "ed", "editor", [b.orgId]);
    vi.useFakeTimers();
    await createSite(a.as, "example.com");
    const siteB = await createSite(b.as, "example.com");
    await t.mutation(internal.sites.internal.recordUrlCheck, { siteId: siteB, status: "ok" });

    const view = (await b.as.query(api.sites.public.get, { siteId: siteB }))!;
    expect(view.review).toEqual({ status: "pending" });
    expect(view.readyForIngestion).toBe(false);

    const queue = await admin.as.query(api.sites.staff.reviewQueue, {});
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ domain: "example.com", orgName: "beta Inc", others: [{ orgName: "acme Inc" }] });

    await expectAppError(editor.as.mutation(api.sites.staff.decideReview, { siteId: siteB, approve: true }));
    await expectAppError(b.as.mutation(api.sites.staff.decideReview, { siteId: siteB, approve: true }));
    await admin.as.mutation(api.sites.staff.decideReview, { siteId: siteB, approve: true });
    expect(await b.as.query(api.sites.public.get, { siteId: siteB })).toMatchObject({ review: { status: "approved" }, readyForIngestion: true });
    await expectAppError(admin.as.mutation(api.sites.staff.decideReview, { siteId: siteB, approve: false }), "INVALID_TRANSITION");
  });

  test("sites.maxPerOrg limits how many sites an org adds", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    for (const d of ["a.com", "b.com", "c.com"]) await createSite(a.as, d);
    await expectAppError(createSite(a.as, "d.com"), "QUOTA_EXCEEDED");
  });

  test("invalid input is rejected with a clear error", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    await expectAppError(a.as.mutation(api.sites.public.create, { url: "localhost", ...NEW_SITE }), "INVALID_ARGUMENT");
    await expectAppError(a.as.mutation(api.sites.public.create, { url: "x.com", ...NEW_SITE, timezone: "Nowhere/City" }), "INVALID_ARGUMENT");
    await expectAppError(
      a.as.mutation(api.sites.public.create, { url: "x.com", ...NEW_SITE, cadence: { postsPerWeek: 3, weekdays: [1], publishHourLocal: 9 } }),
      "INVALID_ARGUMENT",
    );
  });

  test("update: settings change is audited; auto_after_days needs 1–30 days", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    const siteId = await createSite(a.as);
    await expectAppError(a.as.mutation(api.sites.public.update, { siteId, approvalPolicy: "auto_after_days" }), "INVALID_ARGUMENT");
    await a.as.mutation(api.sites.public.update, {
      siteId,
      approvalPolicy: "auto_after_days",
      autoApproveDays: 3,
      cadence: { postsPerWeek: 3, weekdays: [5, 1, 3], publishHourLocal: 8 },
      locale: { language: "en", countryCode: "US" },
    });
    const site = await a.as.query(api.sites.public.get, { siteId });
    expect(site).toMatchObject({ approvalPolicy: "auto_after_days", autoApproveDays: 3, cadence: { weekdays: [1, 3, 5] }, locale: { dataforseoLocationCode: 2840 } });
    await a.as.mutation(api.sites.public.update, { siteId, approvalPolicy: "every_post" });
    expect((await a.as.query(api.sites.public.get, { siteId }))!.autoApproveDays).toBeNull();

    const audits = await t.run((ctx) => ctx.db.query("auditLog").withIndex("by_entity", (q) => q.eq("entity", "sites").eq("entityId", siteId)).collect());
    expect(audits.map((x) => x.action)).toEqual(["site.created", "site.updated", "site.updated"]);
  });

  test("members can edit the brand kit but not create or configure sites", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const m = await signUp(t, "member@example.com");
    await t.run(async (ctx) => {
      await ctx.db.insert("memberships", { orgId: a.orgId, userId: m.userId, role: "member" });
      await ctx.db.patch(m.userId, { activeOrgId: a.orgId });
    });
    vi.useFakeTimers();
    const siteId = await createSite(a.as);
    await expectAppError(createSite(m.as, "other.com"));
    await expectAppError(m.as.mutation(api.sites.public.update, { siteId, publishMode: "live" }));
    await m.as.mutation(api.brandKits.public.update, { siteId, colors: ["#123456"] });
    await m.as.mutation(api.competitors.public.add, { siteId, url: "rival.com" });
  });

  test("transitionSite enforces the state machine", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    const siteId = await createSite(a.as);
    await expectAppError(t.mutation(internal.sites.internal.transitionSite, { siteId, to: "active" }), "INVALID_TRANSITION");
    await t.mutation(internal.sites.internal.transitionSite, { siteId, to: "ingesting", from: "onboarding" });
    await expectAppError(t.mutation(internal.sites.internal.transitionSite, { siteId, to: "brain_review", from: "onboarding" }), "INVALID_TRANSITION");
    await t.mutation(internal.sites.internal.transitionSite, { siteId, to: "brain_review" });
    expect((await a.as.query(api.sites.public.get, { siteId }))!.status).toBe("brain_review");
  });
});

describe("brand kit uploads", () => {
  const storeFile = (t: T, type: string, bytes = 100) => t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(bytes)], { type })));

  test("logo and photos: images are accepted, other files rejected and deleted", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    const siteId = await createSite(a.as);

    const png = await storeFile(t, "image/png");
    await a.as.mutation(api.brandKits.public.setLogo, { siteId, storageId: png });
    expect((await a.as.query(api.brandKits.public.get, { siteId })).logo?.storageId).toBe(png);

    const svg = await storeFile(t, "image/svg+xml");
    expect(await a.as.mutation(api.brandKits.public.setLogo, { siteId, storageId: svg })).toEqual({ ok: false, error: expect.stringMatching(/PNG/) });
    expect(await t.run((ctx) => ctx.db.system.get(svg))).toBeNull();
    expect((await a.as.query(api.brandKits.public.get, { siteId })).logo?.storageId).toBe(png);

    const huge = await storeFile(t, "image/png", 3 * 1024 * 1024);
    expect(await a.as.mutation(api.brandKits.public.setLogo, { siteId, storageId: huge })).toMatchObject({ ok: false });
    expect(await t.run((ctx) => ctx.db.system.get(huge))).toBeNull();

    // Replacing the logo deletes the old file.
    const png2 = await storeFile(t, "image/webp");
    await a.as.mutation(api.brandKits.public.setLogo, { siteId, storageId: png2 });
    expect(await t.run((ctx) => ctx.db.system.get(png))).toBeNull();

    const photo = await storeFile(t, "image/jpeg");
    await a.as.mutation(api.brandKits.public.addMedia, { siteId, storageId: photo });
    expect((await a.as.query(api.brandKits.public.get, { siteId })).media.map((m) => m.storageId)).toEqual([photo]);
    await a.as.mutation(api.brandKits.public.removeMedia, { siteId, storageId: photo });
    expect(await t.run((ctx) => ctx.db.system.get(photo))).toBeNull();
  });

  test("another org's upload can't be attached or deleted", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    vi.useFakeTimers();
    const siteA = await createSite(a.as, "a.com");
    const siteB = await createSite(b.as, "b.com");
    const logoA = await storeFile(t, "image/png");
    await a.as.mutation(api.brandKits.public.setLogo, { siteId: siteA, storageId: logoA });

    await expectAppError(b.as.mutation(api.brandKits.public.setLogo, { siteId: siteB, storageId: logoA }));
    await expectAppError(b.as.mutation(api.brandKits.public.addMedia, { siteId: siteB, storageId: logoA }));
    expect(await t.run((ctx) => ctx.db.system.get(logoA))).not.toBeNull();
  });
});

describe("competitors", () => {
  test("add normalises, dedupes, refuses your own domain; remove deletes or deactivates", async () => {
    const t = newTest();
    const a = await owner(t, "acme");
    const siteId = await createSite(a.as, "example.com");
    const id = await a.as.mutation(api.competitors.public.add, { siteId, url: "https://www.Rival.com/pricing" });
    expect(await a.as.mutation(api.competitors.public.add, { siteId, url: "rival.com" })).toBe(id);
    await expectAppError(a.as.mutation(api.competitors.public.add, { siteId, url: "www.example.com" }), "INVALID_ARGUMENT");
    expect(await a.as.query(api.competitors.public.list, { siteId })).toEqual([expect.objectContaining({ domain: "rival.com", source: "owner" })]);

    await a.as.mutation(api.competitors.public.remove, { competitorId: id });
    expect(await a.as.query(api.competitors.public.list, { siteId })).toEqual([]);

    // A derived competitor is only deactivated, and adding it again reactivates it.
    const derived = await t.run((ctx) =>
      ctx.db.insert("competitors", { orgId: a.orgId, siteId, domain: "derived.com", source: "derived", active: true, createdAt: Date.now() }),
    );
    await a.as.mutation(api.competitors.public.remove, { competitorId: derived });
    expect((await t.run((ctx) => ctx.db.get(derived)))?.active).toBe(false);
    expect(await a.as.mutation(api.competitors.public.add, { siteId, url: "derived.com" })).toBe(derived);
  });
});

describe("cross-tenant: org B gets FORBIDDEN on every public M03 function for org A's site", () => {
  test("sites, brand kits, competitors", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    vi.useFakeTimers();
    const siteId: Id<"sites"> = await createSite(a.as, "a.com");
    const competitorId = await a.as.mutation(api.competitors.public.add, { siteId, url: "rival.com" });
    const file = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(10)], { type: "image/png" })));

    const calls: Array<Promise<unknown>> = [
      b.as.query(api.sites.public.get, { siteId }),
      b.as.query(api.sites.public.integrations, { siteId }),
      b.as.mutation(api.sites.public.update, { siteId, publishMode: "live" }),
      b.as.mutation(api.sites.public.recheckUrl, { siteId }),
      b.as.query(api.brandKits.public.get, { siteId }),
      b.as.mutation(api.brandKits.public.update, { siteId, colors: ["#000000"] }),
      b.as.mutation(api.brandKits.public.setLogo, { siteId, storageId: file }),
      b.as.mutation(api.brandKits.public.addMedia, { siteId, storageId: file }),
      b.as.mutation(api.brandKits.public.removeMedia, { siteId, storageId: file }),
      b.as.query(api.competitors.public.list, { siteId }),
      b.as.mutation(api.competitors.public.add, { siteId, url: "x.com" }),
      b.as.mutation(api.competitors.public.remove, { competitorId }),
    ];
    for (const call of calls) await expectAppError(call, "FORBIDDEN");
    expect(await b.as.query(api.sites.public.list, {})).toEqual([]);
    expect(await a.as.query(api.sites.public.list, {})).toHaveLength(1);
  });
});
