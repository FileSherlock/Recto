// pdf-writer.mjs — pure-JS PDF editing, leak-free redaction and clean saving
// over MuPDF.js. No DOM, no Node imports: runs inside pdf-write-worker.js in
// the browser and directly under node:test in tests/plugins/pdf_editor/.
//
// Supports four per-document operations:
//   1. Redactions in three length-hiding modes:
//      - 'line_end' : extends bar to the line/page right margin (drops right anchor)
//      - 'replace'  : replaces hidden text with "REDACTED" and reflows rest of line
//      - 'random'   : draws bar of bucket-randomized width and reflows rest of line
//   2. Surgical embedded-text edits & deletions (removes old glyphs via
//      applyRedactions(false, 2, 0, 0) and writes real vector PDF glyphs).
//   3. Added text boxes (single- and multi-line vector text, bold/italic/color,
//      underline/strikethrough, optional frame fill/stroke).
//   4. Page rotations (+90° steps), page deletions, and full clean save with
//      font re-subsetting, link annotation scrubbing and thumbnail cleanup.

const STYLE_CHAIN = {
  bolditalic: ['bolditalic', 'bold', 'italic', 'regular'],
  bold: ['bold', 'regular'],
  italic: ['italic', 'regular'],
  regular: ['regular'],
};

const isNull = o => !o || o.isNull();
const isSpace = c => /\s/u.test(c);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = v => Number(v.toFixed(4));

function cryptoRandomFloat() {
  if (globalThis.crypto?.getRandomValues) {
    const u = new Uint32Array(1);
    globalThis.crypto.getRandomValues(u);
    return u[0] / 4294967296;
  }
  return Math.random();
}

// ── Matrix helpers (PDF 6-element affine [a, b, c, d, e, f]) ────────────────

function concat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function invertMatrix(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return [1, 0, 0, -1, 0, 792];
  const inv = 1 / det;
  const a = m[3] * inv, b = -m[1] * inv, c = -m[2] * inv, d = m[0] * inv;
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}

const applyPt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// ── Colour parsing ──────────────────────────────────────────────────────────

export function parseCssColor(str, fallback = [0, 0, 0]) {
  if (!str || typeof str !== 'string') return fallback;
  const s = str.trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) return [...h].map(c => parseInt(c + c, 16) / 255);
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgb) return [1, 2, 3].map(i => clamp(Number(rgb[i]) / 255, 0, 1));
  return fallback;
}

function deviceToRgb(n, color) {
  const c = color || [];
  if (n === 1) { const g = clamp(c[0] ?? 0, 0, 1); return [g, g, g]; }
  if (n === 3) return [clamp(c[0] ?? 0, 0, 1), clamp(c[1] ?? 0, 0, 1), clamp(c[2] ?? 0, 0, 1)];
  if (n === 4) {
    const k = c[3] ?? 0;
    return [0, 1, 2].map(i => clamp((1 - Math.min(1, (c[i] ?? 0) + k)), 0, 1));
  }
  return [0, 0, 0];
}

// ── Font resolution against generated/fonts.json ────────────────────────────

const NIMBUS_TTF_EQUIV = {
  'nimbus roman': 'times new roman',
  'nimbus sans': 'arial',
  'nimbus mono ps': 'courier new',
};

export function resolveFontSpec(catalogue, { family = null, pdfFont = null, bold = false, italic = false } = {}) {
  const families = catalogue?.families || [];
  const byFamily = new Map(families.map(f => [f.family.toLowerCase(), f]));

  const rawPdf = pdfFont ? String(pdfFont).split('+').pop() : '';
  const inferredBold = bold || /bold|black|heavy|demi|-bd|bd$/i.test(rawPdf);
  const inferredItalic = italic || /italic|oblique|-it|it$/i.test(rawPdf);

  let famKey = family ? String(family).toLowerCase() : '';
  if (NIMBUS_TTF_EQUIV[famKey]) famKey = NIMBUS_TTF_EQUIV[famKey];
  let matched = famKey ? byFamily.get(famKey) : null;

  if (!matched && rawPdf) {
    const key = rawPdf.replace(/[\s,-]/g, '').toLowerCase();
    let bestLen = 0;
    for (const fam of families) {
      for (const alias of fam.pdfNames || []) {
        const a = alias.replace(/[\s,-]/g, '').toLowerCase();
        if (key.startsWith(a) && a.length > bestLen) { matched = fam; bestLen = a.length; }
      }
    }
    if (matched) {
      const remap = NIMBUS_TTF_EQUIV[matched.family.toLowerCase()];
      if (remap && byFamily.has(remap)) matched = byFamily.get(remap);
    }
  }
  const fallback = byFamily.get('times new roman') || byFamily.get('arial') || families.find(f => /\.ttf$/i.test(f.files?.regular || ''));
  const wantStyle = inferredBold && inferredItalic ? 'bolditalic' : inferredBold ? 'bold' : inferredItalic ? 'italic' : 'regular';

  for (const cand of [matched, fallback].filter(Boolean)) {
    for (const st of STYLE_CHAIN[wantStyle]) {
      const file = cand.files?.[st];
      if (file && /\.ttf$/i.test(file) && (!cand.present || cand.present[st])) {
        return { family: cand.family, style: st, file, hash: cand.hashes?.[st] || null };
      }
    }
  }
  return { family: 'Arial', style: 'regular', file: 'arial.ttf', hash: null };
}

