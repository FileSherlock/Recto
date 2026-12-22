// A paragraph laid as Word lays it, every letter where Word's "Save as PDF"
// puts it: mixed runs, tabs, all four alignments. Pure functions. No font
// file, no DOM, no Office. Points at the boundary, whatever the zoom.
//
//   layParagraph(paragraph, column, writer)
//     paragraph  { runs: [{ text, family, bold, italic, sizePt, edit, advance }],
//                          a run { text: one no-break space, gap } is a thing
//                          that wide in the line: a redaction bar, a picture;
//                          fresh: the text behind it is laid anew;
//                          in a text \t is a tab, U+2028 ends the line
//                  align: 'left' | 'center' | 'right' | 'justify'
//                         (or a text tool's 'justify-center', 'justify-all' …),
//                  left, right, first      indents, first < 0 hangs
//                  tabs: [{ at, align: 'left' | 'center' | 'right' | 'decimal' }] }
//                                          from the margin
//     column     { origin, width }         the text column on the page
//                { mode }                  the document's compatibility mode, where
//                                          it is not the writer's usual one
//                { every }                 between its default tab stops, 36
//     writer     a name from WRITERS: which program's file it is
//     -> { status: 'predicted', estimated,
//          lines: [{ from, to, wrapped, pens, right, pieces }] }
//        or { status: 'unsupported', reason }
//
// from/to count characters of the paragraph (a wrapping blank belongs to the
// line before), pens has one x per character, tabs and blanks included.
// wrapped: the paragraph goes on, and where it does so by itself (no U+2028)
// the last character is the blank or hyphen it was broken at.
//
// Word lays a line twice. The exact layout decides where lines break. The
// device layout, in whole printer units, decides where letters stand
// (word-layout.mjs). The PDF then gets a line in pieces. A piece starts on
// the device layout, inside it the file follows the font's stated widths
// and corrects once 3 thousandths of an em are owed. All of this was read
// off Word's own exports: recto-eval, probes/word/SOURCE.md.
import { devicePoints, layoutUnits, justifyUnits, pdfPens } from './word-layout.mjs';
import { distillPens } from './distiller-line.mjs';
import { chars, directWrite, classic, naturalAt50 } from './word-tables.mjs';

// Who made the file. dpi: the printer grid the text was laid on. widths:
// a letter's width on that grid, today's or the ones Windows gave before
// ('classic'). mode: Word's compatibility mode for shrinking a line's
// blanks. 'exact' has no grid: text laid by the font's stated widths, which
// some converters of Word files do.
//
// pdf: how the device layout got into the file.
//   'word'       Word's own "Save as PDF", in pieces (below)
//   'placed'     printed to a PDF: a driver put every letter where the
//                printer has it, and nothing is rounded after that
//   'distiller'  printed through Adobe's Distiller in its two-byte form
//                (distiller-line.mjs), which spaces a stretch of up to 63
//                letters as one and so moves letters by what stands beside
//                them
// The last two are found in the archive, on pages that exist as images only
// (LAWS 10). The device layout is the same rule in all of them.
export const WRITERS = {
  word: { dpi: 600, widths: 'natural', mode: 15, pdf: 'word', label: 'Word' },
  classic: { dpi: 600, widths: 'classic', mode: 14, pdf: 'word', label: 'older Word' },
  'word-1200': { dpi: 1200, widths: 'natural', mode: 15, pdf: 'word', label: 'Word, 1200 dpi printer' },
  'classic-1200': { dpi: 1200, widths: 'classic', mode: 14, pdf: 'word', label: 'older Word, 1200 dpi printer' },
  'classic-distiller': { dpi: 1200, widths: 'classic', mode: 15, pdf: 'distiller', label: 'Word through Adobe Distiller' },
  'word-printed': { dpi: 600, widths: 'natural', mode: 15, pdf: 'placed', label: 'Word, printed at 600 dpi' },
  'classic-printed': { dpi: 600, widths: 'classic', mode: 14, pdf: 'placed', label: 'older Word, printed at 600 dpi' },
  'word-printed-1200': { dpi: 1200, widths: 'natural', mode: 15, pdf: 'placed', label: 'Word, printed at 1200 dpi' },
  'word-printed-300': { dpi: 300, widths: 'natural', mode: 14, pdf: 'placed', label: 'Word, printed at 300 dpi' },
  exact: { dpi: null, widths: null, mode: 15, pdf: 'word', label: 'Word layout, no printer grid' },
};

