// How a page's producer arrived at its pens (web/plugins/ocr_tool/engine/
// producer-rule.js, synced from tol0, where this suite is kept too): the rules, the stretches of a line, a justified line's
// own space, the page's vote, and a text tested as a hole in its line. Faces with numbers made up
// for the cases; the rule's measured record on real pages is ../recto-eval's
// (recreate.mjs). Skipped when the plugin is not installed.
//
//   node --test tests/plugins/ocr_tool/producer-rule.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'plugins', 'ocr_tool', 'engine', 'producer-rule.js');
const skip = !fs.existsSync(FILE) && 'plugin not installed';
if (!skip) await import(pathToFileURL(FILE).href);
const PR = skip ? null : globalThis.OCRProducerRule;
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);

// a face at 16 px in thousandths of an em, widths with a fraction as a real
// font has them (Times New Roman's, to the hundredth)
const ADV = { a: 443.85, e: 443.85, i: 277.83, t: 277.83, m: 777.83, s: 389.16, o: 500, n: 500, f: 333.01, r: 333.01, T: 610.84, A: 722.17,
  '@': 920.9, '.': 250, '<': 563.96, '>': 563.96, ',': 250, w: 722.17, d: 500, h: 500, g: 500, y: 500, u: 500, l: 277.83, M: 889.16,
  c: 443.85, p: 500, b: 500, k: 500, v: 500, x: 500, '/': 277.83, ':': 277.83 };
const KERN = { ff: -18.07, To: -69.82, ' A': -55.18, ' T': -18.07 };
const SIZE = 16, U = SIZE / 1000;
const face = (kern = KERN, adv = ADV) => ({ grid: U, space: 250 * U, adv: g => (adv[g.ch] == null ? null : adv[g.ch] * U), kern: p => (kern[p] || 0) * U });
const F = face(), faceOf = () => F;
const glyphs = (text, run = 'f') => [...text].map((ch, i) => ({ ch, i, run })).filter(e => e.ch !== ' ');
// the page a rule makes of a text, from a start: its glyphs with their pens
const page = (text, rule, start = 100.07, of = faceOf) => { const g = glyphs(text), t = PR.tracks(g, text, of, rule), pens = PR.snapped(start, t.P); return g.map((e, k) => ({ ...e, pen: pens[k] })); };
const back = (g, text, rule, of = faceOf) => { const t = PR.tracks(g, text, of, rule); return !!t && PR.interval(g.map(e => e.pen), t.P).ok; };
const LONG = 'a statement is seen no sooner as a moment attains its states in notes as to an estimate at one moment in time';

test('a line made by a rule comes back under that rule', { skip }, () => {
  const text = `${LONG} To Ann offers at annie@moon.io soon`;
  for (const rule of PR.RULES) assert.ok(back(page(text, rule), text, rule), rule);
});

test('the rounding of the widths adds up, and only an exact place undoes it', { skip }, () => {
  // 110 letters: whole-number widths run a tenth of a pixel ahead of the exact layout
  const text = `${LONG} To a moment offers`, g = page(text, 'pairs');
  assert.ok(back(g, text, 'pairs'));
  assert.ok(!back(g, text, 'rounded'), 'one run from the first letter is past the pair by the rounding so far');
  assert.ok(!back(g, text, 'plain'), 'and without kerning by the pair itself');
  // with no kerned pair in it, the two rules are the same line
  assert.deepEqual(PR.tracks(glyphs(LONG), LONG, faceOf, 'pairs').P, PR.tracks(glyphs(LONG), LONG, faceOf, 'rounded').P);
  // the drift: pen less exact — gone where the pen was put back, grown again after
  const t = PR.tracks(glyphs(text), text, faceOf, 'pairs');
  assert.ok(t.resets.length >= 2);
  for (const k of t.resets) near(t.P[k], t.E[k]);
  assert.ok(Math.abs(t.P[t.resets[0] - 1] - t.E[t.resets[0] - 1]) > 0.05, 'before its first pair the line is well ahead');
});

