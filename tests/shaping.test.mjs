// web/plugins/text_tool/shaping.js against the recorded reference outputs:
// every widths case and every font-metrics table is replayed and must come out
// EQUAL — same HarfBuzz (14.4.0) on both sides, so equal to the last digit.
//
//   node --test tests/*.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from '../tools/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const GOLDEN = path.join(HERE, 'golden');

const hb = await import('../web/vendor/harfbuzz/index.mjs');
await import('../web/plugins/text_tool/shaping.js');                  // a classic script: defines globalThis.ShapingCore
const catalogue = JSON.parse(build({ write: false }).generated['fonts.json']);
const shaper = globalThis.ShapingCore.createShaper({
  hb, catalogue,
  loadFont: async file => fs.readFileSync(path.join(ROOT, 'web', 'assets', 'fonts', file)),
});

const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const readGz = file => JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));

// The largest numeric difference between two JSON values (Infinity when their shapes differ).
function largestDifference(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b ? 0 : Infinity;
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  if (JSON.stringify(ka) !== JSON.stringify(kb)) return Infinity;
  return ka.reduce((worst, k) => Math.max(worst, largestDifference(a[k], b[k])), 0);
}

test('the vendored HarfBuzz is the version the goldens were recorded with', () => {
  assert.equal(hb.versionString(), readJSON(path.join(GOLDEN, 'versions.json')).harfbuzz);
});

test('the generated font catalogue equals the recorded one (fonts-list.json)', () => {
  const golden = readJSON(path.join(GOLDEN, 'fonts-list.json'));
  assert.equal(catalogue.default, golden.default);
  assert.deepEqual(catalogue.families.map(({ hashes, ...f }) => f), golden.families);
});

test('the catalogue names MuPDF\'s faces first, then the Windows faces, each with its regular file', () => {
  const names = catalogue.families.map(f => f.family);
  for (const family of ['Nimbus Roman', 'Nimbus Sans', 'Nimbus Mono PS', 'Times New Roman', 'Courier New', 'Arial'])
    assert.ok(names.includes(family), family);
  assert.equal(names[0], 'Nimbus Roman');
  assert.deepEqual(catalogue.families.filter(f => !f.present.regular).map(f => f.family), []);
});

test('a face resolves through its family\'s styles, then the fallback family', () => {
  assert.equal(shaper.resolve('Nimbus Mono PS', false, false), 'NimbusMonoPS-Regular.otf');
  assert.equal(shaper.resolve('Nimbus Mono PS', true, false), 'NimbusMonoPS-Regular.otf');   // no bold file → the regular
  assert.equal(shaper.resolve('Times New Roman', true, false), 'timesbd.ttf');
  assert.equal(shaper.resolve('No Such Face', false, false), 'times.ttf');
});

test('widths with report: the face that measured, whether it stands in for another, the glyphs it lacks', async () => {
  const ask = (family, bold, strings = ['Ada']) => shaper.widths({ strings, family, bold, size: 12, scale: 100 * 96 / 72, report: true });
  const own = await ask('Times New Roman', true);
  assert.deepEqual(own.face, { file: 'timesbd.ttf', family: 'Times New Roman', style: 'bold', substitute: false });
  assert.deepEqual(own.results[0].missing, []);
  assert.deepEqual((await ask('Garamond', false)).face, { file: 'times.ttf', family: 'Times New Roman', style: 'regular', substitute: true });
  assert.equal((await ask('Nimbus Mono PS', true)).face.substitute, true, 'no bold file: the regular stands in');
  const cjk = await ask('Times New Roman', false, ['王小明', 'Ann']);
  assert.deepEqual(cjk.results.map(r => r.missing), [['王', '小', '明'], []]);
  // without report the answer is the recorded one, key for key
  const plain = await shaper.widths({ strings: ['Ada'], family: 'Times New Roman', size: 12, scale: 133 });
  assert.deepEqual(Object.keys(plain), ['results']);
  assert.deepEqual(Object.keys(plain.results[0]).sort(), ['chars', 'text', 'width']);
});

test('what a face says of letters side by side, as Word reads it', async () => {
  const face = (family, bold = false) => shaper.wordFace({ family, bold, italic: false }), thousandths = v => Math.round(v * 1000);
  const [times, calibri, tahoma] = [await face('Times New Roman'), await face('Calibri'), await face('Tahoma')];
  assert.equal(thousandths(times('m')), 778);
  assert.deepEqual([times.kern('A', 'V'), times.openKern('A', 'V'), times.kern('a', 'b'), times.kern(' ', 'A')].map(thousandths), [-129, -129, 0, -55]);
  assert.equal(times.ligature([...'fit'], 0), null);
  // Calibri joins f, t and i; behind a ligature the pair is its own
  const joined = [...'attic'], one = calibri.ligature(joined, 1);
  assert.deepEqual([one.n, thousandths(one.em), calibri.ligature(joined, 0), calibri.ligature([...'office'], 1).n], [3, 856, null, 3]);
  assert.equal(calibri.ligature([...'t.'], 0), null);
  // Tahoma kerns Arabic by GPOS and Latin by its old table: with ligatures on Word reads the first only
  assert.ok(tahoma.kern('T', 'y') < -.05);
  assert.equal(tahoma.openKern('T', 'y'), 0);
  assert.equal(await face('No Such Font'), null);
});

for (const name of readJSON(path.join(GOLDEN, 'widths', 'index.json'))) {
  test(`/widths ${name}`, async () => {
    const { request, response } = readGz(path.join(GOLDEN, 'widths', `${name}.json.gz`));
    const answer = JSON.parse(JSON.stringify(await shaper.widths(request)));
    assert.equal(largestDifference(answer, response), 0);
  });
}

for (const row of readJSON(path.join(GOLDEN, 'font-metrics', 'index.json'))) {
  test(`/font-metrics ${row.file}`, async () => {
    const { request, response } = readGz(path.join(GOLDEN, 'font-metrics', row.file));
    const answer = await shaper.fontMetrics(request);
    assert.equal(Object.keys(answer.kern).length, row.kern_pairs, 'kern pair count');
    assert.equal(largestDifference(JSON.parse(JSON.stringify(answer)), response), 0);
  });
}
