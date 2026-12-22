// document-type.js — what kind of document is open, as far as its text says.
// Who laid a page decides what can be measured on it: a browser breaks lines
// where they are full and leaves their ends ragged, Word may fill them up to an
// edge, and a typewriter's letters are all as wide as each other. Whoever
// measures or guesses text asks here (window.ocrDocumentType).
//
//   OCRDocumentType.judge({ top, source, rule, fixed }) → { kind, by, browser }
//     top     the first lines of the first page, text only
//     source  what a plugin that knows word processors found ('document:source'
//             on the bus): { source: 'word' | null, writer }
//     rule    the rule the page's lines are laid by (hypothesis-view.js
//             hvPageRule), or null
//     fixed   the share of the letters set in a face of one width
//     kind    'mail'        it starts with an e-mail's header
//             'word'        Word laid its lines
//             'typed'       a typewriter face throughout
//             'page'        laid in whole lines, by a browser or the like
//             null          nothing says
//     by      the word processor that laid the lines, in words, or null
//     browser its lines are laid the way a browser prints a page (no file says
//             who made it; the pens do)
//
// An e-mail printed from Word's mail program is an e-mail first: its header
// says what stands under a bar. DOM-free up to the last function; the node
// tests load this very file.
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
