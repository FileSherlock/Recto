import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const tool = new URL('../../../web/plugins/text_tool/', import.meta.url);
const skip = !fs.existsSync(new URL('plugin.json', tool)) && 'text_tool is not installed';

test('Add Box uses the style nearest the click with and without a creation hook', { skip }, () => {
  const page = vm.createContext({
    document: { addEventListener() {}, getElementById: () => null },
    PDFHooks: { on() {} }, renderBox() {}, selectBoxInSVG() {},
  });
  page.window = page;
  for (const file of ['unified-text-box.js', 'text-tool.js'])
    vm.runInContext(fs.readFileSync(new URL(file, tool), 'utf8'), page, { filename: file });

  const row = { type: 'embedded', page: 1, lineId: 'row', y: 20, h: 16, w: 100 };
  page.utbState.addBox({ ...row, x: 0, bold: true });
  page.utbState.addBox({ ...row, x: 120, italic: true });
  for (const [x, bold, italic] of [[50, true, false], [150, false, true]]) {
    let style;
    page.createNewRedaction = (...args) => { style = args[8]; };
    page.handleManualAddBox(1, x, 28);
    assert.deepEqual([style.bold, style.italic], [bold, italic]);
    delete page.createNewRedaction;
    page.handleManualAddBox(1, x, 28);
    const box = page.utbState.getBox(page.utbState.selectedId);
    assert.deepEqual([box.bold, box.italic], [bold, italic]);
  }
});
