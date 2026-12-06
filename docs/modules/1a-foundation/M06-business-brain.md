# M06: Business Brain & Knowledge Base

**Status: built.** M06.1–M06.10 are built (tables, profile schema, settings, chunker, OpenRouter client, processSource, facts merge, brainBuild + profile synthesis, profile review page, content inventory, hybrid retrieval + admin playground, refresh rules + cleanup + re-embed migration); this spec describes them as implemented. Live OpenRouter and Opus calls are unverified until keys are set; tests use recorded responses.

**Purpose:** build and maintain each site's "brain" in four parts:

1. **Business Profile:** structured, versioned and owner-confirmed; goes into every prompt.
2. **Facts ledger:** atomic, source-linked claims.
3. **Knowledge Base:** chunks + embeddings, with hybrid retrieval.
4. **Content inventory:** existing posts, used to avoid duplicates and to find link targets.

**Depends on:** M00, M04/M05 (sources), M01, M02. **Used by:** M07 (seeds), M08 (inventory, profile), M09/M10 (retrieval, profile), M11 (link targets), M13 (facts for verification), M17 (inventory metrics).

**Architecture ref:** [architecture.md §5](../../architecture/architecture.md)

---

## Embeddings and rerank: OpenRouter

Embeddings and reranking go through **OpenRouter** (one key, `OPENROUTER_API_KEY`). concentrate.ai, which carries every LLM call (M01), has no embedding or rerank models.

| Setting | Default | Price | Why |
| --- | --- | --- | --- |
| `brain.embeddingModel` | `mongodb/voyage-4-large` | $0.12 / 1M tokens | Voyage's retrieval-focused, multilingual model; 1024 dims |
| `brain.rerankModel` | `mongodb/rerank-3` | $0.05 / 1M tokens | Voyage's current reranker |

The cheaper pair is `mongodb/voyage-4-lite` + `mongodb/rerank-3-lite` ($0.02 / 1M each). Models are settings, so switching is a settings change plus a re-embed (M06.10). **Every embedding model must output 1024 dimensions**, because the vector indexes are fixed at 1024.

Live check on dev (Dec 2026, `brain.actions.checkOpenRouter`): `voyage-4-large` returned 1024 dims and accepted `input_type` and `provider.data_collection: "deny"`. For "implant cost", the implant sentence scored 0.53 against 0.01 for an unrelated one, and `rerank-3` scored them 0.74 against 0.27. Both responses include `usage.cost` (USD) without opting in, so real cost can be logged per call. OpenRouter documents no batch limit; we send 128 texts per request, like Voyage's own API.

Estimated cost (with the defaults): ≈ $0.03 to set up a 150-page site, ≈ $0.0013 per retrieval (mostly rerank), ≈ $0.015–0.02 per post (about 12 retrievals in the brief). Real figures come from the call logs once M06.3 is built.

## Tables

Code: [convex/brain/schema.ts](../../../convex/brain/schema.ts).

