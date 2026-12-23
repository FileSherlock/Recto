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
// - Producers that kern (Chrome/Skia, TeX, or any page whose own letter pairs
//   show the font's kerning) shift pairs like Ta, Av, Ve, Ya and " A" into TJ
//   positions and often strip GPOS/kern when subsetting the embedded font.
//   Pair kerns are taken from the embedded font if kept, else from a shipped
//   face whose plain widths match the PDF's /W table, and applied only when
//   the page's own letter pairs (or a kerning producer with none testable on
//   the page) confirm that kerning was active.

import { auditDocument, calibrate } from './engine/audit.mjs';
import { analyzeDocument, openPdf } from './engine/analyze.mjs';
import { fontKey, forEachResources, nameOf, objNum, streamBytes } from './engine/pdf-objects.mjs';

const SPREAD_PT = 0.08;        // a word's own play, where the page has too few words to tell
const LEAST_PT = 0.15;
const WORD = 7;                // letters in a word, on average: the play grows with their root
const MIN_ALPHABET = 4;        // a font with fewer letters is a bullet or a space

// What stands between a letter and the hidden text: a space after a word,
// nothing after an opening mark, and after a full stop, colon or comma either.
const LEFT_TOUCHES = /[([{<"“«„'‘/@\-–]/, LEFT_EITHER = /[.:,;]/;
const RIGHT_TOUCHES = /[)\]}>"”»'’/@\-–.:,;!?]/;

const KERN_CHARS = [
  ' ',
  ...Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)),
  ...'‘’“”–—•…§©®°±·ÀÁÂÄÇÉÈÊËÍÎÏÑÓÔÖÚÛÜßàáâäçéèêëíîïñóôöúûüÿ',
];

const METRIC_ALIASES = {
  liberationsans: 'arial', arimo: 'arial',
  liberationserif: 'timesnewroman', tinos: 'timesnewroman',
  liberationmono: 'couriernew', cousine: 'couriernew',
  carlito: 'calibri', caladea: 'cambria',
};

const bareName = name => String(name).replace(/^[A-Z]{6}\+/, '');
const familyOf = name => bareName(name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, '').replace(/\s+/g, '').toLowerCase();
const isBold = name => /bold|black|heavy|demi/i.test(name), isItalic = name => /italic|oblique/i.test(name);
const medianOf = arr => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b), m = s.length >> 1;
  return s.length & 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
};

// OpenType legacy `kern` table (version 0, horizontal format-0 pair subtables).
function parseKernTable(bytes) {
  if (!bytes || bytes.byteLength < 4) return [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint16(0) !== 0) return [];
  const subtables = [];
  let offset = 4;
  for (let t = 0, n = dv.getUint16(2); t < n && offset + 14 <= dv.byteLength; t++) {
    const length = dv.getUint16(offset + 2), coverage = dv.getUint16(offset + 4);
    const format = coverage >> 8, horizontal = coverage & 1, minimum = coverage & 2, crossStream = coverage & 4;
    if (format === 0 && horizontal && !minimum && !crossStream) {
      const nPairs = dv.getUint16(offset + 6), pairs = new Map();
      for (let i = 0, p = offset + 14; i < nPairs && p + 6 <= dv.byteLength; i++, p += 6)
        pairs.set(dv.getUint16(p) * 65536 + dv.getUint16(p + 2), dv.getInt16(p + 4));
      if (pairs.size) subtables.push(pairs);
    }
    if (!length) break;
    offset += length;
  }
  return subtables;
}

function gposKernsLatin(hbFace) {
  try {
    const scripts = hbFace.getTableScriptTags('GPOS');
    const idx = ['latn', 'DFLT', 'dflt'].map(t => scripts.indexOf(t)).find(i => i >= 0);
    return idx !== undefined && hbFace.getLanguageFeatureTags('GPOS', idx, 0xFFFF).includes('kern');
  } catch { return false; }
}

