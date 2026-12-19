// How a hidden text is measured beside a reader's line (web/plugins/ocr_tool/
// hypothesis-view.js): the set it is drawn in, the producer's law, the kerning
// at the spaces and at the bar's edges, and the neighbours' solved ends. The
// layout is the engine's own (render.js); the pixel view's helpers and the
// shaper are small stand-ins with numbers made up for the cases.
// Skipped when the plugin is not installed.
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
const law = (kerned, kernable = 1) => ({ quant: null, scale: 1, kerned, kernable, kern: new Map(kerned ? Object.entries(KERN) : []), adv: new Map(), setSizePx: 16, set: 'reg16', space: 4,
  spacePairs: new Map(kerned ? Object.entries(SPACE_KERN) : []) });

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
  vm.createContext(ctx);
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

test('a justified line, or a page whose words have starts of their own, is not chained', { skip }, () => {
  const even = [laid('one more line of text', 100.31), laid('and another one here', 100.03), laid('a third line of it', 100.4), laid('the fourth line here', 99.9)];
  const wide = laid('Anna B Muster <', 100.17, 4.6), x0 = wide.ocr.entries[wide.ocr.entries.length - 1].pen;
  // the page is laid in lines, this one's spaces are stretched: the word alone
  near(page({ laws: { reg16: law(false) }, boxes: [...even, wide] }).ocrWordPens(wide, x0, x0 + 7.1).slack, 0.125);
  // a page of such lines: nothing is chained, though one line would hold
  const b = laid('Anna B Muster <', 100.17), bx = b.ocr.entries[b.ocr.entries.length - 1].pen;
  const loose = ['one more line of text', 'and another one here', 'a third line of it'].map(t => laid(t, 100.2, 4.7));
  near(page({ laws: { reg16: law(false) }, boxes: [b, ...loose] }).ocrWordPens(b, bx, bx + 7.1).slack, 0.125);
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
  assert.equal(await kerned([none], 0), false);
  assert.equal(await kerned([none, label], 3), false, 'a law with evidence of its own stands');
});
