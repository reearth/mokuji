package mokuji

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
)

// ErrNegativeLimit is a query asked for fewer than none: a limit, a need or a
// probe below zero. A limit of zero is asked for nothing, and every query
// that takes one answers it with nothing, at no read, except Range, whose
// limit of zero is every term.
var ErrNegativeLimit = errors.New("mokuji: a limit is zero or more")

// ErrProbeIntersection is a search that probes fewer terms than it has,
// without Any. An intersection needs every term, and one that read only some
// would return documents lacking the rest.
var ErrProbeIntersection = errors.New("mokuji: a probe leaving out terms needs Any: an intersection needs every term")

// checkLimit refuses a negative limit before anything is read.
func checkLimit(limit int) error {
	if limit < 0 {
		return fmt.Errorf("%w, not %d", ErrNegativeLimit, limit)
	}
	return nil
}

// LookupResult is one document a looked-up term names.
type LookupResult struct {
	Term    string
	Doc     int
	Payload string
	// The payload as the bytes stored, in place of Payload, when AsBytes was
	// asked; nil otherwise.
	PayloadBytes []byte
}

// Lookup is what Index.Lookup found: the query as normalized, and every
// match.
type Lookup struct {
	Normalized string
	Results    []LookupResult
}

// Completion is what Index.Complete found, and how.
type Completion struct {
	Normalized string
	// Whether the completions section answered, at no read before the
	// payload.
	FromTable bool
	Docs      []int
	Payloads  []string
	// The payloads as the bytes stored, in place of Payloads, when AsBytes
	// was asked; nil otherwise.
	PayloadBytes [][]byte
	// The requests this completion made before it read the payload.
	RequestsBeforePayload int
}

// Probed is a term whose postings Search read, with how many documents it
// names.
type Probed struct {
	Term    string
	DocFreq uint64
}

// Ranked is one document Search returned.
type Ranked struct {
	Doc int
	// The BM25 score, when SearchResult.Scored.
	Score   float64
	Payload string
	// The payload as the bytes stored, in place of Payload, when AsBytes was
	// asked; nil otherwise.
	PayloadBytes []byte
}

// SearchResult is what Search found, and what deciding it took.
type SearchResult struct {
	// The terms the query became.
	Terms []string
	// The terms whose postings were read.
	Probed []Probed
	// Terms present but not read, because the probe left them out.
	Skipped int
	// How many documents matched.
	Matched int
	// Whether the results carry scores. An index without document lengths
	// cannot be ranked, and its results come in document order.
	Scored bool
	// The first `limit` matches, best first.
	Results []Ranked
}

type searchOptions struct {
	limit      int
	any        bool
	probe      int
	probed     bool
	lengthNorm float64
	boost      string
	filter     func(doc int) bool
	phrase     bool
	bytes      bool
}

// SearchOption changes how Search matches and ranks, or how its payload
// comes back.
type SearchOption interface{ searchOption(*searchOptions) }

type searchOptionFunc func(*searchOptions)

func (f searchOptionFunc) searchOption(o *searchOptions) { f(o) }

// PayloadOption changes how payload comes back with the results of
// Index.Complete, Index.Lookup, LookupPrefix, and a Collection's Complete,
// Candidates and Search.
type PayloadOption interface{ payloadOption(*payloadOptions) }

type payloadOptions struct{ bytes bool }

func payloadDefaults(options []PayloadOption) payloadOptions {
	var o payloadOptions
	for _, option := range options {
		option.payloadOption(&o)
	}
	return o
}

// AsBytesOption is what AsBytes returns: a SearchOption and a PayloadOption
// both, so that one option asks every query for bytes.
type AsBytesOption struct{}

// AsBytes asks for payload as the bytes stored, in each result's
// PayloadBytes, rather than decoded as text in Payload, for a file whose
// payload is binary. It reads what text would, the same blocks in the same
// requests, where a query and then Index.PayloadBytes would read them twice.
// As Index.PayloadBytes is, it is refused for a file whose payload is
// integers.
func AsBytes() AsBytesOption { return AsBytesOption{} }

func (AsBytesOption) searchOption(o *searchOptions)   { o.bytes = true }
func (AsBytesOption) payloadOption(o *payloadOptions) { o.bytes = true }

