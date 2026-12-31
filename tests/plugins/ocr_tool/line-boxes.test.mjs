// Check that line-boxes.js places each text segment at the measured positions,
// marks each unread band with □ and creates one redaction box per detected bar.
// Replay the saved read of five email pages from EFTA00434905 and use synthetic
// lines for other cases. Skip if the plugin is absent.
//
//   node --test tests/plugins/ocr_tool/line-boxes.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(HERE, '..', '..', '..', 'web', 'plugins', 'ocr_tool');
const FILE = path.join(PLUGIN, 'line-boxes.js');
const CACHE = path.join(HERE, 'fixtures', 'EFTA00434905-read.json');
const skip = !fs.existsSync(FILE) && 'plugin not installed';
let X, SET_FONTS, boxBetween;
if (!skip) {
  await import(pathToFileURL(FILE).href);           // a classic script: defines globalThis.OCRLineBoxes
  X = globalThis.OCRLineBoxes;
  const require = createRequire(import.meta.url);
  SET_FONTS = require(path.join(PLUGIN, 'engine', 'set-fonts.js'));
  ({ boxBetween } = require(path.join(PLUGIN, 'engine', 'blindocr.js')));
}
const opts = () => ({ setFonts: SET_FONTS, boxBetween });
const cached = () => JSON.parse(fs.readFileSync(CACHE, 'utf8'));
const allBoxes = data => data.pages.flatMap(pg => X.pageBoxes(pg.page, pg.res, pg.pass, opts()).boxes);

test('five pages of e-mail: a box per segment at the pens, the bars split the lines', { skip }, () => {
  const data = cached();
  const p1 = data.pages[0];
  const { boxes, tally } = X.pageBoxes(1, p1.res, p1.pass, opts());
  assert.deepEqual(tally, { lines: 54, clean: 54, cleanAt: { 0: 54 }, unread: 0, boxes: 3 });
  // line 1, `From: "[bar]"`: the bold label, then the regular quotes either
  // side of the bar — a box per face and per side, no separator space
  const [a, b, c] = boxes;
  assert.deepEqual([a.data.text, b.data.text, c.data.text], ['From:', '"', '"']);
  assert.deepEqual([a.data.fontFamily, a.data.bold, a.data.italic, a.data.sizePt], ['Times New Roman', true, false, 12]);
  assert.deepEqual([b.data.fontFamily, b.data.bold, c.data.bold], ['Times New Roman', false, false]);
  assert.equal(a.data.lineId, c.data.lineId);
  assert.equal(a.data.x, 76.75);                                      // the first pen, as measured
  assert.equal(a.data.color, null);                                   // clean: the type's own colour
  assert.deepEqual([a.ocr.clean, a.ocr.trusted, a.ocr.font, a.ocr.baseline], [true, true, 'timesbd16', 68]);
  // the box is placed so the renderer's baseline (y + h·0.85 − 1.3) is the measured one
  assert.ok(Math.abs(a.data.y + a.data.h * 0.85 - 1.3 - 68) < 1e-9);
  const bars = boxes.filter(s => s.data.type === 'redaction');
  assert.equal(bars.length, 3);
  for (const s of bars) assert.deepEqual(s.ink, { x0: s.data.x, x1: s.data.x + s.data.w });
  // a bar is exactly the reader's half-open box, [x0, x1) × [y0, y1)
  const objs = data.pages[0].res.objects.filter(o => o.type === 'box');
  for (const [i, s] of bars.entries())
    assert.deepEqual([s.data.x, s.data.y, s.data.w, s.data.h], [objs[i].x0, objs[i].y0, objs[i].x1 - objs[i].x0, objs[i].y1 - objs[i].y0]);
});

test('every segment: one position per character, rising, the text its line\'s', { skip }, () => {
  const data = cached();
  for (const pg of data.pages) {
    const { boxes } = X.pageBoxes(pg.page, pg.res, pg.pass, opts());
    const lines = new Map();
    for (const s of boxes.filter(s => s.data.type === 'ocr')) {
      const cps = s.data.baseCharPositions;
      assert.equal(cps.length, s.data.text.length, `${s.data.lineId}: ${s.data.text}`);
      for (let i = 1; i < cps.length; i++) assert.ok(cps[i].x >= cps[i - 1].x, `${s.data.lineId} rises at ${i}`);
      assert.equal(cps[0].x, 0);
      // the segments of a line, joined by the one separator the transcript has per bar, are the line
      lines.set(s.data.lineId, [...(lines.get(s.data.lineId) || []), s.data.text]);
    }
    pg.res.lines.forEach((L, i) => assert.equal(lines.get(`ocr_p${pg.page}_l${i + 1}`).join(' '), L.text));
  }
});

