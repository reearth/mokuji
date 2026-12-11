# The landing page

`index.html`, `style.css`, `app.js` and `figures.js`. `build.py` writes the
published site: the page at `/` in English, and at `/ja/` in Japanese.
`mokuji` is a link to `../js/dist`, copied in as files. Locally:

```sh
python3 site/build.py _site && python3 -m http.server -d _site
```

The full-text tab and routing read their files from this server by range
requests, which `python3 -m http.server` does not answer: they say the
server answered 200. Serve `_site` with a server that does to try them.

The images in `img/` are rendered from `brand/` by `brand/render.sh`, which
needs agent-browser; run it after changing `img/favicon.svg` or
`brand/og.html`, and commit the PNGs.

## What it is for

Someone who builds search, maps or AI tools leaves wanting to try Mokuji. The
claim is that search needs no server; the page makes it by being static and
searching anyway.

## Rules

- **The search is real.** Every query on the page reads `.mokuji` files from
  Re:Earth Whereabouts (`whereabouts.reearth.land`) with range requests, and the page
  shows what it cost: the reads, the bytes, the time, and the requests
  themselves. Nothing on the page is a recording or a mock. Two searches
  are the exception to whose files, and read the demos' served beside the
  page; rebuild each there and copy it in. The hero's full-text tab reads
  books in the page's language: on the English page `classics.mokuji`,
  demo/classics' passages, crediting Standard Ebooks, and on the Japanese
  page `aozora.mokuji`, demo/aozora's, crediting 青空文庫. Routing,
  on the map beside reverse geocoding, reads `roads-ch.mokuji`,
  demo/routing's contraction hierarchies over Overture's roads around
  和光市, by mokuji/routing, and opens `roads.mokuji`, the network it is
  bound to, to check the pair. The roads are credited, with ODbL, wherever
  they are drawn.
- **A file is drawn as a book's fore-edge.** Fine vertical lines are its
  pages, to scale; vermilion is what a query read; grey is what opening it read
  (the table of contents, kept). That is the only visual metaphor. Do not add a
  second.
- **The figures in the examples are drawn from the mechanism** they show
  (`figures.js`): the geohash cells are computed, the bigrams cut, the lists
  sorted. The route is what demo/routing's search read, on Overture's
  roads, written to `routing.json` by its `figure.py`; rebuild it there.
  The split's words are the lattice MeCab builds with IPADIC (`mecab -a`),
  which mokuji/morph reads the same. Only the point clouds, the postings
  and the two ranked lists that fusion joins are seeded noise. A figure shows
  what a term is in that kind of search; it does not decorate.
- **One accent.** Vermilion (`--shu`) marks what was read, the words a
  query found in a passage (faintly, `--shu-soft`), the selected tab, and
  the chapter numbers. Nothing else.
- **Numbers are measured.** The costs in the list of examples are the ones the
  repository's READMEs report; change them there first. No cost comparisons
  that were not measured.
- **Both languages are in the page,** in `lang="en"` and `lang="ja"` pairs,
  and the address decides which is shown: `/` English, `/ja/` Japanese. `/`
  sends on to `/ja/` a browser that prefers Japanese, unless its visitor chose
  English there; a link to `/ja/` is always Japanese. What a crawler reads
  without running the page (title, description, link preview) is replaced
  for `/ja/` by `build.py`. Japanese visitors see Japan's addresses and postal
  codes first; others, places worldwide.
- **Light and dark, phone and desktop,** each checked by looking before a
  change is called done.
- Hover and open transitions are 0.2–0.3 s.

## Shared with other code

How `app.js` asks the Japanese files mirrors reearth-whereabouts `src/jp.js` and
`src/reverse.js`. If those change how a file is read, change this too.
