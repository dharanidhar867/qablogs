# State machines

Only the owning module may transition a status, through its `transition<Entity>` internal mutation. Any transition not listed here throws `INVALID_TRANSITION`.

## Site (`sites.status`, owner M03)

```mermaid
stateDiagram-v2
    [*] --> onboarding
    onboarding --> ingesting: URL validated
    ingesting --> brain_review: profile v1 drafted (M06)
    ingesting --> ingest_failed: all tiers failed
    ingest_failed --> ingesting: retry / owner form
    brain_review --> active: owner confirms profile
    active --> paused: subscription lapsed / owner pause
    paused --> active
```

Weekly refreshes don't change `sites.status`. They are tracked by `crawlRuns.status` (`running → completed | failed`), so the site stays `active` while refreshing.

## Source (`sources.status`, owner M04/M05)

`discovered → selected | skipped` · `selected → fetching → fetched | fetch_failed` · `fetched → processed` (chunked, embedded and facts extracted by M06) · `processed → stale` (hash changed at refresh) → `fetching`

## Keyword research run (`seoRuns.status`, owner M07)

`running → completed | failed | cancelled`. Started on the owner's first profile confirm (`onboarding`), monthly, or by staff (`manual`); one run per site at a time. A failed or cancelled run that staff restart (M02) goes back to `running` at its next stage and can still complete; only `completed` is final. The site's status never changes.

## Topic (`topics.status`, owner M08)

```mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> approved: owner/staff approves (or policy auto)
    proposed --> rejected
    approved --> scheduled: placed on calendar slot
    scheduled --> in_production: T-7 postProduction starts
    scheduled --> approved: slot removed
    in_production --> done: post published
    in_production --> approved: post cancelled, topic back to backlog
```

## Calendar slot (`calendarSlots.status`, owner M08)

`open → filled` (topic placed, M08.4) `→ producing` (post production starts at T − leadDays) `→ published` · `open | filled → skipped` (no approved topic at T−7) · `filled → open` (topic moved off the slot). Slots are created `open` for the planning horizon (M08.1); a future `open` slot with no topic or post is deleted when the cadence or timezone no longer includes it.

## Post (`posts.status`, owner M10 with transitions called by M09–M15)

```mermaid
stateDiagram-v2
    [*] --> briefing
    briefing --> brief_review: tier advanced / policy
    briefing --> drafting
    brief_review --> drafting: editor approves brief
    drafting --> optimising
    optimising --> qc
    qc --> revising: hard fail, revisions < 2
    revising --> optimising
    qc --> needs_editor: hard fail, revisions >= 2 / refusal
    qc --> editor_review: advanced or sampled
    qc --> client_review: pass
    needs_editor --> editor_review: editor fixed
    editor_review --> client_review: editor approves
    client_review --> changes_requested
    changes_requested --> revising
    client_review --> approved
    approved --> publishing: runAt(T)
    publishing --> published
    publishing --> publish_failed
    publish_failed --> publishing: retry
    published --> [*]
    briefing --> cancelled
    drafting --> cancelled
    client_review --> cancelled: topic rejected
```

The version shown to the client is `posts.currentVersionId`. Approval freezes `posts.approvedVersionId`, and publishing always uses that version.

## Publication (`publications.status`, owner M15)

`pending → uploading_media → upserting → verifying → live | failed` · `failed → pending` (retry, max 3 automatic)

## Integration (`integrations.status`, owner M03)

`pending → connected → error | revoked` · `error → connected` (re-auth) · checked by a daily `validateConnection` job.
