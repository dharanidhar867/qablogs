# M04: Website Ingestion

**Status: built**, including M04.10 (refresh mode + weekly cron; the brain side of a refresh is M06.10, also built). This spec describes the code as implemented. Live Firecrawl calls are unverified until `FIRECRAWL_API_KEY` is set; the client is tested against the v2 response shapes.

**Purpose:** turn a website into clean, normalised Markdown sources with metadata, using the cheapest fetch method that works for each site. Includes weekly change detection (M04.10).

**Depends on:** M00 (safeFetch, markdown), M03 (site), M01 (URL classification), M02 (pools, limits, workflow, fan-out). **Used by:** M06 (consumes sources), M09 (`fetchWithRouter` for competitor pages), M17 (refresh).

**Architecture ref:** [architecture.md §4.1–4.7](../../architecture/architecture.md)

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/ingestion/schema.ts` | `crawlRuns`, `siteCrawlProfile`, `sources` (shared with M05) |
| `convex/ingestion/web/parsers.ts` | pure: `parseRobots`, `parseSitemap`, `parseFeed`, `findFeedLinks`, `detectPlatform`, `looksLikeEmptySpa` |
| `convex/ingestion/web/classify.ts` | pure: `PAGE_TYPES`, `classifyByRules`, `planSelection`, `assessQuality`, `shouldEscalate` |
| `convex/ingestion/web/urls.ts` | pure: `sitePageUrl`, `isSameSite`, `pathDepth`, `botToken` |
| `convex/lib/node/htmlExtract.ts` | `extractPage` (linkedom + Readability + turndown/GFM), `extractFragment`, `detectLanguage` (franc), `contentHashOf` |
| `convex/ingestion/web/clients/firecrawl.ts` | Firecrawl v2 `firecrawlScrape`, `firecrawlMap` |
| `convex/ingestion/web/polite.ts` | `politeFetch`: robots → per-domain token → safeFetch (the only way ingestion hits a client site) |
| `convex/ingestion/web/router.ts` | `fetchTier1`, `fetchRendered` (tier 2/3), **`fetchWithRouter`** (inline router for M09) |
| `convex/ingestion/web/preflight.ts` · `discovery.ts` · `stages.ts` · `fetch.ts` | the workflow's actions |
| `convex/ingestion/web/workflow.ts` | **`siteIngestion`** |
| `convex/ingestion/web/start.ts` | `startSiteIngestion` (called by `sites.public.startIngestion`), `latestCrawlRun` |
| `convex/ingestion/web/refresh.ts` | M04.10: `startAll` (weekly cron) and `startForSite` (refresh one active site) |
| `convex/ingestion/web/internal.ts` | context queries, batch upserts, selection writes, `enqueueFetches`, `recordTier1` (domain memo), `escalate`, `saveFetched`, `finishRun`, `onIngestionComplete`, `cleanupRawHtml` |
| `convex/ingestion/web/public.ts` | `runStatus`, `sources`, `markdownUrl` (portal) + `staffRunStatus`, `staffSources`, `staffMarkdownUrl` |
| `convex/ingestion/web/diagnose.ts` | operator tool: tier 1 on one URL, nothing saved |
| `convex/ai/prompts/urlClassify.ts` | M01 task `url_classify` (≤ 200 URLs per call) |
| `components/sites/SiteDetail.tsx`, `SourcesList.tsx`, `AdminSiteDetail.tsx` | portal start + live progress + "Pages we read"; admin source browser (`/admin/sites/[id]`) |

## Tables

```ts
crawlRuns:        { orgId, siteId, mode: initial|refresh, status: running|completed|failed|cancelled,
                    stats { discovered, selected, fetched, failed, tier2, tier3, unchanged, added?, changed?, removed? },
                    discoveryMethods?[], workflowId?, lastError?, startedBy?, startedAt, endedAt? }   // by_site_started
siteCrawlProfile: { orgId, siteId, origin, robotsTxt?, crawlDelaySec?, sitemapUrls[], feedUrls[], platform,
                    wpRestApi, renderRequired, blocked, tier1Failures, tier1Attempts, updatedAt }   // by_site
sources:          spec fields + pageTypeBy (rule|llm|wordpress|shopify|feed|default), skipReason
                  (budget|excluded_type|robots|inventory_only|removed), discoveredVia, discoveredTitle,
                  wp {type, id}, quality {textChars, textHtmlRatio, reasons[]}, rawHtmlExpiresAt,
                  crawlRunId, lastSeenAt (discovery last listed the URL),
                  refreshOutcome (new|changed|unchanged|removed|error, from the latest run),
                  docMeta (M05), createdAt, updatedAt
                  // by_site_status, by_site_url, by_site_type, by_site_run, by_rawHtmlExpiresAt
