# Blog Automation Service — Business Model and Architecture

Dec 4, 2026 · @QA

## Summary

**We write SEO blog posts for businesses and publish them on the business's own website.** The business gets steady, search-friendly content without hiring writers; we earn a monthly fee per client.

How it works in one breath: we read the client's sitemap to understand their business, research keywords, write posts with an AI model matched to the post's value, check quality, get the owner's approval, then publish to their site on a schedule.

Clients reach us two ways, and both feed the same pipeline:

- **Outbound (what we do today):** we pick a business, analyse its site, write sample posts and pitch them to the owner.
- **Inbound (the marketing website):** an owner finds our website, enters their site address, sees free blog ideas or a sample post, and signs up.

The plan is to keep doing outbound by hand while we build the website and the automated pipeline step by step. Every step can be done by a person first and handed to automation once its quality is proven.

## Business model

We sell a done-for-you blog: monthly plans priced by number of posts and post tier, with publishing included. Our main cost is AI and editor time per post, so matching the model to the post's value is what protects margin.

**Who we serve**

- Small and mid-sized businesses with a website but no time or team to blog (clinics, agencies, local services, SaaS, e-commerce stores).
- Marketing agencies that want blog content to resell under their own brand (later phase).

**What they get (value proposition)**

- Posts written for their business, based on what their own site already says.
- Keyword research done for them, so posts target searches people actually make.
- Published directly on their site, on a schedule, with no work on their side beyond approving.

**Two ways clients arrive**

| Channel | How it starts | Who does the work | Cost to win a client |
| --- | --- | --- | --- |
| Outbound | We choose a business and analyse its site | Our team finds the owner's contact, sends sample posts, follows up | Higher: samples are written before anyone pays |
| Inbound | Owner visits our website and enters their site address | The site runs the analysis and shows ideas or a sample automatically | Lower: the owner asked, and the sample is generated on demand |

**Service plans (structure; prices to be decided)**

| Plan | Posts per month | Post tier | Owner approval | Best for |
| --- | --- | --- | --- | --- |
| Starter | Few | Standard | Every post | Small local businesses |
| Growth | More | Mix of Standard and Advanced | Every post, or auto-approve | Growing businesses wanting traffic |
| Premium | Most | Advanced | Every post, with a strategy call | Competitive industries, expert topics |

Optional add-ons: refreshing old posts, extra images, translation, monthly performance report.

**Revenue and costs**

- Revenue: monthly subscription per client, plus add-ons.
- Costs per post: AI model usage, SEO data lookups, images, and editor review time.
- Fixed costs: hosting, tools, team salaries, marketing.

Profit per post is the price minus everything spent producing it:

```latex
\text{Profit per post} = \text{Price per post} - (\text{AI cost} + \text{SEO data cost} + \text{image cost} + \text{editor time cost})
```

Track this per tier from day one. It tells you which model to use for which tier, and whether outbound samples are paying for themselves.

## How it works end to end

Outbound and inbound clients enter differently but share one pipeline from site analysis to publishing. The numbers match the step table below.

&#91;embedded content: end-to-end flow · 2 entry routes, 10 steps\]

Read it top left to bottom left: steps 2 to 5 run left to right, then 6 to 9 come back right to left. Owners who ask for changes send the post back to writing.

## The pipeline step by step

Ten steps take a business from first contact to published posts. Steps 2 to 6 run the same way for outbound and inbound clients; only steps 1 and 7 differ.

| # | Step | What happens | Output | Today | Later |
| --- | --- | --- | --- | --- | --- |
| 1 | Lead comes in | Outbound: we pick a target business. Inbound: owner submits their site address on our website | A lead record with the site URL | Manual | Inbound form is automatic |
| 2 | Site analysis | Read the sitemap and key pages to learn what the business does and what it has already published | Site profile | Manual | Automated |
| 3 | SEO research | Find keywords the business can rank for, check competitors, spot topics they have not covered | Keyword list and topic ideas | Manual with SEO tools | Automated |
| 4 | Content plan and tier | Pick the topics, set each post's tier (Standard or Advanced), lay out a calendar | Approved topic list with tiers | Manual | Suggested by system, confirmed by a person |
| 5 | Writing | Brief and outline, then a draft written by the AI model chosen for that tier | Draft post with title, meta description, image | AI with a person prompting | Automated |
| 6 | Quality check | Editor checks facts, tone, SEO, originality; sends back if needed | Post ready for the owner | Manual | Automated checks + editor |
| 7 | Owner review | Outbound: sample posts sent in a pitch email. Inbound or signed client: preview in the client portal | Owner says yes, asks for changes, or says no | Email | Client portal |
| 8 | Onboarding | Owner picks a plan, pays, and connects their website (or chooses a hosted blog) | Active client with publishing access | Manual | Self-service in portal |
| 9 | Publishing | Post pushed to the owner's site at the scheduled time; live link checked | Live post on the client's site | Manual copy-paste | Automated |
| 10 | Report and repeat | Monthly summary of posts and results; next month's plan starts at step 3 | Report; next plan | Manual | Automated |

