import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import { assertSameOrg, requireRole } from "../lib/tenancy";
import { expectAppError, newTest, seedOrg, seedStaff, signUp } from "../test.helpers";

describe("org-scoped functions (cross-tenant)", () => {
  test("a member sees only their own org", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    await seedOrg(t, "beta");
    const me = await a.as.query(api.core.me.current, {});
    expect(me.org.id).toBe(a.orgId);
    expect(me.role).toBe("owner");
  });

  test("an active org without membership is rejected (FORBIDDEN)", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    // Even if activeOrgId points at another org (e.g. stale or tampered), membership is re-checked.
    await t.run(async (ctx) => ctx.db.patch(a.userId, { activeOrgId: b.orgId }));
    await expectAppError(a.as.query(api.core.me.current, {}), "FORBIDDEN");
  });

  test("removing a membership revokes access immediately", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    await t.run(async (ctx) => {
      const m = await ctx.db.query("memberships").withIndex("by_org", (q) => q.eq("orgId", a.orgId)).first();
      await ctx.db.delete(m!._id);
    });
    await expectAppError(a.as.query(api.core.me.current, {}), "FORBIDDEN");
  });

  test("anonymous callers are rejected", async () => {
    const t = newTest();
    await expectAppError(t.query(api.core.me.current, {}), "UNAUTHENTICATED");
  });

  test("with no selection, a single membership is used; two require a choice", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    await t.run(async (ctx) => ctx.db.patch(a.userId, { activeOrgId: undefined }));
    expect((await a.as.query(api.core.me.current, {})).org.id).toBe(a.orgId);

    const b = await seedOrg(t, "beta");
    await t.run(async (ctx) => {
      await ctx.db.insert("memberships", { orgId: b.orgId, userId: a.userId, role: "member" });
    });
    await expectAppError(a.as.query(api.core.me.current, {}), "NO_ACTIVE_ORG");
  });

  test("deleted orgs are not accessible", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    await t.run(async (ctx) => ctx.db.patch(a.orgId, { deletedAt: Date.now() }));
    await expectAppError(a.as.query(api.core.me.current, {}), "FORBIDDEN");
  });
});

describe("staff functions", () => {
  test("client members cannot call staff functions", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    await expectAppError(a.as.query(api.core.staff.listOrgs, {}), "FORBIDDEN");
    await expectAppError(a.as.query(api.core.settings.list, {}), "FORBIDDEN");
  });

  test("non-admin staff only reach assigned orgs", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    const writer = await seedStaff(t, "w", "writer", [a.orgId]);

    const orgs = await writer.as.query(api.core.staff.listOrgs, {});
    expect(orgs.map((o) => o._id)).toEqual([a.orgId]);
    await writer.as.query(api.core.staff.listOrgs, { orgId: a.orgId });
    await expectAppError(writer.as.query(api.core.staff.listOrgs, { orgId: b.orgId }), "FORBIDDEN");
  });

  test("admins reach every org; admin-only functions reject other staff", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const b = await seedOrg(t, "beta");
    const admin = await seedStaff(t, "boss", "admin");
    const editor = await seedStaff(t, "ed", "editor", [a.orgId]);

    expect((await admin.as.query(api.core.staff.listOrgs, {})).length).toBe(2);
    await admin.as.query(api.core.staff.listOrgs, { orgId: b.orgId });
    await expectAppError(editor.as.query(api.core.staff.listStaff, {}), "FORBIDDEN");
    await expectAppError(
      editor.as.mutation(api.core.settings.set, { scope: "global", key: "crawl.pageBudget", value: 200 }),
      "FORBIDDEN",
    );
  });

  test("admins manage staff roles and assignments; cannot demote themselves", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const admin = await seedStaff(t, "boss", "admin");
    await admin.as.mutation(api.core.staff.setStaffRole, { email: "acme@example.com", staffRole: "editor" });
    const editor = await t.run(async (ctx) => ctx.db.get(a.userId));
    expect(editor?.staffRole).toBe("editor");

    await admin.as.mutation(api.core.staff.assign, { orgId: a.orgId, userId: a.userId });
    const assignments = await t.run(async (ctx) => ctx.db.query("staffAssignments").collect());
    expect(assignments).toHaveLength(1);

    await expectAppError(
      admin.as.mutation(api.core.staff.setStaffRole, { email: "staff-boss@example.com", staffRole: null }),
      "INVALID_ARGUMENT",
    );
  });

  test("staff without a client membership see no_active_org in the portal", async () => {
    const t = newTest();
    const s = await signUp(t, "solo@example.com");
    const session = await s.as.query(api.core.me.session, {});
    expect(session.status).toBe("no_active_org");
  });
});

describe("tenancy helpers", () => {
  const org = { _id: "org1" } as never;
  test("assertSameOrg", () => {
    expect(() => assertSameOrg({ org }, null)).toThrow();
    expect(() => assertSameOrg({ org }, { orgId: "org2" } as never)).toThrow();
    expect(() => assertSameOrg({ org: null }, { orgId: "org1" } as never)).toThrow();
    expect(() => assertSameOrg({ org }, { orgId: "org1" } as never)).not.toThrow();
  });
  test("requireRole", () => {
    expect(() => requireRole({ role: "member" }, "owner")).toThrow();
    expect(() => requireRole({ role: "owner" }, "owner")).not.toThrow();
  });
});
