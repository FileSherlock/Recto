// Record glyphs, paths and images in paint order with a MuPDF device.
// Use MuPDF page coordinates in points, with the origin at the top
// left and y increasing downwards. Preserve exact pen positions.
// Each operation the device records gets a `seq` number. A larger
// number means the operation came later and can cover earlier marks.
// Count the same operations in `paintImages` and `walkPage` so image
// cutoffs agree. Release callback objects after copying their values.

const EPS = 1e-3;

export function concat(a, b) {
  return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2],
          a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
}
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// Luminance 0 (black) .. 1 (white) of a device colour.
export function luminance(n, color) {
  const c = color || [];
  if (n === 1) return c[0] ?? 0;
  if (n === 3) return 0.3 * (c[0] ?? 0) + 0.59 * (c[1] ?? 0) + 0.11 * (c[2] ?? 0);
  if (n === 4) return Math.max(0, 1 - Math.min(1, 0.3 * (c[0] ?? 0) + 0.59 * (c[1] ?? 0) + 0.11 * (c[2] ?? 0) + (c[3] ?? 0)));
  return 0.5;
}

// The axis-aligned rectangles a path is made of (one per closed subpath of
// four corners), in page space — or null when any subpath is something else.
function rectanglesOf(path, ctm) {
  const subs = [];
  let cur = null;
  let curved = false;
  path.walk({
    moveTo(x, y) { cur = [apply(ctm, x, y)]; subs.push(cur); },
    lineTo(x, y) { if (!cur) { cur = []; subs.push(cur); } cur.push(apply(ctm, x, y)); },
    curveTo() { curved = true; },
    closePath() { cur = null; },
  });
  if (curved || !subs.length) return null;
  const rects = [];
  for (const pts of subs) {
    const p = pts.slice();
    while (p.length > 1 && Math.abs(p[p.length - 1][0] - p[0][0]) < EPS && Math.abs(p[p.length - 1][1] - p[0][1]) < EPS) p.pop();
    if (p.length !== 4) return null;
    const xs = p.map(q => q[0]), ys = p.map(q => q[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    // every corner on the bounding box's corners: axis-aligned
    if (!p.every(([x, y]) => (Math.abs(x - x0) < 0.01 || Math.abs(x - x1) < 0.01) && (Math.abs(y - y0) < 0.01 || Math.abs(y - y1) < 0.01))) return null;
    rects.push([x0, y0, x1, y1]);
  }
  return rects;
}

// The areas a thick stroke's level and upright lines paint. The box round the
// whole path would make one black area of a table's frame.
function straightLines(path, ctm, lw) {
  const out = [], half = lw / 2;
  let at = null, start = null;
  const line = to => {
    const dx = Math.abs(to[0] - at[0]), dy = Math.abs(to[1] - at[1]);
    if (dy <= half && dx > dy) out.push([Math.min(at[0], to[0]), Math.min(at[1], to[1]) - half, Math.max(at[0], to[0]), Math.max(at[1], to[1]) + half]);
    else if (dx <= half && dy > dx) out.push([Math.min(at[0], to[0]) - half, Math.min(at[1], to[1]), Math.max(at[0], to[0]) + half, Math.max(at[1], to[1])]);
    at = to;
  };
  path.walk({
    moveTo(x, y) { at = start = apply(ctm, x, y); },
    lineTo(x, y) { const to = apply(ctm, x, y); if (at) line(to); else at = start = to; },
    curveTo(a, b, c, d, x, y) { at = apply(ctm, x, y); },
    closePath() { if (at && start) line(start); },
  });
  return out;
}

// Walk one MuPDF page. → { width, height, glyphs, fills, strokes, images }
//   glyph: { seq, c, font, x, y, size, adv (pt), dir: [dx, dy], horizontal, mode: fill|stroke|clip|invisible, lum, alpha }
//   fill:  { seq, rect: [x0, y0, x1, y1], lum, alpha, cover, inText }  one per rectangle; non-rectangular fills as { seq, bbox, shape: true }
//          cover: what it hides for certain (within the clip, no transparency), or null; inText: seen only through letters
//   stroke:{ seq, rect, lum, alpha, width }                     straight thick strokes (>= 3 pt) as the area they paint
//   image: { seq, rect, w, h, mask, lum }
export function walkPage(mupdf, page, { annotations = true } = {}) {
  const bounds = page.getBounds();
  const glyphs = [], fills = [], strokes = [], images = [];
  let seq = 0;
  // what bounds the painting now: rectangles as they are; any other shape, a
  // mask or a see-through group leaves open what is covered ('?')
  const clips = [], groups = [];
  const clipBy = path => (path ? rectanglesOf(...path) : null);
  const coverOf = r => {
    if (clips.includes('?') || clips.includes('text') || groups.includes('?')) return null;
    const c = clips.reduce((a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])], r);
    return c[2] > c[0] && c[3] > c[1] ? c : null;
  };
  const cn = cs => { try { return cs.getNumberOfComponents(); } catch { return 1; } };

  const addText = (text, ctm, mode, lum, alpha) => {
    const s = seq++;
    text.walk({
      showGlyph(font, trm, gid, uni, wmode) {
        const m = concat(trm, ctm);
        const size = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
        const len = Math.hypot(m[0], m[1]) || 1;
        let adv = 0;
        try { adv = font.advanceGlyph(gid, wmode) * len; } catch { /* a font without metrics */ }
        glyphs.push({ seq: s, c: uni >= 0 ? String.fromCodePoint(uni) : '�', font: font.getName(), gid,
                      x: m[4], y: m[5], size, adv, dir: [m[0] / len, m[1] / len],
                      horizontal: Math.abs(m[1]) < 1e-3 * len && m[0] > 0 && wmode === 0, mode, lum, alpha });
      },
    });
  };

  const dev = new mupdf.Device({
    fillPath(path, evenOdd, ctm, cs, color, alpha) {
      const s = seq++;
      const lum = luminance(cn(cs), color);
      const rects = rectanglesOf(path, ctm);
      if (rects) for (const r of rects) fills.push({ seq: s, rect: r, lum, alpha, cover: coverOf(r), inText: clips.includes('text') });
      else fills.push({ seq: s, bbox: path.getBounds(null, ctm), shape: true, lum, alpha });
      path.destroy(); cs.destroy();
    },
    strokePath(path, stroke, ctm, cs, color, alpha) {
      const s = seq++;
      const lw = stroke.getLineWidth() * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
      if (lw >= 3) {
        const lum = luminance(cn(cs), color);
        for (const rect of straightLines(path, ctm, lw)) strokes.push({ seq: s, rect, lum, alpha, width: lw });
      }
      path.destroy(); stroke.destroy(); cs.destroy();
    },
    fillText(text, ctm, cs, color, alpha) { addText(text, ctm, 'fill', luminance(cn(cs), color), alpha); text.destroy(); cs.destroy(); },
    strokeText(text, stroke, ctm, cs, color, alpha) { addText(text, ctm, 'stroke', luminance(cn(cs), color), alpha); text.destroy(); stroke.destroy(); cs.destroy(); },
    clipText(text, ctm) { clips.push('text'); addText(text, ctm, 'clip', 0, 1); text.destroy(); },
    clipStrokeText(text, stroke, ctm) { clips.push('text'); addText(text, ctm, 'clip', 0, 1); text.destroy(); stroke.destroy(); },
    clipPath(path, evenOdd, ctm) { const r = clipBy([path, ctm]); clips.push(r?.length === 1 ? r[0] : '?'); path.destroy(); },
    clipStrokePath(path, stroke) { clips.push('?'); path.destroy(); stroke.destroy(); },
    clipImageMask(image) { clips.push('?'); image.destroy(); },
    beginMask(area, luminosity, colorspace) { groups.push('?'); colorspace.destroy(); },
    endMask() { groups.pop(); clips.push('?'); },
    popClip() { clips.pop(); },
    beginGroup(area, colorspace, isolated, knockout, blend, alpha) { groups.push(blend === 'Normal' && alpha >= 0.99 ? '' : '?'); colorspace.destroy(); },
    endGroup() { groups.pop(); },
    ignoreText(text, ctm) { addText(text, ctm, 'invisible', 1, 0); text.destroy(); },
    fillImage(image, ctm, alpha) {
      const p = [apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)];
      images.push({ seq: seq++, rect: [Math.min(...p.map(q => q[0])), Math.min(...p.map(q => q[1])), Math.max(...p.map(q => q[0])), Math.max(...p.map(q => q[1]))],
                    w: image.getWidth(), h: image.getHeight(), mask: false, alpha });
      image.destroy();
    },
    fillImageMask(image, ctm, cs, color, alpha) {
      const p = [apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)];
      images.push({ seq: seq++, rect: [Math.min(...p.map(q => q[0])), Math.min(...p.map(q => q[1])), Math.max(...p.map(q => q[0])), Math.max(...p.map(q => q[1]))],
                    w: image.getWidth(), h: image.getHeight(), mask: true, lum: luminance(cn(cs), color), alpha });
      image.destroy(); cs.destroy();
    },
  });
  try {
    if (annotations) page.run(dev, [1, 0, 0, 1, 0, 0]);
    else page.runPageContents(dev, [1, 0, 0, 1, 0, 0]);
  } finally {
    dev.close();
    dev.destroy();
  }
  return { bounds, width: bounds[2] - bounds[0], height: bounds[3] - bounds[1], glyphs, fills, strokes, images };
}

