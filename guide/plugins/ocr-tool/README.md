# Auto OCR — `ocr_tool`

Byte-exact OCR of the page rasters, running entirely in the browser. The
toolbar's scanner button opens a subtoolbar with **This page** / **All pages**;
every line the reader certifies lands in the unified text box system as an
editable `type: 'ocr'` box — the same pipeline `embedded_text_viewer` feeds
embedded spans through — and detected redaction rectangles land as
`type: 'redaction'` boxes.

The button stands in the column when one of the first three pages is a scan; else it is under More tools.

## Auto read + layer choice

Every loaded document is read automatically (`document:loaded` → all pages,
fire-and-forget). When the run settles the adapter compares non-whitespace
character counts of the `ocr` and `embedded` layers and shows exactly one:

- OCR volume within 80% of the embedded layer (`OCR_AUTO_SIMILARITY`), or no
  embedded text at all (scanned pages) → **OCR layer shown**, embedded hidden
  (the reader's measured ¼-px pens beat PDF extraction).
- OCR read substantially less → embedded stays, the OCR overlay is hidden so
  the two layers never draw on top of each other.

The choice just flips the existing body classes (`hide-ocr-text` /
`hide-embedded-text`) **and** both toolbar toggle buttons' active state, so
manual toggling afterwards starts from a state that matches the screen; the
verdict is appended to the status line. Every document starts with both
layers shown (`document:opening`): what the last document's choice hid is not
hidden on this one, so a read stopped before its choice leaves the new
document's text visible. Opening a new document mid-run cancels the old run —
already on `document:opening`, before the new document's first page shows,
and the page in flight ends with the reader's worker at once (`ocrStopWorker`;
the next read starts a new one) — and the new auto read starts on
`document:loaded`. Manual runs never flip layers.

This matters for scanned/eDiscovery documents: their pages are images, so the
embedded-text extractor has nothing to read. The blind reader recovers the
text from the pixels — *certified, not guessed*: a line is byte-clean only
when its glyphs reproduce the page bytes exactly through the producer's
proven blend law; anything unexplained is an honest `□`.

## Spaces in the transcript

