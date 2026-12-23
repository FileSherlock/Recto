// unified-text-box.js
// Single source-of-truth data model for all text on the page.
// Replaces etvState.spans[] and state.redactions[] with one array.

let _utbIdCounter = 0;
function nextUtbId() { return `utb-${++_utbIdCounter}`; }

// The typography glyph positions depend on: family, style, size and letter
// spacing — what a box's measured positions were measured under.
function utbFaceOf(box) {
  return { fontFamily: box.fontFamily, bold: !!box.bold, italic: !!box.italic, sizePt: +box.sizePt,
    letterSpacing: +box.letterSpacing || 0 };
}
// Are the box's measured per-character positions still the positions of the
// face it is set in? Bold glyphs at regular pens overlap; a larger size at the
// old pens collides. When this is false every renderer lays the text afresh
// from box.x.
function utbFaceChanged(box) {
  const f = box.baseFace;
  if (!f) return false;
  return !(f.fontFamily === box.fontFamily && f.bold === !!box.bold && f.italic === !!box.italic &&
    Math.abs(f.sizePt - box.sizePt) < 0.005 && Math.abs((f.letterSpacing || 0) - (+box.letterSpacing || 0)) < 1e-9);
}
// Did the user choose a kerning that is not the page's? Measured positions
// embody the page's kerning (or its absence); a box that must show the other
// one is laid afresh. The page's kerning comes from the same guarded seam the
// renderer asks (window.utbAutoKerning); unknown counts as "not kerned".
function utbUserKerning(box) {
  if (box.kerningAuto) return false;
  let page = false;
  try { const k = window.utbAutoKerning?.(box); if (typeof k === 'boolean') page = k; } catch { /* plugin's problem */ }
  return !!box.kerning !== page;
}
function utbCharsValid(box) {
  return !!box.baseCharPositions?.length && !utbFaceChanged(box) && !utbUserKerning(box);
}
window.utbFaceOf = utbFaceOf;
window.utbFaceChanged = utbFaceChanged;
window.utbUserKerning = utbUserKerning;
window.utbCharsValid = utbCharsValid;

