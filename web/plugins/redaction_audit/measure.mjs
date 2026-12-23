// measure.mjs — how wide the text a bar of a digital page hides is, and how
// wide any text would be in the font beside it: what the audit reads from the
// PDF, for whoever compares names with bars (window.RedactionAudit.measure).
// Widths, pair kerns and font tables only, no text.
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
// - Chrome, LibreOffice and others set some pairs closer (Ta, Av). Where the bar's
//   line is kerned so are the names; where nobody can say, both count (kerning.mjs).

import { auditDocument, calibrate } from './engine/audit.mjs';
import { analyzeDocument } from './engine/analyze.mjs';
import { fontKey } from './engine/pdf-objects.mjs';
import { bareName, familyOf, familyPairSamples, fontKerning, isBold, isItalic, kerningAt } from './kerning.mjs';
import './text-width.js';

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
  const sp = touches || (isLeft && LEFT_EITHER.test(c)) ? 0 : space;
  const either = isLeft && !!c && LEFT_EITHER.test(c);
  // what the text's first or last letter may be kerned with: the space, or a mark
  // it touches. A bar cut to its text has that pair in its edge already.
  const adj = either ? null : sp > 0 || (cut == null && anchor.kind === 'space') ? ' ' : cut == null && anchor.kind === 'glyph' ? anchor.char : null;
  const markAdj = either ? c : null;
  return { kind: anchor.kind, char: anchor.char ?? null, gap: anchor.gapPt, space: sp, either, adj, markAdj };
}

/** One text's width under a bar in one of its faces, pt; null where the font lacks a letter. */
export const measureTextPt = globalThis.RedactionTextWidth;

/** A page's bars → { page, width, height, origin, bars: [{ rect, cut, x0, x1, left, right,
 *  font, sizePt, tolerancePt, kerning, outerKern, faces: [{ font, bold, italic,
 *  chars: { letter: pt }, kern?: { pair: pt } }] }] }, in pt.
 *  `faces`: the styles of the line's font this file carries, the line's own first — a
 *  text may be bold after a word that is not.
 *  `kerning`: 'on' and 'off' as the page shows it, 'open' where it does not: x0 and x1
 *  then stand for a plain line, and a kerned text counts `outerKern` wider. */
export function measurePage({ mupdf, hb, MaskCore, bytes, page }) {
  const pages = String(page);
  const { bars, result } = auditDocument({ mupdf, hb, MaskCore, bytes, pages, fast: true });
  const info = result.pages.list.find(p => p.number === page);
  if (!info || info.error || String(info.kind).startsWith('scan')) return { page, bars: [] };
  let walk = null, fonts = null;
  if (!bars.some(b => b.measurement && !b.design)) return { page, bars: [] };
  analyzeDocument({ mupdf, hb, bytes, pages, deep: false, onPage: p => { ({ walk, fonts } = p); } });

  const kept = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };
  const cals = new Map(), pairs = new Map(), kernOf = fontKerning({ mupdf, hb, bytes, walk });
  const plain = (font, size, chars) => kept(cals, `${font}|${size}`, () => calibrate(walk, font, size, chars));
  const kerned = (font, size, chars, kern) => kept(cals, `${font}|${size}|kerned`, () => calibrate(walk, font, size, chars, kern));
  const shows = (g, b) => kerningAt(b.rect, b.line.sizePt, kept(pairs, familyOf(g.baseFont), () => familyPairSamples(walk, fonts, familyOf(g.baseFont), plain)), kernOf(g));
  // the page's words in a font, read as its lines are set; where that is not known, the way they agree with each other
  const cal = (font, size, g, kerning) => {
    const kern = kernOf(g);
    if (kerning === 'off' || !kern) return plain(font, size, g.chars);
    const p = plain(font, size, g.chars), k = kerned(font, size, g.chars, kern);
    return kerning === 'on' || (k.sd ?? Infinity) < (p.sd ?? Infinity) ? k : p;
  };
  const out = [];
  for (const b of bars) {
    const m = b.measurement, l = b.line, f = l && fonts.get(fontKey(l.font));
    if (!m || b.design || b.hiddenText || !f?.chars || [...f.chars.values()].filter(w => w > 0).length < MIN_ALPHABET) continue;
    const kerning = shows(f, b);
    let c = cal(fontKey(l.font), l.sizePt, f, kerning);
    if (c.sd == null)      // too few words in this font: what another font of the page shows at this size
      for (const [name, g] of fonts) {
        if (!g.chars?.size) continue;
        const other = cal(name, l.sizePt, g, shows(g, b));
        if (other.sd != null && other.samples > c.samples) c = other;
      }
    const scale = l.sizePt / 1000 * c.k;
    const faces = [];
    for (const g of [f, ...fonts.values()]) {
      const style = { font: bareName(g.baseFont), bold: isBold(g.baseFont), italic: isItalic(g.baseFont), chars: {} };
      if (familyOf(g.baseFont) !== familyOf(f.baseFont) || !g.chars) continue;
      for (const [ch, w] of g.chars) if (w > 0) style.chars[ch] = w * scale;
      style.chars[' '] ??= style.chars['\u00a0'] ?? 0.25 * l.sizePt * c.k;
      if (Object.keys(style.chars).length <= MIN_ALPHABET || faces.some(o => o.bold === style.bold && o.italic === style.italic)) continue;
      const table = kerning === 'off' ? null : kernOf(g);
      const kern = table && Object.entries(table).filter(([pair]) => style.chars[pair[0]] && style.chars[pair[1]]).map(([pair, v]) => [pair, v * scale]);
      if (kern?.length) style.kern = Object.fromEntries(kern);
      faces.push(style);
    }
    if (!faces.length) continue;
    const space = faces[0].chars[' '];
    const cut = m.edgeOffsetPt ?? null;
    const [r0, , r1] = b.rect;
    const L = side(b.anchors.left, true, space, cut), R = side(b.anchors.right, false, space, cut);
    if (cut == null && !(L && R)) continue;
    // the pair a neighbour makes with the space between, which is no part of the text
    const beside = (s, pair) => (s?.kind === 'glyph' && s.space > 0 && s.char && faces[0].kern?.[pair(s.char)]) || 0;
    const outer = [beside(L, ch => `${ch} `), beside(R, ch => ` ${ch}`)], inEdge = kerning === 'on' ? outer : [0, 0];
    // Letters that touch a cut bar have the space beside them under it, too.
    const x0 = (cut != null ? r0 + cut : r0 - L.gap) + (L?.space ?? 0) + inEdge[0];
    const x1 = (cut != null ? r1 + cut : r1 + R.gap) - (R?.space ?? 0) - inEdge[1];
    if (!(x1 - x0 > space)) continue;
    const letters = Math.max(1, m.estChars ?? WORD);
    const told = s => s && { kind: s.kind, space: s.space, either: s.either, ...(s.adj ? { adj: s.adj } : {}), ...(s.markAdj ? { markAdj: s.markAdj } : {}) };
    out.push({
      rect: b.rect, cut, x0, x1, font: faces[0].font, sizePt: l.sizePt, faces, kerning, ...(kerning === 'open' ? { outerKern: outer[0] + outer[1] } : {}),
      left: told(L), right: told(R),
      tolerancePt: Math.max(LEAST_PT, 3 * (c.sd ?? SPREAD_PT) * Math.sqrt(Math.max(1, letters / WORD))),
    });
  }
  return { page, width: info.width, height: info.height, origin: info.origin || [0, 0], bars: out };
}
