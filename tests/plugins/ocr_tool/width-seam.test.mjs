// Test how hypothesis-view.js measures text between neighbouring letters. Check
// the chosen glyph set, producer rule, kerning at spaces and bar edges, and
// anchor positions. Use render.js for layout and stand-ins with synthetic metrics
// for shaping and the pixel view. Skip if the plugin is absent.
//
//   node --test tests/plugins/ocr_tool/width-seam.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'plugins', 'ocr_tool');
const FILE = path.join(PLUGIN, 'hypothesis-view.js');
const skip = !fs.existsSync(FILE) && 'plugin not installed';
const R = skip ? null : createRequire(import.meta.url)(path.join(PLUGIN, 'engine', 'render.js'));
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);

// the face of these tests: every glyph 8 px, "To" −1, and with a space " A" −0.9, "P " −0.6
const KERN = { To: -1 }, SPACE_KERN = { ' A': -0.9, 'P ': -0.6 };
const STYLE = { reg16: { family: 'Face', bold: false, italic: false }, bold16: { family: 'Face', bold: true, italic: false } };
const SETS = Object.fromEntries(Object.keys(STYLE).map(name => [name, { name, sizePx: 16 }]));
const law = (kerned, kernable = 1, more = {}) => ({ quant: null, scale: 1, kerned, kernable, kern: new Map(kerned ? Object.entries(KERN) : []), adv: new Map(), setSizePx: 16, set: 'reg16', space: 4,
  spacePairs: new Map(kerned ? Object.entries(SPACE_KERN) : []),
  // the face as the font has it (ocr-tool.js ocrLearnProducer)
  family: 'Face', tableKnown: true, spaceExact: 4, kernExact: new Map(Object.entries(KERN)), ...more });
const RULE = path.join(PLUGIN, 'engine', 'producer-rule.js');

function page({ laws = {}, boxes = [] } = {}) {
  const ctx = { console, state: { docHash: 'd', pageWidth: 816 }, utbState: { boxes }, GEO: { docPxPerPt: () => 4 / 3, docScale: () => 400 / 3 },
    OCRRender: R, RedactionRefiner: null, pvKernTables: new Map(),
    pvStyleOf: set => STYLE[set.name], pvSetStyle: name => STYLE[name],
    pvPageLaw: (span, set) => laws[set.name] || null,
    pvLaw: (box, set) => ({ ...laws[set.name], kerned: !!box.kerning, kern: new Map(box.kerning ? Object.entries(KERN) : []) }),
    pvSetsForBox: box => ({ primary: Object.values(SETS).find(s => STYLE[s.name].bold === box.bold) }),
    FontCatalog: { metrics: async () => ({ kern: KERN }) },
    Shaping: { widths: async ({ strings }) => ({ results: strings.map(t => ({ width: [...t].reduce((w, c) => w + (c === ' ' ? 4 : 8), 0) + (SPACE_KERN[t] || 0) })) }) } };
  ctx.window = ctx;
  ctx.ocrProducerFor = (p, name) => laws[name] || null;
  ctx.ocrProducerList = () => Object.values(laws);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(RULE, 'utf8'), ctx, { filename: RULE });
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), ctx, { filename: FILE });
  // the refiner's words of a span, all these helpers need of it
  ctx.RedactionRefiner = { rowWords: spans => spans.flatMap(s => { const out = []; let cur = null;
    for (const cp of s.baseCharPositions) { if (cp.c === ' ') { cur = null; continue; } if (!cur) out.push(cur = { text: '', x0: s.x + cp.x, span: s }); cur.text += cp.c; cur.x1 = s.x + cp.x + cp.w; } return out; }) };
  return ctx;
}
// a reader line: pens laid from `start` by the plain advances and `kern`, snapped to ¼ px
function line(text, { start = 100, kern = {}, font = 'reg16', page: pageNum = 1 } = {}) {
  let at = start, prev = '';
  const entries = [], cps = [];
  [...text].forEach((ch, i) => {
    at += kern[prev + ch] || 0;
    const pen = R.snapX(at), adv = ch === ' ' ? 4 : 8;
    if (ch !== ' ') entries.push({ ch, i, pen, adv });
    cps.push({ c: ch, x: pen, w: adv });
    at += adv; prev = ch;
  });
  return { type: 'ocr', page: pageNum, text, x: 0, sizePt: 12, baseCharPositions: cps, ocr: { font, trusted: true, entries } };
}

test('a word\'s true start and end come from all its glyphs, not from one snapped pen', { skip }, () => {
  const ctx = page({ laws: { reg16: law(true) } });
  // advances off the ¼-px lattice, so every glyph snaps another way
  const b = line('memo', { start: 100.2 });
  b.ocr.entries.forEach((e, k) => { e.adv = 7.1; e.pen = R.snapX(100.2 + 7.1 * k); });
  b.baseCharPositions.forEach((cp, k) => { cp.x = b.ocr.entries[k].pen; cp.w = 7.1; });
  const p = ctx.ocrWordPens(b, 100.25, 130);
  near(p.x0, 100.2, p.slack); near(p.x1, 100.2 + 4 * 7.1, p.slack);
  assert.ok(p.slack < 0.125, 'four glyphs leave less open than one');
  assert.equal(p.set, 'reg16');
});

test('no anchor without a law, across two sets, or where no start lays the word', { skip }, () => {
  const b = line('memo');
  assert.equal(page().ocrWordPens(b, 100, 132), null);
  const ctx = page({ laws: { reg16: law(false) } });
  assert.ok(ctx.ocrWordPens(b, 100, 132));
  const mixed = line('memo'); mixed.ocr.entries[2].src = 'bold16';
  assert.equal(ctx.ocrWordPens(mixed, 100, 132), null);
  const off = line('memo'); off.ocr.entries[2].pen += 1;
  assert.equal(ctx.ocrWordPens(off, 100, 132), null);
});

// lines laid in one go from a start of their own, 7.1 px a letter and 4 px a space
const laid = (text, start, gap = 4) => {
  const b = line(text);
  let at = start, k = 0;
  [...text].forEach((ch, i) => {
    if (ch !== ' ') { const e = b.ocr.entries[k++]; e.pen = R.snapX(at); e.adv = 7.1; b.baseCharPositions[i].x = e.pen; b.baseCharPositions[i].w = 7.1; }
    at += ch === ' ' ? gap : 7.1;
  });
  return b;
};
const endOf = (text, start) => start + [...text].reduce((w, c) => w + (c === ' ' ? 4 : 7.1), 0);

test('on a page laid in whole lines, the whole piece places a lone "<"', { skip }, () => {
  const b = laid('Anna B Muster <', 100.17), boxes = [b, laid('one more line of text', 100.31), laid('and another one here', 100.03)];
  const ctx = page({ laws: { reg16: law(false) }, boxes });
  const x0 = b.ocr.entries[b.ocr.entries.length - 1].pen, at = { x0, x1: x0 + 7.1 }, truth = endOf('Anna B Muster <', 100.17);
  const alone = ctx.ocrWordPens(b, at.x0, at.x1, { alone: true }), line = ctx.ocrWordPens(b, at.x0, at.x1);
  near(alone.slack, 0.125); near(alone.x1, truth, 0.125 + 1e-9);
  assert.ok(line.slack < 0.05, `the line leaves ${line.slack} open`); near(line.x1, truth, line.slack + 1e-9);
});

test('a justified page is laid by a space of each line\'s own; a page whose words have starts of their own is not chained', { skip }, () => {
  const even = [laid('one more line of text', 100.31), laid('and another one here', 100.03), laid('a third line of it', 100.4), laid('the fourth line here', 99.9)];
  const wide = laid('Anna B Muster <', 100.17, 4.6), x0 = wide.ocr.entries[wide.ocr.entries.length - 1].pen;
  // the page is laid in lines, this one's spaces are stretched: the word alone
  near(page({ laws: { reg16: law(false) }, boxes: [...even, wide] }).ocrWordPens(wide, x0, x0 + 7.1).slack, 0.125);
  // a page of such lines is laid all the same: every line by a space of its own, and a line set plain is chained
  const b = laid('Anna B Muster <', 100.17), bx = b.ocr.entries[b.ocr.entries.length - 1].pen;
  const texts = ['one more line of text', 'and another one here', 'a third line of it'];
  const just = page({ laws: { reg16: law(false) }, boxes: [b, ...texts.map((t, k) => laid(t, 100.2, 4.7 + 0.9 * k))] });
  assert.ok(just.hvPageRule(1).rule(false), 'the page has a rule');
  assert.ok(just.ocrWordPens(b, bx, bx + 7.1).slack < 0.06);
  // words with starts of their own — every word off by another amount — are no line: nothing is chained, though one line would hold
  const own = texts.map(t => { const l = laid(t, 100.2); l.ocr.entries.forEach(e => { e.pen += [0, 0.75, 0.25, 1, 0.5][t.slice(0, e.i).split(' ').length - 1]; }); return l; });
  const none = page({ laws: { reg16: law(false) }, boxes: [b, ...own] });
  assert.equal(none.hvPageRule(1).rule(false), null);
  near(none.ocrWordPens(b, bx, bx + 7.1).slack, 0.125);
});

test('the name is drawn in the bar\'s style: after a bold label, the value\'s set', { skip }, () => {
  const ctx = page();
  const info = { primary: SETS.bold16, byName: new Map(Object.entries(SETS)) };
  const c = src => [{ cp: { src } }];
  const name = (box, l, r) => ctx.hvNameSet(box, l, r, info).name;
  assert.equal(name({ bold: false }, c('bold16'), c('reg16')), 'reg16');          // "From: ███ <"
  assert.equal(name({ bold: false }, c('bold16'), []), 'reg16');                  // "From: ███", from the page's sets
  assert.equal(name({ bold: true }, c('bold16'), c('reg16')), 'bold16');
  assert.equal(name({ bold: false }, c('reg16'), c('bold16')), 'reg16');
});

