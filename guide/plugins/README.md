# Optional Plugins

Everything in this folder documents a plugin that **Recto does not need**. The core
(`web/core/`) and the three baseline plugins — `text_tool`, `embedded_text_viewer`,
`webgl_mask` — never reference anything documented here.

That is the contract: **this folder is the only place in the guide that names an optional
plugin.** If you ever find a baseline document naming one, that's a leak worth fixing.

Every plugin, optional or not, is one self-contained folder under `web/plugins/`: a
`plugin.json` manifest, its HTML fragments (`toolbar_button.html`, `options_bar.html`,
`settings.html`, `sidebar_tools.html`, …) next to its scripts and styles, and whatever data it ships. There
is no server side to any of them — every plugin here runs entirely in the browser.

## Installing a plugin

Drag its folder into `web/plugins/` and reload. `tools/build.mjs` (which the dev server
runs on every request for the page, and a deploy runs once) finds every folder that holds a
`plugin.json` and inlines its fragments, styles and scripts into the page; `index.html`,
the template and the build script are never edited. If the manifest names a file that is
not there, the build fails and says which.

## Removing a plugin

Nothing else in the repo or the guide has to change:

1. Delete the plugin folder (e.g. `web/plugins/redaction_matching/`) and reload. The build
   scans `web/plugins/` for folders holding a `plugin.json`, so it simply stops being found.
2. Delete its tests folder, if it has one (e.g. `tests/plugins/redaction_matching/`) — a
   plugin's own suites and browser-smoke steps travel with it.
3. Delete its docs folder (e.g. `guide/plugins/redaction-matching/`).
4. Delete its row from the table below.

Verified by `tests/index-page.test.mjs` for every installed plugin: built without it, the
page holds no reference to `plugins/<name>/` and the asset map no entry for it. With
`redaction_matching` removed, no Name matching panel (`#tools-sidebar`) or its toggle button
appears in the page — the panel, its CSS, and its wiring all live in the plugin.

## Testing

```bash
node --test "tests/**/*.test.mjs"          # every suite, the optional plugins' included
node tests/smoke/smoke.mjs                 # the whole site in headless Chrome (needs ../tol0's puppeteer-core)
```

An optional plugin keeps its tests in `tests/plugins/<name>/`: `*.test.mjs` suites for
`node --test` (a `page.test.mjs` that checks its controls on the generated page skips
itself when the plugin is not installed), and optionally a `smoke.mjs` whose exported
`switches` / `settle` / `exercise` / `quiesce` steps the browser smoke test picks up when
the plugin is installed.

## Auto OCR

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `ocr_tool` | [ocr-tool/](ocr-tool/) | Byte-exact blind-reader OCR of the page rasters (client-side); certified lines land as editable `ocr` text boxes, detected redaction rectangles as `redaction` boxes. **MuPDF pixel view**: draws any text box from the reader's glyph bitmaps on mupdf's ¼-px lattice and diffs it against the page (via text_tool's `utbPixelRender` seam). Defines two optional seams a matcher may call: `window.ocrTestHypothesis` (a candidate name judged by the page pixels) and `window.ocrMeasureWidths` (candidates measured in the page's own face) | Shipped reads of the startup document in `web/plugins/ocr_tool/cache/<sha256>.json`; this browser's own reads in IndexedDB (`recto-ocr-cache`) |

- **Requires `text_tool`** (renders through the unified text box system). It reads without `embedded_text_viewer` too, but the redaction boxes it detects are tied to their lines by that plugin (`utbConnectRedactionsToLines`, guarded): without it no bar has a line, and a refiner or matcher has nothing to work with on it.
- Its `engine/` + `glyphs/` folders (`web/plugins/ocr_tool/engine/`, `…/glyphs/`) are synced verbatim from the external `tol0` repo by its `tools/sync-recto.mjs` (`npm run sync:recto` there), which knows the `web/plugins/ocr_tool/` layout — edit the engine there, never in this repo. Cache-busters need no attention: the build stamps every script with its content hash. `npm run recto-test` there smoke-tests the embedded engine and the pixel view end to end.

## Word source

