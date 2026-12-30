# AGENTS.md

Use this quick reference when working in Recto. See [CLAUDE.md](CLAUDE.md)
for the full guide.

Recto edits PDFs in the browser with MuPDF and HarfBuzz running as
WebAssembly. The CLI checks redacted PDFs before release.

## Checking a PDF

```bash
node tools/recto-cli.mjs schema                        # look up output fields and finding codes
node tools/recto-cli.mjs audit <file.pdf> --compact    # check the document and each bar
node tools/recto-cli.mjs triage <path> --compact       # check tool signatures and widths without quoting page text
node tools/recto-cli.mjs profile <file.pdf> --compact  # inspect the PDF’s origin and contents
```

Read `summary.overall` first, then `fixes`. Each problem has one entry,
with the most severe first. Open `bars[]` only for details needed to
apply a fix.

Use `code` and `severity` in scripts. The `--lang en|de` option changes
the wording of `title`, `detail` and `fix`.

| Exit code | Meaning |
|---|---|
| 0 | The command finished. |
| 1 | An error occurred. Check `error.code` and `error.message` in the JSON on stdout (`ok: false`). |
| 2 | Check the command and its arguments. |
| 3 | A finding reached the `--fail-on <severity>` threshold. |

See the [CLI reference](guide/cli/README.md) for details.

The audit is a pre-release check, for documents you are releasing or whose owner asked for the check. It reports that something can still be learned and how to fix it. It never reports what a bar hides. Do not extend it into recovering redacted content about other people.

## Working on the code

- Run `node --test "tests/**/*.test.mjs"` for all tests or `node --test "tests/cli/*.test.mjs"` for the CLI. Neither requires a separate build or package installation.
- The core (`web/core/`) runs no analysis. Every feature is a plugin folder under `web/plugins/`.
- Optional plugins are documented only in `guide/plugins/`. Core code, baseline plugins, baseline docs and `tools/cli/` never name one.
- Call `destroy()` on every MuPDF wrapper where you create it. This includes `Page`, `Pixmap`, `StructuredText` and device callback objects.
- `tests/golden/` holds recorded outputs. A change they cover is done when they pass.
- No field of the audit's output may carry hidden text or candidate words. `tests/cli/audit.test.mjs` holds every fixture to that.
