#!/usr/bin/env python3
"""Record the final assistant text when supplied by Codex."""
import json
import sys
try:
    from user_inbox import record
    record(json.load(sys.stdin), final=True)
except Exception:
    pass
print("{}")
