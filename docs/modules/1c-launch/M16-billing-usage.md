# M16: Billing & Usage

**Purpose:** subscriptions and payments (Razorpay for India, Stripe for international), post quotas, per-org AI/vendor budgets, usage counters and the per-post cost and profit view.

**Depends on:** M00. **Used by:** M01 (budget checks), M08 (quota), M02 (pause on lapse), admin dashboards.

**Architecture ref:** [architecture.md §19.5, §21](../../architecture/architecture.md)

---

## Tables

```ts
plans: defineTable({
  key: v.string(),                             // starter | growth | premium
  postsPerMonth: v.number(), pageBudget: v.number(), aiBudgetUsd: v.number(),
  tiersAllowed: v.array(v.string()), features: v.array(v.string()),
  prices: v.array(v.object({ provider: v.string(), currency: v.string(), amount: v.number(), providerPriceId: v.string() })),
}).index("by_key", ["key"]),

subscriptions: defineTable({
  orgId: v.id("organizations"),
  provider: v.union(v.literal("razorpay"), v.literal("stripe"), v.literal("manual")),
  plan: v.string(), postQuota: v.number(),
  status: v.union(v.literal("trialing"), v.literal("active"), v.literal("past_due"), v.literal("cancelled")),
  currentPeriodStart: v.number(), currentPeriodEnd: v.number(),
  providerCustomerId: v.string(), providerSubscriptionId: v.string(),
}).index("by_org", ["orgId"]).index("by_provider_sub", ["provider", "providerSubscriptionId"]),

usageCounters: defineTable({
  orgId: v.id("organizations"), month: v.string(),          // "2026-12"
  postsScheduled: v.number(), postsPublished: v.number(),
  aiCostUsd: v.number(), vendorCostUsd: v.number(),         // DataForSEO, Firecrawl, images, plagiarism
  crawlPages: v.number(), serpCalls: v.number(),
}).index("by_org_month", ["orgId", "month"]),

billingEvents: defineTable({                                 // webhook idempotency
  provider: v.string(), eventId: v.string(), type: v.string(), processedAt: v.number(),
}).index("by_event", ["provider", "eventId"]),

addOns: defineTable({
  orgId: v.id("organizations"), kind: v.string(), quantity: v.number(), month: v.string(),
}).index("by_org_month", ["orgId", "month"]),
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `billing.public.checkout` | orgAction | create a Razorpay subscription / Stripe Checkout session for a plan → return URL |
| `billing.public.portal` | orgAction | Stripe customer portal link / Razorpay manage link |
| `http /webhooks/stripe`, `/webhooks/razorpay` | httpAction | verify signature → dedupe via `billingEvents` → upsert `subscriptions` → update `organizations.billingStatus` + quota |
| `billing.usage.record` | internalMutation | increment counters (called by M01 cost logging and vendor clients) |
| `billing.budget.check` | internalQuery | `aiCostUsd + vendorCostUsd < budget` (plan budget + add-ons); soft alert at 80% (notify), hard stop at 100% for non-critical tasks |
| `billing.quota.check` | internalQuery | posts scheduled in month < quota (+ add-ons) |
| `billing.lapse.handle` | internalMutation | `past_due` > grace days → sites `paused`, slot jobs cancelled; reactivation reschedules |
| `billing.public.usage` | orgQuery | usage this month for the portal |
| `billing.admin.unitEconomics` | staffQuery | per post: revenue share (price / quota) − (ai + vendor cost) − editor time (from admin time tracking) → profit by tier/site/month |

**Critical vs non-critical when the budget is reached:**

- **Continue:** production of already-scheduled posts, publishing.
- **Pause:** refresh actions, reports, re-planning beyond the next 2 weeks, brain refresh.

## Env vars

`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`

## Acceptance criteria

- [ ] Duplicate webhook deliveries change nothing (event dedupe).
- [ ] Cancelling a subscription pauses sites after the grace period and cancels future publish jobs.
- [ ] A site over its AI budget still publishes scheduled posts, but skips refresh work.
- [ ] Unit-economics view matches `aiRuns` totals for a sample month.

## Task checklist

- [ ] **M16.1** Tables + plan seeds
- [ ] **M16.2** Stripe checkout + webhook
- [ ] **M16.3** Razorpay subscription + webhook
- [ ] **M16.4** Usage counters wired into M01 and vendor clients
- [ ] **M16.5** Budget + quota checks: replace the stubs used by M01.6 and M08.3
- [ ] **M16.6** Lapse handling + reactivation
- [ ] **M16.7** Portal billing/usage page + admin unit economics