test('a bar beside a list bullet is measured in the page\'s letters, not the bullet\'s set', { skip }, async () => {
  const bullet = { name: 'bullet16', sizePx: 16 }, seal = { name: 'seal_page', sizePx: 16 }, ctx = page({ laws: {}, boxes: [line('a To')] });
  ctx.pvLacking = (set, text) => (set === bullet ? [...text] : []);
  let asked = null;
  const own = ctx.pvSetsForBox;
  ctx.pvSetsForBox = box => { asked = box.fontFamily; return own(box); };
  const info = { primary: bullet, byName: new Map([...Object.entries(SETS), ['bullet16', bullet], ['seal_page', seal]]) }, c = src => [{ cp: { src } }];
  const name = (box, l, r) => ctx.hvNameSet(box, l, r, info).name, bar = { bold: false, fontFamily: 'Bar' };
  assert.equal(name(bar, c('bullet16'), c('reg16')), 'reg16');
  assert.equal(name(bar, c('bullet16'), []), 'reg16');                            // from the page's sets, in the bar's face
  assert.equal(asked, 'Bar');
  assert.equal(name(bar, c('bullet16'), c('bold16')), 'reg16');
  assert.equal(asked, 'Face');                                                    // the text's face goes before it
  assert.equal(name(bar, c('seal_page'), c('reg16')), 'seal_page');               // no named face, but letters
  // and no family is no evidence, where a line has a bullet glyph pair
  const pair = line('ab', { font: 'bullet16' });
  ctx.utbState.boxes.push(pair);
  assert.equal(await ctx.hvFamilyKerned(1, undefined), undefined);
});

test('no pixel verdict beside a line in another ink; the widths are measured as ever', { skip }, async () => {
  // `memo [bar] memo`; the page's colour step knows one pen, a blue
  const run = async (left, right = left) => {
    const spans = [line('memo', { start: 100 }), line('memo', { start: 200 })];
    spans.forEach((s, k) => { s.id = `s${k}`; Object.assign(s.ocr, { baseline: 50, top: 38, bot: 54, tol: 0, quant: false }, [left, right][k] && { inks: [left, right][k] }); });
    const ctx = page({ laws: { reg16: law(false) }, boxes: spans });
    let asked = 0;
    Object.assign(ctx, { ocrToolState: { sets: [] }, pvEnsureSets: async () => {}, pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvFaceOfSet: () => ({}), pvSpaceAdv: () => 4,
      pvPageInfo: () => ({ page: { w: 816, h: 1056, pens: [[5, 99, 193, 40]] }, det: { objects: [{ type: 'box', x0: 136, y0: 36, x1: 196, y1: 54 }] } }),
      OCRHypothesis: { testHypothesis: () => { asked++; return { verdict: 'contradicted' }; } },
      OCRRender: { ...R, renderLine: () => ({ glyphs: 0 }), pageMetrics: () => ({}), layoutLine: (set, text) => ({ missing: [], advanceW: text.length * 8 }) } });
    const word = (span, x0) => ({ text: 'memo', x0, x1: x0 + 32, span });
    ctx.RedactionRefiner = { ...ctx.RedactionRefiner, neighboursFor: () => ({ source: 'ocr', left: word(spans[0], 100), right: word(spans[1], 200), spans }) };
    const box = { id: 'r', type: 'redaction', page: 1, x: 136, y: 36, w: 60, h: 18, bold: false, italic: false };
    const v = await ctx.ocrTestHypothesis(box, 'Ann'), widths = await ctx.ocrMeasureWidths(box, ['Ann']);
    return { verdict: v?.verdict ?? null, asked, why: ctx.OCRHypothesisView.reasons.get('r') ?? null, width: widths?.widths[0] };
  };
  const black = await run();
  assert.deepEqual([black.verdict, black.asked, black.why], ['contradicted', 1, null]);
  assert.ok(black.width > 0);
  const none = { verdict: null, asked: 0, why: 'the line is in another ink', width: black.width };
  assert.deepEqual(await run(['135,135,135']), none);
  assert.deepEqual(await run(null, ['135,135,135']), none, 'on either side of the bar');
  assert.deepEqual(await run(['5,99,193', '135,135,135']), none, 'one pen of two is enough');
  assert.deepEqual(await run(['5,99,193']), black, 'a pen of the page\'s own is judged');
  assert.deepEqual(await run(['5,99,192']), black, 'the reader names the same pen a level off');
  assert.deepEqual(await run(['5,99,188']), none, 'a pen near it is another one');
});

test('the pixel test is told how well the start of a text is known: closely, and less so on a page a printer\'s grid moved', { skip }, async () => {
  const texts = ['another statement reached', 'several persons wanted answers', 'neither letter arrived monday', 'certain numbers changed places', 'mothers fathers sisters brothers', 'hundred thousand million dollars', 'printed written spoken signed', 'western eastern northern southern'];
  const told = async (grid, info, text = 'Ann Lee') => {
    const rows = texts.map((t, i) => { const l = laid(t, 100.2); if (grid) l.ocr.entries.forEach((e, k) => { if (k % 2) e.pen = R.snapX(e.pen + 0.17); }); return Object.assign(l, { id: `t${i}` }); });
    const spans = [line('memo', { start: 100 }), line('memo', { start: 200 })]; spans.forEach((s, k) => { s.id = `s${k}`; Object.assign(s.ocr, { baseline: 50, top: 38, bot: 54, tol: 0, quant: false }); });
    const ctx = page({ laws: { reg16: law(false) }, boxes: [...rows, ...spans] }); let asked = null;
    Object.assign(ctx, { ocrToolState: { sets: [] }, pvEnsureSets: async () => {}, pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvFaceOfSet: () => ({}), pvSpaceAdv: () => 4,
      pvPageInfo: () => ({ page: { w: 816, h: 1056 }, det: { objects: [{ type: 'box', x0: 136, y0: 36, x1: 196, y1: 54 }] } }), OCRHypothesis: { testHypothesis: (...a) => { asked = a[3]; return { verdict: 'consistent' }; } },
      OCRRender: { ...R, advanceOf: (set, ch) => (ch === 'i' ? 4 : 12), renderLine: () => ({ glyphs: 0 }), pageMetrics: () => ({}), layoutLine: (set, t) => ({ missing: [], advanceW: t.length * 8 }) } });
    const word = (span, x0) => ({ text: 'memo', x0, x1: x0 + 32, span }); ctx.RedactionRefiner = { ...ctx.RedactionRefiner, neighboursFor: () => ({ source: 'ocr', left: word(spans[0], 100), right: word(spans[1], 200), spans }) };
    await ctx.ocrTestHypothesis({ id: 'r', type: 'redaction', page: 1, x: 136, y: 36, w: 60, h: 18, bold: false, italic: false, refineInfo: info }, text); return asked;
  };
  const side = (penSlack, spaceErr, spaces = 1) => ({ kind: 'word', edge: 136, inkEdge: 132, space: 4, spaces, penSlack, spaceErr }), info = (l, r) => ({ source: 'ocr', x: 136, w: 60, exact: true, left: l, right: { ...r, edge: 196, inkEdge: 200 } });
  const known = await told(false, info(side(0.03, 0), side(0.02, 0))); near(known.tolLeft, 0.05); near(known.tolRight, 0.04); near(known.spaceTol, 0.02); assert.equal(known.spaces.length, 1);
  assert.equal(known.placed, true, 'the page has a rule and the width is exact: nowhere else'); assert.equal((await told(false, { ...info(side(0.03, 0), side(0.02, 0)), exact: false })).placed, false);
  // a neighbour read from one letter, a space measured from its row: two of them on the left, and one more inside the text on the way from the right
  const less = await told(false, info(side(undefined, 0.06, 2), side(0.02, 0.06))); near(less.tolLeft, 0.125 + 0.12 + 0.02); near(less.tolRight, 0.02 + 0.06 + 0.02 + 0.06); near(less.spaceTol, 0.08);
  const printed = await told(true, info(side(0.03, 0), side(0.02, 0))); near(printed.tolLeft, 0.2); near(printed.tolRight, 0.19); near(printed.spaceTol, 0.17); assert.equal(printed.placed, false, 'no rule lays it');
  near((await told(false, null)).tolLeft, 0.145, 1e-9);
});

