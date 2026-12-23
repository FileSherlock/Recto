// pdf-objects.mjs — what a PDF's own objects say, read through MuPDF.js.
//
// Fonts and the characters their tables declare (with widths), document
// metadata, annotations, form fields, attachments, scripts, layers,
// thumbnails, the structure tree, the revisions the file carries and the
// objects nothing refers to. Page content is not interpreted here
// (page-walk.mjs does that).
//
// Every function takes a MuPDF PDFDocument (and, where noted, the file's
// bytes). Nothing here writes to the document.

export const SUBSET_TAG = /^[A-Z]{6}\+/;
const NON_CHAR = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff\ufffd-\uffff]/;

export const isNull = o => !o || o.isNull();
export const nameOf = o => (!isNull(o) && o.isName()) ? o.asName() : null;
export const numOf = o => (!isNull(o) && o.isNumber()) ? o.asNumber() : null;
export const strOf = o => (!isNull(o) && o.isString()) ? o.asString() : null;
export const objNum = o => (!isNull(o) && o.isIndirect()) ? o.asIndirect() : null;

// A stream's decoded bytes, copied out of the wasm heap.
export function streamBytes(obj) {
  const buf = obj.readStream();
  try { return buf.asUint8Array().slice(); } finally { buf.destroy(); }
}

export const latin1 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return s; };

// ── ToUnicode CMaps ─────────────────────────────────────────────────────────

function utf16Hex(hex) {
  if (hex.length % 4) hex = hex.padStart(hex.length + 4 - (hex.length % 4), '0');
  let s = '';
  for (let i = 0; i < hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return s;
}

// A ToUnicode CMap → Map(code → string). bfchar and both bfrange forms; PDF noncharacters dropped.
export function parseToUnicode(bytes) {
  const text = typeof bytes === 'string' ? bytes : latin1(bytes);
  const map = new Map();
  const set = (code, s) => { if (s && !NON_CHAR.test(s)) map.set(code, s); };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g))
      set(parseInt(m[1], 16), utf16Hex(m[2]));
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (!(hi >= lo) || hi - lo > 0xffff) continue;
      if (m[3][0] === '[') {
        const items = [...m[3].matchAll(/<([0-9A-Fa-f]*)>/g)].map(x => utf16Hex(x[1]));
        items.forEach((s, i) => { if (lo + i <= hi) set(lo + i, s); });
      } else {
        const base = utf16Hex(m[3].slice(1, -1));
        if (!base) continue;
        const head = base.slice(0, -1), last = base.charCodeAt(base.length - 1);
        for (let c = lo; c <= hi; c++) set(c, head + String.fromCharCode(last + c - lo));
      }
    }
  return map;
}

// ── simple-font encodings ───────────────────────────────────────────────────

const cp1252 = new TextDecoder('windows-1252');
let macRoman = null;
try { macRoman = new TextDecoder('macintosh'); } catch { /* no ICU: MacRoman falls back to Latin-1 */ }
const STANDARD_HIGH = {
  0x27: '’', 0x60: '‘', 0xa1: '¡', 0xa2: '¢', 0xa3: '£', 0xa4: '⁄', 0xa5: '¥', 0xa6: 'ƒ', 0xa7: '§', 0xa8: '¤',
  0xa9: "'", 0xaa: '“', 0xab: '«', 0xac: '‹', 0xad: '›', 0xae: 'ﬁ', 0xaf: 'ﬂ', 0xb1: '–', 0xb2: '†', 0xb3: '‡',
  0xb4: '·', 0xb6: '¶', 0xb7: '•', 0xb8: '‚', 0xb9: '„', 0xba: '”', 0xbb: '»', 0xbc: '…', 0xbd: '‰', 0xbf: '¿',
  0xc1: '`', 0xc2: '´', 0xc3: 'ˆ', 0xc4: '˜', 0xc5: '¯', 0xc6: '˘', 0xc7: '˙', 0xc8: '¨', 0xca: '˚', 0xcb: '¸',
  0xcd: '˝', 0xce: '˛', 0xcf: 'ˇ', 0xd0: '—', 0xe1: 'Æ', 0xe3: 'ª', 0xe8: 'Ł', 0xe9: 'Ø', 0xea: 'Œ', 0xeb: 'º',
  0xf1: 'æ', 0xf5: 'ı', 0xf8: 'ł', 0xf9: 'ø', 0xfa: 'œ', 0xfb: 'ß',
};
function baseEncodingChar(enc, code) {
  if (code < 32) return null;
  if (enc === 'StandardEncoding') return STANDARD_HIGH[code] ?? (code < 127 ? String.fromCharCode(code) : null);
  const byte = new Uint8Array([code]);
  if (enc === 'MacRomanEncoding' && macRoman) return macRoman.decode(byte);
  const s = cp1252.decode(byte);
  return s === '�' ? null : s;
}

