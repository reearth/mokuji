//! End-to-end tests of the command line tool.
//!
//! These run the real binary rather than calling into it, because what is being
//! checked includes the exit status: a `verify` that prints a complaint and
//! exits zero is worse than one that does not run at all, since it would pass
//! in a pipeline.

use std::path::Path;
use std::process::{Command, Output};

use mokuji::format::{parse_section_table, Header, SectionId};

const CORPUS: &str = "tokyo chiyoda\t35.694,139.754\n\
                      tokyo chuo\t35.671,139.772\n\
                      tokyo shibuya\t35.664,139.698\n\
                      osaka chuo\t34.681,135.513\n";

fn mokuji(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_mokuji"))
        .args(args)
        .output()
        .expect("running mokuji")
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn build_into(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let corpus = dir.join("corpus.tsv");
    let index = dir.join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--terms-per-block",
        "2",
        "--docs-per-payload-block",
        "2",
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    (corpus, index)
}

#[test]
fn builds_an_index_that_can_be_searched() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());

    let output = mokuji(&["search", index.to_str().unwrap(), "tokyo", "chuo"]);
    assert!(output.status.success());

    // Document, score, payload: the index carries document lengths, so the
    // sample scorer ranks rather than returning them in document order.
    let line = stdout(&output);
    let fields: Vec<&str> = line.trim().split('\t').collect();
    assert_eq!(fields.len(), 3, "got {line:?}");
    assert_eq!(fields[0], "1");
    assert!(
        fields[1].parse::<f64>().is_ok(),
        "score was {:?}",
        fields[1]
    );
    assert_eq!(fields[2], "35.671,139.772");
}

#[test]
fn building_twice_produces_identical_files() {
    let dir = tempfile::tempdir().unwrap();
    let (_, first) = build_into(dir.path());
    let bytes = std::fs::read(&first).unwrap();

    let second = tempfile::tempdir().unwrap();
    let (_, second) = build_into(second.path());

    // The paths differ, and the recorded URI with them, so only the index
    // proper is compared: everything after the metadata section and the
    // digest, which covers the metadata (SPEC.md §5.9).
    let header = Header::parse(&bytes).unwrap();
    let start = header.section_table_offset as usize;
    let end = start + header.section_table_len as usize;
    let sections = parse_section_table(&bytes[start..end], header.section_count).unwrap();
    let digest = sections.iter().find(|s| s.id == SectionId::DIGEST).unwrap();
    let meta = sections.iter().find(|s| s.id == SectionId::META).unwrap();
    assert_eq!(digest.offset, meta.offset + meta.length);
    let after_digest = (digest.offset + digest.length) as usize;

    let other = std::fs::read(&second).unwrap();
    assert_eq!(bytes.len(), other.len());
    assert_eq!(bytes[after_digest..], other[after_digest..]);
}

#[test]
fn verify_accepts_the_source_it_was_built_from() {
    let dir = tempfile::tempdir().unwrap();
    let (corpus, index) = build_into(dir.path());

    let output = mokuji(&[
        "verify",
        index.to_str().unwrap(),
        "--source",
        corpus.to_str().unwrap(),
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout(&output).contains("matches the recorded provenance"));
}

#[test]
fn verify_rejects_a_source_the_index_did_not_come_from() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());
    let other = dir.path().join("other.tsv");
    std::fs::write(&other, "kyoto\t35.011,135.768\n").unwrap();

    let output = mokuji(&[
        "verify",
        index.to_str().unwrap(),
        "--source",
        other.to_str().unwrap(),
    ]);
    assert!(!output.status.success(), "verify accepted the wrong source");
}

#[test]
fn verify_reports_when_provenance_was_not_checked() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());

    // Verifying structure without a source is useful, but must not read as a
    // provenance check that passed.
    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(output.status.success());
    assert!(stdout(&output).contains("provenance not checked"));
}

#[test]
fn verify_rejects_a_corrupted_postings_run() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());

    let mut bytes = std::fs::read(&index).unwrap();
    let header = Header::parse(&bytes).unwrap();
    let start = header.section_table_offset as usize;
    let end = start + header.section_table_len as usize;
    let sections = parse_section_table(&bytes[start..end], header.section_count).unwrap();
    let postings = sections
        .iter()
        .find(|s| s.id == SectionId::POSTINGS)
        .unwrap();
    // The codec byte of the first run. A query that never touches this term
    // would not notice; verify reads every run, which is the point of it.
    bytes[postings.offset as usize] = 0xff;
    std::fs::write(&index, &bytes).unwrap();

    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(!output.status.success(), "verify accepted a corrupted run");
}