// `memo [bar] memo` put to the pixel test, which answers each question by `says(line, text, set)`: what it was asked, and what comes back
// (`wide(text)`: how wide the text is before it is drawn, if that is known)
async function asked({ refineInfo, says = () => 'contradicted', text = 'Ann Lee', gap = null, textPlaces = null, fitBar = undefined, rows = [], laws = { reg16: law(false) }, wide = () => NaN }) {
  const spans = [line('memo', { start: 100 }), line('memo', { start: 200 })], calls = [], drawn = [];
  spans.forEach((s, k) => { s.id = `s${k}`; Object.assign(s.ocr, { baseline: 50, top: 38, bot: 54, tol: 0, quant: false }); });
  if (gap) { const more = line(gap.text, { start: gap.at }); more.id = 'gap'; Object.assign(more.ocr, { baseline: 50, top: 38, bot: 54, tol: 0, quant: false }); spans.push(more); }
  const ctx = page({ laws, boxes: [...rows, ...spans] });
  Object.assign(ctx, { ocrToolState: { sets: [] }, pvEnsureSets: async () => {}, pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvFaceOfSet: () => ({}), pvSpaceAdv: () => 4,
    pvPageInfo: () => ({ page: { w: 816, h: 1056 }, det: { objects: [{ type: 'box', x0: 136, y0: 36, x1: 196, y1: 54 }] } }),
    OCRHypothesis: { testHypothesis: (...a) => { calls.push({ ...a[3], text: a[5], set: a[2].name }); const v = says(a[3], a[5], a[2].name); return typeof v === 'string' ? { verdict: v, pen0: a[3].penLeft + a[3].gapLeft, advanceW: a[3].penRight - a[3].gapRight - a[3].penLeft - a[3].gapLeft } : v; } },
    OCRRender: { ...R, renderLine: (set, glyphs) => { drawn.push(glyphs.map(g => g.ch).join('')); return { glyphs: 0 }; }, pageMetrics: () => ({}), layoutLine: (set, t) => ({ missing: [], advanceW: wide(t) }) } });
  if (textPlaces) ctx.WordSource = { textPlaces, fitBar };
  const word = (span, x0) => ({ text: 'memo', x0, x1: x0 + 32, span });
  ctx.RedactionRefiner = { ...ctx.RedactionRefiner, neighboursFor: () => ({ source: 'ocr', left: word(spans[0], 100), right: word(spans[1], 200), spans }) };
  const v = await ctx.ocrTestHypothesis({ id: 'r', type: 'redaction', page: 1, x: 136, y: 36, w: 60, h: 18, bold: false, italic: false, refineInfo }, text);
  return { verdict: v?.verdict ?? null, calls, drawn, why: ctx.OCRHypothesisView.reasons.get('r') ?? null };
}
const WORD = { kind: 'word', edge: 136, inkEdge: 132, space: 4, spaces: 1, penSlack: 0.03, spaceErr: 0 }, NEXT = { ...WORD, edge: 196, inkEdge: 200 };
const refinedTo = (left, right) => ({ source: 'ocr', x: 136, w: 60, exact: true, left, right });

test('a word the refiner measured nothing from gives the pixel test no place', { skip }, async () => {
  // 30 px off and measured by nobody, it put every text a space after itself and contradicted the right one
  const both = (await asked({ refineInfo: refinedTo(WORD, NEXT) })).calls[0], right = (await asked({ refineInfo: refinedTo(null, NEXT) })).calls[0];
  assert.deepEqual([both.penLeft, both.penRight], [132, 200]); assert.deepEqual([right.penLeft, right.penRight], [null, 200]);
  const none = await asked({ refineInfo: refinedTo(null, null) });
  assert.deepEqual([none.verdict, none.calls.length, none.why], [null, 0, 'no pen on either side']);
  // what it said of the bar before somebody moved it says nothing about this one
  const moved = (await asked({ refineInfo: { ...refinedTo(null, null), x: 130 } })).calls[0]; assert.deepEqual([moved.penLeft, moved.penRight], [132, 200]);
});

test('a dash that touches the bar: the pixel test lays the text tight, then a space further on', { skip }, async () => {
  const dash = { ...WORD, kind: 'punct', reason: 'abuts', token: '–', edge: 132, space: 0, spaces: 0 };
  const spaced = await asked({ refineInfo: refinedTo(dash, NEXT), says: l => (l.gapLeft === 4 ? 'consistent' : 'contradicted') });
  assert.deepEqual([spaced.verdict, spaced.calls.map(c => c.gapLeft)], ['consistent', [0, 4]]);
  const tight = await asked({ refineInfo: refinedTo(dash, NEXT), says: () => 'consistent' }); assert.equal(tight.calls.length, 1, 'the first reading holds');
  const neither = await asked({ refineInfo: refinedTo(dash, NEXT) }); assert.deepEqual([neither.verdict, neither.calls.length], ['contradicted', 2]);
  const word = await asked({ refineInfo: refinedTo(WORD, NEXT) }); assert.equal(word.calls.length, 1, 'a word has one reading');
});

test('a comma the black may hide is laid with the text, and the rest of a word is not laid twice', { skip }, async () => {
  const two = { ...NEXT, edge: 192, spaces: 2, unsure: true };
  const comma = await asked({ refineInfo: refinedTo(WORD, two), says: (l, t) => (t.endsWith(',') ? 'consistent' : 'contradicted') });
  assert.deepEqual([comma.verdict, comma.calls.map(c => [c.text, c.gapRight])], ['consistent', [['Ann Lee', 8], ['Ann Lee,', 4]]]);
  const cut = { kind: 'fragment', hidden: 'ry', edge: 152, inkEdge: 132, space: 4 }, part = await asked({ refineInfo: refinedTo(cut, two) });
  assert.deepEqual(part.calls.map(c => [c.text, c.gapLeft, c.gapRight]), [['Ann Lee', 20, 8], ['Ann Lee,', 20, 4], ['Ann Lee', 4, 8]], 'never both sides at once');
});

test('another gap beside the text holds for all of it, and only one side is read another way', { skip }, async () => {
  // `Done.  [Olga Goldberg]/on Tuesday`: `Douglas Burns` is as wide, and with one space before it and one behind it its g stood where the other's shows (found by Carbon)
  const two = { ...WORD, kind: 'punct', reason: 'spaced', edge: 140, spaces: 2 }, slash = { ...NEXT, kind: 'punct', reason: 'abuts', token: '/', edge: 200, space: 0, spaces: 0 }, ok = (from, to) => ({ verdict: 'consistent', pen0: from, advanceW: to - from });
  const run = (left, right, says) => asked({ refineInfo: refinedTo(left, right), says });
  const both = await run(two, slash, l => (l.gapLeft === 4 && l.gapRight === 4 ? ok(136, 196) : 'contradicted')); assert.deepEqual([both.verdict, both.calls.map(c => [c.gapLeft, c.gapRight])], ['contradicted', [[8, 0], [8, 4], [4, 0]]]);
  // one side: it has to begin and to end at its neighbours, a third of a pixel and what they leave open aside
  const at = (from, to) => run(two, NEXT, l => (l.gapLeft === 8 ? 'contradicted' : ok(from, to)));
  assert.equal((await at(136, 192)).verdict, 'contradicted', 'it ends a space before its place'); assert.equal((await at(140, 196)).verdict, 'contradicted', 'it begins where the first reading had it');
  assert.equal((await at(136, 196)).verdict, 'consistent', 'a text a space wider does stand there'); assert.equal((await at(136.2, 196.3)).verdict, 'consistent');
  // and what the width rules out is not drawn: 60 px wide with one space on either side, 56 with two before it
  const drawn = async w => (await asked({ refineInfo: refinedTo(two, NEXT), wide: () => w })).calls.map(c => c.gapLeft); assert.deepEqual([await drawn(60), await drawn(56), await drawn(60.9)], [[8, 4], [8], [8]]);
  // so for a place the line gives
  const textPlaces = async () => ({ ways: [[0, 8, 16, 28, 36, 44, 52]], step: 0.16 }), placed = end => asked({ refineInfo: refinedTo(WORD, NEXT), textPlaces, fitBar: async (bar, texts) => texts.map(() => [[136, 144, 152, 164, 172, 180, end]]), says: l => (l.placed ? 'consistent' : 'contradicted') });
  assert.deepEqual([(await placed(196)).verdict, (await placed(190)).verdict], ['consistent', 'contradicted']);
  // with one neighbour only nobody knows where it ends
  const dash = { ...WORD, kind: 'punct', reason: 'abuts', token: '–', edge: 132, space: 0, spaces: 0 }, open = await run(dash, null, l => (l.gapLeft === 4 ? ok(136, 166) : 'contradicted')); assert.equal(open.verdict, 'consistent');
});

test('where no pair on the page shows its kerning, a text is laid plain too before it is contradicted', { skip }, async () => {
  const silent = { reg16: law(true, 0) }, run = (laws, says, more = {}) => asked({ refineInfo: refinedTo(WORD, NEXT), laws, says, ...more }), kerned = l => l.metrics.kerned;
  const both = await run(silent, l => (kerned(l) ? 'contradicted' : 'consistent')); assert.deepEqual([both.verdict, both.calls.map(kerned)], ['consistent', [true, false]]);
  assert.deepEqual((await run(silent, () => 'consistent')).calls.map(kerned), [true], 'the first holds'); assert.equal((await run(silent)).verdict, 'contradicted', 'neither does');
  assert.equal((await run(silent, l => (kerned(l) ? 'contradicted' : { verdict: 'consistent', pen0: 136, advanceW: 57 }))).verdict, 'contradicted', 'laid plain it ends three pixels before its place');
  // the page says it, or how its lines are laid
  for (const laws of [{ reg16: law(true, 3) }, { reg16: law(false, 3) }]) assert.equal((await run(laws)).calls.length, 1);
  const rows = ['another statement reached', 'several persons wanted answers', 'neither letter arrived monday', 'certain numbers changed places'].map((t, i) => Object.assign(laid(t, 100.2), { id: `t${i}` }));
  assert.equal((await run(silent, undefined, { rows })).calls.length, 1, 'a page a browser\'s rule lays');
  assert.equal((await run(silent, undefined, { textPlaces: async () => ({ ways: [[0, 8, 16, 28, 36, 44, 52]], step: 0.16 }), fitBar: async () => null })).calls.length, 1, 'a page Word printed');
});

test('where only a guess places the text, its letters contradict nothing', { skip }, async () => {
  const guess = { ...NEXT, edge: 192, spaces: 2, unsure: true }, at = (left, right, says) => asked({ refineInfo: refinedTo(left, right), says });
  const only = await at(null, guess); assert.deepEqual([only.verdict, only.why], [null, 'where the text stands is a guess']);
  assert.equal((await at(null, guess, () => 'consistent')).verdict, 'consistent', 'what fits there fits');
  assert.equal((await at(WORD, guess)).verdict, 'contradicted', 'the other side is known'); assert.equal((await at(null, NEXT)).verdict, 'contradicted');
});

