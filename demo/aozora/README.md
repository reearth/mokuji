# The full text of 青空文庫

`../documents` searches a specification; this searches literature, a
library's worth of it, and is the file the Japanese landing page searches
live, in its full-text tab (the English page searches
[`../classics`](../classics)). After a rebuild, `cp aozora.mokuji ../../site/`. The
works of nine authors in 青空文庫 (Aozora Bunko), out of copyright: 夏目漱石,
森鴎外, 樋口一葉, 芥川竜之介, 宮沢賢治, 梶井基次郎, 太宰治, 中島敦 and 新美南吉.

```sh
./fetch-texts.sh
python3 corpus.py --list list_person_all_extended_utf8.csv --texts aozorabunko_text --out passages.tsv
mokuji build passages.tsv aozora.mokuji --tokenizer bigram --docs-per-payload-block 4 \
    --attribution "青空文庫 (https://www.aozora.gr.jp/)" \
    --meta texts=aozorahack/aozorabunko_text@0984f7dc18a2270bdfd2ff99bf14fd1b3ebb4f65 \
    $(python3 ../provenance.py args list.zip)
mokuji search aozora.mokuji メロスは激怒した -n 6
```

`fetch-texts.sh` takes 青空文庫's list of works from 青空文庫, and the texts
from aozorahack/aozorabunko_text, the same files unzipped, at a fixed commit,
so that 1,421 texts are one clone rather than 1,421 downloads from
青空文庫's server.

A document is a **passage**, not a work: paragraphs run together until they
pass 400 characters, and one of more than 800 is cut, after a 。 where it
has one; 99% of the passages are under 1,000 characters. A result is then a place in a work, which can be
shown, where a whole novel matching a query says little. The payload is the
passage with its work's title, author and card, so the result needs no
second read. `corpus.py` takes out ruby, 青空文庫's notes, the title lines
and the colophon, and takes a work that 青空文庫 has in two spellings
(新字新仮名 and 旧字旧仮名, say) once, in the newer: two entries are one work
when they share a reading and the year and month they were first
published, since a spelling can change the title (坊っちゃん and
坊っちやん).

| | |
|---|---|
| Works | 1,255 |
| Passages | 24,659, 11.9 million characters |
| Terms | bigrams, 9.9 million in all |
| Index | 28.7 MB: postings 10.6, payload 16.0, dictionary 1.9 |
| Build | about 8 s |

The landing page's five examples, and one more, 6 results each:

| Query | Matches | Reads (dictionary and postings + payload) | KB |
|---|---|---|---|
| メロスは激怒した | 2 | 14 (13 + 1) | 60.8 |
| 銀河鉄道 | 1 | 5 (4 + 1) | 15.4 |
| 恥の多い生涯 | 2 | 12 (10 + 2) | 37.3 |
| 檸檬 | 4 | 5 (2 + 3) | 15.8 |
| 月夜 | 103 | 7 (2 + 5) | 16.4 |
| ほんとうのさいわい | 2 | 18 (16 + 2) | 74.0 |

A query reads 15 to 74 KB of the 28.7 MB, and its reads grow with the
pairs of characters it has, not with the size of the library.

Four passages to a payload block are the middle of three tried, on
吾輩は猫である, 羅生門 and 人間失格. One a block makes the file 32.8 MB, and
four read a fifth to three quarters more bytes a query than one, since a
block is read whole for one of its passages. Sixteen make it 26.5 MB, and
read 1.6 to 2.3 times what four do.

## What a match is

A match has every pair of characters of the query, anywhere in the
passage: bigrams, as `../documents` explains, need no dictionary but say
nothing of order. ほんとうのさいわい matches a passage of 銀河鉄道の夜 that
has ほん, んと, とう, … in other places, besides the one that has the
phrase. The landing page marks the query where the passage has it, and a
match without it with ≈. `--positions` would test the order in the index,
at about three times the size (`../documents`, Phrases).

A query of one character matches only where that character stands alone,
between punctuation: 猫 finds 「猫」, and not 黒猫.

## The texts

The works are out of copyright. The texts are those 青空文庫's volunteers
typed and proofread, and the page credits 青空文庫 under the results, as
the file's attribution says.
