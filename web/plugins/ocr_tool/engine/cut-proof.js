// How many independent pixels a cut letter needs before cuts.js calls it certain, by glyph set.
// Made by `node tools/cut-twins.mjs --all --write`: one more than any letter of another font in
// the library shows that looks like a wrong one, whatever one bar hides, and at least five.
// A set that was not compared needs the most.
(function (root) {
  'use strict';
  const SETS = {
    5: 'arial1194 arial16 arial640 arial768 arial832 arial853 arial896 arial938 arialbd1194 arialbd16 arialbd768 arialbd832 arialbd853 arialbd896 calibri102g23_1024 calibri102mid_1024 calibri102mid_938 calibri16 calibri853 calibri896 calibri938 calibrib102mid_1024 calibrib102mid_1194 calibrib16 calibrib938 calibrii16 calibrii938 cambria1024 cambriab1024 cambriai1024 cambriailin1024 cambriaz1024 censcbk1198 censcbkbd1198 censcbkg27_1198 censcbki1198 censcbkig27_1198 cour10 cour11 cour12 cour13 cour16 courbd13 courbd16 dejavusansmonolin1024 dejavuserif786 georgia16 nimbus791 nimbusrombd1024 nimbusrombdlin1024 nimbusrombdlin1194 nimbusrombdlin849 nimbusrombdlin942 nimbusromg35_1024 nimbusromi1024 nimbusromilin1024 nimbusromilin849 nimbusromilin942 nimbusromlin686 nimbusromlin768 nimbusromlin849 nimbusromlin942 nimbusromlin983 nimbussansbdlin1536 nimbussansg118_1024 nimbussanslin1023 nimbussanslin853 segoeui16 segoeui853 segoeuib16 segoeuib853 segoeuii16 tahomabd832 tahomabd853 times1152 times13 times1536 times16 times833 times938 timesbd16 timesbd17 timesbd18 timesbdlin16 timesi1194 timesi16 timesilin16 timeslin16 tnr8_16 tnr8lin10 tnr8lin16 tnrbdlin1024 tnrbdlin1105 tnrbdlin936 tnrilin768 tnrlin1024 tnrlin1361 tnrlin1704 tnrlin680 tnrlin768 tnrlin936 verdana768 verdanab16 verdanab853',
    6: 'ariali853 nimbusrom1024 nimbusromlin1024',
    7: 'ariali832 tahoma1024 tahoma832 tahomabd1024 verdana16 verdana832 verdana853',
    8: 'dejavuserif786law',
    9: 'ariali1194 ariali16 ariali896 tahoma853',
  };
  const need = new Map(Object.entries(SETS).flatMap(([n, l]) => l.split(' ').map(s => [s, +n]))), most = Math.max(...need.values());
  const api = { proofOf: name => need.get(name) ?? most };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OCRCutProof = api;
})(typeof self !== 'undefined' ? self : this);
