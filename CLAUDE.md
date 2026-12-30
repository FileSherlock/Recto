# CLAUDE.md

Use this guide when working on Recto with Claude Code.

## What this is

Recto is a static PDF editor. Users can open PDFs and scanned images,
inspect embedded text, edit or add text and mask regions. The document
stays in the browser.

The site uses JavaScript, SVG and WebGL. MuPDF and HarfBuzz run as
WebAssembly. HarfBuzz supplies font metrics and shaping. A single script
assembles the site. It needs no bundler, package manager, server-side
application or Python runtime. Run the maintenance scripts in
`tools/dev/*.py` manually when their inputs change.

## Commands

```bash
node tools/serve.mjs [port]             # dev server → http://localhost:5000 (rebuilds index.html on every request for it)
node tools/serve.mjs --plugin <folder>  # the same, with a plugin folder from outside web/plugins/ in place of its copy there
node tools/build.mjs                    # the scan: web/plugins/*/plugin.json → web/index.html + web/generated/*  (a deploy runs this once)
node --test "tests/**/*.test.mjs"       # the test suite (node:test, zero dependencies)
node tests/plugins/<name>/<file>.test.mjs   # one plugin's suite on its own
node tests/smoke/smoke.mjs              # browser smoke test over every golden document (needs Chrome + ../tol0's puppeteer-core)
node tools/recto-cli.mjs audit <file.pdf> [--text]   # pre-release check of a PDF's redactions, JSON out (also: triage, profile, schema, help)
```

To deploy, run `node tools/build.mjs` and publish `web/` on a static
host. Serve `.wasm` as `application/wasm`. Git ignores the build outputs
`web/index.html` and `web/generated/`.

## Architecture: core + plugins, one manifest, one event bus

**The core in `web/core/` runs no analysis.** It opens the document,
reports typography and supplies page rasters on demand. Opening returns
only metadata, so even files with thousands of pages can open quickly.

Put each additional feature in a self-contained folder under `web/plugins/`.
Adding or removing the folder must leave no unresolved references. See
the [architecture overview](guide/architecture/architecture-overview.md)
and [plugin guide](guide/tool-expansion-guide.md).

- **`plugin.json` — what a plugin contributes.** Name (= folder name), `order`, `styles`, the five HTML slots
  (`toolbar_button` → the left tool column, `options_bar` / `ribbon_bar` → the ribbon, `sidebar` → a right panel,
  `settings` → a section of the Settings panel; fragment files next to the scripts), and `scripts_before_viewer` /
  `scripts_after_app`. `tools/build.mjs` scans the folders, inlines the fragments into `web/core/index.template.html`
  at its `@plugins:*` markers and emits the script tags in the fixed order. **Never edit `web/index.html`, the template
  or the build to add a plugin** — add a folder. The core arranges what it finds and names no plugin: the tool column
  is reordered and trimmed by the user (Customise tools, localStorage), ribbon groups that do not fit move under
  "More", the Settings button shows only while some plugin's section is in it (a section marked `data-text-panel`
  moves into text_tool's Text panel instead).
- **`PDFHooks` — the event bus** (`web/core/hooks.js`, loaded before everything else): the core emits lifecycle events
  (`ui:ready`, `document:opening`, `viewer:clear`, `page:rendered`, `pages:refresh`, `document:loaded`,
  `zoom:changed`); plugins subscribe with `PDFHooks.on(...)`. The core never calls a plugin function by name —
  two exceptions, both guarded: `pdf-viewer.js` resets and redraws text_tool's boxes when a document is shown or closed (`utbState.reset`, `clearAllSVGLayers`, `renderAllTextLayers`), and the Add Box tool in `app.js` places its box through text_tool's `handleManualAddBox`. Handlers
  may be async and a throwing handler can't break the core. Per-document plugin state is reset on
  `document:opening`: the new document's first page renders before its `document:loaded` arrives.
