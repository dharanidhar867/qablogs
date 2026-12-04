import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import type { MutationCtx } from "../_generated/server";

/**
 * M02.4 fan-out spreader for `*All` crons: schedule one job per site at a random moment in the
 * next `windowMs` (default one hour), so vendor load stays smooth instead of spiking on the hour.
 *
 *   export const startAll = internalMutation({ handler: async (ctx) => {
 *     const sites = await ctx.db.query("sites").withIndex(...).collect();
 *     await spreadOverWindow(ctx, internal.seo.run.startForSite, sites.map((s) => ({ siteId: s._id })));
 *   }});
 *
 * Each job should start its own workflow (startWorkflow) or enqueue into a pool.
 */
export async function spreadOverWindow<Args extends DefaultFunctionArgs>(
  ctx: MutationCtx,
  fn: FunctionReference<"mutation" | "action", "internal", Args>,
  argsList: Args[],
  windowMs = 60 * 60_000,
): Promise<number> {
  // Generic Args can't satisfy the scheduler's optional-args overload; the reference fixes the type.
  const target = fn as FunctionReference<"mutation" | "action", "internal">;
  for (const args of argsList) {
    await ctx.scheduler.runAfter(Math.floor(Math.random() * windowMs), target, args);
  }
  return argsList.length;
}
