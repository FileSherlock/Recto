// redactor.mjs — identifies the tool that drew or applied redactions in a PDF.
//
// Combines three independent signal layers so identification survives metadata
// stripping or re-saving:
//   1. Byte-level Form XObject structures left behind by redaction engines
//      (Adobe Acrobat's `0 TL` and +0.5-pt BBox-to-cm offset, Pdftools /
//      3-Heights `wspe_X*` / 2.5-mm padded forms, PDF-XChange `Fm*` negated
//      BBox direct fills, macOS Quartz 1.5-pt inset forms, Apryse / PDFTron
//      90°-rotated forms);
//   2. Per-bar baseline & glyph-origin geometry (such as Adobe Acrobat's
//      distinctive 1-pt downward and 1-pt leftward bar shift);
//   3. Producer / Creator / XMP softwareAgent strings when still present.

import { isNull, nameOf, numOf, objNum, streamBytes, latin1, forEachResources } from './pdf-objects.mjs';

export const REDACTOR_LABELS = {
  adobe_acrobat:          { en: 'Adobe Acrobat',                 de: 'Adobe Acrobat' },
  pdf_xchange:            { en: 'PDF-XChange Editor',            de: 'PDF-XChange Editor' },
  macos_quartz_redact:    { en: 'macOS Preview (Quartz)',        de: 'macOS Vorschau (Quartz)' },
  quartz_or_pdftron:      { en: 'macOS Quartz / PDFTron',        de: 'macOS Quartz / PDFTron' },
  pdftools_3heights:      { en: 'Pdftools / 3-Heights',          de: 'Pdftools / 3-Heights' },
  apryse_pdftron:         { en: 'Apryse / PDFTron',              de: 'Apryse / PDFTron' },
  foxit_pdf_editor:       { en: 'Foxit PDF Editor',              de: 'Foxit PDF Editor' },
  tungsten_power_pdf:     { en: 'Tungsten / Kofax Power PDF',    de: 'Tungsten / Kofax Power PDF' },
  nitro_pdf:              { en: 'Nitro PDF Pro',                 de: 'Nitro PDF Pro' },
  opentext_brava:         { en: 'OpenText Brava!',               de: 'OpenText Brava!' },
  foiaxpress_imaging:     { en: 'FOIAXpress / Imaging SDK',      de: 'FOIAXpress / Imaging SDK' },
  relativity_redact:      { en: 'Relativity Redact',             de: 'Relativity Redact' },
  gdpicture:              { en: 'GdPicture.NET',                 de: 'GdPicture.NET' },
  nutrient_pspdfkit:      { en: 'Nutrient / PSPDFKit',           de: 'Nutrient / PSPDFKit' },
  itext_pdfsweep:         { en: 'iText pdfSweep',                de: 'iText pdfSweep' },
  mupdf_redactor:         { en: 'MuPDF / PyMuPDF',               de: 'MuPDF / PyMuPDF' },
  sejda_sambox:           { en: 'Sejda / SAMBox',                de: 'Sejda / SAMBox' },
  libreoffice_redact:     { en: 'LibreOffice Redact',            de: 'LibreOffice Redact' },
  inline_vector_redactor: { en: 'Inline vector redactor (0 pt)', de: 'Inline-Vektorschwärzer (0 pt)' },
  vector_redactor:        { en: 'Vector PDF redactor',           de: 'Vektor-PDF-Schwärzer' },
  naive_overlay:          { en: 'Cosmetic overlay (unredacted)', de: 'Kosmetisches Overlay (ungeschwärzt)' },
  unapplied_redact_marks: { en: 'Unapplied /Redact marks',       de: 'Nicht angewandte /Redact-Markierungen' },
  raster_burn_in:         { en: 'Rasterized burn-in',            de: 'Gerasterte Schwärzung' },
  unknown:                { en: 'Unknown',                       de: 'Unbekannt' },
};

export function redactorLabel(tool, lang = 'en') {
  const rec = REDACTOR_LABELS[tool] || REDACTOR_LABELS.unknown;
  return rec[lang === 'de' ? 'de' : 'en'];
}

function numArr(o, len) {
  if (isNull(o) || !o.isArray() || o.length !== len) return null;
  const out = [];
  for (let i = 0; i < len; i++) {
    const v = numOf(o.get(i));
    if (v === null) return null;
    out.push(v);
  }
  return out;
}

