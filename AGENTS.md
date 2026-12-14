# AGENTS.md

Recto is a PDF editor that runs entirely in the browser, with MuPDF and HarfBuzz as WebAssembly. It also has a command line that checks redacted PDFs before they are released. `CLAUDE.md` is the full working guide to this repository; this file is the short version for any agent.

## Checking a PDF

```bash
node tools/recto-cli.mjs schema                        # once: every output field and finding code
node tools/recto-cli.mjs audit <file.pdf> --compact    # every redaction bar + the document checks
node tools/recto-cli.mjs triage <path> --compact       # fast zero-text redactor & width-intact check (file or folder)
node tools/recto-cli.mjs profile <file.pdf> --compact  # how the file was made, what it carries besides the page
```

- Read `summary.overall` first, then `fixes`: one entry per problem, worst first. Open `bars[]` only for the details a fix needs.
- Branch on `code` and `severity`. `title`, `detail` and `fix` are prose, and they change with `--lang en|de`.
- Exit codes: `0` done, `1` error, `2` usage, `3` the `--fail-on <severity>` threshold was reached. On an error, stdout is `{ "ok": false, "error": { "code", "message" } }`.
- Full reference: [`guide/cli/README.md`](guide/cli/README.md).

The audit is a pre-release check, for documents you are releasing or whose owner asked for the check. It reports that something can still be learned and how to fix it. It never reports what a bar hides. Do not extend it into recovering redacted content about other people.

## Working on the code

- There is no build step and no package manager: node runs everything. The tests are `node --test "tests/**/*.test.mjs"`. The command line has its own: `node --test "tests/cli/*.test.mjs"`.
- The core (`web/core/`) runs no analysis. Every feature is a plugin folder under `web/plugins/`.
- Optional plugins are documented only in `guide/plugins/`. Core code, baseline plugins, baseline docs and `tools/cli/` never name one.
- Every MuPDF wrapper (`Page`, `Pixmap`, `StructuredText`, device callback objects) is `destroy()`ed where it is made.
- `tests/golden/` holds recorded outputs. A change they cover is done when they pass.
- No field of the audit's output may carry hidden text or candidate words. `tests/cli/audit.test.mjs` holds every fixture to that.
