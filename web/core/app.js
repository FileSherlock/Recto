/* =========================================================
       Initialization
       ========================================================= */
    (async function init() {
      // 1. Event Listeners for Viewer functionality
      els.toggleSidebarBtn.addEventListener('click', () => {
        els.sidebar.classList.toggle('hidden');
        els.toggleSidebarBtn.classList.toggle('active');
      });

      // Right-panel toggles (e.g. the candidates "tools sidebar") are wired by
      // the plugins that own those panels — the core knows of no right panel.

      // ── Tools: one at a time ──────────────────────────────────
      // One switch for whatever the user has in hand. A tool is a button, and
      // may have a contextual bar (an element with class "options-bar") and a
      // cursor over the page; `onChange(on)` tells its plugin it was taken up
      // or put down. Taking one up — or opening any contextual bar — puts the
      // one before down, whichever plugins they belong to: two tools never
      // answer the same press on the page, and no bar outlives its tool.
      // The core never names a plugin's tool here.
      const _tools = new Map();          // id → { button, bar, cursor, onChange, onPage }
      const _subtoolbarButtons = [];

      function switchTo(id, bar, button) {
        const previous = state.activeTool;
        state.activeTool = id;
        document.querySelectorAll('#unified-options-bar-container .options-bar')
          .forEach(b => b.classList.toggle('hidden', b !== bar));
        _subtoolbarButtons.forEach(b => b.classList.toggle('active', b === button));
        els.viewer.style.cursor = _tools.get(id)?.cursor || 'default';
        window.relayoutRibbon?.();
        if (previous === id) return;
        _tools.get(previous)?.onChange?.(false);
        _tools.get(id)?.onChange?.(true);
        PDFHooks.emit('tool:changed', { tool: id, previous, onPage: !!_tools.get(id)?.onPage });
      }

      // A toggle whose bar is no tool of its own: the button is put out when
      // something else is taken up; its plugin opens the bar on click.
      window.registerSubtoolbar = function (button) {
        if (button && !_subtoolbarButtons.includes(button)) _subtoolbarButtons.push(button);
      };

      // `onPage`: every press on the page is this tool's (a selection or an
      // edit left over from another one would answer the keyboard meanwhile).
      window.registerTool = function (id, { button = null, bar = null, cursor = '', onChange = null, onPage = false } = {}) {
        _tools.set(id, { button, bar, cursor, onChange, onPage });
        window.registerSubtoolbar(button);
        button?.addEventListener('click', () => window.setActiveTool(state.activeTool === id ? null : id));
      };

      window.setActiveTool = function (id) {
        if (id === state.activeTool) return;
        const tool = _tools.get(id);
        if (tool) switchTo(id, tool.bar, tool.button);
        else if (state.activeTool) switchTo(null, null, null);   // no tool in hand: another bar stays open
      };

      // Only `.options-bar` (contextual) bars are switched; a plugin's
      // `.ribbon-bar` is persistent and is never hidden here.
      window.openSubtoolbar = function openSubtoolbar(barToShow, btnToActivate) {
        const owner = barToShow ? [..._tools].find(([, t]) => t.bar === barToShow)?.[0] : null;
        switchTo(owner ?? null, barToShow || null, barToShow ? btnToActivate : null);
      };

      // Escape puts the tool down — on the window, after every plugin's own
      // use of the key (a drag, an edit, a selection: they preventDefault)
      window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.defaultPrevented || !state.activeTool) return;
        const t = e.target;
        if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
        window.setActiveTool(null);
      });

      if (els.toolAddBoxBtn) window.registerTool('add-box', { button: els.toolAddBoxBtn, cursor: 'crosshair' });

      // Set initial state — no contextual bar open
      openSubtoolbar(null, null);

      function triggerZoomCheck(mouseX = null, mouseY = null) {
        let val = parseInt(els.zoomInputElem.value.replace('%', ''));
        if (!isNaN(val)) {
          const newZoom = val / 100;
          processZoomFromText(newZoom, mouseX, mouseY);
        } else {
          updateZoomLevelText();
        }
      }

      // Zoom commands
      els.zoomInBtn.addEventListener('click', () => { 
        els.zoomInputElem.value = `${Math.round(state.currentZoom * 1.1 * 100)}%`;
        triggerZoomCheck();
      });
      els.zoomOutBtn.addEventListener('click', () => { 
        els.zoomInputElem.value = `${Math.round(state.currentZoom / 1.1 * 100)}%`;
        triggerZoomCheck();
      });
      els.zoomInputElem.addEventListener('change', () => triggerZoomCheck());

      // Click to add box/text tool logic. What sits over the page but is not
      // the page — a control, or anything a plugin marks [data-page-ui] (a
      // ruler, a popover) — is used when pressed, never placed on.
      els.viewer.addEventListener('mousedown', async (e) => {
        if (state.activeTool !== 'add-box' || e.button !== 0) return;
        const pageEl = e.target.closest('.page-container');
        if (!pageEl) return;
        if (e.target.closest('[data-page-ui], button, input, select, textarea, label, a[href]')) return;

        const pageNum = parseInt(pageEl.id.replace('pageContainer', ''));

        // Map screen click → document-space coordinates via the SVG text layer's
        // getScreenCTM().  This is immune to toolbar layout shifts, scroll offsets
        // and CSS scale-factor sizing.
        let pxX, pxY;
        const svg = pageEl.querySelector('svg.text-layer');
        if (svg && typeof svg.getScreenCTM === 'function') {
          const pt = svg.createSVGPoint();
          pt.x = e.clientX;
          pt.y = e.clientY;
          const transformed = pt.matrixTransform(svg.getScreenCTM().inverse());
          pxX = transformed.x;
          pxY = transformed.y;
        } else {
          // Fallback for pages without an SVG layer yet
          const rect = pageEl.getBoundingClientRect();
          const scale = state.currentZoom || 1.0;
          pxX = (e.clientX - rect.left) / scale;
          pxY = (e.clientY - rect.top) / scale;
        }

        if (typeof handleManualAddBox === 'function') handleManualAddBox(pageNum, pxX, pxY);
        window.setActiveTool(null);
      });

      // Ctrl+Wheel Zoom
      els.viewerContainer.addEventListener('wheel', (e) => {
        if (e.ctrlKey) {
          e.preventDefault();
          const newZoom = state.currentZoom * Math.pow(1.005, -e.deltaY);
          els.zoomInputElem.value = `${Math.round(newZoom * 100)}%`;
          
          const rect = els.viewerContainer.getBoundingClientRect();
          const mouseX = e.clientX - rect.left;
          const mouseY = e.clientY - rect.top;
          
          triggerZoomCheck(mouseX, mouseY);
        }
      }, { passive: false });

      // Drag overlay standard
      window.addEventListener('dragover', (e) => { e.preventDefault(); els.dragOverlay.classList.remove('hidden'); });
      els.dragOverlay.addEventListener('dragleave', (e) => { e.preventDefault(); els.dragOverlay.classList.add('hidden'); });
      window.addEventListener('drop', (e) => {
        e.preventDefault();
        els.dragOverlay.classList.add('hidden');
        if (e.dataTransfer.files.length > 0) {
          const t = e.dataTransfer.files[0].type;
          const name = e.dataTransfer.files[0].name.toLowerCase();
          const accepted = t === 'application/pdf' || t.startsWith('image/') ||
            /\.(pdf|png|jpe?g|tiff?|bmp|webp)$/.test(name);
          if (accepted) {
            els.pdfFile.files = e.dataTransfer.files;
            handleFileUpload();
          }
        }
      });

      // Regular file select
      els.pdfFile.addEventListener('change', handleFileUpload);
      document.getElementById('upload-pdf-btn')?.addEventListener('click', () => els.pdfFile.click());

      // Jump to page
      els.pageInputElem.addEventListener('change', (e) => {
        if (!state.numPages) return;
        let p = parseInt(e.target.value);
        if (isNaN(p) || p < 1) p = 1;
        if (p > state.numPages) p = state.numPages;
        e.target.value = p;
        goToPage(p);
      });

      if (els.prevPageBtn) {
        els.prevPageBtn.addEventListener('click', () => {
          if (state.currentPage > 1) goToPage(state.currentPage - 1);
        });
      }
      if (els.nextPageBtn) {
        els.nextPageBtn.addEventListener('click', () => {
          if (state.currentPage < state.numPages) goToPage(state.currentPage + 1);
        });
      }

      // Core toolbar wiring is complete — plugins attach their own buttons /
      // option-bar controls now (e.g. webgl_mask wires its mask toggle here).
      await PDFHooks.emit('ui:ready');

      // 3. Auto-load the sample document on startup — after every script in
      // the page has run. Plugin scripts (scripts_after_app) come after this
      // one and subscribe to 'document:loaded' when they parse; the document
      // service can open the file and render page 1 before they have, and the
      // event would fire for nobody (the startup document then showed no
      // embedded text and no OCR until the next load). DOMContentLoaded is
      // the point at which every synchronous script has executed.
      if (document.readyState === 'loading') {
        await new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }));
      }
      // generated/default-document.json (written by the build) names the PDF
      // in assets/pdfs/, if there is one (or ?doc=<same-origin-path> overrides it).
      // A document the user opens while it is still on its way wins: the startup
      // one then stands down.
      const userOpened = () => !!(state.currentFile || openDocument.turn);
      const docParam = new URLSearchParams(window.location.search).get('doc');
      const safeLocalUrl = u => typeof u === 'string' && u.length > 0 && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(u);
      let showedStartupLoader = false;
      try {
        let target = null;
        if (safeLocalUrl(docParam)) {
          const cleanName = decodeURIComponent(docParam.split('?')[0].split('#')[0]).split('/').filter(Boolean).pop() || 'Document';
          target = { url: docParam, name: cleanName };
        } else {
          const resp = await fetch('generated/default-document.json', { cache: 'no-cache' });
          const startup = resp.ok ? await resp.json() : null;
          if (startup?.file) {
            target = { url: `${startup.file}?v=${startup.v}`, name: startup.name || 'Sample document' };
          }
        }
        if (target && !userOpened()) {
          showedStartupLoader = true;
          els.titleElem.textContent = target.name;
          els.loader?.classList.remove('hidden');
          els.placeholderText?.classList.add('hidden');
          els.placeholder?.querySelector('.material-symbols-outlined')?.classList.add('hidden');

          const file = await fetch(target.url);
          if (!file.ok) throw new Error(`${target.url}: ${file.status}`);
          const blob = await file.blob();
          if (userOpened()) return;
          state.hasPdf = /\.pdf$/i.test(target.name) || blob.type === 'application/pdf';
          els.titleElem.textContent = target.name;
          await openDocument(blob, target.name, null);
          els.placeholder?.classList.add('hidden');
        }
      } catch (e) {
        if (!e?.superseded && !userOpened() && showedStartupLoader) {
          showNoDocument(`Could not open startup document: ${e.message}`);
        }
        console.warn('Auto-load of the sample document failed:', e.message);
      }

    })();
