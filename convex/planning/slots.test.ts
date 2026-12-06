import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, type T } from "../test.helpers";

// Sunday 6 Dec 2026, 12:00 UTC (17:30 in Kolkata).
const NOW = Date.UTC(2026, 11, 6, 12);
const WEEK = 7 * 86_400_000;

async function setup(t: T, status: "active" | "brain_review" = "active") {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "Asia/Kolkata", locale: { language: "en", countryCode: "IN" } });
  await t.run((ctx) => ctx.db.patch(siteId, { status }));
  return { owner, siteId };
}

const slots = (t: T, siteId: Id<"sites">) =>
  t.run((ctx) => ctx.db.query("calendarSlots").withIndex("by_site_publishAt", (q) => q.eq("siteId", siteId)).collect());

describe("calendar slots (M08.1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  test("a site going live gets open slots for horizon + 1 weeks; ensure is idempotent", async () => {
    const t = newTest();
    const { siteId } = await setup(t, "brain_review");
    expect(await slots(t, siteId)).toHaveLength(0);

    await t.mutation(internal.sites.internal.transitionSite, { siteId, to: "active", from: "brain_review" });
    const made = await slots(t, siteId);
    // Default cadence Tue + Fri at 10:00, 3 + 1 weeks.
    expect(made.map((s) => s.localDate)).toEqual([
      "2026-12-08", "2026-12-11", "2026-12-15", "2026-12-18", "2026-12-22", "2026-12-25", "2026-12-29", "2027-01-01",
    ]);
    expect(made.every((s) => s.status === "open")).toBe(true);
    expect(new Date(made[0].publishAt).toISOString()).toBe("2026-12-08T04:30:00.000Z");

    expect(await t.mutation(internal.planning.slots.ensure, { siteId })).toEqual({ created: 0, removed: 0 });
    expect(await slots(t, siteId)).toHaveLength(8);
  });

  test("the window rolls forward; past slots stay", async () => {
    const t = newTest();
    const { siteId } = await setup(t);
    await t.mutation(internal.planning.slots.ensure, { siteId });
    vi.setSystemTime(NOW + WEEK);
    expect(await t.mutation(internal.planning.slots.ensure, { siteId })).toEqual({ created: 2, removed: 0 });
    const all = await slots(t, siteId);
    expect(all).toHaveLength(10);
    expect(all.at(-1)!.localDate).toBe("2027-01-08");
  });

  test("a site that isn't live gets no slots", async () => {
    const t = newTest();
    const { siteId } = await setup(t, "brain_review");
    expect(await t.mutation(internal.planning.slots.ensure, { siteId })).toEqual({ created: 0, removed: 0 });
  });

  test("changing the cadence or timezone re-lays open slots; a taken slot stays", async () => {
    const t = newTest();
    const { owner, siteId } = await setup(t);
    await t.mutation(internal.planning.slots.ensure, { siteId });
    const [first] = await slots(t, siteId);
    await t.run((ctx) => ctx.db.patch(first._id, { status: "producing", postId: "post1" }));

    await owner.as.mutation(api.sites.public.update, { siteId, cadence: { postsPerWeek: 1, weekdays: [3], publishHourLocal: 9 } });
    const after = await slots(t, siteId);
    expect(after.map((s) => [s.localDate, s.status])).toEqual([
      ["2026-12-08", "producing"],
      ["2026-12-09", "open"],
      ["2026-12-16", "open"],
      ["2026-12-23", "open"],
      ["2026-12-30", "open"],
    ]);

    await owner.as.mutation(api.sites.public.update, { siteId, timezone: "Europe/London" });
    const london = (await slots(t, siteId)).filter((s) => s.status === "open");
    expect(new Date(london[0].publishAt).toISOString()).toBe("2026-12-09T09:00:00.000Z");
    expect(london).toHaveLength(4);
  });
});