After the first month, a client loops through steps 3 to 10 each month. Step 2 reruns every few months, or when their site changes, to pick up new pages and services.

## Step 2 in detail: site analysis

The sitemap is a file most websites publish (usually at `site.com/sitemap.xml`) listing every page they want search engines to find. Reading it tells us what the business sells, how its site is organised and what it has already blogged about, without asking the owner a single question.

**How the analyser works**

1. **Find the sitemap.** Check `robots.txt` for its address, then try `/sitemap.xml` and `/sitemap_index.xml`. Large sites have a sitemap index that points to several smaller sitemaps; follow all of them.
2. **Sort the pages.** Group URLs by pattern into services, products, blog posts, locations, about and contact pages.
3. **Read the key pages.** Fetch the homepage, about page, main service or product pages, and the latest blog posts. Skip near-duplicates (tags, pagination).
4. **Build the site profile.** An AI model (an economy one is enough here) summarises the pages into a structured profile.
5. **Save and reuse.** The profile feeds keyword research, writing prompts and internal links in every later post.

**What the site profile contains**

| Field | Example | Used for |
| --- | --- | --- |
| Business type and industry | Dental clinic | Choosing topics and tier |
| Services or products | Implants, braces, whitening | Topics and internal links |
| Location served | Pune, India | Local keywords |
| Audience | Families, working adults | Tone and examples |
| Brand tone | Friendly, reassuring | Writing prompt |
| Existing blog topics | List of titles and URLs | Avoiding duplicates |
| Important pages to link to | Booking page, service pages | Internal links in every post |
| Content gaps | Services with no blog coverage | First topics to write |

**When there is no sitemap**

Some sites have none. The analyser then starts at the homepage and follows internal links a few levels deep. Sites built entirely in JavaScript may need a headless browser to read. If both fail, the owner fills a short form instead.

The analyser must respect `robots.txt`, crawl slowly, and identify itself honestly in its user-agent.

## Steps 3 and 4 in detail: SEO research and content plan

Keyword research turns the site profile into a list of searches the business can realistically win; the content plan picks which of those to write this month and at what tier.

**SEO research**

1. **Seed keywords** come from the site profile: each service, product and location becomes a starting phrase (for example "dental implants Pune").
2. **Expand** each seed through an SEO data API into related searches and questions people ask.
3. **Score** each keyword on search volume (how many people search it), difficulty (how hard it is to rank), and intent (looking to learn, compare or buy).
4. **Check competitors**: look at who ranks for those keywords today and what their posts cover.
5. **Remove overlaps** with the client's existing posts from the site profile.
6. **Group** related keywords into topic clusters, so one post targets one main keyword plus close variants.

**Content plan**

Each topic in the plan gets:

- Main keyword and supporting keywords
- Search intent and a suggested angle
- Tier: **Standard** or **Advanced** (rules in the next section)
- Target publish date
- Internal pages to link to

The plan covers one month. A person confirms it before writing starts; for outbound leads we pick only the two or three strongest topics to use as samples.

## Step 5 in detail: choosing the AI model by tier

A small component called the **model router** decides which AI model handles each task. It sends hard, high-value writing to top-tier models and routine work to cheaper ones, so quality goes where it earns money.

| Model class | Example (Claude family; other providers have equivalents) | Used for |
| --- | --- | --- |
| Top tier | Claude Opus | Advanced posts: expert topics, long pillar articles, health, finance and legal subjects |
| Mid tier | Claude Sonnet | Standard posts, outbound sample posts, editing passes |
| Economy | Claude Haiku | Site profile summaries, outlines, meta titles and descriptions, alt text, classifying pages |