// Glyph names → Unicode: the Adobe Glyph List for the names Latin documents use.
const ACCENTS = { grave: '̀', acute: '́', circumflex: '̂', tilde: '̃', dieresis: '̈', ring: '̊',
  cedilla: '̧', caron: '̌', macron: '̄', breve: '̆', dotaccent: '̇', ogonek: '̨',
  hungarumlaut: '̋', commaaccent: '̦' };
const AGL = {
  space: ' ', nbspace: ' ', nonbreakingspace: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%',
  ampersand: '&', quotesingle: "'", quoteright: '’', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',',
  hyphen: '-', minus: '−', period: '.', slash: '/', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>',
  question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_',
  grave: '`', quoteleft: '‘', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', quotedblleft: '“',
  quotedblright: '”', quotesinglbase: '‚', quotedblbase: '„', endash: '–', emdash: '—', bullet: '•', ellipsis: '…',
  guillemotleft: '«', guillemotright: '»', guilsinglleft: '‹', guilsinglright: '›', dagger: '†', daggerdbl: '‡',
  perthousand: '‰', trademark: '™', copyright: '©', registered: '®', degree: '°', section: '§', paragraph: '¶',
  periodcentered: '·', cent: '¢', sterling: '£', yen: '¥', Euro: '€', euro: '€', currency: '¤', brokenbar: '¦',
  dieresis: '¨', macron: '¯', acute: '´', cedilla: '¸', ordfeminine: 'ª', ordmasculine: 'º', logicalnot: '¬',
  plusminus: '±', twosuperior: '²', threesuperior: '³', onesuperior: '¹', mu: 'µ', multiply: '×', divide: '÷',
  onequarter: '¼', onehalf: '½', threequarters: '¾', questiondown: '¿', exclamdown: '¡', germandbls: 'ß',
  ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', oslash: 'ø', Oslash: 'Ø', eth: 'ð', Eth: 'Ð', thorn: 'þ', Thorn: 'Þ',
  dotlessi: 'ı', lslash: 'ł', Lslash: 'Ł', florin: 'ƒ', fraction: '⁄', circumflex: 'ˆ', tilde: '˜', ring: '˚',
  caron: 'ˇ', breve: '˘', dotaccent: '˙', ogonek: '˛', hungarumlaut: '˝', fi: 'ﬁ', fl: 'ﬂ', ff: 'ﬀ', ffi: 'ﬃ', ffl: 'ﬄ',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
export function glyphNameToUnicode(name) {
  if (!name) return null;
  const base = name.split('.')[0];
  if (!base) return null;
  if (base.includes('_')) {
    const parts = base.split('_').map(glyphNameToUnicode);
    return parts.every(Boolean) ? parts.join('') : null;
  }
  if (AGL[base]) return AGL[base];
  if (/^[A-Za-z]$/.test(base)) return base;
  let m = /^uni((?:[0-9A-F]{4})+)$/.exec(base);
  if (m) return utf16Hex(m[1]);
  m = /^u([0-9A-F]{4,6})$/.exec(base);
  if (m) { const cp = parseInt(m[1], 16); return cp <= 0x10ffff ? String.fromCodePoint(cp) : null; }
  m = /^([A-Za-z])(grave|acute|circumflex|tilde|dieresis|ring|cedilla|caron|macron|breve|dotaccent|ogonek|hungarumlaut|commaaccent)$/.exec(base);
  if (m) return (m[1] + ACCENTS[m[2]]).normalize('NFC');
  return null;
}

// ── fonts ───────────────────────────────────────────────────────────────────

// /W of a CIDFont → Map(cid → width in 1/1000 em)
function parseW(w) {
  const out = new Map();
  if (isNull(w) || !w.isArray()) return out;
  const n = w.length;
  for (let i = 0; i < n;) {
    const first = numOf(w.get(i));
    if (first === null) break;
    const b = w.get(i + 1);
    if (!isNull(b) && b.isArray()) {
      const m = b.length;
      for (let j = 0; j < m; j++) out.set(first + j, numOf(b.get(j)) ?? 0);
      i += 2;
    } else {
      const last = numOf(b), width = numOf(w.get(i + 2));
      if (last === null || width === null) break;
      for (let c = first; c <= last && c - first <= 0xffff; c++) out.set(c, width);
      i += 3;
    }
  }
  return out;
}

const isSpace = s => /^\s+$/u.test(s);

// The glyph name a standard-encoded character goes by (for CFF lookups).
const NAME_OF = new Map();
for (const [n, s] of Object.entries(AGL)) if (!NAME_OF.has(s)) NAME_OF.set(s, n);
const glyphNameOf = s => (/^[A-Za-z]$/.test(s) ? s : NAME_OF.get(s))
  ?? (() => { const d = s.normalize('NFD'); if (d.length === 2) { const acc = Object.entries(ACCENTS).find(([, m]) => m === d[1]); if (acc) return d[0] + acc[0]; } return null; })();

// Does the embedded font program draw anything for this glyph? A subset made
// by emptying the glyphs it does not need (Word, MuPDF, Acrobat) keeps them
// as empty outlines; a CFF subset drops them.
function programOf(hb, fileObj) {
  if (!hb || !fileObj) return null;
  let blob = null, face = null, font = null;
  try {
    blob = new hb.Blob(streamBytes(fileObj));
    face = new hb.Face(blob, 0);
    font = new hb.Font(face);
    const maxp = face.referenceTable('maxp');
    const numGlyphs = maxp && maxp.length >= 6 ? (maxp[4] << 8) | maxp[5] : 0;
    if (!numGlyphs) { font.destroy(); face.destroy(); blob.destroy(); return null; }
    const inked = gid => { if (gid === undefined || gid >= numGlyphs) return false; const e = font.glyphExtents(gid); return !!e && (e.width !== 0 || e.height !== 0); };
    const destroy = () => {
      try { font.destroy(); } catch {}
      try { face.destroy(); } catch {}
      try { blob.destroy(); } catch {}
    };
    return { face, font, numGlyphs, inked, destroy };
  } catch {
    try { font?.destroy(); } catch {}
    try { face?.destroy(); } catch {}
    try { blob?.destroy(); } catch {}
    return null;
  }
}

// One font dictionary → { ref, subtype, baseFont, subset, embedded, fontFile,
// encoding, toUnicode, chars: Map(char → width/1000), declaredBy, inked }.
// `chars` is the font's own statement of which characters it can show: for a
// subset (ABCDEF+Name) exactly the characters the document used when the
// font was embedded — including characters that were removed later. `inked`
// (when the embedded program could be read) is the set of those characters
// whose glyph actually has an outline: the subset's true alphabet, spaces
// aside. With `hb` (the harfbuzzjs module) the program is read.
export function readFont(f, ref = null, { hb = null } = {}) {
  const subtype = nameOf(f.get('Subtype'));
  const baseFont = nameOf(f.get('BaseFont')) || '';
  const rec = { ref, subtype, baseFont, subset: SUBSET_TAG.test(baseFont), embedded: false, fontFile: null,
                encoding: null, toUnicode: false, chars: new Map(), declaredBy: null };
  let holder = f;
  if (subtype === 'Type0') {
    const d = f.get('DescendantFonts');
    const d0 = !isNull(d) && d.isArray() && d.length ? d.get(0) : null;
    if (d0 && !d0.isNull()) {
      holder = d0;
      rec.cidSubtype = nameOf(d0.get('Subtype'));
      const db = nameOf(d0.get('BaseFont'));
      if (db) { rec.descendant = db; if (SUBSET_TAG.test(db)) rec.subset = true; }
    }
    const enc = f.get('Encoding');
    rec.encoding = nameOf(enc) || (!isNull(enc) && enc.isStream() ? 'embedded CMap' : null);
  } else {
    const enc = f.get('Encoding');
    if (nameOf(enc)) rec.encoding = nameOf(enc);
    else if (!isNull(enc) && enc.isDictionary())
      rec.encoding = (nameOf(enc.get('BaseEncoding')) || 'builtin') + (enc.get('Differences').isArray() ? '+Differences' : '');
  }
  const fd = holder.get('FontDescriptor');
  if (!isNull(fd) && fd.isDictionary()) {
    for (const k of ['FontFile', 'FontFile2', 'FontFile3'])
      if (fd.get(k).isStream()) { rec.embedded = true; rec.fontFile = k === 'FontFile3' ? `FontFile3/${nameOf(fd.get(k).get('Subtype')) || '?'}` : k; }
    const fname = nameOf(fd.get('FontName'));
    if (fname && SUBSET_TAG.test(fname)) rec.subset = true;
    const cs = strOf(fd.get('CharSet'));
    if (cs) rec.charSet = cs.split('/').filter(Boolean);
  }
  if (subtype === 'Type3') rec.embedded = true;

  let toUni = null;
  const tu = f.get('ToUnicode');
  if (!isNull(tu) && tu.isStream()) {
    try { toUni = parseToUnicode(streamBytes(tu)); rec.toUnicode = true; } catch { toUni = null; }
  }

  const put = (s, width) => {
    if (!s || NON_CHAR.test(s)) return;
    if (!rec.chars.has(s)) rec.chars.set(s, width);
  };
  const fileObj = !isNull(fd) && fd.isDictionary()
    ? ['FontFile2', 'FontFile3'].map(k => fd.get(k)).find(o => !isNull(o) && o.isStream()) : null;
  const fileSub = fileObj ? nameOf(fileObj.get('Subtype')) : null;
  rec.inked = null;
  const ink = (s, yes) => { if (!s || NON_CHAR.test(s)) return; if (yes || isSpace(s)) rec.inked.add(s); };

  if (subtype === 'Type0') {
    const W = parseW(holder.get('W'));
    const DW = numOf(holder.get('DW')) ?? 1000;
    if (toUni) {
      for (const [cid, s] of toUni) put(s, W.get(cid) ?? DW);
      rec.declaredBy = 'ToUnicode+W';
      // CID → glyph: Identity, or the CIDToGIDMap stream (TrueType-based CIDFonts only)
      const prog = rec.cidSubtype === 'CIDFontType2' ? programOf(hb, fileObj) : null;
      if (prog) {
        try {
          const map = holder.get('CIDToGIDMap');
          let gidOf = cid => cid;
          if (!isNull(map) && map.isStream()) {
            const b = streamBytes(map);
            gidOf = cid => (2 * cid + 1 < b.length ? (b[2 * cid] << 8) | b[2 * cid + 1] : undefined);
          }
          rec.inked = new Set();
          for (const [cid, s] of toUni) ink(s, prog.inked(gidOf(cid)));
          rec.programGlyphs = prog.numGlyphs;
        } finally {
          prog.destroy();
        }
      }
    }
  } else if (subtype !== 'Type3' || toUni) {
    const first = numOf(f.get('FirstChar')) ?? 0;
    const widths = f.get('Widths');
    const n = !isNull(widths) && widths.isArray() ? widths.length : 0;
    const enc = f.get('Encoding');
    let base = nameOf(enc) || (!isNull(enc) && enc.isDictionary() ? nameOf(enc.get('BaseEncoding')) : null)
      || (subtype === 'TrueType' ? 'WinAnsiEncoding' : 'StandardEncoding');
    const diff = new Map();
    const d = !isNull(enc) && enc.isDictionary() ? enc.get('Differences') : null;
    if (d && !d.isNull() && d.isArray()) {
      let code = 0;
      for (let i = 0, m = d.length; i < m; i++) {
        const item = d.get(i);
        if (item.isNumber()) code = item.asNumber();
        else if (item.isName()) diff.set(code++, item.asName());
      }
    }
    const charSet = rec.charSet ? new Set(rec.charSet) : null;
    const prog = programOf(hb, fileObj);
    try {
      if (prog) rec.inked = new Set();
      for (let i = 0; i < n; i++) {
        const code = first + i, width = numOf(widths.get(i)) ?? 0;
        let s = toUni?.get(code);
        const gname = diff.get(code);
        if (s === undefined) s = gname !== undefined ? glyphNameToUnicode(gname) : baseEncodingChar(base, code);
        if (!s) continue;
        if (width <= 0 && !isSpace(s)) continue;            // a code the font does not draw
        if (charSet && gname !== undefined && !charSet.has(gname)) continue;
        put(s, width);
        if (prog) {
          let gid;
          if (fileSub === 'Type1C' || fileSub === 'OpenType') {
            const nm = gname ?? glyphNameOf(s);
            gid = nm ? prog.font.glyphFromName(nm) : undefined;
          }
          if (gid === undefined) gid = prog.font.nominalGlyph(code) ?? prog.font.nominalGlyph(0xf000 + code) ?? prog.font.nominalGlyph(s.codePointAt(0));
          ink(s, prog.inked(gid));
        }
      }
      if (prog) rec.programGlyphs = prog.numGlyphs;
    } finally {
      prog?.destroy();
    }
    if (charSet && !prog) rec.inked = new Set([...rec.chars.keys()]);
    rec.declaredBy = toUni ? 'ToUnicode+Widths' : `Widths+${diff.size ? 'Differences' : base}`;
  }
  return rec;
}

// The characters a font can draw: the verified set when the program was read,
// else what its tables declare.
export const alphabetOf = rec => rec.inked ?? new Set(rec.chars.keys());

// Visit every resource dictionary a page reaches (Form XObjects, patterns,
// Type3 fonts and annotation appearances included), once each.
export function forEachResources(doc, visit) {
  const seen = new Set();
  const walk = (res, depth) => {
    if (isNull(res) || depth > 16 || !res.isDictionary()) return;
    const n = objNum(res);
    if (n !== null) { if (seen.has(n)) return; seen.add(n); }
    visit(res);
    for (const key of ['XObject', 'Pattern']) {
      const dict = res.get(key);
      if (isNull(dict) || !dict.isDictionary()) continue;
      dict.forEach(x => {
        const xn = objNum(x);
        if (xn !== null) { if (seen.has(`x${xn}`)) return; seen.add(`x${xn}`); }
        walk(x.get('Resources'), depth + 1);
      });
    }
    const fonts = res.get('Font');
    if (!isNull(fonts) && fonts.isDictionary())
      fonts.forEach(f => { if (nameOf(f.get('Subtype')) === 'Type3') walk(f.get('Resources'), depth + 1); });
  };
  const appearance = (ap, depth) => {
    if (isNull(ap)) return;
    if (ap.isStream()) walk(ap.get('Resources'), depth);
    else if (ap.isDictionary()) ap.forEach(v => appearance(v, depth + 1));
  };
  const pages = doc.countPages();
  for (let i = 0; i < pages; i++) {
    const page = doc.findPage(i);
    walk(page.getInheritable('Resources'), 0);
    const annots = page.get('Annots');
    if (!isNull(annots) && annots.isArray())
      annots.forEach(a => appearance(a.get('AP'), 0));
  }
}

// Every font the pages use, one record per font dictionary.
export function collectFonts(doc, { hb = null } = {}) {
  const fonts = new Map();
  let anon = 0;
  forEachResources(doc, res => {
    const dict = res.get('Font');
    if (isNull(dict) || !dict.isDictionary()) return;
    dict.forEach(f => {
      if (isNull(f) || !f.isDictionary()) return;
      const ref = objNum(f);
      const key = ref ?? `direct${anon++}`;
      if (fonts.has(key)) return;
      try { fonts.set(key, readFont(f, ref, { hb })); }
      catch (e) { fonts.set(key, { ref, baseFont: nameOf(f.get('BaseFont')) || '', error: String(e?.message || e), chars: new Map(), inked: null }); }
    });
  });
  return [...fonts.values()];
}

// The name MuPDF gives a loaded font (fz_font name: at most 31 characters).
export const fontKey = name => String(name || '').replace(/-Identity-[HV]$/, '').slice(0, 31);

// ── metadata ────────────────────────────────────────────────────────────────

export function docInfo(doc) {
  const info = doc.getTrailer().get('Info');
  const out = {};
  if (isNull(info) || !info.isDictionary()) return out;
  info.forEach((v, k) => {
    const s = strOf(v) ?? nameOf(v) ?? numOf(v);
    if (s !== null && s !== '') out[k] = typeof s === 'string' && s.length > 300 ? `${s.slice(0, 300)}…` : s;
  });
  return out;
}

export function xmpInfo(doc) {
  const md = doc.getTrailer().get('Root', 'Metadata');
  if (isNull(md) || !md.isStream()) return null;
  let text;
  try { text = new TextDecoder('utf-8').decode(streamBytes(md)); } catch { return { bytes: null }; }
  const one = re => { const m = re.exec(text); return m ? m[1].replace(/<[^>]+>/g, '').trim().slice(0, 300) : null; };
  const history = /<xmpMM:History>([\s\S]*?)<\/xmpMM:History>/.exec(text);
  const agents = [...text.matchAll(/stEvt:softwareAgent(?:="|>)([^"<]+)/g)].map(m => m[1].trim());
  return {
    bytes: text.length,
    creatorTool: one(/<xmp:CreatorTool>([\s\S]*?)<\/xmp:CreatorTool>/) ?? one(/xmp:CreatorTool="([^"]*)"/),
    producer: one(/<pdf:Producer>([\s\S]*?)<\/pdf:Producer>/) ?? one(/pdf:Producer="([^"]*)"/),
    creator: one(/<dc:creator>([\s\S]*?)<\/dc:creator>/),
    title: one(/<dc:title>([\s\S]*?)<\/dc:title>/),
    documentId: one(/<xmpMM:DocumentID>([\s\S]*?)<\/xmpMM:DocumentID>/) ?? one(/xmpMM:DocumentID="([^"]*)"/),
    historyEvents: history ? (history[1].match(/<rdf:li/g) || []).length : 0,
    softwareAgents: [...new Set(agents)].slice(0, 10),
  };
}