// Limit returns at most n results; ten without it. Zero is asked for
// nothing, and Search then reads nothing and matches nothing; a negative n is
// refused with ErrNegativeLimit. Rank does not use it.
func Limit(n int) SearchOption { return searchOptionFunc(func(o *searchOptions) { o.limit = n }) }

// Any takes the union of the terms rather than their intersection: what an
// n-gram query wants, since a misspelling shares every gram but two.
func Any() SearchOption { return searchOptionFunc(func(o *searchOptions) { o.any = true }) }

// Probe fetches postings for only n of the terms, n zero or more: the
// rarest, which the dictionary says without reading any postings. Only with
// Any, unless n is at least the number of terms: an intersection needs every
// term, so fewer is refused with ErrProbeIntersection.
//
// A negative n is refused with ErrNegativeLimit.
func Probe(n int) SearchOption {
	return searchOptionFunc(func(o *searchOptions) { o.probe, o.probed = n, true })
}

// LengthNorm sets BM25's b, how much a long document is discounted; 0.75
// without it.
func LengthNorm(b float64) SearchOption {
	return searchOptionFunc(func(o *searchOptions) { o.lengthNorm = b })
}

// Boost names an attribute column added to each score as ln(1 + value), a
// static prior. A file without document lengths has no scores to add it to,
// so a boost there is refused rather than ignored.
func Boost(column string) SearchOption {
	return searchOptionFunc(func(o *searchOptions) { o.boost = column })
}

// Filter keeps only the documents keep accepts, before they are ranked and
// before any payload is read. Matched then counts what it kept.
//
// What a caller would otherwise do by asking for more results and discarding
// some, which costs the payload of every one discarded. A filter costs no
// request: it sees document IDs, so it can ask anything the caller holds
// resident about a document — an ID range, when the corpus was numbered by
// kind, or an attribute column.
func Filter(keep func(doc int) bool) SearchOption {
	return searchOptionFunc(func(o *searchOptions) { o.filter = keep })
}

// Phrase requires the terms at consecutive positions, in the order they were
// typed; the file must carry positions.
//
// Tested after Filter, and only on the terms whose postings were read: with
// Probe, the terms left out are not required, but the ones read keep their
// places in the query. A document lacking a term read fails, with Any too.
// Each term's positions are read whole, one request per term, once any
// document survives the match and the filter; when none does, nothing is.
func Phrase() SearchOption { return searchOptionFunc(func(o *searchOptions) { o.phrase = true }) }

func searchDefaults(options []SearchOption) searchOptions {
	o := searchOptions{limit: 10, probe: -1, lengthNorm: 0.75}
	for _, option := range options {
		option.searchOption(&o)
	}
	return o
}

// RankedDoc is one document Rank matched, with its score when
// Ranking.Scored.
type RankedDoc struct {
	Doc   int
	Score float64
}

// Ranking is every document a set of terms matches, best first, and what
// finding them read: the half of a search before any payload.
type Ranking struct {
	Ranked []RankedDoc
	// The terms whose postings were read.
	Probed []Probed
	// Terms present but not read, because the probe left them out.
	Skipped int
	// Whether the documents carry scores. An index without document lengths
	// cannot be ranked, and its documents come in document order.
	Scored bool
}

