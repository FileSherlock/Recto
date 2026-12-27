// Synthetic printed forms, through the same font bundle and reader as the
// worker. The labels and the filled field have independent baselines.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { WEB } from '../../../tools/build.mjs';

const dir = path.join(WEB, 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(dir, 'engine', 'blindocr.js')) && 'plugin not installed';
const B = !skip && createRequire(import.meta.url)(path.join(dir, 'engine', 'blindocr.js'));
const bundle = !skip && B.parseBundleDir(fs.readFileSync(path.join(dir, 'glyphs', 'glyphs.bin')));
const names = ['tnrlin936', 'nimbussanslin853', 'tnrlin1361', 'tnrlin1704', 'times938'];
const sets = !skip && names.map(n => B.materializeSet(bundle, n));
const letters = line => line.glyphs.map(g => g.ch).join('');

function form(offset, { damage = false, indexed = false } = {}) {
  const w = 460, h = 200, gray = new Uint8Array(w * h).fill(255);
  function word(name, x, y, text, step) {
    const glyphs = sets[names.indexOf(name)].byPhy.get(0);
    for (const ch of text) {
      const g = glyphs.find(g => g.ch === ch && g.phx === 0);
      for (let i = 0; i < g.inkB.length; i++)
        gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = g.inkB[i];
      x += step;
    }
  }
  for (const y of [26, 53, 80, 107]) {
    word('tnrlin936', 10, y, 'APPLICATIONNUMBER', 15);
    word('nimbussanslin853', 302, y === 107 ? y + offset : y, 'BATCHONE', 12);
  }
  if (damage) gray[gray.findIndex((v, i) => i % w >= 315 && i / w > 94 && v < 80)] = 160;
  // A single heading in small capitals with large initials.
  word('tnrlin1704', 20, 142, 'AA', 24);
  word('tnrlin1361', 68, 142, 'BCDEFG', 20);
  if (!indexed) return { w, h, gray };
  // One field was filled in later through the plain (nonlinear) renderer.
  word('times938', 10, 176, 'SEVEN', 18);
  const rgba = new Uint8Array(4 * w * h).fill(255);
  gray.forEach((v, i) => rgba.set([v, v, v], 4 * i));
  rgba.set([255, 20, 20], 0);
  return B.whitenColored({ w, h, gray }, rgba);
}

test('gray forms and indexed forms keep offset values and mixed-size initials', { skip }, async () => {
  for (const [offset, indexed] of [[1, false], [-1, false], [2, true]]) {
    const runs = [];
    const { res, pass } = await B.readPageAuto(form(offset, { indexed }), sets, { onPass: p => runs.push(p) });
    assert.deepEqual(runs, [{ tol: 0, quant: indexed, union: true }]);
    assert.equal(pass, runs[0]);
    assert.ok(res.lines.every(l => l.clean));
    const field = res.lines.find(l => l.side);
    assert.equal(field.baseline, 107 + offset);
    assert.equal(letters(field), 'BATCHONE');
    assert.equal(letters(res.lines.find(l => l.baseline === 107)), 'APPLICATIONNUMBER');
    assert.equal(letters(res.lines.find(l => l.baseline === 142)), 'AABCDEFG');
    if (indexed) assert.equal(letters(res.lines.at(-1)), 'SEVEN');
  }
});

test('an incomplete offset field stays unread and weak evidence falls back', { skip }, async () => {
  const runs = [];
  const { res } = await B.readPageAuto(form(2, { damage: true }), sets, { onPass: p => runs.push(p) });
  assert.ok(runs.includes(B.blindPasses[0]));
  assert.ok(!res.lines.some(l => l.side));
  assert.ok(res.lines.some(l => !l.clean && l.fails.length));
});

test('a grayscale retry labels its tolerance and duplicate builds alone do not trigger it', { skip }, async () => {
  const w = 460, h = 280, gray = new Uint8Array(w * h).fill(255);
  function typeset(fonts) {
    gray.fill(255);
    for (let row = 0; row < 11; row++) for (let col = 0; col < 24; col++) {
      const x = 10 + 18 * col, y = 20 + 22 * row;
      const ch = String.fromCharCode(65 + (col + row) % 26);
      const g = fonts[col % 2].byPhy.get(0).find(g => g.ch === ch && g.phx === 0);
      for (let i = 0; i < g.inkB.length; i++)
        gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = g.inkB[i];
    }
  }
  const pair = sets.slice(0, 2);
  typeset(pair);
  const pixel = gray.findIndex((v, i) => i > w * 30 && i % w >= 12 && v > 0 && v < 100);
  gray[pixel]++;
  const runs = [];
  const { pass, res } = await B.readPageAuto({ w, h, gray }, pair, { onPass: p => runs.push(p.tol) });
  assert.deepEqual(runs, [0, 1]);
  assert.equal(pass.tol, 1);
  assert.ok(res.lines.every(l => l.clean && l.glyphs.length === 24));

  const duplicates = [pair[0], { ...pair[0], name: 'other-build' }];
  typeset(duplicates);
  const ordinary = await B.readPageAuto({ w, h, gray }, duplicates);
  assert.equal(ordinary.pass, B.blindPasses[0]);
});

test('the dash of a set that holds no letters comes with the letters of its size', { skip }, async () => {
  // a Word export: letters in a substituted face, the dash in the real one (8 samples: too few to be found by itself)
  const of = Object.fromEntries(['nimbusromlin942', 'nimbusromlin768', 'tnrsymlin942'].map(n => [n, B.materializeSet(bundle, n)]));
  const w = 460, h = 140, gray = new Uint8Array(w * h).fill(255);
  const put = (name, x, y, ch) => { const g = of[name].byPhy.get(0).find(g => g.ch === ch && g.phx === 0);
    for (let i = 0; i < g.inkB.length; i++) gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = g.inkB[i]; };
  for (const y of [26, 53, 80]) {
    [...'TARGETSEVEN'].forEach((ch, i) => put('nimbusromlin942', 10 + 15 * i, y, ch));
    put('tnrsymlin942', 190, y, '–');
    [...'SECTION'].forEach((ch, i) => put('nimbusromlin942', 228 + 15 * i, y, ch));
  }
  for (const y of [107, 125]) [...'SMALLERLETTERS'].forEach((ch, i) => put('nimbusromlin768', 10 + 13 * i, y, ch));
  // (a page of palette colours: there the sets found on the page are the only ones tried)
  const rgba = new Uint8Array(4 * w * h).fill(255);
  gray.forEach((v, i) => rgba.set([v, v, v], 4 * i));
  rgba.set([255, 20, 20], 0);
  const read = async sets => (await B.readPageAuto(B.whitenColored({ w, h, gray: gray.slice() }, rgba), sets, {})).res;
  const all = await read(Object.values(of));
  assert.ok(all.lines.every(l => l.clean), 'nothing is left unread');
  assert.equal(letters(all.lines[0]), 'TARGETSEVEN–SECTION');
  const without = await read([of.nimbusromlin942, of.nimbusromlin768]);
  assert.ok(without.lines.some(l => !l.clean), 'the letters\' own face has other dashes');
});
