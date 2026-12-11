//! The conformance suite (`SPEC.md` §7).
//!
//! Each case asserts the query result **and the number of range reads it took**.
//! The I/O bound is the property the format exists to provide, so it is checked
//! the way correctness is; a change that quietly adds a fetch fails here.
//!
//! The fixtures were built by `conformance/fixtures/build_fixtures.py`, an
//! independent implementation written from the specification. This test is
//! therefore a comparison between two readings of the document, not a
//! round-trip through one implementation.

use std::path::PathBuf;

use mokuji::format::{parse_section_table, Header, SectionId};
use mokuji::read::{block_on::block_on, CountingReader, Index, OpenOptions, SliceReader};
use serde::Deserialize;

#[derive(Deserialize)]
struct Suite {
    case: Vec<Case>,
    #[serde(default)]
    completion: Vec<Completion>,
    #[serde(default)]
    payload: Vec<PayloadCase>,
    #[serde(default)]
    section: Vec<SectionCase>,
    #[serde(default)]
    pair: Vec<Pair>,
    #[serde(default)]
    locate: Vec<Locate>,
    #[serde(default)]
    malformed: Vec<Malformed>,
}

/// A file read together with another it may be bound to (`SPEC.md` §6.1).
#[derive(Deserialize)]
struct Pair {
    name: String,
    fixture: String,
    source: String,
    holds: bool,
    reads: u32,
}

/// The polygons holding a point, in a file of geohash coverings
/// (`PROFILES.md`, `geohash-cover`).
#[derive(Deserialize)]
struct Locate {
    name: String,
    fixture: String,
    lat: f64,
    lon: f64,
    cell: String,
    candidates: usize,
    inside: Vec<String>,
    reads: u32,
}

/// Payload asked for by document ID, with no term (`SPEC.md` §4).
#[derive(Deserialize)]
struct PayloadCase {
    name: String,
    fixture: String,
    docs: Vec<u64>,
    payloads: Vec<String>,
    reads: u32,
}

/// An application's section by its identifier: its bytes as text, or none, or
/// refused.
#[derive(Deserialize)]
struct SectionCase {
    name: String,
    fixture: String,
    id: u16,
    #[serde(default)]
    text: Option<String>,
    #[serde(default = "yes")]
    found: bool,
    #[serde(default)]
    refused: bool,
    reads: u32,
}

fn yes() -> bool {
    true
}

/// A file with one rule broken, which a reader rejects when it opens it or
/// when it is asked the case's question (`SPEC.md` §8).
#[derive(Deserialize)]
struct Malformed {
    name: String,
    fixture: String,
    rule: String,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    prefix: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    attribute: Option<String>,
    /// Where the refusal has to come: `open`, or for a term, `lookup`,
    /// `postings` or `payload`, or for a prefix, `complete`. A reader that
    /// refuses at another step fails the case: earlier, it refused for
    /// another reason than the rule; later, it let the rule through and was
    /// stopped by another.
    #[serde(default)]
    refused_at: Option<String>,
}

#[derive(Deserialize)]
struct Completion {
    name: String,
    fixture: String,
    prefix: String,
    limit: usize,
    docs: Vec<u64>,
    payloads: Vec<String>,
    from_table: bool,
    reads: u32,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    fixture: String,
    query: Vec<String>,
    docs: Vec<u64>,
    payloads: Vec<String>,
    reads: u32,
    /// Where the (single) query term occurs in each returned document.
    #[serde(default)]
    positions: Option<Vec<Vec<u64>>>,
    /// An attribute column to read, and what it should hold for the documents
    /// the query returned.
    #[serde(default)]
    attribute: Option<String>,
    #[serde(default)]
    values: Option<Vec<i64>>,
}

fn conformance_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("conformance")
}

fn load(fixture: &str) -> Vec<u8> {
    let path = conformance_dir()
        .join("fixtures")
        .join(format!("{fixture}.mokuji"));
    std::fs::read(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()))
}

/// Block by block: the counts the cases state assume a request per block.
const UNCOALESCED: OpenOptions = OpenOptions {
    resident_dictionary: false,
    resident_payload_offsets: false,
    coalesce: false,
};

fn suite() -> Suite {
    let path = conformance_dir().join("cases.toml");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
    toml::from_str(&text).expect("cases.toml")
}

