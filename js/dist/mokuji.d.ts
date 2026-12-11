import { type Manifest } from "./manifest.js";
import { type Normalize } from "./tokenizers.js";
export declare const SECTION_META: 1;
export declare const SECTION_DIGEST: 2;
export declare const SECTION_TERM_INDEX: 16;
export declare const SECTION_TERM_BLOCKS: 17;
export declare const SECTION_TERM_BLOCK_OFFSETS: 18;
export declare const SECTION_COMPLETIONS: 19;
export declare const SECTION_POSTINGS: 32;
export declare const SECTION_PAYLOAD: 48;
export declare const SECTION_PAYLOAD_OFFSETS: 49;
export declare const SECTION_DOC_LENGTHS: 50;
export declare const SECTION_DOC_ATTRIBUTES: 51;
export declare const SECTION_PAYLOAD_OFFSET_INDEX: 52;
export declare const SECTION_PAYLOAD_OFFSET_CHUNKS: 53;
export declare const SECTION_POSITIONS: 96;
/**
 * Where a file's bytes come from: anything that returns a range of them.
 *
 * A URL string makes the reader fetch ranges itself. A `Blob` (a `File` from a
 * page, `openAsBlob(path)` in Node) is read a slice at a time, so a file on
 * disk is searched without being loaded and without a network. An object lets
 * the caller decide — an R2 binding and an edge cache in a worker — while the
 * reader counts what was asked for either way.
 */
export interface Source {
    read(offset: number, length: number): Promise<Uint8Array> | Uint8Array;
    /** The file's length in bytes, if the source knows it: offsets are then
     * checked against it, and the opening read is sized to the file. Read
     * before the opening read and again after it, so a source that learns the
     * length from its first answer may say it then. Without it, a short
     * opening read is refused, since nothing says the file ends there. */
    size?: number;
}
/** How to open a file. */
export interface OpenOptions {
    /** Hold the whole term dictionary, compressed, and decompress one block per
     * lookup instead of fetching it: one more read when opening, or none where
     * the opening read already reached it; the dictionary's stored size in
     * memory; and no read for a term lookup after (SPEC.md §4.2). */
    residentDictionary?: boolean;
    /** In a file whose payload offsets are in chunks (SPEC.md §5.5.1a), read
     * every chunk when opening, in one read, and hold them: a query then costs
     * what it would with resident offsets. Nothing to do in a file whose
     * offsets are resident. */
    residentPayloadOffsets?: boolean;
    /** What fetches a URL in place of the global `fetch`: to add headers or
     * credentials, or to stand in for a server in a test. */
    fetch?: typeof fetch;
    /** The file's length as the caller expects it, such as a manifest's
     * `length`, for a source that cannot say it before the first read, as a URL
     * cannot; one shorter than a header is ignored. The opening read is sized
     * to it, as to a known length. Nothing else trusts it: offsets are checked
     * against what the source says, and a read that comes back short of it is
     * refused unless the source says the file is that long. */
    expectedLength?: number;
}
/** What a query cost, so a page can show it rather than claim it. */
export interface Stats {
    requests: number;
    bytes: number;
}
/** One range request, as reported to `onRequest`. */
export interface RequestInfo {
    offset: number;
    length: number;
}
/** A value the metadata section can hold (SPEC.md §6). */
export type CborValue = number | string | boolean | null | Uint8Array | CborValue[] | {
    [key: string]: CborValue;
};
/** One dictionary entry (SPEC.md §5.3.4). */
export interface TermEntry {
    term: Uint8Array;
    termId: number;
    docFreq: number;
    postingsOffset: number;
    /** Bytes of the postings section the term's run occupies: zero when the
     * entry states its postings itself, implied or inline. */
    postingsLength: number;
    /** The postings, when the entry carries them inline. */
    inline?: Postings;
    positionsOffset?: number;
    positionsLength?: number;
}
/** One term's postings: ascending document IDs and their frequencies. */
export interface Postings {
    docs: number[];
    freqs: number[];
}
/** One artifact an index was derived from, as its metadata records it (SPEC.md §6). */
/** The writer a file records, and the parameters it was built with
 * (SPEC.md §6). */