test('the document names its face: Courier New 9.75 pt, the body', { skip }, () => {
  const boxes = allBoxes(cached()).map(s => ({ ...s.data, ocr: s.ocr }));
  assert.equal(X.readIsWeak(boxes), false);
  assert.deepEqual(X.dominantTypography(boxes), { fontFamily: 'Courier New', sizePt: 9.75 });
});

test('the law is learned per set, from the clean lines\' own glyphs', { skip }, () => {
  const p1 = cached().pages[0];
  const inputs = X.lawInputs(p1.res);
  assert.deepEqual([...inputs.keys()].sort(), ['cour13', 'times16', 'timesbd16']);
  for (const [name, { sizePx, lines }] of inputs) {
    assert.ok(sizePx > 0 && lines.length > 0, name);
    for (const L of lines) for (const e of L.entries) assert.ok((e.src || name) === name && e.ch !== '□');
  }
});

// a made-up line: entries {i, ch, pen, adv, src?} and the text lineEntries wrote for them
const set = { maxAsc: 13, maxDesc: 4, sizePx: 16 };
function line(text, glyphs, more = {}) {
  let i = 0, pen = 100;
  const entries = [];
  for (const g of glyphs) {
    const at = text.indexOf(g.ch === 'ﬁ' ? 'fi' : g.ch, i);
    entries.push({ i: at, ch: g.ch, pen: g.pen ?? pen, adv: g.adv ?? 8, ...(g.src ? { src: g.src } : {}) });
    i = at + (g.ch === 'ﬁ' ? 2 : 1); pen = (g.pen ?? pen) + (g.adv ?? 8);
  }
  return { text, font: 'times16', baseline: 200, top: 186, bot: 204, phy: 0, clean: true, residual: 0, fails: [], boxes: [], set, entries, ...more };
}

test('a letter with fewer than three open pixels is written, and proves nothing', { skip }, () => {
  const doubt = L => { L.entries.at(-1).unproven = true; return L; };
  const read = L => X.pageBoxes(1, { lines: [L], objects: [] }, { tol: 0 }, opts()).boxes[0];
  // the mark goes to the character a bar would be measured from
  const word = read(doubt(line('Jean', [...'Jean'].map(ch => ({ ch })))));
  assert.equal(word.data.text, 'Jean');
  assert.deepEqual(word.data.baseCharPositions.map(c => !!c.unproven), [false, false, false, true]);
  assert.equal(word.ocr.trusted, true, 'three letters stand');
  // both characters of a ligature
  assert.deepEqual(read(doubt(line('ofi', [{ ch: 'o' }, { ch: 'ﬁ' }]))).data.baseCharPositions.map(c => !!c.unproven), [false, true, true]);
  // alone it is no evidence of the page's face; proven, one letter is
  assert.equal(read(line('J', [{ ch: 'J' }])).ocr.trusted, true);
  assert.equal(read(doubt(line('J', [{ ch: 'J' }]))).ocr.trusted, false);
  // and the producer's law is not learned from its pen
  const learned = X.lawInputs({ lines: [doubt(line('Jean', [...'Jean'].map(ch => ({ ch }))))] });
  assert.equal(learned.get('times16').lines[0].entries.map(e => e.ch).join(''), 'Jea');
});

