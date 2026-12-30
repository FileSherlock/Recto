---
home: true
heroImage: null
actions:
  - text: Get Started
    link: /architecture/architecture-overview.html
    type: primary
  - text: API Reference
    link: /api-reference/api-reference.html
    type: secondary
features:
  - title: Core + Plugins
    details: The core opens and displays documents. Add a plugin folder and rebuild to add a feature.
  - title: Real Typography
    details: HarfBuzz text shaping measures and places text with true font metrics, so what you add matches what was already there.
  - title: Runs in the Browser
    details: A static site. MuPDF and HarfBuzz run as WebAssembly, analysis runs in workers, and the document you open never leaves your machine.
footer: AGPL-3.0 Licensed | Copyright © 2026
---

# Recto Documentation

To run Recto locally, start `node tools/serve.mjs` at the repository
root and open <http://localhost:5000>. To check a change, run
`node --test "tests/**/*.test.mjs"`.

## Core concepts

1. **Build the page.** `tools/build.mjs` reads `plugin.json` from each
   folder under `web/plugins/`. It inserts the declared controls, styles
   and scripts into `web/index.html`. The development server does this
   on reload.
2. **Open a file.** `Doc.open()` parses it in a MuPDF worker and returns
   metadata. The viewer requests individual pages with `Doc.pageImageURL(n)`.
3. **Run a feature.** Plugins subscribe to events through `PDFHooks.on(...)`.
   For example, `webgl_mask` requests grayscale pixels with
   `Doc.pagePixels(n, { gray: true })`, finds black regions in its own
   worker and tints them on the GPU. The core runs no analysis.

To add or remove a feature, move its plugin folder into or out of
`web/plugins/` and rebuild. Keep its UI, data and handlers together.

## Navigation

- **[Architecture Overview](./architecture/architecture-overview.md)** — the high-level system design: the static layout, the document service, the data flow.
  - [Scale & Size Detection](./architecture/scale-and-size-detection.md) — how the pt→px scale and the body font size of a document are found.
  - [Unified Text Box](./architecture/unified-text-box.md) — the one data model and rendering pipeline behind every piece of text on a page.
- **[Artistic and Frame Text](./frontend/artistic-and-frame-text.md)** — Affinity's text tools and Character, Paragraph, Text Frame and Typography panels, setting by setting.
- **[Tool Expansion Guide](./tool-expansion-guide.md)** — how to write a plugin: `plugin.json`, the `PDFHooks` bus, the `Doc` service, `assetURL()`, workers, tests, removal.
- **[UI Map](./ui-map.md)** — every visible control: label → owning plugin → fragment → handler script.
- **[Frontend Implementation](./frontend/javascript-module-reference.md)** — the vanilla JS and WebGL rendering engine, module by module.
- **[API Reference](./api-reference/api-reference.md)** — the JavaScript APIs of the core and the baseline plugins.
- **[Setup & Deployment](./setup-and-deployment/setup-deployment.md)** — local development, static deployment, troubleshooting.
- **[Command Line](./cli/README.md)** — `recto-cli`: profile and pre-release audit of a PDF under node, JSON out, for scripts, CI and AI agents.
- **[Optional Plugins](./plugins/)** — plugins that ship separately from the baseline. Nothing above depends on anything in there.
