// text-width.js — how wide a text is under a bar of a digital page, in the letters
// measure.mjs read from the PDF. A classic script: the page loads it for whoever
// compares names with bars, measure.mjs and the tests import the same file.
(function (root) {
  /** pt, or null where the font in the PDF lacks one of the letters.
   *  bar, face: as measurePage gives them. Two things a page may leave open, and
   *  a text is then taken the way it comes nearer the bar: whether a space stands
   *  between a mark and the text (left.either), and whether the line is kerned
   *  (kerning 'open'). */
  function textWidth(bar, text, face = bar?.faces?.[0]) {
    if (!bar || !face) return null;
    const hole = bar.x1 - bar.x0, space = face.chars[' '];
    const letters = [...text].map(c => (/\s/.test(c) ? ' ' : c));
    let own = 0;
    for (const c of text) { const a = face.chars[c] ?? (/\s/.test(c) ? space : 0); if (!a) return null; own += a; }
    const nearer = (a, b) => (Math.abs(b - hole) < Math.abs(a - hole) ? b : a);
    const laid = kern => {
      const pair = (a, b) => (kern && a && b && kern[a + b]) || 0, first = letters[0], mark = bar.left?.markAdj;
      let w = own + pair(letters.at(-1), bar.right?.adj);
      for (let i = 1; i < letters.length; i++) w += pair(letters[i - 1], letters[i]);
      if (bar.left?.either) return nearer(w + pair(mark, first), w + space + pair(mark, ' ') + pair(' ', first));
      return w + pair(bar.left?.adj, first);
    };
    if (bar.kerning === 'open' && face.kern) return nearer(laid(null), laid(face.kern) + (bar.outerKern || 0));
    return laid(face.kern);
  }
  root.RedactionTextWidth = textWidth;
})(typeof self !== 'undefined' ? self : globalThis);
