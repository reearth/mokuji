#!/usr/bin/env python3
"""Turn Standard Ebooks' editions of English classics into passages
`mokuji build` can index.

    python3 corpus.py --books books --list books.txt --out passages.tsv

`--books` holds the repositories fetch-texts.sh checked out, one a book,
and `--list` is books.txt, which says which, in order. A book's text is its
package document's spine, less what is not the work: the files whose body
is not `bodymatter` (the title page, imprint, dramatis personae, endnotes,
colophon and so on). The test is a file's: a dedication in a file of the
work is kept, and a preface or epigraphs in a file of their own are not.

A document is a passage: paragraphs run together until they pass PASSAGE
characters, and one of more than twice that, with what was waiting in
front of it, cut after the first `.`, `!`, `?` or `;` past PASSAGE
characters (or, where none comes before twice PASSAGE, at the last space).
A paragraph is a `p`, a list item, or a row of a play's table, its speaker
first. Headings and note references are left out, and passages run on
across chapters, and across the poems or stories of a collection. Each
line of the output is the passage, a tab, then the payload as JSON:

  u  the book's page on Standard Ebooks (its dc:identifier)
  t  the title
  a  the author
  n  the passage's number in the book, from 1
  p  the passage
"""

import argparse
import json
import pathlib
import re
import sys
import xml.etree.ElementTree as ET

PASSAGE = 600
X = "{http://www.w3.org/1999/xhtml}"
EPUB = "{http://www.idpf.org/2007/ops}type"
OPF = "{http://www.idpf.org/2007/opf}"
DC = "{http://purl.org/dc/elements/1.1/}"
BLOCKS = {"p", "li", "tr", "dt", "dd"}
SPACE = re.compile(r"\s+")


def text_of(el):
    """An element's text as read: note references out, a line break a space."""
    out = []

    def walk(e):
        if EPUB in e.attrib and "noteref" in e.attrib[EPUB]:
            if e.tail:
                out.append(e.tail)
            return
        if e.tag == X + "br":
            out.append(" ")
        if e.text:
            out.append(e.text)
        for child in e:
            walk(child)
        if e is not el and e.tail:
            out.append(e.tail)

    walk(el)
    return SPACE.sub(" ", "".join(out)).strip()


def paragraphs(path):
    root = ET.parse(path).getroot()
    body = root.find(X + "body")
    if body is None or "bodymatter" not in body.attrib.get(EPUB, ""):
        return []
    out = []

    def walk(e):
        tag = e.tag.removeprefix(X)
        # A play's row is one paragraph, its speaker and the speech, however
        # the speech is set (verse is paragraphs of lines inside the cell).
        if tag == "tr":
            cells = [text_of(td) for td in e if td.tag == X + "td"]
            text = ": ".join(c for c in cells if c)
            if text:
                out.append(text)
            return
        if tag in BLOCKS and not any(c.tag.removeprefix(X) in BLOCKS for c in e.iter() if c is not e):
            text = text_of(e)
            if text:
                out.append(text)
            return
        if re.fullmatch(r"h[1-6]|hgroup|header", tag):
            return
        for child in e:
            walk(child)

    walk(body)
    return out


def passages(paras, size=PASSAGE):
    out, here = [], ""
    for para in paras:
        # What is waiting goes in front of a long paragraph, rather than
        # being a passage of a line or two on its own.
        if here and len(para) > size * 2:
            para, here = f"{here}\n{para}", ""
        while len(para) > size * 2:
            m = re.compile(r"[.!?;][”’]?\s").search(para, size, size * 2)
            # Failing a sentence's end, at the last space.
            cut = m.end() if m else (para.rfind(" ", size, size * 2) + 1 or size * 2)
            out.append(para[:cut].strip())
            para = para[cut:].strip()
        here = f"{here}\n{para}" if here else para
        if len(here) >= size:
            out.append(here)
            here = ""
    if here:
        out.append(here)
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--books", required=True)
    parser.add_argument("--list", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    books = [line.split()[0] for line in pathlib.Path(args.list).read_text().splitlines() if line.strip()]
    count = chars = 0
    with open(args.out, "w", encoding="utf-8") as out:
        for repo in books:
            epub = pathlib.Path(args.books) / repo / "src" / "epub"
            opf = ET.parse(epub / "content.opf").getroot()
            meta = opf.find(OPF + "metadata")
            title = meta.find(DC + "title").text
            page = meta.find(DC + "identifier").text
            author = " & ".join(c.text for c in meta.findall(DC + "creator"))
            manifest = {i.get("id"): i.get("href") for i in opf.find(OPF + "manifest")}
            paras = []
            for ref in opf.find(OPF + "spine"):
                href = manifest[ref.get("idref")]
                paras += paragraphs(epub / href)
            for n, p in enumerate(passages(paras), 1):
                payload = {"u": page, "t": title, "a": author, "n": n, "p": p}
                out.write(p.replace("\n", " ").replace("\t", " ") + "\t" + json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
                count += 1
                chars += len(p)
    print(f"{len(books)} books, {count} passages, {chars:,} characters", file=sys.stderr)


if __name__ == "__main__":
    main()
