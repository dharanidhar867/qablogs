import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { adminMutation, adminQuery, staffQuery } from "../lib/functions";

/** M03 staff functions: the sites overview and the duplicate-domain review queue (admins). */

async function orgName(ctx: QueryCtx, orgId: Doc<"sites">["orgId"]) {
  return (await ctx.db.get(orgId))?.name ?? "(deleted)";
}

/** Sites of one org (staff: assigned orgs, admins: any), or with no orgId all sites (admins only). */
export const list = staffQuery({
  args: {},
  handler: async (ctx) => {
    if (!ctx.org && ctx.staffRole !== "admin") throw appError("FORBIDDEN", "Pick an organization");
    const sites = ctx.org
      ? await ctx.db
          .query("sites")
          .withIndex("by_org", (q) => q.eq("orgId", ctx.org!._id))
          .take(200)
      : await ctx.db.query("sites").order("desc").take(200);
    return await Promise.all(
      sites.map(async (s) => ({
        id: s._id,
        orgId: s.orgId,
        orgName: await orgName(ctx, s.orgId),
        domain: s.domain,
        status: s.status,
        urlCheck: s.urlCheck.status,
        review: s.review?.status ?? null,
        createdAt: s.createdAt,
      })),
    );
  },
});

/** Sites waiting for a duplicate-domain decision, with every org that has the domain. */
export const reviewQueue = adminQuery({
  args: {},
  handler: async (ctx) => {
    const pending = await ctx.db
      .query("sites")
      .withIndex("by_review_status", (q) => q.eq("review.status", "pending"))
      .take(100);
    return await Promise.all(
      pending.map(async (s) => {
        const sameDomain = await ctx.db
          .query("sites")
          .withIndex("by_domain", (q) => q.eq("domain", s.domain))
          .take(20);
        return {
          id: s._id,
          domain: s.domain,
          orgName: await orgName(ctx, s.orgId),
          reason: s.review!.reason,
          createdAt: s.createdAt,
          others: await Promise.all(
            sameDomain
              .filter((o) => o._id !== s._id)
              .map(async (o) => ({ orgName: await orgName(ctx, o.orgId), status: o.status, createdAt: o.createdAt })),
          ),
        };
      }),
    );
  },
});

export const decideReview = adminMutation({
  args: { siteId: v.id("sites"), approve: v.boolean() },
  handler: async (ctx, { siteId, approve }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    if (site.review?.status !== "pending") throw appError("INVALID_TRANSITION", "Site is not waiting for review");
    const review = { ...site.review, status: approve ? ("approved" as const) : ("rejected" as const), decidedBy: ctx.user._id, decidedAt: Date.now() };
    await ctx.db.patch(siteId, { review, updatedAt: Date.now() });
    await audit(ctx, approve ? "site.review_approved" : "site.review_rejected", "sites", siteId, { review: "pending" }, { review: review.status }, site.orgId);
  },
});
