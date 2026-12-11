// The landing page's live parts. Every query here is answered in this page,
// by mokuji reading .mokuji files with range requests: Whereabouts' on its
// object storage, and the demos' beside this page. The other requests are
// /v1/datasets, once, to learn Whereabouts' files' current URLs, and, when the
// map's section comes near the screen, MapLibre from unpkg.com and its style
// and tiles from tiles.openfreemap.org.
//
// The files are Re:Earth Whereabouts' (https://whereabouts.reearth.land), but
// for the full text of books (demo/classics', demo/aozora's) and routing's
// roads (demo/routing's), beside this page. Whereabouts' are
// asked with mokuji's lookupPrefix and locate, as Whereabouts asks them; the
// Japanese readings of what is typed (a postal code's separators,
// `和光市1-9-1` as `和光市1丁目9-1`) and the names of a 町丁目 are Whereabouts', in @reearth/whereabouts, and
// repeated here in a few lines.

import { MokujiIndex, geohash, jaAddress, locate, lookupPrefix } from "./mokuji/index.js";
import { RoutingGraph, RoutingHierarchy, metres } from "./mokuji/routing/index.js";

const ORIGIN = "https://whereabouts.reearth.land";
const DATASETS = `${ORIGIN}/v1/datasets`;

const $ = (id) => document.getElementById(id);
const html = document.documentElement;
const lang = () => html.dataset.lang;
const t = (en, ja) => (lang() === "ja" ? ja : en);
const escape = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
}
const plural = (n, en) => `${n} ${en}${n === 1 ? "" : "s"}`;

// --- reading a file, and seeing every request ---------------------------

/** A byte source that times each range request and reports it. The reader
 * counts requests either way; this adds which file, and how long. */
