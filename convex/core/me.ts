import { query } from "../_generated/server";
import { getCurrentUser, resolveOrgContext } from "../lib/auth";
import { isAppError } from "../lib/errors";
import { orgQuery } from "../lib/functions";

/** Session state for the UI. Never throws for the expected "not ready" states. */
export const session = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { status: "signed_out" as const };
    const me = {
      id: user._id,
      email: user.email ?? null,
      isStaff: user.isStaff,
      staffRole: user.staffRole ?? null,
    };
    try {
      const { org, role } = await resolveOrgContext(ctx);
      return {
        status: "ok" as const,
        user: me,
        org: { id: org._id, name: org.name, plan: org.plan, billingStatus: org.billingStatus },
        role,
      };
    } catch (e) {
      if (isAppError(e, "NO_ACTIVE_ORG") || isAppError(e, "FORBIDDEN")) {
        return { status: "no_active_org" as const, user: me };
      }
      throw e;
    }
  },
});

/** The caller's org context (pattern reference for org-scoped queries). */
export const current = orgQuery({
  args: {},
  handler: async (ctx) => ({
    user: { id: ctx.user._id, email: ctx.user.email ?? null },
    org: { id: ctx.org._id, name: ctx.org.name, plan: ctx.org.plan },
    role: ctx.role,
  }),
});
