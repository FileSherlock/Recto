# Word source

`web/plugins/word_source/` · optional · order 62

Open **Word source** in the tool column. Look under **More tools** until the plugin
identifies the program that positioned the letters.

The plugin tests whether Word's layout rules reproduce the measured letter positions.
It uses those positions to infer margins, paragraphs, alignment, indents, tabs and
styling. Treat the result as a reconstruction. Different source documents can produce
the same visible layout.

## What it does

When a document's text has been read (`text:read` on the bus), the plugin looks
at up to 12 of its pages in a worker and says what it found in its bar
(**Word source** in the tool column, `history_edu`):

| Control | id | |
|---|---|---|
| Edit this page as Word text / Back to the lines as read | `ws-edit` | Puts the page's paragraphs over it as Frame text laid by the same writer, and hides the read lines below. Typing goes on as it would have in Word. Pressed again (or undone), the read lines are back |
| Save the document as a Word file (.docx) | `ws-save` | All pages, a page being edited as it is edited |
| Finding | `ws-status` | Which Word, whether the text is kerned, the margins (in inches, or in centimetres where they were set so), how many lines came back letter for letter; or why the document was left alone |

Without a click it does one thing: the letters of every line that came back are
drawn where Word put them (`box.laidCharX`, see
[UnifiedTextBox](../../architecture/unified-text-box.md)) instead of at the
quarter pixel the page shows. The measured positions stay on the box for
everything that compares with the page's pixels.

## Which pages

- US Letter at 96 dpi: 816 × 1056 pixels, read at that size. Other sizes were
  usually exported again, and nothing of the first layout is left to measure.
- Not an e-mail: a document whose first lines are `From:`, `To:`, `Sent:` … or
  raw mail headers. A memo with its `To:` and `From:` under a letterhead is not one.
- A page is Word's because its lines come back under one of the layouts, not
  because it looks like it. A wrong printer grid explains one or two lines in
  two hundred, the right one nearly all.
- Word need not have saved the PDF itself. It may have printed to one: through a
  driver that puts every letter on the printer's grid (300, 600 or 1200 dpi), or
  through Adobe's Distiller, which spaces 63 letters at a time. The finding names
  which. Such a page is also found when it was moved or scaled a little since; its
  letters are then given where the page shows them.
- Letters that stand by the font's own widths, without a printer's grid, are laid so by
  many programs. If the lines also start on Word's rulers the finding says Word. If not, it
  says that nobody knows who wrote the page. The lines come back all the same, so
  a bar on them is measured and the page can be edited and saved.
- Where no layout brings the letters back but margins and line breaks are
  Word's, the finding says so. The letters then stay as read, and the page can
  still be edited and saved, laid as today's Word would.

On a page without a scan the PDF's own text is asked, on a scan the reader's lines.

If the leading 600 dpi Word layout falls short, the engine can check more
visible lines, including indented ones, for a shared edge. The required
share of exact lines stays at 40 percent, with a minimum of four.
In a justified paragraph, visible lines can narrow the right indent to a
few twips. Covered lines have no vote on that indent.

## Where the lines break

Text over the page wraps where Word would wrap it, also after typing. For that the plugin
finds out what Word's rule needs, and none of it is guessed from the look of the page:

- **The compatibility mode.** Since Word 2013 a justified line may shrink its blanks to take
  one word more, before that never. Both ways are tried, and the page's own line breaks
  decide. It goes along with the frame (`compat`) and into the Word file.
- **Kerning and ligatures.** Word's own new documents have had both since 2023. If the lines
  do not come back plain they are asked again with what the fonts say of letters side by side.
  That needs the app's font files, so the page hands their pairs to the worker (`pairsOf`).
  On older Word pages, a paragraph can use pair spacing even when the rest
  of the page does not. At least two open lines must improve and all
  previously explained lines must still fit.
- **Margins and indents** to a twip, Word's own unit, in inches or centimetres.
- **Lines ended by hand**, told from full ones by the room they have left.