/* =========================================================
       The tool column, the ribbon's overflow, the panels
       ========================================================= */
// The core owns the chrome and names no plugin: it arranges whatever buttons
// the build put into the column, moves whatever ribbon groups do not fit, and
// shows whatever settings sections the plugins contributed.

// ── The tool column ─────────────────────────────────────────
// Every plugin's toolbar buttons, in plugin order by default. The column shows
// what the open document can use; a button says so itself:
//   data-tool-default="more"     a tool few need: under More tools
//   data-tool-default="useful"   there too, until its plugin finds that this
//                                document has something for it
//                                (window.setToolUseful(id, true))
// The user picks which are shown and in what order (the Customise panel), and
// that choice stands above both; it is this browser's (localStorage). A tool taken out of the column moves into
// #tool-column-overflow — the "More tools" popover — so it keeps working and
// stays reachable.
(function toolColumn() {
  const KEY = 'recto.toolColumn';
  const items = document.getElementById('tool-column-items');
  const overflow = document.getElementById('tool-column-overflow');
  const moreBtn = document.getElementById('tool-column-more');
  const customiseBtn = document.getElementById('tool-column-customise');
  const panel = document.getElementById('tool-customise');
  const list = document.getElementById('tool-customise-list');
  if (!items || !overflow) return;

  const buttonsOf = el => [...el.querySelectorAll(':scope > button[id]')];
  const natural = buttonsOf(items).map(b => b.id);            // the plugins' order
  const all = () => [...buttonsOf(items), ...buttonsOf(overflow)];
  // the tools' names as their fragments give them — a plugin may change a
  // button's tooltip later (an undo button says what it would undo)
  const labels = new Map(buttonsOf(items).map(b => [b.id, b.title || b.getAttribute('aria-label') || b.id]));
  const labelOf = b => labels.get(b.id) || b.id;

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      // (kept before there were defaults: every tool was in the column, and what was left there was meant to be)
      if (s && Array.isArray(s.order) && Array.isArray(s.hidden)) return { ...s, shown: s.shown ?? s.order.filter(id => !s.hidden.includes(id)) };
    } catch { /* nothing kept, or not readable: the default */ }
    return { order: [], hidden: [], shown: [] };
  }
  function save(prefs) {
    try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* private window, full disk: this session only */ }
  }
  const useful = new Set();                                   // tools this document has something for
  function inColumn(b) {
    if (prefs.shown.includes(b.id)) return true;
    if (prefs.hidden.includes(b.id)) return false;
    const by = b.dataset.toolDefault;
    return !by || (by === 'useful' && useful.has(b.id));
  }
  function apply() {
    const byId = new Map(all().map(b => [b.id, b]));
    const order = [...prefs.order.filter(id => byId.has(id)), ...natural.filter(id => !prefs.order.includes(id))];
    for (const id of order) { const b = byId.get(id); (inColumn(b) ? items : overflow).appendChild(b); }
    const anyHidden = !!overflow.querySelector('button');
    moreBtn?.classList.toggle('hidden', !anyHidden);
    if (!anyHidden) overflow.classList.add('hidden');
  }
  let prefs = load();
  apply();
  window.setToolUseful = (id, yes = true) => {
    if (useful.has(id) === !!yes) return;
    if (yes) useful.add(id); else useful.delete(id);
    apply();
  };
  PDFHooks.on('document:opening', () => { useful.clear(); apply(); });

  // "More tools": the hidden buttons, next to the column
  moreBtn?.addEventListener('click', e => { e.stopPropagation(); overflow.classList.toggle('hidden'); });
  document.addEventListener('mousedown', e => {
    if (!overflow.classList.contains('hidden') && !overflow.contains(e.target) && e.target !== moreBtn && !moreBtn.contains(e.target))
      overflow.classList.add('hidden');
  }, true);

  // Customise: the list mirrors the column; every change is applied at once
  function fill() {
    if (!list) return;
    list.innerHTML = '';
    const byId = new Map(all().map(b => [b.id, b]));
    const order = [...prefs.order.filter(id => byId.has(id)), ...natural.filter(id => !prefs.order.includes(id))];
    order.forEach((id, i) => {
      const b = byId.get(id);
      const li = document.createElement('li');
      li.dataset.id = id;
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = inColumn(b); cb.title = 'Show in the column';
      const icon = document.createElement('span');
      icon.className = 'tc-icon';
      if (b.firstElementChild) icon.appendChild(b.firstElementChild.cloneNode(true));
      const label = document.createElement('span');
      label.className = 'tc-label'; label.textContent = labelOf(b);
      const up = document.createElement('button'), down = document.createElement('button');
      up.className = 'tc-move'; up.textContent = '▲'; up.title = 'Move up'; up.disabled = i === 0;
      down.className = 'tc-move'; down.textContent = '▼'; down.title = 'Move down'; down.disabled = i === order.length - 1;
      up.addEventListener('click', () => move(id, -1));
      down.addEventListener('click', () => move(id, 1));
      cb.addEventListener('change', () => choose(id, cb.checked));
      li.append(cb, icon, label, up, down);
      list.appendChild(li);
    });
  }
  function move(id, by) {
    const order = [...list.children].map(li => li.dataset.id);
    const i = order.indexOf(id), j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    commit({ ...prefs, order });
  }
  function choose(id, show) {
    const without = l => l.filter(x => x !== id);
    commit({ ...prefs, shown: show ? [...without(prefs.shown), id] : without(prefs.shown), hidden: show ? without(prefs.hidden) : [...without(prefs.hidden), id] });
  }
  function commit(to) {
    prefs = to;
    save(prefs);
    apply();
    fill();
  }
  customiseBtn?.addEventListener('click', () => {
    const open = panel?.classList.contains('hidden');
    closePanels();
    if (open) { fill(); panel.classList.remove('hidden'); }
  });
  document.getElementById('tool-customise-close')?.addEventListener('click', () => panel?.classList.add('hidden'));
  closesByItself(panel, customiseBtn);
  document.getElementById('tool-customise-reset')?.addEventListener('click', () => {
    try { localStorage.removeItem(KEY); } catch { /* nothing to remove */ }
    prefs = { order: [], hidden: [], shown: [] };
    apply();
    fill();
  });
})();

