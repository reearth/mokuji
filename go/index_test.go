package mokuji

// The reader beyond the conformance cases: the same checks the other
// readers' tests make, and what is particular to reading from a path or a
// URL here.

import (
	"bytes"
	"compress/flate"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// countingSource counts reads itself, so a count is not only the reader's
// word for it.
type countingSource struct {
	Source
	mu    sync.Mutex
	reads int
	bytes int64
}

func (s *countingSource) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	data, err := s.Source.ReadRange(ctx, offset, length)
	s.mu.Lock()
	s.reads++
	s.bytes += int64(len(data))
	s.mu.Unlock()
	return data, err
}

func (s *countingSource) Size() int64 { return s.Source.(Sizer).Size() }

// must is v, or a failed test. A panic fails the test it happens in, which is
// all a test here needs of an error it does not expect.
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func termsOf(entries []TermEntry) []string {
	out := []string{}
	for _, e := range entries {
		out = append(out, string(e.Term))
	}
	return out
}

func TestMetadata(t *testing.T) {
	names := openFixture(t, "names")
	if names.License != "CC0-1.0" || names.Attribution != "Mokuji conformance fixtures" {
		t.Fatalf("license %q, attribution %q", names.License, names.Attribution)
	}
	tiny := openFixture(t, "tiny")
	if tiny.License != "" || tiny.Attribution != "" {
		t.Fatal("tiny states no license or credit")
	}

	// A float, a boolean and a null in attrs, and any value under a key no
	// version defines (cases.toml, `tiny-lenient`): the same attrs in every
	// reader.
	lenient := openFixture(t, "tiny-lenient")
	if a := lenient.Attrs; len(a) != 3 || a["note"] != nil || a["ratio"] != 0.5 || a["public"] != true {
		t.Fatalf("attrs %#v", a)
	}
	if _, ok := lenient.Attrs["note"]; !ok {
		t.Fatal("attrs has no note")
	}

	// What a file was derived from. Neither date is required, and a file
	// that states none says nothing.
	if len(tiny.Sources) != 1 {
		t.Fatalf("%d sources", len(tiny.Sources))
	}
	source := tiny.Sources[0]
	if !regexp.MustCompile(`^sha2-256:[0-9a-f]{64}$`).MatchString(source.ContentHash) ||
		source.URI != "conformance/fixtures/tiny.corpus.txt" || source.Retrieved != "" || source.Modified != "" {
		t.Fatalf("%+v", source)
	}

	// What wrote it, and how: the writer's parameters, and any a pipeline
	// added beside them.
	if g := tiny.Generator; g.Name != "build_fixtures.py" || g.Version != "0.1" ||
		g.Params["terms_per_block"] != uint64(2) || g.Params["payload"] != "opaque" {
		t.Fatalf("%+v", g)
	}

	if id := openFixture(t, "dict").TokenizerID; id != "identity" {
		t.Fatal(id)
	}
	if names.TokenizerID != "name-list" {
		t.Fatal(names.TokenizerID)
	}

	// The statistics scoring needs.
	if tiny.NumDocs != 4 || tiny.SumDocLen != 8 || !slices.Equal(tiny.DocLengths, []uint64{2, 2, 2, 2}) {
		t.Fatalf("%d %d %v", tiny.NumDocs, tiny.SumDocLen, tiny.DocLengths)
	}

	extra := openFixture(t, "tiny-extra")
	unknown := false
	for id := range extra.Sections {
		unknown = unknown || id >= 0x8000
	}
	if !unknown {
		t.Fatal("the application's section is not listed")
	}
}

func TestOpeningCostsOneRead(t *testing.T) {
	source := &countingSource{Source: BytesSource(fixtureBytes(t, "tiny"))}
	index := must(Open(context.Background(), source))
	if source.reads != 1 || index.Stats().Requests != 1 {
		t.Fatalf("%d reads, %d counted", source.reads, index.Stats().Requests)
	}
}

// oneDocumentABlock is a file of docs documents, one to a payload block, so
// that its payload offsets, which are resident, take 8 bytes a document. It is
// raw: a million blocks deflated one by one would make it slow for nothing it
// asks about.
func oneDocumentABlock(t *testing.T, docs int) []byte {
	return oneDocumentABlockWith(t, docs, nil)
}

// oneDocumentABlockWith is the same, with its payload offsets in chunks as
// chunks says.
func oneDocumentABlockWith(t *testing.T, docs int, chunks *OffsetChunkOptions) []byte {
	options := DefaultWriteOptions()
	options.DocsPerPayloadBlock = 1
	options.Compress = false
	options.PayloadOffsetChunks = chunks
	b := must(NewBuilder(options))
	for doc := range docs {
		if _, err := b.AddDocument([]byte(strconv.Itoa(doc))); err != nil {
			t.Fatal(err)
		}
	}
	for doc := range docs {
		if err := b.AddPosting([]byte("all"), doc, 1); err != nil {
			t.Fatal(err)
		}
	}
	meta := must((&Metadata{GeneratorName: GeneratorName, TokenizerID: "identity"}).Encode())
	return must(b.Finish(meta))
}

func TestAResidentSetThatFitsTheOpeningReadCostsThatReadAlone(t *testing.T) {
	// 12 KB of payload offsets, within the 16 KiB a reader asks for first of
	// a file whose length it knows.
	source := &countingSource{Source: BytesSource(oneDocumentABlock(t, 1_500))}
	must(Open(context.Background(), source))
	if source.reads != 1 {
		t.Fatalf("%d reads", source.reads)
	}
}

func TestAResidentSetPastTheOpeningReadOfItsFileCostsOneReadMore(t *testing.T) {
	// 160 KB of payload offsets in a file of 290 KB: the opening read is a
	// 256th of a file whose length is known, at least 16 KiB, so this is the
	// rare file whose resident set is most of it.
	source := &countingSource{Source: BytesSource(oneDocumentABlock(t, 20_000))}
	must(Open(context.Background(), source))
	if source.reads != 2 {
		t.Fatalf("%d reads", source.reads)
	}
}

func TestALengthTheCallerExpectsSizesTheOpeningReadOfASourceThatCannotSayIt(t *testing.T) {
	// A file of 290 KB, from a source that does not say its length, as a URL
	// cannot before it answers: 256 KiB of it at first, or 16 KiB of it, a
	// 256th of the file being less, when the caller says how long to expect
	// it to be, as a manifest does.
	data := oneDocumentABlock(t, 20_000)
	src := &askedOf{Source: BytesSource(data), size: -1}
	must(OpenWith(context.Background(), src, OpenOptions{ExpectedLength: int64(len(data))}))
	if src.asked[0] != 16*1024 {
		t.Fatalf("asked %v", src.asked)
	}
	// One shorter than a header is no length a file could have, and is
	// ignored.
	src.asked = nil
	must(OpenWith(context.Background(), src, OpenOptions{ExpectedLength: 10}))
	if src.asked[0] != 256*1024 {
		t.Fatalf("asked %v", src.asked)
	}
}

