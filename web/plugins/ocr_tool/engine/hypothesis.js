// Check a short list of candidates that already fit the bar's width.
// Render each full string on the line's quarter-pixel grid, then draw the
// bar on top (LAWS §8). A fragment alone cannot identify a letter. A and
// Æ can share the same first two columns. Keep ties (METHOD rule 6).
//
// Verdicts
//   consistent     All judged pixels match at the line's tolerance, no
//                  ink remains unexplained and at least minInk pixels
//                  support the match (default 2).
//   contradicted   A pixel differs, ink remains unexplained, or the end
//                  plus the gap exceeds the right pen by more than fitTol.
//   no-evidence    Too little survives to compare, or a glyph is missing.
//
// Compare open pixels directly. For edges use (gb·k)>>8 where
// (255·k)>>8 = edge. Linear sets use the product and a shift per light
// contributor, allowing the producer's one-level ambiguity. Both dark
// (<160) and light edges allow a byte of slack. On palette pages use
// edgeRange. For the reference bar at level 74 the correct string
// matched all nine shadow pixels. Alternatives matched only one or two.
//
// Ignore the solid body, edges ≤ 4·(tol+slack), seams between bars,
// coloured pixels and pixels lighter than the bar. Count evidence only
// when the observed shadow differs from the edge by more than the
// acceptance width. White predicts the edge byte. Extra ink there
// contradicts the candidate.
//
// Expose OCRHypothesis in the browser and export it for Node. Recto
// calls it separately from the reader. See Recto's refiner guide,
// guide/plugins/redaction-refiner/pixel-evidence-plan.md.
(function (root) {
  'use strict';

  const R = (typeof module !== 'undefined' && module.exports)
    ? require('./render.js')
    : root.OCRRender;

  // the bar's alpha complement(s) behind a light edge byte: (255·k)>>8 = edge
  function kRange(edge) {
    return [Math.ceil(edge * 256 / 255), Math.floor(((edge + 1) * 256 - 1) / 255)];
  }

  // page bytes a candidate byte gb may leave under an edge cell of byte ev,
  // bar drawn last. Standard law: one prediction per k. Linear law: the
  // product with the light-contributor shifts, and the producer's 1-lighter
  // junction ambiguity (scanLine accepts pred − page === 1).
  function edgePreds(gb, ev, lin) {
    if (lin) {
      const sB = ev >= 129 && ev !== 255 ? 1 : 0, sG = gb >= 129 && gb !== 255 ? 1 : 0;
      const p = (((gb - sG) * (ev - sB)) / 255 | 0) + sG + sB;
      return [p, p - 1];
    }
    const [kLo, kHi] = kRange(ev), out = [];
    for (let k = kLo; k <= kHi; k++) out.push((gb * k) >> 8);
    return out;
  }

  // The bytes a letter's byte gb may leave under an edge whose own byte reads ev,
  // as a range [lo, hi] before the palette. Two things are not known of a bar:
  // how its program rounds (a byte either way, on light edges as on dark ones:
  // 182 where the law says 181), and on a page saved with a palette which grey
  // its edge had before it took the nearest one there is. (Of two as near it can
  // have taken either: 78 where there are 77 and 79.)
  const tookIt = (quant, x, v) => quant[x] === v || Math.abs(x - v) === Math.abs(x - quant[x]);
  function edgeRange(gb, ev, lin, quant) {
    let a = ev, b = ev;
    if (quant) { while (a > 0 && tookIt(quant, a - 1, ev)) a--; while (b < 255 && tookIt(quant, b + 1, ev)) b++; }
    const p = [...edgePreds(gb, a, lin), ...edgePreds(gb, b, lin)];
    return [Math.max(0, Math.min(...p) - 1), Math.min(255, Math.max(...p) + 1)];
  }
  // The same, looked up: a list of names asks for the same few hundred over and over.
  const NO_PALETTE = {}, tables = new WeakMap();
  function rangesOf(lin, quant) {
    const key = quant || NO_PALETTE, at = lin ? 1 : 0;
    let both = tables.get(key);
    if (!both) tables.set(key, both = [null, null]);
    const known = both[at] ??= new Array(65536);
    return (gb, ev) => known[ev << 8 | gb] ??= edgeRange(gb, ev, lin, quant);
  }
  const FEW = 16;                                            // pixels: a wrong text is off by more, mostly
  const STARTS = 240;                                        // how many starts are tried at most, the nearest: a name has 12 to 80, a long phrase in a stretched line thousands
  const PEN_TOL = 0.13, SPACE_TOL = 0.03;                    // px: how far off a start taken from a neighbour and the line's space may be, if the caller does not say: an edge read from one letter is good to an eighth
  const greys = new WeakMap();
  function greysOf(page) {
    let has = greys.get(page.gray);
    if (!has) { has = new Uint8Array(256); for (const v of page.gray) has[v] = 1; greys.set(page.gray, has); }
    return has;
  }
  const LINK = /@|:\/\/|^www\./i;
  // does the page's byte pv stand for a grey of that range, to `t`? On a palette
  // page also when it is the nearest grey the page has to one of them
  // — or, where the palette has nearly every grey and the reader saw none, when
  // the greys between the two are nowhere on the page (127 missing, 128 taken)
  function inRange([lo, hi], pv, t, quant, has) {
    if (pv >= lo - t && pv <= hi + t) return true;
    if (has && pv > hi && pv <= hi + 2) { let q = hi; while (q < pv && !has[q]) q++; if (q === pv) return true; }
    if (has && pv < lo && pv >= lo - 2) { let q = lo; while (q > pv && !has[q]) q--; if (q === pv) return true; }
    if (quant) for (let p = lo; p <= hi; p++) if (Math.abs(quant[p] - pv) <= t || tookIt(quant, p, pv)) return true;
    return false;
  }

  // distance of a predicted byte from the page at pOff, through the palette
  // map and the colour acceptance band when the page carries them (diffLine)
  function pageDist(page, pOff, pred, quant) {
    if (page.converted && page.converted[pOff] && page.bandLo) {
      const lo = page.bandLo[pOff], hi = page.bandHi[pOff];
      return pred < lo ? lo - pred : pred > hi ? pred - hi : 0;
    }
    return quant && tookIt(quant, pred, page.gray[pOff]) ? 0 : Math.abs(page.gray[pOff] - (quant ? quant[pred] : pred));
  }

  // Pick the immediate neighbours BEFORE checking their evidence. Jumping
  // over a doubtful comma to the next letter would measure a different gap.
  function barNeighbours(glyphs, box) {
    const left = glyphs.findLast(g => g.pen + g.adv <= box.x0 + 2);
    const right = glyphs.find(g => g.pen >= box.x1 - 2);
    return { prev: left?.unproven ? null : left ?? null, next: right?.unproven ? null : right ?? null,
      widthUnproven: !!(left?.unproven || right?.unproven) };
  }

  // testHypothesis(page, det, set, line, box, text, opts)
  //   page  {w, h, gray}          the whitened page the reader certified against
  //   det   detectObjects(page)   mask (+ _edge) and objects
  //   set   the line's glyph set  (the face that drew the neighbouring word)
  //   line  {baseline, phy, tol, spaceLine, penLeft, penRight, gapLeft?, gapRight?, pen0?, top?, bot?, metrics?}
//           gapLeft/gapRight = the gap the text leaves to each neighbour:
//                      the line's space unless given — 0 before a comma or
//                      after a bracket, where the neighbour touches the name
  //           metrics  = render.js pageMetrics over the document's read lines:
  //                      the producer's advances and kern pairs, measured
  //                      from its pens — a 2008 Times draws these outlines
  //                      at other advances, and "AT" kerns 1.75 px
  //           penLeft  = the left neighbour's last pen + advance (page px)
  //           penRight = the right neighbour's first pen; either may be null
  //           tolLeft, tolRight = how far the start may be from where that neighbour
  //                      puts it (px): what the neighbour's letters leave open, and
  //                      the error of the space between them (default PEN_TOL)
  //           spaceTol = the error of the line's space between two words (default SPACE_TOL)
  //           drift    = how far two words of the text can stand off each other in all
  //                      (px), where that is less than spaceTol for every space
  //           spaces   = [px, …] what to add to each space of the text: kerning with it
  //           ways     = [[px, …], …] where each letter of the text stands from its start,
  //                      and where it ends: on a page a printer's grid laid, each way
  //                      it can have (word-source.mjs textPlaces)
  //           placed   = both neighbours are measured, the text fits between them
  //                      and a rule lays the page: it stands where they put it,
  //                      and nowhere else (a printer's grid would move letters)
  //           widthUnproven = a neighbour was too thin to use. The remaining
  //                      pen can locate a pixel test but cannot prove a width.
  //           pen0     = where the name starts, when the caller knows it —
  //                      else it is ESTIMATED from the neighbours and the
  //                      line's space and SEARCHED on the lattice within
  //                      1¼ px (the space is a median; the true pen is a
  //                      ¼-px pen near it). Only the glyphs with visible
  //                      pixels can judge a pen — the first, under the
  //                      left edge, and the last, under the right — so the
  //                      first glyph's pen is searched here and the last
  //                      glyph's gets the reader's own quarter of slack
  //                      (testAtPen); the best verdict is returned with its pen
  //           top/bot  = the reader's band rows; page ink outside the
  //                      candidate's drawing is judged in these rows only
  //                      (a neighbouring line's descenders are not this line's)
  //   box   the detected box object over the bar (unused beyond its type —
  //         the mask and edge bytes come from det) — may be null
  //   text  the candidate string, exactly as it would be typeset
  //   opts  {quant, explained: [render windows whose ink is accounted for —
  //          the neighbour words, and the neighbouring LINES' glyphs where
  //          their rows overlap this window: at a tight pitch the line
  //          above's descenders share rows with this line's ascenders],
  //          minInk (default 2), fitTol (default 1.25: how far the name's end
//          may miss the right neighbour's pen less one space)}
  // → { verdict, reason?, missing?, pens, advanceW, penFit, open, edge,
  //     dark, rows (the share of edge/dark that came from the bar's own
  //     top/bottom rows), unexplained, edgeOnly, window: {x0, y0, w, h},
  //     mism, render }
  function testHypothesis(page, det, set, line, box, text, opts) {
    const quant = opts?.quant || null;
    const minInk = opts?.minInk ?? 2;
    const explained = opts?.explained || [];
    const tol = line.tol || 0, phy = line.phy || 0;
    const spaceLine = line.spaceLine ?? null;
    // the gaps to the neighbours: a space by default, none before a comma
    // (the caller knows the neighbour's character; "Kellen," has no space)
    const gapLeft = line.gapLeft ?? spaceLine, gapRight = line.gapRight ?? spaceLine;
    const none = (reason, extra) => ({ verdict: 'no-evidence', reason, ...extra,
      open: { ink: 0, match: 0, differ: 0 }, edge: { ink: 0, match: 0, differ: 0 }, dark: { ink: 0, match: 0, differ: 0 },
      unexplained: 0, edgeOnly: false });

    // 1. layout: advance first (pen0 may hang on it), then at the real pen
    const laid = { spaceAdv: spaceLine ?? undefined, metrics: line.metrics ?? null, spaceWidths: line.spaces && spaceLine != null ? line.spaces.map(k => spaceLine + k) : null, pens: null };
    const lay0 = R.layoutLine(set, text, 0, laid);
    if (lay0.missing.length) return none('missing', { missing: lay0.missing });
    let pens = []; const places = [];                         // on the quarters round the neighbours' places, and those themselves
    if (line.pen0 != null) pens = [line.pen0];
    else {
      const est = [];
      if (line.penLeft != null && gapLeft != null) { est.push(line.penLeft + gapLeft); places.push([est.at(-1), line.tolLeft ?? PEN_TOL]); }
      if (line.penRight != null && gapRight != null) { est.push(line.penRight - gapRight - lay0.advanceW); places.push([est.at(-1), line.tolRight ?? PEN_TOL, true]); }
      if (!est.length) return none('no-pen');
      const dist = p => Math.min(...est.map(e => Math.abs(p - e)));
      const seen = new Set();
      const origins = [];
      for (const e of est)
        for (let d = -5; d <= 5; d++) {                     // the ¼-px pens within 1¼ px
          const p = R.snapX(e) + d * 0.25;
          if (!seen.has(p)) { seen.add(p); origins.push(p); }
        }
      origins.sort((a, b) => dist(a) - dist(b));
      pens = origins;
    }
    // a pen the set cannot draw (a phase record it lacks) proves nothing and
    // ranks below every judged verdict, contradiction included
    const rank = v => v.reason === 'missing' ? 3 : { consistent: 0, 'no-evidence': 1, contradicted: 2 }[v.verdict];
    let best = null;
    const wrong = v => v.open.differ + v.edge.differ + v.dark.differ + v.unexplained;
    // where each word starts (a letter's number, spaces not counted), and what to add before each letter so that every word stands its own `shifts` px further
    const words = [], letters = [...text].reduce((n, ch, i, t) => { if (ch === ' ') return n; if (!i || t[i - 1] === ' ') words.push(n); return n + 1; }, 0);
    const nudgesOf = shifts => { const out = new Array(letters).fill(0); words.forEach((at, k) => { out[at] = shifts[k] - (k ? shifts[k - 1] : 0); }); return out; };
    // Of a pen that is off by as much as the best one so far nothing is wanted
    // but that it lost: its count stops there (judge returns null). It could only
    // win by a better verdict, and one wrong pixel already makes it "contradicted".
    const bar = barCells(page, det, set, line, { quant, explained, tol, judgeRows: opts?.judgeRows });
    const weigh = (p, o) => testAtPen(page, det, set, line, text, p, lay0, { bar, box, laid, quant, minInk, explained, tol, phy, spaceLine, gapRight, judgeRows: opts?.judgeRows, trace: opts?.trace, ...o });
    const keep = (v, p) => { const key = [rank(v), wrong(v)]; if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) best = { v, key, p }; return v.verdict === 'consistent'; };
    const tryAt = p => {
      const v = weigh(p, { limit: !best || best.key[0] === 3 || opts?.trace ? Infinity : best.key[0] === 2 ? best.key[1] : 1 });
      return !!v && keep(v, p);                              // the nearest pen that fits wins
    };
    // Every letter's pen is rounded to its own quarter, so where WITHIN a quarter
    // the text starts decides which of them round up. The neighbours give the start
    // to some hundredths of a pixel. Rounded to a quarter, as it once was, a true text
    // stood ¼ px off at every other letter, and a bar that leaves parts of the
    // letters open shows them all: 193 of 414 right texts were contradicted. So it is
    // laid where a neighbour puts it, and at every start which that leaves open and
    // which rounds some letter another way. Each word may stand a little off the one
    // before it, as far as the line's space is open: where nothing speaks against a
    // word is seen on the way, and one start for each has to fit in a chain. More room
    // lets other names in: with a quarter for the text and one for each word
    // `Liza Gomes` passed for `Lisa Gomez`.
    // (A word is judged by the quarters its letters round to, and the same ones come back: from the other neighbour's
    // place, from another start, in another way of a printer's grid. How many pixels spoke against it there and how many
    // could judge it is kept in `spoke`, and nothing is drawn of which that is known for every word.)
    const spoke = new Map();
    const standsAt = ([p, room]) => {
      const { glyphs } = R.layoutLine(set, text, p, laid), raw = glyphs.map(g => g.penRaw), between = words.length > 1 ? line.spaceTol ?? SPACE_TOL : 0, free = words.map(() => []);
      // the page's columns that are this word's, from the middle of one blank to the middle of the next: laid a pixel
      // off, the word behind a blank would else speak against the one before it
      const middle = k => Math.round((glyphs[words[k] - 1].penRaw + glyphs[words[k] - 1].adv + raw[words[k]]) / 2), columns = words.map((_, k) => [k ? middle(k) : -Infinity, k + 1 < words.length ? middle(k + 1) : Infinity]);
      for (const { lo, hi, d } of turns(raw, room + Math.min(between * (words.length - 1), line.drift ?? Infinity))) {
        const keys = words.map((at, k) => { let key = `${k}:`; for (let i = at, end = words[k + 1] ?? letters; i < end; i++) key += String.fromCharCode(64 + 4 * R.snapX(raw[i] + d)); return key; }), whole = keys.join('');      // (a letter for each quarter)
        const inRoom = Math.abs(d) <= room, known = keys.every(key => spoke.has(key)), against = known ? keys.reduce((n, key) => n + spoke.get(key)[0], 0) : 0, shown = known ? keys.reduce((n, key) => n + spoke.get(key)[1], 0) : 0;
        if (!known || (inRoom && !spoke.has(whole) && against < (best?.key[0] === 2 ? best.key[1] : 1) && !(best?.key[0] === 1 && shown < minInk))) {
          const v = weigh(p, { nudges: nudgesOf(words.map(() => d)), noSlack: true, limit: Infinity });
          if (inRoom) { if (keep(v, p + d)) return true; if (words.length > 1) spoke.set(whole, null); }
          if (v.mism) for (const [k, [a, b]] of columns.entries()) { const { x0, w, h } = v.window; let n = 0, judged = 0; for (let x = Math.max(0, a - x0); x < Math.min(w, b - x0); x++) { judged += v.judgedAt[x]; for (let y = 0; y < h; y++) n += v.mism[y * w + x]; } const was = spoke.get(keys[k]); spoke.set(keys[k], [Math.min(n, was?.[0] ?? n), Math.max(judged, was?.[1] ?? 0)]); }
        }
        keys.forEach((key, k) => { if (spoke.get(key)?.[0] === 0) free[k].push([lo, hi]); });
      }
      // what two lists of ranges have in common, the second one wider by `more`. Ranges that touch are made one: kept
      // apart they multiply from word to word, and a phrase of nine words took all the memory there is
      const both = (A, B, more) => {
        const out = []; for (const [a, b] of A.flatMap(([a, b]) => B.map(([c, d]) => [Math.max(a, c - more), Math.min(b, d + more)])).filter(([a, b]) => a <= b).sort((p, q) => p[0] - q[0])) { const last = out.at(-1); if (last && a <= last[1] + 1e-9) last[1] = Math.max(last[1], b); else out.push([a, b]); }
        return out;
      };
      const chained = (from, to) => {
        const chain = []; for (const [k, f] of free.entries()) chain.push(both(f.flatMap(([a, b]) => (a > to || b < from ? [] : [[Math.max(a, from), Math.min(b, to)]])), k ? chain[k - 1] : [[-room, room]], k ? between : 0));
        if (!chain.at(-1).length) return null;
        const shifts = []; let next = null; for (let k = words.length - 1; k >= 0; k--) { const [[a, b]] = next == null ? chain[k] : both(chain[k], [[next, next]], between); shifts[k] = next = (a + b) / 2; }
        return shifts;
      };
      let shifts = words.length > 1 ? chained(-Infinity, Infinity) : null;
      // (each word near the one before it is not enough where no two may stand more than `drift` apart: with four words
      // `Liza Roza Lopes Peres` went astray and back again and stood for `Lisa Rosa Lopez Perez`)
      const most = line.drift ?? Infinity; if (shifts && Math.max(...shifts) - Math.min(...shifts) > most) { shifts = null; for (const from of new Set(free.flat().map(([a]) => a))) { shifts = chained(from, from + most); if (shifts) break; } }
      return !!shifts && keep(weigh(p, { nudges: nudgesOf(shifts), noSlack: true, limit: Infinity }), p + shifts[0]);
    };
    // Where they do not know it, or a letter stands off its place (a pair nobody has
    // seen kerned), the quarters within 1¼ px, and round the best of them, if few
    // pixels speak against it, the sixteenths.
    // (evenly laid as well where a printer's grid moved the letters: of its ways one is right, but not every line keeps to them)
    const standsSomeWay = [...(line.ways ?? []), null].some(way => { laid.pens = way; return places.some(([p, room, end]) => standsAt([end && way ? p + lay0.advanceW - way.at(-1) : p, room])); });
    if (!standsSomeWay && !(line.placed && places.length)) {
      if (!pens.some(tryAt) && line.pen0 == null && best.v.verdict === 'contradicted' && best.key[1] <= FEW) { const p0 = best.p; [1, -1, 2, -2, 3, -3].some(d => tryAt(p0 + d / 16)); }
    }
    // 2. the width: the name must not OVERRUN its right neighbour — its end
    //    plus the gap may miss the neighbour's pen by the same 1¼ px its
    //    first glyph was searched in, no more. A name 2.8 px too wide sits on
    //    the left estimate, shares its first column with the true one and
    //    hides its overrun under the body (ten S-names of loose width on the
    //    reference bar); the neighbours' pens are page pixels too, and a
    //    space the line does not have is a contradiction. A name that ends
    //    EARLY is not contradicted here: a wider gap is a double space or a
    //    justified line (v3's "Seats:" sits 1.6 px before its value) — the
    //    bar's own width is the matcher's measurement, reported as penFit
    const fitTol = opts?.fitTol ?? 1.25;
    const { judgedAt, ...out } = best.v;                      // (the counts by column are for the search alone)
    if (out.verdict !== 'contradicted' && out.reason !== 'missing' && out.penFit != null && out.penFit > fitTol)
      return { ...out, verdict: 'contradicted', reason: 'width' };
    return out;
  }

  // The shifts within `room` px that round some of these pens another way: from … to, and one of them (d), the nearest first
  function turns(raw, room) {
    const at = new Set([-room, room]);
    for (const x of raw) { const q = x * 4 + 0.5, over = q - Math.floor(q); for (let d = -over / 4; d > -room; d -= 0.25) at.add(d); for (let d = (1 - over) / 4; d < room; d += 0.25) at.add(d); }
    const cuts = [...at].sort((a, b) => a - b), out = [];
    for (let i = 1; i < cuts.length; i++) { const lo = cuts[i - 1], hi = cuts[i]; if (hi - lo > 1e-4) out.push({ lo, hi, d: lo <= 0 && hi > 0 ? 0 : (lo + hi) / 2 }); }
    return out.sort((a, b) => Math.abs(a.d) - Math.abs(b.d)).slice(0, STARTS);
  }

  // one candidate at one pen
  function testAtPen(page, det, set, line, text, pen0, lay0, o) {
    const { quant, minInk, explained, tol, phy, spaceLine } = o;
    const none = (reason, extra) => ({ verdict: 'no-evidence', reason, ...extra,
      open: { ink: 0, match: 0, differ: 0 }, edge: { ink: 0, match: 0, differ: 0 }, dark: { ink: 0, match: 0, differ: 0 },
      unexplained: 0, edgeOnly: false, pen0 });
    const lay = R.layoutLine(set, text, pen0, { ...o.laid, nudges: o.nudges ?? null });
    const advanceW = lay.advanceW;
    // the producer's own positioning: a PDF's text carries per-glyph
    // adjustments — kern pairs and advances the page has not shown
    // elsewhere, TJ arrays — so the name's LAST glyph, the one the right
    // edge judges, can sit off the accumulated advances (v3's "OPERATED":
    // the AT pair, 1.75 px). Its pen is searched on the lattice within
    // 1¼ px; the best fit is kept
    if (lay.glyphs.length >= 2 && !o.noSlack) {
      let best = null;
      for (const d of [0, -0.25, 0.25, -0.5, 0.5, -0.75, 0.75, -1, 1, -1.25, 1.25]) {
        const gl = lay.glyphs.map((g, i) => i === lay.glyphs.length - 1 ? { ...g, pen: g.pen + d } : g);
        const v = judge(page, det, set, line, text, pen0, { ...lay, glyphs: gl }, { ...o, limit: o.trace ? Infinity : Math.min(o.limit, best?.key ?? Infinity) });
        if (!v) continue;
        // a pen the set cannot draw proves nothing: it never beats a judged pen
        const key = v.reason === 'missing' ? Infinity : v.open.differ + v.edge.differ + v.dark.differ + v.unexplained;
        if (!best || key < best.key) best = { v, key };
        if (!key) break;
      }
      return best?.v ?? null;
    }
    return judge(page, det, set, line, text, pen0, lay, o);
  }

  // What the page shows of a bar, whatever text is asked: the cells of the line's
  // rows that can judge at all, worked out once for all the pens a text is tried
  // at (up to 121). cells(x0, x1): at least those columns' cells, row by row,
  // { x, y, pOff, ev: the bar's own byte there (0: open page), isCol, bare: what
  // an empty cell may read }.
  function barCells(page, det, set, line, { quant, explained, tol, judgeRows }) {
    const yb = R.snapY(line.baseline);
    const wy0 = Math.max(0, yb - set.maxAsc), wy1 = Math.min(page.h, yb + set.maxDesc);
    const jTop = line.top != null ? Math.max(wy0, line.top) : wy0;   // rows judged for unexplained ink
    const jBot = line.bot != null ? Math.min(wy1, line.bot) : wy1;
    const mask = det?.mask || null, edgeMap = mask?._edge || null, edgeV = mask?._edgeV || null;
    // the columns and rows flush against a box body that the reader did NOT
    // mark (its constancy vote fails when the hidden glyphs shadow most of
    // the line — a bar no taller or wider than its text) are the bar's edge
    // all the same, with an alpha nobody measured: destroyed, never open page
    const boxes = (det?.objects || []).filter(o => o.type === 'box');
    // the bar's own byte in an edge column: the reader's mode is fooled when a
    // uniform stem shadows most of the column (an E's stem under the edge
    // leaves one composite value on 7 of 10 rows), but every composite is
    // DARKER than the bar's byte — (gb·k)>>8 ≤ (255·k)>>8 — so the bar's byte
    // is the column's maximum, among values seen on at least two rows
    // …taken over the rows of the box that owns the column (a touching bar's
    // corner in the same column must not vote)
    const colByte = new Map();
    const barByte = (x, y, ev) => {
      // the reader's mode can be the SHADOW's byte when a stem-adjacent
      // column is uniform on most rows (153 on a 196 edge); every composite
      // is darker than the bar's byte, so the maximum the column shows on
      // two rows is the bar's own on every edge, dark ones included (74 on
      // the reference bar)
      const b = boxes.find(o => y >= o.y0 && y < o.y1 && (x === o.x0 - 1 || x === o.x0 || x === o.x1 - 1 || x === o.x1));
      if (!b) return ev;
      const key = x + ':' + b.y0;
      if (colByte.has(key)) return colByte.get(key);
      // …corroborated by a second row that is at least the bar over a 254,
      // the lightest glyph pixel there is (a stem that shadows 10 of 13 rows
      // left 196 once and 194 once). The box's first and last rows vote too:
      // on a bar padded a row past the band they are the only unshadowed
      // cells beside a full-height stem — and a corner lighter than the
      // column (98 on a 56 column) is a single value, uncorroborated. A bar
      // drawn TIGHT to its text, with the byte on one row beside a digit,
      // is the case neither rule reaches (the bench's --rows tight)
      const n = new Map();
      for (let yy = b.y0; yy < b.y1; yy++) {
        const i = yy * page.w + x;
        // (a white cell under a bar is colour the reader whitened, a link's
        // underline: no byte of the bar's)
        if (edgeV[i] && page.gray[i] < 255 && !page.converted?.[i]) n.set(page.gray[i], (n.get(page.gray[i]) ?? 0) + 1);
      }
      const vals = [...n.keys()].sort((p, q) => q - p);
      let mx = -1;
      for (let i = 0; i < vals.length; i++) {
        const own = n.get(vals[i]), next = vals[i + 1];
        if (own >= 2 || (next !== undefined && next >= (vals[i] * 254) >> 8)) { mx = vals[i]; break; }
      }
      const out = mx > 0 ? mx : ev;
      colByte.set(key, out);
      return out;
    };
    // (only where the box's own boundary column is body, not a marked edge:
    // a dark edge is inside the box's extent, and the column beside it is
    // the open page)
    const colEdge = i => !!(edgeV && edgeV[i]);                 // a marked column edge
    const rowEdge = i => !!(edgeMap && edgeMap[i] && !(edgeV && edgeV[i]));   // a marked row edge
    const flush = (x, y) => {
      for (const b of boxes) {
        if (y >= b.y0 && y < b.y1) {                            // beside the box: open only when
          if (x === b.x0 - 1 && !colEdge(y * page.w + b.x0)) return true;   // the box's own column is the (dark) edge
          if (x === b.x1 && !colEdge(y * page.w + b.x1 - 1)) return true;
        }
        if (x >= b.x0 - 1 && x <= b.x1) {                       // above/below: open only when
          const cx = Math.min(Math.max(x, b.x0), b.x1 - 1);     // the box's own row is the edge row
          if (y === b.y0 - 1 && !rowEdge(b.y0 * page.w + cx)) return true;
          if (y === b.y1 && !rowEdge((b.y1 - 1) * page.w + cx)) return true;
        }
      }
      return false;
    };
    // an edge cell whose page byte is pure black is destroyed too: two bars
    // that touch (the next line's bar starting on this one's bottom AA row,
    // stacked redactions of different widths) leave a row whose mode is the
    // edge byte while the page under the other bar is 0 — and a black glyph
    // pixel under a light edge composites to 0 as well, so black there can
    // never be told from the other bar's body. Evidence is lost, a candidate
    // is never contradicted by it.
    const ranges = rangesOf(!!set.linear, quant);
    const white = quant ? quant[255] : 255, has = greysOf(page);
    // the ink of what stands beside the text, or on the lines above and below: its byte there, 255 for none
    const besideInk = (x, y) => {
      let g = 255;
      for (const w of explained) {
        const rx = x - w.x0, ry = y - w.y0;
        if (rx >= 0 && ry >= 0 && rx < w.w && ry < w.h) g = Math.min(g, w.gray[ry * w.w + rx]);
      }
      return g;
    };
    const inkedBy = (x, y) => besideInk(x, y) < 255, twoInks = rangesOf(!!set.linear, null);

    // the bar's top and bottom ROWS judge too, where they are this line's
    // own: strictly inside the box's columns (a corner composites both
    // edges, and the cell beside an edge column is a corner's neighbour),
    // within the reader's band rows, and never where a neighbouring line's
    // glyph inks the cell. A bar padded a row or two below the baseline
    // shadows the descenders on its bottom row — the g of "Rodgers", the y
    // of "Lesley" — and a name without one there predicts the bar's byte
    // where the page shows ink
    // where two bars meet, a cell on the seam lies under both: darker than either
    // bar's byte with nothing written there. The seam is two rows high: of two
    // bars that overlap the reader gives the shared rows to one. (A bar's thin
    // slice is typed a rule, and an underline that runs in under a bar is one.)
    const flat = (det?.objects || []).filter(o => o.type === 'box' || o.type === 'rule');
    const underTwo = (x, y) => {
      let n = 0;
      for (const b of flat) if (x >= b.x0 - 1 && x <= b.x1 && y >= b.y0 - 2 && y <= b.y1 + 1 && ++n > 1) return true;
      return false;
    };
    const rowByteCache = new Map();
    const rowByte = (x, y) => {
      if (judgeRows === false) return 0;
      const b = boxes.find(o => y >= o.y0 && y < o.y1 && x >= o.x0 && x < o.x1);
      if (!b || (y !== b.y0 && y !== b.y1 - 1)) return 0;
      if (x <= b.x0 + 1 || x >= b.x1 - 2) return 0;
      if (y < jTop || y >= jBot) return 0;
      if (inkedBy(x, y)) return 0;
      const key = b.x0 + ':' + y;
      if (rowByteCache.has(key)) return rowByteCache.get(key);
      // the row's byte: the corroborated maximum over its interior, and it
      // must hold the MAJORITY of the row — a descender row is ink on a
      // fifth of its columns, the cap-top row of an all-caps word on nearly
      // all of them, and there the maximum is a shadow, not the bar
      const n = new Map();
      let cells = 0;
      for (let xx = b.x0 + 2; xx < b.x1 - 2; xx++) {
        const i = y * page.w + xx;
        if (edgeMap[i] && !(edgeV && edgeV[i])) { n.set(page.gray[i], (n.get(page.gray[i]) ?? 0) + 1); cells++; }
      }
      const vals = [...n.keys()].sort((p, q) => q - p);
      let mx = -1;
      for (let i = 0; i < vals.length; i++) {
        const own = n.get(vals[i]), next = vals[i + 1];
        if (own >= 2 || (next !== undefined && next >= (vals[i] * 254) >> 8)) { mx = vals[i]; break; }
      }
      let held = 0;
      for (const [v, c] of n) if (Math.abs(v - mx) <= tol) held += c;
      const out = mx > 0 && cells >= 6 && held * 2 > cells ? mx : 0;
      rowByteCache.set(key, out);
      return out;
    };

    let from = 0, to = 0, list = [];
    const cells = (x0, x1) => {
      if (x0 >= from && x1 <= to) return list;
      [from, to] = to > from ? [Math.min(from, x0), Math.max(to, x1)] : [x0, x1];
      from = Math.max(0, from - 3); to = Math.min(page.w, to + 3);
      list = [];
      for (let y = wy0; y < wy1; y++) for (let x = from; x < to; x++) {
        const pOff = y * page.w + x, m = mask ? mask[pOff] : 0;
        // the bar's edge COLUMNS judge, and its top/bottom rows where they
        // are this line's own (rowByte): a row's corners and the cells a
        // neighbouring line inks are destroyed
        const isCol = !!(m && edgeMap && edgeV && edgeV[pOff]);
        const ev = isCol ? barByte(x, y, edgeMap[pOff]) : m && edgeMap && edgeMap[pOff] ? rowByte(x, y) : 0;
        // body, rule, dust, black under an edge, an unvoted edge line: destroyed.
        // Ink still coloured under an edge was read as coverage over white paper,
        // which it does not lie on, and a seam of two bars has no byte of its own
        if (m ? !ev || page.gray[pOff] === 0 || page.converted?.[pOff] || underTwo(x, y) : flush(x, y)) continue;
        list.push({ x, y, pOff, ev, isCol, bare: ev ? ranges(255, ev) : null });
      }
      return list;
    };
    return { cells, mask, white, has, boxes, inkedBy, besideInk, twoInks, ranges };
  }

  // the comparison itself, for one laid-out candidate
  function judge(page, det, set, line, text, pen0, lay, o) {
    const { bar, quant, minInk, tol, phy, spaceLine } = o;
    const none = (reason, extra) => ({ verdict: 'no-evidence', reason, ...extra,
      open: { ink: 0, match: 0, differ: 0 }, edge: { ink: 0, match: 0, differ: 0 }, dark: { ink: 0 },
      unexplained: 0, edgeOnly: false, pen0 });
    const advanceW = lay.advanceW;
    const gapRight = o.gapRight ?? spaceLine;
    const penFit = !line.widthUnproven && line.penRight != null && gapRight != null
      ? pen0 + advanceW + gapRight - line.penRight : null;

    // 2. render the candidate at the line's baseline and y-phase
    const r = R.renderLine(set, lay.glyphs.map(g => ({ ch: g.ch, pen: g.pen })), line.baseline, { phy });
    if (r.missing.length) return none('missing', { missing: r.missing });
    if (!r.glyphs) return none('empty');

    // 3. the window: the name's columns ±2, the set's scan rows
    const yb = R.snapY(line.baseline);
    // (The window goes on to the bar's ends: what shows there beyond a text that is too short speaks against it. But not
    // what is no higher than a comma: the black can have swallowed one that nobody read.)
    const tx0 = Math.floor(pen0) - 2, tx1 = Math.ceil(pen0 + advanceW) + 2, low = yb - Math.ceil(0.15 * set.sizePx);
    const wx0 = Math.max(0, Math.min(tx0, o.box ? o.box.x0 - 1 : tx0)), wx1 = Math.min(page.w, Math.max(tx1, o.box ? o.box.x1 + 1 : tx1));
    const wy0 = Math.max(0, yb - set.maxAsc), wy1 = Math.min(page.h, yb + set.maxDesc);
    const jTop = line.top != null ? Math.max(wy0, line.top) : wy0;   // rows judged for unexplained ink
    const jBot = line.bot != null ? Math.min(wy1, line.bot) : wy1;
    const W = wx1 - wx0, H = wy1 - wy0;
    const mism = new Uint8Array(Math.max(0, W * H)), judgedAt = new Uint16Array(Math.max(0, W));      // the pixels that speak against the text; how many judge it in each column
    const { mask, white, has, boxes, inkedBy, besideInk, twoInks, ranges } = bar;
    // what darkens the edge's column and goes on just outside the bar is the
    // neighbour's letter, where nobody read it: a > the text touches, cut by the
    // bar. (Of a letter that was read, inkedBy knows every pixel.)
    const goesOn = (x, y) => {
      for (const s of [-1, 1]) for (let d = -1; d <= 1; d++) {
        const q = (y + d) * page.w + x + s;
        if (x + s < 0 || x + s >= page.w || y + d < 0 || y + d >= page.h || mask?.[q]) continue;
        const rx = x + s - r.x0, ry = y + d - r.y0;
        if (page.gray[q] < white - 8 && !inkedBy(x + s, y + d) && !(rx >= 0 && ry >= 0 && rx < r.w && ry < r.h && r.gray[ry * r.w + rx] < 255)) return true;
      }
      return false;
    };
    // An address is a link more often than not, and no candidate says so. A link
    // is underlined: ink in the underline's rows that the text does not draw
    // speaks against none. And it is blue: under a bar on a palette page the
    // blue comes out as a grey, the mean of its channels, up to a third of the
    // way to the bar's own byte lighter than black ink leaves
    const link = LINK.test(text), blue = g => Math.round((2 * g + 255) / 3);
    const ulTop = yb + 1, ulBot = yb + Math.max(2, Math.round(0.14 * (set.sizePx || 16)));
    const open = { ink: 0, match: 0, differ: 0 }, edge = { ink: 0, match: 0, differ: 0 }, dark = { ink: 0, match: 0, differ: 0 }, rows = { ink: 0, match: 0, differ: 0 };
    // The bar's own byte in an edge column is the lightest the page shows there
    // twice (barCells). Under a bar hardly taller than the stem of an l the stem darkens
    // every row of it but one or none, and the byte taken is a shadow already. So where
    // one lighter edge would explain the whole column under this text, its bare rows and
    // all, the column says nothing. (A bare row that reads the byte taken proves it.) In
    // the bar's first and last row the edge can be lighter still, a corner's. Black ink
    // stays black under any edge, and a palette page's byte stands for all that its grey
    // is the nearest to.
    const cells = bar.cells(wx0, wx1), inkAt = (x, y) => (x >= r.x0 && y >= r.y0 && x < r.x0 + r.w && y < r.y0 + r.h ? r.gray[(y - r.y0) * r.w + x - r.x0] : 255), mute = new Map();
    const shaded = x => {
      if (!mute.has(x)) {
        let lo = 0, hi = 255; const ends = [];
        for (const q of cells) if (q.x === x && q.isCol && q.ev) {
          const g = inkAt(x, q.y), pv = page.gray[q.pOff]; let a = pv, b = pv;
          if (quant) { while (a > 0 && quant[a - 1] === quant[pv]) a--; while (b < 255 && quant[b + 1] === quant[pv]) b++; }
          if (g <= 2) { if (a > 2) hi = -1; continue; }
          if (g === 255 && a <= q.ev + 2) hi = -1;
          if (boxes.some(o => x >= o.x0 - 1 && x <= o.x1 && (q.y === o.y0 || q.y === o.y1 - 1))) ends.push([g, b]); else { lo = Math.max(lo, (a - 2) * 255 / g); hi = Math.min(hi, (b + 2) * 255 / g); }
        }
        mute.set(x, lo <= hi && ends.every(([g, b]) => (b + 2) * 255 / g >= lo));
      }
      return mute.get(x);
    };
    // Was the whitened colour of this cell ink? Ink is darker than what lies within 3 px
    // of it, in its darkest channel by about as much as black ink would be: a dot of
    // (3,3,237) on white paper is, a cell of a pale blue or a yellow field is not.
    const rgb = page.whitened ? page.rgb ?? page.shown : null, dark3 = i => Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]);
    const colourInk = (x, y, i, g) => {
      if (!rgb || !page.whitened[i]) return false; let light = 0;
      for (let v = Math.max(0, y - 3); v <= Math.min(page.h - 1, y + 3); v++) for (let u = Math.max(0, x - 3); u <= Math.min(page.w - 1, x + 3); u++) light = Math.max(light, dark3(v * page.w + u));
      return light - dark3(i) >= 0.4 * (255 - g);
    };
    let unexplained = 0, wrong = 0;
    for (const { x, y, pOff, ev, isCol, bare } of cells) {
      if (x < wx0 || x >= wx1 || (y >= low && (x < tx0 || x >= tx1))) continue;
      if (wrong >= o.limit) return null;
      const pv = page.gray[pOff], rx = x - r.x0, ry = y - r.y0;
      const inR = rx >= 0 && ry >= 0 && rx < r.w && ry < r.h;
      const g = inR ? r.gray[ry * r.w + rx] : 255, hits = inR ? r.hits[ry * r.w + rx] : 0;
      const mi = (y - wy0) * W + (x - wx0);
      const t = tol && hits > 1 ? 2 * tol : tol;
      // A bracket can lean over the text's first letter: both have ink in the cell, and
      // the page shows one laid over the other. Taken for the letter alone, one such
      // pixel contradicted `(Wolf)` and its like. (Or the letter alone: what the reader
      // read at a bar can be the hidden text's own letter.)
      const beside = g < 255 ? besideInk(x, y) : 255, both = beside < 255 ? twoInks(beside, g) : null;
      if (ev) {                                             // an edge: the composite is judged,
        const dk = ev < 160, slack = 1;                     // with the compositor's byte of slack
        // an edge byte is the shadow's whole dynamic range ((255·k)>>8 is
        // white under it, 0 is black): one that cannot hold two levels
        // further apart than the acceptance width is body — a 1..3 column
        // beside a Calibri stem matched every name on the page, and a 7
        // contradicted the true one on a byte of JPEG ringing
        if (ev <= 4 * (t + slack)) continue;
        // nothing under a bar is lighter than the bar: such a cell is colour the
        // reader whitened
        if (pv > bare[1] + t) continue;
        let range = ranges(g, ev);
        if (link && g < 255) range = [range[0], Math.max(range[1], ranges(blue(g), ev)[1])];
        const ok = inRange(range, pv, t, quant, has) || (!!both && inRange([ranges(both[0], ev)[0], ranges(both[1], ev)[1]], pv, t, quant, has));
        const c = dk ? dark : edge;
        // a match is evidence only where the page SHOWS a shadow: the
        // bar's own byte under a glyph's faint pixel says nothing (the
        // user's rule — strip the column's lightest pixels, judge the rest)
        const shadow = !inRange(bare, pv, t, quant, has);
        if (g < 255) {
          if (!ok && isCol && pv > range[1] && shaded(x)) continue;
          if (!ok) { judgedAt[x - wx0]++; c.ink++; c.differ++; wrong++; if (!isCol) { rows.ink++; rows.differ++; } mism[mi] = 1; if (o.trace) o.trace.push({ x, y, ev, g, pv, kind: (isCol ? '' : 'row-') + (dk ? 'dark' : 'edge') }); }
          else if (shadow) { judgedAt[x - wx0]++; c.ink++; c.match++; if (!isCol) { rows.ink++; rows.match++; } }
        }
        else if (!ok && y >= jTop && y < jBot && !(link && y >= ulTop && y <= ulBot) && !inkedBy(x, y) && !(isCol && goesOn(x, y))) { unexplained++; wrong++; mism[mi] = 1; if (o.trace) o.trace.push({ x, y, ev, g, pv, kind: (isCol ? '' : 'row-') + (dk ? 'dark-unexplained' : 'edge-unexplained') }); }
        continue;
      }
      // White where the reader whitened coloured ink is no missing letter: a link's
      // sliver beside the bar, or the dots of a blue address two rows above it, are too
      // little to be read by. But a tinted field is whitened as well, and there black
      // ink would show (colourInk).
      if (g < 255 && pv === white && (colourInk(x, y, pOff, g) || (link && boxes.some(b => x >= b.x0 - 2 && x <= b.x1 + 1 && y >= b.y0 - 1 && y <= b.y1)))) continue;
      if (g < 255) {                                        // open page: the glyph's own byte
        open.ink++; judgedAt[x - wx0]++;
        if (pageDist(page, pOff, g, quant) <= t || (both && inRange(both, pv, t, quant, has))) open.match++;
        else { open.differ++; wrong++; mism[mi] = 1; }
      } else if (pv !== white && y >= jTop && y < jBot && !inkedBy(x, y)) {
        unexplained++; wrong++; mism[mi] = 1;               // page ink nothing draws
      }
    }
    if (wrong >= o.limit) return null;
    const judged = open.ink + edge.ink + dark.ink;
    const verdict = open.differ || edge.differ || dark.differ || unexplained ? 'contradicted'
      : judged >= minInk ? 'consistent' : 'no-evidence';
    return { verdict, pens: lay.glyphs.map(g => g.pen), advanceW, penFit, pen0,
      open, edge, dark, rows, unexplained, edgeOnly: open.ink === 0 && edge.ink + dark.ink > 0,
      darkOnly: open.ink === 0 && edge.ink === 0 && dark.ink > 0,
      window: { x0: wx0, y0: wy0, w: W, h: H }, mism, judgedAt, render: r,
      ...(verdict === 'no-evidence' ? { reason: judged ? 'below-floor' : 'destroyed' } : {}) };
  }

  const api = { testHypothesis, barNeighbours, edgePreds, edgeRange, kRange };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OCRHypothesis = api;
})(typeof self !== 'undefined' ? self : this);
