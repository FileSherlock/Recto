// redaction-audit.js — Pre-release Redaction Audit panel and page overlays.
//
// Runs audit-worker.js (MuPDF + HarfBuzz + optional MaskCore in a dedicated
// module worker) over Doc.bytes(). Reports what can still be learned from a
// redacted PDF and how to fix it — never hidden text or candidate words.
// Every string from the document goes into the DOM strictly via textContent.

(function () {
  const PANEL_KEY = 'recto.audit.open';
  const LANG_KEY = 'recto.audit.lang';
  const OVERLAY_KEY = 'recto.audit.overlays';

  const RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const UI = {
    en: {
      title: 'Redaction Audit',
      idle: 'Open a PDF to check its redactions before release.',
      imageOnly: 'Image document — PDF structure and redaction audit applies to PDF files.',
      running: 'Auditing PDF structure, fonts and redaction bars…',
      failed: 'Audit could not read this PDF: ',
      overall: 'Overall risk',
      noBars: 'No redaction bars detected',
      barsCount: n => `${n} redaction bar${n === 1 ? '' : 's'}`,
      docChecks: n => `${n} document finding${n === 1 ? '' : 's'}`,
      privacy: 'Pre-release check: reports counts, widths and fixes only — never hidden text or candidate words.',
      fixesHead: 'How to fix',
      docHead: 'Document & metadata checks',
      barsHead: 'Redaction bars',
      allFilter: 'All',
      noMatchFilter: 'No bars at this risk level.',
      cleanDoc: 'No document-level issues or leaky bars above low risk.',
      pagesUnit: n => `${n} p.`,
      pageShort: n => `p. ${n}`,
      revsUnit: n => `${n} rev.`,
      wordsUnit: n => `${n.toLocaleString('en-US')} words`,
      estCharsTag: n => `~${n} ch`,
      fitsTag: (n, b) => `${n} fits (${b} b)`,
      pairsTag: n => `${n.toLocaleString('en-US')} 2w`,
      contextLabels: {
        email_localpart: 'email @domain',
        email_address: 'email address',
        salutation_name: 'after salutation',
        org_member: 'header + org',
        mail_header: 'mail header',
      },
      sameWidth: 'same width:',
      redactorPrefix: 'Redacted with:',
      lowBarTag: 'low bar (-1 pt)',
      leftOffsetTag: '-1 pt left',
      conf: { high: 'high', medium: 'medium', low: 'low', none: 'none' },
      sev: { critical: 'critical', high: 'high', medium: 'medium', low: 'low', info: 'info' },
    },
    de: {
      title: 'Schwärzungsprüfung',
      idle: 'PDF öffnen, um Schwärzungen vor der Herausgabe zu prüfen.',
      imageOnly: 'Bilddatei — die PDF- und Schwärzungsprüfung gilt für PDF-Dokumente.',
      running: 'Prüfe PDF-Struktur, Schriften und Schwärzungsbalken…',
      failed: 'Prüfung konnte dieses PDF nicht lesen: ',
      overall: 'Gesamtrisiko',
      noBars: 'Keine Schwärzungsbalken erkannt',
      barsCount: n => `${n} Schwärzungsbalken`,
      docChecks: n => `${n} Dokumentbefund${n === 1 ? '' : 'e'}`,
      privacy: 'Vorab-Prüfung: nennt nur Anzahlen, Masse und Korrekturen — niemals verdeckten Text oder Wortkandidaten.',
      fixesHead: 'Korrekturschritte',
      docHead: 'Dokument- & Metadatenbefunde',
      barsHead: 'Schwärzungsbalken',
      allFilter: 'Alle',
      noMatchFilter: 'Keine Balken auf dieser Risikostufe.',
      cleanDoc: 'Keine Dokumentbefunde oder anfälligen Balken über niedrigem Risiko.',
      pagesUnit: n => `${n} S.`,
      pageShort: n => `S. ${n}`,
      revsUnit: n => `${n} Fassungen`,
      wordsUnit: n => `${n.toLocaleString('de-CH')} Wörter`,
      estCharsTag: n => `~${n} Z.`,
      fitsTag: (n, b) => `${n} Treffer (${b} b)`,
      pairsTag: n => `${n.toLocaleString('de-CH')} 2W`,
      contextLabels: {
        email_localpart: 'E-Mail @Domain',
        email_address: 'E-Mail-Adresse',
        salutation_name: 'nach Anrede',
        org_member: 'Kopfzeile + Amt',
        mail_header: 'Kopfzeile',
      },
      sameWidth: 'gleiche Breite:',
      redactorPrefix: 'Geschwärzt mit:',
      lowBarTag: 'tiefer Balken (-1 pt)',
      leftOffsetTag: '-1 pt links',
      conf: { high: 'hoch', medium: 'mittel', low: 'niedrig', none: 'keine' },
      sev: { critical: 'kritisch', high: 'hoch', medium: 'mittel', low: 'niedrig', info: 'info' },
    },
  };

  const raState = {
    lang: 'en',
    overlays: true,
    filter: 'all',
    selectedBarId: null,
    pulseBarId: null,
    running: false,
    nonPdf: false,
    error: null,
    docHash: null,
    reportLang: null,
    report: null,
    runSeq: 0,
  };

  function hasPdfHeader(buf) {
    const u8 = new Uint8Array(buf, 0, Math.min(buf.byteLength, 1024));
    for (let i = 0; i + 5 <= u8.length; i++) {
      if (u8[i] === 0x25 && u8[i + 1] === 0x50 && u8[i + 2] === 0x44 && u8[i + 3] === 0x46 && u8[i + 4] === 0x2d) return true;
    }
    return false;
  }

  let worker = null;
  let workerReady = null;
  let nextReqId = 1;
  const pending = new Map();

  const t = () => UI[raState.lang] || UI.en;
  const absolute = p => new URL(assetURL(p), document.baseURI).href;

  function raEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function raStatus(msg) {
    const el = document.getElementById('ra-status');
    if (el) el.textContent = msg;
  }

  function raPanelShown() {
    return !document.getElementById('ra-panel')?.classList.contains('hidden');
  }

  // Discover any word lists shipped in web/plugins/*/words*.txt via RECTO_ASSETS
  // without naming any optional plugin.
  function discoverWordlists() {
    const assets = window.RECTO_ASSETS || {};
    const out = [];
    for (const key of Object.keys(assets).sort()) {
      const m = key.match(/^plugins\/[^/]+\/(words[^/]*\.txt)$/i);
      if (m && !/licen[cs]e/i.test(m[1])) out.push({ name: m[1], url: absolute(key) });
    }
    return out;
  }

  // ── Worker lifecycle ────────────────────────────────────────────────────

  function terminateWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
      workerReady = null;
    }
    for (const [, job] of pending) {
      const err = new Error('audit cancelled');
      err.cancelled = true;
      job.reject(err);
    }
    pending.clear();
  }

  function workerRequest(msg, transfer = []) {
    return new Promise((resolve, reject) => {
      if (!worker) {
        const err = new Error('worker not running');
        err.cancelled = true;
        reject(err);
        return;
      }
      const id = nextReqId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...msg }, transfer);
    });
  }

  function ensureWorker() {
    if (workerReady) return workerReady;
    worker = new Worker(assetURL('plugins/redaction_audit/audit-worker.js'), { type: 'module' });
    worker.onmessage = e => {
      const { id, ok, report, error } = e.data || {};
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      if (ok) job.resolve(report);
      else job.reject(new Error(error || 'audit worker failed'));
    };
    worker.onerror = e => {
      const err = new Error(e.message || 'audit worker failed to load');
      terminateWorker();
      for (const [, job] of pending) job.reject(err);
      pending.clear();
    };
    const hasMask = !!window.RECTO_ASSETS?.['plugins/webgl_mask/mask-core.js'];
    workerReady = workerRequest({
      type: 'init',
      urls: {
        mupdf: absolute('vendor/mupdf/mupdf.js'),
        wasm: absolute('vendor/mupdf/mupdf-wasm.wasm'),
        hb: absolute('vendor/harfbuzz/index.mjs'),
        maskCore: hasMask ? absolute('plugins/webgl_mask/mask-core.js') : null,
        wordlists: discoverWordlists(),
      },
    });
    return workerReady;
  }

  // ── Running & cancelling the audit ──────────────────────────────────────

  function clearOverlays() {
    document.querySelectorAll('.ra-overlay-layer').forEach(el => el.remove());
  }

  function raReset({ keepWorker = false } = {}) {
    raState.runSeq++;
    raState.running = false;
    raState.nonPdf = false;
    raState.error = null;
    raState.report = null;
    raState.docHash = null;
    raState.reportLang = null;
    raState.selectedBarId = null;
    raState.pulseBarId = null;
    raState.filter = 'all';
    if (!keepWorker) terminateWorker();
    clearOverlays();
    updateBadge();
    renderPanel();
    const exp = document.getElementById('ra-export');
    if (exp) exp.disabled = true;
    if (!state.numPages || !Doc.info) raStatus(t().idle);
  }

  async function raRunAudit({ force = false, pages = null } = {}) {
    if (!state.numPages || !Doc.info) {
      raStatus(t().idle);
      return null;
    }
    const targetHash = state.docHash;
    const targetLang = raState.lang;
    if (!force && !pages && raState.report && raState.docHash === targetHash && raState.reportLang === targetLang) {
      renderPanel();
      renderCurrentPageOverlay();
      return raState.report;
    }

    const seq = ++raState.runSeq;
    raState.running = true;
    raState.error = null;
    raStatus(t().running);
    const runBtn = document.getElementById('ra-run');
    if (runBtn) runBtn.disabled = true;

    try {
      const rawBuf = await Doc.bytes();
      if (seq !== raState.runSeq || state.docHash !== targetHash) return null;
      if (!hasPdfHeader(rawBuf)) {
        raState.running = false;
        raState.nonPdf = true;
        raStatus(t().imageOnly);
        return null;
      }
      raState.nonPdf = false;
      await ensureWorker();
      if (seq !== raState.runSeq || state.docHash !== targetHash) return null;
      const copy = rawBuf.slice(0);
      const fileName = currentDocName();
      const report = await workerRequest({ type: 'audit', bytes: copy, fileName, lang: targetLang, pages }, [copy]);
      if (seq !== raState.runSeq || state.docHash !== targetHash) return null;

      raState.running = false;
      raState.report = report;
      raState.docHash = targetHash;
      raState.reportLang = targetLang;
      const exp = document.getElementById('ra-export');
      if (exp) exp.disabled = false;

      updateBadge();
      renderPanel();
      renderCurrentPageOverlay();
      return report;
    } catch (err) {
      if (seq === raState.runSeq) raState.running = false;
      if (err?.cancelled || err?.closed || seq !== raState.runSeq) return null;
      raState.error = err?.message || String(err);
      raStatus(t().failed + raState.error);
      return null;
    } finally {
      if (seq === raState.runSeq && runBtn) runBtn.disabled = false;
    }
  }

  function raScheduleAudit() {
    queueMicrotask(() => {
      if (raPanelShown() && state.numPages > 0 && Doc.info) raRunAudit();
    });
  }

  // ── Badge, Filter & Panel rendering ─────────────────────────────────────

  function updateBadge() {
    const badge = document.getElementById('ra-badge');
    if (!badge) return;
    const rep = raState.report;
    if (!rep) {
      badge.classList.add('hidden');
      badge.removeAttribute('data-sev');
      badge.textContent = '';
      return;
    }
    const { overall, barsByRisk } = rep.summary;
    const urgent = (barsByRisk.critical || 0) + (barsByRisk.high || 0)
      + rep.documentFindings.filter(f => f.severity === 'critical' || f.severity === 'high').length;
    const medium = (barsByRisk.medium || 0)
      + rep.documentFindings.filter(f => f.severity === 'medium').length;
    const count = urgent || medium || rep.summary.bars;
    if (!count && (overall === 'low' || overall === 'info')) {
      badge.textContent = '✓';
    } else {
      badge.textContent = count > 99 ? '99+' : String(count);
    }
    badge.dataset.sev = overall;
    badge.classList.remove('hidden');
  }

  function filteredBars(bars) {
    if (raState.filter === 'all') return bars;
    return bars.filter(b => b.risk === raState.filter);
  }

  function renderFilterBar(rep) {
    const host = document.getElementById('ra-filter-bar');
    if (!host) return;
    if (!rep || !rep.bars.length) {
      host.classList.add('hidden');
      host.replaceChildren();
      return;
    }
    const ui = t();
    const pills = [];
    const makePill = (key, label, count) => {
      const btn = raEl('button', `ra-filter-pill${raState.filter === key ? ' active' : ''}`, `${label} (${count})`);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        raState.filter = key;
        renderFilterBar(rep);
        renderBody(rep);
        renderCurrentPageOverlay();
      });
      pills.push(btn);
    };
    makePill('all', ui.allFilter, rep.bars.length);
    for (const sev of ['critical', 'high', 'medium', 'low', 'info']) {
      const n = rep.summary.barsByRisk[sev] || 0;
      if (n > 0) makePill(sev, ui.sev[sev], n);
    }
    host.replaceChildren(...pills);
    host.classList.remove('hidden');
  }

  function sevPill(sev) {
    return raEl('span', `ra-sev ra-sev-${sev}`, t().sev[sev] || sev);
  }

  function renderSummaryCard(rep) {
    const ui = t();
    const card = raEl('div', 'ra-summary-card');
    const top = card.appendChild(raEl('div', 'ra-summary-top'));
    top.appendChild(raEl('span', 'ra-summary-label', ui.overall));
    top.appendChild(sevPill(rep.summary.overall));

    const parts = [
      rep.summary.bars ? ui.barsCount(rep.summary.bars) : ui.noBars,
      ui.docChecks(rep.documentFindings.length),
      ui.pagesUnit(rep.pages.count),
    ];
    if (rep.producer?.path && rep.producer.path !== 'unknown') parts.push(rep.producer.path);
    if (rep.pdf?.versions > 1) parts.push(ui.revsUnit(rep.pdf.versions));
    if (rep.wordlists?.tested) parts.push(ui.wordsUnit(rep.wordlists.tested));
    card.appendChild(raEl('div', 'ra-summary-meta', parts.join(' · ')));

    if (rep.redactor?.tool && rep.redactor.tool !== 'unknown') {
      const row = card.appendChild(raEl('div', 'ra-redactor-row'));
      row.appendChild(raEl('span', 'ra-redactor-prefix', ui.redactorPrefix));
      const label = rep.redactor.label || rep.redactor.tool;
      const conf = ui.conf[rep.redactor.confidence] || rep.redactor.confidence;
      const chip = row.appendChild(raEl('span', 'ra-tag ra-tag-redactor', `${label} (${conf})`));
      if (rep.redactor.evidence?.length) chip.title = rep.redactor.evidence.join(' • ');
    }

    card.appendChild(raEl('div', 'ra-privacy-note', ui.privacy));
    return card;
  }

  function renderFixesSection(rep) {
    if (!rep.fixes?.length) return null;
    const sec = raEl('section', 'ra-section');
    sec.appendChild(raEl('div', 'ra-section-head', `${t().fixesHead} (${rep.fixes.length})`));
    for (const fx of rep.fixes) {
      const item = sec.appendChild(raEl('div', 'ra-fix-item'));
      const top = item.appendChild(raEl('div', 'ra-row-top'));
      top.appendChild(sevPill(fx.severity));
      top.appendChild(raEl('span', 'ra-code', fx.code));
      item.appendChild(raEl('div', 'ra-fix-text', fx.fix));
    }
    return sec;
  }

  function renderDocFindingsSection(rep) {
    const findings = rep.documentFindings.filter(f => f.code !== 'NO_BARS');
    if (!findings.length) return null;
    const sec = raEl('section', 'ra-section');
    sec.appendChild(raEl('div', 'ra-section-head', `${t().docHead} (${findings.length})`));
    for (const f of findings) {
      const card = sec.appendChild(raEl('div', 'ra-doc-card'));
      const top = card.appendChild(raEl('div', 'ra-row-top'));
      top.appendChild(sevPill(f.severity));
      top.appendChild(raEl('span', 'ra-code', f.code));
      card.appendChild(raEl('div', 'ra-finding-title', f.title));
      if (f.detail) card.appendChild(raEl('div', 'ra-finding-detail', f.detail));
    }
    return sec;
  }

  async function focusBar(bar, { scrollCard = false } = {}) {
    if (!bar) return;
    raState.selectedBarId = bar.id;
    raState.pulseBarId = bar.id;
    document.querySelectorAll('.ra-bar-card').forEach(el => {
      el.classList.toggle('is-selected', el.dataset.barId === bar.id);
    });
    if (scrollCard) {
      const cardEl = document.querySelector(`.ra-bar-card[data-bar-id="${bar.id}"]`);
      cardEl?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    if (typeof goToPage === 'function' && state.currentPage !== bar.page) {
      await goToPage(bar.page);
    } else {
      await renderCurrentPageOverlay();
    }
    scrollPageToBar(bar);
    setTimeout(() => {
      if (raState.pulseBarId === bar.id) {
        raState.pulseBarId = null;
        document.querySelectorAll('.ra-overlay-rect.is-pulsing').forEach(el => el.classList.remove('is-pulsing'));
      }
    }, 1400);
  }

  function renderBarCard(bar, byId) {
    const ui = t();
    const card = raEl('div', `ra-bar-card${raState.selectedBarId === bar.id ? ' is-selected' : ''}`);
    card.dataset.barId = bar.id;

    const top = card.appendChild(raEl('div', 'ra-row-top'));
    top.appendChild(sevPill(bar.risk));
    top.appendChild(raEl('span', 'ra-bar-id', bar.id));
    const pageBtn = top.appendChild(raEl('button', 'ra-page-btn', ui.pageShort(bar.page)));
    pageBtn.type = 'button';
    pageBtn.addEventListener('click', ev => { ev.stopPropagation(); focusBar(bar); });
    top.appendChild(raEl('span', 'ra-bar-dim', `${bar.widthPt}×${bar.heightPt} pt`));

    if (bar.line && (bar.line.before || bar.line.after)) {
      const ctxLine = card.appendChild(raEl('div', 'ra-context-line'));
      if (bar.line.before) ctxLine.append(document.createTextNode(bar.line.before.slice(-22)));
      ctxLine.appendChild(raEl('span', 'ra-bar-glyph', '██'));
      if (bar.line.after) ctxLine.append(document.createTextNode(bar.line.after.slice(0, 22)));
    }

    const tags = card.appendChild(raEl('div', 'ra-tags'));
    if (bar.source !== 'vector') tags.appendChild(raEl('span', 'ra-tag', bar.source));
    if (bar.vertical?.lowBar) {
      tags.appendChild(raEl('span', 'ra-tag ra-tag-warn', ui.lowBarTag));
    }
    if (bar.measurement) {
      tags.appendChild(raEl('span', 'ra-tag', bar.measurement.method));
      if (bar.measurement.edgeOffsetPt === 1) {
        tags.appendChild(raEl('span', 'ra-tag', ui.leftOffsetTag));
      }
      if (bar.measurement.estChars != null) tags.appendChild(raEl('span', 'ra-tag', ui.estCharsTag(bar.measurement.estChars)));
      if (bar.measurement.context) {
        tags.appendChild(raEl('span', 'ra-tag ra-tag-warn', ui.contextLabels[bar.measurement.context] || bar.measurement.context));
      }
    }
    if (bar.fits) {
      tags.appendChild(raEl('span', 'ra-tag', ui.fitsTag(bar.fits.fitting, bar.fits.bits)));
      if (bar.fits.phraseFitting != null) {
        tags.appendChild(raEl('span', 'ra-tag', ui.pairsTag(bar.fits.phraseFitting)));
      }
    }
    if (bar.line?.font) {
      const cleanFont = bar.line.font.replace(/^[A-Z]{6}\+/, '');
      tags.appendChild(raEl('span', 'ra-tag', `${cleanFont} ${bar.line.sizePt}pt`));
    }
    if (bar.measurement?.sameWidthBars?.length) {
      tags.appendChild(raEl('span', 'ra-tag', ui.sameWidth));
      for (const peerId of bar.measurement.sameWidthBars.slice(0, 4)) {
        const peer = byId.get(peerId);
        const btn = tags.appendChild(raEl('button', 'ra-peer-btn', peerId));
        btn.type = 'button';
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          if (peer) focusBar(peer, { scrollCard: true });
        });
      }
    }

    if (bar.findings?.length) {
      const list = card.appendChild(raEl('div', 'ra-bar-findings'));
      for (const f of bar.findings) {
        list.appendChild(raEl('div', 'ra-bar-finding', `${f.title}${f.detail ? ' — ' + f.detail : ''}`));
      }
    }

    card.addEventListener('click', () => focusBar(bar));
    return card;
  }

  function renderBody(rep) {
    const body = document.getElementById('ra-body');
    if (!body) return;
    if (!rep) {
      body.replaceChildren();
      return;
    }
    const nodes = [renderSummaryCard(rep)];
    const fixes = renderFixesSection(rep);
    if (fixes) nodes.push(fixes);
    const docSec = renderDocFindingsSection(rep);
    if (docSec) nodes.push(docSec);

    if (rep.bars.length) {
      const sec = raEl('section', 'ra-section');
      const shown = [...filteredBars(rep.bars)].sort((a, b) => (RANK[a.risk] - RANK[b.risk]) || (a.page - b.page));
      sec.appendChild(raEl('div', 'ra-section-head', `${t().barsHead} (${shown.length}/${rep.bars.length})`));
      if (!shown.length) {
        sec.appendChild(raEl('div', 'ra-empty', t().noMatchFilter));
      } else {
        const byId = new Map(rep.bars.map(b => [b.id, b]));
        for (const b of shown) sec.appendChild(renderBarCard(b, byId));
      }
      nodes.push(sec);
    } else if (!fixes && !docSec) {
      nodes.push(raEl('div', 'ra-empty', t().cleanDoc));
    }
    body.replaceChildren(...nodes);
  }

  function renderPanel() {
    const titleEl = document.getElementById('ra-title-text');
    if (titleEl) titleEl.textContent = t().title;
    const langBtn = document.getElementById('ra-lang');
    if (langBtn) langBtn.textContent = raState.lang.toUpperCase();
    const ovBtn = document.getElementById('ra-overlay-toggle');
    if (ovBtn) ovBtn.classList.toggle('active', raState.overlays);

    const rep = raState.report;
    renderFilterBar(rep);
    renderBody(rep);
    if (rep) {
      const ui = t();
      const s = rep.summary;
      raStatus(`${ui.overall}: ${ui.sev[s.overall].toUpperCase()} · ${s.bars ? ui.barsCount(s.bars) : ui.noBars} · ${ui.docChecks(rep.documentFindings.length)}`);
    }
  }

  // ── On-page SVG overlay & scrolling ─────────────────────────────────────

  async function pageTransform(pageNum, rep) {
    const pageMeta = rep.pages?.list?.find(p => p.number === pageNum);
    const [ox, oy] = pageMeta?.origin || [0, 0];
    const fallbackRect = [ox, oy, ox + (pageMeta?.width || 612), oy + (pageMeta?.height || 792)];
    let imgRect = null, size = null;
    try {
      [imgRect, size] = await Promise.all([Doc.pageImageRect(pageNum), Doc.pageSize(pageNum)]);
    } catch {
      return null;
    }
    if (!size) return null;
    const ref = imgRect || fallbackRect;
    const rw = ref[2] - ref[0], rh = ref[3] - ref[1];
    const sx = rw > 0 ? size.width / rw : 96 / 72;
    const sy = rh > 0 ? size.height / rh : sx;
    return { size, ox: ref[0], oy: ref[1], sx, sy };
  }

  async function renderOverlayForContainer(pageContainer, pageNum) {
    pageContainer.querySelectorAll('.ra-overlay-layer').forEach(el => el.remove());
    if (!raPanelShown() || !raState.overlays || !raState.report) return;
    const rep = raState.report;
    const bars = filteredBars(rep.bars).filter(b => b.page === pageNum && !b.design);
    if (!bars.length) return;

    const hashAtStart = state.docHash;
    const tf = await pageTransform(pageNum, rep);
    if (!tf || state.docHash !== hashAtStart || !raPanelShown() || !raState.overlays) return;
    if (!pageContainer.isConnected) return;

    pageContainer.querySelectorAll('.ra-overlay-layer').forEach(el => el.remove());
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ra-overlay-layer');
    svg.setAttribute('viewBox', `0 0 ${tf.size.width} ${tf.size.height}`);
    svg.setAttribute('preserveAspectRatio', 'none');

    const byId = new Map(rep.bars.map(b => [b.id, b]));
    for (const b of bars) {
      const [x0, y0, x1, y1] = b.rect;
      const px = (x0 - tf.ox) * tf.sx;
      const py = (y0 - tf.oy) * tf.sy;
      const pw = Math.max(4, (x1 - x0) * tf.sx);
      const ph = Math.max(4, (y1 - y0) * tf.sy);

      const rect = document.createElementNS(SVG_NS, 'rect');
      const classes = ['ra-overlay-rect'];
      if (raState.selectedBarId === b.id) classes.push('is-selected');
      if (raState.pulseBarId === b.id) classes.push('is-pulsing');
      rect.setAttribute('class', classes.join(' '));
      rect.setAttribute('data-sev', b.risk);
      rect.setAttribute('data-bar-id', b.id);
      rect.setAttribute('x', (px - 1.5).toFixed(2));
      rect.setAttribute('y', (py - 1.5).toFixed(2));
      rect.setAttribute('width', (pw + 3).toFixed(2));
      rect.setAttribute('height', (ph + 3).toFixed(2));
      rect.setAttribute('rx', '2');

      const tip = document.createElementNS(SVG_NS, 'title');
      tip.textContent = `${b.id} (${t().sev[b.risk] || b.risk})${b.findings?.[0] ? ' — ' + b.findings[0].title : ''}`;
      rect.appendChild(tip);

      rect.addEventListener('click', ev => {
        ev.stopPropagation();
        const target = byId.get(b.id);
        if (target) focusBar(target, { scrollCard: true });
      });
      svg.appendChild(rect);
    }
    pageContainer.appendChild(svg);
  }

  async function renderCurrentPageOverlay() {
    if (!raPanelShown() || !raState.overlays || !raState.report) {
      clearOverlays();
      return;
    }
    const pageNum = state.currentPage || 1;
    const container = document.getElementById(`pageContainer${pageNum}`);
    if (container) await renderOverlayForContainer(container, pageNum);
  }

  function scrollPageToBar(bar) {
    const rectEl = document.querySelector(`.ra-overlay-rect[data-bar-id="${bar.id}"]`);
    if (rectEl) rectEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
  }

  // ── Export JSON report ──────────────────────────────────────────────────

  function currentDocName() {
    return state.currentFile?.name || Doc.info?.default_filename || 'document.pdf';
  }

  function exportReportJson() {
    const rep = raState.report;
    if (!rep) return;
    // Match recto-cli's exact envelope (omit internal pages.list geometry helper)
    const { list: _omit, ...pagesClean } = rep.pages || {};
    const out = { ...rep, pages: pagesClean };
    const blob = new Blob([JSON.stringify(out, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const base = currentDocName().replace(/\.[^.]+$/, '');
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}-redaction-audit.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ── Panel open / close / resize ─────────────────────────────────────────

  function raSetPanel(open, { announce = true } = {}) {
    const panel = document.getElementById('ra-panel');
    if (!panel) return;
    panel.classList.toggle('hidden', !open);
    document.getElementById('toggle-ra-tool')?.classList.toggle('active', open);
    try { localStorage.setItem(PANEL_KEY, open ? '1' : '0'); } catch { /* session only */ }
    if (open && announce) PDFHooks.emit('sidepanel:shown', { id: panel.id });
    if (open) {
      renderPanel();
      raScheduleAudit();
      renderCurrentPageOverlay();
    } else {
      clearOverlays();
    }
  }

  function raResizable(panel) {
    const grip = panel.querySelector('.ra-resize');
    if (!grip) return;
    grip.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const bottom = matchMedia('(max-width: 768px)').matches;
      const start = bottom ? e.clientY : e.clientX;
      const size0 = bottom ? panel.offsetHeight : panel.offsetWidth;
      grip.setPointerCapture(e.pointerId);
      panel.classList.add('is-resizing');
      const move = ev => {
        const size = size0 - ((bottom ? ev.clientY : ev.clientX) - start);
        if (bottom) panel.style.setProperty('--ra-height', `${Math.round(Math.min(Math.max(size, 180), innerHeight * 0.9))}px`);
        else panel.style.setProperty('--ra-width', `${Math.round(Math.min(Math.max(size, 280), Math.min(780, innerWidth * 0.7)))}px`);
      };
      const end = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
        panel.classList.remove('is-resizing');
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    });
    grip.addEventListener('dblclick', () => {
      panel.style.removeProperty('--ra-width');
      panel.style.removeProperty('--ra-height');
    });
  }

  // ── Init & Lifecycle hooks ──────────────────────────────────────────────

  (function wireRedactionAudit() {
    const btn = document.getElementById('toggle-ra-tool');
    const panel = document.getElementById('ra-panel');
    if (!btn || !panel) return;

    try {
      const savedLang = localStorage.getItem(LANG_KEY);
      if (savedLang === 'de' || savedLang === 'en') raState.lang = savedLang;
      const savedOv = localStorage.getItem(OVERLAY_KEY);
      if (savedOv === '0') raState.overlays = false;
    } catch { /* defaults */ }

    btn.addEventListener('click', () => raSetPanel(!raPanelShown()));
    document.getElementById('ra-close')?.addEventListener('click', () => raSetPanel(false));
    document.getElementById('ra-run')?.addEventListener('click', () => raRunAudit({ force: true }));
    document.getElementById('ra-export')?.addEventListener('click', exportReportJson);
    document.getElementById('ra-overlay-toggle')?.addEventListener('click', () => {
      raState.overlays = !raState.overlays;
      try { localStorage.setItem(OVERLAY_KEY, raState.overlays ? '1' : '0'); } catch {}
      document.getElementById('ra-overlay-toggle')?.classList.toggle('active', raState.overlays);
      renderCurrentPageOverlay();
    });
    document.getElementById('ra-lang')?.addEventListener('click', () => {
      raState.lang = raState.lang === 'en' ? 'de' : 'en';
      try { localStorage.setItem(LANG_KEY, raState.lang); } catch {}
      renderPanel();
      if (state.numPages > 0 && Doc.info && !raState.nonPdf) raRunAudit({ force: true });
    });

    raResizable(panel);
    renderPanel();

    let kept = null;
    try { kept = localStorage.getItem(PANEL_KEY); } catch {}
    if (kept === '1') raSetPanel(true);
  })();

  PDFHooks.on('sidepanel:shown', ({ id } = {}) => {
    if (id !== 'ra-panel' && raPanelShown()) raSetPanel(false, { announce: false });
  });

  PDFHooks.on('document:opening', () => {
    raReset({ keepWorker: false });
  });

  PDFHooks.on('document:loaded', () => {
    raReset({ keepWorker: true });
    if (raPanelShown()) raScheduleAudit();
  });

  PDFHooks.on('page:rendered', ({ pageContainer, pageNum } = {}) => {
    if (pageContainer && pageNum) renderOverlayForContainer(pageContainer, pageNum);
  });

  async function raRunTriage({ pages = null, lang = raState.lang } = {}) {
    if (!state.numPages || !Doc.info) return null;
    const rawBuf = await Doc.bytes();
    if (!hasPdfHeader(rawBuf)) return null;
    await ensureWorker();
    const copy = rawBuf.slice(0);
    const fileName = currentDocName();
    return workerRequest({ type: 'triage', bytes: copy, fileName, lang, pages }, [copy]);
  }

  /** How wide the text under this page's bars is, and the letters of the font
   *  beside each, from the PDF itself (measure.mjs) — null for a picture. */
  async function raMeasure(pageNum) {
    if (!state.numPages || !Doc.info) return null;
    const rawBuf = await Doc.bytes();
    if (!hasPdfHeader(rawBuf)) return null;
    await ensureWorker();
    const copy = rawBuf.slice(0);
    return workerRequest({ type: 'measure', bytes: copy, page: pageNum }, [copy]);
  }

  window.RedactionAudit = {
    measure: raMeasure,
    state: raState,
    open: () => raSetPanel(true),
    close: () => raSetPanel(false),
    run: opts => raRunAudit(opts),
    triage: opts => raRunTriage(opts),
    cancel: () => {
      raState.runSeq++;
      raState.running = false;
      terminateWorker();
    },
  };
})();
