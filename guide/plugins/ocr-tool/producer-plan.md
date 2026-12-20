# How the page images were made — plan for the next session

Written 2026-12-20. The goal is accuracy: the better we know every step
between a typed document and the page image in the corpus, the more of the
hidden text's position survives. This is a plan, not a result; every step
names how it is measured and when it is done.

## The chain, as far as it is known

```
source (Word, a browser's mail view, …)
  → PDF with text                      the producer's layout: where each pen goes
  → redaction boxes drawn over it      black rectangles, drawn last
  → page image at 96 dpi               MuPDF: glyphs on a ¼-px lattice, paths on a 17 × 15 grid
  → post-step on some pages            palette quantisation, the "linear" composite
  → new PDF: one image per page        + an invisible OCR text layer, no metadata, two revisions
```

| Step | What is known | Evidence | What is not |
|---|---|---|---|
| Layout | Three kinds: a browser (exact layout, pen by 1/1000 em, put back at kerned pairs, runs on 1/64 px); an unrounded pen; Word 365 "Save as PDF" (every advance rounded to 1/600 in) | 1,341 pages laid again, 95.4 % whole; the Word export read from its content stream | Which Word made the corpus's Word pages; what the 98 of 427 runs one unit off are; sizes other than 12 pt |
| Justification | Every space of a line alike; Word gives whole 1/600 in and one more to some, spread evenly | the same export; 122 of 128 stretches on the corpus's unrounded pages | Word's shrink limit on our pages; how a tab or a list label changes it |
| Redaction boxes | Black body, edges carry the box's partial coverage; real boxes pad the text by 0.38 px in the median | tol0 LAWS §8, §11; 147 real bars on 77 pages | **The tool's rule for where a box's edges go** |
| Image | MuPDF: tol0's rasterizer reproduces the glyphs byte for byte, and MuPDF 1.28's path filler the rectangles | `npm run certify:ftclone`, `certify:rect` in tol0 | Which version and settings; whether other renderers would fit as well |
| Wrapping | Page 612 × 810 pt on some documents, OCR layer in Helvetica / Times, no producer named | `recto-cli profile` | Who added the bottom strip and the stamp; the image's compression |

## What to find out, in the order of what it should give

### 1. The redaction tool's box rule — the second point we are missing

A bar with text on one side only has one exact point; the other edge is "the
black", known to a pixel and padded by an unknown amount. Two things suggest
the black is worth far more than that:

- A box's edge column is not black or white: it carries the box's coverage,
  and MuPDF fills paths on a 17 × 15 sub-sample grid (LAWS §11). So the
  edge's grey level says where the box's edge is **to 1/17 px**.
- Real boxes are tight (0.38 px in the median). A tool that redacts found
  text draws its box from the text's own rectangle — first glyph's origin,
  last glyph's advance, a fixed margin. If so, box edge minus text edge is a
  **constant per tool**, and the black gives the hidden text's end exactly.

Experiment: on every real bar between two pens (147 known; more with the
bulk reads), take the box's sub-pixel edges from its edge columns and
compare them with the text's edges as the page's rule lays them. Histogram
of (box edge − text edge), left and right, in px and in pt; the same for top
and bottom against the baseline (ascender and descender say the font size
the tool saw).

- **Done when** the differences fall into one or a few sharp values (a rule)
  or are shown to be spread (no rule: a person drew the boxes).
- **Gain if it holds:** 1,070 one-sided and 307 lone bars of the benchmark
  get a second point; a wrong text fits them 12–17 % of the time today, 2.4 %
  between two pens. Nothing else on this list is as large.
- The benchmark's own painted bars cannot test this (their padding is
  random by design); a tool-like painter is needed once the rule is known.

### 2. Which Word, and its exact advances

The corpus's affidavit and the Word 365 export disagree (`m` is 0.773 em on
the page, 0.78 in the export), and at 12 pt "1/600 in" and "1/100 em" are
the same number. Both are settled by exports made on purpose, not by more
pages:

- **Probe documents**, generated here as `.docx` (a script, no typing):
  each letter repeated across a line at every phase; the sizes 8 to 14 pt in
  half points; one paragraph per face (Times New Roman, Calibri, Arial,
  Courier New); justified lines with a right indent stepped a twip at a
  time; kerning on and off; tabs and list labels.
- **An export matrix**, run once on the Windows side by a script given to
  the user (Word automation): Save as PDF standard and minimum size, PDF/A,
  Print to PDF, compatibility modes 11, 12, 14 and 15, "use printer
  metrics" on and off. Each file named by its settings.
