import { registerEmail, registerResendStub, sentEmails } from "@convex-dev/auth/components/email/test";
import { registerPassword } from "@convex-dev/auth/components/password/test";
import { registerCore, sessionIdentity } from "@convex-dev/auth/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import workflowTest from "@convex-dev/workflow/test";
import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { expect } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { POOL_NAMES } from "./pools";
import { modules } from "./test.setup";

/**
 * A convex-test instance with every component registered: Convex Auth (with a Resend stub), the
 * workflow component, each workpool and the rate limiter. To run workflows and pool jobs to the
 * end, use fake timers and `t.finishAllScheduledFunctions(vi.runAllTimers)`.
 */
export function newTest() {
  const t = convexTest(schema, modules);
  registerCore(t);
  registerEmail(t);
  registerPassword(t);
  registerResendStub(t);
  workflowTest.register(t, "workflow");
  for (const name of POOL_NAMES) workpoolTest.register(t, name);
  rateLimiterTest.register(t, "rateLimiter");
  return t;
}

export type T = ReturnType<typeof newTest>;

export const PASSWORD = "correct horse battery staple";

/** The `code` query parameter of the last link emailed to `email`. */
export async function lastEmailCode(t: T, email: string): Promise<string> {
  const mails = (await sentEmails(t)).filter((m) => m.to.includes(email));
  const mail = mails.at(-1);
  if (!mail) throw new Error(`No email sent to ${email}`);
  const body = `${mail.text ?? ""}\n${mail.html ?? ""}`;
  const match = body.match(/[?&]code=([^&\s"'<>]+)/);
  if (!match) throw new Error(`No code link in email to ${email}`);
  return decodeURIComponent(match[1].replace(/&amp;$/, ""));
}

let ipCounter = 0;

/**
 * A client with request metadata. Convex Auth rate-limits sign-up and sign-in per client IP,
 * so each simulated client gets its own documentation-range IP.
 */
export function client(t: T, ip = `198.51.100.${(ipCounter++ % 250) + 1}`) {
  return t.withRequestMetadata({ ip, userAgent: "vitest" });
}

/** Sign up through the real email + password flow (verification link included). */
export async function signUp(t: T, email: string, password = PASSWORD) {
  const browser = client(t);
  const started = await browser.mutation(api.auth.signUpWithEmailPassword, { email, password });
  if (!started.success) throw new Error(`sign-up failed: ${JSON.stringify(started.userError)}`);
  const emailCode = await lastEmailCode(t, email);
  const done = await browser.mutation(api.auth.completeSignUpWithEmailPassword, {
    emailCode,
    browserSecret: started.browserSecret,
  });
  if (done.status !== "complete") throw new Error(`verification failed: ${JSON.stringify(done.userError)}`);
  return {
    userId: done.tokens.userId as Id<"users">,
    refreshToken: done.tokens.refreshToken,
    as: browser.withIdentity(sessionIdentity(done.tokens)),
  };
}

/** A signed-up user who created a workspace (owner, active org). */
export async function seedOrg(t: T, name: string) {
  const user = await signUp(t, `${name}@example.com`);
  const orgId = await user.as.mutation(api.core.orgs.create, { name: `${name} Inc` });
  return { ...user, orgId };
}

export async function seedStaff(
  t: T,
  name: string,
  staffRole: "writer" | "editor" | "admin",
  assignedOrgs: Id<"organizations">[] = [],
) {
  const user = await signUp(t, `staff-${name}@example.com`);
  await t.run(async (ctx) => {
    await ctx.db.patch(user.userId, { isStaff: true, staffRole });
    for (const orgId of assignedOrgs) await ctx.db.insert("staffAssignments", { userId: user.userId, orgId });
  });
  return user;
}

/** Assert a call is rejected with the given app error code (default FORBIDDEN). */
export async function expectAppError(promise: Promise<unknown>, code = "FORBIDDEN") {
  await expect(promise).rejects.toSatisfy((e: unknown) => {
    const data = (e as { data?: { code?: string } }).data;
    return data?.code === code;
  });
}