test('the rules differ where they should: pairs inside words, at the spaces, in two layers', { skip }, () => {
  const text = 'at To Ann', g = glyphs(text), at = rule => PR.tracks(g, text, faceOf, rule).P;
  const w = c => Math.floor(ADV[c] + 0.5), sp = 250;
  near(at('plain')[3], (w('a') + w('t') + sp + w('T')) * U);
  near(at('words')[3], (w('a') + w('t') + sp + w('T') - 70) * U);                       // "To" −69.82 → −70
  near(at('words')[2], (w('a') + w('t') + sp) * U);                                     // no pair with the space
  near(at('rounded')[2], (w('a') + w('t') + sp - 18) * U);                              // " T" −18.07 → −18
  // two layers: the T stands at the exact place, and the o after it too
  near(at('pairs')[2], (ADV.a + ADV.t + 250 - 18.07) * U);
  near(at('pairs')[3], (ADV.a + ADV.t + 250 - 18.07 + ADV.T - 69.82) * U);
  // … and so the A, by its pair with the space; from there the pen moves by whole-number widths again
  near(at('pairs')[5] - at('pairs')[4], w('A') * U); near(at('pairs')[6] - at('pairs')[5], w('n') * U);
});

test('a link is a run of its own, and so is the text after it: each starts on the 1/64 px grid', { skip }, () => {
  const text = `${LONG} <annie@moon.io> stats`;
  assert.deepEqual([...PR.linkEdges(text)], [text.indexOf('annie'), text.indexOf('>')]);
  assert.equal(PR.linkEdges('see www.moon.io/a?b=1, or http://moon.io.').size, 4);
  assert.equal(PR.linkEdges('no link in here').size, 0);
  const g = page(text, 'links');
  assert.ok(back(g, text, 'links'));
  assert.ok(!back(g, text, 'pairs'));
  const all = glyphs(text), t = PR.tracks(all, text, faceOf, 'links'), k = all.findIndex(e => e.i === text.indexOf('annie'));
  const end = all.findIndex(e => e.ch === '>');
  assert.ok(t.resets.includes(k) && t.resets.includes(end));
  // pen and exact place are one there, a whole number of 1/64 px from the line's start, the widths before it within half a unit
  for (const at of [k, end]) { near(t.P[at], t.E[at]); near(t.P[at] * 64, Math.round(t.P[at] * 64), 1e-9); }
  const plain = PR.tracks(all, text, faceOf, 'pairs');
  assert.ok(Math.abs(t.P[k] - plain.E[k]) <= PR.UNIT / 2 + 1e-12);
  // the next run starts from where this one started, not from the line's: nothing is rounded twice
  near(t.P[end], t.P[k] + PR.snap(plain.E[end] - plain.E[k], PR.UNIT));
});

test('another face is a run of its own in two layers, and goes on where the pen is in one; a glyph the face lacks gives no answer', { skip }, () => {
  const text = 'To Ann', g = glyphs(text);
  g[0].run = g[1].run = 'bold';
  const t = PR.tracks(g, text, faceOf, 'pairs');
  // "To" is kerned inside its face; across the two faces there is no pair (" A"): the A starts a run, on the 1/64 px grid
  near(t.P[2], PR.snap((610.84 - 69.82 + 500 + 250) * U, PR.UNIT));
  near(t.E[2], t.P[2]);
  near(PR.tracks(g, text, faceOf, 'rounded').P[2], (611 - 70 + 500 + 250) * U);
  assert.equal(PR.tracks(glyphs('a§a'), 'a§a', faceOf, 'pairs'), null);
  assert.equal(PR.tracks(glyphs('a§'), 'a§', faceOf, 'pairs'), null, 'the last glyph too: its advance ends the line');
});

test('a stretch that goes on in a run: the drift it starts with, and how far into its run it is', { skip }, () => {
  // the second half of a line, laid by itself from the state the first half leaves, stands where the whole line has it
  const text = `${LONG} To Ann offers at annie@moon.io soon`, all = glyphs(text), whole = PR.tracks(all, text, faceOf, 'links');
  for (const cut of [12, 40, all.findIndex(e => e.ch === '@'), all.length - 3]) {
    const head = PR.tracks(all.slice(0, cut + 1), text, faceOf, 'links');
    const tail = PR.tracks(all.slice(cut), text, faceOf, 'links', { drift: head.P[cut] - head.E[cut], since: head.since });
    tail.P.forEach((p, k) => near(whole.P[cut] + p, whole.P[cut + k], 1e-9));
  }
});

test('an exact half step goes up, however the sums came out', { skip }, () => {
  near(PR.snap(0.5 * U, U), U); near(PR.snap(0.5 * U - 1e-13, U), U); near(PR.snap(-0.5 * U + 1e-13, U), 0);
  near(PR.snap(0.49 * U, U), 0); assert.equal(PR.snap(0.3, 0), 0.3);
});

