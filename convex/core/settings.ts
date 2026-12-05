import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { adminMutation, staffQuery } from "../lib/functions";
import { SETTINGS_DEFAULTS, isSettingKey, validateSettingValue } from "../lib/settings";
import { settingScopeValidator } from "./schema";

/** All known keys with defaults, plus every stored override. Staff only. */
export const list = staffQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("settings").take(1000);
    return {
      defaults: Object.entries(SETTINGS_DEFAULTS).map(([key, value]) => ({ key, value })),
      overrides: rows.map((r) => ({
        id: r._id,
        scope: r.scope,
        scopeId: r.scopeId ?? null,
        key: r.key,
        value: r.value,
        updatedAt: r.updatedAt,
      })),
    };
  },
});

const PLAN_KEYS = new Set<string>(["starter", "growth", "premium", "internal"]);

/** Settings whose change must be acted on, not just read next time. */
async function onSettingChanged(ctx: MutationCtx, key: string): Promise<void> {
  // A new embedding model means re-embedding every affected site (M06.10).
  if (key === "brain.embeddingModel") await ctx.scheduler.runAfter(0, internal.brain.reembed.checkAll, {});
}

export const set = adminMutation({
  args: {
    scope: settingScopeValidator,
    scopeId: v.optional(v.string()),
    key: v.string(),
    value: v.any(),
  },
  handler: async (ctx, { scope, scopeId, key, value }) => {
    if (!isSettingKey(key)) throw appError("INVALID_ARGUMENT", `Unknown setting: ${key}`);
    const invalid = validateSettingValue(key, value);
    if (invalid) throw appError("INVALID_ARGUMENT", invalid);

    if (scope === "global" && scopeId !== undefined) throw appError("INVALID_ARGUMENT", "Global settings take no scopeId");
    if (scope !== "global" && !scopeId) throw appError("INVALID_ARGUMENT", `${scope} settings need a scopeId`);
    if (scope === "plan" && !PLAN_KEYS.has(scopeId!)) throw appError("INVALID_ARGUMENT", `Unknown plan: ${scopeId}`);
    if (scope === "org") {
      const orgId = ctx.db.normalizeId("organizations", scopeId!);
      if (!orgId || !(await ctx.db.get(orgId))) throw appError("INVALID_ARGUMENT", "Unknown organization");
    }
    // Site ids are validated once M03 adds the sites table.

    const existing = await ctx.db
      .query("settings")
      .withIndex("by_scope_key", (q) => q.eq("scope", scope).eq("scopeId", scopeId).eq("key", key))
      .unique();
    const row = { scope, scopeId, key, value, updatedBy: ctx.user._id, updatedAt: Date.now() };
    if (existing) {
      await ctx.db.replace(existing._id, row);
      await audit(ctx, "setting.updated", "settings", existing._id, existing.value, value);
    } else {
      const id = await ctx.db.insert("settings", row);
      await audit(ctx, "setting.created", "settings", id, undefined, value);
    }
    await onSettingChanged(ctx, key);
  },
});

export const remove = adminMutation({
  args: { settingId: v.id("settings") },
  handler: async (ctx, { settingId }) => {
    const existing = await ctx.db.get(settingId);
    if (!existing) return;
    await ctx.db.delete(settingId);
    await audit(ctx, "setting.removed", "settings", settingId, { key: existing.key, value: existing.value }, undefined);
    await onSettingChanged(ctx, existing.key);
  },
});
