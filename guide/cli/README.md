# Command line: `recto-cli`

`tools/recto-cli.mjs` runs Recto's engine without a browser. It uses MuPDF and HarfBuzz as WebAssembly, plus the black-region detector of `webgl_mask`. It answers two questions about a PDF: how was it made, and do its redactions hold? Each answer is one JSON object on stdout, so a person, a script, a CI job or an AI agent can act on it. Like the rest of Recto it needs node and nothing else: no install step, no dependencies, and nothing leaves the machine.

## What it is for

It is a **pre-release check**. Use it on documents you are about to publish or hand out, or on documents whose owner asked for the check. It reports *that* something can still be learned, and how to fix it:

- text left under a bar;
- a gap whose width can be measured;
- letters an embedded font kept;
- an earlier version inside the file.

It never proposes what a bar hides. The fit count is a number, never a list of words, and no field of the output quotes hidden text. It is not a tool for un-redacting documents about other people.

## Commands

```bash
node tools/recto-cli.mjs profile <file.pdf> [--pages 1-3,7] [--lang en|de]
node tools/recto-cli.mjs audit   <file.pdf> [--pages …] [--lang en|de] [--wordlist a.txt,b.txt] [--no-wordlist] [--no-context] [--fail-on high]
node tools/recto-cli.mjs triage  <file-or-dir> [--recursive] [--pages …] [--lang en|de] [--compact] [--text] [--fail-on high]
node tools/recto-cli.mjs schema  [profile|audit|triage] [--lang en|de]
node tools/recto-cli.mjs help
```

