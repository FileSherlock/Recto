// wordlist-de-fr.js — German, Swiss-German and French language pack.
//
// Ships words-de-fr.txt (automatically discovered via RECTO_ASSETS /
// web/plugins/*/words*.txt by any word-list consumer such as redaction_refiner,
// redaction_audit and recto-cli) and registers German, French and Swiss
// administrative / academic abbreviations with RedactionRefiner when present.
(function () {
  'use strict';

  const DE_FR_ABBREVIATIONS = [
    // Academic & professional titles
    'lic', 'iur', 'oec', 'phil', 'med', 'rer', 'pol', 'sc', 'nat', 'eth', 'dipl', 'ing', 'eidg', 'habil', 'mag',
    // Salutations & titles (DE / FR)
    'hr', 'hrn', 'fr', 'mme', 'mmes', 'mlle', 'mgr', 'me',
    // Legal, administrative & corporate abbreviations
    'abs', 'art', 'bzw', 'ca', 'chf', 'eur', 'zhd', 'inkl', 'exkl', 'betr', 'tel', 'nr', 'vgl', 'ggf', 'evtl',
    'bspw', 'usw', 'sog', 'gem', 'lit', 'ziff', 'anh', 'abt', 'dir', 'sek', 'str', 'pl', 'av', 'bd', 'ch',
    'zb', 'dh', 'ua', 'va', 'ff', 'resp', 'env', 'min', 'max', 'mio', 'mrd',
    'ag', 'gmbh', 'sa', 'sarl', 'kg', 'ohg', 'ev',
    // German & French month abbreviations not already in English
    'jän', 'mär', 'mai', 'okt', 'dez', 'janv', 'févr', 'avr', 'juil', 'sept', 'déc',
  ];

  globalThis.RedactionRefiner?.addAbbreviations?.(DE_FR_ABBREVIATIONS);
})();
