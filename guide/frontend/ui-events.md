# UI Events — `ui-events.js`

`web/core/ui-events.js` handles the zoom controls and thumbnail rendering. It loads after `pdf-viewer.js` and before `app.js`, which wires its functions to the toolbar.

## Zoom

### `updateZoomLevelText()`
Syncs the zoom input display (`#zoom-input`) with `state.currentZoom`.

### `updateCSSZoom()`
Set `--scale-factor` on the viewer and enable `zoom-in` above 100%.
Plugins that need to redraw can listen for `zoom:changed` with `{ zoom }`.

### `processZoomFromText(newZoom, mouseX?, mouseY?)`
Constrains the zoom to `[minZoom, maxZoom]`, updates `state.currentZoom`, and applies. When mouse coordinates are provided (Ctrl+Wheel), preserves the document position under the cursor by adjusting scroll offsets.

`app.js` feeds it from three places: the zoom buttons (`#zoom-in` / `#zoom-out`, a factor of 1.1 per click), the zoom input's `change` event, and Ctrl+Wheel over the viewer.

**Zoom is CSS-only** — nothing is re-rendered and no page raster is asked for again, because pages are `<img>` elements that scale via CSS and the SVG text layers have a fixed `viewBox`.

## Box Resizing & Dragging

> `ui-events.js` holds no box handlers. Boxes are SVG elements, and drag/resize is handled entirely by SVG-native event delegation in [`text_tool`'s `drag-resize.js`](text-tool.md). See [SVG Text Layer](embedded-text-viewer.md).

## Thumbnails

### `renderThumbnails()`
Builds the sidebar thumbnail strip (`#thumbnail-view`): one `.thumbnail-container` per page, holding a 180 px wide `<img>` of fixed height and a page number label. Clicking navigates to that page via `goToPage()`. The active page gets the `.active` class.

Leave images empty until they approach the visible strip.
An `IntersectionObserver` watches the strip with a 400 px margin.
It requests a 180 px thumbnail through `Doc.pageImageURL(n, { thumb: true })`.
The ratio `state.pageHeight / state.pageWidth` determines the reserved
height so the strip stays still while images load.

Replace the observer on each call. Discard late results if
`state.docHash` has changed.
