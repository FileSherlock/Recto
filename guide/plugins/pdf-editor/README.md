# Embedded PDF text editor & clean PDF saver (`pdf_editor`)

Edits real embedded PDF text lines in place, writes newly added text boxes and page operations (rotate 90°, delete page) into the PDF content stream in a dedicated MuPDF WebAssembly worker, and saves clean single-revision PDFs (`Ctrl+S`).

When a page has edits and redactions, the writer first applies the edits and adds
the new text boxes. It then reads the updated page and redacts the marked areas
before saving. Standalone images retain their aspect ratio on a 612-point-wide
PDF page. Mark positions scale with the original image dimensions.

| File | Role |
|---|---|
| `web/plugins/pdf_editor/engine/pdf-writer.mjs` | Pure-JS PDF writer (`editPdf`): surgical glyph removal (`applyRedactions(false, 2, 0, 0)`), vector text writing, three leak-free redaction modes, page rotation/deletion, link/thumbnail cleanup and `subsetFonts()` |
| `web/plugins/pdf_editor/pdf-write-worker.js` | Dedicated `{ type: 'module' }` Web Worker owning MuPDF WASM and lazy-cached font binaries |
| `web/plugins/pdf_editor/pdf-editor.js` | Single-click embedded text editing, paper-colour whiteout backing + ink sampling, `Delete` erasure with `utbUndo` support, live `Apply` and `Ctrl+S` download |
| `web/plugins/pdf_editor/toolbar_button.html` | `#toggle-pe-edit` (Edit PDF text: a core tool, `pdf-edit`; the PDF's own lines are clickable while it is in hand whatever the layer's switch says, the OCR layer steps aside, and a line opened but left as it was is no change) and `#pe-save-btn` (Save PDF + `#pe-dirty-badge`) |
| `web/plugins/pdf_editor/options_bar.html` | Contextual `#pe-options-bar` (`Rotate`, `Page`, `Apply`, `Save`) |

- **Requires core (`Doc`, `PDFHooks`, `assetURL`)** and attaches to `text_tool` (`utbState`, `enterInlineEdit`, `utbDeleteBox`) via guarded globals. Other plugins register PDF operations through `window.PDFEditor.registerSource(fn)`.
