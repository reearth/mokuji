# The full text of English classics

[`../aozora`](../aozora) in English: the file the landing page's English
side searches live, in its classics tab, where the Japanese side searches
青空文庫. After a rebuild, `cp classics.mokuji ../../site/`. 103 books by
nine authors, from [Standard Ebooks](https://standardebooks.org/): Austen,
Dickens, Conan Doyle, Carroll, Melville, Poe, Shakespeare, Twain and Wilde.

```sh
./fetch-texts.sh
python3 corpus.py --books books --list books.txt --out passages.tsv
mokuji build passages.tsv classics.mokuji --tokenizer bigram --docs-per-payload-block 4 \
    --license CC0-1.0 --attribution "Standard Ebooks (https://standardebooks.org/)" \
    --source books.txt
mokuji search classics.mokuji call me ishmael -n 6
```

`books.txt` lists each book's repository in github.com/standardebooks and
the commit it was taken at, and the file records its hash as its source.
`fetch-texts.sh` checks out those commits, with only the text and the
package document of each; `./fetch-texts.sh --latest` moves every book to
its latest commit and rewrites the list.

A document is a **passage**, as in `../aozora`: paragraphs run together
until they pass 600 characters, and one of more than 1,200 is cut, after a
sentence where one ends in time and otherwise at a space; half the passages
are under 743 characters, and all under 1,800. They run on across chapters,
and across the poems or stories of a collection, so a passage of Poe's
*Poetry* may end one poem and begin the next.
A play's line is a paragraph with its speaker first (`Hamlet: To be, or
not to be…`). `corpus.py` takes the files of each book's spine whose body
is the work (`bodymatter`), so the title page, imprint, dramatis personae,
endnotes and colophon are left out, and so are headings and note
references. The test is a file's, and a few books keep part of the work in
a file of front matter: Moby Dick's Etymology and Extracts are left out.

The bigram tokenizer serves English too: it takes a word of ASCII whole,
lowercased, so this is a word index, and the same reader and the same
page answer both languages.

| | |
|---|---|
| Books | 103 (40 of them Shakespeare's plays and poems) |
| Passages | 62,471, 50.7 million characters |
| Terms | words, 9.4 million in all |
| Index | 35.9 MB: payload 27.5, postings 7.6, dictionary 0.5 |
| Build | about 6 s |

Four times the text of `../aozora` makes a file a quarter larger: the
payload is the text, compressed, and a word index has far fewer terms
than one of pairs of characters.

The landing page's five examples, and one more, 6 results each:

| Query | Matches | Reads (dictionary and postings + payload) | KB |
|---|---|---|---|
| call me ishmael | 2 | 8 (6 + 2) | 51.7 |
| elementary | 15 | 8 (2 + 6) | 17.4 |
| baker street | 122 | 9 (4 + 5) | 25.6 |
| curiouser and curiouser | 1 | 4 (3 + 1) | 55.8 |
| a truth universally acknowledged | 1 | 8 (7 + 1) | 64.8 |
| to be or not to be | 6,941 | 15 (9 + 6) | 213.0 |

A query's cost is in its commonest words: *and*, *a* and *to* are in
most of the passages, and their postings are the longest in the file.

## What a match is

A match has every word of the query, anywhere in the passage, in any
order; the landing page marks the query where the passage has it as
typed, and a match without it with ≈. Ranking is BM25, which weighs a
word by how rare it is, so a query of common words ranks poorly: *to be
or not to be* matches 6,941 passages, and the one in Hamlet is not among
the first twenty, since every word of it is common. `--positions` and
`mokuji search --phrase` would find the phrase itself, at several times
the size (`../documents`, Phrases).

Words are not stemmed: *whale* does not match *whales*.

## The texts

Standard Ebooks' editions are of texts in the public domain in the United
States, and Standard Ebooks dedicates its own work on them to the public
domain (CC0 1.0). The last of the authors to die, Conan Doyle, died in
1930, so the works are out of copyright in Japan and the European Union as
well. The page credits Standard Ebooks under the results, and links each
result to the book's page there.