The reader's glyph sets carry no space glyph; a break's spaces are counted
from its gap (`blindocr.js lineEntries`). Since 2026-09-15 the space is
calibrated **per set on the page** (a 16-px Times header and a 13-px
Courier body have different spaces, and one calibration for both wrote
every Courier space of the startup document's first page as two), and within
a line the unit is the line's own: gaps that agree with each other within
two lattice snaps are one space each whatever their width (a justified line
stretches every gap alike), and where they do not agree a gap counts against
the line's narrowest-half median, so a typist's double space after a period
is still two. Each line carries the space it was shaped with
(`box.ocr.spaceAdv`, `spaceAdv` on the slim line; the page's calibration is
the fallback for older caches).

## The read cache

A finished whole-document read is kept, slimmed down to exactly the fields
`ocrAddBoxes` consumes (`ocr-result.js`), under the document's SHA-256
(`state.docHash`). A later open of the same bytes replays the boxes through
the normal `ocrAddBoxes` path — no engine reads a page — and the status line
ends in `precomputed`. The glyph library (*How it reads*) still loads on the main thread
once a matcher measures a bar in the page's face or tests a name against its
pixels (`hypothesis-view.js` → `pvEnsureSets`), or the pixel view is turned on:
on the startup document, which has bars, that is every visit. Its URL carries the
content's hash, so the browser downloads it once and keeps it. Two tiers hold the same JSON
(`{ version, readWith, pages }`) under the same check:

1. **Shipped reads** — `web/plugins/ocr_tool/cache/<sha256>.json`, committed
   to the repository. The **startup document** (the PDF in
   `web/assets/pdfs/`, opened automatically) is the one document every
   visitor sees, so its read ships with the site instead of being re-run in
   every browser. The adapter looks the file up in the build's asset map
   (`window.RECTO_ASSETS`) before asking for it, so a document without a
   shipped read costs no request. Visitors can never overwrite these files —
   they are static.
2. **This browser's own reads** — IndexedDB database `recto-ocr-cache`. Every
   finished **All pages** read is stored there, uploads included; the last 8
   documents are kept (`OCR_CACHE_KEEP`). It never leaves the browser, and it
   is best-effort: in a private window or on a full disk the next open simply
   reads again.

A miss in both tiers falls back to the live engine read, and so does a stored
read that fails the check.

- **Shipping a read** after swapping the startup PDF: open the app, let the
  automatic read finish, run `ocrExportCache()` in the browser console — it
  downloads the open document's read as `<sha256>.json` — and commit that file
  to `web/plugins/ocr_tool/cache/` (see the `README.md` there). tol0's
  `node tools/recto-cache.mjs` does the same headless: it serves this site,
  waits for the read and writes the file. Stale files of old documents can
  be deleted.
- `version` (`OCR_CACHE_VERSION`, currently 6: each line says how it was read, *Each line's own
  tolerance* below: `tol`, `quant`, `union`, and `inks`, the pens besides black; a line that is only
  what a bar left of its row says `fragOnly`; `frags` and `tips` name ink at a bar that is no letter
  of the line (*Ink at a bar* below); `set.sizes` has the sizes of a pool that mixes them;
  `moved` is one flat list, x, y, lo, hi after each other; a field that has nothing to say is left out.
  5: a line keeps its `moved` pixels and an entry its `unproven` mark; 4 — the rules are kept beside the
  bars, and an entry carries its glyph's `ink`; 3: only black boxes are kept;
  2: per-page `spaceAdv`, per-line `phy`, per-entry `src`) guards the payload
  shape; a file or a stored read with another version is ignored.
- `readWith` (`ocrReadStamp`, `ocr-result.js`) says what the read was read with:
  the build's content hashes (`window.RECTO_ASSETS`) of `engine/*`, `glyphs/*`
  and `ocr-worker.js`, the files that decide what a read says. A stored read
  with another stamp is ignored, so the first open after a sync reads the
  document again and stores the new read; a read stored before the stamp existed
  has none and goes the same way. Comparing the stamp needs neither the engine
  nor the bundle, so a shipped read still replays without them.
- **After a sync** the shipped read is stale by this rule, and until it is
  regenerated every visitor reads the startup document live. Regenerate it with
  tol0's `node tools/recto-cache.mjs` in the same change;
  `tests/plugins/ocr_tool/read-stamp.test.mjs` fails until then.
- A fresh browser profile has no second tier, so tol0's `npm run recto-test`
  (which uploads its certified document in a fresh browser profile and waits
  for the auto cycle) always exercises the real engine.

## The engine is developed elsewhere

`web/plugins/ocr_tool/engine/` (`core.js`, `ocr.js`, `ocr-engine.js`,
`blindocr.js`, `lookup.js`, `library.js`, `readlookup.js`, `render.js`, `set-fonts.js`,
`hypothesis.js`, `ftraster.js`, `producer-rule.js`) and `web/plugins/ocr_tool/glyphs/`
(`library.glz`, the glyph sets and their lookup index in one gzipped file; `glyphs.bin` and the
`index.json` that lists it, the fallback) are **verbatim copies** from the external `tol0` repo (`../tol0`, the certified port of the older
`char_training`), where the reader is developed and certified against a
multi-document corpus gate. **Never edit those copies
here.** The workflow:

1. Edit the engine in `tol0`, run its tests and certifications (`npm test`,
   `npm run certify:ftclone`, `npm run certify:render`) and its gate.
2. `npm run sync:recto` there (`tools/sync-recto.mjs`, which knows the
   `web/plugins/ocr_tool/` layout) — copies the engine + glyph bundle in.
   Nothing else is rewritten: the build stamps every script, and `assetURL`
   every file a script fetches itself, with its content hash, so a synced
   file has a new URL by construction. Never pass `--allow-partial`: it
   would replace the glyph bundle with whatever subset the tol0 checkout
   happens to hold. Before a bundle sync, back up `glyphs.bin` and A/B-read
   the golden PDFs under both bundles. The last bundle sync, 2026-11-05, went
   from 77 to 86 sets (DejaVu Sans Mono 1024, Times 833, the Nimbus Roman
   942/849/768 sets; the 77 payloads byte-identical; 39 of 40 recorded golden
   pages read the same, `vector` p2 still ±10). Engine files were copied by
   hand before that
   (2026-10-10: `blindocr.js`, `ocr-engine.js`, `set-fonts.js` —
   recto-eval's full tier 12 better, 0 worse, 249 more certified segments;
   the last, 2026-10-11: `ocr-engine.js` — a tall glyph glued to a bar
   stays readable, a short underline is a rule (full tier 2 better, 0
   worse), dark ink an underline's pad hides from every read glyph keeps
   its line from certifying (one synthetic line in the corpus), a colour
   shown fully covered 12 times is a pen (20 before; a short light-blue
   word read), and text-shaped colour no pen explains — whitened, `lost` —
   keeps its line from certifying (blindocr.js passes it on; 1 better, 0
   worse); gate 19/19 byte-identical; the startup document's read
   unchanged byte for byte each time).
3. `npm run recto-test` there — headless end-to-end smoke: serves this site
   with `node tools/serve.mjs`, uploads its certified document through the
   real file input, runs Auto OCR, asserts byte-clean boxes and a zero-diff
   pixel view. (`npm run sync:recto -- --check` reports staleness without
   writing.)

Only `ocr-tool.js` (the adapter: UI wiring, page-raster → engine buffer,
the read's boxes into `utbState`), `line-boxes.js` (which boxes a read makes —
DOM-free, `OCRLineBoxes`, below), `box-rules.js` (which dark regions are
redactions, DOM-free), `ocr-worker.js` (how a page is read, `OCRReading`, and the
Worker that does it; the page loads the file as a plain script too), `law-worker.js` (the Worker it learns the producer's law in),
`ocr-result.js` (the slim result shape shared by the worker, the cache
and `ocrAddBoxes`), `pixel-view.js` (the MuPDF pixel view) and
`hypothesis-view.js` (the hypothesis and width seams) are owned by this
plugin and edited here, together with `plugin.json`, the two HTML fragments
(`toolbar_button.html`, `options_bar.html`) and `styles.css`. A new engine
file is added to `scripts_after_app` in `plugin.json`, in load order.

## How it reads

- **The font lookup, and the full ladder behind it** (since 2026-12-29). A page is read by
  tol0's font lookup (`engine/readlookup.js`): an index of small pixel patterns names the
  page's fonts, and the page is read with those only, at tolerance 0. Gray, blue and other
  coloured text is read through its own pen. A row that lacks a sign or two is read once more with every
  font of its size. Rows still open then are tried at ±1 and ±2. The glyph
  sets and the index come in one file, `glyphs/library.glz` (about 5 MB), so that the two are always
  of one build; `engine/library.js` checks it when it opens. If it does not load or open — an
  old browser without `DecompressionStream`, a file cut short — it is asked for once more past the
  browser's cache; if that fails too the console says so and the
  full ladder of passes reads instead (`BlindOCR.readPageAuto` with `glyphs.bin`), as it did
  before the lookup: slower, and without the gray text. One page the lookup fails on is read by the
  ladder too, and the pages after it by the lookup again. `OCRTool.state.readBy` counts the pages of the
  document by reader (`{ lookup, ladder }`); the smoke test and tol0's `recto-test` want no page by the
  ladder, or a library that does not load would show as slowness only. A failed library is tried again at the next
  document, and a read made without it is shown but not kept in the read cache (it has the same stamp, and less in it). The passes described further down are that ladder's.
- **Each line's own tolerance.** The lines of one page are not all read alike: most at
  tolerance 0, a row in another build of a font at ±1 or ±2. So every line says how it was read
  (`tol`, `quant`: through the page's palette map, `union`: with a pool of sets), and that is what
  its boxes carry. The page's `pass` is the weakest of its lines, and speaks only for a line
  that does not say it: a read of the full ladder, whose lines are all of one pass. The
  status line counts by it, over all pages (`OCRLineBoxes.summary`): `54 lines, 50 byte-clean, 3
  within ±2, 1 unread (□)`. Byte-clean are the lines read at tolerance 0 and no others. Before, the
  last page's pass spoke for the whole document, and a tolerant page before an exact last
  one was called byte-clean. A font counts as proven at the tolerance of the certified line
  that proves it, and at a looser one; not at a stricter one. And the producer's law of a set is
  learned from the lines of its lowest tolerance only (`lawInputs`).
- **Text in other inks.** A line read through another pen than black names its pens
  (`box.ocr.inks`, `r,g,b` each), and each letter in one carries its ink, so gray, blue and
  black words of one line are boxes in their own colours. Its pixels are not the bytes black ink
  gives: the read names each with the black-ink values it may stand for (`moved`), and the
  pixel view holds them to that. A certified gray line is exact there like a black one. On an
  open line in another pen no stretch between bars is trusted: a pen is proven by certified
  letters, and without them garbage can fit (two such stretches on the 40 pages looked at, each with
  25 pixels off). Names are not tested by their pixels beside such a line (*The hypothesis seam*).
- **Paper and ink only.** The reader is made for pages of paper and ink; a
  photograph sent the colour step (on the main thread) and every pass of the
  reader through the whole page — a phone photo of a letter (5032 × 3355)
  froze the page for 152 s and read nothing. Before anything else a page is
  judged (`page-kind.js`, `OCRPageKind`, DOM-free and tested): on a
  nearest-neighbour copy of at most 600 px, the pixels as the reader would see
  them, the share near the page's own paper level and the share of dark ink.
  The usual minimum is 30% paper and 78% paper plus ink. Solid black bars
  can cover more than 70% of a page, leaving legible headers and footers.
  The reader also accepts a sample with at least 25% white and at least
  95% black or white at the endpoints of the gray scale.
  Measured on 345 pages of the project's documents (scans and
  renders, text and redaction bars): paper 0.365–1.00 — 0.365 on a page
  two-thirds black with bars — and paper + ink 0.823–1.00, every one read;
  on two photographs and six wallpapers paper + ink was at most 0.75 or the
  paper at most 0.26, none read. The automatic read and *Read all pages*
  pass such a page over (kept in the stored read as a page with nothing on
  it) and the status line says so, with its shares; *Read this page* reads
  it anyway. The pixel view leaves it alone too. (Every page of the
  project's own documents is 816 px wide, but a 300-dpi scan from elsewhere
  is 2550: the shares are what decides, not the width.)
- **Off the main thread.** The engine is synchronous JavaScript that yields
  only between bands, and a page in a face the sets do not carry runs the
  whole tolerance ladder — tens of seconds with the full bundle. The adapter
  therefore builds the page buffer (canvas → gray, colour whitening — that
  part needs the DOM) and posts it to a dedicated Worker, `ocr-worker.js` —
  the page as `BlindOCR.whitenColored` made it. This includes the palette
  map (`rgbQuant`), the bounds of dense multicolour graphics (`graphics`),
  the colour law's acceptance band (`bandLo`/`bandHi`), the `converted` and
  `whitened` maps, the lost ink (`lost`) and the page's own colours (below). Until 2026-10-11 only `gray`
  and `converted` crossed, so the app read coloured text more strictly than
  the engine does: an e-mail page's blue links were 47 □ in the browser and
  0 with the band (recto-eval's 12 colour pages: 203 □ against 114), and a
  colour photo's residue came back as rows of `llll'□□□`. The worker
  imports the same engine scripts the page loaded (their content-hashed
  URLs, read off the page's `<script>` tags, so it can never run a stale
  copy), loads the glyph library once (`assetURL`, made absolute — a worker
  resolves relative URLs against its own script), and
  returns the **slim** result (`ocr-result.js`) — the shape the read cache
  stores, replayed through the same `ocrAddBoxes`. Zooming, page
  changes and editing stay live while a read runs. The main thread loads the
  glyph sets only for the pixel view, or to read inline in a browser without
  Workers (the fallback, same results). **Stop** cancels between bands: the
  page in progress is abandoned (no boxes for it), earlier pages keep theirs.
  A page still being prepared when Stop is pressed never goes to the worker
  (the worker takes a `cancel` only for the read in flight); a page that does
  not reach its next band within `OCR_CANCEL_GRACE_MS` (3 s — a dark page
  yields only every sixth band) ends with its worker. Loading another document
  ends the worker at once before its own auto read starts.
- Input pixels are `Doc.pageImageURL(n)` — the core document service's
  lossless page rasters, the very images the viewer displays,
  so OCR coordinates line up with the page by construction. The URL is asked
  for each time a page is read, never stored: the service keeps a small LRU
  and revokes evicted URLs. Coordinates scale from the raster into the page's
  own pixel space (`Doc.pageSize(n)`: 816 × 1056 for a Letter scan, 816 × 1344
  for a Legal one), asked for each page a read makes; a replay takes the shown
  page's for every page whose raster is the shown page's size and asks for the
  rest (a uniform document asks nothing). Every page used to take the shown
  page's, and a Legal page read beside a Letter one had its boxes squeezed.
- **Indexed colour.** On a colour raster with white paper and at most 256
  colours, the reader finds the nearest RGB sample before rounding to gray.
  The pixel view uses the same map. For a saturated primary ink with many
  repeated shades, the darkest sample can lie inside a palette bin. The reader
  uses the primary endpoint to compute the coverage ranges. A pale gray edge
  can use the colour range only beside the stroke that produced it, and only
  that edge is judged over the whole palette: a pixel that carries colour is
  judged among the colours alone, or links lose letters at their palest pixels.
  A palette may hold no neutral entry for a grey and store black ink as a tinted
  one, (39, 45, 42): an entry that is the nearest there is to a neutral grey, up
  to 8 levels from it (7 is the most seen), is black ink and starts no coloured
  shape. Before (2026-12-27), a letter lost such pixels to the colour clean-up and
  was left unread: 2,180 marks on the 69 pages of EFTA00173953, 1,603 since.
- **Quote bars, signs at a bar, wiped colour** (synced 2026-12-28). The gray bar a mail
  program draws beside one or two quoted lines is taken off the page before it is read;
  it left a □ on each line. A sign in plain sight at a redaction bar (the `>` of an
  address) is read or marked □, no longer passed over as the rest of a hidden letter.
  Coloured ink the clean-up takes off right beside a line counts against that line, so
  it is not called clean without its coloured word.
- **The page's own colours** (since 2026-12-28). `whitenColored` hands the engine the
  pixels as they are on the page (`rgb`), the inks found in them (`pens`, `penAt`) and
  where the browser's missing-picture icon stands (`pictures`); the worker gets all
  four. The colours go along only for a page of at most 256 colours. There a coloured
  link can have a pixel one level off, which the producer's palette step made: the
  engine redraws the line through that step, and a pixel that comes out exactly as on
  the page is explained (tol0's `docs/LAWS.md` §4 and §16). On 39 pages of e-mail 17
  more lines are certified at tolerance 0 and none is lost, for 3 % more CPU time.
  A line that needed this names its pixels: `moved`, x, y, lo, hi for each, `lo` to `hi` being the
  gray values it may stand for. The slim read keeps them, and `ocrAddBoxes` tells the
  pixel view (`ocrMovedPixels`), or a certified line would show red there.
- **An account of all ink** (synced 2026-12-29). The clean-up used to drop some typed text
  with not a word: rows of dashes or stars (`---------- Forwarded message ----------`),
  underscores that join to one stroke (`Dated: ________`), a sign it took for a line's
  crumb. Such rows are read now. And the last step of every page holds all its ink against
  the finished lines: what no letter, block, drawn line or bar's edge explains opens the
  line it belongs to (it counts in `residual`) or becomes an open row without a baseline,
  so a photograph or a logo is one too. No letter changes by it. It needs the page as it is
  shown: a page of more than 256 colours has no `rgb` for the reader, so `whitenColored`'s
  `shown` goes to the worker as well, and without it the account does not run on such a
  page. An open row more than twice as tall as the page's lines has no say in how tall a
  line is (`box-rules.js`), or a photograph would make a redaction bar "shorter than a
  line". What still goes without a word is in tol0's `docs/LAWS.md` §18.
- **Ink at a bar.** Beside a bar there is often ink that is no letter of the text: the edge of a hidden
  letter, or a sign cut so far that several letters fit what shows. The line can be certified all the same, and it
  says so: `box.ocr.frags` has the places, the status line counts such lines (`1 with unread ink at a bar`), and the
  pixel view names the places for the selected box. Where a letter was found and refused because another fits as well,
  `box.ocr.tips` has the columns in which it shows. The refiner takes them: the hidden text reaches out to there.
- **Letters that are not proven.** Where a bar covers nearly all of a letter, fewer than
  three of its pixels are open. The engine keeps such a reading, because no other letter
  in the pool fits, and marks it `unproven`: in a font it was not given, another letter
  may fit as well. The mark travels on the read's entries and on `baseCharPositions`.
  The letter stays in the text, and nothing is measured from it. It gives no pen to the
  pixel test (the other side of the bar still places the text; `widthUnproven` says that
  a width is not shown by it), ends a stretch when a line is laid again (`hvLine`), and
  does not count for the producer's law, kerning, the bar's face, or whether a line
  proves its font. What the bar's edge does then is the refiner's
  (`guide/plugins/redaction-refiner/README.md`).
- **Selecting fonts on each page.** Auto OCR looks for whole glyphs before
  trying the full font list on indexed pages and some grayscale pages. A gap
  at gray levels 127 and 128 between levels 126 and 129 suggests the linear
  renderer. The reader checks two-by-two patches to find possible locations,
  then verifies every ink sample. Grayscale pages need matching glyphs at
  multiple sizes across several lines, all using the same blend law. Weak
  evidence or low coverage sends the page through the usual passes. A caller
  supplying its own `passes` skips font selection. A set of dashes and quotes
  alone (`tnrsymlin942`: the real Times a Word export embeds beside substituted
  letters) comes with the letters of its size and law; a dash has too few samples
  to be found by itself.
- **Printed forms.** A heading can mix small capitals and full-size initials.
  A filled field can sit a row or two above or below the printed label. If
  the normal scan misses an isolated field, the reader checks the nearby
  baselines. It accepts a separate value only when at least three glyphs in
  a distinct font set explain the whole field at zero tolerance.
- A nearly complete grayscale page with an occasional unread character gets
  one more try at ±1 with the same fonts. The reader uses that result only
  if every line is clean at ±1 and the glyph count holds or increases. The
  status line counts its lines as `within ±1`.
- The usual passes escalate from byte-exact matching (plain
  → palette-quantized → same-size mixed-font union pools), per-pixel
  tolerances only after that. The winning pass is
  reused as the first try on the next page.
- Per-glyph measured ¼-px pens go into `baseCharPositions`, so the SVG
  overlay reproduces the original character placement; the box `y/h` are
  chosen so `computeBaseline()` returns the *measured* baseline exactly.
- Which boxes a read makes is `line-boxes.js` (`OCRLineBoxes`), DOM-free like
  `box-rules.js`: the page loads it before `ocr-tool.js`, node imports the same
  file (`tests/plugins/ocr_tool/line-boxes.test.mjs`, and the evaluation
  harness below). `pageBoxes(page, slimRead, pass, { sx, sy })` returns plain
  specs in the order `ocrAddBoxes` adds them — `{ data, ocr?, ink? }`, `data`
  what `new UnifiedTextBox(data)` takes — and `lawInputs`, `readIsWeak`,
  `dominantTypography` answer the adapter's other questions of a read.
  `ocrAddBoxes` only makes the boxes and starts the law learning.
- **Underline, colour and face** (since 2026-10-10). A box carries one
  underline, one colour and one face, so a line is split where any of them
  changes, as it is at a bar (a blue underlined link inside a black
  sentence: three boxes; a bold label and its regular value — "Subject:" |
  "Vacation 4.18.11 …" — two). Each is a WORD's, its glyphs' majority, and a
  line splits between words only (inside a word two glyphs can share an
  anti-aliased pixel). A word drawn by a set with no face of its own (the
  bullet sets) takes its neighbour's. The underline
  is a rule the read found — `detectObjects`' thin `'rule'` objects, which the
  slim read keeps since cache version 4; one under a single short word,
  shorter than the 40-px run rule, since the engine sync of 2026-10-11
  (`will □not` read `will not`) — starting below the baseline row and
  no deeper than the line's descent, under the glyph's middle
  (`underlinedEntries`). Not the glyphs' own feet: a run of bottom strokes
  along the baseline row (`ZzZE` in base64, the serifs of "Summary") is a rule
  to `detectObjects` one row up; not a separator that runs on more than an em
  past the line's text (a heading's rule across the column); not a slice of a
  redaction box (the engine types a bar's thin rows `'rule'` too). The rule
  rides on the box (`box.ocr.underline`): an unedited read line draws no
  underline in the pixel view (the page's rule is there, masked from every
  verdict — a rectangle only approximates its anti-aliased ends), an edited
  one draws it at the rule's rows (Calibri's own underline sits a row higher
  than the memo's three-row rule). The colour is the glyph's ink: the colour law
  reads coloured text as coverage through its pen (`Engine.colourInk`), so
  right after a read, on the main thread where the raster is, `inkColours`
  gives every glyph whose dark pixels the law converted the colour of its
  most covered pixel, a run of glyphs on one pen's ramp the run's darkest —
  stamped on the entry as `ink` (the slim read keeps it; black glyphs carry
  none). An uncertified line keeps the reader's orange instead. Measured
  (recto-eval, full tier): underline 0 → 23 of 23 synthetic words, none where
  the page has none; colour on every certified coloured line (the rest of the
  colour page's lines are not certified — the colour law's reading, an engine
  question); every segment as read is still the page, and the startup
  document's boxes are unchanged (its one rule is a separator).
- **Paragraphs** (`OCRLineBoxes.paragraphs(boxes, { page, w })`, since
  2026-10-10; nothing in the page calls it yet — a Frame text made from a
  read paragraph would): a page's read lines as a word processor set them —
  lines, alignment, left / first-line / right indents, leading, space before,
  list items. A line joins the paragraph above when it is in the same size
  and face, at the paragraph's leading, and the line above was full (word
  wrap: the next line's first word would not have fitted after it — the
  column's right is where long lines agree, on a ragged page the margin
  mirroring the left one), or centred or right-set the same way, or the two
  are an indented block. A two-line paragraph whose gap is the page's gap
  between paragraphs is two. Justified lines end at the margin and are spaced
  wider than the paragraph's last line. A list marker before a tab-wide gap
  starts an item (its indents hang). The leading is pooled over the page's
  paragraphs of a size and, within a measurement's ±1 px, taken as Word's
  single, 1½ or double spacing for these faces (1.15 × size). Measured
  (recto-eval, 115 synthetic paragraphs): paragraphs 114, alignment, indents
  and leading 117 of 117. The one miss is a known limit: lines broken inside
  a paragraph (Shift+Enter, an address block) look like paragraph ends — an
  e-mail's header lines are set the same way and are paragraphs.
- Line font/bold/italic/size come from the winning glyph set
  (`timesbd16` → Times New Roman bold 12 pt, `cour13` → Courier New 9.75 pt).
- Lines that are not certified render in orange (`box.color` override); unreadable
  bands become red `□` marker boxes, but for a row that is nothing but a bar's leftover
  (`fragOnly`): it has no text, and gets no box. `box.ocr = {clean, tol, quant, union,
  inks?, font, baseline, fails}`, all of the box's own line, rides on every box for downstream tooling —
  `trusted` marks a certified line whose letterforms are evidence of the
  face — one letter or figure at ±2 or better (`To: "`, byte-exact in times16),
  three on a looser rung (a row of dots certifies in any face at ±10). A line of
  marks alone — the `>` or `:` a redaction bar leaves of its line — is trusted
  where the page backs it: certified at ±2 or better in a set that a line with
  letters proved on the same page at that tolerance or a stricter one, and never for dots and quotes. On a line that
  is not certified each stretch between two bars is judged for itself: three
  letters at ±2 or better in such a set, none unread among them and no ink of the
  line left over, is trusted, unless the line is in another ink. An unread mark that opens its line with two spaces'
  room behind it is a list's bullet (`box.ocr.bullet`) and says nothing against
  the text after it. A detected
  redaction box carries `box.ink = { x0, x1 }`, the black ink's own extent in
  viewBox px, kept apart from `x`/`w` which a refiner moves: the hidden text
  can start no earlier and end no later.
- Detected redaction rectangles become `redaction` boxes — when `box-rules.js`
  (`OCRBoxRules`, DOM-free, tested in `tests/plugins/ocr_tool/box-rules.test.mjs`)
  lets them. The engine's `detectObjects` types by height alone (≤ 4 rows a
  rule, taller a box), so a grey table cell, a logo's plate, a thick rule, a
  photograph or a page border arrive with the redactions. First, bars that
  touch across a separator arrive twice — the rows the separator's ink
  bridges make one run across two or three bars, the other rows make each
  bar on its own — so a box containing other boxes on its rows is replaced
  by what it covers beyond them (`deoverlap`: the first bar of a `[bar]:[bar]:[bar]`
  line, 3 px of separator left out), and a bar the engine cut into slices
  — each shorter than a line, typed rule or box — is one box again
  (`restack`: slices whose rows touch and whose columns match within 3 px,
  over the columns they all share). The engine cut a bar so when a tall
  glyph was glued to its side (a `(` against a Calibri bar, 2026-10-11);
  its bar-body clip no longer takes such a glyph since the sync of that
  date, and `restack` stays for reads made before it. Then two rules sort
  the boxes, applied
  before the read is slimmed (the cache, payload version 3, holds only what
  stays): **black** — the interior, one pixel in from every
  side of the reader's half-open box `[x0, x1) × [y0, y1)`, is ≥ 90 % ≤ 48/255
  (a box too thin to have an interior keeps the reader's word); and **where the text is** — on a page with ≥ 8 distinct
  text rows (unread bands count) the box either shares its rows with a line
  (a band overlaps ≥ 0.4 of its height) or stands on the text grid (a line
  within 0.6 × pitch above or below, and the box ≥ 0.6 × pitch tall — one
  line's bar or a block of lines); a box narrower than 40 px and taller than
  1.6 lines is a border or two bars' junction, never a name's bar. Where bars of
  neighbouring rows touch, the engine's box round one can take in white paper and a
  word beside it: a box that is not black is cut to the stretches that are solid from
  top to bottom, each a bar wide, three at most and together a third of the box
  (`solidParts`), and a tall box that is only two bars under each other is dropped
  (`unstacked`); the upper and the lower slice of one bar, cut apart at the taller bars
  beside it, are one box again (`rejoin`). A page
  with fewer rows keeps every black box but one shorter than 0.6 of its
  lines' median band (a thick rule under a heading and a few lines). Between
  the two, the box's **shape** (2026-11-10; asked of the whole box, before it is
  divided at the text, so the parts of a bar are not judged as strangers): with the engine loaded,
  `filter` asks `OCREngine.barShapes` (guarded) what each box is, and a
  black box whose shape is no bar's goes with the engine's reason —
  `sliver` (under 5 px wide), `page edge` (a band along the page's border,
  half its length or more), `dark shape` (its solid core reaches past every
  box, closes round letter-shaped holes or slides one way: a logo, a plate
  of white lettering, a bullet, a photograph) or `lone rule` (≤ 8 rows with
  no ink cut at its edges and none on its rows within 60 px: a form's thick
  rule, a footer line). A box the text shows at — ink cut at its top or
  bottom row, or on its rows beside it (`peek` or `beside` ≥ 3) — is a bar
  over small text however short, and the **shorter than a line** test
  passes it: EFTA01987274's 39 × 7 bar over an 8-pt name, on a page whose
  lines are 14 rows. Measured 2026-09-22: every real bar
  on the corpus and on EFTA00173953 overlaps a line by 0.47–0.84 of its
  height or lies 0–11 px from one and is 0.78–1.27 lines tall, so the rules
  drop nothing real there. `OCRTool.dropped(page)` lists what went (`why`,
  black fraction, overlap, gap, height in lines); the status line counts it.
  The survivors are snapped to their text lines via the guarded
  `utbConnectRedactionsToLines?.()` seam, and keep the face of that line (an
  OCR line's face is measured from the glyphs; the embedded layer's most used
  face is only for a bar on no line).

## Dependencies and seams

- **Requires `text_tool`** — boxes are `UnifiedTextBox`es rendered by
  `svg-renderer.js` (which defines the `ocr` type colors).
- **`embedded_text_viewer` is optional** — when present, its redaction
  line-connect treats `ocr` lines as text lines; when absent the call
  no-ops.
- The type-level seams in the baseline (`'embedded' || 'ocr'` filters in
  `unified-text-box.js` / `etv-fetch.js`, the `ocr` entries in the type color
  maps) are inert when this plugin is absent — same pattern as the
  `redaction` box type.
- No server side. Its data are static files inside its own folder (the
  glyph bundle, the shipped reads in `cache/`) and one IndexedDB database in
  the visitor's browser. Removing the plugin is just deleting
  `web/plugins/ocr_tool/` (the cache lives inside it), plus
  `tests/plugins/ocr_tool/`, this docs folder and its row in
  [`../README.md`](../README.md).

## The hypothesis seam (`hypothesis-view.js`)

`window.ocrTestHypothesis(box, name) → Promise<verdict | null>` for
`redaction_matching`: a candidate name is drawn where the refiner put a
redaction bar, the bar is composited over it (tol0 LAWS §8, bar last) and the
page bytes outside the bar's black body return `consistent`, `contradicted` or
`no-evidence` with the pixel counts (`open`, `edge`, `unexplained`), the pens
and the width fit. It reuses the pixel view's page info (the whitened page,
`detectObjects` with its edge model, the palette map) and set lookup, and the
engine's `hypothesis.js` (synced verbatim, certified in tol0 by
`test/hypothesis.test.js` and `tools/hypothesis-bench.mjs`). Nothing in it
identifies a sliver; it verifies a short list. Registered after
`pixel-view.js`; without `redaction_refiner` it returns `null`.

It returns `null` too beside a line in another ink ("the line is in another ink" in
`OCRHypothesisView.reasons`): a neighbour's `box.ocr.inks` names a pen that is not one of the
page's own (`page.pens`, the pens the colour step found, a dark blue link's for one; the two
looks may name one pen a level or two apart). The
test draws a name in black ink and does not know what the strip beside the bar may look like in
that pen: with a bar painted over a word of 34 such lines it contradicted the true word on 26
(2026-12-29). Widths are measured there as everywhere: they come from pens and
advances. Reading the strip through the line's pen brought the truth back on 31 of 33; that
is for the engine to learn.