```

**Changed from the original spec:**
- `crawlRuns` has no `stage` / `progress` / `pending`. Stage and progress live in M02's `workflowRuns` (entity `crawlRuns/<id>`), and the completion counter is M02's `fanOuts` row.
- Markdown always goes to file storage (no inline copy).

## Contracts

```ts
type FetchResult = { tier: 1|2|3; ok; status; finalUrl; html?; markdown; title?; meta?; links[];
                     quality: { textChars, textHtmlRatio, reasons[] }; extracted?; headers?; escalate };
fetchWithRouter(ctx, url, { pageType?, forceTier?, allowTier3?, rps?, robotsTxt? }): Promise<FetchResult>
```

## Process (siteIngestion)

1. **Start:** `sites.public.startIngestion` (owner). Needs an `ok` URL check and no open domain review. It runs from `onboarding`, or from `ingest_failed` to retry. Site → `ingesting`, a crawl run is created, and the workflow starts through M02 `startWorkflow`.
2. **Preflight** (`preflight.run`):
   - Reads robots.txt: 2xx → rules; 4xx → none; 5xx → retry.
   - Fetches the homepage: final origin, platform (signals table) and feeds.
   - Probes `/wp-json/` only if the page looks like WordPress.
   - Sets `renderRequired` for an empty SPA shell.
3. **Discovery** (`discovery.run`, 7-minute budget):
   - Sitemaps: every robots-listed one, then the first default location that works (`/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`, `/sitemap.xml.gz`). Indexes are followed ≤ 3 deep and ≤ 50 children; `.gz` files are unzipped.
   - Shortcuts: WordPress REST lists (`pages`, `posts`; titles, dates, ids) and Shopify `collections.json` / `products.json`.
   - RSS/Atom feeds.
   - **Fallbacks only when none of those found anything** (fewer than 3 URLs): Firecrawl map, then our own breadth-first crawl (depth 3, ≤ `crawl.bfsMaxPages` fetched, ≤ 500 URLs).
   - URLs are normalised, kept to the site (`www.` either way) and drop non-HTML files. Rules classify them on the way in.
4. **Classify** (`stages.classifyUnknown`): URLs no rule matched go to M01 `url_classify`, 200 per call, up to `crawl.llmClassifyMax`. Titles are wrapped as untrusted. With no LLM available (kill switch, key, budget) they become `other`; the run doesn't fail.
5. **Select** (`stages.select`, budget `crawl.pageBudget`):
   - Priority order:
     1. Already-fetched pages (a retry keeps its work)
     2. home, about, pricing, faq, team, **contact**
     3. service, category, location
     4. case studies, testimonials
     5. the `crawl.blogPostsWithBody` (50) newest posts; older ones are `skipped: inventory_only`, with their title kept for M06
     6. products, sampled evenly
     7. anything else, shallowest first
   - Always skipped: tag/archive, pagination, utility (cart, account, search, feeds), legal, blog index, and robots-disallowed URLs.
6. **Fetch** (`internal.enqueueFetches` → M02 `fanOut`):
   - **One `crawlPool` job per page, started one per rate-limit period** (`staggerMs` = 1/`crawl.perDomainRps` or the Crawl-delay). A site's jobs arrive at the polite pace instead of holding pool slots while they wait. `takeToken` still guarantees ≤ 1 req/s per domain.
   - The job (`fetch.page`) checks robots first, then picks a path:
     - WordPress REST source → body from `/wp-json/wp/v2/{type}s/{id}` (no scraping, never tier 2)
     - `renderRequired` → straight to Firecrawl
     - otherwise tier 1: Readability → quality test
   - **Escalation:** the job hands the page to a `pageRendered` job in **`firecrawlPool`** inside the same fan-out (M02 `extendFanOut`), so Firecrawl concurrency stays capped by its pool. Tier 3 (enhanced proxy) only runs with `crawl.tier3Enabled`.
   - **Without `FIRECRAWL_API_KEY`**, a thin tier-1 page with some text is kept, with its quality reasons recorded; otherwise it's `fetch_failed`.
   - Saved for each page: Markdown + raw HTML in storage (raw HTML kept `crawl.rawHtmlRetentionDays`; daily cron), title/meta/h1/headings/word count/language (franc)/published date/canonical, same-origin links (≤ 300), `contentHash`, etag / last-modified.
7. **Finish:**
   - Counts are written to `crawlRuns.stats`.
   - The run **fails** if nothing was read, or if more than 50% of attempted pages failed. Partial results are kept. An initial run sets the site to `ingest_failed`.
   - On success the site **stays `ingesting`** until M06 drafts the profile (`→ brain_review`). The completion handler then starts M06's `brainBuild` workflow (built), which drafts the profile and moves the site to `brain_review`.

### Refresh mode (M04.10)

- **Start:** the weekly cron (Sun 01:00 UTC, `refresh.startAll`) spreads one `refresh.startForSite` per `active` site over an hour. A site is skipped while a run is going, or when its last refresh completed less than `crawl.refreshMinDays` (6) ago (`force: true` overrides). A refresh never changes the site's status (state-machines.md); a failed refresh only fails its `crawlRuns` row.
- **Same workflow, `mode: "refresh"`:** preflight, discovery, classify and select run as before, except that discovery **never calls Firecrawl map** (BFS is the only fallback). `lastmod` always takes this listing's value, even when it's missing. After discovery, `adoptHeldPages` adds every page we hold (`fetched`, `processed`, `stale`) that discovery didn't list. New URLs are selected within the page budget as usual.
- **Re-check of a held page** (a `page` job with `recheck: true`), cheapest signal first:
  1. Listed this run (`lastSeenAt ≥ run start`) with a `lastmod` no newer than `fetchedAt` → unchanged, **no request**.
  2. WordPress REST source → re-read through the API, then compare hashes.
  3. Conditional GET (`If-None-Match` / `If-Modified-Since`) → `304` unchanged; `404`/`410` → `skipped: removed`.
  4. Same `contentHash` → unchanged. The page keeps its status, so nothing is re-chunked or re-embedded, and the new files are discarded.
  5. Changed → saved, and the status becomes `fetched` (`refreshOutcome: changed`) for M06 to re-process.
- **Rendered pages** (site `renderRequired`, or this page needed tier 2 last time) can't be judged from tier 1. They are re-rendered through Firecrawl only when our copy is older than `crawl.renderRecheckDays` (28); otherwise the page counts as unchanged. So an unchanged site makes **0 Firecrawl calls** from week to week.
- **A failed re-check keeps the old content** (`refreshOutcome: error`, `lastError`) but counts as a failure. More than half failing fails the run, as for initial runs. Pages that drop out of the sitemap are only removed by a 404/410, never because the sitemap got shorter or discovery was cut short.
- **Stats:** `unchanged`, `added`, `changed` and `removed` are counted from each run's `refreshOutcome`.
- **Hand-off (built, M06.10):** `onIngestionComplete` starts `brainBuild { mode: "refresh", crawlRunId }` when the site is `active` (not while another run for the site is going). It removes the brain data of `removed` pages, re-processes `new` and `changed` ones (still `fetched`), rebuilds the inventory and applies the profile refresh rules.

### Quality test (tier 1 → escalate if any)

| Reason | Rule |
| --- | --- |
| `bot_challenge` | 403/429/503 with `cf-ray` / `cf-mitigated`, or a challenge title ("Just a moment", "Attention required", captcha…) |
| `http_<code>` | any other status ≥ 400 (404/410 never escalate) |
| `js_required` | empty mount node (`#root`, `#app`, `#__next`…) or noscript "enable JavaScript", with < 200 chars of text |
| `no_main_content` | Readability returned nothing |
| `thin_text` | < 200 chars on a content page type |
| `low_text_ratio` | text/HTML < 2% **and** < 2,000 chars of text. The extra guard is a change from the spec: modern pages with heavy inline scripts have low ratios but plenty of text. |