// The document's own words about itself: { key: text } of the properties and
// the XMP metadata that say what it is about.
export function subjectTexts(doc) {
  const out = {};
  const info = docInfo(doc);
  for (const k of ['Title', 'Subject', 'Keywords']) if (typeof info[k] === 'string') out[k] = info[k];
  const md = doc.getTrailer().get('Root', 'Metadata');
  if (isNull(md) || !md.isStream()) return out;
  let xml;
  try { xml = new TextDecoder('utf-8').decode(streamBytes(md)); } catch { return out; }
  const entity = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  for (const [key, tag] of [['Title', 'dc:title'], ['Subject', 'dc:description'], ['Keywords', 'pdf:Keywords'], ['Keywords', 'dc:subject']]) {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml) || new RegExp(`\\s${tag}="([^"]*)"`).exec(xml);
    const text = m && m[1].replace(/<[^>]+>/g, ' ').replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => { try { return String.fromCodePoint(parseInt(n, x ? 16 : 10)); } catch { return ' '; } })
      .replace(/&(\w+);/g, (_, e) => entity[e] ?? ' ').trim();
    if (text && !(out[key] || '').includes(text)) out[out[key] ? `XMP ${key}` : key] = text;
  }
  return out;
}

// ── revisions ───────────────────────────────────────────────────────────────