// Extract { adv1000: Map<ch, number>, kern1000: Object<pair, number> } from raw font bytes via HarfBuzz + format-0 kern.
function metricsFromFontBytes(hb, rawBytes, charList = KERN_CHARS) {
  if (!hb || !rawBytes?.byteLength) return null;
  const blob = new hb.Blob(rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes));
  const hbFace = new hb.Face(blob, 0);
  const upem = hbFace.upem || 1000;
  const font = new hb.Font(hbFace);
  const adv1000 = new Map(), gidOf = new Map();
  for (const ch of charList) {
    const gid = font.nominalGlyph(ch.codePointAt(0));
    if (gid) {
      gidOf.set(ch, gid);
      adv1000.set(ch, (font.glyphHAdvance(gid) / upem) * 1000);
    }
  }
  const kern1000 = {};
  if (gidOf.size >= MIN_ALPHABET) {
    if (gposKernsLatin(hbFace)) {
      const buf = new hb.Buffer();
      const feats = [new hb.Feature('kern', 1), new hb.Feature('liga', 0), new hb.Feature('clig', 0), new hb.Feature('calt', 0), new hb.Feature('dlig', 0)];
      const present = [...gidOf.keys()].slice(0, 220);
      for (const a of present) {
        const advA = adv1000.get(a), cpA = a.codePointAt(0);
        for (const b of present) {
          buf.reset();
          buf.addCodePoints([cpA, b.codePointAt(0)]);
          buf.guessSegmentProperties();
          hb.shape(font, buf, feats);
          const infos = buf.getGlyphInfos(), pos = buf.getGlyphPositions();
          if (infos.length !== 2) continue;
          const total1000 = ((pos[0].xAdvance + pos[1].xAdvance) / upem) * 1000;
          const k = total1000 - advA - adv1000.get(b);
          if (Math.abs(k) >= 0.5) kern1000[a + b] = k;
        }
      }
    } else {
      const subtables = parseKernTable(hbFace.referenceTable('kern'));
      if (subtables.length) {
        for (const [ca, ga] of gidOf) {
          for (const [cb, gb] of gidOf) {
            let units = 0;
            for (const pairs of subtables) units += pairs.get(ga * 65536 + gb) || 0;
            if (units) kern1000[ca + cb] = (units / upem) * 1000;
          }
        }
      }
    }
  }
  return { adv1000, kern1000 };
}

function calibrateKerned(walk, key, size, widths, kern1000) {
  if (!kern1000) return calibrate(walk, key, size, widths);
  const text = walk.glyphs.filter(g => g.horizontal && (g.mode === 'fill' || g.mode === 'stroke'));
  const same = g => fontKey(g.font) === key && Math.abs(g.size - size) < 0.01;
  const isSp = c => !c || /\s/.test(c);
  const close = (a, b) => Math.abs(b.y - a.y) < 0.01 && Math.abs(b.x - (a.x + a.adv)) < 0.15 * size;
  const pairs = [];
  for (let i = 0; i < text.length;) {
    if (isSp(text[i].c) || !same(text[i])) { i++; continue; }
    let j = i + 1;
    while (j < text.length && !isSp(text[j].c) && same(text[j]) && close(text[j - 1], text[j])) j++;
    const next = text[j];
    if (j - i >= 2 && next && isSp(next.c) && close(text[j - 1], next)) {
      let units = 0, known = true;
      for (let m = i; m < j; m++) {
        const w = widths.get(text[m].c);
        if (w == null) { known = false; break; }
        const nxtCh = m + 1 < j ? text[m + 1].c : ' ';
        units += w + (kern1000[text[m].c + nxtCh] || 0);
      }
      if (known && units > 0) pairs.push([units * size / 1000, next.x - text[i].x]);
    }
    i = j;
  }
  if (pairs.length < 5) return { k: 1, sd: null, samples: pairs.length, outliers: 0 };
  const k0 = medianOf(pairs.map(([p, a]) => a / p));
  const res0 = pairs.map(([p, a]) => a - k0 * p);
  const limit = Math.max(0.5, 4 * 1.4826 * medianOf(res0.map(Math.abs)));
  const kept = pairs.filter((_, idx) => Math.abs(res0[idx]) <= limit);
  if (kept.length < 5) return { k: 1, sd: null, samples: kept.length, outliers: pairs.length - kept.length };
  const k = kept.reduce((s, [p, a]) => s + p * a, 0) / kept.reduce((s, [p]) => s + p * p, 0);
  const res = kept.map(([p, a]) => a - k * p);
  const sd = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length);
  return { k, sd, samples: kept.length, outliers: pairs.length - kept.length };
}