class Watched {
  constructor(url) {
    this.url = url;
    this.name = url.split("/").pop();
    this.length = undefined;
    this.listener = null;
  }
  async read(offset, length) {
    const start = performance.now();
    const response = await fetch(this.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    if (response.status !== 206) throw new Error(`${this.name}: the server answered ${response.status}, not 206`);
    const range = response.headers.get("Content-Range");
    if (range && this.length === undefined) this.length = Number(range.split("/")[1]);
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.listener?.({ file: this.book, offset, length: bytes.length, ms: performance.now() - start });
    return bytes;
  }
}

/** One file: its reader, its source, and what opening it cost. */
class Book {
  constructor(url) {
    this.source = new Watched(url);
    this.source.book = this;
    this.index = null;
    this.opening = null;
    this.openCost = null;
    this.slices = []; // every range read so far: { offset, length, kind }
  }
  get name() {
    return this.source.name;
  }
  get length() {
    return this.source.length ?? 0;
  }
  open(log, options) {
    this.opening ??= (async () => {
      const mine = [];
      const outer = log ?? this.source.listener;
      this.source.listener = (r) => {
        r.open = true; // shown apart from the query's own reads
        mine.push(r);
        outer?.(r);
      };
      const start = performance.now();
      try {
        this.index = await MokujiIndex.open(this.source, options);
      } finally {
        this.source.listener = outer;
      }
      this.index.fileLength = this.source.length;
      this.openCost = {
        reads: mine.length,
        bytes: mine.reduce((n, r) => n + r.length, 0),
        ms: performance.now() - start,
      };
      for (const r of mine) this.slices.push({ offset: r.offset, length: r.length, kind: "resident" });
      return this;
    })();
    return this.opening;
  }
}

let catalog = null;
async function files() {
  catalog ??= fetch(DATASETS)
    .then((r) => r.json())
    .then(({ datasets }) => {
      const url = (id, role) => {
        const f = datasets.find((d) => d.id === id)?.files.find((f) => f.role === role);
        if (!f) throw new Error(`no ${role} file in ${id}`);
        const book = new Book(ORIGIN + f.url);
        // How the catalog says to search the file, as mokuji's SearchOptions.
        book.search = f.search ?? {};
        return book;
      };
      const aozora = new Book(AOZORA);
      const classics = new Book(CLASSICS);
      return {
        aozora,
        classics,
        address: url("jp-address", "segment"),
        fuzzy: url("jp-address", "fuzzy"),
        postal: url("jp-postal", "segment"),
        planet: url("places", "planet"),
        reverse: url("jp-reverse", "segment"),
      };
    });
  return catalog;
}

// --- the shelf: each file drawn as a book's fore-edge -----------------------

// Sections read whole when a file is opened, and kept: the table of contents.
const RESIDENT = new Set([0x0001, 0x0002, 0x0010, 0x0012, 0x0013, 0x0031, 0x0032, 0x0033]);
const SECTION_NAMES = {
  0x0011: ["dictionary", "辞書"],
  0x0020: ["postings", "ポスティング"],
  0x0030: ["payload", "本文"],
  0x0060: ["positions", "位置"],
};

function regions(file) {
  const out = [];
  let head = 0;
  for (const [id, s] of file.index.sections) {
    if (s.length === 0) continue;
    if (RESIDENT.has(id)) head = Math.max(head, s.offset + s.length);
    else if (SECTION_NAMES[id]) out.push({ id, start: s.offset, end: s.offset + s.length });
  }
  out.sort((a, b) => a.start - b.start);
  return { head, sections: out };
}

function sectionOf(file, offset) {
  if (!file.index) return t("contents", "目次");
  const { head, sections } = regions(file);
  if (offset < head) return t("contents", "目次");
  const s = sections.find((s) => offset >= s.start && offset < s.end);
  return s ? t(...SECTION_NAMES[s.id]) : "";
}

function drawShelf(el, shown) {
  el.innerHTML = shown
    .filter((f) => f.index)
    .map((file) => {
      const L = file.length || 1;
      const pct = (n) => `${((n / L) * 100).toFixed(4)}%`;
      const { head, sections } = regions(file);
      // Labels flow left to right, each given room in proportion to its
      // section, so a tiny section's label cannot sit on top of the next.
      const labels = [{ name: t("contents", "目次"), w: head }, ...sections.map((s) => ({ name: t(...SECTION_NAMES[s.id]), w: s.end - s.start }))]
        .map((l) => `<span style="flex-grow:${l.w}">${escape(l.name)}</span>`)
        .join("");
      const lines = sections.map((s) => `<div class="book-section" style="left:${pct(s.start)}"></div>`).join("");
      const slices = file.slices
        .map(
          (s) =>
            `<div class="slice ${s.kind}" style="left:${pct(s.offset)};width:${pct(s.length)}" title="${escape(
              `${size(s.length)} @ ${s.offset.toLocaleString()}`,
            )}"></div>`,
        )
        .join("");
      // Each page this query pulled out carries a tag with what it weighed.
      // A tag that would collide steps up a row; with no row free it is left
      // off, and the page itself still shows. A tag is about 64 px wide.
      const room = 68 / Math.max(el.clientWidth, 1);
      const rowEnds = [-Infinity, -Infinity, -Infinity];
      const tags = file.slices
        .filter((s) => s.kind === "query")
        .sort((a, b) => a.offset - b.offset)
        .map((s) => {
          const at = s.offset / L;
          const row = rowEnds.findIndex((end) => at > end + room);
          if (row < 0) return null;
          rowEnds[row] = at;
          const flip = at > 0.86 ? " flip" : "";
          return { row, html: `<div class="tag r${row}${flip}" style="left:${pct(s.offset + s.length / 2)}"><span>${size(s.length)}</span></div>` };
        })
        .filter(Boolean)
        // Lower rows last, so their tags sit over the stems of the rows above.
        .sort((a, b) => b.row - a.row)
        .map((x) => x.html)
        .join("");
      return `<div class="book">
        <div class="book-title"><span>${escape(file.name)}</span><span class="size">${size(L)}</span></div>
        <div class="book-edge">${lines}<div class="head" style="width:${pct(head)}"></div>${slices}${tags}</div>
        <div class="book-labels">${labels}</div>
      </div>`;
    })
    .join("");
  el.dataset.count = String(shown.filter((f) => f.index).length);
}

/** Marks a file's earlier query reads as old, before a new query draws its own. */
function age(file) {
  for (const s of file.slices) if (s.kind === "query") s.kind = "old";
}

// --- the receipt: what a query cost -----------------------------------------

function drawReceipt(el, { reads, bytes, of, ms, opened }) {
  const stat = (value, unit, label) =>
    `<div class="stat"><span class="figure">${value}<small>${unit}</small></span><span class="label">${label}</span></div>`;
  const [n, u] = size(bytes).split(" ");
  const [fn, fu] = size(of).split(" ");
  const main =
    reads === null
      ? ""
      : `<div class="main">` +
        stat(reads, t("", "回"), t(reads === 1 ? "range read" : "range reads", "読み出し")) +
        stat(n, u, t("read", "読んだ量")) +
        stat(fn, fu, t("in the file", "ファイル全体")) +
        stat(Math.round(ms), "ms", t("time", "時間")) +
        `</div>`;
  const open = opened.length
    ? `<div class="opened">${opened
        .map((f) =>
          t(
            `Opened ${escape(f.name)}: ${plural(f.openCost.reads, "read")}, ${size(f.openCost.bytes)} — its table of contents, read once and kept`,
            `${escape(f.name)} を開いた：${f.openCost.reads} 回・${size(f.openCost.bytes)}（目次。最初に1度だけ読んで、手元に置く）`,
          ),
        )
        .join("<br>")}</div>`
    : "";
  el.innerHTML = main + open;
}

function drawLog(entries) {
  $("log").innerHTML = entries
    .map(
      (r) =>
        `<li><span class="what">${escape(r.file.name)} <em>bytes=${r.offset}-${r.offset + r.length - 1} · ${escape(
          sectionOf(r.file, r.offset),
        )}</em></span><span class="n">${size(r.length)}</span><span class="n">${Math.round(r.ms)} ms</span></li>`,
    )
    .join("");
}

function curl(entries) {
  return entries
    .map((r) => `curl -s -r ${r.offset}-${r.offset + r.length - 1} ${r.file.source.url} | xxd | head -4`)
    .join("\n");
}

// --- answering: Japan --------------------------------------------------------

// As @reearth/whereabouts: a postal code is seven digits, typed with or
// without its separators.
const CODE_SEPARATORS = /[\s〒\-‐‑–—−ー－]/g;
function postalDigits(q) {
  const digits = q.normalize("NFKC").replace(CODE_SEPARATORS, "");
  return /^\d{1,7}$/.test(digits) ? digits : null;
}
// `和光市1-9-1` read as `和光市1丁目9-1`, as @reearth/whereabouts chomeReading.
// A name comes first: a bare `1-9-1` has no 町 for the 丁目 to be of.
function chomeReading(normalized) {
  if (normalized.includes("丁目")) return null;
  const m = /^(\D+)(\d+)-(?=\d)/u.exec(normalized);
  return m ? `${m[1]}${m[2]}丁目${normalized.slice(m[0].length)}` : null;
}

const point = (lonlat) => {
  const [lon, lat] = String(lonlat).split(",").map(Number);
  return Number.isFinite(lat) ? `${lat.toFixed(4)}, ${lon.toFixed(4)}` : "";
};
const postalCode = (d) => (d.length === 7 ? `〒${d.slice(0, 3)}-${d.slice(3)}` : d);

async function answerJapan(q, f, limit) {
  const digits = postalDigits(q);
  if (digits) {
    await f.postal.open();
    const hits = await lookupPrefix(f.postal.index, digits, limit);
    return {
      used: [f.postal],
      rows: hits.map((h) => {
        const [code, address] = h.payload.split("|");
        return { entry: address, locator: postalCode(code) };
      }),
      note: hits.length ? "" : t("No postal code begins with that.", "その番号で始まる郵便番号はありません。"),
      code: `const postal = await MokujiIndex.open("${f.postal.source.url}");\nawait postal.lookup(${JSON.stringify(digits)}, ${limit});`,
    };
  }

  const index = f.address.index;
  const normalized = index.normalize(q);
  const chome = chomeReading(normalized);
  const hits = await lookupPrefix(index, normalized, limit, [normalized, ...(chome ? [chome] : [])]);
  if (hits.length) {
    const within = hits[0].match === "within";
    return {
      used: [f.address],
      rows: hits.map((h) => ({ entry: h.term, locator: point(h.payload) })),
      note: within ? t("Found the town the address is in.", "その住所を含む町字が見つかりました。") : "",
      code: `const index = await MokujiIndex.open("${f.address.source.url}");\nawait index.lookup(${JSON.stringify(q)}, ${limit});`,
    };
  }

  // Nothing begins with it: the approximate index, by bigrams, searched as
  // the catalog says.
  await f.fuzzy.open();
  const found = (
    await f.fuzzy.index.search(q, { ...f.fuzzy.search, limit })
  ).results;
  return {
    used: [f.address, f.fuzzy],
    rows: found.map((r) => {
      const cut = r.payload.lastIndexOf("|");
      return { entry: r.payload.slice(0, cut), locator: point(r.payload.slice(cut + 1)), match: "≈" };
    }),
    note: found.length
      ? t(
          "No address begins with that, so a second file answered, by the pairs of characters in it.",
          "その文字列で始まる住所はないので、2文字ずつの組で探す2つめのファイルが答えました。",
        )
      : t("Nothing like it either.", "似たものもありません。"),
    code: `const fuzzy = await MokujiIndex.open("${f.fuzzy.source.url}");\nawait fuzzy.search(${JSON.stringify(q)}, ${JSON.stringify(f.fuzzy.search)});`,
  };
}

// --- answering: the world ------------------------------------------------------

// A payload in the places file: name, lon, lat, population, rank, id,
// labels (lang:name, separated by U+001F), country.
function place(payload) {
  const [name, lon, lat, , , id, labels = "", country = ""] = payload.split("\t");
  const local = Object.fromEntries(
    labels
      .split("\u001f")
      .map((l) => l.split(/:(.*)/s))
      .filter(([, v]) => v),
  );
  return { name, lon: Number(lon), lat: Number(lat), id, local, country };
}

async function answerWorld(q, f, limit) {
  const r = await f.planet.index.complete(q, limit + 2);
  const seen = new Set();
  const rows = [];
  for (const p of r.payloads.map(place)) {
    // A place is shown once under its several names; a payload with no id
    // (demo/poi writes five fields) cannot be matched, so each is kept.
    if (rows.length >= limit || (p.id && seen.has(p.id))) continue;
    if (p.id) seen.add(p.id);
    const shown = lang() === "ja" ? p.local.ja || p.name : p.name;
    rows.push({
      entry: shown,
      small: p.country,
      locator: `${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}`,
    });
  }
  return {
    used: [f.planet],
    rows,
    note: rows.length ? "" : t("No place name begins with that.", "その文字列で始まる地名はありません。"),
    code: `const planet = await MokujiIndex.open("${f.planet.source.url}");\nawait planet.complete(${JSON.stringify(q)}, ${limit + 2});`,
  };
}

// --- answering: books -----------------------------------------------------------

// The full text of books, a passage a document, by the bigram tokenizer
// (which takes a word of ASCII whole), ranked by BM25: in English,
// demo/classics' file, English classics from Standard Ebooks; in Japanese,
// demo/aozora's, works in 青空文庫. Each page searches the books in its own
// language.
const CLASSICS = new URL("./classics.mokuji", import.meta.url).href;
const AOZORA = new URL("./aozora.mokuji", import.meta.url).href;
const library = (f) => (lang() === "ja" ? f.aozora : f.classics);
/** A passage's book, as each file's payload names it. */
const bookPage = (p) => p.u ?? `https://www.aozora.gr.jp/cards/${p.c}/card${p.w}.html`;

/** A passage's few lines around the first place the query is found, with
 * every place marked: the query as typed, or failing that each of its
 * terms, as the bigram tokenizer makes them (TOKENIZERS.md: a run of letters
 * and digits, split where ASCII meets CJK; a piece all ASCII is one term,
 * any other its pairs of characters). Both are compared as the index
 * compares them, after NFKC and in lower case, a character at a time, so a
 * place found is a place in the passage as written; an ASCII term only
 * where it is a whole one. `width` is the characters shown; `spaced`, that
 * words are, so the ends come at a space and not in a word. */
function snippet(passage, q, { width, spaced }) {
  const chars = Array.from(passage.replace(/\n/g, " "));
  const fold = (c) => c.normalize("NFKC").toLowerCase();
  let plain = "";
  const from = []; // the passage's character each of plain's code units comes from
  chars.forEach((c, i) => {
    const f = fold(c);
    plain += f;
    for (let k = 0; k < f.length; k++) from.push(i);
  });
  from.push(chars.length);
  // The letters a term is made of, and of those, CJK, which a term of ASCII
  // ends against.
  const word = /[\p{Alphabetic}\p{N}]/u;
  const cjk = /[\u1100-\u11ff\u3000-\u30ff\u3130-\u318f\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{3ffff}]/u;
  const joins = (c) => c !== "" && word.test(c) && !cjk.test(c);
  const ascii = /^[\x00-\x7f]+$/;
  /** Where plain has n: [start, end) in the passage's characters; if
   * bounded, only where n is not part of a longer term. */
  const places = (n, bounded) => {
    const out = [];
    for (let at = plain.indexOf(n); at >= 0; at = plain.indexOf(n, at + 1)) {
      const end = at + n.length;
      if (bounded && ((word.test(n[0]) && joins(plain[at - 1] ?? "")) || (word.test(n.at(-1)) && joins(plain[end] ?? ""))))
        continue;
      out.push([from[at], from[end - 1] + 1]);
    }
    return out;
  };
  const want = fold(q).trim();
  let marks = want ? places(want, ascii.test(want)) : [];
  const whole = marks.length > 0;
  if (!whole) {
    // Split where ASCII meets CJK, as a run of CJK and a run of the rest
    // (which also splits a letter like ü from CJK, as the tokenizer does not:
    // a term that rare letters next to kanji would make goes unmarked).
    const runs = new RegExp(`${cjk.source}+|(?:(?!${cjk.source}).)+`, "gu");
    for (const piece of want.split(/[^\p{Alphabetic}\p{N}]+/u)) {
      for (const run of piece.match(runs) ?? []) {
        const c = Array.from(run);
        const whole = ascii.test(run);
        const terms = whole || c.length < 2 ? [run] : c.slice(0, -1).map((x, i) => x + c[i + 1]);
        for (const term of terms) marks.push(...places(term, whole));
      }
    }
  }
  marks.sort((x, y) => x[0] - y[0]);
  // Pairs overlap (ほん, んと, とう): one mark for each run of them.
  for (let i = 1; i < marks.length; ) {
    if (marks[i][0] <= marks[i - 1][1]) {
      marks[i - 1][1] = Math.max(marks[i - 1][1], marks[i][1]);
      marks.splice(i, 1);
    } else i++;
  }
  let start = Math.max(0, (marks[0]?.[0] ?? 0) - Math.round(width / 4));
  let end = Math.min(chars.length, start + width);
  const space = (i) => chars[i] === " ";
  if (spaced && start > 0 && !space(start - 1)) {
    const next = chars.indexOf(" ", start);
    if (next >= 0 && next < (marks[0]?.[0] ?? end)) start = next + 1;
  }
  if (spaced && end < chars.length && !space(end)) {
    const back = chars.lastIndexOf(" ", end);
    if (back > start + width / 2) end = back;
  }
  const text = (i, j) => escape(chars.slice(i, j).join(""));
  let out = start > 0 ? "…" : "";
  let at = start;
  for (const [i, j] of marks) {
    if (j <= at || i >= end) continue;
    out += text(at, Math.max(at, i)) + `<mark>${text(Math.max(at, i), Math.min(j, end))}</mark>`;
    at = Math.min(j, end);
  }
  out += text(at, end) + (end < chars.length ? "…" : "");
  return { html: out, whole };
}

async function answerText(q, f, limit) {
  const book = library(f);
  await book.open();
  const found = await book.index.search(q, { limit: Math.min(limit, 6) });
  const rows = found.results.map((r) => {
    const p = JSON.parse(r.payload);
    // About three lines of the column, in either script.
    const s = snippet(p.p, q, book === f.aozora ? { width: 96, spaced: false } : { width: 200, spaced: true });
    return {
      entry: p.t,
      small: p.a,
      href: bookPage(p),
      locator: `§${p.n}`,
      match: s.whole ? "" : "≈",
      snippet: s.html,
    };
  });
  return {
    used: [book],
    rows,
    note: found.matched
      ? t(
          `${found.matched.toLocaleString()} ${found.matched === 1 ? "passage matches" : "passages match"}; the best ${rows.length} by BM25.`,
          `一致した節は ${found.matched.toLocaleString()} 件、BM25 で上位 ${rows.length} 件。`,
        ) +
        (rows.some((r) => r.match)
          ? t(" ≈: the passage has every word, but not as typed.", "≈ は、2文字ずつの組をすべて含むが、打ったとおりの並びはない節。")
          : "")
      : t("No passage matches.", "一致する節はありません。"),
    code: `const index = await MokujiIndex.open("${book.source.url}");\nawait index.search(${JSON.stringify(q)}, { limit: ${Math.min(limit, 6)} });`,
  };
}

// --- the hero ------------------------------------------------------------------

const MODES = {
  jp: {
    open: (f) => [f.address, f.postal],
    answer: answerJapan,
    placeholder: () => t("An address, or a postal code", "住所、または郵便番号"),
    examples: ["東京都千代田区丸の内", "100-0005", "和光市", "大阪市北区梅田"],
  },
  text: {
    open: (f) => [library(f)],
    answer: answerText,
    placeholder: () => t("Words from a classic", "小説の一節"),
    get examples() {
      return lang() === "ja"
        ? ["メロスは激怒した", "銀河鉄道", "恥の多い生涯", "檸檬", "月夜"]
        : ["call me ishmael", "elementary", "baker street", "curiouser and curiouser", "a truth universally acknowledged"];
    },
  },
  world: {
    open: (f) => [f.planet],
    answer: answerWorld,
    placeholder: () => t("A place, anywhere", "世界のどこかの地名"),
    examples: ["tokyo", "reykj", "san fr", "東京タ", "timbu", "Zürich"],
  },
};

const hero = {
  mode: null,
  chosen: false, // whether the visitor picked the mode, rather than the language
  f: null,
  last: null, // the last answer, kept to redraw it in the other language
  running: false,
  again: false,
  typing: null,
};

function defaultMode() {
  return lang() === "ja" ? "jp" : "world";
}

function orderTabs() {
  const modes = document.querySelector("#hero-search .modes");
  const order = lang() === "ja" ? ["jp", "text", "world"] : ["world", "jp", "text"];
  for (const m of order) modes.append(modes.querySelector(`[data-mode="${m}"]`));
}

async function setMode(mode) {
  hero.mode = mode;
  document.querySelectorAll("#hero-search .modes button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === mode)));
  const m = MODES[mode];
  $("q").placeholder = m.placeholder();
  $("examples").innerHTML = m.examples.map((e) => `<button type="button">${escape(e)}</button>`).join("");
  $("results").innerHTML = "";
  $("note").textContent = "";
  $("q").value = "";
  hero.last = null;

  const f = hero.f;
  const opening = m.open(f);
  const opened = [];
  const log = [];
  try {
    await Promise.all(
      opening.map(async (file) => {
        const fresh = !file.opening;
        await file.open((r) => log.push(r));
        if (fresh) opened.push(file);
      }),
    );
  } catch (err) {
    // To try again on the next visit to the tab.
    for (const file of opening) if (!file.index) file.opening = null;
    if (hero.mode === mode) $("note").textContent = err.message;
    return;
  }
  if (hero.mode !== mode) return;
  hero.last = { reads: null, opened, shelf: [opening[0]], log, code: "" };
  draw();
  credit(opening);
}

function credit(used) {
  const lines = [...new Set(used.map((f) => f.index?.attribution).filter(Boolean))];
  $("credit").textContent = lines.join(" · ");
  // Whereabouts is named only beside its own files.
  const theirs = used.some((f) => f.source.url.startsWith(ORIGIN));
  document.querySelectorAll("#hero-search .credit a").forEach((a) => (a.hidden = !theirs));
  $("credit").classList.toggle("alone", !theirs);
}

function draw() {
  const a = hero.last;
  if (!a) return;
  if (a.rows) {
    $("results").innerHTML = a.rows
      .map((r) => {
        const entry = r.href ? `<a href="${escape(r.href)}">${escape(r.entry)}</a>` : escape(r.entry);
        return (
          `<li${r.snippet ? ` class="passage"` : ""}><span class="entry">${entry}${r.small ? `<small>${escape(r.small)}</small>` : ""}</span>` +
          `<span class="leader"></span>${r.match ? `<span class="match">${escape(r.match)}</span>` : ""}` +
          `<span class="locator">${escape(r.locator)}</span>` +
          // Already escaped, with the marks.
          (r.snippet ? `<span class="snippet">${r.snippet}</span>` : "") +
          `</li>`
        );
      })
      .join("");
    $("note").textContent = a.note ?? "";
  }
  drawReceipt($("receipt"), {
    reads: a.reads,
    bytes: a.bytes,
    of: a.shelf.reduce((n, f) => n + f.length, 0),
    ms: a.ms,
    opened: a.opened,
  });
  drawShelf($("shelf"), a.shelf);
  drawLog(a.log);
  $("code").firstElementChild.textContent = a.code || "";
}

async function query() {
  if (hero.running) {
    hero.again = true;
    return;
  }
  hero.running = true;
  try {
    do {
      hero.again = false;
      await once();
    } while (hero.again);
  } catch (err) {
    console.error(err);
    $("note").textContent = err.message;
  } finally {
    hero.running = false;
  }
}

async function once() {
  const q = $("q").value.trim();
  const mode = hero.mode;
  if (!q || !hero.f) {
    $("results").innerHTML = "";
    $("note").textContent = "";
    return;
  }
  const f = hero.f;
  const log = [];
  const all = Object.values(f);
  for (const file of all) {
    file.source.listener = (r) => log.push(r);
  }
  const touchedBefore = new Set(all.filter((x) => x.opening));
  const start = performance.now();
  let answer;
  try {
    answer = await MODES[mode].answer(q, f, 8);
  } catch (err) {
    $("note").textContent = err.message;
    return;
  }
  const ms = performance.now() - start;
  if (mode !== hero.mode || q !== $("q").value.trim()) return; // a later keystroke will draw

  const opened = answer.used.filter((x) => !touchedBefore.has(x));
  for (const file of all) age(file);
  // Reads made by opening a file are on its shelf already, as resident.
  const queryReads = log.filter((r) => !r.open);
  for (const r of queryReads) r.file.slices.push({ offset: r.offset, length: r.length, kind: "query" });

  hero.last = {
    ...answer,
    reads: queryReads.length,
    bytes: queryReads.reduce((n, r) => n + r.length, 0),
    ms,
    opened,
    shelf: answer.used,
    log,
  };
  draw();
  credit(answer.used);
}

/** Types the first example into the box, a keystroke at a time, each one a
 * real query. Stops as soon as the visitor does anything. */
function demo() {
  const text = MODES[hero.mode].examples[0];
  const chars = Array.from(text);
  if (reduced) {
    $("q").value = text;
    query();
    return;
  }
  let i = 0;
  hero.typing = setInterval(() => {
    $("q").value = chars.slice(0, ++i).join("");
    query();
    if (i >= chars.length) stopDemo();
  }, 140);
}
function stopDemo() {
  clearInterval(hero.typing);
  hero.typing = null;
}

async function startHero() {
  try {
    hero.f = await files();
  } catch (err) {
    $("note").textContent = t(`Could not reach the files: ${err.message}`, `ファイルに届きませんでした：${err.message}`);
    return;
  }
  orderTabs();
  await setMode(defaultMode());
  demo();

  document.querySelector("#hero-search .modes").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-mode]");
    if (!b || b.dataset.mode === hero.mode) return;
    stopDemo();
    hero.chosen = true;
    await setMode(b.dataset.mode);
    $("q").focus();
  });
  $("examples").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    stopDemo();
    $("q").value = b.textContent;
    query();
  });
  $("q").addEventListener("focus", stopDemo);
  $("q").addEventListener("input", () => {
    stopDemo();
    query();
  });
  $("copy-curl").addEventListener("click", async () => {
    const text = curl(hero.last?.log ?? []);
    try {
      await navigator.clipboard.writeText(text);
      flash($("copy-curl"), t("Copied", "コピーしました"));
    } catch {
      flash($("copy-curl"), t("Could not copy", "コピーできませんでした"));
    }
  });
}