// Byte offsets just past every %%EOF marker, and whether the file is linearized.
export function revisionMarkers(bytes) {
  const ends = [];
  const pat = [0x25, 0x25, 0x45, 0x4f, 0x46];          // %%EOF
  outer: for (let i = 0; i + 5 <= bytes.length; i++) {
    for (let k = 0; k < 5; k++) if (bytes[i + k] !== pat[k]) continue outer;
    let e = i + 5;
    while (e < bytes.length && (bytes[e] === 0x0d || bytes[e] === 0x0a)) e++;
    ends.push(e);
  }
  const head = latin1(bytes.subarray(0, Math.min(bytes.length, 2048)));
  return { eofEnds: ends, linearized: /\/Linearized\s/.test(head) };
}

// ── annotations, forms, attachments, scripts, layers, thumbnails ─────────────

export function annotations(doc) {
  const out = [];
  const pages = doc.countPages();
  for (let i = 0; i < pages; i++) {
    const annots = doc.findPage(i).get('Annots');
    if (isNull(annots) || !annots.isArray()) continue;
    annots.forEach(a => {
      if (isNull(a) || !a.isDictionary()) return;
      const rect = a.get('Rect');
      const r = !isNull(rect) && rect.isArray() && rect.length === 4 ? [0, 1, 2, 3].map(k => numOf(rect.get(k)) ?? 0) : null;
      const qp = a.get('QuadPoints');
      const quads = [];
      if (!isNull(qp) && qp.isArray()) {
        const vals = []; qp.forEach(v => vals.push(numOf(v) ?? 0));
        for (let k = 0; k + 8 <= vals.length; k += 8) quads.push(vals.slice(k, k + 8));
      }
      const contents = strOf(a.get('Contents'));
      const subtype = nameOf(a.get('Subtype'));
      const act = a.get('A');
      const uri = subtype === 'Link'
        ? ((!isNull(act) && act.isDictionary() ? strOf(act.get('URI')) : null) ?? strOf(a.get('URI')))
        : null;
      out.push({ page: i + 1, subtype, rect: r, quads,
                 contentsLength: contents ? contents.length : 0, hasOverlayText: !!strOf(a.get('OverlayText')),
                 uriLength: uri ? uri.length : 0, mailto: uri ? /^mailto:/i.test(uri.trim()) : false,
                 author: !!strOf(a.get('T')) });
    });
  }
  return out;
}

