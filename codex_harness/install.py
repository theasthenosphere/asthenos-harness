#!/usr/bin/env python3
"""Install additive Codex MCP integrations, preserving existing settings."""
from __future__ import annotations
import argparse
import datetime
import os
from pathlib import Path
import shutil
import tempfile

import tomlkit

ROOT = Path(__file__).resolve().parents[1]


def install(home: Path, apply: bool) -> list[str]:
    config = home / ".codex/config.toml"
    doc = tomlkit.parse(config.read_text() if config.exists() else "")
    servers = doc.setdefault("mcp_servers", tomlkit.table())
    python = shutil.which("python3")
    if not python:
        raise RuntimeError("python3 is unavailable")
    entries = {
        "asthenos-ipc": str(ROOT / "codex_harness/ipc.py"),
        "asthenos-workflow": str(ROOT / "codex_harness/workflow.py"),
        "browser-artifacts": str(ROOT / "codex_harness/browser_artifacts.py"),
        "browser-cdp": str(ROOT / "codex_harness/browser_cdp.py"),
        "asthenos-mcp-resources": str(ROOT / "codex_harness/mcp_resources.py"),
        "codex-user-inbox": str(ROOT / "codex_harness/user_inbox.py"),
        "opencode-management": str(ROOT / "codex_harness/opencode_bridge.py"),
    }
    changes = []
    for name, script in entries.items():
        if not Path(script).is_file():
            raise RuntimeError(f"Missing server: {script}")
        if name in servers:
            if servers[name].get("command") != python or list(servers[name].get("args", [])) != [script]:
                raise RuntimeError(f"Existing server {name} differs; refusing to overwrite")
        else:
            table = tomlkit.table()
            table["command"] = python
            table["args"] = [script]
            table["startup_timeout_sec"] = 30
            servers[name] = table
            changes.append(f"Add MCP server {name}")
    if not apply or not changes:
        return changes
    config.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if config.exists():
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup = config.with_name(f"config.toml.bak-{stamp}")
        shutil.copy2(config, backup)
        backup.chmod(0o600)
        changes.append(f"Backup {backup}")
    fd, tmp = tempfile.mkstemp(dir=config.parent, prefix=".config-")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(tomlkit.dumps(doc))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, config)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return changes


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print("\n".join(install(Path.home(), args.apply)) or "Already integrated")