test('an unread band is a red □ at its ink; an unclean line is orange', { skip }, () => {
  const res = { lines: [
    { text: '', font: null, baseline: 300, top: 290, bot: 305, fails: [120], boxes: [], set: null, entries: [] },
    line('ab', [{ ch: 'a' }, { ch: 'b' }], { clean: false, fails: [140] }),
  ], objects: [] };
  const { boxes, tally } = X.pageBoxes(3, res, { tol: 0 }, opts());
  assert.deepEqual(tally, { lines: 1, clean: 0, cleanAt: {}, unread: 1, boxes: 0 });
  assert.deepEqual([boxes[0].data.text, boxes[0].data.x, boxes[0].data.y, boxes[0].data.color], ['□', 120, 290, X.UNREAD_COLOR]);
  assert.deepEqual(boxes[0].ocr, { clean: false, unread: true });
  assert.deepEqual([boxes[1].data.color, boxes[1].ocr.clean, boxes[1].ocr.trusted, boxes[1].ocr.fails], [X.UNCLEAN_COLOR, false, false, 1]);
});

test('a ligature is one glyph and two letters; a union line takes its majority face', { skip }, () => {
  const res = { lines: [
    line('fit', [{ ch: 'ﬁ', adv: 9 }, { ch: 't' }]),
    line('Re: ok', [{ ch: 'R', src: 'timesbd16' }, { ch: 'e', src: 'timesbd16' }, { ch: ':', src: 'timesbd16' },
      { ch: 'o', pen: 140, src: 'times16' }, { ch: 'k', src: 'times16' }], { font: 'timesbd16+times16' }),
  ], objects: [] };
  const { boxes } = X.pageBoxes(1, res, { tol: 0, union: true }, opts());
  // the text keeps the letters; the positions mark the pair for a pixel renderer
  assert.equal(boxes[0].data.text, 'fit');
  const [f, i] = boxes[0].data.baseCharPositions;
  assert.deepEqual([f.c, f.lig, f.w, i.c, i.ligTail, i.x], ['f', 'ﬁ', 4.5, 'i', true, 4.5]);
  assert.deepEqual([boxes[1].data.fontFamily, boxes[1].data.bold], ['Times New Roman', true]);   // 3 of 5 glyphs bold
  assert.equal(boxes[1].ocr.union, true);
});

test('trusted: one letter at ±2 or better, three on a looser rung', { skip }, () => {
  const res = { lines: [line('a .', [{ ch: 'a' }, { ch: '.', pen: 120 }]), line('abc', [{ ch: 'a' }, { ch: 'b' }, { ch: 'c' }])], objects: [] };
  const at = tol => X.pageBoxes(1, res, { tol }, opts()).boxes.map(s => s.ocr.trusted);
  assert.deepEqual(at(2), [true, true]);
  assert.deepEqual(at(10), [false, true]);
  // a figure is a letterform; a line of marks alone — what a bar leaves of its line — is trusted where a line
  // with letters proved its set on the page, at ±2 or better, and never for dots and quotes
  const marks = (more = [], set) => ({ lines: [{ ...line('>', [{ ch: '>' }]), ...(set ? { set, font: set } : {}) }, line('.. `', [{ ch: '.' }, { ch: '.', pen: 110 }, { ch: '`', pen: 130 }]), line('12:30', [{ ch: '1' }, { ch: '2' }, { ch: ':' }, { ch: '3' }, { ch: '0' }]), ...more], objects: [] });
  const of = (res, tol) => X.pageBoxes(1, res, { tol }, opts()).boxes.map(s => s.ocr.trusted);
  assert.deepEqual(of(marks(), 0), [true, false, true]);                      // the figures prove the set, the `>` stands on it
  assert.deepEqual(of(marks(), 10), [false, false, true]);
  assert.deepEqual(of({ lines: marks().lines.slice(0, 2), objects: [] }, 0), [false, false], 'no line with letters: nothing backs the mark');
  assert.deepEqual(of(marks([], 'other16'), 0)[0], false, 'a mark in a set no line with letters proved');
});

const word = (text, more) => line(text, [...text].map(ch => ({ ch })), more);
const boxesOf = (lines, pass = { tol: 0 }) => X.pageBoxes(1, { lines, objects: [] }, pass, opts());

