#!/usr/bin/env python3
"""Additive installation of the optional Codex inbox/workflow hooks."""
import argparse
import datetime
import json
import os
from pathlib import Path
import shlex
import shutil
import sys
import tempfile


def install(config: Path, apply: bool) -> str:
    prompt_cmd = shlex.join([
        sys.executable,
        str(Path(__file__).resolve().with_name("workflow_prompt_hook.py")),
    ])
    stop_cmd = shlex.join([
        sys.executable,
        str(Path(__file__).resolve().with_name("workflow_stop_hook.py")),
    ])
    data = json.loads(config.read_text()) if config.exists() else {"hooks": {}}
    hooks = data.setdefault("hooks", {})
    additions = []
    for event, cmd in (("UserPromptSubmit", prompt_cmd), ("Stop", stop_cmd)):
        groups = hooks.setdefault(event, [])
        if not any(h.get("command") == cmd for g in groups for h in g.get("hooks", [])):
            additions.append((groups, cmd))
    if not additions:
        return "Already installed"
    if not apply:
        return f"Would add {len(additions)} workflow hooks"
    config.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    backup = None
    if config.exists():
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup = config.with_name(config.name + ".bak-" + stamp)
        shutil.copy2(config, backup)
        backup.chmod(0o600)
    for groups, cmd in additions:
        groups.append({"hooks": [{"type": "command", "command": cmd, "timeout": 45}]})
    fd, tmp = tempfile.mkstemp(dir=config.parent, prefix=".hooks-")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, config)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return f"Installed workflow hooks. Backup: {backup}. Review in /hooks and restart Codex."


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--apply", action="store_true")
    args = p.parse_args()
    print(install(Path.home() / ".codex/hooks.json", args.apply))
