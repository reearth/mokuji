# The splits js/test/embed.test.js expects (EXPECTED): Hugging Face
# tokenizers on the test's small vocabulary, for each prepend scheme.
#
#   python3 -I fixture.py
import json

from tokenizers import AddedToken, Tokenizer, models, normalizers, pre_tokenizers

VOCAB = [
    ("<unk>", 0.0), ("<s>", 0.0), ("</s>", 0.0), ("▁", -3.0), ("a", -1.0), ("b", -1.0),
    ("ab", -1.5), ("c", -1.0), ("bc", -2.5), ("▁a", -1.0), ("d", -1.0), ("dd", -2.0),
]


def make(prepend):
    t = Tokenizer(models.Unigram(VOCAB, unk_id=0, byte_fallback=False))
    t.normalizer = normalizers.Sequence([normalizers.Nmt(), normalizers.NFKC(), normalizers.Lowercase()])
    t.pre_tokenizer = pre_tokenizers.Metaspace(replacement="▁", prepend_scheme=prepend, split=True)
    t.add_special_tokens([
        AddedToken("<s>", lstrip=False, rstrip=True, normalized=False),
        AddedToken("</s>", lstrip=True, rstrip=False, normalized=False),
        AddedToken("<s>x", lstrip=False, rstrip=False, normalized=False),
    ])
    return t


texts = ["a　</s> b", "<s>　a", "ΑΣ ΣΑ", "😀😀a", "<s> </s>", "abc", "dd", "x", "axyb", "ＡＢ", "a <s> b </s>c", "<s>xa", "a  b", "\tab\n", "＜ｓ＞", "x＜ｕｎｋ＞y", "", " ", "<s>"]
for prepend in ["always", "first", "never"]:
    t = make(prepend)
    print(prepend, json.dumps(t.get_added_tokens_decoder() and {k: v.content for k, v in t.get_added_tokens_decoder().items()}))
    for text in texts:
        enc = t.encode(text, add_special_tokens=False)
        print(json.dumps([text, enc.tokens, enc.ids], ensure_ascii=False))
