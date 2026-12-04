import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { mutation, query } from "../_generated/server";
import { audit } from "../lib/audit";
import { getMembership, requireUser } from "../lib/auth";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";

/**
 * Client organizations (workspaces). With Convex Auth there is no external org service:
 * a signed-in user creates their workspace and becomes its owner. Inviting teammates
 * comes with email notifications (M14).
 */

const MAX_ORGS_PER_USER = 10;

/** Workspaces the caller belongs to, with the active one marked. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user_org", (q) => q.eq("userId", user._id))
      .collect();
    const orgs = await Promise.all(memberships.map((m) => ctx.db.get(m.orgId)));
    return memberships
      .map((m, i) => ({ membership: m, org: orgs[i] }))
      .filter((x): x is { membership: Doc<"memberships">; org: Doc<"organizations"> } =>
        x.org !== null && x.org.deletedAt === undefined,
      )
      .map(({ membership, org }) => ({
        id: org._id,
        name: org.name,
        role: membership.role,
        active: user.activeOrgId === org._id,
      }));
  },
});

export const create = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const user = await requireUser(ctx);
    const trimmed = name.trim();
    if (trimmed.length < 2 || trimmed.length > 80) {
      throw appError("INVALID_ARGUMENT", "Workspace name must be 2–80 characters");
    }
    const existing = await ctx.db
      .query("memberships")
      .withIndex("by_user_org", (q) => q.eq("userId", user._id))
      .take(MAX_ORGS_PER_USER);
    if (existing.length >= MAX_ORGS_PER_USER) {
      throw appError("QUOTA_EXCEEDED", `You can belong to at most ${MAX_ORGS_PER_USER} workspaces`);
    }

    const orgId = await ctx.db.insert("organizations", {
      name: trimmed,
      createdBy: user._id,
      plan: "starter",
      billingStatus: "trial",
      aiBudgetMonthlyUsd: await getSetting(ctx, "org.defaultAiBudgetUsd"),
      createdAt: Date.now(),
    });
    await ctx.db.insert("memberships", { orgId, userId: user._id, role: "owner" });
    await ctx.db.patch(user._id, { activeOrgId: orgId });
    await audit({ ...ctx, user }, "org.created", "organizations", orgId, undefined, { name: trimmed }, orgId);
    return orgId;
  },
});

export const setActive = mutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const user = await requireUser(ctx);
    const membership = await getMembership(ctx, user._id, orgId);
    const org = await ctx.db.get(orgId);
    if (!membership || !org || org.deletedAt !== undefined) {
      throw appError("FORBIDDEN", "Not a member of that organization");
    }
    await ctx.db.patch(user._id, { activeOrgId: orgId });
  },
});
