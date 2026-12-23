// Optional Word Save-as-PDF model. Pure functions, no PDF reader, font files
// or Windows APIs. A device unit is 1/600 inch. See recto-eval's Word probes.
// Hypothesis from threshold probes: convert points with nine fractional
// bits. The bounds support this arithmetic, not a particular implementation.
export const unitsPerPoint = Math.round(512 * 600 / 72) / 512;
export const referenceScale = unitsPerPoint * 0.12;

// A letter whose end would stand more than 1.5 units from the exact layout
// starts one unit nearer to it, two from 3.5 units on, and the letter before
// it takes up the difference. Today's widths never need the second unit.
// The older ones do (a y is 47 units wide for 50): read off a manual that an
// older Word saved, where the step from one to two sits at 3.4 to 3.5. No
// letter seen was further off than 4.5, so what happens there is not known.
// even: a letter whose end is put on the nearest unit, without starting the
// count again (the last one before a picture in the line).
// part: a letter drawn by the ligature before it. It keeps its place in the
// list and takes no room; the ligature is laid as the one glyph it is.
export function layoutUnits(glyphs, options = {}) {
  if (glyphs.some(g => g.part)) return aroundParts(glyphs, solid => layoutUnits(solid, options));
  const { limit = 1024, tolerance = 1.5, scale = referenceScale, deviceCuts = false } = options;
  const s = [], cuts = [];
  for (let i = 0; i < glyphs.length;) {
    let j = i, width = 0, reference = 0, pen = 0;
    while (j < glyphs.length) {
      const { a, b, cut, even } = glyphs[j];
      // A rounded width of 1024 already starts another chunk.
      const full = deviceCuts ? width + b > limit : Math.round(reference + a * scale) >= limit;
      if (j > i && full) break;
      width += b;
      reference += a * scale;
      if (j > i) {
        const error = pen + b - reference, off = Math.abs(error);
        const shift = off > tolerance ? -Math.sign(error) * (off >= tolerance + 2 ? 2 : 1) : 0;
        s[j - 1] += shift;
        pen += shift;
      }
      s[j++] = b;
      pen += b;
      if (even) { const rest = Math.floor(reference + 0.5) - pen; s[j - 1] += rest; pen += rest; }
      if (cut) break;
    }
    s[j - 1] += Math.floor(reference + 0.5) - pen;
    cuts.push(j);
    i = j;
  }
  return { s, cuts };
}

function aroundParts(glyphs, lay) {
  const at = glyphs.flatMap((g, i) => (g.part ? [] : [i])), { s, cuts, ...rest } = lay(at.map(i => glyphs[i])), all = glyphs.map(() => 0);
  s.forEach((v, k) => { all[at[k]] = v; });
  return { ...rest, s: all, cuts: cuts.map(k => at[k] ?? glyphs.length) };
}

