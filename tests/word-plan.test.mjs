// web/plugins/text_tool/word-plan.js — a story as the Word layouts take it,
// and the lines they lay as the renderer and the PDF export draw them.
//
//   node --test tests/word-plan.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

await import('../web/plugins/text_tool/story-core.js');
await import('../web/plugins/text_tool/word-plan.js');
const { layParagraph, WRITERS } = await import('../web/plugins/text_tool/engine/word-text.mjs');
const SC = globalThis.StoryCore, WP = globalThis.WordPlan;

// half an em for every letter, a quarter for a blank and a full stop
const advanceOf = () => c => (c === '\u4e00' ? null : / |\.|\u00a0/.test(c) ? .25 : .5);
const story = paragraphs => SC.normalize({ paragraphs });
const lay = (para, column = { origin: 72, width: 468 }, layout = 'exact') => {
  const laid = layParagraph(WP.paragraphOf(para, advanceOf), column, layout);
  assert.equal(laid.status, 'predicted', laid.reason);
  return WP.linesOf(para, laid, WRITERS[layout].dpi);
};

test('every writer of the engine is a layout, and HarfBuzz is not', () => {
  assert.deepEqual([...WP.WRITERS].sort(), Object.keys(WRITERS).sort());
  assert.ok(WP.isWord('distiller') && !WP.isWord('harfbuzz') && !WP.isWord(undefined));
});

test('the attributes of a Word layout live in a story like any other', () => {
  const s = story([{ attrs: {}, runs: [{ text: 'one ', attrs: { seam: 0 } }, { text: 'two', attrs: { seam: 2 } }, { text: '\u00a0', attrs: { gap: 40 } }, { text: ' x', attrs: { gap: null } }] }]);
  assert.deepEqual(s.paragraphs[0].runs, [{ text: 'one ', attrs: {} }, { text: 'two', attrs: { seam: 2 } }, { text: '\u00a0', attrs: { gap: 40 } }, { text: ' x', attrs: {} }]);
  assert.deepEqual(SC.clean({ layout: 'classic', compat: 14 }, SC.FRAME_DEFAULTS), { compat: 14, layout: 'classic' });
  // typed right behind a bar the text is text
  const typed = SC.insertText(s, { p: 0, o: 8 }, 'new');
  assert.deepEqual(typed.story.paragraphs[0].runs.map(r => [r.text, r.attrs]), [['one ', {}], ['two', { seam: 2 }], ['\u00a0', { gap: 40 }], ['new x', {}]]);
});

test('what a layout cannot lay it says', () => {
  const [plain, bold] = [{ text: 'a', attrs: {} }, { text: 'b', attrs: { bold: true } }], para = (runs, attrs = {}) => ({ attrs, runs });
  assert.equal(WP.refusal(para([plain, bold]), 'word'), null);
  assert.match(WP.refusal(para([plain, bold]), 'distiller'), /one plain/);
  assert.match(WP.refusal(para([{ text: 'a', attrs: { tracking: 20 } }]), 'word'), /plain/);
  assert.match(WP.refusal(para([{ text: 'a', attrs: { autoKern: true } }]), 'word'), /unkerned/);
  assert.match(WP.refusal(para([plain], { list: 'bullet' }), 'word'), /lists/);
  assert.match(WP.refusal(para([{ text: '\u05d0\u05d1', attrs: {} }]), 'word'), /shaping/);
});

test('indents and tab stops count from the margin, in the story from the paragraph', () => {
  const para = { attrs: { leftIndent: 36, firstIndent: -18, tabs: [{ pos: 100, align: 'right', leader: '.' }] }, runs: [{ text: '1.\tab\t7', attrs: {} }] };
  assert.deepEqual(WP.paragraphOf(para, advanceOf).tabs, [{ at: 136, align: 'right' }]);
  const [line] = lay(para);
  assert.equal(line.pens[0], 90);                         // 72 + 36 − 18
  assert.equal(line.pens[3], 108);                        // the hang is a stop
  assert.equal(line.pens[6], 72 + 136 - 6);               // ends at the stop
  // 12-pt letters: "ab" ends at 120, the 7 starts at 202: 27 dots of 3 pt
  const dots = WP.leaderDots(para, line, line.parts[0], 5, 72 + 36, advanceOf);
  assert.equal(dots.text, '.'.repeat(27));
  assert.equal(dots.xs.at(-1), 199);
});

test('a line is drawn in its runs, and exported without tabs, bars and the blank it broke at', () => {
  const para = { attrs: {}, runs: [{ text: 'aaaa ', attrs: {} }, { text: 'bbbb', attrs: { bold: true } }, { text: ' ', attrs: {} }, { text: '\u00a0', attrs: { gap: 30 } }, { text: ' cccc dddd', attrs: {} }] };
  const lines = lay(para, { origin: 0, width: 100 });
  assert.deepEqual(lines.map(l => [l.text, l.offset, l.wrapped, l.parts.length]), [['aaaa bbbb \u00a0 ', 0, true, 5], ['cccc dddd', 12, false, 1]]);
  const [first] = lines, runs = WP.textRunsOf(para, first, 0, advanceOf);
  assert.deepEqual(runs.map(r => [r.text, !!r.a.bold, r.xs[0]]), [['aaaa ', false, 0], ['bbbb', true, 27], [' ', false, 51]]);
  assert.equal(first.pens[10], 54);                       // the bar
  assert.equal(first.right, 84);
});

test('a size on a printer grid is the one Word writes', () => {
  assert.equal(+WP.writtenSize(11, 600).toFixed(4), 11.04);
  assert.equal(WP.writtenSize(11, null), 11);
  const [line] = lay({ attrs: {}, runs: [{ text: 'a', attrs: { sizePt: 11 } }] }, undefined, 'word');
  assert.equal(+line.parts[0].sizePt.toFixed(4), 11.04);
});

test('a line ended by hand, and an empty one below it, keep their style', () => {
  const br = SC.LINE_BREAK, para = { attrs: {}, runs: [{ text: `ab${br}`, attrs: { italic: true } }] }, lines = lay(para);
  assert.deepEqual(lines.map(l => [l.text, l.offset]), [[`ab${br}`, 0], ['', 3]]);
  assert.ok(lines[1].parts[0].a.italic);
  assert.deepEqual(WP.textRunsOf(para, lines[0], 72, advanceOf).map(r => r.text), ['ab']);
});

test('the panel offers every layout, and none the text tool does not have', async () => {
  const { readFileSync } = await import('node:fs'), html = readFileSync(new URL('../web/plugins/text_tool/studio.html', import.meta.url), 'utf8');
  const menu = /<select id="tt-layout"[^]*?<\/select>/.exec(html)[0], offered = [...menu.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(offered.filter(v => v !== 'harfbuzz').sort(), [...WP.LAYOUTS].sort());
});
