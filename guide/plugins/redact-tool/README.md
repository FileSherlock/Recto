# Redaction tool (`redact_tool`)

Click a word or drag over a region to mark content for removal. Choose
how to obscure the original length, then apply and save the redactions.

| Mode | Effect |
|---|---|
| **Line end** (`line_end`) | Extends the bar to the right margin so the next word cannot serve as a width reference. |
| **"REDACTED"** (`replace`) | Inserts `"REDACTED"` and reflows the rest of the line in reading order. |
| **Random** (`random`) | Uses a cryptographically random width bucket and moves the remaining text to match. |

If the mark covers an existing bar, only **Line end** is available.
The original bar remains in the page image or graphics. A shorter
replacement could leave its original length visible.

| File | Role |
|---|---|
| `web/plugins/redact_tool/redact-tool.js` | Word/line snapping, live SVG previews (`svg.rt-overlay-layer`), mode switching and `PDFEditor.registerSource` integration |
| `web/plugins/redact_tool/toolbar_button.html` | `#toggle-redact-tool` and pending count badge `#rt-badge` |
| `web/plugins/redact_tool/options_bar.html` | Contextual `#redact-options-bar` (`Line end`, `"REDACTED"`, `Random`, `Apply`, `Clear`) |

## Change or remove a mark

Selecting another tool leaves your marks in place. Press **Escape**
to stop a drag, again to clear the selection and again to leave the
tool. Press **Delete** to remove the selected mark.

The tool registers as `redact` and uses `PDFHooks` and `state`. It uses
`utbState` from `text_tool` when available to snap to individual
characters. Applying and saving redactions requires `window.PDFEditor`
from the [PDF editor](../pdf-editor/README.md).
