//! `mokuji manifest` - keep a collection's manifest, and query a collection.
//!
//! A collection is a base and the segments added since, with the documents
//! deleted from each, listed in a manifest (`MANIFEST.md`). The files never
//! change; the manifest is the one thing rewritten, and every change to it
//! bumps its generation.

use std::path::{Path, PathBuf};

use crate::manifest::{Collection, Hit, Manifest, Region, Segment, VERSION};
use crate::meta::{ContentHash, Meta};
use crate::read::{block_on::block_on, CountingReader, FileReader, RangeReader};

use crate::cli::corpus::Tokenizer;
use crate::cli::info::Error;

/// Whether `path` names a manifest rather than a Mokuji file.
///
/// Decided by content, not by name: a Mokuji file begins with its magic, and a
/// manifest is a JSON object, which may begin with whitespace (RFC 8259) and
/// then `{`.
pub fn is_manifest(path: &Path) -> bool {
    use std::io::Read;
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    for byte in std::io::BufReader::new(file).bytes() {
        match byte {
            Ok(b' ' | b'\t' | b'\n' | b'\r') => continue,
            Ok(b) => return b == b'{',
            Err(_) => return false,
        }
    }
    false
}

/// Reads a manifest.
pub fn read(path: &Path) -> Result<Manifest, Error> {
    Ok(Manifest::parse(&std::fs::read_to_string(path)?)?)
}

/// Where a segment the manifest names is, on disk.
pub fn locate(manifest: &Path, segment: &Segment) -> PathBuf {
    Manifest::segment_path(manifest, segment)
}

/// Opens every segment, each through its own counting reader.
///
/// Not [`crate::MokujiCollection::open_file`]: the commands report what each
/// segment cost and work on one segment at a time, so they hold the readers
/// themselves and ask the byte-level collection.
pub fn open(path: &Path, manifest: &Manifest) -> Result<Vec<CountingReader<FileReader>>, Error> {
    manifest
        .segments
        .iter()
        .map(|segment| {
            Ok(CountingReader::new(FileReader::open(locate(
                path, segment,
            ))?))
        })
        .collect()
}

fn describe(manifest: &Path, file: &Path) -> Result<Segment, Error> {
    let length = std::fs::metadata(file)?.len();
    Ok(Segment {
        path: relative(manifest, file),
        content_hash: ContentHash::sha2_256(&crate::cli::build::hash_file(file)?).to_string(),
        length,
        deletes: Vec::new(),
        region: None,
        companions: Vec::new(),
    })
}

/// `file` as the manifest should name it: relative to the manifest's directory
/// when it is beneath it, so that the two can be published together.
fn relative(manifest: &Path, file: &Path) -> String {
    let base = manifest
        .parent()
        .map(|p| {
            if p.as_os_str().is_empty() {
                Path::new(".")
            } else {
                p
            }
        })
        .and_then(|p| p.canonicalize().ok());
    // The file's directory is resolved and the file itself is not: a segment
    // linked into the manifest's directory is published from there, not from
    // wherever the link points.
    let full = file
        .parent()
        .map(|p| {
            if p.as_os_str().is_empty() {
                Path::new(".")
            } else {
                p
            }
        })
        .and_then(|p| p.canonicalize().ok())
        .zip(file.file_name())
        .map(|(dir, name)| dir.join(name));
    match (base, full) {
        (Some(base), Some(full)) => match full.strip_prefix(&base) {
            Ok(rest) => rest.display().to_string(),
            Err(_) => full.display().to_string(),
        },
        _ => file.display().to_string(),
    }
}

fn write(path: &Path, manifest: &Manifest) -> Result<(), Error> {
    // Checked as a reader would check it before it is written, so that a
    // manifest this tool writes is one it would accept.
    let json = manifest.to_json();
    Manifest::parse(&json)?;
    // Written beside it and renamed over it, so that a write that stops part
    // way leaves the old manifest, not a truncated one: the manifest is the
    // only record of the collection's deletes. A link to the manifest is
    // kept, and the file it points to is the one replaced.
    //
    // Nothing locks the manifest: two commands changing it at once each
    // replace what the other read, and one change is lost. One publisher
    // changes a collection at a time.
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "manifest".into());
    let temporary = target.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    // Fails, and touches nothing, if a file of that name is already there:
    // it is not this command's to remove.
    let mut file = std::fs::File::create_new(&temporary)?;
    let written = (|| {
        use std::io::Write;
        if let Ok(old) = std::fs::metadata(&target) {
            file.set_permissions(old.permissions())?;
        }
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temporary, &target)
    })();
    if let Err(e) = written {
        // The half-written file this command created, not the manifest.
        let _ = std::fs::remove_file(&temporary);
        return Err(e.into());
    }
    Ok(())
}