```ts
brainState: defineTable({          // one per site
  orgId, siteId,
  embeddingModel: v.string(),       // the model searches read (part of every vector key)
  reembed: v.optional(v.object({ model, startedAt, workflowId? })),   // M06.10, cleared at cut-over
  lastSynthesisAt: v.optional(v.number()),
  updatedAt: v.number(),
}).index("by_site", ["siteId"]),

chunks: defineTable({
  orgId, siteId, sourceId: v.id("sources"),
  pageType: v.string(), headingPath: v.string(), position: v.number(),
  text: v.string(),                 // original chunk text (≤ ~800 tokens)
  contextPrefix: v.string(),        // contextual-retrieval prefix
  searchText: v.string(),           // contextPrefix + "\n\n" + text  (embedded and full-text indexed)
  tokenCount: v.number(),
  embedding: v.array(v.float64()),  // 1024 dims
  embeddingModel: v.string(),
  vectorKey: v.string(),            // "<siteId>|<model>"
  vectorTypeKey: v.string(),        // "<siteId>|<model>|<pageType>"
  trust: "owner" | "document" | "site" | "third_party",
}).index("by_source_position", ["sourceId", "position"]).index("by_site", ["siteId"]).index("by_site_model", ["siteId", "embeddingModel"])
  .vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1024, filterFields: ["vectorKey", "vectorTypeKey"] })
  .searchIndex("by_text", { searchField: "searchText", filterFields: ["siteId", "embeddingModel", "pageType"] }),

facts: defineTable({
  orgId, siteId,
  type: "price" | "duration" | "year" | "count" | "certification" | "award" | "guarantee" | "statistic"
      | "team_credential" | "policy" | "testimonial" | "location_detail" | "offering",
  subject: v.string(),              // e.g. "Dental implants"
  value: v.string(),                // e.g. "₹25,000–₹45,000 per implant"
  normalisedKey: v.string(),        // dedupe: type + normalised subject + normalised value
  quote: v.string(),
  sourceIds: v.array(v.id("sources")), chunkIds: v.array(v.id("chunks")),   // each capped at brain.factMaxRefs
  trust: <as chunks>,               // highest trust among its sources; owner edits are "owner"
  confidence: v.number(),
  status: "extracted" | "verified" | "conflict" | "rejected",
  conflictWith: v.optional(v.array(v.id("facts"))),
  createdAt, updatedAt,
}).index("by_site_type", ["siteId", "type"]).index("by_site_key", ["siteId", "normalisedKey"])
  .index("by_site_status", ["siteId", "status"]),

sourceSummaries: defineTable({
  orgId, siteId, sourceId,
  summary: v.string(), entities: v.array(v.string()), contentHash: v.string(),
}).index("by_source", ["sourceId"]).index("by_site", ["siteId"]),

businessProfiles: defineTable({
  orgId, siteId, version: v.number(),
  data: v.any(),                    // BusinessProfile, validated by parseBusinessProfile on every write
  status: "draft" | "confirmed" | "superseded",
  generatedBy: v.string(),          // aiRunId or "owner_edit"
  confirmedBy: v.optional(v.id("users")), confirmedAt: v.optional(v.number()),
  createdAt: v.number(),
}).index("by_site_version", ["siteId", "version"]).index("by_site_status", ["siteId", "status"]),

contentInventory: defineTable({
  orgId, siteId,
  url: v.string(), title: v.string(), summary: v.string(), primaryTopic: v.string(),
  publishedAt: v.optional(v.number()), ours: v.boolean(),
  postId: v.optional(v.string()),   // becomes v.id("posts") when M10 adds the posts table
  embedding: v.array(v.float64()), embeddingModel: v.string(),
  vectorKey: v.string(),            // "<siteId>|<model>"
  gsc28d: v.optional(v.object({ clicks, impressions, ctr, position })),
  topQueries: v.optional(v.array(v.string())),
  inputHash: v.optional(v.string()),  // fingerprint of title + summary input (v2: no date); unchanged posts are skipped
  updatedAt: v.number(),
}).index("by_site_url", ["siteId", "url"])
  .vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1024, filterFields: ["vectorKey"] }),
```

### Why vector keys instead of `siteId` filters

Convex vector-search filters support only `eq` and `or`; two fields can't be ANDed. A filter on `siteId` plus `pageType` would be `siteId OR pageType`, which returns **other tenants' chunks**. So each row stores keys that already combine site, model and page type ([convex/brain/keys.ts](../../../convex/brain/keys.ts)), and every vector search filters on exactly one of them:

- all of a site's chunks: `eq("vectorKey", vectorKey(siteId, model))`
- some page types: `or(eq("vectorTypeKey", vectorTypeKey(siteId, model, "pricing")), …)`

The model in the key also makes re-embedding safe: new rows are written beside the old ones, and searches keep reading `brainState.embeddingModel` until cut-over. Full-text search can AND its filters, so it filters on `siteId` and `embeddingModel` directly.

## Contracts

`BusinessProfile` zod schema in [convex/brain/types.ts](../../../convex/brain/types.ts) (fields as in architecture §5.2; the app imports it from `@/convex/brain/types`). It is also the structured-output schema for profile synthesis, so every field is required and an absent value is `null`. Ranges that strict JSON schema can't express (formality 1–5, link priority ≥ 1) are checked by `parseBusinessProfile`, which every write uses. The full schema is too large for providers to compile as a json_schema grammar, so the prompt sets `structuredOutput: "prompt"` (M01): the schema travels in the prompt and the gateway validates and repairs as usual.