- **`Doc` — the document service** (`web/core/doc-service.js`), the only file that talks to `pdf-worker.js`, the module
  worker that owns MuPDF and the open PDF: `Doc.open`, `Doc.pageSize(n)` (the page's pixel space),
  `Doc.pageImageURL(n, { thumb })` (blob: URLs in an LRU — ask each time, never store one), `Doc.pagePixels(n, { gray })`,
  `Doc.structuredText(n, { options, imageRect, pageSize })` (raw MuPDF structured text in PyMuPDF's rawdict shape — a
  primitive, not analysis), `Doc.pageImageRect(n)`, `Doc.bytes()`, `Doc.close()` (terminates the worker: the only way a
  wasm heap gives memory back).
  `web/core/pdf-document.js` is the MuPDF side — an ES module with no DOM, imported by the worker and by the node tests.
- **`assetURL(path)`** (`web/core/hooks.js`): the build stamps every `<script>`/`<link>` with the file's content hash
  and writes the same hashes into `window.RECTO_ASSETS`; a script that fetches a sibling itself (a worker, a word list,
  a wasm) asks `assetURL('plugins/<name>/<file>')`. No version is ever bumped by hand. A URL handed to a Worker must be
  absolute (`new URL(assetURL(p), document.baseURI).href`).

Analysis is a second, plugin-owned pass: plugins listen for `document:loaded` (and `page:rendered`), take what they
need from `Doc`, do their work in their own code — a worker of their own when it is heavy — and draw their own
overlays. Prefer per-page work over whole-document passes so huge documents stay cheap.

### Baseline plugins

| Plugin | Role |
|---|---|
| `text_tool` | Edit/add text; `shaping.js` measures with HarfBuzz (`Shaping.widths`, `Shaping.fontMetrics`, `Shaping.faceMetrics`), `fonts.js` is the font catalogue (`FontCatalog`, from `generated/fonts.json`). Affinity's Artistic and Frame text: `story-core.js` (`StoryCore`, the rich-text model, no DOM), `story-render.js`, `story-edit.js`, the tools `frame-tool.js` / `artistic-tool.js`. Every text setting is in the Text panel (`studio.html`, `text-studio.js`), a side panel docked beside the page; a box that is not a story is formatted through `toolbar.js` (`utbPlainChar`) — see `guide/frontend/text-tool.md` and `guide/frontend/artistic-and-frame-text.md` |
| `embedded_text_viewer` | Inline overlay of the PDF's embedded text; `extract.js` turns `Doc.structuredText` into spans |
| `webgl_mask` | Black-region detection (`mask-core.js`, in the plugin's own worker) + GPU mask tinting |

Optional plugins are documented **only** in `guide/plugins/` — core code, baseline plugins and baseline docs must never
name an optional plugin (that's the contract; a mention elsewhere is a leak to fix). Optional plugins attach only
through the `PDFHooks` bus and guarded globals (`typeof fn === 'function'` call sites in `text_tool`); an optional
plugin may use a baseline plugin's global, guarded (`typeof Shaping !== 'undefined'`).

## Command line (`tools/recto-cli.mjs`)

Use the CLI to check a PDF before release. Check only your own documents
or ones the owner has authorized you to check. Report what a reader
might learn and how to fix the problem. **No output field may include
hidden text or candidate words.** The CLI tests enforce this on every
fixture.

| Command | Use it to |
|---|---|
| `profile` | Check how the PDF was made and what else it contains. |
| `triage` | Screen a file or folder for redaction risks. The check reads glyphs but leaves page text out of the result. |
| `audit` | Check each bar for covered text, measurable width and fit counts against word lists. Include document checks. |
| `schema` | Look up fields and stable finding codes. |

By default the CLI writes one JSON object to stdout. Exit codes are 0
for completion, 1 for an error, 2 for a usage error and 3 when a finding
reaches `--fail-on`. See the [CLI reference](guide/cli/README.md).

`tools/cli/*.mjs` runs in Node without the DOM. It walks pages with a
MuPDF device, reads glyph outlines with HarfBuzz and uses the `webgl_mask`
plugin's `MaskCore` to find bars on scans. Tests in `tests/cli/` build
redacted PDFs in memory.

## Goldens and exactness

Compare changes with [the recorded outputs](tests/golden/README.md).
These cover metadata, decoded pixels, spans, masks, font lists, metrics
and widths. A change is complete only when the relevant tests pass.
Require identical raster and mask pixels, span differences within 1e-6
and exact HarfBuzz results. Document any unavoidable difference, the
page and its cause in [Departures](tests/golden/README.md#departures).

Preserve the original scan samples. Rotate them upright with integer
arithmetic without resampling or cropping. Render pages without a scan
at 96 dpi. Plugins that read or redraw a page check their results against
those bytes.

Read [the vendor notes](web/vendor/README.md) before upgrading MuPDF
1.28.0 or harfbuzzjs 1.6.1 (HarfBuzz 14.4.0). The core reads two MuPDF
structures directly from the WebAssembly heap. The shaper supplies the
legacy `kern` table omitted from the minimal HarfBuzz build.

**Edit shared files in their source repository.** Check the plugin guide
under `guide/plugins/` to see which files or entire plugins come from
another repository. Sync the changes into Recto. To test a working copy
before syncing, use the development server with `--plugin`. This uses
the build's `overlay` option.

## Coordinate contract

Use `window.GEO` from `web/core/geometry.js`. The worker uses the same
constants in `web/core/pdf-document.js`.

- **Geometry** uses image pixels at 96 dpi for box coordinates, sizes
  and the SVG viewBox. Call `Doc.pageSize(n)` for the target page.
  `state.pageWidth` and `state.pageHeight` describe only the displayed
  page. A US Letter scan can be 816 × 1056 px and A4 can be 794 × 1123 px.
- **Typography** uses PDF points, 72 per inch. Convert `sizePt` to
  pixels once when rendering SVG. `GEO.docPxPerPt()` returns 96/72 on
  every PDF page. Use the named constants wherever you need a conversion
  or page size. Never derive 0.75, 133 or 816 again.

## Frontend conventions

- Script load order: `hooks.js` → `geometry.js` → `state.js` → `doc-service.js` → plugin `scripts_before_viewer` →
  `pdf-viewer.js` → `ui-events.js` → `app.js` → plugin `scripts_after_app`. Scripts in `scripts_before_viewer` can't
  call `app.js` globals (`openSubtoolbar`, `registerSubtoolbar`) at module scope — defer to a
  `PDFHooks.on('ui:ready', …)` handler.
- Plain classic scripts. Code that must also run under node (anything the suites hold to the goldens) is written without DOM
  access and publishes itself on `globalThis` (`EtvExtract`, `MaskCore`, `ShapingCore`); the tests import the very file
  the page loads.
- `state` and `els` (in `state.js`) hold **core-only** state and DOM refs. "A document is open" is `state.numPages > 0`.
  Plugin state lives in the plugin; plugins look up their own DOM with `document.getElementById(...)` using optional
  chaining (`?.`) so removal never throws.
- Toggle visibility only via the `.hidden` class (CSS transitions key on it), never `display:` directly.
- One tool in hand at a time, across all plugins: a tool registers with `window.registerTool(id, { button, bar, cursor,
  onPage, onChange })` and the core switches (`setActiveTool`, `state.activeTool`, never written elsewhere): the last
  one is put down with its bar and cursor, Escape puts it down, `tool:changed` says so. A toggle whose bar is no tool
  registers with `window.registerSubtoolbar(btn)` and opens/closes via `window.openSubtoolbar(bar, btn)` — one options
  bar visible at a time, and opening one puts the tool down. Right-panel plugins are fully self-owned: the
  plugin's `sidebar` fragment supplies its own container element, the plugin ships its own CSS and toggle wiring, and
  the core hosts no right panel — there is no core touchpoint. Side panels share the right side one at a time by a bus
  convention: a panel shown emits `sidepanel:shown` `{ id }` and every other `[data-side-panel]` hides itself.
- Every MuPDF wrapper (`Page`, `Pixmap`, `Image`, `StructuredText`) is `destroy()`ed where it is made; left to the
  garbage collector they hold hundreds of MB of wasm heap.
- `guide/ui-map.md` maps every visible control (label/tooltip → owning plugin → fragment → handler script). Update it
  in the same change whenever a control is added, moved, renamed, or removed.
