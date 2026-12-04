# Module conventions

These rules apply to every module. A PR that breaks one needs a written reason.

## 1. Folder and naming

```
convex/<module-folder>/
  schema.ts        tables owned by this module (spread into convex/schema.ts)
  public.ts        queries/mutations callable from the browser (org- or staff-wrapped)
  internal.ts      internalQuery / internalMutation used by actions and workflows
  actions.ts       internalAction ("use node" only where a Node package needs it)
  workflow.ts      workflow definitions owned by this module (if any)
  types.ts         zod schemas + inferred TS types (shared with the app via /shared)
  *.test.ts        convex-test + vitest (use helpers from convex/test.helpers.ts)

Convex skips files with more than one dot in the name (`*.test.ts`, `test.helpers.ts`), so test code is never deployed.
Node-only helpers live in `convex/lib/node/` with `"use node"`; import them only from `"use node"` action files.
```

- Function references look like `internal.ingestion.web.actions.fetchPage`. Keep file names stable, because renaming a file changes every reference to it.
- Tables are `camelCase` plurals (`sources`, `postVersions`). Indexes are `by_<field>_<field>`, and fields are listed in the same order as in the index.
- Status fields are string-literal unions defined in [state-machines.md](state-machines.md). Only the module that owns a status transitions it, through a single `transition<Entity>` internal mutation that validates `from → to`.

## 2. Tenancy (non-negotiable)

- Every tenant row has `orgId: v.id("organizations")`, plus `siteId` when site-scoped.
- Every tenant index starts with `orgId` or `siteId`.
- Browser-callable functions use the wrappers from M00:
  - `orgQuery` / `orgMutation` resolve `ctx.org` (membership checked); they never take `orgId` as an argument.
  - `staffQuery` / `staffMutation` are for staff. An optional `orgId` arg selects a client org (assigned staff or admins only) and sets `ctx.org`.
  - `adminQuery` / `adminMutation` are the same, but for staff with role `admin`.
  - `orgAction` is for browser-callable actions; prefer mutations that schedule internal actions.
- After `ctx.db.get(id)` on a tenant table, call `assertSameOrg(ctx, doc)`.
- All pipeline functions are `internal*`. Nothing that spends money is public.

## 3. Actions

- One action does **one unit of work** (one page, one LLM call, one publish). Keep each well under the 10-minute limit.
- Actions never write directly in loops. They call one `internal*Mutation` with the results.
- Every action that can be retried is **idempotent**. Use a deterministic key (e.g. `sourceId`, `postId:versionId`) and check before writing.
- Network calls only through `safeFetch` (M00) or a vendor SDK wrapper in that module's `clients/` folder.
- LLM calls only through `runAi` from `convex/ai/gateway.ts` (M01). No module imports an LLM SDK or calls concentrate.ai directly (ESLint enforces this).

## 4. Large data

- Any text that can exceed ~200 KB (page markdown, raw HTML, post bodies, SERP dumps) goes to **file storage**. Rows keep a `v.id("_storage")` reference.
- Convex's document limit is 1 MiB. Arrays in a row stay bounded; unbounded lists get their own table.

## 5. Errors

- Throw `ConvexError({ code, message, retryable })` with codes from `convex/lib/errors.ts`, for example:
  `NOT_FOUND, FORBIDDEN, QUOTA_EXCEEDED, BUDGET_EXCEEDED, VENDOR_RATE_LIMIT, VENDOR_ERROR, FETCH_BLOCKED, SSRF_BLOCKED, PARSE_FAILED, MODEL_REFUSAL, VALIDATION_FAILED`.
- Workpool retries only `retryable: true` errors. Non-retryable failures set the entity status to a `*_failed` state, with `lastError`.

## 6. Settings

Tunables (thresholds, weights, page budgets, lead times) live in the `settings` table (M00), resolved in this order: **site → org → plan → global default**. Read them with `getSetting(ctx, key, scope)`. Never hard-code them.

## 7. Audit

Any state change made by a person (approve, edit profile, override tier, connect integration) writes to `auditLog` through `audit(ctx, action, entity, before, after)`.

## 8. Testing

- Unit: pure functions (scoring, chunking, URL classification rules, markdown transforms).
- Function: `convex-test`, including one **cross-tenant test per public function** (org B must get `FORBIDDEN`).
- Vendor clients: recorded fixtures, no live calls in CI.
- Prompts: golden-set evals (M18).

## 9. Spec format (each module doc)

`Purpose · Depends on / Used by · Tables · Contracts · Functions · Process · External services & env vars · Settings · Failure handling · UI · Acceptance criteria · Tests · Task checklist`
