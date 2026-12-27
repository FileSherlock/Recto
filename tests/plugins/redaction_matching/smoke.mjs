// A bar pressed on the page brings its names up, in the real app: from a closed
// panel and from another panel, and without the bar being dragged along when the
// opening panel moves the page, or when the page goes to a bar half out of view.
export async function exercise(page, doc, note) {
  if (doc.name !== 'startup') return;
  const bar = () => page.evaluate(() => {
    const b = utbState.boxes.find(b => b.type === 'redaction' && b.page === state.currentPage);
    const r = b && document.querySelector(`.utb-group[data-id="${b.id}"]`)?.getBoundingClientRect();
    return r ? { id: b.id, x: b.x, w: b.w, y: b.y, at: [r.x + r.width / 2, r.y + r.height / 2] } : null;
  });
  const shown = id => page.evaluate(id => ({ open: !document.getElementById('tools-sidebar').classList.contains('hidden'), text: !document.getElementById('tt-studio')?.classList.contains('hidden'), selected: utbState.selectedId === id }), id);
  await page.evaluate(() => { window.setActiveTool?.(null); utbState.boxes.find(b => b.type === 'redaction' && b.page === state.currentPage) && selectRedaction(utbState.boxes.find(b => b.type === 'redaction' && b.page === state.currentPage).id); });
  await new Promise(done => setTimeout(done, 700));
  for (const [from, before] of [['closed', () => rmSetPanelOpen(false)], ['the Text panel', () => window.openTextStudio?.()]]) {
    await page.evaluate(before);
    await page.evaluate(() => { utbState.selectedId = null; deselectAllInSVG(); });
    await new Promise(done => setTimeout(done, 400));
    const was = await bar();
    if (!was) throw new Error('no bar on the page to press');
    await page.mouse.move(...was.at);
    await page.mouse.down();
    if ((await shown(was.id)).open) throw new Error(`${from}: the panel opened on the press, the page moves under the pointer`);
    await page.mouse.move(was.at[0] + 1, was.at[1]);      // a hand is never quite still
    await page.mouse.up();
    await new Promise(done => setTimeout(done, 400));
    const now = await shown(was.id), is = await bar();
    if (!now.open || now.text || !now.selected) throw new Error(`${from}: pressing a bar shows its names: ${JSON.stringify(now)}`);
    if (is.x !== was.x || is.w !== was.w || is.y !== was.y) throw new Error(`${from}: the click moved the bar: ${JSON.stringify([was, is])}`);
  }
  note.push('a bar pressed opens its names');
  // The viewer goes to a bar cut by its edge on the release of a click, never under
  // the held button: a drag took the bar and its whole line along with the page.
  const cut = await page.evaluate(() => {
    const v = els.viewerContainer, view = v.getBoundingClientRect();
    utbState.selectedId = null; deselectAllInSVG();
    for (const b of getRedactionBoxes().filter(b => b.page === state.currentPage)) for (const edge of ['bottom', 'top']) {
      const g = document.querySelector(`.utb-group[data-id="${b.id}"] .utb-bbox`), r0 = g.getBoundingClientRect();
      v.scrollTop += (r0.top + r0.bottom) / 2 - view[edge];
      const r = g.getBoundingClientRect(), at = [(r.left + r.right) / 2, edge === 'bottom' ? (r.top + view.bottom) / 2 : (r.bottom + view.top) / 2];
      if (r.top < view[edge] - 3 && r.bottom > view[edge] + 3 && document.elementFromPoint(...at)?.closest('.utb-group')?.dataset.id === b.id) return { id: b.id, at };
    }
    return null;
  });
  if (!cut) throw new Error('no bar of the page can be scrolled half out of view');
  const now = () => page.evaluate(id => {
    const b = utbState.getBox(id), r = document.querySelector(`.utb-group[data-id="${id}"] .utb-bbox`).getBoundingClientRect(), view = els.viewerContainer.getBoundingClientRect();
    return { x: b.x, line: JSON.stringify(utbState.boxes.filter(o => o === b || (b.lineId && o.lineId === b.lineId && o.page === b.page)).map(o => [o.y, o === b || o.x])),
      scroll: els.viewerContainer.scrollTop, whole: r.top >= view.top && r.bottom <= view.bottom };
  }, cut.id);
  const press = async dx => {
    await page.mouse.move(...cut.at);
    await page.mouse.down();
    await new Promise(done => setTimeout(done, 200));     // long enough for a page that scrolls to have moved
    await page.mouse.move(cut.at[0] + dx, cut.at[1]);
    await page.mouse.up();
    await new Promise(done => setTimeout(done, 700));     // … and to have come to rest
  };
  const was = await now();
  if (was.whole) throw new Error('the bar is not cut by the edge');
  await press(12);
  const dragged = await now();
  if (Math.abs(dragged.x - was.x - 12) > 0.01 || dragged.line !== was.line || dragged.scroll !== was.scroll)
    throw new Error(`a bar half out of view, dragged 12 px sideways, went with the page: ${JSON.stringify([was, dragged])}`);
  await page.evaluate(() => utbUndo.undo());
  await press(1);
  const clicked = await now();
  if (clicked.x !== was.x || clicked.line !== was.line) throw new Error(`the click moved a bar half out of view: ${JSON.stringify([was, clicked])}`);
  if (!clicked.whole) throw new Error('a bar half out of view was not brought into it');
  note.push('one half out of view follows the pointer, not the page');
  // Exercise the host's actual HarfBuzz space measurement. Tahoma Bold's
  // space differs from regular by more than a pen-exact bar allows.
  await page.evaluate(async () => {
    const style = { fontFamily: 'Tahoma', bold: true, italic: false, sizePt: 12, kerning: false, lineId: 'rm-test-style' };
    const space = await getNaturalSpaceWidth(style);
    if (!(space > 0)) throw Error('missing bold space measurement');
    const span = utbState.addBox({ type: 'embedded', ...style, baseCharPositions: [{ c: ' ', x: 0, w: space }] });
    const b = utbState.addBox({ type: 'redaction', ...style, page: 1, x: 20, y: 20, w: 100, h: 20 });
    try {
      await settleSpaceWidth(b);
      if (b.spaceWidth !== space) throw Error(`bold space expected ${space}, got ${b.spaceWidth}`);
    } finally {
      for (const box of [span, b]) {
        utbState.removeBox(box.id);
        document.querySelector(`.utb-group[data-id="${box.id}"]`)?.remove();
      }
    }
  });
  note.push('bold line space matches HarfBuzz');
  // A separate bar with one contradicted fit and one folded alternative,
  // independent of the startup document's filters and linked bars.
  await page.evaluate(() => {
    const selected = utbState.selectedId;
    const b = utbState.addBox({ type: 'redaction', page: 1, x: 20, y: 20, w: 100, h: 20, nameSettings: defaultNameSettings() });
    utbState.selectedId = b.id;
    try {
      const { key, list: [fit, miss] } = barNames(b);
      _measuredKey.set(b, key);
      b.refineInfo = { exact: true, x: b.x, w: b.w, left: {}, right: {} };
      b.widths = { [fit]: b.w, [miss]: b.w + 1 };
      b.verdicts = { [fit]: { verdict: 'contradicted' }, [miss]: { verdict: 'no-evidence' } };
      rmRenderBar();
      const row = () => document.querySelector('#rm-bar .rm-near .rm-fit');
      document.querySelector('#rm-bar .rm-near > summary').click();
      row().click();
      if (!row().classList.contains('is-pinned') || b.labelText !== caseName(b, miss)) throw Error('near miss did not pin');
      row().click();
      if (b.matchPick || b.labelText) throw Error('near miss did not unpin');
    } finally {
      utbState.removeBox(b.id);
      document.querySelector(`.utb-group[data-id="${b.id}"]`)?.remove();
      utbState.selectedId = selected;
      rmRenderBar();
    }
  });
  note.push('near miss pinned and unpinned');
  await exercisePills(page);
  note.push('caret drop and empty separator');
}