#[test]
fn verify_rejects_a_truncated_file() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());

    let mut bytes = std::fs::read(&index).unwrap();
    bytes.truncate(bytes.len() - 8);
    std::fs::write(&index, &bytes).unwrap();

    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(!output.status.success(), "verify accepted a truncated file");
}

#[test]
fn build_rejects_a_corpus_without_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("bad.tsv");
    std::fs::write(&corpus, "no tab on this line\n").unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
    ]);
    assert!(!output.status.success());
}

/// The address demo in miniature: a hierarchy of keys, one term per document,
/// answered by prefix rather than by intersection.
const ADDRESSES: &str = "\
東京都千代田区丸の内一丁目1番地\t35.6810,139.7670\n\
東京都千代田区丸の内一丁目2番地\t35.6811,139.7671\n\
東京都千代田区丸の内二丁目1番地\t35.6820,139.7680\n\
東京都千代田区大手町一丁目1番地\t35.6870,139.7660\n\
大阪府大阪市中央区本町一丁目1番地\t34.6820,135.5010\n";

#[test]
fn an_address_index_answers_by_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("addresses.tsv");
    let index = dir.path().join("addresses.mokuji");
    std::fs::write(&corpus, ADDRESSES).unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--tokenizer",
        "identity",
        "--terms-per-block",
        "2",
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let output = mokuji(&["prefix", index.to_str().unwrap(), "東京都千代田区丸の内"]);
    assert!(output.status.success());
    let printed = stdout(&output);
    let lines: Vec<&str> = printed.lines().collect();
    assert_eq!(lines.len(), 3, "got {lines:?}");
    assert!(lines[0].starts_with("東京都千代田区丸の内一丁目1番地\t35.6810"));
    assert!(lines[2].starts_with("東京都千代田区丸の内二丁目1番地"));
}

#[test]
fn a_prefix_matching_nothing_returns_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("addresses.tsv");
    let index = dir.path().join("addresses.mokuji");
    std::fs::write(&corpus, ADDRESSES).unwrap();
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--tokenizer",
        "identity",
    ]);

    let output = mokuji(&["prefix", index.to_str().unwrap(), "京都府"]);
    assert!(output.status.success());
    assert!(stdout(&output).trim().is_empty());
}

#[test]
fn the_tokenizer_is_recorded_in_the_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("addresses.tsv");
    let index = dir.path().join("addresses.mokuji");
    std::fs::write(&corpus, ADDRESSES).unwrap();
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--tokenizer",
        "identity",
    ]);

    // Provenance is only repeatable if the analyzer is named, since the same
    // corpus tokenized differently is a different index.
    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(stdout(&output).contains("tokenizer       identity"));
}

#[test]
fn build_rejects_an_unregistered_tokenizer() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("addresses.tsv");
    std::fs::write(&corpus, ADDRESSES).unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--tokenizer",
        "kuromoji",
    ]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("TOKENIZERS.md"));
}

#[test]
fn build_records_the_register_a_corpus_came_from() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let register = dir.path().join("register.csv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    std::fs::write(
        &register,
        "the source of truth this corpus was converted from\n",
    )
    .unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--source",
        register.to_str().unwrap(),
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    // An index converted from a published register should name the register,
    // not only the intermediate file the builder happened to read.
    let output = mokuji(&[
        "verify",
        index.to_str().unwrap(),
        "--source",
        register.to_str().unwrap(),
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout(&output).contains("matches the recorded provenance"));

    // And the corpus it read is still recorded, so both links in the chain are
    // checkable.
    let output = mokuji(&[
        "verify",
        index.to_str().unwrap(),
        "--source",
        corpus.to_str().unwrap(),
    ]);
    assert!(output.status.success());
}

#[test]
fn build_records_where_and_when_a_source_came_from() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let register = dir.path().join("register.csv.zip");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    std::fs::write(&register, "the archive as the publisher serves it\n").unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--source",
        register.to_str().unwrap(),
        "--source-uri",
        "https://example.com/register.csv.zip",
        "--source-modified",
        "2026-11-15T15:41:42Z",
        "--source-retrieved",
        "2026-11-20",
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let output = mokuji(&[
        "verify",
        index.to_str().unwrap(),
        "--source",
        register.to_str().unwrap(),
    ]);
    assert!(output.status.success());
    let text = stdout(&output);
    // The URI replaces the builder's path, which is no use to anyone else.
    assert!(
        text.contains("https://example.com/register.csv.zip"),
        "{text}"
    );
    // Once, where verify names the file it was handed; not in the record.
    assert_eq!(
        text.matches(register.to_str().unwrap()).count(),
        1,
        "{text}"
    );
    assert!(text.contains("modified 2026-11-15T15:41:42Z"), "{text}");
    assert!(text.contains("retrieved 2026-11-20"), "{text}");
    assert!(text.contains("matches the recorded provenance"), "{text}");
}