// Structural Form-XObject fingerprints left behind by PDF redaction engines,
// readable even after document metadata is wiped or rewritten by another tool.
export function redactorSignals(doc) {
  const counts = {
    adobeForm0TL: 0,
    adobeFormHalfPt: 0,
    quartzInset15: 0,
    pdftoolsWspe: 0,
    pdfXChangeForm: 0,
    pdftronRotatedForm: 0,
    xcObjects: 0,
  };
  const seenStreams = new Set();
  const seenKeyObjs = new Set();

  forEachResources(doc, res => {
    const xo = res.get('XObject');
    if (isNull(xo) || !xo.isDictionary()) return;
    xo.forEach((x, rawKey) => {
      const key = String(rawKey || '');
      const id = objNum(x);
      const keyTag = id !== null ? `${key}#${id}` : null;
      if (!keyTag || !seenKeyObjs.has(keyTag)) {
        if (keyTag) seenKeyObjs.add(keyTag);
        if (/^XC\d+$/.test(key)) counts.xcObjects++;
      }

      if (isNull(x) || nameOf(x.get('Subtype')) !== 'Form' || !x.isStream()) {
        if (/^wspe_X\d+$/.test(key) && (id === null || !seenStreams.has(id))) {
          if (id !== null) seenStreams.add(id);
          counts.pdftoolsWspe++;
        }
        return;
      }
      if (id !== null) {
        if (seenStreams.has(id)) return;
        seenStreams.add(id);
      }
      if (/^wspe_X\d+$/.test(key)) {
        counts.pdftoolsWspe++;
        return;
      }

      const bbox = numArr(x.get('BBox'), 4);
      const mat = numArr(x.get('Matrix'), 6) ?? [1, 0, 0, 1, 0, 0];
      let s = '';
      try { s = latin1(streamBytes(x).subarray(0, 512)).trim().replace(/\s+/g, ' '); }
      catch { return; }
      if (!s) return;

      const [bx0, by0] = bbox ?? [null, null];
      const [m0, m1, m2, m3, me, mf] = mat;
      const negBBoxMat = bbox !== null && (Math.abs(bx0) > 0.5 || Math.abs(by0) > 0.5)
        && Math.abs(m0 - 1) < 0.01 && Math.abs(m3 - 1) < 0.01
        && Math.abs(me + bx0) < 0.04 && Math.abs(mf + by0) < 0.04;
      const identMat = Math.abs(m0 - 1) < 0.01 && Math.abs(m3 - 1) < 0.01
        && Math.abs(me) < 0.01 && Math.abs(mf) < 0.01;
      const drawsFilledRect = /\b0 0 m\b[\s\S]*?\bf\*?\b/.test(s) || /\bre\s+f\*?\b/.test(s);

      // Adobe Acrobat: starts Form XObject with `0 TL` and draws a filled bar path (before any optional overlay label).
      if (/^0 TL\b/.test(s) && drawsFilledRect && !/^0 TL\b[^f]*\bBT\b/.test(s)) {
        counts.adobeForm0TL++;
        return;
      }
      if (negBBoxMat) {
        const cm = /\b1 0 0 1 ([\d.-]+) ([\d.-]+) cm\b/.exec(s);
        if (cm && drawsFilledRect
            && Math.abs((Number(cm[1]) - bx0) - 0.5) < 0.04 && Math.abs((Number(cm[2]) - by0) - 0.5) < 0.04) {
          counts.adobeFormHalfPt++;
          return;
        }
        if (/^Fm\d+$/.test(key) && !/\bcm\b/.test(s)
            && /^(?:0 g|[\d.]+ [\d.]+ [\d.]+ rg|[\d.]+ [\d.]+ [\d.]+ [\d.]+ k) ([\d.-]+) ([\d.-]+) (?:[\d.]+ [\d.]+ re f\*?|[\d.-]+ [\d.-]+ l\b|m\b)/.test(s)) {
          counts.pdfXChangeForm++;
          return;
        }
      }
      if (bbox !== null && Math.abs(bx0) < 0.01 && Math.abs(by0) < 0.01 && identMat
          && /^0 g 1\.5 1\.5 m [\d.]+ 1\.5 l [\d.]+ [\d.]+ l 1\.5 [\d.]+ l 1\.5 1\.5 l f\b/.test(s)) {
        counts.quartzInset15++;
        return;
      }
      if (bbox !== null && identMat) {
        const re = /^1 1 1 RG 0 0 0 rg ([\d.-]+) ([\d.-]+) [\d.]+ [\d.]+ re f\b/.exec(s);
        if (re && Math.abs((Number(re[1]) - bx0) - 7.09) < 0.25) {
          counts.pdftoolsWspe++;
          return;
        }
      }
      if (bbox !== null && Math.abs(bx0) < 0.01 && Math.abs(by0) < 0.01
          && Math.abs(m0) < 0.01 && Math.abs(m1 + 1) < 0.01 && Math.abs(m2 - 1) < 0.01
          && /\b0 m [\d.]+ [\d.]+ l 0 [\d.]+ l 0 0 l\b/.test(s)) {
        counts.pdftronRotatedForm++;
      }
    });
  });
  return counts;
}

