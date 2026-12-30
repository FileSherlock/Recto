// Check the command-line interface that scripts and CI jobs depend on. Cover JSON
// structure, exit codes, errors, --text, --lang, --fail-on and schema.
//
//   node --test "tests/cli/*.test.mjs"

import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fx from './fixtures.mjs';

const CLI = path.join(fx.ROOT, 'tools', 'recto-cli.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-cli-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const file = name => {
  const f = path.join(dir, `${name}.pdf`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, fx.FIXTURES[name]());
  return f;
};
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* --text, help */ }
  return { code: r.status, stdout: r.stdout, json };
};

test('audit: one JSON object, the file named and hashed', () => {
  const f = file('coveredText');
  const r = run('audit', f, '--no-wordlist');
  assert.equal(r.code, 0);
  assert.equal(r.json.tool, 'recto-cli');
  assert.equal(r.json.command, 'audit');
  assert.equal(r.json.ok, true);
  assert.match(r.json.version, /^\d+\.\d+\.\d+$/);
  assert.equal(r.json.file.sha256, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
  assert.equal(r.json.summary.overall, 'critical');
  assert.equal(r.json.wordlists, null);
  for (const key of ['summary', 'producer', 'pdf', 'pages', 'documentFindings', 'bars', 'fixes', 'fonts', 'warnings']) assert.ok(key in r.json, key);
});

test('--compact prints one line', () => {
  const r = run('audit', file('cleanRedaction'), '--no-wordlist', '--compact');
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
});

test('--fail-on: exit 3 at or above the threshold, 0 below it', () => {
  assert.equal(run('audit', file('coveredText'), '--no-wordlist', '--fail-on', 'critical').code, 3);
  assert.equal(run('audit', file('cleanRedaction'), '--no-wordlist', '--fail-on', 'medium').code, 0);
  assert.equal(run('audit', file('cleanRedaction'), '--no-wordlist', '--fail-on=low').code, 3);
  assert.equal(run('profile', file('incrementalRedaction'), '--fail-on', 'medium').code, 3);
});

test('profile ranks covered text ahead of the earlier revision and enforces the higher severity', () => {
  const r = run('profile', file('incrementalWhiteOut'), '--fail-on', 'high');
  assert.equal(r.code, 3);
  assert.equal(r.json.findings[0].code, 'COVERED_TEXT');
  assert.ok(r.json.findings.some(f => f.code === 'PRIOR_REVISIONS'));
});

test('a light label cannot downgrade covered text to a design element', () => {
  const r = run('audit', file('labelledBar'), '--no-wordlist', '--fail-on', 'critical');
  assert.equal(r.code, 3);
  assert.equal(r.json.summary.overall, 'critical');
  assert.equal(r.json.bars[0].risk, 'critical');
  assert.equal(r.json.bars[0].findings[0].code, 'TEXT_UNDER_BAR');
  assert.equal(r.json.bars[0].design, undefined);
  const design = run('audit', file('designOnly'), '--no-wordlist', '--fail-on', 'critical');
  assert.equal(design.code, 0);
  assert.equal(design.json.bars[0].design, true);
  assert.equal(design.json.bars[0].risk, 'info');
});

test('neighbouring redaction marks and white-out do not leak through --text', () => {
  for (const name of ['neighbouringMarks', 'adjacentWhiteOut']) {
    const r = run('audit', file(name), '--text', '--no-wordlist');
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Here/);
    for (const word of fx.SECRETS) assert.equal(r.stdout.includes(word), false);
  }
});

test('errors: a JSON error object and exit 1 (2 for usage)', () => {
  const missing = run('audit', path.join(dir, 'nope.pdf'));
  assert.equal(missing.code, 1);
  assert.deepEqual([missing.json.ok, missing.json.error.code], [false, 'NOT_FOUND']);
  const text = path.join(dir, 'note.pdf');
  fs.writeFileSync(text, 'not a pdf at all');
  assert.equal(run('profile', text).json.error.code, 'NOT_PDF');
  fs.unlinkSync(text);
  for (const args of [['audit'], ['frobnicate'], ['audit', file('cleanRedaction'), '--lang', 'fr'],
                      ['audit', file('cleanRedaction'), '--fail-on', 'bogus'], ['audit', file('cleanRedaction'), '--pages', 'x']]) {
    const r = run(...args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.json.error.code, 'USAGE', args.join(' '));
  }
  const noList = run('audit', file('cleanRedaction'), '--wordlist', path.join(dir, 'none.txt'));
  assert.deepEqual([noList.code, noList.json.error.code], [1, 'NOT_FOUND']);
});