#[test]
fn build_rejects_a_source_date_it_cannot_read() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();

    for flags in [
        // Describes no source.
        &["--source-modified", "2026-11-15"][..],
        // An HTTP date, not RFC 3339.
        &[
            "--source",
            corpus.to_str().unwrap(),
            "--source-modified",
            "Sun, 15 Nov 2026 15:41:42 GMT",
        ][..],
        // Said twice.
        &[
            "--source",
            corpus.to_str().unwrap(),
            "--source-retrieved",
            "2026-11-20",
            "--source-retrieved",
            "2026-11-21",
        ][..],
    ] {
        let mut args = vec!["build", corpus.to_str().unwrap(), index.to_str().unwrap()];
        args.extend_from_slice(flags);
        let output = mokuji(&args);
        assert!(!output.status.success(), "accepted {flags:?}");
    }
    assert!(!index.exists());
}

#[test]
fn a_profile_and_its_parameters_are_recorded_in_the_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--profile",
        "geohash-cover",
        "--profile-param",
        "precisions=[6,7]",
        "--profile-param",
        "geometry=\"delta-int-1e6\"",
    ]);
    let output = mokuji(&["verify", index.to_str().unwrap()]);
    let out = stdout(&output);
    assert!(out.contains("profile         geohash-cover"), "{out}");
    assert!(out.contains("  precisions = [6,7]"), "{out}");
    assert!(out.contains("  geometry = \"delta-int-1e6\""), "{out}");

    // A parameter is JSON, and only what the metadata can hold.
    for flags in [
        &["--profile-param", "precisions=[6,7]"][..],
        &[
            "--profile",
            "geohash-cover",
            "--profile-param",
            "precisions=6,7",
        ],
        &[
            "--profile",
            "geohash-cover",
            "--profile-param",
            "precisions=[-1]",
        ],
        &[
            "--profile",
            "geohash-cover",
            "--profile-param",
            "geometry=null",
        ],
        &["--profile", "geohash-cover", "--profile-param", "=1"],
        // Twice: the map would hold a key twice, which no reader opens.
        &[
            "--profile",
            "geohash-cover",
            "--profile-param",
            "precisions=[5]",
            "--profile-param",
            "precisions=[6]",
        ],
        &["--profile", "geohash-cover", "--profile", "x-other"],
        &["--profile", ""],
        &["--meta", "a=1", "--meta", "a=2"],
    ] {
        let other = dir.path().join("other.mokuji");
        let mut args = vec!["build", corpus.to_str().unwrap(), other.to_str().unwrap()];
        args.extend_from_slice(flags);
        let output = mokuji(&args);
        assert!(!output.status.success(), "accepted {flags:?}");
        assert!(!other.exists());
    }
}

#[test]
fn an_application_parameter_is_recorded_in_the_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--meta",
        "geohash-precisions=6,7",
    ]);

    // The format has no opinion about what an application needs to know to
    // query an index it did not build. It only has to carry it.
    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(stdout(&output).contains("attr            geohash-precisions = 6,7"));
}

#[test]
fn verify_refuses_metadata_a_reader_reads_but_that_is_not_canonical() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--meta",
        "a=x",
        "--meta",
        "b=y",
    ]);
    assert!(mokuji(&["verify", index.to_str().unwrap()])
        .status
        .success());

    // attrs {"a": "x", "b": "y"} rewritten as {"b": "y", "a": "x"}, the same
    // length: still well-formed, so the file opens and answers, but not in
    // canonical order.
    let mut bytes = std::fs::read(&index).unwrap();
    let canonical = b"\x61a\x61x\x61b\x61y";
    let at = bytes
        .windows(canonical.len())
        .position(|w| w == canonical)
        .unwrap();
    bytes[at..at + canonical.len()].copy_from_slice(b"\x61b\x61y\x61a\x61x");
    std::fs::write(&index, &bytes).unwrap();
    assert!(mokuji(&["search", index.to_str().unwrap(), "tokyo"])
        .status
        .success());
    let output = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("canonical"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn build_rejects_a_meta_entry_that_is_not_a_pair() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, CORPUS).unwrap();

    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--meta",
        "precisions",
    ]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("<key>=<value>"));
}

