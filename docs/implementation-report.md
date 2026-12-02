# md-clean-factual — Implementation Report

Date: 2026-12-01
Project: `/Users/xsc/d/git project/md-clean-factual`
Source project: `/Users/xsc/d/git project/md-clean` (read-only; not modified)
Primary integration sample: `/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate.md`

---

## 1. Deliverables

1. Complete independent project `md-clean-factual/` (zero dependencies, `npm start`, port 3213).
2. Architectural changes and module map (below + README).
3. Removed journal-specific features (below).
4. New textbook-specific features (below).
5. Final cleaning configuration and defaults (below).
6. Final JSON tag schema (below; actual file generated).
7. LLM settings and prompt-management implementation (below).
8. Actual outputs from `Physics of Climate.md` (below).
9. Test report (below), including the two skipped external LLM tests.
10. Remaining limitations / known parsing problems (below).

---

## 2. Architecture

```text
md-clean-factual/
├── package.json
├── README.md
├── LICENSE
├── server/
│   ├── index.js      # zero-dependency HTTP service, single-file API, async job, output
│   ├── state.js      # settings schema/defaults/persistence (state.json at runtime)
│   ├── clean.js      # textbook cleaning pipeline + annotateMarkdown (highlight preview)
│   ├── structure.js  # TOC / index / back cover / chapter hierarchy / heading normalization
│   ├── citations.js  # multi-section reference detection, per-chapter normalization
│   ├── textutil.js   # math masking and safe tidy
│   ├── meta.js       # book metadata, provenance, classification, chapter metadata, prompt vars
│   ├── llm.js        # OpenAI-compatible client, model/reasoning scanning
│   ├── prompts.js    # prompt defaults / validation / fill / reset
│   └── preview.js    # standalone KaTeX highlight-preview HTML
├── scripts/
│   └── selftest.js   # synthetic + local mock LLM + real-book tests
└── web/
    ├── index.html    # A–F single-file UI
    ├── app.js
    ├── i18n.js       # zh / en
    └── style.css
```

Design decisions:

- **Deterministic parsing first.** TOC, index, chapter hierarchy, chapters metadata, references and equations are parsed deterministically. LLMs are used only for keywords, subject, document-type fallback and optional bibliographic fallback.
- **Math-safe rewriting.** Every inline rewrite masks `$…$`, `$$…$$`, `\(…\)`, `\[…\]` first; display-math blocks and fenced code are never touched.
- **Information preservation over aggressive cleaning.** Defaults keep tables, captions, references, in-text citations, Preface/Foreword, nomenclature and glossaries.
- **Independent state.** `server/state.json` belongs only to this project; `md-clean` has its own state and still runs on 3212.
- **No folder mode.** Single-file only; no disabled remnants of the old folder workflow.

---

## 3. Removed journal-specific features

Completely removed from the copied codebase and UI:

- Folder mode “期刊 / 卷 / 文献 目录” (mode 2) and all UI components.
- Recursive folder scanning (`/api/scan`), article-directory recognition, MinerU output-directory discovery.
- Pending/processed lists, processing scope (pending/all), batch controls, folder JSON export.
- Folder-mode progress/status handling and per-paper search intervals.
- Journal-oriented author/affiliation/corresponding-author cleanup.
- Journal article category (research/review/book) and Crossref journal-record correction.
- Google Scholar citation counts, SerpAPI, downloader info-file (`.txt`) fusion.
- Journal citation normalization that merged all References sections into one global list (replaced by per-chapter in-place normalization).
- `scripts/run-folder-batch.js`, journal LLM benchmark script, journal docs.

---

## 4. New textbook-specific features