Where the name sits and how its words are spaced come from the refiner's
verdict on the bar (`box.refineInfo`). The gap to each neighbour (`hvGap`) is
how far from the neighbour's ink the refiner put that edge: a space; two after
a sentence on a page that spaces its sentences so; none where a mark binds to
the name (`(`, `<`, a quote, the comma after it — the refiner's punctuation
rules, not a second copy of them); a fragment's missing letters and a space.
An edge at the bar's ink (the neighbour is not the name's — a label a tab stop
away) gives no pen at all: the name is placed from the other side, and with no
pen on either side the seam declines rather than draw the name a space after
the label and contradict it (four true names on the tab-stop pages, until
2026-10-11). The
space between the name's words (`hvRowSpace`) is the row's, the one the
refiner derived the bar with — from whichever side carries one: a side that
abuts a mark carries 0, which is not the row's. With neither (a bar between
two marks, or before the refiner has run) it is the face's own space under the
producer's law, the face loaded first (`pvSpaceAdv`, as typed text gets it),
and only without the face the reader's calibration. Until 2026-10-10 the
first side's space was taken even when it was that 0, and the gap was one
space whatever the refiner had found: measured on bars whose hidden text is
known (recto-eval's `match.*`: three synthetic pages made for the cases, and
the FBI summary's second release), a two-word name beside `( )` or quotes
measured one space short and fell out of the matcher's 0.3 px window (one
opening a line before a comma measured short too), and the true name after a
double-spaced sentence end with no word after the bar was contradicted (on
the summary page too). After:
the width seam 30 → 38 of 39 bars, the hypothesis seam 35 → 38 of 39, 16
units better, 0 worse.

