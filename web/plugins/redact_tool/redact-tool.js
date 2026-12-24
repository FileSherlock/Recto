// redact-tool.js — Leak-free PDF Redaction Tool.
//
// Three modes that hide the true length of redacted words:
//   1. 'line_end' — extends redaction bar to the line/page right margin
//   2. 'replace'  — replaces secret with "REDACTED" and reflows rest of line
//   3. 'random'   — bucket-randomized bar width and reflows rest of line
//
// A mark on a bar that is on the page already is always 'line_end': the old bar
// stays where it is (drawn, or burnt into the scan), so a shorter bar or a word
// in its place would still show its length.
//
// Click any word to mark it, or drag across words / scan regions. Integrates
// with pdf_editor via window.PDFEditor.registerSource (guarded).

(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const TOOL = 'redact';
  const PUNCT_TRIM = /^[,.;:!?()[\]{}«»„“”'"]+$/;

  const rtState = {
    armed: false,
    mode: 'line_end', // 'line_end' | 'replace' | 'random'
    marks: [],        // [{ id, page, x, y, w, h, mode, onBar, randomWidthPx }]
    pageSizes: new Map(),
    selectedId: null,
    seq: 1,
    dragging: null,   // { page, container, svg, x0, y0, x1, y1, rectEl }
  };

  function pageSizeOf(pageNum) {
    if (rtState.pageSizes.has(pageNum)) return rtState.pageSizes.get(pageNum);
    if (pageNum === state?.currentPage && state?.pageWidth) {
      const sz = { width: state.pageWidth, height: state.pageHeight || 1056 };
      rtState.pageSizes.set(pageNum, sz);
      return sz;
    }
    if (pageNum === 1 && typeof Doc !== 'undefined' && Doc?.info?.pageWidth) {
      const sz = { width: Doc.info.pageWidth, height: Doc.info.pageHeight || 1056 };
      rtState.pageSizes.set(1, sz);
      return sz;
    }
    if (typeof Doc !== 'undefined' && typeof Doc?.pageSize === 'function') {
      const docHash = state?.docHash;
      Doc.pageSize(pageNum).then(sz => {
        if (!sz?.width || (docHash && state?.docHash !== docHash)) return;
        rtState.pageSizes.set(pageNum, sz);
        let changed = false;
        for (const m of rtState.marks) {
          if (m.page !== pageNum) continue;
          const maxAvail = Math.max(40, sz.width - 36 - m.x);
          if (m.randomWidthPx > maxAvail) {
            m.randomWidthPx = Number(maxAvail.toFixed(1));
            changed = true;
          }
        }
        if (changed && state?.currentPage === pageNum) renderPageMarks(pageNum);
      }).catch(() => {});
    }
    return { width: state?.pageWidth || 816, height: state?.pageHeight || 1056 };
  }

  function cryptoFloat() {
    if (globalThis.crypto?.getRandomValues) {
      const u = new Uint32Array(1);
      globalThis.crypto.getRandomValues(u);
      return u[0] / 4294967296;
    }
    return Math.random();
  }

  // Same input-independent bucket distribution in 96-DPI page pixels (4/3 px/pt)
  function rollRandomWidthPx(oldWidthPx, maxAvailPx = 400) {
    const k = 96 / 72;
    const bucket = oldWidthPx <= 135 * k ? [42 * k, 148 * k] : [152 * k, 260 * k];
    const hi = Math.max(bucket[0] + 16, Math.min(bucket[1], maxAvailPx));
    const lo = Math.min(bucket[0], hi - 14);
    let pick = lo + cryptoFloat() * (hi - lo);
    if (Math.abs(pick - oldWidthPx) < 11 && hi - lo >= 26) {
      pick = pick + 18 <= hi ? pick + 18 : Math.max(lo, pick - 18);
    }
    return Number(pick.toFixed(1));
  }

  function pageRightMarginPx(pageNum) {
    const pageW = pageSizeOf(pageNum).width;
    if (typeof utbState === 'undefined') return Math.max(120, pageW - 72);
    const ends = utbState.boxes
      .filter(b => b.page === pageNum && (b.type === 'embedded' || b.type === 'ocr') && b.w > 4)
      .map(b => b.x + b.w)
      .sort((a, b) => a - b);
    if (ends.length >= 3) return Math.min(pageW - 20, ends[Math.floor(ends.length * 0.9)]);
    return Math.max(120, pageW - 72);
  }

  // ── Snapping clicks & drags to words / text lines ───────────────────────

  function pageTextBoxes(pageNum) {
    if (typeof utbState === 'undefined') return [];
    return utbState.boxes.filter(b => b.page === pageNum && (b.type === 'embedded' || b.type === 'ocr') && b.w > 1 && b.h > 1);
  }

  function pageBars(pageNum) {
    if (typeof utbState === 'undefined') return [];
    return utbState.boxes.filter(b => b.page === pageNum && b.type === 'redaction' && b.w > 1 && b.h > 1);
  }

  // whether a rect lies on a bar of the page, not merely next to one
  function liesOnBar(pageNum, r) {
    return pageBars(pageNum).some(b => Math.min(r.x + r.w, b.x + b.w) - Math.max(r.x, b.x) > 2
      && Math.min(r.y + r.h, b.y + b.h) - Math.max(r.y, b.y) > 0.3 * Math.min(r.h, b.h));
  }

  function wordRectAtPoint(pageNum, px, py) {
    const boxes = pageTextBoxes(pageNum);
    const hit = boxes.find(b => px >= b.x - 2 && px <= b.x + b.w + 2 && py >= b.y - 2 && py <= b.y + b.h + 2);
    if (!hit) {
      const bar = pageBars(pageNum).find(b => px >= b.x - 2 && px <= b.x + b.w + 2 && py >= b.y - 2 && py <= b.y + b.h + 2);
      return bar ? { x: bar.x, y: bar.y, w: bar.w, h: bar.h } : null;
    }
    const cps = hit.baseCharPositions;
    if (!Array.isArray(cps) || !cps.length) {
      return { x: hit.x, y: hit.y, w: hit.w, h: hit.h };
    }
    let idx = cps.findIndex(cp => px >= hit.x + cp.x - 1 && px <= hit.x + cp.x + (cp.w || 4) + 1);
    if (idx < 0) {
      let best = Infinity;
      cps.forEach((cp, i) => {
        const d = Math.abs(px - (hit.x + cp.x + (cp.w || 4) / 2));
        if (d < best) { best = d; idx = i; }
      });
    }
    if (idx < 0 || /\s/u.test(cps[idx].c)) return { x: hit.x, y: hit.y, w: hit.w, h: hit.h };

    let s = idx, e = idx;
    while (s > 0 && !/\s/u.test(cps[s - 1].c)) s--;
    while (e + 1 < cps.length && !/\s/u.test(cps[e + 1].c)) e++;
    while (s < e && PUNCT_TRIM.test(cps[s].c)) s++;
    while (e > s && PUNCT_TRIM.test(cps[e].c)) e--;

    const x0 = hit.x + cps[s].x;
    const x1 = hit.x + cps[e].x + (cps[e].w || Math.max(4, hit.w / cps.length));
    return { x: x0, y: hit.y, w: Math.max(4, x1 - x0), h: hit.h };
  }

  function rectsFromDrag(pageNum, rx0, ry0, rx1, ry1) {
    const boxes = pageTextBoxes(pageNum);
    const touched = [];
    for (const b of boxes) {
      const vo = Math.min(ry1, b.y + b.h) - Math.max(ry0, b.y);
      const ho = Math.min(rx1, b.x + b.w) - Math.max(rx0, b.x);
      if (vo < 0.35 * Math.min(ry1 - ry0, b.h) || ho <= 1) continue;
      const cps = b.baseCharPositions;
      if (Array.isArray(cps) && cps.length) {
        const hitChars = cps.filter(cp => {
          const cx = b.x + cp.x + (cp.w || 4) / 2;
          return cx >= rx0 && cx <= rx1 && !/\s/u.test(cp.c);
        });
        if (hitChars.length) {
          const first = hitChars[0], last = hitChars[hitChars.length - 1];
          const x0 = b.x + first.x;
          const x1 = b.x + last.x + (last.w || 4);
          touched.push({ x: x0, y: b.y, w: Math.max(4, x1 - x0), h: b.h });
          continue;
        }
      }
      const x0 = Math.max(rx0, b.x), x1 = Math.min(rx1, b.x + b.w);
      if (x1 - x0 >= 3) touched.push({ x: x0, y: b.y, w: x1 - x0, h: b.h });
    }
    if (!touched.length) {
      return [{ x: rx0, y: ry0, w: rx1 - rx0, h: ry1 - ry0 }];
    }
    // Merge segments sharing the same line band
    touched.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
    const merged = [];
    for (const t of touched) {
      const prev = merged[merged.length - 1];
      if (prev && Math.abs(prev.y - t.y) <= 0.45 * Math.min(prev.h, t.h)) {
        const nx0 = Math.min(prev.x, t.x);
        const nx1 = Math.max(prev.x + prev.w, t.x + t.w);
        prev.x = nx0;
        prev.y = Math.min(prev.y, t.y);
        prev.w = nx1 - nx0;
        prev.h = Math.max(prev.h, t.h);
      } else {
        merged.push({ ...t });
      }
    }
    return merged;
  }

  function addMark(pageNum, rect, mode = rtState.mode) {
    const pageW = pageSizeOf(pageNum).width;
    const maxAvail = Math.max(40, pageW - 36 - rect.x);
    const onBar = liesOnBar(pageNum, rect);
    const mark = {
      id: `rt_${rtState.seq++}`,
      page: pageNum,
      x: Number(rect.x.toFixed(2)),
      y: Number(rect.y.toFixed(2)),
      w: Number(Math.max(4, rect.w).toFixed(2)),
      h: Number(Math.max(6, rect.h).toFixed(2)),
      mode: onBar ? 'line_end' : mode,
      onBar,
      randomWidthPx: rollRandomWidthPx(rect.w, maxAvail),
    };
    rtState.marks.push(mark);
    rtState.selectedId = null;
    syncUiAndRender();
    return mark;
  }

  function removeMark(id) {
    const idx = rtState.marks.findIndex(m => m.id === id);
    if (idx >= 0) rtState.marks.splice(idx, 1);
    if (rtState.selectedId === id) rtState.selectedId = rtState.marks[rtState.marks.length - 1]?.id || null;
    syncUiAndRender();
  }

  function clearMarks() {
    rtState.marks = [];
    rtState.selectedId = null;
    syncUiAndRender();
  }

  // ── Rendering SVG preview marks & toolbar sync ──────────────────────────

  function getOrCreateOverlay(container, pageNum = state?.currentPage || 1) {
    let svg = container.querySelector('svg.rt-overlay-layer');
    const { width: pw, height: ph } = pageSizeOf(pageNum);
    if (!svg) {
      svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'rt-overlay-layer');
      container.appendChild(svg);
    }
    svg.setAttribute('viewBox', `0 0 ${pw} ${ph}`);
    return svg;
  }

  function renderPageMarks(pageNum) {
    const container = document.getElementById(`pageContainer${pageNum}`);
    if (!container) return;
    const marks = rtState.marks.filter(m => m.page === pageNum);
    if (!marks.length && !rtState.dragging) {
      container.querySelector('svg.rt-overlay-layer')?.remove();
      return;
    }
    const svg = getOrCreateOverlay(container, pageNum);
    const dragEl = rtState.dragging?.rectEl || null;
    const rightMargin = pageRightMarginPx(pageNum);
    const nodes = [];

    for (const m of marks) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', `rt-mark-group${rtState.selectedId === m.id ? ' is-selected' : ''}`);
      g.dataset.markId = m.id;

      if (m.mode === 'replace') {
        const dispW = Math.max(m.w, m.h * 4.6);
        const r = document.createElementNS(SVG_NS, 'rect');
        r.setAttribute('class', 'rt-mark-replace');
        r.setAttribute('x', m.x);
        r.setAttribute('y', m.y);
        r.setAttribute('width', dispW);
        r.setAttribute('height', m.h);
        r.setAttribute('rx', '1.5');
        g.appendChild(r);

        const txt = document.createElementNS(SVG_NS, 'text');
        txt.setAttribute('class', 'rt-mark-label');
        txt.setAttribute('x', m.x + 3);
        txt.setAttribute('y', m.y + m.h * 0.78);
        txt.setAttribute('font-size', Math.max(9, m.h * 0.72).toFixed(1));
        txt.textContent = 'REDACTED';
        g.appendChild(txt);
      } else {
        const dispW = m.mode === 'line_end'
          ? Math.max(m.w, rightMargin - m.x)
          : m.randomWidthPx;
        const r = document.createElementNS(SVG_NS, 'rect');
        r.setAttribute('class', 'rt-mark-bar');
        r.setAttribute('x', m.x);
        r.setAttribute('y', m.y);
        r.setAttribute('width', Math.max(6, dispW));
        r.setAttribute('height', m.h);
        r.setAttribute('rx', '1');
        g.appendChild(r);

        const tag = document.createElementNS(SVG_NS, 'text');
        tag.setAttribute('class', 'rt-mark-tag');
        tag.setAttribute('x', m.x + 3);
        tag.setAttribute('y', Math.max(9, m.y - 2));
        tag.textContent = m.mode === 'line_end' ? '→ end' : '⇄ rand';
        g.appendChild(tag);
      }

      g.addEventListener('mousedown', ev => {
        ev.stopPropagation();
        rtState.selectedId = m.id;
        if (!m.onBar) rtState.mode = m.mode;
        syncUiAndRender();
      });
      g.addEventListener('dblclick', ev => {
        ev.stopPropagation();
        removeMark(m.id);
      });
      nodes.push(g);
    }

    if (dragEl) nodes.push(dragEl);
    svg.replaceChildren(...nodes);
  }

  function syncUiAndRender() {
    const locked = !!rtState.marks.find(m => m.id === rtState.selectedId)?.onBar;
    document.querySelectorAll('#redact-options-bar .rt-mode-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mode === (locked ? 'line_end' : rtState.mode));
      btn.disabled = locked && btn.dataset.mode !== 'line_end';
    });
    const n = rtState.marks.length;
    const badge = document.getElementById('rt-badge');
    if (badge) {
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.classList.toggle('hidden', n === 0);
    }
    const applyBtn = document.getElementById('rt-apply');
    const clearBtn = document.getElementById('rt-clear');
    if (applyBtn) applyBtn.disabled = n === 0 || !window.PDFEditor;
    if (clearBtn) clearBtn.disabled = n === 0;

    if (state?.currentPage) renderPageMarks(state.currentPage);
    window.PDFEditor?.notifyChange?.();
  }

  // ── Pointer interaction on the page ─────────────────────────────────────

  function clientToPagePx(container, clientX, clientY) {
    const svg = container.querySelector('svg.text-layer') || container.querySelector('svg.rt-overlay-layer');
    if (svg && typeof svg.getScreenCTM === 'function') {
      const ctm = svg.getScreenCTM();
      if (ctm) {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        const p = pt.matrixTransform(ctm.inverse());
        return { x: p.x, y: p.y };
      }
    }
    const r = container.getBoundingClientRect();
    const z = state?.currentZoom || 1;
    return { x: (clientX - r.left) / z, y: (clientY - r.top) / z };
  }

  let cancelDrag = null;   // ends the drag under way without a mark

  function setArmed(on) {
    if (on) window.setActiveTool?.(TOOL);
    else if (rtState.armed) window.setActiveTool?.(null);
  }

  function selectMark(id) {
    if (rtState.selectedId === id) return;
    rtState.selectedId = id;
    syncUiAndRender();
  }

  (function wireRedactTool() {
    const btn = document.getElementById('toggle-redact-tool');
    const bar = document.getElementById('redact-options-bar');
    if (!btn || !bar) return;

    window.registerTool?.(TOOL, {
      button: btn,
      bar,
      onPage: true,
      onChange(on) {
        rtState.armed = on;
        document.body.classList.toggle('rt-armed', on);
        if (!on) { cancelDrag?.(); selectMark(null); }
      },
    });

    // a press anywhere but on a mark or this tool's bar lets the mark go
    document.addEventListener('mousedown', e => {
      if (rtState.selectedId && !e.target.closest('.rt-mark-group, #unified-options-bar-container')) selectMark(null);
    }, true);

    bar.querySelectorAll('.rt-mode-btn').forEach(mBtn => {
      mBtn.addEventListener('click', () => {
        const mode = mBtn.dataset.mode;
        const sel = rtState.marks.find(m => m.id === rtState.selectedId);
        if (sel?.onBar) return;
        rtState.mode = mode;
        if (sel) {
          sel.mode = mode;
          if (mode === 'random') {
            const maxAvail = Math.max(40, pageSizeOf(sel.page).width - 36 - sel.x);
            sel.randomWidthPx = rollRandomWidthPx(sel.w, maxAvail);
          }
        }
        syncUiAndRender();
      });
    });

    document.getElementById('rt-clear')?.addEventListener('click', clearMarks);
    document.getElementById('rt-apply')?.addEventListener('click', async () => {
      if (!rtState.marks.length || !window.PDFEditor) return;
      await window.PDFEditor.applyNow();
    });

    const viewer = document.getElementById('viewer');
    if (viewer) {
      viewer.addEventListener('mousedown', e => {
        if (!rtState.armed || e.button !== 0) return;
        if (e.target.closest('.rt-mark-group, [data-page-ui], button, input, select, textarea')) return;
        const container = e.target.closest('.page-container');
        if (!container) return;
        e.preventDefault();
        const pageNum = parseInt(container.id.replace('pageContainer', ''), 10) || (state?.currentPage || 1);
        const start = clientToPagePx(container, e.clientX, e.clientY);
        const svg = getOrCreateOverlay(container, pageNum);
        const rectEl = document.createElementNS(SVG_NS, 'rect');
        rectEl.setAttribute('class', 'rt-drag-box');
        rectEl.setAttribute('x', start.x);
        rectEl.setAttribute('y', start.y);
        rectEl.setAttribute('width', '0');
        rectEl.setAttribute('height', '0');
        svg.appendChild(rectEl);

        rtState.dragging = { page: pageNum, container, svg, x0: start.x, y0: start.y, x1: start.x, y1: start.y, rectEl };

        const onMove = ev => {
          const d = rtState.dragging;
          if (!d) return;
          const p = clientToPagePx(d.container, ev.clientX, ev.clientY);
          d.x1 = p.x;
          d.y1 = p.y;
          const lx = Math.min(d.x0, d.x1), ly = Math.min(d.y0, d.y1);
          d.rectEl.setAttribute('x', lx);
          d.rectEl.setAttribute('y', ly);
          d.rectEl.setAttribute('width', Math.abs(d.x1 - d.x0));
          d.rectEl.setAttribute('height', Math.abs(d.y1 - d.y0));
        };

        const stop = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          cancelDrag = null;
        };
        cancelDrag = () => {
          stop();
          rtState.dragging = null;
          rectEl.remove();
          renderPageMarks(pageNum);
        };
        const onUp = () => {
          stop();
          const d = rtState.dragging;
          rtState.dragging = null;
          if (!d) return;
          d.rectEl.remove();
          const rx0 = Math.min(d.x0, d.x1), ry0 = Math.min(d.y0, d.y1);
          const rx1 = Math.max(d.x0, d.x1), ry1 = Math.max(d.y0, d.y1);
          const w = rx1 - rx0, h = ry1 - ry0;

          if (w < 4 && h < 4) {
            const word = wordRectAtPoint(d.page, d.x0, d.y0);
            if (word) addMark(d.page, word, rtState.mode);
            else renderPageMarks(d.page);
          } else if (w >= 4 && h >= 4) {
            for (const r of rectsFromDrag(d.page, rx0, ry0, rx1, ry1)) {
              addMark(d.page, r, rtState.mode);
            }
          } else {
            renderPageMarks(d.page);
          }
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    }

    document.addEventListener('keydown', e => {
      if (e.target.matches?.('input, textarea, select, [contenteditable="true"]')) return;
      // Escape ends the drag, then lets the mark go; then the core puts the tool down
      if (e.key === 'Escape' && (cancelDrag || rtState.selectedId)) {
        e.preventDefault();
        if (cancelDrag) cancelDrag();
        else selectMark(null);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && rtState.selectedId) {
        e.preventDefault();
        removeMark(rtState.selectedId);
      }
    });
  })();

  // Register operation provider with PDFEditor (guarded; if pdf_editor loads later, wait a microtask too)
  function attachToPdfEditor() {
    if (!window.PDFEditor?.registerSource || rtState._registered) return;
    rtState._registered = true;
    window.PDFEditor.registerSource(({ countOnly, mapperFor } = {}) => {
      if (countOnly) return { count: rtState.marks.length };
      return (async () => {
        if (!rtState.marks.length) return {};
        const redactions = [];
        for (const m of rtState.marks) {
          const mp = await mapperFor(m.page);
          const rect = mp.rect(m.x, m.y, m.w, m.h);
          const randEnd = mp.x(m.x + m.randomWidthPx) - mp.x(m.x);
          redactions.push({
            page: m.page,
            rect,
            mode: m.mode,
            ...(m.mode === 'random' ? { randomWidthPt: Number(randEnd.toFixed(2)) } : {}),
          });
        }
        return { redactions };
      })();
    });
  }
  attachToPdfEditor();
  queueMicrotask(attachToPdfEditor);

  PDFHooks.on('pdf:applied', () => {
    rtState.marks = [];
    rtState.selectedId = null;
  });

  PDFHooks.on('document:opening', () => {
    rtState.marks = [];
    rtState.pageSizes.clear();
    rtState.selectedId = null;
    syncUiAndRender();
  });

  PDFHooks.on('page:rendered', ({ pageNum } = {}) => {
    if (pageNum && state?.pageWidth) {
      rtState.pageSizes.set(pageNum, { width: state.pageWidth, height: state.pageHeight || 1056 });
    }
    if (pageNum) renderPageMarks(pageNum);
  });

  window.RedactTool = {
    state: rtState,
    setArmed,
    setMode(mode) { rtState.mode = mode; syncUiAndRender(); },
    addMark,
    removeMark,
    clearMarks,
  };
})();
