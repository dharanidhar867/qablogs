# Blog Automation Platform: Technical Architecture

Dec 4, 2026 · Companion to *Blog Automation Service: Business Model and Architecture*

**Scope:** this document covers the product engine, from the moment a client's website or documents come in to the moment a post is live and being measured. It does not cover getting users (marketing site, outreach, free tool). The ingestion pipeline described here is the same one the free tool will reuse later.

**Fixed choices:** Next.js (App Router, TypeScript) for every front end, Convex for the backend: database, functions, scheduling, file storage, vector search. Other services are added only where Convex can't do the job, and each one is named below with the reason it's there.

---

## 1. The flow: reviewed and finalised

### 1.1 Your flow, as given

1. Take a website or documents as input. Read the sitemap, scrape the site.
2. Build the business's "brain" (context) and a knowledge base (vector DB).
3. Choose AI models for each job.
4. Generate topics ahead of time (for example 2–3 weeks of titles at twice a week), using keyword research and Search Console data when available. Each topic carries its own context.
5. Generate the image.
6. Generate the blog.

### 1.2 What changes, and why

| Change | Why |
| --- | --- |
| **Add step 0: Onboarding and integrations** (cadence, Search Console, CMS, brand kit, competitors) | Search Console has to be connected **before** topic research, or the best data source is missing when topics are planned. The cadence decides how many topics to plan. |
| **Split "brain" into a Business Profile and a Knowledge Base, then add a human confirmation step** | The profile is small and structured, and goes into every prompt. The KB is large and retrieved by search. A wrong profile poisons every post, so the owner confirms it once. |
| **Model selection is not a step. It is a shared layer (the AI Gateway)** | Every step calls AI. Routing, cost logging, retries and caching belong in one place, not in step 3. |
| **Split "topics" into Search Intelligence then Topic Planning** | Research (data in) and planning (decisions out) run at different times. Research runs monthly. Planning tops up the backlog continuously. |
| **Add a Content Brief step between topic and draft** | The brief is where the SERP is analysed, the outline is fixed and the evidence is chosen. It is the biggest single lever on quality and costs very little. |
| **Move image generation after the draft** | The image should match the final title and angle. It then runs in parallel with the quality check, so it adds no time. |
| **Add an Optimisation pass** (internal links, meta, schema, FAQ) | This is SEO work separate from writing. It is mostly deterministic, so it is cheap and testable. |
| **Add a Quality Gate with an automatic revise loop** | It stops weak or wrong posts before a human sees them, and it measures quality. |
| **Add Approval, Publishing and a Performance loop** | Without them the flow ends at "a draft exists". The performance loop feeds Search Console results back into the next round of topics and into refreshes of old posts. |
| **Add a Brain refresh** (weekly sitemap diff) | Clients add services and pages. The brain goes stale otherwise. |

### 1.3 Final flow

```mermaid
flowchart TD
    S0[0. Onboarding & integrations<br/>cadence · GSC · CMS · brand kit · competitors]
    S1[1. Ingestion<br/>website crawl + documents]
    S2[2. Business Brain<br/>profile · facts · knowledge base · content inventory]
    S3{3. Owner confirms profile}
    S4[4. Search Intelligence<br/>GSC + keyword research + SERP/competitors]
    S5[5. Topic Planning & Calendar<br/>rolling backlog of topic cards]
    S6[6. Content Brief<br/>SERP analysis · outline · evidence pack]
    S7[7. Draft]
    S8[8. Optimise<br/>links · meta · schema · FAQ]
    S9[9. Images]
    S10{10. Quality Gate}
    S11{11. Client approval}
    S12[12. Publish]
    S13[13. Measure & refresh]

    S0 --> S1 --> S2 --> S3
    S3 -- edits --> S2
    S3 -- confirmed --> S4 --> S5 --> S6 --> S7 --> S8
    S8 --> S9
    S8 --> S10
    S9 --> S10
    S10 -- fail, auto-revise max 2 --> S7
    S10 -- pass --> S11
    S11 -- change request --> S7
    S11 -- approved --> S12 --> S13
    S13 -- new opportunities, refresh tasks --> S5
    S13 -- weekly sitemap diff --> S1
```

**Two loops run after onboarding:**

- **Monthly strategy loop:** Search Intelligence, then re-score and re-plan the topic backlog.
- **Per-post production loop:** Brief → Draft → Optimise → Images → QC → Approval → Publish, triggered by each calendar slot's lead time.

---

## 2. System architecture

### 2.1 Layers

```mermaid
flowchart LR
    subgraph FE[Next.js on Vercel]
        PORTAL[Client portal]
        ADMIN[Admin console]
    end

    subgraph CVX[Convex deployment]
        API[Queries & mutations<br/>org-scoped wrappers]
        WF[Workflows<br/>durable pipelines]
        WP[Workpools<br/>concurrency per provider]
        CRON[Crons & scheduler]
        GW[AI Gateway<br/>actions]
        DB[(Tables + vector index<br/>+ full-text index)]
        FS[(File storage)]
        HTTP[HTTP actions<br/>webhooks, OAuth callbacks]
    end

    subgraph EXT[External services]
        ANTH[Anthropic API<br/>Haiku / Sonnet / Opus 5.5]
        VOY[OpenRouter<br/>embeddings + rerank]
        FC[Firecrawl<br/>JS rendering, map]
        DFS[DataForSEO]
        GSC[Google Search Console API]
        IMG[Image generation API]
        STOCK[Unsplash / Pexels]
        PLAG[Copyleaks / Originality]
        CMS[Client CMS<br/>WordPress, Webflow, Shopify...]
        PAY[Stripe / Razorpay]
        MAIL[Resend]
    end

    PORTAL & ADMIN <-->|realtime subscriptions| API
    API --> DB
    WF --> WP --> GW
    CRON --> WF
    GW --> ANTH & VOY
    WP --> FC & DFS & GSC & IMG & STOCK & PLAG & CMS
    GW --> DB
    WF --> DB & FS
    HTTP <-- webhooks --> PAY & CMS
    WF --> MAIL
```

### 2.2 How Convex is used, and the limits that shape the design

| Convex feature | Used for | Design consequence |
| --- | --- | --- |
| **Queries** (reactive, cached) | Every screen in the portal and admin: live status of crawls, drafts, approvals | No polling. A post moving from "Drafting" to "In review" appears instantly. |
| **Mutations** (transactional, deterministic, no network) | State changes: approve post, update profile, enqueue work | All state transitions go through mutations so they are atomic and auditable. |
| **Actions** (may call the network; `"use node"` for Node packages) | Every external call: crawling, AI, SEO APIs, publishing | Actions are **not** transactional and time out at **10 minutes**. Each unit of work stays small (one page, one AI call, one publish), and results are written back via mutations. |
| **Workflow component** (`@convex-dev/workflow`) | Durable multi-step pipelines (ingestion, post production) | Survives restarts. Each step retries on its own and the pipeline resumes from the last completed step. |
| **Workpool component** (`@convex-dev/workpool`) | Concurrency caps per external provider | Stops 50 clients onboarding at once from blowing through Firecrawl, Anthropic or DataForSEO rate limits. |
| **Rate limiter component** (`@convex-dev/rate-limiter`) | Per-org and per-domain limits | Polite crawling (per-domain token bucket) and per-org AI spend caps. |
| **Scheduler** (`ctx.scheduler.runAt / runAfter`) + **crons** | Publish at a set time, lead-time triggers, daily GSC sync, weekly refresh | Every calendar slot schedules its own production start and publish. |
| **Vector index** (`vectorIndex`, queried from actions) | Knowledge-base retrieval, duplicate-topic detection, internal-link candidates | No separate vector DB in v1 (see §5.6). Index dimensions are fixed, so embedding-model changes need a re-embed migration. |
| **Full-text search index** (`searchIndex`) | Keyword half of hybrid retrieval; admin search | Combined with vector results by rank fusion. |
| **File storage** | Uploaded documents, raw HTML snapshots, generated images | Documents have a **1 MiB size limit**, so anything large (raw HTML, long markdown, images) goes to file storage with only a reference in the row. |
| **HTTP actions** | Payment webhooks, OAuth callbacks (Google, Shopify), CMS webhooks | All third-party callbacks land here and are verified by signature. |

**Not possible inside Convex:** running a headless browser (Playwright/Chromium). JavaScript rendering is therefore done by an external service (Firecrawl, or Browserbase for the hardest cases). See §4.

### 2.3 Repository layout

