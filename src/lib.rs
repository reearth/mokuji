//! Search a Mokuji file: open it, and look up, complete or rank what a person
//! typed, reading only the ranges a query needs.
//!
//! The layer above [`read`], which reads sections and takes terms as
//! bytes already normalized. This one puts what was typed through the
//! tokenizer the file records, as a person's query has to be, and answers in
//! the same shape as the TypeScript, Python and Go readers, so that the four
//! read alike:
//!
//! ```no_run
//! # async fn run() -> Result<(), mokuji::Error> {
//! use mokuji::MokujiIndex;
//!
//! let index = MokujiIndex::open_file("postal.mokuji").await?;
//! let found = index.lookup("1000005", 10).await?;
//! # Ok(()) }
//! ```
//!
//! The methods are `async` because a range may be fetched over a network. A
//! file on disk is read synchronously underneath, so a program with no
//! runtime can drive them with [`block_on`].
//!
//! [`MokujiCollection`] is the same for a collection (`MANIFEST.md`), and
//! [`query`] has the questions that take more than one lookup.
//!
//! # Reading over HTTP
//!
//! The crate has no HTTP client, so that it pulls in no HTTP stack; the
//! caller plugs in the one it already uses. A file is read through
//! [`RangeReader`], whose `read_range` is a future, or through
//! [`BlockingRangeReader`], wrapped in [`Blocking`], for a client that blocks.
//! Either way a read is one request for exactly the bytes asked for, and a
//! server that answers `200` rather than `206` ignored the `Range` header and
//! sent the whole file: that is an error, not a slow success.
//!
//! An async reader over `reqwest`, driven by the caller's runtime:
//!
//! ```ignore
//! use mokuji::{FormatError, MokujiIndex, RangeReader};
//!
//! struct Http { client: reqwest::Client, url: String, len: u64 }
//!
//! fn failed(detail: impl ToString) -> FormatError {
//!     FormatError::Read { kind: std::io::ErrorKind::Other, detail: detail.to_string() }
//! }
//!
//! impl RangeReader for Http {
//!     fn file_len(&self) -> u64 { self.len }
//!     async fn read_range(&self, offset: u64, len: u32) -> Result<Vec<u8>, FormatError> {
//!         // A Range header cannot ask for nothing, so nothing is not asked for.
//!         if len == 0 {
//!             return Ok(Vec::new());
//!         }
//!         let range = format!("bytes={offset}-{}", offset + u64::from(len) - 1);
//!         let response = self.client.get(&self.url)
//!             .header(reqwest::header::RANGE, range)
//!             .send().await.map_err(failed)?;
//!         if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
//!             return Err(failed(format!("the server answered {}", response.status())));
//!         }
//!         // A range from anywhere but `offset` is other bytes, however many.
//!         let start = response.headers().get(reqwest::header::CONTENT_RANGE)
//!             .and_then(|v| v.to_str().ok()?.strip_prefix("bytes ")?.split('-').next()?.parse::<u64>().ok());
//!         if start != Some(offset) {
//!             return Err(failed("the server answered another range"));
//!         }
//!         Ok(response.bytes().await.map_err(failed)?.to_vec())
//!     }
//! }
//!
//! // The length from a HEAD request, or a first ranged GET's Content-Range.
//! let index = MokujiIndex::open(Http { client, url, len }).await?;
//! ```
//!
//! A blocking one over `ureq`, with no runtime, driven by [`block_on`]:
//!
//! ```ignore
//! use mokuji::{block_on, Blocking, BlockingRangeReader, FormatError, MokujiIndex};
//!
//! struct Http { url: String, len: u64 }
//!
//! fn failed(detail: impl ToString) -> FormatError {
//!     FormatError::Read { kind: std::io::ErrorKind::Other, detail: detail.to_string() }
//! }
//!
//! impl BlockingRangeReader for Http {
//!     fn file_len(&self) -> u64 { self.len }
//!     fn read_range(&self, offset: u64, len: u32) -> Result<Vec<u8>, FormatError> {
//!         if len == 0 {
//!             return Ok(Vec::new());
//!         }
//!         let range = format!("bytes={offset}-{}", offset + u64::from(len) - 1);
//!         let response = ureq::get(&self.url).header("Range", &range).call().map_err(failed)?;
//!         if response.status() != 206 {
//!             return Err(failed(format!("the server answered {}", response.status())));
//!         }
//!         // A range from anywhere but `offset` is other bytes, however many.
//!         let start = response.headers().get("Content-Range")
//!             .and_then(|v| v.to_str().ok()?.strip_prefix("bytes ")?.split('-').next()?.parse::<u64>().ok());
//!         if start != Some(offset) {
//!             return Err(failed("the server answered another range"));
//!         }
//!         response.into_body().read_to_vec().map_err(failed)
//!     }
//! }
//!
//! let index = block_on(MokujiIndex::open(Blocking(Http { url, len })))?;
//! ```

