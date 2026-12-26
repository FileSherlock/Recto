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
import { plainHolds, unknown, widthsOf } from './word-gap.mjs';
import { WRITERS, countRuns, designWidth, gridOf, joinLetters, letter, mark, placeUnits, piecePens, printedPens, projectorOf, startsPiece, stretchPens, toUnits } from './word-line.mjs';

export const EIGHTH = (.125 + .01) * .75;                 // pixels at 96 dpi, in points
const projects = new Map();
const projectOf = profile => projects.get(profile.pdf + profile.dpi) ?? projects.set(profile.pdf + profile.dpi, projectorOf(profile)).get(profile.pdf + profile.dpi);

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
  return countBlanks(row);
}
function countBlanks(row, skip) {
  const gaps = [];
  let label = null;
  for (let k = 1; k < row.glyphs.length; k++) {
    const a = row.glyphs[k - 1], b = row.glyphs[k], n = b.i - a.i - 1;
    if (/\.{3}/.test(row.text.slice(a.i, a.i + 4))) break;           // leader dots: what follows is a tab's
    if (n < 1 || skip?.has(k)) continue;
    const own = designWidth(a.c, a.run), blank = designWidth(' ', a.run), gap = own && blank && { k, n, wide: (b.x - a.x - own * a.run.sizePt) / (blank * a.run.sizePt) };
    if (gap && !gaps.length && !label && LABEL.test(row.text.slice(row.glyphs[0].i, a.i + 1))) label = gap; else if (gap) gaps.push(gap);
  }
  const fits = unit => gaps.filter(g => { const m = g.wide / unit; return m > .5 && m < 5.5 && Math.abs(m - Math.round(m)) * unit < .13; }).length;
  let unit = 1;
  const wide = gaps.map(g => g.wide).sort((a, b) => a - b), usual = wide[0] > 1.6 && [wide[0], wide[wide.length >> 1]].find(u => fits(u) >= .85 * gaps.length);
  if (gaps.length >= 3 && usual) unit = usual;                       // stretched, not doubled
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
  return change.size ? respaced(row, change) : row;
}
// The row with so many blanks more, or fewer, before its k-th letter.
function respaced(row, change) {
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
// The same for a line that is known to be filled. With few words on it, before
// a break made by hand, its gaps look like tabs: here the narrowest is a blank,
// and the others are counted by it. null: nothing to count.
export function evened(row) {
  const g = row.glyphs, gaps = g.flatMap((b, k) => (k && b.i > g[k - 1].i + 1 ? [{ k, n: b.i - g[k - 1].i - 1, wide: b.x - g[k - 1].x - (designWidth(g[k - 1].c, g[k - 1].run) ?? .5) * g[k - 1].run.sizePt }] : []));
  const unit = Math.min(...gaps.map(q => q.wide));
  if (!gaps.length || !(unit > .5) || row.bars?.length || /\.{4}/.test(row.text)) return null;
  const change = new Map(gaps.flatMap(({ k, n, wide }) => (Math.round(wide / unit) === n ? [] : [[k, Math.round(wide / unit) - n]])));
  return change.size ? { ...respaced(row, change), tabAt: undefined } : null;
}
// Does the line end in a word cut at its dash? One that stands alone, a blank
// before it, has one behind it too.
export const cutAtDash = ({ glyphs: g }) => g.length > 1 && /[-\u2013\u2014]/.test(g.at(-1).c) && g.at(-2).i === g.at(-1).i - 1;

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

const sameFace = (a, b) => a.family === b.family && a.bold === b.bold && a.italic === b.italic;

// On a filled line even a small blank can look as wide as a body blank.
// Measure the change on ordinary single blanks in the returning size,
// using both visible sides and never the gap to be tested.
function spaceGrowth(row, barAt, run, natural) {
  const widths = [];
  for (let i = 1; i < row.glyphs.length; i++) {
    if (i === barAt) continue;
    const a = row.glyphs[i - 1], b = row.glyphs[i];
    if (b.i !== a.i + 2 || row.text[a.i + 1] !== ' ') continue;
    if (a.run.sizePt !== run.sizePt || b.run.sizePt !== run.sizePt || !sameFace(a.run, run) || !sameFace(b.run, run)) continue;
    const em = designWidth(a.c, a.run);
    if (em) widths.push(b.x - a.x - em * run.sizePt);
  }
  if (widths.length < 3) return null;
  widths.sort((a, b) => a - b);
  const delta = (widths[(widths.length - 1) >> 1] + widths[widths.length >> 1]) / 2 - natural;
  return Math.abs(delta) > 2 * EIGHTH ? delta : 0;
}

function returnsToBody(row, k) {
  const a = row.glyphs[k - 1], b = row.glyphs[k];
  return a.run.sizePt < b.run.sizePt && sameFace(a.run, b.run) && /^ {1,5}$/.test(row.text.slice(a.i + 1, b.i));
}

// Each end of the gap is a rounded pen. Use their difference to choose
// a count and style only. The layout must place both pens separately.
function openBlanks(row, k, barAt, writer) {
  const a = row.glyphs[k - 1], b = row.glyphs[k];
  const prev = letter(a.c, a.run, writer), blank = letter(' ', a.run, writer), next = letter(' ', b.run, writer);
  if (!prev || !blank || !next) return null;
  const small = blank.em * a.run.sizePt, body = next.em * b.run.sizePt;
  const change = spaceGrowth(row, barAt, b.run, body), growth = change ?? 0;
  // Earlier Word shares equally, modern Word by width up to half a
  // blank (word-layout.mjs). Two spaces can also straddle the change.
  const scaled = growth - Math.min(growth, body / 2) * (1 - small / body);
  // null means ambiguous or possibly a tab. Only an unexplained
  // distance (undefined) warrants checking the actual device advances.
  const decide = (advance, full, reduced) => {
    const gap = b.x - a.x - advance, fits = w => Math.abs(gap - w) <= 2 * EIGHTH;
    if (gap >= 3 * Math.min(full, ...reduced) - 2 * EIGHTH) return null;
    const one = reduced.some(fits), two = reduced.some(w => fits(w * 2) || fits(w + full));
    if (one || fits(full)) {
      if (two || fits(full * 2)) return null;
      return { n: 1, body: !one, measured: change != null };
    }
    if (two || fits(full * 2)) return { n: 2, body: !two, measured: change != null };
    return undefined;
  };
  const design = decide(prev.em * a.run.sizePt, body + growth, [small + growth, small + scaled]);
  if (design !== undefined || change == null || prev.estimated || blank.estimated || next.estimated) return design;
  // In a short stretch the printer can round each blank separately
  // before any cumulative correction. Use only measured advances.
  const { unitPt, scale } = gridOf(WRITERS[writer].dpi);
  const wide = (g, add) => (g.b + Math.round(add * scale / unitPt)) * unitPt;
  return decide(prev.b * unitPt, wide(next, growth), [wide(blank, growth), wide(blank, scaled)]);
}

// Neither a bar nor a change of type size is a ruler for the other
// spaces. Count those first, then the mixed gaps, before a stretched
// double can be mistaken for a tab and cut away the rest of the line.
export function recountBar(row, at, writer) {
  const profile = WRITERS[writer];
  if (!profile.dpi || profile.pdf !== 'word' || row.tabAt != null || row.bars?.length > 1 || /\t|\.{3}/.test(row.text)) return recount(row);
  const mixed = [];
  for (let k = 1; k < row.glyphs.length; k++) {
    if (k !== at && returnsToBody(row, k) && !LABEL.test(row.text.slice(row.glyphs[0].i, row.glyphs[k - 1].i + 1))) mixed.push(k);
  }
  if (!mixed.length) return recount(row);
  const base = countBlanks(row, new Set([at, ...mixed])), change = new Map();
  for (const k of mixed) {
    const blanks = openBlanks(base, k, at, writer);
    if (!blanks?.measured) return recount(row);
    const n = base.glyphs[k].i - base.glyphs[k - 1].i - 1;
    if (n !== blanks.n) change.set(k, blanks.n - n);
  }
  return change.size ? respaced(base, change) : base;
}

// The glyphs of text[from, to) as a writer has them, or null when a letter's
// width is not known. The last one's need not be: a list mark may be of a
// face nobody measured.
export function lettersOf(row, from, to, writer, { ahead = false, cuts = null, apart = false, barAt = null } = {}) {
  const out = [], runs = runsOf(row, from, to, ahead);
  // Open blanks after small capitals can already be back at
  // body size. Decide once from the two visible pens, before testing any
  // text. Keep the old run if either size could account for the gap.
  if (barAt != null) for (let k = 1; k < row.glyphs.length; k++) {
    const a = row.glyphs[k - 1], b = row.glyphs[k];
    if (a.i < from || b.i >= to || k === barAt || !returnsToBody(row, k)) continue;
    const blanks = openBlanks(row, k, barAt, writer);
    if (blanks?.body && (blanks.measured || blanks.n === 1) && b.i === a.i + 1 + blanks.n) runs.fill(b.run, a.i + 1 - from, b.i - from);
  }
  for (const [k, run] of runs.entries()) {
    const c = row.text[from + k], g = letter(c, run, writer) ?? (from + k === to - 1 ? mark(c, run, writer) : null);
    if (!g || g.b <= 0) return null;
    out.push({ ...g, at: from + k });
  }
  const set = apart ? out : joinLetters(out, writer);
  countRuns(set);
  if (cuts) for (const g of set) { g.count = 1; g.block = cuts.has(g.at); }   // the paragraph has counted them
  return set;
}

// The fewest extra piece starts that put every seen letter on its pen, as a
// list of glyph indices, or null. seen[i]: the pen of glyph i, undefined
// for a blank. u: the device unit the stretch starts at.
export function findEdits(glyphs, units, seen, u, dpi, most = 2, slack = EIGHTH) {
  const project = projectOf({ dpi, pdf: 'word' }), n = glyphs.length, at = [0];
  for (const s of units) at.push(at.at(-1) + s);
  const reach = (i, pens) => {
    let good = 0;
    while (good < pens.length && (seen[i + good] === undefined || Math.abs(pens[good] - seen[i + good]) <= slack)) good++;
    return i + good;
  };
  // A natural piece boundary costs no edit. It may be found after an
  // edited route to the same position was queued for the next layer.
  const cost = new Map([[0, 0]]);
  for (let layer = [[0, []]], used = 0; used <= most && layer.length; used++) {
    const next = [];
    for (let q = 0; q < layer.length; q++) {
      const [i, edits] = layer[q];
      if (cost.get(i) < used) continue;
      let to = i + 1;
      while (to < n && !startsPiece(glyphs, to, i)) to++;
      const prefix = {}, x = project(u + at[i]);
      const good = reach(i, piecePens(glyphs.slice(i, to), units.slice(i, to), x, dpi, prefix));
      if (good === to) {
        if (to === n) return edits;
        if ((cost.get(to) ?? Infinity) > used) { cost.set(to, used); layer.push([to, edits]); }
      }
      if (used === most || good === i) continue;
      // A short prefix can be letter-spaced even when the full piece
      // isn't. All these shorter cuts share a single set of pens.
      let end = i, short = i;
      if (prefix.count) {
        for (let count = 0; count < prefix.count; count++) {
          end++;
          while (end < to && glyphs[end].part) end++;
        }
        short = reach(i, piecePens(glyphs.slice(i, end), units.slice(i, end), x, dpi));
      }
      for (let k = i + 1; k <= Math.min(Math.max(good, short), to - 1); k++) {
        const last = k <= end ? short : good;
        if (k > last || cost.has(k) || glyphs[k].part) continue;
        cost.set(k, used + 1);
        next.push([k, [...edits, k]]);
      }
    }
    layer = next;
  }
  return null;
}

// A printed file has no pieces that could start anew: a line holds from this
// unit, or it does not. Distiller leaves the spacing of the line before in
// force where this one's differs by a single step, and which that was a line
// alone does not say, so a step to either side is tried too.
export function printedHolds(glyphs, units, seen, u, profile, slack = EIGHTH) {
  const holds = state => { const pens = printedPens(glyphs, units, u, profile, state); return !seen.some((x, i) => x !== undefined && Math.abs(pens[i] - x) > slack); };
  const state = {};
  if (holds(state)) return true;
  return profile.pdf === 'distiller' && !!state.first && [-.1, .1].some(step => holds({ previous: { tc: state.first.tc + step, tw: 0, n: 2 } }));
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
    for (let k = lo; k < hi; k++) if (k === settled[e] || (!glyphs[k].part && holds(settled.with(e, k)))) fits.push(k);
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
    // (of a ligature the page shows where it starts)
    for (const g of row.glyphs) if (g.i >= from && g.i < to && !glyphs[g.i - from].part) seen[g.i - from] = g.x;
    texts.push({ from, to, lead: 0, trail: 0, glyphs, seen, letters: seen.filter(x => x !== undefined).length, blank: blankOf(glyphs.at(-1).run) });
  }
  const put = (t, side) => {
    const blank = side === 'lead' ? blankOf(t.glyphs[0].run) : t.blank;
    if (!blank) return false;                             // a mark can be known without its font's space
    if (side === 'lead') { t.glyphs = [{ ...blank, opens: true }, ...t.glyphs]; t.seen = [, ...t.seen]; } else t.glyphs = [...t.glyphs, blank];
    t[side] = 1;
    return true;
  };
  for (const [k, t] of texts.entries()) {
    const first = row.text[t.from], last = row.text[t.to - 1], next = texts[k + 1];
    if (!k && opens && blankAfter(first) && !put(t, 'lead')) return null;
    if (!next) { if (closes && blankBefore(last) && !put(t, 'trail')) return null; continue; }
    const g = t.glyphs.at(-1), size = g.run.sizePt, width = c => designWidth(c, g.run) * size;
    const room = next.seen[0] - t.seen.at(-1) - g.em * size, blanks = [blankBefore(last), blankAfter(row.text[next.from])];
    if (room - blanks.filter(Boolean).length * width(' ') <= 2) continue;
    if (blanks[0] && !put(t, 'trail')) return null;
    if (blanks[1] && !put(next, 'lead')) return null;
  }
  return texts;
}

