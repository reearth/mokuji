//! `mokuji manifest` - keep a collection's manifest, and query a collection.
//!
//! A collection is a base and the segments added since, with the documents
//! deleted from each, listed in a manifest (`MANIFEST.md`). The files never
//! change; the manifest is the one thing rewritten, and every change to it
//! bumps its generation.

use std::path::{Path, PathBuf};

use crate::manifest::{Collection, Manifest, Region, Segment, VERSION};
use crate::meta::{ContentHash, Meta};
use crate::read::{block_on::block_on, CountingReader, FileReader, RangeReader};

use crate::cli::corpus::Tokenizer;
use crate::cli::info::Error;

/// Whether `path` names a manifest rather than a Mokuji file.
///
/// Decided by content, not by name: a Mokuji file begins with its magic, and a
/// manifest is JSON, which does not.
pub fn is_manifest(path: &Path) -> bool {
    use std::io::Read;
    let mut first = [0u8; 1];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut first))
        .map(|_| first[0] == b'{')
        .unwrap_or(false)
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
    Manifest::parse(&manifest.to_json())?;
    std::fs::write(path, manifest.to_json())?;
    Ok(())
}

/// `mokuji manifest new`: a collection of these files, in this order.
pub fn new(path: &Path, files: &[&Path]) -> Result<(), Error> {
    if files.is_empty() {
        return Err(Error::Usage(
            "a collection needs at least one segment".into(),
        ));
    }
    let manifest = Manifest {
        mokuji_manifest: VERSION.into(),
        generation: 1,
        segments: files
            .iter()
            .map(|f| describe(path, f))
            .collect::<Result<_, _>>()?,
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
    manifest.segments.push(describe(path, file)?);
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
        list => Some(Region {
            countries: list.split(',').map(str::to_string).collect(),
        }),
    };
    manifest.generation += 1;
    write(path, &manifest)?;
    println!(
        "generation {}: {segment_path} is {}",
        manifest.generation,
        match countries {
            "-" => "anywhere".to_string(),
            list => format!("in {list}"),
        }
    );
    Ok(())
}

/// The manifest, restricted to these countries when any are given.
fn scoped(manifest: Manifest, countries: Option<&str>) -> Manifest {
    match countries {
        Some(list) => manifest.within(&list.split(',').collect::<Vec<_>>()),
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

/// `mokuji verify` on a manifest.
pub fn verify(path: &Path) -> Result<(), Error> {
    let manifest = read(path)?;
    check(path, &manifest)?;
    println!("generation      {}", manifest.generation);
    for segment in &manifest.segments {
        println!(
            "segment         {}  {} bytes, {} deleted",
            segment.path,
            segment.length,
            segment.deletes.len()
        );
    }
    println!();
    println!("ok");
    Ok(())
}

fn tokenizer_of<R: RangeReader>(collection: &Collection<R>) -> Result<Option<Tokenizer>, Error> {
    let meta = Meta::parse(collection.segment(0).meta())?;
    Ok(Tokenizer::parse(&meta.tokenizer.id))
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
pub fn search(
    path: &Path,
    terms: &[&str],
    limit: usize,
    countries: Option<&str>,
) -> Result<(), Error> {
    let manifest = scoped(read(path)?, countries);
    let readers = open(path, &manifest)?;
    let collection = block_on(Collection::open(&manifest, readers.iter().collect()))?;
    readers.iter().for_each(CountingReader::reset);

    let tokenizer = tokenizer_of(&collection)?;
    let normalized: Vec<String> = terms
        .iter()
        .map(|t| tokenizer.map_or_else(|| t.to_string(), |k| k.normalize_query(t)))
        .collect();
    let query: Vec<&[u8]> = normalized.iter().map(|t| t.as_bytes()).collect();
    let hits = block_on(collection.search(&query))?;
    let shown: Vec<_> = hits.iter().copied().take(limit).collect();
    let payloads = block_on(collection.payloads(&shown))?;
    for (hit, payload) in shown.iter().zip(&payloads) {
        println!("{}:{}\t{}", hit.segment, hit.doc, payload);
    }
    eprintln!();
    eprintln!("{} match(es), {} shown", hits.len(), shown.len());
    report(&readers);
    Ok(())
}

/// `mokuji complete` on a manifest, within `countries` if given.
pub fn complete(
    path: &Path,
    typed: &str,
    limit: usize,
    countries: Option<&str>,
) -> Result<(), Error> {
    let manifest = scoped(read(path)?, countries);
    let readers = open(path, &manifest)?;
    let collection = block_on(Collection::open(&manifest, readers.iter().collect()))?;
    readers.iter().for_each(CountingReader::reset);

    let normalized =
        tokenizer_of(&collection)?.map_or_else(|| typed.to_string(), |k| k.normalize_query(typed));
    let found = block_on(collection.complete(normalized.as_bytes(), limit))?;
    let payloads = block_on(collection.payloads(&found.hits))?;
    for (hit, payload) in found.hits.iter().zip(&payloads) {
        println!("{}:{}\t{}", hit.segment, hit.doc, payload);
    }
    eprintln!();
    for (segment, from_table) in &found.consulted {
        eprintln!(
            "segment {segment}: {}",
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
