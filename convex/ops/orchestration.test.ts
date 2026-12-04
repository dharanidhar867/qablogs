import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { crawlLimitConfig, takeToken } from "../limits";
import { validateSettingValue } from "../lib/settings";
import { POOL_CONFIG } from "../pools";
import { expectAppError, newTest, seedOrg, seedStaff, type T } from "../test.helpers";
import { fanOut } from "./fanout";
import { readableError, restartRun, startWorkflow } from "./runs";
import { expectedStageMs } from "./stuck";

type DemoArgs = { jobs: number; pool: keyof typeof POOL_CONFIG; jobMs: number; failEvery: number; failVerifyTimes: number };

async function startDemo(t: T, args: Partial<DemoArgs> = {}) {
  const full: DemoArgs = { jobs: 10, pool: "crawlPool", jobMs: 0, failEvery: 0, failVerifyTimes: 0, ...args };
  return await t.run((ctx) => startWorkflow(ctx, internal.ops.demo.demoFanOut, full, { name: "demoFanOut" }));
}

const drain = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);
const getRun = (t: T, runId: Id<"workflowRuns">) => t.run(async (ctx) => (await ctx.db.get(runId))!);
const getProbe = (t: T, workflowId: string) =>
  t.run(async (ctx) => (await ctx.db.query("demoProbes").withIndex("by_runKey", (q) => q.eq("runKey", workflowId)).unique())!);
const getFanOuts = (t: T, workflowId: string) =>
  t.run(async (ctx) => await ctx.db.query("fanOuts").withIndex("by_workflowId", (q) => q.eq("workflowId", workflowId)).collect());

describe("workflows, pools and fan-out", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("demo fans out 100 jobs through a pool, within its parallelism, and completes", { timeout: 60_000 }, async () => {
    const t = newTest();
    const { runId, workflowId } = await startDemo(t, { jobs: 100, pool: "crawlPool" });
    expect((await getRun(t, runId)).status).toBe("running");
    await drain(t);

    const run = await getRun(t, runId);
    expect(run).toMatchObject({ status: "completed", stage: "done", progress: 100 });
    const probe = await getProbe(t, workflowId);
    expect(probe.done).toBe(100);
    expect(probe.maxActive).toBeGreaterThan(1); // jobs really ran concurrently
    expect(probe.maxActive).toBeLessThanOrEqual(POOL_CONFIG.crawlPool.maxParallelism);
    const [fan] = await getFanOuts(t, workflowId);
    expect(fan).toMatchObject({ total: 100, pending: 0, succeeded: 100, failed: 0 });
  });

  test("non-retryable job errors are not retried and are counted as failures", async () => {
    const t = newTest();
    const { runId, workflowId } = await startDemo(t, { jobs: 20, failEvery: 10 });
    await drain(t);
    // Jobs 10 and 20 fail; the workflow decides what failures mean (the demo still completes).
    expect((await getRun(t, runId)).status).toBe("completed");
    const [fan] = await getFanOuts(t, workflowId);
    expect(fan).toMatchObject({ succeeded: 18, failed: 2, pending: 0 });
    expect(fan.errors[0].error).toBe("VALIDATION_FAILED: demo job set to fail");
    // Exactly one run per job: the pool's 3-attempt policy didn't retry the failures.
    expect((await getProbe(t, workflowId)).done).toBe(20);
  });

  test("a failed run restarts from its first unfinished step without re-running the fan-out", async () => {
    const t = newTest();
    const { runId, workflowId } = await startDemo(t, { jobs: 30, failVerifyTimes: 1 });
    await drain(t);
    const failed = await getRun(t, runId);
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toBe("VALIDATION_FAILED: demo: simulated verify failure (restart the run to resume)");

    await t.run(async (ctx) => {
      await restartRun(ctx, (await ctx.db.get(runId))!);
    });
    expect((await getRun(t, runId)).status).toBe("running");
    await drain(t);

    expect(await getRun(t, runId)).toMatchObject({ status: "completed", restarts: 1 });
    expect((await getProbe(t, workflowId)).done).toBe(30); // no job ran twice
    expect(await getFanOuts(t, workflowId)).toHaveLength(1);
  });

  test("fanOut is idempotent per workflow and name", async () => {
    const t = newTest();
    const first = await t.run((ctx) =>
      fanOut(ctx, { workflowId: "wf1", name: "jobs", pool: "seoPool", fn: internal.ops.demo.job, items: [{ runKey: "x", jobMs: 0, fail: false }] }),
    );
    const again = await t.run((ctx) =>
      fanOut(ctx, { workflowId: "wf1", name: "jobs", pool: "seoPool", fn: internal.ops.demo.job, items: [{ runKey: "x", jobMs: 0, fail: false }] }),
    );
    expect(first.alreadyStarted).toBe(false);
    expect(again).toMatchObject({ alreadyStarted: true, fanOutId: first.fanOutId });
    expect(await getFanOuts(t, "wf1")).toHaveLength(1);
  });

  test("stuck sweeper flags an overdue stage and, with ops.autoRestart, restarts it", async () => {
    const t = newTest();
    const { runId } = await startDemo(t, { jobs: 5 });
    const old = Date.now() - 3 * 60 * 60_000; // default: 60 min × 2 allowed
    await t.run((ctx) => ctx.db.patch(runId, { stageStartedAt: old }));

    const first = await t.mutation(internal.ops.stuck.sweep, {});
    expect(first).toMatchObject({ stuck: 1, restarted: 0 });
    expect((await getRun(t, runId)).stuckAt).toBeTypeOf("number");

    await t.run((ctx) => ctx.db.insert("settings", { scope: "global", key: "ops.autoRestart", value: true, updatedAt: Date.now() }));
    const second = await t.mutation(internal.ops.stuck.sweep, {});
    expect(second).toMatchObject({ stuck: 1, restarted: 1 });
    const restarted = await getRun(t, runId);
    expect(restarted).toMatchObject({ status: "running", restarts: 1 });
    expect(restarted.stuckAt).toBeUndefined();

    await drain(t);
    expect((await getRun(t, runId)).status).toBe("completed");
  });

  test("cleanup deletes old journals and fan-out counters but keeps the run row", async () => {
    const t = newTest();
    const { runId, workflowId } = await startDemo(t, { jobs: 3 });
    await drain(t);
    await t.run((ctx) => ctx.db.patch(runId, { finishedAt: Date.now() - 40 * 86_400_000 }));
    expect(await t.mutation(internal.ops.stuck.cleanupFinished, {})).toEqual({ cleaned: 1 });
    expect((await getRun(t, runId)).cleanedUp).toBe(true);
    expect(await getFanOuts(t, workflowId)).toHaveLength(0);
    expect(await t.mutation(internal.ops.stuck.cleanupFinished, {})).toEqual({ cleaned: 0 });
  });
});