#[test]
fn every_case_returns_the_expected_result_within_the_expected_reads() {
    let suite = suite();
    assert!(!suite.case.is_empty(), "no cases were loaded");

    for case in &suite.case {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open_with(&reader, UNCOALESCED)).expect(&case.name);
        // The metadata as `MokujiIndex::open` reads it, as the other readers
        // read it when they open a file.
        mokuji::meta::Meta::parse(index.meta()).expect(&case.name);
        // Opening is accounted for separately: SPEC.md §4 charges the resident
        // set to a cold start, not to a query.
        reader.reset();

        let query: Vec<&[u8]> = case.query.iter().map(|t| t.as_bytes()).collect();
        let matches = block_on(index.search(&query)).expect(&case.name);

        let docs: Vec<u64> = matches.iter().map(|m| m.doc).collect();
        let payloads: Vec<String> = matches.iter().map(|m| m.payload.to_string()).collect();

        assert_eq!(docs, case.docs, "{}: documents", case.name);
        assert_eq!(payloads, case.payloads, "{}: payloads", case.name);

        // Resident, so asking for it must not cost a read — which is checked by
        // reading it before the count is taken.
        if let Some(name) = &case.attribute {
            let column = index
                .column(name)
                .unwrap_or_else(|| panic!("{}: no column '{name}'", case.name));
            let got: Vec<i64> = docs
                .iter()
                .map(|&doc| column.values[doc as usize])
                .collect();
            assert_eq!(Some(got), case.values, "{}: column '{name}'", case.name);
        }

        let query_reads = reader.reads();
        assert_eq!(query_reads, case.reads, "{}: read count", case.name);

        // Positions are the one section a reader pays for only when it asks:
        // `reads` above is what the query costs without them, and asking costs
        // exactly one more read on top of it.
        if let Some(expected) = &case.positions {
            let term = case.query.first().expect("a positions case has one term");
            let entry = block_on(index.lookup(term.as_bytes()))
                .expect(&case.name)
                .unwrap_or_else(|| panic!("{}: term is absent", case.name));
            let postings = block_on(index.postings(&entry)).expect(&case.name);
            let before = reader.reads();
            let places = block_on(index.positions(&entry, &postings)).expect(&case.name);
            assert_eq!(&places, expected, "{}: positions", case.name);
            assert_eq!(
                reader.reads() - before,
                1,
                "{}: positions must cost one read",
                case.name
            );
        }

        // The case files record what this reader actually costs; the bound is
        // what the specification promises. Both are checked, since a case could
        // otherwise be updated to match a regression.
        // Charged on the query alone: what a caller spends afterwards asking
        // for positions is accounted for above, and SPEC.md §4 does not cover
        // it.
        let bound = 2 * case.query.len() as u32
            + case.docs.len() as u32
            + offset_chunks(&load(&case.fixture), &case.docs);
        assert!(
            query_reads <= bound,
            "{}: {query_reads} reads exceeds the bound of {bound}",
            case.name,
        );
    }
}

/// How many chunks of payload offsets hold the blocks of `docs`, in a file
/// whose offsets are in chunks; none in one whose offsets are resident. The
/// `c` of SPEC.md §4, read from the file as the specification lays it out.
fn offset_chunks(file: &[u8], docs: &[u64]) -> u32 {
    let header = Header::parse(file).unwrap();
    let start = header.section_table_offset as usize;
    let table = &file[start..start + header.section_table_len as usize];
    let sections = parse_section_table(table, header.section_count).unwrap();
    let Some(index) = sections
        .iter()
        .find(|s| s.id == SectionId::PAYLOAD_OFFSET_INDEX)
    else {
        return 0;
    };
    let at = |o: u64| {
        let o = (index.offset + o) as usize;
        u64::from(u32::from_le_bytes(file[o..o + 4].try_into().unwrap()))
    };
    let (per_block, per_chunk) = (at(4), at(12));
    let chunks: std::collections::BTreeSet<u64> =
        docs.iter().map(|d| d / per_block / per_chunk).collect();
    chunks.len() as u32
}

#[test]
fn every_completion_comes_from_where_the_case_says_within_its_reads() {
    let suite = suite();
    assert!(
        !suite.completion.is_empty(),
        "no completion cases were loaded"
    );

    for case in &suite.completion {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open_with(&reader, UNCOALESCED)).expect(&case.name);
        reader.reset();

        let (docs, from_table) =
            block_on(index.complete(case.prefix.as_bytes(), case.limit)).expect(&case.name);
        let before_payload = reader.reads();
        let payloads: Vec<String> = block_on(index.payload_span(&docs))
            .expect(&case.name)
            .iter()
            .map(ToString::to_string)
            .collect();

        assert_eq!(docs, case.docs, "{}: documents", case.name);
        assert_eq!(payloads, case.payloads, "{}: payloads", case.name);
        assert_eq!(from_table, case.from_table, "{}: source", case.name);
        if from_table {
            assert_eq!(before_payload, 0, "{}: an entry costs no read", case.name);
        }
        assert_eq!(reader.reads(), case.reads, "{}: read count", case.name);
    }
}

#[test]
fn payload_by_document_id_reads_one_block_each() {
    let suite = suite();
    assert!(!suite.payload.is_empty(), "no payload cases were loaded");

    for case in &suite.payload {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open_with(&reader, UNCOALESCED)).expect(&case.name);
        reader.reset();
        let payloads: Vec<String> = block_on(index.payload_span(&case.docs))
            .expect(&case.name)
            .iter()
            .map(ToString::to_string)
            .collect();
        assert_eq!(payloads, case.payloads, "{}: payloads", case.name);
        assert_eq!(reader.reads(), case.reads, "{}: read count", case.name);
    }
}