function flash(button, text) {
  const span = button.querySelector(`[lang="${lang()}"]`);
  const was = span.textContent;
  span.textContent = text;
  setTimeout(() => (span.textContent = was), 1400);
}

// --- reverse geocoding ------------------------------------------------------

/** The name a 町丁目 is answered with, as @reearth/whereabouts reverseResult
 * names it: the registry's address when the area was linked to one 町字
 * (LINKED_ADDRESS), else the census's names after the registry's
 * municipality, normalized by ja-address. A file that names no fields has a
 * label that is one name. */
function areaName(polygon) {
  const f = polygon.fields;
  if (!f) return polygon.label;
  return f.LINKED_ADDRESS || jaAddress(f.PREF_NAME + f.MUNICIPALITY + f.S_NAME);
}

const MAPLIBRE = "https://unpkg.com/maplibre-gl@5.24.0/dist";
const dark = matchMedia("(prefers-color-scheme: dark)");
const mapStyle = () => `https://tiles.openfreemap.org/styles/${dark.matches ? "dark" : "positron"}`;

function load(tag, attrs) {
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement(tag), attrs, { onload: resolve, onerror: reject });
    document.head.append(el);
  });
}

const rev = { file: null, last: null, map: null, mode: "reverse" };

function drawReverse() {
  const a = rev.last;
  if (!a) return;
  const place = a.inside[0];
  $("reverse-answer").innerHTML = place
    ? `${escape(place.label)}<small>${a.lat.toFixed(5)}, ${a.lon.toFixed(5)} · geohash ${escape(a.cell)}</small>`
    : `${escape(t("In no 町丁目", "どの町丁目にも入っていません"))}<small>${a.lat.toFixed(5)}, ${a.lon.toFixed(5)}</small>`;
  drawReceipt($("reverse-receipt"), { reads: a.reads, bytes: a.bytes, of: rev.file.length, ms: a.ms, opened: a.opened });
  drawShelf($("reverse-shelf"), [rev.file]);
}

