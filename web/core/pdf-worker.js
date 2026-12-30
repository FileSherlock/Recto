// Keep one document and its MuPDF instance in this worker. Only
// doc-service.js sends requests. Doc.close() terminates the worker
// to release the WebAssembly heap. Restarting costs about 50 ms.
//
// Echo the request id in every reply. Return { ok: false, error } on
// failure. Successful replies include ok and the fields listed below.
//   init       urls: { mupdf, document, wasm }      initMs, heapMB
//   open       buffer                              geometry, timings, heapMB
//   typography                                     typography, timings
//   page       n, thumb                            png (transfer ArrayBuffer)
//   size       n                                   size: { width, height }
//   pixels     n, gray                             raster (transfer samples)
//   text       n, options, imageRect, pageSize     text (raw structured text)
//   imageRect  n                                   rect or null
//   heap                                           heapMB
//   convert    buffer                              png (transfer first image)
//
// Use the URLs supplied by the page. assetURL includes the build hashes.

let mupdf = null, Module = null, openPdf = null, pdf = null;

const heapMB = () => Module?.HEAPU8 ? Module.HEAPU8.buffer.byteLength / 1048576 : null;

const handlers = {
  async init({ urls }) {
    const t0 = performance.now();
    // Handing the Module object in BEFORE the import is what makes the wasm
    // heap readable afterwards (pdf-document.js reads MuPDF structs from it).
    Module = {
      locateFile: file => file.endsWith('.wasm') ? urls.wasm : file,
      printErr: text => console.warn('mupdf:', text),              // MuPDF's warnings are not errors
    };
    globalThis.$libmupdf_wasm_Module = Module;
    mupdf = await import(urls.mupdf);
    ({ openPdf } = await import(urls.document));
    return { initMs: performance.now() - t0, heapMB: heapMB() };
  },

  open({ buffer }) {
    const t0 = performance.now();
    pdf?.close();
    pdf = openPdf(mupdf, Module, new Uint8Array(buffer));       // MuPDF copies the bytes into its heap
    const t1 = performance.now();
    const geometry = pdf.geometry();
    return { geometry, heapMB: heapMB(), timings: { parseMs: t1 - t0, geometryMs: performance.now() - t1 } };
  },

  typography() {
    const t0 = performance.now();
    return { typography: pdf.typography(), timings: { typographyMs: performance.now() - t0 } };
  },

  page({ n, thumb }) {
    const png = pdf.pagePNG(n, { thumb: !!thumb });
    const buffer = png.buffer.byteLength === png.byteLength ? png.buffer : png.slice().buffer;
    return { png: buffer, transfer: [buffer] };
  },

  pixels({ n, gray }) {
    const raster = pdf.pageRaster(n, { gray: !!gray });
    return { raster, transfer: [raster.samples.buffer] };
  },

  size: ({ n }) => ({ size: pdf.pageSize(n) }),

  text({ n, options, imageRect, pageSize }) {
    const text = pdf.structuredText(n, options);
    if (imageRect) text.imageRect = pdf.pageImageRect(n);       // one round trip for a text plugin
    if (pageSize) text.pageSize = pdf.pageSize(n);
    return { text };
  },
  imageRect: ({ n }) => ({ rect: pdf.pageImageRect(n) }),
  heap: () => ({ heapMB: heapMB() }),

  // An image file the browser cannot show (TIFF: only Safari decodes it) as a
  // PNG of its first image's own samples — anything but gray and RGB converted
  // to RGB — for the page to show as an image document. No document is open.
  convert({ buffer }) {
    const image = new mupdf.Image(new Uint8Array(buffer));
    let pix = null;
    try {
      pix = image.toPixmap();
      const cs = pix.getColorSpace();
      if (cs && !cs.isGray() && !cs.isRGB()) {
        const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
        pix.destroy();
        pix = rgb;
      }
      cs?.destroy();
      const png = pix.asPNG().slice();
      const out = png.buffer.byteLength === png.byteLength ? png.buffer : png.slice().buffer;
      return { png: out, transfer: [out] };
    } finally {
      pix?.destroy();
      image.destroy();
    }
  },
};

self.onmessage = async e => {
  const { id, type } = e.data;
  try {
    if (!handlers[type]) throw new Error(`unknown request "${type}"`);
    if (type !== 'init' && !openPdf) throw new Error('worker not initialised');
    if (!['init', 'open', 'heap', 'convert'].includes(type) && !pdf) throw new Error('no document is open');
    const { transfer, ...answer } = await handlers[type](e.data);
    self.postMessage({ id, ok: true, ...answer }, transfer || []);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