The same file defines the **width seam** `window.ocrMeasureWidths(box,
strings) → Promise<{ widths: (number | null)[], face } | null>`: the strings
laid out in a reader's glyph set (`OCRRender.layoutLine`) with the row space
(`hvRowSpace` above), so a matcher measures candidates in the face that drew the
page rather than in the installed font file. Four things decide a width:

- **The set** (`hvNameSet`): that of the glyph beside the bar, while it has the bar's
  weight and slant; else the other neighbour's, else the page's own set for the bar's
  style. The connect step gives a bar after a bold label ("From:") the style of the
  value, not of the label (`embedded_text_viewer`, `valueFaceFor`).
- **The producer's law** (`hvLaw`): advances as the PDF rounds them and the face's
  kern pairs where the producer kerned. A law says *not kerned* both where the
  page's pairs stand plain and where it had nothing to go by — a tie goes to "not
  kerned" in the engine — and the readings it compared tell the two apart
  (`hvKernEvidence`). Without evidence of its own the family's other laws decide, on
  the page and else in the document (a bold "To:" is enough); with none at all the
  text is kerned, as these producers nearly always do: a page with no pair to show is
  the one whose pairs stand under its bars.
- **Kerning at the spaces** (`hvKerning`): the old Windows faces kern with the space
  too (Times " A" −0.88 px at 16 px, "P " −0.59), and a producer that shapes whole
  lines applies it. The page's open word gaps say whether this one did
  (`hvKernsSpaces`). It counts inside the string and between the string and its
  neighbours, whose pairs depend on the string's first and last letter; not across a
  change of face, which is a change of run.
- **The plain advances** until a law is known, and for a set the page certified
  nothing in.

Widths come back in viewBox px, the pairs across the gaps included; a string with a
glyph the set lacks is `null`; the call is `null` when the row has no reader line or
no set is loaded. `redaction_matching` takes these over its HarfBuzz widths when
offered. The hypothesis seam draws its name by the same set, law and kerning.

### The producer's rule, and a bar as a hole in its line

That is how a text is measured where nothing more is known. On a page laid in whole
lines far more is: `engine/producer-rule.js` (`OCRProducerRule`, no DOM; part of the
engine, developed in tol0 and synced since 2026-12-20; the page loads it, the tests
and `../recto-eval` load the same file) holds how the producer of the
corpus's e-mail pages arrived at its pens, found by laying 1,341 pages tol0 reads
perfectly again from their text (`../recto-eval`, `recreate.mjs`, 2026-12-19):

- the **layout** is exact: the font's advances and kern pairs in font units, pairs
  with a space included;
- the **pen** moves by the PDF's whole-number widths (1/1000 em) and is put back at
  the exact place at every kerned pair;
- a new **run** — a link (an address, a URL), the text after one, another face — is
  a box of its own: it starts where the run before it started plus that run's exact
  width, to 1/64 px.

So the rounding of the widths adds up only between two such places (the *drift*,
pen less exact: a few hundredths of a pixel). It is what a browser printing to PDF
does — layout in 1/64 px, a new text position wherever a glyph does not stand where
the widths put it; the files name no producer, and the rule is held by the pages
alone. One run with rounded pairs, as `layoutLine` lays a text, brings 92.5 % of the
stretches back at their pens and 43 % of the pages whole; this rule 98.7 % and 92 %.

Two more rules are for a producer whose **pen is not rounded at all** — a word
processor that writes every glyph where its layout has it (the reader's "linear"
sets): `exact`, the font's advances as they are, and `kerned`, with every kern
pair. And a **justified line** has a space of its own: every space of the line is
as wide as every other, and nothing else about the line changes. So such a line
comes back with one start *and one space* (`OCRProducerRule.back`, `spaceFit`:
what one count of spaces leaves the start against another bounds the space, and
the spaces that lay a line are one interval), looked for in a stretch of four
words and more, between 0.6 and 4 times the face's space. That is what the files
say too: a Word document typed again and saved as PDF, read from its content
stream, gives each space of a justified line the same whole number of 1/600 in,
and one more to some of them, spread evenly — a sixth of a pixel here, below what
a page shows.

With these, and the rule each page votes for: 99.5 % of the stretches and 95.4 %
of the pages whole (2026-12-20; Times 95.7 % of 1,009 pages, Courier 96.5 %,
Arial 97 %). The eight pages set with an unrounded pen, of which none came back,
give 93.5 % of their stretches and three pages whole; 59 stretches on 22 pages
come back by a space of their own. Twelve pages vote for an unrounded pen, seven
of them Times e-mails that had passed for `links`.

A page gets the rule that brings most of its stretches back (`hvPageRule`,
`OCRProducerRule.choose`: `plain`, `words`, `rounded`, `pairs`, `links`, `exact`,
`kerned`; a tie goes to the richest, for a typewriter face a link's edges come
last — plain-text mails have addresses and no links — and an unrounded pen must
lay more to win). The vote counts the stretches laid with the face's space; those
laid by a space of their own only part a tie, for such a space takes up what a
wrong rule's rounding adds along a line. Asked of a stretch it has not seen, the
vote is right for 99.4 % (92.5 % as one run). A page whose lines do not hold
together — of its stretches of three words and more, four in five must, either
way — has no rule, and everything below falls back to the word alone and the
width above.

