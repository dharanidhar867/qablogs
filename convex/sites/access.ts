import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { assertSameOrg } from "../lib/tenancy";

/** Load a site of the caller's org (org wrappers, or staff wrappers called with orgId). */
export async function getOwnSite(
  ctx: QueryCtx & { org: Doc<"organizations"> | null },
  siteId: Id<"sites">,
): Promise<Doc<"sites">> {
  const site = await ctx.db.get(siteId);
  assertSameOrg(ctx, site);
  return site;
}