use std::path::Path;
use std::sync::Arc;

// The modules follow the sections of the specification, because keeping the
// dictionary, the postings and the payload from knowing about each other is a
// requirement of the format and not only good practice.
pub mod codec;
mod collection;
pub mod format;
pub mod manifest;
pub mod meta;
pub mod query;
pub mod read;
pub mod tokenize;
pub mod write;

/// The `mokuji` command: what each subcommand does, as a library, so that
/// the tests can drive it. Built with the `cli` feature.
#[cfg(feature = "cli")]
pub mod cli;

use crate::meta::Meta;
use crate::read::{Column, CountingReader, Index, TermEntry};

pub use crate::collection::{
    CollectionCompletion, CollectionSearch, CollectionStats, MokujiCollection,
};
pub use crate::format::Error as FormatError;
pub use crate::read::block_on::block_on;
pub use crate::read::{
    Blocking, BlockingRangeReader, FileReader, OpenOptions, Payload, RangeReader, ReadStats,
    RequestInfo, SliceReader,
};
pub use crate::tokenize::Tokenizer;

/// What can go wrong opening or asking a file.
///
/// Non-exhaustive: a match on it needs a wildcard arm, so that a variant added
/// later breaks no caller.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// The file could not be read, or is not a valid Mokuji file.
    File(FormatError),
    /// A query named an attribute column the file does not carry.
    NoColumn(String),
    /// [`query::locate`] was asked of a file that does not say its geohash
    /// precisions and geometry scale, and the caller did not say them either.
    NotCoverings,
    /// [`query::locate`] was asked of a file that follows another profile
    /// than `geohash-cover`, named here, by a caller that did not say the
    /// precisions and geometry scale either.
    OtherProfile(String),
    /// A payload's rings are not the integers `geometry=delta-int-1e…` writes.
    Rings,
    /// A collection's manifest, or a segment against it, was refused.
    Collection(manifest::Error),
    /// An application section was asked for by an identifier below 0x8000,
    /// which this specification reserves (`SPEC.md` §5.2).
    NotApplicationSection(u16),
    /// An argument no file could answer, whatever it holds: a `probe` that
    /// leaves out terms an intersection needs, or a country that is not two
    /// letters.
    Usage(&'static str),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::File(e) => write!(f, "{e}"),
            Error::NoColumn(name) => {
                write!(f, "this index carries no attribute column called '{name}'")
            }
            Error::NotCoverings => {
                write!(
                    f,
                    "the file does not say its geohash precisions and geometry scale"
                )
            }
            Error::OtherProfile(id) => {
                write!(f, "the file follows the profile {id}, not geohash-cover")
            }
            Error::Rings => write!(f, "rings are not integers"),
            Error::Collection(e) => write!(f, "{e}"),
            Error::NotApplicationSection(id) => write!(
                f,
                "section {id:#06x} is not an application's: they are 0x8000 to 0xffff"
            ),
            Error::Usage(detail) => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<FormatError> for Error {
    fn from(e: FormatError) -> Self {
        Error::File(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::File(e.into())
    }
}

/// Result alias for this crate.
pub type Result<T> = std::result::Result<T, Error>;

/// An open Mokuji file, asked in what a person types.
#[derive(Debug)]
pub struct MokujiIndex<R> {
    index: Index<CountingReader<R>>,
    meta: Meta,
    tokenizer: Option<Tokenizer>,
}

/// A document a lookup found, under the term that found it.
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    /// The term, as the file stores it.
    pub term: String,
    /// The document's ID.
    pub doc: u64,
    /// What the file returns for it.
    pub payload: Payload,
}

/// What [`MokujiIndex::lookup`] returns.
#[derive(Debug, Clone, PartialEq)]
pub struct Lookup {
    /// What was typed, after the file's tokenizer.
    pub normalized: String,
    /// Every document of every term the prefix matched, in term order.
    pub results: Vec<Hit>,
}

/// What [`MokujiIndex::complete`] returns.
#[derive(Debug, Clone, PartialEq)]
pub struct Completion {
    /// What was typed, after the file's tokenizer.
    pub normalized: String,
    /// Whether the completions section answered, at no read before the payload.
    pub from_table: bool,
    /// The documents, in the order the file lists them.
    pub docs: Vec<u64>,
    /// Their payloads, in the same order.
    pub payloads: Vec<Payload>,
    /// The reads since the last reset when the documents were known, before
    /// any payload: zero when the completions section answered on a fresh
    /// count.
    pub requests_before_payload: u32,
}

/// A test of a document by its ID, for [`SearchOptions::filter`].
pub type DocFilter = Arc<dyn Fn(u64) -> bool + Send + Sync>;

/// How a search combines and ranks its terms. The defaults are `mokuji
/// search`'s, and the TypeScript reader's.
#[derive(Clone)]
pub struct SearchOptions {
    /// How many results to return with their payload. Zero is asked for
    /// nothing, and [`MokujiIndex::search`] then reads nothing and matches
    /// nothing; [`rank`] does not use it.
    pub limit: usize,
    /// The union of the terms rather than their intersection: what an n-gram
    /// query wants, since a misspelling shares every gram but two.
    pub any: bool,
    /// Fetch postings for only this many of the terms, the rarest, which the
    /// dictionary says without reading any postings. Only with `any`, unless
    /// it is at least the number of terms: an intersection needs every term,
    /// and one that read only some would return documents lacking the rest,
    /// so fewer is refused with [`Error::Usage`].
    pub probe: Option<usize>,
    /// BM25's `b`, from 0 to 1. Zero for a corpus whose long documents are its
    /// good ones.
    pub length_norm: f64,
    /// An attribute column added to each score as `ln(1 + value)`, a static
    /// prior. A file without document lengths has no scores to add it to, so
    /// a boost there is refused rather than ignored.
    pub boost: Option<String>,
    /// Require the terms at consecutive positions, in the order they were
    /// typed; the file must carry them. Of the terms `probe` leaves out,
    /// nothing is required, but each read term keeps the place it was typed
    /// at.
    pub phrase: bool,
    /// Keep only the documents this accepts, by document ID, before they are
    /// tested for a phrase, ranked, or have any payload read, so that
    /// discarding a document costs no payload. `matched` then counts what it
    /// kept.
    pub filter: Option<DocFilter>,
}

impl std::fmt::Debug for SearchOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchOptions")
            .field("limit", &self.limit)
            .field("any", &self.any)
            .field("probe", &self.probe)
            .field("length_norm", &self.length_norm)
            .field("boost", &self.boost)
            .field("phrase", &self.phrase)
            .field("filter", &self.filter.as_ref().map(|_| "Fn(u64) -> bool"))
            .finish()
    }
}