async function reverseAt(lat, lon) {
  const file = rev.file;
  const log = [];
  file.source.listener = (r) => log.push(r);
  const start = performance.now();
  const located = await locate(file.index, lat, lon);
  const found = { ...located, inside: located.inside.map((p) => ({ ...p, label: areaName(p) })) };
  const ms = performance.now() - start;
  if (rev.mode !== "reverse") return;
  age(file);
  for (const r of log) file.slices.push({ offset: r.offset, length: r.length, kind: "query" });
  rev.last = {
    ...found,
    lat,
    lon,
    ms,
    reads: log.length,
    bytes: log.reduce((n, r) => n + r.length, 0),
    opened: rev.last ? [] : [file],
  };
  drawReverse();

  const features = found.inside.map((c) => ({
    type: "Feature",
    properties: {},
    geometry: { type: "Polygon", coordinates: c.rings },
  }));
  rev.lastFeatures = features;
  setData("found", features);
  setData("point", [feature({ type: "Point", coordinates: [lon, lat] })]);
}

function setData(source, features) {
  rev.map?.getSource(source)?.setData({ type: "FeatureCollection", features });
}

function addLayers(map) {
  const css = getComputedStyle(html);
  const shu = css.getPropertyValue("--shu").trim();
  const ink = css.getPropertyValue("--ink").trim();
  const empty = { type: "geojson", data: { type: "FeatureCollection", features: [] } };
  for (const id of ["found", "point", "box", "cells", "route", "ends"]) map.addSource(id, structuredClone(empty));
  map.addLayer({ id: "found-fill", type: "fill", source: "found", paint: { "fill-color": shu, "fill-opacity": 0.14 } });
  map.addLayer({ id: "found-line", type: "line", source: "found", paint: { "line-color": shu, "line-width": 2 } });
  map.addLayer({
    id: "point",
    type: "circle",
    source: "point",
    paint: { "circle-radius": 5, "circle-color": shu, "circle-stroke-color": "#fff", "circle-stroke-width": 2 },
  });
  // Routing: where the roads are, the cells the search read, and the route.
  map.addLayer({ id: "box", type: "line", source: "box", paint: { "line-color": ink, "line-opacity": 0.35, "line-width": 1, "line-dasharray": [3, 3] } });
  map.addLayer({ id: "cells-fill", type: "fill", source: "cells", paint: { "fill-color": shu, "fill-opacity": 0.07 } });
  map.addLayer({ id: "cells-line", type: "line", source: "cells", paint: { "line-color": shu, "line-opacity": 0.2, "line-width": 0.6 } });
  map.addLayer({
    id: "route",
    type: "line",
    source: "route",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": shu, "line-width": 4 },
  });
  map.addLayer({
    id: "ends",
    type: "circle",
    source: "ends",
    paint: { "circle-radius": 5, "circle-color": ink, "circle-stroke-color": "#fff", "circle-stroke-width": 2 },
  });
}