// Search ranks documents by BM25 over the terms the query becomes.
//
// The same ranking as `mokuji search` and the other readers:
// Robertson–Spärck Jones idf, k1 of 1.2, b from LengthNorm, a union scored
// over the terms a document actually has, and ties broken by document ID.
// The scores agree with theirs to about 1e-12, not to the last bit, since
// logarithms differ in the last place between platforms.
//
// One request per run of dictionary blocks the terms fall in, then one per
// term whose postings are stored as a run, then the payload of the first
// `limit`.
func (ix *Index) Search(ctx context.Context, query string, options ...SearchOption) (*SearchResult, error) {
	o := searchDefaults(options)
	if err := checkLimit(o.limit); err != nil {
		return nil, err
	}
	terms := ix.Split(query)
	if o.limit == 0 {
		// Asked for nothing: what the options refuse is refused all the
		// same, and otherwise nothing is read.
		if _, err := ix.refuse(terms, o); err != nil {
			return nil, err
		}
		return &SearchResult{Terms: terms, Probed: []Probed{}, Results: []Ranked{}}, nil
	}
	ranking, err := ix.rank(ctx, terms, o)
	if err != nil {
		return nil, err
	}
	result := &SearchResult{
		Terms:   terms,
		Probed:  ranking.Probed,
		Skipped: ranking.Skipped,
		Matched: len(ranking.Ranked),
		Scored:  ranking.Scored,
		Results: []Ranked{},
	}
	shown := ranking.Ranked[:min(o.limit, len(ranking.Ranked))]
	wanted := make([]int, len(shown))
	for i, r := range shown {
		wanted[i] = r.Doc
	}
	slices.Sort(wanted)
	texts, bytes, err := ix.payloadsAs(ctx, wanted, o.bytes)
	if err != nil {
		return nil, err
	}
	at := make(map[int]int, len(wanted))
	for i, doc := range wanted {
		at[doc] = i
	}
	for _, r := range shown {
		ranked := Ranked{Doc: r.Doc, Score: r.Score}
		if bytes != nil {
			ranked.PayloadBytes = bytes[at[r.Doc]]
		} else {
			ranked.Payload = texts[at[r.Doc]]
		}
		result.Results = append(result.Results, ranked)
	}
	return result, nil
}

// Rank matches and ranks terms, already split by the file's tokenizer
// (Index.Split), as Search does, and reads no payload; Limit is ignored. What
// a caller that decides for itself which payloads to fetch, or that reports
// what each half of a search cost, builds on.
func (ix *Index) Rank(ctx context.Context, terms []string, options ...SearchOption) (*Ranking, error) {
	return ix.rank(ctx, terms, searchDefaults(options))
}

// refuse is what a search is refused for before anything is read, in the
// order the other readers check it: a column the file lacks, a phrase in a
// file without positions, a boost in a file without document lengths, which
// has no score to add it to, and a probe that would leave an intersection
// short of a term. It returns the column to boost by.
func (ix *Index) refuse(terms []string, o searchOptions) (*Column, error) {
	var column *Column
	if o.boost != "" {
		if column = ix.Column(o.boost); column == nil {
			return nil, &NoColumnError{Name: o.boost}
		}
	}
	if o.phrase && ix.Flags&flagHasPositions == 0 {
		return nil, malformed("this index carries no positions, so it cannot test a phrase")
	}
	if column != nil && ix.DocLengths == nil {
		return nil, malformed("this index carries no document lengths, so it has no scores to boost")
	}
	if o.probed {
		if err := checkLimit(o.probe); err != nil {
			return nil, err
		}
	}
	if !o.any && o.probed && o.probe < len(terms) {
		return nil, ErrProbeIntersection
	}
	return column, nil
}

