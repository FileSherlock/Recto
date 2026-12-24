# Verifying candidate names against the page pixels

*Built 2026-09-05: `engine/hypothesis.js` in tol0 (synced verbatim), the seam
`ocr_tool/hypothesis-view.js` in Recto, the corpus report `tools/verify-redactions.mjs`
in tol0. This page keeps the idea, its limits and what building it taught; the full plan
is in the history: `git show b9f661e:guide/plugins/redaction-refiner/pixel-evidence-plan.md`.*

## The premise: verify a list, never read a sliver

A half-exposed glyph is not a letter. The left two columns of `A` are the left
two columns of `Æ`; the visible top of `e` is the top of `é` minus an accent
the bar may or may not have covered. The reader already knows this: LAWS §8
accepts a glyph mostly under a box **only** when it is the *only* character in
the whole pool that fits, and on the clip benchmark refusal is the common
verdict (`open 1`: 15 right, 0 wrong, **360 refused** of 375 on Courier).
Recognising letters from slivers is a search over 4,516 glyph records with
almost no ink to constrain it. It cannot be made to work and this plan does
not try.

What *can* work is the same law run the other way round, over a short list:

> Given the names that already fit the bar by width, draw each one where the
> refiner says the hidden name sits — the line's own glyph set, baseline and
> ¼-px pens — composite the bar over it exactly as the redactor did (LAWS §8,
> bar last), and compare every page byte outside the bar's black body. A name
> that predicts ink where the page is white, or white where the page has ink,
> is **contradicted**. A name that reproduces every byte is **consistent**.
> Two consistent names are a **tie**, and a tie is the answer (METHOD rule 6).

The sliver never has to be identified. `A…` and `Æ…` are both drawn in full;
if the bar hid the difference, both stay consistent and the tie is reported.
The candidate list is what makes the comparison meaningful — which is why the
list must be short first (below), and why this is a *verification* stage, not
a reader.

## Design

### 0. Narrow the list first (Recto, no pixels)

Comparing pixels for 62 names is waste; comparing for 6 is a verdict. Three
things already shrink the list, one is new:

- **Exact pens instead of a pixel tolerance** *(new)*. The reader's pens on
  the line are exact (§1, §6): `pen0 = penEnd(left word) + space_line`, and a
  candidate must satisfy `|pen0 + advanceW(candidate) + space_line − pen(right
  word)| ≤ ¼ px` (each pen snaps to the lattice). `space_line` is **this
  line's own** inter-word space — median of its measured gaps minus advances,
  which is what a justified line stretches — falling back to the page's
  `spaceAdv` when the line has fewer than two other gaps, and to *rank only*
  (METHOD rule 8) when a justified line has none. On bar 1 that is `128.5 =
  name + 2 × 4.0` → 120.5 ± 0.25 px → **5 names instead of 62** (the sixth,
  NICKI HASKELL, is 0.8 px off). `advanceW` comes from `layoutLine` with the
  line's set, so it is the same arithmetic the renderer will use.
- **Remnants** (`redaction:refined` → starts-with / ends-with) — shipped.
- **The typed filter** — shipped.
- **Not** document-level width comparison — excluded by decision, see *Later*.

### 4. Corpus proof (Recto + tol0)

`tools/verify-redactions.mjs` in tol0 (sibling of `verify-recto-pixels.mjs`):
over `_temp_test_files`, for every detected bar with a candidate list, log the
list size after width, after §0, and the verdict counts. Assert on
`efta00018586`: bar 2 → SARAH KELLEN consistent, the other five contradicted
by the open `S` columns; bar 1 → six `no-evidence`, tie kept. The report is
the feature's value in numbers: how many bars across the corpus end unique,
tied, or without evidence.

## Limits, stated up front

- **No shadow, no verdict.** A body whose edge columns carry no shadow of the
  name yields `no-evidence` for every candidate, and the UI shows that as a
  tie. (A dark edge with a shadow in it is evidence — see *What changed*.)
- **The list must contain the truth.** `consistent` means *not contradicted by
  the page*, never *proven*. A name absent from the pool cannot be found.
- **Producer rasters only.** The whole chain is byte-exact because these pages
  are the producer's own MuPDF rasters (LAWS §7). A true scan gets no set, no
  certificate, and `null` from the seam.
- **Faces without a shipped set** fall back to `null` and say so, as the pixel
  view does.
- **Cost is fine.** `renderLine` is milliseconds; six names per bar is nothing;
  sixty-two would still be under a second — but only after §0, so the verdict
  list stays readable.

## Later

- **Document-level width comparison — excluded** (decision 2026-09-05). Carrying
  one bar's evidence to another bar of the same width in the same document is a
  prior, not a measurement: two equal-width bars are two people as easily as
  one. It is not to be built; every bar is judged on its own line.