// ── The ribbon's overflow ──────────────────────────────────
// The ribbon is one line. When its visible groups are wider than the row,
// the trailing groups (in reading order: bars by their CSS `order`, groups in
// bar order) move under the "More" button, into #ribbon-overflow, and come
// back the moment there is room — the width changes, a bar opens or closes,
// a group is shown or hidden. A group keeps its element and its listeners
// wherever it sits.
(function ribbonOverflow() {
  const row = document.getElementById('text-toolbar-row');
  const more = document.getElementById('ribbon-more');
  const menu = document.getElementById('ribbon-overflow');
  if (!row || !more || !menu) return;
  const moved = [];          // { group, divider, parent }, in the order they left the row
  let busy = false, queued = false;

  const shown = el => !el.classList.contains('hidden');
  const fits = () => row.scrollWidth <= row.clientWidth + 1;
  function restoreAll() {
    while (moved.length) {
      const { group, divider, parent } = moved.pop();
      if (divider) parent.appendChild(divider);
      parent.appendChild(group);
    }
  }
  function groupsInReadingOrder() {
    const bars = [...row.children].filter(el => shown(el) && el.matches('.ribbon-bar, .options-bar'));
    bars.sort((a, b) => (+getComputedStyle(a).order || 0) - (+getComputedStyle(b).order || 0));
    return bars.flatMap(bar => [...bar.querySelectorAll(':scope > .options-group')].filter(shown).map(g => ({ g, bar })));
  }
  function relayout() {
    if (busy) return;
    busy = true;
    try {
      restoreAll();
      more.classList.add('hidden');
      if (fits()) { menu.classList.add('hidden'); return; }
      more.classList.remove('hidden');
      const groups = groupsInReadingOrder();
      // the last group leaves first, and each goes in at the top of the menu:
      // the menu keeps the row's reading order
      while (!fits() && groups.length) {
        const { g, bar } = groups.pop();
        const prev = g.previousElementSibling;
        const divider = prev && prev.classList.contains('options-divider') ? prev : null;
        moved.push({ group: g, divider, parent: bar });
        menu.prepend(g);
        if (divider) menu.prepend(divider);
      }
      if (!moved.length) { more.classList.add('hidden'); menu.classList.add('hidden'); }
    } finally { busy = false; }
  }
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; relayout(); });
  }
  window.relayoutRibbon = schedule;

  new ResizeObserver(schedule).observe(row);
  // a bar opened or closed, a group shown or hidden — never the moves above
  // (those change no class)
  new MutationObserver(schedule).observe(row, { subtree: true, attributes: true, attributeFilter: ['class'] });
  more.addEventListener('click', e => { e.stopPropagation(); menu.classList.toggle('hidden'); });
  document.addEventListener('mousedown', e => {
    if (!menu.classList.contains('hidden') && !menu.contains(e.target) && !more.contains(e.target)) menu.classList.add('hidden');
  }, true);
  schedule();
})();