impl Default for SearchOptions {
    fn default() -> Self {
        SearchOptions {
            limit: 10,
            any: false,
            probe: None,
            length_norm: 0.75,
            boost: None,
            phrase: false,
            filter: None,
        }
    }
}

/// A document a search matched.
#[derive(Debug, Clone, PartialEq)]
pub struct Scored {
    /// The document's ID.
    pub doc: u64,
    /// Its BM25 score, or `None` when the file carries no document lengths and
    /// the order is by document ID and means nothing.
    pub score: Option<f64>,
    /// What the file returns for it.
    pub payload: Payload,
}

/// What [`MokujiIndex::search`] returns.
#[derive(Debug, Clone, PartialEq)]
pub struct SearchResult {
    /// The terms the query became.
    pub terms: Vec<String>,
    /// The terms whose postings were read, with how many documents each names.
    pub probed: Vec<(String, u64)>,
    /// Terms present but not read, because `probe` left them out.
    pub skipped: usize,
    /// How many documents matched, of which `results` are the first `limit`.
    pub matched: usize,
    /// The best `limit`, best first.
    pub results: Vec<Scored>,
}

impl MokujiIndex<FileReader> {
    /// Opens the file at `path`, to be read a range at a time.
    pub async fn open_file(path: impl AsRef<Path>) -> Result<Self> {
        Self::open(FileReader::open(path)?).await
    }
}

