// A redaction's match terms and formatting, set in the Text panel before its
// edges were found: undone one by one, they leave the edges where they are.
async function panelSteps(page) {
  await page.evaluate(() => {
    const was = utbState.selectedId;
    const box = utbState.addBox({ type: 'redaction', page: state.currentPage, x: 40, y: 40, w: 60, h: 16 });
    const set = (id, value) => {
      const c = document.getElementById(id);
      if (c.type === 'checkbox') c.checked = value; else c.value = value;
      c.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const terms = () => JSON.stringify([box.tolerance, box.uppercase, box.fontFamily]);
    try {
      renderBox(box);
      utbState.selectedId = box.id;
      const seen = [terms()];
      for (const act of [() => set('tolerance', '1.5'), () => set('tt-name-case', 'all'), () => utbPlainChar.apply(box, { fontFamily: 'Georgia' })]) { act(); seen.push(terms()); }
      if (new Set(seen).size !== 4) throw Error(`the panel set ${seen}`);
      Object.assign(box, { x: 41.25, w: 57.5 });
      while (seen.pop() && seen.length) {
        utbUndo.undo();
        if (terms() !== seen.at(-1)) throw Error(`undo gave ${terms()} for ${seen.at(-1)}`);
      }
      if (box.x !== 41.25 || box.w !== 57.5) throw Error(`undoing a change of the panel's moved the box to ${box.x}, ${box.w}`);
    } finally {
      utbState.selectedId = was;
      utbState.removeBox(box.id);
      removeBoxFromSVG(box.id);
      TextPanel.sync();
    }
  });
}

// The browser, editor and PDF export must all use the same page-space pens.
export async function exercise(page, doc, note) {
  if (doc.name === 'startup') {
    await panelSteps(page);
    note.push('panel changes undone, edges kept');
  }
  if (doc.name !== 'vector') return;
  const result = await page.evaluate(async () => {
    await FontCatalog.ready;
    if (!FontCatalog.fileUrl('Times New Roman', false, false)) return 'no Times New Roman';
    const px = GEO.docPxPerPt(), was = utbState.selectedId;
    const text = 'Some words appear in a paragraph with a first line indent.';
    const box = utbState.addBox({
      type: 'harfbuzz', page: 1, textMode: 'frame', frame: {},
      x: 72 * px, y: 260 * px, w: 126 * px, h: 100 * px,
      story: StoryCore.fromText(text, { color: '#000000' }, { firstIndent: 36, align: 'justify-left' }),
    });
    const group = () => document.querySelector('.utb-group[data-id="' + box.id + '"]');
    const choose = layout => {
      const menu = document.getElementById('tt-layout');
      menu.value = layout;
      menu.dispatchEvent(new Event('change', { bubbles: true }));
    };
    try {
      utbState.selectedId = box.id;
      renderBox(box);
      if (group().querySelector('.tt-word')) throw Error('Word layout on by default');
      let modern;
      for (const mode of ['word', 'distiller']) {
        choose(mode);
        await WordStory.ready(box);
        const rows = await storyWordLines(box);
        renderBox(box);
        if (rows?.length !== 3) throw Error(mode + ' rows ' + rows?.length + ' ' + WordStory.note(box, mode));
        // Word's files start a line 0.024 pt in, written with five significant digits
        const starts = mode === 'word' ? [108.02, 72.024] : [108, 72];
        if (rows[0].text !== 'Some words' || rows[0].xs[0] !== starts[0] * px || rows[1].xs[0] !== starts[1] * px)
          throw Error(mode + ' wrapping or indents');
        const chars = storyCharBoxes(box);
        if (chars.map(c => c.ch).join('') !== text) throw Error(mode + ' lost editor text');
        let i = 0;
        for (const row of rows) {
          for (const x of row.xs) {
            const actual = chars[i++].x;
            if (Math.abs(actual - x) > .04) throw Error(mode + ' preview ' + actual + ' vs export ' + x);
          }
          i++;  // soft wrap separator
        }
        if (Math.abs(storyFirstLine(box).baseline - rows[0].baselineY) > .04) throw Error('first baseline');
        if (mode === 'word') modern = rows[0].xs;
        else if (modern.every((x, i) => x === rows[0].xs[i])) throw Error('identical placements');
      }
      // A wide right inset must never let an invisible overflow column
      // into the saved PDF.
      box.frame.insetRight = 30;
      box.w += 30 * px;
      box.h = 18 * px;
      if ((await storyWordLines(box)).length !== 1) throw Error('hidden column exported');
      box.frame.hideOverflow = false;
      if ((await storyWordLines(box)).length !== 3) throw Error('visible overflow lost');
      box.w = 126 * px;
      box.h = 100 * px;
      delete box.frame.insetRight;
      delete box.frame.hideOverflow;
      const design = (await storyWordLines(box))[0].xs;
      const justify = document.getElementById('tt-old-justify');
      justify.value = 'printer';
      justify.dispatchEvent(new Event('change', { bubbles: true }));
      const printer = (await storyWordLines(box))[0].xs;
      if (design.every((x, i) => x === printer[i])) throw Error('printer justification unchanged');
      enterStoryEdit(box);
      choose('word');
      const key = k => group().querySelector('.tt-flow').dispatchEvent(
        new KeyboardEvent('keydown', { key: k, ctrlKey: true, bubbles: true, cancelable: true }));
      key('z');
      if (box.frame.layout !== 'distiller') throw Error('undo layout');
      key('y');
      if (box.frame.layout !== 'word') throw Error('redo layout');
      choose('distiller');
      commitStoryEdit();
      storyConvert(box, 'artistic');
      if (box.frame.layout !== 'distiller' || (await storyWordLines(box))?.length !== 1) throw Error('Artistic conversion');
      storyApplyChar(box, { sizePt: 11 });
      if (!(await storyWordLines(box))?.length || !WordStory.note(box, 'distiller').includes('Approximate')) throw Error('approximate size');
      storyApplyChar(box, { sizePt: 8.5 });
      if (group().querySelector('.tt-word') || !WordStory.note(box, 'distiller').includes('HarfBuzz')) throw Error('unsupported size');
      choose('harfbuzz');
      if (box.frame.layout || group().querySelector('.tt-word')) throw Error('reset');
      return 'Word + Distiller';
    } finally {
      utbState.selectedId = was;
      utbState.removeBox(box.id);
      removeBoxFromSVG(box.id);
      TextPanel.sync();
    }
  });
  note.push(result);
}
