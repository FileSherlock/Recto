# Pre-release redaction audit (`redaction_audit`)

Checks an open PDF before release — right in the browser, in a dedicated WebAssembly worker — and lists what a reader of the file could still learn and how to fix it: which redaction tool touched the file (from Form XObject fingerprints and baseline geometry, even after metadata is wiped), text or clickable links left under a bar, unapplied redaction marks, earlier incremental-save revisions, embedded font subset residues, measurable bar widths (with single-word and two-word fit counts, directory contexts and equal-width bar links), metadata, comments, attachments and hidden layers.

Like `tools/recto-cli.mjs audit` and `triage`, it upholds the pre-release check contract: **it reports counts, geometry, finding codes and fixes only — never hidden text, metadata values, link URIs or candidate words.** Nothing leaves the browser.

| File | What it is |
|---|---|
| `web/plugins/redaction_audit/engine/*.mjs` | The pure-JS audit & triage engine (`page-walk`, `pdf-objects`, `findings`, `redactor`, `encoded-text`, `edge-traces`, `analyze`, `audit`, `triage`), kept byte-identical to `tools/cli/*.mjs` (`tests/plugins/redaction_audit/core.test.mjs`), plus `wordlist-parse.mjs` |
| `web/plugins/redaction_audit/audit-worker.js` | Dedicated `{ type: 'module' }` Web Worker owning its own MuPDF + HarfBuzz WebAssembly instances and optional `MaskCore` (supporting both `audit` and zero-text `triage`), terminated when a document closes so WASM heap memory returns to the OS |
| `web/plugins/redaction_audit/redaction-audit.js` | Docked side panel, EN/DE switch, redactor tool badge, low-bar baseline tags, JSON report export, risk filter pills, bar cards, SVG page overlays and `window.RedactionAudit.triage()` |
| `web/plugins/redaction_audit/panel.html` | `#ra-panel` (`data-side-panel`) |
| `web/plugins/redaction_audit/toolbar_button.html` | `#toggle-ra-tool` and its severity/count badge (`#ra-badge`) |

## The panel

| Control | id | What it does |
|---|---|---|
| Redaction Audit (tool column) | `toggle-ra-tool` | Shows / hides the panel; `#ra-badge` shows the urgent finding count (or `✓` when nothing exceeds `low`) coloured by `summary.overall` |
| Language (`EN` / `DE`) | `ra-lang` | Switches finding titles, details, fixes, redactor evidence and UI labels between English and German |
| Page highlights | `ra-overlay-toggle` | Shows / hides risk-coloured SVG outlines (`svg.ra-overlay-layer`) over audited bars on the current page while the panel is open |
| Export JSON | `ra-export` | Downloads `<document>-redaction-audit.json` in the `recto-cli audit` envelope |
| Run again | `ra-run` | Re-runs the audit over `Doc.bytes()` |
| Hide the panel | `ra-close` | Closes the panel and clears page highlight rings |

It is a docked side panel (`data-side-panel`, `order: 35`), 360 px wide by default and resizable by its left grip (or a bottom sheet on screens `≤ 768 px`), sharing the right side one at a time via `sidepanel:shown`. Its open state, language and overlay toggle are kept in `localStorage` (`recto.audit.open`, `recto.audit.lang`, `recto.audit.overlays`); by default it starts closed and spawns no worker until opened.

The summary card displays the detected **Redactor tool** badge (e.g., `Adobe Acrobat (high)`, `Pdftools / 3-Heights (high)`, `PDF-XChange Editor (high)`) with a hover tooltip listing the structural Form XObject and baseline evidence; individual bar cards tag bars exhibiting Adobe Acrobat's 1-pt downward and 1-pt leftward shift (`low bar (-1 pt)`, `-1 pt left`). `window.RedactionAudit.triage()` runs the fast zero-text triage pass in the same worker.

Clicking any bar card (or a peer chip under `same width:`) turns to that bar's page via `goToPage`, scrolls the bar into view and pulses its SVG frame; clicking a bar's SVG frame on the page selects and scrolls to its card in the panel.

## Measuring for a matcher

`RedactionAudit.measure(page)` (`measure.mjs`, in the same worker) says how wide the text under
each bar of a digital page is, in points, and gives the letter widths of the font beside it, in
every style the file carries. It returns widths, never text. Two ways, by what made the bar:

- **Cut to the text** (Acrobat's redaction, for one): the bar is exactly as wide as the letters it
  removed, in place or a whole point to the left. The letters beside the bars show which, and the
  bar's own edges are then the text's. On a page whose original is at hand, 17 of 17 bars were within
  0.01 pt.
- **Drawn by hand**: the text ends at the letters beside the bar, up to 0.16 pt off on that page.

Chrome, LibreOffice and others set some pairs of letters closer (Ta, Av), Word does not unless
told to. `kerning.mjs` finds the pairs in the font the file carries, or in the site's face of the
same name and widths, and reads off the page whether the bar's line uses them: `kerning: 'on'` or
`'off'` where the line's own pairs show it, or three other lines of the size that all agree, else
`'open'`. `window.RedactionTextWidth(bar, text, face)` (`text-width.js`) adds a text up accordingly;
an open one is taken both ways and the nearer counts, so the right text is not lost to a guess, at
the price of one to three more wrong names in a thousand. On 24 bars of a page printed by Chrome
24 right names fit, 19 without the pairs.

A bar with text still under it, a bar on a scan, and a bar with nothing beside it are left out.

## Dependencies

- **Requires core (`Doc.bytes`, `Doc.pageSize`, `Doc.pageImageRect`, `PDFHooks`, `assetURL`) and the vendored MuPDF + HarfBuzz WebAssembly modules.**
- **Optional guarded integrations:** loads `plugins/webgl_mask/mask-core.js` inside the worker when present in `window.RECTO_ASSETS` (for raster bars on scanned pages), and discovers any shipped `plugins/*/words*.txt` word lists from `window.RECTO_ASSETS` without naming any plugin.
