// audit.mjs — a pre-release check of a redacted PDF: every bar and the
// document as a whole, scored by what a reader of the file could still learn.
//
// A bar is read five ways:
//   1. Is there text or a clickable link under it? (painted before it, dark on
//      top of it, invisible OCR text, or a /Link /URI annotation)
//   2. Can the width of what it hides be measured? Either the visible text on
//      both sides stayed where it was, or the bar itself was cut to the
//      removed characters (Acrobat draws it from the first glyph's origin to
//      the last glyph's advance, shifted 1 pt).
//   3. How many words (and two-word pairs) of a word list would fit that
//      width, in the line's own font, with the font's own widths and only the
//      characters its embedded subset still holds — plus whether the surrounding
//      context (@domain, salutation, header org tag) narrows candidates to a
//      directory. Only counts and context codes are reported — never a word.
//   4. On a scan: do letters show through the bar's soft edge (edge-traces.mjs)?
//   5. Does another measurable bar in the document share the same normalized
//      width? Repeated occurrences let a reader intersect constraints.

import { centerOf, printUnder } from './hidden-copies.mjs';
import { analyzeDocument, openPdf } from './analyze.mjs';
import { walkPage, paintImages } from './page-walk.mjs';
import { readFont, alphabetOf, fontKey, collectFonts, SUBSET_TAG } from './pdf-objects.mjs';
import { finding, worst, rank } from './findings.mjs';
import { redactorTool } from './redactor.mjs';
import { edgeTraces } from './edge-traces.mjs';

const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? x : Number(x.toFixed(d)));
const isSpace = c => /\s/u.test(c);
const isBoldFont = name => /bold|black|heavy|demi|-bd|bd$/i.test(String(name || ''));
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const LABEL = /\(b\)\s*\(\d\)|redact|geschwärzt|eingeschwärzt|caviard|anonymis|withheld|exempt/i;

const NON_ORG = /^(?:CHF|EUR|USD|GBP|JPY|CNY|PDF|XML|CSV|ZIP|PNG|JPG|AG|SA|SARL|LTD|INC|LLC|GMBH|MIO|MRD|ART|ABS|BGE)$/i;

// Surrounding text that narrows a bar's candidate pool to a small directory or
// person list regardless of how many unrelated prose words share the width.
export function barContext(before, after) {
  const b = (before || '').normalize('NFKC'), a = (after || '').normalize('NFKC');
  if (/^\s*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(a)) return 'email_localpart';
  if ((/<\s*$/.test(b) && /^\s*>/.test(a)) || /\bmailto:\s*$/i.test(b)) return 'email_address';
  if (/(?:^|[\s,;:(«„"'])(?:Herrn?|Frau|Mr\.?|Ms\.?|Mrs\.?|Miss|Mme\.?|Mlle\.?|M\.|Dr\.?|Prof\.?|Hon\.?|Sen\.?|Rep\.?|Judge|Justice|Det\.?|Dear|Liebe[rn]?|Guten\s+Tag|Bonjour|Ch(?:er|ère))\s*$/u.test(b)) return 'salutation_name';
  const isHeaderLabel = /(?:^|[\s;|])(?:Von|From|An|To|Cc|Bcc|Sent\s+by|Reply-To|Sender|À|De)\s*:\s*(?:["«„']\s*)?$/i.test(b);
  const orgMatch = a.match(/^\s*([A-ZÄÖÜ]{2,8})(?:[\s;,.)>]|$)/);
  if (orgMatch && !NON_ORG.test(orgMatch[1])) {
    if (isHeaderLabel || /;\s*$/.test(b)) return 'org_member';
    if (!b.trim() && /^\s*[A-ZÄÖÜ]{2,6}\s*;?\s*$/.test(a)) return 'org_member';
  }
  if (isHeaderLabel) return 'mail_header';
  return null;
}

// ── fast word-width index (O(log M) single-word + O(M) two-word pairs) ──────

function buildWordIndex(words, widths, alphabet) {
  const singles = [];
  const multis = [];
  let excluded = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let units = 0, spaceCount = 0, possible = true;
    for (const c of w) {
      if (isSpace(c)) { spaceCount++; continue; }
      const cw = widths.get(c);
      if (cw == null || (alphabet && !alphabet.has(c))) { possible = false; break; }
      units += cw;
    }
    if (!possible) { excluded++; continue; }
    if (spaceCount === 0) singles.push(units);
    else multis.push([units, spaceCount]);
  }
  singles.sort((a, b) => a - b);
  const singleUnits = Float64Array.from(singles);
  const canSpace = [...widths.keys()].some(isSpace) && (!alphabet || [...alphabet].some(isSpace));
  return { tested: words.length, excluded, singleUnits, multis, canSpace };
}

function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

function upperBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] <= x) lo = mid + 1; else hi = mid; }
  return lo;
}

// Exact count of ordered pairs (i, j) in sorted `U` with loSum <= U[i] + U[j] <= hiSum.
function countTwoWordPairs(U, loSum, hiSum) {
  const n = U.length;
  if (n < 2 || hiSum < U[0] * 2 || loSum > U[n - 1] * 2) return 0;
  let total = 0, l = n, r = n;
  for (let i = 0; i < n; i++) {
    const minJ = loSum - U[i], maxJ = hiSum - U[i];
    while (l > 0 && U[l - 1] >= minJ) l--;
    while (r > 0 && U[r - 1] > maxJ) r--;
    if (r > l) total += r - l;
  }
  return total;
}

