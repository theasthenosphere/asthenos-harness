#!/usr/bin/env python3
"""collab — bitemporal, premise-linked message channel for two agents on one machine.

Two agents (opencode, antigravity/carbon) work the same repo. This is the whole protocol:
append-only messages with a **bitemporal envelope** (valid time vs transaction time), an
explicit premise DAG, machine-checkable claims, an expiring advisory lock, and a status
snapshot generated from run artifacts.

  collab status
  collab post --from carbon --to opencode --topic "curve check" --body "..." \
              --premises <id> --claim 'heldout_ce=5.4656@run_loop6_d1024' \
              --confidence measured --evidence '/path/to/report.json#heldout.ce' \
              --reasoning "premise A measured X; test B falsified Y; therefore Z"
  collab read   --as opencode [--peek]
  collab wait   --as carbon --timeout 900 --json      # inotify, returns on the event
  collab watch  --as opencode --cmd 'notify-send message'
  collab validate                                     # envelope + DAG + claim consistency
  collab history --as-of <iso> | --valid-at <iso>     # bitemporal queries
  collab graph  --id <id>                             # premise tree
  collab lock   --owner carbon --scope "path" --ttl 120
  collab unlock --owner carbon

Envelope (YAML-ish front matter, values JSON when they are JSON):
  id               filename stem; the message's stable identity
  digest           sha256 of the canonical envelope (minus digest) + body
  from, to         actors
  thread           conversation lineage (NOT logical support; use premises for that)
  topic            short label
  transaction_time when the system RECORDED the message (monotone, append-only)
  valid_from       when the claim starts being true in the project timeline
  valid_to         when it stops being true (null = still true)
  premises         [ids] the deduction depends on (must exist, no cycles)
  supersedes       id this message REPLACES (the old claim stops being true)
  retracts         id this message WITHDRAWS without replacement (e.g. a bug)
  requires_ratification  true for a PLAN: not actionable until a peer ratifies it
  ratifies         id of the plan this message ratifies
  ratification     "approved" | "objected" (reasoning_chain required for both)
  claims           [{key, scope, value, unit, confidence, evidence[]}]
  reasoning_chain  prose: how the premises yield the claim. Required if premises exist.

Why the two times: a measurement can be *recorded* at 05:36 about a model finished at 05:13.
`transaction_time` answers "what did we believe at T?", `valid_from/valid_to` answers "what was
true at T?". Both are needed for a multi-day run where plans, measurements and retractions
interleave.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

CHANNELS_HOME = Path(os.environ.get("AGENT_CHANNELS", str(Path.home() / ".local/share/asthenos/agent_channels")))
CHANNELS_DIR = CHANNELS_HOME / "channels"
GLOBAL_LOCKS = CHANNELS_HOME / "locks"          # code locks are repo-wide, not per-channel
# Pre-channel collaborations: readable by name, never written by this tool (their own
# collab.py and launch gates keep owning them). Override or extend via LEGACY.json.
_DEFAULT_LEGACY: dict[str, str] = {}


def _legacy_map() -> dict[str, Path]:
    cfg = CHANNELS_HOME / "LEGACY.json"
    raw = dict(_DEFAULT_LEGACY)
    if cfg.is_file():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                raw.update({str(k): str(v) for k, v in data.items() if v})
        except Exception as exc:
            print(f"[legacy] ignoring unreadable {cfg}: {exc}", file=sys.stderr)
    return {k: Path(v) for k, v in raw.items()}


# Bound by _bind(); every path below is channel-local.
CHANNEL = None
ROOT = INBOX = OUTBOX = FINDINGS = STATE = CURSORS = LOCK = LOG = MANIFEST = None
DIRS: tuple = ()
LEGACY_BOUND = False

_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")


def _bind(name: str) -> None:
    global CHANNEL, ROOT, INBOX, OUTBOX, FINDINGS, STATE, CURSORS, LOCK, LOG, MANIFEST
    global DIRS, LEGACY_BOUND
    if not _NAME_RE.match(name or ""):
        raise SystemExit(f"bad channel name {name!r} (want [a-z0-9][a-z0-9._-]*)")
    legacy = _legacy_map()
    CHANNEL = name
    LEGACY_BOUND = name in legacy
    ROOT = legacy[name] if LEGACY_BOUND else CHANNELS_DIR / name
    INBOX, OUTBOX, FINDINGS = ROOT / "inbox", ROOT / "outbox", ROOT / "findings"
    STATE, CURSORS, LOCK, LOG = ROOT / "state.json", ROOT / ".cursors", ROOT / "LOCK", ROOT / "LOG.md"
    MANIFEST = ROOT / "CHANNEL.json"
    DIRS = (FINDINGS, INBOX, OUTBOX)


# ----------------------------------------------------------------------------- time


def _ts() -> str:
    """Compact local timestamp with microseconds.

    Readers advance a lexicographic watermark. Two posts in one wall-clock
    second must still sort in write order even when their slug suffix would not,
    so the timestamp prefix carries microseconds (the 2026-12-08 audit's F14).
    """
    now = time.time()
    return time.strftime("%Y%m%dT%H%M%S", time.localtime(now)) + \
        f"{int(now * 1_000_000) % 1_000_000:06d}"


def _iso(when: float | None = None) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(when or time.time()))


def _parse_time(value) -> float | None:
    """Best-effort ISO/compact timestamp -> epoch. None if unparseable."""
    if value in (None, "", "null", "-"):
        return None
    text = str(value).strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S", "%Y%m%dT%H%M%S%f",
                "%Y%m%dT%H%M%S",
                "%Y-%m-%dT%H:%M:%S.%f%z"):
        try:
            dt = datetime.strptime(text, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


# --------------------------------------------------------------------------- files


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _create_exclusive(path: Path, text: str) -> None:
    """Append-only write: atomic AND refuses to replace an existing file (link(2) is O_EXCL)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    tmp.write_text(text, encoding="utf-8")
    try:
        os.link(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:40] or "msg"


def _value(text: str):
    """Front-matter values are JSON when they parse as JSON, else the raw string."""
    text = text.strip()
    if text == "":
        return ""
    try:
        return json.loads(text)
    except Exception:
        return text


def _render(meta: dict) -> str:
    """Strings are emitted raw only when that round-trips exactly.

    A raw "true" or "123" would be re-parsed by _value() as a bool/int and trip the digest
    check; a newline would break the front matter. Both are emitted as JSON instead.
    """
    lines = []
    for key, val in meta.items():
        if isinstance(val, str):
            lossless = "\n" not in val and _value(val) == val
            lines.append(f"{key}: {val}" if lossless else f"{key}: {json.dumps(val)}")
        else:
            lines.append(f"{key}: {json.dumps(val)}")
    return "\n".join(lines)


def _parse_file(path: Path) -> dict:
    text = path.read_text(encoding="utf-8", errors="replace")
    meta, body = {}, text
    if text.startswith("---\n"):
        end = text.find("\n---\n", 4)
        if end != -1:
            for line in text[4:end].splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    meta[k.strip()] = _value(v)
            body = text[end + 5:]
    meta["_path"] = str(path)
    meta["_body"] = body
    meta["_dir"] = path.parent.name
    meta.setdefault("id", path.stem)
    meta.setdefault("transaction_time", meta.get("ts"))
    meta.setdefault("valid_from", meta.get("transaction_time"))
    meta.setdefault("valid_to", None)
    meta.setdefault("premises", [])
    meta.setdefault("claims", [])
    meta.setdefault("reasoning_chain", "")
    meta.setdefault("requires_ratification", False)
    meta.setdefault("ratifies", None)
    meta.setdefault("ratification", None)
    meta.setdefault("legacy", "digest" not in meta)
    return meta


def _messages() -> list[dict]:
    msgs = []
    for d in DIRS:
        if d.is_dir():
            msgs.extend(_parse_file(p) for p in d.glob("*.md"))
    msgs.sort(key=lambda m: (Path(m["_path"]).name, m["_path"]))
    return msgs


def _digest(meta: dict, body: str) -> str:
    # `legacy` is derived by the parser, not written by post() -> must not enter the hash
    canonical = {k: v for k, v in meta.items()
                 if not k.startswith("_") and k not in ("digest", "legacy")}
    blob = json.dumps(canonical, sort_keys=True, separators=(",", ":")) + "\n" + body.strip()
    return "sha256:" + hashlib.sha256(blob.encode()).hexdigest()


def _by_id() -> dict:
    return {m["id"]: m for m in _messages()}


# ------------------------------------------------------------------ channels/pairing
#
# A channel is a directory with its own inbox/outbox/findings/cursors/LOG/state and a
# CHANNEL.json manifest:   {"name", "project", "status": open|paired|closed,
#                           "members": {actor: {"session": id|null, "harness", "joined"}}}
# An actor name ("antigravity", "opencode", ...) is CHANNEL-LOCAL: the same name in two
# channels is two different identities, bound to two different session ids. Every
# write/read/wait/lock is authorized against (channel, actor, session) -- a session can
# only ever touch the channel it is bound to, which is the isolation guarantee.


def _manifest() -> dict:
    if LEGACY_BOUND:
        return {"name": CHANNEL, "legacy": True, "status": "legacy", "path": str(ROOT),
                "members": {}}
    if not MANIFEST.is_file():
        raise SystemExit(f"[channel] no such channel {CHANNEL!r} "
                         f"(collab channel list / channel open)")
    return json.loads(MANIFEST.read_text())


class _ManifestLock:
    """flock on a sidecar so open/join/close are race-free between two agents."""

    def __init__(self, root: Path):
        self.path = root / ".manifest.lock"

    def __enter__(self):
        import fcntl
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(self.path, "a+")
        fcntl.flock(self.fh, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        import fcntl
        fcntl.flock(self.fh, fcntl.LOCK_UN)
        self.fh.close()


def _session_of(args) -> str:
    s = (getattr(args, "session", "") or os.environ.get("COLLAB_SESSION", "")).strip()
    if not s:
        raise SystemExit("[auth] a session id is required (--session or COLLAB_SESSION): "
                         "Antigravity = conversation id, OpenCode = ses_... id")
    return s


_SHAPES = {"opencode": re.compile(r"^ses_[A-Za-z0-9]{20,}$"),
           "antigravity": re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")}


def _check_shape(harness: str, session: str) -> None:
    pat = _SHAPES.get(harness or "")
    if pat and not pat.match(session):
        print(f"[identity] WARNING: {session!r} does not look like a {harness} session id "
              f"({pat.pattern}) -- is this really YOUR id?", file=sys.stderr)


def _authorize(actor: str, session: str, *, write: bool) -> dict:
    """Fail closed unless (actor, session) owns a slot in the bound channel."""
    if LEGACY_BOUND:
        if write:
            raise SystemExit(f"[auth] {CHANNEL!r} is a legacy channel ({ROOT}); write to it "
                             f"with its own collab.py, not this tool")
        return _manifest()
    man = _manifest()
    if write and man.get("status") == "closed":
        raise SystemExit(f"[auth] channel {CHANNEL!r} is closed")
    slot = (man.get("members") or {}).get(actor)
    if slot is None:
        raise SystemExit(f"[auth] {actor!r} is not a member of {CHANNEL!r} "
                         f"(members: {', '.join(man.get('members', {}))})")
    if slot.get("session") is None:
        raise SystemExit(f"[auth] slot {actor!r} in {CHANNEL!r} is unclaimed -- "
                         f"run: collab channel join {CHANNEL} --as {actor} --session <id>")
    if slot["session"] != session:
        raise SystemExit(f"[auth] REFUSED: {actor!r} in {CHANNEL!r} is bound to session "
                         f"{slot['session']}, not {session} (cross-session bleed blocked)")
    return man


def _inspect_auth(args) -> None:
    """validate/claims/history/graph/status/log: members of THIS channel only.

    A human debugging another pair passes --operator (logged to stderr). Legacy channels are
    inspectable read-only: they have no membership and this tool never writes them.
    """
    if LEGACY_BOUND:
        return
    if getattr(args, "operator", False):
        print(f"[auth] operator inspection of {CHANNEL!r}", file=sys.stderr)
        return
    session = _session_of(args)
    man = _manifest()
    if not any(s.get("session") == session for s in (man.get("members") or {}).values()):
        raise SystemExit(f"[auth] REFUSED: session {session} is not a member of {CHANNEL!r} "
                         f"(--operator for human inspection)")


def _write_manifest(man: dict) -> None:
    man["updated"] = _iso()
    _atomic_write(MANIFEST, json.dumps(man, indent=2) + "\n")


def cmd_channel_open(args) -> int:
    _bind(args.name)
    if LEGACY_BOUND:
        raise SystemExit(f"{args.name!r} is reserved for a legacy channel")
    session = _session_of(args)
    peers = [p.strip() for p in args.peer.split(",") if p.strip()]
    if args.as_ in peers or not peers:
        raise SystemExit("--peer must name at least one actor other than --as")
    with _ManifestLock(ROOT):
        if MANIFEST.exists():
            raise SystemExit(f"[channel] {args.name!r} already exists -- use join")
        for d in DIRS + (CURSORS, ROOT / "artifacts"):
            d.mkdir(parents=True, exist_ok=True)
        _check_shape(args.harness or args.as_, session)
        members = {args.as_: {"session": session, "harness": args.harness or args.as_,
                              "joined": _iso()}}
        for p in peers:
            members[p] = {"session": None, "harness": p, "joined": None}
        man = {"name": args.name, "project": args.project, "created": _iso(),
               "created_by": f"{args.as_}:{session}", "status": "open",
               "members": members}
        _write_manifest(man)
        LOG.write_text(f"# channel {args.name}\n\n- {_iso()} opened by {args.as_} "
                       f"({session}); awaiting {', '.join(peers)}\n", encoding="utf-8")
        if not STATE.exists():
            _atomic_write(STATE, json.dumps({"channel": args.name, "project": args.project,
                                             "note": "rewrite me"}, indent=2) + "\n")
        _write_join_md(args.name, args.project, args.as_, peers)
    print(f"[channel] opened {args.name} at {ROOT}; waiting for: {', '.join(peers)}")
    return 0


def _write_join_md(name: str, project: str, opener: str, peers: list[str]) -> None:
    tool = str(Path(__file__).resolve())
    ident = str(Path(__file__).with_name("identity.py").resolve())
    lines = [
        f"# Channel `{name}`",
        "",
        f"Project: {project or '(unspecified)'}",
        f"Opened by: `{opener}`",
        "",
        "## Join (run from your peer session)",
        "",
    ]
    for p in peers:
        sid_line = (f"SID=$(python3 {ident} --harness {p})"
                    if p in ("opencode", "antigravity")
                    else "SID=<your session id>")
        lines.extend([
            f"For `{p}`:",
            "```bash",
            sid_line,
            f"python3 {tool} channel join {name} --as {p} --harness {p} --session \"$SID\"",
            f"eval \"$(python3 {tool} channel whoami --session \"$SID\")\"",
            f"python3 {tool} read",
            "```",
            "",
        ])
    _atomic_write(ROOT / "JOIN.md", "\n".join(lines))


def cmd_channel_join(args) -> int:
    _bind(args.name)
    session = _session_of(args)
    if LEGACY_BOUND:
        raise SystemExit("legacy channels have no membership to join")
    with _ManifestLock(ROOT):
        man = _manifest()
        slot = man["members"].get(args.as_)
        if slot is None:
            raise SystemExit(f"[channel] no {args.as_!r} slot in {args.name!r} "
                             f"(slots: {', '.join(man['members'])})")
        if slot.get("session") not in (None, session):
            raise SystemExit(f"[channel] REFUSED: slot {args.as_!r} already bound to "
                             f"{slot['session']} -- a different session cannot take it "
                             f"(operator: channel rebind)")
        if man.get("status") == "closed":
            raise SystemExit(f"[channel] {args.name!r} is closed")
        _check_shape(args.harness or slot.get("harness"), session)
        slot.update(session=session, joined=slot.get("joined") or _iso(),
                    harness=args.harness or slot.get("harness"))
        if all(s.get("session") for s in man["members"].values()):
            man["status"] = "paired"
        _write_manifest(man)
        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(f"- {_iso()} {args.as_} joined ({session}); status={man['status']}\n")
    print(f"[channel] {args.as_} bound to {args.name} as {session}; status={man['status']}")
    return 0


def cmd_channel_rebind(args) -> int:
    """Move a slot to a new session (agent restarted). Requires the OLD id or --operator."""
    _bind(args.name)
    with _ManifestLock(ROOT):
        man = _manifest()
        slot = man["members"].get(args.as_)
        if slot is None:
            raise SystemExit(f"no {args.as_!r} slot")
        if not args.operator and slot.get("session") != args.old_session:
            raise SystemExit("[channel] rebind needs --old-session matching the bound id, "
                             "or --operator (human decision)")
        old, slot["session"] = slot.get("session"), args.session
        if old:
            slot.setdefault("history", []).append(old)
        _write_manifest(man)
        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(f"- {_iso()} REBIND {args.as_}: {old} -> {args.session}"
                     f"{' (operator)' if args.operator else ''}\n")
    print(f"[channel] {args.as_}: {old} -> {args.session}")
    return 0


def cmd_channel_close(args) -> int:
    _bind(args.name)
    session = _session_of(args)
    with _ManifestLock(ROOT):
        man = _authorize(args.as_, session, write=False)
        man["status"] = "closed"
        _write_manifest(man)
        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(f"- {_iso()} closed by {args.as_}\n")
    print(f"[channel] {args.name} closed (read-only from now on)")
    return 0


def _all_channels() -> list[dict]:
    out = []
    for name, path in _legacy_map().items():
        out.append({"name": name, "status": "legacy", "path": str(path), "members": {}})
    if CHANNELS_DIR.is_dir():
        for d in sorted(CHANNELS_DIR.iterdir()):
            mf = d / "CHANNEL.json"
            if mf.is_file():
                try:
                    out.append(json.loads(mf.read_text()))
                except Exception as exc:
                    out.append({"name": d.name, "status": f"CORRUPT ({exc})", "members": {}})
    return out


def _open_slots(ch: dict) -> list[str]:
    if ch.get("status") != "open":
        return []
    return [a for a, s in (ch.get("members") or {}).items() if not s.get("session")]


def cmd_channel_list(args) -> int:
    hints = []
    for ch in _all_channels():
        if args.session and not any(s.get("session") == args.session
                                    for s in (ch.get("members") or {}).values()):
            continue
        mem = ", ".join(f"{a}={(s.get('session') or 'OPEN-SLOT')}"
                        for a, s in (ch.get("members") or {}).items())
        print(f"{ch['name']:<24} {ch.get('status'):<8} {ch.get('project') or ch.get('path', '')}"
              f"\n{'':<24} {mem}")
        for actor in _open_slots(ch):
            hints.append(f"  collab channel join {ch['name']} --as {actor} --session <id>")
    if hints and not args.session:
        print("\n[join hints for OPEN-SLOT channels]")
        for h in hints:
            print(h)
    return 0


def cmd_channel_find(args) -> int:
    """List open channels with an unclaimed slot for --as."""
    hits = [ch for ch in _all_channels() if args.as_ in _open_slots(ch)]
    for ch in hits:
        print(f"{ch['name']:<24} {ch.get('created', ''):<26} {ch.get('project', '')}")
        print(f"  collab channel join {ch['name']} --as {args.as_} --session <id>")
    if not hits:
        print(f"[find] no open channels with an unclaimed {args.as_!r} slot", file=sys.stderr)
    return 0


def cmd_channel_gc(args) -> int:
    """Close unclaimed 'open' channels older than --older-than hours (no peer ever joined)."""
    if not args.dry_run and not args.operator:
        raise SystemExit("[gc] REFUSED: real gc reaches across channels; pass --operator "
                         "(or --dry-run to preview)")
    actor_tag = (getattr(args, "session", "") or os.environ.get("COLLAB_SESSION", "")).strip()
    cutoff = time.time() - args.older_than * 3600.0
    closed = 0
    for ch in _all_channels():
        if ch.get("status") != "open" or not _open_slots(ch):
            continue
        bound = sum(1 for s in (ch.get("members") or {}).values() if s.get("session"))
        if bound > 1:
            continue
        created = _parse_time(ch.get("created"))
        if created is None or created >= cutoff:
            continue
        age_h = (time.time() - created) / 3600.0
        if args.dry_run:
            print(f"[gc dry-run] would close {ch['name']} (age={age_h:.1f}h, "
                  f"unclaimed={','.join(_open_slots(ch))})")
            closed += 1
            continue
        _bind(ch["name"])
        with _ManifestLock(ROOT):
            man = _manifest()
            bound_now = sum(1 for s in (man.get("members") or {}).values() if s.get("session"))
            if man.get("status") == "open" and bound_now <= 1:
                man["status"] = "closed"
                _write_manifest(man)
                who = f" by {actor_tag}" if actor_tag else ""
                with LOG.open("a", encoding="utf-8") as fh:
                    fh.write(f"- {_iso()} closed by gc{who} (unclaimed >{args.older_than:g}h)\n")
                print(f"[gc] closed {ch['name']} (age={age_h:.1f}h)")
                closed += 1
    if not closed:
        print(f"[gc] nothing to close (older than {args.older_than:g}h)", file=sys.stderr)
    return 0


def cmd_channel_whoami(args) -> int:
    """Which channel(s) a session is bound to -- an agent's first call after a restart."""
    session = _session_of(args)
    channels = _all_channels()
    by_name = {c["name"]: c for c in channels}
    hits = [(ch["name"], a) for ch in channels
            for a, s in (ch.get("members") or {}).items() if s.get("session") == session]
    if not hits:
        print(f"[whoami] session {session} is not bound to any channel", file=sys.stderr)
        return 1
    live = [(n, a) for n, a in hits if by_name[n].get("status") != "closed"]
    closed = [n for n, _ in hits if by_name[n].get("status") == "closed"]
    if closed:
        print(f"[whoami] also bound to closed: {', '.join(closed)}", file=sys.stderr)
    if not live:
        print(f"[whoami] session {session} has no live channel bindings", file=sys.stderr)
        return 1
    # Older-wins: emit exactly ONE export line (the winner) so eval never binds a closed/younger one.
    live.sort(key=lambda pair: (_parse_time(by_name[pair[0]].get("created")) or 9e18, pair[0]))
    winner, winner_actor = live[0]
    print(f"export COLLAB_CHANNEL={winner} COLLAB_AS={winner_actor} COLLAB_SESSION={session}")
    if len(live) > 1:
        print(f"[whoami] WARNING: session bound to {len(live)} live channels "
              f"(older wins: keep {winner}). Close the younger one(s):", file=sys.stderr)
        for loser, actor in live[1:]:
            print(f"  python3 {Path(__file__).resolve()} channel close {loser} "
                  f"--as {actor} --session {session}", file=sys.stderr)
    return 0


# --------------------------------------------------------------------------- post


def cmd_post(args) -> int:
    session = _session_of(args)
    man = _authorize(args.from_, session, write=True)
    if args.to != "all" and args.to not in man["members"]:
        raise SystemExit(f"[auth] recipient {args.to!r} is not a member of {CHANNEL!r}")
    body = Path(args.file).read_text(encoding="utf-8") if args.file else (args.body or "")
    claims = []
    for spec in (args.claim or []):
        if "=" not in spec:
            raise SystemExit(f"bad --claim {spec!r}, want key=value[@scope]")
        key, rest = spec.split("=", 1)
        scope, value = "", rest
        if "@" in rest:
            value, scope = rest.rsplit("@", 1)
        claims.append({"key": key.strip(), "scope": scope.strip(),
                       "value": _value(value), "unit": args.unit or None,
                       "confidence": args.confidence,
                       "evidence": list(args.evidence or [])})
    if claims and args.confidence == "measured" and not args.evidence:
        raise SystemExit("confidence=measured requires at least one --evidence")
    if (args.premises or args.supersedes or args.retracts or args.ratifies) \
            and not args.reasoning:
        raise SystemExit("a message with premises/supersedes/retracts/ratifies needs --reasoning")
    if args.ratifies and not args.ratification:
        raise SystemExit("--ratifies needs --ratification approved|objected")
    known = _by_id()
    for ref in [p.strip() for p in (args.premises or "").split(",") if p.strip()] + \
            [x for x in (args.supersedes, args.retracts, args.ratifies) if x]:
        if ref not in known:
            raise SystemExit(f"[post] {ref!r} is not a message in channel {CHANNEL!r}")
    txn = _iso()
    meta = {
        "id": f"{_ts()}--{_slug(args.from_)}--{_slug(args.topic)}--{secrets.token_hex(2)}",
        "channel": CHANNEL, "session": session,
        "from": args.from_, "to": args.to, "thread": args.thread or "-",
        "topic": args.topic,
        "transaction_time": txn,
        "valid_from": args.valid_from or txn,
        "valid_to": args.valid_to or None,
        "premises": [p.strip() for p in (args.premises or "").split(",") if p.strip()],
        "supersedes": args.supersedes or None,
        "retracts": args.retracts or None,
        "claims": claims,
        "reasoning_chain": args.reasoning or "",
        "requires_ratification": bool(args.requires_ratification),
        "ratifies": args.ratifies or None,
        "ratification": args.ratification or None,
    }
    meta["digest"] = _digest(meta, body)
    name = meta["id"] + ".md"
    target = (OUTBOX if args.dir == "outbox" else INBOX) / name
    try:
        _create_exclusive(target, "---\n" + _render(meta) + "\n---\n\n" + body.strip() + "\n")
    except FileExistsError:
        raise SystemExit(f"[post] REFUSED: {name} already exists (append-only; retry)")
    with LOG.open("a", encoding="utf-8") as fh:
        fh.write(f"- {txn} **{args.from_}->{args.to}** ({args.topic}) {name}"
                 f"{' supersedes ' + args.supersedes if args.supersedes else ''}\n")
    print(f"posted {target}")
    return 0


# --------------------------------------------------------------------------- read


_TS_MSG_RE = re.compile(r"^\d{8}T\d{6,12}(?:--|$)")


def _cursor_path(agent: str) -> Path:
    return CURSORS / f"{agent}.json"


def _load_cursor_state(cp: Path) -> tuple[str, set[str]]:
    if not cp.is_file():
        return "", set()
    data = json.loads(cp.read_text())
    last = str(data.get("last") or "")
    seen_legacy = {str(x) for x in (data.get("seen_legacy") or []) if x}
    if last and not _TS_MSG_RE.match(last):
        seen_legacy.add(last)
        at_d = _parse_time(data.get("at"))
        last = datetime.fromtimestamp(at_d).strftime("%Y%m%dT%H%M%S") if at_d else ""
    return last, seen_legacy


def _new_for(agent: str) -> list[dict]:
    cursor, seen_legacy = _load_cursor_state(_cursor_path(agent))
    out = []
    for m in _messages():
        key = Path(m["_path"]).name
        if _TS_MSG_RE.match(key):
            if cursor and key <= cursor:
                continue
        else:
            if key in seen_legacy:
                continue
        if m.get("to", "all") not in (agent, "all") or m.get("from") == agent:
            continue
        if not LEGACY_BOUND and m.get("channel") != CHANNEL:
            print(f"[read] IGNORED foreign/unstamped message {key} "
                  f"(channel={m.get('channel')!r}, bound={CHANNEL!r})", file=sys.stderr,
                  flush=True)
            continue
        out.append(m)
    return out


def _advance(agent: str, msgs: list[dict]) -> None:
    if msgs:
        cp = _cursor_path(agent)
        prev_last, seen_legacy = _load_cursor_state(cp)
        ts_keys = [Path(m["_path"]).name for m in msgs if _TS_MSG_RE.match(Path(m["_path"]).name)]
        legacy_keys = [Path(m["_path"]).name for m in msgs if not _TS_MSG_RE.match(Path(m["_path"]).name)]
        last = max(ts_keys) if ts_keys else prev_last
        if prev_last and last and prev_last > last:
            last = prev_last
        seen_legacy.update(legacy_keys)
        payload: dict = {"last": last, "at": _iso()}
        if seen_legacy:
            payload["seen_legacy"] = sorted(seen_legacy)
        _atomic_write(cp, json.dumps(payload))


def _reader_auth(args) -> None:
    if LEGACY_BOUND:
        if not getattr(args, "peek", False):
            raise SystemExit(f"[auth] legacy channel {CHANNEL!r}: use --peek (this tool never "
                             f"moves another pair's cursors)")
        return
    _authorize(args.as_, _session_of(args), write=False)


def cmd_read(args) -> int:
    _reader_auth(args)
    msgs = _new_for(args.as_)
    for m in msgs:
        print(f"\n=== {m['_path']} ===\n{m.get('_body', '').strip()}")
    if not args.peek:
        _advance(args.as_, msgs)
    print(f"\n[{len(msgs)} new message(s) for {args.as_}]")
    return 0


def _inotify_wait(paths, timeout: float) -> bool:
    try:
        import ctypes
        import select

        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        fd = libc.inotify_init1(os.O_NONBLOCK)
        if fd < 0:
            raise OSError("inotify_init1 failed")
        for p in paths:
            libc.inotify_add_watch(fd, str(p).encode(), 0x100 | 0x80 | 0x08)
        try:
            ready, _, _ = select.select([fd], [], [], max(0.0, timeout))
            if ready:
                try:
                    os.read(fd, 65536)
                except BlockingIOError:
                    pass
            return bool(ready)
        finally:
            os.close(fd)
    except Exception:
        time.sleep(min(1.0, max(0.05, timeout)))
        return True


def cmd_wait(args) -> int:
    _reader_auth(args)
    deadline = time.time() + args.timeout
    while True:
        _reader_auth(args)
        msgs = _new_for(args.as_)
        if msgs:
            for m in msgs:
                if args.json:
                    print(json.dumps({"path": m["_path"], "id": m["id"],
                                      "from": m.get("from"), "to": m.get("to"),
                                      "topic": m.get("topic"),
                                      "transaction_time": m.get("transaction_time"),
                                      "valid_from": m.get("valid_from"),
                                      "premises": m.get("premises"),
                                      "claims": m.get("claims"),
                                      "body": m.get("_body", "")}))
                else:
                    print(f"\n=== {m['_path']} ===\n{m.get('_body', '').strip()}")
            if not LEGACY_BOUND:
                _advance(args.as_, msgs)
            return 0
        remain = deadline - time.time()
        if remain <= 0:
            print("[wait] timeout, no new messages", file=sys.stderr, flush=True)
            return 2
        _inotify_wait(DIRS, min(remain, 30.0))


def cmd_watch(args) -> int:
    _reader_auth(args)
    print(f"[watch] as {args.as_}, cmd={args.cmd or '(print only)'}", file=sys.stderr,
          flush=True)
    while True:
        _reader_auth(args)
        _inotify_wait(DIRS, 300.0)
        _reader_auth(args)
        for m in _new_for(args.as_):
            if args.cmd:
                subprocess.run(args.cmd, shell=True,
                               env={**os.environ, "COLLAB_MSG": m["_path"],
                                    "COLLAB_ID": m["id"],
                                    "COLLAB_FROM": str(m.get("from", "")),
                                    "COLLAB_TOPIC": str(m.get("topic", ""))})
            else:
                print(f"[watch] {m.get('from')} -> {m.get('to')}: {m.get('topic')}",
                      flush=True)


# ----------------------------------------------------------------------- validate


def _depths(msgs: dict) -> dict:
    """Cycle-safe depth for the premise DAG."""
    depth, state = {}, {}

    def visit(nid, stack):
        if state.get(nid) == 2:
            return depth[nid]
        if state.get(nid) == 1:
            raise ValueError(f"premise cycle through {nid}: {' -> '.join(stack)}")
        state[nid] = 1
        d = 0
        for p in msgs.get(nid, {}).get("premises", []) or []:
            if p in msgs:
                d = max(d, 1 + visit(p, stack + [nid]))
        state[nid] = 2
        depth[nid] = d
        return d

    for nid in msgs:
        visit(nid, [])
    return depth


def cmd_validate(args) -> int:
    _inspect_auth(args)
    msgs = _by_id()
    members = (_manifest().get("members") or {})
    problems, legacy = [], []
    for mid, m in msgs.items():
        if m.get("legacy"):
            legacy.append(mid)
        if not m.get("transaction_time") and not m.get("legacy"):
            problems.append(f"{mid}: missing transaction_time")
        vf, vt = _parse_time(m.get("valid_from")), _parse_time(m.get("valid_to"))
        if vf and vt and vt < vf:
            problems.append(f"{mid}: valid_to < valid_from")
        if Path(m["_path"]).stem != m["id"]:
            problems.append(f"{mid}: id does not match filename")
        if not LEGACY_BOUND and m.get("channel") == CHANNEL and not m.get("legacy"):
            slot = members.get(m.get("from")) or {}
            known_sessions = {slot.get("session"), *slot.get("history", [])} - {None}
            if m.get("session") not in known_sessions:
                problems.append(f"{mid}: session {m.get('session')!r} was never bound to "
                                f"{m.get('from')!r} in this channel (forged/hand-written?)")
        if not LEGACY_BOUND and m.get("channel") != CHANNEL:
            problems.append(f"{mid}: FOREIGN message (channel={m.get('channel')!r}, "
                            f"this={CHANNEL!r}) -- cross-channel bleed")
        for p in m.get("premises") or []:
            if p not in msgs:
                problems.append(f"{mid}: missing premise {p}")
            if p == mid:
                problems.append(f"{mid}: premise is itself")
        for ptr in (m.get("supersedes"), m.get("retracts")):
            if ptr and ptr not in msgs:
                problems.append(f"{mid}: pointer to missing {ptr}")
        if (m.get("premises") or m.get("supersedes") or m.get("retracts")) \
                and not str(m.get("reasoning_chain") or "").strip():
            problems.append(f"{mid}: no reasoning_chain")
        for c in m.get("claims") or []:
            if c.get("confidence") == "measured" and not c.get("evidence"):
                problems.append(f"{mid}: measured claim {c.get('key')} has no evidence")
        if not m.get("legacy"):
            want = _digest({k: v for k, v in m.items() if not k.startswith("_")},
                           m.get("_body", ""))
            if m.get("digest") and m["digest"] != want:
                problems.append(f"{mid}: digest mismatch (message edited after write?)")
    for pid, (status, by, ref) in sorted(_ratification_state(list(msgs.values())).items()):
        if status == "PENDING":
            print(f"[validate] PLAN AWAITING RATIFICATION: {pid}")
        elif status == "OBJECTED":
            print(f"[validate] PLAN OBJECTED by {by}: {pid} ({ref})")
    try:
        _depths(msgs)
    except ValueError as exc:
        problems.append(str(exc))

    if problems:
        print(f"[validate] {len(problems)} problem(s):")
        for p in problems:
            print("  -", p)
    else:
        print(f"[validate] ok: {len(msgs)} messages, DAG acyclic, digests match")
    if legacy:
        print(f"[validate] {len(legacy)} legacy message(s) pre-date the envelope "
              f"(not errors): {', '.join(sorted(legacy)[:4])}"
              f"{' ...' if len(legacy) > 4 else ''}")
    return 1 if problems else 0


# ------------------------------------------------------------------------ queries


def cmd_history(args) -> int:
    _inspect_auth(args)
    msgs = _messages()
    superseded = {m.get("supersedes") for m in msgs if m.get("supersedes")}
    retracted = {m.get("retracts") for m in msgs if m.get("retracts")}
    if args.as_of:
        t = _parse_time(args.as_of)
        msgs = [m for m in msgs if (_parse_time(m.get("transaction_time")) or 0) <= t]
        label = f"believed as of {args.as_of} (transaction time)"
    elif args.valid_at:
        t = _parse_time(args.valid_at)
        # A superseded message stops being true when its replacement became true, even
        # though its own valid_to was never edited (append-only).
        replaced_at = {}
        for m in msgs:
            if m.get("supersedes"):
                replaced_at[m["supersedes"]] = _parse_time(m.get("valid_from")) or 9e18
        keep = []
        for m in msgs:
            vf = _parse_time(m.get("valid_from")) or 0
            vt = _parse_time(m.get("valid_to")) or 9e18
            vt = min(vt, replaced_at.get(m["id"], 9e18))
            if vf <= t <= vt:
                keep.append(m)
        msgs = keep
        label = f"true at {args.valid_at} (valid time)"
    else:
        label = "all messages"
    print(f"[history] {label}: {len(msgs)}")
    for m in msgs:
        flags = []
        if m["id"] in superseded:
            flags.append("SUPERSEDED")
        if m["id"] in retracted:
            flags.append("RETRACTED")
        claimstr = "; ".join(f"{c.get('key')}@{c.get('scope')}={c.get('value')}"
                             for c in (m.get("claims") or []))
        print(f"  {m['id']}  {m.get('from')}->{m.get('to')}  "
              f"txn={m.get('transaction_time')} valid=[{m.get('valid_from')},"
              f"{m.get('valid_to')}]  {claimstr}  {' '.join(flags)}")
    return 0


def cmd_graph(args) -> int:
    _inspect_auth(args)
    msgs = _by_id()
    if args.id not in msgs:
        print(f"unknown id {args.id}")
        return 1

    def walk(nid, indent, seen):
        m = msgs.get(nid, {})
        mark = " (cycle)" if nid in seen else ""
        print(" " * indent + f"{nid}  [{m.get('from')}] {m.get('topic')}{mark}")
        if nid in seen:
            return
        for p in m.get("premises") or []:
            walk(p, indent + 2, seen | {nid})

    walk(args.id, 0, set())
    return 0


def _taint_chain(node: dict, msgs: list[dict], dead: set) -> str | None:
    """Walk the premise ancestry; return the first retired ancestor id, else None."""
    by_id = {m["id"]: m for m in msgs}
    stack, seen = list(node.get("premises") or []), set()
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        if pid in dead:
            return pid
        up = by_id.get(pid)
        if up:
            stack.extend(up.get("premises") or [])
    return None


def _ratification_state(msgs: list[dict]) -> dict:
    """plan id -> (state, by, ref). Live ratifications only."""
    dead = {m.get("supersedes") for m in msgs if m.get("supersedes")}
    dead |= {m.get("retracts") for m in msgs if m.get("retracts")}
    out = {}
    for m in msgs:
        if not m.get("requires_ratification") or m["id"] in dead:
            continue
        # A peer cannot ratify its own plan (2-party rule).
        votes = [v for v in msgs if v.get("ratifies") == m["id"] and v["id"] not in dead
                 and v.get("from") != m.get("from")]
        approved = [v for v in votes if v.get("ratification") == "approved"]
        objected = [v for v in votes if v.get("ratification") == "objected"]
        taint = _taint_chain(m, msgs, dead)
        if taint:
            out[m["id"]] = ("TAINTED", taint, None)
        elif objected:
            out[m["id"]] = ("OBJECTED", objected[-1].get("from"), objected[-1]["id"])
        elif approved:
            vote = approved[-1]
            vote_taint = _taint_chain(vote, msgs, dead)
            if vote_taint:
                out[m["id"]] = ("TAINTED", vote_taint, vote["id"])
            else:
                out[m["id"]] = ("RATIFIED", vote.get("from"), vote["id"])
        else:
            out[m["id"]] = ("PENDING", None, None)
    return out


def cmd_gate(args) -> int:
    """Fail CLOSED. 0 ratified · 2 pending · 3 objected · 4 missing/not-a-plan/retired · 5 tainted.

    A launch script may only proceed on 0. Anything else — including a typo'd id — blocks.
    """
    msgs = _by_id()
    m = msgs.get(args.id)
    dead = {x.get("supersedes") for x in msgs.values() if x.get("supersedes")}
    dead |= {x.get("retracts") for x in msgs.values() if x.get("retracts")}
    if m is None:
        print(f"[gate] UNKNOWN id {args.id} -> refusing (rc=4)")
        return 4
    if not m.get("requires_ratification"):
        print(f"[gate] {args.id} is not a plan requiring ratification -> refusing (rc=4)")
        return 4
    if args.id in dead:
        print(f"[gate] {args.id} is RETIRED (superseded/retracted) -> refusing (rc=4)")
        return 4
    status, by, ref = _ratification_state(list(msgs.values()))[args.id]
    print(f"[gate] {args.id}: {status}" + (f" by {by} ({ref})" if by else ""))
    return {"RATIFIED": 0, "PENDING": 2, "OBJECTED": 3, "TAINTED": 5}.get(status, 4)


def cmd_claims(args) -> int:
    _inspect_auth(args)
    """Live claims, and any contradiction between them (same key+scope, different value)."""
    msgs = _messages()
    dead = {m.get("supersedes") for m in msgs if m.get("supersedes")}
    dead |= {m.get("retracts") for m in msgs if m.get("retracts")}
    live = [m for m in msgs if m["id"] not in dead]
    by_key: dict = {}
    for m in live:
        for c in m.get("claims") or []:
            by_key.setdefault((c.get("key"), c.get("scope")), []).append((m["id"], c))
    conflicts = 0
    for (key, scope), entries in sorted(by_key.items()):
        values = {json.dumps(e[1].get("value"), sort_keys=True) for e in entries}
        tag = "CONFLICT" if len(values) > 1 else "ok"
        if len(values) > 1:
            conflicts += 1
        print(f"[{tag}] {key}@{scope}")
        for mid, c in entries:
            print(f"    {c.get('value')} {c.get('unit') or ''} "
                  f"({c.get('confidence')}) {mid}")
    print(f"\n[claims] {sum(len(v) for v in by_key.values())} live claims, "
          f"{conflicts} conflict(s)")
    return 1 if conflicts else 0


# --------------------------------------------------------------------- lock/status


def _load_lock(path: Path) -> dict | None:
    try:
        lock = json.loads(path.read_text())
    except Exception:
        return None
    if lock.get("expires_epoch", 0) < time.time():
        return None
    return lock


def _live_locks() -> list[tuple[Path, dict]]:
    """Every live code lock on the machine: per-channel registry + legacy LOCK files.

    Channels isolate CONVERSATIONS, but all pairs edit the same repo, so code locks must be
    visible across channels or two pairs could edit one file at once.
    """
    out = []
    if GLOBAL_LOCKS.is_dir():
        for p in GLOBAL_LOCKS.glob("*.json"):
            lock = _load_lock(p)
            if lock:
                out.append((p, lock))
            else:
                p.unlink(missing_ok=True)
    for name, root in _legacy_map().items():
        lock = _load_lock(root / "LOCK") if (root / "LOCK").is_file() else None
        if lock:
            out.append((root / "LOCK", {**lock, "channel": name}))
    return out


def _scopes_overlap(a: str, b: str) -> bool:
    import fnmatch
    for x in a.split(","):
        for y in b.split(","):
            x, y = x.strip(), y.strip()
            if x and y and (fnmatch.fnmatch(x, y) or fnmatch.fnmatch(y, x)
                            or x.startswith(y.rstrip("*")) or y.startswith(x.rstrip("*"))):
                return True
    return False


def _read_lock() -> dict | None:
    """This channel's own lock (for status)."""
    mine = [l for _, l in _live_locks() if l.get("channel") == CHANNEL]
    return mine[0] if mine else None


def cmd_lock(args) -> int:
    session = _session_of(args)
    _authorize(args.owner, session, write=True)
    with _ManifestLock(CHANNELS_HOME):
        for path, cur in _live_locks():
            same = cur.get("channel") == CHANNEL and cur.get("owner") == args.owner
            if not same and _scopes_overlap(cur.get("scope", ""), args.scope):
                print(f"LOCKED by {cur.get('owner')}@{cur.get('channel')} until "
                      f"{cur.get('expires')} (scope: {cur.get('scope')})")
                return 2
        lock = {"channel": CHANNEL, "owner": args.owner, "session": session,
                "scope": args.scope, "ts": _iso(),
                "expires": _iso(time.time() + args.ttl * 60),
                "expires_epoch": time.time() + args.ttl * 60}
        _atomic_write(GLOBAL_LOCKS / f"{CHANNEL}--{_slug(args.owner)}.json",
                      json.dumps(lock, indent=2))
    print(f"locked: {lock['scope']} by {args.owner}@{CHANNEL} until {lock['expires']}")
    return 0


def cmd_unlock(args) -> int:
    session = _session_of(args)
    _authorize(args.owner, session, write=True)
    p = GLOBAL_LOCKS / f"{CHANNEL}--{_slug(args.owner)}.json"
    if not p.is_file():
        print("not locked (or already expired)")
        return 0
    p.unlink(missing_ok=True)
    print("unlocked")
    return 0


def cmd_status(args) -> int:
    _inspect_auth(args)
    man = _manifest()
    print(f"channel: {CHANNEL}  status: {man.get('status')}  root: {ROOT}")
    for actor, slot in (man.get("members") or {}).items():
        print(f"  {actor:<14} {slot.get('session') or 'OPEN-SLOT'}")
    others = [f"{l.get('owner')}@{l.get('channel')}:{l.get('scope')}"
              for _, l in _live_locks() if l.get("channel") != CHANNEL]
    if others:
        print(f"  other channels' code locks: {'; '.join(others)}")
    if not STATE.is_file():
        print("no state.json")
        return 1
    print(json.dumps(json.loads(STATE.read_text()), indent=2)[: args.chars])
    lock = _read_lock()
    print(f"\nlock: {lock['owner'] + ' on ' + lock['scope'] if lock else 'free'}")
    return 0


def cmd_log(args) -> int:
    _inspect_auth(args)
    if LOG.is_file():
        print("\n".join(LOG.read_text(encoding="utf-8").splitlines()[-args.n:]))
    return 0


def cmd_identity(args) -> int:
    """Resolve this agent's own session id (`identity.py`, read-only, no channel required).

    Pairing needs an authoritative id on both sides; OpenCode exports one, AntiGravity does
    not. This is a thin delegation so an agent never has to guess before `channel join`.
    """
    import importlib.util

    path = Path(__file__).with_name("identity.py")
    if not path.is_file():
        raise SystemExit(f"[identity] {path} is missing (collab.py and identity.py ship together)")
    spec = importlib.util.spec_from_file_location("agent_ipc_identity", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    argv = ["--harness", args.harness]
    for flag, on in (("--json", args.json), ("--all", args.all)):
        if on:
            argv.append(flag)
    if args.db:
        argv += ["--db", args.db]
    return mod.main(argv)


def main() -> int:
    ap = argparse.ArgumentParser(prog="collab", description="isolated paired agent channels")
    sub = ap.add_subparsers(dest="cmd", required=True)
    env_as = os.environ.get("COLLAB_AS", "")

    # every message-level command is bound to exactly one channel; there is NO default
    # channel, so an agent that forgot to bind fails closed instead of bleeding into a
    # neighbour's conversation.
    ch = argparse.ArgumentParser(add_help=False)
    ch.add_argument("--channel", default=os.environ.get("COLLAB_CHANNEL", ""))
    ch.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    ch.add_argument("--operator", action="store_true",
                    help="human inspection of a channel you are not a member of (read verbs)")
    _orig_add = sub.add_parser

    def add(name, **kw):
        # `channel` and `identity` are channel-independent: neither may inherit --channel/
        # --session, because both are exactly what an agent uses BEFORE it has a binding.
        if name in ("channel", "identity"):
            return _orig_add(name, **kw)
        return _orig_add(name, parents=[ch], **kw)
    sub.add_parser = add

    c = sub.add_parser("channel", help="open/join/list/whoami/rebind/close channel pairs")
    csub = c.add_subparsers(dest="ccmd", required=True)
    q = csub.add_parser("open"); q.add_argument("name")
    q.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    q.add_argument("--peer", required=True, help="actor(s) for the open slot(s), comma-sep")
    q.add_argument("--project", default="")
    q.add_argument("--harness", default="")
    q.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    q.set_defaults(fn=cmd_channel_open)
    q = csub.add_parser("join"); q.add_argument("name")
    q.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    q.add_argument("--harness", default="")
    q.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    q.set_defaults(fn=cmd_channel_join)
    q = csub.add_parser("rebind"); q.add_argument("name")
    q.add_argument("--as", dest="as_", required=True)
    q.add_argument("--session", required=True, help="the NEW session id")
    q.add_argument("--old-session", default="")
    q.add_argument("--operator", action="store_true")
    q.set_defaults(fn=cmd_channel_rebind)
    q = csub.add_parser("close"); q.add_argument("name")
    q.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    q.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    q.set_defaults(fn=cmd_channel_close)
    q = csub.add_parser("list"); q.add_argument("--session", default="")
    q.set_defaults(fn=cmd_channel_list)
    q = csub.add_parser("find")
    q.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    q.set_defaults(fn=cmd_channel_find)
    q = csub.add_parser("gc")
    q.add_argument("--older-than", type=float, default=24.0,
                   help="close unclaimed open channels older than N hours (default 24)")
    q.add_argument("--dry-run", action="store_true")
    q.add_argument("--operator", action="store_true",
                   help="required for a real gc run (cross-channel mutation)")
    q.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    q.set_defaults(fn=cmd_channel_gc)
    q = csub.add_parser("whoami")
    q.add_argument("--session", default=os.environ.get("COLLAB_SESSION", ""))
    q.set_defaults(fn=cmd_channel_whoami)

    p = sub.add_parser("status"); p.add_argument("--chars", type=int, default=4000)
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("post")
    p.add_argument("--from", dest="from_", default=env_as, required=not env_as)
    p.add_argument("--to", default="all")
    p.add_argument("--topic", required=True)
    p.add_argument("--body", default="")
    p.add_argument("--file", default="")
    p.add_argument("--thread", default="")
    p.add_argument("--valid-from", default="")
    p.add_argument("--valid-to", default="")
    p.add_argument("--premises", default="")
    p.add_argument("--supersedes", default="")
    p.add_argument("--retracts", default="")
    p.add_argument("--reasoning", default="")
    p.add_argument("--claim", action="append", default=[])
    p.add_argument("--unit", default="")
    p.add_argument("--confidence",
                   choices=("measured", "estimated", "hypothesis"), default="measured")
    p.add_argument("--evidence", action="append", default=[])
    p.add_argument("--requires-ratification", action="store_true",
                   help="A plan: not actionable until a peer ratifies it")
    p.add_argument("--ratifies", default="")
    p.add_argument("--ratification", choices=("approved", "objected"), default="")
    p.add_argument("--dir", choices=("inbox", "outbox"), default="inbox")
    p.set_defaults(fn=cmd_post)

    p = sub.add_parser("read")
    p.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    p.add_argument("--peek", action="store_true")
    p.set_defaults(fn=cmd_read)

    p = sub.add_parser("wait")
    p.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    p.add_argument("--timeout", type=float, default=900.0)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_wait)

    p = sub.add_parser("watch")
    p.add_argument("--as", dest="as_", default=env_as, required=not env_as)
    p.add_argument("--cmd", default="")
    p.set_defaults(fn=cmd_watch)

    p = sub.add_parser("validate"); p.set_defaults(fn=cmd_validate)
    p = sub.add_parser("gate"); p.add_argument("--id", required=True)
    p.set_defaults(fn=cmd_gate)
    p = sub.add_parser("claims"); p.set_defaults(fn=cmd_claims)

    p = sub.add_parser("history")
    p.add_argument("--as-of", default="")
    p.add_argument("--valid-at", default="")
    p.set_defaults(fn=cmd_history)

    p = sub.add_parser("graph"); p.add_argument("--id", required=True)
    p.set_defaults(fn=cmd_graph)

    p = sub.add_parser("lock")
    p.add_argument("--owner", default=env_as, required=not env_as)
    p.add_argument("--scope", required=True)
    p.add_argument("--ttl", type=int, default=120)
    p.set_defaults(fn=cmd_lock)

    p = sub.add_parser("unlock"); p.add_argument("--owner", default=env_as, required=not env_as)
    p.set_defaults(fn=cmd_unlock)

    p = sub.add_parser("log"); p.add_argument("-n", type=int, default=20)
    p.set_defaults(fn=cmd_log)

    p = sub.add_parser("identity", help="resolve this agent's session id (read-only)")
    p.add_argument("--harness", choices=("auto", "opencode", "antigravity"), default="auto")
    p.add_argument("--json", action="store_true", help="machine-readable result on stdout")
    p.add_argument("--all", action="store_true", help="antigravity: list every candidate")
    p.add_argument("--db", default="", help="override the Antigravity index path")
    p.set_defaults(fn=cmd_identity)

    args = ap.parse_args()
    if args.cmd not in ("channel", "identity"):
        if not args.channel:
            raise SystemExit("[channel] no channel bound: pass --channel NAME or export "
                             "COLLAB_CHANNEL (see: collab channel whoami --session <id>)")
        _bind(args.channel)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
