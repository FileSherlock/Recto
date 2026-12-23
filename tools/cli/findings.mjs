// findings.mjs — the catalogue of what profile and audit report: a stable
// code, a severity, and a title / detail / fix in English or (Swiss) German.
// Codes and field names never change with the language; only the prose does.

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const rank = s => { const i = SEVERITIES.indexOf(s); return i < 0 ? SEVERITIES.length : i; };
export const worst = list => list.reduce((a, b) => (rank(b) < rank(a) ? b : a), 'info');

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const chars = s => [...s].map(c => (c === ' ' ? '␠' : c)).join(' ');

const CONTEXT_EN = {
  email_localpart: ' Just before an @domain suffix, candidates are limited to addresses of that organisation.',
  email_address: ' Inside an e-mail address field (<…> or mailto:), candidates are limited to known addresses.',
  salutation_name: ' After a salutation or title, candidates are limited to personal names.',
  org_member: ' Beside an organisation tag in a header, candidates are limited to that organisation\'s staff.',
  mail_header: ' In a message header field (From/To/Cc), candidates are limited to correspondents.',
};
const CONTEXT_DE = {
  email_localpart: ' Direkt vor einer @Domain kommen nur E-Mail-Adressen dieser Organisation in Frage.',
  email_address: ' In einem E-Mail-Adressfeld (<…> oder mailto:) kommen nur bekannte Adressen in Frage.',
  salutation_name: ' Nach einer Anrede oder einem Titel kommen nur Personennamen in Frage.',
  org_member: ' Neben einem Organisationskürzel im Kopf kommen nur Mitarbeitende dieser Stelle in Frage.',
  mail_header: ' In einem Kopfzeilenfeld (Von/An/Cc) kommen nur Korrespondierende in Frage.',
};

