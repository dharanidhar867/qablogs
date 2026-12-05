# M05: Document Ingestion

**Status: built.** This spec describes the code as implemented. M06 hand-off: saved documents and notes are processed by `processSource` (M06.4, built); deleting a document schedules `brain.cleanup.removeSource` (M06.10, built), which removes its chunks and summary and detaches it from its facts.

**Purpose:** turn uploaded files (brochures, service menus, price lists, decks, FAQs) and owner notes into the same normalised Markdown `sources` that website pages produce, so the Brain treats them identically.

**Depends on:** M00, M01 (PDF transcription, summaries), M02, M03 (site), M04 (`sources`). **Used by:** M06.

**Architecture ref:** [architecture.md §4.8](../../architecture/architecture.md)

---

## Where the code is

| Path | Contents |
| --- | --- |
| `convex/ingestion/docs/detect.ts` | pure: `detectDocType` (magic bytes), `decodeText`, `normaliseOfficeMarkdown`, `trimLargeTables`, `pdfNeedsTranscription`, `pdfTextToMarkdown`, `titleFrom` |
| `convex/ingestion/docs/parse.ts` | `"use node"` actions: `parse`, `transcribePart`, `finalize`, `storeOwnerNote` |
| `convex/ingestion/docs/workflow.ts` | **`documentIngestion`** |
| `convex/ingestion/docs/public.ts` | `generateUploadUrl`, `registerUpload`, `addOwnerNote`, `updateOwnerNote`, `remove`, `list` |
| `convex/ingestion/docs/internal.ts` | `getDocContext`, `saveDocument`, `markDocFailed`, `onDocumentComplete` |
| `convex/ai/prompts/pdfTranscribe.ts`, `sheetSummary.ts` | M01 tasks `pdf_transcribe`, `page_summary` |
| `components/sites/DocumentsSection.tsx` | portal: upload, live status, remove, owner notes |

## Tables

Uses `sources` (M04):
- **Documents:** `kind: "document"`, `pageType: "document"`, `priority: 2`, with `fileStorageId`, `fileName` and `docMeta { mimeType, bytes, pages?, parser (unpdf | claude_pdf | officeparser | text | rejected), parts? }`.
- **Owner notes:** `kind: "owner_input"`, `pageType: "owner_note"`, `priority: 3`, with the text in **`noteText`** (≤ 20,000 characters) and the title in `fileName` / `title`.
- **Trust order for M06:** owner_input (3) > document (2) > page (1).

Uploaded files are claimed for the org in `uploads` (M03 `claimUpload`), so another org can never attach or delete them.

## Libraries (changed from the original spec)

| Format | Parser |
| --- | --- |
| PDF with a text layer | `unpdf` (text per page) |
| Scanned PDF, or a complex layout | `pdf-lib` splits it → Claude Haiku 5.5 (`pdf_transcribe`, PDF as `input_file`) |
| DOCX, PPTX, XLSX, CSV | **`officeparser`** v8 → Markdown, normalised (front matter and heading ids dropped, `\$` unescaped, slides → `## Slide N: title`, sheets → `## Sheet N`) |
| TXT / MD | as is (UTF-8, Latin-1 fallback, BOM stripped) |

`mammoth`, `xlsx` (SheetJS) and a separate PPTX parser were replaced by `officeparser`. It reads all three Office formats, keeps tables, lists and speaker notes, and is maintained. npm's `xlsx` is stuck on a release with known vulnerabilities, because SheetJS only publishes fixes on its own CDN. officeparser, unpdf and pdf-lib all bundle for Convex's Node runtime.

## Process

