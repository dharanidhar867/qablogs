# M07: Search Intelligence

**Purpose:** produce the scored opportunity set for each site (keyword clusters it can realistically win) from the client's Google Search Console data plus DataForSEO market data. It also derives GSC signals: striking distance, low CTR, cannibalisation, unserved demand and decay.

**Depends on:** M00, M03 (GSC integration, locale, competitors), M06 (profile, inventory), M01, M02. **Used by:** M08 (clusters, signals), M09 (SERP snapshots), M17 (GSC data).

**Architecture ref:** [architecture.md §6](../../architecture/architecture.md)

---

## Tables

```ts
seoRuns: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed")),
  stage: v.string(), stats: v.any(), costUsd: v.number(), workflowId: v.optional(v.string()),
  startedAt: v.number(), endedAt: v.optional(v.number()),
}).index("by_site_started", ["siteId", "startedAt"]),

keywordCache: defineTable({                 // GLOBAL (no orgId): market data is shared
  keyword: v.string(), locationCode: v.number(), language: v.string(),
  volume: v.number(), cpc: v.optional(v.number()), kd: v.optional(v.number()),
  intent: v.optional(v.string()), trend: v.optional(v.array(v.number())), fetchedAt: v.number(),
}).index("by_key", ["keyword", "locationCode", "language"]),

serpSnapshots: defineTable({                // GLOBAL
  keyword: v.string(), locationCode: v.number(), language: v.string(),
  organic: v.array(v.object({ rank: v.number(), url: v.string(), domain: v.string(), title: v.string() })),
  paa: v.array(v.string()), features: v.array(v.string()), fetchedAt: v.number(),
}).index("by_key", ["keyword", "locationCode", "language"]),

siteKeywords: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  keyword: v.string(), source: v.union(v.literal("profile_seed"), v.literal("llm_seed"), v.literal("gsc"),
                                      v.literal("competitor"), v.literal("expansion")),
  relevance: v.optional(v.number()),        // 0–1
  intent: v.optional(v.string()), funnel: v.optional(v.string()),
  clusterId: v.optional(v.id("clusters")), excluded: v.boolean(), excludeReason: v.optional(v.string()),
  runId: v.id("seoRuns"),
}).index("by_site_keyword", ["siteId", "keyword"]).index("by_site_cluster", ["siteId", "clusterId"]),

clusters: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  name: v.string(), primaryKeyword: v.string(), keywords: v.array(v.string()),  // ≤ 50
  inputs: v.object({ volume: v.number(), kd: v.number(), trafficPotential: v.number(),
                     relevance: v.number(), intentValue: v.number(), winnability: v.number(), freshness: v.number() }),
  score: v.number(), pillar: v.optional(v.string()),
  coveredByUrl: v.optional(v.string()),     // existing page already targeting it
  runId: v.id("seoRuns"), status: v.union(v.literal("active"), v.literal("used"), v.literal("archived")),
}).index("by_site_score", ["siteId", "score"]).index("by_site_status", ["siteId", "status"]),

gscQueryAgg: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  page: v.string(), query: v.string(), window: v.union(v.literal("28d"), v.literal("90d"), v.literal("prev90d")),
  clicks: v.number(), impressions: v.number(), ctr: v.number(), position: v.number(), asOf: v.string(),
}).index("by_site_window_query", ["siteId", "window", "query"]).index("by_site_window_page", ["siteId", "window", "page"]),

gscPageDaily: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  page: v.string(), date: v.string(), clicks: v.number(), impressions: v.number(), position: v.number(),
}).index("by_site_page_date", ["siteId", "page", "date"]),

gscSignals: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"),
  type: v.union(v.literal("striking_distance"), v.literal("low_ctr"), v.literal("cannibalisation"),
                v.literal("unserved_demand"), v.literal("decay")),
  query: v.optional(v.string()), pages: v.array(v.string()), metrics: v.any(),
  status: v.union(v.literal("open"), v.literal("actioned"), v.literal("dismissed")),
  detectedAt: v.number(),
}).index("by_site_type_status", ["siteId", "type", "status"]),
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `seo.workflow.searchIntelligence` | workflow | gsc sync (if connected) → seeds → expansion → metrics → filter → site strength → SERP shortlist → cluster → score → mark run complete → notify M08 |
| `seo.gsc.backfill` | internalAction (seoPool) | 16 months, dims `query,page`, 25k rows/page, aggregated into 28d windows |
| `seo.gsc.syncSite` / `syncAll` | internalAction / cron | last 3 finalised days (`endDate = today−3`); update `28d`, `90d`, `prev90d` aggregates + `gscPageDaily`; then `signals.detect` |
| `seo.gsc.client` | lib | token refresh via stored refresh token (decrypt in action), Search Analytics `query`, URL Inspection |
| `seo.signals.detect` | internalMutation | rules from architecture §6.2 → upsert `gscSignals` |
| `seo.seeds.build` | internalAction | profile offerings × locations × modifiers; GSC top + striking queries; competitor `ranked_keywords` (pos ≤ 20); M01 `keyword_seeds` (Sonnet) |
| `seo.dfs.client` | lib | DataForSEO REST (Basic auth), endpoints below; writes through `keywordCache` / `serpSnapshots` (TTL 30 d / 14 d) |
| `seo.expand.run` | internalAction (seoPool) | `keyword_ideas`, `related_keywords`, `keyword_suggestions` per seed (dedupe; cap `seo.maxKeywords` 3000) |
| `seo.metrics.run` | internalAction | `bulk_keyword_difficulty`, `search_intent`, Google Ads `search_volume` for the shortlist (cache first) |
| `seo.filter.run` | internalAction | rules (brand competitor terms, wrong geo, min volume) + M01 `keyword_relevance` (Haiku, batches of 200, batch mode) |
| `seo.strength.estimate` | internalAction | `ranked_keywords` for the client domain (or GSC) → 75th-percentile KD of top-10 keywords = `kdCeiling`; new sites default `seo.defaultKdCeiling` (20) |
| `seo.cluster.run` | internalAction | SERP for the shortlist (≤ `seo.serpShortlist` 300) → SERP-overlap clustering (≥ 3 shared top-10 URLs) → leftovers by embedding cosine ≥ 0.85 → M01 `cluster_name` |
| `seo.score.run` | internalMutation | opportunity formula (below), weights from settings; marks `coveredByUrl` via inventory similarity + GSC |
| `seo.competitors.derive` | internalAction | most frequent top-10 domains minus the directory blocklist → `competitors` (source `derived`) |
| `seo.public.clusters` / `signals` | orgQuery / staffQuery | UI |

### DataForSEO endpoints used

| Purpose | Endpoint |
| --- | --- |
| Ideas / related / suggestions | `/v3/dataforseo_labs/google/keyword_ideas/live`, `/related_keywords/live`, `/keyword_suggestions/live` |
| Difficulty | `/v3/dataforseo_labs/google/bulk_keyword_difficulty/live` |
| Intent | `/v3/dataforseo_labs/google/search_intent/live` |
| Site / competitor rankings | `/v3/dataforseo_labs/google/ranked_keywords/live` |
| Volume (exact list) | `/v3/keywords_data/google_ads/search_volume/live` |
| SERP | `/v3/serp/google/organic/live/advanced` |

Verify the exact endpoint paths and fields against the current DataForSEO docs when implementing.

### Opportunity score

```
trafficPotential = Σ_kw volume(kw) × ctrAt(realisticPosition)      // ctr curve in settings, refined by site GSC
winnability      = kd <= kdCeiling ? 1 : max(0, 1 - (kd - kdCeiling)/25)
intentValue      = { transactional: 1.0, commercial: 0.8, informational: 0.5, navigational: 0.1 }
freshness        = 1.2 if cluster contains striking_distance / unserved_demand query else 1.0
raw   = trafficPotential × relevance × intentValue × winnability × freshness
score = 100 × raw / max(raw over site's clusters)
```

## External services & env vars

`DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` · Google APIs via the M03 OAuth credentials.

## Settings

`seo.maxKeywords`, `seo.minVolume` (local 10 / national 50), `seo.serpShortlist`, `seo.defaultKdCeiling`, `seo.ctrCurve`, `seo.intentWeights`, `seo.keywordCacheTtlDays` (30), `seo.serpCacheTtlDays` (14), `seo.directoryBlocklist`

## Acceptance criteria

- [ ] Site without GSC: run completes on DataForSEO only, producing ≥ 15 scored clusters for a typical local business.
- [ ] Site with GSC: striking-distance and unserved-demand queries show up as signals and boost their clusters.
- [ ] A second site in the same city/industry reuses `keywordCache` (≥ 50% cache hits, visible in run stats).
- [ ] Run cost is recorded in `seoRuns.costUsd`.
- [ ] Cannibalisation signal fires on a fixture with 2 pages splitting one query.

## Task checklist

- [ ] **M07.1** Tables + run workflow skeleton
- [ ] **M07.2** DataForSEO client with cache-through + cost tracking
- [ ] **M07.3** GSC client, backfill, daily sync, aggregates
- [ ] **M07.4** Signals detection
- [ ] **M07.5** Seed builder (profile, GSC, competitors, LLM)
- [ ] **M07.6** Expansion + metrics + filter
- [ ] **M07.7** Site strength estimate
- [ ] **M07.8** SERP-overlap clustering + embedding fallback + naming
- [ ] **M07.9** Scoring + coverage detection
- [ ] **M07.10** Competitor derivation
- [ ] **M07.11** Admin/portal "Opportunities" view
