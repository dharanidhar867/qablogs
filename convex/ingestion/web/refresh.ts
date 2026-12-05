import { v } from "convex/values";
import { internal } from "../../_generated/api";
import { internalMutation } from "../../_generated/server";
import { getSetting } from "../../lib/settings";
import { spreadOverWindow } from "../../ops/spread";
import { latestCrawlRun, startSiteIngestion } from "./start";

/**
 * M04.10 weekly refresh: the cron (Sun 01:00 UTC) spreads one `startForSite` per active site over
 * an hour; each starts siteIngestion in refresh mode. Run by hand with
 * `npx convex run ingestion/web/refresh:startForSite '{"siteId":"…","force":true}'`.
 */

const DAY_MS = 86_400_000;

export const startForSite = internalMutation({
  args: { siteId: v.id("sites"), force: v.optional(v.boolean()) },
  handler: async (ctx, { siteId, force }): Promise<{ started: boolean; reason?: string }> => {
    const site = await ctx.db.get(siteId);
    if (!site) return { started: false, reason: "not_found" };
    // Only live sites: onboarding sites are still being built, paused ones aren't publishing.
    if (site.status !== "active") return { started: false, reason: `status_${site.status}` };
    const last = await latestCrawlRun(ctx, siteId);
    if (last?.status === "running") return { started: false, reason: "running" };
    const minDays = await getSetting(ctx, "crawl.refreshMinDays", { siteId, orgId: site.orgId });
    if (!force && last?.mode === "refresh" && last.status === "completed" && Date.now() - (last.endedAt ?? last.startedAt) < minDays * DAY_MS) {
      return { started: false, reason: "recent" };
    }
    await startSiteIngestion(ctx, site, { mode: "refresh" });
    return { started: true };
  },
});

/** Weekly cron: one refresh per active site, spread over the next hour. */
export const startAll = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const siteIds = [];
    // The sites table is small (a few per org); no status index is needed to scan it weekly.
    for await (const site of ctx.db.query("sites")) if (site.status === "active") siteIds.push({ siteId: site._id });
    return await spreadOverWindow(ctx, internal.ingestion.web.refresh.startForSite, siteIds);
  },
});
