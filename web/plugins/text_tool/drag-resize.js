// drag-resize.js
// SVG-native drag and resize for UnifiedTextBox elements.
// All deltas are computed in SVG coordinate space (= document pixel space)
// using getScreenCTM().inverse() — no manual zoom division needed.

(function initDragResize() {

  // Convert a screen (client) point to SVG document-space point
  function toSVGPoint(svgEl, clientX, clientY) {
    const pt = svgEl.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    return pt.matrixTransform(svgEl.getScreenCTM().inverse());
  }

  // All boxes that share a lineId on the same page (for grouped vertical drag)
  function getLineBoxes(box) {
    if (!box.lineId) return [box];
    return utbState.boxes.filter(b => b.lineId === box.lineId && b.page === box.page);
  }

  // All redaction-type boxes linked to a given lineId + page
  function getLinkedRedactions(lineId, page) {
    if (!lineId) return [];
    return utbState.boxes.filter(b => b.type === 'redaction' && b.lineId === lineId && b.page === page);
  }

  // ── Drag ──────────────────────────────────────────────────────

  // A press that moves less than this on the screen is a click: it selects and
  // moves nothing. A hand is never quite still, and a box moved a pixel by the
  // click that selected it is no longer where it was measured. Past it the box
  // is under the pointer again, and stays with it however far back it goes.
  const DRAG_START_PX = 4;

  function initDrag(downEvent, box, svgEl) {
    downEvent.preventDefault();
    downEvent.stopPropagation();

    const start = toSVGPoint(svgEl, downEvent.clientX, downEvent.clientY);
    const origX = box.x;

    // Snapshot all line boxes' Y positions for grouped vertical move
    const lineBoxes = getLineBoxes(box);
    const origYs = lineBoxes.map(b => b.y);
    const linkedReds = getLinkedRedactions(box.lineId, box.page);
    const origRedYs = linkedReds.map(b => b.y);
    const step = window.utbUndo?.capture([box, ...lineBoxes, ...linkedReds]);
    let dragged = false;

    function onMove(e) {
      if (!dragged && Math.hypot(e.clientX - downEvent.clientX, e.clientY - downEvent.clientY) < DRAG_START_PX) return;
      dragged = true;
      const cur = toSVGPoint(svgEl, e.clientX, e.clientY);
      const dx = cur.x - start.x;
      const dy = cur.y - start.y;

      // Dragged box: horizontal only
      box.x = origX + dx;
      renderBox(box);
      window.refreshRuler?.(); // keep the ruler marker glued to the box

      // Whole line: vertical only
      for (let i = 0; i < lineBoxes.length; i++) {
        lineBoxes[i].y = origYs[i] + dy;
        renderBox(lineBoxes[i]);
      }

      // Linked redactions: vertical sync
      for (let i = 0; i < linkedReds.length; i++) {
        linkedReds[i].y = origRedYs[i] + dy;
        renderBox(linkedReds[i]);
      }
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (dragged) window.utbUndo?.commit(step, 'move', `move:${box.id}`);
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  // ── Resize ────────────────────────────────────────────────────

  function initResize(downEvent, box, svgEl, edge) {
    downEvent.preventDefault();
    downEvent.stopPropagation();

    const start = toSVGPoint(svgEl, downEvent.clientX, downEvent.clientY);
    const origX = box.x;
    const origW = box.w;
    const step = window.utbUndo?.capture([box]);

    function onMove(e) {
      const cur = toSVGPoint(svgEl, e.clientX, e.clientY);
      const dx = cur.x - start.x;

      if (edge === 'r') {
        box.w = Math.max(4, origW + dx);
      } else {
        const clamped = Math.min(dx, origW - 4);
        box.x = origX + clamped;
        box.w = origW - clamped;
      }
      renderBox(box);

      // A resize only changes box.w — candidate widths (box.widths) are
      // invariant to it — so a width-matching plugin need only re-filter
      // against the live box.w, not re-measure.
      if (box.type === 'redaction') {
        if (typeof updateAllMatchesView === 'function') updateAllMatchesView(box.id);
        if (utbState.selectedId === box.id && typeof renderCandidates === 'function') {
          renderCandidates();
        }
      }
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.utbUndo?.commit(step, 'resize', `resize:${box.id}`);
      if (box.type === 'redaction' && typeof calculateWidthsForRedaction === 'function') {
        calculateWidthsForRedaction(box.id);
      }
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  // ── Resize a text frame by one of its eight handles ───────────
  // The text reflows as the frame changes (story-render.js lays it again on
  // every renderBox); a frame never gets smaller than MIN on either side.

  function initFrameResize(downEvent, box, svgEl, handle) {
    downEvent.preventDefault();
    downEvent.stopPropagation();
    const MIN = 8;
    const start = toSVGPoint(svgEl, downEvent.clientX, downEvent.clientY);
    const o = { x: box.x, y: box.y, w: box.w, h: box.h };
    const step = window.utbUndo?.capture([box]);

    function onMove(e) {
      const cur = toSVGPoint(svgEl, e.clientX, e.clientY);
      const dx = cur.x - start.x, dy = cur.y - start.y;
      let { x, y, w, h } = o;
      if (handle.includes('e')) w = Math.max(MIN, o.w + dx);
      if (handle.includes('w')) { const c = Math.min(dx, o.w - MIN); x = o.x + c; w = o.w - c; }
      if (handle.includes('s')) h = Math.max(MIN, o.h + dy);
      if (handle.includes('n')) { const c = Math.min(dy, o.h - MIN); y = o.y + c; h = o.h - c; }
      Object.assign(box, { x, y, w, h });
      renderBox(box);
      window.refreshRuler?.();
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.utbUndo?.commit(step, 'resize frame', `resize:${box.id}`);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  // ── Event delegation on SVG layers ───────────────────────────

  // We attach a single delegated listener to the document.
  // This avoids re-attaching on each renderBox call.

  document.addEventListener('mousedown', e => {
    const svgEl = e.target.closest('svg.text-layer');
    if (!svgEl) return;

    // Frame handle → resize the text frame
    if (e.target.classList.contains('utb-fh')) {
      const box = utbState.getBox(e.target.closest('.utb-group')?.dataset.id);
      if (box?.textMode === 'artistic' && typeof storyScaleDrag === 'function') storyScaleDrag(e, box, svgEl, e.target.dataset.handle);
      else if (box) initFrameResize(e, box, svgEl, e.target.dataset.handle);
      return;
    }

    // Edge handle → resize
    if (e.target.classList.contains('utb-edge')) {
      const group = e.target.closest('.utb-group');
      if (!group) return;
      const box = utbState.getBox(group.dataset.id);
      if (!box) return;
      initResize(e, box, svgEl, e.target.dataset.edge);
      return;
    }

    // Text or bbox → select + drag
    const group = e.target.closest('.utb-group');
    if (!group) {
      // Clicked on SVG background — deselect
      if (utbState.selectedId) {
        utbState.selectedId = null;
        deselectAllInSVG();
        if (typeof syncToolbarToSelection === 'function') syncToolbarToSelection();
        if (typeof syncNameSettingsUI === 'function') syncNameSettingsUI();
        if (typeof renderCandidates === 'function') renderCandidates();
      }
      return;
    }

    if (e.target.classList.contains('utb-char-hit')) return; // handled by micro-typo

    const box = utbState.getBox(group.dataset.id);
    if (!box) return;

    // The Frame Text tool edits the text object it is pressed on, the caret
    // where it was pressed (Affinity: "click an object to select it")
    if (box.textMode && (state.activeTool === 'frame-text' || state.activeTool === 'art-text') && typeof enterStoryEdit === 'function') {
      e.preventDefault();
      e.stopPropagation();
      enterStoryEdit(box, { x: e.clientX, y: e.clientY });
      return;
    }

    // Select the box
    utbState.selectedId = box.id;
    selectBoxInSVG(box.id);
    if (typeof syncToolbarToBox === 'function') syncToolbarToBox(box);

    // If it's a redaction, also select it in the sidebar
    if (box.type === 'redaction' && typeof selectRedaction === 'function') {
      selectRedaction(box.id);
    }

    initDrag(e, box, svgEl);
  });

  // Deselect when clicking outside any SVG layer, toolbar, or sidebar
  document.addEventListener('mousedown', e => {
    if (e.target.closest('svg.text-layer')) return;
    if (e.target.closest('svg.ruler-layer')) return; // ruler marker drag must not deselect
    if (e.target.closest('#unified-options-bar-container')) return;
    if (e.target.closest('#tool-column')) return;
    if (e.target.closest('.floating-panel')) return;
    if (e.target.closest('.utb-nudge-popover')) return;
    if (e.target.closest('[data-side-panel]')) return;   // a side panel (the Text panel, a plugin's) acts on the selection
    if (utbState.selectedId) {
      utbState.selectedId = null;
      deselectAllInSVG();
      if (typeof syncToolbarToSelection === 'function') syncToolbarToSelection();
      if (typeof syncNameSettingsUI === 'function') syncNameSettingsUI();
      if (typeof renderCandidates === 'function') renderCandidates();
    }
  }, true); // capture phase so it fires before the SVG handler above

})();