#[test]
fn an_applications_section_reads_whole_in_one_read() {
    let suite = suite();
    assert!(!suite.section.is_empty(), "no section cases were loaded");

    for case in &suite.section {
        let index = block_on(mokuji::MokujiIndex::open(SliceReader::new(load(
            &case.fixture,
        ))))
        .expect(&case.name);
        index.reset_stats();
        let got = block_on(index.application_section(case.id));
        // This refusal and no other: a file the reader could not open or decode
        // would refuse too.
        assert_eq!(
            matches!(got, Err(mokuji::Error::NotApplicationSection(_))),
            case.refused,
            "{}: refused",
            case.name
        );
        if let Ok(got) = got {
            assert_eq!(got.is_some(), case.found, "{}: found", case.name);
            if let Some(text) = &case.text {
                assert_eq!(
                    got.as_deref(),
                    Some(text.as_bytes()),
                    "{}: bytes",
                    case.name
                );
            }
        }
        assert_eq!(index.stats().reads, case.reads, "{}: read count", case.name);
    }
}

#[test]
fn a_bound_file_holds_only_with_its_source_and_reads_nothing_to_say_so() {
    let suite = suite();
    assert!(!suite.pair.is_empty(), "no pair cases were loaded");

    for case in &suite.pair {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let source_reader = CountingReader::new(SliceReader::new(load(&case.source)));
        let index = block_on(Index::open(&reader)).expect(&case.name);
        let source = block_on(Index::open(&source_reader)).expect(&case.name);
        reader.reset();
        source_reader.reset();
        let holds = index.bound_to(&source).expect(&case.name);
        assert_eq!(holds, case.holds, "{}", case.name);
        assert_eq!(
            reader.reads() + source_reader.reads(),
            case.reads,
            "{}: read count",
            case.name
        );
    }
}

#[test]
fn a_point_is_located_from_what_the_file_declares() {
    let suite = suite();
    assert!(!suite.locate.is_empty(), "no locate cases were loaded");

    for case in &suite.locate {
        let mut index = block_on(mokuji::MokujiIndex::open(SliceReader::new(load(
            &case.fixture,
        ))))
        .expect(&case.name);
        // Counted a read a range, as the other languages' runners count.
        index.set_coalesce(false);
        index.reset_stats();
        let found = block_on(mokuji::query::locate(
            &index,
            case.lat,
            case.lon,
            &mokuji::query::LocateOptions::default(),
        ))
        .expect(&case.name);
        let what = format!("{} ({})", case.name, case.fixture);
        assert_eq!(found.cell, case.cell, "{what}");
        assert_eq!(found.candidates, case.candidates, "{what}");
        let inside: Vec<_> = found.inside.iter().map(|p| p.label.clone()).collect();
        assert_eq!(inside, case.inside, "{what}");
        assert_eq!(index.stats().reads, case.reads, "{what}: read count");
    }
}

#[test]
fn the_digest_is_the_hash_the_specification_describes() {
    // Recomputed here from the bytes, as SPEC.md §5.9 states it: the header
    // from the version to the statistics, then every other section by the
    // table, in its order. `dict-deflate` stores sections compressed, so the
    // codec byte is not always zero.
    use sha2::{Digest, Sha256};
    for name in ["names", "dict-deflate"] {
        let bytes = load(name);
        let index = block_on(Index::open(SliceReader::new(bytes.clone()))).unwrap();
        let mut digest = Sha256::new();
        digest.update(&bytes[8..32]);
        for s in index.sections() {
            if s.id == SectionId::DIGEST {
                continue;
            }
            digest.update(s.id.0.to_le_bytes());
            digest.update([s.codec.byte()]);
            digest.update(s.length.to_le_bytes());
            digest.update(&bytes[s.offset as usize..(s.offset + s.length) as usize]);
        }
        let want = mokuji::meta::ContentHash::sha2_256(&digest.finalize());
        assert_eq!(index.digest(), Some(want), "{name}");
    }
    let deflate = block_on(Index::open(SliceReader::new(load("dict-deflate")))).unwrap();
    assert!(deflate
        .sections()
        .iter()
        .any(|s| s.codec != mokuji::format::SectionCodec::Raw));
}

