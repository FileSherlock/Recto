# Add a tool to Recto

Create `web/plugins/my_tool/`. Keep its manifest, controls, styles,
scripts, workers and data together so removing the folder disables
the tool. The build discovers it automatically. Leave the template,
generated files, build script, core and other plugins untouched.

Keep the user's document in the browser. Never upload it or send
extracted content to a server. Use local scripts, workers and data.
The site's [content security policy](api-reference/api-reference.md#webindexhtml)
blocks inline scripts and handlers, `eval` and `new Function`. Attach
listeners in your script. Policy errors fail the smoke test.

## Choose where controls appear

| Manifest slot | Location and behaviour |
|---|---|
| `toolbar_button` | Left tool column. Users can reorder tools or move them to **More tools**. |
| `options_bar` | Contextual ribbon. `openSubtoolbar()` shows one at a time. |
| `ribbon_bar` | Persistent ribbon. A `.ribbon-bar` remains visible when contextual bars change. |
| `sidebar` | Right panel. The plugin supplies its own container and controls. |
| `settings` | Settings panel under the gear. Add `data-text-panel` for text display switches in the Text panel. |

On the toolbar button, set `data-tool-default="more"` for occasional
use. For a tool that applies only to some files, set
`data-tool-default="useful"`. Call `window.setToolUseful?.('toggle-my-tool')`
with the button’s element ID for each applicable document.
`document:opening` clears the list.

Set ribbon order in the plugin's CSS with `order`. Groups that do
not fit move into the ribbon's **More** menu.

## Add a contextual bar

