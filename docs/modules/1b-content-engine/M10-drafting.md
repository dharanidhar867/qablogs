# M10: Drafting (and the post production workflow)

**Purpose:** write the post from the brief, grounded in evidence with citation markers, and handle revisions from QC and from clients. This module **owns `posts`, `postVersions` and the `postProduction` workflow** that chains M09 → M10 → M11 → M12 ‖ M13 → M14.

**Depends on:** M06 (profile), M01, M09 (brief), M02. **Used by:** M11–M15.

**Architecture ref:** [architecture.md §10](../../architecture/architecture.md)

---

## Tables

```ts
posts: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), topicId: v.id("topics"), slotId: v.id("calendarSlots"),
  tier: v.union(v.literal("standard"), v.literal("advanced")),
  kind: v.union(v.literal("new"), v.literal("refresh")),
  status: v.string(),                         // see STATE-MACHINES.md (Post)
  stage: v.string(), progress: v.number(),
  title: v.string(), slug: v.optional(v.string()),
  currentVersionId: v.optional(v.id("postVersions")),
  approvedVersionId: v.optional(v.id("postVersions")),
  revisionCount: v.number(),                  // automatic QC revisions
  clientRevisionCount: v.number(),
  workflowId: v.optional(v.string()),
  remoteId: v.optional(v.string()), liveUrl: v.optional(v.string()),
  scheduledFor: v.number(), publishedAt: v.optional(v.number()),
  costUsd: v.number(),                        // rolled up from aiRuns + vendor costs
  lastError: v.optional(v.string()),
}).index("by_site_status", ["siteId", "status"]).index("by_site_scheduled", ["siteId", "scheduledFor"])
  .index("by_status", ["status"]),

postVersions: defineTable({
  orgId: v.id("organizations"), postId: v.id("posts"), n: v.number(),
  markdownStorageId: v.id("_storage"),        // canonical markdown with markers
  renderedStorageId: v.optional(v.id("_storage")),   // after M11: markers resolved, HTML
  meta: v.optional(v.object({ metaTitle: v.string(), metaDescription: v.string(), slug: v.string(),
                              excerpt: v.string(), faq: v.array(v.object({ q: v.string(), a: v.string() })),
                              schemaJsonLd: v.string() })),
  author: v.string(),                         // "ai:claude-sonnet-5-5" | userId
  reason: v.union(v.literal("draft"), v.literal("qc_revision"), v.literal("client_revision"),
                  v.literal("editor_edit"), v.literal("optimise")),
  wordCount: v.number(), profileVersion: v.number(), aiRunId: v.optional(v.id("aiRuns")),
  createdAt: v.number(),
}).index("by_post_n", ["postId", "n"]),
```

## Markers (contract with M11 and M13)

| Marker | Meaning | Resolved by |
| --- | --- | --- |
| `[[ev:<evidenceId>]]` after a claim | claim is supported by this evidence item | M13 verifies; M11 strips (keeps in version) |
| `[[link:<url>\|<anchor>]]` | internal link placeholder | M11 validates and renders |
| `[[needs_source]]` | writer couldn't support a specific claim | M13 blocks → revise or editor |
| `[[img:<n>]]` | inline image position from the brief's image plan | M12 |

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `production.workflow.start` | internalMutation (scheduled at T−lead) | create `posts` row (status `briefing`), topic → `in_production`, slot → `producing`, start `postProduction` |
| `production.workflow.postProduction` | workflow | see below |
| `production.draft.write` | internalAction (llmWritePool) | M01 `draft` (tier routing, streamed). ≤ 3000 words: single pass. Longer: sectioned (intro + first H2s, then each H2 with prior text in context). Saves `postVersions` (`reason: draft`). |
| `production.draft.revise` | internalAction (llmWritePool) | M01 `revise` with the current version + a numbered list of required changes (QC findings or anchored client comments); "change only what is listed"; new version with diff |
| `production.draft.lint` | pure fn | markers well-formed; every outline H2 present; banned words quick check; word count |
| `production.posts.transition` | internalMutation | the only writer of `posts.status` (validates STATE-MACHINES) |
| `production.posts.public.get` / `versions` / `diff` | orgQuery / staffQuery | |
| `production.posts.public.editorSave` | staffMutation | inline edit → version (`editor_edit`) |
| `production.posts.public.cancel` | staffMutation | cancel workflow; topic back to `approved`; slot reopened |

### `postProduction` workflow

```
step brief          → M09 (may pause in brief_review: workflow waits for an event from approve mutation)
step draft          → M10 write → lint (fail → one rewrite)
loop (max 2 auto revisions):
  step optimise     → M11
  parallel:
    step images     → M12  (only on first pass; later passes reuse unless outline changed)
    step qc         → M13
  if qc.verdict == "revise" and revisionCount < 2 → step revise → continue loop
  break
route by qc verdict: needs_editor | editor_review | client_review (M14)
wait for approval event (M14) → if changes_requested → revise → optimise → qc → client_review again
on approved → posts.approvedVersionId set; publish happens at the slot's runAt (M15)
```

Waiting for humans: the workflow ends its run at the `*_review` state, and the approve or request-changes mutation **starts a continuation workflow**. This keeps workflows short and avoids long-held waits.

### Draft prompt essentials (M01 `draft@vN`)

The system prompt holds the global writing rules and the profile (cached). The user message holds the topic card, brief and evidence (`<source_material>`). The instructions tell the model to:

- write in the profile voice, imitating its sample paragraphs, at the persona's level
- follow the outline exactly; put the keyword in the H1, the first 100 words and ≥ 1 H2
- answer the featured-snippet question in 40–60 words directly under its heading
- cite every specific claim `[[ev:id]]`; if it can't be supported, write it generally or add `[[needs_source]]`
- never use banned words or claims; include the required disclaimers
- place the CTA and links as specified, and use only the marker formats

## Settings

`draft.singlePassMaxWords` (3000), `draft.maxAutoRevisions` (2), `draft.maxClientRevisions` (3, more → staff)

## Acceptance criteria

- [ ] Standard 1,800-word post drafts in one call under 4 minutes; markers parse cleanly.
- [ ] A revision request "make the intro shorter" changes only the intro (diff touches one section).
- [ ] Every version is retrievable with author and reason; client sees only `currentVersionId`.
- [ ] Cancelling a post mid-workflow stops further AI spend.

## Task checklist

- [ ] **M10.1** posts + postVersions tables + transition mutation
- [ ] **M10.2** Workflow skeleton with continuation pattern for human waits
- [ ] **M10.3** Draft prompt + single-pass writer (streaming)
- [ ] **M10.4** Sectioned writer for long posts
- [ ] **M10.5** Marker lint
- [ ] **M10.6** Revise prompt + action + diff storage
- [ ] **M10.7** Editor inline edit + version history/diff UI
- [ ] **M10.8** Cost roll-up into `posts.costUsd`
