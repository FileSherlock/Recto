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
}
