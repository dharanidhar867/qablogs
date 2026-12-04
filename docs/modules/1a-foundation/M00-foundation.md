# M00: Foundation

**Status: built.** This spec describes the code as implemented. Auth is Convex Auth v2 (email + password).

**Purpose:** the base every other module builds on: Convex project setup, sign-in, workspaces (client organizations), tenant-safe function wrappers, encryption, safe HTTP fetching, settings, errors and audit log.

**Depends on:** nothing. **Used by:** every module.

**Architecture ref:** [architecture.md §2, §19](../../architecture/architecture.md)

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/convex.config.ts` | components (`auth`, `authEmail`, `authPassword`, `resend`) and typed env vars (`SITE_URL`, `RESEND_API_KEY`, `SENDER_EMAIL`, `SENDER_NAME`) |
| `convex/auth.config.ts` | `convexAuthProvider()`: the deployment signs its own tokens |
| `convex/auth.ts` | `setupConvexAuth` + `setupEmailPassword`; exports `signOut`, `refreshSession`, `isAuthenticated` and the email/password functions |
| `convex/schema.ts` | composes every module's tables |
| `convex/core/` | M00 tables (`schema.ts`) and functions: `users.ts` (auth callbacks), `orgs.ts`, `me.ts`, `staff.ts`, `settings.ts`, `credentials.ts`, `authz.ts` |
| `convex/lib/` | helpers every module uses (table below) |
| `convex/lib/node/` | Node-runtime helpers (`"use node"`): `safeFetch.ts`, `markdown.ts`. Import only from `"use node"` action files. |
| `convex/test.helpers.ts`, `convex/test.setup.ts` | convex-test with the auth components and a Resend stub. Helpers: `signUp` (real email/password flow incl. verification link), `seedOrg`, `seedStaff`, `client`, `expectAppError` |
| `lib/convexAuth.ts`, `lib/serverAuth.ts` | Next.js bindings: proxy, server provider, `/auth/*` handlers (sign-in allowlist) |
| `app/auth/{signin,refresh,signout}/route.ts` | Convex Auth route handlers (paths are fixed by the library) |
| `proxy.ts` | Next.js 16 proxy: refreshes the session; redirects signed-out users from `/dashboard` and `/admin`, signed-in users from `/sign-in` and `/sign-up` |
| `app/(auth)/` | `sign-in`, `sign-up`, `verify-email`, `reset-password`, `confirm-email-change` pages |
| `components/account/` | `RequireWorkspace` (pick/create workspace gate), `WorkspaceSwitcher`, `CreateWorkspaceForm`, `SignOutButton` |
| `app/(portal)/dashboard`, `app/(admin)/admin`, `app/(admin)/admin/settings` | portal home, staff org list, settings editor |

## Tables (`convex/core/schema.ts`)

Credentials, sessions and verified emails live inside the Convex Auth components, not in these tables.

| Table | Key fields | Indexes |
| --- | --- | --- |
| `organizations` | name, createdBy, plan (`starter, growth, premium, internal`), billingStatus, aiBudgetMonthlyUsd, createdAt, deletedAt? | |
| `users` | email? (copy of the primary verified email, refreshed on every sign-in), name?, isStaff, staffRole? (`writer, editor, admin`), activeOrgId?, createdAt, lastSignInAt? | by_email, by_isStaff |
| `memberships` | orgId, userId, role (`owner, member`) | by_org, by_user_org |
| `staffAssignments` | userId, orgId | by_user_org, by_org |
| `credentials` | orgId, kind, ciphertext (bytes), iv (bytes), keyVersion, createdAt, rotatedAt? | by_org, by_keyVersion |
| `settings` | scope (`global, plan, org, site`), scopeId?, key, value, updatedBy?, updatedAt | by_scope_key |
| `auditLog` | orgId?, actorId?, actor (`user, system`), action, entity, entityId, before?, after?, at | by_org_at, by_entity |

Client roles (`owner`, `member`) and staff roles (`writer`, `editor`, `admin`) are separate. Staff don't need memberships in client orgs: they reach them through `staffAssignments`, and admins reach every org.

## How sign-in, users and workspaces work

1. **Sign-up:**
   1. `signUpWithEmailPassword` stores the account and emails a verification link to `/verify-email?code=…`. The link expires in 10 minutes and must be opened in the same browser.
   2. Opening it calls `completeSignUpWithEmailPassword`, which creates the session.
   3. Our `createUser` callback (`core/users.ts`) inserts the `users` row.
2. **Every sign-in** runs `onSignIn`. It copies the primary verified email onto `users.email` and records `lastSignInAt`. If the email is in `BOOTSTRAP_ADMIN_EMAILS` (env, comma-separated) or the `auth.bootstrapAdminEmails` setting, the user becomes a staff admin.
3. **Password reset:** `/reset-password` sends a 10-minute link; completing it signs the user in. Password and email changes send security notifications.
4. **Workspaces:**
   - A signed-in user creates their business workspace (`core.orgs.create`) and becomes its owner; it becomes their active workspace.
   - `core.orgs.setActive` switches workspaces (membership checked).
   - Inviting teammates comes with M14 email notifications.
5. **`resolveOrgContext`** checks, in order:
   1. **No live session:** `getAuthUserId` returns null, so `UNAUTHENTICATED`. Sign-out revokes the session immediately.
   2. **No active workspace set:** use the only membership; otherwise `NO_ACTIVE_ORG`.
   3. **Active workspace set:** the membership must exist (`FORBIDDEN` otherwise), and it's re-checked on every call.
   4. **Deleted org:** `FORBIDDEN`.
6. **Next.js:**
   - `ConvexAuthNextjsServerProvider` (inside `<Suspense>` in the root layout, because it reads cookies) hydrates the client.
   - The refresh token stays in an httpOnly cookie.
   - `/auth/signin` only mints sessions for the allowlisted functions: sign-in, complete sign-up, complete password recovery.

## Library (`convex/lib`)

| File | Exports | Notes |
| --- | --- | --- |
| `functions.ts` | `orgQuery`, `orgMutation`, `orgAction`, `staffQuery`, `staffMutation`, `adminQuery`, `adminMutation` | convex-helpers custom functions. Org wrappers add `ctx.user, ctx.org, ctx.membership, ctx.role` and take no `orgId`. Staff/admin wrappers take an optional `orgId` arg (checked against assignment, or admin) and add `ctx.user, ctx.staffRole, ctx.org` (`null` without `orgId`). |
| `auth.ts` | `getCurrentUser`, `requireUser`, `getMembership`, `resolveOrgContext`, `resolveStaffContext` | session via `getAuthUserId` |
| `tenancy.ts` | `assertSameOrg(ctx, doc)`, `requireRole(ctx, ...roles)` | `NOT_FOUND` / `FORBIDDEN` |
| `errors.ts` | `appError(code, message, retryable?)`, `isAppError`, `isRetryable`, `ERROR_CODES` | `ConvexError<{ code, message, retryable }>` |
| `ids.ts` | `hashKey(...parts)` (sha256 hex), `normaliseUrl`, `domainOf` | |
| `audit.ts` | `audit(ctx, action, entity, entityId, before?, after?, orgId?)` | actor and org come from the wrapper ctx |
| `storage.ts` | `putText(ctx, text)`, `getText(ctx, id)` | actions only |
| `crypto.ts` | `encryptSecret`, `decryptSecret`, pure `encryptWithKey`/`decryptWithKey` | AES-256-GCM, random IV, AAD binds ciphertext to `orgId + kind`. Actions only. |
| `settings.ts` | `SETTINGS_DEFAULTS`, `getSetting(ctx, key, { siteId?, orgId?, plan? })`, `validateSettingValue` | site → org → plan → global → default |
| `node/safeFetch.ts` | `safeFetch(url, opts)`, `validateTarget`, `isBlockedAddress` | DNS checked and connection pinned to the checked IP, every redirect re-validated, ports 80/443, 10 s timeout, 5 MB cap, gzip/br/deflate |
| `node/markdown.ts` | `htmlToMarkdown`, `markdownToHtml`, `sanitizeHtml` | allowlist keeps `id`, `data-pid`; adds `noopener noreferrer` to new-tab links |

## Public functions

| Function | Wrapper | Purpose |
| --- | --- | --- |
| `auth.signUpWithEmailPassword`, `completeSignUpWithEmailPassword`, `signInWithEmailPassword`, `startPasswordRecovery`, `checkPasswordRecovery`, `completePasswordRecovery`, `changePassword`, `startChangeEmail`, `completeChangeEmail`, `signOut`, `refreshSession`, `isAuthenticated` | Convex Auth | sign-in flows (rate-limited per IP) |
| `core.me.session` | query | `signed_out / no_active_org / ok` with user and workspace summary, for the UI |
| `core.me.current` | orgQuery | the caller's user, org and role |
| `core.orgs.mine` / `create` / `setActive` | signed-in query / mutations | workspaces |
| `core.staff.listOrgs` | staffQuery | orgs the staff member can work on |
| `core.staff.listStaff` | adminQuery | |
| `core.staff.setStaffRole` | adminMutation | by email (user must have signed in once); admins can't demote themselves |
| `core.staff.assign` / `unassign` | adminMutation (`orgId` = target org) | |
| `core.settings.list` | staffQuery | defaults + overrides |
| `core.settings.set` / `remove` | adminMutation | validated, audited |

**Internal functions:**
- `core.users.createUser` / `onSignIn`: auth callbacks
- `core.credentials.insert/get/remove/replaceCiphertext/listOlderThan`
- `core.credentials.rotate`: run `npx convex run core/credentials:rotate` after adding `CREDENTIALS_KEY_V{n+1}` and bumping `CREDENTIALS_KEY_CURRENT`
- `core.authz.resolveOrgForAction`

## Env vars (Convex deployment)

**Typed** (declared in `convex.config.ts`): `SITE_URL` (`http://localhost:3000` in dev), `RESEND_API_KEY`, `SENDER_EMAIL`, `SENDER_NAME`.

**Read via `process.env`:**
- `CREDENTIALS_KEY_V1`: 32 bytes, base64
- `CREDENTIALS_KEY_CURRENT`: e.g. `1`
- `BOT_USER_AGENT`
- `BOOTSTRAP_ADMIN_EMAILS`: optional

There are no auth signing keys to set: Convex Auth uses the deployment's own key.

## Tests

`npm test` runs convex-test with the real auth components. Two pieces of test setup:
- **Resend stub:** captures the outgoing verification email, and the helper reads the code from its link.
- **`vitest.config.mts`:** loads `.wasm` imports as compiled modules (for the Argon2 password hashing) and sets `CONVEX_CLOUD_URL`/`CONVEX_SITE_URL`.

## Acceptance criteria

- [x] Real email + password sign-up with verification creates the user and copies the verified email; wrong passwords are rejected; sign-out ends the session (`core/auth.test.ts`).
- [x] Workspaces: create (owner, active), switch only to own workspaces, name validation (`core/auth.test.ts`).
- [x] A user in org A can't reach org-B data; removing a membership or pointing `activeOrgId` elsewhere denies access immediately (`core/tenancy.test.ts`).
- [x] `safeFetch` blocks loopback, metadata, private ranges, IPv4-mapped IPv6, public-to-private redirects, `file://`, odd ports and credentials in URLs (`lib/node/safeFetch.test.ts`).
- [x] Key rotation re-encrypts credentials (`core/credentials.test.ts`); settings resolve site → org → plan → global → default (`core/settings.test.ts`).
- [x] Signed-out visits to `/dashboard` and `/admin` redirect to `/sign-in` (dev and production server checked).
- [ ] Manual, in a browser (needs `RESEND_API_KEY`): sign up, open the verification email, create a workspace, see the dashboard; a bootstrap admin sees `/admin` and saves a setting.

## Task checklist

- [x] **M00.1** Init Convex; `convex/schema.ts` composes module schemas
- [x] **M00.2** Convex Auth (email + password) config; Next.js provider, `/auth/*` routes, auth pages, route groups and `proxy.ts`
- [x] **M00.3** Users (auth callbacks), workspaces (create, switch) and memberships
- [x] **M00.4** `functions.ts` wrappers + `tenancy.ts` + cross-tenant test helper
- [x] **M00.5** `errors.ts`, `ids.ts`, `audit.ts`, `storage.ts`
- [x] **M00.6** `crypto.ts` with key versioning + rotation job
- [x] **M00.7** `safeFetch.ts` with SSRF tests
- [x] **M00.8** `settings.ts` + `SETTINGS_DEFAULTS` + admin settings screen
- [x] **M00.9** `markdown.ts` helpers with sanitiser tests