function countFitting(index, widthPt, scale, space, variants, tol, allowPhrases) {
  const { tested, excluded, singleUnits, multis, canSpace } = index;
  // union of [lo, hi) index ranges across `variants` so no word is double-counted
  const ranges = [];
  for (const v of variants) {
    const lo = lowerBound(singleUnits, (widthPt - v - tol) / scale);
    const hi = upperBound(singleUnits, (widthPt - v + tol) / scale);
    if (hi > lo) ranges.push([lo, hi]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let singleFits = 0, curLo = -1, curHi = -1;
  for (const [lo, hi] of ranges) {
    if (lo > curHi) { singleFits += curHi - curLo; curLo = lo; curHi = hi; }
    else if (hi > curHi) curHi = hi;
  }
  singleFits += curHi - curLo;

  let multiFits = 0;
  for (let i = 0; i < multis.length; i++) {
    const [units, sc] = multis[i];
    const base = units * scale + sc * space;
    if (variants.some(v => Math.abs(base + v - widthPt) <= tol)) multiFits++;
  }

  let phraseFitting = null;
  if (allowPhrases && canSpace && singleUnits.length >= 2) {
    let best = 0;
    for (const v of variants) {
      const rem = widthPt - v - space;
      if (rem > 0) best = Math.max(best, countTwoWordPairs(singleUnits, (rem - tol) / scale, (rem + tol) / scale));
    }
    phraseFitting = best;
  }
  return { tested, excluded, fitting: singleFits + multiFits, phraseFitting };
}

// ── bars ────────────────────────────────────────────────────────────────────

// Dark opaque rectangles (fills, thick strokes), merged where they touch on
// one band; raster bars on scanned pages; unapplied redaction marks.
function findBars({ mupdf, page, walk, kind, MaskCore, redactAnnots }) {
  const area = walk.width * walk.height;
  const pieces = [];
  const ok = (r) => { const w = r[2] - r[0], h = r[3] - r[1]; return w >= 2 && h >= 3 && w * h <= 0.5 * area; };
  // a stencil painted black is a bar when it has no holes: a layered scan keeps all its letters in one
  const solid = im => {
    const { gray, w, h, scale, origin } = paintImages(mupdf, page, { before: im.seq + 1, skip: new Set(walk.images.filter(o => o !== im).map(o => o.seq)), scale: 1 });
    let dark = 0, all = 0;
    for (let y = Math.max(0, Math.ceil((im.rect[1] - origin[1]) * scale)); y < Math.min(h, (im.rect[3] - origin[1]) * scale - 1); y++)
      for (let x = Math.max(0, Math.ceil((im.rect[0] - origin[0]) * scale)); x < Math.min(w, (im.rect[2] - origin[0]) * scale - 1); x++) { all++; if (gray[y * w + x] < 80) dark++; }
    return !all || dark >= 0.9 * all;
  };
  for (const f of walk.fills) if (f.rect && !f.inText && f.alpha >= 0.9 && f.lum <= 0.25 && ok(f.rect)) pieces.push({ rect: f.rect, seq: f.seq });
  for (const s of walk.strokes) if (s.alpha >= 0.9 && s.lum <= 0.25 && ok(s.rect)) pieces.push({ rect: s.rect, seq: s.seq });
  for (const im of walk.images) if (im.mask && (im.lum ?? 1) <= 0.25 && ok(im.rect) && solid(im)) pieces.push({ rect: im.rect, seq: im.seq });

  // merge pieces that overlap or touch on one band
  pieces.sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
  const vector = [];
  for (const p of pieces) {
    const r = p.rect;
    const m = vector.find(b => {
      const vo = Math.min(b.rect[3], r[3]) - Math.max(b.rect[1], r[1]);
      return vo >= 0.6 * Math.min(b.rect[3] - b.rect[1], r[3] - r[1]) && r[0] <= b.rect[2] + 0.5 && r[2] >= b.rect[0] - 0.5;
    });
    if (m) { m.rect = [Math.min(m.rect[0], r[0]), Math.min(m.rect[1], r[1]), Math.max(m.rect[2], r[2]), Math.max(m.rect[3], r[3])]; m.pieces.push(p); }
    else vector.push({ source: 'vector', rect: [...r], pieces: [p] });
  }

  const barShape = b => {
    const w = b.rect[2] - b.rect[0], h = b.rect[3] - b.rect[1];
    if (w < 6.5 || h < 5.2) return false;
    if (w < 14 && h > 2.5 * w) return false;
    if (w <= 7.5 && h <= 7.5 && Math.abs(w - h) < 1.5) return false;
    return true;
  };
  const keptVector = vector.filter(barShape);
  const bars = [...keptVector];
  // raster bars: a scan's own blacked-out regions
  if (MaskCore && kind.startsWith('scan')) {
    const scale = 96 / 72;
    const pix = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceGray, false, true);
    try {
      const w = pix.getWidth(), h = pix.getHeight(), stride = pix.getStride(), src = pix.getPixels();
      const gray = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) gray.set(src.subarray(y * stride, y * stride + w), y * w);
      const map = MaskCore.regions(gray, w, h);
      const [bx, by] = walk.bounds;
      const cover = walk.images.find(im => !im.mask && (im.rect[2] - im.rect[0]) * (im.rect[3] - im.rect[1]) >= 0.85 * area);
      for (const c of components(map, w, h)) for (const b of bandsOf(c)) {
        const r = [bx + b.x0 / scale, by + b.y0 / scale, bx + (b.x1 + 1) / scale, by + (b.y1 + 1) / scale];
        if (!ok(r) || r[3] - r[1] > 60) continue;
        const dup = keptVector.some(v => overlapShare(v.rect, r) > 0.5);
        if (dup) continue;
        const left = inkBeside(gray, map, w, h, b, -1), right = inkBeside(gray, map, w, h, b, 1);
        bars.push({ source: 'raster', rect: r, traces: edgeTraces(gray, w, h, b), pieces: [{ rect: r, seq: cover ? cover.seq + 0.5 : -1 }],
                    ink: { left: left === null ? null : bx + (left + 1) / scale, right: right === null ? null : bx + right / scale } });
      }
      // a copier's or a fax's black is a dark grey: even areas of it are bars too
      const toner = tonerBlock(gray, map, w, h) ? MaskCore.regions(gray.map(v => (v <= TONER ? 0 : v)), w, h) : null;
      for (const c of components(toner, w, h)) if (!roundish(c)) for (const b of bandsOf(c)) {
        const r = [bx + b.x0 / scale, by + b.y0 / scale, bx + (b.x1 + 1) / scale, by + (b.y1 + 1) / scale];
        if (!ok(r) || r[3] - r[1] > 60 || r[2] - r[0] < Math.max(14, r[3] - r[1]) || bars.some(v => overlapShare(v.rect, r) > 0) || !onPaper(gray, w, h, b)) continue;
        const body = evenGrey(gray, w, b);
        if (body === null) continue;
        const left = inkBeside(gray, toner, w, h, b, -1), right = inkBeside(gray, toner, w, h, b, 1);
        bars.push({ source: 'raster', rect: r, traces: edgeTraces(gray, w, h, b, body), pieces: [{ rect: r, seq: cover ? cover.seq + 0.5 : -1 }],
                    ink: { left: left === null ? null : bx + (left + 1) / scale, right: right === null ? null : bx + right / scale } });
      }
    } finally { pix.destroy(); }
  }
  // a bar drawn over a picture hides it from the eye only: is anything printed there?
  const over = keptVector.filter(b => walk.images.some(im => overlapShare(im.rect, b.rect) > 0 && b.pieces.some(p => p.seq > im.seq)));
  if (over.length) {
    const pieces = over.flatMap(b => b.pieces);
    const under = paintImages(mupdf, page, { before: Math.max(...pieces.map(p => p.seq)), skip: new Set(pieces.map(p => p.seq)) });
    for (const b of over) b.printUnder = b.pieces.some(p => printUnder(under, p.rect));
  }
  for (const r of redactAnnots) bars.push({ source: 'redact_annotation', rect: r, pieces: [{ rect: r, seq: Infinity }] });

  bars.sort((a, b) => (Math.abs(a.rect[1] - b.rect[1]) > 3 ? a.rect[1] - b.rect[1] : a.rect[0] - b.rect[0]));
  return bars;
}

const TONER = 40;           // the lightest grey a scanned bar may have

// A punched hole: as wide as high, its corners empty.
function roundish(c) {
  const W = c.x1 - c.x0 + 1, H = c.y1 - c.y0 + 1;
  let n = 0;
  for (const [a, b] of c.rows.values()) n += b - a + 1;
  return Math.abs(W - H) <= 0.15 * Math.max(W, H) && n < 0.9 * W * H;
}

// A bar stands on paper: at two or more of its sides, and off the page's edge,
// it is light. In a photograph it is not.
function onPaper(gray, w, h, b) {
  const o = 3;
  if (b.x0 < o + 1 || b.y0 < o + 1 || b.x1 > w - o - 2 || b.y1 > h - o - 2) return false;
  const share = (n, at) => { let k = 0; for (let i = 0; i < n; i++) if (at(i) >= 180) k++; return k / n; };
  const W = b.x1 - b.x0 + 1, H = b.y1 - b.y0 + 1, px = (x, y) => gray[y * w + x];
  return [share(W, i => px(b.x0 + i, b.y0 - o)), share(W, i => px(b.x0 + i, b.y1 + o)),
          share(H, i => px(b.x0 - o, b.y0 + i)), share(H, i => px(b.x1 + o, b.y0 + i))].filter(s => s >= 0.5).length >= 2;
}