export interface Generator {
    name: string | null;
    version: string | null;
    /** Every build parameter, by name. A pipeline may record its own here,
     * beside the writer's, and check them when it opens the file. */
    params: Record<string, CborValue>;
}
/** Which conventions a file's terms and payload follow (SPEC.md §6,
 * PROFILES.md): what lets a reader written by someone else answer the
 * question the file was built for. It adds meaning, and changes nothing about
 * how the file is read. */
export interface Profile {
    /** Identifier from the profile registry. */
    id: string;
    /** The profile's parameters. */
    params: {
        [key: string]: CborValue;
    };
}
export interface Provenance {
    /** `<algorithm>:<lowercase hex>`. */
    contentHash: string;
    /** Where it can be obtained. */
    uri: string | null;
    /** When the builder obtained it, RFC 3339. */
    retrieved: string | null;
    /** When its publisher last changed it, RFC 3339 — how current the data is. */
    modified: string | null;
    /**
     * When the source is a Mokuji file this one names the documents of, the
     * file it was built against (SPEC.md §6.1): its digest, `sha2-256:<hex>`,
     * and its length in bytes. Null for any other source.
     */
    bound: {
        digest: string;
        length: number;
    } | null;
}
/** One named column of per-document numbers (SPEC.md §5.8). */
export interface Column {
    name: string;
    scaleExponent: number;
    values: number[];
}
/** How `search` combines and ranks the terms of a query. */
export interface SearchOptions {
    /** How many results to return with their payload; ten without it. Zero is
     * asked for nothing, and `search` then reads nothing and matches nothing;
     * a negative limit is refused with a RangeError. `rank` does not use it. */
    limit?: number;
    /** The union of the terms rather than their intersection: what an n-gram
     * query wants, since a misspelling shares every gram but two. */
    any?: boolean;
    /** Fetch postings for only this many of the terms, the rarest, which the
     * dictionary says without reading any postings. Only with `any`, unless it
     * is at least the number of terms: an intersection needs every term, and
     * one that read only some would return documents lacking the rest, so
     * fewer is refused with a `MokujiError`. */
    probe?: number;
    /** BM25's `b`, from 0 to 1. Zero for a corpus whose long documents are its
     * good ones. */
    lengthNorm?: number;
    /** An attribute column added to each score as `ln(1 + value)`, a static
     * prior. A file without document lengths has no scores to add it to, so a
     * boost there is refused rather than ignored. */
    boost?: string;
    /** Keep only the documents this accepts, by document ID, before they are
     * ranked and before any payload is read, so that discarding a document costs
     * no payload. `matched` then counts what it kept. */
    filter?: (doc: number) => boolean;
    /** Require the terms at consecutive positions, in the order they were
     * typed; the file must carry positions. Tested after `filter`, at one read
     * per term whose postings were read. */
    phrase?: boolean;
}
/** Every document a set of terms matches, best first, and what finding them
 * read: the half of a search before any payload. */
export interface Ranking {
    /** Best first; null scores when the file carries no document lengths, in
     * document order. */
    ranked: {
        doc: number;
        score: number | null;
    }[];
    /** The terms whose postings were read, with how many documents each names. */
    probed: {
        term: string;
        docFreq: number;
    }[];
    /** Terms present but not read, because `probe` left them out. */
    skipped: number;
}
/** How payload comes with results: as text, as `payloadSpan` gives it, or as
 * the bytes stored, as `payloadBytes` gives them, at the same reads. Bytes are
 * refused for a file whose payload is integers. */
