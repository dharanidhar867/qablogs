import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newTest, seedOrg, type T } from "../test.helpers";
import { cancelSlotJobs, scheduleSlotJobs, slotJob } from "./slotJobs";

const NOW = Date.UTC(2026, 11, 6, 12);
const DAY = 86_400_000;

async function setup(t: T, publishAt: number) {
  const owner = await seedOrg(t, "acme");
  const siteId = await owner.as.mutation(api.sites.public.create, { url: "acme.example", timezone: "UTC", locale: { language: "en", countryCode: "IN" } });
  const slotId = await t.run(async (ctx) => {
    // Only this test's jobs: drop the URL check the site create scheduled.
    for (const j of await ctx.db.system.query("_scheduled_functions").collect()) if (j.state.kind === "pending") await ctx.scheduler.cancel(j._id);
    return await ctx.db.insert("calendarSlots", { orgId: owner.orgId, siteId, publishAt, localDate: "2026-12-20", status: "filled" });
  });
  return { slotId };
}

const jobsFor = (slotId: Id<"calendarSlots">, leadDays = 7) => ({
  production: slotJob(internal.ops.slotJobs.placeholderSlotJob, { job: "production", slotId }),
  publish: slotJob(internal.ops.slotJobs.placeholderSlotJob, { job: "publish", slotId }),
  leadDays,
});

const schedule = (t: T, slotId: Id<"calendarSlots">, leadDays = 7) => t.run((ctx) => scheduleSlotJobs(ctx, slotId, jobsFor(slotId, leadDays)));
const cancel = (t: T, slotId: Id<"calendarSlots">) => t.run((ctx) => cancelSlotJobs(ctx, slotId));
const move = (t: T, slotId: Id<"calendarSlots">, publishAt: number) => t.run((ctx) => ctx.db.patch(slotId, { publishAt }));

/** Every scheduled job: which one, when, and its state. */
const jobs = (t: T) =>
  t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.name.includes("placeholderSlotJob"))
      .map((j) => ({
      job: (j.args[0] as { job: string }).job,
      at: j.scheduledTime,
      state: j.state.kind,
    })),
  );
const pending = async (t: T) => (await jobs(t)).filter((j) => j.state === "pending");

/** Move the clock to `at` and run what is due. */
async function runUntil(t: T, at: number) {
  vi.advanceTimersByTime(at - Date.now());
  await t.finishInProgressScheduledFunctions();
}

describe("slot jobs (M02.5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  test("production at T − leadDays and publish at T, ids stored on the slot", async () => {
    const t = newTest();
    const T0 = NOW + 14 * DAY;
    const { slotId } = await setup(t, T0);
    expect(await schedule(t, slotId)).toEqual({ production: "scheduled", publish: "scheduled" });
    expect(await pending(t)).toEqual([
      { job: "production", at: T0 - 7 * DAY, state: "pending" },
      { job: "publish", at: T0, state: "pending" },
    ]);
    const slot = await t.run((ctx) => ctx.db.get(slotId));
    expect(slot!.productionJobId).toBeDefined();
    expect(slot!.publishJobId).toBeDefined();
  });

  test("production starts now when the lead time has already passed", async () => {
    const t = newTest();
    const { slotId } = await setup(t, NOW + 3 * DAY);
    await schedule(t, slotId);
    const [production, publish] = await pending(t);
    expect(production.job).toBe("production");
    expect(production.at - NOW).toBeLessThan(1000); // now (the fake clock ticks a little in setup)
    expect(publish).toMatchObject({ job: "publish", at: NOW + 3 * DAY });
  });

  test("moving a slot cancels the old jobs and schedules new ones, exactly one of each", async () => {
    const t = newTest();
    const { slotId } = await setup(t, NOW + 14 * DAY);
    await schedule(t, slotId);
    await move(t, slotId, NOW + 21 * DAY);
    await schedule(t, slotId);
    await move(t, slotId, NOW + 28 * DAY);
    await schedule(t, slotId);

    expect(await pending(t)).toEqual([
      { job: "production", at: NOW + 21 * DAY, state: "pending" },
      { job: "publish", at: NOW + 28 * DAY, state: "pending" },
    ]);
    expect((await jobs(t)).filter((j) => j.state === "canceled")).toHaveLength(4);

    await runUntil(t, NOW + 30 * DAY);
    const done = (await jobs(t)).filter((j) => j.state === "success");
    expect(done.map((j) => j.job)).toEqual(["production", "publish"]);
  });

  test("a production job that already ran is kept: moving the slot reschedules only publishing", async () => {
    const t = newTest();
    const { slotId } = await setup(t, NOW + 14 * DAY);
    await schedule(t, slotId);
    await runUntil(t, NOW + 8 * DAY); // production ran at T − 7

    await move(t, slotId, NOW + 16 * DAY);
    expect(await schedule(t, slotId)).toEqual({ production: "kept", publish: "scheduled" });
    await runUntil(t, NOW + 20 * DAY);

    const all = await jobs(t);
    expect(all.filter((j) => j.job === "production" && j.state === "success")).toHaveLength(1);
    expect(all.filter((j) => j.job === "publish" && j.state === "success").map((j) => j.at)).toEqual([NOW + 16 * DAY]);
    expect(all.filter((j) => j.state === "pending")).toHaveLength(0);
  });

  test("cancelSlotJobs cancels what hasn't started and clears the ids; started jobs are reported", async () => {
    const t = newTest();
    const { slotId } = await setup(t, NOW + 14 * DAY);
    expect(await cancel(t, slotId)).toEqual({ production: "none", publish: "none" });

    await schedule(t, slotId);
    await runUntil(t, NOW + 8 * DAY);
    expect(await cancel(t, slotId)).toEqual({ production: "started", publish: "cancelled" });
    const slot = await t.run((ctx) => ctx.db.get(slotId));
    expect(slot!.productionJobId).toBeDefined();
    expect(slot!.publishJobId).toBeUndefined();
    expect(await pending(t)).toHaveLength(0);

    // Scheduling again after a cancel: production stays done, publishing comes back.
    expect(await schedule(t, slotId)).toEqual({ production: "kept", publish: "scheduled" });
  });

  test("a negative lead time is refused", async () => {
    const t = newTest();
    const { slotId } = await setup(t, NOW + 14 * DAY);
    await expect(schedule(t, slotId, -1)).rejects.toThrow(/leadDays/);
  });
});
