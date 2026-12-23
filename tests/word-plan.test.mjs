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
  // Word's layouts know kerned text and standard ligatures, old Word through Distiller does not
  for (const attrs of [{ autoKern: true }, { ot_liga: true, ot_clig: true }]) {
    assert.equal(WP.refusal(para([{ text: 'a', attrs }]), 'word'), null);
    assert.match(WP.refusal(para([{ text: 'a', attrs }]), 'distiller'), /unkerned/);
  }
  assert.match(WP.refusal(para([{ text: 'a', attrs: { ot_dlig: true } }]), 'word'), /plain/);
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

test('letters side by side: kerned by the face, a ligature laid as one glyph and drawn as one leaf', () => {
  // A and V stand a tenth of an em closer, with ligatures on a fifth; f and i are one glyph .8 em wide
  const face = Object.assign(advanceOf(), { kern: (a, b) => (a + b === 'AV' ? -.1 : 0), openKern: (a, b) => (a + b === 'AV' ? -.2 : a === 'fi' && b === 'x' ? -.05 : 0), ligature: (text, i) => (text[i] === 'f' && text[i + 1] === 'i' ? { n: 2, em: .8 } : null) });
  const pens = (text, attrs) => { const para = { attrs: {}, runs: [{ text, attrs }] }, laid = layParagraph(WP.paragraphOf(para, () => face), { origin: 0, width: 468 }, 'exact'); return WP.linesOf(para, laid, null)[0]; };
  const xs = line => line.pens.map(x => +x.toFixed(4));
  assert.deepEqual(xs(pens('AVA', {})), [0, 6, 12]);
  assert.deepEqual(xs(pens('AVA', { autoKern: true })), [0, 4.8, 10.8]);
  assert.deepEqual(xs(pens('AVA', { autoKern: true, ot_liga: true })), [0, 3.6, 9.6]);
  const joined = pens('afix', { autoKern: true, ot_liga: true });
  assert.deepEqual([xs(joined), joined.ligatures], [[0, 6, 10.8, 15], [[1, 3]]]);     // its letters share its width, whatever is kerned behind it
  assert.deepEqual(pens('afix', { autoKern: true }).ligatures, []);
});

test('a character the face lacks is laid as half an em, not refused', () => {
  const [line] = lay({ attrs: {}, runs: [{ text: 'a\u4e00b', attrs: {} }] }, { origin: 0, width: 468 });
  assert.deepEqual(line.pens, [0, 6, 12]);
});

test('a known line ends where it is known to, as long as it stands there whole', () => {
  // two words fit a line of 50 pt; the page had the second on the next line
  const para = knownLines => ({ attrs: { knownLines }, runs: [{ text: 'aaaa bbb cc dddd', attrs: {} }] }), texts = p => lay(p, { origin: 0, width: 50 }).map(l => l.text);
  assert.deepEqual(texts(para(null)), ['aaaa bbb ', 'cc dddd']);
  assert.deepEqual(texts(para(['aaaa ', 'bbb cc '])), ['aaaa ', 'bbb cc ', 'dddd']);
  const typed = SC.insertText(story([para(['aaaa ', 'bbb cc '])]), { p: 0, o: 0 }, 'x').story.paragraphs[0];
  assert.deepEqual(texts(typed), ['xaaaa ', 'bbb cc ', 'dddd']);                       // the first is laid anew, the second is still there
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