Create these files inside `my_tool`. Match `name` to the folder and
list only files that exist. See [manifest slots and load order](api-reference/api-reference.md#pluginjson--the-plugin-manifest).
The example uses the existing bar styles. Add local CSS through
`styles` when needed.

**plugin.json**

```json
{
  "name": "my_tool",
  "order": 80,
  "toolbar_button": "toolbar_button.html",
  "options_bar": "options_bar.html",
  "scripts_after_app": ["my-tool.js"]
}
```

**toolbar_button.html**

```html
<button id="toggle-my-tool" class="icon-button" title="My Tool">
  <span class="material-symbols-outlined">tune</span>
</button>
```

**options_bar.html**

```html
<!-- options_bar.html -->
<div id="my-tool-bar" class="options-bar hidden">
  <div class="options-divider"></div>
  <div class="options-group">
    <div class="options-group-header">My Setting</div>
    <div class="options-group-controls">
      <input type="range" id="my-slider" min="0" max="100" value="50">
    </div>
  </div>
</div>
```

**my-tool.js**

```js
// my-tool.js  (a scripts_after_app entry)

(function wireMyTool() {
  const btn = document.getElementById('toggle-my-tool');
  const bar = document.getElementById('my-tool-bar');
  if (!btn || !bar) return;

  // Let the core manage this button without naming the plugin.
  window.registerSubtoolbar?.(btn);

  btn.addEventListener('click', () => {
    if (bar.classList.contains('hidden')) {
      window.openSubtoolbar?.(bar, btn);   // open my bar (closes the others)
    } else {
      window.openSubtoolbar?.(null, null); // back to no contextual bar
    }
  });
})();
```

Keep controls hidden initially and toggle `.hidden` so transitions
work. Never set `display: block` directly because that bypasses the
transitions. Register the button once so the core deactivates it
when another bar opens. Guard missing controls. Wrap classic scripts in a function
because all plugins share the same global scope.

Wire `scripts_after_app` controls immediately. They miss `ui:ready`
because events never replay. A `scripts_before_viewer` script must
wait for `ui:ready` before using app functions. Guard any earlier
access with `typeof`.

## If the tool takes page clicks

Replace the button registration and listener inside the function
with the following call. The core owns the listener, button state,
bar and cursor. Use `onChange` to close any other UI on release.

```js
window.registerTool?.('my-tool', {
  button: btn, bar, cursor: 'crosshair', onPage: true
});
```

`onPage` ends text editing and clears the selection. Only one tool
can be active. Never write `state.activeTool` directly. Switch through
`window.setActiveTool(id)` or pass `null` to release. Opening another
contextual bar or pressing Escape outside editable controls also releases it.
If you handle Escape yourself call `preventDefault()`. Listen for `tool:changed`
instead of tracking other tools.

## If you need a right panel

Replace `options_bar` with `"sidebar": "panel.html"` in the manifest.
Provide your own container after the viewer in `#main-content` and
style its width and hidden state in the plugin. Use a bottom sheet
on screens up to 768 px wide.

```html
<aside id="my-panel" class="hidden" data-side-panel>My Panel</aside>
```

Replace the toggle script with this one. Panels share the right side
by announcing their own ID and closing when another ID arrives.

```js
(function () {
  const panel = document.getElementById('my-panel');
  const btn = document.getElementById('toggle-my-tool');
  if (!panel || !btn) return;
  function show(on) {
    panel.classList.toggle('hidden', !on);
    btn.classList.toggle('active', on);
    if (on) PDFHooks.emit('sidepanel:shown', { id: panel.id });
  }
  btn.addEventListener('click', () => show(panel.classList.contains('hidden')));
  PDFHooks.on('sidepanel:shown', ({ id }) => {
    if (id !== panel.id) show(false);
  });
})();
```

Restore an open panel on startup only when no other `[data-side-panel]`
is visible. Otherwise load order overrides the user's choice.

## Connect the tool to a document

1. Subscribe to [PDFHooks events](api-reference/api-reference.md#pdfhooks-events).
   Cancel old work on `document:opening` because `page:rendered` can
   precede `document:loaded`. Add overlays on render, refresh them on
   `pages:refresh` and release resources on `viewer:clear`.
2. Use [Doc](api-reference/api-reference.md#doc--the-document-service)
   for pixels, raw text and bytes. Never call `Doc.open` or `Doc.close`
   from a plugin. Use [`openDocument(source, name, file)`](api-reference/api-reference.md#viewer-entry-points)
   so the viewer and other plugins switch documents too.
   Request page URLs on each use because the cache revokes old ones.
   Check `source` before assuming a PDF contains a scan. Convert
   `Doc.structuredText` coordinates from points to page pixels before
   drawing. Guard calls such as `Shaping.widths` with
   `typeof Shaping !== 'undefined'` so removing a plugin remains safe.
3. Put expensive loops in a worker to keep the viewer responsive.
   Transfer `[raster.samples.buffer]` to avoid a copy. Fetch local
   resources through [`assetURL`](api-reference/api-reference.md#windowrecto_assets-and-asseturl)
   to pick up the current build. Never set `?v=` by hand because the
   build hashes each asset. A worker has no page asset map.
   Pass absolute URLs for `importScripts` or module `import()`.

```js
// my-tool.js (page side)
const absolute = path => new URL(assetURL(path), document.baseURI).href;

const worker = new Worker(assetURL('plugins/my_tool/my-worker.js'));
worker.postMessage({ type: 'init', core: absolute('plugins/my_tool/my-core.js') });
```

## Testing a plugin

Run `node tools/serve.mjs` and reload. Check toolbar placement,
switching, Escape, page changes and a second document. Update
[the UI map](ui-map.md) with each control, fragment and handler.
Document the plugin's events with it.

```bash
node --test "tests/**/*.test.mjs"     # every suite, a few seconds, no browser
node tests/smoke/smoke.mjs            # the whole site in headless Chrome
```

Keep suites in `tests/plugins/my_tool/` and skip them if the manifest
is absent. Keep optional names out of baseline tests.

- Import DOM-free logic via `globalThis` and compare pixels and
  numbers exactly with `tests/golden/`. For viewer scripts stub
  globals and use `vm.runInThisContext`.
- In `page.test.mjs` check IDs and script order with
  `build({write:false})`. The shared index test rebuilds with each
  plugin absent and checks that no markup or asset refers to it.
  Verify the rest of the site also runs with the folder removed.
- Smoke tests fail on console, page or request errors and off-site
  requests. Add steps in `tests/plugins/my_tool/smoke.mjs`. Export
  `switches` for control IDs, `settle` to wait after opening, `exercise`
  to test controls or `quiesce` to stop work before the next file.
  The [shared test](../tests/smoke/smoke.mjs) lists the arguments.

The smoke test needs Chrome (`--chrome <exe>` or the `CHROME` variable) and `puppeteer-core`,
which is not a dependency of this repository: the script looks in `./node_modules` and
`../tol0/node_modules` and exits with code 2 when it finds neither. `--only <golden name>`
runs a single document.
