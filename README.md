# asthenos-harness

Harness integration code for OpenCode, Codex, and Antigravity. Each directory is
self-contained and keeps the layout its installers/docs expect.

## Contents

| Path | Harness | Components |
|---|---|---|
| `opencode_harness/harness/` | OpenCode V2 | autopilot core, recall/provenance/inbox/watchdog plugins, `/ap` & `/autopilot` commands, local diagnostics and backup scripts, periodic Node smoke test |
| `codex_harness/` | Codex | MCP servers for IPC, workflow/inbox, browser artifacts, CDP diagnostics, MCP resource catalog, OpenCode bridge; optional hook installer; unit tests |
| `antigravity_harness/harness/` | Antigravity | plugin manifest, MCP config, recall/session-start hooks, backup script, optional AT-SPI and reranker utilities |

## OpenCode

```sh
bash opencode_harness/harness/install.sh
bash opencode_harness/harness/tests/run.sh
python3 opencode_harness/harness/bin/test_asthenos_diag.py
```

The installer renders `opencode.jsonc.template` into
`~/.config/opencode/opencode.jsonc`, links `command/` and `bin/`, and enables
the user backup timer when systemd is available. The template configures the
STAM/TIDE memory MCP server (`python3 -m samia.mcp_server_main`); install the
`samia` package or remove that entry if memory tools are not needed.

Environment variables for the OpenCode helpers include `ASTHENOS_RECALL=0`
(disable per-turn recall), `ASTHENOS_RECALL_VECTOR=1` (enable vector recall),
and `ASTHENOS_MEMORY_DIR` / `ASTHENOS_MEMORY_TOOLS` (store and module paths).

## Codex

```sh
python3 codex_harness/install.py           # dry run
python3 codex_harness/install.py --apply
python3 codex_harness/install_workflow_hook.py           # dry run
python3 codex_harness/install_workflow_hook.py --apply
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -q codex_harness/test_ipc.py codex_harness/test_opencode_bridge.py codex_harness/test_workflow_parity.py
```

`install.py` adds MCP server entries to `~/.codex/config.toml` after backing up
the file, and refuses to overwrite entries whose commands differ.
`install_workflow_hook.py` adds the optional prompt/stop hooks to
`~/.codex/hooks.json`.

Configuration environment variables: `AGENT_CHANNELS` (IPC channel root),
`ASTHENOS_OPENCODE_URL` (loopback OpenCode server), `ASTHENOS_OPENCODE_API_VERSION`,
`ASTHENOS_CODEX_SOCKET` (Codex app-server Unix socket), and `ASTHENOS_CDP_URL`
(loopback Chromium DevTools endpoint).

## Antigravity

```sh
bash antigravity_harness/harness/install.sh
```

The installer links `mcp_config.json` and `plugin/` into `~/.gemini/config/`,
enables the `asthenos-harness` plugin, installs `antigravity_backup.sh` to
`~/.local/bin/`, and enables the daily backup timer when systemd is available.
The recall hook uses the `samia` package; `ASTHENOS_MEMORY_DIR` overrides the
store location and `ASTHENOS_RECALL=0` disables the hook.

## Scope

This repository contains harness plumbing and helper modules. It does not
include local rule catalogs, agent/skill definitions, model files, credentials,
memory stores, or operator-specific guardrail modules.

## Requirements

- Python 3.10+ for Python modules; `mcp`, `tomlkit`, `pytest`, and `samia`
  where those modules require them
- Node.js 18+ for the OpenCode plugin tree and smoke test
- `sqlite3`, `tar`, `flock` on Linux for backup scripts

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
