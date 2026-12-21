#!/usr/bin/env python3
"""Optional advisory prompt hook and local inbox recorder. Fail open."""
import json
import sys
try:
    event = json.load(sys.stdin)
    try:
        from user_inbox import record
        record(event)
    except Exception:
        pass
    from workflow import prompt_context
    print(json.dumps(prompt_context(event)))
except Exception:
    print("{}")
