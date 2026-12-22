// page-walk.mjs — everything one page paints, in painting order, through a
// MuPDF.js device: glyphs (with the exact pen origin, size and nominal
// advance of each), filled shapes (axis-aligned rectangles found per
// subpath), thick strokes and images. Page space is MuPDF's: points, origin
// at the top left, y downward.
//
// `seq` numbers every painting operation, so "drawn over" is "painted later".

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

// Walk one MuPDF page. → { width, height, glyphs, fills, strokes, images }
//   glyph: { seq, c, font, x, y, size, adv (pt), dir: [dx, dy], horizontal, mode: fill|stroke|clip|invisible, lum, alpha }
//   fill:  { seq, rect: [x0, y0, x1, y1], lum, alpha }          one per rectangle; non-rectangular fills as { seq, bbox, shape: true }
//   stroke:{ seq, rect, lum, alpha, width }                     straight thick strokes (>= 3 pt) as the area they paint
//   image: { seq, rect, w, h, mask, lum }
export function walkPage(mupdf, page, { annotations = true } = {}) {
  const bounds = page.getBounds();
  const glyphs = [], fills = [], strokes = [], images = [];
  let seq = 0;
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
      if (rects) for (const r of rects) fills.push({ seq: s, rect: r, lum, alpha });
      else fills.push({ seq: s, bbox: path.getBounds(null, ctm), shape: true, lum, alpha });
      path.destroy(); cs.destroy();
    },
    strokePath(path, stroke, ctm, cs, color, alpha) {
      const s = seq++;
      const lw = stroke.getLineWidth() * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
      if (lw >= 3) {
        const b = path.getBounds(stroke, ctm);
        strokes.push({ seq: s, rect: b, lum: luminance(cn(cs), color), alpha, width: lw });
      }
      path.destroy(); stroke.destroy(); cs.destroy();
    },
    fillText(text, ctm, cs, color, alpha) { addText(text, ctm, 'fill', luminance(cn(cs), color), alpha); text.destroy(); cs.destroy(); },
    strokeText(text, stroke, ctm, cs, color, alpha) { addText(text, ctm, 'stroke', luminance(cn(cs), color), alpha); text.destroy(); stroke.destroy(); cs.destroy(); },
    clipText(text, ctm) { addText(text, ctm, 'clip', 0, 1); text.destroy(); },
    clipStrokeText(text, stroke, ctm) { addText(text, ctm, 'clip', 0, 1); text.destroy(); stroke.destroy(); },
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
