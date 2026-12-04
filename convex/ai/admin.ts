import { v } from "convex/values";
import { internal } from "../_generated/api";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { adminAction, adminMutation, adminQuery, staffQuery } from "../lib/functions";
import { CONCENTRATE_BASE_URL } from "./concentrate";
import { rowToRoute } from "./internal";
import { effortValidator, tierValidator } from "./schema";
import { DEFAULT_ROUTES, TASKS, type RouteConfig } from "./tasks";

/** Effective routes: every default, with saved overrides applied, plus override-only rows. */
export const listRoutes = adminQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("modelRoutes").collect();
    const key = (r: { task: string; tier: string }) => `${r.task}/${r.tier}`;
    const byKey = new Map(rows.map((r) => [key(r), r]));
    const result: Array<RouteConfig & { overridden: boolean; enabled: boolean }> = DEFAULT_ROUTES.map((d) => {
      const row = byKey.get(key(d));
      return row ? { ...rowToRoute(row), overridden: true, enabled: row.enabled } : { ...d, overridden: false, enabled: true };
    });
    for (const row of rows) {
      if (!DEFAULT_ROUTES.some((d) => key(d) === key(row))) result.push({ ...rowToRoute(row), overridden: true, enabled: row.enabled });
    }
    return result;
  },
});

export const upsertRoute = adminMutation({
  args: {
    task: v.string(),
    tier: tierValidator,
    model: v.string(),
    effort: effortValidator,
    maxOutputTokens: v.number(),
    mode: v.union(v.literal("sync"), v.literal("stream")),
    providers: v.array(v.string()),
    fallbackModels: v.array(v.string()),
    timeoutMs: v.number(),
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    if (!(TASKS as readonly string[]).includes(args.task)) throw appError("INVALID_ARGUMENT", `Unknown task ${args.task}`);
    if (!/^[a-z0-9][a-z0-9.\-/]*$/i.test(args.model)) throw appError("INVALID_ARGUMENT", "Invalid model slug");
    if (args.maxOutputTokens < 256 || args.maxOutputTokens > 128_000) {
      throw appError("INVALID_ARGUMENT", "maxOutputTokens must be 256–128000");
    }
    if (args.timeoutMs < 10_000 || args.timeoutMs > 9.5 * 60_000) {
      throw appError("INVALID_ARGUMENT", "timeoutMs must be 10 s – 9.5 min (actions stop at 10 min)");
    }
    const existing = await ctx.db
      .query("modelRoutes")
      .withIndex("by_task_tier", (q) => q.eq("task", args.task).eq("tier", args.tier))
      .unique();
    const row = { ...args, updatedAt: Date.now() };
    if (existing) {
      await ctx.db.replace(existing._id, row);
      await audit(ctx, "ai.route.updated", "modelRoutes", existing._id, existing, row);
    } else {
      const id = await ctx.db.insert("modelRoutes", row);
      await audit(ctx, "ai.route.created", "modelRoutes", id, undefined, row);
    }
  },
});

/** Remove an override so the default applies again. */
export const resetRoute = adminMutation({
  args: { task: v.string(), tier: tierValidator },
  handler: async (ctx, { task, tier }) => {
    const existing = await ctx.db
      .query("modelRoutes")
      .withIndex("by_task_tier", (q) => q.eq("task", task).eq("tier", tier))
      .unique();
    if (!existing) return;
    await ctx.db.delete(existing._id);
    await audit(ctx, "ai.route.reset", "modelRoutes", existing._id, existing, undefined);
  },
});