#[test]
fn a_digest_by_an_unknown_algorithm_is_none_whatever_its_length() {
    let mut bytes = load("names");
    let index = block_on(Index::open(SliceReader::new(bytes.clone()))).unwrap();
    let at = index
        .sections()
        .iter()
        .find(|s| s.id == SectionId::DIGEST)
        .unwrap()
        .offset as usize;
    bytes[at] = 2;
    // And 32 bytes long, which only SHA-256's 33 rule out: the digest is the
    // second entry of the table, after the metadata.
    let entry = 64 + 24;
    assert_eq!(bytes[entry], 0x02);
    bytes[entry + 16..entry + 24].copy_from_slice(&32u64.to_le_bytes());
    let unknown = block_on(Index::open(SliceReader::new(bytes))).unwrap();
    assert_eq!(unknown.digest(), None);
    let companion = block_on(Index::open(SliceReader::new(load("names-companion")))).unwrap();
    assert!(!companion.bound_to(&unknown).unwrap());
}

#[test]
fn a_malformed_binding_is_refused_when_asked_about() {
    // `names-companion` with the first digit of its bound digest made `G`,
    // which is no hexadecimal digit: the file opens, and the pair is refused.
    let mut bytes = load("names-companion");
    let key = b"fdigestxIsha2-256:";
    let at = bytes
        .windows(key.len())
        .position(|w| w == key)
        .expect("the companion states a digest")
        + key.len();
    bytes[at] = b'G';
    let companion = block_on(Index::open(SliceReader::new(bytes))).unwrap();
    let names = block_on(Index::open(SliceReader::new(load("names")))).unwrap();
    assert!(companion.bound_to(&names).is_err());
}

#[test]
fn a_source_entry_that_is_not_a_map_is_refused_when_asked_about() {
    // SPEC.md §6 makes every source entry a map; one that is not is a
    // malformed entry, and SPEC.md §6.1 makes the answer an error.
    use mokuji::meta::{cbor_map, encode, Value};
    use mokuji::write::{Builder, Options};
    let names = block_on(Index::open(SliceReader::new(load("names")))).unwrap();
    let mut builder = Builder::new(Options::default()).unwrap();
    builder.add_document(b"0".to_vec()).unwrap();
    builder.add_posting(b"sea", 0, 1).unwrap();
    let meta = encode(&cbor_map(vec![(
        "source",
        Value::Array(vec![Value::Text("names.mokuji".into())]),
    )]));
    let companion = block_on(Index::open(SliceReader::new(
        builder.finish(&meta).unwrap(),
    )))
    .unwrap();
    assert!(companion.bound_to(&names).is_err());
}

#[test]
fn coalescing_never_costs_more_than_the_cases_say() {
    // Reading neighbouring blocks as one can only lower the count, and must
    // not change an answer.
    let suite = suite();
    for case in &suite.case {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open(&reader)).expect(&case.name);
        assert!(index.coalesce());
        reader.reset();
        let query: Vec<&[u8]> = case.query.iter().map(|t| t.as_bytes()).collect();
        let matches = block_on(index.search(&query)).expect(&case.name);
        let docs: Vec<u64> = matches.iter().map(|m| m.doc).collect();
        assert_eq!(docs, case.docs, "{}: documents", case.name);
        assert!(reader.reads() <= case.reads, "{}: read count", case.name);
    }
    for case in &suite.completion {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open(&reader)).expect(&case.name);
        reader.reset();
        let (docs, _) =
            block_on(index.complete(case.prefix.as_bytes(), case.limit)).expect(&case.name);
        let payloads: Vec<String> = block_on(index.payload_span(&docs))
            .expect(&case.name)
            .iter()
            .map(ToString::to_string)
            .collect();
        assert_eq!(docs, case.docs, "{}: documents", case.name);
        assert_eq!(payloads, case.payloads, "{}: payloads", case.name);
        assert!(reader.reads() <= case.reads, "{}: read count", case.name);
    }
    for case in &suite.payload {
        let reader = CountingReader::new(SliceReader::new(load(&case.fixture)));
        let index = block_on(Index::open(&reader)).expect(&case.name);
        reader.reset();
        let payloads: Vec<String> = block_on(index.payload_span(&case.docs))
            .expect(&case.name)
            .iter()
            .map(ToString::to_string)
            .collect();
        assert_eq!(payloads, case.payloads, "{}: payloads", case.name);
        assert!(reader.reads() <= case.reads, "{}: read count", case.name);
    }
}

/// Opens the file and asks the case's question, returning the step that
/// refused it, or `None` when every step answered.
fn refused_at(case: &Malformed) -> Option<&'static str> {
    let reader = SliceReader::new(load(&case.fixture));
    let Ok(index) = block_on(Index::open(&reader)) else {
        return Some("open");
    };
    // The section reader holds the metadata as bytes; what it says is read by
    // `meta`, as `MokujiIndex::open` reads it.
    if mokuji::meta::Meta::parse(index.meta()).is_err() {
        return Some("open");
    }
    if let Some(term) = &case.query {
        let Ok(entry) = block_on(index.lookup(term.as_bytes())) else {
            return Some("lookup");
        };
        let entry = entry?;
        let Ok(postings) = block_on(index.postings(&entry)) else {
            return Some("postings");
        };
        return block_on(index.payload_span(&postings.docs))
            .is_err()
            .then_some("payload");
    }
    if let Some(prefix) = &case.prefix {
        let limit = case.limit.expect("a prefix case has a limit");
        // The completion alone, as the other languages' harnesses ask it.
        return block_on(index.complete(prefix.as_bytes(), limit))
            .is_err()
            .then_some("complete");
    }
    // Columns are decoded when the file is opened, so one that opened has
    // accepted them.
    assert!(
        case.attribute.is_some(),
        "{}: the case asks nothing",
        case.name
    );
    None
}

