// Experimental Distiller XI compatibility for a single xshow. Read off
// regular Times New Roman at 200 units/em.
// See DISTILLER.md. No PDF reader, font file or native program required.
// Internal distances are integer tenths of a thousandth of the em.
import { rounding } from './word-tables.mjs';

// Accumulate the two signs separately at group ends. Do not charge
// the last group, whose final advance places no subsequent glyph.
// All arithmetic is in tenths of a thousandth until the return.
export function groupDrift(delta, ends, { tc, tw, numbers }, blanks) {
  if (!ends.length || ends.at(-1) !== delta.length || delta.length !== numbers.length ||
      !delta.every(Number.isInteger) || delta.length !== blanks.length ||
      !ends.every((e, i) => Number.isInteger(e) && e > (ends[i - 1] ?? 0)) ||
      ![tc, tw, ...numbers].every(Number.isFinite)) throw Error('Invalid group drift input');
  let positive = 0, negative = 0;
  for (const end of ends.slice(0, -1)) {
    const i = end - 1;
    const v = Math.round((tc + (blanks[i] ? tw : 0) - numbers[i]) * 10) - delta[i];
    if (v > 0) positive += v;
    else negative -= v;
  }
  return { positive: positive / 10, negative: negative / 10 };
}

// Letters in a row with one residual, and the glyph behind them, are a
// group. A blank never starts one of more than itself, and the line's
// last glyph, whose advance places nothing, never extends a run.
export function groupEnds(blank, residual) {
  const n = blank.length, same = (i, j) => j < n - 1 && !blank[i] && !blank[j] && residual[i] === residual[j], ends = [];
  for (let i = 0; i < n;) {
    let j = i + 1;
    if (!blank[i] && i < n - 1) { while (same(i, j)) j++; if (j < n && !same(j, j + 1)) j++; }
    ends.push(j);
    i = j;
  }
  return ends;
}

// A width close to half a tenth sometimes rounds the other way, by the
// letter's place on the page. Measured at 200 units/em, for the widths,
// advances and positions of the table; the same from every line start.
function residuals(a, units, origin, ppem) {
  const unit = 10000 / ppem;
  let x = origin;
  const delta = units.map((u, i) => {
    const width = a[i] * unit, entry = ppem === 200 ? rounding.corrections[u] : null;
    const adjust = entry?.width === width &&
      entry.runs.some(([lo, hi]) => x >= lo && x <= hi && (x - lo) % 25 === 0);
    x += u;
    return Math.round(unit * u - width) - (adjust ? entry.direction : 0);
  });
  return [...delta, 0];
}