// The pictures a page paints before operation `before`, alone, as grey pixels:
// what is in the file under the bars drawn later. `skip`: operations left out.
export function paintImages(mupdf, page, { before, skip = new Set(), scale = 2 }) {
  const [bx, by, ex, ey] = page.getBounds();
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, Math.ceil((ex - bx) * scale), Math.ceil((ey - by) * scale)], false);
  pix.clear(255);
  const draw = new mupdf.DrawDevice([scale, 0, 0, scale, -bx * scale, -by * scale], pix);
  let seq = 0;
  const free = (...all) => { for (const o of all) o.destroy(); };
  const due = () => { const s = seq++; return s < before && !skip.has(s); };
  // numbered as walkPage numbers them
  const dev = new mupdf.Device({
    fillPath(path, evenOdd, ctm, cs) { seq++; free(path, cs); },
    strokePath(path, stroke, ctm, cs) { seq++; free(path, stroke, cs); },
    fillText(text, ctm, cs) { seq++; free(text, cs); },
    strokeText(text, stroke, ctm, cs) { seq++; free(text, stroke, cs); },
    clipText(text) { seq++; free(text); },
    clipStrokeText(text, stroke) { seq++; free(text, stroke); },
    ignoreText(text) { seq++; free(text); },
    fillImage(image, ctm, alpha) { if (due()) draw.fillImage(image, ctm, alpha); free(image); },
    fillImageMask(image, ctm, cs, color, alpha) { if (due()) draw.fillImageMask(image, ctm, cs, color, alpha); free(image, cs); },
  });
  try {
    page.run(dev, [1, 0, 0, 1, 0, 0]);
    dev.close(); draw.close();
    const w = pix.getWidth(), h = pix.getHeight(), stride = pix.getStride(), src = pix.getPixels();
    const gray = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) gray.set(src.subarray(y * stride, y * stride + w), y * w);
    return { gray, w, h, scale, origin: [bx, by] };
  } finally { free(dev, draw, pix); }
}

// A page's kind, from what it paints: text, scan (one image over nearly all
// of it), scan with an invisible OCR layer (even when a short visible Bates
// number or footer stamp was added on top), …
export function pageKind(walk) {
  const area = walk.width * walk.height;
  const cover = walk.images.some(im => !im.mask && (im.rect[2] - im.rect[0]) * (im.rect[3] - im.rect[1]) >= 0.85 * area);
  const visible = walk.glyphs.filter(g => g.mode === 'fill' || g.mode === 'stroke').length;
  const invisible = walk.glyphs.filter(g => g.mode === 'invisible' || g.mode === 'clip').length;
  if (cover && invisible && (!visible || (visible <= 80 && invisible >= 4 * visible))) return 'scan_ocr';
  if (cover && visible) return 'scan_text';
  if (cover) return 'scan';
  if (visible) return 'text';
  if (walk.images.length || walk.fills.length) return 'graphics';
  return 'empty';
}
