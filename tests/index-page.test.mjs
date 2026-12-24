// The generated index.html against the recorded page (tests/golden/index.html):
// the same script order, once URLs are normalised. Also the drag-out property
// of the scan: a plugin that is not there leaves no trace.
//
//   node --test tests/*.test.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, WEB } from '../tools/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The recorded page's /static/<app>/… URLs and the build's relative,
// content-hashed URLs name the same files; bring both to one form without a version.
function normalise(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')                                      // comments are not DOM
    .replace(/<script>window\.RECTO_ASSETS = .*?<\/script>/, '')          // the build's asset map (new)
    .replace(/<script src="core\/doc-service\.js[^"]*"><\/script>/, '')   // the document service (new)
    .replace(/<script src="plugins\/embedded_text_viewer\/extract\.js[^"]*"><\/script>/, '')   // the extractor (new)
    .replace(/<script src="plugins\/text_tool\/shaping\.js[^"]*"><\/script>/, '')             // HarfBuzz measurement (new)
    .replace(/<script src="plugins\/text_tool\/undo\.js[^"]*"><\/script>/, '')                // the undo stack (new)
    .replace(/<script src="plugins\/text_tool\/(story-core|story-render|story-edit|frame-tool|artistic-tool|text-studio)\.js[^"]*"><\/script>/g, '')   // Artistic and Frame text, the Text panel (new)
    .replace(/<script src="plugins\/image_adjust\/[^"]*"><\/script>/g, '')                     // view adjustments: Curves, Invert, … (a new plugin)
    .replace(/<script src="plugins\/ocr_tool\/box-rules\.js[^"]*"><\/script>/, '')             // which boxes are redactions (new)
    .replace(/<script src="plugins\/ocr_tool\/line-boxes\.js[^"]*"><\/script>/, '')            // a read's boxes, DOM-free (new)
    .replace(/<script src="plugins\/base64_tool\/b64-core\.js[^"]*"><\/script>/, '')           // attachments found and typed, DOM-free (new)
    // Fabric.js (gone): the recorded page loaded it from cdnjs, with a polyfill for a warning it
    // caused, long after the last call into it had been removed — the page loads no outside script
    .replace(/<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/fabric\.js\/[^"]*"><\/script>/, '')
    .replace(/<script>\s*const originalTextBaseline =[\s\S]*?<\/script>/, '')
    .replace(/\/static\/text_tool\/geometry\.js/g, 'core/geometry.js')    // geometry.js moved into the core
    .replace(/\/static\/pdf_core\//g, 'core/')
    .replace(/\/static\/(\w+)\//g, 'plugins/$1/')
    .replace(/((?:src|href)="(?:core|plugins)\/[^"?]*)\?v=[^"]*"/g, '$1"')
    .split('\n').map(line => line.trim()).filter(Boolean).join('\n');
}

const scripts = html => [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map(m => m[1]);

test('the scripts load in the recorded order', () => {
  // The recorded page (tests/golden/index.html) is the record of the script
  // order the plugins were written against; the markup itself has since moved
  // on by design (no Fabric.js, a tool column, a settings panel) and is not
  // compared any more.
  const golden = normalise(fs.readFileSync(path.join(HERE, 'golden', 'index.html'), 'utf8'));
  const built = normalise(build({ write: false }).html);
  // the recorded scripts in their order — those of every installed plugin: a plugin
  // added since brings scripts the recording never had, one dragged out takes its own
  // (neither changes anything here)
  const installed = new Set(build({ write: false }).plugins.map(p => p.name));
  const recorded = scripts(golden).filter(src => { const m = src.match(/^plugins\/([^/]+)\//); return !m || installed.has(m[1]); });
  const known = new Set(recorded);
  assert.deepEqual(scripts(built).filter(src => known.has(src)), recorded, 'script order');
});

test('every plugin fragment is inlined once, at its slot, in plugin order', () => {
  const { html, plugins } = build({ write: false });
  const squash = s => s.replace(/\s+/g, ' ').trim();
  const page = squash(html);
  for (const slot of ['toolbar_button', 'ribbon_bar', 'options_bar', 'sidebar', 'settings']) {
    let last = -1;
    for (const p of plugins) {
      if (!p[slot]) continue;
      const frag = squash(fs.readFileSync(path.join(WEB, 'plugins', p.name, p[slot]), 'utf8'));
      const at = page.indexOf(frag);
      assert.notEqual(at, -1, `${p.name}/${p[slot]} is not on the page`);
      assert.equal(page.indexOf(frag, at + 1), -1, `${p.name}/${p[slot]} is on the page twice`);
      assert.ok(at > last, `${p.name}/${p[slot]} is out of plugin order`);
      last = at;
    }
  }
});

test('the page loads no script from another origin', () => {
  // a document never leaves the browser — and no third party is handed the means to change that
  const outside = scripts(build({ write: false }).html).filter(src => /^([a-z][a-z0-9+.-]*:)?\/\//i.test(src));
  assert.deepEqual(outside, []);
});

test('the page\'s policy comes first and allows its one inline script by hash, nothing else inline', () => {
  const { html } = build({ write: false });
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(meta, 'a Content-Security-Policy <meta>');
  const before = html.slice(html.indexOf('<head>'), meta.index);
  assert.ok(!/<(script|link|style)\b/i.test(before), 'nothing the policy governs comes before it');
  const policy = Object.fromEntries(meta[1].split(';').map(d => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  const scriptSrc = policy['script-src'] || [];
  assert.ok(!scriptSrc.includes("'unsafe-inline'") && !scriptSrc.includes("'unsafe-eval'"), scriptSrc.join(' '));
  assert.deepEqual(policy['style-src'], ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(policy['font-src'], ["'self'"]);
  assert.deepEqual(policy['object-src'], ["'none'"]);
  assert.deepEqual(policy['form-action'], ["'none'"]);
  assert.ok(!html.includes('googleapis.com') && !html.includes('gstatic.com'), 'no Google Fonts origins');
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert.equal(inline.length, 1, 'one inline script: the asset map');
  for (const text of inline)
    assert.ok(scriptSrc.includes(`'sha256-${createHash('sha256').update(text).digest('base64')}'`), 'the policy allows it by its hash');
  assert.deepEqual([...html.matchAll(/\son[a-z]+\s*=\s*["']/gi)].map(m => m[0].trim()), [], 'no inline event handler');
});

test('every local URL of the page carries the content hash of an existing file', () => {
  const { html } = build({ write: false });
  const local = [...html.matchAll(/\b(?:src|href)="((?:core|plugins)\/[^"]+)"/g)].map(m => m[1]);
  assert.ok(local.length > 20);
  for (const url of local) {
    const [file, query] = url.split('?');
    assert.match(query || '', /^v=[0-9a-f]{8}$/, url);
    assert.ok(fs.existsSync(path.join(WEB, file)), url);
  }
});

test('a plugin that is not there leaves no trace on the page', () => {
  // The folders stay where they are (other test files read them, in parallel):
  // build({ absent }) scans as if the folder had been dragged out. The real
  // drag-out — folder moved, page reloaded, console clean — is the browser check.
  const plugins = build({ write: false }).plugins.map(p => p.name);
  assert.ok(plugins.length > 0);
  for (const name of plugins) {
    const without = build({ write: false, absent: [name] });
    assert.ok(!without.plugins.some(p => p.name === name));
    assert.ok(!without.html.includes(`plugins/${name}/`), `${name} is still referenced by the page`);
    assert.ok(!Object.keys(without.assets).some(k => k.startsWith(`plugins/${name}/`)));
    assert.equal(without.plugins.length, plugins.length - 1);
  }
  const none = build({ write: false, absent: plugins });
  assert.ok(!/(src|href)="plugins\/|"plugins\//.test(none.html), 'the core alone refers to no plugin file');
});

test('modules that import one another are served together, from a folder named by the content of all of them', () => {
  // A browser may keep a file for good; what a module imports carries no hash. After an update a
  // visitor had the new word-source.mjs and an old word-rows.mjs beside it, and nothing worked.
  const { html, plugins, modules: { urls, files } } = build({ write: false }), window = {};
  new Function('window', /<script>(window\.RECTO_ASSETS = .*?)<\/script>/.exec(html)[1])(window);
  assert.deepEqual(window.RECTO_MODULES, urls);
  new Function('window', fs.readFileSync(path.join(WEB, 'core', 'hooks.js'), 'utf8'))(window);
  const importing = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"](\.[^'"]+)['"]/gm;
  let imports = 0;
  for (const rel of Object.keys(window.RECTO_ASSETS).filter(p => /\.m?js$/.test(p) && !p.startsWith('vendor/'))) {
    const own = fs.readFileSync(path.join(WEB, rel), 'utf8'), to = [...own.matchAll(importing)].map(m => m[1]);
    if (!to.length && !rel.endsWith('.mjs') && !urls[rel]) { assert.match(window.assetURL(rel), /\?v=[0-9a-f]{8}$/); continue; }
    // the page asks for the copy, the copy is the file, and what it imports lies beside it
    const url = window.assetURL(rel), folder = url.split('/')[1];
    assert.match(url, /^generated\/\w+-[0-9a-f]{8}\//, rel);
    assert.equal(path.resolve(files[url.slice('generated/'.length)]), path.resolve(WEB, rel));
    for (const t of to) { imports++; const at = path.posix.join(path.posix.dirname(url), t); if (at.startsWith('generated/')) assert.ok(files[at.slice('generated/'.length)] && at.split('/')[1] === folder, `${rel}: ${t}`); else assert.ok(fs.existsSync(path.join(WEB, at)), `${rel}: ${t}`); }
  }
  assert.ok(imports > 5 || !plugins.length);

  // one nested file changes: every address that leads to it does
  const [deep] = Object.keys(urls).filter(rel => rel.split('/').length > 3 && !/^\s*import/m.test(fs.readFileSync(path.join(WEB, rel), 'utf8')));
  if (!deep) return;
  const name = deep.split('/')[1], tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-modules-'));
  try {
    const folder = path.join(tmp, name);
    fs.cpSync(path.join(WEB, 'plugins', name), folder, { recursive: true });
    assert.deepEqual(build({ write: false, overlay: { [name]: folder } }).modules.urls, urls, 'the same content, the same addresses');
    fs.appendFileSync(path.join(folder, ...deep.split('/').slice(2)), '\n// changed\n');
    const after = build({ write: false, overlay: { [name]: folder } }).modules.urls;
    for (const rel of Object.keys(urls)) assert.equal(after[rel] !== urls[rel], rel.startsWith(`plugins/${name}/`), rel);
    // and an import that finds nothing stops the build, not the visitor
    fs.appendFileSync(path.join(folder, ...deep.split('/').slice(2)), "\nimport { x } from './no-such-module.mjs';\n");
    assert.throws(() => build({ write: false, overlay: { [name]: folder } }), /imports \.\/no-such-module\.mjs/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('what lies beside a plugin and is never loaded does not stop the build', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-beside-')), name = 'beside_probe';
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true }); fs.writeFileSync(path.join(tmp, file), text); };
  const served = () => Object.keys(build({ write: false, overlay: { [name]: tmp } }).modules.urls).filter(u => u.startsWith(`plugins/${name}/`)).map(u => u.slice(`plugins/${name}/`.length)).sort();
  put('plugin.json', JSON.stringify({ name, scripts_after_app: ['main.js'] }));
  put('main.js', `// tools/pack.mjs makes it\nconst HOME = 'plugins/${name}/', FILES = '*/x/*.js';\nnew Worker(assetURL(HOME + 'worker.js'), { type: 'module' });`);
  put('worker.js', "/* the page starts it like this:\n\n  import { start } from './example.js';\n*/\nimport { a } from './engine/a.mjs';\n");
  put('engine/a.mjs', 'export const a = 1;\n');
  const own = ['engine/a.mjs', 'worker.js'];
  assert.deepEqual(served(), own);
  // a dependency that leaves its extensions out, a test and a tool that import from outside
  put('node_modules/dep/index.js', "import { q } from './other';\n");
  put('node_modules/dep/other.js', 'export const q = 1;\n');
  put('tests/a.test.mjs', "import { build } from '../../../tools/build.mjs';\n");
  put('engine/a.test.mjs', "import { build } from '../../../tools/build.mjs';\n");
  put('tools/pack.mjs', "import { build } from '../../Recto/tools/build.mjs';\n");
  assert.deepEqual(served(), own);
  // but what the page loads has to find what it imports, however deep
  put('engine/a.mjs', "export const a = 1;\nexport { b } from './b.mjs';\n");
  assert.throws(served, /engine\/a\.mjs imports \.\/b\.mjs/);
});

test('an overlaid worker and its imports stay available across a reload', { timeout: 30000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-worker-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const name = 'overlay_probe', dep = path.join(tmp, 'dep.js');
  fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify({ name, scripts_after_app: ['main.js'] }));
  fs.writeFileSync(path.join(tmp, 'main.js'), `new Worker(assetURL('plugins/${name}/worker.mjs'), { type: 'module' });`);
  fs.writeFileSync(path.join(tmp, 'worker.mjs'), "import './dep.js';");
  fs.writeFileSync(dep, 'export const version = 1;');
  const server = spawn(process.execPath, [path.join(WEB, '..', 'tools', 'serve.mjs'), '0', '--plugin', tmp],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: server.stdout });
  t.after(() => { lines.close(); server.kill(); });
  const [ready] = await once(lines, 'line');
  const base = `http://127.0.0.1:${/localhost:(\d+)/.exec(ready)[1]}/`;
  const reload = async () => {
    const html = await (await fetch(base)).text();
    const modules = JSON.parse(/window\.RECTO_MODULES = (.*?);<\/script>/.exec(html)[1]);
    return new URL('dep.js', new URL(modules[`plugins/${name}/worker.mjs`], base)).href;
  };
  const first = await reload();
  fs.writeFileSync(dep, 'export const version = 22;');
  assert.equal(await (await fetch(first)).text(), 'export const version = 1;');
  const second = await reload();
  assert.notEqual(first, second);
  assert.equal(await (await fetch(first)).text(), 'export const version = 1;');
  assert.equal(await (await fetch(second)).text(), 'export const version = 22;');
  assert.equal((await fetch(base + 'generated/constructor')).status, 404);
  fs.writeFileSync(dep, "import '../../core/hooks.js';");
  assert.throws(() => build({ write: false, overlay: { [name]: tmp } }), /not in the plugin/);
});

test('a plugin overlaid from a folder of its own is built from that folder', () => {
  // How a plugin developed in a repository of its own runs in the site before it
  // is synced in (build({ overlay }), tools/serve.mjs --plugin): a copy of an
  // installed plugin with one fragment marked stands in for web/plugins/<name>/.
  const p = build({ write: false }).plugins.find(q => q.toolbar_button);
  assert.ok(p, 'some plugin has a toolbar button');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-overlay-'));
  try {
    const folder = path.join(tmp, p.name);
    fs.cpSync(path.join(WEB, 'plugins', p.name), folder, { recursive: true });
    const marked = path.join(folder, p.toolbar_button);
    fs.appendFileSync(marked, '\n<span id="overlay-probe"></span>\n');
    const { html, assets, generated } = build({ write: false, overlay: { [p.name]: folder } });
    assert.ok(html.includes('id="overlay-probe"'), 'the fragment is read from the overlay');
    assert.ok(!build({ write: false }).html.includes('overlay-probe'), 'and only with it');
    assert.equal(assets[`plugins/${p.name}/${p.toolbar_button}`],
                 createHash('sha256').update(fs.readFileSync(marked)).digest('hex').slice(0, 8), 'hashes are the overlay files\'');
    assert.ok(!generated['plugins.json'].includes(tmp), 'no local path reaches plugins.json');

    // a plugin web/plugins/ does not hold joins the page; its name must be its folder's
    const extra = path.join(tmp, 'overlay_probe');
    fs.mkdirSync(extra);
    fs.writeFileSync(path.join(extra, 'plugin.json'), JSON.stringify({ name: 'overlay_probe', scripts_after_app: ['probe.js'] }));
    fs.writeFileSync(path.join(extra, 'probe.js'), '// probe\n');
    const more = build({ write: false, overlay: { overlay_probe: extra } });
    assert.ok(more.plugins.some(q => q.name === 'overlay_probe'));
    assert.match(more.html, /<script src="plugins\/overlay_probe\/probe\.js\?v=[0-9a-f]{8}"><\/script>/);
    assert.throws(() => build({ write: false, overlay: { other_name: extra } }), /"name" is "overlay_probe"/);
    assert.throws(() => build({ overlay: { overlay_probe: extra } }), /never written/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
