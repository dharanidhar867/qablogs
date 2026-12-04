import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { resolveOrgContext, resolveStaffContext } from "../lib/auth";

/** Used by orgAction: actions have no db, so resolve the caller's org in a query. */
export const resolveOrgForAction = internalQuery({
  args: {},
  handler: async (ctx) => await resolveOrgContext(ctx),
});

/** Used by staffAction/adminAction. */
export const resolveStaffForAction = internalQuery({
  args: { orgId: v.optional(v.id("organizations")), adminOnly: v.boolean() },
  handler: async (ctx, { orgId, adminOnly }) => await resolveStaffContext(ctx, orgId, { adminOnly }),
});