/// Refuses a segment the manifest already lists, by path or by content: a
/// file listed twice would answer every query with its documents twice.
///
/// Two files with the same bytes are refused even when they hold no
/// documents: such a file adds nothing to a collection, so nothing is lost.
fn refuse_listed(listed: &[Segment], segment: &Segment) -> Result<(), Error> {
    for other in listed {
        if other.path == segment.path {
            return Err(Error::Usage(format!(
                "{} is already in the collection",
                segment.path
            )));
        }
        if other.content_hash == segment.content_hash {
            return Err(Error::Usage(format!(
                "{} has the same contents as {}, which is already in the collection",
                segment.path, other.path
            )));
        }
    }
    Ok(())
}

/// `mokuji manifest new`: a collection of these files, in this order.
///
/// Refuses a path that already exists: a new manifest starts again at
/// generation 1 with no deletes, so writing one over a collection would bring
/// back every document deleted from it.
pub fn new(path: &Path, files: &[&Path]) -> Result<(), Error> {
    if files.is_empty() {
        return Err(Error::Usage(
            "a collection needs at least one segment".into(),
        ));
    }
    // Checked before the files are hashed, not at the rename: a manifest
    // made by another command in between is replaced. One publisher changes
    // a collection at a time, as `write` says.
    if std::fs::symlink_metadata(path).is_ok() {
        return Err(Error::Usage(format!(
            "{} already exists: change a collection with manifest add or delete, \
             or remove the file first to start a new one",
            path.display()
        )));
    }
    let mut segments: Vec<Segment> = Vec::with_capacity(files.len());
    for file in files {
        let segment = describe(path, file)?;
        refuse_listed(&segments, &segment)?;
        segments.push(segment);
    }
    let manifest = Manifest {
        mokuji_manifest: VERSION.into(),
        generation: 1,
        segments,
    };
    check(path, &manifest)?;
    write(path, &manifest)?;
    println!(
        "generation {}: {} segment(s)",
        manifest.generation,
        manifest.segments.len()
    );
    Ok(())
}

/// `mokuji manifest add`: one more segment, after the rest.
pub fn add(path: &Path, file: &Path) -> Result<(), Error> {
    let mut manifest = read(path)?;
    let segment = describe(path, file)?;
    refuse_listed(&manifest.segments, &segment)?;
    manifest.segments.push(segment);
    manifest.generation += 1;
    check(path, &manifest)?;
    write(path, &manifest)?;
    println!(
        "generation {}: {} segment(s)",
        manifest.generation,
        manifest.segments.len()
    );
    Ok(())
}

/// `mokuji manifest delete`: these documents of this segment are gone.
///
/// Reports how many completion entries now list a deleted document, and the
/// most any one has lost. An entry answers a page of results at no read while
/// it still lists that many live documents; once deletes take more than it
/// lists beyond a page, its prefix reads the dictionary until the collection
/// is compacted — which is what to watch.
pub fn delete(path: &Path, segment_path: &str, docs: &[u64]) -> Result<(), Error> {
    let mut manifest = read(path)?;
    let at = manifest
        .segments
        .iter()
        .position(|s| s.path == segment_path)
        .ok_or_else(|| Error::Usage(format!("no segment '{segment_path}' in the manifest")))?;
    let index = block_on(crate::read::Index::open(FileReader::open(locate(
        path,
        &manifest.segments[at],
    ))?))?;
    if let Some(&bad) = docs.iter().find(|&&d| d >= index.header().num_docs) {
        return Err(Error::Usage(format!(
            "document {bad} is not in '{segment_path}', which has {}",
            index.header().num_docs
        )));
    }

    let deletes = &mut manifest.segments[at].deletes;
    deletes.extend_from_slice(docs);
    deletes.sort_unstable();
    deletes.dedup();
    manifest.generation += 1;
    write(path, &manifest)?;

    let deleted = &manifest.segments[at].deletes;
    println!(
        "generation {}: {} document(s) deleted from {segment_path}",
        manifest.generation,
        deleted.len()
    );
    if let Some(c) = index.completions() {
        let lost: Vec<usize> = c
            .entries()
            .map(|(_, listed)| {
                listed
                    .iter()
                    .filter(|d| deleted.binary_search(d).is_ok())
                    .count()
            })
            .filter(|&n| n > 0)
            .collect();
        if let Some(worst) = lost.iter().max() {
            // An entry that lists more than a page shows answers a page at no
            // read until deletes take more than the difference; past that the
            // prefix reads its dictionary until the collection is compacted.
            println!(
                "{} completion entr{} list a deleted document; the most any has lost is \
                 {worst} of {}",
                lost.len(),
                if lost.len() == 1 { "y" } else { "ies" },
                c.docs_per_entry
            );
        }
    }
    Ok(())
}

