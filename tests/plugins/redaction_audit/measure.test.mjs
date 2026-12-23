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