#[test]
fn every_malformed_file_is_rejected_without_a_panic() {
    let suite = suite();
    assert!(
        !suite.malformed.is_empty(),
        "no malformed cases were loaded"
    );

    let mut accepted = Vec::new();
    for case in &suite.malformed {
        // A panic is a failure as much as an acceptance is: §8 asks for a
        // clean refusal.
        match std::panic::catch_unwind(|| refused_at(case)) {
            Ok(Some(at)) => {
                if let Some(expected) = &case.refused_at {
                    if at != expected {
                        accepted.push(format!(
                            "{} refused at {at}, not {expected} ({})",
                            case.name, case.rule
                        ));
                    }
                }
            }
            Ok(None) => accepted.push(format!("{} accepted ({})", case.name, case.rule)),
            Err(_) => accepted.push(format!("{} panicked ({})", case.name, case.rule)),
        }
    }
    assert!(accepted.is_empty(), "\n{}", accepted.join("\n"));
}

#[test]
fn a_fixture_states_its_license_and_credit() {
    let index = block_on(Index::open(SliceReader::new(load("names")))).unwrap();
    let meta = mokuji::meta::Meta::parse(index.meta()).unwrap();
    assert_eq!(meta.license.as_deref(), Some("CC0-1.0"));
    assert_eq!(
        meta.attribution.as_deref(),
        Some("Mokuji conformance fixtures")
    );
}

#[test]
fn metadata_holding_any_cbor_value_opens_and_its_attrs_read() {
    use mokuji::meta::Value;
    // A float, a boolean and a null in attrs, and every other type, not
    // canonically, under a key no version defines (cases.toml, `tiny-lenient`).
    let index = block_on(mokuji::MokujiIndex::open(SliceReader::new(load(
        "tiny-lenient",
    ))))
    .unwrap();
    let attrs = index.meta().attrs.as_ref().unwrap();
    assert_eq!(attrs.get("ratio"), Some(&Value::Float(0.5)));
    assert_eq!(attrs.get("public"), Some(&Value::Bool(true)));
    assert_eq!(attrs.get("note"), Some(&Value::Null));
    // Read, and not canonical, which is `mokuji verify`'s to refuse.
    assert!(mokuji::meta::decode_canonical(index.index().meta()).is_err());
    assert!(mokuji::meta::decode_canonical(load_meta("tiny").as_slice()).is_ok());
}

fn load_meta(fixture: &str) -> Vec<u8> {
    let index = block_on(Index::open(SliceReader::new(load(fixture)))).unwrap();
    index.meta().to_vec()
}

#[test]
fn opening_the_file_costs_one_read() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    block_on(Index::open(&reader)).unwrap();
    assert_eq!(reader.reads(), 1);
}

/// A file of `docs` documents, one to a payload block, so that its payload
/// offsets, which are resident, take 8 bytes a document.
fn one_document_a_block(docs: u64) -> Vec<u8> {
    one_document_a_block_with(docs, usize::MAX)
}

/// The same, with its payload offsets in chunks past `above` blocks.
fn one_document_a_block_with(docs: u64, above: usize) -> Vec<u8> {
    use mokuji::write::{Builder, Options};
    let mut builder = Builder::new(Options {
        docs_per_payload_block: 1,
        chunk_payload_offsets_above: above,
        // A million blocks deflated one by one would make this the slowest
        // test in the suite, for nothing it asks about.
        compress: false,
        ..Options::default()
    })
    .unwrap();
    for doc in 0..docs {
        builder.add_document(doc.to_string().into_bytes()).unwrap();
    }
    for doc in 0..docs {
        builder.add_posting(b"all", doc, 1).unwrap();
    }
    builder.finish(&identity_meta()).unwrap()
}

/// Metadata for a file built here: the `identity` tokenizer, and nothing a
/// test asks about.
fn identity_meta() -> Vec<u8> {
    use mokuji::meta::{cbor_map, ContentHash, Generator, Meta, Source, Tokenizer, Value};
    let meta = Meta {
        generation: 1,
        sources: vec![Source {
            content_hash: ContentHash::sha2_256(&[0; 32]),
            ..Source::default()
        }],
        generator: Generator {
            name: "test".into(),
            version: "0".into(),
            params: cbor_map(Vec::<(String, Value)>::new()),
        },
        tokenizer: Tokenizer {
            id: "identity".into(),
            params: cbor_map(Vec::<(String, Value)>::new()),
        },
        profile: None,
        attrs: None,
        license: None,
        attribution: None,
    };
    meta.encode().unwrap()
}