impl<R: RangeReader> MokujiIndex<R> {
    /// Opens a file through `reader`: its header and everything resident, the
    /// table of contents, in one read where the layout allows.
    pub async fn open(reader: R) -> Result<Self> {
        Self::open_with(reader, OpenOptions::default()).await
    }

    /// [`MokujiIndex::open`], choosing how much to hold and whether to read
    /// neighbouring blocks as one.
    pub async fn open_with(reader: R, options: OpenOptions) -> Result<Self> {
        let index = Index::open_with(CountingReader::new(reader), options).await?;
        let meta = Meta::parse(index.meta())?;
        let tokenizer = Tokenizer::parse(&meta.tokenizer.id);
        Ok(MokujiIndex {
            index,
            meta,
            tokenizer,
        })
    }

    /// The tokenizer the file records, by its registered identifier.
    pub fn tokenizer_id(&self) -> &str {
        &self.meta.tokenizer.id
    }

    /// What a query goes through before it is looked up: the file's tokenizer,
    /// without splitting. A tokenizer this build does not know leaves it as
    /// typed.
    pub fn normalize(&self, text: &str) -> String {
        match self.tokenizer {
            Some(t) => t.normalize_query(text),
            None => text.to_string(),
        }
    }

    /// The credit results from this file carry, if it states one.
    pub fn attribution(&self) -> Option<&str> {
        self.meta.attribution.as_deref()
    }

    /// The index's license, as an SPDX expression, if it states one.
    pub fn license(&self) -> Option<&str> {
        self.meta.license.as_deref()
    }

    /// The metadata section, decoded.
    pub fn meta(&self) -> &Meta {
        &self.meta
    }

    /// The file's digest (`SPEC.md` §5.9), or `None` for a file written
    /// before files had one, or with an algorithm this reader does not know.
    pub fn digest(&self) -> Option<crate::meta::ContentHash> {
        self.index.digest()
    }

    /// Whether this file may be read together with `source`, as the file it
    /// was built against (`SPEC.md` §6.1). Costs no read.
    pub fn bound_to<S: RangeReader>(&self, source: &MokujiIndex<S>) -> Result<bool> {
        Ok(self.index.bound_to(source.index())?)
    }

    /// An attribute column, by name.
    pub fn column(&self, name: &str) -> Option<&Column> {
        self.index.column(name)
    }

    /// The reads and bytes since open, or since [`Self::reset_stats`].
    pub fn stats(&self) -> ReadStats {
        self.index.reader().stats()
    }

    /// Calls `f` after every range read with where it began and how many
    /// bytes it returned, so a caller can show the requests themselves;
    /// `None` stops.
    pub fn set_on_request(&self, f: Option<Box<dyn Fn(RequestInfo) + Send>>) {
        self.index.reader().set_on_request(f);
    }

    /// Whether neighbouring blocks are read in one request; on unless the
    /// options it was opened with said otherwise.
    pub fn coalesce(&self) -> bool {
        self.index.coalesce()
    }

    /// Turns reading neighbouring blocks in one request on or off.
    pub fn set_coalesce(&mut self, on: bool) {
        self.index.set_coalesce(on);
    }

    /// Starts counting from zero, so that what follows is one query's cost.
    pub fn reset_stats(&self) {
        self.index.reader().reset();
    }

    /// The file's size in bytes.
    pub fn file_len(&self) -> u64 {
        self.index.reader().file_len()
    }

    /// An application-defined section (`SPEC.md` §5.2), as
    /// [`write::Builder::add_section`](crate::write::Builder::add_section)
    /// wrote it: its bytes, decompressed if its codec says so, in one read,
    /// which [`Self::stats`] counts, and no read for an empty section; `None`
    /// when the file has none by that identifier. What the bytes mean is the
    /// application's, or a profile's, to say. Refused for an identifier
    /// below 0x8000, which this specification reserves.
    pub async fn application_section(&self, id: u16) -> Result<Option<Vec<u8>>> {
        let id = crate::format::SectionId(id);
        if !id.is_application() {
            return Err(Error::NotApplicationSection(id.0));
        }
        Ok(self.index.read_section(id).await?)
    }

    /// The reader one layer down, which takes terms as bytes.
    pub fn index(&self) -> &Index<CountingReader<R>> {
        &self.index
    }