test('letters the reader read in the gap are the hidden text\'s, a mark there can be the line\'s', { skip }, async () => {
  assert.deepEqual((await asked({ refineInfo: refinedTo(WORD, NEXT), gap: { text: 'L,', at: 180 } })).drawn, ['memo', 'memo', ',']);
});

test('on a printer\'s page the letters stand on its grid, every way they can, with a unit of room', { skip }, async () => {
  const wanted = [], ways = [[0, 8.3, 16, 28.3, 36, 44.3, 52.3], [0, 8, 16, 28.3, 36, 44.3, 52.3]], textPlaces = async (text, run, space) => { wanted.push([text, run.family, run.sizePt, space]); return { ways, step: 0.32 }; };
  const [call] = (await asked({ refineInfo: refinedTo(WORD, NEXT), textPlaces })).calls; assert.deepEqual(wanted, [['Ann Lee', 'Face', 12, 4]]);
  assert.equal(call.ways, ways); near(call.tolLeft, 0.03 + 0.02 + 0.32); near(call.spaceTol, 0.02 + 0.32); near(call.drift, 0.64 + 0.02); assert.equal(call.spaces, null);
  assert.equal((await asked({ refineInfo: refinedTo(WORD, NEXT), textPlaces: async () => null })).calls[0].ways, undefined, 'a page no printer laid');
  assert.equal((await asked({ refineInfo: refinedTo(WORD, NEXT), textPlaces: async () => { throw new Error('gone'); } })).calls[0].ways, undefined);
  const rows = ['another statement reached', 'several persons wanted answers', 'neither letter arrived monday', 'certain numbers changed places'].map((t, i) => Object.assign(laid(t, 100.2), { id: `t${i}` }));
  assert.equal((await asked({ refineInfo: refinedTo(WORD, NEXT), textPlaces, rows })).calls[0].ways, undefined, 'a page a browser\'s rule lays'); assert.equal(wanted.length, 1, 'nobody was asked');
  // a comma that may stand under the black too is not in the ways
  const two = { ...NEXT, edge: 192, spaces: 2, unsure: true }, comma = (await asked({ refineInfo: refinedTo(WORD, two), textPlaces })).calls; assert.deepEqual(comma.map(c => [c.text, c.ways]), [['Ann Lee', ways], ['Ann Lee,', null]]);
});

test('on a printed page a text is tried where the letters of its line put it, every way they allow', { skip }, async () => {
  const textPlaces = async () => ({ ways: [[0, 8, 16, 28, 36, 44, 52]], step: 0.16 }), one = [136.1, 144.1, 152.3, 164.2, 172.2, 180.1, 196.1], two = one.map(x => x + 0.2), wanted = [];
  const run = (says, places = [one, two], left = WORD) => asked({ refineInfo: refinedTo(left, NEXT), textPlaces, fitBar: async (bar, texts, about) => { wanted.push([texts.join('|'), about.places]); return places && texts.map(() => places); }, says });
  const won = await run(l => (l.placed && l.ways && Math.abs(l.penLeft - 136.3) < 1e-9 ? 'consistent' : 'contradicted')), last = won.calls.at(-1);
  assert.deepEqual([won.verdict, won.calls.length, wanted], ['consistent', 3, [[' Ann Lee ', true]]]); assert.deepEqual([last.gapLeft, last.penRight, last.text], [0, null, 'Ann Lee']);
  assert.equal(last.ways.length, 1); last.ways[0].forEach((x, k) => near(x, two[k] - 136.3)); near(last.tolLeft, 0.05);
  assert.equal((await run(() => 'contradicted')).verdict, 'contradicted'); for (const none of [[], null]) assert.equal((await run(() => 'contradicted', none)).calls.length, 1, 'a line that says nothing');
  wanted.length = 0; assert.equal((await run(() => 'consistent')).calls.length, 1); assert.equal(wanted.length, 0, 'the line is asked only for a text that is contradicted');
  // a dash read tight or spaced: the line is laid with either
  const dash = { ...WORD, kind: 'punct', reason: 'abuts', token: '–', edge: 132, space: 0, spaces: 0 }; await run(() => 'contradicted', [one], dash); assert.deepEqual(wanted.at(-1), ['Ann Lee | Ann Lee ', true]);
});

test('words in two faces beside the bar: each text is measured in both, the nearer counts, and no pixel verdict is given', { skip }, async () => {
  const spans = [line('memo', { start: 100, font: 'bold16' }), line('memo', { start: 200 })];
  spans.forEach((s, k) => { s.id = `s${k}`; Object.assign(s.ocr, { baseline: 50, top: 38, bot: 54, tol: 0, quant: false }); });
  const ctx = page({ laws: { reg16: law(false), bold16: law(false) }, boxes: spans });
  Object.assign(ctx, { ocrToolState: { sets: [] }, pvEnsureSets: async () => {}, pvSetsForBox: b => ({ primary: SETS[b.ocr?.font || 'reg16'], byName: new Map(Object.entries(SETS)) }), pvFaceOfSet: () => ({}), pvSpaceAdv: () => 4,
    pvPageInfo: () => ({ page: { w: 816, h: 1056 }, det: { objects: [{ type: 'box', x0: 136, y0: 36, x1: 196, y1: 54 }] } }),
    OCRHypothesis: { testHypothesis: () => assert.fail('judged') },
    OCRRender: { ...R, renderLine: () => ({ glyphs: 0 }), pageMetrics: () => ({}), layoutLine: (set, text) => ({ missing: [], advanceW: text.length * (set.name === 'bold16' ? 10 : 8) }) } });
  const word = (span, x0) => ({ text: 'memo', x0, x1: x0 + 32, span });
  ctx.RedactionRefiner = { ...ctx.RedactionRefiner, neighboursFor: () => ({ source: 'ocr', left: word(spans[0], 100), right: word(spans[1], 200), spans }) };
  const run = async (w, twoFaces, bold = false) => {
    const box = { id: 'r', type: 'redaction', page: 1, x: 136, y: 36, w, h: 18, bold, italic: false }; box.refineInfo = { x: 136, w, source: 'ocr', ...(twoFaces ? { twoFaces } : {}) };
    const m = await ctx.ocrMeasureWidths(box, ['Anna']); return [m.widths[0], m.face, twoFaces ? await ctx.ocrTestHypothesis(box, 'Anna') : null];
  };
  assert.deepEqual(await run(40, true), [40, 'reg16 or bold16', null]);
  assert.deepEqual(await run(32, true), [32, 'reg16 or bold16', null]);
  assert.equal(ctx.OCRHypothesisView.reasons.get('r'), 'the words beside the bar are in two faces');
  assert.deepEqual(await run(40, false), [32, 'reg16', null], 'one face: the bar\'s own');
});

test('kerning at the spaces: inside the name and to its neighbours, not across a change of face', { skip }, async () => {
  const kerned = line('28 Aug P x to be or not', { kern: SPACE_KERN });
  const ctx = page({ laws: { reg16: law(true) }, boxes: [kerned] });
  const box = { page: 1, refineInfo: { left: { kind: 'word', space: 4 }, right: { kind: 'word', space: 4 } } };
  const at = (left, right, b = box, l = law(true)) => ctx.hvKerning(b, kerned, SETS.reg16, l, left && { cp: left }, right && { cp: right });
  const k = await at({ c: '8' }, { c: 'A' });
  near(k.inside('Up Ann'), -0.9); near(k.inside('P Ann'), -1.5);
  near(k.before('Ann'), -0.9); near(k.before('Bob'), 0);
  near(k.after('UP'), -0.6 - 0.9); near(k.after('Up'), -0.9);
  // the space after a bold label is the label's
  near((await at({ c: ':', src: 'bold16' }, null)).before('Ann'), 0);
  // touching: the pair itself; at the bar's ink, or with no neighbour: nothing
  near((await at({ c: 'T' }, null, { page: 1, refineInfo: { left: { kind: 'punct', space: 0 } } })).before('om'), -1);
  near((await at({ c: '8' }, null, { page: 1, refineInfo: { left: { kind: 'ink', space: 4 } } })).before('Ann'), 0);
  near((await at({ c: '8' }, null, { page: 1 })).before('Ann'), 0);
  // a producer that did not kern
  near((await at({ c: '8' }, { c: 'A' }, box, law(false))).inside('P Ann'), 0);
});

test('a page whose word gaps stand plain is not kerned at its spaces, though its words are', { skip }, async () => {
  const plain = line('28 Aug P x to be or not');
  const ctx = page({ laws: { reg16: law(true) }, boxes: [plain] });
  const k = await ctx.hvKerning({ page: 1 }, plain, SETS.reg16, law(true));
  near(k.inside('P Ann'), 0);
});

test('where the law saw no kerned pair, the family\'s other pairs decide, on the page and then in the document', { skip }, async () => {
  const none = line('memo'), label = line('To', { kern: KERN, font: 'bold16' }), flat = line('To', { font: 'bold16' });
  const far = line('To', { kern: KERN, page: 2 });
  const kerned = async (boxes, seen) => (await page({ laws: { reg16: law(false, seen) }, boxes }).hvLaw({ page: 1 }, none, SETS.reg16)).kerned;
  assert.equal(await kerned([none, label], 0), true);
  assert.equal(await kerned([none, flat], 0), false);
  assert.equal(await kerned([none, far], 0), true);
  assert.equal(await kerned([none], 0), true, 'nothing in sight says: the face has pairs, and these producers kern');
  assert.equal(await kerned([none, label], 3), false, 'a law with evidence of its own stands');
});

