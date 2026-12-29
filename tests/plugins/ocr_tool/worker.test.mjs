// ocr_tool's read worker gets the page whitenColored made — the colour law's
// band, the whitened map and the lost ink — not just the grays. Until
// 2026-10-11 only `converted` crossed: on recto-eval's colour pages the
// worker read 203 □ where the same engine on the whole page reads 114.
// Skipped when the plugin is not installed.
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
    self, importScripts() {},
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
  assert.deepEqual(once.lines[0].moved, [[99, 17, 254, 255]]);
  assert.deepEqual(once.lines[0].entries.map(e => e.unproven), [undefined, true]);
  assert.deepEqual(slim(once), once, 'a slim result slims to itself');
  assert.equal('moved' in slim({ lines: [{ ...line, moved: undefined }], objects: [] }).lines[0], false);
});
