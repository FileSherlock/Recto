// Exercise the page scripts under Node. Small pointer movements during a click
// must leave the box in place at any zoom. Each drag should create one undo step.
//
//   node tests/plugins/text_tool/drag.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const tool = new URL('../../../web/plugins/text_tool/', import.meta.url);
const skip = !fs.existsSync(new URL('plugin.json', tool)) && 'text_tool is not installed';

// The scripts with a page of one line: two boxes of it and a redaction, the
// screen `zoom` times the page. press() is a mouse on the redaction: where it
// goes, px of the screen from the press, or what happens meanwhile.
function open(zoom = 1) {
  const on = { document: {}, window: {} };
  const listen = at => (type, fn) => { (on[at][type] ||= new Set()).add(fn); };
  const page = vm.createContext({
    document: { addEventListener: listen('document'), getElementById: () => null, querySelectorAll: () => [] },
    addEventListener: listen('window'), removeEventListener: (type, fn) => on.window[type]?.delete(fn),
    PDFHooks: { on() {} }, state: { activeTool: null }, structuredClone,
    renderBox() {}, selectBoxInSVG() {}, deselectAllInSVG() {},
  });
  page.window = page;
  for (const file of ['unified-text-box.js', 'undo.js', 'drag-resize.js'])
    vm.runInContext(fs.readFileSync(new URL(file, tool), 'utf8'), page, { filename: file });
  const row = { page: 1, lineId: 'row', y: 100, h: 16, w: 80 };
  const [before, bar, after] = [{ x: 0, type: 'embedded' }, { x: 100, type: 'redaction' }, { x: 200, type: 'embedded' }]
    .map(b => page.utbState.addBox({ ...row, ...b }));
  const svg = {
    createSVGPoint: () => ({ x: 0, y: 0, matrixTransform() { return { x: this.x / zoom, y: this.y / zoom }; } }),
    getScreenCTM: () => ({ inverse() {} }),
  };
  const target = {
    closest: sel => (sel === 'svg.text-layer' ? svg : sel === '.utb-group' ? { dataset: { id: bar.id } } : null),
    classList: { contains: () => false },
  };
  const fire = (at, type, e) => { for (const fn of [...on[at][type] || []]) fn(e); };
  const press = (...path) => {
    fire('document', 'mousedown', { target, clientX: 500, clientY: 300, preventDefault() {}, stopPropagation() {} });
    for (const to of path) typeof to === 'function' ? to() : fire('window', 'mousemove', { clientX: 500 + to[0], clientY: 300 + to[1] });
    fire('window', 'mouseup', {});
  };
  return { page, before, bar, after, press, at: () => [bar.x, bar.y, before.y, after.y], undo: page.utbUndo };
}

test('a click that moves up to three pixels selects the box and moves nothing', { skip }, () => {
  for (const zoom of [0.5, 1, 4]) {
    const { page, bar, press, at, undo } = open(zoom);
    press([1, 0], [2, 2], [0, -3]);
    assert.equal(page.utbState.selectedId, bar.id);
    assert.deepEqual(at(), [100, 100, 100, 100], `zoom ${zoom}`);
    assert.equal(undo.canUndo(), false, 'and there is nothing to undo');
  }
});

test('past it the box is where the pointer is, back over the first pixels too', { skip }, () => {
  const { press, at, undo } = open(2);
  press([3, 0], [8, 0], [2, 0]);
  assert.deepEqual(at(), [101, 100, 100, 100], 'two pixels of the screen are one of the page');
  assert.equal(undo.peek().depth, 1);
  undo.undo();
  assert.deepEqual(at(), [100, 100, 100, 100]);
  press([0, 20]);
  assert.deepEqual(at(), [100, 110, 110, 110], 'the whole line goes down');
});

test('what a plugin writes on a box while it is clicked is no step of the user\'s', { skip }, () => {
  const { bar, press, undo } = open();
  press([1, 0], () => { bar.labelText = bar.text = 'label'; });
  assert.equal(bar.labelText, 'label');
  assert.equal(undo.canUndo(), false);
});
