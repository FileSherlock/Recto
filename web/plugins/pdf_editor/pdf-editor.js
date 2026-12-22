// pdf-editor.js — Real embedded PDF text editing, page rotation/deletion,
// live Apply, and clean PDF saving (Ctrl+S).
//
// Modular & self-contained: talks to core only via Doc, PDFHooks, state,
// openDocument/goToPage, and attaches to text_tool's utbState/renderBox via
// guarded globals so dragging any plugin out never throws.

(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const peState = {
    editMode: false,
    busy: false,
    docHash: null,
    // Map<boxId, { id, page, text, x, y, w, h, fontFamily, sizePt, bold, italic, underline, strikethrough, color, paperHex, inkHex }>
    originals: new Map(),
    hydratedPages: new Set(),
    // Registered external operation providers (e.g. redact_tool): Set<() => { redactions?, textEdits?, addedBoxes? }>
    sources: new Set(),
    toastTimer: null,
  };

  let worker = null;
  let workerReady = null;
  let reqSeq = 1;
  const pending = new Map();
  const pagePixelCache = new Map(); // pageNum -> Promise<raster|null>

  const absolute = p => new URL(assetURL(p), document.baseURI).href;

  function showToast(msg, ms = 2200) {
    let el = document.getElementById('pe-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pe-toast';
      el.className = 'pe-toast hidden';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(peState.toastTimer);
    peState.toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  // ── Worker management ───────────────────────────────────────────────────

  function terminateWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
      workerReady = null;
    }
    for (const [, job] of pending) job.reject(new Error('cancelled'));
    pending.clear();
  }

  function workerCall(msg, transfer = []) {
    return new Promise((resolve, reject) => {
      if (!worker) { reject(new Error('PDF writer worker unavailable')); return; }
      const id = reqSeq++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...msg }, transfer);
    });
  }

  function ensureWorker() {
    if (workerReady) return workerReady;
    worker = new Worker(assetURL('plugins/pdf_editor/pdf-write-worker.js'), { type: 'module' });
    worker.onmessage = e => {
      const { id, ok, pdfBytes, error } = e.data || {};
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      if (ok) job.resolve(pdfBytes);
      else job.reject(new Error(error || 'PDF write failed'));
    };
    worker.onerror = e => {
      const err = new Error(e.message || 'PDF write worker error');
      terminateWorker();
      for (const [, job] of pending) job.reject(err);
      pending.clear();
    };
    workerReady = workerCall({
      type: 'init',
      urls: {
        base: document.baseURI,
        mupdf: absolute('vendor/mupdf/mupdf.js'),
        wasm: absolute('vendor/mupdf/mupdf-wasm.wasm'),
        fontsJson: new URL('generated/fonts.json', document.baseURI).href,
      },
    });
    return workerReady;
  }

  // ── Paper & ink colour sampling from page pixels ────────────────────────

  function getPageRaster(pageNum) {
    if (!Doc.info) return Promise.resolve(null);
    if (!pagePixelCache.has(pageNum)) {
      pagePixelCache.set(pageNum, Doc.pagePixels(pageNum, { gray: false }).catch(() => null));
    }
    return pagePixelCache.get(pageNum);
  }

  function rgbToHex(r, g, b) {
    const h = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return `#${h(r)}${h(g)}${h(b)}`;
  }

  function samplePaperAndInk(raster, size, box) {
    if (!raster || !raster.samples || !size?.width || !size?.height) {
      return { paperHex: '#ffffff', inkHex: '#000000' };
    }
    const sx = raster.width / size.width;
    const sy = raster.height / size.height;
    const x0 = Math.max(0, Math.floor(box.x * sx));
    const y0 = Math.max(0, Math.floor(box.y * sy));
    const x1 = Math.min(raster.width - 1, Math.ceil((box.x + box.w) * sx));
    const y1 = Math.min(raster.height - 1, Math.ceil((box.y + box.h) * sy));
    const c = raster.components || 3;
    const px = (x, y) => {
      const idx = (y * raster.width + x) * c;
      return c === 1
        ? [raster.samples[idx], raster.samples[idx], raster.samples[idx]]
        : [raster.samples[idx], raster.samples[idx + 1], raster.samples[idx + 2]];
    };

    // Paper: border ring 2px outside box
    const ring = [];
    const rx0 = Math.max(0, x0 - 2), ry0 = Math.max(0, y0 - 2);
    const rx1 = Math.min(raster.width - 1, x1 + 2), ry1 = Math.min(raster.height - 1, y1 + 2);
    for (let x = rx0; x <= rx1; x += 3) {
      ring.push(px(x, ry0), px(x, ry1));
    }
    ring.sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]));
    const pMid = ring.length ? ring[Math.floor(ring.length * 0.75)] : [255, 255, 255];
    const paperHex = rgbToHex(pMid[0], pMid[1], pMid[2]);

    // Ink: darkest pixels inside box
    let bestLum = 999, ink = [0, 0, 0];
    const stepX = Math.max(1, Math.floor((x1 - x0) / 30));
    const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
    for (let y = y0; y <= y1; y += stepY) {
      for (let x = x0; x <= x1; x += stepX) {
        const rgb = px(x, y);
        const lum = 0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2];
        if (lum < bestLum) { bestLum = lum; ink = rgb; }
      }
    }
    const inkHex = bestLum < 225 ? rgbToHex(ink[0], ink[1], ink[2]) : '#000000';
    return { paperHex, inkHex };
  }

  // ── Tracking embedded boxes, whiteout masking & dirty state ─────────────

  function ensureDocHashSync() {
    if (peState.opening) return false;
    const curHash = state?.docHash || null;
    if (peState.docHash !== curHash) {
      peState.originals.clear();
      peState.hydratedPages.clear();
      pagePixelCache.clear();
      peState.docHash = curHash;
    }
    return !!curHash;
  }

  function snapshotEmbeddedBoxes() {
    if (typeof utbState === 'undefined' || !ensureDocHashSync()) return;
    for (const box of utbState.boxes) {
      if (box.type !== 'embedded') continue;
      peState.hydratedPages.add(box.page);
      if (!peState.originals.has(box.id)) {
        const snapHash = peState.docHash;
        const snap = {
          id: box.id,
          page: box.page,
          text: box.text,
          x: box.x,
          y: box.y,
          w: box.w,
          h: box.h,
          fontFamily: box.fontFamily,
          sizePt: box.sizePt,
          bold: !!box.bold,
          italic: !!box.italic,
          underline: !!box.underline,
          strikethrough: !!box.strikethrough,
          color: box.color || null,
          paperHex: '#ffffff',
          inkHex: '#000000',
        };
        peState.originals.set(box.id, snap);
        // Refine paper & ink colours asynchronously once per page
        Promise.all([getPageRaster(box.page), Doc.pageSize(box.page).catch(() => null)]).then(([ras, sz]) => {
          if (!ras || !sz || peState.docHash !== snapHash) return;
          const sampled = samplePaperAndInk(ras, sz, snap);
          snap.paperHex = sampled.paperHex;
          snap.inkHex = sampled.inkHex;
          if (isBoxEdited(box, snap)) syncBoxVisual(box, snap);
        });
      }
    }
  }

  function isBoxEdited(box, orig) {
    if (!orig) return false;
    return box.text !== orig.text
      || Math.abs(box.x - orig.x) > 0.6
      || Math.abs(box.y - orig.y) > 0.6
      || box.fontFamily !== orig.fontFamily
      || Math.abs(box.sizePt - orig.sizePt) > 0.05
      || !!box.bold !== orig.bold
      || !!box.italic !== orig.italic
      || !!box.underline !== orig.underline
      || !!box.strikethrough !== orig.strikethrough
      || (box.color || null) !== orig.color;
  }

  function syncBoxVisual(box, orig) {
    const group = document.querySelector(`.utb-group[data-id="${box.id}"]`);
    if (!group) return;
    const edited = isBoxEdited(box, orig);
    if (edited) {
      group.dataset.peEdited = '1';
      let mask = group.querySelector('.pe-whiteout');
      if (!mask) {
        mask = document.createElementNS(SVG_NS, 'rect');
        mask.setAttribute('class', 'pe-whiteout');
        group.insertBefore(mask, group.firstChild);
      }
      mask.setAttribute('x', (orig.x - 1.5).toFixed(2));
      mask.setAttribute('y', (orig.y - 1).toFixed(2));
      mask.setAttribute('width', Math.max(2, orig.w + 3).toFixed(2));
      mask.setAttribute('height', Math.max(2, orig.h + 2).toFixed(2));
      mask.setAttribute('fill', orig.paperHex || '#ffffff');
      const textEl = group.querySelector('.utb-text');
      if (textEl && !box.color) textEl.style.fill = orig.inkHex || '#000000';
    } else {
      delete group.dataset.peEdited;
      group.querySelector('.pe-whiteout')?.remove();
    }
  }

  function syncDeletedMasksOnPage(pageNum) {
    const container = document.getElementById(`pageContainer${pageNum}`);
    const svg = container?.querySelector('svg.text-layer');
    if (!svg || typeof utbState === 'undefined') return;
    if (typeof _utbFetchState !== 'undefined' && !_utbFetchState.hydrated.has(pageNum)) return;

    let layer = svg.querySelector('g.pe-deleted-layer');
    const liveIds = new Set(utbState.boxes.filter(b => b.page === pageNum).map(b => b.id));
    const deleted = [];
    for (const orig of peState.originals.values()) {
      if (orig.page === pageNum && !liveIds.has(orig.id)) deleted.push(orig);
    }
    if (!deleted.length) {
      layer?.remove();
      return;
    }
    const sig = deleted.map(d => `${d.id}:${d.paperHex}`).join(',');
    if (layer && layer.dataset.sig === sig) return;
    if (!layer) {
      layer = document.createElementNS(SVG_NS, 'g');
      layer.setAttribute('class', 'pe-deleted-layer');
      svg.insertBefore(layer, svg.firstChild);
    }
    layer.dataset.sig = sig;
    layer.replaceChildren(...deleted.map(orig => {
      const r = document.createElementNS(SVG_NS, 'rect');
      r.setAttribute('class', 'pe-whiteout');
      r.setAttribute('x', (orig.x - 1.5).toFixed(2));
      r.setAttribute('y', (orig.y - 1).toFixed(2));
      r.setAttribute('width', Math.max(2, orig.w + 3).toFixed(2));
      r.setAttribute('height', Math.max(2, orig.h + 2).toFixed(2));
      r.setAttribute('fill', orig.paperHex || '#ffffff');
      return r;
    }));
  }

  function countPendingChanges() {
    let count = 0;
    if (typeof utbState !== 'undefined') {
      snapshotEmbeddedBoxes();
      const liveById = new Map(utbState.boxes.map(b => [b.id, b]));
      for (const [id, orig] of peState.originals) {
        const box = liveById.get(id);
        if (!box) {
          const hydrated = typeof _utbFetchState === 'undefined'
            ? peState.hydratedPages.has(orig.page)
            : _utbFetchState.hydrated.has(orig.page);
          if (hydrated) count++;
        } else if (isBoxEdited(box, orig)) {
          count++;
        }
      }
      for (const box of utbState.boxes) {
        if (box.type === 'harfbuzz' && (box.text?.trim() || box.story)) count++;
      }
    }
    for (const fn of peState.sources) {
      try {
        const ext = fn({ countOnly: true }) || {};
        count += (ext.count ?? ((ext.redactions?.length || 0) + (ext.textEdits?.length || 0) + (ext.addedBoxes?.length || 0)));
      } catch {}
    }
    return count;
  }

  function refreshAllVisuals() {
    if (typeof utbState !== 'undefined') {
      snapshotEmbeddedBoxes();
      for (const box of utbState.boxes) {
        if (box.type === 'embedded') {
          const orig = peState.originals.get(box.id);
          if (orig) syncBoxVisual(box, orig);
        }
      }
      if (state?.currentPage) syncDeletedMasksOnPage(state.currentPage);
    }
    const n = countPendingChanges();
    const badge = document.getElementById('pe-dirty-badge');
    if (badge) {
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.classList.toggle('hidden', n === 0);
    }
    const applyBtn = document.getElementById('pe-apply-btn');
    if (applyBtn) applyBtn.disabled = peState.busy || n === 0;
  }

  // ── Coordinate conversion (page px → MuPDF page-space PDF points) ───────

  async function pagePxToPtMapper(pageNum) {
    const [imgRect, size] = await Promise.all([
      Doc.pageImageRect(pageNum).catch(() => null),
      Doc.pageSize(pageNum),
    ]);
    const ptPerPx = 72 / 96;
    const ref = imgRect || [0, 0, size.width * ptPerPx, size.height * ptPerPx];
    const sx = (ref[2] - ref[0]) / Math.max(1, size.width);
    const sy = (ref[3] - ref[1]) / Math.max(1, size.height);
    return {
      x: px => ref[0] + px * sx,
      y: py => ref[1] + py * sy,
      rect: (x, y, w, h) => [ref[0] + x * sx, ref[1] + y * sy, ref[0] + (x + w) * sx, ref[1] + (y + h) * sy],
    };
  }

  async function collectOperations(extraOps = {}) {
    const redactions = [...(extraOps.redactions || [])];
    const textEdits = [...(extraOps.textEdits || [])];
    const addedBoxes = [...(extraOps.addedBoxes || [])];
    const rotations = { ...(extraOps.rotations || {}) };
    const deletePages = [...(extraOps.deletePages || [])];

    const mappers = new Map();
    const mapperFor = async p => {
      if (!mappers.has(p)) mappers.set(p, await pagePxToPtMapper(p));
      return mappers.get(p);
    };

    if (typeof utbState !== 'undefined') {
      snapshotEmbeddedBoxes();
      const liveById = new Map(utbState.boxes.map(b => [b.id, b]));
      for (const [id, orig] of peState.originals) {
        const box = liveById.get(id);
        if (!box) {
          const hydrated = typeof _utbFetchState === 'undefined'
            ? peState.hydratedPages.has(orig.page)
            : _utbFetchState.hydrated.has(orig.page);
          if (hydrated) {
            const mp = await mapperFor(orig.page);
            textEdits.push({
              page: orig.page,
              origRect: mp.rect(orig.x, orig.y, orig.w, orig.h),
              text: '',
            });
          }
        } else if (isBoxEdited(box, orig)) {
          const mp = await mapperFor(box.page);
          const basePx = typeof computeBaseline === 'function' ? computeBaseline(box) : (box.y + box.h * 0.82);
          textEdits.push({
            page: box.page,
            origRect: mp.rect(orig.x, orig.y, orig.w, orig.h),
            text: box.text,
            x: mp.x(box.x),
            y: mp.y(box.y),
            baselineY: mp.y(basePx),
            family: box.fontFamily,
            bold: !!box.bold,
            italic: !!box.italic,
            underline: !!box.underline,
            strikethrough: !!box.strikethrough,
            letterSpacing: box.letterSpacing || 0,
            sizePt: box.sizePt,
            color: box.color || orig.inkHex || null,
          });
        }
      }

      // Added 'harfbuzz' boxes (Artistic, Frame, or plain manual boxes)
      for (const box of utbState.boxes) {
        if (box.type !== 'harfbuzz') continue;
        const mp = await mapperFor(box.page);
        let plainText = box.text || '';
        if (!plainText && box.story && window.StoryCore?.plainText) {
          plainText = window.StoryCore.plainText(box.story);
        }
        if (!plainText.trim() && !box.frame?.fillOn && !box.frame?.strokeOn) continue;

        const lines = [];
        // Read laid-out lines from story SVG / DOM when present, else split lines
        const group = document.querySelector(`.utb-group[data-id="${box.id}"]`);
        const storySpans = group ? [...group.querySelectorAll('.tt-story-line')] : [];
        const wordLines = await window.storyWordLines?.(box);
        if (wordLines) {
          for (const { xs, baselineY, ...ln } of wordLines) {
            const pens = xs.map(mp.x);
            lines.push({ ...ln, x: pens[0], pens, baselineY: mp.y(baselineY) });
          }
        } else if (storySpans.length) {
          storySpans.forEach((lnEl, idx) => {
            const t = lnEl.textContent || '';
            if (!t) return;
            lines.push({
              text: t,
              x: mp.x(box.x + (box.frame?.insetL || 0)),
              baselineY: mp.y(box.y + (box.frame?.insetT || 0)) + (box.sizePt || 12) * (0.88 + idx * 1.2),
            });
          });
        } else {
          const basePx = typeof computeBaseline === 'function' ? computeBaseline(box) : (box.y + box.h * 0.82);
          plainText.split(/\r?\n/).forEach((t, idx) => {
            lines.push({
              text: t,
              x: mp.x(box.x),
              baselineY: mp.y(basePx) + idx * (box.sizePt || 12) * 1.2,
            });
          });
        }

        addedBoxes.push({
          page: box.page,
          rect: mp.rect(box.x, box.y, box.w || 100, box.h || 20),
          family: box.fontFamily || 'Times New Roman',
          bold: !!box.bold,
          italic: !!box.italic,
          underline: !!box.underline,
          strikethrough: !!box.strikethrough,
          letterSpacing: box.letterSpacing || 0,
          sizePt: box.sizePt || 12,
          color: box.color || '#000000',
          fillColor: box.frame?.fillOn ? box.frame.fill : null,
          strokeColor: box.frame?.strokeOn ? box.frame.stroke : null,
          strokeWidthPt: box.frame?.strokeW || 1,
          lines,
        });
      }
    }

    for (const fn of peState.sources) {
      const ext = (await fn({ mapperFor })) || {};
      if (ext.redactions) redactions.push(...ext.redactions);
      if (ext.textEdits) textEdits.push(...ext.textEdits);
      if (ext.addedBoxes) addedBoxes.push(...ext.addedBoxes);
    }

    return { redactions, textEdits, addedBoxes, rotations, deletePages };
  }

  function hasPdfMagic(buf) {
    const u8 = new Uint8Array(buf, 0, Math.min(buf.byteLength, 1024));
    for (let i = 0; i + 5 <= u8.length; i++) {
      if (u8[i] === 0x25 && u8[i + 1] === 0x50 && u8[i + 2] === 0x44 && u8[i + 3] === 0x46 && u8[i + 4] === 0x2d) return true;
    }
    return false;
  }

  async function buildPdfBytes(extraOps = {}) {
    if (typeof commitInlineEdit === 'function') commitInlineEdit();
    if (typeof window.commitStoryEdit === 'function') window.commitStoryEdit();

    const ops = await collectOperations(extraOps);
    const rawBuf = await Doc.bytes();
    const isPdf = hasPdfMagic(rawBuf);
    const hasOps = ops.redactions.length || ops.textEdits.length || ops.addedBoxes.length
      || Object.keys(ops.rotations).length || ops.deletePages.length;

    if (isPdf && !hasOps && !extraOps.forceClean) {
      return new Uint8Array(rawBuf.slice(0));
    }

    await ensureWorker();
    const copy = rawBuf.slice(0);
    if (isPdf) {
      const outBuf = await workerCall({ type: 'write', bytes: copy, operations: ops }, [copy]);
      return new Uint8Array(outBuf);
    }
    const size = await Doc.pageSize(1);
    const outBuf = await workerCall({
      type: 'write',
      imageDoc: { bytes: copy, widthPx: size.width, heightPx: size.height },
      operations: ops,
    }, [copy]);
    return new Uint8Array(outBuf);
  }

  // ── Apply live into Recto & Save PDF download ───────────────────────────

  async function applyToOpenDocument(extraOps = {}) {
    if (!state.numPages || !Doc.info || peState.busy) return false;
    peState.busy = true;
    refreshAllVisuals();
    const keepPage = state.currentPage || 1;
    const keepZoom = state.currentZoom || 1.0;
    try {
      const pdfBytes = await buildPdfBytes({ ...extraOps, forceClean: true });
      const rawName = (state.currentFile?.name || els.titleElem?.textContent || 'document.pdf').trim();
      const pdfName = /\.pdf$/i.test(rawName) ? rawName : `${rawName.replace(/\.[^.]+$/, '')}.pdf`;
      const file = new File([pdfBytes], pdfName, { type: 'application/pdf' });

      state.hasPdf = true;
      state.currentFile = file;
      if (els.titleElem) els.titleElem.textContent = pdfName;
      await PDFHooks.emit('pdf:applied');
      await openDocument(file, pdfName, file);

      const targetPage = Math.max(1, Math.min(keepPage, state.numPages || 1));
      if (targetPage !== state.currentPage && typeof goToPage === 'function') {
        await goToPage(targetPage);
      }
      if (Math.abs((state.currentZoom || 1) - keepZoom) > 0.001 && typeof processZoomFromText === 'function') {
        processZoomFromText(keepZoom);
      }
      showToast('Applied to PDF');
      return true;
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`, 3500);
      return false;
    } finally {
      peState.busy = false;
      refreshAllVisuals();
    }
  }

  async function savePdfDownload() {
    if (!state.numPages || !Doc.info || peState.busy) return false;
    peState.busy = true;
    refreshAllVisuals();
    try {
      const pdfBytes = await buildPdfBytes({ forceClean: true });
      const rawName = (state.currentFile?.name || els.titleElem?.textContent || 'document').replace(/\.[^.]+$/, '');
      const outName = `${rawName}.pdf`;
      const url = URL.createObjectURL(new Blob([pdfBytes], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = outName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast(`Saved ${outName}`);
      return true;
    } catch (err) {
      showToast(`Save failed: ${err?.message || err}`, 3500);
      return false;
    } finally {
      peState.busy = false;
      refreshAllVisuals();
    }
  }

  // ── Mode toggling & DOM observers ───────────────────────────────────────

  function setEditMode(on) {
    peState.editMode = !!on;
    document.body.classList.toggle('pe-edit-mode', peState.editMode);
    const btn = document.getElementById('toggle-pe-edit');
    const bar = document.getElementById('pe-options-bar');
    if (peState.editMode) {
      // Ensure embedded text spans are visible to be clicked
      if (document.body.classList.contains('hide-embedded-text')) {
        document.body.classList.remove('hide-embedded-text');
        document.getElementById('toggle-embedded-text')?.classList.add('active');
      }
      if (typeof openSubtoolbar === 'function') openSubtoolbar(bar, btn);
      else { bar?.classList.remove('hidden'); btn?.classList.add('active'); }
    } else if (btn?.classList.contains('active') || !bar?.classList.contains('hidden')) {
      if (typeof openSubtoolbar === 'function') openSubtoolbar(null, null);
      else { bar?.classList.add('hidden'); btn?.classList.remove('active'); }
    }
    refreshAllVisuals();
  }

  let obsQueued = false;
  function scheduleRefresh() {
    if (obsQueued) return;
    obsQueued = true;
    queueMicrotask(() => {
      obsQueued = false;
      refreshAllVisuals();
    });
  }

  (function wirePdfEditor() {
    const editBtn = document.getElementById('toggle-pe-edit');
    const saveBtn = document.getElementById('pe-save-btn');
    const bar = document.getElementById('pe-options-bar');
    if (!editBtn || !saveBtn) return;

    if (typeof registerSubtoolbar === 'function') registerSubtoolbar(editBtn);

    editBtn.addEventListener('click', () => {
      const next = !editBtn.classList.contains('active');
      setEditMode(next);
    });
    // Sync editMode if another subtoolbar steals focus
    if (bar) {
      new MutationObserver(() => {
        const active = !bar.classList.contains('hidden');
        if (peState.editMode !== active) {
          peState.editMode = active;
          document.body.classList.toggle('pe-edit-mode', active);
        }
      }).observe(bar, { attributes: true, attributeFilter: ['class'] });
    }

    saveBtn.addEventListener('click', () => savePdfDownload());
    document.getElementById('pe-bar-save-btn')?.addEventListener('click', () => savePdfDownload());
    document.getElementById('pe-apply-btn')?.addEventListener('click', () => applyToOpenDocument());
    document.getElementById('pe-rotate-btn')?.addEventListener('click', () => {
      if (state.currentPage) applyToOpenDocument({ rotations: { [state.currentPage]: 90 } });
    });
    document.getElementById('pe-del-page-btn')?.addEventListener('click', () => {
      if ((state.numPages || 0) <= 1) { showToast('Cannot delete the only page'); return; }
      applyToOpenDocument({ deletePages: [state.currentPage || 1] });
    });

    // In Edit mode, single-click on an embedded text span opens inline editing immediately
    document.addEventListener('click', e => {
      if (!peState.editMode || typeof utbState === 'undefined') return;
      if (e.target.closest('.utb-inline-edit')) return;
      const group = e.target.closest('.utb-group[data-type="embedded"]');
      if (!group) return;
      const box = utbState.getBox(group.dataset.id);
      if (!box || utbState.editingId === box.id) return;
      snapshotEmbeddedBoxes();
      const orig = peState.originals.get(box.id);
      if (orig && !box.color) box.color = orig.inkHex || '#000000';
      if (typeof window.enterInlineEdit === 'function') window.enterInlineEdit(box);
    });

    // Global keyboard shortcuts: Ctrl+S → Save PDF, Delete → erase selected embedded span, Escape → exit Edit mode
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
        if (state.numPages > 0 && Doc.info) {
          e.preventDefault();
          savePdfDownload();
        }
        return;
      }
      const inField = e.target.matches?.('input, textarea, select, [contenteditable="true"]');
      if (inField) return;
      if (e.key === 'Escape' && peState.editMode && (!window.utbState || !utbState.editingId)) {
        setEditMode(false);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && typeof utbState !== 'undefined' && utbState.selectedId && !utbState.editingId) {
        const box = utbState.getBox(utbState.selectedId);
        if (box && box.type === 'embedded' && typeof window.utbDeleteBox === 'function') {
          e.preventDefault();
          snapshotEmbeddedBoxes();
          window.utbDeleteBox(box.id);
          scheduleRefresh();
        }
      }
    });

    // Observe viewer SVG mutations so any inline edit, font change, drag or Undo updates whiteout & dirty badge
    const viewer = document.getElementById('viewer');
    if (viewer) {
      new MutationObserver(muts => {
        for (const m of muts) {
          if (m.target?.classList?.contains('pe-whiteout') || m.target?.classList?.contains('pe-deleted-layer')) continue;
          scheduleRefresh();
          break;
        }
      }).observe(viewer, { childList: true, subtree: true, characterData: true });
    }
  })();

  PDFHooks.on('document:opening', () => {
    peState.opening = true;
    peState.docHash = null;
    peState.originals.clear();
    peState.hydratedPages.clear();
    pagePixelCache.clear();
    terminateWorker();
    const badge = document.getElementById('pe-dirty-badge');
    if (badge) badge.classList.add('hidden');
    const applyBtn = document.getElementById('pe-apply-btn');
    if (applyBtn) applyBtn.disabled = true;
  });

  PDFHooks.on('document:loaded', () => {
    peState.opening = false;
    ensureDocHashSync();
    const delBtn = document.getElementById('pe-del-page-btn');
    if (delBtn) delBtn.disabled = (state.numPages || 0) <= 1;
    scheduleRefresh();
  });

  PDFHooks.on('page:rendered', () => {
    if (!peState.opening) scheduleRefresh();
  });

  window.PDFEditor = {
    state: peState,
    registerSource(fn) { peState.sources.add(fn); scheduleRefresh(); return () => peState.sources.delete(fn); },
    notifyChange: scheduleRefresh,
    buildPdfBytes,
    applyNow: applyToOpenDocument,
    savePdf: savePdfDownload,
    setEditMode,
  };
})();
