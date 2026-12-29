// box-rules.js — which of the reader's boxes are redactions. Recto-owned and
// DOM-free: the page loads it as a classic script before ocr-tool.js, the node
// tests import the same file; it defines globalThis.OCRBoxRules, nothing else.
//
// The engine's detectObjects (tol0, verbatim) calls any long near-solid dark
// run a box, so a grey table cell, a logo's plate, a thick rule, a photograph
// or a page border arrives here beside the redactions. Two questions sort them:
//
//   1. Is it black? A redaction is solid black ink: its interior, one pixel in
//      from every side (past the AA rim), must be at least BLACK_FRACTION
//      black — BLACK_MAX is a level scan noise stays under. A box too thin to
//      have an interior keeps the reader's word.
//   2. Is it where text is? A redaction covers text, so it sits on the page's
//      text grid. Either visible text shares its rows — a line's band overlaps
//      it by ON_LINE of its height, the other words of the line the name was
//      on — or the whole line went under the bar and a line lies within
//      GRID_GAP × pitch above or below it: one line's bar, or a block of
//      lines. Either way it is at least GRID_MIN_H × pitch tall — a thick
//      rule (5–8 rows, past the engine's 4-row rule limit) is shorter than
//      any bar. A box narrower than the run rule's 40 px (stack-born) and
//      taller than NARROW_TALL lines is a border or the junction of two
//      lines' touching bars, not a bar a name could fit. The grid is trusted
//      only from MIN_ROWS distinct text rows; a page with fewer — an image, a
//      page the reader could not read — keeps every black box. Unread bands count as rows: they have a top, a bottom
//      and a baseline like a read line.
//
// Measured 2026-09-22 on the corpus (startup document, EFTA00382083 and
// EFTA01011184 to page 20, the goldens) and on EFTA00173953 (23 bars, most of
// them on unread bands): every real bar overlaps a line by 0.47–0.84 of its
// height or lies 0–11 px from one, and is 0.78–1.27 lines tall; nothing real
// is off the grid, and the rule drops nothing on those pages. What it drops:
// a 5–8 px black rule (a line is taller), a black plate or photograph away
// from the text, a page border along it, the 35 × 34 px junction piece the
// touching Subject-block bars of EFTA00173953 leave (redaction ink, but no
// name fits it).
//
// Before either question: bars that touch across a separator come out of the
// engine's segmentation twice — the rows the separator's ink bridges make one
// long run across two or three bars, and the rows it does not make each bar
// on its own — so a box CONTAINING other boxes on its rows arrives beside its
// pieces (EFTA00173953's Subject block: 291–615 beside 434–529 and 536–615).
// The container is no bar; what it covers beyond its pieces, the first bar,
// is. deoverlap() replaces every container by those remainders.
(function (root) {
  'use strict';

  const BLACK_MAX = 48;        // gray level up to which a pixel is black ink
  const BLACK_FRACTION = 0.9;  // of the interior
  const MIN_ROWS = 8;          // distinct text rows before the page's grid is trusted
  const ROW_MIN_GAP = 4;       // baselines closer than this are one row (a line's segments)
  const ON_LINE = 0.4;         // line overlap ≥ this × box height: visible text shares the rows
  const GRID_GAP = 0.6;        // … or a line within this × pitch above or below …
  const GRID_MIN_H = 0.6;      // … and the box at least this × pitch tall
  const NARROW_PX = 40;        // under the engine's long-run rule: a stack-born box
  const NARROW_TALL = 1.6;     // such a box taller than this many lines is no bar

  // the black fraction of a box's interior — its pixels less a one-pixel
  // border; the engine's boxes are half-open, [x0, x1) × [y0, y1) — and 1 for
  // a box too thin to have one. (Read as inclusive, the soft last column and
  // row counted as interior: a 20-px bar with soft right and bottom edges
  // scored 0.894 and was dropped, mirrored it scored 1.)
  function blackness(page, ob) {
    const x0 = Math.max(0, ob.x0 + 1), x1 = Math.min(page.w - 1, ob.x1 - 2);
    const y0 = Math.max(0, ob.y0 + 1), y1 = Math.min(page.h - 1, ob.y1 - 2);
    if (x1 < x0 || y1 < y0) return 1;
    let black = 0, n = 0;
    for (let y = y0; y <= y1; y++) {
      const row = y * page.w;
      for (let x = x0; x <= x1; x++, n++) if (page.gray[row + x] <= BLACK_MAX) black++;
    }
    return black / n;
  }

  // the page's text grid from its lines ({top, bot, baseline} in rows):
  // { rows, pitch } — the distinct rows and the typical distance between
  // them — or null when there are too few rows to trust it
  function grid(lines) {
    const bl = [...new Set((lines || []).filter(L => Number.isFinite(L.baseline)).map(L => Math.round(L.baseline)))]
      .sort((a, b) => a - b);
    const rows = [];
    for (const b of bl) if (!rows.length || b - rows[rows.length - 1] >= ROW_MIN_GAP) rows.push(b);
    if (rows.length < MIN_ROWS) return null;
    const gaps = rows.slice(1).map((b, i) => b - rows[i]).sort((a, b) => a - b);
    return { rows: rows.length, pitch: gaps[gaps.length >> 1] };
  }

  // where a box stands to the lines: onLine — the largest line-band overlap
  // as a fraction of the box's height; gap — rows to the nearest line band
  // (0 when one touches or overlaps it, Infinity with no line at all)
  function anchoring(lines, ob) {
    const h = Math.max(1, ob.y1 - ob.y0);
    let best = 0, gap = Infinity;
    for (const L of lines || []) {
      if (!(L.top < L.bot)) continue;
      const ov = Math.min(ob.y1, L.bot) - Math.max(ob.y0, L.top);
      if (ov > 0) { if (ov > best) best = ov; gap = 0; continue; }
      const d = L.bot <= ob.y0 ? ob.y0 - L.bot : L.top - ob.y1;
      if (d < gap) gap = d;
    }
    return { onLine: best / h, gap };
  }

  // How tall a line of the page is, for a bar to be measured against: the
  // pitch of its rows, but no more than LINE_BAND × what the letters of a line
  // take (the median band, top to bottom) — single-spaced text has its pitch
  // within that (a pitch of 18 on bands of 14), loosely spaced text does not.
  const LINE_BAND = 1.3;
  // (a row without a baseline can be a photograph or a logo, which the engine's account leaves as one open row: one taller than
  // two of the page's lines is no line of text. The small ones stay: small print nobody read says how tall small print is,
  // and a bar over it is no taller, EFTA00394408 p1)
  function lineBands(lines) {
    const mid = a => a.sort((p, q) => p - q)[a.length >> 1], all = (lines || []).filter(L => L.bot > L.top), text = all.filter(L => Number.isFinite(L.baseline)).map(L => L.bot - L.top);
    const most = text.length ? 2 * mid(text) : Infinity;
    return all.filter(L => Number.isFinite(L.baseline) || L.bot - L.top <= most).map(L => L.bot - L.top).sort((p, q) => p - q);
  }
  // Is the bar as tall as the very row it stands on? Then it is not shorter than a line, however tall the page's other lines are
  // (12 rows of black on small print nobody read, under a mail's 16-px header: EFTA00394408 p1)
  function onItsRow(lines, ob) {
    const h = ob.y1 - ob.y0;
    return (lines || []).some(L => { const t = L.bot - L.top; return t >= 5 && h >= GRID_MIN_H * t && Math.min(ob.y1, L.bot) - Math.max(ob.y0, L.top) >= 0.6 * Math.min(h, t); });
  }
  function lineHeight(lines, g) {
    const bands = lineBands(lines);
    const band = bands.length ? bands[bands.length >> 1] : 0;
    return band ? Math.min(g.pitch, LINE_BAND * band) : g.pitch;
  }

  // one box: { keep, why, black, onLine, gap, hPitch } — why names what
  // failed ('not black', 'narrow and taller than a line', 'shorter than a
  // line', 'away from the text'), null when the box stays
  // shape: the engine's barShapes verdict for this box ({ bar, why, peek,
  // beside }), when the engine has one. A box whose shape is no bar's — a
  // sliver, a band along the page's edge, a piece of a logo or of a plate of
  // white lettering, a thick rule with no text at it — goes, whatever the
  // grid says. A thin bar the text shows at (glyphs cut at its edge, words
  // on its rows) is a bar over small text, however short against the
  // page's lines: EFTA01987274's 39 × 7 bar over an 8-pt name, on a page
  // whose lines are 14 rows.
  function verdict(page, lines, ob, g = grid(lines), shape = null) {
    const black = blackness(page, ob);
    const out = { keep: true, why: null, black: +black.toFixed(3), onLine: null, gap: null, hPitch: null };
    if (black < BLACK_FRACTION) return { ...out, keep: false, why: 'not black' };
    if (shape && !shape.bar) return { ...out, keep: false, why: shape.why };
    const atText = !!shape && (shape.peek >= 3 || shape.beside >= 3);
    if (!g) {
      // no grid to judge by (fewer than MIN_ROWS rows): the lines' own bands
      // stand in for the pitch in the one test a size decides — a bar covers
      // text and is never shorter than GRID_MIN_H of a line; a thick rule is
      // (a 4-pt rule under a few lines read black once a box's last row was
      // no longer counted inside it)
      const bands = lineBands(lines);
      const band = bands.length ? bands[bands.length >> 1] : 0;
      if (band && ob.y1 - ob.y0 < GRID_MIN_H * band && !atText && !onItsRow(lines, ob)) return { ...out, keep: false, why: 'shorter than a line' };
      return out;
    }
    const h = ob.y1 - ob.y0, w = ob.x1 - ob.x0;
    const a = anchoring(lines, ob);
    Object.assign(out, { onLine: +a.onLine.toFixed(2), gap: Number.isFinite(a.gap) ? a.gap : null, hPitch: +(h / g.pitch).toFixed(2) });
    if (w < NARROW_PX && h > NARROW_TALL * g.pitch) return { ...out, keep: false, why: 'narrow and taller than a line' };
    // a bar is never shorter than GRID_MIN_H of a line: a thick rule (5–8
    // rows, past the engine's 4-row rule limit) is, and would still touch
    // the next line's band by half its own height. A line here is what its
    // letters take, not what the page leaves between two of them: on a page
    // set with double spacing the pitch is two and three lines' height, and a
    // bar over one line of it was "shorter than a line" (the vector golden's
    // 22-row bar at a pitch of 49, once its headings were read too).
    if (h < GRID_MIN_H * lineHeight(lines, g) && !atText && !onItsRow(lines, ob)) return { ...out, keep: false, why: 'shorter than a line' };
    if (a.onLine >= ON_LINE || a.gap <= GRID_GAP * g.pitch) return out;
    return { ...out, keep: false, why: 'away from the text' };
  }

  // A bar can come out of the engine in slices: its runs break where a glyph
  // touches its side — "(" and ")" against a bar on the Calibri seams page
  // gave three thin rows typed 'rule' and two stacked boxes, each shorter than
  // a line, so each was dropped and the bar was gone. Slices that stack —
  // rows touching (≤ STACK_GAP_PX apart), the same columns (± STACK_COL_PX) —
  // and each fall short of a line are one box, as tall as they are together
  // across the columns they all share, when at least one is a box and the
  // whole is no taller than NARROW_TALL lines (two lines' bars that touch
  // are each a line tall: never restacked; a double underline is rules only).
  const STACK_GAP_PX = 1;
  const STACK_COL_PX = 3;
  function restack(objects, g) {
    if (!g) return objects;
    const short = o => (o.type === 'box' || o.type === 'rule') && o.y1 - o.y0 < GRID_MIN_H * g.pitch;
    const slices = objects.filter(short).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const group = new Map();                                 // slice -> its group (an array)
    for (const o of slices) {
      const below = slices.find(a => a !== o && group.has(a) && a.y0 <= o.y0 && o.y0 - a.y1 <= STACK_GAP_PX &&
        Math.abs(a.x0 - o.x0) <= STACK_COL_PX && Math.abs(a.x1 - o.x1) <= STACK_COL_PX);
      const gr = below ? group.get(below) : [];
      gr.push(o); group.set(o, gr);
    }
    const merged = new Map();                                // first slice of a merged group -> its box
    const gone = new Set();
    for (const gr of new Set(group.values())) {
      if (gr.length < 2 || !gr.some(o => o.type === 'box')) continue;
      // the columns every slice has: the bar's body (a slice's end can run
      // into the glyph that touches it — the "(" took 3 columns of one row)
      const m = { type: 'box', x0: Math.max(...gr.map(o => o.x0)), y0: Math.min(...gr.map(o => o.y0)),
        x1: Math.min(...gr.map(o => o.x1)), y1: Math.max(...gr.map(o => o.y1)), restacked: gr.length };
      if (m.y1 - m.y0 > NARROW_TALL * g.pitch) continue;
      merged.set(gr[0], m);
      for (const o of gr) gone.add(o);
    }
    if (!gone.size) return objects;
    const out = [];
    for (const o of objects) {
      if (merged.has(o)) out.push(merged.get(o));
      else if (!gone.has(o)) out.push(o);
    }
    return out;
  }

  const PIECE_MIN_PX = 9;      // a remainder (or a piece) narrower than this is a separator's bridge, not a bar
  const PIECE_SLACK_PX = 3;    // the separator glyph beside a piece, left out of the remainder
  const PIECE_ROWS_PX = 4;     // rows a piece may reach beyond its container (the bridge's AA)

  // Containers replaced by their remainders (see the file's head). A box
  // contains another when the other lies within it horizontally (a 2 px rim
  // allowed), is narrower by at least a piece, and shares its rows — within
  // a few rows either way, as the bridged and the unbridged rows of one bar
  // differ. A box reaching well beyond the container's rows is another
  // row's ink, not a piece: the 35 × 34 px junction the touching bars of two
  // Subject-block lines leave (EFTA00173953) lies inside the lower line's
  // last bar horizontally and must not cut it in two. A remainder keeps the
  // container's rows.
  function deoverlap(objects) {
    const boxes = (objects || []).filter(o => o.type === 'box');
    const out = [];
    for (const o of objects || []) {
      if (o.type !== 'box') { out.push(o); continue; }
      const pieces = boxes.filter(b => b !== o && b.x0 >= o.x0 - 2 && b.x1 <= o.x1 + 2 && (b.x1 - b.x0) <= (o.x1 - o.x0) - PIECE_MIN_PX &&
        b.y0 >= o.y0 - PIECE_ROWS_PX && b.y1 <= o.y1 + PIECE_ROWS_PX)
        .sort((a, b) => a.x0 - b.x0);
      if (!pieces.length) { out.push(o); continue; }
      let x = o.x0;
      for (const p of pieces) {
        const end = p.x0 - PIECE_SLACK_PX;
        if (end - x >= PIECE_MIN_PX) out.push({ ...o, x0: x, x1: end, remainder: true, of: o });
        x = Math.max(x, p.x1 + PIECE_SLACK_PX);
      }
      if (o.x1 - x >= PIECE_MIN_PX) out.push({ ...o, x0: x, x1: o.x1, remainder: true, of: o });
    }
    return out;
  }

  // A box can be a bar and a stretch of paper beside it: where bars of three
  // rows touch, the engine's box round one of them reaches as far as a
  // neighbour row's run does (EFTA00173953 p8: 240–390 for a bar of 240–358
  // with the word "and" after it), is 0.8 black, and the bar was gone. So a
  // box that is not black is asked by columns: the stretches that are solid
  // from top to bottom, a bar wide each, three at most and a third of the box
  // (white lettering on a plate leaves no such stretch, or many). A remainder
  // is asked too: it runs up to the next piece, over the `;` between them.
  const SOLID_SHARE = 0.33;
  function solidParts(page, o) {
    const y0 = Math.max(0, o.y0 + 1), y1 = Math.min(page.h - 1, o.y1 - 2), rows = y1 - y0 + 1, parts = [];
    if (rows < 3) return null;
    let from = -1;
    for (let x = o.x0; x <= o.x1; x++) {
      let black = 0;
      if (x < o.x1 && x < page.w) for (let y = y0; y <= y1; y++) if (page.gray[y * page.w + x] <= BLACK_MAX) black++;
      const solid = black >= BLACK_FRACTION * rows;
      if (solid && from < 0) from = x;
      if (!solid && from >= 0) { if (x - from >= PIECE_MIN_PX) parts.push([from, x]); from = -1; }
    }
    if (!parts.length || parts.length > 3 || parts.some(([a, b]) => b - a < NARROW_PX) ||
        parts.reduce((s, [a, b]) => s + b - a, 0) < SOLID_SHARE * (o.x1 - o.x0)) return null;
    // (a bar's soft first and last column belong to it)
    return parts.map(([a, b]) => ({ ...o, x0: Math.max(o.x0, a - 1), x1: Math.min(o.x1, b + 1), solid: true, of: o.of ?? o }));
  }

  // Two bars under each other come as each of them and, over the columns they
  // share, as both in one: that one is no third bar.
  function unstacked(objects) {
    const boxes = objects.filter(o => o.type === 'box');
    return objects.filter(o => {
      if (o.type !== 'box') return true;
      const within = boxes.filter(b => b !== o && b.y1 - b.y0 < o.y1 - o.y0 && b.x0 <= o.x0 + STACK_COL_PX && b.x1 >= o.x1 - STACK_COL_PX &&
        b.y0 >= o.y0 - 1 && b.y1 <= o.y1 + 1).sort((a, b) => a.y0 - b.y0);
      return !(within.length > 1 && within.every((b, i) => !i || b.y0 >= within[i - 1].y1 - 1) &&
        within.reduce((s, b) => s + b.y1 - b.y0, 0) >= 0.75 * (o.y1 - o.y0));
    });
  }

  // A bar between two rows of a table comes as an upper and a lower slice, each
  // across another run of the bars beside it, and cutting those at the pieces
  // leaves two boxes for one bar. Parts of a cut that stand on each other — the
  // same columns, a few rows apart at most and black between, one of them short
  // of a line, no taller than one bar together — are one box again. (Two lines'
  // bars that touch are each a line tall.)
  function rejoin(page, objects, g, lines) {
    if (!g) return objects;
    const out = [...objects], short = GRID_MIN_H * lineHeight(lines, g);
    const cut = o => o.type === 'box' && (o.remainder || o.solid);
    for (let i = 0; i < out.length; i++) for (let j = 0; j < out.length; j++) {
      const a = out[i], b = out[j];
      if (i === j || a?.type !== 'box' || b?.type !== 'box' || !(cut(a) || cut(b)) || a.y0 > b.y0) continue;
      if (Math.abs(a.x0 - b.x0) > STACK_COL_PX || Math.abs(a.x1 - b.x1) > STACK_COL_PX || b.y0 - a.y1 > PIECE_ROWS_PX) continue;
      if (Math.min(a.y1 - a.y0, b.y1 - b.y0) >= short) continue;
      const m = { ...(cut(a) ? a : b), x0: Math.max(a.x0, b.x0), y0: a.y0, x1: Math.min(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
      if (m.y1 - m.y0 > NARROW_TALL * g.pitch || blackness(page, m) < BLACK_FRACTION) continue;
      out[i] = m; out[j] = null; j = -1;                       // (and what stands on the two together)
    }
    return out.filter(Boolean);
  }

  // every 'box' object of a page read: { kept: objects (the others untouched,
  // in order), dropped: [{ x0, y0, x1, y1, black, onLine, gap, hPitch, why }] }
  function filter(page, lines, objects) {
    const g = grid(lines);
    const kept = [], dropped = [];
    // The shapes are asked of the boxes as the engine found them, which together
    // cover all of the ink; a remainder has its container's answer. Asked of the
    // pieces, the strips deoverlap leaves out beside a separator were ink outside
    // every box, and one such piece made the whole block a 'dark shape'
    // (EFTA00173953's Subject block: 16 boxes, every one dropped).
    const whole = restack(objects, g);
    const E = typeof OCREngine !== 'undefined' ? OCREngine : null;   // the engine, when it is loaded beside this file
    const shapes = E && typeof E.barShapes === 'function' ? new Map(E.barShapes(page, whole).map((v, i) => [whole[i], v])) : null;
    const parts = deoverlap(whole).flatMap(o => (o.type === 'box' && (o.remainder || blackness(page, o) < BLACK_FRACTION) && solidParts(page, o)) || [o]);
    const objs = rejoin(page, unstacked(parts), g, lines);
    for (const o of objs) {
      if (o.type !== 'box') { kept.push(o); continue; }
      const v = verdict(page, lines, o, g, shapes?.get(o.of ?? o) ?? null);
      if (v.keep) kept.push(o);
      else dropped.push({ x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1, black: v.black, onLine: v.onLine, gap: v.gap, hPitch: v.hPitch, why: v.why });
    }
    return { kept, dropped };
  }

  root.OCRBoxRules = { blackness, grid, anchoring, verdict, restack, deoverlap, solidParts, unstacked, rejoin, filter,
    BLACK_MAX, BLACK_FRACTION, MIN_ROWS, ON_LINE, GRID_GAP, GRID_MIN_H, NARROW_PX, NARROW_TALL };
})(globalThis);
