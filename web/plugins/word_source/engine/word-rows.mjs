// Is a line of a page one that Word wrote, and with what start? The way back
// from word-line.mjs: a line's letters and where they were seen, against
// what a writer would have put there. Pure functions.
//
//   row   { y, glyphs: [{ c, i, x, run }], text, bars: [[x0, x1]] }, points
//         i: the letter's place in text (blanks have no glyph), x: its pen as
//         seen, run: { family, bold, italic, sizePt, … }
//
//   explainRow(row, writer, { end, mode, cuts }) ->
//         { exact, letters, placed, stretches: [{ from, to, x, length, edits, … }] }
//
// A page shows a pen to a quarter pixel, so a letter is "placed" when the
// writer's pen lies within an eighth of a pixel of the one seen, and a
// hundredth more for a pen that lies halfway between two quarters. What a
// line may choose is little: its start (a whole printer unit), and how many
// times Word began a new piece of text where nothing on the page says so.
// Those are the seams of the document's editing history. A wrong grid or a
// wrong width table explains next to nothing: of 195 lines of a manual saved
// by an older Word 190 come back, 2 with a grid one per cent off
// (recto-eval, probes/word/SOURCE.md). That is what makes it a test.
import { justifyUnits, layoutUnits } from './word-layout.mjs';
import { WRITERS, countRuns, designWidth, gridOf, letter, mark, piecePens, projector, startsPiece, stretchPens, toUnits } from './word-line.mjs';

export const EIGHTH = (.125 + .01) * .75;                 // pixels at 96 dpi, in points
const projects = new Map();
const projectOf = dpi => projects.get(dpi) ?? projects.set(dpi, projector(dpi)).get(dpi);

// A list mark or number, alone.
export const LABEL = /^([\u2022\u25e6\u25aa\u25a0\u25a1\u2023\u00b7\u2043o\u2013-]|\(?(\d{1,3}|[a-z]{1,2}|[ivxlc]{1,6})[.)])$/i;

// Blanks have no glyph, so whoever read the page counted them by the gap, and
// may be off where the page's blanks are narrow or a justified line stretches
// them. Count them again against the letters' exact widths: on one line every
// blank is as wide as every other, so its gaps are whole multiples of one
// width, the font's own or the line's. (What follows a label is a tab, unless
// it is as wide as the line's other blanks: then a word looks like a label.)
// A line that shows no such width keeps the count it came with. Glyphs keep
// the place they had in `was`.
export function recount(row) {
  const gaps = [];
  let label = null;
  for (let k = 1; k < row.glyphs.length; k++) {
    const a = row.glyphs[k - 1], b = row.glyphs[k], n = b.i - a.i - 1;
    if (/\.{3}/.test(row.text.slice(a.i, a.i + 4))) break;           // leader dots: what follows is a tab's
    if (n < 1) continue;
    const own = designWidth(a.c, a.run), blank = designWidth(' ', a.run), gap = own && blank && { k, n, wide: (b.x - a.x - own * a.run.sizePt) / (blank * a.run.sizePt) };
    if (gap && !gaps.length && !label && LABEL.test(row.text.slice(row.glyphs[0].i, a.i + 1))) label = gap; else if (gap) gaps.push(gap);
  }
  const fits = unit => gaps.filter(g => { const m = g.wide / unit; return m > .5 && m < 5.5 && Math.abs(m - Math.round(m)) * unit < .13; }).length;
  let unit = 1;
  const narrowest = Math.min(...gaps.map(g => g.wide));
  if (gaps.length >= 3 && narrowest > 1.6 && fits(narrowest) >= .85 * gaps.length) unit = narrowest;   // stretched, not doubled
  else if (gaps.length >= 3 && fits(1) < .85 * gaps.length) {
    // the widest blank that still divides nearly every gap
    unit = 0;
    let best = .85 * gaps.length - .5;
    for (const g of gaps) for (const m of [1, 2]) {
      const u = g.wide / m;
      if (u < .7 || u > 4 || Math.abs(u - 1) < .02) continue;
      const n = fits(u);
      if (n > best || (n === best && u > unit)) { best = n; unit = u; }
    }
  }
  const change = new Map(), each = gaps.map(g => g.wide / Math.max(1, Math.round(g.wide / unit))).sort((a, b) => a - b);
  if (unit && unit !== 1) unit = each[each.length >> 1];             // not one gap's width but the usual one
  if (label && unit > 1.2 && Math.abs(label.wide - unit) < .16) gaps.push(label);
  if (unit) for (const { k, n, wide } of gaps) {
    const m = Math.round(wide / unit);
    if (m >= 1 && m !== n && m < 6 && Math.abs(wide - m * unit) < .16) change.set(k, m - n);
  }
  if (!change.size) return row;
  let text = '', shift = 0;
  const glyphs = row.glyphs.map((g, k) => {
    const before = k ? row.text.slice(row.glyphs[k - 1].i + 1, g.i) : row.text.slice(0, g.i), d = change.get(k) ?? 0;
    text += d < 0 ? before.slice(-d) : ' '.repeat(d) + before;
    text += row.text[g.i];
    shift += d;
    return { ...g, i: g.i + shift, was: g.was ?? g.i };
  });
  return { ...row, text: text + row.text.slice(row.glyphs.at(-1).i + 1), glyphs };
}