// --- routing -------------------------------------------------------------------

// demo/routing's files: Overture's roads around 和光市 as a graph-cells file,
// and contraction hierarchies over every level of it in a graph-ch file bound
// to it (PROFILES.md), both as demo/routing/build.mjs writes them. The search
// is mokuji/routing's: over every level, it reads the hierarchy alone, and
// opens the network only to check the two belong together.
const ROADS = new URL("./roads.mokuji", import.meta.url).href;
const ROADS_CH = new URL("./roads-ch.mokuji", import.meta.url).href;
const ROADS_BOX = [139.52, 35.71, 139.73, 35.86];
const EXAMPLE = [
  [139.6123, 35.7881], // 和光市駅
  [139.7209, 35.7778], // 赤羽駅
];

/** A geohash cell's bounds, [west, south, east, north]. */
function cellBounds(hash) {
  const lo = [-180, -90];
  const hi = [180, 90];
  let axis = 0;
  for (const ch of hash) {
    const v = "0123456789bcdefghjkmnpqrstuvwxyz".indexOf(ch);
    for (let bit = 4; bit >= 0; bit--) {
      const mid = (lo[axis] + hi[axis]) / 2;
      if ((v >> bit) & 1) lo[axis] = mid;
      else hi[axis] = mid;
      axis = 1 - axis;
    }
  }
  return [lo[0], lo[1], hi[0], hi[1]];
}