test('a law that is "not kerned" by a tie has said nothing: the readings it compared tell', { skip }, async () => {
  // the regular face's pairs stand under the bar, or are too small to tell: both readings write every pen
  const tie = law(false, 2, { alternatives: [{ kerned: false, hit: 40 }, { kerned: true, hit: 40 }] });
  const plain = law(false, 2, { alternatives: [{ kerned: false, hit: 40 }, { kerned: true, hit: 31 }] });
  const bold = law(true, 3, { set: 'bold16', alternatives: [{ kerned: false, hit: 9 }, { kerned: true, hit: 12 }] });
  const none = line('memo');
  const ctx = (reg, boxes = [none]) => page({ laws: { reg16: reg, bold16: bold }, boxes });
  assert.equal(ctx(tie).hvKernEvidence(tie), 0); assert.equal(ctx(tie).hvKernEvidence(plain), -1); assert.equal(ctx(tie).hvKernEvidence(bold), 1);
  // the page's rule faces: the bold label's law speaks for the regular value
  assert.equal(ctx(tie).hvLawKerned(1, tie), true);
  assert.equal(ctx(plain).hvLawKerned(1, plain), false);
  // … and for the law a hidden name is laid with (the label's "To" is on the page)
  const label = line('To', { kern: KERN, font: 'bold16' });
  assert.equal((await ctx(tie, [none, label]).hvLaw({ page: 1 }, none, SETS.reg16)).kerned, true);
  assert.equal((await ctx(plain, [none, label]).hvLaw({ page: 1 }, none, SETS.reg16)).kerned, false);
});

// ── a page laid in two layers (producer-rule.js) ──
// Times-like widths in thousandths of an em at 16 px, pairs in px; the law as
// ocr-tool.js learns it: 1/1000-em widths, kerned, and the face's own tables
const W = { '-': 333.01, ',': 250, c: 443.85, p: 500, u: 500, l: 277.83, a: 443.85, e: 443.85, i: 277.83, t: 277.83, m: 777.83, s: 389.16, o: 500, n: 500, f: 333.01, r: 333.01, T: 610.84, A: 722.17, S: 556.15, M: 889.16, d: 500, h: 500, w: 722.17,
  '@': 920.9, '.': 250, '<': 563.96, '>': 563.96, ':': 277.83 };
const PX = 16 / 1000, PAIRS = { ff: -18.07 * PX, To: -69.82 * PX }, SPACED = { ' A': -55.18 * PX, ' T': -18.07 * PX };
const layered = set => ({ quant: 1000, scale: 1, kerned: true, kernable: 4, kern: new Map(), adv: new Map(), setSizePx: 16, set, space: 4, family: 'Face', tableKnown: true,
  spaceExact: 4, kernExact: new Map(Object.entries(PAIRS)), spacePairs: new Map(Object.entries(SPACED)) });
const TYPED = { name: 'reg16', sizePx: 16, byPhy: new Map([[0, Object.entries(W).map(([ch, w]) => ({ ch, phx: 0, adv: w * PX }))]]) };
// A read line of the page: laid from `start` by the page's rule, cut into the
// boxes line-boxes.js would make of it. parts: [[text, font, afterBar?]] in
// order, a part of null text is what a bar hides (its letters are laid, and
// not kept)
function layeredLine(ctx, id, start, parts, y = 0, gapW = null, rule = 'links') {
  const PR = ctx.OCRProducerRule, glyphs = [], text = parts.map(p => p[0] ?? p[3]).join('');
  let off = 0;
  for (const [shown, font, , hidden] of parts) {
    const t = shown ?? hidden;
    [...t].forEach((ch, k) => { if (ch !== ' ') glyphs.push({ ch, i: off + k, run: font, adv: W[ch] * PX, part: off, shown: shown != null, ...(gapW == null ? {} : { gapW }) }); });
    off += t.length;
  }
  const pens = PR.snapped(start, PR.tracks(glyphs, text, ctx.hvFaces(1), rule).P);
  glyphs.forEach((g, k) => { g.pen = pens[k]; });
  const boxes = [];
  off = 0;
  for (const [shown, font, afterBar] of parts) {
    const at = off, len = (shown ?? parts.find(p => p[0] == null)[3]).length;
    off += len;
    if (shown == null) continue;
    const lead = shown.length - shown.trimStart().length, own = glyphs.filter(g => g.part === at);
    const entries = own.map(g => ({ ch: g.ch, i: g.i - at - lead, pen: g.pen, adv: g.adv }));
    const cps = [...shown.trim()].map((c, k) => { const e = entries.find(x => x.i === k); return e ? { c, x: e.pen, w: e.adv } : { c, x: 0, w: 4 }; });
    boxes.push({ type: 'ocr', page: 1, lineId: id, text: shown.trim(), x: 0, y, h: 16, sizePt: 12, baseCharPositions: cps,
      ocr: { font, trusted: true, entries, at: at + lead, ...(afterBar ? { afterBar: true } : {}) } });
  }
  return boxes;
}
const wordAt = (box, text) => { const k = box.text.indexOf(text), e = box.ocr.entries.find(x => x.i === k), last = box.ocr.entries.find(x => x.i === k + text.length - 1); return { span: box, text, x0: e.pen, x1: last.pen + last.adv }; };
function layeredPage() {
  const ctx = page({ laws: { reg16: layered('reg16'), bold16: layered('bold16') } });
  const more = ['as soon as it is done','no moment on the mast','the other men said so', 'who is to draw on it'];
  const line = layeredLine(ctx, 'l1', 100.07, [['Sent to: ', 'bold16'], ['M. Anderson and Morse <', 'reg16'], [null, 'reg16', false, 'annie@moon.io'], ['> two streets on', 'reg16', true]]);
  const boxes = [...line, ...more.flatMap((t, k) => layeredLine(ctx, `m${k}`, 60.11 + k * 0.07, [[t, 'reg16']]))];
  ctx.utbState.boxes = boxes;
  return { ctx, label: line[0], value: line[1], after: line[2] };
}

test('a line is put together again from its boxes: a label in another face is part of the stretch, a bar ends it', { skip }, () => {
  const { ctx, label, value, after } = layeredPage();
  const line = ctx.hvLine(value);
  assert.equal(line.glyphs.length, label.ocr.entries.length + value.ocr.entries.length + after.ocr.entries.length);
  assert.deepEqual(Array.from(line.stretch(0)), [0, label.ocr.entries.length + value.ocr.entries.length]);
  assert.deepEqual(Array.from(line.stretch(line.glyphs.length - 1)), [label.ocr.entries.length + value.ocr.entries.length, line.glyphs.length]);
  assert.equal(line.text.slice(0, 31), 'Sent to: M. Anderson and Morse ');
  // a box that is not certified ends a stretch too, and gives no glyphs
  value.ocr.trusted = false;
  assert.equal(ctx.hvLine(label).glyphs.length, label.ocr.entries.length + after.ocr.entries.length);
});

test('a letter that is not proven ends a stretch and lends no pen, no pair and no face', { skip }, async () => {
  const ctx = page({ laws: { reg16: law(true) }, boxes: [line('memo')] });
  const [box] = ctx.utbState.boxes, whole = ctx.hvLine(box).glyphs.length, pens = ctx.ocrWordPens(box, 100, 132);
  assert.ok(pens, 'the word is placed while all its letters stand');
  box.ocr.entries.at(-1).unproven = true;
  const { glyphs } = ctx.hvLine(box);
  assert.equal(glyphs.length, whole - 1);
  // its first letter in doubt, the word's start is not known at all
  box.ocr.entries.at(-1).unproven = false; box.ocr.entries[0].unproven = true;
  assert.equal(ctx.ocrWordPens(box, 100, 132), null);
});

test('a doubtful letter in the middle of a word does not end it', { skip }, () => {
  // The letters before it place the word's start. Its end is where its last letter was read, good to an eighth
  const box = line('paper', { start: 100 }), ctx = page({ laws: { reg16: law(false) }, boxes: [box] }), end = box.ocr.entries.at(-1).pen + box.ocr.entries.at(-1).adv, whole = ctx.ocrWordPens(box, 100, end);
  near(whole.x1, end, 0.13);
  const doubt = line('paper', { start: 100 }); doubt.ocr.entries[2].unproven = true; const got = page({ laws: { reg16: law(false) }, boxes: [doubt] }).ocrWordPens(doubt, 100, end);
  near(got.x0, whole.x0, 0.13); near(got.x1, end, 0.13); near(got.slack, 0.125, 1e-6);
  // so left of a bar it is no part of a line that is laid again up to the bar (hvHole)
  const whole3 = (b) => { const c = page({ laws: { reg16: law(false) }, boxes: [b] }); return [...c.hvWordGlyphs(c.hvLine(b), b, 100, end, 1)]; };
  assert.deepEqual(whole3(box), [0, 4, true]); assert.deepEqual(whole3(doubt), [0, 1, false]);
});

test('the page says its rule, and the "<" before a bar is placed by label and value together', { skip }, () => {
  const { ctx, value } = layeredPage();
  const says = ctx.hvPageRule(1);
  assert.equal(says.rule(false), 'links');
  assert.ok(says.counts.links >= says.counts.rounded);
  const lt = wordAt(value, '<'), alone = ctx.ocrWordPens(value, lt.x0, lt.x1, { alone: true }), whole = ctx.ocrWordPens(value, lt.x0, lt.x1);
  near(alone.slack, 0.125);
  assert.ok(whole.slack < 0.06, `the stretch leaves ${whole.slack} open`);
  assert.ok(Math.abs(whole.x0 - lt.x0) <= 0.125 + 1e-9);
  assert.equal(whole.set, 'reg16');
});

