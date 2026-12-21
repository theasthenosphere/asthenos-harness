#!/usr/bin/env python3
"""session_start.py — Antigravity SessionStart hook.

Emits a short status banner when the session starts. Fail-open.
"""
from __future__ import annotations

import json
import os
from pathlib import Path


def main() -> int:
    try:
        memory_dir = Path(os.environ.get(
            "ASTHENOS_MEMORY_DIR",
            str(Path.home() / ".local/share/asthenos"),
        ))
        banner = (
            "[Antigravity Harness]\n"
            f"• Memory store: {memory_dir}\n"
            "• Recall hook: enabled (set ASTHENOS_RECALL=0 to disable)\n"
        )
        payload = {
            "injectSteps": [
                {"systemMessage": {"systemMessage": banner}}
            ]
        }
        print(json.dumps(payload))
    except Exception:
        print(json.dumps({"injectSteps": []}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
