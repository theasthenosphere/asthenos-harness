---
description: Autopilot control — arm/disarm/status plus live knob tuning (global + per-session). /autopilot <assignment> | off | status | set key=val... | session <id> key=val... | session <id> clear
---

You are operating the Asthenosphere **autopilot**. State lives in `~/.local/share/asthenos/autopilot/`:
- `enabled` — flag file (autopilot runs iff it EXISTS). May hold a JSON object (the knobs).
- `assignment.md` — the project/direction pushed to the model on every continuation.
- `autopilot.jsonl` — decision log. `routing_state.json` — model exclusions/cooldowns/restores.
- `model_ladder.json` — optional model-ranking override.

## Knobs (all optional; defaults in parens)

Global keys in the `enabled` JSON:
- `delay_s` (45) — idle window before a push; your time to interject
- `max_continues` (25) — consecutive pushes without operator input before stand-down ("retry #")
- `no_progress_repeat` (3) — identical final-answer repeats before stand-down
- `max_hours` (4) — armed time-box
- `max_context_tokens` (200000) — context budget; at the ceiling autopilot asks for a wrap-up then stands down
- `max_push_failures` (3) — consecutive push-cycle errors stand the loop down
- `no_toolcall_repeat` (2) — talk-only turns with no tool calls = no-progress → wrap-up + stand down
- `hold_agents` (["plan"]) — planning-only agents are never driven
- `tick_s` (15) — cold-start poller cadence
- `model_routing` (true) — error-driven model failover off/on
- `task_class` (coding) — coding | reasoning | general
- `force_model` ("") — pin `provider/model`
- `session` ("") — target session id/prefix, or array of them ("" = ALL primary sessions)
- `pace_primary_rpm` (30) — account-safety pacing on the operator's nvidia key (0 disables)
- `swarm_routing` (false) — allow routing onto contributor keys (dangerous; off by default)
- `done_mode` (rotate) — DEFAULT: `AUTOPILOT: DONE` completes the current queue item and rolls to the
  next task; queue at `~/.local/share/asthenos/autopilot/queue.md` (model-maintained), completions
  ledgered to `completed.jsonl`. Use `"stop"` to scope autopilot to ONE assignment.
- `supervision` (supervised) — THE MODE OF WATCHING: `supervised` = operator at the desk but busy;
  autopilot answers for them, rotation and window effectively uncapped (profile: max_continues/items=0=∞,
  24h window). `unattended` = overnight/AFK: conservative caps (25 pushes, 10 items, 4h, 24 rpm).
  Profiles fill defaults; any explicit knob key still overrides its profile value.
- `max_items` (profile: 0 supervised / 10 unattended) — rotate-mode cap (0 = unlimited)
- `audit_every` (profile: 5 / 3) — every Nth push also asks for an audit sweep (tests / crucible / docs drift)
- `max_push_failures` (profile: 5 / 3) — non-transient push errors before stand-down

Return protocol: each push logs a round (`rounds.jsonl`); each item-done logs to `completed.jsonl`;
breakers/stdlib decisions to `autopilot.jsonl`. When the operator RETURNS (first non-sentinel message
after a stretch with rounds), autopilot posts a RETURN BRIEFING request (model summarizes ≤15 lines +
writes `return_briefing.md`, machine ledger in `return_briefing.json`) — you get one brief, not 80 turns.
Operator absence duration is tracked per session (`status.json: operatorAbsentS`, `inStretch`).

Protocol gates (from the goal-plugin pattern): `AUTOPILOT: DONE` requires evidence on the marker line
(`DONE — ran X, verified Y`); `AUTOPILOT: BLOCKED` requires the concrete need. Bare markers are REJECTED,
logged as protocol-reject, and the next push demands the substance. Limit/breaker stand-downs send one
wrap-up close-out prompt first. Armed+targeted sessions also see a compact status line injected into
their system context, and loop state persists across restarts (`loop_state.json`).

Diagnostics: `autopilot.jsonl` (structured decision log) + `status.json` (live snapshot rewritten on
every decision: armed?, effective knobs, per-session state/model/breakers/streaks, provider cooldowns,
excluded models, preferred/restore model).

Per-session overrides: a `sessions` object in the same file — keys are session ids or unique prefixes, values are partial knob objects, e.g.:
`"sessions": {"ses_f647": {"delay_s": 300, "max_hours": 8, "task_class": "reasoning"}}`
Session knobs override global ones at decision time. Plugin reload NOT needed — flag file is re-read at every decision (2s memo).

## Command language

Parse `$ARGUMENTS` and act (use python3 for JSON edits; preserve unrelated keys; validate JSON parses after writing):

1. Empty → `status` behaviour.
2. `off` → `rm -f enabled`; confirm disarmed.
3. `status` → READ status.json FIRST (the live snapshot), then print: armed?, effective knobs (global + per-session overrides + targeting), assignment head, per-session loop state (consecutive/breakers/streaks/current + preferred model), cooldowns/exclusions, and the last ~15 autopilot.jsonl decisions for narrative. Explain not just WHAT state, but WHY (quote the reason fields).
4. `set key=value [key=value ...]` → merge those keys into the GLOBAL knobs object (create `enabled` with `{}` first if absent — this ARMS autopilot; say so!). Support: delay_s, max_continues, no_progress_repeat, max_hours, tick_s, model_routing(true/false), task_class, force_model, session, pace_primary_rpm, swarm_routing.
5. `session <id-or-prefix> key=value [...]` → merge into `sessions["<id-or-prefix>"]`. Also arm if `enabled` missing.
6. `session <id-or-prefix> clear` → delete that override entry. `session-target <id[,id...]>` → set the top-level `session` targeting field (accepts comma list → array). `session-target clear` → "".
7. Any other text → treat as a NEW assignment: overwrite `assignment.md` with the full text (if empty and none exists, ASK what the assignment is), ensure `enabled` exists (create `{}` if missing), confirm armed + where the assignment lives.

Rules:
- Never invent knob values the user didn't give; never drop existing keys silently; refuse unknown keys (list the valid ones).
- Changes are live within ~2s (config memo) — tell the user no restart is needed for knob edits. New plugin CODE still needs a restart; knobs don't.
- Operator input in a driven session resets its breakers; `/autopilot off` stops everything everywhere.

End every action with one line: what you changed, current effective knobs for the affected session(s), and how to undo it.
