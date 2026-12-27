// smoke.mjs — the whole static site in a real browser, once per golden document.
//
//   node tests/smoke/smoke.mjs [--chrome <exe>] [--only <golden name>] [--plugin <folder>]
//
// Starts tools/serve.mjs on a free port, opens the app headless and, for every
// document of tests/golden/documents.json, uploads it through the real file
// input and then: waits for the page and its text, selects a text box, clicks
// every toolbar toggle and every formatting switch, turns a page — and fails on
// ANY console error, page error or failed request, and on any request that goes
// anywhere but the site itself. An installed plugin may add
// its own steps: tests/plugins/<name>/smoke.mjs exporting any of
//   switches           ids to click on and off along with the core's
//   settle(page, doc)  wait until the plugin is done with a freshly opened document
//   exercise(page, doc, note)   drive the plugin's own UI; push remarks onto note
//   quiesce(page)      stop background work before the next document
// --plugin <folder> (repeatable) is passed on to tools/serve.mjs: the site runs
// with that plugin folder in place of web/plugins/<its name>/ — a plugin
// developed in a repository of its own, checked before it is synced in. For a
// web/plugins/<name> overlay, take tests/plugins/<name> from that checkout too.
// Not part of `node --test`: it needs Chrome and takes a minute.
//
// puppeteer-core is not a dependency of this repository (it has none); the
// harness borrows tol0's (../tol0/node_modules), where the OCR engine's own
// browser tests live. Without it the smoke test says so and exits 2.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
// every --plugin <folder>, made absolute: the server runs in this repository's root
const overlays = args.flatMap((a, i) => (a === '--plugin' && args[i + 1] ? [path.resolve(args[i + 1])] : []));