/// `mokuji manifest undelete`: these documents of this segment are back.
///
/// The inverse of [`delete`]. Refuses a document whose delete the manifest
/// does not record, so that a mistyped ID is reported rather than ignored.
pub fn undelete(path: &Path, segment_path: &str, docs: &[u64]) -> Result<(), Error> {
    let mut manifest = read(path)?;
    let segment = manifest
        .segments
        .iter_mut()
        .find(|s| s.path == segment_path)
        .ok_or_else(|| Error::Usage(format!("no segment '{segment_path}' in the manifest")))?;
    if let Some(&bad) = docs
        .iter()
        .find(|d| segment.deletes.binary_search(d).is_err())
    {
        return Err(Error::Usage(format!(
            "document {bad} of '{segment_path}' is not deleted"
        )));
    }
    segment.deletes.retain(|d| !docs.contains(d));
    let left = segment.deletes.len();
    manifest.generation += 1;
    write(path, &manifest)?;
    println!(
        "generation {}: {left} document(s) still deleted from {segment_path}",
        manifest.generation
    );
    Ok(())
}

/// `mokuji manifest remove`: this segment is no longer in the collection,
/// and its deletes, region and companions go with it.
///
/// The inverse of [`add`], for any segment. Refuses the last one, since a
/// collection has at least one segment (`MANIFEST.md` §2). The file itself is
/// left where it is.
pub fn remove(path: &Path, segment_path: &str) -> Result<(), Error> {
    let mut manifest = read(path)?;
    let at = manifest
        .segments
        .iter()
        .position(|s| s.path == segment_path)
        .ok_or_else(|| Error::Usage(format!("no segment '{segment_path}' in the manifest")))?;
    if manifest.segments.len() == 1 {
        return Err(Error::Usage(format!(
            "'{segment_path}' is the collection's only segment, and a collection needs one"
        )));
    }
    manifest.segments.remove(at);
    manifest.generation += 1;
    write(path, &manifest)?;
    println!(
        "generation {}: {} segment(s)",
        manifest.generation,
        manifest.segments.len()
    );
    Ok(())
}

/// `mokuji manifest region`: where a segment's documents are, or `-` for
/// anywhere.
pub fn region(path: &Path, segment_path: &str, countries: &str) -> Result<(), Error> {
    let mut manifest = read(path)?;
    let segment = manifest
        .segments
        .iter_mut()
        .find(|s| s.path == segment_path)
        .ok_or_else(|| Error::Usage(format!("no segment '{segment_path}' in the manifest")))?;
    segment.region = match countries {
        "-" => None,
        // As --countries takes them, so that a code a query accepts is one a
        // region can be set to.
        list => Some(Region {
            countries: self::countries(list)?,
        }),
    };
    manifest.generation += 1;
    write(path, &manifest)?;
    println!(
        "generation {}: {segment_path} is {}",
        manifest.generation,
        match &manifest
            .segments
            .iter()
            .find(|s| s.path == segment_path)
            .and_then(|s| s.region.as_ref())
        {
            None => "anywhere".to_string(),
            Some(region) => format!("in {}", region.countries.join(",")),
        }
    );
    Ok(())
}

