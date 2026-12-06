import type { Cadence } from "../sites/rules";

/**
 * M08 pure rules: publishing slot times from a site's cadence and timezone (M08.1).
 * Runtime-agnostic (Intl only), so the portal calendar can use them too.
 */

const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

type LocalTime = { year: number; month: number; day: number; hour: number; minute: number; second: number };

/** The wall-clock time in `timeZone` at the instant `utcMs`. */
export function localTimeOf(utcMs: number, timeZone: string): LocalTime {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second };
}

/** How far `timeZone` is ahead of UTC at the instant `utcMs` (ms; negative west of Greenwich). */
export function tzOffsetMs(utcMs: number, timeZone: string): number {
  const t = localTimeOf(utcMs, timeZone);
  const asUtc = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * The UTC instant of a local date and hour in `timeZone`. On daylight-saving days an hour that
 * happens twice (clocks go back) is its first occurrence, and an hour that is skipped (clocks go
 * forward) becomes the hour before it.
 */
export function localToUtc(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour);
  const first = wall - tzOffsetMs(wall, timeZone);
  const second = wall - tzOffsetMs(first, timeZone);
  return second;
}

/** ISO weekday (1 = Monday … 7 = Sunday) of a calendar date. */
export function isoWeekday(year: number, month: number, day: number): number {
  const d = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return d === 0 ? 7 : d;
}

const pad = (n: number) => String(n).padStart(2, "0");
export const localDateKey = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`;

export type SlotTime = { publishAt: number; localDate: string };

/**
 * The publishing slots of the next `weeks` weeks: from the site's local today, one per cadence
 * weekday at `publishHourLocal`, later than `now`, earliest first.
 */
export function slotTimes(cadence: Cadence, timeZone: string, now: number, weeks: number): SlotTime[] {
  const today = localTimeOf(now, timeZone);
  const start = Date.UTC(today.year, today.month - 1, today.day);
  const days = new Set(cadence.weekdays);
  const out: SlotTime[] = [];
  for (let i = 0; i < weeks * 7; i++) {
    const date = new Date(start + i * DAY_MS);
    const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    if (!days.has(isoWeekday(y, m, d))) continue;
    const publishAt = localToUtc(y, m, d, cadence.publishHourLocal, timeZone);
    if (publishAt > now) out.push({ publishAt, localDate: localDateKey(y, m, d) });
  }
  return out;
}