test('stretches: cut at a bar, at a tab, and where the pen goes back', { skip }, () => {
  const e = (ch, i, pen) => ({ ch, i, pen });
  const L = { entries: [e('a', 0, 10), e('n', 1, 17), e('a', 3, 30), e('t', 4, 37), e('n', 9, 80), e('o', 10, 88), e('a', 12, 150), e('□', 13, 160), e('s', 14, 170), e('o', 15, 60)], boxes: [[100, 140]] };
  assert.deepEqual(PR.stretches(L).map(s => s.map(x => x.ch).join('')), ['anat', 'no', 'a', 's', 'o']);
  assert.equal(PR.wordCount(PR.stretches(L)[0]), 2);
});

test('comes back: one start for every pen, to the lattice', { skip }, () => {
  assert.ok(PR.interval([10, 17.25], [0, 7.3]).ok);                // 10.0 + 7.3 = 17.3 → 17.25
  assert.ok(!PR.interval([10, 17.75], [0, 7.3]).ok);
  const r = PR.interval([10, 17.25], [0, 7.3]);
  assert.ok(r.lo <= 10 && r.hi >= 10 && r.hi - r.lo < 0.25);
  near(r.half, (r.hi - r.lo) / 2); near(r.mid, (r.lo + r.hi) / 2);
});

test('a page takes the rule that brings most of it back; a tie goes to the richest, not to links in a typewriter face', { skip }, () => {
  assert.equal(PR.choose({ plain: 3, words: 9, rounded: 9, pairs: 9, links: 9 }), 'links');
  assert.equal(PR.choose({ plain: 3, words: 9, rounded: 9, pairs: 9, links: 9 }, true), 'pairs');
  assert.equal(PR.choose({ plain: 3, words: 9, rounded: 9, pairs: 9, links: 12 }, true), 'links');
  assert.equal(PR.choose({ plain: 3, words: 9, rounded: 12, pairs: 11, links: 11 }), 'rounded');
  assert.equal(PR.choose({}), 'links');
});

// ── a line with a hole ──
// the line a rule makes of a text, cut where `hidden` stands
function holed(text, hidden, rule, start = 100.07, of = faceOf) {
  const g = page(text, rule, start, of), a = text.indexOf(hidden), b = a + hidden.length;
  const left = g.filter(e => e.i < a), right = g.filter(e => e.i >= b);
  const gapL = left.length ? a - left[left.length - 1].i - 1 : 0, gapR = right.length ? right[0].i - b : 0;
  return { left, right, fit: (t, r = rule, more) => PR.hole(left, right)({ text: t, run: 'f', gapL, gapR, ...more }, of, r) };
}

test('the right text fits its hole, and a text a pixel wider or narrower does not', { skip }, () => {
  const text = `${LONG} and so Anna Morse states at noon that it is so and no one disagrees at this moment`;
  for (const rule of ['rounded', 'pairs', 'links']) {
    const h = holed(text, 'Anna Morse', rule), r = h.fit('Anna Morse');
    assert.ok(Math.abs(r.offset) <= r.slack + 1e-9, `${rule}: ${r.offset} within ${r.slack}`);
    assert.ok(r.slack < 0.1, 'two long sides leave little open');
    const wide = h.fit('Anna Morsen'), narrow = h.fit('Anna Mors');
    assert.ok(wide.offset > wide.slack + 5 && narrow.offset < -narrow.slack - 5);
    near(wide.offset - r.offset, 8, 0.1);                           // an n is 8 px
  }
});

test('where the text starts, ends, and where the sides stand, as pens from the line\'s start', { skip }, () => {
  const text = 'at noon Anna Morse sat', h = holed(text, 'Anna Morse', 'pairs'), r = h.fit('Anna Morse');
  const t = PR.tracks(glyphs(text), text, faceOf, 'pairs'), k = glyphs(text).findIndex(e => e.i === text.indexOf('Anna'));
  near(r.T0, t.P[k]); near(r.R0, t.P[k + 9]); near(r.T1, t.P[k + 8] + PR.snap(ADV.e * U, U)); near(r.L1, t.P[k - 1] + PR.snap(ADV.n * U, U));
  // one side only: no offset, and the text still has its place
  const open = PR.hole(h.left, [])({ text: 'Anna Morse', run: 'f', gapL: 1 }, faceOf, 'pairs');
  assert.equal(open.offset, null); assert.equal(open.right, null); near(open.T0, r.T0); near(open.T1, r.T1); near(open.R0, open.T1);
  const lead = PR.hole([], h.right)({ text: 'Anna Morse', run: 'f', gapR: 1 }, faceOf, 'pairs');
  assert.equal(lead.offset, null); near(lead.T0, 0); near(lead.L1, 0);
});

