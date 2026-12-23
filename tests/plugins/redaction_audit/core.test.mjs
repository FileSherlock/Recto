// core.test.mjs — verifies that redaction_audit's browser engine stays
// byte-identical to tools/cli/'s engine, and checks wordlist-parse.mjs,
// redactor.mjs and triage.mjs. Skipped when the plugin is not installed.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PLUGIN_DIR = path.join(ROOT, 'web/plugins/redaction_audit');
const skip = !fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json')) && 'plugin not installed';

const SHARED_MODULES = [
  'page-walk.mjs',
  'pdf-objects.mjs',
  'findings.mjs',
  'redactor.mjs',
  'analyze.mjs',
  'encoded-text.mjs',
  'edge-traces.mjs',
  'hidden-copies.mjs',
  'audit.mjs',
  'triage.mjs',
];

test('browser engine modules are byte-identical to tools/cli/', { skip }, () => {
  for (const file of SHARED_MODULES) {
    const cliBytes = fs.readFileSync(path.join(ROOT, 'tools/cli', file));
    const webBytes = fs.readFileSync(path.join(PLUGIN_DIR, 'engine', file));
    assert.equal(Buffer.compare(cliBytes, webBytes), 0, `${file} drifted between tools/cli/ and web/plugins/redaction_audit/engine/`);
  }
});

test('wordlist-parse.mjs matches tools/cli/wordlist.mjs rules without node:fs', { skip }, async () => {
  const { parseWordlistBytes, mergeWordlists } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, 'engine/wordlist-parse.mjs')).href
  );
  const utf8 = new TextEncoder().encode('3\nhaus/SN\n# comment\nstrasse\nZürich\n');
  const latin1 = Uint8Array.from(Buffer.from('gr\xfcn\n', 'latin1'));
  assert.deepEqual(parseWordlistBytes(utf8), ['haus', 'strasse', 'Zürich']);
  assert.deepEqual(parseWordlistBytes(latin1), ['grün']);
  const merged = mergeWordlists([
    { name: 'a.dic', bytes: utf8 },
    { name: 'b.txt', bytes: latin1 },
  ]);
  assert.deepEqual(merged.names, ['a.dic', 'b.txt']);
  assert.equal(merged.entries, 4);
  assert.deepEqual(merged.words.sort(), ['Grün', 'Haus', 'Strasse', 'Zürich', 'grün', 'haus', 'strasse'].sort());
});

test('plugin engine audits and triages fixtures cleanly with redactor fingerprinting and zero secret leakage', { skip }, async () => {
  const fx = await import('../../cli/fixtures.mjs');
  const hb = await import('../../../web/vendor/harfbuzz/index.mjs');
  const { auditDocument } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, 'engine/audit.mjs')).href
  );
  const { triageDocument } = await import(
    pathToFileURL(path.join(PLUGIN_DIR, 'engine/triage.mjs')).href
  );
  const out = auditDocument({
    mupdf: fx.mupdf,
    hb,
    bytes: fx.linkOverBar(),
    lang: 'de',
    words: ['Zoe Quax', 'Mustermann'],
    wordlistNames: ['test.txt'],
  });
  assert.equal(out.summary.overall, 'critical');
  assert.equal(out.bars[0].findings[0].code, 'LINK_UNDER_BAR');
  const json = JSON.stringify(out);
  assert.equal(json.includes('Zoe'), false);
  assert.equal(json.includes('zoe.quax'), false);

  const triage = triageDocument({
    mupdf: fx.mupdf,
    hb,
    bytes: fx.acrobatLowBarRedaction(),
    lang: 'en',
  });
  assert.equal(triage.redactor.tool, 'adobe_acrobat');
  assert.equal(triage.summary.widthIntact, true);
  assert.equal(triage.counts.lowBars, 1);
  assert.equal(JSON.stringify(triage).includes('Kontakt'), false);
});
