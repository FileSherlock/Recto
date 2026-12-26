// Mixed-size small capitals on a synthetic indexed raster. Exercise the same
// bundle and automatic reader as the worker without a source PDF or a cache.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { WEB } from '../../../tools/build.mjs';

const dir = path.join(WEB, 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(dir, 'engine', 'blindocr.js')) && 'plugin not installed';

test('auto OCR finds a shared baseline at two sizes through an indexed palette', { skip }, async () => {
  const B = createRequire(import.meta.url)(path.join(dir, 'engine', 'blindocr.js'));
  const bundle = B.parseBundleDir(fs.readFileSync(path.join(dir, 'glyphs', 'glyphs.bin')));
  const sets = ['nimbusromlin942', 'nimbusromlin768', 'nimbusromlin686'].map(n => B.materializeSet(bundle, n));
  const w = 240, h = 105, gray = new Uint8Array(w * h).fill(255);
  const text = 'ABABABABABAB';
  function draw(index, x, y, ch) {
    const g = sets[index].byPhy.get(0).find(g => g.ch === ch && g.phx === 0);
    for (let i = 0; i < g.inkB.length; i++)
      gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = 5 * Math.round(g.inkB[i] / 5);
  }
  for (const y of [20, 43, 66]) [...text].forEach((ch, i) => draw(i % 2, 12 + 16 * i, y, ch));
  [...text].forEach((ch, i) => draw(2, 12 + 16 * i, 89, ch));
  const rgba = new Uint8Array(w * h * 4).fill(255);
  gray.forEach((v, i) => rgba.set([v, v, v], 4 * i));
  rgba.set([255, 20, 20], 0);
  const page = B.whitenColored({ w, h, gray }, rgba);
  const runs = [], carry = {}, ladder = B.blindPasses.slice();
  const { res, pass } = await B.readPageAuto(page, sets, { carry, onPass: p => runs.push(p) });
  assert.deepEqual(pass, { tol: 0, quant: true, union: true });
  assert.deepEqual(runs, [pass]);
  assert.deepEqual(B.blindPasses, ladder);
  assert.equal(carry.passes.size, 0, 'local font groups do not carry to another page');
  assert.deepEqual(res.lines.map(l => l.glyphs.map(g => g.ch).join('')), Array(4).fill(text));
  assert.ok(res.lines.every(l => l.clean));
  assert.equal(res.lines[3].font, 'nimbusromlin686');
  // Evidence elsewhere on the page cannot certify a damaged letter.
  const damaged = gray.slice();
  const pixel = damaged.findIndex(v => v < 100);
  damaged[pixel] = 180;
  const changed = rgba.slice();
  changed.set([180, 180, 180], 4 * pixel);
  const second = await B.readPageAuto(B.whitenColored({ w, h, gray: damaged }, changed), sets);
  assert.equal(second.pass.tol, 0);
  assert.equal(second.res.lines[0].clean, false);
  assert.ok(second.res.lines.slice(1).every(l => l.clean));

  // One short line alone is insufficient to choose a page-wide font pool.
  const crop = B.whitenColored({ w, h: 25, gray: gray.slice(0, w * 25) }, rgba.slice(0, w * 25 * 4));
  const tried = [];
  await B.readPageAuto(crop, sets, { onPass: p => tried.push(p) });
  assert.equal(tried[0], B.blindPasses[0]);
  const explicit = [{ tol: 0 }];
  const result = await B.readPageAuto(page, sets, { passes: explicit });
  assert.equal(result.pass, explicit[0]);
});