class UnifiedTextBox {
  constructor(data) {
    this.id = data.id || nextUtbId();
    this.type = data.type || 'embedded'; // 'embedded' | 'ocr' | 'redaction' | 'harfbuzz'
    this.page = data.page || 1;
    this.text = data.text || '';
    this.lineId = data.lineId || null;

    // Spatial (document pixel space — 816×1056 base)
    this.x = data.x || 0;
    this.y = data.y || 0;
    this.w = data.w || 0;
    this.h = data.h || 0;

    // Typography
    this.fontFamily = data.fontFamily || 'Times New Roman';
    // Font size is stored ONLY in points (the canonical unit). It is converted
    // to image px exactly once, at SVG render time (GEO.docPtToPx in
    // svg-renderer.js). There is no separate px field.
    this.sizePt = data.sizePt || 12;
    // The size the PDF states for its own text, where sizePt was snapped to
    // the document's (10.56 for 10.5 pt written by Word); null otherwise.
    this.statedPt = data.statedPt || null;
    this.bold = data.bold || false;
    this.italic = data.italic || false;
    this.underline = data.underline || false;
    this.strikethrough = data.strikethrough || false;
    this.letterSpacing = data.letterSpacing || 0;
    this.color = data.color || null;  // null = per-type default
    // The text colour's opacity, % (100 = solid). A story box keeps it per
    // character instead (StoryCore's `opacity`).
    this.opacity = data.opacity ?? 100;
    // A colour for the label chosen by a plugin that judged it (a matcher's
    // page-pixel verdict on a redaction's name), null = the type's colour;
    // the user's own `color` always wins over it.
    this.labelColor = data.labelColor || null;
    // Where a label narrower than its box sits: 'left' (default) or 'right' —
    // a plugin that knows which edge of a redaction box is the hidden name's
    // exact edge aligns the label to it. Only a box laid afresh (no measured
    // character positions) follows it.
    this.labelAlign = data.labelAlign || null;

    // Kerning. `kerning` is always the EFFECTIVE boolean every reader uses
    // (SVG fontKerning, width requests, a pixel renderer). `kerningAuto` says
    // nobody chose it yet: an analysis plugin that knows how the page's
    // producer laid its text may then set it (window.utbAutoKerning, see
    // svg-renderer.js); the toolbar's Kerning box clears the flag for good.
    // A caller that passes `kerning` explicitly has chosen.
    this.kerning = !!data.kerning;
    this.kerningAuto = data.kerningAuto ?? (data.kerning === undefined || data.kerning === null);
    this.defaultSpaceWidth = data.defaultSpaceWidth ?? true; // true = use native font spacing
    this.spaceWidth = data.spaceWidth || null;               // manual override (used when defaultSpaceWidth is false)
    this.nativeSpaceWidth = data.nativeSpaceWidth || null;   // cached HarfBuzz natural space advance
    this.nativeSpaceKey = data.nativeSpaceKey || null;       // …measured for this face, size and kerning (toolbar.js)

    // Per-character positioning: [{c, x, w}] offsets relative to box.x
    this.baseCharPositions = data.baseCharPositions || null;
    // …which were measured under ONE typography. They stop applying the
    // moment the box's family, style, size or letter spacing no longer is that
    // one, or the user asks for a kerning the page did not have
    // (utbCharsValid), and apply again if the user goes back.
    this.baseFace = data.baseFace || utbFaceOf(this);
    // Where the program that set the line put these characters, when a plugin
    // found out: px from box.x, one per character of baseCharPositions, finer
    // than a page's pixels show them. Text is drawn there; what compares with
    // the page's pixels keeps the measured positions.
    this.laidCharX = data.laidCharX || null;

    // Micro-typography: index → delta px (overrides applied on top of baseCharPositions)
    this.charAdvances = data.charAdvances || {};

    // Redaction-only fields
    this.widths = data.widths || {};  // candidate → pixel width
    this.labelText = data.labelText || '';
    this.tolerance = data.tolerance ?? 3;
    this.manualLabel = data.manualLabel || false;
    // How the hidden name was written: false as typed, true in capitals,
    // 'first' / 'last' with only that name in capitals (utbApplyCase)
    this.uppercase = data.uppercase || false;

    // Per-box name-format settings + derived candidate list. Populated by
    // whichever plugin owns matching; null when none is installed (nothing in
    // text_tool or the core reads them).
    this.nameSettings = data.nameSettings || null;
    this.candidates = data.candidates || null;

    // Render font override (e.g. 'times.ttf') — null = use fontFamily
    this.renderFont = data.renderFont || null;

    // Layout: when true the box auto-sizes its width to the rendered text on
    // every render and draws no manual resize handles (used by manually-added
    // text boxes). Extracted spans keep their real width (false).
    this.autoWidth = data.autoWidth || false;

    // Artistic and Frame text (Affinity's two kinds of text object): a box
    // with a textMode carries its text as a story — paragraphs of runs, each
    // with its own character and paragraph attributes (story-core.js) — and
    // is drawn and edited by story-render.js / story-edit.js. 'artistic' sizes
    // itself to its text; 'frame' wraps its text inside x/y/w/h, in
    // `frame`'s columns and insets. null = a plain one-line box. The plain
    // fields above (text, fontFamily, sizePt, …) follow the story's first
    // character for every reader that does not know stories (storySync).
    this.textMode = data.textMode || null;      // null | 'artistic' | 'frame'
    this.story = data.story || null;
    this.frame = data.frame || null;            // overrides of StoryCore.FRAME_DEFAULTS
  }
}


// ── Global State ──────────────────────────────────────────────