const DEFAULT_TAB = 36;
const styleOf = r => r.bold ? (r.italic ? 'bolditalic' : 'bold') : r.italic ? 'italic' : 'regular';
const unsupported = reason => ({ status: 'unsupported', reason });

// The width a PDF font states for a letter, thousandths of the em. Word
// takes it from Windows at 1000 pixels per em. Of the five faces measured
// only Calibri's upright-weight i and l differ from the rounded design
// width there (230 for 229.49).
export const statedWidth = (em, c = '', run = {}) =>
  run.family === 'Calibri' && !run.bold && (c === 'i' || c === 'l') ? 230 : Math.round(em * 1000);

// A letter's design width in ems, or null when neither the run's font nor
// the tables have it.
export function designWidth(c, run) {
  if (c === '\u00a0') c = ' ';
  if (run.advance) { const em = run.advance(c); return Number.isFinite(em) && em > 0 ? em : null; }
  const face = directWrite[run.family]?.[styleOf(run)], i = chars.indexOf(c);
  return face && i >= 0 ? face[0][i] / face.em : null;
}

// { c, run, em, ppem, a, b, w }: the exact width a and the device width b in
// printer units, w as stated in the file. estimated: b is not a measured one.
export function letter(c, run, writer) {
  const em = designWidth(c, run);
  if (em == null) return null;
  const { dpi, widths } = WRITERS[writer];
  if (!dpi) return { c, run, em, w: Math.round(em * 1000) };
  const unit = 72 / dpi, ppem = Math.round(run.sizePt / unit), i = chars.indexOf(c === '\u00a0' ? ' ' : c);
  const face = directWrite[run.family]?.[styleOf(run)];
  const known = face && i >= 0 && face[0][i] / face.em === em, coarse = ppem === 50 && widths === 'natural' ? naturalAt50[run.family]?.[styleOf(run)] : null;
  const measured = !known ? null : widths === 'classic' ? classic[run.family]?.[styleOf(run)]?.[ppem]?.[i] : face[ppem]?.[i] ?? (coarse && (coarse[c] ?? Math.round(em * ppem)));
  return { c, run, em, ppem, a: em * run.sizePt / unit, b: measured ?? Math.round(em * ppem), w: statedWidth(em, c, run),
    ...(measured == null ? { estimated: true } : {}) };
}

// A letter whose width nobody knows, where nothing hangs on it: a list mark
// of another face, before a tab or at the end.
export function mark(c, run, writer) {
  const { dpi } = WRITERS[writer], ppem = dpi && Math.round(run.sizePt * dpi / 72);
  return { c, run, em: .5, w: 500, unknown: true, ...(dpi ? { ppem, a: ppem / 2, b: Math.round(ppem / 2) } : {}) };
}

// Points to printer units as Word converts them, by way of 1/4096 pt.
export const toUnits = (pt, dpi) => Math.round(Math.round(pt * 4096) * dpi / (72 * 4096));
// A picture in the line takes whole printer units only (135 of 135 measured),
// and the layout of the text runs on behind it as if it were not there.
export const thingUnits = (pt, dpi) => Math.floor(Math.round(pt * 12700) * dpi / (72 * 12700) + 1e-9);

// Where a device unit, counted from the page's left edge, stands in the file
// (Astra, probes/word/ORIGINS.md): on a grid finer than the printer's, a
// little stretched, with five significant digits. pixels and millimetres are
// what the printer says of its width. By default a printer as wide as the page.
export function projector(dpi, { pageWidth = 612, pixels, millimetres } = {}) {
  const f = Math.fround, page = Math.round(pageWidth * dpi / 72), n = pixels ?? page;
  const mm = millimetres ?? Math.round(n / dpi * 25.4), fine = Math.ceil(3000 / dpi);
  const frame = Math.round((page - 1) * 100 * mm / n), scale = f(f(fine * page / frame) * f(100 * mm / n));
  return u => Number((Math.round(f(u * scale)) * 72 / (fine * dpi)).toPrecision(5));
}

