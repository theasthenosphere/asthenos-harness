#!/usr/bin/env python3
"""asthenos_diag — shared read-only collectors for the Asthenosphere agent stack.

Every collector is FAIL-OPEN: a missing/broken source yields a diagnostic
record explaining the gap rather than raising. That matters here because the
whole point of this module is to explain silence — a collector that crashes on
a missing file would hide the very thing it is meant to surface.

Sources:
  autopilot  ~/.local/share/asthenos/autopilot/{enabled,paused,loop_state.json,
              routing_state.json,status.json,autopilot.jsonl,rounds.jsonl,...}
  watchdog   ~/.local/share/asthenos/watchdog/{state.json,watchdog.jsonl}
  swarm      ~/.local/share/asthenos/swarm/state.json
  opencode   ~/.local/share/opencode/opencode.db   (sessions, messages, tokens)
  process    pgrep for the opencode host

NO WRITES live in this module. Mutating actions belong to `ap`.
"""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import time
from pathlib import Path

HOME = Path(os.environ.get("HOME", "~")).expanduser()
ASTH = HOME / ".local/share/asthenos"
AP_DIR = ASTH / "autopilot"
WD_DIR = ASTH / "watchdog"
SWARM = ASTH / "swarm/state.json"
OC_DB = HOME / ".local/share/opencode/opencode.db"

# Mirrors cores/asthenos-autopilot.core.js
DEFAULTS = {
    "delay_s": 45, "max_continues": 25, "no_progress_repeat": 3, "max_hours": 4,
    "tick_s": 15, "model_routing": True, "task_class": "coding",
    "swarm_routing": False, "force_model": "", "session": "",
    "max_context_tokens": 0, "max_push_failures": 3, "no_toolcall_repeat": 2,
    "hold_agents": ["plan"], "done_mode": "rotate", "max_items": 10,
    "audit_every": 5, "supervision": "supervised",
}
PROFILES = {
    "supervised": {"max_continues": 0, "max_items": 0, "max_hours": 24,
                   "no_progress_repeat": 4, "no_toolcall_repeat": 3,
                   "max_push_failures": 5, "audit_every": 5, "pace_primary_rpm": 30},
    "unattended": {"max_continues": 25, "max_items": 10, "max_hours": 4,
                   "no_progress_repeat": 3, "no_toolcall_repeat": 2,
                   "max_push_failures": 3, "audit_every": 3, "pace_primary_rpm": 24},
}

ENABLED = AP_DIR / "enabled"
PAUSED = AP_DIR / "paused"
LOOP_STATE = AP_DIR / "loop_state.json"
ROUTING = AP_DIR / "routing_state.json"
AP_LOG = AP_DIR / "autopilot.jsonl"
ROUNDS = AP_DIR / "rounds.jsonl"
DONE = AP_DIR / "completed.jsonl"
STATUS = AP_DIR / "status.json"
WD_STATE = WD_DIR / "state.json"
WD_LOG = WD_DIR / "watchdog.jsonl"


