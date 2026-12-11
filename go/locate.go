package mokuji

import (
	"context"
	"errors"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Questions that take more than one lookup, answered from the primitives of
// Index: a prefix that falls back to the longest term a query begins with,
// and the polygons holding a point, from a file of geohash coverings. The
// same as js/src/query.ts.

// PrefixMatch is how a hit of LookupPrefix relates to what was asked.
type PrefixMatch string

const (
	// The term asked for.
	MatchExact PrefixMatch = "exact"
	// A term that begins with what was asked.
	MatchPrefix PrefixMatch = "prefix"
	// The longest term a reading begins with: what was asked lies within it.
	MatchWithin PrefixMatch = "within"
)

// PrefixHit is one document LookupPrefix found.
type PrefixHit struct {
	Term    string
	Doc     int
	Payload string
	Match   PrefixMatch
	// The payload as the bytes stored, in place of Payload, when AsBytes was
	// asked; nil otherwise.
	PayloadBytes []byte
}

// LookupPrefix is the terms that begin with normalized, as many as limit
// documents, or, when none does, the longest term that one of readings
// begins with.
//
// The fallback is for keys that a query runs past: an address typed with its
// block and lot after the town, when the file keys towns, finds the town.
// Every prefix of every reading, from two characters to one fewer than the
// reading, is looked up at once; prefixes of one string fall in one or two
// dictionary blocks, read together. normalized and readings are already
// normalized, as the file's tokenizer does (Index.Normalize).
//
// limit counts documents, unlike Index.Lookup's, which counts terms. A
// limit of zero is asked for nothing, and reads nothing, the fallback
// included; a negative one is refused with ErrNegativeLimit.
//
// AsBytes gives the payload as bytes.
func LookupPrefix(ctx context.Context, ix *Index, normalized string, limit int, readings []string, options ...PayloadOption) ([]PrefixHit, error) {
	if err := checkLimit(limit); err != nil {
		return nil, err
	}
	if limit == 0 {
		return []PrefixHit{}, nil
	}
	entries, err := ix.Prefix(ctx, normalized, limit)
	if err != nil {
		return nil, err
	}
	within := false
	if len(entries) == 0 && len(readings) > 0 {
		var prefixes []string
		seen := map[string]bool{}
		for _, reading := range readings {
			chars := []rune(reading)
			for n := 2; n < len(chars); n++ {
				if p := string(chars[:n]); !seen[p] {
					seen[p] = true
					prefixes = append(prefixes, p)
				}
			}
		}
		found, err := ix.ExactMany(ctx, prefixes)
		if err != nil {
			return nil, err
		}
		longest := -1
		for i, entry := range found {
			if entry != nil && (longest < 0 || len([]rune(prefixes[i])) > len([]rune(prefixes[longest]))) {
				longest = i
			}
		}
		if longest >= 0 {
			entries = []TermEntry{*found[longest]}
			within = true
		}
	}
	postings, err := ix.PostingsSpan(ctx, entries)
	if err != nil {
		return nil, err
	}
	hits := []PrefixHit{}
	for i, entry := range entries {
		term := lossy(entry.Term)
		match := MatchPrefix
		if within {
			match = MatchWithin
		} else if term == normalized {
			match = MatchExact
		}
		for _, doc := range postings[i].Docs {
			hits = append(hits, PrefixHit{Term: term, Doc: doc, Match: match})
		}
	}
	hits = hits[:min(limit, len(hits))]
	docs := make([]int, len(hits))
	for i, hit := range hits {
		docs[i] = hit.Doc
	}
	texts, bytes, err := ix.payloadsAs(ctx, docs, payloadDefaults(options).bytes)
	if err != nil {
		return nil, err
	}
	for i := range hits {
		if bytes != nil {
			hits[i].PayloadBytes = bytes[i]
		} else {
			hits[i].Payload = texts[i]
		}
	}
	return hits, nil
}

// --- geohash coverings -------------------------------------------------------
//
// A file in the shape demo/reverse builds: each polygon is a document, keyed
// by the geohash cells that cover it, coarse in its interior and fine along
// its boundary, with its label and rings as payload (`label|rings`). The
// format has no opinion about geohashes; the file says how it was built in
// the parameters of its `geohash-cover` profile (PROFILES.md, SPEC.md §6),
// or, as files did before the registry, in its `attrs`, and this reads them.

const geohashBase32 = "0123456789bcdefghjkmnpqrstuvwxyz"

// otherProfileError is ErrNotCoverings for a file that follows another
// profile than geohash-cover, and names it.
type otherProfileError struct{ id string }

func (e otherProfileError) Error() string {
	return "mokuji: the file follows the profile " + e.id + ", not geohash-cover"
}

func (e otherProfileError) Is(target error) bool { return target == ErrNotCoverings }

var (
	// ErrNotCoverings is Locate asked of a file that does not say its
	// geohash precisions and geometry scale, by a caller that did not say
	// them either.
	ErrNotCoverings = errors.New("mokuji: the file does not say its geohash precisions and geometry scale")
	// ErrRings is a payload whose rings are not the integers
	// `geometry=delta-int-1e…` writes.
	ErrRings = errors.New("mokuji: rings are not integers")
)

// Geohash is the geohash cell of precision characters holding (lat, lon).
func Geohash(lat, lon float64, precision int) string {
	lonLo, lonHi, latLo, latHi := -180.0, 180.0, -90.0, 90.0
	out := make([]byte, 0, max(precision, 0))
	code := 0
	for i := 0; i < precision*5; i++ {
		if i%2 == 0 {
			mid := (lonLo + lonHi) / 2
			code *= 2
			if lon >= mid {
				code++
				lonLo = mid
			} else {
				lonHi = mid
			}
		} else {
			mid := (latLo + latHi) / 2
			code *= 2
			if lat >= mid {
				code++
				latLo = mid
			} else {
				latHi = mid
			}
		}
		if i%5 == 4 {
			out = append(out, geohashBase32[code])
			code = 0
		}
	}
	return string(out)
}

// CellsAround is the cells to look in around a point, the point's own first,
// for a file keyed by geohash cells of one precision: a point near its cell's
// edge has neighbours across it. The cell and the eight around it; or,
// nearest, the cell and the three on the side of the point within it, which
// still reach half a cell in every direction. Longitude wraps at the
// antimeridian; past a pole there are no cells, and fewer come back.
func CellsAround(lat, lon float64, precision int, nearest bool) []string {
	// Coordinates are taken to be finite and the precision one a geohash has;
	// past those the four readers part, as Geohash lets them, unchecked.
	// A cell's size: 5 bits a character, longitude taking the odd one.
	bits := 5 * precision
	lonBits := (bits + 1) / 2
	h := 180 / math.Pow(2, float64(bits-lonBits))
	w := 360 / math.Pow(2, float64(lonBits))
	// The centre of the point's cell. A neighbour is a whole cell from it, so
	// its point lands mid-cell, never on a boundary.
	cLat := (math.Floor((lat+90)/h)+0.5)*h - 90
	cLon := (math.Floor((lon+180)/w)+0.5)*w - 180
	rows, cols := []float64{-1, 0, 1}, []float64{-1, 0, 1}
	if nearest {
		rows, cols = []float64{0, -1}, []float64{0, -1}
		if lat >= cLat {
			rows[1] = 1
		}
		if lon >= cLon {
			cols[1] = 1
		}
	}
	out := []string{Geohash(lat, lon, precision)}
	for _, dy := range rows {
		for _, dx := range cols {
			y := cLat + dy*h
			if y < -90 || y > 90 {
				continue
			}
			x := math.Mod(cLon+dx*w+540, 360) - 180
			cell := Geohash(y, x, precision)
			if !slices.Contains(out, cell) {
				out = append(out, cell)
			}
		}
	}
	return out
}

// declared is where a file says how its coverings were built: the
// parameters of its `geohash-cover` profile (PROFILES.md), with fromProfile
// true, or, in a file with no profile, the `attrs` files carried before the
// registry. A file following another profile says nothing here: ok is false.
func declared(ix *Index) (params map[string]any, fromProfile, ok bool) {
	switch {
	case ix.Profile == nil:
		return ix.Attrs, false, true
	case ix.Profile.ID == "geohash-cover":
		return ix.Profile.Params, true, true
	}
	return nil, false, false
}

func allDigits(text string) bool {
	if text == "" {
		return false
	}
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return false
		}
	}
	return true
}

