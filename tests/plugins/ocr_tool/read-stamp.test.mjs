// Check that the startup document's saved read matches ocrReadStamp in
// ocr-result.js. A changed engine, worker or glyph file invalidates the result
// and forces a new read.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build, WEB } from '../../../tools/build.mjs';

const PLUGIN = path.join(WEB, 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(PLUGIN, 'ocr-result.js')) && 'plugin not installed';
if (!skip) await import(pathToFileURL(path.join(PLUGIN, 'ocr-result.js')).href);   // a classic script: defines globalThis.ocrReadStamp
const stamp = assets => globalThis.ocrReadStamp(assets);

test('the stamp follows every file a read is made with, and nothing else', { skip }, () => {
  const assets = {
    'plugins/ocr_tool/engine/blindocr.js': 'aaaaaaaa', 'plugins/ocr_tool/glyphs/glyphs.bin': 'bbbbbbbb',
    'plugins/ocr_tool/ocr-worker.js': 'cccccccc', 'plugins/ocr_tool/ocr-tool.js': 'dddddddd', 'plugins/ocr_tool/box-rules.js': '99999999', 'plugins/ocr_tool/ocr-result.js': '88888888', 'plugins/ocr_tool/page-kind.js': '77777777',
    'plugins/ocr_tool/line-boxes.js': '66666666', 'core/pdf-document.js': '55555555', 'vendor/mupdf/mupdf.js': '44444444', 'vendor/mupdf/mupdf-wasm.wasm': '33333333', 'vendor/mupdf/LICENSE': '22222222', 'core/app.js': '11111111', 'vendor/harfbuzz/harfbuzz.wasm': '12121212',
    'plugins/ocr_tool/cache/x.json': 'eeeeeeee', 'plugins/text_tool/engine/x.js': 'ffffffff',
  };
  const base = stamp(assets);
  assert.equal(base, 'core/pdf-document.js:55555555 box-rules.js:99999999 engine/blindocr.js:aaaaaaaa glyphs/glyphs.bin:bbbbbbbb line-boxes.js:66666666 ocr-result.js:88888888 ocr-worker.js:cccccccc page-kind.js:77777777 vendor/mupdf/mupdf-wasm.wasm:33333333 vendor/mupdf/mupdf.js:44444444');
  for (const f of ['plugins/ocr_tool/engine/blindocr.js', 'plugins/ocr_tool/glyphs/glyphs.bin', 'plugins/ocr_tool/ocr-worker.js', 'plugins/ocr_tool/box-rules.js', 'plugins/ocr_tool/ocr-result.js', 'plugins/ocr_tool/page-kind.js',
    'plugins/ocr_tool/line-boxes.js', 'core/pdf-document.js', 'vendor/mupdf/mupdf.js', 'vendor/mupdf/mupdf-wasm.wasm'])
    assert.notEqual(stamp({ ...assets, [f]: '00000000' }), base, f);
  for (const f of ['plugins/ocr_tool/ocr-tool.js', 'plugins/ocr_tool/cache/x.json', 'plugins/text_tool/engine/x.js', 'vendor/mupdf/LICENSE', 'core/app.js', 'vendor/harfbuzz/harfbuzz.wasm'])
    assert.equal(stamp({ ...assets, [f]: '00000000' }), base, f);
  assert.equal(stamp(Object.fromEntries(Object.entries(assets).reverse())), base, 'the order of the map does not matter');
});

test('this site\'s stamp names every engine file and the glyph bundle', { skip }, () => {
  const { assets } = build({ write: false });
  const named = stamp(assets).split(' ').map(s => s.split(':')[0]);
  for (const f of fs.readdirSync(path.join(PLUGIN, 'engine'))) assert.ok(named.includes(`engine/${f}`), f);
  assert.ok(named.includes('glyphs/glyphs.bin'));
  for (const f of ['ocr-worker.js', 'line-boxes.js', 'core/pdf-document.js', 'vendor/mupdf/mupdf-wasm.wasm']) assert.ok(named.includes(f), f);
});

test('every shipped read was read with this site\'s engine and bundle', { skip }, () => {
  const { assets } = build({ write: false });
  const want = stamp(assets);
  const dir = path.join(PLUGIN, 'cache');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.ok(files.length, 'no shipped read');
  for (const f of files) {
    const { readWith } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.equal(readWith, want, `${f} would not replay: every visitor would read it live. Run tol0's node tools/recto-cache.mjs`);
  }
});
