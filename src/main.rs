//! Command line tools for the Mokuji format.

use std::path::Path;
use std::process::ExitCode;

use mokuji::write::{Options, PayloadEncoding};

use mokuji::cli::corpus::Tokenizer;
use mokuji::cli::info::{self, Error};
use mokuji::cli::{build, collection, compact, complete, dump, prefix, search, verify};

const USAGE: &str = "\
mokuji - a cloud-optimized concordance format

usage:
    mokuji build <input.tsv> <output.mokuji> [options]
        --terms-per-block <n>          terms per dictionary block (default 1024)
        --inline-postings <bytes>      write a term's postings in its dictionary
                                       entry when they fit in this many bytes
                                       and no more than a run would take
                                       (default 8; 0 writes every term a run)
        --docs-per-payload-block <n>   documents per payload block (default 64)
        --offset-chunks <above>,<n>    hold the payload offsets in chunks of n
                                       blocks, read as a query needs them,
                                       when there are more than <above> blocks
                                       (default 8192,16384; SPEC.md 5.5.1a)
        --no-freqs                     omit term frequencies
        --positions                    store where each term occurs, which is
                                       what a phrase query needs; several times
                                       the size, and read only by one
        --no-doc-lengths               omit the per-document lengths a scorer
                                       would use; nothing to normalize when
                                       every document is the same length
        --attribute <name>[:<decimals>]
                                       read one more tab-separated field per
                                       line as a column of numbers, readable
                                       without fetching payload; repeatable
        --completions <terms>,<bytes>,<n>
                                       list the first n documents of every
                                       prefix that at least <terms> terms
                                       begin with, or whose postings reach
                                       <bytes>; 0 for either promises nothing
                                       on that count (SPEC.md 5.3.5)
        --order-by <column>            number documents by this attribute,
                                       highest first, so every term's postings
                                       begin with its most important documents
        --payload <how>                text (default), or ints:<decimals> to
                                       store the payload as delta-coded fixed
                                       point numbers
        --section <id>=<path>          attach this file as an application
                                       section (SPEC.md 5.2); <id> is
                                       hexadecimal and at least 8000
        --profile <id>                 the PROFILES.md convention the corpus
                                       follows, such as geohash-cover
        --profile-param <key>=<json>   one of its parameters, as JSON:
                                       precisions=[5,6,7]; repeatable
        --meta <key>=<value>           record one application-defined entry in
                                       the metadata; repeatable, for what
                                       no profile says
        --tokenizer <id>               a TOKENIZERS.md identifier; space-split
                                       by default
        --source <path>                record this file's hash as a source too;
                                       repeatable, for the register a corpus
                                       was converted from
        --source-uri <uri>             where the --source before it can be
                                       obtained, recorded instead of its path
        --source-modified <date>       when its publisher last changed it
        --source-retrieved <date>      when it was obtained; both RFC 3339,
                                       2026-11-15 or 2026-11-15T15:41:42Z
        --generation <n>               generation number (default 1)
        --license <spdx>               the license the index is published
                                       under, e.g. ODbL-1.0 for one derived
                                       from OpenStreetMap
        --attribution <text>           what to show alongside its results

    mokuji dump <file>                  write the index back out as a corpus;
                                       exactly, for a key tokenizer
    mokuji info <file>                  print the header and section table
    mokuji search <file> <term>... [-n <limit>] [--boost <column>]
                                   [--length-norm <0..1>] [--phrase]
                                   [--any] [--probe <n>]
                                       intersect terms, rank them if the file
                                       carries document lengths, and report the
                                       cost. --any takes their union instead,
                                       which is what an n-gram query wants: a
                                       misspelling shares every gram but two.
                                       --probe <n> then fetches postings for
                                       only the n rarest, which the dictionary
                                       says without reading any of them
    mokuji prefix <file> <prefix> [-n <limit>] [--resident]
                                       complete a prefix; the query a
                                       hierarchical key such as an address is
                                       for. --resident holds the whole
                                       dictionary, so a lookup costs no read
    mokuji complete <file> <typed> [-n <limit>]
                                       the first documents for what has been
                                       typed, from the completions section
                                       when the prefix has an entry there
    mokuji verify <file> [--source <p>] check the whole file, and its provenance