// A half-point size times an advance in 2048ths of an em is an integer
// number of 1/4096 points. Older modes give the remainder to the first
// spaces. Mode 15 truncates each cumulative share (even when shrinking).
// Where the blanks of a line differ in width (mixed sizes, a kerned blank), it
// shares by width as long as each grows by half its own at most, and what is
// left beyond that alike.
// Inputs are unscaled 1/600 inch units. Include the trailing blank if present.
// The returned advances end at the last printable glyph, or at options.end
// where a picture behind the last blank ends the line.
export function justifyUnits(glyphs, column, options = {}) {
  if (glyphs.some(g => g.part)) {
    const end = options.end == null ? null : glyphs.slice(0, options.end).filter(g => !g.part).length;
    const laid = aroundParts(glyphs, solid => justifyUnits(solid, column, { ...options, end }));
    let shown = options.end ?? glyphs.length;
    while (options.end == null && shown && glyphs[shown - 1].c === ' ') shown--;
    laid.s.length = shown;
    return laid;
  }
  const scale = options.scale ?? referenceScale;
  let end = options.end ?? glyphs.length;
  while (options.end == null && end && glyphs[end - 1].c === ' ') end--;
  const body = glyphs.slice(0, end);
  const spaces = body.filter(g => g.c === ' ').length;
  if (!spaces || !(column > 0) || !Number.isFinite(column)) throw Error('Justification needs a column and internal spaces');
  const grid = 4096 * (options.unitPt ?? 0.12);
  const width = Math.round(column * grid);
  const slack = width - Math.round(body.reduce((sum, g) => sum + g.a, 0) * grid);
  const share = Math.trunc(slack / spaces), remainder = slack % spaces;
  const blank = body.find(g => g.c === ' ').a, byWidth = body.every(g => g.c !== ' ' || g.a === blank) ? null : sharesByWidth(body, slack, spaces, grid);
  let index = 0, distributed = 0;
  const adjusted = glyphs.map((g, i) => {
    if (i >= end || g.c !== ' ') return g;
    index++;
    const increment = (options.mode ?? 15) >= 15
      ? (byWidth ? byWidth[index - 1] : Math.trunc(slack * index / spaces)) - distributed
      : share + (index <= Math.abs(remainder) ? Math.sign(remainder) : 0);
    distributed += increment;
    const extra = increment / grid;
    return { ...g, a: g.a + extra, b: g.b + Math.round(extra * scale) };
  });
  // The trailing blank can still move the last letter. Only the visible
  // text ends at the column edge, so leave the blank out of the correction.
  if (adjusted.some(g => !(g.a >= 0) || !Number.isInteger(g.b) || g.b < 0))
    throw Error('Invalid advance or column too narrow');
  const { s, cuts } = layoutUnits(adjusted, options);
  s.length = end;
  const delta = Math.round(width / grid) - s.reduce((a, b) => a + b, 0);
  if (Math.abs(delta) > end) throw Error('Unresolved column correction');
  for (let k = 0; k < Math.abs(delta); k++) s[end - 1 - k] += Math.sign(delta);
  return { s, cuts: cuts.filter(i => i <= end), extra: slack / spaces / grid, delta };
}

// What the first blank of a line grows by, the first two, and so on, where
// they are not all of one width.
function sharesByWidth(body, slack, spaces, grid) {
  const wide = body.filter(g => g.c === ' ').map(g => Math.round(g.a * grid)), full = wide.reduce((sum, w) => sum + w, 0);
  const byWidth = Math.min(slack, wide.reduce((sum, w) => sum + Math.round(w / 2), 0)), alike = slack - byWidth;
  let passed = 0;
  return wide.map((w, k) => Math.trunc((byWidth * (passed += w) * spaces + alike * (k + 1) * full) / (full * spaces)));
}

// Does a justified line take the next word by shrinking its blanks? Since
// Word 2013 (mode 15) it may. In 1/4096 pt, Word's own unit, whole numbers:
//   need    what the line lacks with the word
//   spare   what it has left without it
//   blanks  the widths of the blanks it would have with the word: those
//           before it, the ones it follows on included
//   inner   how many of them stay inside the line without it
// A blank gives up to a quarter of its width. What of that would be used is
// held against half of what the blanks would be stretched without the word,
// both in whole thousandths; a tie takes the word. Read off 260 columns set one
// twip apart around the tipping point and 140 made so that every other reading
// of the rule (exact, other steps, other roundings, counting the blanks rather
// than their widths) gives another answer on some: none is wrong
// (recto-eval, probes/word/BREAKS.md).
export function takesWord(need, spare, blanks, inner) {
  const most = blanks.reduce((sum, w) => sum + Math.round(w / 4), 0), half = blanks.slice(0, inner).reduce((sum, w) => sum + Math.round(w / 2), 0);
  if (!(need <= most) || !most) return false;
  return !half || Math.floor(1000 * need / most) <= Math.floor(1000 * spare / half);
}

