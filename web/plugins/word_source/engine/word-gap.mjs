// What a hidden text leaves behind: the numbers of its line that the letters in
// sight can show, and which of them a text can have at all. Pure functions;
// word-rows.mjs (tryTexts) lays the lines.
//
// A text under a bar is letters nobody knows, but the rest of its line feels
// only three numbers of them:
//
//   its width     how much further the letters behind it stand
//   its rounding  on a printer's grid every letter is a whole number of units wide:
//                 how many units more or fewer they are together
//   its count     where along the text the grid steps back to the exact layout, and
//                 where a writer that cuts by count does
//
// Two texts with the same three leave the same line. So nothing has to be made up:
// go through the three in even steps, and ask of each whether the letters in
// sight can stand where they do.

// Which widths a row of letters can have. Not any: those of Times are so many
// eighteenths of an em, .67 pt at 12 pt, and little but blanks falls between the
// steps. How often a row ends at a width w follows from the letter it ends with:
//   p(w) = sum over the letters c of frequency(c) * p(w - width(c)),   p(0) = 1
//   letters  [[width, frequency]], ems; name: what face they are of
//   -> (from, to) => how much of the widths in between rows of letters have, ems:
//      as many as there are where all are alike, more on a step, next to none beside it
const EM = 2048, LONGEST = 40, tables = new Map();
export function widthsOf(letters, name) {
  if (tables.has(name)) return tables.get(name);
  const often = new Map(), all = letters.reduce((s, [, f]) => s + f, 0), size = LONGEST * EM;
  for (const [em, f] of letters) { const w = Math.round(em * EM); if (w > 0) often.set(w, (often.get(w) ?? 0) + f / all); }
  const steps = [...often], mean = steps.reduce((s, [w, f]) => s + w * f, 0), p = new Float64Array(size), upTo = new Float64Array(size + 1);
  p[0] = 1;
  for (let w = 1; w < size; w++) for (const [own, f] of steps) if (own <= w) p[w] += f * p[w - own];
  for (let w = 0; w < size; w++) upTo[w + 1] = upTo[w] + p[w] * mean / EM;
  // (a step is as wide as the table's: a width read between two of them is a part of either)
  const at = x => { const v = Math.max(0, Math.min(size, x * EM + .5)), i = Math.floor(v); return upTo[i] + (i < size ? (v - i) * (upTo[i + 1] - upTo[i]) : 0); };
  const share = (from, to) => at(to) - at(from);
  tables.set(name, share);
  return share;
}

// n letters nobody knows, `wide` units wide together and `whole` units on the grid.
// No two beside each other are rounded alike, as in any text: the parts of the
// golden section spread them, always the same way.
//   like: a letter of their face, for its size
const PART = .618034, SPREAD = .9;
export function unknown(n, wide, whole, like) {
  const list = Array(n), step = (wide - whole) / n;
  let mean = 0;
  for (let k = 0; k < n; k++) mean += (k * PART) % 1 / n;
  for (let k = 0, x = 0; k < n; k++) {
    const next = Math.floor(whole * (k + 1) / n), b = next - x, a = b + step + (n > 1 ? SPREAD * ((k * PART) % 1 - mean) : 0);
    if (b <= 0) return null;
    list[k] = { c: '\ue000', unknown: true, run: like.run, ppem: like.ppem, em: a / like.ppem, a, w: 1000 * a / like.ppem, b, at: null, count: 1 };
    x = next;
  }
  return list;
}

// Without a grid a text leaves its width and nothing else, and every letter in
// sight stands by its stated width: so where the line starts and what each blank of
// a filled line is wider are the only two numbers, and every letter keeps
// them between two straight lines. Do all of them leave a piece of the plane?
//   before, after  { glyphs, seen }, as in tryTexts; starts: [from, to], points
//   edge           where a filled line ends; null: it is not filled
//   wide(glyph)    its stated width, points
export function plainHolds({ before, after, starts: [from, to], edge, limit, wide }) {
  const shown = ({ seen, glyphs }, i) => seen[i] !== undefined && !glyphs[i].part;
  if (edge == null) {
    // (nothing says where the letters behind the bar start: they need only stand right to one another)
    const apart = side => { let x = 0, lo = Infinity, hi = -Infinity; side.glyphs.forEach((g, i) => { if (shown(side, i)) { lo = Math.min(lo, side.seen[i] - x); hi = Math.max(hi, side.seen[i] - x); } x += wide(g); }); return [lo, hi]; };
    const [lo, hi] = apart(before), [low, high] = apart(after);
    return Math.max(from, hi - limit) <= Math.min(to, lo + limit) + NEAR && high - low <= 2 * limit + NEAR;
  }
  let shape = [[-20, from], [200, from], [200, to], [-20, to]];     // [what a blank is wider, the line's start]
  // a letter at x + blanks * wider + (the start, for those before the bar)
  const held = (x, blanks, start, seen) => { for (const sign of [1, -1]) shape = cut(shape, limit + sign * (x - seen), sign * blanks, sign * start); return shape.length > 0; };
  let x = 0, blanks = 0;
  for (const [i, g] of before.glyphs.entries()) { if (shown(before, i) && !held(x, blanks, 1, before.seen[i])) return false; x += wide(g); blanks += g.c === ' '; }
  x = edge; blanks = 0;
  for (let i = after.glyphs.length - 1; i >= 0; i--) { const g = after.glyphs[i]; x -= wide(g); blanks -= g.c === ' '; if (shown(after, i) && !held(x, blanks, 0, after.seen[i])) return false; }
  return true;
}
// The part of a convex shape [[x, y], …] where a + b*x + c*y >= 0; [] if none
const NEAR = 1e-9;
function cut(shape, a, b, c) {
  const at = shape.map(([x, y]) => a + b * x + c * y);
  if (at.every(v => v >= -NEAR)) return shape;
  return shape.flatMap((p, i) => {
    const j = (i + 1) % shape.length, q = shape[j], v = at[i], w = at[j];
    return [...(v >= -NEAR ? [p] : []), ...((v > NEAR && w < -NEAR) || (v < -NEAR && w > NEAR) ? [[0, 1].map(k => p[k] + (q[k] - p[k]) * v / (v - w))] : [])];
  });
}