#[test]
fn application_metadata_does_not_change_a_file_that_declares_none() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, CORPUS).unwrap();
    let plain = dir.path().join("plain.mokuji");
    let again = dir.path().join("again.mokuji");
    mokuji(&["build", corpus.to_str().unwrap(), plain.to_str().unwrap()]);
    mokuji(&["build", corpus.to_str().unwrap(), again.to_str().unwrap()]);

    // An empty map would be a difference in the metadata of every index ever
    // built, for a feature almost none of them use.
    assert_eq!(
        std::fs::read(&plain).unwrap(),
        std::fs::read(&again).unwrap()
    );
}

/// Builds CORPUS into an index and returns its path, with the directory that
/// has to outlive it.
fn searchable() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    mokuji(&["build", corpus.to_str().unwrap(), index.to_str().unwrap()]);
    (dir, index)
}

#[test]
fn any_takes_the_union_where_the_default_takes_the_intersection() {
    let (_dir, index) = searchable();
    let path = index.to_str().unwrap();

    // No document holds both, so an intersection is empty.
    let strict = mokuji(&["search", path, "shibuya", "osaka"]);
    assert_eq!(stdout(&strict).lines().count(), 0);

    // A union finds both documents. This is what an n-gram query needs: one
    // character wrong and the intersection is empty for a term that is right.
    let loose = mokuji(&["search", path, "shibuya", "osaka", "--any"]);
    let lines = stdout(&loose);
    assert!(
        lines.contains("35.664,139.698"),
        "expected the shibuya record"
    );
    assert!(
        lines.contains("34.681,135.513"),
        "expected the osaka record"
    );
}

#[test]
fn any_ignores_a_term_that_is_not_in_the_dictionary() {
    let (_dir, index) = searchable();
    let path = index.to_str().unwrap();

    // A misspelling contributes nothing rather than emptying the result, which
    // is the whole point of scoring a union.
    let output = mokuji(&["search", path, "shibuya", "shibuyaa", "--any"]);
    assert!(stdout(&output).contains("35.664,139.698"));
}

#[test]
fn probe_fetches_postings_for_only_the_rarest_terms() {
    let (_dir, index) = searchable();
    let path = index.to_str().unwrap();

    // `tokyo` names three documents and `osaka` one; asked for one term, the
    // rarer is the one worth reading.
    let output = mokuji(&["search", path, "tokyo", "osaka", "--any", "--probe", "1"]);
    let report = String::from_utf8_lossy(&output.stderr).to_string();
    assert!(report.contains("probed:   osaka:1"), "{report}");
    assert!(report.contains("skipped:  1 term"), "{report}");
    assert!(stdout(&output).contains("34.681,135.513"));
    assert!(!stdout(&output).contains("35.664,139.698"));
}

#[test]
fn probe_needs_a_union() {
    let (_dir, index) = searchable();
    let output = mokuji(&["search", index.to_str().unwrap(), "tokyo", "--probe", "1"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("--any"));
}

#[test]
fn probe_and_phrase_are_incompatible() {
    let (_dir, index) = searchable();
    let output = mokuji(&[
        "search",
        index.to_str().unwrap(),
        "tokyo",
        "--any",
        "--probe",
        "1",
        "--phrase",
    ]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("in order"));
}

#[test]
fn an_application_section_rides_along_without_moving_anything() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, CORPUS).unwrap();
    let plain = dir.path().join("plain.mokuji");
    let carried = dir.path().join("carried.mokuji");
    let blob = dir.path().join("quantizer.bin");
    std::fs::write(&blob, b"a coarse quantizer, or whatever else").unwrap();

    mokuji(&["build", corpus.to_str().unwrap(), plain.to_str().unwrap()]);
    mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        carried.to_str().unwrap(),
        "--section",
        &format!("0x8000={}", blob.to_str().unwrap()),
    ]);

    let listing = stdout(&mokuji(&["info", carried.to_str().unwrap()]));
    assert!(listing.contains("0x8000 application"), "{listing}");

    // Attached last, so the file it was attached to is a prefix of this one.
    let a = std::fs::read(&plain).unwrap();
    let b = std::fs::read(&carried).unwrap();
    assert!(b.len() > a.len());
    assert!(b.ends_with(b"a coarse quantizer, or whatever else"));

    // And the index still reads.
    let found = stdout(&mokuji(&["search", carried.to_str().unwrap(), "tokyo"]));
    assert_eq!(found.lines().count(), 3);
    assert!(stdout(&mokuji(&["verify", carried.to_str().unwrap()])).contains("ok"));
}

