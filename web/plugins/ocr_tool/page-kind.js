// Skip images dominated by midtones before running OCR. On one phone
// photo, the colour step alone froze the page for 152 seconds. The
// whole read took minutes. Treat transparent pixels as black, as the
// reader does.
//
// `OCRPageKind.judge(rgba, w, h)` returns `{ paper, near, dark, document }`.
// `paper` is the most common bright level. `near` is the share of pixels
// within `NEAR_LEVELS` of it. `dark` is the share at or below `DARK_MAX`.
// Require `near ≥ MIN_PAPER` and `near + dark ≥ MIN_PAGE`, except for
// black-and-white pages with large solid fills.
//
// On 345 document pages the minima were 0.365 and 0.823 respectively.
// The photos and wallpapers had `near ≤ 0.26` or `near + dark ≤ 0.75`.
(function (root) {
  'use strict';

  const NEAR_LEVELS = 24;    // a pixel this close to the paper's level is paper
  const DARK_MAX = 80;       // at or below: ink
  const MIN_PAPER = 0.3;     // a page has paper (a black or a dark picture has none)
  const MIN_PAGE = 0.78;     // and paper and ink are most of it (photographs: mid-tones)

  function judge(rgba, w, h) {
    const n = w * h, hist = new Uint32Array(256);
    // the reader's own gray: the mean of the three channels (engine/core.js gray)
    for (let i = 0; i < n * 4; i += 4) hist[((rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3 + 0.5) | 0]++;
    let paper = 128;
    for (let v = 129; v < 256; v++) if (hist[v] > hist[paper]) paper = v;
    let near = 0, dark = 0;
    for (let v = 0; v < 256; v++) {
      if (Math.abs(v - paper) <= NEAR_LEVELS) near += hist[v];
      else if (v <= DARK_MAX) dark += hist[v];
    }
    near /= Math.max(1, n);
    dark /= Math.max(1, n);
    // Solid bars can cover more than 70% of an otherwise ordinary page.
    // Demand sharp black and white peaks before relaxing the paper test.
    const bilevel = n > 0 && hist[255] >= n / 4 && hist[0] + hist[255] >= n * 0.95;
    return { paper, near: +near.toFixed(3), dark: +dark.toFixed(3),
      document: bilevel || (near >= MIN_PAPER && near + dark >= MIN_PAGE) };
  }

  root.OCRPageKind = { judge, NEAR_LEVELS, DARK_MAX, MIN_PAPER, MIN_PAGE };
})(typeof globalThis !== 'undefined' ? globalThis : this);
