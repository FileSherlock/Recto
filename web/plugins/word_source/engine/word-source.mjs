// Reconstruct Word paragraphs from page readings. Supply rows from
// word-rows.mjs in reading order with coordinates in points.
//   qualifies         Check page size and exclude email headers.
//   marginsOf         Estimate the shared text column.
//   whoWrote          Compare layout models and find the right edge.
//   recoverPage       Rebuild paragraphs and letter positions.
//   recoverDocument   Process pages supplied as [{ w, h, rows }].
//   lineEnds          Infer paragraph constraints on a line's ends.
//   tryBar            Test proposed text against the visible letters.
//   textPlaces        Place a text's letters on a printer's grid.
//   placesBehind      Place them by the letters before the bar.
//
// If only margins and breaks support Word, report an unknown writer
// and retain the observed positions. Optionally supply faces(run) with
// { kern, openKern, ligature } or null to test kerned layouts. openKern
// applies when ligatures are enabled. Use word-line.mjs for layout and
// word-docx.mjs for export. The caller handles files and fonts.
import { layoutUnits } from './word-layout.mjs';
import { WRITERS, countRuns, designWidth, gridOf, inTables, kernedIn, layParagraph, letter, placeUnits, printedPens, sameRun, shareLigature, toUnits } from './word-line.mjs';
import { COVERS, EIGHTH, LABEL as LIST, SPREAD, STEPS, onStep, blankAfter, blankBefore, cutAtDash, evened, explainRow, lettersOf, likelyTwips, pensOf, plainPens, recount, recountBar, runsOf, settle, settleEdits, startTwips, stretchesOf, tryTexts } from './word-rows.mjs';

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
// edge: the right one to about half a point; it comes back as the lines have
// it, to a twip, where enough of them are filled. left: the left one, as seen.
export function whoWrote(rows, { edge: about = null, left = null, sample = 60, writers = Object.keys(WRITERS), slack = EIGHTH, faces = null } = {}) {
  const eligible = rows.filter(r => r.glyphs.length >= 12 && !(r.bars || []).length && !/\.{5}/.test(r.text));
  const long = spread(eligible, sample);
  const as = look => long.map(r => recount(dressed(r, look, faces))), tried = [], plain = tryWriters(as(null), writers, { about, left, slack });
  tried.push(...plain);
  // letters side by side: only today's widths, and only where the plain ones
  // leave something open
  const open = Math.max(0, ...plain.map(t => (t.rows ? t.exact / t.rows : 0))) < .9;
  if (faces && open) for (const look of LOOKS) {
    const some = tryWriters(as(look), writers.filter(w => KERNING.has(w)), { about, left, slack }).map(t => ({ ...t, look }));
    tried.push(...some);
    if (some.some(t => t.exact >= .9 * t.rows)) break;
  }
  let best = tried.toSorted((a, b) => b.placed - a.placed)[0], again = null;
  // A single piece break and a few votes for the edge can miss a heavily
  // edited or justified document. Check the leading grid on more open rows,
  // still requiring the same share and the same precision on every letter.
  if (['word', 'classic'].includes(best.writer) && best.exact >= 4 && best.exact < .4 * best.rows &&
      (best.exact >= .3 * best.rows || (about != null && long.filter(r => nearEdge(r, about)).length >= .4 * long.length))) {
    const more = spread(eligible, 2 * sample).map(r => recount(dressed(r, best.look, faces)));
    [again] = tryWriters(more, [best.writer], { about, left, slack, review: true });
    if (again.exact >= 4 && again.exact >= .4 * again.rows) {
      if (best.look) again.look = best.look;
      tried[tried.indexOf(best)] = again;
      best = again;
    }
  }
  // A seam mends a line a printer's grid does not lay, and the finer the grid the
  // more it mends. Where plain widths bring back as many lines as the best grid
  // does without any, there is no grid. Off Word's rulers nothing says that it
  // was Word either (plain). Where the grid had not brought back enough to be the
  // writer, plain widths have to lay three lines in five (of the archive's
  // documents with fewer, one hidden text in eighteen did not fit, of the others
  // one in seventy), and a printer that explains the page goes first (doubt).
  const enough = t => t.exact >= 4 && t.exact >= (WRITERS[t.writer].dpi === 1200 || WRITERS[t.writer].pdf !== 'word' ? .6 : .4) * t.rows;
  const doubt = !enough(best);
  let flat = plain.find(t => t.writer === 'exact'), taken = false;
  // (kerned, plain widths need no seam either: a pair set closer is one to those that are not)
  if (flat && faces && flat.clean < .9 * flat.rows) for (const look of LOOKS) {
    const [kerned] = tryWriters(as(look), ['exact'], { about, left, slack });
    if (kerned.clean > flat.clean) flat = { ...kerned, look };
  }
  if (flat && (best.writer === 'exact' ? flat.look : (WRITERS[best.writer].dpi && WRITERS[best.writer].pdf === 'word' && flat.clean >= best.clean)) && flat.clean >= 4 && flat.clean >= (doubt ? .6 : .4) * flat.rows) {
    if (flat.plain) return { writer: null, plain: true, ...(doubt ? { doubt } : {}), share: flat.clean / flat.rows, tried, look: flat.look ?? null, edge: null, mode: null };
    [best, taken] = [flat, true];
  }
  const { modes } = best;
  const found = enough(best);
  return { writer: found ? best.writer : null, ...(found && best === again ? { second: true } : {}), ...(taken && doubt ? { doubt } : {}), share: best.rows ? best.exact / best.rows : 0, tried, look: found ? best.look ?? null : null, edge: found && best.of > 1 ? best.edge : null,
    // (one line more or less is chance)
    mode: found && Math.abs(modes[14] - modes[15]) > 1 + .1 * (modes[14] + modes[15]) ? (modes[14] > modes[15] ? 14 : 15) : null };
}
// The same from plain tables, for a caller without the fonts (a worker): by
// face { kern: { 'A|V': ems }, openKern: { … }, ligatures: { ti: ems },
// widths: { a: ems } }.
export const faceKey = r => [r.family, r.bold ? 'b' : '', r.italic ? 'i' : ''].join('|');
export const facesFrom = tables => run => {
  const t = tables[faceKey(run)], pair = list => (a, b) => list?.[`${a}|${b}`] || 0;
  return t ? { ...(t.widths ? { advance: c => t.widths[c] ?? null } : {}), kern: pair(t.kern), openKern: pair(t.openKern), ligature: (text, i) => { for (const n of [3, 2]) { const em = i + n <= text.length && t.ligatures?.[text.slice(i, i + n).join('')]; if (em) return { n, em }; } return null; } } : null;
};
// Word's own since 2023, and what a document may have switched on by itself
const LOOKS = [{ kern: true, ligatures: true }, { kern: true }, { ligatures: true }];
const KERNING = new Set(['word', 'word-printed', 'word-1200', 'word-printed-1200']);
// A row as a document of that look has it: its runs with what their faces say,
// and with the widths of a face the tables here do not have. A face nobody has
// is set without, but by the same rule for the rest. mode: the document's, once it
// is known (kernedIn).
export function dressed(row, look, faces, mode = null) {
  if (!faces || (!look && row.glyphs.every(g => inTables(g.run)))) return row;
  const runs = new Map(), of = run => {
    if (!runs.has(run)) {
      const f = faces(run) ?? {}, kern = kernedIn(mode, look?.ligatures ? f.openKern : f.kern);
      runs.set(run, { ...run, ...(f.advance && !inTables(run) ? { advance: f.advance } : {}), ...(look?.kern ? { kern: kern ?? (() => 0) } : {}), ...(look?.ligatures ? { ligature: f.ligature ?? (() => null) } : {}) });
    }
    return runs.get(run);
  };
  const glyphs = row.glyphs.map(g => ({ ...g, run: of(g.run) }));
  // A page's text has a ligature's letters all at one end of it: put them where
  // they would stand.
  if (look?.ligatures) for (let k = 0; k < glyphs.length; k++) {
    let to = k + 1;
    while (to < glyphs.length && glyphs[to].run === glyphs[k].run && glyphs[to].i === glyphs[to - 1].i + 1) to++;
    const letters = glyphs.slice(k, to).map(g => g.c);
    for (let i = 0; i < letters.length; i++) {
      const joined = glyphs[k].run.ligature(letters, i);
      if (!joined) continue;
      shareLigature(letters.slice(i, i + joined.n), glyphs[k].run, glyphs[k + i].x, joined.em * glyphs[k].run.sizePt).forEach((x, n) => { glyphs[k + i + n].x = x; });
      i += joined.n - 1;
    }
    k = to - 1;
  }
  return { ...row, glyphs };
}
function tryWriters(long, writers, { about, left, slack, review = false }) {
  const mostEdits = review ? 2 : 1;
  const tried = [], plain = new Map(writers.map(writer => [writer, long.map(row => explainRow(row, writer, { most: mostEdits, slack }))]));
  // Unfilled lines come back without an edge: they say which writers are worth
  // looking for one. Where none does, only a page of nothing but filled lines
  // leaves it open.
  const alone = writer => plain.get(writer).filter(f => f?.exact).length, most = Math.max(...writers.map(alone)), open = about != null && long.every(r => nearEdge(r, about));
  const worth = writer => (most ? alone(writer) >= .5 * most : open);
  for (const writer of writers) {
    const t = { writer, rows: 0, exact: 0, clean: 0, letters: 0, placed: 0, modes: { 14: 0, 15: 0 } }, starts = [];
    const { edge, of } = worth(writer) ? edgeOf(long, writer, about, { slack, left, review }) : { edge: about, of: 0 };
    Object.assign(t, { edge, of });
    for (const [k, row] of long.entries()) {
      let found = plain.get(writer)[k];
      if (!found) continue;
      const filled = edge != null && !found.exact && nearEdge(row, edge);
      if (filled) for (const mode of WRITERS[writer].dpi ? [15, 14] : [15]) {
        const justified = explainRow(row, writer, { most: mostEdits, end: edge, mode, slack });
        if (!justified?.exact) continue;
        // (without a grid both ways put the letters alike, and say nothing)
        if (WRITERS[writer].dpi) t.modes[mode]++;
        if (!found.exact || justified.edits < found.edits) found = justified;
      }
      t.rows++;
      t.letters += found.letters;
      t.placed += found.placed;
      if (found.exact) { t.exact++; starts.push(found.stretches.at(-1).x); if (!found.edits) t.clean++; }
    }
    if (!WRITERS[writer].dpi && starts.filter(nearQuarter).length * 2 < starts.length) { t.plain = true; t.exact = t.placed = 0; }
    tried.push(t);
  }
  return tried;
}

