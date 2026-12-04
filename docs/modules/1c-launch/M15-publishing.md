# M15: Publishing

**Purpose:** publish the approved version to the client's platform at the scheduled time, without duplicates. It then confirms the post is live, submits it for indexing and notifies the client.

**Depends on:** M00 (crypto, safeFetch), M03 (integrations, publishMode), M10 (approved version), M11 (rendered, meta, schema), M12 (images), M02 (publishPool). **Used by:** M17, M06 (inventory: our posts).

**Architecture ref:** [architecture.md §15](../../architecture/architecture.md)

---

## Tables

```ts
publications: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), postId: v.id("posts"), versionId: v.id("postVersions"),
  platform: v.string(), idempotencyKey: v.string(),          // `${postId}:${versionId}`
  status: v.union(v.literal("pending"), v.literal("uploading_media"), v.literal("upserting"),
                  v.literal("verifying"), v.literal("live"), v.literal("failed")),
  remoteId: v.optional(v.string()), remoteMediaIds: v.optional(v.any()), url: v.optional(v.string()),
  remoteStatus: v.optional(v.union(v.literal("draft"), v.literal("publish"), v.literal("pr_open"))),
  attempts: v.number(), lastError: v.optional(v.string()),
  verifiedAt: v.optional(v.number()), indexNowAt: v.optional(v.number()),
  indexStatus: v.optional(v.string()), workflowId: v.optional(v.string()),
}).index("by_post", ["postId"]).index("by_key", ["idempotencyKey"]),

manualExports: defineTable({
  orgId: v.id("organizations"), postId: v.id("posts"),
  zipStorageId: v.id("_storage"), createdAt: v.number(),
}).index("by_post", ["postId"]),
```

## Adapter interface (`convex/publishing/adapters/types.ts`)

```ts
interface PublisherAdapter {
  platform: "wordpress" | "webflow" | "shopify" | "ghost" | "github" | "hosted" | "manual";
  validateConnection(ctx, integration): Promise<{ ok: boolean; detail?: string }>;
  uploadMedia(ctx, integration, image: ImageVariant): Promise<{ remoteId: string; url: string }>;
  findExisting(ctx, integration, { remoteId?, slug }): Promise<RemotePost | null>;
  upsertPost(ctx, integration, payload: PublishPayload, opts: { status: "draft" | "publish"; idempotencyKey: string }):
    Promise<{ remoteId: string; url: string; remoteStatus: string }>;
  unpublish(ctx, integration, remoteId: string): Promise<void>;
}
type PublishPayload = { title; slug; html; excerpt; metaTitle; metaDescription; schemaJsonLd;
                        heroMediaRemoteId?; categories?; tags?; authorRemoteId?; canonicalUrl? };
```

## Adapters

| Adapter | Phase | Implementation notes |
| --- | --- | --- |
| **wordpress** | 1c | Basic auth with application password. `POST /wp-json/wp/v2/media` (Content-Disposition filename), `POST /wp-json/wp/v2/posts` (`status`, `featured_media`, `categories`, `slug`, `excerpt`). Body as Gutenberg block HTML. SEO meta: Yoast or RankMath REST fields when the plugin is detected, else JSON-LD in a custom HTML block. Find existing by stored `remoteId`, then by `?slug=`. |
| **manual** | 1c | Build a ZIP (HTML, Markdown, DOCX via `docx` package, images, meta.json) → `manualExports`; email the download link; publication `live` after the client clicks "I published it" + URL (then verify). |
| **webflow** | 2 | CMS API v2: upload assets, create a collection item in the blog collection with field mapping stored in `integrations.config.fieldMap`, then publish the item. |
| **shopify** | 2 | OAuth app (`write_content`), Admin API: blog articles (`body_html`, image, `published`). |
| **ghost** | 2 | Admin API key → short-lived JWT, `POST /ghost/api/admin/posts/?source=html`, image upload. |
| **github** | 2 | GitHub App installation token: create branch → commit MDX + images to the configured content directory (front-matter from meta) → open PR; `remoteStatus: pr_open`; live when merged (webhook) + URL verified. |
| **hosted** | 3 | Own Next.js blog app renders from Convex; custom domain via Vercel domains API. |

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `publishing.workflow.start` | internalMutation (scheduled at slot T) | guard: post `approved` and `approvedVersionId` set (else apply M14 policy fallback); create `publications` (idempotent by key); start workflow |
| `publishing.workflow.publish` | workflow | load integration (decrypt in action) → upload media → `findExisting` → upsert (`draft` if `publishMode = draft_first`, else `publish`) → verify → IndexNow → schedule URL Inspection at +3 days → post `published` → inventory upsert (M06, `ours: true`) → notify (M14) |
| `publishing.verify` | internalAction | `safeFetch(url)` → 200, `<title>`/H1 contains title, canonical = self. Draft mode → verify via the API that the remote post exists instead. |
| `publishing.indexnow` | internalAction | `POST https://api.indexnow.org/indexnow` with the site key. Key file hosting: WordPress via plugin instructions or a page we publish; skip if unavailable. |
| `publishing.inspect` | internalAction (scheduled) | GSC URL Inspection (rate limited 2,000/day/property) → `indexStatus` |
| `publishing.public.retry` / `unpublish` | staffMutation | |
| `publishing.public.markManualPublished` | orgMutation | manual adapter completion |
| `http /github/webhook` | httpAction | PR merged → verify → live |

Google's Indexing API is **not** used (it only allows job postings and livestreams).

## Failure handling

- Retryable (5xx, timeouts, 429) → publishPool retries (3, 60 s backoff ×4).
- Auth failures (401/403) → integration `error`, publication `failed`, owner asked to reconnect, staff alerted. No retry until reconnected.
- After the final failure, post → `publish_failed`, editor alert + client notice with the reason.

## Acceptance criteria

- [ ] Running the publish workflow twice for the same version creates exactly one remote post.
- [ ] Draft-first site: post appears as a draft in WP with the featured image, slug, excerpt and SEO meta.
- [ ] Live site: published URL returns 200 within the workflow, and the client gets the email with the link.
- [ ] Revoked WP password → integration `error`, clear notice, no retry storm.
- [ ] Later edits update the same remote post (by stored `remoteId`).

## Env vars

`INDEXNOW_KEY` (per site or global) · GitHub App: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` · Shopify: `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`

## Task checklist

- [ ] **M15.1** Tables + adapter interface + registry
- [ ] **M15.2** Markdown/HTML → Gutenberg transformer
- [ ] **M15.3** WordPress adapter (media, posts, SEO plugin detection, findExisting)
- [ ] **M15.4** Manual export adapter (ZIP, DOCX)
- [ ] **M15.5** Publish workflow with idempotency
- [ ] **M15.6** Verification + IndexNow + scheduled URL Inspection
- [ ] **M15.7** Failure handling + notifications
- [ ] **M15.8** Phase 2: Webflow, Shopify, Ghost, GitHub adapters (+ M03 connect flows)
