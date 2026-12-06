# Build plan

Work top to bottom. Each task ID (e.g. **M04.3**) is one pull request and matches the task checklist in that module's spec, which has the details: tables, functions, acceptance criteria. Tick tasks off here.

A milestone is done when its **Done when** checks pass on real data. Don't start the next milestone until then.

**A few tasks are deliberately out of module order** because a later module's piece is needed earlier:
- **M18.1** (error tracking) is first.
- **M10.1–M10.2** (posts table, workflow skeleton) come before the Content Brief.
- **M02.5** (slot scheduling) waits for Topic Planning.
- **M01.7** (Batch API) is dropped: concentrate.ai has no batch API.
- **M03.5–M03.7** (Google, WordPress, health checks) wait until they're used.

---

## Phase 1a: Foundation

Goal: the team can onboard a real client site and get a confirmed business profile.

### Milestone 1: Project skeleton and tenancy

Specs: [M00](modules/1a-foundation/M00-foundation.md), [M18](modules/2-growth/M18-observability-evals.md)

- [x] **M00.1** Init Convex; `convex/schema.ts` composes module schemas
- [x] **M00.2** Convex Auth (email + password) config; Next.js provider, `/auth/*` routes, auth pages, route groups and `proxy.ts`
- [x] **M00.3** Users (auth callbacks), workspaces (create, switch) and memberships
- [x] **M00.4** `functions.ts` wrappers + `tenancy.ts` + cross-tenant test helper
- [x] **M00.5** `errors.ts`, `ids.ts`, `audit.ts`, `storage.ts`
- [ ] **M18.1** Sentry (web + Convex), log helper, Axiom log stream
- [x] **M00.6** `crypto.ts` with key versioning + rotation job
- [x] **M00.7** `safeFetch.ts` with SSRF tests
- [x] **M00.8** `settings.ts` + `SETTINGS_DEFAULTS` + admin settings screen
- [x] **M00.9** `markdown.ts` helpers with sanitiser tests

**Done when:**
- you can sign up, create an org and see the empty portal and admin console
- the cross-tenant test suite passes
- an error thrown in Convex appears in Sentry

### Milestone 2: Platform services (AI Gateway + orchestration)

Specs: [M01](modules/1a-foundation/M01-ai-gateway.md), [M02](modules/1a-foundation/M02-orchestration.md)

- [x] **M02.1** `convex.config.ts` with components; `pools.ts`; `limits.ts`
- [x] **M02.2** Workflow manager setup + helper for progress updates
- [x] **M02.3** Completion-counter fan-out helper
- [x] **M01.1** AI tables + seed routes + seed prices
- [x] **M01.2** `definePrompt` helper + block/untrusted helpers + prompt registry
- [x] **M01.3** `run` (sync + stream + structured output + validation + repair)
- [x] **M01.4** Refusal fallback + stop-reason handling
- [x] **M01.5** Cost calculation + `aiRuns` logging
- [x] **M01.6** Kill switch + budget-check stub
- [x] **M01.9** Lint rule banning direct SDK imports
- [x] **M01.8** Admin routes editor + cost dashboard queries
- [x] **M02.4** `crons.ts` with fan-out spreaders (empty schedule to start; modules add their crons)
- [x] **M02.6** Stuck sweeper + per-stage duration settings
- [x] **M02.7** Admin screen: workflows by status, cancel/restart

**Done when:**
- a test task through `ai.gateway.run` returns validated JSON and logs an `aiRuns` row with cost
- a demo workflow fans out 100 jobs through a pool, respects its parallelism and resumes after a restart

### Milestone 3: Onboarding and ingestion

Specs: [M03](modules/1a-foundation/M03-onboarding-integrations.md), [M04](modules/1a-foundation/M04-website-ingestion.md), [M05](modules/1a-foundation/M05-document-ingestion.md)