/** Spend and health per task and model since `sinceMs` (client passes e.g. now − 30 days). */
export const costSummary = staffQuery({
  args: { sinceMs: v.number() },
  handler: async (ctx, { sinceMs }) => {
    const runs = await ctx.db
      .query("aiRuns")
      .withIndex("by_at", (q) => q.gte("at", sinceMs))
      .take(10_000);
    type Agg = { calls: number; costUsd: number; inputTokens: number; cacheRead: number; outputTokens: number; errors: number; latencyMs: number };
    const empty = (): Agg => ({ calls: 0, costUsd: 0, inputTokens: 0, cacheRead: 0, outputTokens: 0, errors: 0, latencyMs: 0 });
    const byTask = new Map<string, Agg>();
    const byModel = new Map<string, Agg>();
    const total = empty();
    for (const r of runs) {
      for (const agg of [total, byTask.get(r.task) ?? byTask.set(r.task, empty()).get(r.task)!, byModel.get(r.model) ?? byModel.set(r.model, empty()).get(r.model)!]) {
        agg.calls++;
        agg.costUsd += r.costUsd;
        agg.inputTokens += r.tokens.input;
        agg.cacheRead += r.tokens.cacheRead;
        agg.outputTokens += r.tokens.output;
        agg.latencyMs += r.latencyMs;
        if (r.outcome !== "ok") agg.errors++;
      }
    }
    const rows = (m: Map<string, Agg>) =>
      [...m.entries()].map(([key, a]) => ({ key, ...a })).sort((x, y) => y.costUsd - x.costUsd);
    return { total, byTask: rows(byTask), byModel: rows(byModel), truncated: runs.length === 10_000 };
  },
});

export const recentRuns = staffQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) =>
    (await ctx.db.query("aiRuns").withIndex("by_at").order("desc").take(Math.min(limit ?? 50, 200))).map((r) => ({
      id: r._id,
      at: r.at,
      task: r.task,
      model: r.servedModel ?? r.model,
      outcome: r.outcome,
      costUsd: r.costUsd,
      latencyMs: r.latencyMs,
      tokens: r.tokens,
      error: r.error ?? null,
    })),
});

/** Live end-to-end check: calls the real API with the smoke_test route (costs a fraction of a cent). */
export const runSmokeTest = adminAction({
  args: { stream: v.optional(v.boolean()) },
  handler: async (ctx, { stream }): Promise<{ ok: boolean; sum: number; model: string; servedModel: string | null; costUsd: number; attempts: number; latencyMs: number }> =>
    await ctx.runAction(internal.ai.gateway.smokeTest, { stream }),
});

type ConcentratePricing = {
  condition?: unknown;
  tokens?: {
    input?: { price?: { USD?: number } };
    output?: { price?: { USD?: number } };
    cache?: {
      read?: { price?: { USD?: number } };
      write?: {
        ephemeral_5m_input_tokens?: { price?: { USD?: number } };
        ephemeral_1h_input_tokens?: { price?: { USD?: number } };
      };
    };
  };
};

/** Refresh modelPrices from GET /v1/models/{model} (public). Uses the Anthropic provider's default tier. */
export const refreshPrices = adminAction({
  args: {},
  handler: async (ctx): Promise<{ updated: string[]; failed: string[] }> => {
    const models: string[] = await ctx.runQuery(internal.ai.internal.routedModels, {});
    const updated: string[] = [];
    const failed: string[] = [];
    for (const model of models) {
      try {
        const res = await fetch(`${CONCENTRATE_BASE_URL}/v1/models/${encodeURIComponent(model)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { providers?: Record<string, { pricing?: ConcentratePricing[] }> };
        const providers = data.providers ?? {};
        const provider = providers.anthropic ?? Object.values(providers)[0];
        const tier = provider?.pricing?.find((p) => !p.condition) ?? provider?.pricing?.[0];
        const t = tier?.tokens;
        const input = t?.input?.price?.USD;
        const output = t?.output?.price?.USD;
        if (input === undefined || output === undefined) throw new Error("no token pricing");
        await ctx.runMutation(internal.ai.internal.upsertPrice, {
          model,
          input,
          output,
          cacheRead: t?.cache?.read?.price?.USD ?? input * 0.1,
          cacheWrite5m: t?.cache?.write?.ephemeral_5m_input_tokens?.price?.USD ?? input * 1.25,
          cacheWrite1h: t?.cache?.write?.ephemeral_1h_input_tokens?.price?.USD ?? input * 2,
        });
        updated.push(model);
      } catch {
        failed.push(model);
      }
    }
    return { updated, failed };
  },
});
