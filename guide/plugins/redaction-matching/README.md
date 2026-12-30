# Redaction Matching — `redaction_matching`

Matches candidate names against redaction bars by **measured width**, and
shows the result on the bar and in the *Name matching* panel. It owns that
right panel (the `#tools-sidebar` host, its toolbar toggle, CSS and wiring),
the name lists (`web/plugins/redaction_matching/*.json` + the names typed into
the panel), each bar's *formats* and filter, and the label each bar
shows. It does **not** detect bars — it matches against whatever `redaction`
boxes exist (from `ocr_tool`, or the Add-Box tool).

## Where it is developed

In a repository of its own, **`redaction-matching-rust`** (`../redaction-matching-rust`,
beside Recto — the arrangement tol0's engine has). Recto's
`web/plugins/redaction_matching/`, `tests/plugins/redaction_matching/` and
`guide/plugins/redaction-matching/` are verbatim copies of that repository's
folders at the same paths, synced in by its `npm run sync:recto`: change them
there, never in Recto — the sync refuses to overwrite a copy that was changed
in Recto. There, `npm run serve` is this site with the working copy in place of
Recto's (`tools/serve.mjs --plugin <folder>`). Both `npm test` and
`npm run smoke` use that checkout's code, lists and tests.

The matcher was JavaScript first (`redaction-matching`, whose `2f1b58f` this
plugin was imported from). That plugin is kept as what this one is compared
with: `npm run parity` runs the two side by side on the same inputs — names
made from the shipped lists, bars in every state a refiner leaves them in,
whole documents measured, judged, pinned and undone — and a difference is a bug
here or a decision said below.

## The engine

The matcher is a Rust crate (`engine/` in `redaction-matching-rust`) compiled
to WebAssembly: `engine.wasm` in the plugin's folder, fetched through
`assetURL` like the lists. `api.js` is its **host**.

| The engine (Rust) | The host (`api.js`) |
| --- | --- |
| the name lists, as read from their files | the page: `text_tool`'s boxes, the panel, the undo steps |
| formats: the tree, its variants, a name written, every pill edit (`pattern`) | measuring — HarfBuzz, a reader, the PDF: other plugins', asynchronous |
| an entry and what it says of its person (`entry`) | the pixel tests — another plugin's, asynchronous |
| the names a bar's settings make; the halves two bars share (`names`) | what is drawn, and when; which measurement is still wanted |
| rows, linked bars, twins (`link`) | every name and signature Recto calls |
| whose edges a bar has, the tolerance in force, the fit range, the grade (`fit`) | |
| the line beside a bar, the formats of its place, the document's habits (`place`) | |
| the readings that fit, their order, the one shown, whether it is written, its colour (`rank`) | |

The host decides nothing about names: a function of `api.js` that this
document names (`fitRange`, `getBoxMatchInfo`, `linkFor`, `settleField`, …)
asks the engine and puts the answer back into the page's objects. Where a rule
is named below by its JavaScript name, the rule itself is the engine's function
whose comment ends with that name, in the module the table gives: mostly the
same name in snake case (`pen_tolerance` for `penTolerance`), a shorter one
where the JavaScript name said more than the rule (`rank::match_info` for
`getBoxMatchInfo`, `names::letter_filter` for `matchesLetterFilter`).

**How the two talk.** The host asks by name, `rm('fit_range', { bar })`: a
request is JSON, an answer is JSON (`engine/src/abi.rs`; the comment over each
call in a module's `dispatch` is its contract). Three questions asked for every
name of every bar are plain numbers in and out instead, exports of their own
(`rm_fits`, `rm_verdict`, `rm_pinned`: `fitsRange`, `entryVerdict` and
`isPinned` call them, and the order of their arguments is the contract). These
shape the boundary:

- *The engine keeps no box.* The boxes are `text_tool`'s objects, and every
  other plugin changes them without a word — a refiner writes `refineInfo`, a
  drag moves a bar, Undo puts fields back. So a question carries a **view** of
  the one bar it is about (`rmBarView`: what the matcher reads of a box and
  nothing else), and whatever else the answer needs the engine **pulls** from
  the host while it works — the other bars of the page, the letters on a row,
  the document's bars for the padding its redactor leaves — and a bar's page
  only where the answer can turn on it: a link or a twin that is possible at
  all, the line beside the bar (which other bars cover). An answer is
  therefore always about the page as it is now.
- *A run of questions is one look at the page.* Labelling every bar, or
  drawing the panel, asks many questions between which nothing but `api.js`
  itself runs (`rmLook`). Such a run has a number, sent with each question
  (`look`), and under it the engine keeps what it pulled (`abi.rs`, *A look*):
  the page's bars, the padding census, a row's letters cross once a run and
  not once a bar. In a run about the whole document what can be asked of a page
  or of all of them at once is (`page_relations`, `all_facts`), and a label is
  one question (`label_bar`) — the several it is made of are asked only of a
  bar with a pin on it or on its partner. Nothing outlives its run: the next
  one has another number, a question that fails starts a new look, and so does
  the plugin's own hand on something a view is made of (`rmLookAgain`: a bar's
  old widths forgotten, its place found). What a run draws is drawn when it is
  over, because `renderBox` is `text_tool`'s and may change a box.

  From one run to the next, neither side writes or reads a page's bars twice
  for nothing: the host keeps a bar's written view while the bar reads the same
  (`rmBarRaw` — every value the view is made of, compared one by one, so a
  field set in place is seen), and the engine keeps a list it has read while
  the bytes it is handed are the same (`Kept`). Which bar a question is about
  goes beside those bytes, not in them (`beside`, or `me` with the question).
- *What is remembered was compared first, or cannot have changed.* The habits
  of the document (`surnameHabit`) add up over its pages, so each page is told
  to the engine with a number for the state it is in, a new one whenever a
  value its text is read from is another, and only a page with a new number is
  read (`place.rs`, `surname_habit`): a bar moved in a report of 340 pages is
  one page read. The names a question makes, and the halves two bars share, are
  kept by the question, word for word, until the engine is given another list
  (`rmKeptAnswer`); bars that ask the same share the answer, and nobody writes
  on it. In one pass over the bars the shaper is asked once for the same
  strings in the same face, size and case (`rmMeasure`, `pass.shaped`).
- *The names stay in the host, and a bar's widths are numbers.* A bar's
  candidates are a list in `api.js` (`barNames`, as `box.candidates`); the
  engine is told what was measured for each, in their order — the widths as
  plain doubles beside the request, the page's verdicts — and answers with
  their places in that list. A measurement leaves them on the bar as those
  doubles (`rmHoldWidths`), and `box.widths` as a property that makes the
  object, name → px, the moment somebody reads it. From then on the bar has
  that object and nothing else: what is written on it counts, as it always
  did. What nobody has seen nobody has changed, so the doubles need no
  comparing — looking three thousand names up in an object, for every bar each
  time it was labelled, had been half of what a label cost.
- *A pass does not wait for the clock.* It gives the page a turn after every
  bar, by a message to itself (`rmYield`): a timer set by a timer is held back
  4 ms by the browser, and two thirds of a pass was that wait.

- *Numbers are JavaScript's.* A tolerance that is `NaN`, a range that is open
  to `Infinity`, a width that was never measured are three different things to
  the matcher, and JSON says none of them: they cross as the words `'NaN'`,
  `'Infinity'`, `'-Infinity'`, and "not there" as nothing (among the doubles,
  as one NaN that no arithmetic produces). A zero keeps its sign both ways
  (`'-0'`): a page writes `(-0).toFixed(2)` as "-0.00".

**How long it takes.** Measured in Chrome beside the JavaScript plugin
(`node tools/bench-app.mjs`, whose header says how), in ms, JavaScript → here;
a shaper that answers at once stands in for HarfBuzz and no reader is on the
page, so this is the matcher and its host alone:

| | a pass over every bar | every bar relabelled | names made again | the document read again after a bar moved |
| --- | --- | --- | --- | --- |
| 200 bars, 12 a page | 2,210 → 35 | 156 → 10 | 445 → 0.4 | |
| 1,000 bars, 12 a page | 11,684 → 177 | 742 → 51 | 2,362 → 4 | |
| 300 bars on one page | 3,455 → 191 | 266 → 14 | 659 → 1 | |
| 1,000 bars on one page | 11,913 → 1,837 | 811 → 54 | 2,163 → 3 | |
| 1,020 bars, 340 pages of text | 27,649 → 512 | 2,085 → 79 | 3,564 → 3 | 74 → 3.5 |

Of the JavaScript's pass over 200 bars, 70 % is waiting for the browser's timer
(after every bar, and every 1,500 names). What still grows faster than
the bars is a pass over one page that holds a thousand: each bar is measured by
itself, and each time the page's bars are looked at again; no page is known to
hold so many. On a scanned document the matcher is not what takes the time: of a
pass over EFTA00382083's five bars it is about a hundredth, and the reader's
rendering and pixel tests (`ocr_tool`) are the rest.

**A name must not fit a bar in one language and miss it in the other.** The
lists, the suites and the plugin this one is held to were written against
JavaScript's strings, so the engine keeps to them (`jsstr`, `num`): `trim()`
takes off U+FEFF and leaves U+0085; a letter is Unicode's category *Letter*
(`\p{L}` — not Rust's *Alphabetic*; the classes are generated from Node,
`tools/gen-unicode.mjs`); a length counts UTF-16 units; `Math.min` keeps a NaN.
Each regular expression of the JavaScript is ported by hand. `engine.test.mjs`
holds the engine to the JavaScript it runs beside for every character of
Unicode, and its Letter case to `text_tool`'s for every name of the lists.

**Until the engine is there.** It is fetched when `api.js` runs and is there a
moment later (`rmEngineReady`). Until then nothing is asked: the panel is drawn
and the lists' names are read once it is, and its body takes no input until
then (`inert`: a letter typed into the filter or a name entered could not be
acted on, and would be lost when the panel is drawn); a measurement Recto asks
for waits for it; a relabel does nothing (there is nothing measured yet). What
needs no matcher goes on at once: a bar is selected, and a list's file is
fetched and kept (`state.namesData`, which a refiner reads). The other
functions the plugin exposes (*Others it exposes*, below) ask the matcher, and
so they throw — *the matching engine is not loaded yet*, or why it never was —
until `rmEngineReady` has resolved `true`, where the JavaScript answered as
soon as its script had run (`setBoxMatch`, `cycleBoxMatch` and `scoreMatches`
do nothing instead). `addCustomNames` and `setNameList` do not throw: they
keep the names and the file they are handed, and the engine reads them when
it comes. Nothing in Recto calls any of them. If the engine cannot be had —
the file is missing, the browser has no WebAssembly — the page says so in a
banner and in the panel, no name is compared and a typed name stays in its
field: there is no second matcher to fall back on, and none to drift from this
one.

**Should it fall over.** A trap in WebAssembly gives back neither the stack the
call stood on nor what it had taken, so the host does not go on with a fallen
engine: `rm()` reads why it fell (`rm_panic`), starts a new engine from the
same compiled module (`rmEngineRestart`), and throws for that one question.
What the engine held is the lists, and the host sends them again when they are
next asked for. Where a browser will not start an engine at once (a limit on
what the main thread may start), the fallen one goes on, the call it stood in
forgotten (`rm_reset`), until one started in the browser's own time takes its
place: every fall costs it stack it never gets back. No input is known that
makes it fall: every question a document's flow asks is asked again bent
(`RM_FUZZ`), and the suite asks each one malformed — so the engine has one
question that falls on purpose (`fall`), by which the suite sees all of this.

A page that cannot be read is not an empty page. Where the engine cannot read
what the host answered, the question fails in words (`abi.rs`, `unread`); where
the host cannot read the page while the engine asks — reading a box throws —
`rmPull` does not throw through the engine's frames, which would be its fall,
but keeps what was thrown, and `rm()` throws it once the call is back, as the
JavaScript threw it: nothing is made of the half that was read, and a pinned
pair is not unpinned for it (`tools/parity/wire.mjs`). An address in the
engine's memory is unsigned (`>>> 0`: WebAssembly hands it over signed,
negative past 2 GiB), and 0 is no address: where the engine has no room for a
question, for its answer or for what the page answers, nothing is written, a
new engine is started as after a trap, and the question throws.

