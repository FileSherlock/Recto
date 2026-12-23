// kerning.mjs — the pairs of letters a digital page sets closer or wider than
// their own widths (Ta, Av, Yo, a space before an A), and whether the line a bar
// stands on does so. Chrome, LibreOffice and TeX kern, Word does not unless told
// to; the PDF keeps the shifts between the letters, not the reason, and the font
// it carries has often lost its table. So:
//
// - the table is the embedded font's own, or that of the site's face of the same
//   name where its letters are as wide as the PDF says (fontKerning);
// - whether it was used is read off the page (kerningAt): the bar's own line
//   decides; where that shows no such pair, three other lines of the size that all
//   say the same do; and where they do not, nobody knows: 'open'. A heading that
//   is kerned says nothing of the body under it (Carbon's control: taken for an
//   answer it lost 20 of 24 right texts). Whoever measures then takes a text both
//   ways (text-width.js).
//   Tried on 1,150 open lines of prose printed by Chrome and LibreOffice, the
//   line's own pairs hidden: three lines agreeing are wrong on 3 and silent on 232
//   (nearly all where only the headings are kerned; 2 % of the lines of a page set
//   one way are open), the nearest telling line alone is wrong on 46.
//
// By Astra (Gemini), task A3; reviewed against Carbon's controls. Font tables and
// distances only, no text.

import { openPdf } from './engine/analyze.mjs';
import { fontKey, forEachResources, nameOf, objNum, streamBytes } from './engine/pdf-objects.mjs';

const MIN_ALPHABET = 4;        // letters two fonts must share to be compared
const TELLS = 15;              // 1/1000 em: a smaller pair drowns in the rounding
const CLEARLY = 0.45;          // one reading of a line's pairs is this much nearer than the other
const LINES_AGREE = 3;         // other lines it takes to speak for a line that shows nothing
// what a name is made of
const KERN_CHARS = [
  ' ',
  ...Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)),
  ...'‘’“”–—•…§©®°±·ÀÁÂÄÇÉÈÊËÍÎÏÑÓÔÖÚÛÜßàáâäçéèêëíîïñóôöúûüÿ',
];

// faces drawn to another's widths
const METRIC_ALIASES = {
  liberationsans: 'arial', arimo: 'arial',
  liberationserif: 'timesnewroman', tinos: 'timesnewroman',
  liberationmono: 'couriernew', cousine: 'couriernew',
  carlito: 'calibri', caladea: 'cambria',
};

export const bareName = name => String(name).replace(/^[A-Z]{6}\+/, '');
export const familyOf = name => bareName(name).split(/[-,]/)[0].replace(/(PSMT|PS|MT)$/, '').replace(/\s+/g, '').toLowerCase();
export const isBold = name => /bold|black|heavy|demi/i.test(name), isItalic = name => /italic|oblique/i.test(name);
const median = list => { const s = [...list].sort((a, b) => a - b), h = s.length >> 1; return !s.length ? 0 : s.length & 1 ? s[h] : (s[h - 1] + s[h]) / 2; };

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

function widthsMatchPdf(adv1000, pdfChars) {
  const diffs = [];
  for (const [ch, wPdf] of pdfChars) {
    if (!(wPdf > 0) || /\s/.test(ch)) continue;
    const wShip = adv1000.get(ch);
    if (wShip !== undefined) diffs.push(Math.abs(wShip - wPdf));
  }
  return diffs.length >= MIN_ALPHABET && median(diffs) <= 3.0;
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
export function familyPairSamples(walk, fonts, targetFamily, calFn) {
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

// Which reading the pairs of one line bear out: 'on', 'off', or null where they
// lie between the two (letters set apart, an unknown table). Each pair counts once.
export function pairsSay(samples, kern) {
  const byPair = new Map();
  for (const s of samples) byPair.set(s.pair, [...(byPair.get(s.pair) || []), s.delta1000]);
  let kerned = 0, plain = 0;
  for (const [pair, seen] of byPair) { const d = median(seen); kerned += Math.abs(d - kern[pair]); plain += Math.abs(d); }
  return kerned < CLEARLY * plain ? 'on' : plain < CLEARLY * kerned ? 'off' : null;
}

/** Is the line of this bar kerned? 'on' | 'off' | 'open' (nobody can say). */
export function kerningAt([, y0, , y1], sizePt, samples, kern) {
  if (!kern) return 'off';                                 // no pair to apply
  const telling = samples.filter(s => Math.abs(kern[s.pair] || 0) >= TELLS && Math.abs(s.size - sizePt) <= 0.05);
  const own = telling.filter(s => s.y >= y0 - 0.2 * sizePt && s.y <= y1 + 0.45 * sizePt);
  const said = own.length ? pairsSay(own, kern) : null;
  if (said) return said;
  const lines = new Map();
  for (const s of telling) { const y = Math.round(s.y); lines.set(y, [...(lines.get(y) || []), s]); }
  const votes = [...lines.values()].map(l => pairsSay(l, kern)).filter(Boolean);
  return votes.length >= LINES_AGREE && votes.every(v => v === votes[0]) ? votes[0] : 'open';
}

// A font's table does not change from page to page, and working out a GPOS one
// takes a few tens of thousands of little shapings: kept by the font's bytes.
const embedded = new Map();
function embeddedKerning(hb, raw, chars) {
  let h = raw.length;
  for (let i = 0; i < raw.length; i++) h = Math.imul(h ^ raw[i], 16777619) >>> 0;
  const key = `${raw.length}:${h}:${chars.join('')}`;
  if (!embedded.has(key)) {
    if (embedded.size >= 40) embedded.delete(embedded.keys().next().value);
    embedded.set(key, metricsFromFontBytes(hb, raw, chars)?.kern1000 ?? null);
  }
  return embedded.get(key);
}

/** A page's fonts → (font record of analyzeDocument) => { pair: 1/1000 em } or null. */
export function fontKerning({ mupdf, hb, bytes, walk }) {
  const extra = new Set((walk?.glyphs || []).map(g => (/\s/.test(g.c) ? ' ' : g.c)).filter(c => c && c.length === 1 && !KERN_CHARS.includes(c)));
  const chars = [...KERN_CHARS, ...[...extra].sort()], known = new Map();
  let streams = null;
  const some = table => (table && Object.keys(table).length ? table : null);
  return font => {
    const key = font.ref ?? font.baseFont;
    if (!known.has(key)) {
      const raw = hb && font.ref != null ? (streams ??= embeddedFontBytesByRef(mupdf, bytes)).get(font.ref) : null;
      let table = raw ? some(embeddedKerning(hb, raw, chars)) : null;
      if (!table && hb) {
        const ours = shippedMetricsFor(hb, font.baseFont, isBold(font.baseFont), isItalic(font.baseFont));
        if (ours && widthsMatchPdf(ours.adv1000, font.chars)) table = some(ours.kern1000);
      }
      known.set(key, table);
    }
    return known.get(key);
  };
}
