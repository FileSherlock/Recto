// The undo stack and what a step holds, against the page's own scripts under
// Node: what a plugin derived from a box is no part of one, and a step that
// names its fields leaves the rest of the box alone — as every change of the
// Text panel's to a box that is no story does.
//
//   node tests/plugins/text_tool/undo.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const tool = new URL('../../../web/plugins/text_tool/', import.meta.url);
const skip = !fs.existsSync(new URL('plugin.json', tool)) && 'text_tool is not installed';

function open(box = {}) {
  const page = vm.createContext({
    document: { addEventListener() {}, getElementById: () => null }, structuredClone, renderBox() {},
    GEO: { docScale: () => 400 / 3 }, Shaping: { widths: async () => ({ results: [{ width: 4 }] }) },
  });
  page.window = page;
  for (const file of ['unified-text-box.js', 'undo.js', 'toolbar.js'])
    vm.runInContext(fs.readFileSync(new URL(file, tool), 'utf8'), page, { filename: file });
  const undo = page.utbUndo, bar = page.utbState.addBox({ type: 'redaction', x: 10, w: 100, ...box });
  const step = (change, { only, key } = {}) => { const token = undo.capture([bar], only); Object.assign(bar, change); undo.commit(token, 'step', key); };
  // every field of the box, but the face's own space, a cache kept under what it was measured for
  const whole = () => structuredClone(Object.fromEntries(Object.entries(bar).filter(([k]) => !/^nativeSpace/.test(k))));
  return { page, undo, bar, step, whole };
}

test('what a plugin derived from a box stays as it is now, whichever way the stack goes', { skip }, () => {
  const { undo, bar, step } = open();
  step({ color: '#ff0000' });
  const derived = { widths: { a: 100.1 }, widthFace: 'f', widthRule: 'r', widthHow: { lineLimit: 0.1 }, widthLoosePens: true, widthOpen: 'o', widthOpenSide: 'left',
    widthPitch: 8, widthError: 'e', shapedFace: { family: 'F' }, unshaped: 2, verdicts: { a: {} }, refineInfo: { x: 10, w: 100 } };
  Object.assign(bar, structuredClone(derived));
  const now = () => Object.fromEntries(Object.keys(derived).map(k => [k, bar[k]]));
  undo.undo();
  assert.equal(bar.color, null);
  assert.deepEqual(now(), derived);
  undo.redo();
  assert.equal(bar.color, '#ff0000');
  assert.deepEqual(now(), derived);
  step(structuredClone({ ...derived, unshaped: 3 }));
  assert.equal(undo.peek().depth, 1, 'and is no step by itself');
});

test('a step that names its fields leaves the rest of the box as it is by then', { skip }, () => {
  const { undo, bar, step } = open({ nameSettings: { on: [1] } });
  step({ nameSettings: { on: [1, 2] }, picked: 'x' }, { only: ['nameSettings', 'note'] });
  Object.assign(bar, { x: 12, fontFamily: 'Georgia', note: 'since' });
  undo.undo();
  assert.deepEqual([bar.nameSettings, bar.note, bar.x, bar.fontFamily], [{ on: [1] }, undefined, 12, 'Georgia'], 'a field it named that was not there is gone again');
  undo.redo();
  assert.deepEqual([bar.nameSettings, bar.x, bar.fontFamily], [{ on: [1, 2] }, 12, 'Georgia']);
  // a step without names puts the whole box back
  step({ x: 20 });
  bar.fontFamily = 'Arial';
  undo.undo();
  assert.deepEqual([bar.x, bar.fontFamily], [12, 'Georgia']);
});

test('such steps collapse like the others, and one that ends where it began is dropped', { skip }, () => {
  const { undo, bar, step } = open({ nameSettings: 'a' });
  const typed = v => step({ nameSettings: v }, { only: ['nameSettings'], key: 'typing' });
  typed('ab');
  typed('abc');
  assert.equal(undo.peek().depth, 1);
  undo.undo();
  assert.equal(bar.nameSettings, 'a');
  undo.redo();
  assert.equal(bar.nameSettings, 'abc');
  typed('a');
  assert.equal(undo.canUndo(), false);
});

test('every change of the Text panel\'s is undone and redone whole, and takes nothing else of the box along', { skip }, async () => {
  // one of each kind: a field a change writes and its step does not name would stay behind
  const changes = { fontFamily: 'Georgia', sizePt: 14, bold: true, italic: true, color: '#ff0000', opacity: 40, underline: 'single', strike: 'single', tracking: 25, autoKern: false };
  assert.deepEqual(Object.keys(changes).sort(), [...open().page.utbPlainChar.keys].sort());
  const apply = patch => ({ page, bar }) => page.utbPlainChar.apply(bar, patch);
  const space = px => ({ page, bar }) => page.utbPlainChar.setSpaceWidth(bar, px);
  const cases = [
    ...Object.entries(changes).map(([k, v]) => [k, {}, apply({ [k]: v })]),
    ['a style', {}, apply({ bold: true, italic: true })],
    ['the page\'s kerning again', { kerning: false }, app => { app.page.utbAutoKerning = () => true; apply({ autoKern: null })(app); }],
    ['a space width', {}, space(5)],
    ['the font\'s space', { spaceWidth: 5, defaultSpaceWidth: false }, space(null)],
  ];
  for (const [what, box, change] of cases) {
    const app = open(box), { undo, bar, whole } = app, before = whole();
    await change(app);
    const after = whole();
    assert.notDeepEqual(after, before, what);
    assert.equal(undo.peek().depth, 1, what);
    undo.undo();
    assert.deepEqual(whole(), before, `${what}, undone`);
    undo.redo();
    assert.deepEqual(whole(), after, `${what}, redone`);
    // its line was read since: another place and size, and what a plugin knows of it
    const found = { x: 12, w: 96.5, y: 3, h: 15, lineId: 'read', note: 'since' };
    Object.assign(bar, found);
    undo.undo();
    assert.deepEqual(whole(), { ...before, ...found }, `${what}, undone after a read`);
  }
});