- Read with `recto-eval/tools/word-export.mjs` (summaries only — a stream is
  long), then rendered at 96 dpi and read by tol0, so a rule is tested the
  way the corpus pages are: on rasters.

- **Done when** one rule per Word setting lays every probe line, and one of
  them lays the affidavit's lines that no rule lays now (13 of 32).
- **Gain:** a rule for Word pages (recto-eval IMPROVEMENTS 25); typed text
  that lands on Word's pens.

### 3. The line as a constraint, not only the pens

A producer broke each line where it did for a reason. A hidden text that
would have pushed the line's last word to the next line, or left room for
the next line's first word, was not there. For a bar at the end of a ragged
line this bounds the hidden width from **both** sides — by one word's
length, not by a padding guess.

- WordCraft's notes hold Word's rule, measured: a justified line takes one
  more word when its spaces can shrink by at most a quarter (and by at most
  0.3337 + 0.215 / n of that word's width). Kerning only where the document
  asks for it. Both to be checked on our pages, then used.
- Experiment on open text first: how often does "greedy breaking at the
  column's width" reproduce the page's own line breaks, per producer?
- **Done when** the share is known (useful above ~98 %) and the bound is in
  the hole test for line-end bars. **Gain:** the 676 line-end bars.

### 4. The renderer: MuPDF for certain, and which

- A probe PDF rendered at 96 dpi by MuPDF (several versions and
  anti-aliasing levels), Poppler (`pdftoppm`), Ghostscript and Chrome's
  PDFium; each read back with tol0's laws. A table of who reproduces the pen
  lattice, the blend law and the 17 × 15 rectangle grid.
- The image stream of a few corpus pages: filter, bit depth, colour space,
  and for JPEG the quantisation tables (they name the encoder and quality).
- The bottom strip and the stamp: its face, its position, whether it is
  drawn before or after the boxes.
- **Done when** the table rules the other renderers out or does not.
  **Gain:** mostly certainty — and the box rule of step 1 depends on the
  rectangles being MuPDF's.

### 5. A producer named from the page

Today a page votes for a rule by which one lays its lines. With steps 1–4
there are independent marks: linear or hinted glyph sets, the pen's step,
the space after a link, the box rule, the image's compression. A page's
producer chain as a short label (`browser → tool A → MuPDF`), shown in the
panel and used to pick the rule where few lines can vote.

## Material

- **The Word files** (`…/Recources/Reversed Word`, also on the Windows side):
  five documents typed again — EFTA00009896, EFTA00038617, EFTA00173953,
  EFTA01150379, EFTA00018586 (whole, and pages 5–8) — Word 16, compatibility
  mode 15, one in mode 14. Faces: Times New Roman XP, Times, Calibri,
  Cambria, DejaVu Serif, Arial. Only two have PDF exports (EFTA00038617; the
  four of EFTA00018586). They hold the page scans as pictures (up to 2 MB):
  read them with scripts that print summaries, never whole.
- **WordCraft** (`github.com/storytold/wordcraft`, Rust, Apache-2.0): a
  clean-room word processor. It does not reproduce Word's pens, so it is no
  oracle for step 2. It is useful three ways: its `docs/layout-parity.md`
  records Word's line rules as measured in Word (step 3); `wordcraft-cli
  convert x.docx x.pdf` is a scriptable producer on Linux whose rule is open
  — a control for step 5; `wordcraft-cli inspect` reads a `.docx` as JSON.
- **LibreOffice** (`soffice`, installed): a real producer of pages like
  these, and a second control. **Ghostscript, Poppler, cargo**: installed.
- **What exists**: `recto-eval` (`recreate.mjs`, `bars.mjs`,
  `tools/word-export.mjs`), tol0's certified rasterizer and
  `engine/producer-rule.js`, `recto-cli profile`.

## Order for the session

1. Step 1's histogram on the real bars already read (an hour; it decides
   whether the rest of step 1 is worth building).
2. Generate the probe documents and write the export script for the Windows
   side (step 2) — so the exports can be made while the rest goes on.
3. Step 3's line-break check on open text; step 4's table.
4. Build what the measurements support, each against the 5,993 bars.

## Needed from the user

- Run the export script in Word on Windows, once (step 2).
- PDF exports of the three typed documents that have none.
- If known: which tools the releasing office used. Everything above is
  inference from the files.

## Not in this plan

Recreating a page's `.docx` — styles, tables, pictures. What is wanted is
where each pen stood, and the rule behind it.
