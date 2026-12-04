import { v } from "convex/values";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { orgMutation, orgQuery } from "../lib/functions";
import { assertSameOrg } from "../lib/tenancy";
import { getOwnSite } from "../sites/access";
import { parseSiteUrl } from "../sites/rules";

/**
 * M03.4 competitors. Owners add domains; M07 adds `derived` ones from SERP overlap. Removing an
 * owner-added competitor deletes it; removing a derived one deactivates it, so derivation
 * doesn't bring it back.
 */

export const MAX_ACTIVE_COMPETITORS = 20;

export const list = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    await getOwnSite(ctx, siteId);
    const rows = await ctx.db
      .query("competitors")
      .withIndex("by_site_domain", (q) => q.eq("siteId", siteId))
      .take(200);
    return rows
      .filter((r) => r.active)
      .map((r) => ({ id: r._id, domain: r.domain, source: r.source, createdAt: r.createdAt }));
  },
});

export const add = orgMutation({
  args: { siteId: v.id("sites"), url: v.string() },
  handler: async (ctx, { siteId, url }) => {
    const site = await getOwnSite(ctx, siteId);
    const parsed = parseSiteUrl(url);
    if (typeof parsed === "string") throw appError("INVALID_ARGUMENT", parsed);
    if (parsed.domain === site.domain) throw appError("INVALID_ARGUMENT", "That's your own site");

    const existing = await ctx.db
      .query("competitors")
      .withIndex("by_site_domain", (q) => q.eq("siteId", siteId).eq("domain", parsed.domain))
      .unique();
    if (existing?.active) return existing._id;

    const active = (
      await ctx.db
        .query("competitors")
        .withIndex("by_site_domain", (q) => q.eq("siteId", siteId))
        .take(200)
    ).filter((r) => r.active);
    if (active.length >= MAX_ACTIVE_COMPETITORS) throw appError("QUOTA_EXCEEDED", `At most ${MAX_ACTIVE_COMPETITORS} competitors`);

    if (existing) {
      // A previously removed (derived) competitor: switch it back on.
      await ctx.db.patch(existing._id, { active: true });
      await audit(ctx, "competitor.reactivated", "competitors", existing._id, { active: false }, { active: true });
      return existing._id;
    }
    const id = await ctx.db.insert("competitors", {
      orgId: ctx.org._id,
      siteId,
      domain: parsed.domain,
      source: "owner",
      active: true,
      createdAt: Date.now(),
    });
    await audit(ctx, "competitor.added", "competitors", id, undefined, { domain: parsed.domain });
    return id;
  },
});

export const remove = orgMutation({
  args: { competitorId: v.id("competitors") },
  handler: async (ctx, { competitorId }) => {
    const row = await ctx.db.get(competitorId);
    assertSameOrg(ctx, row);
    if (row.source === "owner") await ctx.db.delete(competitorId);
    else await ctx.db.patch(competitorId, { active: false });
    await audit(ctx, "competitor.removed", "competitors", competitorId, { domain: row.domain, source: row.source }, undefined);
  },
});