describe("admin console functions", () => {
  test("admins cancel a running workflow; the run shows cancelled and is audited", async () => {
    const t = newTest();
    const admin = await seedStaff(t, "ada", "admin");
    const runId = await admin.as.mutation(api.ops.admin.startDemo, { jobs: 5, pool: "imagePool", jobMs: 0 });
    await admin.as.mutation(api.ops.admin.cancel, { runId });
    expect((await getRun(t, runId)).status).toBe("cancelled");
    await expectAppError(admin.as.mutation(api.ops.admin.cancel, { runId }), "INVALID_TRANSITION");
    const audits = await t.run((ctx) => ctx.db.query("auditLog").withIndex("by_entity", (q) => q.eq("entity", "workflowRuns").eq("entityId", runId)).collect());
    expect(audits.map((a) => a.action)).toEqual(["workflow.demo_started", "workflow.cancelled"]);
  });

  test("only admins can start, cancel or restart; clients can't list runs", async () => {
    const t = newTest();
    const owner = await seedOrg(t, "acme");
    const editor = await seedStaff(t, "ed", "editor", [owner.orgId]);
    await expectAppError(editor.as.mutation(api.ops.admin.startDemo, { jobs: 1, pool: "imagePool" }));
    await expectAppError(owner.as.query(api.ops.admin.listRuns, { view: "running" }));
    await expectAppError(owner.as.mutation(api.ops.admin.startDemo, { jobs: 1, pool: "imagePool" }));
  });

  test("non-admin staff see only runs of their assigned orgs (cross-tenant)", async () => {
    const t = newTest();
    const a = await seedOrg(t, "alpha");
    const b = await seedOrg(t, "beta");
    const writer = await seedStaff(t, "wes", "writer", [a.orgId]);
    const now = Date.now();
    const base = { name: "siteIngestion", status: "running" as const, stage: "fetch", progress: 10, stageStartedAt: now, startedAt: now, updatedAt: now, restarts: 0 };
    const [runA, runB] = await t.run(async (ctx) => [
      await ctx.db.insert("workflowRuns", { ...base, orgId: a.orgId }),
      await ctx.db.insert("workflowRuns", { ...base, orgId: b.orgId }),
      await ctx.db.insert("workflowRuns", { ...base }),
    ]);
    const seen = await writer.as.query(api.ops.admin.listRuns, { view: "running" });
    expect(seen.map((r) => r.id)).toEqual([runA]);
    expect(seen[0].orgName).toBe("alpha Inc");
    await expectAppError(writer.as.query(api.ops.admin.runSteps, { runId: runB }));
  });
});

