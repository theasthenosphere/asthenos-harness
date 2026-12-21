#!/usr/bin/env python3
"""pre_invocation_recall.py — per-turn STAM/TIDE memory recall hook for Antigravity.

Reads Antigravity PreInvocation JSON on stdin, queries the STAM/TIDE memory store
with the last user input, and injects up to three hits as a system message.
Fail-open: any error prints {"injectSteps": []}.
"""
from __future__ import annotations

import io
import json
import os
import sys
from pathlib import Path


def _memory_dir() -> Path:
    return Path(os.environ.get(
        "ASTHENOS_MEMORY_DIR",
        str(Path.home() / ".local/share/asthenos"),
    )).expanduser()


def get_recall_hits(query: str, top_k: int = 3) -> list[dict]:
    if os.environ.get("ASTHENOS_RECALL", "1") == "0" or not query.strip():
        return []
    old_stdout, old_stderr = sys.stdout, sys.stderr
    sys.stdout = io.StringIO()
    sys.stderr = io.StringIO()
    try:
        from samia.core import mcp_server as _mcps
        hits = _mcps.memory_search(
            _memory_dir(),
            query,
            top_k=top_k,
            record_coactivation=False,
            include_vector=os.environ.get("ASTHENOS_RECALL_VECTOR") == "1",
        )
        if isinstance(hits, dict):
            hits = hits.get("hits", [])
        return (hits or [])[:top_k]
    except Exception:
        return []
    finally:
        sys.stdout, sys.stderr = old_stdout, old_stderr


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            print(json.dumps({"injectSteps": []}))
            return 0
        data = json.loads(raw)
    except Exception:
        print(json.dumps({"injectSteps": []}))
        return 0

    user_input = str(data.get("lastUserInput", "") or "")
    if not user_input.strip():
        print(json.dumps({"injectSteps": []}))
        return 0

    hits = get_recall_hits(user_input, top_k=3)
    if not hits:
        print(json.dumps({"injectSteps": []}))
        return 0

    lines = ["[STAM/TIDE Memory Recall]"]
    for h in hits:
        title = str(h.get("title", ""))[:120]
        node = str(h.get("node", ""))
        score = float(h.get("score", 0.0))
        lines.append(f"- {title} [{node}] ({score:.2f})")

    payload = {
        "injectSteps": [
            {"systemMessage": {"systemMessage": "\n".join(lines)}}
        ]
    }
    print(json.dumps(payload))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
