// Portable horizontal layout for a single style of unkerned Latin text.
// The caller owns the font. advance(c) is the loaded glyph's width in ems.
// All coordinates at the boundary are page points, independent of zoom.
//
// mode 'distiller' is laid here: old Word through Adobe's PDF printer. Every
// other mode is one of word-line.mjs' writers, which lay mixed runs, tabs
// and indents too: wordParagraph is their single-style entrance, and
// layParagraph is handed on, so that a text tool needs this file alone.
import { layoutUnits, justifyUnits, wrapWords } from './word-layout.mjs';
import { layParagraph, WRITERS } from './word-line.mjs';
import { predictLine, showAt } from './distiller-line.mjs';
import { chars, directWrite, classic } from './word-tables.mjs';

export { layParagraph, WRITERS };

// Alternate rule in six of the thirteen old public files. Give the first
// blanks the remainder, down to 38 units per blank. Distribute any
// remaining deficit over all advances, taking from the right first.
export function directUnits(glyphs, column) {
  if (!Number.isInteger(column) || column <= 0 || glyphs.at(-1)?.c !== ' ' ||
      glyphs.at(-2)?.c === ' ' || glyphs.some(g => !Number.isInteger(g.b) || g.b <= 0 || (g.c === ' ' && g.b !== 50)))
    throw Error('Expected one final blank and integer classic widths at 200 pixels per em');
  const body = glyphs.slice(0, -1), n = body.length;
  const blanks = body.filter(g => g.c === ' ').length;
  if (!blanks) throw Error('Expected internal blanks');
  const slack = column - body.reduce((sum, g) => sum + g.b, 0);
  const share = Math.max(slack, -12 * blanks), each = Math.floor(share / blanks);
  const extra = share - each * blanks, deficit = share - slack;
  let j = 0;
  const result = body.map(({ b, c }, i) => b + (c === ' ' ? each + Number(j++ < extra) : 0)
    - Math.floor((deficit + i) / n));
  if (result.some(v => v <= 0)) throw Error('Unsupported compression');
  return result;
}

function distill(glyphs, units, origin, ppem, previous) {
  const { pieces, exhausted } = predictLine({
    text: glyphs.map(g => g.c).join(''), a: glyphs.map(g => g.em * ppem),
    units, x: Math.round(origin / .06), ppem,
  }, previous);
  const pens = [];
  let start = 0, device = 0;
  for (const { n, tc, tw, numbers } of pieces) {
    pens.push(...showAt(ppem * .06, origin + device * .06, glyphs.slice(start, start + n), tc, tw, numbers));
    for (let k = start; k < start + n && k < units.length; k++) device += units[k];
    start += n;
  }
  return { pens, previous: pieces.at(-1), exhausted };
}

const unsupported = reason => ({ status: 'unsupported', reason });

