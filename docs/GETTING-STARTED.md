# Getting started

Everything needed before writing the first line of code for [BUILD-PLAN.md](BUILD-PLAN.md) milestone 1.

## 1. Read first (in this order)

1. [business/business-model.md](business/business-model.md): what the product is and how it makes money (10 min)
2. [architecture/architecture.md](architecture/architecture.md) §1–2: the flow and the system shape (20 min)
3. [architecture/conventions.md](architecture/conventions.md): rules every module follows (10 min)
4. [architecture/state-machines.md](architecture/state-machines.md): status lifecycles (5 min)
5. The spec for the module you are about to build, under [modules/](modules/)

## 2. Tools

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | ≥ 20.9 (Next.js 16 requirement) | Node 24 works |
| npm | comes with Node | the repo uses `package-lock.json` |
| Git + GitHub | | branch per task ID, e.g. `m00-1-init-convex` |
| VS Code | | Convex and Tailwind extensions help |

The repo already has a Next.js 16 app (App Router, React 19, Tailwind 4, TypeScript) at the root. **Next.js 16 differs from older versions.** Read the relevant guide in `node_modules/next/dist/docs/` before writing app code (see `AGENTS.md`). For example, middleware is now `proxy.ts`.

## 3. Accounts to create, by phase

Create accounts only when their phase starts, except where marked **start early**.

| Service | Used by | Phase | Notes |
| --- | --- | --- | --- |
| Convex | everything | 1a | free tier is fine for dev; one project, dev + prod deployments |
| Vercel | hosting | 1a | connect the GitHub repo; preview deploys per PR |
| Sentry | M18.1 | 1a | one project for Next.js; add Convex's Sentry integration |
| concentrate.ai (LLM API) | M01 | 1a | all model calls (Claude via Anthropic/Bedrock/Azure routes). Set a spend limit on the key in its dashboard. Notes: docs/vendor/concentrate.md |
| OpenRouter | M06 | 1a | embeddings + rerank only (`mongodb/voyage-4-large`, `mongodb/rerank-3`); LLM calls stay on concentrate.ai. Add a small credit balance and set a spend limit on the key |
| Firecrawl | M04 | 1a | start on the lowest paid plan; check its concurrency limit for M02 pools |
| Google Cloud (OAuth app) | M03.5 | 2 | **start early, in 1a:** create the OAuth consent screen and submit for verification of the `webmasters.readonly` scope, which can take weeks |
| DataForSEO | M07 | 1b | pay-as-you-go; top up a small balance |
| Image generation (1–2 providers) | M12 | 1b | chosen in M12.5 |
| Unsplash, Pexels | M12 | 1b | free API keys; read Unsplash's attribution rules |
| Copyleaks or Originality.ai | M13 | 1b | |
| Resend | M00 (auth emails), M14 | 1a | needed for sign-up verification and password reset. For testing, sender `onboarding@resend.dev` can only email your own Resend account address; verify a domain (SPF/DKIM) to email anyone |
| Stripe, Razorpay | M16 | 1c | test mode first |
| Axiom (or Datadog) | M18.1 | 1a | Convex log streams need a paid Convex plan; until then use the Convex dashboard logs |

## 4. Where configuration lives

| Kind | Where | How |
| --- | --- | --- |
| Front-end config | `.env.local` (dev), Vercel env vars (prod) | `NEXT_PUBLIC_CONVEX_URL`, `CONVEX_DEPLOYMENT` (written by `npx convex dev`), `NEXT_PUBLIC_CONVEX_SITE_URL`, `NEXT_PUBLIC_SENTRY_DSN` |
| Backend secrets | Convex deployment env vars (separate for dev / prod) | `npx convex env set NAME value` or the Convex dashboard. **Never** put backend keys in `.env.local` or `NEXT_PUBLIC_*`. |
| Tunable settings | `settings` table (M00.8) | admin settings screen |
| Model choices | `modelRoutes` table (M01.1) | admin routes editor |
| Pool sizes, retries, rate limits | `convex/pools.ts`, `convex/limits.ts` (M02.1) | code change + deploy (vendor plan limits) |

**Backend env vars** (set as each module is built):

```
# M00
SITE_URL, RESEND_API_KEY, SENDER_EMAIL, SENDER_NAME (typed, see convex/convex.config.ts)
CREDENTIALS_KEY_V1, CREDENTIALS_KEY_CURRENT, BOT_USER_AGENT, BOOTSTRAP_ADMIN_EMAILS
# M01
CONCENTRATE_API_KEY
# M03 (phase 2)
GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
# M04
FIRECRAWL_API_KEY, (optional) BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID
# M06
OPENROUTER_API_KEY
# M07
DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD
# M12
<image provider keys>, UNSPLASH_ACCESS_KEY, PEXELS_API_KEY
# M13
COPYLEAKS_EMAIL, COPYLEAKS_API_KEY   (or ORIGINALITY_API_KEY)
# M14
(reuses RESEND_API_KEY, SENDER_EMAIL)
# M15
INDEXNOW_KEY; phase 2: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
# M16
STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET
```

