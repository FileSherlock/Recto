// edge-traces.mjs — what shows through a scanned bar's soft edge. A bar rarely
// ends on a whole pixel, so its outermost row or column is grey instead of
// black, and whatever was printed there still darkens it: the tail of a g, the
// side of an l. On clean paper such a line is one even grey; where single
// pixels of it are darker, letters lie underneath. They let a guess be checked.
// Found and counted, never read.

const BODY = 8;             // as dark as the middle of a bar
const PALE = 250;           // paper
const MIN_PIXELS = 3;       // darker pixels on one edge before it counts

// The grey a line of pixels has where nothing lies under it, or null when it
// has none: the value most of them share (a third will do for a column, which
// one tall letter shades for most of its height), and none lighter than it. A scanner's
// grey wavers by a step, so its two neighbours count with it.
function plainGrey(cells, share) {
  const n = new Map();
  for (const v of cells) n.set(v, (n.get(v) || 0) + 1);
  let grey = -1, most = 0;
  for (const [v] of n) { const c = (n.get(v - 1) || 0) + n.get(v) + (n.get(v + 1) || 0); if (c > most) { most = c; grey = v; } }
  if (most < share * cells.length || cells.filter(v => v > grey + 2).length > 0.05 * cells.length) return null;
  return { grey, most };
}

/** Darker pixels in the soft edges of a bar { x0, y0, x1, y1 } (inclusive) of a
 *  grey page; `body` is the grey of its middle. → { pixels, sides: ['top' | 'bottom' | 'left' | 'right'] } or null. */
export function edgeTraces(gray, w, h, bar, body = 0) {
  const at = (x, y) => gray[y * w + x];
  const H = bar.y1 - bar.y0 + 1, W = bar.x1 - bar.x0 + 1;
  if (H < 6 || W < 8) return null;
  const midX = (bar.x0 + bar.x1) >> 1, midY = (bar.y0 + bar.y1) >> 1;
  const found = [];
  const look = (side, line, start, step, limit, cell, out, from, to, share, longest) => {
    // outward from the middle: the first line that is no longer body
    let p = start;
    const cellsAt = q => { const v = []; for (let k = from; k <= to; k++) v.push(cell(q, k)); return v; };
    const dark = q => cellsAt(q).filter(v => v <= body + BODY).length >= 0.9 * (to - from + 1);
    if (!dark(p)) return;
    while (p !== limit && dark(p + step)) p += step;
    p += step;
    if (p === limit) return;
    const cells = cellsAt(p), plain = plainGrey(cells, share);
    if (!plain || plain.grey <= body + 2 * BODY || plain.grey >= PALE) return;
    const less = Math.max(3, 0.06 * plain.grey);
    let pixels = 0, run = 0;
    const close = () => { if (run && run <= longest) pixels += run; run = 0; };
    cells.forEach((v, i) => {
      // ink that goes on outside the bar belongs to a neighbour, or is plain to see
      const beyond = out(p, from + i);
      if (v <= plain.grey - less && beyond >= PALE - 20) run++; else close();
    });
    close();
    if (pixels >= MIN_PIXELS) found.push({ side, pixels });
  };
  const inX = [bar.x0 + 3, bar.x1 - 3], inY = [bar.y0 + 3, bar.y1 - 3];
  const row = (y, x) => at(x, y), col = (x, y) => at(x, y);
  if (inX[1] - inX[0] >= 6) {
    look('top', 'row', midY, -1, Math.max(1, bar.y0 - 4), row, (y, x) => at(x, y - 1), ...inX, 0.5, H);
    look('bottom', 'row', midY, 1, Math.min(h - 2, bar.y1 + 4), row, (y, x) => at(x, y + 1), ...inX, 0.5, H);
  }
  if (inY[1] - inY[0] >= 5) {
    look('left', 'col', midX, -1, Math.max(1, bar.x0 - 4), col, (x, y) => at(x - 1, y), ...inY, 0.34, H);
    look('right', 'col', midX, 1, Math.min(w - 2, bar.x1 + 4), col, (x, y) => at(x + 1, y), ...inY, 0.34, H);
  }
  return found.length ? { pixels: found.reduce((n, f) => n + f.pixels, 0), sides: found.map(f => f.side) } : null;
}
