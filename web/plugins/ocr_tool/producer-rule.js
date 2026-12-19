// producer-rule.js — how a page's producer arrived at its pens: two layers.
//
// A certified line gives every glyph's pen, snapped to the ¼-px lattice. Laid
// again from their text, the corpus's e-mail pages come back only when the
// text is laid in two layers (measured 2026-12-19 over 1,341 pages tol0 reads
// perfectly, ../recto-eval recreate.mjs: 92.5 % of their stretches as one run
// with rounded pairs, 98.9 % this way; Arial 94 → 99.7 %):
//   the LAYOUT is exact — the font's advances and kern pairs in font units,
//       pairs with a space included;
//   the PEN moves by the PDF's whole-number widths (1/1000 em), and is put
//       back at the exact place at every kerned pair;
//   a new RUN — a link (an address, a URL), the text after one, another face
//       — is a box of its own: it starts where the run before it started
//       plus that run's exact width, to 1/64 px. Nothing is rounded twice.
// So the rounding of the widths adds up only between two such places — the
// DRIFT, pen less exact, a few hundredths of a pixel. This is what a browser
// printing to PDF does (layout in 1/64 px, a new text position wherever a
// glyph does not stand where the widths put it); no producer is named in the
// files, and the rule is held by the pages alone.
//
// The rules, each a superset of the one before:
//   plain    whole-number widths, no kerning
//   words    … with the kern pairs inside words, rounded, in one run
//   rounded  … and the pairs with a space
//   pairs    the two layers: the pen back at every kerned pair, another face
//            a run of its own
//   links    … and a link, and the text after it
//
// DOM-free: the page loads it (plugin.json), node loads the very file for the
// tests (tests/plugins/ocr_tool/producer-rule.test.mjs) and for ../recto-eval.
(function (root) {
  'use strict';

  const HALF = 0.125;                 // a pen is its float within an eighth of a pixel
  const EPS = 1e-7;
  const RULES = ['plain', 'words', 'rounded', 'pairs', 'links'];
  const txLen = ch => (ch === 'ﬁ' || ch === 'ﬂ') ? 2 : 1;
  const chars = g => (g.ch === 'ﬁ' ? 'fi' : g.ch === 'ﬂ' ? 'fl' : g.ch);
  // To the pen's grid. An exact half step goes up, whatever the sums that led
  // to it lost in their last bits: one in 256 places of a face on 2048 units
  // is such a tie, and the pages do not show which way their producer went
  // (18 stretches of 19,771 have one; both ways lay 16 of them).
  const TIE = 1e-9;
  const snapTo = (v, grid) => grid ? Math.floor(v / grid + 0.5 + TIE) * grid : v;
  // where a run may start: a browser's layout unit, px of the page
  const UNIT = 1 / 64;

  // an e-mail address, or a URL: what an HTML mail makes a link of
  const LINK = /[A-Za-z0-9][\w.+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|(?:https?:\/\/|www\.)[^\s<>"]+[^\s<>".,;:)\]]/g;
  const MAY_LINK = /@|www\.|:\/\//;
  // Text offsets where a link starts, and where the text after one starts.
  // (After a link that a space follows the pen does NOT go back: tried, and 51
  // of 61 such stretches come back where 58 do without.)
  function linkEdges(text) {
    const edges = new Set();
    if (text && MAY_LINK.test(text)) for (const m of text.matchAll(LINK)) { edges.add(m.index); edges.add(m.index + m[0].length); }
    return edges;
  }

  // ── One step of a line ──
  // From glyph a to glyph b under a rule: what the pen adds, what the exact
  // place adds, and what happens at b — nothing, the pen is put at the exact
  // place (BACK), or a run begins (RUN). Written into `out`; false when a is
  // not in its face. edge: a link starts or ends at b.
  //   a, b    { ch, i: offset in the line's text, run?: what laid it (a set's
  //            name; a change is a change of run), gapW?: px of each space
  //            before it where the line stretches its spaces }
  //   f       a's face: { grid: px of one step of the pen (1/1000 em at the
  //            laid size; 0 = the pen is not rounded), adv(glyph) → exact px
  //            | null, kern(pair) → exact px (pairs with a space as " A",
  //            "P "), space: exact px }
  // Nothing kerns across a change of face; across a link's edge the pair
  // stays (one stretch in 19,771 has such a pair, and it is kerned).
  const NONE = 0, BACK = 1, RUN = 2;
  const layered = rule => rule === 'pairs' || rule === 'links';
  function stepOf(a, b, f, rule, edge, out) {
    const adv = f ? f.adv(a) : null;
    if (adv == null) return false;
    const gap = b.i - a.i - txLen(a.ch), wide = b.gapW != null && gap > 0;
    out.pen = snapTo(adv, f.grid) + gap * (wide ? b.gapW : snapTo(f.space, f.grid));
    out.exact = adv + gap * (wide ? b.gapW : f.space);
    out.at = NONE;
    if ((a.run ?? null) !== (b.run ?? null)) { out.at = RUN; return true; }
    if (rule === 'plain') return true;
    const k1 = gap === 0 ? f.kern(a.ch + b.ch) : rule === 'words' ? 0 : f.kern(`${a.ch} `);
    const k2 = gap === 0 || rule === 'words' ? 0 : f.kern(` ${b.ch}`);
    out.exact += k1 + k2;
    if (!layered(rule)) out.pen += snapTo(k1, f.grid) + snapTo(k2, f.grid);
    else if (edge) out.at = RUN;
    else if (k1 || k2) out.at = BACK;
    return true;
  }
  // What a step does to the state of a line: { pen, exact, item } — where the
  // pen stands, the exact place, and where the run began (both in the exact
  // layout's frame). In one run (plain, words, rounded) another face goes on
  // where the pen is.
  function advance(st, pen, exact, at, layers) {
    st.pen += pen; st.exact += exact;
    if (at === BACK) st.pen = st.exact;
    else if (at === RUN) {
      if (layers) { st.item += snapTo(st.exact - st.item, UNIT); st.exact = st.pen = st.item; }
      else st.exact = st.pen;
    }
  }

  // ── A line, laid ──
  // Two steps, so a line can be laid again and again from another state:
  // compile() asks the faces once, run() and range() are plain arithmetic.
  //   glyphs  the line's, in text order;  text: the line's (for its links)
  //   faceOf  glyph → its face (stepOf) | null
  //   opts    { edges: the link edges when the caller has them }
  // null when a glyph is not in its face.
  function compile(glyphs, text, faceOf, rule, opts) {
    const n = glyphs.length, edges = rule === 'links' ? (opts?.edges || linkEdges(text)) : null;
    const c = { n, layers: layered(rule), pen: new Float64Array(n), exact: new Float64Array(n), at: new Uint8Array(n), endPen: 0, endExact: 0 };
    const out = { pen: 0, exact: 0, at: NONE };
    for (let k = 1; k < n; k++) {
      if (!stepOf(glyphs[k - 1], glyphs[k], faceOf(glyphs[k - 1]), rule, !!edges?.has(glyphs[k].i), out)) return null;
      c.pen[k] = out.pen; c.exact[k] = out.exact; c.at[k] = out.at;
    }
    if (n) {
      const last = glyphs[n - 1], f = faceOf(last), adv = f ? f.adv(last) : null;
      if (adv == null) return null;
      c.endPen = snapTo(adv, f.grid); c.endExact = adv;
    }
    return c;
  }
  // The state a line starts in: its first glyph's pen is 0. drift: pen less
  // exact there; since: how far into its run the first glyph is, in the exact
  // layout (both 0 where the line starts a run of its own).
  const stateOf = (drift, since) => ({ pen: 0, exact: -(drift || 0), item: -(drift || 0) - (since || 0) });
  // → { P: pens, px from the first glyph's, E: exact places, resets: indices
  //     where the pen was put back or a run began, endP / endE: both after
  //     the last advance, since: how far into its run the last glyph is }
  function run(c, drift, since) {
    const P = new Array(c.n), E = new Array(c.n), resets = [], st = stateOf(drift, since);
    for (let k = 0; k < c.n; k++) {
      if (k) { advance(st, c.pen[k], c.exact[k], c.at[k], c.layers); if (c.at[k]) resets.push(k); }
      P[k] = st.pen; E[k] = st.exact;
    }
    return { P, E, resets, endP: c.n ? st.pen + c.endPen : 0, endE: c.n ? st.exact + c.endExact : 0, since: st.exact - st.item };
  }
  // The starts that put a compiled line's glyphs on their pens, from a state:
  // { lo, hi } — run() and interval() in one pass, nothing kept.
  function range(c, pens, drift, since) {
    const st = stateOf(drift, since);
    let lo = -Infinity, hi = Infinity;
    for (let k = 0; k < c.n; k++) {
      if (k) advance(st, c.pen[k], c.exact[k], c.at[k], c.layers);
      const a = pens[k] - HALF - st.pen, b = pens[k] + HALF - st.pen;
      if (a > lo) lo = a;
      if (b < hi) hi = b;
    }
    return { lo, hi };
  }
  // compile and run: opts as compile's, and { drift, since }
  function tracks(glyphs, text, faceOf, rule, opts) {
    const c = compile(glyphs, text, faceOf, rule, opts);
    return c && run(c, opts?.drift, opts?.since);
  }

  // The starts that put the glyphs [from, to) on their pens: { lo, hi, ok,
  // mid, half } — every pen says its float is within an eighth of a pixel
  function interval(pens, P, from, to) {
    let lo = -Infinity, hi = Infinity;
    for (let k = from ?? 0, end = to ?? pens.length; k < end; k++) {
      lo = Math.max(lo, pens[k] - HALF - P[k]);
      hi = Math.min(hi, pens[k] + HALF - P[k]);
    }
    return { lo, hi, ok: hi - lo > -EPS, mid: (lo + hi) / 2, half: Math.max(0, hi - lo) / 2 };
  }

  // The stretches of a read line that were laid in one go: cut at a redaction
  // bar, at a gap of three spaces and more (a tab, a column) and where the pen
  // goes back. L: { entries: [{ ch, i, pen }], boxes?: [[x0, x1]] }
  function stretches(L) {
    const out = [];
    let cur = [];
    for (const e of L.entries || []) {
      if (e.ch === '□') { if (cur.length) out.push(cur); cur = []; continue; }
      const a = cur[cur.length - 1];
      if (a) {
        const gap = e.i - a.i - txLen(a.ch);
        const bar = (L.boxes || []).some(b => b[0] < e.pen && b[1] > a.pen);
        if (gap >= 3 || bar || e.pen <= a.pen) { out.push(cur); cur = []; }
      }
      cur.push(e);
    }
    if (cur.length) out.push(cur);
    return out;
  }
  const wordCount = seg => 1 + seg.slice(1).filter((e, k) => e.i !== seg[k].i + txLen(seg[k].ch)).length;
  // the pens a start gives, as the page would show them
  const snapped = (start, P) => P.map(p => Math.floor((start + p) * 4 + 0.5) / 4);

  // Which rule a page is given: the one that brings the most of its stretches
  // back, and on a tie the richest. Leaving one stretch out and asking the
  // others (24,932 stretches, 2026-12-19): 98.5 % of the unseen ones come back,
  // 96.0 % when a tie goes to the simplest rule, 92.5 % as one run with
  // rounded pairs. A link's edges come last for a monospaced face: plain-text
  // mails set in Courier have addresses and no links (99.7 % against 99.2 %).
  // counts: { rule: stretches that came back }
  function choose(counts, mono) {
    const order = mono ? ['pairs', 'rounded', 'words', 'plain', 'links'] : ['links', 'pairs', 'rounded', 'words', 'plain'];
    let best = order[0];
    for (const r of order) if ((counts[r] || 0) > (counts[best] || 0)) best = r;
    return best;
  }

  // ── A line with a hole ──
  // What stands under a bar is laid in the same run as the letters beside it,
  // so a text is tested by laying the line with it: the stretch before the
  // bar, the text, the stretch after. It fits when ONE start puts every
  // visible letter on its pen. hole(left, right) → fit(cand, faceOf, rule):
  //   left, right  the glyphs before and after the bar ({ ch, i, pen, run, … },
  //                each side's offsets its own); either may be empty
  //   cand         { text, run, gapL, gapR: the spaces between it and the two
  //                  sides, gapW?: px of a space where the line stretches
  //                  them (the text's own and the two beside it), glyph?:
  //                  fields every glyph of it gets, whole?: lay the whole
  //                  line with it, the long way (the tests' cross-check) }
  //   → null where a glyph is not in its face, else
  //     { T0, T1   where the text starts, and where its last advance ends,
  //       L1       where the left side's last advance ends (0 without one),
  //       R0       where the right side starts (T1 without one),
  //                all four as pens from the line's start,
  //       left, right  the starts each side allows: { lo, hi } | null,
  //       offset   how much too wide the text is for the hole: the left
  //                side's start less the right side's (null with one side),
  //       slack    what the two sides leave open together: the sum of their
  //                half widths — below zero where a side cannot be laid }
  // fits ⇔ |offset| ≤ slack. A hole is asked with one faceOf: what it works
  // out about its sides is kept per rule.
  // opts.start: { lo, hi } — a hole that opens its line has no glyphs before
  // it, but the line's start may be known (the margin the page's lines
  // share): it stands for the left side, and the text begins a run there.
  function hole(left, right, opts) {
    const textOf = glyphs => {
      let s = '', at = glyphs.length ? glyphs[0].i : 0;
      for (const g of glyphs) { s += ' '.repeat(Math.max(0, g.i - at)) + chars(g); at = g.i + txLen(g.ch); }
      return s;
    };
    const tL = textOf(left), tR = textOf(right), nL = left.length, nR = right.length;
    const L = nL ? left.map(g => ({ ...g, i: g.i - left[0].i })) : [], r0 = nR ? right[0].i : 0;
    const R = right.map(g => ({ ...g, i: g.i - r0 })), pensL = left.map(g => g.pen), pensR = right.map(g => g.pen);
    const start = !nL && opts?.start ? { lo: opts.start.lo, hi: opts.start.hi } : null;
    const result = (l, r, T0, T1, L1, R0) => ({ T0, T1, L1, R0, left: l, right: r,
      offset: l && r ? (l.lo + l.hi) / 2 - (r.lo + r.hi) / 2 : null,
      slack: (l ? (l.hi - l.lo) / 2 : 0) + (r ? (r.hi - r.lo) / 2 : 0) });

    // The sides do not change with the text unless a link reaches from it
    // into one of them — and none reaches across a space. So the left is
    // laid once, the right compiled once and laid from the drift each text
    // leaves it; only where the text touches a side and a link runs on into
    // that side is the whole line laid again (undefined: ask the long way).
    const kept = new Map();
    const tail = tL.slice(tL.lastIndexOf(' ') + 1), head = tR.split(' ', 1)[0];   // the words that touch the hole
    const tailLinks = linkEdges(tail), headLinks = linkEdges(head);
    const sides = (faceOf, rule) => {
      if (!kept.has(rule)) {
        const lc = nL ? compile(L, tL, faceOf, rule) : null, lt = lc && run(lc, 0), rc = nR ? compile(R, tR, faceOf, rule) : null;
        kept.set(rule, (nL && !lc) || (nR && !rc) ? null : { lt, rc, l: nL ? interval(pensL, lt.P) : start,
          pen: nL ? lt.P[nL - 1] : 0, drift: nL ? lt.P[nL - 1] - lt.E[nL - 1] : 0, since: nL ? lt.since : 0,
          last: nL ? { ...left[nL - 1], i: 0 } : null });
      }
      return kept.get(rule);
    };
    const out = { pen: 0, exact: 0, at: NONE };
    function quick(cand, text, gapL, gapR, faceOf, rule) {
      const side = sides(faceOf, rule);
      if (!side) return null;
      // the links of the text, with the words it touches
      const before = nL && !gapL ? tail : '', after = nR && !gapR ? head : '', from = before.length, end = from + text.length;
      const edges = rule === 'links' ? linkEdges(before + text + after) : null;
      if (edges) {
        for (let o = 0; o < from; o++) if (edges.has(o) !== tailLinks.has(o)) return undefined;
        for (let j = 1; j < after.length; j++) if (edges.has(end + j) !== headLinks.has(j)) return undefined;
      }
      const at = side.last ? txLen(side.last.ch) + gapL : 0;
      const st = stateOf(side.drift, side.since), layers = layered(rule);
      let a = side.last, T0 = 0;
      const to = (b, edge) => stepOf(a, b, faceOf(a), rule, edge, out) && (advance(st, out.pen, out.exact, out.at, layers), true);
      for (let k = 0, first = true; k < text.length; k++) {
        if (text[k] === ' ') continue;
        const b = { ...cand.glyph, ch: text[k], i: at + k, run: cand.run };
        if (a && !to(b, !!edges?.has(from + k))) return null;
        if (first) { T0 = st.pen; first = false; }
        a = b;
      }
      const f = faceOf(a), adv = f ? f.adv(a) : null;
      if (adv == null) return null;
      const T1 = side.pen + st.pen + snapTo(adv, f.grid), L1 = nL ? side.lt.endP : 0;
      if (!nR) return result(side.l, null, side.pen + T0, T1, L1, T1);
      if (!to({ ...right[0], i: at + text.length + gapR }, !!edges && (gapR ? headLinks.has(0) : edges.has(end)))) return null;
      const R0 = side.pen + st.pen, r = range(side.rc, pensR, st.pen - st.exact, st.exact - st.item);
      return result(side.l, { lo: r.lo - R0, hi: r.hi - R0 }, side.pen + T0, T1, L1, R0);
    }

    const shifted = new Map();                                      // offset of the right side → its glyphs there
    return function fit(cand, faceOf, rule) {
      const text = String(cand.text ?? ''), gapL = nL ? cand.gapL || 0 : 0, gapR = nR ? cand.gapR || 0 : 0;
      if (cand.gapW == null && !cand.whole && text && text[0] !== ' ' && text[text.length - 1] !== ' ') {
        const r = quick(cand, text, gapL, gapR, faceOf, rule);
        if (r !== undefined) return r;
      }
      // a link runs on into a side, or the line stretches its spaces: the whole line, laid with the text
      const at = tL.length + gapL, mid = [];
      const wide = cand.gapW != null ? { gapW: cand.gapW } : null;
      for (let k = 0; k < text.length; k++) if (text[k] !== ' ') mid.push({ ...cand.glyph, ...wide, ch: text[k], i: at + k, run: cand.run });
      const rAt = at + text.length + gapR;
      if (!shifted.has(rAt)) shifted.set(rAt, R.map(g => ({ ...g, i: g.i + rAt })));
      let Rs = shifted.get(rAt);
      if (wide && nR) Rs = [{ ...Rs[0], ...wide }, ...Rs.slice(1)];
      const glyphs = L.concat(mid, Rs), nT = mid.length;
      const t = tracks(glyphs, tL + ' '.repeat(gapL) + text + ' '.repeat(gapR) + tR, faceOf, rule);
      if (!t) return null;
      const side = (pens, from) => {
        if (!pens.length) return null;
        let lo = -Infinity, hi = Infinity;
        for (let k = 0; k < pens.length; k++) { lo = Math.max(lo, pens[k] - HALF - t.P[from + k]); hi = Math.min(hi, pens[k] + HALF - t.P[from + k]); }
        return { lo, hi };
      };
      const endOf = k => { const g = glyphs[k], f = faceOf(g); return t.P[k] + snapTo(f.adv(g), f.grid); };
      const T0 = nT ? t.P[nL] : nL ? endOf(nL - 1) : 0, T1 = nT ? endOf(nL + nT - 1) : T0;
      return result(side(pensL, 0) || start, side(pensR, nL + nT), T0, T1, nL ? endOf(nL - 1) : 0, nR ? t.P[nL + nT] : T1);
    };
  }

  root.OCRProducerRule = { HALF, UNIT, RULES, txLen, snap: snapTo, linkEdges, stepOf, compile, run, range, tracks, interval,
    stretches, wordCount, snapped, choose, hole };
})(typeof globalThis !== 'undefined' ? globalThis : self);