// PrecisionsOf is the geohash precisions the file is keyed at, or nil when it
// does not say: `precisions` of its `geohash-cover` profile, ascending, or the
// older `geohash-precisions` attr (`5,6,7`).
func PrecisionsOf(ix *Index) []int {
	params, fromProfile, ok := declared(ix)
	if !ok {
		return nil
	}
	if fromProfile {
		items, _ := params["precisions"].([]any)
		var out []int
		for _, item := range items {
			p, ok := item.(uint64)
			if !ok || p < 1 || p > 12 || len(out) > 0 && int(p) <= out[len(out)-1] {
				return nil
			}
			out = append(out, int(p))
		}
		return out
	}
	declared, ok := params["geohash-precisions"].(string)
	if !ok {
		return nil
	}
	var out []int
	for _, part := range strings.Split(declared, ",") {
		part = strings.TrimSpace(part)
		if !allDigits(part) {
			return nil
		}
		p, err := strconv.Atoi(part)
		if err != nil || p < 1 || p > 12 {
			return nil
		}
		out = append(out, p)
	}
	return out
}

var geometryScale = regexp.MustCompile(`^delta-int-1e(\d{1,2})$`)

// ScaleOf is the integers per degree the rings are stored in, or zero when the
// file does not say: `geometry` of its profile, or the older `geometry` attr,
// either as `delta-int-1e5`, the exponent 0 to 12.
func ScaleOf(ix *Index) float64 {
	params, _, ok := declared(ix)
	if !ok {
		return 0
	}
	geometry, _ := params["geometry"].(string)
	m := geometryScale.FindStringSubmatch(geometry)
	if m == nil {
		return 0
	}
	exponent, _ := strconv.Atoi(m[1])
	if exponent > 12 {
		return 0
	}
	return math.Pow10(exponent)
}