With a rule, a text is not measured by a width at all (`hvHole`,
`OCRProducerRule.hole`). What stands under a bar is part of the run its neighbours
are in: the pen runs ahead of the exact layout by the rounding since the last
kerned pair, the text's own pairs and a link's edges put it back, and the letters
after the bar stand where that leaves them. So each string is laid into the line,
between the stretch that ends with the left neighbour and the one that starts with
the right one (`hvLine` puts a read line together again from its boxes: `ocr.at` is
where a box starts in its line, `ocr.afterBar` that a bar stands before it), and it
fits when **one start puts every visible letter of both sides on its pen**. For
each string that gives an `offset` — how much too wide it is for the hole — and a
`slack`, what the two sides leave open with it; it fits where |offset| ≤ slack.
`ocrMeasureWidths` then returns the bar's own width and, added to it, how far the
string is from fitting on the scale of the bar's tolerance (`refineInfo.slack`), so
a matcher that compares widths needs no change; `rule`, `offsets` and `slacks` are
there for one that wants them. Not for a bar moved since it was refined, an edge
that is not a pen (the black's, or a word the bar partly covers), or neighbours of
two lines.

For a file Word saved on a printer grid, `lineLimit` gives the full limit in view
pixels. Each width is the bar width plus the signed displacement of the furthest visible
letter, leaving out the few the reader may have put a step aside. The matcher compares this
displacement directly, with no extra rounding. `loose` says that the limit is twice as wide
because most open lines of the document do not come back.

**How many spaces stand beside the text is asked of each text**, where the page
leaves it open (`hvReadings`). The refiner settles it once for the bar, by rules
of thumb and the black, and where it had to guess its verdict is not exact. Here
each string is laid every way, the refiner's own first, and fits where one of
them does (`readings`; `reads` says by which, where not by the first):

- a word the bar may hide the rest of (`fragment`): with that rest and a space
  before the string — or with the neighbour as a whole word the list does not
  know;
- a dash, a stroke or an ampersand that touches the bar: set tight, or spaced;
- a full stop on a page that puts two spaces after a sentence: two, or one;
- a second space the black asked for after the text: that, or a comma the black
  swallowed, which is as wide as a space.

So a bar the refiner could only call a guess is judged by the letters on both
sides all the same; a matcher may hold it to the pens.

**On a justified line** the string is laid with spaces of no width, and it fits
when one start and one space put both sides on their pens (`cand.free`,
`justified` in the result): the string's own spaces count like the visible ones,
so a name of two words and one as wide in one word are told apart by a whole
space. The refiner's measured row space, or a left side that only a space of its
own lays, says the line is such a one; the two sides must then show three spaces
between them, and each side that has one must be laid by some space.

The **anchor seam** `window.ocrWordPens(span, x0, x1) → { x0, x1, slack, set } | null`
gives a word's true start and end. The producer laid its glyphs from one start, and
every snapped pen leaves a ¼-px interval for that start; it lies where they all
overlap, `slack` is half of what remains. A lone `<` before an address says little
alone (⅛ px), so with a rule every glyph of the word's stretch speaks for it: the
words before it over their spaces, and a bold label before a regular value. A
stretch after a bar goes on in a run that began under the bar, in a state not known
here; the nearest that lays it is taken. `null` without a law, for a word of two
sets, and where no start lays every glyph. It needs the read alone, no glyph sets:
`redaction_refiner` asks before any are loaded, and again on `producer:learned`.

The **start seam** `window.ocrStartColumn(box, reach) → { x, slack, lines } | null`
is for a bar that opens its line and so has no word before it. Lines set from one
margin start at ONE place, a float the page shows snapped line by line; each line's
first stretch says where it may start, and where many agree the place is known far
better than any pen (0.004 px wide in the median). The bar's black says where to
look: from ¾ px before it to `reach` inside it, the redactor's padding. Three lines
must hold the place, no other place in reach may be held by half as many, and the
line above the bar's or the one below must be one of them — a line with a start of
its own, a label set flush right beside quotes indented 5 px apart, is next to no
line of the place it would be given. A line that opens with a bar shows no start: the
next one is asked in its stead. On a page without a rule whose words stand loose
(`loosePens`, below) a line's start is its first pen, half a step either way. Asked of 23,727 lines with their black
0.25–2.5 px before them and a reach of 4 px, a start is named for 74.5 %, and it is
the line's own to 0.03 px for 99.98 % of those. The refiner makes it the bar's left
edge (`kind: 'column'`), and `hvHole` lays the string from there.

Measured 2026-12-19 on bars painted over open, certified text of real pages
(`../recto-eval`, `bars.mjs`; 5,993 bars on 1,481 pages in four samples), against
the release before it. Misses of three samples were looked at bar by bar to find
these rules; the largest, 2,440 bars, never was, and shows the same (a text that
is not the hidden one fits 4.0 % of the time where 6.3 % did, the right one 99.2 %):

- **Laid into their line** (4,011 bars): the right text fits with no allowance at
  all on 99.3 % (95.6 % as a width against the anchors), with the matcher's 0.05 px
  on 99.8 %. A smaller allowance was tried and is not worth it: at 0.03 px as many
  other texts fit, and three right ones in 774 are lost. What still misses, misses
  by a space (a dash taken for a hyphen, two spaces after a sentence), not by a hair.
- **Bars that open their line** (444 with the lines' start): both edges exact where
  one was the black's; another text fits 2.2 % of the time, where 19–28 % did, and
  the right one fits on 99.8 %. The two sides leave 0.016 px open in the median
  (0.050 px between two words).
- **All measured bars**: both edges exact on 69 % (61 %); a text that is not the
  hidden one fits 3.9 % of the time (6.6 %), the right one 99.2 % (99.0 %). Of
  names drawn at random behind the two-word bars, in Times another fits 1.13 % of
  the time: with 10, 100 and 1,000 names on a list, only the right one fits for
  90 %, 41 % and 8 %.

Measured again 2026-12-20 on the same 5,993 bars, with the spaces asked of each
text, the justified line and the unrounded pen (runs `g-*` against `j-*`):

- **The right text fits** 99.5 % of the measured bars (99.2 %): 27 misses where 45
  were. On the sample never looked at bar by bar 99.55 % (99.24 %).
- **Laid into their line**: 4,107 bars (4,011), the right text fits 99.9 %. Of
  them 58 are bars the refiner could only call a guess — a second space, the
  rest of a word — and every right text among them fits: 12 by the refiner's own
  reading, 25 with a comma for the second space, 13 with the neighbour as a
  whole word, 5 with a dash spaced. 14 stand in a justified line: all fit, and
  another text 1.2 % of the time.
- **A text that is not the hidden one** fits as often as before (5.20 % of the
  time over all measured bars, 5.23 %; between two pens 2.4 %): what was gained
  is right texts that were lost, not sharper widths.

The width's limit is not this code's: in Times New Roman every letter is a multiple
of 1/18 em to a font unit or two, so the widths of names fall into groups 0.9 px
apart, and what tells two names of one group apart is a few hundredths of a pixel —
which the ¼-px lattice gives only where both sides are long.

**The font build is not a cause.** Times New Roman 2.82, 3.00, 5.20, 6.87 and
7.11 lay every one of those pages alike (`recreate.mjs --fonts`): their
advances and kern values agree for this text, the newer builds' GPOS kerning
repeats the old `kern` table, and their fi / fl / ff ligatures are discretionary
— none of 2,358 such places on the pages is drawn as one.

### What laying the page again teaches

The method behind all of the above: a page that is read letter for letter is laid
again from its text, and every place where a letter does not come back on its pen
is a fact about the producer that the picture still holds — or a fault of ours.
A raster keeps a pen to ¼ px; a line of sixty letters laid from one start keeps
that start to a few hundredths, and a page of fifty lines keeps the margin to a
few thousandths. What one glyph lost, the page as a whole still has. Three things
came of it that no look at a single bar would have shown:

- **A page laid unkerned by a tie.** Where the only kerned pairs of a page stood
  under its bars the law had nothing to go by, said "not kerned", and every string
  was 1.4 px off — the bars with the most to hide measured worst. It showed as
  pages that came back whole under `plain` whose family was kerned elsewhere.
- **The pen goes back to the exact place, unrounded**, and a run starts on 1/64 px.
  Rounding the place the pen goes back to looks right in Times and loses one Arial
  stretch in twenty (94.5 → 99.7 % back).
- **A line's start is shared.** Lines that would not come back alone came back
  once their start was the one their neighbours agree on.

Asked of the pages and **not held**, so nobody asks again:

- *The pen goes back after a link that a space follows.* Fewer stretches come back
  (51 of 61 against 58).
- *Float32 noise in the reader's snap* explains the last misses. No cluster at the
  snap's edges.
- *The 1/64-px grid is rounded up, not to the nearest.* The same pages at 16 px;
  the pages cannot tell.
- *Addresses stand 1/64 px off.* One address repeated on some 600 header lines: a
  mean of interval midpoints weighs what repeats. Count stretches that come back,
  each text once.
- *An exact half step may round either way.* It must round one way whatever order
  the sums were made in (`TIE`), or two paths through the same rule differ in one
  case in a thousand.
- *A smaller allowance (0.03 px) sorts better.* See above.
- *A line that comes back by a space of its own counts for a rule like any other.*
  A free space takes up the rounding a wrong rule adds along a line: counted so,
  14 of 1,341 pages were given a rule that lays fewer of their lines with the
  face's space. Such lines only part a tie.
- *Word 365 rounds each advance to 1/600 in.* Said here on 2026-12-20 from one
  export at 12 pt, and wrong. Read on Windows the same day from Word's exports
  of probe documents (`../recto-eval/probes/word/FINDINGS.md`): Word lays a line
  twice. The reference layout is exact. The device layout is in whole units of
  1/600 in, where each glyph has the width **Windows gives it at the size
  written** (DirectWrite's GDI-compatible natural advance: Arial `m` at 12 pt is
  84 units, its advance 83.3; and 10 pt is written as 9.96), and follows the
  reference lazily: a glyph moves one unit only when its end would stand more
  than 1½ units off, and every 1024 units the two meet again. A justified
  line's slack is shared on a grid of 1/4096 pt, and mode 15 takes one more
  word where the spaces need shrink by no more than a quarter. As pure
  functions in `../tol0/engine/word-layout.mjs` (optional, nothing here loads
  it): every advance and every line break of Word's exports of the probes, and
  of a set made after the rules were fixed (78,620 of 78,620 advances, 360 of
  360 paragraphs) — checked again on Linux.
- *The corpus's Word-like pages are Word 365's.* They are not: laid by that
  model, 22 of the 128 stretches on the eight pages of the linear sets come
  back, 90 with the font's exact advances (and 122 with a line's own space).
  Another producer, or another Word; no setting of Word 365 gives the
  affidavit's `m` of 0.773 em either.

- *The corpus's Word-like pages follow Word's mechanism with other widths.* The
  eight pages of the linear sets do not: they are laid exactly (99.6 % of their
  long words alone, to the lattice), and every device layout is worse.

**The affidavit does** (solved 2026-12-22, `../recto-eval/probes/word/PRINTED.md`):
Word at 1200 dpi with Windows' classic widths, written by Adobe's Distiller with
a two-byte font, on a page shown 1.0001 times its size; 205 of its 223 lines
come back letter for letter. Tried the day before with the same widths but
without Distiller's spacing, 3 of the first page's 29 did at best, and these notes
called the page "exported more than once". What was seen then is true and is what a printer's grid looks
like from here: 81 to 91 % of a page's long words within ⅛ px of the font's own
advances, all within ¼.

So a page without a rule is asked a second question. Where the `word_source`
plugin is installed and knows the page's writer, `ocrMeasureWidths` has it lay the
bar's line again with each text (`hvPrinterHole` → `WordSource.fitBar`), blanks,
stretched lines and all, and gives the answer in the same form as a browser
page's: `rule` (the writer in words), `offsets`, `slacks`, `readings`. The line is
asked first whether that writer's rule holds for it, and where it does not, the
widths are added up as before. On open lines with two known words hidden the
words fit on 97.6 % of the lines that pass, and 0.64 % of names do; by widths to
½ px 98.3 % and 1.06 %. Where the line cannot be laid, a matcher allows ±½ px
instead of ±0.3. Together, on 146 bars painted between two readable words of such
pages, the text under the bar is among the fits for 138 instead of 122, with as
many other texts beside it (1.15 % for 1.18 %); 1,562 bars on ordinary pages
come out as before, every one.

`hvPageRule(page).loosePens()` still says of a page without a rule how its long
words stand (within ⅛ and within ¼ px), and `ocrMeasureWidths` passes it on as
`loosePens` where the line could not be laid either way, for a matcher to say.

Two rules for measuring: no edit to the sources while a replay runs (the result is
of neither version), and a rule found by looking at misses is confirmed on a sample
nobody looked at.

**A bar with letters on one side only** has one point, and a width needs two. On a
page whose writer is known the paragraph can give the other (2026-12-22): a line
of a justified paragraph is filled up to its edge, so for a bar at its end the
stretch of the visible blanks says how wide the hidden text is; a bar that opens a
line starts where the paragraph's lines do. That takes a paragraph of several
lines and other lines that bear it out. `ocrMeasureWidths` then returns
`far: 'left' | 'right'`, the side the paragraph stands in for, and otherwise
`open`, why nothing does: `page` (no known writer), `ragged`, `last`, `short`, `tab`,
`unproven`, `layout` (all from `WordSource.fitBar`) or `black` (another bar beyond, or letters
of the hidden text past the ink: the line does not end with this bar).
Even between two read words, `open: 'tab'` means a gap rules out at least
one anchor. `openSide` identifies the affected side (`left`, `right` or
`both`). The pixel test ignores those pens too.

Painted over open text on 46 pages with justified paragraphs, 200 bars at line
ends: 76 are measured this way, the hidden text fits 73 of them, and so do 1.2 %
of other texts. The three misses are two words whose slant was guessed wrong (italic for
upright, upright for italic) and a line with two spaces typed in the middle of a
sentence. The 103 bars left open fit
their text always, and 9 to 71 % of all others: they say little, and the panel calls
such a width unknown.

The same test found a bar at a comma that opens a justified line laid with the
face's own space instead of the line's: every text up to 37 px off. Under a rule
that rounds nothing the letters behind the bar now say whether the line is
stretched (16 of 16 such bars fit; two did not before).

**Open** (`../recto-eval`, `IMPROVEMENTS.md` 21): a line set flush right
ends where its neighbours end.

### What kind of document is open (`document-type.js`)

How far a bar can be measured depends on what laid the page, and what it hides on
what the document is. `window.ocrDocumentType()` → `{ kind, by, browser }`, or null
while nothing is read:

- `kind`: `'mail'` (its first lines are a header: two labels of `From:`, `To:`,
  `Sent:`, `Subject:` … at the top), `'typed'` (a typewriter's face, every letter as
  wide as the next), `'word'` (a word processor's lines, by `document:source`),
  `'page'` (none of these), or null.
- `by`: the word processor in words, or null; `browser`: the lines are laid the way
  a browser prints a page.

It comes from the letters' places, not from what the file says about itself. For
faces of one width `ocrMeasureWidths` returns `pitch`, that width: such a bar says
how many letters a name has and nothing else.

## Measuring it: the evaluation harness

`../recto-eval`, a repository of its own beside Recto and tol0 (kept out
of Recto so this one stays small), scores what this plugin makes of a read —
letters and word spaces against tol0's checked transcripts, faces, styles,
sizes, underline, colour, paragraphs and redaction bars against synthetic pages
with known answers (laid out from specs, rendered by MuPDF at 96 dpi, embedded
as scans), confirmed hand labels and second releases of a redacted page (what
a bar hides, typed into it with the bar's formatting, against the release that
shows it), the embedded text layer as a second opinion, how redaction
matching measures a bar whose hidden text is known (the refined bar, the
width and hypothesis seams, asked about that text only: `match.*`) — and
whether the detected formatting **writes the page back**: every
certified segment drawn as read, re-laid under the law (`PixelView.relayout`),
and typed afresh from its formatting alone, each judged by the pixel view's own
diff. It runs this plugin's files headless (the engine, `line-boxes.js`,
`ocr-tool.js`, `pixel-view.js`, `hypothesis-view.js`, the redaction refiner,
text_tool's box model) and certifies that a node
read of the startup document is the browser's shipped read and the headless
pixel view the smoke test's verdict. Its skill (`.claude/skills/ocr-eval/SKILL.md`
there) is the loop: the top failure group, a measured counterfactual, the
change where it belongs, `node run.mjs --against latest`; its
`IMPROVEMENTS.md` is the worklist. Open there: coloured lines
the colour law leaves uncertified; the shipped Times New Roman, Courier New and
Segoe UI files are another build than the bundle's sets in a few characters
each (the report lists them).

### Typed text over the page: how close it comes (2026-10-18)

The question this answers: typed with text_tool's Artistic text over a line the page already
has — the line's face, style, size, its first pen and baseline, the text the reader read — how
close do the typed glyphs come to the page's? Two measurements, both with scratch scripts over
this repository and recto-eval (kept in the session, not committed):

- **MuPDF pixels, the whole corpus** — recto-eval's typed write-back (`wb.typed`, every
  certified segment of the full tier: 43 documents, 30,836 segments) laid three ways: kerning
  **as the page** (what text_tool does), **always on** (Affinity's default, and text_tool's
  before 2026-10-18 for a page nobody had read), **always off** (Word's default).
- **The browser's own text** — the app in headless Chrome: Artistic text made over every
  trusted OCR segment of 13 documents (up to their first three pages), every glyph's x as the browser
  laid it against the reader's pen, with text_tool's new defaults (kerning as the page, no
  ligatures) and the old ones (kerning and ligatures on); the same stories through the pixel
  view, started where the page's lattice lets the line start.

**Who kerns.** Every page Word made — the affidavit and the warrant (Times New Roman), the FBI
summary in both releases (Calibri), the eDiscovery memo, the palette pages — and every
synthetic page (set like Word) is set **without** pair kerning; the Times 16 px e-mail
printouts (the startup document's header, v3, email, big, the e-mails of 2010 and 2019) are
kerned. Courier and Nimbus Mono bodies have no kern pairs. 47 % of the segments hold a pair of
their face's kern table, so the choice decides them. **No producer used a ligature**: 0 of
30,836 read lines has an fi / fl ligature glyph.

| typed in MuPDF pixels (`wb.typed`) | as the page | always on | always off |
|---|---:|---:|---:|
| all 30,836 segments | **77.1 %** | 76.9 % | 46.4 % |
| FBI summary p2 (Calibri, Word) | **62.7 %** | 15.7 % | 62.7 % |
| FBI summary p2, second release | **15.2 %** | 4.3 % | 15.2 % |
| synthetic: 21 faces | **90.5 %** | 33.3 % | 90.5 % |
| synthetic: Calibri report / Verdana spacing | **50.0 / 75.0 %** | 12.5 / 25.0 % | 50.0 / 75.0 % |
| big (340 pages of kerned Times e-mail) | **84.1 %** | 84.1 % | 33.1 % |
| the 2019 e-mail (kerned) | **63.3 %** | 63.3 % | 43.3 % |

In the browser (HTML text, no pixel view), per document — lines whose every glyph lies within
½ px of the page's pen; lines whose glyphs inside each word do (the word gaps left out); lines
the pixel view then draws exactly; the median glyph error — new defaults / old:

| document | lines | ≤ ½ px | in-word ≤ ¼ px | pixels exact | median error, px |
|---|---:|---:|---:|---:|---:|
| startup p1–3 (kerned Times header, Courier body) | 191 | 191 / 191 | 190 / 190 | 190 / 190 | 0.06 / 0.06 |
| synthetic: 21 faces | 21 | 20 / 8 | 20 / 7 | 19 / 7 | 0.06 / 0.23 |
| synthetic: Verdana spacing | 8 | 8 / 2 | 8 / 2 | 6 / 2 | 0.09 / 0.58 |
| synthetic: Arial memo | 20 | 14 / 13 | 20 / 15 | 11 / 8 | 0.13 / 0.16 |
| synthetic: Times letter | 22 | 12 / 7 | 22 / 14 | 12 / 7 | 1.31 / 1.67 |
| synthetic: Calibri report | 8 | 4 / 1 | 8 / 1 | 4 / 1 | 3.52 / 3.78 |
| synthetic: justified Times | 18 | 5 / 5 | 18 / 17 | 4 / 4 | 1.91 / 1.91 |
| affidavit (Word, Times, justified) | 35 | 13 / 9 | 27 / 18 | 3 / 2 | 5.30 / 5.88 |
| FBI summary p2 (Calibri) | 51 | 37 / 15 | 48 / 11 | 32 / 8 | 0.13 / 1.20 |
| FBI summary p2, second release | 46 | 32 / 8 | 43 / 7 | 6 / 2 | 0.09 / 1.30 |
| the 2019 e-mail (kerned Times) | 30 | 30 / 30 | 28 / 28 | 19 / 19 | 0.06 / 0.06 |
| the 2010 e-mails p1–2 (kerned Times, palette pages) | 77 | 77 / 77 | 76 / 76 | 64 / 64 | 0.08 / 0.08 |

What it says:

- **Inside a word the typed text is the page's** once kerning is the page's and ligatures are
  off: the glyphs land within ¼ px of the reader's pens on 93–100 % of the lines of every
  document but the Word affidavit (27 of 35: Word lays the same word differently by where it
  starts, the lab's open case) — the browser lays a face's own advances, the producer its
  1/1000-em widths, and the difference stays under the lattice step. Kerning the wrong way is
  the largest error — the Calibri page kerned drops from 48 to 11 lines of 51, the kerned 2010
  e-mails unkerned from 76 to 62 of 77 — and the browser's default ligatures the next (48 → 26
  on the Calibri page: Calibri ligates fi, fl, ff).
- **Between words** the page decides: Word **justifies** its lines by widening each line's
  spaces, and puts its rounding into some gaps; text typed with the face's own space misses those
  by up to several px by the line's end (the affidavit's, the Times letter's and the Calibri
  report's medians above are their justified lines). Artistic text now takes the line's space
  (below); Frame text with Justified alignment justifies with the browser's spaces, not Word's.
- **Pixel-exact lines** follow the in-word result where the line's gaps are the face's own (the
  e-mails, the synthetic faces page: 19 of 21); on Word's justified pages few lines are
  (affidavit 3 of 35): the producer's own word gaps, which no per-word law reproduces.
- Typed over a read line, a story's pieces are the typed box's (same glyph set, law and pens),
  and with the page's read terms (`pvTerms`) the same verdict, line for line.

### Typed text takes the line's space (2026-10-18)

Artistic text clicked on a read line now takes that line's space as its paragraph's Word Spacing,
and the Text panel's **Space as this line** sets it again, paragraph by paragraph
([The Text panel](../../frontend/text-tool.md#space-width-nudge)). text_tool measures it from
its own data — the line box's `baseCharPositions`, here the reader's pens: the line's text laid
in the face by HarfBuzz as the story draws it, its word starts against the reader's, one width
per line; the face's own space where that lands the line within a quarter pixel. It does not read
`box.ocr` (the reader's `spaceAdv` is its set's calibration, not the line's).

The same browser study as above, now through the tool's own click (`create()`: the line's face,
size, baseline, first pen — and its space), the reader's text typed in; before = the same story
with the face's own space. Every glyph's x against the reader's pen (the caret rect, plus half a
legacy-`kern`-table kern, as above):

| document | lines | given a space of their own | ≤ ½ px | in-word ≤ ¼ px | MuPDF pixels exact | median glyph error, px |
|---|---:|---:|---:|---:|---:|---:|
| startup p1–3 (kerned Times header, Courier body) | 191 | 0 | 191 → 191 | 190 → 190 | 190 → 190 | 0.06 → 0.06 |
| synthetic: Times letter | 22 | 10 | 12 → **22** | 22 → 22 | 12 → 12 | 1.31 → 0.06 |
| synthetic: Arial memo | 20 | 0 | 14 → 14 | 20 → 20 | 11 → 11 | 0.13 → 0.13 |
| synthetic: Calibri report | 8 | 4 | 4 → **8** | 8 → 8 | 4 → 4 | 3.52 → 0.06 |
| synthetic: 21 faces | 21 | 0 | 20 → 20 | 20 → 20 | 19 → 19 | 0.06 → 0.06 |
| synthetic: Verdana spacing | 8 | 0 | 8 → 8 | 8 → 8 | 6 → 6 | 0.09 → 0.09 |
| synthetic: justified Times | 18 | 14 | 5 → **18** | 18 → 18 | 4 → **6** | 1.91 → 0.06 |
| synthetic: justified Calibri | 18 | 14 | 5 → **18** | 18 → 18 | 5 → **8** | 2.73 → 0.06 |
| synthetic: justified Courier | 21 | 12 | 9 → **21** | 21 → 21 | 9 → **13** | 0.14 → 0.06 |
| synthetic: underline mixed | 9 | 0 | 9 → 9 | 9 → 9 | 5 → 5 | 0.06 → 0.06 |
| affidavit (Word, Times, justified) | 35 | 21 | 13 → **23** | 27 → 25 (≤ ¼ px + 1/64: 27 → 28) | 3 → 3 | 5.30 → 0.13 |
| FBI summary p2 (Calibri) | 51 | 1 | 37 → 37 | 48 → 48 | 32 → 32 | 0.13 → 0.13 |
| FBI summary p2, second release | 46 | 1 | 32 → 32 | 43 → 43 | 6 → 6 | 0.09 → 0.09 |
| the 2019 e-mail (kerned Times) | 30 | 0 | 30 → 30 | 28 → 28 | 19 → 19 | 0.06 → 0.06 |
| the 2010 e-mails p1–2 (kerned Times, palette pages) | 77 | 0 | 77 → 77 | 76 → 76 | 64 → 64 | 0.08 → 0.08 |
| e-mail printout p1 + base64 p2 (EFTA00751637) | 156 | 0 | 29 → 29 | 25 → 25 | 121 → 121 | 0.33 → 0.33 |
| **all** | 731 | 77 | 495 → **557** | 581 → 579 (585 → 586) | 510 → **519** | |

- **Justified lines land.** The lines given a space of their own are Word's justified lines (and
  one misread letterhead, below); with it every glyph of 64 of the 77 lies within ½ px of the
  reader's pen, against 2 before — the median glyph error on the affidavit falls from 5.30 to
  0.13 px, on the Calibri report from 3.52 to 0.06.
- **Every other line is drawn as before.** A line set with the face's space measures as the
  face's own (100 %, `wordSpacingFor`: within a quarter pixel over the line), so the startup
  document, the e-mails, the faces and Verdana pages are line for line what they were — also in
  pixels. Measured from the page's own glyph room instead of the face's layout, those lines read
  3.95–3.99 px for a 4.000 px space (the reader's advances are a few hundredths of a px a word
  off the face's) and lost exact lines; and a kerned page's "Tue, 19 Apr 2011" header lost ½ px
  (the page kerns the space before the *A*, and so does the face).
- **Pixel-exact lines** rise on the justified pages (Times 4 → 6, Calibri 5 → 8, Courier 9 → 13;
  of the 77 lines, 1 → 10): one width per line lands the line's ends and most of its words, not
  Word's own rounding, gap by gap.
- **In-word** is unchanged: the two affidavit lines below ¼ px that are not any more moved from
  0.250 to 0.266 px — one 1/64-px layout unit of Chrome's character rects, at the threshold —
  and within ¼ px plus that unit the affidavit counts 27 → 28.
- **What is left**: tab gaps — a list label's or a bullet's ("w. A Lenovo…", "2.    Evidence…",
  "•    Requests…": 11 of the 13 lines given a space and still off, 0.5–3.8 px), which a run of
  typed spaces takes at the line's space (now a tab stop: below); the FBI letterhead in both releases (the other 2), its
  letter-spaced capitals read as "FE DERAL BUREAUOF" (20 px either way); and on a monospace
  base64 page (EFTA00751637 p2, 79 lines, no spaces) the browser's own advances, 0.8 px off by
  a line's end in HTML either way, while the pixel view draws it exact either way.
- **recto-eval**, full tier against `full-2026-10-18-11-09-59` (run `full-2026-10-18-12-07-37`):
  0 better, 0 worse — its typed write-back types a one-line box, not a story. Its `whatIf.pageSpace` (one width per line from
  the reader's solved gaps, under the pixel view's law) is the same idea for that box: the group
  "word gaps — one width per line" holds 1409 segments, 4.6 % of `wb.typed`.

### A list label's tab becomes a tab stop (2026-10-18)

Word sets a list item as its label, a tab, and its text from the list's stop: on the affidavit
the lettered labels at x 144 with their text at 168, the numbered ones at 144 with theirs at 192.
The reader writes the tab's gap as the spaces that fill it **at the line's space** — a 36 px gap is
four spaces on a line of 8–9 px spaces and eight on one of 4.5 px — or, where the stop is just
past the label, as **one wider space** ("w." 8.5 px on a line of 6.75 px spaces, "z." 13 against
10.5, "aa." 5.75 against 4.45). Typed spaces take it at the line's space and miss the text by up to
half a space or more. text_tool now reads such a gap as a tab (`StoryCore.lineTabGaps`: a run of
spaces, or one space more than `TAB_GAP` = 1 px wider than the lower middle of the line's single
spaces), leaves it out of the line's space, and gives Artistic text clicked on the line a left tab
stop at the page's x of the word after it (`utbLineTabStops`; the Text panel's **Space as this
line** sets the stops again) — from its own data again, the line box's `baseCharPositions`. Over
877 read lines of the 22 documents below, every single space but those three labels' lies within
0.52 px of its line's lower middle; theirs are 1.35–2.5 px wider. The runs are bullets and numbers
(the memo, the FBI summary), the affidavit's labels, and two spaces after a full stop (the FBI
summary, the e-mails, the seams page) — a stop there leaves typed spaces as they were.

The same study (the tool's own click; 22 documents now, the tab pages and four more synthetic
pages added), each line typed as a person retypes it: **a tab after a list label** (the line's first
word: a number, one or two letters or a roman numeral with "." or ")", a bracketed one, a
bullet) or for a run of three spaces or more, the reader's spaces elsewhere; before = the code
before this change, the reader's text typed:

| document | lines | typed with a tab | ≤ ½ px | in-word ≤ ¼ px | MuPDF pixels exact |
|---|---:|---:|---:|---:|---:|
| affidavit (Word, Times, justified) | 35 | 12 | 23 → **35** | 25 → 25 | 3 → 3 |
| synthetic: Arial memo | 20 | 6 | 14 → **20** | 20 → 20 | 11 → **14** |
| FBI summary p2 (Calibri) | 51 | 12 | 37 → **48** | 48 → 48 | 32 → 32 |
| FBI summary p2, second release | 46 | 12 | 32 → **43** | 43 → 43 | 6 → 6 |
| 18 other documents (no list line) | 725 | 0 | 518 → 518 | 510 → 510 | 598 → 598 |
| **all** | 877 | 42 | 624 → **664** | 646 → 646 (≤ ¼ px + 1/64: 653 → 653) | 650 → **653** |

- **List lines land**: every glyph of the 42 within ⅓ px of the reader's pen — the affidavit's 12
  from 0.53–3.83 px off to 0.17–0.33 px, the memo's 6 from 0.72–1.89 to 0.13–0.16, the FBI
  summary's 12 from 0.19–2.31 to 0.13–0.23 (second release 0.22–2.19 to 0.13–0.16). In-word, one
  affidavit line moves from 0.250 to 0.266 px and another back — Chrome's 1/64-px layout unit at
  the threshold.
- **Nothing else moves**: only the three one-space labels change their line's space (the tab's gap
  no longer counted); no line of any document is further off, in a word or in pixels.