const route = { network: null, file: null, ready: false, ends: [], last: null, run: 0, drawn: { cells: [], line: [] } };

function inBox([lon, lat]) {
  const [w, s, e, n] = ROADS_BOX;
  return lon >= w && lon <= e && lat >= s && lat <= n;
}

const feature = (geometry) => ({ type: "Feature", properties: {}, geometry });

/** The cells a search has read, of either file, as squares on the map; the
 * core, which is no cell, is not drawn. */
function cellFeatures(hierarchy) {
  const hashes = new Set();
  const at = (n, precision) => geohash(n[1] / 1e6, n[0] / 1e6, precision);
  for (const [doc, cell] of hierarchy.cells) if (doc !== hierarchy.core && cell.p.length) hashes.add(at(cell.p, hierarchy.params.precision));
  const graph = hierarchy.graph;
  for (const cell of graph.cells.values()) if (cell.n.length) hashes.add(at(cell.n, graph.params.precisions[cell.level]));
  return [...hashes].map((hash) => {
    const [w, s, e, n] = cellBounds(hash);
    return feature({ type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] });
  });
}

/** Puts routing's state on the map: the box, the ends, the cells, the route. */
function drawRouteMap() {
  const [w, s, e, n] = ROADS_BOX;
  setData("box", [feature({ type: "LineString", coordinates: [[w, s], [e, s], [e, n], [w, n], [w, s]] })]);
  setData("ends", route.ends.map((p) => feature({ type: "Point", coordinates: p })));
  setData("cells", route.drawn.cells);
  setData("route", route.drawn.line);
}

