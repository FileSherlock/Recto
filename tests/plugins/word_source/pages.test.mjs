// Reconstruct Word layouts from page lines and compare letter positions with Word
// 365 PDF exports. The two generated documents use invented words from the tol0
// test/word-source-pages.json fixture. Run without a browser. Skip if the plugin
// is absent.
//
//   node --test tests/plugins/word_source/pages.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../../../tools/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '..', '..', '..'), HOME = path.join(ROOT, 'web', 'plugins', 'word_source');
const skip = !fs.existsSync(path.join(HOME, 'plugin.json')) && 'plugin not installed';
const load = file => import(pathToFileURL(path.join(ROOT, 'web', 'plugins', file)).href);

let WP, SC, Plan, layParagraph, WRITERS, desk, tryBar;
if (!skip) {
  await load('text_tool/story-core.js');
  await load('text_tool/word-plan.js');
  await load('word_source/word-pages.js');
  ({ WordPages: WP, StoryCore: SC, WordPlan: Plan } = globalThis);
  ({ layParagraph, WRITERS } = await load('text_tool/engine/word-text.mjs'));
  const [{ openDesk }, source, word] = await Promise.all(['desk.mjs', 'engine/word-source.mjs', 'engine/word-docx.mjs'].map(f => load('word_source/' + f)));
  desk = () => openDesk({ ...source, docx: word.docx });
  tryBar = source.tryBar;
}
const { documents } = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'pages.json'), 'utf8'));
const PT = .75, seen = x => Math.floor(x / PT * 4 + .5) / 4;          // points → a pen on the quarter-pixel lattice

