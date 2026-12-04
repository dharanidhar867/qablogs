import { customAction, customCtx, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { action, mutation, query } from "../_generated/server";
import { resolveOrgContext, resolveStaffContext, type OrgContext, type StaffContext } from "./auth";

/**
 * Tenant-safe function builders. Every browser-callable function in the app uses one of these
 * (CONVENTIONS §2). Pipeline work uses internalQuery/internalMutation/internalAction directly.
 *
 * - orgQuery / orgMutation / orgAction: caller must be a member of their active org.
 *   Adds ctx.user, ctx.org, ctx.membership, ctx.role. Never take orgId as an argument.
 * - staffQuery / staffMutation: caller must be staff. Optional `orgId` arg selects a client org
 *   (admin, or assigned staff only). Adds ctx.user, ctx.staffRole, ctx.org (or null).
 * - adminQuery / adminMutation: staff with role admin. Same optional `orgId`.
 */

export const orgQuery = customQuery(
  query,
  customCtx(async (ctx) => await resolveOrgContext(ctx)),
);

export const orgMutation = customMutation(
  mutation,
  customCtx(async (ctx) => await resolveOrgContext(ctx)),
);

export const orgAction = customAction(
  action,
  customCtx(async (ctx): Promise<OrgContext> => await ctx.runQuery(internal.core.authz.resolveOrgForAction, {})),
);

const staffArgs = { orgId: v.optional(v.id("organizations")) };

export const staffQuery = customQuery(query, {
  args: staffArgs,
  input: async (ctx, { orgId }) => ({ ctx: await resolveStaffContext(ctx, orgId), args: {} }),
});

export const staffMutation = customMutation(mutation, {
  args: staffArgs,
  input: async (ctx, { orgId }) => ({ ctx: await resolveStaffContext(ctx, orgId), args: {} }),
});

export const adminQuery = customQuery(query, {
  args: staffArgs,
  input: async (ctx, { orgId }) => ({
    ctx: await resolveStaffContext(ctx, orgId, { adminOnly: true }),
    args: {},
  }),
});

export const adminAction = customAction(action, {
  args: staffArgs,
  // Explicit types break the cycle between this builder and the generated API types.
  input: async (ctx, { orgId }): Promise<{ ctx: StaffContext; args: Record<string, never> }> => {
    const staff: StaffContext = await ctx.runQuery(internal.core.authz.resolveStaffForAction, { orgId, adminOnly: true });
    return { ctx: staff, args: {} };
  },
});

export const adminMutation = customMutation(mutation, {
  args: staffArgs,
  input: async (ctx, { orgId }) => ({
    ctx: await resolveStaffContext(ctx, orgId, { adminOnly: true }),
    args: {},
  }),
});