test('a bar between two pens is a hole in its line: the hidden address fits, one as wide by its letters does not', { skip }, async () => {
  const { ctx, value, after } = layeredPage();
  const nb = { left: wordAt(value, '<'), right: wordAt(after, '>') };
  for (const w of [nb.left, nb.right]) w.pens = ctx.ocrWordPens(w.span, w.x0, w.x1);
  const box = { page: 1, x: nb.left.pens.x1, w: nb.right.pens.x0 - nb.left.pens.x1 };
  box.refineInfo = { source: 'ocr', exact: true, x: box.x, w: box.w, slack: nb.left.pens.slack + nb.right.pens.slack, left: { kind: 'punct', space: 0 }, right: { kind: 'punct', space: 0 } };
  const hole = await ctx.hvHole(box, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1);
  assert.equal(hole.rule, 'links');
  const fits = t => { const r = hole(t); return Math.abs(r.offset) <= r.slack + 1e-9; };
  assert.ok(fits('annie@moon.io'));
  assert.ok(!fits('annie@moon.it') && !fits('anni@moon.io'));
  assert.equal(hole('annie@moön.io'), null, 'a glyph the set lacks');
  // … and not the case to make: a bar moved since, an edge from the ink, no rule on the page
  assert.equal(await ctx.hvHole({ ...box, x: box.x + 1 }, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1), null);
  assert.equal(await ctx.hvHole({ ...box, refineInfo: { ...box.refineInfo, left: { kind: 'ink' } } }, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1), null);
  // a page of lines that do not hold together (their spaces stretched) has no rule
  // (read again: the page's boxes are others, which is what the kept rule is checked against)
  ctx.utbState.boxes = ctx.utbState.boxes.filter(b => b.lineId !== 'm0');
  for (const b of ctx.utbState.boxes) if (b.lineId !== 'l1') b.ocr.entries.forEach(e => { e.pen += e.i * 0.3; });
  assert.equal(ctx.hvPageRule(1).rule(false), null);
  assert.equal(await ctx.hvHole(box, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1), null, 'a page that was not laid in whole lines');
});

// ── a bar that opens its line ──
// six lines set from one margin, the last with its first two words under a bar
function marginPage(margin = 72.3, extra = []) {
  const ctx = page({ laws: { reg16: layered('reg16'), bold16: layered('bold16') } });
  const texts = ['as soon as it is done', 'no moment on the mast', 'the other men said so', 'who is to draw on it', 'To see is to draw it'];
  // rows 20 px apart: three lines, the barred one, two more; what else there is stands further down
  const rows = [100, 120, 140, 180, 200];
  const boxes = texts.flatMap((t, k) => layeredLine(ctx, `m${k}`, margin, [[t, 'reg16']], rows[k]));
  const barred = layeredLine(ctx, 'b', margin, [[null, 'reg16', false, 'Anna Morse'], [' states that it is so', 'reg16', true]], 160);
  for (const [k, [t, at, y]] of extra.entries()) boxes.push(...layeredLine(ctx, `x${k}`, at, [[t, 'reg16']], y ?? 300 + 20 * k));
  ctx.utbState.boxes = [...boxes, ...barred];
  return { ctx, after: barred[0] };
}

test('the start the page\'s lines share: far better known than a pen, and no one\'s where two are in reach', { skip }, () => {
  const { ctx } = marginPage();
  const bar = { page: 1, y: 160, h: 16, ink: { x0: 71.2, x1: 150 } };
  const col = ctx.ocrStartColumn(bar, 4);
  assert.equal(col.lines, 5);
  near(col.x, 72.3, col.slack + 1e-9);
  assert.ok(col.slack < 0.03, `five lines leave ${col.slack} open`);
  // the black must allow it: a bar whose black begins well after the margin, or far before it, has none
  assert.equal(ctx.ocrStartColumn({ ...bar, ink: { x0: 74.5, x1: 150 } }, 4), null);
  assert.equal(ctx.ocrStartColumn({ ...bar, ink: { x0: 60, x1: 150 } }, 4), null);
  assert.equal(ctx.ocrStartColumn({ page: 1, y: 160, h: 16 }, 4), null, 'a bar drawn by hand has no black to go by');
  // a second margin in reach, held by as many lines: the bar could open either
  const more = ['he is not in it so', 'it is not as soon', 'so the men do it', 'a man is on it too', 'to do it so soon'];
  assert.equal(marginPage(72.3, more.map(t => [t, 75.1])).ctx.ocrStartColumn(bar, 4), null);
  // … and held by one line only: the margin stands
  assert.equal(marginPage(72.3, [[more[0], 75.1]]).ctx.ocrStartColumn(bar, 4).lines, 5);
  // the barred line itself is on the list, and no start: its first letters are hidden
  assert.equal(ctx.hvStarts(1).length, 6); assert.equal(ctx.hvStarts(1).filter(s => s.ok).length, 5);
  // a line with a start of its own: the lines next to it start elsewhere, whatever stands in reach further off
  // (a label set flush right between two others, beside a margin five lines down hold)
  const label = marginPage(72.3, [[more[0], 61.4, 150], [more[1], 83.7, 170]]).ctx;
  assert.equal(label.ocrStartColumn(bar, 4), null, 'the line above and the line below start elsewhere');
  assert.ok(marginPage(72.3, [[more[0], 61.4, 150]]).ctx.ocrStartColumn(bar, 4), 'one of the two is enough');
});

test('a bar that opens its line is a hole with the margin for its left side', { skip }, async () => {
  const { ctx, after } = marginPage();
  const col = ctx.ocrStartColumn({ page: 1, y: 160, h: 16, ink: { x0: 71.2, x1: 150 } }, 4);
  const nb = { left: null, right: wordAt(after, 'states') };
  nb.right.pens = ctx.ocrWordPens(after, nb.right.x0, nb.right.x1);
  const box = { page: 1, x: col.x, w: nb.right.pens.x0 - 4 - col.x };
  box.refineInfo = { source: 'ocr', exact: true, x: box.x, w: box.w, slack: col.slack + nb.right.pens.slack, left: { kind: 'column', edge: col.x, slack: col.slack }, right: { kind: 'word', space: 4 } };
  const hole = await ctx.hvHole(box, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1);
  assert.ok(hole, 'the hole is made');
  const r = hole('Anna Morse');
  assert.ok(Math.abs(r.offset) <= r.slack + 1e-9, `${r.offset} within ${r.slack}`);
  assert.ok(r.slack < 0.1);
  const wrong = hole('Anne Morse'), short = hole('Ann Morse');
  near(wrong.offset, r.offset, 0.02);                                // a and e are as wide: the width cannot tell them apart
  assert.ok(Math.abs(short.offset) > 5);
});

test('a bar that opens a justified line, a mark behind it: the line\'s own space, or every text is off', { skip }, async () => {
  // laid by a rule that rounds nothing; the barred line's spaces are half as wide again
  // (on a grid of whole pixels, so that no rule that rounds lays them too)
  const coarse = set => ({ ...layered(set), quant: 16 }), ctx = page({ laws: { reg16: coarse('reg16'), bold16: coarse('bold16') } }), rule = 'kerned';
  const texts = ['as soon as it is done to me', 'no moment on the mast is so', 'the other men said so to me', 'who is to draw on it as it is', 'to see is to draw it on the mast'];
  const boxes = texts.flatMap((t, k) => layeredLine(ctx, `m${k}`, 72.3, [[t, 'reg16']], [100, 120, 140, 180, 200][k], null, rule));
  const barred = layeredLine(ctx, 'b', 72.3, [[null, 'reg16', false, 'Anna Morse'], [', as it is so to the men on it', 'reg16', true]], 160, 6.1, rule);
  ctx.utbState.boxes = [...boxes, ...barred];
  assert.ok(['kerned', 'exact'].includes(ctx.hvPageRule(1).rule(false)), `the page's rule: ${ctx.hvPageRule(1).rule(false)}`);
  const col = ctx.ocrStartColumn({ page: 1, y: 160, h: 16, ink: { x0: 71.2, x1: 150 } }, 4), nb = { left: null, right: wordAt(barred[0], ',') };
  nb.right.pens = ctx.ocrWordPens(barred[0], nb.right.x0, nb.right.x1);
  const box = { page: 1, x: col.x, w: nb.right.pens.x0 - col.x };
  box.refineInfo = { source: 'ocr', exact: true, x: box.x, w: box.w, slack: col.slack + nb.right.pens.slack, left: { kind: 'column', edge: col.x, slack: col.slack }, right: { kind: 'punct', reason: 'abuts', token: ',', space: 0 } };
  const hole = await ctx.hvHole(box, nb, TYPED, { quant: 16, scale: 1, kerned: true }, 1);
  assert.ok(hole.justified, 'the comma has no space to measure; the rest of the line says it is stretched');
  const right = hole('Anna Morse'), wrong = hole('Ann Morse');
  assert.ok(Math.abs(right.offset) <= right.slack + 1e-9, `${right.offset} within ${right.slack}`);
  assert.ok(Math.abs(wrong.offset) > 5);
});