describe("pure helpers", () => {
  test("expectedStageMs falls back stage → workflow → default", () => {
    const m = { "siteIngestion.fetch": 30, siteIngestion: 20, default: 10 };
    expect(expectedStageMs(m, "siteIngestion", "fetch")).toBe(30 * 60_000);
    expect(expectedStageMs(m, "siteIngestion", "classify")).toBe(20 * 60_000);
    expect(expectedStageMs(m, "brainBuild", "embed")).toBe(10 * 60_000);
    expect(expectedStageMs({}, "x", "y")).toBe(60 * 60_000);
  });

  test("crawlLimitConfig: never faster than 1/rps, slower for Crawl-delay, no burst", () => {
    expect(crawlLimitConfig(1)).toEqual({ kind: "token bucket", rate: 1, period: 1000, capacity: 1 });
    expect(crawlLimitConfig(2)).toMatchObject({ period: 500, capacity: 1 });
    expect(crawlLimitConfig(1, 10)).toMatchObject({ period: 10_000, capacity: 1 });
    expect(crawlLimitConfig(1, 0.2)).toMatchObject({ period: 1000 });
    expect(crawlLimitConfig(0)).toMatchObject({ period: 1000 });
  });

  test("readableError unwraps serialized ConvexErrors", () => {
    expect(readableError('ConvexError: {"__convexWorkpoolNonRetryable":true,"message":"FETCH_BLOCKED: robots"}')).toBe("FETCH_BLOCKED: robots");
    expect(readableError('Uncaught ConvexError: {"code":"VENDOR_ERROR","message":"502","retryable":true}')).toBe("VENDOR_ERROR: 502");
    expect(readableError("Error: boom")).toBe("Error: boom");
    expect(readableError("ConvexError: {not json")).toBe("ConvexError: {not json");
  });

  test("object settings must map names to finite numbers", () => {
    expect(validateSettingValue("ops.stageMinutes", { "siteIngestion.fetch": 30 })).toBeNull();
    expect(validateSettingValue("ops.stageMinutes", { x: "30" })).toMatch(/finite number/);
    expect(validateSettingValue("ops.stageMinutes", [30])).toMatch(/expects a object/);
  });
});

describe("rate limits", () => {
  // Freeze the clock: on a busy machine a second can pass between calls and refill the bucket.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  test("crawlPerDomain allows one request per second per domain, then a retryable error", async () => {
    const t = newTest();
    await t.run((ctx) => takeToken(ctx, "crawlPerDomain", { key: "a.example" }));
    // Another domain has its own bucket.
    await t.run((ctx) => takeToken(ctx, "crawlPerDomain", { key: "b.example" }));
    const err = await t.run((ctx) => takeToken(ctx, "crawlPerDomain", { key: "a.example" })).catch((e: unknown) => e);
    const data = (err as { data?: { code: string; retryable: boolean; retryAfterMs: number } }).data;
    expect(data).toMatchObject({ code: "VENDOR_RATE_LIMIT", retryable: true });
    expect(data!.retryAfterMs).toBeGreaterThan(0);
    expect(data!.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  test("Crawl-delay config slows a domain down", async () => {
    const t = newTest();
    const config = crawlLimitConfig(1, 10);
    await t.run((ctx) => takeToken(ctx, "crawlPerDomain", { key: "slow.example", config }));
    const err = await t.run((ctx) => takeToken(ctx, "crawlPerDomain", { key: "slow.example", config })).catch((e: unknown) => e);
    expect((err as { data: { retryAfterMs: number } }).data.retryAfterMs).toBeGreaterThan(5_000);
  });
});
