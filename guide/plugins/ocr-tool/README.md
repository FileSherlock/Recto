# Auto OCR — `ocr_tool`

Recto reads page images in the browser. To start a manual read, select
the scanner and choose **Read this page** or **Read all pages**. Look under
**More tools** if none of the first three pages is a scan.

The reader creates editable text boxes (`type: 'ocr'`) and marks detected
redactions (`type: 'redaction'`). Check the tolerance and unresolved
ink before trusting a line. A `□` marks an unreadable cluster.

To certify text, the reader must reproduce how software drew it
using a font in its library. Expect gaps or readings at a tolerance
on scans of paper or pages with unfamiliar fonts or rendering.

For a questionable result, [check the line](#how-to-interpret-a-line)
and [compare pixels](#mupdf-pixel-view). For development, see
[cache validity](#the-read-cache), [box creation](#from-fonts-to-text-boxes),
[widths](#layout-and-width-measurements), [candidate tests](#candidate-tests)
and [verification](#maintain-and-verify-the-integration).

## Choose a layer or stop a read

Opening a document stops the old worker and restores both layers
so text remains visible if reading stops early. On `document:loaded`
Recto starts or replays the automatic read. Manual reads preserve
your layer choice.

`ocrChooseLayer` compares non-whitespace character counts including
cached embedded spans on unvisited pages. With no OCR text it leaves
the display alone. With OCR alone it shows OCR. With both it shows
OCR if the smaller count is at least 80% of the larger, otherwise
the embedded layer. Similar counts do not establish accuracy. You can
switch layers afterwards.

**Read this page** overrides the photo filter. Automatic and whole
document reads skip likely photos because they can take minutes
without yielding text. On one phone photo the colour step alone
froze the page for 152 seconds. `OCRPageKind` samples by nearest neighbour
up to 600 px on the longest side. It accepts either condition.

- At least 30% resembles paper and 78% resembles paper or dark ink.
  Count gray values within 24 of the most frequent bright level
  (128–255) as paper and values up to 80 as dark.
- At least 25% is pure white and 95% pure black or white. This keeps
  pages with large bars.

Check the proportions in the status. Skipped pages have empty cache
entries and no pixel view. **Stop reading** discards the current page
and retains earlier boxes. A page still in preparation never goes
to the worker after cancellation.
The worker checks cancellation between bands (strips of rows with
ink), sometimes only every sixth band on dark pages. After three seconds Recto terminates it.
Opening a new file terminates it immediately.

## How to interpret a line

A **glyph set** stores the letter images for one font at one size.
A **pen** is a letter’s horizontal start on a quarter-pixel grid.
A **pass** tries one combination of sets and tolerance. The **ladder**
is the sequence of passes the app uses if lookup fails.

Read `box.ocr` for each line. The page's `pass` describes the weakest
result and supplies defaults only. `tol` is the tolerance, `quant`
indicates palette use and `union` indicates combined sets.

| Result | What to check |
|---|---|
| Byte-clean | `clean` with `tol:0`. Every tested pixel fits the drawing rules, with no failure columns or residual ink. |
| Within ±n | A complete line using tolerance. Keep it separate even if the rendered pixels happen to match. |
| Incomplete | Orange indicates uncertain text. `□` marks unread clusters. Check `residual` even without squares. An unread band can appear as a red marker without a baseline. |
| `frags` | Ink beside a bar with no identified letter. The line may pass. Select the box to locate it. A `fragOnly` row creates no text box. |
| `tips` | Columns where a letter of the hidden text shows past the bar: one that several letters fit, or one named in `cut`. The refiner needs their positions even though the text does not have the letter. A named one counts only within its own width. The overhang of a `j` is not where the text starts. |
| `unproven` | Too little of a letter at a bar shows to say that it is this one. The entry and `baseCharPositions` retain the warning. On an entry `accent` says that only a hidden accent is in doubt and `also` lists letters that fit there too. |
| `cut` | Letters of the hidden text, named by what a bar leaves of them. They are in no text box. A width learns of one only what `tips` says: that something shows past the bar, and how far out. `OCRTool.cutLetters(page)` lists them with the same marks. |

Exclude unproven letters from kerning, layout learning, face selection
and width anchors. `hvLine` ends a stretch there. `widthUnproven`
warns when no width follows. The other side can still support a pixel
test. A certificate cannot prove hidden text or spacing.

The final check accounts for ink including punctuation, repeated
marks and joined underscores without changing letters. Ink unexplained
by text, graphics, rules or bar edges opens a line or forms an unread
row. A photo or logo can form one too. Ignore unread rows taller than
twice the usual line height when estimating it. See tol0's
`docs/LAWS.md` §§8, 14 and 18 for known omissions.

## MuPDF pixel view

Under **Text panel → Display** (or **Settings** without the panel),
turn on **Draw text as MuPDF pixels**. Add **Diff** to compare visible
boxes with the page. Matching pixels fade, red marks different values
and orange marks unexplained page ink. Select a box for counts,
colour and layout details. Hidden layers are excluded. Compare OCR
at zero, tolerant lines and other boxes separately.

- Use the reader's baseline, vertical phase (including legacy 0.5),
  quarter-pixel pens, palette, moved ranges and line tolerance.
  Typed pieces take the underlying row's terms or the page's
  strictest tolerance. Ignoring the palette produced false red pixels.
- Allow twice the tolerance on composite pixels. The linear compositor
  can also make a junction one level darker under its exact rule.
  Mask detected objects and the halo of two columns and three rows
  around each bar because clipped fragments are exempt there.
  Reconstructed residual locations can differ by fringe pixels.
  Use the reader's count.
- Use measured positions with overrides while valid. For a new face
  try a bundled plain set within 0.02 px of the requested size and
  style, then rasterize the exact catalogue file with `ftraster.js`.
  A missing glyph, file, loaded set or 1:1 raster prevents a reliable
  comparison. Check the status for vector fallback. See the
  [Text panel limits](../../frontend/text-tool.md#display).
- For an edit, keep nudges of untouched glyphs and start from the
  inferred original pen. Preserve words across set changes because
  splitting a word can introduce a false space. A ligature transcribed
  as two characters may move. Apply tracking and manual space width
  in `layoutLine`. Blend underline and strike rectangles after the
  glyphs on MuPDF's 17 × 15 path grid using `post` and `OS/2` metrics.
  Keep the page's own underline until editing, then use its measured
  rows because font metrics can place it a row away.

## The read cache

`precomputed` means `ocrAddBoxes` replayed a saved read. Pixel checks
and width measurements may still load glyphs. Recto looks up
`state.docHash` (SHA-256) first in `plugins/ocr_tool/cache/<sha256>.json`
via `RECTO_ASSETS`, then in this browser's IndexedDB
`recto-ocr-cache` (eight recent documents). Private browsing or low
disk space can prevent storage. The shipped files are read-only to
visitors. Keep personal reads in the browser. Never commit them to
the public cache, which contains recognized text.

Save only completed whole reads. Skip cancellations and failed-library
fallbacks. `ocr-result.js` defines `{version,readWith,pages}`.
Require a pages array, `OCR_CACHE_VERSION` (7) and
`ocrReadStamp(window.RECTO_ASSETS)` matching `engine/*`, `glyphs/*`,
`ocr-worker.js`, `ocr-result.js`, `box-rules.js`, `line-boxes.js`,
`page-kind.js`, and what makes the page's picture: `core/pdf-document.js`
and `vendor/mupdf/*`. `ocr-tool.js` is not among them. Change the
version for format changes and if `ocrReadOnePage` does more to a read
before it is stored. Omit empty
optional fields. Keep per-line settings, `set.sizes`, ink, fragments,
`tips` and `moved`. The latter stores repeating groups of `x, y, low, high`.

### When to refresh a saved read

After replacing the startup PDF or syncing changed files covered by
the stamp, refresh the saved read in the same change. Otherwise visitors
have to read the startup PDF again and the stamp test can fail.

1. Run `node tools/recto-cache.mjs` in tol0. Alternatively, open Recto,
   wait for the automatic read to finish and run `ocrExportCache()` in
   the browser console.
2. For a manual export, put the downloaded `<sha256>.json` in
   [the cache directory](../../../web/plugins/ocr_tool/cache/README.md).
   Commit the new file with the change. Remove obsolete reads for
   documents the site no longer ships.
3. Run `node --test tests/plugins/ocr_tool/read-stamp.test.mjs` in Recto.

## How it reads

### Page input and fonts

Request `Doc.pageImageURL(n)` each time because the cache revokes old
URLs. Use `Doc.pageSize(n)` for every page because document sizes
can vary. Reuse displayed dimensions on replay only for matching
rasters. The main thread prepares the canvas and runs
`BlindOCR.whitenColored`. Send the following data to `ocr-worker.js`
so navigation can continue. Without workers the reader runs inline.

| Fields | Why the worker needs them |
|---|---|
| `rgbQuant`, `graphics` | Map palette colours and locate dense multicolour graphics. |
| `bandLo`, `bandHi`, `converted`, `whitened`, `lost` | Check permitted colour ranges and account for ink removed during processing. |
| `rgb`, `pens`, `penAt`, `pictures` | Check page colours, ink locations and missing-picture icons. The reader gets `rgb` only for pages with at most 256 colours. |
| `shown` | Check the visible ink even on pages without `rgb`. |

Use absolute hashed URLs because workers resolve imports relative to
their own script. Load `glyphs/library.glz` once. Its index selects
sets from pixel patterns. Try zero tolerance including colour, retry
missing signs in same-size sets and probe unresolved rows at ±2
before attempting ±1 and ±2. See tol0's `docs/lookup/REPORT.md` for
the probe and clock limits.

Retry a failed library load without the browser cache. On another
failure warn and use `BlindOCR.readPageAuto` with `glyphs.bin`.
This is slower and lacks gray-text support. A page failure can fall
back individually. Check `OCRTool.state.readBy` for `lookup` and
`ladder` counts. Browser checks expect no fallback pages.

The fallback searches for whole glyphs on indexed and some grayscale
pages. A gap at 127–128 suggests linear rendering. Verify every ink
sample after matching 2 × 2 patches. For grayscale require several
sizes and lines with one blend rule. Include same-size symbol sets
because isolated dashes lack evidence. Explicit `passes` bypass
selection. Weak matches go through plain, palette and mixed sets
before tolerant passes. Reuse the winning pass first on the next
page. A near-complete grayscale retry at ±1 must complete every
line without losing glyphs. For offset form fields require three
glyphs in another set explaining the whole field at zero tolerance
within one or two rows.

### Colour and spacing

For white paper with at most 256 colours, find the nearest RGB sample
before converting to gray. Use saturated primary endpoints for
coverage because the darkest sample can fall inside an interval.
Compare coloured edges to coloured samples. Let pale gray use the
whole palette only beside its stroke. Allow a spread of eight levels
for tinted black substitutes. Preserve `ocrMovedPixels` because a
single observed colour can represent a range of gray values.
See tol0's `docs/LAWS.md` §§4, 9 and 16.

Use the most covered converted pixel for each glyph and the darkest
on a shared ramp. Store `ink` per entry and `inks` on the line.
A gray line can match exactly. On an incomplete coloured line,
inferred ink cannot support a candidate test.

Calibrate `spaceAdv` separately by set because one page can mix
sizes and faces. In `lineEntries` count a gap over 55% of that
advance as a space. For two or more gaps spanning at most 0.7 px,
count one per gap. Otherwise divide by the lower median and round
to at least one, using the set calibration for a lone gap.
A bar gets one separator regardless of width. Use page calibration
for older results. For new
text or gaps prefer the face's space under the producer's rule
because calibration can run low. Use calibration only while the
face is unknown or loading.

### From fonts to text boxes

`OCRLineBoxes.pageBoxes(page,slimRead,pass,{sx,sy})` returns ordered
`{data,ocr?,ink?}` specs. `ocrAddBoxes` creates `UnifiedTextBox`
instances and starts layout learning. `text_tool` is required.

- Preserve measured baseline and per-glyph `src` on union lines.
  Split at bars and between words when majority face, colour or
  underline changes. Adjacent glyphs can share pixels, so keep
  words intact. Bullet sets inherit the neighbouring face.
- A rule under a glyph centre below baseline and within descent
  can underline even a short word. Exclude glyph feet, bar slices
  and separators extending more than one em past the text.
- For typography check `box.ocr.trusted`. A line can be `clean` at
  its tolerance without enough evidence to identify the font.
  To trust the font on a clean line, require one letter or digit
  at ±2 or better, three at looser tolerance. A distinctive mark
  alone can qualify at ±2 or better if letters or digits on that
  page proved the same font at equal or stricter tolerance. Dots and quotes alone cannot prove it.
- On an incomplete line, trust a stretch only with a proven font,
  at least three letters or digits at ±2 or better, no unresolved
  failures in that stretch, no residual and no extra ink colour. A leading
  unknown mark with two spaces behind it can be a list bullet.
- Emit `text:read {source:'ocr',pages}` after live and replayed reads.
  Weight trusted faces and sizes by glyph count for
  `typography:detected`. Skip this default when fewer than three
  lines or less than half are trusted because it outranks embedded
  typography.

`OCRLineBoxes.paragraphs(boxes,{page,w})` is available separately.
Group matching size, face and leading when the next word could not
fit, alignment matches or both lines form an indented block.
Estimate the right edge from long lines or mirror the left margin.
Separate two lines at a paragraph gap. Justified lines reach the
edge with wider gaps than the final line. A marker before a tab
starts a hanging list item. Pool leading by size and snap within
1 px to single (1.15 × size), 1½ or double spacing. Manual line
breaks can look like paragraph ends.

### Check detected bars

Use `OCRTool.dropped(page)` for rejection reason, black fraction,
overlap, gap and height. `box-rules.js` applies these checks before
caching because the engine's height test alone admits rules and logos.

1. Remove overlap from separator bridges, leaving 3 px around a
   separator. Restack short slices at most one row apart with
   columns matching within 3 px. Keep their common columns. Split
   nonblack joins only if there are one to three solid runs, each
   at least 40 px wide, covering at least 33% of the box width together.
   Ignore runs under 9 px. A 9–39 px run blocks the split. Drop duplicate
   stacks and rejoin pieces of a single bar.
2. Require 90% of the interior, one pixel inside the half-open bounds,
   at gray 48 or darker. Keep the engine decision without an interior.
   Check `barShapes` on whole boxes. Reject slivers below 5 px,
   page-edge bands spanning half the edge, dark graphics and isolated
   rules up to eight rows with no cut ink or nearby text within 60 px.
3. With eight distinct rows (baselines within 4 px count together),
   require overlap of 40% of bar height or a gap within 0.6 line
   pitch. Reject widths below 40 px with height over 1.6 pitches.
   Minimum height is 0.6 times the smaller of pitch and 1.3 median
   band heights. With fewer rows use 0.6 median band height alone.
   Allow shorter bars supported by their own row or at least three
   cut or adjacent ink samples. This preserves small text and avoids
   rejecting bars on double-spaced pages.
4. Keep original `box.ink={x0,x1}` separate from editable position.
   If available, `utbConnectRedactionsToLines` connects to text and
   uses the line's face, falling back to embedded typography if the bar has no line.

### Take a second look at the bars

The reader takes one letter at a time. A letter that a bar cuts stays
open or is read from very little, and a bar over the first letters of
a line can hide the whole line from it. After the lookup, `atBars` in
`ocr-worker.js` asks `engine/cuts.js` again at the bars the rules above
keep. The rules therefore also run in the worker.

- Mark a letter `unproven` if its open pixels do not settle it.
- Add open signs and letters the bar had kept from being read, such
  as a comma that touches it, and lines the reader had missed. A line
  found this way is never `clean`.
- Keep the letters of the hidden text out of the line, in `cut`.
  Between two of them nobody knows what stands. The refiner would take
  one for the word beside the bar. The pixel test counts every read
  letter as explained ink, so that ink would no longer speak against a
  wrong name. In a trial on 407 painted bars the wrong names left
  after both tests went from 1.9 to 3.6% with these letters in the text.
- A letter is hidden if no more than half of its ink shows, or if a bar
  covers half of its body (from the baseline to the height of an `x`).
  The rest can be read and is text. A stricter rule tore words apart
  under bars drawn too high, and 8 of 63 right texts no longer fitted.
- Let the first read stand where nothing better is known. A letter it
  doubts stays in doubt. As a proven one it would pass for the word
  beside the bar. A letter it read out of the bar's black comes back in
  doubt if nothing else was found there. A letter of which only the
  accent could be hidden keeps its word, as an accent changes neither
  place nor width. So no line loses its certificate or gains a `□`.

Pages without a bar are not touched, and a line this step does not
change is handed on as it was. Its word space stays too, unless the
first read had too few words to measure one. The full ladder gets no
second look because its lines do not say how each was read. If this step
fails, the first read stands and the console says so. tol0's
`docs/CUT-LETTERS.md` says how well cut letters are read and where
that ends.

## Layout and width measurements

Use `hypothesis-view.js` after `pixel-view.js`. These functions
estimate placement from the pens. They cannot establish what was covered.

### Recover the page's layout

`ocrLearnProducer` passes the lowest-tolerance clean evidence for
each page and set to `law-worker.js`, including on cache replay.
`producerMetrics` compares native font advances with PDF thousandths
of an em, searches size to 0.000005 and tests kerning with
`FontCatalog.metrics`. Prefer the rule reproducing most pens. Skip
searches that cannot win. Inspect `ocrProducerFor(page,set)` and
`PixelView.laws(page)`. An unseen style can borrow its family's
rounding, scale and kerning, never its glyph tables. Without evidence
the pixel view assumes thousandths, set size and no kerning. A user
override wins.

For whole lines, `OCRProducerRule.choose` compares `plain`, `words`,
`rounded`, `pairs`, `links`, `exact` and `kerned`. Count stretches at
the face's natural space first. Fitted spaces only break ties because
they can absorb an incorrect rule's drift. Prefer richer rules on
ties except that monospaced mail need not contain real links and
unrounded pens need an improvement. Fall back to individual words
when fewer than four in five stretches of three or more words fit.

- Browser-like mail uses exact advances and pairs for layout. The
  pen advances by PDF thousandths and returns to the unrounded
  position at kerned pairs. Links and face changes start runs at
  the previous exact end on a 1/64 px grid. Include space pairs.
  Rounding every reset lost Arial positions.
- `exact` uses unrounded advances and `kerned` adds pairs. For
  justification fit one origin and one space across four or more
  words, allowing 0.6–4 times natural space.
- `ocrWordPens(span,x0,x1)` intersects the quarter-pixel intervals
  allowed by the stretch. It returns `{x0,x1,slack,set}` with half
  the remaining interval as uncertainty. Use the closest compatible
  state after a bar. Return null with mixed sets, no law or no common
  start. Ask again on `producer:learned`.
- `ocrStartColumn(box,reach)` searches from 0.75 px before the ink
  to `reach` inside. Require three supporting lines including a
  neighbour and no rival with half as much support. Skip covered
  starts. Loose pens allow half a step around the first pen.
  Return `{x,slack,lines}` or null. Nearby indents can differ by 5 px.

### Measure a proposed string

`await ocrMeasureWidths(box,strings)` returns widths in `viewBox`
pixels and the face. A missing glyph gives null for that string.
Without a usable line or loaded set the call can return null.

1. Use the adjacent glyph set matching weight and slant, then the
   other side, then the page's corresponding style. After a bold
   field label use the value's face. Use plain advances until a
   rule is available. For candidate layout, distinguish a tie with
   no observable kern pair from evidence against kerning. Consult
   family evidence on the page then in the document. The candidate
   calculation can assume kerning when a tied rule lacks evidence.
2. Take gaps from [the refiner](../redaction-refiner/README.md).
   A zero gap beside punctuation cannot determine internal spacing.
   Use a nonzero row space, then the face under its rule, then the
   reader calibration. Apply observed space kerning inside the name
   and across its ends only within one face.
3. For unchanged bars between usable positions on the same line,
   `hvLine` rejoins boxes via `ocr.at` and `ocr.afterBar`.
   `hvHole` tests whether one start reproduces both visible sides.
   Require absolute offset within slack. Return `rule,offsets,slacks`
   and equivalent widths on the matcher's tolerance scale. Partial
   or ink-only edges cannot supply pens.
4. Try the refiner's interpretation first. Test a possible fragment
   as a whole word too, a dash, stroke or ampersand tight or spaced,
   one or two spaces after a sentence and a comma in place of an
   extra space. `readings` lists choices and `reads` identifies
   alternatives used. On justified lines fit the candidate's spaces
   too. Require three visible spaces across both sides and a feasible
   spacing for each side containing gaps.
5. Without a page rule, a known printer layout can use
   `WordSource.fitBar`. Validate it on the line first. Return the
   bar width plus the worst signed visible displacement after
   excluding isolated reading errors. Use `lineLimit` unchanged.
   With `loose`, fewer than 60% of clear lines fit and the limit
   is already doubled. If layout fails, use advances. `loosePens`
   describes long-word fits at ⅛ and ¼ px.
   The matcher can allow 0.5 px without a working printer layout.

One side alone cannot establish a width. A supported multi-line
paragraph can supply a common start or a justified end (`far`).
Inspect `open` for `page, ragged, last, short, tab, unproven, layout`
or `black`. Another bar or exposed ink can rule out a line end.
A tab can invalidate even an apparent anchor. `openSide` excludes
that side from pixel checks too. Flush-right endings remain unresolved.
Wrong slant and double spaces within sentences caused three misses
among 76 measured ends in a 200-bar check on 46 justified pages.

`ocrDocumentType()` returns `null` until text is available. On the
first page with text it prefers OCR to embedded text. The result
is `{kind,by,browser}`. Determine `kind` in this order.

1. `mail` requires a header label on the first line and at least one
   more among the first six text lines.
2. `word` follows a Word identification from `document:source`.
3. `typed` requires at least 90% of OCR characters in Courier or
   monospaced sets. A fixed pitch gives only a character count.
4. Use `page` for another known rule and `null` if no rule applies.

`by` names the Word writer when known. `browser` indicates browser-like
placement when no Word writer was identified.

## Candidate tests

`await ocrTestHypothesis(box,name)` draws a supplied string with
the same spacing, set, baseline and phase, then composites the bar
last. Inspect `open,edge,unexplained,penFit` and `OCRHypothesisView.last`.

- `consistent` requires at least two matching evidence pixels and no
  conflict or unexplained ink. A tie stays a tie.
- `contradicted` indicates a conflict, including passing the right
  neighbour with its gap by more than 1.25 px. Report an early end
  in `penFit` because the gap can be wider than expected.
- `no-evidence` covers too little visible ink or a missing glyph.
  A lone survivor without evidence has no positive support.

A text is contradicted only if it has no other way to stand there.
It is tried again with the other reading of a mark that touches the
bar: a dash set tight or spaced, a second space that may be a
swallowed comma. Only one side is read another way, and the text has
to begin and end at its neighbours with those gaps: with both sides,
two spaces and none become one and one, and `Douglas Burns` passed
for `Olga Goldberg`. On a page Word sent to a printer the letters
stand on the printer's grid, which `WordSource.textPlaces` gives, and
by the letters before the bar `WordSource.fitBar`. Where the page's
lines follow no known rule and no pair on it shows whether they are
kerned, the text is laid both ways. A word the refiner measured
nothing from gives no place. Where only a guess gives one, the answer
is null and not `contradicted`.

Compare outside the black body. Remove the edge shade, allow one
level of rounding and count actual shadows only. Skip edges too dark
to distinguish levels. Top and bottom edges count only inside the
line band. Padding can hide them. See tol0's `docs/LAWS.md` §8.

A null result has a reason in `OCRHypothesisView.reasons`. Check for
a redaction, loaded engine and sets, refiner, OCR neighbour and pen,
1:1 page raster and overlapping detected bar. Decline mixed faces
or a neighbouring ink outside the page's pens by over two levels.
Widths can still work. Drawing black beside unfamiliar ink rejected
26 true words on 34 lines. Using the line’s ink for the strip beside
the bar restored the true word on 31 of 33 lines.
The next step is to add that check to tol0’s `engine/hypothesis.js`.

## Maintain and verify the integration

**Never edit the copies in Recto** (`web/plugins/ocr_tool/engine/`
and `web/plugins/ocr_tool/glyphs/`). Edit the originals in tol0 so
the gate tests the same files the site receives. A full library
includes pixels from the six `corpus` sets cut from document pages.

1. In tol0, run `npm test`, `npm run certify:ftclone`,
   `npm run certify:render` and `npm run gate`. Check for skipped inputs.
2. Back up `glyphs.bin` and compare the reference PDFs with both bundles.
   Use `npm run sync:recto:check` to inspect differences without writing.
3. Run `npm run sync:recto` in tol0. Use the full bundle with its
   matching index. Never use `--allow-partial` for a Recto update. It
   can remove sets the site already uses. The sync also copies shared
   Word modules. The site build updates asset URLs using content hashes.
4. Run `npm run recto-test` in tol0. The Chrome test opens the site,
   selects a real file, runs Auto OCR and checks boxes and the pixel view.

Regenerate `engine/set-fonts.js` in tol0 with `npm run set-fonts`.
The registry supplies family, style, file, pixel size and `plain`
status. Page-cut sets can lack a face. Keep adapters in Recto,
refresh the [cache](#when-to-refresh-a-saved-read) after syncing
and register scripts in dependency order under `scripts_after_app`.

### Repeat the checks

- In tol0 run `npm run certify:rect` for decoration coverage,
  `npm run certify:render` for overlapping TTF and CFF glyphs at
  every 1/64 phase, and `node test/hypothesis.test.js`. Use the
  benchmarks in LAWS §8 and `tools/verify-recto-pixels.mjs` for PDFs.
- In Recto run `node --test "tests/**/*.test.mjs"` and
  `node tests/smoke/smoke.mjs`. Check startup replay against fresh
  reads, bar filtering, line splits and the controls. Expect no
  fallback pages and zero differing pixels on exact lines. Keep
  tolerant lines separate.
- In the sibling `recto-eval` checkout run `node run.mjs --against latest`
  with sources fixed. Compare tol0 transcripts, labelled scans,
  96 dpi synthetic pages and known text from alternate releases.
  Check original segments, `PixelView.relayout(boxId)` and newly
  typed text separately. Use `match.*` for known strings.
  Confirm any rule tuned on misses on an untouched sample.

| Study | Repeat and interpret |
|---|---|
| Placement | `recreate.mjs` on 1,341 clean pages. Compare distinct stretches to avoid overweighting repeated addresses. 99.5% of stretches and 95.4% of pages reproduced. `--fonts` found no relevant differences between five Times builds. |
| Bars | `bars.mjs` on 5,993 painted bars across 1,481 pages. Known text fit 99.5% of measured bars, other text 5.20%. Of 4,107 whole-line cases 99.9% fit. Tightening 0.05 px to 0.03 lost true fits without improving separation. Times widths cluster about 0.9 px apart. |
| Typed text | Compare `wb.typed` on 30,836 segments from 43 documents with page kerning, always on and always off. Pixel agreement was 77.1%, 76.9% and 46.4%. Calibri and Times mail need different settings. Browser story checks need a separate [spacing and tab test](../../frontend/text-tool.md#space-width-nudge). The original scratch scripts were not committed. |

### Remaining limits

- Check letter-spaced capitals by eye. In a letterhead, `lineEntries`
  can split a word or join two words.
- Times New Roman, Courier New and Segoe UI catalogue files differ
  from bundled builds on some glyphs. Some coloured lines remain
  uncertified. See `recto-eval/IMPROVEMENTS.md`.
- Shifting the pen after a link followed by a space reproduced fewer
  stretches. Float32 noise did not explain the misses. The 16 px
  pages cannot distinguish rounding up from nearest at 1/64 px.
  Resolve exact half steps consistently because summation order
  otherwise changes results.
- Directly rounding font advances to 600 dpi misses Word's device
  widths. Use `recto-eval/probes/word/FINDINGS.md` and `PRINTED.md`
  with tol0's Word checks. The eight linear pages fit unrounded
  advances better. The affidavit needs classic 1200 dpi widths,
  two-byte Distiller spacing and scale 1.0001 (205 of 223 lines).
  A simple word rule can miss a grid step because placement depends
  on the start.
- Browser justification can differ from Word. List bullets may use
  their own glyph set. Adjusting the post-tab start alone did not
  restore exact pixels. Replacing real double spaces with a tab lost
  six exact lines. The browser's default ligatures can move Calibri
  glyphs even when kerning is correct.

To remove the plugin, remove its folder with the shipped cache,
its tests, guide and [index entry](../README.md).
