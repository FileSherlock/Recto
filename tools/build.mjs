#!/usr/bin/env node
// build.mjs — the scan step of the static site. Zero dependencies.
//
//   node tools/build.mjs          write web/index.html and web/generated/*
//
// A static host cannot list directories, so plugin discovery happens here, at
// build time: every folder under web/plugins/ that holds a
// plugin.json is a plugin. Its HTML fragments are inlined into
// web/core/index.template.html at the @plugins:* markers, its styles and
// scripts are emitted in the fixed load order, and every local URL gets the
// first 8 hex digits of the file's sha256 as its cache-buster. Dropping a
// folder in adds the plugin; deleting the folder removes every trace of it.
//
// tools/serve.mjs imports build() and runs it on each request for index.html,
// so in development the scan is always current. Nothing is transpiled or
// bundled.
//
// A plugin developed in a repository of its own is built from its folder
// there, in place of web/plugins/<name>/: build({ overlay: { name: folder } }),
// or `node tools/serve.mjs --plugin <folder>`. Its URLs stay plugins/<name>/…;
// whoever serves the page serves that folder there. Such a page is never
// written into web/.
//
// Outputs:
//   web/index.html                      GENERATED — never edited by hand
//   web/generated/plugins.json          the plugins found, in load order
//   web/generated/fonts.json            the font catalogue + which files exist
//   web/generated/default-document.json the startup document, or { "file": null }
//   web/generated/<plugin>-<hash>/      the modules of a plugin that import one another

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB = path.join(ROOT, 'web');

const SLOTS_ONE = ['toolbar_button', 'options_bar', 'ribbon_bar', 'sidebar', 'settings'];
const SLOTS_MANY = ['styles', 'scripts_before_viewer', 'scripts_after_app'];
const FALLBACK_FAMILY = 'Times New Roman';

// ── content hashes (cached by mtime + size: the dev server rebuilds often) ──

const hashCache = new Map();

function hash8(file) {
  const st = fs.statSync(file);
  const key = `${st.mtimeMs}:${st.size}`;
  const have = hashCache.get(file);
  if (have && have.key === key) return have.hash;
  const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8);
  hashCache.set(file, { key, hash });
  return hash;
}

const posix = p => p.split(path.sep).join('/');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// ── plugins ────────────────────────────────────────────────────────────────

// The folder each plugin's files are read from — web/plugins/<name>/, or an
// overlay's. Kept off the plugin object, which is written to plugins.json.
const folderOf = new WeakMap();

function readPlugins(absent = [], overlay = {}) {
  const dir = path.join(WEB, 'plugins');
  const folders = new Map();
  if (fs.existsSync(dir))
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory() && !entry.name.startsWith('.')) folders.set(entry.name, path.join(dir, entry.name));
  for (const [name, folder] of Object.entries(overlay)) {
    if (!fs.existsSync(path.join(folder, 'plugin.json'))) throw new Error(`overlay ${name}: no plugin.json in ${folder}`);
    folders.set(name, path.resolve(folder));
  }
  const plugins = [];
  for (const [name, folder] of folders) {
    if (absent.includes(name)) continue;
    const at = Object.hasOwn(overlay, name) ? folder : `plugins/${name}`;   // how errors name it
    const manifest = path.join(folder, 'plugin.json');
    if (!fs.existsSync(manifest)) continue;
    let p;
    try { p = JSON.parse(fs.readFileSync(manifest, 'utf8')); }
    catch (e) { throw new Error(`${at === folder ? manifest : posix(path.relative(ROOT, manifest))}: ${e.message}`); }
    if (p.name !== name)
      throw new Error(`${at}/plugin.json: "name" is ${JSON.stringify(p.name)}, the folder is "${name}"`);
    for (const slot of SLOTS_MANY) {
      p[slot] = p[slot] ?? [];
      if (!Array.isArray(p[slot])) throw new Error(`${at}/plugin.json: "${slot}" must be a list`);
    }
    for (const slot of SLOTS_ONE) p[slot] = p[slot] ?? null;
    for (const file of [...SLOTS_MANY.flatMap(s => p[s]), ...SLOTS_ONE.map(s => p[s]).filter(Boolean)])
      if (!fs.existsSync(path.join(folder, file)))
        throw new Error(`${at}/plugin.json names "${file}", which does not exist`);
    p.order = Number.isFinite(p.order) ? p.order : 1000;
    folderOf.set(p, folder);
    plugins.push(p);
  }
  return plugins.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

