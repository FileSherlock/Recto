// A bar pressed on the page brings its names up, in the real app: from a closed
// panel and from another panel, and without the bar being dragged along when the
// opening panel moves the page.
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
    if (Math.abs(is.x - was.x) > 2 || is.w !== was.w || Math.abs(is.y - was.y) > 2) throw new Error(`${from}: the bar moved: ${JSON.stringify([was, is])}`);
  }
  note.push('a bar pressed opens its names');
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
