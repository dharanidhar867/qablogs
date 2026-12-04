# M09: Content Brief

**Purpose:** turn a topic card into a precise brief: SERP analysis, competitor gap, outline with per-section evidence, featured-snippet target, links, CTA and image plan. It's the first step of the `postProduction` workflow (defined in M10).

**Depends on:** M04 (fetch router for competitor pages), M06 (retrieval), M01, M07 (SERP snapshots), M08 (topic). **Used by:** M10, M11, M12, M13.

**Architecture ref:** [architecture.md §9](../../architecture/architecture.md)

---

## Tables

```ts
briefs: defineTable({
  orgId: v.id("organizations"), siteId: v.id("sites"), postId: v.id("posts"), topicId: v.id("topics"),
  serpSnapshotId: v.id("serpSnapshots"),
  competitorAnalysis: v.object({
    analysed: v.array(v.object({ url: v.string(), wordCount: v.number(), headings: v.array(v.string()) })),
    medianWordCount: v.number(),
    mustCover: v.array(v.string()), differentiators: v.array(v.string()),
    forumsInTop10: v.boolean(),
  }),
  data: v.any(),                      // ContentBrief (zod validated)
  evidence: v.array(v.object({ id: v.string(), text: v.string(), sourceUrl: v.optional(v.string()), trust: v.string() })),
  status: v.union(v.literal("draft"), v.literal("approved")),
  approvedBy: v.optional(v.id("users")),
  aiRunId: v.id("aiRuns"), promptVersion: v.string(), createdAt: v.number(),
}).index("by_post", ["postId"]),
```

`evidence` is capped (≤ 60 items, ≤ 200 KB). If it's bigger, it is stored in file storage with only a reference in the row.

## Contracts

`ContentBrief` zod schema in `/shared/production.ts` (fields as in architecture §9), including:

```ts
outline: Array<{ level: 2 | 3; heading: string; intent: string; keyPoints: string[]; targetWords: number;
                 evidenceIds: string[]; keywordsToUse: string[]; internalLink?: { url: string; anchorHint: string } }>
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `production.brief.serp` | internalAction (seoPool) | get or refresh `serpSnapshots` for the primary keyword (≤ 14 days old reused) |
| `production.brief.competitors` | internalAction (crawlPool/firecrawlPool) | fetch top 5–8 organic results with M04 `fetchWithRouter` (skip directories/forums but record `forumsInTop10`), extract headings, word count, entities and questions |
| `production.brief.gap` | pure fn | subtopics in ≥ 50% of competitors → `mustCover`; rare but relevant → `differentiators`; `medianWordCount` |
| `production.brief.evidence` | internalAction | M06 `retrieve` for the topic + each must-cover subtopic + `topic.evidenceHints`; dedupe; cap |
| `production.brief.generate` | internalAction (llmWritePool) | M01 `brief` (tier routing) with profile (cached), topic card, SERP summary, competitor gap, PAA, evidence list (ids + text) → `ContentBrief` |
| `production.brief.validate` | pure fn | every outline H2 has ≥ 1 evidenceId or is marked opinion/how-to · targetWordCount = clamp(median × 1.1, settings) · title ≤ 60, meta ≤ 155 · internal link URLs exist in inventory or profile linkTargets |
| `production.brief.public.get` | orgQuery / staffQuery | |
| `production.brief.public.approve` / `edit` | staffMutation | for `brief_review` (advanced tier / premium policy) |

## Process

```
post.status = briefing
serp → competitors → gap → evidence → generate → validate (fail → one regenerate with errors)
→ advanced or policy.briefReview ? post.status = brief_review (wait for editor) : continue to M10
```

## Settings

`brief.competitorsToAnalyse` (6), `brief.minWords` (900), `brief.maxWords` (4000), `brief.reviewForAdvanced` (true)

## Acceptance criteria

- [ ] Every brief has a featured-snippet target when the SERP shows a snippet or PAA.
- [ ] Every H2 lists evidence IDs that exist in `briefs.evidence`.
- [ ] Brief for a local-intent keyword includes the location and a local CTA.
- [ ] Re-running a brief within 14 days does not call the SERP API again.

## Task checklist

- [ ] **M09.1** Table + ContentBrief schema
- [ ] **M09.2** SERP step with cache reuse
- [ ] **M09.3** Competitor fetch + extraction (reuse M04 router)
- [ ] **M09.4** Gap analysis (pure, tested)
- [ ] **M09.5** Evidence assembly
- [ ] **M09.6** Brief prompt + generation + validation
- [ ] **M09.7** Editor brief review screen