function fragment(plugin, file) {
  const text = fs.readFileSync(path.join(folderOf.get(plugin), file), 'utf8');
  if (/\{%|\{\{/.test(text))
    throw new Error(`plugins/${plugin.name}/${file} contains a template tag ({% … %} or {{ … }}) — fragments are plain HTML`);
  return text.replace(/\s+$/, '');
}

// ── generated data ─────────────────────────────────────────────────────────

function fontCatalogue() {
  const dir = path.join(WEB, 'assets', 'fonts');
  let catalogue = { families: [] };
  try { catalogue = JSON.parse(fs.readFileSync(path.join(dir, 'fonts.json'), 'utf8')); } catch { /* no catalogue: no fonts */ }
  const families = (catalogue.families || []).map(fam => {
    const files = fam.files || {};
    const present = {}, hashes = {};
    for (const [style, file] of Object.entries(files)) {
      present[style] = fs.existsSync(path.join(dir, file));
      if (present[style]) hashes[style] = hash8(path.join(dir, file));
    }
    return { family: fam.family, class: fam.class || '', note: fam.note || '',
             pdfNames: fam.pdfNames || [], files, present, hashes };
  });
  const usable = f => f && f.present.regular;
  const fallback = families.find(f => f.family === FALLBACK_FAMILY);
  const def = usable(fallback) ? fallback : families.find(usable);
  return { families, default: def ? def.family : FALLBACK_FAMILY, static: 'assets/fonts/' };
}

// The startup document: the PDF directly in web/assets/pdfs/ (alphabetically
// first when there are several; subfolders are ignored on purpose).
function defaultDocument() {
  const dir = path.join(WEB, 'assets', 'pdfs');
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.pdf')).map(e => e.name)
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  } catch { /* no folder: no startup document */ }
  if (!names.length) return { file: null };
  const full = path.join(dir, names[0]);
  return { file: `assets/pdfs/${names[0]}`, name: names[0], bytes: fs.statSync(full).size, v: hash8(full) };
}

// Every file of the core, of web/vendor/ and of each plugin → its hash, so a script that
// fetches a sibling itself (a worker, a word list, a glyph bundle) can ask
// assetURL() for a content-hashed URL instead of hand-bumping a version.
function assetMap(plugins) {
  const map = {};
  const roots = [['core', path.join(WEB, 'core')], ['vendor', path.join(WEB, 'vendor')],
                 ...plugins.map(p => [`plugins/${p.name}`, folderOf.get(p)])];
  for (const [prefix, root] of roots.filter(([, r]) => fs.existsSync(r)))
    for (const file of walk(root)) {
      const rel = `${prefix}/${posix(path.relative(root, file))}`;
      if (rel === 'core/index.template.html' || rel.endsWith('/plugin.json')) continue;
      map[rel] = hash8(file);
    }
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// ── modules ────────────────────────────────────────────────────────────────

// What a module imports ("./word-rows.mjs") carries no content hash, and a host may
// let browsers keep a file for a year. After an update a returning visitor would
// run a new module with an old one beside it, and nothing works. So the modules of a
// plugin, its .mjs files, the workers that import some and whatever these import, are served from a
// folder named by the content of them all: an import inside it finds only what
// belongs to it. The folder lies as deep as plugins/<name>/, so a path that leads
// out of the plugin (../../assets/fonts/…) leads to the same place. assetURL() knows.
const IMPORTS = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;
// (strings are matched to be kept: a pattern like 'web/*.js' opens no comment)
const uncommented = text => text.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => m[0] === '/' ? ' ' : m);
const importsOf = file => [...uncommented(fs.readFileSync(file, 'utf8')).matchAll(IMPORTS)].map(m => m[1] ?? m[2]).filter(to => to.startsWith('.'));
// What lies in a plugin's folder where it is developed, and no page asks for.
const ASIDE = /(^|\/)(node_modules|tests?|\.[^/]+)\/|\.test\.m?js$/;
const scriptsIn = (root, files = walk(root)) => files.map(f => [posix(path.relative(root, f)), f]).filter(([rel]) => /\.m?js$/.test(rel) && !ASIDE.test(rel));

// The scripts and modules the page may load, '<plugin>/<file>': those in the
// plugin.json files, and from there every one that a loaded one names, by an import
// or as the file a worker starts with (another plugin's too).
function loadedOf(plugins) {
  const all = new Map(plugins.flatMap(p => scriptsIn(folderOf.get(p)).map(([rel, file]) => [`${p.name}/${rel}`, file])));
  const loaded = new Set(plugins.flatMap(p => [...p.scripts_before_viewer, ...p.scripts_after_app].map(f => `${p.name}/${f}`)).filter(key => all.has(key)));
  const named = new Map([...all.keys()].map(key => [key, new RegExp(`(?<![\\w.-])${path.posix.basename(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`)]));
  // (a Set grows while it is gone through)
  for (const key of loaded) {
    const text = uncommented(fs.readFileSync(all.get(key), 'utf8'));
    for (const [other, name] of named) if (!loaded.has(other) && name.test(text)) loaded.add(other);
  }
  return loaded;
}

// → { urls: { 'plugins/<name>/…': 'generated/<name>-<hash>/…' }, files: { '<name>-<hash>/…': its source } }
function modulesOf(plugins) {
  const urls = {}, files = {};
  let loaded = null;
  for (const p of plugins) {
    const root = folderOf.get(p), walked = walk(root), all = new Map(walked.map(f => [posix(path.relative(root, f)), f]));
    const own = new Set(scriptsIn(root, walked).filter(([rel, file]) => rel.endsWith('.mjs') || importsOf(file).length).map(([rel]) => rel));
    // (a Set grows while it is gone through: what an imported file imports comes too)
    for (const rel of own) for (const to of importsOf(all.get(rel))) {
      const at = path.posix.join(path.posix.dirname(rel), to);
      if (all.has(at)) { own.add(at); continue; }
      // a tool that lies beside the plugin may import what it likes; what the page loads may not
      loaded ??= loadedOf(plugins);
      if (loaded.has(`${p.name}/${rel}`)) throw new Error(`plugins/${p.name}/${rel} imports ${to}, which is not in the plugin`);
      own.delete(rel);
      break;
    }
    if (!own.size) continue;
    const sorted = [...own].sort().map(rel => [rel, all.get(rel)]);
    const hash = createHash('sha256').update(sorted.map(([rel, file]) => `${rel} ${hash8(file)}\n`).join('')).digest('hex').slice(0, 8);
    for (const [rel, file] of sorted) {
      urls[`plugins/${p.name}/${rel}`] = `generated/${p.name}-${hash}/${rel}`;
      files[`${p.name}-${hash}/${rel}`] = file;
    }
  }
  return { urls, files };
}

// ── index.html ─────────────────────────────────────────────────────────────

const isLocal = url => !/^([a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(url);

// The policy for a page whose inline scripts are `inline` (their exact text).
export function contentSecurityPolicy(inline = []) {
  const hashes = inline.map(text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`);
  return [
    "default-src 'self'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(' '),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' blob: data:",
    "connect-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join('; ');
}

function render(template, plugins, assets, modules) {
  const url = rel => `${rel}?v=${assets[rel] ?? hash8(path.join(WEB, rel))}`;
  const lines = (p, slot, make) => p[slot].map(f => make(url(`plugins/${p.name}/${f}`)));
  const blocks = {
    styles: plugins.flatMap(p => lines(p, 'styles', u => `<link rel="stylesheet" href="${u}">`)),
    toolbar_buttons: plugins.filter(p => p.toolbar_button).map(p => fragment(p, p.toolbar_button)),
    // Per plugin: its persistent ribbon bar, then its options bar.
    bars: plugins.flatMap(p => [p.ribbon_bar, p.options_bar].filter(Boolean).map(f => fragment(p, f))),
    sidebars: plugins.filter(p => p.sidebar).map(p => fragment(p, p.sidebar)),
    // A section of the Settings panel per plugin that has one.
    settings: plugins.filter(p => p.settings).map(p => fragment(p, p.settings)),
    scripts_before_viewer: plugins.flatMap(p => lines(p, 'scripts_before_viewer', u => `<script src="${u}"></script>`)),
    scripts_after_app: plugins.flatMap(p => lines(p, 'scripts_after_app', u => `<script src="${u}"></script>`)),
  };

  const seen = new Set();
  let html = template.replace(/^([ \t]*)<!-- @plugins:(\w+) -->[ \t]*\n/gm, (_, indent, slot) => {
    if (!(slot in blocks)) throw new Error(`index.template.html: unknown marker @plugins:${slot}`);
    seen.add(slot);
    return blocks[slot].map(b => indent + b + '\n').join('');
  });
  for (const slot of Object.keys(blocks))
    if (!seen.has(slot)) throw new Error(`index.template.html: marker @plugins:${slot} is missing`);

  // The asset map and where modules are, for assetURL() in core/hooks.js — inserted by a function, so
  // a `$` in a file name stays a `$`, and with `<` escaped, so no file name can
  // end the script element.
  if (!html.includes('<!-- @assets -->')) throw new Error('index.template.html: marker @assets is missing');
  const inline = value => JSON.stringify(value).replace(/</g, '\\u003c');
  const assetScript = `window.RECTO_ASSETS = ${inline(assets)}; window.RECTO_MODULES = ${inline(modules)};`;
  html = html.replace('<!-- @assets -->', () => `<script>${assetScript}</script>`);

  // The page's content security policy, at the @csp marker (first in <head>):
  // the page runs the site's own files and nothing else — no outside script, no
  // inline script but the asset map above (allowed by its hash), no plugin, no
  // form that sends anywhere. WebAssembly (MuPDF, HarfBuzz) needs
  // 'wasm-unsafe-eval'; styles may be inline (fragments and SVG carry style
  // attributes); Google Fonts serves the icon and UI fonts; blob: is what page
  // rasters, the hashing worker and a fetch of a page image use.
  if (!html.includes('<!-- @csp -->')) throw new Error('index.template.html: marker @csp is missing');
  html = html.replace('<!-- @csp -->', () =>
    `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy([assetScript])}">`);

  // Content-hash every remaining local src/href (the template's own core files).
  html = html.replace(/\b(src|href)="([^"?#]+)"/g, (m, attr, value) => {
    if (!isLocal(value)) return m;
    const file = path.join(WEB, value);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? `${attr}="${url(posix(value))}"` : m;
  });

  return '<!-- GENERATED by tools/build.mjs from web/core/index.template.html and web/plugins/*/plugin.json — do not edit. -->\n' + html;
}

// ── entry points ───────────────────────────────────────────────────────────

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { /* new file */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const json = obj => JSON.stringify(obj, null, 1) + '\n';

// `absent` names plugin folders to treat as not there — how the tests drag a
// plugin out without moving files that other test files are reading.
// `overlay` maps a plugin name to a folder outside web/plugins/ to build it
// from (see the header); such a build is never written.
export function build({ write = true, absent = [], overlay = {} } = {}) {
  if (write && Object.keys(overlay).length)
    throw new Error('a page with an overlaid plugin is never written into web/ — it names files web/plugins/ does not hold');
  const plugins = readPlugins(absent, overlay);
  const assets = assetMap(plugins), modules = modulesOf(plugins);
  const template = fs.readFileSync(path.join(WEB, 'core', 'index.template.html'), 'utf8');
  const html = render(template, plugins, assets, modules.urls);
  const generated = {
    'plugins.json': json(plugins.map(p => ({ ...p, base: `plugins/${p.name}/` }))),
    'fonts.json': json(fontCatalogue()),
    'default-document.json': json(defaultDocument()),
  };
  if (write) {
    for (const [name, text] of Object.entries(generated))
      writeIfChanged(path.join(WEB, 'generated', name), text);
    for (const [name, file] of Object.entries(modules.files))
      writeIfChanged(path.join(WEB, 'generated', name), fs.readFileSync(file, 'utf8'));
    // Publish the new addresses only once every module is in place.
    writeIfChanged(path.join(WEB, 'index.html'), html);
    // the folders of earlier versions go
    const current = new Set(Object.keys(modules.files).map(name => name.split('/')[0]));
    for (const entry of fs.readdirSync(path.join(WEB, 'generated'), { withFileTypes: true }))
      if (entry.isDirectory() && /-[0-9a-f]{8}$/.test(entry.name) && !current.has(entry.name)) fs.rmSync(path.join(WEB, 'generated', entry.name), { recursive: true, force: true });
  }
  return { html, plugins, assets, generated, modules };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { plugins } = build();
    console.log(`web/index.html — ${plugins.length} plugin${plugins.length === 1 ? '' : 's'}: ${plugins.map(p => p.name).join(', ') || '(none)'}`);
  } catch (e) {
    console.error('build failed: ' + e.message);
    process.exit(1);
  }
}