function readAssetBytes(rel) {
  let url;
  try { url = new URL(`../../assets/fonts/${rel}`, import.meta.url); } catch { return null; }
  if (url.protocol === 'file:' && typeof process !== 'undefined' && process.getBuiltinModule) {
    try { return new Uint8Array(process.getBuiltinModule('node:fs').readFileSync(url)); } catch { return null; }
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url.href, false);
      xhr.responseType = 'arraybuffer';
      xhr.send();
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response) return new Uint8Array(xhr.response);
    } catch { return null; }
  }
  return null;
}

let catalogueCache = undefined;
const shippedFontCache = new Map(); // file → { adv1000, kern1000 } | null

function loadCatalogue() {
  if (catalogueCache !== undefined) return catalogueCache;
  const raw = readAssetBytes('fonts.json');
  if (!raw) { catalogueCache = null; return null; }
  try { catalogueCache = JSON.parse(new TextDecoder('utf-8').decode(raw)); } catch { catalogueCache = null; }
  return catalogueCache;
}

function shippedMetricsFor(hb, baseFont, bold, italic) {
  const cat = loadCatalogue();
  if (!cat?.families) return null;
  const key = METRIC_ALIASES[familyOf(baseFont)] || familyOf(baseFont);
  const fam = cat.families.find(f =>
    familyOf(f.family) === key || (f.pdfNames || []).some(n => familyOf(n) === key),
  );
  if (!fam?.files) return null;
  const style = bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'regular';
  const file = fam.files[style];
  if (!file) return null;
  if (!shippedFontCache.has(file)) {
    const bytes = readAssetBytes(file);
    shippedFontCache.set(file, bytes ? metricsFromFontBytes(hb, bytes) : null);
  }
  return shippedFontCache.get(file);
}

function embeddedFontBytesByRef(mupdf, bytes) {
  const out = new Map();
  let doc = null;
  try {
    doc = openPdf(mupdf, bytes);
    forEachResources(doc, res => {
      const dict = res.get('Font');
      if (!dict || dict.isNull() || !dict.isDictionary()) return;
      dict.forEach(f => {
        if (!f || f.isNull() || !f.isDictionary()) return;
        const ref = objNum(f);
        if (ref == null || out.has(ref)) return;
        let holder = f;
        if (nameOf(f.get('Subtype')) === 'Type0') {
          const d = f.get('DescendantFonts');
          if (d && !d.isNull() && d.isArray() && d.length) holder = d.get(0);
        }
        const fd = holder?.get('FontDescriptor');
        if (!fd || fd.isNull() || !fd.isDictionary()) return;
        for (const k of ['FontFile2', 'FontFile3', 'FontFile']) {
          const st = fd.get(k);
          if (st && !st.isNull() && st.isStream()) {
            try { out.set(ref, streamBytes(st)); } catch { /* undecodable */ }
            break;
          }
        }
      });
    });
  } catch { /* ignore */ } finally {
    doc?.destroy();
  }
  return out;
}

