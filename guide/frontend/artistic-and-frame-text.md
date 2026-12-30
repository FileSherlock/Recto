# Artistic and Frame text

Choose **Artistic Text** to size text directly. Choose **Frame Text**
to wrap it inside a fixed area. Both create black text over the
page. Hiding an extracted layer leaves your text visible. Editing
a box leaves the original PDF unchanged.

Setting names, order, defaults and formulas follow Affinity 3.
To match the documents Recto opens, pair kerning follows the page,
ligatures and contextual alternates start off, and Artistic text
placed on a line copies its word spacing and tab stops.

## Place and resize text

| Task | Artistic Text | Frame Text |
|---|---|---|
| Start | Click to set the baseline. Drag to set the height of the font's ascent, with the baseline at the lower edge. | Drag to draw a frame. A click alone selects a redaction box or clears the selection. |
| Use the page's font | Click on or beside a line to copy its face, style, size, baseline, spacing and tabs. Within half an em of the start, text aligns with the first glyph. | Start dragging on a line to copy its face, style and size. The original stays in place. |
| Resize | Drag a corner to scale every size by the same factor. The opposite corner stays fixed. Text breaks only at manual breaks. | Drag any of eight handles to reflow the text. A red marker at bottom right warns of overflow. |

Without a nearby line the Text panel supplies the defaults. An empty
Artistic box uses half an em or the width you dragged so you can
select it. On a line interrupted by bars, click the piece to follow.

While drawing a frame, **Shift** keeps it square and **Ctrl** draws
from the centre. Right adds a column of frames and Left removes one.
Down adds a row and Up removes one. Hold Ctrl and press Right or Up
to increase gaps by 1 px, Left or Down to decrease them. Add Shift
for 10 px steps. Escape cancels the drag. Use ⌘ in place of Ctrl on
a Mac.

The tool stays active after you draw. Select it again, switch tools
or press Escape after deselecting to release it.
Page controls such as ruler markers still work. To switch box types
use **Convert to Text Frame** or **Convert to Artistic Text** at the
bottom of **Text Frame**. Recto keeps the first line's position and
the formatting. A new frame fits the existing Artistic text.

## Editing

Double-click a box or click it with either text tool. Use arrows to
move, Shift to extend a selection and double-click to select a word.
Open **¶** for the Text panel. A selected box takes changes throughout.
While editing, select text to limit changes or place the caret to
format what you type next. Blank controls indicate mixed values.
Hover over a lock for the reason.

| Keys | Action |
|---|---|
| Enter or Shift+Enter | Start a paragraph with the same settings or break the current line. |
| Tab | Advance to the next tab stop. |
| Ctrl+B, Ctrl+I, Ctrl+U | Toggle bold, italic or underline. Mixed selections turn the style on. |
| Ctrl+Shift+> or Ctrl+Shift+< | Change each run by one point, minimum 1 pt. |
| Ctrl+Shift+- | Insert a discretionary hyphen. |
| Ctrl+C, Ctrl+X, Ctrl+V | Copy, cut or paste plain text. A pasted line feed starts a paragraph. |
| Ctrl+Z, Ctrl+Y | Undo or redo within the current edit. |
| Escape | End editing, then deselect, then release the tool on successive presses. |

Buttons keep focus in the text. Menus and switches return it after a
change. Press Enter after typing in a panel field. Leaving commits any
input method composition. Toolbar Undo reverses the whole session.
Panel Delete commits the session and records removal separately.

## Match the page

- **Pair kerning** follows the page when known and defaults to off
  otherwise. Word layouts start with kerning off. Set it explicitly to change pairs such as AV. Use ↺
  to follow the page again.
- **Space width** sets paragraph Word Spacing from the selected
  text's first character, in pixels. **Font's** restores 100%.
  **Space widths** in Display shows the width of each run of spaces.
- **Space as this line** copies spacing from the page line under
  each selected paragraph's first line. It replaces tab stops only
  when the line has tabs. Type a Tab after a list label because
  spaces may miss the measured stop. The button lights when all
  target paragraphs agree and locks without a usable line or gap.
- **Nudge characters** adjusts manual kerning on the preceding
  character. It moves the chosen character and the rest of its line.
  Accents and emoji stay together. The first character moves the
  whole story. Later line starts have no previous pair.