#[test]
fn a_resident_set_that_fits_the_opening_read_costs_that_read_alone() {
    // 12 KB of payload offsets, within the 16 KiB a reader asks for first of
    // a file whose length it knows.
    let reader = CountingReader::new(SliceReader::new(one_document_a_block(1_500)));
    block_on(Index::open(&reader)).unwrap();
    assert_eq!(reader.reads(), 1);
}

#[test]
fn a_resident_set_past_the_opening_read_of_its_file_costs_one_read_more() {
    // 160 KB of payload offsets in a file of 290 KB: the opening read is a
    // 256th of a file whose length is known, at least 16 KiB, so this is the
    // rare file whose resident set is most of it.
    let reader = CountingReader::new(SliceReader::new(one_document_a_block(20_000)));
    block_on(Index::open(&reader)).unwrap();
    assert_eq!(reader.reads(), 2);
}

#[test]
fn a_resident_dictionary_past_what_opening_read_costs_one_read_more() {
    // The 290 KB file again: opening reads its first 16 KiB and then the rest
    // of its offsets, and the dictionary lies past both, after the postings.
    let bytes = one_document_a_block(20_000);
    let plain = CountingReader::new(SliceReader::new(bytes.clone()));
    block_on(Index::open(&plain)).unwrap();
    let held = CountingReader::new(SliceReader::new(bytes));
    let options = OpenOptions {
        resident_dictionary: true,
        ..OpenOptions::default()
    };
    block_on(Index::open_with(&held, options)).unwrap();
    assert_eq!((plain.reads(), held.reads()), (2, 3));
}

#[test]
fn opaque_payload_is_read_as_stored_and_integers_as_integers() {
    use mokuji::read::Payload;
    use mokuji::write::{Builder, Options, PayloadEncoding};
    // Bytes that are not UTF-8, which the other readers' text would turn into
    // replacement characters, and which their payloadBytes returns as stored.
    let stored = [vec![0xff, 0x00, 0xc3], vec![0x80]];
    let mut builder = Builder::new(Options::default()).unwrap();
    for bytes in &stored {
        builder.add_document(bytes.clone()).unwrap();
    }
    for (doc, term) in [b"a", b"b"].into_iter().enumerate() {
        builder.add_posting(term, doc as u64, 1).unwrap();
    }
    let file = builder.finish(&identity_meta()).unwrap();
    let index = block_on(Index::open(SliceReader::new(file))).unwrap();
    let got = block_on(index.payload_span(&[1, 0])).unwrap();
    assert_eq!(
        got,
        vec![
            Payload::Opaque(stored[1].clone()),
            Payload::Opaque(stored[0].clone())
        ]
    );
    // Integers are integers, which the others refuse to read as bytes.
    let mut ints = Builder::new(Options {
        payload: PayloadEncoding::Ints {
            values_per_doc: 1,
            scale_exponent: 0,
        },
        ..Options::default()
    })
    .unwrap();
    ints.add_document_values(&[7]).unwrap();
    ints.add_posting(b"a", 0, 1).unwrap();
    let numbers = block_on(Index::open(SliceReader::new(
        ints.finish(&identity_meta()).unwrap(),
    )))
    .unwrap();
    assert!(matches!(
        block_on(numbers.read_payload(0)).unwrap(),
        Payload::Ints { ref values, .. } if values == &[7]
    ));
}

#[test]
fn a_resident_set_of_megabytes_costs_one_read_more() {
    // 9.6 MB of payload offsets, read in one span after the opening read,
    // however wide, as every reader reads it.
    let reader = CountingReader::new(SliceReader::new(one_document_a_block(1_200_000)));
    block_on(Index::open(&reader)).unwrap();
    assert_eq!(reader.reads(), 2);
}

#[test]
fn offsets_in_chunks_cost_megabytes_nothing_at_open_and_a_read_a_chunk() {
    // The same 1,200,000 blocks with the writer's default: offsets in chunks
    // of 16,384 blocks, so what is resident is 616 bytes of chunk index, and
    // opening is the opening read alone (SPEC.md §5.5.1a).
    let reader = CountingReader::new(SliceReader::new(one_document_a_block_with(
        1_200_000,
        mokuji::write::Options::default().chunk_payload_offsets_above,
    )));
    let index = block_on(Index::open_with(
        &reader,
        OpenOptions {
            coalesce: false,
            ..OpenOptions::default()
        },
    ))
    .unwrap();
    assert_eq!(reader.reads(), 1);

    // Two documents in one chunk, and one in another: two chunks, three
    // blocks.
    reader.reset();
    let got = block_on(index.payload_span(&[5, 16_000, 900_000])).unwrap();
    assert_eq!(reader.reads(), 5);
    let text = |p: &mokuji::read::Payload| match p {
        mokuji::read::Payload::Opaque(bytes) => String::from_utf8(bytes.clone()).unwrap(),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        got.iter().map(text).collect::<Vec<_>>(),
        ["5", "16000", "900000"]
    );

    // Held once read: the same chunks again cost only their blocks.
    reader.reset();
    block_on(index.payload_span(&[6, 900_001])).unwrap();
    assert_eq!(reader.reads(), 2);
}