async function exercisePills(page) {
  // Edit the defaults so measurements on a selected bar cannot move the track.
  const saved = await page.evaluate(() => {
    const saved = { settings: state.nameSettings, selected: utbState.selectedId };
    utbState.selectedId = null;
    state.nameSettings = defaultNameSettings();
    rmUi.openFormat = 'f1';
    document.getElementById('rm-format-sec').open = true;
    rmRenderPanel();
    return saved;
  });
  const check = async expected => {
    const actual = await page.evaluate(() => [
      getActiveNameSettings().formats[0].pattern,
      document.querySelector('[data-act="ed-pattern"]').value,
      [...document.querySelectorAll('.rm-pills .rm-pill')].map(p => p.classList.contains('is-text')
        ? p.textContent.replaceAll('␣', ' ') : `{${p.textContent}}`).join(''),
    ]);
    if (actual.some(p => p !== expected)) throw Error(`expected ${expected} in format, input and track, got ${JSON.stringify(actual)}`);
  };
  try {
    const [first, , last] = await page.$$eval('.rm-pills .rm-pill', pills => {
      pills[0].scrollIntoView({ block: 'center' });
      return pills.map(p => {
        const r = p.getBoundingClientRect();
        return { left: r.left, x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
    });
    await page.mouse.move(last.x, last.y);
    await page.mouse.down();
    await page.mouse.move(first.left + 1, first.y, { steps: 5 });
    if (!await page.$('.rm-caret:not([hidden])')) throw Error('missing insertion caret');
    await page.mouse.up();
    await check('{Last} {First}');
    await page.click('.rm-pill.is-text');
    await page.focus('[data-act="text-input"]');
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await check('{Last}{First}');
    await page.keyboard.type(', ');
    await check('{Last}, {First}');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Escape');
    await check('{Last}{First}');
    if (await page.$('.rm-pop')) throw Error('Escape left the text editor open');
    // A blur after clearing a trailing text pill must not remove another part.
    await page.click('[data-act="pal-add"][data-add="text"]');
    await page.focus('[data-act="text-input"]');
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Tab');
    await check('{Last}{First}');
  } finally {
    await page.evaluate(saved => {
      cancelSettingsChange(null);
      state.nameSettings = saved.settings;
      utbState.selectedId = saved.selected;
      rebuildTemplateUnion();
      rmUi.openFormat = rmUi.pill = null;
      document.getElementById('rm-format-sec').open = false;
      rmRenderPanel();
    }, saved);
  }
}