**How a post gets its tier**

A post is **Advanced** if any of these is true; otherwise it is **Standard**:

- The client is on the Premium plan.
- The topic is health, finance, legal or safety related, where errors can harm readers.
- The keyword is high-difficulty or high-value (worth a lot of traffic or leads).
- The post is a long pillar article or deeply technical.

**Rules for the router**

- Model names live in a settings table, not in code, because providers release new models often.
- Every AI call is logged with its model, tokens used and cost, so profit per post can be measured.
- If a model or provider fails, the router retries with a backup model of the same class.
- An editor can always override the tier on a single post.

## Steps 6 to 8 in detail: quality, owner approval and onboarding

No post reaches an owner without passing the quality check, and nothing is published without the owner's yes (unless they later switch on auto-approve).

**Quality check (step 6)**

- Automated: plagiarism check, fact-check pass by a second model, brand banned-words list, SEO checklist (keyword in title and headings, meta description, alt text, internal links).
- Human: an editor reads every post at first. Later, Standard posts can be sampled while Advanced posts are always read.

**Owner review (step 7): two paths**

|  | Outbound (we contacted them) | Inbound or signed client |
| --- | --- | --- |
| How they see posts | Pitch email with two or three sample posts as a preview link | Preview inside the client portal |
| What they can do | Reply yes, ask questions, book a call | Approve, request changes with comments, reject |
| If no reply | Up to two polite follow-ups, then stop | Reminder emails; post waits in "Client review" |
| If yes | Move to onboarding | Post goes to the schedule |

Finding the owner's contact for outbound: the site's contact page, the business's public profiles, or a contact form. Only use publicly listed business contacts.

**Onboarding (step 8)**

1. Owner creates an account in the client portal (invite link from us, or self sign-up from the website).
2. Picks a plan and pays.
3. Confirms the site profile we built and adds anything we missed.
4. Connects their website for publishing, or chooses a hosted blog or manual delivery.
5. Approves the first month's content plan.

The sample posts from outbound become the client's first published posts, so no work is wasted.

## System architecture

Three websites talk to one core backend; all slow work (crawling, research, AI writing, publishing, emails) runs as background jobs, so nothing a person clicks ever waits on an AI model or a client's website.

&#91;embedded content: system architecture · 5 layers, 19 components\]

The client's website appears twice in the story: its sitemap is read at the start, and finished posts are pushed to it at the end.

| Component | What it does | Pipeline steps |
| --- | --- | --- |
| Marketing website | Explains the service, shows samples and prices, runs the free "enter your website" check, captures enquiries | 1b |
| Client portal | Where clients approve or comment on posts, see the calendar, pay, and connect their site | 7, 8, 10 |
| Admin console | Where our team manages leads, outreach, writing and editing queues, clients and settings | All |
| Core API | The single entry point: login, roles, and all records (clients, sites, posts, plans) | All |
| Workflow engine | Moves each post through its states and decides who acts next | 4 to 9 |
| Scheduler | Starts jobs at the right time: publish dates, monthly plans, reports | 3, 9, 10 |
| Model router | Chooses the AI model for each task by tier and logs its cost | 2, 5, 6 |
| Site analyser | Reads the sitemap and key pages, builds the site profile | 2 |
| SEO research | Finds and scores keywords, checks competitors, drafts the content plan | 3, 4 |
| AI writer | Writes briefs, outlines and drafts using the routed model | 5 |
| Quality checker | Plagiarism, fact-check, banned words, SEO checklist | 6 |
| Media | Picks or generates images and writes alt text | 5 |
| Publisher | Sends posts to the client's website and confirms they are live | 9 |
| Outreach mailer | Sends pitch emails with samples and tracks replies | 7 (outbound) |
| Notifications | Emails and alerts to clients and staff | All |
| PostgreSQL, Redis, object storage, secrets vault | Store records, queue jobs, keep images, protect website logins | All |

## Step 9 in detail: publishing to client websites

The publisher has one plug-in (an "adapter") per website platform. Start with WordPress plus two fallbacks that work for any site, then add platforms as clients ask for them. The site analysis in step 2 usually reveals which platform a client uses.

