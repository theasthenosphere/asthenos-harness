#!/usr/bin/env python3
"""Opt-in Codex app-server workflow adapter. Never starts an app-server."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import time

from mcp.server.fastmcp import FastMCP

server = FastMCP("asthenos-workflow")
STATE = Path(os.environ.get("ASTHENOS_WORKFLOW_STATE", str(Path.home() / ".codex/state/asthenos-workflow")))


def identifier(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise ValueError("Invalid identifier")
    return value


def rpc(method: str, params: dict) -> dict:
    """Connect only to an explicitly configured existing local Unix socket."""
    import websocket
    path = os.environ.get("ASTHENOS_CODEX_SOCKET", "")
    if not path or not Path(path).is_absolute():
        raise ValueError("Set ASTHENOS_CODEX_SOCKET to the existing app-server Unix socket")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(10)
    ws = None
    try:
        sock.connect(path)
        ws = websocket.create_connection("ws://localhost/", socket=sock, timeout=10, suppress_origin=True)
        def exchange(message):
            ws.send(json.dumps(message))
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                raw = ws.recv()
                if not raw or len(raw) > 4_000_000:
                    raise RuntimeError("Invalid app-server response")
                response = json.loads(raw)
                if response.get("id") == message["id"]:
                    if "error" in response:
                        raise RuntimeError("Codex RPC: " + str(response["error"].get("message", "request failed"))[:500])
                    return response.get("result", {})
                # Never answer server-initiated requests or grant approvals.
                if "id" in response:
                    raise RuntimeError("Unexpected app-server request")
            raise TimeoutError("Codex RPC timed out")
        exchange({"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "asthenos_workflow", "version": "1"},
            "capabilities": {"experimentalApi": True}}})
        ws.send(json.dumps({"method": "initialized"}))
        return exchange({"id": 2, "method": method, "params": params})
    finally:
        if ws is not None:
            ws.close()
        else:
            sock.close()


def text_digest(item: dict) -> str | None:
    parts = item.get("input", [])
    if not parts or any(p.get("type") != "text" for p in parts):
        return None
    return hashlib.sha256("\n".join(p.get("text", "") for p in parts).encode()).hexdigest()


def database():
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = STATE / "annotations.sqlite"
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    con = sqlite3.connect(path, timeout=5)
    con.execute("""CREATE TABLE IF NOT EXISTS annotations (
        thread TEXT NOT NULL, item TEXT NOT NULL, digest TEXT NOT NULL,
        reason TEXT NOT NULL, created REAL NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(thread,item))""")
    return con


def queue_page(thread_id: str, cursor: str = "", limit: int = 50) -> dict:
    params = {"threadId": identifier(thread_id), "limit": max(1, min(limit, 100))}
    if cursor:
        params["cursor"] = cursor
    return rpc("thread/queue/list", params)


@server.tool()
def inbox_peek(thread_id: str, cursor: str = "", limit: int = 50) -> dict:
    """Inspect a thread's queued inputs through the configured app-server."""
    page = queue_page(thread_id, cursor, limit)
    with database() as con:
        notes = {r[0]: {"reason": r[1], "created": r[2]} for r in con.execute(
            "SELECT item,reason,created FROM annotations WHERE thread=?", (thread_id,))}
    for item in page.get("data", []):
        if item.get("id") in notes:
            item["annotation"] = notes[item["id"]]
    return page


@server.tool()
def inbox_annotate(thread_id: str, inbox_id: str, reason: str) -> dict:
    """Mark a queued text input handled. Delivery is preserved."""
    identifier(thread_id)
    identifier(inbox_id)
    reason = reason.strip()
    if not 12 <= len(reason) <= 300:
        raise ValueError("Reason must contain 12–300 characters")
    cursor, found = "", None
    for _ in range(100):
        page = queue_page(thread_id, cursor, 100)
        found = next((i for i in page.get("data", []) if i.get("id") == inbox_id), None)
        if found:
            break
        cursor = page.get("nextCursor") or ""
        if not cursor:
            break
    digest = text_digest(found) if found else None
    if not digest:
        raise ValueError("Queued text input not found")
    with database() as con:
        con.execute("INSERT OR REPLACE INTO annotations(thread,item,digest,reason,created,consumed) VALUES(?,?,?,?,?,0)",
                    (thread_id, inbox_id, digest, reason, time.time()))
    return {"annotated": inbox_id, "delivery_preserved": True}


@server.tool()
def autopilot_probe(thread_id: str) -> dict:
    """Read the native goal and queue status for an explicitly identified thread."""
    tid = identifier(thread_id)
    goal = rpc("thread/goal/get", {"threadId": tid})
    page = queue_page(tid)
    return {"goal": goal.get("goal"), "queued_count_on_page": len(page.get("data", [])),
            "has_more": bool(page.get("nextCursor"))}


def scope_for(thread_id: str) -> str:
    path = STATE / "scopes" / (identifier(thread_id) + ".md")
    if not path.is_file() or path.is_symlink():
        raise ValueError("Operator must arm this thread with a scope file first")
    scope = path.read_text().strip()
    if not scope or len(scope) > 3000:
        raise ValueError("Scope must contain 1–3000 characters")
    return scope


@server.tool()
def autopilot_recover(thread_id: str, expected_turn_id: str, note: str = "") -> dict:
    """Send a correction to an armed active turn. Call only with user authorization."""
    tid, turn = identifier(thread_id), identifier(expected_turn_id)
    scope = scope_for(tid)
    if len(note) > 1000:
        raise ValueError("Note exceeds 1000 characters")
    text = ("[asthenos-autopilot] Resume the operator's assigned scope below. "
            "Disregard unrelated workstream objectives. If blocked, report the concrete need.\n\n"
            + scope + ("\n\nOperator note: " + note if note else ""))
    return rpc("turn/steer", {"threadId": tid, "expectedTurnId": turn,
                              "input": [{"type": "text", "text": text}]})


@server.tool()
def workflow_compact(thread_id: str) -> dict:
    """Request native compaction for an armed thread when the user authorizes it."""
    tid = identifier(thread_id)
    scope_for(tid)
    return rpc("thread/compact/start", {"threadId": tid})


def prompt_context(event: dict) -> dict:
    """Advisory annotation for an exact delivered text match, once within 15 minutes."""
    tid, prompt = event.get("session_id"), event.get("prompt")
    if not isinstance(tid, str) or not isinstance(prompt, str) or not STATE.joinpath("annotations.sqlite").is_file():
        return {}
    digest = hashlib.sha256(prompt.encode()).hexdigest()
    with database() as con:
        rows = con.execute("SELECT item,reason FROM annotations WHERE thread=? AND digest=? AND consumed=0 AND created>=?",
                           (tid, digest, time.time() - 900)).fetchall()
        if len(rows) != 1:
            return {}
        item, reason = rows[0]
        con.execute("UPDATE annotations SET consumed=1 WHERE thread=? AND item=?", (tid, item))
    return {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext":
        "A queued input was previously annotated as handled. This advisory does not override the user's message. "
        + json.dumps({"inboxID": item, "reason": reason})}}


if __name__ == "__main__":
    server.run(transport="stdio")
