# M06: Business Brain & Knowledge Base

**Status: in progress.** M06.1 (tables, profile schema, settings) is built; this spec describes it as implemented.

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
}).index("by_source", ["sourceId"]).index("by_site", ["siteId"]).index("by_site_model", ["siteId", "embeddingModel"])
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

`BusinessProfile` zod schema in [convex/brain/types.ts](../../../convex/brain/types.ts) (fields as in architecture §5.2; the app imports it from `@/convex/brain/types`). It is also the structured-output schema for profile synthesis, so every field is required and an absent value is `null`. Ranges that strict JSON schema can't express (formality 1–5, link priority ≥ 1) are checked by `parseBusinessProfile`, which every write uses.

```ts
type EvidenceItem = { id: string /* "chunk:<id>" | "fact:<id>" */; text: string; sourceUrl?: string; trust: Trust; score?: number };
retrieve(ctx, { siteId, query, k = brain.retrieveK, pageTypes?, includeFacts = true }): Promise<EvidenceItem[]>
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `brain.workflow.brainBuild` | workflow | for each `fetched`/`stale` source: `processSource` (fan-out embedPool/llmFastPool) → wait → inventory → `synthesizeProfile` if needed → site `brain_review` (initial) |
| `brain.process.processSource` | internalAction | load markdown → `chunk()` → contextualise (M01 `chunk_context`, document in the cached prefix) → embed (OpenRouter, 128/call, `input_type: "document"`) → replace chunks for source → summary (M01 `page_summary`) → facts (M01 `fact_extract`) → `source.status = processed` |
| `brain.chunking.chunk` | pure fn | heading-aware split, `brain.chunkMinTokens`–`brain.chunkMaxTokens`, tables kept whole, headingPath, overlap only on mid-section splits |
| `brain.facts.merge` | internalMutation | upsert by `normalisedKey`; same subject+type with a different value → `conflict` (higher-trust source wins provisionally) |
| `brain.profile.synthesize` | internalAction (llmWritePool) | M01 `profile_synthesis` (Opus 5.5, high) with summaries + facts + brand kit + strongest raw copy (≤ `brain.profileRawCopyTokens`) → new `businessProfiles` version (`draft`) |
| `brain.profile.public.get` | orgQuery | current draft or confirmed profile |
| `brain.profile.public.saveEdits` | orgMutation | owner edits → new version; each changed field → `verified` fact with `trust: owner` |
| `brain.profile.public.confirm` | orgMutation | status `confirmed`, previous → `superseded`, `sites.profileVersion` set, site → `active`, starts M07 `searchIntelligence` (first time) |
| `brain.facts.public.resolveConflict` | orgMutation | owner picks the correct value |
| `brain.inventory.build` | internalAction | from sources with `pageType: blog_post` (+ blog URLs with title only): summary + primary topic (M01) + embedding (`title + summary`) |
| `brain.retrieve.retrieve` | internalAction helper | hybrid retrieval (below) |
| `brain.retrieve.similarInventory` | internalAction helper | vector search on `contentInventory` (used by M08, M11) |
| `brain.cleanup.removeSource` | internalMutation | delete chunks + summaries; remove `sourceId` from facts (delete fact if no sources left) |

M05 hand-off: documents and owner notes that reach `fetched` go through `processSource`, and deleting a document calls `removeSource`.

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

## Profile refresh rules

- New offering or location detected in facts → re-synthesise (show the owner a diff to confirm).
- More than `brain.resynthChangedShare` (20%) of sources changed, or `brain.resynthMaxAgeDays` (90) since the last synthesis → re-synthesise.
- Otherwise, keep the profile and refresh only chunks and facts.

## External services & env vars

OpenRouter: `OPENROUTER_API_KEY` (Convex env var). Models are in the settings table: `brain.embeddingModel`, `brain.rerankModel`.

## Settings

`brain.embeddingModel` (`mongodb/voyage-4-large`), `brain.rerankModel` (`mongodb/rerank-3`), `brain.chunkMinTokens` (300), `brain.chunkMaxTokens` (800), `brain.retrieveK` (8), `brain.retrieveCandidates` (40), `brain.rerankThreshold` (0.3), `brain.profileRawCopyTokens` (30000), `brain.factMaxRefs` (20), `brain.resynthChangedShare` (0.2), `brain.resynthMaxAgeDays` (90)

## Failure handling

- Embedding vendor down → retry via pool. Source stays `fetched` until it succeeds.
- Profile synthesis invalid output → one repair attempt (M01), then staff alert. The site waits in `ingesting`.

## UI

- **Portal "Your business" page:** profile as an editable form (offerings, locations, audiences, voice with sample paragraphs, rules, CTAs), facts with conflicts highlighted, Confirm button.
- **Admin:** chunk browser, a retrieval playground (query → evidence with scores), profile version diff.

## Acceptance criteria

- [ ] A 150-page site processes end to end into a draft profile in < 15 min.
- [ ] Retrieval playground: for "implant cost", the price fact and the pricing chunk are in the top 3.
- [ ] Owner edit to a price creates a verified fact that outranks the scraped one in retrieval.
- [ ] Refresh with 3 changed pages re-embeds only those pages' chunks.
- [ ] Changing `embeddingModel` triggers a full re-embed job, and retrieval stays available on the old model until cut-over.
- [ ] A vector search for one site never returns another site's chunks, with or without a page-type filter.

## Task checklist

- [x] **M06.1** Tables + BusinessProfile zod schema
- [ ] **M06.2** Chunker (pure, tested)
- [ ] **M06.3** OpenRouter client (embed + rerank) with batching
- [ ] **M06.4** processSource (contextualise, embed, summary, facts)
- [ ] **M06.5** Facts merge + conflict detection
- [ ] **M06.6** Profile synthesis prompt + action
- [ ] **M06.7** Profile review UI (portal) + confirm flow
- [ ] **M06.8** Inventory build
- [ ] **M06.9** Hybrid retrieval + admin playground
- [ ] **M06.10** Refresh rules + cleanup + re-embed migration job
