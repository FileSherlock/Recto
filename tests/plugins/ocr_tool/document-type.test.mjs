// ocr_tool's document-type.js: what kind of document is open, from its first
// lines, what laid them, and the faces they are set in.
// Skipped when the plugin is not installed.
//
//   node --test tests/plugins/ocr_tool/document-type.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'plugins', 'ocr_tool', 'document-type.js');
const skip = !fs.existsSync(FILE) && 'plugin not installed';
const load = (ctx = {}) => { const c = vm.createContext({ ...ctx }); vm.runInContext(fs.readFileSync(FILE, 'utf8'), c); return c; };
const plain = v => JSON.parse(JSON.stringify(v));

test('an e-mail by its header, a Word document by its lines, typewriter letters by their face', { skip }, () => {
  const { judge } = load().OCRDocumentType, word = { source: 'word', writer: 'Word, printed at 600 dpi' };
  assert.deepEqual(plain(judge({ top: ['From: A', 'To: B', 'Subject: C'], rule: 'links' })), { kind: 'mail', by: null, browser: true });
  assert.deepEqual(plain(judge({ top: ['IN THE COURT', 'of somewhere'], source: word })), { kind: 'word', by: 'Word, printed at 600 dpi', browser: false });
  assert.equal(judge({ top: ['From: A', 'Sent: B'], source: word }).kind, 'mail', 'printed by Word, an e-mail all the same');
  assert.equal(judge({ top: ['To: whom it may concern', 'this is a letter'] }).kind, null, 'one label is no header');
  assert.equal(judge({ top: ['A statement', 'From: the start', 'To: the end'] }).kind, null, 'a header stands first');
  assert.equal(judge({ top: ['abc'], fixed: 1 }).kind, 'typed');
  assert.deepEqual(plain(judge({ top: ['abc'], rule: 'exact' })), { kind: 'page', by: null, browser: false });
  assert.deepEqual(plain(judge()), { kind: null, by: null, browser: false });
});

test('on the page: the first page with text speaks, a reader\'s lines before the PDF\'s own, and another document starts anew', { skip }, () => {
  const hooks = {}, box = (type, page, x, y, text, font = 'times16') => ({ type, page, x, y, h: 16, text, ocr: { font } }), utbState = { boxes: [] };
  const window = { PDFHooks: { on: (e, f) => { (hooks[e] ||= []).push(f); } } }, ctx = load({ window, utbState, hvPageRule: () => ({ rule: mono => (mono ? null : 'links') }) });
  const say = (e, d) => (hooks[e] || []).forEach(f => f(d)), type = () => plain(window.ocrDocumentType());
  assert.ok(ctx.OCRDocumentType);
  assert.equal(window.ocrDocumentType(), null);
  // the reader cut the first line in two at a bar; the PDF's own text is worse
  utbState.boxes = [box('ocr', 1, 90, 100, 'From:'), box('ocr', 1, 200, 101, '"'), box('ocr', 1, 90, 122, 'To:'), box('embedded', 1, 90, 100, 'Frorn;'), box('ocr', 2, 90, 100, 'more')];
  assert.deepEqual(type(), { kind: 'mail', by: null, browser: true });
  utbState.boxes = [box('ocr', 1, 90, 100, 'A report'), box('ocr', 1, 90, 122, 'on something')];
  say('document:source', { source: 'word', writer: 'an older Word' });
  assert.deepEqual(type(), { kind: 'word', by: 'an older Word', browser: false });
  say('document:opening');
  assert.equal(type().kind, 'page');
  utbState.boxes = [box('ocr', 1, 90, 100, 'typed text', 'cour13')];
  assert.equal(type().kind, 'typed');
});
