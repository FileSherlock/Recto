// vector-core.js — DOM-free redaction bar geometry over rendered page pixels.
//
// Loaded before the viewer as a classic script and imported directly by node
// tests; publishes globalThis.VectorRedactionsCore and touches no DOM.
//
// Masks from MaskCore.regions(gray, w, h) group all connected dark pixels:
// two redaction bars on adjacent lines whose vertical padding touches, or a bar
// touching an underline or table rule, arrive as one connected component.
// splitBands() cuts each component along row-extent jumps into individual
// horizontal bars, and isRedactionBar() drops hollow borders, gray cells,
// hairlines, vertical rules, page-edge bleed strips and tiny square bullets
// while preserving black bars carrying white exemption labels such as "(b)(6)".
(function (root) {
  'use strict';

  const MIN_BAR_W = 8;          // px (~6 pt at 96 DPI)
  const MIN_BAR_H = 6;          // px (~4.5 pt at 96 DPI)
  const MAX_BAR_H = 120;        // px (taller blocks are multi-paragraph plates or images)
  const MAX_AREA_SHARE = 0.45;  // fraction of page area
  const ROW_EDGE_TOL = 3;       // px slack along a bar's left/right edges (AA corner bevels)
  const DARK_MAX = 56;          // gray <= 56 is solid dark redaction ink
  const BRIGHT_MIN = 180;       // gray >= 180 is paper or white overlay text on a black bar
  const MIN_DARK_SHARE = 0.55;  // interior dark share (allows white exemption overlay text)
  const MIN_BIMODAL = 0.90;     // interior dark + bright share (rejects mid-tone grays/photos)

  // 4-connected dark components of a 0/1 mask map, recording each row's [x0, x1, count].
  function components(map, w, h) {
    if (!map || !(w > 0) || !(h > 0)) return [];
    const n = w * h;
    const seen = new Uint8Array(n);
    const stack = [];
    const out = [];

    for (let i = 0; i < n; i++) {
      if (!map[i] || seen[i]) continue;
      let x0 = i % w, x1 = x0, y0 = (i / w) | 0, y1 = y0;
      const rows = new Map();
      seen[i] = 1;
      stack.push(i);

      while (stack.length) {
        const p = stack.pop();
        const x = p % w, y = (p / w) | 0;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        const row = rows.get(y);
        if (!row) rows.set(y, [x, x, 1]);
        else {
          if (x < row[0]) row[0] = x;
          if (x > row[1]) row[1] = x;
          row[2]++;
        }
        if (x > 0 && map[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
        if (x + 1 < w && map[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
        if (y > 0 && map[p - w] && !seen[p - w]) { seen[p - w] = 1; stack.push(p - w); }
        if (y + 1 < h && map[p + w] && !seen[p + w]) { seen[p + w] = 1; stack.push(p + w); }
      }

      if (x1 - x0 + 1 >= MIN_BAR_W && y1 - y0 + 1 >= MIN_BAR_H) {
        out.push({ x0, y0, x1, y1, rows });
      }
    }
    return out;
  }

  // Split a connected component into individual horizontal rectangular bands.
  // A 1-row corner bevel at the top or bottom of a bar is absorbed, while two
  // stacked touching bars of different horizontal extents (or a bar touching a
  // thin horizontal rule / vertical border stem) separate cleanly.
  function splitBands(comp) {
    const raw = [];
    let cur = null;

    for (let y = comp.y0; y <= comp.y1; y++) {
      const r = comp.rows.get(y);
      if (!r) {
        if (cur) { raw.push(cur); cur = null; }
        continue;
      }
      const [rx0, rx1, rcount] = r;
      const spanW = rx1 - rx0 + 1;
      // A sparse row (< 50% filled across its span, e.g. two separate vertical border stems) is no bar row.
      if (spanW < MIN_BAR_W || rcount < 0.5 * spanW) {
        if (cur) { raw.push(cur); cur = null; }
        continue;
      }
      if (cur && Math.abs(rx0 - cur.medX0) <= ROW_EDGE_TOL && Math.abs(rx1 - cur.medX1) <= ROW_EDGE_TOL) {
        cur.y1 = y;
        cur.x0s.push(rx0);
        cur.x1s.push(rx1);
        cur.medX0 = cur.x0s[cur.x0s.length >> 1];
        cur.medX1 = cur.x1s[cur.x1s.length >> 1];
      } else {
        if (cur) raw.push(cur);
        cur = { y0: y, y1: y, x0s: [rx0], x1s: [rx1], medX0: rx0, medX1: rx1 };
      }
    }
    if (cur) raw.push(cur);

    // Absorb 1-row anti-aliased bevel caps into an adjacent band whose edges lie within 2 px,
    // and keep only bands at least MIN_BAR_H tall.
    const merged = [];
    for (let i = 0; i < raw.length; i++) {
      const b = raw[i];
      const bh = b.y1 - b.y0 + 1;
      if (bh <= 2) {
        const prev = merged[merged.length - 1];
        const next = raw[i + 1];
        if (prev && b.y0 === prev.y1 + 1 && b.medX0 >= prev.medX0 - 2 && b.medX1 <= prev.medX1 + 2) {
          prev.y1 = b.y1;
          continue;
        }
        if (next && next.y1 - next.y0 + 1 >= MIN_BAR_H - 2 && next.y0 === b.y1 + 1
            && b.medX0 >= next.medX0 - 2 && b.medX1 <= next.medX1 + 2) {
          next.y0 = b.y0;
          continue;
        }
      }
      merged.push(b);
    }

    const bands = [];
    for (const b of merged) {
      const bh = b.y1 - b.y0 + 1;
      if (bh < MIN_BAR_H) continue;
      const xs0 = [...b.x0s].sort((a, c) => a - c);
      const xs1 = [...b.x1s].sort((a, c) => a - c);
      const x0 = xs0[0];
      const x1 = xs1[xs1.length - 1];
      if (x1 - x0 + 1 >= MIN_BAR_W) {
        bands.push({ x: x0, y: b.y0, w: x1 - x0 + 1, h: bh });
      }
    }
    return bands;
  }

  // Interior pixel tone distribution (1 px inset from the box border so AA rim pixels don't skew small bars).
  function interiorTone(gray, w, h, box) {
    if (!gray) return { dark: 1, bright: 0 };
    const ix0 = Math.max(0, box.x + 1);
    const ix1 = Math.min(w - 1, box.x + box.w - 2);
    const iy0 = Math.max(0, box.y + 1);
    const iy1 = Math.min(h - 1, box.y + box.h - 2);
    if (ix1 < ix0 || iy1 < iy0) return { dark: 1, bright: 0 };

    let dark = 0, bright = 0, total = 0;
    for (let y = iy0; y <= iy1; y++) {
      const row = y * w;
      for (let x = ix0; x <= ix1; x++) {
        const v = gray[row + x];
        if (v <= DARK_MAX) dark++;
        else if (v >= BRIGHT_MIN) bright++;
        total++;
      }
    }
    return total > 0 ? { dark: dark / total, bright: bright / total } : { dark: 1, bright: 0 };
  }

  function hasRowText(box, spans) {
    if (!Array.isArray(spans) || !spans.length) return false;
    for (const s of spans) {
      if (!(s.h > 0)) continue;
      const ov = Math.min(box.y + box.h, s.y + s.h) - Math.max(box.y, s.y);
      if (ov >= 0.35 * Math.min(box.h, s.h)) return true;
    }
    return false;
  }

  function isRedactionBar(box, gray, w, h, spans = null) {
    const bw = box.w, bh = box.h;
    if (bw < MIN_BAR_W || bh < MIN_BAR_H || bh > MAX_BAR_H) return false;
    if (bw * bh > MAX_AREA_SHARE * w * h) return false;

    // Page-edge bleed strips (scanner/crop borders hugging the edge of the canvas)
    const touchesEdge = box.x <= 1 || box.y <= 1 || box.x + bw >= w - 1 || box.y + bh >= h - 1;
    if (touchesEdge && (bw <= 8 || bh <= 8)) return false;

    // Narrow vertical rules / column dividers
    if (bw < 18 && bh > 2.4 * bw) return false;

    // Small square bullets or checkboxes (~6-8 pt squares)
    if (bw <= 11 && bh <= 11 && Math.abs(bw - bh) <= 2) return false;

    // Long thin horizontal rules (6-8 px tall underlines/dividers with no text sharing their band)
    if (bh <= 8 && bw > 14 * bh && !hasRowText(box, spans)) return false;

    // Interior tone check: solid black bar (or black bar with white exemption label)
    if (gray) {
      const tone = interiorTone(gray, w, h, box);
      if (tone.dark < MIN_DARK_SHARE || tone.dark + tone.bright < MIN_BIMODAL) return false;
    }
    return true;
  }

  // Detect vector redaction bars from a grayscale page buffer and its 0/1 mask map.
  // Coordinates returned are in the raster's pixel space { x, y, w, h }.
  function detectBars(gray, w, h, maskMap, { spans = null } = {}) {
    if (!maskMap || !(w > 0) || !(h > 0)) return [];
    const out = [];
    for (const comp of components(maskMap, w, h)) {
      for (const band of splitBands(comp)) {
        if (isRedactionBar(band, gray, w, h, spans)) out.push(band);
      }
    }
    out.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
    return out;
  }

  // Intersection area divided by the smaller box's area (0 when disjoint, 1 when one contains the other).
  function overlapShare(a, b) {
    const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (iw <= 0 || ih <= 0) return 0;
    const minArea = Math.min(a.w * a.h, b.w * b.h);
    return minArea > 0 ? (iw * ih) / minArea : 0;
  }

  root.VectorRedactionsCore = {
    components,
    splitBands,
    interiorTone,
    isRedactionBar,
    detectBars,
    overlapShare,
    MIN_BAR_W,
    MIN_BAR_H,
    MAX_BAR_H,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
