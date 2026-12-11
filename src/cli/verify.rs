//! `mokuji verify` - walk a whole file and check what it claims about itself.
//!
//! A query touches a handful of blocks and trusts the rest. Publishing a file
//! is a claim about all of it, so this reads every block, decodes every
//! postings run, and fetches every payload, and hashes what it read against the
//! digest the file states. It is the one operation in the tool that is
//! deliberately not bounded.

use std::path::Path;

use crate::codec::{bitpack, varint};
use crate::format::{Flags, SectionId, DIGEST_HEADER, HEADER_LEN, SECTION_ENTRY_LEN, SPEC_MINOR};
use crate::meta::{ContentHash, Meta};
use crate::read::{block_on::block_on, term, CountingReader, Index, RangeReader, SliceReader};
use sha2::{Digest, Sha256};

use crate::cli::info::Error;

/// Verifies `path`, optionally against the source it claims to derive from.
pub fn run(path: &Path, source: Option<&Path>) -> Result<(), Error> {
    let (index, meta) = open(path)?;
    let reader = index.reader();

    print_meta(&meta);

    let stats = block_on(walk(&index))?;
    println!();
    println!("terms           {}", stats.terms);
    println!("term blocks     {}", stats.blocks);
    println!("postings        {}", stats.postings);
    println!("documents       {}", index.header().num_docs);
    println!(
        "tokens          {} indexed, {} declared in the header",
        stats.tokens,
        index.header().sum_doclen
    );
    for note in check_lengths(&index, &stats)? {
        println!("                ({note})");
    }
    if let Some(completions) = index.completions() {
        let checked = block_on(check_completions(&index, &stats.first_bytes))?;
        println!(
            "completions     {} entries, covering {} terms or {} bytes, {} documents each",
            completions.len(),
            completions.min_terms,
            completions.max_span,
            completions.docs_per_entry
        );
        println!("                {checked} prefixes checked for coverage");
    }
    println!("bytes read      {}", reader.stats().bytes);
    // After the structure, so that a damaged file is refused for what is
    // wrong with it where the walk can say, and after the count above, so
    // that it measures the walk and not the hashing too.
    block_on(check_digest(&index))?;

    match source {
        Some(source) => check_source(&meta, source)?,
        None => {
            println!();
            println!(
                "provenance not checked: pass --source to hash the file it claims to derive from"
            );
        }
    }

    println!();
    println!("ok");
    Ok(())
}

/// A whole file, read into memory and opened, with its reserved fields
/// checked and its metadata parsed.
type Opened = (Index<CountingReader<SliceReader>>, Meta);

fn open(path: &Path) -> Result<Opened, Error> {
    let index = block_on(Index::open(CountingReader::new(SliceReader::new(
        std::fs::read(path)?,
    ))))?;
    // After the open, so that a file that is not one is reported as that.
    block_on(check_reserved(&index))?;
    let meta = Meta::parse(index.meta())?;
    // A reader reads metadata in any well-formed form; a published file's
    // is canonical, or no rebuild can be compared with it (SPEC.md §3.4).
    crate::meta::decode_canonical(index.meta())?;
    Ok((index, meta))
}

/// What [`run`] checks of a file's structure, without its report: for each
/// segment of a collection, which `mokuji verify` on a manifest reads through
/// as it would read the file on its own. Returns the number of terms and of
/// documents.
pub fn structure(path: &Path) -> Result<(u64, u64), Error> {
    let (index, _) = open(path)?;
    let stats = block_on(walk(&index))?;
    if index.completions().is_some() {
        block_on(check_completions(&index, &stats.first_bytes))?;
    }
    check_lengths(&index, &stats)?;
    block_on(check_digest(&index))?;
    Ok((stats.terms, index.header().num_docs))
}