- [x] **M03.1** Sites tables + `sites.create` + URL validation action
- [x] **M03.2** Onboarding wizard UI + site settings UI
- [x] **M03.3** Brand kit + media uploads
- [x] **M03.4** Competitors CRUD
- [x] **M04.1** Ingestion tables + run status queries
- [x] **M04.2** Preflight (robots, platform detection, feeds)
- [x] **M04.3** Sitemap discovery + WP/Shopify/RSS shortcuts + Firecrawl map + BFS fallback
- [x] **M04.4** URL rule classifier + LLM classifier for unknowns
- [x] **M04.5** Selection with page budget
- [x] **M04.6** Tier 1 fetch + Readability/turndown + quality heuristics
- [x] **M04.7** Tier 2 Firecrawl client; tier 3 behind flag
- [x] **M04.8** Router + domain memo
- [x] **M04.9** Ingestion workflow with fan-out and completion counter + `sites.public.startIngestion` (wires the portal button, M03)
- [x] **M04.11** Portal progress UI + admin source browser
- [x] **M05.1** Upload URL + register mutation + magic-byte type check
- [x] **M05.2** PDF text parser + scanned detection
- [x] **M05.3** Claude PDF transcription path with splitting
- [x] **M05.4** DOCX, PPTX, sheet, text parsers
- [x] **M05.5** Owner notes as sources
- [x] **M05.6** Portal documents screen

**Done when:**
- three real sites ingest correctly: a WordPress site (no Firecrawl calls), a JavaScript-rendered site (escalates to tier 2), and a site without a sitemap
- a scanned PDF becomes clean Markdown
- progress shows live in the portal

### Milestone 4: Business Brain

Specs: [M06](modules/1a-foundation/M06-business-brain.md)

- [x] **M06.1** Brain tables + BusinessProfile zod schema
- [x] **M06.2** Chunker (pure, tested)
- [x] **M06.3** OpenRouter client (embed + rerank) with batching
- [x] **M06.4** processSource (contextualise, embed, summary, facts)
- [x] **M06.5** Facts merge + conflict detection
- [x] **M06.6** Profile synthesis prompt + action
- [x] **M06.7** Profile review UI (portal) + confirm flow
- [x] **M06.8** Inventory build
- [x] **M06.9** Hybrid retrieval + admin playground
- [x] ~~**M01.7** Batch submit + poller + callback delivery~~ (dropped: concentrate.ai has no batch API; bulk work runs through the workpool)
- [x] **M04.10** Refresh mode (conditional GET, hash diff, removals) + weekly cron
- [x] **M06.10** Refresh rules + cleanup + re-embed migration job

**Done when (exit of phase 1a):**
- a 150-page site goes from URL to a draft profile in under 15 minutes
- the owner can edit and confirm the profile
- the retrieval playground returns the right facts for test queries
- a weekly refresh of an unchanged site costs nothing

---

## Phase 1b: Content engine (editor-only, no clients yet)

Goal: for a confirmed site, the system plans topics and produces publish-ready posts that editors approve.

### Milestone 5: Search intelligence (DataForSEO only)

Specs: [M07](modules/1b-content-engine/M07-search-intelligence.md)

- [x] **M07.1** SEO tables + run workflow skeleton
- [x] **M07.2** DataForSEO client with cache-through + cost tracking
- [x] **M07.5** Seed builder (profile, competitors, LLM; GSC seeds added in milestone 12)
- [x] **M07.6** Expansion + metrics + filter
- [x] **M07.7** Site strength estimate
- [x] **M07.8** SERP-overlap clustering + embedding fallback + naming
- [x] **M07.9** Scoring + coverage detection
- [x] **M07.10** Competitor derivation
- [x] **M07.11** Opportunities view

**Done when:**
- a confirmed local-business site gets ≥ 15 scored clusters that a person agrees are sensible
- run cost is recorded

### Milestone 6: Topic planning and calendar

Specs: [M08](modules/1b-content-engine/M08-topic-planning.md), [M02](modules/1a-foundation/M02-orchestration.md)