// Is there a dark block the size of a small bar that is not in `map` yet? Most
// pages have none, and the search for regions takes as long as the first one.
function tonerBlock(gray, map, w, h) {
  const down = new Uint16Array(w);
  for (let y = 0; y < h; y++) for (let x = 0, run = 0; x < w; x++) {
    const p = y * w + x;
    down[x] = gray[p] <= TONER && !map?.[p] ? down[x] + 1 : 0;
    run = down[x] >= 5 ? run + 1 : 0;
    if (run >= 8) return true;
  }
  return false;
}

// The grey of a bar's inside when it is one even grey (a photograph's dark parts are not), else null.
function evenGrey(gray, w, b) {
  const v = [];
  for (let y = b.y0 + 2; y <= b.y1 - 2; y++) for (let x = b.x0 + 2; x <= b.x1 - 2; x++) v.push(gray[y * w + x]);
  if (!v.length) return null;
  const mid = v.sort((a, c) => a - c)[v.length >> 1];
  return v.filter(g => Math.abs(g - mid) <= 5).length >= 0.95 * v.length ? mid : null;
}

// The printed character next to a scanned bar, whether or not the OCR read it
// (the quotes and angle brackets round an address often are not): the pixel
// column its ink starts at going out from the bar, or null. A neighbouring bar,
// an underline or a table's border is no character.
function inkBeside(gray, map, w, h, bar, dir) {
  const INK = 140, H = bar.y1 - bar.y0 + 1;
  const rowsAt = x => { const rows = []; for (let y = bar.y0 + 1; y < bar.y1; y++) if (gray[y * w + x] < INK) rows.push(y); return rows; };
  const edgeColumn = x => { for (let y = bar.y0 + 1; y < bar.y1; y++) if (gray[y * w + x] >= 250) return false; return true; };
  let x = dir < 0 ? bar.x0 - 1 : bar.x1 + 1;
  for (let k = 0; k < 3 && x >= 0 && x < w && edgeColumn(x); k++) x += dir;    // the bar's own soft edge
  const from = x;
  while (x >= 0 && x < w && Math.abs(x - from) <= 2 * H && !rowsAt(x).length) x += dir;
  if (x < 0 || x >= w || Math.abs(x - from) > 2 * H) return null;
  const near = x;
  let width = 0, ink = 0, top = Infinity, bottom = -1, barPixels = 0;
  for (; x >= 0 && x < w && width < H; x += dir, width++) {
    const rows = rowsAt(x);
    if (!rows.length) break;
    ink += rows.length;
    top = Math.min(top, rows[0]); bottom = Math.max(bottom, rows[rows.length - 1]);
    for (const y of rows) if (map[y * w + x]) barPixels++;
  }
  const tall = bottom - top + 1;
  if (barPixels > 0.5 * ink) return null;                                      // another bar
  if (ink < 4 || tall < 2) return null;                                        // a speck
  if (tall <= 3 && width > 0.5 * H) return null;                               // a rule
  if (near === from && width < 3) {                                            // a rough edge, unless a second stroke follows (a quote)
    let second = false;
    for (let k = 0; k < 3 && !second; k++, x += dir) second = x >= 0 && x < w && rowsAt(x).length >= 2;
    if (!second) return null;
  }
  const above = bar.y0 - 4, below = bar.y1 + 4;
  if (tall >= H - 3 && above >= 0 && below < h && gray[above * w + near] < INK && gray[below * w + near] < INK) return null;   // a border
  return near;
}

function overlapShare(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
}