- **Bar-padding prior.** Redactors pad consistently (here: the name plus its
  trailing space, edges 52–56). Learned per document from bars with a unique
  answer, it tightens the width equation for the rest.
- **Shadow reads, opt-in.** Under `--shadow`, dark-edge composites judge too
  (§8's benchmark: never wrong synthetically, wrong on real boxes). With a
  six-name list the odds change; measure before enabling.

## What changed while building it (2026-09-05)

The design held; the details that measurement forced are these, in the order
they were found (each one first showed up as the *truth* being contradicted on
`tools/hypothesis-bench.mjs`, the one outcome the plan forbids):

- **The producer's metrics are not the set's.** A name's pens are the
  accumulated advances only for the font build the page was set in, and never
  across a kern pair: v3's `OPERATED` has its `T` 1.75 px left of the plain
  advance (the `AT` pair), and a 2008 Times draws the current outlines at other
  advances. `render.js pageMetrics` measures both from the page's own pens —
  the median of next.pen − pen per glyph and per pair over the certified lines
  (a pair kerns at ≥ ⅜ px) — and `layoutLine` takes them. The seam builds the
  table from the page's OCR boxes; the bench from the read. Measured advances
  also tightened the width tie itself: 68 → 59 decoys on v3 p2.
- **Pens are searched.** The first glyph within 1¼ px of the space estimate on
  the ¼-px lattice, the last glyph within 1¼ px of the accumulated advance
  (the two glyphs that carry evidence under a full-height bar); a pen the set
  cannot draw (a phase it lacks) never outranks a judged one.
- **Only edge columns judge.** A bar's top and bottom rows carry the
  neighbouring lines' descenders and ascenders and the corners where two bars
  meet; over the box's own rows the column's bar byte is its maximum
  corroborated by a second row — the reader's mode is fooled by a uniform
  stem shadow, and the second unshadowed row may hold the bar over a glyph's
  254 (a `d` stem left 196 once, 194 once) — and black under an edge is
  destroyed: a black glyph pixel and another bar's body composite to the
  same 0.
- **Unvoted flush lines are destroyed, not open.** When the hidden glyphs
  shadow most of an edge column (a bar no taller than its text) the reader's
  constancy vote fails and the column stays unpadded; the tester treats the
  columns and rows flush against a box body as the bar's edge with an alpha
  nobody measured. The reader's own small-box detector learnt the matching
  lesson: a row whose extent differs by up to 3 px continues the stack, and the
  box takes the mode of its rows' extents (a 34-px bar over `VISA`, leaked by
  two columns, had no box at all before).
- **Unexplained ink is judged in the reader's band rows only**, with the
  neighbour words *and* the neighbouring lines' glyphs drawn as explained — at
  a 12-px pitch the line above's descenders share rows with this line's
  ascenders.

What the bench says now (tol0 `npm run bench:hypothesis`, 15 settings each,
dark edges judged): Courier page 22 words — truth consistent 235, contradicted
**0**, no-evidence 95; decoys 1,942 of 2,055 contradicted, 20 ties (`-0800` /
`-0000`, `01:13:54` / `01:12:12`, `Re:` / `To:` two columns in — the
difference is under the body, which is the premise measured). Times page 42
words — truth consistent 469, contradicted **0**, no-evidence 161; decoys 890
of 915 contradicted, 13 ties (`Departs:` / `Locator:` under a dark edge,
`9:10` / `9:47`). Before the dark edges judged the truth was consistent 113
and 168 times, and `Record` was contradicted once on the line whose only
space estimate is the page's fallback — a bar-byte estimate, cured by the
corroboration above. On the reference document the item-2 bar tested with its
five font-unit ties by pixels alone keeps SARAH KELLEN (open 9/9, edge 8/8,
unexplained 0) and contradicts the other four; the item-3 bar keeps it too
(below). `tools/verify-redactions.mjs` asserts both.

- **Dark edges judge, with a byte of slack.** The plan expected bar 1 (item
  3) to yield *no evidence*: a full-height body with dark edges. The user's
  rule — find the black body's edge column, strip its own byte, keep the
  darker pixels — turns that column into evidence: its nine darker pixels
  (68, 44, 44, 70, 65, 45, 45, 45, 69 under a 74 edge) are the hidden name's
  first column. The reader still refuses a dark edge for a single glyph (the
  compositor slips a byte), but over a list one byte of slack is harmless:
  SARAH KELLEN hits 9 of 9, the three drawable decoys hit 1–2 and leave 7–9
  unexplained, GÉRALD MARIE is contradicted at its own pen. With the evidence
  floor lowered (the list's contradictions guard; 12 was the reader's
  single-glyph floor, 6 the first list floor, 2 since the memos — see the
  clue pixels below) both bars of the reference document now resolve to
  SARAH KELLEN, and `verify-redactions.mjs` asserts both.