    /// The terms beginning with what was typed, at most `limit` of them, and
    /// every document each names, with its payload.
    ///
    /// `limit` counts terms, not documents: a term that names several
    /// documents returns all of them, so there can be more results than
    /// `limit`. A `limit` of zero is asked for nothing, and reads nothing.
    ///
    /// The query a hierarchical key is for: an address, a postal code, a path.
    /// A contiguous range of terms is contiguous in every section, so this
    /// costs the same few reads at any file size.
    pub async fn lookup(&self, text: &str, limit: usize) -> Result<Lookup> {
        let normalized = self.normalize(text);
        let entries = self.index.prefix(normalized.as_bytes(), limit).await?;
        let terms: Vec<TermEntry> = entries.iter().map(|(_, e)| e.clone()).collect();
        let postings = self.index.postings_span(&terms).await?;

        // A term may name more than one document, so all of them are fetched,
        // in ascending order, so that neighbours share payload reads.
        let mut wanted: Vec<u64> = postings
            .iter()
            .flat_map(|p| p.docs.iter().copied())
            .collect();
        wanted.sort_unstable();
        wanted.dedup();
        let fetched = self.index.payload_span(&wanted).await?;

        let mut results = Vec::new();
        for ((key, _), run) in entries.iter().zip(&postings) {
            let term = String::from_utf8_lossy(key).into_owned();
            for doc in &run.docs {
                let at = wanted.binary_search(doc).expect("fetched above");
                results.push(Hit {
                    term: term.clone(),
                    doc: *doc,
                    payload: fetched[at].clone(),
                });
            }
        }
        Ok(Lookup {
            normalized,
            results,
        })
    }

    /// The first `limit` documents holding a term that begins with what was
    /// typed, from the completions section when it answers. A `limit` of zero
    /// is asked for nothing, and reads nothing.
    ///
    /// An entry answers in the order its writer listed, when it reaches the
    /// limit or lists every document there is; otherwise the prefix's terms
    /// are walked and the documents come back in document order. So a limit
    /// past a full entry can put other documents first than a smaller one
    /// did, unless the writer ranked by numbering.
    pub async fn complete(&self, text: &str, limit: usize) -> Result<Completion> {
        let normalized = self.normalize(text);
        let (docs, from_table) = self.index.complete(normalized.as_bytes(), limit).await?;
        let requests_before_payload = self.stats().reads;
        let payloads = self.index.payload_span(&docs).await?;
        Ok(Completion {
            normalized,
            from_table,
            docs,
            payloads,
            requests_before_payload,
        })
    }

    /// The documents matching what was typed, split into terms by the file's
    /// tokenizer, ranked by BM25 when the file carries document lengths.
    ///
    /// A `limit` of zero is asked for nothing: what the options would refuse
    /// is still refused, and otherwise nothing is read, so `matched` is zero
    /// too. [`rank`] is the half that counts the matches without payload.
    pub async fn search(&self, query: &str, options: &SearchOptions) -> Result<SearchResult> {
        let terms: Vec<String> = match self.tokenizer {
            Some(t) => t.split(query),
            None => vec![query.to_string()],
        };
        let column = match &options.boost {
            Some(name) => Some(
                self.index
                    .column(name)
                    .ok_or_else(|| Error::NoColumn(name.clone()))?,
            ),
            None => None,
        };
        if options.limit == 0 {
            refuse(&self.index, &terms, column, options)?;
            return Ok(SearchResult {
                terms,
                probed: Vec::new(),
                skipped: 0,
                matched: 0,
                results: Vec::new(),
            });
        }
        let ranking = rank(&self.index, &terms, column, options).await?;

        // The best `limit`, fetched in document order so that neighbours share
        // a payload read, and returned in rank order.
        let shown: Vec<(u64, Option<f64>)> =
            ranking.ranked.iter().take(options.limit).copied().collect();
        let mut docs: Vec<u64> = shown.iter().map(|(doc, _)| *doc).collect();
        docs.sort_unstable();
        let payloads = self.index.payload_span(&docs).await?;
        let results = shown
            .into_iter()
            .map(|(doc, score)| Scored {
                doc,
                score,
                payload: payloads[docs.binary_search(&doc).expect("fetched above")].clone(),
            })
            .collect();
        Ok(SearchResult {
            terms,
            matched: ranking.ranked.len(),
            probed: ranking.probed,
            skipped: ranking.skipped,
            results,
        })
    }
}