test('a line says its own tolerance: an exact line beside tolerant ones stays exact, and they are never exact', { skip }, () => {
  const lines = [word('exact', { tol: 0, quant: false, union: false }), word('loose', { tol: 2, quant: true, union: true }), word('near', { tol: 1, quant: true, union: false })];
  // whatever the page's pass was
  for (const pass of [{ tol: 0 }, { tol: 2, quant: true, union: true }]) {
    const { boxes, tally } = boxesOf(lines, pass);
    assert.deepEqual(boxes.map(b => [b.ocr.tol, b.ocr.quant, b.ocr.union]), [[0, false, false], [2, true, true], [1, true, false]]);
    assert.deepEqual([tally.clean, tally.cleanAt], [3, { 0: 1, 1: 1, 2: 1 }]);
  }
  // a line that does not say it has the page's
  assert.deepEqual(boxesOf([word('old')], { tol: 2, quant: true, union: true }).boxes.map(b => [b.ocr.tol, b.ocr.quant, b.ocr.union]), [[2, true, true]]);
});

test('marks alone are trusted only at the tolerance their font was proven at, or a looser one', { skip }, () => {
  const trusted = (mark, letters) => boxesOf([word('>', { tol: mark }), word('abc', { tol: letters })]).boxes[0].ocr.trusted;
  assert.deepEqual([trusted(0, 0), trusted(2, 0), trusted(2, 2), trusted(0, 2), trusted(1, 2)], [true, true, true, false, false]);
  // so is a stretch of an open line
  const open = tol => boxesOf([word('abc', { tol }), word('def', { tol: 0, clean: false, fails: [300] })]).boxes[1].ocr.trusted;
  assert.deepEqual([open(0), open(2)], [true, false]);
});

test('an open line read through another pen has no trusted stretch; a certified one is trusted', { skip }, () => {
  const read = more => boxesOf([word('abc', { tol: 0 }), word('def', { tol: 0, ...more })]).boxes[1];
  const open = { clean: false, fails: [300] }, inks = ['255,1,1'];
  assert.deepEqual([read(open).ocr.trusted, read({ ...open, inks }).ocr.trusted, read({ inks }).ocr.trusted], [true, false, true]);
  assert.equal(read({ ...open, inks }).data.color, X.UNCLEAN_COLOR);
  assert.deepEqual([read({ inks }).ocr.inks, 'inks' in read({}).ocr], [inks, false]);
  // an open line proves no font either
  assert.equal(boxesOf([word('>', { tol: 0 }), word('def', { tol: 0, ...open })]).boxes[0].ocr.trusted, false);
});

test('what a bar left of its row is no line and no □', { skip }, () => {
  const rest = { text: '', font: null, baseline: null, top: 290, bot: 305, fails: [], boxes: [], set: null, entries: [], fragOnly: true };
  const { boxes, tally } = boxesOf([rest, word('abc')]);
  assert.deepEqual(boxes.map(b => [b.data.text, b.data.lineId]), [['abc', 'ocr_p1_l2']]);       // the lines keep their numbers
  assert.deepEqual(tally, { lines: 1, clean: 1, cleanAt: { 0: 1 }, unread: 0, boxes: 0 });
  // a row that is open and no bar's leftover is said, as ever
  assert.equal(boxesOf([{ ...rest, fragOnly: false }]).tally.unread, 1);
});

test('ink at a bar that is no letter of a certified line is handed on, and the status line says it', { skip }, () => {
  const L = word('abc', { tol: 0, frags: [140], tips: [[139, 142]] });
  const { boxes, tally } = X.pageBoxes(1, { lines: [L, word('def', { tol: 0 })], objects: [] }, { tol: 0 }, { ...opts(), sx: 2 });
  assert.deepEqual(boxes.map(b => [b.data.text, b.ocr.clean, b.ocr.frags, b.ocr.tips]), [['abc', true, [280], [[278, 284]]], ['def', true, undefined, undefined]]);
  assert.equal(X.summary([tally]), '2 lines, 2 byte-clean, 1 with unread ink at a bar');
  // an open line is said to be open already
  assert.equal(X.summary([boxesOf([{ ...L, clean: false, fails: [9] }]).tally]), '1 lines, 0 byte-clean');
});

