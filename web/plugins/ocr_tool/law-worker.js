// Estimate the producer's layout rules in a separate worker. This keeps
// the UI responsive and frees the OCR worker to read the next page.
// Recto owns this adapter. The engine script comes from tol0.
//
// producerMetrics compares rounded PDF widths with font advances, with
// and without kerning. A size search to 5e-6 can score each certified
// word about 130 times per hypothesis. Cost grows with the square of the
// word length. Only the compact line entries and kerning table are needed.
//
// On the startup Courier page (65 lines, about 4,900 glyphs), each search
// took about a second, even during cache replay. Skipping searches that
// cannot win cut this to about 12 ms for that page. Other sizes can still
// require the full search.
//
// In:  { type: 'init', script: url }                  load engine/render.js
//      { type: 'learn', id, lines, opts }             producerMetrics' own arguments
// Out: { type: 'ready' }
//      { type: 'law', id, metrics }                   producerMetrics' result (its Maps survive the clone)
//      { type: 'error', id, message }                 id null: the engine script failed to load
'use strict';

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      importScripts(m.script);
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', id: null, message: 'engine script: ' + (err?.message || err) });
    }
    return;
  }
  if (m.type !== 'learn') return;
  try {
    self.postMessage({ type: 'law', id: m.id, metrics: OCRRender.producerMetrics(m.lines, m.opts) });
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};
