// How wide the text under a digital page's bar is, and the letters to compare
// it with (measure.mjs): on invented pages whose words are known.
// Skipped when the plugin is not installed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../../../web/plugins/redaction_audit/measure.mjs', import.meta.url));
const skip = !fs.existsSync(FILE) && 'plugin not installed';
const engine = async () => {
  const fx = await import('../../cli/fixtures.mjs');
  await import('../../../web/plugins/webgl_mask/mask-core.js');
  const hb = await import('../../../web/vendor/harfbuzz/index.mjs');
  const { measurePage } = await import('../../../web/plugins/redaction_audit/measure.mjs');
  return { fx, measure: bytes => measurePage({ mupdf: fx.mupdf, hb, MaskCore: globalThis.MaskCore, bytes, page: 1 }) };
};
const widthOf = (bar, text) => [...text].reduce((w, c) => w + (bar.faces[0].chars[c] ?? NaN), 0);

test('a bar cut to its text: the hole is the text, in the letters the file carries', { skip }, async () => {
  const { fx, measure } = await engine();
  const { bars, width } = measure(fx.appliedRedaction());
  assert.equal(width, 595);
  assert.equal(bars.length, fx.SECRETS.length);
  for (const [i, bar] of bars.entries()) {
    const miss = widthOf(bar, fx.SECRETS[i]) - (bar.x1 - bar.x0);
    assert.ok(Math.abs(miss) <= Math.min(0.1, bar.tolerancePt), `bar ${i + 1} is ${miss.toFixed(3)} pt off its text`);
    assert.ok(bar.tolerancePt < 0.5);
    // the other text does not fit it
    assert.ok(Math.abs(widthOf(bar, fx.SECRETS[1 - i]) - (bar.x1 - bar.x0)) > bar.tolerancePt);
  }
});

test('nothing is measured where the text is still there, or on a scan; no text is reported', { skip }, async () => {
  const { fx, measure } = await engine();
  assert.deepEqual(measure(fx.blackOnBlack()).bars, []);
  assert.deepEqual(measure(fx.softEdgedBars()).bars, []);
  const out = JSON.stringify(measure(fx.appliedRedaction()));
  for (const word of [...fx.SECRETS, 'Kontakt', 'geehrter']) assert.equal(out.includes(word), false);
});

// Found by an examiner (2026-12-23): Word places every word by itself and
// writes no space between them. The gap before the bar is then in plain sight,
// and was taken for one more hidden space because a comma touched the bar.
test('a page set word by word: the space beside the bar is outside it', { skip }, async () => {
  const { fx, measure } = await engine();
  const { mupdf } = fx, size = 11;
  const font = new mupdf.Font('Arial', fs.readFileSync(new URL('../../../web/assets/fonts/arial.ttf', import.meta.url)));
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const wide = t => [...t].reduce((w, c) => w + font.advanceGlyph(font.encodeCharacter(c.codePointAt(0)), 0), 0) * size;
  const doc = new mupdf.PDFDocument(), res = doc.newDictionary(), fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font)); res.put('Font', fonts);
  let x = 72, text = '', hidden = null;
  for (const [word, spaced] of [['Dear', true], ['Mustermann', false], [',', true], ['many', true], ['thanks', true], ['and', true], ['kind', true], ['regards', true]]) {
    text += `BT /F1 ${size} Tf 1 0 0 1 ${x.toFixed(4)} 700 Tm <${hex(word)}> Tj ET `;
    if (word === 'Mustermann') hidden = [x, x + wide(word)];
    x += wide(word) + (spaced ? wide(' ') : 0);
  }
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, text));
  const page = doc.loadPage(0);
  page.createAnnotation('Redact').setRect([hidden[0], 842 - 709, hidden[1], 842 - 697.5]);
  page.applyRedactions(true, 0, 0, 0);
  const { bars } = measure(doc.saveToBuffer('').asUint8Array().slice());
  assert.equal(bars.length, 1);
  const [bar] = bars;
  assert.ok(Math.abs(bar.x0 - hidden[0]) < 0.05 && Math.abs(bar.x1 - hidden[1]) < 0.05, JSON.stringify([bar.x0, bar.x1, hidden]));
  assert.equal(bar.left?.space ?? 0, 0);
});