// FieldsOf is the names of the fields a label is cut into at U+001F, or nil
// when a label is one name: `fields` of its profile, or the older
// `payload-fields` attr (`CODE,NAME`).
func FieldsOf(ix *Index) []string {
	params, fromProfile, ok := declared(ix)
	if !ok {
		return nil
	}
	if fromProfile {
		items, _ := params["fields"].([]any)
		var names []string
		for _, item := range items {
			name, ok := item.(string)
			if !ok {
				return nil
			}
			names = append(names, name)
		}
		return names
	}
	declared, _ := params["payload-fields"].(string)
	if declared == "" {
		return nil
	}
	names := strings.Split(declared, ",")
	for i, name := range names {
		names[i] = strings.TrimSpace(name)
	}
	return names
}

// Rings is a polygon as [lon, lat] rings, each closed.
type Rings [][][2]float64

// DecodeRings reads rings as `geometry=delta-int-1e…` writes them: `;`
// between rings, each the first vertex then the difference from the vertex
// before, in integers of 1/scale degree, without the closing vertex, which is
// put back. A ring of an odd number of values is refused (PROFILES.md,
// geohash-cover): its last is half a vertex. An empty ring, as a payload
// without rings has, is no vertices.
func DecodeRings(text string, scale float64) (Rings, error) {
	parts := strings.Split(text, ";")
	rings := make(Rings, len(parts))
	for r, part := range parts {
		var values []string
		// ASCII whitespace only, as every reader takes it.
		if strings.Trim(part, " \t\n\r") != "" {
			values = strings.Split(part, ",")
		}
		if len(values)%2 != 0 {
			return nil, ErrRings
		}
		ring := [][2]float64{}
		var x, y int64
		for i := 0; i+1 < len(values); i += 2 {
			dx, err := strconv.ParseInt(strings.TrimSpace(values[i]), 10, 64)
			if err != nil {
				return nil, ErrRings
			}
			dy, err := strconv.ParseInt(strings.TrimSpace(values[i+1]), 10, 64)
			if err != nil {
				return nil, ErrRings
			}
			if dx > 0 && x > math.MaxInt64-dx || dx < 0 && x < math.MinInt64-dx ||
				dy > 0 && y > math.MaxInt64-dy || dy < 0 && y < math.MinInt64-dy {
				return nil, ErrRings
			}
			x += dx
			y += dy
			ring = append(ring, [2]float64{float64(x) / scale, float64(y) / scale})
		}
		if len(ring) > 0 {
			ring = append(ring, ring[0])
		}
		rings[r] = ring
	}
	return rings, nil
}

