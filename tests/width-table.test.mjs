// The table Shaping.widths adds a width up from (text_tool/shaping.js, tabled)
// against HarfBuzz itself, glyph by glyph, in every face of the catalogue: the
// same glyphs, the same advances in font units, or the text is left to HarfBuzz.
//
//   node --test tests/width-table.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from '../tools/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hb = await import('../web/vendor/harfbuzz/index.mjs');
await import('../web/plugins/text_tool/shaping.js');
const catalogue = JSON.parse(build({ write: false }).generated['fonts.json']);
const { createShaper, PLAIN } = globalThis.ShapingCore;
const shaper = createShaper({ hb, catalogue, loadFont: async file => fs.readFileSync(path.join(ROOT, 'web', 'assets', 'fonts', file)) });
const files = [...new Set(catalogue.families.flatMap(f => Object.keys(f.files).filter(k => f.present[k]).map(k => f.files[k])))];
const OPTIONS = [true, false].flatMap(kern => [true, false].map(ligatures => ({ kern, ligatures })));

const show = t => Array.from({ length: t.n }, (_, i) => `${t.gids[i]}:${t.advances[i]}`).join(' ');
// → was the text added up? (and then as HarfBuzz sets it)
function same(rec, text, options, what) {
  const t = shaper.tabled(rec, text, options), sum = t && show(t);
  if (t) assert.equal(sum, shaper.shape(rec, text, options).glyphs.map(g => `${g.gid}:${g.advance}`).join(' '), `${what}, ${JSON.stringify(options)}: ${JSON.stringify(text)}`);
  return !!t;
}

test('every three letters of the pairs faces kern and join, in every face', { timeout: 120000 }, async () => {
  assert.ok(files.length >= 40, `${files.length} faces`);
  const set = [...'AVTYfilt., -\u20191\u00e9'];
  let shaped = 0;
  for (const file of files) {
    const rec = await shaper.face(file);
    for (const options of OPTIONS) for (const a of set) for (const b of set) for (const c of set) shaped += !same(rec, a + b + c, options, file);
  }
  assert.ok(shaped > 0, 'a face with ligatures leaves them to HarfBuzz');
});

test('long texts of every letter in the table, in every face', { timeout: 120000 }, async () => {
  const all = PLAIN.map(cp => String.fromCharCode(cp)), usual = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ      .,-\'\u2019\u00f6\u00df1234567890'];
  let seed = 20261224;
  const roll = n => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
  for (const file of files) {
    const rec = await shaper.face(file);
    for (const options of OPTIONS) for (const set of [all, usual]) for (let k = 0; k < 400; k++)
      same(rec, Array.from({ length: 1 + roll(40) }, () => set[roll(set.length)]).join(''), options, file);
  }
});

test('widths(): the same numbers with the letters or without them, and what the table lacks is shaped', async () => {
  const strings = ['AVATAR To. Wolf', 'office fjord', '12-34', 'caf\u00e9', 'cafe\u0301', '\u738b', 'soft\u00adhyphen', ''], base = { strings, size: 11.5, scale: 133.33, report: true };
  for (const family of ['Times New Roman', 'Calibri', 'Nimbus Sans']) for (const kerning of [true, false]) for (const ligatures of [true, false]) for (const more of [{}, { space_width: 5.25 }, { force_uppercase: true }]) {
    const request = { ...base, ...more, family, kerning, ligatures }, full = await shaper.widths(request), bare = await shaper.widths({ ...request, chars: false });
    const rec = await shaper.face(shaper.resolve(family, false, false)), blank = shaper.shape(rec, ' ', { kern: kerning }).glyphs[0].gid;
    assert.deepEqual(bare.face, full.face);
    strings.forEach((text, i) => {
      const own = more.force_uppercase ? text.toUpperCase() : text, letters = [...own], glyphs = text ? shaper.shape(rec, own, { kern: kerning, ligatures }).glyphs : [];
      let width = 0;
      const chars = glyphs.map(g => { const at = { c: letters[g.cluster], x: width }; width += g.gid === blank && more.space_width ? more.space_width : (g.advance / rec.upem) * 11.5 * (133.33 / 100); return at; });
      const missing = [...new Set(glyphs.filter(g => g.gid === 0).map(g => letters[g.cluster]))], what = `${family} ${JSON.stringify([text, kerning, ligatures, more])}`;
      assert.deepEqual(full.results[i], { text, width, ...(text ? { chars } : {}), missing }, what);
      assert.deepEqual(bare.results[i], { text, width, missing }, what);
    });
  }
  const calibri = await shaper.face('calibri.ttf');
  assert.equal(shaper.tabled(calibri, 'office', { kern: true, ligatures: true }), null, 'joined letters are no sum');
  assert.ok(shaper.tabled(calibri, 'office', { kern: true, ligatures: false }));
});