A collection is several files and a manifest listing them (MANIFEST.md).
search, complete and verify take a manifest wherever they take a file.
On a manifest, search intersects its terms in collection order, unranked,
and takes only -n and --countries; search and complete print each match as
the file's path, the document's ID in it, and the payload, which is what
manifest delete takes. They check each file's length, not its hash: verify
hashes every file and reads each through as it would on its own.

    mokuji manifest new <manifest.json> <file>...
                                       a collection of these files, in order;
                                       refused if the manifest already exists,
                                       or if two files have the same contents
    mokuji manifest add <manifest.json> <file>
                                       one more file, after the rest; refused
                                       if it, or a file with the same
                                       contents, is already listed
    mokuji manifest delete <manifest.json> <file> <doc>...
                                       these documents of that file are gone
    mokuji manifest undelete <manifest.json> <file> <doc>...
                                       these deleted documents are back
    mokuji manifest remove <manifest.json> <file>
                                       that file is no longer in the
                                       collection, with its deletes, region
                                       and companions; the last file cannot
                                       be removed
    mokuji manifest region <manifest.json> <file> <CC,CC,...|->
                                       every document of that file is in these
                                       countries; - for anywhere. search and
                                       complete then take --countries <CC,...>
                                       and open only the segments there
    mokuji compact <manifest.json> <output.mokuji>
                                       fold the collection into one file that
                                       answers exactly as it did

    mokuji --version
    mokuji --help

The input to `build` is one document per line: text, a tab, then the payload
to return for it.
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    let result = match args.as_slice() {
        [] | ["--help"] | ["-h"] | ["help"] => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        ["--version"] | ["-V"] => {
            println!("mokuji {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        ["dump", path] => dump::run(path.as_ref()),
        ["info", path] => info::run(path.as_ref()),
        ["search", path, terms @ ..] => search_command(path, terms),
        ["prefix", path, needle, flags @ ..] => prefix_command(path, needle, flags),
        ["complete", path, typed, flags @ ..] => complete_command(path, typed, flags),
        ["manifest", "new", path, files @ ..] => {
            let files: Vec<&Path> = files.iter().map(Path::new).collect();
            collection::new(path.as_ref(), &files)
        }
        ["manifest", "add", path, file] => collection::add(path.as_ref(), file.as_ref()),
        ["manifest", "delete", path, file, docs @ ..] if !docs.is_empty() => {
            doc_ids(docs).and_then(|docs| collection::delete(path.as_ref(), file, &docs))
        }
        ["manifest", "undelete", path, file, docs @ ..] if !docs.is_empty() => {
            doc_ids(docs).and_then(|docs| collection::undelete(path.as_ref(), file, &docs))
        }
        ["manifest", "remove", path, file] => collection::remove(path.as_ref(), file),
        ["manifest", "region", path, file, countries] => {
            collection::region(path.as_ref(), file, countries)
        }
        ["compact", manifest, output] => compact::run(manifest.as_ref(), output.as_ref()),
        ["build", input, output, flags @ ..] => build_command(input, output, flags),
        ["verify", path, flags @ ..] => verify_command(path, flags),
        [cmd, ..] => {
            eprintln!("mokuji: unknown command '{cmd}'\n");
            eprint!("{USAGE}");
            return ExitCode::FAILURE;
        }
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("mokuji: {err}");
            ExitCode::FAILURE
        }
    }
}

/// A profile parameter as the metadata holds it. A writer here writes
/// unsigned integers, text, arrays and maps (`SPEC.md` §6), so JSON's other
/// values are refused rather than guessed at.
fn cbor_of(key: &str, value: &serde_json::Value) -> Result<mokuji::meta::Value, Error> {
    use mokuji::meta::Value;
    Ok(match value {
        serde_json::Value::String(text) => Value::Text(text.clone()),
        serde_json::Value::Number(n) => Value::Uint(n.as_u64().ok_or_else(|| {
            Error::Usage(format!(
                "--profile-param {key}: {n} is not an unsigned integer, the one number metadata is written with"
            ))
        })?),
        serde_json::Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| cbor_of(key, item))
                .collect::<Result<_, _>>()?,
        ),
        serde_json::Value::Object(entries) => mokuji::meta::cbor_map(
            entries
                .iter()
                .map(|(k, v)| Ok((k.clone(), cbor_of(key, v)?)))
                .collect::<Result<Vec<_>, Error>>()?,
        ),
        serde_json::Value::Bool(_) | serde_json::Value::Null => {
            return Err(Error::Usage(format!(
                "--profile-param {key}: metadata is written with no booleans or nulls"
            )))
        }
    })
}