// Contains is whether (x, y) is inside, even-odd over every ring, so a hole
// is outside.
func Contains(rings Rings, x, y float64) bool {
	inside := false
	for _, ring := range rings {
		for i := 0; i+1 < len(ring); i++ {
			x1, y1 := ring[i][0], ring[i][1]
			x2, y2 := ring[i+1][0], ring[i+1][1]
			if (y1 > y) != (y2 > y) && x < x1+(y-y1)*(x2-x1)/(y2-y1) {
				inside = !inside
			}
		}
	}
	return inside
}

// Polygon is one document of a file of geohash coverings.
type Polygon struct {
	Doc int
	// The payload before its rings.
	Label string
	// The label cut at U+001F and named by the fields the file declares
	// (FieldsOf), or nil when the file names no fields.
	Fields map[string]string
	Rings  Rings
}

// Located is what Locate found.
type Located struct {
	// The point's cell, at the finest precision the file is keyed at.
	Cell string
	// How many polygons the cells named, before the point was tested.
	Candidates int
	// The ones holding the point.
	Inside []Polygon
}

// LocateOptions say how a file was built when the file itself does not.
// Empty precisions, and a scale that is not a positive finite number, defer
// to the file; a precision outside 1 to 12 is ErrNotCoverings.
type LocateOptions struct {
	Precisions []int
	Scale      float64
}

// Locate is the polygons holding (lat, lon), from a file of geohash
// coverings.
//
// Every precision is looked up, not only the finest that matches, since a
// point can be in one polygon's coarse interior cell and another's fine
// boundary cell at once. The cells are prefixes of one string, so they fall
// in neighbouring dictionary blocks, read together; the candidates' rings
// come with their payload, and an even-odd test settles them. A file that
// does not say its precisions and geometry is ErrNotCoverings, unless
// options say them; one that follows another profile names it, and is
// ErrNotCoverings to errors.Is.
func Locate(ctx context.Context, ix *Index, lat, lon float64, options *LocateOptions) (*Located, error) {
	var precisions []int
	var scale float64
	if options != nil {
		precisions, scale = options.Precisions, options.Scale
	}
	// What the caller leaves empty, or gives as no scale at all, the file
	// says.
	if len(precisions) == 0 {
		precisions = PrecisionsOf(ix)
	}
	if !(scale > 0) || math.IsInf(scale, 0) {
		scale = ScaleOf(ix)
	}
	if len(precisions) == 0 || scale == 0 {
		if ix.Profile != nil && ix.Profile.ID != "geohash-cover" {
			return nil, otherProfileError{ix.Profile.ID}
		}
		return nil, ErrNotCoverings
	}
	for _, p := range precisions {
		if p < 1 || p > 12 {
			return nil, ErrNotCoverings
		}
	}
	names := FieldsOf(ix)
	cell := Geohash(lat, lon, slices.Max(precisions))
	cells := make([]string, len(precisions))
	for i, p := range precisions {
		cells[i] = cell[:p]
	}
	found, err := ix.ExactMany(ctx, cells)
	if err != nil {
		return nil, err
	}
	var docs []int
	for _, entry := range found {
		if entry == nil {
			continue
		}
		// One entry at a time: the cells' runs need not be near each other,
		// and one span from the first to the last would read what lies
		// between.
		postings, err := ix.PostingsSpan(ctx, []TermEntry{*entry})
		if err != nil {
			return nil, err
		}
		docs = append(docs, postings[0].Docs...)
	}
	slices.Sort(docs)
	docs = slices.Compact(docs)
	payloads, err := ix.PayloadSpan(ctx, docs)
	if err != nil {
		return nil, err
	}
	located := &Located{Cell: cell, Candidates: len(docs), Inside: []Polygon{}}
	for i, doc := range docs {
		label, geometry, _ := strings.Cut(payloads[i], "|")
		rings, err := DecodeRings(geometry, scale)
		if err != nil {
			return nil, err
		}
		var fields map[string]string
		if names != nil {
			values := strings.Split(label, "\x1f")
			fields = make(map[string]string, len(names))
			for j, name := range names {
				if j < len(values) {
					fields[name] = values[j]
				} else {
					fields[name] = ""
				}
			}
		}
		if Contains(rings, lon, lat) {
			located.Inside = append(located.Inside, Polygon{doc, label, fields, rings})
		}
	}
	return located, nil
}
