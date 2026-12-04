# M03: Onboarding & Integrations

**Status: M03.1–M03.4 built** (sites, URL check, wizard, settings, brand kit, competitors). This spec describes that code as implemented. **M03.5–M03.7** (Google OAuth, WordPress connect, health checks) wait until they're used (BUILD-PLAN), and `startIngestion` comes with M04.9.

**Purpose:** create a site and collect everything the pipeline needs before the first crawl: URL, cadence, locale, brand kit, competitors, approval policy, and connections to Google Search Console and the client's CMS.

**Depends on:** M00, M02. **Used by:** M04 (start ingestion), M07 (GSC), M08 (cadence, policy), M12 (brand kit), M15 (CMS).

**Architecture ref:** [architecture.md §3](../../architecture/architecture.md)

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/sites/schema.ts` | `sites`, `integrations`, `brandKits`, `competitors` (+ shared validators) |
| `convex/sites/rules.ts` | pure: `parseSiteUrl`, `validateCadence`, `parseLocale` / `locationCodeFor`, `validateTimezone`, `COUNTRIES`, `LANGUAGES`, `DEFAULT_CADENCE`, `SITE_TRANSITIONS` |
| `convex/sites/urlCheck.ts` | pure: `interpretFetch`, `interpretError` (owner-facing URL check result) |
| `convex/sites/actions.ts` | `validateUrl` (`"use node"`, safeFetch) |
| `convex/sites/public.ts` | `list`, `get`, `integrations`, `create`, `recheckUrl`, `update` |
| `convex/sites/internal.ts` | **`transitionSite`**, `recordUrlCheck`, `getForUrlCheck` |
| `convex/sites/staff.ts` | `list` (staff), `reviewQueue`, `decideReview` (admins) |
| `convex/brandKits/{rules,public}.ts` | `get`, `update`, `generateUploadUrl`, `setLogo`, `addMedia`, `removeMedia` |
| `convex/competitors/public.ts` | `list`, `add`, `remove` |
| `convex/lib/uploads.ts` | `claimUpload`, `deleteUpload` (+ `uploads` table in core schema) |
| `app/(portal)/sites/new`, `app/(portal)/sites/[siteId]`, `components/sites/*` | wizard, site page (settings, brand kit, competitors, connection cards) |
| `app/(admin)/admin/sites` | duplicate-domain review queue, sites overview |

## Tables

```ts
sites: {
  orgId, domain,                     // "example.com" (host without "www.")
  canonicalOrigin?,                  // "https://www.example.com", from the URL check
  platform?,                         // set by M04
  status,                            // onboarding | ingesting | ingest_failed | brain_review | active | paused
  cadence: { postsPerWeek, weekdays /* ISO 1=Mon..7=Sun, one post per day */, publishHourLocal },
  timezone,                          // IANA
  locale: { language /* ISO 639-1 */, countryCode /* ISO 3166 alpha-2 */, dataforseoLocationCode /* 2000 + ISO numeric */ },
  approvalPolicy, autoApproveDays?, publishMode, profileVersion?,
  urlCheck: { status: pending | ok | failed, checkedAt?, message?, httpStatus? },
  review?: { status: pending | approved | rejected, reason, decidedBy?, decidedAt? },   // cross-org duplicate domain
  createdBy, createdAt, updatedAt,
}  // indexes: by_org, by_org_domain, by_domain (global, staff/dedupe only), by_review_status

integrations: { orgId, siteId, kind, status, credentialId?, config, lastCheckedAt?, lastError? }  // by_site_kind
brandKits:   { orgId, siteId, logoStorageId?, colors, imageStyle, bannedWords, bannedClaims,
               requiredDisclaimers, mediaLibrary (≤ 50), updatedAt }                         // by_site
competitors: { orgId, siteId, domain, source: owner | derived, active, createdAt }           // by_site_domain
uploads:     { orgId, storageId, purpose, createdAt }   // core schema; by_storageId
```

`oauthStates` is added with M03.5, together with the signed-state design.

## Functions (built)

| Function | Type | Description |
| --- | --- | --- |
| `sites.public.create` | orgMutation (owner) | `{ url, cadence?, timezone, locale: { language, countryCode } }` → parse and normalise the URL, then validate locale, timezone and cadence. Rejects the same domain twice in the org and enforces `sites.maxPerOrg`. If another live org has the domain, the site is created with `review.status = pending`. Creates the site (`onboarding`, URL check `pending`) and a default brand kit, schedules `validateUrl`, and writes an audit row. |
| `sites.actions.validateUrl` | internalAction | `safeFetch` GET of the homepage, trying `https://domain` → `https://www.domain` → `http://domain` and stopping at the first HTTP answer. Records `canonicalOrigin` and the result (see below). |
| `sites.public.recheckUrl` | orgMutation | sets the check back to `pending` and runs it again (ignored while a check is under 20 s old) |
| `sites.public.update` | orgMutation (owner) | cadence, timezone, locale, approvalPolicy (+ `autoApproveDays` 1–30 for `auto_after_days`), publishMode; audits only the changed fields |
| `sites.public.get` / `list` / `integrations` | orgQuery | `get` takes the id as a string from the URL: malformed or unknown → `null`, another org's site → FORBIDDEN. `readyForIngestion` = onboarding + URL ok + no unresolved review. |
| `sites.internal.transitionSite` | internalMutation | the only writer of `sites.status`; validates against `SITE_TRANSITIONS` (state-machines.md) |
| `sites.staff.reviewQueue` / `decideReview` | adminQuery / adminMutation | pending duplicate-domain sites, with every org that has the domain; approve or reject (audited) |
| `sites.staff.list` | staffQuery | admins: all recent sites; other staff: one assigned org (`orgId`) |
| `brandKits.public.update` | orgMutation | colours (hex, normalised, ≤ 8), imageStyle, banned words/claims, disclaimers (trimmed, de-duplicated, bounded) |
| `brandKits.public.generateUploadUrl` / `setLogo` / `addMedia` / `removeMedia` | orgMutation | upload, then attach. The file is claimed for the org (`claimUpload`) and must be PNG/JPEG/WebP/GIF (no SVG): logo ≤ 2 MB, photos ≤ 10 MB, ≤ 50 photos. A rejected file is deleted and the call **returns** `{ ok: false, error }`, because throwing would roll the delete back. Another org's file → FORBIDDEN, and it is left untouched. |
| `competitors.public.list` / `add` / `remove` | orgQuery / orgMutation | `add` normalises to a domain, refuses the site's own domain, is idempotent and allows ≤ 20 active. `remove` deletes owner-added rows; derived ones (M07) are deactivated so derivation doesn't re-add them, and `add` reactivates them. |