- [x] **M08.1** Topic tables + slot generation from cadence/timezone
- [x] **M02.5** Slot scheduling helpers (`scheduleSlotJobs`, `cancelSlotJobs`)
- [x] **M08.2** Inputs gathering + `topic_plan` prompt + schema
- [ ] **M08.3** Guards: dedupe, tier, quota (stub)
- [ ] **M08.4** Slot filling with balance rules + job scheduling/cancelling
- [ ] **M08.5** Backlog cron
- [ ] **M08.6** Calendar UI (approve, reject, reorder, request topic)
- [ ] **M08.7** Admin tier override + manual replan

**Done when:**
- a site at 2 posts/week always shows 3 weeks of topics
- duplicates are rejected and YMYL topics are Advanced
- moving a slot reschedules its jobs exactly once

### Milestone 7: Brief and draft

Specs: [M10](modules/1b-content-engine/M10-drafting.md), [M09](modules/1b-content-engine/M09-content-brief.md)

- [ ] **M10.1** `posts` + `postVersions` tables + transition mutation
- [ ] **M10.2** `postProduction` workflow skeleton with continuation pattern
- [ ] **M09.1** Brief table + ContentBrief schema
- [ ] **M09.2** SERP step with cache reuse
- [ ] **M09.3** Competitor fetch + extraction (reuse M04 router)
- [ ] **M09.4** Gap analysis (pure, tested)
- [ ] **M09.5** Evidence assembly
- [ ] **M09.6** Brief prompt + generation + validation
- [ ] **M09.7** Editor brief review screen
- [ ] **M10.3** Draft prompt + single-pass writer (streaming)
- [ ] **M10.4** Sectioned writer for long posts
- [ ] **M10.5** Marker lint
- [ ] **M10.6** Revise prompt + action + diff storage
- [ ] **M10.7** Editor inline edit + version history/diff UI
- [ ] **M10.8** Cost roll-up into `posts.costUsd`

**Done when:**
- a scheduled topic produces a brief and a grounded draft with valid markers at T−7, without manual steps
- editors can edit drafts and compare versions

### Milestone 8: Optimise, images, quality gate

Specs: [M11](modules/1b-content-engine/M11-optimisation.md), [M12](modules/1b-content-engine/M12-images.md), [M13](modules/1b-content-engine/M13-quality-gate.md)

- [ ] **M11.1** linkChecks cache + HEAD checker via safeFetch
- [ ] **M11.2** Internal link validation + auto-add
- [ ] **M11.3** External link checks
- [ ] **M11.4** Meta + slug + FAQ
- [ ] **M11.5** JSON-LD builder with tests
- [ ] **M11.6** TOC + readability
- [ ] **M11.7** Renderer + sanitiser
- [ ] **M12.1** Images table + ImageBrief schema
- [ ] **M12.2** Image brief prompt
- [ ] **M12.3** Router rules
- [ ] **M12.4** Stock providers (Unsplash, Pexels)
- [ ] **M12.5** Generator provider interface + 2 implementations
- [ ] **M12.6** Vision QC + alt text
- [ ] **M12.7** sharp processing pipeline
- [ ] **M12.8** Replace-image UI
- [ ] **M13.1** QC table + verdict function
- [ ] **M13.2** Deterministic checks (structure, SEO, brand)
- [ ] **M13.3** Claim extraction + verification prompts
- [ ] **M13.4** Editorial judge + YMYL judge prompts
- [ ] **M13.5** Plagiarism client
- [ ] **M13.6** Duplication check
- [ ] **M13.7** Revision request builder
- [ ] **M13.8** Editor QC review UI + check override

**Done when (exit of phase 1b):**
- on 20 real topics, ≥ 70% of Standard posts pass QC first time
- editor time is ≤ 20 minutes per post
- cost per post is visible

Recommended before locking model routes: build **M18.5** early and run the Sonnet-vs-Opus draft experiment.

---

## Phase 1c: Launch (first paying clients)

### Milestone 9: Review and approval

Specs: [M14](modules/1c-launch/M14-review-approval.md)

