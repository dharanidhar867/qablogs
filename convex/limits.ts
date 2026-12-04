import { DAY, MINUTE, RateLimiter, SECOND, type RateLimitConfig } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";
import type { ActionCtx, MutationCtx } from "./_generated/server";
import { appError } from "./lib/errors";

/**
 * M02.1 rate limiters (politeness and vendor limits). Workpools cap how many calls run at once;
 * these cap how many start per unit of time.
 *
 * `aiSpendPerOrg` from the spec is not a limiter here: it's a USD budget checked by M16
 * (billing/budget.ts), because spend isn't a request count.
 */
export const rateLimiter = new RateLimiter(components.rateLimiter, {
  /**
   * Per crawled domain: 1 req/s with no burst (capacity 1), so the rate never exceeds 1/s.
   * Callers pass `crawlLimitConfig(...)` to apply the `crawl.perDomainRps` setting or Crawl-delay.
   */
  crawlPerDomain: { kind: "token bucket", rate: 1, period: SECOND, capacity: 1 },
  /** Firecrawl requests/min (scrape + map share it): Free 10, Hobby 100, Standard 500. Currently Free. */
  firecrawlGlobal: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 2 },
  /** DataForSEO allows 2,000 API calls/min per account. */
  dataforseoGlobal: { kind: "token bucket", rate: 2_000, period: MINUTE, capacity: 100 },
  /** Search Console API: 1,200 queries/min per property. */
  gscPerProperty: { kind: "fixed window", rate: 1_200, period: MINUTE },
  /** URL Inspection API: 2,000 inspections/day per property. */
  urlInspectionPerProperty: { kind: "fixed window", rate: 2_000, period: DAY },
});

export type LimitName = "crawlPerDomain" | "firecrawlGlobal" | "dataforseoGlobal" | "gscPerProperty" | "urlInspectionPerProperty";

/**
 * Per-domain crawl limit: one request every 1/`rps` seconds (`crawl.perDomainRps` setting), or one
 * per Crawl-delay when robots.txt asks for slower. No burst. The limiter keeps state per key, so
 * each domain carries its own config.
 */
export function crawlLimitConfig(rps: number, crawlDelaySec?: number): RateLimitConfig {
  const safeRps = Number.isFinite(rps) && rps > 0 ? rps : 1;
  let period = Math.ceil(SECOND / safeRps);
  if (crawlDelaySec && Number.isFinite(crawlDelaySec)) period = Math.max(period, Math.ceil(crawlDelaySec * SECOND));
  return { kind: "token bucket", rate: 1, period, capacity: 1 };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Take one token, or throw a retryable `VENDOR_RATE_LIMIT` error with `retryAfterMs` so the pool
 * re-queues the job.
 *
 * From an action, short waits are cheaper than a re-queue: if the next token is due within
 * `maxWaitMs`, it sleeps and tries again (each try consumes a real token, so the rate holds).
 * In a mutation `maxWaitMs` is ignored (mutations can't sleep).
 */
export async function takeToken(
  ctx: MutationCtx | ActionCtx,
  name: LimitName,
  opts: { key?: string; config?: RateLimitConfig; count?: number; maxWaitMs?: number } = {},
): Promise<void> {
  const { maxWaitMs = 0, ...args } = opts;
  // Mutations have `db` and can't wait; actions have no `db`.
  const canSleep = !("db" in ctx);
  const deadline = Date.now() + (canSleep ? maxWaitMs : 0);
  for (;;) {
    const status = await rateLimiter.limit(ctx, name, args);
    if (status.ok) return;
    const retryAfter = Math.ceil(status.retryAfter ?? SECOND);
    if (Date.now() + retryAfter > deadline) {
      throw appError("VENDOR_RATE_LIMIT", `Rate limit ${name}${args.key ? ` (${args.key})` : ""}`, true, retryAfter);
    }
    // Small jitter so jobs that waited on the same key don't wake in lockstep.
    await sleep(retryAfter + Math.floor(Math.random() * 50));
  }
}
