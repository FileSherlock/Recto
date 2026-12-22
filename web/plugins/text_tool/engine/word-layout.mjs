// Optional Word Save-as-PDF model. Pure functions, no PDF reader, font files
// or Windows APIs. A device unit is 1/600 inch. See recto-eval's Word probes.
// Hypothesis from threshold probes: convert points with nine fractional
// bits. The bounds support this arithmetic, not a particular implementation.
export const unitsPerPoint = Math.round(512 * 600 / 72) / 512;
export const referenceScale = unitsPerPoint * 0.12;

export function layoutUnits(glyphs, { limit = 1024, tolerance = 1.5, scale = referenceScale, deviceCuts = false } = {}) {
  const s = [], cuts = [];
  for (let i = 0; i < glyphs.length;) {
    let j = i, width = 0, reference = 0, pen = 0;
    while (j < glyphs.length) {
      const { a, b, cut } = glyphs[j];
      // A rounded width of 1024 already starts another chunk.
      const full = deviceCuts ? width + b > limit : Math.round(reference + a * scale) >= limit;
      if (j > i && full) break;
      width += b;
      reference += a * scale;
      if (j > i) {
        const error = pen + b - reference;
        const shift = error > tolerance ? -1 : error < -tolerance ? 1 : 0;
        s[j - 1] += shift;
        pen += shift;
      }
      s[j++] = b;
      pen += b;
      if (cut) break;
    }
    s[j - 1] += Math.floor(reference + 0.5) - pen;
    cuts.push(j);
    i = j;
  }
  return { s, cuts };
}

// A half-point size times an advance in 2048ths of an em is an integer
// number of 1/4096 points. Older modes give the remainder to the first
// spaces. Mode 15 truncates each cumulative share (even when shrinking).
// Inputs are unscaled 1/600 inch units. Include the trailing blank if present.
// The returned advances end at the last printable glyph.
export function justifyUnits(glyphs, column, options = {}) {
  const scale = options.scale ?? referenceScale;
  let end = glyphs.length;
  while (end && glyphs[end - 1].c === ' ') end--;
  const body = glyphs.slice(0, end);
  const spaces = body.filter(g => g.c === ' ').length;
  if (!spaces || !(column > 0) || !Number.isFinite(column)) throw Error('Justification needs a column and internal spaces');
  const grid = 4096 * (options.unitPt ?? 0.12);
  const width = Math.round(column * grid);
  const slack = width - Math.round(body.reduce((sum, g) => sum + g.a, 0) * grid);
  const share = Math.trunc(slack / spaces), remainder = slack % spaces;
  let index = 0, distributed = 0;
  const adjusted = glyphs.map((g, i) => {
    if (i >= end || g.c !== ' ') return g;
    index++;
    const increment = (options.mode ?? 15) >= 15
      ? Math.trunc(slack * index / spaces) - distributed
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

// Break an unkerned, single-style justified paragraph. All widths are
// design widths in the same units (no device conversion or TJ lag).
// Mode 15 can take the next word when each blank shrinks by at most
// one quarter, and that costs less than half the stretch per blank
// needed to leave the word out. Cross products avoid a
// division at the decision. A long unbreakable word is outside the model.
export function wrapWords(widths, space, bodyColumn, { mode = 15, firstColumn = bodyColumn } = {}) {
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
      const spare = column - used, need = space + widths[end] - spare;
      if (4 * need <= space * (blanks + 1) && 2 * need * blanks < spare * (blanks + 1))
        used += space + widths[end++];
    }
    lines.push({ start, end, compressed: used > column });
    start = end;
  }
  return { status: 'predicted', lines };
}

// Model a single TJ array with zero character spacing. Accumulate the
// two pens separately in ems. Single precision matters at the threshold.
export function pdfPens(widths, units, ppem, startPt) {
  if (widths.length !== units.length || !(ppem > 0) || !Number.isFinite(startPt))
    throw Error('Expected paired widths and advances, positive ppem and an origin');
  const F = Math.fround, x = [], tj = [], ties = [];
  let pdf = 0, device = 0, advance = 0;
  for (let i = 0; i < widths.length; i++) {
    x.push(startPt + advance * ppem * 0.12 / 1000);
    if (i + 1 === widths.length) break;
    pdf = F(pdf + F(widths[i] / 1000));
    device = F(device + F(units[i] / ppem));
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
