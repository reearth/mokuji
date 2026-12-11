package mokuji

// What the four libraries have in common beyond the conformance cases: a
// phrase, a ranking without payload, a collection's search, manifests,
// metadata, errors and a held dictionary. The same vectors as the other
// languages' tests.

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func docsOf(r *SearchResult) []int {
	out := []int{}
	for _, x := range r.Results {
		out = append(out, x.Doc)
	}
	return out
}

func TestAPhraseHoldsTheTermsToTheirPlaces(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	for _, c := range []struct {
		query string
		opts  []SearchOption
		want  []int
	}{
		{"tokyo chuo", nil, []int{1}},
		{"chuo tokyo", nil, []int{}},
		{"osaka chuo", nil, []int{3}},
		{"tokyo chuo", []SearchOption{Any()}, []int{1}},
	} {
		got := docsOf(must(tiny.Search(ctx, c.query, append(c.opts, Phrase())...)))
		if !slices.Equal(got, c.want) {
			t.Errorf("%q: got %v, want %v", c.query, got, c.want)
		}
	}
}

func TestAPhraseOfTheTermsAProbeReadRequiresOnlyThose(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	// A probe leaving a term out is a union's: an intersection refuses it.
	phrase := must(tiny.Search(ctx, "tokyo chuo", Phrase(), Any(), Probe(1)))
	if len(phrase.Probed) != 1 || phrase.Probed[0].Term != "chuo" {
		t.Fatalf("probed %v", phrase.Probed)
	}
	plain := must(tiny.Search(ctx, "tokyo chuo", Any(), Probe(1)))
	if got, want := docsOf(phrase), docsOf(plain); !slices.Equal(got, want) || !slices.Equal(slices.Sorted(slices.Values(got)), []int{1, 3}) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestAPhraseReadsNoPositionsForWhatTheFilterLeftOut(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	notOne := Filter(func(doc int) bool { return doc != 1 })
	tiny.ResetStats()
	must(tiny.Search(ctx, "tokyo chuo", notOne))
	without := tiny.Stats().Requests
	tiny.ResetStats()
	found := must(tiny.Search(ctx, "tokyo chuo", notOne, Phrase()))
	if len(found.Results) != 0 || found.Matched != 0 {
		t.Fatalf("got %+v", found)
	}
	if got := tiny.Stats().Requests; got > without {
		t.Fatalf("%d requests with the phrase, %d without", got, without)
	}
}

func TestAPhraseNeedsPositions(t *testing.T) {
	_, err := openFixture(t, "dict").Search(context.Background(), "東京都", Phrase())
	var format *FormatError
	if !errors.As(err, &format) || !strings.Contains(err.Error(), "this index carries no positions, so it cannot test a phrase") {
		t.Fatalf("got %v", err)
	}
}

func TestRankIsSearchWithoutThePayload(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	found := must(tiny.Search(ctx, "tokyo chuo"))
	tiny.ResetStats()
	ranking := must(tiny.Rank(ctx, []string{"tokyo", "chuo"}))
	afterRank := tiny.Stats().Requests
	if len(ranking.Ranked) != len(found.Results) || ranking.Scored != found.Scored {
		t.Fatalf("got %+v, want %+v", ranking, found)
	}
	for i, r := range ranking.Ranked {
		if r.Doc != found.Results[i].Doc || r.Score != found.Results[i].Score {
			t.Fatalf("got %+v, want %+v", ranking.Ranked, found.Results)
		}
	}
	tiny.ResetStats()
	must(tiny.Search(ctx, "tokyo chuo"))
	if afterRank >= tiny.Stats().Requests {
		t.Fatalf("rank read %d, search %d: rank read the payload", afterRank, tiny.Stats().Requests)
	}
}

func openCollectionFixture(t *testing.T) *Collection {
	t.Helper()
	c := must(OpenCollection(context.Background(), filepath.Join(fixtures, "collection.json"), nil))
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestACollectionSearchesEverySegmentLessItsDeletes(t *testing.T) {
	ctx := context.Background()
	c := openCollectionFixture(t)
	for _, tc := range []struct {
		query    string
		hits     []Hit
		payloads []string
	}{
		{"Tokyo", []Hit{{0, 4}}, []string{"Tokyo"}},
		{"Black Mountain", []Hit{{1, 0}}, []string{"Black Mountain"}},
		{"東京タワー", []Hit{{1, 1}}, []string{"Tokyo Tower"}},
		// `names` has it, as document 0, which the manifest deletes.
		{"Black Sea", []Hit{}, []string{}},
		{"Atlantis", []Hit{}, []string{}},
	} {
		found := must(c.Search(ctx, tc.query, 10))
		if !reflect.DeepEqual(found.Hits, tc.hits) || !slices.Equal(found.Payloads, tc.payloads) || found.Matched != len(tc.hits) {
			t.Errorf("%q: got %+v", tc.query, found)
		}
	}
}

func TestACollectionSearchIsInCollectionOrder(t *testing.T) {
	ctx := context.Background()
	// Two segments both holding `x`, the first deleting its document 1.
	segment := func(payloads ...string) []byte {
		b := must(NewBuilder(DefaultWriteOptions()))
		for _, p := range payloads {
			must(b.AddDocument([]byte(p)))
		}
		for doc := range payloads {
			if err := b.AddPosting([]byte("x"), doc, 1); err != nil {
				t.Fatal(err)
			}
		}
		return must(b.Finish(must((&Metadata{
			GeneratorName: GeneratorName,
			Sources:       []Provenance{{ContentHash: "sha2-256:" + strings.Repeat("0", 64)}},
			TokenizerID:   "identity",
		}).Encode())))
	}
	files := map[string][]byte{"a": segment("a0", "a1", "a2"), "b": segment("b0", "b1")}
	hash := "sha2-256:" + strings.Repeat("0", 64)
	manifest := &Manifest{MokujiManifest: "0.1", Generation: 1, Segments: []ManifestSegment{
		{Path: "a", ContentHash: hash, Length: int64(len(files["a"])), Deletes: []int{1}},
		{Path: "b", ContentHash: hash, Length: int64(len(files["b"]))},
	}}
	c := must(NewCollection(ctx, manifest, "", &CollectionOptions{
		SourceFor: func(_ context.Context, location string) (Source, error) { return BytesSource(files[location]), nil },
	}))
	found := must(c.Search(ctx, "x", 3))
	if want := []Hit{{0, 0}, {0, 2}, {1, 0}}; !reflect.DeepEqual(found.Hits, want) || found.Matched != 4 {
		t.Fatalf("got %+v", found)
	}
	if want := []string{"a0", "a2", "b0"}; !slices.Equal(found.Payloads, want) {
		t.Fatalf("got %v", found.Payloads)
	}
}

func TestLiveInIsOneSegmentsFirstLiveDocuments(t *testing.T) {
	c := openCollectionFixture(t)
	// The case "a delete leaves an entry short": `names` lists `bl` with
	// its deleted document 0.
	live, fromTable := must2(c.LiveIn(context.Background(), 0, "bl", 2))
	if !slices.Equal(live, []int{1, 2}) || fromTable {
		t.Fatalf("got %v %v", live, fromTable)
	}
	if _, _, err := c.LiveIn(context.Background(), 2, "bl", 2); err == nil {
		t.Fatal("a segment past the last answered")
	}
}

const sampleManifest = `{
  "mokuji_manifest": "0.1",
  "generation": 3,
  "segments": [
    {
      "path": "base.mokuji",
      "content_hash": "sha2-256:abababababababababababababababababababababababababababababababab",
      "length": 1000,
      "deletes": [
        2,
        7
      ]
    },
    {
      "path": "delta.mokuji",
      "content_hash": "sha2-256:cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
      "length": 100,
      "region": {
        "countries": [
          "JP",
          "KR"
        ]
      }
    }
  ]
}
`

func TestAManifestIsWrittenAsTheRustCrateWritesIt(t *testing.T) {
	m := must(ParseManifest([]byte(sampleManifest)))
	if got := string(m.JSON()); got != sampleManifest {
		t.Fatalf("got\n%s", got)
	}
	data := must(os.ReadFile(filepath.Join(fixtures, "collection.json")))
	if got := must(ParseManifest(data)).JSON(); string(got) != string(data) {
		t.Fatalf("got\n%s", got)
	}
	// Unknown keys are ignored.
	extra := strings.Replace(sampleManifest, "{", "{\n  \"published\": \"2026-09-30\",", 1)
	if !reflect.DeepEqual(must(ParseManifest([]byte(extra))), m) {
		t.Fatal("an unknown key changed the manifest")
	}
}

func TestAManifestIsRefusedForWhatCannotBeTrusted(t *testing.T) {
	for name, bad := range map[string]string{
		"unsorted deletes":      strings.Replace(sampleManifest, "2,\n        7", "7,\n        2", 1),
		"a delete twice":        strings.Replace(sampleManifest, "2,\n        7", "2,\n        2", 1),
		"a bare hash":           strings.Replace(sampleManifest, `"sha2-256:cdcd`, `"cdcd`, 1),
		"an uppercase hash":     strings.Replace(sampleManifest, "sha2-256:cdcd", "sha2-256:CDcd", 1),
		"a major version ahead": strings.Replace(sampleManifest, `"0.1"`, `"1.0"`, 1),
		"no segments":           `{"mokuji_manifest": "0.1", "generation": 1, "segments": []}`,
		"no path":               strings.Replace(sampleManifest, `"base.mokuji"`, `""`, 1),
		"no generation":         strings.Replace(sampleManifest, `"generation": 3,`, ``, 1),
		"a negative length":     strings.Replace(sampleManifest, `1000`, `-1`, 1),
		"no countries":          strings.Replace(sampleManifest, "\"JP\",\n          \"KR\"", "", 1),
		"a lowercase country":   strings.Replace(sampleManifest, `"JP"`, `"jp"`, 1),
		"a three-letter code":   strings.Replace(sampleManifest, `"JP"`, `"JPN"`, 1),
		"a country twice":       strings.Replace(sampleManifest, `"KR"`, `"JP"`, 1),
		"not JSON":              `{`,
	} {
		_, err := ParseManifest([]byte(bad))
		var format *FormatError
		if !errors.As(err, &format) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestWithinKeepsWhatHasNoRegionAndWhatIncludesThePlace(t *testing.T) {
	m := must(ParseManifest([]byte(sampleManifest)))
	if n := len(m.Within([]string{"JP"}).Segments); n != 2 {
		t.Fatal(n)
	}
	elsewhere := m.Within([]string{"FR"})
	if len(elsewhere.Segments) != 1 || elsewhere.Segments[0].Path != "base.mokuji" || !slices.Equal(elsewhere.Segments[0].Deletes, []int{2, 7}) {
		t.Fatalf("got %+v", elsewhere)
	}
	if len(m.Segments) != 2 {
		t.Fatal("Within changed the manifest it was asked of")
	}
}

func TestTheMetadataReadsAsItWasWritten(t *testing.T) {
	meta := must((&Metadata{
		GeneratorName:   GeneratorName,
		Generation:      7,
		Sources:         []Provenance{{ContentHash: "sha2-256:" + strings.Repeat("0", 64)}},
		TokenizerID:     "identity",
		TokenizerParams: map[string]any{"form": "nfkc"},
		Attrs:           map[string]any{"geometry": "delta-int-1e5"},
	}).Encode())
	b := must(NewBuilder(DefaultWriteOptions()))
	must(b.AddDocument([]byte("x")))
	if err := b.AddPosting([]byte("x"), 0, 1); err != nil {
		t.Fatal(err)
	}
	index := must(Open(context.Background(), BytesSource(must(b.Finish(meta)))))
	if index.Generation != 7 || index.TokenizerParams["form"] != "nfkc" || index.Attrs["geometry"] != "delta-int-1e5" {
		t.Fatalf("got %d %v %v", index.Generation, index.TokenizerParams, index.Attrs)
	}
	tiny := openFixture(t, "tiny")
	if tiny.Attrs != nil || tiny.TokenizerParams == nil {
		t.Fatalf("got %v %v", tiny.Attrs, tiny.TokenizerParams)
	}
	decoded := must(DecodeCBOR(meta))
	if !reflect.DeepEqual(decoded, index.Meta) {
		t.Fatalf("got %v, want %v", decoded, index.Meta)
	}
	if _, err := DecodeCBOR(append(slices.Clone(meta), 0)); err == nil {
		t.Fatal("trailing bytes decoded")
	}
}

func TestAnUnassignedSimpleValueIsNilNeverAnInteger(t *testing.T) {
	// simple(16), undefined, simple(32) and simple(255) are nil, as in the
	// TypeScript and Python readers; simple(16) in the two-byte form is not
	// well-formed (RFC 8949 §3.3).
	got := must(DecodeCBOR([]byte{0x84, 0xf0, 0xf7, 0xf8, 0x20, 0xf8, 0xff}))
	if !reflect.DeepEqual(got, []any{nil, nil, nil, nil}) {
		t.Fatalf("got %#v", got)
	}
	if _, err := DecodeCBOR([]byte{0xf8, 0x10}); err == nil {
		t.Fatal("simple(16) in two bytes decoded")
	}
}

func TestErrorsSayWhatWasRefused(t *testing.T) {
	ctx := context.Background()
	_, err := openFixture(t, "tiny").Search(ctx, "tokyo", Boost("population"))
	var column *NoColumnError
	if !errors.As(err, &column) || column.Name != "population" {
		t.Fatalf("got %v", err)
	}
	b := must(NewBuilder(DefaultWriteOptions()))
	must(b.AddDocument([]byte("x")))
	must(b.AddDocument([]byte("y")))
	if err := b.AddPosting([]byte("x"), 1, 1); err != nil {
		t.Fatal(err)
	}
	var build *BuildError
	if err := b.AddPosting([]byte("x"), 0, 1); !errors.As(err, &build) {
		t.Fatalf("got %v", err)
	}
	if _, err := Locate(ctx, openFixture(t, "dict"), 35.68, 139.76, nil); !errors.Is(err, ErrNotCoverings) {
		t.Fatalf("got %v", err)
	}
	if _, err := DecodeRings("0,x", 1); !errors.Is(err, ErrRings) {
		t.Fatalf("got %v", err)
	}
}

func TestNormalizeByTokenizerIsWhatTheIndexDoes(t *testing.T) {
	dict := openFixture(t, "dict")
	typed := "東京都千代田区丸の内一丁目"
	got, ok := Normalize(dict.TokenizerID, typed)
	if !ok || got != dict.Normalize(typed) {
		t.Fatalf("got %q %v", got, ok)
	}
	if got, ok := Normalize("no-such-tokenizer", typed); ok || got != typed {
		t.Fatalf("got %q %v", got, ok)
	}
}

func TestAHeldDictionaryAnswersWithoutReadingIt(t *testing.T) {
	ctx := context.Background()
	data := fixtureBytes(t, "dict")
	plain := must(Open(ctx, BytesSource(data)))
	held := must(OpenWith(ctx, BytesSource(data), OpenOptions{ResidentDictionary: true}))
	// The fixture is smaller than the opening read, which holds its
	// dictionary too, so holding it costs no read more.
	if held.Stats().Requests != plain.Stats().Requests {
		t.Fatalf("opening cost %d, against %d", held.Stats().Requests, plain.Stats().Requests)
	}
	held.ResetStats()
	plain.ResetStats()
	a := must(held.Lookup(ctx, "東京都千代田区丸の内", 10))
	b := must(plain.Lookup(ctx, "東京都千代田区丸の内", 10))
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("got %+v, want %+v", a, b)
	}
	entry := must(held.Exact(ctx, "東京都千代田区丸の内1丁目1番1号"))
	if entry == nil {
		t.Fatal("not found")
	}
	if held.Stats().Requests >= plain.Stats().Requests {
		t.Fatalf("held %d requests, fetched %d", held.Stats().Requests, plain.Stats().Requests)
	}
	held.ResetStats()
	must(held.Exact(ctx, "東京都千代田区丸の内1丁目1番1号"))
	if n := held.Stats().Requests; n != 0 {
		t.Fatalf("a held lookup cost %d requests", n)
	}
}

func TestLocateTakesFromTheFileWhatTheCallerLeftOut(t *testing.T) {
	ctx := context.Background()
	index := coverings(t)
	for _, options := range []*LocateOptions{{Precisions: []int{}}, {Scale: -1}, {Scale: math.Inf(1)}, {Scale: math.NaN()}} {
		found, err := Locate(ctx, index, 35.6801, 139.7601, options)
		if err != nil || len(found.Inside) != 1 {
			t.Fatalf("%+v: got %+v, %v", options, found, err)
		}
	}
	for _, p := range [][]int{{0}, {13}, {5, -1}} {
		if _, err := Locate(ctx, index, 35.6801, 139.7601, &LocateOptions{Precisions: p}); !errors.Is(err, ErrNotCoverings) {
			t.Fatalf("%v: got %v", p, err)
		}
	}
	if _, err := DecodeRings("9223372036854775807,0,1,0", 1); !errors.Is(err, ErrRings) {
		t.Fatalf("got %v", err)
	}
}

func TestLookupPrefixOfNoDocumentsReadsNothing(t *testing.T) {
	dict := openFixture(t, "dict")
	dict.ResetStats()
	hits := must(LookupPrefix(context.Background(), dict, "東京都", 0, []string{"東京都"}))
	if len(hits) != 0 || dict.Stats().Requests != 0 {
		t.Fatalf("got %v in %d requests", hits, dict.Stats().Requests)
	}
}

func fixtureManifest(t *testing.T) *Manifest {
	t.Helper()
	return must(ParseManifest(must(os.ReadFile(filepath.Join(fixtures, "collection.json")))))
}

func TestFilesAlreadyOpenAreACollectionOfWholeFiles(t *testing.T) {
	c := must(CollectionOf([]*Index{openFixture(t, "names")}, nil))
	if c.Manifest != nil || c.ManifestSegments != 1 {
		t.Fatalf("got %+v", c)
	}
	// The manifest deletes it; without one, nothing does.
	found := must(c.Search(context.Background(), "Black Sea", 10))
	if !reflect.DeepEqual(found.Hits, []Hit{{0, 0}}) || !slices.Equal(found.Payloads, []string{"Black Sea"}) {
		t.Fatalf("got %+v", found)
	}
}

func TestFilesAlreadyOpenUnderTheirManifestAnswerAsItOpenedThem(t *testing.T) {
	ctx := context.Background()
	c := must(CollectionOf([]*Index{openFixture(t, "names"), openFixture(t, "names-delta")}, fixtureManifest(t)))
	if c.ManifestSegments != 2 {
		t.Fatalf("got %d", c.ManifestSegments)
	}
	if found := must(c.Search(ctx, "Black Sea", 10)); len(found.Hits) != 0 {
		t.Fatalf("got %+v", found.Hits)
	}
	if found := must(c.Search(ctx, "Black Mountain", 10)); !reflect.DeepEqual(found.Hits, []Hit{{1, 0}}) {
		t.Fatalf("got %+v", found.Hits)
	}
}

func TestFilesAlreadyOpenAreRefusedAsOpenRefusesThem(t *testing.T) {
	manifest := fixtureManifest(t)
	refused := func(segments []*Index, m *Manifest, want string) {
		t.Helper()
		if _, err := CollectionOf(segments, m); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("got %v, want %q", err, want)
		}
	}
	names, delta := openFixture(t, "names"), openFixture(t, "names-delta")
	refused([]*Index{names}, manifest, "2 segments listed and 1 given")
	refused([]*Index{names, openFixture(t, "dict")}, nil, "tokenized")
	manifest.Segments[0].Deletes = []int{6}
	refused([]*Index{names, delta}, manifest, "has deletes that are out of order or out of range")
}

func TestAPlaceNoSegmentIsInOpensAnEmptyCollection(t *testing.T) {
	manifest := fixtureManifest(t)
	manifest.Segments[0].Region = &Region{Countries: []string{"DE"}}
	c := must(NewCollection(context.Background(), manifest, "", &CollectionOptions{Countries: []string{"FR"}}))
	if len(c.Segments) != 0 || c.ManifestSegments != 2 {
		t.Fatalf("got %+v", c)
	}
	if found := must(c.Search(context.Background(), "Black", 10)); len(found.Hits) != 0 {
		t.Fatalf("got %+v", found.Hits)
	}
	// Every question has the empty answer, and what was typed is taken as
	// typed, with no tokenizer to put it through.
	if got := c.Normalize("Black"); got != "Black" {
		t.Fatalf("got %q", got)
	}
	if found := must(c.Complete(context.Background(), "Black", 10)); len(found.Hits) != 0 {
		t.Fatalf("got %+v", found.Hits)
	}
	if found := must(c.Candidates(context.Background(), "Black", 10)); len(found.Hits) != 0 {
		t.Fatalf("got %+v", found.Hits)
	}
}

func TestAnIntersectionRefusesAProbeThatLeavesATermOut(t *testing.T) {
	// It would return documents lacking the terms it did not read, as `mokuji
	// search` refuses to. A probe that reads every term changes nothing.
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	tiny.ResetStats()
	for _, probe := range []int{0, 1} {
		if _, err := tiny.Search(ctx, "tokyo chuo", Probe(probe)); !errors.Is(err, ErrProbeIntersection) {
			t.Fatalf("probe %d: %v", probe, err)
		}
		if _, err := tiny.Rank(ctx, []string{"tokyo", "chuo"}, Probe(probe)); !errors.Is(err, ErrProbeIntersection) {
			t.Fatalf("probe %d: %v", probe, err)
		}
	}
	if n := tiny.Stats().Requests; n != 0 {
		t.Fatalf("%d requests", n)
	}
	every := docsOf(must(tiny.Search(ctx, "tokyo chuo", Probe(2))))
	if plain := docsOf(must(tiny.Search(ctx, "tokyo chuo"))); !slices.Equal(every, plain) {
		t.Fatalf("got %v, want %v", every, plain)
	}
}

func TestABoostWithoutDocumentLengthsIsRefused(t *testing.T) {
	// No document lengths, no scores: the column would have nothing to be
	// added to, and the results would come in document order unboosted.
	dict := openFixture(t, "dict")
	dict.ResetStats()
	_, err := dict.Search(context.Background(), "東京都千代田区丸の内1丁目1番1号", Boost("importance"))
	var format *FormatError
	if !errors.As(err, &format) || !strings.Contains(err.Error(), "no document lengths") {
		t.Fatalf("got %v", err)
	}
	if n := dict.Stats().Requests; n != 0 {
		t.Fatalf("%d requests", n)
	}
}

func TestALimitOfZeroReadsNothingAndANegativeOneIsRefused(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	names := openFixture(t, "names")
	tiny.ResetStats()
	names.ResetStats()
	found := must(tiny.Search(ctx, "tokyo chuo", Limit(0)))
	if len(found.Results) != 0 || found.Matched != 0 {
		t.Fatalf("%+v", found)
	}
	for _, text := range []string{"c", ""} {
		if got := must(tiny.Lookup(ctx, text, 0)); len(got.Results) != 0 {
			t.Fatalf("%q: %+v", text, got.Results)
		}
	}
	if got := must(tiny.Complete(ctx, "o", 0)); len(got.Docs) != 0 {
		t.Fatalf("%+v", got.Docs)
	}
	// From the completions section, or past it, alike.
	for _, text := range []string{"t", "tokyo"} {
		if got := must(names.Complete(ctx, text, 0)); len(got.Docs) != 0 {
			t.Fatalf("%q: %+v", text, got.Docs)
		}
	}
	if got := must(tiny.Prefix(ctx, "", 0)); len(got) != 0 {
		t.Fatalf("%+v", got)
	}
	if got := must(LookupPrefix(ctx, tiny, "c", 0, []string{"chuo"})); len(got) != 0 {
		t.Fatalf("%+v", got)
	}
	if a, b := tiny.Stats().Requests, names.Stats().Requests; a != 0 || b != 0 {
		t.Fatalf("%d and %d requests", a, b)
	}

	for name, ask := range map[string]func() error{
		"Search":       func() error { _, err := tiny.Search(ctx, "tokyo", Limit(-1)); return err },
		"Lookup":       func() error { _, err := tiny.Lookup(ctx, "c", -1); return err },
		"Complete":     func() error { _, err := tiny.Complete(ctx, "o", -1); return err },
		"CompleteDocs": func() error { _, _, err := tiny.CompleteDocs(ctx, "o", -1); return err },
		"Prefix":       func() error { _, err := tiny.Prefix(ctx, "c", -1); return err },
		"LookupPrefix": func() error { _, err := LookupPrefix(ctx, tiny, "c", -1, nil); return err },
		"Probe":        func() error { _, err := tiny.Search(ctx, "tokyo", Any(), Probe(-1)); return err },
	} {
		if err := ask(); !errors.Is(err, ErrNegativeLimit) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if n := tiny.Stats().Requests; n != 0 {
		t.Fatalf("%d requests", n)
	}

	// What the options refuse is refused all the same.
	if _, err := openFixture(t, "dict").Search(ctx, "東京都", Limit(0), Phrase()); err == nil {
		t.Fatal("a phrase in a file without positions was not refused")
	}
}

func TestACollectionAskedForNothingReadsNothing(t *testing.T) {
	ctx := context.Background()
	c := openCollectionFixture(t)
	c.ResetStats()
	complete := must(c.Complete(ctx, "t", 0))
	candidates := must(c.Candidates(ctx, "t", 0))
	search := must(c.Search(ctx, "tokyo", 0))
	if len(complete.Hits)+len(complete.Consulted)+len(candidates.Hits)+len(candidates.Consulted)+len(search.Hits)+search.Matched != 0 {
		t.Fatalf("%+v %+v %+v", complete, candidates, search)
	}
	if n := c.Stats().Requests; n != 0 {
		t.Fatalf("%d requests", n)
	}
	for name, ask := range map[string]func() error{
		"Complete":   func() error { _, err := c.Complete(ctx, "t", -1); return err },
		"Candidates": func() error { _, err := c.Candidates(ctx, "t", -1); return err },
		"Search":     func() error { _, err := c.Search(ctx, "tokyo", -1); return err },
		"LiveIn":     func() error { _, _, err := c.LiveIn(ctx, 0, "t", -1); return err },
	} {
		if err := ask(); !errors.Is(err, ErrNegativeLimit) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestTheLongestReadingIsTheLongestInCharacters(t *testing.T) {
	// `𠀀𠀁` is two characters and four UTF-16 units; `丁目番` is three of
	// each. The longer in characters is the one the fallback takes.
	ctx := context.Background()
	b := must(NewBuilder(DefaultWriteOptions()))
	for _, term := range []string{"丁目番", "𠀀𠀁"} {
		must(b.AddDocument([]byte(term)))
	}
	for doc, term := range []string{"丁目番", "𠀀𠀁"} {
		if err := b.AddPosting([]byte(term), doc, 1); err != nil {
			t.Fatal(err)
		}
	}
	index := must(Open(ctx, BytesSource(must(b.Finish(must((&Metadata{
		GeneratorName: GeneratorName,
		Sources:       []Provenance{{ContentHash: "sha2-256:" + strings.Repeat("0", 64)}},
		TokenizerID:   "identity",
	}).Encode()))))))
	hits := must(LookupPrefix(ctx, index, "丁目番地Z", 10, []string{"𠀀𠀁Z", "丁目番Z"}))
	if len(hits) != 1 || hits[0].Term != "丁目番" || hits[0].Match != MatchWithin {
		t.Fatalf("%+v", hits)
	}
}

func TestACollectionRefusesASegmentItDoesNotHave(t *testing.T) {
	c := openCollectionFixture(t)
	if _, err := c.Payloads(context.Background(), []Hit{{Segment: 2, Doc: 0}}); err == nil || !strings.Contains(err.Error(), "the collection has no segment 2") {
		t.Fatalf("got %v", err)
	}
}

func TestWithinCopiesWhatItKeeps(t *testing.T) {
	m := must(ParseManifest([]byte(sampleManifest)))
	kept := m.Within([]string{"JP"})
	kept.Segments[0].Deletes[0] = 99
	kept.Segments[1].Region.Countries[0] = "FR"
	if m.Segments[0].Deletes[0] != 2 || m.Segments[1].Region.Countries[0] != "JP" {
		t.Fatal("changing the restriction changed the manifest")
	}
}

func TestASearchThatMatchesNothingEarlyIsNotScored(t *testing.T) {
	ctx := context.Background()
	// A file with document lengths, so that Scored says what it always has.
	b := must(NewBuilder(WriteOptions{TermsPerBlock: 4, DocsPerPayloadBlock: 2, HasFreqs: true, DocLengths: true}))
	must(b.AddDocument([]byte("x")))
	if err := b.AddPosting([]byte("x"), 0, 1); err != nil {
		t.Fatal(err)
	}
	index := must(Open(ctx, BytesSource(must(b.Finish(must((&Metadata{
		GeneratorName: GeneratorName,
		Sources:       []Provenance{{ContentHash: "sha2-256:" + strings.Repeat("0", 64)}},
		TokenizerID:   "space-split",
	}).Encode()))))))
	if index.DocLengths == nil {
		t.Skip("the builder wrote no document lengths")
	}
	for _, q := range []string{"", "nothing"} {
		if found := must(index.Search(ctx, q)); found.Scored {
			t.Fatalf("%q: scored", q)
		}
	}
	if found := must(index.Search(ctx, "x")); !found.Scored {
		t.Fatal("a match is not scored")
	}
}

// collection.json lists names-companion as a companion of names (MANIFEST.md
// §3.4): the file as it is, and bound to that segment.
func TestACompanionIsListedWithItsSegment(t *testing.T) {
	data := must(os.ReadFile(filepath.Join(fixtures, "collection.json")))
	m := must(ParseManifest(data))
	file := fixtureBytes(t, "names-companion")
	sum := sha256.Sum256(file)
	want := []Companion{{
		Path:        "names-companion.mokuji",
		ContentHash: "sha2-256:" + hex.EncodeToString(sum[:]),
		Length:      int64(len(file)),
		Kind:        "ids",
	}}
	if !reflect.DeepEqual(m.Segments[0].Companions, want) || m.Segments[1].Companions != nil {
		t.Fatalf("got %+v", m.Segments)
	}
	companion := openFixture(t, "names-companion")
	if holds := must(companion.BoundTo(openFixture(t, "names"))); !holds {
		t.Fatal("the companion is not bound to its segment")
	}
	// No part of the collection: the segments are the two files.
	c := openCollectionFixture(t)
	if len(c.Segments) != 2 {
		t.Fatalf("%d segments", len(c.Segments))
	}
}

func TestACompanionIsRefusedForWhatCannotBeTrusted(t *testing.T) {
	data := string(must(os.ReadFile(filepath.Join(fixtures, "collection.json"))))
	// The companion's hash as the manifest writes it, found rather than
	// restated, so that rebuilding the fixture leaves this test as it is.
	file := fixtureBytes(t, "names-companion")
	sum := sha256.Sum256(file)
	hash := hex.EncodeToString(sum[:])
	length := `"length": ` + strconv.Itoa(len(file))
	for name, bad := range map[string]string{
		"no path": strings.Replace(data, `"names-companion.mokuji"`, `""`, 1),
		"no kind": strings.Replace(data, `"kind": "ids"`, `"kind": ""`, 1),
		"a missing kind": strings.Replace(data, `,
          "kind": "ids"`, ``, 1),
		"a bare hash":       strings.Replace(data, `"sha2-256:`+hash, `"`+hash, 1),
		"an uppercase hash": strings.Replace(data, `sha2-256:`+hash, `sha2-256:`+strings.ToUpper(hash), 1),
		"a negative length": strings.Replace(data, length, `"length": -1`, 1),
		"a missing length":  strings.Replace(data, length+`,`, ``, 1),
		"not a list":        strings.Replace(data, `"companions": [`, `"companions": {"a": [`, 1),
	} {
		if bad == data {
			t.Fatalf("%s: the replacement changed nothing", name)
		}
		_, err := ParseManifest([]byte(bad))
		var format *FormatError
		if !errors.As(err, &format) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

// unsized hides a source's length, as a URL does before its first response.
type unsized struct{ Source }

func TestADigestBindsAFileToTheBytesOfItsSource(t *testing.T) {
	ctx := context.Background()
	names := fixtureBytes(t, "names")
	companion := openFixture(t, "names-companion")
	digest, ok := openFixture(t, "names").Digest()
	if !ok || !slices.Contains(companion.Sources, Provenance{
		ContentHash: "sha2-256:" + hex.EncodeToString(sumOf(names)),
		URI:         "conformance/fixtures/names.mokuji",
		Digest:      digest,
		Length:      uint64(len(names)),
	}) {
		t.Fatalf("got %q %v, the companion states %+v", digest, ok, companion.Sources)
	}

	// Bytes after the last section are in no section, so the digest stays,
	// and only the length tells the files apart.
	longer := append(slices.Clone(names), 0)
	if holds := must(companion.BoundTo(must(Open(ctx, BytesSource(longer))))); holds {
		t.Fatal("bound to a file of another length")
	}
	// A source that cannot say its length cannot say where a file shorter
	// than the opening read ends, and such a file is refused rather than
	// taken to end where the read did (SPEC.md §8).
	if _, err := Open(ctx, unsized{BytesSource(longer)}); err == nil || !strings.Contains(err.Error(), "cannot say how long the file is") {
		t.Fatalf("got %v", err)
	}
	// A longer file it reads, and the digest alone is compared, as SPEC.md
	// §6.1 allows where the length is not known: bytes after the last
	// section leave it as it is.
	padded := append(slices.Clone(names), make([]byte, 300*1024)...)
	if holds := must(companion.BoundTo(must(Open(ctx, unsized{BytesSource(padded)})))); !holds {
		t.Fatal("not bound to a source of unknown length")
	}

	// An algorithm this reader does not know is no digest, and no error.
	other := slices.Clone(names)
	at := openFixture(t, "names").Sections[SectionDigest].Offset
	other[at] = 2
	// And of another length, which only SHA-256's 33 bytes rule out: the
	// digest is the second entry of the table, after the metadata.
	entry := 64 + 24
	if other[entry] != 0x02 {
		t.Fatal("the digest is not the table's second entry")
	}
	binary.LittleEndian.PutUint64(other[entry+16:], 32)
	source := must(Open(ctx, BytesSource(other)))
	if _, ok := source.Digest(); ok {
		t.Fatal("a digest by an unknown algorithm was read")
	}
	if holds := must(companion.BoundTo(source)); holds {
		t.Fatal("bound to a file with no digest")
	}
}

func TestABoundSourceIsWrittenAndReadBack(t *testing.T) {
	ctx := context.Background()
	build := func(meta []byte) *Index {
		b := must(NewBuilder(DefaultWriteOptions()))
		must(b.AddDocument([]byte("0")))
		if err := b.AddPosting([]byte("x"), 0, 1); err != nil {
			t.Fatal(err)
		}
		return must(Open(ctx, BytesSource(must(b.Finish(meta)))))
	}
	hash := "sha2-256:" + strings.Repeat("0", 64)
	names := openFixture(t, "names")
	digest, _ := names.Digest()
	length, _ := names.FileLength()
	bound := build(must((&Metadata{
		GeneratorName: GeneratorName,
		Sources:       []Provenance{{ContentHash: hash}, {ContentHash: hash, Digest: digest, Length: uint64(length)}},
		TokenizerID:   "identity",
	}).Encode()))
	if holds := must(bound.BoundTo(names)); !holds {
		t.Fatal("not bound to the source it names")
	}
	if holds := must(bound.BoundTo(openFixture(t, "names-delta"))); holds {
		t.Fatal("bound to another file")
	}
	// Built against nothing, a file still has a digest of its own.
	if _, ok := bound.Digest(); !ok {
		t.Fatal("a file this writer wrote has no digest")
	}

	for name, source := range map[string]Provenance{
		"a length without a digest": {ContentHash: hash, Length: 1},
		"a digest not in hex":       {ContentHash: hash, Digest: "sha2-256:XYZ", Length: 1},
	} {
		if _, err := (&Metadata{GeneratorName: GeneratorName, Sources: []Provenance{source}, TokenizerID: "identity"}).Encode(); err == nil {
			t.Errorf("%s: written", name)
		}
	}
	tokenizer := map[string]any{"id": "identity", "params": map[string]any{}}
	for name, entry := range map[string]any{
		"a digest without a length": map[string]any{"content_hash": hash, "digest": digest},
		"a digest not in hex":       map[string]any{"content_hash": hash, "digest": "sha2-256:XYZ", "length": uint64(length)},
		"a digest that is no text":  map[string]any{"content_hash": hash, "digest": uint64(1), "length": uint64(length)},
		// Every entry is a map (SPEC.md §6), and one that is not is malformed.
		"an entry that is no map": "names.mokuji",
	} {
		file := build(must(EncodeCBOR(map[string]any{"generation": uint64(0), "source": []any{entry}, "tokenizer": tokenizer})))
		_, err := file.BoundTo(names)
		var format *FormatError
		if !errors.As(err, &format) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func sumOf(data []byte) []byte {
	sum := sha256.Sum256(data)
	return sum[:]
}

func TestACountryIsTwoLettersInEitherCase(t *testing.T) {
	// `jp` is `JP`, rather than a code no region states, which would leave
	// out every segment that states one.
	ctx := context.Background()
	path := filepath.Join(fixtures, "collection.json")
	lower := must(OpenCollection(ctx, path, &CollectionOptions{Countries: []string{"jp"}}))
	t.Cleanup(func() { _ = lower.Close() })
	if len(lower.Segments) != 2 {
		t.Fatalf("%d segments", len(lower.Segments))
	}
	for _, code := range []string{"JPN", "J", "1P", "日本", ""} {
		if _, err := OpenCollection(ctx, path, &CollectionOptions{Countries: []string{code}}); !errors.Is(err, ErrCountryCode) {
			t.Errorf("%q: %v", code, err)
		}
		if _, err := NewCollection(ctx, fixtureManifest(t), "", &CollectionOptions{Countries: []string{code}}); !errors.Is(err, ErrCountryCode) {
			t.Errorf("%q: %v", code, err)
		}
	}
}