export function formFields(doc) {
  const fields = doc.getTrailer().get('Root', 'AcroForm', 'Fields');
  let total = 0, withValue = 0;
  const seen = new Set();
  const visit = (f, depth) => {
    if (isNull(f) || depth > 32) return;
    const n = objNum(f);
    if (n !== null) { if (seen.has(n)) return; seen.add(n); }
    total++;
    const v = f.get('V');
    if (!isNull(v) && ((v.isString() && v.asString()) || (v.isName() && v.asName() !== 'Off'))) withValue++;
    const kids = f.get('Kids');
    if (!isNull(kids) && kids.isArray()) kids.forEach(k => visit(k, depth + 1));
  };
  if (!isNull(fields) && fields.isArray()) fields.forEach(f => visit(f, 0));
  return { total, withValue };
}

export function attachments(doc) {
  try {
    const files = doc.getEmbeddedFiles();
    return Object.keys(files).map(name => {
      const fs = files[name];
      const ef = fs.get('EF', 'F');
      const size = !isNull(ef) ? numOf(ef.get('Params', 'Size')) ?? numOf(ef.get('Length')) : null;
      return { name, size };
    });
  } catch { return []; }
}

export function scripts(doc) {
  const root = doc.getTrailer().get('Root');
  let count = 0;
  const js = root.get('Names', 'JavaScript');
  if (!isNull(js)) count++;
  const oa = root.get('OpenAction');
  if (!isNull(oa) && oa.isDictionary() && nameOf(oa.get('S')) === 'JavaScript') count++;
  if (!isNull(root.get('AA'))) count++;
  return count;
}

