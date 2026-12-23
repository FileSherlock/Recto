// A Word file from paragraphs. Pure JavaScript: no Node, no DOM, no Office.
//
//   docx({ page, paragraphs, title, mode }) -> Uint8Array, the bytes of a .docx
//
// This is the last step of the way back from a page to its source
// (word-source.mjs recovers the paragraphs), and it is useful on its own.
// All lengths are twips (1/20 pt), Word's own unit, sizes are points.
//
//   page        { width, height, left, right, top, bottom }
//   paragraph   { align: 'left' | 'center' | 'right' | 'justify',
//                 left, right, first     indents; first < 0 hangs
//                 before, after          space, line: exact line pitch or null
//                 tabs: [{ at, kind, leader }]   kind: left (default), center,
//                                        right, decimal; leader: '.' for dots
//                 newPage                starts a page
//                 filled                 a justified one's last line is filled
//                                        too: the paragraph went on beyond the
//                                        page. Word fills a line ended by hand,
//                                        which leaves an empty one below
//                 runs }
//   run         { text, family, size, bold, italic, underline, color,
//                 kern, ligatures        letters kerned, the font's ligatures used
//                 spacing                extra space per letter, twips
//                 edit                   any number: see below }
//   in a text   \t is a tab, \n a line break. A run { bar: 32.25 } is a
//               redaction bar that many points wide: a black picture in the
//               line, so what follows it starts where it does on the page.
//   mode        Word's compatibility mode, 15 by default: it decides whether
//               the blanks of a justified line may shrink
//
// `edit`: Word writes a new piece of text into the PDF wherever two
// neighbouring runs come from different editing sessions, and a piece
// starts on the layout again. So runs with different numbers are kept
// apart (w:rsidR), and runs with one number are written alike.
const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/';
const DRAW = 'http://schemas.openxmlformats.org/drawingml/2006';
const APP = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const whole = v => Math.round(v || 0);

const session = n => (0x00100000 + whole(n)).toString(16).toUpperCase().padStart(8, '0');

// One black pixel, drawn as wide and high as the bar.
const BLACK = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0,
  0x3a, 0x7e, 0x9b, 0x55, 0, 0, 0, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0x60, 0, 0, 0, 2, 0, 1, 0xe5, 0x27, 0xde, 0xfc, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const EMU = 12700;                                        // per point
