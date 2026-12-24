// geometry.test.mjs — verifies redact_tool uses target page dimensions rather
// than the currently shown page's state.pageWidth / state.pageHeight.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'web/plugins/redact_tool/redact-tool.js');
const skip = !fs.existsSync(SCRIPT) && 'plugin not installed';

test('redact_tool uses target page dimensions from Doc.pageSize for unshown pages', { skip }, async () => {
  const sizes = { 1: { width: 816, height: 1056 }, 2: { width: 1056, height: 816 } };
  const handlers = new Map();
  const ctx = vm.createContext({
    URL, Uint8Array, Math, Number, Map, Set, Array, Object, Promise, queueMicrotask,
    state: { currentPage: 1, pageWidth: 816, pageHeight: 1056, docHash: 'abc' },
    utbState: { boxes: [] },
    Doc: {
      info: { pageWidth: 816, pageHeight: 1056 },
      pageSize: async n => sizes[n],
    },
    PDFHooks: { on(ev, fn) { handlers.set(ev, fn); } },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { classList: { toggle() {} } },
    },
  });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/core/geometry.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(SCRIPT, 'utf8'), ctx);

  // Page 1 is currently shown (816x1056). Adding a mark on landscape page 2 (1056x816)
  // triggers Doc.pageSize(2) and updates randomWidthPx / clamps to page 2's width.
  const mark1 = ctx.RedactTool.addMark(2, { x: 820, y: 100, w: 60, h: 14 }, 'random');
  await new Promise(r => setImmediate(r));
  // Now page 2's 1056 px width is cached; adding a mark near x=820 has 200 px available
  // (1056 - 36 - 820), not the clamped minimum of 40 px from page 1's 816 px width.
  const widths = [];
  for (let i = 0; i < 12; i++) {
    widths.push(ctx.RedactTool.addMark(2, { x: 820, y: 120 + i * 20, w: 60, h: 14 }, 'random').randomWidthPx);
  }
  assert.ok(widths.some(w => w > 100), `expected random width > 100 px on landscape page 2, got ${widths.join(', ')}`);
  assert.ok(widths.every(w => w <= 200), `expected random width <= 200 px on landscape page 2, got ${widths.join(', ')}`);
  assert.ok(mark1.randomWidthPx <= 200);
});
