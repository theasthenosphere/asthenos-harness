#!/usr/bin/env python3
"""Expose the existing paired collaboration protocol to Codex."""
from __future__ import annotations
import os
from pathlib import Path
import re
import subprocess
import sys

from mcp.server.fastmcp import FastMCP

ROOT = Path(__file__).resolve().parents[1]
COLLAB = ROOT / "tools/agent_ipc/collab.py"
server = FastMCP("asthenos-ipc")


def invoke(channel: str, actor: str, session: str, command: str, extra: list[str]) -> str:
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,47}", channel):
        raise ValueError("Invalid channel")
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", actor):
        raise ValueError("Invalid actor")
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", session):
        raise ValueError("An explicit bound session ID is required")
    # Legacy channels permit unauthenticated peeks in collab.py. This adapter
    # only serves channels with a paired membership.
    legacy_config = Path(os.environ.get("AGENT_CHANNELS", str(Path.home() / ".local/share/asthenos/agent_channels"))) / "LEGACY.json"
    import json
    legacy = {"geode"}
    if legacy_config.is_file():
        data = json.loads(legacy_config.read_text())
        if isinstance(data, dict):
            legacy.update(data)
    if channel in legacy:
        raise ValueError("Legacy channels are outside the paired IPC adapter")
    env = dict(os.environ, COLLAB_CHANNEL=channel, COLLAB_AS=actor, COLLAB_SESSION=session)
    proc = subprocess.run(
        [sys.executable, str(COLLAB), command, "--channel=" + channel, "--session=" + session, *extra],
        capture_output=True, text=True, env=env, timeout=30,
    )
    if proc.returncode:
        raise ValueError(proc.stderr.strip() or proc.stdout.strip() or "Collaboration request refused")
    return proc.stdout


@server.tool()
def ipc_peek(channel: str, actor: str, session: str) -> str:
    """Read new messages for an explicitly bound channel session without advancing its cursor."""
    return invoke(channel, actor, session, "read", ["--as=" + actor, "--peek"])


@server.tool()
def ipc_post(channel: str, actor: str, session: str, recipient: str, topic: str, body: str) -> str:
    """Post to an existing paired channel as its bound session. Sends a message to the recipient."""
    if not topic.strip() or not body.strip():
        raise ValueError("Topic and body are required")
    return invoke(channel, actor, session, "post", [
        "--from=" + actor, "--to=" + recipient, "--topic=" + topic, "--body=" + body,
        "--confidence=hypothesis",
    ])


if __name__ == "__main__":
    server.run(transport="stdio")
