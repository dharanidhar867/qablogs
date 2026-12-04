"use node";

import type { ActionCtx } from "../../_generated/server";
import { appError } from "../../lib/errors";
import { botUserAgent, safeFetch, type SafeFetchOptions, type SafeFetchResult } from "../../lib/node/safeFetch";
import { crawlLimitConfig, takeToken } from "../../limits";
import { parseRobots, type Robots } from "./parsers";
import { botToken } from "./urls";

/**
 * The only way ingestion requests a client's site: robots.txt check → per-domain token
 * (1 req/s or Crawl-delay, M02 limiter) → safeFetch (SSRF guard, size and time caps).
 */
export type Crawler = {
  domain: string;
  origin: string;
  robots: Robots;
  rps: number;
  crawlDelaySec?: number;
};

export function makeCrawler(domain: string, origin: string, robotsTxt: string | null, rps: number, crawlDelaySec?: number | null): Crawler {
  const robots = parseRobots(`${origin}/robots.txt`, robotsTxt, botToken(botUserAgent()));
  return { domain, origin, robots, rps, crawlDelaySec: crawlDelaySec ?? robots.crawlDelaySec };
}

export async function politeFetch(
  ctx: ActionCtx,
  c: Crawler,
  url: string,
  opts: SafeFetchOptions & { skipRobots?: boolean; maxWaitMs?: number } = {},
): Promise<SafeFetchResult> {
  const { skipRobots, maxWaitMs, ...fetchOpts } = opts;
  if (!skipRobots && !c.robots.isAllowed(url)) throw appError("FETCH_BLOCKED", `robots.txt disallows ${url}`);
  await takeToken(ctx, "crawlPerDomain", {
    key: c.domain,
    config: crawlLimitConfig(c.rps, c.crawlDelaySec),
    maxWaitMs: maxWaitMs ?? 90_000,
  });
  return await safeFetch(url, { timeoutMs: 15_000, ...fetchOpts });
}
