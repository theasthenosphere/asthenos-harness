#!/usr/bin/env python3
"""Local, operator-enabled transcript inbox for prompt and final text only."""
from __future__ import annotations
from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3

from mcp.server.fastmcp import FastMCP

server = FastMCP("codex-user-inbox")
STATE = Path(os.environ.get("ASTHENOS_INBOX_STATE", str(Path.home() / ".local/share/asthenos/codex-inbox")))


def database():
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = STATE / "inbox.sqlite"
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    con = sqlite3.connect(path, timeout=5)
    con.execute("""CREATE TABLE IF NOT EXISTS turns (
        session TEXT, turn TEXT, stamp TEXT NOT NULL, prompt TEXT, final TEXT,
        PRIMARY KEY(session,turn))""")
    return con


def record(event: dict, final: bool = False):
    session, turn = event.get("session_id"), event.get("turn_id")
    value = event.get("last_assistant_message" if final else "prompt")
    if not all(isinstance(v, str) and v for v in (session, turn, value)):
        return
    stamp = datetime.now(timezone.utc).isoformat()
    with database() as con:
        if final:
            con.execute("""INSERT INTO turns(session,turn,stamp,final) VALUES(?,?,?,?)
                ON CONFLICT(session,turn) DO UPDATE SET final=excluded.final""", (session, turn, stamp, value[:100000]))
        else:
            con.execute("""INSERT INTO turns(session,turn,stamp,prompt) VALUES(?,?,?,?)
                ON CONFLICT(session,turn) DO UPDATE SET prompt=excluded.prompt""", (session, turn, stamp, value[:100000]))


@server.tool()
def user_inbox_read(limit: int = 20, session_id: str = "") -> dict:
    """Read locally recorded prompt and final text. Each field is capped at 100,000 characters."""
    if not (STATE / "inbox.sqlite").is_file():
        return {"turns": []}
    with database() as con:
        con.row_factory = sqlite3.Row
        rows = con.execute("""SELECT * FROM turns WHERE (?='' OR session=?)
            ORDER BY stamp DESC LIMIT ?""", (session_id, session_id, max(1, min(limit, 100)))).fetchall()
    return {"turns": [dict(r) for r in rows]}


if __name__ == "__main__":
    server.run(transport="stdio")