Asks of a page that was read whether Word laid it, and if so finds the Word document behind
it: margins, paragraphs, indents, tab stops, styles, and where Word put every letter. The read
letters are then drawn there, finer than the page's pixels show; one button turns the page into
Frame text laid by the same rules, so that typing goes on as it would have in Word; another
saves the document as a `.docx`. Pages that are not US Letter at 96 dpi and documents that
start like an e-mail are left alone.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `word_source` | [word-source/](word-source/) | Read lines → the Word paragraphs behind them (`engine/`, synced from tol0, in a worker) → exact letter positions, editable Word text, a Word file | Nothing |

- **Requires `text_tool`**: it reads `utbState.boxes`, sets `laidCharX` on them and adds Frame
  text. It works on `ocr` boxes after `text:read`, or on the PDF's own text (`embedded`)
  where a page has no scan; without either there is nothing to ask.
- Its `engine/` folder is synced verbatim from the external `tol0` repo by the same
  `npm run sync:recto` as the others: edit it there, never here.

## Base64 attachment decoder

Finds base64 bodies (the wrapped-line body of an email attachment, a form's attached file)
in the document's OCR read, decodes them in the browser, sniffs each file's type from its
bytes (about 40 types: documents, images, audio, video, archives, markup, text) and lists
them in the **Attachments** side panel as cards — the name the MIME headers declare, size,
pages, how far the file can be trusted (exact, incomplete, unproven, damaged), a preview for
an image, View (a new tab, as the type allows: markup only ever as plain text, archives and
Office files not at all) and Download. It reads the `ocr` boxes and nothing else: the embedded
layer is another OCR's text, nothing certifies its characters, and it is never decoded. After
a document loads it waits for the read to settle (the `ocr_tool` state read through a guarded
global), scans, counts what it found on its tool's badge, and shows its panel when no other
side panel is showing.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `base64_tool` | [base64-tool/](base64-tool/) | Base64 bodies in the OCR read → decode → typed, judged cards to view or download, in a docked side panel (`b64-core.js` the DOM-free core, `base64-tool.js` the panel) | Whether the panel was shown, in `localStorage` (`recto.attachments.open`) |

- **Requires `text_tool`** (reads `utbState.boxes`; all access guarded so removal
  never throws) **and an `ocr_tool` read**, its only text source: without one it lists
  nothing and says why.
- **Shares the right side** with the other side panels, one at a time, through the
  `sidepanel:shown` convention.

## Redaction matching

Candidate-name matching against redaction bars: it owns the *Name matching* right panel (the
`#tools-sidebar` host, its toggle button, CSS, and wiring — sharing the right side with the Text
panel one at a time, through the `sidepanel:shown` convention) plus the name lists, the bars'
name formats and the fits of the selected bar. It does **not** detect bars itself — it matches names against
whatever `redaction` boxes exist on the page, so it needs a detector installed to have
anything to work on.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `redaction_matching` | [redaction-matching/](redaction-matching/) | Candidate-name → redaction-bar width matching in the bar's own face; owns the *Name matching* panel (the selected bar's fits, a name field, the bar's format, a starts-with / ends-with filter, the name lists). Names that tie on width are all listed — click one or press `[` / `]` to choose the bar's label; page-pixel verdicts (`✓ ✗ –`) rank them when a hypothesis tester is present. Two bars that are one name (a space apart, or split over a line break) are read as one person: first name on one bar, last name on the other | The name lists, `web/plugins/redaction_matching/names.json` (People) and `contacts-businesses.json` (Businesses), fetched once |

- **Developed in its own repository**, `redaction-matching-rust` (`../redaction-matching-rust`,
  beside this one, like tol0; its matcher is Rust, compiled to `engine.wasm`). `web/plugins/redaction_matching/`, `tests/plugins/redaction_matching/` and
  `guide/plugins/redaction-matching/` are verbatim copies of its folders at the same paths, synced
  in by its `npm run sync:recto` — edit them there, never in this repo; the sync refuses to
  overwrite a copy that was changed here. Its `npm run serve` is this site with its working copy in
  place of the synced one (`tools/serve.mjs --plugin`), so it looks exactly as it will here.

## Redaction refiner

Redraws detected redaction bars to the true hidden-name extent by reading the
words that surround each bar: punctuation is flush only when the mark binds
toward the bar (a comma binds left, so `EPSTEIN, ███` keeps its space while
`███, and` is flush); a whole word (in the shipped English word list, the
candidate-name pool, or capitalised) has a real space before it, so the edge is
redrawn one space-width in; a word *fragment* (`nd` left over when the redaction
dropped the `a` of `and`) has its missing letters next to the bar, so the edge is
redrawn one space plus those letters in. Spaces and letters are sized from the
neighbour word's own font. It works from the embedded layer at once and re-derives
from the OCR words when that (slower) pass lands. No UI — it runs on the generic
`redactions:connected` PDFHooks event that `embedded_text_viewer` emits after
snapping redactions to lines.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `redaction_refiner` | [redaction-refiner/](redaction-refiner/) | Redraws redaction bars to the hidden-name extent via surrounding words, punctuation and a word list | The word list, `web/plugins/redaction_refiner/words.txt` (fetched once) |

- **Attaches through the `redactions:connected` hook and guarded globals** (`renderBox`,
  `calculateAllWidths`, `getNaturalSpaceWidth`, `GEO`, `state.namesData`) — never imports.
- **Emits `redaction:refined`** (generic, names no consumer) with the remnant slivers it
  found sticking out of a bar — the hidden name's own first/last letters.
  `redaction_matching` listens and fills that box's starts-with / ends-with filter from
  them; without a refiner the event never fires and the filter stays manual.
- **Needs `redaction` boxes tied to the text around them** — an `embedded_text_viewer` or
  `ocr_tool` line, tied by `embedded_text_viewer` (`utbConnectRedactionsToLines`, the
  `redactions:connected` event it emits): without that plugin no bar is tied to a line, even
  on a page OCR read, and the refiner no-ops. The hook emission is generic and names no
  plugin, so it stays put — emitting into the void — if the refiner is removed.

## Image adjustments

Shows the pages through Affinity's adjustment layers — Invert, Curves, Levels,
Brightness / Contrast, Threshold — computed as Affinity computes them, to read a scan:
invert it, raise its contrast, stretch its darkest tones. The document is never changed;
every analysis keeps reading the page's own pixels. A ribbon bar with the quick controls and
Affinity's presets, and a floating panel with the adjustment stack and the Curves graph
(histogram, pickers for the black, white and grey point).

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `image_adjust` | [image-adjust/](image-adjust/) | An SVG filter of 256-entry tables over the page image (and `webgl_mask`'s overlay when it is on); an exact export of the adjusted page as PNG | The adjustment stack, in `localStorage` (`recto.imageAdjust`) |

- **Requires nothing.** It reads pixels through `Doc`, and styles `webgl_mask`'s
  `.webgl-overlay` by its class when it is there.

## Pre-release redaction audit

Runs the pre-release redaction check (`audit-worker.js`, owning its own MuPDF + HarfBuzz
WebAssembly instances over `Doc.bytes()`) in the browser and lists what can still be learned
from an open PDF and how to fix it — text or clickable links left under a bar, unapplied
redaction marks, incremental-save revisions, embedded subset font residues, measurable widths
with word-list and two-word fit counts, directory contexts and equal-width bar correlations —
without ever quoting hidden text, metadata values, link URIs or candidate words.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `redaction_audit` | [redaction-audit/](redaction-audit/) | Docked *Redaction Audit* side panel (EN/DE prose, risk filter pills, remediation list, document checks, interactive bar cards, JSON export) and risk-coloured SVG outlines over audited bars on the page | Panel state, language and overlay preference in `localStorage` (`recto.audit.open`, `recto.audit.lang`, `recto.audit.overlays`) |

- **Requires core (`Doc`, `PDFHooks`, `assetURL`) alone.** Uses `webgl_mask`'s `MaskCore`
  when present in `window.RECTO_ASSETS` (for raster bars on scans) and any `words*.txt` word
  list in `window.RECTO_ASSETS`, without naming any optional plugin.
- **Shares the right side** with the other side panels, one at a time, through `sidepanel:shown`.

## Embedded PDF text editor & clean PDF saver

Edits real embedded PDF text lines in place (masking the old raster ink with sampled paper colour and matching ink colour, with `Delete` erasure and Undo/Redo), applies page rotation/deletion, and writes clean re-subsetted single-revision PDFs (`Ctrl+S` or **Apply** in place) in a dedicated MuPDF worker.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `pdf_editor` | [pdf-editor/](pdf-editor/) | Single-click embedded text editing (`#toggle-pe-edit`), page rotate/delete, live **Apply** and **Save PDF** (`#pe-save-btn`, `Ctrl+S`) via `pdf-write-worker.js` (`engine/pdf-writer.mjs`); exposes `window.PDFEditor.registerSource` for other editing tools | None |

## Leak-free redaction tool

Marks words (click) or regions (drag) for content-stream redaction in three length-hiding modes — **`Line end`** (bar extended to right margin), **`"REDACTED"`** (inline replacement + line reflow) and **`Random`** (bucket-randomized bar width + line reflow) — scrubbing hidden glyphs, scanned pixels, overlapping `/Link` annotations, thumbnails and font subset residues.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `redact_tool` | [redact-tool/](redact-tool/) | `#toggle-redact-tool` + contextual `#redact-options-bar` (`Line end`, `"REDACTED"`, `Random`, `Apply`, `Clear`) and live SVG previews, delegating PDF writing to `window.PDFEditor` (guarded) | None |

## Born-digital vector redaction detector

Detects black redaction bars on born-digital (`source === 'render'`) PDF pages as soon as a page renders, splits touching stacked bars by row extents, drops hollow borders, rules and bullets, creates `redaction` boxes with `ink` bounds, and yields to `ocr_tool` or manual boxes when they cover the same bar.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `vector_redactions` | [vector-redactions/](vector-redactions/) | Headless born-digital vector redaction bar detector (`vector-core.js` + `vector-redactions.js`), connecting bars to embedded text lines for `redaction_refiner` and `redaction_matching` | None |

## German & French word list

Drop-in German, Swiss-German (`ss`-orthography) and French word list (`words-de-fr.txt`, ~16k screened words) and administrative/academic abbreviation pack (`lic.`, `iur.`, `z.Hd.`, `bzw.`, `Mme.`, …), discovered automatically via `RECTO_ASSETS` / `web/plugins/*/words*.txt` by `redaction_refiner`, `redaction_audit` and `recto-cli`.

| Plugin | Docs | What it does | Data it keeps |
|---|---|---|---|
| `wordlist_de_fr` | [wordlist-de-fr/](wordlist-de-fr/) | German, Swiss-German and French word list + abbreviation registration via guarded `RedactionRefiner.addAbbreviations` | `web/plugins/wordlist_de_fr/words-de-fr.txt` |

## Dependency order

```mermaid
flowchart TB
  subgraph Build["Build & Dev Tooling (tools/)"]
    B["build.mjs"] -->|"Scans plugin.json"| IDX["web/index.html + web/generated/*"]
    S["serve.mjs"] -->|"Rebuilds on request"| IDX
  end

  subgraph Core["Core Shell (web/core/)"]
    H["hooks.js (PDFHooks + assetURL)"]
    G["geometry.js (GEO: 96 DPI px / 72 DPI pt)"]
    ST["state.js (state + els)"]
    DS["doc-service.js (Doc API + LRU Blob URLs)"]
    PW["pdf-worker.js + pdf-document.js (MuPDF 1.28.0 WASM)"]
    PV["pdf-viewer.js + ui-events.js + app.js"]
    DS <-->|"Priority Queue RPC"| PW
    PV --> DS
    PV -->|"Emits lifecycle events"| H
  end

  subgraph Baseline["Baseline Plugins (web/plugins/)"]
    TT["text_tool (HarfBuzz 14.4.0, StoryCore, SVG/ForeignObject, TextPanel)"]
    ETV["embedded_text_viewer (Two-tier lean/full span extraction)"]
    WM["webgl_mask (MaskCore worker + WebGL rim transmission shader)"]
  end

  subgraph Optional["Optional Plugins (web/plugins/)"]
    PE["pdf_editor (Embedded text editor, MuPDF writer worker, Apply & Save PDF)"]
    RT["redact_tool (3 length-hiding modes: Line end, REDACTED, Random + reflow)"]
    OCR["ocr_tool (BlindOCR, FreeType 2.13 port, Producer Law, Pixel/Hypothesis View)"]
    WS["word_source (Word paragraph & layout recovery, editable Frame text, .docx export)"]
    VR["vector_redactions (Born-digital vector bar detector & stacked-bar splitter)"]
    RR["redaction_refiner (Word corpus, sibling bar & remnant solver)"]
    WL["wordlist_de_fr (German/Swiss/French word list & abbreviations)"]
    RM["redaction_matching (Candidate templates, linked pairs, hypothesis ranking)"]
    IA["image_adjust (Affinity Photo cubic splines, Levels/Curves SVG filters)"]
    B64["base64_tool (OCR base64 block recovery, MIME sniffer, CRC/DER verifier)"]
    RA["redaction_audit (Pre-release PDF & bar audit/triage worker, EN/DE side panel, SVG rings)"]
  end

  H ==> Baseline
  H ==> Optional
  RT -.->|"PDFEditor.registerSource"| PE
  PE -.->|"Guarded utbState"| TT
  VR -.->|"Guarded MaskCore / utbState"| TT
  WL -.->|"RECTO_ASSETS + addAbbreviations"| RR
  OCR -.->|"Guarded seams (utbPixelRender, ocrTestHypothesis)"| TT
  WS -.->|"Guarded utbState / Shaping"| TT
  OCR -.-> RM
  RR -.->|"redaction:refined"| RM
```

```
pdf_editor         ──guarded globals──> text_tool ──> core (web/core/)
redact_tool        ──guarded globals──> pdf_editor, text_tool ──> core
vector_redactions  ──guarded globals──> webgl_mask, embedded_text_viewer, text_tool ──> core
redaction_matching ──runtime globals──> text_tool ──> core
ocr_tool           ──runtime globals──> text_tool ──> core
word_source        ──runtime globals──> text_tool ──> core
base64_tool        ──runtime globals──> text_tool ──> core
image_adjust       ──Doc, PDFHooks──────────────────> core
redaction_audit    ──Doc, PDFHooks──────────────────> core
redaction_refiner  ──'redactions:connected'──> embedded_text_viewer ──> core
redaction_refiner  ──'redaction:refined'  ──> (redaction_matching listens, optionally)
wordlist_de_fr     ──RECTO_ASSETS + guarded addAbbreviations──> (redaction_refiner, redaction_audit)
```

Load order follows each manifest's `order` (ties by name): `embedded_text_viewer` 10,
`pdf_editor` 15, `webgl_mask` 20, `image_adjust` 25, `redact_tool` 28, `base64_tool` 30,
`redaction_audit` 35, `redaction_matching` 40, `vector_redactions` 48, `redaction_refiner` 50,
`wordlist_de_fr` 52, `ocr_tool` 60, `word_source` 62, `text_tool` 70. None of the attachments above depends on it — they resolve
at call time, inside event handlers.

- **`redaction_matching` attaches to `text_tool` through guarded globals**, not imports. See
  [the seam contract](#the-seam-contract).
- **It needs a source of `redaction` boxes.** `ocr_tool` emits them on scans, `vector_redactions`
  emits them on born-digital rendered pages, and the Add-Box tool creates them manually; without
  any of those, there is simply nothing to match.
- **Text is measured by `text_tool`'s shaper.** `redaction_matching` and `redaction_refiner`
  call `Shaping.widths(request)` (HarfBuzz as WebAssembly, `web/plugins/text_tool/shaping.js`)
  behind a `typeof Shaping !== 'undefined'` guard, and `ocr_tool` reads a face's kern table
  through `FontCatalog.metrics` (→ `Shaping.fontMetrics`). Without `text_tool` nothing is
  measured and nothing throws.
- **The Match controls** live in `text_tool`'s Text panel: Pair kerning (`#kerning`, a
  checkbox — the effective kerning of the selected box), the width tolerance and the letter
  case in its Redaction match section (`#tolerance`, `#tt-name-case` — as typed / UPPERCASE /
  FIRST name / LAST name; the box
  field `uppercase` is `false | true | 'first' | 'last'`, applied through `utbApplyCase`).
  `redaction_matching` reads them if present and no-ops if not.

## The seam contract

`text_tool` is a baseline plugin and does not depend on the redaction suite. But it does
contain `typeof fn === 'function'` guarded call sites for functions that only
`redaction_matching` defines — `createNewRedaction`, `calculateWidthsForRedaction`,
`selectRedaction`, `updateAllMatchesView`, `renderCandidates`, `syncNameSettingsUI`.

These are **deliberate re-attachment seams**, and they work in both directions:

- **Plugin installed** — `api.js` is a `scripts_before_viewer` entry in the plugin's
  `plugin.json`, with no IIFE wrapper, so its top-level `function` declarations are true
  globals. The guards resolve and the call
  sites light up.
- **Plugin absent** — the guards are false and the call sites silently no-op. Nothing breaks,
  nothing is left dangling.

`text_tool` also declares a `type: 'redaction'` box variant with a few fields only this suite
populates (`widths`, `tolerance`, `nameSettings`, `candidates`). Those are inert when the
suite is absent. See [Unified Text Box](../architecture/unified-text-box.md).
