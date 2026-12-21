#!/usr/bin/env python3
"""asthenos_recall.py — per-turn memory recall printer for the opencode harness.

Regenerated 2026-09-23 (FEAT-2026-06-25-opencode-parity restored the plugin that
once called this; the script itself was missing and is rebuilt here).

Usage:
    asthenos_recall.py "<query>" [top_k]

Prints one line per hit:
    - <title> [<node path>] (score)

Design notes:
  * Imports samia.core.mcp_server.memory_search directly — no MCP stdio roundtrip.
  * record_coactivation=False: observational recall must NOT feed Hebbian
    wiring (this runs every turn; it would flood co-activation).
  * ASTHENOS_RECALL=0 disables (used by the JS plugin kill-switch too).
  * Vector arm OFF by default (MiniLM cold-load ~4s — too slow per-turn);
    set ASTHENOS_RECALL_VECTOR=1 for full semantic recall when latency is OK.
  * All failures exit 0 silently: recall is best-effort context, never a blocker.
"""
import os
import sys
from pathlib import Path

TOOLS = Path(os.environ.get(
    "ASTHENOS_MEMORY_TOOLS",
    str(Path.home() / ".local/share/asthenos/memory/tools"),
))
MEMORY_DIR = Path(os.environ.get(
    "ASTHENOS_MEMORY_DIR",
    str(Path.home() / ".local/share/asthenos"),
))


def main() -> int:
    if os.environ.get("ASTHENOS_RECALL", "1") == "0":
        return 0
    query = sys.argv[1] if len(sys.argv) > 1 else ""
    top_k = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    if not query.strip():
        return 0
    sys.path.insert(0, str(TOOLS))
    from samia.core import mcp_server as _mcps

    hits = _mcps.memory_search(
        MEMORY_DIR,
        query,
        top_k=top_k,
        record_coactivation=False,
        include_vector=os.environ.get("ASTHENOS_RECALL_VECTOR") == "1",
    )
    if isinstance(hits, dict):  # defensive: include_inject shape
        hits = hits.get("hits", [])
    for h in (hits or [])[:top_k]:
        title = str(h.get("title", ""))[:120]
        node = str(h.get("node", ""))
        score = float(h.get("score", 0.0))
        print(f"- {title} [{node}] ({score:.2f})")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)  # fail-open: recall never blocks a turn
