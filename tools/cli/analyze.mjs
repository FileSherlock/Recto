// analyze.mjs — one pass over a PDF for the command-line tools: how it was
// made, what it carries besides the visible page, and every page walked once
// (handed to `onPage` while it is loaded, for the audit's per-bar work).

import { collectFonts, alphabetOf, fontKey, docInfo, xmpInfo, subjectTexts, revisionMarkers, annotations, formFields,
         attachments, scripts, layers, thumbnails, structureText, orphans } from './pdf-objects.mjs';
import { walkPage, pageKind } from './page-walk.mjs';
import { finding, rank } from './findings.mjs';
import { redactorSignals, redactorTool } from './redactor.mjs';
import { addWords, coveredText, offPageText, bookmarkTitles, inlineTexts, unseenWords } from './hidden-copies.mjs';
import { encodedLines, encodedCopy } from './encoded-text.mjs';

export { redactorSignals, redactorTool };

export class CliError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// "1-3,7" → [1, 2, 3, 7] within 1..n; null = every page.
export function parsePages(spec, n) {
  if (spec == null || spec === true || spec === '') return null;
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)?)?\s*$/.exec(part);
    if (!m) throw new CliError('USAGE', `cannot read page range "${part}"`);
    const a = Number(m[1]), b = m[2] !== undefined ? Number(m[2]) : (part.includes('-') ? n : a);
    for (let p = Math.max(1, a); p <= Math.min(n, b); p++) out.add(p);
  }
  if (!out.size) throw new CliError('USAGE', `no page of 1..${n} in "${spec}"`);
  return [...out].sort((x, y) => x - y);
}

export function openPdf(mupdf, bytes) {
  let doc;
  try { doc = mupdf.Document.openDocument(bytes, 'application/pdf'); }
  catch (e) { throw new CliError('NOT_PDF', `MuPDF cannot open the file as a PDF: ${e?.message || e}`); }
  if (doc.needsPassword()) { doc.destroy(); throw new CliError('PASSWORD', 'the PDF is password-protected'); }
  if (!doc.isPDF()) { doc.destroy(); throw new CliError('NOT_PDF', 'not a PDF document'); }
  return doc;
}

const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? x : Number(x.toFixed(d)));

// The accents a subsetter keeps as parts of composed glyphs: most fonts draw
// «ü» as «u» plus «¨», so a subset that shows «ü» holds a «¨» it never shows.
const SPACING = { '\u0300': '`', '\u0301': '´', '\u0302': 'ˆ', '\u0303': '˜', '\u0304': '¯', '\u0306': '˘', '\u0307': '˙',
                  '\u0308': '¨', '\u030A': '˚', '\u030B': '˝', '\u030C': 'ˇ', '\u0327': '¸', '\u0328': '˛' };
function partsOf(shown) {
  const parts = new Set();
  for (const c of shown) {
    const d = [...c.normalize('NFD')];
    if (d.length < 2) continue;
    for (const m of d.slice(1)) { parts.add(m); if (SPACING[m]) parts.add(SPACING[m]); }
    if (d.includes('\u0302')) parts.add('^');
    if (d.includes('\u0303')) parts.add('~');
    if (d[0] === 'i') parts.add('ı');
    if (d[0] === 'j') parts.add('ȷ');
  }
  return parts;
}

