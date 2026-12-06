import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { slotTimes } from "./rules";

/**
 * M08.1 calendar slots: `open` slots for the next `planning.horizonWeeks` + 1 weeks from the site's
 * cadence (weekday + local hour in its timezone, stored as UTC ms).
 *
 * Idempotent: a slot already at a wanted time is kept. When the cadence or timezone changes, future
 * `open` slots that no longer fit are deleted; slots with a topic or post stay where they are (moving
 * them reschedules jobs, M08.4). Only live (`active`) sites get slots.
 */

export async function ensureSlots(ctx: MutationCtx, site: Doc<"sites">, now = Date.now()): Promise<{ created: number; removed: number }> {
  if (site.status !== "active") return { created: 0, removed: 0 };
  const horizon = await getSetting(ctx, "planning.horizonWeeks", { siteId: site._id, orgId: site.orgId });
  const wanted = slotTimes(site.cadence, site.timezone, now, horizon + 1);
  const wantedAt = new Set(wanted.map((s) => s.publishAt));

  const existing = await ctx.db
    .query("calendarSlots")
    .withIndex("by_site_publishAt", (q) => q.eq("siteId", site._id).gt("publishAt", now))
    .collect();
  const have = new Set<number>();
  let removed = 0;
  for (const slot of existing) {
    if (wantedAt.has(slot.publishAt) && !have.has(slot.publishAt)) {
      have.add(slot.publishAt);
    } else if (slot.status === "open" && !slot.topicId && !slot.postId) {
      await ctx.db.delete(slot._id);
      removed++;
    }
  }
  let created = 0;
  for (const s of wanted) {
    if (have.has(s.publishAt)) continue;
    await ctx.db.insert("calendarSlots", { orgId: site.orgId, siteId: site._id, publishAt: s.publishAt, localDate: s.localDate, status: "open" });
    created++;
  }
  return { created, removed };
}

/** Make sure a site has its slots for the planning horizon. Operator: `npx convex run planning/slots:ensure '{"siteId":"…"}'`. */
export const ensure = internalMutation({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get(siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    return await ensureSlots(ctx, site);
  },
});
