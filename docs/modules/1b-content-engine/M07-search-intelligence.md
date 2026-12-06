# M07: Search Intelligence

**Purpose:** produce the scored opportunity set for each site (keyword clusters it can realistically win) from the client's Google Search Console data plus DataForSEO market data. It also derives GSC signals: striking distance, low CTR, cannibalisation, unserved demand and decay.

**Depends on:** M00, M03 (GSC integration, locale, competitors), M06 (profile, inventory), M01, M02. **Used by:** M08 (clusters, signals), M09 (SERP snapshots), M17 (GSC data).

**Architecture ref:** [architecture.md §6](../../architecture/architecture.md)

---

## Tables

Built in M07.1 ([convex/seo/schema.ts](../../../convex/seo/schema.ts)): `seoRuns`, `keywordCache`, `serpSnapshots`, `siteKeywords`, `clusters`. Differences from the sketch below: `seoRuns` also has `trigger` (`onboarding | monthly | manual`), a `cancelled` status, `lastError` and `startedBy`, and `stats` is a record of numbers. `seoRuns.kdCeiling` (M07.7), `siteKeywords.serpUrls`, `clusters.method` and index `clusters.by_site_run` (M07.8) were added later; `clusters.inputs` and `score` are optional until scoring sets them. The GSC tables come with M07.3/M07.4 (phase 2).

Runs start with `startSearchIntelligence` ([seo/start.ts](../../../convex/seo/start.ts)): on the owner’s first profile confirm (M06 `confirmProfile`), and by staff with `npx convex run seo/internal:startForSite '{"siteId":"…"}'`. The monthly cron comes with the stages that do the work. Stages report counts and cost through `seo.internal.recordStage`; the portal reads `seo.public.runStatus`, staff `seo.public.staffRunStatus` (with cost).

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
| `seo.score.run` | internalAction (+ mutations) | opportunity formula (below), weights from settings; marks `coveredByUrl` via the site's own SERP rankings + inventory similarity (GSC with M07.3). An action because inventory similarity needs vector search |
| `seo.competitors.derive` | internalMutation | most frequent top-10 domains minus the directory blocklist → `competitors` (source `derived`). A mutation: it reads the SERPs already saved on the run's keywords, no API calls |
| `seo.public.clusters` / `clusterKeywords` | orgQuery | Opportunities view (M07.11): the scored set, a cluster’s keywords |
| `seo.public.staffClusters` / `staffClusterKeywords` | staffQuery | the same with score inputs, method, relevance and source |
| `seo.public.signals` | orgQuery / staffQuery | GSC signals (M07.4) |

### DataForSEO endpoints used

| Purpose | Endpoint |
| --- | --- |
| Ideas / related / suggestions | `/v3/dataforseo_labs/google/keyword_ideas/live`, `/related_keywords/live`, `/keyword_suggestions/live` |
| Difficulty | `/v3/dataforseo_labs/google/bulk_keyword_difficulty/live` |
| Intent | `/v3/dataforseo_labs/google/search_intent/live` |
| Site / competitor rankings | `/v3/dataforseo_labs/google/ranked_keywords/live` |
| Volume (exact list) | `/v3/keywords_data/google_ads/search_volume/live` |
| SERP | `/v3/serp/google/organic/live/advanced` |

Built in M07.2 and checked against the docs and live calls (Dec 2026):

