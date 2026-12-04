import { defineTable } from "convex/server";
import { v } from "convex/values";

/** M02 Orchestration tables. Composed into convex/schema.ts. */

export const runStatusValidator = v.union(
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
);

export const opsTables = {
  /**
   * One row per started workflow (the registry). Written by `startWorkflow` and
   * `setProgress` (ops/runs.ts). It's how the admin console, the stuck sweeper and the UI find a
   * workflow's stage and progress without knowing which module owns it. The owning row
   * (e.g. `crawlRuns`) keeps `workflowId` and points here through `entity`.
   */
  workflowRuns: defineTable({
    /** Registered workflow name (ops/runs.ts WORKFLOW_NAMES). */
    name: v.string(),
    /** Set right after the workflow starts (same transaction). */
    workflowId: v.optional(v.string()),
    orgId: v.optional(v.id("organizations")),
    /** Plain string until M03 adds the sites table. */
    siteId: v.optional(v.string()),
    /** The row this workflow works on, e.g. { table: "crawlRuns", id }. */
    entityTable: v.optional(v.string()),
    entityId: v.optional(v.string()),
    status: runStatusValidator,
    stage: v.string(),
    /** 0–100. */
    progress: v.number(),
    stageStartedAt: v.number(),
    startedAt: v.number(),
    updatedAt: v.number(),
    finishedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    /** Set by the stuck sweeper; cleared when the stage changes or the run is restarted. */
    stuckAt: v.optional(v.number()),
    restarts: v.number(),
    /** True while ops restarts the run, so the cancel it does first isn't reported as a cancel. */
    restarting: v.optional(v.boolean()),
    /** The owning module's onComplete (function handle), called after ours with its context. */
    onCompleteHandle: v.optional(v.string()),
    onCompleteContext: v.optional(v.any()),
    /** Set once the component's step journal has been deleted (retention). */
    cleanedUp: v.optional(v.boolean()),
  })
    .index("by_workflowId", ["workflowId"])
    .index("by_status_stageStartedAt", ["status", "stageStartedAt"])
    .index("by_status_startedAt", ["status", "startedAt"])
    .index("by_cleanedUp_finishedAt", ["cleanedUp", "finishedAt"])
    .index("by_org_startedAt", ["orgId", "startedAt"])
    .index("by_entity", ["entityTable", "entityId"]),

  /**
   * Completion counter for one fan-out (M02.3). A workflow step enqueues N jobs into a pool and
   * then waits; each job's onComplete decrements `pending`, and the last one wakes the workflow
   * with the event `eventName`.
   */
  fanOuts: defineTable({
    /** `<workflowId>/<name>`: makes the enqueue idempotent if the step runs again. */
    key: v.string(),
    workflowId: v.string(),
    name: v.string(),
    eventName: v.string(),
    pool: v.string(),
    orgId: v.optional(v.id("organizations")),
    total: v.number(),
    pending: v.number(),
    succeeded: v.number(),
    failed: v.number(),
    canceled: v.number(),
    /** First few failure messages (bounded; CONVENTIONS §4). */
    errors: v.array(v.object({ workId: v.string(), error: v.string() })),
    /** If set, the run's progress moves from `progressFrom` to `progressTo` as jobs finish. */
    progressFrom: v.optional(v.number()),
    progressTo: v.optional(v.number()),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_key", ["key"])
    .index("by_workflowId", ["workflowId"]),

  /** Concurrency probe for the demo workflow (ops/demo.ts): how many jobs ran at once. */
  demoProbes: defineTable({
    runKey: v.string(),
    active: v.number(),
    maxActive: v.number(),
    /** Job runs finished (≥ jobs if the platform ran a job twice). */
    done: v.number(),
    /** The verify step fails this many more times (to exercise restart). */
    failVerifyRemaining: v.number(),
  }).index("by_runKey", ["runKey"]),
};