// ── the spaces beside the text, asked of each text ──
// one line with a bar, on a page of lines laid alike; ri: the refiner's verdict on the two sides
function barredPage(parts, gapW = null, others = null) {
  const ctx = page({ laws: { reg16: layered('reg16'), bold16: layered('bold16') } });
  const more = others || ['as soon as it is done', 'no moment on the mast', 'the other men said so', 'who is to draw on it'];
  const line = layeredLine(ctx, 'l1', 100.07, parts, 0, gapW);
  ctx.utbState.boxes = [...line, ...more.flatMap((t, k) => layeredLine(ctx, `m${k}`, 60.11 + k * 0.07, [[t, 'reg16']], 20 + 20 * k, gapW == null ? null : gapW + 0.6 * k))];
  return { ctx, before: line[0], after: line[1] };
}
async function holeOf({ ctx, before, after }, wl, wr, left, right) {
  const nb = { left: wordAt(before, wl), right: wordAt(after, wr) };
  for (const w of [nb.left, nb.right]) w.pens = ctx.ocrWordPens(w.span, w.x0, w.x1);
  const box = { page: 1, x: nb.left.pens.x1 + 4, w: nb.right.pens.x0 - nb.left.pens.x1 - 8 };
  box.refineInfo = { source: 'ocr', exact: false, x: box.x, w: box.w, slack: nb.left.pens.slack + nb.right.pens.slack, left, right };
  return ctx.hvHole(box, nb, TYPED, { quant: 1000, scale: 1, kerned: true }, 1);
}
const fitsBy = (hole, t) => { const r = hole(t); return r && Math.abs(r.offset) <= r.slack + 1e-9 ? (r.reading ? r.reading.l.why || r.reading.r.why : 'first') : null; };

