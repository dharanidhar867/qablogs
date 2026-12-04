import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { appError } from "./errors";

/**
 * Session → user → org resolution used by every wrapper in functions.ts.
 *
 * The user comes from the Convex Auth session (getAuthUserId checks the session is still live).
 * The active client org is `users.activeOrgId`, set by core.orgs.setActiveOrg / createOrganization;
 * membership is re-checked on every call, so removing a member takes effect immediately.
 */

export type OrgContext = {
  user: Doc<"users">;
  org: Doc<"organizations">;
  membership: Doc<"memberships">;
  role: Doc<"memberships">["role"];
};

export type StaffContext = {
  user: Doc<"users">;
  staffRole: NonNullable<Doc<"users">["staffRole"]>;
  /** The client org the staff member is acting on, when the function took `orgId`. */
  org: Doc<"organizations"> | null;
};

/** The signed-in user, or null. */
export async function getCurrentUser(ctx: QueryCtx): Promise<Doc<"users"> | null> {
  const userId = await getAuthUserId(ctx);
  if (userId === null) return null;
  return await ctx.db.get(userId as Id<"users">);
}

export async function requireUser(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await getCurrentUser(ctx);
  if (!user) throw appError("UNAUTHENTICATED", "Sign in required");
  return user;
}

export async function getMembership(ctx: QueryCtx, userId: Id<"users">, orgId: Id<"organizations">) {
  return await ctx.db
    .query("memberships")
    .withIndex("by_user_org", (q) => q.eq("userId", userId).eq("orgId", orgId))
    .unique();
}

/** Resolve the caller's active client org. Throws if the caller is not a member. */
export async function resolveOrgContext(ctx: QueryCtx): Promise<OrgContext> {
  const user = await requireUser(ctx);

  let membership: Doc<"memberships"> | null = null;
  if (user.activeOrgId) {
    membership = await getMembership(ctx, user._id, user.activeOrgId);
    if (!membership) throw appError("FORBIDDEN", "Not a member of the selected organization");
  } else {
    // No selection yet: use the only membership if there is exactly one.
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user_org", (q) => q.eq("userId", user._id))
      .take(2);
    if (memberships.length !== 1) throw appError("NO_ACTIVE_ORG", "Select or create an organization");
    membership = memberships[0];
  }

  const org = await ctx.db.get(membership.orgId);
  if (!org || org.deletedAt !== undefined) throw appError("FORBIDDEN", "Organization is not available");
  return { user, org, membership, role: membership.role };
}

/**
 * Resolve a staff caller. If `orgId` is given, the staff member must be an admin
 * or assigned to that org.
 */
export async function resolveStaffContext(
  ctx: QueryCtx,
  orgId: Id<"organizations"> | undefined,
  opts: { adminOnly?: boolean } = {},
): Promise<StaffContext> {
  const user = await requireUser(ctx);
  if (!user.isStaff || !user.staffRole) throw appError("FORBIDDEN", "Staff only");
  if (opts.adminOnly && user.staffRole !== "admin") throw appError("FORBIDDEN", "Admins only");

  let org: Doc<"organizations"> | null = null;
  if (orgId !== undefined) {
    org = await ctx.db.get(orgId);
    if (!org) throw appError("NOT_FOUND", "Organization not found");
    if (user.staffRole !== "admin") {
      const assignment = await ctx.db
        .query("staffAssignments")
        .withIndex("by_user_org", (q) => q.eq("userId", user._id).eq("orgId", orgId))
        .unique();
      if (!assignment) throw appError("FORBIDDEN", "Not assigned to this organization");
    }
  }
  return { user, staffRole: user.staffRole, org };
}