**What two memos with known text taught (2026-09-05, later).** The user
supplied `EFTA00038617` and `EFTA01649149` (Calibri 1.02, read at tol 2)
with their un-redacted sources; `tools/hypothesis-truth.mjs` (tol0) runs the
tester on every real bar against its truth and Recto's name list, and
`verify-redactions.mjs` asserts both memos. Five rules came out of it, all in
`engine/hypothesis.js` and LAWS §8:

- an edge too dark to hold two levels apart (edge ≤ 4·(tol + slack)) is
  body — a 1..3 column beside a stem matched all 64 names on the Barnett bar;
- a match is evidence only where the page shows a shadow: Sarah Kellen's
  "8 of 8" edge pixels were one real one;
- the gap to a neighbour is a space unless the neighbour touches (the seam
  passes `gapLeft`/`gapRight`: 0 before a comma) — every memo bar sits before
  a comma, and the assumed space put the truth 3 px off;
- a name that overruns its right neighbour by over 1¼ px is contradicted
  (reason `width`); one that ends early is not, and its `penFit` is reported
  for the matcher — on the reference bar the matcher's near-miss S-names now
  tie by pixels, and only the fit separates them;
- a tolerance page keeps the set's metrics (the measured pens gave "Lesley
  Groff" 76.08 px on one memo page and 77.91 on the other; the set 77.24, the
  bars 77).

The finding itself: these bars are the names' advance boxes, the bearings
sit inside the body, and the edge columns carry the bar's own byte — except
where the last glyph overhangs its advance box or the first one leans out.
The user named them: the last r of "Lex Wexner" (two pixels under the 151
right edge, 71 and 39) and the last f of "Lesley Groff" (two under the 211
edge, 172 and 192); the tester also finds the A of "Adriana Mucinska". Strip
the bar's own byte and what remains is the compositor's rounding or a clue
pixel. The evidence floor of 6 had discarded them; at 2 the three names are
consistent, every decoy that survives with them shares the letter (r-names,
"Andre Assaf", A-names), and within ½ px of width Lex Wexner and Lesley
Groff stand alone. Elsewhere no name gets evidence; the truth is never
contradicted (18 bars); where the list holds it, it is the one name the
page did not contradict (Sarah Kellen on the first memo, 9 of 9 others
contradicted) — the verifier now counts such a bar as a *survivor*. Five truths are missing from the matcher's lists
on their bars (Adriana Mucinska, Lex Wexner, Lesley Groff, Richard Barnett,
Gregory Bledsoe) although `names.json` holds every one of them: the
matcher's width window, not the pixels — the page is set in Calibri 1.02,
whose advances are not the modern Calibri's and which does not kern (the
user's rule for the old Windows fonts; tol0's calibri102 set lays "Lesley
Groff" out at 77.24 px against a 77-px bar, "Richard Barnett" 101.49 against
101.8, "Gregory Bledsoe" 106.95 against 107.5).

Across Recto's first 22 test documents (`node tools/verify-redactions.mjs`,
2026-09-05, dark edges judged, 5 pages read per document): 361 bars, 183 with
a candidate list — 4 unique, 1 tied, 88 no-evidence, 76 with every name
contradicted, 14 unscored. Before the dark edges judged the same documents
gave 0 unique, 106 no-evidence and 59 all-contradicted: the dark edge columns
turned no-evidence bars into contradictions (the list not containing the
truth — those bars hide e-mail addresses and IDs) and, on EFTA00382173, into
four unique names (one of them 1 consistent against 60 contradicted) and one
tie. The user tested and approved the result; the next improvements are on
Recto's side, first the redaction boxes drawn twice (the report scores the
same bar twice on that page).

Not built, by decision: document-level width comparison (the tester now
contradicts an overrun; a name that ends early is the matcher's call, on
`penFit`). Not built yet: the bar-padding prior.

**The bar's own rows (2026-09-05, last).** The tester now judges a bar's top
and bottom rows where they are this line's own — inside the box's columns,
within the band, where no neighbouring line inks the cell, and only when the
row's byte holds the majority of the row. It was built for the descenders (a
bar padded one row below the baseline shadows a `g`), and measured: every
real bar so far is padded past them (the memo's bars end a row below the
band, the reference's thirteen rows below), so the rows carried nothing on
any real document; on the bench they added 15 decoy contradictions on the
Courier page at no cost to the truth. Bars drawn tight to their text
(`--rows tight` on the bench) are the unsupported case, rows or no rows: the
reader fragments the box and a column shadowed on every row but one has no
corroborated byte. Recto's redaction boxes are drawn by hand or by the
refiner and are padded; the row evidence waits for a producer that is not. Shadow reads stay opt-in in the reader; the tester judges
dark edges on its own terms (a list, a byte of slack).