export function wordParagraph({
  text, mode, family, bold = false, italic = false, sizePt, advance,
  origin = 0, width = Infinity, firstIndent = 0, align = 'left', previous = null,
  printerJustification = false,
}) {
  if ((mode !== 'distiller' && !WRITERS[mode]) || !(sizePt > 0 && Number.isFinite(sizePt)) ||
      ![origin, firstIndent].every(Number.isFinite) || !(width > 0 && width > firstIndent))
    return unsupported('Check the size and indents.');
  // Only single-code-unit left-to-right letters with nominal advances here.
  // Leave complex scripts, combining marks and tabs to the regular shaper.
  if (!/^[\x20-\x7e\u00c0-\u024f§–—‘’“”…•]*$/u.test(text))
    return unsupported('This text needs shaping or tab stops.');
  if (mode !== 'distiller') {
    const { dpi } = WRITERS[mode], laid = layParagraph({ align, first: firstIndent,
      runs: [{ text, family, bold, italic, sizePt, advance }] }, { origin, width }, mode);
    return laid.status !== 'predicted' ? laid : { ...laid, previous: null, uncalibrated: false,
      lines: laid.lines.map(({ from, to, pens, right, wrapped }) => ({ text: text.slice(from, to), offset: from, pens, right, wrapped,
        sizePt: dpi ? Math.round(sizePt * dpi / 72) * 72 / dpi : sizePt })) };
  }
  const style = bold ? (italic ? 'bolditalic' : 'bold') : (italic ? 'italic' : 'regular');
  const face = directWrite[family]?.[style];
  const dpi = 1200, unitPt = 72 / dpi;
  const ppem = Math.round(sizePt / unitPt), writtenPt = ppem * unitPt;
  const printer = classic[family]?.[style][ppem];
  if (!(printer && Number.isInteger(2 * sizePt)))
    return unsupported('Old Word needs Times New Roman, Arial or Courier New at 8, 9, 10, 10.5, 11, 12, 13 or 14 pt.');
  // The printer rule's narrowest blank was seen at this size and face only.
  const measured = family === 'Times New Roman' && ppem === 200;
  const rule = { unitPt, scale: Math.round(512 * dpi / 72) / 512 * unitPt };
  const metrics = new Map();
  for (const c of new Set(text + ' ')) {
    const em = advance(c);
    if (!(Number.isFinite(em) && em > 0)) return unsupported('The font is missing a character.');
    const i = chars.indexOf(c);
    const known = i >= 0 && face && face[0][i] / face.em === em;
    const b = known ? printer[i] : null;
    if (!Number.isInteger(b)) return unsupported('The old printer has no matching width for this font or character.');
    metrics.set(c, { c, em, a: em * sizePt / unitPt, b, w: Math.round(em * 1000) });
  }
  const justify = align.startsWith('justify');
  const direct = justify && printerJustification && Number.isFinite(width);
  if (direct && !measured) return unsupported('Printer widths need Times New Roman at 12 pt.');
  // Keep extra blanks with the preceding word. A soft wrap consumes
  // one separator, still present in the editor's offset map.
  const words = text.split(/ (?=[^ ])/u);
  if (!words[0] && words.length > 1) { words.shift(); words[0] = ' ' + words[0]; }
  const column = pt => Math.round(pt / unitPt);
  const first = column(width - firstIndent), body = column(width);
  let breaks = [{ start: 0, end: words.length }];
  if (text && Number.isFinite(width)) {
    // Only the advance distribution is known for the direct variant.
    // Use the same conservative break test with the printer's widths.
    const measure = c => direct ? metrics.get(c).b : metrics.get(c).a;
    const widths = words.map(w => [...w].reduce((s, c) => s + measure(c), 0));
    if (first <= 0 || body <= 0 || widths.some(w => !w))
      return unsupported('This paragraph needs more room.');
    const result = wrapWords(widths, measure(' '), body, { firstColumn: first, mode: justify ? 15 : 14 });
    if (!result.lines) return unsupported('A word is wider than the frame.');
    breaks = result.lines;
  }
  const lines = [];
  let offset = 0, uncalibrated = false;
  for (const { start, end } of breaks) {
    const wrapped = end < words.length;
    const value = words.slice(start, end).join(' ') + (wrapped ? ' ' : '');
    if (!value) continue;
    if (value.length > 1024) return unsupported('This line is too long for the Word model.');
    const ind = start ? 0 : firstIndent, limit = start ? body : first;
    const fill = justify && Number.isFinite(limit) && (wrapped || align === 'justify-all') && value.trim().includes(' ');
    // The driver gives Distiller one final blank even at a hard end.
    const glyphs = [...value].map(c => metrics.get(c));
    if (!wrapped) glyphs.push(metrics.get(' '));
    let units;
    if (fill) {
      if (value.endsWith('  ') || (!wrapped && value.endsWith(' ')))
        return unsupported('Justification needs a single wrapping space.');
      try {
        if (direct) units = directUnits(glyphs, limit);
        else units = justifyUnits(glyphs, limit, rule).s;
      } catch { return unsupported('This spacing falls outside the justification model.'); }
    } else units = layoutUnits(glyphs, rule).s.slice(0, -1);
    if (units.some(u => u <= 0)) return unsupported('Spacing is too narrow for this printer grid.');
    const length = units.reduce((s, u) => s + u, 0) * unitPt;
    const slack = Number.isFinite(width) && !fill ? width - ind - length : 0;
    const x = origin + ind + (align.endsWith('center') ? slack / 2 : align.endsWith('right') || align === 'away-spine' ? slack : 0);
    const { pens, previous: piece, exhausted } = distill(glyphs, units, x, ppem, previous);
    previous = piece;
    // From 2048 units (122.88 pt) on, Distiller's last digit differs now
    // and then from the measured table.
    uncalibrated ||= !!exhausted || !measured || bold || italic || Math.round(x / .06) >= 2048;
    const last = value.length - 1;
    const right = pens[last] + glyphs[last].w * writtenPt / 1000;
    lines.push({ text: value, offset, pens: pens.slice(0, value.length), sizePt: writtenPt, right, wrapped });
    offset += value.length;
  }
  return { status: 'predicted', lines, previous, estimated: false, uncalibrated };
}