- **Pixels**: the memo's three bullet lines become exact; the other list lines come much closer
  but not exact — mismatched pixels 1300–2927 → 204–1408 on the affidavit, 527–3279 → 23–261 on the
  FBI summary (529–3228 → 59–521 on its second release). Their text after the tab starts on the
  reader's pen; laying it from the start the page's lattice lets it instead (`OCRRender.lineStart`
  over the words after the tab, as the study does for every line's start) makes no line exact —
  that start is the pen itself on all but five affidavit lines (−0.125 to +0.04 px). On the FBI
  pages most of what is left on some lines is the bullet: the reader reads it from a glyph set of
  its own (`bullet16`, `bulleto16`), and the story's Calibri bullet misses 20–30 of its 32 ink px
  (the sub-bullet *o* 48 of 49); the text after the tab is exact on 2 of the 12.
- **Typed with spaces instead**, 39 of the 42 lines given a stop land as before (the stop is not
  used); the affidavit's three one-space labels 0.25–0.42 px further off (1.30–2.20 → 1.66–2.63
  px). Typing a tab where the page has two spaces after a full stop lands the next word within
  ½ px but not on the producer's pixels (the pixel view lays the text after a tab from the browser's
  stop, not from the float pen two spaces carry): six FBI lines exact with spaces are not with a
  tab.
