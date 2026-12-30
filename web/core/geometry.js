// Keep these constants in sync with pdf-document.js in the worker.
// Use each page's 96 dpi pixel space for boxes and SVG coordinates.
// Doc.pageSize returns that page's dimensions. state.pageWidth and
// state.pageHeight describe only the current page.
//
// Keep sizePt in points until svg-renderer.js converts it once.
// Use GEO for conversions and default sizes throughout the viewer.

const GEO = {
  IMAGE_DPI: 96,
  POINT_DPI: 72,

  PT_TO_PX: 96 / 72,   // 1.3333… — multiply points to get image px
  PX_TO_PT: 72 / 96,   // 0.75    — multiply image px to get points

  // Standard US-Letter page in each space.
  PAGE_WIDTH_PT: 612,
  PAGE_WIDTH_PX: 816,
  PAGE_HEIGHT_PX: 1056,

  // px-per-pt for the CURRENTLY loaded document (Doc.open's pxPerPt): PT_TO_PX
  // (4/3) on every page of a PDF, whatever its size — its pixel space is 96
  // DPI; an image document is taken as 8.5 in wide (its width / 612).
  docPxPerPt() {
    if (typeof state !== 'undefined' && state.pxPerPt) return state.pxPerPt;
    const pw = (typeof state !== 'undefined' && state.pageWidth) || this.PAGE_WIDTH_PX;
    return pw / this.PAGE_WIDTH_PT;
  },

  // Convert a point size to image px in the current document's space. This is
  // the only pt -> px conversion in the app (used at SVG render time).
  docPtToPx(pt) {
    return pt * this.docPxPerPt();
  },

  // The `scale` value text measurement expects (px-per-pt as a percentage).
  docScale() {
    return this.docPxPerPt() * 100;
  },
};

window.GEO = GEO;
