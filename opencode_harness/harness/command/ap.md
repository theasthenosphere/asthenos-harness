---
description: Asthenosphere agent-stack control and diagnostics without a model round-trip. /ap [status|on|off|pause|resume|reset|reset-timer|set k=v|doctor|diag|tail|log|rounds|done|queue|briefing|assignment]
agent: build
---

Run the `ap` CLI and report its output. Do NOT reason about autopilot state, do NOT
read or edit the flag files yourself, and do NOT add your own interpretation of the
state — `ap` is the authority and already prints the effective knobs plus the reason
strings. Your only job is to execute and relay.

```bash
ap $ARGUMENTS
```

Rules:
- If `$ARGUMENTS` is empty, run `ap status`.
- Execute the command. Relay stdout verbatim.
- If it exits non-zero, relay stderr too and stop. Do not retry, do not "fix" it, and
  do not fall back to editing `~/.local/share/asthenos/autopilot/*` by hand.
- If output contains `STILL STOOD DOWN` or a note about a live plugin, relay it as-is.
  Do not attempt to clear the latch yourself — the in-session `resume` word is the
  only path that works, and the operator has to type it.
- For `doctor` / `diag`, relay the output verbatim including every `why:` and `fix:`
  line. Do not act on a fix, do not run a second command, and do not summarize the
  findings into a verdict.
- Never add advice, warnings, or a summary paragraph. The output is the report.

Note: `ap` still costs one model turn to relay. For a genuinely zero-token path, use
the `ap` CLI directly in a terminal, or launch the `asthenos-cp` control panel.