**Building it.** `npm run build:engine` (`tools/build-engine.mjs`: `cargo build`
for `wasm32-unknown-unknown`, the `.wasm` copied into the plugin). No bindings
generator and no post-processor; two dependencies, `serde` and `serde_json`
(and what those two bring: their licences go with the engine as
`engine.LICENSE.txt`, written again with every build). The
`.wasm` is committed beside its sources — Recto has no Rust — and carries a
stamp of them: `engine.test.mjs` fails one that was left behind. `cargo test`
runs the engine natively against a document held in memory (`host::MemHost`).

**Where the Rust differs from the JavaScript, on purpose.** Nowhere on what a
page, a list or the panel can hand the matcher as Recto makes them. The
differences are at the edges, where the JavaScript went wrong by accident or
the wire between the two halves cannot carry what JavaScript can hold; each is
written where it is made (the module's own comment) and left out of, or
compared as such in, the comparison of its module:

- `{constructor}` in a pattern found something in the JavaScript's table of
  parts (an inherited property) and made a format that threw when used; here
  it is *not a part of a name*, like any other unknown word. So with a verdict
  whose word is such a name: it is a word the tester never said.
- A value that is not what its place asks for — a number where a name stands,
  a string where a width or a tolerance does, a list where a title does — made
  the JavaScript throw, compare text with numbers or join two numbers as text;
  the engine reads it as JavaScript's own `String()` or `Number()` would and
  carries on. (A bar's geometry is numbers: a bar without an `x` is no bar.)
  That is of what a page and a list hold. What a caller hands a function of
  `api.js` as an argument is the wire's own type: a spelling whose name is no
  text (`nameFromPattern`, `namesOfPattern`), a line that is none
  (`barField`), a case that is none of the three (`nameAltOf`) — which the
  JavaScript wrote out as it came, "5 Quinn" — the engine refuses in words
  (`arguments: invalid type …`). The plugin itself never asks so. And what
  the host cannot write for the engine at all — a hole where a line's letter
  should be, a `BigInt` where a number stands — fails every question that
  pulls it, with what reading it threw: the JavaScript threw where it read
  it, and went on where its rule did not look.
- Half a surrogate pair in a string (a letter a PDF's font map names by one
  half; a reader's letter cut out of a pair) is text like any other to
  JavaScript. JSON cannot carry it, so it crosses to the engine as U+FFFD
  (`rmWire`) — no letter, no digit, no space, one unit long, as the half was.
  Of a half that stands alone nothing is decided differently; a name that held
  one comes back with U+FFFD in its place. But each string crosses by itself,
  and every half is the same U+FFFD: two halves that are two letters of a line
  (two entries of `baseCharPositions`) are one letter to the JavaScript, which
  joins the line, and no letter here (a heading where the letter was a small
  one); a starts-with or ends-with filter that is half of a name's first or
  last letter matches that name in the JavaScript, which compares units, and
  not here; and texts that differ only in which half they hold, or in a half
  against U+FFFD itself, are one text here (one typed name, one filter). None
  of the three is known from a document: the shipped lists hold no letter
  outside the BMP, and a reader that cuts a pair leaves one half and a space.
- A format whose groups nest deeper than 60 keeps its words, its count and its
  error ("It makes 62 variants, at most 32 …"), but has no tree, and so no
  pills: a tree is sent to and fro by recursion and JSON is read 127 levels
  deep. A format the panel can make is at most 31 groups deep.
- Where a caller hands over a place that names nothing — a step back beyond a
  list's start, a path or an index that is no whole number, a node that is not
  there to move — the JavaScript threw a `TypeError`, left holes in the tree
  or wrote the word *undefined* into a name. The engine answers "nowhere"
  (`null`) or refuses in words, and changes nothing — but for a part dropped at
  `NaN`, which JSON carries as "no place given": it goes where a part usually
  goes (the JavaScript put it first and answered a path of `NaN`). The panel
  never asks so.
- What JSON cannot carry at all reaches the engine as nothing: a number in a
  list file that is no number (`1e999`) is `null` on the wire and the name
  "null" where the JavaScript read "Infinity"; a list nested some 125 deep
  inside an entry is refused. A list file holds names.
- A box with no type at all was read as text by an accident of
  `['ocr', 'embedded'].find(…)` where a row had no letters; the host hands the
  engine a reader's and the PDF's boxes only. `text_tool` gives every box a
  type.
- A page is told to the engine as a token, and two boxes are on one page
  where the host's `===` says so (`rmPageToken`): a `page` that is `NaN` is no
  page twice. The JavaScript's `readSurnames` alone grouped boxes by page in a
  `Set` and a `Map`, to which every `NaN` is one page: there a reader's line
  of "page NaN" kept the PDF's own lines of it from being read, and its bars
  hid the letters under them; here neither does. `text_tool` gives every box
  a page number.
- Which bar a question is about goes beside a list's bytes as one place
  (`beside`). A list that holds the same box twice — the page's own, or one
  handed to `barLine` — has it as the bar once and as a neighbour the second
  time (a ■ in its own line), where the JavaScript's `b !== box` left out
  both. `text_tool` holds a box once.
- One question crosses at a time. A box that asks the plugin something while
  the engine reads it (a getter that calls `parseNamePattern`) was answered by
  the JavaScript; here the inner question is refused in words (*a call is in
  progress*), and with it the one it interrupted. Recto's boxes are plain
  objects.

## Lists — what names there are

A bar is compared with the names of every list that is **on**. The lists are
the whole document's:

| List | File | On at start |
| --- | --- | --- |
| People | `names.json` — 2,439 people, with their aliases, titles, suffixes, nicknames, and a middle initial, gender, e-mail addresses and links where known | yes |
| Businesses | `contacts-businesses.json` — the businesses of the contacts book, with a note and their page | no |
| Your names | typed or pasted into the panel | yes |

A shipped list is a JSON array in the plugin's folder, fetched through
`assetURL` (so its URL carries the file's hash), declared by one line of
`NAME_LISTS` in `api.js`. An entry is either an object or a **plain string**,
which every format writes as it stands (an e-mail address list is a file of
strings and a line in `NAME_LISTS`):

```json
{ "first": ["Edward", "Jay"], "middle": null, "last": ["Epstein"], "prefix": null,
  "nickname": null, "suffix": null, "gender": null, "email": [],
  "links": { "adress-book": "p17", "wiki": "EdwardEpstein" } }
```

- `first`, `last` — a person's first spelling is their own, the others are
  aliases; a business is a `last` alone.
- `middle` — a middle name or initial (a string, or several spellings).
- `prefix`, `suffix`, `nickname` — one each, or null.
- `gender` — `"f"` or `"m"` (`female` / `woman`, `male` / `man` read the
  same); any other value counts as *not recorded*, as null does.
- `email` — the person's addresses. One cut off where the list was read
  (`jcayne@`, `katieford@fordmanagement.` — no domain ending after the @) is
  written by no format: measured short, it could fit a bar the real address
  would not. The ℹ card shows it, marked *cut off* (68 in `names.json`).
- `note` — shown in the ℹ card (a business's address, number or contact). An
  entry whose note says it is a *section heading* (BRAZIL, MEDICAL — the
  contacts book's headings) is not a name and is skipped.
- `links` — where the entry was read and where to read more, shown in the ℹ
  card. `"adress-book": "p17"` (spelled so in the lists) is the page of the
  address book, linked to that page of its PDF
  ([Jeffrey Epstein's Little Black Book](https://archive.unbarpdf.com/other/Jeffrey%20Epstein%27s%20Little%20Black%20Book.pdf),
  `#page=17`; `NAME_ADDRESS_BOOK` in the engine's `entry`). `"wiki"` marks a section of Wikipedia's
  [List of people named in the Epstein files](https://en.wikipedia.org/wiki/List_of_people_named_in_the_Epstein_files):
  its anchor is the value, or the entry's first last name when the value is
  empty (`"wiki": ""` on Dershowitz → `#Dershowitz`; `"EdwardEpstein"`,
  `"Mountbatten-Windsor"`, `"Bill_Gates"` where the section's anchor is not the
  last name). Any other key shows its value: an http(s) address as a link,
  anything else as text.

Every field but `first` and `last` may be missing, null or empty. In
`names.json` they are filled only where the list itself says so: a **gender**
from a title that gives one (Mr, Ms, Mrs, Miss, Sir, Lady, Lord, Prince,
Princess, Duke, Duchess, Earl, Baron, Baroness, Viscount, Viscountess,
Marquess, Sheikh, Sultan, Señor) on an entry of one person — 91 of them; an
entry for a couple (*Sir* over "Anthony" and "Carole" Bamford) is left
without one — and a **middle initial** where a spelling of the first name
writes it beside the plain one ("Jeffrey" and "Jeffrey E.": 23). 412 entries
have e-mail addresses, 1,880 their address-book page and 169 a Wikipedia
section; every business has its page. The Names section says, per list, how
many entries record a gender, a middle name, an e-mail address.

Your names come one per line or comma-separated (a comma is always a
separator). A typed name is a person: its last word is the last name and the
words before it the first (`Lex Wexner`; `Ghislaine de Rothschild` is first
`Ghislaine de`, last `Rothschild`); one word is a name of its own; anything
with an `@` is written as typed. Adding a name switches Your names on.

The eye button on a fitting name **hides** the entry behind it from every
bar — a whole person, with all their spellings, and every entry that writes
the same reading (`names.json` holds a few people twice or three times; a
two-bar reading hid only the first); a typed name simply leaves Your names.
*Show again* (Names section) brings the hidden back. Pasting is linear: 60,000
names go in in a fraction of a second.

`state.namesData` holds every entry of the shipped lists as the files have
them, and `state.customCandidates` Your names as typed: a refiner reads both
as a vocabulary (a name beside a bar is a whole word). `state.candidates` is
what a new bar would be compared with — `embedded_text_viewer`'s capitals
test reads it.

## Formats — how a bar writes a name

A **format** is a pattern of a name's parts and the characters between them.
A part is written the way it comes out:

| Pattern | Sarah Kellen | Aspen Club (a business) |
| --- | --- | --- |
| `{First} {Last}` | Sarah Kellen | Aspen Club |
| `{LAST}, {First}` | KELLEN, Sarah | ASPEN CLUB |
| `{F}. {Last}` | S. Kellen | Aspen Club |
| `{first}.{last}` | sarah.kellen | aspen club |
| `{Title} {Last}` | *(none — no title)* | *(none)* |

| Part | Writes |
| --- | --- |
| `{First}` `{Middle}` `{Last}` | the names as the list spells them |
| `{F}` `{M}` `{L}` | their initials |
| `{Nick}` | the nickname |
| `{Title}` `{Suffix}` | the list's `prefix` and `suffix` |
| `{Mr}` | *Mr* for an entry recorded as a man |
| `{Ms}` `{Mrs}` `{Miss}` | *Ms*, *Mrs*, *Miss* for an entry recorded as a woman |
| `{Email}` `{User}` `{Domain}` | an address, the part before its @, the part after it |

A part in capitals comes out in capitals (`{LAST}`), in lowercase in
lowercase (`{last}`), otherwise as the list has it; an initial is a capital
unless it is written `{f}`. Every part but the first and last name exists for
some entries only, and a format that asks for one writes **nothing** for an
entry without it. A missing first or last name drops out together with the
characters before it, so an entry with one name (a business, `Abby`) reads
the same under every format — but never as a lone initial. Every other
character stands as typed; a `\` writes the sign after it as it stands (`\[`,
`\{`, `\|`, `\\`).

Two signs make one pattern several, the way a regular expression matches
several strings — here, though, every string is **made** and measured:

| Pattern | Makes |
| --- | --- |
| `{First}[ {M}.] {Last}` — `[ … ]` is optional | Jeffrey Epstein, Jeffrey E. Epstein |
| `[{Title} ]{First} {Last}` | Abdul Alianizi, Dr Abdul Alianizi |
| `{First\|Nick} {Last}` — `{A\|B}` is either part | Dara Gehringer, Preece Gehringer |
| `{First\|F.} {Last}` — each choice with text of its own | Sarah Kellen, S. Kellen |
| `{Mr\|Ms}. {Last}` | Mr. … for the men, Ms. … for the women |

The pattern is read into a tree (text, parts with their choices, optional
groups, which nest) and spelt out into its **variants**, plain patterns of the
first kind; each writes its names, and the format's names are all of theirs.
A pattern of more than 32 variants is refused (*make it two formats*): every
name is measured, and a few choices multiply quickly. A middle name is not
written twice: under `{First} {M}. {Last}` the spelling "Jeffrey E." (which
writes it already) makes nothing, and "Jeffrey" makes *Jeffrey E. Epstein*.

A bar can have **several formats on**; its names are all of theirs. *Every
spelling of first / last names* (on by default) takes every alias a person has
— the memos write `Lex Wexner` and `Adriana Mucinska`, second aliases in the
list, and a name the list holds but never generates is a bar the page pixels
are never asked about.

Formats belong to **each bar** (`box.nameSettings`): a new bar starts with a
copy of the defaults, which the panel edits while no bar is selected; *Apply
to all bars* gives every bar — and every new one — the selected bar's formats
and spellings.

### Formats from the bar's place

What stands beside a bar says what it hides, so a bar whose place is known starts
with the formats of that place instead of the defaults (`barField`, `NAME_FIELDS`):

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

A heading needs five visible capitals across the line, or four with a digit.
A lowercase letter anywhere on the line or a colon just before the bar rules
it out. A lone `FBI` is too short.

For the narrow-bar count, the matcher uses bars with two exact anchors, excluding
linked pairs and bars whose line already specifies a format. A bar is narrow
below 3.5 em (4.5 em in capitals). If the document shows a pattern of surnames,
that pattern takes precedence even on the narrow bars themselves.

The matcher also looks for surnames in all capitals after a mixed-case first
name, with or without a middle initial (`Ada QUINN`, `Ada E. QUINN`). When
it sees this at least three times and at least twice as often as the usual
spelling, it uses `{LAST}` for `{Last}` in the inferred formats.

Which formats a place gets was counted on the open text of 15,000 documents: 89 %
of what stands between `<` and `>` is an address, 93 % of what follows a title is
one word; in a line of capitals 12 names of 24 were in capitals too, 10 were not. The
third row is how a mailer writes an address that has no name
(`"a@b.org" <a@b.org>`): two exact bars whose widths agree to 0.3 px. The two hide
one text, so only an address that fits both is a fit on either (`twinBar`). A header
that writes one correspondent so may write the other so too: where To is an address
twice, From's quotes held an address in 4 of 16 mails and a name in 5; where To has a
name, an address in none of 101. Both are tried there (`headerNamesByAddress`).

The matcher reads the text boxes on the bar's row, preferring a reader's text
to the PDF's own. Both `barLine` and the document's surname counts exclude
letters whose centres fall under a bar. A covered stretch separates the words
on either side. When a span overlaps a bar and has no letter positions, the
matcher leaves the whole span out of those counts. The document's text is read
for its surnames once, and again when a list, a line or a bar changes.
The place is asked again before each measurement (`settleField`), as a line may be
read after its bar was found. The Format section says where the formats come from.
A format somebody sets — on the bar, on the defaults, or with *Apply to all bars* —
always wins, and the place is not asked again (`nameSettings.own`).

### The pill editor

A format opens as **pills on a track**, one per part of its tree, coloured by
what they are — a name (blue), a title (violet), an e-mail address (green),
text (grey, its spaces shown as ␣) — with a dashed frame around what is
optional (its **?** makes it required again):

- **Click** a pill for its controls. A part has one row per choice — which
  part, its case (**Aa** as written, **AA** capitals, **aa** lowercase; an
  initial **A** or **a**), a full stop after it — and *+ or another part* adds a choice (after
  First comes Nickname, after Mr comes Ms). Text has one click for the usual
  separators (␣ `,␣` `,` `.` `.␣` `_` `-` `@`) and a field for anything else.
  Clearing the field immediately removes the text from the pattern. Type a
  replacement in the same field or press Escape to leave it empty.
  Both have *Optional*, ← →
  (a part changes places with the next part, the text between staying where it
  is), and remove (a part goes with the text after it, or — last — the text
  before it, so what stood around it still reads). Escape closes them.
- **Drag** a part or optional group to the caret to reorder the parts, or
  onto the middle of another part to swap the two. Both keep the separators
  in place. Drag a text pill to move the separator itself. Touch works too.
- **The palette** under the track adds First, Middle, Last, Title, Suffix,
  Mr / Ms, E-mail or Text — at a click where it usually goes (a title first,
  the middle initial after the first name, the rest last), or dragged to
  where it should. A part only some entries have comes **optional**, with its
  separator, beside other parts — `+ Middle` on `{First} {Last}` makes
  `{First}[ {M.}] {Last}` — so the format still writes everyone else.
- Under it: up to three **examples** (the first person each variant can
  write, the richest first) and **how many names** the format makes for the
  bar, through its filter and in its letter case; past 20,000 the count warns
  that measuring will take a while. The Format section's head line gives the
  bar's total.

*Type a pattern* is the same format as text. Typing redraws the pills at each
keystroke that leaves the pattern readable (an error says what is wrong and
the format keeps its last good pattern); a change made with the pills writes
the pattern again.

**Letter case** in Recto's Text panel (its Redaction match section; text_tool's `box.uppercase`, per bar)
applies *on top of* the format — leave it at *As typed* and the format
decides; the panel shows a chip while it is set (`embedded_text_viewer` sets
it to capitals when the bar's line writes its other names that way). The
hypothesis tester and the page-face widths apply it the same way, so all
three see the same string.
Formats and aliases that produce the same text after applying letter case
count as one reading. The matcher keeps every list entry behind it. It merges
two pair readings only if they display the same text on both bars.

Each bar also has a **filter**, its own (*Apply to all bars* leaves it be):

- **Starts with / ends with** — one or more letters, case-insensitive, on the
  name as written (so under `{LAST}, {First}` the start is the last name's).
  A refiner that finds a letter of the hidden name sticking out of the bar
  fills it for that bar through the `redaction:refined` event (*seen* in the
  Filter summary). A later reading can replace or clear either automatic
  filter. Typing or clearing a field by hand keeps that field under user control.
- **Gender** — *Women*, *Men*, *Not recorded*, all on at first: which entries
  the bar's names come from. A typed name, a plain-string entry and most of
  `names.json` have no gender recorded, so turning *Not recorded* off leaves
  few names; the context of a bar ("she", "his wife") is what the filter is
  for.

Typing a pattern or letter filter starts a short delay before measurement.
Each bar and the defaults have their own timer, so switching bars while
typing leaves the edit with the bar it belongs to.

What somebody does to a bar here — its formats and spellings, its filter, a
pinned name — is a step on `text_tool`'s undo stack (`rmStep`), as a change in
the Text panel is. The Undo of a drag puts back every field a bar had, so a
format set after it would otherwise go with it, and Redo would not return it.
The panel's own steps hold the settings or the pin alone: a bar can be pinned
before its page is read, and keeps the edges, the face and the letters found
since when the pin is undone. Typing in one field is one step, and so is
stepping through the names with `[` and `]`. *Apply to all bars* is one step
too: Undo gives every bar its own formats back and leaves the defaults for new
bars. The defaults, the lists and the hidden names belong to no bar and are not
on the stack.

## Widths

Widths come from HarfBuzz in the browser — `text_tool`'s
`Shaping.widths(request)` (`web/plugins/text_tool/shaping.js`, HarfBuzz as
WebAssembly), called behind a `typeof Shaping !== 'undefined'` guard, so
without `text_tool` nothing is measured and nothing throws. It is the same
deterministic shaper `text_tool` draws with; measuring with the browser's own
`getBBox()` instead reports fallback-font metrics until the page font has
laid out, and the same name then measures a few pixels wider on some loads
than on others. Names are measured in the **bar's own face, size and style** — a detected bar adopts them from the text line it is
connected to (`embedded_text_viewer`'s connect step prefers a line the reader
certified, whose size is measured from the glyphs, over the embedded layer's;
where the reader failed on the row, the layer is the reference) —
resolved through the font catalogue (`family` / `bold` / `italic`), with the
bar's kerning, letter case and space-width settings applied, and **without
ligatures** (`ligatures: false`): a producer that set none — Word, by
default — laid `Groff` at f + f, and HarfBuzz's `ff` / `tt` ligatures would
put such a name half a pixel short of its bar, outside the pen lattice
(*Lesley Groff* and *Richard Barnett* on the memo).

With **Add Box**, the bar inherits the font, size, bold and italic settings
of the span nearest the click. This matters on a line with several styles.
The bar uses the Text panel's width tolerance, including an explicit zero.
If the control is missing or empty, the tolerance defaults to 3 px.

When a reader has read the bar's row, the optional seam
**`window.ocrMeasureWidths(box, strings)`** (`ocr_tool`, over the reader's
glyph set) lays the strings out in the face that actually drew the page, and
those widths replace the HarfBuzz ones; the width's tooltip names the set
(`measured in the page's own face (calibri102mid_1024)`). When the reader
measures plain advances, a string the set cannot draw keeps its HarfBuzz
width. The two agree to the font unit on the
memos; they differ where a document was set in another build of the face
(tol0 LAWS §6).

Before either, the optional seam **`window.pdfMeasureWidths(box, strings)`** answers for a
bar of a digital PDF whose edges the file itself gives (`refineInfo.source: 'pdf'`):
`{ widths, face, lacking }`, the names in the letter widths of the font the PDF carries.
Nothing else is then asked, the bar is graded *Exact*, and `refineInfo.tolerance` says how
far the page's own words stray from their font. The bar's **Bold** and *Italic* switches
choose the style. A name with a letter that font lacks is not compared, and counted.

On a digital page the user's own names come first among those that fit, and are written on
the bar. A two-bar reading gets that priority on both bars when **Your names**
supplied the whole pair, even if another list supplied it too. Typing only
one half gives priority to that single reading alone.

**What could not be measured is never a width.** The shaper is asked to
report (`report: true`): the face it measured with, and the characters each
name has no glyph for. A name it gave no width, or one with a character the
face lacks (`王小明` in Times "fitted" at its placeholder glyph's 37.34 px), is
not compared — the panel says how many. It counts the names a reader could not
lay into the bar's line the same way (its glyph set may hold no *é*). A face
that stands in for the bar's (`Garamond` is not installed, `Nimbus Mono PS` has
no bold) gets a warning
chip, `≈ Times New Roman`, and the width's tooltip says why; the page's own
face, where a reader measured, needs none. When nothing could be measured at
all — a font that failed to load — the panel says so with the reason
(`box.widthError`), never *No name fits*; a bar not measured yet says
*Measuring…* and is measured. The shaper takes the names in batches of 1,500
and every bar's pass a task of its own, the shown page's bars first, so the
page answers while a document's bars are measured.

**The space inside a name** (`settleSpaceWidth`) starts with the natural
space of the bar's font. The matcher measures the line's natural space
with its bold and italic settings and adds any stretch from justification
to the bar's space. On a regular Verdana line with no stretch, a bold bar
uses the bold face's 5.469 px space. The matcher repeats this calculation
when the bar's face, size, line or kerning changes. A space set by hand
in the Text panel stays, and so does *Font's*, ticked on a bar whose space had
been settled.

## Which names fit

A name fits when its measured width lies within the bar's **fit range**:

- **Over** (wider than the bar): the tolerance in force. That is the *Width
  tolerance* in Recto's Text panel (Redaction match), unless a refiner has marked the bar
  **pen-exact** — both edges derived from the reader's ¼-px OCR pens
  (`box.refineInfo.exact`, and the bar not moved since) — in which case it is
  `±0.3 px`, two ⅛-px lattice snaps; a tighter field still wins. Where the refiner
  solved both anchors from the neighbours' whole words, it says what they leave
  open (`box.refineInfo.slack`), and for names measured in the page's own face
  that slack and 0.05 px for rounding is the tolerance (`penTolerance`): often
  ±0.1 px, up to ±0.3 between two lone marks. The bar's chip shows which
  (`±0.1 px · pens` / `±0.3 px · pens` / `±3 px`). Where a printer's grid moved the
  page's letters (a document Word printed to a PDF), names are laid into the line
  and allowed ±0.05 px on top of what the letters leave; a line that cannot be laid
  gives ±0.5 px, since a plain width is off by up to that there.
  On a page laid in whole lines the reader does not measure a width at all: it
  lays each name into the bar's line, by the rule the page's producer laid it
  with, and a name fits when one start puts every letter on both sides of the
  bar on its pen (`box.widthRule` names the rule; Recto's
  `guide/plugins/ocr-tool/README.md`, "a bar as a hole in its line"). Whenever
  the reader returns a `rule`, each width is the bar's width plus a signed
  offset. The matcher uses it unchanged, without adding letter spacing, and
  skips names the reader could not lay out. This holds even when the reader
  supplies no `lineLimit`.

  **When Word saved the PDF on a printer grid**, the reader gives the final
  limit (`widthHow.lineLimit`), 0.10125 pt or 0.135 px at 96 dpi, and twice that
  where most open lines of the document do not come back (`widthHow.loose`, which
  the panel says). Each width
  is the bar width plus the signed error of the furthest visible letter.
  The matcher adds no rounding or margin allowance. A tighter user field
  still wins. Other producers retain their rounding allowance of 0.05 px.
  A bar whose names were laid so is judged to the pens (`penExact`) even where
  the refiner's own verdict is not exact because it had to guess what stands
  beside the name — a second space the black asked for, the rest of a word the
  bar may hide, a dash that may be set tight or spaced. The reader lays each
  name every such way (`box.widthHow.readings`; `reads` says by which a name
  fits where not by the first) and the letters on both sides decide. On a
  justified line (`widthHow.justified`) the spaces are the line's own, found
  with the start, and a name's own spaces count as such. The padding a document
  shows (`seenPadding`) is still taken only from bars whose anchors are exact
  (`exactAnchors`).
  With **a pen on one side and the black on the other**, a name may be wider
  than the bar by 2 px at most, whatever the field says (`INK_OVER_PX`): the
  bar is measured from that pen to the black's edge, and the black covers the
  name (on 490 such bars with a known text the right one was at most 0.53 px
  wider). A side that runs to the margin is the black's like any other.
  **Letters on one side only** can be as good as two: where the reader's
  `ocrMeasureWidths` returns `far`, the bar's paragraph gave the line's other end
  (a justified line is filled up to its edge, a line starts where its paragraph's
  lines do), each name was laid into that line, and the bar is judged to the pens
  on both sides (`box.widthHow.far`).
- **Under** (narrower than the bar): the same, unless an edge is the
  **detector's** — no reader pen on that side (a line end, a bar bounded by a
  sibling bar, an edge the ink held against a word a tab stop away, or beside
  a letter too little of which shows to be sure of it (`reason: 'unproven'`) —
  `refineInfo.left/right.kind === 'ink'` — or no refiner at all) — in which
  case the bar ends where the black box ends, and the redactor drew that box
  with room to spare (4.4 px past *BLEDSOE* on the reference page). Then a
  name may be narrower by up to 0.4 em, capped at 10 px — or by **the padding
  this redactor leaves**, where the document shows it (`seenPadding`): on its
  bars whose two edges are pens, the black's edges against them say how much
  room was left (sides with a space only; a mark that touches the name is
  where the redactor stopped). Once six such sides are seen, the padding is
  the widest of them and a pixel and a half. The redactions in the corpus this
  was measured on are tight — half a pixel in the median — so a bar at a
  line's end there is nearly as good as one between two words. A side whose
  ink reaches the text column's edge runs to the **margin**
  (`refineInfo.margin`): the name may end anywhere before it, so no narrower
  name is too narrow. A bar that opens its line may instead have the start the
  page's lines share for its left edge (`refineInfo.left.kind === 'column'`,
  from the refiner): that is a pen like any other, and the bar pen-exact if
  its right edge is one — though for pairing it is still an open side, since
  the name may have begun on the row above. The chip names what bounds the bar
  where no pen does (`· ink right`, `· right margin`), and its tooltip says why.

**A bar somebody moved or resized** is as wide as they made it. What the refiner
said was about another rectangle, so the range is the tolerance both ways,
whatever bounded the bar before: a bar at the margin whose right edge is put in
place by hand no longer lets every narrower name in.

**A width needs two fixed points**: letters on both sides, a line's start, an end the
paragraph gives, or an edge somebody set by hand. A bar with one of them, or none, has
no width that is known (`rmWidthKnown`): the hidden text ends somewhere under the black.
The panel says *Width unknown* in place of the pixels and gives those as the black's; the
names under it are *not too wide*, none of them "fits", and none is written on the bar by
itself (unless letters at its edge are one name's and no other's). The same names are
listed as before, by the fit range above: too wide for the black is still too wide.

Word can rule out a neighbour even where the refiner saw two edges. If a gap
is too wide for the line's spaces, `widthOpenSide` identifies the left, right
or both sides. The panel uses the detected black on those sides, drops the
exact grade and explains the gap. The name field uses the evidence from its
own measurement, including when no list is enabled.

Names are listed best first: by **page verdict** when a hypothesis tester
scored them (below), then a pair reading before a single one, then a fit
before a near miss, then closeness. In Times many names tie to the font unit
(`SARAH KELLEN` 15416/2048 em, `JUSTIN NELSON` 15417), so this is a list, not
a winner: click a name to pin it on the bar (click it again to unpin), or
press `[` / `]` with the bar selected. On a bar that shows no name the first
`]` writes the best one, the first `[` the last.

**Near misses.** Names the pen lattice excludes but the pixel tolerance admits
are not thrown away. With a hypothesis tester present they are scored too, and
one the page **could not contradict** joins the list (its offset underlined
with dots; its ℹ card says so) — width ranks, the page decides. That is what
kept *Richard Barnett* in view while HarfBuzz still formed the `tt` ligature
that put it 0.51 px short of its pen-exact bar. When the reader lays each
name into the bar's line (`box.widthRule`), a near miss stays outside the
fit list. In a sample of 1,643 hidden texts on such bars the page vouched
for none that missed.

Expand *n near misses* to pin or unpin any of the remaining names, even
when the pixels contradict the only exact fit. A manual pin leaves the fit
count, ranking and tolerance unchanged. If the list has no fits, the panel
shows the near misses directly under *No name fits the pen-exact width*.
These names appear on the bar only when pinned. Changing Tolerance in the
Text panel reuses the measured widths, checks newly admitted names against
the pixels and refreshes the label.

## Page-pixel verdicts

If `window.ocrTestHypothesis(box, name)` exists (`ocr_tool` defines it over
tol0's `engine/hypothesis.js`), every name a reading shows on a bar is tested
after each width recompute and the name carries the verdict: `✓` consistent,
`✗` contradicted (struck through), `–` no evidence. The label drawn on the bar
takes the same verdict's colour (`box.labelColor`, a `text_tool` seam the SVG
text and the pixel view both honour): green when the page vouched for the
name and ruled out every other that fits, amber when it left no evidence or
another name still stands beside this one. On scanned pages the best width fit
appears automatically unless the pixels contradict it, where the bar's width is known
(*A width needs two fixed points*, above). Recto waits for pixel support and a
single remaining candidate on a Word grid. The same applies when the page shows
printer spacing but Recto cannot reproduce the line (`widthLoosePens` without
a `widthRule`). Width alone can leave one wrong name when the true text is
missing from the list. Manual selection remains available. On digital pages
automatic labels are limited to the user's own entries. A bar drawn by hand
has no refiner's word on its page yet; where the page has text of its own and no
line of a reader's, it is held to the same. A contradicted
entry stays in the panel and appears in red if pinned (`isWritten`).
It is not taken off the list, because the test also contradicts
right names: 16 of 304 painted bars whose edges showed anything (151 before the
test learned what a palette and a link do to an edge, 2026-12-22). A label
the tester has not judged (yet) is grey — the type's own colour is a green
too close to "vouched" — and without a tester the label keeps the type's
colour. Every bar's fits are judged first; the near misses of a bar whose names
were laid into its line, which can change nothing it shows, are judged after all
of them, and the page stays usable meanwhile.

**Moving or resizing a bar** changes which pixels and neighbouring letters
the reader sees. The matcher records the page, position and size with each
measurement and pixel check. It discards late results for the old rectangle
and checks the new one, including after Undo or Redo. While an edge is being
dragged, the preview can still compare plain advances with the changing width.
It drops whole-line offsets and pixel verdicts and measures again on release.

The label sits on the edge the
refiner knows exactly (`box.labelAlign`, the same kind of seam): a name that
ends at a comma or a word's pen but starts somewhere after a tab stop is drawn
ending at the bar's right edge. The seam draws the name where the refiner put
the bar and lets the page bytes outside the bar's body judge it; two
consistent names are a tie. Without a provider nothing runs. Design and
limits:
[../redaction-refiner/pixel-evidence-plan.md](../redaction-refiner/pixel-evidence-plan.md).

## Two bars, one name

A name can be redacted as two bars — its halves a space apart on one row
(`[Nadia] [Marcinkova]`), or split by a line break (`…, [Nadia]` ending one
row and `[Marcinkova], …` opening the next). The refiner's verdict on each bar
tells the cases apart without new geometry:

- **row** — `refineInfo.blocked` says a sibling bar bounded the neighbour
  search on that side and no neighbour was found there: nothing but the other
  bar. The two must be within 0.75 em of each other. A word between them
  (`[A] and [B]`, `[A], [B]`) keeps them apart.
- **line** — the last bar of a row (no word and no bar after it) and the first
  bar of the next row (nothing before it), the next row starting between 0.5
  and 1.8 bar heights down.

Linked bars are read as **one entry**, each half within its own bar's fit
range. The halves are what a format's variant writes before and after the
space between the given names (first, middle, nickname) and the last name:
`{First} {LAST}` puts `Sarah` on the first bar and `KELLEN` on the second,
`{LAST} {First}` the other way round, `{Title} {First} {Last}` `Dr. Gregory`
and `Bledsoe`, `{First} {M}. {Last}` `Jeffrey E.` and `Epstein` — an
initial's full stop goes with it. A variant whose names are joined by
anything else makes no halves — the comma of `{Last}, {First}` would stand on
the page between the bars — and neither does one with a single name. The
halves come from the variants of the formats on either bar and every spelling
either bar asks for, each through its own bar's letter filter, and only from
an entry both bars' gender filters let through (it is one person); a typed
name splits at its last space, and a plain-string entry has no halves. The gap between the
bars is detector ink, not a measured pen, so the halves are never summed
across it. A **pair reading** shows this bar's half with the other half
greyed beside it (its ℹ card names the partner bar), the bar notes which bar
holds the other half, and pinning it labels both bars (unpinning unpins
both). Each half is judged on its own bar by the hypothesis tester:
contradicted anywhere is contradicted, consistent on both is consistent,
otherwise no evidence. A bar without a refiner verdict is never linked.
Changing the formats, spellings, letter case or filters on either bar
refreshes the candidate halves on both. Moving or resizing a bar out of
the pair releases the pair pin and refreshes both labels. So does deleting one
of the two; the deleted bar keeps its pin, and Undo brings the pair back.
(`[Bledsoe] [is a]` on the reference page links too — and yields no pair,
because no person's last name is 22 px wide.)

## The panel

The *Name matching* panel, top to bottom:

- **The selected bar** — its width (the tooltip names the face it was measured
  in), the tolerance chip, a letter-case chip while the Text panel's Letter case is
  set, then the names that fit, best first: verdict, the name as the bar
  writes it (in the bar's face) with an ℹ behind it, its offset against the
  bar in px, a pin on the pinned one, and the hide button. Twelve show, then
  *Show all*; near misses fold away. With no bar selected it says to select
  one.
- **How this width is found** (`rmHowHtml`, under the bar's head; open, and it
  stays as it is left) — a grade and the reasons, so nobody takes an
  estimate for a measurement:
  - the **grade** (`rmGrade`): *Exact* — both edges worked out from letters;
    *Likely* — both from letters, something resting on a guess (the face, where the words beside the bar are in two; a second space, the
    rest of a word, a word the bar partly covers), so the Tolerance field
    applies; *Width unknown* — only one edge comes from letters, the other is the
    bar's own black (`side`), or no letters beside the bar place it at all
    (`bound`); *Estimated* — the edges are the
    raster's (no refiner verdict, or the bar was moved by hand); *Not measured*
    — no name could be measured, and why;
  - a **picture**: the neighbouring words as read, the bar between them, and
    each edge coloured by where it comes from — green a letter's, amber the
    black's, red open (the text column's edge, or not worked out);
  - **Left edge / Right edge** in words (`rmEdgeText`): at a side without letters
    what the paragraph says about it (blue in the picture), or why it says nothing
    (`box.widthOpen`: not known to be Word's, not justified, the last line, a black that
    ends before the line's edge, letters behind a tab, too few
    lines to rely on, a line that does not come back); the word or mark and how
    many spaces, the lines whose start a bar that opens its line shares, the tab
    that makes an edge the black's, the other bar beside it, the part of a word
    the refiner took the neighbour for;
  - **Names** (`rmMeasureText`): laid into the line by the page's rule (named),
    with what was tried beside each name and whether the line is justified — or
    widths added up from the page's own letters and why the line could not be
    used (among the reasons, said in so many words: the page's letters stand up
    to a quarter pixel off the font's own widths, as where a printer's grid has
    moved them, and the line does not come back by a printer's rule either —
    `box.widthLoosePens`, the reader's `loosePens`) — or widths from the font file and why the page's letters could not;
  - **Fits** (`rmRangeText`): how much wider and how much narrower a name may be.
- **With no bar selected**, what kind of document is open and what that means for
  its bars (`rmDocumentText`, from the reader's `ocrDocumentType`): an e-mail's
  header sets the formats, a justified paragraph of a Word document gives a bar at a
  line's end its second point, a typewriter's bar only counts letters. Then the
  document's bars by grade (`rmOverviewHtml`):
  how many of each and a button per bar that goes to its page and
  selects it, with what the list leaves of it: `p3 · 52 fit` by width, or `p3 · 1 of 52`
  where the letters at its edge rule the others out, `p3 · open` where the width is
  unknown — where widths cannot be found is seen before any name is tried.
- **The name field** — measures what is typed against the selected bar as you
  type (`140.92 px −0.81 too narrow`); Enter (or *Add*) adds it to Your names,
  Shift+Enter starts another line, and a pasted list adds every name.
- **Format** (collapsed; its summary lists the formats on) — the selected
  bar's formats and how many names they make, or the defaults for new bars;
  one opens in the pill editor.
- **Filter** (collapsed; selected bar only) — starts with / ends with, and
  gender.
- **Names** (collapsed; its summary says which lists are on and how many
  entries) — the lists' switches and counts (under a list of people, how many
  record a gender, a middle name, an e-mail address), Your names, the hidden.

**The ℹ card.** The ℹ behind a fitting name (or a near miss) holds
everything about it. First how it fits: its width and offset against the bar,
the page's verdict, why a near miss is kept, and for a pair the whole name and
which bar holds the other half. Then who it is: every entry that writes it (three, then how many more; a pair
reading's one person), as its list records it — the full name (title, first,
middle, last, suffix), its other spellings and nickname, *Woman* or *Man*
where the list records a gender, the list, its e-mail addresses, its note,
its address-book page (a link to that page of the book) and a link to its
Wikipedia section (both open a new tab). An
address the list has cut off at the page's edge is shown marked *cut off*.
Hovering the ℹ opens the card, which stays while the pointer is on it so its
links can be followed. A click on the ℹ (a tap, Enter) pins it until Escape,
a click elsewhere or another click on the ℹ; from the keyboard the focus moves
into it, and Escape gives it back to the ℹ. The card hangs in the panel
(`#rm-info-card`, outside the scrolling body), under its ℹ or — with more room
there — above it, follows its name when the list is drawn again and closes
when the name is gone, the body scrolls it out of view, or the panel hides.
The row itself has no tooltip.

The panel is as wide as its left edge is dragged (double-click for the
default); on a screen under 769 px it is a sheet docked at the bottom, as tall
as its top edge is dragged, with a close button.

It shares the right side with the host's other side panels — Recto's Text
panel, another plugin's — **one at a time**: shown, it emits `sidepanel:shown`
`{ id }` on the bus and hides when another panel's arrives (the host's
convention; `data-side-panel` marks the panels), so its tool (`#toggle-tools`)
switches the right side to it and the Text panel's ¶ tool switches it away.
Whether it is shown is kept in this browser (localStorage
`recto.nameMatching.open`), applied at load — before a later plugin's panel
decides whether to show itself; the first time it is shown. Its size is not
kept.

A bar pressed on the page shows the panel with its names, from whichever panel was
open. On the release: opened on the press, the panel would move the page under the
pointer and the bar would be dragged along. For the same reason a bar partly out of
view is scrolled to on the release, and one that was dragged stays where it was put.
A bar chosen in another panel's list leaves that panel in place, and with a tool in
hand the press is the tool's.

## How it attaches

- `web/plugins/redaction_matching/plugin.json` declares the toolbar toggle
  (`toolbar_button.html`, `#toggle-tools`), the right panel
  (`sidebar_tools.html`, `#tools-sidebar` — `text_tool` keeps a bar selected
  while it is clicked), `styles.css` (scoped to the panel), and `api.js` as a
  `scripts_before_viewer` entry — one classic script, as Recto's page test
  holds its script list to the recorded one. The engine (`engine.wasm`, no
  script: the page's policy allows WebAssembly, `'wasm-unsafe-eval'`) and the
  lists are fetched by `api.js` through `assetURL`.
- Reads `utbState.boxes` (text_tool) and writes `box.text` / `box.labelText`,
  `box.labelColor`, `box.labelAlign`, `box.widths` (a property that makes its
  object when it is first read), `box.widthFace`, `box.widthRule`,
  `box.widthError`, `box.shapedFace`, `box.unshaped`, `box.verdicts`,
  `box.widthHow`, `box.widthLoosePens`, `box.widthOpen`, `box.widthOpenSide`, `box.widthPitch`,
  `box.matchPick`, `box.nameSettings`, `box.candidates`.
- Listens to **`redaction:refined`** (remnant letters → letter filter) and
  **`document:opening`**: a measurement or scoring still running for the old
  document's bars stops, and nothing of it is written or drawn (its labelled
  bar used to land on the next document's page 1). A bar no longer in
  `utbState` is never labelled.
- Listens to **`document:source`** (what laid the document's lines): the overview
  is drawn again.
- Records what the panel changes on a bar with **`utbUndo.capture`** /
  **`utbUndo.commit`**, and listens to **`utbUndo.onChange`**, when available: to
  catch drags that move a bar or a whole line without calling
  `updateAllMatchesView`, and to draw the Format and Filter sections again when a
  step put other settings on the bar.
- Reads **`box.refineInfo`** (`exact`, `left` / `right`, `blocked`) when a
  refiner wrote it; without one every bar is a raster bar with detector edges.
- Calls **`window.pdfMeasureWidths`**, **`window.ocrTestHypothesis`**, **`window.ocrMeasureWidths`** and
  **`window.ocrDocumentType`** when defined; **`Shaping.widths`**, **`getNaturalSpaceWidth`**,
  **`renderBox`**, **`GEO`**, **`selectBoxInSVG`** / **`syncToolbarToBox`**
  through guards.
- Globals Recto calls by name: `createNewRedaction` (text_tool's Add Box tool),
  `calculateWidthsForRedaction`, `calculateAllWidths`, `selectRedaction`,
  `updateAllMatchesView`, `renderCandidates`, `syncNameSettingsUI`. Others it
  exposes (they ask the engine, and until it is there they throw or do
  nothing — *Until the engine is there*): `getBoxMatchInfo`, `getBoxMatches`, `fitRange`,
  `effectiveTolerance`, `linkFor`, `halfStrings`, `scoreMatches`,
  `shownMatch`, `setBoxMatch`, `cycleBoxMatch`, `matchesLetterFilter`,
  `matchesGenderFilter`, `parseNamePattern` (→ `{ tree, variants, error }`),
  `nameFromPattern` (one variant), `namesOfPattern` (all of them),
  `patternOfNameTree`, `makeNames`, `setNameList`, and what the ℹ card says
  of an entry: `nameEntryFull`, `nameEntryAlso`, `nameEntryLinks`.

## Tests

`node --test "tests/**/*.test.mjs"` runs five suites in
`tests/plugins/redaction_matching/`. Three of them run `api.js` with the engine
it fetches (`engine.wasm`, as built): `matching`, `undo` and `engine`.

- `page.test.mjs` — on the generated page: the panel's controls, and what
  `api.js` must (and must not) contain. Skipped when the plugin is not
  installed.
- `matching.test.mjs` — the matcher under Node with the viewer's globals
  stubbed (also runnable on its own:
  `node tests/plugins/redaction_matching/matching.test.mjs`): the fit ranges
  (pixel tolerance, the pen lattice, the detector padding), the loose
  fallback, the near-miss rescue, verdict ranking, the letter filter, the
  two-bar readings (row and line links, one entry across both, settings and
  formats shaping the halves, pinning both bars, halves judged separately, a
  middle initial's and a choice's halves, both bars' gender filters), the
  formats (parts old and new, case, missing names, optional groups, choices,
  escapes and errors, the pills writing a pattern back as it was, what each
  pill action does to the tree, the default format against the old *Full
  name* on `names.json`), the lists (entries' new fields, a middle name not
  written twice, `names.json` filled only where it says so, every
  address-book link a page and every Wikipedia link a section of the list),
  the gender filter, and the ℹ card (cut-off addresses kept out of the
  formats, an entry's full name, other spellings and links, how a reading fits, every entry behind a name, a pair's one person, a list's text
  never markup).
- `engine.test.mjs` — the engine and the boundary: `engine.wasm` was built
  from `engine/` as it is (skipped in Recto, which has no sources); the host's
  defaults are the engine's and every format the panel offers reads and is
  written back as it was; a question the engine cannot answer is said in
  words, and none, however malformed, makes it fall over — on an empty page
  and on one whose bars and text answer its pulls; an answer of the page it
  cannot read fails the question, each time it is asked, and so does a page
  the host cannot read (what reading it threw is thrown, a box that asks the
  engine while it is read is refused in words); an engine that keeps a page's
  bars from question to question answers as one that keeps nothing, and what
  the host keeps of a bar's view is never stale, whatever is changed on a box;
  a run of questions answers as each does alone, also where a bar is moved in
  the middle of it, and a label in one question as in the several it is made
  of; a bar's widths are numbers until they are asked for, and then what is
  written on them counts, on that bar alone; a pass asks the shaper once for
  what its bars share, and no reader's width or error of one bar is another's;
  the document's habits are those of its pages as they stand, whatever is
  changed, and only a page that changed is read;
  half a surrogate pair crosses, and a zero keeps its sign, both ways and in a
  kept bar, and the page's scale crosses like any number; after a trap — a
  faked one, the engine asked to fall (`fall`), a request that lies outside
  its memory, no room for a question, for an answer or for what the page
  says — a new engine answers as before, with the lists, and where none can be
  started at once the fallen one goes on, reset, until one comes; room it
  cannot lay out is no room and no fall, a question and an answer past
  2 GiB of its memory cross, and the engine gives back the room it takes; a
  place of the asked bar past the end of the page's bars is none; the three
  exports of plain numbers answer as the questions they stand for; without
  the engine nothing throws, a bar is still
  selected and a list's file is kept; a number in a list reads as `String()`
  writes it; a bar's place or a hidden entry that is no string is none, and a
  spellings switch that is not there means every spelling, as the JavaScript
  had them; letters,
  digits, white space and letter case are this JavaScript's for every
  character of Unicode (skipped on a Node of another Unicode); the engine's
  Letter case is `text_tool`'s for every name of the lists.
- `undo.test.mjs` runs the plugin on Recto's own `undo.js` and box model: a
  format, a filter and a pin set after a drag are steps of their own, a pair is
  pinned and unpinned as one, and the panel edits what Undo put on the bar.
- `widths.test.mjs` compares tabled glyphs and advances with HarfBuzz for
  both local name lists in every installed face. Recto supplies the fonts
  and shaper in both checkouts.

In `redaction-matching-rust` three more, which Recto does not run:

- `npm run test:engine` (`cargo test`) — the engine's own suite, natively,
  module by module, against a document held in memory.
- `npm run parity` (`tools/parity/`) — this plugin beside the JavaScript one
  (`../redaction-matching`), each in a page of its own with the same input,
  and two answers the same only if they are so to the last: a missing value
  is no `null`, a number that is none no other, a negative zero no zero:
  `pattern`, `entry`, `place` and `rank` ask the engine directly and compare
  with the JavaScript function it replaces; `host` compares the host's own
  functions over the first two — what a caller of `api.js` gets, keys in
  their order, the tree it handed in changed in place; `names`, `fit`,
  `space` and `match` compare the two plugins through their own functions
  (the names made
  from the shipped lists — and from lists that begin with half a person —
  under every offered format and seeded mixes of formats, spellings, filters
  and letter cases; fit ranges, grades, links and the panel's sentences on
  thousands of bars, on documents whose padding census speaks, and with rows
  and gaps at the rules' own limits; the space of a bar's line, settled and
  settled again as the bar changes; the readings, their order, pins, steps and
  labels on pages of bars); `flow` takes whole documents through both — measured by a
  stand-in shaper and reader, judged by a stand-in tester, then worked on in
  the panel, moved, undone — and compares every bar after every step;
  `panel` does the same through the panel's own handlers on a page that keeps
  what is drawn (the HTML of the bar, format and names sections, the
  summaries, the try line, the ℹ card), with a clock of its own; `wire` makes
  the page unreadable while it is asked about (a box that throws when read, a
  letter that is none) and holds both to the same: the question throws, a
  pinned pair stays pinned, and with the page whole again both hold the same.
  `fit` also asks at the scales of image documents and names a bar's
  neighbours in another order than the page has them; `names` also leaves the
  spellings switches out. A name that is no comparison's is an error
  (`run.mjs`), not a run of nothing that agrees. The names of
  the shipped lists are compared as sums and not printed (`RM_SHOW=1` prints
  them). With
  `RM_FUZZ=<n>` every question the page asks its engine on the way is asked
  `n` more times with its arguments bent (a number out of range, a string
  cut, a list shortened, a key dropped, the numbers beside it spoiled): the
  engine must answer or say in words why not, never fall over, and what it
  answers the page afterwards must not turn on them. `RM_SEED=<n>` runs every
  seeded comparison on other cases than the usual ones.
  `node tools/bench-app.mjs` times both plugins in Chrome on made-up bars, once
  the start document has come to rest (its text comes late, and would measure
  every bar in the middle of what is timed)
  (`tools/bench.mjs` does it in Node, in seconds, but its vm pages slow the
  JavaScript plugin and so flatter the engine).
  `node tools/mutants.mjs <module>` asks the opposite question — are the
  comparisons sharp? It changes one token of a module (a `<` for a `<=`, a
  constant, an `&&` for an `||`), builds the engine with it and runs that
  module's comparisons: a change none of them notices changes nothing, or
  shows a rule nothing holds the engine to. (`abi`, the boundary, is held by
  the suite: `engine.test.mjs` runs on the engine `RM_WASM` names.)
- `npm run parity:app` (`tools/parity/app.mjs`) — the same question in the
  real app, where nothing is a stand-in: Recto served twice, once with each
  plugin, and every golden document opened in both in one headless Chrome —
  HarfBuzz the shaper, `ocr_tool` the reader and the pixel tester, `text_tool`
  the boxes. Bars are selected, readings pinned and cycled, a name typed and
  added, a fit hidden, formats, filters and lists changed, steps undone; after
  every step, once both pages are at rest, every bar's fields, its fits and
  their order, its link and range and what the panel shows must be the same.
  A document's and a list's words are compared as digests and not printed
  (`--show` prints the values that differ); `--control` serves the JavaScript
  plugin on both sides, which must show no difference at all. Some minutes.

The browser harness runs `smoke.mjs` separately. On the startup document
it checks bar selection (a click leaves the bar exactly where it was; one half
out of view, dragged, follows the pointer and not the page), the space in a bold
line against HarfBuzz,
pinning a folded near miss, dragging a part to a caret and editing a
separator through an empty field. Run just that document
with `npm run smoke -- --only startup` in the plugin repository or
`node tests/smoke/smoke.mjs --only startup` in Recto.

## Dependencies

```
redaction_matching ──utbState / renderBox / Shaping / getNaturalSpaceWidth──> text_tool ──> core (web/core/)
                   ──utbUndo (optional)────────────────────────────────────> text_tool
                   ──GEO, state, els, PDFHooks, assetURL───────────────────> core
                   ──'redaction:refined', box.refineInfo (optional)────────> a refiner
                   ──ocrTestHypothesis, ocrMeasureWidths, ocrDocumentType─> a reader (ocr_tool, optional)
                   ──pdfMeasureWidths (optional)──────────────────────────> vector_redactions
```

The engine depends on nothing of the page: it is asked, and pulls what it
needs through the one function it imports.

Removing it: delete `web/plugins/redaction_matching/`,
`tests/plugins/redaction_matching/` and this docs folder, and drop its row
from [`../README.md`](../README.md). On the next reload the build does not
find it, and no name-matching panel remains in the page.
