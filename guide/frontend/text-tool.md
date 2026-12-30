# The Text panel

Select **¶** (`#tt-studio-btn`) to open the **Text panel**. On a
desktop it sits beside the page. On a phone it opens at the bottom.
Drag its edge to resize it. Double-click the edge to reset its size.
The [UI map](../ui-map.md#text-panel--tt-studio-text_tool) lists
control IDs by tab.

The browser saves the open tab and visibility in `recto.textStudio.*`
in local storage. On first use, screens wider than 900 px show the
panel unless another panel is open.

`studio.html` defines `#tt-studio` and the `.tt-resize` handle. Opening
the panel emits `sidepanel:shown` with `{ id }`. Other `data-side-panel`
panels then hide. The ribbon (`#unified-options-bar-container`) remains
available for other tools.

Use [Artistic and Frame text](artistic-and-frame-text.md) for editing
instructions. This guide covers how `web/plugins/text_tool/` chooses
settings, lays out text and records changes.

## What the panel acts on

Read `#tt-studio-scope` before applying a change. `text-studio.js`
handles `input` and `change` on `data-k` controls and clicks on
`data-toggle` buttons according to the target. `lockOf` explains unsupported choices.

| Target | Changes |
|---|---|
| Story | `storyApplyChar`, `storyApplyPara` and `storyApplyFrame` apply to the selected range, current paragraphs or whole frame. A plain typed `harfbuzz` box becomes Artistic text on first change via `ensureStory`. |
| Single-face line or label | `toolbar.js` uses `utbPlainChar.apply(box,patch,key)` for family, point size, style, single underline or strike, colour, opacity, kerning and tracking. Use `utbPlainChar.setSpaceWidth` for spaces and `enterMicroTypo` for nudges. Paragraph, frame, case, decoration colours and OpenType require a story. |
| Redaction or no selection | `#tolerance` in pixels and `#tt-name-case` set `tolerance` and `uppercase` on that box or the defaults. `#tt-match-scope` identifies the target. |
| No selection | `TextPanel.newText()` supplies new text layout, family and size. Changing them sets a user default. |

Use `TextPanel.open/close/sync/newText/setNewText` and
`openTextStudio(tab)`. After changing the selection, call
`syncToolbarToBox(box)` or `syncToolbarToSelection()` to refresh
the panel. `story-edit.js` maps each `span[data-o]` to its
paragraph offset and converts `beforeinput` to [StoryCore edits](../api-reference/api-reference.md#storycore--artistic-and-frame-text-text_tool).
Keep keyboard focus with the editor after panel actions.

### Lay text as

`#tt-layout` sets `box.frame.layout` across the whole story, including
Artistic text. HarfBuzz is the default. Word models predict horizontal
positions and line breaks. Recto sets baselines, paragraph spacing
and overflow. The editable preview keeps text nodes. Where PDF
export uses the same positions, text stays selectable and hidden
overflow is omitted. Vertical placement and PDF instructions can
differ from Word.

| Mode | When to use it |
|---|---|
| Word (modern) | Direct PDF saves with mixed styles, alignment, indents, tabs, leaders and manual breaks. Widths were measured for Times New Roman, Arial, Calibri, Cambria and Courier New at 8–14 pt. Other letters and sizes can use estimates. |
| Older Word | Uses classic Windows widths. Both generations support 600 and 1200 dpi. |
| Word, no printer grid | Word wrapping with the font's own advances. |
| Printed to a PDF | Align letters to the printer grid at 300, 600 or 1200 dpi, or classic 600 dpi. |
| Word + Distiller, newer fonts | Classic 1200 dpi widths, groups of 63 two-byte glyphs including spaces. |
| Old Word + Distiller | One plain, unkerned style per paragraph, no ligatures or tabs. Use Times New Roman, Arial or Courier New in four styles at 8, 9, 10, 10.5, 11, 12, 13 or 14 pt. Best evidence is regular 12 pt Times New Roman starting within 122 pt of the left. Other settings are approximate. Line ends can differ by a printer unit. |

In the last mode **Justify with** defaults to Design widths. It
corrects printer positions from fractional advances. Printer widths
starts with whole units, assigns the remainder to early spaces and
spreads any deficit across the line. Wrapping is estimated and tested
only with 12 pt Times New Roman.

Use a top-aligned single column, plain text, default spacing and
matching TrueType files. Modern layouts support pair kerning and
standard ligatures when enabled. A missing face may substitute Times
New Roman and change wraps. Unsupported formatting, lists, drop caps,
hyphenation, complex scripts or a load failure can return the entire
box to HarfBuzz. Read the note under the menu. The selected model
resumes when applicable.

`word-story.js` loads the portable tables and engine on demand.
`word-plan.js` converts runs and returned positions. Four attributes
have no controls. `seam` separates editing sessions, `gap` gives a
nonbreaking space a width in points, `knownLines` preserves complete
known lines at line starts and `compat` selects Word's break rule.
From mode 15 a justified line can take another word when shrinking
spaces by at most a quarter suffices and the relative cost of
shrinking is no greater than stretching. Compare the share of the
quarter-space allowance used with the share of a half-space stretch,
in whole thousandths. Earlier modes never overfill the column.

### Pair kerning

In a story, `autoKern: true` enables pair kerning and `false` disables
it. Only `null` leaves the choice automatic. For plain boxes,
`kerningAuto: true` follows the page. Otherwise `kerning` sets the
choice. Active Word layouts leave automatic kerning off because
they use unkerned widths. Reset with ↺. The renderer asks
`window.utbAutoKerning?.(box)` for the effective value before drawing
so SVG, HarfBuzz and pixels agree. Unknown defaults to off.
Redraw automatic boxes when detection finishes. A fixed default
misplaces kerned email pairs or unkerned Word text.

### Space width, Nudge

`#fabric-space-width` takes pixels. For stories convert to desired
Word Spacing relative to the first selected character's face.
For plain boxes move measured positions by the difference.
**Font's** restores 100% or `box.spaceWidth = null`.
Unticking starts from `getNaturalSpaceWidth(box)`. Shape one space
with the face, style, size, kerning and `GEO.docScale()`. Cache by
those inputs. Refresh `nativeSpaceWidth` and `nativeSpaceKey` and
redraw when the measurement becomes stale.

**Space as this line** sets each target paragraph separately in one
undo step (`storyApplyParaEach`).

1. `utbLineAt` requires overlap of at least half the smaller band
   with the first character or empty caret line. Prefer certified
   OCR, then embedded text, then tolerant OCR even with overlays
   hidden. Use the starting piece on a split row. If it has no
   space, measure pieces separately across that row.
2. `StoryCore.lineTabGaps` excludes runs of spaces and single gaps
   more than 1 px wider than the lower median single space. Treating
   a list tab as a space would distort every gap. `utbLineTabStops`
   places left stops at following word starts, in points from the
   paragraph left edge, ignoring positions at or before it. For
   new Artistic text use the first pen. Otherwise subtract the
   first-line indent. Keep existing stops if none are found.
3. Shape with the paragraph's kerning, tracking and ligatures.
   For each single space, add measured minus shaped word-start
   distance to the natural space and average. This avoids applying
   kerning twice. If the preceding word differs by over 0.5 px,
   use the actual gap because the face may be stretched. Keep 100%
   when either width is unknown or the total difference over all
   spaces is at most 0.25 px.

Check in headless Chrome by clicking at each first-page line start,
typing the text with tabs after labels and comparing every glyph x.
On 877 lines in 22 documents, 664 stayed within 0.5 px and 653
matched pixels. Typing spaces instead displaced three single-gap
labels by an extra 0.25–0.42 px. Double spaces after punctuation
also create stops but leave typed spaces intact.

`enterMicroTypo` adjusts manual kerning for stories and
`charAdvances` for valid plain boxes. Escape or another press exits.
Double-click edits text. Plain tracking is `letterSpacing` in em,
so divide the panel's thousandths by 1000.

### Display

`setShowSpaceWidthLabels` shows space runs and `utbBarGaps` beside
redactions. Settings marked `data-text-panel` move here when installed.

`utbPixelRenderOn()` and `pixels:changed` identify the renderer.
`story-render.js` splits each line by run and justified space.
Take relative offsets from browser layout and absolute origin from
the box because rounding the SVG object to 1/64 px can shift a
quarter-pixel pen. Editing or an unsupported piece uses HTML.

While pixels are active, lock `StoryCore.PIXEL_LIMITS` (opacity,
highlight, stroke, scales, shear, synthetic super/subscripts,
figure positions, small caps and double lines) and `PIXEL_IGNORES`
(OpenType features). All Caps and single lines work. HTML list
markers, paragraph fill and rules and frame rules also lock.
Turn the renderer off in Display to edit those settings.

## Settings and measured positions

Store `sizePt` in points. Convert once with `GEO.docPtToPx` at SVG
render. `utbCharsValid(box)` compares the current family, style, size
and spacing with `baseFace` and checks kerning. Reusing measured
regular positions for bold letters can cause overlaps. If invalid,
`computeXPositions` returns `[box.x]` for fresh layout and disables
nudges. Restoring measured settings restores `baseCharPositions`.
After a redaction typography change call
`calculateWidthsForRedaction(box.id)` if available.

## Fonts and default face

Build [the catalogue](../api-reference/api-reference.md#webgeneratedfontsjson)
from `web/assets/fonts/fonts.json` and adjacent files. `fonts.js`
uses the hashed files for both CSS and shaping. `FontCatalog.fileUrl`
requires the exact style. Shaping can fall back from bold italic to
bold, italic, regular and Times New Roman. Show an absent family as
uninstalled to avoid changing the box accidentally.

Reset defaults on `document:loaded`. Start with the first mapped
`BaseFont` or catalogue default. Pixel detection outranks both declared
and embedded claims, regardless of arrival order. The user's choice
wins. For embedded boxes `normUtbFont` maps `Times-Roman`, `Helvetica`
and `Courier` to Times New Roman, Arial and Courier New because the
layer may name substitutes. URW faces remain selectable.

## Creation, deletion and undo

`handleManualAddBox(pageNum,x,y)` calls `createNewRedaction` if
available or creates the redaction locally. Both use the nearest
line's face and size or panel defaults. The ninth argument carries
`{bold,italic}`. Story tools handle their own presses. Embedded
spans belong to `embedded_text_viewer/etv-fetch.js`.

The plugin that evaluates a label sets `labelColor` and `labelAlign`.
The text tool only reads these choices. `labelColor` falls back to
the type colour and yields to user colour.
`labelAlign:'right'` ends a freshly laid label at `x+w`. Both are
transient. Keep regenerated labels, widths, verdicts and rasters
out of undo. Recalculate them on restore.

- Use `utbUndo.capture(boxes,only)` then `commit(token,label,key)`.
  Limit fields to avoid reverting unrelated edits. Consecutive equal
  keys combine all affected boxes. Drop unchanged results.
- `recordAdd(boxes,label)` and `recordDelete(box,index,label)` preserve
  order. Delete and Backspace outside fields use `utbDeleteBox`.
  End nudges, cancel inline editing and commit story editing before
  deletion. During replay use `{silent:true}` to avoid another entry.
- Commit open edits before undo or redo, never inside replay.
  Ctrl/⌘+Z undoes, Shift+Z with the modifier or Ctrl/⌘+Y redoes.
  Text fields and inline edits own their keys. Clear the stack on
  `document:opening`.

Check `tests/story.test.mjs` and `tests/page-controls.test.mjs`.
