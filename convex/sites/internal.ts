import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { ensureSlots } from "../planning/slots";
import { canTransitionSite, type SiteStatus } from "./rules";
import { siteStatusValidator } from "./schema";

/**
 * The only way to change `sites.status` (CONVENTIONS §1, state-machines.md). Other modules
 * (M04 ingestion, M06 profile confirm, M16 lapse) call this; invalid moves throw
 * INVALID_TRANSITION.
 */
export const transitionSite = internalMutation({
  args: { siteId: v.id("sites"), to: siteStatusValidator, from: v.optional(siteStatusValidator) },
  handler: async (ctx, { siteId, to, from }): Promise<void> => await applySiteTransition(ctx, siteId, to, from),
});

/** Same as transitionSite, for code already inside a mutation (M04 start/complete handlers). */
export async function applySiteTransition(ctx: MutationCtx, siteId: Id<"sites">, to: SiteStatus, from?: SiteStatus): Promise<void> {
  const site = await ctx.db.get(siteId);
  if (!site) throw appError("NOT_FOUND", "Site not found");
  if (from !== undefined && site.status !== from) {
    throw appError("INVALID_TRANSITION", `Site is ${site.status}, expected ${from}`);
  }
  if (site.status === to) return;
  if (!canTransitionSite(site.status, to)) throw appError("INVALID_TRANSITION", `Site cannot go from ${site.status} to ${to}`);
  await ctx.db.patch(siteId, { status: to, updatedAt: Date.now() });
  // A site going live (profile confirmed, or resumed) gets its publishing slots (M08.1).
  if (to === "active") await ensureSlots(ctx, { ...site, status: to });
}

export const getForUrlCheck = internalQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    return site ? { domain: site.domain, canonicalOrigin: site.canonicalOrigin ?? null } : null;
  },
});

export const recordUrlCheck = internalMutation({
  args: {
    siteId: v.id("sites"),
    status: v.union(v.literal("ok"), v.literal("failed")),
    message: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    canonicalOrigin: v.optional(v.string()),
  },
  handler: async (ctx, { siteId, status, message, httpStatus, canonicalOrigin }): Promise<void> => {
    const site = await ctx.db.get(siteId);
    if (!site) return;
    const now = Date.now();
    await ctx.db.patch(siteId, {
      urlCheck: { status, checkedAt: now, message, httpStatus },
      ...(canonicalOrigin ? { canonicalOrigin } : {}),
      updatedAt: now,
    });
  },
});