- **recto-eval**, full tier against `full-2026-10-18-12-07-37` (run `full-2026-10-18-12-50-50`):
  0 better, 0 worse — its typed write-back types a one-line box, not a story.

## Limits

Byte-exact reading requires the document family's renderer to be modelled —
the shipped glyph sets cover the corpus families proven in char_training
(MuPDF Times/Arial/Georgia 16 px em, Courier New 13 px em, the eDiscovery
linear-compositor and palette-quantized producers, mode-2 color pages).
On an unmodelled producer the reader reports `□`s or reads lines at a
tolerance, and the status line counts those apart — it never silently guesses. New
families are added in char_training (new glyph exports / producer laws),
then synced.

## MuPDF pixel view

Two switches (`settings.html`, wired in `pixel-view.js`). Their section is marked
`data-text-panel`: text_tool's Text panel moves it into its **Display** section, beside Space
widths — with no Text panel it stays in the Settings panel.

| Switch | id | What it does |
|---|---|---|
| Draw text as MuPDF pixels | `ocr-pixel-view` | Every text box is drawn from the reader's own glyph bitmaps on mupdf's ¼-px pen lattice and whole-pixel baseline, instead of SVG text — the raster mupdf would have produced. Tinted like the SVG text (alpha = ink darkness); pixelated when zoomed. |
| Diff: pixels that differ from the page | `ocr-pixel-diff` | Matching ink pixels go faint, pixels whose predicted byte differs from the page turn solid red, and page ink inside the line's band that no drawn glyph explains turns solid orange (the reader's residual — a quote mark it never transcribed). The status line reports `OCR lines n/m exact` (lines the reader certified at tolerance 0, which must all be exact), `n/m within ±2` (lines it certified at a tolerance, never counted as exact) and `other boxes n/m exact` (embedded / hand-added text, compared but not expected to match) for the page and, on selection, the box's ink-pixel and differing-pixel counts, and the page's ink where it is not black (`in its ink #878787`). |

- **Which glyph set draws a box.** OCR lines: the set the reader picked
  (`box.ocr.font`; a union name resolves per glyph through
  `baseCharPositions[i].src`). Other boxes (embedded, hand-added): the
  shipped set whose family, bold/italic and pixel size match
  (`sizePt × px/pt`, within 0.02 px). No match → the box stays SVG and the
  status line names the missing set.