// The tool that made the PDF, from what it says and how it set the text.
export function producerPath({ info, xmp, gridShare, gridSamples, kinds, ocrPages, pageCount, fonts }) {
  const said = [info.Producer, info.Creator, xmp?.producer, xmp?.creatorTool].filter(Boolean).join(' | ');
  const evidence = [];
  let path = 'unknown';
  const rules = [
    [/Print To PDF/i, 'ms_print_to_pdf'], [/Microsoft.{0,3}\s*(Word|Office)/i, 'ms_word_export'],
    [/LibreOffice|OpenOffice/i, 'libreoffice_export'], [/Skia|Chrom/i, 'chromium_print'], [/Quartz|macOS|Mac OS X/i, 'macos_quartz'],
    [/pdfTeX|LuaTeX|XeTeX|dvipdfm/i, 'tex'], [/Distiller|PDFMaker/i, 'adobe_distiller'], [/Ghostscript/i, 'ghostscript'],
    [/iText|PDFsharp|ReportLab|wkhtmltopdf|Prince|FOP/i, 'pdf_library'],
  ];
  for (const [re, p] of rules) if (re.test(said)) { path = p; evidence.push(`producer/creator: ${said.slice(0, 160)}`); break; }
  if (gridSamples >= 50 && gridShare >= 0.9) {
    evidence.push(`${Math.round(100 * gridShare)} % of glyph origins sit on the 600-dpi grid (multiples of 0.12 pt): a GDI printer driver laid the text out`);
    if (path === 'unknown') path = 'gdi_printer_600dpi';
  }
  if (fonts.some(f => /^CIDFont\+F\d+$/.test(f.name))) {
    evidence.push('font names CIDFont+F1, F2 …: the naming of Microsoft Print to PDF');
    if (path === 'unknown') path = 'ms_print_to_pdf';
  }
  if (fonts.some(f => /^BCD[A-Z]EE\+/.test(f.name))) {
    evidence.push('subset tags BCDEEE+, BCDFEE+ …: the naming of Microsoft Office\'s own PDF export');
    if (path === 'unknown') path = 'ms_word_export';
  }
  const scans = (kinds.scan || 0) + (kinds.scan_ocr || 0) + (kinds.scan_text || 0);
  const ocr = ocrPages ?? (kinds.scan_ocr || 0);
  if (scans && scans >= 0.8 * pageCount) {
    evidence.push(`${scans} of ${pageCount} pages are a single page-sized image${ocr ? `, ${ocr} with an invisible OCR text layer` : ''}`);
    path = ocr ? 'scan_with_ocr' : 'scan';
  }
  if (/Acrobat/i.test(said) || (xmp?.softwareAgents || []).some(a => /Acrobat/i.test(a))) evidence.push('Adobe Acrobat handled the file');
  return { path, producer: info.Producer ?? xmp?.producer ?? null, creator: info.Creator ?? xmp?.creatorTool ?? null, evidence };
}

