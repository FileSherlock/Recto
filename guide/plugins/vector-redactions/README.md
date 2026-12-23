# Born-Digital Vector Redactions (`vector_redactions`)

Detects black redaction bars on born-digital (`source === 'render'`) PDF pages the moment a page is rendered, turns them into `type: 'redaction'` unified text boxes with `ink` bounds, and ties them to embedded text lines so `redaction_refiner` and `redaction_matching` work out of the box on native vector PDFs without waiting for a full-document OCR pass. No UI: it runs automatically on `page:rendered`.

| File | What it is |
|---|---|
| `web/plugins/vector_redactions/vector-core.js` | DOM-free geometry core (`globalThis.VectorRedactionsCore`): connected components with per-row extents, stacked-bar band splitting, interior tone / rule / bullet filtering, and 2D intersection deduplication |
| `web/plugins/vector_redactions/vector-redactions.js` | Page lifecycle adapter (`document:opening`, `viewer:clear`, `page:rendered`, `redactions:connected`) creating `UnifiedTextBox` redaction boxes and yielding to `ocr_tool` or manual boxes when they cover the same bar |
| `web/plugins/vector_redactions/plugin.json` | Manifest (`order: 48`, `scripts_before_viewer` + `scripts_after_app`) |

## How it detects bars

1. **Rendered pages only.** Requests `Doc.pagePixels(pageNum, { gray: true })` and `Doc.pageSize(pageNum)` once per visited page and proceeds only when `px.source === 'render'` (leaving scanned image pages to `ocr_tool`).
2. **Row-band splitting (`splitBands`).** Two redaction bars on consecutive lines whose vertical padding touches — or a bar touching a thin underline or table rule — arrive from `MaskCore.regions` as a single 4-connected component. `splitBands` tracks `[x0, x1, count]` per row, absorbs 1–2 px corner anti-aliasing bevels, drops sparse vertical border stems, and cuts the component wherever horizontal row extents jump by more than 3 px into separate single-line bars.
3. **Shape and interior tone filtering (`isRedactionBar`).** Drops hollow 1-px frame borders, mid-gray shaded table cells, page-edge bleed strips, narrow vertical column dividers, long thin horizontal rules with no text sharing their row, and tiny square bullets (`≤ 11 × 11 px`), while keeping solid black bars — including bars carrying white exemption overlay lettering such as `(b)(6)`.
4. **Clean coexistence (`overlapShare` & `yieldSupersededBoxes`).** Deduplicates by true 2D intersection share (`> 0.45`), never by centre distance (so adjacent bars `[J.] [Mustermann]` a space apart both stay). Each created box carries `vectorSource = true`; if another detector (such as `ocr_tool`) or the user places a redaction box over the same bar, `vector_redactions` removes its superseded `vectorSource` box on `redactions:connected` before `redaction_refiner` runs, so two boxes never stack on one bar.

## What the PDF itself says

A picture of the page gives a bar's edges to a pixel. Where `redaction_audit` is installed, its
`RedactionAudit.measure(page)` reads them from the file, and `measurePage` puts the bar there:
`refineInfo.source: 'pdf'`, `exact`, both sides of kind `given` with the reason in words, and the
`tolerance` in px. `redaction_refiner` leaves such a bar alone until it is moved. For these bars the
plugin offers **`window.pdfMeasureWidths(box, strings)`**: names in the letter widths of the font the
file carries, with its letter pairs where the line is kerned (`redaction_audit`'s
`RedactionTextWidth`), in the style the bar's Bold and Italic switches choose, `null` for a name with a letter
that font lacks. A bar moved by hand before the answer comes stays where it was put.

## Dependencies

- **Requires `core` (`Doc`, `PDFHooks`), `webgl_mask` (`MaskCore`) and `text_tool` (`utbState`, `UnifiedTextBox`, `renderBox`), all guarded.** Calls `utbConnectRedactionsToLines` (`embedded_text_viewer`) and `calculateAllWidths` (`redaction_matching`) when present.
- **Removing it:** delete `web/plugins/vector_redactions/`, `tests/plugins/vector_redactions/` and this docs folder, and drop its row from [`../README.md`](../README.md).