#[test]
fn a_specified_section_cannot_be_supplied_by_an_application() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let blob = dir.path().join("blob.bin");
    std::fs::write(&corpus, CORPUS).unwrap();
    std::fs::write(&blob, b"not yours").unwrap();

    // 0x0020 is POSTINGS. Letting an application write one would let it
    // contradict the index it is attached to.
    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--section",
        &format!("0x0020={}", blob.to_str().unwrap()),
    ]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("application"));
}

const RANKED: &str = "tokyo chiyoda\tA\t10\n\
                      tokyo chuo\tB\t900\n\
                      tokyo shibuya\tC\t50\n\
                      osaka chuo\tD\t900\n";

#[test]
fn order_by_numbers_documents_by_a_column_highest_first() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, RANKED).unwrap();
    let build = |out: &Path| {
        mokuji(&[
            "build",
            corpus.to_str().unwrap(),
            out.to_str().unwrap(),
            "--attribute",
            "pop",
            "--order-by",
            "pop",
        ])
    };
    assert!(build(&index).status.success());

    // A term's run is in document order, which is now the order of the column:
    // B, then C, then A. The tie between B and D keeps the corpus order.
    let found = stdout(&mokuji(&["search", index.to_str().unwrap(), "tokyo"]));
    let docs: Vec<&str> = found
        .lines()
        .take(3)
        .map(|line| line.split('\t').next_back().unwrap())
        .collect();
    assert_eq!(docs, ["B", "C", "A"]);
    let chuo = stdout(&mokuji(&["search", index.to_str().unwrap(), "chuo"]));
    assert!(chuo.starts_with("0\t") && chuo.contains("\n1\t"), "{chuo}");

    let again = dir.path().join("again.mokuji");
    assert!(build(&again).status.success());
    assert_eq!(
        std::fs::read(&index).unwrap(),
        std::fs::read(&again).unwrap()
    );
}

#[test]
fn order_by_needs_a_declared_column() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, RANKED).unwrap();
    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--attribute",
        "pop",
        "--order-by",
        "population",
    ]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("not a declared attribute"));
}

/// Places under all their names, `name-list` style: U+001F between names.
const NAMES: &str = "Black Sea\u{1f}Černé moře\tBlack Sea\n\
                     Black Forest\u{1f}Schwarzwald\tBlack Forest\n\
                     Blackpool\tBlackpool\n\
                     Bled\tBled\n\
                     Tokyo\u{1f}東京\tTokyo\n";

fn names_index(dir: &Path, completions: &str) -> std::path::PathBuf {
    let corpus = dir.join("names.tsv");
    let index = dir.join("names.mokuji");
    std::fs::write(&corpus, NAMES).unwrap();
    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--tokenizer",
        "name-list",
        "--completions",
        completions,
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    index
}

#[test]
fn complete_answers_an_expensive_prefix_from_the_table() {
    let dir = tempfile::tempdir().unwrap();
    // `b`, `bl` and `bla`... are shared by at least three names.
    let index = names_index(dir.path(), "3,0,2");

    let output = mokuji(&["complete", index.to_str().unwrap(), "BL", "-n", "2"]);
    let out = stdout(&output);
    let err = String::from_utf8_lossy(&output.stderr);
    assert_eq!(out, "0\tBlack Sea\n1\tBlack Forest\n");
    assert!(err.contains("from the completions section"), "{err}");
    assert!(err.contains("0 before the payload"), "{err}");

    // `black s` is two names' worth, so it is cheap and walks the dictionary.
    let output = mokuji(&["complete", index.to_str().unwrap(), "Black S"]);
    assert_eq!(stdout(&output), "0\tBlack Sea\n");
    assert!(String::from_utf8_lossy(&output.stderr).contains("so it is cheap"));

    let verified = mokuji(&["verify", index.to_str().unwrap()]);
    assert!(verified.status.success(), "{}", stdout(&verified));
    assert!(stdout(&verified).contains("completions     "));
}