const META_RULES = [
  [/Acrobat\s+Pro|Adobe\s+Acrobat\s+\d/i, 'adobe_acrobat'],
  [/PDF-XChange/i, 'pdf_xchange'],
  [/Foxit\s*(?:PDF|Phantom|SDK|Reader)/i, 'foxit_pdf_editor'],
  [/Power\s*PDF|Kofax|Tungsten\s*Automation|Nuance.*PDF|ScanSoft\s*PDF/i, 'tungsten_power_pdf'],
  [/Nitro\s*(?:PDF|Pro)|PDFpen/i, 'nitro_pdf'],
  [/PDFTron|Apryse/i, 'apryse_pdftron'],
  [/3-Heights.*Security|Pdftools\s+SDK/i, 'pdftools_3heights'],
  [/OpenText\s*Brava|Blazon|\bIGC\b/i, 'opentext_brava'],
  [/FOIAXpress|PrizmDoc|Snowbound|LEADTOOLS/i, 'foiaxpress_imaging'],
  [/Relativity|Milyli|Blackout/i, 'relativity_redact'],
  [/GdPicture/i, 'gdpicture'],
  [/PSPDFKit|Nutrient/i, 'nutrient_pspdfkit'],
  [/pdfSweep|modified using iText/i, 'itext_pdfsweep'],
  [/\b(?:Py)?MuPDF\b|\bfitz\b/i, 'mupdf_redactor'],
  [/SAMBox|Sejda/i, 'sejda_sambox'],
  [/Quartz PDFContext,\s*AppendMode/i, 'macos_quartz_redact'],
];

