import { v } from "convex/values";
import { components } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { getSetting } from "../lib/settings";

/** Convex Auth user callbacks (attached in convex/auth.ts). */

const methodValidator = v.object({ name: v.string(), profile: v.any() });

export const createUser = internalMutation({
  args: { method: methodValidator },
  returns: v.id("users"),
  handler: async (ctx) => {
    const userId = await ctx.db.insert("users", { isStaff: false, createdAt: Date.now() });
    await audit(ctx, "user.created", "users", userId);
    return userId;
  },
});

/** Runs on every sign-in (including right after sign-up): sync the email copy, bootstrap admins. */
export const onSignIn = internalMutation({
  args: { method: methodValidator, userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get(userId);
    if (!user) return null;
    const primary = await ctx.runQuery(components.authEmail.verifiedEmails.getPrimaryEmail, { userId });
    const email = primary?.trim().toLowerCase();
    await ctx.db.patch(userId, { lastSignInAt: Date.now(), ...(email && email !== user.email ? { email } : {}) });
    await maybeBootstrapAdmin(ctx, { ...user, email: email ?? user.email });
    return null;
  },
});

/**
 * First-admin bootstrap: users whose verified email is listed in BOOTSTRAP_ADMIN_EMAILS (env,
 * comma separated) or the `auth.bootstrapAdminEmails` setting become staff admins.
 */
export async function maybeBootstrapAdmin(ctx: MutationCtx, user: Doc<"users">): Promise<void> {
  if (user.isStaff || !user.email) return;
  const fromEnv = process.env.BOOTSTRAP_ADMIN_EMAILS ?? "";
  const fromSetting = await getSetting(ctx, "auth.bootstrapAdminEmails");
  const allowed = `${fromEnv},${fromSetting}`
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(user.email)) return;
  await ctx.db.patch(user._id, { isStaff: true, staffRole: "admin" });
  await audit(ctx, "staff.bootstrap_admin", "users", user._id, { isStaff: false }, { staffRole: "admin" });
}