// A page's lines as a reader leaves them: one box per piece of one look
// between two bars, its letters at quarter pixels, and the bars.
function readPage(rows, number = 1) {
  const boxes = [];
  rows.forEach((row, n) => {
    const styles = row.at.map((_, k) => row.runs.findLast(([from]) => from <= k)[1]), baseline = row.y / PT;
    const bars = (row.bars || []).map(([x0, x1]) => ({ x0: x0 / PT, x1: x1 / PT }));
    let from = 0;
    for (let k = 1; k <= row.at.length; k++) {
      const between = k < row.at.length && bars.some(b => b.x0 >= row.x[k - 1] / PT && b.x1 <= row.x[k] / PT + 1);
      if (k < row.at.length && styles[k] === styles[from] && !between) continue;
      const [family, size, style] = styles[from].split('|'), at = row.at[from], text = row.text.slice(at, row.at[k - 1] + 1), x = seen(row.x[from]);
      const entries = row.at.slice(from, k).map((i, q) => ({ ch: row.text[i], i: i - at, pen: seen(row.x[from + q]), adv: 6, src: 'set16' }));
      const pens = new Map(entries.map(e => [e.i, e.pen]));
      let last = x;
      boxes.push({ id: `b${boxes.length}`, type: 'ocr', page: number, lineId: `p${number}l${n}`, text, x, y: baseline - 12, w: seen(row.x[k - 1]) + 6 - x, h: 16,
        fontFamily: family, sizePt: +size, bold: style.includes('b'), italic: style.includes('i'), color: null, underline: false,
        baseCharPositions: [...text].map((c, i) => ({ c, x: (last = pens.get(i) ?? last) - x, w: 6 })), ocr: { clean: true, at, entries, baseline } });
      from = k;
    }
    for (const b of bars) boxes.push({ id: `r${boxes.length}`, type: 'redaction', page: number, x: b.x0 - 1, y: baseline - 13, w: b.x1 - b.x0 + 2, h: 17, ink: b });
  });
  return boxes;
}
// The whole way for one document → per page { boxes, refs, page (recovered) }
function recover(doc) {
  const answer = desk(), read = doc.pages.map((rows, k) => { const boxes = readPage(rows, k + 1); return { boxes, ...WP.rowsOf(boxes) }; });
  const found = answer({ type: 'look', pages: read.map(({ w, h, rows }) => ({ w, h, rows })) });
  return { answer, found, pages: read.map(r => ({ ...r, page: answer({ type: 'page', rows: r.rows }) })) };
}
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} for ${b}`);

test('read lines become rows: cut pieces joined, bars beside them', { skip }, () => {
  const [doc] = documents, boxes = readPage(doc.pages[0]), { rows, refs, w, h } = WP.rowsOf(boxes);
  assert.deepEqual([rows.length, w, h], [doc.pages[0].length, 816, 1056]);
  rows.forEach((r, k) => {
    assert.equal(r.text, doc.pages[0][k].text);
    assert.equal(r.glyphs.length, doc.pages[0][k].at.length);
    assert.equal(r.bars.length, (doc.pages[0][k].bars || []).length);
    assert.equal(refs[k].reduce((n, q) => n + q.chars.length, 0), r.glyphs.length);
  });
  // a letter's own set goes before its box's face, and the bullet's has none
  const box = boxes.find(b => b.ocr?.entries.length > 5), n = rows.findIndex((_, k) => refs[k].some(q => q.box === box));
  box.ocr.entries[2].src = 'bold16';
  box.ocr.entries[4].src = 'bullet16';
  const styled = WP.rowsOf(boxes, { faces: { bold16: { family: 'Nimbus Roman', bold: true }, set16: { family: box.fontFamily, bold: box.bold, italic: box.italic } } }).rows[n].glyphs.map(g => g.run);
  assert.deepEqual([styled[2].family, styled[2].bold, styled[4].family, styled[0] === styled[1], styled[1].bold], ['Times New Roman', true, 'Symbol', true, box.bold]);
  // a gray run keeps its colour, one that is not certified has none to keep
  const gray = b => (b === box ? { ...b, color: '#878787' } : b), runs = list => WP.rowsOf(list).rows[n].glyphs.map(g => g.run.color);
  assert.ok(runs(boxes.map(gray)).includes('#878787'));
  assert.ok(!runs(boxes.map(gray).map(b => (b.ocr ? { ...b, ocr: { ...b.ocr, clean: false } } : b))).includes('#878787'));
  // a page read at twice the size it is shown in has the wrong pixels for this
  assert.deepEqual(WP.rowsOf(boxes.map(b => (b.ocr ? { ...b, ocr: { ...b.ocr, entries: b.ocr.entries.map(e => ({ ...e, pen: e.pen * 2 })) } } : b))).w, 1632);
});

test('every letter of the read lines goes where Word put it, finer than the page shows', { skip }, () => {
  for (const doc of documents) {
    const { found, pages } = recover(doc);
    assert.deepEqual([found.source, found.writer], ['word', 'word']);
    const lines = doc.pages.flat().length;
    assert.deepEqual(WP.tally(pages.map(p => p.page), 'word'), { lines, exact: lines });
    let letters = 0, same = 0;
    pages.forEach(({ page, refs }, p) => {
      assert.equal(page.exact, page.lines);
      const places = new Map(WP.placesOf(page, refs).map(q => [q.box, q.laidCharX]));
      refs.forEach((parts, k) => {
        const row = doc.pages[p][k], pens = new Map(row.at.map((i, n) => [i, row.x[n]]));
        if (/\.{5}/.test(row.text)) return;                                              // a leader's dots are no text
        for (const { box, chars } of parts) for (const [own, i] of chars) {
          const off = Math.abs((box.x + places.get(box)[own]) * PT - pens.get(i));
          near(off, 0, .13, `"${row.text[i]}" of "${row.text.slice(0, 20)}"`);
          letters++;
          if (off < .0008) same++;
        }
      });
    });
    // the rest stands within a printer unit: lines edited where the page does not tell
    assert.ok(same > .97 * letters, `${same} of ${letters} exactly`);
  }
});

test('as Frame text the page is laid the same, and goes on when more is typed', { skip }, () => {
  for (const doc of documents) {
    const { found, pages } = recover(doc);
    pages.forEach(({ page }, p) => {
      const frames = WP.storiesOf(page, found.writer, p + 1);
      assert.equal(frames.length, 1);
      const [{ box }] = frames, column = { origin: box.x * PT, width: box.w * PT };
      near(box.x * PT * 20, doc.page.left, 1, 'left');
      near((box.x + box.w) * PT * 20, doc.page.edge, 1, 'edge');
      const story = SC.normalize(box.story), lay = para => {
        assert.equal(Plan.refusal(para, box.frame.layout), null);
        const laid = layParagraph(Plan.paragraphOf(para, () => undefined), column, box.frame.layout);
        assert.equal(laid.status, 'predicted', laid.reason);
        return Plan.linesOf(para, laid, WRITERS[box.frame.layout].dpi);
      };
      const lines = story.paragraphs.flatMap(lay);
      assert.equal(lines.length, doc.pages[p].length);
      lines.forEach((line, k) => {
        const row = doc.pages[p][k], file = row.at.map((i, n) => [row.text[i], row.x[n]]);
        const mine = [...line.text].map((c, i) => [c, line.pens[i]]).filter(([c]) => !/[\s\u00a0]/.test(c)), dots = file.length - mine.length;
        assert.ok(dots === 0 || /\.{5}/.test(row.text));
        if (!dots) mine.forEach(([c, x], n) => { assert.equal(c, file[n][0]); near(x, file[n][1], .13, row.text.slice(0, 20)); });
      });
      // three more words in a long paragraph: every line still ends inside the column
      const at = story.paragraphs.findIndex(q => SC.paraLength(q) > 200 && q.runs.length === 1), before = lay(story.paragraphs[at]).length;
      const typed = SC.insertText(story, { p: at, o: 5 }, 'and some more words that were not there before, typed right here ').story, after = lay(typed.paragraphs[at]);
      assert.ok(after.length >= before && after.every(l => l.right <= column.origin + column.width + .7));
    });
  }
});

test('an unread letter keeps its paragraph out of the frames, not out of the file', { skip }, () => {
  const doc = structuredClone(documents[0]), row = doc.pages[0][2], boxes = readPage(doc.pages[0]), victim = boxes.find(b => b.lineId === 'p1l2');
  victim.ocr.entries[3].ch = '\u25a1';
  victim.text = [...victim.text].map((c, i) => (i === victim.ocr.entries[3].i ? '\u25a1' : c)).join('');
  const read = WP.rowsOf(boxes), answer = desk(), found = answer({ type: 'look', pages: [{ w: read.w, h: read.h, rows: read.rows }] }), page = answer({ type: 'page', rows: read.rows });
  assert.equal(read.rows[2].whole, false);
  const frames = WP.storiesOf(page, found.writer, 1);
  assert.deepEqual(frames.map(f => f.apart), [false, true, false]);
  assert.ok(frames[1].rows.includes(2) && frames[1].box.story.paragraphs[0].runs.some(r => r.text.includes('\u25a1')), row.text);
  assert.equal(frames.flatMap(f => f.rows).length, doc.pages[0].length);
  const file = WP.docxOf([{ page: page.page, stories: frames.map(f => f.box) }], 'x');
  assert.equal(file.paragraphs.length, page.paragraphs.length);
});

test('the Word file holds what is on the page, typed text included', { skip }, () => {
  const { answer, found, pages } = recover(documents[1]), stories = pages.map(({ page }, k) => WP.storiesOf(page, found.writer, k + 1).map(f => f.box));
  const [first] = stories[0], at = first.story.paragraphs.findIndex(p => p.runs[0].text.length > 60);
  first.story = SC.insertText(SC.normalize(first.story), { p: at, o: 0 }, 'TYPED HERE ').story;
  const document = WP.docxOf(pages.map(({ page }, k) => ({ page: page.page, stories: stories[k] })), 'a page'), { bytes } = answer({ type: 'docx', document });
  const text = new TextDecoder().decode(bytes);
  assert.deepEqual([document.page.left, document.page.right, document.mode], [documents[1].page.left, documents[1].page.right, 15]);
  assert.ok(text.startsWith('PK') && text.includes('TYPED HERE ') && text.includes('<w:jc w:val="both"/>'));
  assert.equal(document.paragraphs.flatMap(p => p.runs).filter(r => r.bar != null).length, documents[1].paragraphs.flatMap(p => p.runs).filter(r => r.bar).length);
  const [list] = document.paragraphs.filter(p => p.first < 0);
  assert.ok(list && documents[1].paragraphs.some(p => p.left === list.left && p.first === list.first));
});

test('a PDF\'s own text is read too, and goes before a reader\'s where there is no scan', { skip }, () => {
  const rows = documents[0].pages[0], own = readPage(rows).filter(b => b.type === 'ocr').map(({ ocr, lineId, ...b }) => ({ ...b, type: 'embedded', y: ocr.baseline + 1.3 - 16 * .85 }));
  const got = WP.rowsOf(own, { source: 'embedded' }), found = desk()({ type: 'look', pages: [{ w: got.w, h: got.h, rows: got.rows }] });
  assert.equal(got.rows.length, rows.length);
  assert.equal(found.writer, 'word');
  const read = readPage(rows);
  assert.equal(WP.sourceOf([...own, ...read], { scan: false }), 'embedded');
  assert.equal(WP.sourceOf([...own, ...read], { scan: true }), 'ocr');
  assert.equal(WP.sourceOf(read, { scan: false }), 'ocr');
  assert.equal(WP.sourceOf(own, { scan: true }), null);                  // another OCR's text under a scan says nothing
  assert.equal(WP.sourceOf([]), null);
});

test('in a PDF\'s own text two blanks stay two, a list\'s mark is a mark, and the size is the one it states', { skip }, () => {
  const box = (text, x, data = {}) => ({ type: 'embedded', text, x, y: 100, w: text.length * 6, h: 16, fontFamily: 'Times New Roman', sizePt: 11, statedPt: 10.56, baseCharPositions: [...text].map((c, i) => ({ c, x: i * 6, w: 6 })), ...data });
  // the viewer cuts at the second blank and drops it; the first says how wide this line's blanks are
  const { rows } = WP.rowsOf([box('\u2022', 60, { fontFamily: 'SymbolMT' }), box('End. ', 80), box('Then', 80 + 5 * 6 + 6)], { source: 'embedded' });
  assert.match(rows[0].text, /End\.  Then$/);
  assert.deepEqual([rows[0].glyphs[0].run.family, rows[0].glyphs.at(-1).run.sizePt], ['Symbol', 10.5]);
  assert.equal(WP.familyOf('Wingdings-Regular'), 'Wingdings');
});

test('what the frames and the Word file keep of a page: its mode, kerning, ligatures, a last line that goes on', { skip }, () => {
  const run = { text: 'Some words of it', family: 'Calibri', sizePt: 11, kern: true, ligatures: true }, mark = { ...run, text: '\u2022', family: 'Symbol' };
  const paragraph = (y, more = {}) => ({ align: 'justify', left: 0, right: 0, first: 0, tabs: [], y, lead: 14, gap: 14, breaks: true, runs: [mark, run], rows: [{ index: 0, pens: [] }], ...more });
  const page = mode => ({ page: { left: 72, edge: 540, right: 72, width: 612, height: 792, mode }, paragraphs: [paragraph(100, { filled: true, known: ['Some words '] }), paragraph(128)] });
  // the mode is said even where it is another than the writer's usual one
  for (const [writer, mode] of [['word', 15], ['word', 14], ['classic', 15], ['exact', 14]]) assert.deepEqual(WP.storiesOf(page(mode), writer, 1)[0].box.frame.compat, mode);
  const [{ box }] = WP.storiesOf(page(14), 'word', 1), [first, second] = box.story.paragraphs;
  assert.deepEqual([first.attrs.align, second.attrs.align, first.attrs.knownLines], ['justify-all', 'justify-left', ['Some words ']]);
  assert.deepEqual(first.runs.map(r => [r.attrs.fontFamily, r.attrs.autoKern, r.attrs.ot_liga]), [['Calibri', true, true], ['Calibri', true, true]]);
  const file = WP.docxOf([{ page: page(14).page, stories: [box] }, { page: page(14).page, stories: [box] }], 'x');
  assert.deepEqual([file.mode, file.paragraphs[0].filled, file.paragraphs[1].filled, file.paragraphs[2].newPage], [14, true, undefined, true]);
  assert.ok(file.paragraphs[0].runs.every(r => r.kern && r.ligatures));
  const xml = new TextDecoder().decode(desk()({ type: 'docx', document: file }).bytes);
  assert.ok(xml.includes('<w:kern w:val="2"/>') && xml.includes('<w14:ligatures w14:val="standardContextual"/>') && xml.includes('<w:br/></w:r></w:p>') && xml.includes('compatibilityMode'));
});

test('the pairs of a page go to the worker as plain tables', { skip }, () => {
  const face = Object.assign(c => (c === ' ' ? .25 : .5), { kern: (a, b) => (a + b === 'AV' ? -.1 : 0), openKern: (a, b) => (a === 'fi' && b === 'x' ? -.05 : 0), ligature: (t, i) => (t[i] + t[i + 1] === 'fi' ? { n: 2, em: .8 } : null) });
  const run = { family: 'Some Face', bold: true, italic: false }, row = { text: 'AV fix', glyphs: [...'AV fix'].flatMap((c, i) => (c === ' ' ? [] : [{ c, i, x: i * 6, run }])) };
  const tables = WP.pairsOf(WP.textsOf([row]), () => face);
  assert.deepEqual(tables, { 'Some Face|b|': { kern: { 'A|V': -.1 }, openKern: { 'fi|x': -.05 }, ligatures: { fi: .8 }, widths: { A: .5, V: .5, ' ': .25, f: .5, i: .5, x: .5 } } });
  assert.deepEqual(WP.pairsOf(WP.textsOf([row]), () => null), {});
});

test('paragraphs are moved down to the page\'s lines by the space between them', { skip }, () => {
  const para = spaceBefore => ({ attrs: { spaceBefore }, runs: [] }), story = { paragraphs: [para(0), para(6), para(0), para(12)] };
  // the second stands 4 px too high, the third would have to go up: it cannot, so the fourth makes up for it
  const { paragraphs } = WP.fitDown(story, [100, 130, 160, 200], [100, 134, 160, 200]);
  assert.deepEqual(paragraphs.map(p => p.attrs.spaceBefore), [0, 9, 0, 9]);
});

test('a frame covers its lines in both layers, and no others', { skip }, () => {
  const rows = documents[0].pages[0], read = readPage(rows), own = read.filter(b => b.type === 'ocr').map(({ ocr, ...b }) => ({ ...b, id: `e${b.id}`, type: 'embedded', y: ocr.baseline + 1.3 - 16 * .85 }));
  const covered = WP.coveredBy([...read, ...own], [{ y: rows[3].y }]), n = read.filter(b => b.lineId === 'p1l3').length;
  assert.equal(covered.length, 2 * n);
  assert.ok(covered.every(b => b.lineId === 'p1l3'));
});

test('which texts fit a bar is asked of its line: the hidden words do, longer ones do not', { skip }, () => {
  const doc = structuredClone(documents[0]);
  let asked = 0, fitted = 0;
  doc.pages[0].forEach((row, k) => {
    // two words in the middle of an open line go under a bar
    const at = [...row.text.matchAll(/(?<= )[A-Za-z]{3,} [A-Za-z]{3,}(?= )/g)][1];
    if (!at || row.bars?.length || /\.{5}/.test(row.text) || new Set(row.runs.map(r => r[1])).size > 1) return;
    const page = structuredClone(doc.pages[0]), own = page[k], from = own.at.findIndex(i => i >= at.index), to = own.at.findIndex(i => i >= at.index + at[0].length);
    const [family, size] = own.runs[0][1].split('|');
    own.bars = [[own.x[from] - 1, own.x[to] - 4]];
    own.at.splice(from, to - from); own.x.splice(from, to - from);
    const boxes = readPage(page), read = WP.rowsOf(boxes), answer = desk(), found = answer({ type: 'look', pages: [{ w: read.w, h: read.h, rows: read.rows }] });
    if (!found.writer) return;
    const bar = boxes.find(b => b.type === 'redaction' && b.y < own.y / PT && b.y + b.h > own.y / PT && Math.abs(b.ink.x0 - own.bars[0][0] / PT) < .01), beside = boxes.filter(b => b.lineId === `p1l${k}`);
    const left = beside.findLast(b => b.x < bar.x), right = beside.find(b => b.x > bar.x), there = WP.rowAround(read, bar, left, right);
    assert.ok(there && there.index === k && read.rows[k].glyphs[there.at].x > bar.x * PT, `row ${k}`);
    assert.equal(WP.rowAround(read, bar, left, boxes.find(b => b.lineId && b.lineId !== left.lineId)), null);
    const run = { family: WP.familyOf(family), bold: false, italic: false, sizePt: +size }, got = answer({ type: 'try', index: there.index, row: there.row, at: there.at, texts: [at[0], `${at[0]}ly`, `x${at[0]}`].map(t => ` ${t} `), run });
    if (!got?.offs) return;
    asked++;
    fitted += Math.abs(got.offs[0]) <= got.slack + .04;
    assert.ok(got.offs[1] > got.slack && got.offs[2] > got.slack, 'too wide');
  });
  assert.ok(asked >= 8 && fitted >= .9 * asked, `${fitted} of ${asked}`);
  // a second bar in the row, or a letter nobody read: not asked
  const boxes = readPage(doc.pages[0]), read = WP.rowsOf(boxes), k = read.rows.findIndex(r => r.bars.length === 0), box = read.refs[k][0].box;
  assert.equal(WP.rowAround(read, { x: 0, w: 1 }, box, box), null);
});

test('a letter of the hidden text the bar left showing is the text\'s, not the line\'s', { skip }, () => {
  const doc = structuredClone(documents[0]), tally = { left: 0, right: 0 };
  doc.pages[0].forEach((row, k) => {
    const at = [...row.text.matchAll(/(?<= )[A-Za-z]{3,} [A-Za-z]{3,}(?= )/g)][1];
    if (!at || row.bars?.length || /\.{5}/.test(row.text) || new Set(row.runs.map(r => r[1])).size > 1) return;
    for (const side of ['left', 'right']) {
      // the black starts one letter too late, or ends one too early: that letter is read
      const page = structuredClone(doc.pages[0]), own = page[k], first = own.at.indexOf(at.index), last = own.at.indexOf(at.index + at[0].length - 1), next = last + 1;
      if (first < 0 || last < 0) continue;
      const from = side === 'left' ? first + 1 : first, to = side === 'left' ? next : last, [family, size] = own.runs[0][1].split('|');
      const shows = { left: side === 'left' ? own.x[first] / PT : null, right: side === 'right' ? (own.x[next] - 3) / PT : null };
      own.bars = [[own.x[from] - (side === 'left' ? 0 : 1), own.x[to] - (side === 'left' ? 4 : 0)]];
      own.at.splice(from, to - from); own.x.splice(from, to - from);
      const boxes = readPage(page), read = WP.rowsOf(boxes), answer = desk(), found = answer({ type: 'look', pages: [{ w: read.w, h: read.h, rows: read.rows }] });
      if (!found.writer) continue;
      const bar = boxes.find(b => b.type === 'redaction' && b.y < own.y / PT && b.y + b.h > own.y / PT && Math.abs(b.ink.x0 - own.bars[0][0] / PT) < .01), beside = boxes.filter(b => b.lineId === `p1l${k}`);
      const left = beside.findLast(b => b.x < bar.x), right = beside.find(b => b.x > bar.x), run = { family: WP.familyOf(family), bold: false, italic: false, sizePt: +size };
      const ask = there => answer({ type: 'try', index: there.index, row: there.row, at: there.at, texts: [at[0], `${at[0]}ly`].map(t => ` ${t} `), run });
      const was = JSON.stringify(read.rows[k]), there = WP.rowAround(read, bar, left, right, false, shows);
      assert.equal(there.row.glyphs.length, read.rows[k].glyphs.length - 1);
      assert.equal(JSON.stringify(read.rows[k]), was, 'the page keeps the letter');
      const got = ask(there), without = ask(WP.rowAround(read, bar, left, right));
      if (!got?.offs) continue;
      tally[side] += Math.abs(got.offs[0]) <= got.slack + .04;
      assert.ok(got.offs[1] > got.slack, 'too wide');
      assert.ok(!without?.offs || Math.abs(without.offs[0]) > without.slack, 'laid beside its own letter it cannot fit');
    }
  });
  assert.ok(tally.left >= 6 && tally.right >= 6, JSON.stringify(tally));
});

test('a small-cap prefix needs an exact open raster before its line can be measured', { skip }, async t => {
  const font = path.join(ROOT, 'web/assets/fonts/times.ttf');
  if (!fs.existsSync(font) || !fs.existsSync(path.join(HOME, '../ocr_tool/plugin.json'))) return t.skip('reader or face unavailable');
  const [{ default: E }, { default: FT }, { default: R }] = await Promise.all(['blindocr', 'ftraster', 'render'].map(f => load('ocr_tool/engine/' + f + '.js')));
  const face = FT.loadFace(fs.readFileSync(font)), body = FT.makeSet(face, { sizePx: 16 }), small = FT.makeSet(face, { sizePx: 12.64 });
  const run = { family: 'Times New Roman', sizePt: 12, bold: false, italic: false };
  const head = 'CHART', rest = ' one begins before the quick brown fox jumps over a lazy dog.';
  const runs = [{ ...run, text: head[0] }, { ...run, sizePt: 9.5, text: head.slice(1) }, { ...run, text: rest }];
  const { lines: [{ pens }] } = layParagraph({ runs }, { origin: 72, width: 468 }, 'word');
  const page = { w: 816, h: 1056, gray: new Uint8Array(816 * 1056).fill(255) }, mask = new Uint8Array(page.gray.length);
  body.ensure(head); small.ensure(head);
  const drawn = [...head].map((ch, i) => ({ ch, pen: seen(pens[i]), set: i ? small : body }));
  R.paste(page, R.renderLine(body, drawn, 100), body);
  const text = 'C\u25a1' + rest.replace('quick', '     '), start = (head + rest).indexOf('quick');
  const at = [...text].flatMap((c, i) => c === ' ' ? [] : [i]), x = at.map(i => pens[i < 2 ? i : i + head.length - 2]);
  const boxes = readPage([{ y: 75, text, at, x, runs: [[0, 'Times New Roman|12|']], bars: [[pens[start] - 1, pens[start + 5]]] }]);
  const [left, right, bar] = boxes, read = WP.rowsOf(boxes), raster = () => ({ E, FT, face, page, mask });
  assert.equal(WP.rowAround(read, bar, left, right), null);
  const where = WP.rowAround(read, bar, left, right, true), fixed = await WP.completeCaps(where, raster);
  assert.ok(fixed?.row.whole && !where.row.whole);
  assert.equal(fixed.row.glyphs[fixed.at].x, where.row.glyphs[where.at].x);
  assert.equal(fixed.row.glyphs[1].run.sizePt, 9.5);
  assert.equal(fixed.row.text, head + rest.replace('quick', '     '));
  const got = tryBar(fixed.row, fixed.at, [' quick ', ' quicks '], { writer: 'word', margins: { left: 72, edge: 540 } }, { run });
  assert.equal(got?.slack, .10125);
  assert.ok(Number.isFinite(got.offs[0]) && Math.abs(got.offs[0]) <= got.slack && got.offs[1] > got.slack);
  // No reading through a bar, a second unknown or an object mask.
  for (const row of [{ ...where.row, bars: [[80, 95]] }, { ...where.row, text: text + '\u25a1' }]) {
    assert.equal(await WP.completeCaps({ ...where, row }, () => assert.fail('should not request pixels')), null);
  }
  const ink = page.gray.findIndex(v => v < 255);
  mask[ink] = 1;
  assert.equal(await WP.completeCaps(where, raster), null);
  mask[ink] = 0;
  page.gray[ink]++;
  assert.equal(await WP.completeCaps(where, raster), null);
});

test('a partial plain-width match still gets checked with kerning and ligatures', { skip }, () => {
  assert.ok(WP.needsFaces({ writer: 'exact', share: 44 / 60 }));
  assert.ok(WP.needsFaces({ writer: 'word-1200', share: .8 }));
  assert.ok(WP.needsFaces({ writer: null, share: 0 }));
  assert.ok(!WP.needsFaces({ writer: 'exact', share: .95 }));
  assert.ok(WP.needsFaces({ writer: 'classic', share: .7 }));
  assert.ok(!WP.needsFaces({ writer: 'classic-printed', share: .7 }));
  for (const why of ['mail', 'size']) assert.ok(!WP.needsFaces({ why }));
});

test('a covered list item starts at the stop shared by visible items, even with less than a space after the number', { skip }, () => {
  const run = { family: 'Times New Roman', sizePt: 12 }, writer = 'word-1200', origin = 72;
  const item = (i, indent, cover = false) => {
    const head = (10 + i) + '.', body = 'Garden gate repairs and cleaning', text = head + (indent ? '\t' : ' ') + body;
    const { lines: [line] } = layParagraph({ left: indent, first: -indent, runs: [{ ...run, text }] }, { origin, width: 468 }, writer);
    const after = text.indexOf('repairs'), inside = k => cover && k > head.length && k < after;
    const glyphs = [...text].flatMap((c, k) => /\s/.test(c) || inside(k) ? [] : [{ c, i: k, x: seen(line.pens[k]) * PT, run }]);
    return { y: 84 + 14 * i, glyphs, text: [...text].map((c, k) => inside(k) || c === '\t' ? ' ' : c).join(''),
      bars: cover ? [[line.pens[4] - .75, line.pens[after] - 2]] : [] };
  };
  const check = (stops, indent = 16.75) => {
    const answer = desk(), row = item(0, indent, true), rows = [row, ...stops.map((x, i) => item(i + 1, x))];
    const found = answer({ type: 'look', pages: [{ w: 816, h: 1056, rows }] });
    assert.equal(found.writer, writer);
    const page = answer({ type: 'page', page: 1, rows });
    const ask = texts => answer({ type: 'try', page: 1, index: 0, row, at: 3, texts, run });
    return { paragraph: page.paragraphs[0], ask };
  };
  const { paragraph, ask } = check(Array(7).fill(16.75));
  assert.equal(paragraph.left, 16.75);
  const texts = [' Garden gate ', ' Garden gates ', ' Garden '], got = ask(texts);
  assert.equal(got.slack, .10125);
  assert.ok(Math.abs(got.offs[0]) <= got.slack && got.offs[1] > got.slack && got.offs[2] < -got.slack);
  assert.deepEqual(got.offs, texts.map(t => ask([t]).offs[0]));
  const plain = check(Array(7).fill(0), 0).ask(texts);
  assert.ok(Math.abs(plain.offs[0]) <= plain.slack && plain.offs[1] > plain.slack && plain.offs[2] < -plain.slack);
  assert.equal(check([16.75, 30, 30, 30, 30, 30]).ask(texts).why, 'unproven');
  assert.equal(check([16.75, 16.75, 16.75, 19, 19, 19]).ask(texts).why, 'unproven');
});

test('visible words across a gap do not anchor a bar in the middle of a line', { skip }, () => {
  const { answer } = recover(documents[0]);
  const run = { family: 'Times New Roman', sizePt: 12 }, glyphs = [{ c: 'a', i: 0, x: 72, run }, { c: 'b', i: 2, x: 144, run }];
  for (const [side, black] of [['left', [100, 142]], ['right', [79, 120]], ['both', [100, 120]]]) {
    const row = { text: 'a b', glyphs, bars: [black] };
    assert.deepEqual(answer({ type: 'try', row, at: 1, run, texts: [' sample '] }), { why: 'tab', side });
  }
});

test('a page laid by plain widths names no writer, and a bar on it is measured all the same', { skip }, async () => {
  const { openDesk } = await load('word_source/desk.mjs'), source = await load('word_source/engine/word-source.mjs');
  const run = { family: 'Times New Roman', sizePt: 12 }, text = 'the quick brown fox jumps over a lazy dog, and every good boy does fine while nobody minds the small print of an old contract; '.repeat(4).trim();
  const read = origin => {
    const rows = [0, 1, 2].flatMap(p => layParagraph({ runs: [{ ...run, text }] }, { origin, width: 468 }, 'exact').lines.map((line, k) => {
      const own = text.slice(line.from, line.to).trimEnd();
      return { text: own, y: 84 + p * 100 + k * 13.8, bars: [], glyphs: [...own].flatMap((c, i) => (c === ' ' ? [] : [{ c, i, x: seen(line.pens[i]) * PT, run }])) };
    }));
    const answer = openDesk(source), found = answer({ type: 'look', pages: [{ w: 816, h: 1056, rows }] }), page = answer({ type: 'page', page: 1, rows });
    const from = rows[0].text.indexOf('brown'), at = rows[0].glyphs.findIndex(g => g.i === from), glyphs = rows[0].glyphs;
    const row = { ...rows[0], glyphs: glyphs.filter(g => g.i < from || g.i >= from + 5), bars: [[glyphs[at].x, glyphs[at + 5].x - 3]] };
    return { found, page, got: answer({ type: 'try', page: 1, index: 0, at, row, run, texts: [' brown ', ' browns '] }) };
  };
  for (const [origin, known] of [[72, true], [65, false]]) {
    const { found, page, got } = read(origin);
    assert.equal(found.source, known ? 'word' : null);
    assert.equal(found.plain, !known);
    assert.equal(found.writer, 'exact');
    assert.equal(page.exact, page.lines);
    assert.ok(Math.abs(got.offs[0]) <= got.slack && Math.abs(got.offs[1]) > got.slack);
  }
});

test('where a text\'s letters stand is said on a printed page, by its printer\'s grid, and on no other', { skip }, async () => {
  const { openDesk } = await load('word_source/desk.mjs'), source = await load('word_source/engine/word-source.mjs'), run = { family: 'Times New Roman', sizePt: 12 };
  const of = (writer, type = 'places') => { const answer = openDesk({ ...source, recoverDocument: () => ({ source: true, writer, margins: {} }) }); answer({ type: 'look', pages: [] }); return answer({ type, text: 'Ann Lee', run, space: 3 }); };
  const { ways, step } = of('word-printed-300'); assert.equal(step, 0.24); assert.ok(ways.length > 1 && ways.every(way => way.length === 7 && way[0] === 0));
  assert.equal(of('word'), null); assert.equal(of(null), null, 'nobody known');
  assert.equal(openDesk({ ...source, textPlaces: undefined, recoverDocument: () => ({ writer: 'word-printed', margins: {} }) })({ type: 'places', text: 'Ann', run }), null, 'an engine without it');
});

test('where a text stands in its printed line the letters before the bar say, at a line\'s end too', { skip }, async () => {
  const { openDesk } = await load('word_source/desk.mjs'), source = await load('word_source/engine/word-source.mjs'), run = { family: 'Times New Roman', sizePt: 12 };
  const text = 'The minutes say that Karen Vance was there', { lines: [line] } = layParagraph({ runs: [{ ...run, text }] }, { origin: 72, width: 468 }, 'word-printed'), at = text.indexOf('Karen');
  const all = [...text].flatMap((c, i) => (c === ' ' ? [] : [{ c, i, x: seen(line.pens[i]) * PT, run }])), truth = [...'Karen Vance'].flatMap((c, i) => (c === ' ' ? [] : [line.pens[at + i]]));
  const ask = (end, writer = 'word-printed', engine = source) => { const answer = openDesk({ ...engine, recoverDocument: () => ({ source: true, writer, margins: {} }) }), own = end ? text.slice(0, at + 11) : text; answer({ type: 'look', pages: [] });
    const row = { text: own, y: 84, glyphs: all.filter(g => g.i < at || (!end && g.i >= at + 11)), bars: [[line.pens[at] - .5, line.pens[at + 10] + 5]] }; return answer({ type: 'behind', at: row.glyphs.filter(g => g.i < at).length, row, run, texts: [` Karen Vance${end ? '' : ' '}`, ' \u4e00'] }); };
  for (const end of [false, true]) {
    const [places, lacking] = ask(end); assert.deepEqual(lacking, [], 'a letter the tables lack');
    assert.ok(places.some(pens => pens.length === 11 && truth.every((x, k) => Math.abs(x - pens[k]) < .02)), `${end}: ${JSON.stringify(places.map(p => p.slice(0, 3)))}`);
  }
  assert.deepEqual(ask(true, 'word'), [[], []], 'no printer\'s grid'); assert.equal(ask(true, null), null, 'nobody known'); assert.equal(ask(true, 'word-printed', { ...source, placesBehind: undefined }), null, 'an engine without it');
});

test('a confirmed manual Word break contributes no trailing space to the masked line', { skip }, async () => {
  const { openDesk } = await load('word_source/desk.mjs'), source = await load('word_source/engine/word-source.mjs');
  const run = { family: 'Times New Roman', sizePt: 12 }, column = { mode: 15, origin: 72, width: 348.3 };
  const margins = { left: column.origin, edge: column.origin + column.width, mode: 15, pitch: 16, seams: false };
  const read = (text, y, filled = false) => {
    const { lines: [line] } = layParagraph({ align: filled ? 'justify' : 'left', filled, runs: [{ ...run, text }] }, column, 'word');
    const glyphs = [...text].flatMap((c, i) => c === ' ' ? [] : [{ c, i, x: seen(line.pens[i]) * PT, run }]);
    return { text, y, glyphs, bars: [] };
  };
  const open = read('Ask the quick brown fox to read the note and send it back to us again.', 84, true);
  const first = open.text.indexOf('quick'), at = open.glyphs.findIndex(g => g.i === first);
  const row = { ...open, text: open.text.replace('quick', '     '), glyphs: open.glyphs.filter(g => g.i < first || g.i >= first + 5),
    bars: [[open.glyphs[at].x - .75, open.glyphs[at + 5].x - 3]] };
  const ask = (tail, shift = 0) => {
    const next = read(tail, 100);
    next.glyphs[1].x += shift;
    const answer = openDesk({ ...source, recoverDocument: () => ({ source: true, writer: 'word', margins }) });
    answer({ type: 'look', pages: [] });
    answer({ type: 'page', page: 1, rows: [row, next] });
    return answer({ type: 'try', page: 1, index: 0, at, run, row, texts: [' quick ', ' quicks ', ' quic '] });
  };
  // The short next line would fit above. A short first word is
  // insufficient since the gap after it may be a nonbreaking space.
  const got = ask('it');
  assert.equal(got?.slack, .10125);
  assert.ok(Math.abs(got.offs[0]) <= got.slack && got.offs[1] > got.slack && got.offs[2] < -got.slack);
  for (const other of [ask('Preparations are under way.'), ask('it', .375), ask('I will wait.')]) {
    assert.ok(!Number.isFinite(other?.offs?.[0]) || Math.abs(other.offs[0]) > .10125);
  }
});

test('a filled Word line is proven by the room it has for a text, never by the texts asked about', { skip }, () => {
  const run = { family: 'Times New Roman', sizePt: 12 }, mode = 14, origin = 72, width = 467;
  const text = 'the quick brown fox jumps over a lazy dog, and every good boy does fine while nobody minds the small print of an old contract.';
  const { lines: [line] } = layParagraph({ align: 'justify', runs: [{ ...run, text }] }, { origin, width, mode }, 'word');
  const first = text.indexOf('jumps'), after = first + 'jumps'.length;
  const glyphs = [...text.slice(0, line.to).trimEnd()].flatMap((c, i) => c === ' ' || (i >= first && i < after) ? [] : [{ c, i, x: seen(line.pens[i]) * PT, run }]);
  const row = { text: text.slice(0, line.to).replace('jumps', '     '), glyphs, bars: [[line.pens[first] - 1, line.pens[after] + 1]] };
  const ask = (texts, behind = 0) => { const own = glyphs.map(g => (g.i > first ? { ...g, x: g.x + behind } : g)); return tryBar({ ...row, glyphs: own }, own.findIndex(g => g.i > first), texts, { writer: 'word', margins: { left: origin, edge: origin + width, mode } }, { run }); }, fits = (got, n) => Math.abs(got.offs[n]) <= got.slack;
  // ("jumps" does stand there. The rows of random letters that used to prove a line missed it;
  // now the widths a text may have there are calculated, and there is room for one)
  const alone = ask([' jumps ']), other = ask([' testing ']), both = ask([' testing ', ' jumps ']);
  assert.ok(alone?.offs && fits(alone, 0) && !fits(other, 0));
  assert.deepEqual(both.offs, [other.offs[0], alone.offs[0]], 'the same for a text alone and among others');
  // the letters behind the bar half a point off: no text leaves them there, and the hidden word does not change that
  for (const texts of [[' testing '], [' jumps '], [' testing ', ' jumps ']]) assert.equal(ask(texts, .5), null);
  row.bars[0][1] -= 12;
  assert.deepEqual(ask([' jumps ']), { why: 'tab', side: 'right' }, 'a real text still needs two anchors');
});

test('a bar at one end of its line: the paragraph says where the line starts and ends, or why it does not', { skip }, () => {
  const doc = documents.find(d => d.paragraphs.some(p => p.align === 'justify')), why = {}, open = {}, n = { start: 0, end: 0 }, right = { start: 0, end: 0 };
  // several bars a page, each over the first or the last word of a line of one style;
  // once the black ends 8 pt before the line does, and then nothing says where the word ends
  for (const [side, short] of [['end', 0], ['start', 0], ['end', 8]]) for (const part of [0, 1, 2]) {
    const page = structuredClone(doc.pages[0]), hidden = new Map();
    page.forEach((row, k) => {
      const words = [...row.text.matchAll(/\S+/g)];
      if (k % 6 !== part * 2 + 1 || words.length < 6 || row.bars?.length || /\.{5}|\t/.test(row.text) || new Set(row.runs.map(r => r[1])).size > 1) return;
      const word = side === 'end' ? words.at(-1) : words[0], from = row.at.findIndex(i => i >= word.index), to = side === 'end' ? row.at.length : row.at.findIndex(i => i >= word.index + word[0].length);
      if (!/^[A-Za-z]{2,}$/.test(word[0])) return;
      row.bars = [[row.x[from] - 1, Math.max(row.x[from] + 4, row.x[to - 1] + 7 - short)]];
      hidden.set(k, { text: word[0], run: row.runs[0][1].split('|') });
      row.at.splice(from, to - from); row.x.splice(from, to - from);
    });
    const boxes = readPage(page), read = WP.rowsOf(boxes), answer = desk(), found = answer({ type: 'look', pages: [{ w: read.w, h: read.h, rows: read.rows }] });
    assert.equal(found.writer, 'word');
    const rows = answer({ type: 'page', page: 1, rows: read.rows }).paragraphs.flatMap(p => p.rows);
    assert.deepEqual(rows.map(r => r.index).toSorted((a, b) => a - b), read.rows.map((_, k) => k), 'every row keeps its number');
    for (const [k, { text, run: [family, size] }] of hidden) {
      const line = boxes.filter(b => b.lineId === `p1l${k}`), bar = boxes.find(b => b.type === 'redaction' && Math.abs(b.ink.x0 - page[k].bars[0][0] / PT) < .01 && Math.abs(b.y + 13 - page[k].y / PT) < 1);
      const there = side === 'end' ? WP.rowAround(read, bar, line.at(-1), null) : WP.rowAround(read, bar, null, line[0]);
      assert.ok(there && there.index === k && there.at === (side === 'end' ? page[k].at.length : 0), `row ${k}`);
      const got = answer({ type: 'try', page: 1, index: k, row: there.row, at: there.at, texts: [text, `${text}mm`].map(t => (side === 'end' ? ` ${t}` : `${t} `)), run: { family: WP.familyOf(family), bold: false, italic: false, sizePt: +size } });
      if (short) { assert.ok(got.why && !got.offs, `row ${k}: a width with one place to measure from`); open[got.why] = (open[got.why] || 0) + 1; continue; }
      if (got.why) { why[got.why] = (why[got.why] || 0) + 1; continue; }
      assert.equal(got.far, side);
      n[side]++;
      right[side] += Math.abs(got.offs[0]) <= got.slack + .04;
      assert.ok(got.offs[1] > got.slack, 'two letters more are too wide');
    }
  }
  assert.ok(n.end >= 3 && n.start >= 3, JSON.stringify({ n, why }));
  assert.ok(right.end === n.end && right.start === n.start, JSON.stringify({ right, n }));
  assert.ok(open.short >= n.end, `the black that ends too early says so: ${JSON.stringify(open)}`);
  assert.ok(why.ragged || why.last, `lines that are not filled say so: ${JSON.stringify(why)}`);
});

test('the finding in words', { skip }, () => {
  const margins = { left: 72, edge: 522 };
  assert.match(WP.verdict({ source: 'word', writer: 'word', margins }, { lines: 40, exact: 39 }), /^Laid by Word \(modern\), margins 1″ and 1\.25″ · 39 of 40 lines match/);
  assert.match(WP.verdict({ source: 'word', writer: null, margins }), /letters stay as read/);
  assert.match(WP.verdict({ source: null, why: 'mail' }), /e-mail/);
  assert.match(WP.verdict({ source: null, why: 'size', detail: '816 × 1073 pixels' }), /1073/);
  assert.match(WP.verdict({ source: null, why: 'lines' }), /Not Word/);
  const plain = WP.verdict({ source: null, why: 'plain', plain: true, writer: 'exact', margins }, { lines: 40, exact: 39 });
  assert.match(plain, /^Not known who wrote it: .*own widths · 39 of 40 lines match/);
  assert.doesNotMatch(plain, /Word/);
  assert.match(WP.verdict(null), /No text/);
  // Word measures in twips; 2.5 cm are 1,417 of them
  assert.match(WP.verdict({ source: 'word', writer: 'word', margins: { left: 70.85, edge: 555.3, look: { kern: true, ligatures: true } } }), /^Laid by Word \(modern\), kerned, margins 2\.5 cm and 2 cm$/);
});

test('its controls are on the page, and its functions load before what uses them', { skip }, () => {
  const { html } = build({ write: false }), at = f => html.indexOf(`src="plugins/word_source/${f}`);
  for (const id of ['toggle-word-source', 'word-source-bar', 'ws-edit', 'ws-save', 'ws-status']) assert.ok(html.includes(`id="${id}"`), `#${id}`);
  assert.ok(at('word-pages.js') > 0 && at('word-source.js') > at('word-pages.js'));
});
