// Shared page scanner for the CLI and browser. Callers load pixels and glyphs, choose pools
// and retries, and format results. The engine returns { lines, objects }. Check clean on the
// final line. Matching accounts for composition, palette changes and object masks. For black
// ink, dst = (dst·(256−e))>>8 where e = cov + (cov>>7).
(function (root) {
  'use strict';

  // A union pool lets one line mix fonts. Use each glyph's lin flag for composition. Exact
  // pixels alone cannot always distinguish faces.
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

  // Map predicted grays to the nearest available page gray, preferring darker ties
  // (email.pdf p1). Keep canvases unquantized because the producer maps only the final
  // result. exclude omits recovered coverage bytes (page.converted) so the reader and pixel
  // viewer use the same palette.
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

  // Match RGB before rounding. Nearly neutral entries like (60,60,61) can change the nearest
  // colour. Map grays 0–255 to 0xrrggbb, preferring darker ties. Require a palette with
  // white paper.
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

  // Can this pixel accept the predicted byte (LAWS §2)? Compare gray through the palette
  // (§4). Colour can represent several coverages (§9). Use the inclusive bandLo…bandHi
  // interval. If the page is darker, a later glyph may still explain it.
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

  // Browser missing-picture icon (docs/LAWS.md §16). The same 16×16 pixels appeared in 25
  // prints across 12 documents below 256 colours. At 256 colours the palette can change
  // them.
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
  /** missingPictures(page) → [{x, y}]. Match all 256 pixels exactly, directly or through the
   * page palette. Keep any unexplained image as ink. */
  function missingPictures(page) {
    const { w, h, rgb } = page, found = [];
    if (!rgb) return found;
    const green = i => rgb[i + 1] > rgb[i] + 40 && rgb[i + 1] > rgb[i + 2] + 40;
    const at = (x, y) => { const i = 3 * (y * w + x); return rgb[i] << 16 | rgb[i + 1] << 8 | rgb[i + 2]; };
    // Preliminary check. Allow 40 levels per channel. The palette step moves one by at most 28.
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
    // Green covers columns 4–7 on rows 11–14, so a 4×4 sampling grid hits the hill.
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

  // Non-text objects
  /** Most frequent byte over [from, to), used to estimate rule colour. */
  function shadeOf(gray, from, to) {
    const n = new Map(); let shade = 255, most = 0;
    for (let i = from; i < to; i++) { const v = gray[i], c = (n.get(v) ?? 0) + 1; n.set(v, c); if (c > most) { most = c; shade = v; } }
    return shade;
  }
  // Group long horizontal runs into rules (up to four rows) or boxes. Mask them for band
  // detection. Padding can still contain text.
  function detectObjects(page) {
    const { w, h, gray } = page;
    // Track horizontal and vertical runs together to read the page once. Light rules start
    // at gray 160 and vary by at most eight levels. A 40 px uniform run is unlikely in text
    // because glyphs span about 15 rows and edges vary in shade.
    const rows = [];                                      // long dark runs + light rules, per row
    const shortRuns = [];                                 // contiguous dark runs ≥9 px. Only 9–39 px can start a stack.
    const vcols = [];                                     // vertical dark runs + light rules
    const vdS = new Int32Array(w).fill(-1), vdGap = new Int32Array(w);
    const vlS = new Int32Array(w).fill(-1), vlMn = new Int32Array(w), vlMx = new Int32Array(w);
    const shortV = [];                                    // possible quote bars, one shade over 15–39 px
    // Check the 15 px minimum before calling. Most short runs are letter edges.
    const lightEnds = (x, y) => {
      if (y - vlS[x] >= 40) vcols.push({ x, y0: vlS[x], y1: y });
      else if (vlMn[x] === vlMx[x]) shortV.push({ x, y0: vlS[x], y1: y, short: true });
    };
    // Skip four white bytes together only when row scans are idle. Dark runs can bridge one
    // white pixel. The bitset tracks columns that still need closing.
    const len = w * h;
    let wsrc = gray;
    if (gray.byteOffset & 3) { wsrc = new Uint8Array((len + 3) & ~3); wsrc.set(gray); }
    const words = new Uint32Array(wsrc.buffer, wsrc.byteOffset, len >> 2);
    const colAct = new Uint32Array((w + 31) >> 5);        // superset of columns with open runs
    // Save raw ink runs (gray <255) for dust detection. aX0 and aX1 include both ends, aY is
    // the row and aMin the darkest byte.
    let aCap = 4096, nRaw = 0;
    let aX0 = new Int32Array(aCap), aX1 = new Int32Array(aCap),
      aY = new Int32Array(aCap), aMin = new Int32Array(aCap);
    const aGrow = () => { aCap *= 2;
      const g2 = (a) => { const b = new Int32Array(aCap); b.set(a); return b; };
      aX0 = g2(aX0); aX1 = g2(aX1); aY = g2(aY); aMin = g2(aMin); };
    // Keep repeated signs on paper. They can span 40 px across 1 px gaps and went missing in
    // 119 of 3,619 certified documents. Treat 16 px within six levels as a stroke and
    // uniform dots 1–2 px wide as a dotted rule. Between `-=*~+` signs, ink reached at most
    // 62% of peak across sets. Allow 64%. Stronger continuous strokes need seams to count as
    // typed.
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
          // Close on the first white pixel so the fast path cannot skip an open run.
          if (v < 255) { if (aO < 0) { aO = x; aMn = v; } else if (v < aMn) aMn = v; }
          else if (aO >= 0) {
            if (nRaw === aCap) aGrow();
            aX0[nRaw] = aO; aX1[nRaw] = x - 1; aY[nRaw] = y; aMin[nRaw] = aMn; nRaw++;
            aO = -1;
          }
          const dark = x < w && v < 160;
          if (dark) { if (dS < 0) dS = x; dGap = 0; }
          // Close at the sentinel. A full-width separator has only one trailing blank
          // (EFTA01987274 y218).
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
          else if (vdS[x] >= 0 && (++vdGap[x] > 1 || !rowLive)) {   // Close at the sentinel row.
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
    // Check all 1–3 rows of a possible typed underscore, including pale edges. Times rows at
    // gray 51 and 115 disappeared on 36 lines across 24 certified documents. A comma or
    // slash may touch the end. Ignore adjoining bars when testing for paper so `Name:
    // ____███` keeps its blank.
    if (rows.length) {
      const black = (x, y) => { if (y < 0 || y >= h || gray[y * w + x] > 24) return false; let n = 1; for (const d of [-w, w]) for (let i = y * w + x + d; n < 5 && i >= 0 && i < len && gray[i] <= 24; i += d) n++; return n >= 5; };
      // Include soft sides and end rows in the bar.
      const known = new Uint8Array(len);                 // (asked often: 1 no, 2 yes)
      const bar = (x, y) => { const i = y * w + x; if (!known[i]) { known[i] = 1; for (let v = y - 1; v <= y + 1; v++) for (let u = x - 1; u <= x + 1; u++) if (u >= 0 && u < w && black(u, v)) known[i] = 2; } return known[i] === 2; };
      const paper = (y, x0, x1) => { if (y < 0 || y >= h) return true; for (let x = x0; x < x1; x++) if (gray[y * w + x] !== 255 && !bar(x, y)) return false; return true; };
      const signs = [...signRows], asked = new Set();
      for (const r of rows) {
        let mid = (r.x0 + r.x1) >> 1;
        if (bar(mid, r.y)) {                             // midpoint of the longest piece beside bars
          let most = 0; for (let x = r.x0, from = -1; x <= r.x1; x++) { if (x < r.x1 && !bar(x, r.y)) { if (from < 0) from = x; } else if (from >= 0) { if (x - from > most) { most = x - from; mid = (from + x) >> 1; } from = -1; } }
          if (most < 14) continue;
        }
        // Stop at the next bar. Otherwise 40 underscores above it can read as 20
        // (EFTA00338580).
        let top = r.y, bot = r.y + 1; while (r.y - top < 3 && top > 0 && gray[(top - 1) * w + mid] < 255 && !bar(mid, top - 1)) top--; while (bot - top < 4 && bot < h && gray[bot * w + mid] < 255 && !bar(mid, bot)) bot++;
        for (let y = top; bot - top < 4 && y < bot; y++) {
          const off = y * w; let a = mid, b = mid + 1; if (gray[off + mid] > 243) continue;
          while (a > 0 && gray[off + a - 1] < 255) a--; while (b < w && gray[off + b] < 255) b++;
          if (asked.has(off + a)) continue; asked.add(off + a);
          const from = a, to = b; while (a < b && bar(a, y)) a++; while (b > a && bar(b - 1, y)) b--;
          let s = typedStroke(gray, w, y, a, b, i => bar(i - off, y), a > from || b < to), up = 0, down = 0;
          // Isolate the part before a bar even when ink touches its far side.
          if (!s) { let p = mid, q = mid; while (p > a && !bar(p - 1, y)) p--; while (q < b && !bar(q, y)) q++; if (q > p && (p > a || q < b)) s = typedStroke(gray, w, y, p, q, null, true); }
          if (!s) continue;
          while (up < 3 && !paper(y - 1 - up, s.a + 4, s.b - 4)) up++; while (up + down < 3 && !paper(y + 1 + down, s.a + 4, s.b - 4)) down++;
          if (up + down < 3) signs.push({ y, a: s.a, b: s.b });
        }
      }
      if (signs.length) {
        const left = [];
        for (const r of rows) {
          // Ignore ink above the bar when checking soft edges too.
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
    // Look for solid boxes narrower than 40 px. Start with contiguous dark runs 9–39 px
    // wide. A Times 16 redaction had a 7 px black core and edges at 104 and 150 over 17 rows
    // (EFTA00679795 p7). Require eight rows because x-height is about seven. Allow 3 px
    // drift per edge for touching glyphs and take each edge's mode. A wider run can continue
    // a stack without moving its edges. A fused letter split an 18-row box into 13 and four
    // rows otherwise (EFTA00631967 p2 y212).
    const stacks = [];
    const flatRun = r => {                                 // Allow a 24-level range for drawn edges.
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
    // A wide continuation must keep one edge within 1 px unless the stack has flat rows
    // (overlapping rectangles, EFTA00783084 p5 y184). Otherwise a 9 px letter tip above a
    // bar can look like an eight-row box (EFTA01987274 y250).
    const modeOf = (exts, k) => {
      const n = new Map();
      for (const e of exts) n.set(e[k], (n.get(e[k]) ?? 0) + 1);
      let best = null;
      for (const [v, c] of n) if (!best || c > best[1]) best = [v, c];
      return best[0];
    };
    // sb marks short-run boxes. For 5–7 rows require stronger evidence. An 8 pt redaction
    // measured 39×7 px with sides at 135 and 165 (EFTA01987274 y115). Require width ≥12 px
    // and edges within 1 px of their modes on narrow rows. Each side must fit three adjacent
    // eight-level bins except one row. Require two rows with ≥60% paper along one long side
    // to reject photos and gaps between white letters.
    const paperRow = (y, x0, x1) => {                     // Require gray >160 across at least 60% of the run.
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
    // Short quote bars (docs/LAWS.md §15). One or two lines of Times 12 pt span 18 or 36 px,
    // below 40 px. Look for a uniform column ending on paper or crossing ink, including a 30
    // px redaction. Require 10 px clear left and 5 right. Measured gaps were ≥7 px to text,
    // 6 to redactions and 12 to nested bars. Check the first two rows 7–40 px right for
    // letters. Treat runs ≥15 px tall as other bars. Tests of |, l, I, 1 and ¶ across sets
    // in eight grays hid no letters.
    const lostColour = page.whitened ?? null;             // Removed colour still counts as ink.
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
    // Restore column order after scanning by row.
    vcols.sort((a, b) => a.x - b.x || a.y0 - b.y0);
    // Require 80% overlap of the longer column. Using the shorter joined a 185-row block to
    // a 987-row border and masked 87% of the page (EFTA00403318 p1).
    for (const c of vcols) {
      const o = objects.find(o => o.vr && o.x1 === c.x &&
        Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) > 0.8 * Math.max(o.y1 - o.y0, c.y1 - c.y0));
      if (o) { o.x1 = c.x + 1; o.y0 = Math.min(o.y0, c.y0); o.y1 = Math.max(o.y1, c.y1); }
      else objects.push({ vr: true, x0: c.x, x1: c.x + 1, y0: c.y0, y1: c.y1, ...(c.short ? { short: true } : {}) });
    }
    // Split stacked boxes where widths change. Use the most frequent edge to ignore brief
    // bridges over 1 px gaps. Padding covers ±2 px drift.
    //
    // Skip sb boxes because rows excludes short runs. A 38×18 px box touching a glyph
    // reached 41 px on only two rows (EFTA00631967 p2).
    //
    // First split bars separated by ≥3 px of paper over ≥5 rows. A common mask hid `>,` and
    // `<` between bars (EFTA00434817 p2 y387). Count only runs wholly inside this object.
    const runsAt = new Map();
    for (const r of rows) if (r.dark) { const l = runsAt.get(r.y); if (l) l.push(r); else runsAt.set(r.y, [r]); }
    const wasWhole = [];                                   // Keep black strokes covered after splitting.
    const bridges = new Set();                             // Exclude bridges between bars from table lines.
    const goesOn = (a, b) => {                             // Merge rows and keep shared gaps.
      if (a.gaps.length !== b.gaps.length || !b.gaps.every(([p, q], k) => Math.min(q, a.gaps[k][1]) - Math.max(p, a.gaps[k][0]) >= 3)) return false;
      a.y1 = b.y1; a.gaps = b.gaps.map(([p, q], k) => [Math.max(p, a.gaps[k][0]), Math.min(q, a.gaps[k][1])]);
      return true;
    };
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 <= 4) continue;
      const blocks = [];                                 // Group rows by gaps. [] means none.
      for (let y = o.y0; y < o.y1; y++) {
        const runs = (runsAt.get(y) ?? []).filter(r => r.x1 > o.x0 && r.x0 < o.x1), gaps = [];
        for (let k = 1; k < runs.length; k++) if (runs[k].x0 - runs[k - 1].x1 >= 3) gaps.push([runs[k - 1].x1, runs[k].x0]);
        const b = blocks[blocks.length - 1];
        if (!b || !goesOn(b, { y1: y + 1, gaps })) blocks.push({ y0: y, y1: y + 1, gaps });
      }
      // Allow up to ten interrupted rows because punctuation can bridge the gap.
      for (let k = 1; k + 1 < blocks.length; ) {
        if (blocks[k - 1].gaps.length && blocks[k].y1 - blocks[k].y0 <= 10 && blocks[k].gaps.length < blocks[k - 1].gaps.length && goesOn(blocks[k - 1], blocks[k + 1])) { blocks.splice(k, 2); k = Math.max(1, k - 1); }
        else k++;
      }
      if (!blocks.some(b => b.gaps.length && b.y1 - b.y0 >= 5)) continue;
      // Merge segments under five rows with a neighbour that respects the gap. Otherwise the
      // upper bar can hide half a word below (EFTA00410043).
      const parts = [], shares = (a, b) => a.gaps.some(([p, q]) => b.gaps.some(([u, v]) => Math.min(q, v) - Math.max(p, u) >= 3));
      let lead = -1;
      blocks.forEach((b, m) => {
        const up = parts[parts.length - 1], next = blocks.slice(m + 1).find(c => c.y1 - c.y0 >= 5);
        if (b.y1 - b.y0 >= 5) { if (lead >= 0 || !up || !goesOn(up, b)) { parts.push({ ...b, y0: lead >= 0 ? lead : b.y0 }); lead = -1; } }
        else if (lead < 0) { if (!up || (b.gaps.length && !shares(up, b) && next && shares(next, b))) lead = b.y0; else up.y1 = b.y1; }
      });
      // Require at least 50% paper. White text on dark bands left 0–23% white versus 62–100%
      // between bars.
      const paper = (b, [p, q]) => {
        let n = 0;
        for (let y = b.y0; y < b.y1; y++) for (let x = p + 1; x < q - 1; x++) if (gray[y * w + x] >= 250) n++;
        return 2 * n >= (q - p - 2) * (b.y1 - b.y0);       // Soft edges are not paper.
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
      // Preserve crossing rules before clipping. Look for a short segment over twice the
      // width of matching neighbours at least five rows tall. Eight crossings can survive
      // clipping but fewer may vanish. Keeping 45 borders 650 px wide across a 116×800 px
      // column reduced □ from 335 to 49 (EFTA00173953 p24). Rejecting wide merges earlier
      // exposed a 13 px strip between stacked boxes (big p339).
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
          // A hidden link's underline can meet the bar. Look for ≥16 px of flat stroke past
          // the nearest body segment of ≥5 rows.
          const bar = a ?? c;
          if (bar && b.y1 - b.y0 <= 3) for (const side of [-1, 1]) {
            const from = side < 0 ? bar.x0 - 1 : bar.x1, end = side < 0 ? b.x0 - 1 : b.x1;
            const flat = x => { let ink = false; for (let y = b.y0; y < b.y1; y++) { const v = gray[y * w + x]; if (Math.abs(v - gray[y * w + from + 2 * side]) > 8) return false; if (v < 200) ink = true; } return ink; };   // (paper is flat too)
            let x = from + 2 * side;                       // past the bar's soft edge
            if ((end - x) * side < 16) continue;
            while (x !== end && flat(x)) x += side;
            const x0 = side < 0 ? x + 1 : from, x1 = side < 0 ? from + 1 : x;
            // Spare mid-height dashes up to 24 px long with paper above and below. Masking
            // one hid `n` (EFTA00163638 p3).
            const paper = (ya, yb) => { for (let y = ya; y < yb; y++) for (let c = x0 + 2; c < x1 - 2; c++) if (gray[y * w + c] < 255) return false; return true; };
            if (a && c && x1 - x0 <= 24 && paper(b.y0 - 5, b.y0) && paper(b.y1, b.y1 + 5)) continue;
            if (x1 - x0 >= 16 && !segmented.some(q => q.y0 <= b.y0 && q.y1 >= b.y1 && q.x0 <= x0 && q.x1 >= x1)) segmented.push({ y0: b.y0, y1: b.y1, x0, x1 });
          }
        }
      }
      // Clip edges to columns dark on at least eight body rows or all if fewer. At 16 px an
      // x-height letter touches about seven rows. A 1 px bridge can create a slice under
      // five rows whose ±2 row padding hides quotes (EFTA00434905 p1 y90). Keep the original
      // rows and leave light boxes alone.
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
        // Tall letters can pass eight rows. A Calibri 12 pt parenthesis darkened two columns
        // on nine of 19 rows. Remove detached strokes under 5 px wide (the smallest bar is 9 px).
        // Require five columns dark on all but one body row to avoid mistaking stems in
        // shaded cells for bars (fbimemo, 29 header cells).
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
            // Only check glyph-width runs within two columns of the edge. Farther ink may
            // belong to another cell.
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
        // A glyph can widen a bar on eight or more rows. Absorb even long bursts if they
        // strictly extend matching neighbours on one side.
        const overhang = b.y1 - b.y0 < 5 ||
          (mode(b, 0) === mode(a, 0) && mode(b, 1) > mode(a, 1) + 4);
        if (overhang &&
            Math.abs(mode(a, 0) - mode(c, 0)) <= 2 && Math.abs(mode(a, 1) - mode(c, 1)) <= 2) {
          // Keep adjoining bars at least eight rows high (observed 17–29). Look for nine
          // adjacent dark columns throughout except two soft edge rows (EFTA00360919 p1
          // y75). A lighter seam can separate two bars (EFTA00691942 p1 x421).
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
    // Ignore protrusions under 16 px. Masking one as a rule hid a quote (EFTA00410043).
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.vr || o.sb || o.y1 - o.y0 > 4) continue;
      if (objects.some(b => b !== o && !b.vr && b.y1 - b.y0 > 4 && b.y0 <= o.y0 && b.y1 >= o.y1 && b.x0 < o.x1 && b.x1 > o.x0 &&
        b.x0 - o.x0 < 16 && o.x1 - b.x1 < 16 && (b.x0 > o.x0 || b.x1 < o.x1))) objects.splice(i, 1);
    }
    // A bar's top or bottom row can join letters across 1 px gaps. Padding then hid five rows and
    // changed `l` to `i` (EFTA00880826). Trim broken extensions without 16 constant pixels.
    // Keep short ends if the rule continues elsewhere. An underline may end 10 px beyond a
    // bar.
    const onIt = (o, b) => { const y = b.y0 === o.y1 + 1 ? o.y1 : b.y1 === o.y0 - 1 ? b.y1 : -1; if (y < 0) return false; for (let x = Math.max(o.x0, b.x0) + 1; x < Math.min(o.x1, b.x1) - 1; x++) if (gray[y * w + x] > 24) return false; return true; };
    // Check black in the third row to keep table borders on gray cells.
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
      // Keep flat underline ends from 6 px with text above (EFTA00699885 p1). Allow crossing
      // strokes but no hanging letters or stem at the tip. Without text this may be a typed
      // underscore. A black single row at the bar's foot can still underline a hidden link
      // (EFTA00632112 p1).
      const drawnEnd = (a, b) => {
        // Matching gray under the bar suggests one rectangle even for short ends.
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
    // Exclude vertical runs inside boxes. Count shared rows once. Overlapping header boxes
    // appeared to cover 96 of 155 border rows but covered only 56 (EFTA00173953 p25).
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
    // Short words can have underlines below 40 px (`not` spans 20 px in Times 12 pt). Test
    // 9–39 px runs over 1–3 rows with a gray range ≤8 per row. Require dark ink over 40% or
    // more of columns 2–3 rows above. Allow crossings on ≤30% of columns. A one-sided stem
    // suggests a letter.
    {
      const at = (x, y) => gray[y * w + x];
      const seen = new Set();
      for (const r of shortRuns) {
        if (r.wide || seen.has(r.y * w + r.x0)) continue;
        const { x0, x1 } = r;
        // A descender may split a long underline. Masking the short piece separately shifted
        // the baseline by ½ px.
        if (objects.some(o => r.y >= o.y0 - 2 && r.y < o.y1 + 2 &&
            x0 < o.x1 + (o.y1 - o.y0 <= 4 ? 12 : 2) && x1 > o.x0 - (o.y1 - o.y0 <= 4 ? 12 : 2))) continue;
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
        let cross = 0, ok = true;
        for (let x = x0; x < x1 && ok; x++) {
          const up = at(x, y0 - 1) < 200, dn = at(x, y1) < 200;
          if (up && dn) cross++;
          else if (up || dn) ok = false;
        }
        if (!ok || cross > 0.3 * (x1 - x0)) continue;
        // Looking eight rows up can mistake `=` for an underline.
        let over = 0;
        for (let x = x0; x < x1; x++)
          for (let y = y0 - 3; y <= y0 - 2; y++) if (at(x, y) < 160) { over++; break; }
        if (over < 0.4 * (x1 - x0)) continue;
        // Check for letter bodies too. The upper stroke of Times 12 pt `=` can occupy both
        // foot rows at phase 0 (synth/specs/memo.json, 9 px false underline).
        let body = 0;
        for (let x = x0; x < x1; x++)
          for (let y = Math.max(0, y0 - 6); y <= y0 - 5; y++) if (at(x, y) < 160) { body++; break; }
        if (body < 0.2 * (x1 - x0)) continue;
        for (const q of shortRuns) if (q.y >= y0 && q.y < y1 && q.x0 < x1 && q.x1 > x0) seen.add(q.y * w + q.x0);
        objects.push({ y0, y1, x0, x1 });
      }
    }
    // Neutral residue from coloured graphics can shift baselines. Mask components with all
    // bytes ≥244. Check specks up to 4×4 px and 12 pixels against neighbours within 8 px,
    // including objects. A period beside a bar may have no other neighbour. Dashes ≥5 px
    // wide escape the size test. Pad box sides only for consistent soft edges. Dark edges
    // below 160 already count as body. Blanket ±2 px padding can hide punctuation.
    const sideAA = (vals, colEdge) => {
      const ink = vals.filter(v => v < 255);
      if (!ink.length || ink.length < 0.9 * vals.length) return false;
      if (colEdge) {
        // For padding, require ≥90% ink. On rows require 60% within ±3 of the median. Text
        // can darken half a column, so require the mode on only a third of rows (minimum
        // three).
        const n = new Map();
        let c = 0;
        for (const v of ink) { const k = (n.get(v) ?? 0) + 1; n.set(v, k); if (k > c) c = k; }
        return c >= Math.max(3, vals.length / 3);
      }
      ink.sort((a, b) => a - b);
      const mode = ink[ink.length >> 1];
      return ink.filter(v => Math.abs(v - mode) <= 3).length >= 0.6 * vals.length;
    };
    // Check box tops and bottoms too. Normally allow ±2 rows for rules because text can
    // overlap underlines. Ignore lines inside the missing-picture icon.
    const pictures = page.pictures ?? missingPictures(page);
    for (const q of pictures) for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i];
      if (o.x0 >= q.x && o.x1 <= q.x + 16 && o.y0 >= q.y && o.y1 <= q.y + 16) objects.splice(i, 1);
    }
    const mask = new Uint8Array(w * h);    // 1 rule or debris, 2 box, 4 independent rule padding
    // Links under soft edges can leave a tint (91,91,148 under gray 153). Two removed pixels
    // in 19 rows can defeat the edge vote. Count them as ink for detection but use neither
    // as glyph evidence.
    const tint = page.whitened ?? null;
    const tinted = (x, y) => tint !== null && tint[y * w + x] === 1 && gray[y * w + x] === 255;
    const cell = (x, y) => (tinted(x, y) ? 254 : gray[y * w + x]);
    // A black bar hides all underlying ink. A glyph may expose only 0–2 columns, but its
    // composite can show through the soft edge. Seed scanLine with edge, the most frequent
    // boundary byte (zero for body or no edge). In `including S████` the S had one exposed
    // column and one under gray 196. Only one of 4,516 candidates matched the 18 visible
    // pixels despite 44 hidden pixels.
    const edge = new Uint8Array(w * h);
    const edgeV = new Uint8Array(w * h);   // 1 marks a vertical box edge.
    const rowIvs = new Array(h);           // Mask intervals [x0,x1) let the dust pass split runs without rereading the mask.
    const mRows = new Uint8Array(h);       // Flag rows containing masks.
    // Return spans [from, to) of [x0, x1) that belong to a rule. Ink can darken a rule.
    // Lighter pixels away from its 1 px soft ends suggest gaps around descenders or
    // punctuation (EFTA00880826 p1).
    //
    // Require three full pixels because a single sign can be dark. Look for paper in gaps
    // and beside the rule. Splitting a dark picture panel cost 6× the time (EFTA00621236
    // p2).
    //
    // For bar slices (lone false), accept only gaps ≤6 px between full stretches, uneven or
    // pure white. A uniform gray gap may be a soft edge.
    const drawnSpans = (o, x0, x1, lone) => {
      const onPaper = y => { let n = 0; if (y >= 0 && y < h) for (let x = o.x0; x < o.x1; x++) if (gray[y * w + x] >= 160) n++; return 2 * n > o.x1 - o.x0; };
      if (!onPaper(o.y0 - 2) && !onPaper(o.y1 + 1)) return [[x0, x1]];
      const gap = new Uint8Array(x1 - x0); let asked = 0;      // gap[k] counts rows with a gap at k.
      for (let y = o.y0; y < o.y1; y++) {
        const at = y * w, own = shadeOf(gray, at + o.x0, at + o.x1);
        const drawn = x => x >= 0 && x < w && (gray[at + x] <= own + 8 || tinted(x, y)), full = new Uint8Array(x1 - x0 + 2);      // full[k]: column x0 - 1 + k
        let sum = 0;
        for (let x = x0 - 1, from = x; x <= x1 + 1; x++) if (x === x1 + 1 || !drawn(x)) { if (x - from >= 3) { full.fill(1, from - x0 + 1, x - x0 + 1); sum += x - from; } from = x + 1; }
        if (own >= 250 || 2 * sum < o.x1 - o.x0) continue;
        asked++;
        // A darker flat end ≥5 px long with paper above and below can be a typed underscore
        // (gray 95 after 114).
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
    for (const o of objects) {             // Classify objects before padding.
      o.type = o.vr ? 'vrule' : o.y1 - o.y0 <= 4 ? 'rule' : 'box';
      const exact = o.short;                             // Padding could hide a comma at a short quote bar's end.
      if (o.short) o.name = 'quote bar';
      delete o.vr; delete o.sb; delete o.short;
      // Overlapping edges change shade. On EFTA00382173 p1 row 200, gray 187 fell to about
      // 112 in the overlap. Only 24 of 46 pixels agreed, below the required 27.6.
      const others = objects.filter(b => b !== o);
      const own = (x, y) => !others.some(b => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1);
      const col = x => { const v = []; for (let y = o.y0; y < o.y1; y++) v.push(cell(x, y)); return v; };
      const row = (y, sole) => { const v = [];
        for (let x = o.x0; x < o.x1; x++) if (!sole || own(x, y)) v.push(cell(x, y));
        return v; };
      // Allow either the full row or the unshared span to qualify. Using only the latter
      // left a box fragment in big.
      const edgeRow = y => sideAA(row(y)) || sideAA(row(y, true));
      const box = o.type === 'box';
      const x0 = o.x0 > 0 && sideAA(col(o.x0 - 1), box) ? o.x0 - 1 : o.x0;
      const x1 = o.x1 < w && sideAA(col(o.x1), box) ? o.x1 + 1 : o.x1;
      // Skip padding for rules inside black bars. Two extra rows hid the comma in `New York,
      // NY`. Keep borders on gray cells.
      const black = y => { let n = 0; for (let x = o.x0; x < o.x1; x++) if (gray[y * w + x] <= 24) n++; return n >= 0.9 * (o.x1 - o.x0); };
      const inBar = o.type === 'rule' && objects.some(b => b !== o && !b.vr && b.type !== 'vrule' && b.y1 - b.y0 > 4 &&
        b.x0 <= o.x0 && b.x1 >= o.x1 && ((b.y0 === o.y0 && b.y1 > o.y1 && black(o.y1)) || (b.y1 === o.y1 && b.y0 < o.y0 && black(o.y0 - 1))));
      const y0 = o.type === 'box' ? (o.y0 > 0 && edgeRow(o.y0 - 1) ? o.y0 - 1 : o.y0)
        : inBar || exact ? o.y0 : Math.max(0, o.y0 - 2);
      const y1 = o.type === 'box' ? (o.y1 < h && edgeRow(o.y1) ? o.y1 + 1 : o.y1)
        : inBar || exact ? o.y1 : Math.min(h, o.y1 + 2);
      // Mark rule rows 1 and independent padding 4. A glyph that matches paper exactly in
      // padding gains evidence. Seven of nine pixels of a gmail.com period lie there
      // (EFTA01039843). Shrinking the pad broke 27 of 10,000 clean lines. Exclude touching
      // bar slices because padding there suggested a hidden parenthesis (EFTA00368282 p2,
      // LAWS §8). An underline 2–3 rows above a bar still needs padding.
      const tall = b => !b.vr && b.y1 - b.y0 > 4;
      // Keep independent padding away from the contact. A bar 9 px beyond a comma hid its
      // tail otherwise.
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
        // Preserve padding below gaps for punctuation and to exclude the next line.
        let a = x0;
        if (y >= o.y1 && spans.length) for (const [b, next] of [...spans, [x1, x1]]) {
          if (b > a) { rowIvs[y].push([a, b]); for (let x = a; x < b; x++) if (!mask[y * w + x]) mask[y * w + x] = 4; }
          a = next;
        }
      }
      if (o.type === 'box') {
        // Walk inward until black or an uncertain edge. Even gray 74 compresses glyph values
        // to 0–74 without erasing them. Require 90% ink. On rows, 60% must fall within ±3 of
        // the mode. A capital can darken 12 of 26 column pixels, so require the exact mode
        // on only a third (at least three pixels).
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
        // Limit column edges to body rows. Corners combine two opacities and shared rows can
        // mix two shades (137 and 187). Neither gives reliable evidence.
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
            // A corner can leave 223 instead of 187 under a `g`.
            for (const y of rowsDone) edge[y * w + x] = 0;
          }
        };
        walkRows(y0, 1); walkRows(y1 - 1, -1);
        walkCols(x0, 1); walkCols(x1 - 1, -1);
      }
    }
    // Mask only the icon so nearby text and its frame remain.
    for (const { x, y } of pictures) {
      for (let r = y; r < y + 16; r++) {
        for (let i = r * w + x; i < r * w + x + 16; i++) if (!mask[i]) mask[i] = 1;
        mRows[r] = 1; (rowIvs[r] ??= []).push([x, x + 16]);
      }
      objects.push({ y0: y, y1: y + 16, x0: x, x1: x + 16, type: 'picture', name: 'missing picture' });
    }
    // Extend the edge to detached end rows. Corner bytes 179 and 225 beside rows 4 and 153
    // would remain unexplained.
    for (const o of objects) if (o.type === 'rule')
      for (const b of objects) {
        if (b.type !== 'box' || (o.y0 !== b.y1 && o.y1 !== b.y0)) continue;
        const yb = o.y0 === b.y1 ? b.y1 - 1 : b.y0;
        for (const x of [o.x1 === b.x1 && b.x1 < w ? b.x1 : -1, o.x0 === b.x0 ? b.x0 - 1 : -1]) {
          if (x < 0 || mask[yb * w + x] !== 2) continue;       // the bar has no soft edge on that side
          for (let y = o.y0; y < o.y1; y++) if (!mask[y * w + x] && gray[y * w + x] < 255) { mask[y * w + x] = 2; mRows[y] = 1; (rowIvs[y] ??= []).push([x, x + 1]); }
        }
      }
    // Splitting fused bars must not expose solid black. Restore parts of strokes ≥16 px if
    // the exposed part spans ≥8 px or has bars on both sides for three rows. An adjoining
    // quote meets neither test.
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
    // Dust and faint residue
    {
      // Join unmasked ink runs with eight-way connectivity. rowIvs records mask intervals.
      // Recompute the minimum gray only for cut runs because the mask may hide the darkest
      // pixel.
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
      // n counts pixels, minv is the darkest byte and bbox bounds the component.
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
      // Neutral details of a seal accounted for 2,700 of 5,598 □ in a 69-page memo. Mask
      // large components if removed colour covers ≥15% of their padded bounds. Use
      // page.whitened because converted links retain their ink.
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
      // Keep detached specks unless the emblem surrounds them and colour is nearby.
      const inGraphic = (x0, x1, y0, y1) => sat && page.graphics?.some(g =>
        x0 >= g.x0 - 2 && x1 <= g.x1 + 2 && y0 >= g.y0 - 2 && y1 <= g.y1 + 2 &&
        whitenedShare(x0 - 4, x1 + 4, y0 - 4, y1 + 4) >= 0.05);
      // Recognize the missing-picture frame separately. Treating 198 icon cells as removed
      // colour could mask a neighbouring letter at 15%. Allow 2 px for palette residue such
      // as gray 247.
      const iconFrame = r => pictures.some(({ x, y }) => cX0[r] < x && cX1[r] > x + 15 && cY0[r] < y && cY1[r] > y + 15
        && cN[r] <= 2 * (cX1[r] - cX0[r] + cY1[r] - cY0[r]) + 2 && 198 >= 0.15 * (cX1[r] - cX0[r] + 5) * (cY1[r] - cY0[r] + 5));
      // Underlined blank (docs/LAWS.md §17). One Times 12 pt space covers 4 px in a single
      // row even with fractional ends (210 0 0 0 44). None of 339,693 glyph images matched.
      // Require isolation by 16 px horizontally, 14 above and 6 below.
      const blank = r => {
        if (cY0[r] !== cY1[r] || cN[r] < 4 || cN[r] > 5 || cMin[r] !== 0) return false;
        const y = cY0[r], x0 = cX0[r], x1 = cX1[r]; let cover = 0;
        for (let x = x0; x <= x1; x++) { const v = gray[y * w + x]; if (v && x !== x0 && x !== x1) return false; cover += (255 - v) / 255; }
        if (Math.abs(cover - 4) > 0.02) return false;
        for (let a = Math.max(0, y - 14); a <= Math.min(h - 1, y + 6); a++) for (let x = Math.max(0, x0 - 16); x <= Math.min(w - 1, x1 + 16); x++)
          if ((gray[a * w + x] < 255 || wh?.[a * w + x]) && !mask[a * w + x] && !(a === y && x >= x0 && x <= x1)) return false;
        return true;
      };
      // Classify in raster order. cls 1 means mask.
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
      // Use 16 px buckets to avoid checking every speck against every large component.
      if (smalls.length) {
        for (const o of objects) bigs.push([o.x0, o.x1, o.y0, o.y1]);
        const gw = (w >> 4) + 2, gh = (h >> 4) + 2;
        const cellsOf = (x0, x1, y0, y1, f) => {
          const cx0 = Math.max(0, x0 >> 4), cx1 = Math.min(gw - 1, x1 >> 4);
          const cy0 = Math.max(0, y0 >> 4), cy1 = Math.min(gh - 1, y1 >> 4);
          for (let cy = cy0; cy <= cy1; cy++)
            for (let cx = cx0; cx <= cx1; cx++) f(cy * gw + cx);
        };
        // Keep neighbours transitively. An ellipsis dot 10 px from a word may be 4 px from
        // another dot.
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
        // Preserve isolated dark punctuation. Chains of specks ≤12 px apart suggest graphic
        // residue.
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
        // Keep bullets with matching left and right edges (±1 px) at least 8 rows apart.
        // Treating them as residue lost bullets on 115 certified lines (EFTA00287890 p2).
        const list = g2 => { g2.sort((a, b) => a.y0 - b.y0); return g2.every((s, k) => Math.abs(s.x0 - g2[0].x0) <= 1 && Math.abs(s.x1 - g2[0].x1) <= 1 && (!k || s.y0 - g2[k - 1].y1 >= 8)); };
        for (const g2 of groups2)
          if (g2.length < 4 || list(g2)) for (const s of g2) s.keep = true;
      }
      for (const s of smalls)
        if (!s.keep) cls[s.r] = 1;
      // Keep component details for otherInks because the first classification assumes black
      // ink.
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

  // barShapes(page, objects) returns null per non-box and { bar, why, outside, holes,
  // drift, peek, beside } per box. why is null for a likely bar. This pixel test runs
  // independently of OCR.
  //
  // Reject slivers under 5 px and page-edge bands covering at least half an edge. Look for
  // solid shapes within SHAPE_WIN px. A 9×9 block leaves 25 core pixels after erosion.
  // Excess outside ink, enclosed lettering or sloping sides suggest a graphic. Connected
  // boxes share that verdict.
  //
  // Thin boxes (≤8 rows) may be rules. Look for strokes touching a long edge (peek) or ink
  // within 60 px of an end (beside). A 39×7 px bar had descenders and a label 19 px away
  // (EFTA01987274 y115). Tabs can leave 35 px. Edge fill above 70% suggests a plate. Check
  // thin slices within three rows of taller boxes with their stack. A lone signature bar
  // can be nine rows tall.
  const CORE_DARK = 128, SHAPE_WIN = 40, OUTSIDE_MIN = 25, HOLES_MIN = 40, THIN_ROWS = 8, BESIDE_PX = 60;
  function barShapes(page, objects) {
    const { w, h, gray } = page;
    if (!objects.some(o => o.type === 'box')) return objects.map(() => null);
    // A 5×5 dark or light core excludes strokes 1–4 px wide. Light means above gray 160.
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
    // Include a 1 px soft rim around each object.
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
      // Link boxes by shared core beyond the current bounds. A frame can enclose a bar
      // without touching it.
      objects.forEach((b, j) => {
        if (j === i || b.type !== 'box') return;
        const x0 = Math.max(b.x0, wx0), x1 = Math.min(b.x1, wx1), y0 = Math.max(b.y0, wy0), y1 = Math.min(b.y1, wy1);
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++)
            if (cc[(y - wy0) * ww + x - wx0] && !(x >= o.x0 && x < o.x1 && y >= o.y0 && y < o.y1)) { links[i].push(j); links[j].push(i); return; }
      });
      // reach counts core pixels outside all objects.
      const colTop = new Int32Array(ww).fill(-1), colBot = new Int32Array(ww).fill(-1);
      for (let y = 0; y < wh; y++)
        for (let x = 0; x < ww; x++) {
          if (!cc[y * ww + x]) continue;
          if (colTop[x] < 0) colTop[x] = y;
          colBot[x] = y;
          if (!owned[(y + wy0) * w + x + wx0]) v.outside++;
        }
      if (v.outside >= OUTSIDE_MIN) return { ...v, bar: false, why: 'dark shape' };
      // Count light pixels in enclosed letter-shaped gaps. Require four light rows. Erosion
      // can widen a seam with only 1–2 light rows to six rows (EFTA00393954 p1 y859). Ignore
      // 5×5 open paper, slash fragments under 20 light pixels and straight slots between
      // bars. Aligned slots can step twice across three lines (EFTA00334125 p2).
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
      // Curves and diagonals move ≥5 px in one direction, ≤2 px per row and ≥1 px per four
      // rows. Bar edges jump, jitter or drift more slowly.
      for (const side of [L, R]) {
        let s = 0, dir = 0;
        for (let m = 1; m <= side.length; m++) {
          const d = m < side.length ? side[m] - side[m - 1] : 99;
          if (Math.abs(d) <= 2 && (d === 0 || dir === 0 || Math.sign(d) === dir)) { if (d) dir = Math.sign(d); continue; }
          const net = Math.abs(side[m - 1] - side[s]), rows = m - 1 - s;
          if (net >= 5 && rows <= 4 * net) v.drift = true;
          // Start the next slope at this turning point.
          if (Math.abs(d) <= 2) { s = m - 1; dir = Math.sign(d); } else { s = m; dir = 0; }
        }
      }
      if (v.drift) return { ...v, bar: false, why: 'dark shape' };
      // Count removed colours too, such as warm gray on EFTA01193766.
      const lost = page.whitened;
      const ink = (x, y) => !owned[y * w + x] && (gray[y * w + x] < CORE_DARK || (lost && lost[y * w + x]));
      // Record nearby ink for every box. Thin boxes need it to qualify alone.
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
      // Defer thin slices until the stack has a verdict.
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
    // Apply the verdict across a connected plate even if one window misses its white letters
    // (`Manage Your Booking`).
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
    // A slice between white letters can be detached from the seal's core
    // (synth/specs/memo.json). Reject it only if every taller neighbour is a dark shape.
    stackOf.forEach((stack, i) => {
      if (stack && verdicts[i]?.bar && stack.every(j => verdicts[j]?.why === 'dark shape'))
        verdicts[i] = { ...verdicts[i], bar: false, why: 'dark shape' };
    });
    return verdicts;
  }

  // Ink bands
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

  // Group candidates by a 64-bit mask of first-column ink rows (bit dy+row+maxAsc). White
  // paper can exclude a whole group. Omit predictions above 254−2·TOL because they may
  // match white. Break ties by original index _i.
  //
  // Test rare pixels first, using row = dy+r, col = c−inkLeft and byte bucket. Wrong
  // matches failed after about three pixels versus nine from the left edge. Reorder once
  // per pool because any hard failure rejects the candidate.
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
    // Use masks to reject impossible matches before testing pixels. m requires ink below
    // 255 and d requires dark ink below 160 in the first two columns. Blending can only
    // darken the nonlinear prediction. Even with tolerance, max(gb, q(gb))+2·TOL < 160
    // rules out a visible page byte ≥160.
    //
    // Linear shifts break that bound, so leave d empty for linear glyphs. The first two
    // columns alone let about 57 trials through per anchor on a wrong-face page with 77
    // sets. Also check the stem column with the most bytes below 96.
    const colBits = (g, colRel) => {                   // [m0, m1, d0, d1, k0, k1]
      let m0 = 0, m1 = 0, d0 = 0, d1 = 0, k0 = 0, k1 = 0;
      const linG = g.lin ?? set.linear;
      for (let k = 0; k < g.inkC.length; k++) {
        if (g.inkC[k] !== g.inkLeft + colRel) continue;
        const pred = quant ? quant[g.inkB[k]] : g.inkB[k];   // Linear shifts cancel on white before palette mapping.
        if (pred > 254 - 2 * TOL) continue;
        const bit = g.dy + g.inkR[k] + ASC;
        if (bit >= 0 && bit < span) {
          const b = bit < 32 ? 1 << bit : 1 << (bit - 32), hi = bit >= 32;
          if (hi) m1 |= b; else m0 |= b;
          if (!linG) {
            // Use the unquantized coverage byte for colour (§9).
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
    // For a known pen, group by quarter-pixel phase then dx+inkLeft. Only one phase and up
    // to three offsets can place the first ink at the anchor.
    const byPhase = [[], [], [], []];
    for (const g of cands) {
      const [m0, m1, d00, d01] = colBits(g, 0), [n0, n1, d10, d11] = colBits(g, 1);
      // The stem column has the most rows below gray 96.
      let sc = 0, s0 = 0, s1 = 0, sn = 0;
      for (let c = 0; c < g.w - g.inkLeft; c++) {
        const cb = colBits(g, c), pc = popcnt(cb[4]) + popcnt(cb[5]);
        if (pc > sn) { sn = pc; sc = c; s0 = cb[4]; s1 = cb[5]; }
      }
      // Group by ink only. Refresh each vertical phase's dark masks when palette or
      // tolerance changes.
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

  // Check masks before loading candidate objects. Property reads took a third of a
  // wrong-face pass. gm and sn hold ink masks for columns 0 and 1. gs and sm hold [start,
  // end) ranges of subgroups and members (two entries each). md holds four dark mask words
  // per member, ms three entries for stem column and masks, mc the candidate.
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

  // Try the snapped advance and its two neighbours. Snap error ≤⅛ px plus layout bias 0–1/32
  // px stays below ¼ px.
  const CHAIN_PROBES = [0, -1, 1];

  // Reuse a growing stack. Each neighbour can push a pixel before its first visit.
  const FLOOD_CACHE_PX = 32e6;               // per band: see the flood cache in scanLine
  const FLOOD_STEP_COST = 48;                // Charge each cached step 48 pixel equivalents. Tiny floods can exhaust memory.
  let flStack = new Int32Array(1 << 12);
  const growStack = (st) => { const n = new Int32Array(st.length * 2); n.set(st); return n; };
  // Reuse window buffers and generation stamps across scanLine probes.
  let scratch = { n: 0 }, scratchUnexpl = new Int32Array(0), flVisBuf = new Int32Array(0), flVisGen = 0, recSeenBuf = new Int32Array(0), recSeenGen = 0;
  const scratchCol = { ink: new Int16Array(256), open: new Int16Array(256) }, scratchMk = new Int32Array(16);
  let stemBuf = new Int32Array(0), stemGen = 0;   // Stamp stem masks by generation to reuse column storage.

  // Node diagnostics. BR_DEBUG=1 shows failures. BR_LINE=<baseline> traces accepted glyphs.
  // BR_PIX=<column> traces rejections without shortcuts. BR_PROF=1 reports probe counts and
  // times per page and sweep. BR_PICK=1 shows each band choice and whether to search below
  // it.
  const HAS_ENV = typeof process !== 'undefined' && !!process.env;
  const DBG_PIX = HAS_ENV && !!process.env.BR_PIX;
  const DBG_LINE = HAS_ENV && process.env.BR_LINE ? +process.env.BR_LINE : null;
  const DBG_ON = HAS_ENV && !!process.env.BR_DEBUG;

  // edgeKs(QUANT, edge) returns up to 31 opacity complements k for which (255·k)>>8 maps to
  // edge through the optional palette.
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
    if (opts?.halt) opts.halt();                       // Throw to cancel even within a band that takes minutes.
    // scanLine(page, mask, set, phy, baseline, xFrom, xTo, maxGlyphs, maxFails, TOL, QUANT,
    // halos, bandTop, explained, bandBot, opts) reads left to right and returns { glyphs:
    // [{ ch, pen, exact, pending, … }], fails, frags, residual, canvas, y0, y1, xFrom, xTo
    // }. A full scan also returns failPix, colourFails, judged and leftBehind. fails and
    // frags hold columns.
    //
    // Limit maxGlyphs for baseline probes. QUANT maps palette bytes or is null. TOL
    // defaults to zero. Allow twice TOL on overlaps because two rasterization errors can
    // add.
    //
    // Linear sets multiply raw bytes in 255-space and round down. Track a +1 shift per
    // light contribution (gb 129–254, raw = gb−1).
    //
    // opts.shadow allows edge-only readings and dark edges below 160. Leave it off. Real
    // bars gave a correct m but wrong 0, period and | (docs/LAWS.md §8). Two producers
    // differed by one level (147 vs 148 and 40 vs 41).
    const shadowOpt = !!(opts && opts.shadow);
    // opts.rules supplies page rules. Descenders about 2 px wide plus soft edges can split
    // underlines, leaving pieces of 17 px or even 1 px (EFTA00382173). Check residue up to
    // two rows high within ±1 row of a rule. Extending rules in detectObjects also masked
    // serifs and cost big three glyphs.
    const rules = (opts && opts.rules) || null;
    const q = QUANT ? v => QUANT[v] : v => v;           // palette law (see quantMap)
    const ACC = acceptor(page, QUANT), okAt = ACC.ok, darkerAt = ACC.darker;
    const lin = set.linear;
    const W = page.w, cands = set.byPhy.get(phy) ?? [];
    // White means no ink explained yet.
    const y0 = Math.max(0, baseline - set.maxAsc), y1 = Math.min(page.h, baseline + set.maxDesc);
    const bw = xTo - xFrom, bh = y1 - y0;
    if (bw <= 0 || bh <= 0)
      return { glyphs: [], fails: [], frags: [], residual: 0, canvas: null, y0, y1, xFrom, xTo };
    // pooled means a finite maxGlyphs probe using shared buffers. Allocation took 10% of a
    // wrong-face pass. Final scans keep separate canvases because lines retain them.
    const pooled = maxGlyphs !== Infinity;
    const n = bw * bh;
    if (pooled && scratch.n < n) scratch = { n: n * 2, canvas: new Uint8Array(n * 2), skip: new Uint8Array(n * 2),
      isEdge: new Uint8Array(n * 2), isEdgeV: new Uint8Array(n * 2), shifts: new Uint8Array(n * 2) };
    const canvas = pooled ? scratch.canvas.fill(255, 0, n) : new Uint8Array(n).fill(255);
    const shifts = lin ? (pooled ? scratch.shifts.fill(0, 0, n) : new Uint8Array(n)) : null;   // producer +1 count per pixel
    // skip covers masks and absorbed failures. Copying page bytes alone makes later glyphs
    // blend with unread ink and can lose an intact word ending.
    const skip = pooled ? scratch.skip.fill(0, 0, n) : new Uint8Array(n);   // 1 marks another line's ink or tolerated dust.
                                            // skip 2 marks absorbed failure and 3 destroyed
                                            // box ink. Test edge composites against the bar
                                            // byte.
    const isEdge = pooled ? scratch.isEdge.fill(0, 0, n) : new Uint8Array(n);
    const isEdgeV = pooled ? scratch.isEdgeV.fill(0, 0, n) : new Uint8Array(n);   // Possible shadow anchors on vertical edges
    const edgeMap = mask._edge ?? null, edgeVMap = mask._edgeV ?? null;
    const colInk = scratchCol.ink, colOpen = scratchCol.open;   // Reuse per-column storage for tryCand.
    const pageAt = (x, y) => page.gray[y * W + x];
    const convAt = page.converted ? (x, y) => page.converted[y * W + x] : () => 0;
    const masked = (x, y) => skip[(y - y0) * bw + (x - xFrom)];
    // Track accepted ink in independent rule padding for the final check.
    const padCov = !pooled && rules ? new Uint8Array(n) : null;
    const padCan = padCov ? new Uint8Array(n).fill(255) : null;      // Composite on white in those cells
    const laid = (cv, g, p) => (g.lin ?? lin ? (cv * g.alpha[p] / 255 | 0) + (g.bytes[p] >= 129 && g.bytes[p] !== 255 ? 1 : 0) : (cv * (256 - g.alpha[p] - (g.alpha[p] >> 7))) >> 8);
    // Return window indices of unclaimed dark ink in underline padding near the baseline.
    // Exclude a rule's soft edge and the foot of a visible table border (EFTA00173953 p25).
    // Colour conversion can change at the rule itself (EFTA00428720 p1).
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
        // Compare with the rule's constant span. Two underscores can darken most of a short
        // link's padding. A uniform run wider than a sign suggests a drawn edge.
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
    // Return the nearby rule shade at (x, y), or −1. Measure from the ends of the stroke.
    // The middle of a 38 px piece between two descender gaps is too far from the rule. A different shade lasting
    // ≥4 px can be typed ink (gray 43 underscores beside black).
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
      // Include a matching soft row or its end. An underline 1⅓ rows high can register as
      // one row.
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
    // A different flat stroke without a word above may be a typed underscore. Another link
    // colour should have text above.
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
    // Judge unexplained ink from the band top. The window extends maxAsc above the baseline
    // for shape checks and can include previous descenders when capitals have accents.
    const cTop = bandTop === null || bandTop === undefined ? y0 : Math.max(y0, bandTop);
    // At a split, cBot leaves later rows for the next line. Still blend accepted glyphs
    // beyond it. Ordinary bands stay open below to include underscores.
    const cBot = bandBot === null || bandBot === undefined ? y1 : Math.min(y1, Math.max(bandBot, cTop));
    // opts.floodCache replays failed components for probes with the same bounds and anchor
    // sequence until the first accepted glyph changes the canvas. Fall back to a fresh flood
    // on mismatch. An unread page with 77 sets needed 470,000 floods per pass, eight per
    // probe.
    const fc = opts && opts.floodCache && maxGlyphs !== Infinity ? opts.floodCache : null;
    let fcLive = fc !== null, fcSteps = null, fcK = 0;
    if (fc) { const key = cTop + '|' + cBot + '|' + xFrom + '|' + xTo; fcSteps = fc.get(key); if (!fcSteps) fc.set(key, fcSteps = []); }
    // Count unexplained pixels per column while skipping objects and ink assigned to other
    // lines. Maintain counts on canvas writes so nextUnexplained can advance without
    // rescanning. Repeated scans took over 80% of reading time on dense pages.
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
              // Never count skipped pixels. A reconstructed palette may change a page byte
              // even when copied exactly, trapping the scan on that column (EFTA00093044
              // p332, 13 CPU hours).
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

    // Cache anchor groups by set, vertical phase and palette identity. BR_PIX needs every
    // trial for a complete rejection trace.
    let idx = null;
    if (!DBG_PIX) {
      const slot = TOL ? '_grpCache' + TOL : '_grpCache';     // Preserve the strict index during proposals.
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
    // Use the darkest acceptable byte (§9). A recovered 98 represented 95–100. Filtering on
    // 98 rejected a valid 96 in the tail of `j` (EFTA00682813 p1).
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
    // Cache the stem mask (<96 or skipped) per column for this anchor. A generation stamp
    // avoids clearing the cache.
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

    // Test glyph g at integer pen pi with the same blend and anchor checks for both search
    // paths.
    const tryCand = (g, pi, col) => {
      const gx = pi + g.dx, gy = baseline + g.dy;
      if (gx < xFrom || gx + g.w > xTo || gy < y0 || gy + g.h > y1) return null;
      // Reject early if the anchor cannot match.
      if (col < gx || col >= gx + g.w) return null;
      let exact = 0, pending = 0, skipped = 0, foreign = false, padExact = 0, padAnchor = 0, boxN = 0;
      let skippedEdges = 0, offPen = 0, offEdge = 0, penEdge = 0, edgeFit = null;  // penEdge counts pending colour at edges. edgeFit maps shade to compatible k values.
      const linG = g.lin ?? lin;
      const { inkC, inkR, inkB, inkA } = g, nInk = inkC.length;
      const rowBase = gy * W + gx, canBase = (gy - y0) * bw + (gx - xFrom);
      let anchorHit = 0, overlap = 0, edgeN = 0;
      const anchorRel = col - gx;
      for (let k = 0; k < nInk; k++) {
        const cc = inkC[k], rr = inkR[k];
        const pOff = rowBase + rr * W + cc;
        const ci = canBase + rr * bw + cc, sk = skip[ci];
        if (sk === 4 && okAt(pOff, inkB[k], TOL)) {          // This pad pixel matches the glyph on white.
          padExact++; if (cc === anchorRel) padAnchor++;    // Defer credit until other overlaps are known.
          continue;
        }
        // A rule cannot lighten a stroke. White padding rules out a dark cedilla below `c`
        // unless cleanup removed colour or the palette could shift it.
        if ((sk === 1 || sk === 4) && inkB[k] < 200 && page.gray[pOff] === 255 && mask[pOff] && !(page.whitened && page.whitened[pOff])) return null;
        if (sk) { skipped++; if (sk !== 3) foreign = true; if (sk === 3) boxN++; continue; }  // Masked or absorbed pixels give no evidence.
        if (isEdge[ci]) edgeN++;
        else if (canvas[ci] === 0) overlap++;            // Black hides every contribution.
        const gb = inkB[k], pv = page.gray[pOff], cv = canvas[canBase + rr * bw + cc];
        // Over white, nonlinear blending gives gb directly.
        if (cv === 255 && !linG && !DBG_PIX) {
          if (okAt(pOff, gb, TOL)) { exact++; if (cc === anchorRel) anchorHit++; }
          else if (darkerAt(pOff, gb, TOL)) pending++;   // darker: future glyph may composite
          else return null;
          continue;
        }
        // Apply the bar last. With opacity complement k, page = (gb·k)>>8 and paper gives
        // (255·k)>>8. Reversing the order missed by one level on about half the bytes of `>`
        // (EFTA00434905). Linear products commute. The palette can show a 195 edge as 194.
        // Predicting from 194 gave 188 where the page had 189 (14 of 93 lines). Try every k
        // that can show as this edge. One k must fit all pixels of the same edge shade.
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
        // A neighbour may already include this faint contribution within tolerance. Avoid
        // counting it twice.
        if (TOL && cv !== 255 && gb >= 255 - 2 * TOL) {
          skipped++;
          if (isEdge[ci]) skippedEdges++;
          continue;
        }
        // Use stored alpha. Both coverages for gb 0 predict alike. Overlapping curves can
        // each contribute a tolerance error.
        const t = cv !== 255 ? 2 * TOL : TOL;
        const a = inkA[k];
        let hit = false, minPred = 256;
        if (linG) {
          // For linear sets a is the raw byte gb−sh.
          const sh = gb >= 129 && gb !== 255 ? 1 : 0, s0 = lin ? shifts[canBase + rr * bw + cc] : 0;
          minPred = (((cv - s0) * a) / 255 | 0) + s0 + sh;
          // At linear overlaps also allow the page one level darker than the mapped
          // prediction. Junctions differed by one in 3 of 925 fitted pairs.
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
      // Pending pixels allow later overlap of a few columns. The limit below (35%) rejects
      // glyphs that only seem to fit inside solid dark ink, where most pixels are pending.
      // Count exact matches in rule padding only without
      // box, edge, foreign or overlapping ink. Padding can support an underlined dot but
      // cannot justify a clipped glyph.
      if (padExact) {
        if (!boxN && !edgeN && !foreign && !overlap) { exact += padExact; anchorHit += padAnchor; }
        else { skipped += padExact; foreign = true; }
      }
      // A bar scales a coloured pen differently from black. If most open pixels are
      // converted, discount uncertain edge pixels instead of waiting for another glyph
      // (`$3000`, EFTA00842046).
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
      // Near hidden links, 13 of 1,000 edge cells were one or two levels lighter than
      // expected. Require at least 12 exact open pixels and half the glyph, at most one
      // pending pixel and no foreign ink. Leave disputed cells unexplained.
      if (offEdge) {
        const open = exact - (edgeN - skippedEdges - offEdge);
        if (open < 12 || open < nInk * 0.5 || pending > 1 || foreign) return null;
      }
      const considered = nInk - skipped;
      let clipped = false, shadow = false;
      // Edge matches support a glyph but do not count as visible. A period inside an edge
      // column gave a false reading on v3.
      if (considered - edgeN < nInk * 0.5) {
        // Below half visible, reject foreign, pending or inexact evidence. The anchor must
        // also find only one fitting character in the pool.
        if (foreign || !considered || pending || exact !== considered) return null;
        // Black overlap can match anything. Require the entire unexplained anchor column so
        // one pixel of a nine-pixel shadow cannot establish `!`.
        if (overlap || anchorHit !== anchorNeed) {
          if (DBG_LINE !== null && DBG_LINE === baseline && maxGlyphs === Infinity)
            console.log(`    reject clipped '${g.ch}' pen ${pi + g.phx} (anchor ${col}): overlap ${overlap}, anchor hits ${anchorHit} of ${anchorNeed} unexplained, ${exact} exact / ${skipped} hidden`);
          return null;
        }
        // Require one complete exposed ink column unless testing a shadow anchor. Count open
        // pixels per column only on this rare path.
        let leaks = false;
        for (let c = 0; c < g.w; c++) { colInk[c] = 0; colOpen[c] = 0; }
        for (let k = 0; k < nInk; k++) {
          const cc = inkC[k], ci = canBase + inkR[k] * bw + cc;
          colInk[cc]++;
          if (!skip[ci] && !isEdge[ci] && canvas[ci] !== 0) colOpen[cc]++;
        }
        for (let c = 0; c < g.w && !leaks; c++) if (colInk[c] && colOpen[c] === colInk[c]) leaks = true;
        if (!leaks && !shadowAnchor) return null;
        // Require three deviating pixels for shadow-only matches. Single-pixel fits at dark
        // Courier edges confused `i` with `!`.
        if (!leaks && anchorNeed < 3) return null;
        clipped = true;
        shadow = !leaks;
      } else if (exact < considered * 0.5 || pending > considered * 0.35) return null;
      if (accepted.has(`${g.ch}@${pi + g.phx}`)) return null;  // after the pixel work: rare
      // Only open matches count toward identification. Edge matches still affect the score.
      return { g, pi, gx, gy, exact, pending, offEdge, score: exact - pending * 0.25 - offEdge, clipped, shadow, hidden: skipped,
        visible: exact - (edgeN - skippedEdges) };
    };
    // After open anchors, try unexplained side-edge deviations as possible shadows of
    // covered glyphs.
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
    // Check for a box body or edge within 2 px to the left.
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
    // A flood through col+2 can absorb the leading edge of the next letter in `pp`. Track
    // pixels later covered by accepted glyphs so they cannot sustain a □.
    let revive = null;
    let recSeen = null, recGen = 0;         // pixels some record has
    let failGuard = -1, nexts = 0;          // Track the last failed extent to group records under one □.
    let flVis = null, flGen = 0;            // flood visited map (module scratch, generation-stamped)
    const accepted = new Set();                          // "ch@pen" — never re-accept
    let edgeLeft = 0;                                    // Edge pixels still unexplained
    let cursor = xFrom, shadowCursor = xFrom;
    let chainPenQ = null;                   // expected next pen (¼-px units) after an accept
    const mk = scratchMk;                   // chain-probe column masks, cols col-2..col+1
                                            // m0/m1 hold ink bits and q0/q1 dark bits per
                                            // column.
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
      // Try the predicted pen and ±¼ px before the full scan. Styled spaces can shrink to
      // 2.4–2.8 px, so resynchronize on actual ink. Preserve anchor order col, col−1, col−2.
      if (chainPenQ !== null && chain) {
        for (let i = 0; i < 4; i++) {                    // page masks, cols col-2..col+1
          const x = col - 2 + i;
          if (x < xFrom || x >= xTo) { mk[4 * i] = -1; mk[4 * i + 1] = -1; mk[4 * i + 2] = -1; mk[4 * i + 3] = -1; }
          else { colMask(x); mk[4 * i] = pm0; mk[4 * i + 1] = pm1; mk[4 * i + 2] = pq0; mk[4 * i + 3] = pq1; }
        }
        // Compare all three probes before choosing. A comma can fit the bottom of a
        // semicolon at a neighbouring pen.
        const slot = [null, null, null];                 // best per anchor distance col−f
        for (const d of CHAIN_PROBES) {
          const penQ = chainPenQ + d;
          if (penQ < 0) continue;
          const ph = chain[penQ & 3];
          if (!ph) continue;
          const pi = penQ >> 2;
          // f = pi + dx + inkLeft must land in col−2…col.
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
      // Overlap can hide the first two ink columns.
      stemGen++;                             // Refresh after a change of window or skipped ink.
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
          if ((md[4 * mi] & ~aq0) | (md[4 * mi + 1] & ~aq1) | (md[4 * mi + 2] & ~bq0) | (md[4 * mi + 3] & ~bq1)) continue;
          // Check the stem before a full trial. Out-of-window glyphs would fail the bounds
          // check.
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
          // Break ties in original order so grouping cannot change the result.
          if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i))
            best = r;
        }
        }
        }
        if (best) break;
      }
      // A bar can hide the first ink column. At anchors just right of a box, try starts
      // under the box.
      if (!best && (shadowAnchor || touchesBox(col))) {
        for (const g of cands)
          for (let f = col - g.w + 1; f < col - 2; f++) {
            const r = tryCand(g, f - g.dx - g.inkLeft, col);
            if (!r) continue;
            if (r.clipped) clipped.push(r);
            else if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i)) best = r;
          }
      }
      // Require a single fitting character in this pool. A small pool can leave one match on
      // one pixel, so flag weak evidence.
      if (!best && clipped.length) {
        const chs = new Set(clipped.map(r => r.g.ch));
        if (chs.size === 1)
          for (const r of clipped)
            if (!best || r.score > best.score || (r.score === best.score && r.g._i < best.g._i)) best = r;
      }
      if (!best && shadowAnchor) continue;          // a shadow nobody fits: not a fail, not a □
      if (!best) {
        // Rasterizers can shift a curve by 1 px. Overlapping curves can exceed tolerance.
        // Ignore at most three residual pixels if each is faint or beside explained ink.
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
              // Retire even a rejected byte or the scan can repeat forever.
              if (!okAt(y * W + x, pageAt(x, y), 0) && !skip[(y - y0) * bw + (x - xFrom)]) {
                skip[(y - y0) * bw + (x - xFrom)] = 1;
                if (y >= cTop && y < cBot) unexpl[x - xFrom]--;
              }
            }
            cursor = col;
            continue;
          }
        }
        // Separate columns containing only underline residue before flooding. A 33 px
        // segment between `j` and `g` touched letter bases and the flood swallowed the
        // following period.
        if (ownRow && glyphs.length) {
          const rowsLeft = []; let own = 0;
          for (let y = cTop; y < cBot; y++) if (!skip[(y - y0) * bw + (col - xFrom)] && !okAt(y * W + col, canAt(col, y), 0)) { rowsLeft.push(y); if (ownRow(col, y) >= 0) own++; }
          if (own && own === rowsLeft.length) {
            for (const y of rowsLeft) for (let x = col, shade = ownRow(col, y); x === col || (x < xTo && pageAt(x, y) <= shade + 8); x++) {      // Include the stroke under unread letters.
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
        // Give up on this ink. Absorb it and record one □. The scan ends below once the
        // failure budget is spent.
        chainPenQ = null;                        // unexplained ink breaks the pen chain
        if (DBG_ON && maxGlyphs === Infinity) {
          console.log(`    fail @col ${col} baseline ${baseline}`);
          for (let y = cTop; y < cBot; y++)
            if (!okAt(y * W + col, canAt(col, y), 0))
              console.log(`      unexplained (${col},${y}) page=${pageAt(col, y)} canvas=${canAt(col, y)}`);
        }
        // Flood connected ink through the failed column. Absorb only through col+2 so joined
        // letters farther right get a trial. Absorbing whole columns can hide a separate
        // comma. Report one □ per blob.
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
          // Reuse a typed stack of window indices to avoid per-pixel calls.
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
          // Limit cached pixels to FLOOD_CACHE_PX. Replay cached components and flood the
          // rest live. With 22 sets the cache reached 1 GB (11 GB across 12 workers). On
          // three unread pages the limit cut memory from 1.32 to 0.47 GB while time rose
          // from 57 to 66 s.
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
            // Retire absorbed pixels even if setCan rejects them. A palette mismatch or
            // colour interval (§9) can trap the scan at one column (nimbusrom p2, 4 GB of
            // components).
            if (py >= cTop && py < cBot && !okAt(py * W + px, pageAt(px, py), 0))
              unexpl[px - xFrom]--;
          }
        }
        // Absorb rule fragments without recording failures (opts.rules).
        if (rules && comp.length) {
          let ry0 = 1e9, ry1 = -1;
          for (const k of comp) { const py = k & 0xffff; if (py < ry0) ry0 = py; if (py > ry1) ry1 = py; }
          if (ry1 - ry0 <= 1 && rules.some(r => ry0 >= r.y0 - 1 && ry1 <= r.y1) && !typedOn(comp)) {
            for (const k of comp) {
              const px = k >> 16, py = k & 0xffff;
              setCan(px, py, pageAt(px, py));
              skip[(py - y0) * bw + (px - xFrom)] = 2;
              // Retire rule pixels past col+2 too. Otherwise a rejected byte can repeat
              // empty floods until memory runs out (EFTA00039989 p4, 4 GB).
              if (px > col + 2 && py >= cTop && py < cBot && !okAt(py * W + px, pageAt(px, py), 0))
                unexpl[px - xFrom]--;
            }
            cursor = col;
            continue;
          }
        }
        // Classify failures after later glyphs and lines can explain them. A 22 px cluster
        // beside `TELL ME` left only 8 px. Keep all pixels of overlapping failures with
        // their □. Omitting them lost `7` without warning on EFTA00173953 p23.
        let fresh = col > failGuard;
        if (comp.length) {
          if (recSeen === null) { if (recSeenBuf.length < bw * bh) { recSeenBuf = new Int32Array(bw * bh * 2); recSeenGen = 0; } recSeen = recSeenBuf; recGen = ++recSeenGen; }
          for (const k of comp) { const i = ((k & 0xffff) - y0) * bw + (k >> 16) - xFrom; if (recSeen[i] !== recGen) { recSeen[i] = recGen; fresh = true; } }
        }
        if (fresh) { records.push({ col, comp, next: col <= failGuard }); if (col <= failGuard) nexts++; }
        failGuard = Math.max(failGuard, compRight);
        // Force progress if no pixel was absorbed. The ink remains unread.
        if (!comp.length && unexpl[col - xFrom] > 0) unexpl[col - xFrom] = 0;
        cursor = col;
        if (fails.length + records.length - nexts >= maxFails) break;
        continue;
      }
      // Keep pending predictions for the next glyph to blend with.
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
                     (cv !== 255 && q(pred) - pv === 1);   // The prediction can exceed the page by one.
          val = ok && !QUANT && !convAt(x, y) ? pv : pred;
          addSh(x, y, sh);
        } else {
          const e = ga + (ga >> 7);                     // single prediction (see tryCand)
          const pred = (cv * (256 - e)) >> 8;
          // Only plain unmapped page bytes can replace coverage. Keep the prediction for
          // palette and converted pixels (§9).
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
      cursor = col + 1;   // Revisit pending overlaps to the right.
    }                     // The accepted set prevents duplicates.
    // Check unclaimed padding separately. A Times underscore or the dot in 8 px `gmail.com`
    // can lie entirely there. Require all visible pixels to match and no other character to
    // tie. If rule rows hide part, require eight matches. Adjacent underscores can share a
    // darker pixel that both together must explain.
    const padRead = new Map(); let low = null;                // low includes signs confined to the pad.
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
          // A later glyph can cover the end already marked □.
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
    // Try a comma for a period or a semicolon for a colon when one or two tail pixels remain
    // in padding. Require the entire visible sign to match. Count even one unexplained
    // pixel. No tested set hid the entire difference under one rule row.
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
    // Classify only pixels still unread after later trials. A possible fragment spans at
    // most 13 columns (maxX−minX <13, roughly two letters). Link fragments up to 4 px apart
    // by their edge coordinates. Do not excuse visible text beside the next line's bar.
    //
    // With ≥3 open pixels, require a fitting glyph at least half hidden and none less
    // hidden, except for rims or through strokes (EFTA00381241). With fewer pixels, a
    // mostly visible fit still matters at eight matching pixels, or two near a low bar.
    // Matching margin pixels outside solid black count as visible. Five colon pixels there
    // distinguished `From:` from `From` (EFTA00828545).
    const inBar = i => {
      const black = step => { let n = 1; for (const s of [step, -step]) for (let k = 1; k < 5 && page.gray[i + k * s] <= 24; k++) n++; return n >= 5; };
      return page.gray[i] <= 24 && black(1) && black(W);
    };
    const restOfHidden = (dead, low) => {
      const own = new Set();
      for (const k of dead) { const i = (k & 0xffff) * W + (k >> 16); if (!mask[i]) own.add(i); }
      if (!own.size) return true;
      const few = own.size < 3;
      // A 1 px strip touching the bar throughout may belong to its rim.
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
    const failPix = new Map(); let runFail = null;  // failPix maps each failure column to remaining page pixels (x<<16|y). runFail groups records.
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
      // After reading descenders, check remaining ink on the rule rows within 24 px. A pixel
      // at 3% coverage between @ and g can join the g. Do not extend this check by ±1 row
      // because the baseline may hold an unread foot.
      if (rules) {
        let sy0 = 1e9, sy1 = -1;
        for (const k of dead) { const py = k & 0xffff; if (py < sy0) sy0 = py; if (py > sy1) sy1 = py; }
        if (rules.some(q => sy0 >= q.y0 && sy1 < q.y1 && minX <= q.x1 + 24 && maxX >= q.x0 - 24) && !typedOn(dead)) continue;
      }
      let of = maxX - minX < 13 && halos ? halos.filter(h => dead.some(k => (k >> 16) >= h[0] && (k >> 16) < h[1] && (k & 0xffff) >= h[2] && (k & 0xffff) < h[3])) : [];
      if (!of.length && lastFragRight >= 0 && minX - lastFragRight <= 4) of = lastHalos;
      // Halos extend three rows including the soft edge. A narrow stroke continuing at both
      // ends can be a table border.
      const goesOn = (from, y) => y < 0 || y >= page.h || dead.some(k => (k & 0xffff) === from && (mask[y * W + (k >> 16)] || page.gray[y * W + (k >> 16)] !== 255));
      const through = maxX - minX < 3 && dead.length >= maxY - minY + 1 && goesOn(minY, minY - 1) && goesOn(maxY, maxY + 1);
      // A tail below this line's bar can extend beyond its halo.
      if (!through) of = of.filter(h => maxY > h[2] && minY < h[3] - 1 && minY >= h[2] &&
        (maxY < h[3] || (minY > baseline && h[2] + 3 <= baseline - 4 && h[3] - 3 > baseline - 4)));
      if (!through && minY < baseline) of = of.filter(h => h[2] + 3 < baseline - 2 || dead.filter(k => !mask[(k & 0xffff) * W + (k >> 16)]).length < 2);
      if (maxX - minX < 13 && of.length && (through || restOfHidden(dead, of.every(h => h[2] + 3 >= baseline - 2)))) {
        lastFragRight = Math.max(lastFragRight, maxX); lastHalos = of;
        if (!frags.length || r.col > frags[frags.length - 1] + 4) frags.push(r.col);
      } else if (runFail !== null) {
        const to = failPix.get(runFail); for (const k of dead) to.push(k);      // Spreading a whole drawing can overflow the stack.
      } else if (!fails.length || r.col > fails[fails.length - 1] + 4) {
        fails.push(r.col);
        failPix.set(r.col, dead); runFail = r.col;
        // Count unexplained converted ink separately to keep neutral □ counts comparable
        // (LAWS §9).
        if (page.converted) {
          let col = 0;
          for (const k of dead) if (page.converted[(k & 0xffff) * W + (k >> 16)]) col++;
          if (col * 2 >= dead.length) colourFails.push(r.col);
        }
      } else {
        const to = failPix.get(runFail = fails[fails.length - 1]); if (to) for (const k of dead) to.push(k);      // same □ blob, merged
      }
    }
    // Restore left-to-right order after adding shadow matches.
    glyphs.sort((a, b) => a.pen - b.pen);
    // Sum running counts for the initial residual. Skipped pixels never enter these counts.
    let residual = edgeLeft, leftBehind = null;
    for (let x = 0; x < bw; x++) residual += unexpl[x];
    // Check ink left in an accepted glyph's first column because scanning resumes to its
    // right. On bare paper it may be an underline end (EFTA00649311 p3) or bar residue. A
    // mismatch on the glyph itself casts doubt on the reading.
    if (!pooled && residual > edgeLeft) {
      // Under a period or colon require a three-pixel stroke of rule shade or its soft end.
      // Other ink may be a punctuation tail.
      const ofRule = (x, y) => {
        const shade = ownRow ? ownRow(x, y) : -1; if (shade < 0) return false;
        const under = g => { const r = rasterOf(set, phy, g), at = Math.floor(g.pen) + (r ? r.dx : 0); return x >= at - 3 && x <= at + (r ? r.w : g.adv); };
        if (!glyphs.some(g => (g.ch === '.' || g.ch === ':') && under(g))) return true;
        const full = k => x + k >= 0 && x + k < W && pageAt(x + k, y) <= shade + 8, stroke = d => full(d) && full(2 * d) && full(3 * d);
        // In `g.g` two underline pixels can remain between descenders with paper above them.
        const same = k => Math.abs(pageAt(x + k, y) - shade) <= 1, top = Math.max(...rules.filter(r => y >= r.y0 && y < r.y1).map(r => r.y0));
        // Check above both. A soft end may lie under `g` beside a faint dot (Learning.pdf,
        // EFTA00813960 p3).
        if ([[0, 1], [0, -1], [1, 2], [-1, -2]].some(two => two.every(k => same(k) && pageAt(x + k, top - 1) >= 200))) return true;
        // A single dark tail pixel needs dark ink above.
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
        // Do not excuse ink beside a barely visible sign. Only two pixels supported `^` on
        // EFTA01080648 p1.
        const doubted = glyphs.some(g => g.unproven && g.pen < maxX + 3 && g.pen + g.adv > minX - 2);
        if (inHalo && !doubted && restOfHidden(px, false)) { residual -= px.length; if (!frags.includes(minX)) { frags.push(minX); frags.sort((a, b) => a - b); } continue; }
        (leftBehind ??= []).push(...px);               // crossed checks other lines after scanning.
      }
    }
    // Count unexplained dark padding as residual unless it belongs to the rule's soft edge
    // (LAWS §9). A comma one level off in underlined `Tuesday, May 8` could disappear from a
    // certified line.
    if (padCov) {
      const left = padLeft();
      if (DBG_LINE === baseline) for (const i of left) console.log(`    pad ink (${xFrom + i % bw},${y0 + (i / bw | 0)})`);
      residual += left.length >= 2 ? left.length : tails;
      for (const [i, o] of padRead) if (!okAt(o, padCan[i], 0)) residual++;      // Check the combined ink of adjoining underscores.
    }
    // In final scans, count removed colour inside the line from four pixels. Otherwise a
    // missing light-blue word can go unnoticed.
    if (!pooled && page.lost && glyphs.length) {
      const last = glyphs[glyphs.length - 1];
      const gx0 = Math.max(xFrom, Math.floor(glyphs[0].pen)), gx1 = Math.min(xTo, Math.ceil(last.pen + last.adv));
      // On the ten rows above the baseline check up to 30 px beyond both ends for lost names
      // or emoji. Three pixels can be the arm of `+`. Ignore tall components (2) beside the
      // line. Count small signs (3) inside only on those rows, from three pixels, to
      // distinguish a colon from a hidden descender. Skip masks because a bar edge may carry
      // a tint.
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

  // Return a matched-ink score for the first glyphs at (baseline, set, phy). Limit failures
  // so a wrong baseline cannot consume the whole band.
  const PROF = HAS_ENV && !!process.env.BR_PROF ? { n: 0, ms: 0, by: {} } : null;
  let profTag = 'primary';
  // Cache top-bar rows relative to baseline at vertical phase phy. For T E F Z 5 7 look in
  // the first three ink rows for dark pixels (<160) spanning half the ink width.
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
  // Copy the mask and clear rule rows plus ±2 rows. Preserve boxes.
  function unmaskRules(mask, rules, page) {
    const m2 = mask.slice();
    for (const ob of rules)
      for (let y = Math.max(0, ob.y0 - 2); y < Math.min(page.h, ob.y1 + 2); y++)
        for (let x = Math.max(0, ob.x0 - 1); x <= Math.min(page.w - 1, ob.x1); x++)
          if (m2[y * page.w + x] === 1 || m2[y * page.w + x] === 4) m2[y * page.w + x] = 0;
    return m2;
  }
  // Check whether every rule row can be a capital's top stroke.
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

  // Reproduce the producer's palette step (docs/LAWS.md §4, “The palette step is
  // libimagequant”). Compare colours in gamma space and diffuse visible errors in
  // alternating directions. Busy regions receive less error. Black text typically misses by
  // ≤1 level. Pen ramp entries 3–5 levels apart can miss by two and shift nearby pixels,
  // even white paper to (254,254,254). This model reproduced 598 of 601 footer prints
  // exactly.
  const LIQ_POWER = 0.5499 / 0.45455, LIQ_NOTICEABLE = 2 / 65536, LIQ_LEVEL = 15 / 16;
  const liqLut = Float64Array.from({ length: 256 }, (_, v) => Math.fround(Math.pow(v / 255, LIQ_POWER)));

  // Return the observed palette or null.
  function pagePalette(page) {
    if (page._palette !== undefined) return page._palette;
    const { w, h } = page, n = w * h, rgb = page.rgb ?? null, gray = page.gray;
    if (!rgb && (page.converted || page.whitened)) return (page._palette = null);   // Source colours are missing.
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
    // Keep tied entries. Either f4f4f4 or f4f5f5 can represent f4f4f5.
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

  // ideal is an Int32Array of 0xrrggbb, width W, starting at page row y0. Even page rows run
  // left to right. Include about 12 extra rows for contrast. Return each pixel's palette
  // index.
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
    // Diffuse less error at edges and in noise. Cache contrast on demand because few pixels
    // need it.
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
    const five = (below, pick) => {                    // Extreme value among this pixel and four neighbours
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
    // Include the next run's first pixel to match the library and observed pages.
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

    // Pass 7/16 ahead and 3/16, 5/16 and 1/16 to the next row.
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

  // Recover the raster that matched this glyph.
  function rasterOf(set, phy, q) {
    const all = (set._byKey ??= new Map());
    let m = all.get(phy);
    if (!m) {
      all.set(phy, m = new Map());
      for (const g of set.byPhy.get(phy) ?? []) { const k = `${g.ch}@${g.phx}@${g.src ?? ''}`; if (!m.has(k)) m.set(k, g); }
    }
    return m.get(`${q.ch}@${q.pen - Math.floor(q.pen)}@${q.src ?? ''}`) ?? null;
  }

  // Redraw L in its pen colours over the rest of the page. Return null or { proven, open }.
  // proven maps pixels explained only by palette reconstruction to their black-ink bytes.
  // open counts pixels neither method explains.
  function redrawLine(page, mask, explained, L, set, phy, baseline, yFrom, yTo, quant) {
    const palette = pagePalette(page);
    if (!palette) return null;
    const W = page.w, y0 = Math.max(0, L.y0 - 12), y1 = Math.min(page.h, L.y1 + 12), at = y0 * W;
    const ideal = new Int32Array((y1 - y0) * W), ink = new Uint8Array(ideal.length).fill(255);
    for (let i = 0; i < ideal.length; i++) ideal[i] = palette.colours[palette.index[at + i]];
    // Include matching glyph pixels in rule padding. A neighbour there shifted a `j` tail
    // from 197 to 199 (EFTA00714776 p2).
    const own = i => (!mask[i] || mask[i] === 4) && !explained[i];
    // Draw the bar over the letter before applying the palette.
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

  // Redraw an open line and restore ideal bytes only where the palette reproduces the page.
  // Rerun strict matching. Require improvement and verify every restored pixel used. A loose
  // proposal proves nothing. For another pen (loose), widespread shifts can exceed the usual
  // six open positions. Require a complete line.
  function settleLine(page, mask, explained, L, set, phy, baseline, yFrom, yTo, quant, rescan, loose = false) {
    if ((!loose && L.fails.length > 6) || !L.glyphs.length || !pagePalette(page)) return null;
    // The linear producer uses another palette step.
    if (L.glyphs.some(q => { const g = rasterOf(set, phy, q); return !g || (g.lin ?? set.linear); })) return null;
    const redraw = P => redrawLine(page, mask, explained, P, set, phy, baseline, yFrom, yTo, quant);
    // Treat near-white as paper only for proposals. Displaced ink before a glyph can swallow
    // its first columns.
    const paler = tol => {
      const gray = page.gray.slice(), converted = page.converted ? page.converted.slice() : null;
      for (let i = L.y0 * page.w; i < L.y1 * page.w; i++) if (gray[i] >= 255 - tol) { gray[i] = 255; if (converted) converted[i] = 0; }
      return { ...page, gray, converted };
    };
    // Continue only after finding a moved pixel. Extra attempts otherwise recovered three of
    // about 1,700 lines in 200 documents.
    const n = page.w * page.h, q = quant ? v => quant[v] : v => v;
    // Reuse earlier evidence only to propose matches.
    let sofar = null, idle = 0;                      // Two unchanged proposals suggest a different cause.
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
      // Partial improvements must preserve every placed letter without increasing residue. A
      // lower □ count alone can hide a missing word.
      if (!whole) {
        const have = new Set(S.glyphs.map(g => `${g.ch}@${g.pen}`));
        if (S.residual > was.residual || !was.glyphs.every(g => have.has(`${g.ch}@${g.pen}`))) continue;
      }
      const again = redraw(S);
      if (!again || [...r.proven.keys()].some(i => !again.proven.has(i))) continue;
      S.dithered = r.proven.size;                      // Number of pixels relying on reconstruction
      S.moved = moved;                                 // Reconstructed ranges [x, y, lo, hi]
      best = S;
      if (whole) break;
    }
    return best;
  }

  // Estimate one space advance from lines of one font. Mixing 16 px Nimbus Roman (4 px
  // space) with 12.36 px Courier (7.41 px) gave 3.98 px and doubled Courier spaces. Mixed
  // calibration doubled spaces on one in 20 certified lines.
  function spaceCalib(lines) {
    // Cluster positive gaps after subtracting each glyph's advance.
    const gaps = [];
    for (const L of lines)
      for (let i = 1; i < L.glyphs.length; i++)
        gaps.push(L.glyphs[i].pen - L.glyphs[i - 1].pen - L.glyphs[i - 1].adv);
    const pos = gaps.filter(g => g > 1.2 && g < 12).sort((a, b) => a - b);
    if (!pos.length) return null;
    // Treat the smallest dense cluster as one space.
    for (let i = 0; i < pos.length; i++) {
      const c = pos.filter(g => Math.abs(g - pos[i]) < 0.6);
      if (c.length >= Math.max(3, pos.length * 0.05)) return c.reduce((s, x) => s + x, 0) / c.length;
    }
    return null;
  }

  // readPage(page, sets, opts) → { lines, objects }. Supply { w, h, gray } with integral
  // bytes 0–255 in Uint8Array or Float32Array after colour cleanup. Choose sets and pools
  // before calling.
  //
  // opts.tol controls scanLine tolerance. Reuse carry = {} within one document for last {
  // set, phy } and picks mapping baselines to { set, phy, below }. formFields checks nearby
  // baselines in a verified pool. propose allows loose matches only if settleLine proves
  // the whole line. Supply progress(done, total) to yield every few bands.
  //
  // Lines include top, bot, baseline, phy, set, font, glyphs, fails, frags, residual,
  // clean, boxes, objects and optionally struck. Callers format text and positions using
  // spaceCalib.
  async function readPage(page, sets, opts) {
    const tol = opts?.tol || 0;
    const carry = opts?.carry;
    // Cache detection on the page by gray buffer identity for up to seven passes. Replace
    // the buffer when pixels change. Compare converted colours against intervals (colourInk,
    // LAWS §9). Exclude them from gray mapping. Treating recovered 216 as available beside
    // 215 lost 555 glyphs on email.
    let det = page._det;
    if (!det || det.gray !== page.gray) {
      const d = detectObjects(page);
      det = page._det = { gray: page.gray, mask: d.mask, objects: d.objects,
        bands: findBands(page, d.mask), quant: null };
    }
    // opts.quant accepts a 256-entry map directly (PDF /Indexed) or true for the page's
    // snapped or inferred map.
    const quant = opts?.quant
      ? (opts.quant.length === 256 ? opts.quant : (det.quant ??= (page._snapped || quantMap(page))))
      : null;
    const q = quant ? v => quant[v] : v => v;
    const ACC = acceptor(page, quant);                 // the page's acceptance law
    const { mask, objects } = det;
    // Extend box halos 2 px horizontally and 3 vertically. Include overlapping rule slices
    // within two rows. Narrow residue may be clipped text. A span of ≥14 px stays unread.
    const isBoxSlice = o => o.type === 'rule' && objects.some(b => b.type === 'box' &&
      o.y1 >= b.y0 - 2 && o.y0 <= b.y1 + 2 && Math.min(o.x1, b.x1) > Math.max(o.x0, b.x0));
    const halos = objects.filter(o => o.type === 'box' || isBoxSlice(o))
      .map(o => [o.x0 - 2, o.x1 + 2, o.y0 - 3, o.y1 + 3]);
    // Only independent rules can absorb broken underline pieces. Paper can separate a link
    // from the next bar.
    const touchesBox = o => objects.some(b => b.type === 'box' && o.y1 >= b.y0 && o.y0 <= b.y1 && Math.min(o.x1, b.x1) > Math.max(o.x0, b.x0));
    const scanOpts = { rules: objects.filter(o => o.type === 'rule' && o.name !== 'underlined blank' && !touchesBox(o)), shadow: !!opts?.shadow, halt: opts?.halt };
    const bands = det.bands;
    const lines = [];
    // Do not report an extra □ for underscores already read 2–3 rows below the baseline.
    const explained = new Uint8Array(page.w * page.h);
    explained._rows = new Uint8Array(page.h);  // per-row flags for scanLine's fused init
    // Try the previous set and vertical phase across page breaks. Verify them again.
    let n = 0, last = carry?.last ?? null;
    // Close lines can share a band when pitch is below maxAsc+maxDesc (12.36 px Outside In
    // Courier). Queue rows above the chosen window first to preserve order and assign shared
    // ink. Exclude unresolved failure pixels from explained even when the canvas holds their
    // page bytes.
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
      scanOpts.floodCache = new Map();      // Share floods only within this band.
      // Let the lower segment judge unexplained ink from the split onward.
      const clampBot = work[wi].clamp ? bot : null;
      if (opts?.progress && ++n % 6 === 0) {
        opts.progress(n, work.length);
        await new Promise(r => setTimeout(r, 0));
      }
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
      // Aim the 160 px probe at the cluster with most ink columns, bridging gaps ≤8 px. A
      // fragment near the left edge can point the probe into a bar.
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
      // Report nearby objects. Split output at box spans with 2 px horizontal padding. These
      // are detected boxes, not confirmed redactions. Underlines must never split words.
      const lineObjects = objects.filter(ob => ob.y0 < bot + 4 && ob.y1 > top - 4);
      // Look four rows beyond the band for objects but split only at boxes crossing
      // baseline−4. A neighbouring bar can split `30 Nov` into `3 0 Nov`. Without a
      // baseline, keep all overlapping boxes.
      const lineBoxes = (obs, yb) => obs.filter(ob => ob.type === 'box' &&
        (yb == null ? ob.y0 < bot && ob.y1 > top : ob.y0 <= yb - 4 && ob.y1 > yb - 4))
        .map(ob => [ob.x0 - 2, ob.x1 + 2]);
      // Try the previous winner first. Fall back to the sweep if the probe fails.
      let pick = work[wi].pick;          // pre-pinned by a band split below
      // Repeated layouts often preserve baselines despite changing ascenders and descenders.
      // Verify each earlier pick on this page.
      if (carry?.picks)
        for (const [yb, hint] of carry.picks) {
          if (pick) break;
          // Keep ordinary hints near the bottom (yb ≥ bot−maxDesc). Starting mid-stack can
          // strand lower lines.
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
      // Try each set and phase from one row below the ink up through maxDesc to allow
      // descenders.
      if (!pick)
      for (const set of sets)
        for (const phy of set.byPhy.keys())
          for (let yb = bot; yb >= bot - set.maxDesc && yb > top; yb--) {
            const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
            if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
          }
      // Search higher after a miss. A box corner can extend the band below the true
      // descenders (p2 y416 between redactions).
      tagPick('primary');
      if (PROF) profTag = 'floor';
      if (!pick)
        for (const set of sets)
          for (const phy of set.byPhy.keys())
            for (let yb = bot - set.maxDesc - 1; yb >= bot - set.maxDesc - 3 && yb > top; yb--) {
              const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score };
            }
      // Search below failed bands shorter than nine rows or with masked baseline ink. At 12
      // px an ascending letter spans nine rows versus 2 for `-`, 3 for `=`, 5 for `*` and 7
      // for `>`. A rule hid a 23-glyph line on nimbusrom. Unrestricted retries took 3.4 of
      // 6.4 s on EFTA00009865 p1.
      tagPick('floor');
      // Underscores lie entirely below their baseline (`>>> ______`).
      if (!pick && bot - top <= 2 && x1 - x0 >= 24) {
        for (const set of sets) if (set.byPhy.get(0)?.some(g => g.ch === '_')) for (const phy of set.byPhy.keys()) for (let yb = top; yb >= bot - set.maxDesc && yb > 0; yb--) {
          const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
          if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score, flat: true };
        }
      }
      if (PROF) profTag = 'below';
      // A split can end above the upper baseline (nimbusrom p1 y131, segment ending at 129).
      // A box below usually belongs to the next line.
      const objBelow = bot - top >= 9 && objects.some(ob => ob.type === 'rule' && ob.y0 >= bot - 1 && ob.y0 <= bot + 4 && ob.x1 > x0 && ob.x0 < x1);
      if (HAS_ENV && process.env.BR_PICK && !pick) console.error(`  below-sweep band ${top}-${bot}: short=${bot - top < 9} objBelow=${objBelow} clamp=${!!work[wi].clamp}`);
      if (!pick && (bot - top < 9 || objBelow || work[wi].clamp))
        for (const set of sets)
          for (const phy of set.byPhy.keys())
            for (let yb = bot + 1; yb <= bot + set.maxAsc && yb <= page.h; yb++) {
              const score = probeBaseline(page, mask, set, phy, yb, Math.max(0, xp - 2), Math.min(page.w, x1 + 20), tol, quant, top, explained, clampBot, scanOpts);
              if (score > 0 && (!pick || score > pick.score)) pick = { set, phy, yb, score, below: true };
            }
      // Search within each candidate window when the band exceeds maxAsc+maxDesc. At 12 px
      // pitch with 10–12 px of ink, three lines can touch. On EFTA00521182 p12 band [55,89),
      // baselines were 64, 76 and 88. The whole band's anchor x37 scored zero. The bottom
      // line's x215 scored 102 at baseline 88.
      const winAnchor = (yb, set) => {
        const ci = new Uint8Array(page.w);
        for (let y = Math.max(top, yb - set.maxAsc); y < Math.min(bot, yb + set.maxDesc); y++) {
          const off = y * page.w;
          for (let x = x0; x <= x1; x++)
            if (page.gray[off + x] < 255 && !mask[off + x]) ci[x] = 1;
        }
        return denseStart(ci, x0, x1);
      };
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
      // Anchor on the bottom line first so the upper rows can form a separate band.
      tagPick('below');
      if (PROF) profTag = 'packed';
      if (!pick) packedSweep(bot - Math.max(...sets.map(s => s.maxDesc)), bot, true);
      // If that fails, try any line. At 12 px pitch a 15 px window includes unread
      // descenders from above. At 18 px pitch it would not. One match lets us separate the
      // neighbouring rows.
      if (!pick) packedSweep(top + 1, bot - Math.max(...sets.map(s => s.maxDesc)) - 1, false);
      tagPick('packed');
      // Upper strokes can mask the first letters under ±2 rows of padding (EFTA01150379,
      // nine lines holding 513 bytes of one attachment). Retry without the top rules. Keep
      // the pick only if all of them align with its capitals.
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
      // A loose probe can suggest a line in another pen. Only settleLine can confirm it.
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
        // Treat ink confined to box halos as possible spill from covered letters.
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
        // Assume sparse 1–2 px specks are graphic residue. Keep dense clusters of three or
        // more pixels as unread.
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
      // Queue unreachable rows above the window first. Retain the lower pick and move its
      // top to the split so it cannot split there again.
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
        // A mid-band pick can also leave lines below yb + maxDesc. Queue them next.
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
      // Extend a letter width into a bar where paper permits. Otherwise even a visible `p`
      // stem may fail the bounds test (EFTA00393815).
      let xl = Math.max(0, x0 - 2), xr = Math.min(page.w, x1 + 4);
      if (halos.length) {
        const wT = Math.max(0, pick.yb - pick.set.maxAsc), wB = Math.min(page.h, pick.yb + pick.set.maxDesc);
        const under = x => { let bar = false; for (let y = wT; y < wB; y++) { const i = y * page.w + x; if (mask[i] === 2) bar = true; else if (page.gray[i] !== 255 && !mask[i]) return false; } return bar; };
        for (let n = 0; n < 24 && xr < page.w && under(xr); n++) xr++;
        for (let n = 0; n < 24 && xl > 0 && under(xl - 1); n++) xl--;
      }
      let L = scanLine(page, mask, pick.set, pick.phy, pick.yb,
        xl, xr, Infinity, Infinity, tol, quant, halos, top, explained, clampBot, scanOpts);
      // Adjacent T E F Z 5 or 7 tops can form a 40 px false rule. Padding and strike
      // detection then hid eight characters without a □ (EFTA01150379, 232 base64 lines).
      // Retry with cap-line rules exposed. Require no more □ and no fewer glyphs. A real
      // border leaves unread ink and fails this test.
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
      // A 20 px probe extension can find a neighbouring line from a band of dots. If no
      // glyph survives in the band, leave it unread for the final overlap check.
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
      // Reject below-band picks that explain mostly lower ink. A dot can find its own `i`
      // below. Genuine separators explain ink inside their band.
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
      // Label pooled lines by the most frequent glyph source so a Times heading in Courier
      // mail keeps its own name.
      {
        const votes = new Map();
        for (const g of L.glyphs) if (g.src) votes.set(g.src, (votes.get(g.src) ?? 0) + 1);
        L.font = votes.size
          ? [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]
          : pick.set.name;
      }
      L.boxes = lineBoxes(lineObjects, pick.yb);
      L.objects = lineObjects;
      // Omit struck text and mark the loss as residual. When visible, require ink above and
      // below in the same column. A table border otherwise erased dates nine rows higher
      // (EFTA00173953 p25). Across 57 rules in 32 documents, at least 43% of a drawn row
      // shared its light shade versus ≤15% for joined letter tops (EFTA01252255). Require
      // 30% within eight levels of the 95th percentile. Assume a crossing if page edges or
      // masks prevent checking.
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
      // Observed strikes at 0.19–0.44 em above baseline. Limit the 10-row window to about
      // half an em to avoid the previous line's underline.
      const strikes = lineObjects.filter(ob => ob.type === 'rule' && ob.x1 - ob.x0 >= 5 &&
        ob.y0 >= pick.yb - Math.min(10, Math.round(pick.set.sizePx / 2)) && ob.y1 <= pick.yb - 2 &&
        // Exclude box slices.
        !objects.some(b => b.type === 'box' && ob.y1 >= b.y0 - 2 && ob.y0 <= b.y1 + 2 &&
          Math.min(ob.x1, b.x1) > Math.max(ob.x0, b.x0)) && through(ob));
      if (strikes.length) {
        // Require more than half the advance so a touching parenthesis survives.
        const had = L.glyphs.length + L.fails.length;
        L.glyphs = L.glyphs.filter(g => !strikes.some(sb => Math.min(g.pen + g.adv, sb.x1) - Math.max(g.pen, sb.x0) > g.adv / 2));
        L.fails = L.fails.filter(c => !strikes.some(sb => c >= sb.x0 - 4 && c < sb.x1 + 4));
        L.struck = strikes.map(sb => [sb.x0, sb.x1]);
        if (L.glyphs.length + L.fails.length < had) L.residual++;      // Omitting text prevents certification.
      }
      L.clean = L.fails.length === 0 && L.residual === 0;
      // Cache this pick as a hint even if the line is open.
      if (carry) (carry.picks ??= new Map()).set(pick.yb, { set: pick.set, phy: pick.phy, below: pick.below });
      lines.push(L);
      // Table cells may share a band but differ in baseline (about 900 □ on EFTA00173953
      // pp20–26). Retry runs with ≥2 failures or width ≥14 px in their own window across
      // sets, phases and plausible descenders. One failure near a bar may be residue.
      // Several may be text (EFTA01219078). Retrying lone glyphs cut 49 □ to 17 on p24 but
      // made the wrong pass win on two of 300 documents even with a ±2-row guard
      // (docs/NEXT-bulk.md).
      if (L.fails.length && L.failPix) {
        // Split at blank rows because one run can include two cells (`12` above `10:00:00`,
        // EFTA00780620 p2).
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
          // Avoid splitting text within a line. Another font's vertical phase can shift a
          // reading by one row. On EFTA00961975 both the same baseline and a 1 px shift
          // split a name into three lines and lost letters. Separate cells differed by 8–9
          // rows.
          if (L.glyphs.some(g => g.pen + g.adv > r.x0 - 4 && g.pen < r.x1 + 4)) return false;
          let side = null;
          const pxFrom = Math.max(0, r.x0 - 2), pxTo = Math.min(page.w, r.x1 + 20);
          for (const set of sets)
            for (const phy of set.byPhy.keys())
              for (let yb = r.y1 + 1; yb >= r.y1 + 1 - set.maxDesc && yb > top; yb--) {
                if (Math.abs(yb - pick.yb) <= 2) continue;  // Skip baselines within 2 rows of the line's own. Fonts and phases differ by a row.
                const score = probeBaseline(page, mask, set, phy, yb, pxFrom, pxTo, tol, quant, top, explained, clampBot, scanOpts);
                if (score > 0 && (!side || score > side.score)) side = { set, phy, yb, score };
              }
          // Form values may sit 1–2 rows from labels. After ordinary retries fail, use the
          // verified page pool and search from the label because a rule may mask the value's
          // foot.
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
          // Transfer failures to the side line only if it reads glyphs and leaves fewer □ or
          // at least four glyphs per □. One □ can represent a whole cell.
          if (!L2.glyphs.length || (L2.fails.length >= r.n && L2.fails.length * 4 > L2.glyphs.length)) return false;
          if (side.field) {
            // Require a complete value of ≥3 glyphs from one source distinct from the label.
            const src = L2.glyphs[0].src;
            if (!src || src === L.font || L2.glyphs.length < 3 || L2.fails.length || L2.residual ||
                !L2.glyphs.every(g => g.src === src)) return false;
          }
          recordExplained(L2);
          // Transfer only judged rows. Otherwise `US` can claim the address above it
          // (EFTA00772670).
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
    // Retract a □ if other lines account for all its pixels as text or failures. Start with
    // lines having fewest □. A line's own absorbed pixels cannot clear its failure.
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
    // A lower line may explain a detached dot above an `i`. Check again after all lines
    // finish.
    const kept = lines.filter(L => {
      if (L.set) return true;
      for (let y = L.top; y < L.bot; y++) {
        const off = y * page.w;
        for (let x = 0; x < page.w; x++)
          if (page.gray[off + x] < 255 && !mask[off + x] && !explained[off + x]) return true;
      }
      return false;
    });
    // Removed colour can leave no band. For partial reads (det.part), callers handle the
    // final ink check.
    if (!det.part && !tol) crossed(page, mask, kept, quant);
    return { lines: det.part ? kept : withAccount(page, withWiped(kept, wipedRows(page, det, kept)), objects), objects };
  }

  // Report rows lost to colour cleanup (docs/LAWS.md §9). A violet `On Friday, … wrote:`
  // disappeared entirely on EFTA00465885. scanLine checks nearby losses. Exclude pieces at
  // least half covered by objects, bar spill, strokes ≤2 rows high and ≥16 px long, and
  // shapes ≥30 px tall (page.lost 2) with their contents.
  /** Return text-like removed pieces [{ px, x0, x1, y0, y1, spill }] with inclusive bounds.
   * spill means inside a bar halo. One-row strokes need only overlap it horizontally. */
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
        // A single row from a bar can be a hidden link's underline (EFTA00957724).
        const spill = det.objects.some(o => o.type === 'box' && y0 >= o.y0 - 3 && y1 < o.y1 + 3 && (y0 === y1 ? x1 >= o.x0 - 2 && x0 < o.x1 + 2 : x0 >= o.x0 - 2 && x1 < o.x1 + 2));
        pieces.push({ px, x0, x1, y0, y1, spill });
      }
    }
    const out = pieces.filter(p => !tall.some(t => p.x0 >= t[0] - 2 && p.x1 <= t[1] + 2 && p.y0 >= t[2] - 2 && p.y1 <= t[3] + 2));
    page._wiped = { det: det.mask, pieces: out };
    return out;
  }
  /** Return unread lines marked wiped for remaining removed colour. */
  function wipedRows(page, det, lines) {
    const rows = [], pieces = page.lost ? wipedPieces(page, det) : [], has = new Set();
    // Include tails below the baseline because another pen may have recovered the whole
    // glyph.
    if (pieces.length) for (const L of lines) if (L.set) for (const q of L.glyphs) { const g = rasterOf(L.set, L.phy, q); if (g) for (let k = 0; k < g.inkC.length; k++) has.add((L.baseline + g.dy + g.inkR[k]) * page.w + Math.floor(q.pen) + g.dx + g.inkC[k]); }
    for (const p of pieces) {
      if (p.px.every(i => has.has(i))) continue;
      // Avoid counting ink scanLine or an unread row already covers.
      if (lines.some(L => (L.set && L.glyphs.length ? p.y1 >= L.baseline - 10 && p.y0 < L.baseline && p.x1 >= L.glyphs[0].pen - 30 && p.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 30
        : !L.fragOnly && p.y1 >= L.top && p.y0 < L.bot))) continue;
      if (p.spill) continue;
      const on = rows.find(r => p.y0 <= r.bot && p.y1 >= r.top - 1);      // Group picture residue across rows.
      if (on) { on.top = Math.min(on.top, p.y0); on.bot = Math.max(on.bot, p.y1 + 1); on.x0 = Math.min(on.x0, p.x0); }
      else rows.push({ top: p.y0, bot: p.y1 + 1, x0: p.x0 });
    }
    return rows.map(({ top, bot, x0 }) => ({ top, bot, baseline: null, glyphs: [], fails: [x0], fragOnly: false, colour: true, wiped: true,
      residual: 0, boxes: det.objects.filter(o => o.type === 'box' && o.y0 < bot && o.y1 > top).map(o => [o.x0 - 2, o.x1 + 2]), objects: [], set: null }));
  }
  /** Insert each new row before the next lower line. */
  function withWiped(lines, rows) {
    if (!rows.length) return lines;
    const out = [...lines];
    for (const r of rows) { const at = out.findIndex(L => (L.top ?? 0) >= r.bot); out.splice(at < 0 ? out.length : at, 0, r); }
    return out;
  }

  /** Test only the longest uninterrupted part of row y in [a, b). Return it if typed, else
   * null. Repeated underscores and dashes have evenly spaced seams as shallow as two levels
   * (8 px advance in Times 16, 8.9 in Arial). Longer interruptions split the stroke. not
   * excludes letters and bars. cut permits a partial last sign at a bar and a 16 px minimum. */
  function typedStroke(v, w, y, a, b, not, cut = false) {
    const off = y * w, says = x => !(not && not(off + x)), count = new Map(); let m = -1, most = 0, n = 0;
    for (let x = a + 1; x < b - 1; x++) if (says(x)) { const c = (count.get(v[off + x]) ?? 0) + 1; n++; count.set(v[off + x], c); if (c > most) { most = c; m = v[off + x]; } }
    if (count.size < 2 || most < 0.6 * n) return null;
    const seam = x => says(x) && Math.abs(v[off + x] - m) >= 2; let part = null, from = a, at = [];
    const ends = (to, next) => { if (!part || to - from > part.b - part.a) part = { a: from, b: to, at }; from = next; at = []; };
    for (let x = a + 1; x < b - 1; x++) if (seam(x)) { const e = x; while (x < b - 1 && seam(x)) x++; if (x - e > 3) ends(e, x); else at.push((e + x - 1) / 2); }
    ends(b, b); ({ a, b, at } = part);
    while (a < b && !says(a)) a++; while (b > a && !says(b - 1)) b--;      // Do not penalize hidden end seams.
    return b - a >= (cut ? 16 : 24) && evenSteps(at, a, b, not && says, cut) ? { a, b } : null;
  }
  /** Look for regular advances of 4–16.5 px across [a, b). Allow one missing seam in three. */
  function evenSteps(at, a, b, says, cut) {
    const N = at.length, d = at.slice(1).map((p, k) => p - at[k]), one = [...d].sort((p, q) => p - q)[(d.length - 1) >> 2];      // A faint third seam can make half the intervals span two steps.
    if (N < 2 || one < 4 || one > 16.5) return false;
    // Count local steps and use their mean across bars. Rounding 7.1 px to 7 across 33 steps
    // can change the count by one.
    const single = d.filter(g => g < 1.5 * one), mean = single.reduce((p, q) => p + q, 0) / single.length;
    const k = [0]; for (const g of d) k.push(k[k.length - 1] + Math.max(1, Math.round(g / (g > 3 * one ? mean : one))));
    const mk = k.reduce((p, q) => p + q, 0) / N, ma = at.reduce((p, q) => p + q, 0) / N; let sxy = 0, sxx = 0;
    for (let i = 0; i < N; i++) { sxy += (k[i] - mk) * (at[i] - ma); sxx += (k[i] - mk) ** 2; }
    const step = sxy / sxx, shows = (x, e) => { let n = e - x; if (says) for (let i = Math.ceil(x); i < e; i++) if (!says(i)) n--; return n; }, head = shows(a, at[0]), tail = shows(at[N - 1], b); let seen = k[N - 1] + 1;
    if (says) for (let j = 0; j <= k[N - 1]; j++) { const x = ma + (j - mk) * step; if (!k.includes(j) && !(says(Math.floor(x)) && says(Math.ceil(x)))) seen--; }
    if (N < 0.6 * seen || head > 2.5 * step || tail > 2.5 * step || at.some((p, i) => Math.abs(p - ma - (k[i] - mk) * step) > 1.25)) return false;
    // Two seams imply three signs. Check both ends unless a bar cuts one short.
    return N > 2 || (cut ? Math.min(Math.abs(head - step), Math.abs(tail - step)) <= 1.5 && Math.max(head, tail) <= step + 2.5 : Math.abs(head - step) <= 1.5 && Math.abs(tail - step) <= 1.5);
  }

  // Overlapping rows (docs/LAWS.md §18)
  /** crossed(page, mask, lines, quant) updates certified lines in place. Rows 6–9 px apart
   * can share pixels. A y tail can turn `it` into `ít`. Check combined ink because scanLine
   * skips previously explained pixels. Try same-font alternatives matching independent
   * pixels without exceeding page darkness. When a mismatch has one fully explaining
   * character, use it. Flag unresolved alternatives as unproven and the line as ambiguous.
   * No alternative does not establish that the other row is correct. */
  function crossed(page, mask, lines, quant) {
    const W = page.w, H = page.h, accept = acceptor(page, quant), q = quant ? v => quant[v] : v => v;
    // { g, s, x, y } holds a placed glyph and its raster s. on(p) maps page pixels to raster
    // indices.
    const on = p => { if (!p.on) { p.on = new Map(); for (let k = 0; k < p.s.inkC.length; k++) p.on.set((p.y + p.s.inkR[k]) * W + p.x + p.s.inkC[k], k); } return p.on; };
    // Include failed columns. An unread row can contain ink anywhere.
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
    // Return [byte, accumulated shifts] after one more glyph, as in tryCand.
    const over = (c, { p, k, lin }) => {
      const a = p.s.inkA[k], b = p.s.inkB[k];
      if (!lin) return [(c[0] * (256 - a - (a >> 7))) >> 8, 0];
      const sh = b >= 129 && b !== 255 ? 1 : 0; return [(((c[0] - c[1]) * a) / 255 | 0) + c[1] + sh, c[1] + sh];
    };
    const byteOf = list => list.reduce(over, [255, 0])[0];

    const rows = lines.filter(L => (L.set ? L.glyphs.length : !L.fragOnly));
    // Attribute first-column residue only after all lines finish so it cannot select a font.
    // A lower F overlapped the line 13 px above (EFTA00330275 p2).
    for (const L of rows) if (L.set && L.leftBehind) {
      const its = L.leftBehind.filter(k => rows.some(M => M !== L && M.set && reachOf(M).at.some(p => (k >> 16) >= p.x && (k >> 16) < p.x + p.s.w && on(p).has((k & 0xffff) * W + (k >> 16))))).length;
      L.residual -= its; L.clean = !L.fails.length && !L.residual; L.leftBehind = null;
    }
    for (const L of rows) {
      if (!L.set || !L.clean) continue;
      const own = reachOf(L), near = rows.filter(M => M !== L && !(M.set && M.baseline === L.baseline)).filter(M => { const r = reachOf(M); return r.y0 < own.y1 && r.y1 > own.y0 && r.x0 < own.x1 && r.x1 > own.x0; });
      if (!near.length) continue;
      const inRows = y => near.some(M => { const r = reachOf(M); return y >= r.y0 && y < r.y1; }), blind = i => mask[i] && mask[i] !== 4;      // (an object covers it: no evidence)
      // Use the page byte or the moved byte used for another pen or palette correction.
      const moved = new Map(); for (const M of [...near, L]) for (const [x, y, lo, hi] of M.moved ?? []) moved.set(y * W + x, [lo, hi]);
      const ok = (i, v) => { const m = moved.get(i); return m ? v >= m[0] && v <= m[1] : accept.ok(i, v, 0); }, darker = (i, v) => { const m = moved.get(i); return m ? v > m[1] : accept.darker(i, v, 0); };
      // The page does not reveal drawing order.
      const gives = (i, list) => ok(i, byteOf(list)) || (list.length > 1 && (ok(i, byteOf([...list].reverse())) || (list.some(e => e.lin) && q(byteOf(list)) - page.gray[i] === 1)));
      // ink lists glyphs per pixel from upper to lower rows.
      const ink = new Map(), at = i => ink.get(i) ?? [], entry = (M, p, k) => ({ M, p, k, lin: p.s.lin ?? M.set.linear });
      const lay = (M, p) => { for (const [i, k] of on(p)) if (ink.has(i)) ink.get(i).push(entry(M, p, k)); else ink.set(i, [entry(M, p, k)]); };
      for (const M of [L, ...near].filter(M => M.set).sort((a, b) => a.baseline - b.baseline)) for (const p of reachOf(M).at) if (p.x < own.x1 && p.x + p.s.w > own.x0) lay(M, p);

      const high = Math.ceil(0.75 * L.set.sizePx);
      // Call f(pixel) on p and possible replacement h where rows overlap. Stop on true.
      const inPlace = (p, h, f) => {
        const x0 = Math.min(Math.floor(p.g.pen), p.x, h ? h.x : W), x1 = Math.max(Math.ceil(p.g.pen + p.g.adv), p.x + p.s.w, h ? h.x + h.s.w : 0);
        const y0 = Math.min(L.baseline - high, p.y, h ? h.y : H), y1 = Math.max(L.baseline, p.y + p.s.h, h ? h.y + h.s.h : 0);
        for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) if (inRows(y)) for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) if (f(y * W + x)) return true;
        return false;
      };
      // Find a mismatch after replacing p by h or omitting less.
      const wrong = (i, p, h, less) => {
        let list = at(i); if (h) { list = list.filter(e => e.p !== p); if (on(h).has(i)) list.push(entry(L, h, on(h).get(i))); }
        if (less) list = list.filter(e => !less.includes(e.p));
        return !blind(i) && (list.length > 0 || page.gray[i] !== 255) && !gives(i, list);
      };
      const comesOut = (p, h, less) => !inPlace(p, h, i => wrong(i, p, h, less));

      const doubt = (p, n, also) => { p.g.unproven = true; (L.ambiguous ??= []).push({ pen: p.g.pen, ch: p.g.ch, also }); L.residual += n; L.clean = false; };
      for (const p of own.at) {
        // A colon within a drawn T stem has no independent pixels.
        const around = own.at.filter(o => o !== p && o.g.ch !== p.g.ch && o.g.pen <= p.g.pen && o.g.pen + o.g.adv >= p.g.pen + p.g.adv);
        if (around.some(o => [...on(p).keys()].every(i => on(o).has(i)))) { doubt(p, 1, []); continue; }
        const bad = new Set(); inPlace(p, null, i => { if (wrong(i, p)) bad.add(i); });
        // Black can hide the difference between l and i under a bold M.
        const black = !bad.size && inPlace(p, null, i => at(i).some(e => e.M !== L && e.p.s.inkB[e.k] <= 8));
        if (!bad.size && !black) continue;
        // Check whether removing neighbouring letters explains the mismatch.
        if (bad.size) { const cross = [...new Set([...on(p).keys(), ...bad].flatMap(i => at(i).filter(e => e.M !== L).map(e => e.p)))]; if (cross.some((m, k) => cross.slice(k).some(n => comesOut(p, null, [m, n])))) continue; }
        const free = i => bad.has(i) || (inRows(Math.floor(i / W)) && (at(i).some(e => e.M !== L) || wrong(i, p)));
        const alone = [...on(p).keys()].filter(i => !blind(i) && !free(i));
        // A dot inside an s may belong to a zero below.
        const inside = bad.size > 0 && around.length > 0;
        let others = [];
        if (alone.length && !inside) {
          // Anchor on the independent pixel nearest midgray.
          const pin = alone.reduce((a, i) => (Math.abs(page.gray[i] - 128) < Math.abs(page.gray[a] - 128) ? i : a)), x = pin % W, y = (pin - x) / W, there = at(pin).filter(e => e.p !== p);
          for (const s of L.set.byPhy.get(L.phy)) if (s.ch !== p.g.ch) for (let k = 0; k < s.inkC.length; k++) {
            const h = { s, x: x - s.inkC[k], y: L.baseline + s.dy }; if (h.y + s.inkR[k] !== y || h.x < 0 || h.x + s.w > W || h.y < 0 || h.y + s.h > H || !gives(pin, [...there, entry(L, h, k)])) continue;
            const fits = i => { const list = at(i).filter(e => e.M === L && e.p !== p); if (on(h).has(i)) list.push(entry(L, h, on(h).get(i))); return blind(i) || gives(i, list) || (free(i) && darker(i, byteOf(list))); };
            // Leave identical images such as en and em dashes to the twin check.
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

  // Check final text against page colours (docs/LAWS.md §18). A cleanup mask can hide
  // punctuation or entire names. Use named objects but check ordinary blocks and strokes
  // independently. Never change letters here.
  /**
   * account(page, lines, objects) returns unexplained pieces or null without source
   * colours. Each has inclusive x0, x1, y0, y1, pixel count px, black-pixel equivalent ink,
   * peak darkness dark (0–255), contact flag at and possible bar remnant tip.
   *
   * Allow glyphs, □, named objects, uniform blocks ≥5×5 px and uniform lines ≥16 px with
   * crossings, soft ends and gaps around descenders. Keep repeated typed strokes distinct.
   * Allow 2 px rims (§8). Tips include attached ink up to 4 px above or 6 below, nearby
   * specks up to three pixels and underline ends.
   */
  const FAINT = 11;                                    // Allow near-white palette and paper variation.
  function account(page, lines, objects) {
    const { w, h } = page, N = w * h, rgb = page.rgb ?? page.shown ?? null;
    if (!rgb && (page.converted || page.whitened)) return null;
    // by codes are 1 glyph or □, 2 block, 3 line, 4 rim, 5 picture and 6 unexplained.
    const col = new Int32Array(N), ink = new Uint8Array(N), by = new Uint8Array(N), inRow = new Int32Array(h), inCol = new Int32Array(w); let marks = null;
    const signs = new Set();                           // Include strokes adjoining a recognized underscore.
    for (const L of lines) {
      if (!L.set) continue;
      for (const q of L.glyphs) {
        const g = rasterOf(L.set, L.phy, q); if (!g) continue;
        const x0 = Math.floor(q.pen) + g.dx, y0 = L.baseline + g.dy;
        for (let k = 0; k < g.inkC.length; k++) { const x = x0 + g.inkC[k], y = y0 + g.inkR[k]; if (x >= 0 && x < w && y >= 0 && y < h) { by[y * w + x] = 1; if (q.ch === '_') signs.add(y * w + x); } }
      }
      // Use only active □ because failPix retains pixels transferred to other cells.
      for (const c of L.fails) for (const k of L.failPix?.get(c) ?? []) { by[(k & 0xffff) * w + (k >> 16)] = 1; (marks ??= new Uint8Array(N))[(k & 0xffff) * w + (k >> 16)] = 1; }
    }
    let open = 0;                                      // Stop if letters explain every pixel.
    for (let y = 0, i = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++, i++, o += 3) {
      let v, c;
      if (rgb) { const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]; if ((r & g & b) === 255) continue; v = r < g ? (r < b ? r : b) : (g < b ? g : b); c = r << 16 | g << 8 | b; }
      else { v = page.gray[i]; if (v === 255) continue; c = v * 0x010101; }
      ink[i] = 255 - v; col[i] = c;
      if (!by[i] && ink[i] > FAINT) { open++; inRow[y]++; inCol[x]++; }
    }
    if (!open) return [];
    // Count consecutive rows starting here with five same-colour pixels to the right
    // including this one.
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
    // A black bar's last row can be gray 5 or 6.
    if (block) { const more = []; for (let i = w; i < N - w; i++) if (!block[i] && ink[i] > FAINT) for (const d of [1, -1, w, -w]) if (block[i + d] && alike(col[i], col[i + d])) { more.push(i); break; } for (const i of more) { block[i] = 1; if (!by[i]) by[i] = 2; } }
    // Horizontal and vertical lines
    const ends = [];
    const walk = (start, step, len, across) => {
      const found = []; let bits = null, strokeTo = -1;
      // Check the entire stroke for typed seams deeper than 24 levels. Ignore glyphs, bars
      // and their edges.
      const typed = (a, last) => {
        if (step !== 1) return false;
        let p = a, q = last + 1, cut = false; while (p > 0 && ink[start + p - 1] > FAINT) p--; while (q < len && ink[start + q] > FAINT) q++;
        for (let k = start + p; k < start + q; k++) if (by[k] === 2) { cut = true; break; }
        const s = typedStroke(ink, w, start / w, p, q, i => by[i] === 1 || by[i] === 2 || by[i - 1] === 2 || by[i + 1] === 2 || (i >= w && by[i - w] === 2) || (i < N - w && by[i + w] === 2), cut);
        strokeTo = q;
        // Count even short continuations of a typed underscore. Check its third pixel too
        // because the last can overlap a link underline.
        const goes = (e, d) => [1, 3].every(n => signs.has(start + e + n * d) && alike(col[start + e + n * d], col[start + e]));
        if (!(s && Math.min(s.b, last + 1) - Math.max(s.a, a) > 0.8 * (last + 1 - a)) && !goes(a, -1) && !goes(last, 1)) return false;
        for (let k = a; k <= last; k++) signs.add(start + k);
        return true;
      };
      // Limit soft ends to the stroke thickness.
      const thin = q => { for (let k = q[0]; k <= q[1]; k++) for (const d of [across, -across]) { const j = start + k * step + d; if (j >= 0 && j < N && ink[j] > FAINT && by[j] !== 1 && by[j] !== 3) return false; } return true; };
      for (let a = 0; a < len;) {
        const s = start + a * step;
        if (by[s] === 1 || by[s] === 2 || ink[s] <= FAINT) { a++; continue; }
        let b = a, own = 0, last = a;
        for (; b < len; b++) { const i = start + b * step; if (by[i] === 1 || by[i] === 2) continue; if (ink[i] <= FAINT || !(alike(col[i], col[start + last * step]) || alike(col[i], col[s]))) break; own++; last = b; }
        // Dotted rules alternate one coloured pixel and one paper pixel. Here paper and
        // black both have colour code 0.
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
    // Allow one corner column up to three pixels high.
    for (const [e, out, across] of ends) for (const d of [across, -across]) {
      const c = []; for (let i = e + d; c.length < 4 && i >= 0 && i < N && !by[i] && ink[i] > FAINT; i += d) c.push(i);
      if (c.length < 4 && c.every(i => ink[i + out] <= FAINT && (ink[i - out] <= FAINT || by[i - out]))) for (const i of c) by[i] = 3;
    }
    // In 4–8 px gaps, punctuation may fit only in the rims (`NAME/NAME`). Require vertical
    // colour continuity there. Narrower gaps may expose a hidden slice. Compare each channel
    // because peak ink alone cannot distinguish yellow from black.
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
      // Check up to 4 px above or 6 below a block. over requires ink throughout. scanLine
      // checks side fragments separately.
      const near = (i, over) => { if (block) for (const d of [w, -w]) for (let k = 1; k <= (d === -w ? 6 : 4); k++) { const j = i + k * d; if (j < 0 || j >= N || (over && ink[j] <= FAINT)) break; if (block[j]) return covers(j, i); } return false; };
      // Allow continuity through rim ink such as a hidden @ bowl.
      const at = px.some(i => near(i, true) || [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1].some(d => by[i + d] === 4 && ink[i + d] > least) || (block && [1, -1].some(d => { for (let k = 1; k <= 4; k++) { const j = i + k * d; if (j < 0 || j >= N || ink[j] <= FAINT) return false; if (block[j]) return covers(j, i); } return false; })));
      // A single row at the foot may underline a hidden link. Hyphens sit higher and typed
      // underscores have seams.
      const foot = () => { if (!block || y0 !== y1 || signs.has(px[0])) return false; for (let k = 1; k <= 4; k++) for (const j of [px[0] - (px[0] % w - x0) - k, px[0] + (x1 - px[0] % w) + k]) if (j >= 0 && j < N && block[j]) return covers(j, px[0]) && (j + 4 * w >= N || !block[j + 4 * w]); return false; };
      // A gap between bars can expose 1–2 rows of a sign.
      const slice = block !== null && y1 - y0 < 2 && px.every(i => between(i, i % w));
      const least3 = block && px.length <= 3 && px.every(i => { for (let v = -3; v <= 3; v++) for (let u = -3; u <= 3; u++) { const j = i + v * w + u; if (j >= 0 && j < N && block[j] && covers(j, i)) return true; } return false; });
      if (marks && px.some(i => { for (let v = -w; v <= w; v += w) for (let u = -1; u <= 1; u++) if (marks[i + v + u]) return true; return false; })) continue;      // what goes on from a □ is said with it
      out.push({ x0, x1, y0, y1, px: px.length, ink: sum / 255, dark, tip: !!least3 || (at && px.every(i => near(i, false))) || foot() || slice, at });
    }
    return out;
  }

  /** loneSpeck(page, L, px) tests a trailing □ using 2–64 failPix pixels. Unidentified 2–3
   * pixel marks occur far right on EFTA00880826. Check coordinate spans below ¼ em (minimum
   * limit 2 px), with clear paper three ems either side and one above and below. A leading
   * bullet can be five ems away (EFTA00417391), so keep leading marks on the line. */
  function loneSpeck(page, L, px) {
    if (!px || px.length < 2 || px.length > 64) return false;
    if (!page.rgb && !page.shown && (page.converted || page.whitened)) return false;      // Missing colours prevent a separate ink check.
    const { w, h, gray } = page, em = L.set.sizePx, size = Math.max(2, em / 4), last = L.glyphs[L.glyphs.length - 1], own = new Set(px);
    // Extend the pixel set while walking it. Ink can continue beyond judged rows.
    for (const k of own) for (let v = -1; v <= 1 && own.size <= 64; v++) for (let u = -1; u <= 1; u++) { const x = (k >> 16) + u, y = (k & 0xffff) + v; if (x >= 0 && y >= 0 && x < w && y < h && gray[y * w + x] < 255) own.add(x << 16 | y); }
    let x0 = w, x1 = 0, y0 = h, y1 = 0, ink = 0;
    for (const k of own) { const x = k >> 16, y = k & 0xffff; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); ink += 255 - gray[y * w + x]; }
    if (x1 - x0 >= size || y1 - y0 >= size || ink < 255) return false;      // Accounting can miss less than one black pixel.
    if (x0 < last.pen + last.adv + 3 * em) return false;
    for (let y = Math.max(0, Math.floor(y0 - em)); y <= Math.min(h - 1, y1 + em); y++) for (let x = Math.max(0, Math.floor(x0 - 3 * em)); x <= Math.min(w - 1, x1 + 3 * em); x++)
      if ((gray[y * w + x] < 255 || page.lost?.[y * w + x]) && !own.has(x << 16 | y)) return false;
    return true;
  }

  /** Return a repeated sign's column over a bar or −1. A soft bar edge can scale every pixel
   * by the same factor. Without this check a row of 40 underscores was certified with only
   * 19 (EFTA00534681 p1). */
  function goesOn(page, L) {
    const { w, h, gray } = page, G = L.glyphs, joins = (p, q) => p && q && p.ch === q.ch && Math.abs(q.pen - p.pen - p.adv) < 1;
    for (let n = 0; n < G.length; n++) for (const way of [1, -1]) {
      const g = G[n]; if (/[\p{L}\p{N}]/u.test(g.ch) || (g.ch !== '_' && !joins(G[n - 1], g) && !joins(g, G[n + 1]))) continue;      // Exclude ordinary repetitions such as dd before a covered name.
      if (way > 0 ? joins(g, G[n + 1]) : joins(G[n - 1], g)) continue;
      // Five vertical black pixels suggest a bar at or below the sign.
      const barAt = x => { for (let y = Math.max(0, L.baseline - Math.ceil(L.set.sizePx)), run = 0; y < Math.min(h, L.baseline + 12); y++) { run = gray[y * w + x] <= 24 ? run + 1 : 0; if (run >= 5) return true; } return false; };
      const at = p => { const pen = Math.round(4 * p) / 4, s = rasterOf(L.set, L.phy, { ...g, pen }); return s && { s, x: Math.floor(pen) + s.dx }; };
      // Try four signs with adjacent variants because a bar can start mid-sign.
      for (let k = 1; k <= 4; k++) for (const off of [0, -0.25, 0.25]) for (const last of [false, true]) {
        const pen = g.pen + way * k * g.adv + off, one = at(pen), all = [one, at(pen - way * g.adv), last ? null : at(pen + way * g.adv)].filter(Boolean); if (!one) break;
        const x0 = Math.floor(pen) + 1, x1 = Math.ceil(pen + g.adv); if (x0 < 0 || x1 >= w || G.some(q => q.pen < pen + g.adv - 1 && q.pen + q.adv > pen + 1)) break;
        // Require the bar to continue beyond the final sign. Its own soft edge also ends.
        if (!barAt((x0 + x1) >> 1) || (last && !barAt(way > 0 ? Math.min(w - 1, x1 + 2) : Math.max(0, x0 - 3)))) continue;
        for (let r = 0; r < one.s.h; r++) {
          const y = L.baseline + one.s.dy + r; if (y < 0 || y >= h) continue;
          // Return 0 for no common factor, 1 for a match or 2 for a nonuniform match.
          const gives = signs => {
            const row = new Float64Array(x1 - x0 + 1).fill(1); for (const { s, x } of signs) for (let i = 0; i < s.inkC.length; i++) if (s.inkR[i] === r) { const c = x + s.inkC[i] - x0; if (c >= 0 && c < row.length) row[c] *= s.inkB[i] / 255; }
            let lo = 2, hi = 0, soft = 0; row.forEach((v, c) => { if (v < lo) { lo = v; soft = gray[y * w + x0 + c] / v; } hi = Math.max(hi, v); });
            const contrast = (hi - lo) * soft; if (soft > 257 || soft < 60 || !row.every((v, c) => Math.abs(gray[y * w + x0 + c] - v * soft) <= Math.max(1.5, contrast / 5))) return 0;
            return contrast < 4 ? 1 : 2;
          };
          if (gives(all) === 2 && !gives(all.slice(1))) return x0;      // Exclude existing tails such as the first j in jj.
        }
      }
    }
    return -1;
  }

  /** Return the column of a possible typed underscore at an underline gap or end, or −1. A
   * drawn stroke has one shade. Another flat shade suggests a missed sign. */
  function strayStroke(page, L) {
    const sign = L.set.byPhy.get(L.phy)?.find(g => g.ch === '_'); if (!sign) return -1;
    // Stay on this font's underscore rows. The next line can start immediately below
    // (EFTA00427242 p1).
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

  /** withAccount(page, lines, objects) returns lines after checking residual ink. Move
   * isolated □ specks out of fails. Keep letters and baselines. Mark nearby losses with
   * unsaid columns and residual within 30 px. Other losses can form open rows. Respect
   * existing unread rows, fragments and tips. */
  function withAccount(page, lines, objects) {
    lines = lines.filter(L => L.set || !L.unsaid);     // Reset previous results before rechecking.
    for (const L of lines) if (L.unsaid) { L.residual -= L.unsaidInk; L.clean = !L.fails.length && !L.residual; delete L.unsaid; delete L.unsaidInk; }
    for (const L of lines) if (L.set && L.failPix && L.fails.length && L.glyphs.length) {
      const keep = L.fails.filter(c => !loneSpeck(page, L, L.failPix.get(c)));
      // Report isolated specks separately even if account ignores a lone black pixel.
      for (const c of L.fails) if (!keep.includes(c)) (L.specks ??= []).push(L.failPix.get(c));
      if (keep.length < L.fails.length) { L.fails = keep; L.clean = !keep.length && !L.residual; }
    }
    // Skip full accounting when there are open lines but no certificate to check.
    if (!lines.some(L => L.set && L.clean) && lines.some(L => !L.fragOnly && !L.clean)) return lines;
    const pieces = account(page, lines, objects), rows = [];
    const open = (L, x, ink) => { const n = Math.ceil(ink); (L.unsaid ??= []).push(x); L.unsaidInk = (L.unsaidInk ?? 0) + n; L.residual += n; L.clean = false; };
    // A □ on one row can hide a gap on another. A comma in `Apr 02 2011` belonged to a □ six
    // rows lower (EFTA00561361). Check how far the neighbouring letters reach.
    const onRows = (L, ys) => ys.filter(y => y >= L.baseline - 0.8 * L.set.sizePx && y < L.baseline + 0.25 * L.set.sizePx).length > 0.6 * ys.length;
    const inside = (L, x0, x1) => L.glyphs.some((g, n) => { const p = L.glyphs[n - 1], end = p && p.pen + p.adv; return p && end <= x0 + 2 && x0 - end <= 6 && g.pen >= x1 - 1 && g.pen - x1 <= 8; });
    // Exclude ink already covered by this line, such as the tops of `22` (EFTA00628998).
    const reads = (L, px, x0, x1) => {
      const on = new Set(); for (const g of L.glyphs) if (g.pen <= x1 + 2 && g.pen + g.adv >= x0 - 2) { const r = rasterOf(L.set, L.phy, g); if (r) for (let k = 0; k < r.inkC.length; k++) on.add((Math.floor(g.pen) + r.dx + r.inkC[k]) << 16 | (L.baseline + r.dy + r.inkR[k])); }
      return px.filter(k => on.has(k)).length > 0.5 * px.length;
    };
    for (const M of lines) if (M.set && M.failPix) for (const c of M.fails) {
      const left = new Set(M.failPix.get(c) ?? []);
      for (const first of left) {                      // One □ can cover several pieces.
        left.delete(first); const px = [first]; let x0 = first >> 16, x1 = x0, y0 = first & 0xffff;
        for (let k = 0; k < px.length; k++) for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) { const q = px[k] + (u << 16) + v; if (left.delete(q)) { px.push(q); x0 = Math.min(x0, q >> 16); x1 = Math.max(x1, q >> 16); y0 = Math.min(y0, q & 0xffff); } }
        if (px.length < 3) continue;
        const ys = px.map(k => k & 0xffff), em = M.set.sizePx;
        const edge = ys.every(y => y === y0) && objects.some(o => o.type === 'box' && x1 >= o.x0 - 2 && x0 < o.x1 + 2 && y0 >= o.y0 - 2 && y0 < o.y1 + 2);      // (a bar's soft edge)
        // Quotes and underscores may fit either row. Keep both open when uncertain. For
        // close side-by-side cells prefer the nearer line.
        const gap = L => { let g = 99; for (const q of L.glyphs) g = Math.min(g, Math.max(0, q.pen - x1 - 1, x0 - q.pen - q.adv)); return g; };
        // A flat stroke under letters may be an underline (`(o)`, EFTA00460542 p1). A blank
        // has no letters above.
        const flat = L => y0 >= L.baseline && ys.every(y => y <= y0 + 1) && L.glyphs.some(g => Math.min(g.pen + g.adv, x1 + 1) - Math.max(g.pen, x0) > (x1 - x0 + 1) / 3);
        const its = L => { const d = M.baseline - L.baseline, far = edge || flat(L) ? 99 : gap(L); return far <= 12 && (Math.abs(d) < 0.6 * L.set.sizePx ? far < gap(M) : d > 0 ? y0 < L.baseline + 0.2 * L.set.sizePx && y0 < M.baseline - 0.6 * em : y0 >= M.baseline - 0.2 * em); };
        for (const L of lines) if (L !== M && L.set && L.clean && L.glyphs.length && Math.abs(L.baseline - M.baseline) < 2 * Math.max(em, L.set.sizePx) && onRows(L, ys) && (inside(L, x0, x1) || its(L)) && !reads(L, px, x0, x1)) open(L, x0, px.length / 2);
      }
    }
    // Check the lower half separately. A merged □ can hide one letter near the text (`$0`
    // for `$40` in cells 10 px apart).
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
    // A sign without room between letters may belong to another row (`P'rice`).
    for (const L of lines) if (L.set && L.clean) for (let n = 1; n + 1 < L.glyphs.length; n++) {
      const p = L.glyphs[n - 1], g = L.glyphs[n], q = L.glyphs[n + 1];
      if (g.adv > 0 && g.adv < 0.4 * L.set.sizePx && p.pen + p.adv + g.adv - q.pen > 0.75 * g.adv) { open(L, Math.floor(g.pen), 1); break; }
    }
    // Check for small glyphs entirely inside another row's strokes. Two periods came from
    // stems in `Departure` (EFTA00562460).
    const darks = new Map(), dark = (L, g) => { const r = rasterOf(L.set, L.phy, g); if (!r) return []; let d = darks.get(r); if (!d) { d = []; for (let k = 0; k < r.inkC.length; k++) if (r.inkB[k] < 200) d.push([r.dy + r.inkR[k], r.dx + r.inkC[k]]); darks.set(r, d); } return d.map(([y, x]) => (L.baseline + y) * page.w + Math.floor(g.pen) + x); };
    for (const L of lines) if (L.set && L.clean) for (const M of lines) if (M !== L && M.set && L.clean && Math.abs(M.baseline - L.baseline) < 0.8 * M.set.sizePx) for (const g of L.glyphs) {
      const near = M.glyphs.filter(q => q.pen < g.pen + g.adv + 2 && q.pen + q.adv > g.pen - 2); if (!near.length) continue;
      const own = dark(L, g); if (!own.length || own.length > 12) continue;
      if (near.some(q => { const d = dark(M, q), has = new Set(d); return d.length > own.length && own.every(i => has.has(i)); })) { open(L, Math.floor(g.pen), own.length / 2); break; }
    }
    for (const q of pieces ?? []) {
      // A pale period may equal only ¼ black pixel. In 63 of 551 sets a period has just one
      // strong pixel. Count one between letters.
      if (q.ink < 0.25) continue;
      if (q.ink * 255 < 1.25 * q.dark && !lines.some(L => L.set && L.glyphs.length && q.y1 < L.baseline && q.y0 >= L.baseline - 0.8 * L.set.sizePx && q.x1 >= L.glyphs[0].pen - 12 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 12)) continue;
      const tall = q.y1 - q.y0 + 1, up = L => Math.ceil(0.8 * L.set.sizePx), down = L => Math.ceil(0.25 * L.set.sizePx);
      const over = L => Math.min(q.y1 + 1, L.baseline + down(L)) - Math.max(q.y0, L.baseline - up(L));
      // A short stroke under letters may underline `1-` before a bar.
      const under = L => tall <= 2 && q.y0 >= L.baseline && (q.at || q.x1 - q.x0 >= 3) && L.glyphs.some(g => Math.min(g.pen + g.adv, q.x1 + 1) - Math.max(g.pen, q.x0) > (q.x1 - q.x0 + 1) / 3);
      if (lines.some(L => !L.set && !L.fragOnly && q.y1 >= L.top && q.y0 < L.bot)) {      // Check nearby letters even when an unread row covers the ink.
        const L = lines.find(L => L.set && L.clean && onRows(L, [q.y0, q.y1]) && L.glyphs.length > 1 && q.x1 >= L.glyphs[0].pen - 8 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 8); if (L && !under(L) && !q.tip && !L.frags?.some(f => f >= q.x0 - 4 && f <= q.x1 + 4)) open(L, q.x0, q.ink);
        continue;
      }
      // Beyond 30 px assume a different column (red `Baggage` beside black `1PC`).
      const beside = L => q.x1 >= L.glyphs[0].pen - 30 && q.x0 <= L.glyphs[L.glyphs.length - 1].pen + L.glyphs[L.glyphs.length - 1].adv + 30;
      // Measure from the nearest letters in each cell.
      const away = L => Math.max(0, L.glyphs[0].pen - q.x1, q.x0 - L.glyphs[L.glyphs.length - 1].pen - L.glyphs[L.glyphs.length - 1].adv);
      const near = lines.filter(L => L.set && L.glyphs.length && tall < 2 * L.set.sizePx && over(L) > 0).sort((a, b) => over(b) - over(a) || away(a) - away(b)), on = near.find(beside);
      if (on && (under(on) || on.frags?.some(f => f >= q.x0 - (q.at ? 8 : 4) && f <= q.x1 + 4))) continue;
      if (q.tip && on && on.clean && q.y0 < on.baseline && q.y1 >= on.baseline - 3 && inside(on, q.x0, q.x1)) { open(on, q.x0, q.ink); continue; }
      if (q.tip) { if (near[0]) near[0].frags = [...near[0].frags ?? [], q.x0].sort((a, b) => a - b); continue; }
      // Keep both cells open if neither is clearly closer. A blank after `Name:` can also
      // overlap the line below.
      if (on) { for (const L of near) if (L === on || ((away(on) > 2 || (away(L) <= 8 && Math.abs(L.baseline - on.baseline) >= 3)) && beside(L) && over(L) >= 0.6 * tall && !L.frags?.some(f => f >= q.x0 - 4 && f <= q.x1 + 4))) open(L, q.x0, q.ink); continue; }
      // Avoid an extra row for fragments of a reported □ such as a seal's faint edge.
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

  // Apply Q once before detection. The pixel viewer does the same on its copy so both
  // compare the same bytes.
  function snapConverted(page, Q) {
    if (!page.converted || page._snapped) return page;
    for (let i = 0; i < page.gray.length; i++) if (page.converted[i]) page.gray[i] = Q[page.gray[i]];
    page._snapped = Q;
    page._det = null;
    return page;
  }

  // colourInk(w, h, rgb, stride, indexed, pictures) recovers black coverage for coloured
  // text (docs/LAWS.md §9). stride is 3 for RGB or 4 for RGBA. MuPDF maps channel C to
  // (65280−(255−C)·e)>>8 with e = cov+(cov>>7). The matching black byte is
  // (255·(256−e))>>8.
  //
  // Start components at channel spread ≥4 and grow through spread ≥1.
  //
  // Return gray, converted (1 for recovered pixels), convertedN, removed count, pens
  // [r,g,b,count] and bandLo/bandHi. Colour pages also return whitened, lost, graphics and
  // penAt.
  //
  // A palette colour can represent several coverages. Map each pen ramp (e from 0 to 256)
  // through page colours and accept the resulting interval instead of trusting one
  // estimate.
  //
  // Exclude missingPictures icons before grouping ink but keep their palette entries. A
  // touching blue B disappeared from Build.com on EFTA00434221.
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
    // Return [e, maximum channel error] for the best fit to (r,g,b) with pen C.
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
    const hist = new Map();                            // Count possible solid pen colours.
    for (let i = 0, o = 0; i < N; i++, o += stride)
      if (spread[i] >= 32 && 255 - gray[i] >= 128) {              // (an icon's cells are white here)
        const k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        hist.set(k, (hist.get(k) || 0) + 1);
      }
    const cand = [];
    // Try dark colours (≥128 levels below white, channel spread ≥32) occurring ≥12 times,
    // darkest first. Skip shades already explained. Full coverage is a guess. Georgia 12 pt
    // `blue` in #2e75b6 had 18 solid pixels. A thin Courier link repeated a partial shade
    // nine times. Lowering the count to four changed no other page in a 90-page colour
    // sample.
    for (const [k, c] of hist) if (c >= 12) cand.push({ C: [k >> 16, (k >> 8) & 255, k & 255], c });
    cand.sort((a, b) => (a.C[0] + a.C[1] + a.C[2]) - (b.C[0] + b.C[1] + b.C[2]));
    const pens = [];
    for (const q of cand) if (!pens.some(p => fitE(p.C, q.C[0], q.C[1], q.C[2])[1] <= 1)) pens.push(q);
    // A palette bin centre such as (255,5,5) can stretch the ramp. Use a primary endpoint
    // only with repeated dark shades on its axis. Keep other colours as measured.
    if (indexed) for (const p of pens) {
      const k = p.C.findIndex(v => v >= 254);
      if (k < 0) continue;
      const i = (k + 1) % 3, j = (k + 2) % 3;
      if (p.C[i] !== p.C[j] || p.C[i] > 8) continue;
      const shades = new Set(cand.filter(({ C }) => C[k] >= 254 && C[i] === C[j]).map(({ C }) => C[i]));
      if (shades.size >= 8) p.C = [0, 1, 2].map(ch => ch === k ? 255 : 0);
    }
    // Palette gray 42 can appear as (39,45,42). Removing tints contributed to 2,180 unread
    // marks across 69 pages (EFTA00173953). Ignore neutral palette entries with spread ≤8 as
    // seeds unless a pen explains them. Letter tints spanned 2–7 levels versus 75 for some
    // emblem entries.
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
    const graphics = [], wide = new Set();             // Large removed components
    let removed = 0, convertedN = 0;
    const whitened = new Uint8Array(w * h);      // detectObjects uses removed colour to identify graphics.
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
      // Fit only the dark core (gray ≤191, at least 64 levels below white). Ramps converge
      // near white. JPEG noise cost 555 glyphs in email. Require ≥4 core pixels and ≥75%
      // fitting within one level per channel. Measured agreement was 87–100% for text in
      // three documents and 15% for the DOJ seal.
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
        // Save emblem bounds for detectObjects. Neutral specks may remain inside.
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
        // Keep three core pixels if they span both rows and columns. A straight strip may be
        // a clipped letter (`mailto:`).
        if (core.length >= 4 || (core.length === 3 && !core.every(i => ((i / w) | 0) === ((core[0] / w) | 0)) && !core.every(i => i % w === core[0] % w))) lostCores.push(core);
        // Recheck small pieces against nearby pens. Dots with 1–2 dark pixels miss the
        // four-pixel minimum (`visacentral.com`). Allow up to 12 pixels, or 24 with a
        // channel ≤200. The lower stroke of a blue equals sign can span 18–20 pixels without
        // a qualifying core.
        if (members.length <= 12 || (members.length <= 24 && members.some(i => rgb[i * stride] <= 200 || rgb[i * stride + 1] <= 200 || rgb[i * stride + 2] <= 200))) orphans.push(members);
      }
    }
    // Search up to 12 px for separated signs with dark ink (`arrive - about` and `PHONE :`).
    const orphanFits = (C, members) => members.every(i => { const o = i * stride; return fitE(C, rgb[o], rgb[o + 1], rgb[o + 2])[1] <= 1; });
    for (const members of orphans) {
      let pi = -1;                                     // Look for a compatible nearby pen.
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
        whitened[i] = 0;                               // Restore this ink or cleanup can mask punctuation as debris (EFTA00777891 p1).
        penOf.set(i, pi);
      }
    }
    // A bar covering 98% of a link can leave (0,0,4). Keep it beside three neutral black
    // pixels to avoid breaking the bar.
    if (removed) {
      const back = [];
      for (let i = 0; i < N; i++) {
        if (!whitened[i] || converted[i]) continue;
        const o = i * stride, x = i % w;
        // A spread under four beside neutral ink can be palette gray. Removing (248,248,249)
        // at the tip of `<` ruled it out (EFTA00670498).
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
    // Record unexplained dark cores in page.lost so cleanup cannot certify a missing word.
    // Code 1 marks ordinary cores of ≥4 pixels, 2 marks heights ≥30 px (possible graphics)
    // and 3 marks three-pixel corners (dots or clipped tails).
    let lost = null;
    for (const core of lostCores) {
      let top = h, bot = 0;
      for (const i of core) { const y = (i / w) | 0; if (y < top) top = y; if (y > bot) bot = y; }
      const as = bot - top + 1 >= 30 ? 2 : core.length === 3 ? 3 : 1;
      for (const i of core) if (!converted[i] && gray[i] === 255) (lost ??= new Uint8Array(N))[i] = as;
    }
    // Accepted coverage intervals
    let bandLo = null, bandHi = null;
    if (convertedN) {
      bandLo = new Uint8Array(N); bandHi = new Uint8Array(N);
      const colours = [], neutrals = [], known = new Set();
      for (let i = 0, o = 0; i < N; i++, o += stride) {
        if (!indexed && !spread[i]) continue;
        const k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        if (!known.has(k)) { known.add(k); (spread[i] ? colours : neutrals).push([rgb[o], rgb[o + 1], rgb[o + 2]]); }
      }
      const grayOf = e => (255 * (256 - e)) >> 8;
      // Group ramp values that map to the same page colour.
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
      // Include neutral shades and paper for light edges. For coloured pixels compare only
      // colours. Otherwise (253,254,254) beside (254,254,254) and white accepted one byte
      // instead of three and lost letters (EFTA00474955 p3).
      const rangeOf = rangesOver(colours);
      const edgeOf = indexed ? rangesOver(colours.concat(neutrals)) : null;
      for (const [i, pi] of penOf) {
        const o = i * stride, k = (rgb[o] << 16) | (rgb[o + 1] << 8) | rgb[o + 2];
        const r = rangeOf.get(pi + ':' + k);
        // An off-ramp colour may be JPEG noise. Accept only its recovered byte.
        if (r) { bandLo[i] = r[0]; bandHi[i] = r[1]; }
        else { bandLo[i] = gray[i]; bandHi[i] = gray[i]; }
        if (!indexed) continue;
        // Only nearby neutral edges may use this pen. Elsewhere keep the gray palette.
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
    let penAt = null;                                  // Pen index plus one, or zero for unconverted pixels
    if (penOf.size) { penAt = new Uint8Array(N); for (const [i, pi] of penOf) penAt[i] = pi + 1; }
    return { gray, converted, convertedN, removed, bandLo, bandHi, whitened, lost, graphics, penAt,
      pens: pens.map(p => [p.C[0], p.C[1], p.C[2], p.c]) };
  }

  // Retry open rows with locally estimated pens (docs/LAWS.md §9). The first pass misses
  // gray, pale colours and pens shifted by averaging (129 for 128 or 32,74,126 for
  // 31,73,125). Omit finished rows from the retry page. Model PDF colours as trunc(round(v /
  // 255, 4) · 255). Four decimals exclude 55 of 256 bytes and matched known colours on 254
  // of 268 exact rows versus 214 at three decimals and 181 at five.
  const penByte = v => Math.trunc(+(v / 255).toFixed(4) * 255);
  const PEN_BYTES = new Uint8Array(256); for (let v = 0; v < 256; v++) PEN_BYTES[penByte(v)] = 1;
  // Try common mail and Office colours first when the palette leaves several choices.
  const KNOWN_PENS = ['1f497d', '365f91', '244061', '17365d', '4f81bd', '943634', '953735', 'c0504d', '2e74b5', '2f5496', '1f3864', '4472c4', '5b9bd5', 'c00000', 'ff0000',
    '0000ee', '0000ff', '0563c1', '954f72', '551a8b', '1155cc', '15c', '2200cc', '0b5394', '0066cc', '0088cc', '003366', '000080', '000066', '800080', '500050', '7030a0', '5856d6', '007aff',
    '002060', '0070c0', '00b050', '008000', '006600', '800000', '990000', 'cc0000', '993366', '222222', '333333', '444444', '555555', '575757', '5f5f5f', '666666', '6d6d6d', '777777', '7f7f7f',
    '808080', '888888', '8c8c8c', '959595', '999999', 'a0a0a0', 'a6a6a6', 'aaaaaa', 'b2b2b2', 'b5b5b5', 'bfbfbf', '212121', '262626', '292929', '3f3f3f', '404040', '4d4d4d', '505050', '595959', '606060']
    .map(h => (h.length === 3 ? [...h].map(c => c + c).join('') : h)).map(h => [0, 2, 4].map(k => penByte(parseInt(h.slice(k, k + 2), 16))));
  const BLACK_PEN = [0, 0, 0];
  const BLACK = 16;                                    // Thin black strokes may never reach 0. Assume gray pens start at 17.
  const penOver = (C, e) => (65280 - (255 - C) * e) >> 8;                  // a pen's channel on white paper at coverage e

  /**
   * otherInks(page, det, quant, open, lines) → null or { bands, groups, mask, black, gives,
   * taken, page(pick) }. Include open [top, bot] bands and possible removed text.
   *
   * Each group has band, px, x0, x1, kind (gray, pale or colour) and likely pens [r,g,b] in
   * order. own is the shared set of trusted pens (black and page.pens) as 'r,g,b' strings.
   * at is the page pen's index plus one for kind colour. shown indicates repeated darkest
   * colour.
   * can(pen) checks compatibility and on(x) tests column ink.
   *
   * mask excludes debris. page(pick) applies pick[k] to group k, keeps black ink and sets
   * _det for these bands. Use it before the next call reuses its buffers. Without a quant
   * map require exact colour.
   */
  function otherInks(page, det, quant, open, lines = open.map(([top, bot]) => ({ top, bot, set: null, glyphs: [] }))) {
    const { w, h } = page, N = w * h, rgb = page.rgb ?? null;
    if (!rgb && (page.converted || page.whitened)) return null;              // coloured ink, and its colours not at hand
    const colourOf = i => (rgb ? rgb[3 * i] << 16 | rgb[3 * i + 1] << 8 | rgb[3 * i + 2] : page.gray[i] * 0x010101);
    const ink = new Uint8Array(N);                                           // 1 as it is, 2 taken off
    const rowsOpen = new Uint8Array(h); for (const [a, b] of open) rowsOpen.fill(1, a, b);
    const wiped = page.lost ? wipedPieces(page, det) : [], rowsWiped = wiped.length ? wipedRows(page, det, lines).map(r => [r.top, r.bot]) : [];
    const cleaned = det.mask, mask = cleaned._debris?.length ? Object.assign(cleaned.slice(), { _rows: cleaned._rows, _edge: cleaned._edge, _edgeV: cleaned._edgeV }) : cleaned;
    for (const [a, b] of open) for (let i = a * w; i < b * w; i++) if (page.gray[i] !== 255 && !mask[i]) ink[i] = 1;
    if (!open.length && !rowsWiped.length) return null;
    const wanted = p => { for (let y = p.y0; y <= p.y1; y++) if (rowsOpen[y]) return true; return rowsWiped.some(([a, b]) => p.y0 >= a && p.y1 < b); };
    const pieces = wiped.filter(p => !p.spill && wanted(p));
    for (const p of pieces) for (const i of p.px) if (!mask[i]) ink[i] = 2;
    // Restore debris within 30 px of the row. Cleanup judged it against black with nearby
    // letters missing, losing even a #888888 period. Farther ink may belong to a map
    // (EFTA01076908 p22). Exclude tall graphics as in wipedPieces.
    const off = i => page.whitened?.[i] && page.gray[i] === 255;
    for (const [a, b] of [...open, ...rowsWiped]) {
      let x0 = w, x1 = -1;
      for (let i = a * w; i < b * w; i++) if (ink[i]) { const x = i % w; if (x < x0) x0 = x; if (x > x1) x1 = x; }
      if (x1 >= x0) for (const d of cleaned._debris ?? []) {
        // Search eight rows above isolated signs for dots such as the top of a semicolon.
        if (d.y1 < a - (x1 - x0 < 12 && d.x1 >= x0 && d.x0 <= x1 ? 8 : 0) || d.y0 >= b || d.y1 - d.y0 >= 24 || d.x1 < x0 - 30 || d.x0 > x1 + 30) continue;
        const px = []; let darkest = 255, beside = 256;
        for (let k = 0; k < d.runs.length; k += 3) for (let i = d.runs[k] * w + d.runs[k + 1]; i <= d.runs[k] * w + d.runs[k + 2]; i++) px.push(i);
        // Group touching gray remnants with removed letters if no darker than those letters.
        const mean = i => (rgb[3 * i] + rgb[3 * i + 1] + rgb[3 * i + 2]) / 3;
        if (page.whitened && !px.some(i => page.converted?.[i])) for (const i of px) { darkest = Math.min(darkest, mean(i)); for (let dy = -w; dy <= w; dy += w) for (let dx = -1; dx <= 1; dx++) if (off(i + dy + dx)) beside = Math.min(beside, mean(i + dy + dx)); }
        const crumb = darkest >= beside;
        for (const i of px) { mask[i] = 0; ink[i] = crumb ? 2 : 1; }
      }
    }
    // Include pale punctuation and thin strokes without a dark core (`|` on EFTA00777891).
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
        // wipedPieces checks dark cores. Near-white pixels beyond a row may be palette
        // shifts.
        const faint = px.every(i => Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]) >= 244);
        if (!core && y1 - y0 < 24 && !(faint && !(rowsOpen[y0] && rowsOpen[y1]))) for (const i of px) ink[i] = 2;
      }
    }
    const only = { w, h, gray: ink.map(v => (v ? 0 : 255)) };
    const wordsOf = ([top, bot]) => {                                        // Inclusive [x0, x1] runs separated by gaps ≥4 px
      const col = new Uint8Array(w), out = [];
      for (let y = top; y < bot; y++) for (let x = 0, i = y * w; x < w; x++, i++) if (ink[i]) col[x] = 1;
      for (let x = 0, from = -1, gap = 0; x <= w; x++) {
        if (x < w && col[x]) { if (from < 0) from = x; gap = 0; } else if (from >= 0 && (++gap > 3 || x === w)) { out.push([from, x - gap]); from = -1; }
      }
      return out;
    };
    // Exclude bands taller than 60 rows. Check spans with x1−x0 ≥20 px for panels. A word's
    // commonest colour usually covers ⅕ of ink or ⅓ in bold. Reject a majority colour over
    // ≥8 ink rows or ≥200 occurrences. Also reject a shade with all channels ≥225 covering
    // over ¼ of ≥100 pixels. Measure each span's own height so a single underline row cannot
    // exclude a link (EFTA01141310 p1).
    const flat = ([top, bot], [x0, x1]) => {
      if (x1 - x0 < 20) return false;
      const n = new Map(); let all = 0, most = 0, which = 0, y0 = bot, y1 = top;
      for (let y = top; y < bot; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) if (ink[i]) { y0 = Math.min(y0, y); y1 = y; const c = colourOf(i), m = (n.get(c) ?? 0) + 1; n.set(c, m); all++; if (m > most) { most = m; which = c; } }
      return (most * 2 > all && (y1 - y0 >= 7 || most >= 200)) || (most * 4 > all && all >= 100 && Math.min(which >> 16, which >> 8 & 255, which & 255) >= 225);
    };
    // Skip likely panel text if masks cover over a third of cells or most columns above and
    // below.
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
    // Map each observed ramp colour to possible black-ink bytes.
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
        // Either tied entry can occur. Extend intervals only by adjacent bytes because ties
        // at 249 and 251 cannot establish 250.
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
      // Group converted colour by pen.
      const byPen = new Map(), off = [], colour = i => ink[i] === 1 && page.converted?.[i] && page.penAt?.[i];
      for (let i = top * w; i < bot * w; i++) {
        if (ink[i] === 2) off.push(i); else if (colour(i)) { const p = page.penAt[i]; (byPen.get(p) ?? byPen.set(p, []).get(p)).push(i); }
      }
      // Separate neutral words because one row may mix black, gray and links. Assign
      // near-white edges to adjacent colour.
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
      // Retry removed dots and strokes with the row's pens.
      const here = groups.filter(g => g.band === band && g.kind === 'colour'), left = [];
      for (const piece of off.length ? piecesOf(off) : []) {
        const g = here.find(g => { const m = rampOf(g.pens[0]); return piece.every(i => m.has(keyOf(i)) || Math.min(...rgbOf(keyOf(i))) >= 240); });   // (almost white, the step can have moved it)
        (g ? g.px : left).push(...piece);
      }
      // Estimate remaining pens from repeated dark shades.
      for (let round = 0, rest = left; rest.length && round < 4; round++) {
        const n = new Map(); for (const i of rest) n.set(keyOf(i), (n.get(keyOf(i)) ?? 0) + 1);
        const least = Math.max(2, Math.min(6, rest.length / 60)), dark = [...n].filter(([, c]) => c >= least).map(([k]) => k).sort((a, b) => { const p = rgbOf(a), q = rgbOf(b); return p[0] + p[1] + p[2] - q[0] - q[1] - q[2]; })[0];
        // A dot may have no repeated shade. Try existing pens.
        const theirs = dark === undefined ? (page.pens ?? []).map(p => p.slice(0, 3)).filter(C => rest.every(i => rampOf(C).has(keyOf(i)))) : [];
        if (dark === undefined && !theirs.length) break;
        const pens = dark === undefined ? theirs : pick(dark, []), ramp = rampOf(pens[0] ?? rgbOf(dark)), mine = [], others = [];
        // Keep off-ramp pixels with their component because palette mapping can shift them.
        for (const piece of piecesOf(rest)) (piece.filter(i => ramp.has(keyOf(i))).length >= 0.75 * piece.length ? mine : others).push(...piece);
        if (mine.length && pens.length) groups.push({ band, px: mine, ...spanOf(mine), kind: 'pale', pens });
        rest = others;
      }
    });
    // A short word or one with only 1–2 darkest pixels may need a darker pen. Prefer nearby
    // evidence on its row, then row and page estimates. Allow four levels for palette
    // shifts.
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
      // Partial coverage hides the real pen. A known gray 1–2 levels darker can explain a
      // palette average.
      const first = darker[0] && (!shown || v - darker[0][0] <= 2) ? [darker[0]] : [], pens = [...first, ...pick(k, shown ? darker : [])];
      groups.push({ band, px, ...spanOf(px), kind: 'gray', pens: pens.filter((C, i) => pens.findIndex(D => D.join() === C.join()) === i), least: shown ? v - 4 : v - 40, shown });
    }
    // Even three repeats may be partial coverage. Try a darker pen from this row next.
    const first = groups.map(g => g.pens[0]);
    groups.forEach((g, k) => {
      if (g.kind !== 'gray') return;
      const darker = groups.map((o, j) => [o, first[j]]).filter(([o, C]) => o !== g && o.kind === 'gray' && o.band === g.band && C && first[k] && C[0] < first[k][0] && first[k][0] - C[0] <= 30).map(([, C]) => C).sort((a, b) => b[0] - a[0])[0];
      if (darker) g.pens = [g.pens[0], darker, ...g.pens.slice(1).filter(C => C[0] !== darker[0])];
    });
    for (let k = groups.length - 1; k >= 0; k--) if (!groups[k].pens.length) groups.splice(k, 1);
    if (!groups.length) return null;
    // Apply the word's pen to padding (mask 4). Seven of nine pixels of a link's period can
    // lie there (EFTA01039843).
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
    const own = new Set([BLACK_PEN.join(), ...(page.pens ?? []).map(p => p.slice(0, 3).join())]);      // Trust black and the pens selected by colourInk.
    for (const g of groups) {
      g.own = own; g.shown ??= true;
      // Even black letters can have tinted stems (4f4f4e in an N).
      g.byBlack = g.kind === 'pale' && words.some(o => o.band === g.band && o.d <= BLACK);
      if (g.byBlack) g.pens = [...g.pens.slice(0, 2), BLACK_PEN, ...g.pens.slice(2)];
      const cols = new Uint8Array(w); for (const i of g.px) cols[i % w] = 1;
      g.on = x => x >= 0 && x < w && cols[x] === 1;
      g.can = C => { if (g.least !== undefined && (C[0] !== C[1] || C[1] !== C[2] || C[0] < g.least)) return false; const m = rampOf(C); let n = 0; for (const i of g.px) if (m.has(keyOf(i))) n++; return n >= 0.9 * g.px.length; };
    }

    // Reuse buffers. The next call invalidates this page.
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
            // Keep the nearest byte with an empty interval. Only palette reconstruction can
            // prove this colour.
            const c = colourOf(i), a = c >> 16, b = c >> 8 & 255, z = c & 255; let bd = 1e9, bv = 254;
            for (let e = 0; e <= 256; e++) { const q = Math.abs(penOver(C[0], e) - a) + Math.abs(penOver(C[1], e) - b) + Math.abs(penOver(C[2], e) - z); if (q < bd) { bd = q; bv = (255 * (256 - e)) >> 8; } }
            bv = Math.max(1, Math.min(253, bv)); gray[i] = bv; bandLo[i] = bv + 1; bandHi[i] = bv - 1;
          }
          if (ink[i] === 2) { lost[i] = 0; whitened[i] = 0; }
        }
      });
      // Count ink without a pen as unexplained.
      for (let y = 0; y < h; y++) if (near[y]) for (let i = y * w; i < (y + 1) * w; i++) if (ink[i] === 2 && !converted[i] && !lost[i]) lost[i] = 1;
      const out = { ...page, gray, converted, bandLo, bandHi, penAt, pens, lost, whitened, _wiped: undefined };
      out._det = { gray, mask, objects: det.objects, bands: findBands(out, mask), part: true, quant: null };
      return out;
    };
    // Check whether this pen at coverage equivalent to byte produces pixel i.
    const gives = (C, i, byte) => { const r = rampOf(C).get(keyOf(i)); return r !== undefined && byte >= r[0] && byte <= r[1]; };
    return { bands, groups, mask, black: BLACK_PEN, gives, page: build, taken: pieces.length };
  }

  // boxBetween(boxes, prev, next) returns whether a padded box separates the pens. Test the
  // unpadded start (bx[0]+2) because a clipped pen can lie within 2 px. Require the padded
  // end beyond the previous advance. A quote may overlap by ½ px and a clipped advance can
  // enter the bar. Split there so the hidden span cannot become measured spaces.
  function boxBetween(boxes, prev, next) {
    return boxes.some(bx => bx[0] + 2 >= prev.pen && bx[0] + 2 < next.pen && bx[1] > prev.pen + prev.adv);
  }

  const api = { unionSets, quantMap, rgbQuantMap, detectObjects, barShapes, findBands, anchorGroups, boxBetween,
    CHAIN_PROBES, scanLine, probeBaseline, spaceCalib, readPage, colourInk, snapConverted, pagePalette, producerPalette, missingPictures, MISSING_PICTURE,
    wipedRows, withWiped, crossed, account, withAccount, otherInks, penByte, acceptor, edgeKs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OCREngine = api;
})(typeof self !== 'undefined' ? self : this);
