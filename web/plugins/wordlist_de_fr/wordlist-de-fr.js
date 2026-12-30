// Add German, Swiss German and French words through words-de-fr.txt.
// Register abbreviations with the refiner when available.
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