Generate `CREDENTIALS_KEY_V1` as 32 random bytes, base64-encoded (e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`), and keep a copy in your password manager. Losing it makes stored client credentials unreadable.

## 5. Running the project locally

M00 (Foundation) is built. Dependencies are in `package.json`, so `npm install` is enough. The M02 components (`@convex-dev/workflow`, `workpool`, `rate-limiter`) are installed when M02 starts.

### 5.1 Convex

The repo is linked to the Convex project **`qablogs`** (team `quick-automate`) with a **cloud dev deployment** (`.env.local` has `CONVEX_DEPLOYMENT`, `NEXT_PUBLIC_CONVEX_URL`, `NEXT_PUBLIC_CONVEX_SITE_URL`). The Convex CLI account `main` is selected for this directory (`npx convex account list`).

Backend env vars already set on the dev deployment:
- `CREDENTIALS_KEY_V1`: generated. Copy it to your password manager from the dashboard → Settings → Environment Variables.
- `CREDENTIALS_KEY_CURRENT=1`
- `BOT_USER_AGENT`
- `SITE_URL=http://localhost:3000`

Production gets its own values when you first run `npx convex deploy`.

### 5.2 Sign-in emails (Convex Auth + Resend)

Auth is **Convex Auth** with email + password. There are no auth keys to generate; the only external service is Resend, for the verification and password-reset emails.

1. Create a Resend account and an API key.
2. On the Convex dev deployment, set (dashboard → Environment Variables, or `npx convex env set NAME value`):
   - `RESEND_API_KEY`: the key
   - `SENDER_EMAIL`: for testing, `onboarding@resend.dev` (it can only send to the email address of your Resend account). For real users, an address on a domain verified in Resend.
   - `SENDER_NAME`: optional, defaults to "Blog Engine"
   - `BOOTSTRAP_ADMIN_EMAILS`: your email, so your account becomes the first staff admin
3. Without `RESEND_API_KEY` the app still runs, but sign-up can't finish, because the verification email isn't sent.

### 5.3 Daily commands

```bash
npm run convex      # Convex dev: pushes convex/ on save, regenerates convex/_generated
npm run dev         # Next.js
npm test            # vitest: convex-test (edge runtime) + Node-runtime helper tests
npm run typecheck   # whole project
npm run build       # production build (Cache Components are on: request data must be inside <Suspense>)
```

### 5.4 First run check (end of milestone 1)

1. Sign up at `/sign-up` → open the verification email in the same browser → create your workspace → `/dashboard` shows it, with plan and your role.
2. With your email in `BOOTSTRAP_ADMIN_EMAILS`, `/admin` lists organizations and `/admin/settings` saves a setting (visible in `auditLog` in the Convex dashboard).

### 5.5 Orchestration check (milestone 2)

1. `/admin/workflows` → Demo fan-out: 100 jobs, `imagePool`, tick "Fail final step once" → Start. The run's progress bar moves, and the step view shows "max at once 5" (the pool's limit).
2. The run ends **failed** at `verify`. Press **restart**: it completes, and "job runs finished" stays at 100 (no job re-ran).

From the CLI: `npx convex run ops/demo:start '{"jobs":100,"pool":"imagePool","failVerifyTimes":1}'`, then `npx convex run ops/runs:restart '{"runId":"<id>"}'`. Other operator commands: `ops/runs:cancel`, `ops/stuck:sweep`.

### 5.6 Onboarding check (M03)

1. `/dashboard` → **Add a website** → enter your domain → pick days, language, market → **Add website**.
2. The site page shows "Checking…", then "Found your site at https://…" (or the reason it failed, with **Check again**).
3. Save publishing settings, add brand colours and a logo, add a competitor. Each change appears in `auditLog`.
4. Add the same domain from a second workspace: that site shows "our team will confirm", and `/admin/sites` lists it for approval.

### 5.7 Website reading check (M04)

1. Set the Firecrawl key on the dev deployment: `npx convex env set FIRECRAWL_API_KEY fc-…` (without it, JavaScript-only sites can't be read; everything else works).
2. On a site page whose check passed, press **Start reading my site**. The progress bar moves through "Checking your site → Finding your pages → … → Reading pages (n of N)".
3. When it finishes, **Pages we read** lists each page with its type and how it was read (WordPress API / direct / browser). `/admin/sites` → the domain shows discovery methods, counts, and **view** links to the stored Markdown.
4. One page by hand: `npx convex run ingestion/web/diagnose:page '{"url":"https://…"}'`.

Milestone 3 is done when three real sites read correctly: a WordPress site (WordPress API, no "browser" rows), a JavaScript-rendered site (escalates to "browser"), and a site without a sitemap.

### 5.8 Documents check (M05)

On a site page → **Documents and notes**: upload a PDF brochure, a Word price list and a spreadsheet. Each shows "Processing…", then "Ready" ("transcribed" for scanned PDFs, which uses the AI and shows up in `/admin/ai` spend). Add a note under "Things we should know about you". Renaming a program to `.pdf` should end in "Couldn't read".

**Tests on Windows:** run `npm test` from a terminal opened at `C:\QA\qablogs` (capital `C:`). With a lowercase `c:\` working directory vitest loads itself twice and every file fails with "failed to find the runner".

## 6. Working rules

- **One task ID per branch and PR.** Put the ID in the PR title, e.g. `M04.6 Tier 1 fetch + quality heuristics`, and tick it in [BUILD-PLAN.md](BUILD-PLAN.md) when merged.
- A PR is done when its slice of the module's **acceptance criteria** passes, tests included (cross-tenant tests for every public function).
- If you change a design decision, update the module spec and the architecture in the same PR. For larger choices, add a short note in `docs/decisions/` (what, why, alternatives).
- Use the AI Gateway for every model call, and settings rows for every threshold. No hard-coded model IDs or magic numbers (see conventions).