test('a width alone does not say it: the hidden pairs move the letters after the bar', { skip }, () => {
  // the same text and the same pens after the bar, but the line before it has run ahead of its exact place
  const text = `${LONG} offers Anna a statement as soon as it is done and not a moment sooner than that`;
  const h = holed(text, 'offers', 'pairs');
  const right = h.fit('offers'), wrong = h.fit('otters');
  assert.ok(Math.abs(right.offset) <= right.slack + 1e-9);
  // "otters" is 2 × 55.18/1000 em narrower by its letters and has no pair: off by its width
  assert.ok(Math.abs(wrong.offset) > wrong.slack);
  // under one run with rounded pairs the page's own text misses: the pen was not brought back at "ff"
  const old = h.fit('offers', 'rounded');
  assert.ok(Math.abs(old.offset) > old.slack, 'the old rule contradicts the page here');
});

test('an address between < and >: both edges are exact places', { skip }, () => {
  const text = `${LONG} <annie.morse@moon.io> states`, h = holed(text, 'annie.morse@moon.io', 'links');
  const r = h.fit('annie.morse@moon.io');
  assert.ok(Math.abs(r.offset) <= r.slack + 1e-9);
  // as wide by its rounded widths, another address stands a step off: the pen goes back to ITS exact place
  const same = h.fit('annie.morse@noom.io');
  near(same.offset, r.offset);
  assert.ok(Math.abs(h.fit('annie.morse@moon.it').offset) > 1);
});

test('the quick way and the whole line laid again agree, also where a link runs on into a side', { skip }, () => {
  const text = `${LONG} see annie.m@moon.io, to.m@noon.io and www.moon.io/a today`;
  for (const hidden of ['annie.m@moon.io', 'to.m', 'noon', 'and', 'www.moon.io/a', 'moon.io/a']) {
    const h = holed(text, hidden, 'links');
    for (const t of [hidden, 'tom', 'a.b', 'x@n.io', 'ffo To A', 'www.a.io']) for (const rule of PR.RULES) {
      const q = h.fit(t, rule), w = h.fit(t, rule, { whole: true });
      for (const key of ['offset', 'slack', 'T0', 'T1', 'L1', 'R0']) near(q[key], w[key], 1e-9);
    }
  }
});

test('stretched spaces: the text\'s own and the two beside it take the line\'s width', { skip }, () => {
  const text = 'at noon Anna Morse sat', g = glyphs(text).map(e => ({ ...e, gapW: 6 }));
  const t = PR.tracks(g, text, faceOf, 'plain'), pens = PR.snapped(50.03, t.P);
  const a = text.indexOf('Anna'), left = g.filter(e => e.i < a).map((e, k) => ({ ...e, pen: pens[k] })), right = g.filter(e => e.i >= a + 10).map((e, k) => ({ ...e, pen: pens[g.length - 3 + k] }));
  const fit = PR.hole(left, right), r = fit({ text: 'Anna Morse', run: 'f', gapL: 1, gapR: 1, gapW: 6 }, faceOf, 'plain');
  assert.ok(Math.abs(r.offset) <= r.slack + 1e-9);
  // without it the space before the text and the one inside it are the face's: 4 px short
  near(fit({ text: 'Anna Morse', run: 'f', gapL: 1, gapR: 1 }, faceOf, 'plain').offset, r.offset - 4, 1e-9);
});

// ── a pen that is not rounded, and a line with a space of its own ──
// a justified line as a word processor writes it: exact advances, every space S wide
const justified = (text, S, rule = 'exact', start = 100.07) => {
  const g = glyphs(text).map(e => ({ ...e, gapW: S })), pens = PR.snapped(start, PR.tracks(g, text, faceOf, rule).P);
  return glyphs(text).map((e, k) => ({ ...e, pen: pens[k] }));
};

