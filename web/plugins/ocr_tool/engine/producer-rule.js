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
// and two for a producer whose pen is not rounded at all — a word processor
// writing every glyph where its layout has it (the corpus's "linear" pages:
// of 128 stretches on eight of them 66 come back under a rule above, 90 so):
//   exact    the font's advances as they are, no kerning
//   kerned   … with every kern pair
//
// A JUSTIFIED line has a space of its own: every space of the line is as wide
// as every other (to a rounding far below what a page shows — a Word export
// read from its content stream gives each space of a line the same whole
// number of 1/600 in, and one more to some), and nothing else about the line
// changes. So such a line comes back with one start AND one space
// (spaceFit): 122 of those 128 stretches.
//
// DOM-free. Developed here like the rest of the engine and synced into Recto
// (tools/sync-recto.mjs), whose page loads it; its tests are
// test/producer-rule.test.mjs, and ../recto-eval (recreate.mjs, bars.mjs)
// measures it on real pages through Recto's copy. See docs/LAWS.md §10.
(function (root) {
  'use strict';

  const HALF = 0.125;                 // a pen is its float within an eighth of a pixel
  const EPS = 1e-7;
  const RULES = ['plain', 'words', 'rounded', 'pairs', 'links', 'exact', 'kerned'];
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
  // the step of the pen under a rule: the face's, or none
  const gridOf = (f, rule) => (rule === 'exact' || rule === 'kerned' ? 0 : f.grid);
  function stepOf(a, b, f, rule, edge, out) {
    const adv = f ? f.adv(a) : null;
    if (adv == null) return false;
    const gap = b.i - a.i - txLen(a.ch), wide = b.gapW != null && gap > 0, grid = gridOf(f, rule);
    out.pen = snapTo(adv, grid) + gap * (wide ? b.gapW : snapTo(f.space, grid));
    out.exact = adv + gap * (wide ? b.gapW : f.space);
    out.at = NONE;
    if ((a.run ?? null) !== (b.run ?? null)) { out.at = RUN; return true; }
    if (rule === 'plain' || rule === 'exact') return true;
    const k1 = gap === 0 ? f.kern(a.ch + b.ch) : rule === 'words' ? 0 : f.kern(`${a.ch} `);
    const k2 = gap === 0 || rule === 'words' ? 0 : f.kern(` ${b.ch}`);
    out.exact += k1 + k2;
    if (!layered(rule)) out.pen += snapTo(k1, grid) + snapTo(k2, grid);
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
      c.endPen = snapTo(adv, gridOf(f, rule)); c.endExact = adv;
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

  // ── A line with a space of its own ──
  // On a justified line every space is S wide, and S is the line's. Laid with
  // spaces of no width (every glyph's gapW 0) a glyph stands at A; with N
  // spaces before it the page shows it at start + A + N·S. Every pen leaves
  // start + N·S a quarter pixel, and what one count of spaces leaves against
  // another bounds S: the spaces that lay the line are ONE interval.
  //   pens, A   the glyphs' pens and their places with no spaces
  //   N         spaces before each glyph, counted from the first (spacesBefore)
  //   opts      { min, max: bounds of S; skip(k): a glyph that is not seen;
  //               also: [{ n, lo, hi }] — what else is known of start + n·S }
  // → { ok, S: { lo, hi }, mid, start: { lo, hi } at mid, miss: how far the
  //     line is from being laid, px — the widest start interval any S leaves,
  //     below zero; above zero where none lays it }
  function spaceFit(pens, A, N, opts) {
    const lo = new Map(), hi = new Map();
    for (let k = 0; k < pens.length; k++) {
      if (opts?.skip?.(k)) continue;
      const a = pens[k] - HALF - A[k], b = pens[k] + HALF - A[k], n = N[k];
      if (!lo.has(n) || a > lo.get(n)) lo.set(n, a);
      if (!hi.has(n) || b < hi.get(n)) hi.set(n, b);
    }
    for (const c of opts?.also || []) {
      if (!lo.has(c.n) || c.lo > lo.get(c.n)) lo.set(c.n, c.lo);
      if (!hi.has(c.n) || c.hi < hi.get(c.n)) hi.set(c.n, c.hi);
    }
    return spaceSolve([...lo.keys()].sort((x, y) => x - y).map(n => ({ n, lo: lo.get(n), hi: hi.get(n) })), opts?.min, opts?.max);
  }
  // The same from what each count of spaces leaves: groups [{ n, lo, hi,
  // side? }], lo ≤ start + n·S ≤ hi. For one S the start is an interval, so
  // every pair of groups bounds S, and no more is to be said. `by`: the
  // sides of the two groups that hold the start at mid, [lower, upper].
  function spaceSolve(groups, min, max) {
    let s0 = min ?? 0, s1 = max ?? Infinity, each = true;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (g.lo > g.hi + EPS) each = false;
      for (let j = 0; j < groups.length; j++) {
        const h = groups[j], d = h.n - g.n;
        if (d <= 0) continue;
        const a = (h.lo - g.hi) / d, b = (h.hi - g.lo) / d;
        if (a > s0) s0 = a;
        if (b < s1) s1 = b;
      }
    }
    // what a space leaves the start: the widest it may be, less the narrowest
    const open = S => { let a = -Infinity, b = Infinity, ia = null, ib = null; for (const g of groups) { const x = g.lo - g.n * S, y = g.hi - g.n * S; if (x > a) { a = x; ia = g; } if (y < b) { b = y; ib = g; } } return { lo: a, hi: b, by: [ia?.side ?? null, ib?.side ?? null] }; };
    const ok = each && s1 - s0 > -EPS;
    let mid = (s0 + s1) / 2;
    if (!ok || !Number.isFinite(mid)) {
      // no space lays it: the one that comes nearest (the miss is convex in S)
      let a = min ?? 0, b = Number.isFinite(max) ? max : a + 64;
      const miss = S => { const o = open(S); return o.lo - o.hi; };
      for (let it = 0; it < 40; it++) { const p = a + (b - a) / 3, q = b - (b - a) / 3; if (miss(p) < miss(q)) b = q; else a = p; }
      mid = (a + b) / 2;
    }
    const start = open(mid);
    return { ok, S: { lo: s0, hi: s1 }, mid, start: { lo: start.lo, hi: start.hi }, by: start.by, miss: start.lo - start.hi };
  }
  // spaces before each glyph of a line, counted from its first
  function spacesBefore(glyphs) {
    const N = new Array(glyphs.length);
    for (let k = 0, n = 0; k < glyphs.length; k++) { if (k) n += glyphs[k].i - glyphs[k - 1].i - txLen(glyphs[k - 1].ch); N[k] = n; }
    return N;
  }
  // A space of the line's own is looked for in a stretch of this many words
  // and more (three spaces: fewer agree by chance), between these shares of
  // the face's space — a word processor also narrows them to fit a line.
  const FREE_WORDS = 4, FREE_RANGE = [0.6, 4];
  // Does a rule bring a stretch back: one start for every pen — with the
  // face's space, or with a space of the line's own. → null (a glyph is not
  // in its face) | { ok, P: the pens laid, start: { lo, hi }, space?: the
  // line's own space where it has one (spaceFit) }
  function back(glyphs, text, faceOf, rule, opts) {
    const t = tracks(glyphs, text, faceOf, rule);
    if (!t) return null;
    const pens = glyphs.map(g => g.pen), iv = interval(pens, t.P);
    if (iv.ok || opts?.natural || wordCount(glyphs) < FREE_WORDS) return { ok: iv.ok, P: t.P, start: iv };
    const z = tracks(glyphs.map(g => ({ ...g, gapW: 0 })), text, faceOf, rule), natural = faceOf(glyphs[0]).space;
    const N = spacesBefore(glyphs), fit = spaceFit(pens, z.P, N, { min: natural * FREE_RANGE[0], max: natural * FREE_RANGE[1] });
    return { ok: fit.ok, P: z.P.map((p, k) => p + N[k] * fit.mid), start: fit.start, space: fit };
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
  // The two rules of an unrounded pen come last: they win where they lay more.
  // counts: { rule: stretches that came back with the face's space }
  // also:   { rule: stretches that came back with a space of their own } —
  //         these only part a tie. A space of its own takes up what a wrong
  //         rule's rounding adds along a line: counted like the others, they
  //         gave 14 of 1,341 pages a rule that lays fewer of their lines.
  function choose(counts, mono, also) {
    const order = [...(mono ? ['pairs', 'rounded', 'words', 'plain', 'links'] : ['links', 'pairs', 'rounded', 'words', 'plain']), 'kerned', 'exact'];
    let best = order[0];
    for (const r of order) {
      const c = counts[r] || 0, b = counts[best] || 0;
      if (c > b || (c === b && (also?.[r] || 0) > (also?.[best] || 0))) best = r;
    }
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
  //                  them (the text's own and the two beside it), free?:
  //                  { min, max } — the line is justified and its space,
  //                  between these, is to be found with the start (then
  //                  `space` says it: spaceFit), glyph?: fields every glyph
  //                  of it gets, whole?: lay the whole line with it, the
  //                  long way (the tests' cross-check) }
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
      const T1 = side.pen + st.pen + snapTo(adv, gridOf(f, rule)), L1 = nL ? side.lt.endP : 0;
      if (!nR) return result(side.l, null, side.pen + T0, T1, L1, T1);
      if (!to({ ...right[0], i: at + text.length + gapR }, !!edges && (gapR ? headLinks.has(0) : edges.has(end)))) return null;
      const R0 = side.pen + st.pen, r = range(side.rc, pensR, st.pen - st.exact, st.exact - st.item);
      return result(side.l, { lo: r.lo - R0, hi: r.hi - R0 }, side.pen + T0, T1, L1, R0);
    }

    // A justified line: every space of it — the sides' own, the text's and
    // the two beside it — is the line's, and not known. The line is laid
    // with spaces of no width, and it fits when one start and ONE space put
    // both sides on their pens (spaceSolve). Too wide or too narrow: whether
    // a hole half a pixel wider would be nearer.
    const Lz = L.map(g => ({ ...g, gapW: 0 })), Rz = R.map(g => ({ ...g, gapW: 0 })), NL = spacesBefore(L), NR = spacesBefore(R);
    const freeResult = (groups, cand, T0z, T1z, n0, n1, L1z, R0z, nR0) => {
      const f = spaceSolve(groups, cand.free.min, cand.free.max), S = f.mid;
      const wide = f.miss <= 0 ? 0 : spaceSolve(groups.map(g => (g.side === 1 ? { ...g, lo: g.lo + 0.5, hi: g.hi + 0.5 } : g)), cand.free.min, cand.free.max).miss < f.miss ? 1 : -1;
      return { T0: T0z + n0 * S, T1: T1z + n1 * S, L1: L1z + (nL ? NL[nL - 1] : 0) * S, R0: R0z + nR0 * S, left: nL || start ? f.start : null, right: nR ? f.start : null, space: f,
        offset: wide * Math.max(0, f.miss), slack: Math.max(0, -f.miss) / 2 };
    };
    // the sides laid once with spaces of no width; what the left one leaves the start, by its counts of spaces
    const keptFree = new Map();
    const freeSides = (faceOf, rule) => {
      if (!keptFree.has(rule)) {
        const lc = nL ? compile(Lz, tL, faceOf, rule) : null, lt = lc && run(lc, 0), rc = nR ? compile(Rz, tR, faceOf, rule) : null;
        if ((nL && !lc) || (nR && !rc)) keptFree.set(rule, null);
        else {
          const groups = [];
          for (let k = 0; k < nL; k++) {
            const a = pensL[k] - HALF - lt.P[k], b = pensL[k] + HALF - lt.P[k], g = groups[groups.length - 1];
            if (g && g.n === NL[k]) { if (a > g.lo) g.lo = a; if (b < g.hi) g.hi = b; } else groups.push({ n: NL[k], lo: a, hi: b, side: 0 });
          }
          if (start) groups.push({ n: 0, lo: start.lo, hi: start.hi, side: 0 });
          keptFree.set(rule, { lt, rc, groups, pen: nL ? lt.P[nL - 1] : 0, drift: nL ? lt.P[nL - 1] - lt.E[nL - 1] : 0, since: nL ? lt.since : 0, last: nL ? Lz[nL - 1] : null, n: nL ? NL[nL - 1] : 0 });
        }
      }
      return keptFree.get(rule);
    };
    function freeQuick(cand, text, gapL, gapR, faceOf, rule) {
      const side = freeSides(faceOf, rule);
      if (!side) return null;
      const before = nL && !gapL ? tail : '', after = nR && !gapR ? head : '', from = before.length, end = from + text.length;
      const edges = rule === 'links' ? linkEdges(before + text + after) : null;
      if (edges) {
        for (let o = 0; o < from; o++) if (edges.has(o) !== tailLinks.has(o)) return undefined;
        for (let j = 1; j < after.length; j++) if (edges.has(end + j) !== headLinks.has(j)) return undefined;
      }
      const base = side.last ? side.last.i : 0, at = side.last ? base + txLen(side.last.ch) + gapL : 0;
      const st = stateOf(side.drift, side.since), layers = layered(rule);
      let a = side.last, T0z = 0, inner = 0;
      const to = (b, edge) => stepOf(a, b, faceOf(a), rule, edge, out) && (advance(st, out.pen, out.exact, out.at, layers), true);
      for (let k = 0, first = true; k < text.length; k++) {
        if (text[k] === ' ') { inner++; continue; }
        const b = { ...cand.glyph, gapW: 0, ch: text[k], i: at + k, run: cand.run };
        if (a && !to(b, !!edges?.has(from + k))) return null;
        if (first) { T0z = st.pen; first = false; }
        a = b;
      }
      const f = faceOf(a), adv = f ? f.adv(a) : null;
      if (adv == null) return null;
      const n0 = side.n + gapL, n1 = n0 + inner, T1z = side.pen + st.pen + snapTo(adv, gridOf(f, rule)), L1z = nL ? side.lt.endP : 0;
      if (!nR) return freeResult(side.groups, cand, side.pen + T0z, T1z, n0, n1, L1z, T1z, n1);
      if (!to({ ...Rz[0], i: at + text.length + gapR }, !!edges && (gapR ? headLinks.has(0) : edges.has(end)))) return null;
      // the right side from the state the text leaves it in, by its counts of spaces
      const R0z = side.pen + st.pen, nR0 = n1 + gapR, rs = stateOf(st.pen - st.exact, st.exact - st.item), rc = side.rc, groups = side.groups.slice();
      for (let k = 0, g = null; k < rc.n; k++) {
        if (k) advance(rs, rc.pen[k], rc.exact[k], rc.at[k], rc.layers);
        const x = R0z + rs.pen, lo = pensR[k] - HALF - x, hi = pensR[k] + HALF - x, n = nR0 + NR[k];
        if (g && g.n === n) { if (lo > g.lo) g.lo = lo; if (hi < g.hi) g.hi = hi; } else groups.push(g = { n, lo, hi, side: 1 });
      }
      return freeResult(groups, cand, side.pen + T0z, T1z, n0, n1, L1z, R0z, nR0);
    }
    // … and the whole line laid again with the text, the long way: where a link runs on into a side, and the tests' cross-check
    function free(cand, text, gapL, gapR, faceOf, rule) {
      if (!cand.whole && text && text[0] !== ' ' && text[text.length - 1] !== ' ') {
        const r = freeQuick(cand, text, gapL, gapR, faceOf, rule);
        if (r !== undefined) return r;
      }
      const at = tL.length + gapL, mid = [];
      for (let k = 0; k < text.length; k++) if (text[k] !== ' ') mid.push({ ...cand.glyph, gapW: 0, ch: text[k], i: at + k, run: cand.run });
      const rAt = at + text.length + gapR, glyphs = Lz.concat(mid, Rz.map(g => ({ ...g, i: g.i + rAt }))), nT = mid.length;
      const t = tracks(glyphs, tL + ' '.repeat(gapL) + text + ' '.repeat(gapR) + tR, faceOf, rule);
      if (!t) return null;
      const N = spacesBefore(glyphs), groups = [];
      for (let k = 0; k < glyphs.length; k++) {
        if (k >= nL && k < nL + nT) continue;
        const pen = k < nL ? pensL[k] : pensR[k - nL - nT], a = pen - HALF - t.P[k], b = pen + HALF - t.P[k], side = k < nL ? 0 : 1, g = groups[groups.length - 1];
        if (g && g.n === N[k] && g.side === side) { if (a > g.lo) g.lo = a; if (b < g.hi) g.hi = b; } else groups.push({ n: N[k], lo: a, hi: b, side });
      }
      if (start) groups.push({ n: 0, lo: start.lo, hi: start.hi, side: 0 });
      const endZ = k => { const g = glyphs[k], fc = faceOf(g); return t.P[k] + snapTo(fc.adv(g), gridOf(fc, rule)); };
      const n0 = (nL ? N[nL - 1] : 0) + gapL, n1 = nT ? N[nL + nT - 1] : n0, T0z = nT ? t.P[nL] : nL ? endZ(nL - 1) : 0, T1z = nT ? endZ(nL + nT - 1) : T0z;
      return freeResult(groups, cand, T0z, T1z, n0, n1, nL ? endZ(nL - 1) : 0, nR ? t.P[nL + nT] : T1z, nR ? N[nL + nT] : n1);
    }

    const shifted = new Map();                                      // offset of the right side → its glyphs there
    return function fit(cand, faceOf, rule) {
      const text = String(cand.text ?? ''), gapL = nL ? cand.gapL || 0 : 0, gapR = nR ? cand.gapR || 0 : 0;
      if (cand.free) return free(cand, text, gapL, gapR, faceOf, rule);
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
      const endOf = k => { const g = glyphs[k], f = faceOf(g); return t.P[k] + snapTo(f.adv(g), gridOf(f, rule)); };
      const T0 = nT ? t.P[nL] : nL ? endOf(nL - 1) : 0, T1 = nT ? endOf(nL + nT - 1) : T0;
      return result(side(pensL, 0) || start, side(pensR, nL + nT), T0, T1, nL ? endOf(nL - 1) : 0, nR ? t.P[nL + nT] : T1);
    };
  }

  root.OCRProducerRule = { HALF, UNIT, RULES, FREE_WORDS, FREE_RANGE, txLen, snap: snapTo, gridOf, linkEdges, stepOf, compile, run, range, tracks, interval,
    spaceFit, spaceSolve, spacesBefore, back, stretches, wordCount, snapped, choose, hole };
})(typeof globalThis !== 'undefined' ? globalThis : self);
