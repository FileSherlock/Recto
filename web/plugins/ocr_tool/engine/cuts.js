// Read letters a black bar covers only in part, from what stays open of them.
//
// scanLine takes one letter at a time and wants a whole open column of it. A bar
// across the lower half of a word leaves none. This pass takes the stretch
// between the last sure letter on each side of a bar as one question.
//
//   1. Every glyph of the line's fonts at every quarter pixel is held against
//      the open pixels. Under the bar anything goes, outside every byte must be
//      right. A pixel darker than the glyph waits for a neighbour. What the bar
//      covers is taken from its own pixels (shapeOf), not from the box found.
//   2. The glyphs that fit are linked from left to right. All open ink between two
//      must be theirs. How far apart they stand is not asked: a space, a tab or
//      letters that show nothing may lie between. They may be no closer than kerning
//      brings them, and in a font of one width they stand on the line's ladder.
//   3. A letter is read if every chain from side to side holds it: some open
//      pixel is explained by that character and by no other.
//
// The chains err on the side of too many, so a doubt costs a letter and does not
// make one up. What leaves no pixel outside the bar is never named.
// A letter with a rival no keyboard has (`á` for `a` with the accent hidden) is
// named and marked `unproven`.
// A letter the reader is sure of is marked `unproven` where a rival's other part can
// lie under the bar, where no chain holds it, and where there is no answer and its own
// pixels are too few.
//
// The hidden text may be of a font the line has not. A sliver of it can look like
// one letter of this font by chance. In most fonts such a sliver shows at most four pixels
// that differ from their neighbours, in some up to eight (tools/cut-twins.mjs). So letters
// need one more than that (cut-proof.js), each by itself: a font can change inside a word.
// They are `unproven` below it.
// So is a letter with ink above or below that no letter explains: its accent, where the
// font has none. `accent` marks a letter in doubt only for an accent that may be hidden.
// No line gets a certificate here. See docs/LAWS.md §8.
//
// Not every page is black ink with a black bar. A bar has its own gray (toneOf), one or
// more soft rows, or rounded corners. One that no reader finds, white on white, is taken
// where the caller names it (namedBar). Coloured and gray ink is read by its pen near a bar
// too (inPens). A line read at a tolerance is compared at it. On a page with a palette, or
// read at a tolerance, a letter is in doubt if another nearly fits (nearly). Where a byte of
// the page is off, it is in doubt if another has all of its open ink (twin).
//
// `apart` is for whoever goes on working with the lines, as Recto does: the letters of the
// hidden text are then no part of the line. Its doubts, open signs and the lines found stay.
//
// Three things come first. missedBars finds black rectangles that have no box. Letters
// read out of a bar's own black are dropped (buried). findLost finds the lines that the
// reader lost as a whole because a bar cuts the letters it looks at first.
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Engine = node ? require('./ocr-engine.js') : root.OCREngine;
  const { proofOf } = node ? require('./cut-proof.js') : root.OCRCutProof;

  const STEM = 0.85;                   // of the type size: a shorter edge can lie under one stroke of a letter from end to end
  const DARK = 20;                     // a soft edge below this byte is too dark to show ink
  const BLACK = 8;                     // bytes up to here are the body of a bar
  const LOW = 4, WIDE = 12;            // rows: anything lower is a rule, not a bar. A bar the reader missed is at least WIDE px long.
  const REACH = 60;                    // px: a stretch with no sure letter on one side is read this far past the bar
  const MOST = 900, MOST_LINKS = 60000; // glyphs that fit and links of one bar, more is no answer
  const GAP = 6, SLACK = 3;            // open pixels: price of an odd gap, and how much worse a chain may be to count as a rival
  const NEAR = 0.32;                   // px: two pens on quarter pixels against the unrounded advance
  const SLIP = 2, SLIPS = 0.1, LOOSE = 0.5; // gray levels a byte may be off in a near miss, the share of such bytes, and that on a page whose bytes are not exact
  const TELL = 3;                      // what makes a byte different from its neighbour (proofOf: how many such pixels a letter needs)
  const SAMPLE = 1500;                 // ink pixels of sure letters that say whether the page's bytes are exact
  const HIDDEN = 1, SOFT = 2, FOREIGN = 3, OPEN = 4, BAND = 5, WIDEST = 4000, STRIDE = WIDEST + 20;      // columns of one stretch; leastOff counts them in 12 bits
  const SAME = Uint8Array.from({ length: 256 }, (_, v) => v);
  const under = (v, k, c) => (v * k + c * (256 - k)) >> 8;      // what is left of byte v under a bar of gray c
  const typedChar = ch => ch >= ' ' && ch <= '~';

  /** Objects that touch and are drawn as bars, as one: { parts, x0, x1, y0, y1 } */
  function barsOf(objects) {
    const left = objects.filter(o => (o.type === 'box' || o.type === 'rule') && o.x1 - o.x0 >= 4), bars = [];
    while (left.length) {
      const parts = [left.pop()];
      for (let k = 0; k < parts.length; k++) for (let i = left.length - 1; i >= 0; i--) {
        const a = parts[k], b = left[i];
        if (a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1) parts.push(...left.splice(i, 1));
      }
      const all = (f, m) => m(...parts.map(f)), bar = { parts, x0: all(o => o.x0, Math.min), x1: all(o => o.x1, Math.max), y0: all(o => o.y0, Math.min), y1: all(o => o.y1, Math.max) };
      if (bar.y1 - bar.y0 >= LOW) bars.push(bar);
    }
    return bars.sort((a, b) => a.x0 - b.x0);
  }

  /**
   * Solid black rectangles the reader did not name a box, or only in part. It takes a
   * low bar for a rule and may read letters out of a short one. A dash in a heading
   * is no bar: the black of the sure glyphs there fills it.
   */
  function missedBars(page, lines, objects) {
    const { gray, w: W, h: H } = page, out = []; let open = [];
    for (let y = 0; y <= H; y++) {
      const next = [];
      for (let x = 0; y < H && x < W; x++) if (gray[y * W + x] <= BLACK) {
        const a = x; while (x < W && gray[y * W + x] <= BLACK) x++;
        if (x - a < WIDE) continue;
        const up = open.find(o => Math.min(o.x1, x) - Math.max(o.x0, a) >= 0.9 * Math.max(x - a, o.x1 - o.x0));
        if (up) { up.on = true; next.push({ x0: Math.max(up.x0, a), x1: Math.min(up.x1, x), y0: up.y0 }); } else next.push({ x0: a, x1: x, y0: y });
      }
      for (const { on, ...o } of open) if (!on && y - o.y0 >= 3 && y - o.y0 <= 24 && !objects.some(b => b.type === 'box' && b.x0 - 1 <= o.x0 && b.x1 + 1 >= o.x1 && b.y0 - 1 <= o.y0 && b.y1 + 1 >= y)) out.push({ type: 'box', ...o, y1: y });
      open = next;
    }
    const inked = o => lines.reduce((n, L) => n + (L.set && L.baseline != null && L.baseline - L.set.maxAsc < o.y1 && L.baseline + L.set.maxDesc > o.y0 ? L.glyphs.reduce((m, g) => { const r = !g.unproven && g.pen < o.x1 + 8 && g.pen + g.adv > o.x0 - 8 ? recordOf(L, g) : null; return m + (r ? hiddenOf([o], r, g.pen, L.baseline, 16) : 0); }, 0) : 0), 0);
    return out.filter(o => inked(o) < 0.9 * (o.x1 - o.x0) * (o.y1 - o.y0));
  }

  // The page as it is printed. The reader takes the colour off, and with it what shows of a bar's edge there.
  const printed = new WeakMap(), grayOf = page => {
    const rgb = page.rgb ?? page.shown; if (!rgb || !(page.converted || page.whitened)) return page.gray;
    let g = printed.get(rgb); if (!g) { g = new Uint8Array(page.w * page.h); for (let i = 0, o = 0; i < g.length; i++, o += 3) g[i] = Math.round((rgb[o] + rgb[o + 1] + rgb[o + 2]) / 3); printed.set(rgb, g); }
    return g;
  };
  /** A bar's own gray, the commonest byte of the objects it was found as. 0 for any black. */
  function toneOf(page, parts) {
    const gray = grayOf(page), W = page.w, n = new Uint32Array(256); for (const o of parts) for (let y = o.y0; y < o.y1; y++) for (let x = o.x0; x < o.x1; x++) n[gray[y * W + x]]++;
    const v = n.indexOf(n.reduce((a, b) => Math.max(a, b), 0)); return v <= BLACK ? 0 : v;
  }

  /** Is the body narrower in its first and last rows, on both sides? Its extent, for a bar with rounded corners, else null. */
  function rounded(state, w, h) {
    const rows = []; for (let r = 0; r < h; r++) { const row = state.subarray(r * w, (r + 1) * w), a = row.indexOf(HIDDEN); if (a >= 0) rows.push([a, row.lastIndexOf(HIDDEN), r]); }
    if (rows.length < 4) return null;
    const x0 = rows.reduce((m, q) => Math.min(m, q[0]), w), x1 = rows.reduce((m, q) => Math.max(m, q[1]), 0); let n = 0;
    for (const [first, next] of [[rows[0], rows[1]], [rows.at(-1), rows.at(-2)]]) for (const [a, b, end] of [[first[0], next[0], x0], [-first[1], -next[1], -x1]]) if (a > end && a >= b && a - end <= 5) n++;
    return n >= 3 ? { x0, x1, y0: rows[0][2], y1: rows.at(-1)[2] } : null;
  }

  /**
   * What a bar hides, from its pixels: the objects found can miss its last rows or
   * take in the stem of a letter that touches it. Its body is what 4 × 3 cells of its own
   * gray (`tone`) fill and touches the objects' own cells. Sets the bar's extent, `size` in
   * cells and `shape` { X, Y, w, h, state, own, tone }: HIDDEN cells, and SOFT ones with the
   * byte the edge gives on white paper. `stub` says that black narrower than the bar was taken
   * for a letter's. With `step` it is the bar's: two bars of different height that touch.
   */
  function shapeOf(page, bar, by = 8, step = false) {
    const X = Math.max(0, bar.x0 - by), Y = Math.max(0, bar.y0 - by), w = Math.min(page.w, bar.x1 + by) - X, h = Math.min(page.h, bar.y1 + by) - Y;
    const state = new Uint8Array(w * h), own = new Uint8Array(w * h), gray = grayOf(page), g = (c, r) => gray[(Y + r) * page.w + X + c];
    const part = new Uint8Array(w * h), tone = toneOf(page, bar.parts), solidly = v => Math.abs(v - tone) <= BLACK; let size = 0, both = 0;
    for (const o of bar.parts) for (let r = o.y0 - Y; r < o.y1 - Y; r++) for (let c = o.x0 - X; c < o.x1 - X; c++) if (r >= 0 && c >= 0 && r < h && c < w && !part[r * w + c]) { part[r * w + c] = 1; size++; }
    // 4 × 3 cells of black, those reached from the objects' cells
    const solid = new Uint8Array(w * h), run = new Uint8Array(w * h), from = [];
    for (let r = 0; r < h; r++) for (let c = 0, n = 0; c < w; c++) { n = solidly(g(c, r)) ? n + 1 : 0; run[r * w + c] = Math.min(n, 4); }
    for (let r = 2; r < h; r++) for (let c = 3; c < w; c++) if (run[r * w + c] === 4 && run[(r - 1) * w + c] === 4 && run[(r - 2) * w + c] === 4) for (let i = r - 2; i <= r; i++) solid.fill(1, i * w + c - 3, i * w + c + 1);
    for (let i = 0; i < w * h; i++) if (solid[i] && part[i]) { state[i] = HIDDEN; from.push(i); both++; }
    for (let i; (i = from.pop()) !== undefined;) for (const j of [i - 1, i + 1, i - w, i + w]) if (j >= 0 && j < w * h && solid[j] && !state[j] && (Math.abs(j - i) > 1 || Math.floor(j / w) === Math.floor(i / w))) { state[j] = HIDDEN; from.push(j); }
    // The body goes on: look further. A bar can have been found in pieces.
    if (by < 40 && state.some((s, i) => { const c = i % w, r = (i - c) / w; return s && ((!r && Y) || (!c && X) || (c === w - 1 && X + w < page.w) || (r === h - 1 && Y + h < page.h)); })) return shapeOf(page, bar, by + 16, step);
    // A stem or a foot that touches the bar is as black as the bar. It is one to three lines
    // wide and shorter than the bar's side. But no letter is black over one and a half type sizes
    // of a row: such a row is the bar's, which was drawn a little aslant or has a step.
    const count = (n, m, cell) => Array.from({ length: n }, (_, a) => { let k = 0, run = 0, most = 0; for (let b = 0; b < m; b++) if (state[cell(a, b)] === HIDDEN) { k++; most = Math.max(most, ++run); } else run = 0; return { k, most }; });
    const less = (L, a) => L[a].k > 0 && L[a].k < 0.7 * Math.max(...L.slice(Math.max(0, a - 4), a + 5).map(q => q.k)), row = (r, c) => r * w + c, col = (c, r) => r * w + c, widest = 1.5 * (bar.type ?? 16);
    const trim = (n, m, cell, most) => {
      const L = count(n, m, cell), stub = L.map((q, a) => less(L, a) && q.most <= most);
      for (let a = 0, b; a < n; a = b + 1) { for (b = a; b < n && stub[b]; b++); if (b > a && b - a <= 3) { bar.stub = true; for (let c = a; c < b; c++) for (let d = 0; d < m; d++) state[cell(c, d)] = 0; } }
    };
    // Aslant or stepped, a bar changes its width within a few rows. One that keeps it for longer is
    // another bar, of another width, that touches this one: both have straight edges.
    const round = rounded(state, w, h), rows = count(h, w, row), alike = a => { let b = a, c = a; const as = i => i >= 0 && i < h && Math.abs(rows[i].k - rows[a].k) <= 2; while (as(b - 1)) b--; while (as(c + 1)) c++; return c - b + 1; };
    const crooked = !round && rows.some((q, a) => less(rows, a) && q.most > widest && alike(a) < 4);
    if (!round && !step) { trim(w, h, col, Infinity); trim(h, w, row, widest); }
    if (2 * both < size) for (let i = 0; i < w * h; i++) if (part[i]) state[i] = HIDDEN;      // no black bar: as it was found
    const core = state.slice(); let body = core, last = HIDDEN; const at = (c, r) => c >= 0 && r >= 0 && c < w && r < h && body[r * w + c] === last;
    // One edge: the cells beside the body in a row or column. Ink under a soft edge only
    // darkens, so the lightest byte several of them share is the edge's own. Where white
    // paper shows there is no edge, and where neither can be told the cells tell nothing:
    // a stem can darken all of a short edge alike.
    // An edge can fade over two or three rows. A farther one is lighter than the one before it
    // and several cells show its own byte, or it is the ink of a letter. On a short side that
    // cannot be told: it fades as far as the long ones do.
    // The edge of a bar drawn aslant runs through several rows, and each cell has a gray of its
    // own: nothing there tells of ink.
    let ring = 0, deep = 0; const edge = (cells, side) => {
      if (crooked) { if (!ring) for (const [c, r] of cells) if (g(c, r) < 254) state[r * w + c] = HIDDEN; return; }
      const n = new Map(); for (const [c, r] of cells) { const v = g(c, r); n.set(v, (n.get(v) ?? 0) + 1); }
      const top = Math.max(...n.keys()); if (top > 254 || (top > 252 && cells.length < 24 && 4 * n.get(top) < cells.length)) return;      // over 24 px of text some paper shows
      const least = cells.length >= 12 ? 2 : Math.max(2, 0.25 * cells.length), v = Math.max(-1, ...[...n].filter(([v, c]) => c >= least && top - v <= 3).map(([v]) => v));
      const short = cells.length < STEM * (bar.type ?? 16), mute = v < tone + DARK || short;
      if (ring && (short ? ring >= deep : v <= Math.max(...side.map(([c, r]) => own[r * w + c])) + 8 || [...n].reduce((k, [q, c]) => k + (Math.abs(q - v) <= 3 ? c : 0), 0) < Math.max(3, 0.08 * cells.length))) return;
      if (!short) deep = ring + 1;
      for (const [c, r] of cells) { const i = r * w + c; if (state[i] === HIDDEN) continue; if (mute || state[i]) state[i] = HIDDEN; else { state[i] = SOFT; own[i] = v; } }
    };
    const along = (n, m, cell, side) => { for (let r = 0; r < m; r++) for (let c = 0, k; c < n; c = k + 1) { for (k = c; k < n && !at(...cell(k, r)) && at(...side(k, r)); k++); if (k > c) edge(Array.from({ length: k - c }, (_, i) => cell(c + i, r)), Array.from({ length: k - c }, (_, i) => side(c + i, r))); } };
    for (; ring < 3; ring++) {
      const had = state.slice();
      along(w, h, (c, r) => [c, r], (c, r) => [c, r + 1]); along(w, h, (c, r) => [c, r], (c, r) => [c, r - 1]);
      along(h, w, (r, c) => [c, r], (r, c) => [c + 1, r]); along(h, w, (r, c) => [c, r], (r, c) => [c - 1, r]);
      let more = false; body = state.map((s, i) => { if (s && !had[i]) { more = true; return SOFT; } return 0; }); last = SOFT; if (!more) break;
    }
    // Where two soft edges meet both shades multiply: that cell tells nothing.
    body = core; last = HIDDEN;
    for (let far = 1; far <= 5; far++) { const was = state.slice(); for (let r = 1; r < h - 1; r++) for (let c = 1; c < w - 1; c++) if (!was[r * w + c]) for (const [a, b] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) if (was[(r + b) * w + c + a] && was[r * w + c + a] && was[(r + b) * w + c] && !at(c + a, r) && !at(c, r + b) && (far > 1 || at(c + a, r + b))) state[r * w + c] = HIDDEN; }
    // Nothing is known of the ink round a rounded corner
    if (round) for (const [cx, dx] of [[round.x0, 1], [round.x1, -1]]) for (const [cy, dy] of [[round.y0, 1], [round.y1, -1]]) for (let i = -1; i < 5; i++) for (let k = -1; k < 5; k++) {
      const c = cx + i * dx, r = cy + k * dy; if (c >= 0 && r >= 0 && c < w && r < h && g(c, r) < 254) state[r * w + c] = HIDDEN;
    }
    // An edge over coloured ink scales its colour, not its coverage. The darker it is the less of the colour shows.
    if (page.gray !== gray) {
      const rgb = page.rgb ?? page.shown, tint = i => Math.max(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]) > Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]), near = i => { for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const j = i + dy * page.w + dx; if (page.converted?.[j] || page.whitened?.[j]) return true; } return false; };
      for (let i = 0; i < w * h; i++) if (state[i] === SOFT) { const p = (Y + Math.floor(i / w)) * page.w + X + i % w; if (tint(p) || (gray[p] < own[i] - 1 && near(p))) state[i] = HIDDEN; }
    }
    return measured(Object.assign(bar, { shape: { X, Y, w, h, state, own, tone } }));
  }
  /** A bar with its extent and size from the cells it hides */
  function measured(bar) {
    const { X, Y, w, h, state } = bar.shape; let x0 = w, x1 = 0, y0 = h, y1 = 0, size = 0;
    for (let i = 0; i < w * h; i++) if (state[i] === HIDDEN) { const x = i % w, y = Math.floor(i / w); size++; if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; if (y < y0) y0 = y; y1 = y + 1; }
    return Object.assign(bar, { size }, size ? { x0: X + x0, x1: X + x1, y0: Y + y0, y1: Y + y1 } : {});
  }

  /**
   * A bar the caller names and the reader did not find: of one shade, which may be paper's.
   * White leaves no edge to see, so there the box itself tells what is covered.
   */
  function namedBar(page, b) {
    const { w: W, h: H } = page, gray = grayOf(page), o = { type: b.type, x0: Math.max(0, Math.floor(b.x0)), x1: Math.min(W, Math.ceil(b.x1)), y0: Math.max(0, Math.floor(b.y0)), y1: Math.min(H, Math.ceil(b.y1)) };
    if (o.x1 - o.x0 < 4 || o.y1 - o.y0 < 3) return null;
    const core = { ...o, x0: o.x0 + 1, x1: o.x1 - 1, y0: o.y0 + 1, y1: o.y1 - 1 }, tone = toneOf(page, [core]); let same = 0;
    for (let y = core.y0; y < core.y1; y++) for (let x = core.x0; x < core.x1; x++) if (Math.abs(gray[y * W + x] - tone) <= BLACK) same++;
    if (same < 0.9 * (core.x1 - core.x0) * (core.y1 - core.y0)) return null;
    if (tone < 247) return shapeOf(page, { ...core, parts: [core] });
    const w = o.x1 - o.x0, h = o.y1 - o.y0; return { ...o, parts: [o], blank: true, size: w * h, shape: { X: o.x0, Y: o.y0, w, h, tone, state: new Uint8Array(w * h).fill(HIDDEN), own: new Uint8Array(w * h) } };
  }

  /** The page with the bytes the reader settled by the palette step or another pen (`moved`, LAWS §4 and §9) */
  function settled(page, lines) {
    if (!lines.some(L => L.moved?.length)) return page;
    const n = page.gray.length, [converted, bandLo, bandHi] = ['converted', 'bandLo', 'bandHi'].map(k => page[k]?.slice() ?? new Uint8Array(n)), gray = page.gray.slice();
    for (const L of lines) for (const [x, y, lo, hi] of L.moved ?? []) { const i = y * page.w + x; converted[i] = 1; bandLo[i] = lo; bandHi[i] = hi; gray[i] = (lo + hi) >> 1; }
    return { ...page, gray, converted, bandLo, bandHi };
  }

  /**
   * The page with the ink near the bars in its own colour law (LAWS §9). A bar cuts coloured
   * letters into pieces too small for the reader, which takes them off as no text. Where a pen
   * of the line (`inks`) or else of the page gives the colour, the pixel stands for the bytes
   * black ink would have there.
   */
  function inPens(was, lines, bars) {
    const page = settled(was, lines);
    const rgb = page.rgb ?? page.shown, { w: W, h: H } = page, n = W * H, colour = i => (rgb ? rgb[3 * i] << 16 | rgb[3 * i + 1] << 8 | rgb[3 * i + 2] : was.gray[i] * 0x010101);
    const penOf = c => c.split(',').map(Number), neutral = C => Math.max(...C) - Math.min(...C) < 4;
    const rows = lines.filter(L => L.set && L.baseline != null && L.inks?.length).map(L => ({ L, pens: L.inks.map(penOf), black: L.glyphs.some(g => { const r = recordOf(L, g); return r && r.inkB.some((v, k) => v <= 8 && (c => c <= 0x101010 && (c & 255) <= 16)(colour((L.baseline + r.dy + r.inkR[k]) * W + Math.floor(g.pen) + r.dx + r.inkC[k]))); }) }));
    // A page of more than 256 colours comes without its pens: they are the colours that stand for black
    const full = new Map(); if (!page.pens && page.converted && page.bandHi) for (let i = 0; i < n; i++) if (page.converted[i] && !page.bandHi[i]) full.set(colour(i), (full.get(colour(i)) ?? 0) + 1);
    const seen = page.pens?.map(q => q.slice(0, 3)) ?? [...full].filter(([, k]) => k >= 4).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => [c >> 16, c >> 8 & 255, c & 255]);
    const pens = [...new Set([...seen.map(C => C.join()), ...rows.flatMap(q => q.L.inks)])].map(penOf);
    if (!rows.length && !(page.whitened && pens.length)) return page;
    const pal = page.rgbQuant || !rgb ? Engine.pagePalette(page) : null, lift = v => Math.fround((v / 255) ** (0.5499 / 0.45455)), known = new Map();
    // What a colour of the page can stand for in this pen: the darkest and lightest byte
    const ramp = C => {
      let m = known.get(C.join()); if (m) return m; known.set(C.join(), m = new Map());
      for (let e = 0; e <= 256; e++) { const q = C.map(v => (65280 - (255 - v) * e) >> 8), c = pal ? pal.colours[pal.nearest(...q.map(lift))] : q[0] << 16 | q[1] << 8 | q[2], v = (255 * (256 - e)) >> 8, r = m.get(c); if (!r) m.set(c, [v, v]); else { r[0] = Math.min(r[0], v); r[1] = Math.max(r[1], v); } }
      return m;
    };
    const [converted, bandLo, bandHi] = ['converted', 'bandLo', 'bandHi'].map(k => page[k]?.slice() ?? new Uint8Array(n)), gray = page.gray.slice();
    const put = (i, list, own = null) => {
      const c = colour(i); let lo = own ?? 256, hi = own ?? -1; for (const C of list) { const r = ramp(C).get(c); if (r) { lo = Math.min(lo, r[0]); hi = Math.max(hi, r[1]); } }
      if (hi < 0) for (const C of list) {                                     // a colour off the ramp by the palette step: the nearest on it, and two steps each way
        let best = 0, far = 7; for (let e = 0; e <= 256; e++) { const d = Math.max(...C.map((v, k) => Math.abs(((65280 - (255 - v) * e) >> 8) - (c >> (16 - 8 * k) & 255)))); if (d < far) { far = d; best = e; } }
        if (far < 7) { lo = Math.min(lo, (255 * Math.max(0, 254 - best)) >> 8); hi = Math.max(hi, (255 * Math.min(256, 258 - best)) >> 8); }
      }
      if (hi < 0) return false;
      if (own === null && converted[i] && bandLo[i] <= hi + 1 && bandHi[i] >= lo - 1) { lo = Math.min(lo, bandLo[i]); hi = Math.max(hi, bandHi[i]); }      // the reader knows the page's other colours too: its range stays
      converted[i] = 1; bandLo[i] = lo; bandHi[i] = hi; gray[i] = (lo + hi) >> 1; return true;
    };
    const cellAt = (b, x, y) => { const m = b.shape, c = x - m.X, r = y - m.Y; return c >= 0 && r >= 0 && c < m.w && r < m.h ? r * m.w + c : -1; };
    const off = (L, y) => Math.max(0, L.baseline - 0.75 * L.set.sizePx - y, y - L.baseline - 0.25 * L.set.sizePx);
    for (const b of bars) {
      const X0 = Math.max(0, b.x0 - REACH), X1 = Math.min(W, b.x1 + REACH), Y0 = Math.max(0, b.y0 - 24), Y1 = Math.min(H, b.y1 + 24), near = rows.filter(({ L }) => L.baseline > Y0 && L.baseline < Y1 + 8);
      for (let y = Y0; y < Y1; y++) {
        // The rows of a line reach into the next one's: a row of the page is the nearest line's
        const row = near.find(({ L }) => y >= L.baseline - L.set.maxAsc && y < L.baseline + L.set.maxDesc && !lines.some(M => M !== L && M.set && M.baseline != null && !M.inks?.length && off(M, y) < off(L, y)));
        for (let x = X0; x < X1; x++) {
          const i = y * W + x, c = colour(i), k = cellAt(b, x, y); if (c === 0xffffff) continue;
          if (k >= 0 && b.shape.state[k]) { if (row && b.shape.state[k] === SOFT && page.gray[i] < b.shape.own[k] - 1) b.shape.state[k] = HIDDEN; continue; }      // an edge over such ink tells nothing
          const plain = (c >> 16) === (c & 255) && (c >> 8 & 255) === (c & 255);
          if (!plain) { if (row || (page.whitened?.[i] && page.gray[i] === 255)) put(i, row?.pens ?? pens); else if (converted[i] && pens.length === 1 && ramp(pens[0]).has(c)) put(i, pens); continue; }      // a piece without a dark pixel can pass for a paler pen
          if (!row || converted[i]) continue;                               // gray: of a gray pen, or the pale rim of a coloured letter
          const from = row.pens.filter(C => neutral(C) || (c & 255) >= 240); if (from.length) put(i, from, row.black || (c & 255) >= 240 ? c & 255 : null);      // a pale pixel may be of black ink in a line that was not found
        }
      }
    }
    return { ...page, gray, converted, bandLo, bandHi };
  }

  /** The page's grays (Engine.quantMap) without those only a bar's edge has */
  function graysOf(page, bars) {
    if (page.rgbQuant) return page.rgbQuant;
    const at = new Uint8Array(page.gray.length); if (page.converted) for (let i = 0; i < at.length; i++) at[i] = page.converted[i];
    for (const { shape: m } of bars) for (let r = 0; r < m.h; r++) for (let c = 0; c < m.w; c++) if (m.state[r * m.w + c] === SOFT) at[(m.Y + r) * page.w + m.X + c] = 1;
    return Engine.quantMap(page, at);
  }

  /**
   * The bar's cells in a window. On a page that shows no edges, and in linear sets, a soft cell
   * tells nothing. `blind`: another bar covers the cell. Its gray is that bar's, so any ink can be
   * below it: a bar a little lighter than black ruled out the `Ñ` of which only the `N` showed.
   * Nor does this bar's own edge tell anything there: no ink shines through where the other bar
   * lies between, and a `!` was a certain `:`.
   */
  function cellsOf(bar, others, X0, X1, Y0, Y1, softSeen) {
    const w = X1 - X0, state = new Uint8Array(w * (Y1 - Y0)), own = new Uint8Array(state.length), blind = new Uint8Array(state.length);
    for (const b of [...others, bar]) {
      const m = b.shape;
      for (let y = Math.max(Y0, m.Y); y < Math.min(Y1, m.Y + m.h); y++) for (let x = Math.max(X0, m.X); x < Math.min(X1, m.X + m.w); x++) {
        const i = (y - Y0) * w + x - X0, j = (y - m.Y) * m.w + x - m.X, s = m.state[j]; if (!s) continue;
        if (b !== bar) { state[i] = FOREIGN; blind[i] = 1; } else { state[i] = s === SOFT && (!softSeen || blind[i]) ? HIDDEN : s; own[i] = m.own[j]; }
      }
    }
    return { state, own, w, blind };
  }

  /** Does the bar or its edge cover a pixel of the letter, or come within `rim` px of one? The reader does not always say so. */
  const touched = ({ shape: m }, r, pen, baseline, rim) => {
    const gx = Math.floor(pen) + r.dx - m.X, gy = baseline + r.dy - m.Y; if (gx > m.w || gx + r.w < 0 || gy > m.h || gy + r.h < 0) return false;
    for (let k = 0; k < r.inkC.length; k++) for (let q = Math.max(0, gy + r.inkR[k] - rim); q <= Math.min(m.h - 1, gy + r.inkR[k] + rim); q++) for (let c = Math.max(0, gx + r.inkC[k] - rim); c <= Math.min(m.w - 1, gx + r.inkC[k] + rim); c++) if (m.state[q * m.w + c]) return true;
    return false;
  };
  /**
   * The pixels by which the page itself proves a letter the reader took whole, or null. A bar's
   * shape is taken from black and from its edges, and may claim ink that only touches it, most
   * of all in the corner of two bars. So the page is asked: a pixel that shows the letter's own
   * byte is the letter's, unless a bar claims it and it is as dark as the bar. Enough of them
   * (proofOf) are in no part of another letter, whatever else stands in its columns.
   */
  function openPixels(page, ACC, L, g, bars, quant) {
    const r = g.unproven || g.clip != null ? null : recordOf(L, g); if (!r) return null;
    const tol = L.tol || 0, X = Math.floor(g.pen) + r.dx, Y = L.baseline + r.dy, own = [], shade = quant ?? SAME; let tells = 0, darker = 0;
    for (let k = 0; k < r.inkC.length; k++) {
      const c = r.inkC[k], q = r.inkR[k], v = r.inkB[k], x = X + c, y = Y + q, p = y * page.w + x, claimed = bars.filter(b => b.shape.state[cellOf(b, x, y)]);
      if (!ACC.ok(p, v, tol)) { if (claimed.length || (page.gray[p] < v && ++darker <= Math.max(2, 0.05 * r.inkC.length))) continue; return null; }      // the next letter's ink may lie on it
      if (claimed.some(b => Math.abs(page.gray[p] - b.shape.tone) <= DARK)) continue;
      own.push([x, y]);
      if (Math.abs(shade[v] - shade[q ? r.bytes[(q - 1) * r.w + c] : 255]) > TELL + 2 * tol && Math.abs(shade[v] - shade[c ? r.bytes[q * r.w + c - 1] : 255]) > TELL + 2 * tol) tells++;
    }
    return tells >= proofOf(g.src ?? L.set.name) ? own : null;
  }
  const cellOf = ({ shape: m }, x, y) => (x >= m.X && y >= m.Y && x < m.X + m.w && y < m.Y + m.h ? (y - m.Y) * m.w + x - m.X : -1);
  /** The bars give back what such letters show: a comma, a `<`, the tail of a `p` in the line above. */
  function giveBack(page, lines, bars, quant) {
    const ACC = Engine.acceptor(page, quant), changed = new Set(); bars = bars.filter(b => !b.blank);
    for (const L of lines) if (L.set && L.baseline != null) for (const g of L.glyphs) {
      const r = recordOf(L, g); if (!r || !bars.some(b => touched(b, r, g.pen, L.baseline, 0))) continue;
      for (const [x, y] of openPixels(page, ACC, L, g, bars, quant) ?? []) for (const b of bars) { const i = cellOf(b, x, y); if (b.shape.state[i]) { b.shape.state[i] = 0; changed.add(b); } }
    }
    for (const b of changed) measured(b);
  }
  /**
   * Was the letter read out of the bar? The reader can take a bar's black or its edge for
   * a dash or a stroke. It has no pixel of its own (`pale` ink shows as paper), or the reader calls it whole (no
   * `clip`) while half of it is hidden.
   */
  const buried = (page, { shape: m, size }, r, g, baseline, dark, pale) => {
    const gx = Math.floor(g.pen) + r.dx - m.X, gy = baseline + r.dy - m.Y, n = r.inkC.length; if (size < 2 * n) return false;
    let hid = 0, bare = 0;
    for (let k = 0; k < n; k++) { const c = gx + r.inkC[k], q = gy + r.inkR[k], i = q * m.w + c; if (c < 0 || q < 0 || c >= m.w || q >= m.h) continue; const v = page.gray[(m.Y + q) * page.w + m.X + c]; if (m.state[i] === HIDDEN) hid++; else if (m.state[i] === SOFT ? v >= dark[m.own[i]] : v === 255 || r.inkB[k] >= pale) bare++; }
    return hid + bare === n || (g.clip == null && 2 * hid >= n);
  };
  // The raster of a letter that was read. Asked for whole pages, so kept by set and height.
  const books = new WeakMap(), key = (ch, phx) => ch + Math.round(4 * phx);
  const recordOf = (L, g) => {
    if (!L.set) return null;
    let book = books.get(L.set); if (!book) books.set(L.set, book = new Map());
    let page = book.get(L.phy); if (!page) { book.set(L.phy, page = new Map()); for (const r of L.set.byPhy.get(L.phy) ?? []) { const k = key(r.ch, r.phx); if (page.has(k)) page.get(k).push(r); else page.set(k, [r]); } }
    return page.get(key(g.ch, g.pen - Math.floor(g.pen)))?.find(r => !g.src || !r.src || r.src === g.src) ?? null;
  };
  /** How many pixels of a glyph (those no lighter than `most`) lie under these bars */
  const hiddenOf = (parts, r, pen, baseline, most = 255) => {
    const gx = Math.floor(pen) + r.dx, gy = baseline + r.dy; let n = 0;
    for (let k = 0; k < r.inkC.length; k++) { const x = gx + r.inkC[k], y = gy + r.inkR[k]; if (r.inkB[k] <= most && parts.some(p => x >= p.x0 && x < p.x1 && y >= p.y0 && y < p.y1)) n++; }
    return n;
  };
  /** A line without the glyphs that `drop` names. A □ stands for each until it is read again. */
  const without = (L, drop) => {
    const gone = L.glyphs.filter(g => { const r = recordOf(L, g); return r && drop(r, g); });
    return gone.length ? { ...L, glyphs: L.glyphs.filter(g => !gone.includes(g)), fails: [...L.fails, ...gone.map(g => Math.floor(g.pen + g.adv / 2))].sort((a, b) => a - b), clean: false } : L;
  };
  const plain = ch => ch.normalize('NFD')[0].replace("'", '’');
  const ACCENTED = 'ACEINOUYaceinouy';  // letters that take an accent in the sets that have any

  /**
   * How close letters stand on this line, and the ladder of a font of one width. How far
   * apart they may stand is not asked: kerning, stretched spaces, tabs and letters that show
   * nothing leave any gap. A rule for it lost right letters where a line broke it and hardly
   * named one more where it held: the open ink decides (tools/cut-rivals.mjs).
   */
  function spacingOf(L, recs, place) {
    const advs = recs.filter(r => typedChar(r.ch)).map(r => r.adv), mono = Math.max(...advs) - Math.min(...advs) < 0.3 && advs.length > 20;
    // In a font of one width every pen lies on one ladder. The nearest sure letters give its place.
    let grid = null; if (mono) {
      const g = L.glyphs.filter(g => !g.unproven && g.clip == null), v = advs[0], q = g.sort((a, b) => Math.abs(a.pen - place) - Math.abs(b.pen - place)).slice(0, 24), e = q.map(g => g.pen - q[0].pen - v * Math.round((g.pen - q[0].pen) / v)), a = Math.min(...e), b = Math.max(...e);
      if (q.length >= 4 && b - a <= 0.27) grid = pen => { const d = pen - q[0].pen, r = d - v * Math.round(d / v); return r >= b - 0.27 && r <= a + 0.27; };
    }
    return { grid, closest: mono ? NEAR : Math.max(2.3, 0.129 * L.set.sizePx + 0.25) };   // px: the pairs Times and Arial kern most move 0.129 em, and a pen is rounded
  }
  // A glyph's ink from its top row down, as steps in the window of `solve`. scanLine sorts a glyph's ink anew the first time it uses it.
  const cellsIn = g => {
    if (g._cells?.of === g.inkC) return g._cells;
    const by = Array.from(g.inkC.keys()).sort((a, b) => g.inkR[a] - g.inkR[b] || g.inkC[a] - g.inkC[b]);
    return g._cells = { of: g.inkC, n: by.length, step: Int32Array.from(by, k => g.inkR[k] * STRIDE + g.inkC[k]), ink: Uint8Array.from(by, k => g.inkB[k]), c: Int16Array.from(by, k => g.inkC[k]), r: Int16Array.from(by, k => g.inkR[k]) };
  };
  const inkLast = g => g._last ??= g.inkC.reduce((a, c) => Math.max(a, c), 0);

  /** Is a byte a little off somewhere in the sure letters? Then the page has noise, or was saved again with fewer shades. Too few letters to tell count as yes. */
  function isWorn(page, lines, quant) {
    const ACC = Engine.acceptor(page, quant); let seen = 0;
    for (const L of lines) {
      if (!L.set || L.baseline == null) continue;
      const own = L.glyphs.filter(g => !g.unproven && g.clip == null).map(g => ({ g, r: recordOf(L, g) })).filter(q => q.r).map(({ g, r }) => { const gx = Math.floor(g.pen) + r.dx; return { r, gx, x0: gx + r.inkLeft, x1: gx + inkLast(r) + 1 }; }).sort((a, b) => a.x0 - b.x0);
      for (let n = 0; n < own.length && seen < SAMPLE; n++) {
        const { r, gx } = own[n], from = own[n - 1]?.x1 ?? 0, to = own[n + 1]?.x0 ?? page.w;       // ink of two letters may meet beyond
        for (let k = 0; k < r.inkC.length; k++) {
          const x = gx + r.inkC[k], p = (L.baseline + r.dy + r.inkR[k]) * page.w + x; if (x < from || x >= to) continue;
          seen++; if (!ACC.ok(p, r.inkB[k], 0) && ACC.ok(p, r.inkB[k], quant ? 40 : 2)) return true;
        }
      }
      if (seen >= SAMPLE) return false;
    }
    return seen < SAMPLE / 5;
  }

  /**
   * readCuts(page, lines, objects, { only, apart, trace }) → { lines, added, bars }.
   * `only` lists the bars to read at, as { x0, x1, y0, y1 }: the caller must name
   * them, and no other bar of the page is read. Lines keep their objects, those with
   * new letters are copies. Added glyphs carry `under: true`, `clip` (hidden pixels)
   * and `visible` (open ones), like the reader's own. `also` lists what else fits an
   * unproven one. `bars` counts the questions, one for each line at each bar. The tools
   * give `trace`, a function that is told what came of each. With `apart` letters of the
   * hidden text stand in a line's `cut` and not among its glyphs.
   * Lines and bars are asked in the order given, and what one names counts for the next: in
   * another order other letters can be in doubt.
   */
  function readCuts(page, lines, objects, opts = {}) {
    const { only } = opts; if (!Array.isArray(only)) throw new Error('readCuts: name the bars to read at in `only`');
    const given = lines, seen = page; printed.delete(page.rgb ?? page.shown);                      // painted on since the last call?
    page._det ??= Engine.detectObjects(page);                                         // the reader may have looked at a copy of the page
    const named = o => only.some(b => o.x0 < b.x1 + 1 && o.x1 > b.x0 - 1 && o.y0 < b.y1 + 1 && o.y1 > b.y0 - 1);
    const typed = bar => { const near = lines.filter(L => L.set && L.baseline != null && L.baseline - L.set.sizePx < bar.y1 && L.baseline + 0.3 * L.set.sizePx > bar.y0); return near.length ? { ...bar, type: Math.max(...near.map(L => L.set.sizePx)) } : bar; };      // the size of the text beside it
    const missed = missedBars(page, lines, objects), shaped = list => { const one = new Map(); for (const b of barsOf(list)) { const bar = shapeOf(page, typed(b)); one.set([bar.x0, bar.x1, bar.y0, bar.y1].join(), bar); } return [...one.values()]; };      // a bar found in pieces is one
    const bars = shaped([...objects, ...missed].filter(named)); let added = 0, asked = 0;
    // A bar the caller names is one even where no object was found for it, as for a short or a white one.
    const over = (q, b) => Math.max(0, Math.min(q.x1, b.x1) - Math.max(q.x0, b.x0)) * Math.max(0, Math.min(q.y1, b.y1) - Math.max(q.y0, b.y0));
    for (const b of only) if (bars.reduce((n, q) => n + over(q, b), 0) < 0.5 * over({ x0: 0, x1: page.w, y0: 0, y1: page.h }, b)) { const own = namedBar(page, typed(b)); if (own) bars.push(own); }
    if (!bars.length) return { lines, added, bars: 0 };
    const others = shaped([...objects, ...missed].filter(o => !named(o)));             // not read, but their black is no letter's ink
    const has = new Uint8Array(256); for (let i = 0; i < page.gray.length; i++) has[page.gray[i]] = 1;
    const levels = has.reduce((a, b) => a + b, 0), quant = lines.some(L => L.quant) ? graysOf(page, [...bars, ...others]) : null, softSeen = quant || levels >= 200;
    // How dark a cell of a bar's edge may be with no ink there: the palette step can move it to the next gray
    const grays = quant ? [...new Set(quant)].sort((a, b) => a - b) : [], dark = Int16Array.from({ length: 256 }, (_, v) => Math.min(v - 3, grays.findLast(q => q < v) ?? 255));
    giveBack(page, lines, [...bars, ...others], quant);
    lines = lines.map(L => (L.set && L.baseline != null ? without(L, (r, g) => bars.some(b => buried(page, b, r, g, L.baseline, dark, quant ? quant.indexOf(255) : 254))) : L));      // read out of a bar's own black
    for (const b of bars) if (b.stub) b.step = shapeOf(page, { ...b }, 8, true);      // before inPens, which changes the shapes it is given
    giveBack(page, lines, bars.map(b => b.step).filter(Boolean), quant);
    page = inPens(page, lines, bars.flatMap(b => (b.step ? [b, b.step] : [b])));
    // With so few grays a dot or a colon is found in anything, and whole lines of them.
    if (levels >= 16) lines = findLost(page, lines, objects, bars, quant);
    const out = lines.slice();
    // Are the page's bytes exact? Not if lines were read at a tolerance only, or many stay open far from every bar.
    const far = lines.filter(L => L.set && L.baseline != null && ![...bars, ...others].some(b => b.y0 < L.baseline + 4 && b.y1 > L.baseline - L.set.sizePx)), loose = lines.some(L => L.set && L.tol) || 3 * far.filter(L => !L.clean).length > far.length, worn = loose || isWorn(page, lines, quant);
    // A line under or through the text that runs on past the bar is no letter's ink. Every cell of it is dark.
    const rules = objects.filter(o => { if (o.type !== 'rule' || o.y1 - o.y0 > 3) return false; let n = 0; for (let y = o.y0; y < o.y1; y++) for (let x = o.x0; x < o.x1; x++) if (!barred([...bars, ...others], x, y)) { if (page.gray[y * page.w + x] > 250) return false; n++; } return n >= 8 * (o.y1 - o.y0); });
    // Fonts of lines that are read without a doubt. A bar may hide a word in bold.
    const fonts = new Set(lines.filter(L => L.set && L.clean).flatMap(L => L.glyphs.map(g => g.src ?? L.font)));
    for (let n = 0; n < lines.length; n++) {
      if (!lines[n].set || lines[n].baseline == null || !lines[n].glyphs.length) continue;
      for (const bar of bars) {
        const L = out[n], s = L.set.sizePx;
        if (bar.y1 <= L.baseline - 0.75 * s || bar.y0 >= L.baseline + 0.25 * s) continue;
        const ask = to => solve(page, out, L, to, { bars: [...bars.map(b => (b === bar ? to : b)), ...others], rules, quant, softSeen, dark, loose, worn, fonts, trace: opts.trace });
        let got = ask(bar);
        // Black that was taken for a letter's stem and that no letter explains is a step of the bar.
        if (bar.step && (!got || got.rough)) { const again = ask(bar.step); if (again && !again.rough) got = again; }
        asked++;
        const next = merge(L, bar.blank ? doubtedAt(L, bar, got ?? []) : got ?? []);
        if (next !== L) { added += next.glyphs.filter(g => g.under).length - L.glyphs.filter(g => g.under).length; out[n] = next; }
      }
    }
    // A row found anew whose letters are all bare strokes is none: a barcode was read as `I I I`
    given.forEach((L, i) => { if (!L.set && out[i].set && out[i].glyphs.every(g => /[Il|!1i]/.test(g.ch))) out[i] = L; });
    const ACC = Engine.acceptor(page, quant);
    return { lines: opts.apart ? out.map((L, i) => apart(L, given[i], [...bars, ...others], seen, ACC)) : out, added, bars: asked };
  }

  /** White on white: the reader saw no bar. What it reads of a letter there stands only if the solver names it too. */
  function doubtedAt(L, bar, got) {
    const has = g => got.some(n => n.of === g || (!n.of && n.ch === g.ch && !n.unproven && Math.abs(n.pen - g.pen) < 0.5));
    return got.concat(L.glyphs.filter(g => !g.unproven && !has(g)).filter(g => { const r = recordOf(L, g); return r && touched(bar, r, g.pen, L.baseline, 1); }).map(of => ({ of, unproven: true })));
  }

  /**
   * Rows that stayed unread as a whole beside a bar. The reader finds a line by the
   * first letters of its longest word. If a bar cuts those, it finds no line. Look
   * at the letters between the bars instead, in the fonts of the certified lines at
   * every baseline. Three letters find the line, or a single one on a baseline that
   * lies as far from the next line as other lines do from theirs. Then the line is
   * read as the reader reads it, but for the letters under a bar, which readCuts asks
   * for. It gets no certificate: the page's ink is not counted again.
   */
  function findLost(page, lines, objects, bars, quant) {
    const sure = lines.filter(L => L.set && L.clean), rows = lines.filter(L => !L.set && L.fails.length && bars.some(b => b.y0 < L.bot && b.y1 > L.top));
    if (!sure.length || !rows.length) return lines;
    const { gray, w: W, h: H } = page, { mask } = page._det, taken = new Uint8Array(W * H), out = lines.slice();
    const take = L => { for (const g of L.glyphs) { const r = recordOf(L, g); if (r) for (let k = 0; k < r.inkC.length; k++) { const x = Math.floor(g.pen) + r.dx + r.inkC[k], y = L.baseline + r.dy + r.inkR[k]; if (x >= 0 && x < W && y >= 0 && y < H) taken[y * W + x] = 1; } } };
    for (const L of lines) if (L.set && L.baseline != null) take(L);
    // Pooled fonts first, and the phases the certified lines have
    const sets = [...new Set(sure.map(L => L.set))].sort((a, b) => (b.parts?.length ?? 1) - (a.parts?.length ?? 1)), times = phy => sure.filter(L => L.phy === phy).length;
    const ways = sets.flatMap(set => [...set.byPhy.keys()].map(phy => ({ set, phy }))).sort((a, b) => times(b.phy) - times(a.phy));
    const halos = objects.filter(o => o.type === 'box').map(o => [o.x0 - 2, o.x1 + 2, o.y0 - 3, o.y1 + 3]);
    const rules = objects.filter(o => o.type === 'rule' && o.name !== 'underlined blank' && !bars.some(b => b.parts.includes(o)));
    const ys = [...new Set(lines.filter(L => L.set && L.baseline != null).map(L => L.baseline))].sort((a, b) => a - b), pitch = new Map(); ys.forEach((y, i) => { if (i) pitch.set(y - ys[i - 1], (pitch.get(y - ys[i - 1]) ?? 0) + 1); });
    const inStep = yb => { const a = ys.findLast(y => y < yb), b = ys.find(y => y > yb); return pitch.get(yb - a) >= 2 || pitch.get(b - yb) >= 2; };
    for (const row of rows) {
      const { top, bot } = row, near = bars.filter(b => b.y0 < bot && b.y1 > top).sort((a, b) => a.x0 - b.x0), ink = new Uint8Array(W);
      for (let y = top; y < bot; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (gray[i] < 255 && !mask[i] && !taken[i]) ink[x] = 1; }
      const x0 = ink.indexOf(1), x1 = ink.lastIndexOf(1) + 1; if (x0 < 0) continue;
      // What the bars leave free, from blank column to blank column if there is one
      const free = []; let from = x0;
      for (const b of [...near, { x0: W, x1: W }]) {
        let a = from, z = Math.min(x1, b.x0);
        if (a > x0) while (a < z && ink[a]) a++;
        while (a < z && !ink[a]) a++;
        if (z < x1) while (z > a && ink[z]) z--;
        if (z <= a) [a, z] = [from, Math.min(x1, b.x0)];                      // no blank column: the letters touch the bar
        if (z > a) free.push([Math.max(0, a - 2), Math.min(W, z + (z < x1 ? 1 : 4), a + 160)]);
        from = Math.max(from, b.x1);
      }
      let best = null;
      const floods = free.map(() => new Map());
      for (const { set, phy } of ways) for (let yb = Math.min(H, bot + set.maxAsc); yb > top; yb--) {
        let n = 0, score = 0;
        free.forEach(([a, z], i) => { const s = Engine.scanLine(page, mask, set, phy, yb, a, z, 4, 2, 0, quant, null, top, taken, null, { rules, floodCache: floods[i] }); n += s.glyphs.length; score += s.glyphs.reduce((t, g) => t + g.exact, 0) - 20 * s.fails.length; });
        if (score > (best?.score ?? 0)) best = { set, phy, yb, score, n };
      }
      if (!best || !(inStep(best.yb) || (best.n >= 3 && best.score >= 12 * best.n))) continue;
      const { set, phy, yb } = best, under = x => near.some(b => x >= b.x0 && x < b.x1);
      let xl = Math.max(0, x0 - 2), xr = Math.min(W, x1 + 3); for (let n = 0; n < 24 && xr < W && under(xr); n++) xr++; for (let n = 0; n < 24 && xl > 0 && under(xl - 1); n++) xl--;
      const L = Engine.scanLine(page, mask, set, phy, yb, xl, xr, Infinity, Infinity, 0, quant, halos, top, taken, null, { rules, floodCache: new Map() }); if (!L.glyphs.length) continue;
      const votes = new Map(); for (const g of L.glyphs) votes.set(g.src ?? set.name, (votes.get(g.src ?? set.name) ?? 0) + 1);
      const font = [...votes].sort((a, b) => b[1] - a[1])[0][0], like = lines.find(M => M.set && M.font === font) ?? lines.find(M => M.set === set);
      const found = Object.assign(L, { top, bot, baseline: yb, phy, set, font, tol: 0, quant: !!quant, union: !!set.parts, spaceAdv: like.spaceAdv, objects: row.objects, boxes: row.boxes, clean: false });
      // A bar can reach further than the objects it was found as. Two kinds of letters need their own proof: on a page of few
      // grays all of them, a dot is found in many a letter there, and one that left ink unexplained (`pending`). The page is
      // not counted again here, and the stem of an `É` in a font nobody has was read twice, as an `í` and an `i`.
      const hid = (b, r, pen) => r.inkC.some((c, k) => b.shape.state[cellOf(b, Math.floor(pen) + r.dx + c, yb + r.dy + r.inkR[k])] === HIDDEN), ACC = Engine.acceptor(page, quant);
      const line = without(found, (r, g) => near.some(b => hiddenOf(b.parts, r, g.pen, yb) || hid(b, r, g.pen))); line.glyphs = line.glyphs.map(g => (g.unproven || !(quant || g.pending) || openPixels(page, ACC, line, g, bars, quant) ? g : { ...g, unproven: true }));
      out[out.indexOf(row)] = line; take(line);
    }
    return out;
  }

  function solve(page, lines, L, bar, o) {
    const no = why => { o.trace?.({ why, L, bar }); return null; };
    const { gray, w: W, h: H } = page, { set, phy, baseline } = L, ACC = Engine.acceptor(page, o.quant), tol = L.tol || 0;      // a line read at a tolerance has bytes that far off here too
    const used = new Set(L.glyphs.map(g => g.src)), recs = (set.byPhy.get(phy) ?? []).filter(r => !r.src || o.fonts.has(r.src) || used.has(r.src));
    if (!recs.length) return no('no font');
    const Y0 = Math.max(0, baseline - set.maxAsc), Y1 = Math.min(H, baseline + set.maxDesc);
    // Beside a bar the reader forgives ink it cannot explain and may take the open half of an
    // `h` for an `i`. A letter with such ink in its columns, or darker than its own, is no sure one.
    const inked = new Map(), beside = g => g.pen + g.adv > bar.x0 - s && g.pen < bar.x1 + s, s = set.sizePx, { mask } = page._det;
    for (const M of lines) if (M.set && M.baseline != null && Math.abs(M.baseline - baseline) < 3 * s) for (const g of M.glyphs) if (g.pen > bar.x0 - 3 * s && g.pen < bar.x1 + 2 * s) { const r = recordOf(M, g); if (r) for (let k = 0; k < r.inkC.length; k++) { const p = (M.baseline + r.dy + r.inkR[k]) * W + Math.floor(g.pen) + r.dx + r.inkC[k]; inked.set(p, (inked.get(p) ?? 0) + 1); } }
    const seen = (x, y) => !(mask[y * W + x] && !near(bar, x, y)) && !barred(o.bars, x, y);
    const open = (x, y) => { const p = y * W + x; return x >= 0 && x < W && !ACC.ok(p, 255, 0) && !inked.has(p) && seen(x, y); };
    const proofs = new Map(), proves = g => { if (!proofs.has(g)) proofs.set(g, !!openPixels(page, ACC, L, g, o.bars, o.quant)); return proofs.get(g); };
    const half = ({ g, r }) => {
      if (!beside(g) || proves(g)) return false; const gx = Math.floor(g.pen) + r.dx, x0 = gx + r.inkLeft, x1 = gx + inkLast(r); let n = 0;
      for (let k = 0; k < r.inkC.length; k++) { const x = gx + r.inkC[k], y = baseline + r.dy + r.inkR[k], p = y * W + x; if (inked.get(p) === 1 && !ACC.ok(p, r.inkB[k], Math.max(1, L.tol || 0)) && seen(x, y) && ++n >= 2) return true; }
      for (let y = Y0; y < Y1; y++) for (let x = x0; x <= x1; x++) if (open(x, y)) { let a = x, b = x; while (open(a - 1, y)) a--; while (open(b + 1, y)) b++; if (b - a < Math.max(8, 1.5 * (x1 - x0)) && ++n >= 2) return true; }      // a longer line is a rule
      return false;
    };
    const wholly = [...L.glyphs].sort((a, b) => a.pen - b.pen).map(g => ({ g, r: recordOf(L, g) })).filter(({ g, r }) => r && !g.unproven && g.clip == null), halves = wholly.filter(half);
    const sureAt = rim => wholly.filter(q => !halves.includes(q) && !touched(bar, q.r, q.g.pen, baseline, rim));
    const before = list => list.filter(({ g }) => g.pen + g.adv / 2 < bar.x0).at(-1) ?? null, after = list => list.find(({ g }) => g.pen + g.adv / 2 > bar.x1) ?? null;
    let sure = sureAt(1), A = before(sure), C = after(sure);
    if (!A && !C) { sure = sureAt(0); A = before(sure); C = after(sure); }         // a letter that only touches the bar, if there is no other
    const end = q => Math.floor(q.g.pen) + q.r.dx + inkLast(q.r) + 1, start = q => Math.floor(q.g.pen) + q.r.dx + q.r.inkLeft;
    const from = A ? A.g.pen + A.g.adv - Math.max(2.5, 0.129 * set.sizePx + 0.25) : Math.max(0, bar.x0 - REACH), to = C ? C.g.pen : Math.min(W, bar.x1 + REACH);
    if (to - from > WIDEST) { no('too wide'); return doubtedAt(L, bar, []); }
    const X0 = Math.max(0, Math.floor(from) - 6), X1 = Math.min(W, Math.ceil(to) + 8);
    const { state, own, w, blind } = cellsOf(bar, o.bars.filter(b => b !== bar), X0, X1, Y0, Y1, o.softSeen && !set.linear);
    const at = (x, y) => (y - Y0) * w + x - X0;
    // Ink of the letters on both sides, of other lines and of other bars proves nothing here.
    const beyond = new Set(), foreign = (r, pen, base) => { const gx = Math.floor(pen) + r.dx, gy = base + r.dy; if (gx >= X1 || gx + r.w <= X0) return; for (let k = 0; k < r.inkC.length; k++) { const x = gx + r.inkC[k], y = gy + r.inkR[k]; if (y < Y0 || y >= Y1) beyond.add(y * W + x); else if (x >= X0 && x < X1 && state[at(x, y)] !== HIDDEN) state[at(x, y)] = FOREIGN; } };
    for (const q of sure) if ((A && q.g.pen <= A.g.pen) || (C && q.g.pen >= C.g.pen)) foreign(q.r, q.g.pen, baseline);
    for (const M of lines) if (M !== L && M.set && M.baseline != null && Math.abs(M.baseline - baseline) < 3 * set.sizePx) for (const g of M.glyphs) { if (g.pen > X1 + 8 || g.pen < X0 - 3 * set.sizePx) continue; const r = recordOf(M, g); if (r) foreign(r, g.pen, M.baseline); }
    for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) { const i = at(x, y), m = mask[y * W + x]; if (!state[i] && m && gray[y * W + x] < 255 && !near(bar, x, y)) state[i] = FOREIGN; }
    for (const q of o.rules) for (let y = Math.max(Y0, q.y0); y < Math.min(Y1, q.y1); y++) for (let x = Math.max(X0, q.x0); x < Math.min(X1, q.x1); x++) { const i = at(x, y); state[i] = state[i] === SOFT || state[i] === HIDDEN ? HIDDEN : FOREIGN; }
    const { tone } = bar.shape;
    // Under a soft edge a byte is rounded by the bar, and on a page with a palette
    // before and after it. `span` gives the lightest and darkest byte that can show.
    // A byte half way between two of the palette may have gone to either.
    const qu = o.quant, light = v => (qu ? (qu[v] < v && 2 * v - qu[v] < 256 && qu[2 * v - qu[v]] === 2 * v - qu[v] ? 2 * v - qu[v] : qu[v]) : v), spans = new Map(), kOf = new Map(), lite = qu ? Uint8Array.from(SAME, light) : SAME;
    const exactly = (p, v) => ACC.ok(p, v, tol) || (lite !== SAME && !page.converted?.[p] && Math.abs(lite[v] - gray[p]) <= tol);
    // The step to a palette can move a pixel of coloured text by a level (LAWS §4). The reader
    // proves that by drawing the line anew. A letter may have such pixels here, but they do not
    // speak for it (tells).
    const moved = qu && page.converted ? page.converted : null, fitsOpen = (p, v) => exactly(p, v) || (!!moved?.[p] && ACC.ok(p, v, tol + 1));
    const ksOf = ev => { let r = kOf.get(ev); if (!r) { r = [Math.floor(256 * Math.max(0, ev - tone) / (256 - tone)), Math.ceil(256 * Math.max(0, ev + 1 - tone) / (256 - tone))]; const ks = []; for (let k = 0; k <= 256; k++) { const v = under(255, k, tone); if ((qu ? qu[v] : v) === ev || light(v) === ev) ks.push(k); } if (ks.length) r = [ks[0], ks.at(-1)]; kOf.set(ev, r); } return r; };
    const span = (ev, gb) => {
      const key = ev << 8 | gb; let v = spans.get(key); if (v) return v;
      const ks = ksOf(ev); let a = gb, b = gb; if (qu) { while (a > 0 && qu[a - 1] === qu[gb]) a--; while (b < 255 && qu[b + 1] === qu[gb]) b++; }
      const lo = under(a, ks[0], tone), hi = under(b, ks[1], tone);
      spans.set(key, v = [Math.min(lo, qu ? qu[lo] : lo) - 1 - tol, Math.max(hi, light(hi)) + 1 + tol]); return v;      // a bar drawn after the page was saved keeps the byte it gets
    }, fitsSoft = (i, p, gb) => { const [lo, hi] = span(own[i], gb); return gray[p] >= lo && gray[p] <= hi; };
    // Open ink to be explained, left to right by columns
    const need = new Uint8Array(state.length); let any = 0;
    const lo = A || !X0 ? 0 : X0 + set.sizePx, hi = C || X1 === W ? X1 : X1 - set.sizePx;
    for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
      const i = at(x, y), p = y * W + x; if (state[i] === HIDDEN || state[i] === FOREIGN || x < lo || x >= hi) continue;
      if (state[i] === SOFT ? gray[p] < o.dark[own[i]] - tol : !exactly(p, 255)) { need[i] = 1; any++; }
    }
    if (!any) return no('no open ink');

    // 1. glyphs that fit
    const law = spacingOf(L, recs, (bar.x0 + bar.x1) / 2), nodes = [], first = Math.ceil(from * 4) / 4;
    const reach = new Int32Array(w + 1), sumUp = () => { for (let c = 0; c < w; c++) { let n = 0; for (let k = c; k < need.length; k += w) n += need[k]; reach[c + 1] = reach[c] + n; } };
    const inkIn = (a, b) => { a = Math.max(0, a - X0); b = Math.min(w, b - X0); return b > a ? reach[b] - reach[a] : 0; };          // open ink in columns a … b−1
    sumUp();
    // The window once more in rows of STRIDE cells, with the lightest and darkest byte each
    // cell takes: a glyph's cells are then fixed steps, and a wrong place shows after a few.
    const cells = new Uint8Array(STRIDE * (Y1 - Y0)), least = new Float32Array(cells.length), most = new Float32Array(cells.length), conv = page.converted && page.bandLo && page.bandHi ? page.converted : null, slip = moved ? 1 : 0;
    let above = 0, below = 0;
    for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
      const i = at(x, y), j = (y - Y0) * STRIDE + x - X0, p = y * W + x, s = state[i];
      if (s === HIDDEN) { cells[j] = HIDDEN; if (y < baseline - 0.33 * set.sizePx) above++; else below++; } else if (s === SOFT) cells[j] = SOFT;
      else { const c = conv && conv[p]; cells[j] = s === FOREIGN ? FOREIGN : c ? BAND : OPEN; least[j] = (s === FOREIGN && (c || blind[i]) ? 0 : c ? page.bandLo[p] - slip : gray[p]) - tol; most[j] = (c ? page.bandHi[p] + slip : gray[p]) + tol; }
    }
    const back = above > below, share = qu ?? SAME;                        // begin where the bar is not
    fill: for (const r of recs) {
      const { step: steps, n: size, ink, c: col, r: row } = cellsIn(r), gy = baseline + r.dy; if (gy < Y0 || gy + r.h > Y1) continue;
      for (let pi = Math.max(Math.ceil(first - r.phx), X0 - r.dx), stop = Math.min(to - 0.5 - r.phx, X1 - r.w - r.dx); pi <= stop; pi++) {
        const pen = pi + r.phx, gx = pi + r.dx; if (reach[gx + r.w - X0] === reach[gx - X0] || (law.grid && !law.grid(pen))) continue;
        const base = (gy - Y0) * STRIDE + gx - X0; let open = 0, soft = 0, wait = 0, hid = 0, n = 0;
        for (; n < size; n++) {
          const k = back ? size - 1 - n : n, j = base + steps[k], s = cells[j]; if (s === HIDDEN) { hid++; continue; }
          if (s === SOFT) { const x = gx + col[k], y = gy + row[k], i = at(x, y), v = gray[y * W + x], [lo, hi] = span(own[i], ink[k]); if (v > hi) break; if (v < lo) wait++; else if (need[i]) soft++; continue; }
          const v = ink[k]; if ((s === BAND ? v : lite[v]) < least[j]) break;
          if (s !== FOREIGN) { if ((s === BAND ? v : share[v]) <= most[j]) open++; else wait++; }
        }
        if (n < size || !(open + soft) || wait > Math.max(2, 0.35 * (open + soft + wait))) continue;
        nodes.push({ r, pen, gx, gy, open, soft, wait, hid, x0: gx + r.inkLeft, x1: gx + inkLast(r) + 1, end: pen + r.adv, typed: typedChar(r.ch) });
        if (nodes.length > MOST) break fill;
      }
    }
    nodes.sort((a, b) => a.pen - b.pen || a.x0 - b.x0);

    // 2. chains
    const follows = (endA, penB) => penB - endA >= -law.closest;
    const inkAt = (nd, x, y) => { const c = x - nd.gx, r = y - nd.gy; return c >= 0 && r >= 0 && c < nd.r.w && r < nd.r.h ? nd.r.bytes[r * nd.r.w + c] : 255; };
    const alphaAt = (nd, x, y) => { const c = x - nd.gx, r = y - nd.gy; return c >= 0 && r >= 0 && c < nd.r.w && r < nd.r.h ? nd.r.alpha[r * nd.r.w + c] : 0; };
    // Do these glyphs together give every open byte of columns a … b−1?
    const lin = set.linear, given = (a, b, list) => !missing(a, b, list, 1), missing = (a, b, list, most = Infinity) => {
      let off = 0;
      for (let x = Math.max(a, X0); x < Math.min(b, X1); x++) for (let y = Y0; y < Y1; y++) {
        const i = at(x, y), p = y * W + x; if (state[i] === HIDDEN || state[i] === FOREIGN) continue;
        const on = list.filter(nd => nd && inkAt(nd, x, y) < 255);
        if (off >= most) return off;
        if (!on.length) { if (need[i]) off++; continue; }
        if (on.length === 1) { const gb = inkAt(on[0], x, y); if (!(state[i] === SOFT ? fitsSoft(i, p, gb) : fitsOpen(p, gb))) off++; continue; }
        if (lin || on.some(nd => nd.r.lin)) continue;
        let v = 255; for (const nd of on) { const e = alphaAt(nd, x, y); v = (v * (256 - e - (e >> 7))) >> 8; }
        if (!(state[i] === SOFT ? fitsSoft(i, p, v) : fitsOpen(p, v))) off++;
      }
      return off;
    };
    const colsFrom = A ? end(A) - 3 : X0, colsTo = C ? start(C) + 3 : X1;
    const answer = use => {
      const N = nodes.filter(use); if (!N.length) return null;
      const links = [], into = N.map(() => []), outOf = N.map(() => []);
      for (let a = 0; a < N.length; a++) for (let b = a + 1; b < N.length; b++) {
        const p = N[a], q = N[b]; if (q.pen <= p.pen + 0.5 || !follows(p.end, q.pen)) continue;
        // ink between the two that neither has, and that nothing before could have, breaks the link
        if (inkIn(p.x1 + 2, q.x0)) { if (inkIn(p.x1 + 2, q.x0 - 12)) break; continue; }
        if (links.push([a, b]) > MOST_LINKS) return null; into[b].push(links.length - 1); outOf[a].push(links.length - 1);
      }
      const opens = N.map(q => (!A || follows(A.g.pen + A.g.adv, q.pen)) && !inkIn(colsFrom, q.x0));
      const ends = N.map(q => (!C || follows(q.end, C.g.pen)) && !inkIn(q.x1, colsTo));
      // A state is a link: the ink from the left letter's first column to the right one's is judged with the letter before.
      const fw = new Uint8Array(links.length), bw = new Uint8Array(links.length), byLeft = links.map((_, i) => i).sort((i, j) => links[i][1] - links[j][1] || links[i][0] - links[j][0]);
      const memo = new Map(), judged = (p, l) => { const key = (p + 1) * MOST_LINKS + l; let v = memo.get(key); if (v === undefined) { const [a, b] = links[l]; memo.set(key, v = given(N[a].x0, N[b].x0, [p < 0 ? null : N[p], N[a], N[b]])); } return v; };
      for (const l of byLeft) { const [a] = links[l]; if ((opens[a] && judged(-1, l)) || into[a].some(i => fw[i] && judged(links[i][0], l))) fw[l] = 1; }
      const tail = (p, a) => given(N[a].x0, N[a].x1, [p < 0 ? null : N[p], N[a]]);
      const live = new Uint8Array(N.length);
      N.forEach((_, a) => { if (opens[a] && ends[a] && tail(-1, a)) live[a] = 1; });
      for (const l of byLeft.slice().reverse()) if (fw[l]) { const [a, b] = links[l]; if ((ends[b] && tail(a, b)) || outOf[b].some(j => bw[j] && judged(a, j))) bw[l] = 1; }
      for (let l = 0; l < links.length; l++) if (fw[l] && bw[l]) { live[links[l][0]] = 1; live[links[l][1]] = 1; }
      return N.filter((_, a) => live[a]);
    };
    // Where no chain gives every byte, one spot is not what it should be: a letter of
    // another font, a speck, a bar drawn otherwise. Take the chains that leave the
    // least ink unexplained, and those hardly worse. A gap no letter makes costs GAP.
    const leastOff = use => {
      const N = nodes.filter(q => use(q) && q.open + q.soft >= 3); if (!N.length || N.length > 160) return null;
      const links = [], into = N.map(() => []), outOf = N.map(() => []);
      for (let a = 0; a < N.length; a++) for (let b = a + 1; b < N.length; b++) {
        const p = N[a], q = N[b]; if (q.pen <= p.pen + 0.5 || q.pen < p.end - Math.max(2.6, law.closest)) continue;
        links.push([a, b, follows(p.end, q.pen) ? 0 : GAP]); into[b].push(links.length - 1); outOf[a].push(links.length - 1);
      }
      const opens = N.map(q => (!A || follows(A.g.pen + A.g.adv, q.pen) ? 0 : GAP) + inkIn(colsFrom, q.x0));
      // What stays unexplained from the first column of `a` to column x, after `p`: past the last column of both it is all open ink
      const memo = new Map(), upTo = (p, a, x) => { const m = Math.max(N[a].x1, p < 0 ? 0 : N[p].x1), e = Math.min(x, m), key = ((p + 1) * (N.length + 1) + a) * 4096 + Math.max(0, e - X0); let v = memo.get(key); if (v === undefined) memo.set(key, v = missing(N[a].x0, e, [p < 0 ? null : N[p], N[a]])); return v + inkIn(m, x); };
      const cost = (p, l) => links[l][2] + upTo(p, links[l][0], N[links[l][1]].x0), tail = (p, a) => upTo(p, a, colsTo) + (!C || follows(N[a].end, C.g.pen) ? 0 : GAP);
      const order = links.map((_, i) => i).sort((i, j) => links[i][1] - links[j][1] || links[i][0] - links[j][0]), fw = new Float64Array(links.length).fill(Infinity), bw = new Float64Array(links.length).fill(Infinity);
      for (const l of order) { const [a] = links[l]; fw[l] = opens[a] + cost(-1, l); for (const i of into[a]) if (fw[i] < fw[l]) fw[l] = Math.min(fw[l], fw[i] + cost(links[i][0], l)); }
      for (const l of order.slice().reverse()) { const [a, b] = links[l]; bw[l] = tail(a, b); for (const j of outOf[b]) if (bw[j] < bw[l]) bw[l] = Math.min(bw[l], bw[j] + cost(a, j)); }
      const own = N.map((_, a) => opens[a] + tail(-1, a)); let least = Math.min(...own); for (let l = 0; l < links.length; l++) least = Math.min(least, fw[l] + bw[l]);
      if (least > 0.5 * any) return null;
      const live = new Set(N.filter((_, a) => own[a] <= least + SLACK)); for (let l = 0; l < links.length; l++) if (fw[l] + bw[l] <= least + SLACK) { live.add(N[links[l][0]]); live.add(N[links[l][1]]); }
      return [...live];
    };
    const claims = live => {
      const by = new Map();
      for (const nd of live) for (let k = 0; k < nd.r.inkC.length; k++) { const i = at(nd.gx + nd.r.inkC[k], nd.gy + nd.r.inkR[k]); if (need[i]) { if (!by.has(i)) by.set(i, new Set()); by.get(i).add(nd); } }
      const got = new Map();
      for (const ndSet of by.values()) {
        const chs = new Set([...ndSet].map(nd => nd.r.ch)); if (chs.size > 1) continue;
        const list = [...ndSet], pens = list.map(nd => nd.pen); if (Math.max(...pens) - Math.min(...pens) > 0.6) continue;
        for (const nd of list) got.set(nd, (got.get(nd) ?? 0) + 1);
      }
      // one node a place: the one with the most open pixels of its own
      const best = []; for (const [nd] of [...got].sort((a, b) => b[1] - a[1] || (b[0].open + b[0].soft) - (a[0].open + a[0].soft))) if (!best.some(q => Math.abs(q.pen - nd.pen) < 0.6 * Math.min(q.r.adv, nd.r.adv))) best.push(nd);
      return best;
    };
    // The hidden text may be of a font this line has not. A few pixels of it can look like
    // one letter by chance, and how many is no measure: every row of a stem is the same.
    // Count the pixels that differ from the one above and from the one before, in the grays the page has.
    const tells = nd => {
      let n = 0; const { r } = nd;
      for (let k = 0; k < r.inkC.length; k++) {
        const c = r.inkC[k], y = r.inkR[k], x = nd.gx + c, row = nd.gy + y; if (x < X0 || x >= X1 || row < Y0 || row >= Y1) continue;
        const i = at(x, row), v = r.inkB[k], p = row * W + x;
        if (state[i] === HIDDEN || state[i] === FOREIGN || !(state[i] === SOFT ? fitsSoft(i, p, v) : exactly(p, v))) continue;
        const dim = state[i] === SOFT ? (own[i] - tone) / (255 - tone) : 1, open = j => state[j] !== HIDDEN && state[j] !== FOREIGN;
        const up = y && row > Y0 && open(i - w) ? r.bytes[(y - 1) * r.w + c] : 255, before = c && x > X0 && open(i - 1) ? r.bytes[y * r.w + c - 1] : 255;
        if (dim * Math.abs(share[v] - share[up]) > TELL + 2 * tol && dim * Math.abs(share[v] - share[before]) > TELL + 2 * tol) n += state[i] === SOFT ? 0.5 : 1;
      }
      return n;
    };
    // Ink over or under a letter that no letter explains may be its accent, also where the
    // font has none and its rows end lower. A line along the row is a rule.
    const stray = new Uint8Array(need.length), loose = (x, y) => {
      if (y >= Y0 && y < Y1) return need[at(x, y)] || stray[at(x, y)];
      const p = y * W + x; return !exactly(p, 255) && !mask[p] && !beyond.has(p) && !o.bars.some(q => x >= q.x0 - 2 && x <= q.x1 + 1 && y >= q.y0 - 2 && y <= q.y1 + 1);
    };
    const bare = nd => {
      let n = 0; const from = Math.max(X0, Math.min(nd.x0, Math.floor(nd.pen))), to = Math.min(X1, Math.max(nd.x1, Math.ceil(nd.end))), wide = Math.max(8, 1.5 * (to - from)), top = nd.gy + nd.r.inkR.reduce((a, b) => Math.min(a, b), 99), foot = nd.gy + nd.r.inkR.reduce((a, b) => Math.max(a, b), 0), tall = Math.round(0.19 * set.sizePx) + 1;      // a mark over an `h` or under a `y` stands farther out than a line's letters reach
      const known = [nd, ...all.filter(q => Math.abs(q.pen - nd.pen) >= 0.6 * Math.min(q.r.adv, nd.r.adv))];       // not what a rival at its place would explain
      for (let y = Math.max(0, Math.min(Y0, baseline - Math.ceil(0.95 * set.sizePx), top - tall)); y < Math.min(H, Math.max(Y1, baseline + Math.ceil(0.3 * set.sizePx), foot + tall + 1)); y++) for (let x = from; x < to; x++) {
        if (!loose(x, y) || known.some(q => inkAt(q, x, y) < 255)) continue;
        let a = x, b = x; while (a > X0 && loose(a - 1, y)) a--; while (b < X1 - 1 && loose(b + 1, y)) b++;
        if (b - a + 1 < wide && ++n >= 2) return false;
      }
      return true;
    };
    // Ink nobody explains that touches a letter's own, and is more than a speck: the letter is the smaller part of another one (`l` in `b`).
    const torn = nd => {
      const { r } = nd, over = Math.max(Y0, baseline - 0.8 * set.sizePx), odd = (x, y) => x >= X0 && x < X1 && y >= over && y < Math.min(Y1, baseline) && stray[at(x, y)] && !all.some(q => inkAt(q, x, y) < 255), round = (x, y, f) => { for (let b = y - 1; b <= y + 1; b++) for (let a = x - 1; a <= x + 1; a++) if ((a !== x || b !== y) && f(a, b)) return true; return false; };
      for (let k = 0; k < r.inkC.length; k++) if (round(nd.gx + r.inkC[k], nd.gy + r.inkR[k], (x, y) => odd(x, y) && round(x, y, odd))) return true;
      return false;
    };
    // No neighbour vouches for a letter: a font can change after a sign, or inside a word.
    const shown = nd => tells(nd) >= proofOf(nd.r.src ?? set.name);
    // A byte can be off by a level, by the palette step or a page saved again. Then the right
    // letter does not fit, and a wrong one may be all that is left. So ask for each letter
    // whether another one fits as much ink, but for a few bytes that are nearly right. On a
    // page without a palette whose lines are read byte for byte the question is idle.
    const steps = qu ? [...new Set(qu)].sort((a, b) => a - b) : null, nexts = new Map(), next = v => { let r = nexts.get(v); if (!r) { const k = steps.indexOf(qu[v]); nexts.set(v, r = [steps[Math.max(0, k - 1)], steps[Math.min(steps.length - 1, k + 1)]]); } return r; };
    // 0: nearly right, 1: darker than the glyph, 9: too light for it
    const slipOf = (i, p, v) => {
      const soft = state[i] === SOFT; if (!soft && conv?.[p]) return v < page.bandLo[p] - SLIP ? 9 : v > page.bandHi[p] + SLIP ? 1 : 0;
      const [lo, hi] = soft ? span(own[i], v) : qu ? next(v) : [v - tol, v + tol], more = soft || !qu ? SLIP : 0; return gray[p] > hi + more ? 9 : gray[p] < lo - more ? 1 : 0;
    };
    const nearly = q => {
      if (!qu && !tol && !o.loose) return '';
      let mine = 0; for (let k = 0; k < q.r.inkC.length; k++) { const x = q.gx + q.r.inkC[k], y = q.gy + q.r.inkR[k]; if (x >= X0 && x < X1 && y >= Y0 && y < Y1 && need[at(x, y)]) mine++; }
      const found = new Set();
      for (const r of recs) {
        if (r.ch === q.r.ch || found.has(r.ch) || !typedChar(r.ch)) continue;
        for (let pi = Math.ceil(q.pen - 0.5 - r.phx); pi + r.phx <= q.pen + 0.5; pi++) {
          const gx = pi + r.dx, gy = baseline + r.dy; if (gx < X0 || gx + r.w > X1 || gy < Y0 || gy + r.h > Y1) continue;
          let n = 0, off = 0, wait = 0, ink = 0, k = 0;
          for (; k < r.inkC.length; k++) {
            const x = gx + r.inkC[k], y = gy + r.inkR[k], i = at(x, y), p = y * W + x, v = r.inkB[k]; if (state[i] === HIDDEN) continue;
            const ok = state[i] === SOFT ? fitsSoft(i, p, v) : fitsOpen(p, v), how = ok ? 0 : slipOf(i, p, v); if (how === 9) break;
            if (state[i] === FOREIGN) continue; n++; if (need[i]) ink++; if (how) wait++; else if (!ok) off++;
          }
          if (k === r.inkC.length && off && off <= Math.max(1, (o.loose ? LOOSE : SLIPS) * n) && wait <= Math.max(2, 0.1 * n) && ink >= mine) { found.add(r.ch); break; }
        }
      }
      return [...found].join('');
    };
    // Most sets have no accented letters, so no rival tells that an accent may lie under the
    // bar. Three rows over the letter hold one, over an `i` those of its dot, a cedilla three below.
    const accents = new Set(recs.filter(r => r.ch.normalize('NFD').length > 1).map(r => plain(r.ch) + (r.src ?? ''))), tall = Math.max(2, Math.round(0.19 * set.sizePx));
    const mayHide = ({ r, gx, gy }) => {
      if (!ACCENTED.includes(r.ch) || accents.has(r.ch + (r.src ?? ''))) return false;
      const mid = gx + Math.round((r.inkLeft + inkLast(r)) / 2), hid = (y, x0) => { for (let k = 0; k < tall; k++) for (let x = x0; x < x0 + 3; x++) if (!barred(o.bars, x, y + k)) return false; return true; }, all = y => hid(y, mid - 1) || hid(y, mid - 2);      // a grave accent stands left of the middle
      const top = gy + r.inkR.reduce((a, b) => Math.min(a, b), 99); return all(r.ch === 'i' ? top : top - tall) || ('cC'.includes(r.ch) && all(gy + r.inkR.reduce((a, b) => Math.max(a, b), 0) + 1));
    };
    // Without a chain the distances prove nothing: letter-spaced, the top of a `J` is that of an `I`
    // further right. Another character that has all of a letter's open ink puts it in doubt. So it
    // does where bytes can be off: the chain that is right may be missing for another letter.
    const twin = nd => (rough || o.worn) && nodes.some(q => {
      if (!q.typed || q.r.ch === nd.r.ch || Math.abs(q.pen - nd.pen) > 0.75 * set.sizePx) return false;
      for (let k = 0; k < nd.r.inkC.length; k++) { const x = nd.gx + nd.r.inkC[k], y = nd.gy + nd.r.inkR[k]; if (need[at(x, y)] && inkAt(q, x, y) === 255) return false; }
      return true;
    });
    // The reader names a letter by itself, on three open pixels. It needs what the others need. One outside the stretch is another bar's.
    const between = L.glyphs.filter(g => !g.unproven && (A ? g.pen > A.g.pen : g.pen + g.adv > lo) && (C ? g.pen < C.g.pen : g.pen < hi)), cut = between.map(g => ({ g, r: recordOf(L, g) })).filter(({ g, r }) => r && (g.clip != null || touched(bar, r, g.pen, baseline, 0))).map(({ g, r }) => ({ g, r, pen: g.pen, end: g.pen + g.adv, gx: Math.floor(g.pen) + r.dx, gy: baseline + r.dy, x0: Math.floor(g.pen) + r.dx + r.inkLeft, x1: Math.floor(g.pen) + r.dx + inkLast(r) + 1 }));
    const weakOf = () => halves.filter(({ g }) => between.includes(g)).map(({ g }) => ({ of: g, unproven: true })).concat(cut.map(q => { const also = proves(q.g) && (bare(q) || !ACCENTED.includes(q.r.ch)) ? '' : shown(q) && bare(q) && !twin(q) ? nearly(q) : null; return also === null || also ? { of: q.g, unproven: true, ...(also ? { also } : {}) } : mayHide(q) ? { of: q.g, unproven: true, accent: true } : null; }).filter(Boolean));
    // Where no chain gives every byte, none tells of a rival whose other part lies under the bar: `:` for the
    // `.` that shows of it. There every glyph that fits and has all of a letter's open ink is one. What another
    // letter prints over it only darkens it.
    const rivals = known => between.filter(g => g.pen + g.adv > bar.x0 && g.pen < bar.x1 && !known.some(q => q.of === g)).map(g => {
      const rec = recordOf(L, g), shown = new Set(), also = new Set(); if (!rec) return null;
      for (let k = 0; k < rec.inkC.length; k++) { const x = Math.floor(g.pen) + rec.dx + rec.inkC[k], y = baseline + rec.dy + rec.inkR[k]; if (x >= X0 && x < X1 && y >= Y0 && y < Y1 && need[at(x, y)]) shown.add(y * W + x); }
      const rival = (r, pi) => {
        const gx = pi + r.dx, gy = baseline + r.dy; if (gx < X0 || gx + r.w > X1 || gy < Y0 || gy + r.h > Y1) return false; let hid = 0, wait = 0, has = 0;
        for (let k = 0; k < r.inkC.length; k++) {
          const x = gx + r.inkC[k], y = gy + r.inkR[k], p = y * W + x, i = at(x, y), v = r.inkB[k], soft = state[i] === SOFT; if (shown.has(p)) has++; if (state[i] === HIDDEN) { hid++; continue; }
          if (soft ? fitsSoft(i, p, v) : fitsOpen(p, v)) continue; if (soft ? gray[p] > span(own[i], v)[1] : !ACC.darker(p, v, tol)) return false;
          if ((inked.get(p) ?? 0) <= (shown.has(p) ? 1 : 0) && ++wait > Math.max(2, 0.1 * r.inkC.length)) return false;
        }
        return hid > 0 && has === shown.size;
      };
      if (shown.size) for (const r of recs) if (r.ch !== g.ch && typedChar(r.ch)) for (let pi = Math.ceil(g.pen - 0.5 - r.phx); pi + r.phx <= g.pen + 0.5 && !also.has(r.ch); pi++) if (rival(r, pi)) also.add(r.ch);
      return also.size ? { of: g, unproven: true, also: [...also].slice(0, 8).join('') } : null;
    }).filter(Boolean);
    const alone = why => { no(why); all = cut; rough = true; const weak = weakOf(); return Object.assign([...weak, ...rivals(weak)], { rough: true }); };              // no answer: the reader's letters are judged by themselves
    let all = nodes.length > MOST ? null : answer(() => true), rough = false; if (all === null) return alone(nodes.length > MOST ? 'too many glyphs fit' : nodes.length ? 'too many links' : 'no glyph fits');
    if (!all.length) {
      // Ink no fitting glyph reaches belongs to something else. Above and below the letters that is another line.
      const reached = new Uint8Array(need.length); for (const nd of nodes) for (let k = 0; k < nd.r.inkC.length; k++) reached[at(nd.gx + nd.r.inkC[k], nd.gy + nd.r.inkR[k])] = 1;
      let left = 0; for (let i = 0; i < need.length; i++) if (need[i] && !reached[i]) { const y = Y0 + Math.floor(i / w); need[i] = 0; stray[i] = 1; state[i] = FOREIGN; left++; if (y >= baseline - 0.8 * set.sizePx && y < baseline + 0.25 * set.sizePx) rough = true; }
      if (left) { sumUp(); all = answer(() => true) ?? []; }
    }
    if (!all.length) { if (!A && !C) return alone('no sure letter'); rough = true; all = leastOff(() => true); if (!all) return alone('no chain'); }
    // Something on the stretch is not as it should be. A letter counts if that is elsewhere: with
    // its neighbours it gives every open byte of its own columns and of those beside them.
    const whole = nd => { const by = all.filter(q => q !== nd && q.x1 > nd.x0 - 2 && q.x0 < nd.x1 + 2 && Math.abs(q.pen - nd.pen) >= 0.6 * Math.min(q.r.adv, nd.r.adv)), left = [null, ...by.filter(q => q.pen < nd.pen)], right = [null, ...by.filter(q => q.pen > nd.pen)]; return left.some(p => right.some(q => given(nd.x0 - 1, nd.x1 + 1, [p, nd, q]))); };
    const much = nd => nd.open + nd.soft >= 8 && !nd.wait, strong = nd => !rough || much(nd) || (whole(nd) && (nd.open + nd.soft >= 6 || tells(nd) >= 3)), proven = claims(all).filter(strong), only = nd => nd.typed || proven.includes(nd);
    const typed = !nodes.some(nd => !nd.typed) ? all : rough ? leastOff(only) : answer(only);
    if (o.trace) o.trace({ L, bar, A, C, nodes, rough, live: all, typed, need, state, own, X0, X1, Y0, Y1, any, softSeen: o.softSeen, loose: o.loose,
      off: (i, x, y, gb) => { const p = y * W + x; return state[i] === SOFT ? gray[p] > span(own[i], gb)[1] : !fitsOpen(p, gb) && !ACC.darker(p, gb, tol); } });
    const res = proven.map(nd => ({ nd, sure: true }));
    for (const nd of claims(typed ?? []).filter(strong)) if (!proven.some(q => Math.abs(q.pen - nd.pen) < 0.6 * Math.min(q.r.adv, nd.r.adv))) res.push({ nd, sure: false });
    const enough = nd => shown(nd) && bare(nd) && !torn(nd);
    // the columns in which a letter shows outside the bar and its soft edge, [from, to), as the reader's `tips`.
    // They tell how far the text reaches, and a text is as wide as its letters: what a `j` or an `f` puts
    // into the next one's place does not count.
    const columns = ({ r, gx, gy, pen, end }) => { let a = W, b = 0; for (let k = 0; k < r.inkC.length; k++) { const x = gx + r.inkC[k]; if (!state[at(x, gy + r.inkR[k])] && r.inkB[k] <= 244) { a = Math.min(a, x); b = Math.max(b, x + 1); } } a = Math.max(a, Math.floor(pen)); b = Math.min(b, Math.ceil(end)); return b > a ? [a, b] : null; };
    // how many of its pixels a bar hides, this one or one on the next line whose edge lies close
    const hides = ({ r, gx, gy }) => { let n = 0; for (let k = 0; k < r.inkC.length; k++) { const x = gx + r.inkC[k], y = gy + r.inkR[k]; if (state[at(x, y)] === HIDDEN || o.bars.some(b => b.shape.state[cellOf(b, x, y)] === HIDDEN)) n++; } return n; };
    const weak = weakOf();
    // A letter the reader is sure of can have a rival whose other part lies under the bar: `.` and `:`
    const contested = between.filter(g => !weak.some(q => q.of === g) && !proven.some(q => q.r.ch === g.ch && Math.abs(q.pen - g.pen) < 0.5)).map(g => {
      const at = all.filter(q => Math.abs(q.pen - g.pen) <= 0.5), also = at.filter(q => q.typed && (q.hid || g.clip) && q.r.ch !== g.ch);
      // No chain holds it at all, and none agrees on another letter there (that is for merge)
      if (!at.some(q => q.r.ch === g.ch)) return rough || proven.some(q => Math.abs(q.pen - g.pen) < 0.6 * Math.min(q.r.adv, g.adv)) ? null : { of: g, unproven: true, also: [...new Set(at.map(q => q.r.ch))].slice(0, 8).join('') };
      if (!also.length) { const marks = at.filter(q => (q.hid || g.clip) && q.r.ch !== g.ch && plain(q.r.ch) === plain(g.ch)); return marks.length ? { of: g, unproven: true, accent: true, also: [...new Set(marks.map(q => q.r.ch))].slice(0, 8).join('') } : null; }
      const chs = [...new Set(also.map(q => q.r.ch))], q = !typedChar(g.ch) && chs.length === 1 ? also[0] : null;      // of `î` and `i` the one a keyboard has
      return { of: g, unproven: true, also: q ? g.ch : chs.slice(0, 8).join(''), ...(q ? { ch: q.r.ch, pen: q.pen, adv: q.r.adv, clip: hides(q), visible: q.open, under: true } : {}) };
    }).filter(Boolean);
    for (const q of res) if (q.sure && enough(q.nd)) q.near = nearly(q.nd);
    const news = [...weak, ...contested, ...(rough ? rivals([...weak, ...contested]) : [])].concat(res.map(({ nd, sure, near }) => ({ ch: nd.r.ch, pen: nd.pen, adv: nd.r.adv, exact: nd.open, pending: nd.wait, ...(nd.r.src ? { src: nd.r.src } : {}), clip: hides(nd), visible: nd.open, under: true, shows: columns(nd), rough,
      ...(near ? { also: near } : sure ? {} : { also: [...new Set(all.filter(q => Math.abs(q.pen - nd.pen) <= 0.5 && q.r.ch !== nd.r.ch).map(q => q.r.ch))].slice(0, 8).join('') }), unproven: !sure || !enough(nd) || !!near || mayHide(nd) || twin(nd), ...((!sure || mayHide(nd)) && !near && !twin(nd) && enough(nd) ? { accent: true } : {}), x0: nd.x0, x1: nd.x1 })));
    // A letter can be in doubt and its place not: whatever stands there in any chain starts with the same pen. A `d`
    // whose stem is all that shows of it starts elsewhere than the `l` it looks like.
    if (!rough) for (const n of news) if (n.unproven) { const g = n.pen == null ? n.of : n, at = all.filter(q => Math.abs(q.pen - g.pen) <= 0.5 || clash({ pen: q.pen, adv: q.r.adv }, g)); if (at.length && at.every(q => Math.abs(q.pen - g.pen) < 0.01)) n.stands = true; }
    return Object.assign(news, { rough });
  }

  // Do two letters stand in one place?
  const clash = (a, b) => Math.min(a.pen + a.adv, b.pen + b.adv) - Math.max(a.pen, b.pen) > 0.5 * Math.min(a.adv, b.adv);
  /** Does one of the bars or its edge cover the cell? */
  const barred = (bars, x, y) => bars.some(({ shape: m }) => x >= m.X && y >= m.Y && x < m.X + m.w && y < m.Y + m.h && m.state[(y - m.Y) * m.w + x - m.X]);
  // Dark cells within the mask's margin of the bar are open page here.
  const near = (bar, x, y) => x >= bar.x0 - 8 && x < bar.x1 + 8 && y >= bar.y0 - 8 && y < bar.y1 + 8;

  /**
   * New letters beside those the reader has. A letter it left in doubt gives way to one
   * all chains hold. Where both are sure of something different, the open pixels speak
   * against the reader's: the other one stands there, in doubt.
   */
  function merge(L, got) {
    const doubted = new Map(got.filter(n => n.of).map(({ of, ...n }) => [of, n])), glyphs = L.glyphs.map(g => ({ ...g, ...doubted.get(g) })), add = [];
    let changed = doubted.size > 0; got = got.filter(n => !n.of);
    for (const { x0, x1, rough, ...n } of got) {
      const own = glyphs.filter(g => clash(g, n));
      // What every chain holds settles what the reader left in doubt, but for a hidden accent.
      if (own.length && !rough && (!n.unproven || n.accent) && own.every(g => g.unproven && (!n.unproven || g.ch === n.ch))) { for (const g of own) glyphs.splice(glyphs.indexOf(g), 1); add.push(n); changed = true; continue; }
      if (!own.length) { add.push(n); changed = true; continue; }
      const firm = !rough || !n.unproven || n.accent;            // what makes the new letter doubtful does not make the reader's right: no chain holds that one
      if (rough || own.length > 1 || own[0].ch === n.ch) { for (const g of own) if (g.ch !== n.ch && !g.unproven && firm) { g.unproven = true; g.also = n.ch; changed = true; } continue; }
      glyphs.splice(glyphs.indexOf(own[0]), 1); add.push({ ...n, unproven: true, accent: undefined, also: own[0].ch }); changed = true;
    }
    if (!changed) return L;
    const fails = L.fails.filter(c => !got.some(n => c >= n.x0 - 1 && c < n.x1 + 1));
    return { ...L, glyphs: [...glyphs, ...add].sort((a, b) => a.pen - b.pen), fails };
  }

  /**
   * A line for whoever goes on working with it, beside the reader's own, `was`. A letter of the
   * hidden text leaves `glyphs` for `cut`, a list by itself, with every mark it has. In the line it
   * does harm: what stands between two such letters is not known, it passes for a visible letter
   * beside the bar, and its ink no longer speaks against a wrong name. Like a letter the reader
   * refuses at a bar, it leaves its place in `frags` and the columns it shows in in `tips`: how far
   * the hidden text reaches past the black.
   *
   * Hidden is what shows no more than half of its ink, and what a bar covers over half of its body
   * or more, between the baseline and the height of an `x`, however much of its foot shows. The page
   * is asked as well as the bars' shapes: black across the body where the letter has no ink. The rest
   * can be read, and is open text: a comma beside the bar, the foot of a word under a bar drawn too
   * high. The reader has some letters of such a word already. Without the others it falls into
   * pieces, and a piece passes for the word beside the bar (8 of 63 right texts were lost by it).
   *
   * The reader's word stands where nothing better is known. A letter it is sure of stays, also if
   * the bar can hide its accent: that changes neither its place nor its width. One it doubts stays
   * in doubt: which side of the bar's edge it belongs to is not known, and proven it would pass for
   * the open word beside the bar. One that was taken for the bar's own black comes back in doubt,
   * unless a letter was found in its place. So a line never has more unread places than the reader
   * left, and keeps its certificate.
   */
  function apart(L, was, bars, page, ACC) {
    if (L === was) return L;
    const rows = Math.round(0.45 * L.set.sizePx), body = g => {
      const r = recordOf(L, g), X = Math.floor(g.pen) + r.dx, Y = L.baseline + r.dy; let over = 0, bare = 0, dark = 0;
      for (let y = L.baseline - rows; y < L.baseline; y++) {
        let b = 0, d = 0; for (let x = Math.ceil(g.pen); x < g.pen + g.adv - 1; x++) { const c = x - X, q = y - Y; if (c >= 0 && q >= 0 && c < r.w && q < r.h && r.bytes[q * r.w + c] < 255) continue; b++; if (page.gray[y * page.w + x] < 128) d++; }
        if (barred(bars, Math.floor(g.pen + g.adv / 2), y) || (b > 0 && d === b)) over++; bare += b; dark += d;
      }
      return 2 * over >= rows || (bare > 0 && 2 * dark >= bare);
    };
    const open = g => 2 * g.visible > recordOf(L, g).inkC.length && g.visible > g.clip && !(g.clip && body(g));
    // A sign that shows beside the bar of its line is the open text's, as it is where the reader names it:
    // in a column where no bar covers the line's body. The bar of the next line can still hide its foot.
    // In the corner between two bars their shapes claim more than they cover (shapeOf). There a cell that
    // shows the sign's own byte, or white paper, is open.
    const beside = g => {
      if (!g.shows || /[\p{L}\p{N}]/u.test(g.ch)) return false; const r = recordOf(L, g), X = Math.floor(g.pen) + r.dx, Y = L.baseline + r.dy;
      const byte = (x, y) => (x >= X && y >= Y && x < X + r.w && y < Y + r.h ? r.bytes[(y - Y) * r.w + x - X] : 255), covered = (x, y) => bars.some(b => b.shape.state[cellOf(b, x, y)] && (b.blank || !ACC.ok(y * page.w + x, byte(x, y), L.tol || 0)));
      for (let x = g.shows[0], y; x < g.shows[1]; x++) { for (y = L.baseline - rows; y < L.baseline && !covered(x, y); y++); if (y === L.baseline) return true; }
      return false;
    };
    const had = g => was.glyphs.find(q => q.ch === g.ch && Math.abs(q.pen - g.pen) <= 0.5), stay = [], cut = [];
    for (const g of L.glyphs) {
      const q = had(g), hidden = g.under && !open(g);
      if (hidden && !q && !beside(g)) cut.push(g); else stay.push(q && (q.unproven || (g.unproven && g.accent)) ? q : g);
    }
    const back = was.glyphs.filter(q => ![...stay, ...cut].some(g => clash(g, q))).map(q => (q.unproven ? q : { ...q, unproven: true })), glyphs = [...stay, ...back].sort((a, b) => a.pen - b.pen);
    const fails = L.fails.filter(c => was.fails.includes(c) || !back.some(q => c === Math.floor(q.pen + q.adv / 2)));
    const alike = (a, b) => a === b || (a.length === b.length && a.every((v, i) => v === b[i])), one = (g, q) => g === q || Object.keys({ ...g, ...q }).every(k => g[k] === q[k]);
    if (!cut.length && glyphs.length === was.glyphs.length && glyphs.every((g, i) => one(g, was.glyphs[i])) && alike(fails, was.fails)) return was;
    const line = { ...L, glyphs, fails, clean: L.clean || (!!was.clean && fails.every(c => was.fails.includes(c))) }; if (!cut.length) return line;
    const tips = [...L.tips ?? [], ...cut.map(g => g.shows).filter(Boolean)], frags = new Set([...L.frags ?? [], ...cut.map(g => Math.floor(g.pen))]);
    return { ...line, cut, frags: [...frags].sort((a, b) => a - b), ...(tips.length ? { tips } : {}) };
  }

  const api = { readCuts, barsOf, missedBars, findLost };
  if (node) module.exports = api;
  else root.OCRCuts = api;
})(typeof self !== 'undefined' ? self : this);
