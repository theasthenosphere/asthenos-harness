# Antigravity harness

Plugin, MCP configuration, hooks, backup script, and utility binaries for
Antigravity.

## Layout

- `install.sh` — links `mcp_config.json` and `plugin/` into `~/.gemini/config/`,
  enables the plugin, installs the backup script, and enables the backup timer.
- `plugin/` — plugin manifest, hooks manifest, MCP config, and hooks:
  - `hooks/pre_invocation_recall.py` — per-turn STAM/TIDE memory recall.
  - `hooks/session_start.py` — session-start status banner.
- `bin/`:
  - `antigravity_backup.sh` — sqlite online backup + config/state tarball.
  - `atspi_tree.py` — AT-SPI2 accessibility tree inspector (requires PyGObject).
  - `rerank_probe.py` — FlashRank reranker CLI (requires `flashrank`).
- `systemd/` — backup service and timer.

## Install

```sh
bash install.sh
```

Requires the `samia` Python package (`pip install samia`) for the memory recall
hook and MCP server. Set `ASTHENOS_MEMORY_DIR` to override the default store
location (`~/.local/share/asthenos`). Set `ASTHENOS_RECALL=0` to disable the
recall hook.
