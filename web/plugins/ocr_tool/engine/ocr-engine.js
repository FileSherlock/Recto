// ocr-engine.js — shared, DOM-free matcher core for the byte-exact blind
// reader. THE single implementation of the scanning physics (ink bands,
// baseline/font pinning, the left→right composite-aware scan, non-text
// object detection, space calibration) — consumed by BOTH
// tools/blind-read.mjs (Node CLI bench/gate) and src/blindocr.js (the
// browser/Recto app engine) via the same UMD wrapper core.js uses. Before
// this file existed the two callers each carried their own copy of this
// code and every engine change had to be made twice; now it is made once,
// here, and both callers pick it up.
//
// Callers own everything platform-specific: raster/page acquisition (CLI:
// tools/blind-read.mjs readGray from GRY1 files; app: canvas ImageData +
// blindocr.js whitenColored), the glyph dictionary loader (CLI:
// tools/glyph-bundle.mjs Buffer reader; app: blindocr.js DataView reader),
// union-pool grouping policy, the escalating multi-pass ladder, and output
// shaping (CLI: plain text + truth diff; app: box-positioned entries for the
// UI). This file owns only the page -> {lines, objects} scan.
//
// In-app certificate: a line is CLEAN when the scan explained every
// non-object ink pixel of its band byte-exactly through the proven blend law
// (dst = (dst·(256−e))>>8, e = cov + (cov>>7)) — fails.length === 0 and
// residual === 0. (The bench's MuPDF re-render cross-check is the same
// composition law applied in reverse.)
(function (root) {
  'use strict';

  // --union pool: one merged candidate list over all sets, so a single line
  // may mix fonts (bold "From:" label + regular value). Per-glyph `lin` keeps
  // each candidate on its own compositor law; byte-exact matching keeps
  // cross-font false hits out. Per-band font detection doesn't apply.
  function unionSets(sets) {
    const byPhy = new Map();
    let maxAsc = 0, maxDesc = 0;
    for (const s of sets) {
      maxAsc = Math.max(maxAsc, s.maxAsc); maxDesc = Math.max(maxDesc, s.maxDesc);
      for (const [phy, arr] of s.byPhy) {
        if (!byPhy.has(phy)) byPhy.set(phy, []);
        for (const g of arr) byPhy.get(phy).push({ ...g, lin: s.linear, src: s.name });
      }
    }
    return { name: sets.map(s => s.name).join('+'), sizePx: sets[0].sizePx, parts: sets.flatMap(s => s.parts ?? [s]),
      linear: sets.some(s => s.linear), fontFile: sets[0].fontFile, byPhy, maxAsc, maxDesc };
  }

  // ---- palette quantization ----
  // Some producers palettize the final page (v4.pdf, email.pdf P1): the page
  // byte is the nearest AVAILABLE gray to the ideal render, ties toward
  // darker. The available set is read off the page itself (every actual page
  // byte is present by construction, palette grays are fixpoints). Scan
  // canvases stay in ORIGINAL space — the producer quantized once, at the end
  // — and every prediction-vs-page compare goes through this map.
  // exclude: pixels left out of the "available" set — by default the pixels
  // colourInk read as coverage (page.converted), whose bytes the producer
  // never quantized as gray. Every consumer (the reader, Recto's pixel view)
  // then builds the SAME map for a page.
  function quantMap(page, exclude = page.converted || null) {
    if (page.rgbQuant && exclude === (page.converted || null)) return page.rgbQuant;
    const seen = new Uint8Array(256);
    if (exclude) { for (let i = 0; i < page.gray.length; i++) if (!exclude[i]) seen[page.gray[i]] = 1; }
    else for (const v of page.gray) seen[v] = 1;
    const avail = [];
    for (let v = 0; v < 256; v++) if (seen[v]) avail.push(v);
    const Q = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      let best = avail[0];
      for (const a of avail) {
        const d = Math.abs(a - v), bd = Math.abs(best - v);
        if (d < bd || (d === bd && a < best)) best = a;
      }
      Q[v] = best;
    }
    return Q;
  }

  // An indexed colour image may have nearly neutral entries (e.g. 60,60,61).
  // Choosing the nearest rounded gray can then give a different answer from
  // choosing the nearest RGB triplet and rounding its gray. Recover the latter
  // while we still have the source pixels. No palette assumption for continuous
  // colour, or for a palette without white paper.
  // the palette's entry for every neutral gray 0..255, as 0xrrggbb: the nearest
  // colour, the darker of two as near
  function nearestToGray(palette) {
    const near = new Int32Array(256);
    for (let v = 0; v < 256; v++) {
      let distance = Infinity, sum = Infinity;
      for (const c of palette) {
        const r = c >> 16, g = (c >> 8) & 255, b = c & 255;
        const d = (r - v) ** 2 + (g - v) ** 2 + (b - v) ** 2;
        if (d < distance || (d === distance && r + g + b < sum)) {
          distance = d;
          sum = r + g + b;
          near[v] = c;
        }
      }
    }
    return near;
  }
  function rgbQuantMap(rgba) {
    const palette = new Set();
    let colour = false;
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (r !== g || g !== b) colour = true;
      palette.add((r << 16) | (g << 8) | b);
      if (palette.size > 256) return null;
    }
    if (!colour || !palette.has(0xffffff)) return null;
    return Uint8Array.from(nearestToGray(palette), c => Math.round(((c >> 16) + ((c >> 8) & 255) + (c & 255)) / 3));
  }

  // ---- what a page pixel accepts (LAWS §2, §4, §9) ----
  // Every compare in the scanner asks one question: may a glyph predict this
  // black-ink byte at this pixel? Two answers, and ONE place that knows which
  // applies:
  //   plain gray   the page byte itself, through the palette map (§4);
  //   coloured     a RANGE — the producer composited the pen over white and
  //                quantized the page in COLOUR, so the colour that survives
  //                is consistent with a SET of coverages, not one (§9). The
  //                range is page.bandLo/bandHi, built by colourInk; on a page
  //                that was never quantized it collapses to a single byte.
  // "darker" is the other half of the question: the page is darker than the
  // prediction, so a later glyph may still explain it (held pending).
  function acceptor(page, QUANT) {
    const g = page.gray, q = QUANT ? v => QUANT[v] : v => v;
    const conv = page.converted, lo = page.bandLo, hi = page.bandHi;
    if (!conv || !lo || !hi) return {
      ok: (i, p, t) => Math.abs(q(p) - g[i]) <= t,
      darker: (i, p, t) => g[i] < q(p) - t,
    };
    return {
      ok: (i, p, t) => (conv[i] ? p >= lo[i] - t && p <= hi[i] + t : Math.abs(q(p) - g[i]) <= t),
      darker: (i, p, t) => (conv[i] ? p - t > hi[i] : g[i] < q(p) - t),
    };
  }

  // ---- the browser's icon for a missing picture (docs/LAWS.md §16) ----
  // A mail printed from a browser shows this where a picture could not be loaded:
  // gray outline, light blue sky, green hill, 16 × 16. It is one picture, copied
  // here from pages of fewer than 256 colours, where nothing was reduced (25 prints
  // in 12 documents, the same bytes). On a page of 256 colours its pixels are what
  // the producer's palette step makes of it, another set on every page.
  const MISSING_PICTURE = Int32Array.from([
    'a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 a3a3a3 aaaaaa fafafa ffffff ffffff ffffff',
    'a2a2a3 e3e7ec f1f6fe f1f6fe f1f6fe f1f6fe f1f6fe f1f6fe f1f6fe f1f6fd b2b4b6 9c9c9d 9f9f9f f9f9f9 ffffff ffffff',
    'a1a1a2 d7deeb dde8fb dae6fb dae6fb dae6fb dae6fb dae6fb dae6fb dee9fa adb0b5 d0d0d0 d5d5d6 99999a f7f7f7 ffffff',
    'a0a0a0 d0dbeb d2e1fa cedef9 e3ecfb ffffff f5f8fd cedef9 cedef9 d6e2f8 aaaeb4 d0d0d0 ffffff e1e1e1 989898 f5f5f5',
    '9e9e9f cfdaeb d1e0f9 e9f0fb ffffff ffffff ffffff fbfcfe d0dff8 d5e1f8 a6aab1 919191 919191 919191 939393 9e9e9f',
    '9d9d9e cfd9eb f3f7fe ffffff ffffff ffffff ffffff fbfcfe ceddf7 cddbf3 dde7f8 eaf0fb eef3fc eff4fc e2e6ec 9d9d9e',
    '9b9b9c ced8ea cedef7 c9daf5 c9daf5 c9daf5 c9daf5 c9daf5 c9daf5 cbdbf5 d0def6 d3e1f7 d5e2f7 d9e5f8 d5dcea 9b9b9c',
    '9a9a9b cdd7e9 cbdcf6 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 c6d8f4 cbdcf6 cdd7e9 9a9a9b',
    '989899 cbd7e9 cadbf5 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 c5d6f3 cadaf5 dce6f6 ffffff',
    '969697 cbd6e9 c9d9f5 c3d4f3 c3d4f3 c2d4f2 bed2eb b1ced4 b3ced8 c0d3ee c3d4f3 c3d4f3 c3d4f3 d7e2f6 ffffff ffffff',
    '959596 cad5e8 c7d7f3 c0d1f0 b1ccd7 88bc8f 56a938 58ae39 58ae39 69b257 9cc4b2 b9cee5 dbe5f6 ffffff ffffff ffffff',
    '939394 c9d4e8 c5d6f3 a4c7c3 78b873 58ae39 58ae39 58ae39 58ae39 58ae39 5bae3f c7e0c7 ffffff ffffff eeeff0 939394',
    '929293 c9d4e8 aececa 76b76f 58ae39 58ae39 58ae39 58ae39 58ae39 58ae39 cbe6c2 ffffff ffffff eaf2f2 c9d4e8 929293',
    '909092 bcced6 7fbe78 5bae3e 58ae39 58ae39 58ae39 58ae39 58ae39 e0f0da ffffff ffffff bcddb4 8dc292 c7d3e6 909092',
    '8f8f90 80b577 63b34a 58ae39 58ae39 58ae39 58ae39 62b345 f4f9f2 ffffff ffffff a7ca9b 58ae39 68b552 8dbb8c 8d908e',
    '868687 838384 838384 838384 838384 838384 959e92 ffffff ffffff ffffff a9a9aa 838384 838384 838384 848485 8a8b8b',
  ].join(' ').split(' '), v => parseInt(v, 16));
  /**
   * missingPictures(page) → [{x, y}]: where the icon stands and every one of its 256
   * pixels is the original's, or the page's palette step of it. Never "about the
   * same": what the step does not explain stays on the page as ink. A look at every
   * sixteenth pixel finds the hill, so that a page without one costs nothing.
   */
  function missingPictures(page) {
    const { w, h, rgb } = page, found = [];
    if (!rgb) return found;
    const green = i => rgb[i + 1] > rgb[i] + 40 && rgb[i + 1] > rgb[i + 2] + 40;
    const at = (x, y) => { const i = 3 * (y * w + x); return rgb[i] << 16 | rgb[i + 1] << 8 | rgb[i + 2]; };
    // near enough to be worth the exact look (the palette step moves a channel by 28 at most)
    const alike = (X, Y) => {
      for (let k = 0; k < 256; k++) {
        const a = at(X + (k & 15), Y + (k >> 4)), b = MISSING_PICTURE[k];
        if (Math.abs((a >> 16) - (b >> 16)) > 40 || Math.abs((a >> 8 & 255) - (b >> 8 & 255)) > 40 || Math.abs((a & 255) - (b & 255)) > 40) return false;
      }
      return true;
    };
    const exact = (X, Y) => {
      let same = true;
      for (let k = 0; same && k < 256; k++) same = at(X + (k & 15), Y + (k >> 4)) === MISSING_PICTURE[k];
      const palette = same ? null : pagePalette(page);
      if (!palette) return same;
      const y0 = Math.max(0, Y - 14), y1 = Math.min(h, Y + 30), ideal = new Int32Array((y1 - y0) * w);
      for (let i = 0; i < ideal.length; i++) ideal[i] = palette.colours[palette.index[y0 * w + i]];
      for (let k = 0; k < 256; k++) ideal[(Y - y0 + (k >> 4)) * w + X + (k & 15)] = MISSING_PICTURE[k];
      const out = producerPalette(palette, ideal, w, y0);
      for (let k = 0; k < 256; k++) { const i = (Y + (k >> 4)) * w + X + (k & 15); if (out[i - y0 * w] !== palette.index[i]) return false; }
      return true;
    };
    // the hill is green on columns 4-7 of rows 11-14: one pixel of it on every 4 × 4 grid
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      if (!green(3 * (y * w + x)) || found.some(q => x >= q.x && x < q.x + 16 && y >= q.y && y < q.y + 16)) continue;
      search: for (let r = 11; r < 15; r++) for (let c = 4; c < 8; c++) {
        const X = x - c, Y = y - r;
        if (X < 0 || Y < 0 || X + 16 > w || Y + 16 > h || !alike(X, Y)) continue;
        if (exact(X, Y)) found.push({ x: X, y: Y });
        break search;
      }
    }
    return found;
  }

  // ---- non-text objects (rules, redaction boxes) ----
  /** the byte that most of the cells [from, to) hold: the shade of a rule, along its row */
  function shadeOf(gray, from, to) {
    const n = new Map(); let shade = 255, most = 0;
    for (let i = from; i < to; i++) { const v = gray[i], c = (n.get(v) ?? 0) + 1; n.set(v, c); if (c > most) { most = c; shade = v; } }
    return shade;
  }
  // Long near-solid horizontal ink runs cannot be glyphs. Thin groups (≤4 rows)
  // are rules/underlines, tall groups are boxes. Their pixels (padded for AA
  // edges) become a page-level don't-care mask: banding ignores them, and the
  // scanner neither fails on them nor hallucinates glyphs inside them.
  function detectObjects(page) {
    const { w, h, gray } = page;
    // light rules (HTML blockquote quote bars, decorative separators): a long
    // strictly-contiguous run of NEAR-CONSTANT light gray (min ≥160 — darker is
    // the dark-run rule's job — and max−min ≤ 8) is a rule regardless of
    // darkness. Text can never fake it: blank inter-line rows/columns break
    // runs long before 40px (glyph stacks are ~15 rows) and glyph AA never
    // holds one value for 40px.
    // All five run detectors (long dark row runs, light row rules, short dark
    // runs, dark vertical runs, light vertical rules) share ONE row-major pass:
    // each page byte is read once, in memory order, and drives the row-local
    // state machines plus per-column state arrays. (They used to be five
    // separate full-page scans — two of them column-major with a stride-w
    // access pattern, and the light-rule scans went through a per-pixel
    // accessor closure that was megamorphic across the two orientations;
    // together over a quarter of a whole-document read.) Detection semantics
    // and push/sort ordering are unchanged: dark and light runs can never tie
    // on a start pixel (disjoint gray classes), so the sorts below see the
    // same order as the old append-then-sort structure.
    const rows = [];                                      // long dark runs + light rules, per row
    const shortRuns = [];                                 // strict 10–39px dark runs (boxes)
    const vcols = [];                                     // vertical dark runs + light rules
    const vdS = new Int32Array(w).fill(-1), vdGap = new Int32Array(w);
    const vlS = new Int32Array(w).fill(-1), vlMn = new Int32Array(w), vlMx = new Int32Array(w);
    const shortV = [];                                    // light vertical runs of 15–39 px and one byte: quote bars? (below)
    // a light vertical run of 15 px or more ends above row y (asked there, not here:
    // nearly every run is a letter's edge and shorter, and a call for each costs)
    const lightEnds = (x, y) => {
      if (y - vlS[x] >= 40) vcols.push({ x, y0: vlS[x], y1: y });
      else if (vlMn[x] === vlMx[x]) shortV.push({ x, y0: vlS[x], y1: y, short: true });
    };
    // ---- white-word fast path ----
    // A white pixel's effect on every machine is fixed: the row machines are
    // all quiescent (-1) after at most two whites (dark bridges one gap; light
    // and short close on the first), and a white pixel changes a COLUMN
    // machine only if that column has an open run. So: view the page 4 bytes
    // at a time; when a word is 0xFFFFFFFF and the row machines are idle, the
    // only work left is closing open column runs — tracked in a bitset, so
    // idle columns (margins: most of the page) cost one bit test. Runs close
    // at the same (x,y) as the per-pixel code, so rows/shortRuns/vcols come
    // out identical (a shortRun can only ever close per-pixel: sS open means
    // the word wasn't all-white, and the first white after it is per-pixel).
    const len = w * h;
    let wsrc = gray;
    if (gray.byteOffset & 3) { wsrc = new Uint8Array((len + 3) & ~3); wsrc.set(gray); }
    const words = new Uint32Array(wsrc.buffer, wsrc.byteOffset, len >> 2);
    const colAct = new Uint32Array((w + 31) >> 5);        // superset of columns with open runs
    // raw ink runs (gray<255, no mask knowledge yet), harvested by THIS scan
    // so the dust pass below never rereads the page. Flat typed arrays, grown
    // by doubling: [aX0,aX1] inclusive, row aY, run min byte aMin.
    let aCap = 4096, nRaw = 0;
    let aX0 = new Int32Array(aCap), aX1 = new Int32Array(aCap),
      aY = new Int32Array(aCap), aMin = new Int32Array(aCap);
    const aGrow = () => { aCap *= 2;
      const g2 = (a) => { const b = new Int32Array(aCap); b.set(a); return b; };
      aX0 = g2(aX0); aX1 = g2(aX1); aY = g2(aY); aMin = g2(aMin); };
    // A ROW OF SIGNS IS NO RULE. `----------`, `*****` and `=====` join to a dark run of 40 px, whole or across gaps of one
    // pixel, and 119 of 3,619 certified documents lacked such a row with not a word (2026-12-29). A drawn line holds its
    // colour for 16 px somewhere; theirs changes every few. And they stand on paper, a sign high: the dark rows of a
    // photograph or of bold letters stay what they were
    // (nor is a dotted line a row of signs: dots of one or two pixels, all of one byte. Between two signs next to no ink is left: 0.62 of the
    // darkest pixel's at most, for `-=*~+` in every set. A run paler nowhere is a stroke, typed only if it has seams, below)
    const signRows = [];
    const signsInARow = (y, x0, x1) => {
      const off = y * w; let dots = true, mn = 255, mx = 0;
      for (let x = x0, n = 0; x < x1 && dots; x++) { const v = gray[off + x]; if (v >= 160) n = 0; else if (v !== gray[off + x0] || ++n > 2) dots = false; }
      if (dots) return false;
      for (let x = x0 + 1; x < x1 - 1; x++) { const v = gray[off + x]; if (v < mn) mn = v; if (v > mx) mx = v; }
      if (255 - mx > 0.64 * (255 - mn)) return false;
      for (let x = x0, from = x0; x < x1; x++) { if (Math.abs(gray[off + x] - gray[off + from]) > 6) from = x; if (x - from >= 15) return false; }
      const paper = r => { if (r < 0 || r >= h) return true; for (let x = x0, i = r * w + x0; x < x1; x++, i++) if (gray[i] !== 255) return false; return true; };
      let up = 0, down = 0; while (up <= 6 && !paper(y - 1 - up)) up++; while (up + down <= 8 && !paper(y + 1 + down)) down++;
      if (up > 6 || up + down > 8) return false;
      const gaps = []; for (let x = x0 + 1; x < x1 - 1; x++) if (255 - gray[off + x] <= 0.64 * (255 - mn)) { const e = x; while (x < x1 - 1 && 255 - gray[off + x] <= 0.64 * (255 - mn)) x++; gaps.push((e + x - 1) / 2); }
      if (evenSteps(gaps, x0, x1)) signRows.push({ y, a: x0, b: x1 }); return true;
    };
    const whiteCol = (x, y) => {                          // one white pixel, column machines only
      if (vdS[x] >= 0 && ++vdGap[x] > 1) {
        if (y - vdGap[x] + 1 - vdS[x] >= 40) vcols.push({ x, y0: vdS[x], y1: y - vdGap[x] + 1 });
        vdS[x] = -1; vdGap[x] = 0;
      }
      if (vlS[x] >= 0) { if (y - vlS[x] >= 15) lightEnds(x, y); vlS[x] = -1; }
      if (vdS[x] < 0 && vlS[x] < 0) colAct[x >> 5] &= ~(1 << (x & 31));
    };
    for (let y = 0; y <= h; y++) {                        // y == h: column sentinel row
      const off = y * w, rowLive = y < h;
      let dS = -1, dGap = 0;                              // dark row run (≤1px gaps bridged)
      let lS = -1, lMn = 0, lMx = 0;                      // light near-constant row run
      let sS = -1;                                        // short dark run (strict)
      let aO = -1, aMn = 255;                             // raw ink run (any v<255)
      for (let x = 0; x <= w; x++) {                      // x == w: row sentinel column
        if (rowLive && dS < 0 && lS < 0 && sS < 0 && ((off + x) & 3) === 0) {
          while (x + 4 <= w && words[(off + x) >> 2] === 0xFFFFFFFF) {
            if (colAct[x >> 5] | (colAct[(x + 3) >> 5])) {
              for (let k = 0; k < 4; k++) {
                const xx = x + k;
                if (colAct[xx >> 5] & (1 << (xx & 31))) whiteCol(xx, y);
              }
            }
            x += 4;
          }
        }
        const v = rowLive && x < w ? gray[off + x] : 255;
        if (rowLive) {
          // raw ink run (closes on the FIRST white — before the fast path can
          // engage, so a skipped span never hides an open run)
          if (v < 255) { if (aO < 0) { aO = x; aMn = v; } else if (v < aMn) aMn = v; }
          else if (aO >= 0) {
            if (nRaw === aCap) aGrow();
            aX0[nRaw] = aO; aX1[nRaw] = x - 1; aY[nRaw] = y; aMin[nRaw] = aMn; nRaw++;
            aO = -1;
          }
          const dark = x < w && v < 160;
          if (dark) { if (dS < 0) dS = x; dGap = 0; }
          // the sentinel column closes a run however short its gap: a run
          // that reaches the page's right edge has one blank (the sentinel)
          // after it, never two, and was silently dropped — a full-width
          // separator (EFTA01987274 y218) was no rule at all
          else if (dS >= 0 && (++dGap > 1 || x === w)) {
            if (x - dGap + 1 - dS >= 40 && !signsInARow(y, dS, x - dGap + 1)) rows.push({ y, x0: dS, x1: x - dGap + 1, dark: true });
            dS = -1; dGap = 0;
          }
          if (v >= 255 || v < 160) {
            if (lS >= 0 && x - lS >= 40) rows.push({ y, x0: lS, x1: x });
            lS = -1;
          } else {
            if (lS >= 0 && Math.max(lMx, v) - Math.min(lMn, v) > 8) {
              if (x - lS >= 40) rows.push({ y, x0: lS, x1: x });
              lS = -1;
            }
            if (lS < 0) { lS = x; lMn = lMx = v; }
            else { lMn = Math.min(lMn, v); lMx = Math.max(lMx, v); }
          }
          if (dark) { if (sS < 0) sS = x; }
          else if (sS >= 0) {
            if (x - sS >= 9) shortRuns.push({ y, x0: sS, x1: x, wide: x - sS >= 40 });
            sS = -1;
          }
        }
        if (x < w) {                                      // column state machines
          if (v < 255) colAct[x >> 5] |= 1 << (x & 31);   // may open a run: track for fast path
          const vdark = rowLive && v < 160;
          if (vdark) { if (vdS[x] < 0) vdS[x] = y; vdGap[x] = 0; }
          else if (vdS[x] >= 0 && (++vdGap[x] > 1 || !rowLive)) {   // the sentinel row closes it (as the column above)
            if (y - vdGap[x] + 1 - vdS[x] >= 40) vcols.push({ x, y0: vdS[x], y1: y - vdGap[x] + 1 });
            vdS[x] = -1; vdGap[x] = 0;
          }
          if (v >= 255 || v < 160) {
            if (vlS[x] >= 0) { if (y - vlS[x] >= 15) lightEnds(x, y); vlS[x] = -1; }
          } else {
            if (vlS[x] >= 0 && Math.max(vlMx[x], v) - Math.min(vlMn[x], v) > 8) { if (y - vlS[x] >= 15) lightEnds(x, y); vlS[x] = -1; }
            if (vlS[x] < 0) { vlS[x] = y; vlMn[x] = vlMx[x] = v; }
            else { vlMn[x] = Math.min(vlMn[x], v); vlMx[x] = Math.max(vlMx[x], v); }
          }
        }
      }
    }
    // Typed underscores are a stroke too (typedStroke), one to three rows high on paper; a comma's tail or the foot of a `/` may stand over
    // its end. In Times on a mail's left margin its rows are 51 and 115 of 255: the pale one was a rule and its margin took the
    // other, 36 rows on 24 certified documents. So each row of a stroke is asked, and beside a row of signs a pale one is its soft edge
    // (A bar that stands on the row has no say in it and is no line of paper either: `Name: ____███` was one dark run with the bar's
    // row, a rule, and a line was certified without its underscores. What is left of such a run is the bar's)
    if (rows.length) {
      const black = (x, y) => { if (y < 0 || y >= h || gray[y * w + x] > 24) return false; let n = 1; for (const d of [-w, w]) for (let i = y * w + x + d; n < 5 && i >= 0 && i < len && gray[i] <= 24; i += d) n++; return n >= 5; };
      // (its soft sides and its soft first and last row are the bar's too)
      const known = new Uint8Array(len);                 // (asked often: 1 no, 2 yes)
      const bar = (x, y) => { const i = y * w + x; if (!known[i]) { known[i] = 1; for (let v = y - 1; v <= y + 1; v++) for (let u = x - 1; u <= x + 1; u++) if (u >= 0 && u < w && black(u, v)) known[i] = 2; } return known[i] === 2; };
      const paper = (y, x0, x1) => { if (y < 0 || y >= h) return true; for (let x = x0; x < x1; x++) if (gray[y * w + x] !== 255 && !bar(x, y)) return false; return true; };
      const signs = [...signRows], asked = new Set();
      for (const r of rows) {
        let mid = (r.x0 + r.x1) >> 1;
        if (bar(mid, r.y)) {                             // (the middle of the longest piece beside the bars)
          let most = 0; for (let x = r.x0, from = -1; x <= r.x1; x++) { if (x < r.x1 && !bar(x, r.y)) { if (from < 0) from = x; } else if (from >= 0) { if (x - from > most) { most = x - from; mid = (from + x) >> 1; } from = -1; } }
          if (most < 14) continue;
        }
        // (its rows end where a bar's begin: 40 underscores right over the next line's bar were a rule, and 20 of them certified. EFTA00338580)
        let top = r.y, bot = r.y + 1; while (r.y - top < 3 && top > 0 && gray[(top - 1) * w + mid] < 255 && !bar(mid, top - 1)) top--; while (bot - top < 4 && bot < h && gray[bot * w + mid] < 255 && !bar(mid, bot)) bot++;
        for (let y = top; bot - top < 4 && y < bot; y++) {
          const off = y * w; let a = mid, b = mid + 1; if (gray[off + mid] > 243) continue;
          while (a > 0 && gray[off + a - 1] < 255) a--; while (b < w && gray[off + b] < 255) b++;
          if (asked.has(off + a)) continue; asked.add(off + a);
          const from = a, to = b; while (a < b && bar(a, y)) a++; while (b > a && bar(b - 1, y)) b--;
          let s = typedStroke(gray, w, y, a, b, i => bar(i - off, y), a > from || b < to), up = 0, down = 0;
          // (or a bar stands in the run and other ink touches it on its far side: the piece up to the bar)
          if (!s) { let p = mid, q = mid; while (p > a && !bar(p - 1, y)) p--; while (q < b && !bar(q, y)) q++; if (q > p && (p > a || q < b)) s = typedStroke(gray, w, y, p, q, null, true); }
          if (!s) continue;
          while (up < 3 && !paper(y - 1 - up, s.a + 4, s.b - 4)) up++; while (up + down < 3 && !paper(y + 1 + down, s.a + 4, s.b - 4)) down++;
          if (up + down < 3) signs.push({ y, a: s.a, b: s.b });
        }
      }
      if (signs.length) {
        const left = [];
        for (const r of rows) {
          // (what stands over a bar on the signs' row has no say for their soft row either)
          const seen = (a, b, y) => { let n = 0; for (let x = Math.max(a, r.x0); x < Math.min(b, r.x1); x++) if (!bar(x, r.y) && !bar(x, y)) n++; return n; };
          if (!signs.some(s => Math.abs(s.y - r.y) <= 2 && seen(s.a, s.b, s.y) > 0.8 * seen(r.x0, r.x1, s.y))) { left.push(r); continue; }
          for (let x = r.x0, from = -1; x <= r.x1; x++) if (x < r.x1 && bar(x, r.y)) { if (from < 0) from = x; } else if (from >= 0) { if (x - from >= 40) left.push({ ...r, x0: from, x1: x }); from = -1; }
        }
        rows.length = 0; for (const r of left) rows.push(r);
      }
    }
    rows.sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const objects = [];
    for (const r of rows) {
      const o = objects.find(o => o.y1 === r.y &&
        Math.min(o.x1, r.x1) - Math.max(o.x0, r.x0) > 0.8 * Math.min(o.x1 - o.x0, r.x1 - r.x0));
      if (o) { o.y1 = r.y + 1; o.x0 = Math.min(o.x0, r.x0); o.x1 = Math.max(o.x1, r.x1); }
      else objects.push({ y0: r.y, y1: r.y + 1, x0: r.x0, x1: r.x1 });
    }
    // small solid boxes (inline redactions narrower than the 40px run rule):
    // a stack of ≥8 rows whose STRICTLY-contiguous dark runs share one x-extent
    // (±1) is a filled box — text can't fake it: letter interiors break the
    // contiguity, and no glyph stack holds one constant extent for 8 rows
    // (x-height spans ~7). Runs 9–39 px start a stack — 9 is a one-character
    // inline redaction at times16 (EFTA00679795 p7: byte-0 core x=650–656 under
    // constant AA edges 104/150, held for 17 rows), and a 9px run cannot be
    // glyph ink because every glyph that wide carries a counter that breaks the
    // contiguity. ≥40 is the main rule's job, so a WIDE run may only CONTINUE
    // a stack whose extent it fully covers
    // and never starts one or moves an edge. A glyph touching a box's side fuses
    // with it into one over-40 run for those rows (EFTA00631967 p2 block B,
    // y=212), and dropping that row split an 18-row box into 13 + 4 — the 4 then
    // fell under the ≥8 floor and the bottom of the box went unmasked. A row
    // that is solid dark clear across an already-proven box extent is a box row
    // whatever else is fused onto its end.
    // Rows join a stack when their extents agree within 3 px on each side
    // (2026-09-05; it was ±1): a glyph glued to a box's edge — under a dark
    // edge, or composited under a light one — is strictly contiguous with
    // the body on its own rows and moved that row's extent by 1–3 px, and
    // those rows used to break the stack in two halves under the 8-row
    // floor (a 34-px bar over "VISA", leaked by two columns, had no box at
    // all). The box's extent is the MODE of its rows' extents, per edge: the
    // body's, not the first row's and not the glyph's. Text still cannot
    // fake it — a strictly contiguous 9-px-plus run holding to ±3 for 8
    // rows is a solid blob, and no glyph is one.
    const stacks = [];
    const flatRun = r => {                                 // one byte along the run (±12): a drawn edge, not a glyph
      let mn = 255, mx = 0;
      for (let x = r.x0, o = r.y * w; x < r.x1; x++) { const v = gray[o + x]; if (v < mn) mn = v; if (v > mx) mx = v; }
      return mx - mn <= 24;
    };
    for (const r of shortRuns) {
      const g = stacks.find(g => g.y1 === r.y && (r.wide
        ? r.x0 <= g.x0 + 1 && r.x1 >= g.x1 - 1 &&
          (g.flat || Math.abs(r.x0 - g.x0) <= 1 || Math.abs(r.x1 - g.x1) <= 1)
        : Math.abs(g.x0 - r.x0) <= 3 && Math.abs(g.x1 - r.x1) <= 3));
      if (g) { g.y1 = r.y + 1; if (!r.wide) { g.exts.push([r.x0, r.x1]); g.flat &&= flatRun(r); } }
      else if (!r.wide) stacks.push({ y0: r.y, y1: r.y + 1, x0: r.x0, x1: r.x1, exts: [[r.x0, r.x1]], flat: flatRun(r) });
    }
    // A wide row continues a stack as a glyph fused to ONE of its sides does
    // — it keeps the stack's other edge — or when the stack's own rows are a
    // drawn rectangle's, one byte along each (a bar drawn a row above the
    // bars it overlaps: its top row, then their fused rows; EFTA00783084 p5
    // y184, EFTA00162435 p1 y75 — that box masks the dark top row the `(`
    // above sits on). A glyph's top peeking out of a bar is neither: its row
    // runs 158, 62, 82, 96, 46 …, and the bar's rows passing it on both
    // sides carried that 9-px "box" 8 rows down (EFTA01987274 y250,
    // `To: █████`; a consumer then cut the bar in three around it).
    const modeOf = (exts, k) => {
      const n = new Map();
      for (const e of exts) n.set(e[k], (n.get(e[k]) ?? 0) + 1);
      let best = null;
      for (const [v, c] of n) if (!best || c > best[1]) best = [v, c];
      return best[0];
    };
    // `sb` marks a small box as STACK-born: its extent is evidence from
    // shortRuns, not from `rows`, which the box-extent pass below relies on.
    // The 8-row floor is for runs a glyph could almost make. A bar over 8-pt
    // text is shorter — EFTA01987274 y115, `From: ███`, 39 × 7: under the
    // 40-px run rule and under the floor, it had no object at all — so a
    // stack of 5–7 rows is a box when it is DRAWN: 12 px or wider, every row
    // on the same extent (±1, not the ±3 a touching glyph needs), and both
    // sides straight — the column beside each holds one byte down the stack
    // (paper, or the rectangle's soft edge: 135 left, 165 right there),
    // one row spared — and paper past one of its long sides, two rows of it
    // (the text it covers shows on the other; a white letter's arm is one
    // row or two, then the plate again). That keeps out what such a stack
    // mostly is: a piece of dark plate between white letters, a stroke of a
    // big letter, bold scanned text fused solid, a patch of photograph —
    // their sides follow whatever shape is beside them, and they sit in
    // more of it.
    const paperRow = (y, x0, x1) => {                     // the row is paper over 60 % of the run
      if (y < 0 || y >= h) return true;
      let n = 0;
      for (let x = x0; x < x1; x++) if (gray[y * w + x] > 160) n++;
      return n >= 0.6 * (x1 - x0);
    };
    const straightSide = (x, y0, y1) => {
      if (x < 0 || x >= w) return true;
      const n = new Map();
      for (let y = y0; y < y1; y++) { const v = gray[y * w + x] >> 3; n.set(v, (n.get(v) ?? 0) + 1); }
      let best = 0;
      for (const [v, c] of n) best = Math.max(best, c + (n.get(v - 1) ?? 0) + (n.get(v + 1) ?? 0));
      return best >= y1 - y0 - 1;
    };
    for (const g of stacks) {
      const n = g.y1 - g.y0, x0 = modeOf(g.exts, 0), x1 = modeOf(g.exts, 1);
      if (n < 8 && !(n >= 5 && x1 - x0 >= 12 &&
          g.exts.every(e => Math.abs(e[0] - x0) <= 1 && Math.abs(e[1] - x1) <= 1) &&
          straightSide(x0 - 1, g.y0, g.y1) && straightSide(x1, g.y0, g.y1) &&
          ((paperRow(g.y0 - 3, x0, x1) && paperRow(g.y0 - 2, x0, x1)) ||
           (paperRow(g.y1 + 1, x0, x1) && paperRow(g.y1 + 2, x0, x1))))) continue;
      objects.push({ sb: true, y0: g.y0, y1: g.y1, x0, x1 });
    }
    // SHORT QUOTE BARS. A mail program draws a gray bar beside a quoted mail, one
    // pixel wide and as tall as the quote; beside one or two lines (18 or 36 px of
    // Times 12 pt) it was under the 40-px rule and left a □ on them. Under 40 px
    // the length alone proves nothing, so the bar has to be all of this:
    //  - one byte from end to end, on its own column: white left and right of
    //    every row. It ends on paper, or in something that lies right across it or
    //    begins there and is 30 px wide: a redaction over the margin cuts the bar
    //    of a long quote into pieces;
    //  - with paper around it, 10 px to the left and 5 to the right (measured: the
    //    text 7 px off or more, a redaction 6, the next bar of a quote in a quote 12);
    //  - above the text beside it: no letter on its first two rows for 40 px. A bar
    //    is a line box high, a letter less. (Ink that goes on for 15 rows from
    //    there is no letter: the inner bar of a quote in a quote, a redaction.)
    // Measured on pages and on `|`, `l`, `I`, `1` and `¶` of every set in eight
    // grays (docs/LAWS.md §15): no letter is hidden, because its stroke fades out
    // at the ends and stands closer to its neighbours.
    const lostColour = page.whitened ?? null;             // colour taken off the page was ink, no paper
    const inked = (x, y) => x >= 0 && x < w && y >= 0 && y < h && (gray[y * w + x] !== 255 || (lostColour !== null && lostColour[y * w + x] === 1));
    for (const { x, y0, y1, short } of shortV) {
      const across = y => { let a = x, b = x; while (b - x < 30 && inked(b, y)) b++; while (x - a < 30 && inked(a, y)) a--; return b - a > 30 || (x - a > 3 && b - x > 3); };
      const ends = y => across(y) || !(inked(x - 1, y) || inked(x, y) || inked(x + 1, y));
      const letter = (x, y) => { let n = 0; while (n < 15 && inked(x, y + n)) n++; return n > 0 && n < 15; };
      let alone = ends(y0 - 1) && ends(y1);
      for (let y = y0; alone && y < y1; y++) for (let k = -10; alone && k <= 5; k++) if (k && inked(x + k, y)) alone = false;
      for (let y = y0; alone && y < y0 + 2; y++) for (let k = 7; alone && k <= 40; k++) if (letter(x + k, y)) alone = false;
      if (alone) vcols.push({ x, y0, y1, short });
    }
    // vertical rules (table/quote borders): long solid runs down a column —
    // collected in the fused pass above; the sort restores column-major order
    vcols.sort((a, b) => a.x - b.x || a.y0 - b.y0);
    // The columns of one rule run the same rows: a run joins its neighbour
    // when they share 80 % of the LONGER one. Measured on the shorter, the
    // 185-row columns of a page-wide black block joined a 987-row frame
    // border beside them, column after column — one "rule" 754 px wide and
    // the frame's height, masking 87 % of the page (EFTA00403318 p1); the
    // block's own columns, merged among themselves, are dropped below as
    // living inside a box.
    for (const c of vcols) {
      const o = objects.find(o => o.vr && o.x1 === c.x &&
        Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) > 0.8 * Math.max(o.y1 - o.y0, c.y1 - c.y0));
      if (o) { o.x1 = c.x + 1; o.y0 = Math.min(o.y0, c.y0); o.y1 = Math.max(o.y1, c.y1); }
      else objects.push({ vr: true, x0: c.x, x1: c.x + 1, y0: c.y0, y1: c.y1, ...(c.short ? { short: true } : {}) });
    }
    // Box-extent correction. Stacked redactions of different widths merge into
    // one bbox above, and a glyph bridged into a row's run across a ≤1px AA gap
    // stretches a row a few px past the box — either way the padded mask
    // swallows real letters beside a box. Split each box into row segments of
    // near-constant raw extent, absorb short burst segments between agreeing
    // neighbours (a real box edge persists for many rows; a bridge lasts a few),
    // and take each segment's edge as the MODE of its rows — bridged rows shift
    // an edge for a minority of rows and lose the vote, while real AA wobble
    // stays within the ±2 mask padding.
    // Applies to `rows`-born boxes ONLY. `ext` below is re-derived from `rows`,
    // so for a stack-born small box (`sb`) it is not that box's own evidence but
    // a foreign row set — and the pass ENDS by splicing the object out and
    // replacing it with whatever `ext` claimed. A 38×18 solid redaction whose
    // strict runs are 38 on all 18 rows still puts a row in `rows` whenever a
    // glyph sits within the ≤1px bridge gap (EFTA00631967 p2: block A at y=104,
    // block B at y=211–212, bridged to 41px), and that one row then replaced the
    // whole box with a 1–2 row "rule". Stack-born boxes need no correction
    // anyway: the pass fixes width-merged bboxes and glyph-bridged rows, and the
    // stacks loop can produce neither (±1 join on STRICTLY-contiguous runs — a
    // touching glyph moves an edge by more than 1 and starts a new stack).
    // A BAR COVERS NO PAPER. The bars of a row that a wider bar of the next line
    // touches are fused with it above, and the pass below knows one left and one
    // right end per row: the white between two bars went under the mask with the
    // `>,` and the `<` standing on it, and the line certified without them
    // (EFTA00434817 p2 y387). So first, where five rows or more of an object
    // show the same white gap (3 px and up) between two dark runs, the object is
    // cut there, and each bar is corrected on its own rows. A run is the
    // object's when it lies in it from end to end (the merge above widened the
    // object to hold it); one that only reaches in is another object's.
    const runsAt = new Map();
    for (const r of rows) if (r.dark) { const l = runsAt.get(r.y); if (l) l.push(r); else runsAt.set(r.y, [r]); }
    const wasWhole = [];                                   // what the cut objects were: their black stays covered (below the mask)
    const bridges = new Set();                             // runs that join two bars across their gap: no table line (below)
    const goesOn = (a, b) => {                             // b has a's gaps: a takes its rows, and what the gaps share
      if (a.gaps.length !== b.gaps.length || !b.gaps.every(([p, q], k) => Math.min(q, a.gaps[k][1]) - Math.max(p, a.gaps[k][0]) >= 3)) return false;
      a.y1 = b.y1; a.gaps = b.gaps.map(([p, q], k) => [Math.max(p, a.gaps[k][0]), Math.min(q, a.gaps[k][1])]);
      return true;
    };
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 <= 4) continue;
      const blocks = [];                                 // stretches of rows with the same gaps; [] = none
      for (let y = o.y0; y < o.y1; y++) {
        const runs = (runsAt.get(y) ?? []).filter(r => r.x1 > o.x0 && r.x0 < o.x1), gaps = [];
        for (let k = 1; k < runs.length; k++) if (runs[k].x0 - runs[k - 1].x1 >= 3) gaps.push([runs[k - 1].x1, runs[k].x0]);
        const b = blocks[blocks.length - 1];
        if (!b || !goesOn(b, { y1: y + 1, gaps })) blocks.push({ y0: y, y1: y + 1, gaps });
      }
      // up to ten rows without the gap, between rows that have it: a `(` or a `<`
      // that bridges two bars, not a bar of its own
      for (let k = 1; k + 1 < blocks.length; ) {
        if (blocks[k - 1].gaps.length && blocks[k].y1 - blocks[k].y0 <= 10 && blocks[k].gaps.length < blocks[k - 1].gaps.length && goesOn(blocks[k - 1], blocks[k + 1])) { blocks.splice(k, 2); k = Math.max(1, k - 1); }
        else k++;
      }
      if (!blocks.some(b => b.gaps.length && b.y1 - b.y0 >= 5)) continue;
      // a stretch under five rows goes with the one above it, the first with the
      // next (an edge row in pieces). But rows with a gap go where the gap is: with
      // the whole bar above them they hid the upper half of a word between two bars
      // of the next line (EFTA00410043).
      const parts = [], shares = (a, b) => a.gaps.some(([p, q]) => b.gaps.some(([u, v]) => Math.min(q, v) - Math.max(p, u) >= 3));
      let lead = -1;
      blocks.forEach((b, m) => {
        const up = parts[parts.length - 1], next = blocks.slice(m + 1).find(c => c.y1 - c.y0 >= 5);
        if (b.y1 - b.y0 >= 5) { if (lead >= 0 || !up || !goesOn(up, b)) { parts.push({ ...b, y0: lead >= 0 ? lead : b.y0 }); lead = -1; } }
        else if (lead < 0) { if (!up || (b.gaps.length && !shares(up, b) && next && shares(next, b))) lead = b.y0; else up.y1 = b.y1; }
      });
      // …and only where the gap is paper, white on half its cells or more. White
      // lettering on a dark band is a gap in the dark runs too (0 to 23 % white
      // on real pages, 62 to 100 % between bars, letters and all).
      const paper = (b, [p, q]) => {
        let n = 0;
        for (let y = b.y0; y < b.y1; y++) for (let x = p + 1; x < q - 1; x++) if (gray[y * w + x] >= 250) n++;
        return 2 * n >= (q - p - 2) * (b.y1 - b.y0);       // (the bars' soft sides are no paper)
      };
      for (const b of parts) b.gaps = b.gaps.filter(g => paper(b, g));
      if (!parts.some(b => b.gaps.length)) continue;
      const cut = [];
      for (const b of parts) {
        const ends = [-1, ...b.gaps.flat(), w + 1];
        if (b.gaps.length) for (let y = b.y0; y < b.y1; y++) for (const r of runsAt.get(y) ?? [])
          if (b.gaps.some(([p, q]) => r.x0 < p - 2 && r.x1 > q + 2)) bridges.add(r);
        for (let k = 0; k < ends.length; k += 2) {
          let x0 = w, x1 = 0;
          for (let y = b.y0; y < b.y1; y++) for (const r of runsAt.get(y) ?? [])
            if (r.x0 >= o.x0 && r.x1 <= o.x1 && r.x0 >= ends[k] - 2 && r.x1 <= ends[k + 1] + 2) { x0 = Math.min(x0, r.x0); x1 = Math.max(x1, r.x1); }
          if (x1 > x0) cut.push({ y0: b.y0, y1: b.y1, x0, x1 });
        }
      }
      objects.splice(i, 1, ...cut);
      wasWhole.push(o);
    }
    const segmented = [];
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 <= 4) continue;
      let ext = [];                                      // per-row [y, x0, x1]
      for (const r of rows)
        if (r.y >= o.y0 && r.y < o.y1 && r.x1 > o.x0 && r.x0 < o.x1) {
          const e = ext.length && ext[ext.length - 1][0] === r.y ? ext[ext.length - 1] : null;
          if (e) { e[1] = Math.min(e[1], r.x0); e[2] = Math.max(e[2], r.x1); }
          else ext.push([r.y, r.x0, r.x1]);
        }
      if (!ext.length) continue;
      // CROSSING RULES. A thin run of rows whose raw extent is more than
      // twice the box's on both sides of it is not a glyph glued to the bar:
      // it is a rule crossing the box — a table's horizontal border (650 px,
      // dark) through a redacted column (116 px, 800 rows; EFTA00173953 p24,
      // 45 of them). The clip below rightly folds such rows into the box (the
      // box stays whole), but then no object is left for the rule, its stub
      // outside the box has no mask, and every cell row ends in □s there
      // (p24: 335 □ → 49 with the rule kept). Judged on RAW extents before the
      // clip — with 8+ borders their columns count as bar columns and the
      // clip keeps them, with fewer it removes them; either way the rule is
      // its own object from here. The neighbours are the nearest runs of 5+
      // rows (the box's own segments) and must agree with each other: two
      // stacked boxes' fused rows (`big` p339) have different boxes above and
      // below and are not this. (Refusing the row merge upstream instead —
      // a row within 2× of its object — cut those fused rows away from the
      // upper box, whose body rows vouched for their columns, and a 13-px
      // sliver of them went unmasked: `big` 0 □ → 1.)
      {
        const raw = [];
        for (const [y, x0, x1] of ext) {
          const s = raw[raw.length - 1];
          if (s && y === s.y1 && Math.abs(x0 - s.x0) <= 2 && Math.abs(x1 - s.x1) <= 2) s.y1 = y + 1;
          else raw.push({ y0: y, y1: y + 1, x0, x1 });
        }
        for (let m = 0; m < raw.length; m++) {
          const b = raw[m];
          if (b.y1 - b.y0 >= 5) continue;
          if (bridges.size && (runsAt.get(b.y0) ?? []).some(r => bridges.has(r) && r.x1 > o.x0 && r.x0 < o.x1)) continue;
          let a = null, c = null;
          for (let k = m - 1; k >= 0 && !a; k--) if (raw[k].y1 - raw[k].y0 >= 5) a = raw[k];
          for (let k = m + 1; k < raw.length && !c; k++) if (raw[k].y1 - raw[k].y0 >= 5) c = raw[k];
          if (a && c && Math.abs(a.x0 - c.x0) <= 2 && Math.abs(a.x1 - c.x1) <= 2 && b.x1 - b.x0 > 2 * (a.x1 - a.x0))
            segmented.push({ y0: b.y0, y1: b.y1, x0: b.x0, x1: b.x1 });
          // …and an UNDERLINE THAT ENDS AT THE BAR: `mailto:████`, a link of
          // which the address is hidden. Its underline runs into the bar's row
          // as one run, and what lies outside was no object at all. Outside
          // means past the bar's own rows (the nearest run of 5+), 16 px or
          // more of one flat dark stroke: no row of letters is that.
          const bar = a ?? c;
          if (bar && b.y1 - b.y0 <= 3) for (const side of [-1, 1]) {
            const from = side < 0 ? bar.x0 - 1 : bar.x1, end = side < 0 ? b.x0 - 1 : b.x1;
            const flat = x => { let ink = false; for (let y = b.y0; y < b.y1; y++) { const v = gray[y * w + x]; if (Math.abs(v - gray[y * w + from + 2 * side]) > 8) return false; if (v < 200) ink = true; } return ink; };   // (paper is flat too)
            let x = from + 2 * side;                       // past the bar's soft edge
            if ((end - x) * side < 16) continue;
            while (x !== end && flat(x)) x += side;
            const x0 = side < 0 ? x + 1 : from, x1 = side < 0 ? from + 1 : x;
            // (…but an em dash that touches the bar: at half its height, paper above and below, two dozen px at most.
            // As a rule it struck out the `n` beside it, EFTA00163638 p3)
            const paper = (ya, yb) => { for (let y = ya; y < yb; y++) for (let c = x0 + 2; c < x1 - 2; c++) if (gray[y * w + c] < 255) return false; return true; };
            if (a && c && x1 - x0 <= 24 && paper(b.y0 - 5, b.y0) && paper(b.y1, b.y1 + 5)) continue;
            if (x1 - x0 >= 16 && !segmented.some(q => q.y0 <= b.y0 && q.y1 >= b.y1 && q.x0 <= x0 && q.x1 >= x1)) segmented.push({ y0: b.y0, y1: b.y1, x0, x1 });
          }
        }
      }
      // Bar-body column profile. A glyph glued to the box's side — a quote
      // mark flush against a redaction bar, the tip of a '<' — is bridged
      // into that row's dark run across a ≤1px AA gap, so the row's raw
      // extent runs past the bar body; a few such rows then split the box
      // into thin slices, and a slice under 5 rows is typed a RULE whose
      // blanket ±2-row padding swallows the glyph outright (EFTA00434905 p1
      // y90, `To: "…" <…`: both quotes gone, and the right bar's lower slice
      // lost its edge padding to the '<' tip — its own AA column stayed
      // unexplained as residual 6). The bar body is distinguishable from
      // anything glued to it: its columns are dark on EVERY body row, while
      // an x-height glyph touches on ~7 at most (the small-box stack floor
      // above, x-height ≈ 7 at 16px). Clip each row's extent INWARD to
      // columns dark on ≥ min(8, body rows) of the box's rows — the raw
      // extent still decides which rows belong to the box, only the edge
      // moves. A genuinely wider stacked box keeps its protrusion (dark on
      // all of its own ≥8 rows) and is still split by the segmentation
      // below; a light-gray box (no dark rows) is left alone.
      {
        const bw = o.x1 - o.x0, colDark = new Int32Array(bw);
        let body = 0;
        for (let y = Math.max(0, o.y0); y < Math.min(h, o.y1); y++) {
          const off = y * w;
          let any = false;
          for (let x = o.x0; x < o.x1; x++)
            if (gray[off + x] < 160) { colDark[x - o.x0]++; any = true; }
          if (any) body++;
        }
        const need = Math.min(8, body);
        // …and a TALL glyph glued to the side is dark on more than 8 rows: a
        // '(' against a bar (Calibri 12 pt, 2026-10-11) had two columns dark
        // on 9 of 19, passed, went under the mask with the bar, and its line
        // certified without it. Such a glyph is a run of those columns
        // narrower than any bar (a one-character redaction is 9 px) cut off
        // from the bar body by a column that is not the bar's — beyond the
        // first or last wide run. A wider stacked box's protrusion and a
        // skewed edge are contiguous with the body and stay; two bars side
        // by side are both wide. Only for a BAR — a wide run holding five
        // columns dark on every body row (one spared): a shaded table cell
        // is light rules around dark text, its "bar" columns are letter
        // stems, and it keeps the rule above (fbimemo: 29 header cells).
        const isBar = new Uint8Array(bw);
        for (let k = 0; k < bw; k++) isBar[k] = colDark[k] >= need ? 1 : 0;
        {
          const runs = [];
          for (let k = 0; k < bw; ) {
            if (!isBar[k]) { k++; continue; }
            let e = k;
            while (e < bw && isBar[e]) e++;
            runs.push([k, e]); k = e;
          }
          const full = (a, b) => { let n = 0; for (let k = a; k < b; k++) if (colDark[k] >= body - 1) n++; return n; };
          const wide = runs.filter(([a, b]) => b - a >= 5 && full(a, b) >= 5);
          if (wide.length) {
            // outward from the bar's edge, runs no wider than a glyph within
            // two columns of it (the row runs bridge one) — further out are
            // other things (a table's vertical line, another cell's text),
            // which hold a crossing border's row extent as before
            let edge = wide[0][0];
            for (let m = runs.indexOf(wide[0]) - 1; m >= 0; m--) {
              const [a, b] = runs[m];
              if (b - a >= 5 || edge - b > 2) break;
              isBar.fill(0, a, b); edge = a;
            }
            edge = wide[wide.length - 1][1];
            for (let m = runs.indexOf(wide[wide.length - 1]) + 1; m < runs.length; m++) {
              const [a, b] = runs[m];
              if (b - a >= 5 || a - edge > 2) break;
              isBar.fill(0, a, b); edge = b;
            }
          }
        }
        const bar = x => x >= o.x0 && x < o.x1 && isBar[x - o.x0] === 1;
        for (const e of ext) {
          while (e[1] < e[2] && !bar(e[1])) e[1]++;
          while (e[2] > e[1] && !bar(e[2] - 1)) e[2]--;
        }
        ext = ext.filter(e => e[2] > e[1]);
        if (!ext.length) continue;
      }
      const mode = (seg, k) => {                         // most frequent edge value
        const n = new Map();
        for (const e of seg.exts) n.set(e[k], (n.get(e[k]) ?? 0) + 1);
        let best = null;
        for (const [v, c] of n) if (!best || c > best[1]) best = [v, c];
        return best[0];
      };
      const segs = [];
      for (const [y, x0, x1] of ext) {
        const s = segs[segs.length - 1];
        if (s && y === s.y1 && Math.abs(x0 - s.last[0]) <= 2 && Math.abs(x1 - s.last[1]) <= 2) {
          s.y1 = y + 1; s.last = [x0, x1]; s.exts.push([x0, x1]);
        } else segs.push({ y0: y, y1: y + 1, last: [x0, x1], exts: [[x0, x1]] });
      }
      for (let m = 1; m < segs.length - 1; ) {           // absorb bridge bursts
        const [a, b, c] = [segs[m - 1], segs[m], segs[m + 1]];
        // a text line kerned tight against a box bridges EVERY x-height row
        // (8+, over the short-burst cap) — but a bridge burst is always a
        // strict SUPERSET of its neighbours' extent (the box plus the glyph
        // spans), while genuinely wider stacked boxes protrude on their own
        // rows only. A one-sided overhang burst absorbs at any height.
        const overhang = b.y1 - b.y0 < 5 ||
          (mode(b, 0) === mode(a, 0) && mode(b, 1) > mode(a, 1) + 4);
        if (overhang &&
            Math.abs(mode(a, 0) - mode(c, 0)) <= 2 && Math.abs(mode(a, 1) - mode(c, 1)) <= 2) {
          // …unless what overhangs is a BAR: a bar touching a taller one on
          // its line (a one-line name beside a two-line block) fuses with it
          // on its rows and is exactly such a superset — absorbed, it had no
          // object at all, neither masked nor a redaction (EFTA00360919 p1
          // y75, x 288–377). Glyphs kerned against a box leave stems, never
          // 9 columns side by side dark on every row of the burst (its two
          // soft edge rows spared). Each such run is a bar: two bars that
          // abut leave a lighter seam between them (EFTA00691942 p1 x421).
          // A bar is a line tall, 8 rows and more (those were 17–29); a
          // thinner burst is a plate's or a big letter's.
          if (b.y1 - b.y0 >= 8) {
            const x0 = mode(a, 1), x1 = mode(b, 1), need = b.y1 - b.y0 - 2;
            for (let x = x0, s = -1; x <= x1; x++) {
              let n = 0;
              if (x < x1) for (let y = b.y0; y < b.y1; y++) if (gray[y * w + x] < 160) n++;
              if (x < x1 && n >= need) { if (s < 0) s = x; }
              else if (s >= 0) { if (x - s >= 9) segmented.push({ y0: b.y0, y1: b.y1, x0: s, x1: x }); s = -1; }
            }
          }
          a.y1 = c.y1; a.exts.push(...c.exts); a.last = c.last;
          segs.splice(m, 2);
          m = Math.max(1, m - 1);
        } else m++;
      }
      for (const s of segs)
        segmented.push({ y0: s.y0, y1: s.y1, x0: mode(s, 0), x1: mode(s, 1) });
      objects.splice(i, 1);
    }
    objects.push(...segmented);
    // Rows of a bar with a sign glued to its side come as an object of their own, a
    // "rule" as wide as the bar and the sign (each step of more than a pixel starts
    // one). What sticks out of a bar by less than 16 px is no line, and as a rule it
    // hid the `"` of `" Mary ███"` with not a word (EFTA00410043).
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 > 4) continue;
      if (objects.some(b => b !== o && !b.vr && b.y1 - b.y0 > 4 && b.y0 <= o.y0 && b.y1 >= o.y1 && b.x0 < o.x1 && b.x1 > o.x0 &&
        b.x0 - o.x0 < 16 && o.x1 - b.x1 < 16 && (b.x0 > o.x0 || b.x1 < o.x1))) objects.splice(i, 1);
    }
    // …and such a row can lie on the bar instead of in it: the bar's outermost row, black, that runs on into the tops of the letters
    // beside it across their gaps of a pixel. As a rule it hid five rows of them, and an `l` was read as an `i`, a `,` as a `.`
    // (EFTA00880826). A piece beside the bars is no line where each of its rows has a gap and no 16 px of one byte (a line behind
    // the letters, a pale one, the next bar). And under 16 px it is none here either, if the object is no line anywhere else: an
    // underline can pass under a bar and end 10 px behind it. The piece goes, and what is left ends with the bar.
    // (one row of the bar can be in neither of the two)
    const onIt = (o, b) => { const y = b.y0 === o.y1 + 1 ? o.y1 : b.y1 === o.y0 - 1 ? b.y1 : -1; if (y < 0) return false; for (let x = Math.max(o.x0, b.x0) + 1; x < Math.min(o.x1, b.x1) - 1; x++) if (gray[y * w + x] > 24) return false; return true; };
    // (black in its third row, that is: the border of a table lies on a gray cell, and is a line)
    const solid = (o, b) => { const y = o.y0 - b.y0 < b.y1 - o.y1 ? b.y0 + 2 : b.y1 - 3; let n = 0, all = 0; for (let x = Math.max(o.x0, b.x0); x < Math.min(o.x1, b.x1); x++) { all++; if (gray[y * w + x] <= 24) n++; } return n >= 0.9 * all; };
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 > 4) continue;
      const bars = objects.filter(b => b !== o && !b.vr && b.y1 - b.y0 > 4 && b.x0 < o.x1 && b.x1 > o.x0 && ((b.y0 <= o.y1 && b.y1 >= o.y0) || onIt(o, b)) && solid(o, b)).sort((p, q) => p.x0 - q.x0);
      if (!bars.length) continue;
      const letters = (a, b) => {
        let ink = false;
        for (let y = o.y0; y < o.y1; y++) {
          let gap = false, from = a;
          for (let x = a; x < b; x++) {
            const v = gray[y * w + x]; if (v >= 160) gap = true; else ink = true;
            if (v >= 250) { from = x + 1; continue; }
            if (Math.abs(v - gray[y * w + from]) > 8) from = x;
            if (x + 1 - from >= 16) return false;
          }
          if (!gap) return false;
        }
        return ink;
      };
      // (…but the end of a drawn underline it is all the same, from 6 px on, where its rows have one byte each and no letter hangs on it: none
      // stands on it or hangs under it, one that crosses it shows on both sides, and none does at its very end, as the stem of an `F` would.
      // It has letters over it: the address of the line above, EFTA00699885 p1. If not it can be a typed `_`, unless it is black, one
      // row high, and at the bar's foot, where a hidden link has its underline. That of a file name before a bar: EFTA00632112 p1)
      const drawnEnd = (a, b) => {
        // (a gray line that has its byte under the bar as well is one rectangle, however short its end)
        const mid = (a + b) >> 1; let one = b - a > 2 && gray[o.y0 * w + mid] > 24;
        for (let y = o.y0; one && y < o.y1; y++) { let n = 0; for (let x = o.x0 + 1; x < o.x1 - 1; x++) if (Math.abs(gray[y * w + x] - gray[y * w + mid]) > 1) n++; if (n > 0.05 * (o.x1 - o.x0)) one = false; }
        if (one) return true;
        if (b - a < 6) return false;
        const at = (x, y) => (y >= 0 && y < h ? gray[y * w + x] : 255), dark = (x, y) => at(x, y) < 160; let least = 255, over = false, bare = true;
        for (let y = o.y0; y < o.y1; y++) { const v = at((a + b) >> 1, y); let n = 0; for (let x = a; x < b; x++) if (at(x, y) !== v) n++; if (n > 2) return false; least = Math.min(least, v); }
        for (let x = a + 1; x < b - 1; x++) { if (dark(x, o.y0 - 1) !== dark(x, o.y1)) return false; if (at(x, o.y0 - 1) < 250 || at(x, o.y1) < 250) bare = false; for (let k = 1; k <= 4; k++) if (dark(x, o.y0 - k)) over = true; }
        for (const x of a === o.x0 ? [a, a + 1, a + 2] : [b - 1, b - 2, b - 3]) if (dark(x, o.y0 - 1) || dark(x, o.y1)) return false;
        return least < 160 && (over || (least <= 8 && bare && bars.some(q => 2 * o.y0 > q.y0 + q.y1)));
      };
      const beside = []; let at = o.x0; for (const b of [...bars, { x0: o.x1, x1: o.x1 }]) { if (b.x0 > at) beside.push({ a: at, b: b.x0, gone: letters(at, b.x0), end: b.x0 - at < 16 && (at === o.x0 || b.x0 === o.x1) }); at = Math.max(at, b.x1); }
      const line = beside.some(q => !q.gone && !q.end), kept = []; let from = o.x0;
      for (const q of beside) if (q.gone || (q.end && !line && q.b - q.a > 2 && !drawnEnd(q.a, q.b))) { if (q.a > from) kept.push([from, q.a]); from = q.b; }
      if (o.x1 > from) kept.push([from, o.x1]);
      if (kept.length !== 1 || kept[0][0] !== o.x0 || kept[0][1] !== o.x1) objects.splice(i, 1, ...kept.map(([x0, x1]) => ({ y0: o.y0, y1: o.y1, x0, x1 })));
    }
    // a glyph descender touching a box top merges with the box's own dark column
    // into one long vertical run — drop vrule candidates that live inside boxes
    // (the rows its boxes cover together: a stacked pair covers a rule
    // jointly — each row once: two boxes over the same rows of a table's
    // shaded header counted twice, and the column line through the whole
    // table went as "inside a box", its □ in every row below (EFTA00173953
    // p25: 96 of 155 rows, covered in truth 56))
    const boxes = objects.filter(o => !o.vr && o.y1 - o.y0 > 4);
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (!o.vr) continue;
      const covered = new Uint8Array(o.y1 - o.y0);
      for (const b of boxes)
        if (o.x0 >= b.x0 - 2 && o.x1 <= b.x1 + 2)
          covered.fill(1, Math.max(0, b.y0 - o.y0), Math.max(0, Math.min(o.y1, b.y1) - o.y0));
      let cov = 0;
      for (const c of covered) cov += c;
      if (cov > 0.6 * (o.y1 - o.y0)) objects.splice(i, 1);
    }
    // SHORT UNDERLINES (2026-10-11). An underline under one short word —
    // `not`, 20 px of Times 12 pt — is under the 40-px run rule, so its
    // stroke was ink no glyph explains and its line read `will □not`. A
    // strict dark run of 9–39 px is an underline when it is one: 1–3 flat
    // rows (each one byte ±8 along the run, as a rule's AA rows are) under
    // a word — dark ink on 40 % of its columns in the 2–3 rows above — and
    // apart from it: the rows just above and below are white but where a
    // descender crosses (ink on both sides of the stroke). A letter's own
    // horizontal (an E's foot, a z's base) joins its stem and fails the
    // crossing test; an em dash or an underscore has no word over it.
    {
      const at = (x, y) => gray[y * w + x];
      const seen = new Set();
      for (const r of shortRuns) {
        if (r.wide || seen.has(r.y * w + r.x0)) continue;
        const { x0, x1 } = r;
        // an object's own rows — or a piece of a long underline a descender
        // broke (the `htt` of an underlined `http://` before the `p`): the
        // long rule's business, as before (masked, it moved that e-mail
        // line's baseline half a pixel)
        if (objects.some(o => r.y >= o.y0 - 2 && r.y < o.y1 + 2 &&
            x0 < o.x1 + (o.y1 - o.y0 <= 4 ? 12 : 2) && x1 > o.x0 - (o.y1 - o.y0 <= 4 ? 12 : 2))) continue;
        // the stroke's rows: flat and not white, up and down from the run
        const flatRow = y => {
          if (y < 0 || y >= h) return false;
          let mn = 255, mx = 0;
          for (let x = x0; x < x1; x++) { const v = at(x, y); if (v < mn) mn = v; if (v > mx) mx = v; }
          return mx - mn <= 8 && mn < 250;
        };
        let y0 = r.y, y1 = r.y + 1;
        while (y0 > 0 && r.y - y0 < 2 && flatRow(y0 - 1)) y0--;
        while (y1 < h && y1 - y0 < 3 && flatRow(y1)) y1++;
        if (y0 < 9 || y1 >= h - 1) continue;
        // apart: white above and below but at crossings, and few of those
        let cross = 0, ok = true;
        for (let x = x0; x < x1 && ok; x++) {
          const up = at(x, y0 - 1) < 200, dn = at(x, y1) < 200;
          if (up && dn) cross++;
          else if (up || dn) ok = false;
        }
        if (!ok || cross > 0.3 * (x1 - x0)) continue;
        // a word over it: its letters' feet in the two rows over the clean
        // one (8 rows up also took the bar over an `=` sign's top stroke)
        let over = 0;
        for (let x = x0; x < x1; x++)
          for (let y = y0 - 3; y <= y0 - 2; y++) if (at(x, y) < 160) { over++; break; }
        if (over < 0.4 * (x1 - x0)) continue;
        // and the word's letters over their feet: a word rises from its
        // feet, an `=` sign's top bar is one stroke with paper over it. In
        // Times 12 pt the top bar can lie exactly in those two rows (pen
        // phase 0, synth/specs/memo.json: `56789:; ?@` lost its `<=>` to a
        // 9-px "underline" and the masked bar)
        let body = 0;
        for (let x = x0; x < x1; x++)
          for (let y = Math.max(0, y0 - 6); y <= y0 - 5; y++) if (at(x, y) < 160) { body++; break; }
        if (body < 0.2 * (x1 - x0)) continue;
        for (const q of shortRuns) if (q.y >= y0 && q.y < y1 && q.x0 < x1 && q.x1 > x0) seen.add(q.y * w + q.x0);
        objects.push({ y0, y1, x0, x1 });
      }
    }
    // Graphic residue (whitened-color pages): a colored emblem or rule whose
    // neutral-gray pixels survive whitening leaves (a) DUST — scattered ≤4×4
    // speck components far from any real glyph — and (b) GHOSTS — components
    // whose every byte is ≥244, too faint to be any glyph's core (a glyph
    // component always carries dark core pixels; its faint AA is connected to
    // that core). Both are masked below, after the object mask is built, so
    // they neither form ink bands nor extend a band's bottom past the true
    // baseline (seal dust under a letterhead line pushed the baseline sweep
    // out of range — the whole line went unread). Real punctuation is small
    // too, but never isolated: a '.', ':' or i-dot sits within a few px of a
    // big component, so dust requires no big (>12px, dark-core) component
    // AND no detected object within 8px — a sentence period beside a
    // redaction box has only masked box pixels for neighbours and would
    // otherwise read as isolated (the email/courier gate docs read exactly
    // such periods). Dash/asterisk separator rows stay readable: a '-' is
    // ≥5px wide, over the ≤4px dust cap.
    // Mask = object extent, padded per SIDE only where the object itself put
    // ink there. Dark AA (<160) is already inside the detected extent; what can
    // lie just outside is the light AA line of a fractional edge — and that is
    // near-CONSTANT along the whole side (same coverage every row/column, glyph
    // ink never is). A side whose adjacent line is blank or carries varying
    // sparse ink gets NO padding: that ink is a glyph's evidence, not the
    // object's (a blanket ±2 pad swallowed real "," ":" "." ">" pressed against
    // redaction boxes — real, byte-clean text).
    const sideAA = (vals, colEdge) => {
      const ink = vals.filter(v => v < 255);
      if (!ink.length || ink.length < 0.9 * vals.length) return false;
      if (colEdge) {
        // a COLUMN beside a box is shadowed by the text under the box on up
        // to half its rows (EDGE MODEL): the bar's byte is the most frequent
        // value, and a third of the rows carrying it is the vote
        const n = new Map();
        let c = 0;
        for (const v of ink) { const k = (n.get(v) ?? 0) + 1; n.set(v, k); if (k > c) c = k; }
        return c >= Math.max(3, vals.length / 3);
      }
      ink.sort((a, b) => a - b);
      const mode = ink[ink.length >> 1];
      return ink.filter(v => Math.abs(v - mode) <= 3).length >= 0.6 * vals.length;
    };
    // BOXES get the same adaptive treatment in Y (text pressed above a black
    // letterhead banner is the comma-problem rotated 90°). RULES/VRULES keep
    // the blanket ±2 in Y: underlines live UNDER text and their over/under
    // rows are a legitimate glyph∩rule composite zone (link rows regressed
    // when rules went adaptive).
    // the browser's icon for a missing picture is no text; a line found in it is its own
    const pictures = page.pictures ?? missingPictures(page);
    for (const q of pictures) for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.x0 >= q.x && o.x1 <= q.x + 16 && o.y0 >= q.y && o.y1 <= q.y + 16) objects.splice(i, 1);
    }
    const mask = new Uint8Array(w * h);    // 1 = rule/vrule/dust cell, 2 = box cell
    // COLOUR UNDER A BAR'S EDGE. The bar is drawn last, so what shows through
    // its soft edge lies under it: black letters as darker grays, a link as a
    // tint (91,91,148 where the edge is 153). No pen explains the tint and
    // colourInk takes it off the page, and an edge with two such holes in 19
    // rows was no edge: its whole column was left as ink nobody explains,
    // beside every bar over a link. A cell that lost a colour is ink in the
    // edge's vote, which still wants the bar's one byte on the others; for the
    // scan it is no evidence, like the body.
    const tint = page.whitened ?? null;
    const tinted = (x, y) => tint !== null && tint[y * w + x] === 1 && gray[y * w + x] === 255;
    const cell = (x, y) => (tinted(x, y) ? 254 : gray[y * w + x]);
    // EDGE MODEL (2026-09-03). A redaction box is a filled BLACK rectangle
    // drawn over the text; boxes overlap and connect into other shapes, but
    // the body is always black and only the boundary lines carry the box's
    // partial alpha. The black body destroys whatever was under it — no
    // evidence either way — but a glyph under an EDGE line shows through as a
    // composite of the glyph and the edge's constant byte, and a glyph flush
    // against the box leaves 0–2 columns of its own ink outside. `edge` holds
    // that constant for every edge cell (0 = body or not an edge), taken per
    // boundary line as the line's mode: the same near-constant-line test the
    // padding vote uses, walked inward from the padded boundary until the
    // black body. scanLine seeds its canvas with those bytes, so a glyph
    // clipped by a box is judged on its visible columns AND on the composite
    // it must leave in the edge line (EFTA-style `including S████`: the S's
    // first column outside the bar and its second under the bar's 196 edge —
    // 18 byte-exact pixels, 44 destroyed — and among 4,516 pool candidates
    // anchored there exactly one glyph fits).
    const edge = new Uint8Array(w * h);
    const edgeV = new Uint8Array(w * h);   // 1 where the edge cell belongs to a left/right edge COLUMN
    const rowIvs = new Array(h);           // per-row masked x-intervals [x0,x1) — lets the
                                           // dust pass split raw runs without reading mask bytes
    const mRows = new Uint8Array(h);       // per-row "mask has cells here" flag —
    // WHERE A RULE IS DRAWN (2026-12-30). A rule is one rectangle of one shade: ink over it only darkens it, and it has one soft
    // pixel at each end. So a pixel of its row that is lighter than its shade and does not touch a full one is not the rule's. Such
    // are the gaps a browser leaves round a descender or a comma, and what a run of dark pixels took in past the end: a comma's foot
    // one white pixel behind a link, which then had no evidence (`gmail.com  and`), or whose tail nobody missed (a `.` for a `,`,
    // EFTA00880826 p1). → the spans [from, to) of [x0, x1) that are the rule's.
    // A full stretch is three pixels or more: the core of a sign can be as dark. A row without its own shade says nothing, and
    // there is paper in a gap: a stretch that is dark all along may be the rule under a letter.
    // A bar's slice is no such rectangle, and the soft row beside it is lighter too: of a slice (`lone` false) only a gap of six
    // pixels at most between two full stretches counts, and none that holds one shade, as a bar's soft row does.
    // And there is paper over a rule or under it. The dark panel of a picture is cut into rules as well, and what is light in those is
    // the picture's: a page with gray letters on one took six times as long (EFTA00621236 p2)
    const drawnSpans = (o, x0, x1, lone) => {
      const onPaper = y => { let n = 0; if (y >= 0 && y < h) for (let x = o.x0; x < o.x1; x++) if (gray[y * w + x] >= 160) n++; return 2 * n > o.x1 - o.x0; };
      if (!onPaper(o.y0 - 2) && !onPaper(o.y1 + 1)) return [[x0, x1]];
      const gap = new Uint8Array(x1 - x0); let asked = 0;      // (gap[k]: how many of the rows have a gap there; one that has none is a rule still)
      for (let y = o.y0; y < o.y1; y++) {
        const at = y * w, own = shadeOf(gray, at + o.x0, at + o.x1);
        const drawn = x => x >= 0 && x < w && (gray[at + x] <= own + 8 || tinted(x, y)), full = new Uint8Array(x1 - x0 + 2);      // full[k]: column x0 - 1 + k
        let sum = 0;
        for (let x = x0 - 1, from = x; x <= x1 + 1; x++) if (x === x1 + 1 || !drawn(x)) { if (x - from >= 3) { full.fill(1, from - x0 + 1, x - x0 + 1); sum += x - from; } from = x + 1; }
        if (own >= 250 || 2 * sum < o.x1 - o.x0) continue;
        asked++;
        // (a pale underline and a typed `_` behind it on the same row: 95 after 114. A darker stretch of one byte at an end of the rule,
        // five pixels and more with paper over and under it, is no part of a rectangle of one shade)
        if (lone) for (const d of [1, -1]) {
          let x = d > 0 ? o.x1 - 1 : o.x0, n = 0, same = 0, most = 0; const bare = q => (o.y0 < 1 || gray[(o.y0 - 1) * w + q] >= 250) && (o.y1 >= h || gray[o.y1 * w + q] >= 250), inside = q => q >= o.x0 && q < o.x1;
          for (let k = 0; k < 2 && gray[at + x] >= own - 2; k++) x -= d;
          for (; inside(x) && gray[at + x] < own - 2 && bare(x); x -= d) { n++; same = gray[at + x] === gray[at + x + d] ? same + 1 : 1; most = Math.max(most, same); }
          if (most >= 5 && inside(x) && Math.abs(gray[at + x - d] - own) <= 1) { if (d > 0) for (let q = Math.max(0, x + 1 - x0); q < gap.length; q++) gap[q]++; else for (let q = 0; q < x - x0; q++) gap[q]++; }
        }
        for (let k = 0, from = 0; k <= gap.length; k++) {
          if (k < gap.length && !full[k] && !full[k + 1] && !full[k + 2]) continue;
          let mn = 255, mx = 0, paper = false;
          for (let q = Math.max(0, from - 1); q <= k && q < gap.length; q++) { const v = gray[at + x0 + q]; if (v >= 160) paper = true; if (q >= from && q < k) { if (v < mn) mn = v; if (v > mx) mx = v; } }
          if (k > from && paper && (lone || (from > 0 && k < gap.length && k - from <= 6 && (mn < mx || mn === 255)))) for (let q = from; q < k; q++) gap[q]++;
          from = k + 1;
        }
      }
      const spans = [];
      for (let k = 0, from = 0; k <= gap.length; k++) if (k === gap.length || (asked && gap[k] >= asked)) { if (k > from) spans.push([x0 + from, x0 + k]); from = k + 1; }
      return spans;
    };
    for (const o of objects) {             // lets scanLine's window init skip rows
      o.type = o.vr ? 'vrule' : o.y1 - o.y0 <= 4 ? 'rule' : 'box';
      const exact = o.short;                             // a short quote bar: its ends are known, no pad (a `,` may hang over it)
      if (o.short) o.name = 'quote bar';
      delete o.vr; delete o.sb; delete o.short;
      // Sample the adjacent line only where THIS object owns the pixel. Where a
      // neighbouring object overlaps it, the AA line carries that object's ink
      // too and the composite is a different value — which splits the constancy
      // vote and denies the padding. EFTA00382173 p1: a redaction at y=182–200
      // x=82–146 sits directly on top of one at y=201–218 x=61–106, so their
      // shared row 200 reads 187 over x=61–81 (this box's own AA) but ~112 over
      // x=82–106 (both), voting 24/46 against a 27.6 bar. The 46px AA row then
      // stayed unmasked inside the text line above it and became its one □.
      const others = objects.filter(b => b !== o);
      const own = (x, y) => !others.some(b => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1);
      const col = x => { const v = []; for (let y = o.y0; y < o.y1; y++) v.push(cell(x, y)); return v; };
      const row = (y, sole) => { const v = [];
        for (let x = o.x0; x < o.x1; x++) if (!sole || own(x, y)) v.push(cell(x, y));
        return v; };
      // A row also qualifies on the span this box SOLELY owns. Both readings are
      // evidence of a fractional edge, so this only ever grants padding — taking
      // the sole-span vote as a replacement instead denied it elsewhere (`big`
      // grew a third box fragment).
      const edgeRow = y => sideAA(row(y)) || sideAA(row(y, true));
      const box = o.type === 'box';
      const x0 = o.x0 > 0 && sideAA(col(o.x0 - 1), box) ? o.x0 - 1 : o.x0;
      const x1 = o.x1 < w && sideAA(col(o.x1), box) ? o.x1 + 1 : o.x1;
      // A rule INSIDE a bar is one of the bar's own rows (its soft top row, listed
      // once more) and has no pad: two rows over a bar hid the body of the `,` in
      // `New York, NY` over the next line's bar, which then had no evidence.
      // Black body beside it, that is: a gray table head and its border are none.
      const black = y => { let n = 0; for (let x = o.x0; x < o.x1; x++) if (gray[y * w + x] <= 24) n++; return n >= 0.9 * (o.x1 - o.x0); };
      const inBar = o.type === 'rule' && objects.some(b => b !== o && !b.vr && b.type !== 'vrule' && b.y1 - b.y0 > 4 &&
        b.x0 <= o.x0 && b.x1 >= o.x1 && ((b.y0 === o.y0 && b.y1 > o.y1 && black(o.y1)) || (b.y1 === o.y1 && b.y0 < o.y0 && black(o.y0 - 1))));
      const y0 = o.type === 'box' ? (o.y0 > 0 && edgeRow(o.y0 - 1) ? o.y0 - 1 : o.y0)
        : inBar || exact ? o.y0 : Math.max(0, o.y0 - 2);
      const y1 = o.type === 'box' ? (o.y1 < h && edgeRow(o.y1) ? o.y1 + 1 : o.y1)
        : inBar || exact ? o.y1 : Math.min(h, o.y1 + 2);
      // A RULE's pad rows are marked 4, its own rows 1. Both are don't-care to
      // the scan exactly as before; 4 only says "the rule may have no ink
      // here": where a glyph's byte sits there EXACTLY as on white paper, that
      // is evidence for the glyph (scanLine tryCand). The '.' of an underlined
      // "gmail.com" rests on the underline — 7 of its 9 pixels in the pad — and
      // was refused for want of evidence, on every such line of the corpus.
      // (Shrinking the pad instead — rows that do not vote as the rule's AA —
      // read those dots too, and broke 27 lines of 10,000 that read clean:
      // on some pages the row over an underline IS a composite zone.)
      // …and only for a rule that stands alone: a redaction box's thin slice is
      // typed 'rule' too, and evidence in ITS pad tipped the clipped-glyph test
      // into reading a ')' under a bar (EFTA00368282 p2) — LAWS §8's ground.
      // A slice touches its bar. A link's underline two or three rows over the
      // next line's bar is an underline, and its "." needs the pad like any other.
      const tall = b => !b.vr && b.y1 - b.y0 > 4;
      // (…and of one that does, the columns away from the bar are: the underline of an address ran into the next line's bar
      // 9 px behind the comma, and all of the comma's tail was as good as hidden)
      const touched = o.type !== 'rule' ? [] : objects.filter(b => b !== o && (b.type === 'box' || (b.type === undefined && tall(b))) &&
        b.x1 > o.x0 - 3 && b.x0 < o.x1 + 3 && b.y1 >= o.y0 && b.y0 <= o.y1);
      const alone = x => o.type === 'rule' && !touched.some(b => x >= b.x0 - 3 && x < b.x1 + 3);
      const spans = o.type === 'rule' ? drawnSpans(o, x0, x1, !touched.length) : [[x0, x1]];
      for (let y = y0; y < y1; y++) {
        mRows[y] = 1;
        const pad = y < o.y0 || y >= o.y1;
        for (const [a, b] of spans) {
          (rowIvs[y] ??= []).push([a, b]);
          for (let x = a; x < b; x++) {
            const i = y * w + x;
            if (pad && alone(x)) { if (!mask[i]) mask[i] = 4; }
            else mask[i] = o.type === 'box' ? 2 : 1;
          }
        }
        // (under a gap it stays the pad: a sign's tail there is evidence all the same, 4, and the ink of a line close below stays out)
        let a = x0;
        if (y >= o.y1 && spans.length) for (const [b, next] of [...spans, [x1, x1]]) {
          if (b > a) { rowIvs[y].push([a, b]); for (let x = a; x < b; x++) if (!mask[y * w + x]) mask[y * w + x] = 4; }
          a = next;
        }
      }
      if (o.type === 'box') {
        // edge lines (EDGE MODEL above): from each side's padded boundary walk
        // inward; every near-constant NON-black line is an edge and its cells
        // take the line's mode — a dark edge (74, 52: the bar placed ~¼ px
        // over the glyph) compresses the glyph into 0..74 but keeps it; stop
        // at the black body or at a line that does not vote (a stacked
        // neighbour's shared row stays body — no evidence). Corner cells sit
        // under two edges at once and their byte is neither line's: they
        // stay body.
        // A ROW edge votes like the padding does (60 % within ±3 of the
        // median). A COLUMN edge is shadowed by whatever text runs under the
        // bar — a cap-height glyph darkens 12 of a 26-row bar's edge cells —
        // so its bar byte is the MOST FREQUENT value, required on a third of
        // the rows: the column adjoins the black body, it is the bar's edge
        // by construction, the question is only which byte is the bar's own.
        const lineMode = (vals, colEdge) => {
          const ink = vals.filter(v => v < 255);
          if (!ink.length || ink.length < 0.9 * vals.length) return -1;
          const n = new Map();
          for (const v of ink) n.set(v, (n.get(v) ?? 0) + 1);
          let m = -1, c = 0;
          for (const [v, k] of n) if (k > c) { m = v; c = k; }
          if (colEdge) return c >= Math.max(3, vals.length / 3) ? m : -1;
          return ink.filter(v => Math.abs(v - m) <= 3).length >= 0.6 * vals.length ? m : -1;
        };
        const colV = x => { const v = []; for (let y = y0; y < y1; y++) v.push(cell(x, y)); return v; };
        const rowV = y => { const v = []; for (let x = x0; x < x1; x++) v.push(cell(x, y)); return v; };
        const rowsDone = new Set();
        const walkRows = (from, step) => {
          for (let y = from, k = 0; y >= y0 && y < y1 && k < 3; y += step, k++) {
            const m = lineMode(rowV(y));
            if (m <= 0) break;                         // black: the body
            for (let x = x0; x < x1; x++) edge[y * w + x] = tinted(x, y) ? 0 : m;
            rowsDone.add(y);
          }
        };
        // a column edge is marked on the box's OWN rows only: the padded rows
        // above and below are its AA rows, and the corner cell there is a
        // product of two alphas (or, where two bars meet, of two bars) —
        // neither line's byte, no evidence
        // (…so is a row too light beside the edge to be the body: the soft row of two
        // fused bars, 137 over one and 187 over the other, votes for neither)
        const walkCols = (from, step) => {
          const bx = Math.max(x0, Math.min(x1 - 1, from + 3 * step)), body = lineMode(colV(bx), true);
          const corner = y => rowsDone.has(y) || gray[y * w + bx] > Math.max(0, body) + 24;
          for (let x = from, k = 0; x >= x0 && x < x1 && k < 3; x += step, k++) {
            const m = lineMode(colV(x), true);
            if (m <= 0) break;
            for (let y = o.y0; y < o.y1; y++) {
              edge[y * w + x] = corner(y) || tinted(x, y) ? 0 : m;
              if (!corner(y) && !tinted(x, y)) edgeV[y * w + x] = 1;
            }
            // (walkRows gave a padded row its byte up to the corner: a `g` whose
            // tail meets a bar's corner was held to 187 where the bar leaves 223)
            for (const y of rowsDone) edge[y * w + x] = 0;
          }
        };
        walkRows(y0, 1); walkRows(y1 - 1, -1);
        walkCols(x0, 1); walkCols(x1 - 1, -1);
      }
    }
    // (masked to the pixel: the frame around it and the text in the frame stay)
    for (const { x, y } of pictures) {
      for (let r = y; r < y + 16; r++) {
        for (let i = r * w + x; i < r * w + x + 16; i++) if (!mask[i]) mask[i] = 1;
        mRows[r] = 1; (rowIvs[r] ??= []).push([x, x + 16]);
      }
      objects.push({ y0: y, y1: y + 16, x0: x, x1: x + 16, type: 'picture', name: 'missing picture' });
    }
    // The last rows of a bar can come as a slice of their own (typed rule), and
    // a rule has no soft side: the corner cells beside it, 179 and 225 next to
    // rows of 4 and 153, were ink over. They go on the bar's own edge column.
    for (const o of objects) if (o.type === 'rule')
      for (const b of objects) {
        if (b.type !== 'box' || (o.y0 !== b.y1 && o.y1 !== b.y0)) continue;
        const yb = o.y0 === b.y1 ? b.y1 - 1 : b.y0;
        for (const x of [o.x1 === b.x1 && b.x1 < w ? b.x1 : -1, o.x0 === b.x0 ? b.x0 - 1 : -1]) {
          if (x < 0 || mask[yb * w + x] !== 2) continue;       // the bar has no soft edge on that side
          for (let y = o.y0; y < o.y1; y++) if (!mask[y * w + x] && gray[y * w + x] < 255) { mask[y * w + x] = 2; mRows[y] = 1; (rowIvs[y] ??= []).push([x, x + 1]); }
        }
      }
    // The cut above may only uncover paper. Whichever part the rows of a fused object
    // went to, its solid black (a stroke of 16 px and more) is a bar's: the first rows
    // of the next line's bar under a gap, the last ones of a bar beside a longer one
    // with a `<` between them. An open piece of such a stroke is covered again if it
    // is 8 px wide or has the bar on both sides for three rows; a `"` glued to the
    // side of a bar is neither.
    for (const o of wasWhole) for (let y = o.y0; y < o.y1; y++) for (let x = o.x0, from = -1; x <= o.x1; x++) {
      if (x < o.x1 && gray[y * w + x] <= 24) { if (from < 0) from = x; continue; }
      if (from >= 0 && x - from >= 16) for (let a = from; a < x; a++) {
        if (mask[y * w + a]) continue;
        let b = a; while (b < x && !mask[y * w + b]) b++;
        let tall = 1; const mid = (a + b) >> 1;
        for (const dir of [-1, 1]) for (let v = y + dir; v >= 0 && v < h && tall < 3 && gray[v * w + mid] <= 24; v += dir) tall++;
        if (b - a >= 8 || (a > from && b < x && tall >= 3)) { mask.fill(2, y * w + a, y * w + b); mRows[y] = 1; (rowIvs[y] ??= []).push([a, b]); }
        a = b;
      }
      from = -1;
    }
    // ---- dust & ghost masking (see comment above the mask builder) ----
    {
      // Connected components (8-conn, over gray<255 && !mask) via row runs +
      // union-find — replaces the per-pixel DFS flood (9 neighbour checks per
      // ink pixel, formerly the single most expensive loop in this function).
      // Semantics are identical: same components, same n/minv/bbox, and every
      // downstream consumer (transitive keep, swarm grouping) is a
      // fixpoint/partition — component order provably cannot change the
      // outcome. Runs come from the fused scan's raw harvest, split where the
      // object mask covers them (rowIvs mirrors the mask bytes exactly — the
      // mask has no other writers before this point), so this pass reads NO
      // page bytes except to recompute the min byte of a piece the mask
      // truncated (the cut part may have held the min).
      const bigs = [], smalls = [];
      let cap = 4096, nRuns = 0;
      let rX0 = new Int32Array(cap), rX1 = new Int32Array(cap), rY = new Int32Array(cap),
        rPar = new Int32Array(cap), rMin = new Int32Array(cap);
      const grow = () => { cap *= 2;
        const g2 = (a) => { const b = new Int32Array(cap); b.set(a); return b; };
        rX0 = g2(rX0); rX1 = g2(rX1); rY = g2(rY); rPar = g2(rPar); rMin = g2(rMin); };
      const find = (a) => { let r = a; while (rPar[r] !== r) r = rPar[r];
        while (rPar[a] !== r) { const nx = rPar[a]; rPar[a] = r; a = nx; } return r; };
      let ps = 0, pe = 0, cs = 0, curY = -2;              // prev-row run window
      const emit = (x0, x1, y, minv) => {
        if (nRuns === cap) grow();
        const id = nRuns++;
        if (y !== curY) {
          if (y === curY + 1) { ps = cs; pe = id; } else { ps = pe = id; }
          cs = id; curY = y;
        }
        rX0[id] = x0; rX1[id] = x1; rY[id] = y; rPar[id] = id; rMin[id] = minv;
        for (let p = ps; p < pe; p++) {                   // 8-conn merge with prev row
          if (rX1[p] < x0 - 1) { if (p === ps) ps++; continue; }
          if (rX0[p] > x1 + 1) break;
          const ra = find(id), rb = find(p);
          if (ra !== rb) rPar[ra] = rb;
        }
      };
      const piece = (x0, x1, i) => {
        let mv;
        if (x0 === aX0[i] && x1 === aX1[i]) mv = aMin[i];
        else { mv = 255; const b = aY[i] * w;
          for (let xx = x0; xx <= x1; xx++) { const v = gray[b + xx]; if (v < mv) mv = v; } }
        emit(x0, x1, aY[i], mv);
      };
      for (let i = 0; i < nRaw; i++) {
        const y = aY[i], ivs = rowIvs[y];
        if (!ivs) { emit(aX0[i], aX1[i], y, aMin[i]); continue; }
        if (!ivs.sorted) { ivs.sort((p, q) => p[0] - q[0]); ivs.sorted = true; }
        let cur = aX0[i]; const end = aX1[i];
        for (const [m0, m1] of ivs) {
          if (m1 <= cur) continue;
          if (m0 > end) break;
          if (m0 > cur) piece(cur, m0 - 1, i);
          if (m1 > cur) cur = m1;
          if (cur > end) break;
        }
        if (cur <= end) piece(cur, end, i);
      }
      // accumulate per-root n/minv/bbox (root-indexed typed arrays)
      const cN = new Int32Array(nRuns), cMin = new Int32Array(nRuns),
        cX0 = new Int32Array(nRuns), cX1 = new Int32Array(nRuns),
        cY0 = new Int32Array(nRuns), cY1 = new Int32Array(nRuns);
      for (let i = 0; i < nRuns; i++) {
        const r = find(i);
        if (!cN[r]) { cMin[r] = 255; cX0[r] = w; cX1[r] = 0; cY0[r] = h; cY1[r] = 0; }
        cN[r] += rX1[i] - rX0[i] + 1;
        if (rMin[i] < cMin[r]) cMin[r] = rMin[i];
        if (rX0[i] < cX0[r]) cX0[r] = rX0[i]; if (rX1[i] > cX1[r]) cX1[r] = rX1[i];
        if (rY[i] < cY0[r]) cY0[r] = rY[i]; if (rY[i] > cY1[r]) cY1[r] = rY[i];
      }
      // GRAPHIC RESIDUE: a coloured emblem (a seal, a logo) is whitened by
      // colourInk where no pen explains it, but its neutral parts — a black
      // eagle, the ring's lettering — survive as components no set can read:
      // 2,700 of a 69-page memo's 5,598 □ were one agency seal (2026-09-23).
      // A big component whose padded bbox is ≥ 15 % whitened colour is the
      // graphic's own and is masked (text on paper has 0 % — a blue link is
      // CONVERTED, not whitened, so it keeps every pixel). Summed-area table
      // over the whitened map, once per page; page.whitened is colourInk's.
      const wh = page.whitened;
      let sat = null;
      if (wh) {
        sat = new Int32Array((w + 1) * (h + 1));
        for (let y = 1; y <= h; y++) { let row = 0; for (let x = 1; x <= w; x++) { row += wh[(y - 1) * w + x - 1]; sat[y * (w + 1) + x] = sat[(y - 1) * (w + 1) + x] + row; } }
      }
      const whitenedShare = (x0, x1, y0, y1) => {
        const a = Math.max(0, x0 - 2), b = Math.min(w, x1 + 3), c = Math.max(0, y0 - 2), d = Math.min(h, y1 + 3), W1 = w + 1;
        return (sat[d * W1 + b] - sat[c * W1 + b] - sat[d * W1 + a] + sat[c * W1 + a]) / ((b - a) * (d - c));
      };
      // Inside a large multicolour emblem even the small, detached specks
      // belong to the picture. Require the entire component to lie inside
      // it (allow the antialiased fringe) AND colour close to the ink.
      const inGraphic = (x0, x1, y0, y1) => sat && page.graphics?.some(g =>
        x0 >= g.x0 - 2 && x1 <= g.x1 + 2 && y0 >= g.y0 - 2 && y1 <= g.y1 + 2 &&
        whitenedShare(x0 - 4, x1 + 4, y0 - 4, y1 + 4) >= 0.05);
      // The thin frame a browser draws round a small missing picture is the icon's: one
      // component, one pixel wide, with the icon inside, and not much larger. It went as
      // residue while the icon was whitened colour (198 of its cells, 15 % as below). The
      // icon is no colour of the page any more, and to count it as such would take the
      // letter beside it too. Two pixels over: the palette step leaves a cell of 247
      // against the frame here and there, and no letter fits in two.
      const iconFrame = r => pictures.some(({ x, y }) => cX0[r] < x && cX1[r] > x + 15 && cY0[r] < y && cY1[r] > y + 15
        && cN[r] <= 2 * (cX1[r] - cX0[r] + cY1[r] - cY0[r]) + 2 && 198 >= 0.15 * (cX1[r] - cX0[r] + 5) * (cY1[r] - cY0[r] + 5));
      // AN UNDERLINED BLANK (docs/LAWS.md §17): a mail's underlined line of one space is a
      // black stroke one row high and as long as the space of Times 12 pt, 4 px, wherever it
      // starts: `0 0 0 0` or `210 0 0 0 44`, whose coverage is 4.00 too. It is a line and no
      // letter: of 339,693 glyph pictures of the library (every character, phase and size) none
      // is one row of black with that coverage. Alone only, no ink 16 px beside, 14 above and 6 below.
      const blank = r => {
        if (cY0[r] !== cY1[r] || cN[r] < 4 || cN[r] > 5 || cMin[r] !== 0) return false;
        const y = cY0[r], x0 = cX0[r], x1 = cX1[r]; let cover = 0;
        for (let x = x0; x <= x1; x++) { const v = gray[y * w + x]; if (v && x !== x0 && x !== x1) return false; cover += (255 - v) / 255; }
        if (Math.abs(cover - 4) > 0.02) return false;
        for (let a = Math.max(0, y - 14); a <= Math.min(h - 1, y + 6); a++) for (let x = Math.max(0, x0 - 16); x <= Math.min(w - 1, x1 + 16); x++)
          if ((gray[a * w + x] < 255 || wh?.[a * w + x]) && !mask[a * w + x] && !(a === y && x >= x0 && x <= x1)) return false;
        return true;
      };
      // classify roots in first-run (raster) order; cls 1 = mask its pixels
      const cls = new Uint8Array(nRuns), named = new Set();                       // (named: an object's, or a known icon's)
      for (let i = 0; i < nRuns; i++) {
        const r = find(i);
        if (!cN[r] || cls[r]) continue;                   // visited via earlier run
        cls[r] = 2;                                       // classified, keep
        if (cMin[r] >= 244 || (cN[r] <= 12 && inGraphic(cX0[r], cX1[r], cY0[r], cY1[r]))) cls[r] = 1;
        else if (blank(r)) { cls[r] = 1; named.add(r); objects.push({ y0: cY0[r], y1: cY0[r] + 1, x0: cX0[r], x1: cX1[r] + 1, type: 'rule', name: 'underlined blank' }); }
        else if (cN[r] > 12) { if (iconFrame(r)) { cls[r] = 1; named.add(r); } else if ((sat && whitenedShare(cX0[r], cX1[r], cY0[r], cY1[r]) >= 0.15)) cls[r] = 1; else bigs.push([cX0[r], cX1[r], cY0[r], cY1[r]]); }
        else if (cX1[r] - cX0[r] < 4 && cY1[r] - cY0[r] < 4)
          smalls.push({ x0: cX0[r], x1: cX1[r], y0: cY0[r], y1: cY1[r], minv: cMin[r], r });
      }
      // All neighbourhood questions below ("is this speck near text / near a
      // sibling speck?") are answered from a 16px bucket grid instead of
      // walking every big blob per speck (smalls × bigs × restart rounds —
      // the dominant remaining cost on residue-heavy pages). The keep set is
      // a monotone closure and the swarm groups are a partition, so the
      // verdicts are identical to the old restart-loop by construction.
      // Pages with no smalls skip every allocation here.
      if (smalls.length) {
        for (const o of objects) bigs.push([o.x0, o.x1, o.y0, o.y1]);
        const gw = (w >> 4) + 2, gh = (h >> 4) + 2;
        const cellsOf = (x0, x1, y0, y1, f) => {
          const cx0 = Math.max(0, x0 >> 4), cx1 = Math.min(gw - 1, x1 >> 4);
          const cy0 = Math.max(0, y0 >> 4), cy1 = Math.min(gh - 1, y1 >> 4);
          for (let cy = cy0; cy <= cy1; cy++)
            for (let cx = cx0; cx <= cx1; cx++) f(cy * gw + cx);
        };
        // transitive keep: an ellipsis dot 10px from the word but 4px from
        // its sibling dot is text — each kept small extends the neighbourhood
        // (grid seed from the bigs, then BFS speck-to-speck)
        const bigGrid = new Array(gw * gh), smGrid = new Array(gw * gh);
        for (const b of bigs)
          cellsOf(b[0] - 8, b[1] + 8, b[2] - 8, b[3] + 8, c => (bigGrid[c] ??= []).push(b));
        for (const s of smalls)
          cellsOf(s.x0, s.x1, s.y0, s.y1, c => (smGrid[c] ??= []).push(s));
        const queue = [];
        for (const s of smalls) {
          let hit = false;
          cellsOf(s.x0, s.x1, s.y0, s.y1, c => {
            if (hit || !bigGrid[c]) return;
            for (const [bx0, bx1, by0, by1] of bigGrid[c])
              if (s.x0 <= bx1 + 8 && s.x1 >= bx0 - 8 && s.y0 <= by1 + 8 && s.y1 >= by0 - 8) {
                hit = true; return;
              }
          });
          if (hit) { s.keep = true; queue.push(s); }
        }
        while (queue.length) {
          const q = queue.pop();
          cellsOf(q.x0 - 8, q.x1 + 8, q.y0 - 8, q.y1 + 8, c => {
            const lst = smGrid[c]; if (!lst) return;
            for (const t of lst)
              if (!t.keep && t.x0 <= q.x1 + 8 && t.x1 >= q.x0 - 8 &&
                  t.y0 <= q.y1 + 8 && t.y1 >= q.y0 - 8) { t.keep = true; queue.push(t); }
          });
        }
        // isolated smalls: faint ones are residue outright; DARK ones are real
        // punctuation unless they come in a swarm (emblem residue is dozens of
        // specks chained ≤12px apart — a sentence period stranded after a
        // whitened hyperlink is alone and stays readable)
        const iso = smalls.filter(s => !s.keep && s.minv < 160);
        const isoGrid = new Array(gw * gh);
        for (const s of iso) { s.grp = null;
          cellsOf(s.x0, s.x1, s.y0, s.y1, c => (isoGrid[c] ??= []).push(s)); }
        const groups2 = [];
        for (const s of iso) {
          if (s.grp) continue;
          const g2 = [s]; s.grp = g2;
          for (let gi = 0; gi < g2.length; gi++) {
            const q = g2[gi];
            cellsOf(q.x0 - 12, q.x1 + 12, q.y0 - 12, q.y1 + 12, c => {
              const lst = isoGrid[c]; if (!lst) return;
              for (const t of lst)
                if (!t.grp && q.x0 <= t.x1 + 12 && q.x1 >= t.x0 - 12 &&
                    q.y0 <= t.y1 + 12 && q.y1 >= t.y0 - 12) { t.grp = g2; g2.push(t); }
            });
          }
          groups2.push(g2);
        }
        // …and the bullets of a list are no swarm: alike, one under the other, a line apart (115 lines of a hotel's
        // mail certified without them, EFTA00287890 p2)
        const list = g2 => { g2.sort((a, b) => a.y0 - b.y0); return g2.every((s, k) => Math.abs(s.x0 - g2[0].x0) <= 1 && Math.abs(s.x1 - g2[0].x1) <= 1 && (!k || s.y0 - g2[k - 1].y1 >= 8)); };
        for (const g2 of groups2)
          if (g2.length < 4 || list(g2)) for (const s of g2) s.keep = true;
      }
      for (const s of smalls)
        if (!s.keep) cls[s.r] = 1;
      // one masking sweep: ghosts + unkept smalls, run-wise. What is no object and not almost white
      // is kept by the piece: it was judged by its neighbourhood, and by black ink's measure (otherInks)
      const debris = new Map();
      for (let i = 0; i < nRuns; i++) {
        const r = find(i);
        if (cls[r] !== 1) continue;
        const b = rY[i] * w; mRows[rY[i]] = 1;
        for (let xx = rX0[i]; xx <= rX1[i]; xx++) mask[b + xx] = 1;
        if (cMin[r] >= 244 || named.has(r)) continue;
        let d = debris.get(r); if (!d) debris.set(r, d = { x0: cX0[r], x1: cX1[r], y0: cY0[r], y1: cY1[r], runs: [] });
        d.runs.push(rY[i], rX0[i], rX1[i]);
      }
      mask._debris = [...debris.values()];
    }
    mask._rows = mRows;
    mask._edge = edge;
    mask._edgeV = edgeV;
    return { mask, objects };
  }

  // ---- which boxes are redaction bars ----
  // detectObjects types by height alone (≤ 4 rows a rule, taller a box), so
  // anything dark and wide arrives as a 'box': the reader only needs it
  // masked. A consumer asking where the redactions are needs more, and the
  // shape answers most of it from the pixels alone, before any line is read:
  // a redaction is a filled rectangle laid over text, on paper — bounded by
  // paper, by the text it did not cover, or by another bar. What arrives as
  // a box and is none:
  //   'sliver'      under 5 px wide: a piece the box passes cut off a bar's
  //                 end or a frame's side; no name fits it.
  //   'page edge'   a band along an edge of the page, half its length or
  //                 more: a scan's border, a page-wide banner.
  //   'dark shape'  a piece of something solid that is no rectangle, judged
  //                 on the page's solid CORE — dark (≤ CORE_DARK) with its
  //                 whole 5 × 5 neighbourhood, so glyph strokes (1–4 px) and
  //                 a bar's soft rim fall away — taking the core component
  //                 the box is part of, within SHAPE_WIN px. It reaches past
  //                 the box where no other object is, by a 9 × 9 block's
  //                 worth (OUTSIDE_MIN: a big letter's stem, the rest of a
  //                 logo; a bold scanned glyph or a marker bar's round end
  //                 is a few pixels); or it closes round HOLES_MIN
  //                 paper-light pixels or more in letter-shaped holes (white
  //                 letters on a black plate: a banner, a button, a table's
  //                 header, a reversed-out logo — letters closer than the
  //                 erosion are one hole, so it is their light that counts);
  //                 or a side of its outline slides one way, 5 px or more at
  //                 a pixel every 4 rows or faster (a bullet's round caps, a
  //                 letter's diagonal, a photograph). Stacked bars stay
  //                 rectangles: their outline steps where one bar meets the
  //                 next, and a separator between two bars of a line is a
  //                 slot. The boxes whose cores join are one shape and share
  //                 its verdict.
  //   'lone rule'   thin (≤ THIN_ROWS rows) and no text at it: nothing
  //                 peeking past its long edges and no ink on its rows
  //                 within BESIDE_PX of its ends — a form's thick rule, a
  //                 table's border, a footer line (5–8 rows). A bar that
  //                 thin is laid over small text and the text shows: the
  //                 39 × 7 bar over `Nadia` in EFTA01987274's header leaves
  //                 the descenders below it, and `From:` stands 19 px to its
  //                 left (a label's tab stop can be 35: `bill    ████`).
  //                 Peeking ink touches the bar — the row on its edge, where
  //                 a cut glyph goes on; a table keeps a blank row between
  //                 its text and its rules — and is a row of strokes, not of
  //                 fill (≤ 70 % of the width): fill there that no object
  //                 owns makes the box the slice of a dark plate ('dark
  //                 shape'). A thin box within 3 rows of a taller box is a
  //                 slice of that stack, judged with it. A bar of 9 rows and
  //                 more passes: a line of small text redacted alone on its
  //                 line (a signature under `Kind regards,`) is that tall.
  // Ink includes colour the page lost: on a colour page, text whose tint no
  // pen explains is whitened (colourInk), and is the text all the same.
  // Returns one verdict per object, null for the objects that are not boxes:
  // { bar, why, outside, holes, drift, peek, beside } — why names what
  // failed (null for a bar); the rest is the evidence, peek and beside the
  // text at the box (glyph pixels on its edge rows, ink beside its ends),
  // which a consumer may weigh against a line's height. Pure in the page
  // pixels and the object list; the reader never calls it.
  const CORE_DARK = 128, SHAPE_WIN = 40, OUTSIDE_MIN = 25, HOLES_MIN = 40, THIN_ROWS = 8, BESIDE_PX = 60;
  function barShapes(page, objects) {
    const { w, h, gray } = page;
    if (!objects.some(o => o.type === 'box')) return objects.map(() => null);
    // the solid core, separably: 5 dark in a row, then 5 such in a column —
    // and its counterpart in paper, 5 × 5 light (> 160), which no white
    // letter's 1–4 px strokes hold
    const erode5 = test => {
      const hr = new Uint8Array(w * h), out = new Uint8Array(w * h), vrun = new Uint8Array(w);
      for (let y = 0; y < h; y++) {
        let run = 0;
        for (let x = 0, i = y * w; x < w; x++, i++) {
          run = test(gray[i]) ? run + 1 : 0;
          if (run >= 5) hr[i - 2] = 1;
        }
      }
      for (let y = 0; y < h; y++)
        for (let x = 0, i = y * w; x < w; x++, i++) {
          vrun[x] = hr[i] ? Math.min(5, vrun[x] + 1) : 0;
          if (vrun[x] >= 5) out[i - 2 * w] = 1;
        }
      return out;
    };
    const core = erode5(v => v <= CORE_DARK), paper = erode5(v => v > 160);
    // every object's cells, one pixel wider for its soft rim
    const owned = new Uint8Array(w * h);
    for (const b of objects)
      for (let y = Math.max(0, b.y0 - 1); y < Math.min(h, b.y1 + 1); y++)
        owned.fill(1, y * w + Math.max(0, b.x0 - 1), y * w + Math.min(w, b.x1 + 1));
    const links = objects.map(() => []);                  // boxes whose core joins this one's
    const stackOf = objects.map(() => null);              // a thin box's taller neighbours: its stack
    const verdicts = objects.map((o, i) => {
      if (o.type !== 'box') return null;
      const bw = o.x1 - o.x0, bh = o.y1 - o.y0;
      const v = { bar: true, why: null, outside: 0, holes: 0, drift: false, peek: null, beside: null };
      if (bw < 5) return { ...v, bar: false, why: 'sliver' };
      if (((o.y0 <= 0 || o.y1 >= h) && 2 * bw >= w) || ((o.x0 <= 0 || o.x1 >= w) && 2 * bh >= h))
        return { ...v, bar: false, why: 'page edge' };
      // the core component of the box, within SHAPE_WIN px of it
      const wx0 = Math.max(0, o.x0 - SHAPE_WIN), wx1 = Math.min(w, o.x1 + SHAPE_WIN);
      const wy0 = Math.max(0, o.y0 - SHAPE_WIN), wy1 = Math.min(h, o.y1 + SHAPE_WIN);
      const ww = wx1 - wx0, wh = wy1 - wy0, cc = new Uint8Array(ww * wh), todo = [];
      for (let y = o.y0; y < o.y1; y++)
        for (let x = o.x0; x < o.x1; x++)
          if (core[y * w + x]) { const k = (y - wy0) * ww + x - wx0; cc[k] = 1; todo.push(k); }
      while (todo.length) {
        const k = todo.pop(), x = k % ww, y = (k - x) / ww;
        for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
          if (nx < 0 || ny < 0 || nx >= ww || ny >= wh) continue;
          const k2 = ny * ww + nx;
          if (!cc[k2] && core[(ny + wy0) * w + nx + wx0]) { cc[k2] = 1; todo.push(k2); }
        }
      }
      // the boxes this core reaches into, past this box's own rows and
      // columns (a box that merely contains another — a frame's bbox round a
      // bar — reaches nothing of it)
      objects.forEach((b, j) => {
        if (j === i || b.type !== 'box') return;
        const x0 = Math.max(b.x0, wx0), x1 = Math.min(b.x1, wx1), y0 = Math.max(b.y0, wy0), y1 = Math.min(b.y1, wy1);
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++)
            if (cc[(y - wy0) * ww + x - wx0] && !(x >= o.x0 && x < o.x1 && y >= o.y0 && y < o.y1)) { links[i].push(j); links[j].push(i); return; }
      });
      // reach: core past the box where no object is
      const colTop = new Int32Array(ww).fill(-1), colBot = new Int32Array(ww).fill(-1);
      for (let y = 0; y < wh; y++)
        for (let x = 0; x < ww; x++) {
          if (!cc[y * ww + x]) continue;
          if (colTop[x] < 0) colTop[x] = y;
          colBot[x] = y;
          if (!owned[(y + wy0) * w + x + wx0]) v.outside++;
        }
      if (v.outside >= OUTSIDE_MIN) return { ...v, bar: false, why: 'dark shape' };
      // holes: a gap between two runs of a row with core above AND below it
      // in its columns; gaps on consecutive rows that overlap are one hole.
      // Only a hole the shape of a letter counts, and what counts is its
      // light pixels. Not the slot a separator leaves between two bars of a
      // line, closed by the bars of the lines above and below (`<███>,
      // "███` in a block of header bars): its sides keep their columns, and
      // slots that line up on three lines step twice (EFTA00334125 p2, bars
      // a `/` separates) where a letter's outline steps row after row. Not
      // the seam where one line's bars meet the next's: a row or two of
      // soft edge that the erosion widens to a 6-row hole, light (> 160) on
      // 1–2 of them (EFTA00393954 p1 y859) — a letter is light on 4 rows or
      // more. Not the slivers a `/` leaves (under 20 light pixels). And not
      // open paper: 5 × 5 light, which no white letter's strokes hold.
      let open = [];
      const found = [];
      const L = [], R = [];                                // outline, per row of the component
      for (let y = 0; y < wh; y++) {
        const runs = [];
        for (let x = 0; x < ww; x++) {
          if (!cc[y * ww + x]) continue;
          let e = x;
          while (e < ww && cc[y * ww + e]) e++;
          runs.push([x, e]); x = e;
        }
        if (runs.length) { L.push(runs[0][0]); R.push(runs[runs.length - 1][1]); }
        const gaps = [];
        for (let m = 1; m < runs.length; m++) {
          const g0 = runs[m - 1][1], g1 = runs[m][0];
          let up = false, dn = false;
          for (let x = g0; x < g1 && !(up && dn); x++) {
            if (colTop[x] >= 0 && colTop[x] < y) up = true;
            if (colBot[x] > y) dn = true;
          }
          if (up && dn) gaps.push([g0, g1]);
        }
        const next = [];
        for (const [g0, g1] of gaps) {
          let hole = open.find(p => p.g0 < g1 && p.g1 > g0)?.hole;
          if (!hole) found.push(hole = { rows: 0, px: 0, steps: 0 });
          if (hole.y === y - 1 && (g0 !== hole.g0 || g1 !== hole.g1)) hole.steps++;
          hole.y = y; hole.g0 = g0; hole.g1 = g1;
          let light = 0;                                   // paper-light pixels of the gap
          for (let x = g0, off = (y + wy0) * w + wx0; x < g1; x++) {
            if (gray[off + x] > 160) light++;
            if (paper[off + x]) hole.paper = true;
          }
          if (light && hole.at !== y) { hole.rows++; hole.at = y; }
          hole.px += light;
          next.push({ g0, g1, hole });
        }
        open = next;
      }
      for (const hl of found)
        if (hl.steps > 2 && hl.rows >= 4 && hl.px >= 20 && !hl.paper) v.holes += hl.px;
      if (v.holes >= HOLES_MIN) return { ...v, bar: false, why: 'dark shape' };
      // drift: a side that slides one way through small steps (≤ 2 px a
      // row), 5 px or more and at least a pixel every 4 rows — a curve, a
      // diagonal. Where one bar meets the next the side jumps, a bar's soft
      // edge jitters by a pixel and back, a skewed scan's moves a pixel in
      // dozens of rows: none of them slides.
      for (const side of [L, R]) {
        let s = 0, dir = 0;
        for (let m = 1; m <= side.length; m++) {
          const d = m < side.length ? side[m] - side[m - 1] : 99;
          if (Math.abs(d) <= 2 && (d === 0 || dir === 0 || Math.sign(d) === dir)) { if (d) dir = Math.sign(d); continue; }
          const net = Math.abs(side[m - 1] - side[s]), rows = m - 1 - s;
          if (net >= 5 && rows <= 4 * net) v.drift = true;
          // a turn starts the next slide where this one ended
          if (Math.abs(d) <= 2) { s = m - 1; dir = Math.sign(d); } else { s = m; dir = 0; }
        }
      }
      if (v.drift) return { ...v, bar: false, why: 'dark shape' };
      // ink, or colour the page lost (`John C <████> wrote:` in warm dark
      // gray, whitened, EFTA01193766)
      const lost = page.whitened;
      const ink = (x, y) => !owned[y * w + x] && (gray[y * w + x] < CORE_DARK || (lost && lost[y * w + x]));
      // the text at it: strokes on the rows touching its long edges, ink on
      // its own rows near its ends — evidence for every box, a condition
      // for a thin one
      let peek = 0, fill = false;
      for (const y of [o.y0 - 1, o.y1]) {
        if (y < 0 || y >= h) continue;
        let n = 0;
        for (let x = o.x0; x < o.x1; x++) if (ink(x, y)) n++;
        if (n <= 0.7 * bw) peek = Math.max(peek, n);
        else fill = true;
      }
      let beside = 0;
      for (let y = o.y0; y < o.y1; y++) {
        for (let x = Math.max(0, o.x0 - BESIDE_PX); x < o.x0; x++) if (ink(x, y)) beside++;
        for (let x = o.x1; x < Math.min(w, o.x1 + BESIDE_PX); x++) if (ink(x, y)) beside++;
      }
      v.peek = peek; v.beside = beside;
      if (bh > THIN_ROWS) return v;
      // a thin box: a slice of a stack is its stack's business — it takes
      // the stack's verdict once that is known (below)
      const stack = [];
      objects.forEach((b, j) => {
        if (b !== o && b.type === 'box' && b.y1 - b.y0 > THIN_ROWS &&
            b.x0 < o.x1 && b.x1 > o.x0 && b.y0 <= o.y1 + 3 && b.y1 >= o.y0 - 3) stack.push(j);
      });
      if (stack.length) { stackOf[i] = stack; return v; }
      if (fill) return { ...v, bar: false, why: 'dark shape' };
      if (peek < 3 && beside < 3) return { ...v, bar: false, why: 'lone rule' };
      return v;
    });
    // One shape, one verdict: the pieces of a plate whose core joins up are
    // all the plate's, also the slice whose own window never reached the
    // lettering (`Manage Your Booking`, the band right of the words).
    const seen = new Uint8Array(objects.length);
    verdicts.forEach((v, i) => {
      if (!v || seen[i]) return;
      const group = [i];
      seen[i] = 1;
      for (let k = 0; k < group.length; k++)
        for (const j of links[group[k]]) if (!seen[j]) { seen[j] = 1; group.push(j); }
      if (group.some(j => verdicts[j]?.why === 'dark shape'))
        for (const j of group) if (verdicts[j]?.bar) verdicts[j] = { ...verdicts[j], bar: false, why: 'dark shape' };
    });
    // A slice resting on a stack of dark shapes is a piece of that shape: the
    // black between a seal's two white letters, cut off from the rest of the
    // seal's core by the letters themselves (synth/specs/memo.json). Only a
    // slice whose every taller neighbour is a dark shape, and nothing spreads
    // on through it — a bar it also rests on keeps it a bar.
    stackOf.forEach((stack, i) => {
      if (stack && verdicts[i]?.bar && stack.every(j => verdicts[j]?.why === 'dark shape'))
        verdicts[i] = { ...verdicts[i], bar: false, why: 'dark shape' };
    });
    return verdicts;
  }

  // ---- ink bands ----
  function findBands(page, mask) {
    const inked = new Uint8Array(page.h);
    for (let y = 0; y < page.h; y++) {
      const off = y * page.w;
      for (let x = 0; x < page.w; x++)
        if (page.gray[off + x] < 255 && !(mask && mask[off + x])) { inked[y] = 1; break; }
    }
    const bands = [];
    let start = -1;
    for (let y = 0; y <= page.h; y++) {
      const on = y < page.h && inked[y];
      if (on && start < 0) start = y;
      if (!on && start >= 0) { bands.push([start, y]); start = -1; }
    }
    return bands;
  }

  // ---------------- anchor-column candidate index ----------------
  // Candidates grouped ("sorted") by the ink-row bit pattern of their FIRST
  // ink column, as a 64-bit mask over the band window's rows (bit =
  // dy+row+maxAsc). The scanner anchors every candidate with its first ink
  // column on the probe column, and a candidate is provably dead when the
  // page is white at a pixel it predicts as ink (fresh pred < 255: white page
  // rejects). So one AND per GROUP replaces the per-candidate pixel walk for
  // every group that needs ink where the page has none. Near-white
  // predictions (pred > 254−2·TOL) prove nothing from a white page and stay
  // out of the mask. Tie-break on the original candidate order (_i) keeps
  // acceptance independent of group iteration order.
  // ---- discriminating-first ink order ----
  // tryCand walks a candidate's ink arrays in order and hard-rejects at the
  // first pixel the page cannot support; its verdict is order-invariant
  // (reject iff ANY pixel hard-fails, counts are sums), so the walk order is
  // free to choose. Build order (column-major, left→right) is pessimal: the
  // scanner anchors every candidate by its first ink column, so the left edge
  // nearly always matches and wrong candidates die late (~9 px). Reorder by
  // pool-census rarity — pixels whose (row, col, byte-bucket) prediction is
  // shared by the fewest pool mates first — and rejects die in ~3 px. Applied
  // once per pool (guarded), in the aligned frame row = dy+r, col = c−inkLeft.
  function rareOrder(cands) {
    const census = new Map();
    const key = (g, k) =>
      ((g.dy + g.inkR[k] + 64) << 12) | ((g.inkC[k] - g.inkLeft) << 3) | (g.inkB[k] >> 5);
    for (const g of cands) for (let k = 0; k < g.inkC.length; k++)
      census.set(key(g, k), (census.get(key(g, k)) || 0) + 1);
    for (const g of cands) {
      const n = g.inkC.length;
      if (g._rare || n < 2) { g._rare = 1; continue; }
      g._rare = 1;
      const idx = Array.from({ length: n }, (_, k) => k);
      const sc = idx.map(k => census.get(key(g, k)));
      idx.sort((a, b) => sc[a] - sc[b] || g.inkB[a] - g.inkB[b] || a - b);
      const pick = (arr) => { const out = new arr.constructor(n); for (let i = 0; i < n; i++) out[i] = arr[idx[i]]; return out; };
      g.inkC = pick(g.inkC); g.inkR = pick(g.inkR); g.inkB = pick(g.inkB); g.inkA = pick(g.inkA);
    }
  }

  function anchorGroups(set, phy, quant, TOL) {
    const cands = set.byPhy.get(phy) ?? [];
    const ASC = set.maxAsc, span = ASC + set.maxDesc;
    if (!cands._rare) { rareOrder(cands); cands._rare = true; }
    if (span > 64) return null;                        // mask would overflow: plain path
    cands.forEach((g, i) => { g._i = i; });
    // Per glyph column, TWO row masks. Ink mask (m): rows whose fresh-canvas
    // prediction is provably non-white — one AND rejects the candidate when it
    // needs ink where the page is white. Dark mask (d): rows whose prediction
    // stays under the dark threshold for EVERY canvas state — the composite
    // law (cv·(256−e))>>8 is monotone in cv, so any composite predicts ≤ the
    // fresh-canvas byte, and quantMap is monotone — so q(pred)+t < 160 holds
    // whenever q(gb)+2·TOL < 160, and a page byte ≥ 160 (and not skip) at that
    // row makes tryCand reject for sure. Linear-law candidates keep d = 0:
    // their shift accumulation breaks the ≤-gb bound (no filter, no risk).
    // Three thresholds, same argument each: a candidate needing a byte under
    // T at a row where the page is ≥ T (and not skip) is dead. 255 is the ink
    // mask (the grouping key), 160 the dark mask — both on the first two
    // columns — and 96 the STEM mask, taken on whichever column of the glyph
    // has the most rows under 96 and tested at that column of the page. A
    // glyph's first ink column is its lightest (antialiased edge), so the
    // first two columns alone let ~57 trials per anchor through on a
    // wrong-face page (measured 2026-09-03, 77 sets); its stem is dark in
    // every face, and a stem at the wrong rows or depth kills the candidate
    // before the trial.
    const colBits = (g, colRel) => {                   // [m0, m1, d0, d1, k0, k1]
      let m0 = 0, m1 = 0, d0 = 0, d1 = 0, k0 = 0, k1 = 0;
      const linG = g.lin ?? set.linear;
      for (let k = 0; k < g.inkC.length; k++) {
        if (g.inkC[k] !== g.inkLeft + colRel) continue;
        const pred = quant ? quant[g.inkB[k]] : g.inkB[k];   // fresh-canvas prediction (lin: pred = gb, shifts cancel)
        if (pred > 254 - 2 * TOL) continue;
        const bit = g.dy + g.inkR[k] + ASC;
        if (bit >= 0 && bit < span) {
          const b = bit < 32 ? 1 << bit : 1 << (bit - 32), hi = bit >= 32;
          if (hi) m1 |= b; else m0 |= b;
          if (!linG) {
            // (a coloured pixel takes the byte itself, unquantized: §9)
            const most = Math.max(pred, g.inkB[k]);
            if (most < 160 - 2 * TOL) { if (hi) d1 |= b; else d0 |= b; }
            if (most < 96 - 2 * TOL) { if (hi) k1 |= b; else k0 |= b; }
          }
        }
      }
      return [m0, m1, d0, d1, k0, k1];
    };
    const popcnt = (v) => { v = v - ((v >>> 1) & 0x55555555); v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
    const groups = new Map();
    // chain index (advance chaining): the same per-candidate column masks,
    // bucketed by ¼-px x-phase and then by dx+inkLeft — at a KNOWN pen only
    // ¼ of the pool applies, and of those only the ≤3 dx+inkLeft buckets whose
    // first ink column can land on the anchor are ever walked (a fixed pen
    // puts each glyph's first ink column at pi + that offset).
    const byPhase = [[], [], [], []];
    for (const g of cands) {
      const [m0, m1, d00, d01] = colBits(g, 0), [n0, n1, d10, d11] = colBits(g, 1);
      // stem column: the glyph column with the most rows predicted under 96
      let sc = 0, s0 = 0, s1 = 0, sn = 0;
      for (let c = 0; c < g.w - g.inkLeft; c++) {
        const cb = colBits(g, c), pc = popcnt(cb[4]) + popcnt(cb[5]);
        if (pc > sn) { sn = pc; sc = c; s0 = cb[4]; s1 = cb[5]; }
      }
      // dark masks ride on the candidate record (per-phy records, restamped
      // whenever this index rebuilds for a new quant/tol config) — grouping
      // stays on the ink masks alone, so the dark check is per member
      g._d00 = d00; g._d01 = d01; g._d10 = d10; g._d11 = d11;
      g._sc = sc; g._s0 = s0; g._s1 = s1;
      let grp = groups.get(m0 + ',' + m1);
      if (!grp) groups.set(m0 + ',' + m1, grp = { m0, m1, subs: new Map() });
      let sub = grp.subs.get(n0 + ',' + n1);
      if (!sub) grp.subs.set(n0 + ',' + n1, sub = { n0, n1, members: [] });
      sub.members.push(g);
      byPhase[Math.round(g.phx * 4) & 3].push({ g, m0, m1, n0, n1, d00, d01, d10, d11, d: g.dx + g.inkLeft });
    }
    const chain = byPhase.map(arr => {
      if (!arr.length) return null;
      const dMin = Math.min(...arr.map(c => c.d)), dMax = Math.max(...arr.map(c => c.d));
      const buckets = Array.from({ length: dMax - dMin + 1 }, () => null);
      for (const c of arr) (buckets[c.d - dMin] ??= []).push(c);
      return { dMin, buckets };
    });
    const list = [...groups.values()];
    for (const grp of list) grp.subs = [...grp.subs.values()];
    return { groups: list, flat: flatIndex(list), chain };
  }

  // The anchor index as flat typed arrays — the scanner's anchor loop walks
  // groups, then a surviving group's subs, then a surviving sub's members,
  // and touches a candidate OBJECT only once every mask has passed: on a
  // wrong-face page that loop was a third of a pass in property loads.
  //   gm[2i..]  group ink masks (col 0)     gs[2i..]  its sub range [a, b)
  //   sn[2i..]  sub ink masks (col 1)       sm[2i..]  its member range [a, b)
  //   md[4i..]  member dark masks (cols 0, 1)  ms[3i..]  stem column, stem masks
  //   mc[i]     the candidate record
  function flatIndex(groups) {
    let ns = 0, nm = 0;
    for (const grp of groups) { ns += grp.subs.length; for (const sub of grp.subs) nm += sub.members.length; }
    const gm = new Int32Array(2 * groups.length), gs = new Int32Array(2 * groups.length);
    const sn = new Int32Array(2 * ns), sm = new Int32Array(2 * ns);
    const md = new Int32Array(4 * nm), ms = new Int32Array(3 * nm), mc = new Array(nm);
    let si = 0, mi = 0;
    groups.forEach((grp, gi) => {
      gm[2 * gi] = grp.m0; gm[2 * gi + 1] = grp.m1;
      gs[2 * gi] = si;
      for (const sub of grp.subs) {
        sn[2 * si] = sub.n0; sn[2 * si + 1] = sub.n1;
        sm[2 * si] = mi;
        for (const g of sub.members) {
          md[4 * mi] = g._d00 | 0; md[4 * mi + 1] = g._d01 | 0; md[4 * mi + 2] = g._d10 | 0; md[4 * mi + 3] = g._d11 | 0;
          ms[3 * mi] = g._sc | 0; ms[3 * mi + 1] = g._s0 | 0; ms[3 * mi + 2] = g._s1 | 0;
          mc[mi] = g; mi++;
        }
        sm[2 * si + 1] = mi; si++;
      }
      gs[2 * gi + 1] = si;
    });
    return { gm, gs, sn, sm, md, ms, mc, ng: groups.length };
  }

  // chained-pen probes: the exact advance and its ¼-px snap neighbours. The
  // prediction error is bounded by the previous pen's snap (≤1/8 px) plus the
  // layout bias δ ∈ [0, 1/32 px] — under one quarter, so ±1 covers all of it
  // (all probes accumulate before judging; order does not matter)
  const CHAIN_PROBES = [0, -1, 1];

  // the fail flood's stack (scanLine): one typed buffer per module, grown on
  // demand — a pixel can be pushed once per neighbour before it is visited
  const FLOOD_CACHE_PX = 32e6;               // per band: see the flood cache in scanLine
  const FLOOD_STEP_COST = 48;                // …and what a remembered step costs beyond its pixels, in the same unit:
                                             // a band of tiny floods is millions of steps (an object, a typed-array
                                             // header, a key) and filled the heap with hardly a pixel in it
  let flStack = new Int32Array(1 << 12);
  const growStack = (st) => { const n = new Int32Array(st.length * 2); n.set(st); return n; };
  // probe window scratch (scanLine): canvas / skip / edge planes, the flood's
  // visited map with its running generation stamp, and small per-scan arrays
  let scratch = { n: 0 }, scratchUnexpl = new Int32Array(0), flVisBuf = new Int32Array(0), flVisGen = 0, recSeenBuf = new Int32Array(0), recSeenGen = 0;
  const scratchCol = { ink: new Int16Array(256), open: new Int16Array(256) }, scratchMk = new Int32Array(16);
  let stemBuf = new Int32Array(0), stemGen = 0;   // per-column deep masks (scanLine stemMask), stamped with a module-wide generation

  // debug envs (Node/CLI only — inert in the browser, where `process` is
  // undefined): BR_DEBUG=1 (fail pixels), BR_LINE=<baseline> (accept trace),
  // BR_PIX=<col> (per-pixel rejection detail). BR_PIX also disables the
  // fresh-canvas fast path so per-pixel debug output stays complete.
  // BR_PROF=1 prints, per page, the probe count and time by sweep (primary /
  // floor / below / packed) — the cost of a page is its UNREAD bands times the
  // roster, and this is how to see it. BR_PICK=1 prints every band's pick
  // with the sweep that produced it, and the below-sweep decision.
  const HAS_ENV = typeof process !== 'undefined' && !!process.env;
  const DBG_PIX = HAS_ENV && !!process.env.BR_PIX;
  const DBG_LINE = HAS_ENV && process.env.BR_LINE ? +process.env.BR_LINE : null;
  const DBG_ON = HAS_ENV && !!process.env.BR_DEBUG;

  // ---------------- the scanner ----------------
  // Reads one band left→right. Returns {glyphs:[{ch,pen,exact,pending}],
  // fails:[col,...], frags:[col,...], residual, canvas, y0,y1,xFrom,xTo}.
  // maxGlyphs: stop early (baseline probing). TOL relaxes byte-exactness to
  // |Δ|≤TOL per glyph-ink pixel (2×TOL on composite pixels, where two curves'
  // rasterizer deviations compound) — for pages from a NEAR-identical
  // rasterizer (e.g. an older FreeType whose curve corner coverage differs by
  // a few gray levels). 0 = byte-exact (default). QUANT is a palette map (see
  // quantMap) or null. Linear sets (set.linear — the eDiscovery producer):
  // glyph raw alpha bytes composite multiplicatively in 255-space with floor,
  // and the PAGE byte adds +1 per contributing "light" pixel — light iff RAW
  // byte ∈ [128,254], which in linear-set bytes is gb ∈ [129,254] with raw =
  // gb−1. A per-pixel shift count keeps the raw canvas recoverable from page
  // space.
  // the alpha complements k a bar's edge may have whose byte on paper,
  // (255·k)>>8, the page shows as `edge` — through its palette, if it has one
  const edgeKMemo = new WeakMap(), noPalette = {};
  function edgeKs(QUANT, edge) {
    const key = QUANT ?? noPalette;
    let m = edgeKMemo.get(key);
    if (!m) edgeKMemo.set(key, m = []);
    if (m[edge]) return m[edge];
    const ks = [];
    for (let k = 0; k <= 256; k++) { const v = (255 * k) >> 8; if ((QUANT ? QUANT[v] : v) === edge) ks.push(k); }
    return (m[edge] = ks.slice(0, 31));
  }

  function scanLine(page, mask, set, phy, baseline, xFrom, xTo, maxGlyphs = Infinity,
    maxFails = Infinity, TOL = 0, QUANT = null, halos = null, bandTop = null,
    explained = null, bandBot = null, opts = null) {
    if (opts?.halt) opts.halt();                       // a caller with a clock ends the read by throwing: one band can take minutes
    // opts.shadow: read glyphs from their SHADOW alone (no ink on the open
    // page) and treat DARK edge lines (< 160) as edges. Off by default —
    // measured on the gate's real boxes it read 'm' right and '0', '.', '|'
    // wrong (docs/LAWS.md §8), and dark edges slip by one byte in two
    // producers' box compositors (a 147 predicted for a 148, a 40 for a 41).
    const shadowOpt = !!(opts && opts.shadow);
    // opts.rules: the page's rule objects. An underline is interrupted by
    // every descender that crosses it (a 2-px stem plus its AA), and the
    // pieces left outside the detected rule — 17 px, 1 px — are ink no
    // glyph explains; a probe's fail budget then refuses the whole line
    // (EFTA00382173's link lines, once coloured text reads as coverage). A
    // dead component that lies entirely on a rule's rows (±1) and spans at
    // most 2 rows is the rule's own: absorbed silently, in probes and final
    // scans alike, never a □. (Extending the rule itself in detectObjects
    // grew false "rules" along lines of serifs and cost `big` three glyphs.)
    const rules = (opts && opts.rules) || null;
    const q = QUANT ? v => QUANT[v] : v => v;           // palette law (see quantMap)
    // does the page accept this prediction here? (see acceptor above)
    const ACC = acceptor(page, QUANT), okAt = ACC.ok, darkerAt = ACC.darker;
    const lin = set.linear;
    const W = page.w, cands = set.byPhy.get(phy) ?? [];
    // explained-ink canvas over the band window (white = nothing explained
    // yet; don't-care object pixels are pre-absorbed so the scan flows
    // through them)
    const y0 = Math.max(0, baseline - set.maxAsc), y1 = Math.min(page.h, baseline + set.maxDesc);
    const bw = xTo - xFrom, bh = y1 - y0;
    if (bw <= 0 || bh <= 0)
      return { glyphs: [], fails: [], frags: [], residual: 0, canvas: null, y0, y1, xFrom, xTo };
    // Probes (finite maxGlyphs) run hundreds of thousands of times per page and
    // nobody reads their canvas back, so their window arrays come from one
    // module-level scratch (allocation and zeroing were 10% of a wrong-face
    // pass); final scans keep their own — readPage keeps L.canvas.
    const pooled = maxGlyphs !== Infinity;
    const n = bw * bh;
    if (pooled && scratch.n < n) scratch = { n: n * 2, canvas: new Uint8Array(n * 2), skip: new Uint8Array(n * 2),
      isEdge: new Uint8Array(n * 2), isEdgeV: new Uint8Array(n * 2), shifts: new Uint8Array(n * 2) };
    const canvas = pooled ? scratch.canvas.fill(255, 0, n) : new Uint8Array(n).fill(255);
    const shifts = lin ? (pooled ? scratch.shifts.fill(0, 0, n) : new Uint8Array(n)) : null;   // producer +1 count per pixel
    // skip = window-local don't-care overlay: object mask pixels PLUS
    // absorbed-fail pixels (canvas=page alone poisons any LATER candidate
    // overlapping the blob — its pixels then compare against composite math —
    // so a word whose head fell into unexplainable residue could never read
    // from its intact tail). One combined array keeps the candidate hot loop
    // at a single load.
    const skip = pooled ? scratch.skip.fill(0, 0, n) : new Uint8Array(n);   // 1 explained by another line / tol dust,
                                            // 2 fail-absorbed, 3 box BODY (destroyed ink)
    // bar EDGE cells (detectObjects' EDGE MODEL): not skipped — the canvas
    // holds the edge's own byte as prior ink, so a glyph under it is judged on
    // the composite it must leave there
    const isEdge = pooled ? scratch.isEdge.fill(0, 0, n) : new Uint8Array(n);
    const isEdgeV = pooled ? scratch.isEdgeV.fill(0, 0, n) : new Uint8Array(n);   // column-edge cells: where a SHADOW anchor may sit
    const edgeMap = mask._edge ?? null, edgeVMap = mask._edgeV ?? null;
    const colInk = scratchCol.ink, colOpen = scratchCol.open;   // tryCand scratch, per glyph column (zeroed where used)
    const pageAt = (x, y) => page.gray[y * W + x];
    const convAt = page.converted ? (x, y) => page.converted[y * W + x] : () => 0;
    const masked = (x, y) => skip[(y - y0) * bw + (x - xFrom)];
    // the pad cells an accepted glyph's own ink lies on (A PAD HIDES NO
    // GLYPH, at the end) — final scans of a line with a lone rule only
    const padCov = !pooled && rules ? new Uint8Array(n) : null;
    const padCan = padCov ? new Uint8Array(n).fill(255) : null;      // …and what they leave there, on white paper
    const laid = (cv, g, p) => (g.lin ?? lin ? (cv * g.alpha[p] / 255 | 0) + (g.bytes[p] >= 129 && g.bytes[p] !== 255 ? 1 : 0) : (cv * (256 - g.alpha[p] - (g.alpha[p] >> 7))) >> 8);
    // The dark ink in a lone rule's pad that no accepted glyph lies on, on this line's underline rows (from just over the baseline
    // down) where the pad is white along the rule rather than the rule's own anti-aliasing: [window index, …]
    // (The line between two cells of a table stands on the rule under them, one byte from top to foot. No pad hides it: over
    // the pad it is in sight and has been judged, and only its foot lies here. EFTA00173953 p25. What the rule's own rows show of it says nothing:
    // a colour is made black there no more, EFTA00428720 p1)
    const padLeft = (least = 160, from = xFrom, to = xTo) => {
      const out = [], stands = (x, y) => { const v = pageAt(x, y); let n = 1; for (let k = 1; n < 10 && k < 15 && y >= k; k++) if (mask[(y - k) * W + x] !== 1) { if (pageAt(x, y - k) !== v) break; n++; } return n === 10; };
      for (let y = Math.max(y0, baseline - 3); y < y1; y++) {
        let n4 = 0, white = 0; const dark = [];
        for (let x = Math.max(xFrom, from); x < Math.min(xTo, to); x++) {
          const i = (y - y0) * bw + (x - xFrom);
          if (mask[y * W + x] !== 4 || padCov[i]) continue;
          const v = pageAt(x, y); n4++; if (v >= 240) white++; else if (v < least && !stands(x, y)) dark.push(i);
        }
        if (!n4 || !dark.length) continue;
        if (white >= 0.6 * n4) { for (const i of dark) out.push(i); continue; }
        // (two underscores under a short link darken more of its pad than that. The underline's own soft row, or its second one, runs along all
        // of it: so of the stretch of one byte that the rule has over a cell, how much is dark here?)
        // (and what holds one byte for longer than a sign is wide is drawn: the soft row of the next line's bar)
        const asked = new Map(), drawn = x => { const v = pageAt(x, y); let a = x, b = x; while (a > 0 && x - a < 18 && Math.abs(pageAt(a - 1, y) - v) <= 1) a--; while (b < W - 1 && b - a < 18 && Math.abs(pageAt(b + 1, y) - v) <= 1) b++; return b - a > 17; };
        for (const i of dark) {
          if (drawn(xFrom + i % bw)) continue;
          const x = xFrom + i % bw, d = [-1, 1, -2, 2, -3, 3].find(d => y + d >= 0 && y + d < page.h && mask[(y + d) * W + x] === 1); if (!d) { out.push(i); continue; }      // (the rule's nearest row)
          const own = y + d, v = pageAt(x, own), like = q => q >= xFrom && q < xTo && Math.abs(pageAt(q, own) - v) <= 8; let a = x, b = x + 1; while (like(a - 1)) a--; while (like(b)) b++;
          const key = own * W + a; if (!asked.has(key)) { let all = 0, ink = 0; for (let q = a; q < b; q++) if (mask[y * W + q] === 4 && !padCov[(y - y0) * bw + (q - xFrom)]) { all++; if (pageAt(q, y) < 240) ink++; } asked.set(key, ink < 0.7 * all); }
          if (asked.get(key)) out.push(i);
        }
      }
      return out;
    };
    // Is (x, y) on a rule's own rows, no further than a gap round a descender from it, or from a piece of it taken already? A stroke of
    // the rule's shade through (x, y) counts from its ends: 38 px of an underline between two gaps have a middle.
    // But a stroke of another byte, four pixels and more, is no soft end, nor is the end of such a stroke: of two `_` behind a link, 43 on a black line's row, the second went as a piece of it.
    // → that shade, or -1. (Final scans; see opts.rules)
    const shades = new Map(); let ownTo = -1e9;            // (first cell of a rule's row → its shade)
    const level = (x, y) => { const v = pageAt(x, y); let a = x, b = x; while (a > 0 && x - a < 4 && Math.abs(pageAt(a - 1, y) - v) <= 1) a--; while (b < W - 1 && b - x < 4 && Math.abs(pageAt(b + 1, y) - v) <= 1) b++; return b - a + 1; };
    const ownRow = pooled || !rules || !rules.length ? null : (x, y) => {
      for (const r of rules) {
        if (y < r.y0 || y >= r.y1) continue;
        const key = y * W + r.x0; if (!shades.has(key)) shades.set(key, shadeOf(page.gray, key, key + r.x1 - r.x0));
        const own = shades.get(key), full = q => pageAt(q, y) <= own + 8; if (!full(x) && !full(x - 1) && !full(x + 1) && [x - 1, x, x + 1].some(q => pageAt(q, y) < 240 && level(q, y) >= 4)) continue;
        let a = x, b = x; while (a > 0 && x - a < 40 && full(a - 1)) a--; while (b < W - 1 && b - x < 40 && full(b + 1)) b++;
        if ((a <= r.x1 + 24 || a <= ownTo + 24) && b >= r.x0 - 24) return own;
      }
      // (or on the soft row beside it, one byte all along the rule, and of that byte or a soft end of it. A line drawn over one row and a
      // third is a rule of one row to the cleanup, and the piece before the first gap had a □ for the third)
      for (const r of rules) {
        if (y !== r.y0 - 1 && y !== r.y1) continue;
        const key = y * W + r.x0;
        if (!shades.has(key)) { const v = shadeOf(page.gray, key, key + r.x1 - r.x0); let n = 0; for (let q = r.x0; q < r.x1; q++) if (pageAt(q, y) === v) n++; shades.set(key, v < 245 && n >= 0.6 * (r.x1 - r.x0) ? v : -1); }
        const own = shades.get(key), full = q => Math.abs(pageAt(q, y) - own) <= 1; if (own < 0 || !(full(x) || (pageAt(x, y) > own && (full(x - 1) || full(x + 1))))) continue;
        let a = x, b = x; while (a > 0 && x - a < 40 && full(a - 1)) a--; while (b < W - 1 && b - x < 40 && full(b + 1)) b++;
        if ((a <= r.x1 + 24 || a <= ownTo + 24) && b >= r.x0 - 24) return own;
      }
      return -1;
    };
    // Is there a typed stroke in this ink on a rule's rows: a stretch of one byte that is not the rule's, right at it, with no letter over it? Of two
    // `_` behind a link the second was absorbed as a piece of its underline, 43 beside 0. (An underline of another colour has its word over it)
    const typedOn = px => ownRow !== null && px.some(k => {
      const y = k & 0xffff, v = pageAt(k >> 16, y); if (v >= 240 || y <= baseline) return false;      // (over the baseline it is another row's)
      let a = k >> 16, b = a + 1; while (a > xFrom && Math.abs(pageAt(a - 1, y) - v) <= 1) a--; while (b < xTo && Math.abs(pageAt(b, y) - v) <= 1) b++;
      if (b - a < 5) return false;
      const touch = rules.filter(r => y >= r.y0 - 1 && y <= r.y1 && a <= r.x1 + 3 && b >= r.x0 - 3);
      if (!touch.length || touch.some(r => { const at = y * W + r.x0, own = shadeOf(page.gray, at, at + r.x1 - r.x0); return y >= r.y0 && y < r.y1 ? v <= own + 8 : Math.abs(v - own) <= 1; })) return false;
      for (let q = Math.max(y0, baseline - Math.ceil(0.75 * set.sizePx)); q < baseline; q++) for (let x = a; x < b; x++) if (pageAt(x, q) < 200) return false;
      return true;
    });
    const canAt = (x, y) => canvas[(y - y0) * bw + (x - xFrom)];
    const shAt = (x, y) => (lin ? shifts[(y - y0) * bw + (x - xFrom)] : 0);
    const addSh = (x, y, s) => { if (lin) shifts[(y - y0) * bw + (x - xFrom)] += s; };
    // unexplained-ink accounting starts at the BAND top, not the window top:
    // the window extends maxAsc above the baseline so tall candidates can be
    // shape-checked (their ink up there must be white on page), but ink ABOVE
    // the band belongs to the PREVIOUS line (its descenders) — accented
    // capitals grew maxAsc past the line pitch and the scan started failing
    // on the neighbours' ink. The window BOTTOM stays open: a '_'-only band
    // below is deliberately explained through (see readPage's explained map).
    const cTop = bandTop === null || bandTop === undefined ? y0 : Math.max(y0, bandTop);
    // cBot mirrors cTop for SPLIT bands (see readPage): ink at/below the split
    // boundary belongs to the NEXT segment's line — its scan judges it. The
    // bottom stays open (y1) for normal bands: a '_'-only band below is
    // deliberately read and explained through. Accepted glyphs still blend
    // and explain ink beyond cBot — only unexplained-ink JUDGING stops there.
    const cBot = bandBot === null || bandBot === undefined ? y1 : Math.min(y1, Math.max(bandBot, cTop));
    // Flood cache (opts.floodCache, probes only): until a scan accepts its first
    // glyph, everything it does is independent of the glyph set — the anchor
    // column, the fail flood, the absorbed pixels, the dust rule — because
    // canvas, skip and edge cells over the judged rows [cTop, cBot) are the
    // page's, not the set's. readPage probes every set × phase × baseline of
    // a band against the same page state, so the k-th fail (or dust) step of
    // a zero-accept scan with the same (cTop, cBot, xFrom, xTo) is the same
    // flood: cache the component per key and step and replay it. The step's
    // anchor column is checked on replay; any mismatch drops to the live
    // flood. The first accept ends the replay for that scan. (Measured on an
    // unreadable page with 77 sets: 470 k floods per pass, 8 per probe — the
    // probe walks a wrong word three columns at a time, re-flooding the rest.)
    const fc = opts && opts.floodCache && maxGlyphs !== Infinity ? opts.floodCache : null;
    let fcLive = fc !== null, fcSteps = null, fcK = 0;
    if (fc) { const key = cTop + '|' + cBot + '|' + xFrom + '|' + xTo; fcSteps = fc.get(key); if (!fcSteps) fc.set(key, fcSteps = []); }
    // Fused init: don't-care pre-absorb (object-mask pixels AND pixels another
    // line's scan already explained — a neighbouring line's descender/ascender
    // ink inside this window; at small line pitches adjacent lines' row ranges
    // overlap, so that ink is settled evidence of the OTHER line, not this
    // one's) + the per-column count of unexplained pixels (page ≠ q(canvas)),
    // maintained on every later canvas write — nextUnexplained becomes an
    // O(1)-amortized pointer walk instead of rescanning the whole band window
    // after every glyph (the rescan was 80%+ of read time on dense pages).
    // One row-major pass; rows the per-row flags prove carry no mask/explained
    // cells (the common case — probes on virgin bands) reduce to a bare
    // ink-count against q(255). Absorbed cells hold canvas = page, and a page
    // byte is normally accepted where it stands (palette grays are fixpoints
    // — quantMap's available set is read off the page itself); where it is
    // not, the absorb step retires the pixel explicitly (see there).
    const unexpl = pooled ? (scratchUnexpl.length < bw ? (scratchUnexpl = new Int32Array(bw * 2)) : scratchUnexpl.fill(0, 0, bw)) : new Int32Array(bw);
    {
      const g = page.gray, mRows = mask._rows, eRows = explained ? explained._rows : null;
      const q255 = QUANT ? QUANT[255] : 255;
      for (let y = y0; y < y1; y++) {
        const po = y * W, co = (y - y0) * bw - xFrom;
        const judged = y >= cTop && y < cBot;
        const hasM = mRows ? mRows[y] !== 0 : true;      // no flags → assume present
        const hasE = explained !== null && explained !== undefined && (eRows ? eRows[y] !== 0 : true);
        if (hasM || hasE) {
          for (let x = xFrom; x < xTo; x++) {
            if (hasE && explained[po + x]) {
              // skip cells are don't-care and never count as unexplained. A
              // foreign QUANT (a reconstructed palette whose LUT disagrees
              // with an OBSERVED page byte — lut[pv] !== pv) used to count
              // them here; nothing can ever explain such a cell, and the
              // fail-absorb loop could not retire it either → the scan
              // LIVELOCKED on its column (EFTA00093044 p332, 13 h CPU). On
              // true-palette pages every observed byte is a fixpoint and
              // this branch never counted anything — dropping it is a no-op.
              canvas[co + x] = g[po + x];
              skip[co + x] = 1;
            } else if (hasM && mask[po + x]) {
              const ev = edgeMap ? edgeMap[po + x] : 0;
              if (ev && (ev >= 160 || shadowOpt)) {    // bar edge: prior ink, judged
                canvas[co + x] = ev; isEdge[co + x] = 1;
                if (edgeVMap && edgeVMap[po + x]) isEdgeV[co + x] = 1;
                if (lin && ev >= 129 && ev !== 255) shifts[co + x] = 1;
              } else {                                 // body, rule, dust: don't-care
                canvas[co + x] = g[po + x];
                skip[co + x] = mask[po + x] === 2 ? 3 : mask[po + x] === 4 ? 4 : 1;
              }
            } else if (judged && !okAt(po + x, 255, 0)) unexpl[x - xFrom]++;
          }
        } else if (judged) {
          for (let x = xFrom; x < xTo; x++)
            if (!okAt(po + x, 255, 0)) unexpl[x - xFrom]++;
        }
      }
    }
    const setCan = (x, y, v) => {
      const i = (y - y0) * bw + (x - xFrom), pOff = y * W + x;
      const before = !okAt(pOff, canvas[i], 0);
      canvas[i] = v;
      const after = !okAt(pOff, v, 0);
      if (y >= cTop && y < cBot && before !== after && !isEdge[i]) unexpl[x - xFrom] += after ? 1 : -1;
    };
    const nextUnexplained = (fromX) => {
      for (let x = Math.max(fromX, xFrom); x < xTo; x++)
        if (unexpl[x - xFrom] > 0) return x;
      return -1;
    };

    // anchor-column group index (see anchorGroups above); cache per (set, phy) —
    // quant maps are per page, so the cache re-keys on the quant object.
    // BR_PIX disables the index entirely: every candidate gets tried at every
    // position (exhaustive, slow) so the per-pixel rejection trace is complete.
    let idx = null;
    if (!DBG_PIX) {
      const slot = TOL ? '_grpCache' + TOL : '_grpCache';     // a proposal (settleLine) must not cost the strict scan its index
      let gc = set[slot];
      if (!gc || gc.quant !== QUANT || gc.tol !== TOL)
        gc = set[slot] = { quant: QUANT, tol: TOL, byPhy: new Map() };
      idx = gc.byPhy.get(phy);
      if (idx === undefined) { idx = anchorGroups(set, phy, QUANT, TOL); gc.byPhy.set(phy, idx); }
    }
    const grpList = idx?.groups ??
      (cands.forEach((g, i) => { g._i = i; }),
        cands.length ? [{ m0: 0, m1: 0, subs: [{ n0: 0, n1: 0, members: cands }] }] : []);
    const flat = idx?.flat ?? flatIndex(grpList);   // typed-array walk of the same index (see flatIndex)
    const chain = idx?.chain ?? null;      // per-phase index for advance chaining
    const ASC = set.maxAsc, baseTop = baseline - ASC;  // unclamped window top: mask bit = y - baseTop
    let pm0 = 0, pm1 = 0, pq0 = 0, pq1 = 0;            // page-side ink + dark masks of the last colMask(x)
    // The darkest byte a pixel accepts. A coloured pixel accepts a range (§9),
    // and these masks may only drop what the compare would: measured on the
    // recovered byte, 98 for a range of 95 to 100, they threw out the `j` of
    // an underlined address for one 96 in its tail (EFTA00682813 p1).
    const cv0 = page.converted && page.bandLo ? page.converted : null, lo0 = page.bandLo;
    const darkest = cv0 ? i => (cv0[i] ? lo0[i] : page.gray[i]) : i => page.gray[i];
    const colMask = (x) => {
      pm0 = 0; pm1 = 0; pq0 = 0; pq1 = 0;
      for (let y = y0; y < y1; y++) {
        const v = darkest(y * W + x), sk = skip[(y - y0) * bw + (x - xFrom)];
        if (v < 255 || sk) {
          const bit = y - baseTop;
          if (bit < 32) {
            pm0 |= 1 << bit;
            if (v < 160 || sk) pq0 |= 1 << bit;        // skip rows prove nothing → stay "dark-ok"
          } else if (bit < 64) {
            pm1 |= 1 << (bit - 32);
            if (v < 160 || sk) pq1 |= 1 << (bit - 32);
          }
        }
      }
    };
    // deep mask (< 96, skip rows ok) of page column x, for the stem test —
    // cached per anchor (skip only changes between anchors), one entry per
    // window column: gen-stamped so nothing is cleared
    let sk0 = 0, sk1 = 0;
    if (stemBuf.length < 3 * bw) stemBuf = new Int32Array(3 * bw * 2);
    const stemMask = (x) => {
      const i = 3 * (x - xFrom);
      if (stemBuf[i] === stemGen) { sk0 = stemBuf[i + 1]; sk1 = stemBuf[i + 2]; return; }
      sk0 = 0; sk1 = 0;
      for (let y = y0; y < y1; y++) {
        const v = darkest(y * W + x);
        if (v < 96 || skip[(y - y0) * bw + (x - xFrom)]) {
          const bit = y - baseTop;
          if (bit < 32) sk0 |= 1 << bit; else if (bit < 64) sk1 |= 1 << (bit - 32);
        }
      }
      stemBuf[i] = stemGen; stemBuf[i + 1] = sk0; stemBuf[i + 2] = sk1;
    };

    // one candidate trial: glyph g at integer pen pi must explain the page
    // bytes through the blend law, with the anchor column inside its bbox.
    // ONE implementation shared by the chained-pen probe and the anchor-column
    // scan, so acceptance physics can never diverge between the two paths.
    const tryCand = (g, pi, col) => {
      const gx = pi + g.dx, gy = baseline + g.dy;
      if (gx < xFrom || gx + g.w > xTo || gy < y0 || gy + g.h > y1) return null;
      // must explain the anchor column itself (hoisted: cheap reject)
      if (col < gx || col >= gx + g.w) return null;
      let exact = 0, pending = 0, skipped = 0, foreign = false, padExact = 0, padAnchor = 0, boxN = 0;
      let skippedEdges = 0, offPen = 0, offEdge = 0, penEdge = 0, edgeFit = null;  // penEdge: of `pending`, coloured cells on a bar's edge; edgeFit: edge byte -> which of its k still fit every cell
      const linG = g.lin ?? lin;
      const { inkC, inkR, inkB, inkA } = g, nInk = inkC.length;
      const rowBase = gy * W + gx, canBase = (gy - y0) * bw + (gx - xFrom);
      let anchorHit = 0, overlap = 0, edgeN = 0;
      const anchorRel = col - gx;
      for (let k = 0; k < nInk; k++) {
        const cc = inkC[k], rr = inkR[k];
        const pOff = rowBase + rr * W + cc;
        const ci = canBase + rr * bw + cc, sk = skip[ci];
        if (sk === 4 && okAt(pOff, inkB[k], TOL)) {          // a rule's pad row, and the glyph's byte as on white paper:
          padExact++; if (cc === anchorRel) padAnchor++;    // held back — it counts only if the glyph touches nothing else (below)
          continue;
        }
        // A rule can add ink to a pixel and never take any: white paper in its
        // rows where the glyph needs a dark one is no glyph (`ç` read for a `c`
        // on an underline, the cedilla all in the pad). Not where a colour was
        // wiped, and not for a shade the palette may have moved.
        if ((sk === 1 || sk === 4) && inkB[k] < 200 && page.gray[pOff] === 255 && mask[pOff] && !(page.whitened && page.whitened[pOff])) return null;
        if (sk) { skipped++; if (sk !== 3) foreign = true; if (sk === 3) boxN++; continue; }  // object/absorbed pixel: no evidence either way
        if (isEdge[ci]) edgeN++;
        else if (canvas[ci] === 0) overlap++;            // composite over black: any glyph passes, no evidence
        const gb = inkB[k], pv = page.gray[pOff], cv = canvas[canBase + rr * bw + cc];
        // fresh-canvas fast path (the overwhelmingly common case, non-linear
        // law): blending the glyph's alpha over white reproduces gb by
        // construction — pred === gb — so one compare suffices
        if (cv === 255 && !linG && !DBG_PIX) {
          if (okAt(pOff, gb, TOL)) { exact++; if (cc === anchorRel) anchorHit++; }
          else if (darkerAt(pOff, gb, TOL)) pending++;   // darker: future glyph may composite
          else return null;
          continue;
        }
        // bar EDGE cell, still the bar's own byte: the redactor drew the box
        // LAST, over the text, so the page is the glyph's byte scaled by the
        // edge's alpha — page = (gb·k)>>8 with (255·k)>>8 = edge (k is the
        // edge byte's own coverage complement; one or two values fit). The
        // glyph-over-bar order is 1 off on ~half the bytes (measured on the
        // '>' against EFTA00434905's right bar) and is not the producer's.
        // The linear law is a product with per-contributor shifts and reads
        // the same either way (verified byte for byte on the clipped S).
        // On a palette page the edge's own byte went through the palette too:
        // a bar that leaves 195 shows 194 where the page has no 195, and 195
        // times the glyph is one lighter than 194 times it (188 against the
        // page's 189, on 14 of 93 lines beside a bar). So every k the page
        // could show as this edge is asked, and ONE of them has to give all
        // the glyph's cells on it.
        if (isEdge[ci] && !linG && cv === edgeMap[pOff]) {
          const ks = edgeKs(QUANT, cv);
          let fit = 0, lo = 256, off = 256;
          for (let n = 0; n < ks.length; n++) {
            const p = (gb * ks[n]) >> 8;
            if (p < lo) lo = p;
            if (okAt(pOff, p, TOL ? 2 * TOL : 0)) fit |= 1 << n;
            off = Math.min(off, Math.abs(pv - q(p)));
          }
          if (DBG_PIX && HAS_ENV && +process.env.BR_PIX === col && !fit)
            console.log(`      edge '${g.ch}' pen ${pi + g.phx} @(${gx + cc},${gy + rr}) gb=${gb} edge=${cv} k=${ks.join()} pred=${lo} pv=${pv}`);
          if (fit) {
            const left = (edgeFit ??= new Map()).get(cv);
            if (left !== undefined && !(left & fit)) { if (!page.converted && pooled) return null; offPen++; offEdge++; continue; }
            edgeFit.set(cv, left === undefined ? fit : left & fit);
            exact++; if (cc === anchorRel) anchorHit++;
          } else if (darkerAt(pOff, lo, 0)) { pending++; if (page.converted && page.converted[pOff]) penEdge++; }
          else if (page.converted || (off <= 2 && !pooled)) { offPen++; if (off <= 2) offEdge++; }               // judged below, by the glyph's own colour
          else return null;
          continue;
        }
        // tol mode: a neighbour may have absorbed this pixel's composite
        // already (within-tol steal); a FAINT own-contribution proves
        // nothing either way — skip instead of predicting double ink
        if (TOL && cv !== 255 && gb >= 255 - 2 * TOL) {
          skipped++;
          if (isEdge[ci]) skippedEdges++;
          continue;
        }
        // ONE prediction from the stored true alpha (the old e-ambiguity loop
        // is gone: the lone byte collision, gb 0, predicts identically for
        // either coverage); composite pixels (canvas already inked) get double
        // tolerance — rasterizer deviations of BOTH overlapping curves
        // compound (f-hook ∩ i-dot)
        const t = cv !== 255 ? 2 * TOL : TOL;
        const a = inkA[k];
        let hit = false, minPred = 256;
        if (linG) {
          // linear law: a IS the producer's raw byte (= gb − sh)
          const sh = gb >= 129 && gb !== 255 ? 1 : 0, s0 = lin ? shifts[canBase + rr * bw + cc] : 0;
          minPred = (((cv - s0) * a) / 255 | 0) + s0 + sh;
          // composite pixels may read 1 lighter than the law: the producer's
          // junction arithmetic is 1-ambiguous there (3/925 fitted pairs,
          // always this sign) — single-glyph pixels stay byte-strict
          hit = okAt(pOff, minPred, t) || (cv !== 255 && q(minPred) - pv === 1);
        } else {
          const e = a + (a >> 7);
          minPred = (cv * (256 - e)) >> 8;
          hit = okAt(pOff, minPred, t);
        }
        if (DBG_PIX && HAS_ENV && +process.env.BR_PIX === col && !hit)
          console.log(`      pix '${g.ch}' pen ${pi + g.phx} @(${gx + cc},${gy + rr}) gb=${gb} cv=${cv} pv=${pv} minPred=${minPred}`);
        if (hit) { exact++; if (cc === anchorRel) anchorHit++; }
        else if (darkerAt(pOff, minPred, t)) pending++;  // darker: future glyph may composite
        else return null;
      }
      // pending is for kern overlap (a few columns) — a glyph "hiding" inside
      // solid ink shows up as mostly-pending and must not be accepted; a glyph
      // mostly inside an object mask has no evidence and is rejected too
      // a rule's pad (mask 4): the bytes that sat there exactly as on white paper
      // are this glyph's evidence — for a glyph that touches no box, no bar
      // edge, no absorbed or foreign cell. Anything else keeps them what they
      // always were: don't-care. (A clipped read under a bar must not be talked
      // into existence by a rule's pad; the dot on an underline must be read.)
      if (padExact) {
        if (!boxN && !edgeN && !foreign && !overlap) { exact += padExact; anchorHit += padAnchor; }
        else { skipped += padExact; foreign = true; }
      }
      // Coloured ink under a bar's edge: the edge scales the ink's colour, and
      // the black byte times k is not what it leaves. For a glyph read through a
      // pen on the open page those cells are no evidence, like dark edges; for a
      // black one they refute it, as ever. That goes for the cells that look too dark as well: no later
      // letter has to explain them (the `$` of `$3000`, half under a bar, waited for one, EFTA00842046).
      if (offPen || penEdge) {
        let pen = 0, open = 0;
        for (let k = 0; k < nInk; k++) {
          const ci = canBase + inkR[k] * bw + inkC[k];
          if (skip[ci] || isEdge[ci]) continue;
          open++; if (page.converted && page.converted[rowBase + inkR[k] * W + inkC[k]]) pen++;
        }
        if (2 * pen > open) { offPen += penEdge; pending -= penEdge; skipped += offPen; edgeN -= offPen; boxN += offPen; offEdge = 0; }
        else if (offPen && (offEdge < offPen || pooled)) return null;
      }
      // A bar's edge a byte or two lighter than the letter under it leaves. On 13 of
      // 1,000 such cells the page has that, beside a hidden link: its colour under the
      // edge is unknown, and so is what the palette step carried over from it. A sign
      // is read all the same if its open part, half of it and 12 pixels, is exact
      // without one pixel over; the cells stay unexplained, and the line uncertified.
      if (offEdge) {
        const open = exact - (edgeN - skippedEdges - offEdge);
        if (open < 12 || open < nInk * 0.5 || pending > 1 || foreign) return null;
      }
      const considered = nInk - skipped;
      let clipped = false, shadow = false;
      // VISIBLE ink is what lies on the open page; an edge composite supports
      // a read but cannot make a glyph visible (a '.' whose whole body sits in
      // a box's edge column read through the normal path on v3 — wrongly)
      if (considered - edgeN < nInk * 0.5) {
        // CLIPPED by a box: most of the glyph is under a black body. It is a
        // candidate only if every hidden pixel is body (never fail-absorbed
        // residue or another line's ink), every visible pixel is byte-exact
        // and none is pending — and the anchor loop accepts it only when it
        // is the ONLY character in the pool that fits (see there).
        if (foreign || !considered || pending || exact !== considered) return null;
        // it may not sit on ink another glyph already explained (any
        // composite over black passes for free), and it must account for
        // EVERY unexplained pixel of its anchor column: a candidate that
        // explains one pixel of a nine-pixel shadow is not the glyph (the
        // '!' that fitted one pixel of an 'e', the '.' one of a 't')
        if (overlap || anchorHit !== anchorNeed) {
          if (DBG_LINE !== null && DBG_LINE === baseline && maxGlyphs === Infinity)
            console.log(`    reject clipped '${g.ch}' pen ${pi + g.phx} (anchor ${col}): overlap ${overlap}, anchor hits ${anchorHit} of ${anchorNeed} unexplained, ${exact} exact / ${skipped} hidden`);
          return null;
        }
        // …and it must LEAK: at least one complete ink column on the open
        // page, outside body and edge alike — unless this anchor is a SHADOW
        // anchor (an edge column whose composite nothing explained, see the
        // main loop): then the shadow alone may carry it, still only when
        // exact everywhere and unique in the pool.
        // per column: ink pixels vs OPEN ones (not skip, not edge, not over
        // black) — counted here, on the rare clipped path, not per trial
        let leaks = false;
        for (let c = 0; c < g.w; c++) { colInk[c] = 0; colOpen[c] = 0; }
        for (let k = 0; k < nInk; k++) {
          const cc = inkC[k], ci = canBase + inkR[k] * bw + cc;
          colInk[cc]++;
          if (!skip[ci] && !isEdge[ci] && canvas[ci] !== 0) colOpen[cc]++;
        }
        for (let c = 0; c < g.w && !leaks; c++) if (colInk[c] && colOpen[c] === colInk[c]) leaks = true;
        if (!leaks && !shadowAnchor) return null;
        // a shadow-only fit rests on one column: under 3 deviating pixels it
        // is an accident waiting to happen (clip-bench: the only wrong shadow
        // reads on a Courier page were 1-pixel fits at the darkest edges,
        // an 'i' read as '!'), so that is the floor
        if (!leaks && anchorNeed < 3) return null;
        clipped = true;
        shadow = !leaks;
      } else if (exact < considered * 0.5 || pending > considered * 0.35) return null;
      if (accepted.has(`${g.ch}@${pi + g.phx}`)) return null;  // after the pixel work: rare
      // A clipped fit has no pending ink. Only its matches on the open page
      // count towards identification. Edge composites still count in the score.
      return { g, pi, gx, gy, exact, pending, offEdge, score: exact - pending * 0.25 - offEdge, clipped, shadow, hidden: skipped,
        visible: exact - (edgeN - skippedEdges) };
    };
    // SHADOW anchors: a column-edge cell (the bar's left or right AA column)
    // whose page byte is not the bar's own — a glyph under the bar is showing
    // through — and which no accepted glyph has explained. Visited once each,
    // after every open anchor of the line is settled.
    let shadowAnchor = false, anchorNeed = 0;
    const needAt = (x) => {                      // unexplained pixels in column x (band rows)
      let n = 0;
      for (let y = cTop; y < cBot; y++) {
        const i = (y - y0) * bw + (x - xFrom);
        if (!skip[i] && !okAt(y * W + x, canvas[i], 0)) n++;
      }
      return n;
    };
    const nextShadow = (fromX) => {
      for (let x = Math.max(fromX, xFrom); x < xTo; x++)
        for (let y = cTop; y < cBot; y++) {
          const i = (y - y0) * bw + (x - xFrom);
          if (isEdgeV[i] && !okAt(y * W + x, canvas[i], 0)) return x;
        }
      return -1;
    };
    // does the ink at this anchor touch a box (body or edge) on its left?
    const touchesBox = (col) => {
      for (let dx = 1; dx <= 2; dx++) {
        const x = col - dx;
        if (x < xFrom) break;
        for (let y = cTop; y < cBot; y++) {
          const i = (y - y0) * bw + (x - xFrom);
          if (skip[i] === 3 || isEdge[i]) return true;
        }
      }
      return false;
    };

    const glyphs = [], fails = [], frags = [], records = [], colourFails = [];
    // fail-absorbed pixels that a LATER-accepted glyph's ink covers. The flood
    // absorbs a failing blob's pixels out to col+2 BEFORE the glyphs right of
    // col have been tried, so it can bury the leading AA column of a letter
    // that then reads perfectly well from its intact remainder (a kerned "pp"
    // whose inter-stem AA sits one pixel inside the reach). Those pixels are
    // accounted for by the glyph that covered them, not unread ink, so they
    // must not keep the □ alive at classification time. Lazily allocated:
    // pages with no fails never pay.
    let revive = null;
    let recSeen = null, recGen = 0;         // pixels some record has
    let failGuard = -1, nexts = 0;          // right edge of the last failed blob; records that go on with the □ before
    let flVis = null, flGen = 0;            // flood visited map (module scratch, generation-stamped)
    const accepted = new Set();                          // "ch@pen" — never re-accept
    let edgeLeft = 0;                                    // cells of bars' edges the glyphs over them do not explain
    let cursor = xFrom, shadowCursor = xFrom;
    let chainPenQ = null;                   // expected next pen (¼-px units) after an accept
    const mk = scratchMk;                   // chain-probe column masks, cols col-2..col+1
                                            // (4 ints per column: ink m0/m1, dark q0/q1)
    while (glyphs.length < maxGlyphs) {
      let col = nextUnexplained(cursor);
      shadowAnchor = false;
      if (col < 0 && shadowOpt && maxGlyphs === Infinity) {   // opt-in, final scans only: shadows last
        col = nextShadow(shadowCursor);
        if (col >= 0) { shadowAnchor = true; shadowCursor = col + 1; }
      }
      if (col < 0) break;
      anchorNeed = needAt(col);
      let best = null;
      const clipped = [];                    // box-clipped passes (see tryCand)
      // advance chaining: within a word the next pen is the previous pen +
      // advance snapped to the ¼-px lattice (proven physics: pens snap to ¼ px
      // and sit δ ∈ [0, 1/32 px] below ideal), so probe that pen, then ±1–2
      // ¼-px for snap boundaries, against the pen's phase bucket before paying
      // for the full anchor-column scan. A background run is a natural resync
      // point: a chained candidate whose first ink column misses the anchor
      // col simply doesn't apply (styled rows justify SPACES down to
      // 2.4–2.8 px — the space advance is never trusted). Anchor priority
      // col > col−1 > col−2 replicates the scan's back-loop order.
      if (chainPenQ !== null && chain) {
        for (let i = 0; i < 4; i++) {                    // page masks, cols col-2..col+1
          const x = col - 2 + i;
          if (x < xFrom || x >= xTo) { mk[4 * i] = -1; mk[4 * i + 1] = -1; mk[4 * i + 2] = -1; mk[4 * i + 3] = -1; }
          else { colMask(x); mk[4 * i] = pm0; mk[4 * i + 1] = pm1; mk[4 * i + 2] = pq0; mk[4 * i + 3] = pq1; }
        }
        // ALL five probe pens accumulate before judging — a subset glyph (','
        // is the bottom of ';') that byte-passes at one probed pen must still
        // lose the score comparison to the true glyph at a neighbouring probed
        // pen, exactly as it loses inside one anchor pass of the full scan
        const slot = [null, null, null];                 // best per anchor distance col−f
        for (const d of CHAIN_PROBES) {
          const penQ = chainPenQ + d;
          if (penQ < 0) continue;
          const ph = chain[penQ & 3];
          if (!ph) continue;
          const pi = penQ >> 2;
          // f = pi + (dx+inkLeft) must land on col-2..col: walk those buckets only
          for (let dd = Math.max(col - pi - 2, ph.dMin); dd <= col - pi; dd++) {
            const bucket = ph.buckets[dd - ph.dMin];
            if (!bucket) continue;
            const f = pi + dd;                           // first ink col at this pen
            if (f < xFrom) continue;
            const ai = 4 * (f - col + 2);
            const a0 = mk[ai], a1 = mk[ai + 1], aq0 = mk[ai + 2], aq1 = mk[ai + 3];
            const b0 = mk[ai + 4], b1 = mk[ai + 5], bq0 = mk[ai + 6], bq1 = mk[ai + 7];
            const s = col - f;
            for (const c of bucket) {
              if ((c.m0 & ~a0) | (c.m1 & ~a1)) continue; // needs ink where page is white
              if ((c.n0 & ~b0) | (c.n1 & ~b1)) continue;
              if ((c.d00 & ~aq0) | (c.d01 & ~aq1) | (c.d10 & ~bq0) | (c.d11 & ~bq1)) continue;
              const r = tryCand(c.g, pi, col);
              if (!r) continue;
              if (r.clipped) { clipped.push(r); continue; }
              if (!slot[s] || r.score > slot[s].score ||
                  (r.score === slot[s].score && c.g._i < slot[s].g._i)) slot[s] = r;
            }
          }
        }
        best = slot[0] ?? slot[1] ?? slot[2];
      }
      // candidates whose first ink column lands on col (or col-1/-2: composite
      // columns can hide the true left edge when bytes saturate)
      stemGen++;                             // new anchor (and new scan): skip may have changed, the window may differ
      if (!best)
      for (let back = 0; back <= 2; back++) {
        if (col - back < xFrom) break;                 // every candidate's bbox starts left of the window
        colMask(col - back);                           // page ink+dark+skip rows at the anchor column
        const a0 = pm0, a1 = pm1, aq0 = pq0, aq1 = pq1;
        let b0 = -1, b1 = -1, bq0 = -1, bq1 = -1;      // second column; all-ones when outside the window
        if (col - back + 1 < xTo) { colMask(col - back + 1); b0 = pm0; b1 = pm1; bq0 = pq0; bq1 = pq1; }
        const cb = col - back;
        const { gm, gs, sn, sm, md, ms, mc, ng } = flat;
        for (let gi = 0; gi < ng; gi++) {
        if ((gm[2 * gi] & ~a0) | (gm[2 * gi + 1] & ~a1)) continue;     // group needs ink where the page is white
        for (let si = gs[2 * gi], se = gs[2 * gi + 1]; si < se; si++) {
        if ((sn[2 * si] & ~b0) | (sn[2 * si + 1] & ~b1)) continue;
        for (let mi = sm[2 * si], me = sm[2 * si + 1]; mi < me; mi++) {
          // dark prefilter (see anchorGroups): needs dark where the page never is
          if ((md[4 * mi] & ~aq0) | (md[4 * mi + 1] & ~aq1) | (md[4 * mi + 2] & ~bq0) | (md[4 * mi + 3] & ~bq1)) continue;
          // stem prefilter: the glyph's darkest column against the page column
          // it would land on (a column past the window fails tryCand's bbox
          // test anyway — the same verdict, before the trial)
          const s0 = ms[3 * mi + 1], s1 = ms[3 * mi + 2];
          if (s0 | s1) {
            const sx = cb + ms[3 * mi];
            if (sx >= xTo) continue;
            stemMask(sx);
            if ((s0 & ~sk0) | (s1 & ~sk1)) continue;
          }
          const g = mc[mi];
          const r = tryCand(g, col - back - g.dx - g.inkLeft, col);  // pen puts first ink col at col-back
          if (!r) continue;
          if (r.clipped) { clipped.push(r); continue; }
          // tie-break on original candidate order: acceptance must not depend
          // on the group iteration order (plain loop = first max wins)
          if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i))
            best = r;
        }
        }
        }
        if (best) break;
      }
      // ---- glyphs clipped by a redaction box (detectObjects' EDGE MODEL) ----
      // A glyph whose LEADING columns are under a box body has no first ink
      // column to anchor on; when the ink at this anchor touches a box on its
      // left, sweep every candidate with its first ink column back under the
      // box (exhaustive — only box-adjacent anchors ever pay, and a wrong
      // candidate dies on its first visible pixel).
      if (!best && (shadowAnchor || touchesBox(col))) {
        for (const g of cands)
          for (let f = col - g.w + 1; f < col - 2; f++) {
            const r = tryCand(g, f - g.dx - g.inkLeft, col);
            if (!r) continue;
            if (r.clipped) clipped.push(r);
            else if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i)) best = r;
          }
      }
      // A clipped candidate is accepted only when it is the only CHARACTER
      // in the pool that explains every visible pixel. A narrow pool can
      // leave a single candidate even on one pixel. Preserve the reading
      // but flag that weak evidence when emitting the glyph below.
      if (!best && clipped.length) {
        const chs = new Set(clipped.map(r => r.g.ch));
        if (chs.size === 1)
          for (const r of clipped)
            if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i)) best = r;
      }
      if (!best && shadowAnchor) continue;          // a shadow nobody fits: not a fail, not a □
      if (!best) {
        // rasterizer-variance dust: an older rasterizer may spread a curve a
        // pixel wider than our raster, and at glyph junctions (f-hook ∩ i-dot)
        // the deviations of both curves compound beyond any per-pixel tolerance.
        // A residue of ≤3 unexplained pixels, each either faint or adjacent to
        // already-explained ink, is absorbed silently; anything larger/isolated
        // and dark is real unexplained ink and stays a □ failure.
        if (TOL) {
          const px = [];
          for (let x = col; x < Math.min(col + 3, xTo); x++)
            for (let y = cTop; y < cBot; y++)
              if (!okAt(y * W + x, canAt(x, y), 0)) px.push([x, y]);
          const okDust = px.length <= 3 && px.every(([x, y]) => {
            if (pageAt(x, y) >= 255 - 6 * TOL && okAt(y * W + x, canAt(x, y), 6 * TOL)) return true;
            for (let dy = -1; dy <= 1; dy++)
              for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx, ny = y + dy;
                if (nx >= xFrom && nx < xTo && ny >= y0 && ny < y1 &&
                    canAt(nx, ny) < 255 && okAt(ny * W + nx, canAt(nx, ny), 0)) return true;
              }
            return false;
          });
          if (okDust) {
            if (fcLive) {                         // a dust step, for the flood cache's step count
              const st = fcSteps[fcK];
              if (st === undefined) { if ((fc.px = (fc.px | 0) + FLOOD_STEP_COST) <= FLOOD_CACHE_PX) { fcSteps[fcK] = { kind: 2, col }; fcK++; } else fcLive = false; }
              else if (st.kind === 2 && st.col === col) fcK++;
              else fcLive = false;
            }
            for (const [x, y] of px) {
              setCan(x, y, pageAt(x, y));
              // same retire rule as the fail-absorb: a byte the page cannot
              // accept would stay "unexplained" forever and livelock here
              if (!okAt(y * W + x, pageAt(x, y), 0) && !skip[(y - y0) * bw + (x - xFrom)]) {
                skip[(y - y0) * bw + (x - xFrom)] = 1;
                if (y >= cTop && y < cBot) unexpl[x - xFrom]--;
              }
            }
            cursor = col;
            continue;
          }
        }
        // A PIECE OF AN UNDERLINE UNDER LETTERS NOT READ YET. Between the `j` and the `g` of one link 33 px of it stand apart,
        // too short for a rule, and touch the letters' feet. The flood below took them for one blot with the full stop
        // behind and buried its first columns, so it was not read. A column of which only the rule's own rows are left is the
        // piece's: it goes alone, silently, as such a piece does below.
        if (ownRow && glyphs.length) {
          const rowsLeft = []; let own = 0;
          for (let y = cTop; y < cBot; y++) if (!skip[(y - y0) * bw + (col - xFrom)] && !okAt(y * W + col, canAt(col, y), 0)) { rowsLeft.push(y); if (ownRow(col, y) >= 0) own++; }
          if (own && own === rowsLeft.length) {
            for (const y of rowsLeft) for (let x = col, shade = ownRow(col, y); x === col || (x < xTo && pageAt(x, y) <= shade + 8); x++) {      // (the stroke to its end: what lies under letters not read yet too)
              const i = (y - y0) * bw + (x - xFrom);
              if (skip[i]) continue;
              const open = !okAt(y * W + x, canvas[i], 0);
              setCan(x, y, pageAt(x, y)); skip[i] = 2; ownTo = Math.max(ownTo, x);
              if (open && !okAt(y * W + x, pageAt(x, y), 0)) unexpl[x - xFrom]--;
            }
            cursor = col;
            continue;
          }
        }
        // give up on this ink cluster: absorb its columns up to the next white
        // gap, emit one □, and bail out entirely once the fail budget is spent
        chainPenQ = null;                        // unexplained ink breaks the pen chain
        if (DBG_ON && maxGlyphs === Infinity) {
          console.log(`    fail @col ${col} baseline ${baseline}`);
          for (let y = cTop; y < cBot; y++)
            if (!okAt(y * W + col, canAt(col, y), 0))
              console.log(`      unexplained (${col},${y}) page=${pageAt(col, y)} canvas=${canAt(col, y)}`);
        }
        // Flood the connected components of unexplained ink through the fail
        // column (a column-range absorb swallows readable glyphs that merely
        // share columns with the blob — a byte-clean comma right of a box-edge
        // fragment was eaten that way), but ABSORB only their pixels at
        // x ≤ col+2 into the dead overlay: letters further right in the same
        // kern-connected blob may be intact glyphs ("you" after a
        // box-composited head) and get their own tries. One □ per blob: fails
        // inside the last blob's extent are not re-reported.
        // (the visited map is a reusable generation-stamped Int32Array over the
        // window — the old per-fail Set of packed keys dominated wrong-hypothesis
        // scans, where every ink column of a long unmatched blob fails in turn
        // and re-floods the component's survivors)
        let compRight = col, comp = null;
        if (fcLive) {
          const st = fcSteps[fcK];
          if (st === undefined) { /* computed below, then recorded */ }
          else if (st.kind === 1 && st.col === col) { comp = st.comp; compRight = st.right; fcK++; }
          else fcLive = false;
        }
        if (comp === null) {
          if (flVis === null) {
            if (flVisBuf.length < n) { flVisBuf = new Int32Array(n * 2); flVisGen = 0; }   // fresh zeros: restart stamps
            flVis = flVisBuf;
          }
          flGen = ++flVisGen;                    // unique across scans: stale stamps never match
          comp = [];
          // the same DFS (seed order, neighbour order, pop order) on window-local
          // indices with a typed stack: the accessor closures cost more than the
          // pixels did
          const g = page.gray;
          let stack = flStack, sp = 0;
          for (let y = cTop, ci = (cTop - y0) * bw + (col - xFrom); y < cBot; y++, ci += bw) {
            const cv = canvas[ci];
            if (!okAt(y * W + col, cv, 0) && !skip[ci] && !isEdge[ci]) {
              if (sp === stack.length) flStack = stack = growStack(stack);
              stack[sp++] = col << 16 | y;
            }
          }
          while (sp > 0) {
            const k = stack[--sp];
            const px = k >> 16, py = k & 0xffff;
            const ci = (py - y0) * bw + (px - xFrom);
            if (flVis[ci] === flGen) continue;
            flVis[ci] = flGen;
            comp.push(k);
            if (px > compRight) compRight = px;
            const dyLo = py - 1 < cTop ? 0 : -1, dyHi = py + 1 >= cBot ? 0 : 1;
            const dxLo = px - 1 < xFrom ? 0 : -1, dxHi = px + 1 >= xTo ? 0 : 1;
            for (let dy = dyLo; dy <= dyHi; dy++) {
              const nrow = (py + dy) * W + px, nci0 = ci + dy * bw;
              for (let dx = dxLo; dx <= dxHi; dx++) {
                const nci = nci0 + dx;
                if (flVis[nci] === flGen) continue;
                const pv = g[nrow + dx];
                if (pv >= 255 || skip[nci] || isEdge[nci]) continue;
                const cv = canvas[nci];
                if (okAt(nrow + dx, cv, 0)) continue;
                if (sp === stack.length) flStack = stack = growStack(stack);
                stack[sp++] = (px + dx) << 16 | (py + dy);
              }
            }
          }
          // The cache is the band's, and a band nobody reads is probed by every
          // set × phase × baseline: on a page of unread bands it grew to a
          // gigabyte (22 sets, 2026-09 — twelve corpus workers, 11 GB). Components
          // are kept as Int32Array (half the bytes of a JS array of the same
          // numbers), and past FLOOD_CACHE_PX remembered pixels the cache stops
          // growing; what it holds is still replayed, the rest is flooded live, as
          // before there was a cache. Measured on a 3-page document no set reads:
          // 1.32 GB / 57 s before, 0.47 GB / 66 s now.
          if (fcLive) {
            if ((fc.px = (fc.px | 0) + comp.length + FLOOD_STEP_COST) <= FLOOD_CACHE_PX) { fcSteps[fcK] = { kind: 1, col, comp: Int32Array.from(comp), right: compRight }; fcK++; }
            else fcLive = false;
          }
        }
        for (const k of comp) {
          const px = k >> 16, py = k & 0xffff;
          if (px <= col + 2) {
            setCan(px, py, pageAt(px, py));
            skip[(py - y0) * bw + (px - xFrom)] = 2;   // 2 = fail-absorbed (see `revive`)
            // ABSORBED = RETIRED. setCan retires the pixel only if the page
            // ACCEPTS the byte just written; a byte the page cannot accept —
            // no fixpoint of a foreign palette, or outside a colour pixel's
            // band (§9) — would stay counted and the loop would re-enter this
            // column forever (EFTA00093044 p332, 13 h CPU; nimbusrom p2 with
            // colour bands, 4 GB of flood components). Accepted bytes were
            // already retired by setCan, so this is a no-op for them.
            if (py >= cTop && py < cBot && !okAt(py * W + px, pageAt(px, py), 0))
              unexpl[px - xFrom]--;
          }
        }
        // the rule's own pieces (see opts.rules above): absorb, no record
        if (rules && comp.length) {
          let ry0 = 1e9, ry1 = -1;
          for (const k of comp) { const py = k & 0xffff; if (py < ry0) ry0 = py; if (py > ry1) ry1 = py; }
          if (ry1 - ry0 <= 1 && rules.some(r => ry0 >= r.y0 - 1 && ry1 <= r.y1) && !typedOn(comp)) {
            for (const k of comp) {
              const px = k >> 16, py = k & 0xffff;
              setCan(px, py, pageAt(px, py));
              skip[(py - y0) * bw + (px - xFrom)] = 2;
              // ABSORBED = RETIRED here too. The loop above retired the pixels
              // up to col+2; the rest of the rule is absorbed HERE, and on a
              // page that cannot accept the byte (an /Indexed palette, a colour
              // band) it stayed counted: the next column of the rule came back
              // as the anchor, flooded to nothing — everything was skip by
              // then — recorded nothing, and the scan span on it for good,
              // a flood-cache step a turn (EFTA00039989 p4: any set, one probe,
              // 4 GB of heap and no end; an ordinary e-mail with a rule in it).
              if (px > col + 2 && py >= cTop && py < cBot && !okAt(py * W + px, pageAt(px, py), 0))
                unexpl[px - xFrom]--;
            }
            cursor = col;
            continue;
          }
        }
        // fail/frag classification is DEFERRED to line end: at fail time the
        // flood cannot know which connected ink a LATER try will read (a
        // box remnant kerned into "TELL ME" measures 22px here, but its
        // truly-dead remains span 8px) — record the component, judge the
        // dead survivors afterwards. Recorded regardless of halos: the
        // page-end retro-check (readPage) also needs the pixels, to retract
        // a "fail" whose dead ink a LATER line explains (its neighbour's
        // ascender tip row-glued to this band's bottom).
        // A piece that begins under the last one's right end is of the same □ — and belongs to it with its
        // pixels. Kept out, they counted as explained and no line had them: `Non-stop` was a □ for the `N` and a side
        // line `-stop` (EFTA00293855 p3), `WP07QI06` a cell without its `7` and without a □ (EFTA00173953 p23). What
        // flows together there are the tops of the row below.
        let fresh = col > failGuard;
        if (comp.length) {
          if (recSeen === null) { if (recSeenBuf.length < bw * bh) { recSeenBuf = new Int32Array(bw * bh * 2); recSeenGen = 0; } recSeen = recSeenBuf; recGen = ++recSeenGen; }
          for (const k of comp) { const i = ((k & 0xffff) - y0) * bw + (k >> 16) - xFrom; if (recSeen[i] !== recGen) { recSeen[i] = recGen; fresh = true; } }
        }
        if (fresh) { records.push({ col, comp, next: col <= failGuard }); if (col <= failGuard) nexts++; }
        failGuard = Math.max(failGuard, compRight);
        // LAST RESORT against the livelock above and its kin (this is the third
        // of its kind): a fail that absorbed nothing leaves the column exactly
        // as it found it, and the loop would come straight back. Such a column
        // is retired by force — its ink stays unread, the scan goes on.
        if (!comp.length && unexpl[col - xFrom] > 0) unexpl[col - xFrom] = 0;
        cursor = col;
        if (fails.length + records.length - nexts >= maxFails) break;
        continue;
      }
      // blend the accepted glyph into the canvas: exact pixels take the page
      // value; pending pixels take the glyph-over-canvas prediction so the next
      // glyph composites against it
      const { g, pi, gx, gy } = best;
      edgeLeft += best.offEdge;
      fcLive = false;                          // state is the set's own from here on
      for (const p of g.ink) {
        const rr = (p / g.w) | 0, cc = p % g.w;
        const x = gx + cc, y = gy + rr;
        if (masked(x, y)) {                              // keep page bytes under objects
          const mi = (y - y0) * bw + (x - xFrom);
          if (padCov && mask[y * W + x] === 4) { padCov[mi] = 1; padCan[mi] = laid(padCan[mi], g, p); }
          if (skip[mi] === 2) (revive ??= new Uint8Array(bw * bh))[mi] = 1;
          continue;
        }
        const gb = g.bytes[p], ga = g.alpha[p], pv = pageAt(x, y), cv = canAt(x, y);
        if (isEdge[(y - y0) * bw + (x - xFrom)] && !(g.lin ?? lin)) { setCan(x, y, pv); continue; }  // judged bar-last in tryCand
        if (TOL && cv !== 255 && gb >= 255 - 2 * TOL) continue;  // faint skip (see above)
        const t = cv !== 255 ? 2 * TOL : TOL;
        let val;
        if (g.lin ?? lin) {
          const sh = gb >= 129 && gb !== 255 ? 1 : 0, s0 = shAt(x, y);
          const pred = (((cv - s0) * ga) / 255 | 0) + s0 + sh;   // ga = raw byte (gb − sh)
          const ok = okAt(y * W + x, pred, t) ||
                     (cv !== 255 && q(pred) - pv === 1);   // composite 1-lighter case
          val = ok && !QUANT && !convAt(x, y) ? pv : pred;
          addSh(x, y, sh);
        } else {
          const e = ga + (ga >> 7);                     // single prediction (see tryCand)
          const pred = (cv * (256 - e)) >> 8;
          // the canvas holds the COVERAGE state, so it may absorb the page
          // value only where that IS the coverage: not on a palette page,
          // not on a colour pixel whose byte is a recovered coverage (§9)
          val = okAt(y * W + x, pred, t) && !QUANT && !convAt(x, y) ? pv : pred;
        }
        setCan(x, y, val);
      }
      if (DBG_LINE !== null && DBG_LINE === baseline && maxGlyphs === Infinity)
        console.log(`    accept '${g.ch}' pen ${pi + g.phx} exact ${best.exact} pend ${best.pending} (anchor ${col})` +
          (best.clipped ? ` CLIPPED ${best.hidden} px under a box${best.shadow ? ', SHADOW only' : ''}` : ''));
      glyphs.push({ ch: g.ch, pen: pi + g.phx, adv: g.adv, exact: best.exact, pending: best.pending,
        ...(g.src ? { src: g.src } : {}),
        ...(best.clipped ? { clip: best.hidden, visible: best.visible, unproven: best.visible < 3 } : {}),
        ...(best.shadow ? { shadow: true } : {}) });
      accepted.add(`${g.ch}@${pi + g.phx}`);
      chainPenQ = Math.round((pi + g.phx + g.adv) * 4);  // expected next pen on the ¼-px lattice
      cursor = col + 1;   // pending overlap columns right of col are revisited; the
    }                     // accepted-set guard prevents re-accepting the same glyph
    // A SIGN THAT LIES IN THE PAD ALONE (2026-12-30). Times draws its `_` under a link's underline, on rows of the pad only, and the
    // dot of an 8 px `gmail.com` is one row over it: nothing of them is open, no column asked for them, and their lines stayed
    // open for the ink left there. (Pale ink too: of a `_` on the rule's own row only its soft row shows.) What no glyph lies on is
    // asked now. A sign is read there only if every pixel of it that shows is the page's own, eight or more of them where the
    // rule's own rows hide some, and if no other character has as many. What it leaves over is counted at the end, as before.
    // (Where two `_` meet a pixel has ink of both: darker than one says, it waits for the other, and both together have to give it)
    const padRead = new Map(); let low = null;                // (low: the signs that reach no higher than the pad)
    if (padCov) for (const at of padLeft(240)) {
      if (padCov[at]) continue;
      low ??= cands.filter(g => g.dy >= -3);
      const ax = xFrom + at % bw, ay = y0 + (at / bw | 0); let best = null, other = false;
      for (const g of low) for (let k0 = 0; k0 < g.inkC.length; k0++) {
        if (baseline + g.dy + g.inkR[k0] !== ay || (padCan[at] === 255 && !okAt(ay * W + ax, g.inkB[k0], 0) && !darkerAt(ay * W + ax, g.inkB[k0], 0))) continue;
        const gx = ax - g.inkC[k0], gy = baseline + g.dy;
        if (gx < xFrom || gx + g.w > xTo || gy < y0 || gy + g.h > y1) continue;
        let shown = 0, hidden = 0, waits = 0, fits = true;
        for (let k = 0; fits && k < g.inkC.length; k++) {
          const x = gx + g.inkC[k], y = gy + g.inkR[k], i = (y - y0) * bw + (x - xFrom), o = y * W + x, p = g.inkR[k] * g.w + g.inkC[k];
          if (mask[o] === 4) { const v = laid(padCan[i], g, p); if (okAt(o, v, 0)) shown++; else if (darkerAt(o, v, 0)) waits++; else fits = false; }
          else if (mask[o] === 1 && rules.some(r => y >= r.y0 && y < r.y1 && x >= r.x0 && x < r.x1)) { fits = okAt(o, g.inkB[k], 0) || darkerAt(o, g.inkB[k], 0); hidden++; }
          // (its open end may have been given up as a □ already: then a letter read since may lie over it)
          else { fits = !mask[o] && (skip[i] === 2 ? okAt(o, g.inkB[k], 0) || (revive && revive[i] && darkerAt(o, g.inkB[k], 0)) : canvas[i] === 255 && okAt(o, g.inkB[k], 0)); shown++; }
        }
        if (!fits || 4 * waits > shown || (hidden && (shown < 8 || shown < hidden))) continue;
        if (!best || shown > best.shown) { best = { g, gx, gy, shown }; other = false; } else if (shown === best.shown && g.ch !== best.g.ch) other = true;
      }
      if (!best || other) continue;
      const { g, gx, gy, shown } = best, pen = gx - g.dx + g.phx;
      if (glyphs.some(q => q.ch === g.ch && q.pen === pen)) continue;
      for (let k = 0; k < g.inkC.length; k++) {
        const x = gx + g.inkC[k], y = gy + g.inkR[k], i = (y - y0) * bw + (x - xFrom);
        if (mask[y * W + x] === 4) { padCov[i] = 1; padCan[i] = laid(padCan[i], g, g.inkR[k] * g.w + g.inkC[k]); padRead.set(i, y * W + x); }
        else if (skip[i] === 2) (revive ??= new Uint8Array(bw * bh))[i] = 1;
        else if (!mask[y * W + x]) setCan(x, y, pageAt(x, y));
      }
      glyphs.push({ ch: g.ch, pen, adv: g.adv, exact: shown, pending: 0, ...(g.src ? { src: g.src } : {}) });
    }
    // A `.` WHOSE TAIL LIES IN THE PAD IS A `,` (and a `:` a `;`). A rule hides one row of a comma, and what it leaves of the tail is
    // a pixel or two in the pad: the full stop is all there, and was read. So ink of the pad under such a sign, where nothing else
    // is, asks for the longer one. It takes the place if it gives every pixel that shows, the sign's own and the tail's. Else the
    // pixels count, be it one. (No tail lies under the rule alone: in none of the library's sets does a row of rule leave of
    // a comma what a full stop shows.)
    let tails = 0;
    if (padCov) for (const q of glyphs) {
      if (q.ch !== '.' && q.ch !== ':') continue;
      const from = Math.floor(q.pen) - 2, to = Math.ceil(q.pen + q.adv) + 1;
      const px = padLeft(235, from - 12, to + 12).filter(i => { const x = xFrom + i % bw, y = y0 + (i / bw | 0); return x >= from && x < to && y >= baseline - 1 && y < baseline + 5; });
      if (!px.length) continue;
      const own = rasterOf(set, phy, q), has = new Set();
      if (own) for (let k = 0; k < own.inkC.length; k++) has.add((baseline + own.dy + own.inkR[k] - y0) * bw + Math.floor(q.pen) + own.dx + own.inkC[k] - xFrom);
      let best = null;
      if (own) for (const g of cands) if (g.ch === (q.ch === '.' ? ',' : ';')) for (let gx = from - 1; gx < to; gx++) {
        const gy = baseline + g.dy; let fits = gx >= xFrom && gx + g.w <= xTo && gy >= y0 && gy + g.h <= y1; const on = new Set();
        for (let k = 0; fits && k < g.inkC.length; k++) {
          const x = gx + g.inkC[k], y = gy + g.inkR[k], o = y * W + x, i = (y - y0) * bw + (x - xFrom);
          on.add(i);
          fits = okAt(o, g.inkB[k], 0) || (mask[o] === 1 && darkerAt(o, g.inkB[k], 0));      // (a rule adds ink, and takes none)
        }
        if (fits && px.every(i => on.has(i)) && [...has].every(i => on.has(i))) best ??= { g, gx, on };
      }
      if (!best) { tails += px.length; continue; }
      for (const i of best.on) padCov[i] = 1;
      q.ch = best.g.ch; q.pen = best.gx - best.g.dx + best.g.phx; q.adv = best.g.adv; q.exact = best.on.size; if (best.g.src) q.src = best.g.src; else delete q.src;
    }
    // Deferred fail/frag classification (final scans only — probes never pass
    // halos): judge each recorded component by its DEAD survivors (pixels a
    // later try explained don't count). A survivor set that TOUCHES a box halo
    // and is NARROW (< 13px — under two glyph widths) is a fragment of the
    // box's own REDACTED content (ascender tips above the top edge, a mostly
    // swallowed '>', a two-letter remnant) — a box fragment, not a text □:
    // that ink is destroyed by the document, not unread by the reader. A
    // remnant's letters are DISCONNECTED components and only the first touches
    // the box — touch chains through the previous fragment when the gap is
    // under a space width.
    // The word under a bar stands on the bar's rows, and so does what is left of
    // it. An `i` or a `.` that reaches up from the bar of the NEXT line is text,
    // whole and in plain sight: taken for a fragment it was not counted, and
    // `jeevacat on@gma l com` certified (2026-12-27). A remnant above or below the
    // bar also ends AT it; a `.` with white paper between it and the bar is text.
    // And it is the rest of a letter most of which is hidden. A blot of three
    // open pixels or more can be asked: some letter of the pool has to fit it with
    // more than half of its ink under the bar, and none with less. What fits
    // nothing, or fits a sign in plain sight, was not read, and says so: a `>` with
    // a column under the bar was passed over, and its line certified (EFTA00381241).
    // (Hidden is what the bar's body covers. Its margin, and paper that a mask of two bars together lies over, show the letter
    // as it is: `From:` was certified as `From`, five of the colon's cells in a margin, every one with its own byte. EFTA00828545)
    const inBar = i => {
      const black = step => { let n = 1; for (const s of [step, -step]) for (let k = 1; k < 5 && page.gray[i + k * s] <= 24; k++) n++; return n >= 5; };
      return page.gray[i] <= 24 && black(1) && black(W);
    };
    const restOfHidden = (dead, low) => {
      const own = new Set();
      for (const k of dead) { const i = (k & 0xffff) * W + (k >> 16); if (!mask[i]) own.add(i); }
      if (!own.size) return true;
      const few = own.size < 3;
      // (a strip one pixel thick that lies against the bar with every pixel is the
      // bar's own border, or the rim of what it hides)
      if ([1, -1, W, -W].some(d => [...own].every(i => mask[i + d] === 2 && !own.has(i - d)))) return true;
      const at = [...own].reduce((a, i) => (Math.abs(page.gray[i] - 128) < Math.abs(page.gray[a] - 128) ? i : a)), ax = at % W, ay = (at - ax) / W;
      let hiddenOne = false;
      for (const g of cands) for (let k0 = 0; k0 < g.inkC.length; k0++) {
        if (baseline + g.dy + g.inkR[k0] !== ay) continue;
        const gx = ax - g.inkC[k0], gy = baseline + g.dy;
        if (gx < 0 || gx + g.w > W || gy < 0 || gy + g.h > page.h) continue;
        let n = 0, hidden = 0, plain = 0, fits = true;
        for (let k = 0; fits && k < g.inkC.length; k++) {
          const x = gx + g.inkC[k], y = gy + g.inkR[k], i = y * W + x;
          if (mask[i]) { if (okAt(i, g.inkB[k], TOL) && !inBar(i)) plain++; else hidden++; continue; }
          if (own.has(i)) { if (okAt(i, g.inkB[k], TOL)) n++; else fits = false; continue; }
          const inside = x >= xFrom && x < xTo && y >= y0 && y < y1, ci = (y - y0) * bw + (x - xFrom);
          if (inside && canvas[ci] !== 255 && !skip[ci]) continue;                       // a neighbour's ink
          fits = okAt(i, g.inkB[k], TOL);
        }
        if (!fits || n < own.size) continue;
        if (hidden < g.inkC.length * 0.5 && (!few || plain + n >= 8 || (low && plain + n >= 2))) return false;
        hiddenOne = true;
      }
      return hiddenOne || few;
    };
    let lastFragRight = -1, lastHalos = [];
    const failPix = new Map(); let runFail = null;  // fail col -> dead pixels (x<<16|y, page coords); the □ of the run a record goes on with
    for (const r of records) {
      let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1;
      const dead = [];
      if (!r.next) runFail = null;
      for (const k of r.comp) {
        const px = k >> 16, py = k & 0xffff;
        const di = (py - y0) * bw + (px - xFrom);
        if (!skip[di] || (revive && revive[di])) continue;
        dead.push(k);
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (maxX < 0) continue;                            // fully read by later tries
      // …or the rule's own after all (see opts.rules). At fail time a piece of
      // an underline is judged by its whole component, and a sliver left
      // between two descenders hangs on the one not read yet: a browser breaks
      // a link's underline around '@' and around 'g', and what survives
      // between them — one pixel at 3 % on the rule's row — floods into the
      // 'g'. Once the 'g' is read the survivors ARE the piece: on the rule's OWN
      // rows — not the ±1 the fail-time test allows: the row over an underline
      // is the baseline row, and a glyph's unexplained foot must stay a □ —
      // within a skip-ink gap's reach of that rule.
      // Every underlined "…@gmail.com" of the corpus kept one □ for this.
      if (rules) {
        let sy0 = 1e9, sy1 = -1;
        for (const k of dead) { const py = k & 0xffff; if (py < sy0) sy0 = py; if (py > sy1) sy1 = py; }
        if (rules.some(q => sy0 >= q.y0 && sy1 < q.y1 && minX <= q.x1 + 24 && maxX >= q.x0 - 24) && !typedOn(dead)) continue;
      }
      let of = maxX - minX < 13 && halos ? halos.filter(h => dead.some(k => (k >> 16) >= h[0] && (k >> 16) < h[1] && (k & 0xffff) >= h[2] && (k & 0xffff) < h[3])) : [];
      if (!of.length && lastFragRight >= 0 && minX - lastFragRight <= 4) of = lastHalos;
      // (halos are the bar ±3 rows, and its soft edge is one of them: a tip above
      // the bar ends on the row before that edge)
      // a table's line runs through the window, or from one object to the next, which
      // no letter does; its stub beside a dark cell is that cell's, as it was
      // (it goes on there, under an object or as ink: a remnant can be as tall as the
      // band, and ends with it)
      const goesOn = (from, y) => y < 0 || y >= page.h || dead.some(k => (k & 0xffff) === from && (mask[y * W + (k >> 16)] || page.gray[y * W + (k >> 16)] !== 255));
      const through = maxX - minX < 3 && dead.length >= maxY - minY + 1 && goesOn(minY, minY - 1) && goesOn(maxY, maxY + 1);
      // …and what hangs under the baseline from this line's own bar is the tail of
      // a hidden letter, however long
      if (!through) of = of.filter(h => maxY > h[2] && minY < h[3] - 1 && minY >= h[2] &&
        (maxY < h[3] || (minY > baseline && h[2] + 3 <= baseline - 4 && h[3] - 3 > baseline - 4)));
      if (!through && minY < baseline) of = of.filter(h => h[2] + 3 < baseline - 2 || dead.filter(k => !mask[(k & 0xffff) * W + (k >> 16)]).length < 2);
      if (maxX - minX < 13 && of.length && (through || restOfHidden(dead, of.every(h => h[2] + 3 >= baseline - 2)))) {
        lastFragRight = Math.max(lastFragRight, maxX); lastHalos = of;
        if (!frags.length || r.col > frags[frags.length - 1] + 4) frags.push(r.col);
      } else if (runFail !== null) {
        const to = failPix.get(runFail); for (const k of dead) to.push(k);      // (a spread of a whole drawing's pixels overflows the stack)
      } else if (!fails.length || r.col > fails[fails.length - 1] + 4) {
        fails.push(r.col);
        failPix.set(r.col, dead); runFail = r.col;
        // coloured ink read as coverage (LAWS §9) that no glyph explained —
        // counted apart, so a page's neutral-text □ stays comparable
        if (page.converted) {
          let col = 0;
          for (const k of dead) if (page.converted[(k & 0xffff) * W + (k >> 16)]) col++;
          if (col * 2 >= dead.length) colourFails.push(r.col);
        }
      } else {
        const to = failPix.get(runFail = fails[fails.length - 1]); if (to) for (const k of dead) to.push(k);      // same □ blob, merged
      }
    }
    // shadow anchors are visited after every open anchor, so a glyph read from
    // its shadow was pushed out of pen order: restore it (every consumer reads
    // the list left to right)
    glyphs.sort((a, b) => a.pen - b.pen);
    // coverage certificate: any non-object band pixel the composition law
    // could not reproduce byte-exactly? unexpl[] already carries the running
    // count (masked cells are pre-seeded to canvas=page, so they never
    // register), so the residual is just its sum — no second full-window scan.
    let residual = edgeLeft, leftBehind = null;
    for (let x = 0; x < bw; x++) residual += unexpl[x];
    // LEFT BEHIND (2026-12-30). A letter is read from its first column, and the scan goes on to its right. Ink in that column that is
    // not the letter's is never asked about: no blot, only a count, and the line has no certificate. It is judged here as the same ink
    // would be anywhere else on the line: the soft end of the underline before a `p` (EFTA00649311 p3), or what stands out of a bar
    // beside a `>`. Only ink on bare paper: where a letter says something else than the page, the letter is in doubt.
    if (!pooled && residual > edgeLeft) {
      // The rule's own is what stands on its rows. Under a `.` or `:` only as part of a stroke of the rule's shade, three pixels of it, or
      // as the soft end of one: another could be the tail of a `,`, which hangs under its dot or to the left.
      const ofRule = (x, y) => {
        const shade = ownRow ? ownRow(x, y) : -1; if (shade < 0) return false;
        const under = g => { const r = rasterOf(set, phy, g), at = Math.floor(g.pen) + (r ? r.dx : 0); return x >= at - 3 && x <= at + (r ? r.w : g.adv); };
        if (!glyphs.some(g => (g.ch === '.' || g.ch === ':') && under(g))) return true;
        const full = k => x + k >= 0 && x + k < W && pageAt(x + k, y) <= shade + 8, stroke = d => full(d) && full(2 * d) && full(3 * d);
        // (or two pixels between the gaps of two descenders, `g.g`: the rule's own byte, with paper between them and the dot, or the soft end of two such. A tail has other bytes)
        const same = k => Math.abs(pageAt(x + k, y) - shade) <= 1, top = Math.max(...rules.filter(r => y >= r.y0 && y < r.y1).map(r => r.y0));
        // Asked over the two: a soft end can stand under the `g` beside them, and the dot's own foot is pale (`Learning.pdf`, EFTA00813960 p3)
        if ([[0, 1], [0, -1], [1, 2], [-1, -2]].some(two => two.every(k => same(k) && pageAt(x + k, top - 1) >= 200))) return true;
        // (and a single one: a tail so dark hangs on a dark pixel over it)
        if (same(0) && pageAt(x, top - 1) >= 250 && pageAt(x - 1, top - 1) >= 200 && pageAt(x + 1, top - 1) >= 200) return true;
        return stroke(1) || stroke(-1) || (full(-1) && full(0) && full(1));
      };
      const seen = new Uint8Array(n), open = (x, y) => { const i = (y - y0) * bw + (x - xFrom); return !seen[i] && !skip[i] && !isEdge[i] && !okAt(y * W + x, canvas[i], 0); };
      for (let sx = xFrom; sx < xTo; sx++) if (unexpl[sx - xFrom] > 0) for (let sy = cTop; sy < cBot; sy++) {
        if (!open(sx, sy)) continue;
        const px = [sx << 16 | sy]; seen[(sy - y0) * bw + (sx - xFrom)] = 1;
        let minX = sx, maxX = sx, paper = true;
        for (let k = 0; k < px.length; k++) {
          const x = px[k] >> 16, y = px[k] & 0xffff;
          if (canAt(x, y) !== 255) paper = false;
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          for (let v = Math.max(cTop, y - 1); v <= Math.min(cBot - 1, y + 1); v++) for (let u = Math.max(xFrom, x - 1); u <= Math.min(xTo - 1, x + 1); u++)
            if (open(u, v)) { seen[(v - y0) * bw + (u - xFrom)] = 1; px.push(u << 16 | v); }
        }
        if (!paper) continue;
        if (px.every(k => ofRule(k >> 16, k & 0xffff))) { residual -= px.length; continue; }
        const inHalo = maxX - minX < 13 && halos && halos.some(h => px.every(k => (k >> 16) >= h[0] && (k >> 16) < h[1] && (k & 0xffff) > h[2] && (k & 0xffff) < h[3] - 1) && h[2] + 3 < baseline - 2);
        // (not beside a sign that is itself hardly in sight: a `^` with two pixels showing left this very ink over, the foot of what is
        // really hidden there. EFTA01080648 p1)
        const doubted = glyphs.some(g => g.unproven && g.pen < maxX + 3 && g.pen + g.adv > minX - 2);
        if (inHalo && !doubted && restOfHidden(px, false)) { residual -= px.length; if (!frags.includes(minX)) { frags.push(minX); frags.sort((a, b) => a - b); } continue; }
        (leftBehind ??= []).push(...px);               // (another line's, perhaps: `crossed` asks when all are read)
      }
    }
    // A PAD HIDES NO GLYPH (2026-10-11). A lone rule's pad rows are
    // don't-care (LAWS §9), so a glyph mostly inside them that no candidate
    // reads leaves a pixel or two outside — absorbed — and its line
    // certified without it (`Tuesday, May 8` underlined: the comma, one byte
    // off at its best pen, gone from a clean line). Dark pad ink that no
    // accepted glyph's own ink lies on, on this line's underline rows (from
    // just over the baseline down) where the pad is white along the rule
    // rather than the rule's own AA, is residual: the line still reads, it
    // does not certify.
    if (padCov) {
      const left = padLeft();
      if (DBG_LINE === baseline) for (const i of left) console.log(`    pad ink (${xFrom + i % bw},${y0 + (i / bw | 0)})`);
      residual += left.length >= 2 ? left.length : tails;
      for (const [i, o] of padRead) if (!okAt(o, padCan[i], 0)) residual++;      // (two `_` that meet here do not give the pixel)
    }
    // …nor does colour whitening (LOST INK, colourInk): a whitened
    // component's dark core between the line's first and last glyph, on its
    // band's rows, is ink the line does not explain — `offices marked
    // ████ are` with the light-blue word whitened read clean.
    if (!pooled && page.lost && glyphs.length) {
      const last = glyphs[glyphs.length - 1];
      const gx0 = Math.max(xFrom, Math.floor(glyphs[0].pen)), gx1 = Math.min(xTo, Math.ceil(last.pen + last.adv));
      // …and right beside the line: `A. Kellerhals` certified without its dark blue
      // `Erika`, and lines with an emoji at the end without it (2026-12-28). On the
      // letters' own rows, up to 30 px from the first and the last; what is taller than
      // a line (2) is not the line's. Three pixels are enough there: the arm of a `+`
      // before a bar. A small sign (3) in the line counts on those rows only: the `:` of
      // a `mailto:` that a bar cuts, not the tail of a `g` hidden under the bar.
      // (Nothing under an object: a bar's own edge column can carry a tint.)
      const end = Math.ceil(last.pen + last.adv);
      let inside = 0, beside = 0, small = 0;
      for (let y = cTop; y < cBot; y++) {
        const own = y >= baseline - 10 && y < baseline;
        for (let x = own ? Math.max(0, gx0 - 30) : gx0, to = own ? Math.min(W, end + 30) : gx1; x < to; x++) {
          const v = page.lost[y * W + x];
          if (!v || mask[y * W + x]) continue;
          if (x < gx0 || x >= gx1) { if (v !== 2) beside++; } else if (v !== 3) inside++; else if (own) small++;
        }
      }
      for (const [n, least] of [[inside, 4], [beside, 3], [small, 3]]) if (n >= least) residual += n;
    }
    return { glyphs, fails, frags, failPix, colourFails, residual, canvas, y0, y1, xFrom, xTo, judged: [cTop, cBot], leftBehind };
  }

  // try to read the first few glyphs of a band at a candidate (baseline, set, phy);
  // returns matched-ink score. maxFails bounds the work on wrong hypotheses —
  // without it a bad baseline absorbs the whole band column by column.
  const PROF = HAS_ENV && !!process.env.BR_PROF ? { n: 0, ms: 0, by: {} } : null;
  let profTag = 'primary';
  // The rows, relative to the baseline, where a set's flat-topped capitals
  // (T E F Z 5 7) draw their top bars at y-phase `phy`: a raster row whose
  // dark pixels (< 160, detectObjects' rule test) span half the glyph's ink
  // width, among its first three ink rows. Memoized on the set.
  function capRows(set, phy) {
    const memo = (set._capRows ??= new Map());
    if (memo.has(phy)) return memo.get(phy);
    const rows = new Set();
    for (const g of set.byPhy.get(phy) ?? []) {
      if (!'TEFZ57'.includes(g.ch) || !g.inkR.length) continue;
      let top = Infinity, cMin = Infinity, cMax = -1;
      for (let k = 0; k < g.inkR.length; k++) {
        if (g.inkR[k] < top) top = g.inkR[k];
        if (g.inkC[k] < cMin) cMin = g.inkC[k];
        if (g.inkC[k] > cMax) cMax = g.inkC[k];
      }
      const dark = new Map();
      for (let k = 0; k < g.inkR.length; k++)
        if (g.inkB[k] < 160 && g.inkR[k] < top + 3) dark.set(g.inkR[k], (dark.get(g.inkR[k]) ?? 0) + 1);
      for (const [r, n] of dark) if (2 * n >= cMax - cMin + 1) rows.add(g.dy + r);
    }
    memo.set(phy, rows);
    return rows;
  }
  // the page mask with these rules' cells (their rows ±2, as detectObjects
  // paints them) cleared — a copy; box cells stay
  function unmaskRules(mask, rules, page) {
    const m2 = mask.slice();
    for (const ob of rules)
      for (let y = Math.max(0, ob.y0 - 2); y < Math.min(page.h, ob.y1 + 2); y++)
        for (let x = Math.max(0, ob.x0 - 1); x <= Math.min(page.w - 1, ob.x1); x++)
          if (m2[y * page.w + x] === 1 || m2[y * page.w + x] === 4) m2[y * page.w + x] = 0;
    return m2;
  }
  // a rule every row of which is a cap-bar row of this line (see readPage)
  const onCapLine = (ob, set, phy, yb) => {
    const rows = capRows(set, phy);
    if (!rows.size) return false;
    for (let y = ob.y0; y < ob.y1; y++) if (!rows.has(y - yb)) return false;
    return true;
  };

  function probeBaseline(page, mask, set, phy, baseline, x0, x1, TOL, quant, bandTop, explained, bandBot, opts = null) {
    if (PROF) { const t = Date.now(); const r = probeBaseline0(page, mask, set, phy, baseline, x0, x1, TOL, quant, bandTop, explained, bandBot, opts); PROF.n++; PROF.ms += Date.now() - t; PROF.by[profTag] = (PROF.by[profTag] || 0) + (Date.now() - t); return r; }
    return probeBaseline0(page, mask, set, phy, baseline, x0, x1, TOL, quant, bandTop, explained, bandBot, opts);
  }
  function probeBaseline0(page, mask, set, phy, baseline, x0, x1, TOL, quant, bandTop, explained, bandBot, opts = null) {
    const line = scanLine(page, mask, set, phy, baseline, x0, Math.min(x1, x0 + 160), 4, 2, TOL, quant, null, bandTop, explained, bandBot, opts);
    return line.glyphs.reduce((s, g) => s + g.exact, 0) - line.fails.length * 20;
  }

  // ---- the producer's palette step, forwards (docs/LAWS.md §4, "The palette step is libimagequant") ----
  // A palette page is not each ideal pixel at its nearest entry. The producer
  // reduced it with libimagequant (the library in pngquant): colours are
  // compared in a gamma space, and what an entry misses a pixel by is passed on
  // to its neighbours, row by row in zig-zag — but only where it is noticeable,
  // and the less the busier the picture is there. Black text has entries for
  // nearly every gray, misses by one at most, and passes nothing on. A pen's
  // ramp has entries 3 to 5 apart, misses by two, and now and then a pixel is
  // one entry off: white paper beside an i-dot stored as 254,254,254.
  //
  // This redraws rows of a page through that step, from ideal colours. Written
  // from the published method; every constant is checked against pages
  // (601 prints of one e-mail footer, 598 reproduced to the last pixel).
  const LIQ_POWER = 0.5499 / 0.45455, LIQ_NOTICEABLE = 2 / 65536, LIQ_LEVEL = 15 / 16;
  const liqLut = Float64Array.from({ length: 256 }, (_, v) => Math.fround(Math.pow(v / 255, LIQ_POWER)));

  // the page's palette, read off its own pixels: null when it is no palette page
  function pagePalette(page) {
    if (page._palette !== undefined) return page._palette;
    const { w, h } = page, n = w * h, rgb = page.rgb ?? null, gray = page.gray;
    if (!rgb && (page.converted || page.whitened)) return (page._palette = null);   // coloured ink, read or taken off, and its colours not at hand
    const index = new Uint8Array(n), known = new Map(), colours = [];
    let last = -1, lastI = 0;
    for (let i = 0; i < n; i++) {
      const c = rgb ? rgb[3 * i] << 16 | rgb[3 * i + 1] << 8 | rgb[3 * i + 2] : gray[i] * 0x010101;
      if (c !== last) {
        let k = known.get(c);
        if (k === undefined) {
          if (colours.length === 256) return (page._palette = null);
          known.set(c, k = colours.length); colours.push(c);
        }
        last = c; lastI = k;
      }
      index[i] = lastI;
    }
    if (!known.has(0xffffff)) return (page._palette = null);
    const f = new Float64Array(3 * colours.length);
    colours.forEach((c, k) => { f[3 * k] = liqLut[c >> 16]; f[3 * k + 1] = liqLut[c >> 8 & 255]; f[3 * k + 2] = liqLut[c & 255]; });
    const nearest = (r, g, b) => {
      let best = 0, bd = Infinity;
      for (let k = 0; k < f.length; k += 3) {
        const x = f[k] - r, y = f[k + 1] - g, z = f[k + 2] - b, d = x * x + y * y + z * z;
        if (d < bd) { bd = d; best = k; }
      }
      return best / 3;
    };
    // all entries equally near: for f4f4f5 both f4f4f4 and f4f5f5 are one step off, and the page can have either
    const tied = (r, g, b) => {
      let bd = Infinity, out = [];
      for (let k = 0; k < f.length; k += 3) {
        const x = f[k] - r, y = f[k + 1] - g, z = f[k + 2] - b, d = x * x + y * y + z * z;
        if (d < bd) { bd = d; out = [k / 3]; } else if (d === bd) out.push(k / 3);
      }
      return out;
    };
    return (page._palette = { index, colours, f, nearest, tied, plain: known });
  }

  // ideal: Int32Array of 0xrrggbb, W wide, whose first row is the page's row
  // y0 (the zig-zag runs left to right on even rows of the page). Returns the
  // palette index of every pixel. Give it a dozen rows more than are wanted:
  // the contrast map looks that far.
  function producerPalette(palette, ideal, W, y0) {
    const N = ideal.length, H = N / W, { f, nearest, plain } = palette, first = new Uint8Array(N);
    let lastC = -1, lastK = 0;
    for (let i = 0; i < N; i++) {
      const c = ideal[i];
      if (c !== lastC) {
        let k = plain.get(c);
        if (k === undefined) plain.set(c, k = nearest(liqLut[c >> 16], liqLut[c >> 8 & 255], liqLut[c & 255]));
        lastC = c; lastK = k;
      }
      first[i] = lastK;
    }
    // How strongly a pixel takes an error over: little at edges and in noise,
    // more in a long run of one entry. Asked of a few pixels in a hundred, so
    // each step of the map is worked out where it is asked for, and kept.
    const keep = () => new Int16Array(N).fill(-1);
    const rawEdge = keep(), rawNoise = keep();
    const contrast = i => {
      const x = i % W, l = x ? i - 1 : i, r = x < W - 1 ? i + 1 : i, u = i >= W ? i - W : i, d = i + W < N ? i + W : i;
      let across = 0, down = 0;
      for (let s = 16; s >= 0; s -= 8) {
        const v = 2 * liqLut[ideal[i] >> s & 255];
        across = Math.max(across, Math.abs(liqLut[ideal[l] >> s & 255] + liqLut[ideal[r] >> s & 255] - v));
        down = Math.max(down, Math.abs(liqLut[ideal[u] >> s & 255] + liqLut[ideal[d] >> s & 255] - v));
      }
      const edge = Math.max(across, down);
      let z = 1 - Math.max(edge - Math.abs(across - down) * 0.5, Math.min(across, down));
      z *= z; z *= z;
      rawNoise[i] = Math.min(255, 85 + z * 171); rawEdge[i] = Math.max(0, Math.min(255, 255 - edge * 256));
    };
    const edge0 = i => { if (rawEdge[i] < 0) contrast(i); return rawEdge[i]; };
    const noise0 = i => { if (rawNoise[i] < 0) contrast(i); return rawNoise[i]; };
    const five = (below, pick) => {                    // the most or the least of a pixel and its four neighbours
      const a = keep();
      return i => {
        if (a[i] >= 0) return a[i];
        const x = i % W;
        return (a[i] = pick(below(i), below(x ? i - 1 : i), below(x < W - 1 ? i + 1 : i), below(i >= W ? i - W : i), below(i + W < N ? i + W : i)));
      };
    };
    const grow = below => five(below, Math.max), shrink = below => five(below, Math.min);
    const blur = (below, down) => {
      const a = keep();
      return i => {
        if (a[i] >= 0) return a[i];
        const x = i % W, y = (i - x) / W;
        let s = 0;
        for (let k = -3; k < 3; k++) s += down ? below(Math.max(0, Math.min(H - 1, y + k)) * W + x) : below(y * W + Math.max(0, Math.min(W - 1, x + k)));
        a[i] = s / 6;
        return a[i];
      };
    };
    const noise = shrink(shrink(shrink(grow(blur(blur(grow(grow(noise0)), false), true))))), edges = grow(shrink(edge0));
    // a run's first pixel is weighed with the run before it: the library
    // counts one too far, and so do the pages
    const rows = [];
    const inRun = i => {
      const x = i % W, y = (i - x) / W, o = i - x;
      if (rows[y]) return rows[y][x];
      const weight = rows[y] = new Float64Array(W);
      for (let to = 1, from = 0, entry = first[o]; to < W; to++) {
        if (first[o + to] === entry && to < W - 1) continue;
        let n = 10 * (to - from);
        for (let k = from; k < to; k++) n += (o && first[o - W + k] === entry ? 15 : 0) + (o + W < N && first[o + W + k] === entry ? 15 : 0);
        for (; from <= to; from++) weight[from] = 1 - 20 / (20 + n);
        entry = first[o + to];
      }
      return weight[x];
    };
    const level = i => Math.trunc((Math.min(edges(i), noise(i)) + 128) * (255 / 383) * inRun(i)) / 255 * LIQ_LEVEL;

    // the errors, zig-zag: 7/16 ahead, 3, 5 and 1/16 in the next row
    const out = new Uint8Array(N);
    let here = new Float64Array(3 * (W + 2)), next = new Float64Array(3 * (W + 2));
    for (let y = 0; y < H; y++) {
      next.fill(0);
      const back = (y0 + y) & 1, step = back ? -3 : 3;
      for (let k = 0; k < W; k++) {
        const x = back ? W - 1 - k : k, i = y * W + x, e = 3 * (x + 1), c = ideal[i];
        let r = liqLut[c >> 16], g = liqLut[c >> 8 & 255], b = liqLut[c & 255], q = first[i];
        const hr = here[e], hg = here[e + 1], hb = here[e + 2], h2 = hr * hr + hg * hg + hb * hb;
        if (h2 * LIQ_LEVEL * LIQ_LEVEL >= LIQ_NOTICEABLE) {       // else no level makes it noticeable
          const s = level(i);
          if (h2 * s * s >= LIQ_NOTICEABLE) { r += hr * s; g += hg * s; b += hb * s; q = nearest(r, g, b); }
        }
        out[i] = q;
        const dr = r - f[3 * q], dg = g - f[3 * q + 1], db = b - f[3 * q + 2];
        if (dr === 0 && dg === 0 && db === 0) continue;
        const a = e + step, z = e - step;
        here[a] += dr * 7 / 16; here[a + 1] += dg * 7 / 16; here[a + 2] += db * 7 / 16;
        next[z] += dr * 3 / 16; next[z + 1] += dg * 3 / 16; next[z + 2] += db * 3 / 16;
        next[e] += dr * 5 / 16; next[e + 1] += dg * 5 / 16; next[e + 2] += db * 5 / 16;
        next[a] += dr / 16; next[a + 1] += dg / 16; next[a + 2] += db / 16;
      }
      [here, next] = [next, here];
    }
    return out;
  }

  // the raster a read glyph was accepted with
  function rasterOf(set, phy, q) {
    const all = (set._byKey ??= new Map());
    let m = all.get(phy);
    if (!m) {
      all.set(phy, m = new Map());
      for (const g of set.byPhy.get(phy) ?? []) { const k = `${g.ch}@${g.phx}@${g.src ?? ''}`; if (!m.has(k)) m.set(k, g); }
    }
    return m.get(`${q.ch}@${q.pen - Math.floor(q.pen)}@${q.src ?? ''}`) ?? null;
  }

  // The rows of line L drawn from its glyphs, in their pens' colours, over what
  // the page shows elsewhere; and the pixels whose colour the reader could not
  // accept but the palette step gives exactly. Returns null, or
  // { proven: Map(pixel -> the black-ink byte that belongs there), open: how many
  // pixels neither accepts } over the rows this line answers for.
  function redrawLine(page, mask, explained, L, set, phy, baseline, yFrom, yTo, quant) {
    const palette = pagePalette(page);
    if (!palette) return null;
    const W = page.w, y0 = Math.max(0, L.y0 - 12), y1 = Math.min(page.h, L.y1 + 12), at = y0 * W;
    const ideal = new Int32Array((y1 - y0) * W), ink = new Uint8Array(ideal.length).fill(255);
    for (let i = 0; i < ideal.length; i++) ideal[i] = palette.colours[palette.index[at + i]];
    // (in a rule's pad a letter's pixel is drawn too, where it is what the page has: the step carries what it lost there on to its neighbours, and
    // 199 for 197 in the tail of a `j` came of the pixel beside it, in the pad of the link's underline. EFTA00714776 p2)
    const own = i => (!mask[i] || mask[i] === 4) && !explained[i];
    // a bar's soft edge over a letter: the bar was drawn last, and what is left of
    // the letter's colour went through the palette like everything else
    const edgeOf = mask._edge ? i => (mask[i] === 2 && !explained[i] && mask._edge[i] >= 160 ? mask._edge[i] : 0) : () => 0, edged = new Map();
    for (let y = L.y0; y < L.y1; y++) for (let x = L.xFrom; x < L.xTo; x++) if (own(y * W + x)) ideal[y * W + x - at] = 0xffffff;
    const pens = page.pens ?? [], penAt = page.penAt ?? null;
    for (const q of L.glyphs) {
      const pi = Math.floor(q.pen), g = rasterOf(set, phy, q);
      if (!g) return null;
      const gx = pi + g.dx, gy = baseline + g.dy, votes = new Map();
      if (penAt) for (const dark of [160, 255]) if (!votes.size) for (let k = 0; k < g.inkC.length; k++) {     // (a dash can have no dark pixel at all)
        const i = (gy + g.inkR[k]) * W + gx + g.inkC[k];
        if (g.inkB[k] < dark && i >= 0 && i < penAt.length) votes.set(penAt[i], (votes.get(penAt[i]) ?? 0) + 1);
      }
      const pen = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0, C = pen ? pens[pen - 1] : [0, 0, 0];
      for (let k = 0; k < g.inkC.length; k++) {
        const x = gx + g.inkC[k], y = gy + g.inkR[k];
        if (x < 0 || x >= W || y < y0 || y >= y1) continue;
        if (!own(y * W + x)) {
          const v = edgeOf(y * W + x);
          if (!v) continue;
          if (!edged.has(y * W + x)) { edged.set(y * W + x, v); ideal[y * W + x - at] = 0xffffff; }
        }
        const i = y * W + x - at, a = g.inkA[k], e = a + (a >> 7), c = ideal[i];
        const mix = (d, s) => ((s - d) * e + (d << 8)) >> 8;
        ideal[i] = mix(c >> 16, C[0]) << 16 | mix(c >> 8 & 255, C[1]) << 8 | mix(c & 255, C[2]);
        ink[i] = (ink[i] * (256 - e)) >> 8;
      }
    }
    for (const [p, v] of edged) {
      const i = p - at, c = ideal[i], ks = edgeKs(quant, v), k = ks.find(k => (255 * k) >> 8 === v) ?? ks[0];
      ideal[i] = ((c >> 16) * k) >> 8 << 16 | ((c >> 8 & 255) * k) >> 8 << 8 | ((c & 255) * k) >> 8;
      ink[i] = (ink[i] * k) >> 8;
    }
    const ok = acceptor(page, quant).ok, proven = new Map();
    for (let i = 0; i < ideal.length; i++) if (mask[at + i] === 4 && !explained[at + i] && !ok(at + i, ink[i], 0)) ideal[i] = palette.colours[palette.index[at + i]];
    const out = producerPalette(palette, ideal, W, y0);
    let open = 0;
    for (let y = Math.max(L.y0, yFrom); y < Math.min(L.y1, yTo); y++) for (let x = L.xFrom; x < L.xTo; x++) {
      const i = y * W + x;
      if (mask[i] === 4 || !(own(i) || edged.has(i)) || ok(i, ink[i - at], 0)) continue;
      if (out[i - at] === palette.index[i]) proven.set(i, ink[i - at]); else open++;
    }
    return { proven, open };
  }

  // A line the strict scan left open on a palette page. Its glyphs, or those a
  // looser scan proposes, are redrawn through the palette step; pixels that come
  // out exactly as the page has them may take their ideal byte, and the STRICT
  // scan reads the line again. What it returns stands only if it leaves less
  // open and its own redrawing still gives every pixel it leaned on. A proposal
  // certifies nothing, and a line that was clean never comes here.
  //
  // loose: the line is of another pen (otherInks), and only a loose scan could pin it.
  // In coloured text the step moves pixels everywhere, so the strict scan finds no letter
  // to start from and the six open places that bound the work elsewhere are passed at once.
  // The proof is the same one; short of the whole line nothing is taken.
  function settleLine(page, mask, explained, L, set, phy, baseline, yFrom, yTo, quant, rescan, loose = false) {
    if ((!loose && L.fails.length > 6) || !L.glyphs.length || !pagePalette(page)) return null;
    // (the producer with the linear law has another palette step)
    if (L.glyphs.some(q => { const g = rasterOf(set, phy, q); return !g || (g.lin ?? set.linear); })) return null;
    const redraw = P => redrawLine(page, mask, explained, P, set, phy, baseline, yFrom, yTo, quant);
    // For a proposal, a pixel all but white is paper: moved ones often stand in
    // front of a letter, where the scan would stumble over them and take the
    // letter's first columns for a blot.
    const paler = tol => {
      const gray = page.gray.slice(), converted = page.converted ? page.converted.slice() : null;
      for (let i = L.y0 * page.w; i < L.y1 * page.w; i++) if (gray[i] >= 255 - tol) { gray[i] = 255; if (converted) converted[i] = 0; }
      return { ...page, gray, converted };
    };
    // One look; more only where it finds a moved pixel. (On 200 documents the
    // others settled 3 of some 1,700 lines where a first look had found none.)
    // A line with every letter needs no proposal.
    const n = page.w * page.h, q = quant ? v => quant[v] : v => v;
    // what earlier proposals have shown helps the next one along: only to propose
    let sofar = null, idle = 0;                      // (two proposals that show no moved pixel: this is no matter of the palette)
    const helped = tol => {
      if (!sofar) return rescan(page, tol);
      const gray = page.gray.slice(); for (const [i, v] of sofar) gray[i] = Math.min(254, v);
      const bandLo = page.bandLo.slice(), bandHi = page.bandHi.slice(), converted = page.converted.slice();
      for (const [i, v] of sofar) { converted[i] = v < 255 ? 1 : 0; bandLo[i] = bandHi[i] = v; if (v === 255) gray[i] = 255; }
      return rescan({ ...page, gray, converted, bandLo, bandHi }, tol);
    };
    const proposals = loose ? [2, 4, 1, 3, 6, 2, 4].map(t => () => helped(t))
      : L.fails.length ? [() => rescan(paler(2), 2), () => rescan(paler(1), 1), () => rescan(page, 1), () => rescan(page, 2)] : [() => L];
    let best = null;
    for (const propose of proposals) {
      const P = propose();
      if (loose && !P.glyphs.length) { if (++idle === 2) return null; continue; }
      const r = redraw(P);
      if (loose) { if (!r?.proven.size) { if (++idle === 2) return null; continue; } sofar ??= new Map(); for (const [i, v] of r.proven) sofar.set(i, v); }
      if (!r || (propose === proposals[0] && !r.proven.size)) return null;
      if (!r.proven.size) continue;
      const converted = page.converted ? page.converted.slice() : new Uint8Array(n);
      const bandLo = page.bandLo ? page.bandLo.slice() : new Uint8Array(n), bandHi = page.bandHi ? page.bandHi.slice() : new Uint8Array(n), moved = [];
      for (const [i, v] of r.proven) {
        let lo = v, hi = v;
        if (converted[i]) { lo = Math.min(v, bandLo[i]); hi = Math.max(v, bandHi[i]); }
        else for (let p = 0; p < 256; p++) if (q(p) === page.gray[i]) { lo = Math.min(lo, p); hi = Math.max(hi, p); }
        converted[i] = 1; bandLo[i] = lo; bandHi[i] = hi;
        moved.push([i % page.w, Math.floor(i / page.w), lo, hi]);
      }
      const S = rescan({ ...page, converted, bandLo, bandHi }, 0);
      const was = best ?? L;
      if (!loose && (S.fails.length > was.fails.length || (S.fails.length === was.fails.length && S.residual >= was.residual))) continue;
      const whole = S.glyphs.length > 0 && !S.fails.length && !S.residual;
      if (loose && !whole) continue;
      // Short of the whole line it may only fill gaps: every letter stays where
      // it was and no more ink is left over. Fewer □ alone is no gain: a few
      // signs that happen to fit can swallow a word a wrong face cannot read.
      if (!whole) {
        const have = new Set(S.glyphs.map(g => `${g.ch}@${g.pen}`));
        if (S.residual > was.residual || !was.glyphs.every(g => have.has(`${g.ch}@${g.pen}`))) continue;
      }
      const again = redraw(S);
      if (!again || [...r.proven.keys()].some(i => !again.proven.has(i))) continue;
      S.dithered = r.proven.size;                      // reported: so many pixels rest on the redrawing
      S.moved = moved;                                 // …which ones, and the bytes each may stand for: [x, y, lo, hi]
      best = S;
      if (whole) break;
    }
    return best;
  }

  // ---- spaces from measured gaps ----
  // ONE space advance over the gaps of the lines it is given: hand it the lines
  // of one font. Over a whole page it is the space of the narrowest print, and
  // wider ones come out as multiples — 16-px Nimbus Roman (space 4.0 px) and
  // 12.36-px Courier (7.41 px) on one page calibrate to 3.98 and the Courier
  // lines come back "Received:  by  10.229…". Both readers ask font by font
  // (blindocr.js readPage; tools/read-core.mjs spacing, since 2026-12-29, when
  // one certified line in twenty had two spaces for one).
  function spaceCalib(lines) {
    // gaps between consecutive glyphs, minus advance: cluster the positive ones
    const gaps = [];
    for (const L of lines)
      for (let i = 1; i < L.glyphs.length; i++)
        gaps.push(L.glyphs[i].pen - L.glyphs[i - 1].pen - L.glyphs[i - 1].adv);
    const pos = gaps.filter(g => g > 1.2 && g < 12).sort((a, b) => a - b);
    if (!pos.length) return null;
    // smallest dense cluster = one space
    for (let i = 0; i < pos.length; i++) {
      const c = pos.filter(g => Math.abs(g - pos[i]) < 0.6);
      if (c.length >= Math.max(3, pos.length * 0.05)) return c.reduce((s, x) => s + x, 0) / c.length;
    }
    return null;
  }

  // ---- per-page driver ----
  // page: {w, h, gray} (gray may be Uint8Array or Float32Array — only ever
  // holds integral 0..255 values by the time it reaches here; callers handle
  // colored-ink whitening upstream). sets: candidate glyph sets to try per
  // band — callers own any union-pool grouping policy and pass the final
  // list here. opts: { tol, quant, carry, progress }.
  //   tol: relaxes byte-exactness (see scanLine).
  //   quant: true to build+apply a palette map from this page (see quantMap).
  //   carry: caller-owned cross-page state for sequential whole-document
  //     reads — { last: {set,phy} of the previous band, picks: Map<baseline,
  //     {set,phy,below}> of certified picks }. Missing sub-fields are
  //     lazily initialized; a fresh {} works.
  //   formFields: check isolated fields on nearby baselines in a font pool
  //     verified on this page (see blindocr.js observedSets).
  //   propose: for rows of another pen (otherInks; the lookup asks for it): where the
  //     strict scan finds no line, or leaves one open, a loose scan may propose
  //     one, which counts only if settleLine proves it whole.
  //   progress(done, total): optional. When given, the scan yields to the
  //     event loop every few bands so a UI stays responsive; omitted (the
  //     Node/CLI case) skips the yield entirely so nothing pays for it.
  // Returns { lines, objects }. Each kept line carries: top, bot, baseline,
  // phy, set, font, glyphs, fails, frags, residual, clean, boxes, objects,
  // struck? — output shaping (spaces, text, box-position entries) is left to
  // the caller via the shared spaceCalib helper.
  async function readPage(page, sets, opts) {
    const tol = opts?.tol || 0;
    const carry = opts?.carry;
    // Page-level detection (objects, bands, palette map) is pure in the page
    // pixels — memoized on the page object so the app's escalating multi-pass
    // ladder (up to 7 readPage calls on the SAME page when nothing reads) pays
    // for it once. Keyed on the gray buffer's identity: a caller that
    // re-rasterizes or whitens anew gets a fresh compute.
    // coloured text read as coverage (colourInk, LAWS §9) yields black-ink
    // bytes the producer never quantized as gray. On a palette page they
    // are compared through an acceptance BAND, not through the gray map (§9):
    // the producer quantized those pixels in COLOUR. The gray map is built from the
    // pixels that were gray to begin with (a converted 216 beside a palette
    // 215 would otherwise make 216 "available" and fail every 215 on the
    // page — `email` lost 555 glyphs that way).
    let det = page._det;
    if (!det || det.gray !== page.gray) {
      const d = detectObjects(page);
      det = page._det = { gray: page.gray, mask: d.mask, objects: d.objects,
        bands: findBands(page, d.mask), quant: null };
    }
    // opts.quant: true derives the map from the page histogram (quantMap); a
    // 256-entry LUT is applied as-is — for producers whose true palette is
    // known (the bench reads it from the PDF's /Indexed colorspace).
    const quant = opts?.quant
      ? (opts.quant.length === 256 ? opts.quant : (det.quant ??= (page._snapped || quantMap(page))))
      : null;
    const q = quant ? v => quant[v] : v => v;
    const ACC = acceptor(page, quant);                 // the page's acceptance law
    const { mask, objects } = det;
    // box halos (rect ±2): an unexplained cluster that TOUCHES a halo and is
    // NARROW (< 13px — under two glyph widths) is a fragment of the box's own
    // redacted content (ascender tips above the top edge, the visible tail of
    // a half-swallowed glyph, a two-letter remnant), not unread text: the
    // redactor's box clips its own content at arbitrary offsets, while a real
    // word beside a box is a connected cluster of two-plus glyphs (≥14px) and
    // stays an honest fail. Thin top/bottom slices of a segmented box come
    // out typed 'rule' — they are still the box for halo purposes.
    const isBoxSlice = o => o.type === 'rule' && objects.some(b => b.type === 'box' &&
      o.y1 >= b.y0 - 2 && o.y0 <= b.y1 + 2 && Math.min(o.x1, b.x1) > Math.max(o.x0, b.x0));
    const halos = objects.filter(o => o.type === 'box' || isBoxSlice(o))
      .map(o => [o.x0 - 2, o.x1 + 2, o.y0 - 3, o.y1 + 3]);
    // rules whose broken-off pieces the scan may absorb (scanLine opts.rules):
    // rules that are not a box's thin slice
    // (a slice touches its box; a link's underline with paper between it and the
    // next line's bar does not, and its pieces between two descenders are its own)
    const touchesBox = o => objects.some(b => b.type === 'box' && o.y1 >= b.y0 && o.y0 <= b.y1 && Math.min(o.x1, b.x1) > Math.max(o.x0, b.x0));
    const scanOpts = { rules: objects.filter(o => o.type === 'rule' && o.name !== 'underlined blank' && !touchesBox(o)), shadow: !!opts?.shadow, halt: opts?.halt };
    const bands = det.bands;
    const lines = [];
    // ink already explained by an earlier line's scan window: a line without
    // descenders but with '_' glyphs leaves the '_' strokes (rows baseline+2..3)
    // as their own blank-row-separated band, though the line's scan (which spans
    // baseline+maxDesc) read and reported them — such a band is not a □
    const explained = new Uint8Array(page.w * page.h);
    explained._rows = new Uint8Array(page.h);  // per-row flags for scanLine's fused init
    // (set, phy) of the previous band — carried ACROSS pages: a document's
    // font rarely changes at a page break, and the fast path verifies anyway
    let n = 0, last = carry?.last ?? null;
    // Work list, not a plain loop: when a band's picked baseline cannot reach
    // the band's top rows (pitch < maxAsc+maxDesc interleaves adjacent lines'
    // ink rows into ONE band — routine at small ems, e.g. the 12.36px Outside
    // In Courier), the band holds MORE than one text line. Such a band is
    // SPLIT at the line's scan-window top: the rows above are queued as a
    // band of their own and read FIRST — the upper line lands in transcript
    // order and its ink is in `explained` before the lower line's scan
    // judges the shared rows.
    // record a scanned line's explained ink — EXCEPT a fail blob's dead
    // pixels: the flood absorbed them into the canvas (canvas = page there),
    // but they are the □'s unexplained ink, not explained evidence
    const recordExplained = (L) => {
      const deadSet = new Set();
      if (L.failPix) for (const dead of L.failPix.values()) for (const k of dead) deadSet.add(k);
      const lw = L.xTo - L.xFrom;
      for (let y = L.y0; y < L.y1; y++)
        for (let x = L.xFrom; x < L.xTo; x++)
          if (page.gray[y * page.w + x] < 255 &&
              ACC.ok(y * page.w + x, L.canvas[(y - L.y0) * lw + (x - L.xFrom)], 0) &&
              !deadSet.has(x << 16 | y)) {
            explained[y * page.w + x] = 1;
            explained._rows[y] = 1;
          }
    };
    const work = bands.map(([top, bot]) => ({ top, bot, pick: null }));
    for (let wi = 0; wi < work.length; wi++) {
      const { top, bot } = work[wi];
      scanOpts.floodCache = new Map();      // probes of THIS band share their fail floods (scanLine)
      // split-created upper segments clamp unexplained-ink judging at the
      // split boundary (their bot): ink there is the NEXT segment's to judge
      const clampBot = work[wi].clamp ? bot : null;
      if (opts?.progress && ++n % 6 === 0) {
        opts.progress(n, work.length);
        await new Promise(r => setTimeout(r, 0));
      }
      // leftmost/rightmost non-object ink of the band
      let x0 = page.w, x1 = 0, fresh = false;
      const colInk = new Uint8Array(page.w);
      for (let y = top; y < bot; y++) {
        const off = y * page.w;
        for (let x = 0; x < page.w; x++)
          if (page.gray[off + x] < 255 && !mask[off + x]) {
            if (x < x0) x0 = x; if (x > x1) x1 = x;
            colInk[x] = 1;
            if (!explained[off + x]) fresh = true;
          }
      }
      if (x1 >= x0 && !fresh) continue;                  // fully explained by a line above
      // probe anchor = start of the band's DENSEST unmasked-ink cluster (gaps
      // ≤8px bridge): the probes below window only [start, start+160], and a
      // glyph fragment protruding from a redaction box at the band's left edge
      // must not aim that window into the box span (it reads nothing there and
      // the whole band goes unread)
      const denseStart = (ci, a0, a1) => {
        let best = -1, bestN = -1, s = -1, nn = 0, gap = 0;
        for (let x = a0; x <= a1 + 9; x++) {
          if (x <= a1 && ci[x]) { if (s < 0) { s = x; nn = 0; } nn++; gap = 0; }
          else if (s >= 0 && ++gap > 8) {
            if (nn > bestN) { bestN = nn; best = s; }
            s = -1;
          }
        }
        return best;
      };
      const xpd = denseStart(colInk, x0, x1);
      const xp = xpd < 0 ? x0 : xpd;                     // no ink at all: x0 (== page.w)
      // objects sharing rows with this band (reported per line). L.boxes is
      // the REDACTION boxes among them, padded ±2 like the mask: the callers'
      // text builders split a line at them (Recto: two text boxes, one per
      // side; the transcripts: one separator space). Rules stay out — an
      // underline under a word must never cut the word.
      const lineObjects = objects.filter(ob => ob.y0 < bot + 4 && ob.y1 > top - 4);
      // …and only the boxes that cover THIS line's x-height (the row 4 px
      // above its baseline): lineObjects reaches 4 rows past the band, and a
      // band's own descender rows touch the next line's bar, so a bar from
      // the neighbouring line was listed here too and the split rule cut
      // "30 Nov" into "3 0 Nov" wherever it started between two pens.
      // Unread bands (no baseline) keep every box overlapping their rows.
      const lineBoxes = (obs, yb) => obs.filter(ob => ob.type === 'box' &&
        (yb == null ? ob.y0 < bot && ob.y1 > top : ob.y0 <= yb - 4 && ob.y1 > yb - 4))
        .map(ob => [ob.x0 - 2, ob.x1 + 2]);
      // fast path (mirrors the app): most documents use ONE (font, y-phase)
      // throughout — try the previous band's winner first and accept it when
      // its probe fully reads; fall back to the full sweep otherwise
      let pick = work[wi].pick;          // pre-pinned by a band split below
      // cross-page layout hint: repeating documents lay page n out on page
      // n−1's BASELINE grid (band tops/bottoms shift with ascender/descender
      // content, baselines don't), so earlier pages' picks whose baseline
      // falls in this band's range are each tried as a single probe.
      // Accepted only when the probe fully reads — a stale hint costs one
      // probe and certification never rests on the assumption (a cached
      // measurement, not a layout constant: every acceptance is still
      // byte-proven on THIS page).
      if (carry?.picks)
        for (const [yb, hint] of carry.picks) {
          if (pick) break;
          // non-below hints must be bottom-anchored like the probe sweeps
          // (yb > bot − maxDesc): a mid-band hint would pin a line in the
          // MIDDLE of a stacked band and orphan everything below it
          if (hint.below ? (yb <= bot || yb > bot + hint.set.maxAsc)
                         : (yb <= top || yb > bot || yb < bot - hint.set.maxDesc)) continue;
          const probe = scanLine(page, mask, hint.set, hint.phy, yb,
            Math.max(0, xp - 2), Math.min(page.w, Math.max(0, xp - 2) + 160), 4, 0, tol, quant, null, top, explained, clampBot, scanOpts);
          if (probe.glyphs.length >= 3 && probe.fails.length === 0)
            pick = { set: hint.set, phy: hint.phy, yb, below: hint.below,
              score: probe.glyphs.reduce((s, g) => s + g.exact, 0) };
        }
      const tagPick = (t) => { if (pick && !pick.sweep) pick.sweep = t; };
      if (!pick && last) {
        for (let yb = bot; yb >= bot - last.set.maxDesc && yb > top && !pick; yb--) {
          const probe = scanLine(page, mask, last.set, last.phy, yb,
            Math.max(0, xp - 2), Math.min(page.w, Math.max(0, xp - 2) + 160), 4, 0, tol, quant, null, top, explained, clampBot, scanOpts);
          if (probe.glyphs.length >= 3 && probe.fails.length === 0)
            pick = { set: last.set, phy: last.phy, yb,
              score: probe.glyphs.reduce((s, g) => s + g.exact, 0) };
        }
      }
      tagPick('hint/last');
      if (PROF) profTag = 'primary';
      // pin (set, phy, baseline): try candidates, keep best probe score
      // baseline = last ink row + 1 on descender-free lines, up to maxDesc higher
      // otherwise — try the whole range (and every set × y-phase)
      if (!pick)
      for (const set of sets)
        for (const phy of set.byPhy.keys())
          for (let yb = bot; yb >= bot - set.maxDesc && yb > top; yb--) {
            const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
            if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
          }
      // non-glyph ink BELOW the text (an unmasked box-corner fringe, a stray
      // remnant row) stretches the band bottom past baseline+maxDesc and the
      // sweep above never reaches the true baseline (P2 y416 "Jean Luc
      // Brunel" between redactions). Second chance, deeper floor — only
      // bands the primary sweep failed pay for it, so existing picks are
      // untouched.
      tagPick('primary');
      if (PROF) profTag = 'floor';
      if (!pick)
        for (const set of sets)
          for (const phy of set.byPhy.keys())
            for (let yb = bot - set.maxDesc - 1; yb >= bot - set.maxDesc - 3 && yb > top; yb--) {
              const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
            }
      // glyphs whose ink sits entirely above the baseline (a row of '-' or '*':
      // separators, dividers) put the true baseline BELOW the band bottom —
      // outside the range above. Only failed bands pay for the second sweep.
      // Two kinds of band need it: one too short to hold a text line (< 9
      // rows: a '-' row is 2, '=' 3, '*' 5, a '>' quote line 7; x-height plus
      // an ascender is 9 at 12 px), and one whose baseline rows lie under an
      // object's mask — underlined text, text on a rule — so the band ends
      // above its true baseline (nimbusrom lost a 23-glyph line when this
      // case was not kept). Every other unread band is text no set reads,
      // and there the sweep was half of all probe time (EFTA00009865 p1:
      // 3.4 of 6.4 s) for nothing.
      tagPick('floor');
      // A ROW OF UNDERSCORES is a band all below its baseline, where no probe above looks (`>>> ______`, a line to sign on)
      if (!pick && bot - top <= 2 && x1 - x0 >= 24) {
        for (const set of sets) if (set.byPhy.get(0)?.some(g => g.ch === '_')) for (const phy of set.byPhy.keys()) for (let yb = top; yb >= bot - set.maxDesc && yb > 0; yb--) {
          const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
          if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score, flat: true };
        }
      }
      if (PROF) profTag = 'below';
      // …and the UPPER segment of a split band (work[wi].clamp), whose bottom
      // is the lower line's window top and may cut through the upper line's
      // baseline: nimbusrom p1 "U.S. Department of Justice" at y131 sits in a
      // segment ending at 129, beside the seal — lost without this.
      // (rules only: a redaction BOX starting under a band belongs to the next line)
      const objBelow = bot - top >= 9 && objects.some(ob => ob.type === 'rule' && ob.y0 >= bot - 1 && ob.y0 <= bot + 4 && ob.x1 > x0 && ob.x0 < x1);
      if (HAS_ENV && process.env.BR_PICK && !pick) console.error(`  below-sweep band ${top}-${bot}: short=${bot - top < 9} objBelow=${objBelow} clamp=${!!work[wi].clamp}`);
      if (!pick && (bot - top < 9 || objBelow || work[wi].clamp))
        for (const set of sets)
          for (const phy of set.byPhy.keys())
            for (let yb = bot + 1; yb <= bot + set.maxAsc && yb <= page.h; yb++) {
              const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score, below: true };
            }
      // ---- PACKED LINES ----
      // Printed-MIME dumps set ~12px pitch with 10-12px of ink, so consecutive
      // lines abut and a whole PARAGRAPH lands in one ink band (EFTA00521182
      // p12 band [55,89) holds three lines, baselines 64/76/88). Such a band
      // is handled by the stacked split further down — but only once SOME
      // baseline in it pins, and every sweep above aims its 160px probe window
      // at xp, the densest ink cluster of the WHOLE band. On a one-line band
      // that is the line's own text; on a stacked band it is whichever stacked
      // line has the most ink, while the sweeps are trying to pin the line at
      // the band BOTTOM. When the two differ the probe reads blank page and
      // scores 0 at EVERY baseline, and 3+ text lines are reported as one □.
      // (Measured on p12: probe at xp=37 scores 0 for the whole sweep range;
      // at the bottom line's own anchor 215 the true baseline 88 scores 102.)
      // Both passes below are guarded to bands taller than one scan window
      // (maxAsc+maxDesc), which provably hold more than one line — no
      // single-line band can reach either, which is what keeps the gate docs
      // byte-identical.
      //
      // anchor for ONE candidate baseline, measured over that baseline's own
      // scan-window rows (clipped to the band) instead of the whole band
      const winAnchor = (yb, set) => {
        const ci = new Uint8Array(page.w);
        for (let y = Math.max(top, yb - set.maxAsc); y < Math.min(bot, yb + set.maxDesc); y++) {
          const off = y * page.w;
          for (let x = x0; x <= x1; x++)
            if (page.gray[off + x] < 255 && !mask[off + x]) ci[x] = 1;
        }
        return denseStart(ci, x0, x1);
      };
      // one anchored sweep over yb ∈ [yLo, yHi] (see the guard above)
      const packedSweep = (yLo, yHi, skipXp) => {
        for (const set of sets) {
          if (bot - top <= set.maxAsc + set.maxDesc) continue;
          for (let yb = Math.min(yHi, bot); yb >= yLo && yb > top; yb--) {
            const xa = winAnchor(yb, set);
            if (xa < 0 || (skipXp && xa === xp)) continue;   // identical to a sweep above
            for (const phy of set.byPhy.keys()) {
              const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xa - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
            }
          }
        }
      };
      // pass 1 — the bottom line, re-anchored. Keeps the engine's bottom-first
      // peel order: pin the last line, split it off, let the rows above
      // re-enter this loop as a band of their own.
      tagPick('below');
      if (PROF) profTag = 'packed';
      if (!pick) packedSweep(bot - Math.max(...sets.map(s => s.maxDesc)), bot, true);
      // pass 2 — ANY line in the band. The bottom line of a packed band can be
      // unpinnable for a second reason: at ~12px pitch the line ABOVE it
      // overlaps its scan window (window height maxAsc+maxDesc = 15 > pitch;
      // at the normal 18px pitch the two never touch), so that line's
      // descenders sit inside this scan as ink nothing explains — and being
      // ABOVE, it has not been read into `explained` yet, because the peel
      // runs bottom-first. Pinning whichever line in the band CAN be proven
      // breaks the deadlock: the existing above/below splits queue its
      // neighbours as bands of their own, and by the time they are scanned its
      // ink is explained and the overlap rows are settled evidence.
      if (!pick) packedSweep(top + 1, bot - Math.max(...sets.map(s => s.maxDesc)) - 1, false);
      tagPick('packed');
      // CAPITALS ON THE CAP LINE, at the probe (see the re-scan after the
      // pick): a line that OPENS with a run of them ("7TTTTBAy…") has its
      // first glyphs under that false rule's ±2-row mask, no probe can pin
      // it, and the whole line was an unread band (EFTA01150379: 9 lines,
      // 513 bytes of one attachment). Last chance for such a band: probe
      // again with the rules in its top rows unmasked, and keep the pick only
      // if every one of them then lies on the picked line's cap line.
      if (!pick) {
        const topRules = lineObjects.filter(ob => ob.type === 'rule' && !isBoxSlice(ob) && ob.y0 <= top + 2 && ob.y1 >= top);
        if (topRules.length) {
          const m2 = unmaskRules(mask, topRules, page);
          const o2 = { ...scanOpts, rules: scanOpts.rules.filter(r => !topRules.includes(r)) };
          let p2 = null;
          for (const set of sets)
            for (const phy of set.byPhy.keys())
              for (let yb = bot; yb >= bot - set.maxDesc && yb > top; yb--) {
                const score = probeBaseline(page, m2, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, o2);
                if (score > 0 && (!p2 || score > p2.score)) p2 = { set, phy, yb, score };
              }
          if (p2 && topRules.every(ob => onCapLine(ob, p2.set, p2.phy, p2.yb))) pick = p2;
        }
      }
      tagPick('capline');
      // opts.propose (a row of another pen): a loose probe finds the line, settleLine
      // proves it or leaves the row unread
      let loose = false;
      if (!pick && !tol && opts?.propose && page.converted && pagePalette(page)) {
        const o2 = { ...scanOpts, floodCache: new Map() };
        for (const t of [2]) {
          for (const set of sets) for (const phy of set.byPhy.keys()) for (let yb = bot; yb >= bot - set.maxDesc && yb > top; yb--) {
            const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), t, quant, top, explained, clampBot, o2);
            if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
          }
        }
        loose = !!pick;
      }
      tagPick('loose');
      if (pick && HAS_ENV && process.env.BR_PICK) console.error(`  pick y${pick.yb} ${pick.set.name} via ${pick.sweep} band ${top}-${bot}${work[wi].clamp ? ' (split upper)' : ''}`);
      if (pick && !loose) last = { set: pick.set, phy: pick.phy };
      const pushUnread = () => {
        // a band whose every ink pixel sits inside box halos is redaction
        // spill (ascender tips above a box top), not an unread text line
        let fragOnly = halos.length > 0 && x1 >= x0;
        let inkN = 0, runMax = 0, iy0 = bot, iy1 = top;
        for (let y = top; y < bot; y++) {
          const off = y * page.w;
          let run = 0;
          for (let x = x0; x <= x1; x++) {
            if (page.gray[off + x] < 255 && !mask[off + x]) {
              inkN++;
              if (y < iy0) iy0 = y; if (y > iy1) iy1 = y;
              if (++run > runMax) runMax = run;
              if (fragOnly &&
                  !halos.some(h => x >= h[0] && x < h[1] && y >= h[2] && y < h[3])) fragOnly = false;
            } else run = 0;
          }
        }
        // graphic residue too sparse for the dust mask's swarm rule (a couple
        // of 1-2px specks stranded in an otherwise empty band — whitened
        // emblem leftovers): a handful of short-run pixels SPARSE over the
        // band's ink bbox is noise, not a □. Density keeps honest failures
        // honest — a compact unreadable blob fills its bbox and stays a □.
        const dustOnly = inkN > 0 && inkN <= 12 && runMax <= 4 &&
          (inkN <= 2 || (x1 - x0 + 1) * (iy1 - iy0 + 1) >= 20 * inkN);
        if (dustOnly) return;                    // not content: emit nothing
        let colN = 0;
        if (page.converted && inkN)
          for (let y = top; y < bot; y++) { const off = y * page.w;
            for (let x = x0; x <= x1; x++) if (page.gray[off + x] < 255 && !mask[off + x] && page.converted[off + x]) colN++; }
        lines.push({ top, bot, baseline: null, glyphs: [],
          fails: fragOnly || x1 < x0 ? [] : [x0], fragOnly, colour: colN * 2 >= inkN,
          residual: 0, boxes: lineBoxes(lineObjects, null), objects: lineObjects, set: null });
      };
      if (!pick) { pushUnread(); continue; }
      // stacked band: fresh ink remains ABOVE this line's scan window — that
      // is another text line the window can never reach. Split: queue
      // [top, window-top) as its own band first, then this line (its pick is
      // kept). The re-queued lower item has top == window-top, so a band
      // splits each level at most once even when the upper segment fails.
      {
        const winTop = pick.yb - pick.set.maxAsc;
        if (winTop > top) {
          let stacked = false;
          for (let y = top; y < winTop && !stacked; y++) {
            const off = y * page.w;
            for (let x = 0; x < page.w; x++)
              if (page.gray[off + x] < 255 && !mask[off + x] && !explained[off + x]) { stacked = true; break; }
          }
          if (stacked) {
            work.splice(wi, 1, { top, bot: winTop, pick: null, clamp: true }, { top: winTop, bot, pick });
            wi--;
            continue;
          }
        }
        // symmetric guard BELOW the window: should a pick ever land mid-band
        // (a stale hint, a future pick source), the rows below yb + maxDesc
        // are later lines' — queue them after this one, never drop them
        const winBot = pick.yb + pick.set.maxDesc;
        if (winBot < bot) {
          let below = false;
          for (let y = winBot; y < bot && !below; y++) {
            const off = y * page.w;
            for (let x = 0; x < page.w; x++)
              if (page.gray[off + x] < 255 && !mask[off + x] && !explained[off + x]) { below = true; break; }
          }
          if (below) {
            work.splice(wi, 1, { top, bot: winBot, pick }, { top: winBot, bot, pick: null });
            wi--;
            continue;
          }
        }
      }
      // Where the ink of a line ends at a bar the window goes on under it, by the
      // width of a letter: a `p` with its stem in sight did not fit into it, and was
      // no candidate (EFTA00393815). As far as there is white paper above and below.
      let xl = Math.max(0, x0 - 2), xr = Math.min(page.w, x1 + 4);
      if (halos.length) {
        const wT = Math.max(0, pick.yb - pick.set.maxAsc), wB = Math.min(page.h, pick.yb + pick.set.maxDesc);
        const under = x => { let bar = false; for (let y = wT; y < wB; y++) { const i = y * page.w + x; if (mask[i] === 2) bar = true; else if (page.gray[i] !== 255 && !mask[i]) return false; } return bar; };
        for (let n = 0; n < 24 && xr < page.w && under(xr); n++) xr++;
        for (let n = 0; n < 24 && xl > 0 && under(xl - 1); n++) xl--;
      }
      let L = scanLine(page, mask, pick.set, pick.phy, pick.yb,
        xl, xr, Infinity, Infinity, tol, quant, halos, top, explained, clampBot, scanOpts);
      // CAPITALS SIDE BY SIDE ARE NOT A RULE. The flat tops of T, E, F, Z,
      // 5 and 7 standing next to each other ("+7Tf7TFR" in a line of base64)
      // join into one 40-px dark run on the CAP LINE, and detectObjects
      // calls it a rule: its rows ±2 became don't-care, and the strike-
      // through test below then voided the span — eight characters gone with
      // no □ to say so (EFTA01150379: 232 of its base64 lines). A rule lying
      // exactly on the rows where this set's capitals draw their tops is
      // read again AS INK: the line is re-scanned with that rule unmasked,
      // and the re-scan stands only if it explains at least as much — it is
      // then certified on the bar's rows too, which the masked scan was not.
      // A real rule there (a border the text touches) leaves its ink
      // unexplained in the re-scan, which loses, and nothing changes.
      const capRules = lineObjects.filter(ob => ob.type === 'rule' && !isBoxSlice(ob) && onCapLine(ob, pick.set, pick.phy, pick.yb));
      if (capRules.length) {
        const m2 = unmaskRules(mask, capRules, page);
        const L2 = scanLine(page, m2, pick.set, pick.phy, pick.yb,
          xl, xr, Infinity, Infinity, tol, quant, halos, top, explained, clampBot,
          { ...scanOpts, rules: scanOpts.rules.filter(r => !capRules.includes(r)) });
        if (L2.glyphs.length && L2.fails.length <= L.fails.length && L2.glyphs.length >= L.glyphs.length) {
          L = L2;
          for (const ob of capRules) lineObjects.splice(lineObjects.indexOf(ob), 1);
        }
      }
      // a "line" that read NOTHING has no certified baseline — it is an unread
      // band (a dot-only band above a real line probes into that line's glyphs
      // through the +20px window, picks a shifted-but-equivalent baseline, then
      // reads zero glyphs in its own narrow span; the explained-by-below filter
      // must get the chance to drop it once the real line reads the ink).
      const rescan = (pg, t) => scanLine(pg, mask, pick.set, pick.phy, pick.yb, L.xFrom, L.xTo, Infinity, Infinity, t, quant, halos, top, explained, clampBot, scanOpts);
      if (loose) {
        const seen = rescan(page, 2), got = seen.glyphs.length ? settleLine(page, mask, explained, seen, pick.set, pick.phy, pick.yb, top, clampBot ?? page.h, quant, rescan, true) : null;
        if (!got) { pushUnread(); continue; }
        L = got;
      }
      if (!L.glyphs.length || (pick.flat && L.glyphs.some(g => g.ch !== '_'))) { pushUnread(); continue; }
      if (!loose && !tol && (L.fails.length || L.residual)) {
        const strict = settleLine(page, mask, explained, L, pick.set, pick.phy, pick.yb, top, clampBot ?? page.h, quant, rescan);
        const bare = strict ?? L;
        L = (opts?.propose && page.converted && (bare.fails.length || bare.residual)
          ? settleLine(page, mask, explained, L, pick.set, pick.phy, pick.yb, top, clampBot ?? page.h, quant, rescan, true) : null) ?? bare;
      }
      // A BELOW-band pick whose explained ink lies mostly BELOW the band is
      // the same phantom wearing glyphs: an 'i'-dot band pins the line below
      // through the window and reads that line's 'i'. Real below-band picks
      // ('-'/'*' separator rows, a lone '>' quote line — glyphs entirely above
      // their baseline) explain ink INSIDE their band.
      if (pick.below) {
        let inBand = 0, below = 0;
        const lw = L.xTo - L.xFrom;
        for (let y = L.y0; y < L.y1; y++)
          for (let x = L.xFrom; x < L.xTo; x++) {
            const v = L.canvas[(y - L.y0) * lw + (x - L.xFrom)];
            if (v < 255 && ACC.ok(y * page.w + x, v, 0) && !mask[y * page.w + x])
              (y < bot ? inBand++ : below++);
          }
        if (below > inBand) { pushUnread(); continue; }
      }
      recordExplained(L);
      L.top = top; L.bot = bot; L.baseline = pick.yb; L.phy = pick.phy; L.set = pick.set;
      // a union pool has no per-band font identity — recover it per LINE by
      // majority vote over the byte-certified glyphs' source sets (a Times
      // heading in a Courier email must not display as the union's first name)
      {
        const votes = new Map();
        for (const g of L.glyphs) if (g.src) votes.set(g.src, (votes.get(g.src) ?? 0) + 1);
        L.font = votes.size
          ? [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]
          : pick.set.name;
      }
      L.boxes = lineBoxes(lineObjects, pick.yb);
      L.objects = lineObjects;
      // strike-through: a rule crossing the line's x-height voids the struck
      // span — text under the bar is deliberately not transcribed, so glyph
      // fragments and □s inside it are noise, not content (underlines sit
      // below the baseline and don't match)
      // It has to run THROUGH ink, some column of it dark above and below. A table
      // border under the dates of the next column (their baseline 9 rows higher)
      // struck them out, and the row lost `12/19/2013 $0 $21,150` without a □
      // (EFTA00173953 p25).
      // And it is ONE stroke: its own byte is the lightest in its row, wherever no
      // letter crosses it. The tops of bold or narrow letters join to a dark run of
      // 40 px too, but with the lighter seams between them (at most 15 % of the
      // row at its light end, a drawn line 43 % and more: 57 such rules in 32
      // documents); a word went that way with not a □ (EFTA01252255).
      const drawn = ob => {
        for (let y = ob.y0; y < ob.y1; y++) {
          const v = page.gray.slice(y * page.w + ob.x0, y * page.w + ob.x1).sort(), light = v[Math.floor(0.95 * (v.length - 1))];
          if (v.filter(g => Math.abs(g - light) <= 8).length >= 0.3 * v.length) return true;
        }
        return false;
      };
      const through = ob => {
        if (!drawn(ob)) return false;
        if (ob.y0 < 2 || ob.y1 + 1 >= page.h) return true;
        let open = false;
        for (let x = ob.x0; x < ob.x1; x++) {
          const a = (ob.y0 - 2) * page.w + x, b = (ob.y1 + 1) * page.w + x;
          if (mask[a] === 1 || mask[a] === 2 || mask[b] === 1 || mask[b] === 2) continue;   // another object's cell says nothing
          open = true;
          if (page.gray[a] < 255 && page.gray[b] < 255) return true;
        }
        return !open;
      };
      // It runs at 0.19 to 0.44 em over the baseline on the pages that have one. Ten rows, the window before, is a whole em
      // of small print and reaches the underline or the frame of the row above (`View t`, a line `Bob Hoover. 93 (famous
      // pilot)` certified empty)
      const strikes = lineObjects.filter(ob => ob.type === 'rule' && ob.x1 - ob.x0 >= 5 &&
        ob.y0 >= pick.yb - Math.min(10, Math.round(pick.set.sizePx / 2)) && ob.y1 <= pick.yb - 2 &&
        // a thin top/bottom edge segment of a redaction box is not a strike
        !objects.some(b => b.type === 'box' && ob.y1 >= b.y0 - 2 && ob.y0 <= b.y1 + 2 &&
          Math.min(ob.x1, b.x1) > Math.max(ob.x0, b.x0)) && through(ob));
      if (strikes.length) {
        // (a letter is struck where the stroke covers more than half of it: a `)` that ends where it begins is not)
        const had = L.glyphs.length + L.fails.length;
        L.glyphs = L.glyphs.filter(g => !strikes.some(sb => Math.min(g.pen + g.adv, sb.x1) - Math.max(g.pen, sb.x0) > g.adv / 2));
        L.fails = L.fails.filter(c => !strikes.some(sb => c >= sb.x0 - 4 && c < sb.x1 + 4));
        L.struck = strikes.map(sb => [sb.x0, sb.x1]);
        if (L.glyphs.length + L.fails.length < had) L.residual++;      // text that is there and not transcribed: no certificate
      }
      L.clean = L.fails.length === 0 && L.residual === 0;
      // remember this baseline's certified pick for the next page's hint
      if (carry) (carry.picks ??= new Map()).set(pick.yb, { set: pick.set, phy: pick.phy, below: pick.below });
      lines.push(L);
      // ---- SIDE-BY-SIDE BASELINES (table cells) ----
      // A table row is one ink band, but its cells sit on their own
      // baselines: a two-line cell beside a vertically centred date
      // (EFTA00173953 p20–26: ~900 □ in one memo). The band's pick reads
      // whichever cell the probe anchor fell in and the rest of the row fails
      // at THAT baseline, though every set in the pool reads it at its own.
      // Each WIDE run of fails (two or more, or ≥ 14 px) is re-probed on its
      // own x-window over the baselines its ink rows allow (bottom ink row +
      // 1, up to maxDesc higher), every set and phase, and read as a line of
      // its own when a probe reads and the scan over the run leaves fewer □
      // than the run had. A run nothing reads keeps its □ and costs a few
      // probes. One blot touching a redaction halo is no cell; more of them can be:
      // `███> Gia ███` beside a label on another row (EFTA01219078).
      // ONE glyph is not a cell — measured, not assumed: letting a lone
      // glyph-sized fail qualify read the memo's count columns (p24 49 □ →
      // 17) and cost the 300-document A/B two documents twice over (with
      // and without the ±2-row guard below): a bold-only rung of the app's
      // ladder, its side lines gone again, still won pages it used to lose,
      // "From: Cashkim Bussue <" coming back as "From:" + 3 □. The ladder's
      // rung choice, not the reader, is what that needs (NEXT-bulk.md).
      if (L.fails.length && L.failPix) {
        // the □s side by side, as runs. A run can hold two rows, `12` over the tops of `10:00:00` (EFTA00780620 p2): read
        // whole it is no line then, so its rows are tried one by one, cut where a row of pixels is blank
        const deadOf = c => L.failPix.get(c) ?? [], boxOf = px => { let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1; for (const k of px) { const x = k >> 16, y = k & 0xffff; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return { x0, x1, y0, y1 }; };
        const runs = [], within = (k, r) => (k >> 16) >= r.x0 && (k >> 16) <= r.x1 && (k & 0xffff) >= r.y0 && (k & 0xffff) <= r.y1;
        for (const c of L.fails) {
          if (!deadOf(c).length) continue;
          const b = boxOf(deadOf(c)), r = runs[runs.length - 1];
          if (r && b.x0 <= r.x1 + 12) { r.x1 = Math.max(r.x1, b.x1); r.y0 = Math.min(r.y0, b.y0); r.y1 = Math.max(r.y1, b.y1); r.cols.push(c); }
          else runs.push({ ...b, cols: [c] });
        }
        const rowsOf = (r, least) => {
          const px = r.cols.filter(c => L.fails.includes(c)).flatMap(deadOf), ys = new Set(px.map(k => k & 0xffff)), out = [];
          for (let y = r.y0, from = r.y0; y <= r.y1 + 1; y++) if (!ys.has(y)) { if (from < y) out.push({ ...boxOf(px.filter(k => (k & 0xffff) >= from && (k & 0xffff) < y)), cols: r.cols }); from = y + 1; }
          return out.length >= least ? out : [];
        };
        const cell = r => {
          r.n = r.cols.filter(c => L.fails.includes(c) && deadOf(c).some(k => within(k, r))).length;
          if (r.n < 2 && r.x1 - r.x0 + 1 < 14) return false;
          if (r.n < 2 && halos.some(hl => r.x1 >= hl[0] && r.x0 < hl[1] && r.y1 >= hl[2] && r.y0 < hl[3])) return false;
          // a cell stands beside the line's own glyphs, never among them: a
          // run inside the read text (a missing dot, an underline sliver, the
          // regular words of a line a BOLD-only rung read the label of) is
          // that line's, and re-reading it at the same baseline — or one
          // row off, which is what another set's y-phase convention is —
          // with another set would split the line into fragments: on the
          // app's ladder a wrong-set rung then looked better than the union
          // rung that read the whole line, and "To: Epstein Jeffrey <…>"
          // came back as three lines missing "effrey" (EFTA00961975,
          // 300-document A/B, twice: at the same baseline, then at yb − 1).
          // A cell on its own baseline is rows away (p24: 8, p26: 9).
          if (L.glyphs.some(g => g.pen + g.adv > r.x0 - 4 && g.pen < r.x1 + 4)) return false;
          let side = null;
          const pxFrom = Math.max(0, r.x0 - 2), pxTo = Math.min(page.w, r.x1 + 20);
          for (const set of sets)
            for (const phy of set.byPhy.keys())
              for (let yb = r.y1 + 1; yb >= r.y1 + 1 - set.maxDesc && yb > top; yb--) {
                if (Math.abs(yb - pick.yb) <= 2) continue;  // the line's own baseline is not a cell's — nor is it ±2: sets and y-phases differ by a row
                const score = probeBaseline(page, mask, set, phy, yb, pxFrom, pxTo, tol, quant, top, explained, clampBot, scanOpts);
                if (score > 0 && (!side || score > side.score)) side = { set, phy, yb, score };
              }
          // A filled form can put the value just one or two rows away
          // from the printed label. Only try the page's verified pool,
          // after the ordinary cell search failed. A rule below the value
          // can mask its bottom row, so search relative to the label.
          if (!side && opts?.formFields && !tol && r.n >= 2) {
            const { set, phy } = pick;
            for (const delta of [-2, -1, 1, 2]) {
              const yb = pick.yb + delta;
              if (yb <= top || yb >= page.h) continue;
              const score = probeBaseline(page, mask, set, phy, yb, pxFrom, pxTo, tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!side || score > side.score)) side = { set, phy, yb, score, field: true };
            }
          }
          if (!side) return false;
          const L2 = scanLine(page, mask, side.set, side.phy, side.yb,
            pxFrom, Math.min(page.w, r.x1 + 4), Infinity, Infinity, tol, quant, halos, top, explained, clampBot, scanOpts);
          // the run's □s are now the side line's to report: its glyphs are
          // byte-certified at its own baseline and its fails are honest there
          // ("10/23/014" with one □ where the row read nothing) — accepted
          // when it leaves fewer □ than the run had, and the run's fails
          // leave the line so nothing is counted twice
          // (one □ can stand for a whole cell: four letters to a □ are a reading too, `SA    estern`)
          if (!L2.glyphs.length || (L2.fails.length >= r.n && L2.fails.length * 4 > L2.glyphs.length)) return false;
          if (side.field) {
            // A complete value in its own font, never a partial read of
            // a stray fragment from the label or a phase of the same face.
            const src = L2.glyphs[0].src;
            if (!src || src === L.font || L2.glyphs.length < 3 || L2.fails.length || L2.residual ||
                !L2.glyphs.every(g => g.src === src)) return false;
          }
          recordExplained(L2);
          // Only the rows the cell's line has judged are handed over, there it accounts for every pixel. `US` took the row
          // above it along, `Brooklyn, New York 11238`, which it had never looked at (EFTA00772670)
          for (const c of r.cols) if (L.fails.includes(c)) {
            const left = deadOf(c).filter(k => { const y = k & 0xffff;
              return y >= top && y < bot && (y < L2.judged[0] || y >= L2.judged[1] || !within(k, r)) && !explained[y * page.w + (k >> 16)]; });      // (beyond the band it is the next one's)
            if (left.length) L.failPix.set(c, left); else L.fails = L.fails.filter(q => q !== c);
          }
          L.clean = L.fails.length === 0 && L.residual === 0;
          L2.top = top; L2.bot = bot; L2.baseline = side.yb; L2.phy = side.phy; L2.set = side.set;
          {
            const votes = new Map();
            for (const g of L2.glyphs) if (g.src) votes.set(g.src, (votes.get(g.src) ?? 0) + 1);
            L2.font = votes.size ? [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0] : side.set.name;
          }
          L2.boxes = lineBoxes(lineObjects, side.yb);
          L2.objects = lineObjects;
          L2.clean = L2.fails.length === 0 && L2.residual === 0;
          L2.side = true;
          if (HAS_ENV && process.env.BR_PICK) console.error(`  side line y${side.yb} ${side.set.name} x${r.x0}-${r.x1} in band ${top}-${bot} (line y${pick.yb}): ${L2.glyphs.map(g => g.ch).join('')}`);
          if (L2.baseline < L.baseline - 2) lines.splice(lines.indexOf(L), 0, L2); else lines.push(L2);      // (from top to bottom)
          return true;
        };
        for (const r of runs) rowsOf(r, cell(r) ? 1 : 2).forEach(cell);
      }
    }
    if (carry) carry.last = last;
    if (PROF) { console.error(`  probes ${PROF.n}, ${PROF.ms} ms: ${Object.entries(PROF.by).map(([k, v]) => k + ' ' + v + 'ms').join(', ')}`); PROF.n = 0; PROF.ms = 0; PROF.by = {}; }
    // retro-check recorded fails: a fail whose every dead pixel was explained
    // by ANOTHER line (a neighbour line's ascender tip or descender tail
    // row-glued into this band) is not unread text — retract it. Own absorbed
    // pixels never enter `explained`, so the check cannot self-satisfy.
    // …nor is it said twice: what another line has as its □ stays there. The lines with
    // the fewest □ are asked first, and what one gives up the other keeps.
    const said = new Map(), unread = lines.filter(L => L.set && L.fails.length && L.failPix).sort((a, b) => a.fails.length - b.fails.length);
    for (const L of unread) for (const c of L.fails) for (const k of new Set(L.failPix.get(c))) said.set(k, (said.get(k) ?? 0) + 1);
    for (const L of unread) {
      const keep = L.fails.filter(c => {
        const dead = L.failPix.get(c);
        if (!dead || !dead.length || dead.some(k => !explained[(k & 0xffff) * page.w + (k >> 16)] && !mask[(k & 0xffff) * page.w + (k >> 16)] && said.get(k) < 2)) return true;
        for (const k of new Set(dead)) said.set(k, said.get(k) - 1);
        return false;
      });
      if (keep.length !== L.fails.length) {
        L.fails = keep;
        L.clean = L.fails.length === 0 && L.residual === 0;
      }
    }
    // an unread band may be explained by a line BELOW it (an 'i' dot separated
    // from its stem by a blank row precedes its own line's band): re-check
    // against the final explained map before calling it a □
    const kept = lines.filter(L => {
      if (L.set) return true;
      for (let y = L.top; y < L.bot; y++) {
        const off = y * page.w;
        for (let x = 0; x < page.w; x++)
          if (page.gray[off + x] < 255 && !mask[off + x] && !explained[off + x]) return true;
      }
      return false;
    });
    // …and a row whose colour was taken off left no band at all. The last word has the account of all ink. (A caller that
    // hands over some of the page's bands only asks for these itself: det.part)
    if (!det.part && !tol) crossed(page, mask, kept, quant);
    return { lines: det.part ? kept : withAccount(page, withWiped(kept, wipedRows(page, det, kept)), objects), objects };
  }

  // ---- colour taken off where no line stands (docs/LAWS.md §9) ----
  // Colour no pen explains is whitened. Beside a line scanLine counts it (page.lost);
  // a whole row of it was gone from the page with nothing said, and the page
  // certified without it: `On Friday, … wrote:` in violet (EFTA00465885, 2026-12-28).
  // Such a row is open, just as one of black ink would be that no font reads: what
  // lies wholly in a bar's halo is the bar's (fragOnly's rule). Nothing is said of
  // what is no text: a stroke two rows high at most and 16 px long, a shape of 30 px
  // and more (page.lost 2) and what stands within its extent, whatever an object covers.
  /** the text-like pieces of colour taken off a page: [{ px, x0, x1, y0, y1, spill: all of it in a bar's halo }], bounds inclusive */
  function wipedPieces(page, det) {
    if (page._wiped && page._wiped.det === det.mask) return page._wiped.pieces;
    const { w, h, lost, whitened } = page, pieces = [], tall = [];
    if (lost && whitened) {
      const seen = new Uint8Array(w * h);
      for (let s = 0; s < w * h; s++) {
        if (!lost[s] || seen[s]) continue;
        const px = [s]; seen[s] = 1;
        let x0 = w, x1 = 0, y0 = h, y1 = 0, covered = 0;
        for (let k = 0; k < px.length; k++) {
          const i = px[k], x = i % w, y = (i - x) / w;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          if (det.mask[i]) covered++;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const j = i + dy * w + dx;
            if (x + dx < 0 || x + dx >= w || j < 0 || j >= w * h || seen[j] || !whitened[j] || page.gray[j] !== 255) continue;
            seen[j] = 1; px.push(j);
          }
        }
        if (lost[s] === 2) { tall.push([x0, x1, y0, y1]); continue; }
        if ((y1 - y0 < 2 && x1 - x0 >= 15) || covered * 2 >= px.length) continue;
        // (one row that comes out of a bar is the end of a hidden link's underline: EFTA00957724)
        const spill = det.objects.some(o => o.type === 'box' && y0 >= o.y0 - 3 && y1 < o.y1 + 3 && (y0 === y1 ? x1 >= o.x0 - 2 && x0 < o.x1 + 2 : x0 >= o.x0 - 2 && x1 < o.x1 + 2));
        pieces.push({ px, x0, x1, y0, y1, spill });
      }
    }
    const out = pieces.filter(p => !tall.some(t => p.x0 >= t[0] - 2 && p.x1 <= t[1] + 2 && p.y0 >= t[2] - 2 && p.y1 <= t[3] + 2));
    page._wiped = { det: det.mask, pieces: out };
    return out;
  }
  /** the open rows wiped colour leaves beside the lines read: unread lines, `wiped` */
  function wipedRows(page, det, lines) {
    const rows = [], pieces = page.lost ? wipedPieces(page, det) : [], has = new Set();
    // (what the letters of a line cover it has, the tail of a `g` under its baseline too: a line of the second look got its wiped ink back)
    if (pieces.length) for (const L of lines) if (L.set) for (const q of L.glyphs) { const g = rasterOf(L.set, L.phy, q); if (g) for (let k = 0; k < g.inkC.length; k++) has.add((L.baseline + g.dy + g.inkR[k]) * page.w + Math.floor(q.pen) + g.dx + g.inkC[k]); }
    for (const p of pieces) {
      if (p.px.every(i => has.has(i))) continue;
      // on a line's own rows and near its letters scanLine has counted it; an unread row says it is open
      if (lines.some(L => (L.set && L.glyphs.length ? p.y1 >= L.baseline - 10 && p.y0 < L.baseline && p.x1 >= L.glyphs[0].pen - 30 && p.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 30
        : !L.fragOnly && p.y1 >= L.top && p.y0 < L.bot))) continue;
      if (p.spill) continue;
      const on = rows.find(r => p.y0 <= r.bot && p.y1 >= r.top - 1);      // (the crumbs of a picture are not a row for each row of pixels)
      if (on) { on.top = Math.min(on.top, p.y0); on.bot = Math.max(on.bot, p.y1 + 1); on.x0 = Math.min(on.x0, p.x0); }
      else rows.push({ top: p.y0, bot: p.y1 + 1, x0: p.x0 });
    }
    return rows.map(({ top, bot, x0 }) => ({ top, bot, baseline: null, glyphs: [], fails: [x0], fragOnly: false, colour: true, wiped: true,
      residual: 0, boxes: det.objects.filter(o => o.type === 'box' && o.y0 < bot && o.y1 > top).map(o => [o.x0 - 2, o.x1 + 2]), objects: [], set: null }));
  }
  /** lines with these rows among them, each before the first line that starts below it */
  function withWiped(lines, rows) {
    if (!rows.length) return lines;
    const out = [...lines];
    for (const r of rows) { const at = out.findIndex(L => (L.top ?? 0) >= r.bot); out.splice(at < 0 ? out.length : at, 0, r); }
    return out;
  }

  /**
   * TYPED SIGNS THAT JOIN, `__________` or `————`. Where one ends and the next begins the stroke has a seam, all of them one advance
   * apart: 8 px in Times 16, 8.9 in Arial. A seam can be two levels deep. A drawn line has one byte from end to end, or changes
   * anywhere, not at one even step. → the part of the run [a, b) of row y that is typed, or null: what is longer than a seam cuts
   * it (the foot of a `/`, a thicker line that goes on), and the longest part is judged. `not`: cells without a say, a letter's or a bar's.
   * `cut`: a bar cuts one end of it, so the last sign need not be whole, and 16 px are enough
   */
  function typedStroke(v, w, y, a, b, not, cut = false) {
    const off = y * w, says = x => !(not && not(off + x)), count = new Map(); let m = -1, most = 0, n = 0;
    for (let x = a + 1; x < b - 1; x++) if (says(x)) { const c = (count.get(v[off + x]) ?? 0) + 1; n++; count.set(v[off + x], c); if (c > most) { most = c; m = v[off + x]; } }
    if (count.size < 2 || most < 0.6 * n) return null;
    const seam = x => says(x) && Math.abs(v[off + x] - m) >= 2; let part = null, from = a, at = [];
    const ends = (to, next) => { if (!part || to - from > part.b - part.a) part = { a: from, b: to, at }; from = next; at = []; };
    for (let x = a + 1; x < b - 1; x++) if (seam(x)) { const e = x; while (x < b - 1 && seam(x)) x++; if (x - e > 3) ends(e, x); else at.push((e + x - 1) / 2); }
    ends(b, b); ({ a, b, at } = part);
    while (a < b && !says(a)) a++; while (b > a && !says(b - 1)) b--;      // (what a bar hides at an end is no seam that is missing)
    return b - a >= (cut ? 16 : 24) && evenSteps(at, a, b, not && says, cut) ? { a, b } : null;
  }
  /** do these places stand at one even step, a sign's advance of 4 to 16.5 px, from end to end of [a, b)? One in three of those in sight may be missing */
  function evenSteps(at, a, b, says, cut) {
    const N = at.length, d = at.slice(1).map((p, k) => p - at[k]), one = [...d].sort((p, q) => p - q)[(d.length - 1) >> 2];      // (a low one: where each third seam is too faint to see, half the distances are two steps)
    if (N < 2 || one < 4 || one > 16.5) return false;
    // counted from each to the next, or the count is one off at the end of a long row whose advance is no whole number
    // (and across what a bar hides by the mean of the single steps: 33 of them by a step of 7 instead of 7.1 are one off)
    const single = d.filter(g => g < 1.5 * one), mean = single.reduce((p, q) => p + q, 0) / single.length;
    const k = [0]; for (const g of d) k.push(k[k.length - 1] + Math.max(1, Math.round(g / (g > 3 * one ? mean : one))));
    const mk = k.reduce((p, q) => p + q, 0) / N, ma = at.reduce((p, q) => p + q, 0) / N; let sxy = 0, sxx = 0;
    for (let i = 0; i < N; i++) { sxy += (k[i] - mk) * (at[i] - ma); sxx += (k[i] - mk) ** 2; }
    const step = sxy / sxx, shows = (x, e) => { let n = e - x; if (says) for (let i = Math.ceil(x); i < e; i++) if (!says(i)) n--; return n; }, head = shows(a, at[0]), tail = shows(at[N - 1], b); let seen = k[N - 1] + 1;
    if (says) for (let j = 0; j <= k[N - 1]; j++) { const x = ma + (j - mk) * step; if (!k.includes(j) && !(says(Math.floor(x)) && says(Math.ceil(x)))) seen--; }
    if (N < 0.6 * seen || head > 2.5 * step || tail > 2.5 * step || at.some((p, i) => Math.abs(p - ma - (k[i] - mk) * step) > 1.25)) return false;
    // (two of them: three signs, and the ends stand on the same steps; the end a bar cuts stands before its step)
    return N > 2 || (cut ? Math.min(Math.abs(head - step), Math.abs(tail - step)) <= 1.5 && Math.max(head, tail) <= step + 2.5 : Math.abs(head - step) <= 1.5 && Math.abs(tail - step) <= 1.5);
  }

  // ---- rows that run into each other (docs/LAWS.md §18) ----
  /**
   * crossed(page, mask, lines, quant): the letters of certified lines that stand in the ink of another row, changed or doubted in place.
   *
   * A pixel that one line explains is no evidence for the next: scanLine passes over it. So where cells stand 6 to 9 px apart a letter is
   * told from another by what is left of it, and `it` was certified as `ít` with the tail of a `y` above it for the accent, `all` as `ail` with
   * the gap of the `i` under a letter of the row above. The page says more: where two letters cross, its byte is that of both together. So:
   *   where the letters of all rows give every byte of a letter's place, it stands;
   *   where they do not, it is asked which other letters of its font fit: exact on the pixels that are the letter's alone, and nowhere darker
   *   than the page. None: it stands, and the other row is the one that is wrong or open. One with which every byte comes out: that one it is;
   *   else nobody can say which: the letter is `unproven`, the line has it as `ambiguous`, and is open.
   * Rows a line's height apart share no pixel, and nothing is asked.
   */
  function crossed(page, mask, lines, quant) {
    const W = page.w, H = page.h, accept = acceptor(page, quant), q = quant ? v => quant[v] : v => v;
    // A letter at its place: { g: the line's glyph, s: its raster, x, y }; on(p): its ink, page index → index in the raster's lists
    const on = p => { if (!p.on) { p.on = new Map(); for (let k = 0; k < p.s.inkC.length; k++) p.on.set((p.y + p.s.inkR[k]) * W + p.x + p.s.inkC[k], k); } return p.on; };
    // the letters of a line, and the rows and columns that it has ink in, its □ too. An unread row has no letters, and may have ink anywhere
    const reach = new Map(), reachOf = L => {
      let r = reach.get(L); if (r) return r;
      reach.set(L, r = L.set ? { x0: W, x1: 0, y0: H, y1: 0, at: [] } : { x0: 0, x1: W, y0: L.top, y1: L.bot, at: [] });
      const wide = (x0, x1, y0, y1) => { r.x0 = Math.min(r.x0, x0); r.x1 = Math.max(r.x1, x1); r.y0 = Math.min(r.y0, y0); r.y1 = Math.max(r.y1, y1); };
      if (L.set) for (const g of L.glyphs) {
        const s = rasterOf(L.set, L.phy, g); if (!s) continue;
        const x = Math.floor(g.pen) + s.dx, y = L.baseline + s.dy; r.at.push({ g, s, x, y });
        wide(Math.min(x, Math.floor(g.pen)), Math.max(x + s.w, Math.ceil(g.pen + g.adv)), y, y + s.h);
      }
      if (L.set) for (const c of L.fails) for (const k of L.failPix?.get(c) ?? []) wide(k >> 16, (k >> 16) + 1, k & 0xffff, (k & 0xffff) + 1);
      return r;
    };
    // one more letter over a pixel: [byte, shifts so far] (the two laws, as in tryCand)
    const over = (c, { p, k, lin }) => {
      const a = p.s.inkA[k], b = p.s.inkB[k];
      if (!lin) return [(c[0] * (256 - a - (a >> 7))) >> 8, 0];
      const sh = b >= 129 && b !== 255 ? 1 : 0; return [(((c[0] - c[1]) * a) / 255 | 0) + c[1] + sh, c[1] + sh];
    };
    const byteOf = list => list.reduce(over, [255, 0])[0];

    const rows = lines.filter(L => (L.set ? L.glyphs.length : !L.fragOnly));
    // What a letter left behind in its first column (scanLine) is another line's, if that one has read it: rows 13 px apart, where the
    // `F` of the lower one begins under a letter of the upper (EFTA00330275 p2). Said here, when all is read: a font is not chosen by it
    for (const L of rows) if (L.set && L.leftBehind) {
      const its = L.leftBehind.filter(k => rows.some(M => M !== L && M.set && reachOf(M).at.some(p => (k >> 16) >= p.x && (k >> 16) < p.x + p.s.w && on(p).has((k & 0xffff) * W + (k >> 16))))).length;
      L.residual -= its; L.clean = !L.fails.length && !L.residual; L.leftBehind = null;
    }
    for (const L of rows) {
      if (!L.set || !L.clean) continue;
      const own = reachOf(L), near = rows.filter(M => M !== L && !(M.set && M.baseline === L.baseline)).filter(M => { const r = reachOf(M); return r.y0 < own.y1 && r.y1 > own.y0 && r.x0 < own.x1 && r.x1 > own.x0; });
      if (!near.length) continue;
      const inRows = y => near.some(M => { const r = reachOf(M); return y >= r.y0 && y < r.y1; }), blind = i => mask[i] && mask[i] !== 4;      // (an object covers it: no evidence)
      // what a pixel stands for: the page's byte, or what the line was read with (`moved`: another pen, a pixel of the palette step)
      const moved = new Map(); for (const M of [...near, L]) for (const [x, y, lo, hi] of M.moved ?? []) moved.set(y * W + x, [lo, hi]);
      const ok = (i, v) => { const m = moved.get(i); return m ? v >= m[0] && v <= m[1] : accept.ok(i, v, 0); }, darker = (i, v) => { const m = moved.get(i); return m ? v > m[1] : accept.darker(i, v, 0); };
      // do these letters give it? (which row was drawn first the page does not say)
      const gives = (i, list) => ok(i, byteOf(list)) || (list.length > 1 && (ok(i, byteOf([...list].reverse())) || (list.some(e => e.lin) && q(byteOf(list)) - page.gray[i] === 1)));
      // ink: the letters on each pixel, from the upper row to the lower
      const ink = new Map(), at = i => ink.get(i) ?? [], entry = (M, p, k) => ({ M, p, k, lin: p.s.lin ?? M.set.linear });
      const lay = (M, p) => { for (const [i, k] of on(p)) if (ink.has(i)) ink.get(i).push(entry(M, p, k)); else ink.set(i, [entry(M, p, k)]); };
      for (const M of [L, ...near].filter(M => M.set).sort((a, b) => a.baseline - b.baseline)) for (const p of reachOf(M).at) if (p.x < own.x1 && p.x + p.s.w > own.x0) lay(M, p);

      const high = Math.ceil(0.75 * L.set.sizePx);
      // f(pixel) for the place of letter `p`, and of `h` that may stand there, on the rows where another line has ink; true ends it
      const inPlace = (p, h, f) => {
        const x0 = Math.min(Math.floor(p.g.pen), p.x, h ? h.x : W), x1 = Math.max(Math.ceil(p.g.pen + p.g.adv), p.x + p.s.w, h ? h.x + h.s.w : 0);
        const y0 = Math.min(L.baseline - high, p.y, h ? h.y : H), y1 = Math.max(L.baseline, p.y + p.s.h, h ? h.y + h.s.h : 0);
        for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) if (inRows(y)) for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) if (f(y * W + x)) return true;
        return false;
      };
      // a pixel there that the letters do not give: with `h` for `p`, or without the letters `less`
      const wrong = (i, p, h, less) => {
        let list = at(i); if (h) { list = list.filter(e => e.p !== p); if (on(h).has(i)) list.push(entry(L, h, on(h).get(i))); }
        if (less) list = list.filter(e => !less.includes(e.p));
        return !blind(i) && (list.length > 0 || page.gray[i] !== 255) && !gives(i, list);
      };
      const comesOut = (p, h, less) => !inPlace(p, h, i => wrong(i, p, h, less));

      const doubt = (p, n, also) => { p.g.unproven = true; (L.ambiguous ??= []).push({ pen: p.g.pen, ch: p.g.ch, also }); L.residual += n; L.clean = false; };
      for (const p of own.at) {
        // (a sign all of whose ink lies on that of a wider letter of its line has none of its own: a `:` in the stem of a `T`, drawn)
        const around = own.at.filter(o => o !== p && o.g.ch !== p.g.ch && o.g.pen <= p.g.pen && o.g.pen + o.g.adv >= p.g.pen + p.g.adv);
        if (around.some(o => [...on(p).keys()].every(i => on(o).has(i)))) { doubt(p, 1, []); continue; }
        const bad = new Set(); inPlace(p, null, i => { if (wrong(i, p)) bad.add(i); });
        // (under a black pixel of the other row two letters give the same bytes: an `l` or an `i` whose upper half stands in a bold `M`)
        const black = !bad.size && inPlace(p, null, i => at(i).some(e => e.M !== L && e.p.s.inkB[e.k] <= 8));
        if (!bad.size && !black) continue;
        // (or a letter or two of the other row are not there: without them everything here comes out)
        if (bad.size) { const cross = [...new Set([...on(p).keys(), ...bad].flatMap(i => at(i).filter(e => e.M !== L).map(e => e.p)))]; if (cross.some((m, k) => cross.slice(k).some(n => comesOut(p, null, [m, n])))) continue; }
        const free = i => bad.has(i) || (inRows(Math.floor(i / W)) && (at(i).some(e => e.M !== L) || wrong(i, p)));
        const alone = [...on(p).keys()].filter(i => !blind(i) && !free(i));
        // (no letter stands inside another of its line: a `.` of the top of a `0` below, in the `s` of `this`)
        const inside = bad.size > 0 && around.length > 0;
        let others = [];
        if (alone.length && !inside) {
          // every other letter covers this pixel, the one of its own that is least like black or white
          const pin = alone.reduce((a, i) => (Math.abs(page.gray[i] - 128) < Math.abs(page.gray[a] - 128) ? i : a)), x = pin % W, y = (pin - x) / W, there = at(pin).filter(e => e.p !== p);
          for (const s of L.set.byPhy.get(L.phy)) if (s.ch !== p.g.ch) for (let k = 0; k < s.inkC.length; k++) {
            const h = { s, x: x - s.inkC[k], y: L.baseline + s.dy }; if (h.y + s.inkR[k] !== y || h.x < 0 || h.x + s.w > W || h.y < 0 || h.y + s.h > H || !gives(pin, [...there, entry(L, h, k)])) continue;
            const fits = i => { const list = at(i).filter(e => e.M === L && e.p !== p); if (on(h).has(i)) list.push(entry(L, h, on(h).get(i))); return blind(i) || gives(i, list) || (free(i) && darker(i, byteOf(list))); };
            // (`–` and `—` can be the same picture: twins are not told apart here)
            const twin = () => on(h).size === on(p).size && [...on(h)].every(([i, n]) => on(p).has(i) && q(s.inkB[n]) === q(p.s.inkB[on(p).get(i)]));
            if (alone.every(fits) && [...on(h).keys()].every(fits) && !twin()) others.push(h);
          }
          if (black) others = others.filter(h => comesOut(p, h));
          if (!others.length) continue;
        }
        const whole = black ? [] : others.filter(h => comesOut(p, h)), h = whole[0];
        if (h && whole.every(o => o.s.ch === h.s.ch)) {
          for (const i of on(p).keys()) ink.set(i, at(i).filter(e => e.p !== p));
          Object.assign(p.g, { ch: h.s.ch, pen: h.x - h.s.dx + h.s.phx, adv: h.s.adv }, h.s.src ? { src: h.s.src } : {});
          Object.assign(p, h); lay(L, p);
          continue;
        }
        doubt(p, Math.max(1, bad.size), [...new Set(others.map(h => h.s.ch))]);
      }
    }
  }

  // ---- the account of a page's ink (docs/LAWS.md §18) ----
  // A certificate rested on the cleanup: what detectObjects masks is gone without a word, and commas, rows of dashes and whole
  // names went that way. So the last step of a page asks neither its mask nor its boxes, only the page's own colours and the
  // lines as they leave here, and what neither explains is said. It never changes a letter.
  /**
   * account(page, lines, objects) → the pieces of ink that nothing explains: [{ x0, x1, y0, y1 (inclusive), px (how many), ink (in full
   * black pixels), dark (the ink of its darkest one, 0 to 255), tip, at }], or null where the page's own colours are not at hand.
   * Ink is explained if
   *   a letter of the lines covers it, or a □ of theirs stands for it;
   *   it lies in a block of one colour, 5 x 5 px or more: a bar, a panel;
   *   it lies on an unbroken line of one colour, 16 px or longer, which letters and blocks may cross: an underline, a
   *     frame. A row of hyphens is none, its colour changes every few pixels, nor are underscores that join (typedStroke). With its soft ends and corners, the seams of
   *     its pieces, and the bits that stand between two descenders: an underline leaves some paper round each;
   *   it lies within 2 px of a block: the soft edge, and the tips of what the bar hides, which prove nothing (§8).
   *     tip: a piece that hangs on a block and reaches no more than 4 px over it or 6 under it, the tails of a hidden `g` and `y`,
   *     a speck of three pixels at most beside one, or the end of an underline that comes out of it. at: it hangs on one;
   *   it belongs to something the page's objects name: the missing-picture icon, an underlined blank, a quote bar one line high.
   */
  const FAINT = 11;                                    // ink of a colour all but white: the palette step and a page's paper
  function account(page, lines, objects) {
    const { w, h } = page, N = w * h, rgb = page.rgb ?? page.shown ?? null;
    if (!rgb && (page.converted || page.whitened)) return null;
    // by: what explains a pixel. 1 a letter or a □, 2 a block, 3 a line, 4 the rim of a block, 5 a picture, 6 nothing, and it is listed
    const col = new Int32Array(N), ink = new Uint8Array(N), by = new Uint8Array(N), inRow = new Int32Array(h), inCol = new Int32Array(w); let marks = null;
    const signs = new Set();                           // the pixels of typed underscores: those of a `_` that is read, and what joins them
    for (const L of lines) {
      if (!L.set) continue;
      for (const q of L.glyphs) {
        const g = rasterOf(L.set, L.phy, q); if (!g) continue;
        const x0 = Math.floor(q.pen) + g.dx, y0 = L.baseline + g.dy;
        for (let k = 0; k < g.inkC.length; k++) { const x = x0 + g.inkC[k], y = y0 + g.inkR[k]; if (x >= 0 && x < w && y >= 0 && y < h) { by[y * w + x] = 1; if (q.ch === '_') signs.add(y * w + x); } }
      }
      // (a □ still open: `failPix` keeps those a cell has taken over as well, and what the cell forgives nobody says)
      for (const c of L.fails) for (const k of L.failPix?.get(c) ?? []) { by[(k & 0xffff) * w + (k >> 16)] = 1; (marks ??= new Uint8Array(N))[(k & 0xffff) * w + (k >> 16)] = 1; }
    }
    let open = 0;                                      // most pages are done here: every pixel is a letter's
    for (let y = 0, i = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++, i++, o += 3) {
      let v, c;
      if (rgb) { const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]; if ((r & g & b) === 255) continue; v = r < g ? (r < b ? r : b) : (g < b ? g : b); c = r << 16 | g << 8 | b; }
      else { v = page.gray[i]; if (v === 255) continue; c = v * 0x010101; }
      ink[i] = 255 - v; col[i] = c;
      if (!by[i] && ink[i] > FAINT) { open++; inRow[y]++; inCol[x]++; }
    }
    if (!open) return [];
    // blocks: from the last row up, how many rows from here down have five pixels of this colour from here on
    const five = new Uint8Array(N), corners = [];
    for (let y = h - 1; y >= 0; y--) {
      if (!inRow[y]) continue;
      for (let x = w - 1, i = y * w + x, run = 0; x >= 0; x--, i--) {
        run = ink[i] > FAINT ? (x < w - 1 && col[i] === col[i + 1] ? run + 1 : 1) : 0;
        if (run >= 5) { five[i] = y < h - 1 && five[i + w] && col[i] === col[i + w] ? Math.min(5, five[i + w] + 1) : 1; if (five[i] === 5) corners.push(i); }
      }
    }
    const alike = (a, b) => Math.abs((a >> 16) - (b >> 16)) <= 24 && Math.abs((a >> 8 & 255) - (b >> 8 & 255)) <= 24 && Math.abs((a & 255) - (b & 255)) <= 24;
    const block = corners.length ? new Uint8Array(N) : null;
    for (const i of corners) for (let y = 0; y < 5; y++) for (let k = i + y * w; k < i + y * w + 5; k++) { block[k] = 1; if (by[k] !== 1) by[k] = 2; }
    // (a bar's outermost row is often a shade off its black, 5 or 6: it is the bar's all the same)
    if (block) { const more = []; for (let i = w; i < N - w; i++) if (!block[i] && ink[i] > FAINT) for (const d of [1, -1, w, -w]) if (block[i + d] && alike(col[i], col[i + d])) { more.push(i); break; } for (const i of more) { block[i] = 1; if (!by[i]) by[i] = 2; } }
    // lines, across and down
    const ends = [];
    const walk = (start, step, len, across) => {
      const found = []; let bits = null, strokeTo = -1;
      // (typed signs that join are none: over a bar they are not read, and have to be said. Asked of the whole stroke, for a seam can be
      // more than 24 levels deep; what is a letter's, a bar's or lies on a bar's edge has no say)
      const typed = (a, last) => {
        if (step !== 1) return false;
        let p = a, q = last + 1, cut = false; while (p > 0 && ink[start + p - 1] > FAINT) p--; while (q < len && ink[start + q] > FAINT) q++;
        for (let k = start + p; k < start + q; k++) if (by[k] === 2) { cut = true; break; }
        const s = typedStroke(ink, w, start / w, p, q, i => by[i] === 1 || by[i] === 2 || by[i - 1] === 2 || by[i + 1] === 2 || (i >= w && by[i - w] === 2) || (i < N - w && by[i + w] === 2), cut);
        strokeTo = q;
        // (and what goes on from a `_` that is read, in its colour, is typed as well, however short. Its last pixel can be a mix with a line
        // that only begins there, a link's underline: so its third is asked too)
        const goes = (e, d) => [1, 3].every(n => signs.has(start + e + n * d) && alike(col[start + e + n * d], col[start + e]));
        if (!(s && Math.min(s.b, last + 1) - Math.max(s.a, a) > 0.8 * (last + 1 - a)) && !goes(a, -1) && !goes(last, 1)) return false;
        for (let k = a; k <= last; k++) signs.add(start + k);
        return true;
      };
      // (a bit is soft where it is short: no thicker than the line then)
      const thin = q => { for (let k = q[0]; k <= q[1]; k++) for (const d of [across, -across]) { const j = start + k * step + d; if (j >= 0 && j < N && ink[j] > FAINT && by[j] !== 1 && by[j] !== 3) return false; } return true; };
      for (let a = 0; a < len;) {
        const s = start + a * step;
        if (by[s] === 1 || by[s] === 2 || ink[s] <= FAINT) { a++; continue; }
        let b = a, own = 0, last = a;
        for (; b < len; b++) { const i = start + b * step; if (by[i] === 1 || by[i] === 2) continue; if (ink[i] <= FAINT || !(alike(col[i], col[start + last * step]) || alike(col[i], col[s]))) break; own++; last = b; }
        // (a dotted line: single pixels of one colour with one pixel of paper between. White paper has colour 0 here, as black has)
        if (last === a) for (let k = a + 2; k < len && ink[start + k * step] > FAINT && col[start + k * step] === col[s] && ink[start + (k - 1) * step] <= FAINT; k += 2) { last = k; own += 2; }
        if (last - a >= 15 && typed(a, last)) { a = strokeTo; continue; }
        if (last - a >= 15 && own >= 8) found.push([a, last, s]); else (bits ??= []).push([a, last, s, own]);
        a = last + 1;
      }
      if (!found.length) return;
      for (let more = true; more && bits;) {
        more = false;
        for (const q of bits) if (!q.taken && found.some(([a, b, s]) => q[0] - b <= 24 && a - q[1] <= 24 && (alike(col[q[2]], col[s]) || (q[3] <= 3 && ink[q[2]] < ink[s] && thin(q))))) { q.taken = more = true; found.push(q); }
      }
      found.sort((p, q) => p[0] - q[0]);
      found.forEach(([a, b, s], n) => {
        const next = found[n + 1], seam = next && next[0] - b <= 3 && alike(col[next[2]], col[s]) ? next[0] - 1 : b;
        for (let k = a; k <= seam; k++) { const i = start + k * step; if (!by[i]) by[i] = 3; }
        for (const e of [a - 1, b + 1]) if (e >= 0 && e < len) { const i = start + e * step; if (!by[i] && ink[i] < ink[s]) by[i] = 3; }
        ends.push([start + a * step, -step, across], [start + b * step, step, across]);
      });
    };
    for (let y = 0; y < h; y++) if (inRow[y] >= 8) walk(y * w, 1, w, w);
    for (let x = 0; x < w; x++) if (inCol[x] >= 8) walk(x, w, h, 1);
    // (the corner of a drawn line: up to three pixels across its very end, one column of them)
    for (const [e, out, across] of ends) for (const d of [across, -across]) {
      const c = []; for (let i = e + d; c.length < 4 && i >= 0 && i < N && !by[i] && ink[i] > FAINT; i += d) c.push(i);
      if (c.length < 4 && c.every(i => ink[i + out] <= FAINT && (ink[i - out] <= FAINT || by[i - out]))) for (const i of c) by[i] = 3;
    }
    // The rims of the blocks. In a gap of 4 to 8 px between two of them a sign has no other place than their rims, `NAME/NAME`
    // under two bars: there only what goes on up or down in its own colour is the soft edge of one. (In a narrower one stands
    // no sign, only a slice of what both hide)
    // (A block explains what is no darker than itself: a bar its edge and what it hides, a yellow panel no letter on it)
    // (in each channel: `ink` is that of the darkest one, and pure yellow has as much of it as black)
    const covers = (i, j) => (col[j] >> 16) >= (col[i] >> 16) - 24 && (col[j] >> 8 & 255) >= (col[i] >> 8 & 255) - 24 && (col[j] & 255) >= (col[i] & 255) - 24;
    const between = (j, u) => {
      let l = 1, r = 1; while (l < 9 && u - l >= 0 && !block[j - l]) l++; while (l + r < 10 && u + r < w && !block[j + r]) r++;
      if (l + r > 9 || l + r < 5 || l < 2 || r < 2 || u - l < 0 || u + r >= w) return false;      // (the row beside a block is its edge)
      let run = 1; for (const d of [w, -w]) for (let k = 1; k < 5 && j + k * d >= 0 && j + k * d < N && ink[j + k * d] > FAINT && alike(col[j + k * d], col[j]); k++) run++;
      return run < 5;
    };
    if (block) for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) if (block[i]) {
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && block[i - 1] && block[i + 1] && block[i - w] && block[i + w]) continue;
      for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2); v++) for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) { const j = v * w + u; if (!by[j] && covers(i, j) && !(ink[j] > FAINT && between(j, u))) by[j] = 4; }
    }
    for (const o of objects) if (o.type === 'picture' || o.name) for (let y = Math.max(0, o.y0); y < Math.min(h, o.y1); y++) for (let x = Math.max(0, o.x0); x < Math.min(w, o.x1); x++) if (!by[y * w + x]) by[y * w + x] = 5;
    const out = [], least = 24;
    for (let y = 0; y < h; y++) if (inRow[y]) for (let s = y * w; s < (y + 1) * w; s++) {
      if (by[s] || ink[s] <= least) continue;
      const px = [s]; by[s] = 6; let x0 = w, x1 = 0, y0 = h, y1 = 0, sum = 0, dark = 0;
      for (let k = 0; k < px.length; k++) {
        const i = px[k], x = i % w, r = (i - x) / w; sum += ink[i]; if (ink[i] > dark) dark = ink[i];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (r < y0) y0 = r; if (r > y1) y1 = r;
        for (let v = Math.max(0, r - 1); v <= Math.min(h - 1, r + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
          const j = v * w + u; if (!by[j] && ink[j] > least) { by[j] = 6; px.push(j); }
        }
      }
      // straight up or down to a block, four pixels at most, six from under it; `over`: over ink alone. (What stands out at a
      // bar's side is a letter's, and the scan has held it against every one: `frags`)
      const near = (i, over) => { if (block) for (const d of [w, -w]) for (let k = 1; k <= (d === -w ? 6 : 4); k++) { const j = i + k * d; if (j < 0 || j >= N || (over && ink[j] <= FAINT)) break; if (block[j]) return covers(j, i); } return false; };
      // (or it goes on from ink in the block's rim: the bowl of a hidden `@`)
      const at = px.some(i => near(i, true) || [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1].some(d => by[i + d] === 4 && ink[i + d] > least) || (block && [1, -1].some(d => { for (let k = 1; k <= 4; k++) { const j = i + k * d; if (j < 0 || j >= N || ink[j] <= FAINT) return false; if (block[j]) return covers(j, i); } return false; })));
      // one row that comes out of a bar at its foot is the end of a hidden link's underline (a hyphen stands at half its height, and typed underscores are none)
      const foot = () => { if (!block || y0 !== y1 || signs.has(px[0])) return false; for (let k = 1; k <= 4; k++) for (const j of [px[0] - (px[0] % w - x0) - k, px[0] + (x1 - px[0] % w) + k]) if (j >= 0 && j < N && block[j]) return covers(j, px[0]) && (j + 4 * w >= N || !block[j + 4 * w]); return false; };
      // a slice of a hidden sign in the gap between two bars: one or two rows of it
      const slice = block !== null && y1 - y0 < 2 && px.every(i => between(i, i % w));
      const least3 = block && px.length <= 3 && px.every(i => { for (let v = -3; v <= 3; v++) for (let u = -3; u <= 3; u++) { const j = i + v * w + u; if (j >= 0 && j < N && block[j] && covers(j, i)) return true; } return false; });
      if (marks && px.some(i => { for (let v = -w; v <= w; v += w) for (let u = -1; u <= 1; u++) if (marks[i + v + u]) return true; return false; })) continue;      // what goes on from a □ is said with it
      out.push({ x0, x1, y0, y1, px: px.length, ink: sum / 255, dark, tip: !!least3 || (at && px.every(i => near(i, false))) || foot() || slice, at });
    }
    return out;
  }

  /**
   * A LONE SPECK is no sign of the line on whose rows it happens to lie. Some mails have a point of two or three pixels far to the
   * right (what drew it is not known; no set has a sign with those pixels, EFTA00880826): the line had a □ for it, though it reads whole. The speck stays unread ink and gets an open row of its own. Lone is what is no bigger than a full stop,
   * a quarter em each way, and has bare paper for three ems on both sides and for one above and below: no letter, no bar, no other speck.
   * A sign that the line lacks stands nearer to its end than that. Before its first letter it does not: the bullet of a list is no bigger
   * and five ems away (EFTA00417391), so a speck there stays the line's. px: the □'s pixels, as `failPix` has them
   */
  function loneSpeck(page, L, px) {
    if (!px || px.length < 2 || px.length > 64) return false;
    if (!page.rgb && !page.shown && (page.converted || page.whitened)) return false;      // (no account without the page's colours: nobody would say it)
    const { w, h, gray } = page, em = L.set.sizePx, size = Math.max(2, em / 4), last = L.glyphs[L.glyphs.length - 1], own = new Set(px);
    // (its rows can go on under those the line has judged. A set grows while it is walked)
    for (const k of own) for (let v = -1; v <= 1 && own.size <= 64; v++) for (let u = -1; u <= 1; u++) { const x = (k >> 16) + u, y = (k & 0xffff) + v; if (x >= 0 && y >= 0 && x < w && y < h && gray[y * w + x] < 255) own.add(x << 16 | y); }
    let x0 = w, x1 = 0, y0 = h, y1 = 0, ink = 0;
    for (const k of own) { const x = k >> 16, y = k & 0xffff; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); ink += 255 - gray[y * w + x]; }
    if (x1 - x0 >= size || y1 - y0 >= size || ink < 255) return false;      // (less ink than one pixel's the account might pass over)
    if (x0 < last.pen + last.adv + 3 * em) return false;
    for (let y = Math.max(0, Math.floor(y0 - em)); y <= Math.min(h - 1, y1 + em); y++) for (let x = Math.max(0, Math.floor(x0 - 3 * em)); x <= Math.min(w - 1, x1 + 3 * em); x++)
      if ((gray[y * w + x] < 255 || page.lost?.[y * w + x]) && !own.has(x << 16 | y)) return false;
    return true;
  }

  /**
   * A ROW OF ONE SIGN THAT GOES ON OVER A BAR. The bar of the next line can begin right under a row of underscores, and what stands over it
   * is in the bar's rim: nobody reads it and the account passes it over (EFTA00534681 p1 has 40 of them, and 19 were certified). It is no
   * rim if the next sign shows in it: its pixels, all of them darker by one and the same factor, the soft row of the bar, or by none.
   * A bar's own soft row has one byte and shows nothing. → a column of that sign, or -1
   */
  function goesOn(page, L) {
    const { w, h, gray } = page, G = L.glyphs, joins = (p, q) => p && q && p.ch === q.ch && Math.abs(q.pen - p.pen - p.adv) < 1;
    for (let n = 0; n < G.length; n++) for (const way of [1, -1]) {
      const g = G[n]; if (/[\p{L}\p{N}]/u.test(g.ch) || (g.ch !== '_' && !joins(G[n - 1], g) && !joins(g, G[n + 1]))) continue;      // (a `_` stands seldom alone. Letters are no such row: the `dd` of a word before a name under a bar)
      if (way > 0 ? joins(g, G[n + 1]) : joins(G[n - 1], g)) continue;
      // (a bar on the sign's rows or right under them: five black pixels in a column)
      const barAt = x => { for (let y = Math.max(0, L.baseline - Math.ceil(L.set.sizePx)), run = 0; y < Math.min(h, L.baseline + 12); y++) { run = gray[y * w + x] <= 24 ? run + 1 : 0; if (run >= 5) return true; } return false; };
      const at = p => { const pen = Math.round(4 * p) / 4, s = rasterOf(L.set, L.phy, { ...g, pen }); return s && { s, x: Math.floor(pen) + s.dx }; };
      // (the bar can begin in the middle of a sign, so four of them are asked, each with the one before it, and with one behind it or none)
      for (let k = 1; k <= 4; k++) for (const off of [0, -0.25, 0.25]) for (const last of [false, true]) {
        const pen = g.pen + way * k * g.adv + off, one = at(pen), all = [one, at(pen - way * g.adv), last ? null : at(pen + way * g.adv)].filter(Boolean); if (!one) break;
        const x0 = Math.floor(pen) + 1, x1 = Math.ceil(pen + g.adv); if (x0 < 0 || x1 >= w || G.some(q => q.pen < pen + g.adv - 1 && q.pen + q.adv > pen + 1)) break;
        // (the end of the last sign is only seen where the bar goes on behind it: a bar's soft row ends as well)
        if (!barAt((x0 + x1) >> 1) || (last && !barAt(way > 0 ? Math.min(w - 1, x1 + 2) : Math.max(0, x0 - 3)))) continue;
        for (let r = 0; r < one.s.h; r++) {
          const y = L.baseline + one.s.dy + r; if (y < 0 || y >= h) continue;
          // do these signs give the row, all of it by one factor? → 0 no, 1 yes, 2 yes and it is no plain row
          const gives = signs => {
            const row = new Float64Array(x1 - x0 + 1).fill(1); for (const { s, x } of signs) for (let i = 0; i < s.inkC.length; i++) if (s.inkR[i] === r) { const c = x + s.inkC[i] - x0; if (c >= 0 && c < row.length) row[c] *= s.inkB[i] / 255; }
            let lo = 2, hi = 0, soft = 0; row.forEach((v, c) => { if (v < lo) { lo = v; soft = gray[y * w + x0 + c] / v; } hi = Math.max(hi, v); });
            const contrast = (hi - lo) * soft; if (soft > 257 || soft < 60 || !row.every((v, c) => Math.abs(gray[y * w + x0 + c] - v * soft) <= Math.max(1.5, contrast / 5))) return 0;
            return contrast < 4 ? 1 : 2;
          };
          if (gives(all) === 2 && !gives(all.slice(1))) return x0;      // (and not what the letters read already leave there: the tail of the first `j` of `jj`)
        }
      }
    }
    return -1;
  }

  /**
   * A TYPED STROKE BESIDE AN UNDERLINE. A `_` in a link or right behind it can stand on the underline's own rows, and the account takes the
   * two for one line. But a drawn line has one shade. So where the line has a gap, or ends, and an underline runs up to it under the next
   * letter: a stretch of another byte there is a sign nobody read. → its column, or -1
   */
  function strayStroke(page, L) {
    const sign = L.set.byPhy.get(L.phy)?.find(g => g.ch === '_'); if (!sign) return -1;
    // (on the rows of this font's `_`: right under them the next line can begin, EFTA00427242 p1)
    const { w, h, gray } = page, G = L.glyphs, from = L.baseline + sign.dy, to = Math.min(h, from + sign.h);
    const thin = (x, y) => { let n = 1; for (const v of [-1, 1]) for (let k = 1; n < 4 && y + k * v >= 0 && y + k * v < h && gray[(y + k * v) * w + x] < 250; k++) n++; return n < 4; };      // (a bar is no stroke)
    const runs = (y, a, b, least = 4) => { const out = []; for (let x = Math.max(0, a), e; x < Math.min(w, b); x = e) { e = x + 1; while (e < Math.min(w, b) && Math.abs(gray[y * w + e] - gray[y * w + x]) <= 1) e++; if (e - x >= least && gray[y * w + x] < 240 && thin((x + e) >> 1, y)) out.push([x, e]); } return out; };
    for (let n = 0; n <= G.length; n++) {
      const p = G[n - 1], q = G[n], a = p ? Math.ceil(p.pen + p.adv) - 1 : Math.floor(q.pen) - 40, b = q ? Math.floor(q.pen) + 1 : a + 40; if (b - a < 6) continue;
      let ruled = false, other = -1;
      for (let y = from; y < to; y++) {
        const near = [p, q].flatMap(g => (g && g.ch !== '_' ? runs(y, Math.floor(g.pen) - 1, Math.ceil(g.pen + g.adv) + 1, 3) : [])).map(([x]) => gray[y * w + x]); if (near.length) ruled = true;
        for (const [x, e] of runs(y, a, b)) if (!near.some(v => Math.abs(v - gray[y * w + x]) <= 3) && !(e >= b && q === undefined) && !(x <= a && p === undefined)) other = x;
      }
      if (ruled && other >= 0) return other;
    }
    return -1;
  }

  /**
   * withAccount(page, lines, objects) → the lines with what the account leaves: a piece on the rows of a line, among its letters or
   * up to 30 px beside them, opens that line (`unsaid`, its columns, and `residual`), and any other is an open row of its own (`unsaid`). Said already is
   * what lies on an unread row, and what a line names as the rest of a bar or of a table's line (frags); a tip at a bar is
   * named so here. No letter, no □ and no baseline changes.
   */
  function withAccount(page, lines, objects) {
    lines = lines.filter(L => L.set || !L.unsaid);     // (asked again, it starts anew)
    for (const L of lines) if (L.unsaid) { L.residual -= L.unsaidInk; L.clean = !L.fails.length && !L.residual; delete L.unsaid; delete L.unsaidInk; }
    for (const L of lines) if (L.set && L.failPix && L.fails.length && L.glyphs.length) {
      const keep = L.fails.filter(c => !loneSpeck(page, L, L.failPix.get(c)));
      // (it gets a row of its own, below, whatever the account makes of it: that passes over a single black pixel far from any line)
      for (const c of L.fails) if (!keep.includes(c)) (L.specks ??= []).push(L.failPix.get(c));
      if (keep.length < L.fails.length) { L.fails = keep; L.clean = !keep.length && !L.residual; }
    }
    // (a page with open rows and no certified line has no certificate to hold: scans, mostly)
    if (!lines.some(L => L.set && L.clean) && lines.some(L => !L.fragOnly && !L.clean)) return lines;
    const pieces = account(page, lines, objects), rows = [];
    const open = (L, x, ink) => { const n = Math.ceil(ink); (L.unsaid ??= []).push(x); L.unsaidInk = (L.unsaidInk ?? 0) + n; L.residual += n; L.clean = false; };
    // One line has a □, where two stand on overlapping rows, and it need not be the one whose rows the ink stands on. That one lacks
    // it as well: `Apr 02  2011` was certified, its comma a □ of the row 6 px lower (EFTA00561361). Of two rows a line's height apart
    // the ink is the row's that M's letters do not reach: a sign behind the last letter of the upper one was the lower one's □
    const onRows = (L, ys) => ys.filter(y => y >= L.baseline - 0.8 * L.set.sizePx && y < L.baseline + 0.25 * L.set.sizePx).length > 0.6 * ys.length;
    const inside = (L, x0, x1) => L.glyphs.some((g, n) => { const p = L.glyphs[n - 1], end = p && p.pen + p.adv; return p && end <= x0 + 2 && x0 - end <= 6 && g.pen >= x1 - 1 && g.pen - x1 <= 8; });
    // (what its own letters cover it has: the tops of `22` are a □ of the row above, EFTA00628998)
    const reads = (L, px, x0, x1) => {
      const on = new Set(); for (const g of L.glyphs) if (g.pen <= x1 + 2 && g.pen + g.adv >= x0 - 2) { const r = rasterOf(L.set, L.phy, g); if (r) for (let k = 0; k < r.inkC.length; k++) on.add((Math.floor(g.pen) + r.dx + r.inkC[k]) << 16 | (L.baseline + r.dy + r.inkR[k])); }
      return px.filter(k => on.has(k)).length > 0.5 * px.length;
    };
    for (const M of lines) if (M.set && M.failPix) for (const c of M.fails) {
      const left = new Set(M.failPix.get(c) ?? []);
      for (const first of left) {                      // (piece by piece: one □ can stand for several)
        left.delete(first); const px = [first]; let x0 = first >> 16, x1 = x0, y0 = first & 0xffff;
        for (let k = 0; k < px.length; k++) for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) { const q = px[k] + (u << 16) + v; if (left.delete(q)) { px.push(q); x0 = Math.min(x0, q >> 16); x1 = Math.max(x1, q >> 16); y0 = Math.min(y0, q & 0xffff); } }
        if (px.length < 3) continue;
        const ys = px.map(k => k & 0xffff), em = M.set.sizePx;
        const edge = ys.every(y => y === y0) && objects.some(o => o.type === 'box' && x1 >= o.x0 - 2 && x0 < o.x1 + 2 && y0 >= o.y0 - 2 && y0 < o.y1 + 2);      // (a bar's soft edge)
        // (an underscore begins under the baseline of the upper row, and the quotes of `"so"` hang where a comma of the upper row would: then
        // it may be either's, and both are open. Rows closer than that are cells side by side: there it is the line's it stands closer to)
        const gap = L => { let g = 99; for (const q of L.glyphs) g = Math.min(g, Math.max(0, q.pen - x1 - 1, x0 - q.pen - q.adv)); return g; };
        // (what lies flat under its own letters is an underline: `(o)` in a link, EFTA00460542 p1. A blank has none above it)
        const flat = L => y0 >= L.baseline && ys.every(y => y <= y0 + 1) && L.glyphs.some(g => Math.min(g.pen + g.adv, x1 + 1) - Math.max(g.pen, x0) > (x1 - x0 + 1) / 3);
        const its = L => { const d = M.baseline - L.baseline, far = edge || flat(L) ? 99 : gap(L); return far <= 12 && (Math.abs(d) < 0.6 * L.set.sizePx ? far < gap(M) : d > 0 ? y0 < L.baseline + 0.2 * L.set.sizePx && y0 < M.baseline - 0.6 * em : y0 >= M.baseline - 0.2 * em); };
        for (const L of lines) if (L !== M && L.set && L.clean && L.glyphs.length && Math.abs(L.baseline - M.baseline) < 2 * Math.max(em, L.set.sizePx) && onRows(L, ys) && (inside(L, x0, x1) || its(L)) && !reads(L, px, x0, x1)) open(L, x0, px.length / 2);
      }
    }
    // Overlapping rows can run into one □ that is wider than the letter this line lacks: `$0` for `$40`, `otal` for `Total` (drawn cells,
    // 10 px apart). So its lower half counts by itself: what stands there in a □, right beside a letter, is this line's
    const boxed = []; for (const M of lines) if (M.set && M.failPix) for (const c of M.fails) for (const k of M.failPix.get(c) ?? []) if (page.gray[(k & 0xffff) * page.w + (k >> 16)] < 160) boxed.push([k, M]);
    if (boxed.length) for (const L of lines) if (L.set && L.clean && L.glyphs.length) {
      const y0 = L.baseline - 0.75 * L.set.sizePx, near = boxed.filter(([k, M]) => M !== L && (k & 0xffff) >= y0 && (k & 0xffff) < L.baseline).map(([k]) => k); if (near.length < 2) continue;
      for (let n = 0; n <= L.glyphs.length; n++) {
        const p = L.glyphs[n - 1], g = L.glyphs[n], from = p ? Math.ceil(p.pen + p.adv) : Math.floor(g.pen) - 4, to = g ? Math.floor(g.pen) : from + 4;
        const px = near.filter(k => { const x = k >> 16; return x >= from && x < to && (!p || !g || x < from + 8 || x >= to - 8); }); if (px.length < (p && g ? 2 : 3)) continue;
        const x0 = Math.min(...px.map(k => k >> 16)), x1 = Math.max(...px.map(k => k >> 16)); if (!reads(L, px, x0, x1)) { open(L, x0, px.length); break; }
      }
    }
    for (const L of lines) if (L.set && L.clean) { let x = goesOn(page, L); if (x < 0) x = strayStroke(page, L); if (x >= 0) open(L, x, 1); }
    // A sign between two letters that leave it no room is another row's ink: `P'rice`
    for (const L of lines) if (L.set && L.clean) for (let n = 1; n + 1 < L.glyphs.length; n++) {
      const p = L.glyphs[n - 1], g = L.glyphs[n], q = L.glyphs[n + 1];
      if (g.adv > 0 && g.adv < 0.4 * L.set.sizePx && p.pen + p.adv + g.adv - q.pen > 0.75 * g.adv) { open(L, Math.floor(g.pen), 1); break; }
    }
    // A small letter all of whose ink is a bigger letter's of another line is none: two full stops from the stems of `Departure` in the
    // cell beside it (EFTA00562460). Only lines on overlapping rows can share ink
    const darks = new Map(), dark = (L, g) => { const r = rasterOf(L.set, L.phy, g); if (!r) return []; let d = darks.get(r); if (!d) { d = []; for (let k = 0; k < r.inkC.length; k++) if (r.inkB[k] < 200) d.push([r.dy + r.inkR[k], r.dx + r.inkC[k]]); darks.set(r, d); } return d.map(([y, x]) => (L.baseline + y) * page.w + Math.floor(g.pen) + x); };
    for (const L of lines) if (L.set && L.clean) for (const M of lines) if (M !== L && M.set && L.clean && Math.abs(M.baseline - L.baseline) < 0.8 * M.set.sizePx) for (const g of L.glyphs) {
      const near = M.glyphs.filter(q => q.pen < g.pen + g.adv + 2 && q.pen + q.adv > g.pen - 2); if (!near.length) continue;
      const own = dark(L, g); if (!own.length || own.length > 12) continue;
      if (near.some(q => { const d = dark(M, q), has = new Set(d); return d.length > own.length && own.every(i => has.has(i)); })) { open(L, Math.floor(g.pen), own.length / 2); break; }
    }
    for (const q of pieces ?? []) {
      // a full stop in a pale gray is little ink beside black: a quarter of a black pixel, and more than one pixel of the piece's own
      // darkest colour. But in 63 of 551 sets a full stop is one dark pixel with next to nothing round it, so among a line's letters one is enough
      if (q.ink < 0.25) continue;
      if (q.ink * 255 < 1.25 * q.dark && !lines.some(L => L.set && L.glyphs.length && q.y1 < L.baseline && q.y0 >= L.baseline - 0.8 * L.set.sizePx && q.x1 >= L.glyphs[0].pen - 12 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 12)) continue;
      const tall = q.y1 - q.y0 + 1, up = L => Math.ceil(0.8 * L.set.sizePx), down = L => Math.ceil(0.25 * L.set.sizePx);
      const over = L => Math.min(q.y1 + 1, L.baseline + down(L)) - Math.max(q.y0, L.baseline - up(L));
      // an underline shorter than a line, under letters: `1-` before a bar. (An underscore has none above it)
      const under = L => tall <= 2 && q.y0 >= L.baseline && (q.at || q.x1 - q.x0 >= 3) && L.glyphs.some(g => Math.min(g.pen + g.adv, q.x1 + 1) - Math.max(g.pen, q.x0) > (q.x1 - q.x0 + 1) / 3);
      if (lines.some(L => !L.set && !L.fragOnly && q.y1 >= L.top && q.y0 < L.bot)) {      // (an unread row says it, but not for a line whose letters stand round it or right beside it)
        const L = lines.find(L => L.set && L.clean && onRows(L, [q.y0, q.y1]) && L.glyphs.length > 1 && q.x1 >= L.glyphs[0].pen - 8 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 8); if (L && !under(L) && !q.tip && !L.frags?.some(f => f >= q.x0 - 4 && f <= q.x1 + 4)) open(L, q.x0, q.ink);
        continue;
      }
      // (as with colour taken off: more than 30 px from its letters it is another column's, `Baggage` in red beside a black `1PC`)
      const beside = L => q.x1 >= L.glyphs[0].pen - 30 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 30;
      // (of two cells on one row it is the nearer one's: from its letters, not from where it starts)
      const away = L => Math.max(0, L.glyphs[0].pen - q.x1, q.x0 - L.glyphs[L.glyphs.length - 1].pen - L.glyphs[L.glyphs.length - 1].adv);
      const near = lines.filter(L => L.set && L.glyphs.length && tall < 2 * L.set.sizePx && over(L) > 0).sort((a, b) => over(b) - over(a) || away(a) - away(b)), on = near.find(beside);
      if (on && (under(on) || on.frags?.some(f => f >= q.x0 - (q.at ? 8 : 4) && f <= q.x1 + 4))) continue;
      if (q.tip && on && on.clean && q.y0 < on.baseline && q.y1 >= on.baseline - 3 && inside(on, q.x0, q.x1)) { open(on, q.x0, q.ink); continue; }
      if (q.tip) { if (near[0]) near[0].frags = [...near[0].frags ?? [], q.x0].sort((a, b) => a - b); continue; }
      // (between two cells it may be either's, `$      300` stands nearer to the cell before it: both are open then, unless it is close by one)
      // (and on the rows of two lines, one under the other, it is both's: the blank after `Name:`, over the letters of the next row)
      if (on) { for (const L of near) if (L === on || ((away(on) > 2 || (away(L) <= 8 && Math.abs(L.baseline - on.baseline) >= 3)) && beside(L) && over(L) >= 0.6 * tall && !L.frags?.some(f => f >= q.x0 - 4 && f <= q.x1 + 4))) open(L, q.x0, q.ink); continue; }
      // (a crumb of what a □ stands for already is no row of its own: the pale rim of a seal)
      if (lines.some(L => L.set && L.failPix && L.fails.some(c => (L.failPix.get(c) ?? []).some(k => { const x = k >> 16, y = k & 0xffff; return x >= q.x0 - 8 && x <= q.x1 + 8 && y >= q.y0 - 8 && y <= q.y1 + 8; })))) continue;
      const r = rows.find(r => q.y0 <= r.bot && q.y1 >= r.top - 1);
      if (r) { r.top = Math.min(r.top, q.y0); r.bot = Math.max(r.bot, q.y1 + 1); r.x0 = Math.min(r.x0, q.x0); } else rows.push({ top: q.y0, bot: q.y1 + 1, x0: q.x0 });
    }
    for (const L of lines) for (const px of L.specks ?? []) {
      const ys = px.map(k => k & 0xffff), x0 = Math.min(...px.map(k => k >> 16)), top = Math.min(...ys), bot = Math.max(...ys) + 1;
      if (!rows.some(r => r.top < bot && r.bot > top)) rows.push({ top, bot, x0 });
    }
    return withWiped(lines, rows.sort((a, b) => a.top - b.top).map(({ top, bot, x0 }) => ({ top, bot, baseline: null, glyphs: [], fails: [x0], fragOnly: false, colour: false, unsaid: true, residual: 0, boxes: [], objects: [], set: null })));
  }

  // snap every converted pixel of a page into palette space through Q, once
  // (the reader does it before objects and bands are found; Recto's pixel
  // view does it to its own copy of the page, so both compare the same bytes)
  function snapConverted(page, Q) {
    if (!page.converted || page._snapped) return page;
    for (let i = 0; i < page.gray.length; i++) if (page.converted[i]) page.gray[i] = Q[page.gray[i]];
    page._snapped = Q;
    page._det = null;
    return page;
  }

  // ---- coloured ink as coverage (docs/LAWS.md §9) ----
  // mupdf composites a coloured pen over white per channel, integer math:
  //   page_c = (65280 − (255 − C_c) · e) >> 8       e = cov + (cov >> 7)
  // so a coloured glyph is the SAME coverage as its black twin, seen through
  // the pen. Recover e from the channels and the black-ink byte is
  // (255 · (256 − e)) >> 8 — the byte every glyph set already holds — and
  // the reader reads coloured text with the sets it has, instead of
  // whitening it away. What is not a pen's ramp (a seal, a multicolour
  // emblem) is whitened as before: the certificate means nothing over it.
  //
  // rgb: bytes with `stride` per pixel (3 = RGB, 4 = RGBA). Returns
  // { gray, converted (1 where a pixel was read as coverage), convertedN,
  //   removed (whitened px), pens: [[r,g,b,count]…], bandLo, bandHi }.
  //
  // THE BAND is what makes a palette page exact. The producer composited the
  // pen over white and quantized the page in COLOUR; a single coverage
  // recovered from a quantized colour is a guess, because several coverages
  // share it. So colourInk reports, per converted pixel, the RANGE of
  // black-ink bytes whose colour the page could have shown there — and the
  // scanner accepts a glyph whose prediction lands in that range (acceptor
  // above). Built per pen by walking its whole ramp e = 0..256, quantizing
  // each predicted colour to the page's OWN colour set (every colour on the
  // page is an entry by construction — the argument quantMap makes for
  // grays), and grouping the coverages that land on the same colour: that
  // group is contiguous, and gray(e) = (255·(256−e))>>8 turns it into a byte
  // range. On a page that was never quantized every ramp colour is distinct,
  // the group is one coverage and the band is one byte — so nothing is
  // loosened where nothing was lost.
  //
  // Pens are the page's own: dark (≥ 128 below white) saturated (spread
  // ≥ 32) colours that occur fully covered at least 20 times, taken darkest
  // first and skipping any colour a darker pen already explains as part of
  // its ramp. Coloured components are what the whitening flood always took
  // (seeds spread ≥ 4, flood through spread ≥ 1); a component is TEXT when
  // one pen explains at least three quarters of its pixels within ±1 per
  // channel (JPEG jitter) — measured bimodal: 0.87–1.0 on every text
  // component of three documents, 0.15 on the DOJ seal — and is converted
  // with that pen; anything else is whitened.
  //
  // pictures: missingPictures' icons, taken off before a colour is looked at. A
  // blue letter that touches the icon is one blob with it, no pen explains the
  // blob, and the letter went with it: `Build.com` read `uild.com`, certified
  // (EFTA00434221). Their colours still count as entries of the page's palette.
  function colourInk(w, h, rgb, stride, indexed = false, pictures = null) {
    const N = w * h;
    const gray = new Uint8Array(N), spread = new Uint8Array(N), converted = new Uint8Array(N);
    let anyCol = false;
    for (let i = 0, o = 0; i < N; i++, o += stride) {
      const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      spread[i] = mx - mn;
      gray[i] = Math.round((r + g + b) / 3);           // neutral / jittered: back to gray
      if (spread[i] >= 4) anyCol = true;
    }
    const icon = pictures?.length ? new Uint8Array(N) : null;
    if (icon) for (const { x, y } of pictures) for (let r = y; r < y + 16; r++) { icon.fill(1, r * w + x, r * w + x + 16); gray.fill(255, r * w + x, r * w + x + 16); }
    if (!anyCol) return { gray, converted, convertedN: 0, removed: 0, pens: [], bandLo: null, bandHi: null };
    const pred = (C, e) => (65280 - (255 - C) * e) >> 8;
    // coverage that best reproduces (r,g,b) under pen C: [e, max channel error]
    const fitE = (C, r, g, b) => {
      let ch = 0, best = 255 - C[0];                   // the channel with the most contrast pins e
      if (255 - C[1] > best) { ch = 1; best = 255 - C[1]; }
      if (255 - C[2] > best) { ch = 2; best = 255 - C[2]; }
      const pv = ch === 0 ? r : ch === 1 ? g : b;
      const e0 = best > 0 ? Math.floor((65280 - 256 * pv) / best) : 0;
      let bestE = 0, bestErr = 1e9;
      for (let e = Math.max(0, e0 - 2); e <= Math.min(256, e0 + 2); e++) {
        const dr = Math.abs(pred(C[0], e) - r), dg = Math.abs(pred(C[1], e) - g), db = Math.abs(pred(C[2], e) - b);
        const err = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
        if (err < bestErr) { bestErr = err; bestE = e; }
      }
      return [bestE, bestErr];
    };
    const hist = new Map();                            // fully covered saturated colours
    for (let i = 0, o = 0; i < N; i++, o += stride)
      if (spread[i] >= 32 && 255 - gray[i] >= 128) {              // (an icon's cells are white here)
        const k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        hist.set(k, (hist.get(k) || 0) + 1);
      }
    const cand = [];
    // 12 fully covered pixels of one colour make a pen (20 until 2026-10-11:
    // a short light-blue word, `blue` in #2e75b6 Georgia 12 pt, has 18 and
    // was whitened from its certified line; on recto-eval's 90 colour pages
    // no other page changes down to 4). Not lower: a thin Courier link's
    // most repeated "fully covered" colour is a partial coverage of its pen,
    // 9 times — a wrong pen.
    for (const [k, c] of hist) if (c >= 12) cand.push({ C: [k >> 16, (k >> 8) & 255, k & 255], c });
    cand.sort((a, b) => (a.C[0] + a.C[1] + a.C[2]) - (b.C[0] + b.C[1] + b.C[2]));
    const pens = [];
    for (const q of cand) if (!pens.some(p => fitE(p.C, q.C[0], q.C[1], q.C[2])[1] <= 1)) pens.push(q);
    // The darkest entry in a quantized primary ramp can be the centre of
    // a bin, e.g. (255,5,5). Treating that as the original pen stretches the
    // entire ramp. Require repeated dark shades on the same primary axis
    // before using its endpoint. Keep arbitrary coloured inks as measured.
    if (indexed) for (const p of pens) {
      const k = p.C.findIndex(v => v >= 254);
      if (k < 0) continue;
      const i = (k + 1) % 3, j = (k + 2) % 3;
      if (p.C[i] !== p.C[j] || p.C[i] > 8) continue;
      const shades = new Set(cand.filter(({ C }) => C[k] >= 254 && C[i] === C[j]).map(({ C }) => C[i]));
      if (shades.size >= 8) p.C = [0, 1, 2].map(ch => ch === k ? 255 : 0);
    }
    // On an indexed page black text can wear a tint. A palette spent on a seal
    // has few grays, and a letter's gray 42 is stored as the nearest entry,
    // (39,45,42): the flood took it for coloured ink and wiped it out of the
    // letter (EFTA00173953: 2,180 unread marks on 69 pages, most of them
    // letters with such holes). A colour that IS the palette's entry for a
    // neutral gray, and near it, starts no coloured component, unless a pen of
    // the page has it on its ramp — the soft edge of coloured text stays that
    // text's. Near: that document's letters wear tints of spread 2 to 7, a
    // palette with hardly a gray in it (an emblem's) has entries of 75.
    const TINT_MAX = 8;
    let tinted = null;
    if (indexed) {
      const palette = new Set();
      for (let o = 0; o < N * stride; o += stride) palette.add((rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2]);
      const spreadOf = c => Math.max(c >> 16, (c >> 8) & 255, c & 255) - Math.min(c >> 16, (c >> 8) & 255, c & 255);
      tinted = new Set([...nearestToGray(palette)].filter(c => spreadOf(c) <= TINT_MAX && !pens.some(p => fitE(p.C, c >> 16, (c >> 8) & 255, c & 255)[1] <= 1)));
    }
    const comp = new Int32Array(N).fill(-1);           // coloured components: the whitening flood's own set
    const penOf = new Map();                           // converted pixel -> the pen that explained it
    const orphans = [];                                // tiny whitened components, revisited below
    const lostCores = [];                              // whitened components with a text's dark core
    const graphics = [], wide = new Set();             // …and the big whitened components
    let removed = 0, convertedN = 0;
    const whitened = new Uint8Array(w * h);      // colour no pen explained (a graphic's) — detectObjects reads it
    const stack = [];
    for (let s0 = 0; s0 < N; s0++) {
      if (spread[s0] < 4 || comp[s0] >= 0 || (icon !== null && icon[s0] === 1)) continue;
      if (tinted && tinted.has((rgb[s0 * stride] << 16) | (rgb[s0 * stride + 1] << 8) | rgb[s0 * stride + 2])) continue;
      const members = [];
      comp[s0] = s0; stack.push(s0);
      while (stack.length) {
        const j = stack.pop(); members.push(j);
        const x = j % w, y = (j / w) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const k = ny * w + nx;
          if (comp[k] < 0 && spread[k] >= 1 && (icon === null || icon[k] === 0)) { comp[k] = s0; stack.push(k); }
        }
      }
      // the one pen that explains this component — judged on its DARK pixels
      // (≥ 64 below white): near white every ramp converges and any pen
      // fits, so a light halo of JPEG chroma noise around black text would
      // pass as "text" under whatever pen the page has (it did, on `email`:
      // its AA pixels came back a byte off and 555 glyphs failed). A text
      // component has a dark core; a component with none is noise or a
      // fringe and is whitened, as before.
      const core = [];
      for (const i of members) if (gray[i] <= 191) core.push(i);
      let bestP = null, bestOk = -1;
      for (const p of pens) {
        let ok = 0;
        for (const i of core) { const o = i * stride; if (fitE(p.C, rgb[o], rgb[o + 1], rgb[o + 2])[1] <= 1) ok++; }
        if (ok > bestOk) { bestOk = ok; bestP = p; }
      }
      if (bestP && core.length >= 4 && bestOk >= 0.75 * core.length) {
        for (const i of members) {
          const o = i * stride;
          const e = fitE(bestP.C, rgb[o], rgb[o + 1], rgb[o + 2])[0];
          gray[i] = (255 * (256 - e)) >> 8;
          converted[i] = 1; convertedN++;
          penOf.set(i, pens.indexOf(bestP));
        }
      } else {
        for (const i of members) { gray[i] = 255; removed++; whitened[i] = 1; }
        if (members.length >= 1024) wide.add(s0);
        // A dense, connected area of many colours that no single pen
        // explains can leave neutral flecks inside its perimeter. Keep
        // its extent for detectObjects, without erasing any other pixels.
        if (indexed && members.length >= 1024) {
          let x0 = w, x1 = 0, y0 = h, y1 = 0;
          const colours = new Set();
          for (const i of members) {
            const x = i % w, y = (i / w) | 0, o = i * stride;
            x0 = Math.min(x0, x); x1 = Math.max(x1, x);
            y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            colours.add((rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2]);
          }
          if (colours.size >= 16 && x1 - x0 >= 32 && y1 - y0 >= 32 &&
              members.length * 3 >= (x1 - x0 + 1) * (y1 - y0 + 1))
            graphics.push({ x0, x1, y0, y1 });
        }
        // (three count unless they lie in one straight strip, which is what a bar
        // leaves of a letter under it: the `:` of `mailto:` cut by a bar)
        if (core.length >= 4 || (core.length === 3 && !core.every(i => ((i / w) | 0) === ((core[0] / w) | 0)) && !core.every(i => i % w === core[0] % w))) lostCores.push(core);
        // …unless it is a DOT. The dark-core rule above needs four dark
        // pixels, and the dot of an 'i', a period or a colon has one or two:
        // on a blue link they were whitened while the word around them was
        // read, so "visacentral.com" came back "v sacentral com". A tiny
        // component beside converted text is that text — the same argument
        // detectObjects' dust rule makes ("an ellipsis dot 10px from the word
        // but 4px from its sibling dot is text") — so it is revisited below
        // with the pen of the ink next to it, and still has to fit that pen.
        // …and an `=`'s lower bar, 18 to 20 pixels of which none is dark enough
        // for a core (164 in a blue pen): it was wiped off the page, and the
        // upper bar alone is no letter. It has to have real ink, so that the
        // halo of a compressed page stays out.
        if (members.length <= 12 || (members.length <= 24 && members.some(i => rgb[i * stride] <= 200 || rgb[i * stride + 1] <= 200 || rgb[i * stride + 2] <= 200))) orphans.push(members);
      }
    }
    // A sign between two spaces is further off: the hyphen of `arrive - about`, the
    // colon of `PHONE :` went from certified lines (2026-12-28). With a dark pixel
    // to fit the pen by, look 12 px along the rows.
    const orphanFits = (C, members) => members.every(i => { const o = i * stride; return fitE(C, rgb[o], rgb[o + 1], rgb[o + 2])[1] <= 1; });
    for (const members of orphans) {
      let pi = -1;                                     // the pen of the nearest converted ink
      const far = members.some(i => gray[i] === 255 && (rgb[i * stride] + rgb[i * stride + 1] + rgb[i * stride + 2]) / 3 <= 191) ? 12 : 3;
      for (const reach of far > 3 ? [3, far] : [3]) for (const i of members) {
        if (pi >= 0) break;
        const x = i % w, y = (i / w) | 0;
        for (let dy = -3; dy <= 3 && pi < 0; dy++) for (let dx = -reach; dx <= reach; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const k = ny * w + nx;
          if (converted[k]) { pi = penOf.get(k); break; }
        }
        if (pi >= 0) break;
      }
      if (pi < 0) continue;
      const C = pens[pi].C;
      if (!orphanFits(C, members)) continue;
      for (const i of members) {
        const o = i * stride;
        gray[i] = (255 * (256 - fitE(C, rgb[o], rgb[o + 1], rgb[o + 2])[0])) >> 8;
        converted[i] = 1; convertedN++; removed--;
        whitened[i] = 0;                               // it is text again: as wiped colour round itself the comma of `Jeffrey,` was a picture's rest to the cleanup, and masked (EFTA00777891)
        penOf.set(i, pi);
      }
    }
    // BLACK WITH A TINT is a bar's body over coloured text (0,0,4 in the row
    // where a bar covers a link by 98 %): beside three black neutral pixels it
    // stays the black it is. Wiped to white it cut the row off its bar.
    if (removed) {
      const back = [];
      for (let i = 0; i < N; i++) {
        if (!whitened[i] || converted[i]) continue;
        const o = i * stride, x = i % w;
        // NO COLOUR OF ITS OWN: spread under 4 is a gray's entry in the palette.
        // Beside neutral ink it is that ink's: 248,248,249 for the 248 in the tip of
        // a `<` is no part of the blue that shows through the bar next to it, only
        // the flood went on into it. Wiped, it refuted the sign (EFTA00670498).
        if (spread[i] < 4 && !wide.has(comp[i])) {
          let kept = false;
          for (let dy = -1; dy <= 1 && !kept; dy++) for (let dx = -1; dx <= 1; dx++) {
            const j = i + dy * w + dx;
            if (x + dx >= 0 && x + dx < w && j >= 0 && j < N && !spread[j] && gray[j] > 0 && gray[j] < 255) { kept = true; break; }
          }
          if (kept) { back.push(i); continue; }
        }
        if (rgb[o] > 40 || rgb[o + 1] > 40 || rgb[o + 2] > 40) continue;
        let black = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy * w + dx;
          if (x + dx >= 0 && x + dx < w && j >= 0 && j < N && !whitened[j] && !converted[j] && gray[j] <= 40) black++;
        }
        if (black >= 3) back.push(i);
      }
      for (const i of back) { const o = i * stride; gray[i] = Math.round((rgb[o] + rgb[o + 1] + rgb[o + 2]) / 3); whitened[i] = 0; removed--; }
    }
    // LOST INK (2026-10-11): a whitened component with a text's dark core
    // (four pixels or more) is colour no pen explains — a word in a colour
    // too rare to be a pen, a thin link whose pen never shows fully covered.
    // Whitened, it left its line certified without it; scanLine counts the
    // core between a line's glyphs as residual (page.lost).
    // …as 2 if it is 30 px tall or more: a logo, a frame, a coloured quote bar. That
    // is no letter and no emoji of the line it stands beside. As 3 if it is only three
    // pixels round a corner: a dot, or the tail of a letter hidden under a bar.
    let lost = null;
    for (const core of lostCores) {
      let top = h, bot = 0;
      for (const i of core) { const y = (i / w) | 0; if (y < top) top = y; if (y > bot) bot = y; }
      const as = bot - top + 1 >= 30 ? 2 : core.length === 3 ? 3 : 1;
      for (const i of core) if (!converted[i] && gray[i] === 255) (lost ??= new Uint8Array(N))[i] = as;
    }
    // ---- the acceptance band (see the header) ----
    let bandLo = null, bandHi = null;
    if (convertedN) {
      bandLo = new Uint8Array(N); bandHi = new Uint8Array(N);
      // the page's own colours, among the pixels that carry any colour at all
      const colours = [], neutrals = [], known = new Set();
      for (let i = 0, o = 0; i < N; i++, o += stride) {
        if (!indexed && !spread[i]) continue;
        const k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        if (!known.has(k)) { known.add(k); (spread[i] ? colours : neutrals).push([rgb[o], rgb[o + 1], rgb[o + 2]]); }
      }
      const grayOf = e => (255 * (256 - e)) >> 8;
      // per pen: quantize its whole ramp to the page's colours, then group
      const rangesOver = cols => {                     // penIndex + ':' + colourKey -> [loByte, hiByte]
        const ranges = new Map();
        pens.forEach((p, pi) => {
          const seen = new Map();
          for (let e = 0; e <= 256; e++) {
            const pr = pred(p.C[0], e), pg = pred(p.C[1], e), pb = pred(p.C[2], e);
            let best = -1, bd = Infinity, bs = 0;
            for (let c = 0; c < cols.length; c++) {
              const C = cols[c];
              const d = (C[0] - pr) * (C[0] - pr) + (C[1] - pg) * (C[1] - pg) + (C[2] - pb) * (C[2] - pb);
              const sum = C[0] + C[1] + C[2];
              if (d < bd || (d === bd && sum < bs)) { bd = d; best = c; bs = sum; }   // ties darker
            }
            if (best < 0) continue;
            const C = cols[best], k = (C[0] << 16) | (C[1] << 8) | C[2];
            const g0 = grayOf(e), r = seen.get(k);
            if (!r) seen.set(k, [g0, g0]);
            else { if (g0 < r[0]) r[0] = g0; if (g0 > r[1]) r[1] = g0; }
          }
          for (const [k, r] of seen) ranges.set(pi + ':' + k, r);
        });
        return ranges;
      };
      // An indexed ramp can end in neutral samples at a glyph's light edge:
      // those are judged over the whole palette, paper included. A pixel that
      // CARRIES colour keeps the range among the colours alone. With the
      // neutrals competing, 253,254,254 beside 254,254,254 and white took one
      // byte in place of three, and links that read exactly lost letters
      // (EFTA00474955 p. 3, 2026-12-26).
      const rangeOf = rangesOver(colours);
      const edgeOf = indexed ? rangesOver(colours.concat(neutrals)) : null;
      for (const [i, pi] of penOf) {
        const o = i * stride, k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        const r = rangeOf.get(pi + ':' + k);
        // a pixel the ramp never lands on is JPEG jitter off the ramp: its
        // band is the byte it was converted to, as before the band existed
        if (r) { bandLo[i] = r[0]; bandHi[i] = r[1]; }
        else { bandLo[i] = gray[i]; bandHi[i] = gray[i]; }
        if (!indexed) continue;
        // Only the immediate fringe of this pen can use its ramp. A
        // neutral pixel elsewhere still has to match the gray palette.
        const x = i % w;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy * w + dx;
          if (x + dx < 0 || x + dx >= w || j < 0 || j >= N ||
              converted[j] || spread[j] || gray[j] < 240 || gray[j] === 255) continue;
          const edge = edgeOf.get(pi + ':' + gray[j] * 0x010101);
          if (!edge || edge[0] < 240) continue;
          converted[j] = 1; convertedN++;
          bandLo[j] = edge[0]; bandHi[j] = edge[1];
        }
      }
    }
    let penAt = null;                                  // the pen each converted pixel was read through, 1 up; 0 = none
    if (penOf.size) { penAt = new Uint8Array(N); for (const [i, pi] of penOf) penAt[i] = pi + 1; }
    return { gray, converted, convertedN, removed, bandLo, bandHi, whitened, lost, graphics, penAt,
      pens: pens.map(p => [p.C[0], p.C[1], p.C[2], p.c]) };
  }

  // ---- a second look at the inks, for rows still open (docs/LAWS.md §9) ----
  // colourInk finds the pens of dark coloured text before a letter is read, from
  // fully covered pixels alone. Three kinds of text escape it: neutral gray, which it
  // leaves to be compared with black letters; colours paler than its pens, which it
  // takes off; and colours whose darkest entry in the palette is not the pen but the
  // mean of its cluster (129 for 128; 32,74,126 for 31,73,125). A row nobody read is
  // looked at again here, word by word, with pens worked out from the row itself.
  // Rows that are read are not on the page this makes, so nothing read can change.
  //
  // WHAT A PEN'S BYTE CAN BE. The colours of the page came as web or Office colours,
  // passed through a PDF with four decimals: byte = trunc(round(v / 255, 4) · 255).
  // 55 of the 256 values cannot occur (measured 2026-12-28: 254 of 268 rows read
  // exactly have the pen of a known colour by this rule, with 3 or 5 decimals 214 and 181).
  const penByte = v => Math.trunc(+(v / 255).toFixed(4) * 255);
  const PEN_BYTES = new Uint8Array(256); for (let v = 0; v < 256; v++) PEN_BYTES[penByte(v)] = 1;
  // Colours mail programs and Office write with, asked first where the palette leaves
  // a choice. A wrong one costs a look: no letter is exact in a wrong pen.
  const KNOWN_PENS = ['1f497d', '365f91', '244061', '17365d', '4f81bd', '943634', '953735', 'c0504d', '2e74b5', '2f5496', '1f3864', '4472c4', '5b9bd5', 'c00000', 'ff0000',
    '0000ee', '0000ff', '0563c1', '954f72', '551a8b', '1155cc', '15c', '2200cc', '0b5394', '0066cc', '0088cc', '003366', '000080', '000066', '800080', '500050', '7030a0', '5856d6', '007aff',
    '002060', '0070c0', '00b050', '008000', '006600', '800000', '990000', 'cc0000', '993366', '222222', '333333', '444444', '555555', '575757', '5f5f5f', '666666', '6d6d6d', '777777', '7f7f7f',
    '808080', '888888', '8c8c8c', '959595', '999999', 'a0a0a0', 'a6a6a6', 'aaaaaa', 'b2b2b2', 'b5b5b5', 'bfbfbf', '212121', '262626', '292929', '3f3f3f', '404040', '4d4d4d', '505050', '595959', '606060']
    .map(h => (h.length === 3 ? [...h].map(c => c + c).join('') : h)).map(h => [0, 2, 4].map(k => penByte(parseInt(h.slice(k, k + 2), 16))));
  const BLACK_PEN = [0, 0, 0];
  const BLACK = 16;                                    // thin black text need not reach 0; the darkest gray anyone writes in is 17
  const penOver = (C, e) => (65280 - (255 - C) * e) >> 8;                  // a pen's channel on white paper at coverage e

  /**
   * otherInks(page, det, quant, open, lines) → null, or { bands, groups, page(pick) }: the open rows
   * ([[top, bot], …]) and the rows of taken-off colour, as ink of other pens.
   *   groups  [{ band, px, x0, x1, kind: 'gray' | 'pale' | 'colour', pens: [[r, g, b], …] }], pens
   *           the ones it can be, likeliest first; for 'colour' the page's own pen is one of them (`own`).
   *           shown: its darkest colour comes back in a word, as a pen's does.  can(pen): could it be this one, a pen another row has proven?  on(x): has it ink in column x?
   *   mask      → the page's mask without the debris on these rows: only what an object covers
   *   page(pick) → the page with group k read through pick[k] (a pen), until the next call, carrying its own
   *           _det (these bands only). Ink of black words stands as it is.
   * quant: the page's palette map or null: without one the page was never reduced, and a
   * pen's colour has to be there to the byte.
   */
  function otherInks(page, det, quant, open, lines = open.map(([top, bot]) => ({ top, bot, set: null, glyphs: [] }))) {
    const { w, h } = page, N = w * h, rgb = page.rgb ?? null;
    if (!rgb && (page.converted || page.whitened)) return null;              // coloured ink, and its colours not at hand
    const colourOf = i => (rgb ? rgb[3 * i] << 16 | rgb[3 * i + 1] << 8 | rgb[3 * i + 2] : page.gray[i] * 0x010101);
    // the ink to look at: what is open, and colour taken off that could be text
    const ink = new Uint8Array(N);                                           // 1 as it is, 2 taken off
    const rowsOpen = new Uint8Array(h); for (const [a, b] of open) rowsOpen.fill(1, a, b);
    const wiped = page.lost ? wipedPieces(page, det) : [], rowsWiped = wiped.length ? wipedRows(page, det, lines).map(r => [r.top, r.bot]) : [];
    const cleaned = det.mask, mask = cleaned._debris?.length ? Object.assign(cleaned.slice(), { _rows: cleaned._rows, _edge: cleaned._edge, _edgeV: cleaned._edgeV }) : cleaned;
    for (const [a, b] of open) for (let i = a * w; i < b * w; i++) if (page.gray[i] !== 255 && !mask[i]) ink[i] = 1;
    if (!open.length && !rowsWiped.length) return null;
    const wanted = p => { for (let y = p.y0; y <= p.y1; y++) if (rowsOpen[y]) return true; return rowsWiped.some(([a, b]) => p.y0 >= a && p.y1 < b); };
    const pieces = wiped.filter(p => !p.spill && wanted(p));
    for (const p of pieces) for (const i of p.px) if (!mask[i]) ink[i] = 2;
    // WHAT THE CLEANUP TOOK FOR DEBRIS IS INK AGAIN ON THESE ROWS (2026-12-29). It was judged without the letters
    // that had been wiped round it, and by black ink's measure: the `1` of `373-3313` was the rest of a wiped
    // shape, the comma after `ETC` a speck in a coloured picture, a full stop in #888888 too pale for a dot. It comes
    // back up to 30 px from the row's own ink; further off it can be a map's (EFTA01076908 p22). Taller than a
    // line it is a picture's, as in wipedPieces.
    const off = i => page.whitened?.[i] && page.gray[i] === 255;
    for (const [a, b] of [...open, ...rowsWiped]) {
      let x0 = w, x1 = -1;
      for (let i = a * w; i < b * w; i++) if (ink[i]) { const x = i % w; if (x < x0) x0 = x; if (x > x1) x1 = x; }
      if (x1 >= x0) for (const d of cleaned._debris ?? []) {
        // (up to 8 rows above a sign that stands alone, over its ink: the dot of a `;`)
        if (d.y1 < a - (x1 - x0 < 12 && d.x1 >= x0 && d.x0 <= x1 ? 8 : 0) || d.y0 >= b || d.y1 - d.y0 >= 24 || d.x1 < x0 - 30 || d.x0 > x1 + 30) continue;
        const px = []; let darkest = 255, beside = 256;
        for (let k = 0; k < d.runs.length; k += 3) for (let i = d.runs[k] * w + d.runs[k + 1]; i <= d.runs[k] * w + d.runs[k + 2]; i++) px.push(i);
        // (a grayish crumb of a letter whose other pixels were taken off is of that letter's pen, not a gray word:
        // it touches them, and is no darker than they are)
        const mean = i => (rgb[3 * i] + rgb[3 * i + 1] + rgb[3 * i + 2]) / 3;
        if (page.whitened && !px.some(i => page.converted?.[i])) for (const i of px) { darkest = Math.min(darkest, mean(i)); for (let dy = -w; dy <= w; dy += w) for (let dx = -1; dx <= 1; dx++) if (off(i + dy + dx)) beside = Math.min(beside, mean(i + dy + dx)); }
        const crumb = darkest >= beside;
        for (const i of px) { mask[i] = 0; ink[i] = crumb ? 2 : 1; }
      }
    }
    // …with its dots, commas and thin strokes, which have no dark pixel to be known by, and
    // those of the open rows: a pale `|` between two words is part of the row (EFTA00777891)
    if (page.whitened && page.rgb) {
      const reach = new Uint8Array(N);
      for (const p of pieces) {
        for (let y = Math.max(0, p.y0 - 6); y <= Math.min(h - 1, p.y1 + 6); y++) reach.fill(1, y * w + Math.max(0, p.x0 - 16), y * w + Math.min(w, p.x1 + 17));
      }
      for (const [a, b] of open) {
        let x0 = w, x1 = -1;
        for (let i = a * w; i < b * w; i++) if (ink[i]) { const x = i % w; if (x < x0) x0 = x; if (x > x1) x1 = x; }
        for (let y = a; y < b && x1 >= x0; y++) reach.fill(1, y * w + Math.max(0, x0 - 30), y * w + Math.min(w, x1 + 31));
      }
      const free = i => page.whitened[i] && page.gray[i] === 255 && !mask[i] && !ink[i], big = new Uint8Array(N);
      for (let s = reach.indexOf(1); s >= 0 && s < N; s++) {
        if (!reach[s]) { s = reach.indexOf(1, s) - 1; if (s < 0) break; continue; }
        if (big[s] || !free(s) || page.lost?.[s]) continue;
        const px = [s]; big[s] = 1; let y0 = h, y1 = 0, core = false;
        for (let k = 0; k < px.length; k++) {
          const x = px[k] % w, y = (px[k] - x) / w; if (y < y0) y0 = y; if (y > y1) y1 = y;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const j = px[k] + dy * w + dx; if (x + dx < 0 || x + dx >= w || j < 0 || j >= N || big[j] || !free(j)) continue; if (page.lost?.[j]) core = true; big[j] = 1; px.push(j); }
        }
        // (with a dark core it is a piece wipedPieces has judged; all but white it is a letter's edge on an open
        // row, and beyond the row a pixel the palette step moved)
        const faint = px.every(i => Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]) >= 244);
        if (!core && y1 - y0 < 24 && !(faint && !(rowsOpen[y0] && rowsOpen[y1]))) for (const i of px) ink[i] = 2;
      }
    }
    const only = { w, h, gray: ink.map(v => (v ? 0 : 255)) };
    const wordsOf = ([top, bot]) => {                                        // columns of ink with no gap of 4 px: [x0, x1]
      const col = new Uint8Array(w), out = [];
      for (let y = top; y < bot; y++) for (let x = 0, i = y * w; x < w; x++, i++) if (ink[i]) col[x] = 1;
      for (let x = 0, from = -1, gap = 0; x <= w; x++) {
        if (x < w && col[x]) { if (from < 0) from = x; gap = 0; } else if (from >= 0 && (++gap > 3 || x === w)) { out.push([from, x - gap]); from = -1; }
      }
      return out;
    };
    // Rows of text only. A panel's gray or a picture is no pen's: 60 rows and more, or a
    // stretch of 20 px and more, 8 rows high or of 200 px, of which one colour is over half,
    // or one almost white a quarter (the commonest one of a word is its pen, a fifth of its
    // ink, a bold one's a third). Its own rows count, not the band's: a piece of the underline of a blank on
    // the row of a link is one row high, and the link was not looked at for it (EFTA01141310 p1)
    const flat = ([top, bot], [x0, x1]) => {
      if (x1 - x0 < 20) return false;
      const n = new Map(); let all = 0, most = 0, which = 0, y0 = bot, y1 = top;
      for (let y = top; y < bot; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) if (ink[i]) { y0 = Math.min(y0, y); y1 = y; const c = colourOf(i), m = (n.get(c) ?? 0) + 1; n.set(c, m); all++; if (m > most) { most = m; which = c; } }
      return (most * 2 > all && (y1 - y0 >= 7 || most >= 200)) || (most * 4 > all && all >= 100 && Math.min(which >> 16, which >> 8 & 255, which & 255) >= 225);
    };
    // …nor a row cut out of an object: letters on a panel, whose own rows are masked above and below,
    // or among whose letters a third of the cells is
    const cutOut = ([top, bot], W) => {
      let cells = 0, under = 0;
      for (const [x0, x1] of W) for (let y = top; y < bot; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) { cells++; if (mask[i] === 1 || mask[i] === 2) under++; }
      if (under * 3 > cells) return true;
      if (top < 1 || bot >= h) return false;
      let n = 0, a = 0, b = 0;
      for (const [x0, x1] of W) for (let x = x0; x <= x1; x++) { n++; if (mask[(top - 1) * w + x]) a++; if (mask[bot * w + x]) b++; }
      return a * 2 > n && b * 2 > n;
    };
    const all = findBands(only, null).filter(([a, b]) => b - a <= 60).map(b => [b, wordsOf(b)]).filter(([b, W]) => !W.some(x => flat(b, x)) && !cutOut(b, W));
    const bands = all.map(([b]) => b), groups = [];
    // most open rows are black: nothing to look at then, and nothing spent
    const inked = ([a, b], W) => {
      for (let i = a * w; i < b * w; i++) if (ink[i] === 2 || (ink[i] && page.converted?.[i] && page.penAt?.[i])) return true;
      return W.some(([x0, x1]) => { for (let y = a; y < b; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) if (ink[i] && page.gray[i] <= BLACK) return false; return true; });
    };
    if (!all.some(([b, W]) => inked(b, W))) return null;

    const palette = quant ? pagePalette(page) : null;
    if (quant && !palette) return null;
    const keyOf = palette ? i => palette.index[i] : colourOf;
    const keyOfPen = palette ? (r, g, b) => palette.nearest(liqLut[r], liqLut[g], liqLut[b]) : (r, g, b) => r << 16 | g << 8 | b;
    const rgbOf = palette ? k => { const c = palette.colours[k]; return [c >> 16, c >> 8 & 255, c & 255]; } : k => [k >> 16, k >> 8 & 255, k & 255];
    // a pen's ramp as the page shows it: colour -> the black-ink bytes it stands for
    const ramps = new Map();
    const rampOf = C => {
      const id = C.join(); let m = ramps.get(id);
      if (!m) {
        ramps.set(id, m = new Map());
        const ties = [];
        for (let e = 0; e <= 256; e++) {
          const c = [penOver(C[0], e), penOver(C[1], e), penOver(C[2], e)], v = (255 * (256 - e)) >> 8;
          const [k, ...also] = palette ? palette.tied(liqLut[c[0]], liqLut[c[1]], liqLut[c[2]]) : [keyOfPen(...c)], r = m.get(k);
          if (!r) m.set(k, [v, v]); else { if (v < r[0]) r[0] = v; if (v > r[1]) r[1] = v; }
          for (const q of also) ties.push([q, v]);
        }
        // Two entries equally near: the page can have either. But a range has no holes: a tie at 249 and one at 251
        // say nothing for 250, so a tie only makes a range longer by the next byte
        for (let more = true; more;) {
          more = false;
          for (const [k, v] of ties) { const r = m.get(k); if (!r) { m.set(k, [v, v]); more = true; } else if (v === r[0] - 1) { r[0] = v; more = true; } else if (v === r[1] + 1) { r[1] = v; more = true; } }
        }
      }
      return m;
    };

    const pick = (d, more, own = null) => {                                  // the pens a darkest colour can stand for
      const out = [], add = C => { if (!out.some(q => q.join() === C.join())) out.push(C); };
      const same = C => keyOfPen(C[0], C[1], C[2]) === d, c = rgbOf(d), near = C => Math.abs(C[0] - c[0]) + Math.abs(C[1] - c[1]) + Math.abs(C[2] - c[2]);
      const known = KNOWN_PENS.filter(C => near(C) <= 24 && same(C)).sort((a, b) => near(a) - near(b));
      known.forEach(add);
      if (own) add(own);
      if (!palette) add(c);
      else if (Math.max(...c) - Math.min(...c) <= 8) {                       // (a gray can wear a tint in a palette)
        const g = Math.round((c[0] + c[1] + c[2]) / 3), cell = []; for (let v = Math.max(0, g - 12); v <= Math.min(255, g + 12); v++) if (PEN_BYTES[v] && same([v, v, v])) cell.push([v, v, v]);
        cell.sort((a, b) => near(a) - near(b)).forEach(add);
      } else add(c.map(v => (PEN_BYTES[v] ? v : v - 1)));                    // (no two bytes in a row are impossible)
      for (const C of more) add(C);
      return out;
    };
    const grays = KNOWN_PENS.filter(C => C[0] === C[1] && C[1] === C[2]).map(C => C[0]);
    const spanOf = px => { let x0 = w, x1 = 0; for (const i of px) { const x = i % w; if (x < x0) x0 = x; if (x > x1) x1 = x; } return { x0, x1 }; };
    const piecesOf = px => {
      const left = new Set(px), out = [];
      for (const s of px) {
        if (!left.delete(s)) continue;
        const piece = [s];
        for (let k = 0; k < piece.length; k++) { const x = piece[k] % w; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const j = piece[k] + dy * w + dx; if (x + dx >= 0 && x + dx < w && left.delete(j)) piece.push(j); } }
        out.push(piece);
      }
      return out;
    };
    const words = [];                                                        // the neutral ones, of every row
    bands.forEach(([top, bot], band) => {
      // colour read already: one group for each of the page's pens
      const byPen = new Map(), off = [], colour = i => ink[i] === 1 && page.converted?.[i] && page.penAt?.[i];
      for (let i = top * w; i < bot * w; i++) {
        if (ink[i] === 2) off.push(i); else if (colour(i)) { const p = page.penAt[i]; (byPen.get(p) ?? byPen.set(p, []).get(p)).push(i); }
      }
      // neutral ink, word by word, since one row can hold black, gray and a link. Beside
      // coloured ink a pixel almost white is that ink's edge
      for (const [x0, x1] of all[band][1]) {
        const px = [], edge = []; let d = 256;
        for (let y = top; y < bot; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) {
          if (ink[i] !== 1 || colour(i)) continue;
          let p = 0;
          if (byPen.size && page.gray[i] >= 240) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const j = i + dy * w + dx; if (!p && j >= 0 && j < N && colour(j)) p = page.penAt[j]; }
          if (p) { edge.push([i, p]); continue; }
          if (page.converted?.[i]) continue;                                 // a fringe colourInk has found
          px.push(i); if (page.gray[i] < d) d = page.gray[i];
        }
        for (const [i, p] of edge) byPen.get(p).push(i);
        if (px.length) words.push({ band, px, x0, x1, d, n: px.reduce((n, i) => n + (page.gray[i] === d ? 1 : 0), 0) });
      }
      for (const [p, px] of byPen) {
        const own = page.pens[p - 1].slice(0, 3);
        groups.push({ band, px, ...spanOf(px), kind: 'colour', at: p, pens: pick(keyOfPen(own[0], own[1], own[2]), [], own) });
      }
      // colour taken off that a pen of this row explains is that pen's: a thin stroke of it, a dot
      const here = groups.filter(g => g.band === band && g.kind === 'colour'), left = [];
      for (const piece of off.length ? piecesOf(off) : []) {
        const g = here.find(g => { const m = rampOf(g.pens[0]); return piece.every(i => m.has(keyOf(i)) || Math.min(...rgbOf(keyOf(i))) >= 240); });   // (almost white, the step can have moved it)
        (g ? g.px : left).push(...piece);
      }
      // the rest: its darkest colour that comes back is the pen, for as much as it explains
      for (let round = 0, rest = left; rest.length && round < 4; round++) {
        const n = new Map(); for (const i of rest) n.set(keyOf(i), (n.get(keyOf(i)) ?? 0) + 1);
        const least = Math.max(2, Math.min(6, rest.length / 60)), dark = [...n].filter(([, c]) => c >= least).map(([k]) => k).sort((a, b) => { const p = rgbOf(a), q = rgbOf(b); return p[0] + p[1] + p[2] - q[0] - q[1] - q[2]; })[0];
        // a dot has no colour twice: it can only be of a pen the page has already
        const theirs = dark === undefined ? (page.pens ?? []).map(p => p.slice(0, 3)).filter(C => rest.every(i => rampOf(C).has(keyOf(i)))) : [];
        if (dark === undefined && !theirs.length) break;
        const pens = dark === undefined ? theirs : pick(dark, []), ramp = rampOf(pens[0] ?? rgbOf(dark)), mine = [], others = [];
        // piece by piece: a pixel the palette step moved off the ramp is still its letter's
        for (const piece of piecesOf(rest)) (piece.filter(i => ramp.has(keyOf(i))).length >= 0.75 * piece.length ? mine : others).push(...piece);
        if (mine.length && pens.length) groups.push({ band, px: mine, ...spanOf(mine), kind: 'pale', pens });
        rest = others;
      }
    });
    // A word shows its pen where its darkest gray comes back; one that has it once or
    // twice, or is too short, is of the darker pen such a word shows: in its row, the
    // nearest first, else the darkest of its row, else on the page. (Four levels are the palette's.)
    const full = g => g.n >= 3 && g.x1 - g.x0 >= 12, away = (g, o) => Math.max(o.x0 - g.x1, g.x0 - o.x1), byGray = new Map();
    for (const g of words) {
      if (g.d <= BLACK) continue;
      const here = words.filter(o => o !== g && o.band === g.band && o.d <= g.d);
      const from = full(g) ? here.filter(o => o.d > BLACK && g.d - o.d <= 4).sort((a, b) => a.d - b.d)[0] ?? g
        : here.filter(o => full(o) && (g.d - o.d <= 60 || g.x1 - g.x0 < 12)).sort((a, b) => away(g, a) - away(g, b))[0]
          ?? here.filter(o => o.d > BLACK && g.d - o.d <= 30).sort((a, b) => a.d - b.d)[0]
          ?? words.filter(o => full(o) && o.d > BLACK && o.d <= g.d && g.d - o.d <= 60).sort((a, b) => b.d - a.d)[0] ?? g;
      if (from.d <= BLACK) continue;                                            // a black word's comma
      const k = keyOf(from.px.find(i => page.gray[i] === from.d)), id = g.band + ':' + k, group = byGray.get(id) ?? byGray.set(id, { band: g.band, k, words: [], shown: false }).get(id);
      group.words.push(g); if (full(from)) group.shown = true;
    }
    for (const { band, k, words: W, shown } of byGray.values()) {
      const c = rgbOf(k), v = Math.round((c[0] + c[1] + c[2]) / 3), px = W.flatMap(g => g.px), darker = grays.filter(q => q <= v && q >= v - 26).sort((a, b) => b - a).slice(0, 2).map(q => [q, q, q]);
      // never fully covered, the pen is darker than what shows; and a known gray one or two
      // levels under the darkest entry is the likelier pen, the entry being a cluster's mean
      const first = darker[0] && (!shown || v - darker[0][0] <= 2) ? [darker[0]] : [], pens = [...first, ...pick(k, shown ? darker : [])];
      groups.push({ band, px, ...spanOf(px), kind: 'gray', pens: pens.filter((C, i) => pens.findIndex(D => D.join() === C.join()) === i), least: shown ? v - 4 : v - 40, shown });
    }
    // a word may show a gray three times that is not yet its pen: the next guess is the darker one its row has
    const first = groups.map(g => g.pens[0]);
    groups.forEach((g, k) => {
      if (g.kind !== 'gray') return;
      const darker = groups.map((o, j) => [o, first[j]]).filter(([o, C]) => o !== g && o.kind === 'gray' && o.band === g.band && C && first[k] && C[0] < first[k][0] && first[k][0] - C[0] <= 30).map(([, C]) => C).sort((a, b) => b[0] - a[0])[0];
      if (darker) g.pens = [g.pens[0], darker, ...g.pens.slice(1).filter(C => C[0] !== darker[0])];
    });
    for (let k = groups.length - 1; k >= 0; k--) if (!groups[k].pens.length) groups.splice(k, 1);
    if (!groups.length) return null;
    // What lies in a rule's pad (mask 4) is no band's ink, but a letter's all the same: the dot of
    // a link stands with seven of its nine pixels in the pad of the underline. It goes through
    // the pen of the word above it, or the dot is refused for want of evidence.
    for (const g of groups) {
      const [top, bot] = bands[g.band]; g.pads = [];
      const near = new Uint8Array(w); for (const i of g.px) near.fill(1, Math.max(0, i % w - 3), Math.min(w, i % w + 4));
      for (let y = Math.max(0, top - 6); y < Math.min(h, bot + 6); y++) for (let x = 0, i = y * w; x < w; x++, i++) {
        if (mask[i] !== 4 || !near[x]) continue;
        const taken = page.gray[i] === 255, conv = page.converted?.[i] ? page.penAt?.[i] ?? 0 : 0;
        const wiped = taken && page.whitened?.[i] === 1;
        if (g.kind === 'colour' ? conv === g.at || wiped : g.kind === 'gray' ? !taken && !page.converted?.[i] : wiped) g.pads.push(i);
      }
    }
    const own = new Set([BLACK_PEN.join(), ...(page.pens ?? []).map(p => p.slice(0, 3).join())]);      // found by colourInk, from fully covered pixels: proven as they are
    for (const g of groups) {
      g.own = own; g.shown ??= true;
      // (beside black words it can be black's own: a whole letter of one can wear a tint, `4f4f4e` in the stems of an `N`)
      g.byBlack = g.kind === 'pale' && words.some(o => o.band === g.band && o.d <= BLACK);
      if (g.byBlack) g.pens = [...g.pens.slice(0, 2), BLACK_PEN, ...g.pens.slice(2)];
      const cols = new Uint8Array(w); for (const i of g.px) cols[i % w] = 1;
      g.on = x => x >= 0 && x < w && cols[x] === 1;
      g.can = C => { if (g.least !== undefined && (C[0] !== C[1] || C[1] !== C[2] || C[0] < g.least)) return false; const m = rampOf(C); let n = 0; for (const i of g.px) if (m.has(keyOf(i))) n++; return n >= 0.9 * g.px.length; };
    }

    // (one set of planes, written anew each time: a page this gives is done with when the next is asked for)
    const planes = Array.from({ length: 7 }, () => new Uint8Array(N));
    const build = chosen => {
      const [gray, converted, bandLo, bandHi, penAt, lost, taken] = planes, whitened = page.whitened ? taken : null;
      gray.fill(255); for (const p of [converted, bandLo, bandHi, penAt]) p.fill(0);
      if (page.lost) lost.set(page.lost); else lost.fill(0);
      if (whitened) whitened.set(page.whitened);
      const pens = (page.pens ?? []).map(p => p.slice()), at = new Map();
      const near = new Uint8Array(h); groups.forEach((g, k) => { if (chosen[k]) near.fill(1, Math.max(0, bands[g.band][0] - 40), Math.min(h, bands[g.band][1] + 40)); });
      for (let y = 0; y < h; y++) if (near[y]) for (let i = y * w; i < (y + 1) * w; i++) {
        if (mask[i]) { gray[i] = page.gray[i]; if (page.converted?.[i]) { converted[i] = page.converted[i]; bandLo[i] = page.bandLo[i]; bandHi[i] = page.bandHi[i]; penAt[i] = page.penAt?.[i] ?? 0; } continue; }
        if (ink[i] !== 1) continue;
        gray[i] = page.gray[i];
        if (page.converted?.[i]) { converted[i] = page.converted[i]; bandLo[i] = page.bandLo[i]; bandHi[i] = page.bandHi[i]; penAt[i] = page.penAt?.[i] ?? 0; }
      }
      groups.forEach((g, k) => {
        const C = chosen[k]; if (!C) return;
        const ramp = rampOf(C), id = C.join();
        if (!at.has(id)) { pens.push([...C, g.px.length]); at.set(id, pens.length); }
        for (const i of g.pads) {
          const r = ramp.get(keyOf(i));
          if (r) { converted[i] = 1; penAt[i] = at.get(id); bandLo[i] = r[0]; bandHi[i] = r[1]; gray[i] = Math.min(254, (r[0] + r[1]) >> 1); }
        }
        for (const i of g.px) {
          const r = ramp.get(keyOf(i));
          converted[i] = 1; penAt[i] = at.get(id);
          if (r) { bandLo[i] = r[0]; bandHi[i] = r[1]; gray[i] = Math.min(254, (r[0] + r[1]) >> 1); }
          else {
            // a colour this pen cannot give: the nearest byte, and a range no byte is in. Only the redrawn palette step can explain it
            const c = colourOf(i), a = c >> 16, b = c >> 8 & 255, z = c & 255; let bd = 1e9, bv = 254;
            for (let e = 0; e <= 256; e++) { const q = Math.abs(penOver(C[0], e) - a) + Math.abs(penOver(C[1], e) - b) + Math.abs(penOver(C[2], e) - z); if (q < bd) { bd = q; bv = (255 * (256 - e)) >> 8; } }
            bv = Math.max(1, Math.min(253, bv)); gray[i] = bv; bandLo[i] = bv + 1; bandHi[i] = bv - 1;
          }
          if (ink[i] === 2) { lost[i] = 0; whitened[i] = 0; }
        }
      });
      // what no pen was found for is ink the row does not explain
      for (let y = 0; y < h; y++) if (near[y]) for (let i = y * w; i < (y + 1) * w; i++) if (ink[i] === 2 && !converted[i] && !lost[i]) lost[i] = 1;
      const out = { ...page, gray, converted, bandLo, bandHi, penAt, pens, lost, whitened, _wiped: undefined };
      out._det = { gray, mask, objects: det.objects, bands: findBands(out, mask), part: true, quant: null };
      return out;
    };
    // does this pen, where it covers as black ink of `byte` does, give the colour pixel i has?
    const gives = (C, i, byte) => { const r = rampOf(C).get(keyOf(i)); return r !== undefined && byte >= r[0] && byte <= r[1]; };
    return { bands, groups, mask, black: BLACK_PEN, gives, page: build, taken: pieces.length };
  }

  // Does a redaction box separate two consecutive glyphs? `boxes` are a
  // line's padded [x0, x1] redaction rects (L.boxes). The box must START
  // between the two pens and REACH past the previous glyph's advance — a
  // quote flush against a bar overlaps the bar by half a pixel and a clipped
  // glyph's advance runs on under it, so "the box fits inside the gap" (the
  // old test) failed exactly on the lines that matter and left runs of
  // measured spaces where the bar is. Callers split the line's text here:
  // Recto into two boxes, the transcripts into one separator space.
  // The bar's own left edge (bx[0] + 2 — L.boxes are padded) is what must
  // lie between the pens: a left-clipped glyph's pen sits within 2 px of
  // the bar, and the padded edge would fall before it.
  function boxBetween(boxes, prev, next) {
    return boxes.some(bx => bx[0] + 2 >= prev.pen && bx[0] + 2 < next.pen && bx[1] > prev.pen + prev.adv);
  }

  const api = { unionSets, quantMap, rgbQuantMap, detectObjects, barShapes, findBands, anchorGroups, boxBetween,
    CHAIN_PROBES, scanLine, probeBaseline, spaceCalib, readPage, colourInk, snapConverted, pagePalette, producerPalette, missingPictures, MISSING_PICTURE,
    wipedRows, withWiped, crossed, account, withAccount, otherInks, penByte };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OCREngine = api;
})(typeof self !== 'undefined' ? self : this);