#[test]
fn verify_rejects_completions_that_break_their_promises() {
    let dir = tempfile::tempdir().unwrap();
    let built = std::fs::read(names_index(dir.path(), "3,0,2")).unwrap();
    let sections = |bytes: &[u8]| {
        let header = Header::parse(bytes).unwrap();
        let start = header.section_table_offset as usize;
        parse_section_table(
            &bytes[start..start + header.section_table_len as usize],
            header.section_count,
        )
        .unwrap()
    };
    let meta = sections(&built)
        .into_iter()
        .find(|s| s.id == SectionId::META)
        .map(|s| built[s.offset as usize..(s.offset + s.length) as usize].to_vec())
        .unwrap();

    // The same file stored raw, so that a promise can be broken by one byte.
    let corpus =
        mokuji::cli::corpus::parse(NAMES, mokuji::cli::corpus::Tokenizer::NameList, 0, false)
            .unwrap();
    let mut builder = mokuji::write::Builder::new(mokuji::write::Options {
        compress: false,
        completions: Some(mokuji::write::Completions {
            min_terms: 3,
            max_span: 0,
            docs_per_entry: 2,
        }),
        ..mokuji::write::Options::default()
    })
    .unwrap();
    for payload in &corpus.payloads {
        builder.add_document(payload.clone()).unwrap();
    }
    for (term, docs) in &corpus.postings {
        for (&doc, &freq) in docs {
            builder.add_posting(term, doc, freq).unwrap();
        }
    }
    let raw = builder.finish(&meta).unwrap();
    let at = sections(&raw)
        .into_iter()
        .find(|s| s.id == SectionId::COMPLETIONS)
        .expect("a completions section")
        .offset as usize;
    // Each broken promise is stamped with the digest of what it now holds, so
    // that it is the promise verify refuses and not the digest (SPEC.md §5.9).
    let check = |bytes: &[u8], name: &str| {
        use sha2::{Digest, Sha256};
        let mut bytes = bytes.to_vec();
        let mut digest = Sha256::new();
        digest.update(&bytes[8..32]);
        let mut stated = 0;
        for s in sections(&bytes) {
            if s.id == SectionId::DIGEST {
                stated = s.offset as usize + 1;
                continue;
            }
            digest.update(s.id.0.to_le_bytes());
            digest.update([s.codec.byte()]);
            digest.update(s.length.to_le_bytes());
            digest.update(&bytes[s.offset as usize..(s.offset + s.length) as usize]);
        }
        bytes[stated..stated + 32].copy_from_slice(&digest.finalize());
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        mokuji(&["verify", path.to_str().unwrap()])
    };
    assert!(check(&raw, "raw.mokuji").status.success());

    // Claiming that two terms are enough makes `black ` expensive — two names
    // begin with it — and it has no entry.
    let mut claims_more = raw.clone();
    assert_eq!(claims_more[at], 3, "min_terms leads the section");
    claims_more[at] = 2;
    let output = check(&claims_more, "more.mokuji");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("has no completion entry"));

    // The first entry is `b`, listing documents 0 and 1: after the four
    // header varints, a key of 0, 1, `b`, a count of 2, then zigzag deltas.
    // Making the second delta 4 lists Tokyo, which no `b` term names.
    let mut stray = raw.clone();
    assert_eq!(&stray[at + 4..at + 10], &[0, 1, b'b', 2, 0, 2]);
    stray[at + 9] = 8;
    let output = check(&stray, "stray.mokuji");
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("which holds no term beginning with it")
    );
}

#[test]
fn the_license_and_attribution_travel_with_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    std::fs::write(&corpus, CORPUS).unwrap();
    let built = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        index.to_str().unwrap(),
        "--license",
        "ODbL-1.0",
        "--attribution",
        "© OpenStreetMap contributors",
    ]);
    assert!(built.status.success());
    assert!(stdout(&built).contains("licensed as ODbL-1.0"));

    let verified = stdout(&mokuji(&["verify", index.to_str().unwrap()]));
    assert!(verified.contains("license         ODbL-1.0"), "{verified}");
    assert!(verified.contains("attribution     © OpenStreetMap contributors"));

    // A query shows the credit its results carry.
    let searched = mokuji(&["search", index.to_str().unwrap(), "tokyo"]);
    assert!(String::from_utf8_lossy(&searched.stderr)
        .contains("data:     © OpenStreetMap contributors"));
}

#[test]
fn a_file_that_states_no_license_says_nothing_about_one() {
    let (_dir, index) = searchable();
    let verified = stdout(&mokuji(&["verify", index.to_str().unwrap()]));
    assert!(!verified.contains("license"));
    let searched = mokuji(&["search", index.to_str().unwrap(), "tokyo"]);
    assert!(!String::from_utf8_lossy(&searched.stderr).contains("data:"));
}

#[test]
fn build_rejects_an_empty_license() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, CORPUS).unwrap();
    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--license",
        "",
    ]);
    assert!(!output.status.success());
}

#[test]
fn search_refuses_a_boost_in_a_file_without_document_lengths() {
    // `dict` has an `importance` column and no document lengths, so there is
    // no score for the prior to be added to.
    let dict = Path::new(env!("CARGO_MANIFEST_DIR")).join("conformance/fixtures/dict.mokuji");
    let out = mokuji(&[
        "search",
        dict.to_str().unwrap(),
        "東京都千代田区丸の内1丁目1番1号",
        "--boost",
        "importance",
    ]);
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("--boost needs a file with document lengths"),
        "{stderr}"
    );
}

