// Check that the worker receives all fields from `whitenColored`,
// including the colour range, whitening map and lost ink. With just
// gray pixels and the `converted` field, the worker left 203 clusters (□) unread
// on recto-eval's colour pages. With all fields it left 114. Skip
// these tests if the plugin is absent.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WEB } from '../../../tools/build.mjs';

const DIR = path.join(WEB, 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(DIR, 'ocr-worker.js')) && 'plugin not installed';
const FIELDS = ['rgbQuant', 'converted', 'bandLo', 'bandHi', 'whitened', 'graphics', 'lost', 'rgb', 'shown', 'pens', 'penAt', 'pictures'];
const sample = (k, i) => k === 'graphics' ? [{ x0: 0, x1: 1, y0: 0, y1: 0 }] : k === 'pens' ? [[0, 0, 238, 9]] : k === 'pictures' ? [{ x: 3, y: 4 }] :
  new Uint8Array(k === 'rgbQuant' ? 256 : 2).fill(i);

test('the worker hands the engine every product of whitenColored', { skip }, async () => {
  const seen = [], posted = [];
  const self = { postMessage: m => posted.push(m) };
  const ctx = vm.createContext({
    self, importScripts() {}, console: { warn() {} },   // no library: the full ladder reads (reading.test.mjs has both ways)
    BlindOCR: {
      loadSets: async () => [{}],
      readPageAuto: async page => { seen.push(page); return { res: { lines: [], objects: [] }, pass: {} }; },
    },
    ocrSlimResult: r => r, ocrSlimPass: p => p,
  });
  vm.runInContext(fs.readFileSync(path.join(DIR, 'ocr-worker.js'), 'utf8'), ctx);
  const msg = { type: 'read', id: 1, w: 2, h: 1, gray: new Float32Array(2), setUrls: [], carry: 'none' };
  FIELDS.forEach((k, i) => { msg[k] = sample(k, i); });
  await self.onmessage({ data: msg });
  assert.equal(posted.at(-1).type, 'result', JSON.stringify(posted.at(-1)));
  for (const k of FIELDS) assert.deepEqual(seen[0][k], msg[k], `page.${k}`);
  // a grey page: none of them, and none invented
  await self.onmessage({ data: { type: 'read', id: 2, w: 2, h: 1, gray: new Float32Array(2), setUrls: [], carry: 'none' } });
  for (const k of FIELDS) assert.equal(k in seen[1], false, `page.${k} on a grey page`);
});

test('the adapter posts every product of whitenColored to the worker', { skip }, () => {
  const src = fs.readFileSync(path.join(DIR, 'ocr-tool.js'), 'utf8');
  const start = src.indexOf('function ocrWorkerRead(');
  assert.notEqual(start, -1, 'ocrWorkerRead is in ocr-tool.js');
  let depth = 0, end = src.indexOf('{', start);
  for (let i = end; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const ctx = vm.createContext({ ocrToolState: { workerSeq: 0 } });
  vm.runInContext(src.slice(start, end), ctx);
  const sent = [];
  const page = { w: 2, h: 1, gray: new Float32Array(2) };
  FIELDS.forEach((k, i) => { page[k] = sample(k, i); });
  ctx.ocrWorkerRead({ postMessage: m => sent.push(m) }, page, { setUrls: [], carry: 'none' });
  for (const k of FIELDS) assert.equal(sent[0][k], page[k], `message.${k}`);
});

test('a stored read keeps what a later look needs: moved pixels, and letters that are not proven', { skip }, () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(DIR, 'ocr-result.js'), 'utf8'), ctx);
  const line = { text: 'ab', font: 'times16', baseline: 20, top: 8, bot: 24, clean: true, set: { maxAsc: 13, maxDesc: 4, sizePx: 16 }, glyphs: [], fails: [], boxes: [],
    moved: [[99, 17, 254, 255]], entries: [{ i: 0, ch: 'a', pen: 10, adv: 7, unproven: false }, { i: 1, ch: 'b', pen: 17, adv: 8, clip: 40, visible: 2, unproven: true }] };
  const slim = r => JSON.parse(JSON.stringify(ctx.ocrSlimResult(r))), once = slim({ lines: [line], objects: [] });
  assert.deepEqual(once.lines[0].moved, [99, 17, 254, 255], 'one flat list');
  assert.deepEqual(once.lines[0].entries.map(e => e.unproven), [undefined, true]);
  assert.deepEqual(slim(once), once, 'a slim result slims to itself');
  assert.equal('moved' in slim({ lines: [{ ...line, moved: undefined }], objects: [] }).lines[0], false);
});