**Domain memo:** 3 escalations within the first 5 tier-1 pages, or ≥ 60% after that, mark the domain `renderRequired`; the remaining pages go straight to tier 2. The memo persists across runs.

## Settings

`crawl.pageBudget` (150), `crawl.maxDiscovery` (5000), `crawl.perDomainRps` (1), `crawl.tier3Enabled` (false), `crawl.rawHtmlRetentionDays` (30), `crawl.blogPostsWithBody` (50), `crawl.llmClassifyMax` (600), `crawl.bfsMaxPages` (100), `crawl.renderRecheckDays` (28), `crawl.refreshMinDays` (6).

The spec's per-plan budgets (growth/premium 400) need a plan-scope row per plan: `/admin/settings` → scope `plan`, id `growth`, key `crawl.pageBudget`, value `400`.

## External services & env vars

- **Firecrawl** `FIRECRAWL_API_KEY` (v2 API, Bearer). On the **Free plan** for now: `firecrawlGlobal` 10/min and `firecrawlPool` 2 at once (a 150-page JavaScript-only site takes about 15 minutes). On upgrading, raise both (Hobby: 100/min, 5; Standard: 500/min, 25) in `limits.ts` / `pools.ts`.
- Browserbase (optional, not used yet): `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`.
- `BOT_USER_AGENT`: its first token (e.g. `BlogEngineBot`) is the name robots.txt rules are matched against.