// learns says the file's length once it has been read from, as a URL does.
type learns struct {
	Source
	size int64
	read bool
}

func (s *learns) Size() int64 {
	if !s.read {
		return -1
	}
	return s.size
}

func (s *learns) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	s.read = true
	return s.Source.ReadRange(ctx, offset, length)
}

// cut says one length and reads a byte less.
type cut struct {
	Source
	size int64
}

func (s cut) Size() int64 { return s.size }

func (s cut) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	data, err := s.Source.ReadRange(ctx, offset, length)
	if err == nil && offset+int64(len(data)) >= s.size {
		data = data[:len(data)-1]
	}
	return data, err
}

func TestAShortOpeningReadIsTheWholeFileOnlyWhereTheSourceSaysTheFileEndsThere(t *testing.T) {
	// SPEC.md §8: partial data would be indistinguishable from a file cut
	// short, which the Rust reader refuses to open; so does every other.
	ctx := context.Background()
	data := oneDocumentABlock(t, 50)
	if _, err := Open(ctx, struct{ Source }{BytesSource(data)}); err == nil || !strings.Contains(err.Error(), "cannot say how long the file is") {
		t.Fatalf("got %v", err)
	}
	// A source that learns the length from its first answer may say it then.
	index := must(Open(ctx, &learns{Source: BytesSource(data), size: int64(len(data))}))
	if n, ok := index.FileLength(); !ok || n != int64(len(data)) {
		t.Fatalf("length %d %v", n, ok)
	}
	// One that says another length than it reads is refused.
	if _, err := Open(ctx, cut{Source: BytesSource(data), size: int64(len(data))}); err == nil || !strings.Contains(err.Error(), "of a file of") {
		t.Fatalf("got %v", err)
	}
}

// oneSegment is a manifest of one segment, data, said to be length bytes.
func oneSegment(data []byte, length int64) Manifest {
	sum := sha256.Sum256(data)
	return Manifest{MokujiManifest: "0.1", Generation: 1, Segments: []ManifestSegment{
		{Path: "a.mokuji", ContentHash: "sha2-256:" + hex.EncodeToString(sum[:]), Length: length},
	}}
}

func TestACollectionSizesAURLSegmentsOpeningReadToTheLengthItsManifestSays(t *testing.T) {
	ctx := context.Background()
	data := oneDocumentABlock(t, 1_500)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.mokuji"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.FileServer(http.Dir(dir)))
	defer server.Close()
	right := oneSegment(data, int64(len(data)))
	collection := must(NewCollection(ctx, &right, server.URL+"/collection.json", nil))
	defer func() { _ = collection.Close() }()
	if s := collection.Segments[0].Stats(); s.Requests != 1 || s.Bytes != 16*1024 {
		t.Fatalf("got %+v", s)
	}
	// The URL says its length in its answer, so a manifest that says another
	// is caught all the same.
	wrong := oneSegment(data, int64(len(data))-1)
	if _, err := NewCollection(ctx, &wrong, server.URL+"/collection.json", nil); err == nil || !strings.Contains(err.Error(), "not the") {
		t.Fatalf("got %v", err)
	}
}