- **TOC as structural information**: detects numbered and page-less TOCs; removes them from the body; parses chapter/appendix entries.
- **TOC-driven chapter restoration**: restores lost chapter numbers on existing headings and inserts completely missing chapter headings (title/number only from the book's own TOC). First-chapter intro paragraphs stay under the inserted heading.
- **Index / back-cover detection**: headed and unheaded indexes (including MinerU cases with only A–Z headings and `0`/`1` for O/I), back-cover blurbs and author bios.
- **Book hierarchy normalization**: title H1; chapter/appendix H2; section H3; subsection H4; deeper H5, driven by numbering depth rather than MinerU heading levels. Chapter-end references H3; global references H2.
- **Book numbering patterns**: `FIGURE 1.1`, `FIGURE B.1`, `TABLE • 10.1`, `Fig. 1.1a`, `Eq. (2.2)`, `A1`, `A4.1`.
- **Chapter-level references**: preserved per chapter; never merged. `normalize` rewrites each section in place and resolves citations with chapter scope.
- **Math protection**: inline and display math, `\tag` numbers, equation references and units are protected from citation/cleanup rules.
- **MinerU artifact handling**: `<details>` OCR/flowchart blocks, image lines, DRAFT/PROOF watermarks, copyright lines and exact page-overlap duplicates.
- **Book metadata**: title/subtitle/authors/editors/edition/year/publisher/place/ISBN (checksum-validated)/DOI/URL/language/total pages, per-field provenance.
- **Document type**: textbook / scientific_monograph / edited_volume / book_chapter / reference_book / manual / unknown.
- **Deterministic chapter metadata**: `chapter_id`, `number`, `title`, `start_section`, `end_section`, line range, source.
- **Book-level keyword sampling**: title + subtitle + authors + outline + preface + passages sampled across chapters, bounded input.
- **19-field tag schema** with English field names and `*_source` provenance.
- **LLM settings**: provider presets, endpoint, key, model scan, reasoning-level scan, temperature, max tokens, timeout, connection test, reasoning response compatibility.
- **Prompt management**: 4 tasks, system+user editing, placeholder contract, real-document filled preview, restore defaults, persistence.
- **UI**: A–F single-file workflow, graphical server-side file browser, browser-native file picker import, output-directory chooser, output naming preview, overwrite policy, async progress/logs, output file links, zh/en switching.

---

## 5. Final cleaning defaults

```js
{
  removeTableOfContents: true,
  removeCopyright: true,
  removeIndexes: true,
  removeBackCover: true,
  keepPreface: true,
  keepNomenclature: true,
  removeAcknowledgments: false,
  removeDataAvailability: false,
  removeAuthorInfo: true,
  normalizeHeadings: true,
  restoreChapterNumbers: true,
  insertMissingChapterHeadings: true,
  dedupeRepeatedBlocks: true,
  removeImages: true,
  keepFigureCaptions: true,
  removeTables: false,
  removeFigureRefs: false,
  keepCaptions: false,
  referenceMode: "preserve",
  removeInTextCitations: false,
  removeWatermarks: true,
  removePublisherJunk: true
}
```

Tag defaults: `document_type`, `title`, `authors`, `publication_year`, `publisher`, `language`, `chapters`, `keywords` enabled; other fields off until checked. Crossref on; LLM document-type fallback on; LLM bibliographic fallback off; keyword count 8.

---

## 5b. Initial inspection of the required sample

Before changing the cleaning rules, the source was inspected directly:

- **Size/shape**: 18,060 lines, 1,329,832 characters; title `## PHYSICS OF CLIMATE` at line 1 (H2, not H1).
- **TOC**: lines 1–489, 299 entries, including 17 chapters, Appendix A/B, References, Name Index and Subject Index; dot leaders and page numbers are present. MinerU also emitted TOC sub-entries without page numbers.
- **Body heading inconsistency**: some chapters are H1 (`# Basic Equations for the Atmosphere and Oceans`, `# Entropy in the Climate System`) while others are H2 (`## Nature of the Problem`, `## Mathematical Simulation of Climate`); all sections and even `3.5.1.1`-level headings are H2. Chapter numbers are missing from 15 chapter headings, and chapters 1, 5, 12 and 13 have no body heading at all.
- **Front matter**: title + two authors + “Foreword by …” then the TOC; a large `# List of Symbols and Definitions` section with a 200+ row HTML table and an `## Example of Nomenclature` subsection; chapter 1 introduction text appears before `1.1` with no chapter heading.
- **Figures/tables**: 268 image lines, 197 `<details>` OCR/flowchart blocks, 249 uppercase `FIGURE n.m.` captions (including a duplicate `FIGURE 1.1.` from page overlap), 21 `TABLE • n.m.` captions and 10 HTML tables (mostly the nomenclature table); 3,636 Markdown pipe rows.
- **Equations**: 1,864 `$$` delimiter lines / 932 display-math blocks and 578 `	ag{…}` numbers; inline math is heavily used inside prose and tables.
- **References**: the bibliography is an **unheaded** bullet list of 24 entries after Appendix B, before the Name Index; MinerU lost the `## References` heading. The list is truncated after the B entries.
- **Indexes**: the Name Index and Subject Index headings are partly lost; the indexes appear as runs of `## A` … `## z` letter headings (including `## 0` for “O”), followed by page-number entries.
- **Back cover**: the book title is repeated near the end, followed by marketing copy and author bios.
- **Page-overlap duplicates**: long paragraphs after the first `FIGURE 1.1` block repeat earlier text; the caption itself is duplicated.
- **Journal rules that would have been harmful if reused unchanged**: auto-detecting an Abstract (the book has none), removing tables (would delete the nomenclature and numerical data), removing references at the first References heading (would delete the bibliography), removing in-text citations (would strip the author-year scientific context), removing figure references/captions (would lose the only textual figure descriptions), Methods-subsection normalization (journal-specific), and unbounded author-info cleanup (could remove Preface/Introduction prose).

These observations drove the default preservation-first profile and the new structure/TOC/index/back-cover logic.

---

## 6. Final JSON tag schema (actual generated file)

Path: `/Users/xsc/d/try/Physics of Climate-cleaned/Physics of Climate-tags.json`

Selected fields in the actual file: all 19.

Key values:

- `document_type: "textbook"` (`rules:pedagogical`, confidence 0.78; evidence “pedagogical cues and a preface; 19 chapters”).
- `title: "Physics of Climate"` (`title_source: "markdown"`).
- `authors: ["José P. Peixoto", "Abraham H. Oort"]` (`authors_source: "markdown"`).
- `language: "en"` (`markdown`).
- `publication_year: null` / `publisher: ""` / `isbn: []` / `doi: ""` — all `*_source: "not_found"` (MinerU output has no copyright/imprint page; Crossref had no acceptable book record).
- `chapters`: 19 entries (17 chapters + Appendix A/B), `chapters_source: "markdown-headings"`; line ranges consistent with the processed Markdown (last appendix ends at line 10101, before `## References` at 10102).
- `keywords: []`, `keywords_source: "not_found"`, `keywords_error: "LLM endpoint is not configured; keywords were not generated"`.
- `subject: ""`, `subject_topics: []`, `subject_source: "not_found"`.
- `statistics`: source/cleaned chars and lines, chapters, equations, figures, tables, references, citation-like matches, and the full cleaning stats.
- `_notes`: `Crossref: best match "Climate Modelling" is type book-chapter (similarity 0.40); not adopted`.

Schema skeleton:

```json
{
  "_schema": "md-clean-factual/book-tags/v1",
  "_generated_at": "ISO-8601",
  "_source_file": "/abs/path.md",
  "_selected_fields": ["…"],
  "document_type": "textbook",
  "document_type_source": "rules:pedagogical",
  "document_type_confidence": 0.78,
  "document_type_evidence": ["…"],
  "title": "", "title_source": "markdown",
  "subtitle": "", "subtitle_source": "not_found",
  "authors": [], "authors_source": "not_found",
  "editors": [], "editors_source": "not_found",
  "edition": "", "edition_source": "not_found",
  "publication_year": null, "publication_year_source": "not_found",
  "publication_date": "", "publication_date_source": "not_found",
  "publisher": "", "publisher_source": "not_found",
  "place_of_publication": "", "place_of_publication_source": "not_found",
  "isbn": [], "isbn_source": "not_found",
  "doi": "", "doi_source": "not_found",
  "url": "", "url_source": "not_found",
  "language": "", "language_source": "not_found",
  "total_pages": null, "total_pages_source": "not_found",
  "chapters": [
    {"chapter_id": "chapter-1", "number": "1", "title": "Introduction",
     "start_section": "1.1", "end_section": "1.2", "kind": "chapter",
     "start_line": 460, "end_line": 526, "source": "markdown"}
  ],
  "chapters_source": "markdown-headings",
  "keywords": [], "keywords_source": "not_found",
  "keywords_model": "", "keywords_error": "…",
  "subject": "", "subject_topics": [], "subject_source": "not_found",
  "statistics": {},
  "_notes": []
}
```

Provenance values: `markdown`, `filename`, `crossref`, `llm`, `not_found`. LLM-inferred bibliographic fields are explicitly `llm` (not presented as verified facts).

---

## 7. LLM settings and prompt management

- Client: `server/llm.js` (adapted from q-a-factual / qa-r). Endpoint forms: `http://host:port`, `…/v1`, full `/chat/completions`; tries `{base}/chat/completions` then `{base}/v1/chat/completions`.
- Response handling: `choices[0].message.content`; if empty, `reasoning_content` / `reasoning`; also supports `output_text` and `choices[0].text`. Records usage, finish reason and reasoning content.
- Reasoning levels: probes `reasoning_effort` (minimal/low/medium/high), `thinking.type` (enabled/disabled), `chat_template_kwargs.enable_thinking`; canary values detect silently ignored parameter families.
- Model scan: `GET /models` with `data` / `models` / bare-array parsing.
- Tasks: `keywords`, `documentType`, `subject`, `bibliographic`.
- Prompts: English defaults; each task has system + user text; single-brace placeholders; required-placeholder validation; `buildPrompt` fills actual document data; preview endpoint returns the final filled prompt; reset returns a copy of the default; settings persist in `server/state.json`.
- Documentation of placeholders is shown in the UI and stored in `server/prompts.js`.
- Actual prompt preview for this book: 9,103 characters (system + user), containing the real title, authors, 19-chapter outline, preface excerpt and sampled passages.
- LLM failure behavior: keyword failure is written to `keywords_error`; document-type/subject/bibliographic failures add a note; cleaning and deterministic metadata always continue.

---

## 8. Actual outputs

```text
/Users/xsc/d/try/Physics of Climate-cleaned/
├── Physics of Climate-processed.md     (1,125,710 bytes; 1,124,374 JS chars; 10,127 lines)
├── Physics of Climate-tags.json        (8,767 bytes; all 19 fields)
└── Physics of Climate-preview.html     (1,706,610 bytes; removed content highlighted, KaTeX)
```

Processing log (final run):

```text
Source: 1,329,832 chars, 18,060 lines
Cleaned to 1,124,374 chars; chapters 19, headings fixed 308,
  chapter numbers restored 15, chapters inserted 4
Removed: TOC 299 entries, index sections 1, back cover 1,
  images 267, figure OCR blocks 197, duplicate blocks 7, watermarks 1
Kept: figure captions 256, table captions 22, tables converted 10,
  reference sections 1 (24 entries), equations protected 1,864
Metadata: type=textbook (rules:pedagogical), title="Physics of Climate",
  authors=2, chapters=19
Provenance: title=markdown, authors=markdown, publisher=not_found,
  publication_year=not_found, isbn=not_found, doi=not_found, language=markdown
```

Output structure check:

| Check | Result |
|---|---|
| Book title | `# Physics of Climate` |
| No fabricated Abstract | no `Abstract` heading |
| TOC | 299 entries removed; no dot-leader lines |
| Indexes | Name/Subject Index removed |
| Back cover | removed |
| Chapters | 17 chapters + Appendix A/B; H2 = 21 (incl. List of Symbols, References) |
| Hierarchy | H3 94, H4 180, H5 23 |
| Chapter 1 intro | `## 1. Introduction` placed before “Historically, the study…” |
| Equations | all 578 `\tag` numbers and 932 display-math blocks byte-identical; no new inline math |
| Figures | 256 figure captions kept; 1 duplicate caption removed |
| Tables | 10 HTML tables → Markdown pipe tables; 537 pipe rows |
| References | `## References` restored; 24 entries kept |
| Citations | author-year citations preserved (e.g. `Lorenz (1963, 1969)`, `(Reif, 1965)`) |
| Artifacts | 0 image lines, 0 `<details>`, 0 `DRAFT`, 0 dot-leader TOC lines |
| Scientific retention | 84.5% of source characters retained (removed material is TOC/index/back cover/OCR blocks/duplicates) |
| Preview | no internal markers; red highlights present; English UI; KaTeX included |
| Tags | all 19 fields; unknown values empty/null with `not_found` |

---

## 9. Test report

`npm test` (offline, no credentials): **177 passed, 0 failed, 2 skipped**.

Synthetic coverage (all passing):

- Textbook with TOC, multiple chapters, section hierarchy, appendix A/A1/A4.1, equations with `\tag`, figure/table captions, pipe table, chapter references, global references, author-year and numeric citations.
- Page-less TOC fallback; TOC boundary regression (body chapter heading not swallowed).
- Preface / Acknowledgments / List of Symbols / Nomenclature preservation and optional removal.
- Chapter-level references kept in place; normalize mode generates `ref-1-1` / `ref-2-1` scope ids; unresolved citations kept.
- MinerU artifacts: image lines, `<details>` OCR blocks, DRAFT watermark, Name Index letter runs, back-cover blurb, page-overlap duplicate paragraph and duplicate caption.
- Metadata: title, authors, year, ISBN checksum, publisher, edition, language, provenance, missing values not fabricated; all seven document types.
- Output contract: `Author__Title.md` → `Title`, `-cleaned/`, `-processed.md`, `-tags.json`, `-preview.html`.
- Prompt: defaults English, required placeholders, JSON braces preserved, reset returns a copy, unknown task rejected.
- LLM parsing: content/reasoning fallback, finish reason, usage, endpoint URL variants, model list variants, JSON extraction from fenced/noisy output, keyword filtering/dedup.
- Preview: annotate mode lossless, markers balanced, no markers in HTML, red highlight, English UI, KaTeX.
- Local mock LLM endpoint: `/v1/models`, connection test, reasoning fallback, reasoning-level scan (8 candidates), full keyword task with the actual document prompt, request body checks.
- Real `Physics of Climate` sample: title, TOC 299, index/back cover, images/details, DRAFT, duplicates, 19 chapters, 15 restored numbers, 4 inserted headings, hierarchy, chapter 1 intro order, all 17 chapters + 2 appendices, references heading/24 entries, ≥240 captions, 10 table conversions, all `\tag`/display-math blocks identical, no new inline math, citations preserved, cross-chapter science probes, ≥80% character retention, no stray `()`/`[]` outside math, lossless annotate, metadata, chapter metadata, prompt variable bounds, tag JSON contract, real preview.

Skipped:

1. Real external LLM keyword/document-type/subject API call — no external endpoint/credentials configured. (The same code path was exercised against a local mock endpoint.)
2. Real external LLM bibliographic fallback — not configured; deterministic metadata remains authoritative.

HTTP/UI smoke tests (manual, via curl + headless Chrome/CDP):

- `/api/info`, `/api/settings`, `/api/validate-input`, `/api/validate-output`, `/api/preview`, `/api/metadata-preview`, `/api/prompt-preview`, `/api/process`, `/api/job`, `/api/job-file`, `/api/open-dir`.
- Overwrite policy: second run without overwrite → HTTP 409 with existing files; with overwrite → success.
- Tags-only mode: only `<book>-cleaned/<book>-tags.json` written.
- Normalize mode: 32 `<span cite>` tags, 24 normalized reference entries, references stay at the end (not merged).
- UI: render, validate, cleaning preview (19 chapters), deterministic metadata preview, real prompt preview (9,103 chars), start processing, progress/logs, result links, output folder button, zh↔en switch; **0 uncaught exceptions**.

Crossref: reachable; no book-type record with adequate title similarity for this title; one note recorded; no metadata fabricated.

---

## 10. Acceptance checklist

- [x] `md-clean-factual` exists next to `md-clean`.
- [x] Original `md-clean` not modified by this work.
- [x] Independent startup (`npm start`, port 3213); no `npm install`.
- [x] Folder mode completely removed (no APIs, UI, scripts).
- [x] Single-file selection works (server browser + browser-native picker import).
- [x] Output-directory selection, default, writability validation, naming preview.
- [x] Output naming `Physics of Climate-cleaned/…`.
- [x] No mandatory Abstract; no fabricated Abstract.
- [x] Front matter handled configurably (TOC/index/back cover removed; Preface/Nomenclature kept).
- [x] Chapter hierarchy preserved/restored; appendices preserved.
- [x] Equations, `\tag` numbers and display blocks intact.
- [x] Figure captions/tables handled per options; defaults keep them.
- [x] Chapter references handled; no merging.
- [x] Factual content preserved (84.5% chars retained; probes across chapters; formulas exact).
- [x] Book-oriented JSON schema works; provenance works; chapters extracted.
- [x] Keyword extraction implemented; LLM settings follow q-a-factual/qa-r; prompt editing/preview/reset work.
- [x] API failures do not interrupt deterministic processing (keywords error recorded, outputs produced).
- [x] Real `Physics of Climate.md` processed; all three outputs inspected.
- [x] `npm test` passes (177/0; 2 external-LLM skips).

---

## 11. Remaining limitations / known parsing problems

1. **Truncated bibliography in the source.** MinerU retained only 24 entries (A–B) of the book's bibliography. In `normalize` mode many author-year citations therefore remain unresolved (kept raw). This is a source limitation, not a fabricated mapping.
2. **TOC/chapter restoration depends on a usable TOC.** If a book has no TOC (or the TOC itself is lost), missing chapter title/number is not invented. Pages with only one chapter and no TOC may produce `unknown` document type.
3. **Chapter intro association.** For completely missing chapter headings, the heading is restored before the first `N.M` section; for the first chapter a special backward scan moves it before the intro prose. For other chapters, untitled intro paragraphs immediately before `N.1` may remain associated with the previous chapter.
4. **Page-overlap dedupe is conservative.** Only exact long paragraphs, lowercase suffix overlaps and duplicate captions are removed. Partial OCR variants, hyphenated line breaks (`Tradi-\ntionally`) and running heads may remain.
5. **HTML table conversion is best-effort.** `rowspan`/`colspan` are not expanded; merged cells lose structure, though text and math are retained. Very large nomenclature tables become long pipe tables.
6. **`<details>` OCR/flowchart text is removed** with the image block. Text that exists only inside figures cannot enter the corpus; images themselves are out of scope for text QA.
7. **Crossref is conservative.** Only book-type records with high title similarity are adopted. This book had no acceptable record, so publisher/year/ISBN remain `not_found` rather than being filled from model world knowledge.
8. **LLM tasks require a configured endpoint.** Without one, keywords/subject remain empty with `*_source: not_found` and `keywords_error`; the rest of the pipeline still succeeds. Real external LLM calls remain untested in this environment.
9. **Reference normalization is heuristic.** Author chains, initials (`Th.`, `J.-P.`), page-range years and bullet segmentation were hardened, but unusual bibliography styles may still mis-parse author lists or years; unresolved entries are kept rather than dropped.
10. **Metadata coverage is source-dependent.** Publication date, place of publication and total pages are only emitted when explicit patterns exist; they are not inferred.
11. **Single-file only.** Folder/batch mode is intentionally absent, so repeated books must be processed one at a time.

---

## 12. Reproduce

```bash
cd "/Users/xsc/d/git project/md-clean-factual"
npm test
npm start                       # http://localhost:3213
# UI: select /Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate.md
#     output /Users/xsc/d/try (default), enable overwrite if rerunning
#     click "Preview cleaning" / "Extract metadata preview" / "Start processing"
```

CLI/API equivalent used for the final outputs: POST `/api/process` with the sample path and `{overwrite:true, tags:{fields:{…all 19…}}}`; poll `/api/job`.
