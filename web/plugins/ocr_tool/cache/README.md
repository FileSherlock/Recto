# Shipped OCR reads

Recto looks up the startup PDF by its SHA-256 in the build's asset map.
The file `<sha256-of-document>.json` holds `{ version, readWith, pages }`
from a complete read. This lets Recto show text boxes immediately.
Other documents use the browser's IndexedDB store `recto-ocr-cache`.

## Replace the startup PDF

1. Put the new PDF in `web/assets/pdfs/`.
2. Open the app and wait for automatic recognition to finish.
3. Run `ocrExportCache()` in the browser console.
4. Save the downloaded file here. Remove obsolete reads when appropriate.

## Check a cached read

Recto ignores a file if `version` differs from `OCR_CACHE_VERSION` or
`readWith` differs from `ocrReadStamp` in `ocr-result.js`. Even a comment
change in a hashed engine or worker file can invalidate the cache.

After an engine or bundle update, regenerate the read with
`node tools/recto-cache.mjs` from tol0. Check it in Recto with
`node --test tests/plugins/ocr_tool/read-stamp.test.mjs`. A stale read
fails this test and makes each visitor run recognition locally.