const utbState = {
  boxes: [],          // UnifiedTextBox[]
  selectedId: null,   // id of currently selected box
  microTypoId: null,  // id of box in micro-typography mode
  microTypoCharIdx: null,
  editingId: null,    // id of box in inline-text-edit mode

  addBox(data) {
    const box = data instanceof UnifiedTextBox ? data : new UnifiedTextBox(data);
    this.boxes.push(box);
    return box;
  },

  getBox(id) {
    return this.boxes.find(b => b.id === id) || null;
  },

  removeBox(id) {
    const idx = this.boxes.findIndex(b => b.id === id);
    if (idx !== -1) this.boxes.splice(idx, 1);
  },

  updateBox(id, patch) {
    const box = this.getBox(id);
    if (box) Object.assign(box, patch);
    return box;
  },

  getPageBoxes(pageNum) {
    return this.boxes.filter(b => b.page === pageNum);
  },

  reset() {
    this.boxes = [];
    this.selectedId = null;
    this.microTypoId = null;
    this.microTypoCharIdx = null;
    this.editingId = null;
  },
};


// ── Conversion helpers ────────────────────────────────────────

/**
 * Convert an embedded-text span (embedded_text_viewer's extract.js) to UnifiedTextBox.
 * Span schema: {page, text, x, y, w, h, fontSize, sizePt, font, flags,
 *               lineId, chars:[{c,x,w}], fontWeight, fontStyle, ...}
 */
function spanToUnified(span) {
  const font = span.font || '';
  const isBold = /bold/i.test(font) || span.fontWeight === 'bold' || !!(span.flags & 16);
  const isItalic = /italic|oblique/i.test(font) || span.fontStyle === 'italic' || !!(span.flags & 2);

  return new UnifiedTextBox({
    type: 'embedded',
    page: span.page,
    text: span.text,
    lineId: span.lineId || null,
    x: span.x, y: span.y, w: span.w, h: span.h,
    fontFamily: normUtbFont(font) || 'Times New Roman',
    sizePt: span.sizePt || span.fontSize || 12,
    statedPt: span.statedPt || null,
    bold: isBold,
    italic: isItalic,
    letterSpacing: parseFloat(span.letterSpacing) || 0,
    color: span.color || null,
    baseCharPositions: span.chars?.length ? span.chars : null,
  });
}

// redactionToUnified() removed — redactions are now created natively as
// UnifiedTextBox instances; there is no legacy state.redactions[] to convert from.

/**
 * Normalize a raw PDF font name to a catalogue family (a CSS family the
 * @font-face rules from fonts.js draw with). The catalogue's aliases decide
 * ('TimesNewRomanPSMT' is Times New Roman, 'DejaVuSerif' is DejaVu Serif),
 * with one exception: the base-14 names — 'Times-Roman', 'Helvetica',
 * 'Courier' — map to the Windows faces set to their metrics (Times New
 * Roman, Arial, Courier New), not to MuPDF's URW faces the catalogue lists
 * them under. An OCR producer's text layer names those base-14 substitutes
 * for a page that was set in the Windows face (every scan of the corpus:
 * the reader finds Times New Roman and Courier New under a layer that says
 * Times-Roman and Courier), and the layer's boxes, and a box added beside
 * them, must show and measure in the page's face. MuPDF's own faces stay a
 * toolbar choice for a page MuPDF drew. The substring guesses fill in
 * before the catalogue has loaded or for a name it does not list. The
 * single implementation.
 */
const UTB_BASE14_TWIN = { 'Nimbus Roman': 'Times New Roman', 'Nimbus Sans': 'Arial', 'Nimbus Mono PS': 'Courier New' };
function normUtbFont(name) {
  if (!name) return '';
  const fromCatalog = window.FontCatalog?.familyForPdfName?.(name);
  if (fromCatalog) {
    const twin = UTB_BASE14_TWIN[fromCatalog];
    return twin && window.FontCatalog.has(twin) ? twin : fromCatalog;
  }
  const n = name.replace(/^[A-Z]{6}\+/, '').split(',')[0].trim();
  const lc = n.toLowerCase().replace(/[\s\-_]/g, '');
  if (lc.includes('times')) return 'Times New Roman';
  if (lc.includes('helvetica') || lc.includes('arial')) return 'Arial';
  if (lc.includes('courier')) return 'Courier New';
  if (lc.includes('verdana')) return 'Verdana';
  if (lc.includes('calibri')) return 'Calibri';
  if (lc.includes('segoe')) return 'Segoe UI';
  return n;
}