test('a pen that is not rounded: the exact rules lay what the rounded ones do not, and the other way round', { skip }, () => {
  const text = `${LONG} To Ann offers it`;
  const exact = page(text, 'exact'), kerned = page(text, 'kerned'), plain = page(text, 'plain');
  assert.ok(back(exact, text, 'exact') && back(kerned, text, 'kerned'));
  assert.ok(!back(exact, text, 'plain'), 'whole-number widths drift off a line of 120 letters');
  assert.ok(!back(plain, text, 'exact'));
  assert.ok(!back(kerned, text, 'exact') && !back(exact, text, 'kerned'), 'the pairs tell the two apart');
  // nothing is rounded: the pens are the font's sums
  const t = PR.tracks(glyphs('momento'), 'momento', faceOf, 'exact');
  near(t.P[6], (777.83 + 500 + 777.83 + 443.85 + 500 + 277.83) * U, 1e-9); near(t.endP, t.P[6] + 500 * U, 1e-9);
  assert.equal(PR.gridOf(F, 'exact'), 0); assert.equal(PR.gridOf(F, 'links'), U);
  // on a tie the rounded rules keep the page: an unrounded pen must lay more
  assert.equal(PR.choose({ links: 5, exact: 5, kerned: 5 }, false), 'links');
  assert.equal(PR.choose({ links: 5, exact: 9, kerned: 9 }, false), 'kerned');
  assert.equal(PR.choose({ plain: 5, exact: 9, kerned: 8 }, true), 'exact');
  // lines that come back by a space of their own only part a tie: such a space takes up a wrong rule's rounding
  assert.equal(PR.choose({ links: 30, rounded: 27 }, false, { rounded: 8 }), 'links');
  assert.equal(PR.choose({ links: 2, exact: 2 }, false, { links: 3, exact: 11 }), 'exact');
});

test('a justified line comes back with one start and one space of its own', { skip }, () => {
  const text = 'a statement is seen no sooner as a moment attains its states', g = justified(text, 6.37);
  assert.ok(!back(g, text, 'exact'), 'not with the face\'s space');
  const b = PR.back(g, text, faceOf, 'exact');
  assert.ok(b.ok);
  assert.ok(b.space.S.lo <= 6.37 && 6.37 <= b.space.S.hi && b.space.S.hi - b.space.S.lo < 0.06, `ten spaces say it to ${b.space.S.hi - b.space.S.lo}`);
  // the start it names goes with the space it names: together they put every glyph on its pen
  assert.ok(b.start.hi >= b.start.lo && Math.abs((b.start.lo + b.start.hi) / 2 - 100.07) < 0.13);
  g.forEach((e, k) => near((b.start.lo + b.start.hi) / 2 + b.P[k], e.pen, 0.125 + 1e-9));
  // the same with a rounded pen, and narrower than the face's space
  for (const [rule, S] of [['links', 5.1], ['plain', 3.2], ['kerned', 9]]) assert.ok(PR.back(justified(text, S, rule), text, faceOf, rule).ok, rule);
  // not asked of a short stretch (two spaces agree with anything), nor when told not to
  const short = justified('a statement is', 6.37);
  assert.equal(PR.back(short, 'a statement is', faceOf, 'exact').ok, false);
  assert.equal(PR.back(g, text, faceOf, 'exact', { natural: true }).ok, false);
  // words with starts of their own are no line: one word off by a pixel
  const off = g.map(e => (e.i >= 12 && e.i < 14 ? { ...e, pen: e.pen + 1 } : e));
  assert.equal(PR.back(off, text, faceOf, 'exact').ok, false);
  // a space outside what a line's space may be
  assert.equal(PR.back(justified(text, 17), text, faceOf, 'exact').ok, false);
});