// Observed adjacent pair deltas (in 1/1000 em) on the page for one font family, keeping (y, size) for local-first checks.
function familyPairSamples(walk, fonts, targetFamily, calFn) {
  const samples = [];
  const gs = walk.glyphs;
  for (let i = 0; i + 1 < gs.length; i++) {
    const a = gs[i], b = gs[i + 1];
    if (!a.horizontal || !b.horizontal) continue;
    if ((a.mode !== 'fill' && a.mode !== 'stroke') || (b.mode !== 'fill' && b.mode !== 'stroke')) continue;
    if (a.font !== b.font || !(a.size > 0) || Math.abs(a.size - b.size) > 0.05 || Math.abs(a.y - b.y) > 0.15 * a.size) continue;
    const rec = fonts.get(fontKey(a.font));
    if (!rec?.chars || familyOf(rec.baseFont) !== targetFamily) continue;
    const ca = /\s/.test(a.c) ? ' ' : a.c, cb = /\s/.test(b.c) ? ' ' : b.c;
    const nomA = rec.chars.get(a.c) ?? (ca === ' ' ? (rec.chars.get(' ') ?? rec.chars.get('\u00a0')) : undefined);
    if (!(nomA > 0)) continue;
    const k = calFn(fontKey(a.font), a.size, rec.chars).k || 1;
    const dx1000 = ((b.x - a.x) / (a.size * k)) * 1000;
    const delta1000 = dx1000 - nomA;
    // Within-word pair (or explicit space glyph) has |delta| <= 180 units/1000; positioned inter-word gaps are >= +200.
    if (delta1000 < -180 || delta1000 > 140) continue;
    samples.push({ pair: ca + cb, delta1000, y: a.y, size: a.size });
  }
  return samples;
}

function widthsMatchPdf(adv1000, pdfChars) {
  const diffs = [];
  for (const [ch, wPdf] of pdfChars) {
    if (!(wPdf > 0) || /\s/.test(ch)) continue;
    const wShip = adv1000.get(ch);
    if (wShip !== undefined) diffs.push(Math.abs(wShip - wPdf));
  }
  return diffs.length >= MIN_ALPHABET && medianOf(diffs) <= 3.0;
}

function tierDecision(samples, kern1000) {
  const byPair = new Map();
  for (const s of samples) {
    if (!byPair.has(s.pair)) byPair.set(s.pair, []);
    byPair.get(s.pair).push(s.delta1000);
  }
  let errKern = 0, errPlain = 0;
  for (const [pair, vals] of byPair) {
    const obs = medianOf(vals), kt = kern1000[pair] || 0;
    errKern += Math.abs(obs - kt);
    errPlain += Math.abs(obs);
  }
  return errKern < 0.45 * errPlain;
}

// Local-first kerning check for one bar: (1) bar's own line, (2) nearest same-size
// testable line(s) on the page, (3) same font family on the page, (4) producer fallback.
function barConfirmsKerning(samples, barRect, sizePt, kern1000, producerPath) {
  if (!kern1000 || !Object.keys(kern1000).length) return false;
  const [, y0, , y1] = barRect, midY = 0.5 * (y0 + y1);
  const testable = samples.filter(s => Math.abs(kern1000[s.pair] || 0) >= 15);
  if (!testable.length) return producerPath === 'chromium_print' || producerPath === 'tex';
  const sameSize = testable.filter(s => Math.abs(s.size - sizePt) <= 0.05);
  const onLine = sameSize.filter(s => s.y >= y0 - 0.2 * sizePt && s.y <= y1 + 0.45 * sizePt);
  if (onLine.length) return tierDecision(onLine, kern1000);
  if (sameSize.length) {
    let minDist = Infinity;
    for (const s of sameSize) { const d = Math.abs(s.y - midY); if (d < minDist) minDist = d; }
    const local = sameSize.filter(s => Math.abs(s.y - midY) <= minDist + 1.2 * sizePt);
    return tierDecision(local, kern1000);
  }
  return tierDecision(testable, kern1000);
}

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
  // Boundary character that kerns with the hidden text's edge when not already absorbed into a cut edge
  let adj = null, markAdj = null;
  if (either) {
    markAdj = c;
  } else if (cut == null) {
    if (anchor.kind === 'space' || sp > 0) adj = ' ';
    else if (anchor.kind === 'glyph') adj = anchor.char;
  } else if (sp > 0) {
    adj = ' ';
  }
  return { kind: anchor.kind, char: anchor.char ?? null, gap: anchor.gapPt, space: sp, either, adj, markAdj };
}

/** One candidate string's width in pt for a measured bar and one of its faces,
 *  including pair and boundary kerning when active; null if a character is lacking. */