export type PayloadAs = "text" | "bytes";
/** The payload `PayloadAs` gives: a string for text, bytes for bytes. */
export type PayloadOf<P extends PayloadAs> = P extends "bytes" ? Uint8Array : string;
/** How payload comes with results; text unless asked. */
export interface PayloadOptions<P extends PayloadAs = PayloadAs> {
    payloadAs?: P;
}
/** @internal Refuses a limit, a need or a probe that is not zero or more (a
 * negative one, or NaN) before anything is read. A limit of zero is asked for
 * nothing, and every query that takes one answers it with nothing, at no
 * read. */
export declare function checkLimit(limit: number, what?: string): void;
/** @internal Refuses what is neither, before anything is read. */
export declare function payloadAsOf(options: PayloadOptions | undefined): PayloadAs;
/** What `search` found, and what deciding it took. */
export interface SearchResult<T = string> {
    /** The terms the query became. */
    terms: string[];
    /** The terms whose postings were read, with how many documents each names. */
    probed: {
        term: string;
        docFreq: number;
    }[];
    /** Terms present but not read, because `probe` left them out. */
    skipped: number;
    /** Every document matched, best first. */
    matched: number;
    results: {
        doc: number;
        score: number | null;
        payload: T;
    }[];
}
/** The completions section (SPEC.md §5.3.5), keyed by prefix bytes. */
export interface Completions {
    minTerms: number;
    maxSpan: number;
    docsPerEntry: number;
    entries: Map<string, number[]>;
}
interface Section {
    codec: number;
    offset: number;
    length: number;
}
/** One CBOR item, decoded as the metadata section is (the types `CborValue`
 * names), with nothing after it: bytes left over are refused, as the Rust and
 * Python decoders refuse them. */
