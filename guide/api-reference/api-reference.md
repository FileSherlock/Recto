# Browser API reference

Use [Doc](#doc--the-document-service) for page data, the
[viewer](#viewer-entry-points) to open or turn pages and
[PDFHooks](#pdfhooks-events) to respond to changes.
Keep the document in the browser. Never upload its bytes, page
images or extracted text. Load scripts and data from the site.
The [manifest](#pluginjson--the-plugin-manifest) registers a plugin.
Use [`assetURL`](#windowrecto_assets-and-asseturl) for its own files.

Baseline plugins expose [Shaping](#shaping--text-measurement-text_tool),
[StoryCore](#storycore--artistic-and-frame-text-text_tool),
[FontCatalog](#fontcatalog--the-font-catalogue-text_tool),
[EtvExtract](#etvextract--embedded-text-spans-embedded_text_viewer)
and [MaskCore](#maskcore--page-masks-webgl_mask). Guard each call
because the plugin may be absent. Other APIs belong in the
[plugin's guide](../plugins/).

## `Doc` — the document service

Only `window.Doc` (`web/core/doc-service.js`) talks to the MuPDF
worker. It owns one open document. Methods returning data are async.
The viewer alone calls `Doc.open` and `Doc.close`. Plugins use
[`openDocument`](#viewer-entry-points) so all listeners get the change.

### `Doc.open(source, name, { early })`

Pass a `File`, `Blob` or `ArrayBuffer`. The supplied name or file name
determines the type by extension, then the blob's MIME type, then PDF.
Opening closes the previous document. A superseded open rejects and
late replies are discarded. PDFs with no pages or requiring a password
after the empty password fail. An unreadable page fails individually.

The promise returns `Doc.info`. For PDFs, `early(info)` runs once
when geometry and identity are available, before `pdfFonts` and
`suggestedSize`. Page requests can start then. Callback exceptions
are logged and opening continues.

| Field | Meaning |
|---|---|
| `sha256` | File digest computed in another worker. Use `state.docHash` as the document cache key. |
| `numPages`, `pageWidth`, `pageHeight` | Page count and page 1 pixel dimensions. Later pages can differ. |
| `pxPerPt` | PDF 96/72, image width/612 (assumed 8.5 inches wide). |
| `pdfFonts` | PDF `BaseFont` names by decreasing page count, ties in first-seen order. |
| `suggestedScale` | First scan on pages 1–3. Divide its pixel width by its placed width in points and express the ratio as a percentage. Default 133. |
| `suggestedSize` | Most frequent half-point size on the first 25 pages, preferring spans of 20+ characters. Default 12 pt. |
| `pageImageType` | PNG for PDFs and TIFF, original MIME type for other images. |

`Doc.timings` records `readMs`, `initMs`, `parseMs`, `geometryMs`,
`readyMs`, `typographyMs` and `totalMs`. Images report only `totalMs`.

### Page data

Use integer page numbers from 1 through `numPages`. Page requests
reject if no document is open. `pageSize` and `pageImageURL` also
reject invalid numbers. The worker handles one
request at a time. Visible pages take priority over typography, then
text, pixels and placements, then thumbnails. Equal priorities keep
arrival order.

| Call | Result |
|---|---|
| `Doc.pageSize(n)` | Cached `{width,height}` in page pixels. Use for all overlays, including the SVG `viewBox`. |
| `Doc.pageImageURL(n, {thumb:false})` | Blob URL for the full raster. Set `thumb:true` for a 180 px wide thumbnail. Ask on each use because eviction (24 pages or 600 thumbnails) and close revoke URLs. |
| `Doc.pagePixels(n, {gray:false})` | `{width,height,components,alpha:false,samples,source,rect}`. Caller owns the transferable `Uint8Array`, top row first, three RGB bytes per pixel or one gray byte with `gray:true`. |
| `Doc.pageImageRect(n)` | Embedded scan placement `[x0,y0,x1,y1]` in PDF points, or `null` for a render. Same as pixel result's `rect`. |

For `source: 'embedded'` the single axis-aligned scan covers nearly the
whole page and uses neither JPEG nor JPEG 2000. Its original samples
are turned or mirrored upright without resampling or cropping.
The pixel space follows the scan's placement. Other pages, including
layered or skewed scans, use `source: 'render'` at 96 dpi. Transparency
is composited over white.

PNG, JPEG, BMP and WebP files supply their own one-page raster.
MuPDF converts only the first TIFF image to PNG. Images have no
`early` call, an empty font list, default suggestions, `null` pixels
and placement, and empty text blocks. Decode `pageImageURL(1)` for
samples. `Doc.bytes()` still returns the original file.

### `Doc.structuredText(n, { options, imageRect, pageSize })` → `Promise<object>`

MuPDF returns positions in points from the top left, with y increasing
downwards. Map them to the displayed page before drawing an overlay.
`options` defaults to `'preserve-whitespace'`.
Set either boolean to `true` to include the corresponding page data
in the same request. Annotations are excluded.

```js
{ rect: [x0, y0, x1, y1], width, height,          // the page, in PDF points
  blocks: [
    { number, type: 0, bbox,                      // a text block
      lines: [{ wmode, dir: [x, y], bbox,
        spans: [{ size, flags, bidi, char_flags, font, color, alpha,
                  ascender, descender, origin, bbox,
                  chars: [{ c, origin, bbox, synthetic }] }] }] },
    { number, type: 1, bbox }                     // an image block: its bbox only
  ],
  imageRect, pageSize }                           // only when asked for
```

`font` drops the subset prefix. `flags` uses bits 1 superscript,
2 italic, 4 serif, 8 monospaced and 16 bold. `color` is `0xRRGGBB`,
`alpha` is 0–255. `ascender` and `descender` come from MuPDF's font
structure in WebAssembly memory.

### `Doc.bytes()`, `Doc.heapMB()`, `Doc.close()`

`bytes()` returns an `ArrayBuffer` or rejects without a document.
`heapMB()` returns a number or `null` without a worker. `close()`
rejects pending worker requests with `closed: true`, revokes URLs
and terminates the worker to release its heap. A worker failure rejects pending and subsequent
requests with `document worker: <reason>` until the next open.

## Viewer entry points

| Function | Effect |
|---|---|
| `openDocument(source, name, file)` | Emits `document:opening`, calls `Doc.open`, shows the early or final result, awaits announcement and returns final metadata. Pass `null` for the startup file argument. |
| `showDocument(info)` | Sets page count, dimensions and digest, resets navigation, opens page 1 and requests thumbnails. |
| `announceDocument(info, file)` | Awaits `document:loaded` after typography is available. |
| `goToPage(pageNum)` | Loads the URL, clears the viewer, inserts `#pageContainer<n>` with `#page<n>` and emits render and refresh events. A later page or document wins. |
| `renderThumbnails()` | Rebuilds the strip and loads thumbnails as they come into view. |

## `PDFHooks` events

`PDFHooks.on(name, handler)` returns an unsubscribe function.
`PDFHooks.off(name, handler)` removes the handler.
`await PDFHooks.emit(name, payload)` runs handlers in registration
order and returns their results. It logs exceptions and continues.
Events do not replay. Document plugin events as `topic:action`.

| Event | Payload fields | When to use it |
|---|---|---|
| `ui:ready` | — | Wire early scripts after toolbar setup. Late scripts already missed it. |
| `document:opening` | `file, name, isDefault` | Reset state while the old document is current. |
| `viewer:clear` | — | Release per-page resources. |
| `page:rendered` | `pageContainer, pageNum` | Add overlays after DOM insertion, possibly before document load completes. |
| `pages:refresh` | — | Refresh overlays after rendering. |
| `document:loaded` | `file, isDefault, pdfFonts, sizePt` | Use final metadata. Startup sends `file:null, isDefault:true`. |
| `tool:changed` | `tool, previous, onPage` | `null` releases the tool. `onPage` reserves page presses and ends text editing and selection. |
| `zoom:changed` | `zoom` | Update after applying CSS zoom. |
| `typography:detected` | `fontFamily, sizePt, source` | Use the measured face and size for new boxes. |
| `producer:learned` | `page` | Repeat measurements with the page's inferred layout. |
| `text:read` | `source, pages` | Process boxes after reading or replaying stored text. |
| `document:source` | `source, writer, why` | Inspect the layout source or `null` and a reason. |
| `redactions:connected` | — | Use text lines linked to redaction boxes. |
| `sidepanel:shown` | `id` | Hide other panels. |

The core awaits readiness, opening and loading. It proceeds immediately
after emitting clear, render, refresh and zoom events.

## `plugin.json` — the plugin manifest

Add a plugin in its own folder. Do not edit `web/index.html`,
`web/core/index.template.html` or `tools/build.mjs` to install it.
The build discovers the manifest on the next run.

Use paths relative to `web/plugins/<name>/`. The build skips hidden
folders and folders without manifests. `name` must match the folder.
A finite `order` sets placement in every slot, default 1000, ties
by name. Lists default to `[]` and single files to `null`.

| Slot | Contribution |
|---|---|
| `styles` | List of stylesheets. |
| `toolbar_button` | Button in the customizable left column. |
| `ribbon_bar`, `options_bar` | Persistent ribbon first, then a contextual bar shared with other tools. |
| `sidebar` | Right panel including its container. |
| `settings` | Settings section. `data-text-panel` moves it to the Text panel. |
| `scripts_before_viewer`, `scripts_after_app` | Ordered lists of classic scripts. |

Invalid JSON, wrong names or list types, missing files and template
tags in literal fragments fail the build. Keep the template's required
`@plugins:*`, `@assets` and `@csp` markers. Unknown plugin markers fail.

## Build outputs

Run `node tools/build.mjs`. Edit the inputs because `tools/serve.mjs`
regenerates these files on index requests.

### `web/index.html`

Scripts load in this order — hooks, geometry, state, document service,
early plugins, viewer, UI events, app, late plugins. Early plugins must
defer app calls until `ui:ready`. Local script and style URLs carry
the first eight SHA-256 hex digits as `?v=`.

Keep documents in the browser. The content security policy limits
scripts, fonts, workers and fetches to the same origin. Workers can
also use `blob:` URLs and fetches can use `blob:` or `data:` URLs.
It allows WebAssembly, inline styles and the hashed asset map.
It blocks other inline scripts, inline handlers, `eval`, `new Function`,
objects and form submissions. Check the console for violations.

### `web/generated/plugins.json`

Manifests in load order with defaults and `base: 'plugins/<name>/'`.

### `web/generated/fonts.json`

| Field | Description |
|-------|-------------|
| `families[].family` | The family name — also the CSS `font-family` the page draws it with |
| `families[].class`, `note` | Catalogue metadata (`"mupdf"` marks MuPDF's own faces); `note` is the menu tooltip |
| `families[].pdfNames` | PDF `BaseFont` names that mean this family |
| `families[].files` | Style → file name; styles are `regular`, `bold`, `italic`, `bolditalic`, and a family lists only the ones it has |
| `families[].present` | Style → does the file exist |
| `families[].hashes` | Style → content hash of a present file, the `?v=` of its URL |
| `default` | `Times New Roman` when its regular file is present, else the first family whose regular file is |
| `static` | URL prefix of the face files, relative to the site root |

### `web/generated/default-document.json`

The first PDF alphabetically directly under `web/assets/pdfs/`
supplies `{file,name,bytes,v}`. With no PDF the result is `{file:null}`.
After `ui:ready` and `DOMContentLoaded` the app fetches `file?v=<v>`.

## `window.RECTO_ASSETS` and `assetURL()`

Use `assetURL(path)` for every script-initiated load to avoid stale
files. `RECTO_ASSETS` maps site-relative files under core, vendor and
installed plugins to eight-digit hashes, except templates and
manifests. Test membership before requesting optional files. Unknown
paths pass through. Font hashes live in the catalogue.

Pass absolute addresses to workers with
`new URL(assetURL(path), document.baseURI).href` because worker
imports resolve against the worker. `RECTO_MODULES` maps module
paths into `generated/<plugin>-<hash>/`. The shared hash keeps
relative imports in sync. Imports outside the plugin in the build's
dependency graph fail the build.

## `Shaping` — text measurement (`text_tool`)

HarfBuzz loads on demand. All three calls are async and reuse face
files. See [measurement](../frontend/width-calculator.md).

### `Shaping.widths(request)`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `strings` | array | `[]` | Strings to measure |
| `family` | string | — | Catalogue family name. Resolved with fallbacks: the asked style, then the family's plainer styles, then `Times New Roman` |
| `bold`, `italic` | bool | `false` | The style asked for |
| `font` | string | — | Legacy form, read only when `family` is absent: a catalogue file name such as `'times.ttf'` (the `.ttf` may be omitted). Unknown → the catalogue's default family |
| `size` | number | `12` | Font size in **points** |
| `scale` | number | `133` | px-per-pt as a percentage — pass `GEO.docScale()` |
| `kerning` | bool | `true` | Apply pair kerning |
| `ligatures` | bool | `true` | `false` turns `liga` and `clig` off: the plain advances a producer that set no ligatures laid on the page |
| `force_uppercase` | bool | `false` | Measure the uppercased string |
| `space_width` | number \| `null` | `null` | Substitute this advance (image px) for every space glyph |
| `chars` | bool | `true` | `false`: widths alone, without where each letter stands |
| `report` | bool | `false` | List characters without glyphs in each result's `missing` array and return `face: {file,family,style,substitute}`. With either setting these characters measure as the face's `.notdef` glyph. |

With kerning enabled, `Shaping` uses the font’s legacy `kern` table
only for scripts without GPOS kerning. This avoids counting a pair twice.

`results` gives `text` and `width` per input. `chars` is omitted for
empty text or `chars:false`. Width in pixels before space overrides is
`sum(advances) / upem × size × scale / 100`. Each glyph has `{c,x}`,
the first character in its cluster and the pen before it. Empty text
has width 0. Missing or unreadable faces return width 0 and `error`.

With `mode:'justified'`, supply one string and `block_w` in pixels.
The result is `{space_width}`. The field is `null` for no space, a
nonpositive `block_w` or a missing face. A negative calculated space
width becomes zero.

### `Shaping.fontMetrics({ family, bold, italic, size_px })`

Use the default family and regular style if omitted. Style flags
also accept `1` and `'1'`. Size defaults to 16 px. A missing face or
size outside `0 < size_px ≤ 512` returns null. The cached result has
`family, bold, italic, file, sizePx, upem, space, adv, kern, missing`.
Advances cover printable ASCII, common punctuation and accented Latin
without ligatures or contextual substitutions. `kern` lists nonzero
pairs and `missing` lists absent characters.

### `Shaping.faceMetrics({ family, bold, italic })`

Divide font units by `upem` for em values. Results are cached per file.

| Field | From |
|---|---|
| `upem` | `head` |
| `ascender`, `descender`, `lineGap` | HarfBuzz's horizontal extents (OS/2 typographic values when the face sets USE_TYPO_METRICS, else `hhea`) |
| `hheaAscender`, `hheaDescender`, `hheaLineGap` | `hhea` itself (the ideal leading) |
| `postUnderlinePosition`, `postUnderlineThickness` | `post` |
| `os2StrikeoutPosition`, `os2StrikeoutSize`, `typoAscender`, `typoDescender`, `typoLineGap`, `winAscent`, `winDescent`, `os2XHeight`, `os2CapHeight` | `OS/2` (the last two from version 2 on) |
| `topH`, `topX`, `topL`, `bottomQ` | the outlines of H, x, l (tops) and q (bottom) |
| `capHeight`, `xHeight`, `underlinePos/Size`, `strikePos/Size`, `superSize/Offset`, `subSize/Offset` | HarfBuzz's metrics with its fallbacks |
| `space` | the space's advance |
| `features` | every GSUB and GPOS feature tag, sorted |

A field is `null` where the face has no such table. Resolves to `null` when no file is
installed for the family.

## `StoryCore` — Artistic and Frame text (`text_tool`)

`web/plugins/text_tool/story-core.js`, no DOM. A story is
`{ paragraphs: [{ attrs, runs: [{ text, attrs }] }] }`; attributes are overrides of
`CHAR_DEFAULTS` / `PARA_DEFAULTS` (`FRAME_DEFAULTS` for `box.frame`), positions are
`{ p, o }` (paragraph, UTF-16 offset), a range `{ start, end }` (`null` = the whole story).

| Call | Returns |
|---|---|
| `fromText(text, charAttrs, paraAttrs)`, `toText(story)` | a story from plain text (a line feed = a new paragraph) and back |
| `applyChar(story, range, patch)`, `mapChar(story, range, fn)`, `applyPara(story, range, patch)` | a new story |
| `insertText(story, pos, text, attrs)`, `deleteRange(story, range)`, `replaceRange(story, range, text, attrs)` | `{ story, pos }` |
| `charSummary(story, range)`, `paraSummary(story, range)` | `{ attrs, mixed: [keys] }` |
| `togglePatch(summary,key)`, `stepSize(attrs,by)` | Turn bold, italic, underline or strike on unless all selected text has it. Step each run by points, minimum 1 pt. |
| `changeCase(story,range,mode)`, `slice(story,range)`, `listMarkers(story)` | New story (upper, lower, title or sentence), text, paragraph markers. |
| `scaledMetrics(faceMetrics, sizePx)`, `leadingPx(pa, a, m, pxPerPt)`, `firstBaselinePx(frame, a, m, leading, pxPerPt)`, `capsPlan(caps, features)` | Affinity's numbers for a face at a size |
| `lineWords(chars)`, `lineTabGaps(words)`, `lineTabs(chars)` | For `{c,x,w}` characters, return words `{text,i,j,x,end,gap}`, a set of post-tab word indices, or tab destinations `{x,i}`. |
| `lineSpace(pieces,laid)`, `wordSpacingFor(space,own,n)` | Use `laid(chars) → {x,own}` to estimate `{space,n}` without tabs and convert to a percentage. See [space width](../frontend/text-tool.md#space-width-nudge). |
| `runCSS(a, pa, m, ctx)`, `paraCSS(pa, lead, prev, ctx, opts)`, `featureSettings(a, features)` | the CSS the renderer sets |

## `FontCatalog` — the font catalogue (`text_tool`)

| Member | Returns | Description |
|--------|---------|-------------|
| `ready` | `Promise` | Resolves once the catalogue is loaded, the rules injected and the menu filled |
| `default` | string | The default family |
| `families()` | array | The `families` of `generated/fonts.json` |
| `has(family)` | bool | Is this family in the catalogue |
| `familyForPdfName(name)` | string \| `null` | A PDF font name → catalogue family: subset prefix, spaces, commas and hyphens are ignored, the longest matching alias wins (`'ABCDEF+TimesNewRomanPS-BoldMT'` → `'Times New Roman'`) |
| `select(family, sizePt, source)` | bool | Sets the toolbar's font and size — the default for the next added box. `source` ranks the claim per document: `'detected'` outranks `'declared'` and `'layer'`; a call without `source` is the user's own choice and always wins. `false` when a stronger claim already holds |
| `metrics(family, bold, italic, sizePx)` | `Promise<object \| null>` | `Shaping.fontMetrics(...)`, cached per face and size; `null` on failure |
| `fileUrl(family, bold, italic)` | string \| `null` | The content-hashed URL of the installed file of **exactly** that style — what a renderer that rasterizes glyphs itself loads. `null` when that style is not installed; nothing is synthesized |

## `EtvExtract` — embedded text spans (`embedded_text_viewer`)

```js
const raw = await Doc.structuredText(n, { imageRect: true, pageSize: true });
const spans = EtvExtract.extractSpans(raw, n, raw.imageRect || raw.rect, raw.pageSize);
```

`extractSpans(raw,pageNum,imgRect,size)` maps PDF points to page
pixels. `PAGE_W` and `PAGE_H` default to 816 × 1056. `leanSpan` keeps
`LEAN_FIELDS` (`page`, `text`, `x`, `y`, `w`, `h`, `sizePt`, `font`). Geometry has
two decimals. `spanSizePt` divides bounding height by ascender minus
descender to avoid horizontal scaling, falling back to raw size.
`sizePt` has four decimals. `pyRound(x,n)` rounds binary ties to even.

Full spans add pixel `fontSize`, style `flags`, `lineId` (tops within
3 px), `_blockLineId`, `blockId`, `isBlockEnd` and `blockW` (to the
next span or widest block edge). `chars` holds character `c`, relative
`x` and advance `w`.

`embedded_text_viewer` also exposes `window.etvSpanCache`, a read-only view of the lean
spans of the whole document for plugins that scan text: `complete()`, `anyText()`,
`hasPage(p)`, `isHydrated(p)`, `spansFor(p)` (an array of lean spans, or `null`). See
[SVG Text Layer](../frontend/embedded-text-viewer.md#embedded-text-ingestion).

## `MaskCore` — page masks (`webgl_mask`)

`MaskCore.buildMask(gray,width,height)` takes one byte per pixel and
returns a same-size `Uint8Array` or null without black regions.
Zero is clear, 255 covered. At a soft rim, `MaskCore.transmission`
estimates the fraction `t` of the page visible through each side and
corner. The pixel shows `page × t` and the mask stores `255 × (1 − t)`.
At full strength the shader divides by `t` to restore visible text.
Where `t = 0`, it shows white.

A 5 × 5 opening removes thin strokes from pure black. Drop regions
below 17 × 10 px, area/perimeter below 2 and discs such as bullets.
Keep enclosed gaps clear. Test `labelComponents`, `filterComponents`
and `removeDiscs` separately. See [WebGL mask](../frontend/webgl-mask.md).