// Once a group has four glyphs, use its spacing across the line, even
// on the other side of a split. Later full runs of three also contribute.
function lineReference(groups, blank, delta) {
  let lo = Infinity, hi = -Infinity;
  for (const { size, value, end } of groups) {
    const triple = size === 3 && !blank[end - 1] && delta[end - 1] === value;
    if (size >= 4 || (lo !== Infinity && triple)) {
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  }
  return lo === Infinity ? null : (lo + hi) / 2;
}

// Otherwise the vote is local to the trial piece. Include singletons,
// including the final standalone wrapping blank, which votes for zero.
function vote(groups) {
  const counts = new Map();
  let lead, most = 0;
  for (const { value, size } of groups) {
    const n = (counts.get(value) ?? 0) + size;
    counts.set(value, n);
    if (n > most) { lead = value; most = n; }
  }
  return lead;
}

function trial(groups, blank, delta, common) {
  const start = groups[0].start, end = groups.at(-1).end, ref = common ?? vote(groups);
  const marked = new Set();
  const blanks = [];
  for (let i = start; i < end - 1; i++) if (blank[i]) blanks.push({ value: delta[i], size: 1 });
  const spaceRef = vote(blanks);
  let total = 0, weight = 0, spaces = 0, gaps = 0;
  for (const g of groups) {
    const far = Math.abs(g.value - ref) > 50;
    const whole = g.size >= 2 && g.size < 4 && far;
    // A singleton, even an internal blank, can supply spacing at a cut.
    // Only the final glyph of the entire line has no input advance.
    const single = g.size === 1 && !far && g.start < delta.length - 1;
    let base = single ? g.value : 0, count = single ? 1 : 0;
    for (let i = g.start; i < Math.min(g.end, end - 1); i++) {
      if (blank[i]) {
        if (Math.abs(delta[i] - spaceRef) > 50) marked.add(i);
        else { spaces += delta[i]; gaps++; }
        continue;
      }
      const tail = i === g.end - 1 && (g.size === 1 || delta[i] !== g.value);
      if (whole || (tail && Math.abs(delta[i] - ref) > 50)) marked.add(i);
      else if (g.size > 1) { base += delta[i]; count++; }
    }
    if (count) { total += g.size * base / count; weight += g.size; }
  }
  const tc = weight ? Math.sign(total) * Math.round(Math.abs(total / weight)) : 0;
  const tw = gaps ? Math.trunc(spaces / gaps) - tc : 0;
  const d = delta.slice(start, end);
  const numbers = d.map((v, i) => marked.has(start + i) ? (tc + (blank[start + i] ? tw : 0) - v) / 10 : 0);
  const piece = { n: end - start, tc: tc / 10 || 0, tw: tw / 10 || 0, numbers };
  const drift = groupDrift(d, groups.map(g => g.end - start), piece, blank.slice(start, end));
  const within = Math.max(drift.positive, drift.negative) <= 20 &&
    groups.every(g => g.size === 1 || numbers[g.start - start] || g.size * Math.abs(g.value - tc) <= 200);
  return { piece, within };
}

// The PDF text state uses single precision in em units. Suppression
// happens after the TJ adjustments have been calculated.
function carry(previous, value) {
  const f = Math.fround;
  return Math.abs(f(previous / 1000) - f(value / 1000)) < f(.0001) ? previous : value;
}

// Distiller takes a show 127 bytes at a time, each part like a line of its
// own. A last part of one glyph goes back to no spacing.
//
// How many letters that is hangs on the font. One of Windows XP or 7 comes
// out as a simple font, a byte a letter: 127, and only long lines of small
// type get there. Today's has too many glyphs for that and comes out as a
// two-byte font: 63 letters, which nearly every full line of 12 pt passes.
// There word spacing (Tw) does nothing, so a blank is a letter like any
// other: it joins the groups and the vote, and where its line stretches it, it
// gets a number of its own. Read off four documents of the archive that exist
// as images only (LAWS 10): of 308 justified lines 265 come back whole so, line
// by line, and 278 with the spacing the line before may have left; 53 with
// 62 letters for 63, 47 with 64, 5 with 127, none with the blanks set apart.
const LONGEST = { simple: 127, twoByte: 63 };

// a includes the wrapping blank's design width. units contains only
// the advances that position another glyph. Pass the last returned piece
// as previous for the next line on the same page. Reset at each page.
// a and units count printer units, ppem of them to the em. twoByte: the font
// went into the file with two bytes a letter.
export function predictLine({ text, a, units, x = 1200, ppem = 200, twoByte = false }, previous = null) {
  if (!Number.isSafeInteger(x) || !(Number.isSafeInteger(ppem) && ppem > 0) || typeof text !== 'string' || !text.endsWith(' ') || !Array.isArray(a) || !Array.isArray(units) ||
      [...text].length !== a.length || units.length !== a.length - 1 || !units.length ||
      !a.every(v => Number.isFinite(v) && v > 0) || !units.every(v => Number.isSafeInteger(v) && v > 0) ||
      (previous != null && ![previous.tc, previous.tw].every(Number.isFinite))) throw Error('Invalid Distiller line or previous spacing');
  const longest = twoByte ? LONGEST.twoByte : LONGEST.simple;
  const blanks = [...text].map(c => !twoByte && c === ' '), pieces = [];
  let exhausted = 0;
  for (let from = 0; from < a.length; from += longest) {
    const to = Math.min(from + longest, a.length);
    const part = cutPart(blanks.slice(from, to), residuals(a.slice(from, to), units.slice(from, to - 1), x, ppem), previous);
    pieces.push(...part.pieces);
    exhausted += part.exhausted;
    previous = pieces.at(-1);
    x = units.slice(from, to).reduce((s, u) => s + u, x);
  }
  return { pieces, exhausted };
}

function cutPart(blank, delta, previous) {
  const groups = groupEnds(blank, delta).map((end, i, ends) => {
    const start = ends[i - 1] ?? 0;
    return { start, end, size: end - start, value: delta[start] };
  });
  const common = lineReference(groups, blank, delta), pieces = [];
  let k = 0, exhausted = 0;
  while (k < groups.length) {
    // Try the remainder, half, a third, etc. until one group remains.
    for (let divisor = 1; divisor <= groups.length - k; divisor++) {
      const next = k + Math.ceil((groups.length - k) / divisor);
      const { piece, within } = trial(groups.slice(k, next), blank, delta, common);
      if (!within && next > k + 1) continue;
      if (!within) exhausted++;
      if (previous && blank.length > 1) {
        piece.tc = piece.n === 1 ? previous.tc : carry(previous.tc, piece.tc);
        piece.tw = piece.n === 1 ? previous.tw : carry(previous.tw, piece.tw);
      }
      pieces.push(piece);
      previous = piece;
      k = next;
      break;
    }
  }
  return { pieces, exhausted };
}

// Horizontal 1 Tf, [size 0 0 size x y] Tm. A glyph's PDF width is a
// whole thousandth of the em. Here tc and tw are also in thousandths.
// Single precision matters both before and after multiplication by size.
const f = Math.fround;
export function showAt(size, origin, glyphs, tc, tw, numbers) {
  if (glyphs.length !== numbers.length || ![origin, tc, tw].every(Number.isFinite))
    throw Error('Expected one adjustment per glyph and finite spacing');
  let x = f(origin);
  size = f(size);
  return glyphs.map(({ w, c }, i) => {
    const here = x;
    if (!Number.isFinite(w) || !Number.isFinite(numbers[i])) throw Error('Invalid width or adjustment');
    x = f(x + f(size * f(f(w * f(.001)) + f(tc / 1000))));
    if (c === ' ') x = f(x + f(size * f(tw / 1000)));
    if (numbers[i]) x = f(x - f(size * f(f(numbers[i]) / 1000)));
    return here;
  });
}

// A whole show on the page: where each of its letters stands, points.
//   glyphs    { c, em, w }, the last one the blank the driver ends a line with
//   units     what every glyph but the last advances, in 1/1200 inch
//   origin    where the first one stands
//   previous  the last piece of the show before it on the page: its spacing
//             stays in force where this one's differs by a single step
//   -> { pens, first, previous, exhausted }, the first and the last piece
const UNIT = .06;
export function distillPens(glyphs, units, origin, { ppem = 200, twoByte = false, previous = null } = {}) {
  const { pieces, exhausted } = predictLine({
    text: glyphs.map(g => g.c).join(''), a: glyphs.map(g => g.em * ppem),
    units, x: Math.round(origin / UNIT), ppem, twoByte,
  }, previous);
  const pens = [];
  let start = 0, device = 0;
  for (const { n, tc, tw, numbers } of pieces) {
    pens.push(...showAt(ppem * UNIT, origin + device * UNIT, glyphs.slice(start, start + n), tc, tw, numbers));
    for (let k = start; k < start + n && k < units.length; k++) device += units[k];
    start += n;
  }
  return { pens, first: pieces[0], previous: pieces.at(-1), exhausted };
}
