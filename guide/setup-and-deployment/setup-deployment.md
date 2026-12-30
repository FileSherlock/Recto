# Setup & Deployment

For local development, run `node tools/serve.mjs` and open
<http://localhost:5000>. For deployment, run `node tools/build.mjs`
and publish `web/`. All document processing runs in the browser.

## Contents

| Document | Description |
|----------|-------------|
| [Local Development](local-development.md) | The dev server, the build, the startup document, fonts, tests |
| [Production Deployment](production-deployment.md) | Build once, publish the `web/` folder on any static host; MIME types, caching, optional headers |
| [Troubleshooting](troubleshooting.md) | What to check when the page, a worker, or a document does not load |

## Prerequisites

- Use Node.js 22 or newer for the build, development server and Node tests.
  These use the standard library. The published site runs on a static host.
- Use a browser with module workers, WebAssembly, `OffscreenCanvas` and
  `crypto.subtle`. See [Browser support](troubleshooting.md#browser-support).

## The two scripts

| Script | What it does |
|--------|--------------|
| `node tools/serve.mjs [port]` | Development server on `http://localhost:5000` (or the given port). Serves `web/` with correct MIME types and rebuilds the page on every request for it. `--plugin <folder>` runs a plugin from outside `web/plugins/` in place of its copy there ([Local Development](local-development.md#a-plugin-developed-in-a-repository-of-its-own)). |
| `node tools/build.mjs` | The build: scans `web/plugins/*/plugin.json` and writes `web/index.html` and `web/generated/*.json`. A deploy runs it once; the dev server runs it for you. |

Nothing is transpiled or bundled. The build only assembles the page from the core template
and the plugins' HTML fragments, and stamps every local URL with a content hash.

## What the site is made of

Everything the site serves lives under `web/`:

| Path | Contents |
|------|----------|
| `web/index.html`, `web/generated/` | **Generated** by the build (gitignored) — never edited by hand |
| `web/core/` | The core: page template, viewer, hook bus, document service, the MuPDF worker |
| `web/plugins/<name>/` | One self-contained folder per plugin: `plugin.json`, HTML fragments, scripts, styles, data |
| `web/vendor/mupdf/` | MuPDF 1.28.0 as WebAssembly (AGPL-3.0) — opens and rasterizes documents |
| `web/vendor/harfbuzz/` | harfbuzzjs 1.6.1 (HarfBuzz 14.4.0, MIT) — text shaping and measurement |
| `web/assets/fonts/` | The font catalogue (`fonts.json`) and the face files |
| `web/assets/pdfs/` | The startup document |

See [the vendor notes](../../web/vendor/README.md) for versions, sources,
licences and upgrade checks. Recto serves the interface fonts and icons
from `web/core/fonts/`.