| Command | What it reports |
|---|---|
| `profile` | How the file was made, which redaction tool touched it, and what it carries besides the visible page. It covers producer path, redactor signature, page kinds, fonts and what their embedded subsets still hold, metadata, saved versions, comments, attachments, layers, thumbnails, tags, form values, scripts and unused objects. |
| `audit` | Everything `profile` checks, plus every redaction bar on every page, each with a risk, vertical baseline geometry, the evidence and a fix. |
| `triage` | Fast zero-text-reading check of one PDF or a folder of PDFs. Identifies the redaction tool (`tools/cli/redactor.mjs`: Adobe Acrobat's `0 TL` Form XObjects and 1-pt-low bars, PDF-XChange, macOS Preview, Apryse/PDFTron, Pdftools 3-Heights) and whether applied redactions left character widths intact (`tools/cli/triage.mjs`), without quoting any visible or hidden document text. |
| `schema` | The output's fields and the whole finding catalogue, as JSON. Read it once instead of guessing field names. |

| Option | |
|---|---|
| `--pages <list>` | Limits the per-page work (bars, page kinds) to these pages: `1-3,7`, or `8-` for page 8 to the end. |
| `--lang en\|de` | Language of `title`, `detail`, `fix` and redactor evidence. Codes, field names and values stay English. |
| `--wordlist <f,…>` | Word lists for the fit count. Format: one entry per line, UTF-8 or Latin-1; `#` comments, hunspell `/flags` and a leading count line are ignored. Entries may contain spaces. Each entry is also tried capitalised. Default: every `web/plugins/*/words*.txt` in the checkout. |
| `--no-wordlist` | Skip the fit count. |
| `--no-context` | Omit visible neighbour text (`line.before`, `line.after`), anchor characters and overlay labels from `audit` output. |
| `--recursive`, `-r` | Scan subdirectories recursively when `triage` is given a directory. |
| `--fail-on <severity>` | Exit with code 3 when the worst finding is at least this severe. |
| `--text` | A short summary for people instead of JSON. |
| `--compact` | JSON on one line. |

**Exit codes:**

- `0`: done, whatever was found.
- `1`: error.
- `2`: usage error.
- `3`: the `--fail-on` threshold was reached.

On an error, stdout carries `{ "ok": false, "error": { "code", "message" } }`. The error codes are:

- `USAGE`
- `NOT_FOUND`
- `READ_ERROR`
- `NOT_PDF`
- `PASSWORD`
- `PAGE_ERROR` when a page cannot be analyzed. The command stops and identifies the page number.
- `BATCH_ERROR` when directory triage cannot check one or more PDFs.
- `INTERNAL` (set `RECTO_DEBUG=1` for the stack on stderr)

Directory triage finishes the other PDFs and keeps each outcome in `results[]`.
Check `ok` before using `summary.overall`. Any failed file sets `ok` to `false` and
returns exit code 1, even when a successful file reaches the `--fail-on` threshold.
`summary.failedFiles` counts failures. The overall severity covers successful
files only and is `null` when every PDF failed.

## Output

Every command prints an envelope with these fields:

- `tool` (`"recto-cli"`), `version`, `command` and `ok`;
- `file` `{ path, name, bytes, sha256 }`;
- `warnings`: what MuPDF said while reading the file, such as repairs or broken objects.

### Findings

Each finding has the same shape: `{ code, severity, title, detail, fix, data }`. Its parts:

- **`code`**: stable. Branch on it, not on the prose.
- **`severity`**: one of `critical`, `high`, `medium`, `low` or `info`.
- **`title`, `detail`, `fix`**: written for a person, in `--lang`.
- **`data`**: the numbers behind the finding.

Lists of findings are sorted worst first.

| Code | Severity | Scope | Means |
|---|---|---|---|
| `TEXT_UNDER_BAR` | critical | bar | Text under the bar, or printed on it in a dark colour, can be selected and copied. `data.invisible` counts characters of an OCR layer. |
| `IMAGE_UNDER_BAR` | critical | bar | The bar is only drawn over a picture, usually a scan, and something is printed in the picture there. |
| `LINK_UNDER_BAR` | critical | bar | A clickable `Link` annotation (`URI`, such as `mailto:`) still covers the bar (`data.mailto`, `data.uriLength`). The URI itself is never printed. |
| `UNAPPLIED_REDACTION` | critical | document | Redaction annotations were drawn but never applied. |
| `PRIOR_REVISION_TEXT` | critical | document | An earlier version inside the file (an incremental save) has text where the bars are now. |
| `ORPHAN_TEXT_STREAMS` | high | document | Objects no page uses still hold text. |
| `COVERED_TEXT` | high | document | Text is painted over in white or another light colour and still in the file: characters and pages. |
| `WIDTH_MEASURABLE` | high* | bar | The width of the hidden text can be measured. *High when surrounding text narrows candidates to a directory (`data.context`), or for a short gap (up to about 25 characters) that 25 or fewer entries (or two-word pairs on 16+ character spans) fit, or when no fit count was made. Medium up to 500 fits or for an uncounted long gap. Low beyond that. `data.sameWidthBars` lists other bars of the same normalized width. |
| `LETTER_TRACES` | high; medium where the width cannot be measured | bar | On a scan the bar's edge is grey and letters under it darken single pixels. How many and on which sides, not what they are. |
| `BAR_FITS_TEXT` | medium | bar | The bar is cut to the removed characters, so its own width is the text's. |
| `BAR_LENGTH` | low | bar | The bar ends before the margin and has a length of its own. Nothing shows whether that is the text's length. Not given for bars of one length (three or more). |
| `FONT_SUBSET_RESIDUE` | medium | document | An embedded subset font can still draw characters the document never shows: those of the removed text (`data.copies` counts identical subset copies in a merged PDF). |
| `PRIOR_REVISIONS` | medium | document | The file keeps earlier versions. |
| `ENCODED_COPY` | high; medium for a picture or an unknown file | document | A file is printed as base64 code, often the original of a quoted mail. Pages, size and kind only. |
| `OFF_PAGE_TEXT` | medium | document | Text lies outside the part of the page that is shown, usually after cropping: characters and pages. |
| `STRUCTURE_TEXT` | medium | document | The tag structure carries text (ActualText, Alt or E), or a page's own code holds replacement text that the pages do not show. |
| `ANNOTATION_TEXT` | medium | document | Comments carry text. |
| `ATTACHMENTS` | medium | document | Files are attached. |
| `HIDDEN_LAYERS` | medium | document | Some optional-content layers are hidden. |
| `THUMBNAILS` | medium | document | Page thumbnails are embedded and show the pages as they were when the thumbnails were made. |
| `FORM_VALUES` | low | document | Form fields hold values. |
| `METADATA` | low; medium beside bars | document | Document properties are filled in, in the file or its XMP metadata (the keys are listed, the values are not). Medium when title, subject or keywords say words that stand on no page (`data.unseen`) and the file has bars. |
| `BOOKMARKS` | low; medium beside bars | document | Bookmarks say words that stand on no page (`data.unseen`), or the pages have no text to compare them with. |
| `XMP_HISTORY` | low | document | The XMP metadata lists editing steps. |
| `JAVASCRIPT` | info | document | The file has scripts. |
| `OCR_LAYER` | info | document | Scanned pages have a text layer. |
| `NO_BARS` | info | document | No redaction bar was found. |

### `audit`

The `audit` output has these top-level fields:

- **`summary`**: `{ overall, bars, barsByRisk, documentFindings }`. `overall` is the worst severity of anything found.
- **`producer`**: `{ path, producer, creator, evidence[] }`. `path` names the way the file was made, read from the producer strings and from the file itself. It is one of `ms_word_export`, `ms_print_to_pdf`, `gdi_printer_600dpi`, `libreoffice_export`, `chromium_print`, `macos_quartz`, `tex`, `adobe_distiller`, `ghostscript`, `pdf_library`, `scan`, `scan_with_ocr` or `unknown`. Evidence from the file itself includes glyph origins on the 600-dpi grid of a GDI printer driver, and Microsoft's font naming: `CIDFont+F1` for Print to PDF, subset tags `BCDEEE+`, `BCDFEE+` … for Office's own export. A producer string, when there is one, wins.
- **`redactor`**: `{ tool, label, confidence, evidence[] }`. Identifies the redaction software from Form XObject structure, bar baseline geometry (such as Adobe Acrobat's 1-pt downward and 1-pt leftward placement shift), and metadata — even after document properties are sanitized.
- **`pdf`**: `{ version, pages, objects, versions, eofMarkers, linearized, encrypted, repaired }`.
- **`pages`**: `{ count, kinds, checked }`. The kinds are `text`, `scan`, `scan_ocr`, `scan_text`, `graphics` and `empty`.
- **`documentFindings`**, worst first.
- **`bars`**: one object per bar (see below).
- **`fixes`**: one `{ code, severity, fix }` per finding code, worst first. This is the to-do list.
- **`fonts`**: `[{ name, embedded, subset, alphabet, residue }]`.
- **`wordlists`**: `{ files, entries, tested }`, or `null`.

Neighbour text and anchors exclude other redaction marks, white-out and off-page text.

Each object in `bars` has these fields:

| Field | |
|---|---|
| `id`, `page` | `p<page>_b<n>`, numbered top to bottom, then left to right. |
| `source` | `vector` (a filled rectangle or a thick stroke), `raster` (black or evenly dark grey pixels of a scanned page) or `redact_annotation` (a mark not applied). |
| `rect`, `widthPt`, `heightPt` | In points, with the origin at the top left of the page. |
| `risk` | The worst severity of the bar's findings, or `low` when it has none (`info` when the bar is a design element). |
| `line` | `{ font, sizePt, fontFrom, before?, after? }`: the font the hidden text is measured in, and the visible text either side (omitted with `--no-context`). `fontFrom` is `neighbour`, `line`, or `page` (the page's most used font of the same family and size, when the line shows nothing but spaces). |
| `hiddenText` | `{ characters, invisible, onBar }`, or `null`. |
| `linkUnderBar` | `{ count, uriLength, mailto }`, when a clickable `/Link` `/URI` annotation covers the bar. |
| `overlayText`, `design` | Light text on the bar: a label such as «(b)(6)», or `design: true` for a dark box with text on it that is not a redaction. |
| `anchors` | `{ left, right }`: the glyph, space or margin each edge is measured from, or on a scan the printed character next to it (`ink`), whether or not the OCR read it. Each holds `kind`, `char` and `gapPt`. |
| `vertical` | `{ topAboveBaselineEm, bottomBelowBaselineEm, heightEm, lowBar }`, or `null` on scans. `lowBar` flags vector bars shifted ~1 pt low relative to the baseline, as Adobe Acrobat draws them. |
| `measurement` | `{ method, widthPt, estChars, edgeOffsetPt, edge, padPt?, context?, sameWidthBars? }`, or `null` when the width cannot be measured. `method` is `neighbours` (the visible text on both sides — or a justified paragraph's shared right margin — stayed in place) or `box_edges` (the bar is cut to the removed glyphs). `edgeOffsetPt` is `0` for a box drawn from the first pen position, or `1` for the same box 1 pt to the left, as Acrobat draws it. `context`, when present, is `email_localpart`, `email_address`, `salutation_name`, `org_member` or `mail_header`. `sameWidthBars` lists other bars of the same normalized width (`±0.02 em`, or `±1.5 pt` at the same font size on scans). |
| `fits` | `{ tested, excludedByAlphabet, fitting, bits, phraseFitting?, tolerancePt, scale, calibrationSamples, wordlists }`, or `null`. The number of word-list entries (and two-word pairs in `phraseFitting` for 8+ character non-email spans) that would fit the width, never the entries themselves. |
| `findings` | The bar's own findings. |

## How the audit reads a bar

1. **Bars.** A bar is one of these:
   - a dark (luminance ≤ 0.25) opaque rectangle, merged with the pieces it touches on one band;
   - a solid black region of a scanned page, found at 96 dpi by `MaskCore.regions` and cut into bands so that bars touching on neighbouring lines stay separate;
   - a `Redact` annotation.
2. **Hidden text and links.** A glyph inside the bar counts as hidden when any of these holds:
   - it was painted before the bar;
   - it is invisible (text render mode 3, an OCR layer);
   - it is dark text painted on the bar.

   Light text painted on the bar is a label. A `/Link` annotation with a `/URI` action left over the bar raises `LINK_UNDER_BAR`.
3. **Width.** The width can be measured in two ways.
   - **Neighbours:** when the visible text on both sides stayed where it was (or, except on scans, when a mid-paragraph bar reaches a justified paragraph's shared right margin), the hidden text's width is the gap between the end of the left neighbour (or left margin) and the start of the right neighbour (or justified right margin). A neighbour is no further from the bar than one space and some padding: a tab or a column gap is not hidden text. On a scan the neighbour may be print the OCR missed, such as the quotes and angle brackets round an address; it is found in the page's pixels, to about 1 pt.
   - **Box edges:** when a vector bar is cut to the removed glyphs, its own width is the text's width. The left edge then sits on the pen position, to the hundredth of a point, or 1 pt before it. The right edge sits 1 pt before the next glyph, give or take one 0.12-pt grid step.

   A bar that ends before the margin with nothing to measure between is no measurement: its length may be the text's or the redactor's choice. It gets the remark `BAR_LENGTH`, and none at all when at least two other such bars have the same length.
4. **Font.** The hidden text is measured in the line's own font, with its own widths. When the left side is a bold label (`**Von:**`, `**From:**`), the regular value font of the same family and size (from the right side or from the page) is chosen. Empty-line bars fall back to an adjacent row's font or the page's body font. The alphabet is taken from the glyph outlines of the embedded subset, not from the declared character map (with PDF noncharacters stripped). A subsetter keeps the full map; the outlines show what it really kept. A word with a letter the subset cannot draw cannot be the hidden text.
5. **Calibration.** Producers lay text out slightly off its nominal size: Word sets 11 pt text at 11.04 pt and measures it at 11. The audit fits a scale `k` to the page's own visible words in that font and size, and takes the tolerance from their spread: `max(0.15 pt, 3σ)`. It drops words that another font, a tab or a removal interrupts, and pairs far off the rest.
6. **Fit count, context and correlation.** Single-word and multi-word entries are indexed per font and counted in `O(log M)`; ordered two-word pairs (`phraseFitting`) are counted in `O(M)` so multi-word prose clauses are distinguished from single-token gaps. Surrounding text (`@domain`, `<…>` / `mailto:`, salutations/titles, header org tags, or `From:`/`To:`/`Cc:` fields) flags directory-constrained bars (`context`), and measurable bars of 4–30 characters of matching width in the same font family are cross-referenced in `sameWidthBars`.

## Workflows

**Before releasing a document**:

```bash
node tools/recto-cli.mjs audit letter_redacted.pdf --text
```

**In a pipeline** (fail the job when anything high or worse is left):

```bash
node tools/recto-cli.mjs audit out.pdf --compact --fail-on high > audit.json
```

**For an AI agent:**

1. Run `schema` once, and keep the field names and codes from it.
2. Run `audit <file> --compact`.
3. Read `summary.overall` first, then `fixes` (one line per problem, worst first).
4. Open `bars` only for the details a fix needs:
   - which bar (`id`, `page`, `rect`);
   - what it is next to (`line.before`, `line.after`);
   - why it was flagged (`findings[].data`).
5. Re-run after fixing. The run is done when `summary.overall` is `low` or `info`.

Branch on `code` and `severity`, never on the prose. `profile` alone answers "how was this file made, and what does it carry?" without looking at bars.

## Limits

- **Word lists and two-word pairs.** Beyond explicit entries in the word list, `phraseFitting` counts two-word combinations, not arbitrary three-or-more-word clauses, numbers or addresses. A width that no entry fits still leaks the length.
- **No fit count on scans.** OCR and pixel positions are too rough for it, so `fits` is omitted while width, character estimate, context and `sameWidthBars` are still reported.
- **Horizontal text only.** Vertical and rotated text is not measured.
- **Calibration needs words.** It needs at least five words in the bar's font and size on the page. Otherwise `k` is 1 and the tolerance is 0.24 pt.
- **The font choice is a judgement.** Bold `Label:` headers prefer the page's regular counterpart font and empty-line bars fall back to an adjacent row or the page's body font, yet a bold heading without a colon and nothing to the right will still measure in that heading's weight. `line.font` says which one was used.
- **The producer path is a heuristic.** It reads producer strings and patterns. `unknown` is a common answer for files whose properties were removed.

## Code

| File | |
|---|---|
| `tools/recto-cli.mjs` | Arguments, envelope, exit codes, `--text`, `schema`. Exports `runProfile`, `runAudit` and `runSchema` for use in-process. |
| `tools/cli/analyze.mjs` | `analyzeDocument`: one pass over the file. Every page is walked once, and fonts, the document checks and the producer path are read. |
| `tools/cli/audit.mjs` | `auditDocument`: bars, hidden text, measurement, calibration, fit count, earlier versions. |
| `tools/cli/encoded-text.mjs` | Files printed as base64 on the pages: found from the letters, judged by kind (text, PDF, picture), never quoted. Mail signatures (DKIM) are left out. |
| `tools/cli/edge-traces.mjs` | Letters that darken single pixels of a scanned bar's grey edge. Ink that goes on outside the bar is a neighbour's and does not count. On 985 bars painted over known text and again over white paper: no false alarm. |
| `tools/cli/hidden-copies.mjs` | Copies the pages do not show: text painted over or outside the page, bookmarks, replacement text, titles, the scan under a drawn bar. Bookmarks, titles and replacement text count only when they say words that stand on no page. |
| `tools/cli/page-walk.mjs` | `walkPage`: every glyph, fill, stroke and image of a page through a MuPDF device, in drawing order. |
| `tools/cli/pdf-objects.mjs` | Fonts (widths, ToUnicode, glyph outlines through HarfBuzz), metadata, annotations, attachments, layers, tags, unused objects. |
| `tools/cli/findings.mjs` | The catalogue: codes, severities, English and German prose. |
| `tools/cli/wordlist.mjs` | Reads word lists. |

The tests are `tests/cli/*.test.mjs` (`node --test "tests/cli/*.test.mjs"`). They build their redacted PDFs in memory (`tests/cli/fixtures.mjs`): a box over text, dark text on a bar, an applied redaction, unapplied marks, an incremental save, a scan with an OCR layer, metadata, and a redaction done right. Each test checks what the audit must find, and that no output contains the hidden words.
