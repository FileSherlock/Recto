# Embedded PDF text editor & clean PDF saver (`pdf_editor`)

Select **Edit PDF text** and click an embedded line to edit it.
In this mode you can click PDF text even when its layer is hidden.
The OCR layer steps aside. Opening a line and leaving it unchanged
does not count as an edit.

- Press **Delete** to erase selected embedded text. You can undo this
  with the text box undo stack.
- Use **Rotate** for 90° steps. The page controls also let you delete
  pages.
- Choose **Apply** to update the open document. Use **Save** or
  **Ctrl+S** (**Command+S** on Mac) to download a single-revision PDF.

### How Recto saves edits

The writer removes old glyphs and writes vector text. On a page with
both edits and redactions, it applies the edits and adds new boxes
first. It then reads the updated page and applies the
[redaction mode](../redact-tool/README.md) before saving.
Standalone images keep their aspect ratio on a page 612 points wide.
Marks scale with the original image dimensions.

### Integration

The plugin uses `Doc`, `PDFHooks` and `assetURL` from the core. It checks
for `utbState`, `enterInlineEdit` and `utbDeleteBox` before using the text
tool. Other plugins register operations with
`window.PDFEditor.registerSource(fn)`.

| File in `web/plugins/pdf_editor/` | Responsibility |
|---|---|
| `engine/pdf-writer.mjs` | `editPdf` applies changes, cleans up links and thumbnails, and calls `subsetFonts()`. |
| `pdf-write-worker.js` | The module worker owns MuPDF WebAssembly and caches font bytes on demand. |
| `pdf-editor.js` | Handles inline editing, paper and ink sampling, undo, Apply and Save. |
| `toolbar_button.html` | Defines Edit PDF text (`#toggle-pe-edit`), Save (`#pe-save-btn`) and the change indicator (`#pe-dirty-badge`). |
| `options_bar.html` | Defines the contextual controls in `#pe-options-bar`. |
