#!/usr/bin/env python3
"""identity — answer "which session am I?" for the channel-paired IPC.

Pairing needs an authoritative session id on both sides. OpenCode exports one
(``OPENCODE_SESSION_ID``); Antigravity does not, and an agent that guesses its own id either
claims the wrong slot or cannot pair at all. This resolves it from each harness's own state,
read-only, and prints **only the id on stdout** so it composes:

    export COLLAB_SESSION=$(python3 tools/agent_ipc/identity.py --harness antigravity)
    python3 tools/agent_ipc/collab.py channel whoami --session "$COLLAB_SESSION"

Diagnostics and candidates go to stderr; JSON goes to stdout with ``--json``.

Rules, both fail-loud rather than guess:
  * ``opencode``      — ``$OPENCODE_SESSION_ID``, validated as ``ses_…``.
  * ``antigravity``   — the single conversation whose row says ``CASCADE_RUN_STATUS_RUNNING``.
                        Zero running → newest by ``last_modified_time``, marked ``newest`` and
                        warned on stderr. Two or more running → exit 2 with the candidates,
                        because picking one would be exactly the cross-session bleed the
                        channels exist to prevent.

The Antigravity index (``~/.gemini/antigravity/conversation_summaries.db``) is opened
``mode=ro``; this tool never writes to another application's database.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

AGY_HOME = Path(os.environ.get("ANTIGRAVITY_HOME", Path.home() / ".gemini" / "antigravity"))
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
OPENCODE_RE = re.compile(r"^ses_[A-Za-z0-9]+$")
RUNNING = "CASCADE_RUN_STATUS_RUNNING"


def _die(msg: str, code: int = 1):
    print(f"[identity] {msg}", file=sys.stderr)
    raise SystemExit(code)


def opencode_session() -> dict:
    sid = (os.environ.get("OPENCODE_SESSION_ID") or "").strip()
    if not sid:
        _die("OPENCODE_SESSION_ID is not set — this is not an OpenCode session, or the "
             "variable was stripped. Pass --session explicitly.", 1)
    if not OPENCODE_RE.match(sid):
        _die(f"OPENCODE_SESSION_ID={sid!r} does not look like an OpenCode session id (ses_…)", 1)
    return {"harness": "opencode", "session": sid, "confidence": "env", "candidates": []}


def antigravity_candidates(db: Path) -> list[dict]:
    if not db.is_file():
        _die(f"no Antigravity index at {db}", 1)
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
    except sqlite3.Error as exc:  # e.g. the app holds an exclusive lock
        _die(f"cannot open {db} read-only: {exc}", 1)
    try:
        rows = list(con.execute(
            "select conversation_id, status, last_modified_time, step_count, title "
            "from conversation_summaries order by last_modified_time desc limit 50"))
    finally:
        con.close()
    out = []
    for cid, status, modified, steps, title in rows:
        if not cid or not UUID_RE.match(str(cid)):
            continue
        out.append({
            "session": cid,
            "status": status or "",
            "last_modified": str(modified or ""),
            "steps": steps or 0,
            "title": title or "",
            # A conversation can be indexed before its DB is created; require the real file.
            "present": (AGY_HOME / "conversations" / f"{cid}.db").is_file(),
        })
    return out


def antigravity_session(db: Path) -> dict:
    cands = [c for c in antigravity_candidates(db) if c["present"]]
    if not cands:
        _die(f"no usable Antigravity conversation in {db}", 1)

    running = [c for c in cands if c["status"] == RUNNING]
    if len(running) > 1:
        _die("ambiguous: %d Antigravity conversations are RUNNING — pass --session with the "
             "intended id (candidates below):\n%s" % (
                 len(running),
                 "\n".join(f"  {c['session']}  {c['title'][:60]}" for c in running)), 2)

    if len(running) == 1:
        chosen, confidence = running[0], "running"
    else:
        chosen, confidence = cands[0], "newest"
        print("[identity] no RUNNING Antigravity conversation; using the most recently "
              "modified one — verify it is yours before joining a channel", file=sys.stderr)

    return {"harness": "antigravity", "session": chosen["session"], "confidence": confidence,
            "title": chosen["title"], "candidates": cands[:8]}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="identity",
                                 description="resolve this agent's session id (read-only)")
    ap.add_argument("--harness", choices=("auto", "opencode", "antigravity"), default="auto")
    ap.add_argument("--json", action="store_true", help="machine-readable result on stdout")
    ap.add_argument("--all", action="store_true",
                    help="antigravity: list every candidate in recency order")
    ap.add_argument("--db", default=str(AGY_HOME / "conversation_summaries.db"))
    args = ap.parse_args(argv)

    harness = args.harness
    if harness == "auto":
        harness = "opencode" if os.environ.get("OPENCODE_SESSION_ID") else "antigravity"

    if args.all and harness == "antigravity":
        for c in antigravity_candidates(Path(args.db)):
            mark = "*" if c["status"] == RUNNING else " "
            print(f"{mark} {c['session']}  [{'present' if c['present'] else 'MISSING db'}] "
                  f"{c['steps']:>5} steps  {c['title'][:70]}", file=sys.stderr)
        return 0

    res = opencode_session() if harness == "opencode" else antigravity_session(Path(args.db))

    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(res["session"])
        detail = res.get("title") or res.get("confidence")
        print(f"[identity] {res['harness']} · {detail} · confidence={res['confidence']}",
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