// ── Floating panels ────────────────────────────────────────
// A floating panel goes when the user turns to something else: a press outside
// it (its own button apart — that one toggles it) or Escape.
function closesByItself(panel, btn) {
  if (!panel) return;
  const open = () => !panel.classList.contains('hidden');
  document.addEventListener('mousedown', e => {
    if (open() && !panel.contains(e.target) && !btn?.contains(e.target)) panel.classList.add('hidden');
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !open()) return;
    e.preventDefault();          // the tool in hand waits for the next one
    panel.classList.add('hidden');
  });
}

// ── The Settings panel ─────────────────────────────────────
// One panel, a section per plugin (its `settings` fragment). Without any
// section there is nothing to open, and the button goes — also when a plugin
// later moves its section somewhere of its own (a panel of another plugin's
// that hosts it), so it is watched.
function closePanels() {
  document.querySelectorAll('.floating-panel').forEach(p => p.classList.add('hidden'));
}
(function settingsPanel() {
  const btn = document.getElementById('toggle-settings');
  const panel = document.getElementById('settings-panel');
  const sections = document.getElementById('settings-sections');
  if (!btn || !panel) return;
  const shown = () => {
    const any = !!sections?.children.length;
    btn.classList.toggle('hidden', !any);
    if (!any) { panel.classList.add('hidden'); btn.classList.remove('active'); }
  };
  shown();
  if (sections) new MutationObserver(shown).observe(sections, { childList: true });
  // the button is lit while the panel is open, whoever opens or closes it
  // (another panel's closePanels() among them)
  new MutationObserver(() => btn.classList.toggle('active', !panel.classList.contains('hidden')))
    .observe(panel, { attributes: true, attributeFilter: ['class'] });
  btn.addEventListener('click', () => {
    const open = panel.classList.contains('hidden');
    closePanels();
    if (open) panel.classList.remove('hidden');
    btn.classList.toggle('active', open);
  });
  document.getElementById('settings-close')?.addEventListener('click', () => { panel.classList.add('hidden'); btn.classList.remove('active'); });
  closesByItself(panel, btn);
})();