```ts
type EvidenceItem = { id: string /* "chunk:<id>" | "fact:<id>" */; text: string; sourceUrl?: string; trust: Trust; score?: number /* rerank 0–1 */; detail?: EvidenceDetail /* debug only */ };
hybridRetrieve(ctx, { siteId, query, k = brain.retrieveK, pageTypes?, includeFacts = true, debug? }): Promise<{ items: EvidenceItem[]; stats }>
findSimilarInventory(ctx, { siteId, text? | embedding?, limit = 10, minScore = 0 }): Promise<SimilarPost[]>   // score = cosine
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `brain.workflow.brainBuild` | workflow | started by `startBrainBuild` (brain/start.ts) from the siteIngestion completion handler after a successful initial crawl (a separate workflow, registered against the site, so it has its own progress and retries). Steps: fan out `processSource` over the site's `fetched` sources (llmFastPool, progress 5→80) → wait → fail if nothing is `processed` → `inventory.build` (3 attempts, progress 80) → `synthesize` (2 attempts) → `finishBuild`: site `ingesting → brain_review`. On failure the site waits in `ingesting` and the failed run shows in the admin console |
| `brain.process.processSource` | internalAction (llmFastPool) | only for a `fetched` source: load markdown → `chunk()` → in parallel: contextualise (M01 `chunk_context`; the document, or its outline past `brain.contextDocMaxTokens`, in a cached block; `brain.contextBatchSize` chunks per call), summary (M01 `page_summary`, first `brain.summaryInputTokens`), facts (M01 `fact_extract`, chunks grouped to `brain.factBatchTokens`) → embed `contextPrefix + text` (OpenRouter, 128/call, `input_type: "document"`, logged to `aiRuns` with `costSource: "openrouter"`) → replace the source's chunks (upsert by source + position) → `finishSource`: summary, detach the source's old facts, merge the new ones, `fetched → processed`. Facts whose quote isn't found in a chunk are dropped. If the content hash changed mid-run, nothing is marked processed |
| `brain.chunking.chunk` | pure fn | heading-aware split (H1–H3 sections; H4+ stay inside), `brain.chunkMinTokens`–`brain.chunkMaxTokens`; tables kept whole, or split by row groups with the header repeated; list items never cut; code fences whole; ~60-token overlap only on mid-section prose splits; small sibling sections merged under their common parent path. Token counts are estimates (Latin ≈ 4 chars/token; other scripts counted denser) |
| `brain.clients.openrouter` | client | `embed(texts, { model, inputType })` (128 per request, checks 1024 dims), `rerank(query, docs, { model, topN })`, `keyInfo()`; every result carries `tokens` and `costUsd` for the caller to log |
| `brain.actions.checkOpenRouter` | internalAction | live check of the key and both models: `npx convex run brain/actions:checkOpenRouter` |
| `brain.facts.merge` | internalMutation | upsert by `normalisedKey` (type + subject + value, normalised: case, `Rs`/`INR` → `₹`, thousands separators, dashes); a match gains the source and chunk (capped at `brain.factMaxRefs`) and the higher trust. Only single-valued types (price, duration, year, count, statistic) can conflict: a different value for the same type + subject marks both `conflict` and links them, except that an owner-verified fact stays `verified`. A `rejected` fact isn't revived. `detachSource` removes a source from its facts first (a fact left with no source is deleted unless verified) |
| `brain.profile.synthesize` | internalAction (brainBuild step) | M01 `profile_synthesis` (Opus 5.5, high, streamed) with: site language/country, brand kit and any previously confirmed profile (trusted); summaries (`s:<sourceId>`, ≤ 400, business pages first), facts (`f:<factId>`, ≤ 500, most trusted first), linkable pages (≤ 300) and the strongest copy verbatim (home, about, services… ≤ 4k tokens per source, ≤ `brain.profileRawCopyTokens` in all) (untrusted) → `finaliseProfile` checks the output against real data: unknown source ids, fact ids and URLs are dropped, sample paragraphs must appear word for word in the copy, the brand kit's banned words/claims/disclaimers are merged in, formality is clamped to 1–5 and link targets deduplicated → `saveDraft`: a new `draft` version (an older unconfirmed draft is `superseded`), `brainState.lastSynthesisAt`. What was dropped is returned for the run log |
| `brain.public.getProfile` | orgQuery (any member) | the current profile (newest draft, else the confirmed one), the confirmed version number, `canEdit` (owner), conflict groups (each subject with the values that disagree, and where each came from) and up to 300 non-rejected facts |
| `brain.public.saveProfileEdits` | orgMutation (owner) | `{ siteId, baseVersion, data }`: refused if `baseVersion` isn't the current version (stale tab) or the profile is invalid; no change → no new version. Otherwise a new `draft` version (`generatedBy: "owner_edit"`; an older draft is superseded, the confirmed version stays until the next confirm). `ownerFacts` turns changed or new prices, a changed founding year, new offerings and new locations into `verified` facts with `trust: owner`; a scraped value that disagrees shows as a conflict. Audited |
| `brain.public.confirmProfile` | orgMutation (owner) | `{ siteId, version }` (must be the current version): status `confirmed`, previous confirmed → `superseded`, `sites.profileVersion` set, site `brain_review → active`. Starting M07 `searchIntelligence` on the first confirm is added with M07. Audited |
| `brain.public.resolveConflict` | orgMutation (owner) | `{ factId, keepFactId }`: the kept value becomes `verified` with `trust: owner`, the others `rejected`; or `{ factId, value }`: all are rejected and the entered value is added as a verified owner fact. Audited |

These live in `brain/public.ts` rather than `brain.profile.public` and `brain.facts.public`, because `brain/profile.ts` and `brain/facts.ts` already exist (Convex can't have a module and a folder with the same name).
| `brain.inventory.build` | internalAction (brainBuild step; refresh in M04.10) | every live `blog_post` source (`isInventoryPost`: has a URL, not skipped for robots/removed/offsite/excluded type, not a 4xx `fetch_failed`), paged, up to `brain.inventoryMaxPosts`. Posts fetched with their body use their page summary (M06.4) as input; the rest are title-only (title, else h1, else sitemap/feed title, else the URL slug). A post whose row has the same `inputHash` and embedding model is skipped, so an unchanged site makes no calls; the hash leaves out the date, so a sitemap that re-stamps `lastmod` only updates `publishedAt` (`redate`, no calls). Same hash but another embedding model (a re-embed): the summary and topic are reused and only the embedding is redone. The rest go to M01 `inventory_summary` (Haiku, `brain.inventoryBatchSize` posts per call): a 2-sentence summary (always blank for title-only posts, whatever the model writes) and a search-style primary topic → embed `title + summary` (OpenRouter, `input_type: "document"`, logged) → `upsert` by (site, URL), keeping GSC fields → `prune`: rows whose URL is no longer a live post are deleted. Rows we published (`ours`) are never touched. `publishedAt` is the source's `publishedAt`, else its sitemap `lastmod` |
| `brain.retrieve.retrieve` | internalAction (+ `hybridRetrieve` helper for actions) | hybrid retrieval (below). Returns facts first, then chunks. A rerank failure (logged as an error run) falls back to the fused order with no scores; an embedding failure throws |
| `brain.retrieve.similarInventory` | internalAction (+ `findSimilarInventory` helper) | vector search on `contentInventory` filtered on `vectorKey(site, model)`: a text (embedded as a query) or a ready embedding → the closest posts with cosine `score`, optional `minScore` (used by M08 dedupe, M11 link candidates) |
| `brain.clients.logged` | helpers | `embedLogged` / `rerankLogged`: OpenRouter calls logged to `aiRuns` (tasks `embed`, `rerank`, `costSource: "openrouter"`) |
| `brain.admin.retrievalPlayground` | adminAction | `{ siteId, query, k?, pageTypes?, includeFacts? }` → `hybridRetrieve` with `debug` (vector / full-text rank, RRF score, rerank score, why a fact matched) + stats (hit counts, cost, latency) + the 5 closest inventory posts. Admins only, because each run costs an embed and a rerank |
| `brain.cleanup.removeSource` | internalMutation | `{ siteId, sourceId }`: delete chunks 100 at a time (reschedules itself until done), then the summary, then `detachSource` (a fact left with no source is deleted unless verified). Scheduled by M05 document delete |
| `brain.cleanup.removeRunSources` | internalMutation (refresh brainBuild step) | the same for every page a refresh crawl marked `removed`, under a per-call budget; returns `{ removed, more }` |
| `brain.rules.watchedFactKeys` / `resynthesisCheck` | internalQuery (refresh brainBuild steps) | profile refresh rules, below |
| `brainReembed` workflow + `brain.reembed.*` | workflow, internal functions | re-embed migration, below. `checkAll` (scheduled when `brain.embeddingModel` is set or removed) starts it for every site whose effective model differs from `brainState.embeddingModel` |
| `brainBuild` `mode: "refresh"` | workflow | started by M04 `onIngestionComplete` after a refresh crawl of an `active` site (skipped while another run for the site is going): `removeRunSources` → process the sources left `fetched` (new + changed) → inventory → refresh rules. The site status never changes |

M05 hand-off (built): when a document or owner note is saved (`saveDocument`) and its site is past onboarding (`brain_review`, `active`, `paused`), `processSource` is enqueued in `llmFastPool`. While the site is still onboarding, `brainBuild` processes it with the site's pages, so a source is never processed twice at once. Deleting a document calls `removeSource` (M06.10).

### Hybrid retrieval

```
model = brainState.embeddingModel
qEmb = embed(query, input_type: "query")
vec  = ctx.vectorSearch("chunks", "by_embedding", { vector: qEmb, limit: N,
         filter: pageTypes ? q => q.or(...pageTypes.map(t => q.eq("vectorTypeKey", vectorTypeKey(siteId, model, t))))
                           : q => q.eq("vectorKey", vectorKey(siteId, model)) })
