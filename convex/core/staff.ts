import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { adminMutation, adminQuery, staffQuery } from "../lib/functions";
import { staffRoleValidator } from "./schema";

/** Client orgs the calling staff member can work on (all for admins). */
export const listOrgs = staffQuery({
  args: {},
  handler: async (ctx) => {
    if (ctx.staffRole === "admin") {
      const orgs = await ctx.db.query("organizations").order("desc").take(500);
      return orgs.filter((o) => o.deletedAt === undefined);
    }
    const assignments = await ctx.db
      .query("staffAssignments")
      .withIndex("by_user_org", (q) => q.eq("userId", ctx.user._id))
      .collect();
    const orgs = await Promise.all(assignments.map((a) => ctx.db.get(a.orgId)));
    return orgs.filter((o): o is Doc<"organizations"> => o !== null && o.deletedAt === undefined);
  },
});

export const listStaff = adminQuery({
  args: {},
  handler: async (ctx) => {
    const staff = await ctx.db
      .query("users")
      .withIndex("by_isStaff", (q) => q.eq("isStaff", true))
      .collect();
    return staff.map((u) => ({ id: u._id, email: u.email, name: u.name ?? null, staffRole: u.staffRole ?? null }));
  },
});

/** Grant or revoke staff access by email (the user must have signed in once). */
export const setStaffRole = adminMutation({
  args: { email: v.string(), staffRole: v.union(staffRoleValidator, v.null()) },
  handler: async (ctx, { email, staffRole }) => {
    const target = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email.trim().toLowerCase()))
      .first();
    if (!target) throw appError("NOT_FOUND", "No user with that email has signed in yet");
    if (target._id === ctx.user._id && staffRole !== "admin") {
      throw appError("INVALID_ARGUMENT", "You cannot remove your own admin role");
    }
    const before = { isStaff: target.isStaff, staffRole: target.staffRole };
    await ctx.db.patch(target._id, { isStaff: staffRole !== null, staffRole: staffRole ?? undefined });
    await audit(ctx, "staff.role_set", "users", target._id, before, { staffRole });
  },
});

/** Assign a staff member to the org given as `orgId`. */
export const assign = adminMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    if (!ctx.org) throw appError("INVALID_ARGUMENT", "orgId is required");
    const orgId = ctx.org._id;
    const target = await ctx.db.get(userId);
    if (!target?.isStaff) throw appError("INVALID_ARGUMENT", "User is not staff");
    const existing = await ctx.db
      .query("staffAssignments")
      .withIndex("by_user_org", (q) => q.eq("userId", userId).eq("orgId", orgId))
      .unique();
    if (existing) return;
    const id = await ctx.db.insert("staffAssignments", { userId, orgId });
    await audit(ctx, "staff.assigned", "staffAssignments", id, undefined, { userId });
  },
});

export const unassign = adminMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    if (!ctx.org) throw appError("INVALID_ARGUMENT", "orgId is required");
    const orgId = ctx.org._id;
    const existing = await ctx.db
      .query("staffAssignments")
      .withIndex("by_user_org", (q) => q.eq("userId", userId).eq("orgId", orgId))
      .unique();
    if (!existing) return;
    await ctx.db.delete(existing._id);
    await audit(ctx, "staff.unassigned", "staffAssignments", existing._id, { userId }, undefined);
  },
});
