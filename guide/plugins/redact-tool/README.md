# Leak-free redaction tool (`redact_tool`)

Marks words (single click) or regions (drag) for true PDF content-stream redaction in three length-hiding modes:

1. **`Line end` (`line_end`)** — extends the black bar to the right text margin, removing the right anchor so hidden length cannot be measured.
2. **`"REDACTED"` (`replace`)** — replaces the removed text with `"REDACTED"` and reflows the remainder of the line in reading order.
3. **`Random` (`random`)** — draws a bar of cryptographically randomized bucket width and shifts the remainder of the line to match.

| File | Role |
|---|---|
| `web/plugins/redact_tool/redact-tool.js` | Word/line snapping, live SVG previews (`svg.rt-overlay-layer`), mode switching and `PDFEditor.registerSource` integration |
| `web/plugins/redact_tool/toolbar_button.html` | `#toggle-redact-tool` and pending count badge `#rt-badge` |
| `web/plugins/redact_tool/options_bar.html` | Contextual `#redact-options-bar` (`Line end`, `"REDACTED"`, `Random`, `Apply`, `Clear`) |

- A core tool (`redact`): another tool taken up puts it down, marks stay. Escape ends a drag, then lets the selected mark go, then puts the tool down; Delete removes the selected mark.
- **Requires core (`PDFHooks`, `state`)**; uses `text_tool`'s `utbState` when present for character-exact word snapping, and `pdf_editor`'s `window.PDFEditor` (guarded) to apply and save redactions into the PDF.
