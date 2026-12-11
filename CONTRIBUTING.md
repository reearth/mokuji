# Contributing

How to run the tests is in the README, under
[Developing](README.md#developing). This file is the rules a change follows.

## One feature, every language

The library exists four times: the Rust crate (`src/`), the TypeScript
package (`js/`), the Python package (`python/`) and the Go module (`go/`).
They are one API in four languages, and what one of them can do, all of them
can do.

- **A feature lands in every language at once.** A change that adds to or
  changes what a library does, in reading, writing, tokenizing or a query
  built on them, changes all four in the same pull request. "Port it later"
  is how the gaps open.
- **Names follow the language; behaviour does not.** `lookupPrefix`,
  `lookup_prefix` and `LookupPrefix` are one function. Given the same file
  and the same arguments, the four return the same answer, refuse the same
  input, and cost the same reads.
- **The tests ask the same questions.** A feature's tests in one language
  have a counterpart in each of the others, with the same fixtures and the
  same expected answers. What can be stated as a case goes into
  `conformance/cases.toml`, which all four already answer.
- **Each language documents it.** The language's README shows it, in that
  language's names. A Rust module goes into the table in the root README.
- **A deliberate gap is written down, with its reason.** Some differences are
  the point: a reader that fetches over HTTP needs a client, and a language may
  leave that to the caller. Such a difference is listed in the README of the
  language that lacks it, under "Where it differs", saying why. A gap that is
  written down nowhere is a bug.

The `mokuji` command is built on the Rust library and has no counterpart in
the other languages. A subcommand need not exist elsewhere; a library
function it calls does, unless only building from a corpus needs it.

### The differences that are meant

- **Rust has no HTTP client.** The crate reads through `RangeReader` (async)
  or `BlockingRangeReader` (blocking), and a caller plugs in the client they
  already use, so that the crate pulls in no HTTP stack. The other three
  fetch a URL themselves, since their standard libraries can. A
  `RangeReader` says the file's length, so Rust has no use for the length a
  caller expects (`expectedLength` and its kin), which sizes the opening
  read of a URL in the others.
- **Rust keeps its byte layer public.** `mokuji::read::Index` takes terms as
  bytes already normalized, and has `search` over bytes and `read_payload`
  for one document. The other languages have one layer, where `rank` and
  `payloadSpan` do the same work. Rust's payload is `Payload::Opaque` bytes
  or integers, which the others return as text from `payloadSpan`, and as
  bytes, for opaque payload only, from `payloadBytes`, or with results when
  asked (`payloadAs: "bytes"`, `payload_as="bytes"`, `AsBytes()`).
- **Rust checks the metadata into types.** `mokuji::meta::Meta` parses
  `ContentHash` and RFC 3339 dates. The other languages expose the decoded
  metadata and the fields a reader acts on: sources, generator, tokenizer,
  generation, attrs, license, attribution. All four decode any well-formed
  CBOR item in the metadata, canonical or not. A key they use that is
  missing, or of the wrong type, is refused by Rust's `Meta` where the
  others read it as absent and take a default (`TOWARD-1.0.md`).
  Whether metadata is canonical is checked by `mokuji verify`
  (`mokuji::meta::decode_canonical`), not by a reader.
- **A manifest's JSON is read by each language's own parser.** They agree on
  every manifest MANIFEST.md describes, and part at the edges of JSON
  itself: a key written twice, integers past 2^53 or 2^63, `1.0` for `1`,
  a lone surrogate. Each language's README says where its parser parts from
  Rust's.
- **What only a build needs stays with the command.** Parsing a corpus, and
  `Tokenizer::is_key`, which decides whether two lines with the same key are
  a duplicate, are Rust's. The writers in the other languages take terms
  already split.

## Engines

An engine answers one kind of question over files that follow one profile
(`PROFILES.md`): a route through a road graph, the nearest vectors to a
query. It is a module of the library, one in each language it is written in
— `mokuji/routing` in TypeScript, and where it is added, `mokuji.routing`,
`github.com/reearth/mokuji/go/routing` and `mokuji::routing` behind a cargo
feature — and it holds both halves of its profile: the builder that writes
such a file, and the search that reads it. It ships with the library, at the
library's version.

- **An engine names its languages.** The README of each language it is in
  shows it; a language without it does not mention it. It starts in the one
  its first user needs, and another is added when someone needs it there. A
  language an engine lacks is not a gap in the sense above, and is not
  listed under "Where it differs".
- **Within its languages, an engine is one engine.** Written in more than
  one, it gives the same answer and costs the same reads in each, and its
  tests ask the same questions, as the libraries' do; the questions go into
  `conformance/` once a second language answers them.
- **An engine depends on nothing but the library.** It uses what the library
  makes public; when it needs something the library does not offer, such as
  a way to read a file, that goes into the library under the rules above, in
  all four languages. What it would need from elsewhere — a model to embed a
  query, say, unless the model is itself in a mokuji file, as
  `mokuji/embed` reads one — it asks for through an interface the
  application implements,
  so that the library brings in nothing new for those who never use it.
- **An engine is experimental until its README says otherwise.** Its API
  may change in any release until then; the library's other promises are not
  held back by it.
- **The profile is written down before the engine depends on it.** Its
  entry in `PROFILES.md` says what the terms, the parameters and the parts of
  the payload every file has mean, so that another program can read the same
  files. What one application adds to the payload stays out of the entry; an
  engine may read it, and another program ignores it.