test('a stored read keeps the letters named at a bar beside the line, and why a letter is in doubt', { skip }, () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(DIR, 'ocr-result.js'), 'utf8'), ctx);
  const slim = r => JSON.parse(JSON.stringify(ctx.ocrSlimResult(r)));
  const line = { text: 'e', font: 'times16', baseline: 20, clean: true, set: { sizePx: 16 }, entries: [{ i: 0, ch: 'e', pen: 10, adv: 7, unproven: true, accent: true, also: 'é', score: 1 }],
    cut: [{ ch: 'g', pen: 30, adv: 8, unproven: true, also: 'q', under: true, clip: 20, visible: 6, shows: [30, 34] }, { ch: 'n', pen: 38, adv: 8, unproven: false, under: true }] };
  const once = slim({ lines: [line, { ...line, cut: [] }], objects: [] });
  assert.deepEqual(once.lines[0].cut, [{ ch: 'g', pen: 30, adv: 8, unproven: true, also: 'q' }, { ch: 'n', pen: 38, adv: 8 }]);
  assert.deepEqual(once.lines[0].entries, [{ i: 0, pen: 10, adv: 7, ch: 'e', unproven: true, accent: true, also: 'é' }]);
  assert.equal('cut' in once.lines[1], false);
  assert.deepEqual(slim(once), once, 'a slim result slims to itself');
});

test('a stored read keeps the ink at a bar that no letter of the line is', { skip }, () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(DIR, 'ocr-result.js'), 'utf8'), ctx);
  const slim = r => JSON.parse(JSON.stringify(ctx.ocrSlimResult(r))), line = { text: 'a', font: 'times16', baseline: 20, clean: true, set: { sizePx: 16 }, entries: [], frags: [318], tips: [[319, 322]] };
  const once = slim({ lines: [line, { ...line, frags: [], tips: undefined }], objects: [] });
  assert.deepEqual([once.lines[0].frags, once.lines[0].tips], [[318], [[319, 322]]]);
  assert.ok(!('frags' in once.lines[1]) && !('tips' in once.lines[1]));
  assert.deepEqual(slim(once), once, 'a slim result slims to itself');
});

test('a stored read keeps how each line was read, and a read that does not say it gains nothing', { skip }, () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(DIR, 'ocr-result.js'), 'utf8'), ctx);
  const slim = r => JSON.parse(JSON.stringify(ctx.ocrSlimResult(r)));
  const pool = { name: 'a+b', maxAsc: 13, maxDesc: 4, sizePx: 16, parts: [{ name: 'a', sizePx: 16 }, { name: 'b', sizePx: 14.66 }] };
  const plain = { text: 'ab', font: 'a+b', baseline: 20, top: 8, bot: 24, clean: true, set: { maxAsc: 13, maxDesc: 4, sizePx: 16 }, glyphs: [], fails: [], boxes: [], entries: [{ i: 0, ch: 'a', pen: 10, adv: 7 }, { i: 1, ch: 'b', pen: 17, adv: 8 }] };
  const line = { ...plain, set: pool, tol: 0, quant: true, union: true, inks: ['0,0,0', '135,135,135'], moved: [[9, 17, 1, 2], new Uint16Array([10, 17, 3, 4])],
    entries: [{ ...plain.entries[0], ink: '#878787' }, plain.entries[1]] };
  const bar = { text: '', font: null, baseline: null, top: 40, bot: 44, clean: false, set: null, fails: [], boxes: [], entries: [], fragOnly: true, tol: 0, quant: true, union: false };
  const once = slim({ lines: [line, bar], objects: [] }), [L, F] = once.lines;
  assert.deepEqual([L.tol, L.quant, L.union, L.inks, L.moved], [0, true, true, ['135,135,135'], [9, 17, 1, 2, 10, 17, 3, 4]]);
  assert.deepEqual(L.set, { maxAsc: 13, maxDesc: 4, sizePx: 16, sizes: { a: 16, b: 14.66 } });
  assert.deepEqual(L.entries.map(e => e.ink), ['#878787', undefined]);
  assert.deepEqual([F.fragOnly, F.top, F.bot], [true, 40, 44], 'a bar\'s leftover keeps its rows');
  assert.deepEqual(slim(once), once, 'a slim result slims to itself');
  // none of it where the read does not say it, and no pen where the only one is black
  const old = slim({ lines: [plain, { ...plain, inks: ['0,0,0'], fragOnly: false, set: { ...pool, parts: pool.parts.map(p => ({ ...p, sizePx: 16 })) } }], objects: [] }).lines;
  for (const l of old) {
    for (const k of ['tol', 'quant', 'union', 'inks', 'fragOnly', 'moved']) assert.equal(k in l, false, k);
    assert.equal('sizes' in l.set, false);
  }
  assert.deepEqual(JSON.parse(JSON.stringify([ctx.ocrSlimPass({ tol: 1, lookup: true }), ctx.ocrSlimPass(null)])), [{ tol: 1, quant: false, union: false, lookup: true }, { tol: 0, quant: false, union: false }]);
});