// Put one part on the page: the unit it starts at and its seams, or null.
// A pen shown to a quarter pixel may be two printer units. Fewest seams
// first, then the start a hand would set, then the one nearer the letters.
function place(t, units, profile, { starts = null, most = 2, slack = EIGHTH } = {}) {
  const { dpi } = profile, unit = 72 / dpi, project = projectOf(profile), x = t.seen[t.lead], before = t.lead ? units[0] : 0;
  let best = null;
  if (units.some((v, i) => !(v > 0) && !t.glyphs[i].part)) return null;   // squeezed to nothing: no printer did that
  for (let u = Math.round(x / unit) - 2; u <= Math.round(x / unit) + 2; u++) {
    if (Math.abs(project(u) - x) > slack || (starts && !starts.includes(u))) continue;
    const edits = profile.pdf === 'word' ? findEdits(t.glyphs, units, t.seen, u - before, dpi, best ? best.edits.length : most, slack)
      : printedHolds(t.glyphs, units, t.seen, u - before, profile, slack) ? [] : null;
    if (!edits) continue;
    // letters only: the blanks beside bars are the bars' business
    const end = units.length - t.trail, own = units.slice(t.lead, end);
    const at = { from: t.from, to: t.to, letters: t.letters, u, x: u * unit, units: own, glyphs: t.glyphs.slice(t.lead, end), seen: t.seen.slice(t.lead),
      edits: edits.map(e => e - t.lead).filter(e => e > 0), exact: true, length: own.reduce((s, v) => s + v, 0) * unit,
      begins: u - before, ends: u - before + units.reduce((s, v) => s + v, 0) };
    if (!best || edits.length < best.edits.length || likelyStep(at.x, dpi) > likelyStep(best.x, dpi) || (likelyStep(at.x, dpi) === likelyStep(best.x, dpi) && drift(at, profile) < drift(best, profile))) best = at;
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
function partsWith(row, parts, writer, { end = null, starts = null, most = 2, mode = null, cuts = null, broken = 1, opens = false, closes = false, slack = EIGHTH, margin = 0 }, ahead) {
  const texts = textsOf(row, parts, writer, { ahead, cuts, opens, closes });
  if (!texts) return null;
  const profile = WRITERS[writer], { dpi } = profile;
  mode ??= profile.mode;
  if (!dpi) return texts.map(t => exactStretch(t.glyphs.slice(t.lead, t.glyphs.length - t.trail), t.seen.slice(t.lead), t.letters, { from: t.from, to: t.to, justified: end != null }));
  const unit = 72 / dpi, whole = texts.flatMap((t, k) => t.glyphs.map((g, i) => (i === t.glyphs.length - 1 && (texts[k + 1] || closes) ? { ...g, even: true } : g)));
  const split = units => { let at = 0; return texts.map(t => units.slice(at, at += t.glyphs.length)); };
  // bars between two parts take what is left, in whole units; frac: what each is wider
  const bars = (placed, frac, fresh) => placed.map((s, k) => (k ? { ...s, bar: { size: Math.max(0, s.begins - placed[k - 1].ends + frac) * unit, lead: texts[k].lead, trail: texts[k - 1].trail, ...(fresh ? { fresh } : {}) } } : s));
  if (end != null) return justifiedParts(texts, whole, split, bars, { end, unit, profile, mode, starts, most, broken, opens, closes, slack, margin }) ?? texts.map(unread);
  const laid = split(layoutUnits(whole, gridOf(dpi)).s), placed = texts.map((t, k) => place(t, laid[k], profile, { starts: k ? null : starts, most, slack }));
  if (texts.length === 1) return [placed[0] ?? unread(texts[0])];
  if (placed.every(Boolean)) return bars(placed, .25, false);
  const fresh = texts.map((t, k) => place(t, layoutUnits(t.glyphs, gridOf(dpi)).s, profile, { starts: k ? null : starts, most, slack }));
  return fresh.every(Boolean) ? bars(fresh, .25, true) : fresh.map((s, k) => s ?? unread(texts[k]));
}

// A justified line: every blank is stretched alike, and what the bars take
// is not known to better than the ink. Try the room they may take around
// what the blanks between the words say.
function justifiedParts(texts, whole, split, bars, { end, unit, profile, mode, starts, most, broken, opens, closes, slack, margin }) {
  const { dpi } = profile, x = texts[0].seen[texts[0].lead], shown = closes ? whole.length : lastShown(whole);
  if (!whole.slice(0, shown).some(g => g.c === ' ')) return null;
  // the blanks the line was broken at still count, and may move the last letters
  const tail = !closes && !(/[-\u2013\u2014]/.test(whole.at(-1).c) && whole.at(-2)?.c !== ' ') ? [...whole, ...Array(broken).fill({ ...whole.at(-1), ...texts.at(-1).blank })] : whole;
  const near = [-2, -1, 0, 1, 2].map(d => Math.round(x / unit) + d);
  // A printed line holds from its neighbour's unit nearly as often, a unit
  // more in its blanks: the start a hand would set first, then the nearest.
  if (profile.pdf !== 'word') near.sort((a, b) => likelyStep(b * unit, dpi) - likelyStep(a * unit, dpi) || Math.abs(a * unit - x) - Math.abs(b * unit - x));
  for (const u of near) {
    if (Math.abs(projectOf(profile)(u) - x) > slack || (starts && !starts.includes(u))) continue;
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
          // Word measures the column from where the line starts, to a twip,
          // and two or three twips come to one unit
          const tried = new Set();
          for (const from of texts[0].lead ? [u * unit] : twipsOf(u, dpi, margin)) {
            const units = lay((end - from) / unit + w - frac), key = units?.join();
            if (!units || tried.has(key)) continue;
            tried.add(key);
            const s = (!texts[0].lead || units[0] === w) && place(texts[0], units, profile, { starts: [u], most, slack });
            if (s) return [opens ? { ...s, frac, blank: w } : s];
          }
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
      for (const [k, t] of texts.entries()) { const s = place(t, parts[k], profile, { starts: k ? null : [u], most: 0, slack }); if (!s) break; placed.push(s); }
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

// Where a writer puts the letters of a stretch that came back.
export const pensOf = ({ glyphs, units, u, edits }, profile) => profile.pdf === 'word'
  ? stretchPens(glyphs.map((g, i) => (edits.includes(i) ? { ...g, block: true } : g)), units, u, profile.dpi, projectOf(profile))
  : printedPens(glyphs, units, u, profile);

// ── what a bar hides ──

// Could this text stand under a bar? The line is laid again with it, and the
// text can stand there if that leaves every letter beside the bar where it was
// seen. A width alone says far less: a printer grid moves letters by up to a
// unit and a half, Distiller spaces a stretch by what is in it, a filled line
// shares its room over the hidden blanks too.
//
// A bar with letters on one side only has a second point all the same where
// the paragraph has one: a bar that opens its line starts where the paragraph's
// lines start, and in a filled line a bar that closes it ends at the
// paragraph's edge. What the text leaves of the line is shared by all blanks,
// so the visible ones say how wide the hidden text is. In a line that is not
// filled nothing says where the text ended, and there is nothing to ask.
//
// Whether the writer's rule holds for this line at all, and whether the line
// is a filled one, is asked first: is there room for a text that leaves the
// letters beside the bar where they are? That is calculated from the three
// numbers a text leaves its line (hasRoom, word-gap.mjs); no text is made up for it.
// The texts themselves never prove the line: in a long list one fits by chance,
// and a line laid on its word would say so of no other. So what is said of a text does not depend on which others are asked.
//
//   row     a line with one bar, everything else of it read
//   at      the first glyph behind the bar, an index into row.glyphs. 0, no
//           letters before the bar: start says where the line starts (points).
//           row.glyphs.length, none behind it: the line is filled up to edge.
//   texts   what may stand between those letters, blanks and all
//   run     the face the hidden text is set in
//   edge    the right edge of the paragraph
//   broken  how many blanks the line was broken at
//   counted [{ at, from }], where the line stands in Word's count of letters
//           (countRuns): every place there may be, none where nobody knows
//   black   [from, to], the bar itself. The hidden text lies under it, so a
//           letter beside it is a place to measure from only if there is no more
//           between them than the blanks the texts come with: else something
//           else stands there, a tab most likely, and nothing says how wide the
//           text is. How wide a blank is here the line's visible ones say
//   justified  the paragraph may fill this line, up to an edge nobody may know.
//           If it shows no blank, nothing tells a wide one from a tab
//   seams   the document was edited: Word starts a new piece of text where somebody
//           did, and with it the pen goes back to the grid. So many such seams may
//           stand in the line (findEdits, as in an open one), under the black too,
//           where nobody sees them: what they move is not the text's fault. 0 for a
//           document that shows none: there a seam is only a way to make a text fit
//   edited  its open lines need several each: two may also stand in the line while
//           it is asked whether it has room
//   tab     the start is a measured pen (a tab stop other lines show), not a margin
//   -> { slack, offs, filled }, points: per text the letter standing furthest
//      off, + where the text is too wide, - where it is too narrow; null for a
//      text the face lacks or whose blanks cannot span the visible gaps.
//      It fits up to the slack. filled: the
//      line's blanks are stretched, null where either would do. { why: 'tab', side }:
//      which letters cannot anchor the text ('left', 'right' or 'both'). null: not a line this
//      can be asked of.
//
// Tried on open lines of 57 documents with one or two known words hidden,
// against names from public statistics (recto-eval, probes/word/PRINTED.md),
// with .05 px of room. Inside a line 1,121 of 1,616 pass the check, the hidden
// words fit on 98.2 % of them, and .94 % of names do; at the end of a filled
// line 378 of 439, 99.7 % and 1.04 %; at a line's start 483 of 601, 99.2 % and
// .92 %. Lines that are not filled, asked all the same: 75 of 355 pass, and the
// hidden words fit on 45 % of those. So the paragraph has to say it first.
const SURE = .02 * .75;                                   // room beyond a clean letter's for the letters beside the bar, points: the page is read no better
// Without a grid the lines of one document start up to this far from where
// most of them do, points: the converters write them so.
export const SPREAD = .045;
// How far a black may stay behind what it covers, points: the detector's pixel, and a rim.
export const COVERS = 1.5;
// How often a hidden text has which letters: small ones about in this proportion,
// and to 160 of them 23 capitals and 4 stops.
const EVERYDAY = 'eeeeetttaaaooiiinnnssshhrrddlluucmfwypgb', LETTERS = [[EVERYDAY.repeat(4), 1], ['ABCDEFGHIJKLMNOPRSTUVWY', 1], [".,-'", 1]];
// How often it has no blank inside, one, two; how many letters more or fewer
// than its width says; how wide a letter is on average, ems.
const BLANKS = [.4, .4, .2], COUNTS = [[0, .2], [-1, .17], [1, .17], [2, .12], [-2, .12], [3, .07], [-3, .07], [4, .04], [-4, .04]], LETTER = .45;
// The least room for a text at which its line is one to measure by, points: with less,
// one text in some thousands has the width the letters ask for. Distiller's spacing jumps
// with a single unit, so some roundings hold by luck in any line, and at a line's end only
// the letters on one side say no: there it takes more (chosen on a third of 955 filled
// lines, by how many hold whose edge is wrong; the other two thirds agree).
const ROOM = .0003, LUCK = { inside: .003, end: .008 };
// The units a text of so many letters, `ideal` wide, may have on the grid, and how
// likely each is: every letter is rounded by up to half a unit.
function roundings(ideal, letters) {
  const list = [];
  for (let v = Math.ceil(ideal - 3); v <= ideal + 3; v++) list.push([v, Math.exp(-((v - ideal) ** 2) / (.18 * letters + .2))]);
  const all = sumOf(list.map(([, f]) => f));
  return list.map(([v, f]) => [v, f / all]).filter(([, f]) => f >= .02).sort((p, q) => q[1] - p[1]);
}
// The reader places a letter to a quarter of a pixel, so it is up to an eighth
// off. About one letter in a hundred goes to the step next to its own and stands
// up to .04 pt further off: one of those says nothing against a text. A text of
// the wrong width moves every letter behind the bar. So a few letters may, on
// either side of it: one, and one more for every twelve or so.
const NEXT_STEP = .0375, astray = letters => 1 + Math.floor(.08 * letters);
export function tryTexts(row, at, texts, writer, { run, edge = null, start = null, tab = false, seams = 0, edited = false, margin = 0, mode = null, slack = EIGHTH, broken = 1, counted = [], black = null, justified = false }) {
  const profile = WRITERS[writer], { dpi } = profile, left = row.glyphs.slice(0, at), right = row.glyphs.slice(at), unit = dpi ? 72 / dpi : 0;
  if (!(left.length || right.length) || (!left.length && start == null) || (!right.length && edge == null) || row.whole === false) return null;
  const side = list => {
    if (!list.length) return { glyphs: [], seen: [] };
    const from = list[0].i, glyphs = lettersOf(row, from, list.at(-1).i + 1, writer, { apart: true, barAt: dpi && profile.pdf === 'word' ? at : null }), seen = [];
    for (const g of list) seen[g.i - from] = g.x;
    return glyphs && { glyphs, seen };
  };
  const a = side(left), b = side(right), blank = letter(' ', run, writer), known = new Map();
  if (!a || !b || !blank) return null;
  const of = c => { if (!known.has(c)) { const g = letter(c, run, writer); known.set(c, g && !(g.b <= 0) ? { ...g, at: null, count: 1 } : null); } return known.get(c); };
  // letters side by side are kerned with the hidden ones too, though none over a
  // blank: with every text only the words next to it are joined anew
  const kerned = !!(run.kern || run.ligature), join = list => (kerned ? joinLetters(list, writer) : list), set = [a, b].map(({ glyphs, seen }) => ({ glyphs: join(glyphs), seen }));
  const upTo = kerned ? Math.max(0, a.glyphs.findLastIndex(g => g.c === ' ')) : a.glyphs.length, onFrom = kerned ? b.glyphs.findIndex(g => g.c === ' ') : 0;
  const whole = own => {
    if (!kerned) return [...a.glyphs, ...own, ...b.glyphs];
    const beside = join([...a.glyphs.slice(upTo), ...own, ...(onFrom < 0 ? b.glyphs : b.glyphs.slice(0, onFrom + 1))]);
    return [...set[0].glyphs.slice(0, upTo), ...(onFrom < 0 ? beside : [...beside.slice(0, -1), ...set[1].glyphs.slice(onFrom)])];
  };
  // own: the width of a text under the bar, with what it does to the letters on either side
  const ownWide = (own, wide) => { if (!kerned) return sumOf(own.map(wide)); const p = a.glyphs.at(-1), n = b.glyphs[0], all = [...(p ? [p] : []), ...own, ...(n ? [n] : [])]; return sumOf(join(all).map(wide)) - (p ? wide(p) : 0) - (n ? wide(n) : 0); };
  const size = g => g.em * g.run.sizePt, project = dpi && projectOf(profile), grid = dpi && { ...gridOf(dpi), mode: mode ?? profile.mode };
  const last = a.glyphs.at(-1), final = b.glyphs.at(-1), begins = last ? a.seen.at(-1) + size(last) : start, room = (final ? b.seen[0] : edge) - begins, from = left.length ? a.seen[0] : start;
  // A shared tab supplies a measured pen, just as a visible letter does.
  const measured = left.length || tab;
  const units = !dpi ? [] : !measured ? [placeUnits(dpi, margin, start - margin)] : [0, -1, 1, -2, 2, -3, 3].map(d => Math.round(from / unit) + d).filter(u => Math.abs(project(u) - from) <= slack);
  if ((dpi && !units.length) || !(room > 0)) return null;
  // (a filled line's column is measured from where it starts, not from the unit it stands on)
  const exact = new Map(units.map(u => [u, measured ? twipsOf(u, dpi, margin)[0] : start]));
  // (loose: the letters behind the bar are held to one another only, not to their place)
  const strays = dpi && profile.pdf === 'word';
  const furthest = (pens, seen, loose = false) => {
    let off = 0, lo = Infinity, hi = -Infinity;
    for (let i = 0; i < pens.length; i++) {
      if (seen[i] === undefined) continue;
      const d = pens[i] - seen[i];
      if (loose && i >= a.glyphs.length) { lo = Math.min(lo, d); hi = Math.max(hi, d); } else if (Math.abs(d) > Math.abs(off)) off = d;
    }
    if (hi - lo > 2 * Math.abs(off)) return (hi - lo) / 2;
    if (!strays || loose || Math.abs(off) <= slack || Math.abs(off) > slack + NEXT_STEP) return off;
    // (then the furthest of the others is what the text is off)
    let within = 0; const n = [0, 0], out = [0, 0];
    for (let i = 0; i < pens.length; i++) {
      if (seen[i] === undefined) continue;
      const d = pens[i] - seen[i], k = i < a.glyphs.length ? 0 : 1;
      n[k]++;
      if (Math.abs(d) > slack) out[k]++; else if (Math.abs(d) > Math.abs(within)) within = d;
    }
    return out.every((o, k) => o <= astray(n[k])) ? within : off;
  };
  const worst = (glyphs, seen, s, u, state, loose) => furthest(profile.pdf === 'word' ? stretchPens(glyphs, s, u, dpi, project) : printedPens(glyphs, s, u, profile, state), seen, loose);
  // Word cuts its text by the count of letters, the hidden ones included: does
  // it, somewhere in a line this long?
  const cuts = (n, { at, from }) => { for (let k = 1; k < n; k++) if ((at + k) % 512 === 0 || (at + k - from) % 256 === 0) return true; return false; };
  // the line with these glyphs in the gap, from the start that suits it best;
  // null where it cannot be laid
  const lay = (own, { filled, cut }, loose = false, breaks = seams) => {
    let glyphs = whole(own);
    if (cut && cuts(glyphs.length, cut)) glyphs = countRuns(glyphs.map(g => ({ ...g })), mode ?? profile.mode, cut);
    const seen = [...a.seen];
    b.seen.forEach((x, i) => { seen[a.glyphs.length + own.length + i] = x; });
    if (kerned) glyphs.forEach((g, i) => { if (g.part) seen[i] = undefined; });
    if (!dpi) return layPlain(glyphs, seen, filled);
    const retry = breaks && profile.pdf === 'word' ? [] : null;
    let best = null;
    for (const u of units) {
      let s;
      try { s = filled ? justifyUnits([...glyphs, ...Array(broken).fill(blank)], (edge - exact.get(u)) / unit, { ...grid, end: glyphs.length }).s.slice(0, glyphs.length) : layoutUnits(glyphs, grid).s; } catch { continue; }
      if (s.length < glyphs.length) s.push(glyphs.at(-1).b);
      if (s.some((v, i) => !(v > 0) && !glyphs[i].part)) continue;
      const state = {}, tries = [worst(glyphs, seen, s, u, state, loose)];
      // (a single step moves the last of 63 letters by .08 pt: a line made to ask has to be that close)
      if (profile.pdf === 'distiller' && state.first && Math.abs(tries[0]) > slack && !(own.unknown && Math.abs(tries[0]) > limit + .1)) for (const step of [-.1, .1]) tries.push(worst(glyphs, seen, s, u, { previous: { tc: state.first.tc + step, tw: 0, n: 2 } }, loose));
      // (one seam first, wherever it does best: findEdits below takes only what is within the slack
      // to the last letter, and the page's own rounding may leave the right text a hair over it.
      // Whether the line is one to ask is asked without)
      if (seams && final && !own.unknown && profile.pdf === 'word' && Math.abs(tries[0]) > slack && Math.abs(tries[0]) < slack + .75) for (let k = 1; k <= a.glyphs.length + own.length; k++) {
        if (glyphs[k].part) continue;
        tries.push(worst(glyphs.with(k, { ...glyphs[k], block: true }), seen, s, u, {}));
        if (Math.abs(tries.at(-1)) <= slack) break;
      }
      for (const t of tries) if (best == null || Math.abs(t) < Math.abs(best)) best = t;
      if (Math.abs(best) <= slack) return best;
      retry?.push({ u, units: s });
    }
    // Word can restart a PDF piece inside a run. After a failed continuous
    // layout, retry the same printer advances with the open row's rule.
    if (retry) for (const { u, units } of retry) {
      for (const s of own.unknown ? [slack] : [slack, slack + NEXT_STEP]) {
        const edits = findEdits(glyphs, units, seen, u, dpi, breaks, s), at = edits && furthest(pensOf({ glyphs, units, u, edits }, profile), seen);
        if (edits && Math.abs(at) <= slack) return at;
      }
    }
    return best;
  };
  // without a grid the line may start anywhere the page shows its first letter
  const layPlain = (glyphs, seen, filled) => {
    const off = x => furthest(plainPens(glyphs, x, filled ? edge : null), seen);
    let lo = from - (left.length ? slack : SPREAD), hi = from + (left.length ? slack : SPREAD);
    for (let k = 0; k < 24; k++) { const p = lo + (hi - lo) / 3, q = hi - (hi - lo) / 3; if (Math.abs(off(p)) < Math.abs(off(q))) hi = q; else lo = p; }
    return off((lo + hi) / 2);
  };
  // (measured against the letters as they are set: kerned, a line is some points
  // narrower than its letters)
  const more = set.flatMap(({ glyphs, seen }) => glyphs.flatMap((g, i) => (g.c === ' ' && seen[i - 1] != null && seen[i + 1] != null && !glyphs[i - 1].part ? [seen[i + 1] - seen[i - 1] - size(glyphs[i - 1]) - size(g)] : []))).sort((p, q) => p - q);
  // what every blank of a filled line is wider. Beside a bar that closes the
  // line that decides how wide the gap is: all of the line's blanks together
  // say it best
  const inner = a.glyphs.filter(g => g.c === ' ').length, end = set[0].glyphs.findLastIndex(g => !g.part), wider = !final && inner ? (a.seen[end] - a.seen[0] - sumOf(set[0].glyphs.slice(0, end).map(size))) / inner : more[more.length >> 1] ?? 0;
  const share = filled => (filled ? wider : 0), stretched = filled => g => size(g) + (g.c === ' ' ? share(filled) : 0);
  const limit = slack + SURE;
  const holds = way => (dpi ? hasRoom(way) : plainHolds({ before: set[0], after: set[1], starts: [from - (left.length ? slack : SPREAD), from + (left.length ? slack : SPREAD)], edge: way.filled ? edge : null, limit, wide: plainWidth }));
  // Is there room for a text on the grid? It leaves its line its width, how it is
  // rounded and how many letters it has (word-gap.mjs). Go through them in even steps from
  // the gap's own width on, lay the line with each, and add up the widths with which
  // every letter in sight stands where it was seen: each counts for as much as rows of
  // letters have it. At a line's end nothing stands behind that a rounding could move, but
  // Distiller spaces the letters before the bar by the hidden ones too. A letter .09 pt off
  // where .1 is the most leaves a hundredth of a point: the steps have to be finer than that.
  // (Distiller asks for more room, and a line takes long: there they are not)
  const hasRoom = way => {
    const like = of('n'), em = run.sizePt, space = stretched(way.filled)(blank), sides = (left.length ? 1 : 0) + (final ? 1 : 0), distilled = profile.pdf === 'distiller', moves = final || distilled, least = distilled ? (final ? LUCK.inside : LUCK.end) : ROOM, step = distilled ? .02 : .005;
    if (!like) return false;
    const often = widthsOf(LETTERS.flatMap(([set, f]) => [...set].flatMap(c => (of(c) ? [[of(c).em, f]] : []))), [run.family, !!run.bold, !!run.italic, writer].join('|'));
    const share = w => often((w - step / 2) / em, (w + step / 2) / em) * em;
    let near = [];
    for (let k = 0; k * step <= (final ? .5 : .7); k++) for (const sign of k ? [1, -1] : [1]) for (const [inner, part] of way.filled ? BLANKS.entries() : [[0, 1]]) {
      // (in a line that is not filled a blank more in the text is only so much more width)
      const wide = room + sign * k * step - (sides + inner) * space, worth = wide < .15 * em ? 0 : way.filled ? part * share(wide) : sumOf(BLANKS.map((part, j) => part * share(wide - j * space)));
      if (worth >= least / 4) near.push({ wide, inner, worth, usual: Math.max(1, Math.round(wide / (LETTER * em))), ideal: wide / unit, off: Infinity });
    }
    const laid = ({ ideal, inner }, count, whole, loose = false, breaks = 0) => {
      const own = count > 0 && unknown(count, ideal, whole, like);
      if (!own) return Infinity;
      for (let j = inner; j > 0; j--) own.splice(Math.round(count * j / (inner + 1)), 0, blank);
      return Math.abs(lay(Object.assign([...(left.length ? [blank] : []), ...own, ...(final ? [blank] : [])], { unknown: true }), way, loose, breaks) ?? Infinity);
    };
    const retry = edited && seams && last && final && profile.pdf === 'word' && row.glyphs.length >= 12 ? [] : null;
    let sum = 0, open = 1;                                          // open: how much of the counts is still to come
    for (const [more, f] of moves ? COUNTS : [[0, 1]]) {
      if (sum + open * sumOf(near.map(w => w.worth)) < least) break;
      open -= f;
      for (const w of near) {
        // (how it is rounded moves what stands behind it by some units, all of it alike)
        if (!more && laid(w, w.usual, Math.round(w.ideal), true) > limit + 1.5 * unit) continue;
        w.wholes ??= moves ? roundings(w.ideal, w.usual) : [[Math.round(w.ideal), 1]];
        for (const [whole, g] of w.wholes) {
          const count = w.usual + more, off = laid(w, count, whole), weight = w.worth * f * g;
          w.off = Math.min(w.off, off);
          if (off <= limit) sum += weight;
          else if (retry && off <= limit + 3 * unit) retry.push({ w, count, whole, off, weight });
        }
        if (sum >= least) return true;
      }
      // (a letter more or less moves a step of the grid, and where the layouts meet: two units)
      near = near.filter(w => w.off <= limit + 2 * unit);
    }
    // A restart in the visible text can defeat every continuous layout.
    // Recheck a bounded set of the likeliest synthetic widths. Each rounding
    // counts only once. No proposed text participates in this check.
    if (retry) for (const { w, count, whole, weight } of retry.sort((a, b) => b.weight - a.weight || a.off - b.off).slice(0, 64)) {
      if (laid(w, count, whole, false, Math.min(2, seams)) <= slack) sum += weight;
      if (sum >= least) return true;
    }
    return false;
  };
  const reaches = final && edge != null && Math.abs(right.at(-1).x + size(final) - edge) < 1.2;
  // a line whose blanks are as the font has them is not filled, whatever its
  // paragraph says: the grid alone moves a line's end by less than half a point
  const filling = inner && Math.abs(wider * inner) > (dpi ? .5 : .25);
  const blanksOf = re => texts.reduce((n, t) => Math.max(n, re.exec(t)[0].length), 0);
  const leftGap = black && last ? black[0] - begins - COVERS : 0, rightGap = black && final ? b.seen[0] - black[1] - COVERS : 0;
  const lead = leftGap > 0 ? blanksOf(/^ */) : 0, trail = rightGap > 0 ? blanksOf(/ *$/) : 0;
  const beside = (filled, before, after) => leftGap <= before * stretched(filled)(blank) && rightGap <= after * stretched(filled)(blank);
  const layouts = !final ? (filling ? [true] : []) : [...(reaches && [...a.glyphs, ...b.glyphs].some(g => g.c === ' ') ? [true] : []), false];
  const how = layouts.filter(filled => beside(filled, lead, trail));
  if (!how.length) {
    // (the line may be filled up to an edge nobody knows yet: what its own blanks
    // are wide is no tab)
    if (!more.length && (justified || layouts.includes(true))) return null;
    const space = size(blank) + Math.max(0, wider, more[more.length >> 1] ?? 0), l = leftGap > lead * space, r = rightGap > trail * space;
    if (l || r) return { why: 'tab', side: l && r ? 'both' : l ? 'left' : 'right' };
    return null;
  }
  // (first with the cuts each count there may be says, null: none, and only if no count holds without)
  // (longest: the letters there is room for)
  const longest = a.glyphs.length + b.glyphs.length + Math.ceil(room / (.22 * run.sizePt)), kinds = profile.pdf === 'word' && (mode ?? profile.mode) >= 15 ? [...new Set(counted.map(c => (cuts(longest, c) ? c : null)))] : [];
  let ways = kinds.flatMap(cut => how.map(filled => ({ filled, cut })).filter(holds));
  if (!ways.length && !kinds.includes(null)) ways = how.map(filled => ({ filled, cut: null })).filter(holds);
  if (!ways.length) return null;
  const off = text => {
    // The maxima above only bound the layouts worth testing. A reading
    // must span both gaps with its own spaces, even in a batch.
    const before = leftGap > 0 ? /^ */.exec(text)[0].length : 0;
    const after = rightGap > 0 ? / *$/.exec(text)[0].length : 0;
    const own = [...text].map(of);
    if (own.some(g => !g)) return null;
    const blanks = own.filter(g => g.c === ' ').length;
    let best = null;
    for (const way of ways) {
      if ((before < lead || after < trail) && !beside(way.filled, before, after)) continue;
      const { filled } = way, wide = ownWide(own, stretched(filled)) - room;
      // further off than any grid moves a letter: nothing to lay
      const far = Math.abs(wide) > 3 * unit + .3 + (filled ? .15 * blanks + .3 : 0), laid = far ? null : lay(own, way);
      // (a text too wide for the end of a line pushes the letters before it back)
      const one = laid != null ? (final ? laid : -laid) : (Math.sign(wide) || 1) * Math.max(Math.abs(wide), 2 * slack);
      if (best == null || Math.abs(one) < Math.abs(best)) best = one;
    }
    return best;
  };
  return { slack, offs: texts.map(off), filled: ways.some(w => w.filled !== ways[0].filled) ? null : ways[0].filled };
}

// How far the letters stand from where they were seen, on average.
function drift(at, profile) {
  const pens = pensOf(at, profile), { seen } = at;
  let off = 0, n = 0;
  seen.forEach((x, i) => { if (x !== undefined) { off += pens[i] - x; n++; } });
  return Math.abs(off / n);
}

// No grid: the stated width of a letter, and what it is kerned by.
const plainWidth = g => (g.w / 1000 + (g.kerned ?? 0)) * g.run.sizePt;

// No grid: where the letters of a line stand that starts at x, and, where end
// is given, is filled up to it.
export function plainPens(glyphs, x, end = null) {
  const own = glyphs.map(plainWidth), blanks = glyphs.filter(g => g.c === ' ').length;
  const share = end != null && blanks ? (end - x - sumOf(own)) / blanks : 0;
  let head = x;
  return own.map((w, i) => { if (!glyphs[i].part) head = x; x += w + (glyphs[i].c === ' ' ? share : 0); return head; });
}

// No grid: stated widths from a start that may lie anywhere, and on a
// justified line one share for every blank.
function exactStretch(glyphs, seen, letters, { from, to, justified }) {
  const place = [], count = [];
  for (let i = 0, x = 0, n = 0; i < glyphs.length; i++) {
    place.push(x);
    count.push(n);
    x += plainWidth(glyphs[i]);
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
      length: place.at(-1) + w.share * count.at(-1) + plainWidth(glyphs.at(-1)) };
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
  // a row of nothing but dots is no tab's leader
  return out.length ? out : [[row.glyphs[0].i, row.glyphs.at(-1).i + 1, null]];
}

// The whole row. Where a stretch does not come back in one, its widest gap
// may be a tab the reader counted as a blank or two: try it cut there.
// start: the printer unit the line starts at, when its paragraph says so.
// margin: the page's, points, once it is known: an indent counts from there.
// broken: the blanks a filled line was broken at.
export function explainRow(row, writer, { end = null, start = null, margin = 0, most = 2, mode = null, cuts = null, broken = 1, slack = EIGHTH } = {}) {
  const parts = stretchesOf(row), groups = [], stretches = [], bars = row.bars || [];
  for (const [from, to, after] of parts) if (after === 'bar') groups.at(-1).parts.push([from, to]); else groups.push({ after, parts: [[from, to]] });
  const opens = bars.some(([x0]) => x0 < row.glyphs[0].x), closes = bars.some(([, x1]) => x1 > row.glyphs.at(-1).x);
  for (const [n, group] of groups.entries()) {
    const last = n === groups.length - 1, options = { most, mode, cuts, broken, slack, margin, end: last ? end : null, opens: !n && opens, closes: last && closes,
      starts: !n && start != null && !opens && WRITERS[writer].dpi ? [start] : null };
    let found = explainParts(row, group.parts, writer, options);
    if (!found) return null;
    if (group.parts.length === 1 && !found[0].exact && !(last && end != null)) {
      const [[from, to]] = group.parts, inside = row.glyphs.filter(g => g.i >= from && g.i < to);
      let cut = null;
      for (let k = 1; k < inside.length; k++) {
        const a = inside[k - 1], b = inside[k];
        if (b.i === a.i + 1) continue;
        const own = designWidth(a.c, a.run), blank = designWidth(' ', a.run);
        if (own == null || blank == null) continue;       // no evidence for a tab in an unmeasured gap
        const extra = b.x - a.x - (own + (b.i - a.i - 1) * blank) * a.run.sizePt;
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

// ── where the page sits ──

// A page that was printed to a file may have gone through another program
// since, which moved it or drew it a hair larger. place: { scale, shift }, a
// letter the writer has at x is seen at shift + scale * x; slack: how much
// further than a clean page's its letters may stand off (points). settle takes
// rows to where the writer had them.
export const settle = (rows, place) => (!place ? rows : rows.map(r => ({ ...r, glyphs: r.glyphs.map(g => ({ ...g, x: (g.x - place.shift) / place.scale })),
  bars: (r.bars || []).map(b => b.map(x => (x - place.shift) / place.scale)) })));

// A place in twips, Word's own unit: the likeliest a hand would type, among
// those that come to the same printer unit, or without a grid to within the
// little that is not known.
// Rulers count in inches or in centimetres: a quarter and an eighth of an inch,
// half and a quarter of a centimetre (283.46 and 141.73 twips), a millimetre.
const CM = 1440 / 2.54;
export const STEPS = [360, CM / 2, 180, CM / 4, 72, CM / 10, 36, 20, 10, 5, 2, 1];
export const onStep = (twips, step) => Math.round(Math.round(twips / step) * step);
// from: where the ruler starts, points: people set an indent from the margin,
// and a first line's (inner) from the paragraph's own.
export const likelyTwips = (x, writer, slack = 0, from = 0, inner = 0) => likelyAt(x, WRITERS[writer].dpi, slack, from, inner);
function likelyAt(x, dpi, slack = 0, from = 0, inner = 0) {
  const u = dpi && Math.round(x * dpi / 72), ruler = from + inner;
  for (const step of STEPS) {
    const near = onStep((x - ruler) * 20, step);
    if (dpi ? placeUnits(dpi, from, inner, near / 20) === u : Math.abs(ruler + near / 20 - x) <= slack + 1e-6) return near;
  }
  return Math.round((x - ruler) * 20);
}
// The places a line may start at that come to this unit, the likeliest first,
// points. With an indent they reach up to a unit either way.
function twipsOf(u, dpi, margin = 0) {
  const m = Math.round(margin * 20), list = [], per = 1440 / dpi, first = m + likelyAt(u * 72 / dpi, dpi, 0, m / 20), on = t => placeUnits(dpi, m / 20, (t - m) / 20) === u;
  for (let t = Math.floor((u - 1) * per); t <= Math.ceil((u + 1) * per); t++) if (t !== first && on(t)) list.push(t / 20);
  return on(first) ? [first / 20, ...list] : list.length ? list : [u * 72 / dpi];
}
const likelyStep = (x, dpi) => STEPS.find(step => toUnits(onStep(x * 20, step) / 20, dpi) === Math.round(x * dpi / 72)) ?? 0;
export const startTwips = (stretch, writer, from = 0) => likelyTwips(stretch.x, writer, WRITERS[writer].dpi ? 0 : (stretch.hi - stretch.lo) / 2, from);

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