test('a pool of two sizes gives each word the size of its set, and each set\'s law its own', { skip }, () => {
  const glyphs = [...'big'].map(ch => ({ ch, src: 'times16' })).concat([...'low'].map((ch, i) => ({ ch, pen: 140 + 8 * i, src: 'times1466' })));
  const pool = { ...set, sizes: { times16: 16, times1466: 14.66 } }, parts = { ...set, parts: [{ name: 'times16', sizePx: 16 }, { name: 'times1466', sizePx: 14.66 }] };
  const fonts = { times16: { family: 'Times New Roman' }, times1466: { family: 'Times New Roman' } };
  for (const s of [pool, parts]) {                  // slim, and as the reader gives it
    const L = line('big low', glyphs, { set: s });
    const { boxes } = X.pageBoxes(1, { lines: [L], objects: [] }, { tol: 0 }, { ...opts(), setFonts: fonts });
    assert.deepEqual(boxes.map(b => [b.data.text, b.data.sizePt]), [['big', 12], ['low', 14.66 * 0.75]]);
    assert.deepEqual([...X.lawInputs({ lines: [L] })].map(([n, v]) => [n, v.sizePx]), [['times16', 16], ['times1466', 14.66]]);
  }
  // one size: one box, as before
  assert.equal(X.pageBoxes(1, { lines: [line('big low', glyphs)], objects: [] }, { tol: 0 }, { ...opts(), setFonts: fonts }).boxes.length, 1);
});

test('a set\'s law is learned from the lines of its lowest tolerance', { skip }, () => {
  const learned = lines => [...X.lawInputs({ lines })].map(([n, v]) => [n, Object.keys(v).sort().join(), v.lines.map(l => l.entries.map(e => e.ch).join(''))]);
  const lines = [word('loose', { tol: 2 }), word('exact', { tol: 0 }), word('near', { tol: 1 }), word('sharp', { tol: 0 }), word('other', { tol: 2, font: 'cour13' })];
  assert.deepEqual(learned(lines), [['times16', 'lines,sizePx', ['exact', 'sharp']], ['cour13', 'lines,sizePx', ['other']]]);
  // a read that does not say it: every certified line
  assert.deepEqual(learned([word('one'), word('two')])[0][2], ['one', 'two']);
});

test('the status line counts by each line\'s tolerance, over all pages', { skip }, () => {
  const unread = { text: '', font: null, baseline: 300, top: 290, bot: 305, fails: [120], boxes: [], set: null, entries: [] };
  const loose = boxesOf([word('ab', { tol: 2 }), word('cd', { tol: 1 }), unread], { tol: 2 }).tally, exact = boxesOf([word('ef', { tol: 0 }), word('gh', { tol: 0, clean: false, fails: [9] })]).tally;
  // the last page is not the document
  assert.equal(X.summary([loose, exact]), '4 lines, 1 byte-clean, 1 within ±1, 1 within ±2, 1 unread (□)');
  assert.equal(X.summary([exact, loose]), X.summary([loose, exact]));
  assert.equal(X.summary([boxesOf([word('ab')], { tol: 10 }).tally]), '1 lines, 0 byte-clean, 1 within ±10');
  const data = cached();
  assert.match(X.summary(data.pages.map(pg => X.pageBoxes(pg.page, pg.res, pg.pass, opts()).tally)), /^(\d+) lines, \1 byte-clean$/);
  assert.equal(X.summary([]), '0 lines, 0 byte-clean');
});