// ── Letter case ───────────────────────────────────────────────
// box.uppercase: false | true | 'first' | 'last'. A name is one or more
// whitespace-separated words; 'first' capitalises the first word, 'last' the
// last one ("Jane DOE"), true every word. The Settings panel's select speaks
// in '' | 'all' | 'first' | 'last'.
function utbApplyCase(text, mode) {
  if (!mode || typeof text !== 'string') return text;
  if (mode === true || mode === 'all') return text.toUpperCase();
  const parts = text.split(/(\s+)/);                      // words and the gaps between them
  const words = parts.map((p, i) => (i % 2 === 0 && p ? i : -1)).filter(i => i >= 0);
  if (!words.length) return text;
  const at = mode === 'first' ? words[0] : words[words.length - 1];
  parts[at] = parts[at].toUpperCase();
  return parts.join('');
}
const utbCaseValue = mode => (mode === true ? 'all' : mode === 'first' || mode === 'last' ? mode : '');
const utbCaseMode = value => (value === 'all' ? true : value === 'first' || value === 'last' ? value : false);
window.utbApplyCase = utbApplyCase;
window.utbCaseValue = utbCaseValue;
window.utbCaseMode = utbCaseMode;

// Expose globals
window.UnifiedTextBox = UnifiedTextBox;
window.utbState = utbState;
window.spanToUnified = spanToUnified;
window.normUtbFont = normUtbFont;


// ── Adapter functions for legacy consumers ────────────────────

// The page's own lines on a page — OCR-read lines and embedded spans —
// ranked by how accurately they measure the text on the page: a line the
// reader certified with letters (3) beats the PDF's embedded text layer (2),
// which beats an uncertified tolerant read (1); an unread placeholder band (0)
// has no text or face to offer. Layer visibility (hide-ocr-text /
// hide-embedded-text) never hides a line from snapping: on a file where OCR
// read only part of the page (or while an overlay is toggled off to see the
// page), a new box in an area OCR did certify still snaps to the accurate OCR
// line there, and falls back to the embedded line elsewhere.
const utbLineRank = b => b.type === 'ocr'
  ? (b.ocr?.unread ? 0 : (!b.ocr || (b.ocr.trusted ?? b.ocr.clean)) ? 3 : 1)
  : b.type === 'embedded' ? 2 : 0;

function utbShownLines(pageNum) {
  return utbState.boxes.filter(b => b.page === pageNum && utbLineRank(b) > 0);
}
// A row cut by redaction bars is several lines (a bold "To: " label, then a
// regular address): of `line`'s row and source, the one x is in, else the one
// nearest beside it.
function utbPieceAt(lines, line, x) {
  if (x == null) return line;
  const cy = line.y + line.h / 2, r = utbLineRank(line);
  const off = b => Math.max(0, b.x - x, x - (b.x + b.w));
  for (const b of lines)
    if (b.type === line.type && utbLineRank(b) === r && Math.abs(b.y + b.h / 2 - cy) < 1 && off(b) < off(line)) line = b;
  return line;
}

/**
 * The measured characters that say what space a line of the page was set
 * with: the line's own (box.baseCharPositions), or — a piece of a row cut by
 * redaction bars with no single space between two words of its own — every
 * piece of its row (its lineId) set in its face, each on its own
 * (StoryCore.lineSpace never counts across a cut; a bold "To:" label says
 * nothing of the regular address beside it). [] when no position says.
 */
