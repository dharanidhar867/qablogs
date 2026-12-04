import { WorkflowManager } from "@convex-dev/workflow";
import { components } from "./_generated/api";

/**
 * M02.2 workflow manager. Every module defines its workflows with this instance
 * (`workflow.define({...}).handler(...)` in `<module>/workflow.ts`) and starts them with
 * `startWorkflow` from ops/runs.ts, never with `workflow.start` directly, so the run is
 * registered for progress, the admin console and the stuck sweeper.
 *
 * Registered workflows (owner → where the id is stored):
 *   siteIngestion (M04) crawlRuns.workflowId · documentIngestion (M05) sources.workflowId
 *   brainBuild (M06) sites.brainWorkflowId · searchIntelligence (M07) seoRuns.workflowId
 *   topicPlanning (M08) planningRuns.workflowId · postProduction (M09–M13) posts.workflowId
 *   publish (M15) publications.workflowId · refreshPost (M17) posts.workflowId
 *   demoFanOut (M02) ops demo, no owning row
 *
 * Rules (M02 spec): steps call internal functions only and are idempotent; fan-out goes through
 * a workpool with `fanOut` + `awaitFanOut` (ops/fanout.ts), never hundreds of steps; progress via
 * `reportProgress`. Step actions retry with the policy below: wrap them with `retryable(...)`
 * from pools.ts so only retryable errors are retried.
 *
 * Changing a workflow's steps breaks in-flight runs (determinism check), so add steps at the end
 * or ship a new workflow name.
 */
export const workflow = new WorkflowManager(components.workflow, {
  workpoolOptions: {
    /** Steps (not workflows) running at once across all workflows. Fan-out work uses the pools. */
    maxParallelism: 10,
    retryActionsByDefault: true,
    defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 2_000, base: 2 },
  },
});
