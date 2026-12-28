// The glyph sets' load on a slow connection: everybody who asks while it runs
// waits for it. A caller sent away at once took "no sets" for an answer and the
// matcher kept it, so on a first visit no bar was ever judged by its pixels.
//
//   node --test tests/plugins/ocr_tool/loading.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const FILE = new URL('../../../web/plugins/ocr_tool/pixel-view.js', import.meta.url);
const skip = !fs.existsSync(FILE) && 'plugin not installed';

function page(load) {
  const ctx = { console, setTimeout, clearTimeout, ocrToolState: { sets: null }, loads: 0,
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    PDFHooks: { on() {}, emit() {} }, state: {}, utbState: { boxes: [] }, setOcrStatus() {}, addEventListener() {}, MutationObserver: class { observe() {} disconnect() {} } };
  ctx.ocrLoadSets = async () => { ctx.loads++; await load(ctx); };
  ctx.window = ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), ctx, { filename: 'pixel-view.js' });
  return ctx;
}

test('whoever asks while the glyph sets load waits for them, and they load once', { skip }, async () => {
  let arrive;
  const ctx = page(async c => { await new Promise(done => { arrive = done; }); c.ocrToolState.sets = [{}]; });
  const seen = [], ask = async () => { await ctx.pvEnsureSets(); seen.push(!!ctx.ocrToolState.sets); };
  const all = [ask(), ask(), ask()];
  await new Promise(done => setTimeout(done, 5));
  assert.deepEqual(seen, [], 'nobody is answered before the sets are in');
  arrive();
  await Promise.all(all);
  assert.deepEqual(seen, [true, true, true]);
  assert.equal(ctx.loads, 1);
  await ctx.pvEnsureSets();
  assert.equal(ctx.loads, 1);
});

test('a load that fails lets everybody go, and the next one tries again', { skip }, async () => {
  let fail = true;
  const ctx = page(async c => { if (fail) throw new Error('offline'); c.ocrToolState.sets = [{}]; });
  await Promise.all([ctx.pvEnsureSets(), ctx.pvEnsureSets()]);
  assert.equal(ctx.ocrToolState.sets, null);
  assert.equal(ctx.loads, 1);
  fail = false;
  await ctx.pvEnsureSets();
  assert.equal(ctx.ocrToolState.sets.length, 1);
});

test('a pixel the reader proved the palette step moved is no difference in the pixel view', { skip }, () => {
  const ctx = page(async () => {});
  ctx.state.docHash = 'doc';
  const gray = new Float32Array(12).fill(255), own = { w: 4, h: 3, gray };
  gray[6] = 254;
  const seen = ctx.pvWithMoved(own, [[2, 1, 254, 255]]);
  assert.deepEqual([seen.converted[6], seen.bandLo[6], seen.bandHi[6]], [1, 254, 255]);
  assert.equal(own.converted, undefined, 'the page itself is left as it is');
  assert.equal(seen.converted.reduce((a, b) => a + b), 1);
  // a page worked out before its read came in is worked out again, any other is kept
  const kept = vm.runInContext('pixelView.pages', ctx);
  kept.set('doc|1', {}); kept.set('doc|2', {});
  ctx.ocrMovedPixels(1, [[2, 1, 254, 255]]);
  ctx.ocrMovedPixels(2, []);
  assert.deepEqual([...kept.keys()], ['doc|2']);
});