def read_json(path: Path, fallback=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return fallback
    except Exception as e:  # noqa: BLE001
        return {"__error__": f"{type(e).__name__}: {e}"} if fallback is None else fallback


def tail_jsonl(path: Path, n: int, since: float | None = None) -> list[dict]:
    """Newest-last slice. `since` (epoch secs) filters on the ISO ts field."""
    out: list[dict] = []
    if not path.exists():
        return out
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            r = json.loads(line)
        except Exception:
            continue
        if since is not None:
            ts = str(r.get("ts", ""))
            try:
                import datetime as _dt
                t = _dt.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
                if t < since:
                    continue
            except Exception:
                pass
        out.append(r)
    return out[-n:]


def file_age_s(path: Path) -> float | None:
    try:
        return time.time() - path.stat().st_mtime
    except Exception:
        return None


def human_age(s: float | None) -> str:
    if s is None:
        return "never"
    if s < 90:
        return f"{s:.0f}s"
    if s < 5400:
        return f"{s/60:.0f}m"
    if s < 172800:
        return f"{s/3600:.1f}h"
    return f"{s/86400:.1f}d"


# ── autopilot ──────────────────────────────────────────────────────────────

def autopilot() -> dict:
    cfg_raw = read_json(ENABLED, {}) or {}
    cfg = cfg_raw if isinstance(cfg_raw, dict) else {}
    profile = PROFILES.get(cfg.get("supervision", "supervised"), PROFILES["supervised"])
    eff = {**DEFAULTS, **profile, **cfg}
    armed_at = file_age_s(ENABLED)
    window_h = eff.get("max_hours", 0)
    elapsed_h = (armed_at / 3600) if armed_at is not None else None
    loop = read_json(LOOP_STATE, {}) or {}
    return {
        "exists": ENABLED.exists(),
        "paused": PAUSED.exists(),
        "armed": ENABLED.exists() and not PAUSED.exists(),
        "cfg": cfg,
        "eff": eff,
        "loop": loop if isinstance(loop, dict) else {},
        "routing": read_json(ROUTING, {}) or {},
        "status": read_json(STATUS, None),
        "window_h": window_h,
        "elapsed_h": elapsed_h,
        "window_left_h": (window_h - elapsed_h) if (window_h and elapsed_h is not None) else None,
        "log_age_s": file_age_s(AP_LOG),
        "rounds_age_s": file_age_s(ROUNDS),
        "log_tail": tail_jsonl(AP_LOG, 12),
        "rounds_tail": tail_jsonl(ROUNDS, 8),
        "done_tail": tail_jsonl(DONE, 6),
    }


def target_sessions(cfg: dict, loop: dict) -> list[str]:
    raw = cfg.get("session", "")
    if isinstance(raw, str) and raw.strip():
        raw = [s.strip() for s in raw.split(",") if s.strip()]
    if not raw:
        return sorted(loop)
    out = []
    for pat in raw:
        hits = [s for s in loop if s.startswith(pat)]
        out.extend(hits or ([pat] if pat in loop else []))
    seen, uniq = set(), []
    for s in out:
        if s not in seen:
            seen.add(s)
            uniq.append(s)
    return uniq


# ── opencode ───────────────────────────────────────────────────────────────

def _db():
    if not OC_DB.exists():
        return None
    return sqlite3.connect(f"file:{OC_DB}?mode=ro", uri=True)


def stream_delta(path: Path, consumed: int, keep: int = 400) -> tuple[list[dict], int, bool]:
    """New rows since `consumed` (an absolute line count), plus the new count.

    Returns (rows, new_consumed, rotated). `rotated` is True when the file
    shrank (truncate/rotate), in which case the caller should redraw from
    scratch rather than append. Uses an absolute cursor, not a sliding window,
    so a live tail appends only genuinely-new lines instead of re-rendering the
    tail every poll.
    """
    if not path.exists():
        return [], consumed, False
    rows = []
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except Exception:
            continue
    total = len(rows)
    if total < consumed:
        return rows[-keep:], total, True
    return rows[consumed:][-keep:], total, False


def last_model(sid: str) -> str | None:
    """Model of the newest assistant turn. The session row's `model` column is a
    JSON blob, so read the actual message instead."""
    msgs = session_messages(sid, 1)
    return msgs[0]["model"] if msgs else None


def sessions(limit: int = 12) -> list[dict]:
    con = _db()
    if not con:
        return []
    try:
        cur = con.cursor()
        cur.execute("SELECT id,title,agent,time_created,time_updated,time_archived "
                    "FROM session ORDER BY time_updated DESC LIMIT ?", (limit,))
        rows = cur.fetchall()
        return [{
            "id": r[0], "title": r[1] or "(untitled)", "agent": r[2],
            "model": last_model(r[0]),
            "created": r[3], "updated": r[4], "archived": r[5],
            "age_s": (time.time() * 1000 - r[4]) / 1000 if r[4] else None,
        } for r in rows]
    except Exception:
        return []
    finally:
        con.close()


def session_messages(sid: str, limit: int = 20) -> list[dict]:
    con = _db()
    if not con:
        return []
    try:
        cur = con.cursor()
        cur.execute("SELECT time_created,data FROM message WHERE session_id=? "
                    "ORDER BY time_created DESC LIMIT ?", (sid, limit))
        out = []
        for tc, data in cur.fetchall():
            try:
                d = json.loads(data)
            except Exception:
                continue
            tok = d.get("tokens") or {}
            out.append({
                "ts": tc, "role": d.get("role"), "agent": d.get("agent"),
                "model": d.get("modelID"), "provider": d.get("providerID"),
                "in": tok.get("input", 0), "out": tok.get("output", 0),
                "cache_read": (tok.get("cache") or {}).get("read", 0),
                "error": d.get("error"),
            })
        return out
    except Exception:
        return []
    finally:
        con.close()


def session_health(sid: str) -> dict:
    """Staleness + degenerate-turn detection for one session.

    The degenerate case is the important one: an assistant turn with zero
    output tokens is a silent non-completion, and a run of them means the model
    endpoint is answering but not speaking.
    """
    msgs = session_messages(sid, 25)
    if not msgs:
        return {"sid": sid, "found": False, "note": "no messages (or db unavailable)"}
    last = msgs[0]
    stale_s = (time.time() * 1000 - last["ts"]) / 1000
    tail_empty = 0
    for m in msgs:
        if m["role"] == "assistant" and (m["out"] or 0) == 0:
            tail_empty += 1
        else:
            break
    total_out = sum(m["out"] or 0 for m in msgs)
    return {
        "sid": sid, "found": True, "msgs": len(msgs),
        "last_ts": last["ts"], "stale_s": stale_s, "stale": human_age(stale_s),
        "last_model": last["model"], "last_agent": last["agent"],
        "last_in": last["in"], "last_out": last["out"],
        "trailing_empty_assistant": tail_empty,
        "total_out": total_out,
        "degenerate": tail_empty >= 2,
    }


def opencode_host() -> dict:
    procs = []
    for name, pat in (("desktop", "ai.opencode.desktop"), ("cli", "opencode run")):
        try:
            r = subprocess.run(["pgrep", "-f", pat], capture_output=True, text=True, timeout=5)
            pids = [p for p in r.stdout.split() if p]
            if pids:
                procs.append({"kind": name, "pids": pids})
        except Exception:
            pass
    return {"alive": bool(procs), "procs": procs, "pid_count": sum(len(p["pids"]) for p in procs)}


# ── watchdog / swarm ───────────────────────────────────────────────────────

def watchdog() -> dict:
    st = read_json(WD_STATE, {}) or {}
    if not isinstance(st, dict):
        st = {}
    rows = tail_jsonl(WD_LOG, 10)
    scrub_events = [r for r in tail_jsonl(WD_LOG, 400) if "scrub" in str(r.get("action", "")).lower()]
    return {
        "state": st,
        "sessions": len(st),
        "any_down": [k for k, v in st.items() if isinstance(v, dict) and v.get("stoodDown")],
        "degen_open": [k for k, v in st.items() if isinstance(v, dict) and (v.get("runs") or 0) > 0],
        "log_age_s": file_age_s(WD_LOG),
        "log_age": human_age(file_age_s(WD_LOG)),
        "tail": rows,
        "scrub_count_recent": len(scrub_events),
    }


def swarm() -> dict:
    st = read_json(SWARM, {}) or {}
    return {"present": SWARM.exists(), "state": st, "age_s": file_age_s(SWARM)}


# ── doctor ─────────────────────────────────────────────────────────────────

def doctor(target: str | None = None) -> list[dict]:
    """Ranked findings. Each is a dict: level, code, what, why, fix."""
    f: list[dict] = []

    def add(level, code, what, why, fix):
        f.append({"level": level, "code": code, "what": what, "why": why, "fix": fix})

    ap = autopilot()
    host = opencode_host()
    wd = watchdog()
    cfg = ap["cfg"]
    loop = ap["loop"]
    targets = target_sessions(cfg, loop) or ([target] if target else [])
    titles = {s["id"]: s for s in sessions(40)}
    live_sids = {s["id"] for s in sessions(40) if (s["age_s"] or 1e9) < 3600}

    # --- the finding that matters: a targeted session that has gone silent ---
    for sid in targets:
        h = session_health(sid)
        if not h.get("found"):
            add("warn", "session-no-messages",
                f"targeted session {sid} has no messages in the db",
                "autopilot will push into a session that cannot respond",
                f"check the session exists: ap status; or retarget with ap set session=<newid>")
            continue
        if sid not in live_sids:
            add("warn", "target-stale",
                f"targeted session {sid} ({titles.get(sid, {}).get('title', '?')}) "
                f"last touched {h['stale']} ago",
                "enabled.session points at a session that is not the active one",
                "repoint: ap set session=<current-id>  (ap status shows the target)")
        if h["trailing_empty_assistant"] >= 2:
            add("error", "degenerate-empty-turns",
                f"{sid}: last {h['trailing_empty_assistant']} assistant turns returned "
                f"0 output tokens (model={h['last_model']})",
                "the endpoint answers but does not speak; autopilot sees no final "
                "message so no round is logged and no breaker trips",
                "probe the model directly (opencode run -m <model> 'Reply with only: pong'); "
                "if it fails, the model build is degraded — routing_state may still exclude it")
        elif h["stale_s"] and h["stale_s"] > 5400 and not h["degenerate"]:
            add("warn", "session-idle",
                f"{sid}: no new message for {h['stale']}",
                "loop has nothing to respond to",
                "harmless if the operator is driving manually; a problem only if you "
                "expected autopilot pushes")

    # --- autopilot gates ---
    if ap["exists"] and ap["paused"]:
        add("info", "paused", "autopilot is PAUSED (paused flag present)",
            "config and window preserved; loop skips targeting", "ap resume")
    if ap["window_left_h"] is not None and ap["window_left_h"] <= 0:
        add("error", "window-expired",
            f"armed window EXPIRED ({ap['elapsed_h']:.1f}h > {ap['window_h']}h)",
            "the core stands down on the time-box, which latches in memory",
            "ap reset-timer  (then type `resume` in-session — the latch is in RAM, "
            "so a file edit alone will not clear it)")
    if ap["log_age_s"] and ap["log_age_s"] > 7200 and ap["exists"]:
        add("warn", "log-stale",
            f"autopilot.jsonl has not been written in {human_age(ap['log_age_s'])}",
            "no decisions are being taken; either disarmed, stood down, or the core "
            "is not attached to the process holding the session",
            "ap status -> check STOOD DOWN; if armed+in-window but silent, the plugin "
            "core is probably not loaded in the live opencode process (restart it)")
    if ap["rounds_age_s"] and ap["rounds_age_s"] > 7200 and ap["armed"]:
        add("warn", "rounds-stale",
            f"no push round in {human_age(ap['rounds_age_s'])} while armed",
            "the loop is not driving its target",
            "cross-check the target's session health above; a silent target produces "
            "no rounds by construction")
    for sid in targets:
        st = loop.get(sid)
        if st and st.get("stoodDown"):
            add("error", "stood-down",
                f"{sid} STOOD DOWN: {st.get('standDownReason', '?')}",
                "loop skips the session; loop_state.json shows the last persisted value",
                "type `resume` in that session (clears the in-memory latch) — `ap reset` "
                "cannot, because the core rewrites the file from memory")
        if st and (st.get("tokensCtx") or 0) > 900000:
            add("warn", "ctx-high", f"{sid} context at {st['tokensCtx']} tokens",
                "near the 1,048,576 kimi-k3 window; compaction will start soon",
                "let it wrap up, or /compact the session")

    # --- host / model layer ---
    if not host["alive"]:
        add("error", "no-opencode-host", "no opencode process is running",
            "nothing can be driven and no plugin core is loaded",
            "start opencode (the CLI cannot reach the in-memory core at all)")
    if not STATUS.exists():
        add("info", "no-status-json",
            "status.json absent",
            "the core writes it on every decision; absence means it has never run "
            "in the current process (or is not attached)",
            "harmless on a fresh restart; persistent absence = core not loaded")

    # --- watchdog ---
    if wd["any_down"]:
        add("warn", "watchdog-down",
            f"watchdog parked {len(wd['any_down'])} session(s)",
            "poison-loop breaker tripped; outbound scrubber may be masking output",
            f"sessions: {', '.join(s[:18] for s in wd['any_down'])}")
    if wd["scrub_count_recent"]:
        add("info", "watchdog-scrubs",
            f"{wd['scrub_count_recent']} scrub event(s) in the last 400 log entries",
            "degenerate bang-runs were redacted from outbound context",
            "cosmetic; indicates upstream degeneration that the scrubber is containing")

    if not f:
        add("ok", "clean", "no findings", "autopilot, watchdog, and sessions look healthy", "")
    order = {"error": 0, "warn": 1, "info": 2, "ok": 3}
    f.sort(key=lambda x: order.get(x["level"], 9))
    return f


def snapshot() -> dict:
    """One-shot bundle for the GUI."""
    return {
        "ts": time.time(),
        "autopilot": autopilot(),
        "watchdog": watchdog(),
        "swarm": swarm(),
        "host": opencode_host(),
        "sessions": sessions(14),
    }