function utbLinePieces(box) {
  const SC = globalThis.StoryCore;
  if (!box?.baseCharPositions?.length || !SC?.lineSpace) return [];
  const own = [box.baseCharPositions];
  if (SC.lineSpace(own) || !box.lineId) return own;
  const face = utbFaceOf(box), same = b => { const f = utbFaceOf(b); return f.fontFamily === face.fontFamily && f.bold === face.bold && f.italic === face.italic && Math.abs(f.sizePt - face.sizePt) < 0.005; };
  return utbState.boxes.filter(b => b.page === box.page && b.type === box.type && b.lineId === box.lineId && b.baseCharPositions?.length && same(b))
    .map(b => b.baseCharPositions);
}
// The space a line of the page was set with, in px, as the page's own
// glyphs take their room (StoryCore.lineSpace); null when no position says.
const utbLineSpace = box => globalThis.StoryCore?.lineSpace?.(utbLinePieces(box))?.space ?? null;

// What a box beside or over a line of the page takes from it: its face, style
// and size, its baseline (y / h, as computeBaseline reads them), where it
// starts (x: its first glyph's pen), the space it was set with (px, as the
// page's glyphs take their room) and the measured characters that say so,
// and where it goes on after a tab (tabs: the page x of each word after a
// tab's gap — a list label's, StoryCore.lineTabs).
const utbLineInfo = b => {
  const pieces = utbLinePieces(b);
  const SC = globalThis.StoryCore;
  return {
    x: b.x, y: b.y, h: b.h, w: b.w, lineId: b.lineId,
    font: b.fontFamily, bold: !!b.bold, italic: !!b.italic, sizePt: b.sizePt,
    pieces, space: SC?.lineSpace?.(pieces)?.space ?? null,
    tabs: b.baseCharPositions?.length && SC?.lineTabs ? SC.lineTabs(b.baseCharPositions).map(t => b.x + t.x) : [],
  };
};

/**
 * The tab stops that put text starting at x0 (a paragraph's left edge, page
 * px) on the words of `line` (a utbFindNearestLine / utbLineAt result) that
 * come after a tab: a left stop at each such word's x beyond x0, in pt from
 * x0 (a story paragraph's `tabs`) — the list label "2." typed, then a tab, and
 * "Evidence" starts where the page's does. [] when the line has no tab.
 */
function utbLineTabStops(line, x0) {
  return (line?.tabs || []).filter(t => t - x0 >= 1)
    .map(t => ({ pos: Math.round((t - x0) / GEO.docPxPerPt() * 1000) / 1000, align: 'left', leader: '' }));
}

/**
 * The desired word spacing (% of the face's space: a story paragraph's
 * wordSpacing) that lands text set in `face` on the words of `line` (a
 * utbFindNearestLine / utbLineAt result): the line's text laid in the face
 * by HarfBuzz — with the kerning, ligatures and letter spacing the text is
 * drawn with — against the page's word starts (StoryCore.lineSpace), so the
 * space is the one the line was set with in the face's own terms. 100 when
 * that is the face's own (StoryCore.wordSpacingFor) or nothing says.
 * face: { fontFamily, bold, italic, sizePt, kerning, ligatures, letterPx }
 */
async function utbLineWordSpacing(line, face) {
  const SC = globalThis.StoryCore;
  if (!line?.pieces?.length || !SC || typeof Shaping === 'undefined') return 100;
  const f = { family: face.fontFamily, bold: !!face.bold, italic: !!face.italic };
  let res = null, m = null;
  try {
    [res, m] = await Promise.all([
      Shaping.widths({ ...f, strings: line.pieces.map(chars => chars.map(ch => ch.c).join('')), size: face.sizePt, scale: GEO.docScale(),
        kerning: !!face.kerning, ligatures: !!face.ligatures }),
      Shaping.faceMetrics(f),
    ]);
  } catch { return 100; }
  if (!m) return 100;
  const own = SC.scaledMetrics(m, GEO.docPtToPx(face.sizePt)).space, letter = face.letterPx || 0;
  // each piece as the face sets it — one pen per character, or it says nothing
  const laid = new Map(line.pieces.map((chars, k) => {
    const set = res?.results?.[k]?.chars;
    return [chars, set?.length === chars.length ? { x: set.map((g, i) => g.x + letter * i), own } : null];
  }));
  const s = SC.lineSpace(line.pieces, chars => laid.get(chars));
  return s ? SC.wordSpacingFor(s.space, own, s.n) : 100;
}