Where the rule breaks a paragraph elsewhere all the same, the page is right: its lines go along
as known ones (`knownLines`) and hold as long as their text stands there whole. On 32 generated
documents nobody had seen before, every justified paragraph had the page's lines, and after
typing into each the saved Word file was laid by Word as the frame showed it (recto-eval,
`probes/word/BREAKS.md`).

## For whoever measures a bar

`WordSource.fitBar(bar, texts, { left, right, run, shows })` says which texts may stand
under a redaction bar on such a page: the bar's line is laid again with each,
and a text fits if every letter beside the bar stays where it is. `left` and
`right` are the read boxes beside the bar, `run` the hidden text's face; a text
comes with the blanks around it. → `{ writer, filled, far, slack, offs, strict, loose }`, page
pixels: per text by how much the letter furthest off is off (+ too wide), which
is a fit up to the slack. Or null: no writer found, a second bar or an unread
letter in the line, or a line the writer's rule does not hold for. That is asked
first: is there room for a text that leaves every letter where it is? It is calculated, with no made-up texts. The OCR tool
asks it where a page has no browser's rule (`ocrMeasureWidths`).

`shows` says how far out the hidden text itself is visible past the black: a bar
that starts one letter too late leaves the S of a name standing. The reader read
that letter, but it belongs to the text, so it is taken out of the line and
counted as covered (`rowAround`). Left in, every name was laid behind its own
first letter, and the right one was missing from the list.

In a document that was edited, Word starts a new piece of text at each edit and the letters
behind it move a little. Such a seam may lie under the bar, where nobody sees it, so each
text may have some in its line, up to four, as an open line may. Documents without a seam
elsewhere are held to the strict rule.

`WordSource.textPlaces(text, run, space)` says where a text's letters stand on the grid of
the printer the document was sent to, where its line cannot be laid: `{ ways, step }`, page
pixels, each way the places of the letters from the first one and the text's end. There are a
few ways, because a letter moves by one printer unit where the line has run too far from the
exact widths, and how far it had run at the bar is not known. null for a document nobody
printed. The OCR tool's pixel test tries them all. Asked with `places: true`, `fitBar`
says instead where each text's letters stand in this very line, by the letters before the
bar, up to six ways. A line that has no width to give, as a ragged one at its end, can still
say that. The pixel test asks for it when everything else speaks against a text.

When Word saved the file on a printer grid, `strict` means the visible letters must
be within 0.10125 pt (0.135 page pixels at 96 dpi). The grid already accounts for
rounding. The reader puts about one letter in a hundred a step aside, so a few letters on
each side of the bar may be up to 0.0375 pt further off. A wrong width moves all of them.
Where fewer than three open lines in five of the document come back, the limit is twice as
wide and the answer says `loose`. Each reading
has to account for the gaps at both edges with its own spaces.

**A hidden text has a width only between two places that are known.** Letters are one
if they stand right beside the black, with no more than the text's own blanks between,
and not behind a tab: what follows a tab stands at its stop, whatever the bar hides.
Without two places there is an answer all the same, but it is why there is no width.
When the gap is too large for the line's spaces, `{ writer, why: 'tab', side }`
identifies the affected side (`left`, `right` or `both`) even between two words.
How wide a space is here the line's visible ones say: in a narrow justified column
one can be 40 pt wide. A line that shows none and may be a filled one is not asked (null). A tab
indistinguishable from a space can still go undetected.

For a filled line saved by Word, a search over artificial widths can miss a
printer-grid break inside the gap. Then the line is not asked. The supplied texts
never prove the line themselves: one of a long list would do so by chance, and then
be the one that fits. So a text gets the same answer alone (the name field) and in
a list.

When a bar covers the first words after a list number, the number can end
less than one space before the text. The tool checks other list items on
the page for the same tab stop. Two or more matching, fully explained
lines must agree on where the body starts. If they do, the text is laid
from that position and the tab replaces the leading blank. Conflicting
stops leave the width unproven.

These seams are tried only after the independent width check, and only if
the line does not fit without one. The printer advances and the tolerance
for each visible letter stay fixed.