const HINT = () => t("Within the dashed box around 和光市", "和光市のまわり、点線の枠の中で");

function drawRoute() {
  const a = route.last;
  if (!a) {
    $("reverse-answer").innerHTML =
      `${escape(route.ends.length ? t("Now the end", "次に終点") : t("Click a start", "始点をクリック"))}<small>${escape(HINT())}</small>`;
    return;
  }
  const km = (metres(a.from, a.to) / 1000).toFixed(1);
  $("reverse-answer").innerHTML = a.found
    ? `${escape(t(`${(a.found.cost / 600).toFixed(1)} min by car`, `車で ${(a.found.cost / 600).toFixed(1)} 分`))}` +
      `<small>${escape(t(`${km} km apart · ${plural(a.rounds, "round")} of reads · ${plural(a.cells, "cell")}`, `直線 ${km} km · ${a.rounds} 往復 · ${a.cells} セル`))}</small>`
    : `${escape(t("No route between them", "この2点を結ぶ道がありません"))}<small>${escape(t(`${plural(a.rounds, "round")}`, `${a.rounds} 往復`))}</small>`;
  drawReceipt($("reverse-receipt"), { reads: a.reads, bytes: a.bytes, of: route.network.length + route.file.length, ms: a.ms, opened: a.opened });
  drawShelf($("reverse-shelf"), [route.network, route.file]);
}

/** Searches between two points. A search started later, or a switch away
 * from routing, makes this one's answer stale: it is then not drawn. */
async function routeBetween(from, to) {
  const run = ++route.run;
  const live = () => run === route.run && rev.mode === "route";
  const books = [route.network, route.file];
  const log = [];
  route.drawn = { cells: [], line: [] };
  drawRouteMap();
  const start = performance.now();
  let done = false;
  // A search from nothing read: a reader of each file, with no cells yet.
  const hierarchy = new RoutingHierarchy(route.file.index, new RoutingGraph(route.network.index));
  // Each read shows as it comes: the cells read so far, and how many rounds.
  // A read is logged before its cells are parsed, so the drawing waits a turn.
  const progress = () => {
    if (!live() || done) return;
    route.drawn.cells = cellFeatures(hierarchy);
    setData("cells", route.drawn.cells);
    const rounds = hierarchy.rounds + hierarchy.graph.rounds;
    $("reverse-answer").innerHTML = `${escape(t("Searching…", "探索中…"))}<small>${escape(t(plural(rounds, "round"), `${rounds} 往復`))}</small>`;
  };
  // A search still reading when the next starts has its later reads counted
  // in the next one's receipt: the files are shared, and so is a read.
  for (const book of books) {
    book.source.listener = (r) => {
      log.push(r);
      setTimeout(progress, 0);
    };
  }
  let found;
  try {
    found = await hierarchy.route(from, to);
  } catch (err) {
    done = true;
    if (live()) $("reverse-answer").textContent = err.message;
    return;
  }
  done = true;
  const ms = performance.now() - start;
  if (!live()) return;
  for (const book of books) {
    age(book);
    for (const r of log) if (r.file === book) book.slices.push({ offset: r.offset, length: r.length, kind: "query" });
  }
  route.last = {
    from,
    to,
    found: found.found ? found : null,
    ms,
    rounds: found.rounds,
    cells: cellFeatures(hierarchy).length,
    reads: log.length,
    bytes: log.reduce((n, r) => n + r.length, 0),
    opened: route.opened ? [] : books,
  };
  route.opened = true;
  route.drawn = {
    cells: cellFeatures(hierarchy),
    line: found.found ? [feature({ type: "LineString", coordinates: found.line })] : [],
  };
  drawRouteMap();
  drawRoute();
}

function routeClick(p) {
  if (!route.ready) return; // still opening, or the files did not belong together
  if (!inBox(p)) {
    $("reverse-answer").innerHTML = `${escape(t("Outside the roads", "道路データの外です"))}<small>${escape(HINT())}</small>`;
    return;
  }
  route.ends = route.ends.length === 1 ? [route.ends[0], p] : [p];
  if (route.ends.length === 2) {
    routeBetween(...route.ends);
    return;
  }
  route.run += 1; // whatever is still searching is no longer wanted
  route.last = null;
  route.drawn = { cells: [], line: [] };
  drawRouteMap();
  $("reverse-receipt").innerHTML = "";
  drawRoute();
}

const MAP_SOURCES = ["found", "point", "box", "cells", "route", "ends"];