const CHROME = option('--chrome') || process.env.CHROME || [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/snap/bin/chromium', '/usr/bin/microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find(p => fs.existsSync(p));
const PUPPETEER = [path.join(ROOT, 'node_modules'), path.join(ROOT, '..', 'tol0', 'node_modules')]
  .map(dir => path.join(dir, 'puppeteer-core', 'lib', 'esm', 'puppeteer', 'puppeteer-core.js')).find(p => fs.existsSync(p));
if (!PUPPETEER || !CHROME) {
  console.error(!PUPPETEER ? 'puppeteer-core not found (looked in ./node_modules and ../tol0/node_modules)' : 'no Chrome found — pass --chrome <exe>');
  process.exit(2);
}
const { default: puppeteer } = await import(pathToFileURL(PUPPETEER).href);

// (the Text panel's, and the panel itself shown and hidden with a box selected)
const SWITCHES = ['tt-studio-btn', 'fabric-bold', 'fabric-italic', 'fabric-underline', 'fabric-strikethrough', 'kerning', 'fabric-nudge-mode',
                  'fabric-default-sw', 'toggle-space-labels', 'edge-subtract'];

// the smoke steps of the plugins that are installed and bring some
async function pluginSteps() {
  const steps = [];
  const dir = path.join(ROOT, 'web', 'plugins');
  const roots = new Map();
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (fs.existsSync(path.join(dir, name, 'plugin.json'))) roots.set(name, ROOT);
  }
  for (const folder of overlays) {
    const root = path.resolve(folder, '../../..');
    const { name } = JSON.parse(fs.readFileSync(path.join(folder, 'plugin.json'), 'utf8'));
    if (name === path.basename(folder) && folder === path.join(root, 'web', 'plugins', name)) roots.set(name, root);
  }
  for (const [name, root] of roots) {
    const file = path.join(root, 'tests', 'plugins', name, 'smoke.mjs');
    if (fs.existsSync(file)) steps.push({ name, ...(await import(pathToFileURL(file).href)) });
  }
  return steps;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function main() {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const steps = await pluginSteps();
  const serverArgs = [path.join('tools', 'serve.mjs'), String(port), ...overlays.flatMap(folder => ['--plugin', folder])];
  const server = spawn(process.execPath, serverArgs, { cwd: ROOT, stdio: 'ignore' });
  let browser, failures = 0;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base)).ok) break; } catch { /* not up yet */ }
      if (i > 100) throw new Error('tools/serve.mjs did not come up');
      await new Promise(r => setTimeout(r, 100));
    }
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(120000);
    const problems = [];
    page.on('pageerror', e => problems.push(`page error: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
    page.on('requestfailed', r => { if (!r.url().startsWith('blob:')) problems.push(`request failed: ${r.url()}`); });
    page.on('response', r => { if (r.status() >= 400) problems.push(`${r.status()}: ${r.url()}`); });
    // The document never leaves the browser: no request goes anywhere but the
    // site itself.
    const LOCAL = new URL(base).origin;
    page.on('request', r => {
      const url = r.url();
      if (/^(blob|data):/.test(url) || url.startsWith(LOCAL + '/')) return;
      problems.push(`request to elsewhere: ${url.slice(0, 120)}`);
    });

    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof Doc !== 'undefined' && Doc.info && Doc.info.pdfFonts && state.numPages > 0);
    console.log(`startup document: ${await page.evaluate(() => `${Doc.info.numPages} pages, ${Math.round(Doc.timings.totalMs)} ms`)}`);

    // the column holds the tools of the first hour: one marked "more" waits under More tools, still on the page,
    // comes into the column when the user ticks it, and is back there when the choice is reset
    const place = await page.evaluate(() => {
      const more = document.querySelector('#tool-column button[data-tool-default="more"]'), where = () => more.closest('#tool-column-items') ? 'column' : 'more';
      if (!more) return null;
      const seen = [where()];
      document.getElementById('tool-column-customise').click();
      document.querySelector(`#tool-customise-list li[data-id="${more.id}"] input`).click(); seen.push(where());
      document.getElementById('tool-customise-reset').click(); seen.push(where());
      document.getElementById('tool-customise-close').click();
      return seen.join();
    });
    if (place && place !== 'more,column,more') problems.push(`tool column: ${place}`);

    const only = option('--only');
    const documents = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'golden', 'documents.json'), 'utf8'))
      .filter(d => !only || d.name === only)
      .filter(d => fs.existsSync(path.join(ROOT, d.source)) || (console.log(`skip ${d.name.padEnd(14)} ${d.source} is not here`), false));

    for (const d of documents) {
      const before = problems.length, t0 = Date.now();
      const note = [];
      await (await page.$('#pdf-file')).uploadFile(path.join(ROOT, d.source));
      await page.waitForFunction(hash => state.docHash === hash && Doc.info?.pdfFonts && document.getElementById('page1')?.naturalWidth > 0, {}, d.sha256);
      note.push(`${await page.evaluate(() => state.numPages)} p`);

      // the text of page 1, once every plugin is done with the new document
      for (const step of steps) await step.settle?.(page, d);
      await page.waitForFunction(() => typeof _utbFetchState === 'undefined' || _utbFetchState.hydrated.has(1) || !_utbFetchState.anyText || state.numPages === 1, { timeout: 30000 }).catch(() => {});
      const boxes = await page.evaluate(() => typeof utbState === 'undefined' ? 0 : utbState.boxes.filter(b => b.page === 1).length);
      note.push(`${boxes} boxes on page 1`);

      // select a box the way a user does
      const group = await page.$('.utb-group');
      if (group) { await group.click().catch(() => {}); note.push('box selected'); }

      // every toolbar toggle twice (open, close), every formatting switch twice (on, off)
      const clicked = await page.evaluate((ids) => {
        const toolbar = [...document.querySelectorAll('#tool-column button[id^="toggle-"], header button[id^="toggle-"]')].map(b => b.id);
        let n = 0;
        for (const id of [...toolbar, ...ids]) for (let k = 0; k < 2; k++) { const el = document.getElementById(id); if (el) { el.click(); n++; } }
        return n;
      }, [...SWITCHES, ...steps.flatMap(step => step.switches || [])]);
      note.push(`${clicked} clicks`);

      // one tool at a time: from every tool or options bar to every other, only
      // the last one pressed is lit, in hand, and has its bar open
      if (d === documents[0]) {
        const { pairs, wrong } = await page.evaluate(() => {
          const lit = b => b.classList.contains('active');
          const bars = () => [...document.querySelectorAll('.options-bar:not(.hidden)')].map(b => b.id).join(' ');
          const now = () => `${state.activeTool}|${bars()}`;
          // the switched buttons, found by what a press does; and what each shows alone
          const alone = new Map();
          for (const b of document.querySelectorAll('#tool-column-items button[id], #tool-column-overflow button[id]')) {
            if (b.disabled) continue;
            openSubtoolbar(null, null);
            // a panel's toggle, Save, undo: none of these is a tool
            if (!/^(tool-|toggle-|tt-|ia-)/.test(b.id)) continue;
            b.click();
            if (now() !== 'null|') alone.set(b, now());
            else b.click();
          }
          const wrong = [];
          let pairs = 0;
          for (const a of alone.keys()) for (const b of alone.keys()) {
            if (a === b) continue;
            openSubtoolbar(null, null);
            a.click(); b.click(); pairs++;
            const on = [...alone.keys()].filter(lit).map(x => x.id).join(' ');
            if (on !== b.id || now() !== alone.get(b)) wrong.push(`${a.id} then ${b.id}: lit ${on}, ${now()}`);
          }
          openSubtoolbar(null, null);
          if (now() !== 'null|') wrong.push(`nothing in hand: ${now()}`);
          return { pairs, wrong };
        });
        problems.push(...wrong.map(w => `tools: ${w}`));
        note.push(`${pairs} tool switches`);
      }

      for (const step of steps) await step.exercise?.(page, d, note);

      // the next page, where there is one
      if (d.num_pages > 1) {
        await page.evaluate(() => document.getElementById('next-page').click());
        await page.waitForFunction(() => state.currentPage === 2 && document.getElementById('page2')?.naturalWidth > 0);
        note.push('page 2');
      }
      await new Promise(r => setTimeout(r, 500));
      for (const step of steps) await step.quiesce?.(page);

      const found = problems.slice(before);
      failures += found.length;
      console.log(`${found.length ? 'FAIL' : 'ok  '} ${d.name.padEnd(14)} ${note.join(' · ')} · ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      for (const p of found.slice(0, 8)) console.log(`       ${p}`);
    }
  } finally {
    await browser?.close();
    server.kill();
  }
  console.log(failures ? `FAIL — ${failures} problem(s)` : 'PASS');
  process.exit(failures ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