- See [Lay text as](text-tool.md#lay-text-as) for experimental Word
  and printer layouts.

## Character

Choose Regular, Bold, Italic or Bold Italic in the installed family.
Fill opacity also affects decorations that use the text colour.
Background colour is independent. Outlines sit behind the fill.

Tracking adds thousandths of an em after each glyph. Manual kerning
adds to tracking. Baseline shift raises or lowers text without
changing line height. Leading Override changes the run's height.
Shear allows ±85°. Horizontal and vertical scale act on each word
about its baseline. Super/subscript uses 58.3% size and shifts by
33.3% of the original size. **No break** keeps the run together
including spaces.

Single and double underlines use the font's `post` values or fall
back to 0.1 em below the baseline and 0.05 em thick. Strikethrough
uses `OS/2` or falls back to 0.2 em above the baseline and 0.05 em
thick. Choose a separate colour or inherit the text colour.
Language controls local glyph forms and hyphenation.

## Paragraph

- **Alignment** includes left, centre, right and justification.
  Justified Left, Centre or Right applies that choice to the last
  line. Justified All stretches it too. Towards Spine means left
  because Recto treats the page as right-hand.
- **Leading** uses the largest value among runs. Default is
  `(hhea ascender − descender + line gap) × size / em`, or 1.1
  times size without `hhea`. Multiple scales that default, % Height
  scales size, Exactly fixes the value and At Least keeps the larger.
- Set left, right and first-line indents. Paragraph gaps use the
  larger of Space After and Space Before unless **Sum** adds them.
  Apply Space Before between paragraphs, at column tops or always.
- Tab stops default to 36 pt intervals. Choose left, centre, right
  or decimal alignment and leaders. Use Flow for column starts,
  keeping paragraphs together and preventing widows and orphans.
- Choose bullets, numbers, Roman numerals, letters or padded digits.
  Set the marker, suffix, first number and indent. A different kind
  of paragraph ends numbering. Drop caps span the first capital
  height to the last target baseline, initially three lines. Set
  the character count and distance. Decorations support fill and
  top and bottom rules.

## Text Frame

Fill and stroke sit behind the text. Link insets to change them
together. They cannot invert the inner area. Columns have equal
width. Gutters shrink only if they would exceed the frame. Use
balance to distribute text and put rules at gutter centres.

Top, Centre and Bottom use none, half or all of the spare height.
Justify fills paragraph gaps up to Max Paragraph Space first, then
shares the rest across baseline gaps. The first baseline is at
least **Minimum** below the inner top. Initial advance uses the
larger of the top of `l` and cap height by default. Choose leading,
point size, ascent, cap height (H), x height (x) or Fixed for the
minimum alone.

Use automatic height to follow the text or **Hide Overflow** to
suppress excess text. Lines that cannot fit in a column move on
whole. Frames cannot link, autoflow, scale text by resizing or
wrap around objects.

## Typography (OpenType)

The tab shows features available in the font. Clear **Hide irrelevant
features** to see unavailable choices. Choose ligatures, alternates,
figure widths and positions, fractions, capitals or stylistic sets
`ss01`–`ss20`. Character repeats eight common toggles.

All Caps converts case. Recto scales capitals by x-height divided
by cap height (default 0.714) for Small Caps if `smcp` is missing
and for Caps to Small Caps if `c2sc` is missing. For All Small Caps
it scales only if both are missing. Petite caps, titling and unicase
need font support.

## How it is drawn

The browser lays out editable HTML in SVG. Recto adjusts baselines,
tabs, columns and transformations afterwards. An active pixel
renderer can draw supported text outside editing. See [display
limits](text-tool.md#display) if a control locks.

Browser justification widens spaces. Word spacing defaults to
80/100/133% and letter spacing to 0/0/0% of the space advance.
Only the desired spacing applies. The minimum and maximum are
stored but do not constrain the browser. Automatic hyphenation is off
by default. When enabled it starts with a five-letter minimum and
two letters on either side. Recto stores zones and scores but does
not apply them. Without a browser dictionary use discretionary hyphens.

Recto has no baseline grid, optical alignment, initial words,
saved character or paragraph styles, font collections or variable
axes. For implementation and tests see the [Text panel](text-tool.md)
and [story model](../architecture/unified-text-box.md#artistic-and-frame-text-story-boxes).