func (ix *Index) rank(ctx context.Context, terms []string, o searchOptions) (*Ranking, error) {
	column, err := ix.refuse(terms, o)
	if err != nil {
		return nil, err
	}
	// Scored stays false on the early returns, as Search has always said for
	// a query that matched nothing before it reached the scoring.
	result := &Ranking{Ranked: []RankedDoc{}, Probed: []Probed{}}
	if len(terms) == 0 {
		return result, nil
	}

	entries, err := ix.ExactMany(ctx, terms)
	if err != nil {
		return nil, err
	}
	type found struct {
		term  string
		entry *TermEntry
		// Where the term is in the query, which a phrase holds it to.
		at int
	}
	var present []found
	for i, entry := range entries {
		if entry != nil {
			present = append(present, found{terms[i], entry, i})
		} else if !o.any {
			// A term nobody wrote down cannot be in an intersection.
			return result, nil
		}
	}
	if len(present) == 0 {
		return result, nil
	}

	// Rarest first: a term matching few documents says the most about which
	// ones, and costs the least to say it. Stable, as the CLI's sort is.
	if o.probed {
		sort.SliceStable(present, func(i, j int) bool { return present[i].entry.DocFreq < present[j].entry.DocFreq })
		result.Skipped = max(0, len(present)-o.probe)
		present = present[:min(o.probe, len(present))]
	}
	for _, p := range present {
		result.Probed = append(result.Probed, Probed{p.term, p.entry.DocFreq})
	}
	if len(present) == 0 {
		// Every term was left out, so there is nothing to match against.
		return result, nil
	}
	runs := make([]Postings, len(present))
	for i, p := range present {
		run, err := ix.PostingsSpan(ctx, []TermEntry{*p.entry})
		if err != nil {
			return nil, err
		}
		runs[i] = run[0]
	}

	var matched []int
	if o.any {
		for _, run := range runs {
			matched = append(matched, run.Docs...)
		}
		slices.Sort(matched)
		matched = slices.Compact(matched)
	} else {
		rest := make([]map[int]bool, len(runs)-1)
		for i, run := range runs[1:] {
			rest[i] = make(map[int]bool, len(run.Docs))
			for _, doc := range run.Docs {
				rest[i][doc] = true
			}
		}
	next:
		for _, doc := range runs[0].Docs {
			for _, s := range rest {
				if !s[doc] {
					continue next
				}
			}
			matched = append(matched, doc)
		}
	}

	if o.filter != nil {
		matched = slices.DeleteFunc(matched, func(doc int) bool { return !o.filter(doc) })
	}
	if o.phrase && len(matched) > 0 {
		// One further read per term, and only here. A term typed twice is
		// one run of positions, held to both its places.
		places := make([][][]uint64, len(present))
		read := map[string][][]uint64{}
		for i, p := range present {
			if got, ok := read[p.term]; ok {
				places[i] = got
				continue
			}
			got, err := ix.Positions(ctx, p.entry, runs[i])
			if err != nil {
				return nil, err
			}
			// One row per document the postings name, or the rows cannot be
			// matched to documents at all.
			if len(got) != len(runs[i].Docs) {
				return nil, malformed("positions disagree with the postings")
			}
			read[p.term], places[i] = got, got
		}
		at := func(i, doc int) ([]uint64, bool) {
			j, ok := slices.BinarySearch(runs[i].Docs, doc)
			if !ok {
				return nil, false
			}
			return places[i][j], true
		}
		matched = slices.DeleteFunc(matched, func(doc int) bool {
			first, ok := at(0, doc)
			if !ok {
				return true
			}
			for _, start := range first {
				// Where the query's first term would be, whether or not it
				// was read: every term read has to be that far from it.
				origin := int64(start) - int64(present[0].at)
				all := true
				for i := 1; i < len(present) && all; i++ {
					want := origin + int64(present[i].at)
					got, ok := at(i, doc)
					if !ok || want < 0 {
						all = false
						break
					}
					_, all = slices.BinarySearch(got, uint64(want))
				}
				if all {
					return false
				}
			}
			return true
		})
	}

	ranked := make([]RankedDoc, len(matched))
	for i, doc := range matched {
		ranked[i].Doc = doc
	}
	if ix.DocLengths != nil {
		result.Scored = true
		n := float64(ix.NumDocs)
		avgdl := 1.0
		if ix.NumDocs > 0 {
			avgdl = max(float64(ix.SumDocLen)/n, 1)
		}
		const k1 = 1.2
		b := o.lengthNorm
		at := make([]map[int]uint64, len(runs))
		for i, run := range runs {
			at[i] = make(map[int]uint64, len(run.Docs))
			for j, doc := range run.Docs {
				at[i][doc] = run.Freqs[j]
			}
		}
		for i := range ranked {
			doc := ranked[i].Doc
			var dl float64
			if doc < len(ix.DocLengths) {
				dl = float64(ix.DocLengths[doc])
			}
			score := 0.0
			// The same operations in the same order as the other readers and
			// the CLI, so that the scores agree as closely as logarithms let
			// them.
			for j, p := range present {
				freq, ok := at[j][doc]
				if !ok {
					continue
				}
				tf := float64(freq)
				df := float64(p.entry.DocFreq)
				idf := math.Log((n-df+0.5)/(df+0.5) + 1)
				score += (idf * (tf * (k1 + 1))) / (tf + k1*(1-b+(b*dl)/avgdl))
			}
			if column != nil {
				var value int64
				if doc < len(column.Values) {
					value = column.Values[doc]
				}
				score += math.Log(1 + float64(max(value, 0)))
			}
			ranked[i].Score = score
		}
		sort.SliceStable(ranked, func(i, j int) bool {
			if ranked[i].Score != ranked[j].Score {
				return ranked[i].Score > ranked[j].Score
			}
			return ranked[i].Doc < ranked[j].Doc
		})
	}
	result.Ranked = ranked
	return result, nil
}

