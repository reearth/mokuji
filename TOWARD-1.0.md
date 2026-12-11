# Toward 1.0

Mokuji is a draft: `SPEC.md`, `MANIFEST.md` and `TOKENIZERS.md` are version
0.1 and may still change. A file written now is meant to be read at 1.0 all
the same; the first promise below says how far that holds. This file says what 1.0 will promise,
and what has to be true before it is declared. Each condition can be checked;
1.0 is declared when all of them hold, not on a date.

## What 1.0 promises

- **A file written now is read at 1.0.** A 1.0 reader reads a file with the
  magic `MOKUJI` and `spec_major` 0 as it reads a 1.0 file, since 1.0 is the
  last 0.x unchanged. The exception is a problem the comment period finds and
  cannot fix compatibly: that change raises `spec_minor`, and `SPEC.md` names
  the files to rebuild. Files with the earlier magic `MOKUJIv0` are rebuilt
  (`SPEC.md` Appendix A).
- **A 1.x file is read by every 1.x reader.** After 1.0 the format grows only
  through the extension points it already has: `spec_minor` (§5.1), new
  section IDs (§5.2), flags, and registered codecs and tokenizers. A change
  that a 1.0 reader cannot ignore is 2.0.
- **Tokenizer identifiers are never redefined.** `TOKENIZERS.md` already
  states this rule as binding from 1.0.
- **Conformance cases are only added.** A minor version adds cases to
  `conformance/`; it does not change or remove one, read counts included.

## Conditions

| | Condition |
|---|---|
| 1 | An independent reader |
| 2 | A public comment period, closed |
| 3 | Data from another publisher |

1. **An independent reader.** Someone outside Re:Earth writes a reader from
   `SPEC.md` and `conformance/` alone, and it passes every case, read counts
   included. Every point where they had to ask or guess is then fixed in the
   text. The four implementations in this repository were written by one
   team and share its reading of the specification, so they cannot show that
   the text is enough on its own.

2. **A public comment period, closed.** A pinned issue calls for comments
   on the draft: what to review, how to comment (an issue labelled `spec`),
   and a closing date at least eight weeks out. The call is announced where
   people who build or use such formats will see it, the cloud-native
   geospatial community among them, and sent directly to a few people who
   maintain range-read formats or search engines. When it closes, every
   `spec` issue is closed with a change or with a decision recorded in
   Appendix A of `SPEC.md`, and the changes are summarized in one place.

3. **Data from another publisher.** A dataset other than Re:Earth Whereabouts is
   published as Mokuji files by its own publisher. A format with one
   publisher has not yet met the questions a second one brings.

## Decided before 1.0

What the conditions above do not cover but 1.0 would fix in place.

- **`ja-address` and `ja-address-bigram`.** They normalize Japanese
  addresses: NFKC, a table of variant spellings folded (`ノ`, `ケ`, `ヵ`,
  `之`), and kanji numerals before `丁目` as digits. Every library has them,
  so that a file written in one language is looked up in another: Re:Earth
  Whereabouts writes its address files with the Rust command and looks them
  up with the JavaScript reader. `ja-address` has been redefined in place
  once already (`TOKENIZERS.md`), and the table of variants is likely to grow (`桧`/`檜`, `渕`/`淵`,
  `大字` left out). From 1.0 an identifier is never redefined (`TOKENIZERS.md`),
  so each spelling added after it would be a new identifier, implemented in
  four languages. One of these is chosen before 1.0:

  - **The table as a parameter.** The variants a file was written with are
    recorded in its metadata, and a reader folds by the table it finds
    there. The table grows without a new identifier or new code; the
    numerals before `丁目` stay in the code. A file written now, without
    the parameter, is read with today's table.
  - **Out of the core.** The two leave the tokenizers every library must
    have, and each library says whether it has them, as an engine says which
    languages it is in (`CONTRIBUTING.md`, Engines). They may then change
    with a library's version rather than the registry's, at the price of a
    file that some libraries cannot look up.

  Either way, normalization for another country or field is not added to
  the core: it takes a private identifier (`x-`) or a library's engine.

- **How strict a reader is with metadata.** The encoding is settled: all four
  readers read any well-formed CBOR item, canonical or not (`tiny-lenient` in
  `conformance/`), and only `mokuji verify` checks canonical form. The keys
  are not: the Rust reader requires the keys a writer MUST write, in their
  types, and the other three default a missing key or one of another type.
  Each refuses a file the others read, as the readers' other refusals did
  before they were settled (Appendix A of `SPEC.md`). One rule is chosen
  before 1.0, with a case for each side of it.
- **Metadata keys that are not text.** The TypeScript reader names a map
  key by `String(key)`, so the integer key `1` and the text key `"1"` are
  one key there and two in the other readers, and a later non-text key can
  stand in for a text key a reader uses. Only a hostile file has either;
  whether a non-text key is read past, refused, or kept apart is decided
  before 1.0.
- **How text that is not UTF-8 is replaced.** Every reader decodes
  metadata text lossily, but the Go reader puts a U+FFFD for each invalid
  byte where the others put one for each maximal invalid subsequence
  (`e2 82` is one there and two in Go). The file is read either way; the
  text differs.
- **When a reader refuses.** The conformance suite accepts a refusal at open
  or at the question that meets the fault, and readers differ in which they
  do: an unknown codec on a block section, an unknown payload codec, a term
  index out of order. The file is refused either way, so this is about cost,
  not about which files are read. It is written down, or left open on
  purpose, before 1.0.
- **Counts past what a language holds.** The Go reader refuses `num_docs`
  over 2^62, and the JavaScript reader holds a count in a number, exact to
  2^53. The others hold a `u64`. A file that large is not one anyone has
  written, but the limit of a conformant reader is either stated or required
  to be a `u64`. Values are the same question: the JavaScript reader refuses
  a bit-packed value of 2^53 or more rather than round it, so an attribute
  column of 64-bit identifiers or nanosecond times opens in the other three
  and not in it. Its writer refuses a column value outside -2^52 to
  2^52 - 1, which zigzags to 2^53 or more, so that it does not write a file
  its own reader refuses; the other writers write the full 64 bits.
  Positions are the same question: the other writers take a position up to
  2^64 - 1, and the JavaScript reader refuses a file with one at 2^53 or
  more.
