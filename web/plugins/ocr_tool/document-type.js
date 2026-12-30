// Infer the layout from the first lines, the document:source event,
// the page rule and the fraction of fixed-width letters. These clues
// determine whether margins or character counts can constrain a width.
//
// OCRDocumentType.judge({ top, source, rule, fixed }) returns
// { kind, by, browser }. kind is mail, word, typed, page or null.
// An email header takes priority even when Word laid out the text.
// by names the word processor when known. browser means the observed
// positions fit browser printing. The file need not identify a browser.
// window.ocrDocumentType exposes the result to other plugins.
(function (root) {
  'use strict';
  const LABEL = /^\W{0,3}(from|to|cc|bcc|sent|date|subject|reply-to|importance|attachments)\s*:/i;
  const TOP = 6, FIXED = 0.9;
  // rules whose pen moves in steps of a screen's pixel: a browser's (engine/producer-rule.js)
  const STEPPED = new Set(['plain', 'words', 'rounded', 'pairs', 'links']);

  function judge({ top = [], source = null, rule = null, fixed = 0 } = {}) {
    const lines = top.filter(t => /[\p{L}\p{N}]/u.test(t || '')).slice(0, TOP), labels = lines.filter(t => LABEL.test(t)).length;
    const by = source?.source === 'word' ? source.writer || 'Word' : null, browser = !by && STEPPED.has(rule);
    const kind = labels >= 2 && LABEL.test(lines[0]) ? 'mail' : source?.source === 'word' ? 'word' : fixed >= FIXED ? 'typed' : rule ? 'page' : null;
    return { kind, by, browser };
  }
  root.OCRDocumentType = { judge, LABEL };
  if (typeof window === 'undefined' || !window.PDFHooks) return;

  let source = null;
  window.PDFHooks.on('document:opening', () => { source = null; });
  window.PDFHooks.on('document:source', found => { source = found; });
  // The first page with text speaks for the document; its reader's lines, else
  // the PDF's own. → judge's verdict, or null while nothing is read
  window.ocrDocumentType = function () {
    if (typeof utbState === 'undefined') return null;
    const text = utbState.boxes.filter(b => (b.type === 'ocr' || b.type === 'embedded') && b.text?.trim());
    if (!text.length) return null;
    const page = Math.min(...text.map(b => b.page)), here = text.filter(b => b.page === page), read = here.filter(b => b.type === 'ocr'), lines = [];
    for (const b of (read.length ? read : here).sort((p, q) => p.y - q.y || p.x - q.x)) {
      const last = lines.at(-1);
      if (last && Math.abs(last.y - b.y) < 0.5 * b.h) last.boxes.push(b); else if (lines.length < TOP) lines.push({ y: b.y, boxes: [b] }); else break;
    }
    const letters = read.reduce((n, b) => n + b.text.length, 0), one = read.reduce((n, b) => n + (/^cour|mono/i.test(b.ocr?.font || '') ? b.text.length : 0), 0);
    let rule = null;
    try { if (read.length && typeof hvPageRule === 'function') rule = hvPageRule(page).rule(false) || hvPageRule(page).rule(true); } catch { /* no law learned yet */ }
    return judge({ top: lines.map(l => l.boxes.sort((p, q) => p.x - q.x).map(b => b.text).join(' ')), source, rule, fixed: letters ? one / letters : 0 });
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