test('a line that is not certified: the stretches between its bars stand for themselves, a bullet aside', { skip }, () => {
  // `□   abc [bar] def [bar] g□i`, on a page whose clean line proves the set (a set object of its own, as in a cached read)
  const glyphs = text => [...text].map((ch, i) => ({ ch, pen: { 0: 100, 1: 140, 2: 148, 3: 156, 4: 240, 5: 248, 6: 256, 7: 340, 8: 348, 9: 356 }[i] }));
  const bars = [{ type: 'box', x0: 170, y0: 188, x1: 230, y1: 201 }, { type: 'box', x0: 270, y0: 188, x1: 330, y1: 201 }];
  const read = (text, more = {}, first = line('xyz', [{ ch: 'x' }, { ch: 'y' }, { ch: 'z' }], { set: { ...set }, baseline: 100, top: 86, bot: 104 })) =>
    X.pageBoxes(1, { spaceAdv: 4, lines: [first, line(text, glyphs(text), { clean: false, fails: [100], boxes: bars.map(b => [b.x0, b.x1]), ...more })], objects: bars }, { tol: 0 }, opts())
      .boxes.filter(s => s.data.type === 'ocr' && s.data.lineId !== 'ocr_p1_l1');
  const says = boxes => boxes.map(b => [b.data.text.replace(/\s+/g, ''), b.ocr.trusted, !!b.ocr.bullet]);
  assert.deepEqual(says(read('□abcdefg□i')), [['□abc', true, false], ['def', true, false], ['g□i', false, false]]);
  // the read stretches are written in the type's own colour, the doubtful one in the reader's orange
  assert.deepEqual(read('□abcdefg□i').map(b => b.data.color === X.UNCLEAN_COLOR), [false, false, true]);
  // a mark that stands close to the letters behind it is one of theirs
  const close = '□abcdefghi', tight = line(close, glyphs(close).map((g, i) => (i ? g : { ...g, pen: 131 })), { clean: false, fails: [131], boxes: bars.map(b => [b.x0, b.x1]) });
  assert.equal(says(X.pageBoxes(1, { spaceAdv: 4, lines: [line('xyz', [{ ch: 'x' }, { ch: 'y' }, { ch: 'z' }]), tight], objects: bars }, { tol: 0 }, opts()).boxes.filter(s => s.data.type === 'ocr').slice(1))[0][1], false);
  // ink of the line left over, a looser rung, or a set no clean line proves: nothing stands
  for (const boxes of [read('□abcdefg□i', { residual: 3 }), read('□abcdefg□i', { font: 'other16' })]) assert.ok(boxes.every(b => !b.ocr.trusted));
});

test('a weak read names no face', { skip }, () => {
  const box = (lineId, trusted) => ({ type: 'ocr', lineId, text: 'abc', fontFamily: 'Cambria', sizePt: 12, ocr: { clean: trusted, trusted } });
  assert.equal(X.dominantTypography([box('a', true), box('b', true)]), null);                     // under 3 certified lines
  assert.equal(X.dominantTypography([box('a', true), box('b', true), box('c', true), ...['d', 'e', 'f', 'g'].map(l => box(l, false))]), null);
  assert.deepEqual(X.dominantTypography([box('a', true), box('b', true), box('c', true), box('d', false)]), { fontFamily: 'Cambria', sizePt: 12 });
});

test('an underline is a rule from the baseline to the descent: the line splits where it starts and stops', { skip }, () => {
  // "see the link here": "the link" underlined by a rule 2 px under the baseline
  const L = line('see the link here', [{ ch: 's' }, { ch: 'e' }, { ch: 'e' }, { ch: 't', pen: 136 }, { ch: 'h' }, { ch: 'e' },
    { ch: 'l', pen: 168 }, { ch: 'i' }, { ch: 'n' }, { ch: 'k' }, { ch: 'h', pen: 208 }, { ch: 'e' }, { ch: 'r' }, { ch: 'e' }]);
  const rule = { type: 'rule', x0: 136, y0: 202, x1: 199, y1: 202 };
  const below = { type: 'rule', x0: 100, y0: 212, x1: 240, y1: 212 };           // a separator under the line: not an underline
  const { boxes } = X.pageBoxes(1, { lines: [L], objects: [rule, below] }, { tol: 0 }, opts());
  assert.deepEqual(boxes.map(b => [b.data.text, !!b.data.underline]), [['see', false], ['the link', true], ['here', false]]);
  // the page's rule rides on the box for the pixel view
  assert.deepEqual(boxes[1].ocr.underline, { x0: 136, x1: 200, y0: 202, y1: 202 });
  // a thin slice of a redaction box is the box's, not an underline
  const bar = { type: 'box', x0: 136, y0: 188, x1: 199, y1: 201 };
  const slice = { type: 'rule', x0: 136, y0: 202, x1: 199, y1: 203 };
  assert.equal(X.underlinedEntries(L, [bar, slice]).size, 0);
  // the glyphs' own feet along the baseline row ('ZzZE') are a rule to detectObjects, not an underline
  assert.equal(X.underlinedEntries(L, [{ type: 'rule', x0: 136, y0: 199, x1: 199, y1: 200 }]).size, 0);
  // a rule running on across the column under a heading is a separator
  assert.equal(X.underlinedEntries(L, [{ type: 'rule', x0: 100, y0: 202, x1: 700, y1: 202 }]).size, 0);
});