/// A CBOR value as JSON would write it where JSON can, and in CBOR's
/// diagnostic notation where it cannot, for a person to read.
fn display(value: &crate::meta::Value) -> String {
    use crate::meta::Value;
    match value {
        Value::Uint(n) => n.to_string(),
        Value::Negative(n) => format!("-{}", u128::from(*n) + 1),
        Value::Bytes(b) => format!(
            "h'{}'",
            b.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ),
        Value::Text(t) => serde_json::to_string(t).expect("a string serializes"),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        Value::Float(f) if f.is_infinite() => {
            if *f > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
        }
        Value::Float(f) => format!("{f:?}"),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(display).collect::<Vec<_>>().join(",")
        ),
        Value::Map(entries) => format!(
            "{{{}}}",
            entries
                .iter()
                .map(|(k, v)| format!("{}:{}", display(k), display(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

/// Prints what the metadata says about the file and where it came from.
///
/// Shared with `info`, which reads only the resident set, so that a reader
/// can learn this about a file of any size without walking all of it.
pub fn print_meta(meta: &Meta) {
    println!("generation      {}", meta.generation);
    println!(
        "generator       {} {}",
        meta.generator.name, meta.generator.version
    );
    println!("tokenizer       {}", meta.tokenizer.id);
    if let Some(license) = &meta.license {
        println!("license         {license}");
    }
    if let Some(attribution) = &meta.attribution {
        println!("attribution     {attribution}");
    }
    if let Some(profile) = &meta.profile {
        println!("profile         {}", profile.id);
        if let crate::meta::Value::Map(entries) = &profile.params {
            for (key, value) in entries {
                let key = key.as_text().map_or_else(|| display(key), str::to_string);
                println!("  {key} = {}", display(value));
            }
        }
    }
    if let Some(crate::meta::Value::Map(entries)) = &meta.attrs {
        for (key, value) in entries {
            let key = match key {
                crate::meta::Value::Text(text) => text.clone(),
                other => display(other),
            };
            match value {
                crate::meta::Value::Text(text) => println!("attr            {key} = {text}"),
                other => println!("attr            {key} = {}", display(other)),
            }
        }
    }
    for entry in &meta.sources {
        println!("derived from    {}", entry.content_hash);
        if let Some(uri) = &entry.uri {
            println!("                {uri}");
        }
        if let Some(modified) = &entry.modified {
            println!("                modified {modified}");
        }
        if let Some(retrieved) = &entry.retrieved {
            println!("                retrieved {retrieved}");
        }
    }
}

struct Stats {
    terms: u64,
    blocks: u32,
    postings: u64,
    tokens: u64,
    /// The occurrences walked in each document, kept only when the file
    /// states document lengths to compare them with.
    doc_tokens: Option<Vec<u64>>,
    /// Terms and postings bytes by first byte: the one-byte prefixes, which
    /// coverage starts from.
    first_bytes: Vec<(u64, u64)>,
}

impl Default for Stats {
    fn default() -> Self {
        Stats {
            terms: 0,
            blocks: 0,
            postings: 0,
            tokens: 0,
            doc_tokens: None,
            first_bytes: vec![(0, 0); 256],
        }
    }
}

/// Reads every block and checks the structure holds together.
async fn walk<R: RangeReader>(index: &Index<R>) -> Result<Stats, Error> {
    let term_index = index.term_index()?;
    let boundaries = term_index.keys()?;
    let mut stats = Stats {
        blocks: term_index.block_count(),
        doc_tokens: index.doc_lengths().map(|lengths| vec![0; lengths.len()]),
        ..Stats::default()
    };

    // Every bit-packed group is read by the reader whatever its width and
    // padding, which are the writer's to get right (SPEC.md §5.4.1), so they
    // are checked here, against the sections' own bytes.
    let num_docs = index.header().num_docs;
    // Each held whole: verify is the one operation that reads everything
    // anyway (above), and a section is read in one only up to 4 GiB, which a
    // file meant to be read in ranges is far short of.
    let postings_section = raw_section(index, SectionId::POSTINGS).await?;
    let positions_section = raw_section(index, SectionId::POSITIONS).await?;
    for id in [SectionId::DOC_LENGTHS, SectionId::DOC_ATTRIBUTES] {
        if let Some((_, bytes)) = raw_section(index, id).await? {
            check_packed_section(id, &bytes, num_docs)?;
        }
    }

    let mut previous_term: Option<Vec<u8>> = None;
    let mut expected_term_id = 0u64;
    for ordinal in 0..term_index.block_count() {
        let block = index.read_term_block(ordinal).await?;
        let entries = term::decode_block(&block, index.block_shape())?;
        if entries.is_empty() {
            return Err(Error::Invalid(format!("term block {ordinal} is empty")));
        }

        // The index promises that block `i` begins with boundary key `i`. A
        // query relies on that without being able to check it.
        if entries[0].0 != boundaries[ordinal as usize] {
            return Err(Error::Invalid(format!(
                "term block {ordinal} does not begin with the key the index gives for it"
            )));
        }

        for (term, entry) in entries {
            if let Some(previous) = &previous_term {
                if &term <= previous {
                    return Err(Error::Invalid(
                        "terms are not strictly increasing across blocks".into(),
                    ));
                }
            }
            // Dense and sequential in term order: the monotonic ID rule
            // (SPEC.md §3.2) made checkable.
            if entry.term_id != expected_term_id {
                return Err(Error::Invalid(format!(
                    "term ids are not dense: expected {expected_term_id}, found {}",
                    entry.term_id
                )));
            }

            if let Some(&first) = term.first() {
                let slot = &mut stats.first_bytes[usize::from(first)];
                slot.0 += 1;
                slot.1 += entry.run_len();
            }
            let postings = index.postings(&entry).await?;
            if let Some((at, bytes)) = &postings_section {
                if entry.run_len() > 0 {
                    let run = run_of(bytes, *at, entry.postings_offset, entry.run_len())?;
                    let (count, n) = varint::decode(run.get(1..).unwrap_or_default())?;
                    let count = usize::try_from(count).map_err(|_| canonical_error())?;
                    let mut pos = bitpack::check_canonical(run, 1 + n, count)?;
                    if index.block_shape().freqs {
                        pos = bitpack::check_canonical(run, pos, count)?;
                    }
                    debug_assert_eq!(pos, run.len());
                }
            }
            // Read as a query reads them, which checks the run lies in its
            // section, that no position overflows, and that it ends where it
            // should.
            index.positions(&entry, &postings).await?;
            if let Some((at, bytes)) = &positions_section {
                if entry.positions_len > 0 {
                    let run = run_of(bytes, *at, entry.positions_offset, entry.positions_len)?;
                    let mut pos = 0;
                    for &freq in &postings.freqs {
                        let freq = usize::try_from(freq).map_err(|_| canonical_error())?;
                        pos = bitpack::check_canonical(run, pos, freq)?;
                    }
                }
            }
            stats.postings += postings.len() as u64;
            stats.tokens += postings.freqs.iter().sum::<u64>();
            if let Some(doc_tokens) = stats.doc_tokens.as_mut() {
                for (&doc, &freq) in postings.docs.iter().zip(&postings.freqs) {
                    // The reader has held every ID below the document count.
                    if let Some(slot) = doc_tokens.get_mut(doc as usize) {
                        *slot += freq;
                    }
                }
            }
            stats.terms += 1;
            expected_term_id += 1;
            previous_term = Some(term);
        }
    }

    for doc in 0..index.header().num_docs {
        index.read_payload(doc).await?;
    }
    Ok(stats)
}

/// The reserved fields a writer MUST leave zero (`SPEC.md` §2), which a reader
/// ignores: the flags' unassigned bits, the header's last 20 bytes, each
/// section entry's five, and the payload offsets' one, read as decoded from
/// whichever offsets section the file uses.
async fn check_reserved<R: RangeReader>(index: &Index<R>) -> Result<(), Error> {
    let reserved = |what: &str| Err(Error::Invalid(format!("{what} is reserved and not zero")));
    let header = index.header();
    let raw = index.reader().read_range(0, HEADER_LEN as u32).await?;
    // Bits 1 to 3 are this version's, and bit 0 is reserved again. A file of
    // a later minor version may assign more (§5.1), so only this version's
    // reserved bits are held to zero, and only in a file of this version.
    let flags = u16::from_le_bytes([raw[10], raw[11]]);
    if header.spec_minor <= SPEC_MINOR && flags & !0b1110 != 0 {
        return reserved("a flag bit");
    }
    if raw[44..64].iter().any(|&b| b != 0) {
        return reserved("a header byte");
    }
    let table = index
        .reader()
        .read_range(header.section_table_offset, header.section_table_len)
        .await?;
    for entry in table
        .chunks_exact(SECTION_ENTRY_LEN)
        .take(header.section_count as usize)
    {
        if entry[3..8].iter().any(|&b| b != 0) {
            return reserved("a section entry byte");
        }
    }
    for id in [SectionId::PAYLOAD_OFFSETS, SectionId::PAYLOAD_OFFSET_INDEX] {
        if !header.flags.contains(Flags::HAS_PAYLOAD) {
            break;
        }
        if let Some(offsets) = index.read_section(id).await? {
            if offsets.get(3).is_some_and(|&b| b != 0) {
                return reserved("the payload offsets' byte 3");
            }
        }
    }
    Ok(())
}

/// Checks the header's token total and each stated document length against
/// the occurrences walked, and returns what is worth a note.
///
/// A stated value below the occurrences cannot be right: every occurrence the
/// postings hold is a token of its document. One above them is allowed:
/// `SPEC.md` §5.1 and §5.7 say only "length in tokens", and a writer may count
/// tokens it does not index, such as stopwords, so the length a scorer
/// normalizes by is the text's. The writers in this workspace count exactly
/// what they index, so a file of theirs that differs is worth a note, but a
/// file the format allows is not refused.
///
/// A file without frequencies stores none and each posting reads as one, so
/// there the walk is only a floor, and a larger stated value is no news.
fn check_lengths<R: RangeReader>(index: &Index<R>, stats: &Stats) -> Result<Vec<String>, Error> {
    let exact = index.block_shape().freqs;
    let mut notes = Vec::new();
    let declared = index.header().sum_doclen;
    if declared < stats.tokens {
        return Err(Error::Invalid(format!(
            "the header declares {declared} tokens where the postings hold at least {}",
            stats.tokens
        )));
    }
    if exact && declared > stats.tokens {
        notes.push(format!(
            "the header declares {} more tokens than are indexed; the writer counted tokens it does not index",
            declared - stats.tokens
        ));
    }
    if let (Some(stated), Some(walked)) = (index.doc_lengths(), &stats.doc_tokens) {
        let mut longer = 0u64;
        for (doc, (&stated, &walked)) in stated.iter().zip(walked).enumerate() {
            if stated < walked {
                return Err(Error::Invalid(format!(
                    "document {doc} is stated to be {stated} tokens long where its postings hold at least {walked}"
                )));
            }
            longer += u64::from(stated > walked);
        }
        if exact && longer > 0 {
            notes.push(format!(
                "{longer} document(s) are stated to be longer than their indexed tokens"
            ));
        }
    }
    Ok(notes)
}

/// Checks the digest the file states against the digest of the file as read
/// (`SPEC.md` §5.9), which a reader holding the whole file may do and this one
/// does: a file whose blocks still decode can still differ from the one that
/// was written, and only this notices.
async fn check_digest<R: RangeReader>(index: &Index<R>) -> Result<(), Error> {
    let Some(stated) = index.digest() else {
        println!("digest          none this reader knows; not checked");
        return Ok(());
    };
    let reader = index.reader();
    let mut hasher = Sha256::new();
    hasher.update(
        reader
            .read_range(DIGEST_HEADER.start as u64, DIGEST_HEADER.len() as u32)
            .await?,
    );
    for section in index.sections() {
        if section.id == SectionId::DIGEST {
            continue;
        }
        hasher.update(section.id.0.to_le_bytes());
        hasher.update([section.codec.byte()]);
        hasher.update(section.length.to_le_bytes());
        // In pieces, since one read is at most 4 GiB and a section need not be.
        let mut at = section.offset;
        let end = section.offset.saturating_add(section.length);
        while at < end {
            let len = u32::try_from(end - at).unwrap_or(1 << 30);
            hasher.update(reader.read_range(at, len).await?);
            at += u64::from(len);
        }
    }
    let computed = ContentHash::sha2_256(&hasher.finalize());
    if computed != stated {
        return Err(Error::Invalid(format!(
            "the file states the digest {stated}, and its contents hash to {computed}"
        )));
    }
    println!("digest          {stated}, which the file hashes to");
    Ok(())
}

/// A section as stored, with where it begins; `None` when the file has none.
async fn raw_section<R: RangeReader>(
    index: &Index<R>,
    id: SectionId,
) -> Result<Option<(u64, Vec<u8>)>, Error> {
    let Some(at) = index
        .sections()
        .iter()
        .find(|s| s.id == id)
        .map(|s| s.offset)
    else {
        return Ok(None);
    };
    Ok(index.read_section(id).await?.map(|bytes| (at, bytes)))
}

/// The run at `offset`, `len` bytes, within a section that begins at `at`.
/// The reader has already checked it lies within the section, as it reads
/// every postings and positions run first; this fails cleanly regardless.
fn run_of(section: &[u8], at: u64, offset: u64, len: u64) -> Result<&[u8], Error> {
    let start = offset.checked_sub(at).and_then(|s| usize::try_from(s).ok());
    let end = start.and_then(|s| usize::try_from(len).ok().and_then(|l| s.checked_add(l)));
    match (start, end) {
        (Some(start), Some(end)) if end <= section.len() => Ok(&section[start..end]),
        _ => Err(Error::Invalid("a run lies outside its section".into())),
    }
}

fn canonical_error() -> Error {
    Error::Invalid("a count in a bit-packed run overflows".into())
}

/// Document lengths, and each attribute column after the columns' names.
fn check_packed_section(id: SectionId, bytes: &[u8], num_docs: u64) -> Result<(), Error> {
    let docs = usize::try_from(num_docs).map_err(|_| canonical_error())?;
    let mut pos = 0;
    let mut columns = 1;
    if id == SectionId::DOC_ATTRIBUTES {
        let (count, n) = varint::decode(bytes)?;
        pos = n;
        for _ in 0..count {
            let (len, n) = varint::decode(bytes.get(pos..).unwrap_or_default())?;
            // The name, then the exponent byte; the reader has checked both.
            pos += n + usize::try_from(len).map_err(|_| canonical_error())? + 1;
        }
        columns = count;
    }
    for _ in 0..columns {
        pos = bitpack::check_canonical(bytes, pos, docs)?;
    }
    Ok(())
}

/// Checks what `SPEC.md` §5.3.5 requires of a writer and a reader cannot see:
/// that each entry lists documents its prefix matches, as many as it should,
/// and that every expensive prefix has one. Returns how many prefixes were
/// tested for coverage.
///
/// Coverage is tested without enumerating every prefix. Term counts and
/// postings sizes only shrink as a prefix grows, so the shortest expensive
/// prefix missing an entry, if there is one, is either one byte long or one
/// byte longer than a prefix that has an entry — and those are what is tried.
async fn check_completions<R: RangeReader>(
    index: &Index<R>,
    first_bytes: &[(u64, u64)],
) -> Result<u64, Error> {
    let completions = index.completions().expect("checked by the caller");
    let expensive = |count: u64, span: u64| {
        (completions.min_terms != 0 && count >= completions.min_terms)
            || (completions.max_span != 0 && span >= completions.max_span)
    };
    let missing = |prefix: &[u8]| {
        Error::Invalid(format!(
            "prefix {:?} is expensive and has no completion entry",
            String::from_utf8_lossy(prefix)
        ))
    };

    let mut checked = 0u64;
    if completions.covers() {
        for (byte, &(count, span)) in first_bytes.iter().enumerate() {
            checked += u64::from(count > 0);
            if expensive(count, span) && completions.get(&[byte as u8]).is_none() {
                return Err(missing(&[byte as u8]));
            }
        }
    }

    for (prefix, listed) in completions.entries() {
        let matched = index.prefix(prefix, usize::MAX).await?;
        let entries: Vec<_> = matched.iter().map(|(_, e)| e.clone()).collect();
        let mut docs: Vec<u64> = index
            .postings_span(&entries)
            .await?
            .into_iter()
            .flat_map(|p| p.docs)
            .collect();
        docs.sort_unstable();
        docs.dedup();

        let what = || String::from_utf8_lossy(prefix).into_owned();
        if let Some(stray) = listed.iter().find(|d| docs.binary_search(d).is_err()) {
            return Err(Error::Invalid(format!(
                "the completion for {:?} lists document {stray}, which holds no term beginning with it",
                what()
            )));
        }
        let due = (docs.len() as u64).min(completions.docs_per_entry);
        if listed.len() as u64 != due {
            return Err(Error::Invalid(format!(
                "the completion for {:?} lists {} documents where it should list {due}",
                what(),
                listed.len()
            )));
        }

        if completions.covers() {
            let mut children: std::collections::BTreeMap<u8, (u64, u64)> = Default::default();
            for (term, entry) in &matched {
                if let Some(&next) = term.get(prefix.len()) {
                    let child = children.entry(next).or_default();
                    child.0 += 1;
                    child.1 += entry.run_len();
                }
            }
            for (next, (count, span)) in children {
                checked += 1;
                let mut child = prefix.to_vec();
                child.push(next);
                if expensive(count, span) && completions.get(&child).is_none() {
                    return Err(missing(&child));
                }
            }
        }
    }
    Ok(checked)
}

fn check_source(meta: &Meta, source: &Path) -> Result<(), Error> {
    let digest = ContentHash::sha2_256(&Sha256::digest(std::fs::read(source)?));
    println!();
    println!("source          {}", source.display());
    println!("hashes to       {digest}");

    match meta.sources.iter().find(|s| s.content_hash == digest) {
        Some(_) => {
            println!("                matches the recorded provenance");
            Ok(())
        }
        None => Err(Error::Invalid(format!(
            "the source hashes to {digest}, which is not among the sources this index records"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TINY: &[u8] = include_bytes!("../../conformance/fixtures/tiny.mokuji");
    const CHUNKED: &[u8] = include_bytes!("../../conformance/fixtures/tiny-chunked.mokuji");
    const LENIENT: &[u8] = include_bytes!("../../conformance/fixtures/tiny-lenient.mokuji");

    /// What `check_reserved` says of a file the reader opens: so that a file
    /// refused for something else cannot pass a test here by accident.
    fn check(file: &[u8]) -> Result<(), String> {
        let reader = SliceReader::new(file.to_vec());
        let index = block_on(Index::open(&reader)).expect("the reader opens it");
        block_on(check_reserved(&index)).map_err(|e| e.to_string())
    }

    fn section_at(file: &[u8], id: SectionId) -> usize {
        let reader = SliceReader::new(file.to_vec());
        let index = block_on(Index::open(&reader)).unwrap();
        let section = index.sections().iter().find(|s| s.id == id).unwrap();
        section.offset as usize
    }

    #[test]
    fn a_reserved_field_a_reader_ignores_is_one_verify_refuses() {
        assert_eq!(check(TINY), Ok(()));
        assert_eq!(check(CHUNKED), Ok(()));
        assert!(check(LENIENT).unwrap_err().contains("reserved"));
        // Each field alone: flag bits 0 and 15, the header's reserved bytes,
        // the first entry's, and byte 3 of either form of payload offsets.
        let resident = section_at(TINY, SectionId::PAYLOAD_OFFSETS) + 3;
        let chunked = section_at(CHUNKED, SectionId::PAYLOAD_OFFSET_INDEX) + 3;
        for (base, at, value) in [
            (TINY, 10, 0x01),
            (TINY, 11, 0x80),
            (TINY, 44, 1),
            (TINY, 63, 1),
            (TINY, 64 + 3, 1),
            (TINY, resident, 1),
            (CHUNKED, chunked, 1),
        ] {
            let mut file = base.to_vec();
            file[at] |= value;
            let refused = check(&file).unwrap_err();
            assert!(refused.contains("reserved"), "byte {at}: {refused}");
        }
    }

    /// An index of "a a b" and "b", with or without frequencies, and what
    /// walking it found.
    fn walked(has_freqs: bool) -> (Index<SliceReader>, Stats) {
        let mut builder = crate::write::Builder::new(crate::write::Options {
            has_freqs,
            doc_lengths: true,
            ..crate::write::Options::default()
        })
        .unwrap();
        builder.add_document(b"P".to_vec()).unwrap();
        builder.add_document(b"Q".to_vec()).unwrap();
        builder.add_posting(b"a", 0, 2).unwrap();
        builder.add_posting(b"b", 0, 1).unwrap();
        builder.add_posting(b"b", 1, 1).unwrap();
        let bytes = builder.finish(b"\xa0").unwrap();
        let index = block_on(Index::open(SliceReader::new(bytes))).unwrap();
        let stats = block_on(walk(&index)).unwrap();
        (index, stats)
    }

    #[test]
    fn the_stated_lengths_are_the_occurrences_walked() {
        let (index, stats) = walked(true);
        assert_eq!(stats.tokens, 4);
        assert_eq!(check_lengths(&index, &stats).unwrap(), Vec::<String>::new());

        // Fewer stated than the postings hold can never be right.
        let total = Stats {
            tokens: 5,
            ..walked(true).1
        };
        let refused = check_lengths(&index, &total).unwrap_err().to_string();
        assert!(refused.contains("declares 4 tokens"), "{refused}");

        let one = Stats {
            doc_tokens: Some(vec![3, 2]),
            ..walked(true).1
        };
        let refused = check_lengths(&index, &one).unwrap_err().to_string();
        assert!(refused.contains("document 1"), "{refused}");

        // More stated than indexed is a writer counting tokens it does not
        // index, which the format allows: a note each, not a refusal.
        let fewer = Stats {
            tokens: 3,
            doc_tokens: Some(vec![2, 1]),
            ..walked(true).1
        };
        let notes = check_lengths(&index, &fewer).unwrap();
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert!(notes[0].contains("1 more tokens"), "{notes:?}");
        assert!(notes[1].contains("1 document(s)"), "{notes:?}");
    }

    #[test]
    fn without_frequencies_the_walk_is_a_floor() {
        // Each posting reads as one, so the walk finds 3 where 4 were written.
        let (index, stats) = walked(false);
        assert_eq!(stats.tokens, 3);
        assert_eq!(check_lengths(&index, &stats).unwrap(), Vec::<String>::new());
        let over = Stats {
            tokens: 5,
            ..walked(false).1
        };
        assert!(check_lengths(&index, &over).is_err());
    }

    #[test]
    fn the_digest_is_the_contents_hashed() {
        let reader = SliceReader::new(TINY.to_vec());
        let index = block_on(Index::open(&reader)).unwrap();
        assert!(block_on(check_digest(&index)).is_ok());

        // The last byte of the stated digest, which nothing else reads.
        let digest = index
            .sections()
            .iter()
            .find(|s| s.id == SectionId::DIGEST)
            .unwrap();
        let mut file = TINY.to_vec();
        file[(digest.offset + digest.length - 1) as usize] ^= 1;
        let index = block_on(Index::open(SliceReader::new(file))).unwrap();
        let refused = block_on(check_digest(&index)).unwrap_err().to_string();
        assert!(refused.contains("hash to"), "{refused}");
    }

    #[test]
    fn a_later_minor_version_may_assign_a_flag() {
        let mut file = TINY.to_vec();
        file[9] = SPEC_MINOR + 1;
        file[11] |= 0x80;
        assert_eq!(check(&file), Ok(()));
    }
}