export function redactorTool({ info = {}, xmp = null, signals = null, redactAnnotCount = 0, bars = null, lang = 'en' }) {
  const de = lang === 'de';
  const msg = (enText, deText) => (de ? deText : enText);
  const said = [info.Producer, info.Creator, xmp?.producer, xmp?.creatorTool, ...(xmp?.softwareAgents || [])].filter(Boolean).join(' | ');
  const evidence = [];
  let tool = 'unknown', confidence = 'none';

  if (signals?.adobeForm0TL > 0) {
    tool = 'adobe_acrobat'; confidence = 'high';
    evidence.push(msg(
      `${signals.adobeForm0TL} Form XObject(s) start with "0 TL" and draw a 0.5-pt padded rectangle: Adobe Acrobat redaction`,
      `${signals.adobeForm0TL} Form-XObject(s) beginnen mit «0 TL» und zeichnen ein um 0,5 pt gepolstertes Rechteck (Adobe Acrobat)`,
    ));
  } else if (signals?.adobeFormHalfPt > 0) {
    tool = 'adobe_acrobat'; confidence = 'high';
    evidence.push(msg(
      `${signals.adobeFormHalfPt} Form XObject(s) carry Adobe Acrobat's +0.5-pt BBox-to-cm offset`,
      `${signals.adobeFormHalfPt} Form-XObject(s) zeigen Adobe Acrobats +0,5-pt-Versatz zwischen BBox und cm`,
    ));
  } else if (signals?.pdftoolsWspe > 0) {
    tool = 'pdftools_3heights'; confidence = 'high';
    evidence.push(msg(
      `${signals.pdftoolsWspe} wspe_X / 2.5-mm padded Form XObject(s): Pdftools / 3-Heights Security Shell`,
      `${signals.pdftoolsWspe} wspe_X- / 2,5-mm-gepolsterte Form-XObject(s) (Pdftools / 3-Heights Security Shell)`,
    ));
  } else if (signals?.pdfXChangeForm > 0) {
    tool = 'pdf_xchange'; confidence = 'high';
    evidence.push(msg(
      `${signals.pdfXChangeForm} Fm* Form XObject(s) with negated BBox matrix and direct fill: PDF-XChange Editor`,
      `${signals.pdfXChangeForm} Fm*-Form-XObject(s) mit negierter BBox-Matrix und Direktfüllung (PDF-XChange Editor)`,
    ));
  } else if (signals?.pdftronRotatedForm > 0 || (signals?.quartzInset15 > 0 && /PDFTron|Apryse/i.test(said))) {
    const n = (signals?.pdftronRotatedForm || 0) + (signals?.quartzInset15 || 0);
    tool = 'apryse_pdftron'; confidence = 'high';
    evidence.push(msg(
      `${n} Form XObject(s) with PDFTron/Apryse redaction geometry`,
      `${n} Form-XObject(s) mit PDFTron-/Apryse-Schwärzungsgeometrie`,
    ));
  } else if (signals?.quartzInset15 > 0) {
    const isMac = /Quartz|macOS|Mac OS X/i.test(said);
    tool = isMac ? 'macos_quartz_redact' : 'quartz_or_pdftron';
    confidence = isMac ? 'high' : 'medium';
    evidence.push(msg(
      `${signals.quartzInset15} Form XObject(s) draw a 1.5-pt inset rectangle inside BBox [0 0 W H]`,
      `${signals.quartzInset15} Form-XObject(s) zeichnen ein um 1,5 pt eingerücktes Rechteck in BBox [0 0 W H]`,
    ));
  }

  for (const [re, t] of META_RULES) {
    if (re.test(said)) {
      evidence.push(msg(
        `metadata names ${t}: ${said.slice(0, 140)}`,
        `Metadaten nennen ${t}: ${said.slice(0, 140)}`,
      ));
      if (tool === 'unknown') { tool = t; confidence = 'medium'; }
      break;
    }
  }

  if (Array.isArray(bars) && bars.length) {
    const vectorApplied = bars.filter(b => b.source === 'vector' && !b.hiddenText && !b.design);
    const lowOffset1 = vectorApplied.filter(b => b.vertical?.lowBar && b.measurement?.edgeOffsetPt === 1);
    const lowBars = vectorApplied.filter(b => b.vertical?.lowBar);
    const offset0Bars = vectorApplied.filter(b => b.measurement?.edgeOffsetPt === 0);
    const naiveBars = bars.filter(b => b.source === 'vector' && b.hiddenText && !b.hiddenText.invisible);
    const rasterBars = bars.filter(b => b.source === 'raster');

    if (lowOffset1.length > 0) {
      evidence.push(msg(
        `${lowOffset1.length} vector bar(s) sit ~1 pt low on the baseline and 1 pt left of the removed glyph origin (Adobe Acrobat's low bar geometry)`,
        `${lowOffset1.length} Vektorbalken sitzen ~1 pt tief auf der Grundlinie und 1 pt links des entfernten Zeichenursprungs (Adobe-Acrobat-Geometrie)`,
      ));
      if (tool === 'unknown') { tool = 'adobe_acrobat'; confidence = lowOffset1.length >= 2 ? 'high' : 'medium'; }
      else if (tool === 'adobe_acrobat') confidence = 'high';
    } else if (lowBars.length >= 2 && tool === 'unknown') {
      evidence.push(msg(
        `${lowBars.length} vector bar(s) sit unusually low relative to the text baseline`,
        `${lowBars.length} Vektorbalken sitzen auffällig tief relativ zur Textgrundlinie`,
      ));
      tool = 'adobe_acrobat'; confidence = 'medium';
    }

    if (tool === 'unknown') {
      if (redactAnnotCount > 0 && !vectorApplied.length) {
        tool = 'unapplied_redact_marks'; confidence = 'high';
        evidence.push(msg(
          `${redactAnnotCount} /Redact annotation(s) drawn and never applied`,
          `${redactAnnotCount} /Redact-Anmerkung(en) eingezeichnet und nicht angewandt`,
        ));
      } else if (vectorApplied.length > 0 && offset0Bars.length > 0) {
        tool = /LibreOffice/i.test(said) ? 'libreoffice_redact' : 'inline_vector_redactor';
        confidence = 'medium';
        evidence.push(msg(
          `${offset0Bars.length} inline vector bar(s) cut flush to glyph origin (0-pt offset, e.g. MuPDF/PyMuPDF/Foxit/SDK)`,
          `${offset0Bars.length} Inline-Vektorbalken bündig am Zeichenursprung geschnitten (0-pt-Versatz, z. B. MuPDF/PyMuPDF/Foxit/SDK)`,
        ));
      } else if (vectorApplied.length > 0) {
        tool = 'vector_redactor'; confidence = 'low';
        evidence.push(msg(
          `${vectorApplied.length} applied vector redaction bar(s)`,
          `${vectorApplied.length} angewandte Vektor-Schwärzungsbalken`,
        ));
      } else if (naiveBars.length > 0) {
        tool = 'naive_overlay'; confidence = 'high';
        evidence.push(msg(
          `${naiveBars.length} dark rectangle(s) drawn over selectable text without removing it`,
          `${naiveBars.length} dunkle Rechtecke über auswählbaren Text gezeichnet, ohne ihn zu entfernen`,
        ));
      } else if (rasterBars.length > 0) {
        tool = 'raster_burn_in'; confidence = 'medium';
        evidence.push(msg(
          `${rasterBars.length} burnt-in black bar(s) on scanned/rasterized pages`,
          `${rasterBars.length} eingebrannte schwarze Balken auf gescannten/gerasterten Seiten`,
        ));
      }
    }
  } else if (tool === 'unknown' && redactAnnotCount > 0) {
    tool = 'unapplied_redact_marks'; confidence = 'high';
    evidence.push(msg(
      `${redactAnnotCount} /Redact annotation(s) drawn and never applied`,
      `${redactAnnotCount} /Redact-Anmerkung(en) eingezeichnet und nicht angewandt`,
    ));
  }

  return { tool, label: redactorLabel(tool, lang), confidence, evidence };
}