The independent width check can also use up to two positioning breaks
between visible anchors. This requires two fully read lines in uncovered
paragraphs that each needed at least two extra breaks after Word's
automatic cuts. The check uses the same distribution of widths and
roundings as the continuous layout. Each possibility counts once.

On 28 generated documents (seeds 612230715 and 612230714, one Georgia file
unrecognized) this search answered 516 of 549 two-anchor bars, the known word fit
all of them, and none of the 353 one-anchor bars was answered (not measured again
since 2026-12-23). On simulated lines, 462 bars over two- and three-part names, 411
are answered and the hidden name fits all 411. These counts cover the Word engine, before the panel's pixel tests.

In a file of Word 2013 or later the paragraph counts, too: Word cuts its text every 256
letters, the hidden ones included, and the letters behind a cut stand a little elsewhere.
The desk keeps where each line stands in that count.

**Letters on one side only.** With `left` or `right` null the paragraph stands in
for the missing letters, and `far` says at which end (`'start'`, `'end'`):

- A bar that **closes** its line: in a justified paragraph every line but the
  last is filled up to the paragraph's edge. The hidden text ends there, if the black
  reaches it, and how far the visible blanks are stretched says how wide it is.
- A bar that **opens** its line starts where the paragraph's lines start, if the
  black begins there too.

Two other lines of the document must have come back letter for letter at that
same start or edge. Otherwise the answer is `{ writer, why }`: `ragged` (not a
justified paragraph), `last` (its last line, which is not filled), `short` (the
black ends before the edge: this line is not filled either), `tab` (the letters on the
other side stand behind a tab, or too far from the black), `unproven` (too few other
lines at that start or edge) or `layout` (the writer's rule does not hold for the line).
The panel then says **Width unknown**, and no name is written on the bar for its width.

**What was found** goes out on the bus as `document:source`, `{ source, writer,
why }`: `source` is `'word'` or null, `writer` the layout in words, `why` the
reason a document was left alone.

## The files

| File | |
|---|---|
| `word-pages.js` | Pure functions, no DOM (`WordPages`): boxes → rows for the engine, recovered lines → letter positions, a recovered page → Frame text, stories → the Word file's paragraphs |
| `word-source.js` | The adapter: listens, asks, draws, the bar, undo, the download (`WordSource`) |
| `desk.mjs`, `worker.mjs` | The engine behind one function that answers messages; the worker around it. Without Workers the page asks the same function directly |
| `engine/` | `word-source.mjs`, `word-rows.mjs`, `word-gap.mjs`, `word-line.mjs`, `distiller-line.mjs`, `word-layout.mjs`, `word-tables.mjs`, `word-docx.mjs`, verbatim from tol0 |

How Word lays a line, how a page is asked for it, and what was measured:
recto-eval, `probes/word/SOURCE.md`; where it breaks a justified one: `BREAKS.md` there.

## Limits

- A paragraph with a letter nobody read, and one of which no line came back
  (a letterhead, a stamp), stays as read. In the Word file it is there as text.
- What a bar hides is not known, only how much room it takes. In the Word file
  a bar is a black picture of that width, so the text after it stands right.
- Where a line was edited in Word, its letters start again at some letter the
  page does not name. The plugin puts that place at the start of a word: letters
  around it can be off by up to a printer step, 0.12 pt.
- Across the page only. Lines are put on the page's baselines, but a Word file's
  heights are not worked out.
- Pages are taken one by one: a paragraph that runs over a page's end is two. (The last line of
  the first one is filled like the others, here and in the Word file.)
- A face the app does not have is laid by Times New Roman's widths, and the text tool's note
  says so. Segoe UI's regular face is an older file here than in Windows 11, with other kerning.
- Kerned text from before Word 2010 is not laid as Word laid it.

## Tests

```bash
node --test tests/plugins/word_source/pages.test.mjs   # the whole way without a browser
node tests/smoke/smoke.mjs --only vector               # and in one: found, edited, typed into, saved, undone
```

The fixture holds two generated documents (made-up words) and where the PDFs
Word 365 saved of them have every letter.