async function setMapMode(mode) {
  rev.mode = mode;
  document.querySelectorAll(".map-modes button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.map === mode)));
  $("reverse-credit-line").hidden = mode !== "reverse";
  $("route-credit-line").hidden = mode !== "route";
  for (const id of MAP_SOURCES) setData(id, []);
  $("reverse-answer").innerHTML = "";
  $("reverse-receipt").innerHTML = "";
  $("reverse-shelf").innerHTML = "";
  if (mode === "reverse") {
    rev.map?.flyTo({ center: REVERSE_START, zoom: 13.5 });
    if (rev.last) {
      drawReverse();
      setData("found", rev.lastFeatures ?? []);
      setData("point", [feature({ type: "Point", coordinates: [rev.last.lon, rev.last.lat] })]);
    } else if (rev.file?.index) reverseAt(REVERSE_START[1], REVERSE_START[0]);
    else if (rev.error) $("reverse-answer").textContent = rev.error;
    return;
  }
  const [w, s, e, n] = ROADS_BOX;
  rev.map?.fitBounds([[w, s], [e, n]], { padding: 16 });
  drawRouteMap();
  if (!route.ready) {
    $("reverse-answer").textContent = t("Opening the roads…", "道路のファイルを開いています…");
    route.network ??= new Book(ROADS);
    route.file ??= new Book(ROADS_CH);
    try {
      await Promise.all([route.network.open(null, { residentDictionary: true }), route.file.open(null, { residentDictionary: true })]);
      // Refused here, not at the first search, if the two do not belong together.
      new RoutingHierarchy(route.file.index, new RoutingGraph(route.network.index));
      route.ready = true;
    } catch (err) {
      // To try again on the next visit to the tab.
      route.network = null;
      route.file = null;
      if (rev.mode === "route") $("reverse-answer").textContent = err.message;
      return;
    }
    if (rev.mode !== "route") return;
  }
  if (route.last) {
    // Back to the tab: what was found, as it was.
    route.ends = [route.last.from, route.last.to];
    drawRouteMap();
    drawRoute();
    return;
  }
  route.ends = [...EXAMPLE];
  routeBetween(...EXAMPLE);
}

const REVERSE_START = [139.7671, 35.6812];

async function startReverse() {
  // The map and the tabs come first: routing needs nothing from Whereabouts.
  try {
    await Promise.all([
      load("link", { rel: "stylesheet", href: `${MAPLIBRE}/maplibre-gl.css` }),
      load("script", { src: `${MAPLIBRE}/maplibre-gl.js` }),
    ]);
  } catch (err) {
    $("reverse-answer").textContent = err.message ?? String(err);
    return;
  }
  const map = new maplibregl.Map({
    container: "map",
    style: mapStyle(),
    center: REVERSE_START,
    zoom: 13.5,
    attributionControl: { compact: true },
    cooperativeGestures: matchMedia("(pointer: coarse)").matches,
  });
  rev.map = map;
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  document.querySelector(".map-modes").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-map]");
    if (b && b.dataset.map !== rev.mode) setMapMode(b.dataset.map);
  });
  const opened = (async () => {
    try {
      const f = await files();
      rev.file = f.reverse;
      await rev.file.open();
      $("reverse-credit").textContent = rev.file.index.attribution ?? "";
    } catch (err) {
      rev.error = err.message;
      if (rev.mode === "reverse") $("reverse-answer").textContent = err.message;
    }
  })();
  map.on("load", async () => {
    // Compact attribution starts open; on a phone it covers the map.
    map.getContainer().querySelector(".maplibregl-compact-show")?.classList.remove("maplibregl-compact-show");
    addLayers(map);
    await opened;
    if (rev.mode === "reverse" && rev.file?.index && !rev.last) reverseAt(REVERSE_START[1], REVERSE_START[0]);
    if (rev.mode === "route") drawRouteMap();
  });
  map.on("click", (e) => {
    if (rev.mode === "route") routeClick([e.lngLat.lng, e.lngLat.lat]);
    else if (rev.file?.index) reverseAt(e.lngLat.lat, e.lngLat.lng);
  });
  dark.addEventListener("change", () => {
    map.setStyle(mapStyle());
    map.once("style.load", () => {
      // The new style has none of the layers: put them back, and what they showed.
      addLayers(map);
      if (rev.mode === "route") drawRouteMap();
      else if (rev.last) {
        setData("found", rev.lastFeatures ?? []);
        setData("point", [feature({ type: "Point", coordinates: [rev.last.lon, rev.last.lat] })]);
      }
    });
  });
}

// --- the page ----------------------------------------------------------------

// The switch is a link to the other page; following it is a choice, kept so
// that / stops sending this visitor to /ja/, or starts.
document.querySelectorAll("[data-set-lang]").forEach((a) =>
  a.addEventListener("click", () => {
    try {
      localStorage.setItem("mokuji-lang", a.dataset.setLang);
    } catch {}
  }),
);

// The library's code in four languages, one shown.
document.querySelector(".langs")?.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-code]");
  if (!tab) return;
  for (const b of document.querySelectorAll(".langs [data-code]")) b.setAttribute("aria-selected", String(b === tab));
  for (const c of document.querySelectorAll(".code-tab")) c.hidden = c.dataset.code !== tab.dataset.code;
});

// Copy an install command, and say so on the button.
for (const button of document.querySelectorAll(".installs .copy")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.previousElementSibling.textContent);
      flash(button, t("Copied", "コピーしました"));
    } catch {
      flash(button, t("Could not copy", "コピーできませんでした"));
    }
  });
}

const bar = document.querySelector(".bar");
addEventListener("scroll", () => bar.classList.toggle("scrolled", scrollY > 8), { passive: true });

startHero();

// The map and its file load when the section comes near.
new IntersectionObserver(
  (entries, observer) => {
    if (entries.some((e) => e.isIntersecting)) {
      observer.disconnect();
      startReverse();
    }
  },
  { rootMargin: "400px" },
).observe($("reverse"));
