//! `mokuji dump` - write an index back out as the corpus it indexes.
//!
//! Term, tab, payload, then a field for each attribute column, in term order:
//! the lines `build` reads. It exists because an index is otherwise only
//! inspectable through queries, and there are things — measuring an encoding,
//! diffing two generations, checking a conversion — that want the whole of it.
//!
//! It is the exact inverse of `build` only for a key tokenizer (identity,
//! ja-address), where each document has one term and each term one document.
//! An index only stores terms, not the text they were split from, so for any
//! other tokenizer a line is a term and the first document holding it: a
//! document that is first for no term is not written, and one that is first
//! for several is written for each. That is said on stderr, with how many
//! documents are missing, rather than left for the reader of the output to
//! find out.
//!
//! What a line cannot carry is refused, not approximated: a payload that is
//! not UTF-8 or holds a line break, or holds a tab where columns follow it.
//! The error names the document; the lines before it are already written.
//!
//! Deliberately unbounded, like `verify`. It reads every block.

use std::io::{BufWriter, Write};
use std::path::Path;

use crate::meta::Meta;
use crate::read::{block_on::block_on, term, Index, Payload, RangeReader, SliceReader};

use crate::cli::corpus::Tokenizer;
use crate::cli::info::Error;

/// Writes the index at `path` out as a corpus.
pub fn run(path: &Path) -> Result<(), Error> {
    let reader = SliceReader::new(std::fs::read(path)?);
    let index = block_on(Index::open(reader))?;
    // Only the tokenizer is wanted from the metadata, and metadata this
    // parser refuses costs the warning its certainty, not the dump.
    let recorded = Meta::parse(index.meta())
        .map(|meta| meta.tokenizer.id)
        .unwrap_or_else(|_| "unknown".into());
    let out = std::io::stdout();
    let mut out = BufWriter::new(out.lock());
    let dumped = block_on(dump(&index, &mut out))?;

    let is_key = Tokenizer::parse(&recorded).is_some_and(Tokenizer::is_key);
    if !is_key {
        eprintln!(
            "warning: dump is the inverse of build only for a key tokenizer (identity, \
             ja-address); this index was built with '{recorded}', so each line is a term and \
             the first document holding it, and {} of {} documents are not written",
            dumped.unwritten, dumped.documents
        );
    } else if dumped.unwritten > 0 {
        eprintln!(
            "warning: {} of {} documents are not written: a term names more than one document",
            dumped.unwritten, dumped.documents
        );
    }
    // The decimals are a build parameter, not something the lines state, and
    // without them integers are read back as text. A positive exponent comes
    // back as the same number at exponent 0, and one below -18 as nothing
    // build accepts; neither is written by build.
    let first: &[u64] = if dumped.documents > 0 { &[0] } else { &[] };
    if let Some(Payload::Ints { scale_exponent, .. }) =
        block_on(index.payload_span(first))?.into_iter().next()
    {
        eprintln!(
            "payloads are numbers; build them with --payload ints:{}",
            decimals(scale_exponent)
        );
    }
    if !index.columns().is_empty() {
        let flags: Vec<String> = index
            .columns()
            .iter()
            .map(|c| format!("--attribute {}:{}", c.name, decimals(c.scale_exponent)))
            .collect();
        eprintln!(
            "columns follow the payload; build them with {}",
            flags.join(" ")
        );
    }
    Ok(())
}

/// What a dump wrote.
#[derive(Debug, PartialEq, Eq)]
pub struct Dumped {
    /// The documents the index holds.
    pub documents: u64,
    /// The documents no line was written for.
    pub unwritten: u64,
}

/// Writes every term of `index` to `out` as a corpus line.
pub async fn dump<R: RangeReader, W: Write>(
    index: &Index<R>,
    out: &mut W,
) -> Result<Dumped, Error> {
    let documents = index.header().num_docs;
    let mut written = vec![false; documents as usize];
    let columns = index.columns();
    let blocks = index.term_index()?.block_count();
    for ordinal in 0..blocks {
        let block = index.read_term_block(ordinal).await?;
        let entries = term::decode_block(&block, index.block_shape())?;

        // A block at a time, so that the postings and payload of terms that sit
        // together are fetched together.
        let located: Vec<_> = entries.iter().map(|(_, entry)| entry.clone()).collect();
        let postings = index.postings_span(&located).await?;

        // Paired before anything is dropped, so that a term with no document
        // cannot shift the rest of the block onto the wrong ones.
        let lines: Vec<(&[u8], u64)> = entries
            .iter()
            .zip(&postings)
            .filter_map(|((term, _), p)| Some((term.as_slice(), *p.docs.first()?)))
            .collect();
        let docs: Vec<u64> = lines.iter().map(|&(_, doc)| doc).collect();
        let payloads = index.payload_span(&docs).await?;

        for (&(term, doc), payload) in lines.iter().zip(&payloads) {
            if let Some(slot) = written.get_mut(doc as usize) {
                *slot = true;
            }
            // Another writer may store a term no line can carry.
            if std::str::from_utf8(term).is_err() || term.contains(&b'\t') || term.contains(&b'\n')
            {
                return Err(Error::Invalid(format!(
                    "the term {:?} is not text without tabs and line breaks, which a corpus line needs",
                    String::from_utf8_lossy(term)
                )));
            }
            out.write_all(term)?;
            out.write_all(b"\t")?;
            out.write_all(field(doc, payload, !columns.is_empty())?.as_bytes())?;
            for column in columns {
                let value = Payload::Ints {
                    values: vec![column.values[doc as usize]],
                    scale_exponent: column.scale_exponent,
                };
                out.write_all(b"\t")?;
                out.write_all(value.to_string().as_bytes())?;
            }
            out.write_all(b"\n")?;
        }
    }
    out.flush()?;
    Ok(Dumped {
        documents,
        unwritten: written.iter().filter(|&&w| !w).count() as u64,
    })
}