#[test]
fn offsets_in_chunks_held_from_open_cost_one_read_and_none_per_query() {
    // The same file, its chunks read at open: one read more than opening,
    // however many chunks, and then a query reads only its blocks, as with
    // resident offsets.
    let reader = CountingReader::new(SliceReader::new(one_document_a_block_with(
        1_200_000,
        mokuji::write::Options::default().chunk_payload_offsets_above,
    )));
    let index = block_on(Index::open_with(
        &reader,
        OpenOptions {
            coalesce: false,
            resident_payload_offsets: true,
            ..OpenOptions::default()
        },
    ))
    .unwrap();
    assert_eq!(reader.reads(), 2);

    reader.reset();
    let got = block_on(index.payload_span(&[5, 16_000, 900_000, 1_199_999])).unwrap();
    assert_eq!(reader.reads(), 4);
    let text = |p: &mokuji::read::Payload| match p {
        mokuji::read::Payload::Opaque(bytes) => String::from_utf8(bytes.clone()).unwrap(),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        got.iter().map(text).collect::<Vec<_>>(),
        ["5", "16000", "900000", "1199999"]
    );
}

#[test]
fn the_header_carries_the_statistics_scoring_needs() {
    let reader = SliceReader::new(load("tiny"));
    let index = block_on(Index::open(reader)).unwrap();
    let header = index.header();

    // The format supplies N and the mean document length and stops there;
    // applying them is outside the specification (SPEC.md §1).
    assert_eq!(header.num_docs, 4);
    assert_eq!(header.avg_doclen(), Some(2.0));
}

#[test]
fn a_term_before_every_block_costs_no_read_at_all() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    // `aomori` sorts before `chiyoda`, the first boundary key, so the resident
    // index settles it without touching the file.
    assert!(block_on(index.lookup(b"aomori")).unwrap().is_none());
    assert_eq!(reader.reads(), 0);
}

#[test]
fn doc_freq_and_the_postings_run_must_agree() {
    let mut bytes = load("tiny");
    let header = Header::parse(&bytes).unwrap();
    let start = header.section_table_offset as usize;
    let end = start + header.section_table_len as usize;
    let sections = parse_section_table(&bytes[start..end], header.section_count).unwrap();
    let blocks = sections
        .iter()
        .find(|s| s.id == SectionId::TERM_BLOCKS)
        .unwrap();

    // The first block is `entry_count`, `first_term_id`, then the first entry:
    // a front-coded key of `chiyoda` in nine bytes, then its `doc_freq`.
    let doc_freq = blocks.offset as usize + 2 + 2 + 7;
    assert_eq!(bytes[doc_freq], 1);
    // Claiming two documents for a run holding one must be caught rather than
    // trusted: the dictionary and the postings are separate sections, and
    // nothing but this check ties them together.
    bytes[doc_freq] = 2;

    let index = block_on(Index::open(SliceReader::new(bytes))).unwrap();
    assert!(block_on(index.search(&[b"chiyoda"])).is_err());
}

#[test]
fn a_prefix_range_within_one_block_costs_one_read() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    // `chiyoda` and `chuo` share a block, and the next block begins with
    // `osaka`, which the resident index shows cannot extend the range. So the
    // second block is never fetched.
    let matches = block_on(index.prefix(b"ch", 100)).unwrap();
    let terms: Vec<&[u8]> = matches.iter().map(|(term, _)| term.as_slice()).collect();

    assert_eq!(terms, [b"chiyoda".as_slice(), b"chuo".as_slice()]);
    assert_eq!(reader.reads(), 1);
}

#[test]
fn a_prefix_matching_nothing_costs_at_most_one_read() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    assert!(block_on(index.prefix(b"kyo", 100)).unwrap().is_empty());
    assert!(reader.reads() <= 1);
}

#[test]
fn a_prefix_matching_everything_reads_every_block() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    let matches = block_on(index.prefix(b"", 100)).unwrap();
    assert_eq!(matches.len(), 5);
    // Three blocks of two terms. Reading all of them is the honest cost of
    // asking for all of them.
    assert_eq!(reader.reads(), 3);
}

#[test]
fn a_limit_stops_the_scan_early() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    let matches = block_on(index.prefix(b"", 2)).unwrap();
    assert_eq!(matches.len(), 2);
    assert_eq!(reader.reads(), 1);
}