fn ok(output: Output) -> Output {
    assert!(
        output.status.success(),
        "{}{}",
        stdout(&output),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn verify_rejects_a_file_its_digest_does_not_describe() {
    // A byte of an application section: nothing decodes it, so only the
    // digest can tell this file from the one that was written.
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let index = dir.path().join("index.mokuji");
    let blob = dir.path().join("blob.bin");
    std::fs::write(&corpus, CORPUS).unwrap();
    std::fs::write(&blob, b"carried along").unwrap();
    let i = index.to_str().unwrap();
    ok(mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        i,
        "--section",
        &format!("0x8000={}", blob.to_str().unwrap()),
    ]));
    assert!(stdout(&ok(mokuji(&["verify", i]))).contains("which the file hashes to"));

    let mut bytes = std::fs::read(&index).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    std::fs::write(&index, &bytes).unwrap();
    let output = mokuji(&["verify", i]);
    assert!(!output.status.success(), "{}", stdout(&output));
    assert!(stderr(&output).contains("hash to"), "{}", stderr(&output));
}

#[test]
fn build_refuses_positions_with_a_key_tokenizer() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, "東京都千代田区\tA\n").unwrap();
    for tokenizer in ["identity", "ja-address"] {
        let output = mokuji(&[
            "build",
            corpus.to_str().unwrap(),
            dir.path().join("out.mokuji").to_str().unwrap(),
            "--tokenizer",
            tokenizer,
            "--positions",
        ]);
        assert!(!output.status.success());
        assert!(
            stderr(&output).contains("--positions"),
            "{}",
            stderr(&output)
        );
    }
}

#[test]
fn build_refuses_one_section_given_twice() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let blob = dir.path().join("blob.bin");
    std::fs::write(&corpus, CORPUS).unwrap();
    std::fs::write(&blob, b"x").unwrap();
    let section = format!("0x8000={}", blob.to_str().unwrap());
    let output = mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--section",
        &section,
        "--section",
        &section,
    ]);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("given twice"),
        "{}",
        stderr(&output)
    );
}

#[test]
fn build_reports_the_lines_it_found_no_key_in() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    std::fs::write(&corpus, "a\tA\n\tB\na\tC\n").unwrap();
    let output = ok(mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        dir.path().join("out.mokuji").to_str().unwrap(),
        "--tokenizer",
        "identity",
    ]));
    let said = stdout(&output);
    assert!(
        said.contains("1 lines dropped: their key was already taken"),
        "{said}"
    );
    assert!(
        said.contains("1 lines dropped: identity normalization left no key"),
        "{said}"
    );
}

#[test]
fn a_dump_of_a_key_index_builds_the_same_index_again() {
    let dir = tempfile::tempdir().unwrap();
    let corpus = dir.path().join("corpus.tsv");
    let first = dir.path().join("first.mokuji");
    let dump = dir.path().join("dump.tsv");
    let second = dir.path().join("second.mokuji");
    std::fs::write(&corpus, "b\tQ\t-0.25\t7\na\tP\t1.5\t9\n").unwrap();
    let build = |input: &Path, output: &Path| {
        ok(mokuji(&[
            "build",
            input.to_str().unwrap(),
            output.to_str().unwrap(),
            "--tokenizer",
            "identity",
            "--attribute",
            "score:2",
            "--attribute",
            "n",
        ]))
    };
    build(&corpus, &first);
    let dumped = ok(mokuji(&["dump", first.to_str().unwrap()]));
    assert_eq!(stdout(&dumped), "a\tP\t1.50\t9\nb\tQ\t-0.25\t7\n");
    let said = stderr(&dumped);
    assert!(!said.contains("warning"), "{said}");
    assert!(
        said.contains("--attribute score:2 --attribute n:0"),
        "{said}"
    );

    std::fs::write(&dump, &dumped.stdout).unwrap();
    build(&dump, &second);
    let index = |path: &Path| {
        let bytes = std::fs::read(path).unwrap();
        let index = mokuji::read::block_on::block_on(mokuji::read::Index::open(
            mokuji::read::SliceReader::new(bytes),
        ))
        .unwrap();
        (*index.header(), index.columns().to_vec())
    };
    // Not byte for byte: the second records the dump as its source.
    assert_eq!(index(&first), index(&second));
    let again = ok(mokuji(&["dump", second.to_str().unwrap()]));
    assert_eq!(again.stdout, dumped.stdout);
}