export declare function decodeCbor(bytes: Uint8Array): CborValue;
/** One open Mokuji file: its resident set held, everything else read on demand. */
export declare class MokujiIndex {
    /** Everything a query costs, so the page can show it rather than claim it. */
    stats: Stats;
    /** Whether neighbouring blocks are read in one request (SPEC.md §4 allows
     * it: the count can only fall). On by default; the conformance suite turns
     * it off to check the count the cases state, block by block. */
    coalesce: boolean;
    /** Called with every range request, so a page can show the requests
     * themselves rather than a count of them. */
    onRequest: ((request: RequestInfo) => void) | null;
    /** The file's length, once the source has said it: a `Blob` and a source
     * with a `size` do from the start, a URL in its first answer, by a
     * Content-Range total or a whole body; undefined where it never does. */
    fileLength: number | undefined;
    /** What fetches a URL; the global `fetch` unless `open` was given one. */
    private readonly fetchUrl;
    /** The whole term blocks section and where it starts, when it is held
     * rather than fetched (`residentDictionary`). */
    private heldTermBlocks;
    flags: number;
    numDocs: number;
    sumDoclen: number;
    sections: Map<number, Section>;
    /** The metadata section, decoded (SPEC.md §6). */
    meta: CborValue;
    /** Which state of the index this is: a new index is a new generation. */
    generation: number;
    /** The profile the file follows, or null when it names none. */
    profile: Profile | null;
    /** The application-defined additions (`attrs`), or null when there are none. */
    attrs: {
        [key: string]: CborValue;
    } | null;
    tokenizerId: string;
    /** The tokenizer's parameters, empty when the file records none. */
    tokenizerParams: {
        [key: string]: CborValue;
    };
    /** The index's license, as an SPDX expression, if it states one. */
    license: string | null;
    /** The credit its results carry, if it states one. */
    attribution: string | null;
    /** What it was derived from, and when (SPEC.md §6). */
    sources: Provenance[];
    /**
     * The file's digest (SPEC.md §5.9), `sha2-256:<lowercase hex>`, or null for
     * a file written before files had one, or with an algorithm this reader
     * does not know.
     */
    digest: string | null;
    /** What wrote it, and how. */
    generator: Generator;
    /** What a query goes through before it is looked up. */
    normalize: Normalize;
    docLengths: number[] | null;
    columns: Map<string, Column>;
    completions: Completions | null;
    termIndex: Uint8Array;
    termBlockOffsets: Uint8Array;
    /** The payload offsets section, or in a file that holds them in chunks, the
     * chunk index (SPEC.md §5.5.1a); the two begin alike. */
    payloadOffsets: Uint8Array | undefined;
    /** The chunks of payload offsets, in a file that holds them so; null where
     * they are resident. */
    private offsetChunks;
    blockCount: number;
    boundaries: Uint8Array[];
    /** A URL, or what the bytes are read from; a `Blob` is read as a `Source`. */
    readonly source: string | Source;
    /**
     * @param source a URL, a `Blob`, or a `Source` returning bytes — which is
     * what lets the same reader be tested against a file on disk.
     */
    constructor(source: string | Source | Blob, options?: OpenOptions);
    resetStats(): void;
    /**
     * `length` bytes at `offset`. A range that runs past the end of the file is
     * refused (SPEC.md §8) rather than answered with what there is, unless
     * `upTo` says fewer is fine — as it is for the opening read, which asks for
     * more than a small file holds.
     */
    read(offset: number, length: number, upTo?: boolean): Promise<Uint8Array>;
    private fetchRange;
    unit(bytes: Uint8Array, codec: number): Promise<Uint8Array>;
    private section;
    static open(source: string | Source | Blob, options?: OpenOptions): Promise<MokujiIndex>;
    /** Where block `i` of section `id` is, from that section's offsets, which
     * are checked to lie within it before they are used (SPEC.md §8). */
    private offsetPair;
    /** Refuses a run that does not lie within its own section, though it lie
     * within the file (SPEC.md §8): bytes outside it are some other section's. */
    private checkRun;
    /** Blocks of one section by ordinal, a request for each run of neighbours.
     *
     * Blocks are laid end to end, so ordinals that follow one another are one
     * contiguous range of the file, and reading them as one costs a single round
     * trip where reading them apart costs one each. The runs are independent of
     * each other and fetched at once. Returns each block as stored, before its
     * codec is undone.
     */
    private blockRuns;
    /** Several dictionary blocks, decoded, a request for each run of neighbours. */
    termBlocks(ordinals: Iterable<number>): Promise<Map<number, TermEntry[]>>;
    termBlock(ordinal: number): Promise<TermEntry[]>;
    /** A block of the held dictionary, which `offsetPair` has already checked
     * lies within the section. */
    private heldBlock;
    private decodeTermBlock;
    /**
     * Whether this file may be read together with `source`, as the file it was
     * built against (SPEC.md §6.1): whether one of its source entries states
     * `source`'s digest, and its length where `source.fileLength` is known. A
     * file bound to nothing is bound to no file, and no file is bound to one
     * without a digest.
     *
     * Both are held once the files are open, so this costs no read. A source
     * entry that is not a map, or whose digest is malformed, makes this throw
     * rather than answer, as the Rust reader does (SPEC.md §6.1).
     */
    boundTo(source: MokujiIndex): boolean;
    /** One named column of per-document numbers, or undefined.
     *
     * Resident, so this costs no read: the point of the section is that a scorer
     * can weigh many documents before deciding which payloads are worth fetching.
     */
    column(name: string): Column | undefined;
    /** Where a term occurs in each document its postings name.
     *
     * One read, and only for a caller that asks. The run is decoded from the
     * front and the frequencies say how many values belong to each document, so
     * the postings have to be in hand first.
     */
    positions(entry: TermEntry, postings: Postings): Promise<number[][]>;
    /** The dictionary block a term would be in, from the resident index alone. */
    blockFor(term: Uint8Array): number;
    /** One term, exactly, or null.
     *
     * A prefix scan would answer this, and would cost more: `xn76ur` is a prefix
     * of every cell inside it, so completing it fetches postings for all of them
     * when the caller wanted one. Exactly one block is read, always.
     */
    exact(termText: string): Promise<TermEntry | null>;
    /** Several terms at once, each exactly, in one read per dictionary block.
     *
     * Cells one geohash precision apart are neighbours in the dictionary, so the
     * lookups a point needs usually land in the same block. Asking for them
     * together is the difference between reading it once and reading it twice.
     */
    exactMany(termTexts: string[]): Promise<(TermEntry | null)[]>;
    /** Terms beginning with `prefix`, at most `limit` of them; `Infinity` is
     * every one. A limit of zero is asked for nothing, and reads nothing. */
    prefix(prefixText: string, limit?: number): Promise<TermEntry[]>;
    /** Terms beginning with each of several prefixes, every one of them.
     *
     * Which blocks each prefix spans is answerable from the resident index, so
     * all of them are known before any is read, and they are fetched together:
     * a request for each run of neighbouring blocks, however many prefixes fall
     * in it. This is what a query over an area needs — the cells covering it
     * are many short prefixes, mostly in blocks next to one another — and what
     * `prefix`, which walks one prefix a block at a time, would make a request
     * per block per prefix.
     */
    prefixMany(prefixTexts: string[]): Promise<TermEntry[][]>;
    /** Terms from `low` to `high`, both inclusive, at most `limit` of them;
     * `Infinity`, without it, is every one. A limit of zero is asked for
     * nothing, and reads nothing; a negative one is refused with a RangeError.
     *
     * The same walk as `prefix`, with a different test for where it stops: the
     * dictionary is sorted, so a range of keys is a run of neighbouring entries,
     * and whether the run continues past a block is answerable from the resident
     * index alone.
     */
    range(lowText: string, highText: string, limit?: number): Promise<TermEntry[]>;
    implied(entry: TermEntry): Postings;
    /** Postings for a contiguous range of entries, in one request — or none. */
    postingsSpan(entries: TermEntry[]): Promise<Postings[]>;
    /** Where a payload block lies. In a file with chunked offsets, its chunk has
     * to be held already (`holdChunks`). */
    private payloadBounds;
    /** Reads the chunks of payload offsets that place these blocks and are not
     * held yet, and holds them for as long as the index lives (SPEC.md
     * §5.5.1a). Nothing to do in a file whose offsets are resident. */
    private holdChunks;
    /** Every payload block `docs` fall in, read and decompressed, by ordinal. */
    private payloadBlocks;
    /** Payload for documents as the bytes stored, for a file whose payload is
     * opaque (SPEC.md §5.5.2): what `payloadSpan` would decode as text, which
     * binary payload is not. Empty when the file has no payload; refused when
     * its payload is integers. */
    payloadBytes(docs: number[]): Promise<Uint8Array[]>;
    /** An application-defined section (SPEC.md §5.2), as `addSection` wrote
     * it: its bytes, decompressed if its codec says so, in one read, which
     * `stats` counts, and no read for an empty section; null when the file
     * has none by that identifier. What the bytes mean is the application's,
     * or a profile's, to say. Refused for an identifier below 0x8000, which
     * this specification reserves. */
    applicationSection(id: number): Promise<Uint8Array | null>;
    /** @internal Payload for documents, as `as` asks. */
    payloadsAs<P extends PayloadAs>(docs: number[], as: P): Promise<PayloadOf<P>[]>;
    /** Payload for documents, as text: opaque bytes decoded, or integers written
     * out against the scale the file declares. */
    payloadSpan(docs: number[]): Promise<string[]>;
    /** Documents ranked by BM25 over the terms the query becomes.
     *
     * The same ranking as `mokuji search`: Robertson–Spärck Jones idf, `k1` of
     * 1.2, `b` from `lengthNorm`, a union scored over the terms a document
     * actually has, and ties broken by document ID. Without document lengths the
     * order is by document ID and the scores are null.
     *
     * One request per run of dictionary blocks the terms fall in, then one per
     * term whose postings are stored as a run, then the payload of the first
     * `limit`, as text unless `payloadAs` asks for bytes.
     */
    search<P extends PayloadAs = "text">(query: string, options?: SearchOptions & PayloadOptions<P>): Promise<SearchResult<PayloadOf<P>>>;
    /** Every document `terms` match, best first, without reading any payload:
     * the half of `search` before it, for a caller that decides what to show
     * by something of its own. `terms` are already split by the file's
     * tokenizer; `limit` is not used. */
    rank(terms: string[], options?: SearchOptions): Promise<Ranking>;
    /** What a search is refused for before anything is read, in the order the
     * other readers check it: a column the file lacks, a phrase in a file
     * without positions, a boost in a file without document lengths, which has
     * no score to add it to, and a probe that would leave an intersection short
     * of a term. Returns the column to boost by. */
    private refuse;
    /** The documents in which the terms read occur at consecutive positions, in
     * the order they were typed: some position `p` at which each term, typed at
     * `at` in the query, occurs at `p + at`. A document lacking one of them —
     * possible in a union — is not a phrase. One read per term, a term asked
     * twice read once. */
    private phrased;
    /** The first `limit` documents for what has been typed.
     *
     * From the completions section when the prefix has an entry that reaches
     * the limit — or lists fewer than it may, so lists them all — which costs no
     * request before the payload. Otherwise every term the prefix matches, whose
     * runs are united and returned in document order. The payload is text
     * unless `payloadAs` asks for bytes. A limit of zero is asked for nothing,
     * and reads nothing; a negative one is refused with a RangeError.
     */
    complete<P extends PayloadAs = "text">(typed: string, limit?: number, options?: PayloadOptions<P>): Promise<Completion<PayloadOf<P>>>;
    /** `complete` for a prefix already normalized, without the payload. */
    completeDocs(normalized: string, limit: number): Promise<{
        docs: number[];
        fromTable: boolean;
    }>;
    /** Complete a prefix, returning every matching document with its payload.
     *
     * The query goes through the index's own tokenizer first. Without that, an
     * index built from `一丁目` is unreachable by anyone typing `一丁目`. The
     * payload is text unless `payloadAs` asks for bytes.
     *
     * `limit` counts terms, not documents: a term that names several documents
     * returns all of them, so there can be more results than `limit`. A limit
     * of zero is asked for nothing, and reads nothing; a negative one is
     * refused with a RangeError.
     */
    lookup<P extends PayloadAs = "text">(prefixText: string, limit?: number, options?: PayloadOptions<P>): Promise<{
        normalized: string;
        results: {
            term: string;
            doc: number;
            payload: PayloadOf<P>;
        }[];
    }>;
}
/** What `MokujiIndex.complete` found, and how. */
export interface Completion<T = string> {
    normalized: string;
    /** Whether the completions section answered, at no read before the payload. */
    fromTable: boolean;
    docs: number[];
    payloads: T[];
    requestsBeforePayload: number;
}
/** One document of a collection: its segment, and its ID there. */
export interface Hit {
    segment: number;
    doc: number;
}
/** What a collection's search found: in collection order, unranked. */
export interface CollectionSearch<T = string> {
    /** The terms the query became. */
    terms: string[];
    /** Every live document holding all of them. */
    matched: number;
    /** The first `limit`, segment by segment, each in document order. */
    hits: Hit[];
    payloads: T[];
}
/** What a collection's completion found, and how. */
export interface CollectionCompletion<T = string> {
    normalized: string;
    hits: Hit[];
    consulted: {
        segment: number;
        fromTable: boolean;
    }[];
    payloads: T[];
    requestsBeforePayload: number;
}
/**
 * A collection: segments in a manifest's order, less their deletes
 * (MANIFEST.md). Every segment is an ordinary Mokuji file, opened on its own.
 */
