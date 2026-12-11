//! `mokuji complete` - what someone has typed so far, and the documents to
//! show for it.
//!
//! `prefix` lists the terms a prefix matches, in dictionary order. This lists
//! documents instead, first those the file ranks first: from the completions
//! section when the prefix has an entry there that reaches the limit, which
//! costs no read before the payload, and otherwise from every term the prefix
//! matches.

use std::path::Path;

use crate::meta::Meta;
use crate::read::{block_on::block_on, CountingReader, FileReader, Index, RangeReader};

use crate::cli::corpus::Tokenizer;
use crate::cli::info::Error;

/// Completes `typed` against the index at `path`, reporting what it cost.
pub fn run(path: &Path, typed: &str, limit: usize) -> Result<(), Error> {
    let reader = CountingReader::new(FileReader::open(path)?);
    let index = block_on(Index::open(&reader))?;
    let open_reads = reader.reads();

    let meta = Meta::parse(index.meta())?;
    let recorded = meta.tokenizer.id.clone();
    let normalized = match Tokenizer::parse(&recorded) {
        Some(tokenizer) => tokenizer.normalize_query(typed),
        None => typed.to_string(),
    };
    reader.reset();

    // A limit of 0 asks for nothing, so nothing is read for it here rather
    // than leaving what 0 means to the library.
    let (docs, from_table) = if limit == 0 {
        (Vec::new(), false)
    } else {
        block_on(index.complete(normalized.as_bytes(), limit))?
    };
    let before_payload = reader.reads();
    let payloads = block_on(index.payload_span(&docs))?;

    for (doc, payload) in docs.iter().zip(&payloads) {
        println!("{doc}\t{payload}");
    }

    eprintln!();
    let source = if limit == 0 {
        "nothing read: none were asked for".to_string()
    } else if from_table {
        "from the completions section".to_string()
    } else {
        match index.completions() {
            // An entry that is full answers only a limit it reaches, so a
            // larger one walks the prefix's terms: the prefix is common, not
            // missing from the table.
            Some(c) => match c.get(normalized.as_bytes()) {
                Some(listed) => format!(
                    "from the dictionary; the prefix's entry lists {}, fewer than the {limit} asked for",
                    listed.len()
                ),
                None if c.covers() => {
                    "from the dictionary; the prefix has no entry, so it is cheap".to_string()
                }
                None => "from the dictionary; the prefix has no entry".to_string(),
            },
            None => "from the dictionary; the file has no completions".to_string(),
        }
    };
    eprintln!("{} document(s), {source}", docs.len());
    eprintln!("open:     {open_reads} read(s)");
    eprintln!(
        "query:    {} read(s) total - {before_payload} before the payload, {} payload",
        reader.reads(),
        reader.reads() - before_payload
    );
    eprintln!(
        "bytes:    {} of {}",
        reader.stats().bytes,
        reader.file_len()
    );
    // Results derived from a licensed database carry its credit with them;
    // the file says what that is, so the tool says it too.
    if let Some(attribution) = &meta.attribution {
        eprintln!("data:     {attribution}");
    }
    Ok(())
}