export function measureTextPt(bar, text, face = bar?.faces?.[0]) {
  if (!bar || !face) return null;
  const space = face.chars[' '], kern = face.kern, hole = bar.x1 - bar.x0;
  let w = 0, prev = '', first = '', last = '';
  for (const c of text) {
    const ch = /\s/.test(c) ? ' ' : c;
    const a = face.chars[c] ?? (ch === ' ' ? space : 0);
    if (!a) return null;
    if (!first) first = ch;
    if (prev && kern) w += kern[prev + ch] || 0;
    w += a;
    prev = ch;
    last = ch;
  }
  if (bar.right?.adj && last && kern) w += kern[last + bar.right.adj] || 0;
  if (bar.left?.either) {
    const mCh = bar.left.markAdj;
    const wNoSpace = w + (mCh && first && kern ? (kern[mCh + first] || 0) : 0);
    const wSpace = w + space + (kern ? ((mCh ? (kern[mCh + ' '] || 0) : 0) + (first ? (kern[' ' + first] || 0) : 0)) : 0);
    return Math.abs(wSpace - hole) < Math.abs(wNoSpace - hole) ? wSpace : wNoSpace;
  }
  if (bar.left?.adj && first && kern) w += kern[bar.left.adj + first] || 0;
  return w;
}