export declare class MokujiCollection {
    /** The manifest the collection was made from; null for one of files. */
    readonly manifest: Manifest | null;
    readonly segments: MokujiIndex[];
    readonly deletes: Set<number>[];
    /** How many segments the manifest lists, before a region left some out. */
    manifestSegments: number;
    /** Use `open`, or `of` for files already open. */
    private constructor();
    /**
     * Files already open, as a collection in the order given: with a manifest,
     * the one that lists them, in the same order, whose deletes then apply;
     * without one, a collection of whole files — one file asked as a
     * collection is asked, say. Checks each file against what the manifest
     * says of it, and that all were tokenized alike, as `open` does, and reads
     * nothing; the manifest itself is taken as given, as `parseManifest` or
     * `checkManifest` left it, since one restricted by `within` may list none.
     */
    static of(segments: MokujiIndex[], manifest?: Manifest | null): MokujiCollection;
    /**
     * Opens the manifest at `url` and every segment it names, at once: they are
     * independent, so opening them costs one round trip however many there are.
     * `sourceFor(url)` may supply a byte source instead of fetching, and
     * `fetch` what fetches the manifest and the segments in place of the global
     * one. The manifest is checked as `parseManifest` checks it. Each of
     * `countries` is two ASCII letters, taken in either case; anything else is
     * refused with a RangeError before anything is read, where it would
     * otherwise match no region and leave out every segment that states one.
     */
    static open(url: string | Manifest, sourceFor?: (url: string) => string | Source | Blob, { countries, fetch: fetchUrl }?: {
        countries?: string[] | null;
        fetch?: typeof fetch;
    }): Promise<MokujiCollection>;
    resetStats(): void;
    /** Requests and bytes, summed; and the most requests any one segment made. */
    get stats(): Stats & {
        roundTrips: number;
    };
    /** What a query goes through, the same in every segment. A collection with
     * no segment, which a region can leave, has no tokenizer, and takes the
     * text as typed; it answers every query with nothing. */
    normalize(typed: string): string;
    /** One segment's first `need` live documents: the entry, then all it
     * lists, then as many again as the segment has deletes (MANIFEST.md §3.2). */
    liveIn(at: number, normalized: string, need: number): Promise<{
        live: number[];
        fromTable: boolean;
    }>;
    /** The first `limit` live documents, in collection order, with their
     * payload as text unless `payloadAs` asks for bytes. A limit of zero is
     * asked for nothing, and reads nothing; a negative one is refused with a
     * RangeError. */
    complete<P extends PayloadAs = "text">(typed: string, limit?: number, options?: PayloadOptions<P>): Promise<CollectionCompletion<PayloadOf<P>>>;
    /** Every segment's own first `limit`, asked at once, for a caller that
     * ranks across segments by a score of its own (MANIFEST.md §3.3). The
     * payload is text unless `payloadAs` asks for bytes. A limit of zero is
     * asked for nothing: no segment is consulted, and nothing is read. A
     * negative one is refused with a RangeError. */
    candidates<P extends PayloadAs = "text">(typed: string, limit?: number, options?: PayloadOptions<P>): Promise<CollectionCompletion<PayloadOf<P>>>;
    /**
     * The live documents holding every term the query becomes, in collection
     * order, and the payload of the first `limit`. Unranked: scores are not
     * comparable across segments (MANIFEST.md §3.3), so order is the
     * collection's. Each segment is asked on its own, at what a search of it
     * alone costs, and the segments at once. The payload is text unless
     * `payloadAs` asks for bytes. A limit of zero is asked for nothing: nothing
     * is read, and `matched` is zero too. A negative one is refused with a
     * RangeError.
     */
    search<P extends PayloadAs = "text">(query: string, limit?: number, options?: PayloadOptions<P>): Promise<CollectionSearch<PayloadOf<P>>>;
    /** Refuses a segment the collection does not have, rather than reading
     * past its list or answering nothing for it. */
    private segmentAt;
    /** Payload for hits, one span per segment, in the hits' order: text unless
     * `payloadAs` asks for bytes. A hit is read as given, deleted or not:
     * `search` and `complete` leave deleted documents out, and a hit kept from a
     * collection opened on an earlier manifest is the caller's to drop. */
    payloads<P extends PayloadAs = "text">(hits: Hit[], options?: PayloadOptions<P>): Promise<PayloadOf<P>[]>;
    /** Each segment's credit, once each, for a page that shows results. */
    get attributions(): string[];
}
export {};