| Platform | How we publish | What the client gives us | When |
| --- | --- | --- | --- |
| WordPress | WordPress REST API: create post, upload images | An application password on an Author or Editor account | MVP |
| Manual delivery | We send HTML, Markdown or a Google Doc; client pastes it | Nothing | MVP |
| Hosted blog | We host the blog; client points `blog.theirsite.com` or `/blog` to us | One DNS record or proxy rule | MVP |
| Webflow | Webflow CMS API, blog collection | API token | Phase 2 |
| Shopify | Shopify Admin API, blog articles | Custom-app access token | Phase 2 |
| Ghost | Ghost Admin API | Admin API key | Phase 2 |
| Code-based sites (Next.js, Hugo, Astro) | Add the post as a file in their GitHub repo via pull request | Install our GitHub App | Phase 2 |
| HubSpot, Contentful, Sanity, Strapi | Each platform's content API | API token | On request |

**Publishing rules**

- New clients start in **draft-first** mode: posts land as drafts in their CMS until they trust us to publish live.
- Every publish has a unique key, so a retry never creates a duplicate post.
- After publishing, the system opens the live link to confirm the post is really there, then emails the client.
- If publishing fails, it retries a few times, then alerts an editor.
- We store the platform's post ID so later edits update the same post.

## Data and technology

One PostgreSQL database holds everything; each client's rows are tagged with their organisation ID so no client can ever see another's data.

**Main data tables**

| Table | What it stores | Linked to |
| --- | --- | --- |
| Lead | Site URL, source (outbound or inbound), contact, status | Becomes an Organisation |
| Outreach | Emails sent, follow-ups, replies, outcome | Belongs to a Lead |
| Organisation | The client business: name, plan, billing status | Has Users, Sites |
| User | Email, role (client owner, client member, writer, editor, admin) | Belongs to an Organisation, or is staff |
| Site | Domain, platform, connection status, link to stored credentials | Belongs to an Organisation |
| SitePage | Each URL from the sitemap, its type and summary | Belongs to a Site |
| SiteProfile | Business type, services, audience, tone, content gaps | One per Site |
| Keyword | Keyword, volume, difficulty, intent, cluster | Belongs to a Site |
| Post | Title, body, tier, status, keyword, schedule, live URL | Belongs to a Site; has Revisions and Comments |
| Revision | Each version of a post and who wrote it (AI or person) | Belongs to a Post |
| Comment | Owner and editor feedback, approvals | Belongs to a Post |
| ModelRun | Model used, task, tokens, cost | Belongs to a Post or Site |
| Job | Background task, status, attempts, errors | Points at a Post or Site |
| Subscription | Plan, monthly post quota, payment IDs | Belongs to an Organisation |

**Recommended technology**

| Layer | Choice | Why |
| --- | --- | --- |
| Websites and portal | Next.js (React, TypeScript) | One framework for the marketing site, client portal and admin console; good for SEO |
| Backend API | NestJS (Node.js, TypeScript) | Same language as the front end; Python (FastAPI) is a fine alternative |
| Background jobs | Redis + BullMQ | Queues, retries and scheduled jobs |
| Database | PostgreSQL with pgvector | Data plus similarity search to catch duplicate topics |
| Crawling | Fetch + XML parser; Playwright for JavaScript-heavy sites | Sitemap and page reading |
| AI models | Provider APIs behind our model router | Swap models without code changes |
| SEO data | DataForSEO, Semrush or Ahrefs API | Keyword volume, difficulty, competitors |
| Images | Unsplash or Pexels API, or an image-generation API | Featured images with usable licences |
| Payments | Razorpay (India), Stripe (international) | Subscriptions and invoices |
| Email | Resend, Postmark or Amazon SES | Outreach and notifications |
| File storage | S3 or Cloudflare R2 | Images and exports |
| Hosting | Vercel for the websites; Railway, Render or AWS for the API and workers | Low maintenance early on |
| Secrets | A key-management service (for example AWS KMS) | Encrypting client website logins |

## Safeguards

Three things can hurt the business most: a bad post on a client's live site, a leaked website login, and outreach that breaks spam or privacy laws. Each has its own rules.

**Content quality**