// ── the right edge, to a twip ──

// A filled line comes back only by the very edge it fills, and margins are set
// in inches, in centimetres or by hand. Its letters end a little before the
// edge in the file, never far behind it. So: of the places around there, the
// one by which most of these lines come back; of several, the one people set.
//   right: the page's edge, to say what the margin or indent would be
//   -> { edge, of }: points, and how many lines came back by it (0: about, as given)
const EDGE = [-.9, 1.1];                                   // around the first guess, points
const nearEdge = (row, edge) => { const last = row.glyphs.at(-1), end = last.x + width(last.c, last.run); return end > edge - EDGE[1] - .1 && end < edge - EDGE[0] + .1; };
function edgeOf(rows, writer, about, { slack = EIGHTH, most: seams = 0, mode = null, right = PAGE, sample = 7, margin = 0, left = null, review = false } = {}) {
  const as = { edge: about, of: 0 }, { dpi } = WRITERS[writer];
  if (about == null) return as;
  // (where an indented line starts is known to a twip only from the margin: ask
  // the lines that stand at it, if there are enough)
  const full = rows.filter(r => nearEdge(r, about) && / /.test(r.text.trim()) && !explainRow(r, writer, { most: seams, slack })?.exact), flush = left == null ? full : full.filter(r => Math.abs(r.glyphs[0].x - left) < .3);
  const near = review ? spread(full, 60) : spread(flush.length >= 3 ? flush : full, sample);
  if (!near.length) return as;
  const liked = list => { const step = STEPS.find(s => list.some(t => onStep(right * 20 - t, s) === right * 20 - t)); return list.find(t => onStep(right * 20 - t, step) === right * 20 - t); };
  if (!dpi) {
    // laid without a grid, a filled line says itself where it ends
    const ends = near.flatMap(r => { const f = explainRow(r, writer, { end: about, slack, margin }), s = f?.exact && f.stretches.at(-1); return s ? [s.x + s.length] : []; });
    if (ends.length < 2 || Math.abs(median(ends) - about) < .06) return { edge: about, of: ends.length };
    const at = Math.round(median(ends) * 20);
    return { edge: liked([-2, -1, 0, 1, 2].map(d => at + d)) / 20, of: ends.length };
  }
  const modes = mode ? [mode] : [15, 14], back = (row, t, m) => explainRow(row, writer, { most: seams, end: t / 20, mode: m, slack, margin })?.exact, by = t => near.filter(r => modes.some(m => back(r, t, m))).length;
  const at = Math.round(about * 20), own = by(at);
  // (two or three twips do alike)
  if (own >= .6 * near.length) return { edge: liked([-3, -2, -1, 0, 1, 2, 3].map(d => at + d).filter(t => t === at || by(t) >= own)) / 20, of: own };
  // three lines are asked for every twip, the others for those that did
  const from = Math.round((about + EDGE[0]) * 20), votes = new Map(), all = Array.from({ length: Math.round((EDGE[1] - EDGE[0]) * 20) + 1 }, (_, k) => from + k);
  // On a second pass, indented lines may be the majority. Let all sampled
  // lines vote, even when the first three have no edge in common.
  if (review) {
    for (const t of all) votes.set(t, near.filter(r => back(r, t, WRITERS[writer].mode)).length);
    const best = Math.max(...votes.values());
    return best > own ? { edge: liked(all.filter(t => votes.get(t) === best)) / 20, of: best } : { edge: about, of: own };
  }
  for (const [k, row] of near.entries()) {
    if (k > 2 && !votes.size) return as;
    for (const t of k > 2 ? new Set([...votes.keys()].flatMap(t => [t - 1, t, t + 1])) : all) if (back(row, t, modes[0])) votes.set(t, (votes.get(t) || 0) + 1);
  }
  // (seen to a quarter pixel, a line may come back by the twip beside its own)
  const best = Math.max(0, ...votes.values()), done = [...votes].filter(([, n]) => n === best || (best > 2 && n >= .75 * best)).map(([t]) => t);
  return best > own ? { edge: liked(done) / 20, of: best } : { edge: about, of: own };
}
const PAGE = 612;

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
  } else if (second != null && !row.goesOn && LIST.test(row.text.slice(first.i, second).trim())) {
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
// A covered list body may leave less than a space after the number. Its tab
// is visible on other lines. Keep the measured pen as well as the likely
// indent: several printer units can land on the same quarter pixel.
function listStop(m, rows, slack) {
  const kind = label => label.replace(/\d+/g, '#').replace(/[a-z]+/gi, 'a');
  const x = m.row.bars[0][0], peers = rows.filter(q => q.label && q.sure && !q.row.bars?.length &&
    q.found.stretches[1]?.after === 'tab' && kind(q.label) === kind(m.label) &&
    Math.abs(q.left - m.left) < .2 && Math.abs(q.size - m.size) < .3);
  if (!peers.length) return;
  const near = peers.filter(q => q.text - x > REACH[0] && q.text - x < REACH[1]);
  const seen = near.map(q => q.row.glyphs.find(g => g.i === q.found.stretches[1].from).x);
  m.listStart = null;                                      // a tab, but no proven stop
  if (near.length < 2 || Math.max(...seen) - Math.min(...seen) > slack) return;
  m.text = m.start = median(near.map(q => q.text));
  m.listStart = median(seen);
}
function measured(rows, writer, slack, edge = null, margin = 0) {
  const all = rows.filter(r => r.glyphs.length).toSorted((a, b) => a.y - b.y).map(r => measure(recount(r), writer, slack));
  for (const [n, m] of all.entries()) if (m.label && goesOn(all, n)) all[n] = measure(recount({ ...m.row, tabAt: undefined, goesOn: true }), writer, slack);
  // A filled line comes back only with the edge it fills (and a printed one
  // whole or not at all): ask those with the edge the page seems to have.
  if (writer && edge != null && WRITERS[writer].dpi) for (const m of all) if (!m.sure && Math.abs(m.end - edge) < 1.2) startsAt(m, writer, edge, { most: WRITERS[writer].pdf === 'word' ? 1 : 0, slack, margin });
  // A label nearly as wide as its hang leaves no gap to see. It is one where
  // the text after it starts where the page's other labels have theirs, or
  // where the line below starts.
  const hangs = all.filter(m => m.label && !m.barText).map(m => m.text);
  return all.map((m, n) => {
    if (m.barText && writer && m.row.bars.length === 1) listStop(m, all, slack);
    const g = m.row.glyphs, k = g.findIndex((q, j) => j && q.i > g[j - 1].i + 1), below = all[n + 1];
    if (m.label || k < 1 || !LIST.test(m.row.text.slice(g[0].i, g[k].i).trim()) || goesOn(all, n)) return m;
    const hung = below && below.y - m.y < 40 && Math.abs(below.left - g[k].x) < .2 && g[k].x > m.left + 5;
    return hung || hangs.some(x => Math.abs(x - g[k].x) < .3) ? measure({ ...m.row, tabAt: g[k].i }, writer, slack) : m;
  });
}
// A sentence may end in "it." or "12." right at a line's start, and two blanks of
// a stretched line are as wide as a label's tab. The line goes on with its
// paragraph where the one above is filled, as no paragraph's last line is, and
// where the gap is one or two of the line's own blanks. Filled: it ends at the
// edge this one ends at too, and one of them is stretched (the other may be as long
// as the column by chance), or its letters come back by that edge only (fills).
// A list's item can follow a full line too, so the page must not speak for one:
// the line starts where the text above does (an item starts left of it), follows at
// the usual distance, the next line does not hang from the text behind the word,
// and no number one lower stands above it at the same place.
function goesOn(all, n) {
  const m = all[n], above = all[n - 1], before = all[n - 2], below = all[n + 1], g = m.row.glyphs, bars = m.row.bars || [], k = g.findIndex((q, j) => j && q.i > g[j - 1].i + 1);
  if (m.row.goesOn) return true;
  if (!above || k < 1 || above.label && above.text == null) return false;
  const body = q => q.text ?? q.left, same = (a, b) => Math.abs(a - b) < .4, step = m.y - above.y, usual = pitchOf(all.slice(1).map((q, i) => q.y - all[i].y).filter(d => d > 5 && d < 40));
  const opens = !above.label && m.left < above.left && above.left - m.left <= 72 && !(before && same(body(before), above.left));       // the first line, indented
  const number = q => +/^\(?(\d+)[.)]$/.exec(q)?.[1], own = number(m.row.text.slice(g[0].i, g[k].i).trim());
  if (!(same(m.left, body(above)) || opens) || !(step <= usual + 2.5 || (below && step <= below.y - m.y + 1.6))) return false;
  if (below && below.y - m.y < 40 && !below.label && same(below.left, g[k].x) && g[k].x > m.left + 5) return false;
  if (all.slice(0, n).some(q => q.label && number(q.label) === own - 1 && same(q.left, m.left))) return false;
  const stretched = above && filled(above), level = above && Math.abs(above.end - m.end) < 1.2;
  if (!above || m.bar || k < 1 || bars.some(([x0]) => x0 < g[k].x) || !(stretched ? above.fills || above.barEnd || m.barEnd || level : level && filled(m))) return false;
  const gapAt = j => { const a = g[j - 1], b = g[j]; return b.x - a.x - width(a.c, a.run) - ((a.run.kern?.(a.c, ' ') || 0) + (b.run.kern?.(' ', b.c) || 0)) * a.run.sizePt; };
  const blanks = g.flatMap((q, j) => (j > k && q.i === g[j - 1].i + 2 && !bars.some(([x0, x1]) => x1 > g[j - 1].x && x0 < q.x) ? [gapAt(j)] : []));
  return blanks.length > 2 && [1, 2].some(n => Math.abs(gapAt(k) - n * median(blanks)) < .5);
}
// Where a filled line starts, by its letters: to a twip, not to a pixel.
function startsAt(m, writer, edge, options) {
  const found = explainRow(m.row, writer, { ...options, end: edge });
  if (!found?.exact) return false;
  const at = s => startTwips(s, writer) / 20, [first, second] = found.stretches;
  m.sure = m.fills = true;
  if (m.bar) return true;
  const left = at(first);
  if (m.start === m.left) m.start = left;
  m.left = left;
  if (m.label && m.text != null && second?.after === 'tab') m.start = m.text = at(second);
  return true;
}
function gapAfterLabel(row) {
  if (row.goesOn) return null;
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
    extra += b.x - a.x - width(a.c, a.run) - n * m.blank - ((a.run.kern?.(a.c, ' ') || 0) + (b.run.kern?.(' ', b.c) || 0)) * a.run.sizePt;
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
// writer had. edge: the right one as it looked before the writer was known;
// filled: the one the writer's filled lines end at, which is the edge.
export function marginsOf(pages, { writer = null, width: pageWidth = 612, place = null, edge = null, filled: known = null } = {}) {
  const all = pages.map(rows => measured(settle(rows, place), writer, EIGHTH + (place?.slack ?? 0), known ?? edge)), column = columnOf(all, pageWidth, known);
  return { ...column, spaced: apart(all, column.edge, column.pitch), ...(place ? { place } : {}) };
}
function columnOf(pages, pageWidth, known = null) {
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
  const places = known != null ? [known] : [...(niceness(left) ? [pageWidth - left] : []), ...Array.from({ length: Math.floor((pageWidth - 200) / .9) + 1 }, (_, k) => pageWidth - k * .9), ...Array.from({ length: 145 }, (_, k) => pageWidth - round(k * MM))];
  for (const edge of places) {
    const likely = Math.abs(edge - pageWidth + left) < .06 ? 8 : niceness(pageWidth - edge, left);
    if (known == null && shared != null && Math.abs(edge - shared) > .9) continue;
    // a line beyond the edge speaks against it, but a paragraph may have an edge
    // of its own; and among edges that do about as well, the one people set
    const votes = pairs.filter(([lo, hi]) => lo <= edge + .3 && hi > edge).length - ends.filter(e => e > edge + .3).length / 2;
    const score = votes + likely * .025 * pairs.length + placed(edge) * Math.max(1, .1 * pairs.length);
    if (score > best.score) best = { edge: round(edge), score };
  }
  const edge = known ?? best.edge, middle = (left + edge) / 2;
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
// How likely a person sets this length: an inch, a quarter of one, and so on,
// or a centimetre, a half, a quarter, a millimetre, which Word keeps in twips.
const MM = 72 / 25.4, METRIC = [[10, 7.5], [5, 6.5], [2.5, 4.5], [1, 2.5]];
const inInches = v => [72, 36, 18, 9, 7.2, 3.6, 1.8].reduce((n, step, k) => n || (Math.abs(v / step - Math.round(v / step)) < 1e-6 ? 8 - k : 0), 0);
const inMetric = v => METRIC.find(([mm]) => Math.abs(round(Math.round(v / MM / mm) * mm * MM) - v) < 1e-6)?.[1] ?? 0;
// beside: another length of the same document. Nobody mixes the two rulers.
const niceness = (v, beside = null) => Math.max(inInches(v) - (beside != null && inMetric(beside) > inInches(beside) ? 4 : 0), inMetric(v) - (beside != null && inInches(beside) >= inMetric(beside) ? 4 : 0));

// The edge of one paragraph: the page's where its lines allow it, else the
// likeliest length they do allow.
function ownEdge(g, edge) {
  // a line that runs out into the margin stands on one all the same
  const [only] = g;
  if (g.length === 1 && !only.barEnd && (only.laid ?? only.end) > edge + .3) return Math.ceil((only.laid ?? only.end) + .5);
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

export function recoverPage(rows, { writer = null, margins = null, faces = null, width: pageWidth = 612, height: pageHeight = 792 } = {}) {
  const place = margins?.place ?? null, slack = EIGHTH + (place?.slack ?? 0), ms = measured(settle(rows.map(r => dressed(r, margins?.look, faces, margins?.mode)), place), writer, slack, margins?.edge, margins?.left);
  if (!ms.length) return { writer, page: null, paragraphs: [], lines: 0, exact: 0, placed: 0, letters: 0 };
  const { left, edge, narrow, pitch, wraps, mode = null } = margins ?? columnOf([ms], pageWidth);

  // (a line the writer brings back with its blanks as they are is not filled)
  const stretched = m => filled(m) && !(writer && m.found.exact && !m.found.justified);
  const groups = [], doubled = doublesBlanks(ms), { spaced = apart([ms], edge, pitch) } = margins ?? {};
  for (const m of ms) {
    const g = groups.at(-1), before = g?.at(-1);
    // (a picture in the line may need a little more height than its letters)
    const near = before && m.y - before.y <= Math.min(pitch, g.length > 1 ? g[1].y - g[0].y : pitch) + (m.row.bars?.length ? .3 * pitch : 1.6) && m.y > before.y + 5;
    const inside = narrow && g?.every(q => q.barEnd || q.end <= narrow + .3);
    const listed = before?.found.stretches.some(s => s.after === 'leader');
    const blanks = before && SENTENCE.test(before.row.text.trimEnd()) && (doublesBlanks(g) ?? doubled) ? 2 : 1;
    let goes = near && !m.label && !listed && Math.abs(m.size - before.size) < .3;
    // in a justified paragraph a line that is not filled is its last (one or
    // two of the others may happen to fit as they are)
    const above = g?.slice(0, -1) ?? [], even = above.every(q => !q.barEnd && Math.abs(q.end - g[0].end) < 1.2), full = above.filter(stretched).length;
    if (goes && above.length && !before.barEnd && !stretched(before) && before.end < g[0].end - 1.2 && even && (full === above.length || full >= Math.max(2, .6 * above.length))) goes = false;
    if (goes) {
      const left = room(before, m, inside ? narrow : edge, blanks), lo = before.laid ?? before.end - .3;
      // A filled line is never a paragraph's last, whatever edge it fills.
      // Where paragraphs stand apart, lines that do not may still share an
      // edge of their own: every line ends before it, every next word goes over
      if (left >= 0 && !stretched(before)) goes = spaced && left < 80 && Math.max(lo, g.lo ?? -Infinity) < Math.min(edge - left, g.hi ?? Infinity);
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
  const paragraphs = groups.map((g, n) => paragraphOf(g, { left, edge, narrow, writer, slack, mode, before: n ? groups[n - 1].at(-1) : null, pitch }));
  const page = { width: pageWidth, height: pageHeight, left, right: round(pageWidth - edge), edge, wraps, mode, ...(margins?.shrinks ? { shrinks: true } : {}) };
  for (const p of paragraphs) {
    if (writer === 'classic' && faces && !margins?.look && p.align === 'left') classicKerning(p, faces, mode, slack);
    check(p, page, writer, slack);
  }
  // back to where the page is seen
  if (place) for (const p of paragraphs) for (const r of p.rows) if (r.pens) for (const [i, x] of r.pens) r.pens.set(i, place.shift + place.scale * x);
  return { writer, page, pitch, paragraphs,
    lines: sum(paragraphs, p => p.rows.length), exact: sum(paragraphs, p => p.rows.filter(r => r.exact).length),
    letters: sum(paragraphs, p => sum(p.rows, r => r.letters)), placed: sum(paragraphs, p => sum(p.rows, r => r.placed)) };
}

// In a document with mixed settings, use pair spacing only in paragraphs
// where it explains at least two more open lines without losing any.
function classicKerning(p, faces, mode, slack) {
  const open = r => !r.row.bars?.length && r.row.whole !== false && r.row.glyphs.length >= 12;
  if (p.rows.filter(r => open(r) && !r.found.exact).length < 2) return;
  const rows = p.rows.map(r => {
    const row = dressed(r.row, { kern: true }, faces, mode);
    const found = explainRow(row, 'classic', { most: SEAMS, slack });
    return { ...r, row, found };
  });
  if (rows.some((r, i) => !r.found || (p.rows[i].found.exact && !r.found.exact))) return;
  if (rows.filter((r, i) => open(r) && r.found.exact && !p.rows[i].found.exact).length < 2) return;
  p.rows = rows;
  p.kern = true;
}

// A paragraph's right indent can be only a few twips. Ask the open lines
// before fixing the paragraph to the document's edge. Require a narrow,
// contiguous vote and keep the old edge on a tie. Bars never vote.
function paragraphEdge(full, writer, edge, margin, mode, slack) {
  if (full.length < 2 || WRITERS[writer]?.pdf !== 'word' || !WRITERS[writer].dpi ||
      !full.every(m => !m.barEnd && Math.abs(m.end - edge) < 1.2) || full.filter(filled).length < 2) return null;
  const open = spread(full.filter(m => !m.row.bars?.length && m.row.whole !== false && !m.label &&
    m.row.glyphs.length >= 12 && filled(m) && !(m.found.exact && !m.found.justified)), 7);
  if (!open.length) return null;
  const votes = end => open.filter(m => explainRow(m.row, writer, { end, margin, mode, most: 1, slack, broken: m.blanks })?.exact).length;
  const base = votes(edge);
  if (base === open.length) return null;
  let best = base, choices = [];
  for (let k = -10; k <= 10; k++) {
    if (!k) continue;
    const n = votes(round(edge + k / 20));
    if (n > best) { best = n; choices = []; }
    if (n === best && n > base) choices.push(k);
  }
  if (!choices.length || best < Math.min(2, open.length) || choices.length > 6 || choices.at(-1) - choices[0] !== choices.length - 1) return null;
  return round(edge + median(choices) / 20);
}

function paragraphOf(g, { left, edge, narrow, before, pitch, writer, slack, mode }) {
  const first = g[0], rest = g.slice(1), full = g.slice(0, -1);
  // too little to see, but the letters say so: only a filled line comes back
  const fills = m => writer && !m.found.exact && explainRow(m.row, writer, { end: own, most: 1, slack, margin: left })?.exact;
  // and a line that comes back unstretched and without a seam is not a filled one,
  // even where a few ragged lines end alike
  const plainly = m => writer && m.found.exact && !m.found.edits;
  const local = paragraphEdge(full, writer, edge, left, mode, slack);
  let align = 'left', own = local ?? edge;
  // a justified paragraph may have an edge of its own
  const ends = full.filter(m => !m.barEnd).map(m => m.end), common = ends.length > 1 || (ends.length && writer && filled(full[0]) && !full[0].found.exact) ? median(ends) : null;
  if (local == null && common != null && Math.abs(common - edge) > .7 && common < edge) {
    own = edge - Math.round((edge - common) / .9) * .9;
    // its lines say it to a twip
    if (writer) own = edgeOf(full.map(m => m.row), writer, own, { slack, most: 1, mode, right: edge, margin: left }).edge;
    if (WRITERS[writer]?.dpi) for (const m of full) if (!m.sure) startsAt(m, writer, own, { most: 1, mode, slack, margin: left });
  }
  // (on a printer's grid a line that came back says its start to a twip; without
  // one it says it no better than the letters do)
  const body = ((WRITERS[writer]?.dpi && rest.find(m => !m.bar && m.sure)) || rest.find(m => !m.bar))?.left ?? first.text ?? first.left;
  const mid = !first.label && (g.mid || !rest.length) && !full.some(filled) ? centred(first, left, [edge, narrow]) : null;
  if (mid) align = 'center';
  else if (local != null) align = 'justify';
  else if (full.length && full.every(m => Math.abs(m.end - own) < .75 || m.barEnd || (Math.abs(m.end - own) < 1.6 && fills(m)) || !/ /.test(m.row.text.trim())) && full.some(m => !plainly(m) && (filled(m) || fills(m)))) align = 'justify';
  else if (!rest.length && !first.label && Math.abs(first.end - edge) < .3 && first.left > left + 100) align = 'right';
  // Indents count from the margin, a first line's from the paragraph's
  const { dpi } = WRITERS[writer] ?? {}, indent = (x, more = 0) => (dpi ? likelyTwips(toUnits(x, dpi) * 72 / dpi, writer, 0, left, more) / 20 : round(x - left - more));
  const inner = indent(body), outer = indent(first.left, inner);
  const plain = align === 'center' || align === 'right';
  // Its last line is filled as well: the paragraph goes on, on another page
  const tail = g.at(-1), open = !tail.barEnd && !plain && !plainly(tail) && filled(tail) && Math.abs(tail.end - own) < .75 && (writer ? tail.found.justified || fills(tail) : align === 'justify');
  if (open) align = 'justify';
  return { align, ...(open ? { filled: true } : {}), left: plain ? 0 : inner, first: plain ? 0 : outer,
    right: mid ? round(edge - mid) : plain ? 0 : round(edge - (align === 'justify' ? own : ownEdge(g, edge))),
    label: first.label, tabs: [], rows: g.map(m => ({ row: m.row, y: m.y, found: m.found, blanks: m.blanks ?? 1, ...(m.bar ? { barStart: m.left } : {}), ...(m.barEnd ? { barEnd: m.end } : {}), ...(m.barText ? { barText: true, listStart: m.listStart } : {}) })), y: first.y,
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
  const runs = [], style = r => ({ family: r.family, bold: r.bold, italic: r.italic, sizePt: r.sizePt, underline: r.underline, color: r.color, ...(r.advance ? { advance: r.advance } : {}), ...(r.kern ? { kern: r.kern } : {}), ...(r.ligature ? { ligature: r.ligature } : {}) });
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
    const full = p.align === 'justify' && (n < p.rows.length - 1 || p.filled), more = full ? stretchOf(row, parts, p.writer ?? 'exact') : 0;
    const whole = full && !dpi ? barRoom(r, n ? body : body + p.first, page.edge - p.right) : null;
    const thing = (from, to, run, before, after, { frac = .25, blank: laid } = {}) => {
      // (beside a bar may stand a face nobody measured; a filled line's blanks
      // are stretched there as elsewhere)
      const b = letter(' ', run, p.writer ?? 'exact'), blank = !b ? width(' ', run) + more : dpi ? (laid ?? b.b + more * dpi / 72) * 72 / dpi : b.w * run.sizePt / 1000 + more;
      const lead = blankBefore(before), trail = blankAfter(after), room = to - from - (lead + trail) * blank, fits = room > 2, sure = fits && whole?.(lead + trail);
      const wide = sure && Math.abs(sure - room) < .6 ? sure : fits ? room : to - from;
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
    // (a filled line ends at the edge, however far the black sticks out)
    else if (r.barEnd != null) thing(end, p.align === 'justify' && n < p.rows.length - 1 ? Math.min(r.barEnd, page.edge - p.right) : r.barEnd, last.run, last.c, null);
    if (r.hard) add('\u2028', style(runs.at(-1)));
    else if (n < p.rows.length - 1 && (r.barEnd != null || !cutAtDash(row))) add(' '.repeat(r.blanks), style(runs.at(-1)));
  });
  return runs;
}
// How much wider than the font has it every blank of a filled line is, points:
// what its letters say from one end of each stretch to the other, of those
// behind its last tab.
function stretchOf(row, parts, writer) {
  const at = new Map(row.glyphs.map(g => [g.i, g.x]));
  let extra = 0, blanks = 0;
  for (const s of parts.slice(Math.max(0, parts.findLastIndex(s => s.after === 'tab')))) {
    const g = lettersOf(row, s.from, s.to, writer), last = g?.findLastIndex(q => !q.part), n = g?.slice(0, last).filter(q => q.c === ' ').length;
    if (!n) continue;
    blanks += n;
    extra += at.get(s.from + last) - at.get(s.from) - sum(g.slice(0, last), q => q.em * q.run.sizePt);
  }
  return blanks ? extra / blanks : 0;
}
// A filled line without a grid and with one bar in it, but no tab: every letter
// before the bar stands so many stretched blanks from the line's start, every
// one behind it so many from its end. Each is seen to an eighth of a pixel
// either way: the stretch that suits all of them is known ten times better than
// the two letters beside the bar have it, and with it the room the bar has.
// -> (blanks beside the bar) => its room, points; null: not such a line
function barRoom(r, start, end) {
  const { row, found: { stretches: parts } } = r, ends = r.barStart != null || r.barEnd != null;
  if (parts.length !== (ends ? 1 : 2) || (!ends && parts[1].after !== 'bar') || (r.barStart != null && r.barEnd != null) || r.barText) return null;
  const at = new Map(row.glyphs.map(g => [g.i, g.x])), wide = q => (q.w / 1000 + (q.kerned ?? 0)) * q.run.sizePt, all = parts.map(s => lettersOf(row, s.from, s.to, 'exact'));
  if (all.some(g => !g)) return null;
  const [left, right] = ends ? (r.barStart != null ? [[], all[0]] : [all[0], []]) : all, from = [parts[0].from, parts.at(-1).from], blanks = g => g.filter(q => q.c === ' ').length;
  let kd = 0, kk = 0, lo = -Infinity, hi = Infinity, room = end - start;
  const seen = .125 * .75 + .001, note = (k, d) => { if (!k) return; kd += k * d; kk += k * k; lo = Math.max(lo, (d - seen) / k); hi = Math.min(hi, (d + seen) / k); };
  for (let i = 0, k = 0, pen = start; i < left.length; pen += wide(left[i++])) { if (left[i].c === ' ') { k++; continue; } if (at.has(from[0] + i) && !left[i].part) note(k, at.get(from[0] + i) - pen); }
  for (let i = right.length - 1, k = 0, pen = end; i >= 0; i--) { pen -= wide(right[i]); if (right[i].c === ' ') { k++; continue; } if (at.has(from[1] + i) && !right[i].part) note(k, pen - at.get(from[1] + i)); }
  if (!kk) return null;
  // (none suits them all: a letter misread, or a page moved a little; then the best for most)
  const share = lo <= hi ? (lo + hi) / 2 : kd / kk, blank = letter(' ', (left.at(-1) ?? right[0]).run, 'exact');
  for (const q of [...left, ...right]) room -= wide(q);
  return beside => room - beside * wide(blank) - share * (blanks(left) + blanks(right) + beside);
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
    const start = round(s.exact ? startTwips(s, p.writer, page.left) / 20 : startOf(s, r.row) - page.left);
    if (p.first < 0 && !leader && Math.abs(start - p.left) < .2) continue;        // the hang is a stop by itself
    // (in a justified paragraph every line but the last ends there, tab or not)
    const full = p.align === 'justify' && r !== p.rows.at(-1), ends = leader || (s === r.found.stretches.at(-1) && !r.found.justified && !full && Math.abs(end - page.edge) < (s.exact ? .13 : .3));
    const at = !ends ? start : Math.abs(end - page.edge) < .3 ? round(page.edge - page.left) : round(s.exact ? likelyTwips(end, p.writer, .1, page.left) / 20 : end - page.left);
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
    const end = page.edge - p.right, back = row => explainRow(row, writer, { end, most: SEAMS, mode: page.mode, broken: r.blanks, slack, margin: page.left }), filled = back(r.row);
    if (filled?.exact && (!r.found.exact || odd(filled) < odd(r.found))) r.found = filled;
    // two or three words on a line that was ended by hand: no tab stands between
    // them, they were pushed to the edge
    if (k === p.rows.length - 1 || (p.label && !k) || (r.found.exact && !odd(r.found))) continue;
    const last = r.row.glyphs.at(-1), even = Math.abs(last.x + width(last.c, last.run) - end) < .3 && evened(r.row), again = even && back(even);
    if (again?.exact && (!r.found.exact || odd(again) < odd(r.found))) Object.assign(r, { row: even, found: again });
  }
  // A filled line that has room for the next word, without shrinking anything,
  // was ended by hand.
  if (p.align === 'justify') p.rows.forEach((r, n) => { if (spareFor(r, p.rows[n + 1], page.edge - p.right) > .3) r.hard = true; });
  p.runs = assemble(p, page);
  p.tabs = stopsFor(p, page);
  const column = { origin: page.left, width: page.edge - page.left, mode: page.mode }, seams = [];
  // The same where it has room by shrinking, in a document that does shrink
  if (p.align === 'justify' && page.shrinks) for (let k = 0; k < p.rows.length; k++) {
    const { lines } = layParagraph(p, column, writer ?? 'exact'), n = lines ? p.rows.findIndex((r, i) => lines[i]?.from !== r.offset || (lines[i].to !== (p.rows[i + 1]?.offset ?? lines[i].to))) : -1;
    if (n < 0 || n === p.rows.length - 1 || p.rows[n].hard || lines[n].from !== p.rows[n].offset || lines[n].to < p.rows[n + 1].offset) break;
    p.rows[n].hard = true;
    p.runs = assemble(p, page);
  }
  const whole = p.runs;
  let laid;
  const lay = () => {
    // (a number of Word's own is a typed one in our file: a new piece of text behind it, and one at every
    // 512th letter from there, start Word's count where the page has it)
    const pieces = p.numbered ? Array.from({ length: Math.ceil((lengthOf(whole) - p.numbered) / 512) }, (_, k) => p.numbered + 512 * k) : [];
    p.runs = seams.length || p.numbered ? cutRuns(whole, [...pieces, ...seams]) : whole;
    laid = layParagraph(p, column, writer ?? 'exact');
    for (const r of p.rows) hold(r, writer && laid.lines?.find(l => l.from === r.offset), writer, slack);
  };
  lay();
  const asRead = ({ status, lines }) => status === 'predicted' && lines.length === p.rows.length && lines.every((l, k) => l.from === p.rows[k].offset);
  p.breaks = asRead(laid);
  // would it, with blanks that shrink where these do not, or the other way round?
  if (!p.breaks && p.align === 'justify' && page.mode) p.otherwise = asRead(layParagraph(p, { ...column, mode: 29 - page.mode }, writer ?? 'exact'));
  // Where the rule breaks it elsewhere, for whatever reason, the page is right:
  // its lines go along as known ones, and the letters are held to those.
  if (!p.breaks && p.rows.length > 1) {
    const text = p.runs.map(r => r.text).join('');
    p.known = p.rows.slice(0, -1).map((r, k) => text.slice(r.offset, p.rows[k + 1].offset)).filter(t => !t.includes('\u2028'));
    lay();
  }
  // Whether a number was typed or is Word's own shows where Word's count cuts
  // the text behind it, one letter apart, if that moves a letter at all.
  const cut15 = WRITERS[writer]?.dpi && WRITERS[writer].pdf === 'word' && (page.mode ?? WRITERS[writer].mode) >= 15, all = p.runs.map(r => r.text).join(''), head = cut15 && p.label && /^[^\t]+\t/.exec(all)?.[0].length;
  let either = false;
  if (head && all.length > head + 254) {
    const placed = () => sum(p.rows, r => r.placed), typed = placed();
    p.numbered = head;
    lay();
    if (placed() < typed) { delete p.numbered; lay(); } else either = placed() === typed;
  }
  // Seams, from the top: where a row comes back only with a new piece of
  // text in it. A seam starts Word's count of 256 anew, so what the paragraph
  // cuts by itself is looked up again after each. Where the line starts is
  // known by now, to a printer unit.
  if (WRITERS[writer]?.dpi && WRITERS[writer].pdf === 'word') for (const [n, r] of p.rows.entries()) {
    if (r.exact) continue;
    const start = p.align === 'left' || p.align === 'justify' ? placeUnits(WRITERS[writer].dpi, page.left, p.left, n ? 0 : p.first) : null;
    const back = new Map([...r.map].map(([i, at]) => [at, i])), kept = [...seams];
    let best = { placed: r.placed, seams: kept };
    for (let round = 0; round < 3 && !r.exact; round++) {
      const own = new Set(ownCuts(p.runs, page.mode ?? WRITERS[writer].mode, p.numbered).filter(at => !seams.includes(at)).map(at => back.get(at)));
      const again = explainRow(r.row, writer, { most: SEAMS, mode: page.mode, cuts: own, start, margin: page.left, broken: r.blanks, end: r.found.justified ? page.edge - p.right : null }), more = [];
      for (const s of again?.stretches ?? []) if (s.exact && s.edits.length)
        for (const e of settleEdits(s.glyphs, s.units, s.seen, s.u, WRITERS[writer].dpi, s.edits)) more.push(r.map.get(s.from + e));
      if (!more.length) break;
      seams.splice(0, seams.length, ...kept, ...more);
      lay();
      if (r.placed > best.placed) best = { placed: r.placed, seams: [...seams] };
    }
    if (!r.exact) { seams.splice(0, seams.length, ...best.seams); lay(); }
  }
  p.seams = seams.length;
  // Count only extra restarts needed after Word's automatic cuts. An
  // incomplete or covered paragraph cannot establish the editing pattern.
  if (seams.length >= 2 && !p.label && p.rows.every(r => r.row.whole !== false && !r.row.bars?.length)) {
    for (const [n, r] of p.rows.entries()) {
      const end = p.rows[n + 1]?.offset ?? Infinity;
      if (r.exact && r.found.stretches.length === 1 && seams.filter(i => i > r.offset && i < end).length >= 2) r.edited = true;
    }
  }
  // Where every line stands in that count, for a bar in one of them (tryBar):
  // Word cut by the letters under it too. Behind an earlier bar nobody knows.
  //   [[index in the row's text, [place in the text, where its count began]]],
  // the line's start first (-1), then what stands behind each of its tabs. More
  // than one pair where the page does not say: whether the paragraph's number is
  // Word's own; whether the line before was ended by hand, which starts the
  // count anew, when a bar covers the word that might have had room there
  if (WRITERS[writer]?.pdf === 'word' && WRITERS[writer].dpi) {
    const kinds = (either ? [p.numbered, 0] : [p.numbered ?? 0]).map(numbered => ({ numbered, all: countedLetters(numbered === p.numbered ? p.runs : seams.length ? cutRuns(whole, seams) : whole, page.mode ?? WRITERS[writer].mode, numbered) })), bar = kinds[0].all.findIndex(g => g.run.gap != null);
    // (a bar that opens the line is a thing here, but was letters like the others)
    const place = ({ numbered, all }, at) => [at, all[at].run.gap == null || !at ? at - all[at].count : all[at - 1].ends || at === numbered ? at : at - 1 - all[at - 1].count].map(i => i - numbered);
    for (const [n, r] of p.rows.entries()) {
      const anew = n && r.barStart != null && !p.rows[n - 1].hard && roomLeft(p.rows[n - 1], page.edge - p.right) > .25 * r.row.glyphs[0].run.sizePt;
      r.counted = bar >= 0 && bar < r.offset ? null : r.found.stretches.filter((s, k) => !k || s.after === 'tab').flatMap((s, k) => {
        const g = r.row.glyphs.find(q => q.i === s.from), at = k ? r.map.get(s.from) : r.offset;
        return kinds[0].all[at] ? [[k ? g.was ?? g.i : -1, ...kinds.map(kind => place(kind, at)), ...(anew && !k ? [[at, at].map(i => i - kinds[0].numbered)] : [])]] : [];
      });
    }
  }
  // Without a grid a line that came back says where it starts, and a filled one
  // where it ends, finer than the twips the paragraph is set in (lineEnds)
  if (writer && !WRITERS[writer].dpi) for (const r of p.rows) {
    const s = r.found.stretches[0], e = r.found.stretches.at(-1);
    r.plain = true;
    if (r.exact && s.exact) r.starts = s.x;
    if (r.exact && e.exact && r.found.justified) r.ends = e.x + e.length;
  }
  // A printed file's line has no seams that could make it fit: one that lays by
  // itself, from its start to the edge, is the writer's, whatever became of
  // the paragraph around it (broken elsewhere for a word or a blank misread).
  if (writer && WRITERS[writer].pdf !== 'word') for (const r of p.rows) {
    if (r.exact) continue;
    const alone = [null, page.edge - p.right].map(end => explainRow(r.row, writer, { most: 0, end, mode: page.mode, broken: r.blanks, slack, margin: page.left })).find(f => f?.exact);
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
    for (const off of [0, .5, -.5, 1, -1]) for (const to of r.exact ? [] : p.align === 'justify' ? [end, null] : [null]) {
      const at = plainPens(s.glyphs, start + off * SPREAD, to), pens = new Map(at.map((x, i) => [s.from + i, x]));
      if (r.row.glyphs.some(g => Math.abs(pens.get(g.i) - g.x) > slack + .006)) continue;
      Object.assign(r, { exact: true, placed: r.letters, pens, found: { ...r.found, justified: to != null } });
      break;
    }
  }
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
// edge, whether it is filled up to the paragraph's edge, and to, where that is
// (null: where the margins have it). A hidden text has a width only between two
// places that are known: letters, or one of these ends. Other lines of the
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
  for (const q of paragraphs) if (sided(q)) q.rows.forEach((r, k) => { if (r !== own && r.exact && r.barStart == null) { const x = left + round(q.left + (k ? 0 : q.first)); (starts.get(x) ?? starts.set(x, []).get(x)).push(r.starts ?? null); } });
  const shared = [...starts].filter(([, lines]) => lines.length >= 2).map(([x]) => x);
  // (as the lines themselves have it, where that is known better)
  const seen = (place, list) => { const known = list.filter(x => x != null && Math.abs(x - place) < .15); return known.length >= 2 ? median(known) : null; };
  const near = own.barStart == null ? shared : shared.filter(x => x - own.barStart > REACH[0] && x - own.barStart < REACH[1]);
  let start = n && sided(p) ? near.find(x => Math.abs(x - left - p.left) < .03) ?? null : null;
  if (start == null && own.barStart != null && near.length === 1) [start] = near;
  if (start != null) start = seen(start, starts.get(start)) ?? start;
  const filled = paragraphs.filter(q => q.align === 'justify' && Math.abs(q.right - p.right) < .01).flatMap(q => q.rows.slice(0, -1)).filter(r => r !== own && r.exact), at = filled.flatMap(r => r.ends ?? []), to = at.length >= 2 ? median(at) : null;
  // (without a grid a margin read a little wrong brings lines back all the same: two of them have to say themselves where they end)
  return { start, to, edge: p.align === 'justify' && n < p.rows.length - 1 && filled.length >= 2 && (to != null || !filled.some(r => r.plain)) };
}

// Which of these texts may stand under the only bar of a line (tryTexts), on
// a document recoverDocument found the writer of. found: { writer, margins }.
// run: the face of the hidden text; right: the paragraph's right indent;
// listStart: the measured start after a list mark, null if ambiguous.
// start: where the line starts, for a bar with no letters before it; blanks:
// how many the line was broken at; counted: where it stands in Word's count of
// letters (check), if the paragraph knows; to: where the paragraph's filled
// lines end, if they say it better than the margins (lineEnds); justified: the
// paragraph may fill this line. A bar with no letters behind it (at:
// row.glyphs.length) can be asked in a filled line only. Whether this is one,
// and where a line starts, lineEnds knows. In points, start and right as the
// writer had them, the rest as the page is seen.
//   -> { slack, offs, filled, strict? }; strict means the writer's grid
//      already accounts for rounding. { why } where one side of the text is held by
//      nothing: 'short', the black ends before the edge the line would fill (or
//      begins behind the line's start), 'tab', nothing but a tab behind it; or
//      null, not a line this can be asked of
export function tryBar(row, at, texts, { writer, margins, faces = null }, { run, right = 0, start = null, listStart, blanks = 1, counted = null, to = null, justified = false } = {}) {
  const place = margins?.place ?? null, scale = place?.scale ?? 1;
  if (!WRITERS[writer]) return null;
  // (kerned or not: a face the tables here do not have brings its widths)
  if (faces) { row = dressed(row, margins?.look ?? null, faces, margins?.mode); [{ run }] = dressed({ glyphs: [{ run }] }, margins?.look ?? null, faces, margins?.mode).glyphs; }
  // Behind a tab the line is laid from the tab's stop: what stands before it,
  // the number of a paragraph, moves nothing, and only the blanks after it fill
  // the line.
  let laid = recountBar(settle([row], place)[0], at, writer), edge = to != null && Math.abs(to - margins.edge + right) < .3 ? to : margins.edge - right;
  if (listStart !== undefined) {
    if (listStart == null || !at || at >= laid.glyphs.length || !LIST.test(laid.glyphs.slice(0, at).map(g => g.c).join(''))) return { why: 'unproven' };
    // The separator supplied with the text stands for the tab itself.
    laid = { ...laid, glyphs: laid.glyphs.slice(at) };
    texts = texts.map(t => t.replace(/^ /, ''));
    at = 0;
    start = listStart;
    counted = null;
  }
  const from = stretchesOf(laid).filter(([i, , after]) => after === 'tab' && i <= (laid.glyphs[at - 1]?.i ?? -1)).at(-1)?.[0];
  if (from != null) { const cut = laid.glyphs.findIndex(g => g.i >= from); laid = { ...laid, glyphs: laid.glyphs.slice(cut) }; at -= cut; }
  // The hidden text ends under the black, and so does a line the black closes:
  // an edge it does not reach, or a start it does not cover, holds nothing.
  // (Letters beside it are asked the same in tryTexts.)
  const black = laid.bars?.length ? [laid.bars[0][0], laid.bars.at(-1)[1]] : null;
  if (black && ((at === laid.glyphs.length && black[1] < edge - COVERS) || (!at && start != null && black[0] > start + COVERS))) return { why: 'short' };
  // Letters behind a tab stand at its stop, whatever is under the bar before it:
  // only those up to there hold the hidden text, and where there are none
  // nothing says where it ends. (Before a tab no blank is stretched.)
  const beyond = stretchesOf(laid).find(([i, , after]) => (after === 'tab' || after === 'leader') && i > (laid.glyphs[at - 1]?.i ?? -1));
  if (beyond) {
    const cut = laid.glyphs.findIndex(g => g.i >= beyond[0]);
    if (cut <= at) return { why: 'tab', side: 'right' };
    laid = { ...laid, glyphs: laid.glyphs.slice(0, cut) };
    edge = null;
  }
  const [head] = laid.glyphs, place0 = counted?.findLast(([i]) => i <= (at ? head.was ?? head.i : -1));
  // An inserted span can start a new PDF piece at either edge. With
  // evidence of editing, budget those two plus one more, anywhere.
  // A fourth restart needs repeated evidence from complete open lines
  // (recoverDocument). This limits the fit, never the open-row search.
  const seams = !margins.seams ? 0 : margins.edited ? SEAMS : 3;
  const got = tryTexts(laid, at, texts, writer, { run, start, tab: listStart != null, seams, edited: margins.edited, margin: margins.left ?? 0, edge, black, justified, mode: margins.mode, slack: EIGHTH + (place?.slack ?? 0), broken: blanks, counted: place0?.slice(1).map(([at, from]) => ({ at, from })) ?? [] });
  if (!got?.offs) return got;
  // The grid and PDF rounding have already been applied to every visible
  // letter: the limit is all there is, no rounding comes on top. Twice as much
  // where the document's own open lines ask for it. (Whether the line has room
  // for a text at all was asked at the strict one, as in any document.)
  const profile = WRITERS[writer];
  if (profile.dpi && profile.pdf === 'word') return { ...got, strict: true, ...(margins.loose ? { loose: true, slack: 2 * got.slack } : {}) };
  return { ...got, slack: got.slack * scale, offs: got.offs.map(v => v && v * scale) };
}

// Where a text's letters stand on the grid of the printer the document was sent
// to, if nothing is known of the line before it (placesBehind). A letter
// is as wide as whole printer units make it, and where the line has run more than
// a unit and a half from the exact widths, the next one moves by a unit
// (layoutUnits). Which one that is hangs on how far the line was off at the bar,
// so there are a few ways, all given. found: as for tryBar; run: the text's face;
// space: how wide the line's blanks are, points, where they are stretched.
//   -> { ways: [[0, …, end], …], step }, points: every letter from the first one
//      (blanks left out) and where the text ends. null for a writer that puts
//      pieces of text on the page and not letters, for kerned text, and where
//      the tables lack a letter
const OFF = [0, ...Array.from({ length: 30 }, (_, k) => (k + 1) / 20).flatMap(v => [v, -v])];
export function textPlaces(text, { writer, margins }, run, space = null) {
  const profile = WRITERS[writer];
  if (profile?.pdf !== 'placed' || margins?.look?.kern) return null;
  const grid = gridOf(profile.dpi), step = grid.unitPt, letters = [...text].map(c => letter(c, run, writer));
  if (!letters.length || letters.some(g => !g)) return null;
  const wide = letters.map(g => {
    const extra = g.c === ' ' && space != null ? space / step - g.a : 0;
    return Math.abs(extra) < 0.5 ? g : { ...g, a: g.a + extra, b: g.b + Math.round(extra * grid.scale) };
  });
  const ways = new Map();
  for (const off of OFF) {
    // a letter before the text brings in what the line is off by, and one behind it takes the last rounding
    const { s } = layoutUnits([{ a: 0, b: off }, ...wide, { a: 0, b: 0 }], grid), pens = [];
    let x = 0;
    wide.forEach((g, i) => { if (g.c !== ' ') pens.push(x * step); x += s[i + 1]; });
    pens.push(x * step);
    if (!ways.has(pens.join())) ways.set(pens.join(), pens);
  }
  return { ways: [...ways.values()], step };
}

// The same where the letters before the bar say more: from them it is known where
// the line starts on the grid and how far it is off when it reaches the bar, and
// so where each hidden letter stands, whatever comes behind. How far the blanks
// of a justified line are stretched the letters before the bar say too, but not to
// the last unit, so each stretch that puts them where they are seen counts.
// text with the blanks around it; row, at, found, run: as for tryBar.
//   -> [[each letter without the blanks …, the end of the last], …], points on the
//      page, at most six, the likeliest first (few letters before the bar leave many
//      more open, and then none of them is worth much); [] where no layout explains
//      the letters, or null for a document nobody printed
export function placesBehind(row, at, text, { writer, margins }, run) {
  const profile = WRITERS[writer], place = margins?.place ?? null;
  if (profile?.pdf !== 'placed' || margins?.look?.kern || !(at > 0)) return null;
  const laid = recountBar(settle([row], place)[0], at, writer), grid = gridOf(profile.dpi), unit = grid.unitPt;
  const from = stretchesOf(laid).filter(([i, , after]) => after === 'tab' && i <= laid.glyphs[at - 1].i).at(-1)?.[0] ?? 0;
  const left = laid.glyphs.slice(0, at).filter(g => g.i >= from), own = [...text].map(c => letter(c, run, writer)), last = own.findLastIndex(g => g && g.c !== ' ');
  const before = left.length ? lettersOf(laid, left[0].i, left.at(-1).i + 1, writer, { apart: true }) : null;
  if (!before || last < 0 || own.some(g => !g)) return null;
  const glyphs = [...before, ...own], n = before.length, limit = EIGHTH + (place?.slack ?? 0), blanks = before.filter(g => g.c === ' ').length, stretches = [0];
  if (blanks) {
    const each = ((left.at(-1).x - left[0].x) / unit - sum(before.slice(0, -1), g => g.a)) / blanks, room = 2 * EIGHTH / unit + 1.5;
    for (let d = 0; d <= room; d += 0.1) stretches.push((each * blanks + d) / blanks, (each * blanks - d) / blanks);
  }
  const found = new Map();
  for (const more of stretches) {
    const units = layoutUnits([...glyphs.map(g => (g.c === ' ' && more ? { ...g, a: g.a + more, b: g.b + Math.round(more * grid.scale) } : g)), { a: 0, b: 0 }], grid).s.slice(0, -1);
    for (let u = Math.round(left[0].x / unit) - 3; u <= left[0].x / unit + 3.5; u++) {
      const pens = printedPens(glyphs, units, u, profile), off = Math.max(...left.map(g => Math.abs(pens[g.i - left[0].i] - g.x)));
      if (off > limit) continue;
      const own_ = [...own.flatMap((g, i) => (g.c === ' ' ? [] : [pens[n + i]])), pens[n + last] + units[n + last] * unit], key = own_.map(x => Math.round(x / unit)).join();
      if (!(found.get(key)?.off <= off)) found.set(key, { off, pens: own_ });
    }
  }
  return [...found.values()].sort((p, q) => p.off - q.off).slice(0, 6).map(f => f.pens.map(x => x * (place?.scale ?? 1) + (place?.shift ?? 0)));
}

// How much room a filled line has left, points, once the next line's first word
// stands behind it and every blank is as wide as the font has it.
function spareFor(r, next, edge) {
  if (!next || r.barEnd != null || next.barStart != null || cutAtDash(r.row)) return -1;
  let word = 0;
  for (const [k, g] of next.row.glyphs.entries()) { if (k && g.i !== next.row.glyphs[k - 1].i + 1) break; word += width(g.c, g.run); if (/[-\u2013\u2014]/.test(g.c)) break; }
  return roomLeft(r, edge) - word;
}
// The same before that word, whatever it is.
function roomLeft(r, edge) {
  const { row, found } = r, s = found.stretches.at(-1), runs = runsOf(row, s.from, s.to, s.ahead), last = runs.at(-1);
  const own = s.glyphs?.length ? sum(s.glyphs, g => g.em * g.run.sizePt) : sum(runs.map((run, i) => width(row.text[s.from + i], run)));
  return edge - startOf(s, row) - own - r.blanks * width(' ', last);
}
const lengthOf = runs => sum(runs, r => r.text.length);
// A paragraph's letters with their place in Word's count, and where its runs are
// cut by their length alone.
const countedLetters = (runs, mode, numbered = 0) => countRuns(runs.flatMap(run => [...run.text].map(c => ({ c, run, tab: c === '\t', ends: c === '\u2028' }))), mode, { numbered });
const ownCuts = (runs, mode, numbered = 0) => countedLetters(runs, mode, numbered).flatMap((g, at) => g.block || (g.count && g.count % 256 === 0) ? [at] : []);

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
  const paragraphs = pages.flatMap(({ paragraphs: list }, k) => list.map((p, n) => ({ align: p.align, ...(p.filled ? { filled: true } : {}), left: tw(p.left), right: tw(p.right), first: tw(p.first), line: tw(p.lead),
    before: n ? Math.max(0, tw(p.gap - p.lead)) : 0, ...(k && !n ? { newPage: true } : {}), tabs: p.tabs.map(t => ({ at: tw(t.at), kind: t.align, leader: t.leader })),
    runs: p.runs.map(({ text, family, bold, italic, underline, color, sizePt, edit, gap, kern, ligature }) => ({ text: text.replaceAll('\u2028', '\n'), family, bold, italic, underline, color, size: sizePt, edit, ...(kern ? { kern: true } : {}), ...(ligature ? { ligatures: true } : {}), ...(gap != null ? { bar: gap } : {}) })) })));
  return { title, mode: page.mode ?? 15, paragraphs, page: { width: tw(page.width), height: tw(page.height), left: tw(page.left), right: tw(page.right),
    top: Math.max(0, tw(pages[0].paragraphs[0].y - pages[0].paragraphs[0].lead)), bottom: 360 } };
}

// Everything at once. pages: [{ w, h, rows }] in pixels and points, the first
// page's lines decide whether the document is an e-mail.
export function recoverDocument(pages, { lines = null, faces = null } = {}) {
  const first = pages[0];
  const may = qualifies({ w: first?.w, h: first?.h, lines: lines ?? (first?.rows || []).map(r => ({ text: r.text, y: r.y })) });
  if (!may.ok) return { source: null, ...may, pages: [] };
  const seen = marginsOf(pages.map(p => p.rows.map(r => dressed(r, null, faces)))), as = whoWrote(pages.flatMap(p => p.rows), { edge: seen.edge, left: seen.left, faces });
  // (a writer only the second look found may be a printer's file: whichever explains more of it)
  const printed = (!as.writer && !as.plain) || as.second || as.doubt ? whoPrinted(pages.map(p => p.rows), { edge: seen.edge }) : null;
  const who = printed && ((!as.writer && !as.plain) || as.doubt || printed.share > as.share) ? printed : as, { share, tried, mode: shared, place = null, look = null, edge: exact = null } = who;
  // (plain: nobody knows by whom, but how its lines are laid is known, and a bar in one can be measured)
  const plain = !!who.plain, writer = plain ? 'exact' : who.writer;
  const margins = marginsOf(pages.map(p => p.rows.map(r => dressed(r, look, faces))), { writer, place, edge: seen.edge, filled: place ? null : exact });
  if (look) margins.look = look;
  const all = mode => pages.map(p => p.w === 816 && p.h === 1056 ? recoverPage(p.rows, { writer, faces, margins: { ...margins, mode } }) : null);
  // Since Word 2013 a justified line's blanks may shrink. Which way were
  // these lines filled, and else, which way were they broken? In doubt, the
  // writer's usual one.
  const broken = list => sum(list, r => r ? r.paragraphs.filter(p => p.align === 'justify' && p.breaks).length : 0);
  let mode = shared ?? WRITERS[writer ?? 'exact'].mode, out = all(mode);
  if (out.some(r => r?.paragraphs.some(p => p.otherwise))) {
    const other = all(29 - mode);
    if (broken(other) > broken(out)) { out = other; mode = 29 - mode; }
  }
  margins.mode = mode;
  // Does it really shrink? A line that needed it says so, and nearly every
  // paragraph that breaks as the rule has it.
  const just = out.flatMap(r => r?.paragraphs.filter(p => p.align === 'justify' && p.rows.length > 1).map(p => [p, r.page]) ?? []);
  const shrunk = just.some(([p, page]) => p.rows.slice(0, -1).some(r => { const s = r.found.stretches.at(-1); return r.found.exact && r.found.justified && s.glyphs && sum(s.glyphs, g => g.em * g.run.sizePt) > page.edge - p.right - s.x + .5; }));
  if (mode >= 15 && shrunk && just.length >= 5 && just.filter(([p]) => p.breaks).length >= .75 * just.length) { margins.shrinks = true; if (just.some(([p]) => !p.breaks)) out = all(mode); }
  // Was it edited? Then a line may have seams under a bar too (tryBar).
  if (out.some(r => r?.paragraphs.some(p => p.seams))) margins.seams = true;
  // Only a document with repeated evidence of extra PDF pieces can use
  // them to establish room. Require two open lines with at least two
  // breaks each, confirmed by the paragraph after Word's own cuts.
  if (sum(out, page => page ? sum(page.paragraphs, p => p.rows.filter(r => r.edited).length) : 0) >= 2) margins.edited = true;
  // Where the writer lays fewer than three open lines in five, it is not all
  // there is to these lines: a bar's own is not held to the strict limit (tryBar).
  if (WRITERS[writer]?.dpi && WRITERS[writer].pdf === 'word') {
    const open = out.flatMap(page => page?.paragraphs.flatMap(p => p.rows) ?? []).filter(r => !r.row.bars?.length && r.row.whole !== false && r.row.glyphs.length >= 12);
    if (open.filter(r => r.exact).length < .6 * open.length) margins.loose = true;
  }
  const { votes, of } = margins.wraps;
  // no writer brings the lines back, but margins and line breaks are Word's
  const alike = !writer && of >= 8 && votes >= .85 * of && nearQuarter(margins.left) && nearQuarter(margins.edge);
  if (plain) return { source: null, why: 'plain', detail: 'its letters stand by the font’s own widths, which many programs do', writer: null, plain: writer, share, tried, margins, pages: out };
  return { source: writer || alike ? 'word' : null, ...(writer || alike ? {} : { why: 'lines', detail: 'no writer of Word lays its lines' }), writer, share, tried, margins, pages: out };
}