- **The reader's own terms.** An OCR line is re-drawn with the y-phase
  records the reader pinned it to (`box.ocr.phy`, 0.5 on the legacy sets
  that carry ½-phase rasters) and judged at the tolerance of the rung it was
  read on (`box.ocr.tol`: byte-exact at 0; |Δ| ≤ tol, 2·tol on composite
  pixels, otherwise — scanLine's rule). Under the linear compositor (the
  eDiscovery producer's sets) a composite pixel the reader accepts one
  darker than the law — the producer's junction arithmetic is 1-ambiguous
  there — is accepted here too (`render.js diffLine`, since 2026-10-11:
  the warrant's 17 lines where an `f` overlaps its neighbour were certified
  at tolerance 0 and drawn 1–4 px off). "Exact" in the status line is said of
  tolerance 0 only; what is judged at ±n is "within ±n", even where every
  pixel happens to be the page's.
- **Both halves of the certificate.** The renderer proves one direction:
  every drawn pixel is the page. The reader proves the other: no ink in the
  band was left unexplained (`box.ocr.residual`, its own residual count —
  `clean` means no failure columns and residual 0). "Exact" needs both. For a
  line the reader marked unclean (orange text), the Diff locates the leftover
  ink with `render.js residualInk` (page ink in the reader's judged rows that
  no drawn glyph covers, outside the object mask and the detected redaction
  rectangles) and paints it orange; the status line quotes the reader's own
  count. The location is a rebuild of the reader's bookkeeping and can differ
  by a few fringe pixels around a redaction box; the count is the reader's.
- **Pens.** Measured pens (plus nudges and space overrides) when the box has
  per-character positions; otherwise a fresh layout through `render.js
  layoutLine` under **the producer's law** (below), from the sub-lattice
  start the reader line was laid from (`render.js lineStart` over
  `box.ocr.entries`) and with the line's own measured gaps for its spaces —
  so an edited line keeps its unchanged pens and continues under the same
  law. The words of that re-layout are the transcript's (`render.js
  lineLayout`): a union line whose reader took one word's glyphs from two
  sets of the same face and size (two builds of Calibri) is still laid as
  one run per word, each glyph under its own set's law — broken at the set
  change, as before 2026-10-10, the word's fragments got starts of their own
  and its break a phantom space, and on a Calibri page 29 of 33 such lines
  moved when re-laid. A word the law cannot write — no start lays all of its
  pens: a Word page places one word differently by where it starts (tol0
  LAWS §10) — is laid as the page has it, each glyph nudged off the law to
  its own pen (`lineLayout`'s `nudges`, `layoutLine`'s `opts.nudges`); after
  an edit the glyphs before it and after it still line up with the reader's
  and keep theirs (`pvNudges`), so an edit leaves the words it did not touch
  as the page has them. Before 2026-10-11 such a word came back under the
  law, a lattice step off: re-laying moved the pens of 3,600 of the full
  tier's 30,700 certified segments (12 % of a Times e-mail's); now 15 (words
  with a ligature glyph, which the box's text spells as two letters).
  Every space without a measured gap of its own — all of
  a typed box's, a new break in an edited line — is **the face's own space
  under the producer's law** (`pvSpaceAdv`: its advance quantized and scaled
  as the law lays every glyph; 600/1000 em × 13 px = 7.800 px on the startup
  document's Courier body). Until 2026-10-10 it was the reader's per-set
  calibration (`box.ocr.spaceAdv`), an estimate made for counting spaces that
  runs low (7.699 px there; 3.512 px on an e-mail whose gaps are all 4.000),
  so typed text slipped a lattice step every few words. The calibration is
  still the answer where the face is not known (a page-cut set) or still
  loading. The matcher's seams space a name with the refiner's row space and
  fall back to this law space (*The hypothesis seam*, above).
- **The producer's law.** A certified line fixes the face, the size and every
  pen, not how the producer arrived at them, and that differs between
  documents in the same face (measured 2026-09: Courier New laid at the
  PDF's 1/1000-em advance, 7.8 px, where the set's hmtx says 7.80127 — one
  lattice step by the 30th glyph; Nimbus Mono laid at 12.36 px where the
  set's em64-truncated size says 12.359375; an email header kerned with the
  font's table while the body of the same document was not). After each
  page's boxes exist, `ocr-tool.js ocrLearnProducer` learns, per (page,
  set), the law that writes the most certified pens back — advances at
  1/1000 em or the set's hmtx, the laid size searched to 5e-6, kerned with
  the face's own table or not — with `render.js producerMetrics` and the
  kern table from `text_tool` (`FontCatalog.metrics` → `Shaping.fontMetrics`,
  HarfBuzz in the browser). The search is about a second of arithmetic per
  searched hypothesis on a Courier page (measured 2026-09 on the startup
  document, 65 lines; since 2026-09-20 the engine skips a search that can no
  longer win, which brings a page whose pens scale 1 already writes to
  ~12 ms), after every page of a read and for every page of a cache replay —
  so it runs in a Worker of
  its own, `law-worker.js`, which imports the page's own `engine/render.js`
  and gets the slim entries and the kern table by structured clone; the
  reader's worker goes on with the next page meanwhile, and the main thread
  only fetches the kern table and stores the answer (inline as before in a
  browser without Workers). A pair the page never wrote ("Yo", "Ve") is therefore laid with
  the font's kern only on a page whose producer kerned. `window.ocrProducerFor(page,
  set)` returns the law; the status line names it on selection (`law 1/1000
  em × 1.00000, no kerning (300/300 words written back)`); a set the page
  never certified is laid under the least assumption (1/1000 em, the set's
  size, no kerning) and the status says `assumed`. `PixelView.laws(page)`
  and `PixelView.relayout(boxId)` expose the law and a re-layout of any box
  through this path with its pixel diff — the headless test that typed text
  is the page. The law is the deterministic part of a producer; a page laid
  by Word carries, on top of it, Word's own per-glyph rounding, which places
  the same word differently at different starts (measured 2026-09 on a
  Times affidavit and on a Word 365 export of the same text: 31 of 36 and
  26 of 38 repeated words differ). No writer that has only the page can
  reproduce that — typed text on such a page lands on the producer's pens
  except for one lattice step on about 2 % of glyphs, and the certified
  lines themselves are always exact because they are re-laid from their own
  pens.
- **Diff compares against the reader's page**: the viewer's `<img>` through
  `PageEngine` + `whitenColored`, through the page's palette map when the
  line was read with a palette pass, with the pixels the read proved moved
  (`moved`: by the palette step, or because their letter is in another pen) held to the
  values they may stand for, and never under the reader's object
  mask or box halos (`render.js objectMask`: `detectObjects` plus the ±2-column,
  ±3-row halo around every redaction box, where the reader forgives clipped
  glyph fragments; a descender dipping into a box's padding or a glyph
  half-swallowed by the redactor is reported as "under a box/rule", not as a
  difference) — so zero differing pixels at tolerance 0 means the same thing as
  the reader's byte-clean. Hidden layers (`hide-ocr-text` /
  `hide-embedded-text`) are not drawn or counted.
- **Every text setting is drawn.** The bundle holds the faces, styles and
  sizes the corpus needed; a typed box is set in whatever the toolbar says.
  `pvSetsForBox` takes, in order: the reader's set(s) while the box is still
  in the face it was read in (`utbFaceChanged`), a bundled plain set of the
  box's family, style and size, and otherwise a set **rasterized on demand**
  from the catalogue's own font file (`FontCatalog.fileUrl` →
  `engine/ftraster.js loadFace` / `makeSet` — the certified port of mupdf's
  glyph pipeline that generated the bundle, now fed font bytes; an on-demand
  set is byte-identical to a generated one, `tol0 test/ftraster.test.js`). So
  Times bold italic, Arial 9.5 pt or Courier New 11 pt bold italic are mupdf
  pixels too; making a read line bold switches it to that face and laying it
  afresh, switching back restores its measured pens and its zero diff.
  **Underline / strikethrough** are filled rectangles from the face's own
  metrics (`post` underline, `OS/2` strikeout, top-edge convention) under
  mupdf's *path* rasterizer — a 17 × 15 sub-sample grid, not the glyph
  pipeline (`ftraster.js rectCoverage`, `npm run certify:rect`: 0 differing
  bytes over 4,384 rectangles) — blended after the glyphs by `renderLine`.
  **Letter spacing** and a manual **space width** go through `layoutLine`.
  **Kerning**: `pixel-view.js` answers text_tool's `utbAutoKerning` seam with
  whether the page's producer kerned the box's family, so a new box follows
  the page (and where nothing is known text_tool sets it unkerned, as this
  law assumes); the Pair kerning checkbox then wins in both directions (the status
  line says `your Kerning setting, not the page's`), with the face's kern
  pairs from `FontCatalog.metrics` quantized and scaled under the page's law. A set
  the page never certified (a bold italic nobody wrote) borrows the
  *structure* of its family's law on that page — quantization, scale,
  kerned-or-not — never its tables.
- **The terms a typed box is judged by.** A read line is judged by its own
  terms (`box.ocr`: y-phase, its rung's tolerance, its palette map); text typed
  over the page — a typed box, a story's piece — by those of the read line on its
  row, else by the strictest tolerance among the page's lines (`pvTerms`). Before 2026-10-18 typed text was
  judged at tolerance 0 without the palette, so on a colour page read through
  its palette the Diff showed red where the pens and glyphs were the page's
  (Artistic text over the FBI summary's page 2: 532 and 555 px on two lines
  whose typed boxes, judged by the line's terms, differ in none).
- **Honest limits.** A character the face lacks, a style the family has no
  file for (nothing is synthesized), a set that is not loaded, or a
  page raster that is not 1:1 with the viewBox → SVG fallback, never an
  approximation. The seam is `window.utbPixelRender` in `svg-renderer.js`
  (see [Unified Text Box](../../architecture/unified-text-box.md));
  `window.utbPixelRenderOn()` (`'MuPDF pixels'` while on, else null) and the
  `pixels:changed` hook tell text_tool's Text panel whether it draws, so the
  panel locks what a piece cannot carry (opacity, background, outline, scale,
  shear, synthetic super/subscript, small caps, double lines, OpenType
  features) with the reason.
- **Proofs.** tol0: `npm run certify:render` (render.js vs real mupdf at every
  1/64 pen phase, both TTF and CFF pipelines, forced overlaps — 0 diffs),
  `npm test` (synthetic round trip render → readPage → clean). Recto:
  `node --test "tests/**/*.test.mjs"` — `tests/plugins/ocr_tool/page.test.mjs`
  checks the controls on the generated page and that the engine loads before
  the adapters, `line-boxes.test.mjs` the boxes a read makes (replayed from the
  startup document's shipped read), `pixel-view.test.mjs` that a gray line is the
  page and a line at ±2 is never counted as exact; `tests/plugins/ocr_tool/smoke.mjs` adds this plugin's steps
  (wait for the auto read, pixel view on and off) to the browser smoke test,
  `node tests/smoke/smoke.mjs`. Browser: tol0's `npm run recto-test`
  asserts every box of a line read at tolerance 0 reports 0 differing pixels; its
  `tools/verify-recto-pixels.mjs` runs the same check over a folder of PDFs.

## Faces: `engine/set-fonts.js` and the toolbar default

Every glyph set names the face it was rendered from in `engine/set-fonts.js`,
generated in tol0 from the registry's PROVENANCE (`npm run set-fonts`, asserted
current by `npm test`, synced with the engine): `{ family, bold, italic, file,
sizePx, plain }`, or `null` for page-cut sets. Family names are the text tool's
catalogue names, so a line read with `nimbus791` is a `Nimbus Mono PS` box and
the browser draws its vector text from the URW file itself.

- `OCRLineBoxes.pageBoxes` sets each segment's family/bold/italic from the set
  that drew most of its glyphs (per-glyph `src` on union lines), through
  `OCRLineBoxes.fontFromSetName`.
- After every read of a page or of the whole document, a stored read's replay
  included, the plugin emits `text:read { source: 'ocr', pages }`: the lines of
  these pages are on them as boxes now.
- When a read finishes (live or replayed from the cache) the adapter emits
  `typography:detected { fontFamily, sizePt, source: 'ocr' }` with the
  dominant face and size of the certified lines (weighted by glyph count);
  `text_tool`'s `fonts.js` selects it in the font menu and size input. Not
  after a weak read (`OCRLineBoxes.readIsWeak`: fewer than 3 certified lines, or fewer
  than half of the lines read): the claim outranks the text layer's, and on
  a page the reader could not read the two lines it certified at ±10 named
  Cambria for a Times New Roman 11 pt memo.
- The pixel view picks the glyph set for a hand-typed box by family and size
  through the same table (`plain` sets only — stock face, stock law).
