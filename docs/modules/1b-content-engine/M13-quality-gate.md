# M13: Quality Gate

**Purpose:** check every post (structure, SEO, brand rules, factual grounding, originality, editorial quality, plus extra checks for YMYL) and return a verdict that sends it to revision, an editor or the client. Its scores are stored so quality is measurable over time.

**Depends on:** M06 (facts, evidence), M01 (claim extraction/verification, judges), M09 (brief), M10 (version), M11 (rendered), M12 (images). **Used by:** M10 (revise loop), M14, M18 (metrics).

**Architecture ref:** [architecture.md §13](../../architecture/architecture.md)

---

## Tables

```ts
qcReports: defineTable({
  orgId: v.id("organizations"), postId: v.id("posts"), versionId: v.id("postVersions"), pass: v.number(),
  checks: v.array(v.object({
    group: v.union(v.literal("structure"), v.literal("seo"), v.literal("brand"), v.literal("grounding"),
                   v.literal("originality"), v.literal("duplication"), v.literal("editorial"), v.literal("ymyl"),
                   v.literal("images"), v.literal("readability")),
    name: v.string(), passed: v.boolean(), hard: v.boolean(),
    score: v.optional(v.number()), details: v.any(),    // e.g. failing claims with evidence ids
  })),
  claims: v.optional(v.id("_storage")),                 // full claim table (can be large)
  verdict: v.union(v.literal("pass"), v.literal("revise"), v.literal("needs_editor"), v.literal("editor_review")),
  revisionRequest: v.optional(v.array(v.string())),     // numbered change list for M10 revise
  costUsd: v.number(), createdAt: v.number(),
}).index("by_post", ["postId"]),
```

## Checks

| Group | Check | Method | Hard fail when |
| --- | --- | --- | --- |
| structure | H1 = title; H2/H3 hierarchy; outline H2s present; word count ±20% | code | missing outline H2; word count out of range |
| seo | keyword in title/H1/first 100 words/≥1 H2/meta/slug; meta lengths; alt texts; ≥ 3 internal links; no broken links | code | any |
| brand | banned words (regex + lemmas), banned claims (paraphrase check: M01 Haiku), required disclaimers | code + LLM | any hit |
| grounding | extract claims (M01 `claim_extract`); verify each against its cited evidence (M01 `claim_verify`, tier routed) → supported / partial / unsupported / contradicted | LLM | any `contradicted`; > 1 unsupported specific claim (number, price, medical/legal statement); any `[[needs_source]]` |
| originality | plagiarism API on body text | Copyleaks or Originality.ai | > 10% match to any single source (quotes excluded) |
| duplication | embedding similarity vs site's inventory | Convex vector search | > 0.90 |
| editorial | voice match, helpfulness, depth vs competitors, E-E-A-T, intro hook, CTA fit (1–5 each, with reasons) | M01 `editorial_judge` (Sonnet) | mean < 3.8 or any < 3 |
| ymyl (advanced + ymyl only) | hedging, authoritative sources, disclaimer | M01 `ymyl_judge` (Opus) | any fail → always `editor_review` |
| images | hero ready, QC score ≥ threshold | data | soft only (editor notified) |
| readability | from M11 flags | data | soft only |

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `production.qc.run` | internalAction | run deterministic checks first (cheap, fail-fast for structure/SEO), then LLM and API checks in parallel; write `qcReports`; compute verdict |
| `qc.claims.extract` / `verify` | internalAction | claims as `{ text, evidenceIds, kind }`; verification batches 20 claims per call with their evidence text |
| `qc.plagiarism.check` | internalAction | vendor client; result cached by content hash |
| `qc.verdict` | pure fn | logic below; builds `revisionRequest` from hard failures (specific, numbered, quoting the offending text) |
| `qc.public.report` | orgQuery / staffQuery | report for the editor UI |

### Verdict logic

```
hard = checks.filter(c => c.hard && !c.passed)
if (refusal in any LLM step)                         → needs_editor
if (hard.length && post.revisionCount < maxAuto)     → revise
if (hard.length)                                     → needs_editor
if (tier == advanced || ymyl || sample(rate))        → editor_review
else                                                 → pass  (→ client_review)
```

## Env vars

`COPYLEAKS_EMAIL`, `COPYLEAKS_API_KEY` (or `ORIGINALITY_API_KEY`)

## Settings

`qc.editorialMinMean` (3.8), `qc.editorialMinItem` (3), `qc.plagiarismMax` (0.10), `qc.duplicateMax` (0.90), `qc.standardSampleRate` (1.0 at launch, lowered over time), `qc.maxAutoRevisions` (2)

## UI (admin)

Split view: post on the left, QC report on the right. Clicking a failing claim highlights it in the text and shows its evidence. Editors can override a check (audited, with a reason).

## Acceptance criteria

- [ ] A draft with a wrong price (contradicting a verified fact) is caught and sent to revision with the exact sentence quoted.
- [ ] A draft containing a banned claim never reaches the client.
- [ ] QC cost per Standard post ≤ $0.10 (excluding plagiarism) on the eval set.
- [ ] First-pass rate, revision count and verdict distribution are queryable per site, tier and prompt version.

## Task checklist

- [ ] **M13.1** Table + verdict function (pure, tested)
- [ ] **M13.2** Deterministic checks (structure, SEO, brand)
- [ ] **M13.3** Claim extraction + verification prompts
- [ ] **M13.4** Editorial judge + YMYL judge prompts
- [ ] **M13.5** Plagiarism client
- [ ] **M13.6** Duplication check
- [ ] **M13.7** Revision request builder
- [ ] **M13.8** Editor QC review UI + check override