**Permissions:** creating and configuring a site is for workspace **owners**. Any member can edit the brand kit and competitors.

**URL check results:**

| Result | Meaning |
| --- | --- |
| 2xx/3xx | `ok`, canonical origin = final origin after redirects |
| 401/403/406/429/503 | `ok` with a warning: the site blocks bots, so ingestion will use a browser fetch (M04 tier 2) |
| Redirect to another domain | `failed`: "Add X instead if that's your site" (`www.` either way is fine) |
| 404, other 4xx/5xx | `failed` |
| DNS failure | `failed`: "We couldn't find X" |
| SSRF block | `failed`: private address |
| Timeout, redirect loop | `failed` |

## Functions (not built yet)

| Function | Lands with | Description |
| --- | --- | --- |
| `sites.public.startIngestion` | M04.9 | Requires `readyForIngestion`; `transitionSite → ingesting`; starts `siteIngestion` with `startWorkflow` (M02). The portal button is in place but disabled. |
| `integrations.public.gscBeginAuth`, `http /oauth/google/callback`, `gscSelectProperty` | M03.5 | Google OAuth (scope `webmasters.readonly`, `access_type=offline`, `prompt=consent`); signed short-lived state; encrypted refresh token; property picker |
| `integrations.public.wpConnect` | M03.6 | `GET /wp-json/wp/v2/users/me?context=edit`; reject Administrator; encrypt and store |
| `integrations.public.disconnect` | M03.5/6 | delete credential, status `revoked` |
| `integrations.health.checkAll` | M03.7 | daily cron; on failure set `error` and email the owner |

## Process

1. **Create site** (`/sites/new`): the owner enters the URL, then the publishing days and hour (default Tue + Fri, 10:00), language, market and timezone. The defaults come from the browser.
2. **Validate URL:** the site page shows the detected canonical origin, or the reason it failed, with "Check again".
3. **Optional, any time later** (same page): brand kit, competitors, connections (cards; connect buttons arrive with M03.5/6), and documents (M05).
4. **Start ingestion** (M04.9). The portal shows live progress.

GSC and CMS are optional. Without GSC, M07 runs on DataForSEO only. Without a CMS, M15 uses manual delivery.

## Settings

`sites.maxPerOrg` (3; resolve per plan/org to raise it).

## External services & env vars

Google OAuth (M03.5): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`. The Google Cloud OAuth app needs **verification** for the sensitive `webmasters.readonly` scope before public launch, so start this early.

## Acceptance criteria

- [x] Creating the same domain twice in one org is rejected. A domain another org has is created with a pending staff review; ingestion is blocked until an admin approves (`/admin/sites`).
- [ ] GSC connect stores an encrypted refresh token and lists the user's properties. The token never reaches the browser. (M03.5)
- [ ] A WordPress application password for an Administrator is rejected with an explanation. (M03.6)
- [ ] Integration health check flips status to `error` when a token is revoked, and the owner is emailed. (M03.7)

## Tests

`convex/sites/sites.test.ts`:
- URL normalisation cases, cadence, locale / location codes, timezones, state machine, URL-check interpretation, brand kit rules
- create / duplicate / review / quota / update + audit / owner vs member
- uploads: type and size rejection deletes the file; another org's file can't be attached
- competitors
- a cross-tenant test over every public M03 function

Live check (Dec 2026, real network): example.com, github.com → ok. wikipedia.org, anthropic.com → ok with `www.` canonical origin. Unknown domain → "couldn't find".

Still to add with M03.5/6: OAuth state expiry and tamper, WP connect role checks (fixtures).

## Task checklist

- [x] **M03.1** Tables + `sites.create` + URL validation action
- [x] **M03.2** Onboarding wizard UI + site settings UI
- [x] **M03.3** Brand kit + media uploads
- [x] **M03.4** Competitors CRUD
- [ ] **M03.5** Google OAuth flow (begin, callback httpAction, property picker)
- [ ] **M03.6** WordPress connect + verification
- [ ] **M03.7** Integration health cron + notifications
