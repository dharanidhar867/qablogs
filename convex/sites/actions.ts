"use node";

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { isAppError } from "../lib/errors";
import { safeFetch } from "../lib/node/safeFetch";
import { interpretError, interpretFetch, type UrlCheckResult } from "./urlCheck";

async function check(domain: string, url: string): Promise<UrlCheckResult> {
  try {
    const res = await safeFetch(url, { method: "GET", timeoutMs: 15_000, maxBytes: 5 * 1024 * 1024 });
    return interpretFetch(domain, res);
  } catch (e) {
    return interpretError(domain, isAppError(e) ? e.data : null);
  }
}

/**
 * M03.1: fetch the homepage through safeFetch, follow redirects and record the canonical
 * origin. Tries https://domain, then https://www.domain (sites without an apex record), then
 * http://domain (old sites). Stops at the first HTTP answer: that's the real result.
 */
export const validateUrl = internalAction({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }): Promise<void> => {
    const site = await ctx.runQuery(internal.sites.internal.getForUrlCheck, { siteId });
    if (!site) return;
    const { domain } = site;
    const candidates = [`https://${domain}/`, `https://www.${domain}/`, `http://${domain}/`];
    let result: UrlCheckResult | null = null;
    let firstFailure: UrlCheckResult | null = null;
    for (const url of candidates) {
      const r = await check(domain, url);
      if (r.status === "ok") {
        result = r;
        break;
      }
      firstFailure ??= r;
      if (r.httpStatus !== undefined || /disallowed|redirects/.test(r.message ?? "")) {
        result = r;
        break;
      }
    }
    await ctx.runMutation(internal.sites.internal.recordUrlCheck, { siteId, ...(result ?? firstFailure!) });
  },
});
