import { afterEach, describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import { client, expectAppError, newTest, PASSWORD, signUp } from "../test.helpers";

afterEach(() => {
  delete process.env.BOOTSTRAP_ADMIN_EMAILS;
});

describe("email + password sign-up and sign-in", () => {
  test("sign-up creates an app user with the verified email copied", async () => {
    const t = newTest();
    const alice = await signUp(t, "Alice@Example.com");
    const user = await t.run(async (ctx) => ctx.db.get(alice.userId));
    expect(user?.email).toBe("alice@example.com");
    expect(user?.isStaff).toBe(false);
    const session = await alice.as.query(api.core.me.session, {});
    expect(session.status).toBe("no_active_org");
  });

  test("sign-in checks the password", async () => {
    const t = newTest();
    await signUp(t, "bob@example.com");
    const browser = client(t);
    const wrong = await browser.mutation(api.auth.signInWithEmailPassword, { email: "bob@example.com", password: "nope nope nope" });
    expect(wrong.status).toBe("error");
    const right = await browser.mutation(api.auth.signInWithEmailPassword, { email: "bob@example.com", password: PASSWORD });
    expect(right.status).toBe("complete");
  });

  test("signing out ends the session", async () => {
    const t = newTest();
    const carol = await signUp(t, "carol@example.com");
    await carol.as.mutation(api.core.orgs.create, { name: "Carol Co" });
    expect((await carol.as.query(api.core.me.current, {})).org.name).toBe("Carol Co");
    await carol.as.mutation(api.auth.signOut, { refreshToken: carol.refreshToken });
    await expectAppError(carol.as.query(api.core.me.current, {}), "UNAUTHENTICATED");
    expect((await carol.as.query(api.core.me.session, {})).status).toBe("signed_out");
  });

  test("bootstrap admin emails become staff admins on sign-in", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "Founder@Example.com";
    const t = newTest();
    const founder = await signUp(t, "founder@example.com");
    const user = await t.run(async (ctx) => ctx.db.get(founder.userId));
    expect(user?.isStaff).toBe(true);
    expect(user?.staffRole).toBe("admin");
  });
});

describe("workspaces", () => {
  test("create makes the caller owner and selects it", async () => {
    const t = newTest();
    const dan = await signUp(t, "dan@example.com");
    const orgId = await dan.as.mutation(api.core.orgs.create, { name: "  Dan's Dental  " });
    const mine = await dan.as.query(api.core.orgs.mine, {});
    expect(mine).toEqual([{ id: orgId, name: "Dan's Dental", role: "owner", active: true }]);
    const session = await dan.as.query(api.core.me.session, {});
    expect(session.status === "ok" && session.role).toBe("owner");
  });

  test("names are validated; anonymous callers rejected", async () => {
    const t = newTest();
    const eve = await signUp(t, "eve@example.com");
    await expectAppError(eve.as.mutation(api.core.orgs.create, { name: "x" }), "INVALID_ARGUMENT");
    await expectAppError(t.mutation(api.core.orgs.create, { name: "Anon Ltd" }), "UNAUTHENTICATED");
  });

  test("setActive switches between own workspaces only", async () => {
    const t = newTest();
    const fay = await signUp(t, "fay@example.com");
    const first = await fay.as.mutation(api.core.orgs.create, { name: "First" });
    await fay.as.mutation(api.core.orgs.create, { name: "Second" });
    expect((await fay.as.query(api.core.me.current, {})).org.name).toBe("Second");
    await fay.as.mutation(api.core.orgs.setActive, { orgId: first });
    expect((await fay.as.query(api.core.me.current, {})).org.name).toBe("First");

    const gus = await signUp(t, "gus@example.com");
    const gusOrg = await gus.as.mutation(api.core.orgs.create, { name: "Gus Garage" });
    await expectAppError(fay.as.mutation(api.core.orgs.setActive, { orgId: gusOrg }), "FORBIDDEN");
  });
});