func TestACollectionRefusesAURLThatDoesNotSayItsLength(t *testing.T) {
	// MANIFEST.md §2: a segment of another length is refused, so one whose
	// length nothing says is refused too, rather than taken on trust.
	ctx := context.Background()
	data := oneDocumentABlock(t, 50)
	if len(data) >= 16*1024 {
		t.Fatalf("%d bytes", len(data))
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var first, last int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &first, &last); err != nil {
			t.Errorf("range %q", r.Header.Get("Range"))
			return
		}
		end := min(last+1, len(data))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/*", first, end-1))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data[first:end])
	}))
	defer server.Close()
	right := oneSegment(data, int64(len(data)))
	if _, err := NewCollection(ctx, &right, server.URL+"/collection.json", nil); err == nil || !strings.Contains(err.Error(), "its source does not say its length") {
		t.Fatalf("got %v", err)
	}
	// Asked for more than there is, it answers short, and nothing says the
	// file ends there.
	if _, err := OpenURL(ctx, server.URL+"/a.mokuji"); err == nil || !strings.Contains(err.Error(), "cannot say how long the file is") {
		t.Fatalf("got %v", err)
	}
}

func TestACollectionChecksASourceAgainstItsManifestOnlyWhereTheSourceSaysItsLength(t *testing.T) {
	ctx := context.Background()
	data := oneDocumentABlock(t, 1_500)
	options := &CollectionOptions{
		SourceFor: func(context.Context, string) (Source, error) { return BytesSource(data), nil },
	}
	right := oneSegment(data, int64(len(data)))
	collection := must(NewCollection(ctx, &right, "collection.json", options))
	if s := collection.Segments[0].Stats(); s.Requests != 1 || s.Bytes != 16*1024 {
		t.Fatalf("got %+v", s)
	}
	wrong := oneSegment(data, int64(len(data))-1)
	if _, err := NewCollection(ctx, &wrong, "collection.json", options); err == nil || !strings.Contains(err.Error(), "not the") {
		t.Fatalf("got %v", err)
	}
	// One that cannot say it is refused, whatever it reads.
	large := oneDocumentABlock(t, 20_000)
	hidden := &CollectionOptions{
		SourceFor: func(context.Context, string) (Source, error) { return struct{ Source }{BytesSource(large)}, nil },
	}
	whole := oneSegment(large, int64(len(large)))
	if _, err := NewCollection(ctx, &whole, "collection.json", hidden); err == nil || !strings.Contains(err.Error(), "its source does not say its length") {
		t.Fatalf("got %v", err)
	}
}

func TestAServerThatAnswersASmallFileWholeSaysItsLengthByIt(t *testing.T) {
	// SPEC.md §8 refuses a short read taken on its own word; a whole body,
	// status 200, is the server's word for where the file ends, so a small
	// file still opens. More than was asked is a server that ignored the
	// range.
	ctx := context.Background()
	small := fixtureBytes(t, "names")
	large := oneDocumentABlock(t, 20_000)
	// Whole, status 200, when the range covers the file, as some servers
	// answer; a range otherwise.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var first, last int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &first, &last); err != nil || first == 0 && last >= len(small)-1 {
			_, _ = w.Write(small)
			return
		}
		end := min(last+1, len(small))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", first, end-1, len(small)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(small[first:end])
	}))
	defer server.Close()
	index := must(OpenURL(ctx, server.URL+"/names.mokuji"))
	if n, ok := index.FileLength(); !ok || n != int64(len(small)) {
		t.Fatalf("length %d %v", n, ok)
	}
	done := must(index.Complete(ctx, "bl", 2))
	if !slices.Equal(done.Payloads, []string{"Black Sea", "Black Forest"}) {
		t.Fatalf("got %v", done.Payloads)
	}
	ignoring := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(large)
	}))
	defer ignoring.Close()
	var ranged *RangeError
	if _, err := OpenURL(ctx, ignoring.URL+"/a.mokuji"); !errors.As(err, &ranged) {
		t.Fatalf("got %v", err)
	}
}

func TestARangeAnsweredFromAnotherOffsetIsRefused(t *testing.T) {
	// However many bytes it holds: the opening read starts where it was
	// asked to, and the first read past it does not.
	ctx := context.Background()
	data := oneDocumentABlock(t, 20_000)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var first, last int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &first, &last); err != nil {
			t.Errorf("range %q", r.Header.Get("Range"))
			return
		}
		if first > 0 {
			first, last = first+1, last+1
		}
		end := min(last+1, len(data))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", first, end-1, len(data)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data[first:end])
	}))
	defer server.Close()
	index := must(OpenURL(ctx, server.URL+"/a.mokuji"))
	if _, err := index.Search(ctx, "all"); err == nil || !strings.Contains(err.Error(), "answered bytes") {
		t.Fatalf("got %v", err)
	}
}

// askedOf is a source that records what is asked of it.
type askedOf struct {
	Source
	size  int64
	asked []int64
}

func (s *askedOf) Size() int64 { return s.size }

func (s *askedOf) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	s.asked = append(s.asked, length)
	return s.Source.ReadRange(ctx, offset, length)
}

func TestTheOpeningReadIsA256thOfAFileWhoseLengthIsKnown(t *testing.T) {
	// A file of 8 MiB, the end of it zeros past its sections: the first read
	// asks for 32 KiB of it, between the floor of 16 KiB and the cap of 256
	// KiB.
	data := make([]byte, 8<<20)
	copy(data, oneDocumentABlock(t, 1_500))
	src := &askedOf{Source: BytesSource(data), size: int64(len(data))}
	must(Open(context.Background(), src))
	if src.asked[0] != 32<<10 {
		t.Fatalf("asked %v", src.asked)
	}
}

func TestAResidentDictionaryPastWhatOpeningReadCostsOneReadMore(t *testing.T) {
	// The 290 KB file again: opening reads its first 16 KiB and then the rest
	// of its offsets, and the dictionary lies past both, after the postings.
	data := oneDocumentABlock(t, 20_000)
	plain := &countingSource{Source: BytesSource(data)}
	must(Open(context.Background(), plain))
	held := &countingSource{Source: BytesSource(data)}
	must(OpenWith(context.Background(), held, OpenOptions{ResidentDictionary: true}))
	if plain.reads != 2 || held.reads != 3 {
		t.Fatalf("%d reads, and %d holding the dictionary", plain.reads, held.reads)
	}
}

func TestAnApplicationsSectionReadsBackAsWrittenRawOrDeflated(t *testing.T) {
	ctx := context.Background()
	meta := must((&Metadata{GeneratorName: GeneratorName, TokenizerID: "identity"}).Encode())
	b := must(NewBuilder(DefaultWriteOptions()))
	if err := b.AddPosting([]byte("a"), must(b.AddDocument([]byte("x"))), 1); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 4096)
	for i := range data {
		data[i] = byte(i * 7 % 13)
	}
	// Before 0x8001, which stays last.
	if err := b.AddSection(0x8000, nil); err != nil {
		t.Fatal(err)
	}
	if err := b.AddSection(0x8001, data); err != nil {
		t.Fatal(err)
	}
	file := must(b.Finish(meta))
	index := must(Open(ctx, BytesSource(file)))
	before := index.Stats().Requests
	if got := must(index.ApplicationSection(ctx, 0x8001)); !bytes.Equal(got, data) {
		t.Fatalf("got %d bytes", len(got))
	}
	if n := index.Stats().Requests - before; n != 1 {
		t.Fatalf("%d reads", n)
	}
	if got, err := index.ApplicationSection(ctx, 0x8002); got != nil || err != nil {
		t.Fatalf("an absent section gave %v, %v", got, err)
	}
	empty := index.Stats().Requests
	if got, err := index.ApplicationSection(ctx, 0x8000); got == nil || len(got) != 0 || err != nil {
		t.Fatalf("an empty section gave %v, %v", got, err)
	}
	if index.Stats().Requests != empty {
		t.Fatal("an empty section was read")
	}
	if _, err := index.ApplicationSection(ctx, SectionPayload); err == nil {
		t.Fatal("read a section the specification defines")
	}

	// The same section deflated, as a writer may store it (SPEC.md §5.6): the
	// writer places it last, so it can be replaced in place.
	s := index.Sections[0x8001]
	if s.Offset+s.Length != uint64(len(file)) {
		t.Fatal("the section is not last")
	}
	var packed bytes.Buffer
	w := must(flate.NewWriter(&packed, flate.DefaultCompression))
	w.Write(data)
	w.Close()
	unit := append([]byte{0x80, 0x20}, packed.Bytes()...) // varint 4096, then the stream
	patched := append(append([]byte{}, file[:s.Offset]...), unit...)
	table := binary.LittleEndian.Uint64(file[32:])
	for i := uint64(0); i < uint64(len(index.Sections)); i++ {
		at := table + i*24
		// The empty one deflated too: no unit to decode, and nothing read.
		if binary.LittleEndian.Uint16(patched[at:]) == 0x8000 {
			patched[at+2] = codecDeflate
		}
		if binary.LittleEndian.Uint16(patched[at:]) == 0x8001 {
			patched[at+2] = codecDeflate
			binary.LittleEndian.PutUint64(patched[at+16:], uint64(len(unit)))
		}
	}
	reopened := must(Open(ctx, BytesSource(patched)))
	got := must(reopened.ApplicationSection(ctx, 0x8001))
	if !bytes.Equal(got, data) {
		t.Fatalf("deflated, got %d bytes", len(got))
	}
	before = reopened.Stats().Requests
	if got, err := reopened.ApplicationSection(ctx, 0x8000); got == nil || len(got) != 0 || err != nil {
		t.Fatalf("an empty deflated section gave %v, %v", got, err)
	}
	if reopened.Stats().Requests != before {
		t.Fatal("an empty deflated section was read")
	}
}

func TestPayloadBytesIsOpaquePayloadAsStoredWherePayloadSpanDecodesItAsText(t *testing.T) {
	ctx := context.Background()
	meta := must((&Metadata{GeneratorName: GeneratorName, TokenizerID: "identity"}).Encode())
	// Bytes that are not UTF-8: text would turn them into replacement
	// characters.
	stored := [][]byte{{0xff, 0x00, 0xc3}, {0x80}}
	b := must(NewBuilder(DefaultWriteOptions()))
	for _, data := range stored {
		must(b.AddDocument(data))
	}
	for doc, term := range []string{"a", "b"} {
		if err := b.AddPosting([]byte(term), doc, 1); err != nil {
			t.Fatal(err)
		}
	}
	index := must(Open(ctx, BytesSource(must(b.Finish(meta)))))
	got := must(index.PayloadBytes(ctx, []int{1, 0}))
	if !reflect.DeepEqual(got, [][]byte{stored[1], stored[0]}) {
		t.Fatalf("got %v", got)
	}
	if text := must(index.PayloadSpan(ctx, []int{0}))[0]; !strings.Contains(text, "\ufffd") {
		t.Fatalf("payload decoded as text kept bytes that are not UTF-8: %q", text)
	}
	// Integers are not bytes, and are refused rather than written out.
	ints := DefaultWriteOptions()
	ints.Payload = PayloadEncoding{Ints: true, ValuesPerDoc: 1}
	nb := must(NewBuilder(ints))
	must(nb.AddDocumentValues([]int64{7}))
	if err := nb.AddPosting([]byte("a"), 0, 1); err != nil {
		t.Fatal(err)
	}
	numbers := must(Open(ctx, BytesSource(must(nb.Finish(meta)))))
	if _, err := numbers.PayloadBytes(ctx, []int{0}); err == nil || !strings.Contains(err.Error(), "not opaque bytes") {
		t.Fatalf("integers read as bytes: %v", err)
	}
}

func TestAsBytesGivesEveryQuerysPayloadAsStoredAtTheReadsTextCosts(t *testing.T) {
	ctx := context.Background()
	// Each query twice, on a file opened afresh each time, as text and as
	// bytes: the bytes are the text's, and the requests the same.
	asText := func(texts []string) [][]byte {
		out := make([][]byte, len(texts))
		for i, text := range texts {
			out[i] = []byte(text)
		}
		return out
	}
	check := func(name string, ask func(*Index, ...PayloadOption) ([]string, [][]byte)) {
		t.Helper()
		plain := openFixture(t, "names")
		texts, none := ask(plain)
		binary := openFixture(t, "names")
		empty, bytes := ask(binary, AsBytes())
		if len(texts) == 0 || none != nil || !reflect.DeepEqual(bytes, asText(texts)) || slices.ContainsFunc(empty, func(s string) bool { return s != "" }) {
			t.Errorf("%s: text %q, bytes %q", name, texts, bytes)
		}
		if plain.Stats().Requests != binary.Stats().Requests {
			t.Errorf("%s: %d requests as text, %d as bytes", name, plain.Stats().Requests, binary.Stats().Requests)
		}
	}
	check("Search", func(ix *Index, options ...PayloadOption) ([]string, [][]byte) {
		search := []SearchOption{Any()}
		if len(options) > 0 {
			search = append(search, AsBytes())
		}
		r := must(ix.Search(ctx, "Black Sea", search...))
		var texts []string
		var bytes [][]byte
		for _, ranked := range r.Results {
			texts = append(texts, ranked.Payload)
			if ranked.PayloadBytes != nil {
				bytes = append(bytes, ranked.PayloadBytes)
			}
		}
		return texts, bytes
	})
	check("Complete", func(ix *Index, options ...PayloadOption) ([]string, [][]byte) {
		c := must(ix.Complete(ctx, "bl", 10, options...))
		return c.Payloads, c.PayloadBytes
	})
	check("Lookup", func(ix *Index, options ...PayloadOption) ([]string, [][]byte) {
		l := must(ix.Lookup(ctx, "bl", 10, options...))
		var texts []string
		var bytes [][]byte
		for _, r := range l.Results {
			texts = append(texts, r.Payload)
			if r.PayloadBytes != nil {
				bytes = append(bytes, r.PayloadBytes)
			}
		}
		return texts, bytes
	})
	check("LookupPrefix", func(ix *Index, options ...PayloadOption) ([]string, [][]byte) {
		hits := must(LookupPrefix(ctx, ix, ix.Normalize("bl"), 10, nil, options...))
		var texts []string
		var bytes [][]byte
		for _, h := range hits {
			texts = append(texts, h.Payload)
			if h.PayloadBytes != nil {
				bytes = append(bytes, h.PayloadBytes)
			}
		}
		return texts, bytes
	})

	// A collection's, the same, and the hits' payload asked by itself.
	collectionCheck := func(name string, ask func(*Collection, ...PayloadOption) ([]string, [][]byte)) {
		t.Helper()
		plain := openCollectionFixture(t)
		texts, none := ask(plain)
		binary := openCollectionFixture(t)
		empty, bytes := ask(binary, AsBytes())
		if len(texts) == 0 || none != nil || empty != nil || !reflect.DeepEqual(bytes, asText(texts)) {
			t.Errorf("%s: text %q, bytes %q", name, texts, bytes)
		}
		if plain.Stats().Requests != binary.Stats().Requests {
			t.Errorf("%s: %d requests as text, %d as bytes", name, plain.Stats().Requests, binary.Stats().Requests)
		}
	}
	collectionCheck("Collection.Complete", func(c *Collection, options ...PayloadOption) ([]string, [][]byte) {
		r := must(c.Complete(ctx, "black", 10, options...))
		return r.Payloads, r.PayloadBytes
	})
	collectionCheck("Collection.Candidates", func(c *Collection, options ...PayloadOption) ([]string, [][]byte) {
		r := must(c.Candidates(ctx, "black", 10, options...))
		return r.Payloads, r.PayloadBytes
	})
	collectionCheck("Collection.Search", func(c *Collection, options ...PayloadOption) ([]string, [][]byte) {
		r := must(c.Search(ctx, "Tokyo", 10, options...))
		return r.Payloads, r.PayloadBytes
	})
	collectionCheck("Collection.PayloadBytes", func(c *Collection, options ...PayloadOption) ([]string, [][]byte) {
		hits := []Hit{{1, 1}, {0, 4}}
		if len(options) > 0 {
			return nil, must(c.PayloadBytes(ctx, hits))
		}
		return must(c.Payloads(ctx, hits)), nil
	})

	// Integers are not bytes, and are refused as Index.PayloadBytes refuses
	// them.
	dict := openFixture(t, "dict")
	refused := func(name string, err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "not opaque bytes") {
			t.Errorf("%s: integers read as bytes: %v", name, err)
		}
	}
	marunouchi := dict.Normalize("東京都千代田区丸の内")
	_, err := dict.Search(ctx, "東京都千代田区丸の内1丁目1番1号", AsBytes())
	refused("Search", err)
	_, err = dict.Complete(ctx, marunouchi, 3, AsBytes())
	refused("Complete", err)
	_, err = dict.Lookup(ctx, marunouchi, 3, AsBytes())
	refused("Lookup", err)
	_, err = LookupPrefix(ctx, dict, marunouchi, 3, nil, AsBytes())
	refused("LookupPrefix", err)
	data := fixtureBytes(t, "dict")
	manifest := oneSegment(data, int64(len(data)))
	numbers := must(NewCollection(ctx, &manifest, "collection.json", &CollectionOptions{
		SourceFor: func(context.Context, string) (Source, error) { return BytesSource(data), nil },
	}))
	_, err = numbers.Complete(ctx, marunouchi, 3, AsBytes())
	refused("Collection.Complete", err)
	_, err = numbers.PayloadBytes(ctx, []Hit{{0, 0}})
	refused("Collection.PayloadBytes", err)
}

func TestAResidentSetOfMegabytesCostsOneReadMore(t *testing.T) {
	// 9.6 MB of payload offsets, read in one span after the opening read,
	// however wide.
	source := &countingSource{Source: BytesSource(oneDocumentABlock(t, 1_200_000))}
	must(Open(context.Background(), source))
	if source.reads != 2 {
		t.Fatalf("%d reads", source.reads)
	}
}

func TestOffsetsInChunksCostNothingAtOpenAndAReadAChunk(t *testing.T) {
	// The same 1,200,000 blocks with the writer's default: offsets in chunks
	// of 16,384 blocks, so what is resident is 616 bytes of chunk index, and
	// opening is the opening read alone (SPEC.md §5.5.1a).
	ctx := context.Background()
	source := &countingSource{Source: BytesSource(oneDocumentABlockWith(t, 1_200_000, DefaultWriteOptions().PayloadOffsetChunks))}
	index := must(Open(ctx, source))
	if source.reads != 1 {
		t.Fatalf("%d reads to open", source.reads)
	}
	index.Coalesce = false

	// Two documents in one chunk, and one in another: two chunks, three
	// blocks.
	source.reads = 0
	got := must(index.PayloadSpan(ctx, []int{5, 16_000, 900_000}))
	if source.reads != 5 || !slices.Equal(got, []string{"5", "16000", "900000"}) {
		t.Fatalf("%q in %d reads", got, source.reads)
	}

	// Held once read: the same chunks again cost only their blocks.
	source.reads = 0
	must(index.PayloadSpan(ctx, []int{6, 900_001}))
	if source.reads != 2 {
		t.Fatalf("%d reads with the chunks held", source.reads)
	}
}

func TestOffsetsInChunksHeldFromOpenCostOneReadAndNoneAQuery(t *testing.T) {
	// The same file, its chunks read at open: one read more, however many
	// chunks, and then a query reads only its blocks.
	ctx := context.Background()
	source := &countingSource{Source: BytesSource(oneDocumentABlockWith(t, 1_200_000, DefaultWriteOptions().PayloadOffsetChunks))}
	index := must(OpenWith(ctx, source, OpenOptions{ResidentPayloadOffsets: true}))
	if source.reads != 2 {
		t.Fatalf("%d reads to open", source.reads)
	}
	index.Coalesce = false
	source.reads = 0
	got := must(index.PayloadSpan(ctx, []int{5, 16_000, 900_000, 1_199_999}))
	if source.reads != 4 || !slices.Equal(got, []string{"5", "16000", "900000", "1199999"}) {
		t.Fatalf("%q in %d reads", got, source.reads)
	}
}

func TestReadsADeflatedFile(t *testing.T) {
	// The fixtures the other implementations reproduce byte for byte are
	// stored raw, so without this decompression is never exercised.
	index := openFixture(t, "dict-deflate")
	found := must(index.Lookup(context.Background(), "東京都千代田区丸の内1丁目1番1号", 10))
	if len(found.Results) != 1 || found.Results[0].Payload != "139.767201,35.681560" {
		t.Fatalf("%+v", found.Results)
	}
}

func TestAPrefixRangeCostsTheReadsTheSpecificationSays(t *testing.T) {
	ctx := context.Background()
	index := openUncoalesced(t, "dict")
	found := must(index.Lookup(ctx, "東京都千代田区丸の内", 100))
	// Two term blocks of two terms hold the three matches, and their
	// documents span two payload blocks. No postings: they are implied.
	if len(found.Results) != 3 || index.Stats().Requests != 4 {
		t.Fatalf("%d results in %d reads", len(found.Results), index.Stats().Requests)
	}

	// The two payload blocks are neighbours, so a reader that coalesces reads
	// them as one.
	index.Coalesce = true
	index.ResetStats()
	must(index.Lookup(ctx, "東京都千代田区丸の内", 100))
	if n := index.Stats().Requests; n != 3 {
		t.Fatalf("%d reads coalesced", n)
	}
}

func TestReportsEveryRequest(t *testing.T) {
	index := openFixture(t, "dict")
	var seen []RequestInfo
	index.OnRequest = func(r RequestInfo) { seen = append(seen, r) }
	index.ResetStats()
	must(index.Lookup(context.Background(), "東京都千代田区丸の内", 100))
	var total int64
	for _, r := range seen {
		total += r.Length
	}
	if len(seen) != index.Stats().Requests || total != index.Stats().Bytes {
		t.Fatalf("%d requests of %d bytes reported, %+v counted", len(seen), total, index.Stats())
	}
}

func TestRangeReturnsTheTermsBetweenTwoKeysBothInclusive(t *testing.T) {
	ctx := context.Background()
	index := openFixture(t, "dict")
	terms := func(low, high string, limit int) []string {
		return termsOf(must(index.Range(ctx, low, high, limit)))
	}
	for _, c := range []struct {
		low, high string
		limit     int
		want      []string
	}{
		{"東京都千代田区丸の内1丁目1番2号", "東京都港区赤坂1丁目1番1号", 0,
			[]string{"東京都千代田区丸の内1丁目1番2号", "東京都千代田区丸の内2丁目1番1号", "東京都港区赤坂1丁目1番1号"}},
		// Neither end has to be a term.
		{"東京都千代田区丸の内1丁目1番1号a", "東京都千代田区丸の内3", 0,
			[]string{"東京都千代田区丸の内1丁目1番2号", "東京都千代田区丸の内2丁目1番1号"}},
		{"東京都", "東京都千代田区丸の内9", 1, []string{"東京都千代田区丸の内1丁目1番1号"}},
	} {
		if got := terms(c.low, c.high, c.limit); !slices.Equal(got, c.want) {
			t.Fatalf("%s to %s: %q", c.low, c.high, got)
		}
	}
	// Both ends sort before the first block, so the resident index says the
	// range is empty without reading anything.
	index.ResetStats()
	if got := terms("北海道", "千葉県", 0); len(got) != 0 || index.Stats().Requests != 0 {
		t.Fatalf("%q in %d reads", got, index.Stats().Requests)
	}
}

func TestExactFindsATermWithoutCompletingIt(t *testing.T) {
	ctx := context.Background()
	index := openFixture(t, "tiny")
	// `tiny` is a document collection, so a term is a word.
	if entry := must(index.Exact(ctx, "tokyo")); entry == nil || string(entry.Term) != "tokyo" {
		t.Fatalf("%+v", entry)
	}
	for _, absent := range []string{"toky", "tokyoo", ""} {
		if entry := must(index.Exact(ctx, absent)); entry != nil {
			t.Fatalf("%q found %q", absent, entry.Term)
		}
	}
}

func TestExactCostsOneDictionaryRead(t *testing.T) {
	ctx := context.Background()
	source := &countingSource{Source: BytesSource(fixtureBytes(t, "tiny"))}
	index := must(Open(ctx, source))
	// The block a term would be in is answerable from the resident index, so
	// a term that is absent costs exactly what a term that is present does.
	before := source.reads
	must(index.Exact(ctx, "tokyo"))
	must(index.Exact(ctx, "nowhere"))
	if n := source.reads - before; n != 2 {
		t.Fatalf("%d reads", n)
	}
}

func TestATermBeforeEveryBlockCostsNoReadAtAll(t *testing.T) {
	ctx := context.Background()
	// `aomori` sorts before `chiyoda`, the first boundary key, so the
	// resident index settles it without touching the file (SPEC.md §5.3.2).
	index := openFixture(t, "tiny")
	index.ResetStats()
	if must(index.Exact(ctx, "aomori")) != nil || len(must(index.Prefix(ctx, "a", 20))) != 0 {
		t.Fatal("found what sorts before every term")
	}
	if n := index.Stats().Requests; n != 0 {
		t.Fatalf("%d reads", n)
	}
	// A prefix of the first term is not before it in that sense.
	if got := termsOf(must(index.Prefix(ctx, "c", 20))); !slices.Equal(got, []string{"chiyoda", "chuo"}) {
		t.Fatal(got)
	}
}

func TestExactManyReadsASharedBlockOnce(t *testing.T) {
	index := openUncoalesced(t, "tiny")
	found := must(index.ExactMany(context.Background(), []string{"chiyoda", "chuo", "kyoto"}))
	if found[0] == nil || string(found[0].Term) != "chiyoda" || found[1] == nil || string(found[1].Term) != "chuo" || found[2] != nil {
		t.Fatalf("%+v", found)
	}
	// `chiyoda` and `chuo` share block 0; `kyoto` would be in block 0 too.
	if n := index.Stats().Requests; n != 1 {
		t.Fatalf("%d reads", n)
	}
}

func TestPrefixManyReadsEachBlockOnce(t *testing.T) {
	index := openUncoalesced(t, "dict")
	found := must(index.PrefixMany(context.Background(), []string{"東京都千代田区丸の内1", "東京都千代田区丸の内"}))
	if len(found[0]) != 2 || len(found[1]) != 3 || index.Stats().Requests != 2 {
		t.Fatalf("%d and %d in %d reads", len(found[0]), len(found[1]), index.Stats().Requests)
	}
}

func TestDocFreqAndThePostingsRunMustAgree(t *testing.T) {
	data := fixtureBytes(t, "tiny")
	index := must(Open(context.Background(), BytesSource(data)))
	// The first block is `entry_count`, `first_term_id`, then the first
	// entry: a front-coded key of `chiyoda` in nine bytes, then `doc_freq`.
	at := index.Sections[SectionTermBlocks].Offset + 2 + 2 + 7
	if data[at] != 1 {
		t.Fatalf("doc_freq is %d", data[at])
	}
	// Claiming two documents for a postings stated as one must be caught
	// rather than trusted.
	data[at] = 2
	broken := must(Open(context.Background(), BytesSource(data)))
	var format *FormatError
	if _, err := broken.Lookup(context.Background(), "chiyoda", 20); !errors.As(err, &format) {
		t.Fatalf("got %v", err)
	}
}

func TestRejectsWhatIsNotAMokujiFile(t *testing.T) {
	ctx := context.Background()
	var format *FormatError
	if _, err := Open(ctx, BytesSource(append([]byte("PK\x03\x04"), make([]byte, 100)...))); !errors.As(err, &format) {
		t.Fatalf("a zip: %v", err)
	}
	data := fixtureBytes(t, "tiny")
	data[8] = 1
	if _, err := Open(ctx, BytesSource(data)); !errors.As(err, &format) {
		t.Fatalf("version 1: %v", err)
	}
	if _, err := Open(ctx, BytesSource(fixtureBytes(t, "tiny")[:400])); !errors.As(err, &format) {
		t.Fatalf("truncated: %v", err)
	}
}

// A unit is its declared length, then a deflate stream that makes exactly
// that many bytes, and nothing after the stream (SPEC.md §5.6).
func TestAUnitIsItsStreamAndNothingAfterIt(t *testing.T) {
	var packed bytes.Buffer
	w := must(flate.NewWriter(&packed, flate.DefaultCompression))
	w.Write([]byte("tokyo"))
	w.Close()
	unit := append([]byte{5}, packed.Bytes()...)
	if got := must(inflate(unit)); string(got) != "tokyo" {
		t.Fatalf("got %q", got)
	}
	var format *FormatError
	for name, broken := range map[string][]byte{
		"a byte after the stream": append(slices.Clone(unit), 0),
		"a length one short":      append([]byte{4}, packed.Bytes()...),
		"a length one long":       append([]byte{6}, packed.Bytes()...),
		"a length past the bound": {0x81, 0x80, 0x80, 0x80, 0x04},
	} {
		if _, err := inflate(broken); !errors.As(err, &format) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

// Minimal width and zero padding are a writer's rules, and a reader that
// enforced them would refuse a file other readers read (SPEC.md §5.4.1).
func TestAGroupIsReadWhateverItsPaddingAndWidth(t *testing.T) {
	for name, packed := range map[string][]byte{
		"minimal":         {1, 0b11},
		"wider than need": {2, 0b0101},
		"padding set":     {1, 0b1000_0011},
	} {
		c := cursor{data: packed}
		if got := must(c.values(2)); !slices.Equal(got, []uint64{1, 1}) {
			t.Errorf("%s: got %v", name, got)
		}
	}
	var format *FormatError
	for name, packed := range map[string][]byte{
		"cut short":     {9, 0xFF},
		"wider than 64": {65, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
	} {
		c := cursor{data: packed}
		if _, err := c.values(2); !errors.As(err, &format) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

// A column is named by a string, so a name that is not UTF-8 is refused
// rather than decoded lossily into one another column might share (SPEC.md
// §5.8).
func TestAColumnNameMustBeUTF8(t *testing.T) {
	// One column, of one document: its name, a scale of zero, and a group of
	// width zero.
	column := func(name string) []byte {
		return append(append([]byte{1, byte(len(name))}, name...), 0, 0)
	}
	if got := must(decodeColumns(column("名"), 1)); got["名"] == nil {
		t.Fatalf("got %v", got)
	}
	var format *FormatError
	if _, err := decodeColumns(column("\xff"), 1); !errors.As(err, &format) {
		t.Fatalf("got %v", err)
	}
}

// Every prefix of every fixture, truncated or with a byte flipped, either
// opens and answers or fails with an error; none panics.
func TestMalformedFilesFailCleanly(t *testing.T) {
	ctx := context.Background()
	// tiny-chunked for its payload offset chunks, read after opening and as
	// untrusted as the rest (SPEC.md §8).
	for _, name := range []string{"tiny", "tiny-chunked", "dict", "dict-deflate", "names"} {
		data := fixtureBytes(t, name)
		try := func(b []byte) {
			index, err := Open(ctx, BytesSource(b))
			if err != nil {
				return
			}
			_, _ = index.Lookup(ctx, "", 100)
			_, _ = index.Complete(ctx, "b", 10)
			_, _ = index.Search(ctx, "tokyo chuo", Any())
		}
		for n := 0; n < len(data); n += 7 {
			try(data[:n])
		}
		for i := range data {
			flipped := slices.Clone(data)
			flipped[i] ^= 0xFF
			try(flipped)
		}
	}
}

func TestSearchRanksAsMokujiSearchDoes(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	// Scores to three places, as `mokuji search` prints them for the same
	// file.
	rounded := func(r *SearchResult) []string {
		out := []string{}
		for _, x := range r.Results {
			out = append(out, fmt.Sprintf("%d %.3f %s", x.Doc, x.Score, x.Payload))
		}
		return out
	}
	if got := rounded(must(tiny.Search(ctx, "tokyo chuo"))); !slices.Equal(got, []string{"1 1.050 35.671,139.772"}) {
		t.Fatal(got)
	}
	want := []string{"1 1.050 35.671,139.772", "3 0.693 34.681,135.513", "0 0.357 35.694,139.754", "2 0.357 35.664,139.698"}
	if got := rounded(must(tiny.Search(ctx, "tokyo chuo", Any()))); !slices.Equal(got, want) {
		t.Fatal(got)
	}
	probed := must(tiny.Search(ctx, "tokyo chuo", Any(), Probe(1)))
	if len(probed.Probed) != 1 || probed.Probed[0].Term != "chuo" || probed.Skipped != 1 {
		t.Fatalf("%+v", probed)
	}
	if n := must(tiny.Search(ctx, "tokyo nowhere")).Matched; n != 0 {
		t.Fatal(n)
	}
	if _, err := tiny.Search(ctx, "tokyo", Boost("absent")); err == nil {
		t.Fatal("boosted by a column that is not there")
	}
}

func TestAFilterLeavesOutDocumentsBeforeTheirPayload(t *testing.T) {
	ctx := context.Background()
	tiny := openFixture(t, "tiny")
	even := func(doc int) bool { return doc%2 == 0 }
	found := must(tiny.Search(ctx, "tokyo chuo", Any(), Filter(even), Limit(1)))
	// Ranked as without the filter, the odd ones gone: 1 and 3 outscore 0 and
	// 2, which tie and fall to document order.
	if found.Matched != 2 || len(found.Results) != 1 || found.Results[0].Doc != 0 {
		t.Fatalf("%+v", found)
	}
	unfiltered := must(tiny.Search(ctx, "tokyo chuo", Any(), Limit(4)))
	if found.Results[0].Score != unfiltered.Results[2].Score {
		t.Fatal("a filter changed a score")
	}
	none := must(tiny.Search(ctx, "tokyo chuo", Filter(even)))
	if none.Matched != 0 || len(none.Results) != 0 {
		t.Fatalf("%+v", none)
	}
}

func TestAProbeOfNothingMatchesNothing(t *testing.T) {
	// Every term left out leaves nothing to intersect, rather than an error.
	found := must(openFixture(t, "tiny").Search(context.Background(), "tokyo chuo", Probe(0)))
	if found.Matched != 0 || found.Skipped != 2 || len(found.Results) != 0 {
		t.Fatalf("%+v", found)
	}
}

func TestBoostWithoutDocumentLengthsScoresNothing(t *testing.T) {
	ctx := context.Background()
	index := openFixture(t, "dict")
	plain := must(index.Search(ctx, "東京都千代田区丸の内1丁目1番1号"))
	boosted := must(index.Search(ctx, "東京都千代田区丸の内1丁目1番1号", Boost("importance")))
	if len(boosted.Results) != 1 || boosted.Results[0].Doc != 1 {
		t.Fatalf("%+v", boosted.Results)
	}
	// Without document lengths nothing is scored, prior or not.
	if plain.Scored || boosted.Scored || plain.Results[0].Score != boosted.Results[0].Score {
		t.Fatal("scored without document lengths")
	}
}

func TestQueriesRunAtOnce(t *testing.T) {
	ctx := context.Background()
	index := openFixture(t, "names")
	index.ResetStats()
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			done, err := index.Complete(ctx, "bl", 3)
			if err != nil || !slices.Equal(done.Payloads, []string{"Black Sea", "Black Forest", "Blackpool"}) {
				t.Errorf("%v %+v", err, done)
			}
			// What one completion cost, whatever the others did meanwhile.
			if done.RequestsBeforePayload != 3 {
				t.Errorf("%d requests before the payload", done.RequestsBeforePayload)
			}
		}()
	}
	wg.Wait()
}

func TestAPathReadsOnlyWhatAQueryTouches(t *testing.T) {
	// A file of four gigabytes, sparse so that the test costs nothing: the
	// dictionary fixture, then zeros.
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "large.mokuji")
	if err := os.WriteFile(path, fixtureBytes(t, "dict"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 4<<30); err != nil {
		t.Skip("no sparse files here:", err)
	}
	index := must(OpenFile(ctx, path))
	defer func() { _ = index.Close() }()
	if n, ok := index.FileLength(); !ok || n != 4<<30 {
		t.Fatal(n, ok)
	}
	opened := index.Stats().Bytes
	found := must(index.Lookup(ctx, "東京都千代田区丸の内1丁目1番1号", 10))
	if found.Results[0].Payload != "139.767201,35.681560" {
		t.Fatal(found.Results)
	}
	// The opening guess, and a few hundred bytes for the query.
	if opened > openPrefix || index.Stats().Bytes-opened >= 1024 {
		t.Fatalf("%d bytes to open, %d to query", opened, index.Stats().Bytes-opened)
	}
}

func TestAPathAnswersAsAnyOtherSourceDoes(t *testing.T) {
	ctx := context.Background()
	expected := openFixture(t, "dict")
	expected.ResetStats()
	want := must(expected.Lookup(ctx, "東京都千代田区丸の内", 100))
	index := must(OpenFile(ctx, filepath.Join(fixtures, "dict.mokuji")))
	defer func() { _ = index.Close() }()
	if n, _ := index.FileLength(); n != int64(len(fixtureBytes(t, "dict"))) {
		t.Fatal(n)
	}
	index.ResetStats()
	got := must(index.Lookup(ctx, "東京都千代田区丸の内", 100))
	if fmt.Sprint(got) != fmt.Sprint(want) || index.Stats() != expected.Stats() {
		t.Fatalf("%+v in %+v, want %+v in %+v", got, index.Stats(), want, expected.Stats())
	}
}

// serve serves one file over HTTP, honouring Range or not.
func serve(t *testing.T, data []byte, honourRange bool) string {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		spec, ok := strings.CutPrefix(r.Header.Get("Range"), "bytes=")
		if !honourRange || !ok {
			_, _ = w.Write(data)
			return
		}
		first, last, _ := strings.Cut(spec, "-")
		start, _ := strconv.Atoi(first)
		end, _ := strconv.Atoi(last)
		end = min(end, len(data)-1)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data[start : end+1])
	}))
	t.Cleanup(server.Close)
	return server.URL + "/names.mokuji"
}

func TestAURLIsReadWithRangeRequests(t *testing.T) {
	ctx := context.Background()
	data := fixtureBytes(t, "names")
	index := must(OpenURL(ctx, serve(t, data, true)))
	if n, ok := index.FileLength(); !ok || n != int64(len(data)) {
		t.Fatal(n, ok)
	}
	index.ResetStats()
	done := must(index.Complete(ctx, "bl", 2))
	if !slices.Equal(done.Payloads, []string{"Black Sea", "Black Forest"}) || index.Stats().Requests != 1 {
		t.Fatalf("%q in %d reads", done.Payloads, index.Stats().Requests)
	}
}

func TestAServerThatIgnoresRangeIsAnError(t *testing.T) {
	// More than was asked for: a small file answered whole is no error.
	_, err := OpenURL(context.Background(), serve(t, oneDocumentABlock(t, 20_000), false))
	var rangeErr *RangeError
	if !errors.As(err, &rangeErr) || rangeErr.Status != http.StatusOK {
		t.Fatalf("got %v", err)
	}
}

func TestACollectionOpenedByPathChecksLengths(t *testing.T) {
	ctx := context.Background()
	collection := must(OpenCollection(ctx, filepath.Join(fixtures, "collection.json"), nil))
	defer func() { _ = collection.Close() }()
	if len(collection.Segments) != 2 || !slices.Equal(collection.Attributions(), []string{"Mokuji conformance fixtures"}) {
		t.Fatalf("%d segments, %q", len(collection.Segments), collection.Attributions())
	}
	done := must(collection.Complete(ctx, "black", 10))
	if !slices.Equal(done.Payloads, []string{"Black Forest", "Blackpool", "Black Mountain"}) {
		t.Fatal(done.Payloads)
	}
	// Ranking across segments asks every one of them.
	both := must(collection.Candidates(ctx, "black", 10))
	segments := map[int]bool{}
	for _, h := range both.Hits {
		segments[h.Segment] = true
	}
	if len(segments) != 2 {
		t.Fatalf("%+v", both.Hits)
	}
}

func TestACollectionRejectsASegmentOfAnotherLength(t *testing.T) {
	manifest := Manifest{MokujiManifest: "0.1", Segments: []ManifestSegment{
		{Path: "names.mokuji", ContentHash: "sha2-256:" + strings.Repeat("0", 64), Length: 1},
	}}
	_, err := NewCollection(context.Background(), &manifest, filepath.Join(fixtures, "collection.json"), nil)
	var format *FormatError
	if !errors.As(err, &format) || !strings.Contains(err.Error(), "not the 1 the manifest says") {
		t.Fatalf("got %v", err)
	}
}

func TestACollectionOverHTTPResolvesSegmentsAgainstTheManifest(t *testing.T) {
	ctx := context.Background()
	mux := http.NewServeMux()
	mux.Handle("/data/", http.StripPrefix("/data/", http.FileServer(http.Dir(fixtures))))
	server := httptest.NewServer(mux)
	defer server.Close()
	collection := must(OpenCollection(ctx, server.URL+"/data/collection.json", &CollectionOptions{Countries: []string{"JP"}}))
	defer func() { _ = collection.Close() }()
	done := must(collection.Complete(ctx, "東京タ", 10))
	if !slices.Equal(done.Payloads, []string{"Tokyo Tower"}) {
		t.Fatal(done.Payloads)
	}
}

// noSize is an io.ReaderAt that cannot say its length.
type noSize struct{ data []byte }

func (r noSize) ReadAt(p []byte, off int64) (int, error) { return bytesReaderAt(r.data).ReadAt(p, off) }

func TestAReaderAtWithoutASizeIsReadAPieceAtATime(t *testing.T) {
	// SPEC.md §8: a length nothing has checked sizes no buffer. Asked for a
	// terabyte of a file of a few hundred bytes, it reads what is there.
	data := fixtureBytes(t, "tiny")
	got := must(ReaderAtSource(noSize{data}).ReadRange(context.Background(), 0, 1<<40))
	if !bytes.Equal(got, data) {
		t.Fatalf("read %d bytes of %d", len(got), len(data))
	}
	got = must(ReaderAtSource(noSize{data}).ReadRange(context.Background(), 10, 20))
	if !bytes.Equal(got, data[10:30]) {
		t.Fatal("a range read wrong")
	}
}

func TestDeltaCodedSumsWrapAt64BitsAndReadBackAsWritten(t *testing.T) {
	// SPEC.md §5.5.3: the writer wraps a difference that does not fit, and a
	// reader adds it back wrapping, so each value comes back as written.
	values := []int64{math.MaxInt64, math.MinInt64, math.MaxInt64, 0}
	options := DefaultWriteOptions()
	options.Payload = PayloadEncoding{Ints: true, ValuesPerDoc: 1}
	b := must(NewBuilder(options))
	for _, v := range values {
		must(b.AddDocumentValues([]int64{v}))
	}
	for doc := range values {
		if err := b.AddPosting([]byte(fmt.Sprintf("k%d", doc)), doc, 1); err != nil {
			t.Fatal(err)
		}
	}
	meta := must((&Metadata{GeneratorName: GeneratorName, TokenizerID: "identity"}).Encode())
	index := must(Open(context.Background(), BytesSource(must(b.Finish(meta)))))
	got := must(index.PayloadSpan(context.Background(), []int{0, 1, 2, 3}))
	want := []string{"9223372036854775807", "-9223372036854775808", "9223372036854775807", "0"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v", got)
	}
}