/// The payload as `build` would read it back, or a refusal naming the
/// document when no line can carry it.
fn field(doc: u64, payload: &Payload, columns_follow: bool) -> Result<String, Error> {
    let Payload::Opaque(bytes) = payload else {
        return Ok(payload.to_string());
    };
    let refuse = |why: &str| {
        Err(Error::Invalid(format!(
            "document {doc}'s payload {why}, which a corpus line cannot carry"
        )))
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return refuse("is not UTF-8");
    };
    if text.contains(['\n', '\r']) {
        return refuse("holds a line break");
    }
    if columns_follow && text.contains('\t') {
        return refuse("holds a tab before the attribute columns");
    }
    Ok(text.to_string())
}

/// The `--attribute` decimals that store a column at `scale_exponent`. A
/// positive exponent is written out as a whole number, so it is 0.
fn decimals(scale_exponent: i8) -> u8 {
    if scale_exponent < 0 {
        scale_exponent.unsigned_abs()
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write::{Builder, Column, Options};

    fn index(build: impl FnOnce(&mut Builder)) -> Index<SliceReader> {
        let mut builder = Builder::new(Options {
            doc_lengths: false,
            ..Options::default()
        })
        .unwrap();
        build(&mut builder);
        let bytes = builder.finish(b"\xa0").unwrap();
        block_on(Index::open(SliceReader::new(bytes))).unwrap()
    }

    fn dumped(index: &Index<SliceReader>) -> Result<(String, Dumped), Error> {
        let mut out = Vec::new();
        let dumped = block_on(dump(index, &mut out))?;
        Ok((String::from_utf8(out).unwrap(), dumped))
    }

    #[test]
    fn a_dictionary_comes_back_whole_with_its_columns() {
        let index = index(|b| {
            b.add_document(b"P".to_vec()).unwrap();
            b.add_document(b"Q".to_vec()).unwrap();
            b.add_column(Column {
                name: "rank".into(),
                scale_exponent: -1,
                values: vec![15, -3],
            })
            .unwrap();
            b.add_posting(b"a", 0, 1).unwrap();
            b.add_posting(b"b", 1, 1).unwrap();
        });
        let (text, dumped) = dumped(&index).unwrap();
        assert_eq!(text, "a\tP\t1.5\nb\tQ\t-0.3\n");
        assert_eq!(dumped.unwritten, 0);
        assert_eq!(dumped.documents, 2);
    }

    #[test]
    fn documents_no_line_is_written_for_are_counted() {
        let index = index(|b| {
            b.add_document(b"P".to_vec()).unwrap();
            b.add_document(b"Q".to_vec()).unwrap();
            b.add_posting(b"tokyo", 0, 1).unwrap();
            b.add_posting(b"tokyo", 1, 1).unwrap();
        });
        let (text, dumped) = dumped(&index).unwrap();
        assert_eq!(text, "tokyo\tP\n");
        assert_eq!(dumped.unwritten, 1);
    }

    #[test]
    fn a_payload_no_line_can_carry_is_refused_by_document() {
        for (payload, why) in [
            (vec![0xff, 0xfe], "not UTF-8"),
            (b"two\nlines".to_vec(), "line break"),
        ] {
            let index = index(|b| {
                b.add_document(payload.clone()).unwrap();
                b.add_posting(b"a", 0, 1).unwrap();
            });
            let refused = dumped(&index).unwrap_err().to_string();
            assert!(
                refused.contains("document 0") && refused.contains(why),
                "{refused}"
            );
        }
        // A tab is the payload's own when nothing follows it, and a field
        // boundary when a column does.
        let tabbed = |columns: bool| {
            index(|b| {
                b.add_document(b"x\ty".to_vec()).unwrap();
                if columns {
                    b.add_column(Column {
                        name: "n".into(),
                        scale_exponent: 0,
                        values: vec![1],
                    })
                    .unwrap();
                }
                b.add_posting(b"a", 0, 1).unwrap();
            })
        };
        assert_eq!(dumped(&tabbed(false)).unwrap().0, "a\tx\ty\n");
        assert!(dumped(&tabbed(true)).is_err());
    }
}