test('ink: a glyph read through a pen takes the pen\'s colour; one pen\'s run is one colour', { skip }, () => {
  // a 40 × 10 page: glyphs at 0, 8, 16 (red, the third only a lighter stroke) and 24 (black)
  const w = 40, h = 10, rgba = new Uint8ClampedArray(w * h * 4).fill(255), converted = new Uint8Array(w * h);
  const ink = (x, y, c, conv) => { const i = y * w + x; rgba.set(c, i * 4); converted[i] = conv ? 1 : 0; };
  for (let y = 2; y < 8; y++) {
    ink(2, y, [192, 0, 0], 1); ink(3, y, [192, 0, 0], 1);           // fully covered red
    ink(10, y, [192, 0, 0], 1);
    ink(18, y, [208, 64, 64], 1);                                   // the red pen at three quarters coverage
    ink(26, y, [0, 0, 0], 0); ink(27, y, [0, 0, 0], 0);            // black: never converted
  }
  ink(24, 5, [220, 120, 120], 1);                                   // a red overhang into the black glyph's cell
  const L = { text: 'abcd', baseline: 7, top: 0, bot: 9, clean: true, entries: [0, 8, 16, 24].map((pen, i) => ({ i, ch: 'abcd'[i], pen, adv: 8 })) };
  const res = { lines: [L], objects: [] };
  assert.equal(X.inkColours(res, { w, h, converted }, rgba), 3);
  assert.deepEqual(L.entries.map(e => e.ink ?? null), ['#c00000', '#c00000', '#c00000', null]);
  // a letter the reader read through another pen has its ink already, and the others on such a line are black
  const known = { ...L, entries: L.entries.map((e, i) => ({ ...e, ink: i ? undefined : '#123456' })) };
  assert.equal(X.inkColours({ lines: [known] }, { w, h, converted }, rgba), 2);
  assert.deepEqual(known.entries.map(e => e.ink ?? null), ['#123456', '#c00000', '#c00000', null]);
  const second = { ...L, inks: ['135,135,135'], entries: L.entries.map((e, i) => ({ ...e, ink: i ? undefined : '#878787' })) };
  assert.equal(X.inkColours({ lines: [second] }, { w, h, converted }, rgba), 0);
  assert.deepEqual(second.entries.map(e => e.ink ?? null), ['#878787', null, null, null]);
  // a black page (nothing converted) inks nothing
  assert.equal(X.inkColours({ lines: [{ ...L, entries: L.entries.map(e => ({ ...e, ink: undefined })) }] }, { w, h, converted: null }, rgba), 0);
});

test('a coloured run is its own box, in its colour; an uncertified line keeps the reader\'s orange', { skip }, () => {
  const L = line('a red word', [{ ch: 'a' }, { ch: 'r', pen: 116 }, { ch: 'e' }, { ch: 'd' }, { ch: 'w', pen: 148 }, { ch: 'o' }, { ch: 'r' }, { ch: 'd' }]);
  for (const e of L.entries.slice(1, 4)) e.ink = '#c00000';
  const { boxes } = X.pageBoxes(1, { lines: [L], objects: [] }, { tol: 0 }, opts());
  assert.deepEqual(boxes.map(b => [b.data.text, b.data.color]), [['a', null], ['red', '#c00000'], ['word', null]]);
  // so are gray, blue and black words of one line
  const three = line('a red word', L.entries.map(e => ({ ch: e.ch, pen: e.pen })), { inks: ['135,135,135', '5,99,193'] });
  three.entries.forEach((e, i) => { if (!i) e.ink = '#878787'; else if (i < 4) e.ink = '#0563c1'; });
  assert.deepEqual(boxesOf([three]).boxes.map(b => [b.data.text, b.data.color]), [['a', '#878787'], ['red', '#0563c1'], ['word', null]]);
  const unclean = X.pageBoxes(1, { lines: [{ ...L, clean: false }], objects: [] }, { tol: 0 }, opts()).boxes;
  assert.ok(unclean.every(b => b.data.color === X.UNCLEAN_COLOR));
});