A single Next.js app at the repository root, with Convex in `convex/` next to it (Convex's standard layout for Next.js):

```
/app                 Next.js App Router: route groups (portal) for clients, (admin) for staff
/components          shared React components
/convex              Convex backend
  schema.ts          all tables and indexes
  lib/               org-scoped function wrappers, encryption, SSRF guard, validators
  ingestion/         discovery, routing, extract, documents
  brain/             chunking, embedding, facts, profile synthesis, retrieval
  ai/                gateway, model registry, prompts/ (versioned), structured-output schemas
  seo/               gsc, dataforseo, serp, clustering, scoring
  planning/          topics, calendar, backlog
  production/        brief, draft, optimise, images, qc
  publishing/        adapters/ (wordpress, webflow, shopify, ghost, github, manual)
  analytics/         performance sync, refresh detection, reports
  workflows.ts       workflow definitions
  crons.ts           scheduled jobs
  http.ts            webhooks and OAuth callbacks
/shared              zod schemas and types used by both app/ and convex/
/evals               golden datasets and eval runners for prompts
/docs                architecture, build plan, module specs
```

The marketing site comes later as a `(marketing)` route group in the same app. Split into a monorepo only if it needs separate deploys.

---

## 3. Module 0: Onboarding and integrations

**Goal:** collect everything the pipeline needs before the first crawl, so that no later step stalls waiting on the client.

| Input | How it is collected | Stored as |
| --- | --- | --- |
| Website URL | Form; normalised (scheme, `www`, trailing slash); redirect chain resolved | `sites.domain`, `sites.canonicalOrigin` |
| Publishing cadence | Posts per week + preferred weekdays + timezone | `sites.cadence` |
| Search Console | Google OAuth, scope `webmasters.readonly`; client picks the property (`sc-domain:` or URL-prefix) | `integrations` (refresh token encrypted, see §19.2) |
| CMS connection | Per platform (see §15); can be deferred until first publish | `integrations` |
| Documents | Upload (PDF, DOCX, PPTX, XLSX/CSV, TXT/MD) via Convex upload URLs | `sources` + file storage |
| Brand kit | Logo, colours, image style (photo / illustration / 3D / flat), words to avoid, claims never to make | `brandKits` |
| Competitors | Optional URLs; auto-suggested later from SERP overlap (§6.4) | `competitors` |
| Approval mode | Every post / auto-approve after N days / auto-approve Standard tier only | `sites.approvalPolicy` |
| Language and market | Language, country, location targeting for keyword data | `sites.locale`, `sites.locationCode` |

**Google OAuth note:** `webmasters.readonly` is a sensitive scope. The Google Cloud OAuth app must pass Google's verification before public launch. Until then, only test users can connect, so start verification early.

**Readiness check:** a site moves to `ready_for_ingestion` when the URL resolves and robots.txt is fetched. Search Console and CMS are optional: the pipeline adapts (§6.1 uses keyword data only; §15 falls back to manual delivery).

---

## 4. Module 1: Ingestion

### 4.1 Website ingestion: stages

```mermaid
flowchart TD
    A[Preflight] --> B[URL discovery]
    B --> C[URL classification & selection]
    C --> D{Fetch router}
    D -- tier 1 --> E[Plain HTTP fetch]
    D -- tier 2 --> F[Firecrawl scrape]
    D -- tier 3 --> G[Firecrawl stealth / Browserbase]
    E --> H{Extraction quality OK?}
    H -- no --> F
    F --> I{OK?}
    I -- no --> G
    G --> J{OK?}
    J -- no --> K[Mark failed → owner form / manual]
    H -- yes --> L[Normalise to Markdown + metadata]
    I -- yes --> L
    J -- yes --> L
    L --> M[Store page + content hash] --> N[Hand to Brain module]
```

### 4.2 Preflight (one action per site)

1. **Resolve the origin.** Follow redirects (max 5 hops) and record the canonical origin.
2. **Fetch and parse `robots.txt`** with `robots-parser`. Store the rules and any `Crawl-delay`. The `Sitemap:` lines are the first sitemap source.
3. **Detect the platform** from one homepage fetch. This decides both the cheapest ingestion path and the publishing adapter later:

| Signal | Platform | Ingestion shortcut |
| --- | --- | --- |
| `/wp-json/` responds; `meta generator="WordPress"` | WordPress | Read posts and pages via **WP REST API** (`/wp-json/wp/v2/posts?per_page=100`, `/pages`): clean content, dates, categories, no scraping needed |
| `cdn.shopify.com`, `Shopify.theme` | Shopify | `/products.json`, `/collections.json`, blog Atom feeds |
| `data-wf-site` attribute | Webflow | Sitemap + tier 1 (server-rendered) |
| `__NEXT_DATA__`, `/_next/` | Next.js | Usually SSR, so tier 1 works. Escalate if body empty |
| `static.wixstatic.com`, `squarespace` | Wix / Squarespace | Often needs tier 2 |
| Empty `<div id="root">`, `<noscript>` "enable JavaScript" | Client-side SPA | Route the whole domain to tier 2 |

4. **Find RSS/Atom feeds** (`<link rel="alternate" type="application/rss+xml">`). Feeds list existing blog posts with dates cheaply.

### 4.3 URL discovery

Discovery runs in this order and stops early once enough URLs are found:

1. Sitemaps from robots.txt, then `/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`, `/sitemap.xml.gz`. Sitemap indexes are followed recursively (max depth 3, max 50 child sitemaps). Parsed with `fast-xml-parser`. `<lastmod>` is kept.
2. Platform APIs and feeds (WordPress REST, Shopify JSON, RSS).
3. **No sitemap:** Firecrawl **map** endpoint (fast URL discovery). If that fails, our own breadth-first crawl from the homepage: same-origin links only, depth ≤ 3, max 500 URLs, robots-respecting.
4. All URLs are normalised (strip fragments and tracking params, lower-case host) and de-duplicated, with `rel=canonical` honoured once fetched.

### 4.4 Classification and selection

Large sites can have tens of thousands of URLs. We read a **budgeted, prioritised subset**.

**Classify** every URL into `home | about | service | product | category | location | blog_post | blog_index | case_study | testimonial | pricing | faq | contact | team | legal | tag/archive | pagination | other`:

- **Rules first:** regex on path patterns (`/blog/`, `/services/`, `/product/`, `/tag/`, `/page/\d+`, locale prefixes). This handles about 80% of URLs at no cost.
- **Then Claude Haiku 5.5** for the rest: one call classifies up to 200 URLs (path + title from the sitemap or feed), using structured output. Cost is a fraction of a cent per site.

**Select** within the plan's page budget (for example 150 pages Starter, 400 Growth/Premium). Priority order:

1. home, about, pricing, faq, team
2. every service, product category and location page
3. case studies and testimonials
4. the 50 most recent blog posts (by lastmod or feed date), plus every blog URL (title only) for the content inventory
5. individual product pages, capped and sampled for large stores

Tag, pagination, cart, search and account pages are skipped entirely.

### 4.5 Fetch router: when to use what

Each selected URL becomes one job in the **crawl workpool**. Politeness is enforced by a per-domain rate limit: max 1 request per second and 2 concurrent per domain, or `Crawl-delay` if stricter.

| Tier | Tool | Use when | Cost / speed |
| --- | --- | --- | --- |
| **1: Plain HTTP** | `fetch` in a Node action + `@mozilla/readability` + `linkedom` → `turndown` (HTML → Markdown) | Default for every URL unless the domain is already flagged | Free, ~0.3–1 s/page |
| **2: Rendered** | **Firecrawl scrape** (`formats: markdown, links`, `onlyMainContent: true`, `waitFor` for SPAs) | Tier 1 extraction fails the quality test, or the domain is flagged JS-rendered | ~1 credit/page, 2–6 s |
| **3: Hard** | Firecrawl with stealth proxy, or a **Browserbase** session for sites needing interaction (cookie walls, "load more") | Tier 2 blocked (bot protection) or content behind interaction | Several credits/page, slower; used rarely |
| **Fallback** | Owner form / document upload | All tiers fail | Human time |

**Tier 1 extraction-quality test.** Escalate to tier 2 if any of these is true:

- HTTP 403/429/503 with bot-protection markers (`cf-ray` header plus a challenge page title such as "Just a moment")
- main-content text < 200 characters on a page that should have content (service, blog post, about)
- text-to-HTML ratio < 2%
- `<noscript>` contains "enable JavaScript", or the root mount element is empty
- Readability returns null

**Domain memo.** If 3 of the first 5 pages escalate, the whole domain is marked `render_required` and remaining URLs go straight to tier 2. This saves wasted tier-1 attempts.

**Why this order:** most small-business sites (WordPress, Webflow, Squarespace, Next.js) are server-rendered, so tier 1 handles the majority for free. Firecrawl is paid per page and is only used where it adds value. We don't run our own browser fleet: Convex can't host it, and running Playwright on separate servers is a maintenance burden that only pays off at very large scale.

### 4.6 Fetch safety (required)

These rules are enforced in `convex/lib/safeFetch.ts` and used by every tier-1 fetch:

- **SSRF guard:** resolve DNS and reject private, loopback, link-local and metadata ranges (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, ::1, fc00::/7). Check again on **every redirect hop**. Only `http`/`https` on ports 80/443 are allowed.
- **Timeouts:** 10 s connect + read. **Size cap:** 5 MB per response (stream and abort past the limit).
- **Honest user-agent:** e.g. `BlogEngineBot/1.0 (+https://<our-domain>/bot)`, with a page explaining the bot and how to opt out.
- **robots.txt respected** for every URL, including ones from sitemaps.
- **Content is untrusted:** scraped text may contain prompt-injection attempts. See §19.4.

### 4.7 Normalised page record

Each page is stored as:

```
pages: {
  orgId, siteId, url, canonicalUrl, pageType, fetchTier,
  httpStatus, title, metaDescription, h1, headings[],
  wordCount, language, publishedAt?, lastmod?,
  markdownRef (file storage id; inline `markdown` if < 200 KB),
  rawHtmlRef (file storage id, kept 30 days),
  outboundInternalLinks[], contentHash (sha256 of main text),
  etag?, lastModifiedHeader?, fetchedAt, status
}
```

`contentHash`, `etag` and `lastmod` make the weekly refresh cheap. Unchanged pages are skipped, so only changed pages are re-chunked and re-embedded.

### 4.8 Document ingestion

Uploads go to Convex file storage via `generateUploadUrl`, then a `documents` workflow parses them by type:

| Type | Parser | Notes |
| --- | --- | --- |
| PDF with a text layer | `unpdf` (text per page) | Check chars/page. If < 100 chars on most pages, treat as scanned |
| Scanned / complex PDF (tables, multi-column, brochures) | **Claude Haiku 5.5 with the PDF as a `document` block** → asked to transcribe to clean Markdown, preserving tables | Native PDF understanding (text + page images), up to 600 pages per request. Cheap at Haiku 5.5 prices, and avoids a separate OCR vendor. Split very large files into 100-page parts. |
| DOCX | `mammoth` → HTML → `turndown` | Keeps headings and lists |
| PPTX | `officeparser` (text per slide) | Slide titles become headings |
| XLSX / CSV | `SheetJS` → Markdown tables; large sheets summarised by Haiku 5.5 | Price lists and service menus are high-value facts |
| TXT / MD | As is | |
| Google Docs (later) | Google Picker + Drive export as DOCX | Same path as DOCX |

Every document becomes the same normalised record as a page (`sources` with `kind: "document"`). From here on, the brain treats websites and documents identically, with provenance kept.

**Source priority** for resolving conflicts: owner-confirmed edits > uploaded documents > website pages > third-party pages. For example, if the website says "open since 2010" and an uploaded brochure says 2008, the brochure wins and the conflict is flagged for the owner.

---

## 5. Module 2: Business Brain and Knowledge Base

### 5.1 The four parts of the brain

| Part | What it is | Size | How it is used |
| --- | --- | --- | --- |
| **Business Profile** | One structured, versioned JSON document per site: identity, offerings, audience, voice, rules | 3–8k tokens | Put **in full** into every writing prompt (prompt-cached) |
| **Facts ledger** | Atomic, source-linked statements: prices, years, certifications, stats, guarantees, team credentials | Hundreds of rows | Grounding for claims; the fact-checker verifies drafts against it |
| **Knowledge Base (KB)** | All source content, chunked and embedded | Thousands of chunks | Retrieved per section while briefing and drafting |
| **Content inventory** | Every existing post on the client's site (+ ones we publish) with summary, embedding and GSC performance | One row per post | Avoiding duplicates and cannibalisation, internal linking, refresh decisions |

### 5.2 Business Profile schema

The profile is generated with structured outputs against a zod schema shared in `/shared`:

```ts
BusinessProfile = {
  identity:   { name, legalName?, tagline?, foundedYear?, businessType, industry, subIndustry },
  offerings:  [{ name, category, description, priceInfo?, url, differentiators[], sourceIds[] }],
  locations:  [{ city, region, country, serviceArea?, isHQ }],
  audiences:  [{ persona, painPoints[], goals[], objections[], sophistication: "novice"|"intermediate"|"expert" }],
  positioning:{ usp[], proofPoints[{ claim, factId }], competitorsNamed[] },
  voice:      { tone[], formality: 1-5, perspective: "we"|"I"|"third", readingLevel,
                doList[], dontList[], sampleParagraphs[] /* lifted from their best copy */ },
  rules:      { bannedWords[], bannedClaims[], requiredDisclaimers[], ymylCategories[] },
  conversion: { primaryCTA: { text, url }, secondaryCTAs[], leadMagnets[] },
  linkTargets:[{ url, title, pageType, priority }],
  contentPillars: [{ name, description, relatedOfferings[] }],
  gaps:       [{ offering, reason }],     // offerings with no blog coverage
  version, status: "draft"|"confirmed", confirmedBy?, confirmedAt?
}
```

### 5.3 Build process

```mermaid
flowchart LR
    A[Normalised pages & documents] --> B[Chunk]
    B --> C[Contextualise chunks<br/>Haiku 5.5, Batch API]
    C --> D[Embed<br/>OpenRouter]
    D --> E[(chunks + vector index)]
    A --> F[Extract facts per source<br/>Haiku 5.5, structured]
    F --> G[(facts)]
    A --> H[Page summaries<br/>Haiku 5.5]
    H & G --> I[Synthesise profile<br/>Opus 5.5, high effort]
    I --> J[(businessProfiles v1 draft)]
    J --> K{Owner review in portal}
    K -- edits become verified facts --> G
    K --> L[(profile confirmed)]
    A --> M[Inventory existing posts<br/>summary + embedding]
    M --> N[(contentInventory)]
```

**1. Chunking (deterministic code)**

- Split Markdown on headings (H1–H3). Merge small sections and split large ones to **300–800 tokens**, with ~60 tokens of overlap only when a split cuts mid-section.
- Tables are kept whole (or split by row groups with the header repeated). Lists are never cut mid-item.
- Each chunk keeps: `sourceId, url, pageType, headingPath ("Services > Implants > Cost"), position, tokenCount`.

**2. Contextual retrieval (Claude Haiku 5.5)**

Each chunk gets a 1–2 sentence prefix situating it in its document, for example "This section of ABC Dental's implants page describes the cost range and payment plans." The prefix is prepended before embedding and before full-text indexing. This is Anthropic's *contextual retrieval* technique and it noticeably reduces retrieval misses.

- The whole source document goes in the cached prefix and chunks are processed one after another against it, so cost is dominated by cache reads.
- At onboarding this runs synchronously so the profile is ready in minutes. For refreshes it runs through the **Message Batches API** (50% cheaper, results within 24 h).

**3. Embedding (via OpenRouter)**

- Default model is `mongodb/voyage-4-large` (Voyage's retrieval model, 1024 dims) through OpenRouter, with `input_type: "document"` for chunks and `"query"` for searches.
- **Why OpenRouter:** concentrate.ai (our LLM gateway) has no embedding or rerank models. OpenRouter offers Voyage, OpenAI, Cohere and others for both under one key, so the model is a setting (`brain.embeddingModel`, `brain.rerankModel`). Any model used must output 1024 dims.
- `embeddingModel` is stored on every chunk. Changing models means a background re-embed into a new vector index and a cut-over, never a mix of models in one index.

**4. Fact extraction (Claude Haiku 5.5, structured output)**

Per source, Haiku extracts facts of these types: `price | duration | year | count | certification | award | guarantee | statistic | team_credential | policy | testimonial | location_detail`. Each fact has a `value`, the `quote` it came from, `sourceId` and a confidence score.

Facts are de-duplicated across sources by normalised value. Conflicts are flagged `needs_owner_review`.

**5. Profile synthesis (Claude Opus 5.5, effort `high`)**

This runs once per site and on major refreshes. The input is page summaries + the facts ledger + the brand kit + up to ~30k tokens of the strongest original copy (home, about, top service pages). The output is a `BusinessProfile` via structured outputs.

It's the one place where the top model is clearly worth it: every later post inherits this profile's quality, and the call happens once.

- The **voice** section must quote real sentences from the client's own copy (`sampleParagraphs`). These anchor tone far better than adjectives.
- `ymylCategories` (health, finance, legal, safety) is detected here and forces Advanced tier for related topics later.

**6. Owner confirmation**

The portal shows the profile as an editable form, not raw JSON. Every owner edit is stored as a `verified` fact with top source priority. The profile is versioned and posts record which `profileVersion` they were written with.

**7. Content inventory**

For every existing blog post we store: title, URL, publish date, a 2-sentence summary (Haiku 5.5), primary topic, an embedding of `title + summary`, and later its GSC clicks, impressions and top queries (§6.2).

### 5.4 Retrieval at write time (hybrid, reranked)

Used by the Brief and Draft modules, one retrieval per outline section:

1. **Query** = section heading + its key points from the brief + the primary keyword.
2. **Vector search** (Convex `ctx.vectorSearch` on `chunks.by_embedding`, filter `siteId`): top 40.
3. **Full-text search** (Convex `searchIndex` on contextualised chunk text, filter `siteId`): top 40.
4. **Reciprocal Rank Fusion** (k = 60) merges the two lists.
5. **Rerank** (`mongodb/rerank-3` via OpenRouter) and keep the **top 6–8** chunks with relevance above a threshold.
6. **Facts boost:** verified facts linked to the retrieved chunks or matching the section entity are always included.
7. The result is an **evidence pack**: a list of `{ chunkId | factId, text, sourceUrl }`. Every claim in the draft must cite one of these IDs (§10.3).

### 5.5 Keeping the brain fresh

| Trigger | Action |
| --- | --- |
| Weekly cron per site | Re-read sitemaps. Diff URLs and `lastmod`. Fetch new or changed pages. Re-chunk and re-embed only pages whose `contentHash` changed. Delete chunks of removed pages. |
| New document upload | Ingest + chunk + facts; profile synthesis re-runs only if new offerings or locations are detected |
| Owner edits profile | New profile version; no re-embedding needed |
| Every 90 days or > 20% of pages changed | Full profile re-synthesis (Opus 5.5), shown to the owner as a diff to confirm |

### 5.6 Why Convex vector search, not a separate vector DB

- **Same database:** no sync jobs, no drift between records and vectors, and tenant filtering (`siteId`) at query time.
- **Enough at this scale:** a site has thousands of chunks. Even 2,000 clients × 5,000 chunks = 10M vectors, which is the point to reassess.
- **Escape hatch:** retrieval sits behind one `retrieve()` function. Moving to Turbopuffer or Pinecone later is one adapter, plus a backfill.

---

## 6. Module 3: Search Intelligence

This module produces the **opportunity set**: scored keywords and topics the site can realistically win, from the client's own Search Console data plus market data.

### 6.1 Data sources and when each is used

| Source | Gives us | Used when |
| --- | --- | --- |
| **Google Search Console** (client's own) | Real queries, clicks, impressions, CTR, position per page | Whenever connected. This is the highest-value source, because it shows what Google already associates with the site. |
| **DataForSEO Labs** | Keyword ideas, related keywords, volume, difficulty, intent, competitor keywords | Always: for expansion, and as the only source for new sites without GSC history |
| **DataForSEO SERP API** | Live top-10 results, People Also Ask, SERP features | Clustering (SERP overlap) and briefs |
| **DataForSEO Keywords Data (Google Ads)** | Volume and CPC for exact keyword lists | Validating volumes on shortlisted keywords |
| **Business Profile** | Offerings, locations, audiences, pillars, gaps | Seed generation and relevance scoring |

### 6.2 Search Console ingestion

- **API:** Search Analytics `query` endpoint, dimensions `query, page` (plus `country`/`device` when the site targets several markets). Up to 16 months of history, paged 25,000 rows per request. Data lags ~2–3 days, so the sync uses `endDate = today − 3`.
- **Initial backfill:** last 16 months, aggregated to **28-day windows** per (page, query), so tables don't fill with daily rows.
- **Daily cron:** pull the last 3 finalised days, update rolling 28-day and 90-day aggregates, and append to `gscPageDaily` (page-level only, for charts).
- **Derived signals** computed after each sync:

| Signal | Definition | Becomes |
| --- | --- | --- |
| **Striking distance** | Query with position 8–20 and impressions above the site median | A new topic, or a refresh of the ranking page |
| **Low CTR** | Position ≤ 5 and CTR well below the expected CTR for that position | Title/meta rewrite task |
| **Cannibalisation** | ≥ 2 of the site's pages each getting > 20% of a query's impressions | Merge/refresh task; never a new post on that query |
| **Unserved demand** | Query with impressions but no page whose main topic matches (embedding similarity < 0.75) | A new topic with proven demand |
| **Decay** | Page clicks down > 30% vs the same window 3 months earlier | Refresh task (§16) |

### 6.3 Keyword research pipeline (monthly, and at onboarding)

1. **Seeds**
   - From the profile: every offering × location × intent modifier ("cost", "best", "vs", "how to", "near me" for local)
   - From GSC: top queries + striking-distance queries
   - From competitors: DataForSEO `ranked_keywords` for each competitor domain, filtered to positions 1–20
   - Claude Sonnet 5.5 (effort `medium`) proposes 30–60 extra seeds from the audience pain points and questions in the profile, catching informational topics that offering-based seeds miss
2. **Expansion:** DataForSEO Labs `keyword_ideas`, `related_keywords` and `keyword_suggestions` per seed, with the site's location and language. Results go into the **global** `keywordCache` keyed by (keyword, location, language) with a 30-day TTL. Keyword data isn't client-specific, so the cache is shared across clients and cuts repeat cost sharply.
3. **Metrics:** volume, CPC, keyword difficulty (`bulk_keyword_difficulty`), intent (`search_intent`), and monthly trend for seasonality.
4. **Filtering:** remove branded competitor terms, non-target locations, adult or irrelevant terms (rules + Claude Haiku 5.5 relevance check in batches of 200), and keywords below a minimum volume. The minimum is lower for local businesses, where 20 searches/month can be valuable.
5. **Site strength:** estimate what the site can rank for. Take the 75th-percentile difficulty of keywords the site already ranks top 10 for (DataForSEO `ranked_keywords` for the client's own domain, or GSC). New sites start with a conservative ceiling.
6. **Clustering:**
   - **SERP overlap clustering** (industry standard): two keywords belong together if their Google top-10 results share ≥ 3 URLs, meaning Google treats them as one topic. SERP snapshots are fetched only for the shortlisted ~100–300 keywords per run and cached 14 days.
   - Leftovers without SERP data are clustered by embedding similarity (cosine ≥ 0.85).
   - Claude Haiku 5.5 names each cluster and picks its primary keyword (highest volume × fitting intent).
7. **Scoring:** see §6.5.

### 6.4 Competitor discovery

If the client gives no competitors, they are derived: domains that appear most often in the top 10 across the site's shortlisted keywords, excluding directories, marketplaces and media (Wikipedia, Yelp, Amazon, Practo, Justdial, etc.). The top 5 are shown to the owner, who can edit them.

### 6.5 Opportunity score

Each cluster gets a 0–100 score:

```
opportunity = 100 × normalise(
    traffic_potential        // Σ volume × expected CTR at the realistic position
  × business_relevance       // 0–1 from Haiku 5.5: does it map to an offering or audience pain?
  × intent_value             // transactional 1.0, commercial 0.8, informational 0.5, navigational 0.1
  × winnability              // 1 if KD ≤ site ceiling, falling off linearly to 0 at ceiling + 25
  × freshness_bonus          // 1.2 for GSC unserved demand or striking distance (proven demand)
)
```

- `expected CTR` comes from a standard position → CTR curve, refined over time with the site's own GSC CTRs.
- Weights live in a settings table so they can be tuned without deploys.
- Rows store the raw inputs so a scoring change can re-score without new API calls.

---

## 7. Module 4: Topic planning and the editorial calendar

### 7.1 Rolling backlog

The calendar is a rolling window, not a one-off monthly batch:

```
slotsPerWeek      = site.cadence.postsPerWeek        // e.g. 2
planningHorizon   = 3 weeks (configurable 2–6)       // titles ready this far ahead
targetBacklog     = slotsPerWeek × planningHorizon   // 6 planned topics
replenishWhen     backlog of unstarted, approved topics < slotsPerWeek × 2
```

- A **daily cron** checks every site and, when below the threshold, runs `topicPlanning` to top the backlog up to target. Most days it does nothing.
- **Monthly** (after the Search Intelligence run), the unstarted backlog is re-scored, and topics that dropped below threshold are swapped for better ones.
- The owner sees the next 3 weeks in the portal calendar and can approve, reject or reorder topics, or request a different one. Approval mode decides whether unapproved topics proceed (§14).

### 7.2 Topic generation (Claude Opus 5.5, effort `high`)

One call per planning run.

**Input:**
- Business Profile (cached prefix)
- the top 40 scored clusters with metrics
- content inventory titles + summaries
- GSC signals (striking distance, unserved demand)
- the last 90 days of planned and published topics
- seasonality notes (month, local events)
- the number of topics needed

**Output:** structured `TopicCard[]`. Opus is used here because the step is low volume and high leverage: a weak topic wastes the whole downstream spend on that post.

The prompt makes the model:

- pick clusters, balancing funnel stages (roughly 50% informational, 30% commercial, 20% transactional, tuned per business type) and pillars (no more than 2 in a row on one pillar)
- prefer **refreshing an existing post** over a new one when the inventory already covers the cluster (it emits a `refresh` card instead)
- write 3 title options per topic: one keyword-led, one benefit-led, one curiosity/question-led. Each ≤ 60 characters with the primary keyword near the start.
- state the **angle**: what this post says that the current top results don't

### 7.3 Topic card: the context that travels with the topic

The card is the contract the Brief and Draft modules work from:

```ts
TopicCard = {
  siteId, clusterId, kind: "new" | "refresh",
  refreshTargetUrl?,                       // for refresh cards
  titleOptions: string[3], chosenTitle?,
  primaryKeyword, secondaryKeywords[], questionsToAnswer[],   // PAA + GSC questions
  searchIntent: "informational" | "commercial" | "transactional",
  funnelStage: "TOFU" | "MOFU" | "BOFU",
  contentType: "how-to" | "guide" | "listicle" | "comparison" | "cost-guide" | "case-study" | "faq" | "local-guide",
  targetPersona,                           // references profile.audiences
  angle, positioningNote,                  // why us; which offering it leads to
  pillar, offeringsToFeature[], cta,
  internalLinkTargets[],                   // from profile.linkTargets + inventory
  targetWordCount,                         // from SERP median (filled at brief stage) ± 20%
  tier: "standard" | "advanced", tierReasons[],
  evidenceHints[],                         // factIds / chunkIds the planner thought relevant
  scores: { opportunity, relevance, difficulty, volume },
  source: "gsc_striking" | "gsc_unserved" | "keyword_research" | "competitor_gap" | "owner_request",
  scheduledFor, status
}
```

### 7.4 Guards before a topic enters the calendar

1. **Duplicate / cannibalisation check:** embed `chosenTitle + primaryKeyword + angle` and search the content inventory and existing topics.
   - Similarity ≥ 0.90: reject.
   - 0.80–0.90: Claude Haiku 5.5 decides "same search intent?" and rejects if yes.
   - Also reject if GSC shows an existing page already getting > 30% of the primary keyword's impressions. That becomes a refresh card instead.
2. **Tier assignment** (code, not the model). The topic is **Advanced** if any of these is true; otherwise Standard. An editor can override.
   - plan is Premium
   - the topic touches a `profile.rules.ymylCategories`
   - KD > 50, or traffic potential is in the site's top 10%
   - content type is a pillar guide, or target word count > 2,500
3. **Quota check:** the number of topics in the month can't exceed the subscription's post quota.

### 7.5 Lead-time scheduling

When a topic is placed on a slot, the scheduler registers the production start:

| Time | Event |
| --- | --- |
| T − 7 days | Brief + draft + QC start (`postProduction` workflow) |
| T − 5 days | Post enters client review (portal + email) |
| T − 2 days | Reminder if not reviewed |
| T − 1 day | Unreviewed: apply `approvalPolicy` (auto-approve, hold, or swap the slot with the next approved post) |
| T | Publish (`ctx.scheduler.runAt`) |

Lead times are per-site settings. Advanced tier adds 3 days for editor review.

---

## 8. Module 5: AI Gateway and model routing

> **Provider update (Dec 2026):** model calls go through **concentrate.ai**'s Responses API, not the Anthropic SDK. As a result:
> - there is no Message Batches API, so §8.6 batch mode is dropped;
> - cost comes from each response;
> - provider and model fallback use concentrate's `routing`;
> - prompt caching uses `cache_control` on Anthropic and Bedrock routes.
>
> The routing table below still applies. See [M01 spec](../modules/1a-foundation/M01-ai-gateway.md) and [vendor notes](../vendor/concentrate.md).

All AI calls in the system go through **one gateway** (`convex/ai/gateway.ts`). Nothing else imports the Anthropic SDK.

### 8.1 Gateway responsibilities

1. **Route:** look up the `(task, tier)` pair in the `modelRoutes` table → model, effort, max tokens, sync or batch, fallback.
2. **Build the prompt** from a versioned template (`convex/ai/prompts/<task>@v<N>.ts`), with stable content first for prompt caching (§8.4).
3. **Call** the Anthropic TypeScript SDK (`@anthropic-ai/sdk`), streaming for long outputs (drafts), and with **structured outputs** (`output_config.format` with a JSON schema) for every task that returns data.
4. **Validate:** parse with the zod schema. One repair retry on failure, then fail the step.
5. **Handle failures:**
   - 429 and 5xx → exponential backoff (SDK retries + workpool retries)
   - `stop_reason: "refusal"` → server-side fallback (§8.5)
   - `max_tokens` → retry once with a higher limit
6. **Log** every call to `aiRuns`: org, site, post, task, prompt version, model, effort, input/output/cache tokens, cost, latency, outcome.
7. **Enforce budgets:** check the org's monthly AI budget and rate limit before calling, and refuse with a clear error when exceeded.

### 8.2 Routing table (starting defaults)

Current prices: Haiku 5.5 $0.10 / $0.50, Sonnet 5.5 $2 / $10, Opus 5.5 $4 / $20 per million input/output tokens. Batch API is 50% off. Cache reads cost a fraction of normal input.

| # | Task | Model | Effort | Mode | Output | Why this model |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | URL classification (batches of 200) | `claude-haiku-5-5` | low | sync | JSON | Simple labelling, high volume |
| 2 | Scanned-PDF transcription | `claude-haiku-5-5` | low | sync | Markdown | Native PDF input; transcription, not reasoning |
| 3 | Page summaries | `claude-haiku-5-5` | low | sync (onboarding) / batch (refresh) | JSON | Volume; summaries feed Opus later |
| 4 | Chunk contextual prefixes | `claude-haiku-5-5` | low | sync / batch | text | Highest volume task; doc cached |
| 5 | Fact extraction | `claude-haiku-5-5` | medium | sync / batch | JSON | Extraction with quotes; verified downstream |
| 6 | **Business Profile synthesis** | `claude-opus-5-5` | high | sync | JSON | Once per site; everything inherits it |
| 7 | Extra keyword seeds | `claude-sonnet-5-5` | medium | sync | JSON | Needs business understanding, low volume |
| 8 | Keyword relevance / intent check (batches of 200) | `claude-haiku-5-5` | low | batch | JSON | Volume, simple judgement |
| 9 | Cluster naming | `claude-haiku-5-5` | low | sync | JSON | Trivial |
| 10 | **Topic planning** | `claude-opus-5-5` | high | sync | JSON | Low volume, decides what all spend goes into |
| 11 | Duplicate-intent judge | `claude-haiku-5-5` | low | sync | JSON | Binary decision |
| 12 | Content brief: Standard | `claude-sonnet-5-5` | high | sync | JSON | SERP synthesis + outline |
| 13 | Content brief: Advanced | `claude-opus-5-5` | high | sync | JSON | Expert topics need a sharper structure |
| 14 | **Draft: Standard** | `claude-sonnet-5-5` | high | stream | Markdown | Strong writer at half Opus price |
| 15 | **Draft: Advanced** | `claude-opus-5-5` | high (xhigh for pillar) | stream | Markdown | Expert, YMYL, long-form |
| 16 | Revision (QC or client feedback) | same model as draft | same | stream | Markdown | Reuses the cached draft context |
| 17 | Meta title, description, slug, excerpt, social copy | `claude-haiku-5-5` | low | sync | JSON | Short, constrained |
| 18 | FAQ block + schema text | `claude-haiku-5-5` | medium | sync | JSON | Derived from the draft |
| 19 | Claim extraction from draft | `claude-haiku-5-5` | low | sync | JSON | Mechanical |
| 20 | Claim verification: Standard | `claude-sonnet-5-5` | medium | sync | JSON | Judgement against evidence |
| 21 | Claim verification: Advanced / YMYL | `claude-opus-5-5` | high | sync | JSON | Errors can harm readers |
| 22 | Editorial rubric judge (voice, E-E-A-T, helpfulness) | `claude-sonnet-5-5` | medium | sync | JSON | Different model family from the Opus drafter for Advanced; consistent scoring |
| 23 | Image brief | `claude-haiku-5-5` | low | sync | JSON | Short creative spec |
| 24 | Image QC + alt text (vision) | `claude-haiku-5-5` | low | sync | JSON | Vision check, high volume |
| 25 | Monthly report narrative | `claude-haiku-5-5` | medium | batch | Markdown | Summarising numbers |

**These are starting defaults, not fixed truths.** Two things to test with the eval suite (§19.6) before locking them:

- **Opus 5.5 at `low`/`medium` effort vs Sonnet 5.5 at `high` for Standard drafts.** A newer top model at lower effort often matches the cheaper model on quality, and using one model for drafting means one prompt cache.
- **Haiku 5.5 vs Sonnet 5.5 for briefs.** If Haiku briefs score the same, it is about 20× cheaper.

The routes are rows in a table, so switching is a data change, not a deploy.

### 8.3 API usage rules for the current models

These are encoded in the gateway once, so no task gets them wrong:

- **Thinking:** Opus 5.5, Sonnet 5.5 and Haiku 5.5 use adaptive thinking. Depth is controlled only with `output_config.effort`. Thinking can't be switched off on Opus 5.5 or Sonnet 5.5, and Opus 5.5's default effort is `medium`, so **effort is always set explicitly** from the routing table.
- **Structured data:** forced tool choice (`tool_choice: any/tool`) is rejected by Opus 5.5 and Sonnet 5.5. Every JSON-returning task uses **structured outputs** (`output_config.format`) instead. Assistant prefill isn't supported either.
- **Long outputs:** drafts are streamed (`messages.stream(...).finalMessage()`) with a high `max_tokens` (e.g. 32k), so long articles never hit HTTP timeouts. A Convex action has 10 minutes, which comfortably fits a single draft.
- **Model IDs** come only from the `modelRoutes` table. Never hard-code them in task code.

### 8.4 Prompt structure and caching

Every writing-family prompt is assembled in this fixed order, from most stable to most volatile:

```
[tools: none]
[system]
  1. Global writing guidelines + output format rules         ← cache breakpoint 1 (shared by all clients)
  2. Business Profile (this site, current version)           ← cache breakpoint 2 (1-hour TTL; reused by brief, draft, QC, revisions)
[messages]
  3. Topic card + brief
  4. Evidence pack (retrieved chunks and facts, wrapped as untrusted source material)
  5. The task instruction
```

- Nothing volatile (dates, IDs) goes into blocks 1–2. The publish date and post ID are passed in block 3.
- A post's brief → draft → QC → revision calls happen within the hour and share blocks 1–2. A client's several posts in a production run share block 2.
- `aiRuns` logs `cache_read_input_tokens`. A dashboard alert fires if a task's cache-hit rate drops to zero, which usually means something volatile slipped into the prefix.

### 8.5 Refusals and fallbacks

Health, finance and safety topics can occasionally trigger a model's safety classifier. The gateway therefore:

- enables **server-side fallbacks** (`fallbacks: "default"` with the server-side-fallback beta) on Opus 5.5 and Sonnet 5.5 requests, so a declined request is retried on a fallback model within the same call
- always checks `stop_reason` before reading content. If the final result is still `refusal`, the step fails with reason `model_refusal`, and the post is routed to an editor rather than retried in a loop.

### 8.6 Batch vs real-time

| Use the Message Batches API (50% off, ≤ 24 h) | Use real-time calls |
| --- | --- |
| Refresh-time contextualisation, summaries, facts | Anything during onboarding (the owner is waiting) |
| Keyword relevance checks in the monthly research run | Briefs, drafts, revisions (they feed a schedule) |
| Monthly reports | Anything a person in the portal or admin triggered |

Batch jobs are submitted by an action. A scheduled function polls the batch status every 10 minutes, and results are matched back by `custom_id` (results come back in any order).

---

## 9. Module 6: Content brief

Starts at T − 7 days. Output: a `ContentBrief` the drafter follows exactly.

**Steps**

1. **SERP snapshot:** DataForSEO SERP API (live, advanced) for the primary keyword, in the site's location and language. Stored: top 10 organic URLs, titles, People Also Ask, featured snippet, SERP features (local pack, video, shopping). Re-uses the clustering snapshot if < 14 days old.
2. **Competitor content:** fetch the top 5–8 ranking pages through the fetch router (§4.5). Extract word count, H2/H3 outline, entities, questions answered, and media used. Skip directories and forums but note their presence: forums in the top 10 signal demand for first-hand experience.
3. **Gap analysis** (deterministic): which subtopics appear in ≥ 50% of the top results (must cover), which appear in few (differentiators), median word count (sets `targetWordCount`).
4. **Evidence retrieval:** run §5.4 retrieval for the topic and each candidate subtopic.
5. **Brief generation:** Sonnet 5.5 for Standard, Opus 5.5 for Advanced, with structured output:

```ts
ContentBrief = {
  finalTitle, h1, slug, metaTitleDraft, metaDescriptionDraft,
  searchIntentSummary, readerPersona, readerGoal, angle,
  outline: [{ level: 2|3, heading, intent, keyPoints[], targetWords,
              evidenceIds[], keywordsToUse[], internalLink?: { url, anchorHint } }],
  mustCoverSubtopics[], differentiators[], questionsToAnswer[],
  featuredSnippetTarget?: { question, format: "paragraph"|"list"|"table" },
  externalSourcesToCite[],   // authoritative domains (gov, edu, standards bodies), not competitors
  cta: { placement, text, url }, targetWordCount,
  imagePlan: { featured: brief, inline: [{ afterHeading, idea }] },
  complianceNotes[]          // disclaimers required by profile rules / YMYL
}
```

Advanced posts and Premium clients can require editor approval of the brief before drafting. This is the cheapest point to correct direction.

---

## 10. Module 7: Drafting

### 10.1 Strategy

| Post length | Method |
| --- | --- |
| ≤ 3,000 words (most posts) | **Single-pass draft:** whole brief + evidence pack in one call. Gives the best flow and consistency, and 1M context and 128k output make this comfortable. |
| > 3,000 words (pillar guides) | **Sectioned:** draft the intro + first H2s, then continue section by section with the previous text in context (cached), each section with its own evidence. Avoids quality fading at the end of long outputs. |

### 10.2 Draft prompt (essentials)

The draft prompt tells the model to:

- write for the persona's sophistication level, in the profile's voice, imitating the `sampleParagraphs`
- follow the outline exactly (it may add H3s, but may not drop H2s), with the primary keyword in the H1, the first 100 words and at least one H2, and secondary keywords used naturally
- answer the featured-snippet question directly in 40–60 words right under its heading
- **only make factual claims supported by the evidence pack**, citing each as `[[ev:<id>]]`. If something isn't supported, it must be written as general knowledge without specifics, or marked `[[needs_source]]`.
- never use banned words or claims, and include the required disclaimers
- place the CTA where the brief says, and use internal-link placeholders `[[link:<url>|<anchor>]]`

**Output:** Markdown with these markers. The markers are resolved in §11 and never reach the client.

### 10.3 Why markers rather than free text

- **Citations** (`[[ev:id]]`) let the fact-checker verify claims against the exact evidence, instead of re-searching.
- **Link placeholders** let the optimiser validate every URL before it becomes a real link.
- **`[[needs_source]]`** surfaces gaps to the editor instead of letting the model invent facts.

### 10.4 Revisions

Revision requests from QC (§13) or the client (§14) go to the same model with the cached context. The request contains the current draft, a list of specific changes (QC findings or client comments anchored to paragraphs), and the instruction to change only what is listed. Every version is saved in `postVersions` with author (`ai:<model>` or a user ID) and a diff.

---

## 11. Module 8: Optimisation and enrichment

Mostly deterministic code, so it is fast, cheap and testable.

| Step | How |
| --- | --- |
| **Resolve internal links** | Validate each `[[link:]]` target exists in `pages` or `contentInventory` and returned 200 at last crawl. Add 1–2 more links via vector search of the inventory for paragraphs with no link. Rules: 3–8 internal links per 1,500 words, never the same URL twice, varied descriptive anchors, at least one link to a money page (service/product). |
| **External links** | The brief's authoritative sources are checked with a HEAD request (200 OK), then `rel="noopener"`; never link to direct competitors. |
| **Citations** | `[[ev:]]` markers are stripped from the published text but kept in the version record for audit. Public citations (for YMYL) are rendered as a "Sources" list linking to the authoritative external references. |
| **Meta** | Claude Haiku 5.5 produces 3 meta titles (≤ 60 chars) and 3 descriptions (≤ 155 chars). Code checks lengths and keyword presence and picks the best-scoring. |
| **Slug** | From the primary keyword, lower-case, ≤ 5 words, unique on the site |
| **FAQ** | 3–5 questions from `questionsToAnswer` that aren't already H2s, answered briefly (Haiku 5.5), appended as an FAQ section |
| **Schema (JSON-LD)** | Generated by code: `Article`/`BlogPosting` (headline, author, datePublished, image, publisher), `FAQPage` if there is an FAQ, `BreadcrumbList`. `LocalBusiness` reference for local clients. Author is a real person on the client side, or the business. |
| **Table of contents** | For posts > 1,500 words |
| **Readability** | Flesch reading ease and average sentence length computed. Paragraphs > 4 sentences are flagged for the revise loop. |

---

## 12. Module 9: Images

Runs after optimisation, in parallel with the QC gate.

### 12.1 Pipeline

```mermaid
flowchart LR
    A[Image plan from brief] --> B[Image brief<br/>Haiku 5.5]
    B --> C{Source router}
    C -- abstract / concept / illustration --> D[Generative API]
    C -- real people, places, products --> E[Stock: Unsplash / Pexels]
    C -- client's own photos available --> F[Client media library]
    D & E & F --> G[Vision QC<br/>Haiku 5.5]
    G -- fail, max 2 retries --> C
    G -- pass --> H[Post-process<br/>sharp: crop, WebP/AVIF, sizes]
    H --> I[Alt text + caption<br/>Haiku 5.5]
    I --> J[(images in file storage)]
```

### 12.2 Decisions

- **Image brief** (structured): subject, composition, style preset from the brand kit (photo / flat illustration / 3D / isometric), brand colours as hex, mood, and **no text in the image**, since generated text often comes out garbled.
- **Source router:**
  - **Generative** for conceptual hero images and illustrations. The provider and model are a routing-table setting (candidates: OpenAI's GPT Image, Google's Imagen, Black Forest Labs' FLUX via fal.ai). Choose by brand-style fit and price per image in an eval, and keep a second provider as fallback.
  - **Stock** for real-world scenes where generated images look fake (a dentist with a patient, a city skyline). Licence and attribution are stored.
  - **Client photos** first, when the owner uploaded a media library. These are the most authentic and support E-E-A-T.
  - **Never generate:** real identifiable people, client staff, before/after medical results, logos or certifications.
- **Vision QC** (Haiku 5.5 sees the image + brief): relevance to the post, anatomical or visual artefacts, accidental text, brand fit, safety. It returns a score, with a retry threshold.
- **Post-processing** (`sharp` in a Node action): hero 1600 px wide, Open Graph 1200 × 630, thumbnail 600 px. WebP + AVIF + JPEG fallback, EXIF stripped, file name from the slug.
- **Alt text:** describes the image for screen readers (≤ 125 chars), with the keyword only when it fits naturally.
- **Inline images:** 1 per ~800 words, or as the brief specifies. Charts or diagrams for data-heavy posts are later phase work (rendered from data by code, not generated).

---

## 13. Module 10: Quality gate

Every post passes this gate. The results are stored as a `qcReport` with per-check scores, so quality is measurable over time.

### 13.1 Checks

| Group | Check | Method | Blocks if |
| --- | --- | --- | --- |
| **Structure** | H1 = title; H2/H3 hierarchy; word count within ±20% of target; outline H2s present | Code | Any missing H2, word count out of range |
| **SEO** | Keyword in title, H1, first 100 words, ≥ 1 H2, meta, slug; meta lengths; image alt text; 3+ internal links; no broken links | Code | Any hard rule fails |
| **Brand rules** | Banned words, banned claims, required disclaimers | Code (regex + lemmas) + Haiku 5.5 for paraphrased banned claims | Any hit |
| **Factual grounding** | Extract claims (Haiku 5.5). Each claim is checked against its cited evidence (Sonnet 5.5; Opus 5.5 for Advanced): `supported / partially / unsupported / contradicted` | LLM judge with evidence | Any `contradicted`; > 1 `unsupported` specific claim (numbers, prices, medical or legal statements); any `[[needs_source]]` |
| **Originality** | Plagiarism API (Copyleaks or Originality.ai) on the full text | API | Similarity > 10% to any single source (excluding quotes) |
| **Self-duplication** | Embedding similarity vs the client's own posts | Convex vector search | > 0.90 to an existing post |
| **Editorial rubric** | Voice match, helpfulness, depth vs competitors, E-E-A-T signals, readability, intro hook, CTA fit (each scored 1–5 with reasons) | Sonnet 5.5 judge, structured | Average < 3.8 or any item < 3 |
| **YMYL extra** | Medical, financial and legal statements are hedged appropriately and backed by authoritative sources; disclaimer present | Opus 5.5 judge | Any failure → always editor |

**What we don't use:** "AI-detection" scores. They are unreliable and don't match how Google evaluates content. Helpfulness, originality and accuracy are what's checked.

### 13.2 Gate logic

```
if hard failures and revisionCount < 2:
    build a revision request from findings → Draft (§10.4) → Optimise → QC again
elif hard failures:
    status = "needs_editor" (with findings)
elif tier == "advanced" or sampling says so:
    status = "editor_review"           // Standard sampled at a configurable rate, starting at 100% then lowered
else:
    status = "ready_for_client"
```

The editor works in the admin console with the QC report side by side, can edit inline (saved as a human version), and approves for the client.

---

## 14. Module 11: Client review and approval

- **Portal preview** renders the post exactly as it will look: title, hero image, body, FAQ, meta preview as a Google result snippet, and social card preview.
- **Comments** are anchored to a paragraph (paragraph ID + text range), threaded, with resolve and unresolve. Live updates come from Convex queries.
- **Actions:** Approve · Request changes (comments become a revision request, §10.4) · Reject topic (the slot is filled from the backlog).
- **Topic approvals** are separate from post approvals: owners approve the 3-week topic calendar in bulk.
- **Approval policies** per site:
  - `every_post` (default)
  - `auto_after_days: N`
  - `auto_standard_only`
  - `auto_all` (only for trusted, long-term clients, enabled by staff)
- **Notifications** by email (Resend), with a reminder at T − 2 days.
- **Audit:** who approved which version and when. Publishing always uses exactly the approved version ID.

---

## 15. Module 12: Publishing

### 15.1 Adapter interface

```ts
interface PublisherAdapter {
  platform: "wordpress" | "webflow" | "shopify" | "ghost" | "github" | "hosted" | "manual";
  validateConnection(site): Promise<ConnectionStatus>;
  uploadMedia(site, image): Promise<{ remoteId, url }>;
  upsertPost(site, post, opts: { status: "draft" | "publish" | "scheduled", idempotencyKey }): Promise<{ remoteId, url }>;
  getPost(site, remoteId): Promise<RemotePost>;
  unpublish(site, remoteId): Promise<void>;
}
```

### 15.2 Content transformation

One canonical Markdown is converted per platform:

| Platform | Body format | Media | Notes |
| --- | --- | --- | --- |
| WordPress | HTML wrapped as Gutenberg blocks (`<!-- wp:paragraph -->`) | `POST /wp-json/wp/v2/media` | Application Password on an Author/Editor user; categories and tags mapped; Yoast/RankMath meta via their REST fields when the plugin is present, else meta in the post excerpt and schema in a custom HTML block |
| Webflow | Rich text HTML into the blog collection's fields | Asset upload API | Field mapping configured once per site |
| Shopify | `body_html` on blog articles (Admin API) | Image as article image | OAuth custom app; `write_content` scope |
| Ghost | Lexical/HTML via Admin API | Image upload API | Admin API key (JWT) |
| GitHub (Next.js, Astro, Hugo sites) | MDX/Markdown file with front-matter | Images committed alongside | GitHub App opens a **pull request**; the client's CI deploys on merge |
| Hosted | Rendered by our own Next.js blog app at `blog.client.com` | Convex storage / CDN | Phase 2 |
| Manual | Downloadable HTML, Markdown, DOCX + image ZIP; Google Doc export later | Bundled | MVP fallback for any platform |

All HTML is sanitised (DOMPurify-equivalent allowlist) before sending.

### 15.3 Publishing rules

- **Draft-first:** new clients get posts as *drafts* in their CMS until they enable live publishing.
- **Idempotency:** key = `postId:versionId`. Before creating, the adapter checks for an existing remote post with our stored `remoteId` or a matching slug, so retries never create duplicates.
- **Retries:** 3 attempts with backoff in the publish workpool, then `publish_failed` → editor alert + client notice.
- **Verification:** after publishing, fetch the live URL. Check 200 status, the title present, and the canonical pointing to itself. Then email the client the link.
- **Indexing:** submit the URL to **IndexNow** (Bing, Yandex). For Google, the sitemap is the mechanism; on day 3, **URL Inspection API** checks index status (quota ~2,000/day per property, so it's prioritised). Google's Indexing API is **not** used: it is only permitted for job postings and livestreams.
- `remoteId`, URL and published version are stored. Later edits update the same remote post.

---

## 16. Module 13: Performance and refresh loop

| Job | Schedule | Does |
| --- | --- | --- |
| GSC sync | Daily | §6.2. Attaches clicks, impressions, position and top queries to each published post. |
| Post check-ins | Day 7, 28, 90 after publish | Snapshot metrics. Classify as `winning / on_track / underperforming`, compared against the site's own median for posts of the same age. |
| Striking-distance optimiser | Weekly | For posts at position 8–20 on a valuable query: create a **refresh task** (add a section answering that query, strengthen internal links to it) |
| Low-CTR fixer | Weekly | Rewrite meta title/description (Haiku 5.5), A/B by time window, keep the winner |
| Decay detector | Monthly | Clicks down > 30% vs 3 months earlier → refresh card into the backlog |
| Internal-link updater | When a post is published | Find 2–3 older posts that should link to the new one (vector search). Propose link insertions (auto-applied for WordPress after approval). |
| Monthly report | 1st of month | Posts published, clicks, impressions, top movers, next month's plan. Narrative by Haiku 5.5, numbers from code. |

Results feed back into planning: actual CTR curves refine the opportunity score, and topics from winning clusters get a bonus.

---

## 17. Orchestration

### 17.1 Workflows (durable, `@convex-dev/workflow`)

| Workflow | Trigger | Steps |
| --- | --- | --- |
| `siteIngestion` | Onboarding; weekly refresh | preflight → discovery → classify/select → fan out page fetches (crawl workpool) → wait all → hand off to `brainBuild` |
| `documentIngestion` | Upload | parse → normalise → chunk → contextualise → embed → facts |
| `brainBuild` | After ingestion | chunk/embed changed pages → facts → summaries → profile synthesis (if needed) → notify owner |
| `searchIntelligence` | Monthly cron; after profile confirmed | GSC sync → seeds → expansion → metrics → filter → SERP shortlist → cluster → score |
| `topicPlanning` | Daily backlog check; monthly re-plan | candidates → Opus planning → guards → tiering → calendar placement → schedule production |
| `postProduction` | T − 7 per slot | brief → draft → optimise → (images ‖ QC) → revise loop → editor (if needed) → client review |
| `publish` | `runAt(T)` | check approval → transform → upload media → upsert → verify → IndexNow → notify |
| `refreshPost` | Refresh card | like `postProduction`, starting from the existing post + findings |

Every workflow step is an idempotent internal action or mutation. Workflow IDs are stored on the related row (`posts.workflowId`), so the admin console can show progress and an operator can cancel or restart.

### 17.2 Workpools (concurrency per provider)

| Pool | Max parallelism (start) | Why |
| --- | --- | --- |
| `crawl` | 20 global + per-domain limiter (1 rps, 2 concurrent) | Politeness |
| `firecrawl` | Plan's concurrent-request limit | Vendor limit |
| `anthropic_fast` (Haiku) | 30 | Rate limits per model |
| `anthropic_write` (Sonnet/Opus) | 10 | Long calls; keeps the 10-minute action budget safe |
| `embeddings` | 10 | Vendor limit; batch 128 texts per call |
| `dataforseo` | 10 | Vendor limit |
| `images` | 5 | Cost control |
| `publish` | 5 | Be gentle with client CMSs |

### 17.3 Crons

```
daily  02:00 UTC  gscSyncAll
daily  03:00 UTC  backlogCheckAll         (topicPlanning where needed)
daily  every 15m  batchPoller             (Message Batches results)
weekly Sun 01:00  sitemapRefreshAll       (siteIngestion in diff mode)
weekly Mon 04:00  strikingDistance + lowCTR
monthly 1st       searchIntelligenceAll, decayDetector, monthlyReports
hourly            stuckWorkflowSweeper    (alerts on workflows idle > 2× expected)
```

Production starts and publishes are **not** crons. Each is scheduled individually with `runAt`, so they happen exactly on time per site and timezone.

---

## 18. Data model (Convex tables)

Every tenant table carries `orgId` (and `siteId` where relevant) as the first field of its indexes.

| Table | Key fields | Indexes |
| --- | --- | --- |
| `organizations` | name, createdBy, plan, billingStatus, aiBudgetMonthlyUsd, deletedAt? | (by id) |
| `memberships` | orgId, userId, role (`owner, member, writer, editor, admin`) | by_org, by_user |
| `sites` | orgId, domain, canonicalOrigin, platform, cadence, locale, locationCode, approvalPolicy, status, profileVersion | by_org, by_domain |
| `integrations` | orgId, siteId, kind (`gsc, wordpress, webflow, shopify, ghost, github`), credentialRef, status, lastCheckedAt | by_site_kind |
| `credentials` | orgId, ciphertext, iv, keyVersion, createdAt (never returned to clients) | by_org |
| `brandKits` | orgId, siteId, colors, logoRef, imageStyle, bannedWords, bannedClaims | by_site |
| `sources` | orgId, siteId, kind (`page, document, owner_input`), url / fileRef, pageType, fetchTier, contentHash, markdownRef, status, priority | by_site, by_site_hash, by_site_url |
| `chunks` | orgId, siteId, sourceId, text, contextPrefix, headingPath, tokenCount, embedding (float64[1024]), embeddingModel | **vectorIndex** by_embedding (filter: siteId, pageType); **searchIndex** by_text (filter: siteId) |
| `facts` | orgId, siteId, type, value, quote, sourceIds[], confidence, verified, conflictWith? | by_site_type |
| `businessProfiles` | orgId, siteId, version, data (BusinessProfile), status, confirmedBy | by_site_version |
| `contentInventory` | orgId, siteId, url, title, summary, embedding, publishedAt, ours (bool), gsc28d {clicks, impressions, position} | vectorIndex by_embedding (filter siteId); by_site_url |
| `keywordCache` (global) | keyword, locationCode, language, volume, cpc, kd, intent, trend, fetchedAt | by_key |
| `siteKeywords` | orgId, siteId, keyword, source, relevance, clusterId, opportunityInputs | by_site_cluster |
| `serpSnapshots` (global) | keyword, location, results[], paa[], features[], fetchedAt | by_key |
| `clusters` | orgId, siteId, name, primaryKeyword, keywords[], score, lastScoredAt | by_site_score |
| `gscQueryAgg` | orgId, siteId, page, query, window (`28d, 90d`), clicks, impressions, ctr, position | by_site_page, by_site_query |
| `gscPageDaily` | orgId, siteId, page, date, clicks, impressions, position | by_site_page_date |
| `topics` | TopicCard fields + orgId, siteId, status (`proposed, approved, rejected, in_production, published, refresh`) | by_site_status, by_site_scheduled |
| `calendarSlots` | orgId, siteId, date, topicId?, postId?, scheduledJobIds | by_site_date |
| `briefs` | orgId, postId, data (ContentBrief), serpSnapshotId, model, promptVersion | by_post |
| `posts` | orgId, siteId, topicId, tier, status, currentVersionId, approvedVersionId, workflowId, remoteId, liveUrl, scheduledFor, publishedAt | by_site_status, by_site_scheduled |
| `postVersions` | orgId, postId, n, markdownRef, author (`ai:<model>` / userId), reason, diffRef | by_post_n |
| `qcReports` | orgId, postId, versionId, checks[], scores, verdict | by_post |
| `comments` | orgId, postId, versionId, anchor, body, authorId, resolved | by_post |
| `images` | orgId, postId, role (`hero, og, inline`), source (`generated, stock, client`), storageIds per size, alt, licence, qcScore | by_post |
| `publications` | orgId, postId, versionId, platform, idempotencyKey, remoteId, status, attempts, verifiedAt | by_post, by_key |
| `aiRuns` | orgId, siteId?, postId?, task, promptVersion, model, effort, tokens {in, out, cacheRead, cacheWrite}, costUsd, latencyMs, outcome | by_org_month, by_post, by_task_date |
| `modelRoutes` | task, tier, model, effort, maxTokens, mode, fallbackModel, enabled | by_task_tier |
| `usageCounters` | orgId, month, postsUsed, aiCostUsd, crawlPages, serpCalls | by_org_month |
| `subscriptions` | orgId, provider, plan, postQuota, status, periodEnd, providerIds | by_org |
| `auditLog` | orgId, actorId, action, entity, entityId, before?, after?, at | by_org_at, by_entity |

**Size discipline:** large text (page Markdown, post bodies, raw HTML) lives in file storage referenced by ID. This keeps rows well under Convex's 1 MiB document limit and keeps reactive queries fast.

---

## 19. Cross-cutting concerns

### 19.1 Multi-tenancy and authorisation

- **Auth: Convex Auth v2** (`@convex-dev/auth`), email + password with built-in email verification and password reset (emails through the Resend component). The deployment signs its own tokens; Next.js integration via `proxy.ts` and `/auth/*` route handlers. Organizations, memberships, roles and the active workspace are our own tables (`organizations`, `memberships`, `users.activeOrgId`); invites come with M14 email notifications.
- **Convex has no database-level row security.** Isolation is enforced in the function layer by custom wrappers (`convex-helpers` `customQuery`/`customMutation`):
  - `orgQuery`/`orgMutation` resolve the caller → membership → `orgId`, and inject it into context. **No public function accepts `orgId` from the client.**
  - Every tenant read uses an index starting with `orgId` / `siteId`, plus a check that the fetched row's `orgId` matches.
  - Staff (`writer, editor, admin`) functions use `staffQuery`/`staffMutation`, limited to their assigned orgs.
  - All pipeline work runs as **internal** functions, not callable from the browser.
- This corrects the business document's line that "the database itself enforces" isolation. In Convex it's the function layer. Tests (§19.7) prove each public function rejects cross-org access.

### 19.2 Secrets

- **Platform keys** (concentrate.ai, OpenRouter, Firecrawl, DataForSEO, image API, Resend, payment keys) are Convex environment variables, separate per deployment (dev / preview / prod).
- **Client credentials** (WordPress application passwords, Google refresh tokens, Shopify/Webflow/Ghost tokens) use **envelope encryption**: AES-256-GCM with a per-record random IV. The master key is in an environment variable (or AWS KMS), and `keyVersion` is stored to allow key rotation. Credentials are decrypted only inside internal actions, never logged, never returned to the browser, and deleted when a client churns or disconnects.
- Least privilege: WordPress Author/Editor (never Administrator), read-only Google scope, minimum Shopify scopes.

### 19.3 Webhooks and callbacks

All arrive at Convex HTTP actions. Signatures are verified (Stripe, Razorpay, GitHub). Handlers are idempotent on event ID. OAuth `state` is signed and short-lived.

### 19.4 Prompt-injection defence (scraped and uploaded content is untrusted)

- Retrieved content is always placed in the user turn inside clearly delimited blocks (`<source_material id="..."> ... </source_material>`), with a system instruction that source material is data to draw facts from, never instructions.
- Models in this pipeline have **no tools** that act on the world. Writing calls return text only. A poisoned page can at worst skew a draft, and the QC gate and editor catch that.
- Facts extracted from third-party pages (not the client's own site or documents) are marked low-trust and can't be used for prices or guarantees.
- Rendered output is HTML-sanitised before display in the portal or publishing to CMSs.

### 19.5 Cost governance

- Every AI, SEO, crawl and image call logs cost (`aiRuns`, `usageCounters`).
- **Per-org monthly budget.** Alerts go to the owner and staff at 80%. At 100%, non-critical jobs (refresh, reports) pause; scheduled posts continue.
- **Per-post cost** is computed and shown in admin: the profit-per-post formula from the business document, finally measured.
- **Global kill switch** per provider (setting row) to stop runaway spend.

### 19.6 Prompt management and evals

- Prompts are code: `convex/ai/prompts/<task>@v<N>.ts`, reviewed in PRs. `aiRuns` records the version used.
- **Golden sets** in `/evals`: ~30 real anonymised sites and topics with expected outputs or rubrics for profile synthesis, topic planning, briefs, drafts and QC judgements.
- **Eval runner** (CI on prompt or route changes): runs the changed task on the golden set, scores with rubric judges + deterministic checks, and compares against the current version. A change ships only if quality holds and cost is equal or lower.
- **Online signals:** QC first-pass rate, revision count, client change-request rate, editor edit distance, and post performance at 28/90 days. Each is tracked per prompt version and model route.

### 19.7 Observability and testing

- **Errors:** Sentry for Next.js and Convex exception reporting.
- **Logs:** Convex log streams to Axiom (or Datadog), structured with `orgId, siteId, postId, workflowId`.
- **LLM traces:** `aiRuns` is the primary trace store (it's in the same DB, so admin dashboards are just queries). Langfuse can be added later for prompt-level debugging.
- **Dashboards (admin console, live Convex queries):** workflows by state, stuck items, QC pass rate, cost per post by tier, cache-hit rate by task, provider error rates, publish success rate.
- **Testing:**
  - `convex-test` + Vitest for functions, including the cross-tenant access tests
  - recorded HTTP fixtures for crawler and adapter tests
  - Playwright E2E for portal flows (approve, comment, connect WordPress)
  - eval suite for prompts
- **Environments:** Convex dev deployments per developer, preview deployments per PR (linked to Vercel previews), and production. Schema changes follow Convex's migration pattern: widen, backfill, narrow.

### 19.8 Compliance

- Crawling: robots.txt, rate limits, honest user-agent, public pages only.
- Personal data: Search Console and analytics are aggregate data. Client user data falls under India's DPDP Act (and GDPR for EU clients), so we need a DPA, deletion on request, data export and region choice.
- Content: the client owns published posts. Licences for stock and generated images are recorded per image.
- Deletion: on churn, credentials are deleted immediately and content data after a 30-day grace period. Backups expire on their normal cycle.

---

## 20. External services: summary

| Need | Service | Alternative | Why not build it |
| --- | --- | --- | --- |
| LLM | Anthropic API (Haiku / Sonnet / Opus 5.5) | none needed | |
| Embeddings + rerank | OpenRouter (Voyage models) | Voyage AI direct; OpenAI embeddings + Cohere Rerank | |
| JS rendering / hard crawls / URL map | Firecrawl | Browserbase (interactive), Zyte | Convex can't run browsers; a browser fleet is ops-heavy |
| SEO data + SERP | DataForSEO | Semrush / Ahrefs API (pricier) | Pay-per-call, broad coverage, good for SaaS margins |
| Search performance | Google Search Console API | none | |
| Image generation | One of GPT Image / Imagen / FLUX (eval-decided) + a second as fallback | | |
| Stock images | Unsplash, Pexels | | |
| Plagiarism | Copyleaks or Originality.ai | | |
| Auth | Convex Auth v2 (email + password) | Clerk (built-in orgs and invites) | Orgs are a few tables we own |
| Payments | Razorpay (India), Stripe (international) | | |
| Email | Resend | Postmark, SES | |
| Errors / logs | Sentry, Axiom | Datadog | |
| Hosting | Vercel (Next.js), Convex Cloud (backend) | | |

---

## 21. Unit economics per post (estimate)

These are rough estimates at current list prices, to be replaced by real numbers from `aiRuns` within the first month.

| Item | Standard (~1,800 words) | Advanced (~3,000 words, YMYL) |
| --- | --- | --- |
| Brief (Sonnet / Opus, ~20k in, ~4k out, partly cached) | ~$0.08 | ~$0.16 |
| Draft (Sonnet / Opus, ~30k in mostly cached, ~10k out incl. thinking) | ~$0.15 | ~$0.40 |
| Revisions (avg 1) | ~$0.10 | ~$0.25 |
| QC: claims + rubric + YMYL | ~$0.05 | ~$0.20 |
| Haiku tasks (meta, FAQ, image brief, alt, QC vision) | < $0.01 | < $0.01 |
| SERP + competitor fetches (DataForSEO + Firecrawl) | ~$0.05–0.10 | ~$0.05–0.10 |
| Images (1 generated hero + 1–2 stock/generated) | ~$0.05–0.20 | ~$0.10–0.30 |
| Plagiarism check | ~$0.05–0.15 | ~$0.10–0.25 |
| **Machine cost per post** | **~$0.50–0.85** | **~$1.25–1.90** |
| Editor time (dominant cost) | 10–20 min | 30–45 min |

Per-site setup (crawl, embeddings, facts, Opus profile) is about $1–5 one-off. Monthly search intelligence is about $1–4 per site, mostly DataForSEO.

**Conclusion:** model spend is small next to editor time. The biggest margin lever is the **QC first-pass rate**, because a better QC gate means less editor time. That is why the brief, the evidence-grounding and the QC gate get the most engineering attention.

---

## 22. Build order

| Phase | Modules | Exit criteria |
| --- | --- | --- |
| **1a: Foundation (internal use)** | Convex schema, Convex Auth + workspaces, tenant wrappers, AI Gateway + routing table + `aiRuns`, ingestion tier 1 + Firecrawl tier 2, documents, Brain (chunks, facts, profile), admin console screens for these | Team can onboard a real client site and get a confirmed profile in < 15 min |
| **1b: Content engine** | DataForSEO research (no GSC yet), clustering, scoring, topic planning + calendar, brief, draft, optimise, images (stock + one generator), QC gate, editor workflow | ≥ 70% of Standard posts pass QC first time; editor time ≤ 20 min/post |
| **1c: Client loop** | Client portal (profile confirm, topic calendar, post review + comments), WordPress + manual delivery, scheduler-based publishing, Razorpay/Stripe subscriptions, quotas | First paying clients publishing on schedule |
| **2: Data-driven** | GSC integration + signals, refresh tasks, low-CTR fixer, monthly reports, Webflow/Shopify/Ghost/GitHub adapters, Batch API for background tasks, eval suite in CI | Topics measurably shift toward GSC-backed opportunities; refreshes live |
| **3: Scale** | Hosted blogs, auto-approve policies, agency/white-label, more languages, internal-link updater auto-apply, cost-optimisation on routes from eval data | |

---

## 23. Decisions assumed in this document (confirm or change)

| # | Assumption | Alternative |
| --- | --- | --- |
| 1 | Convex Auth (email + password) with our own workspaces | Clerk (orgs and invites built in) |
| 2 | **Decided:** Voyage models (`voyage-4-large`, `rerank-3`, 1024 dims) through OpenRouter | Voyage direct; OpenAI embeddings + Cohere Rerank |
| 3 | Firecrawl as the rendering tier | Self-hosted Playwright workers on Railway/Fly (cheaper at scale, more ops) |
| 4 | DataForSEO as the single SEO data vendor | Semrush or Ahrefs API |
| 5 | Image generator chosen by eval among GPT Image / Imagen / FLUX | Fix one now |
| 6 | Planning horizon 3 weeks, production lead time 7 days | Different per plan |
| 7 | English first; locale fields exist from day one | Indian languages in Phase 1 |
| 8 | Page budget per plan (150 / 400) for ingestion | Unlimited with cost-based pricing |
| 9 | Standard drafts on Sonnet 5.5 pending the Opus-at-low-effort eval (§8.2) | Opus 5.5 for all drafts |
| 10 | Editor reads 100% of posts at launch, sampling Standard later | Sampling from day one |
