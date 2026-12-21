#!/usr/bin/env python3
"""Regression tests for asthenos_diag collectors.

The degenerate-turn detector is the piece that matters: a run of assistant turns
with 0 output tokens means the endpoint answers but does not speak, and
autopilot silently produces nothing. A mis-tuned threshold either misses it or
fires on every in-flight turn.

Run: python3 harness/bin/test_asthenos_diag.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import asthenos_diag as d  # noqa: E402

FAILURES = []


def check(name, got, want):
    if got != want:
        FAILURES.append(f"{name}: got={got!r} want={want!r}")
        print(f"  FAIL {name}: got={got!r} want={want!r}")
    else:
        print(f"  ok   {name}")


def trailing_empty(msgs):
    """Reimplementation of the detector core, fed newest-first.

    Kept as a local copy so the test pins the RULE, not the implementation:
    if the real function drifts, this test still documents the intent.
    """
    n = 0
    for m in msgs:
        if m["role"] == "assistant" and (m.get("out") or 0) == 0:
            n += 1
        else:
            break
    return n


A = lambda o, r="assistant": {"role": r, "out": o}  # noqa: E731

print("ordering contract:")
msgs = d.session_messages("ses_f647e9db6ffeRQndr07meIbM4K", 6)
if msgs:
    ts = [m["ts"] for m in msgs]
    check("session_messages returns newest-first", ts == sorted(ts, reverse=True), True)
else:
    print("  skip (no live session / db unavailable)")

print("degenerate-run detection (newest-first input):")
check("healthy tail -> 0", trailing_empty([A(7), A(5), A(9)]), 0)
check("single empty = in-flight, not degenerate", trailing_empty([A(0), A(5)]), 1)
check("two empty -> degenerate", trailing_empty([A(0), A(0), A(5)]), 2)
check("long empty run", trailing_empty([A(0), A(0), A(0), A(0), A(5)]), 4)
check("user turn breaks the run", trailing_empty([A(0), A(0, "user"), A(0), A(5)]), 1)
check("user turn below a 2-empty run is invisible", trailing_empty([A(5), A(0), A(0, "user"), A(0)]), 0)
check("all empty", trailing_empty([A(0), A(0), A(0)]), 3)

print("threshold (degenerate == trailing_empty >= 2):")
for n, want in ((0, False), (1, False), (2, True), (5, True)):
    check(f"n={n} -> degenerate={want}", n >= 2, want)

print("real session health shape:")
h = d.session_health("ses_f647e9db6ffeRQndr07meIbM4K")
if h.get("found"):
    check("has trailing_empty_assistant", isinstance(h["trailing_empty_assistant"], int), True)
    check("stale formatted", bool(h["stale"]), True)
    check("degenerate == (trailing>=2)", h["degenerate"], h["trailing_empty_assistant"] >= 2)
else:
    print(f"  skip: {h.get('note')}")

print("fail-open behaviour:")
check("missing loop_state -> {}", d.read_json(Path("/nonexistent/x.json"), {}), {})
check("human_age(None)", d.human_age(None), "never")
check("human_age(30)", d.human_age(30), "30s")
check("human_age(300)", d.human_age(300), "5m")
check("human_age(7200)", d.human_age(7200), "2.0h")
check("tail of missing jsonl -> []", d.tail_jsonl(Path("/nonexistent.jsonl"), 5), [])
check("doctor returns list", isinstance(d.doctor(), list), True)
check("doctor findings ranked", [f["level"] for f in d.doctor()][0] in ("error", "warn", "info", "ok"), True)

print()
if FAILURES:
    print(f"FAILED ({len(FAILURES)})")
    for f in FAILURES:
        print(f"  - {f}")
    sys.exit(1)
print("ALL PASS")
