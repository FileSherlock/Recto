// From a page that was read back to the Word document behind it.
//
//   qualifies({ w, h, lines })     may this page be Word's at all?
//   marginsOf(pages, { writer })   the text column its pages share
//   whoWrote(rows, { edge })       which writer lays the document's own lines
//   recoverPage(rows, { writer, margins })   paragraphs, and every letter where
//                                  the writer puts it
//   recoverDocument(pages)         all of it: [{ w, h, rows }] in, pages out
//   lineEnds(paragraphs, p, n, left)  what a line's paragraph says of its ends
//   tryBar(row, at, texts, found)  which texts may stand under a line's bar
//
// rows as in word-rows.mjs, top to bottom, points. Nothing here reads a
// file, a font or a page: the caller brings the rows and takes the result,
// so each step can be used, tested or replaced alone. word-docx.mjs turns
// the result into a .docx, word-line.mjs lays it again.
//
// A page is Word's because its lines come back, not because it looks like
// it. Where no writer brings them back but margins and line breaks are
// Word's, the page is said to be Word's with an unknown writer, and its
// letters stay where they were read.
import { WRITERS, countRuns, designWidth, layParagraph, letter, sameRun } from './word-line.mjs';
import { EIGHTH, LABEL as LIST, blankAfter, blankBefore, explainRow, likelyTwips, pensOf, plainPens, recount, runsOf, settle, settleEdits, startTwips, stretchesOf, tryTexts } from './word-rows.mjs';

