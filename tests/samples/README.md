# Sample documents

This directory holds two corpus PDFs. The five-page reference named
`startup` is the former startup document, `tests/golden/_inputs/EFTA00434905.pdf`.
The generated inputs are in the same folder. The site now ships with
`web/assets/pdfs/original-and-test-page.pdf`.
Check each file against its SHA-256 in `tests/golden/documents.json`.

| file | pages | size | golden |
|---|---|---|---|
| `EFTA00382083.pdf` | 25 | 3.6 MB | `efta00382083` — every page |
| `EFTA01011184.pdf` | 340 | 66 MB | `efta01011184` — pages 1, 2, 3, 85, 170, 255, 340 |

A suite skips a document whose file is not in the checkout, so the large one
can be left out of a repository that should stay small; with it present the
suites also cover a multi-hundred-page scan.