// ── pieces ──

// These stand in a piece of their own.
const ALONE = new Set(['-', '\u2013', '\u2014', '\\', '\u00a0']);
export const sameLook = (r, q) => r === q || (r.family === q.family && !r.bold === !q.bold && !r.italic === !q.italic && r.sizePt === q.sizePt);
export const sameRun = (r, q) => r === q || (sameLook(r, q) && (r.edit ?? null) === (q.edit ?? null) && (r.gap ?? null) === (q.gap ?? null) && !r.underline === !q.underline && (r.color ?? null) === (q.color ?? null));

// Word cuts a run every 256 characters. The count starts with the run, at a
// tab, after a blank that opens the run, and at every 512th character of
// the paragraph, where there is a cut too.
export function countRuns(glyphs) {
  let from = 0;
  glyphs.forEach((g, i) => {
    g.block = i > 0 && i % 512 === 0;
    if (i && (g.tab || g.block || !sameRun(g.run, glyphs[i - 1].run))) from = i;
    else if (i > 1 && from === i - 1 && glyphs[i - 1].c === ' ' && !sameRun(glyphs[i - 1].run, glyphs[i - 2].run)) from = i;
    g.count = i - from;
  });
  return glyphs;
}

// Does a new piece start at glyph i of a stretch? `start`: where the piece
// before it started. A blank at the head of a piece stands alone: opens says
// that a blank there is the paragraph's first letter, or follows a thing.
export const startsPiece = (glyphs, i, start) => {
  const g = glyphs[i], before = glyphs[i - 1];
  return g.gap || before.gap || !sameRun(g.run, before.run) || ALONE.has(g.c) || ALONE.has(before.c) || (g.count > 0 && g.count % 256 === 0) || g.block ||
    (before.c === ' ' && start === i - 1 && (start > 0 || before.opens));
};

// When the first seven letters of a piece all owe about what the first one
// owes, to less than a hundredth of a point, the whole piece is spaced by
// that much, points: a typewriter face, a row of one letter, a short label.
// Fits all 6,788 pieces read (.0089 pt apart is still alike, .0101 is not).
function letterSpacing(glyphs, units, dpi) {
  const ppem = glyphs[0].ppem, size = ppem * 72 / dpi, n = Math.min(7, glyphs.length - 1), f = Math.fround;
  if (n < 1) return 0;
  const owed = i => glyphs[i].w / 1000 * size - units[i] * 72 / dpi;
  for (let i = 1; i < n; i++) if (Math.abs(owed(i) - owed(0)) >= .01 - 1e-9) return 0;
  return f(devicePoints(units[0], dpi) - f(f(glyphs[0].w / 1000) * devicePoints(ppem, dpi)));
}
export const piecePens = (glyphs, units, x, dpi) => pdfPens(glyphs.map(g => g.w), units, glyphs[0].ppem, x, dpi, letterSpacing(glyphs, units, dpi)).x;

// A stretch without tabs from device unit u: x of every glyph.
export function stretchPens(glyphs, units, u, dpi, project, pieces = null) {
  const pens = [];
  for (let start = 0, i = 1; i <= glyphs.length; i++) {
    if (i < glyphs.length && !startsPiece(glyphs, i, start)) continue;
    const x = project(u);
    pieces?.push({ at: glyphs[start].at, x });
    pens.push(...piecePens(glyphs.slice(start, i), units.slice(start, i), x, dpi));
    for (; start < i; start++) u += units[start];
  }
  return pens;
}

// ── a file that was printed, not saved by Word ──

// Where a printed file has a device unit: on the printer's grid itself.
export const onGrid = dpi => u => u * 72 / dpi;
export const projectorOf = ({ dpi, pdf }) => (pdf === 'word' ? projector(dpi) : onGrid(dpi));

