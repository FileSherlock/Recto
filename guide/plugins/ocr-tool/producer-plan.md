# How the page images were made — what is known, what to find out

Step 2, which Word and its exact advances, is done: Word 365's rule is known exactly, the
affidavit was printed by Word at 1200 dpi through Adobe's Distiller, and eighteen of 15,000
random documents were printed one way or another (`../recto-eval/probes/word/`: `SOURCE.md`,
`PRINTED.md`). The engine names the writer (`../tol0/engine/word-source.mjs`), and Recto measures
bars by it. Where Word breaks a line, part of step 3, is known too (`BREAKS.md` there). The rest
stands as planned: every step names how it is measured and when it is done.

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
| Layout | Three kinds: a browser (exact layout, pen by 1/1000 em, put back at kerned pairs, runs on 1/64 px); an unrounded pen; Word 365 "Save as PDF" (whole units of 1/600 in: Windows' device width of each glyph, following the exact layout to 1½ units) | 1,341 pages laid again, 95.4 % whole; Word's exports laid to the last digit | Which Word made the corpus's other Word pages |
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

### 3. The line as a constraint, not only the pens

A producer broke each line where it did for a reason. A hidden text that
would have pushed the line's last word to the next line, or left room for
the next line's first word, was not there. For a bar at the end of a ragged
line this bounds the hidden width from **both** sides — by one word's
length, not by a padding guess.

- Word's own rule is known (`../recto-eval/probes/word/BREAKS.md`, `takesWord` in tol0).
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

## Not in this plan

Recreating a page's `.docx` — styles, tables, pictures. What is wanted is
where each pen stood, and the rule behind it.
