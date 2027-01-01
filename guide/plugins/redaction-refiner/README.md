# Redaction Refiner — `redaction_refiner`

Use `box.refineInfo` to check what fixes each edge before using a
bar's width. The plugin estimates text extent from nearby words.
It can widen or narrow the detected rectangle. It runs automatically
and has no controls.

## Read the result

| Field | Interpretation |
|---|---|
| `x, w` | Estimated position and width in page pixels. `box.ink` retains detected bounds. Manual boxes lack them. |
| `source`, `readTol` | `ocr`, `embedded` or `ocr-tolerant`. For trusted OCR, `readTol` gives the higher neighbour tolerance when nonzero. |
| `left, right` | Word, punctuation, fragment, ink or column evidence. A missing neighbour gives `null` unless a column supplies the edge. |
| `exact` | Both edges have trusted OCR support on the quarter-pixel grid. Neither is partial, uncertain, ink-only or guessed from a fragment. The face must be unambiguous. |
| `slack` | Combined uncertainty when both anchors are solved. A raw pen can round by ⅛ px and a width by ¼ px. |
| `blocked, margin` | Another bar stopped the search or the text could end anywhere before the column margin. |
| `lone` | Only the column start is known. The right ink edge gives an upper bound. No exact width or combined uncertainty. |
| `twoFaces` | Family, weight, slant or size (over 0.1 pt difference) varies across the bar. Try both faces and use the nearer width. Skip pixel verdicts. A bold field label such as `From:` leaves the value's face in force. |

## Choose the neighbours

1. `lineSpansFor` prefers [trusted OCR](../ocr-tool/README.md#from-fonts-to-text-boxes)
   because embedded text may keep hidden characters or drop visible
   ones. Check `ocr.trusted`, falling back to `ocr.clean` only if the
   flag is absent. An untrusted stretch next to the bar can disqualify
   that row (`doubtBeside`), also one that lies mostly under the bar.
   Passed over, it was no neighbour either, so a `>` right behind the bar
   was nobody's ink and spoke against the text (at 1,135 bars no right
   text won, 4 lost). Ignore unread bands and unidentified bullets.
   Fall back to embedded spans on the linked line, then on the row,
   then to `ocr-tolerant`. These fallbacks use HarfBuzz widths and
   cannot supply exact edges or pixel verdicts.
2. Split spans at character positions. Ignore words more than half
   covered. A single capital outside the dictionary touching a bar
   can be a remnant. Extend over it and find the next visible word.
   Keep partially visible punctuation as a neighbour because a bar
   can overlap a following comma. Treat a proven mark covered to
   within 0.5 px as hidden. Overlap beyond 2 px makes a pen `partial`.
3. Stop at the next bar to prevent double counting. In `for ███ ███
   traveling` each bar uses only its outside word. Both may use
   `and` or a comma centred between them. Repeat in reading order
   until stable or after three passes because a move can expose
   punctuation. Record `blocked` even when neither side has a word.

## Set the gap

### Punctuation

Bind a mark flush only toward the word it belongs to. Thus
`word, ███` needs a space and `███, word` does not.

- Closing marks `. , ; : ! ? ) ] } » › ” … % >` bind left.
  Opening marks `( [ { « ‹ „ ‚ ¿ ¡ <` bind right. Include angle
  brackets because they delimit addresses.
- `- – — / \ @ & _ ~` bind both ways when joined to a word,
  neither way alone. A quote attached to a visible word leaves a
  space. A free quote binds to the hidden word. Look through
  stacked punctuation to find the word. Immediately after a bar,
  `’s`, `’d`, `’m`, `’t`, `’ll`, `’re` and `’ve` belong to the hidden
  word. Leave no space, even with a straight apostrophe.
- Use one or two spaces after a sentence. Measure gaps to following
  capitals in units of each span's space and round the page median.
  Default to one with fewer than two boundaries. Exclude initials
  and abbreviations. A number can end a sentence.

### Whole words and fragments

Leave one space beside a dictionary word, possessive, hyphen
compound, candidate name, lowercase name particle, mixed-case word
or title-case word. Completing `Dr` as `drive` would shorten a valid
bar. Treat up to four capitals as an acronym unless the row is
all capitals. On such rows a short token can be a fragment.

Try up to 12 completions in frequency order. Measure the missing
letters in the neighbour's font with kerning and ligatures off.
Allow the larger of 2.5 px and 0.6 space. Accept a near-zero gap if
the bar can contain the letters, a space and 4 px of remaining
width, or a gap matching the missing letters. Move the edge inward
by those letters plus one space. Fall back to a whole word without
a shaper, a fit or sufficient remaining width. A completion is a
guess because `nd` can end both `and` and `second`.

### Measure a space