// ── Page glyph & margin inspection ──────────────────────────────────────────

function walkPageGlyphs(mupdf, page) {
  const bounds = page.getBounds();
  const glyphs = [];
  const cn = cs => (cs ? cs.getNumberOfComponents() : 0);
  const addText = (text, ctm, mode, rgb) => {
    text.walk({
      showGlyph(font, trm, gid, uni, wmode) {
        const m = concat(trm, ctm);
        const size = Math.hypot(m[2], m[3]);
        const len = Math.hypot(m[0], m[1]) || 1;
        let adv = 0;
        try { adv = font.advanceGlyph(gid, wmode) * len; } catch {}
        if (Math.abs(m[1]) < 1e-3 * len && m[0] > 0 && wmode === 0) {
          glyphs.push({
            c: uni >= 0 ? String.fromCodePoint(uni) : '',
            font: font.getName(),
            x: m[4],
            y: m[5],
            size,
            adv,
            rgb,
            mode,
          });
        }
      },
    });
  };
  const dev = new mupdf.Device({
    fillText(text, ctm, cs, color) { addText(text, ctm, 'fill', deviceToRgb(cn(cs), color)); text.destroy(); cs.destroy(); },
    strokeText(text, stroke, ctm, cs, color) { addText(text, ctm, 'stroke', deviceToRgb(cn(cs), color)); text.destroy(); stroke.destroy(); cs.destroy(); },
    ignoreText(text, ctm) { addText(text, ctm, 'invisible', [0, 0, 0]); text.destroy(); },
  });
  try {
    page.runPageContents(dev, [1, 0, 0, 1, 0, 0]);
  } finally {
    dev.close();
    dev.destroy();
  }

  // Right text margin from visible lines (90th percentile of line ends, or pageWidth - 54 pt)
  const lineEnds = new Map();
  for (const g of glyphs) {
    if (g.mode === 'invisible' || isSpace(g.c)) continue;
    const ky = Math.round(g.y * 2) / 2;
    const end = g.x + g.adv;
    if (end > (lineEnds.get(ky) ?? -Infinity)) lineEnds.set(ky, end);
  }
  const ends = [...lineEnds.values()].sort((a, b) => a - b);
  const rightMargin = ends.length >= 3
    ? ends[Math.min(ends.length - 1, Math.floor(ends.length * 0.9))]
    : Math.max(bounds[0] + 120, bounds[2] - 54);
  return { bounds, glyphs, rightMargin };
}

// Input-independent bucket randomizer: short and medium words (<= 135 pt) map
// to the same Uniform[42, 148] distribution (kept >= 8 pt away from oldWidthPt).
export function randomRedactionWidth(oldWidthPt, maxAvailablePt = 300, rng = cryptoRandomFloat) {
  const bucket = oldWidthPt <= 135 ? [42, 148] : [152, 260];
  const hi = Math.max(bucket[0] + 12, Math.min(bucket[1], maxAvailablePt));
  const lo = Math.min(bucket[0], hi - 10);
  let pick = lo + rng() * (hi - lo);
  if (Math.abs(pick - oldWidthPt) < 8 && hi - lo >= 20) {
    pick = pick + 14 <= hi ? pick + 14 : Math.max(lo, pick - 14);
  }
  return Number(pick.toFixed(2));
}

function overlapRect(a, b) {
  return Math.min(a[2], b[2]) > Math.max(a[0], b[0]) + 0.2
      && Math.min(a[3], b[3]) > Math.max(a[1], b[1]) + 0.2;
}