/** A page's bars → { page, width, height, origin, bars: [{ rect, cut, x0, x1, left, right,
 *  font, sizePt, tolerancePt, faces: [{ font, bold, italic, chars: { letter: pt }, kern? }] }] }, in pt.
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

  const producerPath = result.producer?.path || 'unknown';
  const pageChars = new Set(KERN_CHARS);
  for (const gl of walk?.glyphs || []) {
    if (gl.c && [...gl.c].length === 1) pageChars.add(/\s/.test(gl.c) ? ' ' : gl.c);
  }
  const pageCharList = [...pageChars];

  let embeddedStreams = null;
  const getEmbeddedStreams = () => (embeddedStreams ??= embeddedFontBytesByRef(mupdf, bytes));

  const plainCals = new Map(), kernCals = new Map();
  const calPlain = (font, size, chars) => {
    const key = `${font}|${size}`;
    if (!plainCals.has(key)) plainCals.set(key, calibrate(walk, font, size, chars));
    return plainCals.get(key);
  };
  const calFor = (font, size, chars, kern1000) => {
    if (!kern1000) return calPlain(font, size, chars);
    const key = `${font}|${size}`;
    if (!kernCals.has(key)) kernCals.set(key, calibrateKerned(walk, font, size, chars, kern1000));
    return kernCals.get(key);
  };

  const samplesByFamily = new Map();
  const getFamilySamples = fam => {
    if (!samplesByFamily.has(fam)) samplesByFamily.set(fam, familyPairSamples(walk, fonts, fam, calPlain));
    return samplesByFamily.get(fam);
  };

  const rawTableByFont = new Map();
  const kernTableFor = g => {
    const cacheKey = g.ref ?? g.baseFont;
    if (rawTableByFont.has(cacheKey)) return rawTableByFont.get(cacheKey);
    let table = null;
    if (hb && g.ref != null) {
      const raw = getEmbeddedStreams().get(g.ref);
      if (raw) {
        const em = metricsFromFontBytes(hb, raw, pageCharList);
        if (em && Object.keys(em.kern1000).length) table = em.kern1000;
      }
    }
    if (!table && hb) {
      const shipped = shippedMetricsFor(hb, g.baseFont, isBold(g.baseFont), isItalic(g.baseFont));
      if (shipped && Object.keys(shipped.kern1000).length && widthsMatchPdf(shipped.adv1000, g.chars)) {
        table = shipped.kern1000;
      }
    }
    rawTableByFont.set(cacheKey, table);
    return table;
  };

  const out = [];
  for (const b of bars) {
    const m = b.measurement, l = b.line, f = l && fonts.get(fontKey(l.font));
    if (!m || b.design || b.hiddenText || !f?.chars || [...f.chars.values()].filter(w => w > 0).length < MIN_ALPHABET) continue;
    const fam = familyOf(f.baseFont);
    const samples = getFamilySamples(fam);
    const fTable = kernTableFor(f);
    const barKerns = fTable ? barConfirmsKerning(samples, b.rect, l.sizePt, fTable, producerPath) : false;
    let c = calFor(fontKey(l.font), l.sizePt, f.chars, barKerns ? fTable : null);
    if (c.sd == null)      // too few words in this font: what another font of the page shows at this size
      for (const [name, g] of fonts) {
        if (!g.chars?.size) continue;
        const gTable = kernTableFor(g);
        const gKerns = gTable ? barConfirmsKerning(getFamilySamples(familyOf(g.baseFont)), b.rect, l.sizePt, gTable, producerPath) : false;
        const other = calFor(name, l.sizePt, g.chars, gKerns ? gTable : null);
        if (other.sd != null && other.samples > c.samples) c = other;
      }
    const scale = l.sizePt / 1000 * c.k;
    const faces = [];
    for (const g of [f, ...fonts.values()]) {
      const bold = isBold(g.baseFont), italic = isItalic(g.baseFont);
      const style = { font: bareName(g.baseFont), bold, italic, chars: {} };
      if (familyOf(g.baseFont) !== fam || !g.chars) continue;
      for (const [ch, w] of g.chars) if (w > 0) style.chars[ch] = w * scale;
      style.chars[' '] ??= style.chars['\u00a0'] ?? 0.25 * l.sizePt * c.k;
      if (Object.keys(style.chars).length <= MIN_ALPHABET || faces.some(o => o.bold === bold && o.italic === italic)) continue;
      const k1000 = barKerns ? kernTableFor(g) : null;
      if (k1000) {
        const kern = {};
        const allowed = new Set(Object.keys(style.chars).filter(ch => pageChars.has(ch)));
        for (const [pair, val] of Object.entries(k1000)) {
          if (allowed.has(pair[0]) && allowed.has(pair[1])) kern[pair] = val * scale;
        }
        if (Object.keys(kern).length) style.kern = kern;
      }
      faces.push(style);
    }
    if (!faces.length) continue;
    const space = faces[0].chars[' '], kern0 = faces[0].kern;
    const cut = m.edgeOffsetPt ?? null;
    const [r0, , r1] = b.rect;
    const L = side(b.anchors.left, true, space, cut), R = side(b.anchors.right, false, space, cut);
    if (cut == null && !(L && R)) continue;
    // Letters that touch a cut bar have the space beside them under it, too.
    // When a neighbour word precedes or follows that space, its kerning with ' ' stands outside the hidden text.
    const leftOuterKern = (L && L.kind === 'glyph' && L.space > 0 && L.char && kern0) ? (kern0[L.char + ' '] || 0) : 0;
    const rightOuterKern = (R && R.kind === 'glyph' && R.space > 0 && R.char && kern0) ? (kern0[' ' + R.char] || 0) : 0;
    const x0 = (cut != null ? r0 + cut : r0 - L.gap) + (L?.space ?? 0) + leftOuterKern;
    const x1 = (cut != null ? r1 + cut : r1 + R.gap) - (R?.space ?? 0) - rightOuterKern;
    if (!(x1 - x0 > space)) continue;
    const letters = Math.max(1, m.estChars ?? WORD);
    out.push({
      rect: b.rect, cut, x0, x1, font: faces[0].font, sizePt: l.sizePt, faces,
      left: L && { kind: L.kind, space: L.space, either: L.either, ...(L.adj ? { adj: L.adj } : {}), ...(L.markAdj ? { markAdj: L.markAdj } : {}) },
      right: R && { kind: R.kind, space: R.space, either: false, ...(R.adj ? { adj: R.adj } : {}) },
      tolerancePt: Math.max(LEAST_PT, 3 * (c.sd ?? SPREAD_PT) * Math.sqrt(Math.max(1, letters / WORD))),
    });
  }
  return { page, width: info.width, height: info.height, origin: info.origin || [0, 0], bars: out };
}
