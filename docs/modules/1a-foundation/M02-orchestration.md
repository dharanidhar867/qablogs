# M02: Orchestration

**Status: built.** M02.5 (slot scheduling) was built with Topic Planning (see BUILD-PLAN). This spec describes the code as implemented.

**Purpose:** run multi-step pipelines durably, cap concurrency per external provider, rate-limit politely, and schedule everything (crons + exact-time jobs).

**Depends on:** M00. **Used by:** every pipeline module.

**Architecture ref:** [architecture.md §17](../../architecture/architecture.md)

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/convex.config.ts` | `workflow`, eight workpools (`crawlPool` … `publishPool`), `rateLimiter` |
| `convex/pools.ts` | `pools` (one `Workpool` per provider), `POOL_CONFIG`, `vPoolName`, **`retryable(handler)`** |
| `convex/limits.ts` | `rateLimiter`, `crawlLimitConfig(rps, crawlDelaySec?)`, **`takeToken(ctx, name, opts)`** |
| `convex/workflows.ts` | `workflow` (the `WorkflowManager` every module defines its workflows with) |
| `convex/ops/slotJobs.ts` | **`scheduleSlotJobs`**, **`cancelSlotJobs`**, `slotJob`, `jobState`, `placeholderSlotJob` (M02.5) |
| `convex/ops/schema.ts` | `workflowRuns` (run registry), `fanOuts` (completion counters), `demoProbes` |
| `convex/ops/runs.ts` | **`startWorkflow`**, **`reportProgress`**, `runForEntity`, `restartRun`, `cancelRun`, `onWorkflowComplete`; CLI `restart` / `cancel` |
| `convex/ops/fanout.ts` | **`fanOut(ctx, …)`**, **`awaitFanOut(step, name)`**, `onItemComplete` |
| `convex/ops/spread.ts` | `spreadOverWindow(ctx, fn, argsList, windowMs)` for `*All` crons |
| `convex/ops/stuck.ts` | `sweep` (stuck sweeper), `cleanupFinished` (journal retention) |
| `convex/crons.ts` | stuck sweeper (hourly :30), workflow cleanup (daily 07:15 UTC); planned module crons listed in comments |
| `convex/ops/admin.ts` | `listRuns`, `runSteps`, `poolConfig`, `cancel`, `restart`, `startDemo`, `demoProbe` |
| `convex/ops/demo.ts` | `demoFanOut` workflow (milestone 2 check); CLI `start` |
| `app/(admin)/admin/workflows/page.tsx` | admin screen: runs by status, steps, cancel/restart, demo, pool table |

## Using it from a module

```ts
// <module>/workflow.ts
import { workflow } from "../workflows";
import { awaitFanOut } from "../ops/fanout";
import { reportProgress } from "../ops/runs";

export const siteIngestion = workflow
  .define({ args: { crawlRunId: v.id("crawlRuns") } })
  .handler(async (step, { crawlRunId }): Promise<void> => {
    await reportProgress(step, "discovery", 5);
    await step.runAction(internal.ingestion.web.actions.discover, { crawlRunId });
    await reportProgress(step, "fetch", 20);
    // One step enqueues every page; the workflow then sleeps until the last job finishes.
    await step.runMutation(internal.ingestion.internal.enqueuePages, { workflowId: step.workflowId, crawlRunId });
    const fetched = await awaitFanOut(step, "fetch");   // { total, succeeded, failed, canceled, errors }
    ...
  });

// <module>/internal.ts: the enqueue step
await fanOut(ctx, {
  workflowId, name: "fetch", pool: "crawlPool",
  fn: internal.ingestion.web.actions.fetchPage,
  items: pages.map((p) => ({ sourceId: p._id })),
  orgId, progress: [20, 80],                   // run progress moves 20 → 80 as jobs finish
});

// Starting it (from a mutation): registers the run, starts asynchronously
const { workflowId } = await startWorkflow(ctx, internal.ingestion.workflow.siteIngestion, { crawlRunId }, {
  name: "siteIngestion", orgId, siteId, entity: { table: "crawlRuns", id: crawlRunId },
  onComplete: internal.ingestion.internal.onIngestionComplete,   // sets crawlRuns.status
});