- **Client** ([seo/clients/dataforseo.ts](../../../convex/seo/clients/dataforseo.ts)): one function per endpoint above plus `keyword_suggestions`, each returning normalised rows and `costUsd` (the response's `cost`). Task status codes map to app errors: 40100/40104 → `VENDOR_AUTH`, 40200/40210 → `INSUFFICIENT_CREDITS`, 40202/40209 → `VENDOR_RATE_LIMIT`, 5xxxx → retryable `VENDOR_ERROR`; 40102 "no results" is an empty answer. `search_intent` takes no location. Google Ads `search_volume` allows 12 requests a minute per account.
- **SERP**: sent with `resolve_goto_urls` (else Google's `google.com/goto` redirect links come back instead of real URLs) and `resolve_poisoned_results` (repairs scrambled results; doubles the price to about $0.004). Results still on google.com are dropped.
- **Cache-through** ([seo/dfs.ts](../../../convex/seo/dfs.ts)): `keywordMetrics` (fetches only the fields no fresh cache row has), `serpSnapshot`, `storeKeywords` (write-through for expansion results), `recordSpend`. Given `run`, they add cost and `dfsCalls`, `keywordCacheHits/Misses`, `serpFetched`, `serpCacheHits` to the seoRun. `keywordCache.volume` is optional; a keyword with no Google Ads volume is stored as 0, one with no KD or intent is listed in `keywordCache.noData`, so neither is asked for again until the row expires. A fresh row keeps its `fetchedAt` when fields are added.
- **Operator**: `npx convex run seo/dfs:probe '{"keywords":["…"],"countryCode":"IN","language":"en","serp":true}'` tries the client on the deployment; `seo/dfs:forgetSerp` drops a cached SERP.
- Expansion calls (ideas / related / suggestions) are not cached per seed: they are few (see below), and the keywords they return are written through to `keywordCache`, so a second site in the same market gets its metrics from the cache.

### Seeds (built in M07.5)

[seo/seeds.ts](../../../convex/seo/seeds.ts), step `seeds` of the run. Saved to `siteKeywords` (one row per site and keyword; a later run moves the row to itself and clears `excluded`). In priority order, capped at `seo.maxSeeds` (300):

1. `profile_seed`: the confirmed profile's offering names, as written.
2. `llm_seed`: M01 `keyword_seeds` (Sonnet, prompt v2) returns each offering's **head terms**, the 1–4 word names people actually search (an offering called "AI receptionists and voice agents" → "ai receptionist", "ai voice agent"), and 30–60 question/problem phrases from the audiences and content pillars. Head terms get the modifiers: "cost" (not for "free …"), "best", and for local businesses (1–5 cities in the profile) "<city>", "near me", "best … in <city>". Offering names don't get modifiers, because they are often marketing phrases ("best crm and data sync"). Content pillars aren't seeds themselves.
3. `competitor`: each active competitor's top-20 rankings (`ranked_keywords`, owner-entered first, at most `seo.seedCompetitors` 5 × `seo.competitorSeedLimit` 100), minus keywords containing the competitor's brand. Their metrics go into `keywordCache` for free.

If the LLM fails for good (budget, kill switch, bad output), the run continues: the offering names get the modifiers instead, and `stats.llmSeedsFailed` is 1. A competitor DataForSEO rejects is skipped (`stats.competitorsFailed`); auth, credit and config errors fail the run. Stats: `seeds`, `seedsProfile`, `seedsLlm`, `seedsCompetitor`. On the dev site (13 offerings, no competitors) a run made 179 seeds for $0.02.

### Expansion, metrics and filter (built in M07.6)

[seo/expand.ts](../../../convex/seo/expand.ts) and [seo/filter.ts](../../../convex/seo/filter.ts), steps `expansion`, `metrics`, `filter`. The run's keywords live in `siteKeywords` (index `by_run`), each with a snapshot of its metrics (`volume`, `kd`, `cpc`, `intent`, `funnel`), so later stages never depend on the global cache (Sandbox mode skips it).

- **Expansion**, built to keep paid calls few:
  1. Seed volumes first (Google Ads, cache first; one call per 1000 seeds).
  2. `keyword_ideas` for all seeds, 200 per call, `seo.ideasLimit` (1000) results.
  3. `related_keywords` (depth 2) and `keyword_suggestions` only for the `seo.expandSeeds` (20) highest-volume seeds, `seo.expandLimit` (100) results each.
  4. New keywords are saved as `expansion`, highest volume first, up to `seo.maxKeywords` (3000) including the seeds.
  A call DataForSEO rejects is skipped (`stats.expandFailed`); auth, credit and config errors fail the run.
- **Metrics:** only keywords missing volume, KD or intent go to `keywordMetrics` (cache first). Expansion results usually come with all three from Labs. `funnel` follows intent: informational → tofu, commercial → mofu, transactional/navigational → bofu.
- **Filter:** rules first, then M01 `keyword_relevance` (Haiku, prompt v1) on the survivors in batches of `seo.relevanceBatch` (200), 4 in parallel. Verdicts (`excludeReason`):
  - `competitor_brand`: competitor domains and the profile's `competitorsNamed`
  - `own_brand`
  - `low_volume`: below `seo.minVolumeLocal` (10) for local businesses, else `seo.minVolumeNational` (50)
  - `not_relevant`: below `seo.minRelevance` (0.5); wrong places and other industries land here, since there is no place-name rule
  - `not_judged`: the model skipped the keyword
  If the model is unavailable for good, the rules' verdict stands (`stats.relevanceFailed`). A run where nothing is kept still completes (Sandbox runs do).
- **Stats:** `candidates`, `expandedSeeds`, `keywords`, `metricsFetched`, `kept`, `excludedCompetitorBrand/OwnBrand/LowVolume/NotRelevant/NotJudged`, `relevanceCalls`.
- **Estimated DataForSEO cost of a first real run** (~200 seeds), at Dec 2026 prices: seed volumes $0.08 + ideas $0.11 + 40 related/suggestions calls about $0.80 + KD/intent gaps about $0.10, so about $1.1. Haiku relevance is about $0.2. A repeat run in the same market costs less because the metrics come from the cache.

### Site strength (built in M07.7)

[seo/strength.ts](../../../convex/seo/strength.ts), step `strength` of the run, after the filter. Sets `seoRuns.kdCeiling`, which scoring (M07.9) uses for winnability; staff see it in `staffRunStatus`.

- One `ranked_keywords` call for the site's own domain: top-10 positions only, highest volume first, up to `seo.strengthRankedLimit` (500). The rankings' Labs metrics go into `keywordCache`.
- `kdCeiling` = 75th-percentile KD (linear interpolation, rounded) of those rankings that have a KD.
- Fewer than `seo.strengthMinKeywords` (10) such rankings (new sites, Sandbox) → `seo.defaultKdCeiling` (20). The default is also a floor: a site ranking only for very easy terms is not judged weaker than a new one.
- A call DataForSEO rejects falls back to the default (`stats.strengthFailed`); auth, credit and config errors fail the run.
- Stats: `strengthRanked`, `strengthSample` (rankings with a KD), `strengthDefault` (1 when the default was used). The ceiling is not a stat, because stats add up when a step is retried.
- GSC as the second source (the spec's "or GSC") waits for M07.3.

### Clustering (built in M07.8)

[seo/cluster.ts](../../../convex/seo/cluster.ts), stage `clustering`, after strength. Two kinds of workflow step:

- **`fetchSerps`**: Google's top 10 (`serpSnapshot`, cache first) for the shortlist, the `seo.serpShortlist` (300) kept keywords with the highest volume × relevance. Each keyword's normalised top-10 URLs (host without www, path, no query) are saved on its row as `siteKeywords.serpUrls` (`[]` when DataForSEO had nothing or rejected the call, `stats.serpFailed`), so clustering never reads the global cache. A step stops starting calls after 4 minutes; the workflow repeats it (up to 30 times) until none are left. Auth, credit and config errors fail the run.
- **`run`**:
  1. **SERP overlap.** Keywords with SERP data, in priority order. Each keyword not yet placed starts a cluster (its hub); later keywords sharing ≥ `seo.serpOverlapMin` (3) top-10 URLs with the hub join it. Comparing with the hub only keeps clusters from chaining (A~B and B~C while A and C share nothing). A keyword that matches no hub is a one-keyword cluster.
  2. **Embedding fallback.** Kept keywords without SERP data, the `seo.embedClusterMax` (1000) highest-priority ones, are embedded (`brain.embeddingModel`) with the clusters' hubs. Each joins the cluster whose hub is most similar with cosine ≥ `seo.embedClusterMin` (0.85), or starts a new one (`method: "embedding"`). The rest stay unclustered (`stats.unclustered`), as do all of them if embedding fails (`stats.embedFailed`).
  3. **Names.** Clusters of 2+ keywords go to M01 `cluster_name` (Haiku, prompt v1), `seo.clusterNameBatch` (40) per call, 15 keywords each with volume and intent. It returns a 2–6 word topic name and the primary keyword; a primary that isn't in the cluster is ignored. One-keyword clusters are named after their keyword. If the model is unavailable for good, the hub names the cluster (`stats.namingFailed`).
  4. **Saved** as `clusters` rows of the run (`status: "active"`, keywords highest volume first, ≤ `seo.clusterMaxKeywords` (50)), with each keyword's `clusterId`. A retried step deletes the run's clusters first. `inputs` and `score` stay empty until scoring (M07.9), which then archives the previous run's active clusters.
- **Stats:** `serpShortlist`, `serpFetched`, `serpCacheHits`, `serpFailed`, `clusteredBySerp`, `clusteredByEmbedding`, `unclustered`, `clusters`, `clustersMulti`, `namingCalls`.
- **Cost of a real run:** about 300 SERPs at $0.004 (≈ $1.20 on a cold cache, less when the 14-day cache has them), a few cents of embeddings and Haiku naming.
- A keyword that moves to a new run (seeds) loses its old `serpUrls` and `clusterId`.

### Opportunity score

```
trafficPotential = Σ_kw volume(kw) × ctrAt(realisticPosition)      // ctr curve in settings, refined by site GSC
winnability      = kd <= kdCeiling ? 1 : max(0, 1 - (kd - kdCeiling)/25)
intentValue      = { transactional: 1.0, commercial: 0.8, informational: 0.5, navigational: 0.1 }
freshness        = 1.2 if cluster contains striking_distance / unserved_demand query else 1.0
raw   = trafficPotential × relevance × intentValue × winnability × freshness
score = 100 × raw / max(raw over site's clusters)
```

#### As built (M07.9)

[seo/score.ts](../../../convex/seo/score.ts), stage `scoring`, the run's last stage. Per cluster, from its keywords' snapshot in `siteKeywords`; the raw inputs go in `clusters.inputs`:

- `volume`: Σ volume. `trafficPotential`: Σ volume × `ctrAt(seo.realisticPosition)` (4) on `seo.ctrCurve` (position → CTR, desktop averages: 0.28, 0.15, 0.10, 0.07, 0.05 … 0.018 at 10; past the last position, its value). One assumed position for every keyword until GSC (M07.3) and CTR learning (M17.7) give real ones.
- `kd`: the primary keyword's KD, else the volume-weighted KD of the others, else the run's `kdCeiling` (unknown difficulty is usually the easy long tail).
- `relevance`: volume-weighted mean (unscored counts as 1). `intentValue`: `seo.intentWeights` for the primary keyword's intent, `unknown` (0.5) when there is none.
- `winnability`: falls off over `seo.winnabilityFalloff` (25) above the run's `kdCeiling` (else `seo.defaultKdCeiling`). `freshness`: 1 until GSC signals exist (M07.4).
- `score`: 100 × raw / the run's best raw, one decimal; 0 for every cluster when the best is 0.

**Coverage** (`coveredByUrl`), for the `seo.coverageCheckMax` (300) highest-raw clusters: the site's own page in a member keyword's saved top 10 (free; host with or without www), else the closest inventory post with similarity ≥ `seo.coverageMinSimilarity` (0.75, the line architecture §6.2 uses for unserved demand). The cluster text ("name: primary keyword") is embedded as a query with the site's active embedding model; sites without inventory make no call. A covered cluster keeps its score: M08 chooses between a refresh and a new post. If embedding fails for good, coverage stays SERP-only (`stats.coverageFailed`).

Then the site's `active` clusters from earlier runs are `archived` (`used` ones stay), so readers see one scored set. Re-running the step recomputes everything. Stats: `clustersScored`, `clustersArchived`, `coverageChecked`, `coveredBySerp`, `coveredByInventory`.

### Competitor derivation (built in M07.10)

[seo/competitors.ts](../../../convex/seo/competitors.ts), stage `competitors`, after scoring. No API calls: it counts the domains (hosts without www) in the shortlisted keywords' saved top 10s, once per keyword.

- Only for sites whose owner named no active competitor (architecture §6.4); otherwise `stats.competitorsSkipped` is 1.
- A domain qualifies with ≥ `seo.competitorMinKeywords` (3) keywords and is not the site or its subdomains, a gov/edu/ac/mil/nic site, or on `seo.directoryBlocklist`: a comma-separated string (settings can't hold arrays) where an entry with a dot is a domain and its subdomains (`x.com`, `nih.gov`) and one without is a brand on any TLD (`amazon` covers amazon.in, `linkedin` covers in.linkedin.com). The default lists directories, marketplaces, review and job sites, social networks, big media and health portals, and site builders.
- Ranked by keyword count, then total volume; added as `derived` (active) until the site has `seo.derivedCompetitors` (5) active derived ones, within M03's 20 active. A domain the site already has in any state is never added, so one the owner removed (deactivated) stays removed, and earlier derived ones stay until the owner removes them.
- The owner sees them in the competitors list (M03); the next run's seeds use them. `stats.competitorsDerived`.

### Opportunities view (built in M07.11)

[seo/public.ts](../../../convex/seo/public.ts) and [components/seo/Opportunities.tsx](../../../components/seo/Opportunities.tsx).

- **What is shown:** the site’s current scored set (`currentScoredSet` in [seo/clusters.ts](../../../convex/seo/clusters.ts), also read by topic planning), the active or used clusters with a score from one run. Scoring writes the new run’s scores before it archives the old set, so while a run is going this is the newest *completed* run’s set (without one, the newest run’s). Best score first, then volume; `limit` default 100, at most 500, and `total`/`covered` counts.
- **Portal** (`/sites/<id>/opportunities`, linked from the site page once it is live): the run’s progress while one is going, then a table of topics with the main keyword and keyword count, monthly searches, difficulty, reach, score bar and coverage (“Covered” links the site’s page, else “New topic”). Reach comes from winnability: 1 is *Within reach*, above 0 *Stretch*, 0 *Hard*. A row opens to its keywords (searches, difficulty, intent in plain words). Owners don’t see cost or score inputs.
- **Admin site page:** the latest run (trigger, status, stage, cost, KD ceiling, all stats) and the same table with traffic potential, relevance · intent · winnability (· freshness) and whether the cluster formed by SERP or embedding; keyword rows add relevance, source and whether the SERP was fetched.
- Read-only: runs still start on the first profile confirm or with `seo/internal:startForSite`. Signals join the view with M07.4.

## External services & env vars

`DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` · Google APIs via the M03 OAuth credentials.

`DATAFORSEO_SANDBOX=true` (development only) sends every DataForSEO call to the free Sandbox (`sandbox.dataforseo.com`): same format, dummy data, $0. In that mode `keywordCache` and `serpSnapshots` are neither read nor written, so dummy data never reaches the shared tables. Set on the dev deployment since Dec 2026; remove it (`npx convex env remove DATAFORSEO_SANDBOX`) for a real run.

## Settings

`seo.maxKeywords`, `seo.minVolume` (local 10 / national 50), `seo.serpShortlist`, `seo.defaultKdCeiling` (20), `seo.strengthMinKeywords` (10), `seo.strengthRankedLimit` (500), `seo.serpShortlist` (300), `seo.serpOverlapMin` (3), `seo.embedClusterMin` (0.85), `seo.embedClusterMax` (1000), `seo.clusterMaxKeywords` (50), `seo.clusterNameBatch` (40), `seo.realisticPosition` (4), `seo.winnabilityFalloff` (25), `seo.coverageCheckMax` (300), `seo.coverageMinSimilarity` (0.75), `seo.derivedCompetitors` (5), `seo.competitorMinKeywords` (3), `seo.ctrCurve`, `seo.intentWeights`, `seo.keywordCacheTtlDays` (30), `seo.serpCacheTtlDays` (14), `seo.directoryBlocklist`

## Acceptance criteria

- [ ] Site without GSC: run completes on DataForSEO only, producing ≥ 15 scored clusters for a typical local business.
- [ ] Site with GSC: striking-distance and unserved-demand queries show up as signals and boost their clusters.
- [ ] A second site in the same city/industry reuses `keywordCache` (≥ 50% cache hits, visible in run stats).
- [ ] Run cost is recorded in `seoRuns.costUsd`.
- [ ] Cannibalisation signal fires on a fixture with 2 pages splitting one query.

## Task checklist

- [x] **M07.1** Tables + run workflow skeleton
- [x] **M07.2** DataForSEO client with cache-through + cost tracking
- [ ] **M07.3** GSC client, backfill, daily sync, aggregates
- [ ] **M07.4** Signals detection
- [x] **M07.5** Seed builder (profile, GSC, competitors, LLM)
- [x] **M07.6** Expansion + metrics + filter
- [x] **M07.7** Site strength estimate
- [x] **M07.8** SERP-overlap clustering + embedding fallback + naming
- [x] **M07.9** Scoring + coverage detection
- [x] **M07.10** Competitor derivation
- [x] **M07.11** Admin/portal "Opportunities" view