fn build_command(input: &str, output: &str, flags: &[&str]) -> Result<(), Error> {
    let mut options = Options::default();
    let mut tokenizer = Tokenizer::default();
    let mut generation = 1u64;
    let mut origins: Vec<build::Origin<'_>> = Vec::new();
    options.doc_lengths = true;
    let mut attributes: Vec<(String, u8)> = Vec::new();
    let mut attrs: Vec<(String, String)> = Vec::new();
    let mut profile_id: Option<String> = None;
    let mut profile_params: Vec<(String, mokuji::meta::Value)> = Vec::new();
    let mut sections: Vec<(u16, String)> = Vec::new();
    let mut order_by: Option<&str> = None;
    let mut license: Option<&str> = None;
    let mut attribution: Option<&str> = None;
    let mut rest = flags;

    while let Some((flag, tail)) = rest.split_first() {
        rest = tail;
        match *flag {
            "--no-freqs" => options.has_freqs = false,
            "--no-doc-lengths" => options.doc_lengths = false,
            "--positions" => options.positions = true,
            "--terms-per-block" => options.terms_per_block = take_number(flag, &mut rest)? as usize,
            "--inline-postings" => options.inline_postings = take_number(flag, &mut rest)? as usize,
            "--docs-per-payload-block" => {
                options.docs_per_payload_block = u32::try_from(take_number(flag, &mut rest)?)
                    .map_err(|_| Error::Usage(format!("{flag} is too large")))?;
            }
            "--offset-chunks" => {
                let (spec, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--offset-chunks needs <above>,<n>".into()))?;
                rest = tail;
                let parsed = spec
                    .split_once(',')
                    .and_then(|(above, n)| Some((above.parse().ok()?, n.parse().ok()?)));
                let Some((above, n)) = parsed.filter(|&(_, n): &(usize, u32)| n > 0) else {
                    return Err(Error::Usage(format!(
                        "--offset-chunks needs <above>,<n> with n above zero, not '{spec}'"
                    )));
                };
                options.chunk_payload_offsets_above = above;
                options.blocks_per_offset_chunk = n;
            }
            "--generation" => generation = take_number(flag, &mut rest)?,
            "--completions" => {
                let (spec, tail) = rest.split_first().ok_or_else(|| {
                    Error::Usage("--completions needs <terms>,<bytes>,<n>".into())
                })?;
                rest = tail;
                let parts: Vec<u64> = spec
                    .split(',')
                    .map(str::parse)
                    .collect::<Result<_, _>>()
                    .map_err(|_| Error::Usage(format!("'{spec}' is not <terms>,<bytes>,<n>")))?;
                let [min_terms, max_span, docs] = parts[..] else {
                    return Err(Error::Usage(format!("'{spec}' is not <terms>,<bytes>,<n>")));
                };
                options.completions = Some(mokuji::write::Completions {
                    min_terms,
                    max_span,
                    docs_per_entry: u32::try_from(docs)
                        .map_err(|_| Error::Usage(format!("{flag} lists too many")))?,
                });
            }
            "--license" | "--attribution" => {
                let (value, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage(format!("{flag} needs a value")))?;
                rest = tail;
                if value.is_empty() {
                    return Err(Error::Usage(format!("{flag} needs a value")));
                }
                if *flag == "--license" {
                    license = Some(value);
                } else {
                    attribution = Some(value);
                }
            }
            "--order-by" => {
                let (name, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--order-by needs a column name".into()))?;
                rest = tail;
                order_by = Some(name);
            }
            "--source" => {
                let (path, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--source needs a path".into()))?;
                rest = tail;
                origins.push(build::Origin::new(Path::new(*path)));
            }
            "--source-uri" | "--source-retrieved" | "--source-modified" => {
                let (value, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage(format!("{flag} needs a value")))?;
                rest = tail;
                let origin = origins.last_mut().ok_or_else(|| {
                    Error::Usage(format!(
                        "{flag} describes a --source, and none comes before it"
                    ))
                })?;
                let slot = match *flag {
                    "--source-uri" => &mut origin.uri,
                    "--source-retrieved" => &mut origin.retrieved,
                    _ => &mut origin.modified,
                };
                if slot.is_some() {
                    return Err(Error::Usage(format!("{flag} given twice for one --source")));
                }
                if *flag != "--source-uri" && !mokuji::meta::is_rfc3339(value) {
                    return Err(Error::Usage(format!(
                        "{flag} '{value}' is not an RFC 3339 date or date-time, such as 2026-11-15 or 2026-11-15T15:41:42Z"
                    )));
                }
                *slot = Some(value);
            }
            "--attribute" => {
                let (spec, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--attribute needs a name".into()))?;
                rest = tail;
                let (name, decimals) = match spec.split_once(':') {
                    Some((name, decimals)) => (
                        name,
                        decimals.parse::<u8>().map_err(|_| {
                            Error::Usage(format!("'{decimals}' is not a number of decimals"))
                        })?,
                    ),
                    None => (*spec, 0),
                };
                if decimals > 18 {
                    return Err(Error::Usage("at most 18 decimals".into()));
                }
                attributes.push((name.to_string(), decimals));
            }
            "--section" => {
                let (spec, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--section needs <id>=<path>".into()))?;
                rest = tail;
                let (id, path) = spec
                    .split_once('=')
                    .ok_or_else(|| Error::Usage(format!("'{spec}' is not <id>=<path>")))?;
                let id = id.strip_prefix("0x").unwrap_or(id);
                let id = u16::from_str_radix(id, 16)
                    .map_err(|_| Error::Usage(format!("'{id}' is not a hexadecimal section id")))?;
                // A file holds one section per id, so a second would replace
                // the first without a word.
                if sections.iter().any(|&(taken, _)| taken == id) {
                    return Err(Error::Usage(format!("--section {id:#06x} is given twice")));
                }
                sections.push((id, path.to_string()));
            }
            "--profile" => {
                let (id, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--profile needs an identifier".into()))?;
                rest = tail;
                if id.is_empty() {
                    return Err(Error::Usage("--profile needs an identifier".into()));
                }
                if profile_id.replace(id.to_string()).is_some() {
                    return Err(Error::Usage("a file follows one profile".into()));
                }
            }
            "--profile-param" => {
                let (spec, tail) = rest.split_first().ok_or_else(|| {
                    Error::Usage("--profile-param needs <key>=<JSON value>".into())
                })?;
                rest = tail;
                let (key, value) = spec
                    .split_once('=')
                    .filter(|(key, _)| !key.is_empty())
                    .ok_or_else(|| Error::Usage(format!("'{spec}' is not <key>=<JSON value>")))?;
                let value: serde_json::Value = serde_json::from_str(value)
                    .map_err(|e| Error::Usage(format!("--profile-param {key}: not JSON ({e})")))?;
                // Said twice, a key would be written twice, and a map with a
                // key twice is not canonical CBOR, which `mokuji verify` refuses.
                if profile_params.iter().any(|(k, _)| k == key) {
                    return Err(Error::Usage(format!(
                        "--profile-param {key} is given twice"
                    )));
                }
                profile_params.push((key.to_string(), cbor_of(key, &value)?));
            }
            "--meta" => {
                let (spec, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--meta needs <key>=<value>".into()))?;
                rest = tail;
                let (key, value) = spec
                    .split_once('=')
                    .ok_or_else(|| Error::Usage(format!("'{spec}' is not <key>=<value>")))?;
                if key.is_empty() {
                    return Err(Error::Usage("--meta needs a key".into()));
                }
                if attrs.iter().any(|(k, _)| k == key) {
                    return Err(Error::Usage(format!("--meta {key} is given twice")));
                }
                attrs.push((key.to_string(), value.to_string()));
            }
            "--payload" => {
                let (how, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--payload needs a value".into()))?;
                rest = tail;
                options.payload = match how.split_once(':') {
                    Some(("ints", decimals)) => {
                        let decimals: u8 = decimals.parse().map_err(|_| {
                            Error::Usage(format!("'{decimals}' is not a number of decimals"))
                        })?;
                        if decimals > 18 {
                            return Err(Error::Usage("at most 18 decimals".into()));
                        }
                        PayloadEncoding::Ints {
                            // Counted from the corpus once it is read.
                            values_per_doc: 0,
                            scale_exponent: -(decimals as i8),
                        }
                    }
                    _ if *how == "text" => PayloadEncoding::Opaque,
                    _ => {
                        return Err(Error::Usage(format!(
                            "'{how}' is not a payload encoding; use text or ints:<decimals>"
                        )))
                    }
                };
            }
            "--tokenizer" => {
                let (id, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--tokenizer needs an id".into()))?;
                rest = tail;
                tokenizer = Tokenizer::parse(id).ok_or_else(|| {
                    Error::Usage(format!(
                        "'{id}' is not a registered tokenizer; see TOKENIZERS.md"
                    ))
                })?;
            }
            other => return Err(Error::Usage(format!("unknown option '{other}'"))),
        }
    }
    if profile_id.is_none() && !profile_params.is_empty() {
        return Err(Error::Usage("--profile-param needs a --profile".into()));
    }
    // A key is one term for the whole line, so it has no position within the
    // line for a phrase to use; asked for anyway, the build would record none
    // and fail for want of terms, which reads as a fault in the corpus.
    if options.positions && tokenizer.is_key() {
        return Err(Error::Usage(format!(
            "--positions has nothing to record with the '{}' tokenizer, which makes one key of each line",
            tokenizer.id()
        )));
    }
    // The parameters are written as given, not checked against the registry:
    // the command does not know every profile, and a reader treats one it
    // cannot use as not given (PROFILES.md), which costs the answer, not the
    // file.
    let profile = profile_id.map(|id| mokuji::meta::Profile {
        id,
        params: mokuji::meta::cbor_map(profile_params),
    });
    build::run(
        input.as_ref(),
        output.as_ref(),
        &build::Recipe {
            origins: &origins,
            columns: &attributes,
            attrs: &attrs,
            profile: profile.as_ref(),
            sections: &sections,
            generation,
            order_by,
            license,
            attribution,
        },
        options,
        tokenizer,
    )
}

fn search_command(path: &str, args: &[&str]) -> Result<(), Error> {
    if collection::is_manifest(path.as_ref()) {
        let mut limit = 10;
        let mut countries = None;
        let mut terms = Vec::new();
        let mut rest = args;
        while let Some((arg, tail)) = rest.split_first() {
            rest = tail;
            match *arg {
                "-n" | "--limit" => limit = take_number(arg, &mut rest)? as usize,
                "--countries" => {
                    let (list, tail) = rest
                        .split_first()
                        .ok_or_else(|| Error::Usage("--countries needs a list".into()))?;
                    rest = tail;
                    countries = Some(collection::countries(list)?);
                }
                // What a file's search takes and a collection's cannot do: it
                // intersects, unranked, in collection order. Refused rather
                // than read as a term, which would find nothing.
                "--any" | "--phrase" | "--probe" | "--boost" | "--length-norm" => {
                    return Err(Error::Usage(format!(
                        "{arg} is for a file; search on a manifest takes only -n and --countries"
                    )))
                }
                other if other.starts_with("--") => {
                    return Err(Error::Usage(format!("unknown option '{other}'")))
                }
                term => terms.push(term),
            }
        }
        if terms.is_empty() {
            return Err(Error::NoTerms);
        }
        return collection::search(path.as_ref(), &terms, limit, countries.as_deref());
    }
    let mut limit = 10;
    let mut boost: Option<&str> = None;
    let mut length_norm = 0.75;
    let mut phrase = false;
    let mut combine = search::Combine::All;
    let mut probe: Option<usize> = None;
    let mut terms: Vec<&str> = Vec::new();
    let mut rest = args;
    while let Some((arg, tail)) = rest.split_first() {
        rest = tail;
        match *arg {
            "-n" | "--limit" => limit = take_number(arg, &mut rest)? as usize,
            "--length-norm" => {
                let (value, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--length-norm needs a value".into()))?;
                rest = tail;
                length_norm = value.parse::<f64>().map_err(|_| {
                    Error::Usage(format!("'{value}' is not a number between 0 and 1"))
                })?;
                if !(0.0..=1.0).contains(&length_norm) {
                    return Err(Error::Usage("--length-norm is between 0 and 1".into()));
                }
            }
            "--phrase" => phrase = true,
            "--any" => combine = search::Combine::Any,
            "--probe" => probe = Some(take_number(arg, &mut rest)? as usize),
            "--boost" => {
                let (name, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--boost needs a column name".into()))?;
                rest = tail;
                boost = Some(name);
            }
            "--countries" => {
                return Err(Error::Usage(
                    "--countries needs a manifest, whose segments have regions".into(),
                ))
            }
            other => terms.push(other),
        }
    }
    if probe.is_some() && combine == search::Combine::All {
        return Err(Error::Usage(
            "--probe needs --any: an intersection needs every term".into(),
        ));
    }
    if probe.is_some() && phrase {
        return Err(Error::Usage(
            "--probe cannot be used with --phrase: a phrase needs every term, in order".into(),
        ));
    }
    search::run(
        path.as_ref(),
        &terms,
        &search::Query {
            limit,
            boost,
            length_norm,
            phrase,
            combine,
            probe,
        },
    )
}

fn prefix_command(path: &str, needle: &str, flags: &[&str]) -> Result<(), Error> {
    let mut limit = 20;
    let mut resident = false;
    let mut rest = flags;
    while let Some((flag, tail)) = rest.split_first() {
        rest = tail;
        match *flag {
            "--resident" => resident = true,
            "-n" | "--limit" => limit = take_number(flag, &mut rest)? as usize,
            other => return Err(Error::Usage(format!("unknown option '{other}'"))),
        }
    }
    prefix::run(path.as_ref(), needle, limit, resident)
}

fn complete_command(path: &str, typed: &str, flags: &[&str]) -> Result<(), Error> {
    let mut limit = 10;
    let mut countries = None;
    let mut rest = flags;
    while let Some((flag, tail)) = rest.split_first() {
        rest = tail;
        match *flag {
            "-n" | "--limit" => limit = take_number(flag, &mut rest)? as usize,
            "--countries" => {
                let (list, tail) = rest
                    .split_first()
                    .ok_or_else(|| Error::Usage("--countries needs a list".into()))?;
                rest = tail;
                countries = Some(*list);
            }
            other => return Err(Error::Usage(format!("unknown option '{other}'"))),
        }
    }
    if collection::is_manifest(path.as_ref()) {
        let countries = countries.map(collection::countries).transpose()?;
        return collection::complete(path.as_ref(), typed, limit, countries.as_deref());
    }
    if countries.is_some() {
        return Err(Error::Usage(
            "--countries needs a manifest, whose segments have regions".into(),
        ));
    }
    complete::run(path.as_ref(), typed, limit)
}

fn verify_command(path: &str, flags: &[&str]) -> Result<(), Error> {
    if collection::is_manifest(path.as_ref()) {
        if !flags.is_empty() {
            return Err(Error::Usage(
                "verify takes no options for a manifest".into(),
            ));
        }
        return collection::verify(path.as_ref());
    }
    let source = match flags {
        [] => None,
        ["--source", source] => Some(*source),
        _ => return Err(Error::Usage("verify takes at most --source <path>".into())),
    };
    verify::run(path.as_ref(), source.map(AsRef::as_ref))
}

fn doc_ids(docs: &[&str]) -> Result<Vec<u64>, Error> {
    docs.iter()
        .map(|d| {
            d.parse::<u64>()
                .map_err(|_| Error::Usage(format!("'{d}' is not a document ID")))
        })
        .collect()
}

fn take_number(flag: &str, rest: &mut &[&str]) -> Result<u64, Error> {
    let (value, tail) = rest
        .split_first()
        .ok_or_else(|| Error::Usage(format!("{flag} needs a value")))?;
    *rest = tail;
    value
        .parse()
        .map_err(|_| Error::Usage(format!("{flag} needs a number, not '{value}'")))
}
