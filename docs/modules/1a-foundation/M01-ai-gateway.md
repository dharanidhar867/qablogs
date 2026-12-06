# M01: AI Gateway

**Status: built** (M01.7 batch is dropped; see below). This spec describes the code as implemented. Provider: **concentrate.ai** Responses API. Vendor details: [docs/vendor/concentrate.md](../../vendor/concentrate.md).

**Purpose:** the single path for every LLM call. It covers:
- model routing per task and tier
- versioned prompts
- structured output with one repair attempt
- prompt caching
- streaming for long outputs
- kill switch and budget check
- in-call retries for transient errors
- refusal and length handling
- logging of every attempt with its real cost

**Depends on:** M00. **Used by:** M04–M13, M17.

**Architecture ref:** [architecture.md §8](../../architecture/architecture.md). Where §8 mentions the Anthropic SDK, Message Batches or server-side fallbacks, this spec and the vendor notes take precedence.

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/ai/schema.ts` | `modelRoutes`, `modelPrices`, `aiRuns` |
| `convex/ai/tasks.ts` | `TASKS` (every AI task), `DEFAULT_ROUTES`, provider order per model, seed prices |
| `convex/ai/concentrate.ts` | HTTP client: `postResponses`, SSE `parseSse` / `collectStream`, `extractResult`, `mapHttpError` |
| `convex/ai/prompts.ts` | `definePrompt`, `buildInput`, `block`, `untrusted`, `UNTRUSTED_RULE` |
| `convex/ai/prompts/*.ts` | one file per task prompt (`smokeTest.ts` so far; modules add theirs) |
| `convex/ai/gateway.ts` | **`runAi(ctx, input)`**: the function every module's actions call. Also the `smokeTest` internal action. |
| `convex/ai/internal.ts` | `preflight` (route + kill switch + budget + price in one query), `logRun`, `upsertPrice`, `routedModels` |
| `convex/ai/admin.ts` | admin routes editor, `costSummary`, `recentRuns`, `runSmokeTest`, `refreshPrices` |
| `convex/billing/budget.ts` | `checkBudget`: **stub** (always ok) until M16.5 |
| `app/(admin)/admin/ai/page.tsx` | admin screen: live test, price refresh, spend by task and model, routes editor, recent calls |
| `eslint.config.mjs` | M01.9 rule: outside `convex/ai`, importing LLM SDKs or using the concentrate URL is an error |

## Using it from a module

```ts
// convex/<module>/actions.ts
import { runAi } from "../ai/gateway";
import { briefPrompt, briefSchema } from "../ai/prompts/brief";

const result = await runAi(ctx, {
  prompt: briefPrompt,            // definePrompt({ task: "brief", version: "v1", system: [...], user })
  vars: { profile, topic, evidence },
  schema: briefSchema,            // zod → json_schema (strict); omit for plain text
  tier: post.tier,                // "standard" | "advanced" | "any"
  context: { orgId, siteId, postId },
  attachments: [{ kind: "pdf", dataUrl }],   // optional
});
// result.output is typed by the schema; result.runId / costUsd / attempts for bookkeeping
```

**Prompt rules** (enforced by `definePrompt`):
- `system` blocks become leading `developer` messages, most stable first.
- Cached blocks are marked `cache: "1h" | "5m"`: at most 4, with `1h` before `5m`.
- Version strings look like `v1`.
- Scraped or uploaded text goes through `untrusted()`, and the first block includes `UNTRUSTED_RULE`.
- Don't use top-level `instructions`: it would sit ahead of the cached prefix.

## Request built per call

| Field | Value |
| --- | --- |
| `model` | the route's slug (e.g. `claude-sonnet-5-5`) |
| `routing.provider` | `{ whitelist: route.providers, fallbacks: route.providers }`. Order: anthropic → bedrock → azure for Haiku/Sonnet; anthropic → azure for Opus |
| `routing.model.fallbacks` | `route.fallbackModels` (empty by default) |
| `reasoning.effort` | from the route (always explicit) |
| `max_output_tokens` | from the route. It includes reasoning tokens; on `incomplete` + `max_output_tokens` it retries once at 2× (cap 128k) |
| `text.format` | `{ type: "json_schema", name: <task>, schema: zod→JSON Schema draft-7, strict: true }` when a schema is given. Providers compile it into a grammar and reject large ones ("The compiled grammar is too large": Anthropic and Azure both do, for the full BusinessProfile). Then the schema goes in a developer message before the user message instead, with no `text.format`, and the usual validation and repair still apply. A prompt opts in up front with `structuredOutput: "prompt"`; otherwise the gateway switches by itself on that error (the rejected attempt is logged as `error`, cost 0) |
| `stream` | `true` when the route's mode is `stream`. Long outputs avoid gateway timeouts; the SSE terminal event supplies usage and cost |
| `metadata` / `safety_identifier` | task, prompt version, orgId |

## Outcomes and errors

| Situation | What happens | Logged outcome |
| --- | --- | --- |
| 429 / 424 / 5xx / network / timeout | up to `ai.maxRetries` (2) in-call retries, honouring `Retry-After` (≤ 30 s). Then throws a **retryable** error for the workpool | `error` |
| 401 | `VENDOR_AUTH` (not retryable) | `error` |
| 402 | `INSUFFICIENT_CREDITS` (not retryable) | `error` |
| other 4xx | `VENDOR_ERROR` (not retryable) | `error` |
| `status: failed` | retryable `VENDOR_ERROR` | `error` |
| refusal content, or `incomplete` + `content_filter` | `MODEL_REFUSAL` (send the post to an editor) | `refusal` |
| `incomplete` + `max_output_tokens` | one retry at 2×, then `VALIDATION_FAILED` | `max_tokens` |
| JSON invalid or not matching the schema | `ai.maxRepairAttempts` (1) repair: the model sees its reply and the errors. Then `VALIDATION_FAILED` | `invalid_output` |
| `ai.killSwitch` = true | `AI_DISABLED` before any request | (none) |
| budget check fails (after M16) | `BUDGET_EXCEEDED` before any request | (none) |

## Tables

- **`modelRoutes`:** task, tier (`any/standard/advanced`), model, effort, maxOutputTokens, mode (`sync/stream`), providers[], fallbackModels[], timeoutMs (≤ 9.5 min), enabled. A saved row overrides the code default for that task and tier; deleting it restores the default.
- **`modelPrices`:** USD per 1M tokens (input, output, cache read/write). Used only for pre-call estimates; seeded from `/v1/models` and refreshed with "Refresh prices".
- **`aiRuns`:** one row per attempt. Fields: org/site/post, task, tier, promptVersion, model, servedModel, effort, mode, attempt, tokens {input, output, reasoning, cacheRead, cacheWrite}, costUsd + costSource (`concentrate` from the response, or `estimate`), latency, outcome, errorCode/error, responseId.

## Default routes (`convex/ai/tasks.ts`)

| Model | Tasks | Effort |
| --- | --- | --- |
| Haiku 5.5 | url_classify, page_summary, chunk_context, inventory_summary, keyword_relevance, cluster_name, duplicate_intent, meta_generate, image_brief, image_qc_alt, claim_extract | low |
| | fact_extract, faq_generate, report_narrative | medium |
| | pdf_transcribe (stream) | low |
| Sonnet 5.5 | keyword_seeds, editorial_judge, claim_verify (standard) | medium |
| | brief, draft and revise (standard) | high, stream |
| Opus 5.5 | profile_synthesis, topic_plan, brief/draft/revise (advanced), claim_verify (advanced), ymyl_judge | high |

## Differences from the original spec (because of concentrate.ai)

- **No vendor SDK.** Plain `fetch` to `POST /v1/responses`.
- **No Message Batches API** (`capabilities.batch: false`). **M01.7 is dropped.** Bulk background work runs as normal calls through M02's `llmFastPool`; there is no 50% discount.
- **Cost** comes from `cost.total` in each response, not from a price table.
- **No Anthropic `fallbacks` parameter.** Provider and model fallback use concentrate's `routing`; a refusal goes to an editor.
- **No `temperature`** on Claude 5.5 routes. Effort is the control.

## Settings

`ai.killSwitch` (false), `ai.maxRepairAttempts` (1), `ai.maxRetries` (2), `ai.budgetHardStop` (true; used by M16)

## Env vars

`CONCENTRATE_API_KEY` (set on the dev deployment)

## Verified live (dev deployment, Dec 2026)

- `npx convex run ai/gateway:smokeTest`: correct JSON answer via `anthropic/claude-haiku-5-5`, $0.000057, about 1.8 s. The streaming variant (`'{"stream": true}'`) also passed.
- Prompt caching: `'{"cached": true}'` run twice. The first call wrote 10,484 tokens to cache ($0.00132); the second read them ($0.000113, about 91% cheaper, about 2× faster).

## Acceptance criteria

- [x] No file outside `convex/ai` can import LLM SDKs or call concentrate directly (ESLint rule, verified with a probe file).
- [x] Every call attempt produces exactly one `aiRuns` row with tokens and cost (`ai/gateway.test.ts` + live).
- [x] Repeated calls with a cached prefix show `cacheRead > 0` (live).
- [x] Invalid JSON is repaired once, then fails cleanly with `VALIDATION_FAILED`.
- [x] A refusal produces outcome `refusal` and `MODEL_REFUSAL`, without retry loops.
- [x] Cut off at the length cap → one retry at 2×.
- [x] 429 honours Retry-After and retries; 402 fails immediately.
- [x] Kill switch and missing key stop calls before any request.
- [x] A saved route overrides the default (model, effort, cap, providers, fallbacks).
- [ ] Budget exceeded → `BUDGET_EXCEEDED` (activates with M16.5).

## Task checklist

- [x] **M01.1** Tables + default routes + seed prices
- [x] **M01.2** `definePrompt` helper + block/untrusted helpers (prompts live as files per task)
- [x] **M01.3** `runAi` (sync + stream + structured output + validation + repair)
- [x] **M01.4** Refusal and incomplete handling (no server-side fallback param on concentrate; refusals go to an editor)
- [x] **M01.5** Cost from `cost.total` (estimate fallback) + `aiRuns` logging
- [x] **M01.6** Kill switch now; budget check calls the stub `billing.budget.check` (always allows) until M16.5
- [ ] ~~**M01.7** Batch submit + poller + callback delivery~~ **Dropped:** concentrate.ai has no batch API
- [x] **M01.8** Admin routes editor + cost dashboard + live test + price refresh (`/admin/ai`)
- [x] **M01.9** Lint rule banning direct LLM SDK and concentrate imports
