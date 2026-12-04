import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import { getSetting } from "../lib/settings";
import { expectAppError, newTest, seedOrg, seedStaff } from "../test.helpers";

describe("settings", () => {
  test("resolves site → org → plan → global → default", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const admin = await seedStaff(t, "boss", "admin");
    const scope = { siteId: "site_1", orgId: a.orgId, plan: "starter" };
    const read = () => t.run(async (ctx) => getSetting(ctx, "crawl.pageBudget", scope));

    expect(await read()).toBe(150);
    await admin.as.mutation(api.core.settings.set, { scope: "global", key: "crawl.pageBudget", value: 160 });
    expect(await read()).toBe(160);
    await admin.as.mutation(api.core.settings.set, { scope: "plan", scopeId: "starter", key: "crawl.pageBudget", value: 170 });
    expect(await read()).toBe(170);
    await admin.as.mutation(api.core.settings.set, { scope: "org", scopeId: a.orgId, key: "crawl.pageBudget", value: 180 });
    expect(await read()).toBe(180);
    await admin.as.mutation(api.core.settings.set, { scope: "site", scopeId: "site_1", key: "crawl.pageBudget", value: 190 });
    expect(await read()).toBe(190);

    // Updating replaces rather than duplicating.
    await admin.as.mutation(api.core.settings.set, { scope: "site", scopeId: "site_1", key: "crawl.pageBudget", value: 195 });
    expect(await read()).toBe(195);
    const audits = await t.run(async (ctx) => ctx.db.query("auditLog").collect());
    expect(audits.filter((r) => r.entity === "settings")).toHaveLength(5);
  });

  test("rejects unknown keys, wrong types and bad scopes", async () => {
    const t = newTest();
    const admin = await seedStaff(t, "boss", "admin");
    const set = (args: Parameters<typeof admin.as.mutation<typeof api.core.settings.set>>[1]) =>
      admin.as.mutation(api.core.settings.set, args);
    await expectAppError(set({ scope: "global", key: "nope", value: 1 }), "INVALID_ARGUMENT");
    await expectAppError(set({ scope: "global", key: "crawl.pageBudget", value: "lots" }), "INVALID_ARGUMENT");
    await expectAppError(set({ scope: "plan", scopeId: "gold", key: "crawl.pageBudget", value: 1 }), "INVALID_ARGUMENT");
    await expectAppError(set({ scope: "org", scopeId: "not-an-id", key: "crawl.pageBudget", value: 1 }), "INVALID_ARGUMENT");
    await expectAppError(set({ scope: "site", key: "crawl.pageBudget", value: 1 }), "INVALID_ARGUMENT");
  });
});