Use `getNaturalSpaceWidth` or estimate 0.25 em. Measure from word
start plus advances to the next start so rounding cancels across
the line. Count a gap once to avoid overweighting tabs. Ignore gaps
beside unproven letters and gaps below natural by more than the
larger of 12% and 0.5 px. Ignore a gap with a bar over its middle:
hidden letters stood there. Read as nine spaces, one such hole made
4.00 px spaces 4.11 px. Average values within 0.5 px of the
remaining median. Use that mean for justified text only when it
exceeds natural by more than `max(0.1, 0.25 × max(1, chains) / count)`
pixels. A fixed 12% stretch threshold missed small real increases
and the median alone retained rounding error. One gap alone after a
mark that is twice or three times the natural space is that many
spaces, as after a label. After a word it is a stretched space: a line
of a narrow column can be stretched that far. A gap of more than four
spaces is a tab or the next column and says nothing, unless the row has
no other kind and two of them are as wide. A gap before a letter in
doubt counts if its place is known (`stands`). `rowSpace` also says how
far off the space can be (`err`), and each side of a bar carries that
and what the neighbour's letters leave open (`spaceErr`, `penSlack`):
the pixel test lays a text within these bounds first.

## Check against the ink

- `spacesByInk` skips visible remnants. For words or punctuation
  add a space if the estimate falls over 1.51 px outside and one
  space brings it inside. Mark an added second space `unsure`
  because a comma can have the same width. Reduce two spaces by
  one if the bar covers a whole spare space.
- More than 2 px outside detected ink can indicate a tab. Use the
  ink edge (`reason: 'gap'`) unless a visible remnant extends it.
  Estimate column margins from text starts and ends or use page
  width divided by 8.5 on each side without spans.
- Between two bars, `[A], [B]`, a mark that A's bar runs into is still
  B's neighbour as long as any of it shows.
- Keep a facing `unproven` letter as a neighbour but use only the
  ink edge. One or two pixels cannot anchor a width, column or
  match filter. Skip an isolated mostly covered letter as hidden.
- `box.ocr.tips` records where hidden text shows past a bar without
  being in the text. It belongs to the bar whose black is nearest: in
  `[A], [B]` the start of B is not the end of A. Consider ink within
  8 px of the bar. If the projected edge meets it, keep the pen.
  Beyond 0.6 space use ink (`reason: 'tip'`) because the end is unknown.
- `ocrWordPens` refines positions from other letters. At an unblocked
  line start `ocrStartColumn` can replace a missing or distant left
  anchor and clear the margin flag. Start 4 px inside the bar.
  After six suitable sides use largest padding plus 1.5 px, limited
  to 3–8 px. Sample unchanged exact bars with known ink beside spaces
  or a left column. A wider search confused indents only 5 px apart.

## Run and inspect

`embedded_text_viewer` connects bars and emits `redactions:connected`
on page hydration and after OCR. Without that connection the plugin
does nothing automatically. `producer:learned {page}` groups updates
within 150 ms. Skip unchanged signatures. Preserve a manual move or
resize while the source stays the same. A changed source or an explicit
`force:true` can trigger a new estimate.

Leave matching `source:'pdf'` bounds alone even when forced because
the PDF supplies the edges directly. Wait for the user to release a
selected or edited bar, checking every 400 ms. Cancel pending work on
document change. After each wait, check that the bar still belongs to
the open document so an old bar cannot appear on a new page.

Inspect `window.RedactionRefiner`, run `refineAllRedactions()` or
`refineRedaction(box,{force:true})`. Guard rendering, OCR, shaping,
name and measurement calls because providers may be absent.
`redaction:refined` reports `{boxId,source,changed,remnants:[{text,side}]}`.
A matcher may use proven remnants unless the user supplied a filter.
Reload names on `state.namesVersion` changes.

### The word list

`python3 tools/dev/words_build.py` downloads the
[frequency list](https://github.com/first20hours/google-10000-english)
and [SCOWL](https://wordlist.aspell.net) size 60. Keep their lowercase
intersection in frequency order, one entry per line, with
`words.LICENSE.txt`. Load `words.txt` once through `assetURL`, then
append installed `plugins/*/words*.txt` files. Language packs can
call `addWords` and `addAbbreviations`. If loading fails, punctuation
and space rules still work.

## Candidate verdicts from the page pixels

A matching width cannot identify text. The [OCR test](../ocr-tool/README.md#candidate-tests)
requires at least two matching evidence pixels and no conflict or
unexplained ink for `consistent`. Report ties because several names
can match the same pixels. See the [evidence plan](pixel-evidence-plan.md)
for limits. A single uncontradicted entry with no supporting pixels
is only a survivor in tol0's `tools/verify-redactions.mjs`.

## Tests

Run `node --test "tests/**/*.test.mjs"` or
`node tests/plugins/redaction_refiner/refiner.test.mjs`. Check
`fixtures/efta_rows.json` with the stubbed viewer and Times metrics.
Both bars should reach the same expected width from embedded text
and again after OCR reads the complete word. Use recto-eval's
`bars.mjs` to check known widths and false fits separately.
Tests skip absent plugins. To remove this one, remove its plugin,
tests, guide and [index entry](../README.md).