// A stretch from device unit u in a file that was printed. A change of style
// is a show of its own to Distiller; the driver ends the line with a blank,
// which is the wrapping one where there is one. state.previous: the piece
// Distiller wrote last, in and out.
export function printedPens(glyphs, units, u, { dpi, pdf }, state = {}) {
  const at = onGrid(dpi), pens = [];
  if (pdf === 'placed') { for (const s of units) { pens.push(at(u)); u += s; } return pens; }
  for (let from = 0, i = 1; i <= glyphs.length; i++) {
    if (i < glyphs.length && sameLook(glyphs[i].run, glyphs[from].run) && !glyphs[i].gap && !glyphs[i - 1].gap) continue;
    const show = glyphs.slice(from, i), own = units.slice(from, i), last = show.at(-1);
    // the last glyph's advance places nothing; mid-line it stands for the blank
    if (i === glyphs.length && last.c !== ' ') show.push({ c: ' ', em: designWidth(' ', last.run) ?? .25, w: 0 }); else { own.pop(); show[show.length - 1] = { ...last, c: ' ' }; }
    if (own.length && !last.gap) {
      const laid = distillPens(show, own, at(u), { ppem: last.ppem, twoByte: true, previous: state.previous ?? null });
      state.first ??= laid.first;
      state.previous = laid.previous;
      pens.push(...laid.pens.slice(0, i - from));
    } else pens.push(at(u));
    for (; from < i; from++) u += units[from];
  }
  return pens;
}

export const gridOf = dpi => ({ unitPt: 72 / dpi, scale: Math.round(512 * dpi / 72) / 512 * (72 / dpi) });

// ── lines ──

const sum = (list, f = v => v) => list.reduce((s, v) => s + f(v), 0);

// The next tab stop beyond x, in the units of the caller.
function nextStop(x, stops, margin, every) {
  const own = stops.find(t => t.at > x + 1e-6);
  return own ?? { at: margin + (Math.floor((x - margin) / every + 1e-6) + 1) * every, align: 'left' };
}

// How much of the text after a tab stands before its stop: of f's widths.
function beforeStop(glyphs, align, f) {
  let n = glyphs.findIndex(g => g.tab);
  if (n < 0) n = glyphs.length;
  if (align === 'decimal') {
    const dot = glyphs.slice(0, n).findIndex((g, i) => g.c === '.' && i && /\d/.test(glyphs[i - 1].c));
    if (dot >= 0) n = dot;
  }
  const width = sum(glyphs.slice(0, n), f);
  return align === 'left' ? 0 : align === 'center' ? width / 2 : width;
}

// Break a paragraph. glyphs carry their exact width (size), all lengths in
// one unit. Left-set lines take what fits. Mode 15 lets a justified line
// take one more word when its blanks shrink by a quarter at most and by less
// than half of what they would stretch without it.
function breakLines(glyphs, { first, body, end, stops, margin, every, justify, mode }) {
  const lines = [];
  for (let i = 0; i < glyphs.length;) {
    let pen = lines.length ? body : first, used = pen, blanks = 0, blankSum = 0, k = i, to = glyphs.length;
    while (k < glyphs.length) {
      if (glyphs[k].ends) { to = k + 1; break; }
      let e = k, w = 0;
      while (e < glyphs.length && glyphs[e].c !== ' ' && !glyphs[e].tab && !glyphs[e].ends) {
        if (glyphs[e].gap && e > k) break;                          // a line may break beside a thing
        w += glyphs[e++].size;
        if (glyphs[e - 1].gap || (/[-\u2013\u2014]/.test(glyphs[e - 1].c) && e < glyphs.length && glyphs[e].c !== ' ')) break;
      }
      if (pen + w > end + 1e-6) {
        if (k === i) return null;                                   // a word wider than the column
        const need = pen + w - end, spare = end - used;
        const takes = justify && mode >= 15 && blanks > 0 && 4 * need <= blankSum && 2 * need * (blanks - 1) < spare * blanks;
        if (takes) for (k = e; k < glyphs.length && glyphs[k].c === ' ';) k++;
        to = k;
        break;
      }
      pen += w;
      used = pen;
      k = e;
      if (glyphs[k]?.tab) {
        const stop = nextStop(pen, stops, margin, every);
        pen = Math.max(pen, stop.at - beforeStop(glyphs.slice(k + 1), stop.align, g => g.size));
        glyphs[k++].stop = stop;
        blanks = blankSum = 0;                                      // only what follows the last tab is justified
        continue;
      }
      for (; k < glyphs.length && glyphs[k].c === ' '; k++) { pen += glyphs[k].size; blanks++; blankSum += glyphs[k].size; }
    }
    lines.push({ from: i, to });
    i = to;
  }
  return lines;
}