test('spaceFit: what the counts of spaces leave the space; a place known besides joins in', { skip }, () => {
  // three words at 0, 10 + S, 20 + 2S with S = 5.5, pens snapped
  const snap = x => Math.floor(x * 4 + 0.5) / 4, A = [0, 10, 20], N = [0, 1, 2], pens = [50.1, 65.6, 81.1].map(snap);
  const f = PR.spaceFit(pens, A, N);
  assert.ok(f.ok && f.S.lo <= 5.5 && 5.5 <= f.S.hi);
  near(f.S.hi - f.S.lo, 0.25, 1e-9);                                 // two pens two spaces apart: (¼ + ¼) / 2
  assert.ok(f.miss < 0);
  // the middle word a pixel off: no space lays it, and it says by how much
  const bad = PR.spaceFit([pens[0], pens[1] + 1, pens[2]], A, N);
  assert.equal(bad.ok, false); near(bad.miss, 0.75, 0.01);           // the outer two hold the space: 1 px off, less the ¼ open
  // a glyph that is not seen takes no part; bounds hold
  assert.ok(PR.spaceFit([pens[0], 0, pens[2]], A, N, { skip: k => k === 1 }).ok);
  assert.equal(PR.spaceFit(pens, A, N, { max: 5 }).ok, false);
  // the start known from elsewhere narrows the space
  const known = PR.spaceFit(pens.slice(1), A.slice(1), N.slice(1), { also: [{ n: 0, lo: 50.09, hi: 50.11 }] });
  assert.ok(known.ok && known.S.hi - known.S.lo < 0.15);
  assert.deepEqual(PR.spacesBefore(glyphs('ab  c d')), [0, 0, 2, 3]);
});

test('a hole in a justified line: the text\'s own spaces are the line\'s', { skip }, () => {
  const text = 'a statement is seen no sooner as To Ann attains its states in a moment', S = 6.37, g = justified(text, S, 'kerned');
  const a = text.indexOf('To Ann'), L = g.filter(e => e.i < a), Rg = g.filter(e => e.i >= a + 7), fit = PR.hole(L, Rg), free = { min: 2.4, max: 16 };
  const ask = t => fit({ text: t, run: 'f', gapL: 1, gapR: 1, free }, faceOf, 'kerned'), fits = t => { const r = ask(t); return Math.abs(r.offset) <= r.slack + 1e-9; };
  assert.ok(fits('To Ann'));
  near(ask('To Ann').space.mid, S, 0.03);
  assert.ok(!fits('To Anne') && !fits('To An') && !fits('ToaAnn'), 'a letter more, a letter less, a space less');
  assert.ok(ask('To Anne').offset > 0 && ask('To An').offset < 0, 'too wide, too narrow');
  // laid with the face's space it is far off: the line's spaces are not the face's
  const nat = fit({ text: 'To Ann', run: 'f', gapL: 1, gapR: 1 }, faceOf, 'kerned');
  assert.ok(Math.abs(nat.offset) > nat.slack + 1);
  // where the text starts and ends, at the line's space
  const r = ask('To Ann'), t = PR.tracks(glyphs(text).map(e => ({ ...e, gapW: r.space.mid })), text, faceOf, 'kerned');
  near(r.T0, t.P[L.length], 1e-6); near(r.R0, t.P[g.length - Rg.length], 1e-6);
  // the quick way (the sides laid once) and the whole line laid again say the same, text by text
  for (const c of ['To Ann', 'To Anne', 'To An', 'a moment', 'in', 'see annie@moon.io', 'To.']) {
    const q = ask(c), w = fit({ text: c, run: 'f', gapL: 1, gapR: 1, free, whole: true }, faceOf, 'kerned');
    for (const k of ['T0', 'T1', 'L1', 'R0', 'offset', 'slack']) near(q[k], w[k], 1e-6);
  }
  for (const rule of ['links', 'exact']) {
    const gl = justified(text, 5.2, rule), hf = PR.hole(gl.filter(e => e.i < a), gl.filter(e => e.i >= a + 7));
    for (const c of ['To Ann', 'at annie@moon.io', 'To a']) { const q = hf({ text: c, run: 'f', gapL: 1, gapR: 1, free }, faceOf, rule), w = hf({ text: c, run: 'f', gapL: 1, gapR: 1, free, whole: true }, faceOf, rule);
      near(q.offset, w.offset, 1e-6); near(q.slack, w.slack, 1e-6); near(q.R0, w.R0, 1e-6); }
  }
  // a bar that opens the line: the margin stands for the left side
  const open = PR.hole([], g.filter(e => e.i >= 12), { start: { lo: 100.06, hi: 100.08 } });
  const o = open({ text: 'a statement', run: 'f', gapR: 1, free }, faceOf, 'kerned');
  assert.ok(Math.abs(o.offset) <= o.slack + 1e-9);
  assert.ok(Math.abs(open({ text: 'a statemento', run: 'f', gapR: 1, free }, faceOf, 'kerned').offset) > 1);
});
