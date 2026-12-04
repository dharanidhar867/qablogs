# M11: Optimisation & Enrichment

**Purpose:** turn the marked-up draft into a publish-ready version: validated internal and external links, meta title and description, slug, FAQ, JSON-LD schema, table of contents and readability flags. Mostly deterministic code.

**Depends on:** M06 (inventory, link targets), M01 (meta, FAQ), M10 (version). **Used by:** M12, M13, M14 (preview), M15.

**Architecture ref:** [architecture.md §11](../../architecture/architecture.md)

---

## Tables

```ts
linkChecks: defineTable({                    // GLOBAL cache of URL health
  url: v.string(), status: v.number(), finalUrl: v.string(), checkedAt: v.number(),
}).index("by_url", ["url"]),
```

Output is written to the version: `postVersions.renderedStorageId` (HTML) and `postVersions.meta`.

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `production.optimise.run` | internalAction | orchestrates the steps below; writes a new version (`reason: optimise`) only if body text changed, otherwise fills `meta` + `renderedStorageId` on the current version |
| `optimise.links.internal` | internalAction | validate each `[[link:]]` (exists in sources/inventory, last status 200, same site); drop invalid; add links for long unlinked paragraphs via `similarInventory` (M06); rules: 3–8 per 1,500 words, unique targets, varied anchors, ≥ 1 money page |
| `optimise.links.external` | internalAction | HEAD each external URL (via `linkChecks`, 7-day TTL), drop non-200 and competitor domains, add `rel="noopener"` |
| `optimise.meta` | internalAction | M01 `meta_generate` → 3 titles (≤ 60) + 3 descriptions (≤ 155) → score by length, keyword position and uniqueness vs site titles → pick best |
| `optimise.slug` | pure fn | from primary keyword, ≤ 5 words, ASCII, unique per site |
| `optimise.faq` | internalAction | M01 `faq_generate` for `questionsToAnswer` not already H2s (3–5) |
| `optimise.schema` | pure fn | JSON-LD: `BlogPosting` (headline, description, image, datePublished, dateModified, author, publisher), `FAQPage` if FAQ, `BreadcrumbList`; `LocalBusiness` reference for local sites |
| `optimise.toc` | pure fn | for posts > 1,500 words |
| `optimise.readability` | pure fn | Flesch reading ease, sentence/paragraph length → flags into the QC report |
| `optimise.render` | pure fn | strip `[[ev:]]`, render links, insert FAQ + TOC + image placeholders → sanitised HTML (`sanitizeHtml` from M00) |

## Settings

`optimise.internalLinksPer1500` ([3, 8]), `optimise.tocMinWords` (1500), `optimise.linkCheckTtlDays` (7)

## Acceptance criteria

- [ ] No broken internal or external link survives optimisation (fixture with a 404 link).
- [ ] Meta title ≤ 60 characters with the primary keyword in the first half; description ≤ 155.
- [ ] JSON-LD validates against schema.org types (test with a JSON-LD validator in CI).
- [ ] `[[ev:]]` markers never appear in rendered HTML.

## Task checklist

- [ ] **M11.1** linkChecks cache + HEAD checker via safeFetch
- [ ] **M11.2** Internal link validation + auto-add
- [ ] **M11.3** External link checks
- [ ] **M11.4** Meta + slug + FAQ
- [ ] **M11.5** JSON-LD builder with tests
- [ ] **M11.6** TOC + readability
- [ ] **M11.7** Renderer + sanitiser