/// Every document a set of terms matches, best first, and what finding them
/// read: the half of a search before any payload, which `mokuji search` uses
/// directly so that it can say what each half cost.
#[derive(Debug, Clone, PartialEq)]
pub struct Ranking {
    /// Documents with their scores, best first; `None` scores when the file
    /// carries no document lengths, in document order.
    pub ranked: Vec<(u64, Option<f64>)>,
    /// The terms whose postings were read, with their document frequencies.
    pub probed: Vec<(String, u64)>,
    /// Terms present but left unread by `probe`.
    pub skipped: usize,
}

/// What a search is refused for before anything is read, in the order the
/// other readers check it: a phrase in a file without positions, a boost in a
/// file without document lengths, which has no score to add it to, and a
/// probe that would leave an intersection short of a term.
fn refuse<R: RangeReader>(
    index: &Index<R>,
    terms: &[String],
    boost: Option<&Column>,
    options: &SearchOptions,
) -> Result<()> {
    if options.phrase && !index.has_positions() {
        return Err(Error::File(FormatError::Malformed {
            detail: "this index carries no positions, so it cannot test a phrase",
        }));
    }
    if boost.is_some() && index.doc_lengths().is_none() {
        return Err(Error::File(FormatError::Malformed {
            detail: "this index carries no document lengths, so it has no scores to boost",
        }));
    }
    if !options.any && options.probe.is_some_and(|probe| probe < terms.len()) {
        return Err(Error::Usage(
            "a probe leaving out terms needs `any`: an intersection needs every term",
        ));
    }
    Ok(())
}