- Thin, mass-produced posts can hurt a client's search rankings, so every post passes the quality check, even in automated mode.
- Health, finance, legal and safety topics are always Advanced tier and always read by an editor.
- Each client has a banned-claims list (for example "guaranteed results", competitor names).
- A similarity check stops the same topic being written twice for one site.

**Security**

- Client website logins are encrypted, never shown again after saving, and deleted when a client leaves.
- We ask for the least access that works: an Author or Editor account, never Administrator.
- The database itself enforces that each client only sees their own rows.
- Staff see only the clients assigned to them; every action is recorded in an audit log.

**Legal and fair use**

- **Crawling:** follow `robots.txt`, crawl slowly, and only read public pages.
- **Outreach emails:** contact only publicly listed business addresses, say who we are, include an easy way to opt out, and stop after two follow-ups.
- **Privacy:** consent checkbox on the website form, a clear privacy policy, and handling of personal data in line with India's Digital Personal Data Protection Act (and GDPR for European clients).
- **Images:** use only images whose licence allows commercial use, or generated ones.
- **Ownership:** contracts state that the client owns published posts; unused outbound samples stay ours.

## Roadmap

Four phases, each earning money before the next begins. Move on when the current phase runs without daily firefighting.

1. **Phase 0: Keep selling by hand (now).** Continue outbound. Write down the exact steps you follow for site analysis, keywords and writing; these become the automation spec. Launch a simple marketing website with an enquiry form. Track cost and time per post.
2. **Phase 1: Internal tools and MVP portal.** Admin console for your team, the site analyser (sitemap to site profile), the model router, the post workflow with quality check, a basic client portal for approvals, WordPress publishing and manual delivery, payments.
3. **Phase 2: Automation and inbound.** Automated SEO research and content plans, automated drafting by tier, outreach tracking, the free "enter your website" tool on the marketing site, self-service sign-up, Webflow, Shopify, Ghost and GitHub publishing, hosted blogs.
4. **Phase 3: Scale and insights.** Google Search Console and Analytics reports, refreshing old posts, smarter internal linking, auto-approve for trusted clients, white-label portal for agencies, more languages.

## Open decisions

Settle these before Phase 1 starts; each one changes what gets built first.

- [ ] Prices for Starter, Growth and Premium, and how many posts each includes.
- [ ] Which website platforms your current outbound clients use (sets the publishing order after WordPress).
- [ ] What the inbound website gives away free: blog ideas only, or one full sample post?
- [ ] Which AI providers and exact models to start with for each class.
- [ ] Which SEO data provider to pay for.
- [ ] Whether any client may get auto-publishing with no owner approval.
- [ ] Market: Indian clients, international, or both (decides payment provider and invoicing).
- [ ] Languages: English only at first, or Indian languages too?
- [ ] Team at launch: how many writers and editors, and who owns outreach.
- [ ] Brand name and domain for the marketing website.

## Glossary

| Term | Plain meaning |
| --- | --- |
| Sitemap | A file on a website listing its pages, made for search engines |
| robots.txt | A file telling crawlers which pages they may and may not read |
| Crawler | A program that visits web pages and reads them |
| Site profile | Our summary of a client's business, built from their website |
| SEO | Search engine optimisation: making pages show up higher in Google |
| Keyword | A phrase people type into Google, such as "dental implants Pune" |
| Search volume | How many people search a keyword each month |
| Keyword difficulty | How hard it is to reach the first page for a keyword |
| Search intent | What the searcher wants: to learn, to compare, or to buy |
| Internal link | A link from one page of a site to another page of the same site |
| Meta description | The short summary Google shows under a page title in results |
| CMS | Content management system: the tool a site uses to manage pages, such as WordPress |
| API | A way for one program to talk to another, such as our system creating a post in WordPress |
| LLM / AI model | The AI that writes text, such as Claude |
| Model router | Our component that picks which AI model handles each task |
| Tier | Standard or Advanced: how much quality (and cost) a post gets |
| Worker | A background program that does one job, such as writing or publishing |
| Job queue | A waiting line of tasks that workers pick up one by one |
| Draft-first mode | Posts go into the client's CMS as drafts, not live |
| Outbound / inbound | We contact the business / the business contacts us |
| Client portal | The website area where clients log in to review and approve |
| Admin console | The website area where our team works |