/// Countries, for `--countries` or a region, as a region stores them: ISO
/// 3166-1 alpha-2 codes, upper case. A code in lower case is taken in upper
/// case; anything that is not two ASCII letters is refused, since it could
/// match no region and would leave out, without a word, every segment that
/// has one.
pub fn countries(list: &str) -> Result<Vec<String>, Error> {
    list.split(',')
        .map(|code| {
            if code.len() == 2 && code.bytes().all(|b| b.is_ascii_alphabetic()) {
                Ok(code.to_ascii_uppercase())
            } else {
                Err(Error::Usage(format!(
                    "countries are ISO 3166-1 alpha-2 codes such as JP,KR, not '{code}'"
                )))
            }
        })
        .collect()
}

/// The manifest, restricted to these countries when any are given.
fn scoped(manifest: Manifest, countries: Option<&[String]>) -> Manifest {
    match countries {
        Some(list) => manifest.within(&list.iter().map(String::as_str).collect::<Vec<_>>()),
        None => manifest,
    }
}

/// Checks a manifest against its files: that each is there, is the length and
/// hash the manifest says, and opens alongside the others; and that each
/// companion is the length and hash it says and is bound to its segment
/// (`MANIFEST.md` §3.4).
pub fn check(path: &Path, manifest: &Manifest) -> Result<(), Error> {
    for segment in &manifest.segments {
        let file = locate(path, segment);
        let hash = ContentHash::sha2_256(&crate::cli::build::hash_file(&file)?).to_string();
        if hash != segment.content_hash {
            return Err(Error::Invalid(format!(
                "{} hashes to {hash}, not the {} the manifest records",
                segment.path, segment.content_hash
            )));
        }
        for companion in &segment.companions {
            // Resolved against the manifest, as a segment's path is.
            let at = path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join(&companion.path);
            let length = std::fs::metadata(&at)?.len();
            if length != companion.length {
                return Err(Error::Invalid(format!(
                    "{} is {length} bytes, not the {} the manifest records",
                    companion.path, companion.length
                )));
            }
            let hash = ContentHash::sha2_256(&crate::cli::build::hash_file(&at)?).to_string();
            if hash != companion.content_hash {
                return Err(Error::Invalid(format!(
                    "{} hashes to {hash}, not the {} the manifest records",
                    companion.path, companion.content_hash
                )));
            }
            let bound = block_on(crate::read::Index::open(FileReader::open(&at)?))?;
            let source = block_on(crate::read::Index::open(FileReader::open(&file)?))?;
            if !bound.bound_to(&source)? {
                return Err(Error::Invalid(format!(
                    "{} is not bound to {}, as a companion of it has to be",
                    companion.path, segment.path
                )));
            }
        }
    }
    let readers = open(path, manifest)?;
    block_on(Collection::open(manifest, readers))?;
    Ok(())
}

/// `mokuji verify` on a manifest: what [`check`] checks, and then every
/// segment and companion read through as `mokuji verify` reads a file on its
/// own — every block, every postings run, every payload.
pub fn verify(path: &Path) -> Result<(), Error> {
    let manifest = read(path)?;
    check(path, &manifest)?;
    println!("generation      {}", manifest.generation);
    for segment in &manifest.segments {
        let (terms, docs) = crate::cli::verify::structure(&locate(path, segment))
            .map_err(|e| Error::Invalid(format!("{}: {e}", segment.path)))?;
        println!(
            "segment         {}  {} bytes, {terms} terms, {docs} documents, {} deleted",
            segment.path,
            segment.length,
            segment.deletes.len()
        );
        for companion in &segment.companions {
            let at = path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join(&companion.path);
            crate::cli::verify::structure(&at)
                .map_err(|e| Error::Invalid(format!("{}: {e}", companion.path)))?;
            println!(
                "  companion     {}  {} bytes",
                companion.path, companion.length
            );
        }
    }
    println!();
    println!("ok");
    Ok(())
}

/// The tokenizer every segment was built with, warning, as `mokuji search`
/// on a file does, when this build does not implement it; `complete` warns
/// too, since a prefix that is not normalized misses as a term does. The
/// collection must not be empty.
fn tokenizer_of<R: RangeReader>(collection: &Collection<R>) -> Result<Option<Tokenizer>, Error> {
    let meta = Meta::parse(collection.segment(0).meta())?;
    let recorded = &meta.tokenizer.id;
    let tokenizer = Tokenizer::parse(recorded);
    if tokenizer.is_none() {
        eprintln!(
            "warning: this collection was built with the '{recorded}' tokenizer, which this \
             build does not implement; what was typed is looked up as it is"
        );
    }
    Ok(tokenizer)
}

