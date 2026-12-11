// The private tokenizer this demo indexes and queries with, `x-morph-ipadic`:
// a text split into words by the dictionary build.mjs writes, as MeCab
// splits it, each word one term.
//
// The text is put through NFKC and lowercased first, as `bigram` does, so
// that ＬＯＤ２ and lod2 are one term; this is not what MeCab is given in
// compare.mjs, and changes some splits. A word's term is its base form where
// the dictionary has one (使っ is 使う), and otherwise what the text has.
// Symbols (記号) are no terms, except the letters IPADIC counts among them
// (記号,アルファベット: α, a letter alone); spaces are in no word to begin
// with. `bigram` keeps letters and digits and nothing else, which is near
// this, not the same.
//
// Two choices are left to options, which the parameters record:
//
// - `stop`: parts of speech, by their first feature, that are no terms
//   either: particles and auxiliaries (助詞, 助動詞), say, so that の in a
//   query is not a term every match must have.
// - `joinAscii`: words side by side, nothing between them, each all ASCII
//   letters and digits, are one term, of what the text has: MeCab makes lod2
//   two unknown words, lod and 2, where `bigram` keeps an ASCII run whole.
//
// The identifier is private (TOKENIZERS.md, "Why there is no ICU or
// morphological entry"). Its parameters name the dictionary by its source's
// hash and by how build.mjs read that source (which features are the part of
// speech and the base form, and how EUC-JP was decoded), so that a reader
// with a dictionary read otherwise can tell; they do not name the engine's
// version, which a split also depends on.

export const TOKENIZER = "x-morph-ipadic";

/** The variants index.mjs and search.mjs compare, by name. */
export const VARIANTS = {
  all: {},
  stop: { stop: ["助詞", "助動詞"] },
  ascii: { joinAscii: true },
  "stop-ascii": { stop: ["助詞", "助動詞"], joinAscii: true },
};

const KEEP = "記号,アルファベット";
const ASCII = /^[a-z0-9]+$/;

/** The tokenizer's parameters for the dictionary `dict`, a MorphDictionary,
 * with `options`. */
export function tokenizerParams(dict, { stop = [], joinAscii = false } = {}) {
  const source = dict.index.sources.find((s) => s.uri?.endsWith(".tar.gz"));
  if (!source) throw new Error("the dictionary records no IPADIC source");
  const read = dict.index.generator.params;
  return {
    dictionary: source.contentHash,
    read: { "pos-features": read["pos-features"], "extra-features": read["extra-features"], "euc-jp": read["euc-jp"] },
    normalize: "nfkc-lower",
    form: "base",
    drop: ["記号", ...stop],
    keep: [KEEP],
    // 0 or 1, as the library's writer records a flag.
    "join-ascii": joinAscii ? 1 : 0,
  };
}

/** The words of `text`, as `termsOf` takes them: split once, so that a
 * caller trying several options splits once. */
export function words(dict, text) {
  return dict.split(text.normalize("NFKC").toLowerCase());
}

/** The terms of `words`, in order. */
export function termsOf(words, { stop = [], joinAscii = false } = {}) {
  const out = [];
  let run = null; // the ASCII run being joined: its text and where it ends
  for (const w of words) {
    if (joinAscii && ASCII.test(w.surface)) {
      if (run && run.end === w.start) {
        run.text += w.surface;
        run.end = w.end;
      } else {
        if (run) out.push(run.text);
        run = { text: w.surface, end: w.end };
      }
      continue;
    }
    if (run) out.push(run.text);
    run = null;
    if (w.pos.startsWith("記号") && !w.pos.startsWith(KEEP)) continue;
    if (stop.some((p) => w.pos.startsWith(p + ","))) continue;
    const base = w.extra[0];
    out.push(base && base !== "*" ? base : w.surface);
  }
  if (run) out.push(run.text);
  return out;
}
