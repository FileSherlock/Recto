# Recto architecture

Recto serves static files from `web/`. The browser keeps the document
local. The core opens files, displays pages and reports metadata.
Plugins analyse the document and add controls or overlays.
Start with the component that owns the change.

| Task | Where to look |
|---|---|
| Assemble the page or update assets | `tools/build.mjs`, `web/core/index.template.html`, [build outputs](../api-reference/api-reference.md#build-outputs) |
| Open a document or request page data | `web/core/doc-service.js`, `pdf-worker.js`, `pdf-document.js`, [Doc API](../api-reference/api-reference.md#doc--the-document-service) |
| Navigate, zoom or handle input | `web/core/pdf-viewer.js`, `ui-events.js`, `app.js`, [viewer](../frontend/pdf-viewer.md) |
| Convert units or read viewer state | `web/core/geometry.js` (`GEO`), `state.js` (`state` and `els`) |
| Connect a feature | `web/core/hooks.js`, [event reference](../api-reference/api-reference.md#pdfhooks-events), [add a tool](../tool-expansion-guide.md) |
| Edit or measure text | `web/plugins/text_tool/`, [Text panel](../frontend/text-tool.md), [box model](unified-text-box.md) |
| Extract text spans or draw masks | `web/plugins/embedded_text_viewer/` and `web/plugins/webgl_mask/` |

## How the page loads

Run `node tools/serve.mjs` locally. It rebuilds on index requests.
For deployment run `node tools/build.mjs` and serve the generated
site. Never edit `web/index.html` by hand because the next build
overwrites it. Both use Node without a bundler or transpiler. Third-party
builds are pinned under `web/vendor/`. Check its README before
upgrading MuPDF 1.28.0 or HarfBuzz 14.4.0.

The build scans plugin manifests and inserts their fragments,
styles and classic scripts in order. The core loads first up to
the document service, then early plugins, the viewer and app, then
late plugins. The startup PDF waits for subscriptions. Use
[`assetURL`](../api-reference/api-reference.md#windowrecto_assets-and-asseturl)
for runtime loads. Content hashes keep cached scripts, modules and
their dependencies together.

## Follow a document through the viewer

1. `openDocument` emits `document:opening`. Plugins reset while the
   previous state is still available. `Doc.open` closes the old
   document. One worker hashes the bytes for `state.docHash` while
   the MuPDF module worker opens the PDF.
2. The viewer can show page 1 as soon as geometry and identity are
   ready. `state.numPages > 0` means a document is open. Wait for
   `document:loaded` for fonts and suggested size.
3. `goToPage` asks for that page's dimensions and raster. A visible
   page takes priority over queued analysis and thumbnails. A scan
   can keep its original samples. Other PDF pages render at 96 dpi.
   Work in that page's pixel space because sizes and orientations
   can change. Ask again for URLs because eviction revokes them.
4. `viewer:clear` releases overlays. `page:rendered` and
   `pages:refresh` let plugins rebuild them. The embedded text viewer
   keeps lean spans and loads full character positions on demand.
   The text tool shapes with HarfBuzz and draws SVG and rich text.
   The mask worker finds black regions and WebGL applies the tint.
5. Call `destroy()` on each MuPDF wrapper where you create it.
   Waiting for garbage collection can exhaust the worker's memory.
   Closing the PDF terminates the worker to release its WebAssembly
   heap. Reopening starts a new worker.

## Check time and memory

For a core measurement, park plugins and open the same file in
desktop Chromium. Compare `Doc.timings` at open and `Doc.heapMB()`
while requesting page rasters and structured text in order. Measure
plugin work separately. MuPDF limits its store to 256 MB.

On a 340-page, 66 MB scan, page 1 was ready to display about 200 ms
after `Doc.open()`. `document:loaded` followed about 350 ms after open. Fetching all rasters and text took 2.7 s.
The heap used about 22 MB plus the file at open and about 280 MB
plus the file while browsing. Rendering dense pages reached 190 ms.
These observations depend on the file and machine.

## Optional plugins

Keep optional names and APIs in [their own guides](../plugins/).
A plugin can subscribe to events and extend `UnifiedTextBox` with
its own type and fields. Guard calls across folders so removal
leaves no dependency. The viewer guards text reset and redraw calls
and the app guards Add Box. New integrations should use the bus.

Run `node --test "tests/**/*.test.mjs"` for recorded outputs and the
build with each plugin omitted. Run `node tests/smoke/smoke.mjs`
for browser behavior. See [test setup](../tool-expansion-guide.md#testing-a-plugin).