// Pool / step actions: only retryable errors are retried
export const fetchPage = internalAction({ args, handler: retryable(async (ctx, args) => {
  await takeToken(ctx, "crawlPerDomain", { key: domain, config: crawlLimitConfig(rps, crawlDelay), maxWaitMs: 5_000 });
  ...
}) });
```

## Pools (`convex/pools.ts`)

| Pool | maxParallelism | Retry (attempts incl. first, initial backoff × base) |
| --- | --- | --- |
| crawlPool | 20 | 3, 2 s ×4 |
| firecrawlPool | 2 (= Firecrawl Free plan concurrency; Hobby 5, Standard 25) | 3, 2 s ×2 |
| llmFastPool | 30 | 4, 5 s ×3 |
| llmWritePool | 10 | 3, 15 s ×3 |
| embedPool | 10 | 4, 2 s ×2 |
| seoPool | 10 | 3, 2 s ×2 |
| imagePool | 5 | 2, 5 s ×2 |
| publishPool | 5 | 3, 60 s ×4 |
| *workflow steps* (`workflows.ts`) | 10 | 3, 2 s ×2 |

The total is 105. Convex advises keeping all pools near 100 on Pro, so lower one if the deployment shows backlog.

**Retries:** workpools retry any thrown error, so pool and step actions wrap their handler in `retryable(...)`. A non-retryable app error becomes a `NonRetryableError` whose message keeps the code (`"FETCH_BLOCKED: …"`). Failures show in `fanOuts.errors` and `workflowRuns.lastError` as `CODE: message`.

## Rate limiters (`convex/limits.ts`)

| Name | Kind | Limit | Key |
| --- | --- | --- | --- |
| `crawlPerDomain` | token bucket | 1/s, **capacity 1** (no burst), or one per robots `Crawl-delay`, via `crawlLimitConfig` | domain |
| `firecrawlGlobal` | token bucket | 10/min, burst 2 (Free plan; Hobby 100/min, Standard 500/min) | global |
| `dataforseoGlobal` | token bucket | 2,000/min, burst 100 | global |
| `gscPerProperty` | fixed window | 1,200/min | GSC property |
| `urlInspectionPerProperty` | fixed window | 2,000/day | GSC property |
| `aiSpendPerOrg` | not a limiter: USD budget checked by M16 (`billing/budget.ts`) | | orgId |

`takeToken` takes a token or throws a retryable `VENDOR_RATE_LIMIT` with `retryAfterMs`. From an action it first sleeps if the next token is due within `maxWaitMs`, because a short wait is cheaper than a re-queue. The workpool's own backoff doesn't read `retryAfterMs`.

## Workflows

`startWorkflow` inserts a `workflowRuns` row and starts the workflow asynchronously, with ops' `onWorkflowComplete` as its completion handler. That handler updates the row and then schedules the module's own `onComplete`, if one was given.

| Workflow | Owner | Started by | Owning row |
| --- | --- | --- | --- |
| `siteIngestion` | M04 | M03 `startIngestion`, weekly cron | `crawlRuns.workflowId` |
| `documentIngestion` | M05 | upload mutation | `sources.workflowId` |
| `brainBuild` | M06 | siteIngestion completion handler (initial crawl) | run registry, entity `sites/<id>` |
| `searchIntelligence` | M07 | profile confirmed, monthly cron | `seoRuns.workflowId` |
| `topicPlanning` | M08 | daily backlog check, monthly re-plan | `planningRuns.workflowId` |
| `postProduction` | M09–M13 | scheduled at T−7 | `posts.workflowId` |
| `publish` | M15 | `runAt(T)` | `publications.workflowId` |
| `refreshPost` | M17 | refresh card scheduled | `posts.workflowId` |
| `demoFanOut` | M02 | admin console / CLI | none |

### Workflow rules

- Steps call `step.runAction` / `step.runMutation` on internal functions only, and every step is idempotent.
- **Fan-out:** one step's mutation calls `fanOut`, which enqueues up to 1,000 jobs as a batch. The workflow then calls `awaitFanOut`. Each job's `onComplete` decrements `fanOuts.pending`, and the last one sends the event that wakes the workflow. `fanOut` is idempotent per (workflow, name), and `awaitFanOut` checks the counter before waiting. A replayed or restarted step therefore neither enqueues twice nor waits forever.
- **Progress:** `reportProgress(step, stage, progress)` writes to `workflowRuns` inline (no extra function call), and `fanOut(..., progress: [from, to])` moves progress as jobs finish. Module screens read it through `runForEntity(ctx, table, id)`. *Changed from the original spec*, which had each workflow write `stage`/`progress` to its owning row: one registry lets the admin console and the stuck sweeper work without knowing every module's table.
- **Cancel:** admin `cancel` → `workflow.cancel`. The run becomes `cancelled`, and the module's `onComplete` receives `result.kind === "canceled"` so it can set its entity to `cancelled`.
- **Restart:** admin `restart` (failed, cancelled or stuck runs) cancels the workflow first if it's still running. It then restarts from the **first step that didn't succeed**: completed steps replay from the journal, and the unfinished step and everything after it run again. That cancel isn't reported to the module. `restarts` counts how often a run was restarted.
- Changing a workflow's step sequence breaks in-flight runs (determinism check). Add steps at the end, or ship a new workflow name.

## Crons (`convex/crons.ts`)

Live now:

```ts
crons.hourly("stuck sweeper", { minuteUTC: 30 }, internal.ops.stuck.sweep, {});
crons.daily("workflow cleanup", { hourUTC: 7, minuteUTC: 15 }, internal.ops.stuck.cleanupFinished, {});
```

Each module adds its own cron when it lands. All the planned ones are listed in the file header: gsc sync, backlog check, sitemap refresh, gsc opportunities, search intelligence, reports and integration health. The spec's "batch poller" is dropped with M01.7. Each `*All` function fans out with `spreadOverWindow`, which schedules one job per site at a random time in the next hour.

**Workflow cleanup:** the component keeps step journals forever. `cleanupFinished` deletes the journals and fan-out counters of runs that finished more than `ops.workflowRetentionDays` ago. The `workflowRuns` row stays, marked `cleanedUp`.

## Exact-time scheduling (M02.5)

[ops/slotJobs.ts](../../../convex/ops/slotJobs.ts). Each calendar slot (M08) has two scheduled functions, stored on the slot as `productionJobId` and `publishJobId`. Slot times are computed in the site's timezone and stored as UTC ms (M08.1).

- `scheduleSlotJobs(ctx, slotId, { production, publish, leadDays })`: production at `publishAt − leadDays` (straight away if that has passed), publishing at `publishAt`, with `ctx.scheduler.runAt`. The functions come in as `slotJob(fn, args)`, so M02 doesn't depend on M10/M15. Call it after placing a topic on a slot or moving the slot.
- **Exactly once:** each job's state is read from `_scheduled_functions`. A pending job is cancelled and scheduled again at the new time; a job that started or finished is kept and never scheduled again (moving a slot whose post is already in production only moves publishing); a failed or cancelled one is scheduled again.
- `cancelSlotJobs(ctx, slotId)`: cancels the jobs that haven't started and clears their ids; reports a started one (`"started"`) so the caller can decide.
- `placeholderSlotJob` (internalMutation, logs only) is the job target until `postProduction` (M10.2) and `publish` (M15.5) exist, so M08.4 can schedule real jobs now.
- Tests (`ops/slotJobs.test.ts`): times, lead time already passed, moving a slot three times leaves one job of each kind (each runs once), a production job that already ran is kept, cancel, bad lead time.

## Stuck sweeper

Every hour, `sweep` reads up to 500 running runs, oldest stage first. A run is stuck when its stage has lasted longer than `ops.stuckMultiplier` × the expected duration. The expected duration comes from `ops.stageMinutes`, looked up as `"<workflow>.<stage>"`, then `"<workflow>"`, then `"default"`.

For a stuck run, the sweeper sets `stuckAt` and logs a `workflow_stuck` JSON alert with `console.error`, which Sentry and Axiom pick up once M18.1 lands. If `ops.autoRestart` is on, it also restarts the run, at most 3 times per run. Settings resolve per org.

## Tables

- **`workflowRuns`:** name, workflowId, orgId?, siteId?, entityTable/entityId?, status (`running / completed / failed / cancelled`), stage, progress, stageStartedAt, startedAt, updatedAt, finishedAt?, lastError?, stuckAt?, restarts, restarting?, onCompleteHandle/onCompleteContext?, cleanedUp?. Indexes: by_workflowId, by_status_stageStartedAt, by_status_startedAt, by_cleanedUp_finishedAt, by_org_startedAt, by_entity.
- **`fanOuts`:** key (`<workflowId>/<name>`), workflowId, name, eventName, pool, orgId?, total, pending, succeeded, failed, canceled, errors (first 20), progressFrom/To?, createdAt, completedAt?.
- **`demoProbes`:** a concurrency probe for the demo workflow only.

## Settings

`ops.stageMinutes` (`{ default: 60 }`; object of name → minutes) · `ops.stuckMultiplier` (2) · `ops.autoRestart` (false) · `ops.workflowRetentionDays` (30). Existing: `crawl.perDomainRps` (1), used with `crawlLimitConfig`.

## Verified

- **Tests** (`convex/ops/orchestration.test.ts`):
  - 100 jobs through `crawlPool`: all complete, and at most 20 ran at once (measured exactly 20).
  - Non-retryable job errors are not retried and are counted.
  - A failed run restarts from its unfinished step without re-running any job.
  - `fanOut` is idempotent.
  - The sweeper flags a stuck run and auto-restarts it.
  - Cleanup works.
  - Admin access: only admins act; staff see only their assigned orgs.
  - Rate limits behave per domain and honour Crawl-delay.
- **Live on the dev deployment (Dec 2026):**
  - The demo ran 100 jobs through `imagePool`. At most 5 ran at once, which is the pool's limit.
  - The final step failed once by design. `ops/runs:restart` then resumed at that step, and the run completed with 100 job runs, so no job ran twice.

## Acceptance criteria

- [x] A restarted workflow resumes from the last completed step without duplicate work (test + live: completed steps replay; the fan-out doesn't re-enqueue). The workflow component keeps runs durable across deployment restarts. Re-check with real ingestion in M04.9 ("no duplicate pages").
- [ ] 50 sites onboarding at once never exceed any pool's parallelism. The cap is verified per pool (demo: max active = maxParallelism). Run the 50-site load test with mocked vendors once M04.9 exists.
- [x] Per-domain crawl rate never exceeds 1 request/sec, or `Crawl-delay`: capacity-1 token bucket per domain, tested. M04 must call `takeToken` before every fetch.
- [x] A rescheduled slot cancels the old jobs: no double production, no double publish (M02.5, tested; re-check end to end with M08.4).

## Task checklist

- [x] **M02.1** `convex.config.ts` with components; `pools.ts`; `limits.ts`
- [x] **M02.2** Workflow manager setup + helper for progress updates (`workflows.ts`, `ops/runs.ts`)
- [x] **M02.3** Completion-counter fan-out helper (`fanOut` + `awaitFanOut`, `ops/fanout.ts`)
- [x] **M02.4** `crons.ts` with fan-out spreader (`spreadOverWindow`); module crons added by their modules
- [x] **M02.5** Slot scheduling helpers (`scheduleSlotJobs`, `cancelSlotJobs`, `ops/slotJobs.ts`): with Topic Planning
- [x] **M02.6** Stuck sweeper + per-stage duration settings (+ journal cleanup)
- [x] **M02.7** Admin screen: workflows by status, cancel/restart buttons (`/admin/workflows`)