test('a dash that touches the bar may be set tight or spaced: each text is laid both ways', { skip }, async () => {
  const word = { kind: 'word', space: 4 }, dash = { kind: 'punct', reason: 'abuts', token: '-', space: 0 };
  // the page spaces its dash: the refiner read it as a hyphen, and the text fits by the other reading
  const spaced = await holeOf(barredPage([['he and ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], [' - no more of it is so', 'reg16', true]]), 'and', '-', word, dash);
  assert.equal(spaced.readings.length, 2);
  assert.equal(fitsBy(spaced, 'Anna Morse'), 'spaced-mark');
  assert.equal(fitsBy(spaced, 'Anna Morsea'), null); assert.equal(fitsBy(spaced, 'Anna Mors'), null);
  // … and set tight, by the first
  const tight = await holeOf(barredPage([['he and ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], ['-no more of it is so', 'reg16', true]]), 'and', '-', word, dash);
  assert.equal(fitsBy(tight, 'Anna Morse'), 'first');
  // a mark that only ever touches — a full stop after the text — is laid one way
  const stop = await holeOf(barredPage([['he and ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], ['. no more of it is so', 'reg16', true]]), 'and', '.', word, { kind: 'punct', reason: 'abuts', token: '.', space: 0 });
  assert.equal(stop.readings.length, 1);
  assert.equal(fitsBy(stop, 'Anna Morse'), 'first');
});

test('a word the bar may hide the rest of: with that rest, or as a whole word the list does not know', { skip }, async () => {
  const word = { kind: 'word', space: 4 }, part = { kind: 'fragment', hidden: 'tain', space: 4 };
  const under = await holeOf(barredPage([['the cap', 'reg16'], [null, 'reg16', false, 'tain Anna Morse'], [' sat on the mast', 'reg16', true]]), 'cap', 'sat', part, word);
  assert.equal(fitsBy(under, 'Anna Morse'), 'first');
  const whole = await holeOf(barredPage([['the cap ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], [' sat on the mast', 'reg16', true]]), 'cap', 'sat', part, word);
  assert.equal(fitsBy(whole, 'Anna Morse'), 'whole-word');
  assert.equal(fitsBy(whole, 'Anne Morsed'), null);
  // a second space the black asked for, or a comma it swallowed
  const two = { kind: 'word', space: 4, spaces: 2, unsure: true, reason: 'one-more-space' };
  const comma = await holeOf(barredPage([['the cap ', 'reg16'], [null, 'reg16', false, 'Anna Morse,'], [' sat on the mast', 'reg16', true]]), 'cap', 'sat', word, two);
  assert.ok(['first', 'comma'].includes(fitsBy(comma, 'Anna Morse')), 'a comma is as wide as a space');
  const spaces = await holeOf(barredPage([['the cap ', 'reg16'], [null, 'reg16', false, 'Anna Morse '], [' sat on the mast', 'reg16', true]]), 'cap', 'sat', word, two);
  assert.equal(fitsBy(spaces, 'Anna Morse'), 'first');
  assert.equal(fitsBy(spaces, 'Anna Mors'), null);
});

test('a bar in a justified line: the text is laid with the line\'s own space, and its spaces count', { skip }, async () => {
  const wide = { kind: 'word', space: 6.3 };
  const pg = barredPage([['he and the men who ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], [' sat on the mast so soon', 'reg16', true]], 6.3);
  assert.ok(pg.ctx.hvPageRule(1).rule(false), 'a page of justified lines has a rule');
  const hole = await holeOf(pg, 'who', 'sat', wide, wide);
  assert.equal(hole.justified, true);
  assert.equal(fitsBy(hole, 'Anna Morse'), 'first');
  assert.ok(Math.abs(hole('Anna Morse').space.mid - 6.3) < 0.05, 'the line says its space');
  // as wide by its letters, one space fewer: 6.3 px short
  assert.equal(fitsBy(hole, 'AnnatMorse'), null);
  assert.equal(fitsBy(hole, 'Anna Morsea'), null); assert.equal(fitsBy(hole, 'Ann Morse'), null);
  // a line with too few spaces in sight says nothing of its space
  const few = await holeOf(barredPage([['who ', 'reg16'], [null, 'reg16', false, 'Anna Morse'], [' sat on', 'reg16', true]], 6.3), 'who', 'sat', wide, wide);
  assert.equal(few, null);
});

test('a page no rule lays, whose words stand within a quarter pixel of exact advances and not within an eighth: said, as on a page exported more than once', { skip }, () => {
  const texts = ['another statement reached', 'several persons wanted answers', 'neither letter arrived monday', 'certain numbers changed places', 'mothers fathers sisters brothers',
    'hundred thousand million dollars', 'printed written spoken signed', 'western eastern northern southern'];
  // every other letter a sixth of a pixel further on: no word is one layout's to the lattice, each is to twice that
  const off = texts.map(t => { const l = laid(t, 100.2); l.ocr.entries.forEach((e, k) => { if (k % 2) e.pen = R.snapX(e.pen + 0.17); }); return l; });
  const says = page({ laws: { reg16: law(false) }, boxes: off }).hvPageRule(1);
  assert.equal(says.rule(false), null);
  const v = says.loosePens();
  assert.ok(v.words >= 20, `${v.words} long words`);
  assert.equal(v.loose, true, JSON.stringify(v)); assert.ok(v.tight < 0.95 * v.words && v.wide >= 0.95 * v.words);
  // a page laid exactly is not such a page; nor is one whose letters stand anywhere
  const plain = page({ laws: { reg16: law(false) }, boxes: texts.map(t => laid(t, 100.2)) }).hvPageRule(1).loosePens();
  assert.equal(plain.loose, false); assert.equal(plain.tight, plain.words);
  const wild = texts.map(t => { const l = laid(t, 100.2); l.ocr.entries.forEach((e, k) => { e.pen += (k % 3) * 0.5; }); return l; });
  assert.equal(page({ laws: { reg16: law(false) }, boxes: wild }).hvPageRule(1).loosePens().loose, false);
  // its lines still start at one place, known to what a snapped pen leaves open
  const at = (lines, bars = []) => { lines.forEach((l, k) => Object.assign(l, { lineId: `o${k}`, y: 100 + 20 * k, h: 16, w: 300 })); return page({ laws: { reg16: law(false) }, boxes: [...lines, ...bars] }); };
  const again = () => texts.map(t => { const l = laid(t, 100.2); l.ocr.entries.forEach((e, k) => { if (k % 2) e.pen = R.snapX(e.pen + 0.17); }); return l; });
  const bar = { page: 1, y: 160, h: 16, ink: { x0: 98.9, x1: 180 } }, col = at(again()).ocrStartColumn(bar, 4);
  assert.ok(Math.abs(col.x - 100.2) <= col.slack + 1e-9 && col.slack > 0.05 && col.slack <= 0.125 + 1e-9, JSON.stringify(col));
  assert.equal(at(wild.map(l => ({ ...l }))).ocrStartColumn(bar, 4), null, 'letters that stand anywhere give no start');
  // the lines beside it open with bars and show no start: the next ones are asked, not these
  const moved = again(); for (const k of [2, 4]) { for (const e of moved[k].ocr.entries) e.pen += 60; for (const c of moved[k].baseCharPositions) c.x += 60; }
  const opened = [2, 4].map(k => ({ id: `r${k}`, type: 'redaction', page: 1, x: 99, w: 55, y: 100 + 20 * k, h: 16 }));
  assert.equal(at(moved).ocrStartColumn(bar, 4), null, 'set in: the lines above and below start elsewhere');
  assert.ok(Math.abs(at(moved, opened).ocrStartColumn(bar, 4).x - 100.2) <= 0.126);
});

test('an incomplete first word needs a strict re-read and cannot fall back to ordinary widths', { skip }, async () => {
  const left = line('A\u25a1 by'), right = line('again', { start: 260 });
  for (const b of [left, right]) {
    b.lineId = 'one';
    Object.assign(b.ocr, { trusted: false, tol: 0, quant: false, phy: 0, residual: 0, fails: 1 });
  }
  const side = { kind: 'word', reason: 'word', space: 4, spaces: 1 };
  const bar = { type: 'redaction', page: 1, x: 150, w: 106, refineInfo: { source: 'ocr-tolerant', x: 150, w: 106, left: side, right: side } };
  const ctx = page({ laws: {}, boxes: [left, right, bar] });
  Object.assign(ctx, { ocrToolState: { sets: Object.values(SETS) }, pvPageInfo: () => null,
    pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvLacking: () => [], pvFaceOfSet: () => true, pvSpaceAdv: () => 4 });
  ctx.RedactionRefiner.neighboursFor = () => ({ source: 'ocr-tolerant', spans: [left, right],
    left: { span: left, x0: 120, x1: 140 }, right: { span: right, x0: 260, x1: 300 } });
  const ask = () => ctx.ocrMeasureWidths(bar, ['Test']);
  let visits = 0, result = null;
  ctx.WordSource = { fitBar: async (b, texts, options) => { visits++; assert.equal(typeof options.raster, 'function'); return result; } };
  assert.equal(await ask(), null);
  result = { writer: 'Word', offs: [0], slack: .135 };
  assert.equal(await ask(), null);
  result.strict = true;
  assert.equal((await ask()).lineLimit, .135);
  for (const [key, value] of Object.entries({ tol: 1, residual: 1, quant: true, phy: .5, fails: 2 })) {
    const original = right.ocr[key];
    right.ocr[key] = value;
    assert.equal(await ask(), null);
    right.ocr[key] = original;
  }
  assert.equal(visits, 3);
});

test('on a page no browser rule lays, the texts are laid into the bar\'s line by the page\'s own writer', { skip }, async () => {
  const L = line('seen by ', { start: 100 }), Rr = line('again today', { start: 260 }), asked = [];
  Object.assign(L, { id: 'l', y: 90, h: 16, w: 60, bold: false, italic: false }); Object.assign(Rr, { id: 'r', y: 90, h: 16, w: 90, bold: false, italic: false });
  L.ocr.baseline = Rr.ocr.baseline = 103;
  const bar = { id: 'b', type: 'redaction', page: 1, x: 160, w: 96, y: 89, h: 17, bold: false, italic: false };
  const side = (token, more = {}) => ({ kind: 'word', reason: 'word', token, space: 4, spaces: 1, partial: false, ...more });
  const ask = async (refine, answer, strings = ['One Name', 'Other', 'No\u2603']) => {
    const ctx = page({ laws: {}, boxes: [L, Rr, bar] });
    Object.assign(ctx, { ocrToolState: { sets: Object.values(SETS) }, pvPageInfo: () => null, pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvLacking: () => [], pvEnsureSets: async () => {}, pvFaceOfSet: () => true, pvSpaceAdv: () => 4 });
    ctx.RedactionRefiner.neighboursFor = () => ({ source: 'ocr', spans: [L, Rr], left: { span: L, text: 'by', x0: 148, x1: 164 }, right: { span: Rr, text: 'again', x0: 260, x1: 300 } });
    ctx.WordSource = answer && { fitBar: async (box, texts, o) => { asked.push({ texts, o }); return answer(texts); } };
    bar.refineInfo = refine && { exact: true, source: 'ocr', x: bar.x, w: bar.w, left: side('by'), right: side('again'), ...refine };
    return ctx.ocrMeasureWidths(bar, strings);
  };
  // every text goes with the blanks the refiner read beside it, and what comes back is how far off the line is
  const got = await ask({}, texts => ({ writer: 'Word, printed at 600 dpi', filled: true, slack: 0.14, offs: texts.map(t => (t === ' One Name ' ? 0.1 : /\u2603/.test(t) ? null : -0.94)) }));
  assert.deepEqual([...asked[0].texts], [' One Name ', ' Other ', ' No\u2603 ']);
  assert.deepEqual([asked[0].o.left, asked[0].o.right, asked[0].o.run.family, asked[0].o.run.sizePt], [L, Rr, 'Face', 12]);
  assert.equal(got.rule, 'Word, printed at 600 dpi'); assert.equal(got.justified, true);
  near(got.widths[0], bar.w); near(got.widths[1], bar.w - 0.8); assert.equal(got.widths[2], null);
  assert.ok(Math.abs(got.offsets[0]) <= got.slacks[0] && Math.abs(got.offsets[1]) > got.slacks[1]);
  // On a Word grid the error already includes rounding. Do not subtract
  // slack from the error or add the refiner's own uncertainty.
  const grid = await ask({ slack: .3 }, () => ({ writer: 'Word', strict: true, filled: false, slack: .135, offs: [.135, -.145, null] }));
  assert.equal(grid.lineLimit, .135);
  near(grid.widths[0], bar.w + .135);
  near(grid.widths[1], bar.w - .145);
  assert.equal(grid.widths[2], null);
  assert.equal(got.lineLimit, undefined);
  // a mark that touches the bar may stand spaced: both are asked, and the one that fits is said
  const dash = await ask({ left: { kind: 'punct', reason: 'abuts', token: '-', space: 0, spaces: 0 } }, texts => ({ writer: 'w', filled: null, slack: 0.14, offs: texts.map(t => (t === ' One Name ' ? 0 : 3)) }), ['One Name']);
  assert.deepEqual([...asked.at(-1).texts], ['One Name ', ' One Name ']);
  assert.equal(dash.justified, false); near(dash.widths[0], bar.w); assert.deepEqual([...dash.reads[0].why], ['spaced-mark']);
  // The refiner saw two pens, but one word sits beyond a gap.
  const tab = await ask({}, () => ({ writer: 'Word', why: 'tab', side: 'right' }), []);
  assert.deepEqual([tab.open, tab.openSide, tab.rule], ['tab', 'right', undefined]);
  // not asked: no such plugin, an edge that is ink, a bar moved since; and a line its writer's rule does not hold for keeps the width
  const n = asked.length;
  for (const [refine, answer] of [[{}, null], [{ right: { kind: 'ink' } }, () => assert.fail()], [{ x: 1 }, () => assert.fail()], [null, () => assert.fail()]]) assert.equal((await ask(refine, answer, []))?.rule, undefined);
  assert.equal(asked.length, n);
  const unknown = await ask({}, () => null, []);
  assert.deepEqual([unknown.rule, unknown.open, unknown.openSide], [undefined, undefined, undefined]);
  assert.equal(asked.length, n + 1);
});

test('a bar with letters on one side only: its paragraph is the second point, or the answer says why there is none', { skip }, async () => {
  const L = line('seen by ', { start: 100 }), asked = [];
  Object.assign(L, { id: 'l', y: 90, h: 16, w: 60, bold: false, italic: false });
  L.ocr.baseline = 103;
  const bar = { id: 'b', type: 'redaction', page: 1, x: 160, w: 96, y: 89, h: 17, bold: false, italic: false };
  const by = { kind: 'word', reason: 'word', token: 'by', space: 4, spaces: 1, partial: false };
  const ask = async (side, answer, refine = {}, strings = ['One Name', 'Other']) => {
    const ctx = page({ laws: {}, boxes: [L, bar] }), other = side === 'left' ? 'right' : 'left', word = { span: L, text: 'by', x0: 148, x1: 164 };
    Object.assign(ctx, { ocrToolState: { sets: Object.values(SETS) }, pvPageInfo: () => null, pvSetsForBox: () => ({ primary: SETS.reg16, byName: new Map(Object.entries(SETS)) }), pvLacking: () => [], pvEnsureSets: async () => {} });
    ctx.RedactionRefiner.neighboursFor = () => ({ source: 'ocr', spans: [L], left: null, right: null, [side]: word });
    ctx.WordSource = answer && { fitBar: async (box, texts, o) => { asked.push({ texts, o }); return answer(texts); } };
    bar.refineInfo = { exact: false, source: 'ocr', x: bar.x, w: bar.w, left: null, right: null, [side]: by, blocked: {}, remnants: [], margin: { left: false, right: true }, ...refine };
    return { got: await ctx.ocrMeasureWidths(bar, strings), other };
  };
  const answer = texts => ({ writer: 'Word, printed at 600 dpi', filled: true, far: 'end', slack: 0.14, offs: texts.map(t => (/One Name/.test(t) ? 0.1 : -0.94)) });
  // the bar closes its line: a blank before the text, none after it
  const closes = await ask('left', answer);
  assert.deepEqual([...asked.at(-1).texts], [' One Name', ' Other']);
  assert.deepEqual([asked.at(-1).o.left, asked.at(-1).o.right], [L, null]);
  assert.equal(closes.got.far, 'right'); assert.equal(closes.got.rule, 'Word, printed at 600 dpi'); assert.equal(closes.got.open, undefined);
  near(closes.got.widths[0], bar.w); near(closes.got.widths[1], bar.w - 0.8);
  // it opens its line: the other way round
  const opens = await ask('right', answer);
  assert.deepEqual([...asked.at(-1).texts], ['One Name ', 'Other ']);
  assert.equal(opens.got.far, 'left');
  // the paragraph does not say, or nobody knows who laid the page: a width as before, and why
  const ragged = await ask('left', () => ({ writer: 'w', why: 'ragged' }), {}, []);   // (the stub sets have no glyphs to add widths up from)
  assert.equal(ragged.got.open, 'ragged'); assert.equal(ragged.got.rule, undefined); assert.equal(ragged.got.far, undefined);
  assert.equal((await ask('left', null, {}, [])).got.open, 'page');
  // another bar beyond, or letters of the text past the ink: the line does not end with this bar, and it is not asked
  const n = asked.length;
  assert.equal((await ask('left', answer, { blocked: { right: true } }, [])).got.open, 'black');
  assert.equal((await ask('left', answer, { remnants: [{ side: 'right', text: 'n' }] }, [])).got.open, 'black');
  assert.equal(asked.length, n);
});
