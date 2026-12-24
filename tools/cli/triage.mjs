// triage.mjs — fast zero-text-reading vulnerability triage for a redacted PDF.
//
// Pure ES module with no node:fs or DOM access so it runs identically in
// recto-cli (single file or directory batch mode) and in a browser Web Worker. Never quotes or stores visible prose, anchor characters,
// overlay text, hidden text, metadata titles/authors, link URIs or candidates.

import { auditDocument } from './audit.mjs';

export function summarizeTriage({ result, bars, summary, warnings = [] }) {
  const realBars = bars.filter(b => !b.design);
  const cleanMeasurable = realBars.filter(b => !b.hiddenText && b.measurement !== null);
  // Invisible OCR is selectable too. "invisible" counts glyphs, including
  // on bars that also cover ordinary printed text.
  const textUnderBars = realBars.filter(b => b.hiddenText?.characters > 0);
  const linkBars = realBars.filter(b => !!b.linkUnderBar);
  const imageBars = realBars.filter(b => b.imageUnderBar);
  const unapplied = realBars.filter(b => b.source === 'redact_annotation');
  const lowBars = cleanMeasurable.filter(b => b.vertical?.lowBar);
  const residueFonts = result.fonts.filter(f => f.residue && f.residue.length > 0);
  const widthIntact = cleanMeasurable.length > 0;
  const vulnerable = widthIntact || textUnderBars.length > 0 || imageBars.length > 0 || linkBars.length > 0 || unapplied.length > 0;

  return {
    summary: {
      overall: summary.overall,
      vulnerable,
      widthIntact,
      textUnderBar: textUnderBars.length > 0,
      imageUnderBar: imageBars.length > 0,
      linkUnderBar: linkBars.length > 0,
      unappliedRedactions: unapplied.length > 0,
      fontSubsetResidue: residueFonts.length > 0,
    },
    redactor: result.redactor,
    producer: {
      path: result.producer.path,
      producer: result.producer.producer,
      creator: result.producer.creator,
    },
    counts: {
      totalPages: result.pdf.pages,
      pagesChecked: result.pages.checked,
      totalBars: realBars.length,
      vectorBars: realBars.filter(b => b.source === 'vector').length,
      rasterBars: realBars.filter(b => b.source === 'raster').length,
      cleanWidthMeasurableBars: cleanMeasurable.length,
      neighbourAnchoredBars: cleanMeasurable.filter(b => b.measurement.method === 'neighbours').length,
      boxEdgeBars: cleanMeasurable.filter(b => b.measurement.method === 'box_edges').length,
      lowBars: lowBars.length,
      textUnderBars: textUnderBars.length,
      embeddedFonts: result.fonts.filter(f => f.embedded).length,
      residueFonts: residueFonts.length,
    },
    sampleBars: cleanMeasurable.slice(0, 5).map(b => ({
      id: b.id,
      page: b.page,
      source: b.source,
      rect: b.rect,
      widthPt: b.widthPt,
      heightPt: b.heightPt,
      font: b.line?.font ?? null,
      sizePt: b.line?.sizePt ?? null,
      vertical: b.vertical,
      measurement: b.measurement,
    })),
    warnings: [...new Set(warnings)].slice(0, 10),
  };
}

export function triageDocument({ mupdf, hb, MaskCore, bytes, pages = null, lang = 'en', warnings = [] }) {
  const audited = auditDocument({
    mupdf,
    hb,
    MaskCore,
    bytes,
    pages,
    lang,
    words: null,
    noContext: true,
    fast: true,
  });
  return summarizeTriage({ ...audited, warnings });
}