export const CATALOGUE = {
  TEXT_UNDER_BAR: {
    severity: 'critical', scope: 'bar',
    en: {
      title: 'Text is still under the bar',
      detail: d => `${plural(d.characters, 'character', 'characters')} of text ${d.onBar === d.characters ? 'are printed on this bar in a dark colour' : 'lie under this bar'} and can be selected, copied or extracted${d.invisible ? ` (${d.invisible} of them in an invisible OCR layer)` : ''}${d.onBar && d.onBar < d.characters ? ` (${d.onBar} of them printed on top of it in a dark colour)` : ''}.`,
      fix: 'Remove the text itself (apply a real redaction), not just cover it; afterwards try to select or copy the area to check.',
    },
    de: {
      title: 'Unter dem Balken liegt noch Text',
      detail: d => `${d.characters} Zeichen ${d.onBar === d.characters ? 'stehen in dunkler Farbe auf dem Balken' : 'liegen unter dem Balken'} und lassen sich markieren, kopieren oder auslesen${d.invisible ? ` (${d.invisible} davon in einer unsichtbaren OCR-Textebene)` : ''}${d.onBar && d.onBar < d.characters ? ` (${d.onBar} davon in dunkler Farbe darauf gedruckt)` : ''}.`,
      fix: 'Den Text selbst entfernen (echte Schwärzung anwenden), nicht nur überdecken; danach prüfen, ob sich in der Fläche noch etwas markieren oder kopieren lässt.',
    },
  },
  IMAGE_UNDER_BAR: {
    severity: 'critical', scope: 'bar',
    en: {
      title: 'The scan under the bar is still whole',
      detail: () => 'The bar is only drawn over a picture, and something is printed in the picture there: taking the picture out of the file, or the bar off it, shows it.',
      fix: 'Black out the picture itself (apply a real redaction that changes images), or print the page to a new picture.',
    },
    de: {
      title: 'Der Scan unter dem Balken ist noch vollständig',
      detail: () => 'Der Balken ist nur über ein Bild gezeichnet, und im Bild steht dort etwas Gedrucktes: Wer das Bild aus der Datei holt oder den Balken entfernt, sieht es.',
      fix: 'Das Bild selbst schwärzen (echte Schwärzung, die auch Bilder ändert) oder die Seite neu als Bild ausgeben.',
    },
  },
  COVERED_TEXT: {
    severity: 'high', scope: 'document',
    en: {
      title: 'Text is painted over, not removed',
      detail: d => `${plural(d.characters, 'character is', 'characters are')} covered by a white or light shape (pages ${d.pages.join(', ')}) and can still be selected, copied or extracted.`,
      fix: 'Remove the text itself (apply a real redaction); a white shape only hides it from the eye.',
    },
    de: {
      title: 'Text ist nur übermalt, nicht entfernt',
      detail: d => `${d.characters} Zeichen liegen unter einer weissen oder hellen Fläche (Seiten ${d.pages.join(', ')}) und lassen sich weiterhin markieren, kopieren oder auslesen.`,
      fix: 'Den Text selbst entfernen (echte Schwärzung anwenden); eine weisse Fläche verbirgt ihn nur vor dem Auge.',
    },
  },
  OFF_PAGE_TEXT: {
    severity: 'medium', scope: 'document',
    en: {
      title: 'Text stands outside the visible page',
      detail: d => `${plural(d.characters, 'character lies', 'characters lie')} beyond the edge of the page as it is shown (pages ${d.pages.join(', ')}): cropping a page hides its margins and keeps them in the file.`,
      fix: 'Remove what lies outside the crop box (Acrobat «Sanitize»), or print to a new PDF.',
    },
    de: {
      title: 'Text steht ausserhalb der sichtbaren Seite',
      detail: d => `${d.characters} Zeichen liegen jenseits des gezeigten Seitenrands (Seiten ${d.pages.join(', ')}): Zuschneiden blendet Ränder nur aus, sie bleiben in der Datei.`,
      fix: 'Entfernen, was ausserhalb des Zuschnitts liegt (Acrobat «Bereinigen»), oder neu als PDF ausgeben.',
    },
  },
  BOOKMARKS: {
    severity: 'low', scope: 'document',
    en: {
      title: 'Bookmarks carry text of their own',
      detail: d => `The file has ${plural(d.entries, 'bookmark', 'bookmarks')}.${d.unseen ? ` ${d.unseen === 1 ? 'One word in them stands' : `${d.unseen} words in them stand`} on no page.` : ''}${d.unseen === null ? ' The pages have no text to compare them with.' : ''}`,
      fix: 'Read the bookmarks after redacting, and rename or delete those that name what was removed.',
    },
    de: {
      title: 'Lesezeichen enthalten eigenen Text',
      detail: d => `Die Datei hat ${d.entries} Lesezeichen.${d.unseen ? ` ${d.unseen === 1 ? 'Ein Wort darin steht' : `${d.unseen} Wörter darin stehen`} auf keiner Seite.` : ''}${d.unseen === null ? ' Die Seiten enthalten keinen Text zum Vergleichen.' : ''}`,
      fix: 'Die Lesezeichen nach dem Schwärzen durchlesen und umbenennen oder löschen, was Entferntes nennt.',
    },
  },
  LINK_UNDER_BAR: {
    severity: 'critical', scope: 'bar',
    en: {
      title: 'A clickable link still lies over the bar',
      detail: d => `${plural(d.count, 'link annotation', 'link annotations')} (${d.mailto ? 'a mailto: address' : 'a URL'}, ${d.uriLength} characters) still ${d.count === 1 ? 'covers' : 'cover'} this bar: clicking or inspecting the bar reveals the target.`,
      fix: 'Remove link annotations over redacted text (apply a real redaction or delete the link), then check that the bar cannot be clicked.',
    },
    de: {
      title: 'Über dem Balken liegt noch ein klickbarer Link',
      detail: d => `${d.count} Link-Anmerkung(en) (${d.mailto ? 'eine mailto:-Adresse' : 'eine URL'}, ${d.uriLength} Zeichen) liegen noch auf diesem Balken: Beim Anklicken oder Auslesen wird das Linkziel sichtbar.`,
      fix: 'Link-Anmerkungen im geschwärzten Bereich entfernen (echte Schwärzung anwenden oder den Link löschen) und prüfen, dass der Balken nicht mehr klickbar ist.',
    },
  },
  LETTER_TRACES: {
    severity: 'high', scope: 'bar',
    en: {
      title: 'Letters show through the edge of the bar',
      detail: d => `The bar's ${d.sides.map(s => ({ top: 'top', bottom: 'bottom', left: 'left', right: 'right' })[s]).join(' and ')} edge is grey, not black, and ${plural(d.pixels, 'pixel of it is', 'pixels of it are')} darker than the rest: something printed lies under it. Too faint to see, but enough to check a guess${d.measurable ? ', together with the width of the gap' : ''}.`,
      fix: 'Draw the bar larger than the text on every side and fully black to its last pixel, before the page is made a picture.',
    },
    de: {
      title: 'Am Rand des Balkens scheinen Buchstaben durch',
      detail: d => `Der Balken ist ${d.sides.map(s => ({ top: 'oben', bottom: 'unten', left: 'links', right: 'rechts' })[s]).join(' und ')} am Rand grau statt schwarz, und ${d.pixels} Pixel sind dort dunkler als der Rest: Darunter liegt Gedrucktes. Zu schwach fürs Auge, aber genug, um eine Vermutung zu prüfen${d.measurable ? ', zusammen mit der Breite der Lücke' : ''}.`,
      fix: 'Den Balken auf allen Seiten grösser als den Text und bis zum letzten Pixel ganz schwarz zeichnen, bevor die Seite zum Bild wird.',
    },
  },
  UNAPPLIED_REDACTION: {
    severity: 'critical', scope: 'document',
    en: {
      title: 'Redaction marks were never applied',
      detail: d => `${d.count} redaction ${d.count === 1 ? 'mark marks' : 'marks mark'} text for removal, but the text is still in the page (pages ${d.pages.join(', ')}).`,
      fix: 'Apply the redactions (Acrobat: Redact › Apply), then save as a new file.',
    },
    de: {
      title: 'Schwärzungsmarkierungen wurden nie angewendet',
      detail: d => `${d.count} Schwärzungsmarkierung(en) bezeichnen Text zum Entfernen, der Text steht aber noch im Dokument (Seiten ${d.pages.join(', ')}).`,
      fix: 'Die Schwärzungen anwenden (Acrobat: Schwärzen › Anwenden) und danach als neue Datei speichern.',
    },
  },
  PRIOR_REVISION_TEXT: {
    severity: 'critical', scope: 'document',
    en: {
      title: 'An earlier version inside the file still shows the text',
      detail: d => `The file carries ${d.versions} saved versions; in an earlier one, ${plural(d.characters, 'character stands', 'characters stand')} where bars are now (pages ${d.pages.join(', ')}).`,
      fix: 'Save the redacted document as a new file (a full save, not an incremental one), or print it to a new PDF.',
    },
    de: {
      title: 'Eine frühere Fassung in der Datei zeigt den Text noch',
      detail: d => `Die Datei enthält ${d.versions} gespeicherte Fassungen; in einer früheren stehen ${d.characters} Zeichen dort, wo jetzt Balken sind (Seiten ${d.pages.join(', ')}).`,
      fix: 'Das geschwärzte Dokument als neue Datei speichern (vollständig, nicht inkrementell) oder neu als PDF ausgeben.',
    },
  },
  ORPHAN_TEXT_STREAMS: {
    severity: 'high', scope: 'document',
    en: {
      title: 'Unused objects still hold text',
      detail: d => `${plural(d.count, 'content stream', 'content streams')} that no page uses any more still ${d.count === 1 ? 'contains' : 'contain'} text.`,
      fix: 'Save with clean-up (a full save that drops unused objects), or print to a new PDF.',
    },
    de: {
      title: 'Nicht mehr verwendete Objekte enthalten noch Text',
      detail: d => `${d.count} Inhaltsstrom/-ströme, die keine Seite mehr verwendet, enthalten noch Text.`,
      fix: 'Vollständig und bereinigt speichern (unbenutzte Objekte entfernen) oder neu als PDF ausgeben.',
    },
  },
  WIDTH_MEASURABLE: {
    severity: 'high', scope: 'bar',
    en: {
      title: 'The width of the hidden text can be measured',
      detail: d => {
        const how = d.padPt
          ? `Several bars of this page begin ${d.padPt} pt before the text they cover, so the text's own edges are known`
          : d.method === 'box_edges'
          ? 'The bar is cut to the removed characters'
          : 'The visible text on both sides stayed in place';
        const approx = d.estChars != null ? ` (about ${d.estChars} characters)` : '';
        const fits = d.fits
          ? ` Of ${d.fits.tested} dictionary words${d.fits.excludedByAlphabet ? ` (${d.fits.excludedByAlphabet} ruled out by the font's alphabet)` : ''}, ${d.fits.fitting} fit this width${d.fits.phraseFitting && d.fits.fitting <= 25 && !d.context ? ` (${d.fits.phraseFitting} two-word pairs)` : ''}.`
          : '';
        const ctx = d.context ? (CONTEXT_EN[d.context] || '') : '';
        const rep = d.sameWidthBars?.length ? ` Same normalized width as ${d.sameWidthBars.join(', ')}.` : '';
        return `${how}: the hidden text is ${d.widthPt} pt wide${approx}.${fits}${ctx}${rep}`;
      },
      fix: 'Cover the whole field or line with bars of one uniform width (including adjacent @domains or org tags), or replace the text with a fixed-length placeholder before the PDF is made.',
    },
    de: {
      title: 'Die Breite des verdeckten Textes ist messbar',
      detail: d => {
        const how = d.padPt
          ? `Mehrere Balken dieser Seite beginnen gleich weit (${d.padPt} pt) vor dem Text, die Ränder des Textes sind damit bekannt`
          : d.method === 'box_edges'
          ? 'Der Balken ist auf die entfernten Zeichen zugeschnitten'
          : 'Der sichtbare Text links und rechts blieb an seinem Platz';
        const approx = d.estChars != null ? ` (etwa ${d.estChars} Zeichen)` : '';
        const fits = d.fits
          ? ` Von ${d.fits.tested} Wörterbuch-Einträgen${d.fits.excludedByAlphabet ? ` (${d.fits.excludedByAlphabet} durch das Schrift-Alphabet ausgeschlossen)` : ''} passen ${d.fits.fitting} in diese Breite${d.fits.phraseFitting && d.fits.fitting <= 25 && !d.context ? ` (${d.fits.phraseFitting} Zwei-Wort-Paare)` : ''}.`
          : '';
        const ctx = d.context ? (CONTEXT_DE[d.context] || '') : '';
        const rep = d.sameWidthBars?.length ? ` Gleiche normierte Breite wie ${d.sameWidthBars.join(', ')}.` : '';
        return `${how}: Der verdeckte Text ist ${d.widthPt} pt breit${approx}.${fits}${ctx}${rep}`;
      },
      fix: 'Ganze Felder oder Zeilen mit gleich breiten Balken abdecken (inkl. angrenzender @Domains oder Amtskürzel) oder den Text vor dem PDF-Export durch einen Platzhalter fester Länge ersetzen.',
    },
  },
  BAR_LENGTH: {
    severity: 'low',
    scope: 'bar',
    en: {
      title: 'The bar has a length of its own',
      detail: d => `The bar is ${d.widthPt} pt long and ends before the margin. Whether that is the hidden text's length cannot be told from the page, but a reader may take it for that.`,
      fix: 'Give all bars one length, or run them to the end of the line.',
    },
    de: {
      title: 'Der Balken hat eine eigene Länge',
      detail: d => `Der Balken ist ${d.widthPt} pt lang und endet vor dem Satzrand. Ob das die Länge des verdeckten Textes ist, lässt sich der Seite nicht entnehmen, es kann aber so gelesen werden.`,
      fix: 'Allen Balken dieselbe Länge geben oder sie bis zum Zeilenende ziehen.',
    },
  },
  BAR_FITS_TEXT: {
    severity: 'medium', scope: 'bar',
    en: {
      title: 'The bar is exactly as wide as the hidden text',
      detail: d => `The bar's edges sit on character positions of the removed text, so its own width (${d.widthPt} pt) is the text's width${d.offsetPt ? ` (drawn ${d.offsetPt} pt to the left, as Acrobat does)` : ''}.`,
      fix: 'Pad redaction boxes to a fixed width or extend them over the neighbouring words.',
    },
    de: {
      title: 'Der Balken ist genau so breit wie der verdeckte Text',
      detail: d => `Die Balkenkanten liegen auf Zeichenpositionen des entfernten Textes; die Balkenbreite (${d.widthPt} pt) ist deshalb die Breite des Textes${d.offsetPt ? ` (um ${d.offsetPt} pt nach links versetzt gezeichnet, wie es Acrobat tut)` : ''}.`,
      fix: 'Schwärzungen auf eine feste Breite auffüllen oder über die Nachbarwörter ausdehnen.',
    },
  },
  FONT_SUBSET_RESIDUE: {
    severity: 'medium', scope: 'document',
    en: {
      title: 'Embedded fonts still contain removed characters',
      detail: d => `Font ${d.font}${d.copies > 1 ? ` (${d.copies} subsets)` : ''}: the embedded subset still draws ${chars(d.characters)}, although these characters appear nowhere in the document's text. They stood in removed passages${d.scanPages ? ' or in parts that are images now' : ''}.`,
      fix: 'After redacting, re-embed or re-subset the fonts (e.g. print to a new PDF, or Acrobat «Sanitize»/«Optimize»), or output the pages as images.',
    },
    de: {
      title: 'Eingebettete Schriften enthalten noch entfernte Zeichen',
      detail: d => `Schrift ${d.font}${d.copies > 1 ? ` (${d.copies} Teilschriften)` : ''}: Die eingebettete Teilschrift enthält noch ${chars(d.characters)}, obwohl diese Zeichen nirgends im Text des Dokuments vorkommen. Sie standen in entfernten Stellen${d.scanPages ? ' oder in Teilen, die heute Bild sind' : ''}.`,
      fix: 'Nach dem Schwärzen die Schriften neu einbetten (z. B. neu als PDF ausgeben, Acrobat «Bereinigen»/«Optimieren») oder die Seiten als Bild ausgeben.',
    },
  },
  ENCODED_COPY: {
    severity: 'high', scope: 'document',
    en: {
      title: 'An encoded file is printed on the pages',
      detail: d => `${plural(d.lines, 'line', 'lines')} of base64 code (pages ${d.pages.join(', ')}, about ${Math.max(1, Math.round(d.bytes / 1024))} KB) ${d.kind === 'text' ? 'decode to readable text, such as the original of a quoted message' : d.kind === 'pdf' ? 'decode to a PDF file' : d.kind === 'office_or_zip' ? 'decode to an Office document or an archive' : d.kind === 'image' ? 'decode to a picture' : 'carry a file'}. Anyone can decode it; what is redacted elsewhere may stand in it unredacted.`,
      fix: 'Redact the whole block of code, on every page it runs over, like any other copy of the text.',
    },
    de: {
      title: 'Auf den Seiten steht eine codierte Datei',
      detail: d => `${d.lines} Zeile(n) Base64-Code (Seiten ${d.pages.join(', ')}, etwa ${Math.max(1, Math.round(d.bytes / 1024))} KB) ${d.kind === 'text' ? 'ergeben entschlüsselt lesbaren Text, etwa das Original einer zitierten Nachricht' : d.kind === 'pdf' ? 'ergeben eine PDF-Datei' : d.kind === 'office_or_zip' ? 'ergeben ein Office-Dokument oder ein Archiv' : d.kind === 'image' ? 'ergeben ein Bild' : 'enthalten eine Datei'}. Jede Person kann ihn entschlüsseln; was anderswo geschwärzt ist, kann darin ungeschwärzt stehen.`,
      fix: 'Den ganzen Codeblock auf allen Seiten schwärzen wie jede andere Kopie des Textes.',
    },
  },
  PRIOR_REVISIONS: {
    severity: 'medium', scope: 'document',
    en: {
      title: 'The file keeps earlier versions',
      detail: d => `The file was saved incrementally: ${d.versions} versions are stacked in it, and the earlier ones can be restored.`,
      fix: 'Save as a new file with a full (not incremental) save.',
    },
    de: {
      title: 'Die Datei enthält frühere Fassungen',
      detail: d => `Die Datei wurde inkrementell gespeichert: ${d.versions} Fassungen liegen übereinander, die früheren lassen sich wiederherstellen.`,
      fix: 'Als neue Datei vollständig (nicht inkrementell) speichern.',
    },
  },
  STRUCTURE_TEXT: {
    severity: 'medium', scope: 'document',
    en: {
      title: 'The tag structure carries text',
      detail: d => `The tagged-PDF structure holds ${plural(d.entries, 'replacement text', 'replacement texts')} (${d.chars} characters: /ActualText, /Alt, /E), which redaction tools do not always clean.`,
      fix: 'Check the replacement texts after redacting, or remove the tags.',
    },
    de: {
      title: 'Die Tag-Struktur enthält Text',
      detail: d => `Die Tag-Struktur enthält ${d.entries} Ersatztext(e) (${d.chars} Zeichen: /ActualText, /Alt, /E), die Schwärzungswerkzeuge nicht immer bereinigen.`,
      fix: 'Die Ersatztexte nach dem Schwärzen prüfen oder die Tags entfernen.',
    },
  },
  ANNOTATION_TEXT: {
    severity: 'medium', scope: 'document',
    en: {
      title: 'Comments carry text',
      detail: d => `${plural(d.count, 'annotation carries', 'annotations carry')} text of their own (${d.chars} characters), such as comments or notes.`,
      fix: 'Delete comments and notes before release.',
    },
    de: {
      title: 'Kommentare enthalten Text',
      detail: d => `${d.count} Anmerkung(en) tragen eigenen Text (${d.chars} Zeichen), etwa Kommentare oder Notizen.`,
      fix: 'Kommentare und Notizen vor der Herausgabe löschen.',
    },
  },
  ATTACHMENTS: {
    severity: 'medium', scope: 'document',
    en: { title: 'Files are attached', detail: d => `${plural(d.count, 'embedded file', 'embedded files')}: ${d.names.join(', ')}.`, fix: 'Remove attachments that are not meant to be released.' },
    de: { title: 'Dateien sind angehängt', detail: d => `${d.count} eingebettete Datei(en): ${d.names.join(', ')}.`, fix: 'Anhänge entfernen, die nicht herausgegeben werden sollen.' },
  },
  HIDDEN_LAYERS: {
    severity: 'medium', scope: 'document',
    en: { title: 'Hidden layers', detail: d => `${d.hidden} of ${d.total} layers (optional content) are hidden by default; their content is still in the file.`, fix: 'Flatten the layers or delete the hidden ones.' },
    de: { title: 'Ausgeblendete Ebenen', detail: d => `${d.hidden} von ${d.total} Ebenen sind standardmässig ausgeblendet; ihr Inhalt steckt aber in der Datei.`, fix: 'Ebenen zusammenführen oder die ausgeblendeten löschen.' },
  },
  THUMBNAILS: {
    severity: 'medium', scope: 'document',
    en: { title: 'Page thumbnails are embedded', detail: d => `Pages ${d.pages.join(', ')} carry their own thumbnail images, which may show the page as it was before redaction.`, fix: 'Remove the embedded thumbnails (Acrobat «Sanitize»).' },
    de: { title: 'Seitenvorschauen sind eingebettet', detail: d => `Die Seiten ${d.pages.join(', ')} tragen eigene Vorschaubilder, die die Seite vor dem Schwärzen zeigen können.`, fix: 'Eingebettete Vorschaubilder entfernen (Acrobat «Bereinigen»).' },
  },
  FORM_VALUES: {
    severity: 'low', scope: 'document',
    en: { title: 'Form fields hold values', detail: d => `${d.withValue} of ${d.total} form fields hold values.`, fix: 'Flatten or clear the form fields.' },
    de: { title: 'Formularfelder enthalten Werte', detail: d => `${d.withValue} von ${d.total} Formularfeldern enthalten Werte.`, fix: 'Formularfelder reduzieren oder leeren.' },
  },
  METADATA: {
    severity: 'low', scope: 'document',
    en: { title: 'Document properties', detail: d => `The document properties fill in: ${d.keys.join(', ')}.${d.unseen ? ` ${d.unseen === 1 ? 'One word in them stands' : `${d.unseen} words in them stand`} on no page.` : ''}`, fix: 'Remove metadata that should not travel with the file (Acrobat «Sanitize», File › Properties).' },
    de: { title: 'Dokumenteigenschaften', detail: d => `Die Dokumenteigenschaften enthalten: ${d.keys.join(', ')}.${d.unseen ? ` ${d.unseen === 1 ? 'Ein Wort darin steht' : `${d.unseen} Wörter darin stehen`} auf keiner Seite.` : ''}`, fix: 'Metadaten entfernen, die nicht mitgehen sollen (Acrobat «Bereinigen», Datei › Eigenschaften).' },
  },
  XMP_HISTORY: {
    severity: 'low', scope: 'document',
    en: { title: 'Editing history in the metadata', detail: d => `The XMP metadata lists ${plural(d.events, 'editing step', 'editing steps')}${d.agents.length ? ` (${d.agents.join('; ')})` : ''}.`, fix: 'Remove the XMP metadata.' },
    de: { title: 'Bearbeitungsverlauf in den Metadaten', detail: d => `Die XMP-Metadaten verzeichnen ${d.events} Bearbeitungsschritt(e)${d.agents.length ? ` (${d.agents.join('; ')})` : ''}.`, fix: 'XMP-Metadaten entfernen.' },
  },
  JAVASCRIPT: {
    severity: 'info', scope: 'document',
    en: { title: 'Scripts', detail: d => `The document has ${plural(d.count, 'script entry point', 'script entry points')}.`, fix: 'Remove scripts unless they are needed.' },
    de: { title: 'Skripte', detail: d => `Das Dokument enthält ${d.count} Skript-Einstiegspunkt(e).`, fix: 'Skripte entfernen, wenn sie nicht nötig sind.' },
  },
  OCR_LAYER: {
    severity: 'info', scope: 'document',
    en: { title: 'Scanned pages with a text layer', detail: d => `${plural(d.pages, 'page is a scan', 'pages are scans')} with an invisible OCR text layer; whatever the OCR read under a bar is in that layer.`, fix: 'Run OCR only after redacting, or check the text layer under every bar.' },
    de: { title: 'Gescannte Seiten mit Textebene', detail: d => `${d.pages} Seite(n) sind Scans mit unsichtbarer OCR-Textebene; was die Texterkennung unter einem Balken las, steht in dieser Ebene.`, fix: 'Die Texterkennung erst nach dem Schwärzen ausführen oder die Textebene unter jedem Balken prüfen.' },
  },
  NO_BARS: {
    severity: 'info', scope: 'document',
    en: { title: 'No redaction bars found', detail: () => 'No dark bars or redaction marks were found on the checked pages.', fix: '' },
    de: { title: 'Keine Schwärzungsbalken gefunden', detail: () => 'Auf den geprüften Seiten wurden keine dunklen Balken oder Schwärzungsmarkierungen gefunden.', fix: '' },
  },
};

// One finding, in the language asked for. `severity` may be overridden (a
// measurable width is high or medium depending on how much would fit).
export function finding(code, data = {}, { lang = 'en', severity = null, ...extra } = {}) {
  const entry = CATALOGUE[code];
  if (!entry) throw new Error(`unknown finding code ${code}`);
  const t = entry[lang] || entry.en;
  return { code, severity: severity || entry.severity, title: t.title, detail: t.detail(data), fix: t.fix, ...extra, data };
}

// The catalogue as data (for `schema`).
export function catalogueFor(lang = 'en') {
  return Object.entries(CATALOGUE).map(([code, e]) => ({ code, severity: e.severity, scope: e.scope, title: (e[lang] || e.en).title, fix: (e[lang] || e.en).fix }));
}