## Failure handling

- robots.txt disallows `/` for our bot → run fails `FETCH_BLOCKED` → site `ingest_failed`. The portal explains, and the owner can retry or (with M05) upload documents.
- More than 50% of attempted pages fail, or none is read → run `failed`; partial results are kept.
- A page job that hits a retryable error records `fetch_failed` and rethrows, so the pool retries; a later success overwrites the failure. Non-retryable errors stay failed.
- Cancel and restart go through `/admin/workflows` (M02). A cancel marks the run `cancelled` and the site `ingest_failed`, so the owner can retry.

## Operator tools

`npx convex run ingestion/web/diagnose:page '{"url":"https://…","pageType":"service"}'` runs tier 1 on one URL and reports its status, platform, title, language, word count, quality reasons, whether it would escalate, and a Markdown preview. Nothing is saved.

## Acceptance criteria

- [x] A WordPress site ingests via the REST API with zero tier-2 calls (end-to-end test with recorded responses). **Re-check on a real WordPress site.**
- [x] A client-side-rendered SPA is flagged `renderRequired` within the first 5 pages (at preflight for an empty shell; memo after 3 of 5 escalations otherwise). **Re-check on a real SPA with Firecrawl.**
- [x] A site without a sitemap discovers pages via Firecrawl map or BFS (BFS end-to-end test). **Re-check on a real site.**
- [ ] A refresh of an unchanged site makes 0 Firecrawl calls and 0 M06 re-embeds (M04.10). The ingestion side passes end to end (recorded responses: every page stays `processed` with the same files, and Firecrawl isn't called, rendered sites included). The brain side passes too (M06.10: an unchanged site's refresh brainBuild makes 0 embed or LLM calls). **Re-check on a real site.**
- [x] Never more than 1 request/sec per domain (`politeFetch` → `takeToken`; staggered jobs). robots.txt disallow is honoured for sitemap URLs (selection skips them, and `fetch.page` re-checks).
- [x] Portal shows live stage and progress (site page; `runStatus`).

## Tests

- `ingestion/web/rules.test.ts`: robots, sitemap index/urlset, RSS/Atom, feed links, platform fixtures, URL rule table (31 cases), selection order, quality cases.
- `ingestion/web/node.test.ts`: extraction (main content, tables, absolute links, hash stability), gzip sitemaps, Firecrawl client (request shape, error mapping, map objects).
- `ingestion/web/workflow.test.ts` (real workflow, pools and limiter; network mocked):
  - WordPress via REST with 0 Firecrawl calls
  - SPA → all pages through Firecrawl
  - robots blocks → `ingest_failed`
  - BFS without a sitemap
  - domain memo
  - access: only the owner starts; other orgs are refused
- Live (dev, Dec 2026, `diagnose:page`): a Next.js page extracts fully; a near-empty page is flagged thin.

## Task checklist

- [x] **M04.1** Tables + run status queries
- [x] **M04.2** Preflight (robots, platform detection, feeds)
- [x] **M04.3** Sitemap discovery + WP/Shopify/RSS shortcuts + Firecrawl map + BFS fallback
- [x] **M04.4** URL rule classifier + LLM classifier for unknowns
- [x] **M04.5** Selection with page budget
- [x] **M04.6** Tier 1 fetch + Readability/turndown + quality heuristics
- [x] **M04.7** Tier 2 Firecrawl client; tier 3 behind flag (live call pending the API key)
- [x] **M04.8** Router + domain memo
- [x] **M04.9** Workflow with fan-out and completion counter (+ `sites.public.startIngestion`)
- [x] **M04.10** Refresh mode (conditional GET, hash diff, removals) + weekly cron
- [x] **M04.11** Portal progress UI + admin source browser