#[test]
fn a_prefix_range_reads_its_postings_in_one_request() {
    // `names` stores every run, where `tiny` writes short postings inline.
    let reader = CountingReader::new(SliceReader::new(load("names")));
    let index = block_on(Index::open(&reader)).unwrap();

    let matches = block_on(index.prefix(b"bl", 100)).unwrap();
    let entries: Vec<_> = matches.iter().map(|(_, entry)| entry.clone()).collect();
    let stored = entries.iter().filter(|e| e.run_len() > 0).count();
    assert!(stored >= 2, "the prefix needs several runs to test this");
    reader.reset();

    // Postings are written in term order, so a contiguous range of terms has a
    // contiguous range of runs: several runs, one read.
    let postings = block_on(index.postings_span(&entries)).unwrap();
    assert_eq!(reader.reads(), 1);
    assert_eq!(postings.len(), entries.len());
}

#[test]
fn postings_the_dictionary_states_cost_no_read() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();

    // `chiyoda` is implied and `chuo` inline (SPEC.md §5.3.4): the term block
    // that found them holds their postings too.
    let matches = block_on(index.prefix(b"ch", 100)).unwrap();
    let entries: Vec<_> = matches.iter().map(|(_, entry)| entry.clone()).collect();
    reader.reset();
    let postings = block_on(index.postings_span(&entries)).unwrap();
    assert_eq!(reader.reads(), 0);
    assert_eq!(postings[0].docs, [0]);
    assert_eq!(postings[1].docs, [1, 3]);
}

#[test]
fn the_document_lengths_are_the_ones_the_fixture_recorded() {
    let index = block_on(Index::open(SliceReader::new(load("tiny")))).unwrap();

    // Written by the Python implementation, read by this one. Every document in
    // the fixture is two tokens long.
    assert_eq!(index.doc_lengths(), Some([2u64, 2, 2, 2].as_slice()));
    assert_eq!(index.doc_length(3), Some(2));
    assert_eq!(index.doc_length(4), None);

    // And they agree with the header, which carries only the total.
    let header = index.header();
    assert_eq!(
        header.sum_doclen,
        index.doc_lengths().unwrap().iter().sum::<u64>()
    );
}

#[test]
fn an_index_without_lengths_says_so() {
    // A dictionary index has nothing to normalize, so it does not carry them.
    let index = block_on(Index::open(SliceReader::new(load("dict")))).unwrap();
    assert_eq!(index.doc_lengths(), None);
    assert_eq!(index.doc_length(0), None);
}

#[test]
fn the_attribute_column_is_the_one_the_fixture_recorded() {
    let index = block_on(Index::open(SliceReader::new(load("dict")))).unwrap();

    // Written by the Python implementation, read by this one.
    let column = index.column("importance").expect("present");
    assert_eq!(column.values, [40, 90, 85, 70, 60]);
    assert_eq!(column.scale_exponent, 0);
    assert_eq!(index.columns().len(), 1);
    assert!(index.column("popularity").is_none());

    // Available without touching payload, which is the whole point.
    let reader = CountingReader::new(SliceReader::new(load("dict")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();
    assert_eq!(index.column("importance").unwrap().values.len(), 5);
    assert_eq!(reader.reads(), 0);
}

#[test]
fn the_positions_are_the_ones_the_fixture_recorded() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    assert!(index.has_positions());

    // Written by the Python implementation, read by this one. Every document is
    // "<something> <something>", so the second word sits at position 1.
    let entry = block_on(index.lookup(b"chuo")).unwrap().expect("present");
    let postings = block_on(index.postings(&entry)).unwrap();
    let positions = block_on(index.positions(&entry, &postings)).unwrap();

    assert_eq!(postings.docs, [1, 3]);
    assert_eq!(positions, vec![vec![1u64], vec![1]]);

    let entry = block_on(index.lookup(b"tokyo")).unwrap().expect("present");
    let postings = block_on(index.postings(&entry)).unwrap();
    let positions = block_on(index.positions(&entry, &postings)).unwrap();
    assert_eq!(postings.docs, [0, 1, 2]);
    assert_eq!(positions, vec![vec![0u64], vec![0], vec![0]]);
}

#[test]
fn a_query_that_asks_no_phrase_never_reads_the_positions() {
    let reader = CountingReader::new(SliceReader::new(load("tiny")));
    let index = block_on(Index::open(&reader)).unwrap();
    reader.reset();

    // The point of putting positions in their own section: they cost bytes in
    // the file and no reads in a query that does not want them.
    let matches = block_on(index.search(&[b"tokyo", b"chuo"])).unwrap();
    assert_eq!(matches.len(), 1);
    // Two term blocks, `tokyo`'s run, one payload block; `chuo`'s postings are
    // inline in its entry.
    assert_eq!(reader.reads(), 4);
}