```
generateUploadUrl → POST file → registerUpload
  claim file · size ≤ docs.maxBytes · extension in docs.allowedTypes · ≤ 200 documents per site
  → source (status fetching) → documentIngestion
parse: detect the real type from the bytes (a renamed .exe, an old .doc/.xls/.ppt or a random ZIP → fetch_failed with a clear reason)
  pdf  → unpdf text per page → usable? → Markdown            (no LLM)
       → scanned (median < docs.scannedCharsPerPageThreshold chars/page) or complex layout (≥ 60% short lines)
         → split into parts of ≤ docs.pdfPartPages pages and ≤ 24 MB each → transcribePart per part, in order → finalize
  docx/pptx → officeparser → normalise
  xlsx/csv  → officeparser → keep docs.sheetMaxRows rows per table; summarise the rest (page_summary) when an LLM is available
  txt/md    → as is
→ title (first heading, else the file name) · headings · word count · language (franc) · contentHash
→ Markdown to storage → status fetched   [M06: processSource]
```

- **Rejections are returned, not thrown.** `registerUpload` returns `{ ok: false, error }` and deletes the file, because a throw would roll back the delete.
- **Changed from the original spec:**
  - PDF parts are **30 pages** (setting `docs.pdfPartPages`), not 100. Each Claude call has to finish within the route's 64k-token output cap and Convex's 10-minute action limit, and a dense 100-page part would exceed both.
  - Parts run as **sequential workflow steps**, not `llmFastPool` jobs. Most documents are one part, each step retries on its own, and the journal keeps the order.
- **Owner notes:** `addOwnerNote` / `updateOwnerNote` store the text on the source, and `storeOwnerNote` writes it to storage as Markdown.
- **Removal:** `remove` cancels a running workflow, then deletes the uploaded file, the Markdown and the source.

## Settings

`docs.maxBytes` (50 MB), `docs.allowedTypes` ("pdf,docx,pptx,xlsx,csv,txt,md"), `docs.scannedCharsPerPageThreshold` (100), `docs.pdfPartPages` (30), `docs.sheetMaxRows` (200).

## Failure handling

| Situation | What the owner sees |
| --- | --- |
| Password-protected or damaged PDF | `fetch_failed`: "This PDF is password-protected. Upload an unlocked copy." |
| Unsupported type (by bytes) | `fetch_failed`, naming the formats we accept (old Office formats: "save as .docx/.xlsx/.pptx") |
| Unsupported extension or too large | refused at upload; file deleted |
| Transcription needed but no LLM (kill switch, key, budget, credits) | `fetch_failed`: "needs AI transcription, which isn't available right now" |
| Claude refusal | `fetch_failed`: "our team will take a look" (the workflow failure appears in `/admin/workflows`) |

## Acceptance criteria

- [x] A text-layer PDF is parsed with no LLM call (test: 0 requests, 0 `aiRuns`).
- [x] A scanned PDF is transcribed with tables intact, and its cost is logged in `aiRuns` (test, mocked API). **Re-check with a real 30-page brochure.**
- [ ] A DOCX price list becomes Markdown with a table (tested), **and its prices appear as facts in M06** (M06).
- [ ] Deleting a document removes its chunks and facts. File and Markdown deletion is tested; chunks and facts come with M06.
- [x] A renamed `.exe` → `.pdf` is rejected (test).

## Tests

- `ingestion/docs/detect.test.ts`: magic bytes (PDF, DOCX/PPTX/XLSX by part name, renamed EXE, OLE, PNG, text flavours), decoding, normalisation, table trimming, PDF heuristics, titles.
- `ingestion/docs/docs.test.ts`: real parsers, real workflow, fixtures generated with pdf-lib and officeparser:
  - text PDF with no LLM
  - scanned PDF → Claude (request carries the PDF; `aiRuns` cost)
  - scanned PDF without an LLM
  - DOCX table
  - PPTX slides and XLSX trimming
  - rejections: renamed EXE, unsupported extension, oversize
  - owner notes add / edit / remove
  - cross-tenant refusals

## Task checklist

- [x] **M05.1** Upload URL + register mutation + magic-byte type check
- [x] **M05.2** PDF text parser + scanned detection
- [x] **M05.3** Claude PDF transcription path with splitting
- [x] **M05.4** DOCX, PPTX, sheet, text parsers
- [x] **M05.5** Owner notes as sources
- [x] **M05.6** Portal documents screen (upload, status, delete)
