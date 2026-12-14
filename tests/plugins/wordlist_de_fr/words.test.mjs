// words.test.mjs — shape, license, screening and build-integration tests for
// the optional German / Swiss-German / French language pack plugin.
// Skipped when the plugin is not installed.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from '../../../tools/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..', '..', '..', 'web', 'plugins', 'wordlist_de_fr');
const skip = !fs.existsSync(path.join(PLUGIN, 'plugin.json')) && 'plugin not installed';
const words = skip ? [] : fs.readFileSync(path.join(PLUGIN, 'words-de-fr.txt'), 'utf8').split(/\r?\n/).filter(Boolean);

test('words-de-fr.txt ships with its license notice and appears in RECTO_ASSETS', { skip }, () => {
  assert.ok(fs.existsSync(path.join(PLUGIN, 'words-de-fr.LICENSE.txt')));
  const withIt = build({ write: false });
  assert.ok(withIt.assets['plugins/wordlist_de_fr/words-de-fr.txt']);
  const without = build({ write: false, absent: ['wordlist_de_fr'] });
  assert.equal(without.html.includes('plugins/wordlist_de_fr/'), false);
  assert.equal(Object.keys(without.assets).some(k => k.startsWith('plugins/wordlist_de_fr/')), false);
});

test('shape: >15k unique lowercase Latin/diacritic words, no non-Latin junk or broken 2-letter fragments', { skip }, () => {
  assert.ok(words.length > 15_000, `only ${words.length} words`);
  assert.equal(new Set(words).size, words.length, 'duplicates');
  assert.deepEqual(words.filter(w => !/^[a-zäöüßàâæçéèêëîïôœùûüÿ]+$/.test(w)), []);
  assert.deepEqual(words.filter(w => w.length === 1).sort(), ['y', 'à'].sort());
  for (const junk of ['www', 'http', 'pdf', 'nd', 'ux', 've', 'te', 'öf', 'qu', 'zh', 'ag', 'ch'])
    assert.equal(words.includes(junk), false, `junk/fragment "${junk}" must not be in word list`);
  for (const good of ['und', 'nicht', 'strasse', 'bundesamt', 'öffentlichkeitsgesetz', 'dans', 'avec', 'pour'])
    assert.equal(words.includes(good), true, `expected "${good}" in word list`);
});

test('wordlist-de-fr.js registers German, French and Swiss abbreviations when RedactionRefiner is present', { skip }, () => {
  const registered = [];
  const ctx = vm.createContext({
    RedactionRefiner: { addAbbreviations: list => registered.push(...list) },
  });
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(path.join(PLUGIN, 'wordlist-de-fr.js'), 'utf8'), ctx);
  for (const abbr of ['lic', 'iur', 'zhd', 'bzw', 'mme', 'chf', 'eidg'])
    assert.equal(registered.includes(abbr), true, `missing abbreviation "${abbr}"`);
});