// Lay the text of a stretch by f, then put the things back in between.
function around(glyphs, f) {
  const units = f(glyphs.flatMap((g, i) => (g.gap ? [] : glyphs[i + 1]?.gap ? [{ ...g, even: true, cut: !!glyphs[i + 1].run.fresh }] : [g])));
  let k = 0;
  return glyphs.map(g => (g.gap ? g.b : units[k++]));
}

const visible = glyphs => { let n = glyphs.length; while (n && glyphs[n - 1].c === ' ') n--; return n; };

// How a line that is not filled sits in its column.
const sideOf = align => align.endsWith('center') ? 'center' : align.endsWith('right') || align === 'away-spine' ? 'right' : 'left';

export function layParagraph({ runs = [], align = 'left', left = 0, right = 0, first = 0, tabs = [] }, { origin = 0, width = Infinity, mode = null, every = DEFAULT_TAB }, writer = 'word') {
  const profile = WRITERS[writer], glyphs = [];
  if (!profile) return unsupported('Unknown writer.');
  let estimated = false, at = 0;
  for (const [k, run] of runs.entries()) {
    if (!(run.sizePt > 0)) return unsupported('Check the size.');
    const letters = [...run.text];
    for (const [i, c] of letters.entries()) {
      if (run.gap >= 0) { glyphs.push({ c, run, at, gap: true, em: 0, w: 0, size: run.gap, ...(profile.dpi ? { a: run.gap * profile.dpi / 72, b: thingUnits(run.gap, profile.dpi), ppem: 1 } : {}) }); at += c.length; continue; }
      const g = c === '\t' ? { c, run, tab: true, em: 0, w: 250 } : c === '\u2028' ? { c, run, ends: true, em: 0, w: 0, b: 1 } : letter(c, run, writer) ??
        (((letters[i + 1] ?? runs[k + 1]?.text[0] ?? '\t') === '\t') ? mark(c, run, writer) : null);
      if (!g) return unsupported('The font is missing a character.');
      if (g.b <= 0) return unsupported('The type is too small for this printer grid.');
      estimated ||= !!g.estimated;
      glyphs.push({ ...g, at, size: g.em * run.sizePt });
      at += c.length;
    }
  }
  if (!glyphs.length) return { status: 'predicted', estimated, lines: [] };
  countRuns(glyphs);
  glyphs[0].opens = true;
  const { dpi } = profile, justify = align.startsWith('justify'), end = origin + width - right;
  mode ??= profile.mode;
  const margin = origin, start = origin + left + first, body = origin + left;
  const stops = [...tabs.map(t => ({ at: origin + t.at, align: t.align || 'left' })), ...(first < 0 ? [{ at: body, align: 'left' }] : [])]
    .sort((a, b) => a.at - b.at);
  if (!(end > start && end > body)) return unsupported('This paragraph needs more room.');
  const breaks = breakLines(glyphs, { first: start, body, end, stops, margin, every, justify, mode });
  if (!breaks) return unsupported('A word is wider than the column.');

  const project = dpi && projectorOf(profile), grid = dpi && gridOf(dpi), lines = [], state = {}, printed = profile.pdf !== 'word';
  for (const [n, { from, to }] of breaks.entries()) {
    // a line ended by hand goes on in the next, but is no wrapped one
    const hard = glyphs[to - 1].ends, line = glyphs.slice(from, hard ? to - 1 : to), wrapped = to < glyphs.length, x0 = n ? body : start;
    // stretches between tabs, each { glyphs, x: exact start }
    const stretches = [{ glyphs: [], x: x0 }];
    for (const g of line) {
      if (g.tab) stretches.push({ tab: g, glyphs: [], x: g.stop?.at ?? nextStop(stretches.at(-1).x + sum(stretches.at(-1).glyphs, q => q.size), stops, margin, every).at, align: g.stop?.align ?? 'left' });
      else stretches.at(-1).glyphs.push(g);
    }
    const pens = [], pieces = [];
    for (const [s, stretch] of stretches.entries()) {
      const g = stretch.glyphs, shown = visible(g), last = s === stretches.length - 1;
      // a last line is filled only where it took its last word by shrinking
      const over = justify && last && !wrapped && mode >= 15 && stretch.x + sum(g.slice(0, shown), q => q.size) > end + 1e-6;
      const fill = justify && last && Number.isFinite(end) && (wrapped || over || align === 'justify-all') && g.slice(0, shown).some(q => q.c === ' ');
      const side = s ? stretch.align : fill || !Number.isFinite(end) || (justify && wrapped) ? 'left' : sideOf(align);
      if (!dpi) {
        // no grid: stated widths from an exact start, blanks sharing the rest.
        // The start is laid by the exact widths (a centred title: .002 pt)
        // and a filled one ends at the edge by the stated ones (3,559 lines of
        // 16 documents: every one that was read right ends there)
        const own = g.map(q => (q.gap ? q.size : q.w * q.run.sizePt / 1000)), full = sum(g.slice(0, shown), q => q.size);
        const share = fill ? (end - stretch.x - sum(own.slice(0, shown), v => v)) / g.slice(0, shown).filter(q => q.c === ' ').length : 0;
        let x = stretch.x;
        if (side !== 'left' && s) x -= beforeStop(g.slice(0, shown), side, q => q.size);
        else if (side !== 'left') x += (end - x - full) / (side === 'right' ? 1 : 2);
        if (stretch.tab) pens.push(stretches[s - 1].end);
        for (const [i, q] of g.entries()) { pens.push(x); x += own[i] + (q.c === ' ' && i < shown ? share : 0); }
        stretch.end = x;
        continue;
      }
      let units, u = toUnits(stretch.x, dpi);
      if (fill) {
        // (a picture's width is cut to 1/4096 pt, not rounded)
        const things = sum(g.filter(q => q.gap), q => Math.floor(q.size * 4096 + 1e-6) / 4096);
        const body = g.slice(0, shown).filter(q => !q.gap).length;
        try { units = around(g, text => { const s = justifyUnits(text, (end - stretch.x - things) * dpi / 72, { ...grid, mode, end: body }).s; return text.map((q, i) => s[i] ?? q.b); }); }
        catch { return unsupported('This spacing falls outside the justification model.'); }
      } else units = around(side === 'left' ? g : g.slice(0, shown), text => layoutUnits(text, grid).s);
      if (side !== 'left') {
        const room = toUnits(end, dpi) - u - sum(units);
        u = s ? u - Math.floor(beforeStop(g.slice(0, shown).map((q, i) => ({ ...q, unit: units[i] })), side, q => q.unit))
          : u + Math.floor(side === 'right' ? room : room / 2);
        for (let i = units.length; i < g.length; i++) units.push(g[i].b);
      }
      if (units.some(v => v <= 0)) return unsupported('Spacing is too narrow for this printer grid.');
      if (stretch.tab) { pens.push(project(stretches[s - 1].u)); pieces.push({ at: stretch.tab.at, x: pens.at(-1) }); }
      if (g.length && printed) { pieces.push({ at: g[0].at, x: project(u) }); pens.push(...printedPens(g, units, u, profile, state)); }
      else if (g.length) pens.push(...stretchPens(g, units, u, dpi, project, pieces));
      stretch.u = u + sum(units);
      stretch.end = project(stretch.u);
    }
    const n1 = visible(line), tail = line[n1 - 1], place = dpi ? project(toUnits(x0, dpi)) : x0;
    const right = n1 ? pens[n1 - 1] + (tail.tab ? 0 : tail.gap ? tail.size : tail.w * (dpi ? tail.ppem * 72 / dpi : tail.run.sizePt) / 1000) : pens[0] ?? place;
    if (hard) pens.push(right);
    lines.push({ from: glyphs[from].at, to: glyphs[to - 1].at + glyphs[to - 1].c.length, wrapped, ...(hard ? { hard } : {}), pens, pieces, right });
    // nothing typed yet on the line below
    if (hard && !wrapped) { const x = dpi ? project(toUnits(body, dpi)) : body; lines.push({ from: at, to: at, wrapped: false, pens: [x], pieces: [], right: x }); }
  }
  return { status: 'predicted', estimated, lines };
}