// 4-connected components of a 0/1 map → bounding boxes, with each row's extent
function components(map, w, h) {
  if (!map) return [];
  const seen = new Uint8Array(w * h), out = [], stack = [];
  for (let i = 0; i < w * h; i++) {
    if (!map[i] || seen[i]) continue;
    let x0 = i % w, x1 = x0, y0 = (i / w) | 0, y1 = y0;
    const rows = new Map();
    seen[i] = 1; stack.push(i);
    while (stack.length) {
      const p = stack.pop(), x = p % w, y = (p / w) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      const r = rows.get(y);
      if (!r) rows.set(y, [x, x]); else { if (x < r[0]) r[0] = x; if (x > r[1]) r[1] = x; }
      if (x > 0 && map[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x + 1 < w && map[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (y > 0 && map[p - w] && !seen[p - w]) { seen[p - w] = 1; stack.push(p - w); }
      if (y + 1 < h && map[p + w] && !seen[p + w]) { seen[p + w] = 1; stack.push(p + w); }
    }
    if (x1 - x0 + 1 >= 8 && y1 - y0 + 1 >= 5) out.push({ x0, y0, x1, y1, rows });
  }
  return out;
}

// A component cut into the bars it is made of: runs of rows that start and
// end within 2 px of each other.
function bandsOf(c) {
  const out = [];
  let cur = null;
  for (let y = c.y0; y <= c.y1 + 1; y++) {
    const r = c.rows.get(y);
    if (cur && r && Math.abs(r[0] - cur.x0) <= 2 && Math.abs(r[1] - cur.x1) <= 2) { cur.y1 = y; continue; }
    if (cur && cur.y1 - cur.y0 + 1 >= 5) out.push(cur);
    cur = r ? { x0: r[0], x1: r[1], y0: y, y1: y } : null;
  }
  return out;
}

// ── the line's own font: widths, calibration ────────────────────────────────

// The family a font name belongs to: no subset tag, no CMap suffix.
const familyOf = name => fontKey(name).replace(SUBSET_TAG, '');
const rootFamilyOf = name => familyOf(name).replace(/[-,](Bold|Italic|Light|Medium|Regular|Roman|PSMT|MT).*$/i, '').replace(/(PSMT|MT)$/i, '');

// The page's text fonts by use, most used first: [{ font, size, count }].
function fontUse(walk, scanPage = false) {
  const m = new Map();
  const okMode = g => (scanPage ? g.mode !== 'clip' : (g.mode === 'fill' || g.mode === 'stroke'));
  for (const g of walk.glyphs) {
    if (!g.horizontal || !okMode(g) || isSpace(g.c)) continue;
    const key = `${fontKey(g.font)}|${g.size.toFixed(2)}`;
    const e = m.get(key);
    if (e) e.count++; else m.set(key, { font: g.font, size: g.size, count: 1 });
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

// Word widths on this page against the font's own widths: the scale a
// producer laid text out with (Word sets 11 pt text at 11.04 but measures it
// at 11) and the spread of single words around it. kern: { pair: 1/1000 em } on a
// page that kerns; without it the pairs count as spread.
function calibrate(walk, key, size, widths, kern = null) {
  const text = walk.glyphs.filter(g => g.horizontal && (g.mode === 'fill' || g.mode === 'stroke'));
  const same = g => fontKey(g.font) === key && Math.abs(g.size - size) < 0.01;
  const pairs = [];
  for (let i = 0; i < text.length;) {
    if (isSpace(text[i].c) || !same(text[i])) { i++; continue; }
    const close = (a, b) => Math.abs(b.y - a.y) < 0.01 && Math.abs(b.x - (a.x + a.adv)) < 0.15 * size;
    let j = i + 1;
    while (j < text.length && !isSpace(text[j].c) && same(text[j]) && close(text[j - 1], text[j])) j++;
    const next = text[j];
    if (j - i >= 2 && next && isSpace(next.c) && close(text[j - 1], next)) {
      let units = 0, known = true;
      for (let k = i; k < j; k++) {
        const w = widths.get(text[k].c);
        if (w == null) { known = false; break; }
        units += w + (kern?.[text[k].c + (k + 1 < j ? text[k + 1].c : ' ')] || 0);
      }
      if (known && units > 0) pairs.push([units * size / 1000, next.x - text[i].x]);
    }
    i = j;
  }
  const fit = ps => {
    const k = ps.reduce((s, [p, a]) => s + p * a, 0) / ps.reduce((s, [p]) => s + p * p, 0);
    const res = ps.map(([p, a]) => a - k * p);
    return { k, res, sd: Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length) };
  };
  if (pairs.length < 5) return { k: 1, sd: null, samples: pairs.length, outliers: 0 };
  const k0 = median(pairs.map(([p, a]) => a / p));
  const res0 = pairs.map(([p, a]) => a - k0 * p);
  const limit = Math.max(0.5, 4 * 1.4826 * median(res0.map(Math.abs)));
  const kept = pairs.filter((_, i) => Math.abs(res0[i]) <= limit);
  if (kept.length < 5) return { k: 1, sd: null, samples: kept.length, outliers: pairs.length - kept.length };
  const { k, sd } = fit(kept);
  return { k, sd, samples: kept.length, outliers: pairs.length - kept.length };
}

// ── one bar ─────────────────────────────────────────────────────────────────

function inTextBand(g, y0, y1) {
  if (!g.horizontal || g.mode === 'clip') return false;
  const t = g.y - 0.78 * g.size, b = g.y + 0.22 * g.size;
  return Math.min(b, y1) - Math.max(t, y0) >= 0.5 * Math.min(b - t, y1 - y0);
}

function analyzeBar(bar, ctx) {
  const { walk, kind, lang } = ctx;
  const [x0, y0, x1, y1] = bar.rect;
  const h = y1 - y0;
  const scanPage = kind.startsWith('scan');
  const center = g => g.x + g.adv / 2;
  const inside = g => center(g) > x0 + 0.3 && center(g) < x1 - 0.3;
  const coverSeq = g => { let s = -Infinity; for (const p of bar.pieces) if (center(g) >= p.rect[0] - 0.3 && center(g) <= p.rect[2] + 0.3) s = Math.max(s, p.seq); return s; };

  // glyphs within the bar: painted before it, invisible, or dark text painted
  // on it (as unreadable to the eye as it is readable to a copy) are hidden;
  // light text on it is a label, or the bar is a design element
  const band = walk.glyphs.filter(g => inTextBand(g, y0, y1));
  const hidden = [], overlay = [];
  let onBar = 0;
  for (const g of band) {
    if (!inside(g) || isSpace(g.c)) continue;
    if (bar.source === 'redact_annotation' || g.mode === 'invisible' || g.seq < coverSeq(g)) hidden.push(g);
    else if (g.lum < 0.5) { hidden.push(g); onBar++; }
    else overlay.push(g);
  }
  // text that runs another way (up the margin, askew in an OCR layer), and text
  // that only serves as a stencil, unless its letters are also drawn
  const drawn = new Set(band.map(g => `${g.c}|${Math.round(g.x)}|${Math.round(g.y)}`));
  for (const g of walk.glyphs) {
    if ((g.horizontal && g.mode !== 'clip') || isSpace(g.c)) continue;
    const [cx, cy] = centerOf(g);
    if (cx <= x0 + 0.3 || cx >= x1 - 0.3 || cy <= y0 || cy >= y1 || (g.mode === 'clip' && drawn.has(`${g.c}|${Math.round(g.x)}|${Math.round(g.y)}`))) continue;
    const cover = Math.max(-Infinity, ...bar.pieces.filter(p => cx >= p.rect[0] - 0.3 && cx <= p.rect[2] + 0.3 && cy >= p.rect[1] - 0.3 && cy <= p.rect[3] + 0.3).map(p => p.seq));
    if (bar.source === 'redact_annotation' || g.mode === 'invisible' || g.seq < cover) hidden.push(g);
    else if (g.mode === 'clip') continue;
    else if (g.lum < 0.5) { hidden.push(g); onBar++; }
    else overlay.push(g);
  }
  const hiddenText = hidden.length ? { characters: hidden.length, invisible: hidden.filter(g => g.mode === 'invisible').length, onBar } : null;
  // A glyph can be an apparent label or neighbour here and still be hidden
  // by a different mark. Check every mark, including unapplied annotations,
  // even when the two bars do not share enough of a row to block measurement.
  const others = (ctx.pageBars || []).filter(ob => ob !== bar);
  const visible = g => {
    if (ctx.obscured?.has(g)) return false;
    const [cx, cy] = centerOf(g);
    return !others.some(({ rect: [l, t, r, b] }) =>
      cx >= l && cx <= r && ((cy >= t && cy <= b) || inTextBand(g, t, b)));
  };
  const overlayText = overlay.filter(visible).map(g => g.c).join('');

  // clickable /Link annotations (/URI, e.g. mailto:) left over the bar
  const overLinks = (ctx.linkAnnots || []).filter(l => overlapShare(bar.rect, l.rect) >= 0.25);
  const linkUnderBar = overLinks.length
    ? { count: overLinks.length, uriLength: Math.max(...overLinks.map(l => l.uriLength)), mailto: overLinks.some(l => l.mailto) }
    : null;
  const design = !hiddenText && !bar.printUnder && !linkUnderBar &&
    overlayText.length >= 3 && !LABEL.test(overlayText) && overlay.every(g => g.lum >= 0.6);

  // sibling bars on the same row block neighbour search across them
  const siblings = others.filter(ob =>
    Math.min(ob.rect[3], y1) - Math.max(ob.rect[1], y0) >= 0.45 * Math.min(ob.rect[3] - ob.rect[1], h));
  const leftStop = Math.max(-Infinity, ...siblings.filter(ob => ob.rect[2] <= x0 + 1).map(ob => ob.rect[2]));
  const rightStop = Math.min(Infinity, ...siblings.filter(ob => ob.rect[0] >= x1 - 1).map(ob => ob.rect[0]));

  // the bar's text line: the baseline most band glyphs near it share (or elsewhere on the row when a sibling bar intervenes)
  const textOf = g => (scanPage ? g.mode !== 'clip' : (g.mode === 'fill' || g.mode === 'stroke'));
  const neighbours = band.filter(g => textOf(g) && (center(g) < x0 || center(g) > x1) && visible(g));
  const rowCandidates = neighbours.filter(g => g.y >= y0 - 0.1 * g.size && g.y <= y1 + 0.35 * g.size);
  const closeNear = rowCandidates.filter(g => g.x < x1 + 6 * g.size && g.x + g.adv > x0 - 6 * g.size);
  const near = closeNear.length ? closeNear : rowCandidates;
  const baselines = new Map();
  for (const g of near) { const k = Math.round(g.y * 4) / 4; baselines.set(k, (baselines.get(k) || 0) + 1); }
  let baseline = null, best = 0;
  for (const [k, n] of baselines) if (n > best) { best = n; baseline = k; }
  const line = baseline === null ? [] : neighbours.filter(g => Math.abs(g.y - baseline) < 0.25 * g.size).sort((a, b) => a.x - b.x);

  const left = [...line].reverse().find(g => center(g) < x0 + 0.5 && center(g) >= leftStop - 0.3) || null;
  const right = line.find(g => center(g) > x1 - 0.5 && center(g) <= rightStop + 0.3) || null;
  const leftWordGlyph = [...line].reverse().find(g => center(g) < x0 + 0.5 && center(g) >= leftStop - 0.3 && !isSpace(g.c)) || null;
  const rightWordGlyph = line.find(g => center(g) > x1 - 0.5 && center(g) <= rightStop + 0.3 && !isSpace(g.c)) || null;
  const ctxText = gs => gs.map(g => g.c).join('');
  const beforeStr = ctxText(line.filter(g => center(g) < x0)).slice(-40);
  const afterStr = ctxText(line.filter(g => center(g) > x1)).slice(0, 40);

  // the font the hidden text was set in: when the left side is a bold label
  // («**Von:** ███ EFV», «**From:** ███») prefer the regular value font over
  // the bold label's (from the right side when present, else the page's regular
  // counterpart of the same family and size)
  const usable = g => g && !isSpace(g.c) && ctx.fontAlphabetSize(g.font) > 3;
  let ref = null, fontFrom = null;
  if (usable(rightWordGlyph) && leftWordGlyph && isBoldFont(leftWordGlyph.font) && !isBoldFont(rightWordGlyph.font)
      && Math.abs(leftWordGlyph.size - rightWordGlyph.size) <= 1.5) {
    ref = rightWordGlyph;
    fontFrom = rightWordGlyph === right ? 'neighbour' : 'line';
  } else if (leftWordGlyph && isBoldFont(leftWordGlyph.font) && !rightWordGlyph && /:\s*(?:["«„'<]\s*)?$/.test(beforeStr)) {
    const reg = ctx.regularValueFont?.(leftWordGlyph) || null;
    if (reg) { ref = { font: reg.font, size: leftWordGlyph.size, c: null }; fontFrom = 'page'; }
  }
  if (!ref) {
    ref = [left, right].find(usable) || [leftWordGlyph, rightWordGlyph].find(usable) || line.find(usable) || null;
    fontFrom = ref ? ((ref === left || ref === right) ? 'neighbour' : 'line') : null;
  }
  if (!ref) {
    const seed = left || right || line[0] || null;
    const body = seed ? ctx.bodyFont(seed) : ctx.pageBodyFont?.(y0, y1, h);
    if (body) { ref = { font: body.font, size: body.size, c: null }; fontFrom = 'page'; }
    else if (seed) { ref = seed; fontFrom = 'neighbour'; }
  }
  const em = ref ? ref.size : h;

  // anchors: a neighbour is the text next to the bar only when no more than one
  // space and the bar's own padding lie between them; a wider gap is a tab or a
  // column, whose width must not be taken for hidden text
  let anchorL = null, anchorR = null;
  const spaceEm = (ref && ctx.font(ref.font)?.chars?.get(' ')) / 1000 || 0.25;
  const spaceGap = 0.6 * em + 1.2;
  const glyphGap = Math.max(spaceGap, (spaceEm + 0.35) * em + 1.2);
  if (left) {
    const end = left.x + left.adv, gap = x0 - end;
    const maxGap = isSpace(left.c) ? spaceGap : glyphGap;
    if (gap <= maxGap && gap >= -0.6 * em) anchorL = { kind: isSpace(left.c) ? 'space' : 'glyph', char: left.c, x: end, gapPt: round(gap) };
  } else if (leftStop === -Infinity && ctx.margins.length) {
    const m = ctx.margins.find(mx => Math.abs(x0 - mx) <= 1.5);
    if (m !== undefined) anchorL = { kind: 'margin', char: null, x: m, gapPt: round(x0 - m) };
  }
  if (right) {
    const gap = right.x - x1;
    const maxGap = isSpace(right.c) ? spaceGap : glyphGap;
    if (gap <= maxGap && gap >= -0.6 * em) anchorR = { kind: isSpace(right.c) ? 'space' : 'glyph', char: right.c, x: right.x, gapPt: round(gap) };
  } else if (!scanPage && rightStop === Infinity && anchorL && !hidden.length && ctx.justifiedRight) {   // OCR positions cannot tell justified lines from wrapped ones
    const jr = ctx.justifiedRight(y0, y1, em, x1);
    if (jr !== null && jr - anchorL.x >= 0.5 * em) {
      anchorR = { kind: 'margin', char: null, x: jr, gapPt: round(jr - x1) };
    }
  }
  // on a scan the print itself: a character the OCR missed between its last
  // letter and the bar, or where it read none
  if (bar.ink && h <= 1.9 * em) {
    const { left: il, right: ir } = bar.ink;
    if (il !== null && x0 - il <= spaceGap && (!anchorL || (anchorL.kind !== 'glyph' && il > anchorL.x)))
      anchorL = { kind: 'ink', char: null, x: il, gapPt: round(x0 - il) };
    if (ir !== null && ir - x1 <= spaceGap && (!anchorR || (anchorR.kind !== 'glyph' && ir < anchorR.x)))
      anchorR = { kind: 'ink', char: null, x: ir, gapPt: round(ir - x1) };
  }

  // measurement
  let method = null, widthPt = null, offsetPt = null, edge = null;
  if (anchorL && anchorR && !hidden.length) { method = 'neighbours'; widthPt = anchorR.x - anchorL.x; }
  if (bar.source === 'vector' && !hidden.length) {
    if (anchorL) {
      const d = anchorL.x - x0;
      const off = [0, 1].find(o => Math.abs(d - o) < 0.03);
      if (off !== undefined) { offsetPt = off; edge = 'left'; }
    }
    if (offsetPt === null && anchorR && anchorR.kind !== 'margin') {
      const d = anchorR.x - x1;
      const off = Math.abs(d) < 0.03 ? 0 : Math.abs(d - 1) <= 0.15 ? 1 : undefined;
      if (off !== undefined) { offsetPt = off; edge = 'right'; }
    }
    if (offsetPt !== null && !method) { method = 'box_edges'; widthPt = x1 - x0; }
  }
  // several bars that begin the same distance before their text were padded by
  // the program that drew them, and as much at the other end
  let padPt = null;
  if (!method && ctx.evenPad && anchorL && Math.abs(anchorL.x - x0 - ctx.evenPad) < 0.03 && x1 - x0 > 2 * ctx.evenPad + 1) {
    method = 'box_edges'; edge = 'left'; padPt = ctx.evenPad; widthPt = x1 - x0 - 2 * padPt;
  }
  // A bar that stops well short of the text column's right margin (or before a
  // sibling bar on the same row), with nothing to measure between: its length
  // may be the text's or the redactor's choice. That is no measurement, only a
  // remark (BAR_LENGTH).
  let ownLength = false;
  if (!method && !hidden.length && !design && bar.source !== 'redact_annotation') {
    const rightLim = ctx.rightLimit ? ctx.rightLimit(em) : (walk.bounds[0] + walk.width - 54 - 1.5 * em);
    const marginAligned = rightStop === Infinity && x1 >= walk.bounds[0] + 0.45 * walk.width
      && (ctx.pageBars || []).some(ob => ob !== bar && Math.abs(ob.rect[2] - x1) <= 1.0 && Math.abs(ob.rect[0] - x0) >= 8);
    ownLength = !marginAligned && ((x1 < rightLim && (x1 - x0) < 0.62 * walk.width) || rightStop < Infinity);
  }
  const fitsBar = offsetPt !== null && method === 'neighbours' && anchorR.kind !== 'margin' && Math.abs((anchorR.x - offsetPt) - x1) < 0.3;

  const context = (!hidden.length && widthPt && !design) ? barContext(beforeStr, afterStr) : null;

  // the font's widths and alphabet
  const fontRec = ref ? ctx.font(ref.font) : null;
  const widths = fontRec?.chars ?? null;
  const alphabet = fontRec ? alphabetOf(fontRec) : null;
  let estChars = null;
  if (widthPt && ref) {
    const lw = widths ? [...'abcdefghijklmnopqrstuvwxyz'].map(c => widths.get(c)).filter(Boolean) : [];
    const avg = lw.length ? lw.reduce((s, w) => s + w, 0) / lw.length : 500;
    estChars = Math.max(1, Math.round(widthPt / (avg * ref.size / 1000)));
  }

  let fits = null;
  if (widthPt && ref && widths && widths.size && ctx.words && !scanPage) {
    const cal = ctx.calibration(ref.font, ref.size, widths);
    const spaces = [];
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i], b = line[i + 1];
      if (!isSpace(a.c) || (center(a) < x0) !== (center(b) < x0)) continue;
      const d = b.x - a.x;
      if (d > 0 && d < 3 * a.adv + 0.5) spaces.push(d);
    }
    const space = median(spaces) ?? median(line.filter(g => isSpace(g.c)).map(g => g.adv))
      ?? ((widths.get(' ') ?? widths.get('\u00a0') ?? 250) * ref.size / 1000 * cal.k);
    const tol = Math.max(0.15, 3 * (cal.sd ?? 0.08));
    const lead = anchorL && anchorL.kind === 'glyph' && anchorL.gapPt > 0.15 * em;
    const trail = anchorR && anchorR.kind === 'glyph' && anchorR.gapPt > 0.15 * em;
    const variants = [0];
    if (lead) variants.push(space);
    if (trail) variants.push(space);
    if (lead && trail) variants.push(2 * space);
    const scale = cal.k * ref.size / 1000;
    const index = ctx.wordIndex(ref.font, widths, alphabet);
    const allowPhrases = context !== 'email_localpart' && context !== 'email_address' && (estChars ?? 0) >= 8;
    const c = countFitting(index, widthPt, scale, space, variants, tol, allowPhrases);
    fits = {
      tested: c.tested, excludedByAlphabet: c.excluded, fitting: c.fitting,
      bits: c.fitting ? round(Math.log2(c.fitting), 1) : 0,
      ...(c.phraseFitting !== null ? { phraseFitting: c.phraseFitting } : {}),
      tolerancePt: round(tol, 3), scale: round(cal.k, 5), calibrationSamples: cal.samples, wordlists: ctx.wordlistNames,
    };
  }

  let vertical = null;
  if (baseline !== null && ref && ref.size > 0 && !scanPage) {
    const exactBase = line.length ? median(line.map(g => g.y)) : baseline;
    const topEm = (exactBase - y0) / ref.size;
    const botEm = (y1 - exactBase) / ref.size;
    const centerEm = (topEm - botEm) / 2;
    const lowBar = bar.source === 'vector' && botEm >= 0.26 && centerEm <= 0.29 && topEm <= 0.93;
    vertical = {
      topAboveBaselineEm: round(topEm, 3),
      bottomBelowBaselineEm: round(botEm, 3),
      heightEm: round(h / ref.size, 3),
      lowBar,
    };
  }

  return {
    page: ctx.number, source: bar.source, rect: bar.rect.map(v => round(v)), widthPt: round(x1 - x0), heightPt: round(h),
    design: design || undefined,
    line: ref ? { font: ref.font, sizePt: round(ref.size, 3), fontFrom, ...(ctx.noContext ? {} : { before: beforeStr, after: afterStr }) } : null,
    hiddenText,
    linkUnderBar: linkUnderBar || undefined,
    imageUnderBar: (!design && bar.printUnder) || undefined,
    edgeTraces: (!design && bar.traces) || undefined,
    overlayText: ctx.noContext ? null : (overlayText || null),
    anchors: {
      left: anchorL && { kind: anchorL.kind, char: ctx.noContext ? null : anchorL.char, gapPt: anchorL.gapPt },
      right: anchorR && { kind: anchorR.kind, char: ctx.noContext ? null : anchorR.char, gapPt: anchorR.gapPt },
    },
    vertical,
    measurement: widthPt ? { method, widthPt: round(widthPt, 3), estChars, edgeOffsetPt: offsetPt, edge, ...(padPt ? { padPt: round(padPt) } : {}), ...(context ? { context } : {}) } : null,
    fits,
    _fitsBar: fitsBar,
    _rawWidthPt: widthPt,
    _offsetPt: offsetPt,
    _context: context,
    _ownLength: ownLength,
    _lang: lang,
  };
}

// The distance by which at least two bars of a page reach back over the space
// before their text, the same to a few hundredths of a point though the texts
// begin at different places and the bars differ in length: a program's margin,
// not a hand's. Null when there is none, or when it is an offset known already.
function evenPad(bars) {
  const list = bars.filter(b => b.source === 'vector' && !b.design && !b.hiddenText && ['space', 'glyph'].includes(b.anchors.left?.kind))
    .map(b => ({ d: -b.anchors.left.gapPt, x: b.rect[0], w: b.widthPt })).filter(b => b.d >= 0.2 && b.d <= 4 && Math.abs(b.d - 1) > 0.03);
  for (const a of list) if (list.some(b => Math.abs(b.d - a.d) <= 0.021 && Math.abs(b.x - a.x) > 1 && Math.abs(b.w - a.w) > 1)) return a.d;
  return null;
}

function finalizeBarFindings(b, sameWidthBars, uniform) {
  const lang = b._lang;
  const findings = [];
  if (b.hiddenText) findings.push(finding('TEXT_UNDER_BAR', b.hiddenText, { lang }));
  if (b.imageUnderBar) findings.push(finding('IMAGE_UNDER_BAR', {}, { lang }));
  if (b.linkUnderBar) findings.push(finding('LINK_UNDER_BAR', b.linkUnderBar, { lang }));
  if (b.edgeTraces) findings.push(finding('LETTER_TRACES', { ...b.edgeTraces, measurable: !!b._rawWidthPt }, { lang, ...(b._rawWidthPt ? {} : { severity: 'medium' }) }));
  if (!b.hiddenText && b._rawWidthPt && !b.design) {
    const estChars = b.measurement.estChars;
    const short = (estChars ?? 99) <= 25;
    const context = b._context;
    const fits = b.fits;
    let sev;
    if (context && (estChars ?? 99) <= 30) {
      sev = 'high';
    } else if (!fits) {
      sev = short ? 'high' : 'medium';
    } else {
      // A 16+ char span in ordinary prose typically holds multiple words: use
      // two-word pair count so sparse 23-letter dictionary hits don't false-alarm.
      const effective = (estChars ?? 0) >= 16 && fits.phraseFitting != null
        ? Math.max(fits.fitting, fits.phraseFitting)
        : fits.fitting;
      if (effective <= 25) sev = short ? 'high' : 'medium';
      else if (effective <= 500) sev = 'medium';
      else sev = 'low';
    }
    const data = { method: b.measurement.method, widthPt: round(b._rawWidthPt), estChars, fits, ...(b.measurement.padPt ? { padPt: b.measurement.padPt } : {}) };
    if (context) data.context = context;
    if (sameWidthBars?.length) {
      data.sameWidthBars = sameWidthBars;
      b.measurement.sameWidthBars = sameWidthBars;
    }
    findings.push(finding('WIDTH_MEASURABLE', data, { lang, severity: sev }));
  }
  if (!b.hiddenText && b._offsetPt !== null && !b.design && (b._fitsBar || (b.measurement?.method === 'box_edges' && !b.measurement.padPt)))
    findings.push(finding('BAR_FITS_TEXT', { widthPt: b.widthPt, offsetPt: b._offsetPt || null }, { lang }));
  // bars of one length are what the fix asks for: they say nothing
  if (b._ownLength && !uniform) findings.push(finding('BAR_LENGTH', { widthPt: b.widthPt }, { lang }));
  findings.sort((a, c) => rank(a.severity) - rank(c.severity));
  b.findings = findings;
  b.risk = findings.length ? worst(findings.map(f => f.severity)) : (b.design ? 'info' : 'low');
  delete b._fitsBar;
  delete b._rawWidthPt;
  delete b._offsetPt;
  delete b._context;
  delete b._ownLength;
  delete b._lang;
}

// Horizontal line extents on a page: [{ y, xMin, xMax }].
function lineExtentsOf(walk, scanPage = false) {
  const lines = new Map();
  const okMode = g => (scanPage ? g.mode !== 'clip' : (g.mode === 'fill' || g.mode === 'stroke'));
  for (const g of walk.glyphs) {
    if (!g.horizontal || !okMode(g) || isSpace(g.c)) continue;
    const k = Math.round(g.y * 2) / 2;
    const end = g.x + g.adv;
    const cur = lines.get(k);
    if (!cur) lines.set(k, { y: k, xMin: g.x, xMax: end });
    else { if (g.x < cur.xMin) cur.xMin = g.x; if (end > cur.xMax) cur.xMax = end; }
  }
  return [...lines.values()].sort((a, b) => a.y - b.y);
}

// Left margins a page's lines start at (three lines or more).
function marginsOf(walk, scanPage = false) {
  const firsts = new Map();
  const lines = lineExtentsOf(walk, scanPage);
  for (const l of lines) { const k = Math.round(l.xMin * 2) / 2; firsts.set(k, (firsts.get(k) || 0) + 1); }
  return [...firsts.entries()].filter(([, n]) => n >= 3).map(([x]) => {
    const xs = lines.map(l => l.xMin).filter(v => Math.abs(v - x) <= 0.5);
    return Math.min(...xs);
  });
}

function glyphsInRects(glyphs, rects) {
  return glyphs.filter(g => !isSpace(g.c) && g.mode !== 'clip' && rects.some(r => {
    const [cx, cy] = centerOf(g);
    return cx > r[0] + 0.3 && cx < r[2] - 0.3 && cy > r[1] - 0.5 && cy < r[3] + 0.5;
  }));
}

function glyphMultiset(glyphs) {
  const m = new Map();
  for (const g of glyphs) {
    const k = `${g.c}|${Math.round(g.x)}|${Math.round(g.y)}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

// Text in earlier versions of the file where bars are now (excluding any
// characters still present under those bars in the latest version, and taking
// the per-page maximum rather than double-counting across multiple revisions).
function priorRevisionText(mupdf, bytes, marks, barsByPage) {
  const ends = marks.eofEnds.slice(0, -1);
  const maxPerPage = new Map();
  for (const end of ends) {
    let old;
    try { old = openPdf(mupdf, bytes.subarray(0, end)); } catch { continue; }
    try {
      for (const [pn, entry] of barsByPage) {
        if (pn > old.countPages()) continue;
        const rects = Array.isArray(entry) ? entry : entry.rects;
        const present = Array.isArray(entry) ? null : entry.present;
        let page;
        try {
          page = old.loadPage(pn - 1);
          const w = walkPage(mupdf, page);
          const hits = glyphsInRects(w.glyphs, rects);
          let n = 0;
          if (!present || !present.size) {
            n = hits.length;
          } else {
            const rem = new Map(present);
            for (const g of hits) {
              const k = `${g.c}|${Math.round(g.x)}|${Math.round(g.y)}`;
              const c = rem.get(k) || 0;
              if (c > 0) rem.set(k, c - 1);
              else n++;
            }
          }
          if (n > (maxPerPage.get(pn) || 0)) maxPerPage.set(pn, n);
        } catch { /* a page the old version cannot show */ } finally { page?.destroy(); }
      }
    } finally { old.destroy(); }
  }
  let characters = 0;
  const pages = [];
  for (const [pn, n] of [...maxPerPage.entries()].sort((a, b) => a[0] - b[0])) {
    if (n > 0) { characters += n; pages.push(pn); }
  }
  return { characters, pages };
}

// ── the whole audit ─────────────────────────────────────────────────────────

export function auditDocument({ mupdf, hb, MaskCore, bytes, pages = null, lang = 'en', words = null, wordlistNames = [], noContext = false, fast = false }) {
  const bars = [];
  const barsByPage = new Map();
  const calCache = new Map();
  const wordIndexCache = new Map();
  const result = analyzeDocument({
    mupdf, hb, bytes, pages, lang, deep: !fast,
    onPage: ({ number, page, walk, kind, redactAnnots, linkAnnots, fonts, obscured }) => {
      const found = findBars({ mupdf, page, walk, kind, MaskCore, redactAnnots });
      const scanPage = kind.startsWith('scan');
      let use = null;
      const getUse = () => (use ??= fontUse(walk, scanPage).filter(u => alphabetSize(u.font) > 3));
      const alphabetSize = name => {
        const rec = fonts.get(fontKey(name));
        if (!rec || (!rec.embedded && !rec.chars.size && !rec.inked)) return Infinity;
        return alphabetOf(rec).size;
      };
      const pageLines = lineExtentsOf(walk, scanPage);
      const margins = marginsOf(walk, scanPage);
      const [bx] = walk.bounds;
      const lineRights = pageLines.map(l => l.xMax).sort((a, b) => a - b);
      const observedRight = lineRights.length
        ? lineRights[Math.min(lineRights.length - 1, Math.floor(lineRights.length * 0.9))]
        : 0;
      const colRight = observedRight >= bx + 0.30 * walk.width
        ? observedRight
        : (bx + walk.width - 72);

      const ctx = {
        number, walk, kind, lang, words, wordlistNames, linkAnnots, noContext, margins, pageBars: found, obscured,
        font: name => fonts.get(fontKey(name)) ?? null,
        fontAlphabetSize: alphabetSize,
        bodyFont: seed => {
          const list = getUse();
          const near = u => Math.abs(u.size - seed.size) <= 0.08 * seed.size;
          return list.find(u => near(u) && familyOf(u.font) === familyOf(seed.font)) || list.find(near) || null;
        },
        regularValueFont: seed => {
          const list = getUse();
          const near = u => Math.abs(u.size - seed.size) <= 1.0;
          const fam = rootFamilyOf(seed.font);
          return list.find(u => !isBoldFont(u.font) && near(u) && rootFamilyOf(u.font) === fam) || null;
        },
        pageBodyFont: (y0, y1, barH) => {
          const okMode = g => (scanPage ? g.mode !== 'clip' : (g.mode === 'fill' || g.mode === 'stroke'));
          const yMid = (y0 + y1) / 2;
          let adj = null, bestDy = Infinity;
          for (const g of walk.glyphs) {
            if (!g.horizontal || !okMode(g) || isSpace(g.c) || alphabetSize(g.font) <= 3) continue;
            const dy = Math.abs((g.y - 0.35 * g.size) - yMid);
            if (dy <= 1.8 * barH && dy < bestDy) { bestDy = dy; adj = g; }
          }
          if (adj) return { font: adj.font, size: adj.size };
          const list = getUse();
          return list.find(u => u.size >= 0.55 * barH && u.size <= 1.45 * barH) || list[0] || null;
        },
        rightLimit: em => Math.min(colRight, bx + walk.width - 54) - 1.5 * em,
        justifiedRight: (y0, y1, em, x1) => {
          const yMid = (y0 + y1) / 2;
          const nearby = pageLines.filter(l => Math.abs(l.y - yMid) <= 6 * em && Math.abs(l.y - yMid) >= 0.6 * em && l.xMax >= bx + 0.62 * walk.width);
          if (nearby.length < 3) return null;
          let bestEdge = null, bestCount = 0;
          for (const l of nearby) {
            const c = nearby.filter(o => Math.abs(o.xMax - l.xMax) <= 1.2).length;
            if (c > bestCount) { bestCount = c; bestEdge = median(nearby.filter(o => Math.abs(o.xMax - l.xMax) <= 1.2).map(o => o.xMax)); }
          }
          if (bestCount < 3 || bestEdge === null) return null;
          if (x1 < bestEdge - 2.5 * em || x1 > bestEdge + 3.0) return null;
          // Must not be the ragged final line of the paragraph: check for a normal continuation line directly below
          const leftCol = margins[0] ?? median(nearby.map(l => l.xMin));
          const hasNextInPara = pageLines.some(l => l.y > y1 && l.y - y1 <= 2.1 * em && (leftCol == null || Math.abs(l.xMin - leftCol) <= 3.0));
          return hasNextInPara ? bestEdge : null;
        },
        calibration: (name, size, widths) => {
          const key = `${number}|${fontKey(name)}|${size.toFixed(3)}`;
          if (!calCache.has(key)) calCache.set(key, calibrate(walk, fontKey(name), size, widths));
          return calCache.get(key);
        },
        wordIndex: (name, widths, alphabet) => {
          const key = fontKey(name);
          if (!wordIndexCache.has(key)) wordIndexCache.set(key, buildWordIndex(words, widths, alphabet));
          return wordIndexCache.get(key);
        },
      };
      const seen = found.map(bar => analyzeBar(bar, ctx)), pad = evenPad(seen);
      found.forEach((bar, i) => bars.push({ id: `p${number}_b${i + 1}`, ...(pad && !seen[i].measurement ? analyzeBar(bar, { ...ctx, evenPad: pad }) : seen[i]) }));
      const rects = found.filter(b => b.source !== 'redact_annotation').map(b => b.rect);
      if (rects.length) {
        const present = glyphMultiset(glyphsInRects(walk.glyphs, rects));
        barsByPage.set(number, { rects, present });
      }
    },
  });

  // Cross-bar normalized width correlation (same font family, 4..30 chars, within ±0.02 em or ±1.5 pt on scans at equal size)
  const measurable = bars.filter(b => !b.hiddenText && !b.design && b.measurement && b.line?.sizePt > 0
                                      && b.measurement.estChars >= 4 && b.measurement.estChars <= 30);
  const sameMap = new Map();
  for (let i = 0; i < measurable.length; i++) {
    const a = measurable[i];
    const famA = rootFamilyOf(a.line.font);
    const emA = a._rawWidthPt / (a.line.sizePt * (a.fits?.scale || 1));
    const peers = [];
    for (let j = 0; j < measurable.length; j++) {
      if (i === j) continue;
      const b = measurable[j];
      if (rootFamilyOf(b.line.font) !== famA) continue;
      const emB = b._rawWidthPt / (b.line.sizePt * (b.fits?.scale || 1));
      const boxTol = (a.source === 'raster' || b.source === 'raster') ? 1.5 : 0.25;
      const samePtAtSize = Math.abs(a.line.sizePt - b.line.sizePt) <= 0.6 && Math.abs(a._rawWidthPt - b._rawWidthPt) <= boxTol;
      if (Math.abs(emA - emB) <= 0.02 || samePtAtSize) peers.push(b.id);
    }
    if (peers.length) sameMap.set(a.id, peers.slice(0, 10));
  }
  const uniform = new Set(bars.filter(a => a._ownLength
    && bars.filter(b => b !== a && b._ownLength && Math.abs(a.widthPt - b.widthPt) <= 1.5).length >= 2));
  for (const b of bars) finalizeBarFindings(b, sameMap.get(b.id) || null, uniform.has(b));

  const redactCount = result.annotations.find(a => a.subtype === 'Redact')?.count ?? 0;
  result.redactor = redactorTool({
    info: result.metadata.info,
    xmp: result.metadata.xmp,
    signals: result._signals,
    redactAnnotCount: redactCount,
    bars,
    lang,
  });
  delete result._signals;

  // earlier versions in the file: text where the bars are now
  if (!fast && result.pdf.versions > 1 && barsByPage.size) {
    const prior = priorRevisionText(mupdf, bytes, result._marks, barsByPage);
    if (prior.characters) result.findings.unshift(finding('PRIOR_REVISION_TEXT', { versions: result.pdf.versions, ...prior }, { lang }));
  }
  // beside bars, a title that names what no page says may name what they hide
  if (bars.some(b => !b.design))
    for (const f of result.findings) if (['BOOKMARKS', 'METADATA'].includes(f.code) && f.data.unseen) f.severity = 'medium';
  if (!bars.length) result.findings.push(finding('NO_BARS', {}, { lang }));
  result.findings.sort((a, b) => rank(a.severity) - rank(b.severity));

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const b of bars) counts[b.risk]++;
  const overall = worst([...bars.map(b => b.risk), ...result.findings.map(f => f.severity)]);
  const fixes = [];
  for (const f of [...result.findings, ...bars.flatMap(b => b.findings)].sort((a, b) => rank(a.severity) - rank(b.severity)))
    if (f.fix && !fixes.some(x => x.code === f.code)) fixes.push({ code: f.code, severity: f.severity, fix: f.fix });
  return { result, bars, summary: { overall, bars: bars.length, barsByRisk: counts, documentFindings: result.findings.length }, fixes };
}

export { findBars, analyzeBar, calibrate, priorRevisionText, marginsOf, readFont, collectFonts, countTwoWordPairs };