const sum = (list, f = v => v) => list.reduce((s, v) => s + f(v), 0);
const most = (list, key = v => v) => {
  const count = new Map();
  for (const v of list) count.set(key(v), (count.get(key(v)) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
};

// ── may it be Word's? ──

const LABEL = /^\W{0,3}(from|to|cc|bcc|sent|date|subject|reply-to|importance|attachments)\s*:/i;
const RAW = /^\W{0,3}(received|return-path|delivered-to|content-type|mime-version|message-id|dkim-signature|arc-[\w-]+|x-[\w-]+)\s*:|^--\S{8,}/i;

// Pages of a US Letter original at 96 dpi are 816 x 1056. The ones that are
// not were usually exported again, and nothing of the first layout is left
// to measure. An e-mail starts with its header, lines: the text of the first
// page's lines from the top, { text, y } with y in points.
export function qualifies({ w, h, lines = [] }) {
  if (w !== 816 || h !== 1056) return { ok: false, why: 'size', detail: `${w} × ${h} pixels, not 816 × 1056` };
  const read = lines.filter(l => /[\p{L}\p{N}>-]/u.test(l.text || '')).slice(0, 5);
  const top = read.filter(l => (l.y ?? 0) < 144);
  const header = top.length && LABEL.test(top[0].text) && read.filter(l => LABEL.test(l.text)).length >= 2;
  const raw = top.some(l => RAW.test(l.text)) || top.filter(l => /^\s*>/.test(l.text)).length >= 2;
  if (header || raw) return { ok: false, why: 'mail', detail: 'starts with an e-mail header' };
  return { ok: true };
}

// ── who wrote it? ──

const round = v => Math.round(v * 20) / 20 + 0;          // to a twip
const QUARTER = 18;                                      // margins and indents people set: quarters of an inch
const nearQuarter = x => Math.abs(x - Math.round(x / QUARTER) * QUARTER) < .12;

// Lay the longer rows by every writer, those that end at the column's edge
// as justified lines too. The one that brings back most letters wins if it
// brings back at least two rows in five and at least four. (Three in five for
// a printer of 1200 dpi, whose unit is finer than a page shows, and for a
// printed file: of 13,000 documents 14 short ones a browser had printed came
// back at 40 to 46 % so, one at 58, and no real one below 65.) Without a
// printer grid, plain widths also lay what a browser prints, so there the
// lines must start where Word's rulers put them. mode: which way of
// sharing out the blanks more of the justified lines were laid by, if any.
export function whoWrote(rows, { edge = null, sample = 60, writers = Object.keys(WRITERS), slack = EIGHTH } = {}) {
  let long = rows.map(recount).filter(r => r.glyphs.length >= 12 && !(r.bars || []).length && !/\.{5}/.test(r.text));
  if (long.length > sample) long = long.filter((_, i) => Math.floor(i * sample / long.length) !== Math.floor((i - 1) * sample / long.length));
  const tried = [];
  for (const writer of writers) {
    const t = { writer, rows: 0, exact: 0, letters: 0, placed: 0, modes: { 14: 0, 15: 0 } }, starts = [];
    for (const row of long) {
      let found = explainRow(row, writer, { most: 1, slack });
      if (!found) continue;
      const last = row.glyphs.at(-1), filled = edge != null && !found.exact && Math.abs(last.x + width(last.c, last.run) - edge) < .8;
      if (filled) for (const mode of WRITERS[writer].dpi ? [15, 14] : [15]) {
        const justified = explainRow(row, writer, { most: 1, end: edge, mode, slack });
        if (!justified?.exact) continue;
        t.modes[mode]++;
        if (!found.exact || justified.edits < found.edits) found = justified;
      }
      t.rows++;
      t.letters += found.letters;
      t.placed += found.placed;
      if (found.exact) { t.exact++; starts.push(found.stretches.at(-1).x); }
    }
    if (!WRITERS[writer].dpi && starts.filter(nearQuarter).length * 2 < starts.length) t.exact = t.placed = 0;
    tried.push(t);
  }
  const best = tried.toSorted((a, b) => b.placed - a.placed)[0], { modes } = best;
  const profile = WRITERS[best.writer], found = best.exact >= 4 && best.exact >= (profile.dpi === 1200 || profile.pdf !== 'word' ? .6 : .4) * best.rows;
  return { writer: found ? best.writer : null, share: best.rows ? best.exact / best.rows : 0, tried,
    mode: found && modes[14] !== modes[15] ? (modes[14] > modes[15] ? 14 : 15) : null };
}

// Where no writer lays the lines as they stand, the page may have been moved
// or scaled a little after it was printed. Two things say so: its lines start
// beside the places a ruler has, all by the same bit, and laid with room to
// spare they drift evenly along the line. Seen in the archive: an affidavit
// 1.0001 times itself (what 10,201 printer units shown on 10,200 would give)
// and 53 pages a sixth of a pixel to the left.
//   -> { writer, share, tried, mode, place } or null
const ROOM = .06 * .75, LOOSE = .03 * .75;                // hundredths of a pixel, in points
const spread = (list, n) => (list.length <= n ? list : list.filter((_, i) => Math.floor(i * n / list.length) !== Math.floor((i - 1) * n / list.length)));
export function whoPrinted(pages, { edge = null, sample = 60 } = {}) {
  const rows = pages.flat(), long = rows.filter(r => r.glyphs.length >= 12 && !(r.bars || []).length).map(recount);
  if (long.length < 8) return null;
  const from = most(long, r => r.glyphs[0].x)[0], off = from - Math.round(from / QUARTER) * QUARTER, few = spread(long, 24);
  // the start is seen to a quarter pixel: the page may lie anywhere within it
  const starts = Math.abs(off) < .6 ? [0, -.075, -.025, .025, .075].map(d => ({ scale: 1, shift: off + d })) : [{ scale: 1, shift: 0 }], tried = [];
  for (const start of starts) for (const writer of Object.keys(WRITERS)) {
    if (WRITERS[writer].pdf === 'word') continue;
    const back = laidWithRoom(settle(few, start), writer, edge).length;
    if (back >= .3 * few.length) tried.push({ start, writer, back });
  }
  let best = null;
  for (const { start, writer } of tried.sort((a, b) => b.back - a.back).slice(0, 3)) {
    let place = start, moved = 1;
    for (let round = 0; round < 6 && place && moved > 2e-6; round++) {
      const next = fitPlace(settle(spread(long, sample), place), writer, edge, place);
      moved = next ? Math.abs(next.scale - place.scale) + Math.abs(next.shift - place.shift) / 612 : 0;
      place = next;
    }
    if (!place) continue;
    const found = whoWrote(settle(rows, place), { edge, sample, writers: [writer], slack: EIGHTH + LOOSE });
    if (found.writer && (!best || found.share > best.share)) best = { ...found, place: { ...place, slack: LOOSE } };
  }
  return best;
}
const laidWithRoom = (rows, writer, edge) => rows.flatMap(row => [null, edge].map(end => explainRow(row, writer, { most: 0, end, slack: EIGHTH + ROOM })).find(f => f?.exact) ?? []);
// The even drift of the lines that come back with some room, put on top of
// the place they were settled by. null: too few come back. A line may have
// taken a start one unit off and so hidden part of the drift: the scale is read
// inside the lines only, the shift off the middle one of them.
function fitPlace(rows, writer, edge, place) {
  const back = laidWithRoom(rows, writer, edge), lines = [];
  if (back.length < 4 || back.length < .3 * rows.length) return null;
  for (const s of back.flatMap(f => f.stretches)) {
    const pens = pensOf(s, WRITERS[writer]), points = s.seen.flatMap((x, i) => (x === undefined ? [] : [[pens[i], x]]));
    lines.push({ points, mx: sum(points, p => p[0]) / points.length, my: sum(points, p => p[1]) / points.length });
  }
  const slope = sum(lines, l => sum(l.points, ([x, y]) => (x - l.mx) * (y - l.my))) / sum(lines, l => sum(l.points, ([x]) => (x - l.mx) ** 2));
  if (!(Math.abs(slope - 1) < 1e-3)) return null;
  return { scale: place.scale * slope, shift: place.shift + place.scale * median(lines.map(l => l.my - slope * l.mx)) };
}

// ── the page's own measures ──

const width = (c, run) => (designWidth(c, run) ?? .5) * run.sizePt;
const SEAMS = 4;                                          // in one line, once the writer is known

// What a row says of itself: where it starts and ends, its label, its first
// word. Starts are twips where a writer explains the row, else as seen.
function measure(row, writer, slack = EIGHTH) {
  const found = (writer && explainRow(row, writer, { most: SEAMS, slack })) || { stretches: stretchesAsSeen(row) }, { stretches } = found;
  const at = k => stretches[k].exact ? startTwips(stretches[k], writer) / 20 : row.glyphs.find(g => g.i === stretches[k].from).x;
  const first = row.glyphs[0], last = row.glyphs.at(-1), bars = row.bars || [];
  const m = { row, found, y: row.y, size: most(row.glyphs, g => g.run.sizePt)[0], left: at(0), label: null };
  // a gap of its own after a short label: the text hangs from there
  const next = stretches[1] ?? null, second = next && next.after === 'tab' ? next.from : gapAfterLabel(row);
  const lead = row.text.slice(first.i, stretches[0].to).trim();
  if (next?.after === 'bar' && LIST.test(lead)) {
    // the text after the mark starts with a bar: it hangs where the bar begins
    const x = bars.find(([, x1]) => x1 > first.x)?.[0] ?? next.x;
    m.label = lead;
    m.text = Math.abs(x - Math.round(x / QUARTER) * QUARTER) < 3 ? Math.round(x / QUARTER) * QUARTER : round(x);
    m.barText = true;
  } else if (second != null && LIST.test(row.text.slice(first.i, second).trim())) {
    // a gap the reader counted as two blanks: it is the label's tab
    if (writer && row.tabAt == null && next?.from !== second) return measure({ ...row, tabAt: second }, writer, slack);
    m.label = row.text.slice(first.i, second).trim();
    m.text = next?.from === second ? at(1) : row.glyphs.find(g => g.i === second).x;
  }
  if (bars.some(([x0]) => x0 < first.x)) { m.bar = true; m.left = Math.min(m.left, ...bars.map(b => b[0])); }
  m.start = m.text ?? m.left;
  m.end = last.x + width(last.c, last.run);
  // where the exact layout has the line end, which is what breaks it
  const tail = stretches.at(-1);
  if (tail.exact && !found.justified && tail.after !== 'leader') m.laid = tail.x + sum(tail.glyphs, g => g.em * g.run.sizePt);
  if (bars.some(([, x1]) => x1 > last.x)) { m.barEnd = true; m.end = Math.max(m.end, ...bars.map(b => b[1])); }
  const word = [];
  for (const g of row.glyphs) { if (word.length && g.i !== word.at(-1).i + 1) break; word.push(g); if (/[-–—]/.test(g.c)) break; }
  m.word = m.bar ? Infinity : sum(word, g => width(g.c, g.run));
  m.blank = width(' ', last.run);
  m.sure = writer ? !!found.exact : row.whole !== false;
  return m;
}
// Cut at its gaps, for want of a writer that explains it. A label is followed
// by a tab even where that is no wider than two blanks.
function stretchesAsSeen(row) {
  const parts = stretchesOf(row).map(([from, to, after]) => ({ from, to, after, exact: false }));
  const second = gapAfterLabel(row), first = row.glyphs[0].i;
  if (second != null && parts[0].to > second && LIST.test(row.text.slice(first, second).trim()))
    parts.splice(0, 1, { from: first, to: first + row.text.slice(first, second).trimEnd().length, after: null, exact: false }, { ...parts[0], from: second, after: 'tab' });
  return parts;
}
function measured(rows, writer, slack, edge = null) {
  const all = rows.filter(r => r.glyphs.length).toSorted((a, b) => a.y - b.y).map(r => measure(recount(r), writer, slack));
  // A printed line comes back whole or not at all, a filled one only with the
  // edge it fills: ask those with the edge the page seems to have.
  if (writer && edge != null && WRITERS[writer].pdf !== 'word') for (const m of all) {
    if (m.sure || Math.abs(m.end - edge) > 1.2) continue;
    const found = explainRow(m.row, writer, { most: 0, end: edge, slack });
    if (!found?.exact) continue;
    m.sure = true;
    if (!m.bar) { const left = startTwips(found.stretches[0], writer) / 20; if (m.start === m.left) m.start = left; m.left = left; }
  }
  // A label nearly as wide as its hang leaves no gap to see. It is one where
  // the text after it starts where the page's other labels have theirs, or
  // where the line below starts.
  const hangs = all.filter(m => m.label && !m.barText).map(m => m.text);
  return all.map((m, n) => {
    const g = m.row.glyphs, k = g.findIndex((q, j) => j && q.i > g[j - 1].i + 1), below = all[n + 1];
    if (m.label || k < 1 || !LIST.test(m.row.text.slice(g[0].i, g[k].i).trim())) return m;
    const hung = below && below.y - m.y < 40 && Math.abs(below.left - g[k].x) < .2 && g[k].x > m.left + 5;
    return hung || hangs.some(x => Math.abs(x - g[k].x) < .3) ? measure({ ...m.row, tabAt: g[k].i }, writer, slack) : m;
  });
}
function gapAfterLabel(row) {
  if (row.tabAt != null) return row.tabAt;
  const k = row.glyphs.findIndex((g, j) => j && g.i > row.glyphs[j - 1].i + 1);
  if (k < 1) return null;
  const gapAt = j => row.glyphs[j].x - row.glyphs[j - 1].x - width(row.glyphs[j - 1].c, row.glyphs[j - 1].run);
  // a stretched line's blanks are all as wide: then nothing sets this one apart
  const others = row.glyphs.flatMap((g, j) => (j > k && g.i === row.glyphs[j - 1].i + 2 ? [gapAt(j)] : []));
  return gapAt(k) > 2.5 * width(' ', row.glyphs[k - 1].run) && !(others.length > 2 && gapAt(k) < 1.2 * median(others)) ? row.glyphs[k].i : null;
}

// The line pitch, points. Seen in whole pixels it falls into two neighbours,
// and where paragraphs are short the space between them may be as common:
// the closest pitch that a good part of the lines has.
function pitchOf(gaps) {
  const count = new Map();
  for (const g of gaps) { const k = Math.round(g / .75); count.set(k, (count.get(k) || 0) + 1); }
  const pair = k => (count.get(k) || 0) + (count.get(k + 1) || 0), top = Math.max(0, ...[...count.keys()].map(pair));
  const k = [...count.keys()].sort((a, b) => a - b).find(k => pair(k) >= .4 * top);
  if (k == null) return 14;
  return .75 * (k * (count.get(k) || 0) + (k + 1) * (count.get(k + 1) || 0)) / pair(k);
}
// Are this line's blanks stretched, or shrunk to let one more word in? The
// printer grid alone moves a line's end by less than half a point.
function filled(m) {
  const bars = m.row.bars || [];
  let extra = 0, blanks = 0;
  for (let k = 1; k < m.row.glyphs.length; k++) {
    const a = m.row.glyphs[k - 1], b = m.row.glyphs[k], n = b.i - a.i - 1;
    if (n < 1 || a.x < m.start - .5 || bars.some(([x0, x1]) => x1 > a.x && x0 < b.x)) continue;
    extra += b.x - a.x - width(a.c, a.run) - n * m.blank;
    blanks += n;
  }
  return blanks > 0 && Math.abs(extra) > .5;
}
const median = list => list.toSorted((a, b) => a - b)[list.length >> 1];

// The column a document's pages share, from pages: a list of rows each. Every
// wrapped line ends before the right edge, and its next word would not. Of
// the edges people set, the one most lines agree on. The left one is where
// lines start, or the mirror of the right one about the lines that are centred.
// Only lines that came back are asked, or without a writer the wholly read
// ones: a page has more on it than Word's text (stamps, notes, numbers).
// place: where the pages sit (whoPrinted); the margins are then the ones the
// writer had. edge: the right one as it looked before the writer was known.
export function marginsOf(pages, { writer = null, width: pageWidth = 612, place = null, edge = null } = {}) {
  const all = pages.map(rows => measured(settle(rows, place), writer, EIGHTH + (place?.slack ?? 0), edge)), column = columnOf(all, pageWidth);
  return { ...column, spaced: apart(all, column.edge, column.pitch), ...(place ? { place } : {}) };
}
function columnOf(pages, pageWidth) {
  const every = pages.flat(), trusted = every.filter(m => m.sure);
  const gaps = pages.flatMap(ms => ms.slice(1).map((m, k) => m.y - ms[k].y)).filter(g => g > 5 && g < 40);
  const pitch = pitchOf(gaps);
  const pairsOf = asked => pages.flatMap(ms => ms.slice(1).flatMap((b, k) => {
    const a = ms[k], gap = b.y - a.y;
    return asked.has(a) && asked.has(b) && gap > 0 && gap <= pitch + 2.5 && !b.label && Math.abs(b.size - a.size) < .3 && !a.barEnd && Number.isFinite(b.word) ? [[a.end, a.end + a.blank + b.word]] : [];
  }));
  // The lines that came back speak for the page, unless no two of them follow
  // each other: a filled line comes back only once the edge is known, so on a
  // justified page they are the last lines of its paragraphs, and those say
  // nothing about the edge.
  let all = trusted.length >= 4 ? trusted : every, pairs = pairsOf(new Set(all));
  if (!pairs.length && all !== every) { all = every; pairs = pairsOf(new Set(all)); }
  // (where a bar opens a line its black starts, a little before the text)
  const open = all.filter(m => !m.bar), starts = most(open, m => round(m.left)), lefts = [...new Set(open.map(m => round(m.left)))].filter(x => open.filter(m => Math.abs(m.left - x) < .15).length >= Math.max(2, all.length * .03));
  let left = Math.min(...(lefts.length ? lefts : [starts[0] ?? 72]));
  const ends = all.filter(m => !m.barEnd).map(m => m.end);
  // justified lines end at the edge, to about half a point
  const full = all.filter(m => !m.barEnd && filled(m)).map(m => m.end), at = full.length >= 4 ? most(full, e => Math.round(e))[0] : null;
  const shared = at != null && full.filter(e => Math.abs(e - at) < 1).length >= .5 * full.length ? median(full.filter(e => Math.abs(e - at) < 1)) : null;
  // lines that start nowhere in particular are centred in the column, or end at its edge
  const loose = all.filter(m => !m.bar && !m.barEnd && !m.label && m.left > left + 1 && !lefts.some(x => Math.abs(x - m.left) < .15));
  const placed = edge => loose.filter(m => Math.abs((m.left + m.end) / 2 - (left + edge) / 2) < .25 || Math.abs(m.end - edge) < .25).length;
  let best = { edge: pageWidth - left, score: -Infinity };
  for (let k = 0; k <= (pageWidth - 200) / .9; k++) {
    const edge = pageWidth - k * .9, likely = Math.abs(edge - pageWidth + left) < .01 ? 8 : niceness(edge);
    if (shared != null && Math.abs(edge - shared) > .9) continue;
    // a line beyond the edge speaks against it, but a paragraph may have an edge
    // of its own; and among edges that do about as well, the one people set
    const votes = pairs.filter(([lo, hi]) => lo <= edge + .3 && hi > edge).length - ends.filter(e => e > edge + .3).length / 2;
    const score = votes + likely * .025 * pairs.length + placed(edge) * Math.max(1, .1 * pairs.length);
    if (score > best.score) best = { edge: round(edge), score };
  }
  const { edge } = best, middle = (left + edge) / 2;
  // paragraphs indented on the right: narrower edges that enough of the other lines agree on
  const rest = pairs.filter(([lo, hi]) => !(lo <= edge + .3 && hi > edge)), others = [];
  for (const narrow of [9, 18, 27, 36, 54, 72].map(d => edge - d)) {
    const votes = rest.filter(([lo, hi]) => lo <= narrow + .3 && hi > narrow).length;
    if (votes >= 5 && votes >= .15 * pairs.length && votes > (others[0]?.votes ?? 0)) others.splice(0, 1, { edge: round(narrow), votes });
  }
  const [mid, times] = most(all.filter(m => !m.bar && !m.barEnd && !m.label && !lefts.includes(round(m.left)) && Math.abs((m.left + m.end) / 2 - middle) < 40),
    m => Math.round((m.left + m.end) / 2 * 5) / 5);
  if (times >= 3 && Math.abs(mid - middle) > .35 && 2 * mid - edge <= left + .2 && 2 * mid - edge > 17) left = round(2 * Math.round(mid * 4) / 4 - edge);
  return { left, edge, narrow: others[0]?.edge ?? null, pitch, wraps: { votes: pairs.filter(([lo, hi]) => lo <= edge + .3 && hi > edge).length, of: pairs.length } };
}
// How likely a person sets this length: an inch, a quarter of one, and so on.
const niceness = v => [72, 36, 18, 9, 7.2, 3.6, 1.8].reduce((n, step, k) => n || (Math.abs(v / step - Math.round(v / step)) < 1e-6 ? 8 - k : 0), 0);

// The edge of one paragraph: the page's where its lines allow it, else the
// likeliest length they do allow.
function ownEdge(g, edge) {
  let lo = -Infinity, hi = Infinity;
  for (let k = 1; k < g.length; k++) {
    const a = g[k - 1];
    if (a.barEnd) continue;
    lo = Math.max(lo, a.laid ?? a.end - .3);
    if (Number.isFinite(g[k].word)) hi = Math.min(hi, (a.laid ?? a.end) + (a.blanks ?? 1) * a.blank + g[k].word);
  }
  if (edge >= lo - 1e-6 && edge < hi || lo >= hi) return edge;
  let best = null;
  for (let tenth = Math.ceil(lo * 10); tenth < Math.min(hi, lo + 80) * 10; tenth++) {
    const nice = niceness(tenth / 10);
    if (!best || nice > best.nice) best = { at: tenth / 10, nice };
  }
  return best?.at ?? edge;
}

// ── paragraphs ──

// The room this line's first word would have left on the line before, had it
// gone there: less than none where the line had to break. n: the blanks
// between them.
const room = (a, b, edge, n = 1) => edge - (a.laid != null && !a.barEnd ? a.laid - 1e-6 : a.end - .05) - n * a.blank - b.word - (a.row.bars?.length ? .3 : 0);
// Does whoever typed this put two blanks after a sentence? null: no telling.
const SENTENCE = /[.!?:]["\u201d\u2019)]*$/;
function doublesBlanks(ms) {
  let one = 0, two = 0;
  for (const { row } of ms) for (const [, gap] of row.text.matchAll(/[a-z)][.!?]["\u201d\u2019)]*( +)(?=[\p{Lu}\u201c])/gu)) if (gap.length === 1) one++; else if (gap.length === 2) two++;
  return one + two ? two > one : null;
}
// Do this document's paragraphs stand apart? Asked where one surely ends:
// there was an inch to spare, or the next line has a label.
function apart(pages, edge, pitch) {
  let gap = 0, none = 0;
  for (const ms of pages) for (let k = 1; k < ms.length; k++) {
    const d = ms[k].y - ms[k - 1].y;
    if (d < 5 || d > 4 * pitch || !(ms[k].label || room(ms[k - 1], ms[k], edge) > 80)) continue;
    if (d > pitch + 1.6) gap++; else none++;
  }
  return gap >= 3 && gap >= 2 * none;
}
// The edge a centred line is centred to, or null.
const centred = (m, left, edges) => edges.find(e => e && Math.abs((m.left + m.end) / 2 - (left + e) / 2) < .35 && m.left > left + 1) ?? null;

export function recoverPage(rows, { writer = null, margins = null, width: pageWidth = 612, height: pageHeight = 792 } = {}) {
  const place = margins?.place ?? null, slack = EIGHTH + (place?.slack ?? 0), ms = measured(settle(rows, place), writer, slack, margins?.edge);
  if (!ms.length) return { writer, page: null, paragraphs: [], lines: 0, exact: 0, placed: 0, letters: 0 };
  const { left, edge, narrow, pitch, wraps, mode = null } = margins ?? columnOf([ms], pageWidth);

  const groups = [], doubled = doublesBlanks(ms), { spaced = apart([ms], edge, pitch) } = margins ?? {};
  for (const m of ms) {
    const g = groups.at(-1), before = g?.at(-1);
    // (a picture in the line may need a little more height than its letters)
    const near = before && m.y - before.y <= Math.min(pitch, g.length > 1 ? g[1].y - g[0].y : pitch) + (m.row.bars?.length ? .3 * pitch : 1.6) && m.y > before.y + 5;
    const inside = narrow && g?.every(q => q.barEnd || q.end <= narrow + .3);
    const listed = before?.found.stretches.some(s => s.after === 'leader');
    const blanks = before && SENTENCE.test(before.row.text.trimEnd()) && (doublesBlanks(g) ?? doubled) ? 2 : 1;
    let goes = near && !m.label && !listed && Math.abs(m.size - before.size) < .3;
    if (goes) {
      const left = room(before, m, inside ? narrow : edge, blanks), lo = before.laid ?? before.end - .3;
      // Where paragraphs stand apart, lines that do not may still share an
      // edge of their own: every line ends before it, every next word goes over
      if (left >= 0) goes = spaced && left < 80 && Math.max(lo, g.lo ?? -Infinity) < Math.min(edge - left, g.hi ?? Infinity);
      if (goes) { g.lo = Math.max(lo, g.lo ?? -Infinity); g.hi = Math.min(edge - left, g.hi ?? Infinity); }
    }
    if (goes) {
      const mid = centred(before, left, [edge, narrow]) && centred(m, left, [edge, narrow]);
      const body = g.length > 1 ? g[1].left : g[0].label ? g[0].text : null;
      // (a numbered paragraph of a filing: the number stands indented, the lines after it start at the margin)
      const numbered = g.length === 1 && g[0].label && before.left > left + 5 && Math.abs(m.left - left) < (m.bar ? 2.5 : .2);
      goes = mid || numbered || (body != null ? Math.abs(m.left - body) < (m.bar ? 2.5 : .2) : m.left <= before.left + .2 || m.left - before.left <= 72);
      if (goes) { g.mid ??= mid; before.blanks = blanks; }
    }
    if (goes) g.push(m); else groups.push([m]);
  }
  const paragraphs = groups.map((g, n) => paragraphOf(g, { left, edge, narrow, writer, slack, before: n ? groups[n - 1].at(-1) : null, pitch }));
  const page = { width: pageWidth, height: pageHeight, left, right: round(pageWidth - edge), edge, wraps, mode };
  for (const p of paragraphs) check(p, page, writer, slack);
  // back to where the page is seen
  if (place) for (const p of paragraphs) for (const r of p.rows) if (r.pens) for (const [i, x] of r.pens) r.pens.set(i, place.shift + place.scale * x);
  return { writer, page, pitch, paragraphs,
    lines: sum(paragraphs, p => p.rows.length), exact: sum(paragraphs, p => p.rows.filter(r => r.exact).length),
    letters: sum(paragraphs, p => sum(p.rows, r => r.letters)), placed: sum(paragraphs, p => sum(p.rows, r => r.placed)) };
}

function paragraphOf(g, { left, edge, narrow, before, pitch, writer, slack }) {
  const first = g[0], rest = g.slice(1), full = g.slice(0, -1);
  const body = rest.find(m => !m.bar)?.left ?? first.text ?? first.left;
  // too little to see, but the letters say so: only a filled line comes back
  const fills = m => writer && !m.found.exact && explainRow(m.row, writer, { end: own, most: 1, slack })?.exact;
  // and a line that comes back unstretched and without a seam is not a filled one,
  // even where a few ragged lines end alike
  const plainly = m => writer && m.found.exact && !m.found.edits;
  let align = 'left', own = edge;
  // a justified paragraph may have an edge of its own
  const ends = full.filter(m => !m.barEnd).map(m => m.end), common = ends.length > 1 ? median(ends) : null;
  if (common != null && Math.abs(common - edge) > .7 && common < edge) own = edge - Math.round((edge - common) / .9) * .9;
  const mid = !first.label && (g.mid || !rest.length) && !full.some(filled) ? centred(first, left, [edge, narrow]) : null;
  if (mid) align = 'center';
  else if (full.length && full.every(m => Math.abs(m.end - own) < .75 || m.barEnd) && full.some(m => !plainly(m) && (filled(m) || fills(m)))) align = 'justify';
  else if (!rest.length && !first.label && Math.abs(first.end - edge) < .3 && first.left > left + 100) align = 'right';
  const plain = align === 'center' || align === 'right';
  return { align, left: plain ? 0 : round(body - left), first: plain ? 0 : round(first.left - body), 
    right: mid ? round(edge - mid) : plain ? 0 : round(edge - (align === 'justify' ? own : ownEdge(g, edge))),
    label: first.label, tabs: [], rows: g.map(m => ({ row: m.row, y: m.y, found: m.found, blanks: m.blanks ?? 1, ...(m.bar ? { barStart: m.left } : {}), ...(m.barEnd ? { barEnd: m.end } : {}), ...(m.barText ? { barText: true } : {}) })), y: first.y,
    lead: rest.length ? (g.at(-1).y - first.y) / rest.length : pitch, gap: before ? first.y - before.y : 0 };
}
// The paragraph's text, one run per style, its rows joined by the blank they
// were broken at. Each row learns where its letters went (map) and where it
// starts. A bar is a thing in the line. How much room stands between the
// letters beside it is known to a printer unit, and the blanks between words
// belong to the text, so the bar gets what they leave.
const THING = '\u00a0';
function assemble(p, page) {
  const { dpi } = WRITERS[p.writer ?? 'exact'];
  const runs = [], style = r => ({ family: r.family, bold: r.bold, italic: r.italic, sizePt: r.sizePt, underline: r.underline, color: r.color });
  let length = 0;
  const add = (text, run) => {
    const last = runs.at(-1);
    if (last && sameRun(last, run)) last.text += text; else runs.push({ ...run, text });
    length += text.length;
  };
  const body = page.left + p.left;
  p.rows.forEach((r, n) => {
    const { row, found } = r, first = row.glyphs[0], last = row.glyphs.at(-1), parts = found.stretches;
    const put = (size, run, before, after, fresh) => {
      if (before) add(' ', style(run));
      add(THING, { ...style(run), gap: Math.max(0, size), ...(fresh ? { fresh } : {}) });
      if (after) add(' ', style(run));
    };
    const thing = (from, to, run, before, after, { frac = .25, blank: laid } = {}) => {
      // (beside a bar may stand a face nobody measured)
      const b = letter(' ', run, p.writer ?? 'exact'), blank = !b ? width(' ', run) : dpi ? (laid ?? b.b) * 72 / dpi : b.w * run.sizePt / 1000;
      const lead = blankBefore(before), trail = blankAfter(after), room = to - from - (lead + trail) * blank, fits = room > 2, wide = fits ? room : to - from;
      // on the grid a thing takes whole units only: a quarter more keeps this many
      put(dpi ? (Math.round(wide * dpi / 72) + frac) * 72 / dpi : wide, run, lead && fits, trail && fits);
    };
    r.offset = length;
    r.map = new Map();
    let end = n ? body : body + p.first;
    if (r.barStart != null) thing(end, startOf(parts[0], row), first.run, null, first.c, parts[0]);
    for (const s of parts) {
      const runsHere = runsOf(row, s.from, s.to, s.ahead);
      if (s === parts[1] && r.barText) { add('\t', style(runs.at(-1))); end = body; }
      if (s.after === 'bar' && s.bar && !(s === parts[1] && r.barText)) put(s.bar.size, runsHere[0], s.bar.trail, s.bar.lead, s.bar.fresh);
      else if (s.after === 'bar') thing(end, startOf(s, row), runsHere[0], s === parts[1] && r.barText ? null : row.glyphs.findLast(q => q.i < s.from).c, row.text[s.from]);
      else if (s !== parts[0]) add('\t', style(runs.at(-1)));
      for (let i = s.from; i < s.to; i++) { r.map.set(i, length); add(row.text[i], style(runsHere[i - s.from])); }
      const g = row.glyphs.findLast(q => q.i < s.to);
      end = s.exact ? s.x + s.length : g.x + width(g.c, g.run);
    }
    const tail = parts.at(-1).tail;
    if (tail) put(tail.size, last.run, tail.trail, false);
    else if (r.barEnd != null) thing(end, r.barEnd, last.run, last.c, null);
    if (n < p.rows.length - 1 && (r.barEnd != null || !/[-\u2013\u2014]$/.test(row.text.slice(first.i, last.i + 1)))) add(' '.repeat(r.blanks), style(runs.at(-1)));
  });
  return runs;
}
const startOf = (stretch, row) => stretch.exact ? stretch.x : row.glyphs.find(g => g.i === stretch.from).x;

// Tab stops that put a stretch after a gap where it stands, from the margin.
// What follows leader dots ends at its stop, and so does what ends at the
// column's edge from no particular place.
function stopsFor(p, page) {
  const stops = [];
  for (const r of p.rows) for (const s of r.found.stretches.slice(1)) {
    if (s.after === 'bar') continue;
    const leader = s.after === 'leader', g = r.row.glyphs.findLast(q => q.i < s.to), end = s.exact ? s.x + s.length : g.x + width(g.c, g.run);
    const start = round((s.exact ? startTwips(s, p.writer) / 20 : startOf(s, r.row)) - page.left);
    if (p.first < 0 && !leader && Math.abs(start - p.left) < .2) continue;        // the hang is a stop by itself
    const ends = leader || (s === r.found.stretches.at(-1) && !r.found.justified && Math.abs(end - page.edge) < (s.exact ? .13 : .3));
    const at = !ends ? start : Math.abs(end - page.edge) < .3 ? round(page.edge - page.left) : round((s.exact ? likelyTwips(end, p.writer, .1) / 20 : end) - page.left);
    if (!stops.some(t => Math.abs(t.at - at) < .2)) stops.push({ at, align: ends ? 'right' : 'left', ...(leader ? { leader: '.' } : {}) });
  }
  return stops.sort((a, b) => a.at - b.at);
}

// Lay the recovered paragraph and hold it to the rows. Lines that need a
// seam get one, and what does not come back is said to be as read. (Without
// a grid, text after some list marks stands .005 pt left of its tab stop.)
function check(p, page, writer, slack) {
  p.writer = writer;
  // a justified line is explained by the edge it fills, rather than by seams
  // or a tab that happen to do as well
  if (writer && p.align === 'justify') for (const [k, r] of p.rows.entries()) {
    const odd = found => found.edits + 2 * found.stretches.filter((s, n) => n && s.after === 'tab').length;
    if (r.found.exact && (k === p.rows.length - 1 || !odd(r.found))) continue;
    const filled = explainRow(r.row, writer, { end: page.edge - p.right, most: SEAMS, mode: page.mode, broken: r.blanks, slack });
    if (filled?.exact && (!r.found.exact || odd(filled) < odd(r.found))) r.found = filled;
  }
  p.runs = assemble(p, page);
  p.tabs = stopsFor(p, page);
  const column = { origin: page.left, width: page.edge - page.left, mode: page.mode }, whole = p.runs, seams = [];
  let laid;
  const lay = () => {
    p.runs = seams.length ? cutRuns(whole, seams) : whole;
    laid = layParagraph(p, column, writer ?? 'exact');
    for (const r of p.rows) hold(r, writer && laid.lines?.find(l => l.from === r.offset), writer, slack);
  };
  lay();
  // Seams, from the top: where a row comes back only with a new piece of
  // text in it. A seam starts Word's count of 256 anew, so what the paragraph
  // cuts by itself is looked up again after each. Where the line starts is
  // known by now, to a printer unit.
  if (WRITERS[writer]?.dpi && WRITERS[writer].pdf === 'word') for (const [n, r] of p.rows.entries()) {
    if (r.exact) continue;
    const start = p.align === 'left' || p.align === 'justify' ? page.left + p.left + (n ? 0 : p.first) : null;
    const back = new Map([...r.map].map(([i, at]) => [at, i])), kept = [...seams];
    let best = { placed: r.placed, seams: kept };
    for (let round = 0; round < 3 && !r.exact; round++) {
      const own = new Set(ownCuts(p.runs).filter(at => !seams.includes(at)).map(at => back.get(at)));
      const again = explainRow(r.row, writer, { most: SEAMS, mode: page.mode, cuts: own, start, broken: r.blanks, end: r.found.justified ? page.edge - p.right : null }), more = [];
      for (const s of again?.stretches ?? []) if (s.exact && s.edits.length)
        for (const e of settleEdits(s.glyphs, s.units, s.seen, s.u, WRITERS[writer].dpi, s.edits)) more.push(r.map.get(s.from + e));
      if (!more.length) break;
      seams.splice(0, seams.length, ...kept, ...more);
      lay();
      if (r.placed > best.placed) best = { placed: r.placed, seams: [...seams] };
    }
    if (!r.exact) { seams.splice(0, seams.length, ...best.seams); lay(); }
  }
  // A printed file's line has no seams that could make it fit: one that lays by
  // itself, from its start to the edge, is the writer's, whatever became of
  // the paragraph around it (broken elsewhere for a word or a blank misread).
  if (writer && WRITERS[writer].pdf !== 'word') for (const r of p.rows) {
    if (r.exact) continue;
    const alone = [null, page.edge - p.right].map(end => explainRow(r.row, writer, { most: 0, end, mode: page.mode, broken: r.blanks, slack })).find(f => f?.exact);
    if (!alone) continue;
    const pens = new Map();
    for (const s of alone.stretches) pensOf(s, WRITERS[writer]).forEach((x, i) => pens.set(s.from + i, x));
    Object.assign(r, { found: alone, exact: true, placed: r.letters, pens });
  }
  // The same without a grid, where a line is laid from the paragraph's start,
  // and a filled one to its edge: nothing is left to choose.
  if (writer && !WRITERS[writer].dpi && (p.align === 'left' || p.align === 'justify')) for (const [n, r] of p.rows.entries()) {
    const s = r.found.stretches[0];
    if (r.exact || r.found.stretches.length > 1 || r.row.bars?.length || !s.glyphs) continue;
    const start = page.left + p.left + (n ? 0 : p.first), end = page.edge - p.right;
    for (const to of p.align === 'justify' ? [end, null] : [null]) {
      const at = plainPens(s.glyphs, start, to), pens = new Map(at.map((x, i) => [s.from + i, x]));
      if (r.row.glyphs.some(g => Math.abs(pens.get(g.i) - g.x) > slack + .006)) continue;
      Object.assign(r, { exact: true, placed: r.letters, pens, found: { ...r.found, justified: to != null } });
      break;
    }
  }
  p.breaks = laid.status === 'predicted' && laid.lines.length === p.rows.length && laid.lines.every((l, k) => l.from === p.rows[k].offset);
}
// A row against the line laid for it.
function hold(r, line, writer, slack = EIGHTH) {
  const pens = new Map();
  if (line) for (const [i, at] of r.map) pens.set(i, line.pens[at - line.from]);
  const off = r.row.glyphs.filter(g => r.map.has(g.i)).map(g => Math.abs((pens.get(g.i) ?? Infinity) - g.x));
  r.placed = off.filter(d => d <= slack + (WRITERS[writer]?.dpi ? 0 : .006)).length;
  r.letters = off.length;
  r.exact = r.placed === off.length;
  r.pens = r.exact ? pens : null;
}
// What a paragraph says about the ends of its n-th line, for a bar that covers
// one of them: start, where the line starts (points, null where nothing says),
// and edge, whether it is filled up to the paragraph's edge. Other lines of the
// document have to bear it out, two at the least, that came back letter for
// letter: lines of the same start, filled lines to the same edge. (On one
// document of 34 with justified text the edge was found an eighth of a point
// off, not one line came back, and no hidden word was said to fit.) The last
// line of a paragraph is not filled. A line starts where the others of its
// paragraph do, if the black over its start begins there too: under a bar it is
// easily taken for the next line of a paragraph it only stands below. Otherwise,
// and for a first line, it is the one start the document's lines share that the
// black reaches, if there is only one.
//   paragraphs: the document's, as recoverPage has them; left: its margin
const REACH = [-.6, 4.8];                                 // a redactor's box begins up to this far before the text, points
export function lineEnds(paragraphs, p, n, left) {
  const own = p.rows[n], sided = q => q.align === 'left' || q.align === 'justify', starts = new Map();
  for (const q of paragraphs) if (sided(q)) q.rows.forEach((r, k) => { if (r !== own && r.exact && r.barStart == null) { const x = round(q.left + (k ? 0 : q.first)); starts.set(x, (starts.get(x) || 0) + 1); } });
  const shared = [...starts].filter(([, times]) => times >= 2).map(([x]) => left + x);
  const near = own.barStart == null ? shared : shared.filter(x => x - own.barStart > REACH[0] && x - own.barStart < REACH[1]);
  let start = n && sided(p) ? near.find(x => Math.abs(x - left - p.left) < .03) ?? null : null;
  if (start == null && own.barStart != null && near.length === 1) [start] = near;
  const filled = paragraphs.filter(q => q.align === 'justify' && Math.abs(q.right - p.right) < .01).flatMap(q => q.rows.slice(0, -1)).filter(r => r !== own && r.exact).length;
  return { start, edge: p.align === 'justify' && n < p.rows.length - 1 && filled >= 2 };
}

// Which of these texts may stand under the only bar of a line (tryTexts), on
// a document recoverDocument found the writer of. found: { writer, margins }.
// run: the face of the hidden text; right: the paragraph's right indent;
// start: where the line starts, for a bar with no letters before it; blanks:
// how many the line was broken at. A bar with no letters behind it (at:
// row.glyphs.length) can be asked in a filled line only. Whether this is one,
// and where a line starts, lineEnds knows. In points, start and right as the
// writer had them, the rest as the page is seen.
//   -> { slack, offs, filled } or null
export function tryBar(row, at, texts, { writer, margins }, { run, right = 0, start = null, blanks = 1 } = {}) {
  const place = margins?.place ?? null, scale = place?.scale ?? 1;
  if (!WRITERS[writer]) return null;
  // Behind a tab the line is laid from the tab's stop: what stands before it,
  // the number of a paragraph, moves nothing, and only the blanks after it fill
  // the line.
  let laid = recount(settle([row], place)[0]);
  const from = stretchesOf(laid).filter(([i, , after]) => after === 'tab' && i <= (laid.glyphs[at - 1]?.i ?? -1)).at(-1)?.[0];
  if (from != null) { const cut = laid.glyphs.findIndex(g => g.i >= from); laid = { ...laid, glyphs: laid.glyphs.slice(cut) }; at -= cut; }
  const got = tryTexts(laid, at, texts, writer, { run, start, edge: margins.edge - right, mode: margins.mode, slack: EIGHTH + (place?.slack ?? 0), broken: blanks });
  return got && { ...got, slack: got.slack * scale, offs: got.offs.map(v => v && v * scale) };
}

// Where a paragraph's runs are cut by their length alone.
function ownCuts(runs) {
  const glyphs = runs.flatMap(run => [...run.text].map(c => ({ c, run, tab: c === '\t' })));
  return countRuns(glyphs).flatMap((g, at) => g.block || (g.count && g.count % 256 === 0) ? [at] : []);
}

// Runs split at character offsets, the parts numbered as Word would number
// different editing sessions.
export function cutRuns(runs, at) {
  const out = [];
  let pos = 0, session = 0;
  for (const run of runs) {
    let from = 0;
    for (const cut of at.filter(c => c > pos && c < pos + run.text.length).sort((a, b) => a - b)) {
      out.push({ ...run, text: run.text.slice(from, cut - pos), ...(session ? { edit: session } : {}) });
      from = cut - pos;
      session++;
    }
    if (at.includes(pos)) session++;
    out.push({ ...run, text: run.text.slice(from), ...(session ? { edit: session } : {}) });
    pos += run.text.length;
  }
  return out;
}

// Recovered pages as word-docx.mjs takes them: one or a list, in twips.
export function toDocx(recovered, { title = '' } = {}) {
  const tw = v => Math.round(v * 20), pages = [recovered].flat().filter(p => p?.paragraphs.length), { page } = pages[0];
  const paragraphs = pages.flatMap(({ paragraphs: list }, k) => list.map((p, n) => ({ align: p.align, left: tw(p.left), right: tw(p.right), first: tw(p.first), line: tw(p.lead),
    before: n ? Math.max(0, tw(p.gap - p.lead)) : 0, ...(k && !n ? { newPage: true } : {}), tabs: p.tabs.map(t => ({ at: tw(t.at), kind: t.align, leader: t.leader })),
    runs: p.runs.map(({ text, family, bold, italic, underline, color, sizePt, edit, gap }) => ({ text, family, bold, italic, underline, color, size: sizePt, edit, ...(gap != null ? { bar: gap } : {}) })) })));
  return { title, mode: page.mode ?? 15, paragraphs, page: { width: tw(page.width), height: tw(page.height), left: tw(page.left), right: tw(page.right),
    top: Math.max(0, tw(pages[0].paragraphs[0].y - pages[0].paragraphs[0].lead)), bottom: 360 } };
}

// Everything at once. pages: [{ w, h, rows }] in pixels and points, the first
// page's lines decide whether the document is an e-mail.
export function recoverDocument(pages, { lines = null } = {}) {
  const first = pages[0];
  const may = qualifies({ w: first?.w, h: first?.h, lines: lines ?? (first?.rows || []).map(r => ({ text: r.text, y: r.y })) });
  if (!may.ok) return { source: null, ...may, pages: [] };
  const seen = marginsOf(pages.map(p => p.rows)), as = whoWrote(pages.flatMap(p => p.rows), { edge: seen.edge });
  const { writer, share, tried, mode: shared, place = null } = as.writer ? as : whoPrinted(pages.map(p => p.rows), { edge: seen.edge }) ?? as;
  const margins = marginsOf(pages.map(p => p.rows), { writer, place, edge: seen.edge });
  const all = mode => pages.map(p => p.w === 816 && p.h === 1056 ? recoverPage(p.rows, { writer, margins: { ...margins, mode } }) : null);
  // Since Word 2013 a justified line's blanks may shrink. Which way were
  // these lines filled, and else, which way were they broken? In doubt, the
  // writer's usual one.
  const broken = list => sum(list, r => r ? r.paragraphs.filter(p => p.align === 'justify' && p.breaks).length : 0);
  let mode = shared ?? WRITERS[writer ?? 'exact'].mode, out = all(mode);
  if (shared == null && out.some(r => r?.paragraphs.some(p => p.align === 'justify' && !p.breaks))) {
    const other = all(29 - mode);
    if (broken(other) > broken(out)) { out = other; mode = 29 - mode; }
  }
  margins.mode = mode;
  const { votes, of } = margins.wraps;
  // no writer brings the lines back, but margins and line breaks are Word's
  const alike = !writer && of >= 8 && votes >= .85 * of && nearQuarter(margins.left) && nearQuarter(margins.edge);
  return { source: writer || alike ? 'word' : null, ...(writer || alike ? {} : { why: 'lines', detail: 'no writer of Word lays its lines' }), writer, share, tried, margins, pages: out };
}