// Measure string advance in points for a loaded MuPDF Font at sizePt.
function measureTextPt(muFont, text, sizePt, letterSpacingEm = 0) {
  let total = 0;
  const extra = letterSpacingEm * sizePt;
  for (const ch of text) {
    const gid = muFont.encodeCharacter(ch.codePointAt(0));
    let adv = 0.5;
    try { adv = muFont.advanceGlyph(gid, 0); } catch {}
    total += adv * sizePt + extra;
  }
  return total;
}

function encodeHexGlyphs(muFont, text) {
  let hex = '';
  for (const ch of text) {
    const gid = muFont.encodeCharacter(ch.codePointAt(0));
    hex += (gid & 0xffff).toString(16).padStart(4, '0');
  }
  return hex;
}

// Emit PDF commands for upright horizontal text at MuPDF page-space (x, baselineY).
function pdfTextCmd({ resName, muFont, text, x, baselineY, pens, sizePt, rgb = [0, 0, 0], letterSpacingEm = 0, underline = false, strikethrough = false, invT }) {
  if (!text) return '';
  const tm = concat([1, 0, 0, -1, x, baselineY], invT);
  const [r, g, b] = rgb.map(v => num(clamp(v, 0, 1)));
  const tc = letterSpacingEm ? `${num(letterSpacingEm * sizePt)} Tc ` : '';
  let show;
  if (pens) {
    // Absolute text matrices preserve the planned pens independently of
    // rounding in the embedded font's PDF width table. Text stays selectable.
    const chars = [...text];
    if (pens.length !== chars.length || !pens.every(Number.isFinite)) throw Error('Invalid glyph positions');
    show = chars.map((c, i) => {
      const m = concat([1, 0, 0, -1, pens[i], baselineY], invT);
      return m.map(num).join(' ') + ' Tm <' + encodeHexGlyphs(muFont, c) + '> Tj';
    }).join(' ');
  } else show = tm.map(num).join(' ') + ' Tm <' + encodeHexGlyphs(muFont, text) + '> Tj';
  let cmd = `q ${r} ${g} ${b} rg BT ${tc}/${resName} ${num(sizePt)} Tf ${show} ET`;

  if (underline || strikethrough) {
    const w = pens ? pens.at(-1) - x + measureTextPt(muFont, [...text].at(-1), sizePt)
      : measureTextPt(muFont, text, sizePt, letterSpacingEm);
    const lw = Math.max(0.5, sizePt * 0.06);
    cmd += ` ${r} ${g} ${b} RG ${num(lw)} w`;
    if (underline) {
      const yU = baselineY + sizePt * 0.11;
      const [xA, yA] = applyPt(invT, x, yU), [xB, yB] = applyPt(invT, x + w, yU);
      cmd += ` ${num(xA)} ${num(yA)} m ${num(xB)} ${num(yB)} l S`;
    }
    if (strikethrough) {
      const yS = baselineY - sizePt * 0.28;
      const [xA, yA] = applyPt(invT, x, yS), [xB, yB] = applyPt(invT, x + w, yS);
      cmd += ` ${num(xA)} ${num(yA)} m ${num(xB)} ${num(yB)} l S`;
    }
  }
  return cmd + ' Q\n';
}

function pdfFilledRectCmd(rectPage, rgb, invT, strokeRgb = null, strokeWidthPt = 1) {
  const [x0, y0, x1, y1] = rectPage;
  const p0 = applyPt(invT, x0, y0);
  const p1 = applyPt(invT, x1, y0);
  const p2 = applyPt(invT, x1, y1);
  const p3 = applyPt(invT, x0, y1);
  let cmd = 'q';
  if (rgb) cmd += ` ${rgb.map(v => num(clamp(v, 0, 1))).join(' ')} rg`;
  if (strokeRgb) cmd += ` ${strokeRgb.map(v => num(clamp(v, 0, 1))).join(' ')} RG ${num(strokeWidthPt)} w`;
  cmd += ` ${num(p0[0])} ${num(p0[1])} m ${num(p1[0])} ${num(p1[1])} l ${num(p2[0])} ${num(p2[1])} l ${num(p3[0])} ${num(p3[1])} l h`;
  cmd += rgb && strokeRgb ? ' B Q\n' : rgb ? ' f Q\n' : ' S Q\n';
  return cmd;
}