test('on an image the size of a line is in the core\'s points, so that it comes back to the px it was read at', { skip }, () => {
  // A PDF page has 96/72 px per point, an image its width over 612, whatever it shows. With a fixed 0.75 the text of an
  // image 1000 px wide was drawn 23 % too large, and its spaces measured so
  const p1 = cached().pages[0], size = () => X.pageBoxes(1, structuredClone(p1.res), p1.pass, opts()).boxes[0].data.sizePt, had = globalThis.GEO;
  try {
    delete globalThis.GEO; const pdf = size();
    globalThis.GEO = { docPxPerPt: () => 96 / 72 }; assert.equal(size(), pdf);
    for (const w of [600, 1000, 1632]) { globalThis.GEO = { docPxPerPt: () => w / 612 }; assert.ok(Math.abs(size() * w / 612 - pdf / 0.75) < 1e-9, `${w} px`); }
  } finally { if (had === undefined) delete globalThis.GEO; else globalThis.GEO = had; }
});

// a page of OCR boxes for the paragraph detector: [text, x0, x1, baseline, sizePt?, more?] — a 7 px glyph a character
const page = rows => rows.map(([text, x0, x1, bl, sizePt = 12, more = {}], k) => {
  const h = 17, cps = [...text].map((c, i) => ({ c, x: i * 7, w: c === ' ' ? 4 : 7 }));
  return { type: 'ocr', page: 1, lineId: `l${k + 1}`, text, x: x0, w: x1 - x0, y: bl - (h * 0.85 - 1.3), h, sizePt, fontFamily: 'Times New Roman',
    baseCharPositions: cps, ocr: { baseline: bl, spaceAdv: 4 }, ...more };
});

test('paragraphs: word wrap joins full lines, a short line ends one; a list item hangs; a centred line', { skip }, () => {
  // a justified paragraph with a first-line indent (lines at the margin, stretched spaces), then a list item, then a centred line
  const boxes = page([
    ['Title', 380, 436, 100],
    ['aaa bbb ccc ddd', 144, 720, 140], ['eee fff ggg hhh', 96, 720, 158.4], ['iii jj', 96, 300, 176.8],
    ['• kkk lll', 120, 400, 210],
  ]);
  // the justified lines' gaps are wider than the last line's: spread their words over the line
  for (const b of boxes.slice(1, 3)) {
    let x = 0;
    b.baseCharPositions = [...b.text].map(c => { const cp = { c, x, w: c === ' ' ? 0 : 7 }; x += c === ' ' ? 60 : 7; return cp; });
  }
  // the bullet's text starts a tab further
  boxes[4].baseCharPositions = [{ c: '•', x: 0, w: 7 }, { c: ' ', x: 7, w: 17 }, ...[...'kkk lll'].map((c, i) => ({ c, x: 24 + i * 7, w: 7 }))];
  const P = X.paragraphs(boxes, { page: 1, w: 816 });
  assert.deepEqual(P.map(p => p.lines), [['l1'], ['l2', 'l3', 'l4'], ['l5']]);
  assert.deepEqual(P.map(p => p.align), ['center', 'justify', 'left']);
  assert.deepEqual([P[1].leftIndentPt, P[1].firstIndentPt], [0, 36]);
  assert.deepEqual([P[2].list, P[2].leftIndentPt, P[2].firstIndentPt], ['bullet', 36, -18]);
  // 18.4 px between baselines: 13.8 pt (two gaps pooled)
  assert.equal(P[1].leadingPt, 13.8);
});

test('paragraphs: one-line paragraphs with space after stay apart; a line in another face is another paragraph', { skip }, () => {
  // short lines on a page whose column a long line shows (within an inch of the mirrored margin)
  const boxes = page([['short one', 96, 300, 100], ['short two', 96, 280, 124], ['and three', 96, 290, 148], ['a long line further down the page', 96, 700, 300]]);
  assert.equal(X.paragraphs(boxes, { page: 1, w: 816 }).length, 4);
  // two full lines, the second bold: two paragraphs
  const two = page([['a full line of text here', 96, 716, 100], ['another full line', 96, 716, 118.4, 12, { bold: true }]]);
  assert.equal(X.paragraphs(two, { page: 1, w: 816 }).length, 2);
});