fts  = ctx.runQuery(internal.brain.retrieve.fullText, { siteId, model, query, limit: N })   // searchIndex by_text
fused = rrf([vec, fts], k = 60)                      // reciprocal rank fusion
top  = rerank(query, fused.slice(0, N)).filter(score >= brain.rerankThreshold).slice(0, k)
facts = verified/extracted facts whose chunkIds ∩ top, plus facts whose subject matches query entities
return dedupe([...facts, ...top])                    // N = brain.retrieveCandidates (40)
```

As built:

- **Full-text** filters `siteId` + `embeddingModel` (+ `pageType` when exactly one is asked for; several are over-fetched ×3 and filtered, since search filters can’t OR). The query is cut to 16 terms (Convex’s limit).
- **Facts:** `verified` and `extracted` only (conflicts and rejected never appear), at most k. A fact matches when it is linked to a kept chunk, or when ≥ 50% of its subject’s content words (lower-cased, crudely singularised) are in the query. Order: verified first, then trust (owner > document > site > third party), then chunk-linked, then subject overlap, then confidence, so an owner-edited price always outranks a scraped one. A fact’s score is its best linked chunk’s rerank score. Facts are scanned from `by_site_status` (up to 2,000 per status), which is fine at current sizes; a chunk → fact index would be needed if sites grow far past that.
- **Tenancy:** every vector search filters on exactly one combined key; `loadChunks` / `loadInventory` also drop any row whose `siteId` differs.

## Profile refresh rules

- New offering or location detected in facts → re-synthesise (show the owner a diff to confirm).
- More than `brain.resynthChangedShare` (20%) of sources changed, or `brain.resynthMaxAgeDays` (90) since the last synthesis → re-synthesise.
- Otherwise, keep the profile and refresh only chunks and facts.

As built (`brain/rules.ts`, `resynthesisReason` is pure and tested):

- **New offering / location:** facts are deleted and re-created when a source is reprocessed, so `createdAt` can't tell what's new. Before processing, `watchedFactKeys` snapshots the `normalisedKey`s of `offering` and `location_detail` facts; afterwards a fact is new if its key wasn't there, it isn't `rejected`, and the profile (confirmed, else newest) doesn't already name it (`knownName`: normalised equality or containment). A fact that drops out and comes back is not new.
- **Changed share:** changed = the run's `new` + `changed` + `removed` pages; total = the site's processed + fetched sources.
- **Age:** no synthesis yet also counts.
- A re-synthesis writes a new `draft` (the confirmed profile stays in use until the owner confirms).

## Re-embed migration (M06.10)

Changing `brain.embeddingModel` (global, plan, org or site scope) schedules `reembed.checkAll`, which starts `brainReembed { siteId, model }` for each site whose effective model differs (a site already migrating is skipped; if a brain run is going, it retries in 30 minutes). The workflow:

1. `begin` sets `brainState.reembed = { model }`. From now on `processSource` embeds every source with both models, so nothing processed meanwhile is missed.
2. Fan-out in `embedPool`: each source's old-model chunks are copied with new embeddings (same text and context, new `vectorKey`s).
3. `findGaps`: sources with old-model chunks but no new ones are embedded directly (two passes at most; more than 100 gaps fails the run).
4. `remapFacts`: each fact gains the new-model twin of every chunk id.
5. `cutOver` (only if `reembed.model` and the setting still equal the model): `embeddingModel = model`, `reembed` cleared. Until here every read used the old model, so retrieval never has a gap.
6. Delete the old model's chunks, prune dead chunk ids from facts (capped at `brain.factMaxRefs`), rebuild the inventory (summaries and topics reused, only embeddings redone).

On failure `onComplete` clears `reembed` and purges the half-written model (the new one, or the old one if cut-over already happened). It doesn't retry by itself: `checkAll` runs again only when the setting changes (setting it again to the same value is enough).

## External services & env vars

OpenRouter: `OPENROUTER_API_KEY` (Convex env var). Models are in the settings table: `brain.embeddingModel`, `brain.rerankModel`.

## Settings

`brain.embeddingModel` (`mongodb/voyage-4-large`), `brain.rerankModel` (`mongodb/rerank-3`), `brain.chunkMinTokens` (300), `brain.chunkMaxTokens` (800), `brain.retrieveK` (8), `brain.retrieveCandidates` (40), `brain.rerankThreshold` (0.3), `brain.profileRawCopyTokens` (30000), `brain.contextDocMaxTokens` (40000), `brain.contextBatchSize` (20), `brain.factBatchTokens` (12000), `brain.summaryInputTokens` (12000), `brain.inventoryMaxPosts` (2000), `brain.inventoryBatchSize` (40), `brain.factMaxRefs` (20), `brain.resynthChangedShare` (0.2), `brain.resynthMaxAgeDays` (90)

## Failure handling

- Embedding vendor down → retry via pool. Source stays `fetched` until it succeeds.
- Profile synthesis invalid output → one repair attempt (M01), then staff alert. The site waits in `ingesting`.

## UI

- **Portal "Your business" page** (built: `/sites/[siteId]/business`, [BusinessProfileView](../../../components/brain/BusinessProfileView.tsx)): conflicts first ("This is right" per value, or enter the correct one), then the profile as an editable form (about the business, offerings with prices, locations, customer types, strengths, voice with sample paragraphs, rules and sensitive topics, calls to action, content topics), then all facts grouped by type. "Save changes", and "Confirm profile" / "Save and confirm". Members see it read-only. The site page shows a "Review profile" prompt in `brain_review` and a link once active. Link targets, proof points and gaps aren't edited here; they're kept as generated.
- **Admin:** chunk browser, a retrieval playground (query → evidence with scores), profile version diff. Built: the retrieval playground, on the admin site page ([RetrievalPlayground](../../../components/brain/RetrievalPlayground.tsx)): query, optional page types and k → evidence with kind, rerank score, vector/text ranks, RRF, trust, source link, plus the closest existing posts and the run’s cost.

## Acceptance criteria

- [ ] A 150-page site processes end to end into a draft profile in < 15 min.
- [ ] Retrieval playground: for "implant cost", the price fact and the pricing chunk are in the top 3.
- [ ] Owner edit to a price creates a verified fact that outranks the scraped one in retrieval.
- [ ] Refresh with 3 changed pages re-embeds only those pages' chunks. Passes with recorded responses (`brain/refresh.test.ts`: 3 changed + 1 removed of 25 → only those 3 embedded, the removed page's chunks and facts gone; an unchanged site makes 0 calls). **Re-check on a real site.**
- [ ] Changing `embeddingModel` triggers a full re-embed job, and retrieval stays available on the old model until cut-over. Passes with recorded responses (`brain/refresh.test.ts`: reads stay on the old model mid-migration, sources processed meanwhile get both models, a failed run is cleaned up). **Re-check with live OpenRouter.**
- [ ] A vector search for one site never returns another site's chunks, with or without a page-type filter.

## Task checklist

- [x] **M06.1** Tables + BusinessProfile zod schema
- [x] **M06.2** Chunker (pure, tested)
- [x] **M06.3** OpenRouter client (embed + rerank) with batching
- [x] **M06.4** processSource (contextualise, embed, summary, facts)
- [x] **M06.5** Facts merge + conflict detection
- [x] **M06.6** Profile synthesis prompt + action
- [x] **M06.7** Profile review UI (portal) + confirm flow
- [x] **M06.8** Inventory build
- [x] **M06.9** Hybrid retrieval + admin playground
- [x] **M06.10** Refresh rules + cleanup + re-embed migration job