// Group a sorted sequence of line glyphs into contiguous word runs so shifting
// them by `dx` keeps every original word gap, tab stop, font style and colour.
function groupTailRuns(glyphs) {
  const runs = [];
  for (const g of glyphs) {
    if (!g.c || isSpace(g.c)) continue;
    const prev = runs[runs.length - 1];
    if (prev && prev.font === g.font && Math.abs(prev.size - g.size) < 0.1
        && Math.abs(g.x - prev.endX) <= 0.18 * g.size
        && prev.rgb.every((c, i) => Math.abs(c - g.rgb[i]) < 0.02)) {
      prev.text += g.c;
      prev.endX = g.x + g.adv;
    } else {
      runs.push({ x: g.x, y: g.y, endX: g.x + g.adv, font: g.font, size: g.size, rgb: g.rgb, text: g.c });
    }
  }
  return runs;
}

// ── Main entry point ────────────────────────────────────────────────────────

export async function editPdf({
  mupdf,
  bytes = null,
  imageDoc = null,
  fontCatalogue = { families: [] },
  loadFontBytes,
  operations = {},
  rng = cryptoRandomFloat,
}) {
  let doc;
  if (imageDoc) {
    doc = new mupdf.PDFDocument();
    const wPt = 612;
    const hPt = Number((612 * (imageDoc.heightPx / Math.max(1, imageDoc.widthPx))).toFixed(2));
    const img = new mupdf.Image(imageDoc.bytes instanceof Uint8Array ? imageDoc.bytes : new Uint8Array(imageDoc.bytes));
    const res = doc.newDictionary();
    const xo = doc.newDictionary();
    let imRef = null, pageRef = null;
    try {
      imRef = doc.addImage(img);
      xo.put('Im0', imRef);
      res.put('XObject', xo);
      pageRef = doc.addPage([0, 0, wPt, hPt], 0, res, `q ${wPt} 0 0 ${hPt} 0 0 cm /Im0 Do Q\n`);
      doc.insertPage(-1, pageRef);
    } finally {
      pageRef?.destroy();
      imRef?.destroy();
      xo.destroy();
      res.destroy();
      img.destroy?.();
    }
  } else {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    doc = new mupdf.PDFDocument(data);
  }

  const fontCache = new Map();
  try {
    const {
      redactions = [],
      textEdits = [],
      addedBoxes = [],
      rotations = {},
      deletePages = [],
      sanitize = false,
    } = operations;

    // Font objects belong to the document. Resource names belong to each page.
    async function loadWriterFont(specOpts) {
      const spec = resolveFontSpec(fontCatalogue, specOpts);
      if (!fontCache.has(spec.file)) {
        const fontBytes = await loadFontBytes(spec);
        const muFont = new mupdf.Font(spec.family, fontBytes);
        try {
          fontCache.set(spec.file, { muFont, ref: doc.addFont(muFont), spec });
        } catch (err) {
          muFont.destroy();
          throw err;
        }
      }
      return fontCache.get(spec.file);
    }

    function bindFontsToPage(pageObj, usedFonts) {
      if (!usedFonts.size) return;
      let res = pageObj.get('Resources');
      let fontDict;
      try {
        if (!res.isDictionary()) {
          res.destroy();
          res = doc.newDictionary();
          const inh = pageObj.getInheritable('Resources');
          try {
            if (inh.isDictionary()) inh.forEach((v, k) => {
              try { res.put(k, v); } finally { v.destroy(); }
            });
          } finally { inh.destroy(); }
          pageObj.put('Resources', res);
        }
        fontDict = res.get('Font');
        if (!fontDict.isDictionary()) {
          fontDict.destroy();
          fontDict = doc.newDictionary();
          res.put('Font', fontDict);
        }
        for (const [ref, resName] of usedFonts) fontDict.put(resName, ref);
      } finally {
        fontDict?.destroy();
        res.destroy();
      }
    }

    const pageCount = doc.countPages();
    const byPage = new Map();
    const bucket = p => {
      if (!byPage.has(p)) byPage.set(p, { redactions: [], textEdits: [], addedBoxes: [] });
      return byPage.get(p);
    };
    for (const r of redactions) if (r.page >= 1 && r.page <= pageCount) bucket(r.page).redactions.push(r);
    for (const e of textEdits) if (e.page >= 1 && e.page <= pageCount) bucket(e.page).textEdits.push(e);
    for (const b of addedBoxes) if (b.page >= 1 && b.page <= pageCount) bucket(b.page).addedBoxes.push(b);

    const anyRedaction = redactions.length > 0;

    for (const [pageNum, items] of byPage) {
      const pageIdx = pageNum - 1;
      const pageObj = doc.findPage(pageIdx);
      try {
        // Redact the finished page. In particular a formatting change rewrites
        // an entire span, which must never be appended over a finished bar.
        if (items.textEdits.length || items.addedBoxes.length)
          await writePage(pageIdx, pageObj, { ...items, redactions: [] });
        if (items.redactions.length)
          await writePage(pageIdx, pageObj, { redactions: items.redactions, textEdits: [], addedBoxes: [] });
      } finally {
        pageObj.destroy();
      }
    }

    async function writePage(pageIdx, pageObj, items) {
      let page = doc.loadPage(pageIdx);
      let walk, transform, invT;
      try {
        transform = page.getTransform();
        invT = invertMatrix(transform);
        walk = walkPageGlyphs(mupdf, page);
      } finally {
        page.destroy();
      }

      const [bx0, , bx1] = walk.bounds;
      const eraseRects = [];
      const linkScrubRects = [];
      const usedFonts = new Map();
      let fontSeq = 1;
      const ensurePageFont = async opts => {
        const f = await loadWriterFont(opts);
        if (!usedFonts.has(f.ref)) {
          // An earlier save or an inherited resource may already use FRecto1.
          const resources = pageObj.getInheritable('Resources');
          try {
            for (;;) {
              const name = `FRecto${fontSeq++}`;
              const existing = resources.isDictionary() && resources.get('Font', name);
              if (!existing || existing.isNull()) { usedFonts.set(f.ref, name); break; }
              existing.destroy();
            }
          } finally { resources.destroy(); }
        }
        return { ...f, resName: usedFonts.get(f.ref) };
      };
      let streamOut = '';

      // 1. Redactions — sorted top-to-bottom, left-to-right so multiple redactions
      // on the same line (e.g. "Von: [Name1] EFV; [Name2] BAG") compose cleanly.
      const sortedRed = items.redactions.map(r => ({ ...r, rect: [...r.rect] })).sort((a, b) =>
        (Math.abs(a.rect[1] - b.rect[1]) > 3 ? a.rect[1] - b.rect[1] : a.rect[0] - b.rect[0])
      );
      const rewrittenLines = new Set(); // glyph references belonging to lines we must re-emit
      const barRectsToDraw = [];

      for (let ri = 0; ri < sortedRed.length; ri++) {
        const red = sortedRed[ri];
        const [x0, y0, x1, y1] = red.rect;
        const h = Math.max(4, y1 - y0);
        const mode = red.mode || 'line_end';

        const band = walk.glyphs.filter(g => !g._removed && g.mode !== 'invisible'
          && (g.y - 0.75 * g.size) < y1 && (g.y + 0.22 * g.size) > y0);
        const inside = band.filter(g => (g.x + g.adv / 2) >= x0 - 0.5 && (g.x + g.adv / 2) <= x1 + 0.5 && !isSpace(g.c));
        const refGlyph = inside[0] || band.find(g => !isSpace(g.c)) || null;
        const baselineY = refGlyph ? refGlyph.y : (y0 + 0.8 * h);
        const sizePt = refGlyph ? refGlyph.size : Math.max(8, Number((h * 0.78).toFixed(2)));
        const rgb = refGlyph ? refGlyph.rgb : [0, 0, 0];

        const sameLine = band.filter(g => Math.abs(g.y - baselineY) <= 0.3 * sizePt);
        const tailGlyphs = sameLine.filter(g => (g.x + g.adv / 2) > x1 + 0.3).sort((a, b) => a.x - b.x);
        const tailEndX = tailGlyphs.length ? Math.max(...tailGlyphs.map(g => g.x + g.adv)) : x1;

        if (mode === 'line_end') {
          const barX0 = Math.max(bx0, x0 - 0.37);
          // Only the estimated margin is inset. Never trim a selection or its tail.
          const barX1 = Math.min(bx1, Math.max(x1 + 2, tailEndX + 2, Math.min(bx1 - 12, walk.rightMargin + 2)));
          eraseRects.push([barX0, y0 - 0.5, barX1, y1 + 0.5]);
          linkScrubRects.push([barX0, y0 - 1, barX1, y1 + 1]);
          barRectsToDraw.push([barX0, y0, barX1, y1]);
          for (const g of sameLine) if ((g.x + g.adv / 2) >= barX0 - 0.2) g._removed = true;
          // Any later redaction on the same line is already swallowed by line_end
          for (let k = ri + 1; k < sortedRed.length; k++) {
            const nxt = sortedRed[k];
            if (Math.abs(nxt.rect[1] - y0) <= 0.6 * h && nxt.rect[0] >= barX0) nxt._swallowed = true;
          }
        } else if (!red._swallowed && mode === 'replace') {
          const label = red.replacement || 'REDACTED';
          const f = await ensurePageFont({
            pdfFont: refGlyph?.font || null,
            family: red.family || null,
            bold: red.bold ?? false,
            italic: red.italic ?? false,
          });
          const labelW = measureTextPt(f.muFont, label, sizePt);
          const oldW = Math.max(1, x1 - x0);
          const dx = labelW - oldW;

          const allLine = sameLine.sort((a, b) => a.x - b.x);
          const lineStartX = allLine.length ? Math.min(x0, allLine[0].x) : x0;
          eraseRects.push([lineStartX - 0.3, y0 - 0.6, Math.max(x1, tailEndX) + 0.8, y1 + 0.8]);
          const origR = red._origRect || red.rect;
          linkScrubRects.push([origR[0] - 1, origR[1] - 1, origR[2] + 1, origR[3] + 1]);

          for (const g of sameLine) {
            if ((g.x + g.adv / 2) >= x0 - 0.3 && (g.x + g.adv / 2) <= x1 + 0.3) g._removed = true;
            else if ((g.x + g.adv / 2) > x1 + 0.3) { g.x += dx; rewrittenLines.add(g); }
            else rewrittenLines.add(g);
          }
          const synth = {
            c: label, font: refGlyph?.font || f.spec.family, x: x0, y: baselineY,
            size: sizePt, adv: labelW, rgb, mode: 'fill',
          };
          walk.glyphs.push(synth);
          rewrittenLines.add(synth);

          for (let k = ri + 1; k < sortedRed.length; k++) {
            const nxt = sortedRed[k];
            if (Math.abs(nxt.rect[1] - y0) <= 0.6 * h && nxt.rect[0] >= x1 - 1) {
              nxt._origRect ??= [...nxt.rect];
              nxt.rect[0] += dx;
              nxt.rect[2] += dx;
            }
          }
        } else if (!red._swallowed) {
          // 'random': bucket-randomized bar width + horizontal reflow of tail runs
          const oldW = Math.max(2, x1 - x0);
          const maxAvail = Math.max(24, (bx1 - 24) - x0 - Math.max(0, tailEndX - x1));
          const wRand = Number.isFinite(red.randomWidthPt) && red.randomWidthPt > 4
            ? Math.min(red.randomWidthPt, maxAvail)
            : randomRedactionWidth(oldW, maxAvail, rng);
          const dx = wRand - oldW;

          const origR = red._origRect || red.rect;
          eraseRects.push([Math.min(x0, origR[0]) - 0.37, y0 - 0.6, Math.max(x1, origR[2], tailEndX) + 0.8, y1 + 0.8]);
          linkScrubRects.push([origR[0] - 1, origR[1] - 1, origR[2] + 1, origR[3] + 1]);
          barRectsToDraw.push([x0 - 0.37, y0, x0 + wRand + 0.37, y1]);

          for (const g of sameLine) {
            if ((g.x + g.adv / 2) >= x0 - 0.3 && (g.x + g.adv / 2) <= x1 + 0.3) g._removed = true;
            else if ((g.x + g.adv / 2) > x1 + 0.3) { g.x += dx; rewrittenLines.add(g); }
          }
          for (let k = ri + 1; k < sortedRed.length; k++) {
            const nxt = sortedRed[k];
            if (Math.abs(nxt.rect[1] - y0) <= 0.6 * h && nxt.rect[0] >= x1 - 1) {
              nxt._origRect ??= [...nxt.rect];
              nxt.rect[0] += dx;
              nxt.rect[2] += dx;
            }
          }
        }
      }

      for (const rBar of barRectsToDraw) {
        streamOut += pdfFilledRectCmd(rBar, [0, 0, 0], invT);
      }
      if (rewrittenLines.size) {
        const surviving = [...rewrittenLines].filter(g => !g._removed)
          .sort((a, b) => (Math.abs(a.y - b.y) > 2 ? a.y - b.y : a.x - b.x));
        for (const run of groupTailRuns(surviving)) {
          const rf = await ensurePageFont({ pdfFont: run.font });
          streamOut += pdfTextCmd({
            resName: rf.resName, muFont: rf.muFont, text: run.text,
            x: run.x, baselineY: run.y, sizePt: run.size, rgb: run.rgb, invT,
          });
        }
      }

      // 2. Surgical embedded-text edits & erasures
      for (const ed of items.textEdits) {
        if (ed.origRect) {
          const [ox0, oy0, ox1, oy1] = ed.origRect;
          eraseRects.push([ox0 - 0.25, oy0 - 0.25, ox1 + 0.25, oy1 + 0.25]);
        }
        const text = String(ed.text ?? '');
        if (!text) continue;
        let sampledGlyph = null;
        if (ed.origRect) {
          const [ox0, oy0, ox1, oy1] = ed.origRect;
          sampledGlyph = walk.glyphs.find(g => g.mode !== 'invisible' && !isSpace(g.c)
            && (g.x + g.adv / 2) >= ox0 - 1 && (g.x + g.adv / 2) <= ox1 + 1
            && g.y >= oy0 - 1 && g.y <= oy1 + 0.4 * g.size);
        }
        const { resName, muFont } = await ensurePageFont({
          family: ed.family || null,
          pdfFont: ed.pdfFont || sampledGlyph?.font || null,
          bold: !!ed.bold,
          italic: !!ed.italic,
        });
        const sizePt = ed.sizePt || sampledGlyph?.size || 12;
        const baselineY = ed.baselineY ?? sampledGlyph?.y ?? ((ed.y ?? ed.origRect?.[1] ?? 0) + sizePt * 0.85);
        const x = ed.x ?? ed.origRect?.[0] ?? 72;
        const rgb = ed.color ? parseCssColor(ed.color, sampledGlyph?.rgb || [0, 0, 0]) : (sampledGlyph?.rgb || [0, 0, 0]);
        streamOut += pdfTextCmd({
          resName, muFont, text, x, baselineY, sizePt, rgb,
          letterSpacingEm: ed.letterSpacing || 0,
          underline: !!ed.underline,
          strikethrough: !!ed.strikethrough,
          invT,
        });
      }

      // 3. Added text boxes (single-line or multi-line stories/frames)
      for (const box of items.addedBoxes) {
        if (box.fillColor || box.strokeColor) {
          streamOut += pdfFilledRectCmd(
            box.rect,
            box.fillColor ? parseCssColor(box.fillColor) : null,
            invT,
            box.strokeColor ? parseCssColor(box.strokeColor) : null,
            box.strokeWidthPt || 1
          );
        }
        const lines = Array.isArray(box.lines) && box.lines.length
          ? box.lines
          : String(box.text || '').split(/\r?\n/).map((lineText, idx) => ({
              text: lineText,
              x: box.rect[0] + (box.insetPt || 0),
              baselineY: box.rect[1] + (box.insetPt || 0) + (box.sizePt || 12) * (0.85 + idx * 1.2),
            }));
        for (const ln of lines) {
          if (!ln.text) continue;
          const { resName, muFont } = await ensurePageFont({
            family: ln.family || box.family || 'Times New Roman',
            bold: !!(ln.bold ?? box.bold),
            italic: !!(ln.italic ?? box.italic),
          });
          const sizePt = ln.sizePt || box.sizePt || 12;
          const rgb = parseCssColor(ln.color || box.color, [0, 0, 0]);
          streamOut += pdfTextCmd({
            resName, muFont, text: ln.text,
            x: ln.x, baselineY: ln.baselineY, pens: ln.pens, sizePt, rgb,
            letterSpacingEm: ln.letterSpacing ?? box.letterSpacing ?? 0,
            underline: !!(ln.underline ?? box.underline),
            strikethrough: !!(ln.strikethrough ?? box.strikethrough),
            invT,
          });
        }
      }

      // Apply surgical erasures first (this also normalizes existing Contents in q … Q)
      page = doc.loadPage(pageIdx);
      try {
        if (eraseRects.length) {
          for (const r of eraseRects) {
            const mark = page.createAnnotation('Redact');
            try { mark.setRect(r); } finally { mark.destroy(); }
          }
          page.applyRedactions(false, 2, 0, 0);
        } else if (streamOut) {
          page.applyRedactions(false, 0, 0, 0);
        }
      } finally {
        page.destroy();
      }

      // Attach added fonts to Resources/Font AFTER applyRedactions
      bindFontsToPage(pageObj, usedFonts);

      // Remove overlapping /Link annotations in PDF dictionary space
      if (linkScrubRects.length) {
        const annots = pageObj.get('Annots');
        try {
          if (!isNull(annots) && annots.isArray()) {
            const kept = doc.newArray();
            try {
              for (let i = 0; i < annots.length; i++) {
                const a = annots.get(i);
                try {
                  const subObj = a?.get('Subtype');
                  let sub = '';
                  try {
                    sub = subObj?.isName() ? subObj.asName() : '';
                  } finally { subObj?.destroy(); }
                  if (sub === 'Link' || sub === 'Redact') {
                    const rObj = a.get('Rect');
                    try {
                      if (!isNull(rObj) && rObj.isArray() && rObj.length >= 4) {
                        const c0 = rObj.get(0), c1 = rObj.get(1), c2 = rObj.get(2), c3 = rObj.get(3);
                        let pA, pB;
                        try {
                          pA = applyPt(transform, c0.asNumber(), c1.asNumber());
                          pB = applyPt(transform, c2.asNumber(), c3.asNumber());
                        } finally {
                          c0.destroy(); c1.destroy(); c2.destroy(); c3.destroy();
                        }
                        const aRect = [Math.min(pA[0], pB[0]), Math.min(pA[1], pB[1]), Math.max(pA[0], pB[0]), Math.max(pA[1], pB[1])];
                        if (linkScrubRects.some(sr => overlapRect(sr, aRect))) continue;
                      }
                    } finally { rObj.destroy(); }
                  }
                  kept.push(a);
                } finally { a?.destroy(); }
              }
              if (kept.length) pageObj.put('Annots', kept);
              else pageObj.delete('Annots');
            } finally { kept.destroy(); }
          }
        } finally { annots.destroy(); }
      }

      // Append our crisp vector commands
      if (streamOut) {
        const streamDict = doc.newDictionary();
        const newStream = doc.addStream(streamOut, streamDict);
        const cur = pageObj.get('Contents');
        const arr = doc.newArray();
        try {
          if (!isNull(cur)) {
            if (cur.isArray()) {
              for (let i = 0; i < cur.length; i++) {
                const item = cur.get(i);
                try { arr.push(item); } finally { item.destroy(); }
              }
            } else {
              arr.push(cur);
            }
          }
          arr.push(newStream);
          pageObj.put('Contents', arr);
        } finally {
          arr.destroy();
          cur.destroy();
          newStream.destroy();
          streamDict.destroy();
        }
      }
    }

    // 4. Page rotations (+90° multiples)
    for (const [pStr, delta] of Object.entries(rotations)) {
      const pNum = Number(pStr);
      if (!delta || pNum < 1 || pNum > doc.countPages()) continue;
      const pObj = doc.findPage(pNum - 1);
      try {
        const curObj = pObj.getInheritable('Rotate');
        let cur = 0;
        try {
          cur = !isNull(curObj) && curObj.isNumber() ? curObj.asNumber() : 0;
        } finally { curObj.destroy(); }
        const rotObj = doc.newInteger((((cur + delta) % 360) + 360) % 360);
        try { pObj.put('Rotate', rotObj); } finally { rotObj.destroy(); }
      } finally { pObj.destroy(); }
    }

    // 5. Page deletions (descending index order, keeping at least 1 page)
    const delSorted = [...new Set(deletePages.map(Number))]
      .filter(p => p >= 1 && p <= doc.countPages())
      .sort((a, b) => b - a);
    for (const pNum of delSorted) {
      if (doc.countPages() <= 1) break;
      doc.deletePage(pNum - 1);
    }

    // 6. Sanitize & re-subset fonts so no removed glyph outlines or thumbnails remain
    if (anyRedaction || sanitize || textEdits.length > 0) {
      for (let i = 0; i < doc.countPages(); i++) {
        const pObj = doc.findPage(i);
        try { pObj.delete('Thumb'); } finally { pObj.destroy(); }
      }
      if (anyRedaction || sanitize) {
        const trailer = doc.getTrailer();
        try {
          const root = trailer?.get('Root');
          try {
            if (!isNull(root) && root.isDictionary()) root.delete('Metadata');
          } finally { root?.destroy(); }
        } finally { trailer?.destroy(); }
      }
    }
    doc.subsetFonts();

    const buf = doc.saveToBuffer('garbage=4,compress,clean');
    try {
      return buf.asUint8Array().slice();
    } finally {
      buf.destroy();
    }
  } finally {
    for (const { muFont, ref } of fontCache.values()) { ref.destroy(); muFont.destroy(); }
    doc.destroy();
  }
}