// Complete is the first `limit` documents for what has been typed.
//
// From the completions section when the prefix has an entry that reaches the
// limit, or lists fewer than it may and so lists them all, which costs no
// request before the payload. Otherwise every term the prefix matches, whose
// runs are united and returned in document order. AsBytes gives the payload
// as bytes. A limit of zero is asked for nothing, and reads nothing; a
// negative one is refused with ErrNegativeLimit.
func (ix *Index) Complete(ctx context.Context, typed string, limit int, options ...PayloadOption) (*Completion, error) {
	ctx, tally := withTally(ctx)
	normalized := ix.Normalize(typed)
	docs, fromTable, err := ix.CompleteDocs(ctx, normalized, limit)
	if err != nil {
		return nil, err
	}
	before := int(tally.Load())
	texts, bytes, err := ix.payloadsAs(ctx, docs, payloadDefaults(options).bytes)
	if err != nil {
		return nil, err
	}
	return &Completion{
		Normalized:            normalized,
		FromTable:             fromTable,
		Docs:                  docs,
		Payloads:              texts,
		PayloadBytes:          bytes,
		RequestsBeforePayload: before,
	}, nil
}

// CompleteDocs is Complete for a prefix already normalized, without the
// payload: the documents, and whether the completions section gave them.
func (ix *Index) CompleteDocs(ctx context.Context, normalized string, limit int) ([]int, bool, error) {
	if err := checkLimit(limit); err != nil {
		return nil, false, err
	}
	if limit == 0 {
		return []int{}, false, nil
	}
	if ix.Completions != nil {
		listed, ok := ix.Completions.Entries[normalized]
		if ok && (limit <= len(listed) || uint64(len(listed)) < ix.Completions.DocsPerEntry) {
			return slices.Clone(listed[:min(limit, len(listed))]), true, nil
		}
	}
	entries, err := ix.Prefix(ctx, normalized, math.MaxInt)
	if err != nil {
		return nil, false, err
	}
	postings, err := ix.PostingsSpan(ctx, entries)
	if err != nil {
		return nil, false, err
	}
	docs := unionOf(postings)
	return docs[:min(limit, len(docs))], false, nil
}

// unionOf is every document the postings name, once each, ascending.
func unionOf(postings []Postings) []int {
	docs := []int{}
	for _, p := range postings {
		docs = append(docs, p.Docs...)
	}
	slices.Sort(docs)
	return slices.Compact(docs)
}

// Lookup completes a prefix, returning every matching document with its
// payload. `limit` counts terms, not documents: a term that names several
// documents returns all of them, so there can be more results than limit. A
// limit of zero is asked for nothing, and reads nothing; a negative one is
// refused with ErrNegativeLimit.
//
// The query goes through the index's own tokenizer first. Without that, an
// index built from `一丁目` is unreachable by anyone typing `一丁目`.
// AsBytes gives the payload as bytes.
func (ix *Index) Lookup(ctx context.Context, prefix string, limit int, options ...PayloadOption) (*Lookup, error) {
	normalized := ix.Normalize(prefix)
	entries, err := ix.Prefix(ctx, normalized, limit)
	if err != nil {
		return nil, err
	}
	postings, err := ix.PostingsSpan(ctx, entries)
	if err != nil {
		return nil, err
	}
	// A term may name more than one document. In a dictionary it never does,
	// but returning only the first would drop results silently elsewhere.
	// Documents are fetched in ascending order so that the payload reads
	// share blocks.
	wanted := unionOf(postings)
	texts, bytes, err := ix.payloadsAs(ctx, wanted, payloadDefaults(options).bytes)
	if err != nil {
		return nil, err
	}
	at := make(map[int]int, len(wanted))
	for i, doc := range wanted {
		at[doc] = i
	}
	results := []LookupResult{}
	for i, entry := range entries {
		term := lossy(entry.Term)
		for _, doc := range postings[i].Docs {
			result := LookupResult{Term: term, Doc: doc}
			if bytes != nil {
				result.PayloadBytes = bytes[at[doc]]
			} else {
				result.Payload = texts[at[doc]]
			}
			results = append(results, result)
		}
	}
	return &Lookup{normalized, results}, nil
}