/// Matches and ranks `terms`, already put through the tokenizer.
///
/// Refuses what [`SearchOptions`] says it refuses, before any read.
///
/// The ranking is a sample, not part of the format. `SPEC.md` §1 puts scoring
/// outside the specification, since which model is right is a property of the
/// corpus; what the format supplies is the postings and the statistics a
/// scorer needs. This is what using them looks like, and the TypeScript and
/// Python readers rank the same way: to about 1e-12, since JavaScript's
/// `Math.log` is not correctly rounded, so documents whose scores differ by
/// less than that may be ordered differently there.
pub async fn rank<R: RangeReader>(
    index: &Index<R>,
    terms: &[String],
    boost: Option<&Column>,
    options: &SearchOptions,
) -> Result<Ranking> {
    let SearchOptions {
        any,
        probe,
        length_norm,
        phrase,
        ..
    } = *options;
    let filter = options.filter.as_deref();
    let empty = |probed: Vec<(String, u64)>, skipped: usize| Ranking {
        ranked: Vec::new(),
        probed,
        skipped,
    };
    refuse(index, terms, boost, options)?;

    // One read per dictionary block the terms fall in, and the entries carry
    // `doc_freq` — so what each term's postings will cost is known before any
    // of them are read.
    let keys: Vec<&[u8]> = terms.iter().map(|t| t.as_bytes()).collect();
    let found = index.lookup_many(&keys).await?;

    // Each term with the place it was typed at, which a phrase is tested
    // against: `probe` reorders them by rarity.
    let mut present: Vec<(usize, String, TermEntry)> = Vec::new();
    for (at, (term, entry)) in terms.iter().zip(found).enumerate() {
        match entry {
            Some(entry) => present.push((at, term.clone(), entry)),
            // A term nobody wrote down cannot be in an intersection, and there
            // is nothing to skip past in a union.
            None if !any => return Ok(empty(Vec::new(), 0)),
            None => {}
        }
    }
    if present.is_empty() {
        return Ok(empty(Vec::new(), 0));
    }

    // Rarest first: a term matching few documents says the most about which
    // ones, and costs the least to say it.
    let mut skipped = 0;
    if let Some(probe) = probe {
        present.sort_by_key(|(_, _, entry)| entry.doc_freq);
        skipped = present.len().saturating_sub(probe);
        present.truncate(probe);
        // A probe of zero reads no postings, so nothing can be matched.
        if present.is_empty() {
            return Ok(empty(Vec::new(), skipped));
        }
    }

    let mut runs = Vec::with_capacity(present.len());
    for (_, _, entry) in &present {
        runs.push((entry.clone(), index.postings(entry).await?));
    }
    let probed: Vec<(String, u64)> = present
        .iter()
        .map(|(_, term, entry)| (term.clone(), entry.doc_freq))
        .collect();

    let mut matched: Vec<u64> = if any {
        let mut all: Vec<u64> = runs
            .iter()
            .flat_map(|(_, p)| p.docs.iter().copied())
            .collect();
        all.sort_unstable();
        all.dedup();
        all
    } else {
        let mut matched = runs[0].1.docs.clone();
        for (_, postings) in &runs[1..] {
            matched.retain(|doc| postings.docs.binary_search(doc).is_ok());
        }
        matched
    };
    if let Some(keep) = filter {
        matched.retain(|&doc| keep(doc));
    }
    if matched.is_empty() {
        return Ok(empty(probed, skipped));
    }

    if phrase {
        // One further read per term, and only here; a term typed twice is
        // read once. Each term read has to occur where it was typed relative
        // to the others: at `p + k` for the term typed `k`th, for one `p`. A
        // union admits documents missing a term, which no phrase holds.
        let mut places: Vec<Vec<Vec<u64>>> = Vec::new();
        let mut row_of = Vec::with_capacity(runs.len());
        let mut read: Vec<&str> = Vec::new();
        for ((_, term, _), (entry, postings)) in present.iter().zip(&runs) {
            if let Some(j) = read.iter().position(|t| t == term) {
                row_of.push(j);
                continue;
            }
            let rows = index.positions(entry, postings).await?;
            // A row per document the postings name, or the file contradicts
            // itself.
            if rows.len() != postings.docs.len() {
                return Err(Error::File(FormatError::Malformed {
                    detail: "positions disagree with the postings",
                }));
            }
            read.push(term);
            places.push(rows);
            row_of.push(places.len() - 1);
        }
        matched.retain(|doc| {
            let mut at = Vec::with_capacity(runs.len());
            for ((_, postings), &row) in runs.iter().zip(&row_of) {
                match postings.docs.binary_search(doc) {
                    Ok(index) => at.push(places[row][index].as_slice()),
                    Err(_) => return false,
                }
            }
            // Wide enough that no position in a hostile file overflows it.
            let first = present[0].0 as i128;
            at[0].iter().any(|&start| {
                let p = i128::from(start) - first;
                present.iter().zip(&at).skip(1).all(|((k, _, _), places)| {
                    u64::try_from(p + *k as i128)
                        .is_ok_and(|want| places.binary_search(&want).is_ok())
                })
            })
        });
        if matched.is_empty() {
            return Ok(empty(probed, skipped));
        }
    }

    let Some(lengths) = index.doc_lengths() else {
        return Ok(Ranking {
            ranked: matched.into_iter().map(|doc| (doc, None)).collect(),
            probed,
            skipped,
        });
    };
    let header = index.header();
    let n = header.num_docs as f64;
    let avgdl = header.avg_doclen().unwrap_or(1.0).max(1.0);

    // Robertson and Sparck Jones' usual constant. Tuning, which is
    // corpus-dependent, which is why none of this is in the format.
    const K1: f64 = 1.2;
    let b = length_norm;

    let mut scored: Vec<(u64, Option<f64>)> = matched
        .into_iter()
        .map(|doc| {
            let dl = lengths.get(doc as usize).copied().unwrap_or(0) as f64;
            // A union scores over the terms the document actually has, which is
            // what makes matching more of them rank higher.
            let score: f64 = runs
                .iter()
                .filter_map(|(entry, postings)| {
                    let at = postings.docs.binary_search(&doc).ok()?;
                    let df = entry.doc_freq as f64;
                    let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
                    let tf = postings.freqs[at] as f64;
                    Some(idf * (tf * (K1 + 1.0)) / (tf + K1 * (1.0 - b + b * dl / avgdl)))
                })
                .sum();
            // A static prior, added in log space. Which prior, and how much of
            // it, is tuning — which is why the format supplies the column and
            // says nothing about what to do with it.
            let prior = boost.map_or(0.0, |column| {
                let value = column.values.get(doc as usize).copied().unwrap_or(0);
                (1.0 + value.max(0) as f64).ln()
            });
            (doc, Some(score + prior))
        })
        .collect();

    // Ties broken by document ID, so that a run is reproducible.
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.0.cmp(&b.0))
    });
    Ok(Ranking {
        ranked: scored,
        probed,
        skipped,
    })
}
