# M06: Business Brain & Knowledge Base

**Purpose:** build and maintain each site's "brain" in four parts:

1. **Business Profile:** structured, versioned and owner-confirmed; goes into every prompt.
2. **Facts ledger:** atomic, source-linked claims.
3. **Knowledge Base:** chunks + embeddings, with hybrid retrieval.
4. **Content inventory:** existing posts, used to avoid duplicates and to find link targets.

**Depends on:** M00, M04/M05 (sources), M01, M02. **Used by:** M07 (seeds), M08 (inventory, profile), M09/M10 (retrieval, profile), M11 (link targets), M13 (facts for verification), M17 (inventory metrics).

**Architecture ref:** [architecture.md §5](../../architecture/architecture.md)

---

## Tables

```ts
chunks: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), sourceId: v.id("sources"),
  pageType: v.string(), headingPath: v.string(), position: v.number(),
  text: v.string(),                 // original chunk text (≤ ~800 tokens)
  contextPrefix: v.string(),        // contextual-retrieval prefix
  searchText: v.string(),           // contextPrefix + "\n\n" + text  (full-text indexed)
  tokenCount: v.number(),
  embedding: v.array(v.float64()),  // 1024 dims (Voyage)
  embeddingModel: v.string(),
  trust: v.union(v.literal("owner"), v.literal("document"), v.literal("site"), v.literal("third_party")),
}).index("by_source", ["sourceId"])
  .index("by_site", ["siteId"])
  .vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1024, filterFields: ["siteId", "pageType"] })
  .searchIndex("by_text", { searchField: "searchText", filterFields: ["siteId"] }),

facts: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  type: v.union(v.literal("price"), v.literal("duration"), v.literal("year"), v.literal("count"),
                v.literal("certification"), v.literal("award"), v.literal("guarantee"), v.literal("statistic"),
                v.literal("team_credential"), v.literal("policy"), v.literal("testimonial"),
                v.literal("location_detail"), v.literal("offering")),
  subject: v.string(),              // e.g. "Dental implants"
  value: v.string(),                // e.g. "₹25,000–₹45,000 per implant"
  normalisedKey: v.string(),        // for dedupe: type + subject + normalised value
  quote: v.string(), sourceIds: v.array(v.id("sources")), chunkIds: v.array(v.id("chunks")),
  confidence: v.number(),
  status: v.union(v.literal("extracted"), v.literal("verified"), v.literal("conflict"), v.literal("rejected")),
  conflictWith: v.optional(v.array(v.id("facts"))),
}).index("by_site_type", ["siteId", "type"]).index("by_site_key", ["siteId", "normalisedKey"])
  .index("by_site_status", ["siteId", "status"]),

sourceSummaries: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), sourceId: v.id("sources"),
  summary: v.string(), entities: v.array(v.string()), contentHash: v.string(),
}).index("by_source", ["sourceId"]).index("by_site", ["siteId"]),

businessProfiles: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), version: v.number(),
  data: v.any(),                    // BusinessProfile (validated by zod on write)
  status: v.union(v.literal("draft"), v.literal("confirmed"), v.literal("superseded")),
  generatedBy: v.string(),          // aiRunId or "owner_edit"
  confirmedBy: v.optional(v.id("users")), confirmedAt: v.optional(v.number()),
}).index("by_site_version", ["siteId", "version"]).index("by_site_status", ["siteId", "status"]),

contentInventory: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  url: v.string(), title: v.string(), summary: v.string(), primaryTopic: v.string(),
  publishedAt: v.optional(v.number()), ours: v.boolean(), postId: v.optional(v.id("posts")),
  embedding: v.array(v.float64()),
  gsc28d: v.optional(v.object({ clicks: v.number(), impressions: v.number(), ctr: v.number(), position: v.number() })),
  topQueries: v.optional(v.array(v.string())),
}).index("by_site_url", ["siteId", "url"])
  .vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 1024, filterFields: ["siteId"] }),
```

## Contracts

`BusinessProfile` zod schema in `/shared/brain.ts` (fields as in architecture §5.2).

