# M08: Topic Planning & Editorial Calendar

**Purpose:** keep a rolling backlog of approved, scheduled topic cards for each site (cadence × planning horizon), each carrying all the context the writer needs. It also schedules the production and publish jobs for each slot.

**Depends on:** M03 (cadence, approval policy), M06 (profile, inventory), M07 (clusters, signals), M01, M02, M16 (quota). **Used by:** M09 (topic card), M14 (topic approvals), M17 (refresh cards in).

**Architecture ref:** [architecture.md §7](../../architecture/architecture.md)

---

## Tables

```ts
planningRuns: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  reason: v.union(v.literal("initial"), v.literal("backlog_low"), v.literal("monthly_replan"), v.literal("manual")),
  requested: v.number(), produced: v.number(), rejectedByGuards: v.number(),
  status: v.string(), workflowId: v.optional(v.string()), at: v.number(),
}).index("by_site_at", ["siteId", "at"]),

topics: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  clusterId: v.optional(v.id("clusters")), planningRunId: v.optional(v.id("planningRuns")),
  kind: v.union(v.literal("new"), v.literal("refresh")), refreshTargetUrl: v.optional(v.string()),
  titleOptions: v.array(v.string()), chosenTitle: v.string(),
  primaryKeyword: v.string(), secondaryKeywords: v.array(v.string()), questionsToAnswer: v.array(v.string()),
  searchIntent: v.string(), funnelStage: v.string(), contentType: v.string(),
  targetPersona: v.string(), angle: v.string(), positioningNote: v.string(),
  pillar: v.optional(v.string()), offeringsToFeature: v.array(v.string()),
  cta: v.object({ text: v.string(), url: v.string() }),
  internalLinkTargets: v.array(v.string()),
  targetWordCount: v.optional(v.number()),
  tier: v.union(v.literal("standard"), v.literal("advanced")), tierReasons: v.array(v.string()),
  tierOverriddenBy: v.optional(v.id("users")),
  evidenceHints: v.array(v.string()),
  scores: v.object({ opportunity: v.number(), relevance: v.number(), kd: v.number(), volume: v.number() }),
  source: v.union(v.literal("gsc_striking"), v.literal("gsc_unserved"), v.literal("keyword_research"),
                  v.literal("competitor_gap"), v.literal("owner_request"), v.literal("refresh_signal")),
  dedupeEmbedding: v.array(v.float64()),
  status: v.union(v.literal("proposed"), v.literal("approved"), v.literal("rejected"), v.literal("scheduled"),
                  v.literal("in_production"), v.literal("done")),
  scheduledFor: v.optional(v.number()), rejectReason: v.optional(v.string()),
}).index("by_site_status", ["siteId", "status"])
  .index("by_site_scheduled", ["siteId", "scheduledFor"])
  .vectorIndex("by_dedupe", { vectorField: "dedupeEmbedding", dimensions: 1024, filterFields: ["siteId"] }),

calendarSlots: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  publishAt: v.number(),                         // UTC ms computed from site timezone
  topicId: v.optional(v.id("topics")), postId: v.optional(v.id("posts")),
  productionJobId: v.optional(v.id("_scheduled_functions")),
  publishJobId: v.optional(v.id("_scheduled_functions")),
  status: v.union(v.literal("open"), v.literal("filled"), v.literal("producing"), v.literal("published"), v.literal("skipped")),
}).index("by_site_publishAt", ["siteId", "publishAt"]),
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `planning.slots.ensure` | internalMutation | create `open` slots for the next `horizon + 1` weeks from cadence (weekday + local hour → UTC) |
| `planning.backlog.checkAll` | cron fan-out | per active site: count approved/scheduled unstarted topics; if `< postsPerWeek × 2` → `topicPlanning` (reason `backlog_low`) |
| `planning.workflow.topicPlanning` | workflow | gather inputs → M01 `topic_plan` (Opus) → guards → tiering → save `proposed` → apply approval policy → fill slots |
| `planning.inputs.gather` | internalAction | top 40 `active` clusters, inventory titles + summaries, open GSC signals, last 90 days of topics, seasonality (month + locale), refresh cards from M17, needed count |
| `planning.guards.dedupe` | internalAction | embed `title + primaryKeyword + angle` → search `topics.by_dedupe` + `contentInventory`; ≥ 0.90 reject; 0.80–0.90 → M01 `duplicate_intent`; GSC page holding > 30% of keyword impressions → convert to `refresh` card |
| `planning.guards.tier` | pure fn | advanced if: plan premium · topic touches `profile.rules.ymylCategories` · kd > 50 · traffic potential in site's top 10% · pillar/guide or targetWordCount > 2500 |
| `planning.guards.quota` | internalQuery | topics per month ≤ subscription quota (M16) |
| `planning.slots.fill` | internalMutation | approved topics → earliest open slots, best score first, balancing pillar (≤ 2 consecutive) and funnel mix; schedules jobs (below) |
| `planning.slots.scheduleJobs` | internalMutation | `productionJobId = runAt(publishAt − leadDays, internal.production.workflow.start, { topicId, slotId })`, `publishJobId = runAt(publishAt, internal.publishing.workflow.start, { slotId })` |
| `planning.public.calendar` | orgQuery | slots + topics for N weeks |
| `planning.public.approveTopics` / `rejectTopic` / `reorder` / `requestTopic` | orgMutation | owner actions; reorder reschedules jobs; `requestTopic` creates `owner_request` card (still runs guards + tiering) |
| `planning.public.overrideTier` | staffMutation | audited |
| `planning.public.replan` | staffMutation | manual planning run |

### Topic planning prompt (M01 `topic_plan`, structured output `TopicCard[]`)

**Inputs:** the profile (cached), clusters with metrics, inventory, signals, recent topics and the count needed. The prompt tells the model to:

- pick clusters, balancing funnel stages (default mix 50/30/20, setting per business type) and pillars
- prefer a `refresh` over a new post when the inventory already covers the cluster
- write 3 title options (keyword-led, benefit-led, question-led), ≤ 60 characters, keyword near the start
- give an angle that differs from the current top results, plus the persona, content type, offerings to feature, CTA and link targets

## Approval policy

| Policy | Topic approvals |
| --- | --- |
| `every_post` | `proposed` until the owner approves in the calendar; reminder at slot T−9 days |
| `auto_after_days` | auto-approve after N days without action |
| `auto_standard_only` | standard tier auto-approved; advanced waits |
| `auto_all` | auto-approved |

If a slot reaches T−7 with no approved topic: take the best approved backlog topic. If there is none, mark the slot `skipped` and notify.

## Settings

`planning.horizonWeeks` (3), `planning.leadDays` (7; +3 advanced), `planning.funnelMix`, `planning.maxConsecutivePillar` (2), `planning.dedupeReject` (0.90), `planning.dedupeJudge` (0.80)

## Acceptance criteria

- [ ] Site at 2 posts/week always has ≥ 4 approved/scheduled topics ahead (daily check).
- [ ] A topic duplicating an existing post is rejected or turned into a refresh card.
- [ ] A YMYL topic is always `advanced`.
- [ ] Rescheduling a slot cancels old scheduled functions and creates new ones (no double production).
- [ ] Quota of 8 posts/month → never more than 8 topics scheduled in that month.

## Task checklist

- [ ] **M08.1** Tables + slot generation from cadence/timezone
- [ ] **M08.2** Inputs gathering + topic_plan prompt + schema
- [ ] **M08.3** Guards: dedupe, tier, quota (quota calls a stub `billing.quota.check` using the plan default until M16.5)
- [ ] **M08.4** Slot filling with balance rules + job scheduling/cancelling
- [ ] **M08.5** Backlog cron
- [ ] **M08.6** Portal calendar (approve, reject, reorder, request topic)
- [ ] **M08.7** Admin tier override + manual replan
