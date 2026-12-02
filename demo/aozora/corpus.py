#!/usr/bin/env python3
"""Turn works from 青空文庫 (Aozora Bunko) into passages `mokuji build` can index.

    python3 corpus.py --list list_person_all_extended_utf8.csv \\
        --texts aozorabunko_text --out passages.tsv

`--list` is 青空文庫's list of works, authors and files
(https://www.aozora.gr.jp/index_pages/list_person_all_extended_utf8.zip).
`--texts` is a checkout of aozorahack/aozorabunko_text, the same texts
unzipped, where a work's `cards/<person>/files/<name>.zip` is
`cards/<person>/files/<name>/<name>.txt`. Only works out of copyright are
taken, by the authors in AUTHORS.

A document is a passage: paragraphs run together until they pass PASSAGE
characters, and a paragraph of more than twice that cut after the first 。
past PASSAGE characters (or 、, where no 。 comes before twice PASSAGE; or
at twice PASSAGE, where neither does). A result is then a place in a work
that can be shown, not a whole novel. Each line of the output is the
passage, a tab, then the payload as JSON:

  w  the work's 作品ID
  c  its author's 人物ID: the work's card on 青空文庫 is
     https://www.aozora.gr.jp/cards/<c>/card<w>.html
  t  the title
  a  the author
  n  the passage's number in the work, from 1
  p  the passage

The text is the passage as read: ruby (《》 and ｜), the 青空文庫 notes in
［＃］, and the ※ that marks a character the text could not encode are
taken out, and so are the title lines and notes on notation at the top,
and the transcriber's notes and colophon at the foot (底本 on). Nothing
else is changed.

A work 青空文庫 has in more than one spelling (新字新仮名 and 旧字旧仮名, say)
is taken once, in the newest that has a text in the checkout. Two entries
are one work when they have the same reading and the same year and month
of first publication (初出). One with no 初出 is another's when that is
the only entry with a 初出 and its title, or failing that its reading,
and otherwise its own.
"""

import argparse
import csv
import json
import pathlib
import re
import sys
import unicodedata

AUTHORS = ["夏目漱石", "森鴎外", "樋口一葉", "芥川竜之介", "宮沢賢治", "梶井基次郎", "太宰治", "中島敦", "新美南吉"]
PASSAGE = 400

RUBY = re.compile(r"《[^》]*》|｜")
# 青空文庫's notes, and a transcriber's cue to a note of their own (［※１］).
NOTE = re.compile(r"※?［＃[^］]*］|［※[0-9０-９]+］")


RULE = re.compile(r"-{10,}")


def clean(raw):
    """The body of a work: what is between its header and colophon, as read."""
    lines = raw.splitlines()
    # The header ends at the second rule of dashes, when the file explains
    # its marks; otherwise at the first blank line, after the title lines.
    rules = [i for i, line in enumerate(lines[:60]) if RULE.fullmatch(line.strip())]
    if len(rules) >= 2:
        lines = lines[rules[1] + 1 :]
    else:
        first = next((i for i, line in enumerate(lines) if not line.strip()), 0)
        lines = lines[first + 1 :]
    # Notes on notation of the transcriber's own, closed by a rule.
    head = next((i for i, line in enumerate(lines[:5]) if line.strip()), None)
    if head is not None and lines[head].strip().startswith("［表記について］"):
        close = next((i for i, line in enumerate(lines[head : head + 40], head) if RULE.fullmatch(line.strip())), None)
        if close is not None:
            lines = lines[close + 1 :]
    end = next((i for i, line in enumerate(lines) if line.startswith("底本：")), len(lines))
    # Transcriber's notes before the colophon, after a rule.
    for i in range(end):
        if RULE.fullmatch(lines[i].strip()) and any("入力者注" in line for line in lines[i + 1 : i + 4]):
            end = i
            break
    body = []
    for line in lines[:end]:
        line = RUBY.sub("", line)
        # A note may hold another (a 外字 inside a correction): innermost first.
        while True:
            shorter = NOTE.sub("", line)
            if shorter == line:
                break
            line = shorter
        line = line.strip().strip("　")
        if line:
            body.append(line)
    return body


def passages(paragraphs, size=PASSAGE):
    out, here = [], ""
    for para in paragraphs:
        while len(para) > size * 2:
            cut = para.find("。", size, size * 2)
            if cut < 0:
                cut = para.find("、", size, size * 2)
            if cut < 0:
                cut = size * 2 - 1
            if here:
                out.append(here)
                here = ""
            out.append(para[: cut + 1])
            para = para[cut + 1 :]
        here = f"{here}\n{para}" if here else para
        if len(here) >= size:
            out.append(here)
            here = ""
    if here:
        out.append(here)
    return out


def reading(row):
    """A title's reading, in hiragana: the list writes some in katakana."""
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in unicodedata.normalize("NFKC", row["作品名読み"]))


def text_path(texts, person, name):
    return pathlib.Path(texts) / "cards" / person / "files" / name / f"{name}.txt"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--list", required=True)
    parser.add_argument("--texts", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    with open(args.list, encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    spelling = ["新字新仮名", "新字旧仮名", "旧字新仮名", "旧字旧仮名"]
    found = []
    for r in rows:
        name = r["姓"] + r["名"]
        if name not in AUTHORS or r["役割フラグ"] != "著者" or r["作品著作権フラグ"] != "なし":
            continue
        m = re.search(r"/cards/(\d+)/files/([^/]+)\.zip$", r["テキストファイルURL"])
        if not m or not text_path(args.texts, m.group(1), m.group(2)).exists():
            continue
        title = r["作品名"] + (f" {r['副題']}" if r["副題"] else "")
        # The year and the first month, however the months are written (1、2月, 1月、2月, 1～3).
        first = re.search(r"(\d{4})（[^）]*）年(\d+)?", r["初出"])
        found.append((r, name, title, m, (name, reading(r), first.groups()) if first else None))
    # The works with a 初出 by their titles, for those without one.
    titled, read = {}, {}
    for r, name, title, _, same in found:
        if same is not None:
            titled.setdefault((name, title), set()).add(same)
            read.setdefault((name, reading(r)), set()).add(same)
    works, seen = {}, {}
    for r, name, title, m, same in found:
        if same is None:
            known = titled.get((name, title)) or read.get((name, reading(r)), set())
            same = next(iter(known)) if len(known) == 1 else (name, title)
        rank = (spelling.index(r["文字遣い種別"]) if r["文字遣い種別"] in spelling else len(spelling), int(r["作品ID"]))
        if same in seen and seen[same][0] <= rank:
            continue
        if same in seen:
            del works[seen[same][1]]
        seen[same] = (rank, r["作品ID"])
        works[r["作品ID"]] = (name, title, m.group(1), m.group(2))
    # By author in AUTHORS' order, then by 作品ID, so the build is the same every time.
    order = sorted(works, key=lambda w: (AUTHORS.index(works[w][0]), w))
    count = chars = 0
    with open(args.out, "w", encoding="utf-8") as out:
        for w in order:
            author, title, person, name = works[w]
            body = clean(text_path(args.texts, person, name).read_bytes().decode("cp932", errors="replace"))
            for n, p in enumerate(passages(body), 1):
                payload = {"w": int(w), "c": person, "t": title, "a": author, "n": n, "p": p}
                out.write(p.replace("\n", " ").replace("\t", " ") + "\t" + json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
                count += 1
                chars += len(p)
    print(f"{len(order)} works, {count} passages, {chars:,} characters", file=sys.stderr)


if __name__ == "__main__":
    main()