```ts
type EvidenceItem = { id: string /* "chunk:<id>" | "fact:<id>" */; text: string; sourceUrl?: string; trust: string };
retrieve(ctx, { siteId, query, k = 8, pageTypes?, includeFacts = true }): Promise<EvidenceItem[]>
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `brain.workflow.brainBuild` | workflow | for each `fetched`/`stale` source: `processSource` (fan-out embedPool/llmFastPool) → wait → inventory → `synthesizeProfile` if needed → site `brain_review` (initial) |
| `brain.process.processSource` | internalAction | load markdown → `chunk()` → contextualise (M01 `chunk_context`, doc cached; batch mode on refresh) → embed (Voyage, 128/call, `input_type: "document"`) → replace chunks for source → summary (M01 `page_summary`) → facts (M01 `fact_extract`) → `source.status = processed` |
| `brain.chunking.chunk` | pure fn | heading-aware split, 300–800 tokens, tables kept whole, headingPath, overlap only on mid-section splits |
| `brain.facts.merge` | internalMutation | upsert by `normalisedKey`; same subject+type with a different value → `conflict` (higher-trust source wins provisionally) |
| `brain.profile.synthesize` | internalAction (llmWritePool) | M01 `profile_synthesis` (Opus 5.5, high) with summaries + facts + brand kit + strongest raw copy (≤ 30k tokens) → new `businessProfiles` version (`draft`) |
| `brain.profile.public.get` | orgQuery | current draft or confirmed profile |
| `brain.profile.public.saveEdits` | orgMutation | owner edits → new version; each changed field → `verified` fact with `trust: owner` |
| `brain.profile.public.confirm` | orgMutation | status `confirmed`, previous → `superseded`, `sites.profileVersion` set, site → `active`, starts M07 `searchIntelligence` (first time) |
| `brain.facts.public.resolveConflict` | orgMutation | owner picks the correct value |
| `brain.inventory.build` | internalAction | from sources with `pageType: blog_post` (+ blog URLs with title only): summary + primary topic (M01) + embedding (`title + summary`) |
| `brain.retrieve.retrieve` | internalAction helper | hybrid retrieval (below) |
| `brain.retrieve.similarInventory` | internalAction helper | vector search on `contentInventory` (used by M08, M11) |
| `brain.cleanup.removeSource` | internalMutation | delete chunks + summaries; remove `sourceId` from facts (delete fact if no sources left) |

### Hybrid retrieval

```
qEmb = voyage.embed(query, input_type: "query")
vec  = ctx.vectorSearch("chunks", "by_embedding", { vector: qEmb, limit: 40, filter: q => q.eq("siteId", siteId) })
fts  = ctx.runQuery(internal.brain.retrieve.fullText, { siteId, query, limit: 40 })   // searchIndex by_text
fused = rrf([vec, fts], k = 60)                      // reciprocal rank fusion
top  = voyage.rerank(query, fused.slice(0, 40)).filter(score >= 0.3).slice(0, k)
facts = verified/extracted facts whose chunkIds ∩ top, plus facts whose subject matches query entities
return dedupe([...facts, ...top])
```

## Profile refresh rules

- New offering or location detected in facts → re-synthesise (show the owner a diff to confirm).
- More than 20% of sources changed, or 90 days since the last synthesis → re-synthesise.
- Otherwise, keep the profile and refresh only chunks and facts.

## External services & env vars

Voyage AI: `VOYAGE_API_KEY`. Models are set in the settings table: `brain.embeddingModel` (e.g. `voyage-3.5`), `brain.rerankModel`.

## Settings

`brain.chunkMinTokens` (300), `brain.chunkMaxTokens` (800), `brain.retrieveK` (8), `brain.rerankThreshold` (0.3), `brain.profileRawCopyTokens` (30000)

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
- [ ] Changing `embeddingModel` triggers a full re-embed job, and retrieval stays available on the old index until cut-over.

## Task checklist

- [ ] **M06.1** Tables + BusinessProfile zod schema
- [ ] **M06.2** Chunker (pure, tested)
- [ ] **M06.3** Voyage client (embed + rerank) with batching
- [ ] **M06.4** processSource (contextualise, embed, summary, facts)
- [ ] **M06.5** Facts merge + conflict detection
- [ ] **M06.6** Profile synthesis prompt + action
- [ ] **M06.7** Profile review UI (portal) + confirm flow
- [ ] **M06.8** Inventory build
- [ ] **M06.9** Hybrid retrieval + admin playground
- [ ] **M06.10** Refresh rules + cleanup + re-embed migration job
