package mokuji

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
)

// Source is where a Mokuji file's bytes come from: a file on disk, an HTTP
// server, an object store client, a cache in front of one.
//
// ReadRange returns length bytes at offset, or fewer only at the end of the
// file. Every call is one range request, and the reader counts it as one.
type Source interface {
	ReadRange(ctx context.Context, offset, length int64) ([]byte, error)
}

// Sizer is implemented by a Source that knows the file's length, which lets
// the reader check offsets against it. Size returns a negative number while
// the length is not yet known, as for a URL before the first response.
type Sizer interface {
	Size() int64
}

// ReaderAtSource reads from an io.ReaderAt, such as a *bytes.Reader. When it
// also has a Size method, as *bytes.Reader and *io.SectionReader do, the
// source reports the length.
func ReaderAtSource(r io.ReaderAt) Source {
	return readerAtSource{r}
}

// BytesSource reads from a file held in memory.
func BytesSource(data []byte) Source {
	return readerAtSource{bytesReaderAt(data)}
}

type bytesReaderAt []byte

func (b bytesReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off >= int64(len(b)) {
		return 0, io.EOF
	}
	n := copy(p, b[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (b bytesReaderAt) Size() int64 { return int64(len(b)) }

type readerAtSource struct {
	r io.ReaderAt
}

// readPiece is the most a readerAtSource allocates ahead of the bytes it
// has, for a file whose length it cannot say.
const readPiece = 1 << 20

func (s readerAtSource) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Where the length is known the reader has checked the range against it.
	// Where it is not, the range may be one a file states and nothing has
	// checked, so the buffer grows a piece at a time as bytes arrive rather
	// than being sized to it up front (SPEC.md §8).
	if s.Size() >= 0 {
		buf := make([]byte, length)
		n, err := s.r.ReadAt(buf, offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		return buf[:n], nil
	}
	var out []byte
	for int64(len(out)) < length {
		piece := make([]byte, min(length-int64(len(out)), readPiece))
		n, err := s.r.ReadAt(piece, offset+int64(len(out)))
		out = append(out, piece[:n]...)
		if errors.Is(err, io.EOF) || err == nil && n < len(piece) {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s readerAtSource) Size() int64 {
	if sized, ok := s.r.(interface{ Size() int64 }); ok {
		return sized.Size()
	}
	return -1
}

// FileSource is a file on disk, read a range at a time.
//
// Positional reads, so a range costs that range and no more, and two
// goroutines reading the same file do not move a shared position under each
// other.
type FileSource struct {
	file *os.File
	size int64
}

// OpenFileSource opens the file at path.
func OpenFileSource(path string) (*FileSource, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return &FileSource{file: f, size: info.Size()}, nil
}

func (s *FileSource) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	return readerAtSource{sizedFile{s.file, s.size}}.ReadRange(ctx, offset, length)
}

// sizedFile is a file that says its length, so that a FileSource reads a
// range in one piece, as a source whose length the reader has checked the
// range against.
type sizedFile struct {
	*os.File
	size int64
}

func (f sizedFile) Size() int64 { return f.size }

// Size is the file's length.
func (s *FileSource) Size() int64 { return s.size }

// Close closes the file.
func (s *FileSource) Close() error { return s.file.Close() }

// RangeError is a server that answered a range request with something other
// than a range: usually the whole file, which is the one thing this format
// exists to avoid, so it is an error rather than a slow success. A small file
// asked for from its start, which a server may answer whole, is no error, and
// says its length by it. A range answered from another offset than the one
// asked for is refused too, as an error of its own.
type RangeError struct {
	URL    string
	Status int
}

func (e *RangeError) Error() string {
	return fmt.Sprintf("mokuji: the server ignored the Range header (status %d) for %s; Mokuji needs range requests to be honoured", e.Status, e.URL)
}

// HTTPSource is a file served over HTTP, read with Range requests. The URL is
// taken to name a file that does not change (SPEC.md §3.3): nothing checks
// that two answers came from the same one.
type HTTPSource struct {
	URL string
	// Client makes the requests; nil means http.DefaultClient.
	Client *http.Client

	mu    sync.Mutex
	size  int64
	known bool
}

// NewHTTPSource reads the file at url with http.DefaultClient.
func NewHTTPSource(url string) *HTTPSource {
	return &HTTPSource{URL: url}
}

func (s *HTTPSource) ReadRange(ctx context.Context, offset, length int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	req.Header.Set("User-Agent", "mokuji-go")
	client := s.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusOK && offset == 0 {
		// Some servers answer a range that reaches past the end of a small
		// file with the whole of it. The whole body is the file, and says its
		// length; a body longer than was asked is a server that ignored the
		// range, refused before it is read where it says so.
		if resp.ContentLength > length {
			return nil, &RangeError{URL: s.URL, Status: resp.StatusCode}
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, length+1))
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > length {
			return nil, &RangeError{URL: s.URL, Status: resp.StatusCode}
		}
		s.learn(int64(len(data)))
		return data, nil
	}
	if resp.StatusCode != http.StatusPartialContent {
		return nil, &RangeError{URL: s.URL, Status: resp.StatusCode}
	}
	// `bytes first-last/total`. A range that starts anywhere but where it was
	// asked to is other bytes, however many there are of them (SPEC.md §8).
	// `bytes 0-99/*` says the length is not known, and is left so.
	header := resp.Header.Get("Content-Range")
	first, total, ok := parseContentRange(header)
	if !ok || first != offset {
		if header == "" {
			header = "no Content-Range"
		}
		return nil, fmt.Errorf("mokuji: the server answered bytes %d-%d of %s with %s", offset, offset+length-1, s.URL, header)
	}
	if total >= 0 {
		s.learn(total)
	}
	// No more than was asked for, whatever the server sends.
	return io.ReadAll(io.LimitReader(resp.Body, length))
}

// learn records the file's length, the first time a response says it.
func (s *HTTPSource) learn(n int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.known {
		s.size, s.known = n, true
	}
}

// parseContentRange reads `bytes first-last/total`, total -1 for `*`.
func parseContentRange(header string) (first, total int64, ok bool) {
	// Read alike in every language: spaces and tabs around it, one space
	// after the unit, ASCII digits.
	spec, ok := strings.CutPrefix(strings.Trim(header, " \t"), "bytes ")
	if !ok {
		return 0, 0, false
	}
	span, size, ok := strings.Cut(spec, "/")
	if !ok {
		return 0, 0, false
	}
	from, to, ok := strings.Cut(span, "-")
	if !ok || !digits(from) || !digits(to) || size != "*" && !digits(size) {
		return 0, 0, false
	}
	if first, err := strconv.ParseInt(from, 10, 64); err != nil {
		return 0, 0, false
	} else if size == "*" {
		return first, -1, true
	} else if total, err := strconv.ParseInt(size, 10, 64); err != nil {
		return 0, 0, false
	} else {
		return first, total, true
	}
}

func digits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// Size is the file's length, once a response has said it; negative before.
func (s *HTTPSource) Size() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.known {
		return -1
	}
	return s.size
}

func isURL(location string) bool {
	scheme, _, ok := strings.Cut(location, ":")
	if !ok {
		return false
	}
	scheme = strings.ToLower(scheme)
	return scheme == "http" || scheme == "https"
}
