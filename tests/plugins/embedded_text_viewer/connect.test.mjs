// The face a redaction bar takes from its row (etv-fetch.js, the connect
// step): the nearest piece's — but a bold label is not the face of what it
// labels. Skipped when the plugin is not installed.
//
//   node --test tests/plugins/embedded_text_viewer/connect.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'plugins', 'embedded_text_viewer', 'etv-fetch.js');
const skip = !fs.existsSync(FILE) && 'plugin not installed';

// a page of pieces [row, x, w, text, bold] and one bar → the bar after the step
async function connect(pieces, bar) {
  const ctx = { console, setTimeout, clearTimeout, renderBox() {}, document: { getElementById: () => null },
    PDFHooks: { on() {}, emit: async () => {} }, utbState: { boxes: [] }, state: {} };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), ctx, { filename: FILE });
  pieces.forEach(([row, x, w, text, bold, family = 'Times New Roman'], k) => ctx.utbState.boxes.push({ id: `s${k}`, type: 'ocr', ocr: { clean: true, trusted: true },
    page: 1, lineId: `L${row}`, x, y: 20 * row, w, h: 18, text, bold: !!bold, italic: false, fontFamily: family, sizePt: 12 }));
  const rb = { id: 'r', type: 'redaction', page: 1, lineId: null, x: bar[1], y: 20 * bar[0], w: bar[2], h: 18, bold: false, italic: false };
  ctx.utbState.boxes.push(rb);
  await ctx.utbConnectRedactionsToLines();
  return { face: rb.fontFamily, bold: rb.bold, lineId: rb.lineId };
}

test('a bar after a bold label takes the face of the text after it on the row', { skip }, async () => {
  const r = await connect([[1, 50, 40, 'From:', true], [1, 200, 60, '<a@b.c>', false]], [1, 94, 90]);
  assert.deepEqual(r, { face: 'Times New Roman', bold: false, lineId: 'L1' });
  // … not of the next label
  const next = await connect([[1, 50, 40, 'From:', true], [1, 200, 60, 'Date:', true], [1, 264, 60, 'today', false, 'Arial']], [1, 94, 90]);
  assert.deepEqual([next.face, next.bold], ['Arial', false]);
});

test('with nothing after it, the face the page sets after such labels', { skip }, async () => {
  const rows = [[1, 50, 40, 'From:', true], [2, 50, 40, 'To:', true], [2, 94, 60, 'someone', false, 'Arial'], [3, 50, 40, 'Cc:', true], [3, 94, 60, 'another', false, 'Arial']];
  assert.deepEqual(await connect(rows, [1, 94, 90]), { face: 'Arial', bold: false, lineId: 'L1' });
  // a page whose values are bold too keeps them bold
  const bold = await connect([[1, 50, 40, 'From:', true], [2, 50, 40, 'To:', true], [2, 94, 60, 'SOMEONE', true]], [1, 94, 90]);
  assert.equal(bold.bold, true);
  // and a page that shows no value at all: upright and regular
  assert.equal((await connect([[1, 50, 40, 'From:', true]], [1, 94, 90])).bold, false);
});

test('bold text that is no label still names the face of the bar beside it', { skip }, async () => {
  assert.equal((await connect([[1, 50, 40, 'Interview of', true], [1, 300, 60, 'today', false]], [1, 94, 90])).bold, true);
});
