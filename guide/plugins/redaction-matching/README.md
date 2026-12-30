# Redaction Matching — `redaction_matching`

Select a redaction box in Recto and open **Name matching**. The plugin
uses existing boxes from the reader or Add Box. It compares the text
you supply and entries from enabled lists with the available space.

1. Check **How this width is found**. A bar's black rectangle may extend
   beyond the text. Even an exact width can fit several names.
2. Choose lists under **Names**. Use **Format** and **Filter** to control
   which spellings the plugin tries. With no selection you edit defaults.
3. Compare the offsets and [pixel verdicts](#page-pixel-verdicts).
   Use ℹ to inspect the source entry. A pin records your choice.
   Even a single fit can be wrong if the true name is absent.

See [the panel](#the-panel) for controls and [Two bars, one name](#two-bars-one-name)
for names split across a line break.

To change what gets measured, see [Names and filters](#choose-names-and-filters)
and [Formats](#formats). To check a measurement, see [Widths](#widths)
and [Which names fit](#which-names-fit). For maintenance, see
[the source repository](#where-it-is-developed), [the engine](#the-engine)
and [tests](#tests).

## The panel

With no selection the panel summarizes the document, groups bars by
grade and links to each page. A typewriter may establish only a
character count. A justified paragraph can supply a missing endpoint.
Select a bar and open **How this width is found**. The panel remembers
whether you leave it open.

| Grade | What you can conclude |
|---|---|
| Exact | Both ends are measured. Several spellings can have the same width. |
| Likely | Both ends use OCR letters, but the face, spacing or a partial word is uncertain. |
| Width unknown | At most one end is fixed. Listed names can fit under the black without matching a known width. |
| Estimated | The measurement relies on raster or manually placed edges. |
| Not measured | No usable measurement. Check the reason before changing the list. |

Green edges come from letters, amber from ink, blue from paragraph
limits and red from unresolved gaps. Hover over the width for the face.
Check **Fits** for the allowed range in each direction. Even Exact
can rely on letters read at a tolerance. The panel reports the gray-level
tolerance (`readTol`) while the refinement still applies. A visible
tip may belong to a hidden letter the reader cannot identify.
If the surrounding words use different faces (`twoFaces`), the reader
skips line layout. When it can measure both faces, it takes the width
closer to the bar's.

The panel shows up to 12 fits. Choose **Show all** or expand near
misses. Click a name to pin it and click again to release it.
`]` starts with the first reading and `[` with the last when no
label is shown. A pin never changes rank, tolerance or fit count.

Hover over ℹ for the width, offset, pixel result, source details and
any paired bar. The card lists up to three matching entries and counts
the rest. Follow source links in a new tab. Click, tap or press Enter
to keep the card open. Only keyboard activation moves focus into the
card. Escape closes it and returns focus to ℹ from inside the card.
Clicking ℹ again or clicking outside, hiding the panel or scrolling
the reading away also closes it.

A page click opens the panel and scrolls the bar into view on release
so the page cannot shift during a drag. A tool that owns page clicks
takes precedence. Selecting from another panel preserves that panel.
Drag the left edge to resize or double-click to reset. Below 769 px
drag the top of the bottom sheet. The browser remembers visibility
(`recto.nameMatching.open`, initially open), but size resets.

## Choose names and filters

**Names** applies document-wide. People (`names.json`) and Your names
start enabled. Businesses (`contacts-businesses.json`) starts off.
Check the counts for available middle names, genders and addresses
before relying on a field.

- Type to compare with the selected bar even without an enabled list.
  Enter or **Add** saves the entry and enables Your names. Shift+Enter
  adds a line. Paste one entry per line or separate with commas.
  Every comma splits. The last word is the surname, earlier words
  form the given name. One word stands alone. Text containing `@`
  stays literal.
- The eye hides matching source entries and their other spellings
  on all bars, including duplicates. **Show again** restores them.
  Hiding a typed name removes it from Your names.
- **Filter** applies to one bar. Starts with and Ends with ignore
  case and follow the formatted order. A refiner can supply or clear
  visible letters until you type or clear that field yourself.
  All gender groups start enabled. Keep **Not recorded** to include
  typed names, literal strings and most people.

## Formats

A new bar takes the defaults unless its context suggests formats.
Manual choices on the bar or defaults always win. **Apply to all bars**
copies formats and spelling options to existing and future bars.
Filters stay local. All aliases are enabled initially so the matcher
can try spellings other than the first.

| Part | Writes |
| --- | --- |
| `{First}` `{Middle}` `{Last}` | the names as the list spells them |
| `{F}` `{M}` `{L}` | their initials |
| `{Nick}` | the nickname |
| `{Title}` `{Suffix}` | the list's `prefix` and `suffix` |
| `{Mr}` | *Mr* for an entry recorded as a man |
| `{Ms}` `{Mrs}` `{Miss}` | *Ms*, *Mrs*, *Miss* for an entry recorded as a woman |
| `{Email}` `{User}` `{Domain}` | an address, the part before its @, the part after it |

Use `{Last}` for list spelling, `{LAST}` for capitals and `{last}` for
lowercase. Initials default to capitals. `{f}` gives lowercase.
A missing first or last name drops its separator. A lone name cannot
become just an initial. Other required parts must exist. The matcher
skips variants that would duplicate a middle name already in a spelling.

| Pattern | Result |
|---|---|
| `{First}[ {M}.] {Last}` | With and without the middle initial when available. Optional groups can nest. |
| `{First\|F.} {Last}` | Full given name or initial with a full stop. |
| `{LAST}, {First}` | Uppercase surname first. A business supplies only the surname field. |

Type separators literally. Escape special characters with a backslash
(`\[`, `\{`, `\|`, `\\`). A pattern with more than 32 variants is refused.
Split it into several formats. Combine multiple formats.
Text panel **Letter case** applies last. **As typed** leaves the
format in control. Merge identical final readings while keeping all
sources. Pairs merge only when both halves match.

### The pill editor

Click a pill to change its part, case or punctuation. Blue means name,
violet title, green address and grey literal text. `␣` marks spaces.
Use **+ or another part** for alternatives. Tick **Optional** to put a dashed
frame around a pill. **?** makes the framed part required again. The palette inserts parts in their usual
positions and makes uncommon parts optional beside other parts.

Use arrows or drag to a caret. Drop on a part to swap while leaving
separators in place. Drag text or a group to move it as a unit.
Removing a part removes its following separator or the preceding one
at the end. Clear a separator to remove it immediately. Escape leaves
it empty. **Type a pattern** updates pills after each valid edit.
An invalid edit leaves the last valid pattern active. Check up to
three examples and the filtered total. Over 20,000 readings can be slow.

### Formats from the bar's place

`settleField` checks visible context again before measuring unless
`nameSettings.own` records a choice. Prefer reader text. Exclude
characters centred under bars and separate words across covered
stretches. Omit overlapping spans without character positions.
Recount surnames when lists, lines or bars change.

| The bar stands | Formats on | Listed, off |
| --- | --- | --- |
| between `<` and `>`, after `mailto:`, before an `@` | `{Email}` | `{User}` |
| in quotes in a header line (`From: "■"`) | `{First} {Last}`, `{Last}, {First}[ {M}.]` | `{Email}`, `{First} {M}. {Last}` |
| … and is as wide as the address in the bar behind it | `{Email}` | the two above |
| in quotes, in a header with such a pair on another line | `{First} {Last}`, `{Last}, {First}[ {M}.]`, `{Email}` | `{First} {M}. {Last}` |
| in a header line before `<` or `[` | `{First} {Last}` | `{Last}, {First}`, `{Email}` |
| elsewhere in a header line | `{First} {Last}`, `{Last}, {First}[ {M}.]` | `{Email}` |
| after Mr., Mrs., Ms., Miss, Dr., Prof. | `{Last}`, `{First} {Last}` | |
| after Dear, Hi, Hello, Hey | `{First}`, `{First} {Last}` | `{Title} {Last}` |
| in an all-capitals heading (`PART I – ■`, `ITEM 3 – ■`) | `{FIRST} {LAST}`, `{First} {Last}` | `{FIRST} {M}. {LAST}`, `{LAST}` |
| in running text, where the document writes people by their last name alone (`surnameHabit`) | `{Last}`, `{First} {Last}` | |
| in running text, where at least three bars are narrow and they account for at least half the measured bars in running text | `{Last}`, `{First} {Last}` | `{First}` |
| in other running text, where the bar itself is narrow | `{Last}`, `{First}`, `{First} {Last}` | |
| elsewhere in running text | the defaults | |

- Headings need five visible capitals or four and a digit. Lowercase
  or a colon immediately before the bar rules one out.
- Mailers can repeat an address in quotes. Exact bars within 0.3 px
  in width must both fit that address. Another such pair on a nearby
  header line allows both names and addresses.
- Count narrow bars only between exact anchors in running text,
  excluding pairs and bars with a field format. The cutoff is below
  3.5 em or 4.5 em in capitals because few full names are that short.
- Surname use takes precedence when a qualifying surname occurs alone
  at least three times and standalone occurrences total at least
  twice the ordinary full names. Use `{LAST}` in inferred formats
  if a first name with lowercase letters precedes an uppercase
  surname at least three times and at least twice as often as
  ordinary full names. A middle initial can come between them.

## Widths

Use image pixels. Detected bars inherit their line's style. Add Box
uses the nearest span. The matcher measures names in this order.

1. If `pdfMeasureWidths` returns a result, use the PDF font alone.
   One missing glyph leaves the whole name without a width. The
   `lacking` field counts these names. Trying another font or dropping
   a character could make a name appear to fit.
2. Otherwise `Shaping.widths` uses the selected family, style, size,
   case, kerning and space settings. Disable ligatures because they
   can shorten a name. Browser `getBBox()` can measure a fallback
   face while loading.
3. When available, `ocrMeasureWidths` replaces HarfBuzz widths with
   page measurements. Font builds can share outlines but differ in
   advance (tol0 `docs/LAWS.md` §10). Keep a HarfBuzz width for a
   missing glyph only for plain advances. Whole-line layout needs a
   reader result.

Start from the bar font's space and add justification stretch from
the line's own face and style. Recompute on face, size, kerning and
line changes. Preserve explicit space widths and **Font's**.

Check the substitute-face warning and skipped count. A missing glyph,
placeholder or failed placement proves no width. `report:true`
identifies the face and missing characters. `widthError` separates
failure from no fit. Measurements run in batches of 1,500 with visible
bars first.

## Which names fit

Set **Width tolerance** in the Text panel. The field starts at 0.7 px.
Clearing it on a selected bar sets 0 px. **Add Box** uses 3 px for
a blank field. The engine also uses 3 px for an absent tolerance.
Zero stays zero. A tighter setting caps the upper tolerance.
Compare widths directly to inclusive endpoints because subtracting
first can round a boundary out of range.

| Evidence | Limit |
|---|---|
| Exact unchanged OCR anchors | 0.3 px for two ⅛ px snaps plus 0.05 px rounding. With solved uncertainty and a page face use `slack + 0.05` up to 0.3 px. With `widthRule` and a page face but no `slack`, use 0.05 px. |
| Likely (two OCR anchors, at least one estimated) | Use **Width tolerance**. If `widthRule` fixes both ends of the unchanged bar, the grade becomes Exact and the pen limit applies. |
| PDF | Use the positive tolerance measured from visible words. |
| Loose printer spacing without line layout | 0.5 px. |
| Word grid | Use `widthHow.lineLimit` as supplied, typically 0.135 px at 96 dpi (0.10125 pt). With `widthHow.loose` (under 60% of clear lines fit), it is already doubled. Add no padding. |
| One anchor and one detected edge | At most 2 px wider, including at a margin. |

When `widthRule` is set, the reader returns the bar width plus
a signed offset. For the Word grid, the offset comes from the most
displaced visible letter after allowing for outliers. Other rules
scale the offset to the bar's tolerance. Keep the result even without
`lineLimit`. Do not add tracking. `widthHow.readings` covers alternate
spaces, fragments and dashes. `reads` identifies a fit relying on
one of them. Justification applies inside names too.

A shared start or justified end (`far`) can fix the missing side.
An implausible gap (`widthOpenSide`) replaces that anchor with ink
and removes exact status. `widthOpen` explains the missing evidence.
Use the same limit both ways for fixed edges or if the bar's
`x` or `w` has changed since refinement. Otherwise a narrower name can leave padding, even
without a refiner. Allow the greater of the upper tolerance and
0.4 em padding capped at 10 px. After six exact sides bordering
spaces or a left column, cap padding again at the largest measured
ink padding plus 1.5 px. An open margin has no minimum width.

## Page-pixel verdicts

`ocrTestHypothesis(box,name)` can check visible pixels after a width
change. Rank `consistent` ✓ first, untested names and `no-evidence` –
next, and `contradicted` ✗ last. Within each rank, prefer your own
names on digital pages, then pairs, fits and smaller offsets. Ties
remain possible.
Contradictions stay visible because the test rejected correct names
on 16 of 304 painted bars with edge evidence.

- **Green** means one candidate has support and all other fits
  conflict. **Amber** means uncertainty or a tie. Contradicted names
  are struck through and red when pinned. Pending labels are grey.
  Without a tester use the normal label colour.
- Known scan widths may label the best uncontradicted fit. Unknown
  widths, Word grids and unexplained printer spacing require unique
  pixel support. Align to the known edge. Digital pages, including
  manual bars with embedded text alone, automatically label only
  fitting user entries. A whole typed pair gets priority on both
  bars. Typing one half gives priority only to that single reading.
- A near miss fails the fit test but passes the wider tolerance.
  Only a `consistent` verdict can add it to the fits (dotted offset).
  With whole-line layout and exact pens (`laidIn`), keep it separate.
  Including near misses let names 1.3 px off count as fits. Neither
  of the two misses in 1,643 trials had pixel support.
- If no entries qualify, the panel still lists available near misses
  (`loose = true`), even with whole-line layout or no tester. Only a
  pin can put one of these suggestions on the page. Changing tolerance
  reuses widths and checks newly admitted names.

See the [pixel evidence plan](../redaction-refiner/pixel-evidence-plan.md)
in Recto for the limits of this test.

## Two bars, one name

Require refinement on both bars. On one row, each facing side must
have `blocked` set and no intervening word or punctuation. Allow a
gap up to 0.75 em or overlap up to 2.5 px.
Across rows, link an ending bar to a starting bar 0.5–1.8 bar heights
below. A column start counts as open here because a name can wrap.

Split at the space separating given and family names in either order.
Keep titles, initials and punctuation together. A visible comma
prevents splitting `{Last}, {First}`. Typed names split at the last
space. Single names and literal list strings cannot pair.

Try formats and aliases from either bar. Apply both gender filters
and each half's letter filter. Measure each half separately because
the gap between bars is unmeasured. A contradiction on either half
marks the pair `contradicted` but leaves it in the list. Support needs
two `consistent` verdicts. Other combinations give `no-evidence` unless
both halves are untested.

The partner appears grey beside each half. Pin or release both
together. Settings changes refresh both. Moving out of range or
deleting a partner releases the pair. Undo can restore it.

## Where it is developed

Edit `web/plugins/redaction_matching/`, `tests/plugins/redaction_matching/`
and `guide/plugins/redaction-matching/` in the separate `redaction-matching-rust`
repository. Recto holds copies at the same paths. Run `npm run serve`,
`npm test` and `npm run smoke` there to test the local plugin in Recto.
`npm run sync:recto` updates the copies and checks for edits in Recto first.

Keep `redaction-matching` as the JavaScript reference for
[parity tests](#tests). Change matching rules in Rust. Document any
deliberate difference [below](#differences-from-javascript).

### Add a list

Register a JSON array in `NAME_LISTS` in `api.js`. Literal strings
bypass formats. For people use `first` and `last` arrays with primary
spelling first. Businesses use a surname alone.

```json
{ "first": ["Edward", "Jay"], "middle": null, "last": ["Epstein"], "prefix": null,
  "nickname": null, "suffix": null, "gender": null, "email": [],
  "links": { "adress-book": "p17", "wiki": "EdwardEpstein" } }
```

Keep optional fields empty unless supported by the source.
`middle` accepts one or more spellings. `prefix`, `suffix` and
`nickname` take one value each. Record gender only from a clear
individual title, never a couple. Recognize `f`, `female`, `woman`,
`m`, `male` and `man`. Record a middle initial from alternate spellings.
Show incomplete addresses as cut off but exclude them from patterns
because truncated widths mislead. The matcher skips an entry whose `note` begins with `section heading`.

Use the existing `adress-book` spelling for page references and
`wiki` for section anchors (empty uses the first surname).
Other HTTP(S) values become links. Display other content as text
to prevent markup injection.

## The engine

Recto loads `engine.wasm` from the plugin folder. The Rust sources
stay in `redaction-matching-rust/engine/src/`. Look up a host call in
the corresponding module’s `dispatch`. For example, `getBoxMatchInfo`
uses `rank::match_info`.

| Module | What it decides or supplies |
|---|---|
| `entry`, `names` | List entries, spellings, filters and halves of paired names |
| `pattern` | Format trees, variants and pill edits |
| `link`, `fit` | Nearby bars, pairs, twins, anchors, padding, limits and grades |
| `place` | Visible text, document habits and suggested formats |
| `rank` | Fits, order, pins, label selection, visibility and colour |
| `jsstr`, `num`, `unicode`, `order` | JavaScript text, numbers, character classes and sorting |
| `api`, `abi`, `host` | Named calls, WebAssembly memory and views of the page |

`api.js` manages the panel, undo and drawing. It asks other plugins
to measure text and check pixels asynchronously. The engine neither
measures nor draws. It uses the supplied measurements to choose fits.

### Startup and errors

Wait for `rmEngineReady` to resolve to `true` before asking for matches.
Selection and list downloads can proceed earlier. The host retains
`state.namesData` for the refiner. `addCustomNames` and `setNameList`
save input for later. Measurements wait. Relabelling, `setBoxMatch`,
`cycleBoxMatch` and `scoreMatches` do nothing yet. Direct calls that
need the engine can throw.

The panel body stays `inert` during startup so a redraw cannot lose
input. On failure, a banner and the panel explain why. Typed text
stays in the field. There is no fallback matcher.

- A bad request returns an error. If a getter throws during a page
  read, `rmPull` saves the error. `rm` throws it after the call returns.
  Discard partial results and keep pins. An unreadable page is never
  evidence that a partner disappeared.
- Read pointers as unsigned (`>>> 0`) because addresses above 2 GiB
  can appear negative. Zero means allocation failed. Never write
  there. Failure to allocate a request, reply or page data fails the
  call and triggers a restart.
- After a trap, `rm` checks `rm_panic`, restarts from the compiled
  module and throws. Resend lists on demand. If the browser refuses
  immediate restart, `rm_reset` lets the old instance work until
  asynchronous replacement. Each trap costs stack space in that
  instance. The `fall` request tests recovery.

### Calls and cached results

`rm('fit_range', { bar })` sends JSON. The request carries `f` (call),
`a` (arguments), `ppp` (pixels per point) and optional `look` (batch)
and `me` (bar index). The reply contains `ok` or `err`. Keep the
positional arguments of the three numeric shortcuts in sync.

| Host | WebAssembly |
|---|---|
| `fitsRange` | `rm_fits` |
| `entryVerdict` | `rm_verdict` |
| `isPinned` | `rm_pinned` |

- `text_tool` owns boxes. Send a view of the current bar. The engine
  requests other bars, text or padding data through its only import,
  `rm.pull`. It can reuse a decoded list only while its bytes match.
  Send the current bar's index separately. The request uses zero-based
  `me`. A list reply uses one-based `beside`, with zero for no bar.
- `rmLook` groups synchronous calls so the same page data crosses
  once. For a document use `page_relations` and `all_facts`. Use
  `label_bar` unless a pin on either bar needs a separate lookup.
  A failed call or a change to a view starts a fresh look. Defer
  drawing until the end because rendering may change a box.
- Between batches, `rmBarRaw` detects in-place changes before reusing
  a view. `surnameHabit` versions pages so moving one bar requires
  recounting only its page. Share identical name and pair requests
  until a list changes. Clear the cache at 64 entries. Keep shared results read-only.
- The host keeps candidates in order and sends verdicts and widths.
  Rust returns indices. `rmPieces` packs doubles beside JSON and
  identifies each slice by `[offset, length]`. Text replies also carry
  positions as doubles. `rmHoldWidths` keeps the array until the first
  read of `box.widths`. That creates a writable name-to-pixel object
  for this bar alone. Subsequent edits to it must count.
- Reuse shaping only within a pass for the same strings and settings.
  Apply reader overrides to a copy. `rmYield` uses messages between
  bars and batches so the UI stays responsive without the browser’s
  4 ms delay for nested timers.

### Differences from JavaScript

For normal inputs both versions must return the same matches. Match JavaScript’s UTF-16
lengths, Unicode categories and whitespace (trim U+FEFF, keep U+0085).
Preserve `NaN` in extrema and signed zero in comparisons. `rmNum` sends
`'NaN'`, `'Infinity'`, `'-Infinity'` and `'-0'`. Rust can return `-0.0`.
Omit missing fields. In double arrays reserve `ABSENT_BITS` so a
missing width stays distinct from a measured `NaN`.

These cases can differ from the reference.

- Inherited keys such as `constructor` are unknown parts or verdicts.
  Accepting them as table entries could break formatting.
- Convert malformed page and list values with JavaScript-style
  `String` or `Number` where supported. Geometry requires numbers.
  Reject invalid typed arguments, such as a numeric spelling or an
  unknown case. An unreadable letter or unserializable `BigInt` can
  fail any request that reads the containing data.
- `rmWire` replaces lone surrogates with U+FFFD in each string.
  Halves in separate letter entries cannot rejoin. This can change
  heading detection, filters matching half a character and duplicate
  detection. Different halves and U+FFFD can become identical.
- Above 60 nested groups, keep the format’s text, count and error
  but omit the tree and pills to fit the JSON depth limit of 127.
  The panel can make at most 31 nested groups.
- Invalid paths, indices and missing nodes return `null` or an error
  without editing the tree. A drop at `NaN` uses the default position
  because JSON sends `null`. JavaScript put it first.
- In a list, `1e999` crosses as `null` and can become the name
  `"null"` instead of `"Infinity"`. An entry nested about 125 levels
  deep can fail to load.
- Only `ocr` and `embedded` boxes supply text. Untyped boxes no longer
  count by accident. Each `NaN` page gets a distinct token under
  `===`. JavaScript’s surname count grouped those pages together,
  letting bars or OCR on one suppress text on another.
- A repeated reference to the same box identifies the current bar
  only once. A second occurrence can count as a neighbour where
  JavaScript excluded both. Recto stores each box once.
- Only one engine call can run at a time. A getter that calls the
  engine during a page read can fail both calls.

## How it attaches

Keep `api.js` as one classic script. It loads before the viewer,
fetches the engine and lists via `assetURL` and uses `utbState.boxes`.
Guard optional providers. `state.namesData` and `state.customCandidates`
supply vocabulary. `state.candidates` supplies default readings.
Without refinement use raster bounds.

- `sidepanel:shown` switches panels. `document:source` refreshes
  the overview. `redaction:refined` updates automatic letter filters.
  Cancel old requests on `document:opening` and ignore removed boxes.
- Check page, position and size before accepting results. While
  dragging keep only plain advances. Recompute layout and pixels
  on release, undo and redo.
- Use `utbUndo.capture/commit` for settings or pins alone so undo
  retains newer geometry. Group typing per field, cycling and each
  bulk application. Keep separate measurement timers by bar and
  defaults. Undo after Apply to all restores the existing bars but
  keeps the new defaults for future bars. Lists, defaults and hidden names stay
  outside undo. Refresh on `utbUndo.onChange`.

### Functions available to other scripts

Recto calls `createNewRedaction`, `calculateWidthsForRedaction`,
`calculateAllWidths`, `selectRedaction`, `updateAllMatchesView`,
`renderCandidates` and `syncNameSettingsUI` by name. Keep their
signatures stable.

See [Startup and errors](#startup-and-errors) before calling other globals.

| Task | Functions |
|---|---|
| Check fit or a pair | `getBoxMatchInfo`, `getBoxMatches`, `fitRange`, `effectiveTolerance`, `linkFor`, `halfStrings` |
| Score, select or pin | `scoreMatches`, `shownMatch`, `setBoxMatch`, `cycleBoxMatch` |
| Apply filters | `matchesLetterFilter`, `matchesGenderFilter` |
| Parse and edit | `parseNamePattern` returns `{ tree, variants, error }`. `patternOfNameTree` writes the pattern back. |
| Generate names | `nameFromPattern` for one variant, `namesOfPattern` for all, `makeNames` for a bar's settings |
| Load and describe entries | `setNameList`, `nameEntryFull`, `nameEntryAlso`, `nameEntryLinks` |

## Tests

Run `npm test` for page controls, the engine, matching, undo and widths. Compare
both local lists in every installed face against Recto's HarfBuzz.
Run `npm run smoke -- --only startup` to check click versus drag,
bold spacing, near-miss pins and pill editing. Recto supplies fonts
and shaping. To remove this plugin, delete [the three folders](#where-it-is-developed)
and its row in Recto's `guide/plugins/README.md`. Reload the page.

### Check the engine and compare versions

In `redaction-matching-rust`, run `npm run test:engine` for native
tests with `MemHost`. Run `npm run build:engine` after Rust edits.
Cargo targets `wasm32-unknown-unknown`. Commit `engine.wasm` and
`engine.LICENSE.txt` with the sources. Recto needs no Rust toolchain.

`engine.test.mjs` checks the source stamp where the crate is present,
format defaults, malformed calls, cache invalidation, shared widths,
restarts, memory limits and numeric shortcuts. It compares character
classes and case across Unicode on a matching Node version, and
letter case against `text_tool` on the local lists.

Run `npm run parity` with the JavaScript checkout beside this one
or set `RM_JS`. Each side gets its own copy of the same inputs.
Keep missing values, `null`, `NaN` and signed zero distinct.
Run individual suites with `node tools/parity/run.mjs fit pattern`.

The comparisons include panel HTML, so a change to the panel's wording
must be made in both plugins.

| Suites | What they compare |
|---|---|
| `pattern`, `entry`, `place`, `rank` | Rust calls against the original JavaScript functions |
| `host` | Returned keys, order and edits to the caller’s tree |
| `names`, `fit`, `space`, `match` | Lists, formats, thresholds, spacing, links, rankings and pins |
| `flow`, `panel` | Whole documents after each action, including undo, with simulated providers and panel events |
| `wire` | Read errors, retained pins and recovery |

- Change seeded cases with `RM_SEED=3 npm run parity`. Try
  `RM_FUZZ=4 node tools/parity/flow.mjs 25` for four malformed
  variants per request. None may trap or alter later answers.
- `node tools/mutants.mjs fit --sample 30` builds 30 single changes
  in copies of the crate. Inspect survivors for equivalent behaviour
  or a gap in the checks. `RM_WASM` selects the binary under test.
- `npm run parity:app` opens each golden document in both versions
  in headless Chrome. Compare bars, labels, links, fits and panel
  after each action settles. Use `--control` for JavaScript on both
  sides. Keep the default digests. `--show` and the Node comparisons’
  `RM_SHOW=1` can expose private names and document text.

### Measure performance

Quote Chrome results. Node’s VM slows JavaScript global lookups and
overstates the gain. Run `node tools/bench-app.mjs` after setting up
Chrome and `puppeteer-core` as for smoke tests. The tool waits for
startup, warms up both plugins and alternates them. It keeps the best
of three runs in milliseconds. Synthetic bars, immediate widths and
no drawing or pixel tests isolate the matcher and host.

| JavaScript → Rust | a pass over every bar | every bar relabelled | names made again | the document read again after a bar moved |
| --- | --- | --- | --- | --- |
| 200 bars, 12 a page | 2,210 → 35 | 156 → 10 | 445 → 0.4 | |
| 1,000 bars, 12 a page | 11,684 → 177 | 742 → 51 | 2,362 → 4 | |
| 300 bars on one page | 3,455 → 191 | 266 → 14 | 659 → 1 | |
| 1,000 bars on one page | 11,913 → 1,837 | 811 → 54 | 2,163 → 3 | |
| 1,020 bars, 340 pages of text | 27,649 → 512 | 2,085 → 79 | 3,564 → 3 | 74 → 3.5 |

For a crowded page append `300 --per-page 300` or
`1000 --per-page 1000`. For the text report append
`1020 --per-page 3 --text --lines 13600`. A crowded page still
costs more per bar because measurement revisits its neighbours.
Timers took 70% of the JavaScript pass on 200 bars. On the five-bar
scan `EFTA00382083` the matcher took about 1% of the pass. Rendering and
pixel checks dominated.
