# Blog Automation Platform: Docs

**Start here:** [GETTING-STARTED.md](GETTING-STARTED.md), then work through [BUILD-PLAN.md](BUILD-PLAN.md) top to bottom.

```
docs/
  README.md                 this page
  GETTING-STARTED.md        reading order, accounts, env vars, day-one setup, working rules
  BUILD-PLAN.md             every task in build order, grouped into milestones with "done when" checks
  business/
    business-model.md       the product, customers, pricing structure, roadmap
  architecture/
    architecture.md         full technical architecture (flow, design decisions, models, data, security)
    conventions.md          rules every module follows
    state-machines.md       status lifecycles
  modules/                  one spec per module, numbered in build order
    1a-foundation/          M00–M06
    1b-content-engine/      M07–M13
    1c-launch/              M14–M16
    2-growth/               M17–M18
```

Stack: **Next.js 16** (App Router) at the repo root, **Convex** backend in `convex/`, shared zod types in `shared/`.

---

## Modules (numbered in build order)

| Phase | ID | Module | Convex folder | What it delivers |
| --- | --- | --- | --- | --- |
| **1a Foundation** | M00 | [Foundation](modules/1a-foundation/M00-foundation.md) | `convex/lib` | auth, orgs, tenant-safe functions, encryption, safe fetch, settings, audit |
| | M01 | [AI Gateway](modules/1a-foundation/M01-ai-gateway.md) | `convex/ai` | every LLM call: routing, prompts, structured output, caching, batching, cost |
| | M02 | [Orchestration](modules/1a-foundation/M02-orchestration.md) | `convex/workflows.ts`, `pools.ts`, `crons.ts` | durable workflows, concurrency pools, rate limits, crons |
| | M03 | [Onboarding & Integrations](modules/1a-foundation/M03-onboarding-integrations.md) | `convex/sites`, `convex/integrations` | sites, cadence, brand kit, competitors, Google + CMS connections |
| | M04 | [Website Ingestion](modules/1a-foundation/M04-website-ingestion.md) | `convex/ingestion/web` | sitemap discovery, tiered fetching, clean Markdown sources |
| | M05 | [Document Ingestion](modules/1a-foundation/M05-document-ingestion.md) | `convex/ingestion/docs` | PDF/DOCX/PPTX/sheets → Markdown sources |
| | M06 | [Business Brain & KB](modules/1a-foundation/M06-business-brain.md) | `convex/brain` | profile, facts, embeddings, hybrid retrieval, content inventory |
| **1b Content engine** | M07 | [Search Intelligence](modules/1b-content-engine/M07-search-intelligence.md) | `convex/seo` | keyword research, clustering, opportunity scores, GSC signals |
| | M08 | [Topic Planning & Calendar](modules/1b-content-engine/M08-topic-planning.md) | `convex/planning` | rolling topic backlog, calendar slots, scheduled jobs |
| | M09 | [Content Brief](modules/1b-content-engine/M09-content-brief.md) | `convex/production/brief` | SERP + competitor analysis, outline, evidence pack |
| | M10 | [Drafting](modules/1b-content-engine/M10-drafting.md) | `convex/production/draft` | posts, versions, grounded drafts, revisions, production workflow |
| | M11 | [Optimisation](modules/1b-content-engine/M11-optimisation.md) | `convex/production/optimise` | links, meta, FAQ, JSON-LD, rendering |
| | M12 | [Images](modules/1b-content-engine/M12-images.md) | `convex/production/images` | hero + inline images, QC, alt text, variants |
| | M13 | [Quality Gate](modules/1b-content-engine/M13-quality-gate.md) | `convex/production/qc` | checks, claim verification, verdict, revise loop |
| **1c Launch** | M14 | [Review & Approval](modules/1c-launch/M14-review-approval.md) | `convex/review` | client preview, comments, approvals, policies, emails |
| | M15 | [Publishing](modules/1c-launch/M15-publishing.md) | `convex/publishing` | WordPress + manual delivery (more later), verify, index |
| | M16 | [Billing & Usage](modules/1c-launch/M16-billing-usage.md) | `convex/billing` | subscriptions, quotas, budgets, unit economics |
| **2 Growth** | M17 | [Performance & Refresh](modules/2-growth/M17-performance-refresh.md) | `convex/analytics` | post metrics, refresh actions, monthly reports |
| | M18 | [Observability & Evals](modules/2-growth/M18-observability-evals.md) | `convex/ops`, `/evals` | alerts, dashboards, eval suite (Sentry + logs are set up in 1a) |

## How the flow maps to modules

```mermaid
flowchart TD
    M03[M03 Onboarding] --> M04[M04 Website ingestion] & M05[M05 Document ingestion]
    M04 & M05 --> M06[M06 Business Brain]
    M06 -- profile confirmed --> M07[M07 Search Intelligence]
    M03 -- GSC connected --> M07
    M07 --> M08[M08 Topics & Calendar]
    M08 -- slot T-7 --> M09[M09 Brief] --> M10[M10 Draft] --> M11[M11 Optimise]
    M11 --> M12[M12 Images] & M13[M13 Quality Gate]
    M12 --> M13
    M13 -- revise --> M10
    M13 -- pass --> M14[M14 Review]
    M14 -- changes --> M10
    M14 -- approved --> M15[M15 Publish] --> M17[M17 Performance]
    M17 -- refresh cards --> M08
    M17 -- weekly diff --> M04
```

M00 Foundation, M01 AI Gateway, M02 Orchestration, M16 Billing and M18 Observability are shared by all of these.
