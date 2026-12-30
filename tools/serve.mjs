#!/usr/bin/env node
// Serve web/ locally and rebuild index.html whenever the browser requests it.
//   node tools/serve.mjs [port]            Default http://localhost:5000
//   --no-isolate                           Omit COOP and COEP.
//   --plugin <folder>                      Test an external plugin. Repeatable.
//
// Use application/wasm for streaming compilation and no-cache to revalidate
// assets during development. Cross-origin isolation enables browser memory
// measurement. COEP uses credentialless.
//
// Mount overlays at plugins/<name>/ using the manifest name. Keep the
// generated page and assets in memory so web/ stays unchanged.
//
// The development routes /_dev/golden/, /_dev/samples/ and /_dev/lab/ expose
// tests/golden/, tests/samples/ and lab/ for browser checks. Exclude them
// from the published site.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { build, WEB } from './build.mjs';

const ROOT = path.resolve(WEB, '..');
const DEV_MOUNTS = {
  '/_dev/golden/': path.join(ROOT, 'tests', 'golden'),
  '/_dev/samples/': path.join(ROOT, 'tests', 'samples'),
  '/_dev/lab/': path.join(ROOT, 'lab'),
};

const args = process.argv.slice(2);
const isolate = !args.includes('--no-isolate');
const overlay = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--plugin') continue;
  if (!args[i + 1]) { console.error('--plugin needs a plugin folder'); process.exit(2); }
  const folder = path.resolve(args[++i]);
  // the plugin's own name (its plugin.json), so `--plugin .` or a checkout
  // folder named otherwise still stands in for web/plugins/<name>/
  let name = path.basename(folder);
  try { name = JSON.parse(fs.readFileSync(path.join(folder, 'plugin.json'), 'utf8')).name || name; }
  catch { /* no readable manifest: the build says so */ }
  overlay[name] = folder;
}
const overlaid = Object.keys(overlay).length > 0;
const MOUNTS = { ...DEV_MOUNTS, ...Object.fromEntries(Object.entries(overlay).map(([name, folder]) => [`/plugins/${name}/`, folder])) };
const port = Number(args.find((a, i) => /^\d+$/.test(a) && args[i - 1] !== '--plugin') ?? 5000);
// Snapshot the overlaid modules with the index. Rebuilding for every import
// could lose the URL the page just received if a source file changed meanwhile.
let generated = new Map(), previous = new Map(), lastHTML;
function page() {
  const built = build({ write: !overlaid, overlay });
  if (overlaid) {
    const next = new Map(Object.entries(built.generated));
    for (const [name, file] of Object.entries(built.modules.files)) next.set(name, fs.readFileSync(file));
    if (built.html !== lastHTML) previous = generated;
    generated = next;
    lastHTML = built.html;
  }
  return built;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.bin': 'application/octet-stream',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Cache-Control': 'no-cache',
    ...(isolate ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' } : {}),
    ...headers,
  });
  res.end(body);
}

const escapeHtml = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain' });

  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { return send(res, 400, 'Bad request', { 'Content-Type': 'text/plain' }); }
  // a NUL names no file — and fs throws on one at once, which would take the server down
  if (pathname.includes('\0')) return send(res, 400, 'Bad request', { 'Content-Type': 'text/plain' });
  if (pathname.endsWith('/')) pathname += 'index.html';

  let base = WEB, rel = pathname;
  for (const [prefix, dir] of Object.entries(MOUNTS))
    if (pathname.startsWith(prefix)) { base = dir; rel = pathname.slice(prefix.length - 1); }
  const file = path.join(base, path.normalize(rel));
  if (file !== base && !file.startsWith(base + path.sep))
    return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain' });

  // The scan: index.html and generated/* are rebuilt when the page is asked for.
  if (pathname === '/index.html') {
    try {
      return send(res, 200, req.method === 'HEAD' ? '' : page().html, { 'Content-Type': MIME['.html'] });
    } catch (e) {
      console.error('build failed: ' + e.message);
      return send(res, 500, `<!DOCTYPE html><meta charset="utf-8"><title>Build failed</title><pre>build failed: ${escapeHtml(e.message)}</pre>`,
                  { 'Content-Type': MIME['.html'] });
    }
  }
  // With an overlaid plugin nothing is written: generated/* come from the same build.
  if (overlaid && pathname.startsWith('/generated/')) {
    const name = pathname.slice('/generated/'.length);
    const body = generated.get(name) ?? previous.get(name);
    if (body === undefined) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    return send(res, 200, req.method === 'HEAD' ? '' : body, { 'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream' });
  }

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Last-Modified': st.mtime.toUTCString(),
    };
    const since = Date.parse(req.headers['if-modified-since'] || '');
    if (!Number.isNaN(since) && Math.floor(st.mtimeMs / 1000) * 1000 <= since)
      return send(res, 304, '', { 'Last-Modified': headers['Last-Modified'] });
    if (req.method === 'HEAD') return send(res, 200, '', headers);
    res.writeHead(200, {
      'Cache-Control': 'no-cache',
      ...(isolate ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' } : {}),
      ...headers,
    });
    fs.createReadStream(file).pipe(res);
  });
});

server.listen(port, '127.0.0.1', () => {
  const base = `http://localhost:${server.address().port}`;
  try {
    const { plugins } = page();
    console.log(`Recto (static) → ${base}   plugins: ${plugins.map(p => p.name).join(', ') || '(none)'}`);
    for (const [name, folder] of Object.entries(overlay)) console.log(`  ${name} from ${folder}`);
  } catch (e) {
    console.error(`Recto (static) → ${base}   build failed: ${e.message}`);
  }
});
