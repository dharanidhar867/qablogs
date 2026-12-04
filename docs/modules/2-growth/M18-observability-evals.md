# M18: Observability & Evals

**Purpose:** know when something is broken, slow, expensive or getting worse. Covers error tracking, structured logs, ops dashboards and alerts, and the prompt/model **eval suite** that gates changes to prompts and model routes.

**Depends on:** M00, M01 (`aiRuns`), M13 (`qcReports`), M02. **Used by:** everyone (operations).

**Architecture ref:** [architecture.md §19.6–19.7](../../architecture/architecture.md)

---

## Observability

| Concern | Tool | Implementation |
| --- | --- | --- |
| Exceptions | Sentry | Next.js SDK in the app; Convex exception reporting integration in the dashboard (prod + preview deployments) |
| Logs | Convex log streams → Axiom (or Datadog) | `log(ctx, level, msg, { orgId, siteId, postId, workflowId, step })`, a structured JSON helper in `convex/lib/log.ts` |
| AI traces | `aiRuns` (M01) | queried directly for dashboards; Langfuse optional later |
| Product metrics | Convex queries | admin dashboards (below) |

### Tables

```ts
alerts: defineTable({
  kind: v.string(), severity: v.union(v.literal("info"), v.literal("warn"), v.literal("critical")),
  orgId: v.optional(v.id("organizations")), entity: v.optional(v.string()), entityId: v.optional(v.string()),
  message: v.string(), dedupeKey: v.string(), status: v.union(v.literal("open"), v.literal("acked"), v.literal("resolved")),
  firstAt: v.number(), lastAt: v.number(), count: v.number(),
}).index("by_status", ["status"]).index("by_dedupe", ["dedupeKey"]),

dailyStats: defineTable({                    // rolled up nightly for fast dashboards
  date: v.string(), metric: v.string(), dims: v.any(), value: v.number(),
}).index("by_metric_date", ["metric", "date"]),
```

### Alerts (`ops.alerts.raise(kind, severity, …)` → admin + Slack/email webhook)

| Alert | Condition |
| --- | --- |
| stuck_workflow | stage unchanged > 2× expected (M02 sweeper) |
| publish_failed | any publication final failure |
| vendor_error_rate | > 10% errors for a provider over 15 min |
| cache_hit_drop | a task's cache-read ratio drops to ~0 over 1 h |
| cost_spike | org daily AI cost > 3× its 14-day average |
| qc_pass_drop | 7-day first-pass rate drops > 15 points |
| slot_at_risk | post not in `client_review` by T−4 days |
| integration_error | integration status → `error` |

### Admin dashboards

- **Pipeline:** posts by status, due this week, at risk
- **Quality:** QC first-pass rate, revisions per post, client change-request rate, editor time (by tier, site, prompt version)
- **Cost:** cost per post by tier, AI spend by task and model, cache-hit rate by task, vendor spend
- **Reliability:** workflow failures, vendor error rates, publish success rate
- **Outcomes:** d28/d90 post performance by tier and content type

## Evals (`/evals`)

```
/evals
  datasets/
    profile_synthesis/*.json     # anonymised site summaries + facts → expected key fields
    topic_plan/*.json            # inputs → rubric
    brief/*.json
    draft/*.json                 # topic + brief + evidence → rubric
    claim_verify/*.json          # claim + evidence → gold label
    editorial_judge/*.json       # post → human scores (judge calibration)
  graders/                       # deterministic checks + LLM rubric graders
  run.ts                         # runs a task@version × route over a dataset, writes results/
  compare.ts                     # baseline vs candidate: quality, cost, latency
```

- **Datasets:** start with ~30 items per task from real (anonymised) sites; grow from production cases where editors corrected the output.
- **Graders:**
  - deterministic (schema valid, keyword placement, marker validity, length)
  - gold labels (claim verification accuracy)
  - LLM rubric judge (a different model than the one under test, with fixed rubric prompts)
  - a human-calibration set to check judge agreement
- **CI gate:** a PR that changes `convex/ai/prompts/**` or `modelRoutes` seeds runs `evals compare` for the affected task. It fails if quality drops beyond tolerance, or if cost rises without a quality gain.
- **Planned experiments** (from architecture §8.2):
  1. Standard draft: Sonnet 5.5 `high` vs Opus 5.5 `low`/`medium`.
  2. Brief: Haiku 5.5 vs Sonnet 5.5.
  3. Image generator choice.
- **Online:** each prompt version's production metrics (QC first-pass, client changes, d28 performance) are compared in the quality dashboard. Roll back via `modelRoutes` or prompt version pin.

## Acceptance criteria

- [ ] Every Convex error in prod appears in Sentry with org/post context.
- [ ] Each alert type can be triggered in a test and shows in the admin alerts list once (deduped).
- [ ] `evals run draft@v3` produces a report with quality score, cost/item and latency.
- [ ] A CI job blocks a prompt change that lowers the claim-verification accuracy by > 3 points.

## Task checklist

- [ ] **M18.1** Sentry (web + Convex), log helper, Axiom log stream
- [ ] **M18.2** alerts table + raise/ack/resolve + Slack webhook
- [ ] **M18.3** Nightly `dailyStats` roll-up
- [ ] **M18.4** Admin dashboards (pipeline, quality, cost, reliability, outcomes)
- [ ] **M18.5** Eval runner + graders + first datasets (claim_verify, draft, brief)
- [ ] **M18.6** CI eval gate
- [ ] **M18.7** Run the planned model/route experiments and record decisions in `docs/decisions/`
