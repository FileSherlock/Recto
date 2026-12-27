// Every name of the lists, in every face: as wide by the shaper's table as
// HarfBuzz sets it. Use Recto's shaper and faces with this checkout's lists.
//
//   node --test tests/plugins/redaction_matching/widths.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build, WEB } from '../../../tools/build.mjs';

const { plugins, generated } = build({ write: false }), at = (...p) => path.join(WEB, ...p);
const skip = !plugins.some(p => p.name === 'redaction_matching') ? 'plugin not installed' : !fs.existsSync(at('plugins', 'text_tool', 'shaping.js')) && 'the shaper and its faces are not here';

test('every name of the lists is as wide by the table as HarfBuzz sets it, in every face', { skip, timeout: 120000 }, async () => {
  const hb = await import(pathToFileURL(at('vendor', 'harfbuzz', 'index.mjs')).href);
  await import(pathToFileURL(at('plugins', 'text_tool', 'shaping.js')).href);
  const catalogue = JSON.parse(generated['fonts.json']), shaper = globalThis.ShapingCore.createShaper({ hb, catalogue, loadFont: async f => fs.readFileSync(at('assets', 'fonts', f)) });
  const plugin = new URL('../../../web/plugins/redaction_matching/', import.meta.url);
  const list = f => { const l = JSON.parse(fs.readFileSync(new URL(f, plugin), 'utf8')); return Array.isArray(l) ? l : Object.values(l).find(Array.isArray); }, all = v => [v ?? []].flat();
  const names = [...new Set(['names.json', 'contacts-businesses.json'].flatMap(list).flatMap(p => (typeof p === 'string' ? [p] : [...all(p.last), ...all(p.first).flatMap(f => all(p.last).map(l => `${f} ${l}`)), ...all(p.email)])).filter(Boolean))];
  assert.ok(names.length > 3000, `${names.length} names`);
  const files = [...new Set(catalogue.families.flatMap(f => Object.keys(f.files).filter(k => f.present[k]).map(k => f.files[k])))], how = { kern: true, ligatures: false };
  let shaped = 0, wrong = 0;
  for (const file of files) {
    const rec = await shaper.face(file);
    for (const name of names) {
      const t = shaper.tabled(rec, name, how);
      if (!t) { shaped++; continue; }
      const { glyphs } = shaper.shape(rec, name, how);
      wrong += glyphs.length !== t.n || glyphs.some((g, i) => g.gid !== t.gids[i] || g.advance !== t.advances[i]);
    }
  }
  // (a count and no name: this output is read in chats)
  assert.equal(wrong, 0);
  assert.ok(shaped < .01 * names.length * files.length, `${shaped} left to HarfBuzz`);
});
