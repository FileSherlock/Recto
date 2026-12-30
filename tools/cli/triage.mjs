// Identify the redaction tool and check for measurable widths and
// text, images or links under bars. The audit reads page glyphs.
// Never include visible prose, anchor characters, overlay or hidden
// text, titles, authors, link addresses or candidate words in the
// triage result. This includes warnings. The result can name the
// producer and creator software.
//
// Keep this module free of DOM and `node:fs` calls so it runs in both
// the browser worker and the CLI.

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
