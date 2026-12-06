import { describe, expect, test } from "vitest";
import { isoWeekday, localTimeOf, localToUtc, slotTimes, tzOffsetMs } from "./rules";

const iso = (t: number) => new Date(t).toISOString();
const TUE_FRI_10 = { postsPerWeek: 2, weekdays: [2, 5], publishHourLocal: 10 };

describe("slot times (M08.1)", () => {
  test("local hour to UTC, with half-hour and negative offsets", () => {
    expect(iso(localToUtc(2026, 12, 8, 10, "Asia/Kolkata"))).toBe("2026-12-08T04:30:00.000Z");
    expect(iso(localToUtc(2026, 12, 8, 10, "America/Los_Angeles"))).toBe("2026-12-08T18:00:00.000Z");
    expect(iso(localToUtc(2026, 12, 8, 10, "UTC"))).toBe("2026-12-08T10:00:00.000Z");
    expect(tzOffsetMs(Date.UTC(2026, 11, 8), "Asia/Kolkata")).toBe(5.5 * 3_600_000);
  });

  test("daylight saving: offsets follow the date; skipped and repeated hours are defined", () => {
    // New York: EST (UTC−5) before 8 Mar 2026, EDT (UTC−4) after; back to EST on 1 Nov.
    expect(iso(localToUtc(2026, 3, 6, 10, "America/New_York"))).toBe("2026-03-06T15:00:00.000Z");
    expect(iso(localToUtc(2026, 3, 8, 10, "America/New_York"))).toBe("2026-03-08T14:00:00.000Z");
    expect(iso(localToUtc(2026, 3, 8, 2, "America/New_York"))).toBe("2026-03-08T06:00:00.000Z"); // 02:00 doesn't exist → 01:00 EST
    expect(iso(localToUtc(2026, 11, 1, 1, "America/New_York"))).toBe("2026-11-01T05:00:00.000Z"); // first 01:00 (EDT)
    expect(iso(localToUtc(2026, 11, 2, 10, "America/New_York"))).toBe("2026-11-02T15:00:00.000Z");
  });

  test("ISO weekdays and the local date of an instant", () => {
    expect(isoWeekday(2026, 12, 7)).toBe(1); // Monday
    expect(isoWeekday(2026, 12, 13)).toBe(7); // Sunday
    // 20:00 UTC on 7 Dec is already 8 Dec in Auckland.
    expect(localTimeOf(Date.UTC(2026, 11, 7, 20), "Pacific/Auckland")).toMatchObject({ year: 2026, month: 12, day: 8, hour: 9 });
  });

  test("one slot per cadence weekday from the local today, only after now", () => {
    // Sunday 6 Dec 2026, 12:00 UTC (17:30 in Kolkata).
    const now = Date.UTC(2026, 11, 6, 12);
    const slots = slotTimes(TUE_FRI_10, "Asia/Kolkata", now, 2);
    expect(slots.map((s) => s.localDate)).toEqual(["2026-12-08", "2026-12-11", "2026-12-15", "2026-12-18"]);
    expect(iso(slots[0].publishAt)).toBe("2026-12-08T04:30:00.000Z");

    // Tuesday 8 Dec, 09:00 local: today's 10:00 slot is still ahead; at 11:00 it has passed.
    const tue9 = localToUtc(2026, 12, 8, 9, "Asia/Kolkata");
    expect(slotTimes(TUE_FRI_10, "Asia/Kolkata", tue9, 1)[0].localDate).toBe("2026-12-08");
    const tue11 = localToUtc(2026, 12, 8, 11, "Asia/Kolkata");
    expect(slotTimes(TUE_FRI_10, "Asia/Kolkata", tue11, 1).map((s) => s.localDate)).toEqual(["2026-12-11"]);
  });

  test("the local day decides, not the UTC day", () => {
    // 20:00 UTC Monday 7 Dec is Tuesday 09:00 in Auckland: Tuesday's 10:00 slot is that day.
    const now = Date.UTC(2026, 11, 7, 20);
    const [first] = slotTimes(TUE_FRI_10, "Pacific/Auckland", now, 1);
    expect(first.localDate).toBe("2026-12-08");
    expect(iso(first.publishAt)).toBe("2026-12-07T21:00:00.000Z");
  });
});