#[test]
fn a_dump_of_a_splitting_index_says_what_it_leaves_out() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());
    let dumped = ok(mokuji(&["dump", index.to_str().unwrap()]));
    // chiyoda, chuo, osaka, shibuya, tokyo: the first documents of the five
    // terms are 0, 1, 3, 2 and 0, which leaves none out.
    assert_eq!(stdout(&dumped).lines().count(), 5);
    let said = stderr(&dumped);
    assert!(said.contains("only for a key tokenizer"), "{said}");
    assert!(said.contains("0 of 4 documents are not written"), "{said}");

    // `a` and `b` are both first in document 0, so document 1 is not written.
    let corpus = dir.path().join("shared.tsv");
    let shared = dir.path().join("shared.mokuji");
    std::fs::write(&corpus, "a b\t1.5\na\t2\n").unwrap();
    ok(mokuji(&[
        "build",
        corpus.to_str().unwrap(),
        shared.to_str().unwrap(),
        "--payload",
        "ints:1",
    ]));
    let dumped = ok(mokuji(&["dump", shared.to_str().unwrap()]));
    assert_eq!(stdout(&dumped), "a\t1.5\nb\t1.5\n");
    let said = stderr(&dumped);
    assert!(said.contains("1 of 2 documents are not written"), "{said}");
    assert!(said.contains("--payload ints:1"), "{said}");
}

#[test]
fn a_limit_of_zero_shows_and_reads_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (_, index) = build_into(dir.path());
    let i = index.to_str().unwrap();
    let prefix = ok(mokuji(&["prefix", i, "tok", "-n", "0"]));
    assert_eq!(stdout(&prefix), "");
    assert!(
        stderr(&prefix).contains("query:    0 read(s)"),
        "{}",
        stderr(&prefix)
    );

    let names = names_index(dir.path(), "3,0,2");
    let complete = ok(mokuji(&[
        "complete",
        names.to_str().unwrap(),
        "b",
        "-n",
        "0",
    ]));
    assert_eq!(stdout(&complete), "");
    assert!(
        stderr(&complete).contains("query:    0 read(s)"),
        "{}",
        stderr(&complete)
    );
}

#[test]
fn complete_says_a_full_entry_did_not_reach_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    // `bl` has an entry of two names and four documents begin with it.
    let index = names_index(dir.path(), "3,0,2");
    let output = ok(mokuji(&[
        "complete",
        index.to_str().unwrap(),
        "bl",
        "-n",
        "10",
    ]));
    let said = stderr(&output);
    assert!(
        said.contains("the prefix's entry lists 2, fewer than the 10"),
        "{said}"
    );
    assert!(!said.contains("no entry"), "{said}");
}

#[test]
fn compaction_drops_an_order_the_merged_file_does_not_have() {
    let dir = tempfile::tempdir().unwrap();
    let build = |name: &str, corpus: &str| {
        let tsv = dir.path().join(format!("{name}.tsv"));
        let file = dir.path().join(format!("{name}.mokuji"));
        std::fs::write(&tsv, corpus).unwrap();
        ok(mokuji(&[
            "build",
            tsv.to_str().unwrap(),
            file.to_str().unwrap(),
            "--attribute",
            "pop",
            "--order-by",
            "pop",
        ]));
        file
    };
    let order_by = |path: &Path| {
        let bytes = std::fs::read(path).unwrap();
        let index = mokuji::read::block_on::block_on(mokuji::read::Index::open(
            mokuji::read::SliceReader::new(bytes),
        ))
        .unwrap();
        let meta = mokuji::meta::Meta::parse(index.meta()).unwrap();
        meta.generator.params.get("order_by").cloned()
    };
    let base = build("base", "tokyo\tA\t10\nosaka\tB\t900\n");
    let manifest = dir.path().join("collection.json");
    let m = manifest.to_str().unwrap();
    ok(mokuji(&["manifest", "new", m, base.to_str().unwrap()]));

    // One segment keeps its order, so the record is still true.
    let one = dir.path().join("one.mokuji");
    ok(mokuji(&["compact", m, one.to_str().unwrap()]));
    assert!(order_by(&one).is_some());

    // A later segment's 500 comes after the base's 10.
    let delta = build("delta", "kyoto\tC\t500\n");
    ok(mokuji(&["manifest", "add", m, delta.to_str().unwrap()]));
    let two = dir.path().join("two.mokuji");
    ok(mokuji(&["compact", m, two.to_str().unwrap()]));
    assert_eq!(order_by(&two), None);
}