- [ ] **M14.1** comments + notifications tables
- [ ] **M14.2** Stable paragraph IDs in renderer (with M11.7)
- [ ] **M14.3** Client preview query + review UI
- [ ] **M14.4** Anchored comments + threads
- [ ] **M14.5** Approve (optimistic version check) + request changes → continuation workflow
- [ ] **M14.6** Policy tick scheduling + T−1 fallback
- [ ] **M14.7** Email templates + notify action
- [ ] **M14.8** Admin review queues

**Done when:**
- a client can review, comment on and approve a post
- requested changes come back as a new version
- each approval policy behaves correctly at T−1

### Milestone 10: Publishing

Specs: [M15](modules/1c-launch/M15-publishing.md), [M03](modules/1a-foundation/M03-onboarding-integrations.md)

- [ ] **M03.6** WordPress connect + verification
- [ ] **M15.1** Publications tables + adapter interface + registry
- [ ] **M15.2** Markdown/HTML → Gutenberg transformer
- [ ] **M15.3** WordPress adapter
- [ ] **M15.4** Manual export adapter (ZIP, DOCX)
- [ ] **M15.5** Publish workflow with idempotency
- [ ] **M15.6** Verification + IndexNow + scheduled URL Inspection
- [ ] **M15.7** Failure handling + notifications
- [ ] **M03.7** Integration health cron + notifications

**Done when:**
- an approved post appears on a real WordPress site at its scheduled time, once only (draft-first and live modes both work)
- manual delivery works for a site without a CMS connection

### Milestone 11: Billing

Specs: [M16](modules/1c-launch/M16-billing-usage.md)

- [ ] **M16.1** Plans + subscriptions tables + plan seeds
- [ ] **M16.2** Stripe checkout + webhook
- [ ] **M16.3** Razorpay subscription + webhook
- [ ] **M16.4** Usage counters wired into M01 and vendor clients
- [ ] **M16.5** Budget + quota checks (replaces stubs from M01.6, M08.3)
- [ ] **M16.6** Lapse handling + reactivation
- [ ] **M16.7** Portal billing/usage page + admin unit economics

**Done when (exit of phase 1c):**
- a client can subscribe, get posts within their quota and see their usage
- a lapsed subscription pauses publishing
- the per-post profit view is filled in

---

## Phase 2: Growth

### Milestone 12: Google Search Console

- [ ] **M03.5** Google OAuth flow (begin, callback, property picker). Start Google's OAuth verification during phase 1a; it takes weeks.
- [ ] **M07.3** GSC client, backfill, daily sync, aggregates
- [ ] **M07.4** Signals detection

**Done when:** a connected site's striking-distance and unserved-demand queries show up in its topic plan.

### Milestone 13: Performance and refresh

Specs: [M17](modules/2-growth/M17-performance-refresh.md)

- [ ] **M17.1** Tables + checkpoint scheduling/capture
- [ ] **M17.2** Classification vs site median
- [ ] **M17.3** Weekly opportunities → actions
- [ ] **M17.4** Decay detection
- [ ] **M17.5** Apply actions per adapter + measure + revert
- [ ] **M17.6** Refresh production path
- [ ] **M17.7** CTR curve learning → M07 setting
- [ ] **M17.8** Monthly reports + portal dashboard

### Milestone 14: Operations and evals

Specs: [M18](modules/2-growth/M18-observability-evals.md)

- [ ] **M18.2** alerts table + raise/ack/resolve + Slack webhook
- [ ] **M18.3** Nightly `dailyStats` roll-up
- [ ] **M18.4** Admin dashboards
- [ ] **M18.5** Eval runner + graders + first datasets
- [ ] **M18.6** CI eval gate
- [ ] **M18.7** Run model/route experiments; record decisions in `docs/decisions/`

### Milestone 15: More publishing platforms

- [ ] **M15.8** Webflow, Shopify, Ghost, GitHub adapters (+ their connect flows in M03)

---

## Phase 3 (not yet specified)

Hosted blogs, auto-approve for trusted clients, agency white-label, more languages, marketing site and free website check.