/// A hit as the commands print it: the segment by the path `manifest delete`
/// takes, then the document's ID in it, so that a line names what to delete.
fn line(manifest: &Manifest, hit: Hit, payload: &impl std::fmt::Display) -> String {
    format!(
        "{}\t{}\t{payload}",
        manifest.segments[hit.segment].path, hit.doc
    )
}

fn report(readers: &[CountingReader<FileReader>]) {
    eprintln!("opened:   {} segment(s)", readers.len());
    let per: Vec<u32> = readers.iter().map(|r| r.reads()).collect();
    let bytes: u64 = readers.iter().map(|r| r.stats().bytes).sum();
    eprintln!(
        "query:    {} read(s) across {} segment(s), at most {} in any one; {bytes} bytes",
        per.iter().sum::<u32>(),
        per.len(),
        per.iter().max().copied().unwrap_or(0),
    );
}

/// `mokuji search` on a manifest: every term, in every segment, less deletes.
///
/// With `countries`, only the segments whose region includes one of them, and
/// those with none: the others are not opened at all.
///
/// Each line is the segment's path, the document's ID in it, and its payload.
/// Like a query on a file, this checks each segment's length and not its
/// hash; `mokuji verify` on the manifest hashes them.
pub fn search(
    path: &Path,
    terms: &[&str],
    limit: usize,
    countries: Option<&[String]>,
) -> Result<(), Error> {
    let manifest = scoped(read(path)?, countries);
    let readers = open(path, &manifest)?;
    let collection = block_on(Collection::open(&manifest, readers.iter().collect()))?;
    readers.iter().for_each(CountingReader::reset);
    if collection.is_empty() {
        // No segment is in these countries, so nothing matches; and there is
        // no segment to say how terms are split.
        eprintln!();
        eprintln!("0 match(es), 0 shown: no segment is in these countries");
        report(&readers);
        return Ok(());
    }

    // Split as a file's terms are, and as the library splits them: an
    // analyzer that splits turns one word typed into several that must all be
    // present.
    let split: Vec<String> = match tokenizer_of(&collection)? {
        Some(tokenizer) => terms.iter().flat_map(|t| tokenizer.split(t)).collect(),
        None => terms.iter().map(|t| t.to_string()).collect(),
    };
    if split.is_empty() {
        return Err(Error::NoTerms);
    }
    let query: Vec<&[u8]> = split.iter().map(|t| t.as_bytes()).collect();
    let hits = block_on(collection.search(&query))?;
    let shown: Vec<_> = hits.iter().copied().take(limit).collect();
    let payloads = block_on(collection.payloads(&shown))?;
    for (hit, payload) in shown.iter().zip(&payloads) {
        println!("{}", line(&manifest, *hit, payload));
    }
    eprintln!();
    eprintln!("{} match(es), {} shown", hits.len(), shown.len());
    report(&readers);
    Ok(())
}

/// `mokuji complete` on a manifest, within `countries` if given.
///
/// Lines as [`search`] prints them, and as it does, checks each segment's
/// length and not its hash.
pub fn complete(
    path: &Path,
    typed: &str,
    limit: usize,
    countries: Option<&[String]>,
) -> Result<(), Error> {
    let manifest = scoped(read(path)?, countries);
    let readers = open(path, &manifest)?;
    let collection = block_on(Collection::open(&manifest, readers.iter().collect()))?;
    readers.iter().for_each(CountingReader::reset);
    if collection.is_empty() {
        eprintln!();
        eprintln!("0 document(s): no segment is in these countries");
        report(&readers);
        return Ok(());
    }

    let normalized =
        tokenizer_of(&collection)?.map_or_else(|| typed.to_string(), |k| k.normalize_query(typed));
    let found = block_on(collection.complete(normalized.as_bytes(), limit))?;
    let payloads = block_on(collection.payloads(&found.hits))?;
    for (hit, payload) in found.hits.iter().zip(&payloads) {
        println!("{}", line(&manifest, *hit, payload));
    }
    eprintln!();
    for (segment, from_table) in &found.consulted {
        eprintln!(
            "segment {}: {}",
            manifest.segments[*segment].path,
            if *from_table {
                "the completions section"
            } else {
                "the dictionary"
            }
        );
    }
    report(&readers);
    Ok(())
}
