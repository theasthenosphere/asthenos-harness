#!/usr/bin/env python3
"""rerank_probe.py — Local FlashRank second-stage reranker CLI for STAM/TIDE experiments.

Run with ~/.local/opt/asthenos-rerank-venv/bin/python:
  echo '[{"id": "n1", "text": "..."}]' | \
    ~/.local/opt/asthenos-rerank-venv/bin/python rerank_probe.py --query "..."
"""
from __future__ import annotations

import argparse
import json
import os
import sys

from flashrank import Ranker, RerankRequest


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Local ONNX FlashRank reranker for candidate passages.")
    ap.add_argument("--query", required=True, help="Query string to score candidates against.")
    ap.add_argument("--model", default="ms-marco-TinyBERT-L-2-v2", help="FlashRank model name.")
    ap.add_argument("--cache-dir", default=os.path.expanduser("~/.cache/flashrank"), help="Model cache dir.")
    ap.add_argument("--top", type=int, default=10, help="Top N results to emit.")
    args = ap.parse_args(argv)

    raw = sys.stdin.read().strip()
    passages = json.loads(raw) if raw else []
    if not isinstance(passages, list):
        raise SystemExit("stdin must be a JSON list of {id, text, ...}")
    if not passages:
        print("[]")
        return 0

    ranker = Ranker(model_name=args.model, cache_dir=args.cache_dir)
    results = ranker.rerank(RerankRequest(query=args.query, passages=passages))
    for r in results:
        if "score" in r:
            r["score"] = float(r["score"])
    json.dump(results[: args.top], sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
