import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import { checkBudget } from "../billing/budget";
import { getSetting } from "../lib/settings";
import { effortValidator, outcomeValidator, tierValidator } from "./schema";
import { defaultRoute, SEED_PRICES, TASKS, type RouteConfig, type TaskName, type Tier } from "./tasks";

/** Effective route: saved row (exact tier, then "any"), else the default. */
export async function resolveRoute(ctx: QueryCtx, task: TaskName, tier: Tier): Promise<RouteConfig | null> {
  for (const t of tier === "any" ? (["any"] as const) : ([tier, "any"] as const)) {
    const row = await ctx.db
      .query("modelRoutes")
      .withIndex("by_task_tier", (q) => q.eq("task", task).eq("tier", t))
      .unique();
    if (row?.enabled) return rowToRoute(row);
  }
  return defaultRoute(task, tier) ?? null;
}

export function rowToRoute(row: Doc<"modelRoutes">): RouteConfig {
  return {
    task: row.task as TaskName,
    tier: row.tier,
    model: row.model,
    effort: row.effort,
    maxOutputTokens: row.maxOutputTokens,
    mode: row.mode,
    providers: row.providers,
    fallbackModels: row.fallbackModels,
    timeoutMs: row.timeoutMs,
  };
}

export async function priceFor(ctx: QueryCtx, model: string) {
  const row = await ctx.db
    .query("modelPrices")
    .withIndex("by_model", (q) => q.eq("model", model))
    .unique();
  if (row) return row;
  return SEED_PRICES.find((p) => p.model === model) ?? null;
}

/** Everything the gateway needs before calling the model, in one query. */
export const preflight = internalQuery({
  args: {
    task: v.string(),
    tier: tierValidator,
    orgId: v.optional(v.id("organizations")),
    estimatedInputTokens: v.number(),
  },
  handler: async (ctx, { task, tier, orgId, estimatedInputTokens }) => {
    if (!(TASKS as readonly string[]).includes(task)) return { error: `Unknown AI task: ${task}` } as const;
    const route = await resolveRoute(ctx, task as TaskName, tier);
    if (!route) return { error: `No route for ${task}/${tier}` } as const;

    const killSwitch = await getSetting(ctx, "ai.killSwitch");
    const maxRepairAttempts = await getSetting(ctx, "ai.maxRepairAttempts");
    const maxRetries = await getSetting(ctx, "ai.maxRetries");
    const price = await priceFor(ctx, route.model);
    // Estimate: full input + a quarter of the output cap (the cap is a ceiling, rarely reached).
    const estimateUsd = price
      ? (estimatedInputTokens * price.input + (route.maxOutputTokens / 4) * price.output) / 1_000_000
      : 0;
    const budget = await checkBudget(ctx, { orgId, estimateUsd });
    return {
      route,
      killSwitch,
      maxRepairAttempts,
      maxRetries,
      budget,
      price: price ? { input: price.input, output: price.output, cacheRead: price.cacheRead, cacheWrite5m: price.cacheWrite5m } : null,
    } as const;
  },
});

export const logRun = internalMutation({
  args: {
    orgId: v.optional(v.id("organizations")),
    siteId: v.optional(v.string()),
    postId: v.optional(v.string()),
    task: v.string(),
    tier: tierValidator,
    promptVersion: v.string(),
    model: v.string(),
    servedModel: v.optional(v.string()),
    effort: effortValidator,
    mode: v.string(),
    attempt: v.number(),
    tokens: v.object({
      input: v.number(),
      output: v.number(),
      reasoning: v.number(),
      cacheRead: v.number(),
      cacheWrite: v.number(),
    }),
    costUsd: v.number(),
    costSource: v.union(v.literal("concentrate"), v.literal("openrouter"), v.literal("estimate"), v.literal("none")),
    latencyMs: v.number(),
    outcome: outcomeValidator,
    errorCode: v.optional(v.string()),
    error: v.optional(v.string()),
    responseId: v.optional(v.string()),
  },
  handler: async (ctx, args) => await ctx.db.insert("aiRuns", { ...args, at: Date.now() }),
});

export const upsertPrice = internalMutation({
  args: {
    model: v.string(),
    input: v.number(),
    output: v.number(),
    cacheRead: v.number(),
    cacheWrite5m: v.number(),
    cacheWrite1h: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("modelPrices")
      .withIndex("by_model", (q) => q.eq("model", args.model))
      .unique();
    const row = { ...args, source: "concentrate" as const, updatedAt: Date.now() };
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("modelPrices", row);
  },
});

/** Distinct models used by any effective route (for price refresh). */
export const routedModels = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("modelRoutes").collect();
    const models = new Set<string>(rows.map((r) => r.model));
    for (const t of TASKS) {
      const r = defaultRoute(t, "any") ?? defaultRoute(t, "standard");
      if (r) models.add(r.model);
      const adv = defaultRoute(t, "advanced");
      if (adv) models.add(adv.model);
    }
    return [...models];
  },
});