// Analyse a PDF. `pages` limits the per-page work (fonts and the document
// checks always see the whole file); `onPage({ number, page, walk, kind,
// redactAnnots })` runs for each of those pages while it is loaded.
export function analyzeDocument({ mupdf, hb = null, bytes, pages = null, lang = 'en', onPage = null, deep = true }) {
  const doc = openPdf(mupdf, bytes);
  try {
    const pageCount = doc.countPages();
    const selected = new Set(parsePages(pages, pageCount) ?? Array.from({ length: pageCount }, (_, i) => i + 1));
    const info = docInfo(doc);
    const xmp = xmpInfo(doc);
    const marks = revisionMarkers(bytes);
    const versions = doc.countVersions();
    const fonts = collectFonts(doc, { hb });
    const fontIndex = new Map();      // the name MuPDF gives a loaded font → its record
    for (const f of fonts)
      for (const name of [f.baseFont, f.descendant])
        if (name && !fontIndex.has(fontKey(name))) fontIndex.set(fontKey(name), f);
    const annots = annotations(doc);

    // every page walked once (or only selected pages in fast triage mode)
    const allWalked = deep || pages == null || selected.size === pageCount;
    const seen = new Map();
    const kinds = {};
    const sizes = new Map();
    let gridHits = 0, gridSamples = 0, ocrPages = 0;
    const perPage = [], encoded = new Map(), words = new Set(), covered = new Map(), offPage = new Map();
    for (let i = 0; i < pageCount; i++) {
      const number = i + 1;
      if (!allWalked && !selected.has(number)) continue;
      let page = null;
      try {
        page = doc.loadPage(i);
        const walk = walkPage(mupdf, page);
        let hasInvisible = false;
        for (const g of walk.glyphs) {
          const k = fontKey(g.font);
          if (!seen.has(k)) seen.set(k, new Set());
          seen.get(k).add(g.c);
          if (g.mode === 'invisible' || g.mode === 'clip') hasInvisible = true;
          if ((g.mode === 'fill' || g.mode === 'stroke') && g.horizontal) {
            const r = Math.round(g.size * 100) / 100;
            sizes.set(r, (sizes.get(r) || 0) + 1);
            if (gridSamples < 20000) { gridSamples++; const q = g.x / 0.12; if (Math.abs(q - Math.round(q)) < 0.01) gridHits++; }
          }
        }
        encoded.set(number, encodedLines(walk.glyphs));
        addWords(words, walk.glyphs);
        const obscured = onPage && selected.has(number) ? new Set() : null;
        const under = coveredText(walk, obscured), off = offPageText(walk, obscured);
        if (under >= 3) covered.set(number, under);
        if (off >= 3) offPage.set(number, off);
        const kind = pageKind(walk);
        kinds[kind] = (kinds[kind] || 0) + 1;
        if (kind.startsWith('scan') && hasInvisible) ocrPages++;
        if (selected.has(number)) {
          const [bx, by] = walk.bounds;
          if (onPage) {
            const t = page.getTransform();
            const toPage = (x, y) => [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]];
            const boxesOf = a => {
              const quads = a.quads.length ? a.quads : (a.rect ? [[a.rect[0], a.rect[3], a.rect[2], a.rect[3], a.rect[0], a.rect[1], a.rect[2], a.rect[1]]] : []);
              return quads.map(q => {
                const pts = [0, 2, 4, 6].map(k => toPage(q[k], q[k + 1]));
                return [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
              });
            };
            const redactAnnots = annots.filter(a => a.page === number && a.subtype === 'Redact').flatMap(boxesOf);
            const linkAnnots = annots.filter(a => a.page === number && a.subtype === 'Link' && a.uriLength > 0)
              .flatMap(a => boxesOf(a).map(rect => ({ rect, uriLength: a.uriLength, mailto: a.mailto })));
            onPage({ number, page, walk, kind, redactAnnots, linkAnnots, fonts: fontIndex, obscured });
          }
          perPage.push({
            number, kind, glyphs: walk.glyphs.length, width: round(walk.width), height: round(walk.height),
            ...((bx || by) ? { origin: [round(bx), round(by)] } : {}),
          });
        }
      } catch (e) {
        if (e instanceof CliError) throw e;
        // A partial audit cannot clear a release. Avoid quoting PDF content
        // that an engine exception might include in its message.
        throw new CliError('PAGE_ERROR', `could not analyze page ${number}`);
      } finally {
        page?.destroy();
      }
    }

    // fonts: what each declares, what the pages show, what is left over
    const scanPages = (kinds.scan || 0) + (kinds.scan_ocr || 0) + (kinds.scan_text || 0);
    const fontsOut = fonts.map(f => {
      const shown = seen.get(fontKey(f.baseFont)) || seen.get(fontKey(f.descendant)) || new Set();
      const alphabet = alphabetOf(f);
      const emptied = f.inked && f.programGlyphs ? f.programGlyphs - f.inked.size : 0;
      const subset = !!f.subset || (!!f.inked && f.programGlyphs > 50 && f.inked.size < 0.5 * f.programGlyphs);
      const parts = partsOf(shown);
      const residue = (subset && allWalked) ? [...alphabet].filter(c => !shown.has(c) && !parts.has(c) && !/\s/u.test(c)).sort() : [];
      return {
        name: f.baseFont, type: f.subtype, cidType: f.cidSubtype ?? null, embedded: !!f.embedded, program: f.fontFile ?? null,
        subset, subsetEvidence: f.subset ? 'tag' : (subset ? 'empty glyphs' : null), encoding: f.encoding ?? null,
        toUnicode: !!f.toUnicode, declaredBy: f.declaredBy ?? null, declaredChars: f.chars.size,
        alphabetVerified: !!f.inked, alphabet: subset ? [...alphabet].sort().join('') : null,
        programGlyphs: f.programGlyphs ?? null, emptiedGlyphs: emptied || null,
        shownChars: shown.size, residue: residue.join(''), error: f.error,
      };
    });

    // the document checks
    const findings = [];
    const add = (code, data, opts = {}) => findings.push(finding(code, data, { lang, ...opts }));
    const redact = annots.filter(a => a.subtype === 'Redact');
    if (redact.length) add('UNAPPLIED_REDACTION', { count: redact.length, pages: [...new Set(redact.map(a => a.page))] });
    if (versions > 1) add('PRIOR_REVISIONS', { versions });
    const copy = encodedCopy(encoded);
    if (copy) add('ENCODED_COPY', copy, copy.kind === 'image' || copy.kind === 'unknown' ? { severity: 'medium' } : {});
    const countOf = m => ({ characters: [...m.values()].reduce((s, n) => s + n, 0), pages: [...m.keys()].slice(0, 20) });
    if (covered.size) add('COVERED_TEXT', countOf(covered));
    if (offPage.size) add('OFF_PAGE_TEXT', countOf(offPage));
    // what the file says elsewhere, held against what its pages say
    const compare = texts => (allWalked ? unseenWords(texts, words) : null);
    const marksOf = bookmarkTitles(doc), unseenMarks = compare(marksOf);
    if (marksOf.length && unseenMarks !== 0) add('BOOKMARKS', { entries: marksOf.length, unseen: unseenMarks });
    const residueGroups = new Map();
    for (const f of fontsOut) {
      if (!f.residue) continue;
      const key = `${f.name}\0${f.residue}`;
      residueGroups.set(key, { font: f.name, characters: f.residue, copies: (residueGroups.get(key)?.copies || 0) + 1 });
    }
    for (const g of residueGroups.values()) {
      const data = { font: g.font, characters: g.characters, scanPages };
      if (g.copies > 1) data.copies = g.copies;
      add('FONT_SUBSET_RESIDUE', data, { font: g.font });
    }
    const orph = deep ? orphans(doc) : { checked: false };
    if (orph.checked && orph.textStreams) add('ORPHAN_TEXT_STREAMS', { count: orph.textStreams });
    const struct = structureText(doc);
    const inline = struct.entries || !deep ? [] : inlineTexts(doc).filter(t => compare([t]) !== 0);
    if (struct.entries) add('STRUCTURE_TEXT', { entries: struct.entries, chars: struct.chars });
    else if (inline.length) add('STRUCTURE_TEXT', { entries: inline.length, chars: inline.reduce((s, t) => s + t.length, 0) });
    const withText = annots.filter(a => a.contentsLength > 0 && !['Link', 'Widget'].includes(a.subtype));
    if (withText.length) add('ANNOTATION_TEXT', { count: withText.length, chars: withText.reduce((s, a) => s + a.contentsLength, 0) });
    const files = attachments(doc);
    if (files.length) add('ATTACHMENTS', { count: files.length, names: files.map(f => f.name).slice(0, 10) });
    const lay = layers(doc);
    if (lay.hidden) add('HIDDEN_LAYERS', lay);
    const thumbs = thumbnails(doc);
    if (thumbs.length) add('THUMBNAILS', { pages: thumbs.slice(0, 20) });
    const form = formFields(doc);
    if (form.withValue) add('FORM_VALUES', form);
    const metaKeys = Object.keys(info).filter(k => !['Producer', 'Creator', 'CreationDate', 'ModDate', 'Trapped'].includes(k));
    const subject = subjectTexts(doc);
    for (const k of Object.keys(subject)) if (!metaKeys.includes(k)) metaKeys.push(k);
    if (metaKeys.length) add('METADATA', { keys: metaKeys, unseen: compare(Object.values(subject)) });
    if (xmp?.historyEvents) add('XMP_HISTORY', { events: xmp.historyEvents, agents: xmp.softwareAgents });
    const js = scripts(doc);
    if (js) add('JAVASCRIPT', { count: js });
    if (ocrPages) add('OCR_LAYER', { pages: ocrPages });
    findings.sort((a, b) => rank(a.severity) - rank(b.severity));

    const fontSizes = [...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([sizePt, glyphs]) => ({ sizePt, glyphs }));
    const gridShare = gridSamples ? gridHits / gridSamples : 0;
    const signals = redactorSignals(doc);
    return {
      pdf: { version: doc.getVersion?.() ?? null, pages: pageCount, objects: doc.countObjects(), versions, eofMarkers: marks.eofEnds.length,
             linearized: marks.linearized, encrypted: !doc.getTrailer().get('Encrypt').isNull(), repaired: doc.wasRepaired() },
      producer: producerPath({ info, xmp, gridShare, gridSamples, kinds, ocrPages, pageCount, fonts: fontsOut }),
      redactor: redactorTool({ info, xmp, signals, redactAnnotCount: redact.length, lang }),
      metadata: { info, xmp },
      pages: { count: pageCount, kinds, checked: perPage.length, list: perPage },
      text: { fontSizes, grid600Share: round(gridShare, 3), gridSamples },
      fonts: fontsOut,
      annotations: Object.entries(annots.reduce((m, a) => { m[a.subtype] = (m[a.subtype] || 0) + 1; return m; }, {})).map(([subtype, count]) => ({ subtype, count })),
      attachments: files, layers: lay, thumbnails: thumbs, forms: form, structure: struct, orphans: orph, scripts: js,
      findings,
      _marks: marks,
      _signals: signals,
    };
  } finally {
    doc.destroy();
  }
}