export function layers(doc) {
  const oc = doc.getTrailer().get('Root', 'OCProperties');
  if (isNull(oc)) return { total: 0, hidden: 0 };
  const ocgs = oc.get('OCGs'), off = oc.get('D', 'OFF');
  return { total: !isNull(ocgs) && ocgs.isArray() ? ocgs.length : 0, hidden: !isNull(off) && off.isArray() ? off.length : 0 };
}

export function thumbnails(doc) {
  const pages = [];
  for (let i = 0, n = doc.countPages(); i < n; i++)
    if (!isNull(doc.findPage(i).get('Thumb'))) pages.push(i + 1);
  return pages;
}

// Text a tagged PDF keeps in its structure tree (/ActualText, /Alt, /E):
// it survives a redaction of the page content unless the tree is cleaned too.
export function structureText(doc, maxNodes = 200000) {
  const root = doc.getTrailer().get('Root', 'StructTreeRoot');
  if (isNull(root)) return { tagged: false, entries: 0, chars: 0 };
  let entries = 0, chars = 0, nodes = 0;
  const seen = new Set();
  const stack = [root];
  while (stack.length && nodes < maxNodes) {
    const node = stack.pop();
    if (isNull(node)) continue;
    const n = objNum(node);
    if (n !== null) { if (seen.has(n)) continue; seen.add(n); }
    if (node.isArray()) { node.forEach(k => stack.push(k)); continue; }
    if (!node.isDictionary()) continue;
    nodes++;
    for (const key of ['ActualText', 'Alt', 'E']) {
      const s = strOf(node.get(key));
      if (s) { entries++; chars += s.length; }
    }
    const kids = node.get('K');
    if (!isNull(kids)) stack.push(kids);
  }
  return { tagged: true, entries, chars, truncated: nodes >= maxNodes };
}