// The run every character of text[from, to) belongs to. Between two styles
// a blank may be of either: of the letter before it, or (`ahead`) of the next.
export function runsOf(row, from, to, ahead = false) {
  const runs = new Map(row.glyphs.map(g => [g.i, g.run])), out = [];
  let run = null;
  if (ahead) for (let i = to - 1; i >= from; i--) out[i - from] = run = runs.get(i) ?? run;
  else {
    for (const g of row.glyphs) if (g.i <= from || !run) run = g.run;
    for (let i = from; i < to; i++) out.push(run = runs.get(i) ?? run);
  }
  return out;
}

// The glyphs of text[from, to) as a writer has them, or null when a letter's
// width is not known. The last one's need not be: a list mark may be of a
// face nobody measured.
export function lettersOf(row, from, to, writer, { ahead = false, cuts = null } = {}) {
  const out = [];
  for (const [k, run] of runsOf(row, from, to, ahead).entries()) {
    const c = row.text[from + k], g = letter(c, run, writer) ?? (from + k === to - 1 ? mark(c, run, writer) : null);
    if (!g || g.b <= 0) return null;
    out.push({ ...g, at: from + k });
  }
  countRuns(out);
  if (cuts) for (const g of out) { g.count = 1; g.block = cuts.has(g.at); }   // the paragraph has counted them
  return out;
}

// The fewest extra piece starts that put every seen letter on its pen, as a
// list of glyph indices, or null. seen[i]: the pen of glyph i, undefined
// for a blank. u: the device unit the stretch starts at.
export function findEdits(glyphs, units, seen, u, dpi, most = 2, slack = EIGHTH) {
  const project = projectOf(dpi), n = glyphs.length, at = [0];
  for (const s of units) at.push(at.at(-1) + s);
  const reached = new Map();
  // how far a piece from i explains the letters, and where it ends by itself
  const reach = i => {
    if (reached.has(i)) return reached.get(i);
    let to = i + 1;
    while (to < n && !startsPiece(glyphs, to, i)) to++;
    const pens = piecePens(glyphs.slice(i, to), units.slice(i, to), project(u + at[i]), dpi);
    let good = 0;
    while (good < pens.length && (seen[i + good] === undefined || Math.abs(pens[good] - seen[i + good]) <= slack)) good++;
    return reached.set(i, [i + good, to]).get(i);
  };
  const done = new Set([0]);
  for (let layer = [[0, []]], used = 0; used <= most && layer.length; used++) {
    const next = [];
    for (let q = 0; q < layer.length; q++) {
      const [i, edits] = layer[q], [good, to] = reach(i);
      if (good === to) {
        if (to === n) return edits;
        if (!done.has(to)) { done.add(to); layer.push([to, edits]); }
      }
      for (let k = i + 1; k <= Math.min(good, n - 1); k++)
        if (!done.has(k)) { done.add(k); next.push([k, [...edits, k]]); }
    }
    layer = next;
  }
  return null;
}

