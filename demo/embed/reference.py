# The reference mokuji/embed is held to: Hugging Face tokenizers' IDs for
# each line, and the mean of the model's rows for them, as
# sentence-transformers' StaticEmbedding (an EmbeddingBag, mode mean)
# computes it, in float32. No PyTorch: the mean is the whole model.
#
#   python3 -I reference.py <model dir> lines.txt reference.jsonl
#
# Needs tokenizers, safetensors and numpy.
import json
import sys

import numpy as np
from safetensors.numpy import load_file
from tokenizers import Tokenizer

model_dir, lines_path, out_path = sys.argv[1:4]
tok = Tokenizer.from_file(f"{model_dir}/tokenizer.json")
weights = next(iter(load_file(f"{model_dir}/model.safetensors").values()))
with open(lines_path, encoding="utf-8") as f:
    lines = [line.rstrip("\n") for line in f]
# Control characters, which a file of lines holds awkwardly.
lines.append("制御\x07文字\x1fと\x7fDEL")
with open(out_path, "w", encoding="utf-8") as out:
    for text in lines:
        enc = tok.encode(text, add_special_tokens=False)
        ids = enc.ids
        vec = weights[ids].mean(axis=0, dtype=np.float32) if ids else np.zeros(weights.shape[1], np.float32)
        out.write(json.dumps({"text": text, "ids": ids, "tokens": enc.tokens, "vector": vec.tolist()}, ensure_ascii=False) + "\n")
print(len(lines), "lines")