// Break an unkerned, single-style justified paragraph. All widths are
// design widths in the same units (no device conversion or TJ lag). point: how
// many of them make a point, for takesWord's whole numbers; left out, nothing
// is rounded. A long unbreakable word is outside the model.
export function wrapWords(widths, space, bodyColumn, { mode = 15, firstColumn = bodyColumn, point = null } = {}) {
  if (![firstColumn, bodyColumn, space, ...widths].every(v => Number.isFinite(v) && v > 0))
    throw Error('Expected positive finite widths');
  const lines = [];
  for (let start = 0; start < widths.length;) {
    const column = start ? bodyColumn : firstColumn;
    let end = start + 1, used = widths[start];
    if (used > column) return { status: 'unsupported', word: start };
    while (end < widths.length && used + space + widths[end] <= column)
      used += space + widths[end++];
    const blanks = end - start - 1;
    if (mode >= 15 && end < widths.length) {
      const spare = column - used, need = space + widths[end] - spare, fine = v => Math.round(v * (point ? 4096 / point : 2 ** 24 / space));
      if (takesWord(fine(need), fine(spare), Array(blanks + 1).fill(fine(space)), blanks)) used += space + widths[end++];
    }
    lines.push({ start, end, compressed: used > column });
    start = end;
  }
  return { status: 'predicted', lines };
}

// Word's export keeps its accounts in single precision: a device length in
// points by way of inches, an advance in ems as points over points. It
// decides the cases where exactly 3 thousandths are owed. Right for every
// number in all 6,788 pieces of 73 exports (recto-eval, probes/word/SOURCE.md).
const F = Math.fround;
export const devicePoints = (units, dpi = 600) => F(F(units / dpi) * 72);
export const deviceEm = (units, ppem, dpi = 600) => F(devicePoints(units, dpi) / devicePoints(ppem, dpi));

// Model a single TJ array. Accumulate the two pens separately in ems.
// spacing: the piece's letter spacing (Tc) in points, taken off every device
// advance; the file has it with three significant digits.
export function pdfPens(widths, units, ppem, startPt, dpi = 600, spacing = 0) {
  if (widths.length !== units.length || !(ppem > 0) || !Number.isFinite(startPt))
    throw Error('Expected paired widths and advances, positive ppem and an origin');
  const x = [], tj = [], ties = [], size = ppem * (72 / dpi), written = Number(spacing.toPrecision(3));
  let pdf = 0, device = 0, advance = 0;
  for (let i = 0; i < widths.length; i++) {
    x.push(startPt + advance * size / 1000 + i * written);
    if (i + 1 === widths.length) break;
    pdf = F(pdf + F(widths[i] / 1000));
    device = F(device + (spacing ? F(F(devicePoints(units[i], dpi) - spacing) / devicePoints(ppem, dpi)) : deviceEm(units[i], ppem, dpi)));
    const owed = (pdf - device) * 1000;
    if (Math.abs(Math.abs(owed) - 3) < 0.001) ties.push(i);
    const adjust = Math.abs(owed) >= 3 ? Math.trunc(owed + 0.5) : 0;
    tj.push(adjust);
    if (adjust) pdf = device = 0;
    advance += widths[i] - adjust;
  }
  return { x, tj, ties };
}

// metrics(c) supplies the design advance in ems and the measured device
// width in whole units at the written size. Refuse missing measurements.
export function plainLine(text, sizePt, metrics, startPt) {
  if (!Number.isFinite(sizePt) || sizePt <= 0) throw Error('Invalid size');
  const ppem = Math.round(sizePt / 0.12), glyphs = [], missing = [];
  for (const [i, c] of [...text].entries()) {
    const m = metrics(c, ppem);
    if (!m || !Number.isFinite(m.em) || !Number.isInteger(m.device)) missing.push(i);
    else glyphs.push({ a: m.em * sizePt / 0.12, b: m.device, w: Math.round(m.em * 1000) });
  }
  if (missing.length) return { status: 'unsupported', missing };
  const { s, cuts } = layoutUnits(glyphs);
  return { status: 'predicted', scale: referenceScale, s, cuts, ppem,
    ...pdfPens(glyphs.map(g => g.w), s, ppem, startPt) };
}
