# OpenCode harness

OpenCode V2 plugin set and local helpers used by the Asthenosphere harness.

## Layout

- `opencode.jsonc.template` — config rendered by `install.sh`.
- `cores/asthenos-autopilot.core.js` — autonomous continuation controller.
- `plugins/` — OpenCode V2 plugins:
  - `asthenos-autopilot`
  - `asthenos-recall`
  - `asthenos-provenance`
  - `asthenos-inbox-provenance`
  - `asthenos-user-inbox`
  - `asthenos-watchdog`
- `command/` — `/ap` and `/autopilot` command definitions.
- `bin/` — `ap`, `ap_gui.py`, `asthenos_diag.py`, `asthenos_recall.py`, `inbox`,
  `opencode_backup.sh`, and diagnostics tests.
- `systemd/` — daily OpenCode state backup service/timer.
- `tests/` — Node behavioral smoke suite for the autopilot core.

## Install

```sh
bash install.sh
```

The installer writes `~/.config/opencode/opencode.jsonc` from the template with
this directory's absolute path, links `command/` and `bin/`, and enables the
backup timer when a user systemd manager is available. It backs up an existing
`opencode.jsonc` first.

## Tests

```sh
bash tests/run.sh
node bin/test_asthenos_diag.py 2>/dev/null || true
python3 -m py_compile bin/ap_gui.py bin/asthenos_diag.py bin/asthenos_recall.py
python3 bin/test_asthenos_diag.py
```

The autopilot smoke suite runs offline against a temporary HOME.
