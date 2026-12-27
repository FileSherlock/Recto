// word-pages.js — a page's text boxes as rows for the engine, and what the
// engine makes of them as text boxes again. Pure functions, no DOM: the page
// loads this file before word-source.js, the node tests import it
// (globalThis.WordPages).
//
//   read boxes → rowsOf → engine/word-source.mjs (in worker.mjs) → placesOf:
//     every letter of a read line where Word put it
//   → storiesOf: the page as Frame text laid the same way, to edit
//   → docxOf: the page, edited or not, as engine/word-docx.mjs takes it
//
// Boxes are in page pixels (96 to the inch), rows and paragraphs in points,
// the Word file in twips.
(function () {
  const PT = .75;
  // MuPDF's own faces stand in for Windows' where a PDF has none; a Word
  // document names the latter, and the widths are the same.
  const WINDOWS = { 'Nimbus Roman': 'Times New Roman', 'Nimbus Sans': 'Arial', 'Nimbus Mono PS': 'Courier New' };
  // Word takes a list's marks from its symbol fonts, which a PDF calls by names of its own.
  const MARKS = /^(Symbol|Wingdings|Webdings)/;
  const BLACK = c => !c || /^#0{3}(0{3})?$/i.test(c), familyOf = name => WINDOWS[name] || MARKS.exec(name)?.[1] || name;

  // ── from the page ──

  const styleOf = (box, plain) => ({ family: familyOf(box.fontFamily), bold: !!box.bold, italic: !!box.italic,
    sizePt: Math.round((box.statedPt ?? box.sizePt) * 2) / 2, underline: !!box.underline, color: plain || BLACK(box.color) ? null : box.color });

  // The rows of one page. Lines a reader read (type 'ocr') with their
  // measured pens, or, with source 'embedded', the PDF's own text.
  // faces: the reader's glyph sets by name, { family, bold, italic }.
  //   → { rows: engine rows, refs: per row [{ box, chars: [[index in the box's
  //       characters, index in the row's text]] }], w, h: the raster's size }
  function rowsOf(boxes, { source = 'ocr', width = 816, height = 1056, faces = null } = {}) {
    const lines = source === 'ocr' ? readLines(boxes, faces) : ownLines(boxes);
    const bars = boxes.filter(b => b.type === 'redaction').map(b => ({ x0: b.ink?.x0 ?? b.x, x1: b.ink?.x1 ?? b.x + b.w, y0: b.y, y1: b.y + b.h }));
    let scale = 1;
    const rows = [], refs = [];
    for (const line of lines) {
      const em = line.sizePt / PT;
      rows.push({ y: line.baseline * PT, text: line.text, glyphs: line.glyphs, whole: line.whole,
        bars: bars.filter(b => b.y0 < line.baseline - 2 && b.y1 > line.baseline - .5 * em).map(b => [b.x0 * PT, b.x1 * PT]).sort((a, b) => a[0] - b[0]) });
      refs.push(line.refs);
      if (line.scale) scale = line.scale;
    }
    return { rows, refs, w: Math.round(width / scale), h: Math.round(height / scale) };
  }

  // A read line was cut into boxes at bars and where its look changes; every
  // box says where in the line it starts (ocr.at). A box has one face, a
  // word's; the reader knows each letter's (a full stop behind a bold word
  // may be regular, and is narrower).
  function readLines(boxes, faces) {
    const byLine = new Map();
    for (const b of boxes) {
      if (b.type !== 'ocr' || b.ocr?.unread || !b.ocr?.entries?.length || !b.baseCharPositions?.length) continue;
      if (!byLine.has(b.lineId)) byLine.set(b.lineId, []);
      byLine.get(b.lineId).push(b);
    }
    return [...byLine.values()].map(parts => {
      parts.sort((a, b) => a.ocr.at - b.ocr.at);
      const line = { text: '', glyphs: [], refs: [], whole: true, baseline: parts[0].ocr.baseline, sizePt: parts[0].sizePt, scale: null };
      for (const b of parts) {
        const at = b.ocr.at || 0, run = styleOf(b, !b.ocr.clean), first = b.ocr.entries[0], chars = [];
        // a page read at another size than it is shown in has other pixels
        const scale = first.pen > 0 ? (b.x + b.baseCharPositions[0].x) / first.pen : 1;
        line.scale ??= Math.abs(scale - 1) < 1e-3 ? 1 : scale;
        line.text = line.text.padEnd(at) + b.text;
        const runs = new Map(), runOf = src => {
          if (!runs.has(src)) {
            // the bullet has a set of its own, and no face
            const f = /bullet/i.test(src) ? { family: 'Symbol' } : faces?.[src], own = f && { family: familyOf(f.family), bold: !!f.bold, italic: !!f.italic };
            runs.set(src, own && (own.family !== run.family || own.bold !== run.bold || own.italic !== run.italic) ? { ...run, ...own } : run);
          }
          return runs.get(src);
        };
        for (const e of b.ocr.entries) {
          if (e.ch === '\u25a1') { line.whole = false; continue; }
          line.glyphs.push({ c: e.ch === '\ufb01' || e.ch === '\ufb02' ? 'f' : e.ch, i: at + e.i, x: e.pen * PT, run: runOf(e.src || '') });
          if (e.i < b.baseCharPositions.length) chars.push([e.i, at + e.i]);
        }
        line.refs.push({ box: b, chars });
      }
      line.baseline *= line.scale;
      return line;
    }).filter(l => l.glyphs.length);
  }

  // The PDF's own text: spans on one baseline are one line.
  function ownLines(boxes) {
    const lines = [];
    for (const b of boxes.filter(b => b.type === 'embedded' && b.baseCharPositions?.length && b.text.trim()).sort((a, b) => a.x - b.x)) {
      const baseline = b.y + b.h * .85 - 1.3, run = styleOf(b), em = b.sizePt / PT;
      let line = lines.find(l => Math.abs(l.baseline - baseline) < 1.5);
      if (!line) lines.push(line = { text: '', glyphs: [], refs: [], whole: true, baseline, sizePt: b.sizePt, end: null });
      // (of several blanks the viewer keeps the first, which says how wide they are)
      const gap = line.end == null ? 0 : b.x - line.end, blank = line.text.endsWith(' ') && line.blank > .1 * em ? line.blank : .25 * em;
      if (gap > .1 * em) line.text += ' '.repeat(Math.max(1, Math.round(gap / blank)));
      const at = line.text.length, chars = [];
      b.baseCharPositions.forEach((cp, i) => {
        if (/\s/.test(cp.c)) return;
        line.glyphs.push({ c: cp.c, i: at + i, x: (b.x + cp.x) * PT, run });
        chars.push([i, at + i]);
      });
      line.text += b.baseCharPositions.map(cp => cp.c).join('');
      line.refs.push({ box: b, chars });
      const last = b.baseCharPositions.at(-1);
      line.end = b.x + last.x + (last.w || 0);
      line.blank = /\s/.test(last.c) ? last.w || 0 : 0;
    }
    return lines.filter(l => l.glyphs.length).sort((a, b) => a.baseline - b.baseline);
  }

  // Which of the two a page is taken from. On a page without a scan the PDF's
  // own text is the page. On a scan it is somebody's OCR, whose letters stand
  // anywhere: only what a reader measured on the pixels counts.
  function sourceOf(boxes, { scan = true } = {}) {
    if (!scan && boxes.some(b => b.type === 'embedded' && b.baseCharPositions?.length)) return 'embedded';
    return boxes.some(b => b.type === 'ocr' && b.lineId) ? 'ocr' : null;
  }

  // ── letters where Word put them ──

  // For every box of the lines that came back letter for letter: the x of
  // each of its characters, px from box.x, the way laidCharX has them
  // (text_tool draws a box's letters there). What has no pen of its own, a
  // blank, moves with the letter before it.
  //   → [{ box, laidCharX }]
  function placesOf(page, refs) {
    const out = [];
    for (const row of page.paragraphs.flatMap(p => p.rows)) {
      if (!row.pens) continue;
      const pens = new Map(row.pens);
      for (const { box, chars } of refs[row.index] || []) {
        const at = new Map(chars.map(([own, i]) => [own, pens.get(i)])), xs = [];
        let shift = 0;
        box.baseCharPositions.forEach((cp, i) => {
          if (at.get(i) != null) shift = at.get(i) / PT - box.x - cp.x;
          xs.push(Math.round((cp.x + shift) * 1e4) / 1e4);
        });
        out.push({ box, laidCharX: xs });
      }
    }
    return out;
  }

  // ── letters side by side ──

  // What the faces of these texts say of the letters that stand side by side in
  // them, as plain tables for the engine's worker, which has no fonts
  // (engine/word-source.mjs, facesFrom). texts: [{ text, run }], faceOf(run) →
  // the face as shaping.js has it (wordFace), or null.
  //   → { 'family|b|i': { kern: { 'A|V': ems }, openKern, ligatures: { ti: ems }, widths: { a: ems } } }
  function pairsOf(texts, faceOf) {
    const tables = {};
    for (const { text, run } of texts) {
      const face = faceOf(run);
      if (!face?.kern) continue;
      const key = [run.family, run.bold ? 'b' : '', run.italic ? 'i' : ''].join('|'), t = tables[key] ??= { kern: {}, openKern: {}, ligatures: {}, widths: {} };
      for (const c of text) t.widths[c] ??= face(c);
      const letters = [...text], note = (list, a, b, ems) => { if (ems) list[`${a}|${b}`] = ems; };
      for (let i = 1; i < letters.length; i++) note(t.kern, letters[i - 1], letters[i], face.kern(letters[i - 1], letters[i]));
      for (let i = 0, before = null; i < letters.length;) {
        const joined = face.ligature(letters, i), own = letters.slice(i, i + (joined?.n ?? 1)).join('');
        if (joined) t.ligatures[own] = joined.em;
        if (before != null) note(t.openKern, before, own, face.openKern(before, own));
        before = own;
        i += joined?.n ?? 1;
      }
    }
    return tables;
  }
  // The stretches of one face on these rows, blanks inside them included.
  function textsOf(rows) {
    const out = [];
    for (const { text, glyphs } of rows) for (let from = 0, k = 1; k <= glyphs.length; k++) {
      const a = glyphs[k - 1], b = glyphs[k];
      if (b && b.run === a.run) continue;
      // (a blank between two faces may be of either)
      out.push({ run: a.run, text: text.slice(Math.max(0, glyphs[from].i - 1), a.i + 2) });
      from = k;
    }
    return out;
  }

  // ── a bar in its line ──

  // The row a bar stands in, for the engine to lay again: the one that holds
  // the boxes beside it, whole, with no other bar in it (what hides under a
  // second one would move the letters of the first as well). left or right may
  // be null: a bar that opens or closes its line, with nothing read beyond it.
  // shows: { left, right }, px, null where nothing does: how far out the hidden
  // text shows past the black (the S of a name its bar began too late for). The
  // reader read those letters, but they are the name's: with them left in the
  // line, a name was laid behind its own first letter and none could fit.
  //   → { row, at, index } (at: the first glyph behind the bar) or null
  function rowAround({ rows, refs }, bar, left, right, allowIncomplete = false, shows = null) {
    const has = box => parts => !box || parts.some(p => p.box === box), index = left || right ? refs.findIndex(parts => has(left)(parts) && has(right)(parts)) : -1;
    let row = rows[index];
    if (!row || (!allowIncomplete && row.whole === false) || row.bars.length !== 1) return null;
    const middle = (bar.x + bar.w / 2) * PT;
    if (shows && (shows.left != null || shows.right != null)) {
      const from = (shows.left ?? Infinity) * PT, to = (shows.right ?? -Infinity) * PT, [[x0, x1]] = row.bars;
      const gone = new Set(row.glyphs.filter(g => (g.x <= middle ? g.x >= from - .1 : g.x < to - .1)).map(g => g.i));
      // (what covers the hidden text is the black and those letters together: else they would leave a gap, as a tab does)
      row = { ...row, glyphs: row.glyphs.filter(g => !gone.has(g.i)), text: row.text.split('').map((c, i) => (gone.has(i) ? ' ' : c)).join(''), bars: [[Math.min(x0, from), Math.max(x1, to)]] };
    }
    const behind = row.glyphs.findIndex(g => g.x > middle), at = behind < 0 ? row.glyphs.length : behind;
    return (at > 0) === !!left && (at < row.glyphs.length) === !!right && row.bars[0][0] < middle && row.bars[0][1] > middle ? { row, at, index } : null;
  }

  // A full-size initial followed by reduced capitals can leave unread ink
  // in an otherwise complete line. Re-read only that open word, stopping at
  // the next known pen, strictly before the bar. Keep the OCR boxes intact.
  // The candidate strings are never inputs to this test.
  async function completeCaps(where, raster) {
    if (!where || where.row.whole !== false) return null;
    const { row, at } = where, [first, next] = row.glyphs, run = first?.run;
    if (!raster || !next || at < 2 || at >= row.glyphs.length || row.bars.length !== 1 || !(next.x < row.bars[0][0])) return null;
    if (first.i || !/^[A-Z]$/.test(first.c) || run.family !== 'Times New Roman' || run.sizePt !== 12 || run.bold || run.italic) return null;
    if (next.run.family !== run.family || next.run.sizePt !== run.sizePt || next.run.bold || next.run.italic) return null;
    const lost = row.text.slice(1, next.i);
    if (!/^[ \u25a1]+$/.test(lost) || !lost.includes('\u25a1') || row.text.slice(next.i).includes('\u25a1')) return null;
    const baseline = row.y / PT, x0 = Math.floor(first.x / PT) - 2, x1 = Math.floor(next.x / PT);
    if (!Number.isInteger(baseline) || x0 < 0 || x1 <= x0) return null;
    const data = await raster(run.family);
    if (!data) return null;
    const { page, mask, E, FT, face } = data;
    if (!face || !mask || page.w !== 816 || page.h !== 1056 || x1 > page.w || baseline < 16 || baseline + 5 > page.h) return null;
    // Give the reader only this rectangle. An object mask, colour
    // conversion or missing ink cannot stand in for a matched pixel.
    const w = x1 - x0, h = 21, gray = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (baseline - 16 + y) * page.w + x0 + x;
      if (mask[i] || page.converted?.[i] || page.lost?.[i]) return null;
      gray[y * w + x] = page.gray[i];
      if (gray[y * w + x] !== page.gray[i]) return null;
    }
    // Word's 9½ pt on a 600 dpi printer is 79 device units. The rasterizer
    // truncates to 1/64 px. Test this one size, with a fixed alphabet.
    const sizePt = 9.5, small = { ...run, sizePt };
    const body = FT.makeSet(face, { name: 'body', sizePx: run.sizePt / PT });
    const caps = FT.makeSet(face, { name: 'caps', sizePx: Math.round(sizePt * 600 / 72) * 96 / 600 });
    body.ensure('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    caps.ensure('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const scan = E.scanLine({ w, h, gray }, new Uint8Array(w * h), E.unionSets([body, caps]), 0, 16, 0, w);
    const head = scan.glyphs.map(g => ({ ...g, pen: g.pen + x0 })), last = head.at(-1);
    if (scan.fails.length || scan.residual || head.length < 3 || head[0].ch !== first.c || head[0].pen * PT !== first.x) return null;
    if (head.some((g, i) => g.clip || g.src !== (i ? 'caps' : 'body'))) return null;
    // Every byte has to agree, including the white between letters.
    if (!scan.canvas || !gray.every((v, i) => v === (scan.canvas[i - scan.y0 * w] ?? 255))) return null;
    if (head.some((g, i) => i && Math.abs(g.pen - head[i - 1].pen - head[i - 1].adv) > .5)) return null;
    const gap = next.x / PT - last.pen - last.adv;
    if (Math.abs(gap - body.sizePx / 4) > .5) return null;
    const text = head.map(g => g.ch).join('') + ' ' + row.text.slice(next.i), shift = head.length + 1 - next.i;
    const glyphs = head.map((g, i) => ({ c: g.ch, i, x: g.pen * PT, run: i ? small : run }));
    glyphs.push(...row.glyphs.slice(1).map(g => ({ ...g, i: g.i + shift })));
    return { ...where, at: at + head.length - 1, row: { ...row, text, glyphs, whole: true } };
  }

  // ── the page as Frame text ──

  const ALIGN = { left: 'left', center: 'center', right: 'right', justify: 'justify-left' };
  const r4 = v => Math.round(v * 1e4) / 1e4;

  const foreign = (p, writer) => !!writer && !p.rows.some(r => r.pens);
  // How many of Word's own lines on these pages came back letter for letter.
  function tally(pages, writer) {
    const rows = pages.flatMap(({ paragraphs }) => paragraphs.filter(p => !foreign(p, writer)).flatMap(p => p.rows));
    return { lines: rows.length, exact: rows.filter(r => r.pens).length };
  }

  // Recovered paragraphs as frames. A letter nobody read has no width, so a
  // paragraph with one cannot be laid; and where not one line of a paragraph
  // came back it is not Word's (a letterhead, a stamp). Such a paragraph is a
  // block of its own (apart) and the frame ends before it. Each frame is as
  // wide as Word's text column, its first line on the page's.
  //   → [{ box: fields of a new text box, rows: the rows it stands for,
  //        baselines: px, of each paragraph's first line, apart }]
  // place: where a printed page was put since (engine/word-source.mjs): the
  // frame stands with the letters as they are seen.
  function storiesOf(page, writer, number, place = null) {
    const { left, edge, mode } = page.page, moved = place ? place.shift + (place.scale - 1) * left : 0, blocks = [];
    const apart = p => p.runs.some(r => r.text.includes('\u25a1')) || foreign(p, writer);
    for (const p of page.paragraphs) {
      if (!blocks.length || apart(p) || apart(blocks.at(-1)[0])) blocks.push([p]); else blocks.at(-1).push(p);
    }
    return blocks.map(list => {
      const lead = list[0].lead, paragraphs = list.map((p, n) => {
        const before = n ? p.gap - (p.lead + list[n - 1].lead) / 2 : 0, own = p.runs.find(r => !MARKS.test(r.family) && r.gap == null) ?? p.runs[0];
        return {
          // (a paragraph that goes on beyond the page has its last line filled too)
          attrs: { align: p.filled ? 'justify-all' : ALIGN[p.align], leftIndent: p.left, rightIndent: p.right, firstIndent: p.first, leadingType: 'exact', leading: r4(p.lead), spaceBefore: r4(Math.max(0, before)),
            tabs: p.tabs.map(t => ({ pos: r4(t.at - p.left), align: t.align, leader: t.leader || '' })), knownLines: p.known ?? null },
          // a list mark of a face the page has no name for takes the text's
          runs: p.runs.map(r => ({ text: r.text, attrs: { fontFamily: MARKS.test(r.family) ? own.family : r.family, sizePt: r.sizePt, bold: r.bold, italic: r.italic, underline: r.underline ? 'single' : 'none',
            color: r.color || '#000000', seam: r.edit || 0, gap: r.gap ?? null, ...(r.kern ? { autoKern: true } : {}), ...(r.ligatures ? { ot_liga: true, ot_clig: true } : {}) } })),
        };
      });
      const top = list[0].y - lead, bottom = list.at(-1).y + .4 * lead;
      return { rows: list.flatMap(p => p.rows.map(r => r.index)), apart: apart(list[0]), baselines: list.map(p => p.y / PT), box: {
        type: 'harfbuzz', page: number, textMode: 'frame', x: (left + moved) / PT, y: top / PT, w: (edge - left) / PT, h: (bottom - top) / PT,
        story: { paragraphs }, frame: { layout: writer || 'word', ...(mode ? { compat: mode } : {}), autoHeight: true, baseline: 'fixed', baselineMin: r4(lead) },
      } };
    });
  }

  // How far a line stands below the one above also hangs on the faces of the
  // two, which only the browser knows. got: where the paragraphs' first lines
  // came to stand, wanted: where they should, px. → the story with the spaces
  // between its paragraphs set right.
  function fitDown(story, got, wanted) {
    let moved = 0;
    return { paragraphs: story.paragraphs.map((para, k) => {
      const before = para.attrs.spaceBefore || 0;
      if (!k || got[k] == null || wanted[k] == null) return para;
      const spaceBefore = r4(Math.max(0, before + (wanted[k] - got[k] - moved) * PT));
      moved += (spaceBefore - before) / PT;
      return { ...para, attrs: { ...para.attrs, spaceBefore } };
    }) };
  }

  // The boxes that show the same lines, of either layer: those whose baseline
  // is one of these rows'.
  const baselineOf = b => (b.type === 'ocr' && b.ocr?.baseline ? b.ocr.baseline : b.y + b.h * .85 - 1.3);
  const coveredBy = (boxes, rows) => boxes.filter(b => (b.type === 'ocr' || b.type === 'embedded') && rows.some(r => Math.abs(r.y / PT - baselineOf(b)) < 3));

  // ── the Word file ──

  const tw = v => Math.round(v * 20), BACK = { left: 'left', center: 'center', right: 'right', 'justify-left': 'justify', 'justify-all': 'justify', 'justify-center': 'justify', 'justify-right': 'justify' };
  // A story's paragraphs as word-docx.mjs takes them.
  function paragraphsOf(story) {
    const SC = globalThis.StoryCore;
    return story.paragraphs.map((para, n) => {
      const pa = SC.paraOf(para.attrs), before = n ? SC.paraOf(story.paragraphs[n - 1].attrs) : null, lead = pa.leadingType === 'exact' ? pa.leading : 0;
      return {
        align: BACK[pa.align] || 'left', ...(pa.align === 'justify-all' ? { filled: true } : {}), left: tw(pa.leftIndent), right: tw(pa.rightIndent), first: tw(pa.firstIndent), line: tw(lead) || null,
        // Word puts a line's extra height above it, a frame half of it below
        before: tw(Math.max(0, pa.spaceBefore + (before && lead ? (before.leading - lead) / 2 : 0))), after: tw(pa.spaceAfter),
        tabs: (pa.tabs || []).map(t => ({ at: tw(t.pos + pa.leftIndent), kind: t.align, leader: t.leader })),
        runs: para.runs.filter(r => r.text).map(r => { const a = SC.charOf(r.attrs); return a.gap != null ? { bar: a.gap, size: a.sizePt }
          : { text: r.text.split(SC.LINE_BREAK).join('\n'), family: a.fontFamily, size: a.sizePt, bold: a.bold, italic: a.italic, underline: a.underline !== 'none', color: a.color === '#000000' ? null : a.color, edit: a.seam || null, ...(a.autoKern ? { kern: true } : {}), ...(a.ot_liga ? { ligatures: true } : {}) }; }),
      };
    });
  }
  // Pages as one Word document. pages: [{ page: the recovered page's measures,
  // stories: its frames' fields (edited or not), top: first baseline, pt }]
  function docxOf(pages, title) {
    const { page } = pages[0], paragraphs = [];
    // the highest first line of all pages says where the text begins
    const top = Math.max(0, Math.min(...pages.map(p => p.stories[0]?.y ?? Infinity).filter(Number.isFinite), Infinity));
    for (const [k, { stories }] of pages.entries()) stories.forEach((s, n) => {
      const own = paragraphsOf(s.story), [first] = own;
      if (!first) return;
      first.before += tw(Math.max(0, (n ? s.y - stories[n - 1].y - stories[n - 1].h : s.y - top) * PT));
      if (k && !n) first.newPage = true;
      paragraphs.push(...own);
    });
    // a last line filled by a line break leaves an empty one below it
    paragraphs.forEach((p, i) => { const above = paragraphs[i - 1]; if (above?.filled && !p.newPage) p.before = Math.max(0, p.before - (above.line || 0)); });
    return { title, mode: page.mode ?? 15, paragraphs,
      page: { width: tw(page.width), height: tw(page.height), left: tw(page.left), right: tw(page.right), top: Number.isFinite(top) ? tw(top * PT) : 0, bottom: 360 } };
  }

  // ── in words ──

  const WRITER = { word: 'Word (modern)', classic: 'an older Word', 'word-1200': 'Word for a 1200 dpi printer', 'classic-1200': 'an older Word for a 1200 dpi printer', exact: 'Word, by the font’s own widths', plain: 'the font’s own widths',
    'classic-distiller': 'Word, printed through Adobe Distiller', 'word-printed': 'Word, printed at 600 dpi', 'classic-printed': 'an older Word, printed at 600 dpi', 'word-printed-1200': 'Word, printed at 1200 dpi', 'word-printed-300': 'Word, printed at 300 dpi' };
  // (metric margins by the millimetre, unless the inches are the rounder ones)
  const inch = pt => { const mm = pt / 72 * 25.4; return Math.abs(pt / 9 - Math.round(pt / 9)) > .01 && Math.abs(mm - Math.round(mm)) < .02 ? `${Math.round(mm) / 10} cm` : `${+(pt / 72).toFixed(2)}″`; };
  // What was found, for the bar. totals: the tally of the pages done.
  function verdict(found, totals = null) {
    if (!found) return 'No text read yet';
    if (found.plain) return `Not known who wrote it: its letters stand by the font’s own widths${totals?.lines ? ` · ${totals.exact} of ${totals.lines} lines match letter for letter` : ''}`;
    if (!found.source) return found.why === 'mail' ? 'Not looked at: the document starts like an e-mail'
      : found.why === 'size' ? `Not looked at: ${found.detail}` : 'Not Word’s: no Word we know lays these lines';
    const margins = `margins ${inch(found.margins.left)} and ${inch(612 - found.margins.edge)}`;
    if (!found.writer) return `Word’s line breaks, ${margins}, but unknown letter spacing: letters stay as read`;
    return `Laid by ${WRITER[found.writer] || found.writer}${found.margins.look?.kern ? ', kerned' : ''}, ${margins}${totals?.lines ? ` · ${totals.exact} of ${totals.lines} lines match letter for letter` : ''}`;
  }

  const needsFaces = ({ why, writer, share }) => why !== 'mail' && why !== 'size' &&
    (!writer || (share < .9 && (writer === 'exact' || writer === 'classic' || /^word/.test(writer))));
  globalThis.WordPages = { rowsOf, sourceOf, placesOf, tally, pairsOf, textsOf, rowAround, completeCaps, familyOf, storiesOf, fitDown, coveredBy, paragraphsOf, docxOf, verdict, needsFaces, WRITER };
})();
