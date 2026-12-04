"use node";

import { v } from "convex/values";
import { internal } from "../../_generated/api";
import { internalAction } from "../../_generated/server";
import { appError, isAppError } from "../../lib/errors";
import { botUserAgent } from "../../lib/node/safeFetch";
import { retryable } from "../../pools";
import type { RunContext } from "./internal";
import { detectPlatform, findFeedLinks, looksLikeEmptySpa, parseRobots } from "./parsers";
import { makeCrawler, politeFetch } from "./polite";
import { botToken, isSameSite } from "./urls";

/**
 * M04.2 preflight (one action per run): resolve the origin, read robots.txt, detect the
 * platform from the homepage, check the WordPress REST API, find feeds. Writes siteCrawlProfile.
 */
export const run = internalAction({
  args: { crawlRunId: v.id("crawlRuns") },
  handler: retryable(async (ctx, { crawlRunId }: { crawlRunId: import("../../_generated/dataModel").Id<"crawlRuns"> }): Promise<{ blocked: boolean; platform: string }> => {
    const rc: RunContext = await ctx.runQuery(internal.ingestion.web.internal.getRunContext, { crawlRunId });
    let origin = rc.origin;
    const crawler0 = makeCrawler(rc.domain, origin, null, rc.settings.perDomainRps);

    // robots.txt: 2xx → rules; 4xx → no rules (allowed); network/5xx → retry later.
    let robotsTxt: string | null = null;
    try {
      const res = await politeFetch(ctx, crawler0, `${origin}/robots.txt`, { skipRobots: true, maxBytes: 512 * 1024 });
      if (res.status >= 500) throw appError("FETCH_FAILED", `robots.txt returned ${res.status}`, true);
      if (res.status < 300 && !/html/i.test(res.headers["content-type"] ?? "")) robotsTxt = res.text();
    } catch (e) {
      // An oversized robots.txt is treated as absent; anything else fails (or retries) preflight.
      if (!isAppError(e, "FETCH_TOO_LARGE")) throw e;
    }
    const robots = parseRobots(`${origin}/robots.txt`, robotsTxt, botToken(botUserAgent()));
    const crawler = makeCrawler(rc.domain, origin, robotsTxt, rc.settings.perDomainRps);

    // Homepage: platform, feeds, final origin.
    const home = await politeFetch(ctx, crawler, `${origin}/`, { skipRobots: true });
    const finalOrigin = new URL(home.finalUrl).origin;
    if (isSameSite(rc.domain, new URL(home.finalUrl).hostname)) origin = finalOrigin;
    const html = /html/i.test(home.headers["content-type"] ?? "text/html") ? home.text() : "";

    // WordPress REST API: only probed when the page looks like WordPress.
    let wpRestApi = false;
    if (detectPlatform(html, home.headers, false) === "wordpress") {
      try {
        const wp = await politeFetch(ctx, crawler, `${origin}/wp-json/`, { maxBytes: 2 * 1024 * 1024, skipRobots: true });
        if (wp.status === 200) {
          const body = JSON.parse(wp.text()) as { namespaces?: string[] };
          wpRestApi = Array.isArray(body.namespaces) && body.namespaces.includes("wp/v2");
        }
      } catch {
        wpRestApi = false;
      }
    }
    const platform = detectPlatform(html, home.headers, wpRestApi);
    const sitemapUrls = [...new Set(robots.sitemaps)].filter((u) => /^https?:\/\//i.test(u)).slice(0, 10);

    await ctx.runMutation(internal.ingestion.web.internal.saveProfile, {
      crawlRunId,
      origin,
      robotsTxt: robotsTxt?.slice(0, 200_000),
      crawlDelaySec: robots.crawlDelaySec,
      sitemapUrls,
      feedUrls: findFeedLinks(html, origin),
      platform,
      wpRestApi,
      renderRequired: platform === "spa" || looksLikeEmptySpa(html),
      blocked: robots.blocksSite,
    });
    return { blocked: robots.blocksSite, platform };
  }),
});
