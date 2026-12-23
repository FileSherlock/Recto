// Adapter for the optional layout of newly authored text. The portable
// engine and numeric tables load only when a Word layout is requested.
// What a story becomes for the engine and back is word-plan.js.
(function () {
  const SC = globalThis.StoryCore, WP = globalThis.WordPlan;
  const faces = new Map(), messages = new WeakMap(), pending = new WeakMap();
  const applied = new WeakSet();
  const enabled = box => WP.isWord(box?.frame?.layout);
  const active = box => enabled(box) && applied.has(box);
  let engine;

  function face(a) {
    const id = WP.faceKey(a);
    if (!faces.has(id)) {
      const request = { family: a.fontFamily, bold: a.bold, italic: a.italic };
      const entry = {};
      engine ??= import(new URL(assetURL('plugins/text_tool/engine/word-text.mjs'), document.baseURI).href);
      // a face that is not here is drawn in Times New Roman, and laid by it
      const substitute = () => Shaping.wordFace({ ...request, family: 'Times New Roman' }).then(advance => { entry.missing = !!advance; return advance; });
      entry.ready = Promise.all([engine, Shaping.wordFace(request).then(advance => advance ?? substitute())])
        .then(([mod, advance]) => { entry.engine = mod; entry.advance = advance; })
        .catch(() => { entry.error = true; });
      faces.set(id, entry);
    }
    return faces.get(id);
  }
  const advanceOf = a => faces.get(WP.faceKey(a))?.advance;

  function report(box, message, result = null) {
    if (result) applied.add(box);
    else applied.delete(box);
    if (messages.get(box) !== message) {
      messages.set(box, message);
      window.TextPanel?.sync();
    }
    return result;
  }

  const fallback = (box, why) => report(box, 'Using HarfBuzz for this box. ' + why);

  // Every face of the story and the engine, or null while they load (the box
  // is drawn again when they are there).
  function loaded(box) {
    const all = WP.facesOf(box.story).map(face);
    if (all.every(f => f.engine || f.error)) return all;
    const waiting = Promise.all(all.map(f => f.ready));
    pending.set(box, waiting);
    waiting.then(() => {
      if (pending.get(box) !== waiting) return;
      pending.delete(box);
      if (enabled(box) && utbState.getBox(box.id) === box) window.renderBox(box);
    });
    return null;
  }

  // → per paragraph { lines (WordPlan.linesOf), origin: page points of the
  // paragraph's left edge }, or null: HarfBuzz lays the box.
  function plan(box, pxPerPt) {
    if (!enabled(box)) return null;
    const frame = SC.frameOf(box.frame), fixed = box.textMode === 'frame', { layout } = frame;
    if (fixed && (frame.columns !== 1 || frame.valign !== 'top'))
      return fallback(box, 'Choose one top-aligned column.');
    for (const para of box.story.paragraphs) {
      const why = WP.refusal(para, layout);
      if (why) return fallback(box, why);
    }
    const ready = loaded(box);
    if (!ready) return report(box, 'Loading Word spacing…');
    if (ready.some(f => f.error)) return fallback(box, 'Could not load the layout engine or font.');
    if (ready.some(f => !f.advance)) return fallback(box, 'Supply the selected TrueType face and style.');
    const origin = box.x / pxPerPt + (fixed ? frame.insetLeft : 0);
    const width = fixed ? box.w / pxPerPt - frame.insetLeft - frame.insetRight : Infinity;
    const { layParagraph, wordParagraph, WRITERS } = ready[0].engine, paragraphs = [];
    let previous = null, estimated = false, uncalibrated = false;
    for (const para of box.story.paragraphs) {
      const pa = SC.paraOf(para.attrs), a = SC.charOf(para.runs[0].attrs);
      const result = layout === 'distiller'
        ? wordParagraph({
          mode: layout, printerJustification: frame.printerJustification,
          family: a.fontFamily, bold: a.bold, italic: a.italic,
          sizePt: a.sizePt, advance: advanceOf(a), text: SC.paraText(para),
          origin: origin + pa.leftIndent, firstIndent: pa.firstIndent, align: pa.align,
          width: width - pa.leftIndent - pa.rightIndent, previous,
        })
        : layParagraph(WP.paragraphOf(para, advanceOf), { origin, width, mode: frame.compat, every: pa.defaultTabs || 36 }, layout);
      if (result.status !== 'predicted') return fallback(box, result.reason);
      previous = result.previous;
      estimated ||= result.estimated;
      uncalibrated ||= result.uncalibrated;
      const lines = layout === 'distiller'
        ? result.lines.map(l => ({ ...l, parts: [{ from: 0, to: l.text.length, a, sizePt: l.sizePt }] }))
        : WP.linesOf(para, result, WRITERS[layout].dpi);
      paragraphs.push({ lines, origin: origin + pa.leftIndent });
    }
    const missing = ready.some(f => f.missing);
    return report(box, missing && layout !== 'distiller' ? 'A font of this text is not installed: lines may break elsewhere.' : messageOf(layout, frame, fixed, estimated, uncalibrated), paragraphs);
  }

  const GRID = { word: 'Word spacing at 600 dpi.', classic: 'Classic letter widths at 600 dpi.', 'word-1200': 'Word spacing at 1200 dpi.', 'classic-1200': 'Classic letter widths at 1200 dpi.',
    'classic-distiller': 'Classic letter widths at 1200 dpi, spaced by Distiller 63 letters at a time.', 'word-printed': 'Every letter on a 600 dpi printer’s grid.', 'classic-printed': 'Classic letter widths, every letter on a 600 dpi printer’s grid.',
    'word-printed-1200': 'Every letter on a 1200 dpi printer’s grid.', 'word-printed-300': 'Every letter on a 300 dpi printer’s grid.' };
  function messageOf(layout, frame, fixed, estimated, uncalibrated) {
    if (layout === 'exact') return 'Word’s line breaks, letters by the font’s own widths.';
    if (layout !== 'distiller') return estimated ? 'Estimated widths for this font or size.' : GRID[layout];
    return uncalibrated ? 'Approximate spacing. Best with regular 12 pt Times New Roman, starting at most 122 pt from the left.'
      : frame.printerJustification && fixed ? 'Classic widths at 1200 dpi. Line breaks are estimated.'
      : 'Classic widths at 1200 dpi. Line endings may differ.';
  }

  function note(box, mode) {
    const hint = mode === 'distiller' ? 'Times New Roman, Arial or Courier New, 8 to 14 pt. Best with regular 12 pt Times New Roman.' : 'Plain text, kerned or not.';
    return 'Experimental · ' + (messages.get(box) || hint);
  }

  async function ready(box) {
    if (enabled(box)) await Promise.all(WP.facesOf(box.story).map(a => face(a).ready));
  }
  window.WordStory = { enabled, active, plan, ready, note, advanceOf };
})();