/**
 * Find the nearest text line (OCR-read line or embedded span, preferring the
 * most accurate source on that row) to a point on a page — `at` is { x, y },
 * or a y alone — what a new box beside it takes.
 * Returns { x, y, h, w, lineId, font, bold, italic, sizePt, space, pieces,
 * tabs } (utbLineInfo) or null.
 */
function utbFindNearestLine(pageNum, at, threshold = 2.0) {
  const y = typeof at === 'object' ? at.y : at, x = typeof at === 'object' ? at.x : null;
  const pageBoxes = utbShownLines(pageNum);
  if (!pageBoxes.length) return null;

  let nearest = null;
  let minDist = Infinity;
  for (const b of pageBoxes) {
    const cy = b.y + b.h / 2;
    const d = Math.abs(cy - y);
    if (d < minDist || (nearest && d === minDist && utbLineRank(b) > utbLineRank(nearest))) {
      minDist = d; nearest = b;
    }
  }
  if (!nearest || minDist > nearest.h * threshold) return null;
  // On the row of `nearest`, prefer the most accurate source (certified OCR >
  // embedded > tolerant OCR) even if the embedded span's vertical midpoint sits
  // a fraction of a pixel closer to `y`.
  for (const b of pageBoxes) {
    const o = Math.min(nearest.y + nearest.h, b.y + b.h) - Math.max(nearest.y, b.y);
    if (o >= Math.min(nearest.h, b.h) * 0.5 && Math.abs((b.y + b.h / 2) - y) <= b.h * threshold &&
        utbLineRank(b) > utbLineRank(nearest)) {
      nearest = b;
    }
  }
  return utbLineInfo(utbPieceAt(pageBoxes, nearest, x));
}

/**
 * The line of the page a line of text sits on — `at` is { x, y, h }, the
 * text line's band and where it starts: the page line from the most accurate
 * source on that row whose band overlaps it the most, by half the smaller
 * height at least (of a row cut by redaction bars, the piece x is in, else
 * the one nearest beside it). Same shape as utbFindNearestLine; null when the
 * text is on no line of the page.
 */
function utbLineAt(pageNum, at) {
  const lines = utbShownLines(pageNum);
  let best = null, bestRank = 0, most = 0;
  for (const b of lines) {
    const o = Math.min(at.y + at.h, b.y + b.h) - Math.max(at.y, b.y);
    if (o < Math.min(at.h, b.h) * 0.5) continue;
    const r = utbLineRank(b);
    if (r > bestRank || (r === bestRank && o > most)) { best = b; bestRank = r; most = o; }
  }
  return best ? utbLineInfo(utbPieceAt(lines, best, at.x)) : null;
}

/**
 * Get an etvState.spans-compatible array for legacy consumers.
 * Returns embedded boxes in the span schema.
 */
function utbGetSpansCompat() {
  return utbState.boxes
    .filter(b => b.type === 'embedded' || b.type === 'ocr')
    .map(b => ({
      page: b.page,
      text: b.text,
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      lineId: b.lineId,
      chars: b.baseCharPositions,
      sizePt: b.sizePt,
      font: b.fontFamily,
    }));
}

window.utbLineRank = utbLineRank;
window.utbFindNearestLine = utbFindNearestLine;
window.utbLineAt = utbLineAt;
window.utbLineSpace = utbLineSpace;
window.utbLineWordSpacing = utbLineWordSpacing;
window.utbLineTabStops = utbLineTabStops;
window.utbGetSpansCompat = utbGetSpansCompat;