// A piece can often start at any of a few neighbouring letters. Take the
// start of a word, else a blank, else where it was found.
export function settleEdits(glyphs, units, seen, u, dpi, edits) {
  const settled = [...edits];
  const holds = list => {
    const marked = glyphs.map((g, i) => ({ ...g, run: g.run, block: g.block || list.includes(i) }));
    return findEdits(marked, units, seen, u, dpi, 0) !== null;
  };
  for (let e = 0; e < settled.length; e++) {
    const lo = (settled[e - 1] ?? 0) + 1, hi = settled[e + 1] ?? glyphs.length, fits = [];
    for (let k = lo; k < hi; k++) if (k === settled[e] || holds(settled.with(e, k))) fits.push(k);
    settled[e] = fits.find(k => glyphs[k].c !== ' ' && glyphs[k - 1].c === ' ') ?? fits.find(k => glyphs[k].c === ' ') ?? settled[e];
  }
  return settled;
}

// ── bars ── The blanks beside a blacked-out word belong to the text. Only
// a bracket, a quote or a full stop stands at the word itself.
const OPENING = /[([{\u201c\u2018"'\-\u2013\u2014/]/, CLOSING = /[,.;:!?)\]}\u201d\u2019"'\-\u2013\u2014/]/;
export const blankBefore = c => c != null && !OPENING.test(c);   // from the letter c to a bar behind it
export const blankAfter = c => c != null && !CLOSING.test(c);    // from a bar to the letter c behind it

// The parts of a line between two tabs as the writer has them, with the
// blanks beside the bars between them.
//   parts: [[from, to]], -> [{ from, to, lead, trail, glyphs, seen }]
function textsOf(row, parts, writer, { ahead, cuts, opens, closes }) {
  const blankOf = run => { const g = letter(' ', run, writer); return g && { ...g, at: null, count: 1 }; };
  const texts = [];
  for (const [from, to] of parts) {
    const glyphs = lettersOf(row, from, to, writer, { ahead, cuts });
    if (!glyphs) return null;
    const seen = [];
    for (const g of row.glyphs) if (g.i >= from && g.i < to) seen[g.i - from] = g.x;
    texts.push({ from, to, lead: 0, trail: 0, glyphs, seen, letters: seen.filter(x => x !== undefined).length, blank: blankOf(glyphs.at(-1).run) });
  }
  const put = (t, side) => {
    const blank = side === 'lead' ? blankOf(t.glyphs[0].run) : t.blank;
    if (side === 'lead') { t.glyphs = [{ ...blank, opens: true }, ...t.glyphs]; t.seen = [, ...t.seen]; } else t.glyphs = [...t.glyphs, blank];
    t[side] = 1;
  };
  for (const [k, t] of texts.entries()) {
    const first = row.text[t.from], last = row.text[t.to - 1], next = texts[k + 1];
    if (!k && opens && blankAfter(first)) put(t, 'lead');
    if (!next) { if (closes && blankBefore(last)) put(t, 'trail'); continue; }
    const g = t.glyphs.at(-1), size = g.run.sizePt, width = c => designWidth(c, g.run) * size;
    const room = next.seen[0] - t.seen.at(-1) - g.em * size, blanks = [blankBefore(last), blankAfter(row.text[next.from])];
    if (room - blanks.filter(Boolean).length * width(' ') <= 2) continue;
    if (blanks[0]) put(t, 'trail');
    if (blanks[1]) put(next, 'lead');
  }
  return texts;
}

// Put one part on the page: the unit it starts at and its seams, or null.
// A pen shown to a quarter pixel may be two printer units. Fewest seams
// first, then the start a hand would set, then the one nearer the letters.
function place(t, units, dpi, { starts = null, most = 2 } = {}) {
  const unit = 72 / dpi, project = projectOf(dpi), x = t.seen[t.lead], before = t.lead ? units[0] : 0;
  let best = null;
  for (let u = Math.round(x / unit) - 2; u <= Math.round(x / unit) + 2; u++) {
    if (Math.abs(project(u) - x) > EIGHTH || (starts && !starts.includes(u))) continue;
    const edits = findEdits(t.glyphs, units, t.seen, u - before, dpi, best ? best.edits.length : most);
    if (!edits) continue;
    // letters only: the blanks beside bars are the bars' business
    const end = units.length - t.trail, own = units.slice(t.lead, end);
    const at = { from: t.from, to: t.to, letters: t.letters, u, x: u * unit, units: own, glyphs: t.glyphs.slice(t.lead, end), seen: t.seen.slice(t.lead),
      edits: edits.map(e => e - t.lead).filter(e => e > 0), exact: true, length: own.reduce((s, v) => s + v, 0) * unit,
      begins: u - before, ends: u - before + units.reduce((s, v) => s + v, 0) };
    if (!best || edits.length < best.edits.length || likelyStep(at.x, dpi) > likelyStep(best.x, dpi) || (likelyStep(at.x, dpi) === likelyStep(best.x, dpi) && drift(at, dpi) < drift(best, dpi))) best = at;
  }
  return best;
}
const unread = t => ({ from: t.from, to: t.to, letters: t.letters, exact: false });
const sumOf = list => list.reduce((s, v) => s + v, 0);

// The parts of a line between two tabs. end: the right edge a justified line
// fills, else null. Word lays the text through a picture as if it were not
// there, so the parts are tried as one text first. What a bar hides was a
// text of its own once, and then each part starts anew (fresh).
// Between two styles a blank may be of either, so both are tried.
//   -> one stretch per part, each after a bar with { bar: { size, lead, trail, fresh } }
export function explainParts(row, parts, writer, options = {}) {
  const found = partsWith(row, parts, writer, options, false);
  if (!found || found.every(s => s.exact)) return found;
  const styles = new Set(row.glyphs.filter(g => g.i >= parts[0][0] && g.i < parts.at(-1)[1]).map(g => g.run));
  const other = styles.size > 1 ? partsWith(row, parts, writer, options, true) : null;
  return other?.every(s => s.exact) ? other.map(s => ({ ...s, ahead: true })) : found;
}
function partsWith(row, parts, writer, { end = null, starts = null, most = 2, mode = null, cuts = null, broken = 1, opens = false, closes = false }, ahead) {
  const texts = textsOf(row, parts, writer, { ahead, cuts, opens, closes });
  if (!texts) return null;
  const { dpi } = WRITERS[writer];
  mode ??= WRITERS[writer].mode;
  if (!dpi) return texts.map(t => exactStretch(t.glyphs.slice(t.lead, t.glyphs.length - t.trail), t.seen.slice(t.lead), t.letters, { from: t.from, to: t.to, justified: end != null }));
  const unit = 72 / dpi, whole = texts.flatMap((t, k) => t.glyphs.map((g, i) => (i === t.glyphs.length - 1 && (texts[k + 1] || closes) ? { ...g, even: true } : g)));
  const split = units => { let at = 0; return texts.map(t => units.slice(at, at += t.glyphs.length)); };
  // bars between two parts take what is left, in whole units; frac: what each is wider
  const bars = (placed, frac, fresh) => placed.map((s, k) => (k ? { ...s, bar: { size: Math.max(0, s.begins - placed[k - 1].ends + frac) * unit, lead: texts[k].lead, trail: texts[k - 1].trail, ...(fresh ? { fresh } : {}) } } : s));
  if (end != null) return justifiedParts(texts, whole, split, bars, { end, unit, dpi, mode, starts, most, broken, opens, closes }) ?? texts.map(unread);
  const laid = split(layoutUnits(whole, gridOf(dpi)).s), placed = texts.map((t, k) => place(t, laid[k], dpi, { starts: k ? null : starts, most }));
  if (texts.length === 1) return [placed[0] ?? unread(texts[0])];
  if (placed.every(Boolean)) return bars(placed, .25, false);
  const fresh = texts.map((t, k) => place(t, layoutUnits(t.glyphs, gridOf(dpi)).s, dpi, { starts: k ? null : starts, most }));
  return fresh.every(Boolean) ? bars(fresh, .25, true) : fresh.map((s, k) => s ?? unread(texts[k]));
}

// A justified line: every blank is stretched alike, and what the bars take
// is not known to better than the ink. Try the room they may take around
// what the blanks between the words say.
function justifiedParts(texts, whole, split, bars, { end, unit, dpi, mode, starts, most, broken, opens, closes }) {
  const x = texts[0].seen[texts[0].lead], shown = closes ? whole.length : lastShown(whole);
  if (!whole.slice(0, shown).some(g => g.c === ' ')) return null;
  // the blanks the line was broken at still count, and may move the last letters
  const tail = !closes && !/[-\u2013\u2014]/.test(whole.at(-1).c) ? [...whole, ...Array(broken).fill({ ...whole.at(-1), ...texts.at(-1).blank })] : whole;
  for (let u = Math.round(x / unit) - 2; u <= Math.round(x / unit) + 2; u++) {
    if (Math.abs(projectOf(dpi)(u) - x) > EIGHTH || (starts && !starts.includes(u))) continue;
    const lay = room => {
      try { const { s } = justifyUnits(tail, room, { ...gridOf(dpi), mode, end: shown }); return whole.map((g, i) => s[i] ?? g.b); } catch { return null; }
    };
    const column = end / unit - u + (texts[0].lead ? texts[0].glyphs[0].b : 0);
    // blanks between words, stretched: their share of the room
    const gaps = texts.flatMap(t => t.glyphs.flatMap((g, i) => (g.c === ' ' && i > t.lead && i < t.glyphs.length - 1 && t.glyphs[i - 1].c !== ' ' && t.seen[i + 1] != null && t.seen[i - 1] != null
      ? [(t.seen[i + 1] - t.seen[i - 1]) / unit - t.glyphs[i - 1].a - g.a] : []))).sort((a, b) => a - b), share = gaps[gaps.length >> 1] ?? 0;
    if (texts.length === 1 && !closes) {
      // behind a bar the text starts up to a unit before its whole unit; a
      // twip, Word's own measure, is 5/12 of one
      for (const frac of opens ? [3, 6, 9, 0, 1, 2, 4, 5, 7, 8, 10, 11].map(k => k / 12) : [0]) {
        // the blank behind the bar is stretched like the others
        const wide = texts[0].lead ? [0, 1, -1, 2, -2].map(d => Math.round(texts[0].glyphs[0].a + share) + d) : [0];
        for (const w of wide) {
          const units = lay(end / unit - u + w - frac), s = units && (!texts[0].lead || units[0] === w) && place(texts[0], units, dpi, { starts: [u], most });
          if (s) return [opens ? { ...s, frac, blank: w } : s];
        }
      }
      continue;
    }
    if (!gaps.length) continue;
    const full = sumOf(whole.slice(0, shown).map(g => g.a)), blanks = whole.slice(0, shown).filter(g => g.c === ' ').length;
    const guess = Math.round(12 * (full + share * blanks)) / 12, tried = new Set();
    for (let step = 0; step <= 18 * blanks; step++) for (const sign of [1, -1]) {
      const room = guess + sign * step / 12, units = lay(room), key = units?.join();
      if (!units || tried.has(key)) continue;
      tried.add(key);
      const parts = split(units), placed = [];
      for (const [k, t] of texts.entries()) { const s = place(t, parts[k], dpi, { starts: k ? null : [u], most: 0 }); if (!s) break; placed.push(s); }
      if (placed.length < texts.length) continue;
      const taken = column - room, between = sumOf(placed.slice(1).map((s, k) => s.begins - placed[k].ends)), n = placed.length - 1;
      const frac = closes ? .25 : (taken - between) / Math.max(1, n);
      if (n && (frac < 0 || frac >= 1)) continue;
      const out = bars(placed, frac, false);
      if (closes) out.at(-1).tail = { size: Math.max(0, taken - between - n * .25) * unit, trail: texts.at(-1).trail };
      return out;
    }
  }
  return null;
}
const lastShown = glyphs => { let n = glyphs.length; while (n && glyphs[n - 1].c === ' ') n--; return n; };

// How far the letters stand from where they were seen, on average.
function drift({ glyphs, units, seen, u, edits }, dpi) {
  const pens = stretchPens(glyphs.map((g, i) => (edits.includes(i) ? { ...g, block: true } : g)), units, u, dpi, projectOf(dpi));
  let off = 0, n = 0;
  seen.forEach((x, i) => { if (x !== undefined) { off += pens[i] - x; n++; } });
  return Math.abs(off / n);
}

// No grid: stated widths from a start that may lie anywhere, and on a
// justified line one share for every blank.
function exactStretch(glyphs, seen, letters, { from, to, justified }) {
  const place = [], count = [];
  for (let i = 0, x = 0, n = 0; i < glyphs.length; i++) {
    place.push(x);
    count.push(n);
    x += glyphs[i].w * glyphs[i].run.sizePt / 1000;
    if (glyphs[i].c === ' ') n++;
  }
  const window = share => {
    let lo = -Infinity, hi = Infinity;
    seen.forEach((x, i) => {
      if (x === undefined) return;
      const at = x - place[i] - share * count[i];
      lo = Math.max(lo, at - EIGHTH);
      hi = Math.min(hi, at + EIGHTH);
    });
    return { lo, hi, room: hi - lo, share };
  };
  let w = window(0);
  if (justified && w.room < 0) {
    // the room left is concave in the share: close in on its peak
    let a = -2, b = 12;
    for (let k = 0; k < 60; k++) {
      const p = a + (b - a) / 3, q = b - (b - a) / 3;
      if (window(p).room < window(q).room) a = p; else b = q;
    }
    w = window((a + b) / 2);
  }
  return w.room < 0 ? { from, to, letters, exact: false }
    : { from, to, letters, x: (w.lo + w.hi) / 2, lo: w.lo, hi: w.hi, share: w.share, edits: [], glyphs, seen, exact: true,
      length: place.at(-1) + w.share * count.at(-1) + glyphs.at(-1).w * glyphs.at(-1).run.sizePt / 1000 };
}

// Where a row falls apart: at a bar, at a gap wider than blanks make it, and
// at a row of leader dots, which are a tab's and no text. row.tabAt: a letter
// known to stand after a tab.
// -> [[from, to, after]], after: what stands before the stretch.
export function stretchesOf(row, wide = 3) {
  const out = [], dots = /\.(?:[. ]*\.){4,}/.exec(row.text);
  const inDots = g => dots && g.i >= dots.index && g.i < dots.index + dots[0].length;
  let from = row.glyphs[0].i, after = null;
  for (let k = 1; k < row.glyphs.length; k++) {
    const a = row.glyphs[k - 1], b = row.glyphs[k];
    if (inDots(b) && !inDots(a)) { out.push([from, a.i + 1, after]); continue; }
    if (inDots(a)) { if (!inDots(b)) { from = b.i; after = 'leader'; } continue; }
    const bar = (row.bars || []).some(([x0, x1]) => x1 > a.x && x0 < b.x && (x0 + x1) / 2 > a.x && (x0 + x1) / 2 < b.x);
    if (!bar && b.i - a.i - 1 < wide && b.i !== row.tabAt) continue;
    out.push([from, a.i + 1, after]);
    from = b.i;
    after = bar ? 'bar' : 'tab';
  }
  if (!inDots(row.glyphs.at(-1))) out.push([from, row.glyphs.at(-1).i + 1, after]);
  return out;
}

// The whole row. Where a stretch does not come back in one, its widest gap
// may be a tab the reader counted as a blank or two: try it cut there.
// start: where the line starts, points, when its paragraph says so. broken:
// the blanks a filled line was broken at.
export function explainRow(row, writer, { end = null, start = null, most = 2, mode = null, cuts = null, broken = 1 } = {}) {
  const parts = stretchesOf(row), groups = [], stretches = [], bars = row.bars || [];
  for (const [from, to, after] of parts) if (after === 'bar') groups.at(-1).parts.push([from, to]); else groups.push({ after, parts: [[from, to]] });
  const opens = bars.some(([x0]) => x0 < row.glyphs[0].x), closes = bars.some(([, x1]) => x1 > row.glyphs.at(-1).x);
  for (const [n, group] of groups.entries()) {
    const last = n === groups.length - 1, options = { most, mode, cuts, broken, end: last ? end : null, opens: !n && opens, closes: last && closes,
      starts: !n && start != null && !opens && WRITERS[writer].dpi ? [toUnits(start, WRITERS[writer].dpi)] : null };
    let found = explainParts(row, group.parts, writer, options);
    if (!found) return null;
    if (group.parts.length === 1 && !found[0].exact && !(last && end != null)) {
      const [[from, to]] = group.parts, inside = row.glyphs.filter(g => g.i >= from && g.i < to);
      let cut = null;
      for (let k = 1; k < inside.length; k++) {
        const a = inside[k - 1], b = inside[k];
        if (b.i === a.i + 1) continue;
        const own = letter(a.c, a.run, writer).em * a.run.sizePt, blank = letter(' ', a.run, writer).em * a.run.sizePt;
        const extra = b.x - a.x - own - (b.i - a.i - 1) * blank;
        if (Math.abs(extra) > .4 && (!cut || Math.abs(extra) > cut.extra)) cut = { a, b, extra: Math.abs(extra) };
      }
      const one = cut && explainParts(row, [[from, cut.a.i + 1]], writer, { ...options, closes: false }), two = cut && explainParts(row, [[cut.b.i, to]], writer, { ...options, opens: false, starts: null });
      if (one?.[0].exact && two?.[0].exact) found = [one[0], { ...two[0], after: 'tab' }];
    }
    stretches.push(...found.map((s, k) => ({ ...s, after: s.after ?? (k ? 'bar' : group.after) })));
  }
  return { stretches, letters: sumOf(stretches.map(s => s.letters)), exact: stretches.every(s => s.exact), justified: end != null,
    placed: sumOf(stretches.map(s => (s.exact ? s.letters : 0))), edits: sumOf(stretches.map(s => s.edits?.length || 0)) };
}

// A place in twips, Word's own unit: the likeliest a hand would type, among
// those that come to the same printer unit, or without a grid to within the
// little that is not known.
const STEPS = [360, 180, 72, 36, 20, 10, 5, 2, 1];
export function likelyTwips(x, writer, slack = 0) {
  const { dpi } = WRITERS[writer], u = dpi && Math.round(x * dpi / 72);
  for (const step of STEPS) {
    const near = Math.round(x * 20 / step) * step;
    if (dpi ? toUnits(near / 20, dpi) === u : Math.abs(near / 20 - x) <= slack + 1e-6) return near;
  }
  return Math.round(x * 20);
}
const likelyStep = (x, dpi) => STEPS.find(step => toUnits(Math.round(x * 20 / step) * step / 20, dpi) === Math.round(x * dpi / 72)) ?? 0;
export const startTwips = (stretch, writer) => likelyTwips(stretch.x, writer, WRITERS[writer].dpi ? 0 : (stretch.hi - stretch.lo) / 2);

// ── from a read page ──

// The rows of a page that BlindOCR read. lines: { text, clean, baseline, font,
// set: { sizePx }, entries: [{ ch, i, pen, src }] } and objects: { type, x0, y0,
// x1, y1 }, in the page's pixels. faceOf(name of a glyph set): { family,
// bold, italic } under the name Word has for it, or null. A letter that was
// not read leaves its place in the text and has no glyph.
const PT = .75;
export function rowsOfRead(lines, objects, faceOf) {
  const rows = [], boxes = objects.filter(o => o.type === 'box');
  for (const line of lines) {
    if (!line.entries?.length || !line.set?.sizePx) continue;
    const sizePt = Math.round(line.set.sizePx * PT * 2) / 2, runs = new Map(), glyphs = [];
    let whole = true;
    for (const e of line.entries) {
      const name = e.src || (line.font || '').split('+')[0], face = /bullet/i.test(name) ? { family: 'Symbol', bold: false, italic: false } : faceOf(name);
      if (e.ch === '\u25a1' || !face) { whole = false; continue; }
      const key = face.family + !!face.bold + !!face.italic;
      if (!runs.has(key)) runs.set(key, { family: face.family, bold: !!face.bold, italic: !!face.italic, sizePt });
      glyphs.push({ c: e.ch === '\ufb01' || e.ch === '\ufb02' ? 'f' : e.ch, i: e.i, x: e.pen * PT, run: runs.get(key) });
    }
    if (glyphs.length) rows.push({ y: line.baseline * PT, text: line.text, glyphs, whole,
      bars: boxes.filter(b => b.y0 < line.baseline - 2 && b.y1 > line.baseline - .5 * line.set.sizePx).map(b => [b.x0 * PT, b.x1 * PT]).sort((a, b) => a[0] - b[0]) });
  }
  return rows;
}