test('--text: a short summary for people', () => {
  const r = run('audit', file('coveredText'), '--no-wordlist', '--text');
  assert.equal(r.code, 0);
  assert.match(r.stdout.split('\n')[0], /^recto audit — coveredText\.pdf: overall risk CRITICAL, 2 bar\(s\)$/);
  assert.match(r.stdout, /p1_b1 \[critical\]/);
  assert.match(r.stdout, /fixes:/);
});

test('--lang de: German prose, the same codes and fields', () => {
  const r = run('audit', file('coveredText'), '--no-wordlist', '--lang', 'de');
  const f = r.json.bars[0].findings[0];
  assert.equal(f.code, 'TEXT_UNDER_BAR');
  assert.equal(f.title, 'Unter dem Balken liegt noch Text');
});

test('schema: every finding code, the fields of all commands', async () => {
  const { CATALOGUE } = await import('../../tools/cli/findings.mjs');
  const r = run('schema');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.findings.map(f => f.code).sort(), Object.keys(CATALOGUE).sort());
  assert.ok(r.json.profile && r.json.audit && r.json.triage);
  for (const f of r.json.findings) assert.ok(r.json.severities.includes(f.severity) && f.title && 'fix' in f, f.code);
  assert.equal(run('schema', 'audit').json.profile, undefined);
  assert.ok(run('schema', 'triage').json.triage);
});

test('triage counts invisible OCR as selectable text under a bar', () => {
  const f = file('scanWithOcr');
  const r = run('triage', f, '--fail-on', 'critical');
  assert.equal(r.code, 3);
  assert.equal(r.json.summary.textUnderBar, true);
  assert.equal(r.json.summary.vulnerable, true);
  assert.equal(r.json.counts.textUnderBars, 2);
  assert.match(run('triage', f, '--text').stdout, /VULNERABLE/);
});

test('triage fails incomplete directories and preserves successful reports', t => {
  const batch = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-batch-'));
  t.after(() => fs.rmSync(batch, { recursive: true, force: true }));
  fs.writeFileSync(path.join(batch, 'bad.pdf'), 'not a PDF');
  const failed = run('triage', batch, '--fail-on', 'high');
  assert.equal(failed.code, 1);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.error.code, 'BATCH_ERROR');
  assert.equal(failed.json.results[0].error.code, 'NOT_PDF');
  assert.equal(failed.json.summary.overall, null);
  fs.copyFileSync(file('scanWithOcr'), path.join(batch, 'good.pdf'));
  const mixed = run('triage', batch, '--fail-on', 'high');
  assert.equal(mixed.code, 1);
  assert.equal(mixed.json.ok, false);
  assert.equal(mixed.json.summary.overall, 'critical');
  assert.equal(mixed.json.summary.failedFiles, 1);
  assert.equal(mixed.json.summary.textUnderBarFiles, 1);
  assert.equal(mixed.json.results.length, 2);
  const text = run('triage', batch, '--text');
  assert.equal(text.code, 1);
  assert.match(text.stdout, /could not check 1 of 2/);
});

test('triage: single PDF and recursive directory batch mode without reading text', () => {
  const f = file('acrobatLowBarRedaction');
  file('cleanRedaction');
  const sub = path.join(dir, 'nested');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'pdftools.pdf'), fx.pdftoolsWspeRedaction());

  const one = run('triage', f);
  assert.equal(one.code, 0);
  assert.equal(one.json.command, 'triage');
  assert.equal(one.json.summary.widthIntact, true);
  assert.equal(one.json.redactor.tool, 'adobe_acrobat');
  assert.equal(run('triage', f, '--fail-on', 'high').code, 3);

  const flatBatch = run('triage', dir);
  assert.equal(flatBatch.code, 0);
  const recBatch = run('triage', dir, '--recursive');
  assert.equal(recBatch.code, 0);
  assert.equal(recBatch.json.summary.totalFiles, flatBatch.json.summary.totalFiles + 1);
  assert.ok(recBatch.json.summary.widthIntactFiles >= 2);

  const txt = run('triage', f, '--text');
  assert.match(txt.stdout, /WIDTH_INTACT/);
  assert.match(txt.stdout, /adobe_acrobat/);
});

test('help', () => {
  const r = run('help');
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^recto-cli \d/);
  assert.equal(run().code, 0);
});