// Objects in the cross-reference table that nothing reaches from the trailer.
// A stream among them that holds text operators is text the pages no longer
// show but the file still carries.
export function orphans(doc, { maxObjects = 60000 } = {}) {
  const total = doc.countObjects();
  if (total > maxObjects) return { checked: false, total };
  const reached = new Set();
  const stack = [doc.getTrailer()];
  let steps = 0;
  while (stack.length && steps < 4 * maxObjects) {
    steps++;
    const o = stack.pop();
    if (isNull(o)) continue;
    if (o.isIndirect()) {
      const n = o.asIndirect();
      if (reached.has(n)) continue;
      reached.add(n);
    }
    if (o.isArray() || o.isDictionary()) o.forEach(v => { if (!isNull(v) && (v.isIndirect() || v.isArray() || v.isDictionary())) stack.push(v); });
  }
  let unreachable = 0, textStreams = 0;
  for (let n = 1; n < total; n++) {
    if (reached.has(n)) continue;
    const o = doc.newIndirect(n);
    let r;
    try { r = o.resolve(); } catch { continue; }
    if (isNull(r)) continue;
    if (r.isDictionary() && (['XRef', 'ObjStm'].includes(nameOf(r.get('Type'))) || !isNull(r.get('Linearized')))) continue;
    unreachable++;
    if (r.isStream()) {
      try {
        const s = latin1(streamBytes(r).subarray(0, 200000));
        if (/\bBT\b[\s\S]*?(\bTj\b|\bTJ\b|\b'\B)[\s\S]*?\bET\b/.test(s)) textStreams++;
      } catch { /* undecodable stream */ }
    }
  }
  return { checked: true, total, unreachable, textStreams };
}