function barXml({ bar, size = 12 }, id) {
  const extent = `cx="${whole(bar * EMU)}" cy="${whole(size * 1.15 * EMU)}"`;
  return `<w:r><w:rPr><w:position w:val="${-whole(size * .44)}"/></w:rPr><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${extent}/><wp:docPr id="${id}" name="Redaction ${id}" descr="Redacted"/>` +
    `<a:graphic xmlns:a="${DRAW}/main"><a:graphicData uri="${DRAW}/picture"><pic:pic xmlns:pic="${DRAW}/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Redaction ${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

function runXml(run, id) {
  if (run.bar != null) return run.bar > 0 ? barXml(run, id()) : '';
  const { family, size, bold, italic, underline, color, spacing, kern, ligatures } = run;
  const face = esc(family || 'Times New Roman');
  const props = `<w:rFonts w:ascii="${face}" w:hAnsi="${face}" w:cs="${face}"/>` +
    (bold ? '<w:b/>' : '') + (italic ? '<w:i/>' : '') +
    (color && /^#[0-9a-f]{6}$/i.test(color) ? `<w:color w:val="${color.slice(1).toUpperCase()}"/>` : '') +
    (spacing ? `<w:spacing w:val="${whole(spacing)}"/>` : '') +
    `<w:kern w:val="${kern ? 2 : 0}"/><w:sz w:val="${whole(2 * size)}"/><w:szCs w:val="${whole(2 * size)}"/>` +
    (underline ? '<w:u w:val="single"/>' : '') + (ligatures ? '<w14:ligatures w14:val="standardContextual"/>' : '');
  // Symbol has no Unicode of its own: its bullet goes in by its place in the font
  const text = t => family === 'Symbol' ? [...t].map(c => c === '\u2022' ? '<w:sym w:font="Symbol" w:char="F0B7"/>' : `<w:t xml:space="preserve">${esc(c)}</w:t>`).join('') : `<w:t xml:space="preserve">${esc(t)}</w:t>`;
  const content = (run.text || '').split(/([\t\n])/).filter(Boolean)
    .map(t => t === '\t' ? '<w:tab/>' : t === '\n' ? '<w:br/>' : text(t)).join('');
  return `<w:r${run.edit ? ` w:rsidR="${session(run.edit)}"` : ''}><w:rPr>${props}</w:rPr>${content}</w:r>`;
}

const jc = { left: 'left', center: 'center', right: 'right', justify: 'both' };
const LEADERS = { '.': 'dot', '-': 'hyphen', _: 'underscore' };
function paragraphXml(p, id) {
  const first = whole(p.first);
  const tabs = (p.tabs || []).map(t => `<w:tab w:val="${t.kind || 'left'}"${LEADERS[t.leader] ? ` w:leader="${LEADERS[t.leader]}"` : ''} w:pos="${whole(t.at)}"/>`).join('');
  const line = p.line ? ` w:line="${whole(p.line)}" w:lineRule="exact"` : ' w:line="240" w:lineRule="auto"';
  return '<w:p><w:pPr>' + (p.newPage ? '<w:pageBreakBefore/>' : '') + (tabs ? `<w:tabs>${tabs}</w:tabs>` : '') +
    `<w:spacing w:before="${whole(p.before)}" w:after="${whole(p.after)}"${line}/>` +
    `<w:ind w:left="${whole(p.left)}" w:right="${whole(p.right)}"${first < 0 ? ` w:hanging="${-first}"` : first ? ` w:firstLine="${first}"` : ''}/>` +
    `<w:jc w:val="${jc[p.align] || 'left'}"/></w:pPr>${(p.runs || []).map(r => runXml(r, id)).join('')}${p.filled ? '<w:r><w:br/></w:r>' : ''}</w:p>`;
}

// (Word writes the second one into every file of its own since 2010. Without it
// it kerns the old way in mode 14, and has no ligatures there.)
const compat = (name, value) => `<w:compatSetting w:name="${name}" w:uri="http://schemas.microsoft.com/office/word" w:val="${value}"/>`;

export function docx({ page = {}, paragraphs = [], title = '', mode = 15 }) {
  const { width = 12240, height = 15840, left = 1440, right = 1440, top = 1440, bottom = 1440 } = page;
  const sessions = [...new Set(paragraphs.flatMap(p => (p.runs || []).map(r => r.edit).filter(Boolean)))];
  let bars = 0;
  const body = paragraphs.map(p => paragraphXml(p, () => ++bars)).join('');
  const part = (name, type) => `<Override PartName="/${name}" ContentType="${type}"/>`;
  const relation = (id, type, target) => `<Relationship Id="rId${id}" Type="${type}" Target="${target}"/>`;
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="${PKG}content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${bars ? '<Default Extension="png" ContentType="image/png"/>' : ''}` +
      part('word/document.xml', APP + 'document.main+xml') + part('word/styles.xml', APP + 'styles+xml') + part('word/settings.xml', APP + 'settings+xml') +
      part('docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml') + '</Types>'],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}relationships">${relation(1, REL + '/officeDocument', 'word/document.xml')}${relation(2, PKG + 'relationships/metadata/core-properties', 'docProps/core.xml')}</Relationships>`],
    ['docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="${PKG}metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(title)}</dc:title></cp:coreProperties>`],
    ['word/_rels/document.xml.rels', `${HEAD}<Relationships xmlns="${PKG}relationships">${relation(1, REL + '/styles', 'styles.xml')}${relation(2, REL + '/settings', 'settings.xml')}${bars ? relation(3, REL + '/image', 'media/bar.png') : ''}</Relationships>`],
    ['word/styles.xml', `${HEAD}<w:styles xmlns:w="${NS}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`],
    ['word/settings.xml', `${HEAD}<w:settings xmlns:w="${NS}"><w:defaultTabStop w:val="720"/><w:compat>${compat('compatibilityMode', whole(mode))}${mode >= 14 ? compat('enableOpenTypeFeatures', 1) : ''}</w:compat>` +
      (sessions.length ? `<w:rsids>${sessions.map(n => `<w:rsid w:val="${session(n)}"/>`).join('')}</w:rsids>` : '') + '</w:settings>'],
    ...(bars ? [['word/media/bar.png', BLACK]] : []),
    ['word/document.xml', `${HEAD}<w:document xmlns:w="${NS}" xmlns:r="${REL}" xmlns:wp="${DRAW}/wordprocessingDrawing" ${W14}><w:body>${body}` +
      `<w:sectPr><w:pgSz w:w="${whole(width)}" w:h="${whole(height)}"/><w:pgMar w:top="${whole(top)}" w:right="${whole(right)}" w:bottom="${whole(bottom)}" w:left="${whole(left)}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`],
  ]);
}

// ── the zip a .docx is ── stored, not compressed: a page of text is a few
// kilobytes, and nothing but arithmetic is needed
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const little = (...fields) => fields.flatMap(([value, size]) => Array.from({ length: size }, (_, k) => (value >>> (8 * k)) & 255));

export function zip(files) {
  const utf8 = new TextEncoder(), local = [], central = [];
  let at = 0;
  for (const [name, text] of files) {
    const n = utf8.encode(name), data = typeof text === 'string' ? utf8.encode(text) : text;
    // 1 January 1980, so the same paragraphs give the same bytes
    const common = little([20, 2], [0x0800, 2], [0, 2], [0, 2], [0x21, 2], [crc32(data), 4], [data.length, 4], [data.length, 4], [n.length, 2], [0, 2]);
    local.push(little([0x04034b50, 4]).concat(common), n, data);
    central.push(little([0x02014b50, 4], [20, 2]).concat(common, little([0, 2], [0, 2], [0, 2], [0, 4], [at, 4])), n);
    at += 30 + n.length + data.length;
  }
  const size = central.reduce((s, b) => s + b.length, 0), out = new Uint8Array(at + size + 22);
  let pos = 0;
  for (const block of [...local, ...central, little([0x06054b50, 4], [0, 4], [files.length, 2], [files.length, 2], [size, 4], [at, 4], [0, 2])]) {
    out.set(block, pos);
    pos += block.length;
  }
  return out;
}
