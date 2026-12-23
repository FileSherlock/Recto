// measure.mjs — how wide the text a bar of a digital page hides is, and how
// wide any text would be in the font beside it: what the audit reads from the
// PDF, for whoever compares names with bars (window.RedactionAudit.measure).
// Widths and font tables only, no text.
//
// - A program that cuts the text out (Acrobat's redaction, for one) leaves a
//   bar exactly as wide as the letters it removed, shifted by a whole point or
//   not at all. The letters beside the bar show which: then the bar's own
//   edges are the text's (0.004 pt off on the 17 bars of a page whose original
//   is at hand).
// - A bar drawn by hand has no such edges: the text ends at the letters beside
//   it. Those are up to 0.16 pt off, since Word starts every word anew.
// - Letters are as wide as the font in the PDF says, times what the page's
//   own words measure (Word lays 11 pt text out at 11 and writes 11.04).

import { auditDocument, calibrate } from './engine/audit.mjs';
import { analyzeDocument } from './engine/analyze.mjs';
import { fontKey } from './engine/pdf-objects.mjs';

const SPREAD_PT = 0.08;        // a word's own play, where the page has too few words to tell
const LEAST_PT = 0.15;
const WORD = 7;                // letters in a word, on average: the play grows with their root
const MIN_ALPHABET = 4;        // a font with fewer letters is a bullet or a space

// What stands between a letter and the hidden text: a space after a word,
// nothing after an opening mark, and after a full stop, colon or comma either.
const LEFT_TOUCHES = /[([{<"“«„'‘/@\-–]/, LEFT_EITHER = /[.:,;]/;
const RIGHT_TOUCHES = /[)\]}>"”»'’/@\-–.:,;!?]/;

/** One side: where the hidden text begins (or ends), pt from the bar's edge
 *  outwards, and whether a space may stand there too. null: nothing says.
 *  cut: how far a bar cut to its text was set to the left; a letter stands
 *  against the text there, or the space between them is outside the bar and
 *  can be seen. */
function side(anchor, isLeft, space, cut) {
  if (!anchor) return null;
  const apart = cut == null ? 0 : anchor.gapPt + (isLeft ? cut : -cut);
  const c = anchor.kind === 'glyph' && apart < 0.5 * space ? anchor.char : null;
  const touches = !c || (isLeft ? LEFT_TOUCHES : RIGHT_TOUCHES).test(c);
  return { kind: anchor.kind, gap: anchor.gapPt, space: touches || (isLeft && LEFT_EITHER.test(c)) ? 0 : space, either: isLeft && !!c && LEFT_EITHER.test(c) };
}

const bareName = name => String(name).replace(/^[A-Z]{6}\+/, '');
const familyOf = name => bareName(name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, '').toLowerCase();   // TimesNewRomanPSMT, TimesNewRomanPS-BoldMT
const isBold = name => /bold|black|heavy|demi/i.test(name), isItalic = name => /italic|oblique/i.test(name);

/** A page's bars → { page, width, height, origin, bars: [{ rect, cut, x0, x1, left, right,
 *  font, sizePt, tolerancePt, faces: [{ font, bold, italic, chars: { letter: pt } }] }] }, in pt.
 *  `faces`: the styles of the line's font this file carries, the line's own first — a
 *  text may be bold after a word that is not. */
export function measurePage({ mupdf, hb, MaskCore, bytes, page }) {
  const pages = String(page);
  const { bars, result } = auditDocument({ mupdf, hb, MaskCore, bytes, pages, fast: true });
  const info = result.pages.list.find(p => p.number === page);
  if (!info || info.error || String(info.kind).startsWith('scan')) return { page, bars: [] };
  let walk = null, fonts = null;
  if (!bars.some(b => b.measurement && !b.design)) return { page, bars: [] };
  analyzeDocument({ mupdf, hb, bytes, pages, deep: false, onPage: p => { ({ walk, fonts } = p); } });

  const cals = new Map();
  const cal = (font, size, chars) => {
    const key = `${font}|${size}`;
    if (!cals.has(key)) cals.set(key, calibrate(walk, font, size, chars));
    return cals.get(key);
  };
  const out = [];
  for (const b of bars) {
    const m = b.measurement, l = b.line, f = l && fonts.get(fontKey(l.font));
    if (!m || b.design || b.hiddenText || !f?.chars || [...f.chars.values()].filter(w => w > 0).length < MIN_ALPHABET) continue;
    let c = cal(fontKey(l.font), l.sizePt, f.chars);
    if (c.sd == null)      // too few words in this font: what another font of the page shows at this size
      for (const [name, g] of fonts) {
        if (!g.chars?.size) continue;
        const other = cal(name, l.sizePt, g.chars);
        if (other.sd != null && other.samples > c.samples) c = other;
      }
    const scale = l.sizePt / 1000 * c.k;
    const faces = [];
    for (const g of [f, ...fonts.values()]) {
      const style = { font: bareName(g.baseFont), bold: isBold(g.baseFont), italic: isItalic(g.baseFont), chars: {} };
      if (familyOf(g.baseFont) !== familyOf(f.baseFont) || !g.chars) continue;
      for (const [ch, w] of g.chars) if (w > 0) style.chars[ch] = w * scale;
      style.chars[' '] ??= style.chars['\u00a0'] ?? 0.25 * l.sizePt * c.k;
      if (Object.keys(style.chars).length > MIN_ALPHABET && !faces.some(o => o.bold === style.bold && o.italic === style.italic)) faces.push(style);
    }
    if (!faces.length) continue;
    const space = faces[0].chars[' '];
    const cut = m.edgeOffsetPt ?? null;
    const [r0, , r1] = b.rect;
    const L = side(b.anchors.left, true, space, cut), R = side(b.anchors.right, false, space, cut);
    if (cut == null && !(L && R)) continue;
    // Letters that touch a cut bar have the space beside them under it, too.
    const x0 = (cut != null ? r0 + cut : r0 - L.gap) + (L?.space ?? 0);
    const x1 = (cut != null ? r1 + cut : r1 + R.gap) - (R?.space ?? 0);
    if (!(x1 - x0 > space)) continue;
    const letters = Math.max(1, m.estChars ?? WORD);
    out.push({
      rect: b.rect, cut, x0, x1, font: faces[0].font, sizePt: l.sizePt, faces,
      left: L && { kind: L.kind, space: L.space, either: L.either }, right: R && { kind: R.kind, space: R.space, either: false },
      tolerancePt: Math.max(LEAST_PT, 3 * (c.sd ?? SPREAD_PT) * Math.sqrt(Math.max(1, letters / WORD))),
    });
  }
  return { page, width: info.width, height: info.height, origin: info.origin || [0, 0], bars: out };
}
